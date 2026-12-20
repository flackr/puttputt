import type { UserSettings } from '../core/settings.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import {
  PUTTER_ADDRESS_OFFSET,
  updatePutterStateFromLocalSwing,
} from './swing-math.ts';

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
  private armed = false;
  private aimingDrag = false;
  private lastSwingX = 0;
  private lastSwingY = 0;
  private lastAimX = 0;
  private aimYawDelta = 0;

  private forwardOffset = PUTTER_ADDRESS_OFFSET;
  private lateralOffset = 0;
  private faceTwistRad = 0;
  private pendingForwardDelta = 0;
  private pendingLateralDelta = 0;
  private followThroughTimer = 0;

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

  isArmed(): boolean {
    return this.armed;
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

  private cancelSwing(): void {
    this.armed = false;
    this.forwardOffset = PUTTER_ADDRESS_OFFSET;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.pendingForwardDelta = 0;
    this.pendingLateralDelta = 0;
  }

  private readonly onContextMenu = (e: MouseEvent): void => {
    if (this.enabled) {
      e.preventDefault();
    }
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;

    if (e.button === 0) {
      this.armed = true;
      this.followThroughTimer = 0;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      this.forwardOffset = PUTTER_ADDRESS_OFFSET;
      this.lateralOffset = 0;
      this.faceTwistRad = 0;
      this.pendingForwardDelta = 0;
      this.pendingLateralDelta = 0;
    } else if (e.button === 2) {
      this.aimingDrag = true;
      this.lastAimX = e.clientX;
    }
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;

    if (this.armed) {
      const dx = e.clientX - this.lastSwingX;
      const dy = e.clientY - this.lastSwingY;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      // Moving mouse up (-dy) pushes the putter head forward through the ball
      this.pendingForwardDelta += -dy;
      this.pendingLateralDelta += dx;
    } else if (this.aimingDrag) {
      const dx = e.clientX - this.lastAimX;
      this.lastAimX = e.clientX;
      this.aimYawDelta -= dx * 0.0055;
    }
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.button === 0 && this.armed) {
      this.cancelSwing();
    } else if (e.button === 2) {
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
    if (!this.enabled) {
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
      const sens = settings.mouseSensitivity;
      // 1 pixel forward ~ 0.0022 m scaled by sensitivity
      const dFwd = this.pendingForwardDelta * 0.0022 * sens;
      const dLat = this.pendingLateralDelta * 0.00055 * sens;
      this.pendingForwardDelta = 0;
      this.pendingLateralDelta = 0;

      this.forwardOffset = Math.max(
        -0.75,
        Math.min(0.42, this.forwardOffset + dFwd)
      );
      // Lateral drift shifts path slightly & gently twists clubface (decays smoothly toward 0)
      this.lateralOffset = Math.max(
        -0.08,
        Math.min(0.08, this.lateralOffset * Math.exp(-4.5 * dt) + dLat)
      );
      this.faceTwistRad = Math.max(
        -0.28,
        Math.min(0.28, this.faceTwistRad * Math.exp(-5.0 * dt) - dLat * 2.2)
      );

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
