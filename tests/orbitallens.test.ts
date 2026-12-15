import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CustomModelRegistry } from '../src/core/customModels.ts';
import * as THREE from 'three';
import {
  SeededRandom,
  sampleFibonacciAttitude,
  sampleFlybyAttitude,
  sampleStratifiedShift2D,
  sampleUniformQuaternion,
} from '../src/core/prng.ts';
import {
  buildCameraIntrinsics,
  calibratedCaptureFovDeg,
  computeMinimumAreaOBB,
  computePhysicalFovDeg,
  computeSolarPhaseAngleDeg,
  extractMaskPolygon,
  extractModelGeometry,
  projectTargetAnnotations,
} from '../src/core/projection.ts';
import { buildCapturedPose, configureCalibratedCamera } from '../src/core/captureEngine.ts';
import {
  LEFT_HANDED_CAMERA_COORD_INFO,
  LEFT_HANDED_WORLD_COORD_INFO,
  buildPayloadMountMatrix,
  computeLeftHandedCamQuat,
  computeLeftHandedSatQuat,
  computeSixSphericalAngles,
  interpolateTrajectoryWaypoints,
  leftHandedSatQuatToThreeQuat,
  quatWXYZToMatrix3,
  sixAnglesToWorldSatQuat,
} from '../src/core/poseTruth.ts';
import {
  applyCleanReadout,
  applyNoiseToCleanImageData,
  computeBackdropCropTransform,
} from '../src/core/spaceBackdrop.ts';
import {
  buildConciseDatasetFiles,
  buildDatasetFiles,
  buildIncrementalNoiseFiles,
  buildZipArchive,
  buildZipBlobAsync,
  crc32,
  planDatasetSplit,
  withConciseManifest,
} from '../src/core/exporter.ts';
import type { BoundingBox2D, CapturedSample, NoisePreset } from '../src/types.ts';

function makeMockSample(
  index: number,
  modelId: string,
  modelName: string,
  noisePreset: NoisePreset = 'none',
): CapturedSample {
  const cleanBlob = new Blob([new Uint8Array([137, 80, 78, 71, index])], { type: 'image/png' });
  const noisyBlob =
    noisePreset === 'none'
      ? undefined
      : new Blob([new Uint8Array([137, 80, 78, 71, index, 99])], { type: 'image/png' });
  const satQuatWXYZ = { W: 1, X: 0, Y: 0, Z: 0 };
  const camQuatWXYZ = { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 };

  return {
    id: `s_${index}`,
    index,
    modelId,
    modelName,
    isTruncated: false,
    resolution: 1024,
    colorMode: 'mono',
    backdropUsed: 'black',
    imageFormat: 'png',
    imageUrl: noisyBlob ? `blob:noisy/${index}` : `blob:clean/${index}`,
    thumbUrl: `blob:thumb/${index}`,
    cleanBlob,
    cleanUrl: `blob:clean/${index}`,
    noisyBlob,
    noisyUrl: noisyBlob ? `blob:noisy/${index}` : undefined,
    noisePreset,
    noiseSeed: 1000 + index,
    exposureScale: 1,
    maskBlob: new Blob([new Uint8Array([137, 80, 78, 71, 255])], { type: 'image/png' }),
    maskUrl: `blob:mask/${index}`,
    bbox: {
      xmin: 320,
      ymin: 288,
      xmax: 704,
      ymax: 672,
      cxNorm: 0.5,
      cyNorm: 0.46875,
      wNorm: 0.375,
      hNorm: 0.375,
      areaRatio: 0.14062,
    },
    obb: {
      corners: [
        [336, 296],
        [696, 312],
        [688, 664],
        [328, 648],
      ],
      cornersNorm: [
        0.328125,
        0.289063,
        0.679688,
        0.304688,
        0.671875,
        0.648438,
        0.320313,
        0.632813,
      ],
      cx: 512,
      cy: 480,
      width: 360,
      height: 352,
      angleDeg: 14.5,
      areaRatio: 0.1208,
    },
    segmentationNorm: [0.33, 0.29, 0.68, 0.3, 0.67, 0.65, 0.32, 0.63],
    foregroundRatio: 0.0642,
    keypoints: Array.from({ length: 9 }, (_, k) => ({
      name: k === 0 ? 'centroid' : `obb_${k}`,
      u: 512,
      v: 480,
      uNorm: 0.5,
      vNorm: 0.46875,
      depthM: 20000,
      inFrame: true,
    })),
    pose: {
      opticsMode: 'physical_fixed',
      quaternionXYZW: [1, 0, 0, 0],
      satQuatWXYZ,
      camQuatWXYZ,
      sixAngles: computeSixSphericalAngles(satQuatWXYZ, camQuatWXYZ),
      payloadMountMatrix: buildPayloadMountMatrix([0, 0, 0]),
      translationCamM: [0, 0, 20000],
      distanceKm: 20,
      fovDeg: 0.337,
      cameraIntrinsicsK: [
        [174080, 0, 512],
        [0, 174080, 512],
        [0, 0, 1],
      ],
      sunAzimuthDeg: 135,
      sunElevationDeg: 20,
      sunIntensity: 3.2,
      solarPhaseDeg: 131.6,
      viewDirectionBody: [0, 0, 1],
    },
    createdAt: '2026-11-15T00:00:00.000Z',
    source: 'batch',
  };
}

test('SeededRandom determinism and SO(3) / Fibonacci / Flyby unit quaternions', () => {
  const rngA = new SeededRandom(12345);
  const rngB = new SeededRandom(12345);
  for (let i = 0; i < 25; i++) {
    assert.equal(rngA.next(), rngB.next());
  }

  let posZ = 0;
  let negZ = 0;
  const total = 40;
  for (let i = 0; i < total; i++) {
    const q = sampleFibonacciAttitude(i, total, rngA);
    const norm = Math.hypot(q[0], q[1], q[2], q[3]);
    assert.ok(Math.abs(norm - 1) < 1e-6);

    const quat = new THREE.Quaternion(...q);
    const camInBody = new THREE.Vector3(0, 0, 1).applyQuaternion(quat.clone().invert());
    if (camInBody.z >= 0) posZ++;
    else negZ++;
  }
  assert.ok(posZ >= 15 && negZ >= 15);

  const qStart = sampleUniformQuaternion(rngA);
  const qEnd = sampleUniformQuaternion(rngA);
  const qMid = sampleFlybyAttitude(5, 11, qStart, qEnd);
  assert.ok(Math.abs(Math.hypot(...qMid) - 1) < 1e-6);
});

test('Phase 2 Self-Test #1 & #2: Left-Handed SatQuat={1,0,0,0} and CamQuat={0.5,0.5,-0.5,0.5}', () => {
  const sat = new THREE.Group();
  sat.add(new THREE.Mesh(new THREE.BoxGeometry(6, 4, 4)));
  sat.quaternion.identity();
  sat.updateMatrixWorld(true);

  const geom = extractModelGeometry(sat);
  const cam = new THREE.PerspectiveCamera();
  configureCalibratedCamera(cam, geom, sat.quaternion, 4.5, 20, 0, 0, 1, {
    opticsMode: 'auto_fit',
  });

  const proj = projectTargetAnnotations(geom, sat, cam, 1024, 1024, 1);

  // Self-Test #2: Zero attitude target body quaternion MUST be { W: 1, X: 0, Y: 0, Z: 0 }
  assert.deepEqual(proj.satQuatWXYZ, { W: 1, X: 0, Y: 0, Z: 0 });

  // Self-Test #1: Default front camera quaternion MUST be { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 }
  assert.deepEqual(proj.camQuatWXYZ, { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 });

  // Verify leftHandedSatQuatToThreeQuat round-trip across random rotations
  const rng = new SeededRandom(2026);
  for (let i = 0; i < 20; i++) {
    const qTuple = sampleUniformQuaternion(rng);
    const qThree = new THREE.Quaternion(...qTuple).normalize();
    const satLh = computeLeftHandedSatQuat(qThree, 8);
    const qRoundTrip = leftHandedSatQuatToThreeQuat(satLh);
    const dot = Math.abs(qThree.dot(qRoundTrip));
    assert.ok(Math.abs(dot - 1) < 1e-6, `Expected quaternion dot ~1, got ${dot}`);
  }
});

test('Phase 1 Six Spherical Angles (alpha in [0,2pi), beta in [0,pi]) & attitude conversion module', () => {
  const rng = new SeededRandom(777);
  const camQuat = computeLeftHandedCamQuat(new THREE.Quaternion());
  assert.deepEqual(camQuat, { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 });

  for (let i = 0; i < 30; i++) {
    const qTuple = sampleUniformQuaternion(rng);
    const satQuat = computeLeftHandedSatQuat(new THREE.Quaternion(...qTuple), 8);
    const six = computeSixSphericalAngles(satQuat, camQuat);

    for (let k = 0; k < 3; k++) {
      assert.ok(six.alphaRad[k] >= 0 && six.alphaRad[k] < Math.PI * 2);
      assert.ok(six.betaRad[k] >= 0 && six.betaRad[k] <= Math.PI);
    }

    // Exact reconstruction from 6 spherical angles back to Left-Handed World SatQuat
    const reconstructed = sixAnglesToWorldSatQuat(six.alphaRad, six.betaRad, camQuat, 8);
    const dot = Math.abs(
      satQuat.W * reconstructed.W +
        satQuat.X * reconstructed.X +
        satQuat.Y * reconstructed.Y +
        satQuat.Z * reconstructed.Z,
    );
    assert.ok(Math.abs(dot - 1) < 1e-5, `Expected 6-angle round-trip dot ~1, got ${dot}`);

    // Perturbed neural-network prediction still orthogonalizes onto proper SO(3) (det = +1)
    const noisyAlpha: [number, number, number] = [
      six.alphaRad[0] + 0.03,
      six.alphaRad[1] - 0.02,
      six.alphaRad[2] + 0.025,
    ];
    const noisyBeta: [number, number, number] = [
      Math.min(Math.PI, Math.max(0, six.betaRad[0] - 0.02)),
      Math.min(Math.PI, Math.max(0, six.betaRad[1] + 0.03)),
      Math.min(Math.PI, Math.max(0, six.betaRad[2] - 0.015)),
    ];
    const orthoQuat = sixAnglesToWorldSatQuat(noisyAlpha, noisyBeta, camQuat, 6);
    const rMat = quatWXYZToMatrix3(orthoQuat);
    assert.ok(Math.abs(rMat.determinant() - 1) < 1e-5);
  }
});

test('Phase 2 Priority 3: Custom Trajectory 360-deg yaw sweep interpolates smoothly without collapsing', () => {
  const waypoints = [
    { id: 'w0', eulerDeg: [0, -180, 0] as [number, number, number], distanceKm: 30 },
    { id: 'w1', eulerDeg: [0, 180, 0] as [number, number, number], distanceKm: 10 },
  ];

  const quarter = interpolateTrajectoryWaypoints(waypoints, 0.25);
  const mid = interpolateTrajectoryWaypoints(waypoints, 0.5);
  const end = interpolateTrajectoryWaypoints(waypoints, 1.0);

  assert.equal(quarter.eulerDeg[1], -90);
  assert.equal(quarter.distanceKm, 25);
  assert.ok(Math.abs(quarter.quaternionXYZW[1] - Math.sin(-Math.PI / 4)) < 1e-4);

  // At t=0.5, yaw is 0 deg => identity quaternion [0, 0, 0, 1] and distance 20 km
  assert.deepEqual(mid.eulerDeg, [0, 0, 0]);
  assert.equal(mid.distanceKm, 20);
  assert.ok(Math.abs(mid.quaternionXYZW[3] - 1) < 1e-5);

  assert.equal(end.distanceKm, 10);
});

test('Phase 2 Priority 1 & 4: Concise exporter & decoupled clean/noisy rules', () => {
  // Case A: Noise disabled (`noisePreset === 'none'`) -> ZERO `images_noisy/` files emitted!
  const cleanSamples = [
    makeMockSample(1, 'sentinel_1a', 'Sentinel-1A 雷达卫星', 'none'),
    makeMockSample(2, 'sentinel_1a', 'Sentinel-1A 雷达卫星', 'none'),
  ];
  const conciseCleanFiles = buildConciseDatasetFiles(cleanSamples);
  const cleanPaths = conciseCleanFiles.map((f) => f.path);

  assert.ok(cleanPaths.includes('images/000000.png'));
  assert.ok(cleanPaths.includes('labels/000000.txt'));
  assert.ok(cleanPaths.includes('poses/000000.json'));
  assert.ok(cleanPaths.includes('classes.txt'));
  assert.ok(cleanPaths.includes('data.yaml'));
  assert.ok(
    !cleanPaths.some((p) => p.startsWith('images_noisy')),
    'Expected zero noisy files when noisePreset === "none"',
  );

  // Verify poses/000000.json exact schema & key order
  const poseJsonRaw = new TextDecoder().decode(
    conciseCleanFiles.find((f) => f.path === 'poses/000000.json')!.bytes,
  );
  const poseObj = JSON.parse(poseJsonRaw);
  assert.equal(poseObj.CoordinateInfo, LEFT_HANDED_WORLD_COORD_INFO);
  assert.equal(poseObj.CameraCoordInfo, LEFT_HANDED_CAMERA_COORD_INFO);
  assert.deepEqual(Object.keys(poseObj.Location.SatQuat), ['W', 'X', 'Y', 'Z']);
  assert.deepEqual(Object.keys(poseObj.Location.CamQuat), ['W', 'X', 'Y', 'Z']);
  assert.deepEqual(poseObj.Location.SatQuat, { W: 1, X: 0, Y: 0, Z: 0 });
  assert.deepEqual(poseObj.Location.CamQuat, { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 });

  // Case B: Noise enabled + extra multi-tier noise pack + incremental noise-only export
  const noisySamples = [
    makeMockSample(1, 'sentinel_1a', 'Sentinel-1A 雷达卫星', 'low'),
  ];
  const conciseNoisyFiles = buildConciseDatasetFiles(noisySamples, {
    extraNoisePacks: {
      high: [new Uint8Array([1, 2, 3])],
    },
  });
  const noisyPaths = new Set(conciseNoisyFiles.map((f) => f.path));
  assert.ok(noisyPaths.has('images/000000.png'));
  assert.ok(noisyPaths.has('images_noisy/000000.png'));
  assert.ok(noisyPaths.has('images_noisy_high/000000.png'));

  const incrementalOnly = buildIncrementalNoiseFiles(
    cleanSamples,
    'medium',
    [new Uint8Array([9]), new Uint8Array([10])],
    new Map(cleanSamples.map((s, i) => [s.id, String(i).padStart(6, '0') + '.png'])),
  );
  assert.deepEqual(
    incrementalOnly.map((f) => f.path),
    ['images_noisy_medium/000000.png', 'images_noisy_medium/000001.png'],
  );

  // Verify pixel-level clean readout vs noise application
  const buf = new Uint8ClampedArray([100, 150, 200, 255, 40, 80, 120, 255]);
  const fakeImageData = { data: buf, width: 2, height: 1 } as unknown as ImageData;
  applyCleanReadout(fakeImageData, 'mono', 1);
  assert.equal(buf[0], buf[1]);
  assert.equal(buf[1], buf[2]);
  const cleanGray0 = buf[0];
  applyNoiseToCleanImageData(fakeImageData, 'mono', 'high', 42);
  assert.equal(buf[0], buf[1]);
  assert.equal(buf[1], buf[2]);
  assert.ok(buf[0] !== cleanGray0 || buf[4] !== 76);
});

test('Rotating Calipers 2D Minimum-Area OBB tightly fits tilted solar wings', () => {
  const angleRad = THREE.MathUtils.degToRad(35);
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  const cx = 320;
  const cy = 320;
  const halfL = 120;
  const halfW = 18;

  const pts: { x: number; y: number }[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i <= 40; i++) {
    const uLocal = -halfL + (2 * halfL * i) / 40;
    for (const vLocal of [-halfW, 0, halfW]) {
      const x = cx + uLocal * cosA - vLocal * sinA;
      const y = cy + uLocal * sinA + vLocal * cosA;
      pts.push({ x, y });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  const aabbArea = (maxX - minX) * (maxY - minY);
  const fallback: BoundingBox2D = {
    xmin: minX,
    ymin: minY,
    xmax: maxX,
    ymax: maxY,
    cxNorm: 0.5,
    cyNorm: 0.5,
    wNorm: (maxX - minX) / 640,
    hNorm: (maxY - minY) / 640,
    areaRatio: aabbArea / (640 * 640),
  };

  const obb = computeMinimumAreaOBB(pts, 640, 640, fallback);
  assert.ok(obb !== null);
  assert.ok(Math.abs(obb.width - 240) < 1.5, `Expected width ~240, got ${obb.width}`);
  assert.ok(Math.abs(obb.height - 36) < 1.5, `Expected height ~36, got ${obb.height}`);
  assert.ok(Math.abs(obb.angleDeg - 35) < 1.0, `Expected angle ~35 deg, got ${obb.angleDeg}`);
  assert.ok(obb.areaRatio < fallback.areaRatio * 0.45);
});

test('extractMaskPolygon traces concave solar-wing silhouette and bridges 1-px thin antennas', () => {
  const size = 128;
  const rgba = new Uint8Array(size * size * 4);
  let drawnPixels = 0;
  const setAlpha = (x: number, y: number) => {
    const idx = (y * size + x) * 4 + 3;
    if (rgba[idx] === 0) {
      rgba[idx] = 255;
      drawnPixels++;
    }
  };

  for (let y = 48; y <= 80; y++) {
    for (let x = 52; x <= 76; x++) setAlpha(x, y);
  }
  for (let y = 58; y <= 70; y++) {
    for (let x = 20; x <= 108; x++) setAlpha(x, y);
  }
  for (let y = 28; y <= 47; y++) {
    if (y !== 38) setAlpha(64, y);
  }

  const fallback: BoundingBox2D = {
    xmin: 20,
    ymin: 28,
    xmax: 108,
    ymax: 80,
    cxNorm: 0.5,
    cyNorm: 0.42,
    wNorm: 88 / 128,
    hNorm: 52 / 128,
    areaRatio: (88 * 52) / (128 * 128),
  };

  const { polygonNorm, foregroundPixels } = extractMaskPolygon(rgba, size, size, fallback);
  assert.equal(foregroundPixels, drawnPixels);
  assert.ok(polygonNorm.length >= 12);
});

function exportedText(files: ReturnType<typeof buildDatasetFiles>, path: string) {
  const bytes = files.find((file) => file.path === path)?.bytes;
  assert.ok(bytes instanceof Uint8Array, path);
  return new TextDecoder().decode(bytes);
}

// Rasterize the exported contour at pixel centers, including any spill outside the target.
function maskIoU(polygon: number[], rgba: Uint8Array, side: number, foreground: number) {
  const xs = polygon.filter((_, i) => i % 2 === 0);
  const ys = polygon.filter((_, i) => i % 2 === 1);
  let intersection = 0;
  let union = foreground;
  for (let y = Math.floor(Math.min(...ys)); y < Math.max(...ys); y++) {
    for (let x = Math.floor(Math.min(...xs)); x < Math.max(...xs); x++) {
      let inside = false;
      for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
        if ((ys[i] > y + 0.5) === (ys[j] > y + 0.5)) continue;
        const crossing = xs[i] + (y + 0.5 - ys[i]) * (xs[j] - xs[i]) / (ys[j] - ys[i]);
        if (x + 0.5 < crossing) inside = !inside;
      }
      if (!inside) continue;
      if (rgba[(y * side + x) * 4 + 3]) intersection++;
      else union++;
    }
  }
  return intersection / union;
}

for (const { x, y, rows, area, iou } of [
  { x: 501, y: 601, rows: ['##', '##'], area: 4, iou: 1 },
  { x: 1021, y: 1022, rows: ['#..', '###'], area: 4, iou: 1 },
  { x: 0, y: 0, rows: ['##.##'], area: 5, iou: 0.8 },
  { x: 25, y: 30, rows: ['##', '..', '..', '..', '..', '##'], area: 4, iou: 1 },
]) {
  test(`1024px mask at (${x}, ${y}) keeps pixel edges and closes only the gap`, () => {
    const sample = makeMockSample(1, 'tiny', 'Tiny');
    const side = sample.resolution;
    const rgba = new Uint8Array(side * side * 4);
    rows.forEach((row, dy) => {
      [...row].forEach((cell, dx) => {
        if (cell === '#') rgba[((y + dy) * side + x + dx) * 4 + 3] = 255;
      });
    });
    Object.assign(sample.bbox, { xmin: x, ymin: y, xmax: x + rows[0].length, ymax: y + rows.length });
    const mask = extractMaskPolygon(rgba, side, side, sample.bbox);
    assert.equal(mask.foregroundPixels, 4);
    sample.segmentationNorm = mask.polygonNorm;
    sample.foregroundRatio = mask.foregroundPixels / (side * side);
    const files = buildDatasetFiles([sample], 0.8);
    const [ann] = JSON.parse(exportedText(files, 'annotations/instances_train.json')).annotations;
    assert.equal(maskIoU(ann.segmentation[0], rgba, side, 4), iou);
    assert.equal(ann.area, area);
  });
}

test('COCO area uses the pixel coordinates after segmentation rounding', () => {
  const sample = makeMockSample(1, 'tiny', 'Tiny');
  sample.segmentationNorm = [10, 10, 10, 13.004, 12.006, 10].map(v => v / sample.resolution);
  const files = buildDatasetFiles([sample], 0.8);
  const [ann] = JSON.parse(exportedText(files, 'annotations/instances_train.json')).annotations;
  assert.deepEqual(ann.segmentation, [[10, 10, 10, 13, 12.01, 10]]);
  assert.equal(ann.area, 3.015);
});

test('YOLO-Pose masks off-frame and invalid points without clipping pose JSON', () => {
  const sample = makeMockSample(1, 'tiny', 'Tiny');
  const points = sample.keypoints;
  Object.assign(points[1], { u: -128, uNorm: -0.125, inFrame: false });
  Object.assign(points[2], { v: 1152, vNorm: 1.125, inFrame: false });
  points[3].inFrame = false;
  points[4].uNorm = NaN;
  points[5].vNorm = Infinity;
  points[6].uNorm = 1.01;
  points[7].depthM = -1;
  Object.assign(points[8], { u: 0, v: 1024, uNorm: 0, vNorm: 1 });
  const files = buildDatasetFiles([sample], 0.8);
  const line = exportedText(files, 'labels_pose/train/tiny_00001.txt');
  assert.equal(line.trim().split(' ').slice(5).join(' '),
    '0.500000 0.468750 2 ' + '0 0 0 '.repeat(7) + '0.000000 1.000000 2');
  const [pose] = JSON.parse(exportedText(files, 'annotations/poses_6dof.json'));
  assert.equal(pose.keypoints_2d[1].u, -128);
  assert.equal(pose.keypoints_2d[1].uNorm, -0.125);
  assert.equal(pose.keypoints_2d[2].v, 1152);
  assert.equal(pose.keypoints_2d[2].vNorm, 1.125);
});

test('full and concise exports retain the actual truncation flag', async () => {
  for (const isTruncated of [false, true]) {
    const sample = { ...makeMockSample(1, 'hubble', 'Hubble'), isTruncated };
    const full = buildDatasetFiles([sample]);
    const concise = await withConciseManifest([sample], buildConciseDatasetFiles([sample]));
    const pose = JSON.parse(exportedText(full, 'poses/train/hubble_00001.json'));
    const compactPose = JSON.parse(exportedText(concise, 'poses/000000.json'));
    const [pose6d] = JSON.parse(exportedText(full, 'annotations/poses_6dof.json'));
    const coco = JSON.parse(exportedText(full, 'annotations/instances_train.json'));
    const manifest = JSON.parse(exportedText(concise, 'sample_manifest.json'));
    assert.equal(pose.TargetMeta.IsTruncated, isTruncated);
    assert.equal(compactPose.TargetMeta.IsTruncated, isTruncated);
    assert.equal(pose6d.is_truncated, isTruncated);
    assert.equal(coco.annotations[0].is_truncated, isTruncated);
    assert.equal(manifest.samples[0].is_truncated, isTruncated);
  }
});

test('Dual camera optics (auto_fit vs physical_fixed) and solar phase geometry', () => {
  const smallSat = new THREE.Group();
  smallSat.add(new THREE.Mesh(new THREE.SphereGeometry(1.2, 8, 8)));
  const largeSat = new THREE.Group();
  largeSat.add(new THREE.Mesh(new THREE.BoxGeometry(14, 6, 8)));

  const geomSmall = extractModelGeometry(smallSat);
  const geomLarge = extractModelGeometry(largeSat);
  const cam = new THREE.PerspectiveCamera();
  const q = new THREE.Quaternion();

  const fovSmall = configureCalibratedCamera(cam, geomSmall, q, 1.2, 20, 0, 0, 1, {
    opticsMode: 'physical_fixed',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
  });
  const fovLarge = configureCalibratedCamera(cam, geomLarge, q, 9.0, 20, 0, 0, 1, {
    opticsMode: 'physical_fixed',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
  });
  assert.equal(fovSmall, fovLarge);
  assert.ok(Math.abs(fovSmall - computePhysicalFovDeg(1200, 7.06)) < 1e-9);

  const K1 = buildCameraIntrinsics(fovSmall, 640, 640);
  const K2 = buildCameraIntrinsics(fovLarge, 640, 640);
  assert.deepEqual(K1, K2);

  const autoFov = configureCalibratedCamera(cam, geomLarge, q, 9.0, 25, 0.6, -0.5, 1);
  assert.ok(Math.abs(autoFov - calibratedCaptureFovDeg(9.0)) < 1e-6);

  assert.equal(computeSolarPhaseAngleDeg(0, 0), 0);
  assert.equal(computeSolarPhaseAngleDeg(90, 0), 90);
  assert.equal(computeSolarPhaseAngleDeg(180, 0), 180);
});

test('5-task dataset exporter generates Detect, OBB, Seg, Pose, Poses JSON, COCO, SPEED+ 6DoF, and Python scripts', async () => {
  const samples: CapturedSample[] = [
    ...Array.from({ length: 5 }, (_, i) => makeMockSample(i + 1, 'hubble', 'Hubble 空间望远镜')),
    ...Array.from({ length: 5 }, (_, i) => makeMockSample(i + 6, 'landsat_8', 'Landsat-8 陆地卫星')),
  ];

  const split = planDatasetSplit(samples, 0.8);
  assert.equal(split.classes.length, 2);
  assert.equal(split.trainSamples.length, 8);
  assert.equal(split.valSamples.length, 2);

  const files = buildDatasetFiles(samples, 0.8);
  const paths = new Set(files.map((f) => f.path));

  for (const required of [
    'data.yaml',
    'data_obb.yaml',
    'data_seg.yaml',
    'data_pose.yaml',
    'classes.txt',
    'scripts/train_yolo.py',
    'scripts/visualize_gt.py',
    'annotations/instances_train.json',
    'annotations/instances_val.json',
    'annotations/poses_6dof.json',
    'labels/train/hubble_00001.txt',
    'labels_obb/train/hubble_00001.txt',
    'labels_seg/train/hubble_00001.txt',
    'labels_pose/train/hubble_00001.txt',
    'poses/train/hubble_00001.json',
    'masks/train/hubble_00001.png',
  ]) {
    assert.ok(paths.has(required), `Missing exported file: ${required}`);
  }

  // Image payloads are Blobs: the async builder references them directly as Blob parts
  const zipBytes = new Uint8Array(await (await buildZipBlobAsync(files)).arrayBuffer());
  const view = new DataView(zipBytes.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(zipBytes.length - 22, true), 0x06054b50);
  assert.equal(view.getUint16(zipBytes.length - 22 + 10, true), files.length);
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);

  // The sync Uint8Array-only builder rejects Blob payloads instead of silently corrupting the archive
  assert.throws(() => buildZipArchive(files));
});

test('Blob-streaming ZIP builder is byte-identical to the in-memory builder', async () => {
  const payloads = [
    { path: 'a/hello.txt', data: new TextEncoder().encode('hello orbit') },
    { path: 'images/000000.png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]) },
    { path: '中文/目录.json', data: new TextEncoder().encode('{"k":1}') },
  ];
  const memZip = buildZipArchive(payloads.map((p) => ({ path: p.path, bytes: p.data })));
  const progress: number[] = [];
  const blobZip = await buildZipBlobAsync(
    payloads.map((p, i) => ({
      path: p.path,
      // mix Blob and Uint8Array payloads
      bytes: i % 2 === 0 ? new Blob([p.data]) : p.data,
    })),
    { onProgress: (done) => progress.push(done) },
  );
  const blobBytes = new Uint8Array(await blobZip.arrayBuffer());
  assert.equal(blobZip.type, 'application/zip');
  assert.deepEqual(blobBytes, memZip);
  assert.deepEqual(progress, [1, 2, 3]);
});

test('Halton 2D low-discrepancy shift + exact 8-corner framing populates >= 12/16 sensor grid cells', () => {
  const sat = new THREE.Group();
  sat.add(new THREE.Mesh(new THREE.BoxGeometry(10, 3.2, 3.2)));
  const geom = extractModelGeometry(sat);
  const cam = new THREE.PerspectiveCamera();
  const rng = new SeededRandom(42);
  const offsetU = rng.next();
  const offsetV = rng.next();

  const grid4x4 = new Uint32Array(16);
  const total = 24;

  for (let i = 0; i < total; i++) {
    const qTuple = sampleFibonacciAttitude(i, total, rng);
    sat.quaternion.set(qTuple[0], qTuple[1], qTuple[2], qTuple[3]);
    sat.updateMatrixWorld(true);

    const [sx, sy] = sampleStratifiedShift2D(i, 0.85, offsetU, offsetV);
    const distKm = rng.range(10, 38);
    configureCalibratedCamera(cam, geom, sat.quaternion, 6.0, distKm, sx, sy, 1, {
      opticsMode: 'auto_fit',
      allowEdgeTruncation: false,
    });

    const proj = projectTargetAnnotations(geom, sat, cam, 1024, 1024, 1);
    assert.ok(proj.bbox !== null);
    const gx = Math.min(3, Math.max(0, Math.floor(proj.bbox.cxNorm * 4)));
    const gy = Math.min(3, Math.max(0, Math.floor(proj.bbox.cyNorm * 4)));
    grid4x4[gy * 4 + gx]++;
  }

  let occupied = 0;
  for (let i = 0; i < 16; i++) {
    if (grid4x4[i] > 0) occupied++;
  }
  assert.ok(occupied >= 12, `Expected >= 12/16 4x4 grid cells occupied, got ${occupied}/16`);
});

test('OpenCV / SPEED+ 6-DoF camera-frame pose reprojects 3D keypoints to < 0.01 px under off-center pan', () => {
  const sat = new THREE.Group();
  const wing = new THREE.Mesh(new THREE.BoxGeometry(12, 2.4, 3.6));
  wing.position.set(0.4, -0.3, 0.2);
  sat.add(wing);
  sat.updateMatrixWorld(true);

  const geom = extractModelGeometry(sat);
  sat.quaternion.setFromEuler(new THREE.Euler(0.62, -0.95, 0.41, 'XYZ'));
  sat.updateMatrixWorld(true);

  const cam = new THREE.PerspectiveCamera();
  const fovDeg = configureCalibratedCamera(cam, geom, sat.quaternion, 7.0, 22, 0.72, -0.64, 1, {
    opticsMode: 'physical_fixed',
    focalLengthMm: 1200,
    sensorSizeMm: 7.06,
  });

  const K = buildCameraIntrinsics(fovDeg, 1024, 1024);
  const proj = projectTargetAnnotations(geom, sat, cam, 1024, 1024, 1);

  const qCam = new THREE.Quaternion(...proj.cameraQuaternionXYZW);
  const tCam = new THREE.Vector3(...proj.translationCamM);

  for (let i = 0; i < geom.keypoints3D.length; i++) {
    const pBody = geom.keypoints3D[i].point.clone();
    const pCam = pBody.applyQuaternion(qCam).add(tCam);
    const uReproj = K[0][0] * (pCam.x / pCam.z) + K[0][2];
    const vReproj = K[1][1] * (pCam.y / pCam.z) + K[1][2];

    const kp = proj.keypoints[i];
    assert.ok(Math.hypot(uReproj - kp.u, vReproj - kp.v) < 0.01);
  }
});

test('pose schema v2 separates left-handed Location from OpenCV and keeps the multitask aliases', () => {
  const sample = makeMockSample(1, 'sat', 'Satellite');
  sample.pose.translationCamM = [2, -3, 20000];
  const files = buildDatasetFiles([sample]);
  const frame = JSON.parse(exportedText(files, 'poses/train/sat_00001.json'));
  const [row] = JSON.parse(exportedText(files, 'annotations/poses_6dof.json'));
  assert.equal(JSON.parse(exportedText(files, 'dataset_summary.json')).pose_schema_version, 2);
  assert.equal(frame.pose_valid, true);
  for (const record of [frame, row]) {
    assert.deepEqual(record.Location.TranslationCamM, [3, -2, 20000]);
    assert.equal(record.schema_version, 2);
    const { Location, OpenCV } = record.PoseConventions;
    assert.deepEqual(Location.camera_axes, ['up', 'left', 'forward']);
    assert.equal(Location.quaternion_order, 'WXYZ');
    assert.equal(Location.SatQuat, 'body_lh -> world_lh');
    assert.equal(Location.CamQuat, 'camera_lh -> world_lh');
    assert.deepEqual(OpenCV.camera_axes, ['right', 'down', 'forward']);
    assert.equal(OpenCV.quaternion_order, 'XYZW');
    assert.equal(OpenCV.rotation, 'model -> camera_opencv');
    assert.deepEqual(record.OpenCV.translation_m, [2, -3, 20000]);
  }
  assert.deepEqual(row.OpenCV, frame.OpenCV);
  assert.deepEqual(row.q_xyzw, frame.OpenCV.q_xyzw);
  assert.deepEqual(row.euler_xyz_deg, frame.OpenCV.euler_xyz_deg);
  assert.deepEqual(row.r_Vo2To_vbs_true_m, frame.OpenCV.translation_m);
  assert.deepEqual(row.camera_intrinsics_K, frame.CameraOptics.IntrinsicsK);
  assert.deepEqual(row.OpenCV.camera_intrinsics_K, row.camera_intrinsics_K);
  assert.equal(row.PoseConventions.aliases.r_Vo2To_vbs_true_m, 'OpenCV.translation_m');
});

test('exported intrinsic XYZ angles reconstruct the OpenCV quaternion even near gimbal lock', () => {
  const sample = makeMockSample(1, 'sat', 'Satellite');
  for (const y of [32, 89.99, -90]) {
    const expected = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(0.62, THREE.MathUtils.degToRad(y), -0.41, 'XYZ'),
    );
    sample.pose.quaternionXYZW = expected.toArray();
    const [row] = JSON.parse(exportedText(buildDatasetFiles([sample]), 'annotations/poses_6dof.json'));
    const [rx, ry, rz] = row.euler_xyz_deg.map(THREE.MathUtils.degToRad);
    const actual = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
    assert.deepEqual(row.q_xyzw, expected.toArray());
    assert.ok(1 - Math.abs(expected.dot(actual)) < 1e-12, 'Inconsistent rotation at Y=' + y);
  }
});

for (const [shiftX, shiftY] of [[0, 0], [0.72, -0.64]]) {
  test(`exported poses reproject all 9 model keypoints within 0.01 px at shift (${shiftX}, ${shiftY})`, (t) => {
    // With this small target and long lens, rounding translation to 0.1 mm loses > 0.07 px.
    const target = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.16, 0.14));
    const geometry = extractModelGeometry(target);
    target.rotation.set(0.62, -0.95, 0.41);
    const camera = new THREE.PerspectiveCamera();
    const fovDeg = configureCalibratedCamera(camera, geometry, target.quaternion, 0.25, 2, shiftX, shiftY, 1, {
      opticsMode: 'physical_fixed', focalLengthMm: 5000, sensorSizeMm: 1,
    });
    const projected = projectTargetAnnotations(geometry, target, camera, 1024, 1024);
    assert.ok(projected.bbox && projected.obb && !projected.isTruncated);
    const sample = makeMockSample(1, 'sat', 'Satellite');
    sample.keypoints = projected.keypoints;
    sample.bbox = projected.bbox;
    sample.obb = projected.obb;
    sample.pose = buildCapturedPose(projected, fovDeg, {
      opticsMode: 'physical_fixed', distanceKm: 2, resolution: sample.resolution,
      sunAzimuthDeg: 135, sunElevationDeg: 20, sunIntensity: 3.2,
    });

    const frame = JSON.parse(exportedText(buildConciseDatasetFiles([sample]), 'poses/000000.json'));
    const files = buildDatasetFiles([sample]);
    assert.deepEqual(JSON.parse(exportedText(files, 'poses/train/sat_00001.json')), frame);
    const [row] = JSON.parse(exportedText(files, 'annotations/poses_6dof.json'));
    const [coco] = JSON.parse(exportedText(files, 'annotations/instances_train.json')).annotations;
    const { SatQuat, CamQuat, TranslationCamM } = frame.Location;
    const bodyToWorld = new THREE.Quaternion(SatQuat.X, SatQuat.Y, SatQuat.Z, SatQuat.W).normalize();
    const worldToCamera = new THREE.Quaternion(CamQuat.X, CamQuat.Y, CamQuat.Z, CamQuat.W).normalize().invert();
    const bodyToCV = new THREE.Quaternion(...row.q_xyzw);
    const translation = new THREE.Vector3(...row.r_Vo2To_vbs_true_m);
    const [rx, ry, rz] = frame.OpenCV.euler_xyz_deg.map(THREE.MathUtils.degToRad);
    const frameRotation = new THREE.Euler(rx, ry, rz, 'XYZ');
    const frameTranslation = new THREE.Vector3(...frame.OpenCV.translation_m);
    const K = frame.OpenCV.camera_intrinsics_K;
    assert.deepEqual(K, row.camera_intrinsics_K);
    assert.deepEqual(frame.OpenCV.q_xyzw, row.q_xyzw);
    let maxError = 0;
    assert.equal(geometry.keypoints3D.length, 9);
    for (const [i, { name, point }] of geometry.keypoints3D.entries()) {
      const { u, v, inFrame } = row.keypoints_2d[i];
      assert.deepEqual(coco.keypoints.slice(3 * i, 3 * i + 3), [u, v, 2]);
      assert.ok(inFrame);
      // Independently follow the declared left-handed axes and camera-to-world direction.
      const lh = new THREE.Vector3(point.x, point.z, point.y)
        .applyQuaternion(bodyToWorld).applyQuaternion(worldToCamera).add(new THREE.Vector3(...TranslationCamM));
      const cv = point.clone().applyQuaternion(bodyToCV).add(translation);
      const fromEuler = point.clone().applyEuler(frameRotation).add(frameTranslation);
      for (const p of [cv, fromEuler, new THREE.Vector3(-lh.y, -lh.x, lh.z)]) {
        const error = Math.hypot(K[0][0] * p.x / p.z + K[0][2] - u, K[1][1] * p.y / p.z + K[1][2] - v);
        assert.ok(error < 0.01, `${name} reprojection error ${error} px`);
        maxError = Math.max(maxError, error);
      }
    }
    t.diagnostic(`Max reprojection error ${maxError.toFixed(6)} px`);
  });
}

test('Chinese filenames keep their display names and use the full SHA-256 of the model bytes', async (t) => {
  const registry = new CustomModelRegistry([]);
  t.after(() => registry.dispose());
  const bytes = Uint8Array.of(0, 255, 128, 1);
  const a = await registry.importFile(new File([bytes], '通信卫星.glb'));
  const b = await registry.importFile(new File(['other'], '遥感卫星.glb'));
  assert.equal(a.model.id, 'custom_' + createHash('sha256').update(bytes).digest('hex'));
  assert.notEqual(a.model.id, b.model.id);
  assert.equal(a.model.name, '通信卫星');
  assert.equal(b.model.name, '遥感卫星');
});

test('Same filename with different bytes yields separate counts and classes in both layouts', async (t) => {
  const registry = new CustomModelRegistry([]);
  t.after(() => registry.dispose());
  const { model: a } = await registry.importFile(new File(['A'], '卫星.gltf'));
  const { model: b } = await registry.importFile(new File(['B'], '卫星.gltf'));
  const samples = [a, b, a].map((m, i) => makeMockSample(i, m.id, m.name));
  const plan = planDatasetSplit(samples, 0.8);
  assert.equal(plan.classes.length, 2);
  assert.equal(plan.sampleCountByModel.get(a.id), 2);
  assert.equal(plan.sampleCountByModel.get(b.id), 1);
  assert.notEqual(plan.classIndexByModelId.get(a.id), plan.classIndexByModelId.get(b.id));
  for (const files of [buildConciseDatasetFiles(samples), buildDatasetFiles(samples)]) {
    const read = (path: string) => new TextDecoder().decode(files.find(f => f.path === path)!.bytes as Uint8Array);
    assert.deepEqual(read('classes.txt').trim().split('\n'), [a.id, b.id].sort());
    for (const model of [a, b]) {
      const index = plan.classIndexByModelId.get(model.id);
      assert.ok(read('data.yaml').includes(`${index}: ${model.id} # 卫星`));
    }
    for (const sample of samples) {
      const image = files.find(f => f.path.startsWith('images/') && f.bytes === sample.cleanBlob)!;
      const label = read(image.path.replace(/^images\//, 'labels/').replace(/\.png$/, '.txt'));
      assert.equal(label.split(' ')[0], String(plan.classIndexByModelId.get(sample.modelId)));
    }
  }
});

test('Repeated imports reuse the first model even after renaming or concurrent selection', async (t) => {
  const registry = new CustomModelRegistry([]);
  t.after(() => registry.dispose());
  const results = await Promise.all([1, 2].map(() => registry.importFile(new File(['A'], '通信卫星.glb'))));
  assert.equal(results.filter(r => r.duplicate).length, 1);
  const renamed = await registry.importFile(new File(['A'], '副本.glb'));
  assert.equal(renamed.duplicate, true);
  assert.equal(renamed.model.name, '通信卫星');
  assert.equal(renamed.model, results[0].model);
  assert.equal(renamed.model, results[1].model);
  const plan = planDatasetSplit([...results, renamed].map(({ model }, i) =>
    makeMockSample(i, model.id, model.name)), 0.8);
  assert.equal(plan.classes.length, 1);
  assert.equal(plan.sampleCountByModel.get(renamed.model.id), 3);
});

test('A forced SHA-256 collision with equal byte lengths rejects the second file and preserves the first', async (t) => {
  const registry = new CustomModelRegistry([]);
  t.after(() => registry.dispose());
  t.mock.method(crypto.subtle, 'digest', async () => new ArrayBuffer(32));
  const first = await registry.importFile(new File(['AA'], '卫星.glb'));
  await assert.rejects(registry.importFile(new File(['AB'], '卫星.glb')), /ID 冲突/);
  const retry = await registry.importFile(new File(['AA'], '卫星.glb'));
  assert.equal(retry.model, first.model);
});

test('A custom ID reserved by a catalog model is rejected', async (t) => {
  const id = 'custom_' + createHash('sha256').update('A').digest('hex');
  const registry = new CustomModelRegistry([{ id }]);
  t.after(() => registry.dispose());
  await assert.rejects(registry.importFile(new File(['A'], '卫星.glb')), /ID 冲突/);
});

test('Gallery and both layouts agree on class splits, regardless of order or repeated batches', () => {
  const samples = Array.from({ length: 10 }, (_, i) => ({
    ...makeMockSample(i, 'hubble', 'Hubble'),
    cleanSha256: String(i % 5).padStart(64, '0'),
  }));
  // Fresh IDs, identical originals in the repeated batch.
  for (let i = 5; i < 10; i++) samples[i].cleanBlob = samples[i - 5].cleanBlob;
  samples[2].imageFormat = 'jpeg';
  samples[7].imageFormat = 'jpeg';
  const gallery = planDatasetSplit([...samples].reverse(), 0.6);
  const val = new Set(gallery.valSamples.map(s => s.id));
  assert.equal(val.size, 4);
  for (let i = 0; i < 5; i++) assert.equal(val.has(samples[i].id), val.has(samples[i + 5].id));
  const layouts = [
    buildConciseDatasetFiles(samples, { trainSplitRatio: 0.6 }),
    buildDatasetFiles(samples, 0.6),
  ];
  for (const files of layouts) {
    const data = new Map(files.map(f => [f.path, f.bytes]));
    const read = (name: string) => new TextDecoder().decode(data.get(name) as Uint8Array);
    for (const name of data.keys()) {
      if (!name.endsWith('.yaml')) continue;
      assert.match(read(name), /^train: train\.txt$/m);
      assert.match(read(name), /^val: val\.txt$/m);
    }
    const seen = new Set<string>();
    for (const split of ['train', 'val']) {
      const paths = read(split + '.txt').trim().split('\n');
      assert.equal(paths.length, split === 'val' ? 4 : 6);
      for (const path of paths) {
        assert.ok(path.startsWith('./images/'));
        assert.ok(!seen.has(path));
        seen.add(path);
        const blob = data.get(path.slice(2));
        assert.ok(blob);
        const sample = samples.find(s => s.cleanBlob === blob)!;
        assert.equal(val.has(sample.id), split === 'val');
      }
    }
    assert.equal(seen.size, samples.length);
  }
});

test('A class with a single unique image never validates against its own training data', () => {
  const sample = makeMockSample(1, 'hubble', 'Hubble');
  for (const files of [buildDatasetFiles([sample]), buildConciseDatasetFiles([sample])]) {
    const val = files.find(f => f.path === 'val.txt');
    assert.ok(val);
    assert.equal(val.bytes.length, 0);
    const yaml = files.find(f => f.path === 'data.yaml')!;
    assert.match(new TextDecoder().decode(yaml.bytes as Uint8Array), /^val: val\.txt$/m);
  }
});

test('Hard-negative background samples emit empty YOLO .txt labels, 0 COCO annotations, and clean data.yaml classes', () => {
  const posSample = makeMockSample(1, 'hubble', 'Hubble 空间望远镜');
  const negSample: CapturedSample = {
    ...posSample,
    id: 'neg_1',
    index: 2,
    modelId: 'bg_negative',
    modelName: '纯背景负样本',
    isNegative: true,
    backdropUsed: 'earth_nadir',
    segmentationNorm: [],
    foregroundRatio: 0,
    keypoints: [],
  };

  const split = planDatasetSplit([posSample, negSample], 0.8);
  assert.equal(split.classes.length, 1);
  assert.equal(split.classes[0].modelId, 'hubble');
  assert.equal(split.trainSamples.length, 2);

  const files = buildDatasetFiles([posSample, negSample], 0.8);
  const negDet = files.find((f) => f.path === 'labels/train/bg_negative_00002.txt');
  assert.ok(negDet);
  assert.equal(negDet.bytes.length, 0);

  const conciseFiles = buildConciseDatasetFiles([posSample, negSample]);
  const negativePose = JSON.parse(exportedText(conciseFiles, 'poses/000001.json'));
  assert.equal(negativePose.pose_valid, false, 'Background-only poses are placeholders');
  const conciseNegLbl = conciseFiles.find((f) => f.path === 'labels/000001.txt');
  assert.ok(conciseNegLbl);
  assert.equal(conciseNegLbl.bytes.length, 0);
});

test('Photographic backdrop random crop transform guarantees zero out-of-bounds corners across seeds & aspect ratios', () => {
  const backdrops = [
    { kind: 'starfield' as const, imgW: 3840, imgH: 1920 },
    { kind: 'earth_limb' as const, imgW: 1920, imgH: 1078 },
    { kind: 'earth_nadir' as const, imgW: 1920, imgH: 1277 },
  ];
  const viewports = [
    [1024, 1024],
    [1480, 920],
    [720, 1080],
  ] as const;

  for (const { kind, imgW, imgH } of backdrops) {
    // Default hero seed produces unrotated centered initial framing
    const hero = computeBackdropCropTransform(1024, 1024, imgW, imgH, kind, 202611);
    assert.equal(hero.thetaRad, 0);
    assert.equal(hero.offsetX, 0);
    assert.equal(hero.offsetY, 0);

    // Distinct seeds produce distinct crop transforms
    const tA = computeBackdropCropTransform(1024, 1024, imgW, imgH, kind, 1001);
    const tB = computeBackdropCropTransform(1024, 1024, imgW, imgH, kind, 1002);
    assert.ok(
      Math.abs(tA.thetaRad - tB.thetaRad) > 1e-4 ||
        Math.abs(tA.offsetX - tB.offsetX) > 0.5 ||
        Math.abs(tA.offsetY - tB.offsetY) > 0.5,
    );

    // Verify all 4 viewport corners map strictly inside drawn image bounds for 200 seeds
    for (const [vw, vh] of viewports) {
      const halfW = vw * 0.5;
      const halfH = vh * 0.5;
      const corners = [
        [-halfW, -halfH],
        [halfW, -halfH],
        [halfW, halfH],
        [-halfW, halfH],
      ] as const;

      for (let seed = 1; seed <= 200; seed++) {
        const tf = computeBackdropCropTransform(vw, vh, imgW, imgH, kind, seed * 7919);
        const cosT = Math.cos(tf.thetaRad);
        const sinT = Math.sin(tf.thetaRad);
        const sx = tf.flipX ? -1 : 1;
        const sy = tf.flipY ? -1 : 1;
        const imgMinX = -tf.drawWidth * 0.5 + tf.offsetX;
        const imgMaxX = tf.drawWidth * 0.5 + tf.offsetX;
        const imgMinY = -tf.drawHeight * 0.5 + tf.offsetY;
        const imgMaxY = tf.drawHeight * 0.5 + tf.offsetY;

        for (const [cx, cy] of corners) {
          const uRot = cx * cosT + cy * sinT;
          const vRot = -cx * sinT + cy * cosT;
          const uLocal = sx * uRot;
          const vLocal = sy * vRot;
          assert.ok(uLocal >= imgMinX && uLocal <= imgMaxX, `Corner X out of bounds for ${kind} seed=${seed}`);
          assert.ok(vLocal >= imgMinY && vLocal <= imgMaxY, `Corner Y out of bounds for ${kind} seed=${seed}`);
        }
      }
    }
  }
});
