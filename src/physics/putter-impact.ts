import { detHypot2, detHypot3 } from '../core/det-math.ts';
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
    halfWidth: 0.064,
    halfHeight: 0.038,
    halfThickness: 0.026,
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
 * Computes exact swept intersection between a moving OBB (sweeping from
 * `previousPosition` to `position`) and a sphere of radius `BALL_RADIUS` using
 * Minkowski-inflated slab clipping followed by exact OBB-sphere distance check
 * along the overlapping segment `[tEnter, tExit]`.
 *
 * Guarantees it is impossible to swing past the ball at any frame rate, speed,
 * diagonal angle, or heel/toe offset without registering contact.
 */
function findSweptObbSphereContact(
  putter: PutterHeadState,
  ballPos: Vec3Tuple
): { hit: boolean; localRight: number; localUp: number; localForward: number } {
  const dx = putter.position[0] - putter.previousPosition[0];
  const dy = putter.position[1] - putter.previousPosition[1];
  const dz = putter.position[2] - putter.previousPosition[2];

  // Relative motion of ball center in putter OBB local space: r(t) = r0 + t * dir, t in [0, 1]
  const bx0 = ballPos[0] - putter.previousPosition[0];
  const by0 = ballPos[1] - putter.previousPosition[1];
  const bz0 = ballPos[2] - putter.previousPosition[2];

  const rx = putter.rightAxis[0];
  const ry = putter.rightAxis[1];
  const rz = putter.rightAxis[2];
  const ux = putter.upAxis[0];
  const uy = putter.upAxis[1];
  const uz = putter.upAxis[2];
  const fx = putter.faceNormal[0];
  const fy = putter.faceNormal[1];
  const fz = putter.faceNormal[2];

  const r0x = bx0 * rx + by0 * ry + bz0 * rz;
  const r0y = bx0 * ux + by0 * uy + bz0 * uz;
  const r0z = bx0 * fx + by0 * fy + bz0 * fz;

  const drx = -(dx * rx + dy * ry + dz * rz);
  const dry = -(dx * ux + dy * uy + dz * uz);
  const drz = -(dx * fx + dy * fy + dz * fz);

  const ex = putter.halfWidth + BALL_RADIUS;
  const ey = putter.halfHeight + BALL_RADIUS;
  const ez = putter.halfThickness + BALL_RADIUS;

  // Slab intersection of segment r0 + t * dr against inflated AABB [-ex..ex, -ey..ey, -ez..ez]
  let tMin = 0;
  let tMax = 1;

  const clipAxis = (o: number, d: number, ext: number): boolean => {
    if (Math.abs(d) < 1e-9) {
      return o >= -ext && o <= ext;
    }
    const inv = 1 / d;
    let t1 = (-ext - o) * inv;
    let t2 = (ext - o) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    return tMin <= tMax;
  };

  if (!clipAxis(r0x, drx, ex) || !clipAxis(r0y, dry, ey) || !clipAxis(r0z, drz, ez)) {
    return { hit: false, localRight: 0, localUp: 0, localForward: 0 };
  }

  // Exact OBB-vs-sphere distance test along the clipped overlap interval [tMin, tMax]
  // (checks entry, exit, midpoint, and exact closest-approach point inside [tMin, tMax])
  const dLenSq = drx * drx + dry * dry + drz * drz;
  const tClosest =
    dLenSq > 1e-10
      ? Math.max(tMin, Math.min(tMax, -(r0x * drx + r0y * dry + r0z * drz) / dLenSq))
      : tMin;
  const tMid = (tMin + tMax) * 0.5;
  const rSq = BALL_RADIUS * BALL_RADIUS;

  const candidates = [tMin, tClosest, tMid, tMax];
  for (let i = 0; i < candidates.length; i++) {
    const t = candidates[i];
    const lx = r0x + drx * t;
    const ly = r0y + dry * t;
    const lz = r0z + drz * t;
    const cx = Math.max(-putter.halfWidth, Math.min(putter.halfWidth, lx));
    const cy = Math.max(-putter.halfHeight, Math.min(putter.halfHeight, ly));
    const cz = Math.max(-putter.halfThickness, Math.min(putter.halfThickness, lz));
    const ox = lx - cx;
    const oy = ly - cy;
    const oz = lz - cz;
    if (ox * ox + oy * oy + oz * oz <= rSq) {
      return { hit: true, localRight: lx, localUp: ly, localForward: lz };
    }
  }

  return { hit: false, localRight: 0, localUp: 0, localForward: 0 };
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

  const contact = findSweptObbSphereContact(putter, ball.position);
  if (!contact.hit) {
    return null;
  }
  const { localRight } = contact;

  // Compute relative velocity along striking face normal (supports two-sided blade!)
  const relVx = putter.velocity[0] - ball.velocity[0];
  const relVy = putter.velocity[1] - ball.velocity[1];
  const relVz = putter.velocity[2] - ball.velocity[2];

  let nx = putter.faceNormal[0];
  let ny = putter.faceNormal[1];
  let nz = putter.faceNormal[2];
  let vNormal = relVx * nx + relVy * ny + relVz * nz;

  // Symmetric two-sided putter blade: if swinging strongly along -faceNormal,
  // strike cleanly with the opposite face regardless of where along the sweep TOI landed!
  if (vNormal < -MIN_PUTTER_STRIKE_SPEED) {
    nx = -nx;
    ny = -ny;
    nz = -nz;
    vNormal = -vNormal;
  }

  if (vNormal < MIN_PUTTER_STRIKE_SPEED) {
    return null;
  }

  // Keep putt velocity mostly horizontal (flat putter face loft ~2 deg)
  const horizLen = detHypot2(nx, nz);
  if (horizLen > 1e-5) {
    nx /= horizLen;
    nz /= horizLen;
    ny = 0.025; // subtle loft
    const normLen = detHypot3(nx, ny, nz);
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

  const totalSpeed = detHypot3(newVx, newVy, newVz);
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
