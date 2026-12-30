import type { Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import { analyzeHole } from './analyzer.ts';
import {
  BotHolePlanner,
  type BotPlanShotParams,
  type BotPreparedHoleInfo,
} from './bot-planner.ts';
import type { BotSkillTier } from './bot-roster.ts';
import type { AiHoleAnalysis, AiShotSpec } from './types.ts';

export interface AiWorkerAnalyzeRequest {
  type: 'analyze_hole';
  jobId: number;
  course: CourseDefinition;
  holeIndex: number;
  preset: 'fast' | 'standard' | 'deep';
  seed?: number;
}

export interface AiWorkerPrepareBotHoleRequest {
  type: 'prepare_bot_hole';
  jobId: number;
  holeKey: string;
  course: CourseDefinition;
  holeIndex: number;
}

export interface AiWorkerPrewarmBotHoleRequest {
  type: 'prewarm_bot_hole';
  holeKey: string;
  course: CourseDefinition;
  holeIndex: number;
}

export interface AiWorkerPlanBotShotRequest {
  type: 'plan_bot_shot';
  jobId: number;
  holeKey: string;
  botId: string;
  skill: BotSkillTier;
  position: Vec3Tuple;
  ridingOwnerId: string | null;
  obstacleTimeSec: number;
  strokeIndex: number;
  seed: number;
}

export interface AiWorkerDisposeBotHoleRequest {
  type: 'dispose_bot_hole';
}

export type AiWorkerRequest =
  | AiWorkerAnalyzeRequest
  | AiWorkerPrepareBotHoleRequest
  | AiWorkerPrewarmBotHoleRequest
  | AiWorkerPlanBotShotRequest
  | AiWorkerDisposeBotHoleRequest;

export type AiWorkerResponse =
  | {
      type: 'progress';
      jobId: number;
      fraction: number;
      stage: string;
    }
  | {
      type: 'result';
      jobId: number;
      analysis: AiHoleAnalysis;
    }
  | {
      type: 'bot_hole_ready';
      jobId: number;
      info: BotPreparedHoleInfo;
    }
  | {
      type: 'bot_shot_plan';
      jobId: number;
      botId: string;
      holeKey: string;
      shot: AiShotSpec;
    }
  | {
      type: 'error';
      jobId: number;
      error: string;
    };

interface DedicatedWorkerScopeLike {
  onmessage: ((ev: MessageEvent<AiWorkerRequest>) => void) | null;
  postMessage(msg: AiWorkerResponse): void;
}

const workerScope = globalThis as unknown as DedicatedWorkerScopeLike;
const botPlanner = new BotHolePlanner();

const BOT_HOLE_SOLVE_MAX_COMPUTE_MS = 6000;
const BOT_LOCAL_DISCOVERY_MAX_WALL_MS = 750;
const BOT_LOCAL_DISCOVERY_WAIT_DEADLINE_MS = 1100;

interface PendingLocalDiscoveryJob {
  holeKey: string;
  bucketKey: string;
  waiters: Array<{
    jobId: number;
    botId: string;
    params: BotPlanShotParams;
    fallbackShot: AiShotSpec;
    hasViableFallback: boolean;
    rejoinedRoute: boolean;
    rejoinEstimatedStrokes?: number;
    deadlineMs: number;
  }>;
}

function buildFallbackOrResetShot(
  fallbackShot: AiShotSpec,
  hasViableFallback: boolean,
  strokeIndex: number
): AiShotSpec {
  if (!hasViableFallback && strokeIndex > 0) {
    return { ...fallbackShot, recommendReset: true };
  }
  return fallbackShot;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

let activeSolveKey: string | null = null;
let prewarmPending: {
  holeKey: string;
  course: CourseDefinition;
  holeIndex: number;
} | null = null;
const pendingLocalDiscoveries = new Map<string, PendingLocalDiscoveryJob>();
let solveTimer: ReturnType<typeof setTimeout> | null = null;

function flushLocalDiscoveriesWithFallback(): void {
  for (const job of pendingLocalDiscoveries.values()) {
    for (const w of job.waiters) {
      workerScope.postMessage({
        type: 'bot_shot_plan',
        jobId: w.jobId,
        botId: w.botId,
        holeKey: job.holeKey,
        shot: w.fallbackShot,
      });
    }
  }
  pendingLocalDiscoveries.clear();
}

function stopBackgroundSolve(): void {
  if (solveTimer !== null) {
    clearTimeout(solveTimer);
    solveTimer = null;
  }
  flushLocalDiscoveriesWithFallback();
  activeSolveKey = null;
  prewarmPending = null;
}

function flushExpiredLocalDiscoveryWaiters(): void {
  const now = nowMs();
  for (const [mapKey, job] of pendingLocalDiscoveries.entries()) {
    const remaining: typeof job.waiters = [];
    for (const w of job.waiters) {
      if (now >= w.deadlineMs) {
        workerScope.postMessage({
          type: 'bot_shot_plan',
          jobId: w.jobId,
          botId: w.botId,
          holeKey: job.holeKey,
          shot: buildFallbackOrResetShot(
            w.fallbackShot,
            w.hasViableFallback,
            w.params.strokeIndex
          ),
        });
      } else {
        remaining.push(w);
      }
    }
    job.waiters = remaining;
    if (job.waiters.length === 0) {
      pendingLocalDiscoveries.delete(mapKey);
    }
  }
}

function scheduleSolveTick(): void {
  if (solveTimer !== null) return;
  if (
    pendingLocalDiscoveries.size === 0 &&
    !activeSolveKey &&
    !prewarmPending
  ) {
    return;
  }
  solveTimer = setTimeout(() => {
    solveTimer = null;
    // Enforce per-request wall-clock deadlines so queued bots never stall
    // behind another bot's local search — they immediately use their best
    // route-rejoin or recovery shot instead!
    if (pendingLocalDiscoveries.size > 0) {
      flushExpiredLocalDiscoveryWaiters();
    }
    // Priority 1: Advance on-demand local route discovery for a bot stuck off-route!
    if (pendingLocalDiscoveries.size > 0) {
      const firstEntry = pendingLocalDiscoveries.entries().next().value as
        | [string, PendingLocalDiscoveryJob]
        | undefined;
      if (firstEntry) {
        const [mapKey, job] = firstEntry;
        try {
          const res = botPlanner.stepLocalDiscovery(
            job.holeKey,
            job.bucketKey
          );
          if (!res.done) {
            scheduleSolveTick();
            return;
          }
          pendingLocalDiscoveries.delete(mapKey);
          for (const w of job.waiters) {
            const useLocal =
              res.baseShot !== null &&
              botPlanner.shouldPreferLocalSolution(w, res.solution);
            const shot =
              useLocal && res.baseShot
                ? botPlanner.finalizeShotWithNoise(res.baseShot, w.params)
                : buildFallbackOrResetShot(
                    w.fallbackShot,
                    w.hasViableFallback,
                    w.params.strokeIndex
                  );
            workerScope.postMessage({
              type: 'bot_shot_plan',
              jobId: w.jobId,
              botId: w.botId,
              holeKey: job.holeKey,
              shot,
            });
          }
        } catch {
          pendingLocalDiscoveries.delete(mapKey);
          for (const w of job.waiters) {
            workerScope.postMessage({
              type: 'bot_shot_plan',
              jobId: w.jobId,
              botId: w.botId,
              holeKey: job.holeKey,
              shot: buildFallbackOrResetShot(
                w.fallbackShot,
                w.hasViableFallback,
                w.params.strokeIndex
              ),
            });
          }
        }
        scheduleSolveTick();
        return;
      }
    }
    if (activeSolveKey) {
      try {
        const done = botPlanner.stepPendingSolve(activeSolveKey);
        if (!done) {
          scheduleSolveTick();
          return;
        }
      } catch {
        // Ignore transient solver error and fall back to geodesic recovery shots
      }
      activeSolveKey = null;
    }
    if (prewarmPending) {
      const job = prewarmPending;
      if (!botPlanner.hasCachedHole(job.holeKey)) {
        try {
          botPlanner.initHoleFast(
            job.holeKey,
            job.course,
            job.holeIndex,
            true,
            BOT_HOLE_SOLVE_MAX_COMPUTE_MS
          );
        } catch {
          prewarmPending = null;
          return;
        }
        // Yield right after compiling so any live plan_bot_shot runs first!
        scheduleSolveTick();
        return;
      }
      try {
        const done = botPlanner.stepPendingSolve(job.holeKey);
        if (!done) {
          scheduleSolveTick();
          return;
        }
      } catch {
        // Ignore prewarm failure
      }
      prewarmPending = null;
    }
  }, 0);
}

workerScope.onmessage = (ev: MessageEvent<AiWorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'dispose_bot_hole') {
    stopBackgroundSolve();
    botPlanner.dispose();
    return;
  }

  if (msg.type === 'prepare_bot_hole') {
    try {
      stopBackgroundSolve();
      const info = botPlanner.initHoleFast(
        msg.holeKey,
        msg.course,
        msg.holeIndex,
        false,
        BOT_HOLE_SOLVE_MAX_COMPUTE_MS
      );
      workerScope.postMessage({
        type: 'bot_hole_ready',
        jobId: msg.jobId,
        info,
      });
      if (!botPlanner.isHoleSolved(msg.holeKey)) {
        activeSolveKey = msg.holeKey;
        scheduleSolveTick();
      }
    } catch (err) {
      workerScope.postMessage({
        type: 'error',
        jobId: msg.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === 'prewarm_bot_hole') {
    if (!botPlanner.isHoleSolved(msg.holeKey)) {
      prewarmPending = {
        holeKey: msg.holeKey,
        course: msg.course,
        holeIndex: msg.holeIndex,
      };
      scheduleSolveTick();
    }
    return;
  }

  if (msg.type === 'plan_bot_shot') {
    try {
      const params: BotPlanShotParams = {
        holeKey: msg.holeKey,
        skill: msg.skill,
        position: msg.position,
        ridingOwnerId: msg.ridingOwnerId,
        obstacleTimeSec: msg.obstacleTimeSec,
        strokeIndex: msg.strokeIndex,
        seed: msg.seed,
      };
      const fast = botPlanner.tryPlanShotFast(params);
      if (fast.needsLocalDiscovery) {
        const started = botPlanner.startLocalDiscovery(
          msg.holeKey,
          fast.bucketKey,
          msg.position,
          msg.ridingOwnerId,
          msg.obstacleTimeSec,
          25,
          BOT_LOCAL_DISCOVERY_MAX_WALL_MS
        );
        if (started) {
          const mapKey = `${msg.holeKey}|${fast.bucketKey}`;
          let job = pendingLocalDiscoveries.get(mapKey);
          if (!job) {
            job = {
              holeKey: msg.holeKey,
              bucketKey: fast.bucketKey,
              waiters: [],
            };
            pendingLocalDiscoveries.set(mapKey, job);
          }
          job.waiters.push({
            jobId: msg.jobId,
            botId: msg.botId,
            params,
            fallbackShot: fast.shot,
            hasViableFallback: fast.hasViableFallback,
            rejoinedRoute: fast.rejoinedRoute,
            ...(fast.rejoinEstimatedStrokes !== undefined
              ? { rejoinEstimatedStrokes: fast.rejoinEstimatedStrokes }
              : {}),
            deadlineMs: nowMs() + BOT_LOCAL_DISCOVERY_WAIT_DEADLINE_MS,
          });
          scheduleSolveTick();
          return;
        }
      }
      workerScope.postMessage({
        type: 'bot_shot_plan',
        jobId: msg.jobId,
        botId: msg.botId,
        holeKey: msg.holeKey,
        shot: fast.shot,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'error',
        jobId: msg.jobId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type !== 'analyze_hole') return;

  let lastProgressAt = 0;
  try {
    const analysis = analyzeHole(msg.course, msg.holeIndex, {
      preset: msg.preset,
      seed: msg.seed,
      onProgress: (fraction, stage) => {
        const now = performance.now();
        if (now - lastProgressAt >= 80 || fraction >= 0.99) {
          lastProgressAt = now;
          workerScope.postMessage({
            type: 'progress',
            jobId: msg.jobId,
            fraction,
            stage,
          });
        }
      },
    });
    workerScope.postMessage({
      type: 'result',
      jobId: msg.jobId,
      analysis,
    });
  } catch (err) {
    workerScope.postMessage({
      type: 'error',
      jobId: msg.jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
