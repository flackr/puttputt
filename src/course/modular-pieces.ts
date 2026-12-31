import { detAtan2, detCos, detHypot, detSin } from '../core/det-math.ts';
import type {
  EntityOwnerRef,
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import type {
  ModularPieceInstance,
  PolygonBorderStyle,
  SlopeProfileKind,
} from './schema.ts';
import { buildRockWallSegments } from './water-builder.ts';

export interface PieceSocket {
  name: string;
  position: Vec3Tuple;
  yawDeg: number;
  /** Optional vertical pitch angle in degrees at this socket (0 = horizontal, +45 = climbing, 180 = inverted). */
  pitchDeg?: number;
  width: number;
  /** True for pedestrian walkway connector / walkway spline attachment sockets. */
  walkway?: boolean;
}

export interface CurbSegment {
  p0: Vec3Tuple;
  p1: Vec3Tuple;
  out: [number, number];
  width: number;
  height: number;
  material: SurfaceMaterialId;
  borderStyle?: PolygonBorderStyle;
  ownerId?: string;
  /**
   * True for explicitly open edges (e.g. `green_pad.openEdges`): excluded from
   * rendered bumper curbs when unconnected, but exposed to `resolveHoleJunctions`
   * so any wider track meeting the open edge still auto-extends its floor, skirts,
   * and side rails seamlessly into the adjacent diagonal walls.
   */
  virtualOpen?: boolean;
}

export interface CurbBuildOptions {
  deferCurbs?: boolean;
  /** Force regular-grid remeshing of flat/unsculpted polygons (used for terrain carving around ponds/rivers/sunken greens). */
  forceSubdivide?: boolean;
  /** Signed left-side-up bank angle (radians) at entry (t = 0). Defaults to uniform piece bank. */
  startLeftBankRad?: number;
  /** Signed left-side-up bank angle (radians) at exit (t = 1). Defaults to uniform piece bank. */
  endLeftBankRad?: number;
}

/**
 * Returns a Track piece's canonical left-side-up bank angle in radians looking
 * forward along the piece from entry to exit.
 * (Curved tracks turning left have outer edge on the right, so positive `bankDeg`
 * raises the right edge -> negative left-side-up bank.)
 */
export function getPieceLeftBankRad(
  piece: ModularPieceInstance,
  overrideDeg?: number
): number {
  const deg = overrideDeg ?? piece.bankDeg ?? 0;
  const clamped = Math.max(-85, Math.min(85, deg));
  const bankRad = (clamped * Math.PI) / 180;
  if (Math.abs(bankRad) < 1e-6) return 0;
  const rawAngle = piece.angleDeg ?? (piece.kind === 'curve' ? 90 : 0);
  return Math.abs(rawAngle) > 0.5 && rawAngle < 0 ? -bankRad : bankRad;
}

/**
 * Resolves effective per-side rail heights for any modular Track piece,
 * honoring explicit `bumper*Height` overrides first and falling back to the
 * simple boolean toggles (`bumperLeft/Right/Back/Front/Inner/Outer`) * `bumperHeight`.
 */
export function resolvePieceRailHeights(piece: ModularPieceInstance): {
  leftH: number;
  rightH: number;
  backH: number;
  frontH: number;
  defaultH: number;
} {
  const defaultH = Math.max(0, piece.bumperHeight ?? 0.12);
  const rawAngle = piece.angleDeg ?? (piece.kind === 'curve' ? 90 : 0);
  const isCurved = Math.abs(rawAngle) > 0.5;
  const sign = rawAngle >= 0 ? 1 : -1;
  const defaultSide = piece.kind !== 'bridge';

  const leftBool =
    piece.bumperLeft ??
    (isCurved
      ? sign > 0
        ? (piece.bumperOuter ?? defaultSide)
        : (piece.bumperInner ?? defaultSide)
      : defaultSide);
  const rightBool =
    piece.bumperRight ??
    (isCurved
      ? sign > 0
        ? (piece.bumperInner ?? defaultSide)
        : (piece.bumperOuter ?? defaultSide)
      : defaultSide);

  const leftH =
    typeof piece.bumperLeftHeight === 'number' &&
    Number.isFinite(piece.bumperLeftHeight)
      ? Math.max(0, piece.bumperLeftHeight)
      : leftBool
        ? defaultH
        : 0;
  const rightH =
    typeof piece.bumperRightHeight === 'number' &&
    Number.isFinite(piece.bumperRightHeight)
      ? Math.max(0, piece.bumperRightHeight)
      : rightBool
        ? defaultH
        : 0;
  const backH =
    typeof piece.bumperBackHeight === 'number' &&
    Number.isFinite(piece.bumperBackHeight)
      ? Math.max(0, piece.bumperBackHeight)
      : piece.bumperBack
        ? defaultH
        : 0;
  const frontH =
    typeof piece.bumperFrontHeight === 'number' &&
    Number.isFinite(piece.bumperFrontHeight)
      ? Math.max(0, piece.bumperFrontHeight)
      : piece.bumperFront
        ? defaultH
        : 0;

  return { leftH, rightH, backH, frontH, defaultH };
}

function evalBankLift(
  t: number,
  startLift: number,
  midLift: number,
  endLift: number
): number {
  if (t <= 0.5) {
    const u = t * 2;
    const s = u * u * (3 - 2 * u);
    return startLift + (midLift - startLift) * s;
  }
  const u = (t - 0.5) * 2;
  const s = u * u * (3 - 2 * u);
  return midLift + (endLift - midLift) * s;
}

export interface GeneratedPieceGeometry {
  surfaceTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  sockets: PieceSocket[];
  curbSegments: CurbSegment[];
}

export function computeNormal(
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple
): Vec3Tuple {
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

export function pushTri(
  list: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam = false,
  smoothGroup?: string
): void {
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
  // Skip zero-area / collinear degenerate triangles (e.g. collapsed inner spline miters)
  // so they never pollute static/dynamic physics or render meshes with bogus [0, 1, 0] normals.
  if (len < 1e-8) return;
  list.push({
    a,
    b,
    c,
    normal: [nx / len, ny / len, nz / len],
    material,
    smoothSeam,
    ...(smoothGroup ? { smoothGroup } : {}),
  });
}

export function pushQuad(
  list: PhysicsTriangle[],
  v0: Vec3Tuple,
  v1: Vec3Tuple,
  v2: Vec3Tuple,
  v3: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam = true,
  smoothGroup?: string
): void {
  pushTri(list, v0, v1, v2, material, smoothSeam, smoothGroup);
  pushTri(list, v0, v2, v3, material, smoothSeam, smoothGroup);
}

function toWorld(
  local: Vec3Tuple,
  origin: Vec3Tuple,
  cosY: number,
  sinY: number
): Vec3Tuple {
  return [
    origin[0] + local[0] * cosY + local[2] * sinY,
    origin[1] + local[1],
    origin[2] - local[0] * sinY + local[2] * cosY,
  ];
}

/**
 * Extrudes a single seamless, watertight, miter-joined curb/wall rail along
 * an ordered polyline of inner-edge vertices `rawPoints` (open or closed).
 *
 * Uses exact outer-line miter intersections at every joint so convex corners,
 * concave corners, 90° corners, non-90° angles, and curved splines meet cleanly
 * with ZERO protruding edges, ZERO clipping, and ZERO segment gaps!
 */
export function buildContinuousCurb(
  surfaceTriangles: PhysicsTriangle[],
  rawPoints: Vec3Tuple[],
  rawSegOuts: Array<[number, number]>,
  closed: boolean,
  width: number,
  height: number | readonly number[],
  material: SurfaceMaterialId,
  rawSegOwners?: ReadonlyArray<EntityOwnerRef | undefined>
): void {
  const n = rawPoints.length;
  const segCount = closed ? n : n - 1;
  if (segCount < 1 || rawSegOuts.length < segCount) return;

  const rawHeights: number[] = Array.isArray(height)
    ? [...height]
    : new Array<number>(segCount).fill(height as number);

  // Check canonical orientation against first non-degenerate segment:
  // we require dx * outZ - dz * outX >= 0 so inner, top, outer & cap quads face outward.
  let flip = false;
  for (let s = 0; s < segCount; s++) {
    const a = rawPoints[s];
    const b = rawPoints[(s + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const det = dx * rawSegOuts[s][1] - dz * rawSegOuts[s][0];
    if (Math.abs(det) > 1e-7) {
      flip = det < 0;
      break;
    }
  }

  let pts: Vec3Tuple[];
  let outs: Array<[number, number]>;
  let heights: number[];
  let owners: Array<EntityOwnerRef | undefined> | undefined;
  if (flip) {
    if (closed) {
      // Reverse cyclic vertex order and corresponding segment outward normals & heights
      pts = [rawPoints[0]];
      for (let i = n - 1; i >= 1; i--) pts.push(rawPoints[i]);
      outs = [];
      heights = [];
      owners = rawSegOwners ? [] : undefined;
      for (let s = 0; s < segCount; s++) {
        const origSeg = (segCount - 1 - s + segCount) % segCount;
        outs.push(rawSegOuts[origSeg]);
        heights.push(rawHeights[origSeg]);
        if (owners && rawSegOwners) owners.push(rawSegOwners[origSeg]);
      }
    } else {
      pts = [...rawPoints].reverse();
      outs = [...rawSegOuts].reverse();
      heights = [...rawHeights].reverse();
      owners = rawSegOwners ? [...rawSegOwners].reverse() : undefined;
    }
  } else {
    pts = rawPoints;
    outs = rawSegOuts;
    heights = rawHeights;
    owners = rawSegOwners ? [...rawSegOwners] : undefined;
  }

  // Compute exact mitered outer vertex Q[i] and smooth horizontal normal (for curved walls)
  // for every inner vertex P[i]. Sharp corners (dot < 0.72) stay crisp.
  const outerPts: Vec3Tuple[] = new Array(n);
  const jointSmoothOut: Array<[number, number] | null> = new Array(n).fill(null);
  const maxMiter = width * 2.2;

  for (let i = 0; i < n; i++) {
    let ox: number;
    let oz: number;

    if (!closed && i === 0) {
      ox = outs[0][0] * width;
      oz = outs[0][1] * width;
    } else if (!closed && i === n - 1) {
      ox = outs[segCount - 1][0] * width;
      oz = outs[segCount - 1][1] * width;
    } else {
      const prevSeg = (i - 1 + segCount) % segCount;
      const nextSeg = i % segCount;
      const nAx = outs[prevSeg][0];
      const nAz = outs[prevSeg][1];
      const nBx = outs[nextSeg][0];
      const nBz = outs[nextSeg][1];
      const dot = nAx * nBx + nAz * nBz;

      if (dot > 0.9998) {
        ox = nAx * width;
        oz = nAz * width;
      } else {
        const denom = Math.max(0.25, 1 + dot);
        const mx = ((nAx + nBx) * width) / denom;
        const mz = ((nAz + nBz) * width) / denom;
        const mLen = detHypot(mx, mz);
        if (mLen > maxMiter) {
          const s = maxMiter / mLen;
          ox = mx * s;
          oz = mz * s;
        } else {
          ox = mx;
          oz = mz;
        }
        if (dot >= 0.72) {
          const sLen = detHypot(nAx + nBx, nAz + nBz);
          if (sLen > 1e-6) {
            jointSmoothOut[i] = [(nAx + nBx) / sLen, (nAz + nBz) / sLen];
          }
        }
      }
    }

    outerPts[i] = [pts[i][0] + ox, pts[i][1], pts[i][2] + oz];
  }

  // Emit one continuous mesh sharing mitered corners across all adjacent segments
  // (supporting seamless variable-height walls with crisp vertical step caps!)
  const startTriIdx = surfaceTriangles.length;
  for (let s = 0; s < segCount; s++) {
    const i = s;
    const j = (s + 1) % n;
    const h = heights[s];

    const p0 = pts[i];
    const p1 = pts[j];
    const q0 = outerPts[i];
    const q1 = outerPts[j];

    const i0b: Vec3Tuple = [p0[0], p0[1], p0[2]];
    const i1b: Vec3Tuple = [p1[0], p1[1], p1[2]];
    const i0t: Vec3Tuple = [p0[0], p0[1] + h, p0[2]];
    const i1t: Vec3Tuple = [p1[0], p1[1] + h, p1[2]];

    const o0b: Vec3Tuple = [q0[0], q0[1], q0[2]];
    const o1b: Vec3Tuple = [q1[0], q1[1], q1[2]];
    const o0t: Vec3Tuple = [q0[0], q0[1] + h, q0[2]];
    const o1t: Vec3Tuple = [q1[0], q1[1] + h, q1[2]];

    const smoothOut0 = jointSmoothOut[i];
    const smoothOut1 = jointSmoothOut[j];
    const isCurvedSeg = Boolean(smoothOut0 || smoothOut1);

    // Inner vertical face (facing inward toward fairway)
    const innerStart = surfaceTriangles.length;
    pushQuad(surfaceTriangles, i0b, i0t, i1t, i1b, material, isCurvedSeg);
    if (isCurvedSeg && surfaceTriangles.length >= innerStart + 2) {
      const o0 = smoothOut0 ?? outs[s];
      const o1 = smoothOut1 ?? outs[s];
      const in0: Vec3Tuple = [-o0[0], 0, -o0[1]];
      const in1: Vec3Tuple = [-o1[0], 0, -o1[1]];
      surfaceTriangles[innerStart].smoothNormals = [in0, in0, in1];
      surfaceTriangles[innerStart + 1].smoothNormals = [in0, in1, in1];
    }
    // Top rail face (+Y)
    pushQuad(surfaceTriangles, i0t, o0t, o1t, i1t, material, false);
    // Outer vertical face (facing outward)
    const outerStart = surfaceTriangles.length;
    pushQuad(surfaceTriangles, o0b, o1b, o1t, o0t, material, isCurvedSeg);
    if (isCurvedSeg && surfaceTriangles.length >= outerStart + 2) {
      const o0 = smoothOut0 ?? outs[s];
      const o1 = smoothOut1 ?? outs[s];
      const out0: Vec3Tuple = [o0[0], 0, o0[1]];
      const out1: Vec3Tuple = [o1[0], 0, o1[1]];
      surfaceTriangles[outerStart].smoothNormals = [out0, out1, out1];
      surfaceTriangles[outerStart + 1].smoothNormals = [out0, out1, out0];
    }
    // Bottom rail cap (-Y) so bumpers are solid when viewed from lower ledges/cliffs
    pushQuad(surfaceTriangles, i0b, i1b, o1b, o0b, material, false);

    const segOwner = owners?.[s];
    if (segOwner) {
      for (let k = innerStart; k < surfaceTriangles.length; k++) {
        surfaceTriangles[k].ownerRef = segOwner;
      }
    }
  }

  // Emit crisp vertical step faces wherever adjacent mitered wall heights differ
  const jointStart = closed ? 0 : 1;
  const jointEnd = closed ? n : n - 1;
  for (let i = jointStart; i < jointEnd; i++) {
    const hPrev = heights[(i - 1 + segCount) % segCount];
    const hNext = heights[i % segCount];
    if (Math.abs(hNext - hPrev) <= 1e-4) continue;
    const p = pts[i];
    const q = outerPts[i];
    const hLo = Math.min(hPrev, hNext);
    const hHi = Math.max(hPrev, hNext);
    if (hNext > hPrev) {
      // Faces backward over the shorter previous segment
      pushQuad(
        surfaceTriangles,
        [q[0], q[1] + hLo, q[2]],
        [q[0], q[1] + hHi, q[2]],
        [p[0], p[1] + hHi, p[2]],
        [p[0], p[1] + hLo, p[2]],
        material,
        false
      );
    } else {
      // Faces forward over the shorter next segment
      pushQuad(
        surfaceTriangles,
        [p[0], p[1] + hLo, p[2]],
        [p[0], p[1] + hHi, p[2]],
        [q[0], q[1] + hHi, q[2]],
        [q[0], q[1] + hLo, q[2]],
        material,
        false
      );
    }
  }

  // Emit end caps ONLY at the two open ends of an open chain
  if (!closed) {
    const hStart = heights[0];
    const pStart = pts[0];
    const qStart = outerPts[0];
    const startCapIdx = surfaceTriangles.length;
    pushQuad(
      surfaceTriangles,
      [qStart[0], qStart[1], qStart[2]],
      [qStart[0], qStart[1] + hStart, qStart[2]],
      [pStart[0], pStart[1] + hStart, pStart[2]],
      [pStart[0], pStart[1], pStart[2]],
      material,
      false
    );
    const startOwner = owners?.[0];
    if (startOwner) {
      for (let k = startCapIdx; k < surfaceTriangles.length; k++) {
        surfaceTriangles[k].ownerRef = startOwner;
      }
    }

    const hEnd = heights[segCount - 1];
    const pEnd = pts[n - 1];
    const qEnd = outerPts[n - 1];
    const endCapIdx = surfaceTriangles.length;
    pushQuad(
      surfaceTriangles,
      [pEnd[0], pEnd[1], pEnd[2]],
      [pEnd[0], pEnd[1] + hEnd, pEnd[2]],
      [qEnd[0], qEnd[1] + hEnd, qEnd[2]],
      [qEnd[0], qEnd[1], qEnd[2]],
      material,
      false
    );
    const endOwner = owners?.[segCount - 1];
    if (endOwner) {
      for (let k = endCapIdx; k < surfaceTriangles.length; k++) {
        surfaceTriangles[k].ownerRef = endOwner;
      }
    }
  }

  // Tag bumper top/side faces as non-walkable so standing near a bumper never
  // bounces foot height up, while marking the bottom face (`normal.y < -0.45`)
  // as `walkableBase` so standing over a bumper stays solidly supported at green height!
  for (let k = startTriIdx; k < surfaceTriangles.length; k++) {
    const tri = surfaceTriangles[k];
    if (tri.normal[1] < -0.45) {
      tri.walkableBase = true;
    } else {
      tri.nonWalkable = true;
    }
  }
}

/**
 * Convenience single-segment wrapper delegating to `buildContinuousCurb`.
 */
export function addEdgeBumper(
  surfaceTriangles: PhysicsTriangle[],
  rawP0: Vec3Tuple,
  rawP1: Vec3Tuple,
  outDirX: number,
  outDirZ: number,
  width: number,
  height: number,
  material: SurfaceMaterialId
): void {
  buildContinuousCurb(
    surfaceTriangles,
    [rawP0, rawP1],
    [[outDirX, outDirZ]],
    false,
    width,
    height,
    material
  );
}

/**
 * Adds contiguous runs of mitered curbs around a cyclic loop of vertices where
 * `edgeEnabled[i]` indicates whether edge `i -> (i+1)%N` has a raised curb.
 * Automatically merges runs that wrap across index `N-1 -> 0`!
 */
export function buildCyclicCurbRuns(
  surfaceTriangles: PhysicsTriangle[],
  ringVerts: Vec3Tuple[],
  edgeOuts: Array<[number, number]>,
  edgeEnabled: boolean[],
  width: number,
  height: number,
  material: SurfaceMaterialId
): void {
  const n = ringVerts.length;
  if (n < 3) return;

  const allOn = edgeEnabled.every(Boolean);
  if (allOn) {
    buildContinuousCurb(
      surfaceTriangles,
      ringVerts,
      edgeOuts,
      true,
      width,
      height,
      material
    );
    return;
  }

  // Find a disabled edge to start scanning from so wrapped runs stay contiguous!
  const firstGap = edgeEnabled.indexOf(false);
  if (firstGap < 0) return;

  let i = (firstGap + 1) % n;
  let visited = 0;
  while (visited < n) {
    if (!edgeEnabled[i]) {
      i = (i + 1) % n;
      visited++;
      continue;
    }

    const runPts: Vec3Tuple[] = [ringVerts[i]];
    const runOuts: Array<[number, number]> = [];
    while (visited < n && edgeEnabled[i]) {
      runOuts.push(edgeOuts[i]);
      i = (i + 1) % n;
      runPts.push(ringVerts[i]);
      visited++;
    }

    buildContinuousCurb(
      surfaceTriangles,
      runPts,
      runOuts,
      false,
      width,
      height,
      material
    );
  }
}

/**
 * Appends a single canonically-oriented curb edge segment (`dx * outZ - dz * outX >= 0`)
 * to `segments` so touching curb segments from different pieces (polygons, splines,
 * ramps, green pads) can be stitched into one continuous mitered rail.
 */
export function pushCurbSegment(
  segments: CurbSegment[],
  rawP0: Vec3Tuple,
  rawP1: Vec3Tuple,
  outDirX: number,
  outDirZ: number,
  width: number,
  height: number,
  material: SurfaceMaterialId,
  borderStyle?: PolygonBorderStyle
): void {
  const dx = rawP1[0] - rawP0[0];
  const dz = rawP1[2] - rawP0[2];
  if (detHypot(dx, dz) < 1e-6) return;
  const oLen = detHypot(outDirX, outDirZ) || 1;
  const ox = outDirX / oLen;
  const oz = outDirZ / oLen;
  const det = dx * oz - dz * ox;
  const p0: Vec3Tuple = det < 0 ? [...rawP1] : [...rawP0];
  const p1: Vec3Tuple = det < 0 ? [...rawP0] : [...rawP1];
  segments.push({
    p0,
    p1,
    out: [ox, oz],
    width,
    height,
    material,
    ...(borderStyle ? { borderStyle } : {}),
  });
}

/**
 * Stitches touching curb segments across multiple pieces (modular ramps, green pads,
 * freeform splines, sculpted polygons) into continuous mitered curb loops/chains with
 * shared snapped corner vertices and ZERO corner notches or overlapping end-caps!
 */
export function buildStitchedCurbs(
  surfaceTriangles: PhysicsTriangle[],
  segments: readonly CurbSegment[],
  snapEps = 0.025,
  resolveOwner?: (ownerId: string) => EntityOwnerRef | undefined
): void {
  if (segments.length === 0) return;

  const rockSegments: CurbSegment[] = [];
  const groups = new Map<string, CurbSegment[]>();
  for (const seg of segments) {
    if (seg.virtualOpen) continue;
    if (seg.borderStyle === 'rock_wall') {
      rockSegments.push(seg);
      continue;
    }
    const key = `${seg.material}|${seg.width.toFixed(4)}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(seg);
  }

  if (rockSegments.length > 0) {
    buildRockWallSegments(surfaceTriangles, rockSegments);
  }

  const snapEpsSq = snapEps * snapEps;

  for (const segs of groups.values()) {
    const m = segs.length;
    const { width, material } = segs[0];
    const nextOf = new Int32Array(m).fill(-1);
    const prevOf = new Int32Array(m).fill(-1);

    // Pair head-to-tail matching endpoints (seg[i].p1 -> seg[j].p0)
    for (let i = 0; i < m; i++) {
      const a = segs[i];
      let bestJ = -1;
      let bestDistSq = snapEpsSq;
      let bestAlign = -2;

      for (let j = 0; j < m; j++) {
        if (i === j || prevOf[j] !== -1) continue;
        const b = segs[j];
        const dx = b.p0[0] - a.p1[0];
        const dy = b.p0[1] - a.p1[1];
        const dz = b.p0[2] - a.p1[2];
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq > snapEpsSq) continue;
        const align = a.out[0] * b.out[0] + a.out[1] * b.out[1];
        if (align <= -0.95) continue;

        if (
          dSq < bestDistSq - 1e-9 ||
          (Math.abs(dSq - bestDistSq) <= 1e-9 && align > bestAlign)
        ) {
          bestDistSq = dSq;
          bestAlign = align;
          bestJ = j;
        }
      }

      if (bestJ !== -1) {
        nextOf[i] = bestJ;
        prevOf[bestJ] = i;
      }
    }

    const visited = new Uint8Array(m);

    // 1. Emit all open chains first (starting from segments with no predecessor)
    for (let start = 0; start < m; start++) {
      if (visited[start] || prevOf[start] !== -1) continue;
      const chain: CurbSegment[] = [];
      let cur = start;
      while (cur !== -1 && !visited[cur]) {
        visited[cur] = 1;
        chain.push(segs[cur]);
        cur = nextOf[cur];
      }

      const pts: Vec3Tuple[] = [chain[0].p0];
      const outs: Array<[number, number]> = [chain[0].out];
      const segHeights: number[] = [chain[0].height];
      const segOwners: Array<EntityOwnerRef | undefined> | undefined =
        resolveOwner
          ? [chain[0].ownerId ? resolveOwner(chain[0].ownerId) : undefined]
          : undefined;
      for (let k = 1; k < chain.length; k++) {
        const prev = chain[k - 1];
        const curr = chain[k];
        pts.push([
          (prev.p1[0] + curr.p0[0]) * 0.5,
          (prev.p1[1] + curr.p0[1]) * 0.5,
          (prev.p1[2] + curr.p0[2]) * 0.5,
        ]);
        outs.push(curr.out);
        segHeights.push(curr.height);
        if (segOwners && resolveOwner) {
          segOwners.push(curr.ownerId ? resolveOwner(curr.ownerId) : undefined);
        }
      }
      pts.push(chain[chain.length - 1].p1);

      buildContinuousCurb(
        surfaceTriangles,
        pts,
        outs,
        false,
        width,
        segHeights,
        material,
        segOwners
      );
    }

    // 2. Emit all remaining closed loops (every vertex snapped & mitered seamlessly)
    for (let start = 0; start < m; start++) {
      if (visited[start]) continue;
      const loop: CurbSegment[] = [];
      let cur = start;
      while (cur !== -1 && !visited[cur]) {
        visited[cur] = 1;
        loop.push(segs[cur]);
        cur = nextOf[cur];
      }
      const isClosed = cur === start && loop.length >= 2;
      if (isClosed) {
        const pts: Vec3Tuple[] = [];
        const outs: Array<[number, number]> = [];
        const segHeights: number[] = [];
        const segOwners: Array<EntityOwnerRef | undefined> | undefined =
          resolveOwner ? [] : undefined;
        for (let k = 0; k < loop.length; k++) {
          const prev = loop[(k - 1 + loop.length) % loop.length];
          const curr = loop[k];
          pts.push([
            (prev.p1[0] + curr.p0[0]) * 0.5,
            (prev.p1[1] + curr.p0[1]) * 0.5,
            (prev.p1[2] + curr.p0[2]) * 0.5,
          ]);
          outs.push(curr.out);
          segHeights.push(curr.height);
          if (segOwners && resolveOwner) {
            segOwners.push(curr.ownerId ? resolveOwner(curr.ownerId) : undefined);
          }
        }
        buildContinuousCurb(
          surfaceTriangles,
          pts,
          outs,
          true,
          width,
          segHeights,
          material,
          segOwners
        );
      } else {
        const pts: Vec3Tuple[] = [loop[0].p0];
        const outs: Array<[number, number]> = [loop[0].out];
        const segHeights: number[] = [loop[0].height];
        const segOwners: Array<EntityOwnerRef | undefined> | undefined =
          resolveOwner
            ? [loop[0].ownerId ? resolveOwner(loop[0].ownerId) : undefined]
            : undefined;
        for (let k = 1; k < loop.length; k++) {
          const prev = loop[k - 1];
          const curr = loop[k];
          pts.push([
            (prev.p1[0] + curr.p0[0]) * 0.5,
            (prev.p1[1] + curr.p0[1]) * 0.5,
            (prev.p1[2] + curr.p0[2]) * 0.5,
          ]);
          outs.push(curr.out);
          segHeights.push(curr.height);
          if (segOwners && resolveOwner) {
            segOwners.push(curr.ownerId ? resolveOwner(curr.ownerId) : undefined);
          }
        }
        pts.push(loop[loop.length - 1].p1);
        buildContinuousCurb(
          surfaceTriangles,
          pts,
          outs,
          false,
          width,
          segHeights,
          material,
          segOwners
        );
      }
    }
  }
}

/**
 * Adds a downward skirt quad along edge (p0 -> p1), automatically oriented
 * so its front face points outward along (outDirX, outDirZ).
 * Top edge is recessed 2 mm below the surface so skirts never bleed a dark
 * hairline crack across flush piece-to-piece doorways.
 */
export function addEdgeSkirt(
  skirtTriangles: PhysicsTriangle[],
  rawP0: Vec3Tuple,
  rawP1: Vec3Tuple,
  outDirX: number,
  outDirZ: number,
  thickness: number
): void {
  let p0 = rawP0;
  let p1 = rawP1;
  const dx = p1[0] - p0[0];
  const dz = p1[2] - p0[2];
  if (dx * outDirZ - dz * outDirX < 0) {
    p0 = rawP1;
    p1 = rawP0;
  }
  const t0: Vec3Tuple = [p0[0], p0[1] - 0.002, p0[2]];
  const t1: Vec3Tuple = [p1[0], p1[1] - 0.002, p1[2]];
  const b0: Vec3Tuple = [p0[0], p0[1] - thickness, p0[2]];
  const b1: Vec3Tuple = [p1[0], p1[1] - thickness, p1[2]];
  pushQuad(skirtTriangles, t0, b0, b1, t1, 'oob', false);
}

/**
 * Compiles a modular snap-together piece into world-space triangles and sockets.
 * Local space convention: entry at (0, 0, 0), forward along -Z, +X to the right.
 */
export function buildModularPiece(
  piece: ModularPieceInstance,
  options?: CurbBuildOptions
): GeneratedPieceGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const skirtTriangles: PhysicsTriangle[] = [];
  const sockets: PieceSocket[] = [];
  const curbSegments: CurbSegment[] = [];

  const surface: SurfaceMaterialId = piece.surface ?? 'fairway';
  const bumperMat: SurfaceMaterialId = piece.bumperMaterial ?? 'wood_bumper';
  const bumperH = piece.bumperHeight ?? 0.12;
  const bumperW = piece.bumperWidth ?? 0.08;
  const thickness = piece.thickness ?? 0.35;

  const yawRad = (piece.yawDeg * Math.PI) / 180;
  const cosY = detCos(yawRad);
  const sinY = detSin(yawRad);
  const piv = piece.pivot;
  const W = piv
    ? (v: Vec3Tuple) =>
        toWorld(
          [v[0] - piv[0], v[1] - piv[1], v[2] - piv[2]],
          piece.position,
          cosY,
          sinY
        )
    : (v: Vec3Tuple) => toWorld(v, piece.position, cosY, sinY);
  const WDir = (x: number, z: number): [number, number] => [
    x * cosY + z * sinY,
    -x * sinY + z * cosY,
  ];

  const evalTrackY = (
    t: number,
    deltaY: number,
    peakHeight: number,
    profile: SlopeProfileKind
  ): number => {
    if (profile === 'linear') {
      return deltaY * t;
    }
    if (profile === 'launch_quarter') {
      // Concave upward launch curve: 0° tangent at entry (seamless transition from flat),
      // accelerating upward to exit slope `2 * deltaY / length` for crisp air jumps!
      return deltaY * (t * t);
    }
    if (profile === 'hill') {
      const s = t * t * (3 - 2 * t);
      return peakHeight * detSin(Math.PI * t) + deltaY * s;
    }
    const s = t * t * (3 - 2 * t);
    return deltaY * s;
  };

  const isTrackKind =
    piece.kind === 'straight' ||
    piece.kind === 'curve' ||
    piece.kind === 'ramp' ||
    piece.kind === 'hill' ||
    piece.kind === 'bridge' ||
    piece.kind === 'tee_pad';
  const rawAngleDeg =
    piece.angleDeg ?? (piece.kind === 'curve' ? 90 : 0);
  const rawEntryAngleDeg = piece.entryAngleDeg ?? 0;
  const rawExitAngleDeg = piece.exitAngleDeg ?? 0;
  const isPitchedTrack =
    isTrackKind &&
    (Math.abs(rawEntryAngleDeg) > 0.5 || Math.abs(rawExitAngleDeg) > 0.5);
  const isCurvedTrack =
    isTrackKind && !isPitchedTrack && Math.abs(rawAngleDeg) > 0.5;

  if (isPitchedTrack) {
    // Unified vertical pitch track builder supporting ANY `(entryAngleDeg, exitAngleDeg)`:
    // - Constant pitch (`entry === exit`): straight tilted ramp or upside-down continuation
    // - Curved vertical arc (`entry !== exit`): quarter jumps (0°->35°), smooth crests (45°->0°),
    //   arch hills (24°->-24°), half-loops (0°->180° / 180°->360°), and full 360° vertical loops!
    // Uses exact local-frame 3D extrusion (inward normal U, lateral right R) with zero gimbal lock.
    const phi0 = (rawEntryAngleDeg * Math.PI) / 180;
    const phi1 = (rawExitAngleDeg * Math.PI) / 180;
    const dPhi = phi1 - phi0;
    const absDPhi = Math.abs(dPhi);
    const absDPhiDeg = Math.abs(rawExitAngleDeg - rawEntryAngleDeg);
    const isConstantPitch = absDPhiDeg <= 0.5;
    const length = piece.length ?? (absDPhiDeg >= 180 ? 7.5 : 3.2);
    const width = piece.width ?? 1.8;
    const hw = width * 0.5;
    const skew = piece.skew ?? 0;
    const deltaY = piece.deltaY ?? 0;
    const deckThick = piece.thickness ?? 0.22;
    const hasBacking = deckThick > 0.001;
    const emitOuterBacking = hasBacking && piece.bottomCap !== false;
    const radiusAbs = isConstantPitch
      ? 0
      : Math.max(0.45, length / Math.max(1e-4, absDPhi));
    const radiusSigned = dPhi >= 0 ? radiusAbs : -radiusAbs;
    const arcLen = isConstantPitch ? length : radiusAbs * absDPhi;

    const midLeftBankRad = getPieceLeftBankRad(piece);
    const startLeftBankRad =
      options?.startLeftBankRad ??
      (piece.startBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.startBankDeg)
        : midLeftBankRad);
    const endLeftBankRad =
      options?.endLeftBankRad ??
      (piece.endBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.endBankDeg)
        : midLeftBankRad);

    const segments = isConstantPitch
      ? Math.min(36, Math.max(Math.abs(skew) > 1e-4 ? 16 : 6, Math.ceil(length / 0.35)))
      : Math.min(
          144,
          Math.max(
            18,
            Math.ceil(absDPhiDeg / 3.5),
            Math.ceil(arcLen / 0.25)
          )
        );

    const WVec = (x: number, y: number, z: number): Vec3Tuple => [
      x * cosY + z * sinY,
      y,
      -x * sinY + z * cosY,
    ];

    const leftTop: Vec3Tuple[] = [];
    const rightTop: Vec3Tuple[] = [];
    const leftBot: Vec3Tuple[] = [];
    const rightBot: Vec3Tuple[] = [];
    const worldR: Vec3Tuple[] = [];
    const worldU: Vec3Tuple[] = [];
    const worldT: Vec3Tuple[] = [];

    const cosPhi0 = detCos(phi0);
    const sinPhi0 = detSin(phi0);

    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const phi = isConstantPitch ? phi0 : phi0 + t * dPhi;
      const sinP = detSin(phi);
      const cosP = detCos(phi);
      const s3 = t * t * (3 - 2 * t);
      const ds3 = 6 * t * (1 - t);

      const cx = skew * s3;
      const cy = isConstantPitch
        ? length * t * sinPhi0 + deltaY * s3
        : radiusSigned * (cosPhi0 - cosP) + deltaY * s3;
      const cz = isConstantPitch
        ? -length * t * cosPhi0
        : radiusSigned * (sinPhi0 - sinP);

      const rawTx = skew * ds3;
      const rawTy = arcLen * sinP + deltaY * ds3;
      const rawTz = -arcLen * cosP;
      const tLen = detHypot(rawTx, rawTy, rawTz) || 1;
      const tx = rawTx / tLen;
      const ty = rawTy / tLen;
      const tz = rawTz / tLen;

      // Exact continuous playable deck normal in YZ plane:
      // T_yz = (0, sin(phi), -cos(phi)), N_yz = (0, cos(phi), sin(phi)) => T x N = (+1, 0, 0)!
      const nAx = 0;
      const nAy = cosP;
      const nAz = sinP;

      // R_raw = normalize(T x N_arc), U_raw = R_raw x T
      const rx0 = ty * nAz - tz * nAy;
      const ry0 = tz * nAx - tx * nAz;
      const rz0 = tx * nAy - ty * nAx;
      const rLen = detHypot(rx0, ry0, rz0) || 1;
      const rxRaw = rx0 / rLen;
      const ryRaw = ry0 / rLen;
      const rzRaw = rz0 / rLen;

      const uxRaw = ryRaw * tz - rzRaw * ty;
      const uyRaw = rzRaw * tx - rxRaw * tz;
      const uzRaw = rxRaw * ty - ryRaw * tx;

      const bankAtT = evalBankLift(
        t,
        startLeftBankRad,
        midLeftBankRad,
        endLeftBankRad
      );
      const cosB = detCos(bankAtT);
      const sinB = detSin(bankAtT);
      const rx = rxRaw * cosB - uxRaw * sinB;
      const ry = ryRaw * cosB - uyRaw * sinB;
      const rz = rzRaw * cosB - uzRaw * sinB;
      const ux = uxRaw * cosB + rxRaw * sinB;
      const uy = uyRaw * cosB + ryRaw * sinB;
      const uz = uzRaw * cosB + rzRaw * sinB;

      const ltx = cx - rx * hw;
      const lty = cy - ry * hw;
      const ltz = cz - rz * hw;
      const rtx = cx + rx * hw;
      const rty = cy + ry * hw;
      const rtz = cz + rz * hw;

      leftTop.push(W([ltx, lty, ltz]));
      rightTop.push(W([rtx, rty, rtz]));
      leftBot.push(
        W([ltx - ux * deckThick, lty - uy * deckThick, ltz - uz * deckThick])
      );
      rightBot.push(
        W([rtx - ux * deckThick, rty - uy * deckThick, rtz - uz * deckThick])
      );
      worldR.push(WVec(rx, ry, rz));
      worldU.push(WVec(ux, uy, uz));
      worldT.push(WVec(tx, ty, tz));
    }

    const { leftH, rightH, backH, frontH } = resolvePieceRailHeights(piece);
    const backingMat: SurfaceMaterialId = bumperMat;

    for (let i = 0; i < segments; i++) {
      // Smooth curved playable/loop deck (smoothSeam + smoothGroup for silky centripetal loop riding!)
      pushQuad(
        surfaceTriangles,
        leftTop[i],
        rightTop[i],
        rightTop[i + 1],
        leftTop[i + 1],
        surface,
        true,
        `piece:${piece.id}`
      );
      if (hasBacking) {
        // Left & right solid deck thickness sides
        pushQuad(
          surfaceTriangles,
          leftTop[i],
          leftTop[i + 1],
          leftBot[i + 1],
          leftBot[i],
          backingMat,
          false
        );
        pushQuad(
          surfaceTriangles,
          rightTop[i],
          rightBot[i],
          rightBot[i + 1],
          rightTop[i + 1],
          backingMat,
          false
        );
        if (emitOuterBacking) {
          // Solid outer/underside backing shell
          pushQuad(
            surfaceTriangles,
            leftBot[i],
            leftBot[i + 1],
            rightBot[i + 1],
            rightBot[i],
            backingMat,
            false
          );
        }
      }
    }

    if (hasBacking) {
      // Start & end solid deck thickness caps
      pushQuad(
        surfaceTriangles,
        leftTop[0],
        leftBot[0],
        rightBot[0],
        rightTop[0],
        backingMat,
        false
      );
      pushQuad(
        surfaceTriangles,
        rightTop[segments],
        rightBot[segments],
        leftBot[segments],
        leftTop[segments],
        backingMat,
        false
      );
    }

    // 3D local-frame side rails extruded along `+worldU` and `±worldR`
    const emitPitchedSideRail = (side: 'left' | 'right', h: number): void => {
      if (h <= 0.001) return;
      const isLeft = side === 'left';
      const outSign = isLeft ? -1 : 1;
      const ib: Vec3Tuple[] = [];
      const it: Vec3Tuple[] = [];
      const ob: Vec3Tuple[] = [];
      const ot: Vec3Tuple[] = [];
      for (let i = 0; i <= segments; i++) {
        const base = isLeft ? leftTop[i] : rightTop[i];
        const r = worldR[i];
        const u = worldU[i];
        const ox = r[0] * outSign * bumperW;
        const oy = r[1] * outSign * bumperW;
        const oz = r[2] * outSign * bumperW;
        const ux = u[0] * h;
        const uy = u[1] * h;
        const uz = u[2] * h;
        ib.push(base);
        it.push([base[0] + ux, base[1] + uy, base[2] + uz]);
        ob.push([base[0] + ox, base[1] + oy, base[2] + oz]);
        ot.push([base[0] + ox + ux, base[1] + oy + uy, base[2] + oz + uz]);
      }
      for (let i = 0; i < segments; i++) {
        if (isLeft) {
          pushQuad(surfaceTriangles, ib[i], ib[i + 1], it[i + 1], it[i], bumperMat, false);
          pushQuad(surfaceTriangles, ot[i], it[i], it[i + 1], ot[i + 1], bumperMat, false);
          pushQuad(surfaceTriangles, ob[i], ot[i], ot[i + 1], ob[i + 1], bumperMat, false);
          pushQuad(surfaceTriangles, ob[i], ob[i + 1], ib[i + 1], ib[i], bumperMat, false);
        } else {
          pushQuad(surfaceTriangles, ib[i], it[i], it[i + 1], ib[i + 1], bumperMat, false);
          pushQuad(surfaceTriangles, it[i], ot[i], ot[i + 1], it[i + 1], bumperMat, false);
          pushQuad(surfaceTriangles, ob[i], ob[i + 1], ot[i + 1], ot[i], bumperMat, false);
          pushQuad(surfaceTriangles, ib[i], ib[i + 1], ob[i + 1], ob[i], bumperMat, false);
        }
      }
      // Solid rail start & end caps
      if (isLeft) {
        pushQuad(surfaceTriangles, ob[0], ib[0], it[0], ot[0], bumperMat, false);
        pushQuad(surfaceTriangles, ib[segments], ob[segments], ot[segments], it[segments], bumperMat, false);
      } else {
        pushQuad(surfaceTriangles, ib[0], ob[0], ot[0], it[0], bumperMat, false);
        pushQuad(surfaceTriangles, ob[segments], ib[segments], it[segments], ot[segments], bumperMat, false);
      }
    };

    emitPitchedSideRail('left', leftH);
    emitPitchedSideRail('right', rightH);

    // Optional back / front 3D cap bars extruded along `+worldU`
    const emitPitchedEndCapBar = (idx: number, outSign: -1 | 1, h: number): void => {
      if (h <= 0.001) return;
      const l = leftTop[idx];
      const r = rightTop[idx];
      const u = worldU[idx];
      const tVec = worldT[idx];
      const dx = tVec[0] * outSign * bumperW;
      const dy = tVec[1] * outSign * bumperW;
      const dz = tVec[2] * outSign * bumperW;
      const ux = u[0] * h;
      const uy = u[1] * h;
      const uz = u[2] * h;
      const lIb: Vec3Tuple = l;
      const rIb: Vec3Tuple = r;
      const lIt: Vec3Tuple = [l[0] + ux, l[1] + uy, l[2] + uz];
      const rIt: Vec3Tuple = [r[0] + ux, r[1] + uy, r[2] + uz];
      const lOb: Vec3Tuple = [l[0] + dx, l[1] + dy, l[2] + dz];
      const rOb: Vec3Tuple = [r[0] + dx, r[1] + dy, r[2] + dz];
      const lOt: Vec3Tuple = [lOb[0] + ux, lOb[1] + uy, lOb[2] + uz];
      const rOt: Vec3Tuple = [rOb[0] + ux, rOb[1] + uy, rOb[2] + uz];
      if (outSign < 0) {
        pushQuad(surfaceTriangles, lIb, lIt, rIt, rIb, bumperMat, false);
        pushQuad(surfaceTriangles, lOb, rOb, rOt, lOt, bumperMat, false);
        pushQuad(surfaceTriangles, lOt, rOt, rIt, lIt, bumperMat, false);
        pushQuad(surfaceTriangles, lIb, rIb, rOb, lOb, bumperMat, false);
        pushQuad(surfaceTriangles, lOb, lOt, lIt, lIb, bumperMat, false);
        pushQuad(surfaceTriangles, rIb, rIt, rOt, rOb, bumperMat, false);
      } else {
        pushQuad(surfaceTriangles, rIb, rIt, lIt, lIb, bumperMat, false);
        pushQuad(surfaceTriangles, rOb, lOb, lOt, rOt, bumperMat, false);
        pushQuad(surfaceTriangles, lIt, rIt, rOt, lOt, bumperMat, false);
        pushQuad(surfaceTriangles, lOb, rOb, rIb, lIb, bumperMat, false);
        pushQuad(surfaceTriangles, lIb, lIt, lOt, lOb, bumperMat, false);
        pushQuad(surfaceTriangles, rOb, rOt, rIt, rIb, bumperMat, false);
      }
    };

    emitPitchedEndCapBar(0, -1, backH);
    emitPitchedEndCapBar(segments, 1, frontH);

    const endX = skew;
    const endY = isConstantPitch
      ? length * sinPhi0 + deltaY
      : radiusSigned * (cosPhi0 - detCos(phi1)) + deltaY;
    const endZ = isConstantPitch
      ? -length * cosPhi0
      : radiusSigned * (sinPhi0 - detSin(phi1));
    sockets.push(
      {
        name: 'entry',
        position: W([0, 0, 0]),
        yawDeg: piece.yawDeg,
        pitchDeg: rawEntryAngleDeg,
        width,
      },
      {
        name: 'exit',
        position: W([endX, endY, endZ]),
        yawDeg: piece.yawDeg,
        pitchDeg: rawExitAngleDeg,
        width,
      }
    );
  } else if (isTrackKind && !isCurvedTrack) {
    const length = piece.length ?? (piece.kind === 'tee_pad' ? 1.8 : 3.0);
    const width = piece.width ?? 1.8;
    const hw = width * 0.5;
    const skew = piece.skew ?? 0;
    const hasSkew = Math.abs(skew) > 1e-4;
    const slopeProfile: SlopeProfileKind =
      piece.slopeProfile ?? (piece.kind === 'hill' ? 'hill' : 'smooth');
    const deltaY =
      piece.deltaY ?? (piece.kind === 'ramp' ? 0.45 : 0);
    const peakHeight =
      piece.peakHeight ??
      (piece.kind === 'hill' || slopeProfile === 'hill' ? 0.35 : 0);
    const midLeftBankRad = getPieceLeftBankRad(piece);
    const startLeftBankRad =
      options?.startLeftBankRad ??
      (piece.startBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.startBankDeg)
        : midLeftBankRad);
    const endLeftBankRad =
      options?.endLeftBankRad ??
      (piece.endBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.endBankDeg)
        : midLeftBankRad);
    const maxBankTwistDeg =
      (Math.max(
        Math.abs(midLeftBankRad - startLeftBankRad),
        Math.abs(endLeftBankRad - midLeftBankRad)
      ) *
        180) /
      Math.PI;
    const hasElevation =
      Math.abs(deltaY) > 1e-4 ||
      Math.abs(peakHeight) > 1e-4 ||
      Math.abs(midLeftBankRad) > 1e-4 ||
      Math.abs(startLeftBankRad) > 1e-4 ||
      Math.abs(endLeftBankRad) > 1e-4;
    const segments = Math.min(
      36,
      Math.max(
        hasSkew
          ? 16
          : slopeProfile === 'launch_quarter'
            ? 14
            : slopeProfile === 'hill'
              ? 12
              : hasElevation
                ? 12
                : 2,
        Math.ceil(maxBankTwistDeg / 6) * 2
      )
    );

    const evalY = (t: number): number =>
      evalTrackY(t, deltaY, peakHeight, slopeProfile);

    const leftPts: Vec3Tuple[] = [];
    const rightPts: Vec3Tuple[] = [];
    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const z = -t * length;
      const s3 = t * t * (3 - 2 * t);
      const cx = skew * s3;
      const y = evalY(t);
      const bankAtT = evalBankLift(
        t,
        startLeftBankRad,
        midLeftBankRad,
        endLeftBankRad
      );
      const cosB = detCos(bankAtT);
      const sinB = detSin(bankAtT);
      // Local right vector perpendicular to S-curve tangent (dx/dt = 6*skew*t*(1-t), dz/dt = -length)
      const dxdt = skew * 6 * t * (1 - t);
      const tLen = detHypot(dxdt, -length) || 1;
      const rx = length / tLen;
      const rz = dxdt / tLen;
      leftPts.push(W([cx - rx * hw * cosB, y + hw * sinB, z - rz * hw * cosB]));
      rightPts.push(W([cx + rx * hw * cosB, y - hw * sinB, z + rz * hw * cosB]));
    }

    const leftSegOuts: Array<[number, number]> = [];
    const rightSegOuts: Array<[number, number]> = [];
    const backOut = WDir(0, 1);
    const frontOut = WDir(0, -1);

    const { leftH, rightH, backH, frontH } = resolvePieceRailHeights(piece);
    const hasSkirt = thickness > 0.001;
    const emitBottomCap = hasSkirt && piece.bottomCap !== false;

    const straightSmoothGroup =
      segments > 1 && (piece.slopeProfile ?? 'smooth') !== 'linear'
        ? `piece:${piece.id}`
        : undefined;
    for (let i = 0; i < segments; i++) {
      pushQuad(
        surfaceTriangles,
        leftPts[i],
        rightPts[i],
        rightPts[i + 1],
        leftPts[i + 1],
        surface,
        true,
        straightSmoothGroup
      );
      const ldx = leftPts[i + 1][0] - leftPts[i][0];
      const ldz = leftPts[i + 1][2] - leftPts[i][2];
      const lLen = detHypot(ldx, ldz) || 1;
      const lOut: [number, number] = [ldz / lLen, -ldx / lLen];
      const rdx = rightPts[i + 1][0] - rightPts[i][0];
      const rdz = rightPts[i + 1][2] - rightPts[i][2];
      const rLen = detHypot(rdx, rdz) || 1;
      const rOut: [number, number] = [-rdz / rLen, rdx / rLen];
      leftSegOuts.push(lOut);
      rightSegOuts.push(rOut);
      if (hasSkirt) {
        addEdgeSkirt(
          skirtTriangles,
          leftPts[i + 1],
          leftPts[i],
          lOut[0],
          lOut[1],
          thickness
        );
        addEdgeSkirt(
          skirtTriangles,
          rightPts[i],
          rightPts[i + 1],
          rOut[0],
          rOut[1],
          thickness
        );
        if (emitBottomCap) {
          // Solid underside cap connecting across the bottom of the skirt edges
          pushQuad(
            skirtTriangles,
            [leftPts[i][0], leftPts[i][1] - thickness, leftPts[i][2]],
            [
              leftPts[i + 1][0],
              leftPts[i + 1][1] - thickness,
              leftPts[i + 1][2],
            ],
            [
              rightPts[i + 1][0],
              rightPts[i + 1][1] - thickness,
              rightPts[i + 1][2],
            ],
            [rightPts[i][0], rightPts[i][1] - thickness, rightPts[i][2]],
            'oob',
            false
          );
        }
      }
    }

    // Emit canonical curb segments along active edges so compileHole can stitch
    // them seamlessly across adjacent polygons, ramps, splines, and green pads!
    if (leftH > 0.001) {
      for (let i = 0; i < segments; i++) {
        pushCurbSegment(
          curbSegments,
          leftPts[i + 1],
          leftPts[i],
          leftSegOuts[i][0],
          leftSegOuts[i][1],
          bumperW,
          leftH,
          bumperMat
        );
      }
    }
    if (rightH > 0.001) {
      for (let i = 0; i < segments; i++) {
        pushCurbSegment(
          curbSegments,
          rightPts[i],
          rightPts[i + 1],
          rightSegOuts[i][0],
          rightSegOuts[i][1],
          bumperW,
          rightH,
          bumperMat
        );
      }
    }
    if (backH > 0.001) {
      pushCurbSegment(
        curbSegments,
        leftPts[0],
        rightPts[0],
        backOut[0],
        backOut[1],
        bumperW,
        backH,
        bumperMat
      );
    }
    if (hasSkirt) {
      addEdgeSkirt(
        skirtTriangles,
        leftPts[0],
        rightPts[0],
        backOut[0],
        backOut[1],
        thickness
      );
    }
    if (frontH > 0.001) {
      pushCurbSegment(
        curbSegments,
        rightPts[segments],
        leftPts[segments],
        frontOut[0],
        frontOut[1],
        bumperW,
        frontH,
        bumperMat
      );
    }
    if (slopeProfile === 'launch_quarter' && deltaY > 0.05) {
      // Seal the front face underneath a raised launch-jump ramp lip
      addEdgeSkirt(
        skirtTriangles,
        rightPts[segments],
        leftPts[segments],
        frontOut[0],
        frontOut[1],
        Math.max(thickness, deltaY + 0.15)
      );
    } else if (hasSkirt) {
      addEdgeSkirt(
        skirtTriangles,
        rightPts[segments],
        leftPts[segments],
        frontOut[0],
        frontOut[1],
        thickness
      );
    }

    const legacyEntryPitch =
      slopeProfile === 'linear' && Math.abs(deltaY) > 1e-4
        ? Number(((detAtan2(deltaY, length) * 180) / Math.PI).toFixed(1))
        : 0;
    const legacyExitPitch =
      slopeProfile === 'launch_quarter' && Math.abs(deltaY) > 1e-4
        ? Number(((detAtan2(2 * deltaY, length) * 180) / Math.PI).toFixed(1))
        : legacyEntryPitch;

    sockets.push(
      {
        name: 'entry',
        position: W([0, 0, 0]),
        yawDeg: piece.yawDeg,
        pitchDeg: legacyEntryPitch,
        width,
      },
      {
        name: 'exit',
        position: W([skew, evalY(1), -length]),
        yawDeg: piece.yawDeg,
        pitchDeg: legacyExitPitch,
        width,
      }
    );
  } else if (isCurvedTrack) {
    const width = piece.width ?? 1.8;
    const hw = width * 0.5;
    const angleDeg = rawAngleDeg;
    const sign = angleDeg >= 0 ? 1 : -1;
    const absRad = (Math.abs(angleDeg) * Math.PI) / 180;
    const minRadius = hw + 0.35;
    // When `length` is provided on a Track segment, sweep gently over that exact arc
    // length (`radius = length / absRad`), expanding only to `minRadius` when needed
    // to complete a tight/high-degree arc cleanly without self-intersection!
    const rawRadius =
      piece.length !== undefined
        ? piece.length / Math.max(1e-4, absRad)
        : (piece.radius ?? 2.4);
    const radius = Math.max(minRadius, rawRadius);
    const arcLen = radius * absRad;
    const slopeProfile: SlopeProfileKind =
      piece.slopeProfile ?? (piece.kind === 'hill' ? 'hill' : 'smooth');
    const midLeftBankRad = getPieceLeftBankRad(piece);
    const startLeftBankRad =
      options?.startLeftBankRad ??
      (piece.startBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.startBankDeg)
        : midLeftBankRad);
    const endLeftBankRad =
      options?.endLeftBankRad ??
      (piece.endBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.endBankDeg)
        : midLeftBankRad);
    const maxBankTwistDeg =
      (Math.max(
        Math.abs(midLeftBankRad - startLeftBankRad),
        Math.abs(endLeftBankRad - midLeftBankRad)
      ) *
        180) /
      Math.PI;
    const segments = Math.min(
      72,
      Math.max(
        slopeProfile === 'launch_quarter' ? 14 : 8,
        Math.ceil(Math.abs(angleDeg) / 7.5),
        Math.ceil(arcLen / 0.45),
        Math.ceil(maxBankTwistDeg / 6) * 2
      )
    );
    const deltaY = piece.deltaY ?? 0;
    const peakHeight =
      piece.peakHeight ?? (slopeProfile === 'hill' ? 0.35 : 0);

    const cx = sign * radius;
    const leftPts: Vec3Tuple[] = [];
    const rightPts: Vec3Tuple[] = [];
    const leftSegOuts: Array<[number, number]> = [];
    const rightSegOuts: Array<[number, number]> = [];

    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const theta = t * absRad;
      const rx = -sign * detCos(theta);
      const rz = -detSin(theta);
      const bankAtT = evalBankLift(
        t,
        startLeftBankRad,
        midLeftBankRad,
        endLeftBankRad
      );
      const cosB = detCos(bankAtT);
      const sinB = detSin(bankAtT);
      const elevY = evalTrackY(t, deltaY, peakHeight, slopeProfile);

      const innerR = radius - hw * cosB;
      const outerR = radius + hw * cosB;
      const lx = sign > 0 ? cx + rx * outerR : cx + rx * innerR;
      const lz = sign > 0 ? rz * outerR : rz * innerR;
      const rxp = sign > 0 ? cx + rx * innerR : cx + rx * outerR;
      const rzp = sign > 0 ? rz * innerR : rz * outerR;

      const ly = elevY + hw * sinB;
      const ry = elevY - hw * sinB;

      leftPts.push(W([lx, ly, lz]));
      rightPts.push(W([rxp, ry, rzp]));
    }

    const { leftH, rightH, backH, frontH } = resolvePieceRailHeights(piece);
    const hasSkirt = thickness > 0.001;
    const emitBottomCap = hasSkirt && piece.bottomCap !== false;

    const curveSmoothGroup =
      segments > 1 && (piece.slopeProfile ?? 'smooth') !== 'linear'
        ? `piece:${piece.id}`
        : undefined;
    for (let i = 0; i < segments; i++) {
      pushQuad(
        surfaceTriangles,
        leftPts[i],
        rightPts[i],
        rightPts[i + 1],
        leftPts[i + 1],
        surface,
        true,
        curveSmoothGroup
      );
      const midTheta = ((i + 0.5) / segments) * absRad;
      const rx = -sign * detCos(midTheta);
      const rz = -detSin(midTheta);
      const lOut = WDir(sign > 0 ? rx : -rx, sign > 0 ? rz : -rz);
      const rOut = WDir(sign > 0 ? -rx : rx, sign > 0 ? -rz : rz);
      leftSegOuts.push(lOut);
      rightSegOuts.push(rOut);

      if (hasSkirt) {
        addEdgeSkirt(
          skirtTriangles,
          leftPts[i + 1],
          leftPts[i],
          lOut[0],
          lOut[1],
          thickness
        );
        addEdgeSkirt(
          skirtTriangles,
          rightPts[i],
          rightPts[i + 1],
          rOut[0],
          rOut[1],
          thickness
        );
        if (emitBottomCap) {
          // Solid underside cap connecting across the bottom of the inner & outer skirts
          pushQuad(
            skirtTriangles,
            [leftPts[i][0], leftPts[i][1] - thickness, leftPts[i][2]],
            [
              leftPts[i + 1][0],
              leftPts[i + 1][1] - thickness,
              leftPts[i + 1][2],
            ],
            [
              rightPts[i + 1][0],
              rightPts[i + 1][1] - thickness,
              rightPts[i + 1][2],
            ],
            [rightPts[i][0], rightPts[i][1] - thickness, rightPts[i][2]],
            'oob',
            false
          );
        }
      }
    }

    if (leftH > 0.001) {
      for (let i = 0; i < segments; i++) {
        pushCurbSegment(
          curbSegments,
          leftPts[i + 1],
          leftPts[i],
          leftSegOuts[i][0],
          leftSegOuts[i][1],
          bumperW,
          leftH,
          bumperMat
        );
      }
    }
    if (rightH > 0.001) {
      for (let i = 0; i < segments; i++) {
        pushCurbSegment(
          curbSegments,
          rightPts[i],
          rightPts[i + 1],
          rightSegOuts[i][0],
          rightSegOuts[i][1],
          bumperW,
          rightH,
          bumperMat
        );
      }
    }
    const isClosedRing =
      Math.abs(Math.abs(angleDeg) - 360) < 0.5 &&
      Math.abs(deltaY) < 1e-4 &&
      Math.abs(peakHeight) < 1e-4;
    const backOut = WDir(0, 1);
    const endOut = WDir(sign * detSin(absRad), -detCos(absRad));
    if (backH > 0.001) {
      pushCurbSegment(
        curbSegments,
        leftPts[0],
        rightPts[0],
        backOut[0],
        backOut[1],
        bumperW,
        backH,
        bumperMat
      );
    }
    if (hasSkirt && !isClosedRing) {
      addEdgeSkirt(
        skirtTriangles,
        leftPts[0],
        rightPts[0],
        backOut[0],
        backOut[1],
        thickness
      );
    }
    if (frontH > 0.001) {
      pushCurbSegment(
        curbSegments,
        rightPts[segments],
        leftPts[segments],
        endOut[0],
        endOut[1],
        bumperW,
        frontH,
        bumperMat
      );
    }
    if (slopeProfile === 'launch_quarter' && deltaY > 0.05) {
      addEdgeSkirt(
        skirtTriangles,
        rightPts[segments],
        leftPts[segments],
        endOut[0],
        endOut[1],
        Math.max(thickness, deltaY + 0.15)
      );
    } else if (hasSkirt && !isClosedRing) {
      addEdgeSkirt(
        skirtTriangles,
        rightPts[segments],
        leftPts[segments],
        endOut[0],
        endOut[1],
        thickness
      );
    }

    const endX = cx - sign * detCos(absRad) * radius;
    const endZ = -detSin(absRad) * radius;
    sockets.push(
      { name: 'entry', position: W([0, 0, 0]), yawDeg: piece.yawDeg, width },
      {
        name: 'exit',
        position: W([endX, evalTrackY(1, deltaY, peakHeight, slopeProfile), endZ]),
        yawDeg: piece.yawDeg - angleDeg,
        width,
      }
    );
  } else if (piece.kind === 'green_pad') {
    const shape = piece.shape ?? 'octagon';
    const radius = piece.radius ?? 2.2;
    const sides = shape === 'circle' ? 24 : shape === 'rect' ? 4 : 8;
    const center = W([0, 0, 0]);
    const ring: Vec3Tuple[] = [];
    const offsetAngle = shape === 'rect' ? Math.PI / 4 : Math.PI / sides;

    for (let i = 0; i < sides; i++) {
      const a = offsetAngle + (i / sides) * Math.PI * 2;
      ring.push(W([detCos(a) * radius, 0, detSin(a) * radius]));
    }

    const openEdgeSet = new Set(piece.openEdges ?? []);
    const hasPadSkirt = thickness > 0.001;
    const emitPadBottom = hasPadSkirt && piece.bottomCap !== false;
    const centerBot: Vec3Tuple = [center[0], center[1] - thickness, center[2]];

    for (let i = 0; i < sides; i++) {
      const next = (i + 1) % sides;
      pushTri(surfaceTriangles, center, ring[next], ring[i], surface, true);
      if (emitPadBottom) {
        // Solid underside cap connecting across the bottom of the green pad skirt
        pushTri(
          skirtTriangles,
          centerBot,
          [ring[i][0], ring[i][1] - thickness, ring[i][2]],
          [ring[next][0], ring[next][1] - thickness, ring[next][2]],
          'oob',
          false
        );
      }

      const mx = (ring[i][0] + ring[next][0]) * 0.5 - center[0];
      const mz = (ring[i][2] + ring[next][2]) * 0.5 - center[2];
      const mlen = detHypot(mx, mz) || 1;
      const out: [number, number] = [mx / mlen, mz / mlen];
      const isOpen = openEdgeSet.has(i);
      const hasCurb = (piece.bumperOuter ?? true) && !isOpen && bumperH > 0.001;
      if (hasCurb) {
        pushCurbSegment(
          curbSegments,
          ring[i],
          ring[next],
          out[0],
          out[1],
          bumperW,
          bumperH,
          bumperMat
        );
      } else if (isOpen) {
        pushCurbSegment(
          curbSegments,
          ring[i],
          ring[next],
          out[0],
          out[1],
          bumperW,
          bumperH,
          bumperMat
        );
        curbSegments[curbSegments.length - 1].virtualOpen = true;
      }
      if (!isOpen && hasPadSkirt) {
        addEdgeSkirt(skirtTriangles, ring[i], ring[next], out[0], out[1], thickness);
      }
    }

    sockets.push({
      name: 'center',
      position: center,
      yawDeg: piece.yawDeg,
      width: radius * 2,
    });
  } else if (piece.kind === 'walkway_connector') {
    const w = Math.max(0.5, piece.width ?? 1.35);
    const l = Math.max(0.5, piece.length ?? w);
    const hw = w * 0.5;
    const hl = l * 0.5;
    const normYaw = (deg: number): number => ((deg % 360) + 360) % 360;

    sockets.push(
      {
        name: 'north',
        position: W([0, 0, -hl]),
        yawDeg: normYaw(piece.yawDeg),
        width: w,
        walkway: true,
      },
      {
        name: 'south',
        position: W([0, 0, hl]),
        yawDeg: normYaw(piece.yawDeg + 180),
        width: w,
        walkway: true,
      },
      {
        name: 'west',
        position: W([-hw, 0, 0]),
        yawDeg: normYaw(piece.yawDeg + 90),
        width: l,
        walkway: true,
      },
      {
        name: 'east',
        position: W([hw, 0, 0]),
        yawDeg: normYaw(piece.yawDeg - 90),
        width: l,
        walkway: true,
      }
    );

    if (!options?.deferCurbs) {
      // Standalone fallback deck slab (when compiled through compileHole, step 5b
      // builds the full terrain-aware auto-railing + ground-seated support geometry!)
      const deckMat: SurfaceMaterialId = piece.surface ?? 'wood_bumper';
      const railMat: SurfaceMaterialId = piece.bumperMaterial ?? 'wood_bumper';
      const deckThick = 0.14;
      const cNW = W([-hw, 0, -hl]);
      const cNE = W([hw, 0, -hl]);
      const cSE = W([hw, 0, hl]);
      const cSW = W([-hw, 0, hl]);
      const bNW: Vec3Tuple = [cNW[0], cNW[1] - deckThick, cNW[2]];
      const bNE: Vec3Tuple = [cNE[0], cNE[1] - deckThick, cNE[2]];
      const bSE: Vec3Tuple = [cSE[0], cSE[1] - deckThick, cSE[2]];
      const bSW: Vec3Tuple = [cSW[0], cSW[1] - deckThick, cSW[2]];
      const startIdx = surfaceTriangles.length;
      pushQuad(surfaceTriangles, cNW, cSW, cSE, cNE, deckMat, true);
      pushQuad(surfaceTriangles, bNW, bNE, bSE, bSW, railMat, false);
      pushQuad(surfaceTriangles, cNE, bNE, bNW, cNW, railMat, false);
      pushQuad(surfaceTriangles, cSW, bSW, bSE, cSE, railMat, false);
      pushQuad(surfaceTriangles, cNW, bNW, bSW, cSW, railMat, false);
      pushQuad(surfaceTriangles, cSE, bSE, bNE, cNE, railMat, false);
      for (let i = startIdx; i < surfaceTriangles.length; i++) {
        surfaceTriangles[i].offCourse = true;
      }
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  if (piece.walkable === false) {
    for (const tri of surfaceTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
    for (const tri of skirtTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
  }

  return {
    surfaceTriangles,
    skirtTriangles,
    sockets,
    curbSegments,
  };
}
