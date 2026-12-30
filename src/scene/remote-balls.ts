import * as THREE from 'three';
import type {
  DynamicSurfaceMotion,
  GameRoundMode,
  Vec3Tuple,
} from '../core/types.ts';
import { isBallPlacedOnHole } from '../game/match-controller.ts';
import type { SimulatedBallSnapshot } from '../multiplayer/putt-simulator.ts';
import type {
  CommittedBallState,
  RoomPlayerProfile,
} from '../multiplayer/state-sync.ts';
import { BALL_RADIUS } from '../physics/constants.ts';
import { resolveRidingWorldPosition } from '../physics/moving-obstacles.ts';
import {
  createBallDecorationMaterial,
  createBallRollingState,
  normalizeBallDesign,
  stepBallRollingQuaternion,
  updateBallDecorationMaterial,
  type BallDesign,
  type BallRollingState,
  type DecoratedBallMaterial,
} from './ball-decoration.ts';

interface RemoteBallVisual {
  clientId: string;
  group: THREE.Group;
  ballMesh: THREE.Mesh;
  ballMat: DecoratedBallMaterial;
  shadowMesh: THREE.Mesh;
  ringMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  currentPos: THREE.Vector3;
  targetPos: THREE.Vector3;
  targetVel: THREE.Vector3;
  rollingState: BallRollingState;
  moving: boolean;
  sunk: boolean;
  designKey: string;
}

/**
 * Renders every remote multiplayer peer's golf ball on the active hole (including
 * the 3D Clubhouse practice green!) directly from local 240 Hz deterministic
 * putt simulation snapshots (`simulatedBalls`) + authoritative `committedBalls`
 * resting states, with realistic rolling rotation, contact shadow, and turn halo.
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
  private readonly scratchPosTuple: Vec3Tuple = [0, 0, 0];
  private readonly scratchVelTuple: Vec3Tuple = [0, 0, 0];
  private readonly scratchRidingPos: Vec3Tuple = [0, 0, 0];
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
    design: BallDesign,
    initialPos: Vec3Tuple
  ): RemoteBallVisual {
    const designKey = `${design.color}|${design.pattern}|${design.secondaryColor}`;
    const existing = this.visuals.get(clientId);
    if (existing) {
      if (existing.designKey !== designKey) {
        existing.designKey = designKey;
        updateBallDecorationMaterial(existing.ballMat, design);
        existing.ringMat.color.set(design.color);
      }
      return existing;
    }

    const g = new THREE.Group();
    g.name = `remote-ball:${clientId}`;

    const ballMat = createBallDecorationMaterial(design);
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
      color: design.color,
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
      rollingState: createBallRollingState(),
      moving: false,
      sunk: false,
      designKey,
    };
    this.visuals.set(clientId, visual);
    return visual;
  }

  /**
   * Updates all remote balls directly from local deterministic `simulatedBalls`
   * (smooth 60–90+ fps with zero network jitter!) and `ordered.committedBalls`.
   */
  sync(params: {
    localClientId: string;
    mode: GameRoundMode;
    activeHoleIndex: number; // -1 for Clubhouse, 0..N-1 for course holes
    activeTurnClientId: string | null;
    holeTeePosition?: Vec3Tuple;
    players: Readonly<Record<string, RoomPlayerProfile>>;
    simulatedBalls: ReadonlyMap<string, SimulatedBallSnapshot>;
    committedBalls: Readonly<Record<string, CommittedBallState>>;
    /** Resolves live moving-surface transforms so resting balls anchored to moving platforms ride smoothly. */
    resolveMotion?: (ownerId: string) => DynamicSurfaceMotion | null;
    dt: number;
    elapsedSec: number;
  }): void {
    this.activeIds.clear();

    for (const [cid, profile] of Object.entries(params.players)) {
      if (cid === params.localClientId) continue;
      if (profile.spectator) continue;

      const sim = params.simulatedBalls.get(cid);
      const committed = params.committedBalls[cid];
      const simMatches = Boolean(sim && sim.holeIndex === params.activeHoleIndex);
      const committedMatches = Boolean(
        committed && committed.holeIndex === params.activeHoleIndex
      );

      if (!simMatches && !committedMatches) continue;

      // Prefer local deterministic simulation whenever the ball is actively moving,
      // OR after it finishes while waiting for the matching authoritative commit!
      // Once the matching authoritative commit arrives (`lastStrokeId === sim.strokeId`),
      // seamlessly settle to `committed`.
      const useSim =
        simMatches &&
        (sim!.moving ||
          !committedMatches ||
          committed!.lastStrokeId !== sim!.strokeId);

      // In Turn-Based mode, don't place waiting players' balls on the tee until
      // it is their turn (or they have taken a stroke) so opening putts don't
      // collide with stacked balls on the tee!
      const placed = isBallPlacedOnHole({
        mode: params.mode,
        holeIndex: params.activeHoleIndex,
        clientId: cid,
        activeTurnClientId: params.activeTurnClientId,
        strokeCount: committedMatches ? committed!.strokeCount : 0,
        lastStrokeId: committedMatches ? committed!.lastStrokeId : null,
        sunk: useSim ? sim!.sunk : committed!.sunk,
        moving: useSim ? sim!.moving : false,
        offCourseUntilTurn: useSim
          ? Boolean(sim!.offCourse)
          : Boolean(committed?.offCourseUntilTurn),
        hitStrokeCap: !useSim && Boolean(committed?.hitStrokeCap),
      });
      if (!placed) continue;

      const onInitialTee =
        !useSim &&
        committedMatches &&
        committed!.strokeCount === 0 &&
        !committed!.lastStrokeId &&
        committed!.atRest &&
        !committed!.sunk &&
        Boolean(params.holeTeePosition);

      const ridingCommitted =
        !useSim &&
        !onInitialTee &&
        Boolean(committed?.ridingOwnerId && committed?.ridingLocalPos);
      const ridingSim =
        useSim &&
        !sim!.moving &&
        Boolean(sim!.ridingOwnerId && sim!.ridingLocalPos);
      const isRidingPlatform = ridingCommitted || ridingSim;

      const pos: Vec3Tuple = useSim
        ? ridingSim && params.resolveMotion
          ? resolveRidingWorldPosition(
              sim!,
              params.resolveMotion,
              this.scratchRidingPos
            )
          : sim!.position
        : onInitialTee
          ? [
              params.holeTeePosition![0],
              params.holeTeePosition![1] + BALL_RADIUS + 0.001,
              params.holeTeePosition![2],
            ]
          : ridingCommitted && params.resolveMotion
            ? resolveRidingWorldPosition(
                committed!,
                params.resolveMotion,
                this.scratchRidingPos
              )
            : committed!.position;
      const vel: Vec3Tuple = useSim ? sim!.velocity : [0, 0, 0];
      const moving = useSim ? sim!.moving : false;
      const sunk = useSim ? sim!.sunk : committed!.sunk;
      const design = normalizeBallDesign({
        ballColor: profile.ballColor || profile.avatarColor || '#38bdf8',
        ballPattern: profile.ballPattern,
        ballSecondaryColor: profile.ballSecondaryColor,
      });

      this.activeIds.add(cid);
      const vis = this.getOrCreate(cid, design, pos);

      vis.targetPos.set(pos[0], pos[1], pos[2]);
      vis.targetVel.set(vel[0], vel[1], vel[2]);
      vis.moving = moving;
      vis.sunk = sunk;

      if (moving || isRidingPlatform) {
        // Direct 1:1 tracking of local 240 Hz physics or rigid moving-platform ride (zero lag!)
        vis.currentPos.copy(vis.targetPos);
      } else {
        const jumpDistSq = vis.currentPos.distanceToSquared(vis.targetPos);
        if (jumpDistSq > 2.25 || jumpDistSq < 1e-8) {
          vis.currentPos.copy(vis.targetPos);
        } else {
          vis.currentPos.lerp(vis.targetPos, 1 - Math.exp(-16 * params.dt));
        }
      }

      // Accurate 3D rolling spin (zero false spin while resting rigidly on a moving platform)
      this.scratchPosTuple[0] = vis.currentPos.x;
      this.scratchPosTuple[1] = vis.currentPos.y;
      this.scratchPosTuple[2] = vis.currentPos.z;
      this.scratchVelTuple[0] = vel[0];
      this.scratchVelTuple[1] = vel[1];
      this.scratchVelTuple[2] = vel[2];
      stepBallRollingQuaternion(
        vis.rollingState,
        vis.ballMesh.quaternion,
        {
          position: this.scratchPosTuple,
          velocity: moving ? this.scratchVelTuple : null,
          grounded: true,
          atRest: !moving,
          ridingPlatform: isRidingPlatform,
          dt: params.dt,
        },
        this.scratchAxis,
        this.scratchQuat
      );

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

  /**
   * Zero-allocation lookup of a single peer's live visual ball position and
   * motion flags for per-frame spectate camera updates.
   */
  readRemoteBallState(
    clientId: string,
    out: { pos: Vec3Tuple; moving: boolean; sunk: boolean }
  ): boolean {
    const vis = this.visuals.get(clientId);
    if (!vis) return false;
    out.pos[0] = vis.currentPos.x;
    out.pos[1] = vis.currentPos.y;
    out.pos[2] = vis.currentPos.z;
    out.moving = vis.moving;
    out.sunk = vis.sunk;
    return true;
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
