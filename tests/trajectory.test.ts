import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { interpolateTrajectoryWaypoints } from '../src/core/poseTruth.ts';
import type { TrajectoryWaypoint } from '../src/types.ts';

type Angles = TrajectoryWaypoint['eulerDeg'];

function waypoints(...angles: Angles[]): TrajectoryWaypoint[] {
  return angles.map((eulerDeg, i) => ({
    id: String(i),
    eulerDeg,
    distanceKm: 30 - i * 10,
    shiftX: 0.2 * i,
    shiftY: -0.1 * i,
  }));
}

// Both the viewfinder and the shutter consume manual XYZ angles. Batch uses XYZW directly.
function manualRotation([x, y, z]: Angles) {
  const rad = THREE.MathUtils.degToRad;
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(x), rad(y), rad(z), 'XYZ'));
}

function checkPose(path: TrajectoryWaypoint[], t: number) {
  const pose = interpolateTrajectoryWaypoints(path, t);
  const batch = new THREE.Quaternion(...pose.quaternionXYZW);
  const manual = manualRotation(pose.eulerDeg);
  // Compare components up to quaternion sign, avoiding the accuracy floor of acos near 1.
  const sign = manual.dot(batch) < 0 ? -1 : 1;
  const error = manual.toArray().map((value, i) => value - sign * pose.quaternionXYZW[i]);
  assert.ok(Math.hypot(...error) < 1e-11, 'Manual and batch orientations differ at t=' + t);
  return pose;
}

test('trajectory preview and shutter follow the batch SLERP on a compound rotation', () => {
  const path = waypoints([0, 0, 0], [60, 60, 60]);
  const mid = checkPose(path, 0.5);
  const expected = manualRotation([0, 0, 0]).slerp(manualRotation([60, 60, 60]), 0.5);
  assert.deepEqual(mid.quaternionXYZW, expected.normalize().toArray());
  assert.equal(mid.distanceKm, 25);
  assert.equal(mid.shiftX, 0.1);
  assert.equal(mid.shiftY, -0.05);
});

test('trajectory keeps authored waypoint angles and precision along the compound flyby', () => {
  const path = waypoints([-45.12345, -120, -25], [0, 0, 0], [55, 135.67891, 35]);
  for (const [i, wp] of path.entries()) {
    assert.deepEqual(checkPose(path, i / 2).eulerDeg, wp.eulerDeg);
  }
  for (let i = 0; i <= 100; i++) checkPose(path, i / 100);
});

test('forward and reverse full turns preserve the displayed XYZ branch across poles', () => {
  for (const turns of [1, -1, 2, -2]) {
    const path = waypoints([12, -180, 25], [12, -180 + turns * 360, 25]);
    for (let i = 0; i <= 144; i++) {
      const expected = [12, -180 + turns * 360 * (i / 144), 25];
      const actual = checkPose(path, i / 144).eulerDeg;
      actual.forEach((angle, axis) => assert.ok(Math.abs(angle - expected[axis]) < 1e-9));
    }
  }
});

test('at or near gimbal lock, the displayed XYZ rotation still reconstructs the captured pose', () => {
  for (const y of [90, -90, 89.999999, -90.000001, 270]) {
    const path = waypoints([20, y, -45], [65, y, 15]);
    for (let i = 0; i <= 20; i++) checkPose(path, i / 20);
  }
});
