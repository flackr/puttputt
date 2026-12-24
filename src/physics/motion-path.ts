import { detCos, detSin } from '../core/det-math.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  MotionEasingKind,
  MotionKeyframe,
  MotionPath,
} from '../course/schema.ts';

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

interface MotionTimelineSegment {
  kind: 'dwell' | 'move';
  durationSec: number;
  from: MotionKeyframe;
  to: MotionKeyframe;
  easing: MotionEasingKind;
}

function buildMotionSchedule(motion: MotionPath): MotionTimelineSegment[] {
  const kfs = motion.keyframes;
  const n = kfs.length;
  if (n < 2) return [];

  const segs: MotionTimelineSegment[] = [];
  const pushDwell = (kf: MotionKeyframe) => {
    const d = Math.max(0, kf.delaySec || 0);
    if (d > 1e-6) {
      segs.push({ kind: 'dwell', durationSec: d, from: kf, to: kf, easing: 'linear' });
    }
  };
  const pushMove = (
    from: MotionKeyframe,
    to: MotionKeyframe,
    dur: number,
    easing: MotionEasingKind
  ) => {
    const d = Math.max(0, dur || 0);
    if (d > 1e-6) {
      segs.push({ kind: 'move', durationSec: d, from, to, easing });
    }
  };

  // Forward pass: dwell at node 0, then move into each node 1..n-1 and dwell there
  pushDwell(kfs[0]);
  for (let i = 1; i < n; i++) {
    pushMove(kfs[i - 1], kfs[i], kfs[i].durationSec, kfs[i].easing);
    pushDwell(kfs[i]);
  }

  if (motion.alternate) {
    // Reverse pass: walk back n-1 -> n-2 -> ... -> 0 without double-dwelling at endpoints
    for (let i = n - 1; i >= 1; i--) {
      pushMove(kfs[i], kfs[i - 1], kfs[i].durationSec, kfs[i].easing);
      if (i - 1 > 0) {
        pushDwell(kfs[i - 1]);
      }
    }
  } else {
    // Looping pass: wrap from last node back to node 0 using node 0's duration & easing
    pushMove(kfs[n - 1], kfs[0], kfs[0].durationSec, kfs[0].easing);
  }

  return segs;
}

export function computeMotionCycleDuration(motion: MotionPath): number {
  const segs = buildMotionSchedule(motion);
  let total = 0;
  for (let i = 0; i < segs.length; i++) {
    total += segs[i].durationSec;
  }
  return total;
}

function writeKeyframePose(kf: MotionKeyframe, out: EvaluatedMotionPose): void {
  out.position[0] = kf.position[0];
  out.position[1] = kf.position[1];
  out.position[2] = kf.position[2];
  out.rotation[0] = kf.rotation[0];
  out.rotation[1] = kf.rotation[1];
  out.rotation[2] = kf.rotation[2];
  out.scale[0] = kf.scale[0];
  out.scale[1] = kf.scale[1];
  out.scale[2] = kf.scale[2];
}

/**
 * Evaluates a `MotionPath` deterministically at `elapsedSec`, writing the
 * interpolated pose in-place into `out` (zero heap allocations in hot loops!).
 */
export function evaluateMotionPoseAt(
  motion: MotionPath,
  elapsedSec: number,
  out: EvaluatedMotionPose
): void {
  const kfs = motion.keyframes;
  if (kfs.length === 0) {
    out.position[0] = 0;
    out.position[1] = 0;
    out.position[2] = 0;
    out.rotation[0] = 0;
    out.rotation[1] = 0;
    out.rotation[2] = 0;
    out.scale[0] = 1;
    out.scale[1] = 1;
    out.scale[2] = 1;
    return;
  }
  if (kfs.length === 1 || motion.enabled === false) {
    writeKeyframePose(kfs[0], out);
    return;
  }

  const segs = buildMotionSchedule(motion);
  let total = 0;
  for (let i = 0; i < segs.length; i++) total += segs[i].durationSec;
  if (total <= 1e-6) {
    writeKeyframePose(kfs[0], out);
    return;
  }

  const shifted = elapsedSec + (motion.phaseSec ?? 0);
  let t = shifted % total;
  if (t < 0) t += total;

  let accum = 0;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (t <= accum + seg.durationSec || i === segs.length - 1) {
      if (seg.kind === 'dwell') {
        writeKeyframePose(seg.from, out);
        return;
      }
      const rawU = Math.max(
        0,
        Math.min(1, (t - accum) / Math.max(1e-6, seg.durationSec))
      );
      const e = evalMotionEasing(seg.easing, rawU);
      const a = seg.from;
      const b = seg.to;
      out.position[0] = a.position[0] + (b.position[0] - a.position[0]) * e;
      out.position[1] = a.position[1] + (b.position[1] - a.position[1]) * e;
      out.position[2] = a.position[2] + (b.position[2] - a.position[2]) * e;
      out.rotation[0] = a.rotation[0] + (b.rotation[0] - a.rotation[0]) * e;
      out.rotation[1] = a.rotation[1] + (b.rotation[1] - a.rotation[1]) * e;
      out.rotation[2] = a.rotation[2] + (b.rotation[2] - a.rotation[2]) * e;
      out.scale[0] = Math.max(
        0.02,
        a.scale[0] + (b.scale[0] - a.scale[0]) * e
      );
      out.scale[1] = Math.max(
        0.02,
        a.scale[1] + (b.scale[1] - a.scale[1]) * e
      );
      out.scale[2] = Math.max(
        0.02,
        a.scale[2] + (b.scale[2] - a.scale[2]) * e
      );
      return;
    }
    accum += seg.durationSec;
  }
  writeKeyframePose(kfs[0], out);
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
      motion.keyframes.length >= 2
  );
}
