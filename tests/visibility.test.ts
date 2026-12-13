import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  InvisibleTargetError,
  OrbitalCaptureEngine,
  visibleTargetAnnotations,
  type BatchProgressInfo,
  type CaptureFrameOptions,
} from '../src/core/captureEngine.ts';
import { extractModelGeometry, projectTargetAnnotations } from '../src/core/projection.ts';
import type { BatchSynthConfig, CapturedSample, SatelliteModel } from '../src/types.ts';

const side = 64;

// At z = 0, the 90° camera at z = 8 sees 16 world units across 64 pixels.
function project(width = 4, height = 2, x = 0) {
  const root = new THREE.Group();
  root.add(new THREE.Mesh(new THREE.PlaneGeometry(width, height)));
  const model = extractModelGeometry(root);
  root.position.x = x;
  const camera = new THREE.PerspectiveCamera(90, 1, 1, 100);
  camera.position.z = 8;
  return projectTargetAnnotations(model, root, camera, side, side);
}

function silhouette(count: number) {
  const rgba = new Uint8ClampedArray(side * side * 4);
  // Fill the central 16 × 8 rectangle in row-major order.
  for (let i = 0; i < count; i++) {
    const pixel = (28 + Math.floor(i / 16)) * side + 24 + (i % 16);
    rgba[pixel * 4 + 3] = 255;
  }
  return rgba;
}

test('a subpixel width or height, or an off-sensor target, cannot produce a positive box', () => {
  // A nonempty mask isolates geometry rejection from the foreground pixel check.
  const rgba = silhouette(128);
  for (const projected of [project(0.125, 2), project(4, 0.125), project(4, 2, 12)]) {
    assert.equal(projected.bbox, null);
    assert.equal(projected.obb, null);
    assert.throws(() => visibleTargetAnnotations(projected, rgba, side), InvisibleTargetError);
  }
});

test('a valid projection still requires at least four foreground pixels', () => {
  const projected = project();
  assert.ok(projected.bbox && projected.obb);
  for (const count of [0, 1, 2, 3]) {
    assert.throws(
      () => visibleTargetAnnotations(projected, silhouette(count), side),
      InvisibleTargetError,
    );
  }
  assert.equal(visibleTargetAnnotations(projected, silhouette(4), side).foregroundPixels, 4);
});

test('a visible target preserves the original tight AABB and OBB', () => {
  const projected = project();
  const original = structuredClone(projected);
  const result = visibleTargetAnnotations(projected, silhouette(128), side);
  assert.equal(result.foregroundPixels, 128);
  assert.deepEqual(result.bbox, original.bbox);
  assert.deepEqual(result.obb, original.obb);
  assert.deepEqual(projected, original);
  assert.equal(result.bbox.wNorm, 0.25);
  assert.equal(result.bbox.hNorm, 0.125);
  assert.ok(result.polygonNorm.length >= 6);
});

const model: SatelliteModel = {
  id: 'fixture', name: 'Fixture', configuration: 'test', radius_m: 2, preview_url: 'fixture.glb',
};
const config: BatchSynthConfig = {
  opticsMode: 'auto_fit', focalLengthMm: 1200, sensorSizeMm: 7.06,
  strategy: 'random_so3', samplesPerModel: 4, resolution: 512, colorMode: 'mono',
  imageFormat: 'png', includeMasks: false, distanceRangeKm: [10, 30], trajectoryWaypoints: [],
  maxShiftRatio: 0, allowEdgeTruncation: false, negativeRatio: 0, randomizeSun: false,
  sunElevationRange: [-40, 65], sunIntensityRange: [2, 4], backdrop: 'black',
  psfBlurPx: 0, maxMotionBlurPx: 0, strayLightProb: 0, noise: 'none', exposureJitter: 0,
  trainSplitRatio: 0.8, seed: 42, payloadMountEulerDeg: [0, 0, 0],
};

// Only substitute the two WebGL stages. The real scheduler still queues and drains readouts.
function batch(failure: (attempt: number) => Error | undefined, negativeRatio = 0) {
  const engine = new OrbitalCaptureEngine();
  const samples: CapturedSample[] = [];
  const progress: BatchProgressInfo[] = [];
  let attempts = 0;
  Object.assign(engine, {
    async renderFrame({ index }: CaptureFrameOptions) {
      const error = failure(++attempts);
      if (error) throw error;
      return { done: Promise.resolve({ id: String(attempts), index }) };
    },
    async renderNegativeFrame() {
      assert.fail('No background-only frame should be rendered in this batch');
    },
  });
  const done = engine.runBatchSynthesis(
    [model], { ...config, negativeRatio }, 0, new AbortController().signal,
    (frames) => samples.push(...frames), (info) => progress.push(info),
  );
  return { done, samples, progress };
}

test('batch skips invisible frames while retaining earlier and later valid readouts in order', async () => {
  const { done, samples, progress } = batch((n) =>
    n === 2 || n === 4 ? new InvisibleTargetError('invisible') : undefined,
  );
  assert.deepEqual(await done, { captured: 2, skipped: 2 });
  assert.deepEqual(samples.map((sample) => sample.id), ['1', '3']);
  assert.deepEqual(samples.map((sample) => sample.index), [1, 2]);
  assert.equal(progress.at(-1)?.completed, 4);
  assert.equal(progress.at(-1)?.skipped, 2);
});

test('a batch with no visible positives does not generate companion negatives', async () => {
  const { done, samples, progress } = batch(() => new InvisibleTargetError('invisible'), 0.25);
  assert.deepEqual(await done, { captured: 0, skipped: 4 });
  assert.deepEqual(samples, []);
  assert.equal(progress.at(-1)?.total, 4);
  assert.equal(progress.at(-1)?.completed, 4);
});

test('a regular rendering error propagates unchanged instead of counting as a skip', async () => {
  const failure = new Error('WebGL context lost');
  await assert.rejects(batch(() => failure).done, (error: unknown) => error === failure);
});
