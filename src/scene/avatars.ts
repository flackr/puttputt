import * as THREE from 'three';
import type { QuatTuple, Vec3Tuple } from '../core/types.ts';

export interface RemoteAvatarInput {
  clientId: string;
  alias: string;
  avatarColor: string;
  headPos: Vec3Tuple;
  headQuat: QuatTuple;
  putterPos?: Vec3Tuple;
  putterQuat?: QuatTuple;
  speaking: boolean;
}

export const AVATAR_FADE_NEAR_M = 1.05;
export const AVATAR_FADE_FAR_M = 3.6;

/**
 * Smoothly fades nearby player avatars to opacity 0 within `AVATAR_FADE_NEAR_M`
 * and keeps them mostly transparent at near putting distances (`1.05 m .. 2.2 m`)
 * so players standing near tees or greens never block your view while putting.
 */
export function computeAvatarProximityAlpha(distanceMeters: number): number {
  if (distanceMeters <= AVATAR_FADE_NEAR_M) return 0;
  if (distanceMeters >= AVATAR_FADE_FAR_M) return 1;
  const u =
    (distanceMeters - AVATAR_FADE_NEAR_M) /
    (AVATAR_FADE_FAR_M - AVATAR_FADE_NEAR_M);
  return u * u * (3 - 2 * u);
}

interface AvatarEntity {
  clientId: string;
  root: THREE.Group;
  headGroup: THREE.Group;
  bodyMesh: THREE.Mesh;
  putterGroup: THREE.Group;
  speakingRing: THREE.Mesh;
  namePlate: THREE.Mesh;
  headMat: THREE.MeshLambertMaterial;
  fadeMaterials: Array<THREE.Material & { opacity: number }>;
  targetHeadPos: THREE.Vector3;
  targetHeadQuat: THREE.Quaternion;
  targetPutterPos: THREE.Vector3;
  targetPutterQuat: THREE.Quaternion;
  hasPutter: boolean;
  alias: string;
  color: string;
  speaking: boolean;
  currentAlpha: number;
  fadingOut: boolean;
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
 * Renders and smoothly interpolates stylized low-poly multiplayer avatars
 * (head/visor, torso, putter, nameplate, and spatial-voice speaking halo).
 */
export class AvatarManager {
  readonly group = new THREE.Group();
  private readonly entities = new Map<string, AvatarEntity>();

  constructor() {
    this.group.name = 'multiplayer-avatars';
  }

  syncPeers(peers: RemoteAvatarInput[], immediate = false): void {
    const activeIds = new Set<string>();

    for (const peer of peers) {
      activeIds.add(peer.clientId);
      let entity = this.entities.get(peer.clientId);
      let newlyCreated = false;

      if (!entity) {
        entity = this.createEntity(peer);
        this.entities.set(peer.clientId, entity);
        this.group.add(entity.root);
        newlyCreated = true;
      }

      if (entity.color !== peer.avatarColor) {
        entity.color = peer.avatarColor;
        entity.headMat.color.set(peer.avatarColor);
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
        entity.headGroup.position.copy(entity.targetHeadPos);
        entity.headGroup.quaternion.copy(entity.targetHeadQuat);
      }

      entity.speaking = peer.speaking;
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
        }
      }
    }
  }

  private createEntity(peer: RemoteAvatarInput): AvatarEntity {
    const root = new THREE.Group();
    root.name = `avatar:${peer.clientId}`;

    const headGroup = new THREE.Group();
    const headMat = new THREE.MeshLambertMaterial({
      color: peer.avatarColor,
      flatShading: true,
      transparent: true,
    });
    const head = new THREE.Mesh(new THREE.IcosahedronGeometry(0.16, 1), headMat);
    head.castShadow = true;
    headGroup.add(head);

    // Visor indicating look direction (-Z forward)
    const visorMat = new THREE.MeshLambertMaterial({
      color: 0x0f172a,
      flatShading: true,
      transparent: true,
    });
    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.08, 0.08), visorMat);
    visor.position.set(0, 0.02, -0.13);
    headGroup.add(visor);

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
    speakingRing.position.set(peer.headPos[0], peer.headPos[1] + 0.22, peer.headPos[2]);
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
    namePlate.position.set(peer.headPos[0], peer.headPos[1] + 0.38, peer.headPos[2]);
    namePlate.renderOrder = 20;
    root.add(namePlate);

    headGroup.position.set(peer.headPos[0], peer.headPos[1], peer.headPos[2]);
    root.add(headGroup);

    // Stylized floating torso directly below head
    const bodyMesh = new THREE.Mesh(
      new THREE.ConeGeometry(0.22, 0.52, 7),
      headMat
    );
    bodyMesh.position.set(
      peer.headPos[0],
      peer.headPos[1] - 0.44,
      peer.headPos[2]
    );
    bodyMesh.castShadow = true;
    root.add(bodyMesh);

    const putterBuilt = createPutterMesh();
    const putterGroup = putterBuilt.group;
    putterGroup.visible = false;
    root.add(putterGroup);

    const fadeMaterials: Array<THREE.Material & { opacity: number }> = [
      headMat,
      visorMat,
      ringMat,
      plateMat,
      ...putterBuilt.materials,
    ];

    return {
      clientId: peer.clientId,
      root,
      headGroup,
      bodyMesh,
      putterGroup,
      speakingRing,
      namePlate,
      headMat,
      fadeMaterials,
      targetHeadPos: new THREE.Vector3(...peer.headPos),
      targetHeadQuat: new THREE.Quaternion(...peer.headQuat),
      targetPutterPos: new THREE.Vector3(),
      targetPutterQuat: new THREE.Quaternion(),
      hasPutter: false,
      alias: peer.alias,
      color: peer.avatarColor,
      speaking: peer.speaking,
      currentAlpha: 1,
      fadingOut: false,
    };
  }

  private disposeEntity(entity: AvatarEntity): void {
    const plateMat = entity.namePlate.material as THREE.MeshBasicMaterial;
    plateMat.map?.dispose();
    entity.namePlate.geometry.dispose();
    entity.speakingRing.geometry.dispose();
    for (const mat of entity.fadeMaterials) {
      mat.dispose();
    }
  }

  update(dt: number, elapsedSec: number, localHeadPos?: Vec3Tuple): void {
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
        for (const mat of entity.fadeMaterials) {
          mat.opacity =
            mat === entity.speakingRing.material
              ? entity.currentAlpha * 0.9
              : entity.currentAlpha;
          if (mat !== entity.namePlate.material) {
            mat.depthWrite = false;
          }
        }
        continue;
      }

      entity.headGroup.position.lerp(entity.targetHeadPos, lerpAlpha);
      entity.headGroup.quaternion.slerp(entity.targetHeadQuat, lerpAlpha);

      const hx = entity.headGroup.position.x;
      const hy = entity.headGroup.position.y;
      const hz = entity.headGroup.position.z;

      entity.bodyMesh.position.set(hx, hy - 0.44, hz);
      entity.speakingRing.position.set(hx, hy + 0.22, hz);
      entity.namePlate.position.set(hx, hy + 0.38, hz);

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

      // Smoothly fade avatar to opacity 0 when close to the viewer so players never block views
      let targetAlpha = 1;
      if (localHeadPos) {
        const dx = hx - localHeadPos[0];
        const dz = hz - localHeadPos[2];
        const horizDist = Math.hypot(dx, dz);
        targetAlpha = computeAvatarProximityAlpha(horizDist);
      }
      entity.currentAlpha +=
        (targetAlpha - entity.currentAlpha) * Math.min(1, dt * 16);

      if (entity.currentAlpha <= 0.015) {
        entity.root.visible = false;
      } else {
        entity.root.visible = true;
        const writeDepth = entity.currentAlpha > 0.78;
        for (const mat of entity.fadeMaterials) {
          mat.opacity =
            mat === entity.speakingRing.material
              ? entity.currentAlpha * 0.9
              : entity.currentAlpha;
          if (mat !== entity.namePlate.material) {
            mat.depthWrite = writeDepth;
          }
        }
      }
    }
  }

  getPeerHeadPosition(clientId: string): Vec3Tuple | null {
    const entity = this.entities.get(clientId);
    if (!entity) return null;
    return [
      entity.headGroup.position.x,
      entity.headGroup.position.y,
      entity.headGroup.position.z,
    ];
  }

  dispose(): void {
    for (const entity of this.entities.values()) {
      this.group.remove(entity.root);
      this.disposeEntity(entity);
    }
    this.entities.clear();
  }
}
