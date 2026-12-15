import test from 'node:test';
import assert from 'node:assert/strict';
import { SeededRandom } from '../src/core/prng.ts';
import {
  OrbitalCaptureEngine,
  type CaptureFrameOptions,
  type NegativeFrameOptions,
} from '../src/core/captureEngine.ts';
import type { BatchSynthConfig, ManualCameraState, TrajectoryWaypoint } from '../src/types.ts';
import {
  validateBatchConfig,
  validateCaptureOptions,
  validateManualCamera,
  validateNegativeOptions,
  validateTrajectory,
} from '../src/core/validation.ts';

const manual: ManualCameraState = {
  opticsMode: 'auto_fit', focalLengthMm: 1200, sensorSizeMm: 7.06,
  eulerDeg: [22, -36, 8], distanceKm: 20, shiftX: 0, shiftY: 0,
  sunAzimuthDeg: 42, sunElevationDeg: 28, sunIntensity: 3.2, backdrop: 'black',
  colorMode: 'mono', resolution: 1024, psfBlurPx: 0, motionBlurPx: 0,
  motionBlurAngleDeg: 25, strayLight: 0, noise: 'none', includeMask: true,
  payloadMountEulerDeg: [0, 0, 0],
};
const negative: NegativeFrameOptions = {
  index: 1, resolution: 512, colorMode: 'rgb', backdrop: 'earth_nadir',
  imageFormat: 'jpeg', sunAzimuthDeg: -180, sunElevationDeg: 85,
  strayLight: 0.85, noise: 'low', exposureScale: 1, includeMask: true,
  seed: 0, source: 'batch',
};
const capture: CaptureFrameOptions = {
  ...manual, index: 1, imageFormat: 'png', seed: 42, exposureScale: 1, source: 'shutter',
  model: { id: 'test', name: 'test', configuration: 'test', radius_m: 4, preview_url: 'test.glb' },
  quaternionXYZW: [0, 0, 0, 1],
};
const batch: BatchSynthConfig = {
  opticsMode: 'physical_fixed', focalLengthMm: 1200, sensorSizeMm: 7.06,
  strategy: 'fibonacci_sphere', samplesPerModel: 20, resolution: 1024,
  colorMode: 'mono', imageFormat: 'png', includeMasks: true,
  distanceRangeKm: [10, 30], trajectoryWaypoints: [], maxShiftRatio: 0,
  allowEdgeTruncation: false, negativeRatio: 0, randomizeSun: true,
  sunElevationRange: [-40, 65], sunIntensityRange: [2, 4.4], backdrop: 'mixed',
  psfBlurPx: 0, maxMotionBlurPx: 0, strayLightProb: 0, noise: 'none',
  exposureJitter: 0, trainSplitRatio: 0.8, seed: 42, payloadMountEulerDeg: [0, 0, 0],
};

test('seed zero is deterministic and independent of the Mulberry32 increment', () => {
  const sequence = (seed: number) => {
    const rng = new SeededRandom(seed);
    return [rng.next(), rng.next(), rng.next()];
  };
  assert.deepEqual(sequence(0), sequence(0));
  assert.notDeepEqual(sequence(0), sequence(0x6d2b79f5));
});

test('batch motion blur stays within small positive upper limits', async () => {
  const engine = new OrbitalCaptureEngine();
  const lengths: number[] = [];
  Object.assign(engine, {
    async renderFrame(opts: CaptureFrameOptions) {
      lengths.push(opts.motionBlurPx);
      return { done: Promise.resolve({}) };
    },
  });
  await engine.runBatchSynthesis(
    [capture.model], { ...batch, maxMotionBlurPx: 0.2 }, 0,
    new AbortController().signal, () => {}, () => {},
  );
  assert.ok(lengths.some(n => n > 0));
  assert.ok(lengths.every(n => n >= 0 && n <= 0.2));
});

test('batch supports the UI limits, a locked distance, and an unused empty trajectory', () => {
  validateBatchConfig(batch);
  validateBatchConfig({
    ...batch, samplesPerModel: 1000, seed: 0xffffffff, focalLengthMm: 5000, sensorSizeMm: 50,
    distanceRangeKm: [150, 150], trainSplitRatio: 0.95, negativeRatio: 0.25,
    maxShiftRatio: 0.95, strayLightProb: 0.8, maxMotionBlurPx: 4, psfBlurPx: 2.5,
  });
  validateBatchConfig({
    ...batch, samplesPerModel: 1, seed: 0, focalLengthMm: 10, sensorSizeMm: 1,
    distanceRangeKm: [1, 1], trainSplitRatio: 0.6,
  });
});

test('invalid counts, seeds and reversed intervals fail before batch generation', () => {
  for (const n of [-1, 0, 2.5, 1001, NaN, Infinity]) {
    assert.throws(() => validateBatchConfig({ ...batch, samplesPerModel: n }), /采集张数/);
  }
  for (const seed of [NaN, -2, 2.5, 0x100000000]) {
    assert.throws(() => validateBatchConfig({ ...batch, seed }), /种子/);
  }
  assert.throws(() => validateBatchConfig(batch, -1), /起始编号/);
  assert.throws(() => validateBatchConfig({ ...batch, distanceRangeKm: [40, 20] }), /距离.*下限/);
  assert.throws(() => validateBatchConfig({ ...batch, distanceRangeKm: [0, 20] }), /距离/);
  assert.throws(() => validateBatchConfig({ ...batch, sunElevationRange: [22, -18] }), /高度角/);
  assert.throws(() => validateBatchConfig({ ...batch, sunIntensityRange: [-1, 3] }), /光强/);
});

test('invalid physical optics, probability, sensor and blur values are rejected', () => {
  const invalid: [Partial<BatchSynthConfig>, RegExp][] = [
    [{ focalLengthMm: 5001 }, /焦距/], [{ focalLengthMm: NaN }, /焦距/],
    [{ sensorSizeMm: 0 }, /靶面/], [{ sensorSizeMm: 51 }, /靶面/],
    [{ negativeRatio: 0.26 }, /负样本/], [{ trainSplitRatio: 1 }, /训练集/],
    [{ maxShiftRatio: -0.1 }, /偏移/], [{ strayLightProb: 0.9 }, /杂散光/],
    [{ exposureJitter: 1 }, /曝光/], [{ maxMotionBlurPx: Infinity }, /运动模糊/],
    [{ resolution: 480 as 512 }, /分辨率/], [{ allowEdgeTruncation: 1 as unknown as boolean }, /截断/],
    [{ strategy: 'unknown' as BatchSynthConfig['strategy'] }, /采样模式/],
  ];
  for (const [patch, message] of invalid) {
    assert.throws(() => validateBatchConfig({ ...batch, ...patch }), message);
  }
});

test('trajectory preserves recorded panning, wheel zoom and full turns while validating every point', () => {
  const start: TrajectoryWaypoint = {
    id: 's', eulerDeg: [0, -1440, 0], distanceKm: 0.5, shiftX: -0.88, shiftY: 0.88,
  };
  const end: TrajectoryWaypoint = { id: 'e', eulerDeg: [90, 1080, -45], distanceKm: 150 };
  const run = (trajectoryWaypoints: TrajectoryWaypoint[]) =>
    validateBatchConfig({ ...batch, strategy: 'custom_trajectory', trajectoryWaypoints });
  const input = [start, end];
  const reference = structuredClone(input);
  run(input);
  assert.deepEqual(input, reference);
  assert.throws(() => run([]), /2 个关键帧/);
  assert.throws(() => run([start]), /2 个关键帧/);
  assert.throws(() => run([start, { ...end, distanceKm: 151 }]), /第 2 个关键帧距离/);
  assert.throws(() => run([start, { ...end, shiftY: 0.98 }]), /第 2 个关键帧垂直偏移/);
  assert.throws(() => run([start, { ...end, eulerDeg: [0, Infinity, 0] }]), /第 2 个关键帧姿态/);
  const missingAngles = Array(3) as TrajectoryWaypoint['eulerDeg'];
  assert.throws(() => validateTrajectory([start, { ...end, eulerDeg: missingAngles }]), /姿态/);
});

test('manual and raw captures reject non-finite angles, unsafe quaternions and invalid camera data', () => {
  validateManualCamera({ ...manual, distanceKm: 0.5, shiftX: 0.88, eulerDeg: [0, 720, 0] });
  validateCaptureOptions({ ...capture, quaternionXYZW: [0, 0, 0, 2] });
  assert.throws(() => validateManualCamera({ ...manual, eulerDeg: [0, NaN, 0] }), /卫星姿态/);
  assert.throws(() => validateManualCamera({ ...manual, sunAzimuthDeg: 181 }), /太阳方位/);
  assert.throws(() => validateCaptureOptions({ ...capture, distanceKm: -5 }), /距离/);
  assert.throws(() => validateCaptureOptions({ ...capture, payloadMountEulerDeg: [0, 0, Infinity] }), /安装角/);
  for (const w of [0, NaN, Infinity, 1e200, 1e-200]) {
    assert.throws(() => validateCaptureOptions({ ...capture, quaternionXYZW: [0, 0, 0, w] }), /四元数/);
  }
});

test('negative frames validate actual backdrop, exposure and format without requiring a target', () => {
  validateNegativeOptions(negative);
  assert.throws(() => validateNegativeOptions({ ...negative, exposureScale: 0 }), /曝光/);
  assert.throws(() => validateNegativeOptions({ ...negative, backdrop: 'mixed' as 'black' }), /背景/);
  assert.throws(() => validateNegativeOptions({ ...negative, noise: 'random' as 'low' }), /噪声/);
  assert.throws(() => validateNegativeOptions({ ...negative, imageFormat: 'gif' as 'png' }), /图像格式/);
});

test('capture entry points reject bad settings before allocating a WebGL renderer', async () => {
  const engine = new OrbitalCaptureEngine();
  await assert.rejects(engine.captureFrame({ ...capture, distanceKm: NaN }), /拍摄距离/);
  await assert.rejects(engine.captureNegativeFrame({ ...negative, exposureScale: NaN }), /曝光/);
  await assert.rejects(
    engine.runBatchSynthesis(
      [capture.model], { ...batch, strategy: 'custom_trajectory' }, 0,
      new AbortController().signal, () => assert.fail('unexpected frame'), () => {},
    ),
    /2 个关键帧/,
  );
});
