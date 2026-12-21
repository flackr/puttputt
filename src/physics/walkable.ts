import type { PhysicsTriangle, Vec3Tuple } from '../core/types.ts';
import { TriangleBVH, closestPointOnTriangle } from './bvh.ts';

export interface WalkStepResult {
  x: number;
  y: number;
  z: number;
  supported: boolean;
}

export interface WalkColliderOptions {
  playerRadius?: number;
  maxStepUp?: number;
  bodyHeight?: number;
}

const DEFAULT_PLAYER_RADIUS = 0.26;
const DEFAULT_MAX_STEP_UP = 0.52;
const DEFAULT_BODY_HEIGHT = 1.65;

// 5-point foot footprint (center + 8 cm cross) bridges tiny 5.4 cm golf cup holes
const FOOT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0.08, 0],
  [-0.08, 0],
  [0, 0.08],
  [0, -0.08],
];

/**
 * Deterministic, headless-testable character walking & teleport collider built
 * over the unified course `TriangleBVH`.
 *
 * - Steps smoothly up/down across greens, ramps, mounds, wood curbs, low
 *   obstacles, benches, and pavilion decks (`<= maxStepUp`).
 * - Ignores overhead roofs/canopies above `currentFootY + maxStepUp`.
 * - Smoothly blocks and slides around tall solid obstacles (pavilion posts,
 *   signboards, tree trunks, tall boulders) at waist/chest height.
 * - Zero per-frame heap allocations.
 */
export class WalkableCollider {
  private readonly bvh: TriangleBVH;
  private readonly triangles: readonly PhysicsTriangle[];
  private readonly scratchIndices: number[] = [];
  private readonly scratchClosest: Vec3Tuple = [0, 0, 0];

  constructor(triangles: readonly PhysicsTriangle[], existingBvh?: TriangleBVH) {
    this.triangles = triangles;
    this.bvh = existingBvh ?? new TriangleBVH(triangles);
  }

  /**
   * Samples the highest walkable surface (`normal.y >= 0.45`) at `(x, z)` that
   * does not exceed `currentFootY + maxStepUp` (so roofs overhead are ignored).
   */
  sampleSinglePointHeight(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp = DEFAULT_MAX_STEP_UP
  ): number | null {
    const maxY = currentFootY + maxStepUp;
    const minY = currentFootY - 4.5;
    this.scratchIndices.length = 0;
    this.bvh.queryAABB(
      x - 0.02,
      minY,
      z - 0.02,
      x + 0.02,
      maxY + 0.05,
      z + 0.02,
      this.scratchIndices
    );

    let bestY = -Infinity;
    let found = false;

    for (let i = 0; i < this.scratchIndices.length; i++) {
      const tri = this.triangles[this.scratchIndices[i]];
      if (tri.nonWalkable) continue;
      if (tri.normal[1] < 0.45 && !tri.walkableBase) continue;

      const ax = tri.a[0];
      const az = tri.a[2];
      const bx = tri.b[0];
      const bz = tri.b[2];
      const cx = tri.c[0];
      const cz = tri.c[2];

      const denom = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(denom) < 1e-8) continue;

      const w1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denom;
      const w2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denom;
      const w3 = 1 - w1 - w2;

      if (w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4) {
        const y = w1 * tri.a[1] + w2 * tri.b[1] + w3 * tri.c[1];
        if (y <= maxY && y >= minY && y > bestY) {
          bestY = y;
          found = true;
        }
      }
    }

    return found ? bestY : null;
  }

  /**
   * Samples walkable foot height over a small 8 cm foot disk so the player
   * glides cleanly across cut 3D golf cups without dipping into them while
   * accurately stepping onto slopes, ramps, curbs, and low obstacles.
   */
  sampleGroundHeight(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp = DEFAULT_MAX_STEP_UP
  ): number | null {
    // Prefer exact center first; fall back to foot perimeter only if center is
    // over a cup cutout or tiny gap, OR if stepping up onto a solid surface.
    const centerY = this.sampleSinglePointHeight(x, z, currentFootY, maxStepUp);
    let bestY = centerY ?? -Infinity;
    let found = centerY !== null;

    for (let k = 1; k < FOOT_OFFSETS.length; k++) {
      const sy = this.sampleSinglePointHeight(
        x + FOOT_OFFSETS[k][0],
        z + FOOT_OFFSETS[k][1],
        currentFootY,
        maxStepUp
      );
      if (sy !== null && (!found || sy > bestY)) {
        bestY = sy;
        found = true;
      }
    }

    return found ? bestY : null;
  }

  /**
   * Resolves a horizontal walking step from `(prevX, prevFootY, prevZ)` toward
   * `(targetX, targetZ)`:
   *  1. Pushes out of tall solid obstacles (`prevFootY + maxStepUp .. bodyHeight`)
   *  2. Samples the walkable ground/obstacle height beneath the resolved foot
   *  3. Keeps the player on supported terrain (sliding along island edges)
   */
  resolveWalkMove(
    prevX: number,
    prevFootY: number,
    prevZ: number,
    targetX: number,
    targetZ: number,
    out: WalkStepResult,
    options: WalkColliderOptions = {}
  ): WalkStepResult {
    const radius = options.playerRadius ?? DEFAULT_PLAYER_RADIUS;
    const maxStepUp = options.maxStepUp ?? DEFAULT_MAX_STEP_UP;
    const bodyHeight = options.bodyHeight ?? DEFAULT_BODY_HEIGHT;

    let x = targetX;
    let z = targetZ;

    // 1. Horizontal slide-out against tall solid obstacles (above step-up height)
    const bodyMinY = prevFootY + maxStepUp;
    const bodyMaxY = prevFootY + bodyHeight;
    const checkY1 = bodyMinY + 0.14;
    const checkY2 = prevFootY + Math.min(bodyHeight - 0.25, 1.25);

    for (let iter = 0; iter < 2; iter++) {
      this.scratchIndices.length = 0;
      this.bvh.queryAABB(
        x - radius,
        bodyMinY,
        z - radius,
        x + radius,
        bodyMaxY,
        z + radius,
        this.scratchIndices
      );

      for (let i = 0; i < this.scratchIndices.length; i++) {
        const tri = this.triangles[this.scratchIndices[i]];
        // Ignore flat floors and overhead roofs; collide with steep obstacle walls
        if (Math.abs(tri.normal[1]) > 0.65) continue;

        for (let hPass = 0; hPass < 2; hPass++) {
          const cy = hPass === 0 ? checkY1 : checkY2;
          closestPointOnTriangle(
            x,
            cy,
            z,
            tri.a,
            tri.b,
            tri.c,
            this.scratchClosest
          );
          const cpY = this.scratchClosest[1];
          if (cpY < bodyMinY - 0.04 || cpY > bodyMaxY + 0.04) continue;

          const dx = x - this.scratchClosest[0];
          const dz = z - this.scratchClosest[2];
          const distSq = dx * dx + dz * dz;
          if (distSq < radius * radius) {
            if (distSq > 1e-8) {
              const dist = Math.sqrt(distSq);
              const push = radius - dist;
              x += (dx / dist) * push;
              z += (dz / dist) * push;
            } else {
              const nLen = Math.hypot(tri.normal[0], tri.normal[2]) || 1;
              x += (tri.normal[0] / nLen) * radius;
              z += (tri.normal[2] / nLen) * radius;
            }
          }
        }
      }
    }

    // 2. Sample walkable surface height beneath the new (x, z)
    let footY = this.sampleGroundHeight(x, z, prevFootY, maxStepUp);
    if (footY !== null) {
      out.x = x;
      out.y = footY;
      out.z = z;
      out.supported = true;
      return out;
    }

    // Try sliding along X or Z alone if stepping off the island perimeter
    footY = this.sampleGroundHeight(x, prevZ, prevFootY, maxStepUp);
    if (footY !== null) {
      out.x = x;
      out.y = footY;
      out.z = prevZ;
      out.supported = true;
      return out;
    }

    footY = this.sampleGroundHeight(prevX, z, prevFootY, maxStepUp);
    if (footY !== null) {
      out.x = prevX;
      out.y = footY;
      out.z = z;
      out.supported = true;
      return out;
    }

    // Fallback: stay at previous supported position
    const fallbackY =
      this.sampleGroundHeight(prevX, prevZ, prevFootY, maxStepUp) ?? prevFootY;
    out.x = prevX;
    out.y = fallbackY;
    out.z = prevZ;
    out.supported = false;
    return out;
  }

  /**
   * Checks if a VR teleport arc sample `(x, arcY, z)` has reached or passed a
   * walkable surface directly beneath it (allowing teleporting onto elevated
   * ramps, upper greens, and pavilion decks while ignoring roofs above).
   */
  sampleTeleportSurface(x: number, arcY: number, z: number): number | null {
    const groundY = this.sampleSinglePointHeight(x, z, arcY, 0.25);
    if (groundY !== null && arcY <= groundY + 0.05) {
      return groundY;
    }
    return null;
  }
}
