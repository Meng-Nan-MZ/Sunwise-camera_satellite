import type { BatchSynthConfig, DistanceMode, ManualCameraState, TrajectoryWaypoint } from '../types.ts';

const DEFAULT_TRAJECTORY_WAYPOINTS: TrajectoryWaypoint[] = [
  { id: 'wp_start', label: '起点', eulerDeg: [0, -180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
  { id: 'wp_end', label: '终点', eulerDeg: [0, 180, 0], distanceKm: 20, shiftX: 0, shiftY: 0 },
];

interface RecipePreset {
  id: string;
  label: string;
  sub: string;
  patch: Partial<BatchSynthConfig>;
}

export const DATASET_RECIPES: RecipePreset[] = [
  {
    id: 'pose_benchmark',
    label: '位姿真值基准',
    sub: '20 张/款 · 1024 纯黑无噪',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'fibonacci_sphere',
      samplesPerModel: 20,
      resolution: 1024,
      colorMode: 'mono',
      distanceMode: 'range',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: true,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
  {
    id: 'custom_sweep',
    label: '自定义轨迹扫描',
    sub: '24 张/款 · 可控姿态/距离',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'custom_trajectory',
      samplesPerModel: 24,
      resolution: 1024,
      colorMode: 'mono',
      distanceMode: 'trajectory',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: false,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
  {
    id: 'yolo_pro',
    label: 'YOLO 泛化检测',
    sub: '40 张/款 · 混合域抗干扰',
    patch: {
      opticsMode: 'auto_fit',
      strategy: 'fibonacci_sphere',
      samplesPerModel: 40,
      resolution: 1024,
      colorMode: 'mono',
      distanceMode: 'range',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0.82,
      allowEdgeTruncation: false,
      negativeRatio: 0.08,
      backdrop: 'mixed',
      randomizeSun: true,
      psfBlurPx: 0.3,
      strayLightProb: 0.15,
      maxMotionBlurPx: 0.8,
      noise: 'low',
      exposureJitter: 0.1,
    },
  },
  {
    id: 'speed_6dof',
    label: '固定内参位姿',
    sub: '60 张/款 · 恒定矩阵 K',
    patch: {
      opticsMode: 'physical_fixed',
      focalLengthMm: 1200,
      sensorSizeMm: 7.06,
      strategy: 'fibonacci_sphere',
      samplesPerModel: 60,
      resolution: 1024,
      colorMode: 'mono',
      distanceMode: 'range',
      distanceRangeKm: [10, 30],
      maxShiftRatio: 0.45,
      allowEdgeTruncation: false,
      negativeRatio: 0,
      backdrop: 'black',
      randomizeSun: true,
      psfBlurPx: 0,
      strayLightProb: 0,
      maxMotionBlurPx: 0,
      noise: 'none',
      exposureJitter: 0,
    },
  },
];

interface BatchSettings {
  config: BatchSynthConfig;
  recipe: RecipePreset | null;
}

export const INITIAL_BATCH_SETTINGS: BatchSettings = {
  recipe: DATASET_RECIPES[0],
  config: {
    opticsMode: 'auto_fit',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
    strategy: 'fibonacci_sphere',
    samplesPerModel: 20,
    resolution: 1024,
    colorMode: 'mono',
    imageFormat: 'png',
    includeMasks: true,
    distanceMode: 'range',
    distanceRangeKm: [10, 30],
    trajectoryWaypoints: DEFAULT_TRAJECTORY_WAYPOINTS,
    maxShiftRatio: 0,
    allowEdgeTruncation: false,
    negativeRatio: 0,
    randomizeSun: true,
    sunElevationRange: [-40, 65],
    sunIntensityRange: [2.0, 4.4],
    backdrop: 'black',
    psfBlurPx: 0,
    maxMotionBlurPx: 0,
    strayLightProb: 0,
    noise: 'none',
    exposureJitter: 0,
    trainSplitRatio: 0.8,
    seed: 42,
    payloadMountEulerDeg: [0, 0, 0],
  },
};

export function updateBatchSettings(
  state: BatchSettings,
  change: RecipePreset | ((config: BatchSynthConfig) => BatchSynthConfig),
): BatchSettings {
  const prev = state.config;
  if (typeof change !== 'function') {
    return { config: { ...prev, ...change.patch }, recipe: change };
  }

  let config = change(prev);
  if (config.strategy !== 'custom_trajectory' && config.distanceMode === 'trajectory') {
    config = { ...config, distanceMode: 'range' };
  }
  const changed = config.strategy !== prev.strategy
    || config.samplesPerModel !== prev.samplesPerModel
    || config.distanceMode !== prev.distanceMode
    || config.distanceRangeKm[0] !== prev.distanceRangeKm[0]
    || config.distanceRangeKm[1] !== prev.distanceRangeKm[1];
  // Returning to the same values doesn't reapply a preset.
  return { config, recipe: changed ? null : state.recipe };
}

/** Previewing an authored path must not overwrite a fixed manual distance. */
export function trajectoryPreviewPose(
  point: Omit<TrajectoryWaypoint, 'id'>,
  mode: DistanceMode | undefined,
): Partial<ManualCameraState> {
  return {
    eulerDeg: [...point.eulerDeg],
    ...(mode === 'manual' ? {} : { distanceKm: point.distanceKm }),
    shiftX: point.shiftX ?? 0,
    shiftY: point.shiftY ?? 0,
  };
}
