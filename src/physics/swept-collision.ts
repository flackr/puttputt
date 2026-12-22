import { detHypot3 } from '../core/det-math.ts';
import type { PhysicsTriangle, Vec3Tuple } from '../core/types.ts';

export interface SweptHit {
  t: number; // Earliest time of impact in [0, 1]
  triIndex: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  contactX: number;
  contactY: number;
  contactZ: number;
}

/**
 * Solves `a*t^2 + b*t + c = 0` for the smallest root in `[0, maxT]` where the
 * derivative is negative (approaching collision). Returns `-1` if no hit.
 */
function lowestQuadraticRoot(
  a: number,
  b: number,
  c: number,
  maxT: number
): number {
  if (Math.abs(a) < 1e-12) return -1;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return -1;
  const sqrtD = Math.sqrt(disc);
  const inv2a = 0.5 / a;
  let r1 = (-b - sqrtD) * inv2a;
  let r2 = (-b + sqrtD) * inv2a;
  if (r1 > r2) {
    const tmp = r1;
    r1 = r2;
    r2 = tmp;
  }
  if (r1 >= 0 && r1 <= maxT) return r1;
  if (r2 >= 0 && r2 <= maxT) return r2;
  return -1;
}

/**
 * Point-in-triangle test using 3D edge cross-products against triangle normal.
 */
function isPointInTriangle3D(
  px: number,
  py: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  n: Vec3Tuple
): boolean {
  // Edge AB
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const apx = px - a[0];
  const apy = py - a[1];
  const apz = pz - a[2];
  const c1x = aby * apz - abz * apy;
  const c1y = abz * apx - abx * apz;
  const c1z = abx * apy - aby * apx;
  if (c1x * n[0] + c1y * n[1] + c1z * n[2] < -1e-6) return false;

  // Edge BC
  const bcx = c[0] - b[0];
  const bcy = c[1] - b[1];
  const bcz = c[2] - b[2];
  const bpx = px - b[0];
  const bpy = py - b[1];
  const bpz = pz - b[2];
  const c2x = bcy * bpz - bcz * bpy;
  const c2y = bcz * bpx - bcx * bpz;
  const c2z = bcx * bpy - bcy * bpx;
  if (c2x * n[0] + c2y * n[1] + c2z * n[2] < -1e-6) return false;

  // Edge CA
  const cax = a[0] - c[0];
  const cay = a[1] - c[1];
  const caz = a[2] - c[2];
  const cpx = px - c[0];
  const cpy = py - c[1];
  const cpz = pz - c[2];
  const c3x = cay * cpz - caz * cpy;
  const c3y = caz * cpx - cax * cpz;
  const c3z = cax * cpy - cay * cpx;
  if (c3x * n[0] + c3y * n[1] + c3z * n[2] < -1e-6) return false;

  return true;
}

/**
 * Exact continuous swept sphere vs. single triangle test (face + 3 edges + 3 vertices)
 * along ray `P(t) = (p0x + dx*t, p0y + dy*t, p0z + dz*t)` for `t ∈ [0, bestHit.t]`.
 *
 * Updates `bestHit` in-place (zero allocations) if an earlier hit is found.
 */
export function sweepSphereAgainstTriangle(
  p0x: number,
  p0y: number,
  p0z: number,
  dx: number,
  dy: number,
  dz: number,
  radius: number,
  tri: PhysicsTriangle,
  triIndex: number,
  bestHit: SweptHit
): boolean {
  const n = tri.normal;
  const nx = n[0];
  const ny = n[1];
  const nz = n[2];

  // Moving along or away from triangle front face?
  const vn = dx * nx + dy * ny + dz * nz;
  if (vn >= -1e-9) {
    return false;
  }

  // Signed distance of sphere center at t=0 and t=1 to triangle plane
  const signedDist0 =
    (p0x - tri.a[0]) * nx + (p0y - tri.a[1]) * ny + (p0z - tri.a[2]) * nz;
  const signedDist1 = signedDist0 + vn;

  // Completely in front or behind the slab [-radius, +radius] during [0, 1]
  if (signedDist0 > radius && signedDist1 > radius) return false;
  if (signedDist0 < -radius) return false;

  let hitFound = false;

  // 1. Interior face impact
  if (signedDist0 >= radius - 1e-6) {
    const tPlane = (radius - signedDist0) / vn;
    if (tPlane >= 0 && tPlane <= bestHit.t) {
      const cx = p0x + dx * tPlane - nx * radius;
      const cy = p0y + dy * tPlane - ny * radius;
      const cz = p0z + dz * tPlane - nz * radius;
      if (isPointInTriangle3D(cx, cy, cz, tri.a, tri.b, tri.c, n)) {
        bestHit.t = tPlane;
        bestHit.triIndex = triIndex;
        bestHit.normalX = nx;
        bestHit.normalY = ny;
        bestHit.normalZ = nz;
        bestHit.contactX = cx;
        bestHit.contactY = cy;
        bestHit.contactZ = cz;
        return true;
      }
    }
  } else if (signedDist0 >= -1e-4) {
    // Already touching/slightly penetrating the plane at t=0 while moving into it
    const cx = p0x - nx * signedDist0;
    const cy = p0y - ny * signedDist0;
    const cz = p0z - nz * signedDist0;
    if (isPointInTriangle3D(cx, cy, cz, tri.a, tri.b, tri.c, n)) {
      bestHit.t = 0;
      bestHit.triIndex = triIndex;
      bestHit.normalX = nx;
      bestHit.normalY = ny;
      bestHit.normalZ = nz;
      bestHit.contactX = cx;
      bestHit.contactY = cy;
      bestHit.contactZ = cz;
      return true;
    }
  }

  const velLenSq = dx * dx + dy * dy + dz * dz;
  const rSq = radius * radius;

  // 2. Swept sphere vs. 3 vertices
  const verts = [tri.a, tri.b, tri.c];
  for (let i = 0; i < 3; i++) {
    const v = verts[i];
    const ox = p0x - v[0];
    const oy = p0y - v[1];
    const oz = p0z - v[2];
    const b = 2 * (dx * ox + dy * oy + dz * oz);
    if (b >= 0) continue; // moving away from vertex
    const c = ox * ox + oy * oy + oz * oz - rSq;
    const t = c <= 0 ? 0 : lowestQuadraticRoot(velLenSq, b, c, bestHit.t);
    if (t >= 0 && t <= bestHit.t) {
      const hnx = p0x + dx * t - v[0];
      const hny = p0y + dy * t - v[1];
      const hnz = p0z + dz * t - v[2];
      const len = detHypot3(hnx, hny, hnz);
      if (len > 1e-7) {
        const inv = 1 / len;
        const fnx = hnx * inv;
        const fny = hny * inv;
        const fnz = hnz * inv;
        if (fnx * dx + fny * dy + fnz * dz < 0) {
          bestHit.t = t;
          bestHit.triIndex = triIndex;
          bestHit.normalX = fnx;
          bestHit.normalY = fny;
          bestHit.normalZ = fnz;
          bestHit.contactX = v[0];
          bestHit.contactY = v[1];
          bestHit.contactZ = v[2];
          hitFound = true;
        }
      }
    }
  }

  // 3. Swept sphere vs. 3 triangle edges (infinite cylinder + segment clamp u ∈ [0, 1])
  for (let i = 0; i < 3; i++) {
    const va = verts[i];
    const vb = verts[(i + 1) % 3];
    const ex = vb[0] - va[0];
    const ey = vb[1] - va[1];
    const ez = vb[2] - va[2];
    const edgeLenSq = ex * ex + ey * ey + ez * ez;
    if (edgeLenSq < 1e-12) continue;

    const bx = va[0] - p0x;
    const by = va[1] - p0y;
    const bz = va[2] - p0z;

    const edgeDotVel = ex * dx + ey * dy + ez * dz;
    const edgeDotBase = ex * bx + ey * by + ez * bz;
    const baseLenSq = bx * bx + by * by + bz * bz;
    const velDotBase = dx * bx + dy * by + dz * bz;

    const a = edgeLenSq * -velLenSq + edgeDotVel * edgeDotVel;
    const b = edgeLenSq * (2 * velDotBase) - 2 * edgeDotVel * edgeDotBase;
    const c = edgeLenSq * (rSq - baseLenSq) + edgeDotBase * edgeDotBase;

    // Flip signs so leading coeff is positive for lowestQuadraticRoot
    const t = lowestQuadraticRoot(-a, -b, -c, bestHit.t);
    if (t >= 0 && t <= bestHit.t) {
      const u = (edgeDotVel * t - edgeDotBase) / edgeLenSq;
      if (u >= 0 && u <= 1) {
        const cx = va[0] + ex * u;
        const cy = va[1] + ey * u;
        const cz = va[2] + ez * u;
        const hnx = p0x + dx * t - cx;
        const hny = p0y + dy * t - cy;
        const hnz = p0z + dz * t - cz;
        const len = detHypot3(hnx, hny, hnz);
        if (len > 1e-7) {
          const inv = 1 / len;
          const fnx = hnx * inv;
          const fny = hny * inv;
          const fnz = hnz * inv;
          if (fnx * dx + fny * dy + fnz * dz < 0) {
            bestHit.t = t;
            bestHit.triIndex = triIndex;
            bestHit.normalX = fnx;
            bestHit.normalY = fny;
            bestHit.normalZ = fnz;
            bestHit.contactX = cx;
            bestHit.contactY = cy;
            bestHit.contactZ = cz;
            hitFound = true;
          }
        }
      }
    }
  }

  return hitFound;
}
