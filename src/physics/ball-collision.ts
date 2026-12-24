import type { Vec3Tuple } from '../core/types.ts';
import { BALL_BALL_RESTITUTION, BALL_RADIUS } from './constants.ts';

export interface CollidableBall {
  id: string;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  /** True while the ball is inside the recessed cup opening (before or after capture) */
  inCup?: boolean;
  inPlay?: boolean;
}

export interface BallCollisionPairEvent {
  ballAId: string;
  ballBId: string;
  impactSpeed: number;
  point: Vec3Tuple;
}

export const BALL_SEPARATION_EPS = 0.002;
/** Distance threshold below which two balls are considered genuinely overlapping (not merely touching) */
export const BALL_OVERLAP_IGNORE_EPS = 0.0005;

export function makeBallPairKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
}

/**
 * Exact continuous swept sphere-vs-sphere TOI test for two linearly moving spheres:
 *   `A(t) = pA + dA * t`, `B(t) = pB + dB * t`, `t ∈ [0, maxT]`
 * with combined center-to-center collision radius `combinedRadius` (typically `2 * BALL_RADIUS`).
 *
 * Returns the earliest impact fraction `t ∈ [0, maxT]` where the spheres approach and touch,
 * or `-1` if they miss, move parallel, or are separating. Pure arithmetic, zero allocations.
 */
export function sweepSphereAgainstSphere(
  ax: number,
  ay: number,
  az: number,
  dax: number,
  day: number,
  daz: number,
  bx: number,
  by: number,
  bz: number,
  dbx: number,
  dby: number,
  dbz: number,
  combinedRadius: number,
  maxT: number
): number {
  const sx = bx - ax;
  const sy = by - ay;
  const sz = bz - az;
  const wx = dbx - dax;
  const wy = dby - day;
  const wz = dbz - daz;

  // Approaching test: d/dt |s + w*t|^2 at t=0 is 2 * (s · w).
  // If >= 0, spheres are moving parallel or already separating.
  const sDotW = sx * wx + sy * wy + sz * wz;
  if (sDotW >= -1e-12) return -1;

  const c = sx * sx + sy * sy + sz * sz - combinedRadius * combinedRadius;
  // Already touching or slightly overlapping while approaching -> immediate impact at t = 0
  if (c <= 0) return 0;

  const a = wx * wx + wy * wy + wz * wz;
  if (a < 1e-14) return -1;

  const disc = sDotW * sDotW - a * c;
  if (disc < 0) return -1;

  // Citardauq's formula avoids catastrophic cancellation when c is small and sDotW < 0
  const denom = -sDotW + Math.sqrt(disc);
  if (denom <= 1e-14) return -1;
  const t = c / denom;
  if (t >= 0 && t <= maxT) {
    return t;
  }
  return -1;
}

/**
 * Resolves a single elastic collision between two balls that have already been
 * advanced to their exact contact positions at TOI `hitT`. Applies minimal skin
 * separation, equal-mass elastic impulse, wakes both balls, and records the event.
 */
export function resolveSweptBallPairCollision(
  a: CollidableBall,
  b: CollidableBall,
  skinEps: number,
  outEvents?: BallCollisionPairEvent[]
): boolean {
  const minDist = BALL_RADIUS * 2;
  const dx = b.position[0] - a.position[0];
  const dy = b.position[1] - a.position[1];
  const dz = b.position[2] - a.position[2];
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq < 1e-12) return false;

  const dist = Math.sqrt(distSq);
  const invDist = 1 / dist;
  const nx = dx * invDist;
  const ny = dy * invDist;
  const nz = dz * invDist;

  // Ensure a clean micro-gap so the next TOI iteration in this substep does not re-hit at t=0
  const targetDist = minDist + skinEps;
  if (dist < targetDist) {
    const push = (targetDist - dist) * 0.5;
    a.position[0] -= nx * push;
    a.position[1] -= ny * push;
    a.position[2] -= nz * push;
    b.position[0] += nx * push;
    b.position[1] += ny * push;
    b.position[2] += nz * push;
  }

  const rvx = b.velocity[0] - a.velocity[0];
  const rvy = b.velocity[1] - a.velocity[1];
  const rvz = b.velocity[2] - a.velocity[2];
  const vn = rvx * nx + rvy * ny + rvz * nz;
  if (vn >= 0) return false;

  const jImp = -0.5 * (1 + BALL_BALL_RESTITUTION) * vn;
  a.velocity[0] -= nx * jImp;
  a.velocity[1] -= ny * jImp;
  a.velocity[2] -= nz * jImp;
  b.velocity[0] += nx * jImp;
  b.velocity[1] += ny * jImp;
  b.velocity[2] += nz * jImp;

  a.atRest = false;
  b.atRest = false;

  if (outEvents) {
    outEvents.push({
      ballAId: a.id,
      ballBId: b.id,
      impactSpeed: -vn,
      point: [
        (a.position[0] + b.position[0]) * 0.5,
        (a.position[1] + b.position[1]) * 0.5,
        (a.position[2] + b.position[2]) * 0.5,
      ],
    });
  }
  return true;
}

/**
 * Resolves pairwise elastic collisions between live golf balls on the same hole.
 * Wakes resting balls cleanly without incrementing their owner's stroke count.
 * Any pair listed in `ignoredPairs` (balls that started overlapping/intersecting)
 * is ignored until their centers cleanly separate past `2 * BALL_RADIUS + eps`.
 */
export function resolveBallCollisions(
  balls: CollidableBall[],
  outEvents?: BallCollisionPairEvent[],
  ignoredPairs?: Set<string>
): void {
  const minDist = BALL_RADIUS * 2;
  const minDistSq = minDist * minDist;
  const sepDist = minDist + BALL_SEPARATION_EPS;
  const sepDistSq = sepDist * sepDist;
  const hasIgnored = Boolean(ignoredPairs && ignoredPairs.size > 0);

  for (let i = 0; i < balls.length; i++) {
    const a = balls[i];
    if (a.sunk || a.inCup || a.inPlay === false) continue;

    for (let j = i + 1; j < balls.length; j++) {
      const b = balls[j];
      if (b.sunk || b.inCup || b.inPlay === false) continue;

      const dx = b.position[0] - a.position[0];
      const dy = b.position[1] - a.position[1];
      const dz = b.position[2] - a.position[2];
      const distSq = dx * dx + dy * dy + dz * dz;

      if (hasIgnored && ignoredPairs!.size > 0) {
        const key = makeBallPairKey(a.id, b.id);
        if (ignoredPairs!.has(key)) {
          if (distSq >= sepDistSq) {
            ignoredPairs!.delete(key);
          } else {
            continue;
          }
        }
      }

      if (a.atRest && b.atRest) continue;
      if (distSq >= minDistSq || distSq < 1e-12) continue;

      const dist = Math.sqrt(distSq);
      const nx = dx / dist;
      const ny = dy / dist;
      const nz = dz / dist;

      // Positional separation (half each)
      const pen = (minDist - dist) * 0.5;
      a.position[0] -= nx * pen;
      a.position[1] -= ny * pen;
      a.position[2] -= nz * pen;
      b.position[0] += nx * pen;
      b.position[1] += ny * pen;
      b.position[2] += nz * pen;

      // Relative velocity along collision normal
      const rvx = b.velocity[0] - a.velocity[0];
      const rvy = b.velocity[1] - a.velocity[1];
      const rvz = b.velocity[2] - a.velocity[2];
      const vn = rvx * nx + rvy * ny + rvz * nz;

      if (vn >= 0) continue; // already separating

      // Equal-mass elastic impulse
      const jImp = -0.5 * (1 + BALL_BALL_RESTITUTION) * vn;
      a.velocity[0] -= nx * jImp;
      a.velocity[1] -= ny * jImp;
      a.velocity[2] -= nz * jImp;
      b.velocity[0] += nx * jImp;
      b.velocity[1] += ny * jImp;
      b.velocity[2] += nz * jImp;

      a.atRest = false;
      b.atRest = false;

      if (outEvents) {
        outEvents.push({
          ballAId: a.id,
          ballBId: b.id,
          impactSpeed: -vn,
          point: [
            (a.position[0] + b.position[0]) * 0.5,
            (a.position[1] + b.position[1]) * 0.5,
            (a.position[2] + b.position[2]) * 0.5,
          ],
        });
      }
    }
  }
}
