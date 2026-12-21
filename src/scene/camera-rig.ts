import * as THREE from 'three';
import type { UserSettings } from '../core/settings.ts';
import type { Handedness, QuatTuple, Vec3Tuple } from '../core/types.ts';
import type { MagicWindowPose } from '../input/motion-input.ts';
import type { XrControllerTracker } from '../input/xr-controllers.ts';
import type {
  WalkableCollider,
  WalkStepResult,
} from '../physics/walkable.ts';

export type ClubhouseCameraPreset =
  | 'clubhouse_board'
  | 'practice_green'
  | 'island_overview';

export type DesktopCameraMode = 'orbit' | 'free_walk' | 'putting' | 'magic_window';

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
  private onPointerLockChange?: (locked: boolean) => void;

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
  private readonly fpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private walkable: WalkableCollider | null = null;
  private targetXrFootY = 0;
  private xrHovering = false;
  private xrHoverHoldSec = 0;
  private readonly scratchWalkStep: WalkStepResult = {
    x: 0,
    y: 0,
    z: 0,
    supported: true,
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
  private designerOrbitMode = false;
  private lastPointerX = 0;
  private lastPointerY = 0;
  private readonly keysPressed = new Set<string>();
  private xrControllers: XrControllerTracker | null = null;

  // WebXR locomotion state
  private snapTurnCooldown = 0;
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
      xrControllers?: XrControllerTracker;
    } = {}
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.xrRig = xrRig;
    this.canvas = canvas;
    this.onPointerLockChange = options.onPointerLockChange;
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
    if (enabled) {
      if (document.pointerLockElement === this.canvas) {
        document.exitPointerLock?.();
      }
      this.mode = 'orbit';
      this.isPointerDragging = false;
    }
  }

  focusOrbitOn(target: Vec3Tuple, distance = 12.5, pitch = 0.62, yaw = 0.42): void {
    this.mode = 'orbit';
    this.desiredTarget.set(target[0], target[1], target[2]);
    this.desiredDistance = Math.max(3.5, Math.min(28, distance));
    this.desiredPitch = pitch;
    this.desiredYaw = yaw;
  }

  isPointerLocked(): boolean {
    return this.pointerLocked;
  }

  getMode(): DesktopCameraMode {
    return this.mode;
  }

  /**
   * Attaches the compiled course walkable surface + obstacle collider so
   * Desktop Free Walk, VR Smooth Walk, and VR Teleport follow ground/ramp/obstacle
   * elevation and collide smoothly with tall props.
   */
  setWalkableCollider(collider: WalkableCollider | null): void {
    this.walkable = collider;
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
    if (this.mode === 'free_walk') {
      this.mode = 'orbit';
    }
  }

  isHovering(): boolean {
    return this.renderer.xr.isPresenting ? this.xrHovering : this.fpHovering;
  }

  /**
   * True while the VR player is actively moving/turning with a joystick,
   * teleporting, hovering, or immediately after snapping next to the ball —
   * used to suppress accidental putter-ball collisions during locomotion!
   */
  isXrLocomotionSuppressingPutt(): boolean {
    return this.xrLocomotionCooldown > 0 || this.xrHovering || this.teleportActive;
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

  /**
   * Snaps the WebXR rig so the player's actual headset XZ lands cleanly beside
   * the golf ball in a natural putting stance facing directly toward the ball
   * (hole to the left for right-hand putting, hole to the right for left-hand),
   * compensating for both roomscale XZ offset and physical headset yaw!
   */
  snapXrRigToBall(
    ballPos: Vec3Tuple,
    aimYawRad: number,
    handedness: Handedness
  ): void {
    const sinY = Math.sin(aimYawRad);
    const cosY = Math.cos(aimYawRad);
    const rightX = cosY;
    const rightZ = -sinY;
    // Right-handed player stands to the left of the aim line (-right), facing +right
    // (directly toward the ball, with the hole to their left).
    // Left-handed player stands to the right (+right), facing -right (hole to their right).
    const side = handedness === 'right' ? -0.52 : 0.52;
    const standX = ballPos[0] + rightX * side;
    const standZ = ballPos[2] + rightZ * side;
    const sampledY = this.walkable?.sampleGroundHeight(
      standX,
      standZ,
      ballPos[1]
    );
    const standY = sampledY ?? Math.max(-0.05, ballPos[1] - 0.02);

    const desiredWorldYaw =
      aimYawRad + (handedness === 'right' ? -Math.PI / 2 : Math.PI / 2);
    const rigYaw = desiredWorldYaw - this.getXrHeadLocalYaw();
    this.xrRig.rotation.y = rigYaw;
    this.xrHovering = false;
    this.xrHoverHoldSec = 0;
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
  }

  /**
   * Teleports the WebXR rig to a comfortable elevated gallery vantage point
   * behind & slightly to the side of a spectated player's ball overlooking the
   * ball-to-cup line (far enough back not to block or crowd them).
   */
  snapXrRigToSpectate(targetBallPos: Vec3Tuple, cupPos: Vec3Tuple): void {
    const dx = cupPos[0] - targetBallPos[0];
    const dz = cupPos[2] - targetBallPos[2];
    const dist = Math.hypot(dx, dz);
    const dirX = dist > 1e-3 ? dx / dist : 0;
    const dirZ = dist > 1e-3 ? dz / dist : -1;
    // Stand 2.1m behind and 1.1m to the side so we have a clear gallery angle
    const rightX = -dirZ;
    const rightZ = dirX;
    const standX = targetBallPos[0] - dirX * 2.1 + rightX * 1.1;
    const standZ = targetBallPos[2] - dirZ * 2.1 + rightZ * 1.1;
    const sampledY = this.walkable?.sampleGroundHeight(
      standX,
      standZ,
      targetBallPos[1]
    );
    const standY = sampledY ?? Math.max(-0.05, targetBallPos[1]);

    // Face the midpoint between ball and cup (compensating for roomscale head yaw)
    const lookX = targetBallPos[0] + dirX * Math.min(2.0, dist * 0.45) - standX;
    const lookZ = targetBallPos[2] + dirZ * Math.min(2.0, dist * 0.45) - standZ;
    const desiredWorldYaw = Math.atan2(-lookX, -lookZ);
    const rigYaw = desiredWorldYaw - this.getXrHeadLocalYaw();
    this.xrRig.rotation.y = rigYaw;

    const localX = this.renderer.xr.isPresenting ? this.camera.position.x : 0;
    const localZ = this.renderer.xr.isPresenting ? this.camera.position.z : 0;
    const cosR = Math.cos(rigYaw);
    const sinR = Math.sin(rigYaw);
    const worldOffX = localX * cosR + localZ * sinR;
    const worldOffZ = -localX * sinR + localZ * cosR;

    this.xrRig.position.set(standX - worldOffX, standY, standZ - worldOffZ);
    this.targetXrFootY = standY;
    this.xrRig.updateMatrixWorld(true);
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
    overviewMode: boolean
  ): void {
    if (this.renderer.xr.isPresenting) return;

    this.xrRig.position.set(0, 0, 0);
    this.xrRig.rotation.set(0, 0, 0);

    const cx = (holeBounds.min.x + holeBounds.max.x) * 0.5;
    const cz = (holeBounds.min.z + holeBounds.max.z) * 0.5;
    const cy = Math.max(holeBounds.min.y, 0);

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
      this.desiredCamPos.set(
        this.spectateTarget.x + Math.sin(this.spectateYaw) * horiz,
        Math.max(this.spectateTarget.y + 0.35, this.spectateTarget.y + vert),
        this.spectateTarget.z + Math.cos(this.spectateYaw) * horiz
      );
      this.desiredLookAt.copy(this.spectateTarget);

      const camDamp = 1 - Math.exp(-12 * dt);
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

    const damp = 1 - Math.exp(-5.5 * dt);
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
    magicWindowPose?: MagicWindowPose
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
      // - Phone flat: hovers straight over ball & putter head (1.42 m height)
      // - Tilt/lift phone upright toward the hole (or anywhere on the green):
      //   camera smoothly rises to eye level (1.58 m) & steps slightly behind
      //   the ball so you can look straight down the fairway at the cup & slopes!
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

      this.desiredCamPos.set(
        ballPos[0] + magicWindowPose.offsetX + backX,
        ballPos[1] + 1.42 + lookUp * 0.16,
        ballPos[2] + magicWindowPose.offsetZ + backZ
      );

      const damp = 1 - Math.exp(-14 * dt);
      this.camera.position.lerp(this.desiredCamPos, damp);
      this.camera.quaternion.slerp(this.scratchMagicTargetQuat, damp);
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
    } else if (ballAtRest) {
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
    if (locked && this.mode !== 'putting' && this.mode !== 'magic_window') {
      this.mode = 'free_walk';
      this.isPointerDragging = false;
    }
    this.onPointerLockChange?.(locked);
  };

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
    if (this.designerOrbitMode) {
      // In Designer edit mode, left-click edits/selects; right-drag, middle-drag, or Alt+left-drag orbits
      const allowOrbit = e.button === 2 || e.button === 1 || (e.button === 0 && e.altKey);
      if (!allowOrbit) return;
      this.isPointerDragging = true;
      this.lastPointerX = e.clientX;
      this.lastPointerY = e.clientY;
      return;
    }
    if (e.button !== 0 && e.button !== 2) return;

    // In free_walk mode, clicking the canvas locks the mouse immediately for mouse-look
    if (this.mode === 'free_walk' && !this.pointerLocked && e.button === 0) {
      this.enterFreeWalk(true);
      return;
    }

    if (!this.pointerLocked) {
      this.isPointerDragging = true;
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
      this.spectateDesiredYaw -= dx * 0.0055;
      this.spectateDesiredPitch = Math.max(
        0.1,
        Math.min(1.38, this.spectateDesiredPitch + dy * 0.0045)
      );
      return;
    }

    if (this.mode === 'putting' || this.mode === 'magic_window') return;

    if (this.pointerLocked) {
      // Mouse-lock first-person look: moving the mouse directly changes look angle
      const sensitivity = 0.0024;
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
      this.fpYaw -= dx * 0.0045;
      this.fpPitch = Math.max(-1.35, Math.min(1.35, this.fpPitch - dy * 0.004));
      return;
    }

    this.desiredYaw -= dx * 0.0055;
    this.desiredPitch = Math.max(
      0.08,
      Math.min(1.32, this.desiredPitch + dy * 0.0045)
    );
  };

  private readonly onPointerUp = (): void => {
    this.isPointerDragging = false;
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

    // Single-controller friendly locomotion:
    // - Pushing forward/back on EITHER joystick moves forward/back along look direction
    // - Pushing left/right on EITHER joystick rotates the viewport (Snap or Smooth)
    let moveZ = 0;
    let turnAxis = 0;
    let teleportController: THREE.Group | null = null;

    const readStick = (
      gp: Gamepad | null | undefined,
      ctrl: THREE.Group | null
    ): THREE.Group | null => {
      if (!gp || gp.axes.length < 2) return null;
      const axX = gp.axes.length >= 4 ? gp.axes[2] : gp.axes[0];
      const axY = gp.axes.length >= 4 ? gp.axes[3] : gp.axes[1];
      if (Math.abs(axY) > 0.15) {
        if (Math.abs(axY) > Math.abs(moveZ)) moveZ = axY;
      }
      if (Math.abs(axX) > 0.25) {
        if (Math.abs(axX) > Math.abs(turnAxis)) turnAxis = axX;
      }
      if (axY < -0.55 && ctrl) {
        return ctrl;
      }
      return null;
    };

    if (this.xrControllers) {
      const left = this.xrControllers.getHand('left');
      const right = this.xrControllers.getHand('right');
      teleportController =
        readStick(left?.inputSource.gamepad, left?.controller ?? null) ??
        teleportController;
      teleportController =
        readStick(right?.inputSource.gamepad, right?.controller ?? null) ??
        teleportController;
    } else {
      const sources = session.inputSources;
      for (let i = 0; i < sources.length; i++) {
        teleportController =
          readStick(sources[i].gamepad, this.renderer.xr.getController(i)) ??
          teleportController;
      }
    }

    // Suppress accidental putter-ball strikes whenever moving or turning with joystick
    if (Math.abs(moveZ) > 0.15 || Math.abs(turnAxis) > 0.25) {
      this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.22);
    }

    // Turning: snap or smooth based on settings.turnMode
    if (Math.abs(turnAxis) > 0.25) {
      if (settings.turnMode === 'smooth') {
        this.xrRig.rotation.y -= turnAxis * 1.9 * dt;
      } else if (this.snapTurnCooldown <= 0) {
        const snapRad = (settings.snapTurnDeg * Math.PI) / 180;
        this.xrRig.rotation.y += turnAxis > 0 ? -snapRad : snapRad;
        this.snapTurnCooldown = 0.32;
      }
    }

    // Movement: Smooth Walk vs. Teleport Arc based on settings.locomotionMode
    // Refresh xrRig world matrix right after any snap/smooth turn so forward
    // movement always matches the player's newly rotated heading!
    this.xrRig.updateMatrixWorld(true);

    if (settings.locomotionMode === 'smooth_walk') {
      this.teleportArcMesh.visible = false;
      this.teleportTargetRing.visible = false;
      this.teleportActive = false;

      // Full 3D gaze vector for hover trigger (look up + hold forward for ~1s) and 3D flight
      this.camera.getWorldDirection(this.scratchForward);
      const lookPitchY = this.scratchForward.y;
      const pushingForward = -moveZ > 0.52;

      if (!this.xrHovering) {
        if (pushingForward && lookPitchY > 0.42) {
          this.xrHoverHoldSec += dt;
          if (this.xrHoverHoldSec >= 0.95) {
            this.xrHovering = true;
            this.xrHoverHoldSec = 0;
          }
        } else {
          this.xrHoverHoldSec = Math.max(0, this.xrHoverHoldSec - dt * 2.5);
        }
      }

      if (this.xrHovering) {
        const flySpeed = settings.walkSpeed * 1.4;
        if (Math.abs(moveZ) > 0.01) {
          const fwdAmt = -moveZ;
          this.xrRig.position.x += this.scratchForward.x * fwdAmt * flySpeed * dt;
          this.xrRig.position.y += this.scratchForward.y * fwdAmt * flySpeed * dt;
          this.xrRig.position.z += this.scratchForward.z * fwdAmt * flySpeed * dt;
          this.xrRig.position.y = Math.max(-4.5, Math.min(28, this.xrRig.position.y));
          this.clampToIslandWalkable(this.xrRig.position);
        }
        // Automatically exit hover as soon as you fly down into normal standing ground elevation!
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
            this.xrRig.position.y <= groundY + 0.05 &&
            !(pushingForward && lookPitchY > 0.25)
          ) {
            this.xrRig.position.y = groundY;
            this.targetXrFootY = groundY;
            this.xrHovering = false;
          }
        }
      } else {
        if (Math.abs(moveZ) > 0.01) {
          // `this.camera` is parented to `this.xrRig` and holds local headset rotation,
          // so `this.camera.getWorldDirection()` includes BOTH xrRig snap/smooth turn
          // AND physical head rotation without double-rotating!
          this.scratchForward.y = 0;
          if (this.scratchForward.lengthSq() > 1e-6) {
            this.scratchForward.normalize();
          } else {
            this.scratchForward.set(0, 0, -1).applyQuaternion(this.xrRig.quaternion);
            this.scratchForward.y = 0;
            this.scratchForward.normalize();
          }

          const speed = settings.walkSpeed;
          const dx = this.scratchForward.x * -moveZ * speed * dt;
          const dz = this.scratchForward.z * -moveZ * speed * dt;

          if (this.walkable) {
            this.camera.getWorldPosition(this.scratchWorldPos);
            const step = this.walkable.resolveWalkMove(
              this.scratchWorldPos.x,
              this.xrRig.position.y,
              this.scratchWorldPos.z,
              this.scratchWorldPos.x + dx,
              this.scratchWorldPos.z + dz,
              this.scratchWalkStep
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
          // Also follow ground elevation when physically stepping in roomscale VR!
          this.camera.getWorldPosition(this.scratchWorldPos);
          const groundY = this.walkable.sampleGroundHeight(
            this.scratchWorldPos.x,
            this.scratchWorldPos.z,
            this.xrRig.position.y
          );
          if (groundY !== null) {
            this.targetXrFootY = groundY;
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
      if (teleportController) {
        this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.25);
        const controller = teleportController;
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
          this.teleportActive = false;
          this.xrLocomotionCooldown = Math.max(this.xrLocomotionCooldown, 0.38);
        }
        this.teleportArcMesh.visible = false;
        this.teleportTargetRing.visible = false;
      }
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

    // Read WASD / Arrow movement axes
    let fwd = 0;
    let strafe = 0;
    if (this.keysPressed.has('KeyW') || this.keysPressed.has('ArrowUp')) {
      fwd += 1;
    }
    if (this.keysPressed.has('KeyS') || this.keysPressed.has('ArrowDown')) {
      fwd -= 1;
    }
    if (this.keysPressed.has('KeyD') || this.keysPressed.has('ArrowRight')) {
      strafe += 1;
    }
    if (this.keysPressed.has('KeyA') || this.keysPressed.has('ArrowLeft')) {
      strafe -= 1;
    }

    if (this.mode === 'free_walk') {
      const spaceHeld = this.keysPressed.has('Space');
      const descHeld =
        this.keysPressed.has('ShiftLeft') ||
        this.keysPressed.has('ShiftRight') ||
        this.keysPressed.has('KeyC');

      // Pressing Space lifts the player into Hover/Fly mode for inspecting tall mesas/cliffs
      if (spaceHeld && !this.fpHovering) {
        this.fpHovering = true;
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
      } else {
        this.fpPos.y = EYE_HEIGHT;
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
