import type { GameRoundMode, Vec3Tuple } from '../core/types.ts';
import {
  computeReplayShooterPose,
  type RecordedShot,
  type ReplayShooterPose,
} from '../game/replay.ts';
import { BALL_RADIUS } from '../physics/constants.ts';
import {
  createDefaultPutterState,
  resolvePutterImpact,
  type PutterHeadState,
  type StrikeableBall,
} from '../physics/putter-impact.ts';
import type { BotPlayerSpec, BotSkillTier } from './bot-roster.ts';
import { AI_MAX_CLUB_SPEED, AI_MIN_CLUB_SPEED } from './simulator.ts';
import type { AiShotSpec } from './types.ts';

export type BotPacingPhase =
  | 'idle'
  | 'surveying'
  | 'awaiting_plan'
  | 'lining_up'
  | 'swinging'
  | 'rolling'
  | 'post_shot_pause'
  | 'finished';

export interface BotLiveBallInfo {
  position: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  strokeCount: number;
  ridingOwnerId: string | null;
  hitStrokeCap?: boolean;
}

export interface BotShotPlanRequest {
  botId: string;
  skill: BotSkillTier;
  position: Vec3Tuple;
  ridingOwnerId: string | null;
  obstacleTimeSec: number;
  strokeIndex: number;
  seed: number;
  planRequestId: number;
}

export interface BotStrikeCommand {
  botId: string;
  shot: AiShotSpec;
  ballPos: Vec3Tuple;
  velocity: Vec3Tuple;
  impactSpeed: number;
  sweetSpot: number;
  strokeCount: number;
  obstacleTimeSec: number;
}

export interface BotResetCommand {
  botId: string;
  targetPos: Vec3Tuple;
  strokeCount: number;
  obstacleTimeSec: number;
}

export interface BotStepContext {
  dt: number;
  nowMs: number;
  mode: GameRoundMode;
  ballCollisions: boolean;
  holeIndex: number;
  holeReady: boolean;
  hasMovingObstacles: boolean;
  obstaclePeriodSec: number;
  liveObstacleSec: number;
  activeTurnClientId: string | null;
  anyBallMovingInTurnBased: boolean;
  /** True when another player/bot just teed off (< 1.6 s) or is addressing the tee. */
  teeBusyByOther: boolean;
  teePosition: Vec3Tuple;
  getBallInfo: (botId: string) => BotLiveBallInfo | null;
  onRequestPlan: (req: BotShotPlanRequest) => void;
  onStrike: (cmd: BotStrikeCommand) => void;
  /** Optional handler invoked when a bot with no viable forward plan resets (+1 stroke) to its prior putting position. */
  onReset?: (cmd: BotResetCommand) => void;
}

interface BotRuntimeState {
  spec: BotPlayerSpec;
  phase: BotPacingPhase;
  timerSec: number;
  swingTimeSec: number; // negative before strike (-0.7..0), positive follow-through (0..1.05)
  plannedShot: AiShotSpec | null;
  pendingResetTarget: Vec3Tuple | null;
  priorSafePositions: Vec3Tuple[];
  shotOrigin: Vec3Tuple;
  plannedOrigin: Vec3Tuple;
  plannedRidingOwnerId: string | null;
  planRequestId: number;
  planWaitSec: number;
  strokeCounter: number;
  waitingObstacleAlign: boolean;
}

const SWING_LEAD_SEC = 0.7; // Address (-0.7) -> backswing (-0.68..-0.2) -> downswing (-0.2..0)
const FOLLOW_THROUGH_SEC = 1.05;
const BOT_BALL_DISTURB_DRIFT_M = 0.03;
const MIN_LINEUP_AFTER_THINK_SEC = 0.35;

function isBallDisturbedFromPlan(
  st: BotRuntimeState,
  info: BotLiveBallInfo
): boolean {
  if (!info.atRest || info.sunk || info.hitStrokeCap) return true;
  if (st.plannedRidingOwnerId !== info.ridingOwnerId) return true;
  if (!info.ridingOwnerId) {
    const dx = info.position[0] - st.plannedOrigin[0];
    const dy = info.position[1] - st.plannedOrigin[1];
    const dz = info.position[2] - st.plannedOrigin[2];
    if (dx * dx + dy * dy + dz * dz > BOT_BALL_DISTURB_DRIFT_M * BOT_BALL_DISTURB_DRIFT_M) {
      return true;
    }
  }
  return false;
}

function deterministicHash01(seed: number): number {
  let x = (seed ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

/**
 * Computes exact physical ball launch velocity from an `AiShotSpec` using
 * PuttPutt's unified `resolvePutterImpact` model (zero arcade shortcuts!).
 */
export function computeUnifiedBotStrikeVelocity(
  ballPos: Vec3Tuple,
  shot: AiShotSpec,
  putterScratch: PutterHeadState,
  ballScratch: StrikeableBall
): { velocity: Vec3Tuple; impactSpeed: number; sweetSpot: number } {
  const speed = Math.max(
    AI_MIN_CLUB_SPEED,
    Math.min(AI_MAX_CLUB_SPEED, shot.clubSpeed)
  );
  const sinY = Math.sin(shot.aimYawRad);
  const cosY = Math.cos(shot.aimYawRad);
  const fwdX = -sinY;
  const fwdZ = -cosY;

  putterScratch.active = true;
  putterScratch.visible = true;
  putterScratch.faceNormal[0] = fwdX;
  putterScratch.faceNormal[1] = 0;
  putterScratch.faceNormal[2] = fwdZ;
  putterScratch.rightAxis[0] = cosY;
  putterScratch.rightAxis[1] = 0;
  putterScratch.rightAxis[2] = -sinY;
  putterScratch.upAxis[0] = 0;
  putterScratch.upAxis[1] = 1;
  putterScratch.upAxis[2] = 0;
  putterScratch.previousPosition[0] = ballPos[0] - fwdX * 0.03;
  putterScratch.previousPosition[1] = ballPos[1];
  putterScratch.previousPosition[2] = ballPos[2] - fwdZ * 0.03;
  putterScratch.position[0] = ballPos[0] + fwdX * 0.01;
  putterScratch.position[1] = ballPos[1];
  putterScratch.position[2] = ballPos[2] + fwdZ * 0.01;
  putterScratch.velocity[0] = fwdX * speed;
  putterScratch.velocity[1] = 0;
  putterScratch.velocity[2] = fwdZ * speed;

  ballScratch.position[0] = ballPos[0];
  ballScratch.position[1] = ballPos[1];
  ballScratch.position[2] = ballPos[2];
  ballScratch.velocity[0] = 0;
  ballScratch.velocity[1] = 0;
  ballScratch.velocity[2] = 0;
  ballScratch.atRest = true;
  ballScratch.sunk = false;
  ballScratch.strikeCooldown = 0;

  const res = resolvePutterImpact(putterScratch, ballScratch, false);
  if (res && res.struck) {
    return {
      velocity: [
        res.newBallVelocity[0],
        res.newBallVelocity[1],
        res.newBallVelocity[2],
      ],
      impactSpeed: res.impactSpeed,
      sweetSpot: res.sweetSpotFactor,
    };
  }
  // Safe fallback matching putter mass transfer if numerical edge ever occurs
  return {
    velocity: [fwdX * speed * 1.35, 0.03, fwdZ * speed * 1.35],
    impactSpeed: speed,
    sweetSpot: 1,
  };
}

/**
 * Headless, deterministic pacing & swing controller for live AI Bot players
 * across both Offline Solo rounds and Multiplayer (Host-driven) rooms.
 *
 * Gives bots realistic staggered opening delays in Simultaneous mode, polite
 * tee-yielding when Ball Collisions is on, brisk turns in Turn-Based mode,
 * obstacle-cycle timing, and natural pre-shot address/backswing/follow-through
 * avatar poses.
 */
export class BotMatchController {
  private readonly bots = new Map<string, BotRuntimeState>();
  private holeSessionTag = '';
  private rngSeq = 1;
  private lastBotTeeOffMs = -Infinity;

  private readonly putterScratch = createDefaultPutterState();
  private readonly ballScratch: StrikeableBall = {
    position: [0, 0, 0],
    velocity: [0, 0, 0],
    atRest: true,
    sunk: false,
    strikeCooldown: 0,
  };
  private readonly syntheticShotScratch: RecordedShot = {
    id: '__bot_shot__',
    holeIndex: 0,
    shooterClientId: '',
    hitTimeSec: 0,
    snapshotTimeSec: 0,
    preShotBalls: [],
    kind: 'putt',
    position: [0, 0, 0],
    velocity: [0, 0, -1],
    lastSafePosition: [0, 0, 0],
    impactSpeed: 1,
    sweetSpot: 1,
    strokeCount: 1,
  };

  private nextRand01(): number {
    this.rngSeq = (this.rngSeq + 1) | 0;
    return deterministicHash01(this.rngSeq * 2654435761);
  }

  private sampleDelay(
    skill: BotSkillTier,
    kind: 'opening' | 'lineup' | 'post_shot',
    mode: GameRoundMode,
    botIndex: number
  ): number {
    const r = this.nextRand01();
    if (mode === 'turn_based') {
      if (kind === 'opening') return 0.7 + r * 0.55;
      if (kind === 'lineup') {
        const base = skill === 'pro' ? 0.95 : skill === 'average' ? 1.2 : 1.45;
        return base + r * 0.65;
      }
      return 0.6 + r * 0.35;
    }

    // Simultaneous mode: stagger bots naturally so they never all fire on frame 1!
    if (kind === 'opening') {
      const skillBase =
        skill === 'pro' ? 1.6 : skill === 'average' ? 2.1 : 2.5;
      const stagger = botIndex * (0.95 + r * 0.65);
      return skillBase + stagger + r * 1.3;
    }
    if (kind === 'lineup') {
      const skillBase =
        skill === 'pro' ? 1.35 : skill === 'average' ? 1.85 : 2.35;
      return skillBase + r * 1.35;
    }
    return 1.0 + r * 0.85;
  }

  /**
   * Synchronizes the active bot roster (safe to call mid-match when bots are
   * added or removed, or whenever a new hole starts).
   */
  syncRoster(
    specs: readonly BotPlayerSpec[],
    holeSessionTag: string,
    mode: GameRoundMode,
    teePosition: Vec3Tuple
  ): void {
    const holeChanged = holeSessionTag !== this.holeSessionTag;
    this.holeSessionTag = holeSessionTag;
    if (holeChanged) {
      this.bots.clear();
      this.lastBotTeeOffMs = -Infinity;
    }

    const activeIds = new Set<string>();
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      activeIds.add(spec.id);
      const existing = this.bots.get(spec.id);
      if (existing) {
        existing.spec = spec;
      } else {
        const teeBallPos: Vec3Tuple = [
          teePosition[0],
          teePosition[1] + BALL_RADIUS + 0.001,
          teePosition[2],
        ];
        this.bots.set(spec.id, {
          spec,
          phase: 'surveying',
          timerSec: this.sampleDelay(spec.skill, 'opening', mode, i),
          swingTimeSec: -SWING_LEAD_SEC,
          plannedShot: null,
          pendingResetTarget: null,
          priorSafePositions: [[teeBallPos[0], teeBallPos[1], teeBallPos[2]]],
          shotOrigin: [teeBallPos[0], teeBallPos[1], teeBallPos[2]],
          plannedOrigin: [teeBallPos[0], teeBallPos[1], teeBallPos[2]],
          plannedRidingOwnerId: null,
          planRequestId: 0,
          planWaitSec: 0,
          strokeCounter: 0,
          waitingObstacleAlign: false,
        });
      }
    }

    for (const id of Array.from(this.bots.keys())) {
      if (!activeIds.has(id)) {
        this.bots.delete(id);
      }
    }
  }

  clear(): void {
    this.bots.clear();
    this.holeSessionTag = '';
    this.lastBotTeeOffMs = -Infinity;
  }

  getBotPhase(botId: string): BotPacingPhase {
    return this.bots.get(botId)?.phase ?? 'idle';
  }

  /**
   * Supplies the worker-computed shot back to a bot awaiting its plan.
   */
  receiveShotPlan(
    botId: string,
    shot: AiShotSpec,
    mode: GameRoundMode,
    planRequestId?: number
  ): void {
    const st = this.bots.get(botId);
    if (!st || st.phase !== 'awaiting_plan') return;
    if (planRequestId !== undefined && planRequestId !== st.planRequestId) {
      return;
    }
    st.plannedShot = shot;
    st.pendingResetTarget = null;
    if (shot.recommendReset) {
      // Pop prior putting positions until we find one meaningfully different
      // from the bot's current trapped lie (usually a cached route point or tee).
      while (st.priorSafePositions.length > 0) {
        const candidate = st.priorSafePositions.pop()!;
        const dist = Math.hypot(
          candidate[0] - st.plannedOrigin[0],
          candidate[1] - st.plannedOrigin[1],
          candidate[2] - st.plannedOrigin[2]
        );
        if (dist > 0.15) {
          st.pendingResetTarget = candidate;
          break;
        }
      }
    }
    st.phase = 'lining_up';
    // Credit time already spent thinking in `awaiting_plan` against the lineup
    // delay so slow worker computations don't stack on top of a full lineup pause.
    const rawLineupSec = st.pendingResetTarget
      ? MIN_LINEUP_AFTER_THINK_SEC
      : this.sampleDelay(st.spec.skill, 'lineup', mode, 0);
    st.timerSec = Math.max(
      MIN_LINEUP_AFTER_THINK_SEC,
      rawLineupSec - st.planWaitSec
    );
    st.planWaitSec = 0;
    st.swingTimeSec = -SWING_LEAD_SEC;
    st.waitingObstacleAlign = false;
  }

  /**
   * Notifies the controller that a bot's ball has finished rolling (settled,
   * sunk, or OOB-reset).
   */
  notifyShotSettled(
    botId: string,
    finished: boolean,
    mode: GameRoundMode
  ): void {
    const st = this.bots.get(botId);
    if (!st) return;
    if (finished) {
      const wasRolling = st.phase === 'rolling';
      st.phase = 'finished';
      if (!wasRolling) {
        st.plannedShot = null;
      }
      return;
    }
    if (st.phase === 'rolling') {
      st.phase = 'post_shot_pause';
      st.timerSec = this.sampleDelay(st.spec.skill, 'post_shot', mode, 0);
      st.plannedShot = null;
    }
  }

  /** True if any bot recently teed off (used to stagger tee-offs with Ball Collisions on). */
  isAnyBotRecentlyOnTee(nowMs: number): boolean {
    if (nowMs - this.lastBotTeeOffMs < 1500) return true;
    for (const st of this.bots.values()) {
      if (
        st.strokeCounter === 0 &&
        (st.phase === 'lining_up' || st.phase === 'swinging')
      ) {
        return true;
      }
    }
    return false;
  }

  step(ctx: BotStepContext): void {
    const safeDt = Math.max(0, Math.min(0.05, ctx.dt));
    let idx = 0;

    for (const st of this.bots.values()) {
      const botId = st.spec.id;
      const info = ctx.getBallInfo(botId);
      if (!info || info.sunk || info.hitStrokeCap) {
        st.phase = 'finished';
        st.swingTimeSec += safeDt;
        if (st.swingTimeSec > FOLLOW_THROUGH_SEC) {
          st.plannedShot = null;
        }
        idx++;
        continue;
      }

      st.strokeCounter = info.strokeCount;

      const isMyTurn =
        ctx.mode === 'simultaneous' || ctx.activeTurnClientId === botId;

      if (ctx.mode === 'turn_based' && !isMyTurn) {
        // Wait quietly while other players/bots putt
        if (st.phase === 'rolling' && info.atRest) {
          st.phase = 'idle';
          st.plannedShot = null;
        } else if (
          st.phase !== 'idle' &&
          st.phase !== 'rolling' &&
          st.phase !== 'finished'
        ) {
          st.phase = 'idle';
          st.plannedShot = null;
        }
        idx++;
        continue;
      }

      if (ctx.mode === 'turn_based' && ctx.anyBallMovingInTurnBased) {
        if (st.phase === 'rolling') {
          st.swingTimeSec += safeDt;
        }
        idx++;
        continue;
      }

      if (st.phase === 'idle') {
        st.phase = 'surveying';
        st.timerSec = this.sampleDelay(st.spec.skill, 'opening', ctx.mode, idx);
        idx++;
        continue;
      }

      if (st.phase === 'rolling') {
        st.swingTimeSec += safeDt;
        if (info.atRest) {
          st.phase = 'post_shot_pause';
          st.timerSec = this.sampleDelay(
            st.spec.skill,
            'post_shot',
            ctx.mode,
            idx
          );
          st.plannedShot = null;
        }
        idx++;
        continue;
      }

      if (st.phase === 'post_shot_pause') {
        st.swingTimeSec += safeDt;
        st.timerSec -= safeDt;
        if (st.timerSec <= 0) {
          st.phase = 'surveying';
          st.timerSec = 0.05;
        }
        idx++;
        continue;
      }

      if (st.phase === 'surveying') {
        if (!info.atRest) {
          idx++;
          continue;
        }
        st.timerSec -= safeDt;
        if (st.timerSec <= 0 && ctx.holeReady) {
          // In Simultaneous + Ball Collisions, politely yield if someone else is on the tee
          const onTee = info.strokeCount === 0;
          if (
            onTee &&
            ctx.mode === 'simultaneous' &&
            ctx.ballCollisions &&
            (ctx.teeBusyByOther || ctx.nowMs - this.lastBotTeeOffMs < 1600)
          ) {
            st.timerSec = 0.75 + this.nextRand01() * 0.65;
            idx++;
            continue;
          }

          st.phase = 'awaiting_plan';
          st.planRequestId++;
          st.planWaitSec = 0;
          st.shotOrigin[0] = info.position[0];
          st.shotOrigin[1] = info.position[1];
          st.shotOrigin[2] = info.position[2];
          st.plannedOrigin[0] = info.position[0];
          st.plannedOrigin[1] = info.position[1];
          st.plannedOrigin[2] = info.position[2];
          st.plannedRidingOwnerId = info.ridingOwnerId;
          const impactLeadSec = ctx.mode === 'turn_based' ? 1.6 : 2.2;
          ctx.onRequestPlan({
            botId,
            skill: st.spec.skill,
            position: [info.position[0], info.position[1], info.position[2]],
            ridingOwnerId: info.ridingOwnerId,
            obstacleTimeSec: ctx.liveObstacleSec + impactLeadSec,
            strokeIndex: info.strokeCount,
            seed:
              Math.floor(ctx.nowMs) ^
              (st.planRequestId * 7919) ^
              (idx * 104729),
            planRequestId: st.planRequestId,
          });
        }
        idx++;
        continue;
      }

      if (st.phase === 'awaiting_plan') {
        st.planWaitSec += safeDt;
        if (isBallDisturbedFromPlan(st, info)) {
          // Ball was knocked/moved while worker was computing a shot: discard stale plan and re-survey!
          st.planRequestId++;
          st.planWaitSec = 0;
          st.plannedShot = null;
          st.phase = 'surveying';
          st.timerSec = 0.4;
        }
        idx++;
        continue;
      }

      if (st.phase === 'lining_up') {
        if (!st.plannedShot || isBallDisturbedFromPlan(st, info)) {
          st.plannedShot = null;
          st.pendingResetTarget = null;
          st.waitingObstacleAlign = false;
          st.phase = 'surveying';
          st.timerSec = 0.4;
          idx++;
          continue;
        }
        // Keep shotOrigin synced while riding a moving platform (stationary lies already verified <= 3 cm).
        st.shotOrigin[0] = info.position[0];
        st.shotOrigin[1] = info.position[1];
        st.shotOrigin[2] = info.position[2];

        st.timerSec -= safeDt;
        if (st.timerSec <= 0) {
          // If the planner found no viable forward plan and we have a prior
          // safe putting position + reset handler, reset (+1 stroke) back to it!
          if (st.pendingResetTarget && ctx.onReset) {
            const target: Vec3Tuple = [
              st.pendingResetTarget[0],
              st.pendingResetTarget[1],
              st.pendingResetTarget[2],
            ];
            st.pendingResetTarget = null;
            st.plannedShot = null;
            st.waitingObstacleAlign = false;
            st.phase = 'post_shot_pause';
            st.timerSec = this.sampleDelay(
              st.spec.skill,
              'post_shot',
              ctx.mode,
              idx
            );
            ctx.onReset({
              botId,
              targetPos: target,
              strokeCount: info.strokeCount + 1,
              obstacleTimeSec: ctx.liveObstacleSec,
            });
            idx++;
            continue;
          }
          st.pendingResetTarget = null;
          // Only wait for moving-obstacle phase alignment when this specific shot
          // genuinely depends on a moving obstacle along its path (`needsTiming`),
          // using that specific obstacle's cycle period (never an unrelated slow
          // animation elsewhere on the hole!).
          if (ctx.hasMovingObstacles && st.plannedShot.needsTiming) {
            const period =
              st.plannedShot.timingPeriodSec &&
              st.plannedShot.timingPeriodSec > 0.25
                ? st.plannedShot.timingPeriodSec
                : ctx.obstaclePeriodSec;
            if (period > 0.25) {
              const targetPhase =
                ((st.plannedShot.releaseTimeSec % period) + period) % period;
              const impactPhase =
                (((ctx.liveObstacleSec + SWING_LEAD_SEC) % period) + period) %
                period;
              let diff = Math.abs(targetPhase - impactPhase);
              if (diff > period * 0.5) diff = period - diff;
              const maxWaitSec = Math.min(period, 15.0);
              if (diff > 0.16 && st.timerSec > -maxWaitSec) {
                st.waitingObstacleAlign = true;
                idx++;
                continue;
              }
            }
          }

          st.phase = 'swinging';
          st.swingTimeSec = -SWING_LEAD_SEC;
          st.waitingObstacleAlign = false;
        }
        idx++;
        continue;
      }

      if (st.phase === 'swinging') {
        if (!st.plannedShot || isBallDisturbedFromPlan(st, info)) {
          // Abort the swing immediately if another player bumped/moved/sunk the bot's ball!
          st.plannedShot = null;
          st.waitingObstacleAlign = false;
          st.swingTimeSec = -SWING_LEAD_SEC;
          st.phase = 'surveying';
          st.timerSec = 0.45;
          idx++;
          continue;
        }
        st.shotOrigin[0] = info.position[0];
        st.shotOrigin[1] = info.position[1];
        st.shotOrigin[2] = info.position[2];
        st.swingTimeSec += safeDt;

        if (st.swingTimeSec >= 0) {
          const strike = computeUnifiedBotStrikeVelocity(
            st.shotOrigin,
            st.plannedShot,
            this.putterScratch,
            this.ballScratch
          );
          if (info.strokeCount === 0) {
            this.lastBotTeeOffMs = ctx.nowMs;
          }
          // Record this putting spot on the prior-safe stack (skipping moving
          // platform coordinates) so if the shot ends up trapped, the bot can
          // reset back here where we likely have a cached route!
          if (!info.ridingOwnerId) {
            const top =
              st.priorSafePositions[st.priorSafePositions.length - 1];
            const distFromTop = top
              ? Math.hypot(
                  st.shotOrigin[0] - top[0],
                  st.shotOrigin[1] - top[1],
                  st.shotOrigin[2] - top[2]
                )
              : Number.POSITIVE_INFINITY;
            if (distFromTop > 0.12) {
              st.priorSafePositions.push([
                st.shotOrigin[0],
                st.shotOrigin[1],
                st.shotOrigin[2],
              ]);
              if (st.priorSafePositions.length > 16) {
                st.priorSafePositions.shift();
              }
            }
          }
          const nextStroke = info.strokeCount + 1;
          st.phase = 'rolling';
          st.swingTimeSec = 0;
          ctx.onStrike({
            botId,
            shot: st.plannedShot,
            ballPos: [st.shotOrigin[0], st.shotOrigin[1], st.shotOrigin[2]],
            velocity: strike.velocity,
            impactSpeed: strike.impactSpeed,
            sweetSpot: strike.sweetSpot,
            strokeCount: nextStroke,
            obstacleTimeSec: ctx.liveObstacleSec,
          });
        }
        idx++;
      }
    }
  }

  /**
   * Computes a live 3D head + putter pose for a bot while it is addressing,
   * lining up, swinging, or following through beside its ball.
   */
  computeBotPose(
    botId: string,
    liveBallPos: Vec3Tuple,
    cupPosition: Vec3Tuple
  ): { pose: ReplayShooterPose; puttingActive: boolean } | null {
    const st = this.bots.get(botId);
    if (!st) return null;

    let aimYawRad: number;
    let clubSpeed: number;
    let tRelSec: number;
    let origin: Vec3Tuple;
    let puttingActive = false;

    if (st.phase === 'lining_up' && st.plannedShot) {
      aimYawRad = st.plannedShot.aimYawRad;
      clubSpeed = st.plannedShot.clubSpeed;
      tRelSec = -0.95; // Standing cleanly at address, looking down at the ball
      origin = liveBallPos;
      puttingActive = true;
    } else if (st.phase === 'swinging' && st.plannedShot) {
      aimYawRad = st.plannedShot.aimYawRad;
      clubSpeed = st.plannedShot.clubSpeed;
      tRelSec = Math.max(-SWING_LEAD_SEC, Math.min(0, st.swingTimeSec));
      origin = liveBallPos;
      puttingActive = true;
    } else if (
      (st.phase === 'rolling' ||
        st.phase === 'post_shot_pause' ||
        st.phase === 'finished') &&
      st.plannedShot &&
      st.swingTimeSec <= FOLLOW_THROUGH_SEC
    ) {
      aimYawRad = st.plannedShot.aimYawRad;
      clubSpeed = st.plannedShot.clubSpeed;
      tRelSec = Math.max(0, st.swingTimeSec);
      origin = st.shotOrigin;
      puttingActive = false;
    } else if (st.phase === 'surveying' || st.phase === 'awaiting_plan') {
      // Standing beside ball looking roughly toward cup while surveying
      const dx = cupPosition[0] - liveBallPos[0];
      const dz = cupPosition[2] - liveBallPos[2];
      aimYawRad = Math.atan2(-dx, -dz);
      clubSpeed = 1.2;
      tRelSec = -1.15;
      origin = liveBallPos;
      puttingActive = false;
    } else {
      return null;
    }

    const fwdX = -Math.sin(aimYawRad);
    const fwdZ = -Math.cos(aimYawRad);
    const s = this.syntheticShotScratch;
    s.position[0] = origin[0];
    s.position[1] = origin[1];
    s.position[2] = origin[2];
    s.velocity[0] = fwdX * clubSpeed;
    s.velocity[1] = 0;
    s.velocity[2] = fwdZ * clubSpeed;
    s.impactSpeed = clubSpeed;

    const pose = computeReplayShooterPose(s, tRelSec);
    if (!pose) return null;
    return { pose, puttingActive };
  }
}
