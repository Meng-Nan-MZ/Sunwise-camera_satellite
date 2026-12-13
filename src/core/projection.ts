import * as THREE from 'three';
import type {
  BoundingBox2D,
  Keypoint2D,
  OpticsMode,
  OrientedBox2D,
  Pose6DoF,
  QuatWXYZ,
  SixSphericalAngles,
} from '../types.ts';
import {
  computeLeftHandedCamQuat,
  computeLeftHandedSatQuat,
  computeSixSphericalAngles,
} from './poseTruth.ts';

export interface ExtractedModelGeometry {
  /** Pre-flattened [x0, y0, z0, x1, y1, z1, ...] in model root coordinates */
  vertices: Float32Array;
  vertexCount: number;
  triangleCount: number;
  localBox: THREE.Box3;
  boundingSphere: THREE.Sphere;
  dimensionsM: [number, number, number];
  /** 9 canonical 3D keypoints: centroid + 8 corners of the local 3D bounding box */
  keypoints3D: { name: string; point: THREE.Vector3 }[];
}

const KEYPOINT_NAMES = [
  'centroid',
  'obb_lbn',
  'obb_rbn',
  'obb_ltn',
  'obb_rtn',
  'obb_lbf',
  'obb_rbf',
  'obb_ltf',
  'obb_rtf',
] as const;

/**
 * Flatten mesh vertices into the root Object3D's coordinates once, outside the frame loop.
 */
export function extractModelGeometry(root: THREE.Object3D): ExtractedModelGeometry {
  root.updateMatrixWorld(true);
  const rootInverse = root.matrixWorld.clone().invert();
  const transform = new THREE.Matrix4();
  const tempVec = new THREE.Vector3();

  let totalVertices = 0;
  let triangleCount = 0;

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.visible && obj.geometry) {
      const pos = obj.geometry.getAttribute('position');
      if (!pos) return;
      const index = obj.geometry.getIndex();
      if (index) {
        totalVertices += pos.count;
        triangleCount += Math.floor(index.count / 3);
      } else {
        totalVertices += pos.count;
        triangleCount += Math.floor(pos.count / 3);
      }
    }
  });

  const vertices = new Float32Array(totalVertices * 3);
  const localBox = new THREE.Box3();
  let cursor = 0;

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.visible && obj.geometry) {
      const pos = obj.geometry.getAttribute('position');
      if (!pos) return;
      transform.multiplyMatrices(rootInverse, obj.matrixWorld);
      for (let i = 0; i < pos.count; i++) {
        tempVec.fromBufferAttribute(pos, i).applyMatrix4(transform);
        vertices[cursor++] = tempVec.x;
        vertices[cursor++] = tempVec.y;
        vertices[cursor++] = tempVec.z;
        localBox.expandByPoint(tempVec);
      }
    }
  });

  if (localBox.isEmpty()) {
    localBox.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
  }

  const boundingSphere = localBox.getBoundingSphere(new THREE.Sphere());
  const size = localBox.getSize(new THREE.Vector3());
  const center = localBox.getCenter(new THREE.Vector3());
  const min = localBox.min;
  const max = localBox.max;

  const keypoints3D = [
    { name: KEYPOINT_NAMES[0], point: center.clone() },
    { name: KEYPOINT_NAMES[1], point: new THREE.Vector3(min.x, min.y, min.z) },
    { name: KEYPOINT_NAMES[2], point: new THREE.Vector3(max.x, min.y, min.z) },
    { name: KEYPOINT_NAMES[3], point: new THREE.Vector3(min.x, max.y, min.z) },
    { name: KEYPOINT_NAMES[4], point: new THREE.Vector3(max.x, max.y, min.z) },
    { name: KEYPOINT_NAMES[5], point: new THREE.Vector3(min.x, min.y, max.z) },
    { name: KEYPOINT_NAMES[6], point: new THREE.Vector3(max.x, min.y, max.z) },
    { name: KEYPOINT_NAMES[7], point: new THREE.Vector3(min.x, max.y, max.z) },
    { name: KEYPOINT_NAMES[8], point: new THREE.Vector3(max.x, max.y, max.z) },
  ];

  return {
    vertices,
    vertexCount: totalVertices,
    triangleCount,
    localBox,
    boundingSphere,
    dimensionsM: [
      Number(size.x.toFixed(3)),
      Number(size.y.toFixed(3)),
      Number(size.z.toFixed(3)),
    ],
    keypoints3D,
  };
}

interface Pt2D {
  x: number;
  y: number;
}

function cross2D(o: Pt2D, a: Pt2D, b: Pt2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Computes Andrew's Monotone Chain 2D Convex Hull in O(k log k) after fast directional culling.
 */
export function computeConvexHull2D(points: Pt2D[]): Pt2D[] {
  if (points.length <= 2) return [...points];

  let candidates = points;
  // Exact Akl-Toussaint 8-directional octagon interior culling for large dense point clouds
  if (points.length > 320) {
    let minX = points[0];
    let maxX = points[0];
    let minY = points[0];
    let maxY = points[0];
    let minSum = points[0];
    let maxSum = points[0];
    let minDiff = points[0];
    let maxDiff = points[0];

    for (let i = 1; i < points.length; i++) {
      const p = points[i];
      if (p.x < minX.x) minX = p;
      if (p.x > maxX.x) maxX = p;
      if (p.y < minY.y) minY = p;
      if (p.y > maxY.y) maxY = p;
      const s = p.x + p.y;
      const d = p.x - p.y;
      if (s < minSum.x + minSum.y) minSum = p;
      if (s > maxSum.x + maxSum.y) maxSum = p;
      if (d < minDiff.x - minDiff.y) minDiff = p;
      if (d > maxDiff.x - maxDiff.y) maxDiff = p;
    }

    const oct = computeConvexHull2D([
      minX,
      maxX,
      minY,
      maxY,
      minSum,
      maxSum,
      minDiff,
      maxDiff,
    ]);

    if (oct.length >= 3) {
      const filtered: Pt2D[] = [];
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        let strictlyInside = true;
        for (let e = 0; e < oct.length; e++) {
          const a = oct[e];
          const b = oct[(e + 1) % oct.length];
          if (cross2D(a, b, p) <= 1e-6) {
            strictlyInside = false;
            break;
          }
        }
        if (!strictlyInside) filtered.push(p);
      }
      if (filtered.length >= 3) candidates = filtered;
    }
  }

  const sorted = [...candidates].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const lower: Pt2D[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Pt2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// Clamping each rotated corner separately would turn a rectangle into an arbitrary
// quadrilateral. Use an in-frame axis-aligned enclosure for clipped/degenerate cases.
function axisAlignedOBB(
  box: Pick<BoundingBox2D, 'xmin' | 'ymin' | 'xmax' | 'ymax'>,
  imgWidth: number,
  imgHeight: number,
): OrientedBox2D {
  const { xmin, ymin, xmax, ymax } = box;
  const left = Math.floor((xmin / imgWidth) * 1e6) / 1e6;
  const top = Math.floor((ymin / imgHeight) * 1e6) / 1e6;
  const right = Math.ceil((xmax / imgWidth) * 1e6) / 1e6;
  const bottom = Math.ceil((ymax / imgHeight) * 1e6) / 1e6;
  return {
    corners: [[xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]],
    cornersNorm: [left, top, right, top, right, bottom, left, bottom],
    cx: Number(((xmin + xmax) / 2).toFixed(2)),
    cy: Number(((ymin + ymax) / 2).toFixed(2)),
    width: Number((xmax - xmin).toFixed(2)),
    height: Number((ymax - ymin).toFixed(2)),
    angleDeg: 0,
    areaRatio: Number((((xmax - xmin) * (ymax - ymin)) / (imgWidth * imgHeight)).toFixed(5)),
  };
}

/** Test every convex hull edge as a possible axis of the minimum-area rectangle. */
export function computeMinimumAreaOBB(
  points: Pt2D[],
  imgWidth: number,
  imgHeight: number,
  fallbackBBox: BoundingBox2D | null,
): OrientedBox2D | null {
  if (points.length === 0 || !fallbackBBox) return null;

  const hull = computeConvexHull2D(points);
  if (hull.length < 3) return axisAlignedOBB(fallbackBBox, imgWidth, imgHeight);

  let bestArea = Infinity;
  let bestUx = 1;
  let bestUy = 0;
  let bestMinU = 0;
  let bestMaxU = 0;
  let bestMinN = 0;
  let bestMaxN = 0;

  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;

    const ux = dx / len;
    const uy = dy / len;
    const nx = -uy;
    const ny = ux;

    let minU = Infinity;
    let maxU = -Infinity;
    let minN = Infinity;
    let maxN = -Infinity;

    for (let j = 0; j < hull.length; j++) {
      const p = hull[j];
      const pu = ux * p.x + uy * p.y;
      const pn = nx * p.x + ny * p.y;
      if (pu < minU) minU = pu;
      if (pu > maxU) maxU = pu;
      if (pn < minN) minN = pn;
      if (pn > maxN) maxN = pn;
    }

    const area = (maxU - minU) * (maxN - minN);
    if (area < bestArea) {
      bestArea = area;
      bestUx = ux;
      bestUy = uy;
      bestMinU = minU;
      bestMaxU = maxU;
      bestMinN = minN;
      bestMaxN = maxN;
    }
  }

  if (!Number.isFinite(bestArea) || bestArea <= 0) {
    return axisAlignedOBB(fallbackBBox, imgWidth, imgHeight);
  }
  const nx = -bestUy;
  const ny = bestUx;

  const makeCorner = (uProj: number, nProj: number): [number, number] => [
    bestUx * uProj + nx * nProj,
    bestUy * uProj + ny * nProj,
  ];

  const corners: OrientedBox2D['corners'] = [
    makeCorner(bestMinU, bestMinN),
    makeCorner(bestMaxU, bestMinN),
    makeCorner(bestMaxU, bestMaxN),
    makeCorner(bestMinU, bestMaxN),
  ];

  // YOLO writes six decimals. Expand only the serialized rectangle by the
  // worst-case Euclidean rounding error so quantization cannot cut off a tip.
  const pad = Math.hypot(imgWidth, imgHeight) * 0.5e-6;
  const padded = [
    makeCorner(bestMinU - pad, bestMinN - pad),
    makeCorner(bestMaxU + pad, bestMinN - pad),
    makeCorner(bestMaxU + pad, bestMaxN + pad),
    makeCorner(bestMinU - pad, bestMaxN + pad),
  ];
  if (padded.some(([x, y]) => x < 0 || x > imgWidth || y < 0 || y > imgHeight)) {
    return axisAlignedOBB(fallbackBBox, imgWidth, imgHeight);
  }
  const cornersNorm = padded.flatMap(([x, y]) => [
    Number((x / imgWidth).toFixed(6)),
    Number((y / imgHeight).toFixed(6)),
  ]) as OrientedBox2D['cornersNorm'];

  const w = bestMaxU - bestMinU;
  const h = bestMaxN - bestMinN;
  const midU = (bestMinU + bestMaxU) * 0.5;
  const midN = (bestMinN + bestMaxN) * 0.5;
  // Canonical angle in [-90, 90) degrees along the longer axis
  const rawAngle =
    w >= h
      ? THREE.MathUtils.radToDeg(Math.atan2(bestUy, bestUx))
      : THREE.MathUtils.radToDeg(Math.atan2(ny, nx));
  const canonicalAngle = ((((rawAngle + 90) % 180) + 180) % 180) - 90;

  return {
    corners,
    cornersNorm,
    cx: Number((bestUx * midU + nx * midN).toFixed(2)),
    cy: Number((bestUy * midU + ny * midN).toFixed(2)),
    width: Number(Math.max(w, h).toFixed(2)),
    height: Number(Math.min(w, h).toFixed(2)),
    angleDeg: Number(canonicalAngle.toFixed(2)),
    areaRatio: Number(Math.min(1, bestArea / (imgWidth * imgHeight)).toFixed(5)),
  };
}

function perpendicularDistance(pt: Pt2D, lineStart: Pt2D, lineEnd: Pt2D): number {
  const dx = lineEnd.x - lineStart.x;
  const dy = lineEnd.y - lineStart.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(pt.x - lineStart.x, pt.y - lineStart.y);
  const t = Math.max(
    0,
    Math.min(1, ((pt.x - lineStart.x) * dx + (pt.y - lineStart.y) * dy) / lenSq),
  );
  return Math.hypot(pt.x - (lineStart.x + t * dx), pt.y - (lineStart.y + t * dy));
}

function simplifyRDP(points: Pt2D[], epsilon: number): Pt2D[] {
  if (points.length <= 3) return points;
  let maxDist = 0;
  let index = 0;
  const first = points[0];
  const last = points[points.length - 1];

  for (let i = 1; i < points.length - 1; i++) {
    const d = perpendicularDistance(points[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      index = i;
    }
  }

  if (maxDist > epsilon) {
    const left = simplifyRDP(points.slice(0, index + 1), epsilon);
    const right = simplifyRDP(points.slice(index), epsilon);
    return left.slice(0, -1).concat(right);
  }
  return [first, last];
}

/**
 * Extracts a clean, closed, normalized polygon contour [x1, y1, ..., xn, yn] from a RGBA buffer's alpha channel
 * for Ultralytics YOLO-Seg (`yolo11n-seg.pt`) and MS-COCO instance segmentation.
 * Uses 1-cell bridged Moore-Neighbor boundary tracing with Scanline Envelope fallback & RDP simplification.
 */
export function extractMaskPolygon(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  fallbackBox: BoundingBox2D,
): { polygonNorm: number[]; foregroundPixels: number } {
  let foregroundPixels = 0;
  const gridSide = Math.min(256, width);
  const scaleX = width / gridSide;
  const scaleY = height / gridSide;
  const rawGrid = new Uint8Array(gridSide * gridSide);

  for (let y = 0; y < height; y++) {
    const gy = Math.min(gridSide - 1, Math.floor(y / scaleY));
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[rowOff + x * 4 + 3] >= 16) {
        foregroundPixels++;
        const gx = Math.min(gridSide - 1, Math.floor(x / scaleX));
        rawGrid[gy * gridSide + gx] = 1;
      }
    }
  }

  if (foregroundPixels < 4) {
    const { xmin, ymin, xmax, ymax } = fallbackBox;
    return {
      foregroundPixels,
      polygonNorm: [
        Number((xmin / width).toFixed(6)),
        Number((ymin / height).toFixed(6)),
        Number((xmax / width).toFixed(6)),
        Number((ymin / height).toFixed(6)),
        Number((xmax / width).toFixed(6)),
        Number((ymax / height).toFixed(6)),
        Number((xmin / width).toFixed(6)),
        Number((ymax / height).toFixed(6)),
      ],
    };
  }

  // 1-cell 3x3 morphological bridge prevents 1-px thin antennas from splitting into disjoint islands
  const grid = new Uint8Array(gridSide * gridSide);
  let activeCells = 0;
  let startGx = -1;
  let startGy = -1;

  for (let gy = 0; gy < gridSide; gy++) {
    for (let gx = 0; gx < gridSide; gx++) {
      let hit = rawGrid[gy * gridSide + gx];
      if (!hit) {
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          const ny = gy + dy;
          if (ny < 0 || ny >= gridSide) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = gx + dx;
            if (nx >= 0 && nx < gridSide && rawGrid[ny * gridSide + nx]) {
              hit = 1;
              break;
            }
          }
        }
      }
      if (hit) {
        grid[gy * gridSide + gx] = 1;
        activeCells++;
        if (startGx < 0) {
          startGx = gx;
          startGy = gy;
        }
      }
    }
  }

  // Clockwise 8-connected Moore neighborhood offsets starting from West (-1, 0)
  const dirs: readonly [number, number][] = [
    [-1, 0],
    [-1, -1],
    [0, -1],
    [1, -1],
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
  ];

  const isSet = (x: number, y: number) =>
    x >= 0 && x < gridSide && y >= 0 && y < gridSide && grid[y * gridSide + x] === 1;

  const mooreContour: Pt2D[] = [];
  if (startGx >= 0) {
    let cx = startGx;
    let cy = startGy;
    let backDir = 0; // Entered from West (since scan is left-to-right, top-to-bottom)
    const maxSteps = gridSide * gridSide * 2;

    for (let step = 0; step < maxSteps; step++) {
      mooreContour.push({
        x: (cx + 0.5) * scaleX,
        y: (cy + 0.5) * scaleY,
      });

      let foundNext = false;
      for (let k = 1; k <= 8; k++) {
        const dIdx = (backDir + k) % 8;
        const nx = cx + dirs[dIdx][0];
        const ny = cy + dirs[dIdx][1];
        if (isSet(nx, ny)) {
          // Backtrack direction is the neighbor just before dIdx, expressed from (nx, ny)
          const prevIdx = (dIdx + 7) % 8;
          const bx = cx + dirs[prevIdx][0] - nx;
          const by = cy + dirs[prevIdx][1] - ny;
          backDir = dirs.findIndex(([ox, oy]) => ox === bx && oy === by);
          if (backDir < 0) backDir = (dIdx + 4) % 8;
          cx = nx;
          cy = ny;
          foundNext = true;
          break;
        }
      }

      if (!foundNext || (cx === startGx && cy === startGy && mooreContour.length > 2)) {
        break;
      }
    }
  }

  // Verify Moore contour spans the full bounding extent of active cells; if disjoint parts exist, use Scanline Envelope
  let minCellX = gridSide;
  let maxCellX = 0;
  let minCellY = gridSide;
  let maxCellY = 0;
  for (let gy = 0; gy < gridSide; gy++) {
    for (let gx = 0; gx < gridSide; gx++) {
      if (grid[gy * gridSide + gx]) {
        if (gx < minCellX) minCellX = gx;
        if (gx > maxCellX) maxCellX = gx;
        if (gy < minCellY) minCellY = gy;
        if (gy > maxCellY) maxCellY = gy;
      }
    }
  }

  let mMinX = Infinity;
  let mMaxX = -Infinity;
  let mMinY = Infinity;
  let mMaxY = -Infinity;
  for (const p of mooreContour) {
    if (p.x < mMinX) mMinX = p.x;
    if (p.x > mMaxX) mMaxX = p.x;
    if (p.y < mMinY) mMinY = p.y;
    if (p.y > mMaxY) mMaxY = p.y;
  }

  const expectedW = Math.max(1, (maxCellX - minCellX + 1) * scaleX);
  const expectedH = Math.max(1, (maxCellY - minCellY + 1) * scaleY);
  const mooreCoversAll =
    mooreContour.length >= 4 &&
    mMaxX - mMinX >= expectedW * 0.85 &&
    mMaxY - mMinY >= expectedH * 0.85 &&
    activeCells > 0;

  let rawChain: Pt2D[];
  if (mooreCoversAll) {
    rawChain = mooreContour;
  } else {
    // Guaranteed-complete Scanline Left/Right Envelope
    const leftSide: Pt2D[] = [];
    const rightSide: Pt2D[] = [];
    for (let gy = minCellY; gy <= maxCellY; gy++) {
      let lx = -1;
      let rx = -1;
      for (let gx = minCellX; gx <= maxCellX; gx++) {
        if (grid[gy * gridSide + gx]) {
          if (lx < 0) lx = gx;
          rx = gx;
        }
      }
      if (lx >= 0) {
        leftSide.push({ x: lx * scaleX, y: (gy + 0.5) * scaleY });
        rightSide.push({ x: (rx + 1) * scaleX, y: (gy + 0.5) * scaleY });
      }
    }
    rawChain = leftSide.concat(rightSide.reverse());
  }

  // Simplify closed contour via RDP on two halves so start/end seam is preserved cleanly
  const half = Math.floor(rawChain.length / 2);
  const eps = Math.max(1.1, width * 0.0022);
  let simplified =
    half >= 2
      ? simplifyRDP(rawChain.slice(0, half + 1), eps)
          .slice(0, -1)
          .concat(simplifyRDP(rawChain.slice(half).concat([rawChain[0]]), eps).slice(0, -1))
      : rawChain;

  // Cap max vertices at 64 for compact, fast-loading YOLO-Seg labels
  if (simplified.length > 64) {
    const decimated: Pt2D[] = [];
    const stride = simplified.length / 64;
    for (let i = 0; i < 64; i++) {
      decimated.push(simplified[Math.floor(i * stride)]);
    }
    simplified = decimated;
  }

  if (simplified.length < 3) {
    const { xmin, ymin, xmax, ymax } = fallbackBox;
    simplified = [
      { x: xmin, y: ymin },
      { x: xmax, y: ymin },
      { x: xmax, y: ymax },
      { x: xmin, y: ymax },
    ];
  }

  const polygonNorm: number[] = [];
  for (const pt of simplified) {
    polygonNorm.push(
      Number(Math.max(0, Math.min(1, pt.x / width)).toFixed(6)),
      Number(Math.max(0, Math.min(1, pt.y / height)).toFixed(6)),
    );
  }

  return { polygonNorm, foregroundPixels };
}

/**
 * Projects model vertices, 2D tight AABB, 2D minimum-area OBB, and 9 3D-OBB keypoints onto the sensor plane.
 */
export function projectTargetAnnotations(
  geom: ExtractedModelGeometry,
  targetObject: THREE.Object3D,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
  stride = 1,
): {
  bbox: BoundingBox2D | null;
  obb: OrientedBox2D | null;
  keypoints: Keypoint2D[];
  viewDirectionBody: [number, number, number];
  translationCamM: [number, number, number];
  cameraQuaternionXYZW: [number, number, number, number];
  satQuatWXYZ: QuatWXYZ;
  camQuatWXYZ: QuatWXYZ;
  sixAngles: SixSphericalAngles;
} {
  targetObject.updateMatrixWorld(true);
  camera.updateMatrixWorld(true);

  const modelView = new THREE.Matrix4().multiplyMatrices(
    camera.matrixWorldInverse,
    targetObject.matrixWorld,
  );
  const mvp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, modelView);
  const e = mvp.elements;
  const mv = modelView.elements;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const verts = geom.vertices;
  const step = Math.max(1, Math.floor(stride)) * 3;
  // The hull of a union equals the hull of the individual hulls. Reduce
  // consecutive blocks exactly and reuse their point objects on large meshes.
  // Only the viewfinder requests a stride > 1; capture examines every vertex.
  const blockSize = 4096;
  const block: Pt2D[] = [];
  let blockLength = 0;
  const projectedPts: Pt2D[] = [];

  for (let i = 0; i < verts.length; i += step) {
    const x = verts[i];
    const y = verts[i + 1];
    const z = verts[i + 2];

    const zCam = mv[2] * x + mv[6] * y + mv[10] * z + mv[14];
    if (zCam >= -1e-4) continue;

    const wClip = e[3] * x + e[7] * y + e[11] * z + e[15];
    if (wClip <= 1e-6) continue;

    const xNdc = (e[0] * x + e[4] * y + e[8] * z + e[12]) / wClip;
    const yNdc = (e[1] * x + e[5] * y + e[9] * z + e[13]) / wClip;

    const u = (xNdc * 0.5 + 0.5) * width;
    const v = (0.5 - yNdc * 0.5) * height;

    if (u < minX) minX = u;
    if (v < minY) minY = v;
    if (u > maxX) maxX = u;
    if (v > maxY) maxY = v;

    const point = (block[blockLength] ??= { x: 0, y: 0 });
    point.x = u;
    point.y = v;
    blockLength++;
    if (blockLength === blockSize) {
      for (const p of computeConvexHull2D(block)) projectedPts.push({ x: p.x, y: p.y });
      blockLength = 0;
    }
  }
  for (let i = 0; i < blockLength; i++) projectedPts.push(block[i]);

  let bbox: BoundingBox2D | null = null;
  let obb: OrientedBox2D | null = null;
  if (projectedPts.length > 0 && maxX > 0 && maxY > 0 && minX < width && minY < height) {
    const xmin = Math.max(0, Math.min(width, minX));
    const ymin = Math.max(0, Math.min(height, minY));
    const xmax = Math.max(0, Math.min(width, maxX));
    const ymax = Math.max(0, Math.min(height, maxY));
    const boxW = xmax - xmin;
    const boxH = ymax - ymin;
    if (boxW >= 1 && boxH >= 1) {
      bbox = {
        xmin: Number(xmin.toFixed(2)),
        ymin: Number(ymin.toFixed(2)),
        xmax: Number(xmax.toFixed(2)),
        ymax: Number(ymax.toFixed(2)),
        cxNorm: Number(((xmin + boxW / 2) / width).toFixed(6)),
        cyNorm: Number(((ymin + boxH / 2) / height).toFixed(6)),
        wNorm: Number((boxW / width).toFixed(6)),
        hNorm: Number((boxH / height).toFixed(6)),
        areaRatio: Number(((boxW * boxH) / (width * height)).toFixed(5)),
      };
      // Keep the original pixel coordinates for enclosure, before AABB display rounding.
      const bounds = { ...bbox, xmin, ymin, xmax, ymax };
      const clipped = minX < 0 || minY < 0 || maxX > width || maxY > height;
      obb = clipped
        ? axisAlignedOBB(bounds, width, height)
        : computeMinimumAreaOBB(projectedPts, width, height, bounds);
    }
  }

  const keypoints: Keypoint2D[] = geom.keypoints3D.map(({ name, point }) => {
    const camPt = point.clone().applyMatrix4(modelView);
    const clipPt = point.clone().applyMatrix4(mvp);
    const u = (clipPt.x * 0.5 + 0.5) * width;
    const v = (0.5 - clipPt.y * 0.5) * height;
    const depthM = -camPt.z;
    const inFrame = depthM > 0 && u >= 0 && u <= width && v >= 0 && v <= height;
    return {
      name,
      u: Number(u.toFixed(2)),
      v: Number(v.toFixed(2)),
      uNorm: Number((u / width).toFixed(6)),
      vNorm: Number((v / height).toFixed(6)),
      depthM: Number(depthM.toFixed(3)),
      inFrame,
    };
  });

  const targetInverse = targetObject.matrixWorld.clone().invert();
  const camInBody = camera.position.clone().applyMatrix4(targetInverse).normalize();
  const viewDirectionBody: [number, number, number] = [
    Number(camInBody.x.toFixed(5)),
    Number(camInBody.y.toFixed(5)),
    Number(camInBody.z.toFixed(5)),
  ];

  // Exact OpenCV / SPEED+ pinhole camera-frame pose:
  // S = diag(1, -1, -1) = 180 deg rotation around +X (q = [1, 0, 0, 0]), mapping Three.js (+X, +Y, -Z) -> OpenCV (+X, +Y, +Z).
  // Guarantees K * (R(cameraQuaternionXYZW) * P_body + translationCamM) == [u, v] to sub-pixel precision!
  const qFlipX180 = new THREE.Quaternion(1, 0, 0, 0);
  const qCamWorld = new THREE.Quaternion();
  const qTargetWorld = new THREE.Quaternion();
  camera.getWorldQuaternion(qCamWorld);
  targetObject.getWorldQuaternion(qTargetWorld);

  // Phase 2 Left-Handed World & Camera Quaternions ({W, X, Y, Z}) + Phase 1 ONNX 6 Spherical Angles
  const satQuatWXYZ = computeLeftHandedSatQuat(qTargetWorld);
  const camQuatWXYZ = computeLeftHandedCamQuat(qCamWorld);
  const sixAngles = computeSixSphericalAngles(satQuatWXYZ, camQuatWXYZ);

  const qCv = qFlipX180.multiply(qCamWorld.clone().invert()).multiply(qTargetWorld).normalize();
  // Canonicalize sign (w >= 0) for consistent 6-DoF regression targets
  const sign = qCv.w < 0 ? -1 : 1;
  const cameraQuaternionXYZW: [number, number, number, number] = [
    Number((qCv.x * sign).toFixed(6)),
    Number((qCv.y * sign).toFixed(6)),
    Number((qCv.z * sign).toFixed(6)),
    Number((qCv.w * sign).toFixed(6)),
  ];

  const translationCamM: [number, number, number] = [
    Number(mv[12].toFixed(4)),
    Number((-mv[13]).toFixed(4)),
    Number((-mv[14]).toFixed(4)),
  ];

  return {
    bbox,
    obb,
    keypoints,
    viewDirectionBody,
    translationCamM,
    cameraQuaternionXYZW,
    satQuatWXYZ,
    camQuatWXYZ,
    sixAngles,
  };
}

/**
 * Computes the standard 3x3 pinhole camera intrinsics matrix K for a square/rectangular sensor.
 */
export function buildCameraIntrinsics(
  fovVerticalDeg: number,
  width: number,
  height: number,
): Pose6DoF['cameraIntrinsicsK'] {
  const fovRad = THREE.MathUtils.degToRad(fovVerticalDeg);
  const fy = height / (2 * Math.tan(fovRad / 2));
  const fx = fy;
  const cx = width / 2;
  const cy = height / 2;
  return [
    [Number(fx.toFixed(4)), 0, Number(cx.toFixed(4))],
    [0, Number(fy.toFixed(4)), Number(cy.toFixed(4))],
    [0, 0, 1],
  ];
}

/**
 * Computes calibrated optical FOV so a satellite of `radiusM` spans 40% of the sensor at 20 km.
 */
export function calibratedCaptureFovDeg(radiusM: number): number {
  const safeRadius = Math.max(0.1, radiusM);
  const halfAngle = Math.atan(safeRadius / (0.2 * 20000));
  return THREE.MathUtils.radToDeg(2 * halfAngle);
}

/**
 * Computes fixed physical pinhole FOV (in degrees) from focal length (mm) and square sensor width (mm).
 */
export function computePhysicalFovDeg(focalLengthMm: number, sensorSizeMm: number): number {
  const f = Math.max(1, focalLengthMm);
  const s = Math.max(0.5, sensorSizeMm);
  return THREE.MathUtils.radToDeg(2 * Math.atan(s / (2 * f)));
}

/**
 * Resolves effective FOV (deg) based on selected optics mode.
 */
export function resolveCameraFovDeg(
  opticsMode: OpticsMode,
  effectiveRadiusM: number,
  focalLengthMm: number,
  sensorSizeMm: number,
): number {
  return opticsMode === 'physical_fixed'
    ? computePhysicalFovDeg(focalLengthMm, sensorSizeMm)
    : calibratedCaptureFovDeg(effectiveRadiusM);
}

/**
 * Computes solar phase angle in [0, 180] deg:
 * 0 deg = sun behind camera (fully front-lit),
 * 90 deg = side-lit half-phase,
 * 180 deg = sun directly behind target (eclipse / crescent backlit).
 */
export function computeSolarPhaseAngleDeg(
  sunAzimuthDeg: number,
  sunElevationDeg: number,
): number {
  const az = THREE.MathUtils.degToRad(sunAzimuthDeg);
  const el = THREE.MathUtils.degToRad(sunElevationDeg);
  const sunDir = new THREE.Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    Math.cos(el) * Math.cos(az),
  ).normalize();
  // Camera sits along +Z looking toward origin; sunDir.z = cos(angle between +Z camera and sun vector)
  const cosPhase = Math.max(-1, Math.min(1, sunDir.z));
  return Number(THREE.MathUtils.radToDeg(Math.acos(cosPhase)).toFixed(1));
}
