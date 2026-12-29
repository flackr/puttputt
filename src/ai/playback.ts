import type { Vec3Tuple } from '../core/types.ts';
import { FIXED_PHYSICS_DT } from '../physics/constants.ts';
import type { MovingObstacleController } from '../physics/moving-obstacles.ts';
import {
  createDefaultPutterState,
  type PutterHeadState,
} from '../physics/putter-impact.ts';
import type { PhysicsWorld } from '../physics/world.ts';
import { AI_MAX_CLUB_SPEED, AI_MIN_CLUB_SPEED } from './simulator.ts';
import type { AiPathRoute, AiShotSpec } from './types.ts';

export interface AiRoutePlaybackStatus {
  active: boolean;
  routeId: string | null;
  strokeIndex: number;
  totalStrokes: number;
  finished: boolean;
  obstacleTimeSec: number;
}

export interface AiPlaybackShooterFrame {
  shotOrigin: Vec3Tuple;
  aimYawRad: number;
  clubSpeed: number;
  strokeIndex: number;
  /** Time relative to impact (negative = backswing/downswing, 0 = contact, positive = follow-through). */
  tRelSec: number;
}

const PRE_FIRST_SHOT_PAUSE_SEC = 0.85;
const BETWEEN_SHOTS_PAUSE_SEC = 0.85;
const POST_FINISH_HOLD_SEC = 1.6;
const MAX_SHOT_DURATION_SEC = 16.0;

/**
 * Deterministic 240 Hz live playback controller for watching any AI-discovered
 * route play out directly on the Designer's live `PhysicsWorld` and 3D ball.
 * Headless-testable in Node/Jest with zero DOM/WebGL dependencies.
 */
export class AiRoutePlaybackController {
  private route: AiPathRoute | null = null;
  private teePosition: Vec3Tuple = [0, 0, 0];
  private phase: 'idle' | 'pre_shot' | 'rolling' | 'finished_hold' = 'idle';
  private strokeIndex = 0;
  private phaseTimerSec = 0;
  private obstacleTimeSec = 0;
  private accumulatorSec = 0;
  private postStrikeElapsedSec = 0;
  private activeShot: AiShotSpec | null = null;
  private activeShotStrokeIdx = 0;
  private readonly activeShotOrigin: Vec3Tuple = [0, 0, 0];
  private readonly shooterFrameScratch: AiPlaybackShooterFrame = {
    shotOrigin: [0, 0, 0],
    aimYawRad: 0,
    clubSpeed: 0,
    strokeIndex: 0,
    tRelSec: 0,
  };
  private readonly virtualPutter: PutterHeadState = createDefaultPutterState();

  isActive(): boolean {
    return this.phase !== 'idle';
  }

  getStatus(): AiRoutePlaybackStatus {
    return {
      active: this.phase !== 'idle',
      routeId: this.route?.id ?? null,
      strokeIndex: this.strokeIndex,
      totalStrokes: this.route?.shots.length ?? 0,
      finished: this.phase === 'finished_hold',
      obstacleTimeSec: this.obstacleTimeSec,
    };
  }

  getObstacleTimeSec(): number {
    return this.obstacleTimeSec;
  }

  /**
   * Returns current swinging AI golfer frame (`tRelSec` in `[-1.35, +1.05]`)
   * so the Designer viewport can render a player character addressing, swinging,
   * and following through on every replayed stroke (zero per-frame allocations).
   */
  getShooterVisualState(): AiPlaybackShooterFrame | null {
    if (this.phase === 'idle' || !this.activeShot) return null;
    const tRel =
      this.phase === 'pre_shot'
        ? -this.phaseTimerSec
        : this.postStrikeElapsedSec;
    if (tRel < -1.35 || tRel > 1.05) return null;
    const f = this.shooterFrameScratch;
    f.shotOrigin[0] = this.activeShotOrigin[0];
    f.shotOrigin[1] = this.activeShotOrigin[1];
    f.shotOrigin[2] = this.activeShotOrigin[2];
    f.aimYawRad = this.activeShot.aimYawRad;
    f.clubSpeed = this.activeShot.clubSpeed;
    f.strokeIndex = this.activeShotStrokeIdx;
    f.tRelSec = tRel;
    return f;
  }

  private primeUpcomingShot(world: PhysicsWorld, ballId: string): void {
    const shot = this.route?.shots[this.strokeIndex] ?? null;
    this.activeShot = shot;
    this.activeShotStrokeIdx = this.strokeIndex;
    this.postStrikeElapsedSec = 0;
    const ball = world.getBall(ballId);
    if (ball) {
      this.activeShotOrigin[0] = ball.position[0];
      this.activeShotOrigin[1] = ball.position[1];
      this.activeShotOrigin[2] = ball.position[2];
    }
  }

  /**
   * Starts playing `route` from `teePosition` on `world` + `movingObstacles`.
   * Resets the ball cleanly to the tee and aligns the obstacle clock to shot 0.
   */
  start(
    route: AiPathRoute,
    teePosition: Vec3Tuple,
    world: PhysicsWorld,
    ballId: string,
    movingObstacles?: MovingObstacleController | null
  ): void {
    if (!route.shots.length) return;
    this.route = route;
    this.teePosition = [teePosition[0], teePosition[1], teePosition[2]];
    this.strokeIndex = 0;
    this.phase = 'pre_shot';
    this.phaseTimerSec = PRE_FIRST_SHOT_PAUSE_SEC;
    this.accumulatorSec = 0;
    this.obstacleTimeSec = Math.max(0, route.shots[0].releaseTimeSec);

    if (movingObstacles?.hasObstacles()) {
      movingObstacles.update(this.obstacleTimeSec);
      world.setDynamicTriangles(movingObstacles.dynamicTriangles);
    }
    world.resetBall(ballId, this.teePosition);
    this.primeUpcomingShot(world, ballId);
  }

  stop(): void {
    this.route = null;
    this.phase = 'idle';
    this.strokeIndex = 0;
    this.phaseTimerSec = 0;
    this.accumulatorSec = 0;
    this.postStrikeElapsedSec = 0;
    this.activeShot = null;
  }

  private strikeShot(
    shot: AiShotSpec,
    world: PhysicsWorld,
    ballId: string,
    movingObstacles?: MovingObstacleController | null
  ): boolean {
    const ball = world.getBall(ballId);
    if (!ball) return false;
    ball.strikeCooldown = 0;

    const targetTime = Math.max(this.obstacleTimeSec, shot.releaseTimeSec);
    this.obstacleTimeSec = targetTime;
    if (movingObstacles?.hasObstacles()) {
      movingObstacles.update(this.obstacleTimeSec);
      world.setDynamicTriangles(movingObstacles.dynamicTriangles);
    }

    const speed = Math.max(
      AI_MIN_CLUB_SPEED,
      Math.min(AI_MAX_CLUB_SPEED, shot.clubSpeed)
    );
    const sinY = Math.sin(shot.aimYawRad);
    const cosY = Math.cos(shot.aimYawRad);
    const fwdX = -sinY;
    const fwdZ = -cosY;

    const p = this.virtualPutter;
    p.active = true;
    p.visible = true;
    p.faceNormal[0] = fwdX;
    p.faceNormal[1] = 0;
    p.faceNormal[2] = fwdZ;
    p.rightAxis[0] = cosY;
    p.rightAxis[1] = 0;
    p.rightAxis[2] = -sinY;
    p.upAxis[0] = 0;
    p.upAxis[1] = 1;
    p.upAxis[2] = 0;
    p.previousPosition[0] = ball.position[0] - fwdX * 0.03;
    p.previousPosition[1] = ball.position[1];
    p.previousPosition[2] = ball.position[2] - fwdZ * 0.03;
    p.position[0] = ball.position[0] + fwdX * 0.01;
    p.position[1] = ball.position[1];
    p.position[2] = ball.position[2] + fwdZ * 0.01;
    p.velocity[0] = fwdX * speed;
    p.velocity[1] = 0;
    p.velocity[2] = fwdZ * speed;

    return world.applyPutterStrike(ballId, p, false);
  }

  /**
   * Advances live route playback by frame delta `dt` (seconds), stepping the
   * physics world at exact `FIXED_PHYSICS_DT` (240 Hz). Returns `true` while
   * playback remains active, or `false` once playback has finished/stopped.
   */
  step(
    dt: number,
    world: PhysicsWorld,
    ballId: string,
    movingObstacles?: MovingObstacleController | null
  ): boolean {
    if (this.phase === 'idle' || !this.route) return false;
    const safeDt = Math.max(0, Math.min(0.05, dt));

    if (this.phase === 'pre_shot') {
      this.phaseTimerSec -= safeDt;
      if (movingObstacles?.hasObstacles()) {
        movingObstacles.update(this.obstacleTimeSec);
      }
      if (this.phaseTimerSec <= 0) {
        const shot = this.route.shots[this.strokeIndex];
        if (!shot) {
          this.phase = 'finished_hold';
          this.phaseTimerSec = POST_FINISH_HOLD_SEC;
          return true;
        }
        this.strikeShot(shot, world, ballId, movingObstacles);
        this.activeShot = shot;
        this.activeShotStrokeIdx = this.strokeIndex;
        this.postStrikeElapsedSec = 0;
        this.phase = 'rolling';
        this.phaseTimerSec = 0;
        this.accumulatorSec = 0;
      }
      return true;
    }

    if (this.phase === 'rolling') {
      this.accumulatorSec += safeDt;
      this.phaseTimerSec += safeDt;
      this.postStrikeElapsedSec += safeDt;
      let steps = 0;
      const maxSubsteps = 16;

      while (
        this.accumulatorSec >= FIXED_PHYSICS_DT &&
        steps < maxSubsteps
      ) {
        this.accumulatorSec -= FIXED_PHYSICS_DT;
        this.obstacleTimeSec += FIXED_PHYSICS_DT;
        if (movingObstacles?.hasObstacles()) {
          movingObstacles.update(this.obstacleTimeSec);
        }
        world.step(FIXED_PHYSICS_DT);
        steps++;

        const ball = world.getBall(ballId);
        if (!ball || ball.sunk) {
          this.phase = 'finished_hold';
          this.phaseTimerSec = POST_FINISH_HOLD_SEC;
          return true;
        }
        if (ball.atRest || this.phaseTimerSec >= MAX_SHOT_DURATION_SEC) {
          this.strokeIndex++;
          if (this.strokeIndex >= this.route.shots.length) {
            this.phase = 'finished_hold';
            this.phaseTimerSec = POST_FINISH_HOLD_SEC;
          } else {
            this.phase = 'pre_shot';
            this.phaseTimerSec = BETWEEN_SHOTS_PAUSE_SEC;
            this.primeUpcomingShot(world, ballId);
          }
          return true;
        }
      }
      return true;
    }

    if (this.phase === 'finished_hold') {
      this.postStrikeElapsedSec += safeDt;
      this.phaseTimerSec -= safeDt;
      if (this.phaseTimerSec <= 0) {
        this.stop();
        return false;
      }
      return true;
    }

    return false;
  }
}
