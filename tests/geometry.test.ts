import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { extractModelGeometry, projectTargetAnnotations } from '../src/core/projection.ts';

type Point = [number, number];

// Check against the signed distance to each edge, independently of the hull implementation.
function assertEnclosed(corners: Point[], points: Point[]) {
  for (let i = 0; i < corners.length; i++) {
    const [x, y] = corners[i];
    const [endX, endY] = corners[(i + 1) % corners.length];
    const dx = endX - x;
    const dy = endY - y;
    const length = Math.hypot(dx, dy);
    assert.ok(length > 0);
    for (const [u, v] of points) {
      const outside = (dy * (u - x) - dx * (v - y)) / length;
      if (outside > 1e-7) assert.fail(`Point (${u}, ${v}) outside edge ${i} by ${outside} px`);
    }
  }
}

function project(positions: number[], tilt: number) {
  const geo = new THREE.BufferGeometry();
  const vertices = new THREE.Float32BufferAttribute(positions, 3);
  geo.setAttribute('position', vertices);
  const root = new THREE.Group();
  root.add(new THREE.Mesh(geo));
  const model = extractModelGeometry(root);
  root.rotation.z = tilt;
  const camera = new THREE.PerspectiveCamera(90, 1, 1, 100);
  camera.position.z = 10;
  const { obb } = projectTargetAnnotations(model, root, camera, 1024, 1024);
  assert.ok(obb);
  const points: Point[] = [];
  for (let i = 0; i < vertices.count; i++) {
    const p = new THREE.Vector3()
      .fromBufferAttribute(vertices, i)
      .applyMatrix4(root.matrixWorld)
      .project(camera);
    points.push([(p.x + 1) * 512, (1 - p.y) * 512]);
  }
  const exported: Point[] = [];
  for (let i = 0; i < 8; i += 2) {
    exported.push([
      Number(obb.cornersNorm[i].toFixed(6)) * 1024,
      Number(obb.cornersNorm[i + 1].toFixed(6)) * 1024,
    ]);
  }
  return { obb, points, exported };
}

test('dense mesh OBB and six-decimal YOLO corners retain isolated antenna tips', () => {
  // 4,800 vertices. The tips at indices 1 and 4,799 straddle the block boundary.
  // Both would be missed by a stride of two.
  const positions = [-1, -0.1, 0, -3, 0, 0, -1, 0.1, 0];
  for (let i = 0; i < 799; i++) {
    positions.push(-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0);
  }
  positions.push(1, -0.1, 0, 1, 0.1, 0, 6, 0, 0);
  const { obb, points, exported } = project(positions, 0.41);
  assert.ok(Math.abs(obb.width - 9 * 51.2) < 0.01);
  assert.ok(Math.abs(obb.height - 2 * 51.2) < 0.01);
  assertEnclosed(obb.corners, points);
  assertEnclosed(exported, points);
});

test('when an oriented corner falls outside the sensor, the export remains a rectangle', () => {
  const { obb, points, exported } = project([-8, -5, 0, 8, -5, 0, 3, 7, 0], 0.6);
  assertEnclosed(obb.corners, points);
  assertEnclosed(exported, points);
  for (const [x, y] of obb.corners) {
    assert.ok(x >= 0 && x <= 1024 && y >= 0 && y <= 1024);
  }
  const [a, b, c] = exported;
  const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]);
  assert.ok(Math.abs(dot) < 1e-6);
});

test('a partially clipped triangle includes the visible sensor-edge intersections', () => {
  const { obb, exported } = project([-1, -2, 0, 12, 0, 0, -1, 2, 0], 0);
  // The two sloping edges intersect the right border above and below the tip.
  const edgePoints: Point[] = [[1024, 512 - (4 / 13) * 51.2], [1024, 512 + (4 / 13) * 51.2]];
  assertEnclosed(obb.corners, edgePoints);
  assertEnclosed(exported, edgePoints);
  assert.ok(exported.every(([x, y]) => x >= 0 && x <= 1024 && y >= 0 && y <= 1024));
});
