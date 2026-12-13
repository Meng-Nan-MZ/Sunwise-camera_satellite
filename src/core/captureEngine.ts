import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type {
  BatchSynthConfig,
  CapturedSample,
  ConcreteBackdrop,
  NoisePreset,
  OpticsMode,
  OrientedBox2D,
  ResolutionOption,
  SamplingStrategy,
  SatelliteModel,
  SensorColorMode,
} from '../types.ts';
import {
  buildCameraIntrinsics,
  computeSolarPhaseAngleDeg,
  extractMaskPolygon,
  extractModelGeometry,
  projectTargetAnnotations,
  resolveCameraFovDeg,
  type ExtractedModelGeometry,
} from './projection.ts';
import {
  SeededRandom,
  sampleFibonacciAttitude,
  sampleFlybyAttitude,
  sampleStratifiedShift2D,
  sampleUniformQuaternion,
} from './prng.ts';
import {
  drawOpticalStrayLight,
  drawSpaceBackdrop,
  ensureSpaceBackdropLoaded,
} from './spaceBackdrop.ts';
import {
  buildPayloadMountMatrix,
  computeSixSphericalAngles,
  interpolateTrajectoryWaypoints,
} from './poseTruth.ts';
import { runReadout, runRenoise } from './workerClient.ts';
import { sha256Hex, tierNoiseSeed } from './noiseManifest.ts';
export { tierNoiseSeed };

/** Max frames whose readout/encode may run in the worker while the next frame renders. */
const MAX_FRAMES_IN_FLIGHT = 2;

interface SchedulerWithYield {
  yield?: () => Promise<void>;
}

/**
 * Yields control back to the browser main thread so pending user input and paint frames
 * execute without >50ms Long Tasks (per Google Chrome Modern Web Guidance `break-up-long-tasks`).
 */
function yieldToMain(): Promise<void> {
  const sched = (globalThis as { scheduler?: SchedulerWithYield }).scheduler;
  if (sched && typeof sched.yield === 'function') {
    return sched.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface LoadedSatelliteAsset {
  modelId: string;
  templateScene: THREE.Group;
  geometry: ExtractedModelGeometry;
  effectiveRadiusM: number;
}

const assetCache = new Map<string, Promise<LoadedSatelliteAsset>>();
const gltfLoader = new GLTFLoader();

/**
 * Loads, normalizes (if custom GLB), configures materials/shadows, and extracts flat geometry once per model.
 */
export function loadCachedSatelliteModel(
  model: SatelliteModel,
  maxAnisotropy = 16,
): Promise<LoadedSatelliteAsset> {
  const cacheKey = `${model.id}::${model.preview_url}`;
  const existing = assetCache.get(cacheKey);
  if (existing) return existing;

  const promise = new Promise<LoadedSatelliteAsset>((resolve, reject) => {
    gltfLoader.load(
      model.preview_url,
      (gltf) => {
        try {
          const wrapper = new THREE.Group();
          const sceneRoot = gltf.scene;
          sceneRoot.updateMatrixWorld(true);

          if (model.isCustom) {
            const rawBox = new THREE.Box3().setFromObject(sceneRoot);
            if (!rawBox.isEmpty()) {
              const rawCenter = rawBox.getCenter(new THREE.Vector3());
              sceneRoot.position.sub(rawCenter);
              sceneRoot.updateMatrixWorld(true);
            }
          }

          sceneRoot.traverse((obj) => {
            if (obj instanceof THREE.Mesh) {
              obj.castShadow = true;
              obj.receiveShadow = true;
              const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
              for (const mat of materials) {
                if (!mat) continue;
                for (const val of Object.values(mat)) {
                  if (val instanceof THREE.Texture) {
                    val.anisotropy = maxAnisotropy;
                    val.needsUpdate = true;
                  }
                }
              }
            }
          });

          wrapper.add(sceneRoot);
          wrapper.updateMatrixWorld(true);

          const geometry = extractModelGeometry(wrapper);
          const effectiveRadiusM = Math.max(
            0.25,
            model.isCustom
              ? geometry.boundingSphere.radius
              : Math.max(model.radius_m || 0, geometry.boundingSphere.radius),
          );

          resolve({
            modelId: model.id,
            templateScene: wrapper,
            geometry,
            effectiveRadiusM,
          });
        } catch (err) {
          reject(err);
        }
      },
      undefined,
      (err) => reject(err),
    );
  });

  promise.catch(() => {
    assetCache.delete(cacheKey);
  });

  assetCache.set(cacheKey, promise);
  return promise;
}

export interface CameraOpticsParams {
  opticsMode?: OpticsMode;
  focalLengthMm?: number;
  sensorSizeMm?: number;
  allowEdgeTruncation?: boolean;
}

/**
 * Configures calibrated pinhole camera position, tight near/far depth slab, and off-center pan.
 */
export function configureCalibratedCamera(
  camera: THREE.PerspectiveCamera,
  geometry: ExtractedModelGeometry,
  targetQuat: THREE.Quaternion,
  effectiveRadiusM: number,
  distanceKm: number,
  shiftX: number,
  shiftY: number,
  aspect = 1,
  optics: CameraOpticsParams = {},
): number {
  const mode = optics.opticsMode ?? 'auto_fit';
  const fovDeg = resolveCameraFovDeg(
    mode,
    effectiveRadiusM,
    optics.focalLengthMm ?? 1200,
    optics.sensorSizeMm ?? 7.06,
  );

  const distanceM = Math.max(effectiveRadiusM * 2.6, distanceKm * 1000);
  const sphereRadius = Math.max(0.2, geometry.boundingSphere.radius);

  camera.fov = fovDeg;
  camera.aspect = aspect;
  // Tight near/far slab around target eliminates depth-buffer Z-fighting on thin solar arrays at 20+ km
  camera.near = Math.max(0.05, distanceM - sphereRadius * 8);
  camera.far = distanceM + sphereRadius * 10;
  camera.position.set(0, 0, distanceM);
  camera.up.set(0, 1, 0);

  // Compute exact world-space X/Y/Z extents of the rotated 3D OBB (8 corners) so off-center shifts
  // utilize the full available sensor margin up to 96% of borders & corners without premature sphere clamping!
  let minRX = Infinity;
  let maxRX = -Infinity;
  let minRY = Infinity;
  let maxRY = -Infinity;
  let minRZ = Infinity;
  let maxRZ = -Infinity;
  const cornerTmp = new THREE.Vector3();
  const corners3D = geometry.keypoints3D.slice(1);
  for (let i = 0; i < corners3D.length; i++) {
    cornerTmp.copy(corners3D[i].point).applyQuaternion(targetQuat);
    if (cornerTmp.x < minRX) minRX = cornerTmp.x;
    if (cornerTmp.x > maxRX) maxRX = cornerTmp.x;
    if (cornerTmp.y < minRY) minRY = cornerTmp.y;
    if (cornerTmp.y > maxRY) maxRY = cornerTmp.y;
    if (cornerTmp.z < minRZ) minRZ = cornerTmp.z;
    if (cornerTmp.z > maxRZ) maxRZ = cornerTmp.z;
  }

  const midX = Number.isFinite(minRX) ? (minRX + maxRX) * 0.5 : 0;
  const midY = Number.isFinite(minRY) ? (minRY + maxRY) * 0.5 : 0;
  const midZ = Number.isFinite(minRZ) ? (minRZ + maxRZ) * 0.5 : 0;
  const halfWidthM = Number.isFinite(minRX) ? (maxRX - minRX) * 0.5 : sphereRadius;
  const halfHeightM = Number.isFinite(minRY) ? (maxRY - minRY) * 0.5 : sphereRadius;

  const halfFovRad = THREE.MathUtils.degToRad(fovDeg) * 0.5;
  const effectiveDepthM = Math.max(1, distanceM - midZ);
  const sensorHalfSpanM = Math.tan(halfFovRad) * effectiveDepthM;

  const maxOffsetXM = optics.allowEdgeTruncation
    ? Math.max(0, sensorHalfSpanM * 1.02 - halfWidthM * 0.35)
    : Math.max(0, sensorHalfSpanM * 0.96 - halfWidthM);
  const maxOffsetYM = optics.allowEdgeTruncation
    ? Math.max(0, sensorHalfSpanM * 1.02 - halfHeightM * 0.35)
    : Math.max(0, sensorHalfSpanM * 0.96 - halfHeightM);

  const clampedX = Math.max(-0.98, Math.min(0.98, shiftX));
  const clampedY = Math.max(-0.98, Math.min(0.98, shiftY));

  const lookX = midX - clampedX * maxOffsetXM;
  const lookY = midY + clampedY * maxOffsetYM;
  camera.lookAt(lookX, lookY, midZ);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  return fovDeg;
}

/**
 * Positions directional solar light, configures tight orthographic self-shadow frustum,
 * and couples ambient/Earthshine bounce lighting to the orbital backdrop domain.
 */
export function configureSolarLighting(
  sunLight: THREE.DirectionalLight,
  earthFillLight: THREE.DirectionalLight,
  sunAzimuthDeg: number,
  sunElevationDeg: number,
  sunIntensity: number,
  effectiveRadiusM: number,
  backdrop: ConcreteBackdrop = 'starfield',
  scene?: THREE.Scene,
): void {
  const az = THREE.MathUtils.degToRad(sunAzimuthDeg);
  const el = THREE.MathUtils.degToRad(sunElevationDeg);
  const dist = Math.max(5, effectiveRadiusM * 4.5);

  const sx = Math.cos(el) * Math.sin(az) * dist;
  const sy = Math.sin(el) * dist;
  const sz = Math.cos(el) * Math.cos(az) * dist;

  sunLight.position.set(sx, sy, sz);
  sunLight.intensity = sunIntensity;

  const frustum = Math.max(2, effectiveRadiusM * 1.65);
  const shadowCam = sunLight.shadow.camera;
  shadowCam.left = -frustum;
  shadowCam.right = frustum;
  shadowCam.top = frustum;
  shadowCam.bottom = -frustum;
  shadowCam.near = Math.max(0.1, dist - frustum * 1.5);
  shadowCam.far = dist + frustum * 1.8;
  shadowCam.updateProjectionMatrix();

  // Physically grounded orbital bounce light:
  // - Deep space (`black` / `starfield`): near-zero ambient bounce => crisp harsh terminator shadows
  // - `earth_limb`: bluish atmospheric Rayleigh Earthshine fill
  // - `earth_nadir`: bright sunlit cloud-deck albedo bounce
  if (backdrop === 'earth_nadir') {
    if (scene) scene.environmentIntensity = 0.28;
    earthFillLight.color.setHex(0xd8ebff);
    earthFillLight.position.set(-sx * 0.35, -sy * 0.35, -dist * 0.75);
    earthFillLight.intensity = Math.max(0.24, sunIntensity * 0.16);
  } else if (backdrop === 'earth_limb') {
    if (scene) scene.environmentIntensity = 0.16;
    earthFillLight.color.setHex(0x84b6ff);
    earthFillLight.position.set(-sx * 0.55, -sy * 0.4 - dist * 0.35, -sz * 0.55);
    earthFillLight.intensity = Math.max(0.1, sunIntensity * 0.09);
  } else {
    if (scene) scene.environmentIntensity = 0.055;
    earthFillLight.color.setHex(0x6e94cc);
    earthFillLight.position.set(-sx * 0.6, -sy * 0.4, -sz * 0.6);
    earthFillLight.intensity = Math.max(0.025, sunIntensity * 0.025);
  }
}

export interface CaptureFrameOptions {
  model: SatelliteModel;
  index: number;
  opticsMode: OpticsMode;
  focalLengthMm: number;
  sensorSizeMm: number;
  allowEdgeTruncation?: boolean;
  quaternionXYZW: [number, number, number, number];
  distanceKm: number;
  shiftX: number;
  shiftY: number;
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  sunIntensity: number;
  backdrop: ConcreteBackdrop;
  colorMode: SensorColorMode;
  resolution: ResolutionOption;
  imageFormat: 'png' | 'jpeg';
  psfBlurPx: number;
  motionBlurPx: number;
  motionBlurAngleDeg: number;
  strayLight: number;
  noise: NoisePreset;
  exposureScale: number;
  includeMask: boolean;
  payloadMountEulerDeg?: [number, number, number];
  seed: number;
  source: 'shutter' | 'batch';
}

export interface BatchProgressInfo {
  /** Number of processed frames, including rejected positives. */
  completed: number;
  skipped: number;
  total: number;
  currentModelName: string;
  samplesPerSec: number;
}

/** A geometry/visibility rejection can be skipped. Rendering and I/O failures must propagate. */
export class InvisibleTargetError extends Error {}

export function visibleTargetAnnotations(
  projected: Pick<ReturnType<typeof projectTargetAnnotations>, 'bbox' | 'obb'>,
  rgba: Uint8ClampedArray,
  resolution: number,
) {
  const { bbox, obb } = projected;
  if (!bbox || !obb) {
    throw new InvisibleTargetError('目标在画外或投影宽高不足 1 像素，请缩短距离或增大焦距。');
  }
  const mask = extractMaskPolygon(rgba, resolution, resolution, bbox);
  if (mask.foregroundPixels < 4) {
    throw new InvisibleTargetError('目标可见像素不足 4 个，请调整距离、焦距或构图。');
  }
  return { bbox, obb, ...mask };
}

/**
 * Offscreen hardware-accelerated spacecraft optical synthesizer.
 * Renders physically lit 3D spacecraft over 4 orbital background domains with 5-task ground truth.
 */
export class OrbitalCaptureEngine {
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private targetGroup: THREE.Group | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private sunLight: THREE.DirectionalLight | null = null;
  private earthFillLight: THREE.DirectionalLight | null = null;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private compositeCanvas: HTMLCanvasElement | null = null;
  private maskCanvas: HTMLCanvasElement | null = null;
  private activeModelKey = '';

  private ensureInitialized(): void {
    if (this.renderer) return;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(1);
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const scene = new THREE.Scene();
    const room = new RoomEnvironment();
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(room, 0.04);
    room.dispose();
    pmrem.dispose();
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.08;

    const sunLight = new THREE.DirectionalLight(0xfffcf5, 3.2);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(2048, 2048);
    sunLight.shadow.bias = -0.00035;
    sunLight.shadow.normalBias = 0.015;
    scene.add(sunLight);
    scene.add(sunLight.target);

    const earthFillLight = new THREE.DirectionalLight(0x8cb8ff, 0.12);
    scene.add(earthFillLight);

    const targetGroup = new THREE.Group();
    scene.add(targetGroup);

    const camera = new THREE.PerspectiveCamera(20, 1, 1, 50000);

    this.renderer = renderer;
    this.scene = scene;
    this.targetGroup = targetGroup;
    this.camera = camera;
    this.sunLight = sunLight;
    this.earthFillLight = earthFillLight;
    this.envTarget = envTarget;
    this.compositeCanvas = document.createElement('canvas');
    this.maskCanvas = document.createElement('canvas');
  }

  /**
   * Composite canvas is GPU-backed (no `willReadFrequently`): pixel readback, noise and
   * encoding happen on an ImageBitmap snapshot inside the image worker instead.
   */
  private getCompositeContext(res: number): CanvasRenderingContext2D {
    const canvas = this.compositeCanvas!;
    if (canvas.width !== res || canvas.height !== res) {
      canvas.width = res;
      canvas.height = res;
    }
    return canvas.getContext('2d')!;
  }

  async captureFrame(opts: CaptureFrameOptions): Promise<CapturedSample> {
    const staged = await this.renderFrame(opts);
    return staged.done;
  }

  /**
   * Main-thread stage: 3D render, exact annotations, silhouette polygon and 2D optical composite.
   * Returns as soon as the composite is snapshotted; `done` resolves once the worker has finished
   * sensor readout, noise synthesis and encoding — letting batch synthesis render the next frame meanwhile.
   */
  private async renderFrame(
    opts: CaptureFrameOptions,
  ): Promise<{ done: Promise<CapturedSample> }> {
    this.ensureInitialized();
    const renderer = this.renderer!;
    const scene = this.scene!;
    const targetGroup = this.targetGroup!;
    const camera = this.camera!;
    const sunLight = this.sunLight!;
    const earthFillLight = this.earthFillLight!;
    const compositeCanvas = this.compositeCanvas!;
    const maskCanvas = this.maskCanvas!;

    const maxAniso = renderer.capabilities.getMaxAnisotropy();
    const asset = await loadCachedSatelliteModel(opts.model, maxAniso);

    const modelKey = `${opts.model.id}::${opts.model.preview_url}`;
    if (this.activeModelKey !== modelKey) {
      targetGroup.clear();
      targetGroup.add(asset.templateScene.clone(true));
      this.activeModelKey = modelKey;
    }

    const res = opts.resolution;
    if (renderer.domElement.width !== res || renderer.domElement.height !== res) {
      renderer.setSize(res, res, false);
    }
    if (maskCanvas.width !== res || maskCanvas.height !== res) {
      maskCanvas.width = res;
      maskCanvas.height = res;
    }

    const quat = new THREE.Quaternion(...opts.quaternionXYZW).normalize();
    targetGroup.quaternion.copy(quat);
    targetGroup.position.set(0, 0, 0);
    targetGroup.updateMatrixWorld(true);

    const fovDeg = configureCalibratedCamera(
      camera,
      asset.geometry,
      quat,
      asset.effectiveRadiusM,
      opts.distanceKm,
      opts.shiftX,
      opts.shiftY,
      1,
      {
        opticsMode: opts.opticsMode,
        focalLengthMm: opts.focalLengthMm,
        sensorSizeMm: opts.sensorSizeMm,
        allowEdgeTruncation: opts.allowEdgeTruncation,
      },
    );

    configureSolarLighting(
      sunLight,
      earthFillLight,
      opts.sunAzimuthDeg,
      opts.sunElevationDeg,
      opts.sunIntensity,
      asset.effectiveRadiusM,
      opts.backdrop,
      scene,
    );

    renderer.clear();
    renderer.render(scene, camera);

    // Project exact full-resolution (stride = 1) 2D tight AABB, 2D Minimum-Area OBB, and 9 3D-OBB keypoints
    const projected = projectTargetAnnotations(asset.geometry, targetGroup, camera, res, res, 1);

    // Extract exact silhouette polygon (for YOLO-Seg & COCO) + foreground pixel occupancy from WebGL alpha
    const mCtx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
    mCtx.clearRect(0, 0, res, res);
    mCtx.drawImage(renderer.domElement, 0, 0);
    const rawRgba = mCtx.getImageData(0, 0, res, res);
    const { bbox, obb, polygonNorm, foregroundPixels } =
      visibleTargetAnnotations(projected, rawRgba.data, res);
    const foregroundRatio = foregroundPixels / (res * res);
    // Ownership of the (already fully consumed) RGBA copy moves to the worker for mask encoding.
    const maskRgba = opts.includeMask ? (rawRgba.data.buffer as ArrayBuffer) : undefined;

    // Composite orbital backdrop + optical PSF / directional motion smear + stray light (GPU 2D canvas)
    await ensureSpaceBackdropLoaded(opts.backdrop);
    const ctx = this.getCompositeContext(res);
    drawSpaceBackdrop(ctx, res, res, opts.backdrop, opts.seed);

    ctx.save();
    if (opts.psfBlurPx > 0.05) {
      ctx.filter = `blur(${opts.psfBlurPx.toFixed(2)}px)`;
    }
    if (opts.motionBlurPx > 0.25) {
      const rad = (opts.motionBlurAngleDeg * Math.PI) / 180;
      const dx = Math.cos(rad) * opts.motionBlurPx;
      const dy = Math.sin(rad) * opts.motionBlurPx;
      const taps: readonly [number, number][] = [
        [-1.0, 0.14],
        [-0.5, 0.22],
        [0.0, 0.28],
        [0.5, 0.22],
        [1.0, 0.14],
      ];
      for (const [t, weight] of taps) {
        ctx.globalAlpha = weight;
        ctx.drawImage(renderer.domElement, dx * t, dy * t);
      }
      ctx.globalAlpha = 1;
    } else {
      ctx.drawImage(renderer.domElement, 0, 0);
    }
    ctx.restore();

    if (opts.strayLight > 0.01) {
      drawOpticalStrayLight(
        ctx,
        res,
        res,
        opts.sunAzimuthDeg,
        opts.sunElevationDeg,
        opts.strayLight,
        opts.seed,
      );
    }

    const mime = opts.imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
    // Snapshot the composite; clean readout (`images/`), decoupled noise (`images_noisy/`),
    // thumbnail and mask encoding all run in the image worker.
    const frame = await createImageBitmap(compositeCanvas);
    const readout = runReadout({
      frame,
      res,
      colorMode: opts.colorMode,
      exposureScale: opts.exposureScale,
      noise: opts.noise,
      seed: tierNoiseSeed(opts.seed, opts.noise),
      mime,
      maskRgba,
    });

    const euler = new THREE.Euler().setFromQuaternion(quat, 'XYZ');
    const eulerDeg: [number, number, number] = [
      Number(THREE.MathUtils.radToDeg(euler.x).toFixed(2)),
      Number(THREE.MathUtils.radToDeg(euler.y).toFixed(2)),
      Number(THREE.MathUtils.radToDeg(euler.z).toFixed(2)),
    ];
    const solarPhaseDeg = computeSolarPhaseAngleDeg(opts.sunAzimuthDeg, opts.sunElevationDeg);
    const pose = {
      opticsMode: opts.opticsMode,
      quaternionXYZW: projected.cameraQuaternionXYZW,
      satQuatWXYZ: projected.satQuatWXYZ,
      camQuatWXYZ: projected.camQuatWXYZ,
      sixAngles: projected.sixAngles,
      payloadMountMatrix: buildPayloadMountMatrix(opts.payloadMountEulerDeg ?? [0, 0, 0]),
      eulerDeg,
      translationCamM: projected.translationCamM,
      distanceKm: Number(opts.distanceKm.toFixed(3)),
      fovDeg: Number(fovDeg.toFixed(4)),
      cameraIntrinsicsK: buildCameraIntrinsics(fovDeg, res, res),
      sunAzimuthDeg: Number(opts.sunAzimuthDeg.toFixed(2)),
      sunElevationDeg: Number(opts.sunElevationDeg.toFixed(2)),
      sunIntensity: Number(opts.sunIntensity.toFixed(2)),
      solarPhaseDeg,
      viewDirectionBody: projected.viewDirectionBody,
    };
    const keypoints = projected.keypoints;

    const done = readout.then(async (out): Promise<CapturedSample> => {
      const cleanSha256 = await sha256Hex(out.cleanBlob);
      const cleanUrl = URL.createObjectURL(out.cleanBlob);
      const noisyUrl = out.noisyBlob ? URL.createObjectURL(out.noisyBlob) : undefined;
      return {
        id: `sample_${Date.now()}_${opts.index}_${Math.random().toString(36).slice(2, 7)}`,
        index: opts.index,
        modelId: opts.model.id,
        modelName: opts.model.name,
        resolution: res,
        colorMode: opts.colorMode,
        backdropUsed: opts.backdrop,
        imageFormat: opts.imageFormat,
        imageUrl: noisyUrl ?? cleanUrl,
        thumbUrl: URL.createObjectURL(out.thumbBlob),
        cleanBlob: out.cleanBlob,
        cleanSha256,
        cleanUrl,
        noisyBlob: out.noisyBlob,
        noisyUrl,
        noisePreset: opts.noise,
        noiseSeed: opts.seed,
        exposureScale: opts.exposureScale,
        maskBlob: out.maskBlob,
        maskUrl: out.maskBlob ? URL.createObjectURL(out.maskBlob) : undefined,
        bbox,
        obb,
        segmentationNorm: polygonNorm,
        foregroundRatio,
        keypoints,
        pose,
        createdAt: new Date().toISOString(),
        source: opts.source,
      };
    });
    return { done };
  }

  /**
   * Renders a pure-background negative sample (no target spacecraft) with Earth cloud decks,
   * atmospheric limb, starfields, optical stray-light glare, and sensor noise for false-positive suppression.
   */
  async captureNegativeFrame(opts: NegativeFrameOptions): Promise<CapturedSample> {
    const staged = await this.renderNegativeFrame(opts);
    return staged.done;
  }

  private async renderNegativeFrame(
    opts: NegativeFrameOptions,
  ): Promise<{ done: Promise<CapturedSample> }> {
    this.ensureInitialized();
    const res = opts.resolution;

    await ensureSpaceBackdropLoaded(opts.backdrop);
    const ctx = this.getCompositeContext(res);
    drawSpaceBackdrop(ctx, res, res, opts.backdrop, opts.seed);

    if (opts.strayLight > 0.01) {
      drawOpticalStrayLight(
        ctx,
        res,
        res,
        opts.sunAzimuthDeg,
        opts.sunElevationDeg,
        opts.strayLight,
        opts.seed,
      );
    }

    const mime = opts.imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
    const frame = await createImageBitmap(this.compositeCanvas!);
    const readout = runReadout({
      frame,
      res,
      colorMode: opts.colorMode,
      exposureScale: opts.exposureScale,
      noise: opts.noise,
      seed: tierNoiseSeed(opts.seed, opts.noise),
      mime,
      maskRgba: opts.includeMask ? 'blank' : undefined,
    });

    const zeroSatQuat = { W: 1, X: 0, Y: 0, Z: 0 };
    const defaultCamQuat = { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 };
    const zeroBox = {
      xmin: 0,
      ymin: 0,
      xmax: 0,
      ymax: 0,
      cxNorm: 0,
      cyNorm: 0,
      wNorm: 0,
      hNorm: 0,
      areaRatio: 0,
    };
    const zeroObb: OrientedBox2D = {
      corners: [
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
      ],
      cornersNorm: [0, 0, 0, 0, 0, 0, 0, 0],
      cx: 0,
      cy: 0,
      width: 0,
      height: 0,
      angleDeg: 0,
      areaRatio: 0,
    };

    const done = readout.then(async (out): Promise<CapturedSample> => {
      const cleanSha256 = await sha256Hex(out.cleanBlob);
      const cleanUrl = URL.createObjectURL(out.cleanBlob);
      const noisyUrl = out.noisyBlob ? URL.createObjectURL(out.noisyBlob) : undefined;
      return {
        id: `neg_${Date.now()}_${opts.index}_${Math.random().toString(36).slice(2, 7)}`,
        index: opts.index,
        modelId: 'bg_negative',
        modelName: '纯背景负样本 (抗误检)',
        isNegative: true,
        resolution: res,
        colorMode: opts.colorMode,
        backdropUsed: opts.backdrop,
        imageFormat: opts.imageFormat,
        imageUrl: noisyUrl ?? cleanUrl,
        thumbUrl: URL.createObjectURL(out.thumbBlob),
        cleanBlob: out.cleanBlob,
        cleanSha256,
        cleanUrl,
        noisyBlob: out.noisyBlob,
        noisyUrl,
        noisePreset: opts.noise,
        noiseSeed: opts.seed,
        exposureScale: opts.exposureScale,
        maskBlob: out.maskBlob,
        maskUrl: out.maskBlob ? URL.createObjectURL(out.maskBlob) : undefined,
        bbox: zeroBox,
        obb: zeroObb,
        segmentationNorm: [],
        foregroundRatio: 0,
        keypoints: [],
        pose: {
          opticsMode: 'auto_fit',
          quaternionXYZW: [0, 0, 0, 1],
          satQuatWXYZ: zeroSatQuat,
          camQuatWXYZ: defaultCamQuat,
          sixAngles: computeSixSphericalAngles(zeroSatQuat, defaultCamQuat),
          payloadMountMatrix: buildPayloadMountMatrix([0, 0, 0]),
          eulerDeg: [0, 0, 0],
          translationCamM: [0, 0, 0],
          distanceKm: 0,
          fovDeg: 0.4,
          cameraIntrinsicsK: buildCameraIntrinsics(0.4, res, res),
          sunAzimuthDeg: Number(opts.sunAzimuthDeg.toFixed(2)),
          sunElevationDeg: Number(opts.sunElevationDeg.toFixed(2)),
          sunIntensity: 0,
          solarPhaseDeg: computeSolarPhaseAngleDeg(opts.sunAzimuthDeg, opts.sunElevationDeg),
          viewDirectionBody: [0, 0, 1],
        },
        createdAt: new Date().toISOString(),
        source: opts.source,
      };
    });
    return { done };
  }

  /**
   * Executes multi-class domain-randomized batch dataset synthesis.
   * Rendering stays on the main thread while up to {@link MAX_FRAMES_IN_FLIGHT} previous frames are
   * read out / noised / encoded in the image worker, with batched UI flushing and 50 ms yielding.
   */
  async runBatchSynthesis(
    models: SatelliteModel[],
    config: BatchSynthConfig,
    startIndex: number,
    signal: AbortSignal,
    onSamplesBatch: (batch: CapturedSample[]) => void,
    onProgress: (info: BatchProgressInfo) => void,
  ): Promise<{ captured: number; skipped: number }> {
    if (models.length === 0) return { captured: 0, skipped: 0 };
    if (!Number.isInteger(config.samplesPerModel) || config.samplesPerModel < 1 || config.samplesPerModel > 1000) {
      throw new Error('每款采集张数应为 1 到 1000 的整数。');
    }

    const rng = new SeededRandom(config.seed);
    const positiveTotal = models.length * config.samplesPerModel;
    const negativeRatio = Math.max(0, Math.min(0.3, config.negativeRatio ?? 0));
    let total = positiveTotal + Math.round(positiveTotal * negativeRatio);
    const minDist = Math.min(config.distanceRangeKm[0], config.distanceRangeKm[1]);
    const maxDist = Math.max(config.distanceRangeKm[0], config.distanceRangeKm[1]);
    const minEl = Math.min(config.sunElevationRange[0], config.sunElevationRange[1]);
    const maxEl = Math.max(config.sunElevationRange[0], config.sunElevationRange[1]);
    const minInt = Math.min(config.sunIntensityRange[0], config.sunIntensityRange[1]);
    const maxInt = Math.max(config.sunIntensityRange[0], config.sunIntensityRange[1]);

    const mixedChoices: ConcreteBackdrop[] = [
      'starfield',
      'starfield',
      'earth_limb',
      'earth_nadir',
      'black',
    ];

    const haltonOffsetU = rng.next();
    const haltonOffsetV = rng.next();

    let completed = 0;
    let skipped = 0;
    /** Accepted frames, including those still being encoded. */
    let issued = 0;
    const startedAt = performance.now();
    let lastFlushAt = startedAt;
    let lastYieldAt = startedAt;
    let pendingBatch: CapturedSample[] = [];
    const inFlight: { done: Promise<CapturedSample>; label: string }[] = [];

    const flushPending = () => {
      if (pendingBatch.length > 0) {
        const toSend = pendingBatch;
        pendingBatch = [];
        onSamplesBatch(toSend);
      }
    };

    const report = async (label: string) => {
      completed++;

      const now = performance.now();
      if (now - lastFlushAt >= 120 || completed === total) {
        lastFlushAt = now;
        flushPending();
        const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
        onProgress({
          completed,
          total,
          skipped,
          currentModelName: label,
          samplesPerSec: Number((completed / elapsedSec).toFixed(1)),
        });
      }
      if (now - lastYieldAt >= 50 || completed === total) {
        await yieldToMain();
        lastYieldAt = performance.now();
      }
    };

    const settle = async (job: { done: Promise<CapturedSample>; label: string }) => {
      pendingBatch.push(await job.done);
      await report(job.label);
    };

    const enqueue = async (job: { done: Promise<CapturedSample>; label: string }) => {
      issued++;
      inFlight.push(job);
      if (inFlight.length >= MAX_FRAMES_IN_FLIGHT) {
        await settle(inFlight.shift()!);
      }
    };

    try {
      for (let mIdx = 0; mIdx < models.length; mIdx++) {
        const model = models[mIdx];
        if (signal.aborted) break;

        const flybyStart = sampleUniformQuaternion(rng);
        const flybyEnd = sampleUniformQuaternion(rng);

        for (let i = 0; i < config.samplesPerModel; i++) {
          if (signal.aborted) break;

          let quat: [number, number, number, number];
          let distanceKm: number;
          let shiftX: number;
          let shiftY: number;

          const strategy: SamplingStrategy = config.strategy;
          const progressNorm = config.samplesPerModel > 1 ? i / (config.samplesPerModel - 1) : 0;

          if (strategy === 'custom_trajectory') {
            const interp = interpolateTrajectoryWaypoints(config.trajectoryWaypoints, progressNorm);
            quat = interp.quaternionXYZW;
            distanceKm = interp.distanceKm;
            if (config.maxShiftRatio > 0) {
              const [jitterX, jitterY] = sampleStratifiedShift2D(
                startIndex + issued + skipped,
                config.maxShiftRatio,
                haltonOffsetU,
                haltonOffsetV,
              );
              shiftX = Math.max(-0.95, Math.min(0.95, interp.shiftX + jitterX));
              shiftY = Math.max(-0.95, Math.min(0.95, interp.shiftY + jitterY));
            } else {
              shiftX = interp.shiftX;
              shiftY = interp.shiftY;
            }
          } else {
            if (strategy === 'fibonacci_sphere') {
              quat = sampleFibonacciAttitude(i, config.samplesPerModel, rng);
            } else if (strategy === 'flyby_sequence') {
              quat = sampleFlybyAttitude(i, config.samplesPerModel, flybyStart, flybyEnd);
            } else {
              quat = sampleUniformQuaternion(rng);
            }

            distanceKm =
              strategy === 'flyby_sequence' && config.samplesPerModel > 1
                ? maxDist - (maxDist - minDist) * progressNorm
                : rng.range(minDist, maxDist);

            [shiftX, shiftY] = sampleStratifiedShift2D(
              startIndex + issued + skipped,
              config.maxShiftRatio,
              haltonOffsetU,
              haltonOffsetV,
            );
          }

          const sunAzimuthDeg = config.randomizeSun ? rng.range(-180, 180) : 42;
          const sunElevationDeg = config.randomizeSun ? rng.range(minEl, maxEl) : 28;
          const sunIntensity = config.randomizeSun ? rng.range(minInt, maxInt) : 3.2;

          const backdrop: ConcreteBackdrop =
            config.backdrop === 'mixed' ? rng.pick(mixedChoices) : config.backdrop;

          const exposureScale =
            config.exposureJitter > 0
              ? 1 + rng.range(-config.exposureJitter, config.exposureJitter)
              : 1;

          const useTruncation = config.allowEdgeTruncation && rng.next() < 0.2;
          const strayLight =
            config.strayLightProb > 0 && rng.next() < config.strayLightProb
              ? rng.range(0.18, 0.65)
              : 0;
          const motionBlurPx =
            config.maxMotionBlurPx > 0.1 && rng.next() < 0.35
              ? rng.range(0.3, config.maxMotionBlurPx)
              : 0;
          const motionBlurAngleDeg = rng.range(0, 180);

          const frameSeed = rng.int(1, 0x7fffffff);

          const staged = await this.renderFrame({
            model,
            index: startIndex + issued + 1,
            opticsMode: config.opticsMode,
            focalLengthMm: config.focalLengthMm,
            sensorSizeMm: config.sensorSizeMm,
            allowEdgeTruncation: useTruncation,
            quaternionXYZW: quat,
            distanceKm,
            shiftX,
            shiftY,
            sunAzimuthDeg,
            sunElevationDeg,
            sunIntensity,
            backdrop,
            colorMode: config.colorMode,
            resolution: config.resolution,
            imageFormat: config.imageFormat,
            psfBlurPx: config.psfBlurPx,
            motionBlurPx,
            motionBlurAngleDeg,
            strayLight,
            noise: config.noise,
            exposureScale,
            includeMask: config.includeMasks,
            payloadMountEulerDeg: config.payloadMountEulerDeg,
            seed: frameSeed,
            source: 'batch',
          }).catch((error: unknown) => {
            if (error instanceof InvisibleTargetError) return null;
            throw error;
          });
          if (!staged) {
            skipped++;
            // Preserve the original trajectory and RNG sequence. Only accepted frames need negatives.
            total = positiveTotal + Math.round((positiveTotal - skipped) * negativeRatio);
            await report(model.name);
            continue;
          }
          await enqueue({ done: staged.done, label: model.name });
        }
      }

      // Hard-negative background-only frames (clouds, Earth limb, stars, stray glare).
      // A pure-black negative carries no distractor signal, so 'black' datasets also cycle real backdrops.
      const hardNegBackdrops: ConcreteBackdrop[] = [
        'earth_nadir',
        'earth_limb',
        'starfield',
        'earth_nadir',
      ];
      const negTotal = total - positiveTotal;
      for (let n = 0; n < negTotal; n++) {
        if (signal.aborted) break;
        const backdrop: ConcreteBackdrop =
          config.backdrop === 'mixed' || config.backdrop === 'black'
            ? hardNegBackdrops[n % hardNegBackdrops.length]
            : config.backdrop;
        const sunAzimuthDeg = rng.range(-180, 180);
        const sunElevationDeg = rng.range(minEl, maxEl);
        const strayLight = rng.next() < Math.max(0.35, config.strayLightProb) ? rng.range(0.2, 0.65) : 0;
        const exposureScale =
          config.exposureJitter > 0
            ? 1 + rng.range(-config.exposureJitter, config.exposureJitter)
            : 1;

        const staged = await this.renderNegativeFrame({
          index: startIndex + issued + 1,
          resolution: config.resolution,
          colorMode: config.colorMode,
          backdrop,
          imageFormat: config.imageFormat,
          sunAzimuthDeg,
          sunElevationDeg,
          strayLight,
          noise: config.noise,
          exposureScale,
          includeMask: config.includeMasks,
          seed: rng.int(1, 0x7fffffff),
          source: 'batch',
        });
        await enqueue({ done: staged.done, label: '纯背景负样本' });
      }

      // Drain frames still being encoded (also after abort, so finished work is kept).
      while (inFlight.length > 0) {
        await settle(inFlight.shift()!);
      }
    } catch (err) {
      for (const job of inFlight) job.done.catch(() => undefined);
      inFlight.length = 0;
      throw err;
    } finally {
      flushPending();
    }
    return { captured: issued, skipped };
  }

  dispose(): void {
    this.targetGroup?.clear();
    this.envTarget?.dispose();
    this.sunLight?.shadow.dispose();
    this.renderer?.dispose();
    this.renderer = null;
    this.scene = null;
    this.targetGroup = null;
    this.camera = null;
    this.activeModelKey = '';
  }
}

export interface NegativeFrameOptions {
  index: number;
  resolution: ResolutionOption;
  colorMode: SensorColorMode;
  backdrop: ConcreteBackdrop;
  imageFormat: 'png' | 'jpeg';
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  strayLight: number;
  noise: NoisePreset;
  exposureScale: number;
  includeMask: boolean;
  seed: number;
  source: 'shutter' | 'batch';
}

/**
 * Synthesizes one noise tier directly from an existing clean image Blob in the image worker,
 * without touching WebGL or re-rendering 3D geometry (Phase 2 Priority 4).
 */
export async function synthesizeNoisyBlobFromClean(
  cleanBlob: Blob,
  resolution: ResolutionOption,
  colorMode: SensorColorMode,
  noisePreset: NoisePreset,
  imageFormat: 'png' | 'jpeg',
  seed: number,
): Promise<Blob> {
  if (noisePreset === 'none') return cleanBlob;
  const { noisyBlob } = await runRenoise({
    cleanBlob,
    res: resolution,
    colorMode,
    noise: noisePreset,
    seed,
    mime: imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
    wantThumb: false,
  });
  if (!noisyBlob) throw new Error('噪声图合成失败');
  return noisyBlob;
}

/**
 * Re-applies a new sensor noise preset across all existing samples by reusing each sample's
 * stored lossless `cleanBlob`. Zero 3D re-rendering is performed; when `targetNoise === 'none'`,
 * `noisyBlob` and `noisyUrl` are cleared so exported packages contain zero noisy files.
 */
export async function regenerateSamplesNoise(
  samples: CapturedSample[],
  targetNoise: NoisePreset,
  onProgress?: (done: number, total: number) => void,
): Promise<CapturedSample[]> {
  if (samples.length === 0) return [];
  // Keep all previous URLs alive until every replacement image is available.
  const replacements: Awaited<ReturnType<typeof runRenoise>>[] = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const result = await runRenoise({
      cleanBlob: s.cleanBlob,
      res: s.resolution,
      colorMode: s.colorMode,
      noise: targetNoise,
      seed: tierNoiseSeed(s.noiseSeed, targetNoise),
      mime: s.imageFormat === 'jpeg' ? 'image/jpeg' : 'image/png',
      wantThumb: true,
    });
    replacements.push(result);
    onProgress?.(i + 1, samples.length);
  }

  return samples.map((s, i) => {
    const { noisyBlob, thumbBlob } = replacements[i];
    if (s.noisyUrl && s.noisyUrl !== s.cleanUrl) URL.revokeObjectURL(s.noisyUrl);
    if (s.thumbUrl && s.thumbUrl !== s.cleanUrl) URL.revokeObjectURL(s.thumbUrl);

    const noisyUrl = noisyBlob ? URL.createObjectURL(noisyBlob) : undefined;
    return {
      ...s,
      noisePreset: targetNoise,
      noisyBlob,
      noisyUrl,
      imageUrl: noisyUrl ?? s.cleanUrl,
      thumbUrl: thumbBlob ? URL.createObjectURL(thumbBlob) : s.cleanUrl,
    };
  });
}
