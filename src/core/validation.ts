import type { CaptureFrameOptions, NegativeFrameOptions } from './captureEngine.ts';
import type { BatchSynthConfig, ManualCameraState, TrajectoryWaypoint } from '../types.ts';

// The viewfinder wheel allows closer approaches than the random batch distance range.
// Recorded waypoints must retain the full wheel and panning ranges.
export const CAPTURE_LIMITS = {
  samplesPerModel: [1, 1000],
  focalLengthMm: [10, 5000],
  sensorSizeMm: [1, 50],
  batchDistanceKm: [1, 150],
  distanceKm: [0.5, 150],
  shift: [-0.95, 0.95],
  seed: [0, 0xffffffff],
} as const;

type Bounds = readonly [number, number];
const backdrops = ['black', 'starfield', 'earth_limb', 'earth_nadir'];

function finite(label: string, value: number) {
  if (!Number.isFinite(value)) throw new Error(`${label}必须是有限数值。`);
}

function between(label: string, value: number, [min, max]: Bounds) {
  finite(label, value);
  if (value < min && !Number.isFinite(max)) throw new Error(`${label}不能低于 ${min}。`);
  if (value < min || value > max) throw new Error(`${label}应在 ${min} 到 ${max} 之间。`);
}

function integer(label: string, value: number, bounds: Bounds) {
  between(label, value, bounds);
  if (!Number.isSafeInteger(value)) throw new Error(`${label}必须是整数。`);
}

function choice(label: string, value: string | number, options: readonly (number | string)[]) {
  if (!options.includes(value)) throw new Error(`${label}无效，可选值为 ${options.join('、')}。`);
}

function flag(label: string, value: boolean) {
  if (typeof value !== 'boolean') throw new Error(`${label}必须为布尔值。`);
}

function numbers(label: string, values: readonly number[], length: number) {
  if (!Array.isArray(values) || values.length !== length) {
    throw new Error(`${label}需要 ${length} 个数值。`);
  }
  // Indexed iteration also rejects holes, unlike Array.prototype.every.
  for (let i = 0; i < length; i++) finite(label, values[i]);
}

function interval(label: string, values: Bounds, bounds: Bounds) {
  numbers(label, values, 2);
  between(`${label}下限`, values[0], bounds);
  between(`${label}上限`, values[1], bounds);
  if (values[0] > values[1]) throw new Error(`${label}下限不能高于上限。`);
}

function angles(label: string, euler: readonly number[]) {
  numbers(label, euler, 3);
  // Do not wrap multi-turn rotations. Extreme inputs lose even one-degree precision
  // and can overflow the subtraction used to subdivide a trajectory segment.
  if (euler.some(deg => Math.abs(deg) > Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label}超出可精确表示的角度范围。`);
  }
}

function sensor(opts: Pick<ManualCameraState, 'resolution' | 'colorMode' | 'noise'>) {
  choice('分辨率', opts.resolution, [512, 640, 1024]);
  choice('色彩通道', opts.colorMode, ['mono', 'rgb']);
  choice('噪声档位', opts.noise, ['none', 'low', 'medium', 'high']);
}

export function validateOptics(opts: ManualCameraState | CaptureFrameOptions | BatchSynthConfig) {
  choice('镜头模式', opts.opticsMode, ['auto_fit', 'physical_fixed']);
  between('焦距（mm）', opts.focalLengthMm, CAPTURE_LIMITS.focalLengthMm);
  between('靶面尺寸（mm）', opts.sensorSizeMm, CAPTURE_LIMITS.sensorSizeMm);
  between('光学模糊（px）', opts.psfBlurPx, [0, 2.5]);
}

function frame(opts: ManualCameraState | NegativeFrameOptions) {
  sensor(opts);
  choice('拍摄背景', opts.backdrop, backdrops);
  between('太阳方位角（°）', opts.sunAzimuthDeg, [-180, 180]);
  between('太阳高度角（°）', opts.sunElevationDeg, [-85, 85]);
  between('杂散光强度', opts.strayLight, [0, 0.85]);
  flag('生成掩膜', opts.includeMask);
}

function target(opts: ManualCameraState | CaptureFrameOptions) {
  validateOptics(opts);
  between('拍摄距离（km）', opts.distanceKm, CAPTURE_LIMITS.distanceKm);
  between('水平偏移', opts.shiftX, CAPTURE_LIMITS.shift);
  between('垂直偏移', opts.shiftY, CAPTURE_LIMITS.shift);
  between('太阳光强', opts.sunIntensity, [0, Infinity]);
  between('运动模糊（px）', opts.motionBlurPx, [0, 4]);
  finite('运动模糊方向', opts.motionBlurAngleDeg);
}

export function validateManualCamera(manual: ManualCameraState): void {
  if (!manual) throw new Error('缺少手动拍摄参数。');
  frame(manual);
  target(manual);
  angles('卫星姿态', manual.eulerDeg);
  angles('载荷安装角', manual.payloadMountEulerDeg);
}

export function validateTrajectory(waypoints: readonly TrajectoryWaypoint[]): void {
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    throw new Error('自定义轨迹至少需要 2 个关键帧。');
  }
  for (const [index, waypoint] of waypoints.entries()) {
    const label = `第 ${index + 1} 个关键帧`;
    if (!waypoint) throw new Error(`${label}缺失。`);
    angles(label + '姿态', waypoint.eulerDeg);
    between(label + '距离（km）', waypoint.distanceKm, CAPTURE_LIMITS.distanceKm);
    if (waypoint.shiftX !== undefined) {
      between(label + '水平偏移', waypoint.shiftX, CAPTURE_LIMITS.shift);
    }
    if (waypoint.shiftY !== undefined) {
      between(label + '垂直偏移', waypoint.shiftY, CAPTURE_LIMITS.shift);
    }
  }
}

export function batchDistanceMode(config: BatchSynthConfig) {
  return config.distanceMode === undefined
    ? (config.strategy === 'custom_trajectory' ? 'trajectory' : 'range')
    : config.distanceMode;
}

export function validateBatchConfig(config: BatchSynthConfig, startIndex = 0): void {
  if (!config) throw new Error('缺少批量合成参数。');
  integer('起始编号', startIndex, [0, Number.MAX_SAFE_INTEGER]);
  integer('每款采集张数', config.samplesPerModel, CAPTURE_LIMITS.samplesPerModel);
  integer('随机种子', config.seed, CAPTURE_LIMITS.seed);
  sensor(config);
  validateOptics(config);
  choice('图像格式', config.imageFormat, ['png', 'jpeg']);
  choice('批量背景', config.backdrop, [...backdrops, 'mixed']);
  choice('采样模式', config.strategy, [
    'fibonacci_sphere', 'random_so3', 'flyby_sequence', 'custom_trajectory',
  ]);
  if (config.strategy === 'custom_trajectory') validateTrajectory(config.trajectoryWaypoints);
  const mode = batchDistanceMode(config);
  choice('距离模式', mode, ['range', 'manual', 'trajectory']);
  if (mode === 'trajectory' && config.strategy !== 'custom_trajectory') {
    throw new Error('跟随节点距离仅适用于自定义轨迹。');
  }
  if (mode === 'manual') {
    between('手动距离（km）', config.manualDistanceKm ?? NaN, CAPTURE_LIMITS.distanceKm);
  } else if (mode === 'range') {
    interval('拍摄距离（km）', config.distanceRangeKm, CAPTURE_LIMITS.batchDistanceKm);
  }
  interval('太阳高度角（°）', config.sunElevationRange, [-85, 85]);
  interval('太阳光强', config.sunIntensityRange, [0, Infinity]);
  between('最大偏移比例', config.maxShiftRatio, [0, CAPTURE_LIMITS.shift[1]]);
  between('负样本比例', config.negativeRatio, [0, 0.25]);
  between('训练集比例', config.trainSplitRatio, [0.6, 0.95]);
  between('杂散光概率', config.strayLightProb, [0, 0.8]);
  between('最大运动模糊（px）', config.maxMotionBlurPx, [0, 4]);
  finite('曝光扰动比例', config.exposureJitter);
  if (config.exposureJitter < 0 || config.exposureJitter >= 1) {
    throw new Error('曝光扰动比例应大于等于 0 且小于 1。');
  }
  angles('载荷安装角', config.payloadMountEulerDeg);
  flag('生成掩膜', config.includeMasks);
  flag('允许边缘截断', config.allowEdgeTruncation);
  flag('随机光照', config.randomizeSun);
}

export function validateNegativeOptions(opts: NegativeFrameOptions): void {
  if (!opts) throw new Error('缺少拍摄参数。');
  frame(opts);
  choice('图像格式', opts.imageFormat, ['png', 'jpeg']);
  choice('样本来源', opts.source, ['shutter', 'batch']);
  integer('样本编号', opts.index, [0, Number.MAX_SAFE_INTEGER]);
  integer('随机种子', opts.seed, CAPTURE_LIMITS.seed);
  if (!Number.isFinite(opts.exposureScale) || opts.exposureScale <= 0) {
    throw new Error('曝光倍数必须是大于 0 的有限数值。');
  }
}

export function validateCaptureOptions(opts: CaptureFrameOptions): void {
  validateNegativeOptions(opts);
  target(opts);
  if (opts.payloadMountEulerDeg !== undefined) angles('载荷安装角', opts.payloadMountEulerDeg);
  if (opts.allowEdgeTruncation !== undefined) flag('允许边缘截断', opts.allowEdgeTruncation);
  const model = opts.model;
  if (
    typeof model?.id !== 'string' || !model.id.trim() ||
    typeof model.preview_url !== 'string' || !model.preview_url.trim()
  ) {
    throw new Error('请选择有效的卫星模型。');
  }
  if (!model.isCustom) between('模型半径（m）', model.radius_m, [0, Infinity]);
  const q = opts.quaternionXYZW;
  numbers('姿态四元数', q, 4);
  // Match THREE.Quaternion.normalize, which uses the sum of squares directly.
  const normSquared = q[0] ** 2 + q[1] ** 2 + q[2] ** 2 + q[3] ** 2;
  if (!Number.isFinite(normSquared) || normSquared === 0) {
    throw new Error('姿态四元数无法归一化，请检查各分量。');
  }
}
