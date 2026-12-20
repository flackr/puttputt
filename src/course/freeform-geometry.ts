import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import {
  addEdgeSkirt,
  buildStitchedCurbs,
  pushCurbSegment,
  pushQuad,
  pushTri,
  type CurbBuildOptions,
  type CurbSegment,
} from './modular-pieces.ts';
import {
  resolvePolygonEdgeSkirtHeight,
  resolvePolygonEdgeWallHeight,
  type BumperPath,
  type ElevationNode,
  type PolygonSurface,
  type SplineControlPoint,
  type SplineTrack,
} from './schema.ts';

export interface GeneratedFreeformGeometry {
  surfaceTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  curbSegments: CurbSegment[];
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

interface SampledFrame {
  pos: Vec3Tuple;
  right: Vec3Tuple;
  width: number;
  bankRad: number;
  leftBumper: boolean;
  rightBumper: boolean;
  surface: SurfaceMaterialId;
}

/**
 * Compiles an arbitrary Catmull-Rom curved fairway with per-point width,
 * elevation, banking, and left/right bumper toggles.
 */
export function buildSplineTrack(
  track: SplineTrack,
  options?: CurbBuildOptions
): GeneratedFreeformGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const skirtTriangles: PhysicsTriangle[] = [];
  const curbSegments: CurbSegment[] = [];
  const pts = track.points;
  if (pts.length < 2) {
    return { surfaceTriangles, skirtTriangles, curbSegments };
  }

  const samplesPerSeg = Math.max(2, track.samplesPerSegment ?? 8);
  const defaultSurface: SurfaceMaterialId = track.surface ?? 'fairway';
  const bumperMat: SurfaceMaterialId = track.bumperMaterial ?? 'wood_bumper';
  const bumperH = track.bumperHeight ?? 0.12;
  const bumperW = track.bumperWidth ?? 0.08;
  const thickness = track.thickness ?? 0.35;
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
    leftBumper: boolean;
    rightBumper: boolean;
    surface: SurfaceMaterialId;
  }> = [];

  for (let s = 0; s < segCount; s++) {
    const p0 = getPt(s - 1);
    const p1 = getPt(s);
    const p2 = getPt(s + 1);
    const p3 = getPt(s + 2);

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
    const len = Math.hypot(tx, tz) || 1;
    // Right vector in XZ plane: cross(forward, up) = (-tz, 0, tx) normalized
    const rx = -tz / len;
    const rz = tx / len;
    return {
      ...sample,
      right: [rx, 0, rz],
    };
  });

  const leftPts: Vec3Tuple[] = [];
  const rightPts: Vec3Tuple[] = [];
  for (const f of frames) {
    const hw = f.width * 0.5;
    const cosB = Math.cos(f.bankRad);
    const sinB = Math.sin(f.bankRad);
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
  }

  const quadCount = closed ? frames.length : frames.length - 1;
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

    pushQuad(surfaceTriangles, l0, r0, r1, l1, f.surface, true);

    // Exact perpendicular outward normal of each rail segment in XZ (eliminates spline gaps!)
    const ldx = l1[0] - l0[0];
    const ldz = l1[2] - l0[2];
    const lLen = Math.hypot(ldx, ldz) || 1;
    // Left outward normal = cross(up, fwd) = (ldz, -ldx)
    const lOut: [number, number] = [ldz / lLen, -ldx / lLen];

    const rdx = r1[0] - r0[0];
    const rdz = r1[2] - r0[2];
    const rLen = Math.hypot(rdx, rdz) || 1;
    // Right outward normal = cross(fwd, up) = (-rdz, rdx)
    const rOut: [number, number] = [-rdz / rLen, rdx / rLen];

    leftSegOuts.push(lOut);
    rightSegOuts.push(rOut);
    leftOn.push(f.leftBumper);
    rightOn.push(f.rightBumper);

    addEdgeSkirt(skirtTriangles, l1, l0, lOut[0], lOut[1], thickness);
    addEdgeSkirt(skirtTriangles, r0, r1, rOut[0], rOut[1], thickness);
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

    if (track.endCapBumper) {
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
    }
    if (track.startCapBumper) {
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
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  return { surfaceTriangles, skirtTriangles, curbSegments };
}

export function evalElevation(
  x: number,
  z: number,
  nodes: readonly ElevationNode[]
): number {
  let dy = 0;
  for (const node of nodes) {
    const dist = Math.hypot(x - node.x, z - node.z);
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
  verts: Array<{ x: number; z: number }>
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

function polygonSignedAreaXZ(verts: Array<{ x: number; z: number }>): number {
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

/**
 * Simple ear-clipping triangulation for arbitrary simple 2D polygons in XZ.
 * Works for concave and convex putting greens without external dependencies.
 */
export function triangulatePolygonXZ(
  rawVerts: Array<{ x: number; z: number }>
): Array<[number, number, number]> {
  const n = rawVerts.length;
  if (n < 3) return [];

  // Normalize winding to CCW in XZ (positive signed area)
  const ccw = polygonSignedAreaXZ(rawVerts) >= 0;
  const indices: number[] = [];
  for (let i = 0; i < n; i++) {
    indices.push(ccw ? i : n - 1 - i);
  }

  const tris: Array<[number, number, number]> = [];
  let guard = n * n;

  while (indices.length > 3 && guard-- > 0) {
    let earFound = false;
    for (let i = 0; i < indices.length; i++) {
      const iPrev = indices[(i - 1 + indices.length) % indices.length];
      const iCurr = indices[i];
      const iNext = indices[(i + 1) % indices.length];
      const a = rawVerts[iPrev];
      const b = rawVerts[iCurr];
      const c = rawVerts[iNext];

      const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (cross <= 1e-8) continue;

      let containsAny = false;
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const p = rawVerts[idx];
        // Ignore coincident slit-seam vertices when triangulating self-joined loops
        if (
          Math.hypot(p.x - a.x, p.z - a.z) < 1e-3 ||
          Math.hypot(p.x - b.x, p.z - b.z) < 1e-3 ||
          Math.hypot(p.x - c.x, p.z - c.z) < 1e-3
        ) {
          continue;
        }
        if (isPointInTriangle2D(p.x, p.z, a.x, a.z, b.x, b.z, c.x, c.z)) {
          containsAny = true;
          break;
        }
      }

      if (!containsAny) {
        tris.push([iPrev, iCurr, iNext]);
        indices.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }

  if (indices.length === 3) {
    tris.push([indices[0], indices[1], indices[2]]);
  }

  return tris;
}

export interface SampledPolygonVertex {
  x: number;
  z: number;
  y: number;
  bumperToNext: boolean;
  wallHeightToNext: number;
  skirtHeightToNext: number;
}

/**
 * Expands a `PolygonSurface`'s vertices into a clean perimeter polyline,
 * tessellating any edge with a quadratic `curveControl` into smooth sub-segments.
 */
export function samplePolygonPerimeter(
  poly: PolygonSurface,
  curveSamples = 10
): SampledPolygonVertex[] {
  const raw = poly.vertices;
  const n = raw.length;
  if (n < 3) return [];

  const out: SampledPolygonVertex[] = [];
  const pushClean = (v: SampledPolygonVertex) => {
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(v.x - prev.x, v.z - prev.z) > 1e-4) {
      out.push(v);
    }
  };

  for (let i = 0; i < n; i++) {
    const a = raw[i];
    const b = raw[(i + 1) % n];
    const ay = a.y ?? 0;
    const by = b.y ?? 0;
    const wallH = resolvePolygonEdgeWallHeight(poly, a);
    const skirtH = resolvePolygonEdgeSkirtHeight(poly, a);
    const hasBumper = wallH > 0.001;

    if (a.curveControl) {
      const [cx, cz] = a.curveControl;
      const steps = Math.max(4, curveSamples);
      for (let s = 0; s < steps; s++) {
        const t = s / steps;
        const mt = 1 - t;
        pushClean({
          x: mt * mt * a.x + 2 * mt * t * cx + t * t * b.x,
          z: mt * mt * a.z + 2 * mt * t * cz + t * t * b.z,
          y: ay + (by - ay) * t,
          bumperToNext: hasBumper,
          wallHeightToNext: wallH,
          skirtHeightToNext: skirtH,
        });
      }
    } else {
      pushClean({
        x: a.x,
        z: a.z,
        y: ay,
        bumperToNext: hasBumper,
        wallHeightToNext: wallH,
        skirtHeightToNext: skirtH,
      });
    }
  }

  // Drop closing duplicate if last coincides with first
  if (
    out.length > 3 &&
    Math.hypot(out[out.length - 1].x - out[0].x, out[out.length - 1].z - out[0].z) <
      1e-4
  ) {
    out.pop();
  }
  return out;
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
    if (lenSq < 1e-8) return { dist: Math.hypot(px - ax, pz - az), t: 0 };
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
    return { dist: Math.hypot(px - (ax + dx * t), pz - (az + dz * t)), t };
  };

  for (let i = 0; i < n; i++) {
    const a0 = verts[i];
    const a1 = verts[(i + 1) % n];
    const adx = a1.x - a0.x;
    const adz = a1.z - a0.z;
    const aLen = Math.hypot(adx, adz);
    if (aLen < 0.05) continue;
    const aMidX = (a0.x + a1.x) * 0.5;
    const aMidZ = (a0.z + a1.z) * 0.5;
    const aMidY = (a0.y + a1.y) * 0.5;

    for (let j = i + 1; j < n; j++) {
      const b0 = verts[j];
      const b1 = verts[(j + 1) % n];
      const bdx = b1.x - b0.x;
      const bdz = b1.z - b0.z;
      const bLen = Math.hypot(bdx, bdz);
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
  const sampled = samplePolygonPerimeter(poly);
  if (sampled.length < 3) {
    return { surfaceTriangles, skirtTriangles, curbSegments };
  }

  const nodes = poly.elevationNodes ?? [];
  const thickness = poly.thickness ?? 0.4;
  const bumperW = poly.bumperWidth ?? 0.08;
  const bumperMat: SurfaceMaterialId = poly.bumperMaterial ?? 'wood_bumper';
  const [ox, oy, oz] = poly.position;

  const worldVert = (x: number, z: number, baseY = 0): Vec3Tuple => [
    ox + x,
    oy + baseY + evalElevation(x, z, nodes),
    oz + z,
  ];

  // If elevation nodes exist, subdivide triangulated interior into smooth sub-triangles
  if (nodes.length > 0 && (poly.subdivisionSpacing ?? 0.6) > 0) {
    const spacing = Math.max(0.3, poly.subdivisionSpacing ?? 0.6);
    const baseTris = triangulatePolygonXZ(sampled);
    for (const [ia, ib, ic] of baseTris) {
      const va = sampled[ia];
      const vb = sampled[ib];
      const vc = sampled[ic];
      const edgeMax = Math.max(
        Math.hypot(vb.x - va.x, vb.z - va.z),
        Math.hypot(vc.x - vb.x, vc.z - vb.z),
        Math.hypot(va.x - vc.x, va.z - vc.z)
      );
      const steps = Math.max(1, Math.min(12, Math.ceil(edgeMax / spacing)));
      const triGrid: Vec3Tuple[][] = [];
      for (let r = 0; r <= steps; r++) {
        const row: Vec3Tuple[] = [];
        for (let c = 0; c <= steps - r; c++) {
          const u = r / steps;
          const v = c / steps;
          const w = 1 - u - v;
          const x = va.x * w + vb.x * u + vc.x * v;
          const z = va.z * w + vb.z * u + vc.z * v;
          const baseY = va.y * w + vb.y * u + vc.y * v;
          row.push(worldVert(x, z, baseY));
        }
        triGrid.push(row);
      }
      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < steps - r; c++) {
          const p00 = triGrid[r][c];
          const p10 = triGrid[r + 1][c];
          const p01 = triGrid[r][c + 1];
          pushTri(surfaceTriangles, p00, p01, p10, poly.surface, true);
          if (c + 1 < steps - r) {
            const p11 = triGrid[r + 1][c + 1];
            pushTri(surfaceTriangles, p10, p01, p11, poly.surface, true);
          }
        }
      }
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
  const areaSign = polygonSignedAreaXZ(sampled) >= 0 ? 1 : -1;
  const selfTouching = findSelfTouchingEdgeIndices(sampled);
  const edgeOuts: Array<[number, number]> = [];
  const worldVerts: Vec3Tuple[] = [];
  const edgeWallHeights: number[] = [];
  const edgeSkirtHeights: number[] = [];

  for (let i = 0; i < sampled.length; i++) {
    const a = sampled[i];
    const b = sampled[(i + 1) % sampled.length];
    worldVerts.push(worldVert(a.x, a.z, a.y));
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const len = Math.hypot(ex, ez) || 1;
    edgeOuts.push([(areaSign * ez) / len, (-areaSign * ex) / len]);
    const suppressed = selfTouching.has(i);
    edgeWallHeights.push(suppressed ? 0 : a.wallHeightToNext);
    edgeSkirtHeights.push(suppressed ? 0 : a.skirtHeightToNext);
  }

  const maxSkirtDepth = edgeSkirtHeights.reduce((acc, h) => Math.max(acc, h), 0);
  const isIslandRock = poly.surface === 'rough' && maxSkirtDepth >= 1.0;

  if (isIslandRock) {
    // Unified island rock: the green rough lawn IS the top surface of the brown
    // coastal cliff, flaring smoothly outward into the ocean with NO separate top-capped
    // cylinder underneath (so deep sculpted bowls never hit a brown rock cap!).
    const n = sampled.length;
    const topRing: Vec3Tuple[] = new Array(n);
    const midRing: Vec3Tuple[] = new Array(n);
    const botRing: Vec3Tuple[] = new Array(n);

    for (let i = 0; i < n; i++) {
      const prev = edgeOuts[(i - 1 + n) % n];
      const next = edgeOuts[i];
      let oxDir = prev[0] + next[0];
      let ozDir = prev[1] + next[1];
      const oLen = Math.hypot(oxDir, ozDir);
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
      const crag = 1 + 0.14 * Math.sin(i * 2.3 + 0.5);
      const wv = worldVerts[i];
      topRing[i] = [wv[0], wv[1] - 0.002, wv[2]];
      midRing[i] = [
        wv[0] + oxDir * 0.55 * crag,
        wv[1] - vertDepth * 0.42,
        wv[2] + ozDir * 0.55 * crag,
      ];
      botRing[i] = [
        wv[0] + oxDir * 2.15 * crag,
        wv[1] - vertDepth,
        wv[2] + ozDir * 2.15 * crag,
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
      }
      if (edgeWallHeights[i] > 0.001) {
        pushCurbSegment(
          curbSegments,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          bumperW,
          edgeWallHeights[i],
          bumperMat
        );
      }
    }
  } else {
    for (let i = 0; i < sampled.length; i++) {
      const next = (i + 1) % sampled.length;
      if (edgeSkirtHeights[i] > 0.001) {
        addEdgeSkirt(
          skirtTriangles,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          edgeSkirtHeights[i]
        );
      }
      if (edgeWallHeights[i] > 0.001) {
        pushCurbSegment(
          curbSegments,
          worldVerts[i],
          worldVerts[next],
          edgeOuts[i][0],
          edgeOuts[i][1],
          bumperW,
          edgeWallHeights[i],
          bumperMat
        );
      }
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  return { surfaceTriangles, skirtTriangles, curbSegments };
}

/**
 * Applies hole-wide elevation sculpt nodes cleanly across ALL existing modular
 * pieces, splines, and polygons — automatically subdividing coarse triangles
 * and curb rails within each sculpt brush radius so existing pieces sculpt
 * smoothly with zero floating walls or gaps!
 */
export function applyHoleElevationSculpt(
  ownerTriangles: Map<string, PhysicsTriangle[]>,
  ownerSkirts: Map<string, PhysicsTriangle[]>,
  curbs: CurbSegment[],
  nodes: readonly ElevationNode[]
): CurbSegment[] {
  if (nodes.length === 0) return curbs;

  const overlapsAnyNode = (
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number
  ): boolean => {
    for (const n of nodes) {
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
    const out: PhysicsTriangle[] = [];
    for (const t of tris) {
      const minX = Math.min(t.a[0], t.b[0], t.c[0]);
      const maxX = Math.max(t.a[0], t.b[0], t.c[0]);
      const minZ = Math.min(t.a[2], t.b[2], t.c[2]);
      const maxZ = Math.max(t.a[2], t.b[2], t.c[2]);

      const isGroundBackdrop = t.material === 'rough' || t.material === 'oob';
      if (isGroundBackdrop) {
        roughOwnerIds.add(ownerId);
      }
      const isPlayableTop =
        t.normal[1] > 0.35 &&
        t.material !== 'wood_bumper' &&
        t.material !== 'stone';

      if (!isPlayableTop || !overlapsAnyNode(minX, maxX, minZ, maxZ)) {
        out.push(t);
        continue;
      }

      // Ground/island lawn (`rough`/`oob`) should NEVER rise up when raising the course
      // (avoids clipping into sculpted mounds); it only depresses smoothly out of the way
      // when digging a lowered bowl below ground level!
      const evalDeltaForTri = (x: number, z: number): number => {
        const dy = evalElevation(x, z, nodes);
        if (isGroundBackdrop) {
          return dy < -1e-4 ? dy * 1.12 - Math.min(0.04, -dy * 0.35) : 0;
        }
        return dy;
      };

      if (isGroundBackdrop) {
        const hasLoweringNode = nodes.some(
          (n) =>
            n.deltaY < -1e-4 &&
            maxX >= n.x - n.radius &&
            minX <= n.x + n.radius &&
            maxZ >= n.z - n.radius &&
            minZ <= n.z + n.radius
        );
        if (!hasLoweringNode) {
          out.push(t);
          continue;
        }
      }

      const edgeMax = Math.max(
        Math.hypot(t.b[0] - t.a[0], t.b[2] - t.a[2]),
        Math.hypot(t.c[0] - t.b[0], t.c[2] - t.b[2]),
        Math.hypot(t.a[0] - t.c[0], t.a[2] - t.c[2])
      );
      const maxSteps = isGroundBackdrop ? 32 : 12;
      const steps = Math.max(1, Math.min(maxSteps, Math.ceil(edgeMax / spacing)));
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
        pushTri(out, na, nb, nc, t.material, Boolean(t.smoothSeam));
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
  const smoothRoughBowl = (rawDy: number): number =>
    rawDy < -1e-4 ? rawDy * 1.12 - Math.min(0.04, -rawDy * 0.35) : 0;

  for (const [ownerId, skirts] of ownerSkirts.entries()) {
    const isRough = roughOwnerIds.has(ownerId);
    const nextSkirts: PhysicsTriangle[] = [];
    for (const s of skirts) {
      const minX = Math.min(s.a[0], s.b[0], s.c[0]);
      const maxX = Math.max(s.a[0], s.b[0], s.c[0]);
      const minZ = Math.min(s.a[2], s.b[2], s.c[2]);
      const maxZ = Math.max(s.a[2], s.b[2], s.c[2]);
      if (!overlapsAnyNode(minX, maxX, minZ, maxZ)) {
        nextSkirts.push(s);
        continue;
      }

      const minY = Math.min(s.a[1], s.b[1], s.c[1]);
      const maxY = Math.max(s.a[1], s.b[1], s.c[1]);
      const ySpan = Math.max(1e-4, maxY - minY);

      const adjustVert = (x: number, y: number, z: number): Vec3Tuple => {
        const rawDy = evalElevation(x, z, nodes);
        const tTop = Math.max(0, Math.min(1, (y - minY) / ySpan));
        const dy = isRough
          ? tTop * smoothRoughBowl(rawDy)
          : tTop * rawDy + (1 - tTop) * Math.min(0, rawDy);
        return [x, y + dy, z];
      };

      const edgeXZ = Math.max(
        Math.hypot(s.b[0] - s.a[0], s.b[2] - s.a[2]),
        Math.hypot(s.c[0] - s.b[0], s.c[2] - s.b[2]),
        Math.hypot(s.a[0] - s.c[0], s.a[2] - s.c[2])
      );
      const steps = Math.max(1, Math.min(16, Math.ceil(edgeXZ / 0.45)));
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

  // Subdivide and lift/lower curb rails overlapping any sculpt node so rails hug hills smoothly
  const nextCurbs: CurbSegment[] = [];
  for (const seg of curbs) {
    const minX = Math.min(seg.p0[0], seg.p1[0]);
    const maxX = Math.max(seg.p0[0], seg.p1[0]);
    const minZ = Math.min(seg.p0[2], seg.p1[2]);
    const maxZ = Math.max(seg.p0[2], seg.p1[2]);
    if (!overlapsAnyNode(minX, maxX, minZ, maxZ)) {
      nextCurbs.push(seg);
      continue;
    }
    const len = Math.hypot(seg.p1[0] - seg.p0[0], seg.p1[2] - seg.p0[2]);
    const parts = Math.max(1, Math.min(12, Math.ceil(len / 0.45)));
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
        p0: [ax, ay + evalElevation(ax, az, nodes), az],
        p1: [bx, by + evalElevation(bx, bz, nodes), bz],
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
        Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 1e-4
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
        Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 1e-4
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
    const len = Math.hypot(dx, dz) || 1;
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
        const mLen = Math.hypot(mx, mz);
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
    points: Vec3Tuple[];
    closed: boolean;
    width: number;
    height: number;
    material: SurfaceMaterialId;
  }

  const groups = new Map<string, Chain[]>();
  for (const b of bumpers) {
    const pts = sampleBumperPathPoints(b);
    if (pts.length < 2) continue;
    const material = b.material ?? 'wood_bumper';
    const width = Math.max(0.06, b.width ?? 0.11);
    const height = Math.max(0.06, b.height ?? 0.13);
    const key = `${material}|${width.toFixed(3)}|${height.toFixed(3)}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push({
      points: pts,
      closed: Boolean(b.closed) && pts.length >= 3,
      width,
      height,
      material,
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
      extrudeCenteredMiteredWall(
        surfaceTriangles,
        ch.points,
        ch.closed,
        ch.width,
        ch.height,
        ch.material
      );
      joinedChainCount++;
    }
  }

  return { joinedChainCount };
}
