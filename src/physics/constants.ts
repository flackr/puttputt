import type { SurfaceMaterialId } from '../core/types.ts';

export const BALL_RADIUS = 0.02135; // Standard 42.7 mm golf ball diameter
export const BALL_MASS = 0.0459; // kg
export const CUP_RADIUS = 0.054; // Standard 108 mm golf cup diameter
export const CUP_DEPTH = 0.1; // 10 cm recessed depth
export const GRAVITY = 9.81; // m/s^2
export const FIXED_PHYSICS_DT = 1 / 240; // 240 Hz fixed substep

export const SLEEP_SPEED_THRESHOLD = 0.018; // m/s (quick rest on flat/gentle greens)
export const SLEEP_DURATION_SEC = 0.24; // seconds below threshold before resting
export const SLOW_SETTLE_SPEED_THRESHOLD = 0.055; // m/s (catches subtle creep/micro-oscillation on slopes)
export const SLOW_SETTLE_DURATION_SEC = 1.0; // seconds of subtle motion before settling to rest
export const MAX_BALL_SPEED = 14.0; // m/s clamp for stability

// Putter strike model constants
export const MIN_PUTTER_STRIKE_SPEED = 0.06; // m/s normal speed to register stroke
export const PUTTER_RESTITUTION = 0.78;
export const PUTTER_MASS_TRANSFER = 1.62; // Effective club-head to ball momentum ratio
export const PUTTER_TANGENTIAL_GRIP = 0.22; // Slight push/pull from off-axis swing path
export const PUTTER_STRIKE_COOLDOWN_SEC = 0.35;

export const BALL_BALL_RESTITUTION = 0.88;

export interface SurfacePhysicsProps {
  rollingFriction: number; // High-speed coefficient of rolling/skid resistance mu_r
  lowSpeedFrictionRatio?: number; // Fraction of rollingFriction at slow pure-rolling speed (0..1)
  staticSlopeThreshold: number; // sin(theta) below which a slow ball can come to rest
  restitution: number; // Normal bounce restitution e
  tangentialDamping: number; // Fraction of tangential velocity lost per bounce
  isHazard?: boolean;
  boostAccel?: number; // m/s^2 along boostDirection
}

export const ROLLING_FRICTION_HIGH_SPEED = 1.25; // m/s at which full high-speed friction applies

/**
 * Computes effective rolling friction coefficient as a smooth function of ball speed:
 * preserves full high-speed turf resistance while smoothly lowering friction into pure
 * rolling as the ball slows down.
 */
export function computeEffectiveRollingFriction(
  props: SurfacePhysicsProps,
  tangentialSpeed: number
): number {
  const lowRatio = props.lowSpeedFrictionRatio ?? 0.85;
  if (lowRatio >= 1) return props.rollingFriction;
  const u = Math.max(0, Math.min(1, tangentialSpeed / ROLLING_FRICTION_HIGH_SPEED));
  const smooth = u * u * (3 - 2 * u);
  return props.rollingFriction * (lowRatio + (1 - lowRatio) * smooth);
}

export const SURFACE_PHYSICS: Record<SurfaceMaterialId, SurfacePhysicsProps> = {
  fairway: {
    rollingFriction: 0.088,
    lowSpeedFrictionRatio: 0.45,
    staticSlopeThreshold: 0.044,
    restitution: 0.36,
    tangentialDamping: 0.08,
  },
  rough: {
    rollingFriction: 0.24,
    lowSpeedFrictionRatio: 0.8,
    staticSlopeThreshold: 0.14,
    restitution: 0.62,
    tangentialDamping: 0.12,
  },
  dirt: {
    rollingFriction: 0.3,
    lowSpeedFrictionRatio: 0.82,
    staticSlopeThreshold: 0.16,
    restitution: 0.25,
    tangentialDamping: 0.22,
  },
  sand: {
    rollingFriction: 0.55,
    lowSpeedFrictionRatio: 0.88,
    staticSlopeThreshold: 0.28,
    restitution: 0.08,
    tangentialDamping: 0.45,
  },
  ice: {
    rollingFriction: 0.008,
    lowSpeedFrictionRatio: 0.7,
    staticSlopeThreshold: 0.006,
    restitution: 0.55,
    tangentialDamping: 0.02,
  },
  wood_bumper: {
    rollingFriction: 0.025,
    lowSpeedFrictionRatio: 0.6,
    staticSlopeThreshold: 0.022,
    restitution: 0.76,
    tangentialDamping: 0.05,
  },
  elastic_bumper: {
    rollingFriction: 0.05,
    lowSpeedFrictionRatio: 0.5,
    staticSlopeThreshold: 0.04,
    restitution: 0.94,
    tangentialDamping: 0.02,
  },
  stone: {
    rollingFriction: 0.05,
    lowSpeedFrictionRatio: 0.5,
    staticSlopeThreshold: 0.04,
    restitution: 0.65,
    tangentialDamping: 0.06,
  },
  boost: {
    rollingFriction: 0.04,
    lowSpeedFrictionRatio: 0.45,
    staticSlopeThreshold: 0.035,
    restitution: 0.42,
    tangentialDamping: 0.04,
    boostAccel: 8.5,
  },
  oob: {
    rollingFriction: 0.15,
    staticSlopeThreshold: 0.1,
    restitution: 0.2,
    tangentialDamping: 0.2,
    isHazard: true,
  },
  water: {
    rollingFriction: 0.5,
    staticSlopeThreshold: 0.5,
    restitution: 0.05,
    tangentialDamping: 0.5,
    isHazard: false,
  },
  lava: {
    rollingFriction: 0.7,
    staticSlopeThreshold: 0.6,
    restitution: 0.04,
    tangentialDamping: 0.6,
    isHazard: true,
  },
};
