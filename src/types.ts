export type BackdropMode = 'black' | 'starfield' | 'earth_limb' | 'earth_nadir' | 'mixed';
export type ConcreteBackdrop = 'black' | 'starfield' | 'earth_limb' | 'earth_nadir';
export type SensorColorMode = 'mono' | 'rgb';
export type DistanceMode = 'manual' | 'range' | 'trajectory';
export type SamplingStrategy =
  | 'fibonacci_sphere'
  | 'random_so3'
  | 'flyby_sequence'
  | 'custom_trajectory';
export type NoisePreset = 'none' | 'low' | 'medium' | 'high';
export type ResolutionOption = 512 | 640 | 1024;
export type OpticsMode = 'auto_fit' | 'physical_fixed';
export type ThemeMode = 'light' | 'dark' | 'system';
export type ExportStructureMode = 'concise' | 'multitask';

export interface QuatWXYZ {
  W: number;
  X: number;
  Y: number;
  Z: number;
}

export interface SixSphericalAngles {
  /** Planar projection angles [alpha_x, alpha_y, alpha_z] in [0, 2*pi) rad */
  alphaRad: [number, number, number];
  /** Spatial polar angles [beta_x, beta_y, beta_z] in [0, pi] rad */
  betaRad: [number, number, number];
  /** Planar projection angles in [0, 360) deg */
  alphaDeg: [number, number, number];
  /** Spatial polar angles in [0, 180] deg */
  betaDeg: [number, number, number];
  /** Packed 6-element ONNX vector [alpha_x, alpha_y, alpha_z, beta_x, beta_y, beta_z] in radians */
  vector6Rad: [number, number, number, number, number, number];
}

export interface TrajectoryWaypoint {
  id: string;
  label?: string;
  eulerDeg: [number, number, number];
  distanceKm: number;
  shiftX?: number;
  shiftY?: number;
}

export interface SatelliteModel {
  id: string;
  name: string;
  configuration: string;
  radius_m: number;
  preview_url: string;
  physical_scale_calibrated?: boolean;
  isCustom?: boolean;
}

export interface ManualCameraState {
  opticsMode: OpticsMode;
  focalLengthMm: number;
  sensorSizeMm: number;
  eulerDeg: [number, number, number];
  distanceKm: number;
  /** Normalized sensor off-center shift in [-0.95, 0.95] */
  shiftX: number;
  shiftY: number;
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  sunIntensity: number;
  backdrop: ConcreteBackdrop;
  colorMode: SensorColorMode;
  resolution: ResolutionOption;
  psfBlurPx: number;
  motionBlurPx: number;
  motionBlurAngleDeg: number;
  strayLight: number;
  noise: NoisePreset;
  includeMask: boolean;
  /** Target satellite payload camera installation Euler angles (deg) relative to body frame */
  payloadMountEulerDeg: [number, number, number];
}

export interface BatchSynthConfig {
  opticsMode: OpticsMode;
  focalLengthMm: number;
  sensorSizeMm: number;
  strategy: SamplingStrategy;
  samplesPerModel: number;
  resolution: ResolutionOption;
  colorMode: SensorColorMode;
  imageFormat: 'png' | 'jpeg';
  includeMasks: boolean;
  /** Older configs omit this and follow the original sampling strategy. */
  distanceMode?: DistanceMode;
  /** Snapshot of the viewfinder distance at batch start, required in manual mode. */
  manualDistanceKm?: number;
  distanceRangeKm: [number, number];
  /** Waypoints used when strategy === 'custom_trajectory' (supports 2+ keyframes or recorded path) */
  trajectoryWaypoints: TrajectoryWaypoint[];
  /** 0 = dead-center, 0.7 = shift across 70% of available frame margin */
  maxShiftRatio: number;
  /** Allow ~20% of close-range samples to partially clip at sensor edges for occlusion robustness */
  allowEdgeTruncation: boolean;
  /** Ratio [0, 0.25] of pure-background negative frames (empty YOLO .txt) to suppress false positives on clouds/glare */
  negativeRatio: number;
  randomizeSun: boolean;
  sunElevationRange: [number, number];
  sunIntensityRange: [number, number];
  backdrop: BackdropMode;
  psfBlurPx: number;
  maxMotionBlurPx: number;
  strayLightProb: number;
  noise: NoisePreset;
  exposureJitter: number;
  trainSplitRatio: number;
  seed: number;
  payloadMountEulerDeg: [number, number, number];
}

export interface BoundingBox2D {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
  cxNorm: number;
  cyNorm: number;
  wNorm: number;
  hNorm: number;
  areaRatio: number;
}

export interface OrientedBox2D {
  /** 4 corners in pixel coordinates [u, v] in cyclic order */
  corners: [[number, number], [number, number], [number, number], [number, number]];
  /** Flattened normalized [x1, y1, x2, y2, x3, y3, x4, y4] in [0, 1] for Ultralytics YOLO-OBB */
  cornersNorm: [number, number, number, number, number, number, number, number];
  cx: number;
  cy: number;
  width: number;
  height: number;
  angleDeg: number;
  areaRatio: number;
}

export interface Keypoint2D {
  name: string;
  u: number;
  v: number;
  uNorm: number;
  vNorm: number;
  depthM: number;
  inFrame: boolean;
}

export interface Pose6DoF {
  opticsMode: OpticsMode;
  /** Hamilton XYZW rotation from the Three.js model root to the OpenCV observation camera. */
  quaternionXYZW: [number, number, number, number];
  /** Model origin in the OpenCV camera frame, in metres (+X right, +Y down, +Z forward). */
  translationCamM: [number, number, number];
  /** Left-handed target body to left-handed world, Hamilton WXYZ. */
  satQuatWXYZ: QuatWXYZ;
  /** Left-handed observation camera to left-handed world, Hamilton WXYZ. */
  camQuatWXYZ: QuatWXYZ;
  /** Phase 1 ONNX 6 spherical attitude angles (alpha_x,y,z in [0, 2pi), beta_x,y,z in [0, pi]) */
  sixAngles: SixSphericalAngles;
  /** 4x4 homogeneous installation matrix of target satellite payload camera */
  payloadMountMatrix: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ];
  distanceKm: number;
  fovDeg: number;
  cameraIntrinsicsK: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  sunAzimuthDeg: number;
  sunElevationDeg: number;
  sunIntensity: number;
  /** Angle [0, 180] deg between camera line-of-sight and solar illumination vector */
  solarPhaseDeg: number;
  /** Unit vector of camera position in satellite body frame (for coverage sphere) */
  viewDirectionBody: [number, number, number];
}

export interface CapturedSample {
  id: string;
  index: number;
  modelId: string;
  modelName: string;
  /** True for background-only hard-negative samples (empty YOLO .txt label, 0 COCO annotations) */
  isNegative?: boolean;
  /** True when the projected mesh extends beyond the sensor boundary. */
  isTruncated: boolean;
  resolution: ResolutionOption;
  colorMode: SensorColorMode;
  backdropUsed: ConcreteBackdrop;
  imageFormat: 'png' | 'jpeg';
  /** Active display image URL (equals cleanUrl when noisePreset === 'none', else noisyUrl) */
  imageUrl: string;
  thumbUrl: string;
  /** Encoded thumbnail size, excluding URLs that alias the clean image. */
  thumbBytes?: number;
  /**
   * Lossless noiseless encoded render, held as a single Blob (no duplicate Uint8Array copy).
   * Object URLs are created directly from these Blobs; export reads them lazily.
   */
  cleanBlob: Blob;
  /** Encoded clean image fingerprint. Repeated captures stay in the same split. */
  cleanSha256?: string;
  cleanUrl: string;
  /** Optional noisy encoded image (undefined when noisePreset === 'none') */
  noisyBlob?: Blob;
  noisyUrl?: string;
  noisePreset: NoisePreset;
  noiseSeed: number;
  exposureScale: number;
  maskBlob?: Blob;
  maskUrl?: string;
  bbox: BoundingBox2D;
  obb: OrientedBox2D;
  /** Flattened normalized polygon [x1, y1, x2, y2, ...] in [0, 1] for YOLO-Seg & MS-COCO */
  segmentationNorm: number[];
  /** Exact fraction of sensor pixels occupied by spacecraft silhouette */
  foregroundRatio: number;
  keypoints: Keypoint2D[];
  pose: Pose6DoF;
  createdAt: string;
  source: 'shutter' | 'batch';
}

export interface LiveTelemetry {
  bbox: BoundingBox2D | null;
  obb: OrientedBox2D | null;
  keypoints: Keypoint2D[];
  viewDirectionBody: [number, number, number];
  satQuatWXYZ: QuatWXYZ;
  camQuatWXYZ: QuatWXYZ;
  sixAngles: SixSphericalAngles;
  solarPhaseDeg: number;
  fovDeg: number;
  vertexCount: number;
  triangleCount: number;
  dimensionsM: [number, number, number];
}
