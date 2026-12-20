import type { QuatTuple, Vec3Tuple } from '../core/types.ts';
import {
  BALL_RADIUS,
  MAX_BALL_SPEED,
  MIN_PUTTER_STRIKE_SPEED,
  PUTTER_MASS_TRANSFER,
  PUTTER_RESTITUTION,
  PUTTER_STRIKE_COOLDOWN_SEC,
  PUTTER_TANGENTIAL_GRIP,
} from './constants.ts';

/**
 * Unified physical putter head state driven identically by:
 *  - WebXR 6DOF hand controllers
 *  - Desktop 1:1 mouse swing
 *  - Mobile touch swipe swing
 *  - Mobile "Magic Window" arm's-length phone swing
 */
export interface PutterHeadState {
  active: boolean; // Armed / able to strike ball
  visible: boolean; // Whether 3D putter mesh should render
  position: Vec3Tuple; // World-space center of putter head
  previousPosition: Vec3Tuple; // Position at start of frame/substep
  velocity: Vec3Tuple; // Filtered linear velocity (m/s)
  faceNormal: Vec3Tuple; // Unit vector pointing out of striking face (forward)
  rightAxis: Vec3Tuple; // Unit vector along clubface width (heel -> toe)
  upAxis: Vec3Tuple; // Unit vector up along clubface height
  orientation: QuatTuple; // Quaternion for visual rendering
  halfWidth: number; // ~0.06 m (12 cm putter blade width)
  halfHeight: number; // ~0.022 m
  halfThickness: number; // ~0.022 m
}

export interface PutterStrikeResult {
  struck: boolean;
  impactSpeed: number;
  sweetSpotFactor: number; // 1.0 dead center -> ~0.88 at toe/heel
  newBallVelocity: Vec3Tuple;
}

export function createDefaultPutterState(): PutterHeadState {
  return {
    active: false,
    visible: false,
    position: [0, 0.03, 0],
    previousPosition: [0, 0.03, 0],
    velocity: [0, 0, 0],
    faceNormal: [0, 0, -1],
    rightAxis: [1, 0, 0],
    upAxis: [0, 1, 0],
    orientation: [0, 0, 0, 1],
    halfWidth: 0.062,
    halfHeight: 0.024,
    halfThickness: 0.024,
  };
}

export interface StrikeableBall {
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  strikeCooldown: number;
}

/**
 * Sweeps the physical putter head from `previousPosition` to `position` against
 * a golf ball sphere and computes momentum transfer using face normal, swing
 * path, and sweet-spot offset.
 */
export function resolvePutterImpact(
  putter: PutterHeadState,
  ball: StrikeableBall,
  allowMovingStrike = false
): PutterStrikeResult | null {
  if (!putter.active || ball.sunk || ball.strikeCooldown > 0) {
    return null;
  }
  if (!allowMovingStrike && !ball.atRest) {
    return null;
  }

  // Swept closest approach between putter segment (prev -> curr) and ball center
  const dx = putter.position[0] - putter.previousPosition[0];
  const dy = putter.position[1] - putter.previousPosition[1];
  const dz = putter.position[2] - putter.previousPosition[2];
  const segLenSq = dx * dx + dy * dy + dz * dz;

  let t = 1;
  if (segLenSq > 1e-10) {
    const bx = ball.position[0] - putter.previousPosition[0];
    const by = ball.position[1] - putter.previousPosition[1];
    const bz = ball.position[2] - putter.previousPosition[2];
    t = Math.max(0, Math.min(1, (bx * dx + by * dy + bz * dz) / segLenSq));
  }

  const px = putter.previousPosition[0] + dx * t;
  const py = putter.previousPosition[1] + dy * t;
  const pz = putter.previousPosition[2] + dz * t;

  // Express ball center in putter OBB local coordinates
  const rx = ball.position[0] - px;
  const ry = ball.position[1] - py;
  const rz = ball.position[2] - pz;

  const localForward =
    rx * putter.faceNormal[0] +
    ry * putter.faceNormal[1] +
    rz * putter.faceNormal[2];
  const localRight =
    rx * putter.rightAxis[0] +
    ry * putter.rightAxis[1] +
    rz * putter.rightAxis[2];
  const localUp =
    rx * putter.upAxis[0] + ry * putter.upAxis[1] + rz * putter.upAxis[2];

  // Clamp to putter head OBB extents to measure sphere-OBB distance
  const cx = Math.max(-putter.halfWidth, Math.min(putter.halfWidth, localRight));
  const cy = Math.max(-putter.halfHeight, Math.min(putter.halfHeight, localUp));
  const cz = Math.max(
    -putter.halfThickness,
    Math.min(putter.halfThickness, localForward)
  );

  const ox = localRight - cx;
  const oy = localUp - cy;
  const oz = localForward - cz;
  const distSq = ox * ox + oy * oy + oz * oz;

  if (distSq > BALL_RADIUS * BALL_RADIUS) {
    return null;
  }

  // Compute relative velocity along striking face normal (supports two-sided blade!)
  const relVx = putter.velocity[0] - ball.velocity[0];
  const relVy = putter.velocity[1] - ball.velocity[1];
  const relVz = putter.velocity[2] - ball.velocity[2];

  let nx = putter.faceNormal[0];
  let ny = putter.faceNormal[1];
  let nz = putter.faceNormal[2];
  let vNormal = relVx * nx + relVy * ny + relVz * nz;

  // Support striking with either face of a symmetric blade putter
  if (vNormal < -MIN_PUTTER_STRIKE_SPEED && localForward < 0) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    vNormal = -vNormal;
  }

  if (vNormal < MIN_PUTTER_STRIKE_SPEED) {
    return null;
  }

  // Keep putt velocity mostly horizontal (flat putter face loft ~2 deg)
  const horizLen = Math.hypot(nx, nz);
  if (horizLen > 1e-5) {
    nx /= horizLen;
    nz /= horizLen;
    ny = 0.025; // subtle loft
    const normLen = Math.hypot(nx, ny, nz);
    nx /= normLen;
    ny /= normLen;
    nz /= normLen;
  }

  // Sweet-spot factor: off-center hits toward heel/toe lose a little energy and deflect slightly
  const offsetNorm = Math.min(1, Math.abs(localRight) / Math.max(0.01, putter.halfWidth));
  const sweetSpotFactor = 1.0 - 0.1 * offsetNorm * offsetNorm;
  const twistDeflect = (localRight / Math.max(0.01, putter.halfWidth)) * 0.055;

  // Tangential swing component along clubface right axis (subtle push/pull on diagonal swings)
  const vTangential =
    relVx * putter.rightAxis[0] +
    relVy * putter.rightAxis[1] +
    relVz * putter.rightAxis[2];

  const impulseSpeed = Math.min(
    MAX_BALL_SPEED,
    vNormal * PUTTER_MASS_TRANSFER * (0.5 + 0.5 * PUTTER_RESTITUTION) * sweetSpotFactor
  );

  const lateralSpeed =
    vTangential * PUTTER_TANGENTIAL_GRIP + impulseSpeed * twistDeflect;

  const newVx = ball.velocity[0] + nx * impulseSpeed + putter.rightAxis[0] * lateralSpeed;
  const newVy = Math.max(0, ball.velocity[1] + ny * impulseSpeed);
  const newVz = ball.velocity[2] + nz * impulseSpeed + putter.rightAxis[2] * lateralSpeed;

  const totalSpeed = Math.hypot(newVx, newVy, newVz);
  const scale = totalSpeed > MAX_BALL_SPEED ? MAX_BALL_SPEED / totalSpeed : 1;

  ball.velocity[0] = newVx * scale;
  ball.velocity[1] = newVy * scale;
  ball.velocity[2] = newVz * scale;
  ball.atRest = false;
  ball.strikeCooldown = PUTTER_STRIKE_COOLDOWN_SEC;

  return {
    struck: true,
    impactSpeed: totalSpeed * scale,
    sweetSpotFactor,
    newBallVelocity: [ball.velocity[0], ball.velocity[1], ball.velocity[2]],
  };
}
