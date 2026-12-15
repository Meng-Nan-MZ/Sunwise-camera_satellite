/**
 * Sensor readout / noise / encoding pipeline shared by the image Web Worker and the
 * main-thread fallback. Must stay free of DOM-only APIs (`document`, `window`) and three.js
 * so it can be bundled into a dedicated worker.
 */
import type { NoisePreset, SensorColorMode } from '../types.ts';
import {
  applyCleanReadout,
  applyNoiseToCleanImageData,
  buildSilhouetteMaskImageData,
} from './spaceBackdrop.ts';

export const THUMB_SIZE = 160;

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement;
type AnyCtx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(width, height);
  }
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
}

function get2d(canvas: AnyCanvas, willReadFrequently: boolean): AnyCtx {
  const ctx = canvas.getContext('2d', { willReadFrequently }) as AnyCtx | null;
  if (!ctx) throw new Error('无法创建 2D 画布上下文');
  return ctx;
}

async function encodeCanvas(canvas: AnyCanvas, type: string, quality?: number): Promise<Blob> {
  if ('convertToBlob' in canvas) {
    return canvas.convertToBlob({ type, quality });
  }
  return new Promise<Blob>((resolve, reject) => {
    (canvas as HTMLCanvasElement).toBlob(
      (b) => (b ? resolve(b) : reject(new Error('图像编码失败'))),
      type,
      quality,
    );
  });
}

/** Per-pipeline reusable canvases (one set per worker / per main-thread fallback). */
class CanvasPool {
  private work: AnyCanvas | null = null;
  private workCtx: AnyCtx | null = null;
  private mask: AnyCanvas | null = null;
  private maskCtx: AnyCtx | null = null;
  private thumb: AnyCanvas | null = null;
  private thumbCtx: AnyCtx | null = null;

  getWork(res: number): [AnyCanvas, AnyCtx] {
    if (!this.work) {
      this.work = createCanvas(res, res);
      this.workCtx = get2d(this.work, true);
    } else if (this.work.width !== res || this.work.height !== res) {
      this.work.width = res;
      this.work.height = res;
    }
    return [this.work, this.workCtx!];
  }

  getMask(res: number): [AnyCanvas, AnyCtx] {
    if (!this.mask) {
      this.mask = createCanvas(res, res);
      this.maskCtx = get2d(this.mask, false);
    } else if (this.mask.width !== res || this.mask.height !== res) {
      this.mask.width = res;
      this.mask.height = res;
    }
    return [this.mask, this.maskCtx!];
  }

  getThumb(): [AnyCanvas, AnyCtx] {
    if (!this.thumb) {
      this.thumb = createCanvas(THUMB_SIZE, THUMB_SIZE);
      this.thumbCtx = get2d(this.thumb, false);
    }
    return [this.thumb, this.thumbCtx!];
  }
}

export interface ReadoutParams {
  /** Fully composited RGBA frame (backdrop + spacecraft + optics). Closed after use. */
  frame: ImageBitmap;
  res: number;
  colorMode: SensorColorMode;
  exposureScale: number;
  noise: NoisePreset;
  seed: number;
  mime: 'image/png' | 'image/jpeg';
  /** Raw WebGL RGBA (alpha = silhouette) to encode as binary mask PNG, or `'blank'` for negatives. */
  maskRgba?: ArrayBuffer | 'blank';
}

export interface ReadoutResult {
  cleanBlob: Blob;
  noisyBlob?: Blob;
  thumbBlob: Blob;
  maskBlob?: Blob;
}

export interface RenoiseParams {
  cleanBlob: Blob;
  res: number;
  colorMode: SensorColorMode;
  noise: NoisePreset;
  seed: number;
  mime: 'image/png' | 'image/jpeg';
  wantThumb: boolean;
}

export interface RenoiseResult {
  noisyBlob?: Blob;
  thumbBlob?: Blob;
}

export class ImagePipeline {
  private pool = new CanvasPool();

  private drawFrame(bitmap: ImageBitmap, res: number): [AnyCanvas, AnyCtx] {
    try {
      const [work, ctx] = this.pool.getWork(res);
      ctx.clearRect(0, 0, res, res);
      ctx.drawImage(bitmap, 0, 0, res, res);
      return [work, ctx];
    } finally {
      bitmap.close();
    }
  }

  private async encodeThumb(source: AnyCanvas): Promise<Blob> {
    const [thumb, tCtx] = this.pool.getThumb();
    tCtx.clearRect(0, 0, THUMB_SIZE, THUMB_SIZE);
    tCtx.drawImage(source, 0, 0, THUMB_SIZE, THUMB_SIZE);
    return encodeCanvas(thumb, 'image/jpeg', 0.85);
  }

  /**
   * Clean readout (exposure + mono conversion) → encode `images/`,
   * then decoupled noise → encode `images_noisy/`, plus thumbnail and optional mask.
   */
  async readout(p: ReadoutParams): Promise<ReadoutResult> {
    const [work, ctx] = this.drawFrame(p.frame, p.res);

    const needsExposure = Math.abs(p.exposureScale - 1) > 0.005;
    let pixels: ImageData | null = null;
    if (p.colorMode === 'mono' || needsExposure || (p.noise !== 'none' && p.mime !== 'image/jpeg')) {
      pixels = ctx.getImageData(0, 0, p.res, p.res);
      if (p.colorMode === 'mono' || needsExposure) {
        applyCleanReadout(pixels, p.colorMode, p.exposureScale);
        ctx.putImageData(pixels, 0, 0);
      }
      if (p.noise === 'none' || p.mime === 'image/jpeg') pixels = null;
    }
    const cleanBlob = await encodeCanvas(work, p.mime, 0.95);

    let noisyBlob: Blob | undefined;
    if (p.noise !== 'none' && p.mime === 'image/jpeg') {
      // JPEG is lossy. Apply noise to the same decoded reference used by incremental exports.
      noisyBlob = (await this.renoise({ ...p, cleanBlob, wantThumb: false })).noisyBlob;
    } else if (p.noise !== 'none' && pixels) {
      applyNoiseToCleanImageData(pixels, p.colorMode, p.noise, p.seed);
      ctx.putImageData(pixels, 0, 0);
      noisyBlob = await encodeCanvas(work, p.mime, 0.95);
    }

    const thumbBlob = await this.encodeThumb(work);

    let maskBlob: Blob | undefined;
    if (p.maskRgba) {
      const [mask, mCtx] = this.pool.getMask(p.res);
      if (p.maskRgba === 'blank') {
        mCtx.fillStyle = '#000000';
        mCtx.fillRect(0, 0, p.res, p.res);
      } else {
        const raw = new ImageData(new Uint8ClampedArray(p.maskRgba), p.res, p.res);
        mCtx.putImageData(buildSilhouetteMaskImageData(raw), 0, 0);
      }
      maskBlob = await encodeCanvas(mask, 'image/png');
    }

    return { cleanBlob, noisyBlob, thumbBlob, maskBlob };
  }

  /** Re-synthesizes a noise tier (and/or thumbnail) from a stored clean image without 3D re-rendering. */
  async renoise(p: RenoiseParams): Promise<RenoiseResult> {
    const bitmap = await createImageBitmap(p.cleanBlob);
    const [work, ctx] = this.drawFrame(bitmap, p.res);

    let noisyBlob: Blob | undefined;
    if (p.noise !== 'none') {
      const pixels = ctx.getImageData(0, 0, p.res, p.res);
      applyNoiseToCleanImageData(pixels, p.colorMode, p.noise, p.seed);
      ctx.putImageData(pixels, 0, 0);
      noisyBlob = await encodeCanvas(work, p.mime, 0.95);
    }
    const thumbBlob = p.wantThumb ? await this.encodeThumb(work) : undefined;
    return { noisyBlob, thumbBlob };
  }
}
