import type { ConcreteBackdrop, NoisePreset, SensorColorMode } from '../types.ts';
import { SeededRandom } from './prng.ts';

const NOISE_CONFIG: Record<
  NoisePreset,
  { enabled: boolean; shotScale: number; readSigma: number; hotPixelProb: number }
> = {
  none: { enabled: false, shotScale: 0, readSigma: 0, hotPixelProb: 0 },
  low: { enabled: true, shotScale: 320, readSigma: 2.2, hotPixelProb: 0.00005 },
  medium: { enabled: true, shotScale: 140, readSigma: 5.5, hotPixelProb: 0.0002 },
  high: { enabled: true, shotScale: 60, readSigma: 11.5, hotPixelProb: 0.0006 },
};

const STAR_TINTS = [
  [215, 228, 255], // O/B blue-white
  [245, 248, 255], // A white
  [255, 250, 238], // F/G yellow-white
  [255, 232, 205], // K warm orange
];

export type PhotoBackdropKind = Exclude<ConcreteBackdrop, 'black'>;

export interface LoadedBackdropAsset {
  source: CanvasImageSource;
  width: number;
  height: number;
}

export interface BackdropCropTransform {
  thetaRad: number;
  flipX: boolean;
  flipY: boolean;
  drawWidth: number;
  drawHeight: number;
  offsetX: number;
  offsetY: number;
}

const DEFAULT_HERO_SEED = 202611;

const BACKDROP_ASSET_URLS: Record<PhotoBackdropKind, string> = {
  starfield: './backdrops/starfield.jpg',
  earth_limb: './backdrops/earth_limb.jpg',
  earth_nadir: './backdrops/earth_nadir.jpg',
};

const backdropAssetCache = new Map<PhotoBackdropKind, LoadedBackdropAsset>();
const backdropLoadingPromises = new Map<PhotoBackdropKind, Promise<LoadedBackdropAsset | null>>();
const failedBackdrops = new Set<PhotoBackdropKind>();

async function decodeBackdropAssetUrl(relUrl: string): Promise<LoadedBackdropAsset | null> {
  if (typeof window === 'undefined' || typeof Image === 'undefined') return null;

  const resolvedUrl =
    typeof document !== 'undefined' && document.baseURI
      ? new URL(relUrl, document.baseURI).href
      : relUrl;

  return new Promise<LoadedBackdropAsset | null>((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    let settled = false;
    const finish = (asset: LoadedBackdropAsset | null) => {
      if (settled) return;
      settled = true;
      resolve(asset);
    };

    img.onload = () => {
      const finalize = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        finish(w > 0 && h > 0 ? { source: img, width: w, height: h } : null);
      };
      if (typeof img.decode === 'function') {
        img.decode().then(finalize, finalize);
      } else {
        finalize();
      }
    };
    img.onerror = () => finish(null);
    img.src = resolvedUrl;
  });
}

/**
 * Lazily fetches and decodes (`img.decode()`) the real NASA/ISS/Gaia photograph for `backdrop`
 * the first time it is needed, caching the decoded image in memory.
 * A failed load is remembered so batch synthesis does not re-request a missing file every frame
 * (it falls back to the procedural renderer instead).
 * Safe to call in headless Node unit tests (resolves `null`).
 */
export function ensureSpaceBackdropLoaded(
  backdrop: ConcreteBackdrop,
): Promise<LoadedBackdropAsset | null> {
  if (backdrop === 'black') return Promise.resolve(null);
  const cached = backdropAssetCache.get(backdrop);
  if (cached) return Promise.resolve(cached);
  if (typeof window === 'undefined' || failedBackdrops.has(backdrop)) {
    return Promise.resolve(null);
  }

  const existing = backdropLoadingPromises.get(backdrop);
  if (existing) return existing;

  const promise = decodeBackdropAssetUrl(BACKDROP_ASSET_URLS[backdrop])
    .then((asset) => {
      if (asset) {
        backdropAssetCache.set(backdrop, asset);
      } else {
        failedBackdrops.add(backdrop);
      }
      return asset;
    })
    .finally(() => {
      backdropLoadingPromises.delete(backdrop);
    });

  backdropLoadingPromises.set(backdrop, promise);
  return promise;
}

/**
 * Computes a deterministic, corner-safe pan / zoom / rotation / mirror crop transform
 * for rendering a photographic space backdrop onto a `(canvasWidth × canvasHeight)` target
 * with zero out-of-bounds black edges across arbitrary aspect ratios and roll angles.
 */
export function computeBackdropCropTransform(
  canvasWidth: number,
  canvasHeight: number,
  imgWidth: number,
  imgHeight: number,
  backdrop: PhotoBackdropKind,
  seed: number,
): BackdropCropTransform {
  let thetaRad = 0;
  let flipX = false;
  let flipY = false;
  let zoom = 1.04;
  let panFracX = 0;
  let panFracY = 0;

  if (seed !== DEFAULT_HERO_SEED) {
    const rng = new SeededRandom((seed ^ 0x6a09e667) >>> 0);
    if (backdrop === 'starfield') {
      thetaRad = rng.range(-Math.PI, Math.PI);
      flipX = rng.next() < 0.5;
      flipY = rng.next() < 0.5;
      zoom = rng.range(1.12, 1.55);
      panFracX = rng.range(-1, 1);
      panFracY = rng.range(-1, 1);
    } else if (backdrop === 'earth_limb') {
      thetaRad = (rng.range(-16, 16) * Math.PI) / 180;
      flipX = rng.next() < 0.5;
      flipY = false;
      zoom = rng.range(1.14, 1.34);
      panFracX = rng.range(-1, 1);
      // Keep the glowing blue Rayleigh atmospheric horizon arc prominently inside frame
      panFracY = rng.range(-0.65, 0.65);
    } else {
      // earth_nadir: downward LEO view has full 360° yaw invariance
      thetaRad = rng.range(-Math.PI, Math.PI);
      flipX = rng.next() < 0.5;
      flipY = rng.next() < 0.5;
      zoom = rng.range(1.1, 1.42);
      panFracX = rng.range(-1, 1);
      panFracY = rng.range(-1, 1);
    }
  }

  const cw = Math.max(1, canvasWidth) * 0.5;
  const ch = Math.max(1, canvasHeight) * 0.5;
  const iw = Math.max(1, imgWidth) * 0.5;
  const ih = Math.max(1, imgHeight) * 0.5;

  const absCos = Math.abs(Math.cos(thetaRad));
  const absSin = Math.abs(Math.sin(thetaRad));
  const reqHalfW = cw * absCos + ch * absSin;
  const reqHalfH = cw * absSin + ch * absCos;

  const minCoverScale = Math.max(reqHalfW / iw, reqHalfH / ih);
  const scale = minCoverScale * zoom * 1.006;
  const drawWidth = imgWidth * scale;
  const drawHeight = imgHeight * scale;

  const maxOffsetX = Math.max(0, drawWidth * 0.5 - reqHalfW - 1);
  const maxOffsetY = Math.max(0, drawHeight * 0.5 - reqHalfH - 1);

  return {
    thetaRad,
    flipX,
    flipY,
    drawWidth,
    drawHeight,
    offsetX: panFracX * maxOffsetX,
    offsetY: panFracY * maxOffsetY,
  };
}

function drawLoadedPhotoBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  asset: LoadedBackdropAsset,
  backdrop: PhotoBackdropKind,
  seed: number,
): boolean {
  if (asset.width <= 0 || asset.height <= 0) return false;
  const tf = computeBackdropCropTransform(
    width,
    height,
    asset.width,
    asset.height,
    backdrop,
    seed,
  );
  ctx.save();
  try {
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.translate(width * 0.5, height * 0.5);
    if (tf.thetaRad !== 0) {
      ctx.rotate(tf.thetaRad);
    }
    if (tf.flipX || tf.flipY) {
      ctx.scale(tf.flipX ? -1 : 1, tf.flipY ? -1 : 1);
    }
    ctx.drawImage(
      asset.source,
      -tf.drawWidth * 0.5 + tf.offsetX,
      -tf.drawHeight * 0.5 + tf.offsetY,
      tf.drawWidth,
      tf.drawHeight,
    );
    ctx.restore();
    return true;
  } catch {
    ctx.restore();
    return false;
  }
}

/**
 * Renders orbital background onto a 2D canvas context:
 * - `black`: Deep-space vacuum black (`#000000`)
 * - `starfield`: Real NASA Goddard SVS 4851 Gaia DR2 + Tycho-2 4K Milky Way & star map
 * - `earth_limb`: Real NASA ISS Pacific blue Rayleigh atmospheric limb & ocean sunglint
 * - `earth_nadir`: Real NASA ISS LEO nadir Von Kármán cloud vortices & stratocumulus deck
 *
 * Uses seed-deterministic corner-safe random crop/zoom/rotation/flip when the photo asset
 * is decoded in memory, with automatic procedural Canvas fallback while loading or in CLI tests.
 */
export function drawSpaceBackdrop(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  backdrop: ConcreteBackdrop,
  seed: number,
): void {
  if (backdrop === 'black') {
    ctx.save();
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }

  const photoAsset = backdropAssetCache.get(backdrop);
  if (photoAsset && drawLoadedPhotoBackdrop(ctx, width, height, photoAsset, backdrop, seed)) {
    return;
  }

  const rng = new SeededRandom(seed);
  ctx.save();
  ctx.fillStyle = '#020306';
  ctx.fillRect(0, 0, width, height);

  if (backdrop === 'earth_nadir') {
    // Sunlit LEO Earth nadir view: ocean / continental base + multi-layer cloud deck
    const bgAngle = rng.range(0, Math.PI * 2);
    const dx = Math.cos(bgAngle) * width;
    const dy = Math.sin(bgAngle) * height;
    const baseGrad = ctx.createLinearGradient(
      width * 0.5 - dx * 0.5,
      height * 0.5 - dy * 0.5,
      width * 0.5 + dx * 0.5,
      height * 0.5 + dy * 0.5,
    );

    const isLand = rng.next() < 0.35;
    if (isLand) {
      baseGrad.addColorStop(0, 'rgb(74, 96, 118)');
      baseGrad.addColorStop(0.55, 'rgb(122, 118, 98)');
      baseGrad.addColorStop(1, 'rgb(156, 144, 118)');
    } else {
      baseGrad.addColorStop(0, 'rgb(22, 58, 112)');
      baseGrad.addColorStop(0.5, 'rgb(38, 88, 148)');
      baseGrad.addColorStop(1, 'rgb(64, 118, 176)');
    }
    ctx.fillStyle = baseGrad;
    ctx.fillRect(0, 0, width, height);

    // Macro frontal cloud bands
    const bandCount = rng.int(16, 28);
    for (let i = 0; i < bandCount; i++) {
      const cx = rng.range(-0.1, 1.1) * width;
      const cy = rng.range(-0.1, 1.1) * height;
      const rOuter = rng.range(0.14, 0.38) * width;
      const alpha = rng.range(0.14, 0.36);
      const g = ctx.createRadialGradient(cx, cy, rOuter * 0.08, cx, cy, rOuter);
      g.addColorStop(0, `rgba(244, 248, 255, ${alpha.toFixed(3)})`);
      g.addColorStop(0.55, `rgba(225, 236, 250, ${(alpha * 0.55).toFixed(3)})`);
      g.addColorStop(1, 'rgba(210, 228, 248, 0)');
      ctx.fillStyle = g;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(rng.range(-0.6, 0.6));
      ctx.scale(rng.range(1.2, 2.3), rng.range(0.55, 1.0));
      ctx.beginPath();
      ctx.arc(0, 0, rOuter, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Fine bright cumulus cloud tops (high local texture contrast)
    const puffCount = rng.int(45, 80);
    for (let i = 0; i < puffCount; i++) {
      const cx = rng.next() * width;
      const cy = rng.next() * height;
      const r = rng.range(0.025, 0.09) * width;
      const peak = rng.int(228, 252);
      const alpha = rng.range(0.18, 0.55);
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      g.addColorStop(0, `rgba(${peak}, ${peak}, 255, ${alpha.toFixed(3)})`);
      g.addColorStop(0.65, `rgba(220, 232, 248, ${(alpha * 0.4).toFixed(3)})`);
      g.addColorStop(1, 'rgba(200, 220, 245, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Subtle atmospheric Rayleigh veil
    ctx.fillStyle = 'rgba(175, 208, 255, 0.08)';
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
    return;
  }

  if (backdrop === 'starfield' || backdrop === 'earth_limb') {
    const gx = rng.range(0.15, 0.85) * width;
    const gy = rng.range(0.15, 0.85) * height;
    const nebula = ctx.createRadialGradient(gx, gy, 0, gx, gy, width * 0.75);
    nebula.addColorStop(0, 'rgba(28, 42, 68, 0.22)');
    nebula.addColorStop(0.6, 'rgba(12, 18, 32, 0.08)');
    nebula.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = nebula;
    ctx.fillRect(0, 0, width, height);

    const starCount = Math.round((width * height) / 1500) + rng.int(40, 140);
    for (let i = 0; i < starCount; i++) {
      const x = rng.next() * width;
      const y = rng.next() * height;
      const mag = Math.pow(rng.next(), 3.2);
      const alpha = 0.14 + mag * 0.86;
      const radius = mag > 0.82 ? rng.range(1.1, 1.9) : rng.range(0.45, 1.0);
      const [r, g, b] = rng.pick(STAR_TINTS);

      ctx.beginPath();
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();

      if (mag > 0.92) {
        const halo = ctx.createRadialGradient(x, y, 0, x, y, radius * 4.2);
        halo.addColorStop(0, `rgba(${r}, ${g}, ${b}, 0.35)`);
        halo.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(x, y, radius * 4.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  if (backdrop === 'earth_limb') {
    const angle = rng.range(-Math.PI, Math.PI);
    const earthRadius = width * rng.range(1.6, 2.8);
    const offset = earthRadius + width * rng.range(-0.18, 0.22);
    const cx = width / 2 + Math.cos(angle) * offset;
    const cy = height / 2 + Math.sin(angle) * offset;

    const atmoGrad = ctx.createRadialGradient(
      cx,
      cy,
      earthRadius * 0.96,
      cx,
      cy,
      earthRadius * 1.055,
    );
    atmoGrad.addColorStop(0, 'rgba(195, 225, 255, 0.92)');
    atmoGrad.addColorStop(0.35, 'rgba(82, 158, 245, 0.55)');
    atmoGrad.addColorStop(0.7, 'rgba(26, 78, 165, 0.18)');
    atmoGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = atmoGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, earthRadius * 1.055, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, earthRadius, 0, Math.PI * 2);
    ctx.clip();

    const limbX = cx - Math.cos(angle) * earthRadius;
    const limbY = cy - Math.sin(angle) * earthRadius;
    const diskGrad = ctx.createLinearGradient(
      limbX,
      limbY,
      limbX + Math.cos(angle) * width * 0.65,
      limbY + Math.sin(angle) * width * 0.65,
    );
    const albedoPeak = rng.int(155, 225);
    diskGrad.addColorStop(0, `rgb(${albedoPeak}, ${Math.min(255, albedoPeak + 14)}, 255)`);
    diskGrad.addColorStop(0.45, 'rgb(56, 98, 152)');
    diskGrad.addColorStop(1, 'rgb(14, 26, 46)');
    ctx.fillStyle = diskGrad;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  }

  ctx.restore();
}

/**
 * Simulates off-axis solar baffle stray light / veiling glare and subtle aperture ghosting.
 */
export function drawOpticalStrayLight(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  sunAzimuthDeg: number,
  sunElevationDeg: number,
  intensity: number,
  seed: number,
): void {
  if (intensity <= 0.01) return;
  const rng = new SeededRandom(seed ^ 0x517cc1b7);
  const strength = Math.min(1, intensity);

  // Project sun direction onto sensor perimeter to anchor realistic off-axis veiling glare
  const azRad = (sunAzimuthDeg * Math.PI) / 180;
  const elRad = (sunElevationDeg * Math.PI) / 180;
  const dirX = Math.sin(azRad) * Math.cos(elRad);
  const dirY = -Math.sin(elRad);
  const norm = Math.hypot(dirX, dirY) || 1;
  const ux = dirX / norm;
  const uy = dirY / norm;

  const sourceX = width * 0.5 + ux * width * 0.68;
  const sourceY = height * 0.5 + uy * height * 0.68;

  ctx.save();
  ctx.globalCompositeOperation = 'screen';

  const glareGrad = ctx.createRadialGradient(
    sourceX,
    sourceY,
    0,
    sourceX,
    sourceY,
    width * 0.95,
  );
  glareGrad.addColorStop(0, `rgba(255, 248, 232, ${(0.42 * strength).toFixed(3)})`);
  glareGrad.addColorStop(0.35, `rgba(185, 215, 255, ${(0.16 * strength).toFixed(3)})`);
  glareGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = glareGrad;
  ctx.fillRect(0, 0, width, height);

  // Faint optical ghost ring along opposite axis
  const ghostDist = rng.range(0.15, 0.42) * width;
  const gx = width * 0.5 - ux * ghostDist;
  const gy = height * 0.5 - uy * ghostDist;
  const gr = rng.range(0.05, 0.11) * width;
  const ghostGrad = ctx.createRadialGradient(gx, gy, gr * 0.5, gx, gy, gr);
  ghostGrad.addColorStop(0, 'rgba(120, 190, 255, 0)');
  ghostGrad.addColorStop(0.8, `rgba(140, 210, 255, ${(0.11 * strength).toFixed(3)})`);
  ghostGrad.addColorStop(1, 'rgba(120, 190, 255, 0)');
  ctx.fillStyle = ghostGrad;
  ctx.beginPath();
  ctx.arc(gx, gy, gr, 0, Math.PI * 2);
  ctx.fill();

  ctx.restore();
}

/**
 * Applies exposure scaling and monochrome/RGB sensor conversion WITHOUT noise,
 * producing the lossless clean reference frame (`images/`).
 */
export function applyCleanReadout(
  imageData: ImageData,
  colorMode: SensorColorMode,
  exposureScale: number,
): void {
  const data = imageData.data;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i] * exposureScale;
    const g = data[i + 1] * exposureScale;
    const b = data[i + 2] * exposureScale;

    if (colorMode === 'mono') {
      const lum = Math.max(0, Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)));
      data[i] = lum;
      data[i + 1] = lum;
      data[i + 2] = lum;
    } else {
      data[i] = Math.max(0, Math.min(255, Math.round(r)));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
    data[i + 3] = 255;
  }
}

/**
 * Applies physical Poisson shot noise + Gaussian read noise + dark-current hot pixels
 * directly onto an already exposure-calibrated clean frame (`images/` -> `images_noisy/`).
 * Decouples clean image rendering from multi-tier noise synthesis (Phase 2 Priority 4).
 */
export function applyNoiseToCleanImageData(
  imageData: ImageData,
  colorMode: SensorColorMode,
  noisePreset: NoisePreset,
  seed: number,
): void {
  const noise = NOISE_CONFIG[noisePreset];
  if (!noise.enabled) return;

  const data = imageData.data;
  const rng = new SeededRandom(seed ^ 0x9e3779b9);

  for (let i = 0; i < data.length; i += 4) {
    if (rng.next() < noise.hotPixelProb) {
      const hot = Math.round(rng.range(220, 255));
      data[i] = hot;
      data[i + 1] = hot;
      data[i + 2] = hot;
      data[i + 3] = 255;
      continue;
    }

    if (colorMode === 'mono') {
      const base = data[i];
      const shotSigma = Math.sqrt(Math.max(0, base) / 255) * (255 / Math.sqrt(noise.shotScale));
      const noisy = Math.max(
        0,
        Math.min(255, Math.round(base + rng.gaussian(0, Math.hypot(shotSigma, noise.readSigma)))),
      );
      data[i] = noisy;
      data[i + 1] = noisy;
      data[i + 2] = noisy;
    } else {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const shotR = Math.sqrt(Math.max(0, r) / 255) * (255 / Math.sqrt(noise.shotScale));
      const shotG = Math.sqrt(Math.max(0, g) / 255) * (255 / Math.sqrt(noise.shotScale));
      const shotB = Math.sqrt(Math.max(0, b) / 255) * (255 / Math.sqrt(noise.shotScale));
      data[i] = Math.max(0, Math.min(255, Math.round(r + rng.gaussian(0, Math.hypot(shotR, noise.readSigma)))));
      data[i + 1] = Math.max(0, Math.min(255, Math.round(g + rng.gaussian(0, Math.hypot(shotG, noise.readSigma)))));
      data[i + 2] = Math.max(0, Math.min(255, Math.round(b + rng.gaussian(0, Math.hypot(shotB, noise.readSigma)))));
    }
    data[i + 3] = 255;
  }
}

/**
 * Combined readout helper (clean exposure/monochrome + optional noise).
 */
export function applySensorReadout(
  imageData: ImageData,
  colorMode: SensorColorMode,
  noisePreset: NoisePreset,
  exposureScale: number,
  seed: number,
): void {
  applyCleanReadout(imageData, colorMode, exposureScale);
  if (noisePreset !== 'none') {
    applyNoiseToCleanImageData(imageData, colorMode, noisePreset, seed);
  }
}

/**
 * Extracts a crisp 8-bit foreground binary silhouette mask from a transparent WebGL canvas.
 */
export function buildSilhouetteMaskImageData(sourceRgba: ImageData): ImageData {
  const out = new ImageData(sourceRgba.width, sourceRgba.height);
  const src = sourceRgba.data;
  const dst = out.data;
  for (let i = 0; i < src.length; i += 4) {
    const maskVal = src[i + 3] >= 16 ? 255 : 0;
    dst[i] = maskVal;
    dst[i + 1] = maskVal;
    dst[i + 2] = maskVal;
    dst[i + 3] = 255;
  }
  return out;
}
