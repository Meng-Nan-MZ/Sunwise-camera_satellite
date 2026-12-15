import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { KEYPOINT_DESCRIPTION, KEYPOINT_LEGEND } from '../src/components/keypointLegend.ts';
import { INITIAL_BATCH_SETTINGS } from '../src/core/batchSettings.ts';
import { OrbitalCaptureEngine } from '../src/core/captureEngine.ts';
import { extractModelGeometry } from '../src/core/projection.ts';
import { viewfinderFrameKey, withViewfinderPose } from '../src/core/viewfinder.ts';
import type { ManualCameraState } from '../src/types.ts';

test('the nine-point legend follows the actual box projection order and local axes', () => {
  const root = new THREE.Group();
  root.add(new THREE.Mesh(new THREE.BoxGeometry(2, 4, 6)));
  const { keypoints3D } = extractModelGeometry(root);
  assert.match(KEYPOINT_DESCRIPTION, /三维包围盒.*中心点.*8 个角点.*投影.*图像.*关键点.*PnP.*6DoF/);
  assert.equal(KEYPOINT_LEGEND.length, 9);
  assert.deepEqual(KEYPOINT_LEGEND, keypoints3D.map(({ name, point: { x, y, z } }) => ({
    name,
    label: name === 'centroid' ? '中心点'
      : (x < 0 ? '左' : '右') + (y < 0 ? '下' : '上') + (z < 0 ? '近' : '远'),
  })));
});

const manual: ManualCameraState = {
  opticsMode: 'auto_fit', focalLengthMm: 1200, sensorSizeMm: 7.06,
  eulerDeg: [22, -36, 8], distanceKm: 4, shiftX: -0.4, shiftY: 0.3,
  sunAzimuthDeg: 42, sunElevationDeg: 28, sunIntensity: 3.2, backdrop: 'black',
  colorMode: 'mono', resolution: 1024, psfBlurPx: 0, motionBlurPx: 0,
  motionBlurAngleDeg: 25, strayLight: 0, noise: 'none', includeMask: true,
  payloadMountEulerDeg: [0, 0, 0],
};

for (const outcome of ['success', 'failure', 'cancel'] as const) {
  test('batch restores the viewfinder pose and invalidates the resting frame once on ' + outcome, async () => {
    const camera = structuredClone(manual);
    let revision = 0;
    const key = () => viewfinderFrameKey(camera, 960, 640, false, revision, false);
    const before = key();
    const controller = new AbortController();
    const engine = new OrbitalCaptureEngine();
    Object.assign(engine, {
      async renderFrame() {
        camera.eulerDeg[0] = 55;
        camera.distanceKm = 77;
        camera.shiftX = camera.shiftY = 0;
        if (outcome === 'failure') throw new Error('render failed');
        if (outcome === 'cancel') controller.abort();
        return { done: Promise.resolve({}) };
      },
    });
    const result = withViewfinderPose(
      camera,
      pose => Object.assign(camera, pose),
      () => {
        assert.deepEqual(camera, manual);
        revision++;
      },
      () => engine.runBatchSynthesis(
        [{ id: 'a', name: 'Test', configuration: 'test', radius_m: 2, preview_url: 'a.glb' }],
        { ...INITIAL_BATCH_SETTINGS.config, samplesPerModel: 3 },
        0, controller.signal, () => {}, () => {},
      ),
    );
    if (outcome === 'failure') await assert.rejects(result, /render failed/);
    else assert.equal((await result).captured, outcome === 'cancel' ? 1 : 3);
    assert.equal(revision, 1);
    assert.notEqual(key(), before);
    assert.equal(key(), viewfinderFrameKey(manual, 960, 640, false, 1, false));
  });
}

test('the first batch frame, viewport changes and immediate failures invalidate an unchanged pose', async () => {
  let revision = 0;
  const key = (height: number, busy: boolean) => viewfinderFrameKey(manual, 960, height, false, revision, busy);
  const before = key(640, false);
  assert.notEqual(before, key(640, true));
  assert.notEqual(key(640, true), key(610, true));
  await assert.rejects(withViewfinderPose(manual, () => {}, () => revision++, () => {
    throw new Error('invalid config');
  }), /invalid config/);
  assert.notEqual(before, key(640, false));
});
