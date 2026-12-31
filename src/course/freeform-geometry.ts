import {
  detAsin,
  detCos,
  detHypot,
  detSin,
  detTan,
} from '../core/det-math.ts';
import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import {
  addEdgeSkirt,
  buildStitchedCurbs,
  computeNormal,
  pushCurbSegment,
  pushQuad,
  pushTri,
  type CurbBuildOptions,
  type CurbSegment,
} from './modular-pieces.ts';
import {
  isPipeSplineProfile,
  resolvePolygonEdgeBorderStyle,
  resolvePolygonEdgeSkirtHeight,
  resolvePolygonEdgeWallHeight,
  resolveSplineMouth,
  resolveSplinePointFillAngleDeg,
  type BumperPath,
  type ElevationNode,
  type ModularPieceInstance,
  type PolygonBorderStyle,
  type PolygonSurface,
  type SplineControlPoint,
  type SplineMouthKind,
  type SplineTrack,
} from './schema.ts';

export interface GeneratedFreeformGeometry {
  surfaceTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  curbSegments: CurbSegment[];
  cliffEdgeTriangles?: PhysicsTriangle[];
}

/**
 * Emits a thin (~1.8 cm) dark beveled rim strip strictly along the outer crest
 * of a cliff edge `p0 -> p1` (outward normal `outX, outZ`) so stacked cliff
 * tiers stand out clearly without intruding onto putting greens or clipping
 * banked fairways. Pure visual mesh (no physics impact).
 */
function pushCliffRimStrip(
  out: PhysicsTriangle[],
  p0: Vec3Tuple,
  p1: Vec3Tuple,
  outX: number,
  outZ: number
): void {
  const dx = p1[0] - p0[0];
  const dz = p1[2] - p0[2];
  if (dx * dx + dz * dz < 1e-6) return;
  const oLen = detHypot(outX, outZ);
  if (oLen < 1e-5) return;
  const nx = outX / oLen;
  const nz = outZ / oLen;

  const flip = dx * nz - dz * nx < 0;
  const a = flip ? p1 : p0;
  const b = flip ? p0 : p1;

  const innerOut = 0.002;
  const outerOut = 0.018;
  const lipOut = 0.022;
  const topLift = 0.001;
  const outerDrop = -0.002;
  const lipDrop = -0.02;

  const inA: Vec3Tuple = [a[0] + nx * innerOut, a[1] + topLift, a[2] + nz * innerOut];
  const inB: Vec3Tuple = [b[0] + nx * innerOut, b[1] + topLift, b[2] + nz * innerOut];
  const rimA: Vec3Tuple = [a[0] + nx * outerOut, a[1] + outerDrop, a[2] + nz * outerOut];
  const rimB: Vec3Tuple = [b[0] + nx * outerOut, b[1] + outerDrop, b[2] + nz * outerOut];
  const dropA: Vec3Tuple = [a[0] + nx * lipOut, a[1] + lipDrop, a[2] + nz * lipOut];
  const dropB: Vec3Tuple = [b[0] + nx * lipOut, b[1] + lipDrop, b[2] + nz * lipOut];

  pushQuad(out, inA, rimA, rimB, inB, 'oob', false);
  pushQuad(out, rimA, dropA, dropB, rimB, 'oob', false);
}

function catmullRom(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  t: number
): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

function intersectSegsXZ(
  a0: Vec3Tuple,
  a1: Vec3Tuple,
  b0: Vec3Tuple,
  b1: Vec3Tuple
): { x: number; z: number; tA: number; tB: number; yA: number; yB: number } | null {
  const dax = a1[0] - a0[0];
  const daz = a1[2] - a0[2];
  const dbx = b1[0] - b0[0];
  const dbz = b1[2] - b0[2];
  const det = dax * dbz - daz * dbx;
  if (Math.abs(det) < 1e-8) return null;
  const rx = b0[0] - a0[0];
  const rz = b0[2] - a0[2];
  const tA = (rx * dbz - rz * dbx) / det;
  const tB = (rx * daz - rz * dax) / det;
  if (tA < -1e-4 || tA > 1 + 1e-4 || tB < -1e-4 || tB > 1 + 1e-4) return null;
  const ca = Math.max(0, Math.min(1, tA));
  const cb = Math.max(0, Math.min(1, tB));
  return {
    x: a0[0] + dax * ca,
    z: a0[2] + daz * ca,
    tA: ca,
    tB: cb,
    yA: a0[1] + (a1[1] - a0[1]) * ca,
    yB: b0[1] + (b1[1] - b0[1]) * cb,
  };
}

/**
 * Detects and collapses sharp-corner inner-edge swallowtail self-intersections on a
 * spline offset polyline (`leftPts` or `rightPts`). When a spline turns tighter than
 * its half-width, the inner offset curve reverses against the spline's forward direction
 * and crosses itself. Snapping the inner loop vertices onto the exact intersection point
 * lets the incoming/outgoing rails, stone skirts, and green floor pivot cleanly at the
 * corner with zero overlap and zero inverted triangles.
 */
function collapseInnerEdgeCusps(
  edgePts: Vec3Tuple[],
  fwdDirs: ReadonlyArray<[number, number]>,
  frames: readonly SampledFrame[],
  closed: boolean
): void {
  const n = edgePts.length;
  if (n < 4) return;
  const segCount = closed ? n : n - 1;
  const maxSpan = closed ? Math.floor(n * 0.45) : Math.max(16, n - 2);

  for (let pass = 0; pass < 16; pass++) {
    let best: {
      startIdx: number;
      span: number;
      tA: number;
      tB: number;
      pt: Vec3Tuple;
    } | null = null;

    for (let i = 0; i < segCount; i++) {
      const iNext = (i + 1) % n;
      const a0 = edgePts[i];
      const a1 = edgePts[iNext];
      if (detHypot(a1[0] - a0[0], a1[2] - a0[2]) < 1e-4) continue;

      const maxJ = closed ? i + maxSpan : Math.min(segCount - 1, i + maxSpan);
      for (let jRaw = i + 2; jRaw <= maxJ; jRaw++) {
        const j = jRaw % n;
        if (closed && (j === i || (j + 1) % n === i)) continue;
        const jNext = (j + 1) % n;
        const b0 = edgePts[j];
        const b1 = edgePts[jNext];
        if (detHypot(b1[0] - b0[0], b1[2] - b0[2]) < 1e-4) continue;

        const hit = intersectSegsXZ(a0, a1, b0, b1);
        if (!hit) continue;
        // Skip figure-8 overpasses with large vertical separation
        if (Math.abs(hit.yA - hit.yB) > 0.65) continue;

        // Confirm this is a genuine inner-bend cusp where the offset edge reversed
        // direction relative to the spline centerline inside the loop (i+1 .. j).
        let hasReversal = false;
        const span = jRaw - i;
        for (let step = 1; step < span; step++) {
          const k = (i + step) % n;
          const kNext = (k + 1) % n;
          const dx = edgePts[kNext][0] - edgePts[k][0];
          const dz = edgePts[kNext][2] - edgePts[k][2];
          if (dx * fwdDirs[k][0] + dz * fwdDirs[k][1] < -1e-4) {
            hasReversal = true;
            break;
          }
        }
        if (!hasReversal) continue;

        // Prefer the outermost enclosing swallowtail loop
        if (!best || span > best.span) {
          best = {
            startIdx: i,
            span,
            tA: hit.tA,
            tB: hit.tB,
            pt: [hit.x, (hit.yA + hit.yB) * 0.5, hit.z],
          };
        }
      }
    }

    if (!best) break;

    // Snap micro-stubs within 6 cm of the intersection directly onto the corner vertex
    // so mitered curbs never emit sub-centimeter kinks next to the corner.
    const distToStart = detHypot(
      edgePts[best.startIdx][0] - best.pt[0],
      edgePts[best.startIdx][2] - best.pt[2]
    );
    const endSegNextIdx = (best.startIdx + best.span + 1) % n;
    const distToEnd = detHypot(
      edgePts[endSegNextIdx][0] - best.pt[0],
      edgePts[endSegNextIdx][2] - best.pt[2]
    );
    const rawFirstSnap = best.tA < 0.03 || distToStart < 0.06 ? 0 : 1;
    const rawLastSnap =
      best.tB > 0.97 || distToEnd < 0.06 ? best.span + 1 : best.span;
    // Never move the open start/end anchor vertices (0 or n-1) of an open spline, so
    // junction sockets and side-wall blends stay aligned to 0.000 mm!
    const firstSnap = !closed && best.startIdx === 0 ? 1 : rawFirstSnap;
    const lastSnap =
      !closed && best.startIdx + best.span + 1 >= n - 1
        ? best.span
        : rawLastSnap;
    for (let step = firstSnap; step <= lastSnap; step++) {
      const idx = (best.startIdx + step) % n;
      edgePts[idx] = [best.pt[0], best.pt[1], best.pt[2]];
    }

    // Smoothly ease the inner edge elevation on both approaches (up to 3 samples / ~0.9 m)
    // into best.pt[1] so sloped splines glide seamlessly around the collapsed corner!
    const easeSteps = 3;
    for (let k = 1; k <= easeSteps; k++) {
      const idxBefore = best.startIdx + firstSnap - k;
      if (closed || idxBefore > 0) {
        const idx = ((idxBefore % n) + n) % n;
        const t = k / (easeSteps + 1);
        const s = t * t * (3 - 2 * t);
        edgePts[idx] = [
          edgePts[idx][0],
          best.pt[1] + (edgePts[idx][1] - best.pt[1]) * s,
          edgePts[idx][2],
        ];
      }
      const idxAfter = best.startIdx + lastSnap + k;
      if (closed || idxAfter < n - 1) {
        const idx = ((idxAfter % n) + n) % n;
        const t = k / (easeSteps + 1);
        const s = t * t * (3 - 2 * t);
        edgePts[idx] = [
          edgePts[idx][0],
          best.pt[1] + (edgePts[idx][1] - best.pt[1]) * s,
          edgePts[idx][2],
        ];
      }
    }
  }

  // Second pass: collapse near-cusp pinches where an inner curve squeezes consecutive
  // vertices within < 4.5 cm (< 35% of centerline step) without quite crossing, which
  // would otherwise produce a steep vertical spike on sloped bends!
  let i = 0;
  while (i < segCount) {
    const iNext = (i + 1) % n;
    const dEdge = detHypot(
      edgePts[iNext][0] - edgePts[i][0],
      edgePts[iNext][2] - edgePts[i][2]
    );
    const dCenter = detHypot(
      frames[iNext].pos[0] - frames[i].pos[0],
      frames[iNext].pos[2] - frames[i].pos[2]
    );
    if (dEdge >= 1e-4 && dEdge < 0.045 && dEdge < dCenter * 0.35) {
      let end = i + 1;
      while (end < segCount) {
        const eNext = (end + 1) % n;
        const de = detHypot(
          edgePts[eNext][0] - edgePts[end][0],
          edgePts[eNext][2] - edgePts[end][2]
        );
        const dc = detHypot(
          frames[eNext].pos[0] - frames[end].pos[0],
          frames[eNext].pos[2] - frames[end].pos[2]
        );
        if (de < 0.045 && de < dc * 0.35) {
          end++;
        } else {
          break;
        }
      }
      let target: Vec3Tuple;
      if (!closed && i === 0) {
        // Keep open start vertex anchored exactly to OpenTrackEnd!
        target = [edgePts[0][0], edgePts[0][1], edgePts[0][2]];
      } else if (!closed && end >= n - 1) {
        // Keep open end vertex anchored exactly to OpenTrackEnd!
        target = [edgePts[n - 1][0], edgePts[n - 1][1], edgePts[n - 1][2]];
      } else {
        let sx = 0;
        let sy = 0;
        let sz = 0;
        const count = end - i + 1;
        for (let k = i; k <= end; k++) {
          const p = edgePts[k % n];
          sx += p[0];
          sy += p[1];
          sz += p[2];
        }
        target = [sx / count, sy / count, sz / count];
      }
      for (let k = i; k <= end; k++) {
        edgePts[k % n] = [target[0], target[1], target[2]];
      }
      i = end + 1;
    } else {
      i++;
    }
  }
}

interface SampledFrame {
  pos: Vec3Tuple;
  right: Vec3Tuple;
  width: number;
  bankRad: number;
  fillAngleRad: number;
  leftBumper: boolean;
  rightBumper: boolean;
  surface: SurfaceMaterialId;
}

/**
 * Mating boundary descriptor passed from `resolveHoleJunctions` back into
 * `buildSplineTrack` so a `'shaped'` pipe mouth seamlessly trims or extends
 * its 3D funnel rings flush onto an angled or curved parent edge.
 */
export interface PipeMouthJoinSpec {
  /** Signed distance outside the connected parent boundary (`> 0` outside, `< 0` inside). */
  signedDist: (x: number, z: number) => number;
  /** Exact parent surface elevation at `(x, z)` along the doorway. */
  sampleY: (x: number, z: number) => number;
  /** Unit XZ outward normal of the parent boundary at the doorway. */
  wallNormal: [number, number];
}

export interface WalkwayConnectorPortal {
  ownerId: string;
  side: 'north' | 'south' | 'east' | 'west' | 'start' | 'end';
  position: Vec3Tuple;
  outDir: [number, number];
  width: number;
}

export interface WalkwayConnectorRegion {
  id: string;
  /** World-space center [x, resolvedDeckY, z] */
  center: Vec3Tuple;
  cosY: number;
  sinY: number;
  hw: number;
  hl: number;
  /** Local bounding box extents including any cliff/shape auto-extension */
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
}

export interface WalkwayMiterJoin {
  splineId: string;
  end: 'start' | 'end';
  connectorId: string;
  /** First mitered mating corner on the connector edge (at connector deckY) */
  ptA: Vec3Tuple;
  /** Second mitered mating corner on the connector edge (at connector deckY) */
  ptB: Vec3Tuple;
  /** Connector deck elevation */
  deckY: number;
}

export interface SplineBuildOptions extends CurbBuildOptions {
  /** Optional terrain height sampler returning the highest ground surface <= maxY at (x, z) */
  sampleGroundY?: (x: number, z: number, maxY: number) => number | null;
  /** Fallback floor Y for elevated walkway support pilings over open water (default: -3.6) */
  defaultSupportFloorY?: number;
  /** Optional walkway connector sockets so walkway spline ends dock flush without duplicate bridges */
  walkwayConnectorPortals?: readonly WalkwayConnectorPortal[];
  /** Optional walkway connector footprints (including cliff auto-extensions) for walkway auto-extend & overlap cut-back */
  walkwayConnectors?: readonly WalkwayConnectorRegion[];
  /** Optional exact mitered connector joins for walkway start/end */
  walkwayMiterJoins?: {
    start?: WalkwayMiterJoin;
    end?: WalkwayMiterJoin;
  };
  /** Optional mating-wall specs for `'shaped'` pipe mouths computed by junction solver */
  pipeMouthJoins?: {
    start?: PipeMouthJoinSpec;
    end?: PipeMouthJoinSpec;
  };
}

/**
 * Evaluates a single cross-section point `(xIn, yIn, xOut, yOut)` relative to a pipe
 * spline centerline `(pos.x, pos.y, pos.z)` at cylinder angle `theta` (`0` = bottom,
 * `+pi/2` = right, `-pi/2` = left, `±pi` = top).
 * When `mouthWeight > 0` (`'shaped'` mouth), widens into a smooth guiding funnel with
 * a gently flattened lower floor apron and a gently arched roof portal.
 */
function evalPipeCrossSectionPoint(
  theta: number,
  radius: number,
  wallThick: number,
  mouthWeight: number
): { xIn: number; yIn: number; xOut: number; yOut: number } {
  const sinT = detSin(theta);
  const cosT = detCos(theta);
  if (mouthWeight <= 1e-5) {
    const rOut = radius + wallThick;
    return {
      xIn: radius * sinT,
      yIn: radius * (1 - cosT),
      xOut: rOut * sinT,
      yOut: radius - rOut * cosT,
    };
  }
  const upperT = cosT < 0 ? -cosT : 0;
  const flareX = 1 + (0.36 - 0.18 * upperT * upperT) * mouthWeight;
  const xIn = radius * sinT * flareX;
  const yCyl = radius * (1 - cosT);
  let yIn: number;
  if (cosT >= 0) {
    // Smooth flat-bottomed guiding funnel threshold: at the mouth (`mouthWeight = 1`),
    // the entire lower entry apron (`|theta| <= ~53°`) sits dead-flush at `y = 0` so
    // off-center balls roll in with zero vertical lip and are steered smoothly inward
    // as the trough curves into the full circular pipe barrel!
    const cFlat = 0.6;
    const yMouth =
      cosT >= cFlat
        ? 0
        : radius * ((cFlat - cosT) / cFlat) * ((cFlat - cosT) / cFlat);
    yIn = yCyl + (yMouth - yCyl) * mouthWeight;
  } else {
    const archLift = 0.16 * radius * mouthWeight * -cosT;
    yIn = yCyl + archLift;
  }
  const xOut = xIn + wallThick * sinT;
  const yOut = yIn - wallThick * cosT;
  return { xIn, yIn, xOut, yOut };
}

/**
 * Computes the exact horizontal opening span `[minX, maxX]` (along `right`) at a pipe
 * spline mouth so parent wall cutouts and ledges match the pipe's actual `fillAngleDeg`,
 * `bankDeg`, and `'shaped'` mouth flare!
 */
export function computePipeMouthSpan(
  width: number,
  fillAngleDeg: number,
  bankDeg: number,
  mouthKind: SplineMouthKind
): { minX: number; maxX: number; centerOffset: number; spanWidth: number } {
  const r = Math.max(0.18, width * 0.5);
  const wallThick = 0.068;
  const fillRad = (Math.max(30, Math.min(360, fillAngleDeg)) * Math.PI) / 180;
  const bankRad = (bankDeg * Math.PI) / 180;
  const halfArc = fillRad * 0.5;
  const mouthW = mouthKind === 'shaped' ? 1 : 0;
  const samples = 16;
  let minX = Infinity;
  let maxX = -Infinity;
  for (let c = 0; c <= samples; c++) {
    const theta = bankRad - halfArc + (c / samples) * fillRad;
    const pt = evalPipeCrossSectionPoint(theta, r, wallThick, mouthW);
    const xVal = mouthKind === 'shaped' ? pt.xOut : pt.xIn;
    if (xVal < minX) minX = xVal;
    if (xVal > maxX) maxX = xVal;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    return { minX: -r, maxX: r, centerOffset: 0, spanWidth: Math.max(0.24, r * 2) };
  }
  return {
    minX,
    maxX,
    centerOffset: (minX + maxX) * 0.5,
    spanWidth: Math.max(0.24, maxX - minX),
  };
}

function pushVerticalPost(
  out: PhysicsTriangle[],
  cx: number,
  yBot: number,
  yTop: number,
  cz: number,
  hw: number,
  mat: SurfaceMaterialId
): void {
  if (yTop <= yBot + 1e-4) return;
  const x0 = cx - hw;
  const x1 = cx + hw;
  const z0 = cz - hw;
  const z1 = cz + hw;
  const b00: Vec3Tuple = [x0, yBot, z0];
  const b10: Vec3Tuple = [x1, yBot, z0];
  const b11: Vec3Tuple = [x1, yBot, z1];
  const b01: Vec3Tuple = [x0, yBot, z1];
  const t00: Vec3Tuple = [x0, yTop, z0];
  const t10: Vec3Tuple = [x1, yTop, z0];
  const t11: Vec3Tuple = [x1, yTop, z1];
  const t01: Vec3Tuple = [x0, yTop, z1];
  // 4 outward sides + top + bottom caps
  pushQuad(out, b01, b11, t11, t01, mat, false); // +Z
  pushQuad(out, b10, b00, t00, t10, mat, false); // -Z
  pushQuad(out, b11, b10, t10, t11, mat, false); // +X
  pushQuad(out, b00, b01, t01, t00, mat, false); // -X
  pushQuad(out, t01, t11, t10, t00, mat, false); // +Y
  pushQuad(out, b00, b10, b11, b01, mat, false); // -Y
}

function pushBeam3D(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  halfW: number,
  halfH: number,
  mat: SurfaceMaterialId
): void {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const hLen = detHypot(dx, dz);
  if (hLen < 1e-4 && Math.abs(b[1] - a[1]) < 1e-4) return;
  const rx = hLen > 1e-4 ? -dz / hLen : 1;
  const rz = hLen > 1e-4 ? dx / hLen : 0;

  const aTL: Vec3Tuple = [a[0] - rx * halfW, a[1] + halfH, a[2] - rz * halfW];
  const aTR: Vec3Tuple = [a[0] + rx * halfW, a[1] + halfH, a[2] + rz * halfW];
  const aBR: Vec3Tuple = [a[0] + rx * halfW, a[1] - halfH, a[2] + rz * halfW];
  const aBL: Vec3Tuple = [a[0] - rx * halfW, a[1] - halfH, a[2] - rz * halfW];

  const bTL: Vec3Tuple = [b[0] - rx * halfW, b[1] + halfH, b[2] - rz * halfW];
  const bTR: Vec3Tuple = [b[0] + rx * halfW, b[1] + halfH, b[2] + rz * halfW];
  const bBR: Vec3Tuple = [b[0] + rx * halfW, b[1] - halfH, b[2] + rz * halfW];
  const bBL: Vec3Tuple = [b[0] - rx * halfW, b[1] - halfH, b[2] - rz * halfW];

  pushQuad(out, aTL, aTR, bTR, bTL, mat, false); // +Y top
  pushQuad(out, aBL, bBL, bBR, aBR, mat, false); // -Y bottom
  pushQuad(out, aBR, bBR, bTR, aTR, mat, false); // +right
  pushQuad(out, aTL, bTL, bBL, aBL, mat, false); // -right
  pushQuad(out, aBL, aBR, aTR, aTL, mat, false); // start cap
  pushQuad(out, bBR, bBL, bTL, bTR, mat, false); // end cap
}

/**
 * Compiles an arbitrary Catmull-Rom curved fairway with per-point width,
 * elevation, banking, and left/right bumper toggles.
 */
export function buildSplineTrack(
  track: SplineTrack,
  options?: SplineBuildOptions
): GeneratedFreeformGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const skirtTriangles: PhysicsTriangle[] = [];
  const curbSegments: CurbSegment[] = [];
  const cliffEdgeTriangles: PhysicsTriangle[] = [];
  const pts = track.points;
  if (pts.length < 2) {
    return { surfaceTriangles, skirtTriangles, curbSegments, cliffEdgeTriangles };
  }

  const samplesPerSeg = Math.max(2, track.samplesPerSegment ?? 8);
  const profile = track.profile ?? 'flat';
  const defaultSurface: SurfaceMaterialId = track.surface ?? 'fairway';
  const bumperMat: SurfaceMaterialId =
    track.bumperMaterial ??
    (profile === 'cliff_ledge' || profile === 'tube' ? 'stone' : 'wood_bumper');
  const bumperH = track.bumperHeight ?? 0.12;
  const bumperW = track.bumperWidth ?? 0.08;
  const thickness =
    track.thickness ?? (profile === 'cliff_ledge' ? 3.6 : 0.35);
  const closed = Boolean(track.closed);

  const getPt = (idx: number): SplineControlPoint => {
    if (closed) {
      const m = ((idx % pts.length) + pts.length) % pts.length;
      return pts[m];
    }
    return pts[Math.max(0, Math.min(pts.length - 1, idx))];
  };

  const segCount = closed ? pts.length : pts.length - 1;
  const rawSamples: Array<{
    pos: Vec3Tuple;
    width: number;
    bankRad: number;
    fillAngleRad: number;
    leftBumper: boolean;
    rightBumper: boolean;
    surface: SurfaceMaterialId;
  }> = [];

  for (let s = 0; s < segCount; s++) {
    const p0 = getPt(s - 1);
    const p1 = getPt(s);
    const p2 = getPt(s + 1);
    const p3 = getPt(s + 2);
    const fill1 = resolveSplinePointFillAngleDeg(track, p1);
    const fill2 = resolveSplinePointFillAngleDeg(track, p2);

    const steps = s === segCount - 1 && !closed ? samplesPerSeg : samplesPerSeg;
    for (let i = 0; i < steps; i++) {
      const t = i / samplesPerSeg;
      rawSamples.push({
        pos: [
          catmullRom(p0.position[0], p1.position[0], p2.position[0], p3.position[0], t),
          catmullRom(p0.position[1], p1.position[1], p2.position[1], p3.position[1], t),
          catmullRom(p0.position[2], p1.position[2], p2.position[2], p3.position[2], t),
        ],
        width: p1.width + (p2.width - p1.width) * t,
        bankRad:
          (((p1.bankDeg ?? 0) + ((p2.bankDeg ?? 0) - (p1.bankDeg ?? 0)) * t) *
            Math.PI) /
          180,
        fillAngleRad: ((fill1 + (fill2 - fill1) * t) * Math.PI) / 180,
        leftBumper: p1.leftBumper ?? true,
        rightBumper: p1.rightBumper ?? true,
        surface: p1.surface ?? defaultSurface,
      });
    }
  }

  if (!closed) {
    const last = pts[pts.length - 1];
    rawSamples.push({
      pos: [...last.position],
      width: last.width,
      bankRad: ((last.bankDeg ?? 0) * Math.PI) / 180,
      fillAngleRad: (resolveSplinePointFillAngleDeg(track, last) * Math.PI) / 180,
      leftBumper: last.leftBumper ?? true,
      rightBumper: last.rightBumper ?? true,
      surface: last.surface ?? defaultSurface,
    });
  }

  const frames: SampledFrame[] = rawSamples.map((sample, i) => {
    let tx: number;
    let tz: number;
    if (!closed && i === 0) {
      // Align open-spline entry face cleanly perpendicular to the initial control segment (p0 -> p1)
      tx = pts[1].position[0] - pts[0].position[0];
      tz = pts[1].position[2] - pts[0].position[2];
    } else if (!closed && i === rawSamples.length - 1) {
      // Align open-spline exit face cleanly perpendicular to the final control segment
      const last = pts.length - 1;
      tx = pts[last].position[0] - pts[last - 1].position[0];
      tz = pts[last].position[2] - pts[last - 1].position[2];
    } else {
      const prev =
        rawSamples[closed ? (i - 1 + rawSamples.length) % rawSamples.length : Math.max(0, i - 1)];
      const next =
        rawSamples[closed ? (i + 1) % rawSamples.length : Math.min(rawSamples.length - 1, i + 1)];
      tx = next.pos[0] - prev.pos[0];
      tz = next.pos[2] - prev.pos[2];
    }
    const len = detHypot(tx, tz) || 1;
    // Right vector in XZ plane: cross(forward, up) = (-tz, 0, tx) normalized
    const rx = -tz / len;
    const rz = tx / len;
    return {
      ...sample,
      right: [rx, 0, rz],
    };
  });

  // Specialized architectural pedestrian walkway profile (`profile === 'walkway'`):
  // - Automatically drapes as a flush ground path & widened landing pad where near terrain
  // - Optional low decorative rock wall / wooden curb on ground-level spans (step-overable!)
  // - Automatic horizontal stair treads & risers wherever grade is steep (> ~9 deg)
  // - Waist-high side railings (posts + handrail + mid-rail) on elevated spans
  // - Sturdy paired support pillars + cross-braces running cleanly down to ground/water!
  if (profile === 'walkway') {
    const deckMat: SurfaceMaterialId = track.surface ?? 'wood_bumper';
    const railMat: SurfaceMaterialId = track.bumperMaterial ?? 'wood_bumper';
    const useSupports = track.walkwaySupports !== false;
    const useRailings = track.walkwayRailings !== false;
    const useStairs = track.walkwayStairs !== false;
    const groundBorder = track.walkwayGroundBorder ?? 'rock_wall';
    const sampleGroundY = options?.sampleGroundY;
    const fallbackFloorY = options?.defaultSupportFloorY ?? -3.6;
    const connectorPortals = options?.walkwayConnectorPortals ?? [];
    const walkwayConnectors = options?.walkwayConnectors ?? [];
    const miterStart = !closed ? options?.walkwayMiterJoins?.start : undefined;
    const miterEnd = !closed ? options?.walkwayMiterJoins?.end : undefined;

    const toConnLocal = (
      conn: WalkwayConnectorRegion,
      x: number,
      z: number
    ): [number, number] => {
      const dx = x - conn.center[0];
      const dz = z - conn.center[2];
      return [
        dx * conn.cosY - dz * conn.sinY,
        dx * conn.sinY + dz * conn.cosY,
      ];
    };

    const fromConnLocal = (
      conn: WalkwayConnectorRegion,
      lx: number,
      lz: number,
      y: number
    ): Vec3Tuple => [
      conn.center[0] + lx * conn.cosY + lz * conn.sinY,
      y,
      conn.center[2] - lx * conn.sinY + lz * conn.cosY,
    ];

    const rayHitConnector2D = (
      conn: WalkwayConnectorRegion,
      pos: Vec3Tuple,
      dirX: number,
      dirZ: number,
      maxDist: number
    ): { inside: boolean; tHit: number } | null => {
      if (Math.abs(pos[1] - conn.center[1]) > 0.48) return null;
      const [ox, oz] = toConnLocal(conn, pos[0], pos[2]);
      if (
        ox >= conn.xMin - 0.01 &&
        ox <= conn.xMax + 0.01 &&
        oz >= conn.zMin - 0.01 &&
        oz <= conn.zMax + 0.01
      ) {
        return { inside: true, tHit: 0 };
      }
      const vx = dirX * conn.cosY - dirZ * conn.sinY;
      const vz = dirX * conn.sinY + dirZ * conn.cosY;
      let tEnter = 0;
      let tExit = maxDist;
      const slab = (o: number, v: number, lo: number, hi: number): boolean => {
        if (Math.abs(v) < 1e-7) {
          return o >= lo && o <= hi;
        }
        let a = (lo - o) / v;
        let b = (hi - o) / v;
        if (a > b) {
          const tmp = a;
          a = b;
          b = tmp;
        }
        if (a > tEnter) tEnter = a;
        if (b < tExit) tExit = b;
        return tEnter <= tExit;
      };
      if (
        slab(ox, vx, conn.xMin, conn.xMax) &&
        slab(oz, vz, conn.zMin, conn.zMax) &&
        tExit >= 0 &&
        tEnter <= maxDist
      ) {
        return { inside: false, tHit: Math.max(0, tEnter) };
      }
      return null;
    };

    // Auto-extend open walkway endpoints so short or angled ends reach cleanly into
    // any nearby (or auto-extended!) walkway connector (when not already handled by an
    // exact miter join); the overlap cut-back pass trims edges onto the connector's face!
    let startConnectedToConnector = Boolean(miterStart);
    let endConnectedToConnector = Boolean(miterEnd);
    const activeFrames: SampledFrame[] = [...frames];
    if (!closed && activeFrames.length >= 2 && walkwayConnectors.length > 0) {
      if (!miterStart) {
        const f0 = activeFrames[0];
        const f1 = activeFrames[1];
        const sdx = f0.pos[0] - f1.pos[0];
        const sdz = f0.pos[2] - f1.pos[2];
        const slen = detHypot(sdx, sdz) || 1;
        const sDirX = sdx / slen;
        const sDirZ = sdz / slen;
        let bestStartHit: {
          conn: WalkwayConnectorRegion;
          inside: boolean;
          tHit: number;
        } | null = null;
        for (const conn of walkwayConnectors) {
          const hit = rayHitConnector2D(conn, f0.pos, sDirX, sDirZ, 1.85);
          if (
            hit &&
            (!bestStartHit ||
              (hit.inside && !bestStartHit.inside) ||
              hit.tHit < bestStartHit.tHit)
          ) {
            bestStartHit = { conn, ...hit };
          }
        }
        if (bestStartHit) {
          startConnectedToConnector = true;
          if (!bestStartHit.inside) {
            const pushDist =
              bestStartHit.tHit + Math.max(0.45, f0.width * 0.65);
            activeFrames.unshift({
              ...f0,
              pos: [
                f0.pos[0] + sDirX * pushDist,
                bestStartHit.conn.center[1],
                f0.pos[2] + sDirZ * pushDist,
              ],
              right: [...f0.right],
            });
          }
        }
      }

      if (!miterEnd) {
        const fLast = activeFrames[activeFrames.length - 1];
        const fPrev = activeFrames[activeFrames.length - 2];
        const edx = fLast.pos[0] - fPrev.pos[0];
        const edz = fLast.pos[2] - fPrev.pos[2];
        const elen = detHypot(edx, edz) || 1;
        const eDirX = edx / elen;
        const eDirZ = edz / elen;
        let bestEndHit: {
          conn: WalkwayConnectorRegion;
          inside: boolean;
          tHit: number;
        } | null = null;
        for (const conn of walkwayConnectors) {
          const hit = rayHitConnector2D(conn, fLast.pos, eDirX, eDirZ, 1.85);
          if (
            hit &&
            (!bestEndHit ||
              (hit.inside && !bestEndHit.inside) ||
              hit.tHit < bestEndHit.tHit)
          ) {
            bestEndHit = { conn, ...hit };
          }
        }
        if (bestEndHit) {
          endConnectedToConnector = true;
          if (!bestEndHit.inside) {
            const pushDist =
              bestEndHit.tHit + Math.max(0.45, fLast.width * 0.65);
            activeFrames.push({
              ...fLast,
              pos: [
                fLast.pos[0] + eDirX * pushDist,
                bestEndHit.conn.center[1],
                fLast.pos[2] + eDirZ * pushDist,
              ],
              right: [...fLast.right],
            });
          }
        }
      }
    }

    const findMatchingConnectorPortal = (
      pos: Vec3Tuple
    ): WalkwayConnectorPortal | null => {
      let best: WalkwayConnectorPortal | null = null;
      let bestDist = 0.42;
      for (const p of connectorPortals) {
        if (Math.abs(p.position[1] - pos[1]) > 0.35) continue;
        const d = detHypot(p.position[0] - pos[0], p.position[2] - pos[2]);
        if (d <= bestDist) {
          bestDist = d;
          best = p;
        }
      }
      return best;
    };

    const startPortal =
      !closed && activeFrames.length >= 2
        ? findMatchingConnectorPortal(activeFrames[0].pos)
        : null;
    const endPortal =
      !closed && activeFrames.length >= 2
        ? findMatchingConnectorPortal(activeFrames[activeFrames.length - 1].pos)
        : null;

    const n = activeFrames.length;
    const groundYs: Array<number | null> = new Array(n);
    const isGround: boolean[] = new Array(n);
    const edgeGroundL: Array<number | null> = new Array(n);
    const edgeGroundR: Array<number | null> = new Array(n);

    const isMatchingGround = (
      g: number | null,
      refY: number
    ): g is number => g !== null && refY - g <= 0.28 && refY - g >= -0.45;

    // Sample full width (left, center, right) at every frame: a walkway frame only
    // drapes as a ground path when terrain solidly supports the ENTIRE width; if
    // ground drops away on either side (or between segments), elevate it into a
    // level platform bridge spanning cleanly across the gap!
    for (let k = 0; k < n; k++) {
      const f = activeFrames[k];
      const baseHw = Math.max(0.42, f.width * 0.5);
      const lx = f.pos[0] - f.right[0] * baseHw;
      const lz = f.pos[2] - f.right[2] * baseHw;
      const rx = f.pos[0] + f.right[0] * baseHw;
      const rz = f.pos[2] + f.right[2] * baseHw;

      const cG = sampleGroundY
        ? sampleGroundY(f.pos[0], f.pos[2], f.pos[1] + 0.35)
        : null;
      const lG = sampleGroundY ? sampleGroundY(lx, lz, f.pos[1] + 0.35) : null;
      const rG = sampleGroundY ? sampleGroundY(rx, rz, f.pos[1] + 0.35) : null;

      groundYs[k] = cG;
      edgeGroundL[k] = lG;
      edgeGroundR[k] = rG;

      const fullWidthSupported =
        isMatchingGround(cG, f.pos[1]) &&
        isMatchingGround(lG, f.pos[1]) &&
        isMatchingGround(rG, f.pos[1]) &&
        Math.abs(lG - cG) <= 0.28 &&
        Math.abs(rG - cG) <= 0.28;
      isGround[k] = fullWidthSupported;
    }

    // Build per-frame left/right edge points (flaring slightly into welcoming landings
    // wherever a walkway touches down at ground level, and keeping elevated/partial-ground
    // frames dead-level while trimming any side that overlaps cliff/ground cleanly back
    // to the exact cliff contour — just like joined splines!)
    const wLeft: Vec3Tuple[] = new Array(n);
    const wRight: Vec3Tuple[] = new Array(n);
    const wCenterY: number[] = new Array(n);
    const trimmedLeft: boolean[] = new Array(n).fill(false);
    const trimmedRight: boolean[] = new Array(n).fill(false);

    const isTrimGround = (g: number | null, refY: number): g is number =>
      g !== null && refY - g <= 0.18 && refY - g >= -0.45;

    // Binary-search exact cliff/ground contour along segment pAir (t=0) -> pGround (t=1),
    // returning the smallest t in [0, 1] where terrain meets `refY` (plus exact ground Y).
    const findGroundEdgeAlong = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      refY: number
    ): { t: number; y: number } | null => {
      if (!sampleGroundY) return null;
      const steps = 12;
      let hitT = -1;
      let hitY = refY;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const g = sampleGroundY(
          ax + (bx - ax) * t,
          az + (bz - az) * t,
          refY + 0.45
        );
        if (isTrimGround(g, refY)) {
          hitT = t;
          hitY = g;
          break;
        }
      }
      if (hitT < 0) return null;
      let lo = Math.max(0, hitT - 1 / steps);
      let hi = hitT;
      for (let iter = 0; iter < 6; iter++) {
        const mid = (lo + hi) * 0.5;
        const g = sampleGroundY(
          ax + (bx - ax) * mid,
          az + (bz - az) * mid,
          refY + 0.45
        );
        if (isTrimGround(g, refY)) {
          hi = mid;
          hitY = g;
        } else {
          lo = mid;
        }
      }
      return { t: hi, y: hitY };
    };

    for (let k = 0; k < n; k++) {
      const f = activeFrames[k];
      const baseHw = Math.max(0.42, f.width * 0.5);
      const isPortalEnd =
        (!closed && k === 0 && (startPortal !== null || startConnectedToConnector)) ||
        (!closed && k === n - 1 && (endPortal !== null || endConnectedToConnector));
      const wantsFlare =
        !isPortalEnd &&
        isGround[k] &&
        ((k > 0 && !isGround[k - 1]) ||
          (k + 1 < n && !isGround[k + 1]) ||
          (!closed && (k === 0 || k === n - 1)));
      let hw = baseHw;
      if (wantsFlare) {
        const flaredHw = baseHw * 1.16;
        const flx = f.pos[0] - f.right[0] * flaredHw;
        const flz = f.pos[2] - f.right[2] * flaredHw;
        const frx = f.pos[0] + f.right[0] * flaredHw;
        const frz = f.pos[2] + f.right[2] * flaredHw;
        const flG = sampleGroundY ? sampleGroundY(flx, flz, f.pos[1] + 0.35) : groundYs[k];
        const frG = sampleGroundY ? sampleGroundY(frx, frz, f.pos[1] + 0.35) : groundYs[k];
        const centerG = groundYs[k];
        if (
          isMatchingGround(flG, f.pos[1]) &&
          isMatchingGround(frG, f.pos[1]) &&
          centerG !== null &&
          Math.abs(flG - centerG) <= 0.28 &&
          Math.abs(frG - centerG) <= 0.28
        ) {
          hw = flaredHw;
        }
      }
      let lx = f.pos[0] - f.right[0] * hw;
      let lz = f.pos[2] - f.right[2] * hw;
      let rx = f.pos[0] + f.right[0] * hw;
      let rz = f.pos[2] + f.right[2] * hw;

      if (isPortalEnd) {
        const portal = k === 0 ? startPortal : endPortal;
        const deckY = portal ? portal.position[1] : f.pos[1];
        wCenterY[k] = deckY;
        // Preserve cliff-trim state from the adjacent frame so a cliff-hugging walkway
        // never sprouts a stray railing on its cliff-side edge right at a connector!
        const adj = k === 0 ? Math.min(n - 1, 1) : Math.max(0, n - 2);
        if (isTrimGround(edgeGroundL[k], deckY) || isTrimGround(edgeGroundL[adj], deckY)) {
          trimmedLeft[k] = true;
        }
        if (isTrimGround(edgeGroundR[k], deckY) || isTrimGround(edgeGroundR[adj], deckY)) {
          trimmedRight[k] = true;
        }
        wLeft[k] = [lx, deckY, lz];
        wRight[k] = [rx, deckY, rz];
      } else if (isGround[k]) {
        const cGround = groundYs[k] ?? f.pos[1];
        const lRaw = sampleGroundY
          ? sampleGroundY(lx, lz, f.pos[1] + 0.4)
          : cGround;
        const rRaw = sampleGroundY
          ? sampleGroundY(rx, rz, f.pos[1] + 0.4)
          : cGround;
        const lGround =
          lRaw !== null && Math.abs(lRaw - cGround) <= 0.3 ? lRaw : cGround;
        const rGround =
          rRaw !== null && Math.abs(rRaw - cGround) <= 0.3 ? rRaw : cGround;
        wCenterY[k] = cGround + 0.014;
        wLeft[k] = [lx, lGround + 0.014, lz];
        wRight[k] = [rx, rGround + 0.014, rz];
      } else {
        // If partially resting on a cliff edge (one side supported while the other
        // hangs over air), keep the platform flush with the supported ground edge
        // AND cut back the overlapping ground-side edge right to the cliff contour!
        let deckY = f.pos[1];
        const candidates = [groundYs[k], edgeGroundL[k], edgeGroundR[k]];
        for (const g of candidates) {
          if (isMatchingGround(g, f.pos[1]) && g + 0.014 > deckY) {
            deckY = g + 0.014;
          }
        }
        const leftHitsGround = isTrimGround(edgeGroundL[k], deckY);
        const rightHitsGround = isTrimGround(edgeGroundR[k], deckY);
        const fullW = hw * 2;
        const tuckFrac = 0.04 / fullW;
        const minFrac = 0.14 / fullW;

        if (leftHitsGround && !rightHitsGround) {
          // Right edge is over air; trim left edge cleanly back to the cliff contour!
          const edge = findGroundEdgeAlong(rx, rz, lx, lz, deckY);
          if (edge) {
            const tTrim = Math.max(minFrac, Math.min(1, edge.t + tuckFrac));
            lx = rx + (lx - rx) * tTrim;
            lz = rz + (lz - rz) * tTrim;
            trimmedLeft[k] = true;
          }
        } else if (rightHitsGround && !leftHitsGround) {
          // Left edge is over air; trim right edge cleanly back to the cliff contour!
          const edge = findGroundEdgeAlong(lx, lz, rx, rz, deckY);
          if (edge) {
            const tTrim = Math.max(minFrac, Math.min(1, edge.t + tuckFrac));
            rx = lx + (rx - lx) * tTrim;
            rz = lz + (rz - lz) * tTrim;
            trimmedRight[k] = true;
          }
        }

        wCenterY[k] = deckY;
        wLeft[k] = [lx, deckY, lz];
        wRight[k] = [rx, deckY, rz];
      }
    }

    // Apply exact mitered walkway-to-connector joins (extending the outer side & cutting
    // back the overlapping inner side right to the connector's exact miter corners!)
    let miterStartConnId: string | null = null;
    let miterEndConnId: string | null = null;
    if (miterStart && activeFrames.length >= 2) {
      const f0 = activeFrames[0];
      const f1 = activeFrames[1];
      const fdx = f1.pos[0] - f0.pos[0];
      const fdz = f1.pos[2] - f0.pos[2];
      const flen = detHypot(fdx, fdz) || 1;
      const walkFwdX = fdx / flen;
      const walkFwdZ = fdz / flen;
      const abX = miterStart.ptB[0] - miterStart.ptA[0];
      const abZ = miterStart.ptB[2] - miterStart.ptA[2];
      const aIsLeft = abX * f0.right[0] + abZ * f0.right[2] >= 0;
      const leftPt: Vec3Tuple = aIsLeft ? [...miterStart.ptA] : [...miterStart.ptB];
      const rightPt: Vec3Tuple = aIsLeft ? [...miterStart.ptB] : [...miterStart.ptA];
      leftPt[1] = miterStart.deckY;
      rightPt[1] = miterStart.deckY;

      let kKeep = 0;
      while (kKeep < activeFrames.length - 1) {
        const dL =
          (wLeft[kKeep][0] - leftPt[0]) * walkFwdX +
          (wLeft[kKeep][2] - leftPt[2]) * walkFwdZ;
        const dR =
          (wRight[kKeep][0] - rightPt[0]) * walkFwdX +
          (wRight[kKeep][2] - rightPt[2]) * walkFwdZ;
        if (dL > 0.04 && dR > 0.04) break;
        kKeep++;
      }

      const midPos: Vec3Tuple = [
        (leftPt[0] + rightPt[0]) * 0.5,
        miterStart.deckY,
        (leftPt[2] + rightPt[2]) * 0.5,
      ];
      const miterFrame: SampledFrame = {
        ...activeFrames[0],
        pos: midPos,
        right: [...activeFrames[0].right],
      };
      activeFrames.splice(0, kKeep, miterFrame);
      wLeft.splice(0, kKeep, leftPt);
      wRight.splice(0, kKeep, rightPt);
      wCenterY.splice(0, kKeep, miterStart.deckY);
      groundYs.splice(0, kKeep, groundYs[0]);
      isGround.splice(0, kKeep, isGround[kKeep] ?? false);
      edgeGroundL.splice(0, kKeep, edgeGroundL[kKeep] ?? null);
      edgeGroundR.splice(0, kKeep, edgeGroundR[kKeep] ?? null);
      trimmedLeft.splice(0, kKeep, trimmedLeft[kKeep] ?? false);
      trimmedRight.splice(0, kKeep, trimmedRight[kKeep] ?? false);
      miterStartConnId = miterStart.connectorId;
    }

    if (miterEnd && activeFrames.length >= 2) {
      const last = activeFrames.length - 1;
      const fLast = activeFrames[last];
      const fPrev = activeFrames[last - 1];
      const fdx = fPrev.pos[0] - fLast.pos[0];
      const fdz = fPrev.pos[2] - fLast.pos[2];
      const flen = detHypot(fdx, fdz) || 1;
      const walkBackX = fdx / flen;
      const walkBackZ = fdz / flen;
      const abX = miterEnd.ptB[0] - miterEnd.ptA[0];
      const abZ = miterEnd.ptB[2] - miterEnd.ptA[2];
      const aIsLeft = abX * fLast.right[0] + abZ * fLast.right[2] >= 0;
      const leftPt: Vec3Tuple = aIsLeft ? [...miterEnd.ptA] : [...miterEnd.ptB];
      const rightPt: Vec3Tuple = aIsLeft ? [...miterEnd.ptB] : [...miterEnd.ptA];
      leftPt[1] = miterEnd.deckY;
      rightPt[1] = miterEnd.deckY;

      let kKeep = last;
      while (kKeep > 0) {
        const dL =
          (wLeft[kKeep][0] - leftPt[0]) * walkBackX +
          (wLeft[kKeep][2] - leftPt[2]) * walkBackZ;
        const dR =
          (wRight[kKeep][0] - rightPt[0]) * walkBackX +
          (wRight[kKeep][2] - rightPt[2]) * walkBackZ;
        if (dL > 0.04 && dR > 0.04) break;
        kKeep--;
      }

      const dropCount = activeFrames.length - 1 - kKeep;
      const midPos: Vec3Tuple = [
        (leftPt[0] + rightPt[0]) * 0.5,
        miterEnd.deckY,
        (leftPt[2] + rightPt[2]) * 0.5,
      ];
      const miterFrame: SampledFrame = {
        ...activeFrames[last],
        pos: midPos,
        right: [...activeFrames[last].right],
      };
      activeFrames.splice(kKeep + 1, dropCount, miterFrame);
      wLeft.splice(kKeep + 1, dropCount, leftPt);
      wRight.splice(kKeep + 1, dropCount, rightPt);
      wCenterY.splice(kKeep + 1, dropCount, miterEnd.deckY);
      groundYs.splice(kKeep + 1, dropCount, groundYs[kKeep]);
      isGround.splice(kKeep + 1, dropCount, isGround[kKeep] ?? false);
      edgeGroundL.splice(kKeep + 1, dropCount, edgeGroundL[kKeep] ?? null);
      edgeGroundR.splice(kKeep + 1, dropCount, edgeGroundR[kKeep] ?? null);
      trimmedLeft.splice(kKeep + 1, dropCount, trimmedLeft[kKeep] ?? false);
      trimmedRight.splice(kKeep + 1, dropCount, trimmedRight[kKeep] ?? false);
      miterEndConnId = miterEnd.connectorId;
    }

    const effN = activeFrames.length;
    const effQuadCount = closed ? effN : effN - 1;

    // Track cumulative horizontal distance for evenly spaced baluster posts & support piers
    let distSincePost = 999;
    let distSinceSupport = 999;
    const deckThick = 0.14;
    const railTopH = 0.88;
    const railMidH = 0.48;

    // Detect open walkway endpoints near a cliff/mesa edge and plan docking platforms
    // so the walkway extends a solid landing right onto the cliff edge (and leaves
    // the docking-side railing open for effortless stepping onto the cliff!).
    interface EndpointDockSpec {
      endIdx: number;
      mode: 'longitudinal' | 'lateral_left' | 'lateral_right';
      hitDist: number;
      hitY: number;
    }
    const endpointDocks: EndpointDockSpec[] = [];
    const skipStartLeftRail = new Set<number>();
    const skipStartRightRail = new Set<number>();

    if (!closed && sampleGroundY && effN >= 2) {
      const checkEndpoint = (endIdx: number, dirSign: -1 | 1): void => {
        if (isGround[endIdx]) return;
        const f = activeFrames[endIdx];
        const endY = wCenterY[endIdx];
        // Only extend a docking bridge when the open end center is still over air
        // (i.e. has not yet landed solidly onto the cliff edge!).
        if (isMatchingGround(groundYs[endIdx], endY)) return;
        // Frame forward along spline = (right.z, -right.x)
        const fwdX = f.right[2] * dirSign;
        const fwdZ = -f.right[0] * dirSign;
        const hw = Math.max(0.42, f.width * 0.5);

        // 1. Check straight ahead past the open end (center + left/right corners)
        //    for a cliff/green edge to reach
        for (let d = 0.15; d <= 2.4; d += 0.15) {
          const cx = f.pos[0] + fwdX * d;
          const cz = f.pos[2] + fwdZ * d;
          const gC = sampleGroundY(cx, cz, endY + 0.45);
          const gL = sampleGroundY(
            cx - f.right[0] * hw * 0.65,
            cz - f.right[2] * hw * 0.65,
            endY + 0.45
          );
          const gR = sampleGroundY(
            cx + f.right[0] * hw * 0.65,
            cz + f.right[2] * hw * 0.65,
            endY + 0.45
          );
          const gHit =
            gC !== null && Math.abs(gC - endY) <= 0.48
              ? gC
              : gL !== null && Math.abs(gL - endY) <= 0.48
                ? gL
                : gR !== null && Math.abs(gR - endY) <= 0.48
                  ? gR
                  : null;
          if (gHit !== null) {
            endpointDocks.push({
              endIdx,
              mode: 'longitudinal',
              hitDist: d,
              hitY: gHit,
            });
            return;
          }
        }

        // 2. Otherwise check left & right sides of the endpoint for an adjacent cliff edge
        for (const side of [-1, 1] as const) {
          const edgeG = side < 0 ? edgeGroundL[endIdx] : edgeGroundR[endIdx];
          if (isMatchingGround(edgeG, endY)) continue;
          const sx = f.right[0] * side;
          const sz = f.right[2] * side;
          for (let d = 0.15; d <= 2.0; d += 0.15) {
            const px = f.pos[0] + sx * (hw + d);
            const pz = f.pos[2] + sz * (hw + d);
            const g = sampleGroundY(px, pz, endY + 0.45);
            if (g !== null && Math.abs(g - endY) <= 0.48) {
              endpointDocks.push({
                endIdx,
                mode: side < 0 ? 'lateral_left' : 'lateral_right',
                hitDist: d,
                hitY: g,
              });
              // Leave railing open along the docked doorway near this endpoint
              const doorwaySeg = endIdx === 0 ? 0 : Math.max(0, effQuadCount - 1);
              if (side < 0) skipStartLeftRail.add(doorwaySeg);
              else skipStartRightRail.add(doorwaySeg);
              // Also check adjacent segment if segments are short
              const segLen = detHypot(
                activeFrames[Math.min(effN - 1, doorwaySeg + 1)].pos[0] -
                  activeFrames[doorwaySeg].pos[0],
                activeFrames[Math.min(effN - 1, doorwaySeg + 1)].pos[2] -
                  activeFrames[doorwaySeg].pos[2]
              );
              if (segLen < 0.75) {
                const neighborSeg =
                  endIdx === 0
                    ? Math.min(effQuadCount - 1, 1)
                    : Math.max(0, effQuadCount - 2);
                if (side < 0) skipStartLeftRail.add(neighborSeg);
                else skipStartRightRail.add(neighborSeg);
              }
              return;
            }
          }
        }
      };

      if (!startPortal && !startConnectedToConnector) checkEndpoint(0, -1);
      if (!endPortal && !endConnectedToConnector) checkEndpoint(effN - 1, 1);
    }

    const emitSolidPlatformSlab = (
      aL: Vec3Tuple,
      aR: Vec3Tuple,
      bR: Vec3Tuple,
      bL: Vec3Tuple,
      capStart: boolean,
      capEnd: boolean
    ): void => {
      pushQuad(surfaceTriangles, aL, aR, bR, bL, deckMat, true);
      const aLb: Vec3Tuple = [aL[0], aL[1] - deckThick, aL[2]];
      const aRb: Vec3Tuple = [aR[0], aR[1] - deckThick, aR[2]];
      const bRb: Vec3Tuple = [bR[0], bR[1] - deckThick, bR[2]];
      const bLb: Vec3Tuple = [bL[0], bL[1] - deckThick, bL[2]];
      pushQuad(surfaceTriangles, bL, bLb, aLb, aL, railMat, false);
      pushQuad(surfaceTriangles, aR, aRb, bRb, bR, railMat, false);
      pushQuad(surfaceTriangles, aLb, bLb, bRb, aRb, railMat, false);
      if (capStart) {
        pushQuad(surfaceTriangles, aL, aLb, aRb, aR, railMat, false);
      }
      if (capEnd) {
        pushQuad(surfaceTriangles, bR, bRb, bLb, bL, railMat, false);
      }
    };

    interface WalkwaySubSpan {
      l0: Vec3Tuple;
      r0: Vec3Tuple;
      y0: number;
      l1: Vec3Tuple;
      r1: Vec3Tuple;
      y1: number;
      cutStart: boolean;
      cutEnd: boolean;
    }

    type BoxFace = 'xMin' | 'xMax' | 'zMin' | 'zMax';

    const clipSegmentAgainstConnectors = (
      segL0: Vec3Tuple,
      segR0: Vec3Tuple,
      segY0: number,
      segL1: Vec3Tuple,
      segR1: Vec3Tuple,
      segY1: number,
      skipConnIds?: ReadonlySet<string>
    ): WalkwaySubSpan[] => {
      let current: WalkwaySubSpan[] = [
        {
          l0: segL0,
          r0: segR0,
          y0: segY0,
          l1: segL1,
          r1: segR1,
          y1: segY1,
          cutStart: false,
          cutEnd: false,
        },
      ];
      if (walkwayConnectors.length === 0) return current;

      for (const conn of walkwayConnectors) {
        if (skipConnIds?.has(conn.id)) continue;
        const cy = conn.center[1];
        const nextSpans: WalkwaySubSpan[] = [];
        for (const sp of current) {
          if (
            Math.min(sp.y0, sp.y1) > cy + 0.55 ||
            Math.max(sp.y0, sp.y1) < cy - 0.55
          ) {
            nextSpans.push(sp);
            continue;
          }
          const m0x = (sp.l0[0] + sp.r0[0]) * 0.5;
          const m0z = (sp.l0[2] + sp.r0[2]) * 0.5;
          const m1x = (sp.l1[0] + sp.r1[0]) * 0.5;
          const m1z = (sp.l1[2] + sp.r1[2]) * 0.5;
          const [ax, az] = toConnLocal(conn, m0x, m0z);
          const [bx, bz] = toConnLocal(conn, m1x, m1z);

          let tIn = 0;
          let tOut = 1;
          let faceIn: BoxFace = 'xMin';
          let faceOut: BoxFace = 'xMax';
          let hit = true;

          const clipAxis = (
            a: number,
            b: number,
            lo: number,
            hi: number,
            loFace: BoxFace,
            hiFace: BoxFace
          ): boolean => {
            const d = b - a;
            if (Math.abs(d) < 1e-8) {
              return a >= lo && a <= hi;
            }
            const tLo = (lo - a) / d;
            const tHi = (hi - a) / d;
            const tNear = d > 0 ? tLo : tHi;
            const tFar = d > 0 ? tHi : tLo;
            const nearFace = d > 0 ? loFace : hiFace;
            const farFace = d > 0 ? hiFace : loFace;
            if (tNear > tIn) {
              tIn = tNear;
              faceIn = nearFace;
            }
            if (tFar < tOut) {
              tOut = tFar;
              faceOut = farFace;
            }
            return tIn <= tOut;
          };

          hit =
            clipAxis(ax, bx, conn.xMin, conn.xMax, 'xMin', 'xMax') &&
            clipAxis(az, bz, conn.zMin, conn.zMax, 'zMin', 'zMax');

          if (!hit || tOut <= 1e-4 || tIn >= 1 - 1e-4) {
            nextSpans.push(sp);
            continue;
          }

          if (tIn <= 0.004 && tOut >= 0.996) {
            // Entire sub-span is inside this connector footprint -> cut away completely!
            continue;
          }

          // Snap left/right edge lines individually onto the exact connector face plane
          // so both straight AND angled joins meet flush with zero wedge gaps or overlap!
          const snapEdgeToFace = (
            p0: Vec3Tuple,
            p1: Vec3Tuple,
            face: BoxFace,
            fallbackT: number
          ): Vec3Tuple => {
            const [e0x, e0z] = toConnLocal(conn, p0[0], p0[2]);
            const [e1x, e1z] = toConnLocal(conn, p1[0], p1[2]);
            let lx: number;
            let lz: number;
            if (face === 'xMin' || face === 'xMax') {
              const targetX = face === 'xMin' ? conn.xMin : conn.xMax;
              const dx = e1x - e0x;
              const rawT = Math.abs(dx) > 1e-4 ? (targetX - e0x) / dx : fallbackT;
              const clampedT = Math.max(
                fallbackT - 0.9,
                Math.min(fallbackT + 0.9, rawT)
              );
              lx = targetX;
              lz = Math.max(
                conn.zMin - 0.02,
                Math.min(conn.zMax + 0.02, e0z + (e1z - e0z) * clampedT)
              );
            } else {
              const targetZ = face === 'zMin' ? conn.zMin : conn.zMax;
              const dz = e1z - e0z;
              const rawT = Math.abs(dz) > 1e-4 ? (targetZ - e0z) / dz : fallbackT;
              const clampedT = Math.max(
                fallbackT - 0.9,
                Math.min(fallbackT + 0.9, rawT)
              );
              lz = targetZ;
              lx = Math.max(
                conn.xMin - 0.02,
                Math.min(conn.xMax + 0.02, e0x + (e1x - e0x) * clampedT)
              );
            }
            return fromConnLocal(conn, lx, lz, cy);
          };

          if (tIn > 0.004) {
            nextSpans.push({
              l0: sp.l0,
              r0: sp.r0,
              y0: sp.y0,
              l1: snapEdgeToFace(sp.l0, sp.l1, faceIn, tIn),
              r1: snapEdgeToFace(sp.r0, sp.r1, faceIn, tIn),
              y1: cy,
              cutStart: sp.cutStart,
              cutEnd: true,
            });
          }
          if (tOut < 0.996) {
            nextSpans.push({
              l0: snapEdgeToFace(sp.l0, sp.l1, faceOut, tOut),
              r0: snapEdgeToFace(sp.r0, sp.r1, faceOut, tOut),
              y0: cy,
              l1: sp.l1,
              r1: sp.r1,
              y1: sp.y1,
              cutStart: true,
              cutEnd: sp.cutEnd,
            });
          }
        }
        current = nextSpans;
        if (current.length === 0) break;
      }

      return current;
    };

    for (let i = 0; i < effQuadCount; i++) {
      const j = (i + 1) % effN;
      const f = activeFrames[i];
      const rawL0 = wLeft[i];
      const rawR0 = wRight[i];
      const rawL1 = wLeft[j];
      const rawR1 = wRight[j];
      const rawSegRun = detHypot(
        activeFrames[j].pos[0] - f.pos[0],
        activeFrames[j].pos[2] - f.pos[2]
      );
      if (rawSegRun < 1e-4) continue;

      const skipConns = new Set<string>();
      if (miterStartConnId && i <= 2) skipConns.add(miterStartConnId);
      if (miterEndConnId && i >= effQuadCount - 3) skipConns.add(miterEndConnId);

      const subSpans = clipSegmentAgainstConnectors(
        rawL0,
        rawR0,
        wCenterY[i],
        rawL1,
        rawR1,
        wCenterY[j],
        skipConns.size > 0 ? skipConns : undefined
      );
      if (subSpans.length === 0) {
        distSincePost = 999;
        distSinceSupport = 999;
        continue;
      }

      for (const sp of subSpans) {
        const l0 = sp.l0;
        const r0 = sp.r0;
        const l1 = sp.l1;
        const r1 = sp.r1;
        const c0X = (l0[0] + r0[0]) * 0.5;
        const c0Z = (l0[2] + r0[2]) * 0.5;
        const c1X = (l1[0] + r1[0]) * 0.5;
        const c1Z = (l1[2] + r1[2]) * 0.5;
        const segRun = detHypot(c1X - c0X, c1Z - c0Z);
        if (segRun < 0.015) continue;

        // Also verify interior samples across the full width between sub-span ends:
        // if ground does not extend across the full width BETWEEN segments (or if grade is
        // steep enough for real stairs!), build a solid elevated platform / stairs!
        const segRise = Math.abs(sp.y1 - sp.y0);
        const segGrade = segRise / Math.max(1e-4, segRun);
        let segGround =
          isGround[i] &&
          isGround[j] &&
          !(useStairs && segGrade > 0.2 && segRise > 0.065);
        if (segGround && sampleGroundY) {
          for (const t of [0.25, 0.5, 0.75]) {
            const midX = c0X + (c1X - c0X) * t;
            const midZ = c0Z + (c1Z - c0Z) * t;
            const midY = sp.y0 + (sp.y1 - sp.y0) * t;
            const mLx = l0[0] + (l1[0] - l0[0]) * t;
            const mLz = l0[2] + (l1[2] - l0[2]) * t;
            const mRx = r0[0] + (r1[0] - r0[0]) * t;
            const mRz = r0[2] + (r1[2] - r0[2]) * t;
            const mC = sampleGroundY(midX, midZ, midY + 0.35);
            const mL = sampleGroundY(mLx, mLz, midY + 0.35);
            const mR = sampleGroundY(mRx, mRz, midY + 0.35);
            if (
              !isMatchingGround(mC, midY) ||
              !isMatchingGround(mL, midY) ||
              !isMatchingGround(mR, midY) ||
              Math.abs(mL - mC) > 0.28 ||
              Math.abs(mR - mC) > 0.28
            ) {
              segGround = false;
              break;
            }
          }
        }

        if (segGround) {
          // Ground-level path & landing: flush draped path ribbon + subtle chamfered edges
          pushQuad(surfaceTriangles, l0, r0, r1, l1, deckMat, true);
          // Thin beveled skirts down into terrain so sloped hillsides never show air gaps
          const l0b: Vec3Tuple = [l0[0], l0[1] - 0.05, l0[2]];
          const l1b: Vec3Tuple = [l1[0], l1[1] - 0.05, l1[2]];
          const r0b: Vec3Tuple = [r0[0], r0[1] - 0.05, r0[2]];
          const r1b: Vec3Tuple = [r1[0], r1[1] - 0.05, r1[2]];
          pushQuad(surfaceTriangles, l1, l1b, l0b, l0, railMat, false);
          pushQuad(surfaceTriangles, r0, r0b, r1b, r1, railMat, false);

          // Decorative low ground border (easy to step across!) when selected
          if (groundBorder !== 'none') {
            const borderStartIdx = surfaceTriangles.length;
            const isRock = groundBorder === 'rock_wall';
            const borderMat: SurfaceMaterialId = isRock ? 'stone' : railMat;
            const borderHalfW = isRock ? 0.085 : 0.042;
            const borderHalfH = isRock
              ? 0.08 + 0.018 * detSin(i * 2.1 + 0.3)
              : 0.05;
            if (f.leftBumper) {
              pushBeam3D(
                surfaceTriangles,
                [l0[0], l0[1] + borderHalfH * 0.85, l0[2]],
                [l1[0], l1[1] + borderHalfH * 0.85, l1[2]],
                borderHalfW,
                borderHalfH,
                borderMat
              );
            }
            if (f.rightBumper) {
              pushBeam3D(
                surfaceTriangles,
                [r0[0], r0[1] + borderHalfH * 0.85, r0[2]],
                [r1[0], r1[1] + borderHalfH * 0.85, r1[2]],
                borderHalfW,
                borderHalfH,
                borderMat
              );
            }
            for (let k = borderStartIdx; k < surfaceTriangles.length; k++) {
              surfaceTriangles[k].nonWalkable = true;
            }
          }
          distSincePost = 999;
          distSinceSupport = 999;
          continue;
        }

        // Elevated span: automatic stair treads on steep grades OR solid bridge deck slab!
        const dy = sp.y1 - sp.y0;
        const grade = Math.abs(dy) / Math.max(0.05, segRun);
        const makeStairs = useStairs && grade > 0.16 && Math.abs(dy) > 0.035;

        if (makeStairs) {
          const nSteps = Math.max(1, Math.min(8, Math.round(Math.abs(dy) / 0.17)));
          for (let s = 0; s < nSteps; s++) {
            const t0 = s / nSteps;
            const t1 = (s + 1) / nSteps;
            const lerpP = (a: Vec3Tuple, b: Vec3Tuple, t: number, y: number): Vec3Tuple => [
              a[0] + (b[0] - a[0]) * t,
              y,
              a[2] + (b[2] - a[2]) * t,
            ];
            const yLow = sp.y0 + dy * (dy > 0 ? t0 : t1);
            const yTread = sp.y0 + dy * (dy > 0 ? t1 : t0);
            const ySoffit = Math.min(yLow, yTread) - deckThick;
            const aL = lerpP(l0, l1, t0, yTread);
            const aR = lerpP(r0, r1, t0, yTread);
            const bL = lerpP(l0, l1, t1, yTread);
            const bR = lerpP(r0, r1, t1, yTread);
            const aLb = lerpP(l0, l1, t0, ySoffit);
            const aRb = lerpP(r0, r1, t0, ySoffit);
            const bLb = lerpP(l0, l1, t1, ySoffit);
            const bRb = lerpP(r0, r1, t1, ySoffit);

            // Dead-level walkable stair tread (+Y)
            pushQuad(surfaceTriangles, aL, aR, bR, bL, deckMat, false);

            // Crisp vertical front & back risers extending all the way down to ySoffit
            pushQuad(surfaceTriangles, aL, aLb, aRb, aR, railMat, false);
            pushQuad(surfaceTriangles, bR, bRb, bLb, bL, railMat, false);

            // Solid side cheek fascia & underside soffit under each step
            pushQuad(surfaceTriangles, bL, bLb, aLb, aL, railMat, false);
            pushQuad(surfaceTriangles, aR, aRb, bRb, bR, railMat, false);
            pushQuad(surfaceTriangles, aLb, bLb, bRb, aRb, railMat, false);
          }
        } else {
          // Solid elevated bridge/boardwalk deck slab (omit end cap where flush-joined to a connector!)
          const capStart =
            !closed && i === 0 && !sp.cutStart && !miterStartConnId;
          const capEnd =
            !closed && i === effQuadCount - 1 && !sp.cutEnd && !miterEndConnId;
          emitSolidPlatformSlab(l0, r0, r1, l1, capStart, capEnd);
        }

        // Pedestrian waist-high side railings (top handrail + mid-bar + baluster posts),
        // leaving docked cliff-landing doorways AND flush cliff-trimmed edges open!
        if (useRailings) {
          const railStartIdx = surfaceTriangles.length;
          const leftOnCliff =
            (trimmedLeft[i] && trimmedLeft[j]) ||
            (!makeStairs &&
              isMatchingGround(edgeGroundL[i], sp.y0) &&
              isMatchingGround(edgeGroundL[j], sp.y1));
          const rightOnCliff =
            (trimmedRight[i] && trimmedRight[j]) ||
            (!makeStairs &&
              isMatchingGround(edgeGroundR[i], sp.y0) &&
              isMatchingGround(edgeGroundR[j], sp.y1));
          const allowLeftRail =
            f.leftBumper && !skipStartLeftRail.has(i) && !leftOnCliff;
          const allowRightRail =
            f.rightBumper && !skipStartRightRail.has(i) && !rightOnCliff;
          if (allowLeftRail) {
            pushBeam3D(
              surfaceTriangles,
              [l0[0], l0[1] + railTopH, l0[2]],
              [l1[0], l1[1] + railTopH, l1[2]],
              0.036,
              0.032,
              railMat
            );
            pushBeam3D(
              surfaceTriangles,
              [l0[0], l0[1] + railMidH, l0[2]],
              [l1[0], l1[1] + railMidH, l1[2]],
              0.024,
              0.022,
              railMat
            );
          }
          if (allowRightRail) {
            pushBeam3D(
              surfaceTriangles,
              [r0[0], r0[1] + railTopH, r0[2]],
              [r1[0], r1[1] + railTopH, r1[2]],
              0.036,
              0.032,
              railMat
            );
            pushBeam3D(
              surfaceTriangles,
              [r0[0], r0[1] + railMidH, r0[2]],
              [r1[0], r1[1] + railMidH, r1[2]],
              0.024,
              0.022,
              railMat
            );
          }

          const isMiterStartSeg = i === 0 && Boolean(miterStartConnId);
          const isMiterEndSeg =
            i === effQuadCount - 1 && Boolean(miterEndConnId);
          const isSpanEnd =
            (!closed && i === effQuadCount - 1 && !isMiterEndSeg) ||
            (j < effN && isGround[j]) ||
            sp.cutEnd;
          if (
            (distSincePost >= 1.25 && !sp.cutStart && !isMiterStartSeg) ||
            isSpanEnd
          ) {
            const postL = isSpanEnd ? l1 : l0;
            const postR = isSpanEnd ? r1 : r0;
            if (allowLeftRail) {
              pushVerticalPost(
                surfaceTriangles,
                postL[0],
                postL[1] - deckThick * 0.5,
                postL[1] + railTopH + 0.04,
                postL[2],
                0.036,
                railMat
              );
            }
            if (allowRightRail) {
              pushVerticalPost(
                surfaceTriangles,
                postR[0],
                postR[1] - deckThick * 0.5,
                postR[1] + railTopH + 0.04,
                postR[2],
                0.036,
                railMat
              );
            }
            distSincePost = 0;
          }
          for (let k = railStartIdx; k < surfaceTriangles.length; k++) {
            surfaceTriangles[k].nonWalkable = true;
          }
        }

        // Sturdy paired support pillars down to the ground (or sea bed over water),
        // omitting piers that would bury into a cliff rock face or collide with a connector edge
        if (
          useSupports &&
          !sp.cutStart &&
          !(i === 0 && Boolean(miterStartConnId)) &&
          distSinceSupport >= 2.45
        ) {
          const inset = 0.14;
          const pLx = l0[0] + (r0[0] - l0[0]) * inset;
          const pLz = l0[2] + (r0[2] - l0[2]) * inset;
          const pRx = r0[0] + (l0[0] - r0[0]) * inset;
          const pRz = r0[2] + (l0[2] - r0[2]) * inset;
          const topY = sp.y0 - deckThick + 0.02;
          const gL = sampleGroundY
            ? sampleGroundY(pLx, pLz, topY - 0.05)
            : null;
          const gR = sampleGroundY
            ? sampleGroundY(pRx, pRz, topY - 0.05)
            : null;
          const botL = (gL ?? fallbackFloorY) - 0.25;
          const botR = (gR ?? fallbackFloorY) - 0.25;
          const needL = !trimmedLeft[i] && topY - botL > 0.35;
          const needR = !trimmedRight[i] && topY - botR > 0.35;
          if (needL || needR) {
            if (needL) {
              pushVerticalPost(
                surfaceTriangles,
                pLx,
                botL,
                topY,
                pLz,
                0.068,
                railMat
              );
            }
            if (needR) {
              pushVerticalPost(
                surfaceTriangles,
                pRx,
                botR,
                topY,
                pRz,
                0.068,
                railMat
              );
            }
            // Cross-beam tie right under the deck connecting piers (or anchoring back to cliff)
            pushBeam3D(
              surfaceTriangles,
              [pLx, topY - 0.08, pLz],
              [pRx, topY - 0.08, pRz],
              0.055,
              0.055,
              railMat
            );
            distSinceSupport = 0;
          }
        }

        distSincePost += segRun;
        distSinceSupport += segRun;
      }
    }

    // Emit automatic contour-fitted cliff-docking landing platforms extending from
    // open walkway endpoints flush onto the curved/angled cliff edge they snap to!
    const emitContourDockedDeck = (
      nearStart: Vec3Tuple,
      nearEnd: Vec3Tuple,
      dirX: number,
      dirZ: number,
      fallbackReach: number,
      fallbackY: number,
      strips = 4
    ): { farFirst: Vec3Tuple; farLast: Vec3Tuple } => {
      const nearPts: Vec3Tuple[] = [];
      const rawReaches: Array<number | null> = [];
      const rawYs: number[] = [];
      const maxSearch = fallbackReach + 1.35;

      for (let s = 0; s <= strips; s++) {
        const u = s / strips;
        const nx = nearStart[0] + (nearEnd[0] - nearStart[0]) * u;
        const ny = nearStart[1] + (nearEnd[1] - nearStart[1]) * u;
        const nz = nearStart[2] + (nearEnd[2] - nearStart[2]) * u;
        nearPts.push([nx, ny, nz]);

        if (!sampleGroundY) {
          rawReaches.push(fallbackReach);
          rawYs.push(fallbackY);
          continue;
        }
        // Check if this corner already sits on matching cliff ground (0 reach needed, tiny tuck)
        const g0 = sampleGroundY(nx, nz, ny + 0.45);
        if (g0 !== null && Math.abs(g0 - ny) <= 0.48) {
          rawReaches.push(0.04);
          rawYs.push(g0 + 0.014);
          continue;
        }
        // Ray-march + binary search exact cliff contour distance along (dirX, dirZ)
        let hitD = -1;
        let hitG = fallbackY - 0.014;
        const step = 0.12;
        for (let d = step; d <= maxSearch; d += step) {
          const g = sampleGroundY(nx + dirX * d, nz + dirZ * d, ny + 0.45);
          if (g !== null && Math.abs(g - ny) <= 0.48) {
            hitD = d;
            hitG = g;
            break;
          }
        }
        if (hitD > 0) {
          let lo = Math.max(0, hitD - step);
          let hi = hitD;
          for (let iter = 0; iter < 6; iter++) {
            const mid = (lo + hi) * 0.5;
            const g = sampleGroundY(
              nx + dirX * mid,
              nz + dirZ * mid,
              ny + 0.45
            );
            if (g !== null && Math.abs(g - ny) <= 0.48) {
              hi = mid;
              hitG = g;
            } else {
              lo = mid;
            }
          }
          // Subtle 4 cm tuck onto the cliff edge for a flush butt-joint with zero overhang
          rawReaches.push(hi + 0.04);
          rawYs.push(hitG + 0.014);
        } else {
          rawReaches.push(null);
          rawYs.push(fallbackY);
        }
      }

      // Fill any missed outer corner from its nearest valid neighbor (or fallbackReach)
      const reaches: number[] = rawReaches.map((r, idx) => {
        if (r !== null) return r;
        let best = fallbackReach + 0.05;
        let bestDist = Infinity;
        for (let k = 0; k < rawReaches.length; k++) {
          if (rawReaches[k] !== null && Math.abs(k - idx) < bestDist) {
            bestDist = Math.abs(k - idx);
            best = rawReaches[k]!;
          }
        }
        return best;
      });

      const farPts: Vec3Tuple[] = nearPts.map((np, s) => [
        np[0] + dirX * reaches[s],
        rawYs[s],
        np[2] + dirZ * reaches[s],
      ]);

      // Determine winding once so every strip top faces strictly +Y
      const dx1 = nearEnd[0] - nearStart[0];
      const dz1 = nearEnd[2] - nearStart[2];
      const crossY = dz1 * dirX - dx1 * dirZ;
      const flip = crossY < 0;

      for (let s = 0; s < strips; s++) {
        const aL = nearPts[s];
        const aR = nearPts[s + 1];
        const bR = farPts[s + 1];
        const bL = farPts[s];
        const aLb: Vec3Tuple = [aL[0], aL[1] - deckThick, aL[2]];
        const aRb: Vec3Tuple = [aR[0], aR[1] - deckThick, aR[2]];
        const bRb: Vec3Tuple = [bR[0], bR[1] - deckThick, bR[2]];
        const bLb: Vec3Tuple = [bL[0], bL[1] - deckThick, bL[2]];

        if (!flip) {
          pushQuad(surfaceTriangles, aL, aR, bR, bL, deckMat, true);
          pushQuad(surfaceTriangles, aLb, bLb, bRb, aRb, railMat, false);
          pushQuad(surfaceTriangles, bR, bRb, bLb, bL, railMat, false);
          if (s === 0) {
            pushQuad(surfaceTriangles, bL, bLb, aLb, aL, railMat, false);
          }
          if (s === strips - 1) {
            pushQuad(surfaceTriangles, aR, aRb, bRb, bR, railMat, false);
          }
        } else {
          pushQuad(surfaceTriangles, aR, aL, bL, bR, deckMat, true);
          pushQuad(surfaceTriangles, aRb, bRb, bLb, aLb, railMat, false);
          pushQuad(surfaceTriangles, bL, bLb, bRb, bR, railMat, false);
          if (s === 0) {
            pushQuad(surfaceTriangles, aL, aLb, bLb, bL, railMat, false);
          }
          if (s === strips - 1) {
            pushQuad(surfaceTriangles, bR, bRb, aRb, aR, railMat, false);
          }
        }
      }

      return { farFirst: farPts[0], farLast: farPts[strips] };
    };

    for (const dock of endpointDocks) {
      const f = activeFrames[dock.endIdx];
      const targetY = dock.hitY + 0.014;
      const eL = wLeft[dock.endIdx];
      const eR = wRight[dock.endIdx];
      const fwdX = f.right[2];
      const fwdZ = -f.right[0];

      if (dock.mode === 'longitudinal') {
        const dirSign = dock.endIdx === 0 ? -1 : 1;
        const dx = fwdX * dirSign;
        const dz = fwdZ * dirSign;
        const { farFirst: farL, farLast: farR } = emitContourDockedDeck(
          eL,
          eR,
          dx,
          dz,
          dock.hitDist,
          targetY
        );
        if (useRailings) {
          const railStartIdx = surfaceTriangles.length;
          if (f.leftBumper && !trimmedLeft[dock.endIdx]) {
            pushBeam3D(
              surfaceTriangles,
              [eL[0], eL[1] + railTopH, eL[2]],
              [farL[0], farL[1] + railTopH, farL[2]],
              0.036,
              0.032,
              railMat
            );
            pushBeam3D(
              surfaceTriangles,
              [eL[0], eL[1] + railMidH, eL[2]],
              [farL[0], farL[1] + railMidH, farL[2]],
              0.024,
              0.022,
              railMat
            );
          }
          if (f.rightBumper && !trimmedRight[dock.endIdx]) {
            pushBeam3D(
              surfaceTriangles,
              [eR[0], eR[1] + railTopH, eR[2]],
              [farR[0], farR[1] + railTopH, farR[2]],
              0.036,
              0.032,
              railMat
            );
            pushBeam3D(
              surfaceTriangles,
              [eR[0], eR[1] + railMidH, eR[2]],
              [farR[0], farR[1] + railMidH, farR[2]],
              0.024,
              0.022,
              railMat
            );
          }
          for (let k = railStartIdx; k < surfaceTriangles.length; k++) {
            surfaceTriangles[k].nonWalkable = true;
          }
        }
      } else {
        // Lateral cliff-docking platform extending from the walkway side flush onto the cliff edge
        const isLeft = dock.mode === 'lateral_left';
        const sx = f.right[0] * (isLeft ? -1 : 1);
        const sz = f.right[2] * (isLeft ? -1 : 1);
        const sideEdge = isLeft ? eL : eR;
        const alongSign = dock.endIdx === 0 ? 1 : -1;
        const padSpan = 1.05;

        const nearA: Vec3Tuple = [sideEdge[0], sideEdge[1], sideEdge[2]];
        const nearB: Vec3Tuple = [
          sideEdge[0] + fwdX * alongSign * padSpan,
          sideEdge[1],
          sideEdge[2] + fwdZ * alongSign * padSpan,
        ];
        emitContourDockedDeck(nearA, nearB, sx, sz, dock.hitDist, targetY);
      }
    }

    // Pedestrian walkways are off-course structures: balls coming to rest on any
    // walkway (even if styled with sand/fairway) reset OOB just like off-green terrain.
    for (const tri of surfaceTriangles) {
      tri.offCourse = true;
    }

    if (track.walkable === false) {
      for (const tri of surfaceTriangles) {
        tri.nonWalkable = true;
        tri.walkableBase = false;
      }
      for (const tri of skirtTriangles) {
        tri.nonWalkable = true;
        tri.walkableBase = false;
      }
      for (const tri of cliffEdgeTriangles) {
        tri.nonWalkable = true;
        tri.walkableBase = false;
      }
    }

    return { surfaceTriangles, skirtTriangles, curbSegments, cliffEdgeTriangles };
  }

  // Unified 3D cylindrical pipe / half-pipe builder (`isPipeSplineProfile`):
  // - Half-pipe and full pipe share ONE unified arc-swept geometry differentiated solely
  //   by per-point `fillAngleDeg` (30°..360°), allowing seamless transitions along a spline!
  // - `bankDeg` rotates the center angle of the filled arc (so a banked 180° pipe is more
  //   open on one side and wraps higher on the banked outer side to catch fast balls).
  // - Mouth modes (`startMouth`, `endMouth`): `'shaped'` (flared guiding funnel + flush
  //   conformance to connected edges), `'ledge'`, `'open'`, and `'closed'` (solid 3D cap).
  if (isPipeSplineProfile(profile)) {
    const startMouth = resolveSplineMouth(track, 'start');
    const endMouth = resolveSplineMouth(track, 'end');
    const cols = 12;
    const wallThick = 0.068;
    const fullCircleRad = (359.5 * Math.PI) / 180;
    const useEntryHole = !closed && Boolean(track.entryHole) && frames.length >= 2;

    // Compute cumulative physical arc length along spline frames so mouth flares & wall
    // conformance spans are measured in real meters independent of `samplesPerSegment`.
    const frameArcS: number[] = new Array(frames.length).fill(0);
    for (let fi = 1; fi < frames.length; fi++) {
      const a = frames[fi - 1].pos;
      const b = frames[fi].pos;
      frameArcS[fi] =
        frameArcS[fi - 1] + detHypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    }
    const totalSplineLen = frameArcS[frames.length - 1] || 1;
    const flareLen = Math.min(0.85, totalSplineLen * 0.32);

    const innerRings: Vec3Tuple[][] = [];
    const outerRings: Vec3Tuple[][] = [];
    const ringThetas: number[][] = [];
    const ringSurfaces: SurfaceMaterialId[] = [];
    const ringFillRad: number[] = [];
    const ringBankRad: number[] = [];
    const ringRadius: number[] = [];
    const ringCenters: Vec3Tuple[] = [];
    const ringArcS: number[] = [];
    const ringIsElbow: boolean[] = [];

    const pushElbowRing = (
      cx: number,
      cy: number,
      cz: number,
      uRight: Vec3Tuple,
      uBottom: Vec3Tuple,
      rIn: number,
      rOut: number,
      bankRad: number,
      arcS: number,
      surface: SurfaceMaterialId
    ): void => {
      const inner: Vec3Tuple[] = [];
      const outer: Vec3Tuple[] = [];
      const thetas: number[] = [];
      const startTheta = bankRad - Math.PI;
      for (let c = 0; c <= cols; c++) {
        const theta = startTheta + (c / cols) * Math.PI * 2;
        thetas.push(theta);
        const sinT = detSin(theta);
        const cosT = detCos(theta);
        inner.push([
          cx + uRight[0] * (rIn * sinT) + uBottom[0] * (rIn * cosT),
          cy + uRight[1] * (rIn * sinT) + uBottom[1] * (rIn * cosT),
          cz + uRight[2] * (rIn * sinT) + uBottom[2] * (rIn * cosT),
        ]);
        outer.push([
          cx + uRight[0] * (rOut * sinT) + uBottom[0] * (rOut * cosT),
          cy + uRight[1] * (rOut * sinT) + uBottom[1] * (rOut * cosT),
          cz + uRight[2] * (rOut * sinT) + uBottom[2] * (rOut * cosT),
        ]);
      }
      // Close exact 360° seam cleanly
      inner[cols] = [...inner[0]];
      outer[cols] = [...outer[0]];
      innerRings.push(inner);
      outerRings.push(outer);
      ringThetas.push(thetas);
      ringSurfaces.push(surface);
      ringFillRad.push(Math.PI * 2);
      ringBankRad.push(bankRad);
      ringRadius.push(rIn);
      ringCenters.push([cx, cy, cz]);
      ringArcS.push(arcS);
      ringIsElbow.push(true);
    };

    const pushStandardPipeRing = (
      px: number,
      py: number,
      pz: number,
      right: Vec3Tuple,
      rIn: number,
      fillRad: number,
      bankRad: number,
      mouthWeight: number,
      arcS: number,
      surface: SurfaceMaterialId
    ): void => {
      const inner: Vec3Tuple[] = [];
      const outer: Vec3Tuple[] = [];
      const thetas: number[] = [];
      const halfArc = fillRad * 0.5;
      const isFull = fillRad >= fullCircleRad;
      for (let c = 0; c <= cols; c++) {
        const theta = bankRad - halfArc + (c / cols) * fillRad;
        thetas.push(theta);
        const pt = evalPipeCrossSectionPoint(theta, rIn, wallThick, mouthWeight);
        inner.push([
          px + right[0] * pt.xIn,
          py + pt.yIn,
          pz + right[2] * pt.xIn,
        ]);
        outer.push([
          px + right[0] * pt.xOut,
          py + pt.yOut,
          pz + right[2] * pt.xOut,
        ]);
      }
      if (isFull) {
        inner[cols] = [...inner[0]];
        outer[cols] = [...outer[0]];
      }
      innerRings.push(inner);
      outerRings.push(outer);
      ringThetas.push(thetas);
      ringSurfaces.push(surface);
      ringFillRad.push(fillRad);
      ringBankRad.push(bankRad);
      ringRadius.push(rIn);
      ringCenters.push([px, py + rIn, pz]);
      ringArcS.push(arcS);
      ringIsElbow.push(false);
    };

    const computeMouthWeight = (
      distFromStart: number,
      distFromEnd: number
    ): number => {
      if (closed || flareLen <= 1e-4) return 0;
      let w = 0;
      if (!useEntryHole && startMouth === 'shaped' && distFromStart < flareLen) {
        const u = distFromStart / flareLen;
        const s = (1 - u) * (1 - u) * (1 + 2 * u);
        if (s > w) w = s;
      }
      if (endMouth === 'shaped' && distFromEnd < flareLen) {
        const u = distFromEnd / flareLen;
        const s = (1 - u) * (1 - u) * (1 + 2 * u);
        if (s > w) w = s;
      }
      return w;
    };

    if (useEntryHole) {
      // Cup-like circular floor hole at `points[0]` curving via a smooth 90° vertical-to-horizontal
      // elbow straight into the pipe (which can then hold 360° or open smoothly to any fillAngleDeg!)
      const p0 = frames[0].pos;
      const holeR = Math.max(0.055, Math.min(0.16, track.entryHoleRadius ?? 0.075));
      const basePipeR = Math.max(
        holeR + 0.015,
        Math.min(0.24, frames[0].width * 0.5)
      );
      const hRight: Vec3Tuple = [frames[0].right[0], 0, frames[0].right[2]];
      const hFwdX = hRight[2];
      const hFwdZ = -hRight[0];
      const initBank = frames[0].bankRad;

      const straightDrop = 0.045;
      const bendR = 0.24;
      const elbowSteps = 8;

      pushElbowRing(
        p0[0],
        p0[1] + 0.001,
        p0[2],
        hRight,
        [-hFwdX, 0, -hFwdZ],
        holeR,
        holeR + wallThick * 0.55,
        initBank,
        0,
        bumperMat
      );

      const arcCx = p0[0] + hFwdX * bendR;
      const arcCy = p0[1] - straightDrop;
      const arcCz = p0[2] + hFwdZ * bendR;
      for (let s = 0; s <= elbowSteps; s++) {
        const u = s / elbowSteps;
        const phi = u * (Math.PI * 0.5);
        const sinP = detSin(phi);
        const cosP = detCos(phi);
        const cx = arcCx - hFwdX * (bendR * cosP);
        const cy = arcCy - bendR * sinP;
        const cz = arcCz - hFwdZ * (bendR * cosP);
        const rIn = holeR + (basePipeR - holeR) * (u * u * (3 - 2 * u));
        const rOut = rIn + wallThick * (0.55 + 0.45 * u);
        pushElbowRing(
          cx,
          cy,
          cz,
          hRight,
          [-hFwdX * cosP, -sinP, -hFwdZ * cosP],
          rIn,
          rOut,
          initBank,
          straightDrop + bendR * phi,
          bumperMat
        );
      }

      const elbowEndX = arcCx;
      const elbowEndY = arcCy - bendR;
      const elbowEndZ = arcCz;

      let startIdx = 1;
      while (startIdx < frames.length - 1) {
        const df = detHypot(
          frames[startIdx].pos[0] - p0[0],
          frames[startIdx].pos[2] - p0[2]
        );
        if (df >= bendR + 0.16) break;
        startIdx++;
      }

      const remainSpan = Math.max(1, frames.length - 1 - startIdx);
      const startFrameR = Math.max(
        holeR + 0.015,
        Math.min(0.28, frames[startIdx].width * 0.5)
      );
      const yShiftAtStart = elbowEndY - (frames[startIdx].pos[1] + startFrameR);
      for (let fi = startIdx; fi < frames.length; fi++) {
        const f = frames[fi];
        const rIn = Math.max(holeR + 0.015, Math.min(0.28, f.width * 0.5));
        const uRem = (fi - startIdx) / remainSpan;
        const shiftWeight = 1 - uRem * uRem * (3 - 2 * uRem);
        const py = f.pos[1] + yShiftAtStart * shiftWeight;
        const k = fi - startIdx;
        const px =
          k === 0 && detHypot(f.pos[0] - elbowEndX, f.pos[2] - elbowEndZ) < 0.08
            ? elbowEndX + hFwdX * 0.12
            : f.pos[0];
        const pz =
          k === 0 && detHypot(f.pos[0] - elbowEndX, f.pos[2] - elbowEndZ) < 0.08
            ? elbowEndZ + hFwdZ * 0.12
            : f.pos[2];
        const distFromEnd = totalSplineLen - frameArcS[fi];
        const mouthW = computeMouthWeight(Infinity, distFromEnd);
        pushStandardPipeRing(
          px,
          py,
          pz,
          f.right,
          rIn,
          f.fillAngleRad,
          f.bankRad,
          mouthW,
          frameArcS[fi],
          f.surface
        );
      }
    } else {
      for (let fi = 0; fi < frames.length; fi++) {
        const f = frames[fi];
        const rIn = Math.max(0.18, f.width * 0.5);
        const distFromStart = frameArcS[fi];
        const distFromEnd = totalSplineLen - frameArcS[fi];
        const mouthW = computeMouthWeight(distFromStart, distFromEnd);
        pushStandardPipeRing(
          f.pos[0],
          f.pos[1],
          f.pos[2],
          f.right,
          rIn,
          f.fillAngleRad,
          f.bankRad,
          mouthW,
          frameArcS[fi],
          f.surface
        );
      }
    }

    // Conform `'shaped'` mouths flush onto connected parent edges (both trimming acute
    // overhang AND extending obtuse sides cleanly onto the mating wall plane/curve while
    // preserving the full 3D pipe cross-section height!).
    const conformPipeMouthToJoin = (
      end: 'start' | 'end',
      join: PipeMouthJoinSpec
    ): { ringIdx: number; targetYs: number[] } | null => {
      if (closed || innerRings.length < 2) return null;
      const isStart = end === 'start';
      if (isStart && useEntryHole) return null;
      const ringIdx = isStart ? 0 : innerRings.length - 1;
      const frameEnd = isStart ? frames[0] : frames[frames.length - 1];
      // `inward` points from the mouth INTO the pipe body (same side as parent wallNormal)
      const fwdX = frameEnd.right[2];
      const fwdZ = -frameEnd.right[0];
      const inX = isStart ? fwdX : -fwdX;
      const inZ = isStart ? fwdZ : -fwdZ;
      const denom = inX * join.wallNormal[0] + inZ * join.wallNormal[1];
      if (denom < 0.18) return null;

      const mouthW = Math.max(0.4, frameEnd.width);
      const maxExtend = Math.min(2.2, mouthW * 1.65);
      const maxTrim = Math.min(totalSplineLen * 0.42, mouthW * 1.5);
      const baseFloorY = frameEnd.pos[1];

      const solveColumnShift = (p: Vec3Tuple): number => {
        let ds = -join.signedDist(p[0], p[2]) / denom;
        ds = Math.max(-maxExtend, Math.min(maxTrim, ds));
        for (let iter = 0; iter < 3; iter++) {
          const dCur = join.signedDist(p[0] + inX * ds, p[2] + inZ * ds);
          if (Math.abs(dCur) < 1e-4) break;
          ds = Math.max(-maxExtend, Math.min(maxTrim, ds - dCur / denom));
        }
        return ds;
      };

      const dsIn: number[] = new Array(cols + 1);
      const dsOut: number[] = new Array(cols + 1);
      const dyCol: number[] = new Array(cols + 1);
      const targetYs: number[] = new Array(cols + 1);
      let maxPosDs = 0;
      let maxAbsDs = 0;

      for (let c = 0; c <= cols; c++) {
        const pIn = innerRings[ringIdx][c];
        const pOut = outerRings[ringIdx][c];
        const sIn = solveColumnShift(pIn);
        const sOut = solveColumnShift(pOut);
        dsIn[c] = sIn;
        dsOut[c] = sOut;
        if (sIn > maxPosDs) maxPosDs = sIn;
        if (sOut > maxPosDs) maxPosDs = sOut;
        maxAbsDs = Math.max(maxAbsDs, Math.abs(sIn), Math.abs(sOut));
        const wx = pIn[0] + inX * sIn;
        const wz = pIn[2] + inZ * sIn;
        const tY = join.sampleY(wx, wz);
        targetYs[c] = tY;
        dyCol[c] = tY - baseFloorY;
      }

      if (ringFillRad[ringIdx] >= fullCircleRad) {
        dsIn[cols] = dsIn[0];
        dsOut[cols] = dsOut[0];
        dyCol[cols] = dyCol[0];
        targetYs[cols] = targetYs[0];
      }

      // Guarantee fold-free monotonicity along the spline (`morphLen >= 2.2 * maxPosDs`)
      const morphLen = Math.min(
        totalSplineLen * 0.92,
        Math.max(flareLen, 0.9, maxPosDs * 2.25, maxAbsDs * 1.45)
      );
      const refArcS = ringArcS[ringIdx];

      for (let ri = 0; ri < innerRings.length; ri++) {
        if (ringIsElbow[ri]) continue;
        const distFromEnd = Math.abs(ringArcS[ri] - refArcS);
        if (distFromEnd >= morphLen) continue;
        const u = distFromEnd / morphLen;
        const w = (1 - u) * (1 - u) * (1 + 2 * u);
        const inR = innerRings[ri];
        const outR = outerRings[ri];
        for (let c = 0; c <= cols; c++) {
          inR[c] = [
            inR[c][0] + inX * dsIn[c] * w,
            inR[c][1] + dyCol[c] * w,
            inR[c][2] + inZ * dsIn[c] * w,
          ];
          outR[c] = [
            outR[c][0] + inX * dsOut[c] * w,
            outR[c][1] + dyCol[c] * w,
            outR[c][2] + inZ * dsOut[c] * w,
          ];
        }
        ringCenters[ri] = [
          ringCenters[ri][0] + inX * dsIn[Math.floor(cols * 0.5)] * w,
          ringCenters[ri][1] + dyCol[Math.floor(cols * 0.5)] * w,
          ringCenters[ri][2] + inZ * dsIn[Math.floor(cols * 0.5)] * w,
        ];
      }

      return { ringIdx, targetYs };
    };

    const startConformed =
      startMouth === 'shaped' && options?.pipeMouthJoins?.start
        ? conformPipeMouthToJoin('start', options.pipeMouthJoins.start)
        : null;
    const endConformed =
      endMouth === 'shaped' && options?.pipeMouthJoins?.end
        ? conformPipeMouthToJoin('end', options.pipeMouthJoins.end)
        : null;

    const uniformEnclosedTube =
      !useEntryHole && ringFillRad.every((r) => r >= (300 * Math.PI) / 180);

    const pipeQuadCount = closed ? innerRings.length : innerRings.length - 1;
    for (let i = 0; i < pipeQuadCount; i++) {
      const j = (i + 1) % innerRings.length;
      const inA = innerRings[i];
      const inB = innerRings[j];
      const outA = outerRings[i];
      const outB = outerRings[j];
      const surf = ringSurfaces[i];
      const elbow = ringIsElbow[i];
      const segMaxFill = Math.max(ringFillRad[i], ringFillRad[j]);
      const segMinFill = Math.min(ringFillRad[i], ringFillRad[j]);
      const isOpenArcSeg = segMinFill < fullCircleRad;
      // Enclosed barrel segments (>= 300°) keep their exterior shell in `surfaceTriangles`
      // with `bumperMat` so `cutTubePortalsFromSkirts` never punches holes in them;
      // open half-pipe troughs (< 300°) place exterior shells in `skirtTriangles` to blend
      // seamlessly with terrain cliffs and preserve watertight skirt metrics.
      const outerTarget =
        elbow || segMaxFill >= (300 * Math.PI) / 180
          ? surfaceTriangles
          : skirtTriangles;

      for (let c = 0; c < cols; c++) {
        const thetaMid =
          0.25 *
          (ringThetas[i][c] +
            ringThetas[i][c + 1] +
            ringThetas[j][c] +
            ringThetas[j][c + 1]);
        const innerMat: SurfaceMaterialId = elbow
          ? bumperMat
          : uniformEnclosedTube
            ? detCos(thetaMid) > 0.35
              ? surf
              : bumperMat
            : surf;

        const pipeSmoothGroup = `spline:${track.id}`;
        if (((i + c) & 1) === 0) {
          pushTri(surfaceTriangles, inA[c], inA[c + 1], inB[c + 1], innerMat, true, pipeSmoothGroup);
          pushTri(surfaceTriangles, inA[c], inB[c + 1], inB[c], innerMat, true, pipeSmoothGroup);
        } else {
          pushTri(surfaceTriangles, inA[c], inA[c + 1], inB[c], innerMat, true, pipeSmoothGroup);
          pushTri(surfaceTriangles, inA[c + 1], inB[c + 1], inB[c], innerMat, true, pipeSmoothGroup);
        }

        // Outward-facing exterior pipe shell (reversed winding)
        pushQuad(
          outerTarget,
          outA[c],
          outB[c],
          outB[c + 1],
          outA[c + 1],
          bumperMat,
          false
        );
      }

      // Longitudinal side rim lips along the open edges (c = 0 and c = cols) whenever the arc < 360°
      if (isOpenArcSeg) {
        pushQuad(
          surfaceTriangles,
          outA[0],
          inA[0],
          inB[0],
          outB[0],
          bumperMat,
          false
        );
        pushQuad(
          surfaceTriangles,
          inA[cols],
          outA[cols],
          outB[cols],
          inB[cols],
          bumperMat,
          false
        );
      }
    }

    // Mouth collars, solid `'closed'` 3D end caps, and flush cheek abutments for `'shaped'` joins!
    const emitPipeEndFace = (
      end: 'start' | 'end',
      mouth: SplineMouthKind,
      conformed: { ringIdx: number; targetYs: number[] } | null
    ): void => {
      if (closed || innerRings.length < 2) return;
      const isStart = end === 'start';
      const ringIdx = isStart ? 0 : innerRings.length - 1;
      const inR = innerRings[ringIdx];
      const outR = outerRings[ringIdx];
      const thetas = ringThetas[ringIdx];
      const fillRad = ringFillRad[ringIdx];
      const isFull = fillRad >= fullCircleRad;

      if (mouth === 'closed' && !(isStart && useEntryHole)) {
        // Watertight 3D solid end cap spanning the exact filled arc (30°..360°)
        const frameEnd = isStart ? frames[0] : frames[frames.length - 1];
        const fwdX = frameEnd.right[2];
        const fwdZ = -frameEnd.right[0];
        const outSign = isStart ? -1 : 1;
        const capShiftX = fwdX * outSign * wallThick;
        const capShiftZ = fwdZ * outSign * wallThick;

        const capCenterIn: Vec3Tuple =
          fillRad <= Math.PI + 1e-3
            ? [
                0.5 * (inR[0][0] + inR[cols][0]),
                0.5 * (inR[0][1] + inR[cols][1]),
                0.5 * (inR[0][2] + inR[cols][2]),
              ]
            : [...ringCenters[ringIdx]];
        const capCenterOut: Vec3Tuple = [
          capCenterIn[0] + capShiftX,
          capCenterIn[1],
          capCenterIn[2] + capShiftZ,
        ];
        const outBack: Vec3Tuple[] = outR.map((p) => [
          p[0] + capShiftX,
          p[1],
          p[2] + capShiftZ,
        ]);

        // Inner blocking cap face (faces INTO the pipe) + outer exterior face + outward rim thickness
        for (let c = 0; c < cols; c++) {
          if (isStart) {
            pushTri(surfaceTriangles, capCenterIn, inR[c + 1], inR[c], bumperMat, false);
            pushTri(surfaceTriangles, capCenterOut, outBack[c], outBack[c + 1], bumperMat, false);
            pushQuad(surfaceTriangles, outBack[c], outR[c], outR[c + 1], outBack[c + 1], bumperMat, false);
          } else {
            pushTri(surfaceTriangles, capCenterIn, inR[c], inR[c + 1], bumperMat, false);
            pushTri(surfaceTriangles, capCenterOut, outBack[c + 1], outBack[c], bumperMat, false);
            pushQuad(surfaceTriangles, outR[c], outBack[c], outBack[c + 1], outR[c + 1], bumperMat, false);
          }
        }
        if (!isFull) {
          // Close the straight top chord of a partial-arc solid end cap
          const chordInA = inR[cols];
          const chordInB = inR[0];
          const chordOutA = outR[cols];
          const chordOutB = outR[0];
          const chordBackA = outBack[cols];
          const chordBackB = outBack[0];
          if (fillRad > Math.PI + 1e-3) {
            if (isStart) {
              pushTri(surfaceTriangles, capCenterIn, chordInB, chordInA, bumperMat, false);
              pushTri(surfaceTriangles, capCenterOut, chordBackA, chordBackB, bumperMat, false);
            } else {
              pushTri(surfaceTriangles, capCenterIn, chordInA, chordInB, bumperMat, false);
              pushTri(surfaceTriangles, capCenterOut, chordBackB, chordBackA, bumperMat, false);
            }
          }
          // Solid top bar across the chord between inner lip and outer back cap (outward/upward facing!)
          if (isStart) {
            pushQuad(surfaceTriangles, chordInB, chordBackB, chordBackA, chordInA, bumperMat, false);
            pushTri(surfaceTriangles, chordInA, chordBackA, chordOutA, bumperMat, false);
            pushTri(surfaceTriangles, chordInB, chordOutB, chordBackB, bumperMat, false);
          } else {
            pushQuad(surfaceTriangles, chordBackB, chordInB, chordInA, chordBackA, bumperMat, false);
            pushTri(surfaceTriangles, chordInA, chordOutA, chordBackA, bumperMat, false);
            pushTri(surfaceTriangles, chordInB, chordBackB, chordOutB, bumperMat, false);
          }
        }
        return;
      }

      // Open / Ledge / Shaped mouth: crisp perimeter collar connecting inner wall to outer shell
      for (let c = 0; c < cols; c++) {
        if (isStart) {
          pushQuad(
            surfaceTriangles,
            inR[c],
            outR[c],
            outR[c + 1],
            inR[c + 1],
            bumperMat,
            false
          );
        } else {
          pushQuad(
            surfaceTriangles,
            outR[c],
            inR[c],
            inR[c + 1],
            outR[c + 1],
            bumperMat,
            false
          );
        }
      }

      // When a `'shaped'` mouth is joined to a parent green/wall edge, seal the lower curved
      // cheeks cleanly down onto the parent floor (`targetY`) right on the wall plane so no
      // triangular pinhole gap appears under the curved pipe flanks and off-center balls
      // bounce cleanly off the framed stone/wood portal cheeks!
      if (conformed) {
        for (let c = 0; c < cols; c++) {
          const thetaMid = 0.5 * (thetas[c] + thetas[c + 1]);
          if (detCos(thetaMid) < -0.05) continue; // skip upper tunnel roof arch!
          const tYA = conformed.targetYs[c];
          const tYB = conformed.targetYs[c + 1];
          const oA = outR[c];
          const oB = outR[c + 1];
          if (oA[1] <= tYA + 0.004 && oB[1] <= tYB + 0.004) continue;
          const topA: Vec3Tuple = [oA[0], Math.max(oA[1], tYA), oA[2]];
          const topB: Vec3Tuple = [oB[0], Math.max(oB[1], tYB), oB[2]];
          const botA: Vec3Tuple = [oA[0], tYA - 0.015, oA[2]];
          const botB: Vec3Tuple = [oB[0], tYB - 0.015, oB[2]];
          // Face toward the connected green (blocks balls rolling under curved cheeks)
          if (isStart) {
            pushQuad(surfaceTriangles, topA, botA, botB, topB, bumperMat, false);
          } else {
            pushQuad(surfaceTriangles, botA, topA, topB, botB, bumperMat, false);
          }
          // Back-face so cheek foundation is solid when viewed from behind/underneath too
          if (isStart) {
            pushQuad(surfaceTriangles, botA, topA, topB, botB, bumperMat, false);
          } else {
            pushQuad(surfaceTriangles, topA, botA, botB, topB, bumperMat, false);
          }
        }
      }
    };

    emitPipeEndFace('start', startMouth, startConformed);
    emitPipeEndFace('end', endMouth, endConformed);

    if (track.walkable === false) {
      for (const tri of surfaceTriangles) {
        tri.nonWalkable = true;
        tri.walkableBase = false;
      }
      for (const tri of skirtTriangles) {
        tri.nonWalkable = true;
        tri.walkableBase = false;
      }
    }

    return { surfaceTriangles, skirtTriangles, curbSegments };
  }

  const leftPts: Vec3Tuple[] = [];
  const rightPts: Vec3Tuple[] = [];
  const fwdDirs: Array<[number, number]> = [];
  for (const f of frames) {
    const hw = f.width * 0.5;
    const cosB = detCos(f.bankRad);
    const sinB = detSin(f.bankRad);
    leftPts.push([
      f.pos[0] - f.right[0] * hw * cosB,
      f.pos[1] - hw * sinB,
      f.pos[2] - f.right[2] * hw * cosB,
    ]);
    rightPts.push([
      f.pos[0] + f.right[0] * hw * cosB,
      f.pos[1] + hw * sinB,
      f.pos[2] + f.right[2] * hw * cosB,
    ]);
    // right = (-fwdZ, 0, fwdX) => fwd = (rightZ, -rightX)
    fwdDirs.push([f.right[2], -f.right[0]]);
  }

  // Collapse inner-bend swallowtail self-intersections AND near-cusp pinches on sharp
  // turns so the green floor, mitered bumper rails, and skirts meet cleanly with zero ridges!
  collapseInnerEdgeCusps(leftPts, fwdDirs, frames, closed);
  collapseInnerEdgeCusps(rightPts, fwdDirs, frames, closed);

  const quadCount = closed ? frames.length : frames.length - 1;
  const maxTrackWidth = frames.reduce((m, f) => Math.max(m, f.width), 0);
  const widthCols = Math.max(2, Math.min(8, Math.ceil(maxTrackWidth / 0.45)));
  const rowVerts: Vec3Tuple[][] = frames.map((_, i) => {
    const l = leftPts[i];
    const r = rightPts[i];
    const row: Vec3Tuple[] = new Array(widthCols + 1);
    row[0] = l;
    row[widthCols] = r;
    for (let c = 1; c < widthCols; c++) {
      const t = c / widthCols;
      row[c] = [
        l[0] + (r[0] - l[0]) * t,
        l[1] + (r[1] - l[1]) * t,
        l[2] + (r[2] - l[2]) * t,
      ];
    }
    return row;
  });

  const leftSegOuts: Array<[number, number]> = [];
  const rightSegOuts: Array<[number, number]> = [];
  const leftOn: boolean[] = [];
  const rightOn: boolean[] = [];

  for (let i = 0; i < quadCount; i++) {
    const j = (i + 1) % frames.length;
    const f = frames[i];
    const l0 = leftPts[i];
    const r0 = rightPts[i];
    const r1 = rightPts[j];
    const l1 = leftPts[j];

    // Emit regular alternating-diagonal grid across spline width so banked curves,
    // side-joined height blends, and sculpted mounds/bowls roll & shade ripple-free!
    // At collapsed sharp inner corners (a0 === b0 or a1 === b1), emit a single clean fan triangle.
    const rA = rowVerts[i];
    const rB = rowVerts[j];
    for (let c = 0; c < widthCols; c++) {
      const a0 = rA[c];
      const a1 = rA[c + 1];
      const b1 = rB[c + 1];
      const b0 = rB[c];
      const degenLeft = detHypot(a0[0] - b0[0], a0[2] - b0[2]) < 1e-4;
      const degenRight = detHypot(a1[0] - b1[0], a1[2] - b1[2]) < 1e-4;
      if (degenLeft && degenRight) continue;
      const splineSmoothGroup = `spline:${track.id}`;
      if (degenLeft) {
        pushTri(surfaceTriangles, a0, a1, b1, f.surface, true, splineSmoothGroup);
      } else if (degenRight) {
        pushTri(surfaceTriangles, a0, a1, b0, f.surface, true, splineSmoothGroup);
      } else if (((i + c) & 1) === 0) {
        pushTri(surfaceTriangles, a0, a1, b1, f.surface, true, splineSmoothGroup);
        pushTri(surfaceTriangles, a0, b1, b0, f.surface, true, splineSmoothGroup);
      } else {
        pushTri(surfaceTriangles, a0, a1, b0, f.surface, true, splineSmoothGroup);
        pushTri(surfaceTriangles, a1, b1, b0, f.surface, true, splineSmoothGroup);
      }
    }

    // Exact perpendicular outward normal of each rail segment in XZ (eliminates spline gaps!)
    const ldx = l1[0] - l0[0];
    const ldz = l1[2] - l0[2];
    const lLen = detHypot(ldx, ldz);
    const hasLeftSeg = lLen >= 1e-3;
    // Left outward normal = cross(up, fwd) = (ldz, -ldx)
    const lOut: [number, number] = hasLeftSeg
      ? [ldz / lLen, -ldx / lLen]
      : [0, 0];

    const rdx = r1[0] - r0[0];
    const rdz = r1[2] - r0[2];
    const rLen = detHypot(rdx, rdz);
    const hasRightSeg = rLen >= 1e-3;
    // Right outward normal = cross(fwd, up) = (-rdz, rdx)
    const rOut: [number, number] = hasRightSeg
      ? [-rdz / rLen, rdx / rLen]
      : [0, 0];

    leftSegOuts.push(lOut);
    rightSegOuts.push(rOut);
    leftOn.push(f.leftBumper && hasLeftSeg);
    rightOn.push(f.rightBumper && hasRightSeg);

    if (hasLeftSeg && profile !== 'cliff_ledge') {
      addEdgeSkirt(skirtTriangles, l1, l0, lOut[0], lOut[1], thickness);
    }
    if (hasRightSeg && profile !== 'cliff_ledge') {
      addEdgeSkirt(skirtTriangles, r0, r1, rOut[0], rOut[1], thickness);
    }
  }

  // Watertight flared 2-tier rock cliffs for `cliff_ledge` splines using shared per-vertex
  // averaged outward normals (eliminates all V-shaped wedge gaps around curves!)
  if (profile === 'cliff_ledge') {
    const nFrames = frames.length;
    const computeAvgOut = (
      segOuts: ReadonlyArray<[number, number]>,
      k: number
    ): [number, number] => {
      let ox = 0;
      let oz = 0;
      const prevSeg = k > 0 ? k - 1 : closed ? quadCount - 1 : -1;
      const nextSeg = k < quadCount ? k : closed ? 0 : -1;
      if (prevSeg >= 0) {
        ox += segOuts[prevSeg][0];
        oz += segOuts[prevSeg][1];
      }
      if (nextSeg >= 0) {
        ox += segOuts[nextSeg][0];
        oz += segOuts[nextSeg][1];
      }
      const len = detHypot(ox, oz);
      if (len > 1e-4) return [ox / len, oz / len];
      return [-frames[k].right[0], -frames[k].right[2]];
    };

    const leftTop: Vec3Tuple[] = [];
    const leftMid: Vec3Tuple[] = [];
    const leftBot: Vec3Tuple[] = [];
    const rightTop: Vec3Tuple[] = [];
    const rightMid: Vec3Tuple[] = [];
    const rightBot: Vec3Tuple[] = [];

    for (let k = 0; k < nFrames; k++) {
      const l = leftPts[k];
      const r = rightPts[k];
      const lo = computeAvgOut(leftSegOuts, k);
      const ro = computeAvgOut(rightSegOuts, k);
      const cragL = 1 + 0.14 * detSin(k * 1.9 + 0.4);
      const cragR = 1 + 0.14 * detCos(k * 2.1 + 0.7);

      leftTop.push([l[0], l[1] - 0.002, l[2]]);
      leftMid.push([
        l[0] + lo[0] * 0.46 * cragL,
        l[1] - thickness * 0.44,
        l[2] + lo[1] * 0.46 * cragL,
      ]);
      leftBot.push([
        l[0] + lo[0] * 1.55 * cragL,
        l[1] - thickness,
        l[2] + lo[1] * 1.55 * cragL,
      ]);

      rightTop.push([r[0], r[1] - 0.002, r[2]]);
      rightMid.push([
        r[0] + ro[0] * 0.46 * cragR,
        r[1] - thickness * 0.44,
        r[2] + ro[1] * 0.46 * cragR,
      ]);
      rightBot.push([
        r[0] + ro[0] * 1.55 * cragR,
        r[1] - thickness,
        r[2] + ro[1] * 1.55 * cragR,
      ]);
    }

    for (let i = 0; i < quadCount; i++) {
      const j = (i + 1) % nFrames;
      if (leftSegOuts[i][0] !== 0 || leftSegOuts[i][1] !== 0) {
        pushQuad(
          skirtTriangles,
          leftTop[j],
          leftMid[j],
          leftMid[i],
          leftTop[i],
          'oob',
          false
        );
        pushQuad(
          skirtTriangles,
          leftMid[j],
          leftBot[j],
          leftBot[i],
          leftMid[i],
          'oob',
          false
        );
        if (!leftOn[i]) {
          pushCliffRimStrip(
            cliffEdgeTriangles,
            leftPts[i],
            leftPts[j],
            leftSegOuts[i][0],
            leftSegOuts[i][1]
          );
        }
      }
      if (rightSegOuts[i][0] !== 0 || rightSegOuts[i][1] !== 0) {
        pushQuad(
          skirtTriangles,
          rightTop[i],
          rightMid[i],
          rightMid[j],
          rightTop[j],
          'oob',
          false
        );
        pushQuad(
          skirtTriangles,
          rightMid[i],
          rightBot[i],
          rightBot[j],
          rightMid[j],
          'oob',
          false
        );
        if (!rightOn[i]) {
          pushCliffRimStrip(
            cliffEdgeTriangles,
            rightPts[i],
            rightPts[j],
            rightSegOuts[i][0],
            rightSegOuts[i][1]
          );
        }
      }
      // Solid underside cap across the bottom of the flared cliff-ledge spline
      if (track.bottomCap !== false) {
        pushQuad(
          skirtTriangles,
          leftBot[i],
          leftBot[j],
          rightBot[j],
          rightBot[i],
          'oob',
          false
        );
      }
    }

    // Close capped open ends with matching 2-tier rock faces so no cliff end shows an open seam
    if (!closed && nFrames >= 2) {
      const cliffStartMouth = resolveSplineMouth(track, 'start');
      const cliffEndMouth = resolveSplineMouth(track, 'end');
      if (cliffStartMouth === 'closed' || cliffStartMouth === 'open') {
        pushQuad(
          skirtTriangles,
          leftTop[0],
          leftMid[0],
          rightMid[0],
          rightTop[0],
          'oob',
          false
        );
        pushQuad(
          skirtTriangles,
          leftMid[0],
          leftBot[0],
          rightBot[0],
          rightMid[0],
          'oob',
          false
        );
      }
      const last = nFrames - 1;
      if (cliffEndMouth === 'closed' || cliffEndMouth === 'open') {
        pushQuad(
          skirtTriangles,
          rightTop[last],
          rightMid[last],
          leftMid[last],
          leftTop[last],
          'oob',
          false
        );
        pushQuad(
          skirtTriangles,
          rightMid[last],
          rightBot[last],
          leftBot[last],
          leftMid[last],
          'oob',
          false
        );
      }
    }
  }

  if (profile !== 'cliff_ledge' && thickness > 0.001 && track.bottomCap !== false) {
    for (let i = 0; i < quadCount; i++) {
      const j = (i + 1) % frames.length;
      pushQuad(
        skirtTriangles,
        [leftPts[i][0], leftPts[i][1] - thickness, leftPts[i][2]],
        [leftPts[j][0], leftPts[j][1] - thickness, leftPts[j][2]],
        [rightPts[j][0], rightPts[j][1] - thickness, rightPts[j][2]],
        [rightPts[i][0], rightPts[i][1] - thickness, rightPts[i][2]],
        'oob',
        false
      );
    }
  }

  // Emit canonical curb segments along all active spline edges so compileHole can
  // stitch them seamlessly with adjacent polygons, ramps, and green pads!
  for (let i = 0; i < quadCount; i++) {
    const j = (i + 1) % frames.length;
    if (leftOn[i]) {
      pushCurbSegment(
        curbSegments,
        leftPts[i],
        leftPts[j],
        leftSegOuts[i][0],
        leftSegOuts[i][1],
        bumperW,
        bumperH,
        bumperMat
      );
    }
    if (rightOn[i]) {
      pushCurbSegment(
        curbSegments,
        rightPts[i],
        rightPts[j],
        rightSegOuts[i][0],
        rightSegOuts[i][1],
        bumperW,
        bumperH,
        bumperMat
      );
    }
  }

  if (!closed) {
    const n = frames.length;
    const fStart = frames[0];
    const fEnd = frames[n - 1];
    const lEnd = leftPts[n - 1];
    const rEnd = rightPts[n - 1];
    const lStart = leftPts[0];
    const rStart = rightPts[0];

    const endOut: [number, number] = [fEnd.right[2], -fEnd.right[0]];
    const startOut: [number, number] = [-fStart.right[2], fStart.right[0]];

    const flatStartMouth = resolveSplineMouth(track, 'start');
    const flatEndMouth = resolveSplineMouth(track, 'end');

    if (flatEndMouth === 'closed') {
      pushCurbSegment(
        curbSegments,
        lEnd,
        rEnd,
        endOut[0],
        endOut[1],
        bumperW,
        bumperH,
        bumperMat
      );
      addEdgeSkirt(skirtTriangles, rEnd, lEnd, endOut[0], endOut[1], thickness);
    } else if (flatEndMouth === 'open' && profile !== 'cliff_ledge' && thickness > 0.001) {
      addEdgeSkirt(skirtTriangles, rEnd, lEnd, endOut[0], endOut[1], thickness);
    }
    if (flatStartMouth === 'closed') {
      pushCurbSegment(
        curbSegments,
        rStart,
        lStart,
        startOut[0],
        startOut[1],
        bumperW,
        bumperH,
        bumperMat
      );
      addEdgeSkirt(
        skirtTriangles,
        lStart,
        rStart,
        startOut[0],
        startOut[1],
        thickness
      );
    } else if (flatStartMouth === 'open' && profile !== 'cliff_ledge' && thickness > 0.001) {
      addEdgeSkirt(
        skirtTriangles,
        lStart,
        rStart,
        startOut[0],
        startOut[1],
        thickness
      );
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  if (track.walkable === false) {
    for (const tri of surfaceTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
    for (const tri of skirtTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
    for (const tri of cliffEdgeTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
  }

  return { surfaceTriangles, skirtTriangles, curbSegments, cliffEdgeTriangles };
}

export function evalElevation(
  x: number,
  z: number,
  nodes: readonly ElevationNode[]
): number {
  let dy = 0;
  for (const node of nodes) {
    const dist = detHypot(x - node.x, z - node.z);
    if (dist >= node.radius || node.radius <= 1e-5) continue;
    const u = 1 - dist / node.radius;
    const falloff = node.falloff ?? 'smoothstep';
    if (falloff === 'cone') {
      dy += node.deltaY * u;
    } else if (falloff === 'flat_top') {
      const clamped = Math.min(1, u * 1.8);
      dy += node.deltaY * clamped * clamped * (3 - 2 * clamped);
    } else {
      dy += node.deltaY * u * u * (3 - 2 * u);
    }
  }
  return dy;
}

export function pointInPolygon2D(
  x: number,
  z: number,
  verts: readonly { x: number; z: number }[]
): boolean {
  let inside = false;
  for (let i = 0, j = verts.length - 1; i < verts.length; j = i++) {
    const xi = verts[i].x;
    const zi = verts[i].z;
    const xj = verts[j].x;
    const zj = verts[j].z;
    const intersect =
      zi > z !== zj > z &&
      x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function polygonSignedAreaXZ(
  verts: readonly { x: number; z: number }[]
): number {
  let area = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area * 0.5;
}

function isPointInTriangle2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number
): boolean {
  const cross1 = (bx - ax) * (pz - az) - (bz - az) * (px - ax);
  const cross2 = (cx - bx) * (pz - bz) - (cz - bz) * (px - bx);
  const cross3 = (ax - cx) * (pz - cz) - (az - cz) * (px - cx);
  const hasNeg = cross1 < 0 || cross2 < 0 || cross3 < 0;
  const hasPos = cross1 > 0 || cross2 > 0 || cross3 > 0;
  return !(hasNeg && hasPos);
}

function pushUpwardGridTri(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam: boolean,
  boostDirection?: Vec3Tuple,
  smoothGroup?: string
): void {
  // cross(b - a, c - a).y = (b.z - a.z)*(c.x - a.x) - (b.x - a.x)*(c.z - a.z)
  const crossY =
    (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
  if (Math.abs(crossY) < 1e-7) return;
  const idx = out.length;
  if (crossY > 0) {
    pushTri(out, a, b, c, material, smoothSeam, smoothGroup);
  } else {
    pushTri(out, a, c, b, material, smoothSeam, smoothGroup);
  }
  if (boostDirection && out[idx]) {
    out[idx].boostDirection = boostDirection;
  }
}

interface GridPoint2D {
  x: number;
  z: number;
}

function clipPolyHalfPlane2D(
  poly: readonly GridPoint2D[],
  isInside: (p: GridPoint2D) => boolean,
  intersect: (a: GridPoint2D, b: GridPoint2D) => GridPoint2D
): GridPoint2D[] {
  if (poly.length === 0) return [];
  const out: GridPoint2D[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const aIn = isInside(a);
    const bIn = isInside(b);
    if (aIn) out.push(a);
    if (aIn !== bIn) {
      out.push(intersect(a, b));
    }
  }
  return out;
}

function clipPoly2DToCell(
  poly: readonly GridPoint2D[],
  x0: number,
  x1: number,
  z0: number,
  z1: number
): GridPoint2D[] {
  const eps = 1e-7;
  let pts = clipPolyHalfPlane2D(
    poly,
    (p) => p.x >= x0 - eps,
    (a, b) => {
      const dx = b.x - a.x;
      const t = Math.abs(dx) > 1e-12 ? (x0 - a.x) / dx : 0.5;
      return { x: x0, z: a.z + (b.z - a.z) * t };
    }
  );
  pts = clipPolyHalfPlane2D(
    pts,
    (p) => p.x <= x1 + eps,
    (a, b) => {
      const dx = b.x - a.x;
      const t = Math.abs(dx) > 1e-12 ? (x1 - a.x) / dx : 0.5;
      return { x: x1, z: a.z + (b.z - a.z) * t };
    }
  );
  pts = clipPolyHalfPlane2D(
    pts,
    (p) => p.z >= z0 - eps,
    (a, b) => {
      const dz = b.z - a.z;
      const t = Math.abs(dz) > 1e-12 ? (z0 - a.z) / dz : 0.5;
      return { x: a.x + (b.x - a.x) * t, z: z0 };
    }
  );
  pts = clipPolyHalfPlane2D(
    pts,
    (p) => p.z <= z1 + eps,
    (a, b) => {
      const dz = b.z - a.z;
      const t = Math.abs(dz) > 1e-12 ? (z1 - a.z) / dz : 0.5;
      return { x: a.x + (b.x - a.x) * t, z: z1 };
    }
  );

  // Snap near-boundary coordinates cleanly to exact grid lines and deduplicate
  const cleaned: GridPoint2D[] = [];
  for (const p of pts) {
    const sx =
      Math.abs(p.x - x0) < 1e-5 ? x0 : Math.abs(p.x - x1) < 1e-5 ? x1 : p.x;
    const sz =
      Math.abs(p.z - z0) < 1e-5 ? z0 : Math.abs(p.z - z1) < 1e-5 ? z1 : p.z;
    const prev = cleaned[cleaned.length - 1];
    if (!prev || detHypot(sx - prev.x, sz - prev.z) > 1e-5) {
      cleaned.push({ x: sx, z: sz });
    }
  }
  while (
    cleaned.length >= 2 &&
    detHypot(
      cleaned[0].x - cleaned[cleaned.length - 1].x,
      cleaned[0].z - cleaned[cleaned.length - 1].z
    ) <= 1e-5
  ) {
    cleaned.pop();
  }
  return cleaned;
}

/**
 * Splits every edge of a 2D/3D polygon perimeter at every regular grid line
 * `x = gx0 + ix * h` and `z = gz0 + iz * h` so perimeter skirts, curbs, and
 * boundary grid cells share bit-identical boundary vertices (0.000 mm cracks!).
 */
function splitPerimeterAtGridLines<T extends { x: number; z: number; y: number }>(
  perimeter: readonly T[],
  gx0: number,
  gz0: number,
  h: number
): T[] {
  const out: T[] = [];
  const n = perimeter.length;
  for (let i = 0; i < n; i++) {
    const a = perimeter[i];
    const b = perimeter[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const cuts: Array<{ t: number; snapX?: number; snapZ?: number }> = [];

    if (Math.abs(dx) > 1e-6) {
      const ixMin = Math.ceil((Math.min(a.x, b.x) - gx0) / h - 1e-6);
      const ixMax = Math.floor((Math.max(a.x, b.x) - gx0) / h + 1e-6);
      for (let ix = ixMin; ix <= ixMax; ix++) {
        const gx = gx0 + ix * h;
        const t = (gx - a.x) / dx;
        if (t > 1e-4 && t < 1 - 1e-4) {
          cuts.push({ t, snapX: gx });
        }
      }
    }
    if (Math.abs(dz) > 1e-6) {
      const izMin = Math.ceil((Math.min(a.z, b.z) - gz0) / h - 1e-6);
      const izMax = Math.floor((Math.max(a.z, b.z) - gz0) / h + 1e-6);
      for (let iz = izMin; iz <= izMax; iz++) {
        const gz = gz0 + iz * h;
        const t = (gz - a.z) / dz;
        if (t > 1e-4 && t < 1 - 1e-4) {
          cuts.push({ t, snapZ: gz });
        }
      }
    }

    cuts.sort((u, v) => u.t - v.t);
    out.push(a);

    let lastT = 0;
    for (let k = 0; k < cuts.length; k++) {
      const c = cuts[k];
      if (c.t - lastT < 1e-4) {
        // Merge simultaneous X & Z grid-corner crossing onto the previous pushed point
        const prev = out[out.length - 1];
        if (c.snapX !== undefined) prev.x = c.snapX;
        if (c.snapZ !== undefined) prev.z = c.snapZ;
        continue;
      }
      lastT = c.t;
      const nx = c.snapX !== undefined ? c.snapX : a.x + dx * c.t;
      const nz = c.snapZ !== undefined ? c.snapZ : a.z + dz * c.t;
      const ny = a.y + (b.y - a.y) * c.t;
      out.push({ ...a, x: nx, z: nz, y: ny });
    }
  }
  return out;
}

interface RegularGridRemeshResult<T extends { x: number; z: number; y: number }> {
  triangles: PhysicsTriangle[];
  splitPerimeter: T[];
  spacing: number;
}

/**
 * Remeshes an arbitrary 2D/3D polygon onto an isotropic alternating-diagonal
 * ("Union Jack" checkerboard) regular grid with exact boundary cell clipping.
 * Eliminates ear-clipped sliver triangles, diagonal ridges, and T-junctions so
 * large deep sculpted mounds & bowls roll and shade smoothly with zero ripples!
 */
export function remeshPolygonOnRegularGrid<
  T extends { x: number; z: number; y: number },
>(
  perimeter: readonly T[],
  evalWorldVert: (x: number, z: number, baseY: number) => Vec3Tuple,
  material: SurfaceMaterialId,
  options: {
    spacing: number;
    maxCells: number;
    smoothSeam: boolean;
    smoothGroup?: string;
    boostDirection?: Vec3Tuple;
    forcedBasePlane?: { ax: number; az: number; c: number };
  }
): RegularGridRemeshResult<T> {
  if (perimeter.length < 3) {
    return { triangles: [], splitPerimeter: [...perimeter], spacing: options.spacing };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of perimeter) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }

  const bboxW = Math.max(1e-3, maxX - minX);
  const bboxD = Math.max(1e-3, maxZ - minZ);
  const h = Math.max(
    options.spacing,
    Math.sqrt((bboxW * bboxD) / Math.max(16, options.maxCells))
  );

  const gx0 = Math.floor(minX / h) * h;
  const gz0 = Math.floor(minZ / h) * h;
  const nx = Math.max(1, Math.ceil((maxX - gx0) / h + 1e-6));
  const nz = Math.max(1, Math.ceil((maxZ - gz0) / h + 1e-6));

  const splitPerimeter = splitPerimeterAtGridLines(perimeter, gx0, gz0, h);
  const poly2D: GridPoint2D[] = splitPerimeter.map((v) => ({ x: v.x, z: v.z }));

  // Build O(1) planar base-Y evaluator when possible (fallback to ear-clipped barycentric)
  let baseTrisCache: Array<[number, number, number]> | null = null;
  let evalBaseY: (x: number, z: number) => number;
  if (options.forcedBasePlane) {
    const { ax, az, c } = options.forcedBasePlane;
    evalBaseY = (x, z) => ax * x + az * z + c;
  } else if (maxY - minY < 1e-4) {
    const flatY = (minY + maxY) * 0.5;
    evalBaseY = () => flatY;
  } else {
    baseTrisCache = triangulatePolygonXZ(perimeter);
    evalBaseY = (x, z) => {
      if (baseTrisCache) {
        for (const [ia, ib, ic] of baseTrisCache) {
          const a = perimeter[ia];
          const b = perimeter[ib];
          const c = perimeter[ic];
          if (isPointInTriangle2D(x, z, a.x, a.z, b.x, b.z, c.x, c.z)) {
            const det = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
            if (Math.abs(det) > 1e-9) {
              const wA = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / det;
              const wB = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / det;
              const wC = 1 - wA - wB;
              return a.y * wA + b.y * wB + c.y * wC;
            }
          }
        }
      }
      return (minY + maxY) * 0.5;
    };
  }

  // Mark which grid cells are touched by any perimeter edge
  const cellHasEdge = new Uint8Array(nx * nz);
  for (let i = 0; i < splitPerimeter.length; i++) {
    const a = splitPerimeter[i];
    const b = splitPerimeter[(i + 1) % splitPerimeter.length];
    const eMinX = Math.min(a.x, b.x) - 1e-4;
    const eMaxX = Math.max(a.x, b.x) + 1e-4;
    const eMinZ = Math.min(a.z, b.z) - 1e-4;
    const eMaxZ = Math.max(a.z, b.z) + 1e-4;
    const ix0 = Math.max(0, Math.floor((eMinX - gx0) / h));
    const ix1 = Math.min(nx - 1, Math.floor((eMaxX - gx0) / h));
    const iz0 = Math.max(0, Math.floor((eMinZ - gz0) / h));
    const iz1 = Math.min(nz - 1, Math.floor((eMaxZ - gz0) / h));
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        cellHasEdge[iz * nx + ix] = 1;
      }
    }
  }

  // Precompute grid corner inside-polygon mask & lazy 3D vertex cache
  const stride = nx + 1;
  const cornerInside = new Uint8Array(stride * (nz + 1));
  const cornerVerts: Array<Vec3Tuple | undefined> = new Array(
    stride * (nz + 1)
  );
  for (let iz = 0; iz <= nz; iz++) {
    const z = gz0 + iz * h;
    for (let ix = 0; ix <= nx; ix++) {
      const x = gx0 + ix * h;
      if (pointInPolygon2D(x, z, poly2D)) {
        cornerInside[iz * stride + ix] = 1;
      }
    }
  }

  const getGridCorner = (ix: number, iz: number): Vec3Tuple => {
    const idx = iz * stride + ix;
    let v = cornerVerts[idx];
    if (!v) {
      const x = gx0 + ix * h;
      const z = gz0 + iz * h;
      v = evalWorldVert(x, z, evalBaseY(x, z));
      cornerVerts[idx] = v;
    }
    return v;
  };

  const out: PhysicsTriangle[] = [];
  const { smoothSeam, smoothGroup, boostDirection } = options;

  for (let iz = 0; iz < nz; iz++) {
    const z0 = gz0 + iz * h;
    const z1 = z0 + h;
    for (let ix = 0; ix < nx; ix++) {
      const hasEdge = cellHasEdge[iz * nx + ix] === 1;
      const in00 = cornerInside[iz * stride + ix] === 1;
      const in10 = cornerInside[iz * stride + ix + 1] === 1;
      const in11 = cornerInside[(iz + 1) * stride + ix + 1] === 1;
      const in01 = cornerInside[(iz + 1) * stride + ix] === 1;

      // Fast path 1: pure exterior cell
      if (!hasEdge && !in00 && !in10 && !in11 && !in01) continue;

      // Fast path 2: pure interior cell -> 2 isotropic alternating-diagonal triangles!
      if (!hasEdge && in00 && in10 && in11 && in01) {
        const p00 = getGridCorner(ix, iz);
        const p10 = getGridCorner(ix + 1, iz);
        const p11 = getGridCorner(ix + 1, iz + 1);
        const p01 = getGridCorner(ix, iz + 1);
        if (((ix + iz) & 1) === 0) {
          pushUpwardGridTri(out, p00, p10, p11, material, smoothSeam, boostDirection, smoothGroup);
          pushUpwardGridTri(out, p00, p11, p01, material, smoothSeam, boostDirection, smoothGroup);
        } else {
          pushUpwardGridTri(out, p00, p10, p01, material, smoothSeam, boostDirection, smoothGroup);
          pushUpwardGridTri(out, p10, p11, p01, material, smoothSeam, boostDirection, smoothGroup);
        }
        continue;
      }

      // Boundary cell: clip polygon cleanly to exact cell box [x0, x1] x [z0, z1]
      const x0 = gx0 + ix * h;
      const x1 = x0 + h;
      const clipped = clipPoly2DToCell(poly2D, x0, x1, z0, z1);
      if (clipped.length < 3) continue;

      const clippedArea = Math.abs(polygonSignedAreaXZ(clipped));
      if (clippedArea < 1e-6) continue;

      // Check for rare concave double-entry (repeated vertex / bridge edge inside one cell)
      let hasRepeatedVert = false;
      for (let a = 0; a < clipped.length && !hasRepeatedVert; a++) {
        for (let b = a + 2; b < clipped.length; b++) {
          if (
            detHypot(clipped[a].x - clipped[b].x, clipped[a].z - clipped[b].z) <
            1e-4
          ) {
            hasRepeatedVert = true;
            break;
          }
        }
      }

      const cellTris = !hasRepeatedVert ? triangulatePolygonXZ(clipped) : [];
      let triAreaSum = 0;
      for (const [ia, ib, ic] of cellTris) {
        const a = clipped[ia];
        const b = clipped[ib];
        const c = clipped[ic];
        triAreaSum +=
          0.5 * Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x));
      }

      if (
        !hasRepeatedVert &&
        cellTris.length > 0 &&
        Math.abs(triAreaSum - clippedArea) <= Math.max(1e-4, clippedArea * 0.03)
      ) {
        const verts3D: Vec3Tuple[] = clipped.map((p) =>
          evalWorldVert(p.x, p.z, evalBaseY(p.x, p.z))
        );
        for (const [ia, ib, ic] of cellTris) {
          pushUpwardGridTri(
            out,
            verts3D[ia],
            verts3D[ib],
            verts3D[ic],
            material,
            smoothSeam,
            boostDirection,
            smoothGroup
          );
        }
      } else {
        // Bulletproof fallback for concave double-entry cell: clip ear-clipped base triangles
        if (!baseTrisCache) {
          baseTrisCache = triangulatePolygonXZ(perimeter);
        }
        for (const [ia, ib, ic] of baseTrisCache) {
          const va = perimeter[ia];
          const vb = perimeter[ib];
          const vc = perimeter[ic];
          if (
            Math.max(va.x, vb.x, vc.x) < x0 - 1e-4 ||
            Math.min(va.x, vb.x, vc.x) > x1 + 1e-4 ||
            Math.max(va.z, vb.z, vc.z) < z0 - 1e-4 ||
            Math.min(va.z, vb.z, vc.z) > z1 + 1e-4
          ) {
            continue;
          }
          const sub = clipPoly2DToCell(
            [
              { x: va.x, z: va.z },
              { x: vb.x, z: vb.z },
              { x: vc.x, z: vc.z },
            ],
            x0,
            x1,
            z0,
            z1
          );
          if (sub.length < 3) continue;
          const sub3D = sub.map((p) =>
            evalWorldVert(p.x, p.z, evalBaseY(p.x, p.z))
          );
          for (let k = 1; k + 1 < sub3D.length; k++) {
            pushUpwardGridTri(
              out,
              sub3D[0],
              sub3D[k],
              sub3D[k + 1],
              material,
              smoothSeam,
              boostDirection,
              smoothGroup
            );
          }
        }
      }
    }
  }

  return { triangles: out, splitPerimeter, spacing: h };
}

/**
 * Extracts a single outer boundary loop and exact fitted plane from a coplanar set
 * of upward-facing triangles (e.g. a modular piece, polygon, or island lawn) so
 * `applyHoleElevationSculpt` can remesh it onto a regular alternating-diagonal grid!
 */
function extractPlanarBoundaryLoop(tris: readonly PhysicsTriangle[]): {
  loop: Array<{ x: number; z: number; y: number }>;
  plane: { ax: number; az: number; c: number };
  material: SurfaceMaterialId;
  boostDirection?: Vec3Tuple;
} | null {
  if (tris.length === 0) return null;
  const material = tris[0].material;
  const boostDirection = tris[0].boostDirection;

  // Pick largest XZ-area triangle to fit exact plane y = ax*x + az*z + c
  let bestTri = tris[0];
  let bestArea2 = -1;
  let totalArea = 0;

  for (const t of tris) {
    if (t.normal[1] <= 0.35 || t.material !== material) return null;
    if (
      Boolean(t.boostDirection) !== Boolean(boostDirection) ||
      (boostDirection &&
        t.boostDirection &&
        (Math.abs(t.boostDirection[0] - boostDirection[0]) > 1e-4 ||
          Math.abs(t.boostDirection[2] - boostDirection[2]) > 1e-4))
    ) {
      return null;
    }
    const a2 = Math.abs(
      (t.b[0] - t.a[0]) * (t.c[2] - t.a[2]) -
        (t.b[2] - t.a[2]) * (t.c[0] - t.a[0])
    );
    totalArea += a2 * 0.5;
    if (a2 > bestArea2) {
      bestArea2 = a2;
      bestTri = t;
    }
  }
  if (bestArea2 < 1e-6) return null;

  // Plane from normal n = (nx, ny, nz) and point p0 = bestTri.a:
  // nx*(x - x0) + ny*(y - y0) + nz*(z - z0) = 0  =>  y = -(nx/ny)*x - (nz/ny)*z + (n·p0)/ny
  const n = bestTri.normal;
  const ax = -n[0] / n[1];
  const az = -n[2] / n[1];
  const c =
    bestTri.a[1] - ax * bestTri.a[0] - az * bestTri.a[2];

  // Verify every triangle vertex lies cleanly on this plane (within 4 mm)
  for (const t of tris) {
    for (const v of [t.a, t.b, t.c]) {
      const py = ax * v[0] + az * v[2] + c;
      if (Math.abs(v[1] - py) > 0.004) return null;
    }
  }

  // Half-edge cancellation to isolate outer boundary edges
  const vertCoords = new Map<string, { x: number; z: number; y: number }>();
  const vKey = (v: Vec3Tuple): string => {
    const k = `${Math.round(v[0] * 2000)},${Math.round(v[2] * 2000)}`;
    if (!vertCoords.has(k)) {
      vertCoords.set(k, { x: v[0], z: v[2], y: v[1] });
    }
    return k;
  };

  const edgeCounts = new Map<string, { from: string; to: string; count: number }>();
  const addHalfEdge = (u: string, v: string) => {
    if (u === v) return;
    const revKey = `${v}|${u}`;
    const rev = edgeCounts.get(revKey);
    if (rev && rev.count > 0) {
      rev.count--;
      if (rev.count === 0) edgeCounts.delete(revKey);
      return;
    }
    const fwdKey = `${u}|${v}`;
    const fwd = edgeCounts.get(fwdKey);
    if (fwd) {
      fwd.count++;
    } else {
      edgeCounts.set(fwdKey, { from: u, to: v, count: 1 });
    }
  };

  for (const t of tris) {
    const ka = vKey(t.a);
    const kb = vKey(t.b);
    const kc = vKey(t.c);
    const cross2D =
      (t.b[0] - t.a[0]) * (t.c[2] - t.a[2]) -
      (t.b[2] - t.a[2]) * (t.c[0] - t.a[0]);
    if (Math.abs(cross2D) < 1e-8) continue;
    if (cross2D > 0) {
      addHalfEdge(ka, kb);
      addHalfEdge(kb, kc);
      addHalfEdge(kc, ka);
    } else {
      addHalfEdge(ka, kc);
      addHalfEdge(kc, kb);
      addHalfEdge(kb, ka);
    }
  }

  // Build adjacency for outer boundary loop(s)
  const nextMap = new Map<string, string>();
  for (const e of edgeCounts.values()) {
    if (e.count !== 1) return null; // non-manifold boundary -> skip remesh
    if (nextMap.has(e.from)) return null; // branching vertex (figure-8) -> skip remesh
    nextMap.set(e.from, e.to);
  }
  if (nextMap.size < 3) return null;

  const startKey = nextMap.keys().next().value;
  if (!startKey) return null;

  const loop: Array<{ x: number; z: number; y: number }> = [];
  const visited = new Set<string>();
  let curr: string | undefined = startKey;
  while (curr && !visited.has(curr)) {
    visited.add(curr);
    const pt = vertCoords.get(curr);
    if (!pt) return null;
    loop.push(pt);
    curr = nextMap.get(curr);
  }

  // Must consume ALL boundary edges in a single closed loop (no interior holes)
  if (curr !== startKey || visited.size !== nextMap.size || loop.length < 3) {
    return null;
  }

  const loopArea = Math.abs(polygonSignedAreaXZ(loop));
  if (Math.abs(loopArea - totalArea) > Math.max(0.02, totalArea * 0.02)) {
    return null;
  }

  return { loop, plane: { ax, az, c }, material, boostDirection };
}

/**
 * Simple ear-clipping triangulation for arbitrary simple 2D polygons in XZ.
 * Works for concave and convex putting greens without external dependencies.
 */
export function triangulatePolygonXZ(
  rawVerts: readonly { x: number; z: number }[]
): Array<[number, number, number]> {
  const n = rawVerts.length;
  if (n < 3) return [];

  // Normalize winding to CCW in XZ (positive signed area)
  const ccw = polygonSignedAreaXZ(rawVerts) >= 0;
  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    indices.push(ccw ? i : n - 1 - i);
  }

  const distSqXZ = (ia: number, ib: number): number => {
    const a = rawVerts[ia];
    const b = rawVerts[ib];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    return dx * dx + dz * dz;
  };

  const area2XZ = (ia: number, ib: number, ic: number): number => {
    const a = rawVerts[ia];
    const b = rawVerts[ib];
    const c = rawVerts[ic];
    return (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
  };

  // Stage 1: Shortest-diagonal ear-clipping (avoids long spanning fan diagonals)
  const tris: Array<[number, number, number]> = [];
  let guard = n * n;

  while (indices.length > 3 && guard-- > 0) {
    const m = indices.length;
    let bestPos = -1;
    let bestDiagSq = Infinity;
    let bestPerimSq = Infinity;

    for (let i = 0; i < m; i++) {
      const iPrev = indices[(i - 1 + m) % m];
      const iCurr = indices[i];
      const iNext = indices[(i + 1) % m];
      const a = rawVerts[iPrev];
      const b = rawVerts[iCurr];
      const c = rawVerts[iNext];

      const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (cross <= 1e-8) continue;

      const diagSq = distSqXZ(iPrev, iNext);
      const perimSq = diagSq + distSqXZ(iPrev, iCurr) + distSqXZ(iCurr, iNext);
      // Branch-and-bound: skip O(m) containment test if strictly worse than best ear found
      if (
        diagSq > bestDiagSq + 1e-6 ||
        (Math.abs(diagSq - bestDiagSq) <= 1e-6 && perimSq >= bestPerimSq)
      ) {
        continue;
      }

      const minX = Math.min(a.x, b.x, c.x) - 1e-5;
      const maxX = Math.max(a.x, b.x, c.x) + 1e-5;
      const minZ = Math.min(a.z, b.z, c.z) - 1e-5;
      const maxZ = Math.max(a.z, b.z, c.z) + 1e-5;

      let containsAny = false;
      for (let k = 0; k < m; k++) {
        const idx = indices[k];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const p = rawVerts[idx];
        if (p.x < minX || p.x > maxX || p.z < minZ || p.z > maxZ) continue;
        // Ignore coincident slit-seam vertices when triangulating self-joined loops
        if (
          detHypot(p.x - a.x, p.z - a.z) < 1e-3 ||
          detHypot(p.x - b.x, p.z - b.z) < 1e-3 ||
          detHypot(p.x - c.x, p.z - c.z) < 1e-3
        ) {
          continue;
        }
        if (isPointInTriangle2D(p.x, p.z, a.x, a.z, b.x, b.z, c.x, c.z)) {
          containsAny = true;
          break;
        }
      }

      if (!containsAny) {
        bestPos = i;
        bestDiagSq = diagSq;
        bestPerimSq = perimSq;
      }
    }

    if (bestPos < 0) break;
    const iPrev = indices[(bestPos - 1 + m) % m];
    const iCurr = indices[bestPos];
    const iNext = indices[(bestPos + 1) % m];
    tris.push([iPrev, iCurr, iNext]);
    indices.splice(bestPos, 1);
  }

  if (indices.length === 3) {
    tris.push([indices[0], indices[1], indices[2]]);
  }

  // Stage 2: Constrained min-length internal edge flipping.
  // For every internal edge shared by two CCW triangles (p, q, r) and (q, p, s),
  // if the quad (p, s, q, r) is strictly convex and |r - s| < |p - q|, flip the
  // diagonal to (r, s). Strictly decreases total squared edge length on every flip,
  // preserving polygon boundary, winding, exact area, and slit-seam integrity.
  if (tris.length >= 2) {
    const dirKey = (u: number, v: number): number => u * n + v;
    const undirKey = (u: number, v: number): number =>
      u < v ? u * n + v : v * n + u;

    // Map directed half-edge (u -> v) to { triIdx, opp }
    const halfEdges = new Map<number, { triIdx: number; opp: number }>();
    const existingUndir = new Set<number>();

    const registerTri = (triIdx: number): void => {
      const [a, b, c] = tris[triIdx];
      halfEdges.set(dirKey(a, b), { triIdx, opp: c });
      halfEdges.set(dirKey(b, c), { triIdx, opp: a });
      halfEdges.set(dirKey(c, a), { triIdx, opp: b });
      existingUndir.add(undirKey(a, b));
      existingUndir.add(undirKey(b, c));
      existingUndir.add(undirKey(c, a));
    };

    const unregisterTri = (triIdx: number): void => {
      const [a, b, c] = tris[triIdx];
      halfEdges.delete(dirKey(a, b));
      halfEdges.delete(dirKey(b, c));
      halfEdges.delete(dirKey(c, a));
    };

    for (let t = 0; t < tris.length; t++) {
      registerTri(t);
    }

    const maxPasses = Math.max(4, tris.length * 4);
    for (let pass = 0; pass < maxPasses; pass++) {
      let flipped = false;
      for (let t = 0; t < tris.length; t++) {
        const tri = tris[t];
        for (let e = 0; e < 3; e++) {
          const p = tri[e];
          const q = tri[(e + 1) % 3];
          const r = tri[(e + 2) % 3];
          const twin = halfEdges.get(dirKey(q, p));
          if (!twin || twin.triIdx <= t) continue;

          const s = twin.opp;
          if (s === r || s === p || s === q) continue;
          // Never create a duplicate edge (e.g. across a self-joined slit seam)
          if (existingUndir.has(undirKey(r, s))) continue;
          // Skip quads touching coincident slit-seam vertices
          if (
            distSqXZ(p, q) < 1e-6 ||
            distSqXZ(r, s) < 1e-6 ||
            distSqXZ(p, r) < 1e-6 ||
            distSqXZ(p, s) < 1e-6 ||
            distSqXZ(q, r) < 1e-6 ||
            distSqXZ(q, s) < 1e-6
          ) {
            continue;
          }

          // Only flip when the opposite diagonal is strictly shorter
          if (distSqXZ(r, s) >= distSqXZ(p, q) - 1e-6) continue;

          // Verify strict convexity of quad (p, s, q, r): both replacement CCW tris must have > 0 area
          if (area2XZ(p, s, r) <= 1e-8 || area2XZ(q, r, s) <= 1e-8) continue;

          const t2 = twin.triIdx;
          unregisterTri(t);
          unregisterTri(t2);
          existingUndir.delete(undirKey(p, q));

          tris[t] = [p, s, r];
          tris[t2] = [q, r, s];

          registerTri(t);
          registerTri(t2);
          flipped = true;
          break;
        }
      }
      if (!flipped) break;
    }
  }

  return tris;
}

export interface SampledPolygonVertex {
  x: number;
  z: number;
  y: number;
  smooth?: boolean;
  bumperToNext: boolean;
  wallHeightToNext: number;
  skirtHeightToNext: number;
  borderStyleToNext?: PolygonBorderStyle;
}

export interface PolygonTriangulationVertex {
  x: number;
  z: number;
  y: number;
  smooth: boolean;
  isInterior: boolean;
}

/**
 * Constrained min-length triangulation of a polygon perimeter together with
 * arbitrary interior Steiner points (`interiorPoints`), preserving every
 * perimeter boundary edge and applying iterative convex-quad min-length edge flipping.
 */
export function triangulatePolygonWithInteriorXZ(
  perimeterVerts: readonly { x: number; z: number; y?: number; smooth?: boolean }[],
  interiorPoints: readonly { x: number; z: number; y?: number; smooth?: boolean }[],
  constraintEdges?: readonly [number, number][]
): {
  verts: PolygonTriangulationVertex[];
  tris: Array<[number, number, number]>;
  interiorToVertIdx: number[];
} {
  const pCount = perimeterVerts.length;
  if (pCount < 3) return { verts: [], tris: [], interiorToVertIdx: [] };

  const verts: PolygonTriangulationVertex[] = perimeterVerts.map((v) => ({
    x: v.x,
    z: v.z,
    y: v.y ?? 0,
    smooth: Boolean(v.smooth),
    isInterior: false,
  }));
  const tris: Array<[number, number, number]> = triangulatePolygonXZ(perimeterVerts);
  const interiorToVertIdx: number[] = interiorPoints.map(() => -1);
  if (
    (interiorPoints.length === 0 && (!constraintEdges || constraintEdges.length === 0)) ||
    tris.length === 0
  ) {
    return { verts, tris, interiorToVertIdx };
  }

  const area2XZ = (ia: number, ib: number, ic: number): number => {
    const a = verts[ia];
    const b = verts[ib];
    const c = verts[ic];
    return (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
  };
  const distSqXZ = (ia: number, ib: number): number => {
    const dx = verts[ib].x - verts[ia].x;
    const dz = verts[ib].z - verts[ia].z;
    return dx * dx + dz * dz;
  };

  // Track perimeter boundary edges (using string keys since vertex count grows dynamically)
  const undirStr = (u: number, v: number): string =>
    u < v ? `${u}:${v}` : `${v}:${u}`;
  const boundaryEdges = new Set<string>();
  for (let i = 0; i < pCount; i++) {
    boundaryEdges.add(undirStr(i, (i + 1) % pCount));
  }

  for (let ptIdx = 0; ptIdx < interiorPoints.length; ptIdx++) {
    const pt = interiorPoints[ptIdx];
    if (!pointInPolygon2D(pt.x, pt.z, perimeterVerts)) continue;
    let tooClose = false;
    for (let i = 0; i < verts.length; i++) {
      const dx = verts[i].x - pt.x;
      const dz = verts[i].z - pt.z;
      if (dx * dx + dz * dz < 0.04 * 0.04) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    // Locate containing triangle via barycentric areas (all triangles are CCW in XZ)
    let hitTri = -1;
    let hitEdgeIdx = -1;
    for (let t = 0; t < tris.length; t++) {
      const [ia, ib, ic] = tris[t];
      const a = verts[ia];
      const b = verts[ib];
      const c = verts[ic];
      const total = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (total <= 1e-8) continue;
      const w0 = (b.x - pt.x) * (c.z - pt.z) - (b.z - pt.z) * (c.x - pt.x);
      const w1 = (c.x - pt.x) * (a.z - pt.z) - (c.z - pt.z) * (a.x - pt.x);
      const w2 = (a.x - pt.x) * (b.z - pt.z) - (a.z - pt.z) * (b.x - pt.x);
      const eps = -1e-5 * total;
      if (w0 >= eps && w1 >= eps && w2 >= eps) {
        hitTri = t;
        const edgeEps = 1e-4 * total;
        if (w2 <= edgeEps) hitEdgeIdx = 0; // edge ia -> ib
        else if (w0 <= edgeEps) hitEdgeIdx = 1; // edge ib -> ic
        else if (w1 <= edgeEps) hitEdgeIdx = 2; // edge ic -> ia
        break;
      }
    }
    if (hitTri < 0) continue;

    const newIdx = verts.length;
    const [ia, ib, ic] = tris[hitTri];

    if (hitEdgeIdx >= 0) {
      const triArr = tris[hitTri];
      const ep = triArr[hitEdgeIdx];
      const eq = triArr[(hitEdgeIdx + 1) % 3];
      const er = triArr[(hitEdgeIdx + 2) % 3];
      if (boundaryEdges.has(undirStr(ep, eq))) {
        // Point lies right on the perimeter boundary -> skip so boundary stays intact
        continue;
      }
      // Find twin triangle sharing directed edge (eq -> ep)
      let twinTri = -1;
      let es = -1;
      for (let t2 = 0; t2 < tris.length; t2++) {
        if (t2 === hitTri) continue;
        const [u, v, w] = tris[t2];
        if (u === eq && v === ep) {
          twinTri = t2;
          es = w;
          break;
        }
        if (v === eq && w === ep) {
          twinTri = t2;
          es = u;
          break;
        }
        if (w === eq && u === ep) {
          twinTri = t2;
          es = v;
          break;
        }
      }
      if (twinTri < 0 || es < 0) continue;
      verts.push({
        x: pt.x,
        z: pt.z,
        y: pt.y ?? 0,
        smooth: Boolean(pt.smooth),
        isInterior: true,
      });
      interiorToVertIdx[ptIdx] = newIdx;
      tris[hitTri] = [ep, newIdx, er];
      tris[twinTri] = [eq, newIdx, es];
      tris.push([newIdx, eq, er], [newIdx, ep, es]);
    } else {
      verts.push({
        x: pt.x,
        z: pt.z,
        y: pt.y ?? 0,
        smooth: Boolean(pt.smooth),
        isInterior: true,
      });
      interiorToVertIdx[ptIdx] = newIdx;
      tris[hitTri] = [ia, ib, newIdx];
      tris.push([ib, ic, newIdx], [ic, ia, newIdx]);
    }
  }

  // Constrained edge recovery (Sloan diagonal-flipping) + min-length edge flipping
  const totalV = verts.length;
  if (tris.length >= 2) {
    const dirKey = (u: number, v: number): number => u * totalV + v;
    const undirKey = (u: number, v: number): number =>
      u < v ? u * totalV + v : v * totalV + u;
    const lockedEdges = new Set<number>();
    for (let i = 0; i < pCount; i++) {
      lockedEdges.add(undirKey(i, (i + 1) % pCount));
    }
    const halfEdges = new Map<number, { triIdx: number; opp: number }>();
    const existingUndir = new Set<number>();

    const registerTri = (triIdx: number): void => {
      const [a, b, c] = tris[triIdx];
      halfEdges.set(dirKey(a, b), { triIdx, opp: c });
      halfEdges.set(dirKey(b, c), { triIdx, opp: a });
      halfEdges.set(dirKey(c, a), { triIdx, opp: b });
      existingUndir.add(undirKey(a, b));
      existingUndir.add(undirKey(b, c));
      existingUndir.add(undirKey(c, a));
    };
    const unregisterTri = (triIdx: number): void => {
      const [a, b, c] = tris[triIdx];
      halfEdges.delete(dirKey(a, b));
      halfEdges.delete(dirKey(b, c));
      halfEdges.delete(dirKey(c, a));
    };
    for (let t = 0; t < tris.length; t++) registerTri(t);

    const segsStrictlyCross = (
      ia: number,
      ib: number,
      ic: number,
      id: number
    ): boolean => {
      if (ia === ic || ia === id || ib === ic || ib === id) return false;
      const a = verts[ia];
      const b = verts[ib];
      const c = verts[ic];
      const d = verts[id];
      const o1 = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      const o2 = (b.x - a.x) * (d.z - a.z) - (b.z - a.z) * (d.x - a.x);
      if (!((o1 > 1e-7 && o2 < -1e-7) || (o1 < -1e-7 && o2 > 1e-7))) {
        return false;
      }
      const o3 = (d.x - c.x) * (a.z - c.z) - (d.z - c.z) * (a.x - c.x);
      const o4 = (d.x - c.x) * (b.z - c.z) - (d.z - c.z) * (b.x - c.x);
      return (o3 > 1e-7 && o4 < -1e-7) || (o3 < -1e-7 && o4 > 1e-7);
    };

    // Recover every requested constrained edge before min-length optimization
    if (constraintEdges && constraintEdges.length > 0) {
      const resolvedPairs: Array<[number, number]> = [];
      // Expand any constraint passing collinearly through intermediate vertices
      for (const [rawU, rawV] of constraintEdges) {
        // Indices >= pCount refer to interiorPoints[idx - pCount] -> map via interiorToVertIdx
        const u = rawU < pCount ? rawU : interiorToVertIdx[rawU - pCount] ?? -1;
        const v = rawV < pCount ? rawV : interiorToVertIdx[rawV - pCount] ?? -1;
        if (u < 0 || v < 0 || u === v || u >= totalV || v >= totalV) continue;

        const va = verts[u];
        const vb = verts[v];
        const dx = vb.x - va.x;
        const dz = vb.z - va.z;
        const lenSq = dx * dx + dz * dz;
        if (lenSq < 1e-6) continue;
        const len = detHypot(dx, dz);

        const collinear: Array<{ idx: number; t: number }> = [];
        for (let k = 0; k < totalV; k++) {
          if (k === u || k === v) continue;
          const vk = verts[k];
          const t = ((vk.x - va.x) * dx + (vk.z - va.z) * dz) / lenSq;
          if (t <= 1e-4 || t >= 1 - 1e-4) continue;
          const px = va.x + dx * t;
          const pz = va.z + dz * t;
          if (detHypot(vk.x - px, vk.z - pz) < Math.min(1e-3, len * 1e-4)) {
            collinear.push({ idx: k, t });
          }
        }
        collinear.sort((a, b) => a.t - b.t);
        let prev = u;
        for (const col of collinear) {
          resolvedPairs.push([prev, col.idx]);
          prev = col.idx;
        }
        resolvedPairs.push([prev, v]);
      }

      for (const [u, v] of resolvedPairs) {
        const uk = undirKey(u, v);
        if (existingUndir.has(uk)) {
          lockedEdges.add(uk);
          continue;
        }
        // Verify segment stays inside the polygon (does not cross any perimeter boundary edge)
        const mx = (verts[u].x + verts[v].x) * 0.5;
        const mz = (verts[u].z + verts[v].z) * 0.5;
        if (!pointInPolygon2D(mx, mz, perimeterVerts)) continue;
        let crossesBoundary = false;
        for (let b = 0; b < pCount; b++) {
          if (segsStrictlyCross(u, v, b, (b + 1) % pCount)) {
            crossesBoundary = true;
            break;
          }
        }
        if (crossesBoundary) continue;

        // Collect all internal edges currently crossing open segment (u, v)
        const crossingQueue: Array<[number, number]> = [];
        const queuedKeys = new Set<number>();
        for (let t = 0; t < tris.length; t++) {
          const tri = tris[t];
          for (let e = 0; e < 3; e++) {
            const p = tri[e];
            const q = tri[(e + 1) % 3];
            const ek = undirKey(p, q);
            if (queuedKeys.has(ek)) continue;
            if (segsStrictlyCross(u, v, p, q)) {
              if (lockedEdges.has(ek)) {
                // Respect earlier locked constraint line if two user constraints cross
                crossingQueue.length = 0;
                queuedKeys.clear();
                break;
              }
              queuedKeys.add(ek);
              crossingQueue.push([p, q]);
            }
          }
        }

        let ops = Math.max(16, tris.length * 10);
        while (crossingQueue.length > 0 && ops-- > 0) {
          const [p, q] = crossingQueue.shift()!;
          const ek = undirKey(p, q);
          queuedKeys.delete(ek);
          if (lockedEdges.has(ek)) continue;

          const h1 = halfEdges.get(dirKey(p, q));
          const h2 = halfEdges.get(dirKey(q, p));
          if (!h1 || !h2) continue;

          const r = h1.opp;
          const s = h2.opp;
          if (s === r || existingUndir.has(undirKey(r, s))) continue;

          // Only flip strictly convex quads; defer non-convex quads until neighbors flip
          if (area2XZ(p, s, r) <= 1e-8 || area2XZ(q, r, s) <= 1e-8) {
            crossingQueue.push([p, q]);
            queuedKeys.add(ek);
            continue;
          }

          const t1 = h1.triIdx;
          const t2 = h2.triIdx;
          unregisterTri(t1);
          unregisterTri(t2);
          existingUndir.delete(ek);

          tris[t1] = [p, s, r];
          tris[t2] = [q, r, s];

          registerTri(t1);
          registerTri(t2);

          if (segsStrictlyCross(u, v, r, s)) {
            const rk = undirKey(r, s);
            if (!queuedKeys.has(rk)) {
              queuedKeys.add(rk);
              crossingQueue.push([r, s]);
            }
          }
        }

        if (existingUndir.has(uk)) {
          lockedEdges.add(uk);
        }
      }
    }

    const maxPasses = Math.max(6, tris.length * 4);
    for (let pass = 0; pass < maxPasses; pass++) {
      let flipped = false;
      for (let t = 0; t < tris.length; t++) {
        const tri = tris[t];
        for (let e = 0; e < 3; e++) {
          const p = tri[e];
          const q = tri[(e + 1) % 3];
          const r = tri[(e + 2) % 3];
          if (lockedEdges.has(undirKey(p, q))) continue;
          const twin = halfEdges.get(dirKey(q, p));
          if (!twin || twin.triIdx <= t) continue;
          const s = twin.opp;
          if (s === r || s === p || s === q) continue;
          if (existingUndir.has(undirKey(r, s))) continue;
          if (
            distSqXZ(p, q) < 1e-6 ||
            distSqXZ(r, s) < 1e-6 ||
            distSqXZ(p, r) < 1e-6 ||
            distSqXZ(p, s) < 1e-6 ||
            distSqXZ(q, r) < 1e-6 ||
            distSqXZ(q, s) < 1e-6
          ) {
            continue;
          }
          if (distSqXZ(r, s) >= distSqXZ(p, q) - 1e-6) continue;
          if (area2XZ(p, s, r) <= 1e-8 || area2XZ(q, r, s) <= 1e-8) continue;

          const t2 = twin.triIdx;
          unregisterTri(t);
          unregisterTri(t2);
          existingUndir.delete(undirKey(p, q));

          tris[t] = [p, s, r];
          tris[t2] = [q, r, s];

          registerTri(t);
          registerTri(t2);
          flipped = true;
          break;
        }
      }
      if (!flipped) break;
    }
  }

  return { verts, tris, interiorToVertIdx };
}

interface SmoothHeightSurfaceModel {
  verts: PolygonTriangulationVertex[];
  tris: Array<[number, number, number]>;
  gx: Float64Array;
  gz: Float64Array;
  hasAnySmooth: boolean;
  evalEdgeBezier: (ia: number, ib: number, t: number) => number;
  evalTriBezier: (
    ia: number,
    ib: number,
    ic: number,
    u: number,
    v: number,
    w: number
  ) => number;
  sampleHeightXZ: (x: number, z: number) => number | null;
}

function buildPolygonHeightModel(
  verts: PolygonTriangulationVertex[],
  tris: Array<[number, number, number]>
): SmoothHeightSurfaceModel {
  const m = verts.length;
  const gx = new Float64Array(m);
  const gz = new Float64Array(m);
  const weightSum = new Float64Array(m);
  const minNbrY = new Float64Array(m).fill(Infinity);
  const maxNbrY = new Float64Array(m).fill(-Infinity);
  const hasAnySmooth = verts.some((v) => v.smooth);

  if (hasAnySmooth) {
    const cornerAng = (
      vx: number,
      vz: number,
      p1x: number,
      p1z: number,
      p2x: number,
      p2z: number
    ): number => {
      const e1x = p1x - vx;
      const e1z = p1z - vz;
      const e2x = p2x - vx;
      const e2z = p2z - vz;
      const l1 = detHypot(e1x, e1z);
      const l2 = detHypot(e2x, e2z);
      if (l1 <= 1e-7 || l2 <= 1e-7) return 0;
      const c = Math.max(-1, Math.min(1, (e1x * e2x + e1z * e2z) / (l1 * l2)));
      return Math.PI * 0.5 - detAsin(c);
    };

    const noteNbr = (i: number, nbrY: number): void => {
      if (nbrY < minNbrY[i]) minNbrY[i] = nbrY;
      if (nbrY > maxNbrY[i]) maxNbrY[i] = nbrY;
    };

    for (const [ia, ib, ic] of tris) {
      const a = verts[ia];
      const b = verts[ib];
      const c = verts[ic];
      noteNbr(ia, b.y);
      noteNbr(ia, c.y);
      noteNbr(ib, a.y);
      noteNbr(ib, c.y);
      noteNbr(ic, a.y);
      noteNbr(ic, b.y);

      const det = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (Math.abs(det) <= 1e-8) continue;
      const sx = ((b.y - a.y) * (c.z - a.z) - (c.y - a.y) * (b.z - a.z)) / det;
      const sz = ((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) / det;

      const angA = cornerAng(a.x, a.z, b.x, b.z, c.x, c.z);
      const angB = cornerAng(b.x, b.z, c.x, c.z, a.x, a.z);
      const angC = cornerAng(c.x, c.z, a.x, a.z, b.x, b.z);
      gx[ia] += sx * angA;
      gz[ia] += sz * angA;
      weightSum[ia] += angA;
      gx[ib] += sx * angB;
      gz[ib] += sz * angB;
      weightSum[ib] += angB;
      gx[ic] += sx * angC;
      gz[ic] += sz * angC;
      weightSum[ic] += angC;
    }

    for (let i = 0; i < m; i++) {
      if (!verts[i].smooth || weightSum[i] <= 1e-7) {
        gx[i] = 0;
        gz[i] = 0;
        continue;
      }
      const yi = verts[i].y;
      // Local extremum (peak or valley): enforce horizontal tangent (0, 0) for a
      // smooth rounded dome/bowl crest with zero overshoot!
      if (yi >= maxNbrY[i] - 1e-4 || yi <= minNbrY[i] + 1e-4) {
        gx[i] = 0;
        gz[i] = 0;
      } else {
        gx[i] /= weightSum[i];
        gz[i] /= weightSum[i];
      }
    }
  }

  const edgeCtrl = (ia: number, ib: number): [number, number] => {
    const a = verts[ia];
    const b = verts[ib];
    const dy = b.y - a.y;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const lo = Math.min(a.y, b.y);
    const hi = Math.max(a.y, b.y);
    const clampCtrl = (val: number): number =>
      Math.max(lo, Math.min(hi, val));

    let b21: number;
    if (a.smooth) {
      b21 = clampCtrl(a.y + (gx[ia] * dx + gz[ia] * dz) / 3);
    } else if (b.smooth) {
      // Soft S-curve ease-in leaving a sharp/flat vertex toward a smooth hill/valley
      b21 = a.y + dy * 0.14;
    } else {
      b21 = a.y + dy / 3;
    }

    let b12: number;
    if (b.smooth) {
      b12 = clampCtrl(b.y - (gx[ib] * dx + gz[ib] * dz) / 3);
    } else if (a.smooth) {
      b12 = b.y - dy * 0.14;
    } else {
      b12 = b.y - dy / 3;
    }
    return [b21, b12];
  };

  const evalEdgeBezier = (ia: number, ib: number, t: number): number => {
    const a = verts[ia];
    const b = verts[ib];
    if (!a.smooth && !b.smooth) {
      return a.y + (b.y - a.y) * t;
    }
    const [b21, b12] = edgeCtrl(ia, ib);
    const mt = 1 - t;
    return (
      mt * mt * mt * a.y +
      3 * mt * mt * t * b21 +
      3 * mt * t * t * b12 +
      t * t * t * b.y
    );
  };

  const evalTriBezier = (
    ia: number,
    ib: number,
    ic: number,
    u: number,
    v: number,
    w: number
  ): number => {
    const a = verts[ia];
    const b = verts[ib];
    const c = verts[ic];
    if (!a.smooth && !b.smooth && !c.smooth) {
      return a.y * u + b.y * v + c.y * w;
    }
    const [b210, b120] = edgeCtrl(ia, ib);
    const [b021, b012] = edgeCtrl(ib, ic);
    const [b012c, b102c] = edgeCtrl(ic, ia);
    // For edge c -> a: first ctrl is near c (b012c -> b102 in (u,v,w)), second is near a (b102c -> b201)
    const b102 = b012c;
    const b201 = b102c;
    const eAvg = (b210 + b120 + b021 + b012 + b102 + b201) / 6;
    const vAvg = (a.y + b.y + c.y) / 3;
    const b111 = eAvg + 0.5 * (eAvg - vAvg);

    const u2 = u * u;
    const v2 = v * v;
    const w2 = w * w;
    return (
      a.y * u2 * u +
      b.y * v2 * v +
      c.y * w2 * w +
      3 *
        (b210 * u2 * v +
          b120 * u * v2 +
          b021 * v2 * w +
          b012 * v * w2 +
          b102 * u * w2 +
          b201 * u2 * w) +
      6 * b111 * u * v * w
    );
  };

  const sampleHeightXZ = (x: number, z: number): number | null => {
    for (const [ia, ib, ic] of tris) {
      const a = verts[ia];
      const b = verts[ib];
      const c = verts[ic];
      const total = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (total <= 1e-8) continue;
      const u = ((b.x - x) * (c.z - z) - (b.z - z) * (c.x - x)) / total;
      const v = ((c.x - x) * (a.z - z) - (c.z - z) * (a.x - x)) / total;
      const w = 1 - u - v;
      if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) {
        return evalTriBezier(ia, ib, ic, u, v, w);
      }
    }
    return null;
  };

  return {
    verts,
    tris,
    gx,
    gz,
    hasAnySmooth,
    evalEdgeBezier,
    evalTriBezier,
    sampleHeightXZ,
  };
}

function resolvePolygonConstraintIndexPairs(
  poly: PolygonSurface,
  vertexToSampledIdx: readonly number[],
  perimeterSampleCount: number
): Array<[number, number]> {
  const lines = poly.constraintLines;
  if (!lines || lines.length === 0) return [];
  const interiorLen = poly.interiorPoints?.length ?? 0;
  const out: Array<[number, number]> = [];
  const mapRef = (ref: { kind: 'vertex' | 'interior'; index: number }): number => {
    if (ref.kind === 'vertex') {
      return ref.index >= 0 && ref.index < vertexToSampledIdx.length
        ? vertexToSampledIdx[ref.index]
        : -1;
    }
    return ref.index >= 0 && ref.index < interiorLen
      ? perimeterSampleCount + ref.index
      : -1;
  };
  for (const line of lines) {
    const ia = mapRef(line.a);
    const ib = mapRef(line.b);
    if (ia >= 0 && ib >= 0 && ia !== ib) {
      out.push([ia, ib]);
    }
  }
  return out;
}

/**
 * Evaluates a polygon's local height offset (`y`, relative to the tilted base plane)
 * at polygon-local `(lx, lz)`, accounting for `vertices[i].y`, `interiorPoints`,
 * and any constrained triangulation `constraintLines`.
 */
export function samplePolygonSurfaceLocalY(
  poly: PolygonSurface,
  lx: number,
  lz: number
): number {
  const { sampled, vertexToSampledIdx } = samplePolygonPerimeterWithMap(poly);
  if (sampled.length < 3) return 0;
  const constraintPairs = resolvePolygonConstraintIndexPairs(
    poly,
    vertexToSampledIdx,
    sampled.length
  );
  const { verts, tris } = triangulatePolygonWithInteriorXZ(
    sampled,
    poly.interiorPoints ?? [],
    constraintPairs
  );
  if (tris.length === 0) return 0;
  const model = buildPolygonHeightModel(verts, tris);
  return model.sampleHeightXZ(lx, lz) ?? 0;
}

/**
 * Expands a `PolygonSurface`'s vertices into a clean perimeter polyline along with
 * a mapping from each raw vertex index `0..poly.vertices.length-1` to its sampled index.
 */
export function samplePolygonPerimeterWithMap(
  poly: PolygonSurface,
  curveSamples = 10
): { sampled: SampledPolygonVertex[]; vertexToSampledIdx: number[] } {
  const raw = poly.vertices;
  const n = raw.length;
  if (n < 3) return { sampled: [], vertexToSampledIdx: [] };

  const out: SampledPolygonVertex[] = [];
  const vertexToSampledIdx: number[] = new Array<number>(n).fill(-1);
  const pushClean = (v: SampledPolygonVertex): number => {
    const prev = out[out.length - 1];
    if (!prev || detHypot(v.x - prev.x, v.z - prev.z) > 1e-4) {
      out.push(v);
    }
    return out.length - 1;
  };

  for (let i = 0; i < n; i++) {
    const a = raw[i];
    const b = raw[(i + 1) % n];
    const ay = a.y ?? 0;
    const by = b.y ?? 0;
    const wallH = resolvePolygonEdgeWallHeight(poly, a);
    const skirtH = resolvePolygonEdgeSkirtHeight(poly, a);
    const borderStyle = resolvePolygonEdgeBorderStyle(poly, a);
    const hasBumper = wallH > 0.001;

    if (a.curveControl) {
      const [cx, cz] = a.curveControl;
      const steps = Math.max(4, curveSamples);
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        const idx = pushClean({
          x: mt * mt * a.x + 2 * mt * t * cx + t * t * b.x,
          z: mt * mt * a.z + 2 * mt * t * cz + t * t * b.z,
          y: ay + (by - ay) * t,
          ...(s === 0
            ? a.smooth
              ? { smooth: true }
              : {}
            : a.smooth && b.smooth
              ? { smooth: true }
              : {}),
          bumperToNext: hasBumper,
          wallHeightToNext: wallH,
          skirtHeightToNext: skirtH,
          borderStyleToNext: borderStyle,
        });
        if (s === 0) vertexToSampledIdx[i] = idx;
      }
    } else {
      vertexToSampledIdx[i] = pushClean({
        x: a.x,
        z: a.z,
        y: ay,
        ...(a.smooth ? { smooth: true } : {}),
        bumperToNext: hasBumper,
        wallHeightToNext: wallH,
        skirtHeightToNext: skirtH,
        borderStyleToNext: borderStyle,
      });
    }
  }

  // Drop closing duplicate if last coincides with first
  if (
    out.length > 3 &&
    detHypot(out[out.length - 1].x - out[0].x, out[out.length - 1].z - out[0].z) <
      1e-4
  ) {
    const droppedIdx = out.length - 1;
    out.pop();
    for (let i = 0; i < n; i++) {
      if (vertexToSampledIdx[i] === droppedIdx) {
        vertexToSampledIdx[i] = 0;
      }
    }
  }
  return { sampled: out, vertexToSampledIdx };
}

/**
 * Expands a `PolygonSurface`'s vertices into a clean perimeter polyline,
 * tessellating any edge with a quadratic `curveControl` into smooth sub-segments.
 */
export function samplePolygonPerimeter(
  poly: PolygonSurface,
  curveSamples = 10
): SampledPolygonVertex[] {
  return samplePolygonPerimeterWithMap(poly, curveSamples).sampled;
}

/**
 * Detects non-adjacent perimeter edges of a polygon that touch/overlap along
 * an internal self-join seam (facing opposite directions at matching height),
 * so interior dividing walls & skirts between the two joined segments vanish!
 */
function findSelfTouchingEdgeIndices(
  verts: readonly SampledPolygonVertex[]
): Set<number> {
  const suppressed = new Set<number>();
  const n = verts.length;
  if (n < 4) return suppressed;

  const pointToSegDistXZ = (
    px: number,
    pz: number,
    ax: number,
    az: number,
    bx: number,
    bz: number
  ): { dist: number; t: number } => {
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-8) return { dist: detHypot(px - ax, pz - az), t: 0 };
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
    return { dist: detHypot(px - (ax + dx * t), pz - (az + dz * t)), t };
  };

  for (let i = 0; i < n; i++) {
    const a0 = verts[i];
    const a1 = verts[(i + 1) % n];
    const adx = a1.x - a0.x;
    const adz = a1.z - a0.z;
    const aLen = detHypot(adx, adz);
    if (aLen < 0.05) continue;
    const aMidX = (a0.x + a1.x) * 0.5;
    const aMidZ = (a0.z + a1.z) * 0.5;
    const aMidY = (a0.y + a1.y) * 0.5;

    for (let j = i + 1; j < n; j++) {
      const b0 = verts[j];
      const b1 = verts[(j + 1) % n];
      const bdx = b1.x - b0.x;
      const bdz = b1.z - b0.z;
      const bLen = detHypot(bdx, bdz);
      if (bLen < 0.05) continue;
      const bMidY = (b0.y + b1.y) * 0.5;
      if (Math.abs(aMidY - bMidY) > 0.14) continue;

      // Facing opposite directions along the join seam
      const dirDot = (adx * bdx + adz * bdz) / (aLen * bLen);
      if (dirDot > -0.75) continue;

      const dA = pointToSegDistXZ(aMidX, aMidZ, b0.x, b0.z, b1.x, b1.z);
      const bMidX = (b0.x + b1.x) * 0.5;
      const bMidZ = (b0.z + b1.z) * 0.5;
      const dB = pointToSegDistXZ(bMidX, bMidZ, a0.x, a0.z, a1.x, a1.z);

      if (dA.dist < 0.22 && dB.dist < 0.22) {
        suppressed.add(i);
        suppressed.add(j);
      }
    }
  }
  return suppressed;
}

/**
 * Compiles an arbitrary 2D/3D polygon surface with optional quadratic curve
 * edges, elevation sculpting nodes, self-join wall removal, and per-edge bumpers.
 */
export function buildPolygonSurface(
  poly: PolygonSurface,
  options?: CurbBuildOptions
): GeneratedFreeformGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const skirtTriangles: PhysicsTriangle[] = [];
  const curbSegments: CurbSegment[] = [];
  const cliffEdgeTriangles: PhysicsTriangle[] = [];
  const { sampled, vertexToSampledIdx } = samplePolygonPerimeterWithMap(poly);
  if (sampled.length < 3) {
    return { surfaceTriangles, skirtTriangles, curbSegments, cliffEdgeTriangles };
  }

  const nodes = poly.elevationNodes ?? [];
  const thickness = poly.thickness ?? 0.4;
  const bumperW = poly.bumperWidth ?? 0.08;
  const bumperMat: SurfaceMaterialId = poly.bumperMaterial ?? 'wood_bumper';
  const [ox, oy, oz] = poly.position;
  const tiltXSlope = detTan(
    (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
  );
  const tiltZSlope = detTan(
    (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
  );

  const worldVert = (x: number, z: number, baseY = 0): Vec3Tuple => [
    ox + x,
    oy + baseY + x * tiltXSlope + z * tiltZSlope + evalElevation(x, z, nodes),
    oz + z,
  ];

  // Detect self-touching edges on the original perimeter BEFORE any grid-line splits
  const rawSelfTouching = findSelfTouchingEdgeIndices(sampled);
  const taggedPerimeter = sampled.map((v, idx) => ({
    ...v,
    wallHeightToNext: rawSelfTouching.has(idx) ? 0 : v.wallHeightToNext,
    skirtHeightToNext: rawSelfTouching.has(idx) ? 0 : v.skirtHeightToNext,
  }));

  let perimeterForEdges = taggedPerimeter;
  const interiorPts = poly.interiorPoints ?? [];
  const constraintPairs = resolvePolygonConstraintIndexPairs(
    poly,
    vertexToSampledIdx,
    taggedPerimeter.length
  );
  const hasInteriorPts = interiorPts.length > 0;
  const hasConstraints = constraintPairs.length > 0;
  const hasSmoothVerts =
    sampled.some((v) => v.smooth) || interiorPts.some((pt) => pt.smooth);

  // Build interior-point / constrained-edge triangulation & cubic Bezier height model
  const heightModel =
    hasInteriorPts || hasConstraints || hasSmoothVerts
      ? (() => {
          const triRes = triangulatePolygonWithInteriorXZ(
            taggedPerimeter,
            interiorPts,
            constraintPairs
          );
          return triRes.tris.length > 0
            ? buildPolygonHeightModel(triRes.verts, triRes.tris)
            : null;
        })()
      : null;

  // If elevation nodes exist (or terrain carving requires grid resolution), remesh onto
  // a regular alternating-diagonal grid so mounds, bowls & water basins deform cleanly!
  if (
    (nodes.length > 0 || options?.forceSubdivide) &&
    (poly.subdivisionSpacing ?? 0.36) > 0
  ) {
    const isBackdrop = poly.surface === 'rough' || poly.surface === 'oob';
    const targetSpacing = Math.max(
      0.28,
      Math.min(
        isBackdrop ? 0.65 : 0.42,
        poly.subdivisionSpacing ?? (isBackdrop ? 0.52 : 0.36)
      )
    );
    const gridWorldVert = heightModel
      ? (x: number, z: number, baseY = 0): Vec3Tuple => {
          const sampledY = heightModel.sampleHeightXZ(x, z);
          return worldVert(x, z, sampledY !== null ? sampledY : baseY);
        }
      : worldVert;
    const remeshed = remeshPolygonOnRegularGrid(
      taggedPerimeter,
      gridWorldVert,
      poly.surface,
      {
        spacing: targetSpacing,
        maxCells: isBackdrop ? 1400 : 1800,
        smoothSeam: true,
        ...(nodes.length > 0 || heightModel?.hasAnySmooth
          ? { smoothGroup: `poly:${poly.id}` }
          : {}),
      }
    );
    surfaceTriangles.push(...remeshed.triangles);
    perimeterForEdges = remeshed.splitPerimeter;
  } else if (heightModel && heightModel.hasAnySmooth) {
    // Subdivide every triangle uniformly into S x S barycentric sub-triangles along
    // the C¹ cubic Bezier height patch so smooth interior & edge vertices form silky-smooth
    // hills/domes/valleys with ZERO T-junctions!
    const baseCount = heightModel.tris.length;
    const maxS = Math.max(2, Math.floor(Math.sqrt(1800 / Math.max(1, baseCount))));
    const S = Math.max(2, Math.min(5, maxS));
    const verts = heightModel.verts;

    for (const [ia, ib, ic] of heightModel.tris) {
      const a = verts[ia];
      const b = verts[ib];
      const c = verts[ic];
      const triHasSmooth = a.smooth || b.smooth || c.smooth;
      // Row r = 0..S (c weight = r/S), col k = 0..(S-r) (b weight = k/S, a weight = (S-r-k)/S)
      const grid: Vec3Tuple[][] = [];
      for (let r = 0; r <= S; r++) {
        const row: Vec3Tuple[] = [];
        for (let k = 0; k <= S - r; k++) {
          const u = (S - r - k) / S;
          const v = k / S;
          const w = r / S;
          const px = a.x * u + b.x * v + c.x * w;
          const pz = a.z * u + b.z * v + c.z * w;
          const py = heightModel.evalTriBezier(ia, ib, ic, u, v, w);
          row.push(worldVert(px, pz, py));
        }
        grid.push(row);
      }
      for (let r = 0; r < S; r++) {
        const cols = S - r;
        for (let k = 0; k < cols; k++) {
          const p00 = grid[r][k];
          const p10 = grid[r][k + 1];
          const p01 = grid[r + 1][k];
          const polySmoothGroup = triHasSmooth ? `poly:${poly.id}` : undefined;
          pushTri(
            surfaceTriangles,
            p00,
            p01,
            p10,
            poly.surface,
            triHasSmooth,
            polySmoothGroup
          );
          if (k + 1 < cols) {
            const p11 = grid[r + 1][k + 1];
            pushTri(
              surfaceTriangles,
              p10,
              p01,
              p11,
              poly.surface,
              triHasSmooth,
              polySmoothGroup
            );
          }
        }
      }
    }

    // Subdivide perimeter edges identically using the exact same cubic edge curve so
    // perimeter skirts & curbs match smooth sloped edges with 0.000 mm gap!
    const subPerim: SampledPolygonVertex[] = [];
    const pCount = taggedPerimeter.length;
    for (let i = 0; i < pCount; i++) {
      const next = (i + 1) % pCount;
      const a = taggedPerimeter[i];
      const b = taggedPerimeter[next];
      for (let s = 0; s < S; s++) {
        const t = s / S;
        subPerim.push({
          ...a,
          x: a.x + (b.x - a.x) * t,
          z: a.z + (b.z - a.z) * t,
          y: heightModel.evalEdgeBezier(i, next, t),
        });
      }
    }
    perimeterForEdges = subPerim;
  } else if (heightModel) {
    // Crisp faceted slopes from interior points (zero unnecessary subdivision)
    const verts = heightModel.verts;
    for (const [ia, ib, ic] of heightModel.tris) {
      const va = verts[ia];
      const vb = verts[ib];
      const vc = verts[ic];
      const p0 = worldVert(va.x, va.z, va.y);
      const p1 = worldVert(vb.x, vb.z, vb.y);
      const p2 = worldVert(vc.x, vc.z, vc.y);
      const isFlat =
        Math.abs(va.y - vb.y) < 1e-4 && Math.abs(vb.y - vc.y) < 1e-4;
      pushTri(surfaceTriangles, p0, p2, p1, poly.surface, isFlat);
    }
  } else {
    const baseTris = triangulatePolygonXZ(sampled);
    for (const [ia, ib, ic] of baseTris) {
      const va = sampled[ia];
      const vb = sampled[ib];
      const vc = sampled[ic];
      const p0 = worldVert(va.x, va.z, va.y);
      const p1 = worldVert(vb.x, vb.z, vb.y);
      const p2 = worldVert(vc.x, vc.z, vc.y);
      pushTri(surfaceTriangles, p0, p2, p1, poly.surface, true);
    }
  }

  // Perimeter skirts and continuous seamless mitered curb rails (per-edge wall & skirt heights!)
  const areaSign = polygonSignedAreaXZ(perimeterForEdges) >= 0 ? 1 : -1;
  const edgeOuts: Array<[number, number]> = [];
  const worldVerts: Vec3Tuple[] = [];
  const edgeWallHeights: number[] = [];
  const edgeSkirtHeights: number[] = [];

  for (let i = 0; i < perimeterForEdges.length; i++) {
    const a = perimeterForEdges[i];
    const b = perimeterForEdges[(i + 1) % perimeterForEdges.length];
    worldVerts.push(worldVert(a.x, a.z, a.y));
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const len = detHypot(ex, ez) || 1;
    edgeOuts.push([(areaSign * ez) / len, (-areaSign * ex) / len]);
    edgeWallHeights.push(a.wallHeightToNext);
    edgeSkirtHeights.push(a.skirtHeightToNext);
  }

  const maxSkirtDepth = edgeSkirtHeights.reduce((acc, h) => Math.max(acc, h), 0);
  const isIslandRock = poly.surface === 'rough' && maxSkirtDepth >= 1.0;

  if (isIslandRock) {
    // Unified island rock: the green rough lawn IS the top surface of the brown
    // coastal cliff, flaring smoothly outward into the ocean with NO separate top-capped
    // cylinder underneath (so deep sculpted bowls never hit a brown rock cap!).
    const n = perimeterForEdges.length;
    const topRing: Vec3Tuple[] = new Array(n);
    const midRing: Vec3Tuple[] = new Array(n);
    const botRing: Vec3Tuple[] = new Array(n);

    for (let i = 0; i < n; i++) {
      const prev = edgeOuts[(i - 1 + n) % n];
      const next = edgeOuts[i];
      let oxDir = prev[0] + next[0];
      let ozDir = prev[1] + next[1];
      const oLen = detHypot(oxDir, ozDir);
      if (oLen > 1e-4) {
        oxDir /= oLen;
        ozDir /= oLen;
        const proj = Math.max(0.65, oxDir * next[0] + ozDir * next[1]);
        const miter = Math.min(1.35, 1 / proj);
        oxDir *= miter;
        ozDir *= miter;
      } else {
        oxDir = next[0];
        ozDir = next[1];
      }

      const vertDepth = Math.max(
        edgeSkirtHeights[(i - 1 + n) % n],
        edgeSkirtHeights[i],
        thickness
      );
      const crag = 1 + 0.14 * detSin(i * 2.3 + 0.5);
      const midFlare = Math.min(0.95, 0.35 + vertDepth * 0.08);
      const botFlare = Math.min(2.35, 1.25 + vertDepth * 0.24);
      const wv = worldVerts[i];
      topRing[i] = [wv[0], wv[1] - 0.002, wv[2]];
      midRing[i] = [
        wv[0] + oxDir * midFlare * crag,
        wv[1] - vertDepth * 0.42,
        wv[2] + ozDir * midFlare * crag,
      ];
      botRing[i] = [
        wv[0] + oxDir * botFlare * crag,
        wv[1] - vertDepth,
        wv[2] + ozDir * botFlare * crag,
      ];
    }

    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      if (edgeSkirtHeights[i] > 0.001) {
        const p0 = worldVerts[i];
        const p1 = worldVerts[next];
        const dx = p1[0] - p0[0];
        const dz = p1[2] - p0[2];
        const flip = dx * edgeOuts[i][1] - dz * edgeOuts[i][0] < 0;
        const a = flip ? next : i;
        const b = flip ? i : next;
        pushQuad(
          skirtTriangles,
          topRing[a],
          midRing[a],
          midRing[b],
          topRing[b],
          'oob',
          false
        );
        pushQuad(
          skirtTriangles,
          midRing[a],
          botRing[a],
          botRing[b],
          midRing[b],
          'oob',
          false
        );
        pushCliffRimStrip(
          cliffEdgeTriangles,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1]
        );
      }
      if (edgeWallHeights[i] > 0.001) {
        const edgeBorderStyle = perimeterForEdges[i].borderStyleToNext;
        const edgeMat: SurfaceMaterialId =
          edgeBorderStyle === 'rock_wall'
            ? 'stone'
            : edgeBorderStyle === 'bumper' &&
                bumperMat === 'stone' &&
                poly.borderStyle === 'rock_wall'
              ? 'wood_bumper'
              : bumperMat;
        pushCurbSegment(
          curbSegments,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          bumperW,
          edgeWallHeights[i],
          edgeMat,
          edgeBorderStyle
        );
      }
    }
    // Solid underside cap connecting across the bottom of the flared island rock ring
    if (poly.bottomCap !== false) {
      const botXZ = botRing.map((v) => ({ x: v[0], z: v[2] }));
      const botTris = triangulatePolygonXZ(botXZ);
      for (const [ia, ib, ic] of botTris) {
        const p0 = botRing[ia];
        const p1 = botRing[ib];
        const p2 = botRing[ic];
        const nrm = computeNormal(p0, p1, p2);
        if (nrm[1] <= 0) {
          pushTri(skirtTriangles, p0, p1, p2, 'oob', false);
        } else {
          pushTri(skirtTriangles, p0, p2, p1, 'oob', false);
        }
      }
    }
  } else {
    for (let i = 0; i < perimeterForEdges.length; i++) {
      const next = (i + 1) % perimeterForEdges.length;
      if (edgeSkirtHeights[i] > 0.001) {
        addEdgeSkirt(
          skirtTriangles,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          edgeSkirtHeights[i]
        );
        // Tall open cliff drop-offs without a bumper rail also get a subtle cliff rim outline
        if (edgeSkirtHeights[i] >= 0.85 && edgeWallHeights[i] <= 0.001) {
          pushCliffRimStrip(
            cliffEdgeTriangles,
            worldVerts[i],
            worldVerts[next],
            edgeOuts[i][0],
            edgeOuts[i][1]
          );
        }
      }
      if (edgeWallHeights[i] > 0.001) {
        const edgeBorderStyle = perimeterForEdges[i].borderStyleToNext;
        const edgeMat: SurfaceMaterialId =
          edgeBorderStyle === 'rock_wall'
            ? 'stone'
            : edgeBorderStyle === 'bumper' &&
                bumperMat === 'stone' &&
                poly.borderStyle === 'rock_wall'
              ? 'wood_bumper'
              : bumperMat;
        pushCurbSegment(
          curbSegments,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          bumperW,
          edgeWallHeights[i],
          edgeMat,
          edgeBorderStyle
        );
      }
    }
    // Solid underside cap at the shortest positive skirt height (longer skirts extend
    // cleanly below as 2-sided walls, while the cap matches sculpted/tilted tops cleanly!).
    if (maxSkirtDepth > 0.001 && poly.bottomCap !== false) {
      let minPosSkirt = Infinity;
      for (const h of edgeSkirtHeights) {
        if (h > 0.001 && h < minPosSkirt) minPosSkirt = h;
      }
      const capDepth = Number.isFinite(minPosSkirt) ? minPosSkirt : thickness;
      if (capDepth > 0.001 && surfaceTriangles.length > 0) {
        for (const tri of surfaceTriangles) {
          if (tri.normal[1] < 0.25) continue;
          pushTri(
            skirtTriangles,
            [tri.a[0], tri.a[1] - capDepth, tri.a[2]],
            [tri.c[0], tri.c[1] - capDepth, tri.c[2]],
            [tri.b[0], tri.b[1] - capDepth, tri.b[2]],
            'oob',
            false
          );
        }
      }
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  if (poly.walkable === false) {
    for (const tri of surfaceTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
    for (const tri of skirtTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
    for (const tri of cliffEdgeTriangles) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
  }

  return { surfaceTriangles, skirtTriangles, curbSegments, cliffEdgeTriangles };
}

function evalSingleNode(x: number, z: number, node: ElevationNode): number {
  const dist = detHypot(x - node.x, z - node.z);
  if (dist >= node.radius || node.radius <= 1e-5) return 0;
  const u = 1 - dist / node.radius;
  const falloff = node.falloff ?? 'smoothstep';
  if (falloff === 'cone') {
    return node.deltaY * u;
  }
  if (falloff === 'flat_top') {
    const clamped = Math.min(1, u * 1.8);
    return node.deltaY * clamped * clamped * (3 - 2 * clamped);
  }
  return node.deltaY * u * u * (3 - 2 * u);
}

/**
 * Evaluates combined sculpt deltaY for either playable course surfaces (`target === 'green'`)
 * or the surrounding island lawn (`target === 'island'`), respecting per-node `affectGreen`
 * and `affectIsland` checkboxes while preserving legacy lower-only bowl behavior when
 * `affectIsland` is undefined.
 */
export function evalElevationForTarget(
  x: number,
  z: number,
  nodes: readonly ElevationNode[],
  target: 'green' | 'island'
): number {
  let dy = 0;
  let legacyLowerDy = 0;
  for (const node of nodes) {
    if (target === 'green') {
      if (node.affectGreen === false) continue;
      dy += evalSingleNode(x, z, node);
    } else {
      const contrib = evalSingleNode(x, z, node);
      if (node.affectIsland === true) {
        dy += contrib;
      } else if (node.affectGreen !== false && contrib < 0) {
        // When sculpting the green downward into a bowl while "Sculpt Island" is unchecked,
        // still auto-depress the island lawn underneath so ground never clips up into the bowl.
        legacyLowerDy += contrib;
      }
    }
  }
  if (target === 'island' && legacyLowerDy < -1e-4) {
    dy += legacyLowerDy * 1.12 - Math.min(0.04, -legacyLowerDy * 0.35);
  }
  return dy;
}

/**
 * Clips a polygon's final sculpted surface triangles against a horizontal basin fill
 * plane `y = fillElevation`:
 *  - For `'ice'`: replaces submerged portions (`y < fillElevation`) with a seamless
 *    dead-flat frozen ice sheet at exact `y = fillElevation` (0.000 mm seam!).
 *  - For `'water'`: keeps the submerged pond floor visible underneath and emits a
 *    flat translucent water hazard surface at exact `y = fillElevation`!
 */
export function applyPolygonBasinFill(
  triangles: readonly PhysicsTriangle[],
  fillMaterial: 'water' | 'ice' | 'lava',
  fillElevation: number
): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = [];
  const eps = 1e-4;

  const clipByY = (
    verts: readonly Vec3Tuple[],
    keepAbove: boolean
  ): Vec3Tuple[] => {
    const res: Vec3Tuple[] = [];
    for (let i = 0; i < verts.length; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      const da = a[1] - fillElevation;
      const db = b[1] - fillElevation;
      const aIn = keepAbove ? da >= -eps : da <= eps;
      if (aIn) res.push(a);
      if ((da > eps && db < -eps) || (da < -eps && db > eps)) {
        const t = da / (da - db);
        res.push([
          a[0] + (b[0] - a[0]) * t,
          fillElevation,
          a[2] + (b[2] - a[2]) * t,
        ]);
      }
    }
    return res;
  };

  for (const t of triangles) {
    if (t.normal[1] <= 0.25) {
      out.push(t);
      continue;
    }
    const minY = Math.min(t.a[1], t.b[1], t.c[1]);
    const maxY = Math.max(t.a[1], t.b[1], t.c[1]);

    // Strictly above basin fill level -> untouched
    if (minY >= fillElevation - eps) {
      out.push(t);
      continue;
    }

    // Strictly below basin fill level
    if (maxY <= fillElevation + eps) {
      if (fillMaterial === 'water' || fillMaterial === 'lava') {
        out.push(t); // keep submerged pond/basin floor underneath water or lava
      }
      pushUpwardGridTri(
        out,
        [t.a[0], fillElevation, t.a[2]],
        [t.b[0], fillElevation, t.b[2]],
        [t.c[0], fillElevation, t.c[2]],
        fillMaterial,
        true
      );
      continue;
    }

    // Straddles `y = fillElevation`: split cleanly along the exact shoreline contour!
    const triVerts: Vec3Tuple[] = [t.a, t.b, t.c];
    if (fillMaterial === 'water' || fillMaterial === 'lava') {
      // Keep original bank/pond floor intact underneath the water or lava plane
      out.push(t);
    } else {
      const above = clipByY(triVerts, true);
      for (let k = 1; k + 1 < above.length; k++) {
        pushUpwardGridTri(
          out,
          above[0],
          above[k],
          above[k + 1],
          t.material,
          Boolean(t.smoothSeam),
          t.boostDirection,
          t.smoothGroup
        );
      }
    }

    const below = clipByY(triVerts, false);
    for (let k = 1; k + 1 < below.length; k++) {
      pushUpwardGridTri(
        out,
        [below[0][0], fillElevation, below[0][2]],
        [below[k][0], fillElevation, below[k][2]],
        [below[k + 1][0], fillElevation, below[k + 1][2]],
        fillMaterial,
        true
      );
    }
  }

  return out;
}

/**
 * Applies hole-wide elevation sculpt nodes cleanly across ALL existing modular
 * pieces, splines, and polygons — respecting per-node `affectGreen` & `affectIsland`
 * targets and automatically remeshing planar regions onto a regular grid!
 */
export function applyHoleElevationSculpt(
  ownerTriangles: Map<string, PhysicsTriangle[]>,
  ownerSkirts: Map<string, PhysicsTriangle[]>,
  curbs: CurbSegment[],
  nodes: readonly ElevationNode[]
): CurbSegment[] {
  if (nodes.length === 0) return curbs;

  const overlapsTargetNode = (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    target: 'green' | 'island'
  ): boolean => {
    for (const n of nodes) {
      if (target === 'green') {
        if (n.affectGreen === false) continue;
      } else {
        if (
          n.affectIsland !== true &&
          (n.affectGreen === false || n.deltaY >= -1e-4)
        ) {
          continue;
        }
      }
      if (
        maxX >= n.x - n.radius &&
        minX <= n.x + n.radius &&
        maxZ >= n.z - n.radius &&
        minZ <= n.z + n.radius
      ) {
        return true;
      }
    }
    return false;
  };

  const spacing = 0.36;
  const roughOwnerIds = new Set<string>();

  for (const [ownerId, tris] of ownerTriangles.entries()) {
    // Partition into playable upward-facing triangles vs non-playable/vertical triangles
    const playableTris: PhysicsTriangle[] = [];
    const otherTris: PhysicsTriangle[] = [];
    let pMinX = Infinity;
    let pMaxX = -Infinity;
    let pMinZ = Infinity;
    let pMaxZ = -Infinity;
    let isRoughOwner = false;

    for (const t of tris) {
      if (t.material === 'rough' || t.material === 'oob') {
        isRoughOwner = true;
        roughOwnerIds.add(ownerId);
      }
      const isPlayableTop =
        t.normal[1] > 0.35 &&
        t.material !== 'wood_bumper' &&
        t.material !== 'stone';
      if (isPlayableTop) {
        playableTris.push(t);
        pMinX = Math.min(pMinX, t.a[0], t.b[0], t.c[0]);
        pMaxX = Math.max(pMaxX, t.a[0], t.b[0], t.c[0]);
        pMinZ = Math.min(pMinZ, t.a[2], t.b[2], t.c[2]);
        pMaxZ = Math.max(pMaxZ, t.a[2], t.b[2], t.c[2]);
      } else {
        otherTris.push(t);
      }
    }

    const ownerTarget: 'green' | 'island' = isRoughOwner ? 'island' : 'green';
    if (
      playableTris.length === 0 ||
      !overlapsTargetNode(pMinX, pMaxX, pMinZ, pMaxZ, ownerTarget)
    ) {
      continue;
    }

    // Fast, ripple-free path: if this owner's playable surface is a single planar
    // region (all polygons, green pads, straight/curve/ramp pieces, island lawns),
    // remesh it onto a regular alternating-diagonal grid BEFORE displacing heights!
    const planar = extractPlanarBoundaryLoop(playableTris);
    if (planar) {
      const remeshed = remeshPolygonOnRegularGrid(
        planar.loop,
        (x, z, baseY) => [
          x,
          baseY + evalElevationForTarget(x, z, nodes, ownerTarget),
          z,
        ],
        planar.material,
        {
          spacing: isRoughOwner ? 0.52 : spacing,
          maxCells: isRoughOwner ? 1200 : 1800,
          smoothSeam: true,
          smoothGroup: `elev:${ownerId}`,
          boostDirection: planar.boostDirection,
          forcedBasePlane: planar.plane,
        }
      );
      if (remeshed.triangles.length > 0) {
        ownerTriangles.set(ownerId, [...otherTris, ...remeshed.triangles]);
        continue;
      }
    }

    // Fallback for non-planar meshes (e.g. curved/banked splines, which already have
    // regular width-subdivided alternating-diagonal grids!)
    const out: PhysicsTriangle[] = [...otherTris];
    for (const t of playableTris) {
      const minX = Math.min(t.a[0], t.b[0], t.c[0]);
      const maxX = Math.max(t.a[0], t.b[0], t.c[0]);
      const minZ = Math.min(t.a[2], t.b[2], t.c[2]);
      const maxZ = Math.max(t.a[2], t.b[2], t.c[2]);

      const isGroundBackdrop = t.material === 'rough' || t.material === 'oob';
      const triTarget: 'green' | 'island' = isGroundBackdrop
        ? 'island'
        : 'green';
      if (!overlapsTargetNode(minX, maxX, minZ, maxZ, triTarget)) {
        out.push(t);
        continue;
      }

      const evalDeltaForTri = (x: number, z: number): number =>
        evalElevationForTarget(x, z, nodes, triTarget);

      const edgeMax = Math.max(
        detHypot(t.b[0] - t.a[0], t.b[2] - t.a[2]),
        detHypot(t.c[0] - t.b[0], t.c[2] - t.b[2]),
        detHypot(t.a[0] - t.c[0], t.a[2] - t.c[2])
      );
      const maxSteps = isGroundBackdrop ? 32 : 12;
      const steps =
        edgeMax > 0.55
          ? Math.max(1, Math.min(maxSteps, Math.ceil(edgeMax / spacing)))
          : 1;
      if (steps === 1) {
        const na: Vec3Tuple = [
          t.a[0],
          t.a[1] + evalDeltaForTri(t.a[0], t.a[2]),
          t.a[2],
        ];
        const nb: Vec3Tuple = [
          t.b[0],
          t.b[1] + evalDeltaForTri(t.b[0], t.b[2]),
          t.b[2],
        ];
        const nc: Vec3Tuple = [
          t.c[0],
          t.c[1] + evalDeltaForTri(t.c[0], t.c[2]),
          t.c[2],
        ];
        pushTri(
          out,
          na,
          nb,
          nc,
          t.material,
          Boolean(t.smoothSeam),
          t.smoothGroup ?? `elev:${ownerId}`
        );
        if (t.boostDirection) {
          out[out.length - 1].boostDirection = t.boostDirection;
        }
        continue;
      }

      const grid: Vec3Tuple[][] = [];
      for (let r = 0; r <= steps; r++) {
        const row: Vec3Tuple[] = [];
        for (let c = 0; c <= steps - r; c++) {
          const u = r / steps;
          const v = c / steps;
          const w = 1 - u - v;
          const x = t.a[0] * w + t.b[0] * u + t.c[0] * v;
          const y = t.a[1] * w + t.b[1] * u + t.c[1] * v;
          const z = t.a[2] * w + t.b[2] * u + t.c[2] * v;
          row.push([x, y + evalDeltaForTri(x, z), z]);
        }
        grid.push(row);
      }

      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < steps - r; c++) {
          const p00 = grid[r][c];
          const p10 = grid[r + 1][c];
          const p01 = grid[r][c + 1];
          const idx1 = out.length;
          pushTri(out, p00, p10, p01, t.material, true);
          if (t.boostDirection && out[idx1]) {
            out[idx1].boostDirection = t.boostDirection;
          }
          if (c + 1 < steps - r) {
            const p11 = grid[r + 1][c + 1];
            const idx2 = out.length;
            pushTri(out, p10, p11, p01, t.material, true);
            if (t.boostDirection && out[idx2]) {
              out[idx2].boostDirection = t.boostDirection;
            }
          }
        }
      }
    }
    ownerTriangles.set(ownerId, out);
  }

  // Subdivide and sculpt side skirts overlapping any sculpt node so long piece/island
  // skirts hug BOTH raised mounds and lowered bowls with zero hovering brown walls!
  for (const [ownerId, skirts] of ownerSkirts.entries()) {
    const isRough = roughOwnerIds.has(ownerId);
    const skirtTarget: 'green' | 'island' = isRough ? 'island' : 'green';
    const nextSkirts: PhysicsTriangle[] = [];
    for (const s of skirts) {
      const minX = Math.min(s.a[0], s.b[0], s.c[0]);
      const maxX = Math.max(s.a[0], s.b[0], s.c[0]);
      const minZ = Math.min(s.a[2], s.b[2], s.c[2]);
      const maxZ = Math.max(s.a[2], s.b[2], s.c[2]);
      if (!overlapsTargetNode(minX, maxX, minZ, maxZ, skirtTarget)) {
        nextSkirts.push(s);
        continue;
      }

      const minY = Math.min(s.a[1], s.b[1], s.c[1]);
      const maxY = Math.max(s.a[1], s.b[1], s.c[1]);
      const ySpan = Math.max(1e-4, maxY - minY);
      const isBottomCap = s.normal[1] < -0.45;

      const adjustVert = (x: number, y: number, z: number): Vec3Tuple => {
        const rawDy = evalElevationForTarget(x, z, nodes, skirtTarget);
        const tTop = isBottomCap
          ? 0
          : Math.max(0, Math.min(1, (y - minY) / ySpan));
        const dy = isRough
          ? tTop * rawDy
          : tTop * rawDy + (1 - tTop) * Math.min(0, rawDy);
        return [x, y + dy, z];
      };

      const edgeXZ = Math.max(
        detHypot(s.b[0] - s.a[0], s.b[2] - s.a[2]),
        detHypot(s.c[0] - s.b[0], s.c[2] - s.b[2]),
        detHypot(s.a[0] - s.c[0], s.a[2] - s.c[2])
      );
      const steps = Math.max(1, Math.min(20, Math.ceil(edgeXZ / 0.36)));
      if (steps === 1) {
        pushTri(
          nextSkirts,
          adjustVert(s.a[0], s.a[1], s.a[2]),
          adjustVert(s.b[0], s.b[1], s.b[2]),
          adjustVert(s.c[0], s.c[1], s.c[2]),
          s.material,
          false
        );
        continue;
      }

      const grid: Vec3Tuple[][] = [];
      for (let r = 0; r <= steps; r++) {
        const row: Vec3Tuple[] = [];
        for (let c = 0; c <= steps - r; c++) {
          const u = r / steps;
          const v = c / steps;
          const w = 1 - u - v;
          const x = s.a[0] * w + s.b[0] * u + s.c[0] * v;
          const y = s.a[1] * w + s.b[1] * u + s.c[1] * v;
          const z = s.a[2] * w + s.b[2] * u + s.c[2] * v;
          row.push(adjustVert(x, y, z));
        }
        grid.push(row);
      }

      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < steps - r; c++) {
          const p00 = grid[r][c];
          const p10 = grid[r + 1][c];
          const p01 = grid[r][c + 1];
          pushTri(nextSkirts, p00, p10, p01, s.material, false);
          if (c + 1 < steps - r) {
            const p11 = grid[r + 1][c + 1];
            pushTri(nextSkirts, p10, p11, p01, s.material, false);
          }
        }
      }
    }
    ownerSkirts.set(ownerId, nextSkirts);
  }

  // Subdivide and lift/lower curb rails overlapping any green-targeting sculpt node so rails hug hills smoothly
  const nextCurbs: CurbSegment[] = [];
  for (const seg of curbs) {
    const minX = Math.min(seg.p0[0], seg.p1[0]);
    const maxX = Math.max(seg.p0[0], seg.p1[0]);
    const minZ = Math.min(seg.p0[2], seg.p1[2]);
    const maxZ = Math.max(seg.p0[2], seg.p1[2]);
    if (!overlapsTargetNode(minX, maxX, minZ, maxZ, 'green')) {
      nextCurbs.push(seg);
      continue;
    }
    const len = detHypot(seg.p1[0] - seg.p0[0], seg.p1[2] - seg.p0[2]);
    const parts = Math.max(1, Math.min(16, Math.ceil(len / 0.36)));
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
        p0: [ax, ay + evalElevationForTarget(ax, az, nodes, 'green'), az],
        p1: [bx, by + evalElevationForTarget(bx, bz, nodes, 'green'), bz],
      });
    }
  }
  return nextCurbs;
}

/**
 * Samples a `BumperPath` (`line` or Catmull-Rom `spline`) into consecutive 3D centerline points.
 */
export function sampleBumperPathPoints(bumper: BumperPath): Vec3Tuple[] {
  const raw = bumper.points;
  if (raw.length < 2) return [];

  if (bumper.kind === 'line' || raw.length === 2) {
    const out: Vec3Tuple[] = [];
    for (const p of raw) {
      const prev = out[out.length - 1];
      if (
        !prev ||
        detHypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 1e-4
      ) {
        out.push([p[0], p[1], p[2]]);
      }
    }
    return out;
  }

  const closed = Boolean(bumper.closed) && raw.length >= 3;
  const steps = Math.max(4, Math.min(28, bumper.samplesPerSegment ?? 12));
  const n = raw.length;
  const segCount = closed ? n : n - 1;
  const out: Vec3Tuple[] = [];

  for (let s = 0; s < segCount; s++) {
    const i0 = closed ? (s - 1 + n) % n : Math.max(0, s - 1);
    const i1 = s;
    const i2 = closed ? (s + 1) % n : Math.min(n - 1, s + 1);
    const i3 = closed ? (s + 2) % n : Math.min(n - 1, s + 2);
    const p0 = raw[i0];
    const p1 = raw[i1];
    const p2 = raw[i2];
    const p3 = raw[i3];

    const startStep = s === 0 ? 0 : 1;
    const endStep = closed && s === segCount - 1 ? steps - 1 : steps;
    for (let k = startStep; k <= endStep; k++) {
      const t = k / steps;
      const pt: Vec3Tuple = [
        catmullRom(p0[0], p1[0], p2[0], p3[0], t),
        catmullRom(p0[1], p1[1], p2[1], p3[1], t),
        catmullRom(p0[2], p1[2], p2[2], p3[2], t),
      ];
      const prev = out[out.length - 1];
      if (
        !prev ||
        detHypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 1e-4
      ) {
        out.push(pt);
      }
    }
  }
  return out;
}

function extrudeCenteredMiteredWall(
  surfaceTriangles: PhysicsTriangle[],
  pts: Vec3Tuple[],
  closed: boolean,
  width: number,
  height: number,
  material: SurfaceMaterialId
): void {
  const n = pts.length;
  if (n < 2 || (closed && n < 3)) return;
  const segCount = closed ? n : n - 1;
  const halfW = width * 0.5;

  // Compute left-hand XZ unit normal `(dz, -dx) / len` for every segment
  const segLefts: Array<[number, number]> = [];
  for (let s = 0; s < segCount; s++) {
    const a = pts[s];
    const b = pts[(s + 1) % n];
    const dx = b[0] - a[0];
    const dz = b[2] - a[2];
    const len = detHypot(dx, dz) || 1;
    segLefts.push([dz / len, -dx / len]);
  }

  const maxMiter = halfW * 2.2;
  const leftPts: Vec3Tuple[] = new Array(n);
  const rightPts: Vec3Tuple[] = new Array(n);

  for (let i = 0; i < n; i++) {
    let lx: number;
    let lz: number;
    if (!closed && i === 0) {
      lx = segLefts[0][0] * halfW;
      lz = segLefts[0][1] * halfW;
    } else if (!closed && i === n - 1) {
      lx = segLefts[segCount - 1][0] * halfW;
      lz = segLefts[segCount - 1][1] * halfW;
    } else {
      const prev = segLefts[(i - 1 + segCount) % segCount];
      const next = segLefts[i % segCount];
      const dot = prev[0] * next[0] + prev[1] * next[1];
      if (dot > 0.9998) {
        lx = next[0] * halfW;
        lz = next[1] * halfW;
      } else {
        const denom = Math.max(0.28, 1 + dot);
        const mx = ((prev[0] + next[0]) * halfW) / denom;
        const mz = ((prev[1] + next[1]) * halfW) / denom;
        const mLen = detHypot(mx, mz);
        if (mLen > maxMiter) {
          const sc = maxMiter / mLen;
          lx = mx * sc;
          lz = mz * sc;
        } else {
          lx = mx;
          lz = mz;
        }
      }
    }
    leftPts[i] = [pts[i][0] + lx, pts[i][1], pts[i][2] + lz];
    rightPts[i] = [pts[i][0] - lx, pts[i][1], pts[i][2] - lz];
  }

  const startIdx = surfaceTriangles.length;
  for (let s = 0; s < segCount; s++) {
    const i = s;
    const j = (s + 1) % n;
    const l0b = leftPts[i];
    const l1b = leftPts[j];
    const r0b = rightPts[i];
    const r1b = rightPts[j];

    const l0t: Vec3Tuple = [l0b[0], l0b[1] + height, l0b[2]];
    const l1t: Vec3Tuple = [l1b[0], l1b[1] + height, l1b[2]];
    const r0t: Vec3Tuple = [r0b[0], r0b[1] + height, r0b[2]];
    const r1t: Vec3Tuple = [r1b[0], r1b[1] + height, r1b[2]];

    // Left wall face
    pushQuad(surfaceTriangles, l0b, l0t, l1t, l1b, material, false);
    // Top face (+Y)
    pushQuad(surfaceTriangles, l0t, r0t, r1t, l1t, material, false);
    // Right wall face
    pushQuad(surfaceTriangles, r0b, r1b, r1t, r0t, material, false);
    // Bottom face (-Y) for underside solidity & green-level walkable support
    pushQuad(surfaceTriangles, l0b, l1b, r1b, r0b, material, false);
  }

  if (!closed) {
    const l0b = leftPts[0];
    const r0b = rightPts[0];
    pushQuad(
      surfaceTriangles,
      r0b,
      [r0b[0], r0b[1] + height, r0b[2]],
      [l0b[0], l0b[1] + height, l0b[2]],
      l0b,
      material,
      false
    );

    const last = n - 1;
    const l1b = leftPts[last];
    const r1b = rightPts[last];
    pushQuad(
      surfaceTriangles,
      l1b,
      [l1b[0], l1b[1] + height, l1b[2]],
      [r1b[0], r1b[1] + height, r1b[2]],
      r1b,
      material,
      false
    );
  }
  for (let k = startIdx; k < surfaceTriangles.length; k++) {
    const tri = surfaceTriangles[k];
    if (tri.normal[1] < -0.45) {
      tri.walkableBase = true;
    } else {
      tri.nonWalkable = true;
    }
  }
}

/**
 * Compiles all standalone line-segment and curved-spline bumper walls, automatically
 * welding & mitering any bumper chains whose endpoints meet within `snapEps` (regardless
 * of drawing direction!) into seamless, watertight 3D mitered rails.
 */
export function buildAutoJoinedBumpers(
  surfaceTriangles: PhysicsTriangle[],
  bumpers: readonly BumperPath[],
  snapEps = 0.06
): { joinedChainCount: number } {
  if (bumpers.length === 0) return { joinedChainCount: 0 };

  interface Chain {
    ownerId: string;
    points: Vec3Tuple[];
    closed: boolean;
    width: number;
    height: number;
    material: SurfaceMaterialId;
    nonWalkable: boolean;
    color?: string;
  }

  const groups = new Map<string, Chain[]>();
  for (const b of bumpers) {
    const pts = sampleBumperPathPoints(b);
    if (pts.length < 2) continue;
    const material = b.material ?? 'wood_bumper';
    const width = Math.max(0.06, b.width ?? 0.11);
    const height = Math.max(0.06, b.height ?? 0.13);
    const nonWalkable = b.walkable === false;
    const color = b.color ?? '';
    const key = `${material}|${width.toFixed(3)}|${height.toFixed(3)}|${nonWalkable ? 1 : 0}|${color}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({
      ownerId: b.id,
      points: pts,
      closed: Boolean(b.closed) && pts.length >= 3,
      width,
      height,
      material,
      nonWalkable,
      ...(b.color ? { color: b.color } : {}),
    });
  }

  const distSq = (a: Vec3Tuple, b: Vec3Tuple): number => {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    const dz = a[2] - b[2];
    return dx * dx + dy * dy + dz * dz;
  };
  const avgPt = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [
    (a[0] + b[0]) * 0.5,
    (a[1] + b[1]) * 0.5,
    (a[2] + b[2]) * 0.5,
  ];

  const epsSq = snapEps * snapEps;
  let joinedChainCount = 0;

  for (const chains of groups.values()) {
    // Greedily merge any two open chains whose endpoints meet within snapEps
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < chains.length && !merged; i++) {
        const a = chains[i];
        if (a.closed) continue;
        for (let j = i + 1; j < chains.length && !merged; j++) {
          const b = chains[j];
          if (b.closed) continue;

          const aStart = a.points[0];
          const aEnd = a.points[a.points.length - 1];
          const bStart = b.points[0];
          const bEnd = b.points[b.points.length - 1];

          if (distSq(aEnd, bStart) <= epsSq) {
            a.points[a.points.length - 1] = avgPt(aEnd, bStart);
            a.points.push(...b.points.slice(1));
            chains.splice(j, 1);
            merged = true;
          } else if (distSq(aEnd, bEnd) <= epsSq) {
            const rev = [...b.points].reverse();
            a.points[a.points.length - 1] = avgPt(aEnd, rev[0]);
            a.points.push(...rev.slice(1));
            chains.splice(j, 1);
            merged = true;
          } else if (distSq(aStart, bEnd) <= epsSq) {
            const mid = avgPt(aStart, bEnd);
            a.points = [...b.points.slice(0, -1), mid, ...a.points.slice(1)];
            chains.splice(j, 1);
            merged = true;
          } else if (distSq(aStart, bStart) <= epsSq) {
            const rev = [...b.points].reverse();
            const mid = avgPt(aStart, rev[rev.length - 1]);
            a.points = [...rev.slice(0, -1), mid, ...a.points.slice(1)];
            chains.splice(j, 1);
            merged = true;
          }
        }
      }
    }

    for (const ch of chains) {
      // Auto-close loop if an open chain's endpoints meet
      if (
        !ch.closed &&
        ch.points.length >= 4 &&
        distSq(ch.points[0], ch.points[ch.points.length - 1]) <= epsSq
      ) {
        ch.points[0] = avgPt(ch.points[0], ch.points[ch.points.length - 1]);
        ch.points.pop();
        ch.closed = true;
      }
      const startTri = surfaceTriangles.length;
      extrudeCenteredMiteredWall(
        surfaceTriangles,
        ch.points,
        ch.closed,
        ch.width,
        ch.height,
        ch.material
      );
      for (let k = startTri; k < surfaceTriangles.length; k++) {
        surfaceTriangles[k].ownerRef = { kind: 'bumper', id: ch.ownerId };
        if (ch.color) {
          surfaceTriangles[k].customColor = ch.color;
        }
        if (ch.nonWalkable) {
          surfaceTriangles[k].nonWalkable = true;
          surfaceTriangles[k].walkableBase = false;
        }
      }
      joinedChainCount++;
    }
  }

  return { joinedChainCount };
}

export interface WalkwayEndpointRay {
  ownerId: string;
  end: 'start' | 'end';
  position: Vec3Tuple;
  outDir: [number, number];
  width: number;
}

export interface WalkwayConnectorBuildOptions {
  /** Terrain height sampler returning the highest ground surface <= maxY at (x, z) */
  sampleGroundY?: (x: number, z: number, maxY: number) => number | null;
  /** Fallback floor Y for support pilings over open water (default: -3.6) */
  defaultSupportFloorY?: number;
  /** Adjacent walkway connector sockets and walkway spline endpoint portals */
  portals?: readonly WalkwayConnectorPortal[];
  /** Sampled walkway spline centerline segments for mid-span walkway intersections */
  walkwaySegments?: ReadonlyArray<{ a: Vec3Tuple; b: Vec3Tuple; halfW: number }>;
  /** Open walkway spline endpoint rays that may auto-extend onto this connector */
  walkwayEndpointRays?: readonly WalkwayEndpointRay[];
}

export interface BuiltWalkwayConnectorGeometry {
  surfaceTriangles: PhysicsTriangle[];
  openSides: Array<'north' | 'south' | 'east' | 'west'>;
  deckY: number;
  region: WalkwayConnectorRegion;
  miterJoins: WalkwayMiterJoin[];
}

/**
 * Builds a terrain-aware square pedestrian Walkway Connector (`kind: 'walkway_connector'`)
 * with matching timber deck, contour-fitted cliff/shape auto-extension aprons, exact
 * mitered corner extension & cut-back for angled walkway joins, automatic waist-high
 * railings on exposed edges, and ground-seated support pillars + cross-braces.
 */
export function buildWalkwayConnectorGeometry(
  piece: ModularPieceInstance,
  options: WalkwayConnectorBuildOptions = {}
): BuiltWalkwayConnectorGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const deckMat: SurfaceMaterialId = piece.surface ?? 'wood_bumper';
  const railMat: SurfaceMaterialId = piece.bumperMaterial ?? 'wood_bumper';
  const useSupports = piece.walkwaySupports !== false;
  const useRailings = piece.walkwayRailings !== false;
  const sampleGroundY = options.sampleGroundY;
  const fallbackFloorY = options.defaultSupportFloorY ?? -3.6;
  const portals = options.portals ?? [];
  const walkwaySegments = options.walkwaySegments ?? [];
  const walkwayEndpointRays = options.walkwayEndpointRays ?? [];

  const width = Math.max(0.5, piece.width ?? 1.35);
  const length = Math.max(0.5, piece.length ?? width);
  const hw = width * 0.5;
  const hl = length * 0.5;
  const deckThick = 0.14;
  const railTopH = 0.88;
  const railMidH = 0.48;

  const yawRad = (piece.yawDeg * Math.PI) / 180;
  const cosY = detCos(yawRad);
  const sinY = detSin(yawRad);
  const [ox, rawY, oz] = piece.position;

  // Lift by +1.4 cm ONLY if resting dead-flush on flat terrain at the center to prevent z-fighting
  let deckY = rawY;
  if (sampleGroundY) {
    const centerG = sampleGroundY(ox, oz, rawY + 0.04);
    if (centerG !== null && Math.abs(centerG - rawY) <= 0.015) {
      deckY = centerG + 0.014;
    }
  }

  const toWorld = (lx: number, ly: number, lz: number): Vec3Tuple => [
    ox + lx * cosY + lz * sinY,
    deckY + ly,
    oz - lx * sinY + lz * cosY,
  ];
  const toWorldDir = (lx: number, lz: number): [number, number] => [
    lx * cosY + lz * sinY,
    -lx * sinY + lz * cosY,
  ];

  // Initial 4 corners in top deck plane (may be miter-adjusted below for angled walkway joins!)
  const corners: Vec3Tuple[] = [
    toWorld(-hw, 0, -hl), // 0: NW
    toWorld(hw, 0, -hl), // 1: NE
    toWorld(hw, 0, hl), // 2: SE
    toWorld(-hw, 0, hl), // 3: SW
  ];
  const cornerNeedsPost = [false, false, false, false];

  type SideName = 'north' | 'south' | 'east' | 'west';

  interface SideDef {
    name: SideName;
    cA: number;
    cB: number;
    mid: Vec3Tuple;
    out: [number, number];
    span: number;
    perpSpan: number;
    override: boolean | undefined;
  }

  const sides: SideDef[] = [
    {
      name: 'north',
      cA: 0,
      cB: 1,
      mid: toWorld(0, 0, -hl),
      out: toWorldDir(0, -1),
      span: width,
      perpSpan: length,
      override: piece.bumperFront,
    },
    {
      name: 'east',
      cA: 1,
      cB: 2,
      mid: toWorld(hw, 0, 0),
      out: toWorldDir(1, 0),
      span: length,
      perpSpan: width,
      override: piece.bumperRight,
    },
    {
      name: 'south',
      cA: 2,
      cB: 3,
      mid: toWorld(0, 0, hl),
      out: toWorldDir(0, 1),
      span: width,
      perpSpan: length,
      override: piece.bumperBack,
    },
    {
      name: 'west',
      cA: 3,
      cB: 0,
      mid: toWorld(-hw, 0, 0),
      out: toWorldDir(-1, 0),
      span: length,
      perpSpan: width,
      override: piece.bumperLeft,
    },
  ];

  const distPointToSegXZ = (
    px: number,
    pz: number,
    a: Vec3Tuple,
    b: Vec3Tuple
  ): { dist: number; y: number; t: number } => {
    const abx = b[0] - a[0];
    const abz = b[2] - a[2];
    const lenSq = abx * abx + abz * abz;
    const t =
      lenSq > 1e-8
        ? Math.max(0, Math.min(1, ((px - a[0]) * abx + (pz - a[2]) * abz) / lenSq))
        : 0;
    const cx = a[0] + abx * t;
    const cz = a[2] + abz * t;
    const cy = a[1] + (b[1] - a[1]) * t;
    return { dist: detHypot(px - cx, pz - cz), y: cy, t };
  };

  const segIntersectsSideXZ = (
    a: Vec3Tuple,
    b: Vec3Tuple,
    pA: Vec3Tuple,
    pB: Vec3Tuple,
    strictInterior = false
  ): boolean => {
    const rx = b[0] - a[0];
    const rz = b[2] - a[2];
    const sx = pB[0] - pA[0];
    const sz = pB[2] - pA[2];
    const denom = rx * sz - rz * sx;
    if (Math.abs(denom) > 1e-6) {
      const qpx = pA[0] - a[0];
      const qpz = pA[2] - a[2];
      const t = (qpx * sz - qpz * sx) / denom;
      const u = (qpx * rz - qpz * rx) / denom;
      const tMin = strictInterior ? 0.02 : -0.05;
      const tMax = strictInterior ? 0.98 : 1.05;
      if (t >= tMin && t <= tMax && u >= -0.08 && u <= 1.08) {
        const hitY = a[1] + (b[1] - a[1]) * Math.max(0, Math.min(1, t));
        if (Math.abs(hitY - deckY) <= 0.45) return true;
      }
    }
    return false;
  };

  // Match each open walkway endpoint ray to AT MOST ONE entry side of the connector
  // (requiring the ray to enter INTO the side: dot(ray.outDir, side.out) < -0.15,
  // so an angled ray starting on South can NEVER falsely hit and open the East face!).
  const matchedRayBySide: Array<WalkwayEndpointRay | null> = [
    null,
    null,
    null,
    null,
  ];
  const matchedRayIds = new Set<string>();
  for (const ray of walkwayEndpointRays) {
    if (Math.abs(ray.position[1] - deckY) > 0.48) continue;
    let bestSide = -1;
    let bestScore = Infinity;
    for (let si = 0; si < sides.length; si++) {
      const s = sides[si];
      const dotInto = ray.outDir[0] * s.out[0] + ray.outDir[1] * s.out[1];
      if (dotInto >= -0.15) continue;
      const pA = corners[s.cA];
      const pB = corners[s.cB];

      // 1. Direct touch/snap right onto this side
      const prox = distPointToSegXZ(ray.position[0], ray.position[2], pA, pB);
      if (prox.dist <= 0.32 && prox.t >= -0.05 && prox.t <= 1.05) {
        if (prox.dist < bestScore) {
          bestScore = prox.dist;
          bestSide = si;
        }
        continue;
      }

      // 2. Approaching ray hitting this entry side within 1.85 m
      const sx = pB[0] - pA[0];
      const sz = pB[2] - pA[2];
      const denom = ray.outDir[0] * sz - ray.outDir[1] * sx;
      if (Math.abs(denom) < 1e-6) continue;
      const qpx = pA[0] - ray.position[0];
      const qpz = pA[2] - ray.position[2];
      const t = (qpx * sz - qpz * sx) / denom;
      const u = (qpx * ray.outDir[1] - qpz * ray.outDir[0]) / denom;
      if (t >= -0.05 && t <= 1.85 && u >= -0.1 && u <= 1.1) {
        const score = Math.max(0, t) + 0.01;
        if (score < bestScore) {
          bestScore = score;
          bestSide = si;
        }
      }
    }
    if (bestSide >= 0 && !matchedRayBySide[bestSide]) {
      matchedRayBySide[bestSide] = ray;
      matchedRayIds.add(`${ray.ownerId}:${ray.end}`);
    }
  }

  const rayHitsFlankXZ = (
    ray: WalkwayEndpointRay,
    pA: Vec3Tuple,
    pB: Vec3Tuple,
    flankOut: [number, number],
    maxDist: number
  ): boolean => {
    if (matchedRayIds.has(`${ray.ownerId}:${ray.end}`)) return false;
    if (Math.abs(ray.position[1] - deckY) > 0.48) return false;
    const dotInto = ray.outDir[0] * flankOut[0] + ray.outDir[1] * flankOut[1];
    if (dotInto >= -0.15) return false;
    const sx = pB[0] - pA[0];
    const sz = pB[2] - pA[2];
    const denom = ray.outDir[0] * sz - ray.outDir[1] * sx;
    if (Math.abs(denom) < 1e-6) return false;
    const qpx = pA[0] - ray.position[0];
    const qpz = pA[2] - ray.position[2];
    const t = (qpx * sz - qpz * sx) / denom;
    const u = (qpx * ray.outDir[1] - qpz * ray.outDir[0]) / denom;
    return t >= -0.1 && t <= maxDist && u >= -0.1 && u <= 1.1;
  };

  interface AutoExtendApron {
    sideIdx: number;
    pA: Vec3Tuple;
    pB: Vec3Tuple;
    farA: Vec3Tuple;
    farB: Vec3Tuple;
    reachA: number;
    reachB: number;
    maxReach: number;
    nearPts: Vec3Tuple[];
    farPts: Vec3Tuple[];
    out: [number, number];
  }

  const extBySide: Record<SideName, number> = {
    north: 0,
    south: 0,
    east: 0,
    west: 0,
  };
  const sideAutoConnected = [false, false, false, false];
  const sideGroundConnected = [false, false, false, false];
  const aprons: AutoExtendApron[] = [];

  for (let si = 0; si < sides.length; si++) {
    const s = sides[si];
    const pA = corners[s.cA];
    const pB = corners[s.cB];

    // 1. Matched approaching/snapped walkway endpoint ray
    if (matchedRayBySide[si]) {
      sideAutoConnected[si] = true;
      continue;
    }

    // 2. Adjacent walkway connector portal (or direct spline portal passed by callers)
    let hasHubPortal = false;
    for (const p of portals) {
      if (p.ownerId === piece.id) continue;
      if (Math.abs(p.position[1] - deckY) > 0.36) continue;
      const d = detHypot(p.position[0] - s.mid[0], p.position[2] - s.mid[2]);
      if (d <= 0.44) {
        const dot = p.outDir[0] * s.out[0] + p.outDir[1] * s.out[1];
        const maxDot = p.side === 'start' || p.side === 'end' ? -0.15 : 0.25;
        if (dot <= maxDot) {
          hasHubPortal = true;
          break;
        }
      }
    }
    if (hasHubPortal) {
      sideAutoConnected[si] = true;
      continue;
    }

    // 3. Pass-through walkway centerline strictly crossing this side
    let hasPassThrough = false;
    for (const seg of walkwaySegments) {
      if (segIntersectsSideXZ(seg.a, seg.b, pA, pB, true)) {
        hasPassThrough = true;
        break;
      }
    }
    if (hasPassThrough) {
      sideAutoConnected[si] = true;
      continue;
    }

    // 4. Terrain / cliff contour along this side (auto-docking up to 1.45 m!)
    if (sampleGroundY && s.override !== true) {
      const strips = 4;
      const maxSearch = 1.45;
      const nearPts: Vec3Tuple[] = [];
      const rawReaches: Array<number | null> = [];
      const rawYs: number[] = [];
      let hitCount = 0;
      let centerHit = false;

      for (let k = 0; k <= strips; k++) {
        const u = k / strips;
        const nx = pA[0] + (pB[0] - pA[0]) * u;
        const nz = pA[2] + (pB[2] - pA[2]) * u;
        nearPts.push([nx, deckY, nz]);

        const g0 = sampleGroundY(nx, nz, deckY + 0.38);
        if (g0 !== null && deckY - g0 <= 0.34 && deckY - g0 >= -0.36) {
          rawReaches.push(0.04);
          rawYs.push(deckY);
          hitCount++;
          if (k === strips / 2) centerHit = true;
          continue;
        }

        let hitD = -1;
        let hitG = deckY;
        const step = 0.12;
        for (let d = step; d <= maxSearch; d += step) {
          const g = sampleGroundY(
            nx + s.out[0] * d,
            nz + s.out[1] * d,
            deckY + 0.38
          );
          if (g !== null && deckY - g <= 0.34 && deckY - g >= -0.36) {
            hitD = d;
            hitG = g;
            break;
          }
        }
        if (hitD > 0) {
          let lo = Math.max(0, hitD - step);
          let hi = hitD;
          for (let iter = 0; iter < 6; iter++) {
            const mid = (lo + hi) * 0.5;
            const g = sampleGroundY(
              nx + s.out[0] * mid,
              nz + s.out[1] * mid,
              deckY + 0.38
            );
            if (g !== null && deckY - g <= 0.34 && deckY - g >= -0.36) {
              hi = mid;
              hitG = g;
            } else {
              lo = mid;
            }
          }
          rawReaches.push(hi + 0.04);
          rawYs.push(hitG + 0.014);
          hitCount++;
          if (k === strips / 2) centerHit = true;
        } else {
          rawReaches.push(null);
          rawYs.push(deckY);
        }
      }

      if (centerHit || hitCount >= 2) {
        sideAutoConnected[si] = true;
        sideGroundConnected[si] = true;
        const reaches = rawReaches.map((r, idx) => {
          if (r !== null) return r;
          let best = 0.04;
          let bestDist = Infinity;
          for (let m = 0; m < rawReaches.length; m++) {
            if (rawReaches[m] !== null && Math.abs(m - idx) < bestDist) {
              bestDist = Math.abs(m - idx);
              best = rawReaches[m]!;
            }
          }
          return best;
        });
        const maxReach = Math.max(...reaches);

        if (maxReach > 0.08) {
          const farPts: Vec3Tuple[] = nearPts.map((np, k) => [
            np[0] + s.out[0] * reaches[k],
            rawYs[k],
            np[2] + s.out[1] * reaches[k],
          ]);
          extBySide[s.name] = Math.max(0, maxReach - 0.04);
          aprons.push({
            sideIdx: si,
            pA,
            pB,
            farA: farPts[0],
            farB: farPts[strips],
            reachA: reaches[0],
            reachB: reaches[strips],
            maxReach,
            nearPts,
            farPts,
            out: s.out,
          });
        }
      }
    }
  }

  // Exact 2D miter corner extension & cut-back for every connected walkway endpoint!
  // On the obtuse/outer side, both the connector side rail and walkway extend to meet at
  // their exact line-line intersection; on the acute/inner side, both are cut back cleanly!
  const miterJoins: WalkwayMiterJoin[] = [];
  const lineLineShiftAlong = (
    p: Vec3Tuple,
    dirP: [number, number],
    qX: number,
    qZ: number,
    dirQ: [number, number]
  ): number | null => {
    const denom = dirP[0] * dirQ[1] - dirP[1] * dirQ[0];
    if (Math.abs(denom) < 1e-4) return 0;
    const rx = qX - p[0];
    const rz = qZ - p[2];
    return (rx * dirQ[1] - rz * dirQ[0]) / denom;
  };

  for (let si = 0; si < sides.length; si++) {
    const ray = matchedRayBySide[si];
    if (!ray) continue;
    const s = sides[si];
    if (s.override === true) continue;

    const prevSideIdx = (si + 3) % 4;
    const nextSideIdx = (si + 1) % 4;
    const walkOut: [number, number] = [-ray.outDir[0], -ray.outDir[1]];
    const walkRight: [number, number] = [-walkOut[1], walkOut[0]];
    const walkHalfW = Math.max(0.42, ray.width * 0.5);

    const pA = corners[s.cA];
    const pB = corners[s.cB];
    const aOffX = pA[0] - s.mid[0];
    const aOffZ = pA[2] - s.mid[2];
    const signA = aOffX * walkRight[0] + aOffZ * walkRight[1] >= 0 ? 1 : -1;
    const signB = -signA;

    const eAx = ray.position[0] + walkRight[0] * (signA * walkHalfW);
    const eAz = ray.position[2] + walkRight[1] * (signA * walkHalfW);
    const eBx = ray.position[0] + walkRight[0] * (signB * walkHalfW);
    const eBz = ray.position[2] + walkRight[1] * (signB * walkHalfW);

    const rawShiftA = lineLineShiftAlong(pA, s.out, eAx, eAz, walkOut) ?? 0;
    const rawShiftB = lineLineShiftAlong(pB, s.out, eBx, eBz, walkOut) ?? 0;

    // Only extend/trim along closed adjacent railing sides (never cut back past an
    // adjacent open doorway or cliff edge!)
    const prevClosed =
      !sideAutoConnected[prevSideIdx] && sides[prevSideIdx].override !== false;
    const nextClosed =
      !sideAutoConnected[nextSideIdx] && sides[nextSideIdx].override !== false;
    const minShiftA = prevClosed ? -(s.perpSpan - 0.18) : 0;
    const minShiftB = nextClosed ? -(s.perpSpan - 0.18) : 0;
    const maxShiftA = prevClosed ? 1.45 : 0;
    const maxShiftB = nextClosed ? 1.45 : 0;

    const shiftA = Math.max(minShiftA, Math.min(maxShiftA, rawShiftA));
    const shiftB = Math.max(minShiftB, Math.min(maxShiftB, rawShiftB));

    corners[s.cA] = [
      pA[0] + s.out[0] * shiftA,
      deckY,
      pA[2] + s.out[1] * shiftA,
    ];
    corners[s.cB] = [
      pB[0] + s.out[0] * shiftB,
      deckY,
      pB[2] + s.out[1] * shiftB,
    ];

    miterJoins.push({
      splineId: ray.ownerId,
      end: ray.end,
      connectorId: piece.id,
      ptA: [...corners[s.cA]],
      ptB: [...corners[s.cB]],
      deckY,
    });
  }

  // Emit solid deck slab using the FINAL mitered 4 corners (zero overlap, zero gap!)
  const [cNW, cNE, cSE, cSW] = corners;
  const bNW: Vec3Tuple = [cNW[0], cNW[1] - deckThick, cNW[2]];
  const bNE: Vec3Tuple = [cNE[0], cNE[1] - deckThick, cNE[2]];
  const bSE: Vec3Tuple = [cSE[0], cSE[1] - deckThick, cSE[2]];
  const bSW: Vec3Tuple = [cSW[0], cSW[1] - deckThick, cSW[2]];
  pushQuad(surfaceTriangles, cNW, cSW, cSE, cNE, deckMat, true);
  pushQuad(surfaceTriangles, bNW, bNE, bSE, bSW, railMat, false);
  pushQuad(surfaceTriangles, cNE, bNE, bNW, cNW, railMat, false);
  pushQuad(surfaceTriangles, cSW, bSW, bSE, cSE, railMat, false);
  pushQuad(surfaceTriangles, cNW, bNW, bSW, cSW, railMat, false);
  pushQuad(surfaceTriangles, cSE, bSE, bNE, cNE, railMat, false);

  // Emit any contour-fitted cliff auto-extension aprons
  for (const ap of aprons) {
    const strips = ap.nearPts.length - 1;
    const dx1 = ap.pB[0] - ap.pA[0];
    const dz1 = ap.pB[2] - ap.pA[2];
    const flip = dz1 * ap.out[0] - dx1 * ap.out[1] < 0;
    for (let k = 0; k < strips; k++) {
      const aL = ap.nearPts[k];
      const aR = ap.nearPts[k + 1];
      const bR = ap.farPts[k + 1];
      const bL = ap.farPts[k];
      const aLb: Vec3Tuple = [aL[0], aL[1] - deckThick, aL[2]];
      const aRb: Vec3Tuple = [aR[0], aR[1] - deckThick, aR[2]];
      const bRb: Vec3Tuple = [bR[0], bR[1] - deckThick, bR[2]];
      const bLb: Vec3Tuple = [bL[0], bL[1] - deckThick, bL[2]];
      if (!flip) {
        pushQuad(surfaceTriangles, aL, aR, bR, bL, deckMat, true);
        pushQuad(surfaceTriangles, aLb, bLb, bRb, aRb, railMat, false);
        pushQuad(surfaceTriangles, bR, bRb, bLb, bL, railMat, false);
        if (k === 0) pushQuad(surfaceTriangles, bL, bLb, aLb, aL, railMat, false);
        if (k === strips - 1) pushQuad(surfaceTriangles, aR, aRb, bRb, bR, railMat, false);
      } else {
        pushQuad(surfaceTriangles, aR, aL, bL, bR, deckMat, true);
        pushQuad(surfaceTriangles, aRb, bRb, bLb, aLb, railMat, false);
        pushQuad(surfaceTriangles, bL, bLb, bRb, bR, railMat, false);
        if (k === 0) pushQuad(surfaceTriangles, aL, aLb, bLb, bL, railMat, false);
        if (k === strips - 1) pushQuad(surfaceTriangles, bR, bRb, aRb, aR, railMat, false);
      }
    }
  }

  const region: WalkwayConnectorRegion = {
    id: piece.id,
    center: [ox, deckY, oz],
    cosY,
    sinY,
    hw,
    hl,
    xMin: -(hw + extBySide.west),
    xMax: hw + extBySide.east,
    zMin: -(hl + extBySide.north),
    zMax: hl + extBySide.south,
  };

  const openSides: SideName[] = [];
  const sideHasRail = [false, false, false, false];
  const railStartIdx = surfaceTriangles.length;

  for (let si = 0; si < sides.length; si++) {
    const s = sides[si];
    const autoOpen = sideAutoConnected[si];
    const hasRail =
      useRailings && (s.override !== undefined ? s.override : !autoOpen);
    sideHasRail[si] = hasRail;
    if (!hasRail) {
      openSides.push(s.name);
      continue;
    }

    const pA = corners[s.cA];
    const pB = corners[s.cB];
    cornerNeedsPost[s.cA] = true;
    cornerNeedsPost[s.cB] = true;

    pushBeam3D(
      surfaceTriangles,
      [pA[0], pA[1] + railTopH, pA[2]],
      [pB[0], pB[1] + railTopH, pB[2]],
      0.036,
      0.032,
      railMat
    );
    pushBeam3D(
      surfaceTriangles,
      [pA[0], pA[1] + railMidH, pA[2]],
      [pB[0], pB[1] + railMidH, pB[2]],
      0.024,
      0.022,
      railMat
    );

    const railLen = detHypot(pB[0] - pA[0], pB[2] - pA[2]);
    if (railLen > 1.85) {
      const midX = (pA[0] + pB[0]) * 0.5;
      const midZ = (pA[2] + pB[2]) * 0.5;
      pushVerticalPost(
        surfaceTriangles,
        midX,
        deckY - deckThick * 0.5,
        deckY + railTopH + 0.04,
        midZ,
        0.036,
        railMat
      );
    }
  }

  // Emit matching railings along overhanging flanks of any auto-extended cliff apron
  // (leaving the flank open if a walkway spline connects directly into that flank!)
  if (useRailings && aprons.length > 0) {
    for (const ap of aprons) {
      const prevSideIdx = (ap.sideIdx + 3) % 4;
      const nextSideIdx = (ap.sideIdx + 1) % 4;
      const prevOut = sides[prevSideIdx].out;
      const nextOut = sides[nextSideIdx].out;
      const flankAHit =
        walkwaySegments.some((seg) =>
          segIntersectsSideXZ(seg.a, seg.b, ap.pA, ap.farA, false)
        ) ||
        walkwayEndpointRays.some((ray) =>
          rayHitsFlankXZ(ray, ap.pA, ap.farA, prevOut, 1.85)
        );
      const flankBHit =
        walkwaySegments.some((seg) =>
          segIntersectsSideXZ(seg.a, seg.b, ap.pB, ap.farB, false)
        ) ||
        walkwayEndpointRays.some((ray) =>
          rayHitsFlankXZ(ray, ap.pB, ap.farB, nextOut, 1.85)
        );

      if (ap.reachA > 0.14 && sideHasRail[prevSideIdx] && !flankAHit) {
        pushBeam3D(
          surfaceTriangles,
          [ap.pA[0], ap.pA[1] + railTopH, ap.pA[2]],
          [ap.farA[0], ap.farA[1] + railTopH, ap.farA[2]],
          0.036,
          0.032,
          railMat
        );
        pushBeam3D(
          surfaceTriangles,
          [ap.pA[0], ap.pA[1] + railMidH, ap.pA[2]],
          [ap.farA[0], ap.farA[1] + railMidH, ap.farA[2]],
          0.024,
          0.022,
          railMat
        );
        pushVerticalPost(
          surfaceTriangles,
          ap.farA[0],
          ap.farA[1] - deckThick * 0.5,
          ap.farA[1] + railTopH + 0.04,
          ap.farA[2],
          0.036,
          railMat
        );
      }
      if (ap.reachB > 0.14 && sideHasRail[nextSideIdx] && !flankBHit) {
        pushBeam3D(
          surfaceTriangles,
          [ap.pB[0], ap.pB[1] + railTopH, ap.pB[2]],
          [ap.farB[0], ap.farB[1] + railTopH, ap.farB[2]],
          0.036,
          0.032,
          railMat
        );
        pushBeam3D(
          surfaceTriangles,
          [ap.pB[0], ap.pB[1] + railMidH, ap.pB[2]],
          [ap.farB[0], ap.farB[1] + railMidH, ap.farB[2]],
          0.024,
          0.022,
          railMat
        );
        pushVerticalPost(
          surfaceTriangles,
          ap.farB[0],
          ap.farB[1] - deckThick * 0.5,
          ap.farB[1] + railTopH + 0.04,
          ap.farB[2],
          0.036,
          railMat
        );
      }
    }
  }

  for (let i = 0; i < 4; i++) {
    if (!cornerNeedsPost[i]) continue;
    const c = corners[i];
    pushVerticalPost(
      surfaceTriangles,
      c[0],
      deckY - deckThick * 0.5,
      deckY + railTopH + 0.04,
      c[2],
      0.038,
      railMat
    );
  }

  for (let k = railStartIdx; k < surfaceTriangles.length; k++) {
    surfaceTriangles[k].nonWalkable = true;
  }

  // Sturdy ground-seated support pillars under overhanging corners (inset cleanly from
  // the mitered deck corners, omitting corners seated directly against a cliff/ground rim!)
  if (useSupports) {
    const centX = (corners[0][0] + corners[1][0] + corners[2][0] + corners[3][0]) * 0.25;
    const centZ = (corners[0][2] + corners[1][2] + corners[2][2] + corners[3][2]) * 0.25;
    const inset = Math.min(0.18, hw * 0.35, hl * 0.35);
    const pierPts: Vec3Tuple[] = corners.map((c) => {
      const dx = centX - c[0];
      const dz = centZ - c[2];
      const d = detHypot(dx, dz) || 1;
      return [c[0] + (dx / d) * inset, deckY, c[2] + (dz / d) * inset];
    });
    const cornerOnCliffRim = [
      sideGroundConnected[0] || sideGroundConnected[3],
      sideGroundConnected[0] || sideGroundConnected[1],
      sideGroundConnected[1] || sideGroundConnected[2],
      sideGroundConnected[2] || sideGroundConnected[3],
    ];
    const topY = deckY - deckThick + 0.02;
    const hasPier = [false, false, false, false];

    for (let i = 0; i < 4; i++) {
      if (cornerOnCliffRim[i]) continue;
      const p = pierPts[i];
      const gTop = sampleGroundY ? sampleGroundY(p[0], p[2], deckY + 0.3) : null;
      if (gTop !== null && deckY - gTop <= 0.26 && deckY - gTop >= -0.45) {
        continue;
      }
      const gBelow = sampleGroundY ? sampleGroundY(p[0], p[2], topY - 0.05) : null;
      const botY = (gBelow ?? fallbackFloorY) - 0.25;
      if (topY - botY > 0.3) {
        pushVerticalPost(
          surfaceTriangles,
          p[0],
          botY,
          topY,
          p[2],
          0.068,
          railMat
        );
        hasPier[i] = true;
      }
    }

    const pairs: Array<[number, number]> = [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
    ];
    for (const [ia, ib] of pairs) {
      if (hasPier[ia] && hasPier[ib]) {
        pushBeam3D(
          surfaceTriangles,
          [pierPts[ia][0], topY - 0.08, pierPts[ia][2]],
          [pierPts[ib][0], topY - 0.08, pierPts[ib][2]],
          0.052,
          0.052,
          railMat
        );
      }
    }
  }

  for (const tri of surfaceTriangles) {
    tri.offCourse = true;
    if (piece.walkable === false) {
      tri.nonWalkable = true;
      tri.walkableBase = false;
    }
  }

  return { surfaceTriangles, openSides, deckY, region, miterJoins };
}
