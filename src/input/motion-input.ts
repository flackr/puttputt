import * as THREE from 'three';
import type { UserSettings } from '../core/settings.ts';
import type { Handedness, QuatTuple, Vec3Tuple } from '../core/types.ts';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import {
  PUTTER_ADDRESS_OFFSET,
  updatePutterStateFromLocalSwing,
} from './swing-math.ts';

export type MotionPermissionState =
  | 'unknown'
  | 'granted'
  | 'denied'
  | 'unsupported';

/**
 * Full 3D Magic Window camera pose derived from W3C DeviceOrientationEvent.
 * Lets the player freely tilt/lift/turn the phone upright to look down the
 * fairway at the hole, and lower it back down to see the ball & putter.
 */
export interface MagicWindowPose {
  quaternion: QuatTuple; // Full 3D camera orientation in Three.js world space
  offsetX: number; // World X pendulum translation offset around ball (meters)
  offsetZ: number; // World Z pendulum translation offset around ball (meters)
  lookUpFactor: number; // 0 = looking straight down at ball, 1 = looking horizontally at hole
  handedness: Handedness;
}

interface DeviceMotionConstructorWithPerm {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

const DEG2RAD = Math.PI / 180;
// Fixed -90° rotation around X converting W3C flat screen-up phone into Three.js camera (-Z down)
const Q_SCREEN_TO_WORLD = new THREE.Quaternion(
  -Math.SQRT1_2,
  0,
  0,
  Math.SQRT1_2
);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

function getScreenOrientationRad(): number {
  if (typeof window === 'undefined') return 0;
  const angle =
    window.screen?.orientation?.angle ??
    (window as unknown as { orientation?: number }).orientation ??
    0;
  return typeof angle === 'number' ? angle * DEG2RAD : 0;
}

/**
 * Computes the exact W3C DeviceOrientationEvent -> Three.js Y-up world quaternion
 * (zero gimbal lock at any angle, from flat top-down to vertical camera viewfinder).
 */
export function computeDeviceWorldQuaternion(
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  screenOrientRad: number,
  out: THREE.Quaternion,
  scratchEuler: THREE.Euler,
  scratchQScreen: THREE.Quaternion
): THREE.Quaternion {
  // Standard W3C Z-X'-Y'' intrinsic rotation mapped to Three.js Y-up world
  scratchEuler.set(
    betaDeg * DEG2RAD,
    alphaDeg * DEG2RAD,
    -gammaDeg * DEG2RAD,
    'YXZ'
  );
  out.setFromEuler(scratchEuler);
  out.multiply(Q_SCREEN_TO_WORLD);
  if (screenOrientRad !== 0) {
    scratchQScreen.setFromAxisAngle(Z_AXIS, -screenOrientRad);
    out.multiply(scratchQScreen);
  }
  return out;
}

/**
 * Mobile Physical Phone Swing ("Magic Window" Full-3D Mode).
 *
 * - **Look anywhere naturally:** Uses full 3D W3C DeviceOrientation quaternions
 *   anchored horizontally to your golf aim. Look down at the ball & putter, or
 *   lift/tilt/turn your phone upright like a magic window to look straight down
 *   the fairway at the hole, slopes, and obstacles!
 * - **Automatic handedness / stance agnostic:** Projects the phone's 3D world-space
 *   pendulum motion and linear acceleration directly onto the shot line. Whether
 *   you stand with the hole to your left (right-handed), turn around so the hole
 *   is to your right (left-handed), or face the hole directly, swinging your
 *   phone toward the hole ALWAYS drives the putter straight through the ball!
 */
export class MotionSwingInput {
  private enabled = false;
  private armed = false;
  private permission: MotionPermissionState = 'unknown';
  private handedness: Handedness = 'right';
  private lastAimYawRad = 0;

  // Live W3C orientation (degrees)
  private alphaDeg = 0;
  private betaDeg = 0;
  private gammaDeg = 0;
  private hasOrientation = false;

  // Horizontal heading anchor (captured when entering Magic Window or flipping stance)
  private anchorAlphaDeg = 0;
  private hasAnchor = false;
  private stanceFlipRad = 0; // 0 or PI if user taps Flip L/R without turning physically

  // Low-pass gravity estimate for fallback linear acceleration extraction
  private gravX = 0;
  private gravY = 0;
  private gravZ = 9.81;
  private hasGravityInit = false;

  // World-space pendulum + linear swing state (handedness-agnostic!)
  private readonly armRearLens = new THREE.Vector3(0, -1, 0);
  private readonly armScreenRight = new THREE.Vector3(0, 0, 1);
  private readonly armAimFwd = new THREE.Vector3(0, 0, -1);
  private readonly armAimRight = new THREE.Vector3(1, 0, 0);
  private pendulumForwardMeters = 0;
  private linearSwingVel = 0;
  private linearSwingPos = 0;
  private followThroughTimer = 0;

  private forwardOffset = PUTTER_ADDRESS_OFFSET;
  private lateralOffset = 0;
  private faceTwistRad = 0;
  private readonly viewerAnchorPos: Vec3Tuple = [0, 0, 0];
  private hasViewerAnchor = false;
  private listenersAttached = false;

  // Reusable scratch math objects (zero per-frame allocations)
  private readonly scratchEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly scratchQScreen = new THREE.Quaternion();
  private readonly scratchQPhone = new THREE.Quaternion();
  private readonly scratchQAlign = new THREE.Quaternion();
  private readonly scratchQCam = new THREE.Quaternion();
  private readonly scratchCamRight = new THREE.Vector3();
  private readonly scratchCamTop = new THREE.Vector3();
  private readonly scratchRearLens = new THREE.Vector3();
  private readonly scratchWorldVec = new THREE.Vector3();

  constructor() {
    if (typeof window === 'undefined') {
      this.permission = 'unsupported';
      return;
    }
    if (!('DeviceMotionEvent' in window)) {
      this.permission = 'unsupported';
      return;
    }
    const dm = window.DeviceMotionEvent as unknown as DeviceMotionConstructorWithPerm;
    if (typeof dm.requestPermission !== 'function') {
      this.permission = 'granted';
      this.attachListeners();
    }
  }

  getPermissionState(): MotionPermissionState {
    return this.permission;
  }

  isArmed(): boolean {
    return this.armed;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled && this.hasOrientation) {
      this.anchorAlphaDeg = this.alphaDeg;
      this.hasAnchor = true;
    }
    if (!enabled) {
      this.setArmed(false);
    }
  }

  /**
   * Re-centers the Magic Window horizontal heading at the player's current
   * physical facing direction (useful if seated or after tapping Flip L/R).
   */
  recenterHeading(): void {
    if (this.hasOrientation) {
      this.anchorAlphaDeg = this.alphaDeg;
      this.hasAnchor = true;
    }
  }

  /**
   * Flips which side of the screen the hole starts on by 180° (for seated users
   * who don't want to physically turn around).
   */
  flipStanceSide(): void {
    this.stanceFlipRad = this.stanceFlipRad === 0 ? Math.PI : 0;
  }

  async requestPermissions(): Promise<MotionPermissionState> {
    if (typeof window === 'undefined' || !('DeviceMotionEvent' in window)) {
      this.permission = 'unsupported';
      return this.permission;
    }
    try {
      const dm = window.DeviceMotionEvent as unknown as DeviceMotionConstructorWithPerm;
      if (typeof dm.requestPermission === 'function') {
        const res = await dm.requestPermission();
        if (res !== 'granted') {
          this.permission = 'denied';
          return this.permission;
        }
      }
      const doEvt =
        window.DeviceOrientationEvent as unknown as DeviceMotionConstructorWithPerm;
      if (doEvt && typeof doEvt.requestPermission === 'function') {
        await doEvt.requestPermission().catch(() => 'denied');
      }
      this.permission = 'granted';
      this.attachListeners();
    } catch {
      this.permission = 'denied';
    }
    return this.permission;
  }

  private computeAlignedCameraQuat(aimYawRad: number): THREE.Quaternion {
    const screenRad = getScreenOrientationRad();
    if (this.hasOrientation) {
      computeDeviceWorldQuaternion(
        this.alphaDeg,
        this.betaDeg,
        this.gammaDeg,
        screenRad,
        this.scratchQPhone,
        this.scratchEuler,
        this.scratchQScreen
      );
    } else {
      this.scratchQPhone.copy(Q_SCREEN_TO_WORLD);
    }

    const handSign = this.handedness === 'left' ? -1 : 1;
    const anchorRad = this.hasAnchor ? this.anchorAlphaDeg * DEG2RAD : 0;
    const yawOffset =
      aimYawRad - anchorRad - handSign * (Math.PI * 0.5) + this.stanceFlipRad;
    this.scratchQAlign.setFromAxisAngle(Y_AXIS, yawOffset);
    this.scratchQCam.copy(this.scratchQAlign).multiply(this.scratchQPhone);
    return this.scratchQCam;
  }

  /**
   * Returns the live putting yaw (radians) matching the phone's horizontal
   * screen axis (`-camRight` for right-handed, `+camRight` for left-handed,
   * flipped when `stanceFlipRad !== 0`) so the putter face always faces
   * horizontally from the phone's perspective!
   */
  getEffectiveAimYaw(aimYawRad: number): number {
    if (!this.hasOrientation) return aimYawRad;
    const qCam = this.computeAlignedCameraQuat(aimYawRad);
    this.scratchCamRight.set(1, 0, 0).applyQuaternion(qCam);
    const flipSign = this.stanceFlipRad === 0 ? 1 : -1;
    const puttSide = (this.handedness === 'right' ? -1 : 1) * flipSign;
    const hx = this.scratchCamRight.x * puttSide;
    const hz = this.scratchCamRight.z * puttSide;
    if (hx * hx + hz * hz < 1e-6) {
      return aimYawRad;
    }
    return Math.atan2(-hx, -hz);
  }

  setArmed(armed: boolean): void {
    if (armed && !this.armed) {
      const qCam = this.computeAlignedCameraQuat(this.lastAimYawRad);
      const effectiveYaw = this.getEffectiveAimYaw(this.lastAimYawRad);
      this.armRearLens.set(0, 0, -1).applyQuaternion(qCam);
      this.armScreenRight.set(1, 0, 0).applyQuaternion(qCam);
      this.armAimFwd.set(
        -Math.sin(effectiveYaw),
        0,
        -Math.cos(effectiveYaw)
      );
      this.armAimRight.set(
        Math.cos(effectiveYaw),
        0,
        -Math.sin(effectiveYaw)
      );

      this.pendulumForwardMeters = 0;
      this.linearSwingVel = 0;
      this.linearSwingPos = 0;
      this.forwardOffset = -0.18;
      this.lateralOffset = 0;
      this.faceTwistRad = 0;
      this.followThroughTimer = 0;
    }
    this.armed = armed;
  }

  notifyBallStruck(): void {
    this.armed = false;
    this.followThroughTimer = 0.3;
  }

  ingestOrientationSample(alphaDeg: number, betaDeg: number, gammaDeg: number): void {
    this.alphaDeg = alphaDeg;
    this.betaDeg = betaDeg;
    this.gammaDeg = gammaDeg;
    this.hasOrientation = true;
    if (!this.hasAnchor) {
      this.anchorAlphaDeg = alphaDeg;
      this.hasAnchor = true;
    }
  }

  /**
   * Feeds gyro + linear acceleration samples in phone local coordinates.
   * Transforms BOTH pendulum angular velocity and linear arm acceleration into
   * 3D world space using the live Magic Window quaternion and projects onto the
   * golf shot line (`armAimFwd`), so right-handed, left-handed, and facing-hole
   * swings ALL work automatically!
   */
  ingestMotionSample(
    rotBetaDegPerSec: number,
    rotGammaDegPerSec: number,
    accelY: number,
    accelX: number,
    dtSec: number
  ): void {
    if (!this.armed || dtSec <= 0 || dtSec > 0.12) return;

    const qCam = this.computeAlignedCameraQuat(this.lastAimYawRad);
    this.scratchCamRight.set(1, 0, 0).applyQuaternion(qCam);
    this.scratchCamTop.set(0, 1, 0).applyQuaternion(qCam);
    this.scratchRearLens.set(0, 0, -1).applyQuaternion(qCam);

    // 1. World-space pendulum displacement of rear-lens vector relative to armed address
    //    (works identically for right-handed, left-handed, and back-to-front swings!)
    const dispX = this.scratchRearLens.x - this.armRearLens.x;
    const dispZ = this.scratchRearLens.z - this.armRearLens.z;
    const orientForwardUnit =
      dispX * this.armAimFwd.x + dispZ * this.armAimFwd.z;

    // Tangential angular velocity of rear-lens tip (0, 0, -1) under omega = (rotBeta, rotGamma, 0):
    // omega x (0, 0, -1) = (-rotGamma, +rotBeta, 0) in phone local space -> world space!
    const omegaXLocal = -rotGammaDegPerSec * DEG2RAD;
    const omegaYLocal = rotBetaDegPerSec * DEG2RAD;
    this.scratchWorldVec
      .set(0, 0, 0)
      .addScaledVector(this.scratchCamRight, omegaXLocal)
      .addScaledVector(this.scratchCamTop, omegaYLocal);
    const gyroForwardRate =
      this.scratchWorldVec.x * this.armAimFwd.x +
      this.scratchWorldVec.z * this.armAimFwd.z;

    const integratedUnit = this.pendulumForwardMeters + gyroForwardRate * dtSec;
    this.pendulumForwardMeters =
      integratedUnit * 0.68 + orientForwardUnit * 0.32;

    // 2. World-space physical linear arm acceleration projected onto aim forward
    this.scratchWorldVec
      .set(0, 0, 0)
      .addScaledVector(this.scratchCamRight, accelX)
      .addScaledVector(this.scratchCamTop, accelY);
    const forwardLinAcc =
      this.scratchWorldVec.x * this.armAimFwd.x +
      this.scratchWorldVec.z * this.armAimFwd.z;
    const linAcc = Math.abs(forwardLinAcc) > 0.22 ? forwardLinAcc : 0;

    this.linearSwingVel =
      (this.linearSwingVel + linAcc * dtSec * 0.72) * Math.exp(-3.0 * dtSec);
    this.linearSwingPos =
      (this.linearSwingPos + this.linearSwingVel * dtSec) *
      Math.exp(-1.3 * dtSec);
  }

  private attachListeners(): void {
    if (this.listenersAttached || typeof window === 'undefined') return;
    this.listenersAttached = true;
    window.addEventListener('deviceorientation', this.onDeviceOrientation);
    window.addEventListener('devicemotion', this.onDeviceMotion);
  }

  private readonly onDeviceOrientation = (e: DeviceOrientationEvent): void => {
    if (
      typeof e.alpha === 'number' &&
      typeof e.beta === 'number' &&
      typeof e.gamma === 'number'
    ) {
      this.ingestOrientationSample(e.alpha, e.beta, e.gamma);
    }
  };

  private readonly onDeviceMotion = (e: DeviceMotionEvent): void => {
    const rr = e.rotationRate;
    const dtSec = e.interval && e.interval > 0 ? e.interval / 1000 : 1 / 60;

    let accX = e.acceleration?.x ?? null;
    let accY = e.acceleration?.y ?? null;

    if (accX === null || (accX === 0 && accY === 0)) {
      const ag = e.accelerationIncludingGravity;
      if (ag && typeof ag.x === 'number') {
        const gx = ag.x ?? 0;
        const gy = ag.y ?? 0;
        const gz = ag.z ?? 9.81;
        if (!this.hasGravityInit) {
          this.gravX = gx;
          this.gravY = gy;
          this.gravZ = gz;
          this.hasGravityInit = true;
        } else {
          const alpha = 0.85;
          this.gravX = alpha * this.gravX + (1 - alpha) * gx;
          this.gravY = alpha * this.gravY + (1 - alpha) * gy;
          this.gravZ = alpha * this.gravZ + (1 - alpha) * gz;
        }
        accX = gx - this.gravX;
        accY = gy - this.gravY;
      }
    }

    this.ingestMotionSample(
      rr?.beta ?? 0,
      rr?.gamma ?? 0,
      accY ?? 0,
      accX ?? 0,
      dtSec
    );
  };

  getMagicWindowPose(aimYawRad: number, out: MagicWindowPose): MagicWindowPose {
    this.lastAimYawRad = aimYawRad;
    const qCam = this.computeAlignedCameraQuat(aimYawRad);
    out.quaternion[0] = qCam.x;
    out.quaternion[1] = qCam.y;
    out.quaternion[2] = qCam.z;
    out.quaternion[3] = qCam.w;

    // Rear lens world vector tells us how far up toward the horizon the player is looking!
    // rearLens.y = -1 (looking straight down at ball) -> lookUpFactor = 0
    // rearLens.y =  0 (holding phone vertical looking at hole) -> lookUpFactor = 1
    this.scratchRearLens.set(0, 0, -1).applyQuaternion(qCam);
    const lookUp = Math.max(0, Math.min(1, 1 + this.scratchRearLens.y));
    out.lookUpFactor = lookUp;

    // Gentle pendulum camera glide when looking down at the ball (fades out when peeking up at hole)
    const glideScale = (1 - lookUp * 0.7) * 0.34;
    if (this.armed) {
      out.offsetX = Math.max(
        -0.38,
        Math.min(0.38, (this.scratchRearLens.x - this.armRearLens.x) * glideScale)
      );
      out.offsetZ = Math.max(
        -0.38,
        Math.min(0.38, (this.scratchRearLens.z - this.armRearLens.z) * glideScale)
      );
    } else {
      out.offsetX = 0;
      out.offsetZ = 0;
    }

    out.handedness = this.handedness;
    return out;
  }

  update(
    putterOut: PutterHeadState,
    ballPos: Vec3Tuple,
    ballAtRest: boolean,
    aimYawRad: number,
    settings: UserSettings,
    dt: number
  ): void {
    if (!this.enabled) return;
    this.handedness = settings.handedness;
    this.lastAimYawRad = aimYawRad;

    const effectiveYaw = this.getEffectiveAimYaw(aimYawRad);

    // Anchor putter to the viewer's standing spot so follow-through & idle club
    // stay with the viewer instead of chasing the rolling ball down the green!
    if (ballAtRest || !this.hasViewerAnchor) {
      this.viewerAnchorPos[0] = ballPos[0];
      this.viewerAnchorPos[1] = ballPos[1];
      this.viewerAnchorPos[2] = ballPos[2];
      this.hasViewerAnchor = true;
    }

    if (this.followThroughTimer > 0) {
      this.followThroughTimer = Math.max(0, this.followThroughTimer - dt);
      updatePutterStateFromLocalSwing(
        putterOut,
        this.viewerAnchorPos,
        effectiveYaw,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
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
      this.armed = false;
      const damp = 1 - Math.exp(-8 * dt);
      this.forwardOffset += (PUTTER_ADDRESS_OFFSET - this.forwardOffset) * damp;
      this.lateralOffset *= 1 - damp;
      updatePutterStateFromLocalSwing(
        putterOut,
        this.viewerAnchorPos,
        effectiveYaw,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: 0,
          armed: false,
          visible: true,
        },
        dt,
        0.3
      );
      putterOut.active = false;
      return;
    }

    if (this.armed) {
      const armLen = settings.motionArmLength;
      const sens = settings.motionSensitivity;

      // Combine world-space pendulum arc + world-space linear arm swing!
      const swingDisp =
        (this.pendulumForwardMeters * armLen * 1.45 +
          this.linearSwingPos * 1.65) *
        sens;
      this.forwardOffset = Math.max(
        -0.72,
        Math.min(0.45, -0.18 + swingDisp)
      );

      // Compute gentle lateral heel/toe drift in world space relative to armed pose;
      // clubface orientation tracks the phone's live horizontal rotation 1:1 via `effectiveYaw`!
      const qCam = this.computeAlignedCameraQuat(aimYawRad);
      this.scratchRearLens.set(0, 0, -1).applyQuaternion(qCam);

      const latDisp =
        (this.scratchRearLens.x - this.armRearLens.x) * this.armAimRight.x +
        (this.scratchRearLens.z - this.armRearLens.z) * this.armAimRight.z;
      this.lateralOffset = Math.max(-0.06, Math.min(0.06, latDisp * 0.14));
      this.faceTwistRad = 0;

      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        effectiveYaw,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: 0,
          armed: true,
          visible: true,
        },
        dt,
        0.65
      );
    } else {
      const damp = 1 - Math.exp(-12 * dt);
      this.forwardOffset += (PUTTER_ADDRESS_OFFSET - this.forwardOffset) * damp;
      this.lateralOffset *= 1 - damp;
      this.faceTwistRad = 0;

      updatePutterStateFromLocalSwing(
        putterOut,
        ballPos,
        effectiveYaw,
        {
          forwardOffset: this.forwardOffset,
          lateralOffset: this.lateralOffset,
          faceTwistRad: 0,
          armed: false,
          visible: true,
        },
        dt,
        0.3
      );
    }
  }

  dispose(): void {
    if (this.listenersAttached && typeof window !== 'undefined') {
      window.removeEventListener('deviceorientation', this.onDeviceOrientation);
      window.removeEventListener('devicemotion', this.onDeviceMotion);
      this.listenersAttached = false;
    }
  }
}
