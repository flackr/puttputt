import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../core/types.ts';
import type {
  LobbyAvatarConfig,
  LobbyCreateThreeAvatarOptions,
  LobbyThreeAvatarController,
} from '../multiplayer/lobby-types.ts';

export type CreateThreeAvatarFn = (
  threeNs: unknown,
  avatar?: LobbyAvatarConfig | null,
  options?: LobbyCreateThreeAvatarOptions
) => LobbyThreeAvatarController<THREE.Group>;

export interface AvatarManagerOptions {
  /** Optional Lobby `createThreeAvatar` factory override (defaults to `window.lobby?.createThreeAvatar`). */
  createThreeAvatar?: CreateThreeAvatarFn | null;
}

export interface RemoteAvatarInput {
  clientId: string;
  alias: string;
  avatarColor: string;
  /** Lobby parametric 3D avatar config (`null` renders Lobby's neutral default in `avatarColor`). */
  avatar?: LobbyAvatarConfig | null;
  headPos: Vec3Tuple;
  headQuat: QuatTuple;
  putterPos?: Vec3Tuple;
  putterQuat?: QuatTuple;
  speaking: boolean;
  /** Optional live voice level in `[0, 1]` for mouth animation. */
  audioLevel?: number;
}

export type AvatarFadeMode = 'putting' | 'walk';

/** Desktop putting / spectate fade distances (camera sits back behind the ball). */
export const AVATAR_FADE_NEAR_M = 0.9;
export const AVATAR_FADE_FAR_M = 2.4;
/** Walk & VR fade distances (allows standing close together face-to-face without fading). */
export const AVATAR_WALK_FADE_NEAR_M = 0.45;
export const AVATAR_WALK_FADE_FAR_M = 1.15;
/** Uniform world scale for Lobby's parametric 3D avatar (~0.164m head radius). */
export const LOBBY_AVATAR_SCALE = 0.31;
/** Head center Y in Lobby's unscaled parametric avatar coordinate space. */
const LOBBY_HEAD_CENTER_Y = 0.2;

/**
 * Smoothly fades nearby player avatars to opacity 0 when close to the viewer:
 * - `'putting'` (default): fades across `0.9 m .. 2.4 m` so players standing near
 *   your ball or tee stay out of the way while putting.
 * - `'walk'` (Walk mode & VR): tighter `0.45 m .. 1.15 m` range so players can
 *   stand comfortably close and see each other clearly without fading prematurely.
 */
export function computeAvatarProximityAlpha(
  distanceMeters: number,
  mode: AvatarFadeMode = 'putting'
): number {
  const near = mode === 'walk' ? AVATAR_WALK_FADE_NEAR_M : AVATAR_FADE_NEAR_M;
  const far = mode === 'walk' ? AVATAR_WALK_FADE_FAR_M : AVATAR_FADE_FAR_M;
  if (distanceMeters <= near) return 0;
  if (distanceMeters >= far) return 1;
  const u = (distanceMeters - near) / (far - near);
  return u * u * (3 - 2 * u);
}

interface AvatarEntity {
  clientId: string;
  root: THREE.Group;
  lobbyAvatar: LobbyThreeAvatarController<THREE.Group> | null;
  avatarKey: string;
  fallbackHeadGroup: THREE.Group | null;
  fallbackBodyMesh: THREE.Mesh | null;
  fallbackHeadMat: THREE.MeshLambertMaterial | null;
  fallbackFadeMaterials: Array<THREE.Material & { opacity: number }>;
  putterGroup: THREE.Group;
  putterMaterials: Array<THREE.Material & { opacity: number }>;
  speakingRing: THREE.Mesh;
  namePlate: THREE.Mesh;
  headPos: THREE.Vector3;
  headQuat: THREE.Quaternion;
  bodyYaw: number;
  targetHeadPos: THREE.Vector3;
  targetHeadQuat: THREE.Quaternion;
  targetPutterPos: THREE.Vector3;
  targetPutterQuat: THREE.Quaternion;
  hasPutter: boolean;
  alias: string;
  color: string;
  speaking: boolean;
  audioLevel: number | undefined;
  speechPhase: number;
  lastAudioUpdateSec: number;
  lastAudioLevelSent: number;
  currentAlpha: number;
  lastLobbyAlpha: number;
  fadingOut: boolean;
}

function buildAvatarKey(
  avatar: LobbyAvatarConfig | null | undefined,
  color: string
): string {
  const normColor = color.trim().toLowerCase();
  if (!avatar) return normColor;
  try {
    return `${normColor}|${JSON.stringify(avatar)}`;
  } catch {
    return normColor;
  }
}

function hashClientIdPhase(clientId: string): number {
  let h = 0;
  for (let i = 0; i < clientId.length; i++) {
    h = (h * 31 + clientId.charCodeAt(i)) | 0;
  }
  return Math.abs(h % 628) * 0.01;
}

function configureLobbyAvatarShadows(
  ctrl: LobbyThreeAvatarController<THREE.Group>
): void {
  const markShadows = (obj: THREE.Object3D): void => {
    if (obj.name === 'lobby-avatar-face') return;
    if (obj instanceof THREE.Mesh) {
      obj.castShadow = true;
    }
    for (let i = 0; i < obj.children.length; i++) {
      markShadows(obj.children[i]);
    }
  };
  markShadows(ctrl.bodyGroup);
  markShadows(ctrl.headGroup);
}

function applyLobbyAvatarAlpha(
  ctrl: LobbyThreeAvatarController<THREE.Group>,
  alpha: number
): void {
  const clamped = alpha >= 0.992 ? 1 : Math.max(0, alpha);
  if (typeof ctrl.setOpacity === 'function') {
    ctrl.setOpacity(clamped);
    return;
  }
  const isFading = clamped < 0.999;
  ctrl.group.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mat = obj.material as THREE.Material & { opacity?: number };
    if (!mat) return;
    const transparentChanged = mat.transparent !== isFading;
    if (typeof mat.opacity === 'number') {
      mat.opacity = clamped;
    }
    mat.transparent = isFading;
    // Keep depthWrite enabled while fading so background transparent water
    // never slices across the avatar and internal geometry stays occluded.
    mat.depthWrite = true;
    if (transparentChanged) {
      mat.needsUpdate = true;
    }
  });
}

function createNameplateTexture(alias: string): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(15, 29, 25, 0.78)';
  const rx = 12;
  const ry = 10;
  const rw = 232;
  const rh = 44;
  const rr = 22;
  ctx.beginPath();
  ctx.moveTo(rx + rr, ry);
  ctx.lineTo(rx + rw - rr, ry);
  ctx.arcTo(rx + rw, ry, rx + rw, ry + rr, rr);
  ctx.lineTo(rx + rw, ry + rh - rr);
  ctx.arcTo(rx + rw, ry + rh, rx + rw - rr, ry + rh, rr);
  ctx.lineTo(rx + rr, ry + rh);
  ctx.arcTo(rx, ry + rh, rx, ry + rh - rr, rr);
  ctx.lineTo(rx, ry + rr);
  ctx.arcTo(rx, ry, rx + rr, ry, rr);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 24px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const label = alias.length > 16 ? `${alias.slice(0, 15)}…` : alias;
  ctx.fillText(label, 128, 33);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPutterMesh(): {
  group: THREE.Group;
  materials: Array<THREE.MeshLambertMaterial>;
} {
  const putter = new THREE.Group();
  const shaftMat = new THREE.MeshLambertMaterial({
    color: 0xdbe4ea,
    flatShading: true,
    transparent: true,
  });
  const gripMat = new THREE.MeshLambertMaterial({
    color: 0x1e293b,
    flatShading: true,
    transparent: true,
  });
  const headMat = new THREE.MeshLambertMaterial({
    color: 0x475569,
    flatShading: true,
    transparent: true,
  });

  const shaft = new THREE.Mesh(
    new THREE.CylinderGeometry(0.011, 0.012, 0.86, 6),
    shaftMat
  );
  shaft.position.y = 0.45;
  putter.add(shaft);

  const grip = new THREE.Mesh(
    new THREE.CylinderGeometry(0.016, 0.015, 0.24, 6),
    gripMat
  );
  grip.position.y = 0.78;
  putter.add(grip);

  const blade = new THREE.Mesh(
    new THREE.BoxGeometry(0.12, 0.04, 0.045),
    headMat
  );
  blade.position.set(0.04, 0.02, 0);
  putter.add(blade);

  return { group: putter, materials: [shaftMat, gripMat, headMat] };
}

export class LocalPlayerShadowCaster {
  readonly group = new THREE.Group();
  private readonly headMesh: THREE.Mesh;
  private readonly bodyMesh: THREE.Mesh;
  private readonly shadowMat: THREE.MeshBasicMaterial;

  constructor() {
    this.group.name = 'local-player-shadow';
    // Invisible to the main camera (no color or depth written) while still
    // casting a crisp real-time body shadow into the directional shadow map!
    this.shadowMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
    });

    this.headMesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.16, 1),
      this.shadowMat
    );
    this.headMesh.castShadow = true;
    this.headMesh.frustumCulled = false;

    this.bodyMesh = new THREE.Mesh(
      new THREE.ConeGeometry(0.22, 0.56, 7),
      this.shadowMat
    );
    this.bodyMesh.castShadow = true;
    this.bodyMesh.frustumCulled = false;

    this.group.add(this.headMesh, this.bodyMesh);
    this.group.visible = false;
  }

  update(
    headPos: Vec3Tuple,
    headQuat: QuatTuple,
    visible: boolean
  ): void {
    this.group.visible = visible;
    if (!visible) return;

    this.headMesh.position.set(headPos[0], headPos[1], headPos[2]);
    this.headMesh.quaternion.set(
      headQuat[0],
      headQuat[1],
      headQuat[2],
      headQuat[3]
    );
    this.bodyMesh.position.set(headPos[0], headPos[1] - 0.45, headPos[2]);
  }

  dispose(): void {
    this.headMesh.geometry.dispose();
    this.bodyMesh.geometry.dispose();
    this.shadowMat.dispose();
  }
}

/**
 * Renders and smoothly interpolates multiplayer avatars using Lobby's parametric
 * 3D Three.js avatar (`lobby.createThreeAvatar`) when available, falling back
 * gracefully to stylized low-poly head/visor/torso geometry when offline.
 */
export class AvatarManager {
  readonly group = new THREE.Group();
  private readonly entities = new Map<string, AvatarEntity>();
  private readonly injectedCreateThreeAvatar?: CreateThreeAvatarFn | null;

  // Reusable scratch math objects (zero per-frame heap allocations in update())
  private readonly scratchForward = new THREE.Vector3();
  private readonly scratchHeadOffset = new THREE.Vector3();
  private readonly scratchBodyQuat = new THREE.Quaternion();
  private readonly scratchWorldHeadQuat = new THREE.Quaternion();
  private readonly scratchLocalHeadQuat = new THREE.Quaternion();
  private readonly scratchUpAxis = new THREE.Vector3(0, 1, 0);
  private readonly scratchFlipY = new THREE.Quaternion().setFromAxisAngle(
    new THREE.Vector3(0, 1, 0),
    Math.PI
  );

  constructor(options: AvatarManagerOptions = {}) {
    this.group.name = 'multiplayer-avatars';
    this.injectedCreateThreeAvatar = options.createThreeAvatar;
  }

  private resolveCreateThreeAvatar(): CreateThreeAvatarFn | null {
    if (this.injectedCreateThreeAvatar !== undefined) {
      return this.injectedCreateThreeAvatar;
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.lobby?.createThreeAvatar === 'function'
    ) {
      return window.lobby.createThreeAvatar as CreateThreeAvatarFn;
    }
    return null;
  }

  private applyPoseToEntity(entity: AvatarEntity): void {
    const hx = entity.headPos.x;
    const hy = entity.headPos.y;
    const hz = entity.headPos.z;

    if (entity.lobbyAvatar) {
      this.scratchForward.set(0, 0, -1).applyQuaternion(entity.headQuat);
      const horizLenSq =
        this.scratchForward.x * this.scratchForward.x +
        this.scratchForward.z * this.scratchForward.z;
      if (horizLenSq > 1e-4) {
        entity.bodyYaw = Math.atan2(
          this.scratchForward.x,
          this.scratchForward.z
        );
      }

      this.scratchBodyQuat.setFromAxisAngle(this.scratchUpAxis, entity.bodyYaw);
      entity.lobbyAvatar.group.quaternion.copy(this.scratchBodyQuat);

      // Lobby avatars face +Z while PuttPutt head poses face -Z; rotate head by PI around Y.
      this.scratchWorldHeadQuat
        .copy(entity.headQuat)
        .multiply(this.scratchFlipY);
      this.scratchLocalHeadQuat
        .copy(this.scratchBodyQuat)
        .invert()
        .multiply(this.scratchWorldHeadQuat);
      entity.lobbyAvatar.headGroup.quaternion.copy(this.scratchLocalHeadQuat);

      // Anchor Lobby's head center (y = 0.2 unscaled) accurately at headPos even when pitching.
      const neckPivotY = entity.lobbyAvatar.headGroup.position.y;
      const headOffsetY = LOBBY_HEAD_CENTER_Y - neckPivotY;
      this.scratchHeadOffset
        .set(0, headOffsetY * LOBBY_AVATAR_SCALE, 0)
        .applyQuaternion(this.scratchWorldHeadQuat);
      entity.lobbyAvatar.group.position.set(
        hx - this.scratchHeadOffset.x,
        hy - neckPivotY * LOBBY_AVATAR_SCALE - this.scratchHeadOffset.y,
        hz - this.scratchHeadOffset.z
      );

      entity.speakingRing.position.set(hx, hy + 0.32, hz);
      entity.namePlate.position.set(hx, hy + 0.48, hz);
    } else if (entity.fallbackHeadGroup && entity.fallbackBodyMesh) {
      entity.fallbackHeadGroup.position.copy(entity.headPos);
      entity.fallbackHeadGroup.quaternion.copy(entity.headQuat);
      entity.fallbackBodyMesh.position.set(hx, hy - 0.44, hz);
      entity.speakingRing.position.set(hx, hy + 0.22, hz);
      entity.namePlate.position.set(hx, hy + 0.38, hz);
    }
  }

  private applyAlphaToEntity(
    entity: AvatarEntity,
    alpha: number,
    forceLobby = false
  ): void {
    const writeDepth = alpha > 0.78;
    const ringMat = entity.speakingRing.material as THREE.MeshBasicMaterial;
    ringMat.opacity = alpha * 0.9;
    ringMat.depthWrite = writeDepth;

    const plateMat = entity.namePlate.material as THREE.MeshBasicMaterial;
    plateMat.opacity = alpha;

    for (let i = 0; i < entity.putterMaterials.length; i++) {
      const mat = entity.putterMaterials[i];
      mat.opacity = alpha;
      mat.depthWrite = writeDepth;
    }

    if (entity.lobbyAvatar) {
      if (forceLobby || Math.abs(alpha - entity.lastLobbyAlpha) > 0.008) {
        applyLobbyAvatarAlpha(entity.lobbyAvatar, alpha);
        entity.lastLobbyAlpha = alpha;
      }
    } else {
      for (let i = 0; i < entity.fallbackFadeMaterials.length; i++) {
        const mat = entity.fallbackFadeMaterials[i];
        mat.opacity = alpha;
        mat.depthWrite = writeDepth;
      }
    }
  }

  syncPeers(peers: RemoteAvatarInput[], immediate = false): void {
    const activeIds = new Set<string>();
    const createThreeAvatar = this.resolveCreateThreeAvatar();

    for (const peer of peers) {
      activeIds.add(peer.clientId);
      let entity = this.entities.get(peer.clientId);
      let newlyCreated = false;

      if (!entity) {
        entity = this.createEntity(peer, createThreeAvatar);
        this.entities.set(peer.clientId, entity);
        this.group.add(entity.root);
        newlyCreated = true;
      } else if (!entity.lobbyAvatar && createThreeAvatar) {
        // Upgrade fallback entity to Lobby 3D avatar if SDK became available
        this.group.remove(entity.root);
        this.disposeEntity(entity);
        entity = this.createEntity(peer, createThreeAvatar);
        this.entities.set(peer.clientId, entity);
        this.group.add(entity.root);
        newlyCreated = true;
      }

      const nextAvatarKey = buildAvatarKey(peer.avatar, peer.avatarColor);
      if (entity.lobbyAvatar) {
        if (entity.avatarKey !== nextAvatarKey) {
          entity.avatarKey = nextAvatarKey;
          entity.color = peer.avatarColor;
          try {
            entity.lobbyAvatar.update(peer.avatar ?? null, peer.avatarColor);
            configureLobbyAvatarShadows(entity.lobbyAvatar);
            this.applyAlphaToEntity(entity, entity.currentAlpha, true);
          } catch (err) {
            console.warn('[PuttPutt] Failed to update Lobby 3D avatar:', err);
          }
        }
      } else if (entity.color !== peer.avatarColor) {
        entity.color = peer.avatarColor;
        entity.avatarKey = nextAvatarKey;
        entity.fallbackHeadMat?.color.set(peer.avatarColor);
      }

      if (entity.alias !== peer.alias) {
        entity.alias = peer.alias;
        const tex = createNameplateTexture(peer.alias);
        if (tex) {
          const mat = entity.namePlate.material as THREE.MeshBasicMaterial;
          mat.map?.dispose();
          mat.map = tex;
          mat.needsUpdate = true;
        }
      }

      entity.targetHeadPos.set(
        peer.headPos[0],
        peer.headPos[1],
        peer.headPos[2]
      );
      entity.targetHeadQuat.set(
        peer.headQuat[0],
        peer.headQuat[1],
        peer.headQuat[2],
        peer.headQuat[3]
      );

      if (peer.putterPos && peer.putterQuat) {
        const wasHidden = !entity.hasPutter;
        entity.hasPutter = true;
        entity.targetPutterPos.set(
          peer.putterPos[0],
          peer.putterPos[1],
          peer.putterPos[2]
        );
        entity.targetPutterQuat.set(
          peer.putterQuat[0],
          peer.putterQuat[1],
          peer.putterQuat[2],
          peer.putterQuat[3]
        );
        if (immediate || newlyCreated || wasHidden) {
          entity.putterGroup.position.copy(entity.targetPutterPos);
          entity.putterGroup.quaternion.copy(entity.targetPutterQuat);
        }
      } else {
        entity.hasPutter = false;
      }

      if (immediate || newlyCreated) {
        entity.headPos.copy(entity.targetHeadPos);
        entity.headQuat.copy(entity.targetHeadQuat);
        this.applyPoseToEntity(entity);
      }

      entity.speaking = peer.speaking;
      entity.audioLevel = peer.audioLevel;
      entity.fadingOut = false;
    }

    for (const [id, entity] of this.entities.entries()) {
      if (!activeIds.has(id)) {
        if (immediate) {
          this.group.remove(entity.root);
          this.disposeEntity(entity);
          this.entities.delete(id);
        } else {
          // Smoothly fade departed/finished avatars out instead of popping away abruptly
          entity.fadingOut = true;
          entity.speaking = false;
          entity.audioLevel = 0;
        }
      }
    }
  }

  private createEntity(
    peer: RemoteAvatarInput,
    createThreeAvatar: CreateThreeAvatarFn | null
  ): AvatarEntity {
    const root = new THREE.Group();
    root.name = `avatar:${peer.clientId}`;

    let lobbyAvatar: LobbyThreeAvatarController<THREE.Group> | null = null;
    if (createThreeAvatar) {
      try {
        lobbyAvatar = createThreeAvatar(THREE, peer.avatar ?? null, {
          preferredColor: peer.avatarColor,
          lowPowerMaterial: true,
          scale: LOBBY_AVATAR_SCALE,
        });
        configureLobbyAvatarShadows(lobbyAvatar);
        applyLobbyAvatarAlpha(lobbyAvatar, 1);
        root.add(lobbyAvatar.group);
      } catch (err) {
        console.warn(
          '[PuttPutt] Falling back to low-poly avatar (Lobby createThreeAvatar failed):',
          err
        );
        lobbyAvatar = null;
      }
    }

    let fallbackHeadGroup: THREE.Group | null = null;
    let fallbackBodyMesh: THREE.Mesh | null = null;
    let fallbackHeadMat: THREE.MeshLambertMaterial | null = null;
    const fallbackFadeMaterials: Array<THREE.Material & { opacity: number }> =
      [];

    if (!lobbyAvatar) {
      fallbackHeadGroup = new THREE.Group();
      fallbackHeadMat = new THREE.MeshLambertMaterial({
        color: peer.avatarColor,
        flatShading: true,
        transparent: true,
      });
      const head = new THREE.Mesh(
        new THREE.IcosahedronGeometry(0.16, 1),
        fallbackHeadMat
      );
      head.castShadow = true;
      fallbackHeadGroup.add(head);

      // Visor indicating look direction (-Z forward)
      const visorMat = new THREE.MeshLambertMaterial({
        color: 0x0f172a,
        flatShading: true,
        transparent: true,
      });
      const visor = new THREE.Mesh(
        new THREE.BoxGeometry(0.22, 0.08, 0.08),
        visorMat
      );
      visor.position.set(0, 0.02, -0.13);
      fallbackHeadGroup.add(visor);

      fallbackHeadGroup.position.set(
        peer.headPos[0],
        peer.headPos[1],
        peer.headPos[2]
      );
      root.add(fallbackHeadGroup);

      // Stylized floating torso directly below head
      fallbackBodyMesh = new THREE.Mesh(
        new THREE.ConeGeometry(0.22, 0.52, 7),
        fallbackHeadMat
      );
      fallbackBodyMesh.position.set(
        peer.headPos[0],
        peer.headPos[1] - 0.44,
        peer.headPos[2]
      );
      fallbackBodyMesh.castShadow = true;
      root.add(fallbackBodyMesh);

      fallbackFadeMaterials.push(fallbackHeadMat, visorMat);
    }

    // Spatial-voice speaking halo (world-horizontal directly above head)
    const ringGeo = new THREE.RingGeometry(0.21, 0.27, 18);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x4ade80,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.9,
    });
    const speakingRing = new THREE.Mesh(ringGeo, ringMat);
    speakingRing.position.set(
      peer.headPos[0],
      peer.headPos[1] + (lobbyAvatar ? 0.32 : 0.22),
      peer.headPos[2]
    );
    speakingRing.visible = false;
    root.add(speakingRing);

    // Floating world-vertical nameplate (cylindrical Y-only billboard so it NEVER
    // tilts or rolls when either player rotates or pitches their head in VR!)
    const tex = createNameplateTexture(peer.alias);
    const plateGeo = new THREE.PlaneGeometry(0.95, 0.24);
    const plateMat = new THREE.MeshBasicMaterial({
      ...(tex ? { map: tex } : {}),
      transparent: true,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const namePlate = new THREE.Mesh(plateGeo, plateMat);
    namePlate.position.set(
      peer.headPos[0],
      peer.headPos[1] + (lobbyAvatar ? 0.48 : 0.38),
      peer.headPos[2]
    );
    namePlate.renderOrder = 20;
    root.add(namePlate);

    const putterBuilt = createPutterMesh();
    const putterGroup = putterBuilt.group;
    putterGroup.visible = false;
    root.add(putterGroup);

    const entity: AvatarEntity = {
      clientId: peer.clientId,
      root,
      lobbyAvatar,
      avatarKey: buildAvatarKey(peer.avatar, peer.avatarColor),
      fallbackHeadGroup,
      fallbackBodyMesh,
      fallbackHeadMat,
      fallbackFadeMaterials,
      putterGroup,
      putterMaterials: putterBuilt.materials,
      speakingRing,
      namePlate,
      headPos: new THREE.Vector3(...peer.headPos),
      headQuat: new THREE.Quaternion(...peer.headQuat),
      bodyYaw: Math.PI,
      targetHeadPos: new THREE.Vector3(...peer.headPos),
      targetHeadQuat: new THREE.Quaternion(...peer.headQuat),
      targetPutterPos: new THREE.Vector3(),
      targetPutterQuat: new THREE.Quaternion(),
      hasPutter: false,
      alias: peer.alias,
      color: peer.avatarColor,
      speaking: peer.speaking,
      audioLevel: peer.audioLevel,
      speechPhase: hashClientIdPhase(peer.clientId),
      lastAudioUpdateSec: -1,
      lastAudioLevelSent: 0,
      currentAlpha: 1,
      lastLobbyAlpha: 1,
      fadingOut: false,
    };

    this.applyPoseToEntity(entity);
    return entity;
  }

  private disposeEntity(entity: AvatarEntity): void {
    const plateMat = entity.namePlate.material as THREE.MeshBasicMaterial;
    plateMat.map?.dispose();
    plateMat.dispose();
    entity.namePlate.geometry.dispose();
    (entity.speakingRing.material as THREE.Material).dispose();
    entity.speakingRing.geometry.dispose();
    for (const mat of entity.putterMaterials) {
      mat.dispose();
    }
    if (entity.lobbyAvatar) {
      entity.lobbyAvatar.dispose();
    } else {
      for (const mat of entity.fallbackFadeMaterials) {
        mat.dispose();
      }
    }
  }

  update(
    dt: number,
    elapsedSec: number,
    localHeadPos?: Vec3Tuple,
    fadeMode: AvatarFadeMode = 'putting'
  ): void {
    const lerpAlpha = 1 - Math.exp(-14 * dt);

    for (const [id, entity] of this.entities.entries()) {
      if (entity.fadingOut) {
        entity.currentAlpha = Math.max(0, entity.currentAlpha - dt * 2.5);
        if (entity.currentAlpha <= 0.015) {
          this.group.remove(entity.root);
          this.disposeEntity(entity);
          this.entities.delete(id);
          continue;
        }
        entity.root.visible = true;
        this.applyAlphaToEntity(entity, entity.currentAlpha);
        continue;
      }

      entity.headPos.lerp(entity.targetHeadPos, lerpAlpha);
      entity.headQuat.slerp(entity.targetHeadQuat, lerpAlpha);
      this.applyPoseToEntity(entity);

      const hx = entity.headPos.x;
      const hz = entity.headPos.z;

      // Keep nameplate strictly vertical with respect to world +Y (pure yaw around Y axis)
      if (localHeadPos) {
        const dx = localHeadPos[0] - hx;
        const dz = localHeadPos[2] - hz;
        if (dx * dx + dz * dz > 1e-6) {
          entity.namePlate.rotation.set(0, Math.atan2(dx, dz), 0);
        }
      }

      entity.putterGroup.visible = entity.hasPutter;
      if (entity.hasPutter) {
        entity.putterGroup.position.lerp(entity.targetPutterPos, lerpAlpha);
        entity.putterGroup.quaternion.slerp(entity.targetPutterQuat, lerpAlpha);
      }

      entity.speakingRing.visible = entity.speaking;
      if (entity.speaking) {
        const pulse = 1 + Math.sin(elapsedSec * 10) * 0.12;
        entity.speakingRing.scale.set(pulse, 1, pulse);
      }

      // Drive voice-reactive mouth animation on Lobby 3D avatars (throttled ~10 Hz to avoid GC churn)
      if (entity.lobbyAvatar) {
        const targetVoiceLevel =
          typeof entity.audioLevel === 'number'
            ? Math.max(0, Math.min(1, entity.audioLevel))
            : entity.speaking
              ? 0.3 +
                0.55 *
                  (0.5 +
                    0.5 *
                      Math.sin(elapsedSec * 13.5 + entity.speechPhase) *
                      Math.cos(elapsedSec * 8.2 + entity.speechPhase * 0.5))
              : 0;
        const shouldSendVoice =
          targetVoiceLevel === 0
            ? entity.lastAudioLevelSent > 0
            : elapsedSec - entity.lastAudioUpdateSec >= 0.095 &&
              Math.abs(targetVoiceLevel - entity.lastAudioLevelSent) >= 0.06;
        if (shouldSendVoice) {
          entity.lastAudioUpdateSec = elapsedSec;
          entity.lastAudioLevelSent = targetVoiceLevel;
          entity.lobbyAvatar.setAudioLevel(targetVoiceLevel);
          if (
            typeof entity.lobbyAvatar.setOpacity !== 'function' &&
            entity.currentAlpha < 0.992
          ) {
            applyLobbyAvatarAlpha(entity.lobbyAvatar, entity.currentAlpha);
          }
        }
      }

      // Smoothly fade avatar to opacity 0 when close to the viewer so players never block views
      let targetAlpha = 1;
      if (localHeadPos) {
        const dx = hx - localHeadPos[0];
        const dz = hz - localHeadPos[2];
        const horizDist = Math.hypot(dx, dz);
        targetAlpha = computeAvatarProximityAlpha(horizDist, fadeMode);
      }
      entity.currentAlpha +=
        (targetAlpha - entity.currentAlpha) * Math.min(1, dt * 16);

      if (entity.currentAlpha <= 0.015) {
        entity.root.visible = false;
      } else {
        entity.root.visible = true;
        this.applyAlphaToEntity(entity, entity.currentAlpha);
      }
    }
  }

  getPeerHeadPosition(clientId: string): Vec3Tuple | null {
    const entity = this.entities.get(clientId);
    if (!entity) return null;
    return [entity.headPos.x, entity.headPos.y, entity.headPos.z];
  }

  dispose(): void {
    for (const entity of this.entities.values()) {
      this.group.remove(entity.root);
      this.disposeEntity(entity);
    }
    this.entities.clear();
  }
}
