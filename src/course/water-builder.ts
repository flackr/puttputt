import { detAtan2, detCos, detHypot, detSin } from '../core/det-math.ts';
import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec2Tuple,
  Vec3Tuple,
} from '../core/types.ts';
import type { CurbSegment } from './modular-pieces.ts';
import {
  type HoleDefinition,
  type PolygonSurface,
  type SplineTrack,
} from './schema.ts';

export type LiquidVisualKind = 'water' | 'lava';

export interface CompiledWaterfall {
  topPos: Vec3Tuple;
  basePos: Vec3Tuple;
  width: number;
  dropHeight: number;
  /** Horizontal unit flow direction away from the cliff face */
  flowDir: [number, number];
  /** Liquid visual kind (defaults to `'water'`) */
  material?: LiquidVisualKind;
}

export interface CompiledWaterAudioSource {
  position: Vec3Tuple;
  /** Flow speed in m/s (> 0 for flowing rivers/waterfalls) */
  flowSpeed: number;
  isWaterfall: boolean;
  width: number;
  /** Liquid audio kind (defaults to `'water'`) */
  material?: LiquidVisualKind;
}

export interface RiverFlowPathPoint {
  pos: Vec3Tuple;
  right: [number, number];
  normal: Vec3Tuple;
  width: number;
  flowSpeed: number;
  isWaterfall: boolean;
  /** Cumulative arc length in meters along the downstream flow direction */
  s: number;
}

export interface CompiledRiverFlowPath {
  points: RiverFlowPathPoint[];
  totalLength: number;
  /** Liquid visual kind (defaults to `'water'`) */
  material?: LiquidVisualKind;
}

export interface CompiledLavaPond {
  /** World-space lava surface elevation Y */
  surfaceY: number;
  /** Triangulated world-space XZ surface triangles `[ax, az, bx, bz, cx, cz]` for exact interior sampling */
  trianglesXZ: Array<[number, number, number, number, number, number]>;
  /** Cumulative triangle areas in m^2 (same length as `trianglesXZ`) */
  cumulativeAreas: number[];
  /** Total lava surface area in m^2 */
  totalArea: number;
}

export interface CompiledWaterVisuals {
  /** Decorative waterfall white-water foam triangles (rendered non-collidable) */
  foamTriangles: PhysicsTriangle[];
  /** Flowing water surface triangles */
  flowingWaterTriangles: PhysicsTriangle[];
  waterfalls: CompiledWaterfall[];
  audioSources: CompiledWaterAudioSource[];
  /** Ordered downstream river polylines driving animated translucent flow streaks */
  flowPaths: CompiledRiverFlowPath[];
  /** Compiled lava ponds / lava pools that periodically spit glowing lava bits */
  lavaPonds: CompiledLavaPond[];
}

export type TierGroundSampler = (
  x: number,
  z: number,
  refY: number,
  minDeltaY?: number,
  maxDeltaY?: number
) => number | null;

const RIVER_BANK_WIDTH = 0.52;
const POND_BANK_WIDTH = RIVER_BANK_WIDTH;
const WATERFALL_GRADE_THRESHOLD = 0.48;

function detHash(x: number, y: number, z: number): number {
  const s = detSin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

function computeTriNormal(a: Vec3Tuple, b: Vec3Tuple, c: Vec3Tuple): Vec3Tuple {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const len = detHypot(nx, ny, nz);
  if (len < 1e-8) return [0, 1, 0];
  return [nx / len, ny / len, nz / len];
}

function pushTri(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  material: SurfaceMaterialId,
  opts?: {
    smoothSeam?: boolean;
    nonWalkable?: boolean;
    walkableBase?: boolean;
    offCourse?: boolean;
    waterFlow?: Vec3Tuple;
    uvs?: [Vec2Tuple, Vec2Tuple, Vec2Tuple];
  }
): void {
  const normal = computeTriNormal(a, b, c);
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const area2 = detHypot(
    aby * acz - abz * acy,
    abz * acx - abx * acz,
    abx * acy - aby * acx
  );
  if (area2 < 1e-7) return;
  out.push({
    a: [a[0], a[1], a[2]],
    b: [b[0], b[1], b[2]],
    c: [c[0], c[1], c[2]],
    normal,
    material,
    ...(opts?.smoothSeam ? { smoothSeam: true } : {}),
    ...(opts?.nonWalkable ? { nonWalkable: true } : {}),
    ...(opts?.walkableBase ? { walkableBase: true } : {}),
    ...(opts?.offCourse ? { offCourse: true } : {}),
    ...(opts?.waterFlow
      ? {
          waterFlow: [opts.waterFlow[0], opts.waterFlow[1], opts.waterFlow[2]],
        }
      : {}),
    ...(opts?.uvs
      ? {
          uvs: [
            [opts.uvs[0][0], opts.uvs[0][1]],
            [opts.uvs[1][0], opts.uvs[1][1]],
            [opts.uvs[2][0], opts.uvs[2][1]],
          ] as [Vec2Tuple, Vec2Tuple, Vec2Tuple],
        }
      : {}),
  });
}

function pushQuad(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  d: Vec3Tuple,
  material: SurfaceMaterialId,
  opts?: {
    smoothSeam?: boolean;
    nonWalkable?: boolean;
    walkableBase?: boolean;
    offCourse?: boolean;
    waterFlow?: Vec3Tuple;
    uvs?: [Vec2Tuple, Vec2Tuple, Vec2Tuple, Vec2Tuple];
  }
): void {
  if (opts?.uvs) {
    const { uvs, ...rest } = opts;
    const [ua, ub, uc, ud] = uvs;
    pushTri(out, a, b, c, material, { ...rest, uvs: [ua, ub, uc] });
    pushTri(out, a, c, d, material, { ...rest, uvs: [ua, uc, ud] });
  } else if (opts) {
    const { uvs: _unused, ...rest } = opts;
    void _unused;
    pushTri(out, a, b, c, material, rest);
    pushTri(out, a, c, d, material, rest);
  } else {
    pushTri(out, a, b, c, material);
    pushTri(out, a, c, d, material);
  }
}

/**
 * Generates a stylized low-poly faceted boulder (6-sided faceted prism with
 * tapered cap & deterministic crag variation, solid collision).
 * Bottom cap is tagged `walkableBase: true` and sides/top `nonWalkable: true`
 * so standing height in VR never bounces over border rocks.
 */
export function appendStylizedBoulder(
  out: PhysicsTriangle[],
  centerX: number,
  baseY: number,
  centerZ: number,
  radiusX: number,
  height: number,
  radiusZ: number,
  yawRad: number,
  material: SurfaceMaterialId = 'stone'
): void {
  // Lean 5-sided stylized low-poly faceted boulder (20 tris: 5 base-shoulder quads,
  // 5 apex cap tris, 5 walkableBase tris) — crisp flat-shaded rock silhouette with
  // ~45% fewer triangles for VR 90 fps & fast physics/collision indexing!
  const sides = 5;
  const cosY = detCos(yawRad);
  const sinY = detSin(yawRad);
  const baseRing: Vec3Tuple[] = [];
  const shoulderRing: Vec3Tuple[] = [];

  for (let i = 0; i < sides; i++) {
    const ang = (i / sides) * Math.PI * 2;
    const hVar = 0.85 + 0.28 * detHash(centerX + i * 1.7, baseY, centerZ - i * 1.3);
    const lx = detCos(ang) * radiusX * hVar;
    const lz = detSin(ang) * radiusZ * hVar;
    const wx = lx * cosY - lz * sinY;
    const wz = lx * sinY + lz * cosY;

    const shoulderScale = 0.96;
    const shoulderY =
      height * (0.64 + 0.2 * detHash(centerZ + i * 2.1, baseY, centerX + i));

    baseRing.push([centerX + wx * 0.94, baseY - 0.015, centerZ + wz * 0.94]);
    shoulderRing.push([
      centerX + wx * shoulderScale,
      baseY + shoulderY,
      centerZ + wz * shoulderScale,
    ]);
  }

  const apex: Vec3Tuple = [
    centerX,
    baseY + height * (1.02 + 0.1 * detHash(centerX, baseY, centerZ)),
    centerZ,
  ];
  const baseCenter: Vec3Tuple = [centerX, baseY, centerZ];

  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    pushQuad(
      out,
      baseRing[i],
      shoulderRing[i],
      shoulderRing[next],
      baseRing[next],
      material,
      { nonWalkable: true }
    );
    pushTri(out, shoulderRing[i], apex, shoulderRing[next], material, {
      nonWalkable: true,
    });
    pushTri(out, baseCenter, baseRing[i], baseRing[next], material, {
      walkableBase: true,
    });
  }
}

/**
 * Builds continuous, gap-free stylized rock-wall borders along curb segments
 * tagged with `borderStyle: 'rock_wall'`. Chains contiguous spline/polygon curb
 * segments with continuous arc-length spacing so finely sampled river banks
 * never over-pack redundant overlapping boulders!
 */
export function buildRockWallSegments(
  outTriangles: PhysicsTriangle[],
  segments: readonly CurbSegment[]
): void {
  // Group contiguous segments into chains so arc-length stepping flows smoothly
  // across 0.2 m river sub-segments without forcing duplicate rocks per sub-segment!
  let i = 0;
  while (i < segments.length) {
    const first = segments[i];
    if (first.virtualOpen || first.height <= 0.001) {
      i++;
      continue;
    }

    const chain: CurbSegment[] = [first];
    i++;
    while (i < segments.length) {
      const prev = chain[chain.length - 1];
      const curr = segments[i];
      if (curr.virtualOpen || curr.height <= 0.001) break;
      const sameMeta =
        curr.ownerId === prev.ownerId &&
        curr.material === prev.material &&
        Math.abs(curr.height - prev.height) < 0.015;
      const gap = detHypot(
        curr.p0[0] - prev.p1[0],
        curr.p0[1] - prev.p1[1],
        curr.p0[2] - prev.p1[2]
      );
      if (sameMeta && gap < 0.06) {
        chain.push(curr);
        i++;
      } else {
        break;
      }
    }

    const h = Math.max(0.06, first.height);
    const rockRadAlong = Math.max(0.075, h * 0.74);
    const rockRadAcross = Math.max(0.068, h * 0.64);
    const step = Math.max(0.11, rockRadAlong * 1.48);
    const mat: SurfaceMaterialId =
      first.material === 'wood_bumper' ? 'stone' : first.material;

    let totalLen = 0;
    const segLens: number[] = new Array(chain.length);
    for (let k = 0; k < chain.length; k++) {
      const seg = chain[k];
      const l = detHypot(seg.p1[0] - seg.p0[0], seg.p1[2] - seg.p0[2]);
      segLens[k] = l;
      totalLen += l;
    }
    if (totalLen < 1e-4) continue;

    const count = Math.max(1, Math.round(totalLen / step));
    const exactStep = totalLen / count;
    let segIdx = 0;
    let segStartDist = 0;

    for (let b = 0; b < count; b++) {
      const targetDist = (b + 0.5) * exactStep;
      while (
        segIdx < chain.length - 1 &&
        segStartDist + segLens[segIdx] < targetDist
      ) {
        segStartDist += segLens[segIdx];
        segIdx++;
      }
      const seg = chain[segIdx];
      const sLen = segLens[segIdx];
      const u = sLen > 1e-5 ? Math.max(0, Math.min(1, (targetDist - segStartDist) / sLen)) : 0.5;
      const dx = seg.p1[0] - seg.p0[0];
      const dy = seg.p1[1] - seg.p0[1];
      const dz = seg.p1[2] - seg.p0[2];
      const px = seg.p0[0] + dx * u;
      const py = seg.p0[1] + dy * u;
      const pz = seg.p0[2] + dz * u;

      const hashA = detHash(px * 3.1, py, pz * 3.1);
      const hashB = detHash(pz * 5.7, px * 2.3, py);
      const scaleH = 0.86 + hashA * 0.28;
      const scaleR = 0.92 + hashB * 0.2;
      const outShift = rockRadAcross * 0.56;
      const cx = px + seg.out[0] * outShift;
      const cz = pz + seg.out[1] * outShift;
      const baseYaw = detAtan2(dx, dz);
      const yaw = baseYaw + (hashA - 0.5) * 0.95;

      appendStylizedBoulder(
        outTriangles,
        cx,
        py,
        cz,
        rockRadAcross * scaleR,
        h * scaleH,
        rockRadAlong * scaleR * 1.12,
        yaw,
        mat
      );
    }
  }
}

/**
 * Returns true if a polygon represents a recessed Pond (open water, lava pond, or frozen ice pond).
 */
export function isPondPolygon(poly: PolygonSurface): boolean {
  if (poly.surface === 'water' || poly.surface === 'lava') return true;
  if (poly.surface === 'ice' && (poly.recessionDepth ?? 0) > 0.01) return true;
  return false;
}

export interface RiverSampleFrame {
  pos: Vec3Tuple;
  tangent: Vec3Tuple;
  right: [number, number];
  width: number;
}

/**
 * Deterministic Catmull-Rom XZ + Fritsch-Carlson monotone Hermite Y centerline
 * sampling for river splines (smooth curves with zero elevation overshoot!).
 */
export function sampleRiverSplineFrames(
  spline: SplineTrack
): RiverSampleFrame[] {
  const pts = spline.points;
  const n = pts.length;
  if (n < 2) return [];

  const closed = Boolean(spline.closed);
  const segCount = closed ? n : n - 1;
  const samplesPerSeg = Math.max(4, Math.min(20, spline.samplesPerSegment ?? 10));
  const rawPos: Vec3Tuple[] = [];
  const rawW: number[] = [];

  const getPt = (idx: number) => {
    if (closed) return pts[((idx % n) + n) % n];
    return pts[Math.max(0, Math.min(n - 1, idx))];
  };

  const ySlopes = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const yCur = pts[i].position[1];
    const hasPrev = closed || i > 0;
    const hasNext = closed || i < n - 1;
    const dPrev = hasPrev ? yCur - getPt(i - 1).position[1] : 0;
    const dNext = hasNext ? getPt(i + 1).position[1] - yCur : 0;
    if (!hasPrev) {
      ySlopes[i] = dNext;
    } else if (!hasNext) {
      ySlopes[i] = dPrev;
    } else if (dPrev * dNext <= 0) {
      ySlopes[i] = 0;
    } else {
      ySlopes[i] = (2 * dPrev * dNext) / (dPrev + dNext);
    }
  }

  for (let s = 0; s < segCount; s++) {
    const p0 = getPt(s - 1);
    const p1 = getPt(s);
    const p2 = getPt(s + 1);
    const p3 = getPt(s + 2);
    const y1 = p1.position[1];
    const y2 = p2.position[1];
    const dySeg = y2 - y1;
    let m1 = ySlopes[s % n];
    let m2 = ySlopes[(s + 1) % n];
    if (Math.abs(dySeg) < 1e-7) {
      m1 = 0;
      m2 = 0;
    } else {
      const a = m1 / dySeg;
      const b = m2 / dySeg;
      const normSq = a * a + b * b;
      if (normSq > 9) {
        const tau = 3 / Math.sqrt(normSq);
        m1 = tau * a * dySeg;
        m2 = tau * b * dySeg;
      }
    }

    const steps = s === segCount - 1 && !closed ? samplesPerSeg : samplesPerSeg - 1;
    for (let k = 0; k <= steps; k++) {
      if (s > 0 && k === 0) continue;
      const t = k / samplesPerSeg;
      const t2 = t * t;
      const t3 = t2 * t;
      const interp = (a: number, b: number, c: number, d: number): number =>
        0.5 *
        (2 * b +
          (-a + c) * t +
          (2 * a - 5 * b + 4 * c - d) * t2 +
          (-a + 3 * b - 3 * c + d) * t3);
      const yHermite =
        (2 * t3 - 3 * t2 + 1) * y1 +
        (t3 - 2 * t2 + t) * m1 +
        (-2 * t3 + 3 * t2) * y2 +
        (t3 - t2) * m2;
      rawPos.push([
        interp(p0.position[0], p1.position[0], p2.position[0], p3.position[0]),
        yHermite,
        interp(p0.position[2], p1.position[2], p2.position[2], p3.position[2]),
      ]);
      const w = Math.max(0.35, p1.width + (p2.width - p1.width) * t);
      rawW.push(w);
    }
  }

  const m = rawPos.length;
  if (m < 2) return [];
  const frames: RiverSampleFrame[] = [];
  for (let i = 0; i < m; i++) {
    const prev = rawPos[Math.max(0, i - 1)];
    const next = rawPos[Math.min(m - 1, i + 1)];
    const tx = next[0] - prev[0];
    const ty = next[1] - prev[1];
    const tz = next[2] - prev[2];
    const tLen = detHypot(tx, ty, tz) || 1;
    const hLen = detHypot(tx, tz) || 1;
    frames.push({
      pos: rawPos[i],
      tangent: [tx / tLen, ty / tLen, tz / tLen],
      right: [-tz / hLen, tx / hLen],
      width: rawW[i],
    });
  }
  return frames;
}

interface RiverSegmentFlow {
  /** +1 if water flows f[i] -> f[i+1], -1 if f[i+1] -> f[i], 0 if still canal */
  flowSign: -1 | 0 | 1;
  flowSpeed: number;
  grade: number;
  isWaterfall: boolean;
}

/**
 * Computes consistent downstream flow speeds & directions along a river spline:
 * - Truly flat canals (maxY - minY < 0.03 m) remain still (flowSpeed = 0).
 * - Any river with higher & lower sections propagates flow continuously across
 *   flat plateaus/outlets toward the lower end, accelerating down steep slopes
 *   and waterfalls!
 */
function computeRiverFlowProfile(
  frames: readonly RiverSampleFrame[],
  isIce: boolean,
  flowMult: number,
  isLava = false
): RiverSegmentFlow[] {
  const segCount = Math.max(0, frames.length - 1);
  const out: RiverSegmentFlow[] = [];
  if (segCount === 0) return out;

  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < frames.length; i++) {
    const y = frames[i].pos[1];
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const totalRelief = maxY - minY;
  const isFlowingRiver = !isIce && flowMult > 0.01 && totalRelief >= 0.03;

  if (!isFlowingRiver) {
    for (let i = 0; i < segCount; i++) {
      out.push({ flowSign: 0, flowSpeed: 0, grade: 0, isWaterfall: false });
    }
    return out;
  }

  // Macro downstream sign: if endpoints differ clearly, follow high-end -> low-end;
  // otherwise determine per-segment from highest/lowest reach on each side.
  const endDiff = frames[0].pos[1] - frames[frames.length - 1].pos[1];
  const hasGlobalSign = Math.abs(endDiff) >= 0.04;
  const globalSign: -1 | 1 = endDiff >= 0 ? 1 : -1;

  // Base steady current speed driven by overall elevation head of the river
  // (molten lava flows ~3x more viscously than water, with a much lower steep-drop terminal speed)
  const viscosity = isLava ? 0.34 : 1.0;
  const maxFlowSpeed = isLava ? 1.55 : 5.2;
  const baseRiverSpeed =
    Math.min(1.65, Math.max(0.85, 0.72 + Math.sqrt(totalRelief) * 0.55)) *
    flowMult *
    viscosity;

  const rawSpeeds = new Float64Array(segCount);

  for (let i = 0; i < segCount; i++) {
    const f0 = frames[i];
    const f1 = frames[i + 1];
    const dx = f1.pos[0] - f0.pos[0];
    const dy = f1.pos[1] - f0.pos[1];
    const dz = f1.pos[2] - f0.pos[2];
    const segRun = detHypot(dx, dz);
    const grade = Math.abs(dy) / Math.max(0.05, segRun);
    const isWaterfall = grade > WATERFALL_GRADE_THRESHOLD;

    let flowSign: -1 | 1 = globalSign;
    if (!hasGlobalSign) {
      let maxBefore = -Infinity;
      let minBefore = Infinity;
      for (let k = 0; k <= i; k++) {
        if (frames[k].pos[1] > maxBefore) maxBefore = frames[k].pos[1];
        if (frames[k].pos[1] < minBefore) minBefore = frames[k].pos[1];
      }
      let maxAfter = -Infinity;
      let minAfter = Infinity;
      for (let k = i + 1; k < frames.length; k++) {
        if (frames[k].pos[1] > maxAfter) maxAfter = frames[k].pos[1];
        if (frames[k].pos[1] < minAfter) minAfter = frames[k].pos[1];
      }
      // Prefer flowing away from the higher side toward the lower side
      const forwardDrop = maxBefore - minAfter;
      const backwardDrop = maxAfter - minBefore;
      flowSign = forwardDrop >= backwardDrop ? 1 : -1;
    }

    const slopeBoost = grade * 2.8 * flowMult * viscosity;
    rawSpeeds[i] = Math.min(
      maxFlowSpeed,
      Math.max(baseRiverSpeed, baseRiverSpeed + slopeBoost)
    );
    out.push({ flowSign, flowSpeed: rawSpeeds[i], grade, isWaterfall });
  }

  // Gentle 3-tap smoothing on flow speeds so current accelerates smoothly into waterfalls
  for (let i = 0; i < segCount; i++) {
    const prev = rawSpeeds[Math.max(0, i - 1)];
    const curr = rawSpeeds[i];
    const next = rawSpeeds[Math.min(segCount - 1, i + 1)];
    out[i].flowSpeed = prev * 0.2 + curr * 0.6 + next * 0.2;
  }

  return out;
}

function pointInPolyXZ(
  px: number,
  pz: number,
  polyXZ: ReadonlyArray<{ x: number; z: number }>
): boolean {
  let inside = false;
  for (let i = 0, j = polyXZ.length - 1; i < polyXZ.length; j = i++) {
    const xi = polyXZ[i].x;
    const zi = polyXZ[i].z;
    const xj = polyXZ[j].x;
    const zj = polyXZ[j].z;
    const intersect =
      zi > pz !== zj > pz &&
      px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToSegmentXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): { dist: number; t: number; rawT: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-10) {
    return { dist: detHypot(px - ax, pz - az), t: 0, rawT: 0 };
  }
  const rawT = ((px - ax) * dx + (pz - az) * dz) / lenSq;
  const t = Math.max(0, Math.min(1, rawT));
  const cx = ax + dx * t;
  const cz = az + dz * t;
  return { dist: detHypot(px - cx, pz - cz), t, rawT };
}

function signedAreaXZ(pts: ReadonlyArray<{ x: number; z: number }>): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area * 0.5;
}

function distToPolygonEdgeXZ(
  px: number,
  pz: number,
  polyXZ: ReadonlyArray<{ x: number; z: number }>
): number {
  let best = Infinity;
  for (let i = 0; i < polyXZ.length; i++) {
    const a = polyXZ[i];
    const b = polyXZ[(i + 1) % polyXZ.length];
    const { dist } = distToSegmentXZ(px, pz, a.x, a.z, b.x, b.z);
    if (dist < best) best = dist;
  }
  return best;
}

interface CutHalfPlane2D {
  px: number;
  pz: number;
  nx: number;
  nz: number;
}

interface ConvexCutCell2D {
  planes: CutHalfPlane2D[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  minY: number;
  maxY: number;
}

function buildConvexTriCutCell2D(
  p0: [number, number],
  p1: [number, number],
  p2: [number, number],
  minY: number,
  maxY: number
): ConvexCutCell2D | null {
  const area2 =
    (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0]);
  if (Math.abs(area2) < 1e-6) return null;
  const cx = (p0[0] + p1[0] + p2[0]) / 3;
  const cz = (p0[1] + p1[1] + p2[1]) / 3;
  const verts = [p0, p1, p2];
  const planes: CutHalfPlane2D[] = [];
  for (let i = 0; i < 3; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % 3];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = detHypot(dx, dz);
    if (len < 1e-6) return null;
    let nx = -dz / len;
    let nz = dx / len;
    // Outward normal: centroid must satisfy (cx - ax)*nx + (cz - az)*nz < 0
    if ((cx - a[0]) * nx + (cz - a[1]) * nz > 0) {
      nx = -nx;
      nz = -nz;
    }
    planes.push({ px: a[0], pz: a[1], nx, nz });
  }
  return {
    planes,
    minX: Math.min(p0[0], p1[0], p2[0]),
    maxX: Math.max(p0[0], p1[0], p2[0]),
    minZ: Math.min(p0[1], p1[1], p2[1]),
    maxZ: Math.max(p0[1], p1[1], p2[1]),
    minY,
    maxY,
  };
}

interface PondRingLayout {
  outerRing: Array<{ x: number; z: number }>;
  edgeOuts: Array<[number, number]>;
  miterDirs: Array<[number, number]>;
  areaSign: 1 | -1;
}

/**
 * Computes the shared mitered outer bank ring for a pond polygon so BOTH
 * exact terrain subtraction (`carveTerrainForWaterAndSunkenShapes`) and
 * watertight bank stitching (`buildPondGeometry`) use the exact same
 * outer boundary coordinates to 0.000 mm!
 */
function computePondRingLayout(
  pts: ReadonlyArray<{ x: number; z: number }>,
  bankWidth: number
): PondRingLayout {
  const n = pts.length;
  const areaSign: 1 | -1 = signedAreaXZ(pts) >= 0 ? 1 : -1;
  const edgeOuts: Array<[number, number]> = new Array(n);
  const edgeLens: number[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const len = detHypot(ex, ez);
    edgeLens[i] = len;
    const safeLen = len > 1e-6 ? len : 1;
    edgeOuts[i] = [(areaSign * ez) / safeLen, (-areaSign * ex) / safeLen];
  }

  const outerRing: Array<{ x: number; z: number }> = new Array(n);
  const miterDirs: Array<[number, number]> = new Array(n);

  for (let i = 0; i < n; i++) {
    const prevIdx = (i - 1 + n) % n;
    const nPrev = edgeOuts[prevIdx];
    const nNext = edgeOuts[i];
    const mx = nPrev[0] + nNext[0];
    const mz = nPrev[1] + nNext[1];
    const mLen = detHypot(mx, mz);
    let ux: number;
    let uz: number;
    let scale: number;
    if (mLen < 1e-5) {
      ux = nNext[0];
      uz = nNext[1];
      scale = 1;
    } else {
      ux = mx / mLen;
      uz = mz / mLen;
      const cosHalf = ux * nNext[0] + uz * nNext[1];
      scale = Math.min(1.65, 1 / Math.max(0.6, cosHalf));
    }

    // Clamp reflex (concave) corners so narrow inward pockets never self-intersect
    const cross = nPrev[0] * nNext[1] - nPrev[1] * nNext[0];
    const isReflex = cross * areaSign < -1e-4;
    const effW = isReflex
      ? Math.min(bankWidth, 0.45 * Math.min(edgeLens[prevIdx], edgeLens[i]))
      : bankWidth;

    const offset = effW * scale;
    miterDirs[i] = [ux, uz];
    outerRing[i] = {
      x: pts[i].x + ux * offset,
      z: pts[i].z + uz * offset,
    };
  }

  return { outerRing, edgeOuts, miterDirs, areaSign };
}

/** Deterministic 2D ear-clipping triangulator for concave pond outer rings. */
function triangulateRingXZ(
  pts: ReadonlyArray<{ x: number; z: number }>
): Array<[number, number, number]> {
  const n = pts.length;
  if (n < 3) return [];
  if (n === 3) return [[0, 1, 2]];

  const ccw = signedAreaXZ(pts) >= 0;
  const indices: number[] = [];
  for (let i = 0; i < n; i++) indices.push(i);

  const cross2 = (
    a: { x: number; z: number },
    b: { x: number; z: number },
    c: { x: number; z: number }
  ): number => (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);

  const pointInTri = (
    p: { x: number; z: number },
    a: { x: number; z: number },
    b: { x: number; z: number },
    c: { x: number; z: number }
  ): boolean => {
    const c1 = cross2(a, b, p);
    const c2 = cross2(b, c, p);
    const c3 = cross2(c, a, p);
    return ccw
      ? c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6
      : c1 <= 1e-6 && c2 <= 1e-6 && c3 <= 1e-6;
  };

  const out: Array<[number, number, number]> = [];
  let guard = n * n + 10;
  while (indices.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < indices.length; i++) {
      const iPrev = indices[(i - 1 + indices.length) % indices.length];
      const iCurr = indices[i];
      const iNext = indices[(i + 1) % indices.length];
      const a = pts[iPrev];
      const b = pts[iCurr];
      const c = pts[iNext];
      const turn = cross2(a, b, c);
      if (ccw ? turn <= 1e-7 : turn >= -1e-7) continue;

      let containsOther = false;
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        if (pointInTri(pts[idx], a, b, c)) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      out.push([iPrev, iCurr, iNext]);
      indices.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (indices.length === 3) {
    out.push([indices[0], indices[1], indices[2]]);
  }
  return out;
}

/**
 * Emits exact convex cut cell(s) for an arbitrary 2D polygon ring:
 * - Fast path (convex rings, e.g. octagons/ovals/rectangles): ONE single N-plane
 *   `ConvexCutCell2D` — minimal splits and ultra-fast carving!
 * - General path (concave rings): ear-clipped triangles via `triangulateRingXZ`.
 */
function pushConvexPolygonCutCells2D(
  out: ConvexCutCell2D[],
  ringXZ: ReadonlyArray<{ x: number; z: number }>,
  minY: number,
  maxY: number
): void {
  const n = ringXZ.length;
  if (n < 3) return;

  let cx = 0;
  let cz = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const p = ringXZ[i];
    cx += p.x;
    cz += p.z;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  cx /= n;
  cz /= n;

  const planes: CutHalfPlane2D[] = [];
  for (let i = 0; i < n; i++) {
    const a = ringXZ[i];
    const b = ringXZ[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = detHypot(dx, dz);
    if (len < 1e-6) continue;
    let nx = -dz / len;
    let nz = dx / len;
    if ((cx - a.x) * nx + (cz - a.z) * nz > 0) {
      nx = -nx;
      nz = -nz;
    }
    planes.push({ px: a.x, pz: a.z, nx, nz });
  }

  let isConvex = planes.length >= 3;
  if (isConvex) {
    for (let pIdx = 0; pIdx < planes.length && isConvex; pIdx++) {
      const pl = planes[pIdx];
      for (let vIdx = 0; vIdx < n; vIdx++) {
        const v = ringXZ[vIdx];
        if ((v.x - pl.px) * pl.nx + (v.z - pl.pz) * pl.nz > 1e-4) {
          isConvex = false;
          break;
        }
      }
    }
  }

  if (isConvex) {
    out.push({ planes, minX, maxX, minZ, maxZ, minY, maxY });
    return;
  }

  const tris = triangulateRingXZ(ringXZ);
  for (let i = 0; i < tris.length; i++) {
    const [ia, ib, ic] = tris[i];
    const a = ringXZ[ia];
    const b = ringXZ[ib];
    const c = ringXZ[ic];
    const cell = buildConvexTriCutCell2D(
      [a.x, a.z],
      [b.x, b.z],
      [c.x, c.z],
      minY,
      maxY
    );
    if (cell) out.push(cell);
  }
}

/**
 * Emits a single 4-plane convex quad cut cell with the two LONG SIDE-BANK PLANES
 * (`l0 -> l1` and `r1 -> r0`) ordered FIRST so big island triangles split cleanly
 * along the river banks rather than being shredded into cross-section strips!
 * Falls back to 2 triangles only if the quad is non-convex on an extreme hairpin kink.
 */
function pushConvexQuadCutCell2D(
  out: ConvexCutCell2D[],
  l0: [number, number],
  r0: [number, number],
  r1: [number, number],
  l1: [number, number],
  minY: number,
  maxY: number
): void {
  const verts: Array<[number, number]> = [l0, r0, r1, l1];
  let sign = 0;
  let convex = true;
  for (let i = 0; i < 4; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % 4];
    const c = verts[(i + 2) % 4];
    const cross =
      (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cross) < 1e-6) {
      convex = false;
      break;
    }
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) {
      convex = false;
      break;
    }
  }

  if (!convex) {
    const c1 = buildConvexTriCutCell2D(l0, r0, r1, minY, maxY);
    const c2 = buildConvexTriCutCell2D(l0, r1, l1, minY, maxY);
    if (c1) out.push(c1);
    if (c2) out.push(c2);
    return;
  }

  const cx = (l0[0] + r0[0] + r1[0] + l1[0]) * 0.25;
  const cz = (l0[1] + r0[1] + r1[1] + l1[1]) * 0.25;
  // Side banks FIRST (l1->l0 and r0->r1), then cross-section caps (l0->r0 and r1->l1)!
  const edgePairs: Array<[[number, number], [number, number]]> = [
    [l1, l0],
    [r0, r1],
    [l0, r0],
    [r1, l1],
  ];
  const planes: CutHalfPlane2D[] = [];
  for (let i = 0; i < 4; i++) {
    const a = edgePairs[i][0];
    const b = edgePairs[i][1];
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len = detHypot(dx, dz);
    if (len < 1e-6) return;
    let nx = -dz / len;
    let nz = dx / len;
    if ((cx - a[0]) * nx + (cz - a[1]) * nz > 0) {
      nx = -nx;
      nz = -nz;
    }
    planes.push({ px: a[0], pz: a[1], nx, nz });
  }

  out.push({
    planes,
    minX: Math.min(l0[0], r0[0], r1[0], l1[0]),
    maxX: Math.max(l0[0], r0[0], r1[0], l1[0]),
    minZ: Math.min(l0[1], r0[1], r1[1], l1[1]),
    maxZ: Math.max(l0[1], r0[1], r1[1], l1[1]),
    minY,
    maxY,
  });
}

function splitVertsByHalfPlaneXZ(
  poly: Vec3Tuple[],
  pl: CutHalfPlane2D
): { outside: Vec3Tuple[]; inside: Vec3Tuple[] } {
  const outside: Vec3Tuple[] = [];
  const inside: Vec3Tuple[] = [];
  const n = poly.length;
  if (n < 3) return { outside, inside };
  let prev = poly[n - 1];
  let dPrev = (prev[0] - pl.px) * pl.nx + (prev[2] - pl.pz) * pl.nz;
  let prevOut = dPrev >= -1e-6;
  for (let i = 0; i < n; i++) {
    const curr = poly[i];
    const dCurr = (curr[0] - pl.px) * pl.nx + (curr[2] - pl.pz) * pl.nz;
    const currOut = dCurr >= -1e-6;
    if (prevOut !== currOut) {
      const denom = dPrev - dCurr;
      const t = Math.abs(denom) > 1e-12 ? dPrev / denom : 0.5;
      const inter: Vec3Tuple = [
        prev[0] + (curr[0] - prev[0]) * t,
        prev[1] + (curr[1] - prev[1]) * t,
        prev[2] + (curr[2] - prev[2]) * t,
      ];
      outside.push(inter);
      inside.push(inter);
    }
    if (currOut) outside.push(curr);
    else inside.push(curr);
    prev = curr;
    dPrev = dCurr;
    prevOut = currOut;
  }
  return { outside, inside };
}

function splitVertsByYPlane(
  poly: Vec3Tuple[],
  planeY: number
): { above: Vec3Tuple[]; below: Vec3Tuple[] } {
  const above: Vec3Tuple[] = [];
  const below: Vec3Tuple[] = [];
  const n = poly.length;
  if (n < 3) return { above, below };
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = a[1] - planeY;
    const db = b[1] - planeY;
    const aAbove = da >= -1e-6;
    const bAbove = db >= -1e-6;
    if (aAbove) above.push(a);
    else below.push(a);
    if (aAbove !== bAbove) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
      const inter: Vec3Tuple = [
        a[0] + (b[0] - a[0]) * t,
        planeY,
        a[2] + (b[2] - a[2]) * t,
      ];
      above.push(inter);
      below.push(inter);
    }
  }
  return { above, below };
}

function appendConvexPolyAsTris(
  out: PhysicsTriangle[],
  template: PhysicsTriangle,
  poly: Vec3Tuple[]
): void {
  if (poly.length < 3) return;
  const v0 = poly[0];
  for (let j = 1; j < poly.length - 1; j++) {
    const v1 = poly[j];
    const v2 = poly[j + 1];
    const abx = v1[0] - v0[0];
    const aby = v1[1] - v0[1];
    const abz = v1[2] - v0[2];
    const acx = v2[0] - v0[0];
    const acy = v2[1] - v0[1];
    const acz = v2[2] - v0[2];
    const area2 = detHypot(
      aby * acz - abz * acy,
      abz * acx - abx * acz,
      abx * acy - aby * acx
    );
    if (area2 > 1e-6) {
      out.push({
        ...template,
        a: v0,
        b: v1,
        c: v2,
        normal: computeTriNormal(v0, v1, v2),
      });
    }
  }
}

/**
 * Exact 3D prism subtraction (2D convex XZ polygon × [minY, maxY]) from a triangle list,
 * accelerated by a 2D spatial hash over cut cells and triangle-outer processing so
 * untouched triangles skip in O(1) and cut triangles only touch their overlapping cells!
 */
function subtractCutCellsFromTriangles(
  triangles: readonly PhysicsTriangle[],
  cells: readonly ConvexCutCell2D[]
): PhysicsTriangle[] {
  if (cells.length === 0 || triangles.length === 0) return [...triangles];

  // Build global AABB + 2D spatial hash over cut cells (cell size = 2.0 m)
  const GRID_SIZE = 2.0;
  let allMinX = Infinity;
  let allMaxX = -Infinity;
  let allMinZ = Infinity;
  let allMaxZ = -Infinity;
  let allMinY = Infinity;
  let allMaxY = -Infinity;
  const grid = new Map<string, number[]>();

  for (let cIdx = 0; cIdx < cells.length; cIdx++) {
    const cell = cells[cIdx];
    if (cell.minX < allMinX) allMinX = cell.minX;
    if (cell.maxX > allMaxX) allMaxX = cell.maxX;
    if (cell.minZ < allMinZ) allMinZ = cell.minZ;
    if (cell.maxZ > allMaxZ) allMaxZ = cell.maxZ;
    if (cell.minY < allMinY) allMinY = cell.minY;
    if (cell.maxY > allMaxY) allMaxY = cell.maxY;

    const gx0 = Math.floor(cell.minX / GRID_SIZE);
    const gx1 = Math.floor(cell.maxX / GRID_SIZE);
    const gz0 = Math.floor(cell.minZ / GRID_SIZE);
    const gz1 = Math.floor(cell.maxZ / GRID_SIZE);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = `${gx},${gz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(cIdx);
      }
    }
  }

  const result: PhysicsTriangle[] = [];
  const seenStamp = new Int32Array(cells.length);
  let stamp = 0;
  const candidateCellIds: number[] = [];

  for (let tIdx = 0; tIdx < triangles.length; tIdx++) {
    const rootTri = triangles[tIdx];
    const rMinX = Math.min(rootTri.a[0], rootTri.b[0], rootTri.c[0]);
    const rMaxX = Math.max(rootTri.a[0], rootTri.b[0], rootTri.c[0]);
    const rMinZ = Math.min(rootTri.a[2], rootTri.b[2], rootTri.c[2]);
    const rMaxZ = Math.max(rootTri.a[2], rootTri.b[2], rootTri.c[2]);
    const rMinY = Math.min(rootTri.a[1], rootTri.b[1], rootTri.c[1]);
    const rMaxY = Math.max(rootTri.a[1], rootTri.b[1], rootTri.c[1]);

    if (
      rMaxX < allMinX - 1e-4 ||
      rMinX > allMaxX + 1e-4 ||
      rMaxZ < allMinZ - 1e-4 ||
      rMinZ > allMaxZ + 1e-4 ||
      rMaxY < allMinY + 1e-5 ||
      rMinY > allMaxY - 1e-5
    ) {
      result.push(rootTri);
      continue;
    }

    // Gather ONLY the cut cells whose 3D AABB overlaps this root triangle!
    stamp++;
    candidateCellIds.length = 0;
    const gx0 = Math.floor(rMinX / GRID_SIZE);
    const gx1 = Math.floor(rMaxX / GRID_SIZE);
    const gz0 = Math.floor(rMinZ / GRID_SIZE);
    const gz1 = Math.floor(rMaxZ / GRID_SIZE);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const bucket = grid.get(`${gx},${gz}`);
        if (!bucket) continue;
        for (let b = 0; b < bucket.length; b++) {
          const cid = bucket[b];
          if (seenStamp[cid] === stamp) continue;
          seenStamp[cid] = stamp;
          const cell = cells[cid];
          if (
            rMaxX < cell.minX - 1e-4 ||
            rMinX > cell.maxX + 1e-4 ||
            rMaxZ < cell.minZ - 1e-4 ||
            rMinZ > cell.maxZ + 1e-4 ||
            rMaxY < cell.minY + 1e-5 ||
            rMinY > cell.maxY - 1e-5
          ) {
            continue;
          }
          candidateCellIds.push(cid);
        }
      }
    }

    if (candidateCellIds.length === 0) {
      result.push(rootTri);
      continue;
    }
    // Keep deterministic cell order
    candidateCellIds.sort((a, b) => a - b);

    let pieces: PhysicsTriangle[] = [rootTri];
    for (let k = 0; k < candidateCellIds.length && pieces.length > 0; k++) {
      const cell = cells[candidateCellIds[k]];
      const nextPieces: PhysicsTriangle[] = [];
      for (let p = 0; p < pieces.length; p++) {
        const tri = pieces[p];
        const tMinX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
        const tMaxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
        const tMinZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
        const tMaxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
        if (
          tMaxX < cell.minX - 1e-4 ||
          tMinX > cell.maxX + 1e-4 ||
          tMaxZ < cell.minZ - 1e-4 ||
          tMinZ > cell.maxZ + 1e-4
        ) {
          nextPieces.push(tri);
          continue;
        }
        const tMinY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
        const tMaxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
        if (tMaxY < cell.minY + 1e-5 || tMinY > cell.maxY - 1e-5) {
          nextPieces.push(tri);
          continue;
        }

        // Fast 2D XZ overlap test before any vertical Y-splits
        let xzOverlapCheck: Vec3Tuple[] = [tri.a, tri.b, tri.c];
        let fullyOutsideXZ = false;
        for (let pIdx = 0; pIdx < cell.planes.length; pIdx++) {
          const { inside } = splitVertsByHalfPlaneXZ(
            xzOverlapCheck,
            cell.planes[pIdx]
          );
          if (inside.length < 3) {
            fullyOutsideXZ = true;
            break;
          }
          xzOverlapCheck = inside;
        }
        if (fullyOutsideXZ) {
          nextPieces.push(tri);
          continue;
        }

        // Isolate exact vertical band [cell.minY, cell.maxY]
        let bandPoly: Vec3Tuple[] | null = [tri.a, tri.b, tri.c];
        const preservedYPolys: Vec3Tuple[][] = [];

        if (tMinY < cell.minY - 1e-4) {
          const split = splitVertsByYPlane(bandPoly, cell.minY);
          if (split.below.length >= 3) preservedYPolys.push(split.below);
          bandPoly = split.above.length >= 3 ? split.above : null;
        }
        if (bandPoly && tMaxY > cell.maxY + 1e-4) {
          const split = splitVertsByYPlane(bandPoly, cell.maxY);
          if (split.above.length >= 3) preservedYPolys.push(split.above);
          bandPoly = split.below.length >= 3 ? split.below : null;
        }

        if (!bandPoly) {
          nextPieces.push(tri);
          continue;
        }

        let rem: Vec3Tuple[] = bandPoly;
        const outsidePieces: Vec3Tuple[][] = [];
        let fullyOutside = false;

        for (let pIdx = 0; pIdx < cell.planes.length; pIdx++) {
          const { outside, inside } = splitVertsByHalfPlaneXZ(
            rem,
            cell.planes[pIdx]
          );
          if (inside.length < 3) {
            fullyOutside = true;
            break;
          }
          if (outside.length >= 3) {
            outsidePieces.push(outside);
          }
          rem = inside;
        }

        if (fullyOutside) {
          nextPieces.push(tri);
        } else {
          for (let q = 0; q < preservedYPolys.length; q++) {
            appendConvexPolyAsTris(nextPieces, tri, preservedYPolys[q]);
          }
          for (let q = 0; q < outsidePieces.length; q++) {
            appendConvexPolyAsTris(nextPieces, tri, outsidePieces[q]);
          }
        }
      }
      pieces = nextPieces;
    }

    for (let p = 0; p < pieces.length; p++) {
      result.push(pieces[p]);
    }
  }

  return result;
}

export interface PondOpeningSpec {
  centerXZ: [number, number];
  halfWidth: number;
  waterY: number;
  /** Horizontal unit vector pointing along the river into the pond */
  dirXZ: [number, number];
  /** Exact water-channel cut cells (±hw) for slicing pond banks cleanly at any entry angle */
  channelCutCells: ConvexCutCell2D[];
}

/**
 * Cleanly carves rough island & cliff-mesa terrain, side skirts, and cliff rims for:
 * - Ponds & frozen ponds (EXACT mitered outer-bank subtraction matching `buildPondGeometry` -> zero gaps or sawtooth!)
 * - River splines (EXACT corridor subtraction along curved outer banks -> zero sawtooth or gaps!)
 * - Waterfalls (exact cliff-wall & flared-skirt cutout across the waterfall corridor!)
 * - Negative-elevation sunken putting greens (depresses overlapping island lawn below the green)
 */
export function carveTerrainForWaterAndSunkenShapes(
  ownerTriangles: Map<string, PhysicsTriangle[]>,
  hole: HoleDefinition,
  pondPerimeters: Map<string, Array<{ x: number; z: number }>>,
  riverFramesById: Map<string, RiverSampleFrame[]>,
  sunkenGreenPerimeters: Array<{
    pts: Array<{ x: number; z: number }>;
    y: number;
  }>,
  ownerSkirts?: Map<string, PhysicsTriangle[]>,
  ownerCliffEdges?: Map<
    string,
    { triangles: PhysicsTriangle[]; target: 'green' | 'island' }
  >
): void {
  // Exact convex corridor/basin cells for slicing rough island top surfaces, cliff skirts & cliff rims cleanly
  // (shared identically by BOTH ponds and rivers!)
  const topCutCells: ConvexCutCell2D[] = [];
  const skirtCutCells: ConvexCutCell2D[] = [];
  const rimCutCells: ConvexCutCell2D[] = [];

  for (const poly of hole.polygons) {
    if (!isPondPolygon(poly)) continue;
    const pts = pondPerimeters.get(poly.id);
    if (!pts || pts.length < 3) continue;
    const waterY = poly.position[1];
    const depth = Math.max(0.15, poly.recessionDepth ?? 0.55);
    const bedY = waterY - depth;

    // 1. Exact outer-bank footprint cut matching `buildPondGeometry` to 0.000 mm
    const { outerRing } = computePondRingLayout(pts, POND_BANK_WIDTH);
    pushConvexPolygonCutCells2D(topCutCells, outerRing, bedY - 0.25, waterY + 0.95);

    // 2. Exact 3D-prism cliff-skirt cuts (matching river skirt carving):
    //    (a) Full-depth basin cut strictly inside the pond + 5 cm margin
    const { outerRing: basinRing } = computePondRingLayout(pts, 0.05);
    pushConvexPolygonCutCells2D(skirtCutCells, basinRing, bedY - 0.08, waterY + 0.24);
    //    (b) Above-water bank-lip notch so cliff rims don't poke through sloped banks
    pushConvexPolygonCutCells2D(skirtCutCells, outerRing, waterY + 0.01, waterY + 0.72);

    // 3. Slightly wider rim cut for dark cliff-edge outlines
    const { outerRing: rimRing } = computePondRingLayout(
      pts,
      POND_BANK_WIDTH + 0.08
    );
    pushConvexPolygonCutCells2D(rimCutCells, rimRing, bedY - 0.2, waterY + 0.2);
  }

  for (const sp of hole.splines) {
    if (sp.profile !== 'river') continue;
    const frames = riverFramesById.get(sp.id);
    if (!frames || frames.length < 2) continue;
    const depth = Math.max(0.12, sp.recessionDepth ?? 0.45);
    const isIce = sp.surface === 'ice';
    const flowProfile = computeRiverFlowProfile(
      frames,
      isIce,
      Math.max(0, sp.flowSpeed ?? 1.0),
      sp.surface === 'lava'
    );

    // Strictly interior waterfall vertices (both adjacent segments are waterfalls) keep
    // a tight chute cut `hw + 0.14` so upper cliff corners beside the waterfall stay intact
    // while matching `buildWatertightWaterfallGorge`'s outer cliff rim at 0.000 mm!
    const topCutHalfW = (idx: number): number => {
      const hw = frames[idx].width * 0.5;
      const prevWf = idx > 0 && flowProfile[idx - 1].isWaterfall;
      const nextWf = idx < frames.length - 1 && flowProfile[idx].isWaterfall;
      return prevWf && nextWf ? hw + 0.14 : hw + RIVER_BANK_WIDTH;
    };

    for (let i = 0; i < frames.length - 1; i++) {
      const a = frames[i];
      const b = frames[i + 1];
      const fp = flowProfile[i];
      const dx = b.pos[0] - a.pos[0];
      const dy = b.pos[1] - a.pos[1];
      const dz = b.pos[2] - a.pos[2];
      const segRun = detHypot(dx, dz);
      const isWaterfall = fp.isWaterfall;
      const flowSign = dy <= 0 ? 1 : -1;
      const hLen = segRun > 1e-5 ? segRun : 1;
      const flowX = (dx / hLen) * flowSign;
      const flowZ = (dz / hLen) * flowSign;

      // 1. Exact river corridor quad matching flat banks `±(hw + RIVER_BANK_WIDTH)` and
      //    tapering tightly to `±(hw + 0.14)` through the waterfall chute!
      const ow0 = topCutHalfW(i);
      const ow1 = topCutHalfW(i + 1);
      const l0: [number, number] = [
        a.pos[0] - a.right[0] * ow0,
        a.pos[2] - a.right[1] * ow0,
      ];
      const r0: [number, number] = [
        a.pos[0] + a.right[0] * ow0,
        a.pos[2] + a.right[1] * ow0,
      ];
      const l1: [number, number] = [
        b.pos[0] - b.right[0] * ow1,
        b.pos[2] - b.right[1] * ow1,
      ];
      const r1: [number, number] = [
        b.pos[0] + b.right[0] * ow1,
        b.pos[2] + b.right[1] * ow1,
      ];

      const minY = Math.min(a.pos[1], b.pos[1]) - depth - 0.25;
      const maxY = Math.max(a.pos[1], b.pos[1]) + 0.95;

      pushConvexQuadCutCell2D(topCutCells, l0, r0, r1, l1, minY, maxY);

      // 2. Exact 3D-prism cliff-skirt cut:
      //    (a) Full-depth water-channel cut strictly within `±(hw + 0.05)` for the segment's
      //        own local elevation range `[segMinY - depth, segMaxY + 0.24]`!
      const sw0 = a.width * 0.5 + 0.05;
      const sw1 = b.width * 0.5 + 0.05;
      const sl0: [number, number] = [
        a.pos[0] - a.right[0] * sw0,
        a.pos[2] - a.right[1] * sw0,
      ];
      const sr0: [number, number] = [
        a.pos[0] + a.right[0] * sw0,
        a.pos[2] + a.right[1] * sw0,
      ];
      const sl1: [number, number] = [
        b.pos[0] - b.right[0] * sw1,
        b.pos[2] - b.right[1] * sw1,
      ];
      const sr1: [number, number] = [
        b.pos[0] + b.right[0] * sw1,
        b.pos[2] + b.right[1] * sw1,
      ];
      const segLowY = Math.min(a.pos[1], b.pos[1]);
      const segHighY = Math.max(a.pos[1], b.pos[1]);
      const skMinY = segLowY - depth - 0.08;
      const skMaxY = segHighY + 0.24;
      pushConvexQuadCutCell2D(
        skirtCutCells,
        sl0,
        sr0,
        sr1,
        sl1,
        skMinY,
        skMaxY
      );

      // (b) Above-water bank-lip notch: trims any thin brown cliff rim fin poking above
      //     the angled upper/lower riverbank or waterfall crest WITHOUT touching a single
      //     triangle of solid cliff wall below `segLowY`!
      const isCrestTransition =
        isWaterfall &&
        ((i > 0 && !flowProfile[i - 1].isWaterfall && a.pos[1] > b.pos[1]) ||
          (i < frames.length - 2 &&
            !flowProfile[i + 1].isWaterfall &&
            b.pos[1] > a.pos[1]));
      if (!isWaterfall || isCrestTransition) {
        const notchMinY = segLowY + 0.01;
        const notchMaxY = segHighY + 0.72;
        pushConvexQuadCutCell2D(
          skirtCutCells,
          l0,
          r0,
          r1,
          l1,
          notchMinY,
          notchMaxY
        );
      }

      if (isWaterfall) {
        // (c) Tight per-segment forward flare clearance strictly within `±(hw + 0.05)` and
        //     strictly at THIS segment's local height `[segLowY - depth, segHighY + 0.22]`!
        const lowFrame = dy <= 0 ? b : a;
        const lowW = lowFrame.width * 0.5 + 0.05;
        const ext = 0.85;
        const fl0: [number, number] = [
          lowFrame.pos[0] - lowFrame.right[0] * lowW,
          lowFrame.pos[2] - lowFrame.right[1] * lowW,
        ];
        const fr0: [number, number] = [
          lowFrame.pos[0] + lowFrame.right[0] * lowW,
          lowFrame.pos[2] + lowFrame.right[1] * lowW,
        ];
        const fl1: [number, number] = [
          fl0[0] + flowX * ext,
          fl0[1] + flowZ * ext,
        ];
        const fr1: [number, number] = [
          fr0[0] + flowX * ext,
          fr0[1] + flowZ * ext,
        ];
        pushConvexQuadCutCell2D(
          skirtCutCells,
          fl0,
          fr0,
          fr1,
          fl1,
          segLowY - depth - 0.08,
          segHighY + 0.22
        );
      }

      // 3. Slightly wider rim cut for dark cliff-edge outlines
      const rw0 = ow0 + 0.08;
      const rw1 = ow1 + 0.08;
      const rl0: [number, number] = [
        a.pos[0] - a.right[0] * rw0,
        a.pos[2] - a.right[1] * rw0,
      ];
      const rr0: [number, number] = [
        a.pos[0] + a.right[0] * rw0,
        a.pos[2] + a.right[1] * rw0,
      ];
      const rl1: [number, number] = [
        b.pos[0] - b.right[0] * rw1,
        b.pos[2] - b.right[1] * rw1,
      ];
      const rr1: [number, number] = [
        b.pos[0] + b.right[0] * rw1,
        b.pos[2] + b.right[1] * rw1,
      ];
      pushConvexQuadCutCell2D(
        rimCutCells,
        rl0,
        rr0,
        rr1,
        rl1,
        minY - 0.2,
        maxY + 0.2
      );
    }
  }

  if (topCutCells.length === 0 && sunkenGreenPerimeters.length === 0) {
    return;
  }

  const adjustVertexForSunkenGreens = (v: Vec3Tuple): Vec3Tuple => {
    const x = v[0];
    let y = v[1];
    const z = v[2];

    for (const sg of sunkenGreenPerimeters) {
      if (y > sg.y - 0.01 && pointInPolyXZ(x, z, sg.pts)) {
        y = Math.min(y, sg.y - 0.08);
      }
    }

    return [x, y, z];
  };

  for (const poly of hole.polygons) {
    if (poly.surface !== 'rough') continue;
    let tris = ownerTriangles.get(poly.id);
    if (tris) {
      if (sunkenGreenPerimeters.length > 0) {
        for (let i = 0; i < tris.length; i++) {
          const tri = tris[i];
          tri.a = adjustVertexForSunkenGreens(tri.a);
          tri.b = adjustVertexForSunkenGreens(tri.b);
          tri.c = adjustVertexForSunkenGreens(tri.c);
          tri.normal = computeTriNormal(tri.a, tri.b, tri.c);
        }
      }
      // EXACT polygon/corridor subtraction for ponds & rivers -> ZERO sawtooth & ZERO green poking through water!
      if (topCutCells.length > 0) {
        tris = subtractCutCellsFromTriangles(tris, topCutCells);
        ownerTriangles.set(poly.id, tris);
      }
    }

    // EXACT corridor/basin subtraction on island / cliff-mesa side walls across ponds, rivers & waterfalls!
    if (ownerSkirts && skirtCutCells.length > 0) {
      const skirts = ownerSkirts.get(poly.id);
      if (skirts && skirts.length > 0) {
        ownerSkirts.set(
          poly.id,
          subtractCutCellsFromTriangles(skirts, skirtCutCells)
        );
      }
    }

    // Exact subtraction on dark cliff-edge rim strips across pond/river mouths & waterfall notches!
    if (ownerCliffEdges && rimCutCells.length > 0) {
      const entry = ownerCliffEdges.get(poly.id);
      if (entry && entry.triangles.length > 0) {
        entry.triangles = subtractCutCellsFromTriangles(
          entry.triangles,
          rimCutCells
        );
      }
    }
  }
}

/**
 * Compiles a Pond (open water or frozen ice pond) with:
 * - Translucent water sheet or slippery frozen ice top at `waterY`
 * - Solid recessed basin bed at `waterY - recessionDepth`
 * - Sloped inner bank walls + automatic raised containment berm when elevated
 * - Optional stylized rock-wall border (omitted seamlessly across connected river mouths!)
 */
export function buildPondGeometry(
  poly: PolygonSurface,
  worldPerimeterXZ: ReadonlyArray<{ x: number; z: number }>,
  baseTriangles: ReadonlyArray<[number, number, number]>,
  openings: ReadonlyArray<PondOpeningSpec>,
  sampleGroundY: TierGroundSampler,
  fallbackFloorY: number,
  outSurfaceTriangles: PhysicsTriangle[],
  outSkirtTriangles: PhysicsTriangle[],
  outRockCurbs: CurbSegment[],
  outVisuals?: CompiledWaterVisuals
): void {
  const n = worldPerimeterXZ.length;
  if (n < 3) return;

  const waterY = poly.position[1];
  const depth = Math.max(0.15, poly.recessionDepth ?? 0.55);
  const bedY = waterY - depth;
  const isIce = poly.surface === 'ice';
  const isLava = poly.surface === 'lava';
  const surfaceMat: SurfaceMaterialId = isIce
    ? 'ice'
    : isLava
      ? 'lava'
      : 'water';
  const bankStyle = poly.bankStyle ?? 'terrain';

  // 1. Water, Lava, or Ice top surface sheet at exact `waterY`
  const lavaTrisXZ: Array<[number, number, number, number, number, number]> = [];
  const lavaCumAreas: number[] = [];
  let lavaAreaSum = 0;
  for (const [ia, ib, ic] of baseTriangles) {
    const a = worldPerimeterXZ[ia];
    const b = worldPerimeterXZ[ib];
    const c = worldPerimeterXZ[ic];
    const p0: Vec3Tuple = [a.x, waterY, a.z];
    const p1: Vec3Tuple = [b.x, waterY, b.z];
    const p2: Vec3Tuple = [c.x, waterY, c.z];
    const nrm = computeTriNormal(p0, p2, p1);
    const vB = nrm[1] >= 0 ? p2 : p1;
    const vC = nrm[1] >= 0 ? p1 : p2;
    pushTri(outSurfaceTriangles, p0, vB, vC, surfaceMat, {
      smoothSeam: true,
      ...(isIce || isLava ? {} : { waterFlow: [0, 0, 0] }),
    });
    if (isLava) {
      const triArea =
        Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) * 0.5;
      if (triArea > 1e-4) {
        lavaAreaSum += triArea;
        lavaTrisXZ.push([a.x, a.z, b.x, b.z, c.x, c.z]);
        lavaCumAreas.push(lavaAreaSum);
      }
    }
  }
  if (isLava && outVisuals && lavaTrisXZ.length > 0 && lavaAreaSum > 1e-3) {
    outVisuals.lavaPonds.push({
      surfaceY: waterY,
      trianglesXZ: lavaTrisXZ,
      cumulativeAreas: lavaCumAreas,
      totalArea: lavaAreaSum,
    });
  }

  // 2. Solid recessed pond bed below the water/ice surface
  for (const [ia, ib, ic] of baseTriangles) {
    const a = worldPerimeterXZ[ia];
    const b = worldPerimeterXZ[ib];
    const c = worldPerimeterXZ[ic];
    const p0: Vec3Tuple = [a.x, bedY, a.z];
    const p1: Vec3Tuple = [b.x, bedY, b.z];
    const p2: Vec3Tuple = [c.x, bedY, c.z];
    const nrm = computeTriNormal(p0, p2, p1);
    const vB = nrm[1] >= 0 ? p2 : p1;
    const vC = nrm[1] >= 0 ? p1 : p2;
    pushTri(outSkirtTriangles, p0, vB, vC, 'oob', {
      smoothSeam: true,
      offCourse: true,
    });
  }

  // 3. Watertight shared-vertex mitered perimeter banks stitched directly to the exact
  //    cut terrain edge (`outerRing`, identical to `buildRiverSplineGeometry` -> ZERO gaps or corner slits!)
  const { outerRing, edgeOuts, miterDirs } = computePondRingLayout(
    worldPerimeterXZ,
    POND_BANK_WIDTH
  );
  // Grass ('rough') slopes naturally right up to both terrain banks AND rock-wall boulders
  // (no artificial flat gray concrete collar outside the rocks!), while overhanging cliff-air
  // sections use brown cliff rock ('oob') to blend cleanly with cliff faces.
  const bankMat: SurfaceMaterialId = 'rough';
  const rockH = Math.max(0.12, poly.bumperHeight ?? 0.18);

  const lerp3 = (a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];

  // Sample exact cut-band ground height at every mitered outer vertex (same vertical band as topCutCells!)
  const cutGroundYs: Array<number | null> = new Array(n);
  const hasBelowGrounds: boolean[] = new Array(n);
  const shorePts: Vec3Tuple[] = new Array(n);
  const bedPts: Vec3Tuple[] = new Array(n);
  const midPts: Vec3Tuple[] = new Array(n);
  const lipPts: Vec3Tuple[] = new Array(n);
  const footPts: Vec3Tuple[] = new Array(n);

  const makeBankPointsAt = (
    sx: number,
    sz: number,
    ox: number,
    oz: number,
    mx: number,
    mz: number,
    gCut: number | null
  ): {
    shore: Vec3Tuple;
    mid: Vec3Tuple;
    lip: Vec3Tuple;
    foot: Vec3Tuple;
    hasBelow: boolean;
  } => {
    const shore: Vec3Tuple = [sx, waterY - 0.015, sz];
    if (gCut !== null) {
      const lip: Vec3Tuple = [ox, gCut, oz];
      if (waterY <= gCut + 0.02) {
        // Recessed into island terrain: smooth river-style angled slope right to cut grass lip
        const wetFrac = 0.26;
        const mid = lerp3(shore, lip, wetFrac);
        const footY = Math.min(bedY - 0.35, fallbackFloorY);
        const foot: Vec3Tuple = [ox + mx * 0.24, footY, oz + mz * 0.24];
        return { shore, mid, lip, foot, hasBelow: true };
      }
      // Slightly elevated / flush basin carved into island: crisp low containment crest sloping
      // smoothly down into the exact cut island edge at `gCut` (0.000 mm weld!)
      const crestFrac = 0.3;
      const rimY = waterY + 0.07;
      const mid: Vec3Tuple = [
        sx + (ox - sx) * crestFrac,
        rimY,
        sz + (oz - sz) * crestFrac,
      ];
      const footY = Math.min(bedY - 0.35, fallbackFloorY);
      const foot: Vec3Tuple = [ox + mx * 0.24, footY, oz + mz * 0.24];
      return { shore, mid, lip, foot, hasBelow: true };
    }

    // Elevated above lower island OR overhanging a cliff/ocean -> raised containment berm + flared skirt
    const belowG = sampleGroundY(ox, oz, waterY, -10.0, -depth - 0.25);
    const hasBelow = belowG !== null;
    const crestFrac = 0.3;
    const rimY = waterY + 0.12;
    const mid: Vec3Tuple = [
      sx + (ox - sx) * crestFrac,
      rimY,
      sz + (oz - sz) * crestFrac,
    ];
    const lip: Vec3Tuple = [ox, waterY + (hasBelow ? 0.08 : 0.04), oz];
    const footY = hasBelow
      ? Math.min(belowG - 0.08, bedY - 0.15)
      : Math.min(bedY - 0.4, fallbackFloorY);
    const foot: Vec3Tuple = [ox + mx * 0.42, footY, oz + mz * 0.42];
    return { shore, mid, lip, foot, hasBelow };
  };

  for (let i = 0; i < n; i++) {
    const v = worldPerimeterXZ[i];
    const o = outerRing[i];
    const m = miterDirs[i];
    const gCut = sampleGroundY(o.x, o.z, waterY, -depth - 0.25, 0.95);
    cutGroundYs[i] = gCut;
    bedPts[i] = [v.x, bedY, v.z];
    const ptsAt = makeBankPointsAt(v.x, v.z, o.x, o.z, m[0], m[1], gCut);
    hasBelowGrounds[i] = ptsAt.hasBelow;
    shorePts[i] = ptsAt.shore;
    midPts[i] = ptsAt.mid;
    lipPts[i] = ptsAt.lip;
    footPts[i] = ptsAt.foot;
  }

  const rockAnchorPt = (mid: Vec3Tuple, lip: Vec3Tuple): Vec3Tuple => {
    const rockY = Math.max(
      waterY - 0.02,
      Math.min(mid[1], lip[1] + (mid[1] - lip[1]) * 0.65) - 0.015
    );
    return [mid[0], rockY, mid[2]];
  };

  // Collect above-waterline bank triangles into staging buffers when connected rivers exist so
  // exact river water-channel cells slice pond banks cleanly at ANY entry angle (zero gaps!)
  const hasOpenings = openings.length > 0;
  const bankSurfTarget: PhysicsTriangle[] = hasOpenings
    ? []
    : outSurfaceTriangles;
  const bankSkirtTarget: PhysicsTriangle[] = hasOpenings
    ? []
    : outSkirtTriangles;

  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const a = worldPerimeterXZ[i];
    const b = worldPerimeterXZ[next];
    const oa = outerRing[i];
    const ob = outerRing[next];
    const ma = miterDirs[i];
    const mb = miterDirs[next];
    const out = edgeOuts[i];

    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const edgeLen = detHypot(dx, dz);
    if (edgeLen < 1e-5) continue;
    const flip = dx * out[1] - dz * out[0] < 0;

    // Monotone inside->outside band emitter: produces exact inward-facing basin walls
    // (`bed -> shore`) and upward/outward-facing banks & skirts (`shore -> mid -> lip -> foot`)!
    const emitPondBand = (
      target: PhysicsTriangle[],
      inA: Vec3Tuple,
      outA: Vec3Tuple,
      outB: Vec3Tuple,
      inB: Vec3Tuple,
      mat: SurfaceMaterialId,
      opts?: { smoothSeam?: boolean; offCourse?: boolean }
    ) => {
      if (flip) {
        pushQuad(target, inB, outB, outA, inA, mat, opts);
      } else {
        pushQuad(target, inA, outA, outB, inB, mat, opts);
      }
    };

    // Always emit solid inward-facing underwater basin wall from bed up to tucked shoreline
    emitPondBand(
      outSkirtTriangles,
      bedPts[i],
      shorePts[i],
      shorePts[next],
      bedPts[next],
      'oob',
      { smoothSeam: true, offCourse: true }
    );

    const has0 = cutGroundYs[i] !== null;
    const has1 = cutGroundYs[next] !== null;

    if (has0 && has1) {
      // Inland edge: exact river-style watertight bank welded flush to cut island grass!
      emitPondBand(
        bankSkirtTarget,
        shorePts[i],
        midPts[i],
        midPts[next],
        shorePts[next],
        'oob',
        { smoothSeam: true, offCourse: true }
      );
      emitPondBand(
        bankSurfTarget,
        midPts[i],
        lipPts[i],
        lipPts[next],
        midPts[next],
        bankMat,
        { smoothSeam: true, offCourse: true }
      );
    } else if (!has0 && !has1) {
      // Elevated over lower island (grass berm) OR overhanging cliff/ocean (cliff rock cap!)
      const isOverOpenAir = !hasBelowGrounds[i] && !hasBelowGrounds[next];
      emitPondBand(
        bankSkirtTarget,
        shorePts[i],
        midPts[i],
        midPts[next],
        shorePts[next],
        'oob',
        { offCourse: true }
      );
      if (isOverOpenAir) {
        emitPondBand(
          bankSkirtTarget,
          midPts[i],
          lipPts[i],
          lipPts[next],
          midPts[next],
          'oob',
          { offCourse: true }
        );
      } else {
        emitPondBand(
          bankSurfTarget,
          midPts[i],
          lipPts[i],
          lipPts[next],
          midPts[next],
          bankMat,
          { offCourse: true }
        );
      }
      emitPondBand(
        bankSkirtTarget,
        lipPts[i],
        footPts[i],
        footPts[next],
        lipPts[next],
        'oob',
        { offCourse: true }
      );
    } else {
      // Cliff-crossing edge: binary-search exact cliff boundary so inland half welds at 0.000 mm
      // and overhanging half transitions seamlessly into solid cliff containment rock!
      let lo = 0;
      let hi = 1;
      let gEdge = cutGroundYs[i] ?? cutGroundYs[next] ?? waterY;
      for (let iter = 0; iter < 10; iter++) {
        const tm = (lo + hi) * 0.5;
        const ox = oa.x + (ob.x - oa.x) * tm;
        const oz = oa.z + (ob.z - oa.z) * tm;
        const gm = sampleGroundY(ox, oz, waterY, -depth - 0.25, 0.95);
        if (gm !== null) {
          gEdge = gm;
          if (has0) lo = tm;
          else hi = tm;
        } else {
          if (has0) hi = tm;
          else lo = tm;
        }
      }
      const tEdge = (lo + hi) * 0.5;
      const sxE = a.x + dx * tEdge;
      const szE = a.z + dz * tEdge;
      const oxE = oa.x + (ob.x - oa.x) * tEdge;
      const ozE = oa.z + (ob.z - oa.z) * tEdge;
      const mxE = ma[0] + (mb[0] - ma[0]) * tEdge;
      const mzE = ma[1] + (mb[1] - ma[1]) * tEdge;
      const pE = makeBankPointsAt(sxE, szE, oxE, ozE, mxE, mzE, gEdge);

      if (has0) {
        if (tEdge > 1e-3) {
          emitPondBand(
            bankSkirtTarget,
            shorePts[i],
            midPts[i],
            pE.mid,
            pE.shore,
            'oob',
            { smoothSeam: true, offCourse: true }
          );
          emitPondBand(
            bankSurfTarget,
            midPts[i],
            lipPts[i],
            pE.lip,
            pE.mid,
            bankMat,
            { smoothSeam: true, offCourse: true }
          );
        }
        emitPondBand(
          bankSkirtTarget,
          pE.shore,
          pE.mid,
          midPts[next],
          shorePts[next],
          'oob',
          { offCourse: true }
        );
        emitPondBand(
          bankSkirtTarget,
          pE.mid,
          pE.lip,
          lipPts[next],
          midPts[next],
          'oob',
          { offCourse: true }
        );
        emitPondBand(
          bankSkirtTarget,
          pE.lip,
          pE.foot,
          footPts[next],
          lipPts[next],
          'oob',
          { offCourse: true }
        );
        // Inland cliff-return seal tucked behind cut cliff edge
        emitPondBand(
          bankSkirtTarget,
          lipPts[i],
          footPts[i],
          pE.foot,
          pE.lip,
          'oob',
          { offCourse: true }
        );
      } else {
        emitPondBand(
          bankSkirtTarget,
          shorePts[i],
          midPts[i],
          pE.mid,
          pE.shore,
          'oob',
          { offCourse: true }
        );
        emitPondBand(
          bankSkirtTarget,
          midPts[i],
          lipPts[i],
          pE.lip,
          pE.mid,
          'oob',
          { offCourse: true }
        );
        emitPondBand(
          bankSkirtTarget,
          lipPts[i],
          footPts[i],
          pE.foot,
          pE.lip,
          'oob',
          { offCourse: true }
        );
        emitPondBand(
          bankSkirtTarget,
          pE.lip,
          pE.foot,
          footPts[next],
          lipPts[next],
          'oob',
          { offCourse: true }
        );
        if (1 - tEdge > 1e-3) {
          emitPondBand(
            bankSkirtTarget,
            pE.shore,
            pE.mid,
            midPts[next],
            shorePts[next],
            'oob',
            { smoothSeam: true, offCourse: true }
          );
          emitPondBand(
            bankSurfTarget,
            pE.mid,
            pE.lip,
            lipPts[next],
            midPts[next],
            bankMat,
            { smoothSeam: true, offCourse: true }
          );
        }
      }
    }

    // Rock-wall boulders along the rim, cleanly split across any angled river mouths
    if (bankStyle === 'rock_wall') {
      let rockIntervals: Array<[number, number]> = [[0, 1]];
      for (const op of openings) {
        const proj = distToSegmentXZ(
          op.centerXZ[0],
          op.centerXZ[1],
          a.x,
          a.z,
          b.x,
          b.z
        );
        if (proj.dist > op.halfWidth + 0.6) continue;
        const cosAngle = Math.max(
          0.35,
          Math.abs(op.dirXZ[0] * out[0] + op.dirXZ[1] * out[1])
        );
        const halfSpanT = ((op.halfWidth + 0.16) / cosAngle) / edgeLen;
        const cut0 = Math.max(0, proj.rawT - halfSpanT);
        const cut1 = Math.min(1, proj.rawT + halfSpanT);
        if (cut1 <= cut0 + 1e-4) continue;
        const nextIntervals: Array<[number, number]> = [];
        for (const [s0, s1] of rockIntervals) {
          if (cut1 <= s0 || cut0 >= s1) {
            nextIntervals.push([s0, s1]);
          } else {
            if (cut0 > s0 + 1e-3) nextIntervals.push([s0, cut0]);
            if (cut1 < s1 - 1e-3) nextIntervals.push([cut1, s1]);
          }
        }
        rockIntervals = nextIntervals;
      }

      const rockA = rockAnchorPt(midPts[i], lipPts[i]);
      const rockB = rockAnchorPt(midPts[next], lipPts[next]);
      for (const [t0, t1] of rockIntervals) {
        if (t1 - t0 < 1e-3) continue;
        outRockCurbs.push({
          p0: t0 <= 1e-5 ? rockA : lerp3(rockA, rockB, t0),
          p1: t1 >= 1 - 1e-5 ? rockB : lerp3(rockA, rockB, t1),
          out: [out[0], out[1]],
          width: 0.12,
          height: rockH,
          material: 'stone',
          borderStyle: 'rock_wall',
          ownerId: poly.id,
        });
      }
    }
  }

  if (hasOpenings) {
    const channelCells: ConvexCutCell2D[] = [];
    for (const op of openings) {
      for (const cell of op.channelCutCells) {
        channelCells.push(cell);
      }
    }
    if (channelCells.length > 0) {
      outSurfaceTriangles.push(
        ...subtractCutCellsFromTriangles(bankSurfTarget, channelCells)
      );
      outSkirtTriangles.push(
        ...subtractCutCellsFromTriangles(bankSkirtTarget, channelCells)
      );
    } else {
      outSurfaceTriangles.push(...bankSurfTarget);
      outSkirtTriangles.push(...bankSkirtTarget);
    }
  }
}

/**
 * Compiles a seamless River / Canal / Waterfall spline (`profile: 'river'`):
 * - Smooth angled grass/earth banks stitched directly from the recessed riverbed up to
 *   the exact clipped island lawn edge at `±(hw + RIVER_BANK_WIDTH)` -> ZERO gaps!
 * - Continuous downstream flow across flat spans whenever higher/lower reaches exist
 *   along the spline (truly flat canals stay completely still).
 * - Smooth curved waterfall curtains with recessed rock gorge walls, lateral cliff-tie
 *   cheeks (never adding land in front!), animated translucent flow paths, and mist emitters.
 */
export function buildRiverSplineGeometry(
  spline: SplineTrack,
  frames: RiverSampleFrame[],
  connectedStartPond: boolean,
  connectedEndPond: boolean,
  sampleGroundY: TierGroundSampler,
  fallbackFloorY: number,
  outSurfaceTriangles: PhysicsTriangle[],
  outSkirtTriangles: PhysicsTriangle[],
  outRockCurbs: CurbSegment[],
  outVisuals: CompiledWaterVisuals,
  connectedPonds?: ReadonlyArray<{
    pts: ReadonlyArray<{ x: number; z: number }>;
    waterY: number;
  }>
): void {
  const m = frames.length;
  if (m < 2) return;
  const startSurfIdx = outSurfaceTriangles.length;
  const startSkirtIdx = outSkirtTriangles.length;

  const isIce = spline.surface === 'ice';
  const isLava = spline.surface === 'lava';
  const liquidKind: LiquidVisualKind = isLava ? 'lava' : 'water';
  const riverSurfaceMat: SurfaceMaterialId = isIce
    ? 'ice'
    : isLava
      ? 'lava'
      : 'water';
  const depth = Math.max(0.12, spline.recessionDepth ?? 0.45);
  const flowMult = Math.max(0, spline.flowSpeed ?? 1.0);
  const bankStyle = spline.bankStyle ?? 'terrain';
  const rockH = Math.max(0.12, spline.bumperHeight ?? 0.18);

  const flowProfile = computeRiverFlowProfile(frames, isIce, flowMult, isLava);

  // Precompute shared per-frame left/right outer bank positions & terrain heights so
  // every adjacent river segment shares IDENTICAL vertices (100% watertight!).
  interface FrameBankSample {
    lWater: Vec3Tuple;
    rWater: Vec3Tuple;
    lBed: Vec3Tuple;
    rBed: Vec3Tuple;
    lOuterXZ: [number, number];
    rOuterXZ: [number, number];
    lGroundY: number | null;
    rGroundY: number | null;
    lOuterY: number;
    rOuterY: number;
    isWaterfallNode: boolean;
  }

  const samples: FrameBankSample[] = new Array(m);
  for (let i = 0; i < m; i++) {
    const f = frames[i];
    const hw = f.width * 0.5;
    const bedHalfW = hw * 0.72;
    const ow = hw + RIVER_BANK_WIDTH;

    const lWater: Vec3Tuple = [
      f.pos[0] - f.right[0] * hw,
      f.pos[1],
      f.pos[2] - f.right[1] * hw,
    ];
    const rWater: Vec3Tuple = [
      f.pos[0] + f.right[0] * hw,
      f.pos[1],
      f.pos[2] + f.right[1] * hw,
    ];
    const lBed: Vec3Tuple = [
      f.pos[0] - f.right[0] * bedHalfW,
      f.pos[1] - depth,
      f.pos[2] - f.right[1] * bedHalfW,
    ];
    const rBed: Vec3Tuple = [
      f.pos[0] + f.right[0] * bedHalfW,
      f.pos[1] - depth,
      f.pos[2] + f.right[1] * bedHalfW,
    ];
    const lOuterXZ: [number, number] = [
      f.pos[0] - f.right[0] * ow,
      f.pos[2] - f.right[1] * ow,
    ];
    const rOuterXZ: [number, number] = [
      f.pos[0] + f.right[0] * ow,
      f.pos[2] + f.right[1] * ow,
    ];

    const isWaterfallNode =
      (i > 0 && flowProfile[i - 1].isWaterfall) ||
      (i < m - 1 && flowProfile[i].isWaterfall);

    // Sample uncarved terrain height strictly on the river's own vertical tier!
    const lGroundY = sampleGroundY(
      lOuterXZ[0],
      lOuterXZ[1],
      f.pos[1],
      -depth - 0.35,
      0.95
    );
    const rGroundY = sampleGroundY(
      rOuterXZ[0],
      rOuterXZ[1],
      f.pos[1],
      -depth - 0.35,
      0.95
    );

    const resolveOuterY = (gY: number | null): number => {
      if (gY !== null) {
        return gY;
      }
      // Over open ocean / cliff air: drop bank lip slightly below water so no grass shelf floats
      return f.pos[1] - Math.min(0.18, depth * 0.45);
    };

    samples[i] = {
      lWater,
      rWater,
      lBed,
      rBed,
      lOuterXZ,
      rOuterXZ,
      lGroundY,
      rGroundY,
      lOuterY: resolveOuterY(lGroundY),
      rOuterY: resolveOuterY(rGroundY),
      isWaterfallNode,
    };
  }

  let activeWaterfall: {
    topPos: Vec3Tuple;
    basePos: Vec3Tuple;
    width: number;
    flowDir: [number, number];
  } | null = null;

  const flushWaterfall = () => {
    if (!activeWaterfall) return;
    const drop = Math.abs(
      activeWaterfall.topPos[1] - activeWaterfall.basePos[1]
    );
    if (drop >= 0.28) {
      outVisuals.waterfalls.push({
        topPos: activeWaterfall.topPos,
        basePos: activeWaterfall.basePos,
        width: activeWaterfall.width,
        dropHeight: drop,
        flowDir: activeWaterfall.flowDir,
        ...(isLava ? { material: 'lava' as const } : {}),
      });
      outVisuals.audioSources.push({
        position: activeWaterfall.basePos,
        flowSpeed: Math.max(3.5, 2.5 + drop * 1.4),
        isWaterfall: true,
        width: activeWaterfall.width,
        ...(isLava ? { material: 'lava' as const } : {}),
      });
    }
    activeWaterfall = null;
  };

  let distSinceAudio = 999;
  const firstSegWasWaterfall = flowProfile[0].isWaterfall;
  const lastSegWasWaterfall = flowProfile[m - 2].isWaterfall;

  // Compute monotonic downstream arc-length `downstreamS` for flow-aligned lava texture UVs
  const downstreamS = new Float64Array(m);
  if (isLava) {
    const forwardVotes = flowProfile.reduce(
      (acc, fp) => acc + (fp.flowSign > 0 ? 1 : fp.flowSign < 0 ? -1 : 0),
      0
    );
    if (forwardVotes >= 0) {
      for (let i = 0; i < m - 1; i++) {
        downstreamS[i + 1] =
          downstreamS[i] +
          detHypot(
            frames[i + 1].pos[0] - frames[i].pos[0],
            frames[i + 1].pos[1] - frames[i].pos[1],
            frames[i + 1].pos[2] - frames[i].pos[2]
          );
      }
    } else {
      for (let i = m - 2; i >= 0; i--) {
        downstreamS[i] =
          downstreamS[i + 1] +
          detHypot(
            frames[i + 1].pos[0] - frames[i].pos[0],
            frames[i + 1].pos[1] - frames[i].pos[1],
            frames[i + 1].pos[2] - frames[i].pos[2]
          );
      }
    }
  }
  const LAVA_FLOW_UV_SCALE = 0.55;

  for (let i = 0; i < m - 1; i++) {
    const f0 = frames[i];
    const f1 = frames[i + 1];
    const s0 = samples[i];
    const s1 = samples[i + 1];
    const fp = flowProfile[i];

    const dx = f1.pos[0] - f0.pos[0];
    const dy = f1.pos[1] - f0.pos[1];
    const dz = f1.pos[2] - f0.pos[2];
    const segRun = detHypot(dx, dz);
    const segLen = detHypot(dx, dy, dz) || 1;

    const isFlowing = fp.flowSign !== 0 && fp.flowSpeed > 0.05;
    const downDirX = (dx / segLen) * (fp.flowSign || 1);
    const downDirY = (dy / segLen) * (fp.flowSign || 1);
    const downDirZ = (dz / segLen) * (fp.flowSign || 1);
    const hFlowLen = detHypot(downDirX, downDirZ) || 1;

    const waterFlow: Vec3Tuple = isFlowing
      ? [
          downDirX * fp.flowSpeed,
          downDirY * fp.flowSpeed,
          downDirZ * fp.flowSpeed,
        ]
      : [0, 0, 0];

    // 1. Water, Lava, or Ice surface quad
    const waterStart = outSurfaceTriangles.length;
    const lavaFlowUvs:
      | [Vec2Tuple, Vec2Tuple, Vec2Tuple, Vec2Tuple]
      | undefined =
      isLava && isFlowing
        ? [
            [-f0.width * 0.5 * LAVA_FLOW_UV_SCALE, downstreamS[i] * LAVA_FLOW_UV_SCALE],
            [f0.width * 0.5 * LAVA_FLOW_UV_SCALE, downstreamS[i] * LAVA_FLOW_UV_SCALE],
            [f1.width * 0.5 * LAVA_FLOW_UV_SCALE, downstreamS[i + 1] * LAVA_FLOW_UV_SCALE],
            [-f1.width * 0.5 * LAVA_FLOW_UV_SCALE, downstreamS[i + 1] * LAVA_FLOW_UV_SCALE],
          ]
        : undefined;
    pushQuad(
      outSurfaceTriangles,
      s0.lWater,
      s0.rWater,
      s1.rWater,
      s1.lWater,
      riverSurfaceMat,
      {
        smoothSeam: true,
        ...(isIce || isLava ? {} : { waterFlow }),
        ...(lavaFlowUvs ? { uvs: lavaFlowUvs } : {}),
      }
    );
    if (isFlowing) {
      for (let k = waterStart; k < outSurfaceTriangles.length; k++) {
        outVisuals.flowingWaterTriangles.push(outSurfaceTriangles[k]);
      }
    }

    // 2. Waterfall rock gorge & mist tracking vs. normal river channel with smooth angled banks
    if (fp.isWaterfall) {
      const highPos = dy <= 0 ? f0.pos : f1.pos;
      const lowPos = dy <= 0 ? f1.pos : f0.pos;
      if (!activeWaterfall) {
        activeWaterfall = {
          topPos: [...highPos],
          basePos: [...lowPos],
          width: (f0.width + f1.width) * 0.5,
          flowDir: [downDirX / hFlowLen, downDirZ / hFlowLen],
        };
      } else {
        if (highPos[1] > activeWaterfall.topPos[1]) {
          activeWaterfall.topPos = [...highPos];
        }
        if (lowPos[1] < activeWaterfall.basePos[1]) {
          activeWaterfall.basePos = [...lowPos];
        }
        activeWaterfall.width = Math.max(
          activeWaterfall.width,
          (f0.width + f1.width) * 0.5
        );
      }

      // Track waterfall bounds for mist & positional audio; the actual watertight
      // craggy cliff rock gorge behind & flanking the waterfall is built in a single
      // shared-vertex pass right after this loop so adjacent rows NEVER separate into slits!
    } else {
      flushWaterfall();

      if (isFlowing && fp.flowSpeed > 0.35) {
        distSinceAudio += segRun;
        if (distSinceAudio >= 3.2) {
          distSinceAudio = 0;
          outVisuals.audioSources.push({
            position: [
              (f0.pos[0] + f1.pos[0]) * 0.5,
              (f0.pos[1] + f1.pos[1]) * 0.5,
              (f0.pos[2] + f1.pos[2]) * 0.5,
            ],
            flowSpeed: fp.flowSpeed,
            isWaterfall: false,
            width: (f0.width + f1.width) * 0.5,
            ...(isLava ? { material: 'lava' as const } : {}),
          });
        }
      }

      // 3. Recessed earthy riverbed floor (visible softly through translucent water!)
      pushQuad(outSkirtTriangles, s0.lBed, s0.rBed, s1.rBed, s1.lBed, 'oob', {
        smoothSeam: true,
        offCourse: true,
      });

      // 4. Seamless angled riverbank builder:
      //    - Underwater sloped earth bank: Bed -> Waterline edge
      //    - Above-water angled grass/rock bank: Waterline edge -> Exact clipped lawn outer edge!
      //    - Cliff-crossing half-transitions: binary-search exact cliff edge so inland lawn welds
      //      at 0.000 mm while the overhanging side transitions cleanly into solid cliff rock!
      const emitSideQuad = (
        target: PhysicsTriangle[],
        sideSign: -1 | 1,
        in0: Vec3Tuple,
        out0: Vec3Tuple,
        out1: Vec3Tuple,
        in1: Vec3Tuple,
        mat: SurfaceMaterialId,
        opts?: { smoothSeam?: boolean; offCourse?: boolean }
      ) => {
        if (sideSign === -1) {
          pushQuad(target, out0, in0, in1, out1, mat, opts);
        } else {
          pushQuad(target, in0, out0, out1, in1, mat, opts);
        }
      };

      const buildSmoothSideBank = (sideSign: -1 | 1) => {
        const w0 = sideSign === -1 ? s0.lWater : s0.rWater;
        const w1 = sideSign === -1 ? s1.lWater : s1.rWater;
        const b0 = sideSign === -1 ? s0.lBed : s0.rBed;
        const b1 = sideSign === -1 ? s1.lBed : s1.rBed;
        const g0 = sideSign === -1 ? s0.lGroundY : s0.rGroundY;
        const g1 = sideSign === -1 ? s1.lGroundY : s1.rGroundY;
        const outXZ0 = sideSign === -1 ? s0.lOuterXZ : s0.rOuterXZ;
        const outXZ1 = sideSign === -1 ? s1.lOuterXZ : s1.rOuterXZ;
        const outY0 = sideSign === -1 ? s0.lOuterY : s0.rOuterY;
        const outY1 = sideSign === -1 ? s1.lOuterY : s1.rOuterY;

        const ox0 = f0.right[0] * sideSign;
        const oz0 = f0.right[1] * sideSign;
        const ox1 = f1.right[0] * sideSign;
        const oz1 = f1.right[1] * sideSign;

        // Underwater angled bank from recessed riverbed up to the shoreline edge
        const shore0: Vec3Tuple = [w0[0], w0[1] - 0.015, w0[2]];
        const shore1: Vec3Tuple = [w1[0], w1[1] - 0.015, w1[2]];
        if (sideSign === -1) {
          pushQuad(outSkirtTriangles, b0, b1, shore1, shore0, 'oob', {
            smoothSeam: true,
            offCourse: true,
          });
        } else {
          pushQuad(outSkirtTriangles, b1, b0, shore0, shore1, 'oob', {
            smoothSeam: true,
            offCourse: true,
          });
        }

        const hasGround0 = g0 !== null;
        const hasGround1 = g1 !== null;
        const hasGround = hasGround0 || hasGround1;
        const bothGrounded = hasGround0 && hasGround1;
        const elevated =
          !hasGround ||
          (g0 !== null && w0[1] > g0 + 0.04) ||
          (g1 !== null && w1[1] > g1 + 0.04);

        const bankMat: SurfaceMaterialId =
          bankStyle === 'rock_wall' ? 'stone' : 'rough';

        if (bothGrounded && !elevated) {
          // Cut into island lawn: smooth angled grass/earth bank rising cleanly from
          // the waterline edge right up to the EXACT clipped lawn boundary (ZERO gaps!)
          const lip0: Vec3Tuple = [outXZ0[0], outY0, outXZ0[1]];
          const lip1: Vec3Tuple = [outXZ1[0], outY1, outXZ1[1]];
          const wetFrac = 0.26;
          const mid0: Vec3Tuple = [
            shore0[0] + (lip0[0] - shore0[0]) * wetFrac,
            shore0[1] + (lip0[1] - shore0[1]) * wetFrac,
            shore0[2] + (lip0[2] - shore0[2]) * wetFrac,
          ];
          const mid1: Vec3Tuple = [
            shore1[0] + (lip1[0] - shore1[0]) * wetFrac,
            shore1[1] + (lip1[1] - shore1[1]) * wetFrac,
            shore1[2] + (lip1[2] - shore1[2]) * wetFrac,
          ];

          emitSideQuad(
            outSkirtTriangles,
            sideSign,
            shore0,
            mid0,
            mid1,
            shore1,
            'oob',
            { smoothSeam: true, offCourse: true }
          );
          emitSideQuad(
            outSurfaceTriangles,
            sideSign,
            mid0,
            lip0,
            lip1,
            mid1,
            bankMat,
            { smoothSeam: true, offCourse: true }
          );

          if (bankStyle === 'rock_wall') {
            outRockCurbs.push({
              p0: mid0,
              p1: mid1,
              out: [(ox0 + ox1) * 0.5, (oz0 + oz1) * 0.5],
              width: 0.12,
              height: rockH,
              material: 'stone',
              borderStyle: 'rock_wall',
              ownerId: spline.id,
            });
          }
        } else if (hasGround && !bothGrounded && !elevated) {
          // Exact cliff-edge transition segment: one end is cut into an island lawn while the
          // other extends past the cliff edge! Binary-search the exact cliff crossing `tEdge`
          // so the inland half welds at 0.000 mm to intact grass and the overhanging half
          // transitions cleanly into solid cliff rock with ZERO floating grass or vertical gaps!
          let lo = 0;
          let hi = 1;
          let gEdge = g0 ?? g1 ?? w0[1];
          for (let iter = 0; iter < 10; iter++) {
            const tm = (lo + hi) * 0.5;
            const mx = outXZ0[0] + (outXZ1[0] - outXZ0[0]) * tm;
            const mz = outXZ0[1] + (outXZ1[1] - outXZ0[1]) * tm;
            const my = w0[1] + (w1[1] - w0[1]) * tm;
            const gm = sampleGroundY(mx, mz, my, -depth - 0.35, 0.95);
            if (gm !== null) {
              gEdge = gm;
              if (hasGround0) lo = tm;
              else hi = tm;
            } else {
              if (hasGround0) hi = tm;
              else lo = tm;
            }
          }
          const tEdge = (lo + hi) * 0.5;
          const lerp3 = (a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple => [
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
          ];
          const wE = lerp3(w0, w1, tEdge);
          const shoreE = lerp3(shore0, shore1, tEdge);
          const outXZE: [number, number] = [
            outXZ0[0] + (outXZ1[0] - outXZ0[0]) * tEdge,
            outXZ0[1] + (outXZ1[1] - outXZ0[1]) * tEdge,
          ];
          const oxE = ox0 + (ox1 - ox0) * tEdge;
          const ozE = oz0 + (oz1 - oz0) * tEdge;
          const lipE: Vec3Tuple = [outXZE[0], gEdge, outXZE[1]];
          const wetFrac = 0.26;
          const midE: Vec3Tuple = [
            shoreE[0] + (lipE[0] - shoreE[0]) * wetFrac,
            shoreE[1] + (lipE[1] - shoreE[1]) * wetFrac,
            shoreE[2] + (lipE[2] - shoreE[2]) * wetFrac,
          ];
          const footYE = Math.min(wE[1] - depth - 0.35, fallbackFloorY);
          const footE: Vec3Tuple = [
            outXZE[0] + oxE * 0.22,
            footYE,
            outXZE[1] + ozE * 0.22,
          ];

          if (hasGround0) {
            // Segment 0 -> E is inland; E -> 1 overhangs the cliff
            const lip0: Vec3Tuple = [outXZ0[0], outY0, outXZ0[1]];
            const mid0: Vec3Tuple = [
              shore0[0] + (lip0[0] - shore0[0]) * wetFrac,
              shore0[1] + (lip0[1] - shore0[1]) * wetFrac,
              shore0[2] + (lip0[2] - shore0[2]) * wetFrac,
            ];
            if (tEdge > 1e-3) {
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                shore0,
                mid0,
                midE,
                shoreE,
                'oob',
                { smoothSeam: true, offCourse: true }
              );
              emitSideQuad(
                outSurfaceTriangles,
                sideSign,
                mid0,
                lip0,
                lipE,
                midE,
                bankMat,
                { smoothSeam: true, offCourse: true }
              );
            }
            if (bankStyle !== 'none') {
              const crest1: Vec3Tuple = [
                w1[0] + ox1 * 0.18,
                w1[1] + 0.06,
                w1[2] + oz1 * 0.18,
              ];
              const rimOut1: Vec3Tuple = [outXZ1[0], w1[1] + 0.02, outXZ1[1]];
              const footY1 = Math.min(w1[1] - depth - 0.35, fallbackFloorY);
              const foot1: Vec3Tuple = [
                outXZ1[0] + ox1 * 0.22,
                footY1,
                outXZ1[1] + oz1 * 0.22,
              ];
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                shoreE,
                midE,
                crest1,
                shore1,
                'oob',
                { offCourse: true }
              );
              // Top rock cap joining cliff-edge grass lip cleanly to overhanging river rock rim
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                midE,
                lipE,
                rimOut1,
                crest1,
                'oob',
                { offCourse: true }
              );
              // Solid outer cliff skirt sealing from cliff edge down to cliff foot
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                lipE,
                footE,
                foot1,
                rimOut1,
                'oob',
                { offCourse: true }
              );
              // Inland cliff-return seal tucked behind the cut cliff wall (extending 10 cm
              // outward past lipE into the adjacent intact cliff skirt so zero edge sliver shows!)
              const lipEOut: Vec3Tuple = [
                lipE[0] + oxE * 0.12,
                lipE[1] - 0.002,
                lipE[2] + ozE * 0.12,
              ];
              const foot0: Vec3Tuple = [
                outXZ0[0] + ox0 * 0.12,
                footYE,
                outXZ0[1] + oz0 * 0.12,
              ];
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                lip0,
                foot0,
                footE,
                lipE,
                'oob',
                { offCourse: true }
              );
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                lipE,
                lipEOut,
                footE,
                [lipE[0], footYE, lipE[2]],
                'oob',
                { offCourse: true }
              );
            }
            if (bankStyle === 'rock_wall') {
              const crest1: Vec3Tuple = [
                w1[0] + ox1 * 0.18,
                w1[1] + 0.06,
                w1[2] + oz1 * 0.18,
              ];
              outRockCurbs.push({
                p0: mid0,
                p1: crest1,
                out: [(ox0 + ox1) * 0.5, (oz0 + oz1) * 0.5],
                width: 0.12,
                height: rockH,
                material: 'stone',
                borderStyle: 'rock_wall',
                ownerId: spline.id,
              });
            }
          } else {
            // Segment 0 -> E overhangs the cliff; E -> 1 is inland
            const lip1: Vec3Tuple = [outXZ1[0], outY1, outXZ1[1]];
            const mid1: Vec3Tuple = [
              shore1[0] + (lip1[0] - shore1[0]) * wetFrac,
              shore1[1] + (lip1[1] - shore1[1]) * wetFrac,
              shore1[2] + (lip1[2] - shore1[2]) * wetFrac,
            ];
            if (1 - tEdge > 1e-3) {
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                shoreE,
                midE,
                mid1,
                shore1,
                'oob',
                { smoothSeam: true, offCourse: true }
              );
              emitSideQuad(
                outSurfaceTriangles,
                sideSign,
                midE,
                lipE,
                lip1,
                mid1,
                bankMat,
                { smoothSeam: true, offCourse: true }
              );
            }
            if (bankStyle !== 'none') {
              const crest0: Vec3Tuple = [
                w0[0] + ox0 * 0.18,
                w0[1] + 0.06,
                w0[2] + oz0 * 0.18,
              ];
              const rimOut0: Vec3Tuple = [outXZ0[0], w0[1] + 0.02, outXZ0[1]];
              const footY0 = Math.min(w0[1] - depth - 0.35, fallbackFloorY);
              const foot0: Vec3Tuple = [
                outXZ0[0] + ox0 * 0.22,
                footY0,
                outXZ0[1] + oz0 * 0.22,
              ];
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                shore0,
                crest0,
                midE,
                shoreE,
                'oob',
                { offCourse: true }
              );
              // Top rock cap joining overhanging river rock rim cleanly to cliff-edge grass lip
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                crest0,
                rimOut0,
                lipE,
                midE,
                'oob',
                { offCourse: true }
              );
              // Solid outer cliff skirt sealing from overhanging rim & cliff edge down to cliff foot
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                rimOut0,
                foot0,
                footE,
                lipE,
                'oob',
                { offCourse: true }
              );
              // Inland cliff-return seal tucked behind the cut cliff wall (extending 10 cm
              // outward past lipE into the adjacent intact cliff skirt so zero edge sliver shows!)
              const lipEOut: Vec3Tuple = [
                lipE[0] + oxE * 0.12,
                lipE[1] - 0.002,
                lipE[2] + ozE * 0.12,
              ];
              const foot1: Vec3Tuple = [
                outXZ1[0] + ox1 * 0.12,
                footYE,
                outXZ1[1] + oz1 * 0.12,
              ];
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                lipE,
                footE,
                foot1,
                lip1,
                'oob',
                { offCourse: true }
              );
              emitSideQuad(
                outSkirtTriangles,
                sideSign,
                lipEOut,
                lipE,
                [lipE[0], footYE, lipE[2]],
                footE,
                'oob',
                { offCourse: true }
              );
            }
            if (bankStyle === 'rock_wall') {
              const crest0: Vec3Tuple = [
                w0[0] + ox0 * 0.18,
                w0[1] + 0.06,
                w0[2] + oz0 * 0.18,
              ];
              outRockCurbs.push({
                p0: crest0,
                p1: mid1,
                out: [(ox0 + ox1) * 0.5, (oz0 + oz1) * 0.5],
                width: 0.12,
                height: rockH,
                material: 'stone',
                borderStyle: 'rock_wall',
                ownerId: spline.id,
              });
            }
          }
        } else if (hasGround) {
          // Elevated river channel resting on top of lower surrounding ground:
          // smooth raised containment crest sloping cleanly down to outer ground edge!
          const rimH = 0.11;
          const crestW = 0.18;
          const crest0: Vec3Tuple = [
            w0[0] + ox0 * crestW,
            w0[1] + rimH,
            w0[2] + oz0 * crestW,
          ];
          const crest1: Vec3Tuple = [
            w1[0] + ox1 * crestW,
            w1[1] + rimH,
            w1[2] + oz1 * crestW,
          ];
          const footY0 =
            g0 !== null
              ? g0
              : Math.min(w0[1] - depth - 0.35, fallbackFloorY);
          const footY1 =
            g1 !== null
              ? g1
              : Math.min(w1[1] - depth - 0.35, fallbackFloorY);
          const outer0: Vec3Tuple = [outXZ0[0], footY0, outXZ0[1]];
          const outer1: Vec3Tuple = [outXZ1[0], footY1, outXZ1[1]];

          emitSideQuad(
            outSkirtTriangles,
            sideSign,
            shore0,
            crest0,
            crest1,
            shore1,
            'oob',
            { offCourse: true }
          );
          emitSideQuad(
            outSurfaceTriangles,
            sideSign,
            crest0,
            outer0,
            outer1,
            crest1,
            bankMat,
            { offCourse: true }
          );

          if (bankStyle === 'rock_wall') {
            outRockCurbs.push({
              p0: crest0,
              p1: crest1,
              out: [(ox0 + ox1) * 0.5, (oz0 + oz1) * 0.5],
              width: 0.12,
              height: rockH,
              material: 'stone',
              borderStyle: 'rock_wall',
              ownerId: spline.id,
            });
          }
        } else if (bankStyle !== 'none') {
          // Overhanging past a cliff edge over open air / ocean:
          // solid cliff-rock containment rim with an upward-facing top cap welded at 0.000 mm
          // to adjacent waterfall gorges & cliff-crossing transitions, and a flared rock skirt!
          const crestW = 0.18;
          const crest0: Vec3Tuple = [
            w0[0] + ox0 * crestW,
            w0[1] + 0.06,
            w0[2] + oz0 * crestW,
          ];
          const crest1: Vec3Tuple = [
            w1[0] + ox1 * crestW,
            w1[1] + 0.06,
            w1[2] + oz1 * crestW,
          ];
          const rimOut0: Vec3Tuple = [outXZ0[0], w0[1] + 0.02, outXZ0[1]];
          const rimOut1: Vec3Tuple = [outXZ1[0], w1[1] + 0.02, outXZ1[1]];
          const footY0 = Math.min(w0[1] - depth - 0.35, fallbackFloorY);
          const footY1 = Math.min(w1[1] - depth - 0.35, fallbackFloorY);
          const foot0: Vec3Tuple = [
            outXZ0[0] + ox0 * 0.22,
            footY0,
            outXZ0[1] + oz0 * 0.22,
          ];
          const foot1: Vec3Tuple = [
            outXZ1[0] + ox1 * 0.22,
            footY1,
            outXZ1[1] + oz1 * 0.22,
          ];

          emitSideQuad(
            outSkirtTriangles,
            sideSign,
            shore0,
            crest0,
            crest1,
            shore1,
            'oob',
            { offCourse: true }
          );
          // Upward-facing rocky top cap
          emitSideQuad(
            outSkirtTriangles,
            sideSign,
            crest0,
            rimOut0,
            rimOut1,
            crest1,
            'oob',
            { offCourse: true }
          );
          // Outward-facing rocky cliff skirt (matches cliff rock material!)
          emitSideQuad(
            outSkirtTriangles,
            sideSign,
            rimOut0,
            foot0,
            foot1,
            rimOut1,
            'oob',
            { offCourse: true }
          );

          if (bankStyle === 'rock_wall') {
            outRockCurbs.push({
              p0: crest0,
              p1: crest1,
              out: [(ox0 + ox1) * 0.5, (oz0 + oz1) * 0.5],
              width: 0.12,
              height: rockH,
              material: 'stone',
              borderStyle: 'rock_wall',
              ownerId: spline.id,
            });
          }
        }
      };

      buildSmoothSideBank(-1);
      buildSmoothSideBank(1);
    }
  }

  flushWaterfall();

  // Build watertight, shared-vertex, craggy sculpted cliff-rock gorges for EVERY contiguous
  // waterfall span! Every adjacent row & column shares exact vertices (ZERO Venetian-blind slits!),
  // matches the exact top-surface cut polyline at 0.000 mm, hugs upper cliff rims cleanly with
  // zero gaps into hollow cliff interiors, and guarantees zero rock ever clips in front of water!
  const buildWatertightWaterfallGorge = (wfStartSeg: number, wfEndSeg: number) => {
    const startIdx = wfStartSeg;
    const endIdx = wfEndSeg + 1;
    const rawSpan = endIdx - startIdx + 1;
    if (rawSpan < 2) return;

    // Follow all waterfall curve frames closely (up to 10 rows, ALWAYS keeping startIdx,
    // startIdx+1, endIdx-1, endIdx!) so concave transitions at the waterfall base NEVER
    // form straight chords that bow forward in front of the falling water sheet!
    const rowSet = new Set<number>();
    rowSet.add(startIdx);
    rowSet.add(endIdx);
    if (rawSpan >= 3) {
      rowSet.add(startIdx + 1);
      rowSet.add(endIdx - 1);
    }
    const targetRows = Math.min(rawSpan, Math.max(6, Math.min(10, rawSpan)));
    for (let k = 0; k < targetRows; k++) {
      rowSet.add(
        startIdx + Math.round((k / (targetRows - 1)) * (endIdx - startIdx))
      );
    }
    const rowIndices = Array.from(rowSet).sort((a, b) => a - b);
    const rowCount = rowIndices.length;
    if (rowCount < 2) return;

    const fStart = frames[startIdx];
    const fEnd = frames[endIdx];
    const descending = fEnd.pos[1] <= fStart.pos[1];
    const rawFx = descending
      ? fEnd.pos[0] - fStart.pos[0]
      : fStart.pos[0] - fEnd.pos[0];
    const rawFz = descending
      ? fEnd.pos[2] - fStart.pos[2]
      : fStart.pos[2] - fEnd.pos[2];
    const fLen = detHypot(rawFx, rawFz) || 1;
    const wfFlowX = rawFx / fLen;
    const wfFlowZ = rawFz / fLen;

    const minWaterY = Math.min(fStart.pos[1], fEnd.pos[1]);
    const cliffFootY = Math.min(minWaterY - depth - 0.9, fallbackFloorY + 0.1);
    const baseRecess = Math.min(0.54, Math.max(0.36, depth * 0.92));

    // Smooth continuous per-row outward water-surface normal
    const rowNorms: Vec3Tuple[] = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
      const idx = rowIndices[r];
      const pPrev = frames[Math.max(0, idx - 1)].pos;
      const pNext = frames[Math.min(m - 1, idx + 1)].pos;
      const tx = pNext[0] - pPrev[0];
      const ty = pNext[1] - pPrev[1];
      const tz = pNext[2] - pPrev[2];
      const rx = frames[idx].right[0];
      const rz = frames[idx].right[1];
      let nx = -rz * ty;
      let ny = rz * tx - rx * tz;
      let nz = rx * ty;
      const nLen = detHypot(nx, ny, nz) || 1;
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
      if (nx * wfFlowX + nz * wfFlowZ < -0.1 && ny < 0.2) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      } else if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }
      rowNorms[r] = [nx, ny, nz];
    }

    // 6-column shared-vertex craggy cliff-face mesh:
    // col 0 / 5: Exact cliff rim matching the top-surface cut polyline `±(hw + 0.14)`
    //            (rising to intact upper-cliff lawn height wherever upper land exists!)
    // col 1 / 4: Craggy wet rock cheeks strictly behind the left/right edges of falling water
    // col 2 / 3: Irregular, stratified natural cliff rock face strictly behind the water
    const cols = 6;
    const grid: Vec3Tuple[][] = new Array(rowCount);
    const leftWing: Vec3Tuple[] = new Array(rowCount);
    const rightWing: Vec3Tuple[] = new Array(rowCount);
    const leftDeep: Vec3Tuple[] = new Array(rowCount);
    const rightDeep: Vec3Tuple[] = new Array(rowCount);
    const leftSkirtFoot: Vec3Tuple[] = new Array(rowCount);
    const rightSkirtFoot: Vec3Tuple[] = new Array(rowCount);
    const leftHasHigh: boolean[] = new Array(rowCount);
    const rightHasHigh: boolean[] = new Array(rowCount);

    const highIdx = descending ? startIdx : endIdx;
    const lowIdx = descending ? endIdx : startIdx;
    const sHigh = samples[highIdx];
    const sLow = samples[lowIdx];
    const lHighY = sHigh.lGroundY ?? sHigh.lWater[1] + 0.08;
    const rHighY = sHigh.rGroundY ?? sHigh.rWater[1] + 0.08;
    const lLowY = sLow.lGroundY ?? sLow.lWater[1] + 0.04;
    const rLowY = sLow.rGroundY ?? sLow.rWater[1] + 0.04;

    const enforceBehindWater = (
      pt: Vec3Tuple,
      idx: number,
      nrm: Vec3Tuple,
      minClearance: number
    ): Vec3Tuple => {
      let px = pt[0];
      let py = pt[1];
      let pz = pt[2];
      // Check against the current frame AND its immediate neighbors so concave waterfall
      // curves NEVER allow a rock vertex or chord to poke through the water curtain!
      const checkStart = Math.max(startIdx, idx - 1);
      const checkEnd = Math.min(endIdx, idx + 1);
      for (let k = checkStart; k <= checkEnd; k++) {
        const wf = frames[k];
        const signedDist =
          (px - wf.pos[0]) * nrm[0] +
          (py - wf.pos[1]) * nrm[1] +
          (pz - wf.pos[2]) * nrm[2];
        if (signedDist > -minClearance) {
          const push = signedDist + minClearance;
          px -= nrm[0] * push;
          py -= nrm[1] * push;
          pz -= nrm[2] * push;
        }
      }
      return [px, py, pz];
    };

    for (let r = 0; r < rowCount; r++) {
      const idx = rowIndices[r];
      const f = frames[idx];
      const s = samples[idx];
      const nrm = rowNorms[r];
      const hw = f.width * 0.5;
      const isEndpoint = r === 0 || r === rowCount - 1;

      const hSpan = Math.max(0.1, Math.abs(fStart.pos[1] - fEnd.pos[1]));
      const topY = Math.max(fStart.pos[1], fEnd.pos[1]);
      const vDown = Math.max(0, Math.min(1, (topY - f.pos[1]) / hSpan));

      const row: Vec3Tuple[] = new Array(cols);

      if (isEndpoint) {
        // EXACT 0.000 mm vertex weld to adjacent flat river segment's banks & riverbed!
        const lLipY = s.lGroundY !== null ? s.lOuterY : s.lWater[1] + 0.02;
        const rLipY = s.rGroundY !== null ? s.rOuterY : s.rWater[1] + 0.02;
        const lMid: Vec3Tuple = [
          s.lWater[0] + (s.lOuterXZ[0] - s.lWater[0]) * 0.26,
          s.lWater[1] - 0.015 + (lLipY - (s.lWater[1] - 0.015)) * 0.26,
          s.lWater[2] + (s.lOuterXZ[1] - s.lWater[2]) * 0.26,
        ];
        const rMid: Vec3Tuple = [
          s.rWater[0] + (s.rOuterXZ[0] - s.rWater[0]) * 0.26,
          s.rWater[1] - 0.015 + (rLipY - (s.rWater[1] - 0.015)) * 0.26,
          s.rWater[2] + (s.rOuterXZ[1] - s.rWater[2]) * 0.26,
        ];
        row[0] = [s.lOuterXZ[0], lLipY, s.lOuterXZ[1]];
        row[1] =
          s.lGroundY === null && bankStyle !== 'none'
            ? [
                s.lWater[0] - f.right[0] * 0.18,
                s.lWater[1] + 0.06,
                s.lWater[2] - f.right[1] * 0.18,
              ]
            : [
                s.lWater[0] * 0.6 + lMid[0] * 0.4,
                s.lWater[1] - 0.05,
                s.lWater[2] * 0.6 + lMid[2] * 0.4,
              ];
        row[2] = [
          s.lBed[0] + (s.rBed[0] - s.lBed[0]) * 0.24,
          s.lBed[1],
          s.lBed[2] + (s.rBed[2] - s.lBed[2]) * 0.24,
        ];
        row[3] = [
          s.lBed[0] + (s.rBed[0] - s.lBed[0]) * 0.76,
          s.rBed[1],
          s.lBed[2] + (s.rBed[2] - s.lBed[2]) * 0.76,
        ];
        row[4] =
          s.rGroundY === null && bankStyle !== 'none'
            ? [
                s.rWater[0] + f.right[0] * 0.18,
                s.rWater[1] + 0.06,
                s.rWater[2] + f.right[1] * 0.18,
              ]
            : [
                s.rWater[0] * 0.6 + rMid[0] * 0.4,
                s.rWater[1] - 0.05,
                s.rWater[2] * 0.6 + rMid[2] * 0.4,
              ];
        row[5] = [s.rOuterXZ[0], rLipY, s.rOuterXZ[1]];
        leftHasHigh[r] = idx === highIdx && s.lGroundY !== null;
        rightHasHigh[r] = idx === highIdx && s.rGroundY !== null;
      } else {
        const uCoords = [-1.0, -0.5, -0.17, 0.17, 0.5, 1.0];
        const rimW = hw + 0.14;

        for (let c = 0; c < cols; c++) {
          const isOuter = c === 0 || c === 5;
          const isEdge = c === 1 || c === 4;
          // Coarse organic spatial noise so adjacent rows form bold natural rock strata
          // instead of uniform striped ladder bands!
          const strataBlockY = Math.round(f.pos[1] * 2.4) * 0.42;
          const seedA = detHash(
            f.pos[0] * 1.3 + c * 4.7,
            strataBlockY * 2.9 + c * 1.1,
            f.pos[2] * 1.4 - c * 3.1
          );
          const seedB = detHash(
            f.pos[2] * 2.3 - c * 2.9,
            f.pos[1] * 1.8 + c * 1.7,
            f.pos[0] * 2.1
          );
          const seedC = detHash(
            c * 7.3 + Math.floor(r * 0.5) * 5.1,
            f.pos[1] * 2.2,
            f.pos[0] + f.pos[2]
          );

          if (isOuter) {
            const sign = c === 0 ? -1 : 1;
            const highY = sign < 0 ? lHighY : rHighY;
            const lowY = sign < 0 ? lLowY : rLowY;
            const rimX = f.pos[0] + f.right[0] * sign * rimW;
            const rimZ = f.pos[2] + f.right[1] * sign * rimW;

            // Check if the upper island/cliff top STILL exists right beside this row!
            // If yes, lock the waterfall's cliff rim straight up to that intact upper cliff
            // edge -> ZERO see-through gap into the hollow cliff interior!
            const probeX = f.pos[0] + f.right[0] * sign * (rimW + 0.18);
            const probeZ = f.pos[2] + f.right[1] * sign * (rimW + 0.18);
            const gHigh =
              sampleGroundY(rimX, rimZ, highY, -0.45, 0.45) ??
              sampleGroundY(probeX, probeZ, highY, -0.45, 0.45);
            if (sign < 0) leftHasHigh[r] = gHigh !== null;
            else rightHasHigh[r] = gHigh !== null;

            let targetY: number;
            if (gHigh !== null) {
              targetY = gHigh - 0.004;
            } else {
              const smoothV = vDown * vDown * (3 - 2 * vDown);
              const endFade = detSin(vDown * Math.PI);
              targetY =
                highY +
                (lowY - highY) * smoothV +
                (seedC - 0.5) * 0.14 * endFade;
              targetY = Math.max(f.pos[1] - 0.08, Math.min(highY - 0.02, targetY));
            }
            row[c] = [rimX, targetY, rimZ];
          } else if (isEdge) {
            const sign = c === 1 ? -1 : 1;
            // Craggy wet rock cheek hugging the falling water edge (strictly behind water!)
            const edgeRecess = 0.24 + seedA * 0.22;
            const edgeLat = hw + 0.05 + seedB * 0.08;
            const rawEdge: Vec3Tuple = [
              f.pos[0] + f.right[0] * sign * edgeLat - nrm[0] * edgeRecess,
              f.pos[1] - nrm[1] * edgeRecess + (seedC - 0.5) * 0.08,
              f.pos[2] + f.right[1] * sign * edgeLat - nrm[2] * edgeRecess,
            ];
            row[c] = enforceBehindWater(rawEdge, idx, nrm, 0.2);
          } else {
            // Bold, irregular, natural craggy cliff rock face behind the falling water!
            const ledgeWave = Math.abs(
              detSin(f.pos[1] * 3.1 + c * 2.4 + f.pos[0] * 0.9)
            );
            const overhang = detSin(f.pos[1] * 5.2 - c * 1.9 + seedB * 2.0);
            const cragDepth =
              baseRecess * (0.68 + 0.65 * seedA + 0.48 * ledgeWave) +
              Math.max(0, overhang) * 0.14;
            const lat = uCoords[c] * f.width + (seedB - 0.5) * 0.34;
            const vertJitter = (seedC - 0.5) * 0.14;
            const rawRock: Vec3Tuple = [
              f.pos[0] + f.right[0] * lat - nrm[0] * cragDepth,
              f.pos[1] - nrm[1] * cragDepth + vertJitter,
              f.pos[2] + f.right[1] * lat - nrm[2] * cragDepth,
            ];
            row[c] = enforceBehindWater(rawRock, idx, nrm, 0.24);
          }
        }
      }

      grid[r] = row;

      // Watertight outer cliff wings extending laterally into the adjacent intact cliff walls
      // (tucked 4 cm under intact upper grass so ZERO Z-fighting and ZERO gaps, and keeping a
      // smooth continuous total lateral profile across interior rows AND endpoint rows!)
      const isHighRow = idx === highIdx;
      const lWingDrop = leftHasHigh[r] ? 0.04 : isHighRow ? 0.03 : 0.06;
      const rWingDrop = rightHasHigh[r] ? 0.04 : isHighRow ? 0.03 : 0.06;
      const rowOuterLat = isEndpoint ? hw + RIVER_BANK_WIDTH : hw + 0.14;
      const lTargetLat = leftHasHigh[r]
        ? hw + 0.96
        : isHighRow
          ? hw + RIVER_BANK_WIDTH + 0.02
          : hw + 0.38 + (1 - vDown) * 0.24;
      const rTargetLat = rightHasHigh[r]
        ? hw + 0.96
        : isHighRow
          ? hw + RIVER_BANK_WIDTH + 0.02
          : hw + 0.38 + (1 - vDown) * 0.24;
      const lWingW = Math.max(0.02, lTargetLat - rowOuterLat);
      const rWingW = Math.max(0.02, rTargetLat - rowOuterLat);
      const wingBack =
        leftHasHigh[r] || rightHasHigh[r] ? 0.25 : isHighRow ? 0.14 : 0.32;
      leftWing[r] = [
        row[0][0] - f.right[0] * lWingW - wfFlowX * wingBack,
        row[0][1] - lWingDrop,
        row[0][2] - f.right[1] * lWingW - wfFlowZ * wingBack,
      ];
      rightWing[r] = [
        row[5][0] + f.right[0] * rWingW - wfFlowX * wingBack,
        row[5][1] - rWingDrop,
        row[5][2] + f.right[1] * rWingW - wfFlowZ * wingBack,
      ];

      // Deep cliff-return walls tucked 1.8 m back inside the cliff body on left & right.
      // When the cliff wall sits directly beside the crest (`hasHigh`), keep deep return tucked
      // 4 cm under intact grass; when the river overhangs past the cliff (`!hasHigh`), keep the
      // deep return flush with/slightly below the rim so it never protrudes as a raised fin!
      const backDist = 1.8;
      const resolveDeepY = (
        wingPt: Vec3Tuple,
        rimY: number,
        hasHigh: boolean,
        refHighY: number
      ): number => {
        if (!isHighRow) return wingPt[1];
        if (!hasHigh) return Math.min(wingPt[1], rimY - 0.03);
        for (const d of [0.55, 1.15, backDist]) {
          const gx = wingPt[0] - wfFlowX * d;
          const gz = wingPt[2] - wfFlowZ * d;
          const g = sampleGroundY(gx, gz, refHighY, -0.45, 0.55);
          if (g !== null) {
            return Math.max(wingPt[1], g - 0.035);
          }
        }
        return wingPt[1];
      };
      const lDeepY = resolveDeepY(leftWing[r], row[0][1], leftHasHigh[r], lHighY);
      const rDeepY = resolveDeepY(rightWing[r], row[5][1], rightHasHigh[r], rHighY);
      const lDeepInward = isHighRow && !leftHasHigh[r] ? 0.14 : 0;
      const rDeepInward = isHighRow && !rightHasHigh[r] ? 0.14 : 0;
      leftDeep[r] = [
        leftWing[r][0] + f.right[0] * lDeepInward - wfFlowX * backDist,
        lDeepY,
        leftWing[r][2] + f.right[1] * lDeepInward - wfFlowZ * backDist,
      ];
      rightDeep[r] = [
        rightWing[r][0] - f.right[0] * rDeepInward - wfFlowX * backDist,
        rDeepY,
        rightWing[r][2] - f.right[1] * rDeepInward - wfFlowZ * backDist,
      ];

      // Flared cliff foot grounding both gorge flanks solidly into the island base
      leftSkirtFoot[r] = [
        leftWing[r][0] - f.right[0] * 0.24 - wfFlowX * 0.24,
        cliffFootY,
        leftWing[r][2] - f.right[1] * 0.24 - wfFlowZ * 0.24,
      ];
      rightSkirtFoot[r] = [
        rightWing[r][0] + f.right[0] * 0.24 - wfFlowX * 0.24,
        cliffFootY,
        rightWing[r][2] + f.right[1] * 0.24 - wfFlowZ * 0.24,
      ];
    }

    // Orientation-guaranteed quad emitter so both descending AND ascending river splines
    // ALWAYS face outward/upward (never backface-culled from above, even on warped quads!)
    const pushOrientedSkirtTri = (
      a: Vec3Tuple,
      b: Vec3Tuple,
      c: Vec3Tuple,
      desiredDir: Vec3Tuple
    ) => {
      const n = computeTriNormal(a, b, c);
      const dot =
        n[0] * desiredDir[0] + n[1] * desiredDir[1] + n[2] * desiredDir[2];
      if (dot >= 0) {
        pushTri(outSkirtTriangles, a, b, c, 'oob', { offCourse: true });
      } else {
        pushTri(outSkirtTriangles, a, c, b, 'oob', { offCourse: true });
      }
    };
    const pushOrientedSkirtQuad = (
      a: Vec3Tuple,
      b: Vec3Tuple,
      c: Vec3Tuple,
      d: Vec3Tuple,
      desiredDir: Vec3Tuple
    ) => {
      pushOrientedSkirtTri(a, b, c, desiredDir);
      pushOrientedSkirtTri(a, c, d, desiredDir);
    };

    // Emit watertight shared-vertex craggy cliff rock face & gorge walls
    for (let r = 0; r < rowCount - 1; r++) {
      const rowA = grid[r];
      const rowB = grid[r + 1];
      const fMid = frames[rowIndices[r]];
      const rx = fMid.right[0];
      const rz = fMid.right[1];
      for (let c = 0; c < cols - 1; c++) {
        const p00 = rowA[c];
        const p10 = rowA[c + 1];
        const p11 = rowB[c + 1];
        const p01 = rowB[c];
        // Irregular diagonal split pattern so flat-shaded rock triangles look like natural cliff facets
        const diagFlip =
          detHash(p00[0] + c * 3.1, p00[1] + r * 5.7, p00[2]) > 0.5;
        if (diagFlip) {
          pushTri(outSkirtTriangles, p00, p10, p11, 'oob', { offCourse: true });
          pushTri(outSkirtTriangles, p00, p11, p01, 'oob', { offCourse: true });
        } else {
          pushTri(outSkirtTriangles, p00, p10, p01, 'oob', { offCourse: true });
          pushTri(outSkirtTriangles, p10, p11, p01, 'oob', { offCourse: true });
        }
      }

      // Watertight lateral cliff wings tying the rim (col 0 / col 5) solidly into adjacent cliffs
      pushOrientedSkirtQuad(
        leftWing[r],
        rowA[0],
        rowB[0],
        leftWing[r + 1],
        [-rx * 0.45 + wfFlowX * 0.45, 0.95, -rz * 0.45 + wfFlowZ * 0.45]
      );
      pushOrientedSkirtQuad(
        rowA[5],
        rightWing[r],
        rightWing[r + 1],
        rowB[5],
        [rx * 0.45 + wfFlowX * 0.45, 0.95, rz * 0.45 + wfFlowZ * 0.45]
      );

      // Continuous watertight side-return cliff enclosures tucked deep into left & right cliffs
      pushOrientedSkirtQuad(
        leftDeep[r],
        leftWing[r],
        leftWing[r + 1],
        leftDeep[r + 1],
        [-rx, 0.65, -rz]
      );
      pushOrientedSkirtQuad(
        rightWing[r],
        rightDeep[r],
        rightDeep[r + 1],
        rightWing[r + 1],
        [rx, 0.65, rz]
      );

      // Continuous watertight vertical cliff flanks anchoring the gorge down to the island base
      pushOrientedSkirtQuad(
        leftWing[r],
        leftWing[r + 1],
        leftSkirtFoot[r + 1],
        leftSkirtFoot[r],
        [-rx + wfFlowX * 0.35, 0.15, -rz + wfFlowZ * 0.35]
      );
      pushOrientedSkirtQuad(
        rightWing[r + 1],
        rightWing[r],
        rightSkirtFoot[r],
        rightSkirtFoot[r + 1],
        [rx + wfFlowX * 0.35, 0.15, rz + wfFlowZ * 0.35]
      );

      // Deep vertical back-wing enclosures so oblique views past the cliff corner never see hollow space!
      pushOrientedSkirtQuad(
        leftDeep[r],
        leftDeep[r + 1],
        [leftDeep[r + 1][0], cliffFootY, leftDeep[r + 1][2]],
        [leftDeep[r][0], cliffFootY, leftDeep[r][2]],
        [-rx, 0.1, -rz]
      );
      pushOrientedSkirtQuad(
        rightDeep[r + 1],
        rightDeep[r],
        [rightDeep[r][0], cliffFootY, rightDeep[r][2]],
        [rightDeep[r + 1][0], cliffFootY, rightDeep[r + 1][2]],
        [rx, 0.1, rz]
      );
    }

    // Watertight UPWARD-FACING TOP CAPPING FACES at the waterfall crest joining the added
    // left & right waterfall rock walls cleanly back to the base cliff wall behind them!
    const highRowIdx = descending ? 0 : rowCount - 1;
    const lowRowIdx = descending ? rowCount - 1 : 0;
    const highRow = grid[highRowIdx];
    const highF = frames[highIdx];
    const capBackDist = 1.8;
    const lBackInward = leftHasHigh[highRowIdx] ? 0 : 0.35;
    const rBackInward = rightHasHigh[highRowIdx] ? 0 : 0.35;
    const lCapRim = highRow[0];
    const lCapWing = leftWing[highRowIdx];
    const lCapDeep = leftDeep[highRowIdx];
    const lCapBack: Vec3Tuple = [
      lCapRim[0] + highF.right[0] * lBackInward - wfFlowX * capBackDist,
      lCapRim[1] - 0.02,
      lCapRim[2] + highF.right[1] * lBackInward - wfFlowZ * capBackDist,
    ];
    pushOrientedSkirtQuad(lCapRim, lCapWing, lCapDeep, lCapBack, [0, 1, 0]);
    // Also seal vertical side of the top buttress from leftWing -> leftDeep down to cliffFootY
    pushOrientedSkirtQuad(
      lCapWing,
      lCapDeep,
      [lCapDeep[0], cliffFootY, lCapDeep[2]],
      leftSkirtFoot[highRowIdx],
      [-highF.right[0], 0.1, -highF.right[1]]
    );

    const rCapRim = highRow[5];
    const rCapWing = rightWing[highRowIdx];
    const rCapDeep = rightDeep[highRowIdx];
    const rCapBack: Vec3Tuple = [
      rCapRim[0] - highF.right[0] * rBackInward - wfFlowX * capBackDist,
      rCapRim[1] - 0.02,
      rCapRim[2] - highF.right[1] * rBackInward - wfFlowZ * capBackDist,
    ];
    pushOrientedSkirtQuad(rCapRim, rCapBack, rCapDeep, rCapWing, [0, 1, 0]);
    pushOrientedSkirtQuad(
      rCapDeep,
      rCapWing,
      rightSkirtFoot[highRowIdx],
      [rCapDeep[0], cliffFootY, rCapDeep[2]],
      [highF.right[0], 0.1, highF.right[1]]
    );

    // Seal bottom base & crest curtain across ALL columns (including sloped bank wings c=0 & c=4!)
    // down into cliffFootY so zero gaps exist beneath upper/lower riverbanks or waterfall base!
    const sealEdgeRow = (
      row: Vec3Tuple[],
      lW: Vec3Tuple,
      rW: Vec3Tuple,
      outDir: Vec3Tuple
    ) => {
      for (let c = 0; c < cols - 1; c++) {
        pushOrientedSkirtQuad(
          row[c],
          row[c + 1],
          [row[c + 1][0], cliffFootY, row[c + 1][2]],
          [row[c][0], cliffFootY, row[c][2]],
          outDir
        );
      }
      pushOrientedSkirtQuad(
        lW,
        row[0],
        [row[0][0], cliffFootY, row[0][2]],
        [lW[0], cliffFootY, lW[2]],
        outDir
      );
      pushOrientedSkirtQuad(
        row[5],
        rW,
        [rW[0], cliffFootY, rW[2]],
        [row[5][0], cliffFootY, row[5][2]],
        outDir
      );
    };
    sealEdgeRow(
      grid[lowRowIdx],
      leftWing[lowRowIdx],
      rightWing[lowRowIdx],
      [wfFlowX, 0, wfFlowZ]
    );
    sealEdgeRow(
      highRow,
      leftWing[highRowIdx],
      rightWing[highRowIdx],
      [wfFlowX, 0, wfFlowZ]
    );

    if (bankStyle === 'rock_wall') {
      for (const side of [-1, 1] as const) {
        const anchor = side < 0 ? highRow[1] : highRow[4];
        appendStylizedBoulder(
          outSurfaceTriangles,
          anchor[0] + highF.right[0] * side * 0.18,
          anchor[1] - 0.04,
          anchor[2] + highF.right[1] * side * 0.18,
          rockH * 0.95,
          rockH * 1.15,
          rockH * 0.85,
          detAtan2(wfFlowX, wfFlowZ) + side * 0.4,
          'stone'
        );
      }
    }
  };

  let wfRunStart = -1;
  for (let i = 0; i < m - 1; i++) {
    if (flowProfile[i].isWaterfall) {
      if (wfRunStart < 0) wfRunStart = i;
    } else if (wfRunStart >= 0) {
      buildWatertightWaterfallGorge(wfRunStart, i - 1);
      wfRunStart = -1;
    }
  }
  if (wfRunStart >= 0) {
    buildWatertightWaterfallGorge(wfRunStart, m - 2);
  }

  // Build ordered downstream flow polyline for animated translucent white flow lines!
  const anyFlowing = flowProfile.some((fp) => fp.flowSign !== 0 && fp.flowSpeed > 0.08);
  if (anyFlowing && !isIce) {
    // Determine primary downstream order along frames
    const forwardVotes = flowProfile.reduce(
      (acc, fp) => acc + (fp.flowSign > 0 ? 1 : fp.flowSign < 0 ? -1 : 0),
      0
    );
    const reverseOrder = forwardVotes < 0;
    const flowPts: RiverFlowPathPoint[] = [];
    let cumS = 0;

    for (let k = 0; k < m; k++) {
      const idx = reverseOrder ? m - 1 - k : k;
      const f = frames[idx];
      const segA = Math.max(0, Math.min(m - 2, idx - 1));
      const segB = Math.max(0, Math.min(m - 2, idx));
      const speed = (flowProfile[segA].flowSpeed + flowProfile[segB].flowSpeed) * 0.5;
      const isWf = flowProfile[segA].isWaterfall || flowProfile[segB].isWaterfall;

      if (k > 0) {
        const prev = flowPts[k - 1].pos;
        cumS += detHypot(
          f.pos[0] - prev[0],
          f.pos[1] - prev[1],
          f.pos[2] - prev[2]
        );
      }

      // Compute outward water-surface normal at this frame so flow ribbons float cleanly above water
      const nextIdx = Math.min(m - 1, idx + 1);
      const prevIdx = Math.max(0, idx - 1);
      const tx = frames[nextIdx].pos[0] - frames[prevIdx].pos[0];
      const ty = frames[nextIdx].pos[1] - frames[prevIdx].pos[1];
      const tz = frames[nextIdx].pos[2] - frames[prevIdx].pos[2];
      const rx = f.right[0];
      const rz = f.right[1];
      // Surface normal = right × tangent (pointing upward/outward from water face)
      let nx = -rz * ty;
      let ny = rz * tx - rx * tz;
      let nz = rx * ty;
      const nLen = detHypot(nx, ny, nz) || 1;
      nx /= nLen;
      ny /= nLen;
      nz /= nLen;
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }

      flowPts.push({
        pos: [f.pos[0], f.pos[1], f.pos[2]],
        right: [f.right[0], f.right[1]],
        normal: [nx, ny, nz],
        width: f.width,
        flowSpeed: speed,
        isWaterfall: isWf,
        s: cumS,
      });
    }

    if (cumS > 0.3) {
      outVisuals.flowPaths.push({
        points: flowPts,
        totalLength: cumS,
        ...(liquidKind === 'lava' ? { material: 'lava' as const } : {}),
      });
    }
  }

  // Smooth sloped inland headwater/outlet bank caps when a river starts or ends inside dry land
  // (never across open ocean outlets, pond mouths, or waterfall exits!)
  const emitInlandEndCap = (idx: number, isEnd: boolean) => {
    const s = samples[idx];
    const hasG = s.lGroundY !== null || s.rGroundY !== null;
    if (!hasG) return;
    const gY =
      s.lGroundY !== null && s.rGroundY !== null
        ? (s.lGroundY + s.rGroundY) * 0.5
        : (s.lGroundY ?? s.rGroundY ?? s.lWater[1]);
    const lLip: Vec3Tuple = [s.lOuterXZ[0], s.lGroundY ?? gY, s.lOuterXZ[1]];
    const rLip: Vec3Tuple = [s.rOuterXZ[0], s.rGroundY ?? gY, s.rOuterXZ[1]];
    const bankMat: SurfaceMaterialId =
      bankStyle === 'rock_wall' ? 'stone' : 'rough';
    if (!isEnd) {
      pushQuad(outSkirtTriangles, s.lBed, s.rBed, s.rWater, s.lWater, 'oob', {
        offCourse: true,
      });
      if (gY > s.lWater[1] + 0.01) {
        pushQuad(outSurfaceTriangles, s.lWater, s.rWater, rLip, lLip, bankMat, {
          offCourse: true,
        });
      }
    } else {
      pushQuad(outSkirtTriangles, s.rBed, s.lBed, s.lWater, s.rWater, 'oob', {
        offCourse: true,
      });
      if (gY > s.lWater[1] + 0.01) {
        pushQuad(outSurfaceTriangles, s.rWater, s.lWater, lLip, rLip, bankMat, {
          offCourse: true,
        });
      }
    }
  };

  if (!spline.closed) {
    if (!connectedStartPond && !firstSegWasWaterfall) {
      emitInlandEndCap(0, false);
    }
    if (!connectedEndPond && !lastSegWasWaterfall) {
      emitInlandEndCap(m - 1, true);
    }
  }

  // Trim any above-waterline river bank triangles that poke inside a connected pond's water basin
  // (keeps angled river-to-pond mouths 100% free of overhanging grass/dirt!)
  if (connectedPonds && connectedPonds.length > 0) {
    const pondCutCells: ConvexCutCell2D[] = [];
    for (const cp of connectedPonds) {
      pushConvexPolygonCutCells2D(
        pondCutCells,
        cp.pts,
        cp.waterY - 0.08,
        cp.waterY + 1.25
      );
    }
    if (pondCutCells.length > 0) {
      const addedSurf = outSurfaceTriangles.splice(startSurfIdx);
      const waterSurf: PhysicsTriangle[] = [];
      const bankSurf: PhysicsTriangle[] = [];
      for (const t of addedSurf) {
        if (
          t.material === 'water' ||
          t.material === 'ice' ||
          t.material === 'lava'
        ) {
          waterSurf.push(t);
        } else {
          bankSurf.push(t);
        }
      }
      outSurfaceTriangles.push(
        ...waterSurf,
        ...subtractCutCellsFromTriangles(bankSurf, pondCutCells)
      );

      const addedSkirt = outSkirtTriangles.splice(startSkirtIdx);
      outSkirtTriangles.push(
        ...subtractCutCellsFromTriangles(addedSkirt, pondCutCells)
      );
    }
  }
}

/**
 * Resolves River <-> Pond connections (matching fairway-to-green joining):
 * snaps river endpoints near/inside a pond to the pond's water level (when within
 * `0.38 m` vertically; higher drops remain waterfalls plunging into the pond!),
 * smoothly extends angled mouths cleanly across the pond boundary, and records exact
 * river channel cut cells on each connected pond.
 */
export function resolveRiverPondConnections(
  riverSplines: readonly SplineTrack[],
  riverFramesById: Map<string, RiverSampleFrame[]>,
  pondPolys: readonly PolygonSurface[],
  pondPerimeters: Map<string, Array<{ x: number; z: number }>>
): {
  openingsByPondId: Map<string, PondOpeningSpec[]>;
  connectedEndsByRiverId: Map<
    string,
    {
      start: boolean;
      end: boolean;
      ponds: Array<{ pts: Array<{ x: number; z: number }>; waterY: number }>;
    }
  >;
} {
  const openingsByPondId = new Map<string, PondOpeningSpec[]>();
  const connectedEndsByRiverId = new Map<
    string,
    {
      start: boolean;
      end: boolean;
      ponds: Array<{ pts: Array<{ x: number; z: number }>; waterY: number }>;
    }
  >();

  for (const riv of riverSplines) {
    const frames = riverFramesById.get(riv.id);
    if (!frames || frames.length < 2) continue;
    let startConn = false;
    let endConn = false;
    const connectedPonds: Array<{
      pts: Array<{ x: number; z: number }>;
      waterY: number;
    }> = [];

    const tryEnd = (isStart: boolean): boolean => {
      const endIdx = isStart ? 0 : frames.length - 1;
      const adjIdx = isStart ? 1 : frames.length - 2;
      const f = frames[endIdx];
      const fAdj = frames[adjIdx];
      const ex = f.pos[0];
      const ey = f.pos[1];
      const ez = f.pos[2];

      for (const pond of pondPolys) {
        const pts = pondPerimeters.get(pond.id);
        if (!pts || pts.length < 3) continue;
        const inside = pointInPolyXZ(ex, ez, pts);
        const edgeDist = distToPolygonEdgeXZ(ex, ez, pts);
        if (!inside && edgeDist > 0.95) continue;

        const pondY = pond.position[1];
        if (Math.abs(ey - pondY) <= 0.38) {
          const blendSteps = Math.min(3, Math.floor(frames.length / 2));
          for (let k = 0; k < blendSteps; k++) {
            const idx = isStart ? k : frames.length - 1 - k;
            const w = 1 - k / blendSteps;
            frames[idx].pos = [
              frames[idx].pos[0],
              frames[idx].pos[1] + (pondY - frames[idx].pos[1]) * w,
              frames[idx].pos[2],
            ];
          }

          // Direction pointing from river into pond
          const dx = f.pos[0] - fAdj.pos[0];
          const dz = f.pos[2] - fAdj.pos[2];
          const dLen = detHypot(dx, dz) || 1;
          const dirX = dx / dLen;
          const dirZ = dz / dLen;
          const hw = f.width * 0.5;

          // If either water corner of an angled mouth sits outside the pond perimeter,
          // extend one flush frame slightly inside the pond so the water sheets join
          // across the full channel width with ZERO corner notch!
          const lIn = pointInPolyXZ(
            f.pos[0] - f.right[0] * hw,
            f.pos[2] - f.right[1] * hw,
            pts
          );
          const rIn = pointInPolyXZ(
            f.pos[0] + f.right[0] * hw,
            f.pos[2] + f.right[1] * hw,
            pts
          );
          if (!lIn || !rIn) {
            let extDist = 0;
            const maxExt = Math.min(1.6, edgeDist + hw + 0.45);
            for (let step = 0.25; step <= maxExt; step += 0.2) {
              const tx = f.pos[0] + dirX * step;
              const tz = f.pos[2] + dirZ * step;
              const cIn = pointInPolyXZ(tx, tz, pts);
              const clIn = pointInPolyXZ(
                tx - f.right[0] * hw,
                tz - f.right[1] * hw,
                pts
              );
              const crIn = pointInPolyXZ(
                tx + f.right[0] * hw,
                tz + f.right[1] * hw,
                pts
              );
              if (cIn) extDist = step;
              if (clIn && crIn) {
                extDist = step;
                break;
              }
            }
            if (extDist > 0.05) {
              const extFrame: RiverSampleFrame = {
                pos: [
                  f.pos[0] + dirX * extDist,
                  pondY,
                  f.pos[2] + dirZ * extDist,
                ],
                tangent: [f.tangent[0], 0, f.tangent[2]],
                right: [f.right[0], f.right[1]],
                width: f.width,
              };
              if (isStart) {
                frames.unshift(extFrame);
              } else {
                frames.push(extFrame);
              }
            }
          }

          // Build exact water-channel cut cells (±hw) for the last few segments entering the pond
          // so `buildPondGeometry` clips its banks cleanly against the exact river channel!
          const channelCutCells: ConvexCutCell2D[] = [];
          const segLimit = Math.min(6, frames.length - 1);
          for (let s = 0; s < segLimit; s++) {
            const idx0 = isStart ? s : frames.length - 1 - s;
            const idx1 = isStart ? s + 1 : frames.length - 2 - s;
            const fa = frames[idx0];
            const fb = frames[idx1];
            const wa = fa.width * 0.5 + 0.01;
            const wb = fb.width * 0.5 + 0.01;
            const l0: [number, number] = [
              fa.pos[0] - fa.right[0] * wa,
              fa.pos[2] - fa.right[1] * wa,
            ];
            const r0: [number, number] = [
              fa.pos[0] + fa.right[0] * wa,
              fa.pos[2] + fa.right[1] * wa,
            ];
            const l1: [number, number] = [
              fb.pos[0] - fb.right[0] * wb,
              fb.pos[2] - fb.right[1] * wb,
            ];
            const r1: [number, number] = [
              fb.pos[0] + fb.right[0] * wb,
              fb.pos[2] + fb.right[1] * wb,
            ];
            pushConvexQuadCutCell2D(
              channelCutCells,
              l0,
              r0,
              r1,
              l1,
              pondY - 0.08,
              pondY + 1.25
            );
          }

          let list = openingsByPondId.get(pond.id);
          if (!list) {
            list = [];
            openingsByPondId.set(pond.id, list);
          }
          list.push({
            centerXZ: [ex, ez],
            halfWidth: f.width * 0.55,
            waterY: pondY,
            dirXZ: [dirX, dirZ],
            channelCutCells,
          });
          connectedPonds.push({ pts, waterY: pondY });
          return true;
        }
      }
      return false;
    };

    if (!riv.closed) {
      startConn = tryEnd(true);
      endConn = tryEnd(false);
    }
    connectedEndsByRiverId.set(riv.id, {
      start: startConn,
      end: endConn,
      ponds: connectedPonds,
    });
  }

  return { openingsByPondId, connectedEndsByRiverId };
}
