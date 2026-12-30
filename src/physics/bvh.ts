import type { PhysicsTriangle, Vec3Tuple } from '../core/types.ts';

interface BvhNode {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  left: number; // child node index or -1 for leaf
  right: number;
  triStart: number; // index into triOrder
  triCount: number;
}

const MAX_LEAF_TRIS = 6;

/**
 * Static AABB Bounding Volume Hierarchy over compiled course triangles.
 * Supports zero-allocation sphere overlap queries inside the 240 Hz step loop.
 */
export class TriangleBVH {
  readonly triangles: readonly PhysicsTriangle[];
  private readonly nodes: BvhNode[] = [];
  private readonly triOrder: Int32Array;
  private readonly queryStack = new Int32Array(128);

  constructor(triangles: readonly PhysicsTriangle[]) {
    this.triangles = triangles;
    const n = triangles.length;
    this.triOrder = new Int32Array(n);
    const centroidsX = new Float32Array(n);
    const centroidsY = new Float32Array(n);
    const centroidsZ = new Float32Array(n);

    let validCount = 0;
    for (let i = 0; i < n; i++) {
      const t = triangles[i];
      const abx = t.b[0] - t.a[0];
      const aby = t.b[1] - t.a[1];
      const abz = t.b[2] - t.a[2];
      const acx = t.c[0] - t.a[0];
      const acy = t.c[1] - t.a[1];
      const acz = t.c[2] - t.a[2];
      const cx = aby * acz - abz * acy;
      const cy = abz * acx - abx * acz;
      const cz = abx * acy - aby * acx;
      if (cx * cx + cy * cy + cz * cz < 1e-16) {
        continue;
      }
      this.triOrder[validCount++] = i;
      centroidsX[i] = (t.a[0] + t.b[0] + t.c[0]) / 3;
      centroidsY[i] = (t.a[1] + t.b[1] + t.c[1]) / 3;
      centroidsZ[i] = (t.a[2] + t.b[2] + t.c[2]) / 3;
    }

    if (validCount > 0) {
      this.buildNode(0, validCount, centroidsX, centroidsY, centroidsZ);
    }
  }

  private buildNode(
    start: number,
    end: number,
    cx: Float32Array,
    cy: Float32Array,
    cz: Float32Array
  ): number {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (let i = start; i < end; i++) {
      const t = this.triangles[this.triOrder[i]];
      for (const v of [t.a, t.b, t.c]) {
        if (v[0] < minX) minX = v[0];
        if (v[1] < minY) minY = v[1];
        if (v[2] < minZ) minZ = v[2];
        if (v[0] > maxX) maxX = v[0];
        if (v[1] > maxY) maxY = v[1];
        if (v[2] > maxZ) maxZ = v[2];
      }
    }

    const nodeIndex = this.nodes.length;
    const count = end - start;
    const node: BvhNode = {
      minX,
      minY,
      minZ,
      maxX,
      maxY,
      maxZ,
      left: -1,
      right: -1,
      triStart: start,
      triCount: count,
    };
    this.nodes.push(node);

    if (count <= MAX_LEAF_TRIS) {
      return nodeIndex;
    }

    const extX = maxX - minX;
    const extY = maxY - minY;
    const extZ = maxZ - minZ;
    const centroids =
      extX >= extY && extX >= extZ ? cx : extZ >= extY ? cz : cy;
    const splitVal =
      extX >= extY && extX >= extZ
        ? (minX + maxX) * 0.5
        : extZ >= extY
          ? (minZ + maxZ) * 0.5
          : (minY + maxY) * 0.5;

    let mid = start;
    for (let i = start; i < end; i++) {
      if (centroids[this.triOrder[i]] < splitVal) {
        const tmp = this.triOrder[mid];
        this.triOrder[mid] = this.triOrder[i];
        this.triOrder[i] = tmp;
        mid++;
      }
    }

    if (mid === start || mid === end) {
      mid = (start + end) >> 1;
    }

    node.triCount = 0;
    node.left = this.buildNode(start, mid, cx, cy, cz);
    node.right = this.buildNode(mid, end, cx, cy, cz);
    return nodeIndex;
  }

  /**
   * Appends indices of candidate triangles whose AABB overlaps the sphere
   * (cx, cy, cz, radius) into `outIndices`. Caller clears `outIndices.length = 0`.
   */
  querySphere(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    outIndices: number[]
  ): void {
    this.queryAABB(
      cx - radius,
      cy - radius,
      cz - radius,
      cx + radius,
      cy + radius,
      cz + radius,
      outIndices
    );
  }

  /**
   * Appends indices of candidate triangles whose AABB overlaps the query box
   * into `outIndices`. Used for continuous swept-sphere ray queries.
   */
  queryAABB(
    qMinX: number,
    qMinY: number,
    qMinZ: number,
    qMaxX: number,
    qMaxY: number,
    qMaxZ: number,
    outIndices: number[]
  ): void {
    if (this.nodes.length === 0) return;

    let stackPtr = 0;
    this.queryStack[stackPtr++] = 0;

    while (stackPtr > 0) {
      const node = this.nodes[this.queryStack[--stackPtr]];
      if (
        node.maxX < qMinX ||
        node.minX > qMaxX ||
        node.maxY < qMinY ||
        node.minY > qMaxY ||
        node.maxZ < qMinZ ||
        node.minZ > qMaxZ
      ) {
        continue;
      }

      if (node.triCount > 0) {
        const end = node.triStart + node.triCount;
        for (let i = node.triStart; i < end; i++) {
          outIndices.push(this.triOrder[i]);
        }
      } else {
        if (node.left >= 0) this.queryStack[stackPtr++] = node.left;
        if (node.right >= 0) this.queryStack[stackPtr++] = node.right;
      }
    }
  }
}

/**
 * Computes the closest point on triangle (a, b, c) to point (px, py, pz).
 * Writes result into `out` with zero allocations (Ericson, Real-Time Collision Detection).
 */
export function closestPointOnTriangle(
  px: number,
  py: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  out: Vec3Tuple
): void {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const apx = px - a[0];
  const apy = py - a[1];
  const apz = pz - a[2];

  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    out[0] = a[0];
    out[1] = a[1];
    out[2] = a[2];
    return;
  }

  const bpx = px - b[0];
  const bpy = py - b[1];
  const bpz = pz - b[2];
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) {
    out[0] = b[0];
    out[1] = b[1];
    out[2] = b[2];
    return;
  }

  const vc = d1 * d4 - d3 * d2;
  const denomAB = d1 - d3;
  if (vc <= 0 && d1 >= 0 && d3 <= 0 && denomAB > 1e-20) {
    const v = d1 / denomAB;
    out[0] = a[0] + v * abx;
    out[1] = a[1] + v * aby;
    out[2] = a[2] + v * abz;
    return;
  }

  const cpx = px - c[0];
  const cpy = py - c[1];
  const cpz = pz - c[2];
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) {
    out[0] = c[0];
    out[1] = c[1];
    out[2] = c[2];
    return;
  }

  const vb = d5 * d2 - d1 * d6;
  const denomAC = d2 - d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0 && denomAC > 1e-20) {
    const w = d2 / denomAC;
    out[0] = a[0] + w * acx;
    out[1] = a[1] + w * acy;
    out[2] = a[2] + w * acz;
    return;
  }

  const va = d3 * d6 - d5 * d4;
  const d43 = d4 - d3;
  const d56 = d5 - d6;
  const denomBC = d43 + d56;
  if (va <= 0 && d43 >= 0 && d56 >= 0 && denomBC > 1e-20) {
    const w = d43 / denomBC;
    out[0] = b[0] + w * (c[0] - b[0]);
    out[1] = b[1] + w * (c[1] - b[1]);
    out[2] = b[2] + w * (c[2] - b[2]);
    return;
  }

  const sum = va + vb + vc;
  if (!(sum > 1e-24)) {
    // Degenerate zero-area / collinear triangle fallback: project onto longest edge (or vertex a)
    const abLenSq = abx * abx + aby * aby + abz * abz;
    const acLenSq = acx * acx + acy * acy + acz * acz;
    const bcx = c[0] - b[0];
    const bcy = c[1] - b[1];
    const bcz = c[2] - b[2];
    const bcLenSq = bcx * bcx + bcy * bcy + bcz * bcz;
    if (abLenSq >= acLenSq && abLenSq >= bcLenSq && abLenSq > 1e-20) {
      const t = Math.max(0, Math.min(1, d1 / abLenSq));
      out[0] = a[0] + t * abx;
      out[1] = a[1] + t * aby;
      out[2] = a[2] + t * abz;
    } else if (acLenSq >= bcLenSq && acLenSq > 1e-20) {
      const t = Math.max(0, Math.min(1, d2 / acLenSq));
      out[0] = a[0] + t * acx;
      out[1] = a[1] + t * acy;
      out[2] = a[2] + t * acz;
    } else if (bcLenSq > 1e-20) {
      const t = Math.max(
        0,
        Math.min(1, (bcx * bpx + bcy * bpy + bcz * bpz) / bcLenSq)
      );
      out[0] = b[0] + t * bcx;
      out[1] = b[1] + t * bcy;
      out[2] = b[2] + t * bcz;
    } else {
      out[0] = a[0];
      out[1] = a[1];
      out[2] = a[2];
    }
    return;
  }

  const denom = 1 / sum;
  const v = vb * denom;
  const w = vc * denom;
  out[0] = a[0] + abx * v + acx * w;
  out[1] = a[1] + aby * v + acy * w;
  out[2] = a[2] + abz * v + acz * w;
}

/**
 * Evaluates a triangle's interpolated per-vertex smooth normal (`tri.smoothNormals`)
 * at world point `(px, py, pz)` using clamped barycentric coordinates.
 * Falls back cleanly to `tri.normal` if smooth normals are absent, degenerate, or
 * deviate too far from the geometric face normal. Zero heap allocations.
 */
export function interpolateTriangleSmoothNormal(
  tri: PhysicsTriangle,
  px: number,
  py: number,
  pz: number,
  out: Vec3Tuple
): boolean {
  const sn = tri.smoothNormals;
  if (!sn) {
    out[0] = tri.normal[0];
    out[1] = tri.normal[1];
    out[2] = tri.normal[2];
    return false;
  }

  const a = tri.a;
  const b = tri.b;
  const c = tri.c;
  const v0x = b[0] - a[0];
  const v0y = b[1] - a[1];
  const v0z = b[2] - a[2];
  const v1x = c[0] - a[0];
  const v1y = c[1] - a[1];
  const v1z = c[2] - a[2];
  const v2x = px - a[0];
  const v2y = py - a[1];
  const v2z = pz - a[2];

  const d00 = v0x * v0x + v0y * v0y + v0z * v0z;
  const d01 = v0x * v1x + v0y * v1y + v0z * v1z;
  const d11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const d20 = v2x * v0x + v2y * v0y + v2z * v0z;
  const d21 = v2x * v1x + v2y * v1y + v2z * v1z;
  const denom = d00 * d11 - d01 * d01;

  let wB = 1 / 3;
  let wC = 1 / 3;
  if (Math.abs(denom) > 1e-12) {
    wB = (d11 * d20 - d01 * d21) / denom;
    wC = (d00 * d21 - d01 * d20) / denom;
    // Clamp barycentric weights to the triangle domain [0, 1]
    if (wB < 0) wB = 0;
    else if (wB > 1) wB = 1;
    if (wC < 0) wC = 0;
    else if (wC > 1) wC = 1;
    const sumBC = wB + wC;
    if (sumBC > 1) {
      wB /= sumBC;
      wC /= sumBC;
    }
  }
  const wA = 1 - wB - wC;

  const nA = sn[0];
  const nB = sn[1];
  const nC = sn[2];
  const nx = wA * nA[0] + wB * nB[0] + wC * nC[0];
  const ny = wA * nA[1] + wB * nB[1] + wC * nC[1];
  const nz = wA * nA[2] + wB * nB[2] + wC * nC[2];
  const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (len <= 1e-6) {
    out[0] = tri.normal[0];
    out[1] = tri.normal[1];
    out[2] = tri.normal[2];
    return false;
  }
  const invLen = 1 / len;
  const rx = nx * invLen;
  const ry = ny * invLen;
  const rz = nz * invLen;
  // Sanity guard: interpolated normal must stay well aligned with the geometric face
  if (rx * tri.normal[0] + ry * tri.normal[1] + rz * tri.normal[2] < 0.65) {
    out[0] = tri.normal[0];
    out[1] = tri.normal[1];
    out[2] = tri.normal[2];
    return false;
  }
  out[0] = rx;
  out[1] = ry;
  out[2] = rz;
  return true;
}
