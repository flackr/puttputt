import { analyzeHole } from './analyzer.ts';
import type { CourseDefinition } from '../course/schema.ts';
import type { AiHoleAnalysis } from './types.ts';

export interface AiWorkerAnalyzeRequest {
  type: 'analyze_hole';
  jobId: number;
  course: CourseDefinition;
  holeIndex: number;
  preset: 'fast' | 'standard' | 'deep';
  seed?: number;
}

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
      type: 'error';
      jobId: number;
      error: string;
    };

interface DedicatedWorkerScopeLike {
  onmessage: ((ev: MessageEvent<AiWorkerAnalyzeRequest>) => void) | null;
  postMessage(msg: AiWorkerResponse): void;
}

const workerScope = globalThis as unknown as DedicatedWorkerScopeLike;

workerScope.onmessage = (ev: MessageEvent<AiWorkerAnalyzeRequest>) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'analyze_hole') return;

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
