import * as THREE from 'three';
import type { UserSettings } from '../core/settings.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import type { XrControllerTracker } from './xr-controllers.ts';

interface PoseSample {
  timeSec: number;
  x: number;
  y: number;
  z: number;
}

const VELOCITY_WINDOW_SEC = 0.022; // 22 ms velocity smoothing window (responsive on quick reversals)
const RING_SIZE = 12;
const MIN_SHAFT_LENGTH = 0.35; // meters
const MAX_SHAFT_LENGTH = 1.35; // meters max extension toward ground level
const DEFAULT_AIR_SHAFT_LENGTH = 0.95; // meters when pointing level/upward

export type GroundHeightSampler = (
  x: number,
  z: number,
  hintY: number
) => number;

export interface XrPutterUpdateResult {
  snapToBall: boolean;
  /** Non-null when the player pulls the trigger on a hand to make it the active putting hand */
  switchedHand: 'left' | 'right' | null;
  /** Non-null on the frame the player releases a grabbed over-the-shoulder ball */
  dropBallPosition: Vec3Tuple | null;
}

export interface XrPutterPlatformRide {
  dx: number;
  dy: number;
  dz: number;
  dYaw: number;
  pivotX: number;
  pivotZ: number;
}

export interface XrPutterUpdateOptions {
  /** Suppresses putter-ball collisions (e.g. while walking/turning with joystick, snapping, or using VR UI) */
  suppressCollision?: boolean;
  /** Prevents trigger pull from switching putting hand while clicking a VR UI panel */
  blockTriggerSwitch?: boolean;
  /**
   * Frame rigid displacement applied to `xrRig` while riding the SAME moving
   * platform as the ball. Compensating previous clubhead samples by this delta
   * keeps swept OBB-sphere contact & swing velocity exact in the platform's
   * co-moving frame.
   */
  platformRide?: XrPutterPlatformRide | null;
}

/**
 * WebXR 6DOF hand-controller physical putter driver.
 * - Shaft tilts strictly along the direction the player's hand/controller is
 *   pointing and extends along that ray down toward ground level up to
 *   MAX_SHAFT_LENGTH (1.35 m), keeping the grip glued 1:1 in the player's hand!
 * - Filters clubhead velocity over a 35 ms pose ring buffer to remove tracking jitter.
 * - Fires subtle controller haptics on ball impact.
 * - Primary button (A/X) snaps the XR rig cleanly into putting stance beside the ball.
 * - Over-the-shoulder ball drop: reach off-hand near/behind your shoulder and
 *   pull trigger to grab a practice ball; release trigger anywhere to drop it!
 */
export interface HapticGamepadLike {
  hapticActuators?: Array<{
    pulse?: (value: number, duration: number) => Promise<boolean> | boolean | void;
  }>;
  vibrationActuator?: {
    pulse?: (value: number, duration: number) => Promise<boolean> | boolean | void;
    playEffect?: (
      type: string,
      params: {
        startDelay?: number;
        duration: number;
        weakMagnitude?: number;
        strongMagnitude?: number;
      }
    ) => Promise<string> | string | void;
  };
}

/**
 * Triggers a short haptic pulse on a WebXR controller gamepad across both
 * legacy `hapticActuators[0].pulse(...)` and modern Chromium/Quest
 * `vibrationActuator.pulse(...)` / `vibrationActuator.playEffect('dual-rumble', ...)`.
 */
export function triggerGamepadHaptic(
  gp: HapticGamepadLike | null | undefined,
  intensity: number,
  durationMs: number
): boolean {
  if (!gp) return false;
  const clampedIntensity = Math.max(0, Math.min(1, intensity));
  const clampedDuration = Math.max(10, Math.round(durationMs));

  const swallowRejection = (res: unknown): void => {
    if (res && typeof (res as Promise<unknown>).catch === 'function') {
      void (res as Promise<unknown>).catch(() => {
        // Ignore transient XR actuator rejections
      });
    }
  };

  try {
    const legacy = gp.hapticActuators?.[0];
    if (legacy && typeof legacy.pulse === 'function') {
      swallowRejection(legacy.pulse(clampedIntensity, clampedDuration));
      return true;
    }

    const vib = gp.vibrationActuator;
    if (vib) {
      if (typeof vib.pulse === 'function') {
        swallowRejection(vib.pulse(clampedIntensity, clampedDuration));
        return true;
      }
      if (typeof vib.playEffect === 'function') {
        swallowRejection(
          vib.playEffect('dual-rumble', {
            startDelay: 0,
            duration: clampedDuration,
            weakMagnitude: clampedIntensity,
            strongMagnitude: clampedIntensity,
          })
        );
        return true;
      }
    }
  } catch {
    // Ignore unsupported or transiently disconnected XR haptic actuators
  }
  return false;
}

/**
 * Computes crisp tactile haptic intensity & duration (ms) for a putter-ball contact.
 */
export function computeImpactHapticParams(impactSpeed: number): {
  intensity: number;
  durationMs: number;
} {
  const speed = Math.max(0, impactSpeed);
  return {
    intensity: Math.max(0.28, Math.min(1.0, 0.22 + speed * 0.22)),
    durationMs: Math.round(35 + Math.min(45, speed * 10)),
  };
}

export class XrPutterInput {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controllers: XrControllerTracker;
  readonly heldBallMesh: THREE.Mesh;
  private readonly ring: PoseSample[] = [];
  private ringHead = 0;
  private ringCount = 0;
  private activeGamepad: Gamepad | null = null;
  private offHandGamepad: Gamepad | null = null;
  private prevSnapPressed = false;
  private prevOffTriggerPressed = false;
  private prevLeftTriggerPressed = false;
  private prevRightTriggerPressed = false;
  private holdingDropBall = false;
  private wasTracking = false;
  private lastHandedness: 'left' | 'right' | null = null;
  private lastSampleTimeSec = 0;
  private shaftLength = 0.88;

  // Scratch vectors/quaternions (zero per-frame allocations)
  private readonly ctrlPos = new THREE.Vector3();
  private readonly ctrlQuat = new THREE.Quaternion();
  private readonly offCtrlPos = new THREE.Vector3();
  private readonly headPos = new THREE.Vector3();
  private readonly headFwd = new THREE.Vector3();
  private readonly toOffHand = new THREE.Vector3();
  private readonly shaftDir = new THREE.Vector3();
  private readonly clubHeadPos = new THREE.Vector3();
  private readonly faceNormal = new THREE.Vector3();
  private readonly rightAxis = new THREE.Vector3();
  private readonly upAxis = new THREE.Vector3(0, 1, 0);
  private readonly negFace = new THREE.Vector3();
  private readonly putterQuat = new THREE.Quaternion();
  private readonly basisMat = new THREE.Matrix4();
  private readonly dropPosScratch: Vec3Tuple = [0, 0, 0];

  constructor(
    renderer: THREE.WebGLRenderer,
    controllers: XrControllerTracker
  ) {
    this.renderer = renderer;
    this.controllers = controllers;
    for (let i = 0; i < RING_SIZE; i++) {
      this.ring.push({ timeSec: 0, x: 0, y: 0, z: 0 });
    }
    this.heldBallMesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.024, 1),
      new THREE.MeshBasicMaterial({
        color: 0xe0f2fe,
        transparent: true,
        opacity: 0.88,
      })
    );
    this.heldBallMesh.visible = false;
    this.heldBallMesh.name = 'vr-held-drop-ball';
  }

  /**
   * Returns current physical shaft length in meters (from putter head up to hand grip).
   */
  getShaftLength(): number {
    return this.shaftLength;
  }

  /**
   * Clears velocity ring & previous pose anchor so snapping or teleporting
   * never causes a phantom swept collision between old and new positions.
   */
  resetTracking(): void {
    this.wasTracking = false;
    this.ringCount = 0;
  }

  private pulseGamepad(gp: Gamepad | null, intensity: number, durationMs: number): void {
    triggerGamepadHaptic(gp as HapticGamepadLike | null, intensity, durationMs);
  }

  triggerImpactHaptic(impactSpeed: number): void {
    const { intensity, durationMs } = computeImpactHapticParams(impactSpeed);
    let gp = this.activeGamepad;
    if (!gp && this.renderer.xr.isPresenting && this.lastHandedness) {
      const tracked = this.controllers.getHand(this.lastHandedness);
      gp = tracked?.inputSource.gamepad ?? null;
    }
    this.pulseGamepad(gp, intensity, durationMs);
  }

  /**
   * Fires a distinct double-pulse haptic tap on both controllers when it becomes
   * the VR player's turn in Turn-Based mode!
   */
  triggerTurnHaptic(): void {
    this.pulseGamepad(this.activeGamepad, 0.55, 85);
    this.pulseGamepad(this.offHandGamepad, 0.45, 85);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        this.pulseGamepad(this.activeGamepad, 0.72, 110);
        this.pulseGamepad(this.offHandGamepad, 0.55, 110);
      }, 150);
    }
  }

  /**
   * Updates `putterOut` from the dominant WebXR hand controller and handles
   * off-hand over-the-shoulder ball grab & drop!
   */
  update(
    putterOut: PutterHeadState,
    ballPos: Vec3Tuple,
    settings: UserSettings,
    elapsedSec: number,
    camera: THREE.PerspectiveCamera,
    sampleGroundHeight?: GroundHeightSampler,
    options: XrPutterUpdateOptions = {}
  ): XrPutterUpdateResult {
    const session = this.renderer.xr.getSession();
    if (!this.renderer.xr.isPresenting || !session) {
      putterOut.active = false;
      putterOut.visible = false;
      this.heldBallMesh.visible = false;
      this.holdingDropBall = false;
      this.wasTracking = false;
      this.ringCount = 0;
      this.activeGamepad = null;
      this.offHandGamepad = null;
      this.prevLeftTriggerPressed = false;
      this.prevRightTriggerPressed = false;
      return {
        snapToBall: false,
        switchedHand: null,
        dropBallPosition: null,
      };
    }

    const leftTracked = this.controllers.getHand('left');
    const rightTracked = this.controllers.getHand('right');
    const leftTriggerNow = Boolean(
      leftTracked?.inputSource.gamepad?.buttons[0]?.pressed
    );
    const rightTriggerNow = Boolean(
      rightTracked?.inputSource.gamepad?.buttons[0]?.pressed
    );
    const leftTriggerRising = leftTriggerNow && !this.prevLeftTriggerPressed;
    const rightTriggerRising = rightTriggerNow && !this.prevRightTriggerPressed;
    this.prevLeftTriggerPressed = leftTriggerNow;
    this.prevRightTriggerPressed = rightTriggerNow;

    let activeHand: 'left' | 'right' = settings.handedness;
    let switchedHand: 'left' | 'right' | null = null;

    // Single-controller auto-fallback if only one controller is currently tracked
    if (activeHand === 'right' && !rightTracked && leftTracked) {
      activeHand = 'left';
      switchedHand = 'left';
    } else if (activeHand === 'left' && !leftTracked && rightTracked) {
      activeHand = 'right';
      switchedHand = 'right';
    }

    // Check whether off-hand trigger is reaching behind shoulder for practice ball grab
    const currentOffHandSide = activeHand === 'right' ? 'left' : 'right';
    const currentOffTracked =
      currentOffHandSide === 'left' ? leftTracked : rightTracked;
    let offHandNearShoulder = false;
    if (currentOffTracked) {
      currentOffTracked.controller.getWorldPosition(this.offCtrlPos);
      camera.getWorldPosition(this.headPos);
      camera.getWorldDirection(this.headFwd);
      this.toOffHand.subVectors(this.offCtrlPos, this.headPos);
      const distHead = this.toOffHand.length();
      const forwardDot = this.toOffHand.dot(this.headFwd);
      offHandNearShoulder =
        distHead < 0.58 &&
        this.offCtrlPos.y > this.headPos.y - 0.35 &&
        forwardDot < 0.18;
    }

    // Pulling the trigger on EITHER controller makes that controller the putting hand!
    if (!options.blockTriggerSwitch && !this.holdingDropBall) {
      if (
        leftTriggerRising &&
        leftTracked &&
        activeHand !== 'left' &&
        !(currentOffHandSide === 'left' && offHandNearShoulder)
      ) {
        activeHand = 'left';
        switchedHand = 'left';
        this.pulseGamepad(leftTracked.inputSource.gamepad ?? null, 0.35, 35);
      } else if (
        rightTriggerRising &&
        rightTracked &&
        activeHand !== 'right' &&
        !(currentOffHandSide === 'right' && offHandNearShoulder)
      ) {
        activeHand = 'right';
        switchedHand = 'right';
        this.pulseGamepad(rightTracked.inputSource.gamepad ?? null, 0.35, 35);
      }
    }

    if (this.lastHandedness !== activeHand) {
      // Reset tracking ring when player swaps dominant putter hand so no phantom swing jump fires
      this.lastHandedness = activeHand;
      this.wasTracking = false;
      this.ringCount = 0;
      this.holdingDropBall = false;
      this.heldBallMesh.visible = false;
    }

    const offHandSide = activeHand === 'right' ? 'left' : 'right';
    const domTracked = activeHand === 'right' ? rightTracked : leftTracked;
    const offTracked = offHandSide === 'right' ? rightTracked : leftTracked;

    this.activeGamepad = domTracked?.inputSource.gamepad ?? null;
    this.offHandGamepad = offTracked?.inputSource.gamepad ?? null;

    let snapButtonNow = false;
    let offTriggerNow = false;
    if (offTracked?.inputSource.gamepad?.buttons[0]?.pressed) {
      offTriggerNow = true;
    }
    // Primary button (A / X) on EITHER controller snaps player next to ball!
    for (const h of [leftTracked, rightTracked]) {
      const gp = h?.inputSource.gamepad;
      if (gp && gp.buttons.length > 4 && gp.buttons[4].pressed) {
        snapButtonNow = true;
      }
    }

    const snapTriggered = snapButtonNow && !this.prevSnapPressed;
    this.prevSnapPressed = snapButtonNow;
    if (snapTriggered) {
      this.resetTracking();
    }

    // Over-the-shoulder ball grab & drop using off-hand trigger
    let dropBallPosition: Vec3Tuple | null = null;
    if (offTracked) {
      const offCtrl = offTracked.controller;
      offCtrl.getWorldPosition(this.offCtrlPos);
      camera.getWorldPosition(this.headPos);
      camera.getWorldDirection(this.headFwd);
      this.toOffHand.subVectors(this.offCtrlPos, this.headPos);
      const distHead = this.toOffHand.length();
      const forwardDot = this.toOffHand.dot(this.headFwd);
      const nearShoulder =
        distHead < 0.58 &&
        this.offCtrlPos.y > this.headPos.y - 0.35 &&
        forwardDot < 0.18;

      if (
        !this.holdingDropBall &&
        offTriggerNow &&
        !this.prevOffTriggerPressed &&
        nearShoulder
      ) {
        this.holdingDropBall = true;
        this.pulseGamepad(this.offHandGamepad, 0.35, 35);
      } else if (this.holdingDropBall && !offTriggerNow) {
        this.holdingDropBall = false;
        this.dropPosScratch[0] = this.offCtrlPos.x;
        this.dropPosScratch[1] = this.offCtrlPos.y;
        this.dropPosScratch[2] = this.offCtrlPos.z;
        dropBallPosition = this.dropPosScratch;
        this.pulseGamepad(this.offHandGamepad, 0.25, 25);
      }

      this.heldBallMesh.visible = this.holdingDropBall;
      if (this.holdingDropBall) {
        this.heldBallMesh.position.copy(this.offCtrlPos);
      }
    } else {
      this.holdingDropBall = false;
      this.heldBallMesh.visible = false;
    }
    this.prevOffTriggerPressed = offTriggerNow;

    if (!domTracked) {
      putterOut.active = false;
      putterOut.visible = false;
      this.wasTracking = false;
      return { snapToBall: snapTriggered, switchedHand, dropBallPosition };
    }

    // Optional Grip-to-Putt safety setting: putter only appears & collides while holding grip!
    const gripPressed = Boolean(
      domTracked.inputSource.gamepad?.buttons[1]?.pressed
    );
    if (settings.gripToPutt && !gripPressed) {
      putterOut.active = false;
      putterOut.visible = false;
      this.wasTracking = false;
      this.ringCount = 0;
      return { snapToBall: snapTriggered, switchedHand, dropBallPosition };
    }

    const controller = domTracked.controller;
    controller.getWorldPosition(this.ctrlPos);
    controller.getWorldQuaternion(this.ctrlQuat);

    // Shaft tilts identically along the controller's pointing direction (-Z)
    this.shaftDir.set(0, 0, -1).applyQuaternion(this.ctrlQuat).normalize();

    // Extend along the hand's pointing ray toward the ACTUAL 3D course ground
    // height right underneath the clubhead (up to MAX_SHAFT_LENGTH = 1.35 m),
    // but NEVER extend lower than the ball's height (`ballPos[1]`) so putting near
    // the edge of a raised ledge/bridge stays naturally aligned with the ball!
    const clubSoleOffset = 0.022;
    const minClubY = ballPos[1];
    let targetGroundY = minClubY;
    let shaftLen = DEFAULT_AIR_SHAFT_LENGTH;
    if (this.shaftDir.y < -0.08) {
      for (let pass = 0; pass < 2; pass++) {
        const clampedTargetY = Math.max(minClubY, targetGroundY);
        const distToFloor = (clampedTargetY - this.ctrlPos.y) / this.shaftDir.y;
        if (distToFloor > 0) {
          shaftLen = Math.max(
            MIN_SHAFT_LENGTH,
            Math.min(MAX_SHAFT_LENGTH, distToFloor)
          );
        }
        if (sampleGroundHeight) {
          const probeX = this.ctrlPos.x + this.shaftDir.x * shaftLen;
          const probeZ = this.ctrlPos.z + this.shaftDir.z * shaftLen;
          const surfaceY = sampleGroundHeight(probeX, probeZ, clampedTargetY);
          // Avoid drifting upward when sampleGroundHeight falls back to clampedTargetY
          // over water/void, and ignore overhead bridges/ledges far above the ball.
          const hasValidGround =
            Math.abs(surfaceY - clampedTargetY) > 1e-5 &&
            surfaceY <= minClubY + 0.35;
          targetGroundY = hasValidGround
            ? Math.max(minClubY, surfaceY + clubSoleOffset)
            : minClubY;
        }
      }
      // Final safety clamp: never let the clubhead drop below ballPos[1]
      const maxLenToBallY = (minClubY - this.ctrlPos.y) / this.shaftDir.y;
      if (maxLenToBallY > 0 && shaftLen > maxLenToBallY) {
        shaftLen = Math.max(MIN_SHAFT_LENGTH, maxLenToBallY);
      }
    }
    this.shaftLength = shaftLen;

    // Putter head sits at the tip of the shaft; grip sits at ctrlPos!
    this.clubHeadPos.copy(this.ctrlPos).addScaledVector(this.shaftDir, shaftLen);

    // Up axis of putter visual points strictly back along the shaft into the hand
    this.upAxis.copy(this.shaftDir).negate();

    // Striking face normal derived from controller grip axis, orthogonalized to shaft
    const strikeSign = activeHand === 'right' ? -1 : 1;
    this.faceNormal.set(strikeSign, 0, 0).applyQuaternion(this.ctrlQuat);
    const dotUp = this.faceNormal.dot(this.upAxis);
    this.faceNormal.addScaledVector(this.upAxis, -dotUp);
    if (this.faceNormal.lengthSq() < 1e-5) {
      this.faceNormal.set(0, 0, -1);
    } else {
      this.faceNormal.normalize();
    }

    this.rightAxis.crossVectors(this.faceNormal, this.upAxis).normalize();
    this.negFace.copy(this.faceNormal).negate();
    this.basisMat.makeBasis(this.rightAxis, this.upAxis, this.negFace);
    this.putterQuat.setFromRotationMatrix(this.basisMat);

    // When riding the same moving platform as the ball, shift prior clubhead
    // poses by the platform's rigid displacement this frame so swept OBB-sphere
    // contact & velocity filtering measure pure hand swing relative to the platform!
    const ride = options.platformRide;
    if (ride && this.wasTracking) {
      const hasYaw = Math.abs(ride.dYaw) > 1e-6;
      const cosR = hasYaw ? Math.cos(ride.dYaw) : 1;
      const sinR = hasYaw ? Math.sin(ride.dYaw) : 0;
      let px = putterOut.position[0] + ride.dx;
      const py = putterOut.position[1] + ride.dy;
      let pz = putterOut.position[2] + ride.dz;
      if (hasYaw) {
        const ox = px - ride.pivotX;
        const oz = pz - ride.pivotZ;
        px = ride.pivotX + ox * cosR + oz * sinR;
        pz = ride.pivotZ - ox * sinR + oz * cosR;
      }
      putterOut.position[0] = px;
      putterOut.position[1] = py;
      putterOut.position[2] = pz;
      for (let i = 0; i < this.ringCount; i++) {
        const s = this.ring[i];
        let rx = s.x + ride.dx;
        const ry = s.y + ride.dy;
        let rz = s.z + ride.dz;
        if (hasYaw) {
          const ox = rx - ride.pivotX;
          const oz = rz - ride.pivotZ;
          rx = ride.pivotX + ox * cosR + oz * sinR;
          rz = ride.pivotZ - ox * sinR + oz * cosR;
        }
        s.x = rx;
        s.y = ry;
        s.z = rz;
      }
    }

    // Record sample in velocity ring buffer
    const slot = this.ring[this.ringHead];
    slot.timeSec = elapsedSec;
    slot.x = this.clubHeadPos.x;
    slot.y = this.clubHeadPos.y;
    slot.z = this.clubHeadPos.z;
    this.ringHead = (this.ringHead + 1) % RING_SIZE;
    this.ringCount = Math.min(RING_SIZE, this.ringCount + 1);

    let oldest = slot;
    for (let i = 0; i < this.ringCount; i++) {
      const s = this.ring[i];
      if (
        elapsedSec - s.timeSec <= VELOCITY_WINDOW_SEC &&
        s.timeSec < oldest.timeSec
      ) {
        oldest = s;
      }
    }

    const frameDt = Math.max(0.004, elapsedSec - this.lastSampleTimeSec);
    this.lastSampleTimeSec = elapsedSec;

    if (!this.wasTracking) {
      // First tracked frame: anchor previousPosition so there's no phantom jump sweep
      putterOut.previousPosition[0] = this.clubHeadPos.x;
      putterOut.previousPosition[1] = this.clubHeadPos.y;
      putterOut.previousPosition[2] = this.clubHeadPos.z;
      this.wasTracking = true;
    } else {
      putterOut.previousPosition[0] = putterOut.position[0];
      putterOut.previousPosition[1] = putterOut.position[1];
      putterOut.previousPosition[2] = putterOut.position[2];
    }

    putterOut.position[0] = this.clubHeadPos.x;
    putterOut.position[1] = this.clubHeadPos.y;
    putterOut.position[2] = this.clubHeadPos.z;

    const instVx = (this.clubHeadPos.x - putterOut.previousPosition[0]) / frameDt;
    const instVy = (this.clubHeadPos.y - putterOut.previousPosition[1]) / frameDt;
    const instVz = (this.clubHeadPos.z - putterOut.previousPosition[2]) / frameDt;

    const span = elapsedSec - oldest.timeSec;
    if (span > 0.004) {
      const winVx = (this.clubHeadPos.x - oldest.x) / span;
      const winVy = (this.clubHeadPos.y - oldest.y) / span;
      const winVz = (this.clubHeadPos.z - oldest.z) / span;
      // If the player just reversed from backswing into forward stroke within the
      // smoothing window, window velocity can cancel out — trust instantaneous frame velocity!
      const align = winVx * instVx + winVy * instVy + winVz * instVz;
      const instSpdSq = instVx * instVx + instVy * instVy + instVz * instVz;
      const winSpdSq = winVx * winVx + winVy * winVy + winVz * winVz;
      if (align < 0 || instSpdSq > winSpdSq * 2.25) {
        putterOut.velocity[0] = instVx;
        putterOut.velocity[1] = instVy;
        putterOut.velocity[2] = instVz;
      } else {
        putterOut.velocity[0] = winVx * 0.6 + instVx * 0.4;
        putterOut.velocity[1] = winVy * 0.6 + instVy * 0.4;
        putterOut.velocity[2] = winVz * 0.6 + instVz * 0.4;
      }
    } else {
      putterOut.velocity[0] = instVx;
      putterOut.velocity[1] = instVy;
      putterOut.velocity[2] = instVz;
    }

    putterOut.faceNormal[0] = this.faceNormal.x;
    putterOut.faceNormal[1] = this.faceNormal.y;
    putterOut.faceNormal[2] = this.faceNormal.z;

    putterOut.rightAxis[0] = this.rightAxis.x;
    putterOut.rightAxis[1] = this.rightAxis.y;
    putterOut.rightAxis[2] = this.rightAxis.z;

    putterOut.upAxis[0] = this.upAxis.x;
    putterOut.upAxis[1] = this.upAxis.y;
    putterOut.upAxis[2] = this.upAxis.z;

    putterOut.orientation[0] = this.putterQuat.x;
    putterOut.orientation[1] = this.putterQuat.y;
    putterOut.orientation[2] = this.putterQuat.z;
    putterOut.orientation[3] = this.putterQuat.w;

    // Suppress putter-ball collisions while moving/turning with joystick, snapping,
    // or interacting with a floating VR menu (also reset tracking so no jump-sweep fires!)
    if (options.suppressCollision || snapTriggered) {
      putterOut.active = false;
      putterOut.visible = true;
      this.wasTracking = false;
      this.ringCount = 0;
      return { snapToBall: snapTriggered, switchedHand, dropBallPosition };
    }

    putterOut.active = true;
    putterOut.visible = true;

    return { snapToBall: snapTriggered, switchedHand, dropBallPosition };
  }
}
