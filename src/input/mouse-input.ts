import type { UserSettings } from '../core/settings.ts';
import type { Handedness, Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import {
  PUTTER_ADDRESS_OFFSET,
  updatePutterStateFromLocalSwing,
} from './swing-math.ts';

/**
 * Maps raw 2D mouse delta (pixels) into putter swing (forward, lateral) deltas.
 * - Classic putting (`walkPutting === false`): push mouse up (-dy) -> forward, +dx -> lateral right.
 * - Walk-Putting side stance (`walkPutting === true`):
 *   - Right-handed (hole on screen LEFT): move mouse left (-dx) -> forward, up (-dy) -> +right.
 *   - Left-handed (hole on screen RIGHT): move mouse right (+dx) -> forward, down (+dy) -> +right.
 */
export function mapMouseDeltaToSwingAxes(
  dx: number,
  dy: number,
  walkPutting: boolean,
  handedness: Handedness
): { forwardDelta: number; lateralDelta: number } {
  if (!walkPutting) {
    return { forwardDelta: -dy, lateralDelta: dx };
  }
  if (handedness === 'left') {
    return { forwardDelta: dx, lateralDelta: dy };
  }
  return { forwardDelta: -dx, lateralDelta: -dy };
}

interface MouseSwingSample {
  timeSec: number;
  forward: number;
  lateral: number;
}

const MOUSE_RING_SIZE = 12;
const MOUSE_VELOCITY_WINDOW_SEC = 0.055; // 55 ms smoothing window (eliminates pointermove frame jitter)

/**
 * Pure deterministic curve mapping windowed unclamped mouse swing velocity &
 * backswing depth into physical putter clubhead speed (m/s).
 * Provides fine low-speed control for tap-ins and smooth tempo-stabilized power
 * on medium/long swings without ever clipping against the visual follow-through clamp.
 */
export function computeMouseClubSpeed(
  rawForwardSpeed: number,
  maxBackswingMeters: number
): number {
  const speed = Math.max(0, rawForwardSpeed);
  if (speed < 1e-4) return 0;
  const shapedSpeed = Math.pow(speed, 0.86) * 0.88;
  const extraBackswing = Math.max(0, maxBackswingMeters - 0.12);
  const tempoTarget = 0.35 + extraBackswing * 4.8;
  const blended =
    speed < 0.35
      ? shapedSpeed
      : shapedSpeed * 0.82 + Math.min(shapedSpeed * 1.35, tempoTarget) * 0.18;
  return Math.min(6.4, blended);
}

/**
 * Desktop 1:1 direct mouse-driven physical putter swing.
 *
 * - Hold Left Mouse Button to grip/arm the putter and lock cursor deltas.
 * - Pull mouse backward (+movementY) for backswing, push forward (-movementY)
 *   to swing the 3D putter head directly through the ball at real-time speed.
 * - Lateral mouse wobble (movementX) shifts the swing path slightly sideways
 *   and twists the clubface angle, recreating the skill & touch of VR putting!
 * - Hold Right Mouse Button (or drag when unarmed) to orbit aiming angle.
 */
export class MouseSwingInput {
  private readonly canvas: HTMLCanvasElement;
  private enabled = false;
  private canSwing = true;
  private walkPuttingMode = false;
  private handedness: Handedness = 'right';
  private lookSensitivity = 1.0;
  private armed = false;
  private aimingDrag = false;
  private lastSwingX = 0;
  private lastSwingY = 0;
  private lastAimX = 0;
  private lastAimY = 0;
  private aimYawDelta = 0;
  private aimPitchDelta = 0;

  private forwardOffset = PUTTER_ADDRESS_OFFSET;
  private rawForwardOffset = PUTTER_ADDRESS_OFFSET;
  private rawLateralOffset = 0;
  private maxBackswingMeters = -PUTTER_ADDRESS_OFFSET;
  private lateralOffset = 0;
  private faceTwistRad = 0;
  private pendingForwardDelta = 0;
  private pendingLateralDelta = 0;
  private followThroughTimer = 0;
  private clockSec = 0;
  private readonly ring: MouseSwingSample[] = Array.from(
    { length: MOUSE_RING_SIZE },
    () => ({ timeSec: 0, forward: PUTTER_ADDRESS_OFFSET, lateral: 0 })
  );
  private ringHead = 0;
  private ringCount = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.cancelSwing();
      this.aimingDrag = false;
    }
  }

  setWalkPuttingMode(active: boolean, handedness: Handedness = 'right'): void {
    this.walkPuttingMode = active;
    this.handedness = handedness;
  }

  isArmed(): boolean {
    return this.armed;
  }

  isAimingDrag(): boolean {
    return this.aimingDrag;
  }

  isFollowThroughActive(): boolean {
    return this.followThroughTimer > 0;
  }

  /**
   * Called when the ball is struck so the putter finishes a brief visual
   * follow-through and cleanly disarms.
   */
  notifyBallStruck(): void {
    this.armed = false;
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

  private cancelSwing(): void {
    this.armed = false;
    this.forwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawForwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawLateralOffset = 0;
    this.maxBackswingMeters = -PUTTER_ADDRESS_OFFSET;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.pendingForwardDelta = 0;
    this.pendingLateralDelta = 0;
    this.ringCount = 0;
  }

  private readonly onContextMenu = (e: MouseEvent): void => {
    if (this.enabled) {
      e.preventDefault();
    }
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;

    if (e.button === 0 && this.canSwing) {
      this.armed = true;
      this.followThroughTimer = 0;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      this.forwardOffset = PUTTER_ADDRESS_OFFSET;
      this.rawForwardOffset = PUTTER_ADDRESS_OFFSET;
      this.rawLateralOffset = 0;
      this.maxBackswingMeters = -PUTTER_ADDRESS_OFFSET;
      this.lateralOffset = 0;
      this.faceTwistRad = 0;
      this.pendingForwardDelta = 0;
      this.pendingLateralDelta = 0;
      this.ringCount = 0;
    } else if (
      e.button === 2 ||
      (e.button === 0 && !this.canSwing && !this.walkPuttingMode)
    ) {
      this.aimingDrag = true;
      this.lastAimX = e.clientX;
      this.lastAimY = e.clientY;
    }
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;
    const locked =
      typeof document !== 'undefined' &&
      document.pointerLockElement === this.canvas;

    if (this.armed) {
      const dx = locked ? e.movementX : e.clientX - this.lastSwingX;
      const dy = locked ? e.movementY : e.clientY - this.lastSwingY;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      const mapped = mapMouseDeltaToSwingAxes(
        dx,
        dy,
        this.walkPuttingMode,
        this.handedness
      );
      this.pendingForwardDelta += mapped.forwardDelta;
      this.pendingLateralDelta += mapped.lateralDelta;
    } else if (this.aimingDrag) {
      const dx = locked ? e.movementX : e.clientX - this.lastAimX;
      const dy = locked ? e.movementY : e.clientY - this.lastAimY;
      this.lastAimX = e.clientX;
      this.lastAimY = e.clientY;
      this.aimYawDelta -=
        dx * (this.walkPuttingMode ? 0.0042 : 0.0055) * this.lookSensitivity;
      if (!this.walkPuttingMode) {
        this.aimPitchDelta += dy * 0.0045 * this.lookSensitivity;
      }
    }
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.button === 0 && this.armed) {
      this.cancelSwing();
    }
    if (e.button === 2 || (e.button === 0 && this.aimingDrag)) {
      this.aimingDrag = false;
    }
  };

  update(
    putterOut: PutterHeadState,
    ballPos: Vec3Tuple,
    ballAtRest: boolean,
    aimYawRad: number,
    settings: UserSettings,
    dt: number
  ): void {
    this.canSwing = ballAtRest;
    this.handedness = settings.handedness;
    this.lookSensitivity = settings.mouseLookSensitivity;
    if (!this.enabled && this.followThroughTimer <= 0) {
      putterOut.active = false;
      putterOut.visible = false;
      return;
    }

    if (this.followThroughTimer > 0) {
      this.followThroughTimer = Math.max(0, this.followThroughTimer - dt);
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
      return;
    }

    if (!ballAtRest) {
      if (this.armed) this.cancelSwing();
      putterOut.active = false;
      putterOut.visible = false;
      return;
    }

    if (this.armed) {
      this.clockSec += Math.max(0.001, dt);
      const sens = settings.mouseSensitivity;
      const dFwd = this.pendingForwardDelta * 0.00125 * sens;
      const dLat = this.pendingLateralDelta * 0.0009 * sens;
      this.pendingForwardDelta = 0;
      this.pendingLateralDelta = 0;

      // Track unclamped swing travel for velocity so fast swings never clip
      // against the visual follow-through clamp on the contact frame!
      const prevRawFwd = this.rawForwardOffset;
      const prevRawLat = this.rawLateralOffset;
      this.rawForwardOffset = Math.max(-0.85, this.rawForwardOffset + dFwd);
      this.rawLateralOffset += dLat;

      this.forwardOffset = Math.max(
        -0.75,
        Math.min(0.42, this.rawForwardOffset)
      );
      if (this.forwardOffset < 0) {
        this.maxBackswingMeters = Math.max(
          this.maxBackswingMeters,
          -this.forwardOffset
        );
      }

      // Horizontal movement shifts the swing path AND gently twists the clubface
      // (~25% softer twist than raw path angle so straight putts feel natural)
      this.lateralOffset = Math.max(
        -0.11,
        Math.min(0.11, this.lateralOffset * Math.exp(-3.4 * dt) + dLat)
      );

      const moveMag = Math.hypot(dFwd, dLat);
      let nextTwist = this.faceTwistRad * Math.exp(-3.6 * dt);
      if (moveMag > 0.0004) {
        const pathAngle = Math.atan2(-dLat, Math.max(0.004, Math.abs(dFwd)));
        const blend = Math.min(0.65, moveMag * 18);
        const signedAngle = dFwd >= -0.0005 ? pathAngle : -pathAngle * 0.45;
        nextTwist = nextTwist * (1 - blend) + signedAngle * 0.54 * blend;
      }
      this.faceTwistRad = Math.max(-0.315, Math.min(0.315, nextTwist));

      // Record unclamped sample in 55 ms velocity ring buffer (matching VR smoothing!)
      const slot = this.ring[this.ringHead];
      slot.timeSec = this.clockSec;
      slot.forward = this.rawForwardOffset;
      slot.lateral = this.rawLateralOffset;
      this.ringHead = (this.ringHead + 1) % MOUSE_RING_SIZE;
      this.ringCount = Math.min(MOUSE_RING_SIZE, this.ringCount + 1);

      let oldest = slot;
      for (let i = 0; i < this.ringCount; i++) {
        const s = this.ring[i];
        if (
          this.clockSec - s.timeSec <= MOUSE_VELOCITY_WINDOW_SEC &&
          s.timeSec < oldest.timeSec
        ) {
          oldest = s;
        }
      }

      const safeDt = Math.max(0.004, dt);
      const instFwdVel = (this.rawForwardOffset - prevRawFwd) / safeDt;
      const instLatVel = (this.rawLateralOffset - prevRawLat) / safeDt;
      const span = this.clockSec - oldest.timeSec;

      let rawFwdVel = instFwdVel;
      let rawLatVel = instLatVel;
      if (span > 0.004) {
        const winFwdVel = (this.rawForwardOffset - oldest.forward) / span;
        const winLatVel = (this.rawLateralOffset - oldest.lateral) / span;
        // If player just reversed from backswing into forward stroke, avoid cancellation
        if (winFwdVel * instFwdVel < 0 || Math.abs(instFwdVel) > Math.abs(winFwdVel) * 1.8) {
          rawFwdVel = instFwdVel * 0.7 + winFwdVel * 0.3;
          rawLatVel = instLatVel * 0.7 + winLatVel * 0.3;
        } else {
          rawFwdVel = winFwdVel * 0.68 + instFwdVel * 0.32;
          rawLatVel = winLatVel * 0.68 + instLatVel * 0.32;
        }
      }

      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        aimYawRad,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: this.faceTwistRad,
          armed: true,
          visible: true,
        },
        dt,
        0.65
      );

      // Override putter head velocity with windowed, soft-curved unclamped swing speed
      const sinY = Math.sin(aimYawRad);
      const cosY = Math.cos(aimYawRad);
      const fwdX = -sinY;
      const fwdZ = -cosY;
      const rightX = cosY;
      const rightZ = -sinY;
      const shapedFwdSpeed =
        rawFwdVel >= 0
          ? computeMouseClubSpeed(rawFwdVel, this.maxBackswingMeters)
          : -computeMouseClubSpeed(-rawFwdVel, 0);
      const scaledLatSpeed = rawLatVel * 0.65;
      putterOut.velocity[0] = fwdX * shapedFwdSpeed + rightX * scaledLatSpeed;
      putterOut.velocity[1] = 0;
      putterOut.velocity[2] = fwdZ * shapedFwdSpeed + rightZ * scaledLatSpeed;
    } else {
      // Smoothly return to address stance behind the ball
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
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
  }
}
