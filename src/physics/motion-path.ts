import { detCos, detSin } from '../core/det-math.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type { MotionEasingKind, MotionPath } from '../course/schema.ts';

export interface EvaluatedMotionPose {
  position: Vec3Tuple;
  /** Euler YXZ degrees: [yawDeg, pitchDeg, rollDeg] */
  rotation: Vec3Tuple;
  scale: Vec3Tuple;
}

const CUBIC_BEZIER_PARAMS: Record<
  Exclude<MotionEasingKind, 'linear'>,
  readonly [number, number, number, number]
> = {
  ease: [0.25, 0.1, 0.25, 1.0],
  'ease-in': [0.42, 0.0, 1.0, 1.0],
  'ease-out': [0.0, 0.0, 0.58, 1.0],
  'ease-in-out': [0.42, 0.0, 0.58, 1.0],
};

function sampleCubicBezier1D(p1: number, p2: number, s: number): number {
  const inv = 1 - s;
  return 3 * inv * inv * s * p1 + 3 * inv * s * s * p2 + s * s * s;
}

/**
 * Pure polynomial CSS cubic-bezier easing solver using deterministic bisection.
 * Uses only +, -, *, / so results are bit-for-bit identical across all JS engines.
 */
export function evalMotionEasing(easing: MotionEasingKind, u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (easing === 'linear') return u;

  const [x1, y1, x2, y2] =
    CUBIC_BEZIER_PARAMS[easing] ?? CUBIC_BEZIER_PARAMS.ease;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    const x = sampleCubicBezier1D(x1, x2, mid);
    if (x < u) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const s = (lo + hi) * 0.5;
  return sampleCubicBezier1D(y1, y2, s);
}

const IDENTITY_BASE_POSE: EvaluatedMotionPose = {
  position: [0, 0, 0],
  rotation: [0, 0, 0],
  scale: [1, 1, 1],
};

function writePose(src: EvaluatedMotionPose, out: EvaluatedMotionPose): void {
  out.position[0] = src.position[0];
  out.position[1] = src.position[1];
  out.position[2] = src.position[2];
  out.rotation[0] = src.rotation[0];
  out.rotation[1] = src.rotation[1];
  out.rotation[2] = src.rotation[2];
  out.scale[0] = src.scale[0];
  out.scale[1] = src.scale[1];
  out.scale[2] = src.scale[2];
}

function writeInterpolatedPose(
  from: EvaluatedMotionPose,
  to: EvaluatedMotionPose,
  e: number,
  out: EvaluatedMotionPose
): void {
  out.position[0] = from.position[0] + (to.position[0] - from.position[0]) * e;
  out.position[1] = from.position[1] + (to.position[1] - from.position[1]) * e;
  out.position[2] = from.position[2] + (to.position[2] - from.position[2]) * e;
  out.rotation[0] = from.rotation[0] + (to.rotation[0] - from.rotation[0]) * e;
  out.rotation[1] = from.rotation[1] + (to.rotation[1] - from.rotation[1]) * e;
  out.rotation[2] = from.rotation[2] + (to.rotation[2] - from.rotation[2]) * e;
  out.scale[0] = Math.max(
    0.02,
    from.scale[0] + (to.scale[0] - from.scale[0]) * e
  );
  out.scale[1] = Math.max(
    0.02,
    from.scale[1] + (to.scale[1] - from.scale[1]) * e
  );
  out.scale[2] = Math.max(
    0.02,
    from.scale[2] + (to.scale[2] - from.scale[2]) * e
  );
}

/**
 * Computes the total loop duration in seconds of a `MotionPath` whose base pose
 * acts as Node #1 (Start, with optional `startDelaySec`) and whose `keyframes`
 * represent Nodes #2..N.
 */
export function computeMotionCycleDuration(motion: MotionPath): number {
  const kfs = motion.keyframes;
  const n = kfs.length;
  if (n < 1) return 0;

  let total = Math.max(0, motion.startDelaySec ?? 0);
  // Forward pass: basePose -> kfs[0] -> ... -> kfs[n - 1]
  for (let i = 0; i < n; i++) {
    total += Math.max(0, kfs[i].durationSec || 0);
    total += Math.max(0, kfs[i].delaySec || 0);
  }
  if (motion.alternate) {
    // Reverse pass: kfs[n - 1] -> ... -> kfs[0] -> basePose (without double-dwelling endpoints)
    for (let i = n - 1; i >= 0; i--) {
      total += Math.max(0, kfs[i].durationSec || 0);
      if (i > 0) {
        total += Math.max(0, kfs[i - 1].delaySec || 0);
      }
    }
  }
  // When not alternating, the cycle ends at the last node and jumps cleanly back
  // to basePose (allowing seamless 0° -> 360° continuous spinners and reset loops).
  return total;
}

/**
 * Evaluates a `MotionPath` deterministically at `elapsedSec`, using `basePose`
 * as Node #1 (Start) and `motion.keyframes` as Nodes #2..N. Writes the
 * interpolated pose in-place into `out` with zero heap allocations!
 */
export function evaluateMotionPoseAt(
  motion: MotionPath,
  elapsedSec: number,
  out: EvaluatedMotionPose,
  basePose: EvaluatedMotionPose = IDENTITY_BASE_POSE
): void {
  const kfs = motion.keyframes;
  const n = kfs.length;
  if (n === 0 || motion.enabled === false) {
    writePose(basePose, out);
    return;
  }

  const total = computeMotionCycleDuration(motion);
  if (total <= 1e-6) {
    writePose(basePose, out);
    return;
  }

  const shifted = elapsedSec + (motion.phaseSec ?? 0);
  let t = shifted % total;
  if (t < 0) t += total;

  // 1. Optional dwell at Node #1 (base pose)
  const startDelay = Math.max(0, motion.startDelaySec ?? 0);
  if (startDelay > 1e-6) {
    if (t <= startDelay) {
      writePose(basePose, out);
      return;
    }
    t -= startDelay;
  }

  // 2. Forward pass: basePose -> kfs[0] -> ... -> kfs[n - 1]
  for (let i = 0; i < n; i++) {
    const from: EvaluatedMotionPose = i === 0 ? basePose : kfs[i - 1];
    const to = kfs[i];
    const dur = Math.max(0, to.durationSec || 0);
    if (dur > 1e-6) {
      if (t <= dur) {
        const e = evalMotionEasing(
          to.easing,
          Math.max(0, Math.min(1, t / dur))
        );
        writeInterpolatedPose(from, to, e, out);
        return;
      }
      t -= dur;
    }
    const dwell = Math.max(0, to.delaySec || 0);
    if (dwell > 1e-6) {
      if (t <= dwell) {
        writePose(to, out);
        return;
      }
      t -= dwell;
    }
  }

  // 3. Optional reverse pass (alternate): kfs[n - 1] -> ... -> kfs[0] -> basePose
  if (motion.alternate) {
    for (let i = n - 1; i >= 0; i--) {
      const from = kfs[i];
      const to: EvaluatedMotionPose = i === 0 ? basePose : kfs[i - 1];
      const dur = Math.max(0, from.durationSec || 0);
      if (dur > 1e-6) {
        if (t <= dur) {
          const e = evalMotionEasing(
            from.easing,
            Math.max(0, Math.min(1, t / dur))
          );
          writeInterpolatedPose(from, to, e, out);
          return;
        }
        t -= dur;
      }
      if (i > 0) {
        const dwell = Math.max(0, kfs[i - 1].delaySec || 0);
        if (dwell > 1e-6) {
          if (t <= dwell) {
            writePose(kfs[i - 1], out);
            return;
          }
          t -= dwell;
        }
      }
    }
    writePose(basePose, out);
    return;
  }

  writePose(kfs[n - 1], out);
}

/**
 * Composes a deterministic 4x4 column-major transform matrix for an Euler YXZ
 * pose `(position, [yawDeg, pitchDeg, rollDeg], scale)` directly into a 16-number array.
 */
export function writePoseMatrix(
  pose: EvaluatedMotionPose,
  outMat: Float64Array | number[]
): void {
  const yaw = (pose.rotation[0] * Math.PI) / 180;
  const pitch = (pose.rotation[1] * Math.PI) / 180;
  const roll = (pose.rotation[2] * Math.PI) / 180;
  const cy = detCos(yaw);
  const sy = detSin(yaw);
  const cx = detCos(pitch);
  const sx = detSin(pitch);
  const cz = detCos(roll);
  const sz = detSin(roll);

  const sxv = pose.scale[0];
  const syv = pose.scale[1];
  const szv = pose.scale[2];

  // R = Ry(yaw) * Rx(pitch) * Rz(roll)
  const r00 = cy * cz + sy * sx * sz;
  const r01 = -cy * sz + sy * sx * cz;
  const r02 = sy * cx;
  const r10 = cx * sz;
  const r11 = cx * cz;
  const r12 = -sx;
  const r20 = -sy * cz + cy * sx * sz;
  const r21 = sy * sz + cy * sx * cz;
  const r22 = cy * cx;

  // Column-major 4x4 matching THREE.Matrix4.elements
  outMat[0] = r00 * sxv;
  outMat[1] = r10 * sxv;
  outMat[2] = r20 * sxv;
  outMat[3] = 0;

  outMat[4] = r01 * syv;
  outMat[5] = r11 * syv;
  outMat[6] = r21 * syv;
  outMat[7] = 0;

  outMat[8] = r02 * szv;
  outMat[9] = r12 * szv;
  outMat[10] = r22 * szv;
  outMat[11] = 0;

  outMat[12] = pose.position[0];
  outMat[13] = pose.position[1];
  outMat[14] = pose.position[2];
  outMat[15] = 1;
}

export function hasActiveMotionPath(motion?: MotionPath | null): motion is MotionPath {
  return Boolean(
    motion &&
      motion.enabled !== false &&
      Array.isArray(motion.keyframes) &&
      motion.keyframes.length >= 1
  );
}
