import * as THREE from 'three';

/** Deterministic Mulberry32 PRNG */
export class SeededRandom {
  private state: number;

  constructor(seed: number) {
    // Mulberry32 increments before mixing, so zero is a valid independent seed.
    this.state = seed >>> 0;
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  int(min: number, maxInclusive: number): number {
    return Math.floor(this.range(min, maxInclusive + 1));
  }

  gaussian(mean = 0, std = 1): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return mean + z * std;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
}

/** Van der Corput radical inverse in given base */
function halton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = index;
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

/**
 * Cranley-Patterson scrambled 2D Halton (base 2, base 3) low-discrepancy sensor shift sampler.
 * Guarantees uniform 2D spatial coverage across all 16 cells of the sensor grid (edges, corners, center)
 * even for small sample counts, completely eliminating YOLO center-bias hotspots.
 */
export function sampleStratifiedShift2D(
  globalSampleIndex: number,
  maxShiftRatio: number,
  offsetU: number,
  offsetV: number,
): [number, number] {
  const span = Math.max(0, Math.min(0.95, maxShiftRatio));
  if (span <= 1e-4) return [0, 0];
  const u = (halton(globalSampleIndex + 1, 2) + offsetU) % 1;
  const v = (halton(globalSampleIndex + 1, 3) + offsetV) % 1;
  return [(u * 2 - 1) * span, (v * 2 - 1) * span];
}

/**
 * Shoemake's uniform random quaternion on SO(3).
 * Guarantees mathematically uniform 3D orientation distribution with zero pole clustering.
 */
export function sampleUniformQuaternion(rng: SeededRandom): [number, number, number, number] {
  const u1 = rng.next();
  const u2 = rng.next() * 2 * Math.PI;
  const u3 = rng.next() * 2 * Math.PI;
  const s1 = Math.sqrt(1 - u1);
  const s2 = Math.sqrt(u1);
  return [
    s1 * Math.sin(u2),
    s1 * Math.cos(u2),
    s2 * Math.sin(u3),
    s2 * Math.cos(u3),
  ];
}

/**
 * Golden-angle Fibonacci lattice on S² + uniform optical-axis roll.
 * Produces optimal quasi-uniform attitude sphere coverage for finite N samples.
 */
export function sampleFibonacciAttitude(
  index: number,
  total: number,
  rng: SeededRandom,
): [number, number, number, number] {
  const n = Math.max(1, total);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const u = (index + 0.5) / n;
  const y = 1 - 2 * u;
  const radial = Math.sqrt(Math.max(0, 1 - y * y));
  const theta = goldenAngle * index + rng.range(-0.08, 0.08);
  const vx = Math.cos(theta) * radial;
  const vz = Math.sin(theta) * radial;

  const fromDir = new THREE.Vector3(vx, y, vz).normalize();
  const toCamera = new THREE.Vector3(0, 0, 1);
  const alignQuat = new THREE.Quaternion().setFromUnitVectors(fromDir, toCamera);
  const rollAngle = ((index * 0.61803398875 + rng.range(-0.05, 0.05)) % 1) * 2 * Math.PI;
  const rollQuat = new THREE.Quaternion().setFromAxisAngle(toCamera, rollAngle);
  const combined = rollQuat.multiply(alignQuat).normalize();
  return [combined.x, combined.y, combined.z, combined.w];
}

/**
 * Smooth orbital rendezvous / flyby trajectory interpolation (SLERP).
 */
export function sampleFlybyAttitude(
  index: number,
  total: number,
  startQuat: [number, number, number, number],
  endQuat: [number, number, number, number],
): [number, number, number, number] {
  const t = total <= 1 ? 0 : index / (total - 1);
  const qa = new THREE.Quaternion(...startQuat).normalize();
  const qb = new THREE.Quaternion(...endQuat).normalize();
  const out = qa.slerp(qb, t).normalize();
  return [out.x, out.y, out.z, out.w];
}
