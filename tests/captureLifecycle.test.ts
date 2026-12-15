import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import test from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  CaptureBudgetError,
  OrbitalCaptureEngine,
  loadCachedSatelliteModel,
  releaseCachedSatelliteModel,
  regenerateSamplesNoise,
  revokeSampleUrls,
  sampleBlobBytes,
  type CaptureFrameOptions,
  type NegativeFrameOptions,
} from '../src/core/captureEngine.ts';
import { ImagePipeline, type ReadoutParams } from '../src/core/imagePipeline.ts';
import type { BatchSynthConfig, CapturedSample } from '../src/types.ts';

const model = {
  id: 'test', name: 'Test', configuration: 'test', radius_m: 2, preview_url: 'test.glb',
};
const config: BatchSynthConfig = {
  opticsMode: 'auto_fit', focalLengthMm: 1200, sensorSizeMm: 7.06,
  strategy: 'random_so3', samplesPerModel: 4, resolution: 512, colorMode: 'mono',
  imageFormat: 'png', includeMasks: true, distanceRangeKm: [10, 30], trajectoryWaypoints: [],
  maxShiftRatio: 0, allowEdgeTruncation: false, negativeRatio: 0, randomizeSun: false,
  sunElevationRange: [-40, 65], sunIntensityRange: [2, 4], backdrop: 'black',
  psfBlurPx: 0, maxMotionBlurPx: 0, strayLightProb: 0, noise: 'low', exposureJitter: 0,
  trainSplitRatio: 0.8, seed: 42, payloadMountEulerDeg: [0, 0, 0],
};

function frame(index: number) {
  const cleanBlob = new Blob(['1234']);
  const noisyBlob = new Blob(['123']);
  const maskBlob = new Blob(['12']);
  const thumb = new Blob(['1']);
  const noisyUrl = URL.createObjectURL(noisyBlob);
  return {
    index, cleanBlob, noisyBlob, maskBlob, noisyUrl, imageUrl: noisyUrl, noiseSeed: index,
    cleanUrl: URL.createObjectURL(cleanBlob), maskUrl: URL.createObjectURL(maskBlob),
    thumbUrl: URL.createObjectURL(thumb), thumbBytes: thumb.size,
    resolution: 512, imageFormat: 'png', noisePreset: 'low', colorMode: 'mono',
  } as CapturedSample;
}

function checkLive(s: CapturedSample, expected: boolean) {
  for (const url of [s.cleanUrl, s.noisyUrl!, s.thumbUrl, s.maskUrl!]) {
    assert.equal(Boolean(resolveObjectURL(url)), expected);
  }
}

// Substitute only the rendering stage. Use the real queue and real object URLs.
function run(
  render: (opts: CaptureFrameOptions) => Promise<{ done: Promise<CapturedSample> }>,
  budget = Infinity,
  signal = new AbortController().signal,
) {
  const engine = new OrbitalCaptureEngine();
  const kept: CapturedSample[] = [];
  Object.assign(engine, { renderFrame: render });
  const done = engine.runBatchSynthesis(
    [model], config, 0, signal, batch => kept.push(...batch), () => {}, budget,
  );
  return { done, kept };
}

test('manual captures reject an exhausted budget before rendering and release oversized samples', async () => {
  const engine = new OrbitalCaptureEngine();
  const generated: CapturedSample[] = [];
  const render = async () => {
    const sample = frame(1);
    generated.push(sample);
    return { done: Promise.resolve(sample) };
  };
  Object.assign(engine, { renderFrame: render, renderNegativeFrame: render });
  const positive = {} as CaptureFrameOptions;
  const negative = {} as NegativeFrameOptions;
  await assert.rejects(engine.captureFrame(positive, 0), CaptureBudgetError);
  await assert.rejects(engine.captureNegativeFrame(negative, 0), CaptureBudgetError);
  assert.equal(generated.length, 0);
  await assert.rejects(engine.captureFrame(positive, 9), CaptureBudgetError);
  await assert.rejects(engine.captureNegativeFrame(negative, 9), CaptureBudgetError);
  assert.equal(generated.length, 2);
  for (const discarded of generated) checkLive(discarded, false);
});

test('budget includes all image blobs and keeps only the accepted prefix', async () => {
  const generated: CapturedSample[] = [];
  const { done, kept } = run(async ({ index }) => {
    const sample = frame(index);
    generated.push(sample);
    return { done: Promise.resolve(sample) };
  }, 10);
  await assert.rejects(done, CaptureBudgetError);
  assert.equal(kept.length, 1);
  assert.equal(sampleBlobBytes(kept[0]), 10);
  checkLive(kept[0], true);
  for (const discarded of generated.slice(1)) checkLive(discarded, false);
  kept.forEach(revokeSampleUrls);
});

test('a render failure still drains the preceding encoding before rejecting', async () => {
  const failure = new Error('render');
  const { done, kept } = run(async ({ index }) => {
    if (index === 2) throw failure;
    return { done: new Promise(resolve => setImmediate(() => resolve(frame(index)))) };
  });
  await assert.rejects(done, (error: unknown) => error === failure);
  assert.deepEqual(kept.map(s => s.index), [1]);
  checkLive(kept[0], true);
  kept.forEach(revokeSampleUrls);
});

test('a worker rejection is observed immediately and later in-flight URLs are released', async () => {
  const later = frame(2);
  const { done, kept } = run(async ({ index }) => {
    if (index === 1) return { done: Promise.reject(new Error('worker')) };
    await new Promise(resolve => setImmediate(resolve));
    return { done: Promise.resolve(later) };
  });
  await assert.rejects(done, /worker/);
  assert.equal(kept.length, 0);
  checkLive(later, false);
});

test('cancelling a batch stops new frames and delivers all issued samples', async () => {
  const controller = new AbortController();
  const { done, kept } = run(async ({ index }) => {
    if (index === 2) controller.abort();
    return { done: Promise.resolve(frame(index)) };
  }, Infinity, controller.signal);
  assert.deepEqual(await done, { captured: 2, skipped: 0 });
  assert.deepEqual(kept.map(s => s.index), [1, 2]);
  kept.forEach(revokeSampleUrls);
});

test('a cancelled or over-budget noise switch leaves every original URL valid', async t => {
  const sample = frame(1);
  t.after(() => revokeSampleUrls(sample));
  t.mock.method(ImagePipeline.prototype, 'renoise', async () => ({
    noisyBlob: new Blob(['new']), thumbBlob: new Blob(['thumbnail']),
  }));
  const controller = new AbortController();
  await assert.rejects(
    regenerateSamplesNoise([sample], 'high', () => controller.abort(), controller.signal),
    { name: 'AbortError' },
  );
  checkLive(sample, true);
  await assert.rejects(regenerateSamplesNoise([sample], 'high', undefined, undefined, 3), CaptureBudgetError);
  checkLive(sample, true);
  const [updated] = await regenerateSamplesNoise([sample], 'high');
  checkLive(updated, true);
  assert.equal(updated.cleanUrl, sample.cleanUrl);
  assert.equal(updated.maskUrl, sample.maskUrl);
  assert.equal(resolveObjectURL(sample.noisyUrl!), undefined);
  assert.equal(resolveObjectURL(sample.thumbUrl), undefined);
  revokeSampleUrls(updated);
});

test('partial allocation of replacement URLs rolls back without touching old URLs', async t => {
  const sample = frame(1);
  t.after(() => revokeSampleUrls(sample));
  t.mock.method(ImagePipeline.prototype, 'renoise', async () => ({
    noisyBlob: new Blob(['new']), thumbBlob: new Blob(['thumb']),
  }));
  const create = URL.createObjectURL;
  let first = '';
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => {
    if (first) throw new Error('URL allocation');
    first = create(blob);
    return first;
  });
  await assert.rejects(regenerateSamplesNoise([sample], 'high'), /URL allocation/);
  assert.ok(first);
  assert.equal(resolveObjectURL(first), undefined);
  checkLive(sample, true);
});

test('failed canvas acquisition closes the transferred image bitmap', async () => {
  const pipeline = new ImagePipeline();
  let closed = false;
  Object.assign(pipeline, { pool: { getWork() { throw new Error('canvas'); } } });
  const frame = { close: () => { closed = true; } };
  await assert.rejects(pipeline.readout({ frame } as ReadoutParams), /canvas/);
  assert.equal(closed, true);
});

test('the asset cache evicts idle models without disposing a shared viewfinder clone', async t => {
  const disposed = new Set<string>();
  t.mock.method(GLTFLoader.prototype, 'load', (name: string, resolve: (gltf: { scene: THREE.Group }) => void) => {
    const scene = new THREE.Group();
    const geometry = new THREE.BoxGeometry();
    const texture = new THREE.Texture();
    const material = new THREE.MeshBasicMaterial({ map: texture });
    geometry.addEventListener('dispose', () => disposed.add(name + ':geometry'));
    material.addEventListener('dispose', () => disposed.add(name + ':material'));
    texture.addEventListener('dispose', () => disposed.add(name + ':texture'));
    scene.add(new THREE.Mesh(geometry, material));
    resolve({ scene });
  });
  const get = (id: string) => loadCachedSatelliteModel({ ...model, id, preview_url: id });
  const held = await get('viewfinder');
  const shared = await get('viewfinder');
  assert.equal(shared, held);
  releaseCachedSatelliteModel(shared);
  for (const id of ['A', 'B', 'C', 'D']) releaseCachedSatelliteModel(await get(id));
  assert.ok(disposed.has('A:geometry'));
  assert.ok(disposed.has('A:material'));
  assert.ok(disposed.has('A:texture'));
  assert.ok(!disposed.has('viewfinder:geometry'));
  new OrbitalCaptureEngine().dispose();
  assert.ok(!disposed.has('viewfinder:geometry'));
  releaseCachedSatelliteModel(held);
  assert.ok(disposed.has('viewfinder:geometry'));
});
