import { detHypot3 } from '../core/det-math.ts';
import { FixedStepLoop } from '../core/loop.ts';
import type { GameRoundMode, Vec3Tuple } from '../core/types.ts';
import { FIXED_PHYSICS_DT } from '../physics/constants.ts';
import type { MovingObstaclePhysics } from '../physics/moving-obstacles.ts';
import {
  PhysicsWorld,
  type PhysicsCupTarget,
  type PhysicsEvent,
  type PhysicsWorldSnapshot,
} from '../physics/world.ts';
import type { PuttEvent } from './state-sync.ts';

export type ObstacleClockMode =
  | 'live'
  | 'local_shot'
  | 'remote_playback'
  | 'catch_up';

export interface SimulatedBallSnapshot {
  clientId: string;
  strokeId: string;
  holeIndex: number;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  moving: boolean;
  sunk: boolean;
  offCourse: boolean;
  ridingOwnerId?: string | null;
  ridingLocalPos?: Vec3Tuple;
}

interface SimultaneousRemoteSim {
  clientId: string;
  strokeId: string;
  world: PhysicsWorld;
  unsub: () => void;
  fixedLoop: FixedStepLoop;
  clockSec: number;
  elapsedSec: number;
  active: boolean;
  suppressAudio: boolean;
}

export interface CompletedStrokeAudit {
  strokeId: string;
  shooterClientId: string;
  holeIndex: number;
  event: PuttEvent;
  /** Final locally-simulated resting positions keyed by player `clientId` */
  finalBalls: Record<
    string,
    { position: Vec3Tuple; sunk: boolean; strokes?: number }
  >;
}

export interface SimDesyncReport {
  courseId: string;
  courseName: string;
  holeIndex: number;
  holeName: string;
  mode: GameRoundMode;
  ballCollisions: boolean;
  strokeId: string;
  shooterClientId: string;
  ballClientId: string;
  deltaMeters: number;
  localSimulated: { position: Vec3Tuple; sunk: boolean };
  authoritativeCommitted: { position: Vec3Tuple; sunk: boolean };
  puttEvent: PuttEvent;
}

export const SIM_DESYNC_TOLERANCE_M = 0.015;

/**
 * Compares a locally-simulated final ball state against the shooter's
 * authoritative committed resting state. Returns a detailed reproduction
 * payload if they diverge beyond `toleranceMeters` (or differ in `sunk`),
 * or `null` when they match cleanly.
 */
export function evaluateSimulationDesync(params: {
  audit: CompletedStrokeAudit;
  ballClientId: string;
  authoritativePosition: Vec3Tuple;
  authoritativeSunk: boolean;
  courseId: string;
  courseName: string;
  holeName: string;
  mode: GameRoundMode;
  ballCollisions: boolean;
  toleranceMeters?: number;
}): SimDesyncReport | null {
  const local = params.audit.finalBalls[params.ballClientId];
  if (!local) return null;
  const dx = local.position[0] - params.authoritativePosition[0];
  const dy = local.position[1] - params.authoritativePosition[1];
  const dz = local.position[2] - params.authoritativePosition[2];
  const deltaMeters = Math.hypot(dx, dy, dz);
  const tol = params.toleranceMeters ?? SIM_DESYNC_TOLERANCE_M;
  if (deltaMeters <= tol && local.sunk === params.authoritativeSunk) {
    return null;
  }
  return {
    courseId: params.courseId,
    courseName: params.courseName,
    holeIndex: params.audit.holeIndex,
    holeName: params.holeName,
    mode: params.mode,
    ballCollisions: params.ballCollisions,
    strokeId: params.audit.strokeId,
    shooterClientId: params.audit.shooterClientId,
    ballClientId: params.ballClientId,
    deltaMeters: Number(deltaMeters.toFixed(5)),
    localSimulated: {
      position: [...local.position] as Vec3Tuple,
      sunk: local.sunk,
    },
    authoritativeCommitted: {
      position: [...params.authoritativePosition] as Vec3Tuple,
      sunk: params.authoritativeSunk,
    },
    puttEvent: params.audit.event,
  };
}

export interface UnifiedRemoteBallDisturbance {
  clientId: string;
  holeIndex: number;
  strokeId: string;
  position: Vec3Tuple;
  sunk: boolean;
  strokes: number;
  oobPenalized: boolean;
  ridingOwnerId?: string | null;
  ridingLocalPos?: Vec3Tuple;
}

export interface PuttSimulatorHoleConfig {
  mainPhysics: PhysicsWorld;
  localBallId: string;
  holeIndex: number;
  cups: readonly PhysicsCupTarget[];
  oobMinY: number;
  waterLevel?: number;
  obstacleSampler: MovingObstaclePhysics | null;
  updateVisualObstacles: (elapsedSec: number) => void;
  onRemotePhysicsEvent: (ev: PhysicsEvent, shooterClientId: string) => void;
  onTurnPlaybackComplete?: (
    shooterClientId: string,
    audit: CompletedStrokeAudit | null
  ) => void;
  onRemoteSimComplete?: (audit: CompletedStrokeAudit) => void;
  /** Fired in Simultaneous + Collisions when a fast-forwarded/rolled-back remote shot disturbs or settles the local ball */
  onUnifiedLocalBallDisturbed?: (change: {
    startedMoving: boolean;
    settledToRest: boolean;
    sunk: boolean;
    oobPenalized: boolean;
    cancelledLocalShot: boolean;
  }) => void;
  /** Fired in Simultaneous + Collisions when a non-local ball is knocked into motion/cup/OOB by another shot and settles */
  onUnifiedRemoteBallDisturbed?: (
    disturbance: UnifiedRemoteBallDisturbance
  ) => void;
}

const CATCH_UP_RATE = 2.4; // Smoothly catches rolled-back Turn-Based clock up to live time
const MAX_PLAYBACK_SEC = 30.0;
const STALE_EVENT_AGE_MS = 10_000;
const SIMULTANEOUS_LAG_SKIP_THRESHOLD_SEC = 1.5;
const SIMULTANEOUS_MAX_FASTFORWARD_SUBSTEPS = 1200;
const UNIFIED_CHECKPOINT_INTERVAL_TICKS = 12; // 50 ms at 240 Hz
const UNIFIED_MAX_ROLLING_CHECKPOINTS = 96; // 4.8 s of unpinned periodic checkpoints (pinned hole-start & pre-putt checkpoints are retained for the full hole)
const UNIFIED_MAX_FUTURE_SKEW_TICKS = 120; // 0.5 s future tick queue cap

interface UnifiedCheckpoint {
  tick: number;
  snapshot: PhysicsWorldSnapshot;
  pinned: boolean;
}

interface UnifiedEventEntry {
  hitTick: number;
  event: PuttEvent;
}

interface UnifiedRemoteTrack {
  wasMoving: boolean;
  wasSunk: boolean;
  prevStrokes: number;
  prevPos: Vec3Tuple;
  disturbedPendingCommit: boolean;
  disturbedOobPenalized: boolean;
}

/**
 * Headless-testable deterministic multiplayer putt simulator.
 *
 * - **Turn-Based Mode:**
 *   The shooter watches their shot progress normally in real time. Remote peers
 *   receive the shooter's `PuttEvent` slightly delayed, roll the rendered moving
 *   obstacles back to the exact `obstacleTimeSec` when the strike happened,
 *   simulate the shot (including ball-to-ball collisions if enabled!) locally at
 *   240 Hz with local SFX, and smoothly catch the obstacle clock back up to
 *   live room time once the shot settles.
 *
 * - **Simultaneous Mode (and Clubhouse):**
 *   Ball-to-ball collisions are disabled so every concurrent remote putt
 *   simulates independently at 240 Hz against its own exact `obstacleTimeSec`
 *   (via a shared headless `MovingObstaclePhysics` sampler & shared static BVH)
 *   without rolling back rendered obstacles or disrupting the local player.
 */
export class MultiplayerPuttSimulator {
  private mainPhysics!: PhysicsWorld;
  private localBallId = 'local-player';
  private holeIndex = -1;
  private cups: readonly PhysicsCupTarget[] = [];
  private oobMinY = -5;
  private waterLevel: number | undefined;
  private obstacleSampler: MovingObstaclePhysics | null = null;
  private updateVisualObstacles: (elapsedSec: number) => void = () => {};
  private onRemotePhysicsEvent: (
    ev: PhysicsEvent,
    shooterClientId: string
  ) => void = () => {};
  private onTurnPlaybackComplete?: (
    shooterClientId: string,
    audit: CompletedStrokeAudit | null
  ) => void;
  private onRemoteSimComplete?: (audit: CompletedStrokeAudit) => void;
  private onUnifiedLocalBallDisturbed?: (change: {
    startedMoving: boolean;
    settledToRest: boolean;
    sunk: boolean;
    oobPenalized: boolean;
    cancelledLocalShot: boolean;
  }) => void;
  private onUnifiedRemoteBallDisturbed?: (
    disturbance: UnifiedRemoteBallDisturbance
  ) => void;

  private mode: GameRoundMode = 'simultaneous';
  private ballCollisions = false;
  private localClientId = '';

  private clockMode: ObstacleClockMode = 'live';
  private visualObstacleSec = 0;

  // Unified-clock Simultaneous + Ball Collisions state (single shared 240 Hz tick timeline)
  private unifiedInitialized = false;
  private unifiedSimTick = 0;
  private unifiedDisturbSeq = 0;
  private readonly unifiedCheckpoints: UnifiedCheckpoint[] = [];
  private readonly unifiedEventLog: UnifiedEventEntry[] = [];
  private readonly unifiedPendingFutureEvents: UnifiedEventEntry[] = [];
  private readonly unifiedRemoteStrokeIds = new Map<string, string>();
  private readonly unifiedActiveEvents = new Map<string, PuttEvent>();
  private readonly unifiedRemoteTracks = new Map<string, UnifiedRemoteTrack>();

  // Local shot tracking (for Turn-Based + Collisions so the shooter renders bumped remote balls live!)
  private localShotStrokeId = '';
  private readonly localShotOtherIds: string[] = [];

  // Turn-Based rollback playback tracking
  private turnPlaybackShooterId: string | null = null;
  private turnPlaybackStrokeId: string | null = null;
  private turnPlaybackEvent: PuttEvent | null = null;
  private turnPlaybackSimSec = 0;
  private turnPlaybackSavedLocalInPlay: boolean | null = null;
  private readonly turnPlaybackBallIds = new Set<string>();
  private readonly turnPlaybackRemoteIds: string[] = [];

  // Simultaneous per-peer isolated simulations (reuse mainPhysics read-only BVH)
  private readonly simRemoteSims = new Map<string, SimultaneousRemoteSim>();
  private readonly simActiveEvents = new Map<string, PuttEvent>();

  // Recent completed remote stroke audits keyed by strokeId (for final-result desync checks)
  private readonly completedAudits = new Map<string, CompletedStrokeAudit>();

  // Latest simulated snapshots (reused in-place for zero per-frame allocations)
  private readonly snapshots = new Map<string, SimulatedBallSnapshot>();

  // Monotonic consumed stroke IDs so putts play exactly once
  private readonly consumedStrokeIds = new Set<string>();

  configureHole(config: PuttSimulatorHoleConfig): void {
    this.clearSimulations();
    this.mainPhysics = config.mainPhysics;
    this.localBallId = config.localBallId;
    this.holeIndex = config.holeIndex;
    this.cups = config.cups;
    this.oobMinY = config.oobMinY;
    this.waterLevel = config.waterLevel;
    this.obstacleSampler = config.obstacleSampler;
    this.updateVisualObstacles = config.updateVisualObstacles;
    this.onRemotePhysicsEvent = config.onRemotePhysicsEvent;
    this.onTurnPlaybackComplete = config.onTurnPlaybackComplete;
    this.onRemoteSimComplete = config.onRemoteSimComplete;
    this.onUnifiedLocalBallDisturbed = config.onUnifiedLocalBallDisturbed;
    this.onUnifiedRemoteBallDisturbed = config.onUnifiedRemoteBallDisturbed;
    this.clockMode = 'live';
    const localBall = this.mainPhysics.getBall(this.localBallId);
    if (localBall && this.localClientId) {
      localBall.ownerId = this.localClientId;
    }
    if (this.isUnifiedSimCollisionsActive()) {
      this.ensureUnifiedHoleStartCheckpoint();
    }
  }

  setMatchConfig(
    mode: GameRoundMode,
    ballCollisions: boolean,
    localClientId: string
  ): void {
    const wasUnified = this.isUnifiedSimCollisionsActive();
    this.mode = mode;
    this.ballCollisions = Boolean(ballCollisions);
    this.localClientId = localClientId;
    const localBall = this.mainPhysics?.getBall(this.localBallId);
    if (localBall && localClientId) {
      localBall.ownerId = localClientId;
    }
    if (wasUnified !== this.isUnifiedSimCollisionsActive()) {
      this.unifiedInitialized = false;
      this.unifiedCheckpoints.length = 0;
      this.unifiedEventLog.length = 0;
      this.unifiedPendingFutureEvents.length = 0;
      this.unifiedRemoteStrokeIds.clear();
      this.unifiedActiveEvents.clear();
      this.unifiedRemoteTracks.clear();
      if (this.isUnifiedSimCollisionsActive() && this.mainPhysics) {
        this.ensureUnifiedHoleStartCheckpoint();
      }
    }
  }

  private isTurnBasedActive(): boolean {
    return this.mode === 'turn_based' && this.holeIndex >= 0;
  }

  isUnifiedSimCollisionsActive(): boolean {
    return (
      this.mode === 'simultaneous' &&
      this.ballCollisions &&
      this.holeIndex >= 0
    );
  }

  getUnifiedSimTick(liveObstacleSec: number): number {
    if (this.unifiedInitialized) {
      return this.unifiedSimTick;
    }
    return Math.max(0, Math.round(liveObstacleSec / FIXED_PHYSICS_DT));
  }

  /**
   * Saves a pinned checkpoint right before a local putter strike in Unified
   * Simultaneous + Collisions mode so any earlier-timestamped remote shot can
   * roll back to pre-strike state and deterministically replay all putts in tick order.
   */
  saveUnifiedPreStrikeCheckpoint(liveObstacleSec: number): void {
    if (!this.isUnifiedSimCollisionsActive()) return;
    this.ensureUnifiedHoleStartCheckpoint();
    if (!this.unifiedInitialized) {
      this.unifiedSimTick = Math.max(
        0,
        Math.floor(liveObstacleSec / FIXED_PHYSICS_DT)
      );
      this.unifiedInitialized = true;
    }
    this.saveUnifiedCheckpoint(this.unifiedSimTick, true);
  }

  getUnifiedCheckpointStats(): {
    total: number;
    pinned: number;
    earliestTick: number | null;
  } {
    let pinned = 0;
    for (let i = 0; i < this.unifiedCheckpoints.length; i++) {
      if (this.unifiedCheckpoints[i].pinned) pinned++;
    }
    return {
      total: this.unifiedCheckpoints.length,
      pinned,
      earliestTick:
        this.unifiedCheckpoints.length > 0
          ? this.unifiedCheckpoints[0].tick
          : null,
    };
  }

  getClockMode(): ObstacleClockMode {
    return this.clockMode;
  }

  getVisualObstacleSec(): number {
    return this.visualObstacleSec;
  }

  isTurnBasedPlaybackActive(): boolean {
    return (
      this.clockMode === 'remote_playback' &&
      this.turnPlaybackShooterId !== null
    );
  }

  getTurnPlaybackShooterId(): string | null {
    return this.turnPlaybackShooterId;
  }

  isRemoteBallMoving(clientId: string): boolean {
    const snap = this.snapshots.get(clientId);
    return Boolean(snap?.moving);
  }

  getSimulatedBalls(): ReadonlyMap<string, SimulatedBallSnapshot> {
    return this.snapshots;
  }

  getCompletedAudit(strokeId: string): CompletedStrokeAudit | undefined {
    return this.completedAudits.get(strokeId);
  }

  private recordCompletedAudit(audit: CompletedStrokeAudit): void {
    this.completedAudits.set(audit.strokeId, audit);
    // Bound audit history to last 24 strokes
    if (this.completedAudits.size > 24) {
      const oldestKey = this.completedAudits.keys().next().value;
      if (oldestKey) {
        this.completedAudits.delete(oldestKey);
      }
    }
  }

  private flattenAndSortPuttEvents(
    events: Readonly<Record<string, PuttEvent | readonly PuttEvent[]>>
  ): PuttEvent[] {
    const flat: PuttEvent[] = [];
    for (const val of Object.values(events)) {
      if (!val) continue;
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          if (val[i]) flat.push(val[i]);
        }
      } else {
        flat.push(val as PuttEvent);
      }
    }
    if (flat.length > 1) {
      flat.sort((a, b) => {
        if (a.obstacleTimeSec !== b.obstacleTimeSec) {
          return a.obstacleTimeSec - b.obstacleTimeSec;
        }
        if (a.hitTimeMs !== b.hitTimeMs) return a.hitTimeMs - b.hitTimeMs;
        if (a.seq !== b.seq) return a.seq - b.seq;
        return a.clientId.localeCompare(b.clientId);
      });
    }
    return flat;
  }

  /**
   * Marks existing room putt events as already seen when joining mid-match so
   * old strokes from earlier in the hole are not replayed on join.
   */
  seedConsumedEvents(
    events: Readonly<Record<string, PuttEvent | readonly PuttEvent[]>>
  ): void {
    const flat = this.flattenAndSortPuttEvents(events);
    for (let i = 0; i < flat.length; i++) {
      if (flat[i]?.strokeId) {
        this.consumedStrokeIds.add(flat[i].strokeId);
      }
    }
  }

  /**
   * Called immediately when the local player strikes or drops their ball so
   * moving obstacles step deterministically in `1/240 s` substeps from the exact
   * `obstacleTimeSec` emitted in the local `PuttEvent`, and any other in-play
   * balls in `mainPhysics` (Turn-Based + Collisions) stream smoothly into
   * `getSimulatedBalls()` for the shooter's own viewport!
   */
  notifyLocalShotStarted(
    obstacleTimeSec: number,
    mainFixedLoop: FixedStepLoop,
    strokeId = '',
    localEvent?: PuttEvent
  ): void {
    if (this.isUnifiedSimCollisionsActive()) {
      const hitTick = Math.max(0, Math.round(obstacleTimeSec / FIXED_PHYSICS_DT));
      if (!this.unifiedInitialized) {
        this.unifiedSimTick = hitTick;
        this.unifiedInitialized = true;
      }
      if (localEvent) {
        this.recordUnifiedEvent(hitTick, localEvent);
      }
      this.visualObstacleSec = this.unifiedSimTick * FIXED_PHYSICS_DT;
      this.clockMode = 'live';
      this.updateVisualObstacles(this.visualObstacleSec);
      return;
    }

    this.visualObstacleSec = Math.max(0, obstacleTimeSec);
    this.clockMode = 'local_shot';
    this.localShotStrokeId = strokeId;
    this.localShotOtherIds.length = 0;

    if (this.isTurnBasedActive() && this.ballCollisions) {
      for (const b of this.mainPhysics.getAllBalls()) {
        if (b.id === this.localBallId || !b.inPlay) continue;
        this.localShotOtherIds.push(b.id);
        this.upsertSnapshot(
          b.id,
          strokeId,
          b.position,
          b.velocity,
          !b.atRest && !b.sunk,
          b.sunk,
          b.oobOffCourse
        );
      }
    }

    mainFixedLoop.reset();
    this.updateVisualObstacles(this.visualObstacleSec);
  }

  /**
   * Records a local manual ball reset into the unified event log so later
   * rollbacks to earlier ticks deterministically replay the reset instead of
   * erasing it.
   */
  notifyLocalReset(obstacleTimeSec: number, localEvent?: PuttEvent | null): void {
    if (!this.isUnifiedSimCollisionsActive() || !localEvent) return;
    this.ensureUnifiedHoleStartCheckpoint();
    const hitTick = Math.max(
      0,
      Math.round(Math.max(0, obstacleTimeSec) / FIXED_PHYSICS_DT)
    );
    if (!this.unifiedInitialized) {
      this.unifiedSimTick = hitTick;
      this.unifiedInitialized = true;
    }
    this.recordUnifiedEvent(hitTick, localEvent);
  }

  /**
   * Called when the local player's shot finishes (all local-owned balls at rest/sunk).
   */
  notifyLocalShotFinished(): void {
    if (this.clockMode === 'local_shot') {
      for (const otherId of this.localShotOtherIds) {
        const b = this.mainPhysics.getBall(otherId);
        if (b) {
          this.upsertSnapshot(
            otherId,
            this.localShotStrokeId,
            b.position,
            [0, 0, 0],
            false,
            b.sunk,
            b.oobOffCourse
          );
        }
      }
      this.localShotOtherIds.length = 0;
      this.clockMode = 'catch_up';
    }
  }

  /**
   * Ingests room `puttEvents` (per-player lists or single events, idempotent
   * per `strokeId`), launching Turn-Based rollback playback, Unified
   * Simultaneous + Collisions rollback/replay, or isolated Simultaneous sim.
   */
  ingestPuttEvents(
    events: Readonly<Record<string, PuttEvent | readonly PuttEvent[]>>,
    roomNowMs: number,
    liveObstacleSec: number,
    mainFixedLoop: FixedStepLoop
  ): void {
    const flat = this.flattenAndSortPuttEvents(events);
    const unifiedCourseHole =
      this.isUnifiedSimCollisionsActive() && this.holeIndex >= 0;
    for (let i = 0; i < flat.length; i++) {
      const ev = flat[i];
      if (!ev || !ev.strokeId) continue;
      if (ev.clientId === this.localClientId) {
        this.consumedStrokeIds.add(ev.strokeId);
        continue;
      }
      if (this.consumedStrokeIds.has(ev.strokeId)) continue;
      if (ev.holeIndex !== this.holeIndex) continue;

      this.consumedStrokeIds.add(ev.strokeId);

      // Ignore ancient stale events in Clubhouse or non-unified modes; in
      // Unified Simultaneous + Collisions on a course hole we keep full-hole
      // pinned checkpoints + event history so delayed putts reconstruct cleanly!
      if (
        !unifiedCourseHole &&
        ev.kind !== 'reset' &&
        ev.hitTimeMs > 0 &&
        roomNowMs - ev.hitTimeMs > STALE_EVENT_AGE_MS
      ) {
        continue;
      }

      if (this.isTurnBasedActive()) {
        this.startTurnBasedPlayback(ev, mainFixedLoop);
      } else if (this.isUnifiedSimCollisionsActive()) {
        this.startUnifiedSimultaneousPlayback(ev, liveObstacleSec);
      } else {
        this.startSimultaneousPlayback(ev, liveObstacleSec);
      }
    }
  }

  private upsertSnapshot(
    clientId: string,
    strokeId: string,
    position: Vec3Tuple,
    velocity: Vec3Tuple,
    moving: boolean,
    sunk: boolean,
    offCourse = false,
    ridingOwnerId?: string | null,
    ridingLocalPos?: Vec3Tuple
  ): void {
    const hasRiding = Boolean(!moving && !sunk && ridingOwnerId && ridingLocalPos);
    let snap = this.snapshots.get(clientId);
    if (!snap) {
      snap = {
        clientId,
        strokeId,
        holeIndex: this.holeIndex,
        position: [position[0], position[1], position[2]],
        velocity: [velocity[0], velocity[1], velocity[2]],
        moving,
        sunk,
        offCourse,
        ...(hasRiding
          ? {
              ridingOwnerId,
              ridingLocalPos: [
                ridingLocalPos![0],
                ridingLocalPos![1],
                ridingLocalPos![2],
              ] as Vec3Tuple,
            }
          : {}),
      };
      this.snapshots.set(clientId, snap);
    } else {
      snap.strokeId = strokeId;
      snap.holeIndex = this.holeIndex;
      snap.position[0] = position[0];
      snap.position[1] = position[1];
      snap.position[2] = position[2];
      snap.velocity[0] = velocity[0];
      snap.velocity[1] = velocity[1];
      snap.velocity[2] = velocity[2];
      snap.moving = moving;
      snap.sunk = sunk;
      snap.offCourse = offCourse;
      if (hasRiding) {
        snap.ridingOwnerId = ridingOwnerId;
        if (snap.ridingLocalPos) {
          snap.ridingLocalPos[0] = ridingLocalPos![0];
          snap.ridingLocalPos[1] = ridingLocalPos![1];
          snap.ridingLocalPos[2] = ridingLocalPos![2];
        } else {
          snap.ridingLocalPos = [
            ridingLocalPos![0],
            ridingLocalPos![1],
            ridingLocalPos![2],
          ];
        }
      } else {
        snap.ridingOwnerId = null;
        snap.ridingLocalPos = undefined;
      }
    }
  }

  private startTurnBasedPlayback(
    ev: PuttEvent,
    mainFixedLoop: FixedStepLoop
  ): void {
    // Handle manual reset immediately without rolling back obstacles
    if (ev.kind === 'reset') {
      if (this.turnPlaybackShooterId === ev.clientId) {
        this.finishTurnBasedPlayback();
      }
      this.upsertSnapshot(
        ev.clientId,
        ev.strokeId,
        ev.position,
        [0, 0, 0],
        false,
        false
      );
      this.onRemotePhysicsEvent(
        { type: 'oob', ballId: ev.clientId, reason: 'manual' },
        ev.clientId
      );
      return;
    }

    // If a previous remote playback was still winding down (e.g. tab was
    // backgrounded or frame-throttled), deterministically fast-forward it to
    // rest before finalizing so its audit & resting state match the shooter!
    if (this.turnPlaybackShooterId !== null) {
      this.fastForwardTurnBasedPlaybackToRest();
      this.finishTurnBasedPlayback();
    }

    // Remove ALL existing non-local balls from mainPhysics (keep local ball only!)
    // so no stale remote ball from a prior turn can interfere with this shot!
    for (const existingBall of this.mainPhysics.getAllBalls()) {
      if (existingBall.id !== this.localBallId) {
        this.mainPhysics.removeBall(existingBall.id);
      }
    }
    this.turnPlaybackRemoteIds.length = 0;
    this.turnPlaybackBallIds.clear();
    this.localShotOtherIds.length = 0;

    // Roll back rendered moving obstacles to the EXACT timestamp when the shooter struck!
    this.visualObstacleSec = Math.max(0, ev.obstacleTimeSec);
    this.clockMode = 'remote_playback';
    this.turnPlaybackShooterId = ev.clientId;
    this.turnPlaybackStrokeId = ev.strokeId;
    this.turnPlaybackEvent = ev;
    this.turnPlaybackSimSec = 0;
    mainFixedLoop.reset();
    this.updateVisualObstacles(this.visualObstacleSec);

    // Launch the shooter's ball FIRST (matching canonical insertion order)
    this.mainPhysics.launchBallFromEvent(ev.clientId, {
      position: ev.position,
      velocity: ev.velocity,
      lastSafePosition: ev.lastSafePosition,
      strokeCount: ev.strokeCount,
      emitPuttEvent:
        ev.kind === 'putt'
          ? { speed: ev.impactSpeed, sweetSpot: ev.sweetSpot }
          : undefined,
    });
    this.turnPlaybackBallIds.add(ev.clientId);
    this.turnPlaybackRemoteIds.push(ev.clientId);

    if (ev.kind === 'drop') {
      this.onRemotePhysicsEvent(
        {
          type: 'putt',
          ballId: ev.clientId,
          speed: ev.impactSpeed || 0.25,
          sweetSpot: 1,
        },
        ev.clientId
      );
    }

    // When Ball Collisions is enabled in Turn-Based mode, ONLY balls listed in
    // `ev.otherBalls` are currently placed/in-play on the hole! Hide our local
    // ball from physics collisions during playback if we haven't teed off yet.
    const localBall = this.mainPhysics.getBall(this.localBallId);
    if (localBall) {
      this.turnPlaybackSavedLocalInPlay = localBall.inPlay;
      localBall.inPlay = false;
    }
    if (this.ballCollisions && ev.otherBalls && ev.otherBalls.length > 0) {
      for (const other of ev.otherBalls) {
        const physicsBallId =
          other.clientId === this.localClientId
            ? this.localBallId
            : other.clientId;
        this.mainPhysics.setBallRestingState(
          physicsBallId,
          other.position,
          other.sunk,
          undefined,
          other.ridingOwnerId && other.ridingLocalPos
            ? { ownerId: other.ridingOwnerId, localPos: other.ridingLocalPos }
            : null
        );
        const placedOther = this.mainPhysics.getBall(physicsBallId);
        this.turnPlaybackBallIds.add(physicsBallId);
        if (physicsBallId !== this.localBallId) {
          this.turnPlaybackRemoteIds.push(physicsBallId);
          this.upsertSnapshot(
            other.clientId,
            ev.strokeId,
            placedOther ? placedOther.position : other.position,
            [0, 0, 0],
            false,
            other.sunk,
            false,
            placedOther?.ridingOwnerId ?? other.ridingOwnerId,
            placedOther?.ridingOwnerId
              ? placedOther.ridingLocalPos
              : other.ridingLocalPos
          );
        }
      }
    }

    // Ignore any initially overlapping/intersecting ball pairs until they cleanly separate!
    this.mainPhysics.markOverlappingPairsIgnored();

    this.upsertSnapshot(
      ev.clientId,
      ev.strokeId,
      ev.position,
      ev.velocity,
      true,
      false
    );
  }

  private fastForwardTurnBasedPlaybackToRest(): void {
    const maxRemainingSteps = Math.max(
      0,
      Math.ceil((MAX_PLAYBACK_SEC - this.turnPlaybackSimSec) / FIXED_PHYSICS_DT)
    );
    for (let i = 0; i < maxRemainingSteps; i++) {
      let anyMoving = false;
      for (const bid of this.turnPlaybackBallIds) {
        const b = this.mainPhysics.getBall(bid);
        if (b && !b.atRest && !b.sunk) {
          anyMoving = true;
          break;
        }
      }
      if (!anyMoving) break;
      this.updateVisualObstacles(this.visualObstacleSec);
      this.mainPhysics.step(FIXED_PHYSICS_DT);
      this.visualObstacleSec += FIXED_PHYSICS_DT;
      this.turnPlaybackSimSec += FIXED_PHYSICS_DT;
    }
    this.updateVisualObstacles(this.visualObstacleSec);
  }

  private finishTurnBasedPlayback(): void {
    const finishedShooter = this.turnPlaybackShooterId;
    const strokeId = this.turnPlaybackStrokeId ?? '';
    const sourceEvent = this.turnPlaybackEvent;
    const finalBalls: Record<
      string,
      { position: Vec3Tuple; sunk: boolean; strokes?: number }
    > = {};

    for (const bid of this.turnPlaybackBallIds) {
      const b = this.mainPhysics.getBall(bid);
      if (!b) continue;
      const ownerId =
        bid === this.localBallId ? this.localClientId : bid;
      if (ownerId) {
        finalBalls[ownerId] = {
          position: [b.position[0], b.position[1], b.position[2]],
          sunk: b.sunk,
          strokes: b.strokes,
        };
      }
      if (bid !== this.localBallId) {
        this.upsertSnapshot(
          bid,
          strokeId,
          b.position,
          [0, 0, 0],
          false,
          b.sunk,
          b.oobOffCourse,
          b.ridingOwnerId,
          b.ridingOwnerId ? b.ridingLocalPos : undefined
        );
      }
    }

    if (this.turnPlaybackSavedLocalInPlay !== null) {
      const localBall = this.mainPhysics.getBall(this.localBallId);
      if (localBall) {
        localBall.inPlay = localBall.oobOffCourse
          ? false
          : this.turnPlaybackSavedLocalInPlay;
      }
      this.turnPlaybackSavedLocalInPlay = null;
    }

    let audit: CompletedStrokeAudit | null = null;
    if (finishedShooter && strokeId && sourceEvent) {
      audit = {
        strokeId,
        shooterClientId: finishedShooter,
        holeIndex: this.holeIndex,
        event: sourceEvent,
        finalBalls,
      };
      this.recordCompletedAudit(audit);
    }

    this.turnPlaybackShooterId = null;
    this.turnPlaybackStrokeId = null;
    this.turnPlaybackEvent = null;
    this.turnPlaybackSimSec = 0;
    this.turnPlaybackBallIds.clear();
    this.clockMode = 'catch_up';

    if (finishedShooter) {
      this.onTurnPlaybackComplete?.(finishedShooter, audit);
      if (audit) {
        this.onRemoteSimComplete?.(audit);
      }
    }
  }

  private getOrCreateSimultaneousSim(clientId: string): SimultaneousRemoteSim {
    const existing = this.simRemoteSims.get(clientId);
    if (existing) return existing;

    const world = new PhysicsWorld({
      triangles: [],
      bvh: this.mainPhysics.getBVH(),
      cups: this.cups,
      oobMinY: this.oobMinY,
      waterLevel: this.waterLevel,
      gravity: this.mainPhysics.getGravity(),
      ballCollisions: false,
    });

    const entry: SimultaneousRemoteSim = {
      clientId,
      strokeId: '',
      world,
      unsub: () => {},
      fixedLoop: new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1),
      clockSec: 0,
      elapsedSec: 0,
      active: false,
      suppressAudio: false,
    };

    entry.unsub = world.onEvent((ev) => {
      if (!entry.suppressAudio) {
        this.onRemotePhysicsEvent(ev, clientId);
      }
    });

    this.simRemoteSims.set(clientId, entry);
    return entry;
  }

  private startSimultaneousPlayback(
    ev: PuttEvent,
    liveObstacleSec: number
  ): void {
    if (ev.kind === 'reset') {
      const existing = this.simRemoteSims.get(ev.clientId);
      if (existing) {
        existing.active = false;
        existing.world.setBallRestingState(ev.clientId, ev.position, false, ev.strokeCount);
      }
      this.upsertSnapshot(
        ev.clientId,
        ev.strokeId,
        ev.position,
        [0, 0, 0],
        false,
        false
      );
      this.onRemotePhysicsEvent(
        { type: 'oob', ballId: ev.clientId, reason: 'manual' },
        ev.clientId
      );
      return;
    }

    const sim = this.getOrCreateSimultaneousSim(ev.clientId);
    sim.strokeId = ev.strokeId;
    sim.clockSec = Math.max(0, ev.obstacleTimeSec);
    sim.elapsedSec = 0;
    sim.active = true;
    sim.fixedLoop.reset();
    this.simActiveEvents.set(ev.clientId, ev);

    const lagSec = liveObstacleSec - sim.clockSec;
    const needsLagCatchup = lagSec > SIMULTANEOUS_LAG_SKIP_THRESHOLD_SEC;

    sim.suppressAudio = needsLagCatchup;
    sim.world.launchBallFromEvent(ev.clientId, {
      position: ev.position,
      velocity: ev.velocity,
      lastSafePosition: ev.lastSafePosition,
      strokeCount: ev.strokeCount,
      emitPuttEvent:
        ev.kind === 'putt'
          ? { speed: ev.impactSpeed, sweetSpot: ev.sweetSpot }
          : undefined,
    });
    if (ev.kind === 'drop' && !needsLagCatchup) {
      this.onRemotePhysicsEvent(
        {
          type: 'putt',
          ballId: ev.clientId,
          speed: ev.impactSpeed || 0.25,
          sweetSpot: 1,
        },
        ev.clientId
      );
    }

    // If a large network stall (> 1.5s) delayed arrival, silently fast-forward the
    // excess lag using exact `1/240 s` obstacle substeps so the ball isn't seconds late!
    if (needsLagCatchup) {
      const targetFastForwardSec = Math.max(0, lagSec - 0.15);
      const substeps = Math.min(
        SIMULTANEOUS_MAX_FASTFORWARD_SUBSTEPS,
        Math.floor(targetFastForwardSec / FIXED_PHYSICS_DT)
      );
      for (let i = 0; i < substeps; i++) {
        if (this.obstacleSampler?.hasObstacles()) {
          this.obstacleSampler.update(sim.clockSec);
          sim.world.setDynamicTriangles(this.obstacleSampler.dynamicTriangles);
        }
        sim.world.step(FIXED_PHYSICS_DT);
        sim.clockSec += FIXED_PHYSICS_DT;
        sim.elapsedSec += FIXED_PHYSICS_DT;
        const b = sim.world.getBall(ev.clientId);
        if (!b || b.atRest || b.sunk) {
          sim.active = false;
          break;
        }
      }
      sim.suppressAudio = false;
    }

    const ball = sim.world.getBall(ev.clientId);
    if (ball) {
      if (!sim.active) {
        const audit: CompletedStrokeAudit = {
          strokeId: sim.strokeId,
          shooterClientId: sim.clientId,
          holeIndex: this.holeIndex,
          event: ev,
          finalBalls: {
            [sim.clientId]: {
              position: [ball.position[0], ball.position[1], ball.position[2]],
              sunk: ball.sunk,
              strokes: ball.strokes,
            },
          },
        };
        this.recordCompletedAudit(audit);
        this.onRemoteSimComplete?.(audit);
      }
      this.upsertSnapshot(
        ev.clientId,
        ev.strokeId,
        ball.position,
        ball.velocity,
        sim.active && !ball.atRest && !ball.sunk,
        ball.sunk,
        ball.oobOffCourse,
        ball.ridingOwnerId,
        ball.ridingOwnerId ? ball.ridingLocalPos : undefined
      );
    }
  }

  /**
   * Ensures a pinned hole-start checkpoint at tick 0 always exists while in
   * Unified Simultaneous + Collisions mode so rollback can never run out of
   * history on the active hole.
   */
  private ensureUnifiedHoleStartCheckpoint(): void {
    if (!this.mainPhysics) return;
    if (
      this.unifiedCheckpoints.length > 0 &&
      this.unifiedCheckpoints[0].tick === 0 &&
      this.unifiedCheckpoints[0].pinned
    ) {
      return;
    }
    this.saveUnifiedCheckpoint(0, true);
  }

  private saveUnifiedCheckpoint(tick: number, pinned = false): void {
    const snap = this.mainPhysics.captureSnapshot();
    // Replace existing checkpoint at the same tick, preserving pinned status
    const existingIdx = this.unifiedCheckpoints.findIndex((c) => c.tick === tick);
    if (existingIdx >= 0) {
      this.unifiedCheckpoints[existingIdx].snapshot = snap;
      if (pinned) {
        this.unifiedCheckpoints[existingIdx].pinned = true;
      }
      return;
    }
    this.unifiedCheckpoints.push({ tick, snapshot: snap, pinned });
    if (
      this.unifiedCheckpoints.length > 1 &&
      this.unifiedCheckpoints[this.unifiedCheckpoints.length - 2].tick > tick
    ) {
      this.unifiedCheckpoints.sort((a, b) => a.tick - b.tick);
    }
    // Prune ONLY unpinned periodic rolling checkpoints; pinned hole-start and
    // per-putt checkpoints are retained for the entire active hole!
    let unpinnedCount = 0;
    for (let i = 0; i < this.unifiedCheckpoints.length; i++) {
      if (!this.unifiedCheckpoints[i].pinned) unpinnedCount++;
    }
    while (unpinnedCount > UNIFIED_MAX_ROLLING_CHECKPOINTS) {
      const oldestUnpinnedIdx = this.unifiedCheckpoints.findIndex(
        (c) => !c.pinned
      );
      if (oldestUnpinnedIdx < 0) break;
      this.unifiedCheckpoints.splice(oldestUnpinnedIdx, 1);
      unpinnedCount--;
    }
  }

  private recordUnifiedEvent(hitTick: number, event: PuttEvent): void {
    if (
      this.unifiedEventLog.some(
        (entry) => entry.event.strokeId === event.strokeId
      )
    ) {
      return;
    }
    this.unifiedEventLog.push({ hitTick, event });
    this.unifiedEventLog.sort((a, b) => {
      if (a.hitTick !== b.hitTick) return a.hitTick - b.hitTick;
      return a.event.clientId.localeCompare(b.event.clientId);
    });
  }

  /**
   * Applies a `PuttEvent` on the unified Simultaneous + Collisions timeline.
   * Returns `false` if the putt is cancelled because the ball was already knocked
   * into motion, sunk, or moved away from its pre-shot spot before `ev.hitTick`!
   */
  private applyUnifiedEventToMainPhysics(
    ev: PuttEvent,
    emitPuttSound: boolean
  ): boolean {
    const ballId =
      ev.clientId === this.localClientId ? this.localBallId : ev.clientId;

    const existing = this.mainPhysics.getBall(ballId);

    if (ev.kind === 'reset') {
      // Never un-sink a ball that was already knocked into the cup before this reset!
      if (existing?.sunk) {
        return false;
      }
      if (ev.clientId !== this.localClientId) {
        this.unifiedRemoteStrokeIds.set(ev.clientId, ev.strokeId);
        this.unifiedActiveEvents.delete(ev.clientId);
      }
      // Preserve both free secondary resets (existing.strokes) and paid resets
      // (existing.strokes + 1) without charging for any earlier cancelled putt.
      const resolvedResetStrokes = existing
        ? Math.min(
            existing.strokes + 1,
            Math.max(existing.strokes, ev.strokeCount)
          )
        : ev.strokeCount;
      const b = this.mainPhysics.setBallRestingState(
        ballId,
        ev.position,
        false,
        resolvedResetStrokes
      );
      b.ownerId = ev.clientId;
      if (ev.clientId !== this.localClientId) {
        this.syncUnifiedTrackAfterEvent(ev.clientId, b);
      }
      if (emitPuttSound && ev.clientId !== this.localClientId) {
        this.onRemotePhysicsEvent(
          { type: 'oob', ballId: ev.clientId, reason: 'manual' },
          ev.clientId
        );
      }
      return true;
    }

    if (existing) {
      // If another player's ball hit this ball BEFORE this putt happened (so the
      // ball is already moving, sunk, or knocked away from where the player swung),
      // the putt does not happen!
      if (!existing.atRest || existing.sunk) {
        return false;
      }
      const driftFromSwingSpot = detHypot3(
        existing.position[0] - ev.position[0],
        existing.position[1] - ev.position[1],
        existing.position[2] - ev.position[2]
      );
      if (driftFromSwingSpot > 0.015) {
        return false;
      }
    }

    // Derive deterministic stroke count from the simulated ball's actual valid
    // strokes (+1 for this valid putt) so an earlier invalidated putt never
    // inflates the score on subsequent putts!
    const resolvedStrokeCount = existing
      ? existing.strokes + 1
      : Math.max(1, ev.strokeCount);

    const b = this.mainPhysics.launchBallFromEvent(ballId, {
      position: ev.position,
      velocity: ev.velocity,
      lastSafePosition: ev.lastSafePosition,
      strokeCount: resolvedStrokeCount,
      emitPuttEvent: undefined,
    });
    b.ownerId = ev.clientId;
    if (ev.clientId !== this.localClientId) {
      this.unifiedRemoteStrokeIds.set(ev.clientId, ev.strokeId);
      this.unifiedActiveEvents.set(ev.clientId, ev);
      this.syncUnifiedTrackAfterEvent(ev.clientId, b);
    }
    this.mainPhysics.markOverlappingPairsIgnored();

    if (emitPuttSound && ev.clientId !== this.localClientId) {
      this.onRemotePhysicsEvent(
        {
          type: 'putt',
          ballId: ev.clientId,
          speed: ev.impactSpeed || 0.25,
          sweetSpot: ev.sweetSpot,
        },
        ev.clientId
      );
    }
    return true;
  }

  private syncUnifiedTrackAfterEvent(
    clientId: string,
    b: {
      position: Vec3Tuple;
      atRest: boolean;
      sunk: boolean;
      strokes: number;
    }
  ): void {
    const moving = !b.atRest && !b.sunk;
    let track = this.unifiedRemoteTracks.get(clientId);
    if (!track) {
      track = {
        wasMoving: moving,
        wasSunk: b.sunk,
        prevStrokes: b.strokes,
        prevPos: [b.position[0], b.position[1], b.position[2]],
        disturbedPendingCommit: false,
        disturbedOobPenalized: false,
      };
      this.unifiedRemoteTracks.set(clientId, track);
    } else {
      track.wasMoving = moving;
      track.wasSunk = b.sunk;
      track.prevStrokes = b.strokes;
      track.prevPos[0] = b.position[0];
      track.prevPos[1] = b.position[1];
      track.prevPos[2] = b.position[2];
      track.disturbedPendingCommit = false;
      track.disturbedOobPenalized = false;
    }
  }

  /**
   * Keeps the unified remote tracking baseline aligned when an externally
   * committed ball is seeded/updated into `mainPhysics` while idle.
   */
  seedUnifiedRemoteBaseline(
    clientId: string,
    strokeId: string | null | undefined,
    position: Vec3Tuple,
    sunk: boolean,
    strokes: number
  ): void {
    if (strokeId && !this.unifiedRemoteStrokeIds.has(clientId)) {
      this.unifiedRemoteStrokeIds.set(clientId, strokeId);
    }
    const existing = this.unifiedRemoteTracks.get(clientId);
    if (!existing) {
      this.unifiedRemoteTracks.set(clientId, {
        wasMoving: false,
        wasSunk: sunk,
        prevStrokes: strokes,
        prevPos: [position[0], position[1], position[2]],
        disturbedPendingCommit: false,
        disturbedOobPenalized: false,
      });
    } else if (!existing.disturbedPendingCommit && !existing.wasMoving) {
      existing.wasSunk = sunk;
      existing.prevStrokes = strokes;
      existing.prevPos[0] = position[0];
      existing.prevPos[1] = position[1];
      existing.prevPos[2] = position[2];
    }
  }

  private syncAllUnifiedRemoteSnapshots(): void {
    for (const b of this.mainPhysics.getAllBalls()) {
      if (b.id === this.localBallId) continue;
      const moving = !b.atRest && !b.sunk;
      let strokeId = this.unifiedRemoteStrokeIds.get(b.id) ?? '';
      let track = this.unifiedRemoteTracks.get(b.id);
      if (!track) {
        track = {
          wasMoving: moving,
          wasSunk: b.sunk,
          prevStrokes: b.strokes,
          prevPos: [b.position[0], b.position[1], b.position[2]],
          disturbedPendingCommit: false,
          disturbedOobPenalized: false,
        };
        this.unifiedRemoteTracks.set(b.id, track);
      } else {
        const hasOwnActiveShot = this.unifiedActiveEvents.has(b.id);
        const becameMoving = !track.wasMoving && moving;
        const newlySunk = !track.wasSunk && b.sunk;
        const oobPenalized = b.strokes > track.prevStrokes;
        const shiftedWhileResting =
          !moving &&
          !b.ridingOwnerId &&
          detHypot3(
            b.position[0] - track.prevPos[0],
            b.position[1] - track.prevPos[1],
            b.position[2] - track.prevPos[2]
          ) > 0.015;
        if (
          !hasOwnActiveShot &&
          (becameMoving || newlySunk || oobPenalized || shiftedWhileResting)
        ) {
          if (!track.disturbedPendingCommit) {
            strokeId = `disturbed-${b.id}-${this.holeIndex}-${++this.unifiedDisturbSeq}`;
            this.unifiedRemoteStrokeIds.set(b.id, strokeId);
          }
          track.disturbedPendingCommit = true;
          if (oobPenalized) {
            track.disturbedOobPenalized = true;
          }
        }
        track.wasMoving = moving;
        track.wasSunk = b.sunk;
        track.prevStrokes = b.strokes;
        track.prevPos[0] = b.position[0];
        track.prevPos[1] = b.position[1];
        track.prevPos[2] = b.position[2];
      }

      this.upsertSnapshot(
        b.id,
        strokeId,
        b.position,
        moving ? b.velocity : [0, 0, 0],
        moving,
        b.sunk,
        b.oobOffCourse,
        b.ridingOwnerId,
        b.ridingOwnerId ? b.ridingLocalPos : undefined
      );
      if (!moving) {
        const activeEv = this.unifiedActiveEvents.get(b.id);
        if (activeEv && activeEv.strokeId === strokeId) {
          this.unifiedActiveEvents.delete(b.id);
          track.disturbedPendingCommit = false;
          track.disturbedOobPenalized = false;
          const audit: CompletedStrokeAudit = {
            strokeId: activeEv.strokeId,
            shooterClientId: b.id,
            holeIndex: this.holeIndex,
            event: activeEv,
            finalBalls: {
              [b.id]: {
                position: [b.position[0], b.position[1], b.position[2]],
                sunk: b.sunk,
                strokes: b.strokes,
              },
            },
          };
          this.recordCompletedAudit(audit);
          this.onRemoteSimComplete?.(audit);
        } else if (track.disturbedPendingCommit) {
          track.disturbedPendingCommit = false;
          const oob = track.disturbedOobPenalized;
          track.disturbedOobPenalized = false;
          this.onUnifiedRemoteBallDisturbed?.({
            clientId: b.id,
            holeIndex: this.holeIndex,
            strokeId,
            position: [b.position[0], b.position[1], b.position[2]],
            sunk: b.sunk,
            strokes: b.strokes,
            oobPenalized: oob,
            ridingOwnerId: b.ridingOwnerId,
            ridingLocalPos: b.ridingOwnerId
              ? [b.ridingLocalPos[0], b.ridingLocalPos[1], b.ridingLocalPos[2]]
              : undefined,
          });
        }
      }
    }
  }

  /**
   * Simultaneous + Ball Collisions entry point:
   * - Advances arriving remote shots from their exact quantized `hitTick` to the
   *   current unified `unifiedSimTick` so all balls run on the same live clock!
   * - If other balls were already in motion during `[hitTick, unifiedSimTick]`,
   *   rolls back to the nearest saved checkpoint `<= hitTick` and deterministically
   *   replays all events in `(hitTick, clientId)` order to `unifiedSimTick`.
   */
  private startUnifiedSimultaneousPlayback(
    ev: PuttEvent,
    liveObstacleSec: number
  ): void {
    this.ensureUnifiedHoleStartCheckpoint();
    if (!this.unifiedInitialized) {
      this.unifiedSimTick = Math.max(
        0,
        Math.floor(liveObstacleSec / FIXED_PHYSICS_DT)
      );
      this.unifiedInitialized = true;
    }

    let evTick = Math.max(0, Math.round(ev.obstacleTimeSec / FIXED_PHYSICS_DT));

    // Tiny clock skew where sender's room clock is slightly ahead of ours:
    // queue to fire on the exact integer tick `evTick`!
    if (evTick > this.unifiedSimTick) {
      if (evTick - this.unifiedSimTick <= UNIFIED_MAX_FUTURE_SKEW_TICKS) {
        this.recordUnifiedEvent(evTick, ev);
        this.unifiedPendingFutureEvents.push({ hitTick: evTick, event: ev });
        this.unifiedPendingFutureEvents.sort((a, b) => {
          if (a.hitTick !== b.hitTick) return a.hitTick - b.hitTick;
          return a.event.clientId.localeCompare(b.event.clientId);
        });
        return;
      }
      evTick = this.unifiedSimTick;
    }

    // Roll back whenever balls are currently moving OR this event belongs to an
    // earlier tick while ANY other event already ran on this hole (including an
    // earlier putt that already rolled through `evTick` and settled before now!).
    const hadOtherEvents = this.unifiedEventLog.some(
      (entry) => entry.event.strokeId !== ev.strokeId
    );
    const hadConcurrentActivity =
      this.mainPhysics.hasMovingBalls() ||
      (evTick < this.unifiedSimTick && hadOtherEvents);

    this.recordUnifiedEvent(evTick, ev);

    const localBallBefore = this.mainPhysics.getBall(this.localBallId);
    const localWasAtRest = localBallBefore ? localBallBefore.atRest : true;
    const localWasSunk = localBallBefore ? localBallBefore.sunk : false;
    const localPrevStrokes = localBallBefore ? localBallBefore.strokes : 0;

    // Find latest saved checkpoint at or before `evTick`
    let rollbackCkpt: UnifiedCheckpoint | null = null;
    if (hadConcurrentActivity) {
      for (let i = this.unifiedCheckpoints.length - 1; i >= 0; i--) {
        if (this.unifiedCheckpoints[i].tick <= evTick) {
          rollbackCkpt = this.unifiedCheckpoints[i];
          break;
        }
      }
      if (!rollbackCkpt && this.unifiedCheckpoints.length > 0) {
        // Oldest checkpoint is slightly newer than `evTick`: roll back to it and
        // clamp this event's replay tick instead of double-stepping active balls!
        rollbackCkpt = this.unifiedCheckpoints[0];
        evTick = rollbackCkpt.tick;
        for (let i = 0; i < this.unifiedEventLog.length; i++) {
          if (this.unifiedEventLog[i].event.strokeId === ev.strokeId) {
            this.unifiedEventLog[i].hitTick = evTick;
            break;
          }
        }
        this.unifiedEventLog.sort((a, b) => {
          if (a.hitTick !== b.hitTick) return a.hitTick - b.hitTick;
          return a.event.clientId.localeCompare(b.event.clientId);
        });
      }
    }

    let cancelledLocalShot = false;
    let incomingEventApplied = false;
    const prevSuppress = this.mainPhysics.suppressEvents;
    this.mainPhysics.suppressEvents = true;
    try {
      if (rollbackCkpt) {
        this.mainPhysics.restoreSnapshot(rollbackCkpt.snapshot);
        // Clear any remote active-shot tracking for events at or after rollbackCkpt.tick
        // so that if a previously active remote putt gets invalidated during replay,
        // we never emit a bogus completion audit for the cancelled shot!
        const replayedStrokeIds = new Set<string>();
        for (let i = 0; i < this.unifiedEventLog.length; i++) {
          if (this.unifiedEventLog[i].hitTick >= rollbackCkpt.tick) {
            replayedStrokeIds.add(this.unifiedEventLog[i].event.strokeId);
          }
        }
        for (const [cid, activeEv] of Array.from(
          this.unifiedActiveEvents.entries()
        )) {
          if (replayedStrokeIds.has(activeEv.strokeId)) {
            this.unifiedActiveEvents.delete(cid);
            const restoredBall = this.mainPhysics.getBall(cid);
            if (restoredBall) {
              this.syncUnifiedTrackAfterEvent(cid, restoredBall);
            }
          }
        }
        // Drop invalidated checkpoints strictly newer than rollbackCkpt.tick;
        // newer pre-putt pinned checkpoints will be re-captured below as events replay!
        while (
          this.unifiedCheckpoints.length > 0 &&
          this.unifiedCheckpoints[this.unifiedCheckpoints.length - 1].tick >
            rollbackCkpt.tick
        ) {
          this.unifiedCheckpoints.pop();
        }

        let t = rollbackCkpt.tick;
        while (t < this.unifiedSimTick) {
          let hasEventAtTick = false;
          for (let i = 0; i < this.unifiedEventLog.length; i++) {
            if (this.unifiedEventLog[i].hitTick === t) {
              hasEventAtTick = true;
              break;
            }
          }
          if (hasEventAtTick) {
            // Pin pre-putt state right before replaying events at tick `t`
            this.saveUnifiedCheckpoint(t, true);
            for (let i = 0; i < this.unifiedEventLog.length; i++) {
              const entry = this.unifiedEventLog[i];
              if (entry.hitTick === t) {
                const applied = this.applyUnifiedEventToMainPhysics(
                  entry.event,
                  false
                );
                if (entry.event.strokeId === ev.strokeId && applied) {
                  incomingEventApplied = true;
                }
                if (!applied && entry.event.clientId === this.localClientId) {
                  cancelledLocalShot = true;
                }
              }
            }
          } else if (
            t > rollbackCkpt.tick &&
            t % UNIFIED_CHECKPOINT_INTERVAL_TICKS === 0
          ) {
            this.saveUnifiedCheckpoint(t, false);
          }

          if (!this.mainPhysics.hasMovingBalls()) {
            // Skip idle gaps directly to the next scheduled event (or unifiedSimTick)
            let nextTick = this.unifiedSimTick;
            for (let i = 0; i < this.unifiedEventLog.length; i++) {
              const ht = this.unifiedEventLog[i].hitTick;
              if (ht > t && ht < nextTick) {
                nextTick = ht;
                break;
              }
            }
            t = nextTick;
            this.updateVisualObstacles(t * FIXED_PHYSICS_DT);
            continue;
          }

          this.updateVisualObstacles(t * FIXED_PHYSICS_DT);
          this.mainPhysics.step(FIXED_PHYSICS_DT);
          t++;
        }

        // Inject any events scheduled right on the current tick
        let hasEventAtCurrent = false;
        for (let i = 0; i < this.unifiedEventLog.length; i++) {
          if (this.unifiedEventLog[i].hitTick === this.unifiedSimTick) {
            hasEventAtCurrent = true;
            break;
          }
        }
        if (hasEventAtCurrent) {
          this.saveUnifiedCheckpoint(this.unifiedSimTick, true);
          for (let i = 0; i < this.unifiedEventLog.length; i++) {
            const entry = this.unifiedEventLog[i];
            if (entry.hitTick === this.unifiedSimTick) {
              const applied = this.applyUnifiedEventToMainPhysics(
                entry.event,
                false
              );
              if (entry.event.strokeId === ev.strokeId && applied) {
                incomingEventApplied = true;
              }
              if (!applied && entry.event.clientId === this.localClientId) {
                cancelledLocalShot = true;
              }
            }
          }
        }
      } else if (hadConcurrentActivity) {
        // Fallback if somehow no checkpoint existed at all
        this.saveUnifiedCheckpoint(this.unifiedSimTick, true);
        incomingEventApplied = this.applyUnifiedEventToMainPhysics(ev, false);
      } else {
        // Fast-forward path: no other balls moved during `[evTick, unifiedSimTick]`.
        // Pin a pre-putt checkpoint at `evTick` so any future rollback lands right here!
        this.saveUnifiedCheckpoint(evTick, true);
        incomingEventApplied = this.applyUnifiedEventToMainPhysics(ev, false);
        for (let t = evTick; t < this.unifiedSimTick; t++) {
          if (!this.mainPhysics.hasMovingBalls()) {
            this.updateVisualObstacles(this.unifiedSimTick * FIXED_PHYSICS_DT);
            break;
          }
          if (t > evTick && t % UNIFIED_CHECKPOINT_INTERVAL_TICKS === 0) {
            this.saveUnifiedCheckpoint(t, false);
          }
          this.updateVisualObstacles(t * FIXED_PHYSICS_DT);
          this.mainPhysics.step(FIXED_PHYSICS_DT);
        }
      }
    } finally {
      this.mainPhysics.suppressEvents = prevSuppress;
    }

    // Emit the remote putt/reset SFX only when the event was actually valid and applied!
    if (incomingEventApplied && ev.clientId !== this.localClientId) {
      if (ev.kind === 'reset') {
        this.onRemotePhysicsEvent(
          { type: 'oob', ballId: ev.clientId, reason: 'manual' },
          ev.clientId
        );
      } else {
        this.onRemotePhysicsEvent(
          {
            type: 'putt',
            ballId: ev.clientId,
            speed: ev.impactSpeed || 0.25,
            sweetSpot: ev.sweetSpot,
          },
          ev.clientId
        );
      }
    }

    this.visualObstacleSec = this.unifiedSimTick * FIXED_PHYSICS_DT;
    this.updateVisualObstacles(this.visualObstacleSec);
    this.syncAllUnifiedRemoteSnapshots();

    const localBallAfter = this.mainPhysics.getBall(this.localBallId);
    if (localBallAfter) {
      const startedMoving = localWasAtRest && !localBallAfter.atRest;
      const settledToRest =
        !localWasAtRest && localBallAfter.atRest && !localBallAfter.sunk;
      const sunkNow = !localWasSunk && localBallAfter.sunk;
      const oobPenalized =
        !cancelledLocalShot && localBallAfter.strokes > localPrevStrokes;
      if (
        startedMoving ||
        settledToRest ||
        sunkNow ||
        oobPenalized ||
        cancelledLocalShot
      ) {
        this.onUnifiedLocalBallDisturbed?.({
          startedMoving,
          settledToRest,
          sunk: sunkNow,
          oobPenalized,
          cancelledLocalShot,
        });
      }
    }
  }

  /**
   * Advances both the main physics world (local shots, Turn-Based rollback
   * playback, OR Unified-Clock Simultaneous + Collisions) and any concurrent
   * non-collision Simultaneous remote ball simulations!
   */
  step(
    dt: number,
    liveObstacleSec: number,
    mainFixedLoop: FixedStepLoop
  ): void {
    // 0. Unified-Clock Simultaneous + Ball Collisions mode:
    //    All live balls (local + remote) share a single 240 Hz integer tick timeline!
    if (this.isUnifiedSimCollisionsActive()) {
      this.ensureUnifiedHoleStartCheckpoint();
      const targetTick = Math.max(
        0,
        Math.floor(liveObstacleSec / FIXED_PHYSICS_DT)
      );
      if (!this.unifiedInitialized) {
        this.unifiedSimTick = targetTick;
        this.unifiedInitialized = true;
        this.saveUnifiedCheckpoint(this.unifiedSimTick, false);
      }

      const deltaTicks = targetTick - this.unifiedSimTick;
      if (deltaTicks > 0) {
        const hasPendingFuture = this.unifiedPendingFutureEvents.length > 0;
        if (!this.mainPhysics.hasMovingBalls() && !hasPendingFuture) {
          // Idle: jump cleanly to live tick without wasting substeps
          this.unifiedSimTick = targetTick;
          const lastCkpt =
            this.unifiedCheckpoints[this.unifiedCheckpoints.length - 1];
          if (
            !lastCkpt ||
            this.unifiedSimTick - lastCkpt.tick >=
              UNIFIED_CHECKPOINT_INTERVAL_TICKS
          ) {
            this.saveUnifiedCheckpoint(this.unifiedSimTick, false);
          }
        } else {
          // Run up to 24 ticks per frame (or fast-forward larger tab-background gaps up to 240 ticks)
          const stepBudget = deltaTicks > 48 ? Math.min(deltaTicks, 240) : Math.min(deltaTicks, 24);
          for (let i = 0; i < stepBudget; i++) {
            const t = this.unifiedSimTick;
            const hasDueEvent =
              this.unifiedPendingFutureEvents.length > 0 &&
              this.unifiedPendingFutureEvents[0].hitTick <= t;
            if (hasDueEvent) {
              // Pin pre-putt state right before applying queued events at tick `t`
              this.saveUnifiedCheckpoint(t, true);
              while (
                this.unifiedPendingFutureEvents.length > 0 &&
                this.unifiedPendingFutureEvents[0].hitTick <= t
              ) {
                const due = this.unifiedPendingFutureEvents.shift()!;
                this.applyUnifiedEventToMainPhysics(due.event, true);
              }
            } else if (t % UNIFIED_CHECKPOINT_INTERVAL_TICKS === 0) {
              this.saveUnifiedCheckpoint(t, false);
            }
            this.updateVisualObstacles(t * FIXED_PHYSICS_DT);
            this.mainPhysics.step(FIXED_PHYSICS_DT);
            this.unifiedSimTick++;
          }
        }
      }

      this.visualObstacleSec = this.unifiedSimTick * FIXED_PHYSICS_DT;
      this.clockMode = 'live';
      this.updateVisualObstacles(this.visualObstacleSec);
      this.syncAllUnifiedRemoteSnapshots();
      return;
    }

    // 1. Step main PhysicsWorld + visual moving-obstacle clock
    if (this.clockMode === 'remote_playback') {
      mainFixedLoop.advance(dt, (subDt) => {
        this.updateVisualObstacles(this.visualObstacleSec);
        this.mainPhysics.step(subDt);
        this.visualObstacleSec += subDt;
        this.turnPlaybackSimSec += subDt;
      });
      // Ensure rendered visuals match latest substep clock
      this.updateVisualObstacles(this.visualObstacleSec);

      let anyMoving = false;
      for (const bid of this.turnPlaybackBallIds) {
        const b = this.mainPhysics.getBall(bid);
        if (!b) continue;
        const moving = !b.atRest && !b.sunk;
        if (moving) anyMoving = true;
        if (bid !== this.localBallId) {
          this.upsertSnapshot(
            bid,
            this.turnPlaybackStrokeId ?? '',
            b.position,
            b.velocity,
            moving,
            b.sunk,
            b.oobOffCourse,
            b.ridingOwnerId,
            b.ridingOwnerId ? b.ridingLocalPos : undefined
          );
        }
      }

      if (!anyMoving || this.turnPlaybackSimSec >= MAX_PLAYBACK_SEC) {
        this.finishTurnBasedPlayback();
      }
    } else if (this.clockMode === 'local_shot') {
      mainFixedLoop.advance(dt, (subDt) => {
        this.updateVisualObstacles(this.visualObstacleSec);
        this.mainPhysics.step(subDt);
        this.visualObstacleSec += subDt;
      });
      this.updateVisualObstacles(this.visualObstacleSec);

      // Keep shooter's visual snapshots of any bumped other balls in lockstep at 60–90 fps!
      for (const otherId of this.localShotOtherIds) {
        const b = this.mainPhysics.getBall(otherId);
        if (!b) continue;
        const moving = !b.atRest && !b.sunk;
        this.upsertSnapshot(
          otherId,
          this.localShotStrokeId,
          b.position,
          moving ? b.velocity : [0, 0, 0],
          moving,
          b.sunk,
          b.oobOffCourse
        );
      }

      // Check if all balls in mainPhysics have settled
      if (!this.mainPhysics.hasMovingBalls()) {
        this.localShotOtherIds.length = 0;
        this.clockMode = 'catch_up';
      }
    } else if (this.clockMode === 'catch_up') {
      const gap = liveObstacleSec - this.visualObstacleSec;
      if (gap <= 0.002) {
        this.visualObstacleSec = liveObstacleSec;
        this.clockMode = 'live';
      } else {
        this.visualObstacleSec = Math.min(
          liveObstacleSec,
          this.visualObstacleSec + dt * CATCH_UP_RATE
        );
        if (liveObstacleSec - this.visualObstacleSec <= 0.002) {
          this.visualObstacleSec = liveObstacleSec;
          this.clockMode = 'live';
        }
      }
      this.updateVisualObstacles(this.visualObstacleSec);
      mainFixedLoop.advance(dt, (subDt) => {
        this.mainPhysics.step(subDt);
      });
    } else {
      // 'live' mode: track synchronized room obstacle clock directly
      this.visualObstacleSec = liveObstacleSec;
      this.updateVisualObstacles(this.visualObstacleSec);
      mainFixedLoop.advance(dt, (subDt) => {
        this.mainPhysics.step(subDt);
      });
    }

    // 2. Step independent Simultaneous-mode remote simulations (at their own exact hit times!)
    if (this.simRemoteSims.size > 0) {
      const hasObstacles = Boolean(this.obstacleSampler?.hasObstacles());
      for (const sim of this.simRemoteSims.values()) {
        if (!sim.active) continue;
        sim.fixedLoop.advance(dt, (subDt) => {
          if (hasObstacles && this.obstacleSampler) {
            this.obstacleSampler.update(sim.clockSec);
            sim.world.setDynamicTriangles(
              this.obstacleSampler.dynamicTriangles
            );
            sim.world.syncRidingBalls();
          }
          sim.world.step(subDt);
          sim.clockSec += subDt;
          sim.elapsedSec += subDt;
        });

        const ball = sim.world.getBall(sim.clientId);
        if (!ball) {
          sim.active = false;
          continue;
        }
        const stillMoving =
          !ball.atRest && !ball.sunk && sim.elapsedSec < MAX_PLAYBACK_SEC;
        if (!stillMoving) {
          sim.active = false;
          const ev = this.simActiveEvents.get(sim.clientId);
          if (ev && ev.strokeId === sim.strokeId) {
            const audit: CompletedStrokeAudit = {
              strokeId: sim.strokeId,
              shooterClientId: sim.clientId,
              holeIndex: this.holeIndex,
              event: ev,
              finalBalls: {
                [sim.clientId]: {
                  position: [
                    ball.position[0],
                    ball.position[1],
                    ball.position[2],
                  ],
                  sunk: ball.sunk,
                  strokes: ball.strokes,
                },
              },
            };
            this.recordCompletedAudit(audit);
            this.onRemoteSimComplete?.(audit);
          }
        }
        this.upsertSnapshot(
          sim.clientId,
          sim.strokeId,
          ball.position,
          stillMoving ? ball.velocity : [0, 0, 0],
          stillMoving,
          ball.sunk,
          ball.oobOffCourse,
          ball.ridingOwnerId,
          ball.ridingOwnerId ? ball.ridingLocalPos : undefined
        );
      }
    }
  }

  /**
   * Removes a disconnected peer's remote simulation & snapshot.
   */
  removePeer(clientId: string): void {
    const sim = this.simRemoteSims.get(clientId);
    if (sim) {
      sim.unsub();
      this.simRemoteSims.delete(clientId);
    }
    if (this.turnPlaybackShooterId === clientId) {
      this.finishTurnBasedPlayback();
    }
    this.snapshots.delete(clientId);
    this.unifiedRemoteStrokeIds.delete(clientId);
    this.unifiedActiveEvents.delete(clientId);
    this.unifiedRemoteTracks.delete(clientId);
  }

  clearSimulations(): void {
    for (const sim of this.simRemoteSims.values()) {
      sim.unsub();
    }
    this.simRemoteSims.clear();
    this.simActiveEvents.clear();
    this.completedAudits.clear();
    this.snapshots.clear();
    this.unifiedInitialized = false;
    this.unifiedSimTick = 0;
    this.unifiedCheckpoints.length = 0;
    this.unifiedEventLog.length = 0;
    this.unifiedPendingFutureEvents.length = 0;
    this.unifiedRemoteStrokeIds.clear();
    this.unifiedActiveEvents.clear();
    this.unifiedRemoteTracks.clear();
    this.turnPlaybackShooterId = null;
    this.turnPlaybackStrokeId = null;
    this.turnPlaybackEvent = null;
    this.turnPlaybackSimSec = 0;
    this.turnPlaybackSavedLocalInPlay = null;
    this.turnPlaybackBallIds.clear();
    this.turnPlaybackRemoteIds.length = 0;
    this.localShotStrokeId = '';
    this.localShotOtherIds.length = 0;
    this.clockMode = 'live';
  }

  resetAll(): void {
    this.clearSimulations();
    this.consumedStrokeIds.clear();
  }
}
