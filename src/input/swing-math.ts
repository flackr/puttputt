import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';

export const PUTTER_ADDRESS_OFFSET = -0.11; // 11 cm behind the ball at address
export const PUTTER_HEAD_REST_HEIGHT = 0.024; // Center of putter face above turf

export interface LocalSwingCoords {
  /** Signed position along aim line: negative = backswing, 0 = ball center, positive = follow-through */
  forwardOffset: number;
  /** Signed lateral drift perpendicular to aim line (meters) */
  lateralOffset: number;
  /** Clubface yaw twist relative to aim line (radians, + = left/pull, - = right/push) */
  faceTwistRad: number;
  /** Whether putter is armed and able to strike */
  armed: boolean;
  /** Whether putter should be rendered */
  visible: boolean;
}

const scratchQuat = new THREE.Quaternion();
const scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');

/**
 * Converts local swing coordinates (used identically by Desktop Mouse, Mobile
 * Touch Swipe, and Mobile "Magic Window" Motion) into a world-space physical
 * `PutterHeadState` with pendulum arc lift, face twist, and filtered velocity.
 */
export function updatePutterStateFromLocalSwing(
  out: PutterHeadState,
  ballPos: Vec3Tuple,
  aimYawRad: number,
  swing: LocalSwingCoords,
  dt: number,
  velocitySmoothing = 0.55
): void {
  // Save previous world position for swept strike detection
  out.previousPosition[0] = out.position[0];
  out.previousPosition[1] = out.position[1];
  out.previousPosition[2] = out.position[2];

  // Aim basis in XZ: forward = (-sin(yaw), 0, -cos(yaw)), right = (cos(yaw), 0, -sin(yaw))
  const sinY = Math.sin(aimYawRad);
  const cosY = Math.cos(aimYawRad);
  const fwdX = -sinY;
  const fwdZ = -cosY;
  const rightX = cosY;
  const rightZ = -sinY;

  // Natural gentle pendulum lift during backswing & follow-through
  const arcDist = swing.forwardOffset;
  const pendulumLift = Math.min(0.14, arcDist * arcDist * 0.24);

  const nextX =
    ballPos[0] + fwdX * swing.forwardOffset + rightX * swing.lateralOffset;
  const nextY = ballPos[1] + pendulumLift;
  const nextZ =
    ballPos[2] + fwdZ * swing.forwardOffset + rightZ * swing.lateralOffset;

  out.position[0] = nextX;
  out.position[1] = nextY;
  out.position[2] = nextZ;

  // Compute filtered linear velocity (m/s)
  if (dt > 1e-5) {
    const instVx = (nextX - out.previousPosition[0]) / dt;
    const instVy = (nextY - out.previousPosition[1]) / dt;
    const instVz = (nextZ - out.previousPosition[2]) / dt;
    const alpha = Math.max(0.15, Math.min(1, velocitySmoothing));
    out.velocity[0] = out.velocity[0] * (1 - alpha) + instVx * alpha;
    out.velocity[1] = out.velocity[1] * (1 - alpha) + instVy * alpha;
    out.velocity[2] = out.velocity[2] * (1 - alpha) + instVz * alpha;
  } else {
    out.velocity[0] = 0;
    out.velocity[1] = 0;
    out.velocity[2] = 0;
  }

  // Face orientation includes aimYaw + clubface twist + subtle pendulum pitch
  const faceYaw = aimYawRad + swing.faceTwistRad;
  const sinF = Math.sin(faceYaw);
  const cosF = Math.cos(faceYaw);
  out.faceNormal[0] = -sinF;
  out.faceNormal[1] = 0;
  out.faceNormal[2] = -cosF;

  out.rightAxis[0] = cosF;
  out.rightAxis[1] = 0;
  out.rightAxis[2] = -sinF;

  out.upAxis[0] = 0;
  out.upAxis[1] = 1;
  out.upAxis[2] = 0;

  // Slight pendulum pitch tilt proportional to swing offset
  const pendulumPitch = Math.max(-0.45, Math.min(0.45, swing.forwardOffset * 0.75));
  scratchEuler.set(pendulumPitch, faceYaw, 0, 'YXZ');
  scratchQuat.setFromEuler(scratchEuler);
  out.orientation[0] = scratchQuat.x;
  out.orientation[1] = scratchQuat.y;
  out.orientation[2] = scratchQuat.z;
  out.orientation[3] = scratchQuat.w;

  out.active = swing.armed;
  out.visible = swing.visible;
}

/**
 * Pure helper to compute yaw angle (radians) looking from `from` toward `to`
 * in Three.js (-Z forward convention).
 */
export function computeAimYawToward(from: Vec3Tuple, to: Vec3Tuple): number {
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (Math.hypot(dx, dz) < 1e-6) return 0;
  return Math.atan2(-dx, -dz);
}

export const COARSE_CUP_AIM_STEP_RAD = Math.PI / 6; // 30 degrees
export const COARSE_CUP_AIM_FAR_DIST_M = 2.0; // Full 30° rounding at >= 2.0 m from the cup
export const COARSE_CUP_AIM_EXACT_DIST_M = 0.1; // Perfectly accurate at <= 0.1 m from the cup

/**
 * Computes yaw angle toward `to`:
 * - At `>= 2.0 m` horizontal distance: rounded to the nearest `stepRad` (default 30°)
 *   so the hole is clearly in view without auto-lining up a dead-center putt.
 * - Between `2.0 m` and `0.1 m`: smoothly increases accuracy linearly toward the
 *   exact cup direction as the ball gets closer.
 * - At `<= 0.1 m`: returns the exact direction to the hole.
 */
export function computeCoarseAimYawToward(
  from: Vec3Tuple,
  to: Vec3Tuple,
  stepRad = COARSE_CUP_AIM_STEP_RAD
): number {
  const raw = computeAimYawToward(from, to);
  if (stepRad <= 1e-6) return raw;
  const dist = Math.hypot(to[0] - from[0], to[2] - from[2]);
  const span = COARSE_CUP_AIM_FAR_DIST_M - COARSE_CUP_AIM_EXACT_DIST_M;
  const coarseness =
    span > 1e-6
      ? Math.max(0, Math.min(1, (dist - COARSE_CUP_AIM_EXACT_DIST_M) / span))
      : 1;
  if (coarseness <= 0) return raw;
  const rounded = Math.round(raw / stepRad) * stepRad;
  return raw + (rounded - raw) * coarseness;
}
