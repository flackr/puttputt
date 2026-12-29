import * as THREE from 'three';
import type { HoleViewpoint } from '../course/schema.ts';
import { viewpointForwardDir } from '../course/schema.ts';
import type { UserSettings } from '../core/settings.ts';
import type {
  Handedness,
  QuatTuple,
  TurnMode,
  Vec3Tuple,
} from '../core/types.ts';
import type { MagicWindowPose } from '../input/motion-input.ts';
import type { XrControllerTracker } from '../input/xr-controllers.ts';
import {
  triggerGamepadHaptic,
  type HapticGamepadLike,
} from '../input/xr-input.ts';
import {
  attachPlayerToMovingPlatform,
  computePlayerPlatformRideDelta,
  createPlatformRideAnchor,
  updatePlayerPlatformAnchor,
  type PlatformRideAnchor,
  type PlatformRideDelta,
  type SafeStandResult,
  type WalkableCollider,
  type WalkColliderOptions,
  type WalkStepResult,
} from '../physics/walkable.ts';

export interface XrPlatformRideFrame {
  ownerId: string | null;
  riding: boolean;
  dx: number;
  dy: number;
  dz: number;
  dYaw: number;
  pivotX: number;
  pivotZ: number;
}

export type ClubhouseCameraPreset =
  | 'clubhouse_board'
  | 'practice_green'
  | 'island_overview';

export type DesktopCameraMode = 'orbit' | 'free_walk' | 'putting' | 'magic_window';

export const XR_SNAP_TURN_ENGAGE_THRESHOLD = 0.72;
export const XR_SNAP_TURN_RELEASE_THRESHOLD = 0.38;
export const XR_WALK_MAX_STEP_DOWN = 0.5;
export const XR_ROOMSCALE_MAX_DROP = 0.45;
/** Cosine of 30° from vertical (+Y): aiming steeper than 60° above horizon counts as "mostly up". */
export const XR_FLIGHT_VERTICAL_CONE_COS = Math.cos((30 * Math.PI) / 180);
export const XR_FLIGHT_CHARGE_PITCH_Y = 0.42;
export const XR_FLIGHT_HOLD_DURATION_SEC = 0.95;
const XR_WALK_OPTIONS: WalkColliderOptions = {
  maxStepDown: XR_WALK_MAX_STEP_DOWN,
};

export interface XrStandPose {
  standX: number;
  standZ: number;
  desiredWorldYaw: number;
}

export interface WalkPuttStancePose {
  standX: number;
  standZ: number;
  eyeOffsetY: number;
  stanceYaw: number;
  stancePitch: number;
  /** Eye-to-ball distance (m) used to compute exact local neck-turn angle to a cup */
  eyeToBallDist: number;
  /** Default local neck-axis turn (rad) when holding Q (+left for RH, -right for LH) */
  lookUpNeckTurnRad: number;
  /** Maximum local neck-axis turn (rad) so peeking never looks further than the hole */
  maxNeckTurnRad: number;
}

const LOCAL_Y_AXIS = new THREE.Vector3(0, 1, 0);
const LOCAL_X_AXIS = new THREE.Vector3(1, 0, 0);

function wrapAngleRad(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Computes the Desktop Walk-Putting first-person stance square beside the ball:
 * stands directly to the side of the ball (`±0.52 m`, hole to screen-left for
 * right-handed, screen-right for left-handed) looking straight down at the ball.
 *
 * Because the camera's local XZ plane contains both the eye->ball ray and the
 * putting line, rotating purely around the camera's local +Y axis (holding Q)
 * keeps the entire putting line (ball, club guide, and hole) running straight
 * across the exact middle of the screen (ndcY = 0) at every peek angle!
 */
export function computeWalkPuttStance(
  ballPos: Vec3Tuple,
  aimYawRad: number,
  handedness: Handedness,
  cupDistMeters = 10
): WalkPuttStancePose {
  const sinY = Math.sin(aimYawRad);
  const cosY = Math.cos(aimYawRad);
  const rightX = cosY;
  const rightZ = -sinY;
  const side = handedness === 'right' ? -0.52 : 0.52;
  const standX = ballPos[0] + rightX * side;
  const standZ = ballPos[2] + rightZ * side;
  const eyeOffsetY = 1.52;
  const dy = eyeOffsetY - 0.02;
  const absSide = Math.abs(side);
  const eyeToBallDist = Math.hypot(absSide, dy);

  // Square to the clubface & putting line so swinging mouse left/right is 1:1 horizontal
  const stanceYaw =
    aimYawRad + (handedness === 'right' ? -Math.PI / 2 : Math.PI / 2);
  const stancePitch = -Math.atan2(dy, absSide);

  // Exact local Y turn angle to center the hole at `cupDistMeters` — never look past the hole!
  const cupAngle = Math.atan2(Math.max(0.2, cupDistMeters), eyeToBallDist);
  const maxMag = Math.min((82 * Math.PI) / 180, cupAngle);
  const defaultMag = Math.min((60 * Math.PI) / 180, maxMag);
  const handSign = handedness === 'right' ? 1 : -1;

  return {
    standX,
    standZ,
    eyeOffsetY,
    stanceYaw,
    stancePitch,
    eyeToBallDist,
    lookUpNeckTurnRad: handSign * defaultMag,
    maxNeckTurnRad: maxMag,
  };
}

/**
 * Computes the Walk-Putting camera orientation quaternion by applying free head-look
 * (`relYaw`, `relPitch`) and the pure bent-over local neck turn (`neckTurnRad`,
 * plus optional local `neckPitchRad` tilt while holding Q).
 */
export function computeWalkPuttCameraQuat(
  stance: WalkPuttStancePose,
  relYaw: number,
  relPitch: number,
  neckTurnRad: number,
  outQuat: THREE.Quaternion,
  scratchEuler: THREE.Euler,
  scratchNeckQuat: THREE.Quaternion,
  neckPitchRad = 0,
  scratchPitchQuat?: THREE.Quaternion
): THREE.Quaternion {
  const pitch = Math.max(-1.48, Math.min(1.35, stance.stancePitch + relPitch));
  const yaw = stance.stanceYaw + relYaw;
  scratchEuler.set(pitch, yaw, 0, 'YXZ');
  outQuat.setFromEuler(scratchEuler);
  if (Math.abs(neckTurnRad) > 1e-5) {
    scratchNeckQuat.setFromAxisAngle(LOCAL_Y_AXIS, neckTurnRad);
    outQuat.multiply(scratchNeckQuat);
  }
  if (Math.abs(neckPitchRad) > 1e-5) {
    const qP = scratchPitchQuat ?? new THREE.Quaternion();
    qP.setFromAxisAngle(LOCAL_X_AXIS, neckPitchRad);
    outQuat.multiply(qP);
  }
  return outQuat;
}

export interface XrRoomscaleHeightResult {
  targetFootY: number;
  enterHover: boolean;
}

/**
 * Evaluates physical roomscale walking height when the VR player moves without
 * using the joystick: small height changes follow the terrain smoothly, while
 * stepping over a steep drop or void transitions into flying/hover mode so the
 * player never unexpectedly falls.
 */
export function evaluateXrRoomscaleHeight(
  currentFootY: number,
  sampledGroundY: number | null,
  maxDrop = XR_ROOMSCALE_MAX_DROP,
  out: XrRoomscaleHeightResult = { targetFootY: 0, enterHover: false }
): XrRoomscaleHeightResult {
  if (sampledGroundY !== null && currentFootY - sampledGroundY <= maxDrop) {
    out.targetFootY = sampledGroundY;
    out.enterHover = false;
  } else {
    out.targetFootY = currentFootY;
    out.enterHover = true;
  }
  return out;
}

/**
 * Computes the VR putting stance position & facing yaw beside the player's ball:
 * stands close (`0.30 m` laterally) and slightly behind the ball (`0.12 m` further
 * from the hole) facing square toward the ball so the hole is directly to the
 * player's left (right-handed) or right (left-handed).
 */
export function computeXrBallSnapStand(
  ballPos: Vec3Tuple,
  aimYawRad: number,
  handedness: Handedness
): XrStandPose {
  const sinY = Math.sin(aimYawRad);
  const cosY = Math.cos(aimYawRad);
  const fwdX = -sinY;
  const fwdZ = -cosY;
  const rightX = cosY;
  const rightZ = -sinY;
  const side = handedness === 'right' ? -0.3 : 0.3;
  const backOffset = 0.12;
  return {
    standX: ballPos[0] + rightX * side - fwdX * backOffset,
    standZ: ballPos[2] + rightZ * side - fwdZ * backOffset,
    desiredWorldYaw:
      aimYawRad + (handedness === 'right' ? -Math.PI / 2 : Math.PI / 2),
  };
}

/**
 * Computes a VR spectator vantage point behind & off to the side of the active
 * putting player, facing mostly toward the hole (~65%) and partly toward the
 * active player (~35%) so you can watch both their stroke and the putt line.
 */
export function computeXrSpectateStand(
  targetBallPos: Vec3Tuple,
  cupPos: Vec3Tuple,
  targetPlayerPos?: Vec3Tuple | null,
  targetPlayerHandedness: Handedness = 'right'
): XrStandPose {
  const dx = cupPos[0] - targetBallPos[0];
  const dz = cupPos[2] - targetBallPos[2];
  const dist = Math.hypot(dx, dz);
  const dirX = dist > 1e-3 ? dx / dist : 0;
  const dirZ = dist > 1e-3 ? dz / dist : -1;
  const rightX = -dirZ;
  const rightZ = dirX;

  // Determine which side of the putting line the active player stands on so we
  // position the spectator behind & slightly to the open side (unobstructed view).
  let playerSide = targetPlayerHandedness === 'left' ? 1 : -1;
  let anchorX = targetBallPos[0];
  let anchorZ = targetBallPos[2];
  if (targetPlayerPos) {
    const relX = targetPlayerPos[0] - targetBallPos[0];
    const relZ = targetPlayerPos[2] - targetBallPos[2];
    const relDist = Math.hypot(relX, relZ);
    if (relDist < 2.2) {
      const sideProj = relX * rightX + relZ * rightZ;
      if (Math.abs(sideProj) > 0.08) {
        playerSide = sideProj >= 0 ? 1 : -1;
      }
      anchorX = targetBallPos[0] * 0.55 + targetPlayerPos[0] * 0.45;
      anchorZ = targetBallPos[2] * 0.55 + targetPlayerPos[2] * 0.45;
    }
  }

  const spectatorSide = playerSide >= 0 ? -1 : 1;
  const standX = anchorX - dirX * 2.15 + rightX * (1.3 * spectatorSide);
  const standZ = anchorZ - dirZ * 2.15 + rightZ * (1.3 * spectatorSide);

  // Blend facing: 65% toward the hole + 35% toward the active player/ball
  const toPlayerX = anchorX - standX;
  const toPlayerZ = anchorZ - standZ;
  const tpLen = Math.hypot(toPlayerX, toPlayerZ);
  const tpX = tpLen > 1e-3 ? toPlayerX / tpLen : dirX;
  const tpZ = tpLen > 1e-3 ? toPlayerZ / tpLen : dirZ;

  const lookX = dirX * 0.65 + tpX * 0.35;
  const lookZ = dirZ * 0.65 + tpZ * 0.35;
  return {
    standX,
    standZ,
    desiredWorldYaw: Math.atan2(-lookX, -lookZ),
  };
}

/**
 * Evaluates thumbstick turning with strong snap-turn side-push requirement,
 * horizontal dominance check (prevents accidental snap turns while walking
 * forward), release hysteresis, and full `'off'` disabling.
 */
export function evaluateXrTurnInput(
  axX: number,
  axY: number,
  turnMode: TurnMode,
  snapCooldown: number,
  snapLatched: boolean
): {
  snapDir: -1 | 0 | 1;
  smoothRate: number;
  nextLatched: boolean;
} {
  if (turnMode === 'off') {
    return { snapDir: 0, smoothRate: 0, nextLatched: false };
  }
  const absX = Math.abs(axX);
  const absY = Math.abs(axY);

  if (turnMode === 'smooth') {
    if (absX > 0.38 && absX > absY * 0.85) {
      const scaled = (absX - 0.38) / (1 - 0.38);
      return {
        snapDir: 0,
        smoothRate: Math.sign(axX) * Math.min(1, scaled),
        nextLatched: false,
      };
    }
    return { snapDir: 0, smoothRate: 0, nextLatched: false };
  }

  // Snap turn: require a deliberate strong push to the side (>= 0.72) and clear
  // horizontal dominance over forward/back movement so walking straight never snaps!
  let nextLatched = snapLatched;
  if (absX < XR_SNAP_TURN_RELEASE_THRESHOLD) {
    nextLatched = false;
  }
  const engaged =
    absX >= XR_SNAP_TURN_ENGAGE_THRESHOLD && absX > absY * 1.15;
  if (engaged && (!nextLatched || snapCooldown <= 0)) {
    return {
      snapDir: axX > 0 ? -1 : 1,
      smoothRate: 0,
      nextLatched: true,
    };
  }
  return { snapDir: 0, smoothRate: 0, nextLatched };
}

export interface XrFlightChargeStep {
  nextHoldSec: number;
  nextHintFired: boolean;
  enterHover: boolean;
  /** True when aiming within 30° of straight up while pushing forward: suppress ground walking! */
  suppressGroundMove: boolean;
  /** Haptic intensity in [0, 1] to pulse this frame (0 = no pulse). */
  hapticIntensity: number;
  /** Haptic pulse duration in milliseconds (0 = no pulse). */
  hapticDurationMs: number;
}

/**
 * Evaluates grounded VR smooth-walk flight charge & haptic feedback:
 * - Aiming mostly straight up (< 30° from vertical, `aimPitchY >= cos(30°)`) while
 *   pushing forward suppresses awkward ground movement, charges flight takeoff, and
 *   fires a single subtle vibration pulse to hint that continuing to hold will fly.
 * - Aiming moderately upward (`aimPitchY > 0.42`) while pushing strongly forward still
 *   walks normally while charging flight takeoff.
 */
export function evaluateXrFlightCharge(
  aimPitchY: number,
  moveX: number,
  moveZ: number,
  dt: number,
  holdSec: number,
  hintFired: boolean,
  out: XrFlightChargeStep = {
    nextHoldSec: 0,
    nextHintFired: false,
    enterHover: false,
    suppressGroundMove: false,
    hapticIntensity: 0,
    hapticDurationMs: 0,
  }
): XrFlightChargeStep {
  const fwdPush = -moveZ;
  const pushingUpVertical =
    fwdPush > 0.15 &&
    fwdPush >= Math.abs(moveX) &&
    aimPitchY >= XR_FLIGHT_VERTICAL_CONE_COS;
  const pushingUpSloped = fwdPush > 0.52 && aimPitchY > XR_FLIGHT_CHARGE_PITCH_Y;

  out.enterHover = false;
  out.suppressGroundMove = pushingUpVertical;
  out.hapticIntensity = 0;
  out.hapticDurationMs = 0;

  if (pushingUpVertical || pushingUpSloped) {
    const nextHold = holdSec + dt;
    if (nextHold >= XR_FLIGHT_HOLD_DURATION_SEC) {
      out.enterHover = true;
      out.nextHoldSec = 0;
      out.nextHintFired = false;
      return out;
    }
    out.nextHoldSec = nextHold;
    if (pushingUpVertical) {
      if (!hintFired) {
        out.hapticIntensity = 0.22;
        out.hapticDurationMs = 45;
      }
      out.nextHintFired = true;
    } else {
      out.nextHintFired = false;
    }
    return out;
  }

  out.nextHoldSec = Math.max(0, holdSec - dt * 2.5);
  out.nextHintFired = false;
  return out;
}

interface PresetSpec {
  target: Vec3Tuple;
  yaw: number;
  pitch: number;
  distance: number;
}

const PRESETS: Record<ClubhouseCameraPreset, PresetSpec> = {
  clubhouse_board: {
    target: [0, 1.35, -4.15],
    yaw: 0,
    pitch: 0.14,
    distance: 4.9,
  },
  practice_green: {
    target: [0, 0.2, 1.8],
    yaw: 0.18,
    pitch: 0.42,
    distance: 6.4,
  },
  island_overview: {
    target: [0, 0.4, -0.8],
    yaw: 0.55,
    pitch: 0.52,
    distance: 14.5,
  },
};

export interface WorldPose {
  position: Vec3Tuple;
  quaternion: QuatTuple;
  forward: Vec3Tuple;
  up: Vec3Tuple;
}

const EYE_HEIGHT = 1.65;

/**
 * Manages desktop/mobile orbit camera, desktop first-person mouse-lock free walk
 * (WASD + mouse look), and WebXR smooth-walk / teleport rig locomotion without
 * per-frame heap allocations.
 */
export class CameraRigController {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly xrRig: THREE.Group;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly canvas: HTMLCanvasElement;

  private mode: DesktopCameraMode = 'orbit';
  private pointerLocked = false;
  private skipNextLockedMove = false;
  private onPointerLockChange?: (locked: boolean) => void;
  private isSwingArmed?: () => boolean;
  private canDesignerKeyOrbit?: () => boolean;
  private suppressArrowPan?: () => boolean;

  // Orbit mode state
  private target = new THREE.Vector3(0, 0.65, -1.6);
  private desiredTarget = new THREE.Vector3(0, 0.65, -1.6);
  private yaw = 0.22;
  private desiredYaw = 0.22;
  private pitch = 0.34;
  private desiredPitch = 0.34;
  private distance = 9.4;
  private desiredDistance = 9.4;

  // First-person mouse-lock free-walk & hover state
  private fpPos = new THREE.Vector3(0, EYE_HEIGHT, 4.6);
  private fpFootY = 0;
  private targetFpFootY = 0;
  private fpYaw = 0; // 0 looks along -Z toward Clubhouse Board & green
  private fpPitch = -0.08;
  private fpHovering = false;
  private walkPutting = false;
  private walkPuttLookUpHeld = false;
  private walkPuttHandSign = 1; // +1 right-handed, -1 left-handed
  private walkPuttDefaultPeekMag = (60 * Math.PI) / 180;
  private walkPuttMaxPeekMag = (82 * Math.PI) / 180;
  private walkPuttNeckTurnRad = 0;
  private walkPuttTargetNeckTurnRad = 0;
  private walkPuttNeckPitchRad = 0;
  private walkPuttTargetNeckPitchRad = 0;
  private walkPuttRelYaw = 0;
  private walkPuttRelPitch = 0;
  private walkPuttTargetRelYaw = 0;
  private walkPuttTargetRelPitch = 0;
  private walkPuttLastStancePitch = -1.24;
  private readonly scratchWalkNeckQuat = new THREE.Quaternion();
  private readonly scratchWalkPitchQuat = new THREE.Quaternion();
  private readonly fpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private walkable: WalkableCollider | null = null;
  private targetXrFootY = 0;
  private xrHovering = false;
  private xrHoverHoldSec = 0;
  private xrFlightHintFired = false;
  private readonly scratchWalkStep: WalkStepResult = {
    x: 0,
    y: 0,
    z: 0,
    supported: true,
  };
  private readonly scratchSafeStand: SafeStandResult = {
    x: 0,
    y: 0,
    z: 0,
    hover: false,
    offsetScale: 1,
  };
  private readonly scratchStandAnchor: Vec3Tuple = [0, 0, 0];
  private readonly scratchStandOffset: [number, number] = [0, 0];
  private readonly scratchRoomscale: XrRoomscaleHeightResult = {
    targetFootY: 0,
    enterHover: false,
  };
  private readonly scratchFlightCharge: XrFlightChargeStep = {
    nextHoldSec: 0,
    nextHintFired: false,
    enterHover: false,
    suppressGroundMove: false,
    hapticIntensity: 0,
    hapticDurationMs: 0,
  };
  private readonly fpRideAnchor: PlatformRideAnchor = createPlatformRideAnchor();
  private readonly xrRideAnchor: PlatformRideAnchor = createPlatformRideAnchor();
  private xrHoverRidingPlatform = false;
  private readonly lastXrRideFrame: XrPlatformRideFrame = {
    ownerId: null,
    riding: false,
    dx: 0,
    dy: 0,
    dz: 0,
    dYaw: 0,
    pivotX: 0,
    pivotZ: 0,
  };
  private readonly scratchRideDelta: PlatformRideDelta = {
    dx: 0,
    dy: 0,
    dz: 0,
    dYaw: 0,
    riding: false,
  };

  // Putting stance / follow camera state
  private puttZoom = 1.65;
  private puttPitch = 0.62; // ~35.5 deg default putting elevation tilt
  private puttAerialPreview = false;
  private readonly desiredCamPos = new THREE.Vector3();
  private readonly desiredLookAt = new THREE.Vector3();
  private readonly currentLookAt = new THREE.Vector3(0, 0.05, 0);

  // Spectate manual right-drag orbit override state
  private spectateActive = false;
  private spectateManualOrbit = false;
  private spectateDragging = false;
  private spectateYaw = 0;
  private spectateDesiredYaw = 0;
  private spectatePitch = 0.52;
  private spectateDesiredPitch = 0.52;
  private spectateDistance = 3.5;
  private spectateDesiredDistance = 3.5;
  private readonly spectateTarget = new THREE.Vector3();

  private isPointerDragging = false;
  private isOrbitPanning = false;
  private overviewDragAccumPx = 0;
  private overviewInteracted = false;
  private designerOrbitMode = false;
  private designerFlyMode = false;
  private mouseLookSensitivity = 1.0;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private readonly keysPressed = new Set<string>();
  private xrControllers: XrControllerTracker | null = null;

  // WebXR locomotion state
  private snapTurnCooldown = 0;
  private snapTurnLatched = false;
  private xrLocomotionCooldown = 0;
  private teleportArcMesh: THREE.Line;
  private teleportTargetRing: THREE.Mesh;
  private teleportActive = false;
  private teleportDestination = new THREE.Vector3();

  // Reusable scratch objects (zero per-frame allocations)
  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchRight = new THREE.Vector3();
  private readonly scratchUp = new THREE.Vector3(0, 1, 0);
  private readonly scratchWorldPos = new THREE.Vector3();
  private readonly scratchWorldQuat = new THREE.Quaternion();
  private readonly scratchControllerPos = new THREE.Vector3();
  private readonly scratchControllerDir = new THREE.Vector3();
  private readonly scratchRayMat = new THREE.Matrix4();
  private readonly scratchMagicTargetQuat = new THREE.Quaternion();
  private readonly scratchMagicLookDir = new THREE.Vector3();

  constructor(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    xrRig: THREE.Group,
    scene: THREE.Scene,
    canvas: HTMLCanvasElement,
    options: {
      onPointerLockChange?: (locked: boolean) => void;
      isSwingArmed?: () => boolean;
      canDesignerKeyOrbit?: () => boolean;
      suppressArrowPan?: () => boolean;
      xrControllers?: XrControllerTracker;
    } = {}
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.xrRig = xrRig;
    this.canvas = canvas;
    this.onPointerLockChange = options.onPointerLockChange;
    this.isSwingArmed = options.isSwingArmed;
    this.canDesignerKeyOrbit = options.canDesignerKeyOrbit;
    this.suppressArrowPan = options.suppressArrowPan;
    this.xrControllers = options.xrControllers ?? null;

    // Default XR spawn right in front of the Clubhouse Board overlooking the green
    this.xrRig.position.set(0, 0, 1.4);

    // Build reusable teleport arc & landing ring for VR Teleport mode
    const arcPositions = new Float32Array(20 * 3);
    const arcGeo = new THREE.BufferGeometry();
    arcGeo.setAttribute('position', new THREE.BufferAttribute(arcPositions, 3));
    const arcMat = new THREE.LineBasicMaterial({ color: 0x38bdf8 });
    this.teleportArcMesh = new THREE.Line(arcGeo, arcMat);
    this.teleportArcMesh.visible = false;
    scene.add(this.teleportArcMesh);

    const ringGeo = new THREE.RingGeometry(0.24, 0.36, 20);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      side: THREE.DoubleSide,
    });
    this.teleportTargetRing = new THREE.Mesh(ringGeo, ringMat);
    this.teleportTargetRing.visible = false;
    scene.add(this.teleportTargetRing);

    this.bindInputListeners();
    this.applyPreset('practice_green', true);
  }

  setDesignerOrbitMode(enabled: boolean): void {
    this.designerOrbitMode = enabled;
    this.designerFlyMode = false;
    if (enabled) {
      if (document.pointerLockElement === this.canvas) {
        document.exitPointerLock?.();
      }
      this.mode = 'orbit';
      this.isPointerDragging = false;
    }
  }

  isDesignerFlyMode(): boolean {
    return this.designerFlyMode;
  }

  /**
   * Enters walk-like 3D free-fly camera mode in the Course Designer (WASD flies
   * along the exact 3D look vector, Space/C moves vertically, Shift boosts speed).
   * Preserves the exact current camera position & orientation with zero jump.
   */
  enterDesignerFlyMode(requestLock = true): void {
    if (!this.designerFlyMode) {
      this.camera.updateMatrixWorld(true);
      this.camera.getWorldPosition(this.fpPos);
      this.camera.getWorldQuaternion(this.scratchWorldQuat);
      this.scratchForward
        .set(0, 0, -1)
        .applyQuaternion(this.scratchWorldQuat)
        .normalize();
      const horiz = Math.hypot(this.scratchForward.x, this.scratchForward.z) || 1;
      this.fpYaw = Math.atan2(-this.scratchForward.x, -this.scratchForward.z);
      this.fpPitch = Math.max(
        -1.45,
        Math.min(1.45, Math.atan2(this.scratchForward.y, horiz))
      );
      this.designerFlyMode = true;
      this.fpHovering = true;
      this.walkPutting = false;
      this.isPointerDragging = false;
      this.mode = 'free_walk';
      this.syncDesktopCamera();
    }

    if (
      requestLock &&
      typeof this.canvas.requestPointerLock === 'function' &&
      document.pointerLockElement !== this.canvas
    ) {
      try {
        const result = this.canvas.requestPointerLock() as unknown;
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {
            // Pointer lock may be rejected without a direct user gesture
          });
        }
      } catch {
        // Ignore if pointer lock is unsupported in this browser
      }
    }
  }

  /**
   * Exits Designer Fly Mode cleanly back to orbit editing, preserving the exact
   * current camera position and view direction by placing the orbit pivot ahead
   * along the look ray.
   */
  exitDesignerFlyMode(): void {
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    if (this.designerFlyMode) {
      const sinY = Math.sin(this.fpYaw);
      const cosY = Math.cos(this.fpYaw);
      const cosP = Math.cos(this.fpPitch);
      const sinP = Math.sin(this.fpPitch);
      const fwdX = -sinY * cosP;
      const fwdY = sinP;
      const fwdZ = -cosY * cosP;

      // Pick a natural pivot distance along the current view ray (ground intersection if looking down, else 8 m)
      let dist = 8.5;
      if (fwdY < -0.08 && this.fpPos.y > 0.4) {
        const tGround = (0 - this.fpPos.y) / fwdY;
        if (tGround >= 2.5 && tGround <= 24) {
          dist = tGround;
        }
      }
      this.desiredTarget.set(
        this.fpPos.x + fwdX * dist,
        this.fpPos.y + fwdY * dist,
        this.fpPos.z + fwdZ * dist
      );
      this.target.copy(this.desiredTarget);
      this.desiredDistance = Math.max(2.5, Math.min(28, dist));
      this.distance = this.desiredDistance;
      // Orbit offset = camPos - target = (-fwdX, -fwdY, -fwdZ) * dist
      this.desiredYaw = Math.atan2(-fwdX, -fwdZ);
      this.yaw = this.desiredYaw;
      this.desiredPitch = Math.max(
        -0.55,
        Math.min(1.48, Math.asin(Math.max(-0.999, Math.min(0.999, -fwdY))))
      );
      this.pitch = this.desiredPitch;
    }
    this.designerFlyMode = false;
    this.fpHovering = false;
    this.isPointerDragging = false;
    this.mode = 'orbit';
    this.designerOrbitMode = true;
    this.syncDesktopCamera();
  }

  focusOrbitOn(target: Vec3Tuple, distance = 12.5, pitch = 0.62, yaw = 0.42): void {
    this.mode = 'orbit';
    this.desiredTarget.set(target[0], target[1], target[2]);
    this.desiredDistance = Math.max(3.5, Math.min(28, distance));
    this.desiredPitch = pitch;
    this.desiredYaw = yaw;
  }

  /**
   * Captures the active 3D camera's world position and (yawDeg, pitchDeg) viewing angle
   * so the Designer can save it as a hole's `featuredView`.
   */
  captureCurrentViewpoint(): HoleViewpoint {
    this.camera.updateMatrixWorld(true);
    this.camera.getWorldPosition(this.scratchWorldPos);
    this.camera.getWorldQuaternion(this.scratchWorldQuat);
    this.scratchForward.set(0, 0, -1).applyQuaternion(this.scratchWorldQuat).normalize();
    const yawDeg =
      (Math.atan2(-this.scratchForward.x, -this.scratchForward.z) * 180) / Math.PI;
    const pitchDeg =
      (Math.asin(Math.max(-0.999, Math.min(0.999, this.scratchForward.y))) * 180) /
      Math.PI;
    return {
      position: [
        Number(this.scratchWorldPos.x.toFixed(2)),
        Number(this.scratchWorldPos.y.toFixed(2)),
        Number(this.scratchWorldPos.z.toFixed(2)),
      ],
      yawDeg: Number(yawDeg.toFixed(1)),
      pitchDeg: Number(pitchDeg.toFixed(1)),
    };
  }

  /**
   * Positions the orbit camera at an exact `HoleViewpoint` (position + yawDeg/pitchDeg),
   * deriving a natural orbit pivot along the view ray so orbiting continues seamlessly.
   */
  focusOrbitOnViewpoint(view: HoleViewpoint, snap = false): void {
    this.mode = 'orbit';
    const fwd = viewpointForwardDir(view.yawDeg, view.pitchDeg);
    const pitchRad = (view.pitchDeg * Math.PI) / 180;
    const yawRad = (view.yawDeg * Math.PI) / 180;
    // Choose a natural orbit distance along the view ray (e.g. ground plane intersection if looking down)
    let dist = 12.0;
    if (fwd[1] < -0.08 && view.position[1] > 0.35) {
      dist = (0.25 - view.position[1]) / fwd[1];
    }
    dist = Math.max(3.5, Math.min(28, dist));
    this.desiredTarget.set(
      view.position[0] + fwd[0] * dist,
      view.position[1] + fwd[1] * dist,
      view.position[2] + fwd[2] * dist
    );
    this.desiredDistance = dist;
    this.desiredYaw = yawRad;
    this.desiredPitch = Math.max(-0.6, Math.min(1.48, -pitchRad));
    if (snap) {
      this.target.copy(this.desiredTarget);
      this.distance = this.desiredDistance;
      this.yaw = this.desiredYaw;
      this.pitch = this.desiredPitch;
      this.syncDesktopCamera();
    }
  }

  setMouseLookSensitivity(sensitivity: number): void {
    if (Number.isFinite(sensitivity)) {
      this.mouseLookSensitivity = Math.max(0.2, Math.min(2.5, sensitivity));
    }
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  getMode(): DesktopCameraMode {
    return this.mode;
  }

  consumeOverviewInteraction(): boolean {
    if (!this.overviewInteracted) return false;
    this.overviewInteracted = false;
    return true;
  }

  /**
   * Attaches the compiled course walkable surface + obstacle collider so
   * Desktop Free Walk, VR Smooth Walk, and VR Teleport follow ground/ramp/obstacle
   * elevation and collide smoothly with tall props.
   */
  setWalkableCollider(collider: WalkableCollider | null): void {
    this.walkable = collider;
    this.fpRideAnchor.ownerId = null;
    this.xrRideAnchor.ownerId = null;
    this.xrHoverRidingPlatform = false;
    this.lastXrRideFrame.ownerId = null;
    this.lastXrRideFrame.riding = false;
    if (collider) {
      const fpGround = collider.sampleGroundHeight(
        this.fpPos.x,
        this.fpPos.z,
        this.fpFootY
      );
      if (fpGround !== null) {
        this.fpFootY = fpGround;
        this.targetFpFootY = fpGround;
        this.fpPos.y = fpGround + EYE_HEIGHT;
      }
      const xrGround = collider.sampleGroundHeight(
        this.xrRig.position.x,
        this.xrRig.position.z,
        this.xrRig.position.y
      );
      if (xrGround !== null) {
        this.xrRig.position.y = xrGround;
        this.targetXrFootY = xrGround;
      }
    }
  }

  /**
   * Switches to first-person WASD + mouse-look mode and requests Pointer Lock.
   * When `spawnAt` (typically the player's ball position) is provided, places the
   * player directly on top of that position so they never fall off an elevated
   * mesa/cliff platform when entering walk mode.
   */
  enterFreeWalk(
    requestLock = true,
    spawnAt?: Vec3Tuple,
    lookAt?: Vec3Tuple
  ): void {
    if (this.mode !== 'free_walk') {
      this.fpHovering = false;
      if (spawnAt) {
        const groundY =
          this.walkable?.sampleGroundHeight(
            spawnAt[0],
            spawnAt[2],
            spawnAt[1],
            0.45
          ) ?? spawnAt[1];
        this.fpFootY = groundY;
        this.targetFpFootY = groundY;
        this.fpPos.set(spawnAt[0], groundY + EYE_HEIGHT, spawnAt[2]);
      } else {
        // Position player on the island near the current camera/target focus
        this.fpPos.set(
          this.camera.position.x,
          EYE_HEIGHT,
          this.camera.position.z
        );
        this.clampToIslandWalkable(this.fpPos);
        if (this.walkable) {
          const groundY = this.walkable.sampleGroundHeight(
            this.fpPos.x,
            this.fpPos.z,
            0.5,
            1.2
          );
          if (groundY !== null) {
            this.fpFootY = groundY;
            this.targetFpFootY = groundY;
            this.fpPos.y = groundY + EYE_HEIGHT;
          }
        }
      }

      // Face toward the target/cup so the transition is seamless
      const focusX = lookAt ? lookAt[0] : this.target.x;
      const focusY = lookAt ? lookAt[1] + 0.35 : this.target.y;
      const focusZ = lookAt ? lookAt[2] : this.target.z;
      const dx = focusX - this.fpPos.x;
      const dy = focusY - this.fpPos.y;
      const dz = focusZ - this.fpPos.z;
      const horiz = Math.hypot(dx, dz) || 1;
      this.fpYaw = Math.atan2(-dx, -dz);
      this.fpPitch = Math.max(-1.25, Math.min(1.25, Math.atan2(dy, horiz)));
      this.mode = 'free_walk';
      this.syncDesktopCamera();
    }

    if (
      requestLock &&
      typeof this.canvas.requestPointerLock === 'function' &&
      document.pointerLockElement !== this.canvas
    ) {
      try {
        const result = this.canvas.requestPointerLock() as unknown;
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {
            // Pointer lock may be rejected without a direct user gesture
          });
        }
      } catch {
        // Ignore if pointer lock is unsupported in this browser
      }
    }
  }

  exitFreeWalk(): void {
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    this.fpHovering = false;
    this.walkPutting = false;
    if (this.mode === 'free_walk') {
      this.mode = 'orbit';
    }
  }

  getFreeWalkPosition(out: Vec3Tuple): Vec3Tuple {
    out[0] = this.fpPos.x;
    out[1] = this.fpPos.y;
    out[2] = this.fpPos.z;
    return out;
  }

  isWalkPutting(): boolean {
    return this.walkPutting;
  }

  enterWalkPutting(
    ballPos: Vec3Tuple,
    aimYawRad: number,
    handedness: Handedness,
    requestLock = true,
    cupDistMeters = 10
  ): void {
    const stance = computeWalkPuttStance(
      ballPos,
      aimYawRad,
      handedness,
      cupDistMeters
    );
    this.mode = 'free_walk';
    this.fpHovering = false;
    this.walkPutting = true;
    this.walkPuttLookUpHeld = false;
    this.walkPuttHandSign = handedness === 'right' ? 1 : -1;
    this.walkPuttDefaultPeekMag = Math.abs(stance.lookUpNeckTurnRad);
    this.walkPuttMaxPeekMag = stance.maxNeckTurnRad;
    this.walkPuttNeckTurnRad = 0;
    this.walkPuttTargetNeckTurnRad = 0;
    this.walkPuttNeckPitchRad = 0;
    this.walkPuttTargetNeckPitchRad = 0;
    this.walkPuttLastStancePitch = stance.stancePitch;
    // Start damping smoothly from current head orientation down onto the ball
    this.walkPuttRelYaw = wrapAngleRad(this.fpYaw - stance.stanceYaw);
    this.walkPuttRelPitch = this.fpPitch - stance.stancePitch;
    this.walkPuttTargetRelYaw = 0;
    this.walkPuttTargetRelPitch = 0;

    if (
      requestLock &&
      typeof this.canvas.requestPointerLock === 'function' &&
      document.pointerLockElement !== this.canvas
    ) {
      try {
        const result = this.canvas.requestPointerLock() as unknown;
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {
            // Pointer lock may be rejected without a direct user gesture
          });
        }
      } catch {
        // Ignore if pointer lock is unsupported in this browser
      }
    }
  }

  exitWalkPutting(): void {
    if (this.walkPutting) {
      // Preserve current facing yaw/pitch while leveling any sideways neck roll cleanly
      this.fpEuler.setFromQuaternion(this.camera.quaternion, 'YXZ');
      this.fpYaw = this.fpEuler.y;
      this.fpPitch = Math.max(-1.38, Math.min(1.38, this.fpEuler.x));
    }
    this.walkPutting = false;
    this.walkPuttLookUpHeld = false;
    this.walkPuttNeckTurnRad = 0;
    this.walkPuttTargetNeckTurnRad = 0;
    this.walkPuttNeckPitchRad = 0;
    this.walkPuttTargetNeckPitchRad = 0;
  }

  /**
   * Hold Q in Desktop Walk-Putting stance to do a pure local left/right head turn
   * along your putting line (never further than the hole); moving the mouse left/right
   * while holding Q peeks further or less, and releasing Q smoothly returns you
   * 100% square and aligned with your club over the ball.
   */
  setWalkPuttLookUpHeld(held: boolean): void {
    if (!this.walkPutting) {
      this.walkPuttLookUpHeld = false;
      return;
    }
    if (held === this.walkPuttLookUpHeld) return;
    this.walkPuttLookUpHeld = held;
    this.walkPuttTargetRelYaw = 0;
    this.walkPuttTargetRelPitch = 0;
    if (held) {
      this.walkPuttTargetNeckTurnRad =
        this.walkPuttHandSign * this.walkPuttDefaultPeekMag;
      this.walkPuttTargetNeckPitchRad = 0;
    } else {
      this.walkPuttTargetNeckTurnRad = 0;
      this.walkPuttTargetNeckPitchRad = 0;
    }
  }

  updateWalkPuttingCamera(
    dt: number,
    ballPos: Vec3Tuple,
    aimYawRad: number,
    handedness: Handedness,
    cupDistMeters = 10
  ): void {
    if (this.renderer.xr.isPresenting || !this.walkPutting) return;

    const stance = computeWalkPuttStance(
      ballPos,
      aimYawRad,
      handedness,
      cupDistMeters
    );
    const nextHandSign = handedness === 'right' ? 1 : -1;
    if (nextHandSign !== this.walkPuttHandSign) {
      this.walkPuttHandSign = nextHandSign;
      if (this.walkPuttLookUpHeld) {
        this.walkPuttTargetNeckTurnRad = stance.lookUpNeckTurnRad;
      }
    }
    this.walkPuttDefaultPeekMag = Math.abs(stance.lookUpNeckTurnRad);
    this.walkPuttMaxPeekMag = stance.maxNeckTurnRad;

    const anchorY = Math.max(-0.05, ballPos[1] - 0.02);
    let standX = stance.standX;
    let standZ = stance.standZ;
    let standFootY = anchorY;
    if (this.walkable) {
      this.scratchStandAnchor[0] = ballPos[0];
      this.scratchStandAnchor[1] = anchorY;
      this.scratchStandAnchor[2] = ballPos[2];
      this.scratchStandOffset[0] = stance.standX - ballPos[0];
      this.scratchStandOffset[1] = stance.standZ - ballPos[2];
      const safe = this.walkable.resolveSafeStandPosition(
        this.scratchStandAnchor,
        this.scratchStandOffset,
        {
          maxStepUp: 0.65,
          maxDropDown: 0.65,
          minOffsetScale: 0.45,
          steps: 5,
        },
        this.scratchSafeStand
      );
      standX = safe.x;
      standFootY = safe.y;
      standZ = safe.z;
    }

    // Match stance pitch to the actual resolved eye->ball vector so the putting line
    // stays dead across the screen centerline even on sloped greens or elevated lies!
    const actualHoriz = Math.max(
      0.12,
      Math.hypot(standX - ballPos[0], standZ - ballPos[2])
    );
    const actualDy = Math.max(
      0.25,
      standFootY + stance.eyeOffsetY - ballPos[1]
    );
    stance.stancePitch = -Math.atan2(actualDy, actualHoriz);
    this.walkPuttLastStancePitch = stance.stancePitch;

    const posDamp = 1 - Math.exp(-10 * dt);
    this.fpPos.x += (standX - this.fpPos.x) * posDamp;
    this.fpPos.y += (standFootY + stance.eyeOffsetY - this.fpPos.y) * posDamp;
    this.fpPos.z += (standZ - this.fpPos.z) * posDamp;
    this.fpFootY = this.fpPos.y - EYE_HEIGHT;
    this.targetFpFootY = standFootY;

    const rotDamp = 1 - Math.exp(-12 * dt);
    const yawDiff = wrapAngleRad(
      this.walkPuttTargetRelYaw - this.walkPuttRelYaw
    );
    this.walkPuttRelYaw = wrapAngleRad(this.walkPuttRelYaw + yawDiff * rotDamp);
    this.walkPuttRelPitch +=
      (this.walkPuttTargetRelPitch - this.walkPuttRelPitch) * rotDamp;

    if (this.walkPuttLookUpHeld) {
      const clampedMag = Math.max(
        0,
        Math.min(this.walkPuttMaxPeekMag, Math.abs(this.walkPuttTargetNeckTurnRad))
      );
      this.walkPuttTargetNeckTurnRad = this.walkPuttHandSign * clampedMag;
    }
    this.walkPuttNeckTurnRad +=
      (this.walkPuttTargetNeckTurnRad - this.walkPuttNeckTurnRad) * rotDamp;
    this.walkPuttNeckPitchRad +=
      (this.walkPuttTargetNeckPitchRad - this.walkPuttNeckPitchRad) * rotDamp;

    this.xrRig.position.set(0, 0, 0);
    this.xrRig.rotation.set(0, 0, 0);
    this.camera.position.copy(this.fpPos);
    computeWalkPuttCameraQuat(
      stance,
      this.walkPuttRelYaw,
      this.walkPuttRelPitch,
      this.walkPuttNeckTurnRad,
      this.camera.quaternion,
      this.fpEuler,
      this.scratchWalkNeckQuat,
      this.walkPuttNeckPitchRad,
      this.scratchWalkPitchQuat
    );
    this.fpEuler.setFromQuaternion(this.camera.quaternion, 'YXZ');
    this.fpYaw = this.fpEuler.y;
    this.fpPitch = this.fpEuler.x;
  }

  /**
   * Desktop Walk equivalent of VR reset-to-ball button (R key):
   * teleports the player cleanly beside their ball facing it and the cup,
   * using the same safe-stand resolver as VR so you never fall off cliffs or clip into walls.
   */
  snapFreeWalkToBall(
    ballPos: Vec3Tuple,
    aimYawRad: number,
    handedness: Handedness
  ): void {
    const stance = computeWalkPuttStance(ballPos, aimYawRad, handedness);
    const anchorY = Math.max(-0.05, ballPos[1] - 0.02);
    let standX = stance.standX;
    let standFootY = anchorY;
    let standZ = stance.standZ;
    let hover = false;
    if (this.walkable) {
      this.scratchStandAnchor[0] = ballPos[0];
      this.scratchStandAnchor[1] = anchorY;
      this.scratchStandAnchor[2] = ballPos[2];
      this.scratchStandOffset[0] = stance.standX - ballPos[0];
      this.scratchStandOffset[1] = stance.standZ - ballPos[2];
      const safe = this.walkable.resolveSafeStandPosition(
        this.scratchStandAnchor,
        this.scratchStandOffset,
        {
          maxStepUp: 0.65,
          maxDropDown: 0.65,
          minOffsetScale: 0.35,
          steps: 5,
        },
        this.scratchSafeStand
      );
      standX = safe.x;
      standFootY = safe.y;
      standZ = safe.z;
      hover = safe.hover;
    }
    this.fpFootY = standFootY;
    this.targetFpFootY = standFootY;
    this.fpHovering = this.walkPutting ? false : hover;
    const eyeH = this.walkPutting ? stance.eyeOffsetY : EYE_HEIGHT;
    this.fpPos.set(standX, standFootY + eyeH, standZ);
    this.fpYaw = stance.stanceYaw;
    this.fpPitch = this.walkPutting ? stance.stancePitch : -0.36;
    updatePlayerPlatformAnchor(
      standX,
      standFootY,
      standZ,
      this.fpHovering,
      this.walkable,
      this.fpRideAnchor
    );
    if (this.walkPutting) {
      this.walkPuttRelYaw = 0;
      this.walkPuttRelPitch = 0;
      this.walkPuttTargetRelYaw = 0;
      this.walkPuttTargetRelPitch = 0;
    }
    this.syncDesktopCamera();
  }

  /**
   * Desktop Walk equivalent of VR reset-to-spectate (R key on another player's turn):
   * teleports behind & off to the side of the active player facing mostly toward the hole.
   */
  snapFreeWalkToSpectate(
    targetBallPos: Vec3Tuple,
    cupPos: Vec3Tuple,
    targetPlayerPos?: Vec3Tuple | null,
    targetPlayerHandedness: Handedness = 'right'
  ): void {
    const { standX, standZ, desiredWorldYaw } = computeXrSpectateStand(
      targetBallPos,
      cupPos,
      targetPlayerPos,
      targetPlayerHandedness
    );
    const anchorY = Math.max(-0.05, targetBallPos[1] - 0.02);
    let safeX = standX;
    let safeY = anchorY;
    let safeZ = standZ;
    let hover = false;
    if (this.walkable) {
      this.scratchStandAnchor[0] = targetBallPos[0];
      this.scratchStandAnchor[1] = anchorY;
      this.scratchStandAnchor[2] = targetBallPos[2];
      this.scratchStandOffset[0] = standX - targetBallPos[0];
      this.scratchStandOffset[1] = standZ - targetBallPos[2];
      const safe = this.walkable.resolveSafeStandPosition(
        this.scratchStandAnchor,
        this.scratchStandOffset,
        {
          maxStepUp: 0.85,
          maxDropDown: 0.75,
          minOffsetScale: 0.25,
          steps: 6,
        },
        this.scratchSafeStand
      );
      safeX = safe.x;
      safeY = safe.y;
      safeZ = safe.z;
      hover = safe.hover;
    }
    this.walkPutting = false;
    this.fpFootY = safeY;
    this.targetFpFootY = safeY;
    this.fpHovering = hover;
    this.fpPos.set(safeX, safeY + EYE_HEIGHT, safeZ);
    this.fpYaw = desiredWorldYaw;
    this.fpPitch = -0.18;
    updatePlayerPlatformAnchor(
      safeX,
      safeY,
      safeZ,
      this.fpHovering,
      this.walkable,
      this.fpRideAnchor
    );
    this.syncDesktopCamera();
  }

  isHovering(): boolean {
    return this.renderer.xr.isPresenting ? this.xrHovering : this.fpHovering;
  }

  /**
   * Returns the moving-platform ride state applied to `xrRig` during the most
   * recent `update()` frame so `XrPutterInput` can keep swept putter-ball
   * collisions & swing velocity accurate in the platform's co-moving frame.
   */
  getLastXrPlatformRide(): Readonly<XrPlatformRideFrame> {
    return this.lastXrRideFrame;
  }

  /**
   * True while the VR player is actively moving/turning with a joystick,
   * teleporting, or immediately after snapping next to the ball —
   * used to suppress accidental putter-ball collisions during locomotion
   * while still allowing putting while hovering stationary beside a ledge ball!
   */
  isXrLocomotionSuppressingPutt(): boolean {
    return this.xrLocomotionCooldown > 0 || this.teleportActive;
  }

  isAerialPreview(): boolean {
    return this.puttAerialPreview;
  }

  adjustPuttPitch(deltaRad: number): void {
    if (Math.abs(deltaRad) < 1e-6) return;
    this.puttPitch = Math.max(0.16, Math.min(1.32, this.puttPitch + deltaRad));
  }

  resetPuttPitch(): void {
    this.puttPitch = 0.62;
  }

  enterPuttingMode(magicWindow = false): void {
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    this.walkPutting = false;
    this.mode = magicWindow ? 'magic_window' : 'putting';
    this.puttAerialPreview = false;
    this.isPointerDragging = false;
  }

  toggleAerialPreview(): void {
    if (this.mode === 'putting') {
      this.puttAerialPreview = !this.puttAerialPreview;
    }
  }

  /**
   * Computes the headset's current local horizontal yaw inside `xrRig` so
   * teleports and ball snaps always orient the player's actual gaze toward
   * the target even when they have physically turned in roomscale play.
   */
  private getXrHeadLocalYaw(): number {
    if (!this.renderer.xr.isPresenting) return 0;
    this.scratchForward.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    if (
      this.scratchForward.x * this.scratchForward.x +
        this.scratchForward.z * this.scratchForward.z >
      1e-4
    ) {
      return Math.atan2(-this.scratchForward.x, -this.scratchForward.z);
    }
    // Fallback when looking nearly straight down or straight up
    const sign = this.scratchForward.y < 0 ? 1 : -1;
    this.scratchForward.set(0, sign, 0).applyQuaternion(this.camera.quaternion);
    if (
      this.scratchForward.x * this.scratchForward.x +
        this.scratchForward.z * this.scratchForward.z >
      1e-6
    ) {
      return Math.atan2(-this.scratchForward.x, -this.scratchForward.z);
    }
    return 0;
  }

  private applyXrStandPose(
    standX: number,
    standY: number,
    standZ: number,
    desiredWorldYaw: number,
    hover: boolean,
    ballRidingOwnerId?: string | null
  ): void {
    const rigYaw = desiredWorldYaw - this.getXrHeadLocalYaw();
    this.xrRig.rotation.y = rigYaw;
    this.xrHovering = hover;
    this.xrHoverRidingPlatform = false;
    this.xrHoverHoldSec = 0;
    this.xrFlightHintFired = false;
    // Brief safety lockout so snapping next to the ball never triggers a phantom putt!
    this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.45);

    // Compensate for roomscale headset XZ offset inside xrRig
    const localX = this.renderer.xr.isPresenting ? this.camera.position.x : 0;
    const localZ = this.renderer.xr.isPresenting ? this.camera.position.z : 0;
    const cosR = Math.cos(rigYaw);
    const sinR = Math.sin(rigYaw);
    const worldOffX = localX * cosR + localZ * sinR;
    const worldOffZ = -localX * sinR + localZ * cosR;

    this.xrRig.position.set(standX - worldOffX, standY, standZ - worldOffZ);
    this.targetXrFootY = standY;
    this.xrRig.updateMatrixWorld(true);
    updatePlayerPlatformAnchor(
      standX,
      standY,
      standZ,
      hover,
      this.walkable,
      this.xrRideAnchor
    );
    // If snapping to a ball resting on a moving platform had to enter hover mode
    // (e.g. a narrow ski-lift chair or edge of a moving ferry), stay anchored to
    // the ball's moving platform so the player rides alongside their ball hands-free!
    if (!this.xrRideAnchor.ownerId && ballRidingOwnerId) {
      const attached = attachPlayerToMovingPlatform(
        standX,
        standY,
        standZ,
        ballRidingOwnerId,
        this.walkable,
        this.xrRideAnchor
      );
      if (attached && hover) {
        this.xrHoverRidingPlatform = true;
      }
    }
    this.lastXrRideFrame.ownerId = this.xrRideAnchor.ownerId;
    this.lastXrRideFrame.riding = false;
  }

  /**
   * Snaps the WebXR rig so the player's actual headset XZ lands cleanly beside
   * the golf ball (close to the ball, slightly further from the hole) in a
   * natural putting stance facing directly toward the ball (hole to the left
   * for right-hand putting, hole to the right for left-hand), compensating for
   * both roomscale XZ offset and physical headset yaw!
   *
   * Uses the shared safe-stand resolver so players never fall off ledges or
   * spawn inside solid geometry (pulling closer or entering flying mode if needed).
   */
  snapXrRigToBall(
    ballPos: Vec3Tuple,
    aimYawRad: number,
    handedness: Handedness,
    ballRidingOwnerId?: string | null
  ): void {
    const { standX, standZ, desiredWorldYaw } = computeXrBallSnapStand(
      ballPos,
      aimYawRad,
      handedness
    );
    const anchorY = Math.max(-0.05, ballPos[1] - 0.02);
    if (this.walkable) {
      this.scratchStandAnchor[0] = ballPos[0];
      this.scratchStandAnchor[1] = anchorY;
      this.scratchStandAnchor[2] = ballPos[2];
      this.scratchStandOffset[0] = standX - ballPos[0];
      this.scratchStandOffset[1] = standZ - ballPos[2];
      const safe = this.walkable.resolveSafeStandPosition(
        this.scratchStandAnchor,
        this.scratchStandOffset,
        {
          maxStepUp: 0.65,
          maxDropDown: 0.65,
          minOffsetScale: 0.35,
          steps: 5,
        },
        this.scratchSafeStand
      );
      this.applyXrStandPose(
        safe.x,
        safe.y,
        safe.z,
        desiredWorldYaw,
        safe.hover,
        ballRidingOwnerId
      );
      return;
    }
    this.applyXrStandPose(
      standX,
      anchorY,
      standZ,
      desiredWorldYaw,
      false,
      ballRidingOwnerId
    );
  }

  /**
   * Teleports the WebXR rig to a spectator vantage point behind & off to the
   * side of the active player, facing mostly toward the hole and partly toward
   * them so you have a clear view of their shot.
   */
  snapXrRigToSpectate(
    targetBallPos: Vec3Tuple,
    cupPos: Vec3Tuple,
    targetPlayerPos?: Vec3Tuple | null,
    targetPlayerHandedness: Handedness = 'right'
  ): void {
    const { standX, standZ, desiredWorldYaw } = computeXrSpectateStand(
      targetBallPos,
      cupPos,
      targetPlayerPos,
      targetPlayerHandedness
    );
    const anchorY = Math.max(-0.05, targetBallPos[1] - 0.02);
    if (this.walkable) {
      this.scratchStandAnchor[0] = targetBallPos[0];
      this.scratchStandAnchor[1] = anchorY;
      this.scratchStandAnchor[2] = targetBallPos[2];
      this.scratchStandOffset[0] = standX - targetBallPos[0];
      this.scratchStandOffset[1] = standZ - targetBallPos[2];
      const safe = this.walkable.resolveSafeStandPosition(
        this.scratchStandAnchor,
        this.scratchStandOffset,
        {
          maxStepUp: 0.85,
          maxDropDown: 0.75,
          minOffsetScale: 0.25,
          steps: 6,
        },
        this.scratchSafeStand
      );
      this.applyXrStandPose(safe.x, safe.y, safe.z, desiredWorldYaw, safe.hover);
      return;
    }
    this.applyXrStandPose(standX, anchorY, standZ, desiredWorldYaw, false);
  }

  setSpectateActive(active: boolean): void {
    this.spectateActive = active;
    if (!active) {
      this.spectateDragging = false;
    }
  }

  resetSpectateOrbit(): void {
    this.spectateManualOrbit = false;
    this.spectateDragging = false;
  }

  isSpectateManualOrbit(): boolean {
    return this.spectateManualOrbit;
  }

  /**
   * Smooth gallery camera for spectating unfinished players or waiting in Turn-Based mode.
   * - Follow mode: elevated broadcast angle behind the spectated ball looking toward the cup.
   * - Overview mode: high panoramic vantage framing the entire hole so you can watch everyone.
   * - Right-click & drag unlocks automatic rotation and lets you orbit manually around the target!
   */
  updateSpectateCamera(
    dt: number,
    targetBallPos: Vec3Tuple,
    cupPos: Vec3Tuple,
    holeBounds: { min: THREE.Vector3; max: THREE.Vector3 },
    overviewMode: boolean,
    followBall = true,
    anchorPos?: Vec3Tuple,
    stayAtAnchor = false,
    immediate = false
  ): void {
    if (this.renderer.xr.isPresenting) return;

    this.xrRig.position.set(0, 0, 0);
    this.xrRig.rotation.set(0, 0, 0);

    const cx = (holeBounds.min.x + holeBounds.max.x) * 0.5;
    const cz = (holeBounds.min.z + holeBounds.max.z) * 0.5;
    const cy = Math.max(holeBounds.min.y, 0);
    const holdVantage = !overviewMode && !followBall && stayAtAnchor;
    const camAnchor = holdVantage && anchorPos ? anchorPos : targetBallPos;

    if (overviewMode) {
      this.spectateTarget.set(cx, cy + 0.15, cz);
    } else {
      this.spectateTarget.set(
        targetBallPos[0],
        targetBallPos[1] + 0.08,
        targetBallPos[2]
      );
    }

    if (this.spectateManualOrbit) {
      const orbitDamp = 1 - Math.exp(-10 * dt);
      this.spectateYaw += (this.spectateDesiredYaw - this.spectateYaw) * orbitDamp;
      this.spectatePitch +=
        (this.spectateDesiredPitch - this.spectatePitch) * orbitDamp;
      this.spectateDistance +=
        (this.spectateDesiredDistance - this.spectateDistance) * orbitDamp;

      const horiz = Math.cos(this.spectatePitch) * this.spectateDistance;
      const vert = Math.sin(this.spectatePitch) * this.spectateDistance;
      const anchorX = overviewMode ? cx : camAnchor[0];
      const anchorY = overviewMode ? cy + 0.15 : camAnchor[1] + 0.08;
      const anchorZ = overviewMode ? cz : camAnchor[2];
      this.desiredCamPos.set(
        anchorX + Math.sin(this.spectateYaw) * horiz,
        Math.max(anchorY + 0.35, anchorY + vert),
        anchorZ + Math.cos(this.spectateYaw) * horiz
      );
      this.desiredLookAt.copy(this.spectateTarget);

      const camDamp = immediate ? 1 : 1 - Math.exp(-12 * dt);
      this.camera.position.lerp(this.desiredCamPos, camDamp);
      this.currentLookAt.lerp(this.desiredLookAt, camDamp);
      this.camera.lookAt(this.currentLookAt);
      return;
    }

    if (overviewMode) {
      const spanX = holeBounds.max.x - holeBounds.min.x;
      const spanZ = holeBounds.max.z - holeBounds.min.z;
      const span = Math.max(6, Math.hypot(spanX, spanZ));
      const backDist = Math.min(18, span * 0.62 + 3.2);
      const height = Math.min(14, span * 0.52 + 3.8);

      // Gentle angled panoramic viewpoint overlooking the whole green
      const dx = cupPos[0] - cx;
      const dz = cupPos[2] - cz;
      const d = Math.hypot(dx, dz);
      const axisX = d > 1e-3 ? dx / d : 0.45;
      const axisZ = d > 1e-3 ? dz / d : -0.89;
      // Offset 32 degrees off-axis for depth perception
      const cosA = 0.848;
      const sinA = 0.53;
      const viewX = axisX * cosA - axisZ * sinA;
      const viewZ = axisX * sinA + axisZ * cosA;

      this.desiredCamPos.set(
        cx - viewX * backDist,
        cy + height,
        cz - viewZ * backDist
      );
      this.desiredLookAt.set(cx, cy + 0.15, cz);
    } else if (holdVantage) {
      // Observer stay-put mode: stay at the vantage point behind the shot origin
      // and smoothly pan gaze to follow the rolling ball.
      const dx = cupPos[0] - camAnchor[0];
      const dz = cupPos[2] - camAnchor[2];
      const dist = Math.hypot(dx, dz);
      const dirX = dist > 1e-3 ? dx / dist : 0;
      const dirZ = dist > 1e-3 ? dz / dist : -1;
      const rightX = -dirZ;
      const rightZ = dirX;

      this.desiredCamPos.set(
        camAnchor[0] - dirX * 2.8 + rightX * 0.65,
        camAnchor[1] + 1.95,
        camAnchor[2] - dirZ * 2.8 + rightZ * 0.65
      );
      this.desiredLookAt.set(
        targetBallPos[0],
        targetBallPos[1] + 0.08,
        targetBallPos[2]
      );
    } else {
      const dx = cupPos[0] - targetBallPos[0];
      const dz = cupPos[2] - targetBallPos[2];
      const dist = Math.hypot(dx, dz);
      const dirX = dist > 1e-3 ? dx / dist : 0;
      const dirZ = dist > 1e-3 ? dz / dist : -1;
      const rightX = -dirZ;
      const rightZ = dirX;

      // Elevated broadcast angle 2.8m behind + 0.65m off-center looking past the ball toward the cup
      this.desiredCamPos.set(
        targetBallPos[0] - dirX * 2.8 + rightX * 0.65,
        targetBallPos[1] + 1.95,
        targetBallPos[2] - dirZ * 2.8 + rightZ * 0.65
      );
      const lead = Math.min(2.2, dist * 0.45);
      this.desiredLookAt.set(
        targetBallPos[0] + dirX * lead,
        targetBallPos[1] + 0.08,
        targetBallPos[2] + dirZ * lead
      );
    }

    const damp = immediate ? 1 : 1 - Math.exp(-5.5 * dt);
    this.camera.position.lerp(this.desiredCamPos, damp);
    this.currentLookAt.lerp(this.desiredLookAt, damp);
    this.camera.lookAt(this.currentLookAt);
  }

  /**
   * Snaps Desktop/Mobile camera, Free Walk feet, and Orbit focus cleanly to a
   * newly mounted hole's tee so advancing to the next hole starts right at the tee.
   */
  snapToHoleTee(teePos: Vec3Tuple, aimYawRad: number): void {
    const sinY = Math.sin(aimYawRad);
    const cosY = Math.cos(aimYawRad);
    const fwdX = -sinY;
    const fwdZ = -cosY;

    const standX = teePos[0] - fwdX * 1.55;
    const standZ = teePos[2] - fwdZ * 1.55;
    const groundY =
      this.walkable?.sampleGroundHeight(standX, standZ, teePos[1]) ?? teePos[1];

    this.fpHovering = false;
    this.walkPutting = false;
    this.fpFootY = groundY;
    this.targetFpFootY = groundY;
    this.fpPos.set(standX, groundY + EYE_HEIGHT, standZ);
    this.fpYaw = aimYawRad;
    this.fpPitch = -0.18;

    this.desiredTarget.set(
      teePos[0] + fwdX * 1.2,
      teePos[1] + 0.15,
      teePos[2] + fwdZ * 1.2
    );
    this.target.copy(this.desiredTarget);

    if (!this.renderer.xr.isPresenting) {
      if (this.mode === 'free_walk') {
        this.syncDesktopCamera();
        return;
      }
      const dist = this.puttZoom;
      this.camera.position.set(
        teePos[0] - fwdX * dist,
        teePos[1] + dist * 0.72,
        teePos[2] - fwdZ * dist
      );
      this.currentLookAt.set(
        teePos[0] + fwdX * 0.65,
        teePos[1] + 0.04,
        teePos[2] + fwdZ * 0.65
      );
      this.camera.lookAt(this.currentLookAt);
    }
  }

  /**
   * Updates camera smoothly behind/over the ball in Putting or Magic Window mode.
   */
  updatePuttingCamera(
    dt: number,
    ballPos: Vec3Tuple,
    aimYawRad: number,
    ballAtRest: boolean,
    magicWindowPose?: MagicWindowPose,
    followBall = true,
    viewerAnchorPos?: Vec3Tuple,
    awayFromBall = false
  ): void {
    if (this.renderer.xr.isPresenting) return;
    if (this.mode !== 'putting' && this.mode !== 'magic_window') return;

    this.xrRig.position.set(0, 0, 0);
    this.xrRig.rotation.set(0, 0, 0);

    const sinY = Math.sin(aimYawRad);
    const cosY = Math.cos(aimYawRad);
    const fwdX = -sinY;
    const fwdZ = -cosY;

    if (this.mode === 'magic_window' && magicWindowPose) {
      // Full-3D Magic Window:
      // - When `followBall` is true: follows `ballPos` directly, just as before.
      // - When `followBall` is false: stays anchored at `viewerAnchorPos` at the
      //   player's actual physical eye height (no artificial camera lift).
      this.scratchMagicTargetQuat.set(
        magicWindowPose.quaternion[0],
        magicWindowPose.quaternion[1],
        magicWindowPose.quaternion[2],
        magicWindowPose.quaternion[3]
      );
      this.scratchMagicLookDir
        .set(0, 0, -1)
        .applyQuaternion(this.scratchMagicTargetQuat);
      const horizLen = Math.hypot(
        this.scratchMagicLookDir.x,
        this.scratchMagicLookDir.z
      );
      const lookUp = magicWindowPose.lookUpFactor;
      const stepBack = lookUp * 0.42;
      const backX = horizLen > 1e-4 ? -(this.scratchMagicLookDir.x / horizLen) * stepBack : 0;
      const backZ = horizLen > 1e-4 ? -(this.scratchMagicLookDir.z / horizLen) * stepBack : 0;

      const anchor = followBall ? ballPos : (viewerAnchorPos ?? ballPos);
      this.desiredCamPos.set(
        anchor[0] + magicWindowPose.offsetX + backX,
        anchor[1] + 1.42 + lookUp * 0.16,
        anchor[2] + magicWindowPose.offsetZ + backZ
      );

      const dampPos = 1 - Math.exp(-8.5 * dt);
      const dampRot = 1 - Math.exp(-14 * dt);
      this.camera.position.lerp(this.desiredCamPos, dampPos);
      this.camera.quaternion.slerp(this.scratchMagicTargetQuat, dampRot);
      return;
    } else if (this.puttAerialPreview) {
      this.desiredCamPos.set(
        ballPos[0] - fwdX * 5.2,
        ballPos[1] + 6.4,
        ballPos[2] - fwdZ * 5.2
      );
      this.desiredLookAt.set(
        ballPos[0] + fwdX * 2.8,
        ballPos[1],
        ballPos[2] + fwdZ * 2.8
      );
    } else if (ballAtRest && !awayFromBall) {
      // Crisp putting stance view behind & above the ball with live vertical tilt control
      const radius = this.puttZoom * 1.24;
      const horiz = Math.cos(this.puttPitch) * radius;
      const vert = Math.sin(this.puttPitch) * radius;
      const lookAhead = 0.65 * Math.cos(this.puttPitch);
      this.desiredCamPos.set(
        ballPos[0] - fwdX * horiz,
        ballPos[1] + vert,
        ballPos[2] - fwdZ * horiz
      );
      this.desiredLookAt.set(
        ballPos[0] + fwdX * lookAhead,
        ballPos[1] + 0.04,
        ballPos[2] + fwdZ * lookAhead
      );
    } else if (!followBall) {
      // Stay right where you were watching from and smoothly turn gaze to watch the rolling ball
      const anchor = viewerAnchorPos ?? ballPos;
      const radius = this.puttZoom * 1.24;
      const horiz = Math.cos(this.puttPitch) * radius;
      const vert = Math.sin(this.puttPitch) * radius;
      this.desiredCamPos.set(
        anchor[0] - fwdX * horiz,
        anchor[1] + vert,
        anchor[2] - fwdZ * horiz
      );
      this.desiredLookAt.set(ballPos[0], ballPos[1] + 0.05, ballPos[2]);
    } else {
      // Follow rolling ball smoothly from a comfortable trailing angle preserving tilt
      const radius = Math.max(2.5, this.puttZoom * 1.5);
      const horiz = Math.cos(this.puttPitch) * radius;
      const vert = Math.sin(this.puttPitch) * radius;
      this.desiredCamPos.set(
        ballPos[0] - fwdX * horiz,
        ballPos[1] + vert,
        ballPos[2] - fwdZ * horiz
      );
      this.desiredLookAt.set(ballPos[0], ballPos[1] + 0.05, ballPos[2]);
    }

    const damp = 1 - Math.exp(-9.5 * dt);
    this.camera.position.lerp(this.desiredCamPos, damp);
    this.currentLookAt.lerp(this.desiredLookAt, damp);
    this.camera.lookAt(this.currentLookAt);
  }

  private readonly onPointerLockChangeDom = (): void => {
    const locked = document.pointerLockElement === this.canvas;
    this.pointerLocked = locked;
    if (locked) {
      this.skipNextLockedMove = true;
      if (this.mode !== 'putting' && this.mode !== 'magic_window') {
        this.mode = 'free_walk';
        this.isPointerDragging = false;
      }
    } else {
      this.skipNextLockedMove = false;
    }
    this.onPointerLockChange?.(locked);
  };

  cancelPointerOrbit(): void {
    this.isPointerDragging = false;
  }

  private readonly onPointerDown = (e: PointerEvent): void => {
    // Right-click & drag while spectating unlocks automatic rotation for manual orbit!
    if (this.spectateActive && e.button === 2) {
      if (!this.spectateManualOrbit) {
        const offX = this.camera.position.x - this.spectateTarget.x;
        const offY = this.camera.position.y - this.spectateTarget.y;
        const offZ = this.camera.position.z - this.spectateTarget.z;
        const dist = Math.max(2.0, Math.hypot(offX, offY, offZ));
        const horiz = Math.hypot(offX, offZ);
        this.spectateYaw = Math.atan2(offX, offZ);
        this.spectateDesiredYaw = this.spectateYaw;
        this.spectatePitch = Math.max(
          0.12,
          Math.min(1.36, Math.atan2(offY, Math.max(0.01, horiz)))
        );
        this.spectateDesiredPitch = this.spectatePitch;
        this.spectateDistance = dist;
        this.spectateDesiredDistance = dist;
        this.spectateManualOrbit = true;
      }
      this.spectateDragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      return;
    }

    if (this.mode === 'putting' || this.mode === 'magic_window') return;
    if (this.designerFlyMode) {
      if (!this.pointerLocked && e.button === 0) {
        this.enterDesignerFlyMode(true);
      }
      return;
    }
    if (this.designerOrbitMode) {
      // In Designer edit mode, left-click edits/selects; right-drag, middle-drag, or Alt+left-drag orbits
      const allowOrbit = e.button === 2 || e.button === 1 || (e.button === 0 && e.altKey);
      if (!allowOrbit) return;
      this.isPointerDragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      return;
    }
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;

    // In free_walk mode, clicking the canvas locks the mouse immediately for mouse-look
    if (this.mode === 'free_walk' && this.walkPutting) {
      if (!this.pointerLocked && e.button === 0) {
        this.enterFreeWalk(true);
      }
      return;
    }
    if (this.mode === 'free_walk' && !this.pointerLocked && e.button === 0) {
      this.enterFreeWalk(true);
      return;
    }

    if (!this.pointerLocked) {
      this.isPointerDragging = true;
      // Right-click & drag always orbits everywhere; on desktop mouse in Hole/Island Overview,
      // left-click & drag (or middle-drag) pans across the course, while touch drag orbits.
      this.isOrbitPanning =
        this.mode === 'orbit' &&
        e.pointerType !== 'touch' &&
        (e.button === 0 || e.button === 1);
      this.overviewDragAccumPx = 0;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
    }
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (this.spectateDragging) {
      const dx = e.clientX - this.lastPointerX;
      const dy = e.clientY - this.lastPointerY;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      this.spectateDesiredYaw -= dx * 0.0055 * this.mouseLookSensitivity;
      this.spectateDesiredPitch = Math.max(
        0.1,
        Math.min(
          1.38,
          this.spectateDesiredPitch + dy * 0.0045 * this.mouseLookSensitivity
        )
      );
      return;
    }

    if (this.mode === 'putting' || this.mode === 'magic_window') return;

    if (this.pointerLocked) {
      const moveX = e.movementX ?? 0;
      const moveY = e.movementY ?? 0;
      if (!Number.isFinite(moveX) || !Number.isFinite(moveY)) return;
      if (this.skipNextLockedMove) {
        if (moveX === 0 && moveY === 0) return;
        this.skipNextLockedMove = false;
        return;
      }
      // In Walk-Putting stance, free head-look only runs when neither LMB/RMB is held
      // nor click-to-putt swing control is currently armed!
      if (this.walkPutting) {
        if ((e.buttons & 3) !== 0 || this.isSwingArmed?.()) return;
        const sensitivity = 0.0024 * this.mouseLookSensitivity;
        if (this.walkPuttLookUpHeld) {
          // While holding Q, moving mouse left/right adjusts how far you peek
          // along your putting line (never past the hole), and up/down tilts pitch!
          const curMag = Math.abs(this.walkPuttTargetNeckTurnRad);
          // RH (+1): moving mouse LEFT (-movementX) increases peek; LH (-1): RIGHT (+movementX) increases peek
          const deltaMag = -e.movementX * sensitivity * this.walkPuttHandSign;
          const nextMag = Math.max(
            0,
            Math.min(this.walkPuttMaxPeekMag, curMag + deltaMag)
          );
          this.walkPuttTargetNeckTurnRad = this.walkPuttHandSign * nextMag;
          this.walkPuttNeckTurnRad = this.walkPuttTargetNeckTurnRad;
          this.walkPuttTargetNeckPitchRad = Math.max(
            -0.35,
            Math.min(0.42, this.walkPuttTargetNeckPitchRad - e.movementY * sensitivity)
          );
          this.walkPuttNeckPitchRad = this.walkPuttTargetNeckPitchRad;
          return;
        }
        // While smoothly un-peeking right after releasing Q, ignore accidental mouse jitter
        // so you always settle back cleanly square with the club!
        if (Math.abs(this.walkPuttNeckTurnRad) > 0.04) {
          return;
        }
        this.walkPuttTargetRelYaw = wrapAngleRad(
          this.walkPuttTargetRelYaw - e.movementX * sensitivity
        );
        this.walkPuttRelYaw = this.walkPuttTargetRelYaw;
        const nextAbsPitch = Math.max(
          -1.48,
          Math.min(
            1.28,
            this.walkPuttLastStancePitch +
              this.walkPuttTargetRelPitch -
              e.movementY * sensitivity
          )
        );
        this.walkPuttTargetRelPitch =
          nextAbsPitch - this.walkPuttLastStancePitch;
        this.walkPuttRelPitch = this.walkPuttTargetRelPitch;
        return;
      }
      // Mouse-lock first-person look: moving the mouse directly changes look angle
      const sensitivity = 0.0024 * this.mouseLookSensitivity;
      this.fpYaw -= e.movementX * sensitivity;
      this.fpPitch = Math.max(
        -1.38,
        Math.min(1.38, this.fpPitch - e.movementY * sensitivity)
      );
      return;
    }

    if (!this.isPointerDragging) return;
    const dx = e.clientX - this.lastPointerX;
    const dy = e.clientY - this.lastPointerY;
    this.lastPointerX = e.clientX;
    this.lastPointerY = e.clientY;

    if (this.mode === 'free_walk') {
      // Fallback drag-look if pointer lock is unavailable
      this.fpYaw -= dx * 0.0045 * this.mouseLookSensitivity;
      this.fpPitch = Math.max(
        -1.35,
        Math.min(1.35, this.fpPitch - dy * 0.004 * this.mouseLookSensitivity)
      );
      return;
    }

    if (this.isOrbitPanning && !this.designerOrbitMode) {
      // Left-click & drag (or middle-drag) in Hole Overview pans smoothly across the course!
      const panScale = 0.0022 * this.desiredDistance;
      const cosY = Math.cos(this.desiredYaw);
      const sinY = Math.sin(this.desiredYaw);
      this.desiredTarget.x += (-dx * cosY - dy * sinY) * panScale;
      this.desiredTarget.z += (dx * sinY - dy * cosY) * panScale;
      this.clampToIslandWalkable(this.desiredTarget);
    } else {
      this.desiredYaw -= dx * 0.0055 * this.mouseLookSensitivity;
      this.desiredPitch = Math.max(
        0.08,
        Math.min(
          1.32,
          this.desiredPitch + dy * 0.0045 * this.mouseLookSensitivity
        )
      );
    }

    if (!this.designerOrbitMode && this.mode === 'orbit') {
      this.overviewDragAccumPx += Math.hypot(dx, dy);
      if (this.overviewDragAccumPx >= 18) {
        this.overviewInteracted = true;
      }
    }
  };

  private readonly onPointerUp = (): void => {
    this.isPointerDragging = false;
    this.isOrbitPanning = false;
    this.spectateDragging = false;
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (this.mode === 'free_walk' || this.mode === 'magic_window') return;
    e.preventDefault();
    if (this.spectateActive && this.spectateManualOrbit) {
      this.spectateDesiredDistance = Math.max(
        1.8,
        Math.min(24, this.spectateDesiredDistance + e.deltaY * 0.007)
      );
      return;
    }
    if (this.mode === 'putting') {
      this.puttZoom = Math.max(
        0.95,
        Math.min(4.2, this.puttZoom + e.deltaY * 0.0025)
      );
      return;
    }
    this.desiredDistance = Math.max(
      2.6,
      Math.min(this.designerOrbitMode ? 30 : 20, this.desiredDistance + e.deltaY * 0.008)
    );
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT')
    ) {
      return;
    }
    if (e.code === 'Space' && this.mode === 'free_walk') {
      e.preventDefault();
    }
    this.keysPressed.add(e.code);
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.keysPressed.delete(e.code);
  };

  private bindInputListeners(): void {
    document.addEventListener('pointerlockchange', this.onPointerLockChangeDom);
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  applyPreset(preset: ClubhouseCameraPreset, immediate = false): void {
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock?.();
    }
    this.walkPutting = false;
    this.mode = 'orbit';
    const spec = PRESETS[preset];
    this.desiredTarget.set(spec.target[0], spec.target[1], spec.target[2]);
    this.desiredYaw = spec.yaw;
    this.desiredPitch = spec.pitch;
    this.desiredDistance = spec.distance;

    if (immediate) {
      this.target.copy(this.desiredTarget);
      this.yaw = this.desiredYaw;
      this.pitch = this.desiredPitch;
      this.distance = this.desiredDistance;
      this.syncDesktopCamera();
    }
  }

  private clampToIslandWalkable(pos: THREE.Vector3): void {
    const maxR = 26.0;
    const r = Math.hypot(pos.x, pos.z);
    if (r > maxR) {
      const s = maxR / r;
      pos.x *= s;
      pos.z *= s;
    }
  }

  private syncDesktopCamera(): void {
    this.xrRig.position.set(0, 0, 0);
    this.xrRig.rotation.set(0, 0, 0);

    if (this.mode === 'free_walk') {
      this.camera.position.copy(this.fpPos);
      this.fpEuler.set(this.fpPitch, this.fpYaw, 0, 'YXZ');
      this.camera.quaternion.setFromEuler(this.fpEuler);
      return;
    }

    const horiz = Math.cos(this.pitch) * this.distance;
    const vert = Math.sin(this.pitch) * this.distance;
    this.camera.position.set(
      this.target.x + Math.sin(this.yaw) * horiz,
      Math.max(0.45, this.target.y + vert),
      this.target.z + Math.cos(this.yaw) * horiz
    );
    this.camera.lookAt(this.target);
  }

  private updateXrLocomotion(dt: number, settings: UserSettings): void {
    const session = this.renderer.xr.getSession();
    if (!session) return;

    this.snapTurnCooldown = Math.max(0, this.snapTurnCooldown - dt);
    this.xrLocomotionCooldown = Math.max(0, this.xrLocomotionCooldown - dt);
    this.lastXrRideFrame.riding = false;
    this.lastXrRideFrame.dx = 0;
    this.lastXrRideFrame.dy = 0;
    this.lastXrRideFrame.dz = 0;
    this.lastXrRideFrame.dYaw = 0;
    this.lastXrRideFrame.ownerId = this.xrRideAnchor.ownerId;

    // Carry standing (or platform-anchored hovering) VR player smoothly with any moving platform
    if (
      this.walkable &&
      this.xrRideAnchor.ownerId &&
      (!this.xrHovering || this.xrHoverRidingPlatform)
    ) {
      this.xrRig.updateMatrixWorld(true);
      this.camera.getWorldPosition(this.scratchWorldPos);
      const ride = computePlayerPlatformRideDelta(
        this.scratchWorldPos.x,
        this.xrRig.position.y,
        this.scratchWorldPos.z,
        this.xrRideAnchor,
        this.walkable,
        settings.rotateWithMovingPlatform,
        this.scratchRideDelta
      );
      if (ride.riding) {
        this.xrRig.position.x += ride.dx;
        this.xrRig.position.y += ride.dy;
        this.xrRig.position.z += ride.dz;
        this.targetXrFootY += ride.dy;
        const hx = this.scratchWorldPos.x + ride.dx;
        const hz = this.scratchWorldPos.z + ride.dz;
        if (Math.abs(ride.dYaw) > 1e-6) {
          const ox = this.xrRig.position.x - hx;
          const oz = this.xrRig.position.z - hz;
          const c = Math.cos(ride.dYaw);
          const s = Math.sin(ride.dYaw);
          this.xrRig.position.x = hx + ox * c + oz * s;
          this.xrRig.position.z = hz - ox * s + oz * c;
          this.xrRig.rotation.y += ride.dYaw;
        }
        this.lastXrRideFrame.ownerId = this.xrRideAnchor.ownerId;
        this.lastXrRideFrame.riding = true;
        this.lastXrRideFrame.dx = ride.dx;
        this.lastXrRideFrame.dy = ride.dy;
        this.lastXrRideFrame.dz = ride.dz;
        this.lastXrRideFrame.dYaw = ride.dYaw;
        this.lastXrRideFrame.pivotX = hx;
        this.lastXrRideFrame.pivotZ = hz;
        this.xrRig.updateMatrixWorld(true);
      } else {
        this.xrHoverRidingPlatform = false;
      }
    }

    // Single-controller friendly controller-directed locomotion:
    // - Pushing forward/back on EITHER joystick moves in the direction that
    //   controller/joystick is pointing (not head gaze!)
    // - Pushing left/right rotates the viewport (Snap or Smooth), OR walks
    //   sideways (strafes) when Turn Mode is set to 'off'!
    let moveX = 0;
    let moveZ = 0;
    let moveMagSq = 0;
    let moveController: THREE.Group | null = null;
    let moveGamepad: Gamepad | null = null;
    let turnAxX = 0;
    let turnAxY = 0;
    let teleportController: THREE.Group | null = null;

    const readStick = (
      gp: Gamepad | null | undefined,
      ctrl: THREE.Group | null
    ): void => {
      if (!gp || gp.axes.length < 2) return;
      const axX = gp.axes.length >= 4 ? gp.axes[2] : gp.axes[0];
      const axY = gp.axes.length >= 4 ? gp.axes[3] : gp.axes[1];

      if (settings.turnMode === 'off') {
        const magSq = axX * axX + axY * axY;
        if (magSq > 0.15 * 0.15 && magSq > moveMagSq) {
          moveMagSq = magSq;
          moveX = axX;
          moveZ = axY;
          moveController = ctrl;
          moveGamepad = gp;
        }
      } else {
        if (Math.abs(axY) > 0.15 && Math.abs(axY) > Math.abs(moveZ)) {
          moveZ = axY;
          moveController = ctrl;
          moveGamepad = gp;
        }
        if (Math.abs(axX) > Math.abs(turnAxX)) {
          turnAxX = axX;
          turnAxY = axY;
        }
      }

      if (axY < -0.55 && ctrl && !teleportController) {
        teleportController = ctrl;
      }
    };

    if (this.xrControllers) {
      const left = this.xrControllers.getHand('left');
      const right = this.xrControllers.getHand('right');
      readStick(left?.inputSource.gamepad, left?.controller ?? null);
      readStick(right?.inputSource.gamepad, right?.controller ?? null);
    } else {
      const sources = session.inputSources;
      for (let i = 0; i < sources.length; i++) {
        readStick(sources[i].gamepad, this.renderer.xr.getController(i));
      }
    }

    const turnEval = evaluateXrTurnInput(
      turnAxX,
      turnAxY,
      settings.turnMode,
      this.snapTurnCooldown,
      this.snapTurnLatched
    );
    this.snapTurnLatched = turnEval.nextLatched;

    const hasMoveInput = Math.abs(moveZ) > 0.15 || Math.abs(moveX) > 0.15;
    const hasTurnInput =
      turnEval.snapDir !== 0 || Math.abs(turnEval.smoothRate) > 0;

    // Suppress accidental putter-ball strikes whenever moving or turning with joystick
    if (hasMoveInput || hasTurnInput) {
      this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.22);
    }

    // Turning: snap, smooth, or disabled ('off')
    if (settings.turnMode === 'smooth' && turnEval.smoothRate !== 0) {
      this.xrRig.rotation.y -= turnEval.smoothRate * 1.9 * dt;
    } else if (settings.turnMode === 'snap' && turnEval.snapDir !== 0) {
      const snapRad = (settings.snapTurnDeg * Math.PI) / 180;
      this.xrRig.rotation.y += turnEval.snapDir * snapRad;
      this.snapTurnCooldown = 0.42;
    }

    // Movement: Smooth Walk vs. Teleport Arc based on settings.locomotionMode
    // Refresh xrRig world matrix right after any snap/smooth turn so controller
    // world directions match the player's newly rotated heading!
    this.xrRig.updateMatrixWorld(true);

    if (settings.locomotionMode === 'smooth_walk') {
      this.teleportArcMesh.visible = false;
      this.teleportTargetRing.visible = false;
      this.teleportActive = false;

      // Resolve 3D pointing direction of the active joystick's controller
      // (falls back to headset direction only if no controller transform exists).
      const activeCtrl = moveController as THREE.Group | null;
      if (activeCtrl) {
        this.scratchRayMat.extractRotation(activeCtrl.matrixWorld);
        this.scratchForward
          .set(0, 0, -1)
          .applyMatrix4(this.scratchRayMat)
          .normalize();
      } else {
        this.camera.getWorldDirection(this.scratchForward);
      }

      const aimPitchY = this.scratchForward.y;
      const pushingForward = -moveZ > 0.52;
      let suppressGroundMove = false;

      if (!this.xrHovering) {
        const charge = evaluateXrFlightCharge(
          aimPitchY,
          moveX,
          moveZ,
          dt,
          this.xrHoverHoldSec,
          this.xrFlightHintFired,
          this.scratchFlightCharge
        );
        this.xrHoverHoldSec = charge.nextHoldSec;
        this.xrFlightHintFired = charge.nextHintFired;
        suppressGroundMove = charge.suppressGroundMove;
        if (charge.hapticIntensity > 0) {
          triggerGamepadHaptic(
            moveGamepad as HapticGamepadLike | null,
            charge.hapticIntensity,
            charge.hapticDurationMs
          );
        }
        if (charge.enterHover) {
          this.xrHovering = true;
        }
      } else {
        this.xrFlightHintFired = false;
      }

      if (this.xrHovering) {
        const flySpeed = settings.walkSpeed * 1.4;
        if (hasMoveInput) {
          // Deliberate joystick flight detaches from any hover-anchored moving platform
          if (this.xrHoverRidingPlatform) {
            this.xrHoverRidingPlatform = false;
            this.xrRideAnchor.ownerId = null;
          }
          // Clamp combined stick magnitude to <= 1.0 for consistent diagonal speed
          const mag = Math.hypot(moveX, moveZ);
          const scale = mag > 1 ? 1 / mag : 1;
          const fwdAmt = -moveZ * scale;
          const strafeAmt = moveX * scale;

          // Compute horizontal right vector from controller forward for strafing
          this.scratchRight.set(this.scratchForward.x, 0, this.scratchForward.z);
          if (this.scratchRight.lengthSq() > 1e-4) {
            this.scratchRight.normalize();
            const rx = -this.scratchRight.z;
            const rz = this.scratchRight.x;
            this.scratchRight.set(rx, 0, rz);
          } else {
            this.scratchRight.set(1, 0, 0).applyQuaternion(this.xrRig.quaternion);
            this.scratchRight.y = 0;
            this.scratchRight.normalize();
          }

          this.xrRig.position.x +=
            (this.scratchForward.x * fwdAmt + this.scratchRight.x * strafeAmt) *
            flySpeed *
            dt;
          this.xrRig.position.y += this.scratchForward.y * fwdAmt * flySpeed * dt;
          this.xrRig.position.z +=
            (this.scratchForward.z * fwdAmt + this.scratchRight.z * strafeAmt) *
            flySpeed *
            dt;
          this.xrRig.position.y = Math.max(-4.5, Math.min(28, this.xrRig.position.y));
          this.clampToIslandWalkable(this.xrRig.position);
        }
        // Automatically exit hover as soon as you fly/step back onto standing ground elevation!
        if (this.walkable) {
          this.camera.getWorldPosition(this.scratchWorldPos);
          const groundY = this.walkable.sampleGroundHeight(
            this.scratchWorldPos.x,
            this.scratchWorldPos.z,
            this.xrRig.position.y + 0.45,
            0.55
          );
          if (
            groundY !== null &&
            this.xrRig.position.y <= groundY + 0.08 &&
            this.xrRig.position.y >= groundY - 0.45 &&
            !(pushingForward && aimPitchY > 0.25)
          ) {
            this.xrRig.position.y = groundY;
            this.targetXrFootY = groundY;
            this.xrHovering = false;
          }
        }
      } else {
        if (hasMoveInput && !suppressGroundMove) {
          // Project controller/joystick facing onto horizontal XZ plane; if the
          // controller is held nearly straight vertical, fall back to its thumbstick
          // face orientation so direction stays intuitive even when pointing down!
          const horizSq =
            this.scratchForward.x * this.scratchForward.x +
            this.scratchForward.z * this.scratchForward.z;
          if (horizSq >= 0.0225) {
            this.scratchForward.y = 0;
            this.scratchForward.normalize();
          } else if (activeCtrl) {
            const upSign = this.scratchForward.y < 0 ? 1 : -1;
            this.scratchForward
              .set(0, upSign, 0)
              .applyMatrix4(this.scratchRayMat);
            this.scratchForward.y = 0;
            if (this.scratchForward.lengthSq() > 1e-6) {
              this.scratchForward.normalize();
            } else {
              this.scratchForward
                .set(0, 0, -1)
                .applyQuaternion(this.xrRig.quaternion);
              this.scratchForward.y = 0;
              this.scratchForward.normalize();
            }
          } else {
            this.scratchForward
              .set(0, 0, -1)
              .applyQuaternion(this.xrRig.quaternion);
            this.scratchForward.y = 0;
            this.scratchForward.normalize();
          }

          // Horizontal right = forward × +Y = (-fwd.z, 0, fwd.x)
          const rightX = -this.scratchForward.z;
          const rightZ = this.scratchForward.x;

          const mag = Math.hypot(moveX, moveZ);
          const scale = mag > 1 ? 1 / mag : 1;
          const fwdAmt = -moveZ * scale;
          const strafeAmt = moveX * scale;

          const speed = settings.walkSpeed;
          const dx =
            (this.scratchForward.x * fwdAmt + rightX * strafeAmt) * speed * dt;
          const dz =
            (this.scratchForward.z * fwdAmt + rightZ * strafeAmt) * speed * dt;

          if (this.walkable) {
            this.camera.getWorldPosition(this.scratchWorldPos);
            const step = this.walkable.resolveWalkMove(
              this.scratchWorldPos.x,
              this.xrRig.position.y,
              this.scratchWorldPos.z,
              this.scratchWorldPos.x + dx,
              this.scratchWorldPos.z + dz,
              this.scratchWalkStep,
              XR_WALK_OPTIONS
            );
            this.xrRig.position.x += step.x - this.scratchWorldPos.x;
            this.xrRig.position.z += step.z - this.scratchWorldPos.z;
            this.targetXrFootY = step.y;
          } else {
            this.xrRig.position.x += dx;
            this.xrRig.position.z += dz;
          }
          this.clampToIslandWalkable(this.xrRig.position);
        } else if (this.walkable) {
          // Follow slight ground elevation when physically walking in roomscale VR,
          // but enter flying/hover mode instead of falling if stepping off a steep drop/void!
          this.camera.getWorldPosition(this.scratchWorldPos);
          const groundY = this.walkable.sampleGroundHeight(
            this.scratchWorldPos.x,
            this.scratchWorldPos.z,
            this.xrRig.position.y
          );
          const rs = evaluateXrRoomscaleHeight(
            this.xrRig.position.y,
            groundY,
            XR_ROOMSCALE_MAX_DROP,
            this.scratchRoomscale
          );
          if (rs.enterHover) {
            this.xrHovering = true;
            this.xrHoverHoldSec = 0;
            this.targetXrFootY = this.xrRig.position.y;
            if (this.xrRideAnchor.ownerId) {
              // Leaning slightly over the edge of a moving platform keeps riding with it
              this.xrHoverRidingPlatform = true;
            }
          } else {
            this.targetXrFootY = rs.targetFootY;
          }
        }

        if (this.walkable) {
          const vDamp = 1 - Math.exp(-16 * dt);
          this.xrRig.position.y +=
            (this.targetXrFootY - this.xrRig.position.y) * vDamp;
        }
      }
    } else {
      // Teleport arc mode (either controller pushing forward aims teleport arc!)
      const activeTeleportCtrl = teleportController as THREE.Group | null;
      if (activeTeleportCtrl) {
        this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.25);
        const controller = activeTeleportCtrl;
        controller.getWorldPosition(this.scratchControllerPos);
        this.scratchRayMat.extractRotation(controller.matrixWorld);
        this.scratchControllerDir
          .set(0, 0, -1)
          .applyMatrix4(this.scratchRayMat)
          .normalize();

        const speed = 7.0;
        const g = 9.81;
        const posAttr = this.teleportArcMesh.geometry.attributes
          .position as THREE.BufferAttribute;

        let landed = false;
        for (let i = 0; i < 20; i++) {
          const t = i * 0.08;
          const x =
            this.scratchControllerPos.x +
            this.scratchControllerDir.x * speed * t;
          const y =
            this.scratchControllerPos.y +
            this.scratchControllerDir.y * speed * t -
            0.5 * g * t * t;
          const z =
            this.scratchControllerPos.z +
            this.scratchControllerDir.z * speed * t;

          if (!landed) {
            const hitY = this.walkable
              ? this.walkable.sampleTeleportSurface(x, y, z)
              : y <= 0.02
                ? 0
                : null;
            if (hitY !== null) {
              this.teleportDestination.set(x, hitY, z);
              this.clampToIslandWalkable(this.teleportDestination);
              landed = true;
            }
          }
          posAttr.setXYZ(
            i,
            landed ? this.teleportDestination.x : x,
            landed ? this.teleportDestination.y + 0.03 : y,
            landed ? this.teleportDestination.z : z
          );
        }
        posAttr.needsUpdate = true;
        this.teleportArcMesh.visible = true;
        this.teleportTargetRing.position.set(
          this.teleportDestination.x,
          this.teleportDestination.y + 0.04,
          this.teleportDestination.z
        );
        this.teleportTargetRing.visible = landed;
        this.teleportActive = landed;
      } else {
        if (this.teleportActive) {
          this.xrRig.position.set(
            this.teleportDestination.x,
            this.teleportDestination.y,
            this.teleportDestination.z
          );
          this.targetXrFootY = this.teleportDestination.y;
          this.xrHovering = false;
          this.xrHoverRidingPlatform = false;
          this.xrHoverHoldSec = 0;
          this.teleportActive = false;
          this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.38);
        } else if (this.walkable) {
          // Roomscale physical walking safety in teleport mode too: slight height
          // changes follow terrain, stepping over a steep ledge enters flying mode,
          // and stepping back onto solid ground lands cleanly!
          this.camera.getWorldPosition(this.scratchWorldPos);
          const groundY = this.walkable.sampleGroundHeight(
            this.scratchWorldPos.x,
            this.scratchWorldPos.z,
            this.xrRig.position.y
          );
          if (this.xrHovering) {
            if (
              groundY !== null &&
              this.xrRig.position.y <= groundY + 0.08 &&
              this.xrRig.position.y >= groundY - 0.45
            ) {
              this.xrRig.position.y = groundY;
              this.targetXrFootY = groundY;
              this.xrHovering = false;
            }
          } else {
            const rs = evaluateXrRoomscaleHeight(
              this.xrRig.position.y,
              groundY,
              XR_ROOMSCALE_MAX_DROP,
              this.scratchRoomscale
            );
            if (rs.enterHover) {
              this.xrHovering = true;
              this.xrHoverHoldSec = 0;
              this.targetXrFootY = this.xrRig.position.y;
              if (this.xrRideAnchor.ownerId) {
                this.xrHoverRidingPlatform = true;
              }
            } else {
              this.targetXrFootY = rs.targetFootY;
              const vDamp = 1 - Math.exp(-16 * dt);
              this.xrRig.position.y +=
                (this.targetXrFootY - this.xrRig.position.y) * vDamp;
            }
          }
        }
        this.teleportArcMesh.visible = false;
        this.teleportTargetRing.visible = false;
      }
    }

    // Refresh moving-platform anchor at the player's post-locomotion world foot position
    if (this.walkable) {
      this.xrRig.updateMatrixWorld(true);
      this.camera.getWorldPosition(this.scratchWorldPos);
      if (this.xrHovering && this.xrHoverRidingPlatform && this.xrRideAnchor.ownerId) {
        // Keep hover-anchored platform ride attached at current world offset until player flies/teleports away
        attachPlayerToMovingPlatform(
          this.scratchWorldPos.x,
          this.xrRig.position.y,
          this.scratchWorldPos.z,
          this.xrRideAnchor.ownerId,
          this.walkable,
          this.xrRideAnchor
        );
      } else {
        this.xrHoverRidingPlatform = false;
        updatePlayerPlatformAnchor(
          this.scratchWorldPos.x,
          this.xrRig.position.y,
          this.scratchWorldPos.z,
          this.xrHovering,
          this.walkable,
          this.xrRideAnchor
        );
      }
      this.lastXrRideFrame.ownerId = this.xrRideAnchor.ownerId;
    } else {
      this.xrRideAnchor.ownerId = null;
      this.xrHoverRidingPlatform = false;
      this.lastXrRideFrame.ownerId = null;
    }
  }

  update(dt: number, settings: UserSettings): void {
    if (this.renderer.xr.isPresenting) {
      this.updateXrLocomotion(dt, settings);
      return;
    }

    if (this.mode === 'putting' || this.mode === 'magic_window') {
      // Putting camera is updated via updatePuttingCamera() with live ball pose
      return;
    }

    // Read WASD / Arrow movement axes (arrows optionally suppressed when navigating lists)
    const allowArrows = !this.suppressArrowPan?.();
    let fwd = 0;
    let strafe = 0;
    if (
      this.keysPressed.has('KeyW') ||
      (allowArrows && this.keysPressed.has('ArrowUp'))
    ) {
      fwd += 1;
    }
    if (
      this.keysPressed.has('KeyS') ||
      (allowArrows && this.keysPressed.has('ArrowDown'))
    ) {
      fwd -= 1;
    }
    if (
      this.keysPressed.has('KeyD') ||
      (allowArrows && this.keysPressed.has('ArrowRight'))
    ) {
      strafe += 1;
    }
    if (
      this.keysPressed.has('KeyA') ||
      (allowArrows && this.keysPressed.has('ArrowLeft'))
    ) {
      strafe -= 1;
    }

    if (this.mode === 'free_walk') {
      if (this.designerFlyMode) {
        const fastHeld =
          this.keysPressed.has('ShiftLeft') ||
          this.keysPressed.has('ShiftRight');
        const upHeld =
          this.keysPressed.has('Space') || this.keysPressed.has('KeyE');
        const downHeld =
          this.keysPressed.has('KeyC') || this.keysPressed.has('KeyQ');
        const flySpeed = fastHeld ? 16.0 : 7.5;
        const sinY = Math.sin(this.fpYaw);
        const cosY = Math.cos(this.fpYaw);
        const cosP = Math.cos(this.fpPitch);
        const sinP = Math.sin(this.fpPitch);
        const vert = (upHeld ? 1 : 0) - (downHeld ? 1 : 0);
        if (fwd !== 0 || strafe !== 0 || vert !== 0) {
          const hLen = Math.hypot(fwd, strafe) || 1;
          const nf = fwd !== 0 || strafe !== 0 ? fwd / hLen : 0;
          const ns = fwd !== 0 || strafe !== 0 ? strafe / hLen : 0;
          this.fpPos.x += (-sinY * cosP * nf + cosY * ns) * flySpeed * dt;
          this.fpPos.y += (sinP * nf + vert) * flySpeed * dt;
          this.fpPos.z += (-cosY * cosP * nf - sinY * ns) * flySpeed * dt;
          this.fpPos.y = Math.max(-12, Math.min(60, this.fpPos.y));
          const r = Math.hypot(this.fpPos.x, this.fpPos.z);
          if (r > 68) {
            const s = 68 / r;
            this.fpPos.x *= s;
            this.fpPos.z *= s;
          }
        }
        this.syncDesktopCamera();
        return;
      }
      if (this.walkPutting) {
        return;
      }
      const spaceHeld = this.keysPressed.has('Space');
      const descHeld =
        this.keysPressed.has('ShiftLeft') ||
        this.keysPressed.has('ShiftRight') ||
        this.keysPressed.has('KeyC');

      // Pressing Space lifts the player into Hover/Fly mode for inspecting tall mesas/cliffs
      if (spaceHeld && !this.fpHovering) {
        this.fpHovering = true;
        this.fpRideAnchor.ownerId = null;
      }

      if (this.fpHovering) {
        const flySpeed = settings.walkSpeed * 1.45;
        const sinY = Math.sin(this.fpYaw);
        const cosY = Math.cos(this.fpYaw);
        const cosP = Math.cos(this.fpPitch);
        const sinP = Math.sin(this.fpPitch);
        const vert = (spaceHeld ? 1 : 0) - (descHeld ? 1 : 0);

        if (fwd !== 0 || strafe !== 0 || vert !== 0) {
          const hLen = Math.hypot(fwd, strafe) || 1;
          const nf = fwd !== 0 || strafe !== 0 ? fwd / hLen : 0;
          const ns = fwd !== 0 || strafe !== 0 ? strafe / hLen : 0;
          this.fpPos.x += (-sinY * cosP * nf + cosY * ns) * flySpeed * dt;
          this.fpPos.y += (sinP * nf + vert) * flySpeed * dt;
          this.fpPos.z += (-cosY * cosP * nf - sinY * ns) * flySpeed * dt;
          this.fpPos.y = Math.max(-4.5 + EYE_HEIGHT, Math.min(30, this.fpPos.y));
          this.clampToIslandWalkable(this.fpPos);
        }

        this.fpFootY = this.fpPos.y - EYE_HEIGHT;
        this.targetFpFootY = this.fpFootY;

        // Automatically exit hover as soon as the player descends into standing ground elevation!
        if (!spaceHeld && this.walkable) {
          const groundY = this.walkable.sampleGroundHeight(
            this.fpPos.x,
            this.fpPos.z,
            this.fpFootY + 0.4,
            0.5
          );
          if (groundY !== null && this.fpFootY <= groundY + 0.05) {
            this.fpFootY = groundY;
            this.targetFpFootY = groundY;
            this.fpPos.y = groundY + EYE_HEIGHT;
            this.fpHovering = false;
          }
        }
        this.syncDesktopCamera();
        return;
      }

      // Carry standing Walk-Mode player smoothly with any moving platform beneath their feet
      if (this.walkable && this.fpRideAnchor.ownerId) {
        const ride = computePlayerPlatformRideDelta(
          this.fpPos.x,
          this.fpFootY,
          this.fpPos.z,
          this.fpRideAnchor,
          this.walkable,
          settings.rotateWithMovingPlatform,
          this.scratchRideDelta
        );
        if (ride.riding) {
          this.fpPos.x += ride.dx;
          this.fpPos.z += ride.dz;
          this.fpFootY += ride.dy;
          this.targetFpFootY += ride.dy;
          this.fpPos.y = this.fpFootY + EYE_HEIGHT;
          if (Math.abs(ride.dYaw) > 1e-6) {
            this.fpYaw += ride.dYaw;
          }
        }
      }

      if (fwd !== 0 || strafe !== 0) {
        const len = Math.hypot(fwd, strafe);
        const nf = fwd / len;
        const ns = strafe / len;
        const moveSpeed = settings.walkSpeed;
        const sinY = Math.sin(this.fpYaw);
        const cosY = Math.cos(this.fpYaw);
        const nextX = this.fpPos.x + (-sinY * nf + cosY * ns) * moveSpeed * dt;
        const nextZ = this.fpPos.z + (-cosY * nf - sinY * ns) * moveSpeed * dt;

        if (this.walkable) {
          const step = this.walkable.resolveWalkMove(
            this.fpPos.x,
            this.fpFootY,
            this.fpPos.z,
            nextX,
            nextZ,
            this.scratchWalkStep
          );
          this.fpPos.x = step.x;
          this.fpPos.z = step.z;
          this.targetFpFootY = step.y;
        } else {
          this.fpPos.x = nextX;
          this.fpPos.z = nextZ;
        }
        this.clampToIslandWalkable(this.fpPos);
      }

      if (this.walkable) {
        const vDamp = 1 - Math.exp(-18 * dt);
        this.fpFootY += (this.targetFpFootY - this.fpFootY) * vDamp;
        this.fpPos.y = this.fpFootY + EYE_HEIGHT;
        updatePlayerPlatformAnchor(
          this.fpPos.x,
          this.fpFootY,
          this.fpPos.z,
          false,
          this.walkable,
          this.fpRideAnchor
        );
      } else {
        this.fpPos.y = EYE_HEIGHT;
        this.fpRideAnchor.ownerId = null;
      }
      this.syncDesktopCamera();
      return;
    }

    if (fwd !== 0 || strafe !== 0) {
      const moveSpeed = settings.walkSpeed * 1.45;
      const sinY = Math.sin(this.yaw);
      const cosY = Math.cos(this.yaw);
      this.desiredTarget.x += (-sinY * fwd + cosY * strafe) * moveSpeed * dt;
      this.desiredTarget.z += (-cosY * fwd - sinY * strafe) * moveSpeed * dt;
      this.clampToIslandWalkable(this.desiredTarget);
    }

    if (
      this.designerOrbitMode &&
      this.canDesignerKeyOrbit?.() &&
      !this.keysPressed.has('ControlLeft') &&
      !this.keysPressed.has('ControlRight') &&
      !this.keysPressed.has('MetaLeft') &&
      !this.keysPressed.has('MetaRight') &&
      !this.keysPressed.has('AltLeft') &&
      !this.keysPressed.has('AltRight')
    ) {
      const rotDir =
        (this.keysPressed.has('KeyQ') ? 1 : 0) -
        (this.keysPressed.has('KeyE') ? 1 : 0);
      if (rotDir !== 0) {
        const fast =
          this.keysPressed.has('ShiftLeft') ||
          this.keysPressed.has('ShiftRight');
        const yawRate = fast ? 2.6 : 1.55;
        this.desiredYaw += rotDir * yawRate * dt;
      }
    }

    const damp = 1 - Math.exp(-8.5 * dt);
    this.target.lerp(this.desiredTarget, damp);
    this.yaw += (this.desiredYaw - this.yaw) * damp;
    this.pitch += (this.desiredPitch - this.pitch) * damp;
    this.distance += (this.desiredDistance - this.distance) * damp;

    this.syncDesktopCamera();
  }

  /**
   * Returns current local head/camera world pose for spatial voice listener
   * positioning and Lobby transient avatar broadcasting.
   *
   * IMPORTANT (WebXR): Never call `renderer.xr.getCamera().getWorldPosition()` —
   * `cameraXR` has `parent === null`, so `getWorldPosition()` recalculates its
   * matrixWorld from its raw local pose and WIPES OUT `xrRig` smooth-walk/teleport
   * movement! Instead, `this.camera` is a child of `this.xrRig` and receives the
   * exact local headset pose in `updateUserCamera()`, so updating `xrRig` and
   * reading `this.camera.getWorldPosition()` ALWAYS reflects where the player is
   * actually looking from (in VR, Desktop Free Walk, Putting, and Mobile)!
   */
  getListenerPose(out: WorldPose): WorldPose {
    this.xrRig.updateMatrixWorld(true);

    this.camera.getWorldPosition(this.scratchWorldPos);
    this.camera.getWorldQuaternion(this.scratchWorldQuat);
    this.camera.getWorldDirection(this.scratchForward);

    out.position[0] = this.scratchWorldPos.x;
    out.position[1] = this.scratchWorldPos.y;
    out.position[2] = this.scratchWorldPos.z;

    out.quaternion[0] = this.scratchWorldQuat.x;
    out.quaternion[1] = this.scratchWorldQuat.y;
    out.quaternion[2] = this.scratchWorldQuat.z;
    out.quaternion[3] = this.scratchWorldQuat.w;

    out.forward[0] = this.scratchForward.x;
    out.forward[1] = this.scratchForward.y;
    out.forward[2] = this.scratchForward.z;

    out.up[0] = 0;
    out.up[1] = 1;
    out.up[2] = 0;

    return out;
  }

  dispose(): void {
    document.removeEventListener(
      'pointerlockchange',
      this.onPointerLockChangeDom
    );
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.teleportArcMesh.geometry.dispose();
    this.teleportTargetRing.geometry.dispose();
  }
}
