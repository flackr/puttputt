import type { PhysicsTriangle, Vec3Tuple } from '../core/types.ts';

const VERTEX_QUANTIZE = 2000; // 0.5 mm vertex welding bucket

function vertexKey(v: Vec3Tuple): string {
  return `${Math.round(v[0] * VERTEX_QUANTIZE)},${Math.round(v[1] * VERTEX_QUANTIZE)},${Math.round(v[2] * VERTEX_QUANTIZE)}`;
}

function cornerAngleRad(v: Vec3Tuple, p1: Vec3Tuple, p2: Vec3Tuple): number {
  const e1x = p1[0] - v[0];
  const e1y = p1[1] - v[1];
  const e1z = p1[2] - v[2];
  const e2x = p2[0] - v[0];
  const e2y = p2[1] - v[1];
  const e2z = p2[2] - v[2];
  const l1 = Math.sqrt(e1x * e1x + e1y * e1y + e1z * e1z);
  const l2 = Math.sqrt(e2x * e2x + e2y * e2y + e2z * e2z);
  if (l1 <= 1e-9 || l2 <= 1e-9) return 0;
  const cos = Math.max(
    -1,
    Math.min(1, (e1x * e2x + e1y * e2y + e1z * e2z) / (l1 * l2))
  );
  return Math.acos(cos);
}

interface IncidentCorner {
  triIndex: number;
  angleWeight: number;
}

/**
 * Computes triangulation-invariant, angle-weighted, crease-respecting per-vertex
 * smooth normals (`tri.smoothNormals`) across adjacent triangles sharing the
 * same `smoothGroup` (continuous hills, banked spline decks, half-pipes, loops,
 * smooth polygon patches, elevation-sculpted grids, and curved solids).
 *
 * - Decoupled from `tri.smoothSeam` (which suppresses contact seam snags across
 *   all playable seams): flat/faceted polygons without a `smoothGroup` keep
 *   their exact flat face normal and never bleed tilt from adjacent ramps.
 * - Uses interior corner-angle weighting (Thürmer & Wüthrich) so quad diagonal
 *   split direction NEVER biases symmetric hills, bowls, or ramps.
 * - Preserves any explicit analytical `smoothNormals` already attached by a
 *   geometry builder (e.g. curved bumper walls in `buildContinuousCurb`).
 * - Only blends incident triangles in the same `smoothGroup` whose dihedral
 *   cosine is `>= minCreaseDot` (default `0.72`, ~44°) so sharp edges (e.g.
 *   cylinder caps or 90° walls) never bleed normals.
 * - Leaves completely flat triangles with `smoothNormals = undefined` so flat
 *   planes pay zero extra runtime cost in `PhysicsWorld`.
 */
export function computeSmoothVertexNormals(
  triangles: PhysicsTriangle[],
  minCreaseDot = 0.72
): void {
  const n = triangles.length;
  if (n < 2) return;

  const eligibleIndices: number[] = [];
  const vertexBuckets = new Map<string, IncidentCorner[]>();

  const addIncident = (key: string, triIndex: number, angleWeight: number) => {
    if (angleWeight <= 1e-7) return;
    let bucket = vertexBuckets.get(key);
    if (!bucket) {
      bucket = [];
      vertexBuckets.set(key, bucket);
    }
    bucket.push({ triIndex, angleWeight });
  };

  for (let i = 0; i < n; i++) {
    const tri = triangles[i];
    const group = tri.smoothGroup;
    if (
      !group ||
      tri.material === 'water' ||
      tri.material === 'lava'
    ) {
      continue;
    }
    const angA = cornerAngleRad(tri.a, tri.b, tri.c);
    const angB = cornerAngleRad(tri.b, tri.c, tri.a);
    const angC = cornerAngleRad(tri.c, tri.a, tri.b);
    if (angA + angB + angC <= 1e-6) continue;

    addIncident(`${group}|${vertexKey(tri.a)}`, i, angA);
    addIncident(`${group}|${vertexKey(tri.b)}`, i, angB);
    addIncident(`${group}|${vertexKey(tri.c)}`, i, angC);

    if (!tri.smoothNormals) {
      eligibleIndices.push(i);
    }
  }

  if (eligibleIndices.length === 0) return;

  const computeCornerNormal = (
    tri: PhysicsTriangle,
    v: Vec3Tuple
  ): Vec3Tuple => {
    const bucket = vertexBuckets.get(`${tri.smoothGroup}|${vertexKey(v)}`);
    if (!bucket || bucket.length <= 1) {
      return [tri.normal[0], tri.normal[1], tri.normal[2]];
    }
    const fnx = tri.normal[0];
    const fny = tri.normal[1];
    const fnz = tri.normal[2];
    let sx = 0;
    let sy = 0;
    let sz = 0;
    for (let k = 0; k < bucket.length; k++) {
      const inc = bucket[k];
      const other = triangles[inc.triIndex];
      const dot =
        fnx * other.normal[0] + fny * other.normal[1] + fnz * other.normal[2];
      if (dot < minCreaseDot) continue;
      const w = inc.angleWeight;
      sx += other.normal[0] * w;
      sy += other.normal[1] * w;
      sz += other.normal[2] * w;
    }
    const len = Math.sqrt(sx * sx + sy * sy + sz * sz);
    if (len <= 1e-9) {
      return [fnx, fny, fnz];
    }
    return [sx / len, sy / len, sz / len];
  };

  for (let idx = 0; idx < eligibleIndices.length; idx++) {
    const tri = triangles[eligibleIndices[idx]];
    const nA = computeCornerNormal(tri, tri.a);
    const nB = computeCornerNormal(tri, tri.b);
    const nC = computeCornerNormal(tri, tri.c);

    const fnx = tri.normal[0];
    const fny = tri.normal[1];
    const fnz = tri.normal[2];
    const dA = nA[0] * fnx + nA[1] * fny + nA[2] * fnz;
    const dB = nB[0] * fnx + nB[1] * fny + nB[2] * fnz;
    const dC = nC[0] * fnx + nC[1] * fny + nC[2] * fnz;

    // Only attach smoothNormals if at least one corner meaningfully curves away from the flat face
    if (dA < 0.999995 || dB < 0.999995 || dC < 0.999995) {
      tri.smoothNormals = [nA, nB, nC];
    }
  }
}
