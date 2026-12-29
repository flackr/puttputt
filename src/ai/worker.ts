import type { Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import { analyzeHole } from './analyzer.ts';
import { BotHolePlanner, type BotPreparedHoleInfo } from './bot-planner.ts';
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

workerScope.onmessage = (ev: MessageEvent<AiWorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'dispose_bot_hole') {
    botPlanner.dispose();
    return;
  }

  if (msg.type === 'prepare_bot_hole') {
    try {
      const info = botPlanner.prepareHole(
        msg.holeKey,
        msg.course,
        msg.holeIndex
      );
      workerScope.postMessage({
        type: 'bot_hole_ready',
        jobId: msg.jobId,
        info,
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

  if (msg.type === 'plan_bot_shot') {
    try {
      const shot = botPlanner.planShot({
        holeKey: msg.holeKey,
        skill: msg.skill,
        position: msg.position,
        ridingOwnerId: msg.ridingOwnerId,
        obstacleTimeSec: msg.obstacleTimeSec,
        strokeIndex: msg.strokeIndex,
        seed: msg.seed,
      });
      workerScope.postMessage({
        type: 'bot_shot_plan',
        jobId: msg.jobId,
        botId: msg.botId,
        holeKey: msg.holeKey,
        shot,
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
