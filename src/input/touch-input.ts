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

const MAX_SWIPE_ARC_RAD = 0.465; // ±26.6 deg deliberate swipe-arc steering (25% gentler than raw angle)
const SWIPE_ARC_SCALE = 0.75; // 25% softer steering sensitivity so straight swipes stay true
const MAX_SWIPE_CLUB_SPEED = 4.8; // ~7.0 m/s max ball speed (climbs ramps cleanly)
const MIN_SWIPE_CLUB_SPEED = 0.34; // gentle tap-in floor

/**
 * Pure deterministic mapper from a continuous upward touch swipe (starting from
 * the bottom Putt button upwards) into:
 *  - `clubSpeed`: blended from peak upward velocity + total upward stroke travel
 *  - `arcRad`: steering angle of the upward stroke relative to aim line
 */
export function computeSwipeStrike(
  samples: readonly TouchSwipeSample[],
  viewportHeight: number
): ComputedSwipeStrike | null {
  if (samples.length < 2) return null;

  // Locate the bottom-most point of the gesture (handles both direct upward swipes
  // and pull-down-then-swipe-up strokes seamlessly!)
  let lowestIdx = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].y >= samples[lowestIdx].y) {
      lowestIdx = i;
    }
  }
  // If user ended at the bottom-most point (swiped downward), ignore
  if (lowestIdx >= samples.length - 1) return null;

  const start = samples[lowestIdx];
  const end = samples[samples.length - 1];
  const totalUpPx = start.y - end.y;
  const totalDxPx = end.x - start.x;
  if (totalUpPx < 22) return null;

  const refH = Math.max(480, viewportHeight || 740);

  // Measure velocity across the active upward release window (~110 ms before release)
  let velIdx = lowestIdx;
  for (let i = samples.length - 2; i >= lowestIdx; i--) {
    velIdx = i;
    if (end.t - samples[i].t >= 110) break;
  }
  const velStart = samples[velIdx];
  const velDtSec = Math.max(0.016, (end.t - velStart.t) / 1000);
  const velUpPx = Math.max(0, velStart.y - end.y);
  const velDxPx = end.x - velStart.x;

  // Also check overall upward stroke speed in case user slowed slightly right at liftoff
  const fullDtSec = Math.max(0.02, (end.t - start.t) / 1000);
  const releaseSpeedNorm = Math.hypot(velDxPx, velUpPx) / velDtSec / refH;
  const avgSpeedNorm = Math.hypot(totalDxPx, totalUpPx) / fullDtSec / refH;
  const effectiveSpeedNorm = Math.max(releaseSpeedNorm, avgSpeedNorm * 0.92);
  const distanceNorm = Math.min(1.0, totalUpPx / (refH * 0.52));

  if (effectiveSpeedNorm < 0.06 && distanceNorm < 0.08) return null;

  // Smooth, predictable power curve combining swipe speed (70%) + stroke length (30%):
  //  - short gentle swipe   -> ~0.5–1.0 m/s club (soft tap-in)
  //  - medium upward swipe  -> ~1.7–2.5 m/s club (classic 3–4 m putt)
  //  - fast full-screen rip -> ~4.0–4.8 m/s club (climbs ramps easily)
  const speedPower = Math.pow(effectiveSpeedNorm, 0.82) * 1.78;
  const distPower = distanceNorm * 2.2;
  const rawClubSpeed = 0.2 + speedPower * 0.7 + distPower * 0.3;
  const clubSpeed = Math.max(
    MIN_SWIPE_CLUB_SPEED,
    Math.min(MAX_SWIPE_CLUB_SPEED, rawClubSpeed)
  );

  // Putt steering angle: blend overall stroke direction (65%) + final release direction (35%),
  // scaled by 0.75 (25% softer clubface twist for more forgiving straight swipes)
  const overallAngle = Math.atan2(totalDxPx, Math.max(1, totalUpPx));
  const releaseAngle =
    velUpPx > 12 ? Math.atan2(velDxPx, Math.max(1, velUpPx)) : overallAngle;
  const rawArcRad = (overallAngle * 0.65 + releaseAngle * 0.35) * SWIPE_ARC_SCALE;
  const arcRad = Math.max(
    -MAX_SWIPE_ARC_RAD,
    Math.min(MAX_SWIPE_ARC_RAD, rawArcRad)
  );

  return { clubSpeed, arcRad };
}

/**
 * Mobile touch-swipe putter input.
 * - Drag anywhere on the viewport (outside the PUTT pad) to rotate aim.
 * - Touch the bottom PUTT pad and perform a continuous upward swipe:
 *   NEVER destroys/re-renders the pad DOM mid-touch, tracks the full stroke
 *   from pad to release, and maps swipe speed, distance, and angle
 *   directly into the unified physical `PutterHeadState` strike!
 */
export class TouchSwingInput {
  private readonly canvas: HTMLCanvasElement;
  private enabled = false;
  private aimOnly = false;
  private swingTouchId: number | null = null;
  private aimTouchId: number | null = null;
  private lastAimX = 0;
  private lastAimY = 0;
  private aimYawDelta = 0;
  private aimPitchDelta = 0;

  private startX = 0;
  private startY = 0;
  private lowestY = 0;
  private samples: TouchSwipeSample[] = [];
  private pendingStrike: ComputedSwipeStrike | null = null;
  private activePadEl: HTMLElement | null = null;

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
      this.clearPadVisual();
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

  isDrivingPutter(): boolean {
    return (
      this.swingTouchId !== null ||
      this.pendingStrike !== null ||
      this.followThroughTimer > 0
    );
  }

  private updatePadVisual(armed: boolean, powerPct = 0): void {
    const el =
      this.activePadEl ??
      (typeof document !== 'undefined'
        ? (document.getElementById('touch-putt-pad') ??
          document.getElementById('desktop-putt-btn'))
        : null);
    if (!el) return;
    el.classList.toggle('armed', armed);
    if (armed) {
      el.setAttribute('data-touch-armed', '1');
      el.textContent =
        powerPct > 5
          ? `SWIPING UP • ${Math.round(powerPct)}% POWER`
          : 'SWIPE UP THROUGH BALL & RELEASE';
    } else {
      el.removeAttribute('data-touch-armed');
      el.textContent =
        el.dataset.idleLabel ?? '⛳ SWIPE UP TO PUTT • SPEED & ANGLE CONTROL SHOT';
    }
  }

  private clearPadVisual(): void {
    if (this.activePadEl || this.swingTouchId !== null) {
      this.updatePadVisual(false, 0);
      this.activePadEl = null;
    }
  }

  /**
   * Called by the on-screen mobile PUTT pad on `touchstart` WITHOUT triggering
   * a full DOM re-render (preserving the active browser touch stream!).
   */
  beginPadTouch(touch: Touch, padEl?: HTMLElement | null): void {
    if (!this.enabled || this.aimOnly) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.swingTouchId = touch.identifier;
    this.activePadEl = padEl ?? null;
    this.startX = touch.clientX;
    this.startY = touch.clientY;
    this.lowestY = touch.clientY;
    this.samples = [{ x: touch.clientX, y: touch.clientY, t: now }];
    this.pendingStrike = null;
    this.followThroughTimer = 0;
    this.forwardOffset = -0.14;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.updatePadVisual(true, 0);
  }

  notifyBallStruck(): void {
    this.clearPadVisual();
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

  consumeAimPitchDelta(): number {
    const d = this.aimPitchDelta;
    this.aimPitchDelta = 0;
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
      this.lastAimY = t.clientY;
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
        // Keep up to 64 samples / 650 ms for the entire continuous swipe
        while (
          this.samples.length > 64 ||
          (this.samples.length > 4 && now - this.samples[0].t > 650)
        ) {
          this.samples.shift();
        }
        if (t.clientY > this.lowestY) {
          this.lowestY = t.clientY;
        }

        const upFromLowest = this.lowestY - t.clientY;
        const dxFromStart = t.clientX - this.startX;
        const pullFromStart = t.clientY - this.startY; // + = pulled down, - = swiped up

        // Live 3D clubhead preview following the thumb smoothly!
        this.forwardOffset = Math.max(
          -0.46,
          Math.min(0.06, -0.14 - pullFromStart * 0.0011)
        );
        this.lateralOffset = Math.max(
          -0.06,
          Math.min(0.06, dxFromStart * 0.00035)
        );
        this.faceTwistRad = Math.max(
          -0.42,
          Math.min(0.42, -dxFromStart * 0.0022)
        );

        const pct = Math.min(100, (upFromLowest / (viewH * 0.52)) * 100);
        this.updatePadVisual(true, pct);

        // Auto-fire cleanly if user completes a full-screen upward swipe (> 62% viewport height)
        if (upFromLowest >= viewH * 0.62) {
          const strike = computeSwipeStrike(this.samples, viewH);
          if (strike) {
            this.pendingStrike = strike;
            this.followArcRad = strike.arcRad;
            this.clearPadVisual();
            this.swingTouchId = null;
            this.samples = [];
          }
        }
      } else if (t.identifier === this.aimTouchId) {
        const dx = t.clientX - this.lastAimX;
        const dy = t.clientY - this.lastAimY;
        this.lastAimX = t.clientX;
        this.lastAimY = t.clientY;
        this.aimYawDelta -= dx * 0.0055;
        this.aimPitchDelta += dy * 0.0045;
      }
    }
  };

  private readonly onTouchEnd = (e: TouchEvent): void => {
    const viewH = typeof window !== 'undefined' ? window.innerHeight || 740 : 740;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === this.swingTouchId) {
        // Record final release sample so short quick flicks always have exact endpoint!
        const last = this.samples[this.samples.length - 1];
        if (!last || Math.hypot(t.clientX - last.x, t.clientY - last.y) > 1) {
          this.samples.push({ x: t.clientX, y: t.clientY, t: now });
        }
        const strike = computeSwipeStrike(this.samples, viewH);
        if (strike) {
          this.pendingStrike = strike;
          this.followArcRad = strike.arcRad;
        }
        this.clearPadVisual();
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
      if (this.swingTouchId !== null || this.activePadEl) {
        this.activePadEl?.classList.remove('armed');
        this.activePadEl = null;
      }
      this.swingTouchId = null;
      this.pendingStrike = null;
      putterOut.active = false;
      putterOut.visible = false;
      return;
    }

    // Fire the queued continuous swipe strike straight through unified PutterHeadState!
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
          armed: false,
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
    this.clearPadVisual();
    this.canvas.removeEventListener('touchstart', this.onCanvasTouchStart);
    window.removeEventListener('touchmove', this.onTouchMove);
    window.removeEventListener('touchend', this.onTouchEnd);
    window.removeEventListener('touchcancel', this.onTouchEnd);
  }
}
