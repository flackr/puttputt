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

    for (let i = 0; i < n; i++) {
      this.triOrder[i] = i;
      const t = triangles[i];
      centroidsX[i] = (t.a[0] + t.b[0] + t.c[0]) / 3;
      centroidsY[i] = (t.a[1] + t.b[1] + t.c[1]) / 3;
      centroidsZ[i] = (t.a[2] + t.b[2] + t.c[2]) / 3;
    }

    if (n > 0) {
      this.buildNode(0, n, centroidsX, centroidsY, centroidsZ);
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
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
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
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    out[0] = a[0] + w * acx;
    out[1] = a[1] + w * acy;
    out[2] = a[2] + w * acz;
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    out[0] = b[0] + w * (c[0] - b[0]);
    out[1] = b[1] + w * (c[1] - b[1]);
    out[2] = b[2] + w * (c[2] - b[2]);
    return;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom;
  const w = vc * denom;
  out[0] = a[0] + abx * v + acx * w;
  out[1] = a[1] + aby * v + acy * w;
  out[2] = a[2] + abz * v + acz * w;
}
