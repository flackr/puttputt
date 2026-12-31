import { detExp, detHypot2, detHypot3 } from '../core/det-math.ts';
import type {
  DynamicSurfaceMotion,
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import {
  computeDynamicSurfaceVelocity,
  transformPointByMatrix4,
} from './moving-obstacles.ts';
import {
  BALL_OVERLAP_IGNORE_EPS,
  BALL_SEPARATION_EPS,
  makeBallPairKey,
  resolveSweptBallPairCollision,
  sweepSphereAgainstSphere,
  type BallCollisionPairEvent,
} from './ball-collision.ts';
import {
  closestPointOnTriangle,
  interpolateTriangleSmoothNormal,
  TriangleBVH,
} from './bvh.ts';
import {
  BALL_RADIUS,
  CUP_DEPTH,
  CUP_RADIUS,
  GRAVITY,
  MAX_BALL_SPEED,
  SLEEP_DURATION_SEC,
  SLEEP_SPEED_THRESHOLD,
  SLOW_SETTLE_DURATION_SEC,
  SLOW_SETTLE_SPEED_THRESHOLD,
  SURFACE_PHYSICS,
  computeEffectiveRollingFriction,
} from './constants.ts';
import {
  resolvePutterImpact,
  type PutterHeadState,
} from './putter-impact.ts';
import {
  sweepSphereAgainstTriangle,
  type SweptHit,
} from './swept-collision.ts';

export interface PhysicsCupTarget {
  id: string;
  position: Vec3Tuple;
  normal: Vec3Tuple;
}

export interface BallState {
  id: string;
  /** Optional canonical multiplayer owner ID (for identical 3-way collision ordering across peers) */
  ownerId?: string;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  lastSafePosition: Vec3Tuple;
  /**
   * Stack of prior safe resting positions before each settled shot (oldest -> newest).
   * Allows manual Reset (+1) to step back to the lie before the previous putt if the
   * current resting position is unplayable, while disabling reset on the initial tee.
   */
  previousSafePositions: Vec3Tuple[];
  /**
   * True once the player has paid a +1 stroke penalty for a manual reset since
   * their last putt; further manual resets before putting again cost 0 strokes
   * so they can step back to any earlier lie (including all the way to the tee).
   */
  resetPenaltyPaid?: boolean;
  atRest: boolean;
  sunk: boolean;
  /** True while inside the recessed cup opening so balls in the hole never block new balls */
  inCup: boolean;
  /** False when a Turn-Based player hasn't placed their ball on the tee yet */
  inPlay: boolean;
  /** True while placed on the tee until the ball clears the tee bounding sphere (2*R + eps) */
  teeGhost: boolean;
  /** True after a Turn-Based OOB so the ball stays off the course until the player's next turn */
  oobOffCourse: boolean;
  sunkCupId: string | null;
  grounded: boolean;
  groundNormal: Vec3Tuple;
  groundMaterial: SurfaceMaterialId;
  /** True when currently resting on an off-course structure (e.g. walkway, boulder, rough) */
  groundOffCourse?: boolean;
  sleepTimer: number;
  slowSettleTimer: number;
  cupSettleTimer: number;
  /** Displacement anchor & timer for catching balls wedged in steep cliff crevices (even when !grounded) */
  stuckAnchorPos: Vec3Tuple;
  stuckTimer: number;
  /** True when currently submerged/floating in a pond or flowing river */
  inWater: boolean;
  /** Accumulated rest/stalled time in water before triggering water OOB */
  waterRestTimer: number;
  /** Accumulated continuous time floating/drifting in water before automatic water OOB */
  waterDriftTimer: number;
  /** Active liquid when ball is physically sinking below water or lava prior to OOB reset */
  sinkingLiquid: 'water' | 'lava' | null;
  /** World Y of the liquid surface the ball is sinking beneath */
  sinkSurfaceY: number;
  /** Elapsed sinking duration (sec) inside `sinkingLiquid` */
  sinkTimer: number;
  /** Brief cooldown preventing duplicate splash events on the same water contact */
  splashCooldown: number;
  /** Moving surface ownerId this resting ball is anchored to (null on static ground or while rolling) */
  ridingOwnerId: string | null;
  /** Ball center position in the riding surface's local coordinates */
  ridingLocalPos: Vec3Tuple;
  /** Surface normal in the riding surface's local coordinates (for tilt wake-up) */
  ridingLocalNormal: Vec3Tuple;
  /** Moving surface ownerId for `lastSafePosition` so OOB resets follow a moving platform */
  lastSafeRidingOwnerId: string | null;
  /** `lastSafePosition` stored in the moving platform's local coordinates */
  lastSafeRidingLocalPos: Vec3Tuple;
  /** Cumulative active boost duration (sec) used during the current shot; fades to 0% so balls always settle */
  boostTimeUsed: number;
  strikeCooldown: number;
  rimSoundCooldown: number;
  strokes: number;
}

export type PhysicsEvent =
  | { type: 'putt'; ballId: string; speed: number; sweetSpot: number }
  | {
      type: 'bounce';
      ballId: string;
      speed: number;
      material: SurfaceMaterialId;
    }
  | { type: 'rim'; ballId: string; cupId: string; speed: number }
  | { type: 'sunk'; ballId: string; cupId: string; strokes: number }
  | {
      type: 'oob';
      ballId: string;
      reason: 'fall' | 'water' | 'lava' | 'hazard' | 'off_green' | 'manual';
      penaltyStrokes?: number;
    }
  | { type: 'rest'; ballId: string; position: Vec3Tuple }
  | { type: 'ball_hit'; pair: BallCollisionPairEvent }
  | {
      type: 'water_splash';
      ballId: string;
      position: Vec3Tuple;
      intensity: number;
      skimmed: boolean;
      material?: 'water' | 'lava';
    };

export interface BallSnapshot {
  id: string;
  ownerId?: string;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  lastSafePosition: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  inCup: boolean;
  inPlay: boolean;
  teeGhost: boolean;
  oobOffCourse: boolean;
  sunkCupId: string | null;
  grounded: boolean;
  groundNormal: Vec3Tuple;
  groundMaterial: SurfaceMaterialId;
  groundOffCourse: boolean;
  sleepTimer: number;
  slowSettleTimer: number;
  cupSettleTimer: number;
  stuckAnchorPos: Vec3Tuple;
  stuckTimer: number;
  inWater: boolean;
  waterRestTimer: number;
  waterDriftTimer: number;
  sinkingLiquid: 'water' | 'lava' | null;
  sinkSurfaceY: number;
  sinkTimer: number;
  splashCooldown: number;
  ridingOwnerId: string | null;
  ridingLocalPos: Vec3Tuple;
  ridingLocalNormal: Vec3Tuple;
  lastSafeRidingOwnerId: string | null;
  lastSafeRidingLocalPos: Vec3Tuple;
  boostTimeUsed: number;
  strikeCooldown: number;
  rimSoundCooldown: number;
  strokes: number;
}

export interface PhysicsWorldSnapshot {
  balls: BallSnapshot[];
  ignoredCollisionPairs: string[];
}

export interface PhysicsWorldConfig {
  triangles: readonly PhysicsTriangle[];
  /** Optional pre-built read-only BVH to share across isolated remote simulations with zero rebuild cost */
  bvh?: TriangleBVH;
  cups: readonly PhysicsCupTarget[];
  oobMinY: number;
  waterLevel?: number;
  /** Optional per-hole gravity acceleration in m/s² (defaults to Earth `GRAVITY = 9.81`) */
  gravity?: number;
  ballCollisions?: boolean;
  /** Optional tee surface position (Simultaneous + Collisions): balls placed/reset on the tee ignore ball collisions until they clear `2 * BALL_RADIUS + eps` from the tee */
  teeClearZonePosition?: Vec3Tuple | null;
  /** When true (Turn-Based course holes), knocked-out balls stay off the course until their next turn */
  keepOobBallsOffCourse?: boolean;
  /** When true (default), coming to rest off playable green surfaces resets ball onto the green. */
  resetWhenStoppedOffGreen?: boolean;
}

interface BallStepAcc {
  prevPosX: number;
  prevPosY: number;
  prevPosZ: number;
  bestGroundPriority: number;
  bestGroundNy: number;
  groundCustomFriction: number | undefined;
  groundMotion: DynamicSurfaceMotion | undefined;
  groundVelX: number;
  groundVelY: number;
  groundVelZ: number;
  maxBounceSpeed: number;
  bounceMaterial: SurfaceMaterialId;
  hitHazard: boolean;
  hitWaterHazard: boolean;
  hitLavaHazard: boolean;
  hitDynamicObstacle: boolean;
  hitDynamicSideObstacle: boolean;
  touchedWater: boolean;
  waterFlowX: number;
  waterFlowY: number;
  waterFlowZ: number;
  waterFlowSpeedSq: number;
  skimmedThisStep: boolean;
}

function createBallStepAcc(): BallStepAcc {
  return {
    prevPosX: 0,
    prevPosY: 0,
    prevPosZ: 0,
    bestGroundPriority: -1,
    bestGroundNy: 0,
    groundCustomFriction: undefined,
    groundMotion: undefined,
    groundVelX: 0,
    groundVelY: 0,
    groundVelZ: 0,
    maxBounceSpeed: 0,
    bounceMaterial: 'fairway',
    hitHazard: false,
    hitWaterHazard: false,
    hitLavaHazard: false,
    hitDynamicObstacle: false,
    hitDynamicSideObstacle: false,
    touchedWater: false,
    waterFlowX: 0,
    waterFlowY: 0,
    waterFlowZ: 0,
    waterFlowSpeedSq: -1,
    skimmedThisStep: false,
  };
}

function isPlayableGreenMaterial(material: SurfaceMaterialId): boolean {
  return (
    material === 'fairway' ||
    material === 'sand' ||
    material === 'ice' ||
    material === 'boost'
  );
}

/**
 * Deterministic 240 Hz 3D mini-golf physics world with continuous swept
 * sphere-triangle collision detection (TOI along motion ray) so high-speed
 * balls reflect accurately at the exact impact point and never tunnel through walls.
 * Runs headlessly in Node/Jest without DOM or WebGL.
 */
export class PhysicsWorld {
  private readonly bvh: TriangleBVH;
  private dynamicTriangles: readonly PhysicsTriangle[] = [];
  private readonly dynamicGroups: Array<{
    motion?: DynamicSurfaceMotion;
    start: number;
    end: number;
  }> = [];
  private readonly dynamicCandidateIndices: number[] = [];
  private readonly dynamicMotionById = new Map<string, DynamicSurfaceMotion>();
  private readonly scratchSurfaceVel: Vec3Tuple = [0, 0, 0];
  private readonly scratchRidingPos: Vec3Tuple = [0, 0, 0];
  private readonly cups: readonly PhysicsCupTarget[];
  private readonly oobMinY: number;
  private readonly waterLevel: number | undefined;
  private gravity: number;
  private readonly resetWhenStoppedOffGreen: boolean;
  ballCollisions: boolean;
  private teeBallCenter: Vec3Tuple | null = null;
  keepOobBallsOffCourse: boolean;
  /** Suppresses emitting physics events during silent rollback re-simulation */
  suppressEvents = false;

  private readonly balls = new Map<string, BallState>();
  private readonly candidateIndices: number[] = [];
  private readonly scratchClosest: Vec3Tuple = [0, 0, 0];
  private readonly scratchSmoothNormal: Vec3Tuple = [0, 1, 0];
  private readonly scratchHit: SweptHit = {
    t: 1,
    triIndex: -1,
    normalX: 0,
    normalY: 1,
    normalZ: 0,
    contactX: 0,
    contactY: 0,
    contactZ: 0,
  };
  private readonly scratchCollisionEvents: BallCollisionPairEvent[] = [];
  private readonly scratchBallList: BallState[] = [];
  private readonly scratchStepAccs: BallStepAcc[] = [];
  private readonly ignoredCollisionPairs = new Set<string>();
  private readonly eventListeners = new Set<(ev: PhysicsEvent) => void>();

  constructor(config: PhysicsWorldConfig) {
    this.bvh = config.bvh ?? new TriangleBVH(config.triangles);
    this.cups = config.cups;
    this.oobMinY = config.oobMinY;
    this.waterLevel = config.waterLevel;
    this.gravity =
      typeof config.gravity === 'number' && Number.isFinite(config.gravity)
        ? Math.max(0.5, Math.min(40, config.gravity))
        : GRAVITY;
    this.ballCollisions = Boolean(config.ballCollisions);
    this.setTeeClearZone(config.teeClearZonePosition ?? null);
    this.keepOobBallsOffCourse = Boolean(config.keepOobBallsOffCourse);
    this.resetWhenStoppedOffGreen = config.resetWhenStoppedOffGreen ?? true;
  }

  getGravity(): number {
    return this.gravity;
  }

  setGravity(gravity: number): void {
    if (Number.isFinite(gravity)) {
      this.gravity = Math.max(0.5, Math.min(40, gravity));
    }
  }

  /**
   * Configures the tee clearance zone (surface position). When non-null, any ball
   * spawned, placed, or OOB-reset intersecting a ball on the tee position stays
   * non-collidable with other balls (`teeGhost = true`) until it moves clear of
   * `2 * BALL_RADIUS + BALL_SEPARATION_EPS` from the tee center.
   */
  setTeeClearZone(teeSurfacePos: Vec3Tuple | null): void {
    if (!teeSurfacePos) {
      this.teeBallCenter = null;
      for (const b of this.balls.values()) {
        b.teeGhost = false;
      }
      return;
    }
    this.teeBallCenter = [
      teeSurfacePos[0],
      teeSurfacePos[1] + BALL_RADIUS + 0.001,
      teeSurfacePos[2],
    ];
    for (const b of this.balls.values()) {
      b.teeGhost = this.isIntersectingTee(b.position);
    }
  }

  private isIntersectingTee(pos: Vec3Tuple): boolean {
    if (!this.teeBallCenter) return false;
    const dx = pos[0] - this.teeBallCenter[0];
    const dy = pos[1] - this.teeBallCenter[1];
    const dz = pos[2] - this.teeBallCenter[2];
    const clearDist = BALL_RADIUS * 2 + BALL_SEPARATION_EPS;
    return dx * dx + dy * dy + dz * dz < clearDist * clearDist;
  }

  getBVH(): TriangleBVH {
    return this.bvh;
  }

  onEvent(listener: (ev: PhysicsEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emit(ev: PhysicsEvent): void {
    if (this.suppressEvents) return;
    for (const listener of this.eventListeners) {
      listener(ev);
    }
  }

  captureSnapshot(): PhysicsWorldSnapshot {
    const balls: BallSnapshot[] = [];
    for (const b of this.balls.values()) {
      balls.push({
        id: b.id,
        ownerId: b.ownerId,
        position: [b.position[0], b.position[1], b.position[2]],
        velocity: [b.velocity[0], b.velocity[1], b.velocity[2]],
        lastSafePosition: [
          b.lastSafePosition[0],
          b.lastSafePosition[1],
          b.lastSafePosition[2],
        ],
        atRest: b.atRest,
        sunk: b.sunk,
        inCup: b.inCup,
        inPlay: b.inPlay,
        teeGhost: b.teeGhost,
        oobOffCourse: b.oobOffCourse,
        sunkCupId: b.sunkCupId,
        grounded: b.grounded,
        groundNormal: [
          b.groundNormal[0],
          b.groundNormal[1],
          b.groundNormal[2],
        ],
        groundMaterial: b.groundMaterial,
        groundOffCourse: Boolean(b.groundOffCourse),
        sleepTimer: b.sleepTimer,
        slowSettleTimer: b.slowSettleTimer,
        cupSettleTimer: b.cupSettleTimer,
        stuckAnchorPos: [
          b.stuckAnchorPos[0],
          b.stuckAnchorPos[1],
          b.stuckAnchorPos[2],
        ],
        stuckTimer: b.stuckTimer,
        inWater: b.inWater,
        waterRestTimer: b.waterRestTimer,
        waterDriftTimer: b.waterDriftTimer,
        sinkingLiquid: b.sinkingLiquid,
        sinkSurfaceY: b.sinkSurfaceY,
        sinkTimer: b.sinkTimer,
        splashCooldown: b.splashCooldown,
        ridingOwnerId: b.ridingOwnerId,
        ridingLocalPos: [
          b.ridingLocalPos[0],
          b.ridingLocalPos[1],
          b.ridingLocalPos[2],
        ],
        ridingLocalNormal: [
          b.ridingLocalNormal[0],
          b.ridingLocalNormal[1],
          b.ridingLocalNormal[2],
        ],
        lastSafeRidingOwnerId: b.lastSafeRidingOwnerId,
        lastSafeRidingLocalPos: [
          b.lastSafeRidingLocalPos[0],
          b.lastSafeRidingLocalPos[1],
          b.lastSafeRidingLocalPos[2],
        ],
        boostTimeUsed: b.boostTimeUsed,
        strikeCooldown: b.strikeCooldown,
        rimSoundCooldown: b.rimSoundCooldown,
        strokes: b.strokes,
      });
    }
    return {
      balls,
      ignoredCollisionPairs: Array.from(this.ignoredCollisionPairs),
    };
  }

  restoreSnapshot(snap: PhysicsWorldSnapshot): void {
    const keepIds = new Set<string>();
    for (const sb of snap.balls) {
      keepIds.add(sb.id);
      let b = this.balls.get(sb.id);
      if (!b) {
        b = this.spawnBall(sb.id, [
          sb.position[0],
          sb.position[1] - BALL_RADIUS - 0.001,
          sb.position[2],
        ]);
      }
      b.ownerId = sb.ownerId;
      b.position[0] = sb.position[0];
      b.position[1] = sb.position[1];
      b.position[2] = sb.position[2];
      b.velocity[0] = sb.velocity[0];
      b.velocity[1] = sb.velocity[1];
      b.velocity[2] = sb.velocity[2];
      b.lastSafePosition[0] = sb.lastSafePosition[0];
      b.lastSafePosition[1] = sb.lastSafePosition[1];
      b.lastSafePosition[2] = sb.lastSafePosition[2];
      b.atRest = sb.atRest;
      b.sunk = sb.sunk;
      b.inCup = sb.inCup;
      b.inPlay = sb.inPlay;
      b.teeGhost = sb.teeGhost;
      b.oobOffCourse = sb.oobOffCourse;
      b.sunkCupId = sb.sunkCupId;
      b.grounded = sb.grounded;
      b.groundNormal[0] = sb.groundNormal[0];
      b.groundNormal[1] = sb.groundNormal[1];
      b.groundNormal[2] = sb.groundNormal[2];
      b.groundMaterial = sb.groundMaterial;
      b.groundOffCourse = sb.groundOffCourse;
      b.sleepTimer = sb.sleepTimer;
      b.slowSettleTimer = sb.slowSettleTimer;
      b.cupSettleTimer = sb.cupSettleTimer;
      b.stuckAnchorPos[0] = sb.stuckAnchorPos[0];
      b.stuckAnchorPos[1] = sb.stuckAnchorPos[1];
      b.stuckAnchorPos[2] = sb.stuckAnchorPos[2];
      b.stuckTimer = sb.stuckTimer;
      b.inWater = sb.inWater;
      b.waterRestTimer = sb.waterRestTimer;
      b.waterDriftTimer = sb.waterDriftTimer;
      b.sinkingLiquid = sb.sinkingLiquid;
      b.sinkSurfaceY = sb.sinkSurfaceY;
      b.sinkTimer = sb.sinkTimer;
      b.splashCooldown = sb.splashCooldown;
      b.ridingOwnerId = sb.ridingOwnerId;
      b.ridingLocalPos[0] = sb.ridingLocalPos[0];
      b.ridingLocalPos[1] = sb.ridingLocalPos[1];
      b.ridingLocalPos[2] = sb.ridingLocalPos[2];
      b.ridingLocalNormal[0] = sb.ridingLocalNormal[0];
      b.ridingLocalNormal[1] = sb.ridingLocalNormal[1];
      b.ridingLocalNormal[2] = sb.ridingLocalNormal[2];
      b.lastSafeRidingOwnerId = sb.lastSafeRidingOwnerId;
      b.lastSafeRidingLocalPos[0] = sb.lastSafeRidingLocalPos[0];
      b.lastSafeRidingLocalPos[1] = sb.lastSafeRidingLocalPos[1];
      b.lastSafeRidingLocalPos[2] = sb.lastSafeRidingLocalPos[2];
      b.boostTimeUsed = sb.boostTimeUsed;
      b.strikeCooldown = sb.strikeCooldown;
      b.rimSoundCooldown = sb.rimSoundCooldown;
      b.strokes = sb.strokes;
    }
    for (const existingId of Array.from(this.balls.keys())) {
      if (!keepIds.has(existingId)) {
        this.balls.delete(existingId);
      }
    }
    this.ignoredCollisionPairs.clear();
    for (const pair of snap.ignoredCollisionPairs) {
      this.ignoredCollisionPairs.add(pair);
    }
  }

  spawnBall(id: string, teePosition: Vec3Tuple): BallState {
    const startPos: Vec3Tuple = [
      teePosition[0],
      teePosition[1] + BALL_RADIUS + 0.001,
      teePosition[2],
    ];
    const ball: BallState = {
      id,
      position: [...startPos],
      velocity: [0, 0, 0],
      lastSafePosition: [...startPos],
      previousSafePositions: [],
      resetPenaltyPaid: false,
      atRest: true,
      sunk: false,
      inCup: false,
      inPlay: true,
      teeGhost: this.isIntersectingTee(startPos),
      oobOffCourse: false,
      sunkCupId: null,
      grounded: true,
      groundNormal: [0, 1, 0],
      groundMaterial: 'fairway',
      groundOffCourse: false,
      sleepTimer: 0,
      slowSettleTimer: 0,
      cupSettleTimer: 0,
      stuckAnchorPos: [...startPos],
      stuckTimer: 0,
      inWater: false,
      waterRestTimer: 0,
      waterDriftTimer: 0,
      sinkingLiquid: null,
      sinkSurfaceY: 0,
      sinkTimer: 0,
      splashCooldown: 0,
      ridingOwnerId: null,
      ridingLocalPos: [0, 0, 0],
      ridingLocalNormal: [0, 1, 0],
      lastSafeRidingOwnerId: null,
      lastSafeRidingLocalPos: [0, 0, 0],
      boostTimeUsed: 0,
      strikeCooldown: 0,
      rimSoundCooldown: 0,
      strokes: 0,
    };
    this.balls.set(id, ball);
    this.anchorBallToSupportingDynamicSurface(ball);
    return ball;
  }

  resetBall(id: string, position: Vec3Tuple, resetStrokes = false): void {
    const ball = this.balls.get(id);
    if (!ball) {
      this.spawnBall(id, position);
      return;
    }
    ball.position[0] = position[0];
    ball.position[1] = position[1] + BALL_RADIUS + 0.001;
    ball.position[2] = position[2];
    ball.lastSafePosition[0] = ball.position[0];
    ball.lastSafePosition[1] = ball.position[1];
    ball.lastSafePosition[2] = ball.position[2];
    ball.previousSafePositions.length = 0;
    ball.resetPenaltyPaid = false;
    ball.velocity[0] = 0;
    ball.velocity[1] = 0;
    ball.velocity[2] = 0;
    ball.atRest = true;
    ball.sunk = false;
    ball.inCup = false;
    ball.inPlay = true;
    ball.teeGhost = this.isIntersectingTee(ball.position);
    ball.oobOffCourse = false;
    ball.sunkCupId = null;
    ball.grounded = true;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckAnchorPos[0] = ball.position[0];
    ball.stuckAnchorPos[1] = ball.position[1];
    ball.stuckAnchorPos[2] = ball.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.ridingOwnerId = null;
    ball.lastSafeRidingOwnerId = null;
    ball.boostTimeUsed = 0;
    ball.strikeCooldown = 0.2;
    ball.rimSoundCooldown = 0;
    if (resetStrokes) {
      ball.strokes = 0;
    }
    this.anchorBallToSupportingDynamicSurface(ball);
  }

  /**
   * Drops a ball freely from a 3D world position (e.g. VR over-the-shoulder drop)
   * so it falls gently under gravity onto the green below and settles cleanly.
   */
  dropBallFromAir(id: string, dropPosition: Vec3Tuple): void {
    const ball = this.balls.get(id);
    if (!ball) {
      this.spawnBall(id, dropPosition);
      return;
    }
    ball.position[0] = dropPosition[0];
    ball.position[1] = dropPosition[1];
    ball.position[2] = dropPosition[2];
    ball.velocity[0] = 0;
    ball.velocity[1] = -0.15;
    ball.velocity[2] = 0;
    ball.atRest = false;
    ball.sunk = false;
    ball.inCup = false;
    ball.inPlay = true;
    ball.teeGhost = this.isIntersectingTee(ball.position);
    ball.oobOffCourse = false;
    ball.sunkCupId = null;
    ball.grounded = false;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckAnchorPos[0] = ball.position[0];
    ball.stuckAnchorPos[1] = ball.position[1];
    ball.stuckAnchorPos[2] = ball.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.ridingOwnerId = null;
    ball.boostTimeUsed = 0;
    ball.strikeCooldown = 0.25;
    ball.rimSoundCooldown = 0;
  }

  /**
   * Launches a ball from a deterministic multiplayer `PuttEvent` (exact post-impact
   * position, velocity, and lastSafePosition) so every peer reproduces the exact
   * same trajectory and local audio events.
   */
  launchBallFromEvent(
    id: string,
    params: {
      position: Vec3Tuple;
      velocity: Vec3Tuple;
      lastSafePosition: Vec3Tuple;
      strokeCount: number;
      emitPuttEvent?: { speed: number; sweetSpot: number };
    }
  ): BallState {
    let ball = this.balls.get(id);
    if (!ball) {
      ball = this.spawnBall(id, [
        params.position[0],
        params.position[1] - BALL_RADIUS - 0.001,
        params.position[2],
      ]);
    }
    ball.position[0] = params.position[0];
    ball.position[1] = params.position[1];
    ball.position[2] = params.position[2];
    ball.velocity[0] = params.velocity[0];
    ball.velocity[1] = params.velocity[1];
    ball.velocity[2] = params.velocity[2];
    ball.lastSafePosition[0] = params.lastSafePosition[0];
    ball.lastSafePosition[1] = params.lastSafePosition[1];
    ball.lastSafePosition[2] = params.lastSafePosition[2];
    ball.atRest = false;
    ball.sunk = false;
    ball.inCup = false;
    ball.inPlay = true;
    ball.teeGhost = this.isIntersectingTee(ball.position);
    ball.oobOffCourse = false;
    ball.sunkCupId = null;
    ball.grounded = false;
    ball.groundNormal[0] = 0;
    ball.groundNormal[1] = 1;
    ball.groundNormal[2] = 0;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckAnchorPos[0] = params.position[0];
    ball.stuckAnchorPos[1] = params.position[1];
    ball.stuckAnchorPos[2] = params.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.ridingOwnerId = null;
    ball.boostTimeUsed = 0;
    ball.strikeCooldown = 0.28;
    ball.rimSoundCooldown = 0;
    ball.strokes = params.strokeCount;

    if (params.emitPuttEvent) {
      this.emit({
        type: 'putt',
        ballId: ball.id,
        speed: params.emitPuttEvent.speed,
        sweetSpot: params.emitPuttEvent.sweetSpot,
      });
    }
    return ball;
  }

  /**
   * Sets a ball directly to a deterministic resting/sunk state (without adding BALL_RADIUS),
   * resetting all velocity and sleep timers cleanly.
   */
  setBallRestingState(
    id: string,
    position: Vec3Tuple,
    sunk: boolean,
    strokeCount?: number,
    ridingAnchor?: { ownerId: string; localPos: Vec3Tuple } | null
  ): BallState {
    let ball = this.balls.get(id);
    if (!ball) {
      ball = this.spawnBall(id, [
        position[0],
        position[1] - BALL_RADIUS - 0.001,
        position[2],
      ]);
    }
    const movedFromLastSafe =
      detHypot3(
        position[0] - ball.lastSafePosition[0],
        position[1] - ball.lastSafePosition[1],
        position[2] - ball.lastSafePosition[2]
      ) > 0.02;
    if (strokeCount === 0) {
      ball.previousSafePositions.length = 0;
      ball.resetPenaltyPaid = false;
    } else if (movedFromLastSafe && !sunk) {
      this.pushPreviousSafePosition(ball, ball.lastSafePosition);
    }
    ball.position[0] = position[0];
    ball.position[1] = position[1];
    ball.position[2] = position[2];
    ball.lastSafePosition[0] = position[0];
    ball.lastSafePosition[1] = position[1];
    ball.lastSafePosition[2] = position[2];
    ball.velocity[0] = 0;
    ball.velocity[1] = 0;
    ball.velocity[2] = 0;
    ball.atRest = true;
    ball.sunk = sunk;
    ball.inCup = sunk;
    ball.inPlay = true;
    ball.teeGhost = !sunk && this.isIntersectingTee(ball.position);
    ball.oobOffCourse = false;
    ball.sunkCupId = null;
    ball.grounded = true;
    ball.groundNormal[0] = 0;
    ball.groundNormal[1] = 1;
    ball.groundNormal[2] = 0;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckAnchorPos[0] = position[0];
    ball.stuckAnchorPos[1] = position[1];
    ball.stuckAnchorPos[2] = position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.ridingOwnerId = null;
    ball.lastSafeRidingOwnerId = null;
    ball.boostTimeUsed = 0;
    ball.strikeCooldown = 0;
    ball.rimSoundCooldown = 0;
    if (typeof strokeCount === 'number') {
      ball.strokes = strokeCount;
    }
    if (!sunk) {
      if (ridingAnchor && ridingAnchor.ownerId) {
        ball.ridingOwnerId = ridingAnchor.ownerId;
        ball.ridingLocalPos[0] = ridingAnchor.localPos[0];
        ball.ridingLocalPos[1] = ridingAnchor.localPos[1];
        ball.ridingLocalPos[2] = ridingAnchor.localPos[2];
        ball.ridingLocalNormal[0] = 0;
        ball.ridingLocalNormal[1] = 1;
        ball.ridingLocalNormal[2] = 0;
        ball.lastSafeRidingOwnerId = ridingAnchor.ownerId;
        ball.lastSafeRidingLocalPos[0] = ridingAnchor.localPos[0];
        ball.lastSafeRidingLocalPos[1] = ridingAnchor.localPos[1];
        ball.lastSafeRidingLocalPos[2] = ridingAnchor.localPos[2];
        this.syncRidingBalls();
      } else {
        this.anchorBallToSupportingDynamicSurface(ball);
      }
    }
    return ball;
  }

  private hasStaticGroundSupport(ball: BallState): boolean {
    if (this.bvh.triangles.length === 0) return false;
    const bx = ball.position[0];
    const by = ball.position[1];
    const bz = ball.position[2];
    const maxDist = BALL_RADIUS + 0.045;
    const maxDistSq = maxDist * maxDist;
    this.candidateIndices.length = 0;
    this.bvh.querySphere(bx, by, bz, maxDist, this.candidateIndices);
    for (let i = 0; i < this.candidateIndices.length; i++) {
      const tri = this.bvh.triangles[this.candidateIndices[i]];
      if (tri.normal[1] <= 0.45 || tri.material === 'water' || tri.material === 'lava') {
        continue;
      }
      closestPointOnTriangle(
        bx,
        by,
        bz,
        tri.a,
        tri.b,
        tri.c,
        this.scratchClosest
      );
      const dx = bx - this.scratchClosest[0];
      const dy = by - this.scratchClosest[1];
      const dz = bz - this.scratchClosest[2];
      if (dy < -0.01) continue;
      if (dx * dx + dy * dy + dz * dz <= maxDistSq) {
        return true;
      }
    }
    return false;
  }

  private anchorBallToSupportingDynamicSurface(ball: BallState): void {
    if (this.dynamicTriangles.length === 0 || !ball.atRest || ball.sunk) {
      return;
    }
    const bx = ball.position[0];
    const by = ball.position[1];
    const bz = ball.position[2];
    const maxDist = BALL_RADIUS + 0.05;
    const maxHorizDistSq = (BALL_RADIUS + 0.02) * (BALL_RADIUS + 0.02);
    let bestDistSq = maxDist * maxDist;
    let bestTri: PhysicsTriangle | null = null;
    let bestClosestX = 0;
    let bestClosestY = 0;
    let bestClosestZ = 0;
    this.queryDynamicAABB(
      bx - maxDist,
      by - maxDist,
      bz - maxDist,
      bx + maxDist,
      by + maxDist,
      bz + maxDist
    );
    for (let i = 0; i < this.dynamicCandidateIndices.length; i++) {
      const tri = this.dynamicTriangles[this.dynamicCandidateIndices[i]];
      if (!tri.motion?.ownerId || !tri.motion.invWorldMatrix) continue;
      if (tri.normal[1] <= 0.45 || tri.material === 'water' || tri.material === 'lava') continue;
      closestPointOnTriangle(
        bx,
        by,
        bz,
        tri.a,
        tri.b,
        tri.c,
        this.scratchClosest
      );
      const dx = bx - this.scratchClosest[0];
      const dy = by - this.scratchClosest[1];
      const dz = bz - this.scratchClosest[2];
      if (dy < -0.01) continue;
      if (dx * dx + dz * dz > maxHorizDistSq) continue;
      const dSq = dx * dx + dy * dy + dz * dz;
      if (dSq <= bestDistSq) {
        bestDistSq = dSq;
        bestTri = tri;
        bestClosestX = this.scratchClosest[0];
        bestClosestY = this.scratchClosest[1];
        bestClosestZ = this.scratchClosest[2];
      }
    }
    const gm = bestTri?.motion;
    const ownerId = gm?.ownerId;
    const im = gm?.invWorldMatrix;
    if (!bestTri || !gm || !ownerId || !im) return;

    // Do not steal a ball genuinely resting on a strictly closer static surface
    if (this.bvh.triangles.length > 0) {
      let bestStaticDistSq = Infinity;
      this.candidateIndices.length = 0;
      this.bvh.querySphere(bx, by, bz, maxDist, this.candidateIndices);
      for (let i = 0; i < this.candidateIndices.length; i++) {
        const tri = this.bvh.triangles[this.candidateIndices[i]];
        if (
          tri.normal[1] <= 0.45 ||
          tri.material === 'water' ||
          tri.material === 'lava'
        ) {
          continue;
        }
        closestPointOnTriangle(
          bx,
          by,
          bz,
          tri.a,
          tri.b,
          tri.c,
          this.scratchClosest
        );
        const dx = bx - this.scratchClosest[0];
        const dy = by - this.scratchClosest[1];
        const dz = bz - this.scratchClosest[2];
        if (dy < -0.01) continue;
        const dSq = dx * dx + dy * dy + dz * dz;
        if (dSq < bestStaticDistSq) {
          bestStaticDistSq = dSq;
        }
      }
      if (
        bestStaticDistSq < Infinity &&
        Math.sqrt(bestStaticDistSq) + 0.002 < Math.sqrt(bestDistSq)
      ) {
        return;
      }
    }

    const nx = bestTri.normal[0];
    const ny = bestTri.normal[1];
    const nz = bestTri.normal[2];
    const bestDist = Math.sqrt(bestDistSq);
    if (bestDist > BALL_RADIUS + 0.002) {
      // Gently seat a slightly hovering ball flush onto the moving platform before anchoring
      ball.position[0] = bestClosestX + nx * BALL_RADIUS;
      ball.position[1] = bestClosestY + ny * BALL_RADIUS;
      ball.position[2] = bestClosestZ + nz * BALL_RADIUS;
      ball.stuckAnchorPos[0] = ball.position[0];
      ball.stuckAnchorPos[1] = ball.position[1];
      ball.stuckAnchorPos[2] = ball.position[2];
      ball.lastSafePosition[0] = ball.position[0];
      ball.lastSafePosition[1] = ball.position[1];
      ball.lastSafePosition[2] = ball.position[2];
    }

    ball.ridingOwnerId = ownerId;
    transformPointByMatrix4(
      im,
      ball.position[0],
      ball.position[1],
      ball.position[2],
      ball.ridingLocalPos
    );
    const lnx = im[0] * nx + im[4] * ny + im[8] * nz;
    const lny = im[1] * nx + im[5] * ny + im[9] * nz;
    const lnz = im[2] * nx + im[6] * ny + im[10] * nz;
    const lnLen = detHypot3(lnx, lny, lnz);
    if (lnLen > 1e-6) {
      ball.ridingLocalNormal[0] = lnx / lnLen;
      ball.ridingLocalNormal[1] = lny / lnLen;
      ball.ridingLocalNormal[2] = lnz / lnLen;
    } else {
      ball.ridingLocalNormal[0] = 0;
      ball.ridingLocalNormal[1] = 1;
      ball.ridingLocalNormal[2] = 0;
    }
    ball.groundNormal[0] = nx;
    ball.groundNormal[1] = ny;
    ball.groundNormal[2] = nz;
    ball.groundMaterial = bestTri.material;
    ball.groundOffCourse =
      Boolean(bestTri.offCourse) || !isPlayableGreenMaterial(bestTri.material);
    if (!ball.groundOffCourse) {
      ball.lastSafeRidingOwnerId = ownerId;
      ball.lastSafeRidingLocalPos[0] = ball.ridingLocalPos[0];
      ball.lastSafeRidingLocalPos[1] = ball.ridingLocalPos[1];
      ball.lastSafeRidingLocalPos[2] = ball.ridingLocalPos[2];
    }
  }

  private attachRestingBallToMovingSurface(
    ball: BallState,
    accMotion?: DynamicSurfaceMotion
  ): void {
    if (accMotion && accMotion.ownerId && accMotion.invWorldMatrix) {
      ball.ridingOwnerId = accMotion.ownerId;
      transformPointByMatrix4(
        accMotion.invWorldMatrix,
        ball.position[0],
        ball.position[1],
        ball.position[2],
        ball.ridingLocalPos
      );
      const im = accMotion.invWorldMatrix;
      const nx = ball.groundNormal[0];
      const ny = ball.groundNormal[1];
      const nz = ball.groundNormal[2];
      const lnx = im[0] * nx + im[4] * ny + im[8] * nz;
      const lny = im[1] * nx + im[5] * ny + im[9] * nz;
      const lnz = im[2] * nx + im[6] * ny + im[10] * nz;
      const lnLen = detHypot3(lnx, lny, lnz);
      if (lnLen > 1e-6) {
        ball.ridingLocalNormal[0] = lnx / lnLen;
        ball.ridingLocalNormal[1] = lny / lnLen;
        ball.ridingLocalNormal[2] = lnz / lnLen;
      } else {
        ball.ridingLocalNormal[0] = 0;
        ball.ridingLocalNormal[1] = 1;
        ball.ridingLocalNormal[2] = 0;
      }
      if (!ball.groundOffCourse) {
        ball.lastSafeRidingOwnerId = accMotion.ownerId;
        ball.lastSafeRidingLocalPos[0] = ball.ridingLocalPos[0];
        ball.lastSafeRidingLocalPos[1] = ball.ridingLocalPos[1];
        ball.lastSafeRidingLocalPos[2] = ball.ridingLocalPos[2];
      }
      return;
    }

    ball.ridingOwnerId = null;
    ball.lastSafeRidingOwnerId = null;
    this.anchorBallToSupportingDynamicSurface(ball);
  }

  setDynamicTriangles(triangles: readonly PhysicsTriangle[]): void {
    this.dynamicTriangles = triangles;
    this.dynamicGroups.length = 0;
    this.dynamicMotionById.clear();
    let curMotion: DynamicSurfaceMotion | undefined = undefined;
    let groupStart = 0;
    for (let i = 0; i < triangles.length; i++) {
      const m = triangles[i].motion;
      if (m && m.ownerId && !this.dynamicMotionById.has(m.ownerId)) {
        this.dynamicMotionById.set(m.ownerId, m);
      }
      if (i === 0) {
        curMotion = m;
        groupStart = 0;
      } else if (m !== curMotion) {
        this.dynamicGroups.push({
          motion: curMotion,
          start: groupStart,
          end: i,
        });
        curMotion = m;
        groupStart = i;
      }
    }
    if (triangles.length > 0) {
      this.dynamicGroups.push({
        motion: curMotion,
        start: groupStart,
        end: triangles.length,
      });
    }
    for (const ball of this.balls.values()) {
      if (ball.atRest && !ball.sunk && !ball.ridingOwnerId) {
        this.anchorBallToSupportingDynamicSurface(ball);
      }
    }
  }

  /**
   * Populates `this.dynamicCandidateIndices` with dynamic triangle indices whose
   * parent moving assembly AABB and triangle AABB overlap `[qMinX..qMaxZ]`.
   * Zero allocations, bit-for-bit identical collision results, 5-15x faster on
   * courses with large animated assemblies.
   */
  private queryDynamicAABB(
    qMinX: number,
    qMinY: number,
    qMinZ: number,
    qMaxX: number,
    qMaxY: number,
    qMaxZ: number
  ): void {
    this.dynamicCandidateIndices.length = 0;
    for (let g = 0; g < this.dynamicGroups.length; g++) {
      const grp = this.dynamicGroups[g];
      const box = grp.motion?.worldAabb;
      if (
        box &&
        (box[3] < qMinX ||
          box[0] > qMaxX ||
          box[4] < qMinY ||
          box[1] > qMaxY ||
          box[5] < qMinZ ||
          box[2] > qMaxZ)
      ) {
        continue;
      }
      for (let i = grp.start; i < grp.end; i++) {
        const tri = this.dynamicTriangles[i];
        const a = tri.a;
        const b = tri.b;
        const c = tri.c;
        if (
          (a[0] < qMinX && b[0] < qMinX && c[0] < qMinX) ||
          (a[0] > qMaxX && b[0] > qMaxX && c[0] > qMaxX) ||
          (a[1] < qMinY && b[1] < qMinY && c[1] < qMinY) ||
          (a[1] > qMaxY && b[1] > qMaxY && c[1] > qMaxY) ||
          (a[2] < qMinZ && b[2] < qMinZ && c[2] < qMinZ) ||
          (a[2] > qMaxZ && b[2] > qMaxZ && c[2] > qMaxZ)
        ) {
          continue;
        }
        this.dynamicCandidateIndices.push(i);
      }
    }
  }

  /**
   * Synchronizes every resting ball anchored to a moving surface with the
   * surface's current world transform, keeps moving `lastSafePosition` anchors
   * fresh, wakes balls if their supporting surface tilts steeper than
   * `staticSlopeThreshold`, and wakes any resting ball hit by a moving obstacle.
   */
  syncRidingBalls(): void {
    if (this.dynamicMotionById.size === 0 && this.dynamicTriangles.length === 0) {
      return;
    }

    for (const ball of this.balls.values()) {
      if (ball.sunk || !ball.inPlay) continue;

      // 1. Keep lastSafePosition synced if the last safe lie was on a moving platform
      if (ball.lastSafeRidingOwnerId) {
        const safeMotion = this.dynamicMotionById.get(ball.lastSafeRidingOwnerId);
        if (safeMotion && safeMotion.worldMatrix) {
          transformPointByMatrix4(
            safeMotion.worldMatrix,
            ball.lastSafeRidingLocalPos[0],
            ball.lastSafeRidingLocalPos[1],
            ball.lastSafeRidingLocalPos[2],
            ball.lastSafePosition
          );
        }
      }

      if (!ball.atRest) continue;

      // 1b. Safety net: a resting ball with no riding anchor and no static ground
      //     underneath must either attach to a supporting moving platform or wake up
      //     so it can never hover in midair after a platform moves away!
      if (!ball.ridingOwnerId && this.dynamicTriangles.length > 0) {
        if (!this.hasStaticGroundSupport(ball)) {
          this.anchorBallToSupportingDynamicSurface(ball);
          if (!ball.ridingOwnerId) {
            ball.atRest = false;
            ball.grounded = false;
            ball.sleepTimer = 0;
            ball.slowSettleTimer = 0;
            ball.stuckTimer = 0;
            continue;
          }
        }
      }

      // 2. Move resting ball with its anchored moving platform
      if (ball.ridingOwnerId) {
        const motion = this.dynamicMotionById.get(ball.ridingOwnerId);
        if (motion && motion.worldMatrix) {
          const wm = motion.worldMatrix;
          transformPointByMatrix4(
            wm,
            ball.ridingLocalPos[0],
            ball.ridingLocalPos[1],
            ball.ridingLocalPos[2],
            this.scratchRidingPos
          );
          ball.position[0] = this.scratchRidingPos[0];
          ball.position[1] = this.scratchRidingPos[1];
          ball.position[2] = this.scratchRidingPos[2];
          ball.stuckAnchorPos[0] = ball.position[0];
          ball.stuckAnchorPos[1] = ball.position[1];
          ball.stuckAnchorPos[2] = ball.position[2];

          // Rotate stored local normal into world space to detect tilting ramps/seesaws
          const lnx = ball.ridingLocalNormal[0];
          const lny = ball.ridingLocalNormal[1];
          const lnz = ball.ridingLocalNormal[2];
          const wnx = wm[0] * lnx + wm[4] * lny + wm[8] * lnz;
          const wny = wm[1] * lnx + wm[5] * lny + wm[9] * lnz;
          const wnz = wm[2] * lnx + wm[6] * lny + wm[10] * lnz;
          const nLen = detHypot3(wnx, wny, wnz);
          if (nLen > 1e-6) {
            ball.groundNormal[0] = wnx / nLen;
            ball.groundNormal[1] = wny / nLen;
            ball.groundNormal[2] = wnz / nLen;
          }
          const props = SURFACE_PHYSICS[ball.groundMaterial];
          const slopeSin = detHypot2(ball.groundNormal[0], ball.groundNormal[2]);
          if (
            ball.groundNormal[1] <= 0.45 ||
            slopeSin >= props.staticSlopeThreshold
          ) {
            // Surface tilted past static friction threshold — wake ball with platform velocity!
            computeDynamicSurfaceVelocity(
              motion,
              ball.position[0],
              ball.position[1],
              ball.position[2],
              this.scratchSurfaceVel
            );
            ball.velocity[0] = this.scratchSurfaceVel[0];
            ball.velocity[1] = this.scratchSurfaceVel[1];
            ball.velocity[2] = this.scratchSurfaceVel[2];
            ball.atRest = false;
            ball.ridingOwnerId = null;
            ball.sleepTimer = 0;
            ball.slowSettleTimer = 0;
            continue;
          }
        } else {
          // Supporting dynamic surface no longer exists — wake ball so gravity applies
          ball.atRest = false;
          ball.ridingOwnerId = null;
          ball.grounded = false;
          continue;
        }
      }

      // 3. Wake resting ball if any OTHER moving obstacle sweeps into it!
      if (this.dynamicGroups.length > 0) {
        const bx = ball.position[0];
        const by = ball.position[1];
        const bz = ball.position[2];
        const wakePad = BALL_RADIUS + 0.01;
        this.queryDynamicAABB(
          bx - wakePad,
          by - wakePad,
          bz - wakePad,
          bx + wakePad,
          by + wakePad,
          bz + wakePad
        );
        const wakeRadSq = (BALL_RADIUS - 0.0005) * (BALL_RADIUS - 0.0005);
        for (let d = 0; d < this.dynamicCandidateIndices.length; d++) {
          const tri = this.dynamicTriangles[this.dynamicCandidateIndices[d]];
          if (
            ball.ridingOwnerId &&
            tri.motion?.ownerId === ball.ridingOwnerId
          ) {
            continue;
          }
          closestPointOnTriangle(
            bx,
            by,
            bz,
            tri.a,
            tri.b,
            tri.c,
            this.scratchClosest
          );
          const dx = bx - this.scratchClosest[0];
          const dy = by - this.scratchClosest[1];
          const dz = bz - this.scratchClosest[2];
          if (dx * dx + dy * dy + dz * dz < wakeRadSq) {
            if (ball.ridingOwnerId) {
              const ridingMotion = this.dynamicMotionById.get(
                ball.ridingOwnerId
              );
              if (ridingMotion) {
                computeDynamicSurfaceVelocity(
                  ridingMotion,
                  bx,
                  by,
                  bz,
                  this.scratchSurfaceVel
                );
                ball.velocity[0] = this.scratchSurfaceVel[0];
                ball.velocity[1] = this.scratchSurfaceVel[1];
                ball.velocity[2] = this.scratchSurfaceVel[2];
              }
            }
            ball.atRest = false;
            ball.ridingOwnerId = null;
            ball.sleepTimer = 0;
            ball.slowSettleTimer = 0;
            break;
          }
        }
      }
    }
  }

  removeBall(id: string): void {
    this.balls.delete(id);
    if (this.ignoredCollisionPairs.size > 0) {
      for (const key of this.ignoredCollisionPairs) {
        if (key.startsWith(`${id}|`) || key.endsWith(`|${id}`)) {
          this.ignoredCollisionPairs.delete(key);
        }
      }
    }
  }

  /**
   * Refreshes `teeGhost` for every ball based on the active tee clearance zone.
   * Useful after direct state seeding (e.g. replay snapshot restoration).
   */
  refreshTeeGhosts(): void {
    for (const b of this.balls.values()) {
      b.teeGhost = !b.sunk && this.isIntersectingTee(b.position);
    }
  }

  /**
   * Scans all in-play, non-sunk balls and marks any genuinely penetrating/overlapping
   * pairs (`dist < 2 * BALL_RADIUS - eps`) as ignored until they cleanly separate.
   * Adjacent/touching balls (`dist >= 2 * BALL_RADIUS - eps`) are NOT ignored so a
   * player shooting straight into a ball resting directly in front of them always hits it.
   */
  markOverlappingPairsIgnored(): void {
    this.ignoredCollisionPairs.clear();
    if (!this.ballCollisions || this.balls.size < 2) return;
    const overlapDist = BALL_RADIUS * 2 - BALL_OVERLAP_IGNORE_EPS;
    const overlapDistSq = overlapDist * overlapDist;
    this.scratchBallList.length = 0;
    for (const b of this.balls.values()) {
      if (!b.sunk && b.inPlay) {
        this.scratchBallList.push(b);
      }
    }
    for (let i = 0; i < this.scratchBallList.length; i++) {
      const a = this.scratchBallList[i];
      for (let j = i + 1; j < this.scratchBallList.length; j++) {
        const b = this.scratchBallList[j];
        const dx = b.position[0] - a.position[0];
        const dy = b.position[1] - a.position[1];
        const dz = b.position[2] - a.position[2];
        if (dx * dx + dy * dy + dz * dz < overlapDistSq) {
          this.ignoredCollisionPairs.add(makeBallPairKey(a.id, b.id));
        }
      }
    }
  }

  private markOverlappingPairsForBall(target: BallState): void {
    if (!this.ballCollisions || target.sunk || !target.inPlay) return;
    const overlapDist = BALL_RADIUS * 2 - BALL_OVERLAP_IGNORE_EPS;
    const overlapDistSq = overlapDist * overlapDist;
    for (const other of this.balls.values()) {
      if (other.id === target.id || other.sunk || !other.inPlay) continue;
      const dx = other.position[0] - target.position[0];
      const dy = other.position[1] - target.position[1];
      const dz = other.position[2] - target.position[2];
      if (dx * dx + dy * dy + dz * dz < overlapDistSq) {
        this.ignoredCollisionPairs.add(makeBallPairKey(target.id, other.id));
      }
    }
  }

  /**
   * Returns true if two balls are currently allowed to collide with each other.
   * Respects `sunk`, `inCup`, `inPlay`, `teeGhost` (stationary tee balls or two
   * tee-zone balls ignore each other, while a moving ball leaving the tee DOES
   * collide with non-tee balls resting outside the tee zone!), and `ignoredCollisionPairs`.
   */
  private canBallsCollide(a: BallState, b: BallState): boolean {
    if (
      a.sunk ||
      a.inCup ||
      !a.inPlay ||
      a.sinkingLiquid !== null ||
      b.sunk ||
      b.inCup ||
      !b.inPlay ||
      b.sinkingLiquid !== null
    ) {
      return false;
    }
    if ((a.teeGhost && a.atRest) || (b.teeGhost && b.atRest)) {
      return false;
    }
    if (a.teeGhost && b.teeGhost) {
      return false;
    }
    if (this.ignoredCollisionPairs.size > 0) {
      const key = makeBallPairKey(a.id, b.id);
      if (this.ignoredCollisionPairs.has(key)) {
        const dx = b.position[0] - a.position[0];
        const dy = b.position[1] - a.position[1];
        const dz = b.position[2] - a.position[2];
        const sepDist = BALL_RADIUS * 2 + BALL_SEPARATION_EPS;
        if (dx * dx + dy * dy + dz * dz >= sepDist * sepDist) {
          this.ignoredCollisionPairs.delete(key);
        } else {
          return false;
        }
      }
    }
    return true;
  }

  private getStepAcc(index: number): BallStepAcc {
    while (this.scratchStepAccs.length <= index) {
      this.scratchStepAccs.push(createBallStepAcc());
    }
    return this.scratchStepAccs[index];
  }

  /**
   * Synchronizes a remote multiplayer peer's ball into the local physics world
   * (used when `ballCollisions: true` so local putts can bounce off friends' balls).
   */
  syncExternalBall(
    id: string,
    position: Vec3Tuple,
    velocity: Vec3Tuple,
    moving: boolean,
    sunk: boolean
  ): BallState {
    let ball = this.balls.get(id);
    if (!ball) {
      ball = this.spawnBall(id, [position[0], position[1] - BALL_RADIUS, position[2]]);
    }
    ball.position[0] = position[0];
    ball.position[1] = position[1];
    ball.position[2] = position[2];
    ball.velocity[0] = velocity[0];
    ball.velocity[1] = velocity[1];
    ball.velocity[2] = velocity[2];
    ball.atRest = !moving;
    ball.sunk = sunk;
    ball.inCup = sunk;
    ball.inPlay = true;
    ball.teeGhost = !sunk && this.isIntersectingTee(ball.position);
    ball.oobOffCourse = false;
    return ball;
  }

  getBall(id: string): BallState | undefined {
    return this.balls.get(id);
  }

  getAllBalls(): BallState[] {
    return Array.from(this.balls.values());
  }

  hasMovingBalls(): boolean {
    for (const ball of this.balls.values()) {
      if (ball.inPlay && !ball.atRest && !ball.sunk) {
        return true;
      }
    }
    return false;
  }

  /**
   * Directly launches a ball (useful in deterministic tests and scripted strokes).
   */
  applyBallImpulse(id: string, velocity: Vec3Tuple, countStroke = true): void {
    const ball = this.balls.get(id);
    if (!ball || ball.sunk) return;
    if (!ball.groundOffCourse && isPlayableGreenMaterial(ball.groundMaterial)) {
      ball.lastSafePosition[0] = ball.position[0];
      ball.lastSafePosition[1] = ball.position[1];
      ball.lastSafePosition[2] = ball.position[2];
      ball.lastSafeRidingOwnerId = ball.ridingOwnerId;
      ball.lastSafeRidingLocalPos[0] = ball.ridingLocalPos[0];
      ball.lastSafeRidingLocalPos[1] = ball.ridingLocalPos[1];
      ball.lastSafeRidingLocalPos[2] = ball.ridingLocalPos[2];
    }
    ball.velocity[0] = velocity[0];
    ball.velocity[1] = velocity[1];
    ball.velocity[2] = velocity[2];
    ball.atRest = false;
    ball.ridingOwnerId = null;
    ball.oobOffCourse = false;
    ball.inPlay = true;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.stuckAnchorPos[0] = ball.position[0];
    ball.stuckAnchorPos[1] = ball.position[1];
    ball.stuckAnchorPos[2] = ball.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.boostTimeUsed = 0;
    ball.rimSoundCooldown = 0;
    if (countStroke) {
      ball.strokes++;
      ball.resetPenaltyPaid = false;
    }
    this.markOverlappingPairsIgnored();
  }

  /**
   * Tests a physical putter head sweep against a specific player's ball.
   * Pass `putterVelocityIncludesSurface = true` for VR (where controller world
   * velocity already includes the moving platform's velocity via `xrRig`) and
   * `false` for Desktop/Mobile (where swing velocity is authored relative to the ball).
   */
  applyPutterStrike(
    ballId: string,
    putter: PutterHeadState,
    putterVelocityIncludesSurface = false
  ): boolean {
    const ball = this.balls.get(ballId);
    if (!ball) return false;

    const prevSafeX = ball.position[0];
    const prevSafeY = ball.position[1];
    const prevSafeZ = ball.position[2];
    const prevRidingOwnerId = ball.ridingOwnerId;
    const prevRidingLocalX = ball.ridingLocalPos[0];
    const prevRidingLocalY = ball.ridingLocalPos[1];
    const prevRidingLocalZ = ball.ridingLocalPos[2];
    const wasOnGreen =
      !ball.groundOffCourse && isPlayableGreenMaterial(ball.groundMaterial);

    let svx = 0;
    let svy = 0;
    let svz = 0;
    if (prevRidingOwnerId) {
      const ridingMotion = this.dynamicMotionById.get(prevRidingOwnerId);
      if (ridingMotion) {
        computeDynamicSurfaceVelocity(
          ridingMotion,
          prevSafeX,
          prevSafeY,
          prevSafeZ,
          this.scratchSurfaceVel
        );
        svx = this.scratchSurfaceVel[0];
        svy = this.scratchSurfaceVel[1];
        svz = this.scratchSurfaceVel[2];
      }
    }

    const origVx = ball.velocity[0];
    const origVy = ball.velocity[1];
    const origVz = ball.velocity[2];
    if (putterVelocityIncludesSurface && prevRidingOwnerId) {
      ball.velocity[0] = svx;
      ball.velocity[1] = svy;
      ball.velocity[2] = svz;
    }

    const result = resolvePutterImpact(putter, ball, false);
    if (!result || !result.struck) {
      if (putterVelocityIncludesSurface && prevRidingOwnerId) {
        ball.velocity[0] = origVx;
        ball.velocity[1] = origVy;
        ball.velocity[2] = origVz;
      }
      return false;
    }

    if (!putterVelocityIncludesSurface && prevRidingOwnerId) {
      ball.velocity[0] += svx;
      ball.velocity[1] += svy;
      ball.velocity[2] += svz;
      const spd = detHypot3(
        ball.velocity[0],
        ball.velocity[1],
        ball.velocity[2]
      );
      if (spd > MAX_BALL_SPEED) {
        const s = MAX_BALL_SPEED / spd;
        ball.velocity[0] *= s;
        ball.velocity[1] *= s;
        ball.velocity[2] *= s;
      }
    }

    ball.ridingOwnerId = null;
    ball.oobOffCourse = false;
    ball.inPlay = true;
    if (wasOnGreen) {
      ball.lastSafePosition[0] = prevSafeX;
      ball.lastSafePosition[1] = prevSafeY;
      ball.lastSafePosition[2] = prevSafeZ;
      ball.lastSafeRidingOwnerId = prevRidingOwnerId;
      ball.lastSafeRidingLocalPos[0] = prevRidingLocalX;
      ball.lastSafeRidingLocalPos[1] = prevRidingLocalY;
      ball.lastSafeRidingLocalPos[2] = prevRidingLocalZ;
    }
    ball.strokes++;
    ball.resetPenaltyPaid = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.stuckAnchorPos[0] = ball.position[0];
    ball.stuckAnchorPos[1] = ball.position[1];
    ball.stuckAnchorPos[2] = ball.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.boostTimeUsed = 0;
    ball.rimSoundCooldown = 0;
    this.markOverlappingPairsIgnored();

    this.emit({
      type: 'putt',
      ballId: ball.id,
      speed: result.impactSpeed,
      sweetSpot: result.sweetSpotFactor,
    });
    return true;
  }

  /**
   * Steps the entire physics world forward by one fixed substep `dt` (typically 1/240 s).
   * When `ballCollisions` is enabled with 2+ balls, runs unified continuous swept TOI
   * across BOTH walls/triangles AND moving/stationary balls, always stepping all balls
   * to the single earliest collision first so fast shots can never tunnel through a ball.
   */
  step(dt: number): void {
    this.syncRidingBalls();

    for (const ball of this.balls.values()) {
      if (ball.strikeCooldown > 0) {
        ball.strikeCooldown = Math.max(0, ball.strikeCooldown - dt);
      }
      if (ball.rimSoundCooldown > 0) {
        ball.rimSoundCooldown = Math.max(0, ball.rimSoundCooldown - dt);
      }
      if (ball.splashCooldown > 0) {
        ball.splashCooldown = Math.max(0, ball.splashCooldown - dt);
      }
    }

    if (this.ballCollisions && this.balls.size > 1) {
      this.stepCoupledBalls(dt);
      return;
    }

    for (const ball of this.balls.values()) {
      if (ball.teeGhost && !this.isIntersectingTee(ball.position)) {
        ball.teeGhost = false;
      }
      if (ball.sunk || ball.atRest || !ball.inPlay) continue;
      this.stepSingleBall(ball, dt);
    }
  }

  private resetStepAcc(ball: BallState, acc: BallStepAcc): void {
    acc.prevPosX = ball.position[0];
    acc.prevPosY = ball.position[1];
    acc.prevPosZ = ball.position[2];
    acc.bestGroundPriority = -1;
    acc.bestGroundNy = 0;
    acc.groundCustomFriction = undefined;
    acc.groundMotion = undefined;
    acc.groundVelX = 0;
    acc.groundVelY = 0;
    acc.groundVelZ = 0;
    acc.maxBounceSpeed = 0;
    acc.bounceMaterial = 'fairway';
    acc.hitHazard = false;
    acc.hitWaterHazard = false;
    acc.hitLavaHazard = false;
    acc.hitDynamicObstacle = false;
    acc.hitDynamicSideObstacle = false;
    acc.touchedWater = false;
    acc.waterFlowX = 0;
    acc.waterFlowY = 0;
    acc.waterFlowZ = 0;
    acc.waterFlowSpeedSq = -1;
    acc.skimmedThisStep = false;
  }

  private applyGravityAndClamp(ball: BallState, dt: number): void {
    ball.velocity[1] -= this.gravity * dt;
    const spd = detHypot3(
      ball.velocity[0],
      ball.velocity[1],
      ball.velocity[2]
    );
    if (spd > MAX_BALL_SPEED) {
      const s = MAX_BALL_SPEED / spd;
      ball.velocity[0] *= s;
      ball.velocity[1] *= s;
      ball.velocity[2] *= s;
    }
    ball.grounded = false;
  }

  private recordWaterFlowAcc(acc: BallStepAcc, flow?: Vec3Tuple): void {
    acc.touchedWater = true;
    const fx = flow ? flow[0] : 0;
    const fy = flow ? flow[1] : 0;
    const fz = flow ? flow[2] : 0;
    const fSq = fx * fx + fy * fy + fz * fz;
    if (fSq > acc.waterFlowSpeedSq) {
      acc.waterFlowSpeedSq = fSq;
      acc.waterFlowX = fx;
      acc.waterFlowY = fy;
      acc.waterFlowZ = fz;
    }
  }

  private recordGroundContactAcc(
    ball: BallState,
    acc: BallStepAcc,
    nx: number,
    ny: number,
    nz: number,
    material: SurfaceMaterialId,
    offCourse = false,
    customFriction?: number,
    motion?: DynamicSurfaceMotion,
    ovx = 0,
    ovy = 0,
    ovz = 0
  ): void {
    if (ny <= 0.45) return;
    const playable = !offCourse && isPlayableGreenMaterial(material);
    const priority = playable
      ? 2
      : material === 'rough' || material === 'dirt'
        ? 1
        : 0;
    if (
      !ball.grounded ||
      priority > acc.bestGroundPriority ||
      (priority === acc.bestGroundPriority &&
        (ny > acc.bestGroundNy + 1e-4 ||
          (Math.abs(ny - acc.bestGroundNy) <= 1e-4 &&
            Boolean(motion) &&
            !acc.groundMotion)))
    ) {
      ball.grounded = true;
      acc.bestGroundPriority = priority;
      acc.bestGroundNy = ny;
      ball.groundNormal[0] = nx;
      ball.groundNormal[1] = ny;
      ball.groundNormal[2] = nz;
      ball.groundMaterial = material;
      ball.groundOffCourse = !playable;
      acc.groundCustomFriction = customFriction;
      acc.groundMotion = motion;
      acc.groundVelX = ovx;
      acc.groundVelY = ovy;
      acc.groundVelZ = ovz;
    }
  }

  /**
   * Resolves a single swept sphere-triangle impact right at the contact position
   * (already advanced to `hitT` and nudged out by `SKIN_EPS`).
   */
  private applySweptTriangleHit(
    ball: BallState,
    acc: BallStepAcc,
    tri: PhysicsTriangle,
    isDynamicHit: boolean,
    nx: number,
    ny: number,
    nz: number
  ): void {
    if (isDynamicHit) {
      acc.hitDynamicObstacle = true;
      if (ny <= 0.45) {
        acc.hitDynamicSideObstacle = true;
      }
    }
    const props = SURFACE_PHYSICS[tri.material];
    if (props.isHazard) {
      acc.hitHazard = true;
      if (tri.material === 'water') {
        acc.hitWaterHazard = true;
      } else if (tri.material === 'lava') {
        acc.hitLavaHazard = true;
      }
    }

    // Compute moving-obstacle surface velocity at contact point (zero for static surfaces)
    let ovx = 0;
    let ovy = 0;
    let ovz = 0;
    if (tri.motion) {
      const m = tri.motion;
      const rx = ball.position[0] - nx * BALL_RADIUS - m.pivot[0];
      const ry = ball.position[1] - ny * BALL_RADIUS - m.pivot[1];
      const rz = ball.position[2] - nz * BALL_RADIUS - m.pivot[2];
      ovx = m.linearVel[0] + (m.angularVel[1] * rz - m.angularVel[2] * ry);
      ovy = m.linearVel[1] + (m.angularVel[2] * rx - m.angularVel[0] * rz);
      ovz = m.linearVel[2] + (m.angularVel[0] * ry - m.angularVel[1] * rx);
    }

    let rnx = nx;
    let rny = ny;
    let rnz = nz;
    let hasSmoothNormal = false;
    if (
      tri.smoothNormals &&
      nx * tri.normal[0] + ny * tri.normal[1] + nz * tri.normal[2] > 0.55
    ) {
      closestPointOnTriangle(
        ball.position[0],
        ball.position[1],
        ball.position[2],
        tri.a,
        tri.b,
        tri.c,
        this.scratchClosest
      );
      if (
        interpolateTriangleSmoothNormal(
          tri,
          this.scratchClosest[0],
          this.scratchClosest[1],
          this.scratchClosest[2],
          this.scratchSmoothNormal
        )
      ) {
        rnx = this.scratchSmoothNormal[0];
        rny = this.scratchSmoothNormal[1];
        rnz = this.scratchSmoothNormal[2];
        hasSmoothNormal = true;
      }
    }

    const relVn =
      (ball.velocity[0] - ovx) * rnx +
      (ball.velocity[1] - ovy) * rny +
      (ball.velocity[2] - ovz) * rnz;
    if (tri.material === 'water') {
      this.recordWaterFlowAcc(acc, tri.waterFlow);
      if (relVn < 0) {
        const impactSpeed = -relVn;
        const horizSpeed = detHypot2(ball.velocity[0], ball.velocity[2]);
        const canSkim =
          !ball.inWater &&
          rny > 0.72 &&
          horizSpeed >= 2.8 &&
          impactSpeed <= horizSpeed * 0.55;
        if (canSkim) {
          const skipUp = Math.max(
            0.72,
            impactSpeed * 0.48 + horizSpeed * 0.14
          );
          ball.velocity[0] *= 0.8;
          ball.velocity[2] *= 0.8;
          ball.velocity[1] = Math.max(ball.velocity[1], skipUp);
          acc.skimmedThisStep = true;
          if (ball.splashCooldown <= 0) {
            ball.splashCooldown = 0.06;
            this.emit({
              type: 'water_splash',
              ballId: ball.id,
              position: [ball.position[0], ball.position[1], ball.position[2]],
              intensity: Math.min(1, horizSpeed / 6.5),
              skimmed: true,
            });
          }
        } else {
          const wasInWater = ball.inWater;
          ball.inWater = true;
          const wf = tri.waterFlow;
          const isFlowing = Boolean(
            wf && wf[0] * wf[0] + wf[1] * wf[1] + wf[2] * wf[2] > 0.0225
          );
          if (isFlowing && ny > 0.5 && relVn < 0) {
            // Flowing river supports vertical weight while carrying ball downstream,
            // without acting like a brick wall at horizontal pond/river edges!
            ball.velocity[1] -= relVn * ny;
          }
          if (!wasInWater) {
            ball.waterRestTimer = 0;
            ball.waterDriftTimer = 0;
            const entrySpeed = detHypot3(
              ball.velocity[0],
              ball.velocity[1],
              ball.velocity[2]
            );
            if (isFlowing) {
              ball.velocity[0] *= 0.58;
              ball.velocity[1] *= 0.58;
              ball.velocity[2] *= 0.58;
            }
            if (ball.splashCooldown <= 0) {
              ball.splashCooldown = 0.12;
              this.emit({
                type: 'water_splash',
                ballId: ball.id,
                position: [
                  ball.position[0],
                  ball.position[1],
                  ball.position[2],
                ],
                intensity: Math.max(
                  0.22,
                  Math.min(1, (entrySpeed + impactSpeed) / 4.2)
                ),
                skimmed: false,
              });
            }
          }
        }
      }
    } else if (tri.material === 'lava') {
      // Never bounce/stop horizontally on the edge of a lava pool; sink cleanly into it!
    } else if (relVn < 0) {
      const impactSpeed = -relVn;
      const relSpeed = detHypot3(
        ball.velocity[0] - ovx,
        ball.velocity[1] - ovy,
        ball.velocity[2] - ovz
      );
      const isSmoothGrazing =
        Boolean(tri.smoothSeam) &&
        !isDynamicHit &&
        relSpeed > 0.25 &&
        (hasSmoothNormal
          ? tri.normal[1] > 0.45
            ? impactSpeed < relSpeed * 0.25
            : impactSpeed < relSpeed * 0.22
          : (tri.normal[1] < 0.75 && impactSpeed < relSpeed * 0.25) ||
            (tri.material === 'wood_bumper' && impactSpeed < relSpeed * 0.12));
      const restFactor = isSmoothGrazing
        ? 0
        : impactSpeed <= 0.25
          ? 0
          : impactSpeed >= 0.3
            ? 1
            : (impactSpeed - 0.25) / 0.05;
      const baseRestitution =
        tri.customRestitution !== undefined
          ? tri.customRestitution
          : props.restitution;
      const restitution = restFactor * baseRestitution;

      ball.velocity[0] -= (1 + restitution) * relVn * rnx;
      ball.velocity[1] -= (1 + restitution) * relVn * rny;
      ball.velocity[2] -= (1 + restitution) * relVn * rnz;

      if (!isSmoothGrazing && impactSpeed > 0.35 && props.tangentialDamping > 0) {
        const dampFactor =
          impactSpeed >= 0.42 ? 1 : (impactSpeed - 0.35) / 0.07;
        const newRelVn =
          (ball.velocity[0] - ovx) * rnx +
          (ball.velocity[1] - ovy) * rny +
          (ball.velocity[2] - ovz) * rnz;
        const tvx = ball.velocity[0] - ovx - newRelVn * rnx;
        const tvy = ball.velocity[1] - ovy - newRelVn * rny;
        const tvz = ball.velocity[2] - ovz - newRelVn * rnz;
        const damp = props.tangentialDamping * dampFactor;
        ball.velocity[0] -= tvx * damp;
        ball.velocity[1] -= tvy * damp;
        ball.velocity[2] -= tvz * damp;
      }

      if (!isSmoothGrazing && impactSpeed > acc.maxBounceSpeed) {
        acc.maxBounceSpeed = impactSpeed;
        acc.bounceMaterial = tri.material;
      }
    }

    // Zero-bounce non-penetration guard when smooth normal tilts slightly away from geometric face
    if (
      hasSmoothNormal &&
      tri.material !== 'water' &&
      tri.material !== 'lava'
    ) {
      const geomRelVn =
        (ball.velocity[0] - ovx) * nx +
        (ball.velocity[1] - ovy) * ny +
        (ball.velocity[2] - ovz) * nz;
      if (geomRelVn < 0) {
        ball.velocity[0] -= geomRelVn * nx;
        ball.velocity[1] -= geomRelVn * ny;
        ball.velocity[2] -= geomRelVn * nz;
      }
    }

    if (rny > 0.45 && !(tri.material === 'water' && acc.skimmedThisStep)) {
      this.recordGroundContactAcc(
        ball,
        acc,
        rnx,
        rny,
        rnz,
        tri.material,
        Boolean(tri.offCourse),
        tri.customFriction,
        tri.motion,
        ovx,
        ovy,
        ovz
      );
    }
  }

  /**
   * Unified earliest-collision-first continuous swept TOI step for 2+ balls when
   * `ballCollisions` is enabled. Traces rays against BOTH static/dynamic triangles
   * AND all collidable balls, always advancing every moving ball synchronously to
   * the earliest hit (wall OR ball) before resolving and continuing `remainingDt`.
   */
  private stepCoupledBalls(dt: number): void {
    this.scratchBallList.length = 0;
    this.scratchCollisionEvents.length = 0;

    for (const ball of this.balls.values()) {
      if (ball.teeGhost && !this.isIntersectingTee(ball.position)) {
        ball.teeGhost = false;
      }
      if (ball.sunk || !ball.inPlay) continue;
      if (ball.sinkingLiquid !== null) {
        this.stepSinkingBall(ball, dt);
        continue;
      }
      this.scratchBallList.push(ball);
    }

    const n = this.scratchBallList.length;
    if (n === 0) return;

    // Canonical owner order guarantees identical multi-ball tie-breaking across all peers
    this.scratchBallList.sort((a, b) => {
      const ka = a.ownerId ?? a.id;
      const kb = b.ownerId ?? b.id;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });

    let anyMoving = false;
    for (let i = 0; i < n; i++) {
      const b = this.scratchBallList[i];
      const acc = this.getStepAcc(i);
      this.resetStepAcc(b, acc);
      if (!b.atRest) {
        anyMoving = true;
        this.applyGravityAndClamp(b, dt);
      }
    }

    const SKIN_EPS = 0.00025;
    const combinedRadius = BALL_RADIUS * 2;
    const staticCount = this.bvh.triangles.length;

    if (anyMoving) {
      let remainingDt = dt;
      const maxToiIters = Math.max(8, n * 4);

      for (let iter = 0; iter < maxToiIters && remainingDt > 1e-7; iter++) {
        let hasMover = false;
        for (let i = 0; i < n; i++) {
          if (!this.scratchBallList[i].atRest) {
            hasMover = true;
            break;
          }
        }
        if (!hasMover) break;

        let bestKind: 0 | 1 | 2 = 0; // 0 = none, 1 = triangle, 2 = ball-ball
        let bestT = 1.0001;
        let bestTriBallIdx = -1;
        let bestTriIndex = -1;
        let bestTriNx = 0;
        let bestTriNy = 1;
        let bestTriNz = 0;
        let bestBallAIdx = -1;
        let bestBallBIdx = -1;

        // A. Earliest swept ball-vs-triangle hit across all moving balls
        const pad = BALL_RADIUS + 0.015;
        for (let i = 0; i < n; i++) {
          const b = this.scratchBallList[i];
          if (b.atRest) continue;
          const dx = b.velocity[0] * remainingDt;
          const dy = b.velocity[1] * remainingDt;
          const dz = b.velocity[2] * remainingDt;
          if (dx * dx + dy * dy + dz * dz < 1e-14) continue;

          const p0x = b.position[0];
          const p0y = b.position[1];
          const p0z = b.position[2];
          const scaleT = bestT < 1 ? bestT : 1;
          const p1x = p0x + dx * scaleT;
          const p1y = p0y + dy * scaleT;
          const p1z = p0z + dz * scaleT;

          this.candidateIndices.length = 0;
          this.bvh.queryAABB(
            Math.min(p0x, p1x) - pad,
            Math.min(p0y, p1y) - pad,
            Math.min(p0z, p1z) - pad,
            Math.max(p0x, p1x) + pad,
            Math.max(p0y, p1y) + pad,
            Math.max(p0z, p1z) + pad,
            this.candidateIndices
          );

          this.scratchHit.t = bestT;
          this.scratchHit.triIndex = -1;

          for (let c = 0; c < this.candidateIndices.length; c++) {
            const triIdx = this.candidateIndices[c];
            sweepSphereAgainstTriangle(
              p0x,
              p0y,
              p0z,
              dx,
              dy,
              dz,
              BALL_RADIUS,
              this.bvh.triangles[triIdx],
              triIdx,
              this.scratchHit
            );
          }

          const qMinX = Math.min(p0x, p1x) - pad;
          const qMinY = Math.min(p0y, p1y) - pad;
          const qMinZ = Math.min(p0z, p1z) - pad;
          const qMaxX = Math.max(p0x, p1x) + pad;
          const qMaxY = Math.max(p0y, p1y) + pad;
          const qMaxZ = Math.max(p0z, p1z) + pad;
          this.queryDynamicAABB(qMinX, qMinY, qMinZ, qMaxX, qMaxY, qMaxZ);
          for (let d = 0; d < this.dynamicCandidateIndices.length; d++) {
            const dIdx = this.dynamicCandidateIndices[d];
            sweepSphereAgainstTriangle(
              p0x,
              p0y,
              p0z,
              dx,
              dy,
              dz,
              BALL_RADIUS,
              this.dynamicTriangles[dIdx],
              staticCount + dIdx,
              this.scratchHit
            );
          }

          if (this.scratchHit.triIndex >= 0 && this.scratchHit.t < bestT) {
            bestT = this.scratchHit.t;
            bestKind = 1;
            bestTriBallIdx = i;
            bestTriIndex = this.scratchHit.triIndex;
            bestTriNx = this.scratchHit.normalX;
            bestTriNy = this.scratchHit.normalY;
            bestTriNz = this.scratchHit.normalZ;
          }
        }

        // B. Earliest swept ball-vs-ball hit across all collidable pairs
        for (let i = 0; i < n; i++) {
          const a = this.scratchBallList[i];
          for (let j = i + 1; j < n; j++) {
            const b = this.scratchBallList[j];
            if (a.atRest && b.atRest) continue;
            if (!this.canBallsCollide(a, b)) continue;

            const dax = a.atRest ? 0 : a.velocity[0] * remainingDt;
            const day = a.atRest ? 0 : a.velocity[1] * remainingDt;
            const daz = a.atRest ? 0 : a.velocity[2] * remainingDt;
            const dbx = b.atRest ? 0 : b.velocity[0] * remainingDt;
            const dby = b.atRest ? 0 : b.velocity[1] * remainingDt;
            const dbz = b.atRest ? 0 : b.velocity[2] * remainingDt;

            const tBall = sweepSphereAgainstSphere(
              a.position[0],
              a.position[1],
              a.position[2],
              dax,
              day,
              daz,
              b.position[0],
              b.position[1],
              b.position[2],
              dbx,
              dby,
              dbz,
              combinedRadius,
              bestT
            );
            if (tBall >= 0 && tBall < bestT) {
              bestT = tBall;
              bestKind = 2;
              bestBallAIdx = i;
              bestBallBIdx = j;
            }
          }
        }

        if (bestKind === 0 || bestT > 1) {
          // Free path for all moving balls over the rest of this substep!
          for (let i = 0; i < n; i++) {
            const b = this.scratchBallList[i];
            if (b.atRest) continue;
            b.position[0] += b.velocity[0] * remainingDt;
            b.position[1] += b.velocity[1] * remainingDt;
            b.position[2] += b.velocity[2] * remainingDt;
            if (b.teeGhost && !this.isIntersectingTee(b.position)) {
              b.teeGhost = false;
            }
          }
          break;
        }

        // Advance ALL moving balls synchronously to the exact earliest TOI
        const hitT = Math.max(0, bestT);
        const advanceDt = remainingDt * hitT;
        if (advanceDt > 0) {
          for (let i = 0; i < n; i++) {
            const b = this.scratchBallList[i];
            if (b.atRest) continue;
            b.position[0] += b.velocity[0] * advanceDt;
            b.position[1] += b.velocity[1] * advanceDt;
            b.position[2] += b.velocity[2] * advanceDt;
            if (b.teeGhost && !this.isIntersectingTee(b.position)) {
              b.teeGhost = false;
            }
          }
        }

        if (bestKind === 1) {
          const hitBall = this.scratchBallList[bestTriBallIdx];
          const hitAcc = this.getStepAcc(bestTriBallIdx);
          const isDynamicHit = bestTriIndex >= staticCount;
          const tri = isDynamicHit
            ? this.dynamicTriangles[bestTriIndex - staticCount]
            : this.bvh.triangles[bestTriIndex];

          let nx = bestTriNx;
          let ny = bestTriNy;
          let nz = bestTriNz;
          const alignWithFace =
            nx * tri.normal[0] + ny * tri.normal[1] + nz * tri.normal[2];
          if (tri.smoothSeam && alignWithFace > 0.62) {
            nx = tri.normal[0];
            ny = tri.normal[1];
            nz = tri.normal[2];
          }

          hitBall.position[0] += nx * SKIN_EPS;
          hitBall.position[1] += ny * SKIN_EPS;
          hitBall.position[2] += nz * SKIN_EPS;

          this.applySweptTriangleHit(
            hitBall,
            hitAcc,
            tri,
            isDynamicHit,
            nx,
            ny,
            nz
          );
        } else {
          const ballA = this.scratchBallList[bestBallAIdx];
          const ballB = this.scratchBallList[bestBallBIdx];
          const aWasAtRest = ballA.atRest;
          const bWasAtRest = ballB.atRest;
          if (aWasAtRest && ballA.ridingOwnerId) {
            const mA = this.dynamicMotionById.get(ballA.ridingOwnerId);
            if (mA) {
              computeDynamicSurfaceVelocity(
                mA,
                ballA.position[0],
                ballA.position[1],
                ballA.position[2],
                ballA.velocity
              );
            }
          }
          if (bWasAtRest && ballB.ridingOwnerId) {
            const mB = this.dynamicMotionById.get(ballB.ridingOwnerId);
            if (mB) {
              computeDynamicSurfaceVelocity(
                mB,
                ballB.position[0],
                ballB.position[1],
                ballB.position[2],
                ballB.velocity
              );
            }
          }
          const collided = resolveSweptBallPairCollision(
            ballA,
            ballB,
            SKIN_EPS,
            this.scratchCollisionEvents
          );
          if (collided) {
            if (aWasAtRest) {
              ballA.ridingOwnerId = null;
              ballA.sleepTimer = 0;
              ballA.slowSettleTimer = 0;
              ballA.stuckTimer = 0;
              ballA.grounded = false;
            }
            if (bWasAtRest) {
              ballB.ridingOwnerId = null;
              ballB.sleepTimer = 0;
              ballB.slowSettleTimer = 0;
              ballB.stuckTimer = 0;
              ballB.grounded = false;
            }
          } else {
            if (aWasAtRest && ballA.ridingOwnerId) {
              ballA.velocity[0] = 0;
              ballA.velocity[1] = 0;
              ballA.velocity[2] = 0;
            }
            if (bWasAtRest && ballB.ridingOwnerId) {
              ballB.velocity[0] = 0;
              ballB.velocity[1] = 0;
              ballB.velocity[2] = 0;
            }
          }
        }

        remainingDt *= 1 - hitT;
      }
    }

    // Emit swept TOI ball_hit events in chronological order before post-TOI wall/bounce emits
    for (let i = 0; i < this.scratchCollisionEvents.length; i++) {
      this.emit({ type: 'ball_hit', pair: this.scratchCollisionEvents[i] });
    }
    this.scratchCollisionEvents.length = 0;

    // Finish phases 3–6 (resting depenetration, cup, water, friction, sleep, OOB) for every moving ball
    for (let i = 0; i < n; i++) {
      const b = this.scratchBallList[i];
      if (b.sunk || b.atRest || !b.inPlay) continue;
      this.finishBallAfterToi(b, this.getStepAcc(i), dt);
    }

    // Safety-net discrete separation/impulse pass in case wall depenetration nudged
    // two balls into micro-overlap at the end of the substep
    const minDistSq = combinedRadius * combinedRadius;
    for (let i = 0; i < n; i++) {
      const a = this.scratchBallList[i];
      for (let j = i + 1; j < n; j++) {
        const b = this.scratchBallList[j];
        if (a.atRest && b.atRest) continue;
        if (!this.canBallsCollide(a, b)) continue;
        const dx = b.position[0] - a.position[0];
        const dy = b.position[1] - a.position[1];
        const dz = b.position[2] - a.position[2];
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq >= minDistSq || distSq < 1e-12) continue;
        const aWasAtRest = a.atRest;
        const bWasAtRest = b.atRest;
        const collided = resolveSweptBallPairCollision(
          a,
          b,
          0,
          this.scratchCollisionEvents
        );
        if (collided) {
          if (aWasAtRest) {
            a.sleepTimer = 0;
            a.slowSettleTimer = 0;
            a.stuckTimer = 0;
          }
          if (bWasAtRest) {
            b.sleepTimer = 0;
            b.slowSettleTimer = 0;
            b.stuckTimer = 0;
          }
        }
      }
    }

    for (let i = 0; i < this.scratchCollisionEvents.length; i++) {
      this.emit({ type: 'ball_hit', pair: this.scratchCollisionEvents[i] });
    }
  }

  private pushPreviousSafePosition(ball: BallState, pos: Vec3Tuple): void {
    const prev = ball.previousSafePositions[ball.previousSafePositions.length - 1];
    if (
      prev &&
      detHypot3(pos[0] - prev[0], pos[1] - prev[1], pos[2] - prev[2]) <= 0.02
    ) {
      return;
    }
    ball.previousSafePositions.push([pos[0], pos[1], pos[2]]);
    if (ball.previousSafePositions.length > 24) {
      ball.previousSafePositions.shift();
    }
  }

  /**
   * Returns true if the ball can be manually reset to an earlier safe lie.
   * Disabled on the initial tee (when at rest with no prior shot position),
   * enabled while mid-shot (resets to current shot's origin) or after settling
   * at a new spot (resets to the previous shot's safe lie in case the current
   * spot is unplayable/trapped).
   */
  canResetBallToLastSafe(id: string): boolean {
    const ball = this.balls.get(id);
    if (!ball || ball.sunk) return false;
    if (!ball.atRest) return true;
    return ball.previousSafePositions.length > 0;
  }

  /**
   * Returns true if the next manual reset for this ball is free (0 extra
   * strokes) because the player already paid a manual reset penalty since
   * their last putt.
   */
  isNextResetFree(id: string): boolean {
    const ball = this.balls.get(id);
    if (!ball || ball.sunk) return false;
    return Boolean(ball.resetPenaltyPaid);
  }

  /**
   * Manually resets a ball back to its previous safe lie with a +1 stroke penalty,
   * identical to an out-of-bounds reset (helpful if a ball ever gets wedged or
   * trapped in an unplayable spot). If the ball is already at rest in a spot the
   * engine considered "safe", steps back to the safe position prior to the last putt.
   * Returns false (no penalty) if the ball is already on the initial tee.
   */
  resetBallToLastSafe(id: string): boolean {
    const ball = this.balls.get(id);
    if (!ball || !this.canResetBallToLastSafe(id)) return false;
    if (ball.atRest) {
      const prev = ball.previousSafePositions.pop();
      if (!prev) return false;
      ball.lastSafePosition[0] = prev[0];
      ball.lastSafePosition[1] = prev[1];
      ball.lastSafePosition[2] = prev[2];
      ball.lastSafeRidingOwnerId = null;
    }
    this.resetBallOob(ball, 'manual');
    return true;
  }

  private resetBallOob(
    ball: BallState,
    reason: 'fall' | 'water' | 'lava' | 'hazard' | 'off_green' | 'manual'
  ): void {
    if (ball.lastSafeRidingOwnerId) {
      const safeMotion = this.dynamicMotionById.get(ball.lastSafeRidingOwnerId);
      if (safeMotion && safeMotion.worldMatrix) {
        transformPointByMatrix4(
          safeMotion.worldMatrix,
          ball.lastSafeRidingLocalPos[0],
          ball.lastSafeRidingLocalPos[1],
          ball.lastSafeRidingLocalPos[2],
          ball.lastSafePosition
        );
        ball.ridingOwnerId = ball.lastSafeRidingOwnerId;
        ball.ridingLocalPos[0] = ball.lastSafeRidingLocalPos[0];
        ball.ridingLocalPos[1] = ball.lastSafeRidingLocalPos[1];
        ball.ridingLocalPos[2] = ball.lastSafeRidingLocalPos[2];
        ball.ridingLocalNormal[0] = 0;
        ball.ridingLocalNormal[1] = 1;
        ball.ridingLocalNormal[2] = 0;
      } else {
        ball.ridingOwnerId = null;
        ball.lastSafeRidingOwnerId = null;
      }
    } else {
      ball.ridingOwnerId = null;
    }
    ball.position[0] = ball.lastSafePosition[0];
    ball.position[1] = ball.lastSafePosition[1];
    ball.position[2] = ball.lastSafePosition[2];
    ball.velocity[0] = 0;
    ball.velocity[1] = 0;
    ball.velocity[2] = 0;
    ball.atRest = true;
    ball.grounded = true;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.stuckAnchorPos[0] = ball.position[0];
    ball.stuckAnchorPos[1] = ball.position[1];
    ball.stuckAnchorPos[2] = ball.position[2];
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.boostTimeUsed = 0;
    const freeManualReset =
      reason === 'manual' && Boolean(ball.resetPenaltyPaid);
    const penaltyStrokes = freeManualReset ? 0 : 1;
    ball.strokes += penaltyStrokes;
    if (reason === 'manual') {
      ball.resetPenaltyPaid = true;
    }
    ball.teeGhost = this.isIntersectingTee(ball.position);
    if (this.keepOobBallsOffCourse && reason !== 'manual') {
      ball.oobOffCourse = true;
      ball.inPlay = false;
    } else {
      ball.oobOffCourse = false;
      if (!ball.teeGhost) {
        this.markOverlappingPairsForBall(ball);
      }
    }
    this.emit({ type: 'oob', ballId: ball.id, reason, penaltyStrokes });
  }

  private beginSinkingInLiquid(
    ball: BallState,
    liquid: 'water' | 'lava',
    surfaceY: number,
    emitSplash: boolean,
    intensity?: number
  ): void {
    if (ball.sinkingLiquid !== null) return;
    ball.sinkingLiquid = liquid;
    ball.sinkSurfaceY = surfaceY;
    ball.sinkTimer = 0;
    ball.inWater = true;
    ball.grounded = false;
    ball.ridingOwnerId = null;
    ball.waterRestTimer = 0;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.stuckTimer = 0;

    const entrySpd = detHypot3(
      ball.velocity[0],
      ball.velocity[1],
      ball.velocity[2]
    );
    if (liquid === 'lava') {
      ball.velocity[0] *= 0.45;
      ball.velocity[2] *= 0.45;
      ball.velocity[1] = Math.min(ball.velocity[1] * 0.3, -0.16);
    } else {
      ball.velocity[0] *= 0.82;
      ball.velocity[2] *= 0.82;
      ball.velocity[1] = Math.min(ball.velocity[1] * 0.5, -0.24);
    }

    if (emitSplash && ball.splashCooldown <= 0) {
      ball.splashCooldown = 0.12;
      this.emit({
        type: 'water_splash',
        ballId: ball.id,
        position: [ball.position[0], surfaceY, ball.position[2]],
        intensity:
          intensity ??
          (liquid === 'lava'
            ? 1.0
            : Math.max(0.22, Math.min(1, entrySpd / 4.0))),
        skimmed: false,
        ...(liquid === 'lava' ? { material: 'lava' as const } : {}),
      });
    }
  }

  private stepSinkingBall(ball: BallState, dt: number): void {
    const liquid = ball.sinkingLiquid;
    if (!liquid) return;
    ball.sinkTimer += dt;
    ball.grounded = false;
    const isLava = liquid === 'lava';
    const subGravity = this.gravity * (isLava ? 0.35 : 0.55);
    const horizDrag = isLava ? 6.5 : 2.6;
    const vertDrag = isLava ? 7.5 : 3.6;
    const sinkDuration = isLava ? 0.6 : 0.85;

    // Buoyancy-reduced gravity + viscous underwater/molten drag
    ball.velocity[1] -= subGravity * dt;
    const hDecay = detExp(-horizDrag * dt);
    const vDecay = detExp(-vertDrag * dt);
    ball.velocity[0] *= hDecay;
    ball.velocity[2] *= hDecay;
    ball.velocity[1] *= vDecay;

    // Continuous swept collision against solid ground/banks BELOW the liquid surface
    // (skipping only 'water' and 'lava' sheets so the ball sinks through the surface
    // and rolls cleanly along the submerged pond bed / underwater banks!)
    let remainingDt = dt;
    const SKIN_EPS = 0.00025;
    const staticCount = this.bvh.triangles.length;
    const subRestitution = isLava ? 0.04 : 0.14;
    let groundedOnBed = false;
    let bedNx = 0;
    let bedNy = 1;
    let bedNz = 0;

    for (let iter = 0; iter < 3 && remainingDt > 1e-7; iter++) {
      const dx = ball.velocity[0] * remainingDt;
      const dy = ball.velocity[1] * remainingDt;
      const dz = ball.velocity[2] * remainingDt;
      if (dx * dx + dy * dy + dz * dz < 1e-14) break;

      const p0x = ball.position[0];
      const p0y = ball.position[1];
      const p0z = ball.position[2];
      const p1x = p0x + dx;
      const p1y = p0y + dy;
      const p1z = p0z + dz;
      const pad = BALL_RADIUS + 0.015;

      this.candidateIndices.length = 0;
      this.bvh.queryAABB(
        Math.min(p0x, p1x) - pad,
        Math.min(p0y, p1y) - pad,
        Math.min(p0z, p1z) - pad,
        Math.max(p0x, p1x) + pad,
        Math.max(p0y, p1y) + pad,
        Math.max(p0z, p1z) + pad,
        this.candidateIndices
      );

      this.scratchHit.t = 1.0001;
      this.scratchHit.triIndex = -1;

      for (let i = 0; i < this.candidateIndices.length; i++) {
        const triIdx = this.candidateIndices[i];
        const tri = this.bvh.triangles[triIdx];
        if (tri.material === 'water' || tri.material === 'lava') continue;
        sweepSphereAgainstTriangle(
          p0x,
          p0y,
          p0z,
          dx,
          dy,
          dz,
          BALL_RADIUS,
          tri,
          triIdx,
          this.scratchHit
        );
      }

      if (this.dynamicGroups.length > 0) {
        this.queryDynamicAABB(
          Math.min(p0x, p1x) - pad,
          Math.min(p0y, p1y) - pad,
          Math.min(p0z, p1z) - pad,
          Math.max(p0x, p1x) + pad,
          Math.max(p0y, p1y) + pad,
          Math.max(p0z, p1z) + pad
        );
        for (let i = 0; i < this.dynamicCandidateIndices.length; i++) {
          const dIdx = this.dynamicCandidateIndices[i];
          const tri = this.dynamicTriangles[dIdx];
          if (tri.material === 'water' || tri.material === 'lava') continue;
          sweepSphereAgainstTriangle(
            p0x,
            p0y,
            p0z,
            dx,
            dy,
            dz,
            BALL_RADIUS,
            tri,
            staticCount + dIdx,
            this.scratchHit
          );
        }
      }

      if (this.scratchHit.triIndex < 0 || this.scratchHit.t > 1) {
        ball.position[0] = p1x;
        ball.position[1] = p1y;
        ball.position[2] = p1z;
        break;
      }

      const hitT = Math.max(0, this.scratchHit.t);
      const nx = this.scratchHit.normalX;
      const ny = this.scratchHit.normalY;
      const nz = this.scratchHit.normalZ;

      ball.position[0] = p0x + dx * hitT + nx * SKIN_EPS;
      ball.position[1] = p0y + dy * hitT + ny * SKIN_EPS;
      ball.position[2] = p0z + dz * hitT + nz * SKIN_EPS;

      const vn =
        ball.velocity[0] * nx +
        ball.velocity[1] * ny +
        ball.velocity[2] * nz;
      if (vn < 0) {
        const rest = -vn > 0.25 ? subRestitution : 0;
        ball.velocity[0] -= (1 + rest) * vn * nx;
        ball.velocity[1] -= (1 + rest) * vn * ny;
        ball.velocity[2] -= (1 + rest) * vn * nz;
      }
      if (ny > 0.45) {
        groundedOnBed = true;
        bedNx = nx;
        bedNy = ny;
        bedNz = nz;
      }
      remainingDt *= 1 - hitT;
    }

    // Discrete depenetration pass against non-liquid ground/bank triangles
    const qPad = BALL_RADIUS + 0.015;
    this.candidateIndices.length = 0;
    this.bvh.queryAABB(
      ball.position[0] - qPad,
      ball.position[1] - qPad,
      ball.position[2] - qPad,
      ball.position[0] + qPad,
      ball.position[1] + qPad,
      ball.position[2] + qPad,
      this.candidateIndices
    );

    const resolveDepenTri = (tri: PhysicsTriangle) => {
      if (tri.material === 'water' || tri.material === 'lava') return;
      closestPointOnTriangle(
        ball.position[0],
        ball.position[1],
        ball.position[2],
        tri.a,
        tri.b,
        tri.c,
        this.scratchClosest
      );
      const cx = ball.position[0] - this.scratchClosest[0];
      const cy = ball.position[1] - this.scratchClosest[1];
      const cz = ball.position[2] - this.scratchClosest[2];
      const distSq = cx * cx + cy * cy + cz * cz;
      if (!(distSq < BALL_RADIUS * BALL_RADIUS)) return;

      let nx: number;
      let ny: number;
      let nz: number;
      let pen: number;
      if (distSq < 1e-12) {
        nx = tri.normal[0];
        ny = tri.normal[1];
        nz = tri.normal[2];
        pen = BALL_RADIUS;
      } else {
        const dist = Math.sqrt(distSq);
        nx = cx / dist;
        ny = cy / dist;
        nz = cz / dist;
        pen = BALL_RADIUS - dist;
      }
      if (nx * tri.normal[0] + ny * tri.normal[1] + nz * tri.normal[2] < -0.1) {
        return;
      }
      ball.position[0] += nx * pen;
      ball.position[1] += ny * pen;
      ball.position[2] += nz * pen;
      const vn =
        ball.velocity[0] * nx +
        ball.velocity[1] * ny +
        ball.velocity[2] * nz;
      if (vn < 0) {
        ball.velocity[0] -= vn * nx;
        ball.velocity[1] -= vn * ny;
        ball.velocity[2] -= vn * nz;
      }
      if (ny > 0.45) {
        groundedOnBed = true;
        bedNx = nx;
        bedNy = ny;
        bedNz = nz;
      }
    };

    for (let i = 0; i < this.candidateIndices.length; i++) {
      resolveDepenTri(this.bvh.triangles[this.candidateIndices[i]]);
    }
    if (this.dynamicGroups.length > 0) {
      const dPad = BALL_RADIUS + 0.02;
      this.queryDynamicAABB(
        ball.position[0] - dPad,
        ball.position[1] - dPad,
        ball.position[2] - dPad,
        ball.position[0] + dPad,
        ball.position[1] + dPad,
        ball.position[2] + dPad
      );
      for (let i = 0; i < this.dynamicCandidateIndices.length; i++) {
        resolveDepenTri(this.dynamicTriangles[this.dynamicCandidateIndices[i]]);
      }
    }

    if (groundedOnBed) {
      ball.grounded = true;
      ball.groundNormal[0] = bedNx;
      ball.groundNormal[1] = bedNy;
      ball.groundNormal[2] = bedNz;
      // Gentle underwater rolling friction on the submerged pond bed
      const vn =
        ball.velocity[0] * bedNx +
        ball.velocity[1] * bedNy +
        ball.velocity[2] * bedNz;
      const tx = ball.velocity[0] - vn * bedNx;
      const ty = ball.velocity[1] - vn * bedNy;
      const tz = ball.velocity[2] - vn * bedNz;
      const tSpd = detHypot3(tx, ty, tz);
      if (tSpd > 1e-4) {
        const bedFriction = (isLava ? 0.55 : 0.14) * subGravity * bedNy;
        const drop = Math.min(tSpd, bedFriction * dt);
        const keep = (tSpd - drop) / tSpd;
        ball.velocity[0] = tx * keep + vn * bedNx;
        ball.velocity[1] = ty * keep + vn * bedNy;
        ball.velocity[2] = tz * keep + vn * bedNz;
      }
    }

    if (ball.sinkTimer >= sinkDuration) {
      this.resetBallOob(ball, liquid);
    }
  }

  private stepSingleBall(ball: BallState, dt: number): void {
    if (ball.sinkingLiquid !== null) {
      this.stepSinkingBall(ball, dt);
      return;
    }
    const acc = this.getStepAcc(0);
    this.resetStepAcc(ball, acc);
    this.applyGravityAndClamp(ball, dt);

    // 2. Continuous Swept Sphere-Triangle TOI Loop:
    // Traces the exact ray from previous position to next position, resolves
    // the earliest hit right at P(tHit), reflects velocity, and continues the
    // remaining fraction of dt (up to 4 reflections per substep -> zero tunneling!).
    let remainingDt = dt;
    const SKIN_EPS = 0.00025;

    for (let bounceIter = 0; bounceIter < 4 && remainingDt > 1e-7; bounceIter++) {
      const dx = ball.velocity[0] * remainingDt;
      const dy = ball.velocity[1] * remainingDt;
      const dz = ball.velocity[2] * remainingDt;
      const dispSq = dx * dx + dy * dy + dz * dz;
      if (dispSq < 1e-14) break;

      const p0x = ball.position[0];
      const p0y = ball.position[1];
      const p0z = ball.position[2];
      const p1x = p0x + dx;
      const p1y = p0y + dy;
      const p1z = p0z + dz;

      const pad = BALL_RADIUS + 0.015;
      this.candidateIndices.length = 0;
      const sMinX = Math.min(p0x, p1x) - pad;
      const sMinY = Math.min(p0y, p1y) - pad;
      const sMinZ = Math.min(p0z, p1z) - pad;
      const sMaxX = Math.max(p0x, p1x) + pad;
      const sMaxY = Math.max(p0y, p1y) + pad;
      const sMaxZ = Math.max(p0z, p1z) + pad;
      this.bvh.queryAABB(
        sMinX,
        sMinY,
        sMinZ,
        sMaxX,
        sMaxY,
        sMaxZ,
        this.candidateIndices
      );

      this.scratchHit.t = 1.0001;
      this.scratchHit.triIndex = -1;

      for (let i = 0; i < this.candidateIndices.length; i++) {
        const triIdx = this.candidateIndices[i];
        const tri = this.bvh.triangles[triIdx];
        sweepSphereAgainstTriangle(
          p0x,
          p0y,
          p0z,
          dx,
          dy,
          dz,
          BALL_RADIUS,
          tri,
          triIdx,
          this.scratchHit
        );
      }

      const staticCount = this.bvh.triangles.length;
      if (this.dynamicGroups.length > 0) {
        this.queryDynamicAABB(sMinX, sMinY, sMinZ, sMaxX, sMaxY, sMaxZ);
        for (let i = 0; i < this.dynamicCandidateIndices.length; i++) {
          const dIdx = this.dynamicCandidateIndices[i];
          sweepSphereAgainstTriangle(
            p0x,
            p0y,
            p0z,
            dx,
            dy,
            dz,
            BALL_RADIUS,
            this.dynamicTriangles[dIdx],
            staticCount + dIdx,
            this.scratchHit
          );
        }
      }

      if (this.scratchHit.triIndex < 0 || this.scratchHit.t > 1) {
        ball.position[0] = p1x;
        ball.position[1] = p1y;
        ball.position[2] = p1z;
        break;
      }

      const hitT = Math.max(0, this.scratchHit.t);
      const isDynamicHit = this.scratchHit.triIndex >= staticCount;
      const tri = isDynamicHit
        ? this.dynamicTriangles[this.scratchHit.triIndex - staticCount]
        : this.bvh.triangles[this.scratchHit.triIndex];
      let nx = this.scratchHit.normalX;
      let ny = this.scratchHit.normalY;
      let nz = this.scratchHit.normalZ;

      const alignWithFace =
        nx * tri.normal[0] + ny * tri.normal[1] + nz * tri.normal[2];
      if (tri.smoothSeam && alignWithFace > 0.62) {
        nx = tri.normal[0];
        ny = tri.normal[1];
        nz = tri.normal[2];
      }

      ball.position[0] = p0x + dx * hitT + nx * SKIN_EPS;
      ball.position[1] = p0y + dy * hitT + ny * SKIN_EPS;
      ball.position[2] = p0z + dz * hitT + nz * SKIN_EPS;

      this.applySweptTriangleHit(ball, acc, tri, isDynamicHit, nx, ny, nz);

      remainingDt *= 1 - hitT;
    }

    this.finishBallAfterToi(ball, acc, dt);
  }

  private finishBallAfterToi(
    ball: BallState,
    acc: BallStepAcc,
    dt: number
  ): void {
    const prevPosX = acc.prevPosX;
    const prevPosY = acc.prevPosY;
    const prevPosZ = acc.prevPosZ;

    // 3. Resting-contact & multi-corner depenetration pass (keeps grounded balls
    //    flush on slopes & corners and tracks `grounded` reliably every substep).
    const queryRadius = BALL_RADIUS + 0.012;
    this.candidateIndices.length = 0;
    this.bvh.querySphere(
      ball.position[0],
      ball.position[1],
      ball.position[2],
      queryRadius,
      this.candidateIndices
    );
    if (this.dynamicGroups.length > 0) {
      this.queryDynamicAABB(
        ball.position[0] - queryRadius,
        ball.position[1] - queryRadius,
        ball.position[2] - queryRadius,
        ball.position[0] + queryRadius,
        ball.position[1] + queryRadius,
        ball.position[2] + queryRadius
      );
    } else {
      this.dynamicCandidateIndices.length = 0;
    }

    for (let iter = 0; iter < 2; iter++) {
      const totalCands =
        this.candidateIndices.length + this.dynamicCandidateIndices.length;
      for (let i = 0; i < totalCands; i++) {
        const isDynamicTri = i >= this.candidateIndices.length;
        const tri = isDynamicTri
          ? this.dynamicTriangles[
              this.dynamicCandidateIndices[i - this.candidateIndices.length]
            ]
          : this.bvh.triangles[this.candidateIndices[i]];
        closestPointOnTriangle(
          ball.position[0],
          ball.position[1],
          ball.position[2],
          tri.a,
          tri.b,
          tri.c,
          this.scratchClosest
        );

        const dx = ball.position[0] - this.scratchClosest[0];
        const dy = ball.position[1] - this.scratchClosest[1];
        const dz = ball.position[2] - this.scratchClosest[2];
        const distSq = dx * dx + dy * dy + dz * dz;

        if (!(distSq < (BALL_RADIUS + 0.0005) * (BALL_RADIUS + 0.0005))) continue;

        const dist = Math.sqrt(distSq);
        let nx: number;
        let ny: number;
        let nz: number;
        if (dist > 1e-7) {
          nx = dx / dist;
          ny = dy / dist;
          nz = dz / dist;
        } else {
          nx = tri.normal[0];
          ny = tri.normal[1];
          nz = tri.normal[2];
        }

        const alignWithFace =
          nx * tri.normal[0] + ny * tri.normal[1] + nz * tri.normal[2];
        if (alignWithFace < -0.15) continue;

        if (isDynamicTri) {
          acc.hitDynamicObstacle = true;
          if (ny <= 0.45) {
            acc.hitDynamicSideObstacle = true;
          }
        }

        if (tri.smoothSeam && (tri.normal[1] > 0.5 || tri.normal[1] < 0.25) && alignWithFace > 0.55) {
          nx = tri.normal[0];
          ny = tri.normal[1];
          nz = tri.normal[2];
        }

        const wfDep = tri.waterFlow;
        const isFlowingWaterDep =
          tri.material === 'water' &&
          Boolean(
            wfDep &&
              wfDep[0] * wfDep[0] + wfDep[1] * wfDep[1] + wfDep[2] * wfDep[2] >
                0.0225
          );
        const isPenetrableLiquid =
          tri.material === 'lava' ||
          (tri.material === 'water' && !isFlowingWaterDep);

        if (dist < BALL_RADIUS && !isPenetrableLiquid) {
          const pen = BALL_RADIUS - dist;
          ball.position[0] += nx * pen;
          ball.position[1] += ny * pen;
          ball.position[2] += nz * pen;
        }

        const props = SURFACE_PHYSICS[tri.material];
        if (props.isHazard) {
          acc.hitHazard = true;
          if (tri.material === 'water') {
            acc.hitWaterHazard = true;
          } else if (tri.material === 'lava') {
            acc.hitLavaHazard = true;
          }
        }

        let ovx = 0;
        let ovy = 0;
        let ovz = 0;
        if (tri.motion) {
          const m = tri.motion;
          const rx = this.scratchClosest[0] - m.pivot[0];
          const ry = this.scratchClosest[1] - m.pivot[1];
          const rz = this.scratchClosest[2] - m.pivot[2];
          ovx = m.linearVel[0] + (m.angularVel[1] * rz - m.angularVel[2] * ry);
          ovy = m.linearVel[1] + (m.angularVel[2] * rx - m.angularVel[0] * rz);
          ovz = m.linearVel[2] + (m.angularVel[0] * ry - m.angularVel[1] * rx);
        }

        let rnx = nx;
        let rny = ny;
        let rnz = nz;
        let hasSmoothNormal = false;
        if (
          tri.smoothNormals &&
          alignWithFace > 0.55 &&
          interpolateTriangleSmoothNormal(
            tri,
            this.scratchClosest[0],
            this.scratchClosest[1],
            this.scratchClosest[2],
            this.scratchSmoothNormal
          )
        ) {
          rnx = this.scratchSmoothNormal[0];
          rny = this.scratchSmoothNormal[1];
          rnz = this.scratchSmoothNormal[2];
          hasSmoothNormal = true;
        }

        const relVn =
          (ball.velocity[0] - ovx) * rnx +
          (ball.velocity[1] - ovy) * rny +
          (ball.velocity[2] - ovz) * rnz;
        if (tri.material === 'water') {
          if (!acc.skimmedThisStep) {
            this.recordWaterFlowAcc(acc, tri.waterFlow);
            if (isFlowingWaterDep && rny > 0.5 && relVn < 0) {
              ball.velocity[1] -= relVn * rny;
            }
          }
        } else if (tri.material === 'lava') {
          // Do not wall-stop at lava surface edges; let the ball plunge into the molten pool
        } else if (relVn < 0) {
          const impactSpeed = -relVn;
          const relSpeed = detHypot3(
            ball.velocity[0] - ovx,
            ball.velocity[1] - ovy,
            ball.velocity[2] - ovz
          );
          const isSmoothGrazing =
            Boolean(tri.smoothSeam) &&
            !isDynamicTri &&
            relSpeed > 0.25 &&
            (hasSmoothNormal
              ? tri.normal[1] > 0.45
                ? impactSpeed < relSpeed * 0.25
                : impactSpeed < relSpeed * 0.22
              : (tri.normal[1] < 0.75 && impactSpeed < relSpeed * 0.25) ||
                (tri.material === 'wood_bumper' && impactSpeed < relSpeed * 0.12));
          const restFactor = isSmoothGrazing
            ? 0
            : impactSpeed <= 0.25
              ? 0
              : impactSpeed >= 0.3
                ? 1
                : (impactSpeed - 0.25) / 0.05;
          const baseRestitution =
            tri.customRestitution !== undefined
              ? tri.customRestitution
              : props.restitution;
          const restitution = restFactor * baseRestitution;
          ball.velocity[0] -= (1 + restitution) * relVn * rnx;
          ball.velocity[1] -= (1 + restitution) * relVn * rny;
          ball.velocity[2] -= (1 + restitution) * relVn * rnz;
          if (!isSmoothGrazing && impactSpeed > acc.maxBounceSpeed) {
            acc.maxBounceSpeed = impactSpeed;
            acc.bounceMaterial = tri.material;
          }
        }

        if (
          hasSmoothNormal &&
          tri.material !== 'water' &&
          tri.material !== 'lava'
        ) {
          const geomRelVn =
            (ball.velocity[0] - ovx) * nx +
            (ball.velocity[1] - ovy) * ny +
            (ball.velocity[2] - ovz) * nz;
          if (geomRelVn < 0) {
            ball.velocity[0] -= geomRelVn * nx;
            ball.velocity[1] -= geomRelVn * ny;
            ball.velocity[2] -= geomRelVn * nz;
          }
        }

        if (rny > 0.45 && !(tri.material === 'water' && acc.skimmedThisStep)) {
          this.recordGroundContactAcc(
            ball,
            acc,
            rnx,
            rny,
            rnz,
            tri.material,
            Boolean(tri.offCourse),
            tri.customFriction,
            tri.motion,
            ovx,
            ovy,
            ovz
          );
        }
      }
    }

    if (acc.maxBounceSpeed > 0.28) {
      this.emit({
        type: 'bounce',
        ballId: ball.id,
        speed: acc.maxBounceSpeed,
        material: acc.bounceMaterial,
      });
    }

    // 4. Analytical recessed 3D cup rim, inner cylinder wall & bottom capture physics
    const inCup = this.resolveCupPhysics(ball, dt);
    ball.inCup = inCup || ball.sunk;

    // 4b. Deterministic Water Physics (skimming, heavy drag, river current carry, still-water OOB)
    const onWaterSurface =
      !acc.skimmedThisStep &&
      (acc.touchedWater || (ball.grounded && ball.groundMaterial === 'water'));
    if (onWaterSurface && !inCup) {
      if (!ball.inWater) {
        const horizSpeed = detHypot2(ball.velocity[0], ball.velocity[2]);
        if (ball.grounded && horizSpeed >= 2.8) {
          // Ball rolled onto water at high horizontal speed -> skim skip!
          ball.velocity[0] *= 0.8;
          ball.velocity[2] *= 0.8;
          ball.velocity[1] = Math.max(ball.velocity[1], 0.72 + horizSpeed * 0.14);
          ball.grounded = false;
          if (ball.splashCooldown <= 0) {
            ball.splashCooldown = 0.06;
            this.emit({
              type: 'water_splash',
              ballId: ball.id,
              position: [ball.position[0], ball.position[1], ball.position[2]],
              intensity: Math.min(1, horizSpeed / 6.5),
              skimmed: true,
            });
          }
        } else {
          ball.inWater = true;
          ball.waterRestTimer = 0;
          ball.waterDriftTimer = 0;
          if (ball.splashCooldown <= 0) {
            ball.splashCooldown = 0.12;
            const entrySpd = detHypot3(
              ball.velocity[0],
              ball.velocity[1],
              ball.velocity[2]
            );
            this.emit({
              type: 'water_splash',
              ballId: ball.id,
              position: [ball.position[0], ball.position[1], ball.position[2]],
              intensity: Math.max(0.2, Math.min(1, entrySpd / 4.0)),
              skimmed: false,
            });
          }
        }
      }

      if (ball.inWater) {
        const flowSpeed =
          acc.waterFlowSpeedSq > 0 ? Math.sqrt(acc.waterFlowSpeedSq) : 0;

        // Still water (ponds / flat canals): immediately submerge & sink smoothly
        // below the water surface instead of resting on top until reset!
        if (flowSpeed <= 0.15) {
          this.beginSinkingInLiquid(
            ball,
            'water',
            ball.position[1] - BALL_RADIUS,
            true
          );
          return;
        }

        // Flowing rivers & waterfalls: carry downstream with viscous drag
        const WATER_DRAG_RATE = 4.6;
        const decay = detExp(-WATER_DRAG_RATE * dt);
        ball.velocity[0] =
          acc.waterFlowX + (ball.velocity[0] - acc.waterFlowX) * decay;
        ball.velocity[2] =
          acc.waterFlowZ + (ball.velocity[2] - acc.waterFlowZ) * decay;
        if (acc.waterFlowY < -0.25) {
          // Waterfall cascade pushes the ball cleanly down the drop
          ball.velocity[1] =
            acc.waterFlowY + (ball.velocity[1] - acc.waterFlowY) * decay;
        }

        const actualSpeed =
          detHypot3(
            ball.position[0] - prevPosX,
            ball.position[1] - prevPosY,
            ball.position[2] - prevPosZ
          ) / Math.max(1e-6, dt);
        const currSpeed = detHypot3(
          ball.velocity[0],
          ball.velocity[1],
          ball.velocity[2]
        );
        const pushedByRiver = flowSpeed > 0.15 && actualSpeed > 0.08;

        // Cap continuous water immersion (including flowing rivers) so a ball
        // swept downstream sinks cleanly below the surface & resets after ~3s.
        ball.waterDriftTimer += dt;
        if (ball.waterDriftTimer >= 2.55) {
          this.beginSinkingInLiquid(
            ball,
            'water',
            ball.position[1] - BALL_RADIUS,
            false
          );
          return;
        }

        if (pushedByRiver) {
          ball.waterRestTimer = 0;
          ball.sleepTimer = 0;
          ball.slowSettleTimer = 0;
          ball.stuckTimer = 0;
        } else if (Math.max(currSpeed, actualSpeed) < 0.18) {
          ball.waterRestTimer += dt;
          if (ball.waterRestTimer >= 0.15) {
            this.beginSinkingInLiquid(
              ball,
              'water',
              ball.position[1] - BALL_RADIUS,
              false
            );
            return;
          }
        }
      }
    } else if (ball.grounded && ball.groundMaterial !== 'water') {
      // Exited water cleanly onto solid ground (e.g. carried by river onto a green, or skimmed across)
      ball.inWater = false;
      ball.waterRestTimer = 0;
      ball.waterDriftTimer = 0;
    }

    // 5. Rolling friction & sleep detection when grounded (in supporting surface's frame!)
    if (ball.grounded && !inCup && ball.groundMaterial !== 'water') {
      const props = SURFACE_PHYSICS[ball.groundMaterial];
      const nx = ball.groundNormal[0];
      const ny = ball.groundNormal[1];
      const nz = ball.groundNormal[2];

      const gvx = acc.groundVelX;
      const gvy = acc.groundVelY;
      const gvz = acc.groundVelZ;
      const rvx = ball.velocity[0] - gvx;
      const rvy = ball.velocity[1] - gvy;
      const rvz = ball.velocity[2] - gvz;

      const rvn = rvx * nx + rvy * ny + rvz * nz;
      const tvx = rvx - rvn * nx;
      const tvy = rvy - rvn * ny;
      const tvz = rvz - rvn * nz;
      const tSpeed = detHypot3(tvx, tvy, tvz);

      if (tSpeed > 1e-6) {
        const effectiveMu =
          acc.groundCustomFriction !== undefined
            ? acc.groundCustomFriction
            : computeEffectiveRollingFriction(props, tSpeed);
        const frictionDecel = (effectiveMu * this.gravity * ny + 0.11 * tSpeed) * dt;
        if (props.boostAccel && tSpeed > 0.025) {
          // Omnidirectional turbo boost along current rolling direction, diminishing
          // smoothly over cumulative boost time in a single shot (full for 1.0s,
          // fading to 0% by 2.6s) so balls trapped bouncing over a pad always settle!
          const BOOST_FULL_SEC = 1.0;
          const BOOST_FADE_SEC = 1.6;
          const BOOST_SOFT_CAP = 7.5;
          const decay = Math.max(
            0,
            1 - Math.max(0, ball.boostTimeUsed - BOOST_FULL_SEC) / BOOST_FADE_SEC
          );
          ball.boostTimeUsed += dt;

          const capFactor = Math.max(
            0,
            Math.min(1, (BOOST_SOFT_CAP - tSpeed) / 1.5)
          );
          const accelDelta = props.boostAccel * capFactor * decay * dt;
          const dragDelta = frictionDecel * (1 - decay);
          const nextSpeed = Math.max(0, tSpeed + accelDelta - dragDelta);
          const ratio = nextSpeed / tSpeed;
          ball.velocity[0] = gvx + tvx * ratio + rvn * nx;
          ball.velocity[1] = gvy + tvy * ratio + rvn * ny;
          ball.velocity[2] = gvz + tvz * ratio + rvn * nz;
        } else {
          const nextSpeed = Math.max(0, tSpeed - frictionDecel);
          const ratio = nextSpeed / tSpeed;
          ball.velocity[0] = gvx + tvx * ratio + rvn * nx;
          ball.velocity[1] = gvy + tvy * ratio + rvn * ny;
          ball.velocity[2] = gvz + tvz * ratio + rvn * nz;
        }
      }

      // Two-tier sleep detection (relative to supporting surface velocity!):
      // 1. Quick crisp rest on flat/gentle greens (0.24 s below 0.018 m/s relative to surface)
      // 2. Subtle-creep / valley-oscillation settle (1.0 s below 0.055 m/s even on slopes)
      // Never accumulate sleep while actively struck by a vertical moving obstacle (gate/sweeper),
      // while allowing balls on walkable moving platforms to settle cleanly once stationary relative to them!
      const slopeSin = detHypot2(nx, nz);
      const currRelSpeed = detHypot3(
        ball.velocity[0] - gvx,
        ball.velocity[1] - gvy,
        ball.velocity[2] - gvz
      );
      const actualRelSpeed =
        detHypot3(
          ball.position[0] - prevPosX - gvx * dt,
          ball.position[1] - prevPosY - gvy * dt,
          ball.position[2] - prevPosZ - gvz * dt
        ) / Math.max(1e-6, dt);
      const effectiveSpeed = Math.max(currRelSpeed, actualRelSpeed);

      if (
        !acc.hitDynamicSideObstacle &&
        effectiveSpeed < SLEEP_SPEED_THRESHOLD &&
        slopeSin < props.staticSlopeThreshold
      ) {
        ball.sleepTimer += dt;
      } else {
        ball.sleepTimer = 0;
      }

      if (
        !acc.hitDynamicSideObstacle &&
        effectiveSpeed < SLOW_SETTLE_SPEED_THRESHOLD
      ) {
        ball.slowSettleTimer += dt;
      } else {
        ball.slowSettleTimer = 0;
      }

      if (
        ball.sleepTimer >= SLEEP_DURATION_SEC ||
        ball.slowSettleTimer >= SLOW_SETTLE_DURATION_SEC
      ) {
        // If the ball came to rest OFF the playable green (e.g. on rough/walkway/prop),
        // automatically reset it back onto the green!
        if (
          this.resetWhenStoppedOffGreen &&
          (ball.groundOffCourse || !isPlayableGreenMaterial(ball.groundMaterial))
        ) {
          this.resetBallOob(ball, 'off_green');
          return;
        }

        ball.velocity[0] = 0;
        ball.velocity[1] = 0;
        ball.velocity[2] = 0;
        ball.atRest = true;
        ball.sleepTimer = 0;
        ball.slowSettleTimer = 0;
        ball.stuckAnchorPos[0] = ball.position[0];
        ball.stuckAnchorPos[1] = ball.position[1];
        ball.stuckAnchorPos[2] = ball.position[2];
        ball.stuckTimer = 0;
        ball.boostTimeUsed = 0;
        if (
          detHypot3(
            ball.position[0] - ball.lastSafePosition[0],
            ball.position[1] - ball.lastSafePosition[1],
            ball.position[2] - ball.lastSafePosition[2]
          ) > 0.02
        ) {
          this.pushPreviousSafePosition(ball, ball.lastSafePosition);
        }
        ball.lastSafePosition[0] = ball.position[0];
        ball.lastSafePosition[1] = ball.position[1];
        ball.lastSafePosition[2] = ball.position[2];

        // Anchor resting ball to its supporting moving surface (if any) so it rides smoothly!
        this.attachRestingBallToMovingSurface(ball, acc.groundMotion);

        this.emit({
          type: 'rest',
          ballId: ball.id,
          position: [ball.position[0], ball.position[1], ball.position[2]],
        });
        return;
      }
    } else if (!inCup) {
      ball.sleepTimer = 0;
      ball.slowSettleTimer = 0;
    }

    // 5b. Displacement-based wedged/stuck detector (catches balls pinched between
    //     steep cliff faces or narrow crevices even when `ball.grounded` is false!)
    if (!inCup && !ball.atRest) {
      const dispFromAnchor = detHypot3(
        ball.position[0] - ball.stuckAnchorPos[0],
        ball.position[1] - ball.stuckAnchorPos[1],
        ball.position[2] - ball.stuckAnchorPos[2]
      );
      const speedNow = detHypot3(
        ball.velocity[0],
        ball.velocity[1],
        ball.velocity[2]
      );
      if (dispFromAnchor < 0.055 && speedNow < 0.55) {
        ball.stuckTimer += dt;
      } else {
        ball.stuckAnchorPos[0] = ball.position[0];
        ball.stuckAnchorPos[1] = ball.position[1];
        ball.stuckAnchorPos[2] = ball.position[2];
        ball.stuckTimer = 0;
      }

      if (ball.stuckTimer >= 1.5) {
        if (
          this.resetWhenStoppedOffGreen &&
          (!ball.grounded ||
            ball.groundOffCourse ||
            !isPlayableGreenMaterial(ball.groundMaterial))
        ) {
          this.resetBallOob(ball, 'off_green');
          return;
        }
        ball.velocity[0] = 0;
        ball.velocity[1] = 0;
        ball.velocity[2] = 0;
        ball.atRest = true;
        ball.sleepTimer = 0;
        ball.slowSettleTimer = 0;
        ball.stuckTimer = 0;
        ball.boostTimeUsed = 0;
        if (
          detHypot3(
            ball.position[0] - ball.lastSafePosition[0],
            ball.position[1] - ball.lastSafePosition[1],
            ball.position[2] - ball.lastSafePosition[2]
          ) > 0.02
        ) {
          this.pushPreviousSafePosition(ball, ball.lastSafePosition);
        }
        ball.lastSafePosition[0] = ball.position[0];
        ball.lastSafePosition[1] = ball.position[1];
        ball.lastSafePosition[2] = ball.position[2];
        this.attachRestingBallToMovingSurface(ball, acc.groundMotion);
        this.emit({
          type: 'rest',
          ballId: ball.id,
          position: [ball.position[0], ball.position[1], ball.position[2]],
        });
        return;
      }
    }

    // 6. Out-of-bounds / water / lava hazard handling (+1 stroke penalty)
    if (acc.hitLavaHazard) {
      this.beginSinkingInLiquid(
        ball,
        'lava',
        ball.position[1] - BALL_RADIUS,
        true,
        1.0
      );
      return;
    }
    if (
      !acc.hitHazard &&
      typeof this.waterLevel === 'number' &&
      ball.position[1] < this.waterLevel + BALL_RADIUS
    ) {
      this.beginSinkingInLiquid(ball, 'water', this.waterLevel, true, 0.9);
      return;
    }
    if (acc.hitHazard || ball.position[1] < this.oobMinY) {
      const reason: 'fall' | 'water' | 'hazard' = acc.hitWaterHazard
        ? 'water'
        : acc.hitHazard
          ? 'hazard'
          : 'fall';
      if (reason === 'water') {
        this.beginSinkingInLiquid(
          ball,
          'water',
          ball.position[1] - BALL_RADIUS,
          true,
          0.9
        );
        return;
      }
      this.resetBallOob(ball, reason);
    }
  }

  /**
   * Models the physical recessed 3D golf cup:
   * - Lip gravity & rim edge deflection
   * - Recessed inner cylindrical wall (`radius = CUP_RADIUS`)
   * - Solid cup floor at `cupY - CUP_DEPTH`
   * - Sunk capture once ball drops below rim and settles inside the cup.
   */
  private resolveCupPhysics(ball: BallState, dt: number): boolean {
    for (const cup of this.cups) {
      const dx = ball.position[0] - cup.position[0];
      const dz = ball.position[2] - cup.position[2];
      const radialDist = detHypot2(dx, dz);

      if (radialDist > CUP_RADIUS + BALL_RADIUS * 1.4) continue;
      if (
        ball.position[1] > cup.position[1] + BALL_RADIUS * 2.5 ||
        ball.position[1] < cup.position[1] - CUP_DEPTH - 0.15
      ) {
        continue;
      }

      const relY = ball.position[1] - cup.position[1];

      // Subtle inward gravity tipping torque when overhanging the cup rim
      if (
        relY >= -BALL_RADIUS * 0.25 &&
        radialDist > CUP_RADIUS - BALL_RADIUS * 0.5 &&
        radialDist < CUP_RADIUS + BALL_RADIUS * 0.85
      ) {
        const invR = 1 / Math.max(1e-5, radialDist);
        const rx = dx * invR;
        const rz = dz * invR;
        if (radialDist < CUP_RADIUS + BALL_RADIUS * 0.15) {
          const pull = 3.2 * (this.gravity / GRAVITY) * dt;
          ball.velocity[0] -= rx * pull;
          ball.velocity[2] -= rz * pull;
        }
      }

      // Inside cylindrical hole opening
      if (relY < BALL_RADIUS * 0.85 && radialDist < CUP_RADIUS + BALL_RADIUS * 0.2) {
        const maxInnerR = CUP_RADIUS - BALL_RADIUS * 0.92;

        if (radialDist > maxInnerR && radialDist > 1e-6) {
          const nx = -dx / radialDist;
          const nz = -dz / radialDist;
          const pen = radialDist - maxInnerR;
          ball.position[0] += nx * pen;
          ball.position[2] += nz * pen;

          const vn = ball.velocity[0] * nx + ball.velocity[2] * nz;
          if (vn < 0) {
            const impactSpd = -vn;
            const cupWallRestitution = 0.32;
            ball.velocity[0] -= (1 + cupWallRestitution) * vn * nx;
            ball.velocity[2] -= (1 + cupWallRestitution) * vn * nz;
            if (relY > -BALL_RADIUS && impactSpd < 2.2) {
              ball.velocity[1] -= impactSpd * 0.28;
            }
            if (impactSpd > 0.25 && ball.rimSoundCooldown <= 0) {
              ball.rimSoundCooldown = 0.14;
              this.emit({
                type: 'rim',
                ballId: ball.id,
                cupId: cup.id,
                speed: impactSpd,
              });
            }
          }
        }

        // Solid recessed cup bottom floor at y = cupY - CUP_DEPTH
        const floorY = cup.position[1] - CUP_DEPTH + BALL_RADIUS;
        if (ball.position[1] <= floorY) {
          ball.position[1] = floorY;
          if (ball.velocity[1] < 0) {
            const dropSpd = -ball.velocity[1];
            ball.velocity[1] = dropSpd > 0.3 ? dropSpd * 0.22 : 0;
          }
          const damp = detExp(-10 * dt);
          ball.velocity[0] *= damp;
          ball.velocity[2] *= damp;
        }

        // Inside recessed cup opening (below rim): mark inCup immediately so balls
        // already dropping/settling in the hole never block a second ball entering!
        const droppedInHole = relY < -BALL_RADIUS * 0.15 && radialDist < CUP_RADIUS;

        // Capture condition: ball center is clearly below the rim inside the hole
        if (relY < -BALL_RADIUS * 0.45 && radialDist < CUP_RADIUS) {
          const spd = detHypot3(
            ball.velocity[0],
            ball.velocity[1],
            ball.velocity[2]
          );
          if (spd < 0.35) {
            ball.cupSettleTimer += dt;
            if (ball.cupSettleTimer >= 0.18) {
              ball.position[0] = cup.position[0];
              ball.position[1] = floorY;
              ball.position[2] = cup.position[2];
              ball.velocity[0] = 0;
              ball.velocity[1] = 0;
              ball.velocity[2] = 0;
              ball.atRest = true;
              ball.sunk = true;
              ball.inCup = true;
              ball.sunkCupId = cup.id;
              this.emit({
                type: 'sunk',
                ballId: ball.id,
                cupId: cup.id,
                strokes: ball.strokes,
              });
            }
          }
          return true;
        }
        if (droppedInHole) {
          return true;
        }
      }
    }
    ball.cupSettleTimer = 0;
    return false;
  }
}
