import { detHypot, detPow } from '../core/det-math.ts';
import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import type { WallOpening } from './schema.ts';
import type { PipeMouthJoinSpec } from './freeform-geometry.ts';
import {
  addEdgeSkirt,
  computeNormal,
  pushCurbSegment,
  pushTri,
  type CurbSegment,
} from './modular-pieces.ts';

/**
 * Surface & border metadata for a course owner (piece, spline, or polygon),
 * used by `'ledge'` spline mouths so extended ledges match the connected parent!
 */
export interface OwnerSurfaceMeta {
  surface: SurfaceMaterialId;
  thickness: number;
  bumperMaterial: SurfaceMaterialId;
  bumperWidth: number;
  bumperHeight: number;
}

/**
 * Standardized open (uncapped) end of a modular piece or spline track.
 * `outDir` always points OUTWARD away from the segment's body.
 * `leftPt` is on the `+left(outDir) = (outZ, -outX)` side; `rightPt` is opposite.
 */
export interface OpenTrackEnd {
  ownerId: string;
  center: Vec3Tuple;
  outDir: [number, number];
  width: number;
  leftPt: Vec3Tuple;
  rightPt: Vec3Tuple;
  hasLeftWall: boolean;
  hasRightWall: boolean;
  surface: SurfaceMaterialId;
  bumperMaterial: SurfaceMaterialId;
  bumperWidth: number;
  bumperHeight: number;
  thickness: number;
  isFlat: boolean;
  /** Which endpoint of a spline this open end represents (for pipe mouth conformance). */
  splineEnd?: 'start' | 'end';
  /** Spline mouth connection mode ('shaped' or 'ledge'; 'open'/'closed' ends are omitted). */
  mouthKind?: 'shaped' | 'ledge';
  /** True for unified cylindrical pipe / half-pipe splines. */
  isPipe?: boolean;
}

export interface CurbCutout {
  ownerId: string;
  a: Vec3Tuple;
  b: Vec3Tuple;
  y: number;
  /** True when opened by a zero-thickness half-pipe/tube so parent vertical cliff skirts remain solid */
  preserveSkirt?: boolean;
  /** True when only removing an internal end-cap skirt partition across a joined open doorway (never cuts curbs) */
  skirtOnly?: boolean;
}

export interface HalfPlane2D {
  px: number;
  pz: number;
  nx: number;
  nz: number;
}

export interface PlaneClipZone {
  ownerId: string;
  px: number;
  pz: number;
  nx: number;
  nz: number;
  center: Vec3Tuple;
  radius: number;
  maxDeltaY?: number;
  /** Unit XZ direction moving inward along ownerId away from the junction (bounds lateral clip corridor for curving/spiral pieces). */
  inwardDir?: [number, number];
  /** Half-width of the entry corridor perpendicular to inwardDir so curving/spiral ramps never clip their far loop. */
  halfWidth?: number;
  /** Max distance behind `center` along `-inwardDir` affected by this clip (prevents tight 270° loops from clipping their opposite end). */
  maxBehind?: number;
  /** Max distance ahead of `center` along `+inwardDir` affected by this clip. */
  maxAhead?: number;
  /**
   * When clipping against a convex curved parent wall, holds each outward wall plane.
   * Keeps the UNION of outward half-planes (`d_k >= 0` for at least one k) and removes
   * only the interior convex region (`d_k < 0` for all k), preventing tangent planes
   * from chopping away valid branch floor/curbs/skirts along curved edges!
   */
  convexPlanes?: HalfPlane2D[];
}

/**
 * Smoothly blends `ownerId`'s floor, curb base, and skirt top heights to `targetY`
 * (or a spatially-varying `targetYFn(x, z)` along a sloped/curved parent wall)
 * right along the mating boundary plane `(x - px)*nx + (z - pz)*nz = 0` (or
 * `signedDistFn(x, z) = 0`), ramping back to `ownerId`'s natural height over
 * `blendDist` meters.
 */
export interface HeightBlendZone {
  ownerId: string;
  px: number;
  pz: number;
  nx: number;
  nz: number;
  targetY: number;
  targetYFn?: (x: number, z: number) => number;
  signedDistFn?: (x: number, z: number) => number;
  /** Unit XZ direction moving inward along ownerId away from the junction (prevents artificial side-bank on angled joins). */
  inwardDir?: [number, number];
  /** Half-width of the entry corridor perpendicular to inwardDir so wide-arc curves/spirals don't pull down their far inner edge. */
  halfWidth?: number;
  /** Max vertical distance from targetY affected by this blend (prevents upper stories of 360° spirals from dropping to entry height). */
  maxDeltaY?: number;
  /** Max signed distance behind the mating plane affected by this blend (prevents upper stories looping behind the parent wall from being pulled down). */
  maxBehind?: number;
  blendDist: number;
  center: Vec3Tuple;
  radius: number;
}

export interface JunctionSolveResult {
  addedSurfaceTriangles: PhysicsTriangle[];
  addedSkirtTriangles: PhysicsTriangle[];
  addedCurbs: CurbSegment[];
  cutouts: CurbCutout[];
  groundClips: PlaneClipZone[];
  heightBlends: HeightBlendZone[];
  pipeMouthJoins: Map<
    string,
    { start?: PipeMouthJoinSpec; end?: PipeMouthJoinSpec }
  >;
  angledJoinCount: number;
  wallBranchCount: number;
}

function pushUpwardTri(
  list: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  material: SurfaceMaterialId,
  bottomSkirtList?: PhysicsTriangle[],
  bottomThickness = 0
): void {
  const n = computeNormal(a, b, c);
  if (Math.abs(n[1]) < 1e-5) return;
  const p1 = n[1] >= 0 ? b : c;
  const p2 = n[1] >= 0 ? c : b;
  pushTri(list, a, p1, p2, material, true);
  if (bottomSkirtList && bottomThickness > 0.001) {
    pushTri(
      bottomSkirtList,
      [a[0], a[1] - bottomThickness, a[2]],
      [p2[0], p2[1] - bottomThickness, p2[2]],
      [p1[0], p1[1] - bottomThickness, p1[2]],
      'oob',
      false
    );
  }
}

function pushOrientedTri(
  list: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  refNormal: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam: boolean,
  smoothGroup?: string
): void {
  const n = computeNormal(a, b, c);
  const dot = n[0] * refNormal[0] + n[1] * refNormal[1] + n[2] * refNormal[2];
  if (detHypot(n[0], n[1], n[2]) < 1e-6) return;
  if (dot >= 0) {
    pushTri(list, a, b, c, material, smoothSeam, smoothGroup);
  } else {
    pushTri(list, a, c, b, material, smoothSeam, smoothGroup);
  }
}

/**
 * Solves `pA + tA * dA = pB + tB * dB` in XZ. Returns `null` if rays are nearly parallel.
 */
function intersectLinesXZ(
  pA: Vec3Tuple,
  dA: [number, number],
  pB: Vec3Tuple,
  dB: [number, number],
  forcedY?: number
): { point: Vec3Tuple; tA: number; tB: number } | null {
  const det = dA[0] * dB[1] - dA[1] * dB[0];
  if (Math.abs(det) < 1e-4) return null;
  const rx = pB[0] - pA[0];
  const rz = pB[2] - pA[2];
  const tA = (rx * dB[1] - rz * dB[0]) / det;
  const tB = (rx * dA[1] - rz * dA[0]) / det;
  const y = forcedY ?? (pA[1] + pB[1]) * 0.5;
  return {
    point: [pA[0] + tA * dA[0], y, pA[2] + tA * dA[1]],
    tA,
    tB,
  };
}

function projectPointToSegXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple
): { t: number; distSq: number; proj: Vec3Tuple } {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) {
    const ex = px - a[0];
    const ez = pz - a[2];
    return { t: 0, distSq: ex * ex + ez * ez, proj: [...a] };
  }
  const t = Math.max(
    0,
    Math.min(1, ((px - a[0]) * dx + (pz - a[2]) * dz) / lenSq)
  );
  const qx = a[0] + t * dx;
  const qy = a[1] + t * (b[1] - a[1]);
  const qz = a[2] + t * dz;
  const ex = px - qx;
  const ez = pz - qz;
  return { t, distSq: ex * ex + ez * ez, proj: [qx, qy, qz] };
}

/**
 * Collects the ordered, contiguous polyline of curb segments along `bestWall`'s
 * side of `bestWall.ownerId` within `maxRadius` of `center`, so sloped & curved
 * parent splines can be sampled, intersected, cut out, and blended seamlessly.
 */
function collectWallChain(
  bestWall: CurbSegment,
  curbs: readonly CurbSegment[],
  center: Vec3Tuple,
  maxRadius: number
): CurbSegment[] {
  const maxRSq = maxRadius * maxRadius;
  const candidates: CurbSegment[] = [];
  for (const seg of curbs) {
    if (seg.ownerId !== bestWall.ownerId) continue;
    if (seg === bestWall) continue;
    const dotOut = seg.out[0] * bestWall.out[0] + seg.out[1] * bestWall.out[1];
    if (dotOut < 0.25) continue;
    const mx = (seg.p0[0] + seg.p1[0]) * 0.5;
    const mz = (seg.p0[2] + seg.p1[2]) * 0.5;
    const dx = mx - center[0];
    const dz = mz - center[2];
    if (dx * dx + dz * dz > maxRSq) continue;
    candidates.push(seg);
  }

  const used = new Set<CurbSegment>();
  const chain: CurbSegment[] = [bestWall];

  const ptMatch = (a: Vec3Tuple, b: Vec3Tuple): boolean => {
    const dx = a[0] - b[0];
    const dz = a[2] - b[2];
    return dx * dx + dz * dz <= 0.08 * 0.08 && Math.abs(a[1] - b[1]) <= 0.35;
  };

  // Extend forward from chain[chain.length - 1].p1
  while (chain.length < 32) {
    const tail = chain[chain.length - 1];
    let found: CurbSegment | null = null;
    let flip = false;
    for (const seg of candidates) {
      if (used.has(seg)) continue;
      if (ptMatch(tail.p1, seg.p0)) {
        found = seg;
        flip = false;
        break;
      }
      if (ptMatch(tail.p1, seg.p1)) {
        found = seg;
        flip = true;
        break;
      }
    }
    if (!found) break;
    used.add(found);
    chain.push(flip ? { ...found, p0: found.p1, p1: found.p0 } : found);
  }

  // Extend backward from chain[0].p0
  while (chain.length < 32) {
    const head = chain[0];
    let found: CurbSegment | null = null;
    let flip = false;
    for (const seg of candidates) {
      if (used.has(seg)) continue;
      if (ptMatch(head.p0, seg.p1)) {
        found = seg;
        flip = false;
        break;
      }
      if (ptMatch(head.p0, seg.p0)) {
        found = seg;
        flip = true;
        break;
      }
    }
    if (!found) break;
    used.add(found);
    chain.unshift(flip ? { ...found, p0: found.p1, p1: found.p0 } : found);
  }

  return chain;
}

function buildWallChainEvaluator(chain: readonly CurbSegment[]): {
  sampleY: (x: number, z: number) => number;
  signedDist: (x: number, z: number) => number;
} {
  const sampleY = (x: number, z: number): number => {
    let bestIdx = 0;
    let bestT = 0;
    let bestDistSq = Infinity;
    for (let i = 0; i < chain.length; i++) {
      const p = projectPointToSegXZ(x, z, chain[i].p0, chain[i].p1);
      if (p.distSq < bestDistSq) {
        bestDistSq = p.distSq;
        bestIdx = i;
        bestT = p.t;
      }
    }
    const seg = chain[bestIdx];
    let tEval = bestT;
    if (
      (bestIdx === 0 && bestT <= 1e-4) ||
      (bestIdx === chain.length - 1 && bestT >= 1 - 1e-4)
    ) {
      const dx = seg.p1[0] - seg.p0[0];
      const dz = seg.p1[2] - seg.p0[2];
      const lenSq = dx * dx + dz * dz;
      if (lenSq > 1e-9) {
        const rawT = ((x - seg.p0[0]) * dx + (z - seg.p0[2]) * dz) / lenSq;
        tEval = Math.max(-1.5, Math.min(2.5, rawT));
      }
    }
    return seg.p0[1] + tEval * (seg.p1[1] - seg.p0[1]);
  };

  const signedDist = (x: number, z: number): number => {
    let bestIdx = 0;
    let bestT = 0;
    let bestDistSq = Infinity;
    let bestProj: Vec3Tuple = chain[0].p0;
    for (let i = 0; i < chain.length; i++) {
      const p = projectPointToSegXZ(x, z, chain[i].p0, chain[i].p1);
      if (p.distSq < bestDistSq) {
        bestDistSq = p.distSq;
        bestIdx = i;
        bestT = p.t;
        bestProj = p.proj;
      }
    }
    const seg = chain[bestIdx];
    if (bestT > 1e-4 && bestT < 1 - 1e-4) {
      return (x - seg.p0[0]) * seg.out[0] + (z - seg.p0[2]) * seg.out[1];
    }
    if (bestIdx === 0 && bestT <= 1e-4) {
      return (x - seg.p0[0]) * seg.out[0] + (z - seg.p0[2]) * seg.out[1];
    }
    if (bestIdx === chain.length - 1 && bestT >= 1 - 1e-4) {
      return (x - seg.p1[0]) * seg.out[0] + (z - seg.p1[2]) * seg.out[1];
    }
    // Internal joint vertex between two adjacent chain segments: use bisector normal
    const neighbor =
      bestT <= 1e-4 ? chain[bestIdx - 1] : chain[bestIdx + 1];
    const ox = seg.out[0] + neighbor.out[0];
    const oz = seg.out[1] + neighbor.out[1];
    const dot = (x - bestProj[0]) * ox + (z - bestProj[2]) * oz;
    const dist = Math.sqrt(bestDistSq);
    return dot >= 0 ? dist : -dist;
  };

  return { sampleY, signedDist };
}

function intersectRayWithWallChain(
  origin: Vec3Tuple,
  dir: [number, number],
  chain: readonly CurbSegment[],
  fallbackSeg: CurbSegment,
  sampleY: (x: number, z: number) => number,
  maxExtend: number
): { point: Vec3Tuple; tA: number; chainPos: number } | null {
  let best: { point: Vec3Tuple; tA: number; chainPos: number } | null = null;

  for (let i = 0; i < chain.length; i++) {
    const seg = chain[i];
    const dx = seg.p1[0] - seg.p0[0];
    const dz = seg.p1[2] - seg.p0[2];
    const segLen = detHypot(dx, dz);
    if (segLen < 1e-5) continue;
    const segDir: [number, number] = [dx / segLen, dz / segLen];
    const hit = intersectLinesXZ(origin, dir, seg.p0, segDir);
    if (!hit) continue;
    const tSeg = hit.tB / segLen;
    if (tSeg < -0.02 || tSeg > 1.02) continue;
    if (Math.abs(hit.tA) > maxExtend) continue;
    const tClamped = Math.max(0, Math.min(1, tSeg));
    const y = seg.p0[1] + tClamped * (seg.p1[1] - seg.p0[1]);
    if (!best || Math.abs(hit.tA) < Math.abs(best.tA)) {
      best = {
        point: [hit.point[0], y, hit.point[2]],
        tA: hit.tA,
        chainPos: i + tClamped,
      };
    }
  }

  if (best) return best;

  // Fallback to extending the closest straight line (e.g. short single-segment modular wall)
  const wDx = fallbackSeg.p1[0] - fallbackSeg.p0[0];
  const wDz = fallbackSeg.p1[2] - fallbackSeg.p0[2];
  const wLen = detHypot(wDx, wDz);
  if (wLen < 1e-5) return null;
  const hit = intersectLinesXZ(
    origin,
    dir,
    fallbackSeg.p0,
    [wDx / wLen, wDz / wLen]
  );
  if (!hit || Math.abs(hit.tA) > maxExtend) return null;
  const fallbackIdx = Math.max(0, chain.indexOf(fallbackSeg));
  const y = sampleY(hit.point[0], hit.point[2]);
  return {
    point: [hit.point[0], y, hit.point[2]],
    tA: hit.tA,
    chainPos: fallbackIdx + hit.tB / wLen,
  };
}

/**
 * Traces the actual contiguous side-rail polyline of `ownerId` starting at `cornerPt`
 * (aligned with outward normal `sideOut`) up to `maxLen`, and intersects each curved/tapered
 * rail segment against `wallChain`.
 *
 * When a curved or widening spline enters a parent polygon/track at an oblique angle,
 * its acute side rail bows away from the initial straight tangent ray; intersecting the
 * actual side-rail polyline ensures the parent doorway cutout opens all the way to the
 * exact rail exit point with zero protruding wall stub!
 */
function intersectBranchSideWithWallChain(
  cornerPt: Vec3Tuple,
  vB: [number, number],
  sideOut: [number, number],
  ownerId: string,
  curbs: readonly CurbSegment[],
  wallChain: readonly CurbSegment[],
  fallbackSeg: CurbSegment,
  chainEval: {
    sampleY: (x: number, z: number) => number;
    signedDist: (x: number, z: number) => number;
  },
  maxExtend: number
): {
  point: Vec3Tuple;
  tA: number;
  chainPos: number;
  railTrimSegments?: Array<{ a: Vec3Tuple; b: Vec3Tuple }>;
} | null {
  const dCorner = chainEval.signedDist(cornerPt[0], cornerPt[2]);
  if (dCorner < -0.005) {
    // Trace the branch's actual side-rail polyline forward from `cornerPt`
    const ownerCurbs: CurbSegment[] = [];
    for (const seg of curbs) {
      if (seg.ownerId !== ownerId || seg.virtualOpen) continue;
      ownerCurbs.push(seg);
    }

    const ptNear = (a: Vec3Tuple, b: Vec3Tuple, tol = 0.06): boolean => {
      const dx = a[0] - b[0];
      const dz = a[2] - b[2];
      return dx * dx + dz * dz <= tol * tol && Math.abs(a[1] - b[1]) <= 0.35;
    };

    const traced: Array<{ a: Vec3Tuple; b: Vec3Tuple; out: [number, number] }> = [];
    const used = new Set<CurbSegment>();
    let curPt: Vec3Tuple = [...cornerPt];
    let curOut: [number, number] = sideOut;
    let totalLen = 0;

    while (traced.length < 24 && totalLen < maxExtend) {
      let bestSeg: CurbSegment | null = null;
      let bestFlip = false;
      let bestScore = Infinity;

      for (const seg of ownerCurbs) {
        if (used.has(seg)) continue;
        const outDot = seg.out[0] * curOut[0] + seg.out[1] * curOut[1];
        if (outDot < 0.25) continue;

        let flip = false;
        let dSq = Infinity;
        if (ptNear(curPt, seg.p0)) {
          const dx = seg.p0[0] - curPt[0];
          const dz = seg.p0[2] - curPt[2];
          dSq = dx * dx + dz * dz;
          flip = false;
        } else if (ptNear(curPt, seg.p1)) {
          const dx = seg.p1[0] - curPt[0];
          const dz = seg.p1[2] - curPt[2];
          dSq = dx * dx + dz * dz;
          flip = true;
        } else {
          continue;
        }

        const nextP = flip ? seg.p0 : seg.p1;
        const sdx = nextP[0] - curPt[0];
        const sdz = nextP[2] - curPt[2];
        const sLen = detHypot(sdx, sdz);
        if (sLen < 1e-4) continue;
        // First segment must advance forward along `vB` (away from the open start face)
        if (traced.length === 0 && (sdx * vB[0] + sdz * vB[1]) / sLen < 0.15) {
          continue;
        }
        if (dSq < bestScore) {
          bestScore = dSq;
          bestSeg = seg;
          bestFlip = flip;
        }
      }

      if (!bestSeg) break;
      used.add(bestSeg);
      const a: Vec3Tuple = bestFlip ? [...bestSeg.p1] : [...bestSeg.p0];
      const b: Vec3Tuple = bestFlip ? [...bestSeg.p0] : [...bestSeg.p1];
      traced.push({ a, b, out: bestSeg.out });
      totalLen += detHypot(b[0] - a[0], b[2] - a[2]);
      curPt = b;
      curOut = bestSeg.out;
    }

    if (traced.length > 0) {
      let cumDist = 0;
      const trimSegs: Array<{ a: Vec3Tuple; b: Vec3Tuple }> = [];
      let bestCross: {
        point: Vec3Tuple;
        tA: number;
        chainPos: number;
        railTrimSegments: Array<{ a: Vec3Tuple; b: Vec3Tuple }>;
      } | null = null;

      for (const rSeg of traced) {
        const rdx = rSeg.b[0] - rSeg.a[0];
        const rdz = rSeg.b[2] - rSeg.a[2];
        const rLen = detHypot(rdx, rdz);
        if (rLen < 1e-5) continue;
        const rDir: [number, number] = [rdx / rLen, rdz / rLen];

        let segHit: {
          point: Vec3Tuple;
          tLocal: number;
          chainPos: number;
        } | null = null;

        for (let i = 0; i < wallChain.length; i++) {
          const wSeg = wallChain[i];
          const wdx = wSeg.p1[0] - wSeg.p0[0];
          const wdz = wSeg.p1[2] - wSeg.p0[2];
          const wLen = detHypot(wdx, wdz);
          if (wLen < 1e-5) continue;
          const hit = intersectLinesXZ(rSeg.a, rDir, wSeg.p0, [
            wdx / wLen,
            wdz / wLen,
          ]);
          if (!hit) continue;
          const tRail = hit.tA / rLen;
          if (tRail < -0.02 || tRail > 1.02) continue;
          const endTol = Math.min(0.12, wLen * 0.05) / wLen;
          const tWall = hit.tB / wLen;
          if (tWall < -endTol || tWall > 1 + endTol) continue;
          const tWallClamped = Math.max(0, Math.min(1, tWall));
          const y = wSeg.p0[1] + tWallClamped * (wSeg.p1[1] - wSeg.p0[1]);
          const pt: Vec3Tuple = [
            wSeg.p0[0] + tWallClamped * wdx,
            y,
            wSeg.p0[2] + tWallClamped * wdz,
          ];
          const tLocal = Math.max(0, Math.min(rLen, hit.tA));
          if (!segHit || tLocal < segHit.tLocal) {
            segHit = {
              point: pt,
              tLocal,
              chainPos: i + tWallClamped,
            };
          }
        }

        if (segHit) {
          const hitTrim = [
            ...trimSegs,
            { a: rSeg.a, b: segHit.point },
          ];
          bestCross = {
            point: segHit.point,
            tA: cumDist + segHit.tLocal,
            chainPos: segHit.chainPos,
            railTrimSegments: hitTrim,
          };
          break;
        }

        trimSegs.push({ a: rSeg.a, b: rSeg.b });
        cumDist += rLen;
      }

      if (bestCross) {
        return bestCross;
      }
    }
  }

  return intersectRayWithWallChain(
    cornerPt,
    vB,
    wallChain,
    fallbackSeg,
    chainEval.sampleY,
    maxExtend
  );
}

function extractChainPolylineBetween(
  chain: readonly CurbSegment[],
  hitA: { point: Vec3Tuple; chainPos: number },
  hitB: { point: Vec3Tuple; chainPos: number }
): Vec3Tuple[] {
  const pts: Vec3Tuple[] = [[...hitA.point]];
  const forward = hitB.chainPos >= hitA.chainPos;
  if (forward) {
    const startIdx = Math.floor(hitA.chainPos) + 1;
    const endIdx = Math.ceil(hitB.chainPos) - 1;
    for (let k = Math.max(1, startIdx); k <= Math.min(chain.length - 1, endIdx); k++) {
      const v = chain[k].p0;
      const prev = pts[pts.length - 1];
      if (detHypot(v[0] - prev[0], v[2] - prev[2]) > 0.015) {
        pts.push([...v]);
      }
    }
  } else {
    const startIdx = Math.ceil(hitA.chainPos) - 1;
    const endIdx = Math.floor(hitB.chainPos) + 1;
    for (let k = Math.min(chain.length - 1, startIdx); k >= Math.max(1, endIdx); k--) {
      const v = chain[k].p0;
      const prev = pts[pts.length - 1];
      if (detHypot(v[0] - prev[0], v[2] - prev[2]) > 0.015) {
        pts.push([...v]);
      }
    }
  }
  const last = pts[pts.length - 1];
  if (detHypot(hitB.point[0] - last[0], hitB.point[2] - last[2]) > 0.005) {
    pts.push([...hitB.point]);
  } else {
    pts[pts.length - 1] = [...hitB.point];
  }
  return pts;
}

/**
 * Finds exact XZ crossing points where straight segment `[segA, segB]` intersects
 * the polyline `chainPts`, sorted along `[segA, segB]` (`tEdge in [0, 1]`).
 */
function findSegmentChainCrossings(
  segA: Vec3Tuple,
  segB: Vec3Tuple,
  chainPts: readonly Vec3Tuple[]
): Array<{ point: Vec3Tuple; tEdge: number; chainPos: number }> {
  const edx = segB[0] - segA[0];
  const edz = segB[2] - segA[2];
  const eLen = detHypot(edx, edz);
  if (eLen < 1e-5 || chainPts.length < 2) return [];
  const eDir: [number, number] = [edx / eLen, edz / eLen];

  const hits: Array<{ point: Vec3Tuple; tEdge: number; chainPos: number }> = [];
  for (let k = 0; k + 1 < chainPts.length; k++) {
    const c0 = chainPts[k];
    const c1 = chainPts[k + 1];
    const cdx = c1[0] - c0[0];
    const cdz = c1[2] - c0[2];
    const cLen = detHypot(cdx, cdz);
    if (cLen < 1e-5) continue;
    const hit = intersectLinesXZ(segA, eDir, c0, [cdx / cLen, cdz / cLen]);
    if (!hit) continue;
    const tEdge = hit.tA / eLen;
    const tSeg = hit.tB / cLen;
    if (tEdge < -1e-4 || tEdge > 1 + 1e-4 || tSeg < -1e-4 || tSeg > 1 + 1e-4) {
      continue;
    }
    const tc = Math.max(0, Math.min(1, tSeg));
    const y = c0[1] + tc * (c1[1] - c0[1]);
    hits.push({
      point: [hit.point[0], y, hit.point[2]],
      tEdge: Math.max(0, Math.min(1, tEdge)),
      chainPos: k + tc,
    });
  }

  hits.sort((a, b) => a.tEdge - b.tEdge);
  const deduped: typeof hits = [];
  for (const h of hits) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.abs(h.tEdge - prev.tEdge) > 1e-3) {
      deduped.push(h);
    }
  }
  return deduped;
}

function sliceChainPts(
  chainPts: readonly Vec3Tuple[],
  startPos: number,
  startPt: Vec3Tuple,
  endPos: number,
  endPt: Vec3Tuple
): Vec3Tuple[] {
  const out: Vec3Tuple[] = [[...startPt]];
  const lo = Math.floor(startPos) + 1;
  const hi = Math.ceil(endPos) - 1;
  for (let k = Math.max(1, lo); k <= Math.min(chainPts.length - 2, hi); k++) {
    const v = chainPts[k];
    const prev = out[out.length - 1];
    if (detHypot(v[0] - prev[0], v[2] - prev[2]) > 0.01) {
      out.push([...v]);
    }
  }
  const last = out[out.length - 1];
  if (detHypot(endPt[0] - last[0], endPt[2] - last[2]) > 0.005) {
    out.push([...endPt]);
  } else {
    out[out.length - 1] = [...endPt];
  }
  return out;
}

/**
 * Resolves BOTH:
 *  1. Angled end-to-end joins (including raised/sloped angled splines joining flat segments):
 *     height-matches floor & bumper smoothly to the flat segment along the mating plane,
 *     extends outside ground & wall to the exact outer miter corner, and trims both
 *     protruding inner walls & skirts cleanly back to the inner miter corner.
 *  2. Side-wall T-junctions & angled wall branches (including raised/sloped angled splines):
 *     height-matches floor & bumper smoothly onto the wall elevation, cuts the exact
 *     doorway out of BOTH the parent wall curb AND its stone skirt below, extends obtuse
 *     ground/wall cleanly onto the wall line, and slices off any acute floor/wall/skirt
 *     protruding past the wall into the straight segment.
 */
export function resolveHoleJunctions(
  openEnds: readonly OpenTrackEnd[],
  curbs: readonly CurbSegment[],
  ownerSurfaceMeta?: ReadonlyMap<string, OwnerSurfaceMeta>
): JunctionSolveResult {
  const addedSurfaceTriangles: PhysicsTriangle[] = [];
  const addedSkirtTriangles: PhysicsTriangle[] = [];
  const addedCurbs: CurbSegment[] = [];
  const cutouts: CurbCutout[] = [];
  const groundClips: PlaneClipZone[] = [];
  const heightBlends: HeightBlendZone[] = [];
  const pipeMouthJoins = new Map<
    string,
    { start?: PipeMouthJoinSpec; end?: PipeMouthJoinSpec }
  >();
  let angledJoinCount = 0;
  let wallBranchCount = 0;

  const registerPipeMouthJoin = (
    ownerId: string,
    end: 'start' | 'end',
    spec: PipeMouthJoinSpec
  ): void => {
    let entry = pipeMouthJoins.get(ownerId);
    if (!entry) {
      entry = {};
      pipeMouthJoins.set(ownerId, entry);
    }
    entry[end] = spec;
  };

  const matchedEndIndices = new Set<number>();
  // Track transitive connected track components via Union-Find so multi-story spirals
  // & overpasses (even with intermediate bridge pieces) never snap down onto lower levels.
  const ufParent = new Map<string, string>();
  const findRoot = (id: string): string => {
    let cur = id;
    while (ufParent.has(cur) && ufParent.get(cur) !== cur) {
      cur = ufParent.get(cur)!;
    }
    let node = id;
    while (ufParent.has(node) && ufParent.get(node) !== cur) {
      const next = ufParent.get(node)!;
      ufParent.set(node, cur);
      node = next;
    }
    return cur;
  };
  const unionOwners = (a: string, b: string): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) ufParent.set(ra, rb);
  };
  const sameComponent = (a: string, b: string): boolean =>
    findRoot(a) === findRoot(b);

  // --- Stage 1: Angled End-to-End Socket Miter Joins ---
  for (let i = 0; i < openEnds.length; i++) {
    if (matchedEndIndices.has(i)) continue;
    const rawA = openEnds[i];

    for (let j = i + 1; j < openEnds.length; j++) {
      if (matchedEndIndices.has(j)) continue;
      const rawB = openEnds[j];
      if (rawA.ownerId === rawB.ownerId) continue;

      const distXZ = detHypot(
        rawA.center[0] - rawB.center[0],
        rawA.center[2] - rawB.center[2]
      );
      const distY = Math.abs(rawA.center[1] - rawB.center[1]);
      const alreadyLinked = sameComponent(rawA.ownerId, rawB.ownerId);
      const maxStage1Y = alreadyLinked ? 0.25 : 0.72;
      if (distXZ > 0.25 || distY > maxStage1Y) continue;

      matchedEndIndices.add(i);
      matchedEndIndices.add(j);
      unionOwners(rawA.ownerId, rawB.ownerId);

      // Prefer a non-pipe flat segment as reference A so pipes & sloped splines conform smoothly onto A!
      const endA =
        (rawA.isPipe && !rawB.isPipe) ||
        (!rawA.isFlat && rawB.isFlat && !rawB.isPipe)
          ? rawB
          : rawA;
      const endB = endA === rawA ? rawB : rawA;
      const flatY = endA.center[1];

      const uA = endA.outDir;
      const uB = endB.outDir;
      const vB: [number, number] = [-uB[0], -uB[1]];
      const cosAng = uA[0] * vB[0] + uA[1] * vB[1];
      const sinAng = uA[0] * vB[1] - uA[1] * vB[0];

      // Shaped pipe end-to-end conformance (pipe-to-flat OR pipe-to-pipe)
      if (endB.isPipe && endB.mouthKind === 'shaped' && endB.splineEnd) {
        if (!endA.isPipe) {
          const edgeDx = endA.rightPt[0] - endA.leftPt[0];
          const edgeDz = endA.rightPt[2] - endA.leftPt[2];
          const edgeLenSq = edgeDx * edgeDx + edgeDz * edgeDz;
          const sampleEndAY = (x: number, z: number): number => {
            if (edgeLenSq < 1e-6) return flatY;
            const t = Math.max(
              0,
              Math.min(
                1,
                ((x - endA.leftPt[0]) * edgeDx + (z - endA.leftPt[2]) * edgeDz) /
                  edgeLenSq
              )
            );
            return endA.leftPt[1] + (endA.rightPt[1] - endA.leftPt[1]) * t;
          };
          registerPipeMouthJoin(endB.ownerId, endB.splineEnd, {
            signedDist: (x, z) =>
              (x - endA.center[0]) * uA[0] + (z - endA.center[2]) * uA[1],
            sampleY: sampleEndAY,
            wallNormal: [uA[0], uA[1]],
          });
          // Remove internal end-cap skirt partition on flat endA across shared doorway
          const sharedHW = Math.min(endA.width, endB.width) * 0.5;
          const lxA = endA.outDir[1];
          const lzA = -endA.outDir[0];
          cutouts.push({
            ownerId: endA.ownerId,
            a: [
              endA.center[0] + lxA * sharedHW,
              endA.center[1],
              endA.center[2] + lzA * sharedHW,
            ],
            b: [
              endA.center[0] - lxA * sharedHW,
              endA.center[1],
              endA.center[2] - lzA * sharedHW,
            ],
            y: endA.center[1],
            skirtOnly: true,
          });
          angledJoinCount++;
          break;
        }
        if (endA.isPipe && endA.mouthKind === 'shaped' && endA.splineEnd) {
          const midX = 0.5 * (endA.center[0] + endB.center[0]);
          const midY = 0.5 * (endA.center[1] + endB.center[1]);
          const midZ = 0.5 * (endA.center[2] + endB.center[2]);
          let nx = uA[0] - uB[0];
          let nz = uA[1] - uB[1];
          const nLen = detHypot(nx, nz);
          if (nLen > 1e-4) {
            nx /= nLen;
            nz /= nLen;
            registerPipeMouthJoin(endB.ownerId, endB.splineEnd, {
              signedDist: (x, z) => (x - midX) * nx + (z - midZ) * nz,
              sampleY: () => midY,
              wallNormal: [nx, nz],
            });
            registerPipeMouthJoin(endA.ownerId, endA.splineEnd, {
              signedDist: (x, z) => (x - midX) * -nx + (z - midZ) * -nz,
              sampleY: () => midY,
              wallNormal: [-nx, -nz],
            });
          }
          angledJoinCount++;
          break;
        }
      }

      const stage1LedgeMode = endB.mouthKind === 'ledge';
      const stage1SurfaceB = stage1LedgeMode ? endA.surface : endB.surface;
      const stage1ThicknessB = stage1LedgeMode ? endA.thickness : endB.thickness;
      const stage1BumperMatB = stage1LedgeMode
        ? endA.bumperMaterial
        : endB.bumperMaterial;
      const stage1BumperWidthB = stage1LedgeMode
        ? endA.bumperWidth
        : endB.bumperWidth;
      const stage1BumperHeightB = stage1LedgeMode
        ? endA.bumperHeight
        : endB.bumperHeight;

      // Blend elevation only when B is vertically offset from A or joins at an angle while sloped
      if (
        !(stage1LedgeMode && endB.isPipe) &&
        (distY > 0.005 || (!endB.isFlat && Math.abs(sinAng) > 0.04))
      ) {
        const stage1BlendDist = Math.min(
          6.0,
          Math.max(1.6, endB.width * 0.9, distY * 2.6)
        );
        heightBlends.push({
          ownerId: endB.ownerId,
          px: endA.center[0],
          pz: endA.center[2],
          nx: uA[0],
          nz: uA[1],
          targetY: flatY,
          inwardDir: vB,
          halfWidth: endB.width * 0.5 + 0.55,
          maxDeltaY: Math.max(0.32, distY + 0.26),
          maxBehind: Math.max(0.45, endB.width * 0.55),
          blendDist: stage1BlendDist,
          center: [endA.center[0], flatY, endA.center[2]],
          radius: Math.max(stage1BlendDist + endB.width * 1.4, 3.6),
        });
      }

      // Remove internal end-cap skirt partitions across the mated open doorway
      // (preserve exposed shoulder skirts if one track is wider than the other!)
      const sharedHW = Math.min(endA.width, endB.width) * 0.5;
      const lxA = endA.outDir[1];
      const lzA = -endA.outDir[0];
      cutouts.push({
        ownerId: endA.ownerId,
        a: [
          endA.center[0] + lxA * sharedHW,
          endA.center[1],
          endA.center[2] + lzA * sharedHW,
        ],
        b: [
          endA.center[0] - lxA * sharedHW,
          endA.center[1],
          endA.center[2] - lzA * sharedHW,
        ],
        y: endA.center[1],
        skirtOnly: true,
      });
      const lxB = endB.outDir[1];
      const lzB = -endB.outDir[0];
      cutouts.push({
        ownerId: endB.ownerId,
        a: [
          endB.center[0] + lxB * sharedHW,
          endB.center[1],
          endB.center[2] + lzB * sharedHW,
        ],
        b: [
          endB.center[0] - lxB * sharedHW,
          endB.center[1],
          endB.center[2] - lzB * sharedHW,
        ],
        y: endB.center[1],
        skirtOnly: true,
      });

      if (Math.abs(sinAng) <= 0.04 || cosAng <= -0.25) break;

      const leftOutA: [number, number] = [uA[1], -uA[0]];
      const rightOutA: [number, number] = [-uA[1], uA[0]];
      const leftOutB: [number, number] = [uB[1], -uB[0]];
      const rightOutB: [number, number] = [-uB[1], uB[0]];

      const flatCenterA: Vec3Tuple = [endA.center[0], flatY, endA.center[2]];
      const flatLeftA: Vec3Tuple = [endA.leftPt[0], flatY, endA.leftPt[2]];
      const flatRightA: Vec3Tuple = [endA.rightPt[0], flatY, endA.rightPt[2]];
      const flatLeftB: Vec3Tuple = [endB.leftPt[0], flatY, endB.leftPt[2]];
      const flatRightB: Vec3Tuple = [endB.rightPt[0], flatY, endB.rightPt[2]];

      const inter1 = intersectLinesXZ(flatLeftA, uA, flatRightB, uB, flatY);
      const inter2 = intersectLinesXZ(flatRightA, uA, flatLeftB, uB, flatY);
      const maxReach = Math.max(endA.width, endB.width) * 1.9;

      const handleSide = (
        inter: { point: Vec3Tuple; tA: number; tB: number } | null,
        ptA: Vec3Tuple,
        ptB: Vec3Tuple,
        outA: [number, number],
        outB: [number, number],
        hasWallA: boolean,
        hasWallB: boolean
      ) => {
        if (!inter) return;
        if (Math.abs(inter.tA) > maxReach || Math.abs(inter.tB) > maxReach) {
          return;
        }
        const M = inter.point;

        if (inter.tA > 0.01 && inter.tB > 0.01) {
          // OUTSIDE of the bend: extend ground wedge + outer wall + outer skirt + underside at flatY!
          pushUpwardTri(
            addedSurfaceTriangles,
            ptA,
            M,
            flatCenterA,
            endA.surface,
            addedSkirtTriangles,
            endA.thickness
          );
          pushUpwardTri(
            addedSurfaceTriangles,
            M,
            ptB,
            flatCenterA,
            stage1SurfaceB,
            addedSkirtTriangles,
            stage1ThicknessB
          );
          if (endA.thickness > 0.001) {
            addEdgeSkirt(
              addedSkirtTriangles,
              M,
              ptA,
              outA[0],
              outA[1],
              endA.thickness
            );
          }
          if (stage1ThicknessB > 0.001) {
            addEdgeSkirt(
              addedSkirtTriangles,
              ptB,
              M,
              outB[0],
              outB[1],
              stage1ThicknessB
            );
          }
          if (hasWallA) {
            pushCurbSegment(
              addedCurbs,
              ptA,
              M,
              outA[0],
              outA[1],
              endA.bumperWidth,
              endA.bumperHeight,
              endA.bumperMaterial
            );
            addedCurbs[addedCurbs.length - 1].ownerId = endA.ownerId;
          }
          if (hasWallB || (stage1LedgeMode && hasWallA)) {
            pushCurbSegment(
              addedCurbs,
              M,
              ptB,
              outB[0],
              outB[1],
              stage1BumperWidthB,
              stage1BumperHeightB,
              stage1BumperMatB
            );
            addedCurbs[addedCurbs.length - 1].ownerId = endB.ownerId;
          }
        } else if (inter.tA < -0.01 && inter.tB < -0.01) {
          // INSIDE of the bend: trim BOTH protruding inner walls & skirts cleanly back to M!
          cutouts.push({
            ownerId: endA.ownerId,
            a: M,
            b: ptA,
            y: flatY,
          });
          cutouts.push({
            ownerId: endB.ownerId,
            a: M,
            b: ptB,
            y: flatY,
          });
          // Slice off B's acute inner floor AND stone skirt behind A's end plane
          // Center vertically on endB's pre-blend entry height so upper levels of
          // compact 270°–360° spirals are never clipped by a ground-level miter plane!
          const halfCrossSlopeB =
            0.5 * Math.abs(endB.leftPt[1] - endB.rightPt[1]);
          groundClips.push({
            ownerId: endB.ownerId,
            px: flatCenterA[0],
            pz: flatCenterA[2],
            nx: uA[0],
            nz: uA[1],
            center: [flatCenterA[0], endB.center[1], flatCenterA[2]],
            radius: Math.max(endA.width, endB.width) * 1.15,
            maxDeltaY: Math.max(0.28, halfCrossSlopeB + 0.22),
            inwardDir: vB,
            halfWidth: endB.width * 0.5 + 0.18,
            maxBehind: Math.max(endA.width, endB.width) * 0.65,
            maxAhead: Math.max(endA.width, endB.width) * 0.75,
          });
          // Bridge the non-overlapping outside-of-A corner wedge (ptA -> M -> crossOnA) at flatY
          const crossOnA = intersectLinesXZ(
            ptB,
            vB,
            flatCenterA,
            leftOutA,
            flatY
          );
          if (crossOnA && Math.abs(crossOnA.tA) <= maxReach) {
            pushUpwardTri(
              addedSurfaceTriangles,
              ptA,
              M,
              crossOnA.point,
              endB.surface,
              addedSkirtTriangles,
              endB.thickness
            );
            if (endB.thickness > 0.001) {
              addEdgeSkirt(
                addedSkirtTriangles,
                M,
                crossOnA.point,
                outB[0],
                outB[1],
                endB.thickness
              );
            }
            if (hasWallB) {
              pushCurbSegment(
                addedCurbs,
                M,
                crossOnA.point,
                outB[0],
                outB[1],
                endB.bumperWidth,
                endB.bumperHeight,
                endB.bumperMaterial
              );
              addedCurbs[addedCurbs.length - 1].ownerId = endB.ownerId;
            }
          }
        }
      };

      handleSide(
        inter1,
        flatLeftA,
        flatRightB,
        leftOutA,
        rightOutB,
        endA.hasLeftWall,
        endB.hasRightWall
      );
      handleSide(
        inter2,
        flatRightA,
        flatLeftB,
        rightOutA,
        leftOutB,
        endA.hasRightWall,
        endB.hasLeftWall
      );
      angledJoinCount++;
      break;
    }
  }

  // --- Stage 2: Side-Wall T-Junctions & Angled Wall-Edge Connections ---
  for (let i = 0; i < openEnds.length; i++) {
    if (matchedEndIndices.has(i)) continue;
    const endB = openEnds[i];
    const vB: [number, number] = [-endB.outDir[0], -endB.outDir[1]];

    // Find closest curb segment belonging to a DIFFERENT owner where endB branches outward.
    // Supports joining onto sloped/elevated splines up to 2.5 m height difference while
    // still preferring the vertically closest track when tracks stack.
    let bestWall: CurbSegment | null = null;
    let bestWallY = endB.center[1];
    let bestScore = Infinity;
    const maxXZDist = endB.isPipe ? 0.42 : 0.34;
    const maxXZDistSq = maxXZDist * maxXZDist;

    for (const seg of curbs) {
      if (!seg.ownerId || seg.ownerId === endB.ownerId) continue;
      const proj = projectPointToSegXZ(
        endB.center[0],
        endB.center[2],
        seg.p0,
        seg.p1
      );
      if (proj.distSq > maxXZDistSq) continue;
      const dy = Math.abs(proj.proj[1] - endB.center[1]);
      // Prevent elevated 270°/360° arcs & overpasses from snapping back down onto
      // a lower track (especially the same source piece they already connect to!).
      const alreadyLinked = sameComponent(endB.ownerId, seg.ownerId);
      const maxWallDY = alreadyLinked ? 0.25 : 0.72;
      if (dy > maxWallDY) continue;

      const outDot = vB[0] * seg.out[0] + vB[1] * seg.out[1];
      if (outDot <= 0.22) continue;

      const score = proj.distSq + 0.25 * dy * dy;
      if (score < bestScore) {
        bestScore = score;
        bestWall = seg;
        bestWallY = proj.proj[1];
      }
    }

    if (!bestWall || !bestWall.ownerId) continue;
    unionOwners(endB.ownerId, bestWall.ownerId);

    // Collect the connected parent wall polyline so curved AND sloped parent splines
    // match elevation continuously across the entire doorway width!
    const wallChain = collectWallChain(
      bestWall,
      curbs,
      endB.center,
      Math.max(4.5, endB.width * 2.6)
    );
    const chainEval = buildWallChainEvaluator(wallChain);

    const leftOutB: [number, number] = [endB.outDir[1], -endB.outDir[0]];
    const rightOutB: [number, number] = [-endB.outDir[1], endB.outDir[0]];
    const maxExtend = endB.width * 1.95;

    const hitLeft = intersectBranchSideWithWallChain(
      endB.leftPt,
      vB,
      leftOutB,
      endB.ownerId,
      curbs,
      wallChain,
      bestWall,
      chainEval,
      maxExtend
    );
    const hitRight = intersectBranchSideWithWallChain(
      endB.rightPt,
      vB,
      rightOutB,
      endB.ownerId,
      curbs,
      wallChain,
      bestWall,
      chainEval,
      maxExtend
    );
    if (!hitLeft || !hitRight) continue;

    const doorwayChain = extractChainPolylineBetween(
      wallChain,
      hitLeft,
      hitRight
    );

    const chordDx = hitRight.point[0] - hitLeft.point[0];
    const chordDz = hitRight.point[2] - hitLeft.point[2];
    const chordLen = detHypot(chordDx, chordDz);
    if (chordLen < 1e-4) continue;
    let nChordX = -chordDz / chordLen;
    let nChordZ = chordDx / chordLen;
    if (nChordX * bestWall.out[0] + nChordZ * bestWall.out[1] < 0) {
      nChordX = -nChordX;
      nChordZ = -nChordZ;
    }

    const wallCenter: Vec3Tuple = [
      (hitLeft.point[0] + hitRight.point[0]) * 0.5,
      (hitLeft.point[1] + hitRight.point[1]) * 0.5,
      (hitLeft.point[2] + hitRight.point[2]) * 0.5,
    ];

    // Shaped pipe wall-branch: open the exact doorway along the parent wall chain and
    // conform the pipe's 3D flared funnel mouth directly onto the wall chain (trimming
    // acute overhang & extending obtuse flanks flush with 0.000 mm vertical seam!).
    if (endB.isPipe && endB.mouthKind === 'shaped' && endB.splineEnd) {
      for (let k = 0; k + 1 < doorwayChain.length; k++) {
        const a = doorwayChain[k];
        const b = doorwayChain[k + 1];
        cutouts.push({
          ownerId: bestWall.ownerId,
          a,
          b,
          y: (a[1] + b[1]) * 0.5,
          preserveSkirt: true,
        });
      }
      registerPipeMouthJoin(endB.ownerId, endB.splineEnd, {
        signedDist: chainEval.signedDist,
        sampleY: chainEval.sampleY,
        wallNormal: [nChordX, nChordZ],
      });
      wallBranchCount++;
      continue;
    }

    const isLedgeMode = endB.mouthKind === 'ledge';
    const parentMeta = ownerSurfaceMeta?.get(bestWall.ownerId);
    const bridgeSurface =
      isLedgeMode && parentMeta ? parentMeta.surface : endB.surface;
    const bridgeThickness =
      isLedgeMode && parentMeta ? parentMeta.thickness : endB.thickness;
    const bridgeBumperMat =
      isLedgeMode && parentMeta
        ? parentMeta.bumperMaterial
        : isLedgeMode
          ? bestWall.material
          : endB.bumperMaterial;
    const bridgeBumperW =
      isLedgeMode && parentMeta
        ? parentMeta.bumperWidth
        : isLedgeMode
          ? bestWall.width
          : endB.bumperWidth;
    const bridgeBumperH =
      isLedgeMode && parentMeta
        ? parentMeta.bumperHeight
        : isLedgeMode
          ? bestWall.height
          : endB.bumperHeight;
    const ledgeHasSideWalls = isLedgeMode && bestWall.height > 0.005;

    const deltaY = Math.max(
      Math.abs(hitLeft.point[1] - endB.leftPt[1]),
      Math.abs(hitRight.point[1] - endB.rightPt[1]),
      Math.abs(bestWallY - endB.center[1])
    );
    const rawDLeftWall = chainEval.signedDist(endB.leftPt[0], endB.leftPt[2]);
    const rawDRightWall = chainEval.signedDist(endB.rightPt[0], endB.rightPt[2]);
    const needsBranchBlend =
      !(isLedgeMode && endB.isPipe) &&
      (deltaY > 0.005 ||
        (!endB.isFlat &&
          (Math.abs(rawDLeftWall) > 0.02 || Math.abs(rawDRightWall) > 0.02)));

    let blendedLeftB: Vec3Tuple = [...endB.leftPt];
    let blendedRightB: Vec3Tuple = [...endB.rightPt];

    const maxProtrudeBehind = Math.max(0, -rawDLeftWall, -rawDRightWall);
    if (needsBranchBlend) {
      const branchBlendDist = Math.min(
        6.0,
        Math.max(1.6, endB.width * 0.9, deltaY * 2.6)
      );

      // 1. Height-match B's floor, wooden rails, AND skirt top smoothly to the parent
      //    spline's exact spatially-varying elevation `chainEval.sampleY(x, z)`!
      const branchBlend: HeightBlendZone = {
        ownerId: endB.ownerId,
        px: hitLeft.point[0],
        pz: hitLeft.point[2],
        nx: nChordX,
        nz: nChordZ,
        targetY: wallCenter[1],
        targetYFn: chainEval.sampleY,
        signedDistFn: chainEval.signedDist,
        inwardDir: vB,
        halfWidth: endB.width * 0.5 + 0.55,
        maxDeltaY: Math.max(0.32, deltaY + 0.26),
        maxBehind: maxProtrudeBehind + 0.35,
        blendDist: branchBlendDist,
        center: wallCenter,
        radius: Math.max(branchBlendDist + endB.width * 1.6, 3.8),
      };
      heightBlends.push(branchBlend);

      // Compute exact post-blend elevation at B's two start corners so bridge floor & curb
      // meet the spline's blended start cross-section with 0.000 mm vertical seam!
      blendedLeftB = [
        endB.leftPt[0],
        evalBlendedY(endB.leftPt[0], endB.leftPt[1], endB.leftPt[2], branchBlend),
        endB.leftPt[2],
      ];
      blendedRightB = [
        endB.rightPt[0],
        evalBlendedY(
          endB.rightPt[0],
          endB.rightPt[1],
          endB.rightPt[2],
          branchBlend
        ),
        endB.rightPt[2],
      ];
    }

    // 2. Cut the exact doorway along EVERY spanned segment of the parent wall chain
    //    so curved & sloped parent splines have zero leftover curb or skirt stubs!
    const dLeftWall = chainEval.signedDist(blendedLeftB[0], blendedLeftB[2]);
    const dRightWall = chainEval.signedDist(blendedRightB[0], blendedRightB[2]);
    const edgeCrossings = findSegmentChainCrossings(
      blendedLeftB,
      blendedRightB,
      doorwayChain
    );
    const emitsLedgeFloor =
      (edgeCrossings.length === 0 &&
        dLeftWall >= -1e-4 &&
        dRightWall >= -1e-4 &&
        (dLeftWall > 0.005 || dRightWall > 0.005 || doorwayChain.length > 2)) ||
      (edgeCrossings.length > 0 && (dLeftWall > 0.005 || dRightWall > 0.005));

    for (let k = 0; k + 1 < doorwayChain.length; k++) {
      const a = doorwayChain[k];
      const b = doorwayChain[k + 1];
      cutouts.push({
        ownerId: bestWall.ownerId,
        a,
        b,
        y: (a[1] + b[1]) * 0.5,
        preserveSkirt:
          isLedgeMode
            ? !(emitsLedgeFloor && bridgeThickness > 0.01)
            : endB.thickness <= 0.01,
      });
    }
    // Also remove endB's internal open-end skirt partition right at the joined doorway
    if (!endB.isPipe) {
      cutouts.push({
        ownerId: endB.ownerId,
        a: blendedLeftB,
        b: blendedRightB,
        y: (blendedLeftB[1] + blendedRightB[1]) * 0.5,
        skirtOnly: true,
      });
    }

    // 3. Exact bridge ground & wall extension on the obtuse side(s); trim acute side(s) cleanly!
    if (edgeCrossings.length === 0) {
      if (dLeftWall >= -1e-4 && dRightWall >= -1e-4) {
        // Entire start edge sits outside/on the wall -> stitch cleanly to EVERY vertex of doorwayChain
        if (dLeftWall > 0.005 || dRightWall > 0.005 || doorwayChain.length > 2) {
          for (let k = 0; k + 1 < doorwayChain.length; k++) {
            pushUpwardTri(
              addedSurfaceTriangles,
              blendedLeftB,
              doorwayChain[k],
              doorwayChain[k + 1],
              bridgeSurface,
              addedSkirtTriangles,
              bridgeThickness
            );
          }
          pushUpwardTri(
            addedSurfaceTriangles,
            blendedLeftB,
            doorwayChain[doorwayChain.length - 1],
            blendedRightB,
            bridgeSurface,
            addedSkirtTriangles,
            bridgeThickness
          );
          // For a pipe ledge, seal the front underside skirt directly beneath the pipe mouth
          if (isLedgeMode && endB.isPipe && bridgeThickness > 0.001) {
            addEdgeSkirt(
              addedSkirtTriangles,
              blendedLeftB,
              blendedRightB,
              vB[0],
              vB[1],
              bridgeThickness
            );
          }
        }
      }
    } else if (edgeCrossings.length === 1) {
      // Single exact crossing on the straight or curved parent wall polyline!
      const cross = edgeCrossings[0];
      if (dLeftWall > 0.005) {
        const leftChain = sliceChainPts(
          doorwayChain,
          0,
          doorwayChain[0],
          cross.chainPos,
          cross.point
        );
        for (let k = 0; k + 1 < leftChain.length; k++) {
          pushUpwardTri(
            addedSurfaceTriangles,
            blendedLeftB,
            leftChain[k],
            leftChain[k + 1],
            bridgeSurface,
            addedSkirtTriangles,
            bridgeThickness
          );
        }
        if (isLedgeMode && endB.isPipe && bridgeThickness > 0.001) {
          addEdgeSkirt(
            addedSkirtTriangles,
            blendedLeftB,
            cross.point,
            vB[0],
            vB[1],
            bridgeThickness
          );
        }
      }
      if (dRightWall > 0.005) {
        const rightChain = sliceChainPts(
          doorwayChain,
          cross.chainPos,
          cross.point,
          doorwayChain.length - 1,
          doorwayChain[doorwayChain.length - 1]
        );
        for (let k = 0; k + 1 < rightChain.length; k++) {
          pushUpwardTri(
            addedSurfaceTriangles,
            blendedRightB,
            rightChain[k + 1],
            rightChain[k],
            bridgeSurface,
            addedSkirtTriangles,
            bridgeThickness
          );
        }
        if (isLedgeMode && endB.isPipe && bridgeThickness > 0.001) {
          addEdgeSkirt(
            addedSkirtTriangles,
            cross.point,
            blendedRightB,
            vB[0],
            vB[1],
            bridgeThickness
          );
        }
      }
    } else {
      // Convex bulge poking through the middle of the branch start edge (2+ crossings):
      // bridge each outside corner cleanly up to its exact crossing on doorwayChain!
      const firstCross = edgeCrossings[0];
      const lastCross = edgeCrossings[edgeCrossings.length - 1];
      if (dLeftWall > 0.005) {
        const leftChain = sliceChainPts(
          doorwayChain,
          0,
          doorwayChain[0],
          firstCross.chainPos,
          firstCross.point
        );
        for (let k = 0; k + 1 < leftChain.length; k++) {
          pushUpwardTri(
            addedSurfaceTriangles,
            blendedLeftB,
            leftChain[k],
            leftChain[k + 1],
            bridgeSurface,
            addedSkirtTriangles,
            bridgeThickness
          );
        }
      }
      if (dRightWall > 0.005) {
        const rightChain = sliceChainPts(
          doorwayChain,
          lastCross.chainPos,
          lastCross.point,
          doorwayChain.length - 1,
          doorwayChain[doorwayChain.length - 1]
        );
        for (let k = 0; k + 1 < rightChain.length; k++) {
          pushUpwardTri(
            addedSurfaceTriangles,
            blendedRightB,
            rightChain[k + 1],
            rightChain[k],
            bridgeSurface,
            addedSkirtTriangles,
            bridgeThickness
          );
        }
      }
    }

    const handleBranchWall = (
      hit: {
        point: Vec3Tuple;
        tA: number;
        railTrimSegments?: Array<{ a: Vec3Tuple; b: Vec3Tuple }>;
      },
      cornerPt: Vec3Tuple,
      sideOut: [number, number],
      hasWall: boolean
    ) => {
      if (hit.tA < -0.008) {
        if (bridgeThickness > 0.001) {
          addEdgeSkirt(
            addedSkirtTriangles,
            cornerPt,
            hit.point,
            sideOut[0],
            sideOut[1],
            bridgeThickness
          );
        }
        if (hasWall || ledgeHasSideWalls) {
          pushCurbSegment(
            addedCurbs,
            hit.point,
            cornerPt,
            sideOut[0],
            sideOut[1],
            bridgeBumperW,
            bridgeBumperH,
            bridgeBumperMat
          );
          addedCurbs[addedCurbs.length - 1].ownerId = isLedgeMode
            ? bestWall.ownerId
            : endB.ownerId;
        }
      } else if (hit.tA > 0.008 && !(isLedgeMode && endB.isPipe)) {
        // Trim protruding wall & stone skirt back cleanly to `hit.point` on the wall line!
        if (hit.railTrimSegments && hit.railTrimSegments.length > 0) {
          for (const seg of hit.railTrimSegments) {
            cutouts.push({
              ownerId: endB.ownerId,
              a: seg.a,
              b: seg.b,
              y: (seg.a[1] + seg.b[1]) * 0.5,
            });
          }
        } else {
          cutouts.push({
            ownerId: endB.ownerId,
            a: cornerPt,
            b: hit.point,
            y: (cornerPt[1] + hit.point[1]) * 0.5,
          });
        }
      }
    };

    handleBranchWall(hitLeft, blendedLeftB, leftOutB, endB.hasLeftWall);
    handleBranchWall(hitRight, blendedRightB, rightOutB, endB.hasRightWall);

    // 4. Slice off ANY acute floor AND stone skirt of endB extending past wall into parent!
    //    Skip clipping when in `'ledge'` mode on a pipe (pipe keeps its full circular barrel)
    //    or when endB sits flush/outside a flat wall.
    let maxBulgeOut = 0;
    let isConvexCurve = doorwayChain.length > 2;
    const convexPlanes: HalfPlane2D[] = [];
    for (let k = 1; k + 1 < doorwayChain.length; k++) {
      const v = doorwayChain[k];
      const bulge =
        (v[0] - hitLeft.point[0]) * nChordX +
        (v[2] - hitLeft.point[2]) * nChordZ;
      if (bulge > maxBulgeOut) maxBulgeOut = bulge;
    }
    const protrudesPastWall =
      !(isLedgeMode && endB.isPipe) &&
      (rawDLeftWall < -0.005 || rawDRightWall < -0.005 || maxBulgeOut > 0.005);

    if (protrudesPastWall) {
      // Ground clips run BEFORE heightBlends, so center vertically on endB's pre-blend
      // entry height with a tight vertical window so upper spiral levels stay 100% intact.
      const halfCrossSlope = 0.5 * Math.abs(endB.leftPt[1] - endB.rightPt[1]);
      const clipMaxDeltaY = Math.max(0.28, halfCrossSlope + 0.22);
      const maxProtrude = Math.max(maxProtrudeBehind, maxBulgeOut);
      const halfSpanAlong = 0.5 * Math.abs(hitRight.tA - hitLeft.tA);
      const alongReach = Math.max(maxProtrude, halfSpanAlong);
      const latOf = (pt: Vec3Tuple): number =>
        Math.abs(
          -(pt[0] - wallCenter[0]) * vB[1] + (pt[2] - wallCenter[2]) * vB[0]
        );
      const maxCornerLat = Math.max(
        latOf(endB.leftPt),
        latOf(endB.rightPt),
        latOf(hitLeft.point),
        latOf(hitRight.point)
      );
      const clipHalfW = Math.max(endB.width * 0.5 + 0.18, maxCornerLat + 0.18);
      const clipRadius = Math.max(
        1.0,
        clipHalfW + alongReach + 0.45
      );
      // If parent wall bows convexly outward toward endB, subtract the exact convex
      // parent region (UNION of outward half-planes) so branch floor, curbs, and skirts
      // stay 100% intact right up to the curved parent wall without tangent over-clipping!
      if (isConvexCurve && maxBulgeOut > 0.005) {
        for (let k = 0; k + 1 < doorwayChain.length; k++) {
          const a = doorwayChain[k];
          const b = doorwayChain[k + 1];
          const sdx = b[0] - a[0];
          const sdz = b[2] - a[2];
          const sLen = detHypot(sdx, sdz);
          if (sLen < 1e-4) continue;
          let snx = -sdz / sLen;
          let snz = sdx / sLen;
          if (snx * nChordX + snz * nChordZ < 0) {
            snx = -snx;
            snz = -snz;
          }
          // Verify convexity: all other chain vertices must sit on the inward (<= 0) side
          for (let m = 0; m < doorwayChain.length; m++) {
            const vm = doorwayChain[m];
            const d = (vm[0] - a[0]) * snx + (vm[2] - a[2]) * snz;
            if (d > 0.015) {
              isConvexCurve = false;
              break;
            }
          }
          if (!isConvexCurve) break;
          convexPlanes.push({ px: a[0], pz: a[2], nx: snx, nz: snz });
        }
      } else {
        isConvexCurve = false;
      }

      groundClips.push({
        ownerId: endB.ownerId,
        px: hitLeft.point[0],
        pz: hitLeft.point[2],
        nx: nChordX,
        nz: nChordZ,
        center: [wallCenter[0], endB.center[1], wallCenter[2]],
        radius: clipRadius,
        maxDeltaY: clipMaxDeltaY,
        inwardDir: vB,
        halfWidth: clipHalfW,
        maxBehind: alongReach + 0.3,
        maxAhead: alongReach + 0.6,
        ...(isConvexCurve && convexPlanes.length >= 2 ? { convexPlanes } : {}),
      });
    }

    wallBranchCount++;
  }

  return {
    addedSurfaceTriangles,
    addedSkirtTriangles,
    addedCurbs,
    cutouts,
    groundClips,
    heightBlends,
    pipeMouthJoins,
    angledJoinCount,
    wallBranchCount,
  };
}

function evalBlendedY(
  x: number,
  y: number,
  z: number,
  blend: HeightBlendZone
): number {
  const dx = x - blend.center[0];
  const dz = z - blend.center[2];
  if (dx * dx + dz * dz > blend.radius * blend.radius) return y;
  if (blend.inwardDir && blend.halfWidth !== undefined) {
    const dAlong = dx * blend.inwardDir[0] + dz * blend.inwardDir[1];
    const dLat = Math.abs(-dx * blend.inwardDir[1] + dz * blend.inwardDir[0]);
    const allowedHalfW = blend.halfWidth + Math.max(0, dAlong) * 0.45;
    if (dLat > allowedHalfW || dAlong < -(blend.halfWidth + 0.6)) {
      return y;
    }
  }
  const dPlane = blend.signedDistFn
    ? blend.signedDistFn(x, z)
    : (x - blend.px) * blend.nx + (z - blend.pz) * blend.nz;
  if (dPlane >= blend.blendDist) return y;
  if (blend.maxBehind !== undefined && dPlane < -blend.maxBehind) return y;
  const targetY = blend.targetYFn ? blend.targetYFn(x, z) : blend.targetY;
  if (
    blend.maxDeltaY !== undefined &&
    Math.abs(y - targetY) > blend.maxDeltaY
  ) {
    return y;
  }
  if (dPlane <= 0) return targetY;
  const u = dPlane / blend.blendDist;
  const smooth = u * u * (3 - 2 * u);
  let s = smooth;
  if (blend.inwardDir) {
    const dAlong = dx * blend.inwardDir[0] + dz * blend.inwardDir[1];
    const tAlong = Math.max(0, Math.min(1, dAlong / blend.blendDist));
    const alongSmooth = tAlong * tAlong * (3 - 2 * tAlong);
    // On angled branches, let the lagging acute side catch up smoothly once well down
    // the branch while keeping exact s = 0 on the mating wall and exact s = 1 at blendDist.
    const catchup = 1 - detPow(1 - u, 1 + 2.2 * alongSmooth);
    s = smooth + (catchup - smooth) * alongSmooth * 0.85;
  }
  return targetY + (y - targetY) * s;
}

/**
 * Smoothly adjusts an owner's floor surface triangles, curb base segments, and skirt
 * vertices to match the parent segment's exact elevation (including sloped & curved
 * parent splines!) right along the mating boundary. Automatically subdivides coarse
 * triangles, skirts, and curb rails inside the blend zone so the smoothstep transition
 * is silky smooth with zero vertical steps or floating skirts.
 */
export function applyHeightBlendsToOwner(
  surfaceTris: PhysicsTriangle[],
  skirtTris: PhysicsTriangle[],
  curbs: CurbSegment[],
  blends: readonly HeightBlendZone[]
): CurbSegment[] {
  if (blends.length === 0) return curbs;

  let currentCurbs: CurbSegment[] = curbs;

  for (const blend of blends) {
    const r = blend.radius;
    const cx = blend.center[0];
    const cz = blend.center[2];

    const triInBlendRange = (t: PhysicsTriangle, isSkirt = false): boolean => {
      const minX = Math.min(t.a[0], t.b[0], t.c[0]);
      const maxX = Math.max(t.a[0], t.b[0], t.c[0]);
      const minZ = Math.min(t.a[2], t.b[2], t.c[2]);
      const maxZ = Math.max(t.a[2], t.b[2], t.c[2]);
      if (maxX < cx - r || minX > cx + r || maxZ < cz - r || minZ > cz + r) {
        return false;
      }
      // Skip triangles whose vertices are all unaffected by the blend (prevents
      // unneeded subdivision on the far loop or upper story of 180°–360° spiral ramps!)
      const topY = isSkirt ? Math.max(t.a[1], t.b[1], t.c[1]) : 0;
      const ya = isSkirt ? topY : t.a[1];
      const yb = isSkirt ? topY : t.b[1];
      const yc = isSkirt ? topY : t.c[1];
      const ay = evalBlendedY(t.a[0], ya, t.a[2], blend);
      const by = evalBlendedY(t.b[0], yb, t.b[2], blend);
      const cy = evalBlendedY(t.c[0], yc, t.c[2], blend);
      const mx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const my = isSkirt ? topY : (t.a[1] + t.b[1] + t.c[1]) / 3;
      const mz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      const mby = evalBlendedY(mx, my, mz, blend);
      return (
        Math.abs(ay - ya) > 1e-6 ||
        Math.abs(by - yb) > 1e-6 ||
        Math.abs(cy - yc) > 1e-6 ||
        Math.abs(mby - my) > 1e-6
      );
    };

    // 1. Floor surface triangles (subdivide coarse triangles inside blend zone for smooth ramping)
    const nextSurface: PhysicsTriangle[] = [];
    for (const tri of surfaceTris) {
      if (!triInBlendRange(tri)) {
        nextSurface.push(tri);
        continue;
      }

      const edgeMax = Math.max(
        detHypot(tri.b[0] - tri.a[0], tri.b[2] - tri.a[2]),
        detHypot(tri.c[0] - tri.b[0], tri.c[2] - tri.b[2]),
        detHypot(tri.a[0] - tri.c[0], tri.a[2] - tri.c[2])
      );
      const steps =
        edgeMax > 0.55 ? Math.min(10, Math.ceil(edgeMax / 0.45)) : 1;

      if (steps === 1) {
        const ay = evalBlendedY(tri.a[0], tri.a[1], tri.a[2], blend);
        const by = evalBlendedY(tri.b[0], tri.b[1], tri.b[2], blend);
        const cy = evalBlendedY(tri.c[0], tri.c[1], tri.c[2], blend);
        if (ay !== tri.a[1] || by !== tri.b[1] || cy !== tri.c[1]) {
          const na: Vec3Tuple = [tri.a[0], ay, tri.a[2]];
          const nb: Vec3Tuple = [tri.b[0], by, tri.b[2]];
          const nc: Vec3Tuple = [tri.c[0], cy, tri.c[2]];
          nextSurface.push({
            ...tri,
            a: na,
            b: nb,
            c: nc,
            normal: computeNormal(na, nb, nc),
          });
        } else {
          nextSurface.push(tri);
        }
        continue;
      }

      const grid: Vec3Tuple[][] = [];
      for (let rowIdx = 0; rowIdx <= steps; rowIdx++) {
        const row: Vec3Tuple[] = [];
        for (let colIdx = 0; colIdx <= steps - rowIdx; colIdx++) {
          const u = rowIdx / steps;
          const v = colIdx / steps;
          const w = 1 - u - v;
          const x = tri.a[0] * w + tri.b[0] * u + tri.c[0] * v;
          const y = tri.a[1] * w + tri.b[1] * u + tri.c[1] * v;
          const z = tri.a[2] * w + tri.b[2] * u + tri.c[2] * v;
          row.push([x, evalBlendedY(x, y, z, blend), z]);
        }
        grid.push(row);
      }

      const blendSmoothGroup = tri.smoothGroup ?? `blend:${blend.ownerId}`;
      for (let rowIdx = 0; rowIdx < steps; rowIdx++) {
        for (let colIdx = 0; colIdx < steps - rowIdx; colIdx++) {
          const p00 = grid[rowIdx][colIdx];
          const p10 = grid[rowIdx + 1][colIdx];
          const p01 = grid[rowIdx][colIdx + 1];
          const idx1 = nextSurface.length;
          pushTri(
            nextSurface,
            p00,
            p10,
            p01,
            tri.material,
            Boolean(tri.smoothSeam),
            blendSmoothGroup
          );
          if (tri.boostDirection && nextSurface[idx1]) {
            nextSurface[idx1].boostDirection = tri.boostDirection;
          }
          if (colIdx + 1 < steps - rowIdx) {
            const p11 = grid[rowIdx + 1][colIdx + 1];
            const idx2 = nextSurface.length;
            pushTri(
              nextSurface,
              p10,
              p11,
              p01,
              tri.material,
              Boolean(tri.smoothSeam),
              blendSmoothGroup
            );
            if (tri.boostDirection && nextSurface[idx2]) {
              nextSurface[idx2].boostDirection = tri.boostDirection;
            }
          }
        }
      }
    }
    surfaceTris.splice(0, surfaceTris.length, ...nextSurface);

    // 2. Wooden curb base segments (subdivide coarse rails inside blend zone so they hug hills)
    const nextCurbs: CurbSegment[] = [];
    for (const seg of currentCurbs) {
      if (seg.ownerId !== blend.ownerId) {
        nextCurbs.push(seg);
        continue;
      }
      const minX = Math.min(seg.p0[0], seg.p1[0]);
      const maxX = Math.max(seg.p0[0], seg.p1[0]);
      const minZ = Math.min(seg.p0[2], seg.p1[2]);
      const maxZ = Math.max(seg.p0[2], seg.p1[2]);
      if (maxX < cx - r || minX > cx + r || maxZ < cz - r || minZ > cz + r) {
        nextCurbs.push(seg);
        continue;
      }
      const segLen = detHypot(seg.p1[0] - seg.p0[0], seg.p1[2] - seg.p0[2]);
      const parts = segLen > 0.45 ? Math.min(12, Math.ceil(segLen / 0.4)) : 1;
      for (let k = 0; k < parts; k++) {
        const t0 = k / parts;
        const t1 = (k + 1) / parts;
        const ax = seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t0;
        const ay = seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t0;
        const az = seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t0;
        const bx = seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t1;
        const by = seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t1;
        const bz = seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t1;
        nextCurbs.push({
          ...seg,
          p0: [ax, evalBlendedY(ax, ay, az, blend), az],
          p1: [bx, evalBlendedY(bx, by, bz, blend), bz],
        });
      }
    }
    currentCurbs = nextCurbs;

    // 3. Stone skirt triangles (per-triangle top/bottom tracking so raising OR lowering stays watertight!)
    const nextSkirts: PhysicsTriangle[] = [];
    for (const tri of skirtTris) {
      if (!triInBlendRange(tri, true)) {
        nextSkirts.push(tri);
        continue;
      }
      const minY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
      const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      const ySpan = Math.max(1e-4, maxY - minY);
      const isBottomCap = tri.normal[1] < -0.45;

      const adjustSkirtVert = (x: number, y: number, z: number): Vec3Tuple => {
        const tTop = isBottomCap
          ? 0
          : Math.max(0, Math.min(1, (y - minY) / ySpan));
        const topBlended = evalBlendedY(x, maxY, z, blend);
        const dy = topBlended - maxY;
        // Top edge tracks blended floor; bottom edge stays grounded (or extends down when lowered)
        return [x, y + tTop * dy + (1 - tTop) * Math.min(0, dy), z];
      };

      const edgeXZ = Math.max(
        detHypot(tri.b[0] - tri.a[0], tri.b[2] - tri.a[2]),
        detHypot(tri.c[0] - tri.b[0], tri.c[2] - tri.b[2]),
        detHypot(tri.a[0] - tri.c[0], tri.a[2] - tri.c[2])
      );
      const steps =
        edgeXZ > 0.55 ? Math.min(12, Math.ceil(edgeXZ / 0.45)) : 1;

      if (steps === 1) {
        const na = adjustSkirtVert(tri.a[0], tri.a[1], tri.a[2]);
        const nb = adjustSkirtVert(tri.b[0], tri.b[1], tri.b[2]);
        const nc = adjustSkirtVert(tri.c[0], tri.c[1], tri.c[2]);
        nextSkirts.push({
          ...tri,
          a: na,
          b: nb,
          c: nc,
          normal: computeNormal(na, nb, nc),
        });
        continue;
      }

      const grid: Vec3Tuple[][] = [];
      for (let rowIdx = 0; rowIdx <= steps; rowIdx++) {
        const row: Vec3Tuple[] = [];
        for (let colIdx = 0; colIdx <= steps - rowIdx; colIdx++) {
          const u = rowIdx / steps;
          const v = colIdx / steps;
          const w = 1 - u - v;
          const x = tri.a[0] * w + tri.b[0] * u + tri.c[0] * v;
          const y = tri.a[1] * w + tri.b[1] * u + tri.c[1] * v;
          const z = tri.a[2] * w + tri.b[2] * u + tri.c[2] * v;
          row.push(adjustSkirtVert(x, y, z));
        }
        grid.push(row);
      }

      for (let rowIdx = 0; rowIdx < steps; rowIdx++) {
        for (let colIdx = 0; colIdx < steps - rowIdx; colIdx++) {
          const p00 = grid[rowIdx][colIdx];
          const p10 = grid[rowIdx + 1][colIdx];
          const p01 = grid[rowIdx][colIdx + 1];
          pushTri(nextSkirts, p00, p10, p01, tri.material, false);
          if (colIdx + 1 < steps - rowIdx) {
            const p11 = grid[rowIdx + 1][colIdx + 1];
            pushTri(nextSkirts, p10, p11, p01, tri.material, false);
          }
        }
      }
    }
    skirtTris.splice(0, skirtTris.length, ...nextSkirts);
  }

  return currentCurbs;
}

/**
 * Splits/trims `CurbSegment`s cleanly against all `CurbCutout` doorway & inner-miter intervals.
 */
export function applyCurbCutouts(
  segments: readonly CurbSegment[],
  cutouts: readonly CurbCutout[]
): CurbSegment[] {
  const realSegments = segments.filter((s) => !s.virtualOpen);
  if (cutouts.length === 0) return realSegments;

  let current: CurbSegment[] = realSegments;

  for (const cut of cutouts) {
    if (cut.skirtOnly) continue;
    const cdx = cut.b[0] - cut.a[0];
    const cdz = cut.b[2] - cut.a[2];
    const cLen = detHypot(cdx, cdz);
    if (cLen < 1e-4) continue;
    const ux = cdx / cLen;
    const uz = cdz / cLen;
    const nx = -uz;
    const nz = ux;

    const nextList: CurbSegment[] = [];
    for (const seg of current) {
      if (seg.ownerId !== cut.ownerId) {
        nextList.push(seg);
        continue;
      }

      const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
      if (Math.abs(segY - cut.y) > 0.32) {
        nextList.push(seg);
        continue;
      }

      const d0 = Math.abs(
        (seg.p0[0] - cut.a[0]) * nx + (seg.p0[2] - cut.a[2]) * nz
      );
      const d1 = Math.abs(
        (seg.p1[0] - cut.a[0]) * nx + (seg.p1[2] - cut.a[2]) * nz
      );
      if (d0 > 0.09 || d1 > 0.09) {
        nextList.push(seg);
        continue;
      }

      const s0 = (seg.p0[0] - cut.a[0]) * ux + (seg.p0[2] - cut.a[2]) * uz;
      const s1 = (seg.p1[0] - cut.a[0]) * ux + (seg.p1[2] - cut.a[2]) * uz;
      const segMin = Math.min(s0, s1);
      const segMax = Math.max(s0, s1);
      const pad = 0.012;

      if (segMax <= -pad || segMin >= cLen + pad) {
        nextList.push(seg);
        continue;
      }
      if (segMin >= -pad && segMax <= cLen + pad) {
        continue;
      }

      const span = s1 - s0;
      if (Math.abs(span) < 1e-5) continue;

      const lerpPt = (t: number): Vec3Tuple => [
        seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
        seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
        seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
      ];

      const tA = (0 - s0) / span;
      const tB = (cLen - s0) / span;
      const tLo = Math.max(0, Math.min(tA, tB));
      const tHi = Math.min(1, Math.max(tA, tB));

      if (tLo > 0.005) {
        nextList.push({
          ...seg,
          p0: [...seg.p0],
          p1: lerpPt(tLo),
        });
      }
      if (tHi < 0.995) {
        nextList.push({
          ...seg,
          p0: lerpPt(tHi),
          p1: [...seg.p1],
        });
      }
    }

    current = nextList;
  }

  return current;
}

function projectPointOnSegXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple
): { t: number; dist: number; point: Vec3Tuple } {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const lenSq = dx * dx + dz * dz;
  const t =
    lenSq > 1e-8
      ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[2]) * dz) / lenSq))
      : 0;
  const cx = a[0] + dx * t;
  const cy = a[1] + (b[1] - a[1]) * t;
  const cz = a[2] + dz * t;
  return {
    t,
    dist: detHypot(px - cx, pz - cz),
    point: [cx, cy, cz],
  };
}

function lerpCurbPt(seg: CurbSegment, t: number): Vec3Tuple {
  return [
    seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
    seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
    seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
  ];
}

/**
 * Removes perimeter bumper wall spans specified by two-point `WallOpening`s.
 * Supports straight walls (mid-wall doorways), curved pieces, splines, and
 * freeform polygons by tracing the shortest curb path between `pointA` and `pointB`!
 */
export function applyWallOpenings(
  segments: readonly CurbSegment[],
  openings: readonly WallOpening[]
): CurbSegment[] {
  if (openings.length === 0) return [...segments];
  let current: CurbSegment[] = [...segments];

  for (const opening of openings) {
    const a = opening.pointA;
    const b = opening.pointB;
    if (detHypot(b[0] - a[0], b[2] - a[2]) < 0.04) continue;

    // Group segments by ownerId so we can trace connected curb chains on the piece
    const ownerGroups = new Map<string, number[]>();
    for (let i = 0; i < current.length; i++) {
      const oid = current[i].ownerId ?? '__none__';
      let list = ownerGroups.get(oid);
      if (!list) {
        list = [];
        ownerGroups.set(oid, list);
      }
      list.push(i);
    }

    const findBestOwnerMatch = (
      oid: string
    ): {
      idxA: number;
      tA: number;
      distA: number;
      idxB: number;
      tB: number;
      distB: number;
    } | null => {
      const indices = ownerGroups.get(oid);
      if (!indices || indices.length === 0) return null;
      let idxA = -1;
      let tA = 0;
      let distA = Infinity;
      let idxB = -1;
      let tB = 0;
      let distB = Infinity;
      for (const idx of indices) {
        const seg = current[idx];
        const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
        if (Math.abs(segY - a[1]) <= 0.75) {
          const pA = projectPointOnSegXZ(a[0], a[2], seg.p0, seg.p1);
          if (pA.dist < distA) {
            distA = pA.dist;
            idxA = idx;
            tA = pA.t;
          }
        }
        if (Math.abs(segY - b[1]) <= 0.75) {
          const pB = projectPointOnSegXZ(b[0], b[2], seg.p0, seg.p1);
          if (pB.dist < distB) {
            distB = pB.dist;
            idxB = idx;
            tB = pB.t;
          }
        }
      }
      if (idxA < 0 || idxB < 0 || distA > 0.45 || distB > 0.45) return null;
      return { idxA, tA, distA, idxB, tB, distB };
    };

    let targetOwner = opening.ownerId;
    let match = targetOwner ? findBestOwnerMatch(targetOwner) : null;
    if (!match) {
      let bestScore = Infinity;
      for (const oid of ownerGroups.keys()) {
        const m = findBestOwnerMatch(oid);
        if (m && m.distA + m.distB < bestScore) {
          bestScore = m.distA + m.distB;
          match = m;
          targetOwner = oid;
        }
      }
    }

    let appliedChainCut = false;

    if (match && targetOwner) {
      if (match.idxA === match.idxB) {
        // Both points lie on the exact same curb segment: cleanly carve out [tLo, tHi]!
        const seg = current[match.idxA];
        const tLo = Math.min(match.tA, match.tB);
        const tHi = Math.max(match.tA, match.tB);
        const replacement: CurbSegment[] = [];
        if (tLo > 0.005) {
          replacement.push({
            ...seg,
            p0: [...seg.p0],
            p1: lerpCurbPt(seg, tLo),
          });
        }
        if (tHi < 0.995) {
          replacement.push({
            ...seg,
            p0: lerpCurbPt(seg, tHi),
            p1: [...seg.p1],
          });
        }
        current.splice(match.idxA, 1, ...replacement);
        appliedChainCut = true;
      } else {
        // Trace the shortest connected curb path along this owner between segA and segB
        const indices = ownerGroups.get(targetOwner) ?? [];
        const nodes: Array<{ x: number; z: number }> = [];
        const findOrAddNode = (pt: Vec3Tuple): number => {
          for (let i = 0; i < nodes.length; i++) {
            if (detHypot(nodes[i].x - pt[0], nodes[i].z - pt[2]) < 0.08) {
              return i;
            }
          }
          nodes.push({ x: pt[0], z: pt[2] });
          return nodes.length - 1;
        };

        interface GraphEdge {
          segIdx: number;
          toNode: number;
          len: number;
        }
        const adj: GraphEdge[][] = [];
        const segNodes = new Map<number, [number, number, number]>();
        for (const idx of indices) {
          const seg = current[idx];
          const n0 = findOrAddNode(seg.p0);
          const n1 = findOrAddNode(seg.p1);
          while (adj.length < nodes.length) adj.push([]);
          const len = detHypot(
            seg.p1[0] - seg.p0[0],
            seg.p1[2] - seg.p0[2]
          );
          segNodes.set(idx, [n0, n1, len]);
          if (idx !== match.idxA && idx !== match.idxB) {
            adj[n0].push({ segIdx: idx, toNode: n1, len });
            adj[n1].push({ segIdx: idx, toNode: n0, len });
          }
        }

        const shortestBetweenNodes = (
          startNode: number,
          endNode: number
        ): { dist: number; segs: number[] } | null => {
          if (startNode === endNode) return { dist: 0, segs: [] };
          const dist = new Array<number>(nodes.length).fill(Infinity);
          const prevNode = new Array<number>(nodes.length).fill(-1);
          const prevSeg = new Array<number>(nodes.length).fill(-1);
          const visited = new Array<boolean>(nodes.length).fill(false);
          dist[startNode] = 0;

          for (let step = 0; step < nodes.length; step++) {
            let u = -1;
            let best = Infinity;
            for (let i = 0; i < nodes.length; i++) {
              if (!visited[i] && dist[i] < best) {
                best = dist[i];
                u = i;
              }
            }
            if (u < 0 || u === endNode) break;
            visited[u] = true;
            for (const e of adj[u] ?? []) {
              const nd = dist[u] + e.len;
              if (nd < dist[e.toNode]) {
                dist[e.toNode] = nd;
                prevNode[e.toNode] = u;
                prevSeg[e.toNode] = e.segIdx;
              }
            }
          }
          if (!Number.isFinite(dist[endNode])) return null;
          const pathSegs: number[] = [];
          let cur = endNode;
          while (cur !== startNode && prevNode[cur] >= 0) {
            pathSegs.push(prevSeg[cur]);
            cur = prevNode[cur];
          }
          return { dist: dist[endNode], segs: pathSegs };
        };

        const infoA = segNodes.get(match.idxA)!;
        const infoB = segNodes.get(match.idxB)!;
        let bestChoice: {
          totalDist: number;
          endA: 0 | 1;
          endB: 0 | 1;
          midSegs: number[];
        } | null = null;

        for (const endA of [0, 1] as const) {
          for (const endB of [0, 1] as const) {
            const nodeA = endA === 0 ? infoA[0] : infoA[1];
            const nodeB = endB === 0 ? infoB[0] : infoB[1];
            const res = shortestBetweenNodes(nodeA, nodeB);
            if (!res) continue;
            const partA =
              endA === 0 ? match.tA * infoA[2] : (1 - match.tA) * infoA[2];
            const partB =
              endB === 0 ? match.tB * infoB[2] : (1 - match.tB) * infoB[2];
            const totalDist = partA + res.dist + partB;
            if (!bestChoice || totalDist < bestChoice.totalDist) {
              bestChoice = { totalDist, endA, endB, midSegs: res.segs };
            }
          }
        }

        if (bestChoice) {
          const removeSet = new Set<number>(bestChoice.midSegs);
          const nextList: CurbSegment[] = [];
          for (let i = 0; i < current.length; i++) {
            if (removeSet.has(i)) continue;
            const seg = current[i];
            if (i === match.idxA) {
              if (bestChoice.endA === 1 && match.tA > 0.005) {
                nextList.push({
                  ...seg,
                  p0: [...seg.p0],
                  p1: lerpCurbPt(seg, match.tA),
                });
              } else if (bestChoice.endA === 0 && match.tA < 0.995) {
                nextList.push({
                  ...seg,
                  p0: lerpCurbPt(seg, match.tA),
                  p1: [...seg.p1],
                });
              }
            } else if (i === match.idxB) {
              if (bestChoice.endB === 1 && match.tB > 0.005) {
                nextList.push({
                  ...seg,
                  p0: [...seg.p0],
                  p1: lerpCurbPt(seg, match.tB),
                });
              } else if (bestChoice.endB === 0 && match.tB < 0.995) {
                nextList.push({
                  ...seg,
                  p0: lerpCurbPt(seg, match.tB),
                  p1: [...seg.p1],
                });
              }
            } else {
              nextList.push(seg);
            }
          }
          current = nextList;
          appliedChainCut = true;
        }
      }
    }

    if (!appliedChainCut) {
      // Fallback: straight line-band cutout along pointA -> pointB
      const cdx = b[0] - a[0];
      const cdz = b[2] - a[2];
      const cLen = detHypot(cdx, cdz);
      if (cLen < 1e-4) continue;
      const ux = cdx / cLen;
      const uz = cdz / cLen;
      const nx = -uz;
      const nz = ux;
      const midY = (a[1] + b[1]) * 0.5;

      const nextList: CurbSegment[] = [];
      for (const seg of current) {
        if (opening.ownerId && seg.ownerId !== opening.ownerId) {
          nextList.push(seg);
          continue;
        }
        const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
        if (Math.abs(segY - midY) > 0.65) {
          nextList.push(seg);
          continue;
        }
        const d0 = Math.abs((seg.p0[0] - a[0]) * nx + (seg.p0[2] - a[2]) * nz);
        const d1 = Math.abs((seg.p1[0] - a[0]) * nx + (seg.p1[2] - a[2]) * nz);
        if (d0 > 0.22 || d1 > 0.22) {
          nextList.push(seg);
          continue;
        }
        const s0 = (seg.p0[0] - a[0]) * ux + (seg.p0[2] - a[2]) * uz;
        const s1 = (seg.p1[0] - a[0]) * ux + (seg.p1[2] - a[2]) * uz;
        const segMin = Math.min(s0, s1);
        const segMax = Math.max(s0, s1);
        const pad = 0.02;
        if (segMax <= -pad || segMin >= cLen + pad) {
          nextList.push(seg);
          continue;
        }
        if (segMin >= -pad && segMax <= cLen + pad) {
          continue;
        }
        const span = s1 - s0;
        if (Math.abs(span) < 1e-5) continue;
        const tA = (0 - s0) / span;
        const tB = (cLen - s0) / span;
        const tLo = Math.max(0, Math.min(tA, tB));
        const tHi = Math.min(1, Math.max(tA, tB));
        if (tLo > 0.005) {
          nextList.push({ ...seg, p0: [...seg.p0], p1: lerpCurbPt(seg, tLo) });
        }
        if (tHi < 0.995) {
          nextList.push({ ...seg, p0: lerpCurbPt(seg, tHi), p1: [...seg.p1] });
        }
      }
      current = nextList;
    }
  }

  return current;
}

/**
 * Clips an owner's curb segments cleanly against a half-plane `(x - px)*nx + (z - pz)*nz >= 0`
 * within `radius` of `center` so even curved splines can NEVER poke wooden rails past a
 * straight wall or end boundary into the parent segment!
 */
export function clipCurbsByHalfPlaneNear(
  segments: readonly CurbSegment[],
  clip: PlaneClipZone
): CurbSegment[] {
  const out: CurbSegment[] = [];
  const rSq = clip.radius * clip.radius;

  for (const seg of segments) {
    if (seg.ownerId !== clip.ownerId) {
      out.push(seg);
      continue;
    }
    const mx = (seg.p0[0] + seg.p1[0]) * 0.5;
    const my = (seg.p0[1] + seg.p1[1]) * 0.5;
    const mz = (seg.p0[2] + seg.p1[2]) * 0.5;
    const dx = mx - clip.center[0];
    const dz = mz - clip.center[2];
    const maxDY = clip.maxDeltaY ?? 0.85;
    if (dx * dx + dz * dz > rSq || Math.abs(my - clip.center[1]) > maxDY) {
      out.push(seg);
      continue;
    }
    if (clip.inwardDir && clip.halfWidth !== undefined) {
      const dAlong = dx * clip.inwardDir[0] + dz * clip.inwardDir[1];
      const dLat = Math.abs(-dx * clip.inwardDir[1] + dz * clip.inwardDir[0]);
      const allowedHalfW = clip.halfWidth + Math.max(0, dAlong) * 0.25;
      const minAlong = -(clip.maxBehind ?? clip.halfWidth + 0.8);
      const maxAlong = clip.maxAhead ?? Infinity;
      if (dLat > allowedHalfW || dAlong < minAlong || dAlong > maxAlong) {
        out.push(seg);
        continue;
      }
    }

    if (clip.convexPlanes && clip.convexPlanes.length >= 2) {
      // Exact subtraction of the convex parent interior: keep UNION of outward half-planes
      let a: Vec3Tuple = [...seg.p0];
      let b: Vec3Tuple = [...seg.p1];
      let hasRem = true;
      for (const pl of clip.convexPlanes) {
        const da = (a[0] - pl.px) * pl.nx + (a[2] - pl.pz) * pl.nz;
        const db = (b[0] - pl.px) * pl.nx + (b[2] - pl.pz) * pl.nz;
        if (da >= -1e-4 && db >= -1e-4) {
          out.push({ ...seg, p0: a, p1: b });
          hasRem = false;
          break;
        }
        if (da <= 1e-4 && db <= 1e-4) {
          continue; // still inside this half-plane; test next plane
        }
        const t = da / (da - db);
        const inter: Vec3Tuple = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ];
        if (da > 0) {
          out.push({ ...seg, p0: a, p1: inter });
          a = inter;
        } else {
          out.push({ ...seg, p0: inter, p1: b });
          b = inter;
        }
      }
      // If `hasRem` is still true after all planes, the remainder lies strictly inside
      // the convex parent spline -> discard!
      void hasRem;
      continue;
    }

    const d0 = (seg.p0[0] - clip.px) * clip.nx + (seg.p0[2] - clip.pz) * clip.nz;
    const d1 = (seg.p1[0] - clip.px) * clip.nx + (seg.p1[2] - clip.pz) * clip.nz;

    if (d0 >= -1e-4 && d1 >= -1e-4) {
      out.push(seg);
      continue;
    }
    if (d0 <= 1e-4 && d1 <= 1e-4) {
      continue; // completely behind mating plane -> remove!
    }

    const t = d0 / (d0 - d1);
    const inter: Vec3Tuple = [
      seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
      seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
      seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
    ];
    if (d0 > 0) {
      out.push({ ...seg, p0: [...seg.p0], p1: inter });
    } else {
      out.push({ ...seg, p0: inter, p1: [...seg.p1] });
    }
  }

  return out;
}

function clipTriangleByHalfPlane(
  tri: PhysicsTriangle,
  px: number,
  pz: number,
  nx: number,
  nz: number,
  out: PhysicsTriangle[]
): void {
  const verts: Vec3Tuple[] = [tri.a, tri.b, tri.c];
  const dists = verts.map((v) => (v[0] - px) * nx + (v[2] - pz) * nz);

  if (dists[0] >= -1e-5 && dists[1] >= -1e-5 && dists[2] >= -1e-5) {
    out.push(tri);
    return;
  }
  if (dists[0] <= 1e-5 && dists[1] <= 1e-5 && dists[2] <= 1e-5) {
    return;
  }

  const kept: Vec3Tuple[] = [];
  for (let i = 0; i < 3; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % 3];
    const da = dists[i];
    const db = dists[(i + 1) % 3];
    const aIn = da >= -1e-6;
    const bIn = db >= -1e-6;
    if (aIn) kept.push(a);
    if (aIn !== bIn) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
      kept.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ]);
    }
  }

  for (let k = 1; k + 1 < kept.length; k++) {
    pushOrientedTri(
      out,
      kept[0],
      kept[k],
      kept[k + 1],
      tri.normal,
      tri.material,
      Boolean(tri.smoothSeam),
      tri.smoothGroup
    );
  }
}

function splitPolyByHalfPlane3D(
  poly: readonly Vec3Tuple[],
  px: number,
  pz: number,
  nx: number,
  nz: number
): { outside: Vec3Tuple[]; inside: Vec3Tuple[] } {
  const outside: Vec3Tuple[] = [];
  const inside: Vec3Tuple[] = [];
  const n = poly.length;
  if (n < 3) return { outside, inside };

  const dists = poly.map((v) => (v[0] - px) * nx + (v[2] - pz) * nz);
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = dists[i];
    const db = dists[(i + 1) % n];
    const aOut = da >= -1e-6;
    const bOut = db >= -1e-6;
    const aIn = da <= 1e-6;
    const bIn = db <= 1e-6;
    if (aOut) outside.push(a);
    if (aIn) inside.push(a);
    if ((da > 1e-6 && db < -1e-6) || (da < -1e-6 && db > 1e-6)) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
      const inter: Vec3Tuple = [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ];
      outside.push(inter);
      inside.push(inter);
    } else if (aOut !== bOut && aIn === bIn) {
      // Degenerate touch handled cleanly by inclusive endpoints above
    }
  }
  return { outside, inside };
}

/**
 * Exact CSG subtraction of a convex parent region (`d_k < 0` for ALL planes `k`)
 * from a single triangle: emits the UNION of outward pieces cleanly with zero
 * tangent over-clipping along curved parent walls!
 */
function clipTriangleOutsideConvexPlanes(
  tri: PhysicsTriangle,
  planes: readonly HalfPlane2D[],
  out: PhysicsTriangle[]
): void {
  let rem: Vec3Tuple[] = [tri.a, tri.b, tri.c];
  for (const pl of planes) {
    let allOut = true;
    let allIn = true;
    for (const v of rem) {
      const d = (v[0] - pl.px) * pl.nx + (v[2] - pl.pz) * pl.nz;
      if (d < -1e-5) allOut = false;
      if (d > 1e-5) allIn = false;
    }
    if (allOut) {
      for (let k = 1; k + 1 < rem.length; k++) {
        pushOrientedTri(
          out,
          rem[0],
          rem[k],
          rem[k + 1],
          tri.normal,
          tri.material,
          Boolean(tri.smoothSeam),
          tri.smoothGroup
        );
      }
      return;
    }
    if (allIn) {
      continue; // still inside this half-plane; check next plane
    }
    const { outside, inside } = splitPolyByHalfPlane3D(
      rem,
      pl.px,
      pl.pz,
      pl.nx,
      pl.nz
    );
    for (let k = 1; k + 1 < outside.length; k++) {
      pushOrientedTri(
        out,
        outside[0],
        outside[k],
        outside[k + 1],
        tri.normal,
        tri.material,
        Boolean(tri.smoothSeam),
        tri.smoothGroup
      );
    }
    rem = inside;
    if (rem.length < 3) return;
  }
  // Remainder after all planes lies strictly inside the convex parent -> discard!
}

/**
 * Clips an owner's floor OR vertical stone skirt triangles cleanly against a half-plane
 * (or subtracts a convex curved parent region via `convexPlanes`) within `radius` of
 * `center`, preventing z-fighting overlaps AND cutting off protruding side skirts!
 */
export function clipTrianglesByHalfPlaneNear(
  triangles: readonly PhysicsTriangle[],
  px: number,
  pz: number,
  nx: number,
  nz: number,
  center: Vec3Tuple,
  radius: number,
  includeVertical = false,
  maxDeltaY = 0.85,
  convexPlanes?: readonly HalfPlane2D[],
  inwardDir?: [number, number],
  halfWidth?: number,
  maxBehind?: number,
  maxAhead?: number
): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = [];
  const rSq = radius * radius;

  for (const tri of triangles) {
    if (!includeVertical && tri.normal[1] < 0.2) {
      out.push(tri);
      continue;
    }
    const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
    const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
    const isBottomCap = includeVertical && tri.normal[1] < -0.45;
    const refY = includeVertical
      ? Math.max(tri.a[1], tri.b[1], tri.c[1])
      : (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
    const dx = cx - center[0];
    const dz = cz - center[2];
    const yAbove = refY - center[1];
    const minYAllowed = isBottomCap ? -(maxDeltaY + 0.5) : -maxDeltaY;
    if (dx * dx + dz * dz > rSq || yAbove > maxDeltaY || yAbove < minYAllowed) {
      out.push(tri);
      continue;
    }
    const triInCorridor = (
      px: number,
      pz: number,
      inward: [number, number],
      hw: number,
      minA: number,
      maxA: number
    ): boolean => {
      const lx = px - center[0];
      const lz = pz - center[2];
      const dAlong = lx * inward[0] + lz * inward[1];
      const dLat = Math.abs(-lx * inward[1] + lz * inward[0]);
      const allowedHalfW = hw + Math.max(0, dAlong) * 0.25;
      return dLat <= allowedHalfW && dAlong >= minA && dAlong <= maxA;
    };
    if (inwardDir && halfWidth !== undefined) {
      const minAlong = -(maxBehind ?? halfWidth + 0.8);
      const maxAlong = maxAhead ?? Infinity;
      if (!triInCorridor(cx, cz, inwardDir, halfWidth, minAlong, maxAlong)) {
        out.push(tri);
        continue;
      }
    }
    if (convexPlanes && convexPlanes.length >= 2) {
      clipTriangleOutsideConvexPlanes(tri, convexPlanes, out);
    } else {
      clipTriangleByHalfPlane(tri, px, pz, nx, nz, out);
    }
  }

  return out;
}

/**
 * Cuts out vertical stone skirt triangles lying directly underneath any `CurbCutout`
 * interval `[cut.a, cut.b]` so opened doorways and trimmed inner miter rails have NO
 * leftover stone side-wall poking across the junction!
 */
export function applySkirtCutouts(
  skirtTriangles: readonly PhysicsTriangle[],
  ownerId: string,
  cutouts: readonly CurbCutout[]
): PhysicsTriangle[] {
  const relevant = cutouts.filter(
    (c) => c.ownerId === ownerId && !c.preserveSkirt
  );
  if (relevant.length === 0) return [...skirtTriangles];

  let current: PhysicsTriangle[] = [...skirtTriangles];

  for (const cut of relevant) {
    const cdx = cut.b[0] - cut.a[0];
    const cdz = cut.b[2] - cut.a[2];
    const cLen = detHypot(cdx, cdz);
    if (cLen < 1e-4) continue;
    const ux = cdx / cLen;
    const uz = cdz / cLen;
    const nx = -uz;
    const nz = ux;

    const nextList: PhysicsTriangle[] = [];
    for (const tri of current) {
      // Check if all 3 vertices lie along the vertical wall plane of `[cut.a, cut.b]`
      const dA = Math.abs(
        (tri.a[0] - cut.a[0]) * nx + (tri.a[2] - cut.a[2]) * nz
      );
      const dB = Math.abs(
        (tri.b[0] - cut.a[0]) * nx + (tri.b[2] - cut.a[2]) * nz
      );
      const dC = Math.abs(
        (tri.c[0] - cut.a[0]) * nx + (tri.c[2] - cut.a[2]) * nz
      );
      const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      if (dA > 0.1 || dB > 0.1 || dC > 0.1 || Math.abs(maxY - cut.y) > 0.38) {
        nextList.push(tri);
        continue;
      }

      const sA = (tri.a[0] - cut.a[0]) * ux + (tri.a[2] - cut.a[2]) * uz;
      const sB = (tri.b[0] - cut.a[0]) * ux + (tri.b[2] - cut.a[2]) * uz;
      const sC = (tri.c[0] - cut.a[0]) * ux + (tri.c[2] - cut.a[2]) * uz;
      const sMin = Math.min(sA, sB, sC);
      const sMax = Math.max(sA, sB, sC);
      const pad = 0.01;

      if (sMax <= -pad || sMin >= cLen + pad) {
        nextList.push(tri);
        continue;
      }
      if (sMin >= -pad && sMax <= cLen + pad) {
        continue; // completely inside doorway cutout -> remove!
      }

      // Keep portions strictly before s = 0 (s <= 0) AND strictly after s = cLen (s >= cLen)
      if (sMin < -pad) {
        clipTriangleByHalfPlane(tri, cut.a[0], cut.a[2], -ux, -uz, nextList);
      }
      if (sMax > cLen + pad) {
        clipTriangleByHalfPlane(tri, cut.b[0], cut.b[2], ux, uz, nextList);
      }
    }

    current = nextList;
  }

  return current;
}
