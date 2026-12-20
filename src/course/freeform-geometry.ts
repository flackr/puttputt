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
import type {
  ElevationNode,
  PolygonSurface,
  SplineControlPoint,
  SplineTrack,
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

function evalElevation(x: number, z: number, nodes: ElevationNode[]): number {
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

function pointInPolygon2D(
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

/**
 * Compiles an arbitrary 2D/3D polygon surface with optional elevation sculpting
 * nodes and per-edge bumpers.
 */
export function buildPolygonSurface(
  poly: PolygonSurface,
  options?: CurbBuildOptions
): GeneratedFreeformGeometry {
  const surfaceTriangles: PhysicsTriangle[] = [];
  const skirtTriangles: PhysicsTriangle[] = [];
  const curbSegments: CurbSegment[] = [];
  if (poly.vertices.length < 3) {
    return { surfaceTriangles, skirtTriangles, curbSegments };
  }

  const nodes = poly.elevationNodes ?? [];
  const thickness = poly.thickness ?? 0.4;
  const bumperH = poly.bumperHeight ?? 0.12;
  const bumperW = poly.bumperWidth ?? 0.08;
  const bumperMat: SurfaceMaterialId = poly.bumperMaterial ?? 'wood_bumper';
  const [ox, oy, oz] = poly.position;

  const worldVert = (x: number, z: number, baseY = 0): Vec3Tuple => [
    ox + x,
    oy + baseY + evalElevation(x, z, nodes),
    oz + z,
  ];

  // If elevation nodes exist, subdivide interior with a regular grid + boundary fan
  // so smooth mounds/basins render and collide accurately.
  if (nodes.length > 0 && (poly.subdivisionSpacing ?? 0.6) > 0) {
    const spacing = Math.max(0.3, poly.subdivisionSpacing ?? 0.6);
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const v of poly.vertices) {
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
      if (v.z < minZ) minZ = v.z;
      if (v.z > maxZ) maxZ = v.z;
    }

    const nx = Math.max(2, Math.ceil((maxX - minX) / spacing));
    const nz = Math.max(2, Math.ceil((maxZ - minZ) / spacing));
    const dx = (maxX - minX) / nx;
    const dz = (maxZ - minZ) / nz;

    const gridPts: Array<Array<Vec3Tuple | null>> = [];
    for (let ix = 0; ix <= nx; ix++) {
      const col: Array<Vec3Tuple | null> = [];
      for (let iz = 0; iz <= nz; iz++) {
        const x = minX + ix * dx;
        const z = minZ + iz * dz;
        if (pointInPolygon2D(x, z, poly.vertices)) {
          col.push(worldVert(x, z, 0));
        } else {
          col.push(null);
        }
      }
      gridPts.push(col);
    }

    // For clean perimeter edges + smooth interior elevation, triangulate the
    // polygon and subdivide each triangle into smaller sub-triangles!
    const baseTris = triangulatePolygonXZ(poly.vertices);
    for (const [ia, ib, ic] of baseTris) {
      const va = poly.vertices[ia];
      const vb = poly.vertices[ib];
      const vc = poly.vertices[ic];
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
          const baseY = (va.y ?? 0) * w + (vb.y ?? 0) * u + (vc.y ?? 0) * v;
          row.push(worldVert(x, z, baseY));
        }
        triGrid.push(row);
      }
      for (let r = 0; r < steps; r++) {
        for (let c = 0; c < steps - r; c++) {
          const p00 = triGrid[r][c];
          const p10 = triGrid[r + 1][c];
          const p01 = triGrid[r][c + 1];
          // Ensure upward normal (+Y)
          pushTri(surfaceTriangles, p00, p01, p10, poly.surface, true);
          if (c + 1 < steps - r) {
            const p11 = triGrid[r + 1][c + 1];
            pushTri(surfaceTriangles, p10, p01, p11, poly.surface, true);
          }
        }
      }
    }
    void gridPts;
  } else {
    const baseTris = triangulatePolygonXZ(poly.vertices);
    for (const [ia, ib, ic] of baseTris) {
      const va = poly.vertices[ia];
      const vb = poly.vertices[ib];
      const vc = poly.vertices[ic];
      const p0 = worldVert(va.x, va.z, va.y ?? 0);
      const p1 = worldVert(vb.x, vb.z, vb.y ?? 0);
      const p2 = worldVert(vc.x, vc.z, vc.y ?? 0);
      // In Three.js Y-up right-handed coordinates, (p0, p2, p1) gives +Y normal
      // for CCW XZ polygons.
      pushTri(surfaceTriangles, p0, p2, p1, poly.surface, true);
    }
  }

  // Perimeter skirts and continuous seamless mitered curb rails
  const areaSign = polygonSignedAreaXZ(poly.vertices) >= 0 ? 1 : -1;
  const edgeOuts: Array<[number, number]> = [];
  const worldVerts: Vec3Tuple[] = [];
  const edgeEnabled: boolean[] = [];

  for (let i = 0; i < poly.vertices.length; i++) {
    const a = poly.vertices[i];
    const b = poly.vertices[(i + 1) % poly.vertices.length];
    worldVerts.push(worldVert(a.x, a.z, a.y ?? 0));
    const ex = b.x - a.x;
    const ez = b.z - a.z;
    const len = Math.hypot(ex, ez) || 1;
    edgeOuts.push([(areaSign * ez) / len, (-areaSign * ex) / len]);
    edgeEnabled.push(Boolean(a.bumperToNext));
  }

  const hasAnyBumper = edgeEnabled.some(Boolean);
  for (let i = 0; i < poly.vertices.length; i++) {
    const next = (i + 1) % poly.vertices.length;
    // Skip skirts on flush surface overlays (thickness <= 0) and on open fairway doorways
    if (thickness > 0.001 && (!hasAnyBumper || edgeEnabled[i])) {
      addEdgeSkirt(
        skirtTriangles,
        worldVerts[i],
        worldVerts[next],
        edgeOuts[i][0],
        edgeOuts[i][1],
        thickness
      );
    }
    if (edgeEnabled[i]) {
      pushCurbSegment(
        curbSegments,
        worldVerts[i],
        worldVerts[next],
        edgeOuts[i][0],
        edgeOuts[i][1],
        bumperW,
        bumperH,
        bumperMat
      );
    }
  }

  if (!options?.deferCurbs) {
    buildStitchedCurbs(surfaceTriangles, curbSegments);
  }

  return { surfaceTriangles, skirtTriangles, curbSegments };
}
