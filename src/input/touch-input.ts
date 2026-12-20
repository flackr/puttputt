import type { Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import {
  PUTTER_ADDRESS_OFFSET,
  updatePutterStateFromLocalSwing,
} from './swing-math.ts';

export interface TouchSwipeSample {
  x: number;
  y: number;
  t: number; // milliseconds
}

export interface ComputedSwipeStrike {
  clubSpeed: number; // m/s (mapped cleanly through unified PutterHeadState impact)
  arcRad: number; // radians: + = swiped right of aim line, - = swiped left
}

const MAX_SWIPE_ARC_RAD = 0.6; // ±34 deg deliberate swipe-arc steering
const MAX_SWIPE_CLUB_SPEED = 4.8; // ~7.0 m/s max ball speed (plenty for ramps, never wild)
const MIN_SWIPE_CLUB_SPEED = 0.35; // gentle tap-in floor

/**
 * Pure deterministic mapper from recent touch swipe samples to putter club speed
 * and swipe-arc steering angle. Normalized to viewport height so feel is consistent
 * across all phone screen sizes.
 */
export function computeSwipeStrike(
  samples: readonly TouchSwipeSample[],
  viewportHeight: number
): ComputedSwipeStrike | null {
  if (samples.length < 2) return null;

  const end = samples[samples.length - 1];
  // Measure velocity over the last ~80 ms of the forward stroke
  let start = samples[0];
  for (let i = samples.length - 2; i >= 0; i--) {
    start = samples[i];
    if (end.t - start.t >= 80) break;
  }

  // Prefer the forward-moving portion (skip any downward backswing at start of window)
  for (let i = samples.length - 2; i >= 0; i--) {
    if (samples[i].t < start.t) break;
    if (samples[i].y > start.y) {
      start = samples[i];
    }
  }

  const dtSec = Math.max(0.016, (end.t - start.t) / 1000);
  const dxPx = end.x - start.x;
  const upPx = start.y - end.y; // screen +Y is down, so upward swipe is positive
  if (upPx < 14) return null;

  const vxPx = dxPx / dtSec;
  const vyUpPx = upPx / dtSec;
  const speedPx = Math.hypot(vxPx, vyUpPx);
  const refH = Math.max(480, viewportHeight || 740);
  const normSpeed = speedPx / refH; // viewport-heights per second

  if (normSpeed < 0.08) return null;

  // Responsive, predictable power curve calibrated to 0.125 mini-golf carpet friction:
  //  - gentle flick (~0.30 vh/s) -> ~0.8 m/s club (~0.5 m roll)
  //  - medium swipe (~1.0 vh/s)  -> ~2.0 m/s club (~2.8 m roll)
  //  - firm swipe   (~1.6 vh/s)  -> ~2.9 m/s club (~4.8 m roll)
  //  - fast flick   (~2.5+ vh/s) -> ~4.2–4.8 m/s club (climbs ramps smoothly)
  const clubSpeed = Math.max(
    MIN_SWIPE_CLUB_SPEED,
    Math.min(MAX_SWIPE_CLUB_SPEED, 0.18 + Math.pow(normSpeed, 0.85) * 1.82)
  );

  const arcRad = Math.max(
    -MAX_SWIPE_ARC_RAD,
    Math.min(MAX_SWIPE_ARC_RAD, Math.atan2(vxPx, Math.max(1, vyUpPx)))
  );

  return { clubSpeed, arcRad };
}

/**
 * Mobile touch-swipe putter input.
 * - Drag anywhere on the viewport (outside the PUTT pad) to rotate aim.
 * - Touch the bottom PUTT pad and swipe upward through the ball: your swipe
 *   speed and swipe-arc direction map directly into a crisp unified putter strike!
 */
export class TouchSwingInput {
  private readonly canvas: HTMLCanvasElement;
  private enabled = false;
  private aimOnly = false;
  private swingTouchId: number | null = null;
  private aimTouchId: number | null = null;
  private lastAimX = 0;
  private aimYawDelta = 0;

  private startX = 0;
  private startY = 0;
  private lowestY = 0;
  private samples: TouchSwipeSample[] = [];
  private pendingStrike: ComputedSwipeStrike | null = null;

  private forwardOffset = PUTTER_ADDRESS_OFFSET;
  private lateralOffset = 0;
  private faceTwistRad = 0;
  private followThroughTimer = 0;
  private followArcRad = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.canvas.addEventListener('touchstart', this.onCanvasTouchStart, {
      passive: false,
    });
    window.addEventListener('touchmove', this.onTouchMove, { passive: false });
    window.addEventListener('touchend', this.onTouchEnd);
    window.addEventListener('touchcancel', this.onTouchEnd);
  }

  setEnabled(enabled: boolean, aimOnly = false): void {
    this.enabled = enabled;
    this.aimOnly = aimOnly;
    if (!enabled || aimOnly) {
      this.swingTouchId = null;
      this.pendingStrike = null;
      this.samples = [];
      if (!enabled) {
        this.aimTouchId = null;
        this.resetLocal();
      }
    }
  }

  isArmed(): boolean {
    return this.swingTouchId !== null;
  }

  /**
   * Called by the on-screen mobile PUTT pad when the user touches down.
   */
  beginPadTouch(touch: Touch): void {
    if (!this.enabled || this.aimOnly) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.swingTouchId = touch.identifier;
    this.startX = touch.clientX;
    this.startY = touch.clientY;
    this.lowestY = touch.clientY;
    this.samples = [{ x: touch.clientX, y: touch.clientY, t: now }];
    this.pendingStrike = null;
    this.followThroughTimer = 0;
    this.forwardOffset = -0.14;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
  }

  notifyBallStruck(): void {
    this.swingTouchId = null;
    this.pendingStrike = null;
    this.samples = [];
    this.followThroughTimer = 0.28;
  }

  consumeAimYawDelta(): number {
    const d = this.aimYawDelta;
    this.aimYawDelta = 0;
    return d;
  }

  private resetLocal(): void {
    this.forwardOffset = PUTTER_ADDRESS_OFFSET;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.samples = [];
    this.pendingStrike = null;
  }

  private readonly onCanvasTouchStart = (e: TouchEvent): void => {
    if (!this.enabled) return;
    if (e.touches.length === 1 && this.swingTouchId === null) {
      const t = e.changedTouches[0];
      this.aimTouchId = t.identifier;
      this.lastAimX = t.clientX;
    }
  };

  private readonly onTouchMove = (e: TouchEvent): void => {
    if (!this.enabled) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const viewH = typeof window !== 'undefined' ? window.innerHeight || 740 : 740;

    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === this.swingTouchId && !this.aimOnly) {
        e.preventDefault();
        this.samples.push({ x: t.clientX, y: t.clientY, t: now });
        // Trim rolling history to last 140 ms (always keeping at least 2 samples)
        while (this.samples.length > 2 && now - this.samples[0].t > 140) {
          this.samples.shift();
        }
        if (t.clientY > this.lowestY) {
          this.lowestY = t.clientY;
        }

        const upFromLowest = this.lowestY - t.clientY;
        const dxFromStart = t.clientX - this.startX;
        const pullFromStart = t.clientY - this.startY; // + = pulled down, - = swiped up

        // Visual feedback: putter follows thumb smoothly back & up toward the ball
        this.forwardOffset = Math.max(
          -0.48,
          Math.min(-0.04, -0.14 - pullFromStart * 0.0014)
        );
        this.lateralOffset = Math.max(-0.05, Math.min(0.05, dxFromStart * 0.0003));
        this.faceTwistRad = Math.max(-0.35, Math.min(0.35, -dxFromStart * 0.0022));

        // Trigger crisply as soon as the swipe clearly crosses through the ball!
        if (upFromLowest >= 68) {
          const strike = computeSwipeStrike(this.samples, viewH);
          if (strike && strike.clubSpeed >= 0.45) {
            this.pendingStrike = strike;
            this.followArcRad = strike.arcRad;
            this.swingTouchId = null;
            this.samples = [];
          }
        }
      } else if (t.identifier === this.aimTouchId) {
        const dx = t.clientX - this.lastAimX;
        this.lastAimX = t.clientX;
        this.aimYawDelta -= dx * 0.0055;
      }
    }
  };

  private readonly onTouchEnd = (e: TouchEvent): void => {
    const viewH = typeof window !== 'undefined' ? window.innerHeight || 740 : 740;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === this.swingTouchId) {
        const upFromLowest = this.lowestY - t.clientY;
        if (upFromLowest >= 22) {
          const strike = computeSwipeStrike(this.samples, viewH);
          if (strike) {
            this.pendingStrike = strike;
            this.followArcRad = strike.arcRad;
          }
        }
        this.swingTouchId = null;
        this.samples = [];
        if (!this.pendingStrike) {
          this.resetLocal();
        }
      } else if (t.identifier === this.aimTouchId) {
        this.aimTouchId = null;
      }
    }
  };

  update(
    putterOut: PutterHeadState,
    ballPos: Vec3Tuple,
    ballAtRest: boolean,
    aimYawRad: number,
    dt: number
  ): void {
    if (!this.enabled || this.aimOnly) return;

    if (this.followThroughTimer > 0) {
      this.followThroughTimer = Math.max(0, this.followThroughTimer - dt);
      const progress = 1 - this.followThroughTimer / 0.28;
      this.forwardOffset = 0.04 + progress * 0.24;
      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        aimYawRad - this.followArcRad,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: 0,
          faceTwistRad: 0,
          armed: false,
          visible: true,
        },
        dt,
        0.35
      );
      return;
    }

    if (!ballAtRest) {
      this.swingTouchId = null;
      this.pendingStrike = null;
      putterOut.active = false;
      putterOut.visible = false;
      return;
    }

    // Fire the queued swipe strike straight through the unified physical PutterHeadState!
    if (this.pendingStrike) {
      const { clubSpeed, arcRad } = this.pendingStrike;
      this.pendingStrike = null;
      this.followArcRad = arcRad;

      const strikeYaw = aimYawRad - arcRad;
      const sinY = Math.sin(strikeYaw);
      const cosY = Math.cos(strikeYaw);
      const fwdX = -sinY;
      const fwdZ = -cosY;
      const rightX = cosY;
      const rightZ = -sinY;
      const headY = ballPos[1] + 0.008;

      putterOut.previousPosition = [
        ballPos[0] - fwdX * 0.09,
        headY,
        ballPos[2] - fwdZ * 0.09,
      ];
      putterOut.position = [
        ballPos[0] + fwdX * 0.04,
        headY,
        ballPos[2] + fwdZ * 0.04,
      ];
      putterOut.velocity = [fwdX * clubSpeed, 0, fwdZ * clubSpeed];
      putterOut.faceNormal = [fwdX, 0, fwdZ];
      putterOut.rightAxis = [rightX, 0, rightZ];
      const halfYaw = strikeYaw * 0.5;
      putterOut.orientation = [0, Math.sin(halfYaw), 0, Math.cos(halfYaw)];
      putterOut.active = true;
      putterOut.visible = true;
      return;
    }

    if (this.swingTouchId !== null) {
      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        aimYawRad,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: this.faceTwistRad,
          armed: false, // Strike fires cleanly from swipe velocity/arc rather than OBB brush
          visible: true,
        },
        dt,
        0.35
      );
    } else {
      const damp = 1 - Math.exp(-14 * dt);
      this.forwardOffset += (PUTTER_ADDRESS_OFFSET - this.forwardOffset) * damp;
      this.lateralOffset *= 1 - damp;
      this.faceTwistRad *= 1 - damp;

      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        aimYawRad,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: this.faceTwistRad,
          armed: false,
          visible: true,
        },
        dt,
        0.3
      );
    }
  }

  dispose(): void {
    this.canvas.removeEventListener('touchstart', this.onCanvasTouchStart);
    window.removeEventListener('touchmove', this.onTouchMove);
    window.removeEventListener('touchend', this.onTouchEnd);
    window.removeEventListener('touchcancel', this.onTouchEnd);
  }
}
