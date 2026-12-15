import assert from 'node:assert/strict';
import test from 'node:test';
import { DATASET_RECIPES, INITIAL_BATCH_SETTINGS, trajectoryPreviewPose, updateBatchSettings } from '../src/core/batchSettings.ts';
import { OrbitalCaptureEngine, type CaptureFrameOptions } from '../src/core/captureEngine.ts';
import { validateBatchConfig } from '../src/core/validation.ts';
import type { BatchSynthConfig } from '../src/types.ts';

const model = { id: 'test', name: 'Test', configuration: 'test', radius_m: 2, preview_url: 'a.glb' };
const config: BatchSynthConfig = {
  ...INITIAL_BATCH_SETTINGS.config,
  samplesPerModel: 3,
  trajectoryWaypoints: [
    { id: 'a', eulerDeg: [0, 0, 0], distanceKm: 45, shiftX: -0.2 },
    { id: 'b', eulerDeg: [0, 90, 0], distanceKm: 35, shiftX: 0.4 },
  ],
};

// Observe the actual options delivered to WebGL, including both models and every frame.
async function sample(patch: Partial<BatchSynthConfig>) {
  const engine = new OrbitalCaptureEngine();
  const frames: CaptureFrameOptions[] = [];
  const input = { ...config, ...patch };
  Object.assign(engine, {
    async renderFrame(opts: CaptureFrameOptions) {
      frames.push(opts);
      input.manualDistanceKm = 99; // Editing the live value cannot change a running batch.
      return { done: Promise.resolve({}) };
    },
  });
  await engine.runBatchSynthesis(
    [model, { ...model, id: 'second' }], input, 0, new AbortController().signal, () => {}, () => {},
  );
  assert.equal(frames.length, 6);
  return frames;
}

test('manual distance is fixed across strategies, frames and models, including wheel zoom below 1 km', async () => {
  for (const strategy of ['random_so3', 'fibonacci_sphere', 'flyby_sequence', 'custom_trajectory'] as const) {
    const frames = await sample({ strategy, distanceMode: 'manual', manualDistanceKm: 0.5 });
    assert.ok(frames.every(frame => frame.distanceKm === 0.5));
  }
});

test('range preserves seeded random sampling and the far-to-near flyby', async () => {
  for (const strategy of ['random_so3', 'fibonacci_sphere', 'flyby_sequence'] as const) {
    const frames = await sample({ strategy, distanceMode: 'range', manualDistanceKm: 99 });
    const distances = frames.map(frame => frame.distanceKm);
    const legacy = await sample({ strategy, distanceMode: undefined });
    assert.deepEqual(distances, legacy.map(frame => frame.distanceKm));
    if (strategy === 'flyby_sequence') {
      assert.deepEqual(distances, [30, 20, 10, 30, 20, 10]);
    } else {
      assert.ok(distances.every(d => d >= 10 && d <= 30));
      assert.ok(new Set(distances).size > 1);
    }
  }
});

test('custom trajectory distance is independent of interpolated orientation and shift', async () => {
  const strategy = 'custom_trajectory';
  const path = await sample({ strategy, distanceMode: 'trajectory' });
  assert.deepEqual(path.map(f => f.distanceKm), [45, 40, 35, 45, 40, 35]);
  assert.deepEqual(path, await sample({ strategy, distanceMode: undefined }));
  const pose = ({ quaternionXYZW, shiftX, shiftY }: CaptureFrameOptions) => [quaternionXYZW, shiftX, shiftY];
  const range = await sample({ strategy, distanceMode: 'range' });
  assert.ok(range.every(f => f.distanceKm >= 10 && f.distanceKm <= 30));
  assert.deepEqual(range.map(pose), path.map(pose));
  const fixed = await sample({ strategy, distanceMode: 'manual', manualDistanceKm: 6 });
  assert.deepEqual(fixed.map(pose), path.map(pose));
});

test('batch validation rejects incompatible distance modes and ignores an inactive range', () => {
  assert.throws(() => validateBatchConfig({ ...config, distanceMode: 'trajectory' }), /自定义轨迹/);
  assert.throws(() => validateBatchConfig({ ...config, distanceMode: 'other' as never }), /距离模式/);
  for (const manualDistanceKm of [undefined, NaN, 0.49, 151]) {
    assert.throws(() => validateBatchConfig({ ...config, distanceMode: 'manual', manualDistanceKm }), /手动距离/);
  }
  validateBatchConfig({ ...config, distanceMode: 'manual', manualDistanceKm: 150, distanceRangeKm: [40, 10] });
});

test('all presets restore their original strategy, count and distance behavior after manual edits', () => {
  const edited = updateBatchSettings(INITIAL_BATCH_SETTINGS, p => ({
    ...p, strategy: 'random_so3', samplesPerModel: 3, distanceMode: 'manual', distanceRangeKm: [5, 8],
  }));
  const combinations = DATASET_RECIPES.map(recipe => {
    const state = updateBatchSettings(edited, recipe);
    assert.equal(state.recipe, recipe);
    assert.deepEqual(state.config.distanceRangeKm, [10, 30]);
    return [recipe.id, state.config.strategy, state.config.samplesPerModel, state.config.distanceMode];
  });
  assert.deepEqual(combinations, [
    ['pose_benchmark', 'fibonacci_sphere', 20, 'range'],
    ['custom_sweep', 'custom_trajectory', 24, 'trajectory'],
    ['yolo_pro', 'fibonacci_sphere', 40, 'range'],
    ['speed_6dof', 'fibonacci_sphere', 60, 'range'],
  ]);
});

test('each key change clears the preset until explicitly reapplied, unrelated edits keep it', () => {
  const state = updateBatchSettings(INITIAL_BATCH_SETTINGS, DATASET_RECIPES[2]);
  const edits: Partial<BatchSynthConfig>[] = [
    { strategy: 'random_so3' }, { samplesPerModel: 41 }, { distanceMode: 'manual' },
    { distanceRangeKm: [11, 30] }, { distanceRangeKm: [10, 31] },
  ];
  for (const patch of edits) {
    const edited = updateBatchSettings(state, p => ({ ...p, ...patch }));
    assert.equal(edited.recipe, null);
    assert.equal(updateBatchSettings(edited, () => state.config).recipe, null);
  }
  const other = updateBatchSettings(state, p => ({ ...p, seed: 2, distanceRangeKm: [10, 30] }));
  assert.equal(other.recipe, state.recipe);
});

test('leaving custom trajectory clears the node mode and its preset', () => {
  const state = updateBatchSettings(INITIAL_BATCH_SETTINGS, DATASET_RECIPES[1]);
  const next = updateBatchSettings(state, p => ({ ...p, strategy: 'flyby_sequence' }));
  assert.equal(next.recipe, null);
  assert.equal(next.config.distanceMode, 'range');
  validateBatchConfig(next.config);
});

test('manual mode keeps the chosen distance during trajectory preview and template changes', () => {
  const waypoint = config.trajectoryWaypoints[0];
  const current = { distanceKm: 12 };
  const fixed = { ...current, ...trajectoryPreviewPose(waypoint, 'manual') };
  assert.equal(fixed.distanceKm, 12);
  assert.deepEqual(fixed.eulerDeg, waypoint.eulerDeg);
  assert.equal(fixed.shiftX, waypoint.shiftX);
  assert.equal(trajectoryPreviewPose(waypoint, 'trajectory').distanceKm, waypoint.distanceKm);
});
