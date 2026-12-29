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
/** Cumulative pointer travel (px) while LMB is held before a click is treated as a drag gesture. */
export const MOUSE_CLICK_DRAG_THRESHOLD_PX = 8;
/** Post-strike mouse speed (px/s) below which click-to-putt considers follow-through settled and unlocks pointer. */
export const MOUSE_POST_STRIKE_SLOW_SPEED_PX_SEC = 180;
/** Duration (sec) the mouse must stay below slow-speed threshold before click-to-putt exits pointer lock. */
export const MOUSE_POST_STRIKE_SETTLE_SEC = 0.09;
/** Safety upper bound (sec) for holding pointer lock after impact in click-to-putt mode. */
export const MOUSE_POST_STRIKE_MAX_HOLD_SEC = 1.5;

export interface MouseSwingEventTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  requestPointerLock?: () => Promise<void> | void;
}

export interface MouseSwingHost {
  readonly win: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  readonly doc: {
    readonly pointerLockElement: unknown;
    exitPointerLock?: () => Promise<void> | void;
    addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
    removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  };
}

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
 * Desktop 1:1 direct mouse-driven physical putter swing & pointer-locked aim rotation.
 *
 * Classic Putting Mode (touchpad-friendly):
 * - Mousedown/click inside the bottom PUTT button (`beginSwingFromButton`) arms the putter
 *   and requests pointer lock for unconstrained swings.
 *   - Click without dragging: stays armed and locked after release until you hit the ball,
 *     click again, or lose pointer lock (e.g. Esc).
 *   - Click and drag: disarms and releases pointer lock when you release the mouse button
 *     (or after follow-through if you strike the ball).
 * - Clicking and dragging anywhere else on the canvas rotates aim/pitch, also acquiring
 *   pointer lock on pointerdown for unlimited dragging:
 *   - Click and drag: stops rotating and releases pointer lock on mouse release.
 *   - Click without dragging: keeps pointer lock & rotation active until a second click or Esc.
 * - Both ignore the first non-zero pointermove after pointer lock is acquired.
 *
 * Walk-Putting Mode:
 * - Already in first-person pointer lock; left-click arms/disarms swing, right-click rotates aim.
 */
export class MouseSwingInput {
  private readonly canvas: MouseSwingEventTarget;
  private readonly host: MouseSwingHost | null;
  private enabled = false;
  private canSwing = true;
  private walkPuttingMode = false;
  private touchpadFriendly = true;
  private handedness: Handedness = 'right';
  private lookSensitivity = 1.0;
  private armed = false;
  private buttonHeld = false;
  private draggedWhileHeld = false;
  private dragAccumPx = 0;
  private ownedPointerLock = false;
  private sawPointerLockForAction = false;
  private pendingLockRelease = false;
  private skipNextLockedMove = false;
  private postStrikeLockMode: 'none' | 'wait_release' | 'wait_slow' = 'none';
  private postStrikeMovePx = 0;
  private postStrikeQuietSec = 0;
  private postStrikeElapsedSec = 0;
  private aimingDrag = false;
  private aimButtonHeld = false;
  private aimButton = -1;
  private aimDraggedWhileHeld = false;
  private aimDragAccumPx = 0;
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

  constructor(canvas: MouseSwingEventTarget, host?: MouseSwingHost) {
    this.canvas = canvas;
    this.host =
      host ??
      (typeof window !== 'undefined' && typeof document !== 'undefined'
        ? { win: window, doc: document }
        : null);
    this.canvas.addEventListener('pointerdown', this.onPointerDown as EventListener);
    this.host?.win.addEventListener('pointermove', this.onPointerMove as EventListener);
    this.host?.win.addEventListener('pointerup', this.onPointerUp as EventListener);
    this.canvas.addEventListener('contextmenu', this.onContextMenu as EventListener);
    this.host?.doc.addEventListener(
      'pointerlockchange',
      this.onPointerLockChange as EventListener
    );
    this.host?.doc.addEventListener(
      'pointerlockerror',
      this.onPointerLockError as EventListener
    );
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.cancelSwing();
      this.cancelAiming();
    }
  }

  setWalkPuttingMode(active: boolean, handedness: Handedness = 'right'): void {
    if (active !== this.walkPuttingMode && this.aimingDrag) {
      this.cancelAiming();
    }
    this.walkPuttingMode = active;
    this.handedness = handedness;
  }

  setTouchpadFriendly(enabled: boolean): void {
    this.touchpadFriendly = enabled;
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

  cancelActiveInteraction(): void {
    if (this.armed) this.cancelSwing();
    if (this.aimingDrag) this.cancelAiming();
    if (this.postStrikeLockMode !== 'none') this.releaseOwnedPointerLock();
  }

  /**
   * Called when the ball is struck so the putter finishes a brief visual
   * follow-through and disarms. Keeps swing-owned pointer lock active until
   * mouseup (if dragging) or until follow-through mouse speed slows down (if
   * click-to-putt) so the OS cursor doesn't jump upward on every putt!
   */
  notifyBallStruck(): void {
    const wasHeld = this.buttonHeld;
    this.armed = false;
    this.draggedWhileHeld = false;
    this.dragAccumPx = 0;
    this.followThroughTimer = 0.28;
    if (this.ownedPointerLock) {
      if (wasHeld) {
        // Keep pointer locked until the user releases the mouse button
        this.postStrikeLockMode = 'wait_release';
        this.buttonHeld = true;
      } else {
        // Click-to-putt: keep pointer locked until the follow-through swing slows down
        this.postStrikeLockMode = 'wait_slow';
        this.postStrikeMovePx = 0;
        this.postStrikeQuietSec = 0;
        this.postStrikeElapsedSec = 0;
        this.buttonHeld = false;
      }
    } else {
      this.buttonHeld = false;
      this.postStrikeLockMode = 'none';
      this.releaseOwnedPointerLock();
    }
  }

  /**
   * Starts (or toggles off) a desktop mouse putt from the translucent bottom PUTT button.
   * Requests pointer lock on the 3D canvas for unlimited swing travel.
   */
  beginSwingFromButton(
    e: Pick<PointerEvent, 'button' | 'pointerType' | 'clientX' | 'clientY'>
  ): void {
    if (!this.enabled || this.walkPuttingMode || e.pointerType === 'touch') return;
    if (e.button !== 0) return;

    if (this.postStrikeLockMode === 'wait_slow') {
      this.releaseOwnedPointerLock();
      return;
    }
    if (this.armed) {
      this.cancelSwing();
      return;
    }
    if (this.aimingDrag) {
      this.cancelAiming();
    }
    if (!this.canSwing) return;
    this.armSwing(e.clientX, e.clientY);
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

  private isCanvasPointerLocked(): boolean {
    return Boolean(this.host && this.host.doc.pointerLockElement === this.canvas);
  }

  private requestOwnedPointerLock(): void {
    if (!this.host || typeof this.canvas.requestPointerLock !== 'function') {
      return;
    }
    this.ownedPointerLock = true;
    this.sawPointerLockForAction = false;
    this.pendingLockRelease = false;
    this.skipNextLockedMove = false;
    try {
      const result = this.canvas.requestPointerLock() as unknown;
      if (
        result &&
        typeof (result as Promise<unknown>).catch === 'function'
      ) {
        (result as Promise<unknown>).catch(() => {
          this.ownedPointerLock = false;
          this.pendingLockRelease = false;
        });
      }
    } catch {
      this.ownedPointerLock = false;
      this.pendingLockRelease = false;
    }
  }

  private releaseOwnedPointerLock(): void {
    const wasOwned = this.ownedPointerLock;
    const sawLock = this.sawPointerLockForAction;
    this.ownedPointerLock = false;
    this.sawPointerLockForAction = false;
    this.skipNextLockedMove = false;
    this.postStrikeLockMode = 'none';
    this.postStrikeMovePx = 0;
    this.postStrikeQuietSec = 0;
    this.postStrikeElapsedSec = 0;
    if (!wasOwned || !this.host) {
      return;
    }
    if (this.isCanvasPointerLocked()) {
      this.pendingLockRelease = false;
      try {
        const res = this.host.doc.exitPointerLock?.() as unknown;
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          (res as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Ignore browser exitPointerLock rejection
      }
    } else if (!sawLock) {
      // Request may still be in flight asynchronously — release immediately if it settles.
      this.pendingLockRelease = true;
    }
  }

  private armSwing(clientX: number, clientY: number): void {
    this.armed = true;
    this.buttonHeld = true;
    this.draggedWhileHeld = false;
    this.dragAccumPx = 0;
    this.followThroughTimer = 0;
    this.lastSwingX = clientX;
    this.lastSwingY = clientY;
    this.forwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawForwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawLateralOffset = 0;
    this.maxBackswingMeters = -PUTTER_ADDRESS_OFFSET;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.pendingForwardDelta = 0;
    this.pendingLateralDelta = 0;
    this.ringCount = 0;
    if (this.isCanvasPointerLocked()) {
      // Pointer lock already owned (e.g. Walk Mode) — keep it active after swing ends!
      this.ownedPointerLock = false;
      this.sawPointerLockForAction = true;
      this.pendingLockRelease = false;
    } else {
      this.requestOwnedPointerLock();
    }
  }

  private startAiming(button: number, clientX: number, clientY: number): void {
    this.aimingDrag = true;
    this.aimButtonHeld = true;
    this.aimButton = button;
    this.aimDraggedWhileHeld = false;
    this.aimDragAccumPx = 0;
    this.lastAimX = clientX;
    this.lastAimY = clientY;
    if (!this.walkPuttingMode) {
      if (this.isCanvasPointerLocked()) {
        this.ownedPointerLock = false;
        this.sawPointerLockForAction = true;
        this.pendingLockRelease = false;
      } else {
        this.requestOwnedPointerLock();
      }
    }
  }

  private cancelSwing(): void {
    this.armed = false;
    this.buttonHeld = false;
    this.draggedWhileHeld = false;
    this.dragAccumPx = 0;
    this.forwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawForwardOffset = PUTTER_ADDRESS_OFFSET;
    this.rawLateralOffset = 0;
    this.maxBackswingMeters = -PUTTER_ADDRESS_OFFSET;
    this.lateralOffset = 0;
    this.faceTwistRad = 0;
    this.pendingForwardDelta = 0;
    this.pendingLateralDelta = 0;
    this.ringCount = 0;
    this.skipNextLockedMove = false;
    this.releaseOwnedPointerLock();
  }

  private cancelAiming(): void {
    this.aimingDrag = false;
    this.aimButtonHeld = false;
    this.aimButton = -1;
    this.aimDraggedWhileHeld = false;
    this.aimDragAccumPx = 0;
    this.skipNextLockedMove = false;
    this.releaseOwnedPointerLock();
  }

  private readonly onPointerLockChange = (): void => {
    const locked = this.isCanvasPointerLocked();
    if (locked) {
      if (
        this.pendingLockRelease ||
        (!this.armed &&
          !this.aimingDrag &&
          this.postStrikeLockMode === 'none' &&
          this.ownedPointerLock)
      ) {
        this.pendingLockRelease = false;
        this.ownedPointerLock = false;
        this.sawPointerLockForAction = false;
        try {
          const res = this.host?.doc.exitPointerLock?.() as unknown;
          if (res && typeof (res as Promise<unknown>).catch === 'function') {
            (res as Promise<unknown>).catch(() => {});
          }
        } catch {
          // Ignore browser exitPointerLock rejection
        }
        return;
      }
      if (this.armed || this.aimingDrag || this.postStrikeLockMode !== 'none') {
        this.sawPointerLockForAction = true;
        // Skip the first non-zero pointermove after acquiring pointer lock so any
        // synthetic browser/OS cursor warp on lock entry is ignored cleanly.
        this.skipNextLockedMove = true;
      }
      return;
    }

    // Pointer lock was lost (e.g. Esc, alt-tab, or exiting lock)
    const shouldDisarm = this.armed && this.sawPointerLockForAction;
    const shouldStopAim = this.aimingDrag && this.sawPointerLockForAction;
    this.ownedPointerLock = false;
    this.sawPointerLockForAction = false;
    this.pendingLockRelease = false;
    this.skipNextLockedMove = false;
    this.postStrikeLockMode = 'none';
    if (shouldDisarm) {
      this.cancelSwing();
    }
    if (shouldStopAim) {
      this.cancelAiming();
    }
  };

  private readonly onPointerLockError = (): void => {
    if (this.ownedPointerLock && !this.sawPointerLockForAction) {
      this.ownedPointerLock = false;
      this.pendingLockRelease = false;
    }
  };

  private readonly onContextMenu = (e: MouseEvent): void => {
    if (this.enabled) {
      e.preventDefault();
    }
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;

    if (
      (e.button === 0 || e.button === 2) &&
      this.postStrikeLockMode === 'wait_slow'
    ) {
      // Explicit click while waiting for follow-through to settle immediately releases pointer lock
      this.releaseOwnedPointerLock();
      return;
    }

    if (this.walkPuttingMode) {
      if (e.button === 0 && this.canSwing) {
        if (this.armed) {
          this.cancelSwing();
          return;
        }
        this.armSwing(e.clientX, e.clientY);
      } else if (e.button === 2) {
        if (this.armed) {
          this.cancelSwing();
        }
        this.startAiming(2, e.clientX, e.clientY);
      }
      return;
    }

    // Classic desktop putting mode:
    // - A second click while click-to-putt or click-to-rotate is active cleanly exits pointer lock!
    if (this.armed && (e.button === 0 || e.button === 2)) {
      this.cancelSwing();
      return;
    }
    if (this.aimingDrag && (e.button === 0 || e.button === 2)) {
      this.cancelAiming();
      return;
    }

    if (this.touchpadFriendly) {
      // Touchpad-friendly mode: clicking/dragging anywhere outside the bottom PUTT button rotates view
      if (e.button === 0 || e.button === 2) {
        this.startAiming(e.button, e.clientX, e.clientY);
      }
    } else if (e.button === 0 && this.canSwing) {
      // Classic mouse mode: left-click anywhere on the canvas starts a putt
      this.armSwing(e.clientX, e.clientY);
    } else if (e.button === 2) {
      // Classic mouse mode: right-click rotates aim/pitch
      this.startAiming(2, e.clientX, e.clientY);
    }
  };

  /**
   * Discards non-finite deltas and skips the first non-zero pointermove event
   * immediately after acquiring pointer lock (where browsers often emit a
   * synthetic cursor-center warp delta).
   */
  private shouldSkipMoveDelta(dx: number, dy: number, locked: boolean): boolean {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
      return true;
    }
    if (locked && this.skipNextLockedMove) {
      if (dx === 0 && dy === 0) {
        return true;
      }
      this.skipNextLockedMove = false;
      return true;
    }
    return false;
  }

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.enabled || e.pointerType === 'touch') return;
    const locked = this.isCanvasPointerLocked();

    if (this.armed) {
      const dx = locked ? (e.movementX ?? 0) : e.clientX - this.lastSwingX;
      const dy = locked ? (e.movementY ?? 0) : e.clientY - this.lastSwingY;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      if (this.shouldSkipMoveDelta(dx, dy, locked)) {
        return;
      }
      if (this.buttonHeld) {
        this.dragAccumPx += Math.hypot(dx, dy);
        if (this.dragAccumPx >= MOUSE_CLICK_DRAG_THRESHOLD_PX) {
          this.draggedWhileHeld = true;
        }
      }
      const mapped = mapMouseDeltaToSwingAxes(
        dx,
        dy,
        this.walkPuttingMode,
        this.handedness
      );
      this.pendingForwardDelta += mapped.forwardDelta;
      this.pendingLateralDelta += mapped.lateralDelta;
    } else if (this.postStrikeLockMode === 'wait_slow') {
      const dx = locked ? (e.movementX ?? 0) : e.clientX - this.lastSwingX;
      const dy = locked ? (e.movementY ?? 0) : e.clientY - this.lastSwingY;
      this.lastSwingX = e.clientX;
      this.lastSwingY = e.clientY;
      if (this.shouldSkipMoveDelta(dx, dy, locked)) {
        return;
      }
      this.postStrikeMovePx += Math.hypot(dx, dy);
    } else if (this.aimingDrag) {
      const dx = locked ? (e.movementX ?? 0) : e.clientX - this.lastAimX;
      const dy = locked ? (e.movementY ?? 0) : e.clientY - this.lastAimY;
      this.lastAimX = e.clientX;
      this.lastAimY = e.clientY;
      if (this.shouldSkipMoveDelta(dx, dy, locked)) {
        return;
      }
      if (this.aimButtonHeld) {
        this.aimDragAccumPx += Math.hypot(dx, dy);
        if (this.aimDragAccumPx >= MOUSE_CLICK_DRAG_THRESHOLD_PX) {
          this.aimDraggedWhileHeld = true;
        }
      }
      this.aimYawDelta -=
        dx * (this.walkPuttingMode ? 0.0042 : 0.0055) * this.lookSensitivity;
      if (!this.walkPuttingMode) {
        this.aimPitchDelta += dy * 0.0045 * this.lookSensitivity;
      }
    }
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (e.button === 0) {
      if (this.postStrikeLockMode === 'wait_release') {
        this.buttonHeld = false;
        this.releaseOwnedPointerLock();
      } else if (this.armed && this.buttonHeld) {
        this.buttonHeld = false;
        if (this.draggedWhileHeld) {
          // User dragged while holding the button and released -> disarm & exit pointer lock.
          this.cancelSwing();
        }
        // Otherwise: user clicked without dragging -> stay armed in pointer lock until
        // they hit the ball, click again, or lose pointer lock!
      } else {
        this.buttonHeld = false;
      }
    }
    if (this.aimingDrag && this.aimButtonHeld && e.button === this.aimButton) {
      this.aimButtonHeld = false;
      if (this.walkPuttingMode || this.aimDraggedWhileHeld) {
        // User dragged while holding and released -> stop rotating & exit pointer lock.
        this.cancelAiming();
      }
      // Otherwise (classic mode click without moving): keep rotating in pointer lock
      // until a second click or pointer lock loss!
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
    if (this.postStrikeLockMode === 'wait_slow') {
      const safeDt = Math.max(0.004, dt);
      const speedPxPerSec = this.postStrikeMovePx / safeDt;
      this.postStrikeMovePx = 0;
      this.postStrikeElapsedSec += dt;
      if (speedPxPerSec <= MOUSE_POST_STRIKE_SLOW_SPEED_PX_SEC) {
        this.postStrikeQuietSec += dt;
      } else {
        this.postStrikeQuietSec = 0;
      }
      if (
        this.postStrikeQuietSec >= MOUSE_POST_STRIKE_SETTLE_SEC ||
        this.postStrikeElapsedSec >= MOUSE_POST_STRIKE_MAX_HOLD_SEC
      ) {
        this.releaseOwnedPointerLock();
      }
    }
    this.canSwing = ballAtRest;
    this.touchpadFriendly = settings.touchpadFriendly;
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
    this.releaseOwnedPointerLock();
    this.canvas.removeEventListener('pointerdown', this.onPointerDown as EventListener);
    this.host?.win.removeEventListener('pointermove', this.onPointerMove as EventListener);
    this.host?.win.removeEventListener('pointerup', this.onPointerUp as EventListener);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu as EventListener);
    this.host?.doc.removeEventListener(
      'pointerlockchange',
      this.onPointerLockChange as EventListener
    );
    this.host?.doc.removeEventListener(
      'pointerlockerror',
      this.onPointerLockError as EventListener
    );
  }
}
