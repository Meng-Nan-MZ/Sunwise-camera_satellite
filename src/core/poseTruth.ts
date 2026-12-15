import * as THREE from 'three';
import type {
  Pose6DoF,
  QuatWXYZ,
  SixSphericalAngles,
  TrajectoryWaypoint,
} from '../types.ts';

/**
 * Phase 2 Left-Handed World Coordinate System descriptor (exact specification).
 * - Origin: target spacecraft center
 * - +X: image right
 * - +Y: pointing from target center toward default front camera
 * - +Z: image up
 */
export const LEFT_HANDED_WORLD_COORD_INFO =
  'left-handed coordinates; Origin: target center; X:right,Z:up';

/**
 * Phase 2 Left-Handed Observation Camera Coordinate System descriptor (exact specification).
 * - Origin: camera optical center
 * - +Z: forward along the optical axis (can miss the target origin when panned)
 * - +X: image up
 * - +Y: image left
 */
export const LEFT_HANDED_CAMERA_COORD_INFO =
  'left-handed coordinates; Z:optical axis, X:UP, Y:left';

export const POSE_SCHEMA_VERSION = 2;

// The two legacy descriptor strings above apply only to Location. Each rotation
// acts on column vectors, mapping coordinates from the first frame to the second.
const POSE_CONVENTIONS = {
  Location: {
    handedness: 'left',
    descriptors: ['CoordinateInfo', 'CameraCoordInfo'],
    world_origin: 'target model root',
    world_axes: ['right', 'toward default front camera', 'up'],
    body_axes: ['+X_model', '+Z_model', '+Y_model'],
    camera_origin: 'observation camera optical center',
    camera_axes: ['up', 'left', 'forward'],
    quaternion: 'Hamilton, column vectors',
    quaternion_order: 'WXYZ',
    SatQuat: 'body_lh -> world_lh',
    CamQuat: 'camera_lh -> world_lh',
    TranslationCamM: 'model origin in camera_lh (m) = [-Y_opencv, -X_opencv, Z_opencv]',
    DistanceKm: 'camera center to model origin (km)',
  },
  OpenCV: {
    handedness: 'right',
    model: 'Three.js model root (m), +X right, +Y up, +Z toward default front camera at zero attitude',
    camera_origin: 'observation camera optical center',
    camera_axes: ['right', 'down', 'forward'],
    rotation: 'model -> camera_opencv',
    q_xyzw: 'Hamilton, column vectors',
    quaternion_order: 'XYZW',
    euler_xyz_deg: 'intrinsic XYZ in degrees, R = Rx(x) Ry(y) Rz(z)',
    translation_m: 'model origin in camera_opencv (m)',
    camera_intrinsics_K: 'row-major pinhole K in pixels, origin top left, u right, v down',
    projection: '[u, v, 1]^T ~ K (R(q_xyzw) P_model + translation_m)',
  },
  SixSphericalAngles: 'body_lh X,Y,Z axes in image frame (right, up, toward camera). ' +
    'Alpha = atan2(y,x) mod 2pi, Beta = acos(z). Rad/deg by suffix, Vector6Rad = [Alpha..., Beta...]',
  PayloadCameraMountMatrix: 'payload local -> model, right-handed Three.js axes, ' +
    'row-major 4x4, column vectors, intrinsic XYZ, translation in metres',
  'CameraOptics.IntrinsicsK': 'OpenCV.camera_intrinsics_K',
  'CameraOptics.FovDeg': 'vertical field of view in degrees',
  'CameraOptics.SolarPhaseDeg': 'angle at target between camera and sun in degrees',
} as const;

export const MULTITASK_POSE_CONVENTIONS = {
  Location: POSE_CONVENTIONS.Location,
  OpenCV: POSE_CONVENTIONS.OpenCV,
  six_spherical_angles: POSE_CONVENTIONS.SixSphericalAngles,
  fov_deg: POSE_CONVENTIONS['CameraOptics.FovDeg'],
  solar_phase_deg: POSE_CONVENTIONS['CameraOptics.SolarPhaseDeg'],
  sun_azimuth_deg: 'Three.js world, from +Z toward +X',
  sun_elevation_deg: 'Three.js world, from the XZ plane toward +Y',
  keypoints_2d: 'u right, v down from top left (px), depthM = camera_opencv Z (m)',
  aliases: {
    q_xyzw: 'OpenCV.q_xyzw',
    euler_xyz_deg: 'OpenCV.euler_xyz_deg',
    r_Vo2To_vbs_true_m: 'OpenCV.translation_m',
    camera_intrinsics_K: 'OpenCV.camera_intrinsics_K',
    distance_km: 'Location.DistanceKm',
  },
} as const;

const TWO_PI = Math.PI * 2;

function cleanZero(v: number, digits = 6): number {
  const rounded = Number(v.toFixed(digits));
  return Object.is(rounded, -0) || Math.abs(rounded) < 1e-12 ? 0 : rounded;
}

/**
 *Basis permutation matrix P swapping Y and Z between Three.js right-handed world
 * (+X right, +Y up, +Z toward front camera) and Phase 2 left-handed world
 * (+X right, +Y toward front camera, +Z up):
 *   P = [[1, 0, 0], [0, 0, 1], [0, 1, 0]], P^-1 = P, det(P) = -1.
 */
const BASIS_SWAP_P = new THREE.Matrix3().set(
  1, 0, 0,
  0, 0, 1,
  0, 1, 0,
);

/**
 * Columns are the left-handed camera axes expressed in Three.js camera coordinates:
 * +X_cam = +Y_ct up, +Y_cam = -X_ct left, +Z_cam = -Z_ct forward.
 *   C_cam = [[0, -1, 0], [1, 0, 0], [0, 0, -1]], det(C_cam) = -1.
 */
const LH_CAMERA_TO_THREE = new THREE.Matrix3().set(
  0, -1, 0,
  1,  0, 0,
  0,  0, -1,
);

/**
 * Converts a 3x3 proper rotation matrix R in SO(3) to a canonical Hamilton quaternion {W, X, Y, Z}
 * with W >= 0 (or first non-zero component > 0 when W == 0).
 */
export function matrix3ToQuatWXYZ(rot3: THREE.Matrix3, digits = 6): QuatWXYZ {
  const e = rot3.elements; // column-major
  const m4 = new THREE.Matrix4().set(
    e[0], e[3], e[6], 0,
    e[1], e[4], e[7], 0,
    e[2], e[5], e[8], 0,
    0,    0,    0,    1,
  );
  const q = new THREE.Quaternion().setFromRotationMatrix(m4).normalize();

  let sign = 1;
  if (q.w < -1e-9) {
    sign = -1;
  } else if (Math.abs(q.w) <= 1e-9) {
    if (q.x < -1e-9) sign = -1;
    else if (Math.abs(q.x) <= 1e-9 && q.y < -1e-9) sign = -1;
    else if (Math.abs(q.x) <= 1e-9 && Math.abs(q.y) <= 1e-9 && q.z < -1e-9) sign = -1;
  }

  return {
    W: cleanZero(q.w * sign, digits),
    X: cleanZero(q.x * sign, digits),
    Y: cleanZero(q.y * sign, digits),
    Z: cleanZero(q.z * sign, digits),
  };
}

/**
 * Converts a Hamilton quaternion {W, X, Y, Z} into a 3x3 rotation matrix.
 */
export function quatWXYZToMatrix3(quat: QuatWXYZ): THREE.Matrix3 {
  const q = new THREE.Quaternion(quat.X, quat.Y, quat.Z, quat.W).normalize();
  const m4 = new THREE.Matrix4().makeRotationFromQuaternion(q);
  return new THREE.Matrix3().setFromMatrix4(m4);
}

/**
 * Computes Phase 2 `Location.SatQuat` ({W, X, Y, Z}) from Three.js target world quaternion.
 * Self-Test #2: At zero rotation (identity quaternion), returns `{ W: 1, X: 0, Y: 0, Z: 0 }`.
 */
export function computeLeftHandedSatQuat(targetWorldQuat: THREE.Quaternion, digits = 6): QuatWXYZ {
  const m4 = new THREE.Matrix4().makeRotationFromQuaternion(targetWorldQuat.clone().normalize());
  const rThree = new THREE.Matrix3().setFromMatrix4(m4);
  // R_sat_LH = P * R_target_three * P (det = (-1)*(+1)*(-1) = +1)
  const rSatLh = new THREE.Matrix3()
    .multiplyMatrices(BASIS_SWAP_P, rThree)
    .multiply(BASIS_SWAP_P);
  return matrix3ToQuatWXYZ(rSatLh, digits);
}

/**
 * Converts a Phase 2 Left-Handed `SatQuat` ({W, X, Y, Z}) back into a Three.js world quaternion.
 */
export function leftHandedSatQuatToThreeQuat(satQuat: QuatWXYZ): THREE.Quaternion {
  const rSatLh = quatWXYZToMatrix3(satQuat);
  const rThree = new THREE.Matrix3()
    .multiplyMatrices(BASIS_SWAP_P, rSatLh)
    .multiply(BASIS_SWAP_P);
  const e = rThree.elements;
  const m4 = new THREE.Matrix4().set(
    e[0], e[3], e[6], 0,
    e[1], e[4], e[7], 0,
    e[2], e[5], e[8], 0,
    0,    0,    0,    1,
  );
  return new THREE.Quaternion().setFromRotationMatrix(m4).normalize();
}

/**
 * Computes Phase 2 `Location.CamQuat` ({W, X, Y, Z}) from Three.js observation camera world quaternion.
 * Self-Test #1: Default front camera facing target origin (+Z_cam = -Y_world, +X_cam = +Z_world, +Y_cam = -X_world)
 * returns `{ W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 }`.
 */
export function computeLeftHandedCamQuat(cameraWorldQuat: THREE.Quaternion, digits = 6): QuatWXYZ {
  const m4 = new THREE.Matrix4().makeRotationFromQuaternion(cameraWorldQuat.clone().normalize());
  const rCamThree = new THREE.Matrix3().setFromMatrix4(m4);
  // R_cam_LH = P * R_cam_three * C_cam (det = (-1)*(+1)*(-1) = +1)
  const rCamLh = new THREE.Matrix3()
    .multiplyMatrices(BASIS_SWAP_P, rCamThree)
    .multiply(LH_CAMERA_TO_THREE);
  return matrix3ToQuatWXYZ(rCamLh, digits);
}

/**
 * Builds the 3x3 image-plane reference basis R_ref = [X_img, Y_img, Z_img] in Left-Handed World coordinates
 * from `CamQuat` ({W, X, Y, Z}):
 *   +X_img = -Y_cam_LH (image horizontal right)
 *   +Y_img = +X_cam_LH (image vertical up)
 *   +Z_img = -Z_cam_LH (out of image plane toward camera)
 */
function buildImagePlaneBasisFromCamQuat(camQuat: QuatWXYZ): THREE.Matrix3 {
  const rCam = quatWXYZToMatrix3(camQuat);
  const c = rCam.elements; // col0 = X_cam [c0,c1,c2], col1 = Y_cam [c3,c4,c5], col2 = Z_cam [c6,c7,c8]
  return new THREE.Matrix3().set(
    -c[3], c[0], -c[6],
    -c[4], c[1], -c[7],
    -c[5], c[2], -c[8],
  );
}

/**
 * Computes the Phase 1 ONNX 6 spherical attitude angles:
 * - Planar projection angles alpha_{x,y,z} in [0, 2*pi)
 * - Spatial polar angles beta_{x,y,z} in [0, pi]
 * for the target body's 3 unit axes expressed in the observation image-plane reference system.
 */
export function computeSixSphericalAngles(
  satQuat: QuatWXYZ,
  camQuat: QuatWXYZ,
): SixSphericalAngles {
  const rSat = quatWXYZToMatrix3(satQuat);
  const rRef = buildImagePlaneBasisFromCamQuat(camQuat);
  const rRefT = rRef.clone().transpose();
  // Columns of rImg are the 3 body unit vectors in (X_img, Y_img, Z_img)
  const rImg = new THREE.Matrix3().multiplyMatrices(rRefT, rSat);
  const m = rImg.elements;

  const alphaRad: [number, number, number] = [0, 0, 0];
  const betaRad: [number, number, number] = [0, 0, 0];
  const alphaDeg: [number, number, number] = [0, 0, 0];
  const betaDeg: [number, number, number] = [0, 0, 0];

  for (let axis = 0; axis < 3; axis++) {
    const ux = m[axis * 3];
    const uy = m[axis * 3 + 1];
    const uz = Math.max(-1, Math.min(1, m[axis * 3 + 2]));

    const beta = Math.acos(uz);
    const sinBeta = Math.hypot(ux, uy);
    let alpha = sinBeta < 1e-8 ? 0 : Math.atan2(uy, ux);
    if (alpha < 0) alpha += TWO_PI;
    if (alpha >= TWO_PI) alpha -= TWO_PI;

    alphaRad[axis] = cleanZero(alpha, 6);
    betaRad[axis] = cleanZero(beta, 6);
    alphaDeg[axis] = cleanZero(THREE.MathUtils.radToDeg(alpha), 3);
    betaDeg[axis] = cleanZero(THREE.MathUtils.radToDeg(beta), 3);
  }

  return {
    alphaRad,
    betaRad,
    alphaDeg,
    betaDeg,
    vector6Rad: [
      alphaRad[0],
      alphaRad[1],
      alphaRad[2],
      betaRad[0],
      betaRad[1],
      betaRad[2],
    ],
  };
}

/**
 * Phase 1 Attitude Conversion Module:
 * Reconstructs the Left-Handed World `SatQuat` ({W, X, Y, Z}) from the 6 spherical angles
 * (alpha_{x,y,z} in [0, 2*pi), beta_{x,y,z} in [0, pi]), projecting noisy neural network
 * predictions onto the nearest proper orthogonal rotation matrix in SO(3) via polar iteration.
 */
export function sixAnglesToWorldSatQuat(
  alphaRad: readonly [number, number, number],
  betaRad: readonly [number, number, number],
  camQuat: QuatWXYZ = { W: 0.5, X: 0.5, Y: -0.5, Z: 0.5 },
  digits = 6,
): QuatWXYZ {
  const cols: number[] = [];
  for (let k = 0; k < 3; k++) {
    const sb = Math.sin(betaRad[k]);
    const cb = Math.cos(betaRad[k]);
    cols.push(sb * Math.cos(alphaRad[k]), sb * Math.sin(alphaRad[k]), cb);
  }

  // Matrix whose columns are the 3 reconstructed unit vectors in image-plane coordinates
  const mImg = new THREE.Matrix3().set(
    cols[0], cols[3], cols[6],
    cols[1], cols[4], cols[7],
    cols[2], cols[5], cols[8],
  );

  const rRef = buildImagePlaneBasisFromCamQuat(camQuat);
  const qMat = new THREE.Matrix3().multiplyMatrices(rRef, mImg);

  // Newton-Schulz / Higham polar orthogonalization: Q_{i+1} = 0.5 * (Q_i + Q_i^{-T})
  const invT = new THREE.Matrix3();
  for (let iter = 0; iter < 10; iter++) {
    const det = qMat.determinant();
    if (Math.abs(det) < 1e-10) break;
    invT.copy(qMat).invert().transpose();
    const qe = qMat.elements;
    const ie = invT.elements;
    for (let i = 0; i < 9; i++) {
      qe[i] = 0.5 * (qe[i] + ie[i]);
    }
  }

  // Enforce right-handed matrix determinant (+1) in SO(3)
  if (qMat.determinant() < 0) {
    const qe = qMat.elements;
    qe[6] = -qe[6];
    qe[7] = -qe[7];
    qe[8] = -qe[8];
  }

  return matrix3ToQuatWXYZ(qMat, digits);
}

/**
 * Builds the 4x4 homogeneous installation matrix of the target satellite's onboard payload camera
 * relative to the satellite body frame (Phase 1 Section 2.1).
 */
export function buildPayloadMountMatrix(
  mountEulerDeg: readonly [number, number, number] = [0, 0, 0],
  mountOffsetM: readonly [number, number, number] = [0, 0, 0],
): Pose6DoF['payloadMountMatrix'] {
  const euler = new THREE.Euler(
    THREE.MathUtils.degToRad(mountEulerDeg[0]),
    THREE.MathUtils.degToRad(mountEulerDeg[1]),
    THREE.MathUtils.degToRad(mountEulerDeg[2]),
    'XYZ',
  );
  const m4 = new THREE.Matrix4().makeRotationFromEuler(euler);
  const e = m4.elements; // column-major
  return [
    [cleanZero(e[0], 6), cleanZero(e[4], 6), cleanZero(e[8], 6), cleanZero(mountOffsetM[0], 4)],
    [cleanZero(e[1], 6), cleanZero(e[5], 6), cleanZero(e[9], 6), cleanZero(mountOffsetM[1], 4)],
    [cleanZero(e[2], 6), cleanZero(e[6], 6), cleanZero(e[10], 6), cleanZero(mountOffsetM[2], 4)],
    [0, 0, 0, 1],
  ];
}

/**
 * Builds the canonical per-frame `poses/<stem>.json` ground-truth object required by Phase 1 & Phase 2.
 * Preserves exact top-level `CoordinateInfo`, `CameraCoordInfo`, and `Location: { SatQuat, CamQuat }`.
 */
export function buildPoseJsonRecord(pose: Pose6DoF, extraMeta?: {
  modelId?: string;
  modelName?: string;
  resolution?: number;
  isNegative?: boolean;
  isTruncated?: boolean;
}) {
  const q = pose.quaternionXYZW;
  const t = pose.translationCamM;
  return {
    schema_version: POSE_SCHEMA_VERSION,
    // Background frames keep the same shape for existing readers but have no target pose.
    pose_valid: Boolean(q && t && !extraMeta?.isNegative),
    PoseConventions: POSE_CONVENTIONS,
    CoordinateInfo: LEFT_HANDED_WORLD_COORD_INFO,
    CameraCoordInfo: LEFT_HANDED_CAMERA_COORD_INFO,
    Location: {
      SatQuat: pose.satQuatWXYZ,
      CamQuat: pose.camQuatWXYZ,
      DistanceKm: pose.distanceKm,
      TranslationCamM: t && [-t[1], -t[0], t[2]],
    },
    OpenCV: {
      q_xyzw: q,
      euler_xyz_deg: q && quaternionToEulerXYZDeg(new THREE.Quaternion(...q)),
      translation_m: t,
      camera_intrinsics_K: pose.cameraIntrinsicsK,
    },
    SixSphericalAngles: {
      AlphaRad: pose.sixAngles.alphaRad,
      BetaRad: pose.sixAngles.betaRad,
      AlphaDeg: pose.sixAngles.alphaDeg,
      BetaDeg: pose.sixAngles.betaDeg,
      Vector6Rad: pose.sixAngles.vector6Rad,
    },
    PayloadCameraMountMatrix: pose.payloadMountMatrix,
    CameraOptics: {
      OpticsMode: pose.opticsMode,
      FovDeg: pose.fovDeg,
      IntrinsicsK: pose.cameraIntrinsicsK,
      SolarPhaseDeg: pose.solarPhaseDeg,
    },
    ...(extraMeta
      ? {
          TargetMeta: {
            ModelId: extraMeta.modelId ?? '',
            ModelName: extraMeta.modelName ?? '',
            Resolution: extraMeta.resolution ?? 1024,
            IsNegative: Boolean(extraMeta.isNegative),
            IsTruncated: Boolean(extraMeta.isTruncated),
          },
        }
      : {}),
  };
}

/**
 * For XYZ angles, (w ± y, x ± z) is a vector at half the angle X ± Z,
 * scaled by cos(Y/2) ± sin(Y/2). Recover each angle near the authored sweep
 * and retain the sign of its scale to disambiguate Y on either side of a pole.
 */
function trajectoryPhase(s: number, c: number, referenceDeg: number): [number, number] {
  const magnitude = Math.hypot(s, c);
  // At gimbal lock one combination of X and Z is free. Use the user's path for it.
  if (magnitude < 1e-13) return [referenceDeg, 0];
  const angleDeg = 2 * THREE.MathUtils.radToDeg(Math.atan2(s, c));
  const turns = Math.round((referenceDeg - angleDeg) / 360);
  return [angleDeg + 360 * turns, turns % 2 === 0 ? magnitude : -magnitude];
}

function quaternionToEulerXYZDeg(
  q: THREE.Quaternion,
  reference: TrajectoryWaypoint['eulerDeg'] = [0, 0, 0],
): TrajectoryWaypoint['eulerDeg'] {
  const [rx, ry, rz] = reference;
  const [sum, plus] = trajectoryPhase(q.x + q.z, q.w + q.y, rx + rz);
  const [diff, minus] = trajectoryPhase(q.x - q.z, q.w - q.y, rx - rz);
  const y = 2 * THREE.MathUtils.radToDeg(Math.atan2(plus - minus, plus + minus));
  // Suppress numerical jitter on single-axis sweeps without rounding compound poses.
  const snap = (angle: number, ref: number) => Math.abs(angle - ref) < 1e-11 ? ref : angle;
  return [
    snap((sum + diff) / 2, rx),
    snap(y + 360 * Math.round((ry - y) / 360), ry),
    snap((sum - diff) / 2, rz),
  ];
}

/**
 * Interpolates a multi-keyframe attitude & distance trajectory at normalized progress t in [0, 1].
 * Subdivides large Euler sweeps (>60 deg per segment) into intermediate quaternion SLERP sub-arcs so
 * full 360-deg single-axis sweeps and multi-axis tumbles rotate smoothly in the intended direction
 * without collapsing when start/end quaternions coincide.
 */
export function interpolateTrajectoryWaypoints(
  waypoints: readonly TrajectoryWaypoint[],
  tNorm: number,
): {
  quaternionXYZW: [number, number, number, number];
  eulerDeg: [number, number, number];
  distanceKm: number;
  shiftX: number;
  shiftY: number;
} {
  if (waypoints.length === 0) {
    return {
      quaternionXYZW: [0, 0, 0, 1],
      eulerDeg: [0, 0, 0],
      distanceKm: 20,
      shiftX: 0,
      shiftY: 0,
    };
  }

  if (waypoints.length === 1) {
    const wp = waypoints[0];
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(wp.eulerDeg[0]),
        THREE.MathUtils.degToRad(wp.eulerDeg[1]),
        THREE.MathUtils.degToRad(wp.eulerDeg[2]),
        'XYZ',
      ),
    );
    return {
      quaternionXYZW: [q.x, q.y, q.z, q.w],
      eulerDeg: [...wp.eulerDeg],
      distanceKm: wp.distanceKm,
      shiftX: wp.shiftX ?? 0,
      shiftY: wp.shiftY ?? 0,
    };
  }

  const t = Math.max(0, Math.min(1, tNorm));
  const segCount = waypoints.length - 1;
  const scaled = t * segCount;
  const segIdx = Math.min(segCount - 1, Math.floor(scaled));
  const u = scaled - segIdx;

  const wpA = waypoints[segIdx];
  const wpB = waypoints[segIdx + 1];

  const dx = wpB.eulerDeg[0] - wpA.eulerDeg[0];
  const dy = wpB.eulerDeg[1] - wpA.eulerDeg[1];
  const dz = wpB.eulerDeg[2] - wpA.eulerDeg[2];
  const maxAngleDelta = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz));

  // Subdivide segments with >60 deg angular travel so 180/360 deg sweeps preserve full rotation direction
  const subSteps = Math.max(1, Math.ceil(maxAngleDelta / 60));
  const subScaled = u * subSteps;
  const subIdx = Math.min(subSteps - 1, Math.floor(subScaled));
  const tau = subScaled - subIdx;

  const f0 = subIdx / subSteps;
  const f1 = (subIdx + 1) / subSteps;

  const q0 = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(wpA.eulerDeg[0] + dx * f0),
      THREE.MathUtils.degToRad(wpA.eulerDeg[1] + dy * f0),
      THREE.MathUtils.degToRad(wpA.eulerDeg[2] + dz * f0),
      'XYZ',
    ),
  );
  const q1 = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      THREE.MathUtils.degToRad(wpA.eulerDeg[0] + dx * f1),
      THREE.MathUtils.degToRad(wpA.eulerDeg[1] + dy * f1),
      THREE.MathUtils.degToRad(wpA.eulerDeg[2] + dz * f1),
      'XYZ',
    ),
  );

  const qInterp = q0.slerp(q1, tau).normalize();
  // The viewfinder and shutter rebuild a quaternion from these angles. Linear XYZ
  // interpolation only chooses the turn count; SLERP determines the actual pose.
  const endpoint = u === 0 ? wpA : u === 1 ? wpB : undefined;
  const eulerInterp: TrajectoryWaypoint['eulerDeg'] = endpoint
    ? [...endpoint.eulerDeg]
    : quaternionToEulerXYZDeg(qInterp, [
        wpA.eulerDeg[0] + dx * u,
        wpA.eulerDeg[1] + dy * u,
        wpA.eulerDeg[2] + dz * u,
      ]);

  const distanceKm = cleanZero(wpA.distanceKm + (wpB.distanceKm - wpA.distanceKm) * u, 3);
  const shiftX = cleanZero((wpA.shiftX ?? 0) + ((wpB.shiftX ?? 0) - (wpA.shiftX ?? 0)) * u, 4);
  const shiftY = cleanZero((wpA.shiftY ?? 0) + ((wpB.shiftY ?? 0) - (wpA.shiftY ?? 0)) * u, 4);

  return {
    quaternionXYZW: [qInterp.x, qInterp.y, qInterp.z, qInterp.w],
    eulerDeg: eulerInterp,
    distanceKm,
    shiftX,
    shiftY,
  };
}
