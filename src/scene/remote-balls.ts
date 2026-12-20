import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  CommittedBallState,
  RoomPlayerProfile,
  TransientBallState,
} from '../multiplayer/state-sync.ts';
import { BALL_RADIUS } from '../physics/constants.ts';

interface RemoteBallVisual {
  clientId: string;
  group: THREE.Group;
  ballMesh: THREE.Mesh;
  ballMat: THREE.MeshPhongMaterial;
  shadowMesh: THREE.Mesh;
  ringMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  currentPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  targetVel: THREE.Vector3;
  lastServerT: number;
  moving: boolean;
  sunk: boolean;
  colorHex: string;
}

/**
 * Renders every remote multiplayer peer's golf ball on the active hole (including
 * the 3D Clubhouse practice green!) with smooth velocity-blended interpolation,
 * realistic rolling rotation, grounded contact shadow, and active-turn halo.
 *
 * Uses shared geometry & reusable scratch vectors for zero per-frame allocations.
 */
export class RemoteBallManager {
  readonly group = new THREE.Group();
  private readonly visuals = new Map<string, RemoteBallVisual>();
  private readonly sharedBallGeo: THREE.IcosahedronGeometry;
  private readonly sharedShadowGeo: THREE.CircleGeometry;
  private readonly sharedShadowMat: THREE.MeshBasicMaterial;
  private readonly sharedRingGeo: THREE.RingGeometry;

  private readonly scratchAxis = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchPrev = new THREE.Vector3();
  private readonly activeIds = new Set<string>();

  constructor() {
    this.group.name = 'remote-balls';
    this.sharedBallGeo = new THREE.IcosahedronGeometry(BALL_RADIUS, 2);
    this.sharedShadowGeo = new THREE.CircleGeometry(BALL_RADIUS * 1.18, 12);
    this.sharedShadowGeo.rotateX(-Math.PI / 2);
    this.sharedShadowMat = new THREE.MeshBasicMaterial({
      color: 0x06150e,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
    });
    this.sharedRingGeo = new THREE.RingGeometry(
      BALL_RADIUS * 1.45,
      BALL_RADIUS * 2.1,
      16
    );
    this.sharedRingGeo.rotateX(-Math.PI / 2);
  }

  private getOrCreate(
    clientId: string,
    colorHex: string,
    initialPos: Vec3Tuple
  ): RemoteBallVisual {
    const existing = this.visuals.get(clientId);
    if (existing) {
      if (existing.colorHex !== colorHex) {
        existing.colorHex = colorHex;
        existing.ballMat.color.set(colorHex);
        existing.ringMat.color.set(colorHex);
      }
      return existing;
    }

    const g = new THREE.Group();
    g.name = `remote-ball:${clientId}`;

    const ballMat = new THREE.MeshPhongMaterial({
      color: colorHex,
      shininess: 48,
      specular: 0x666666,
    });
    const ballMesh = new THREE.Mesh(this.sharedBallGeo, ballMat);
    ballMesh.castShadow = true;
    ballMesh.receiveShadow = true;
    g.add(ballMesh);

    const shadowMesh = new THREE.Mesh(
      this.sharedShadowGeo,
      this.sharedShadowMat
    );
    g.add(shadowMesh);

    // Subtle colored ground ring highlights remote peer balls (and pulses when it's their turn!)
    const ringMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
    });
    const ringMesh = new THREE.Mesh(this.sharedRingGeo, ringMat);
    g.add(ringMesh);

    this.group.add(g);

    const visual: RemoteBallVisual = {
      clientId,
      group: g,
      ballMesh,
      ballMat,
      shadowMesh,
      ringMesh,
      ringMat,
      currentPos: new THREE.Vector3(initialPos[0], initialPos[1], initialPos[2]),
      targetPos: new THREE.Vector3(initialPos[0], initialPos[1], initialPos[2]),
      targetVel: new THREE.Vector3(0, 0, 0),
      lastServerT: 0,
      moving: false,
      sunk: false,
      colorHex,
    };
    this.visuals.set(clientId, visual);
    return visual;
  }

  /**
   * Updates all remote balls from Lobby `transient.liveBalls` + `ordered.committedBalls`.
   * Returns a read-only map of live remote positions for optional ball-ball physics sync.
   */
  sync(params: {
    localClientId: string;
    activeHoleIndex: number; // -1 for Clubhouse, 0..N-1 for course holes
    activeTurnClientId: string | null;
    players: Readonly<Record<string, RoomPlayerProfile>>;
    liveBalls: Readonly<Record<string, TransientBallState>>;
    committedBalls: Readonly<Record<string, CommittedBallState>>;
    dt: number;
    elapsedSec: number;
  }): void {
    this.activeIds.clear();

    // Collect every remote peer present in liveBalls or committedBalls for the active hole
    for (const [cid, profile] of Object.entries(params.players)) {
      if (cid === params.localClientId) continue;

      const live = params.liveBalls[cid];
      const committed = params.committedBalls[cid];
      const liveMatches = live && live.holeIndex === params.activeHoleIndex;
      const committedMatches =
        committed && committed.holeIndex === params.activeHoleIndex;

      if (!liveMatches && !committedMatches) continue;

      const pos: Vec3Tuple = liveMatches ? live.pos : committed!.position;
      const vel: Vec3Tuple = liveMatches ? live.vel : [0, 0, 0];
      const moving = liveMatches ? live.moving : !committed!.atRest;
      const sunk = liveMatches ? live.sunk : committed!.sunk;
      const color = profile.ballColor || profile.avatarColor || '#38bdf8';

      this.activeIds.add(cid);
      const vis = this.getOrCreate(cid, color, pos);

      if (liveMatches && live.t !== vis.lastServerT) {
        vis.lastServerT = live.t;
        vis.targetPos.set(pos[0], pos[1], pos[2]);
        vis.targetVel.set(vel[0], vel[1], vel[2]);
      } else if (!liveMatches && committedMatches) {
        vis.targetPos.set(pos[0], pos[1], pos[2]);
        vis.targetVel.set(0, 0, 0);
      } else if (moving) {
        // Gentle velocity dead-reckoning between 25 Hz transient packets (damped so it never overshoots)
        vis.targetPos.addScaledVector(vis.targetVel, params.dt * 0.65);
        vis.targetVel.multiplyScalar(Math.exp(-2.0 * params.dt));
      }

      vis.moving = moving;
      vis.sunk = sunk;

      // Snap if teleported/reset to new tee (> 1.5 m jump), otherwise interpolate smoothly
      this.scratchPrev.copy(vis.currentPos);
      const jumpDistSq = vis.currentPos.distanceToSquared(vis.targetPos);
      if (jumpDistSq > 2.25) {
        vis.currentPos.copy(vis.targetPos);
      } else {
        const lerpRate = moving ? 18 : 12;
        vis.currentPos.lerp(vis.targetPos, 1 - Math.exp(-lerpRate * params.dt));
      }

      // Visual rolling spin proportional to horizontal motion
      const dx = vis.currentPos.x - this.scratchPrev.x;
      const dz = vis.currentPos.z - this.scratchPrev.z;
      const moveDist = Math.hypot(dx, dz);
      if (moveDist > 1e-5 && moveDist < 0.8) {
        this.scratchAxis.set(dz / moveDist, 0, -dx / moveDist);
        this.scratchQuat.setFromAxisAngle(
          this.scratchAxis,
          moveDist / BALL_RADIUS
        );
        vis.ballMesh.quaternion.premultiply(this.scratchQuat);
      }

      vis.ballMesh.position.copy(vis.currentPos);
      vis.shadowMesh.visible = !sunk;
      vis.shadowMesh.position.set(
        vis.currentPos.x,
        vis.currentPos.y - BALL_RADIUS + 0.002,
        vis.currentPos.z
      );

      const isActiveTurn = params.activeTurnClientId === cid;
      vis.ringMesh.visible = !sunk;
      vis.ringMesh.position.set(
        vis.currentPos.x,
        vis.currentPos.y - BALL_RADIUS + 0.004,
        vis.currentPos.z
      );
      const pulse = isActiveTurn
        ? 1.15 + 0.2 * Math.sin(params.elapsedSec * 5.0)
        : 1.0;
      vis.ringMesh.scale.set(pulse, 1, pulse);
      vis.ringMat.opacity = isActiveTurn ? 0.78 : 0.35;
    }

    // Remove balls for peers who disconnected or switched holes
    for (const [cid, vis] of this.visuals.entries()) {
      if (!this.activeIds.has(cid)) {
        this.group.remove(vis.group);
        vis.ballMat.dispose();
        vis.ringMat.dispose();
        this.visuals.delete(cid);
      }
    }
  }

  getRemoteBallPositions(): ReadonlyMap<
    string,
    { pos: Vec3Tuple; vel: Vec3Tuple; moving: boolean; sunk: boolean }
  > {
    const out = new Map<
      string,
      { pos: Vec3Tuple; vel: Vec3Tuple; moving: boolean; sunk: boolean }
    >();
    for (const [cid, vis] of this.visuals.entries()) {
      out.set(cid, {
        pos: [vis.currentPos.x, vis.currentPos.y, vis.currentPos.z],
        vel: [vis.targetVel.x, vis.targetVel.y, vis.targetVel.z],
        moving: vis.moving,
        sunk: vis.sunk,
      });
    }
    return out;
  }

  clear(): void {
    for (const vis of this.visuals.values()) {
      this.group.remove(vis.group);
      vis.ballMat.dispose();
      vis.ringMat.dispose();
    }
    this.visuals.clear();
  }

  dispose(): void {
    this.clear();
    this.sharedBallGeo.dispose();
    this.sharedShadowGeo.dispose();
    this.sharedShadowMat.dispose();
    this.sharedRingGeo.dispose();
  }
}
