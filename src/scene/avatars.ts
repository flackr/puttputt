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

interface AvatarEntity {
  clientId: string;
  root: THREE.Group;
  headGroup: THREE.Group;
  bodyMesh: THREE.Mesh;
  putterGroup: THREE.Group;
  speakingRing: THREE.Mesh;
  nameSprite: THREE.Sprite;
  headMat: THREE.MeshLambertMaterial;
  targetHeadPos: THREE.Vector3;
  targetHeadQuat: THREE.Quaternion;
  targetPutterPos: THREE.Vector3;
  targetPutterQuat: THREE.Quaternion;
  hasPutter: boolean;
  alias: string;
  color: string;
  speaking: boolean;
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

function createPutterMesh(): THREE.Group {
  const putter = new THREE.Group();
  const shaftMat = new THREE.MeshLambertMaterial({
    color: 0xdbe4ea,
    flatShading: true,
  });
  const gripMat = new THREE.MeshLambertMaterial({
    color: 0x1e293b,
    flatShading: true,
  });
  const headMat = new THREE.MeshLambertMaterial({
    color: 0x475569,
    flatShading: true,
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

  return putter;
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

  syncPeers(peers: RemoteAvatarInput[]): void {
    const activeIds = new Set<string>();

    for (const peer of peers) {
      activeIds.add(peer.clientId);
      let entity = this.entities.get(peer.clientId);

      if (!entity) {
        entity = this.createEntity(peer);
        this.entities.set(peer.clientId, entity);
        this.group.add(entity.root);
      }

      if (entity.color !== peer.avatarColor) {
        entity.color = peer.avatarColor;
        entity.headMat.color.set(peer.avatarColor);
      }
      if (entity.alias !== peer.alias) {
        entity.alias = peer.alias;
        const tex = createNameplateTexture(peer.alias);
        if (tex) {
          const mat = entity.nameSprite.material as THREE.SpriteMaterial;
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
      } else {
        entity.hasPutter = false;
      }

      entity.speaking = peer.speaking;
    }

    for (const [id, entity] of this.entities.entries()) {
      if (!activeIds.has(id)) {
        this.group.remove(entity.root);
        this.disposeEntity(entity);
        this.entities.delete(id);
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
    });
    const head = new THREE.Mesh(new THREE.IcosahedronGeometry(0.16, 1), headMat);
    head.castShadow = true;
    headGroup.add(head);

    // Visor indicating look direction (-Z forward)
    const visor = new THREE.Mesh(
      new THREE.BoxGeometry(0.22, 0.08, 0.08),
      new THREE.MeshLambertMaterial({
        color: 0x0f172a,
        flatShading: true,
      })
    );
    visor.position.set(0, 0.02, -0.13);
    headGroup.add(visor);

    // Spatial-voice speaking halo
    const ringGeo = new THREE.RingGeometry(0.21, 0.27, 18);
    ringGeo.rotateX(-Math.PI / 2);
    const speakingRing = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: 0x4ade80,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.9,
      })
    );
    speakingRing.position.y = 0.22;
    speakingRing.visible = false;
    headGroup.add(speakingRing);

    // Floating nameplate
    const tex = createNameplateTexture(peer.alias);
    const spriteMat = new THREE.SpriteMaterial({
      map: tex ?? undefined,
      transparent: true,
      depthTest: false,
    });
    const nameSprite = new THREE.Sprite(spriteMat);
    nameSprite.scale.set(0.95, 0.24, 1);
    nameSprite.position.set(0, 0.38, 0);
    headGroup.add(nameSprite);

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

    const putterGroup = createPutterMesh();
    putterGroup.visible = false;
    root.add(putterGroup);

    return {
      clientId: peer.clientId,
      root,
      headGroup,
      bodyMesh,
      putterGroup,
      speakingRing,
      nameSprite,
      headMat,
      targetHeadPos: new THREE.Vector3(...peer.headPos),
      targetHeadQuat: new THREE.Quaternion(...peer.headQuat),
      targetPutterPos: new THREE.Vector3(),
      targetPutterQuat: new THREE.Quaternion(),
      hasPutter: false,
      alias: peer.alias,
      color: peer.avatarColor,
      speaking: peer.speaking,
    };
  }

  private disposeEntity(entity: AvatarEntity): void {
    entity.headMat.dispose();
    const spriteMat = entity.nameSprite.material as THREE.SpriteMaterial;
    spriteMat.map?.dispose();
    spriteMat.dispose();
  }

  update(dt: number, elapsedSec: number): void {
    const lerpAlpha = 1 - Math.exp(-14 * dt);

    for (const entity of this.entities.values()) {
      entity.headGroup.position.lerp(entity.targetHeadPos, lerpAlpha);
      entity.headGroup.quaternion.slerp(entity.targetHeadQuat, lerpAlpha);

      entity.bodyMesh.position.set(
        entity.headGroup.position.x,
        entity.headGroup.position.y - 0.44,
        entity.headGroup.position.z
      );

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
