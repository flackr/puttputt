import type { Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import { analyzeHole } from './analyzer.ts';
import {
  BotHolePlanner,
  type BotPlanShotParams,
  type BotPreparedHoleInfo,
} from './bot-planner.ts';
import type { AiHoleAnalysis, AiShotSpec } from './types.ts';
import type {
  AiWorkerAnalyzeRequest,
  AiWorkerPlanBotShotRequest,
  AiWorkerPrepareBotHoleRequest,
  AiWorkerPrewarmBotHoleRequest,
  AiWorkerResponse,
} from './worker.ts';

export interface AiAnalyzeProgressCallback {
  (fraction: number, stage: string): void;
}

/**
 * Browser client managing the dedicated AI analysis Web Worker (`./ai-worker.min.js`)
 * so heavy physics rollouts never block the 60 fps Designer viewport.
 * Falls back cleanly to async main-thread execution if Web Workers are unavailable.
 */
export class AiAnalyzerWorkerClient {
  private worker: Worker | null = null;
  private activeJobId = 0;
  private rejectActive: ((err: Error) => void) | null = null;

  private terminateWorker(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  /** Cancels any in-flight hole analysis immediately and terminates its worker. */
  cancel(): void {
    this.activeJobId++;
    this.terminateWorker();
    if (this.rejectActive) {
      const rej = this.rejectActive;
      this.rejectActive = null;
      rej(new Error('Analysis cancelled'));
    }
  }

  analyzeHoleAsync(
    course: CourseDefinition,
    holeIndex: number,
    preset: 'fast' | 'standard' | 'deep' = 'fast',
    onProgress?: AiAnalyzeProgressCallback,
    seed = 1337
  ): Promise<AiHoleAnalysis> {
    this.cancel();
    const jobId = ++this.activeJobId;

    // Fallback when running in environments without Web Workers (e.g. Node/Jest)
    if (typeof Worker === 'undefined') {
      return new Promise<AiHoleAnalysis>((resolve, reject) => {
        this.rejectActive = reject;
        setTimeout(() => {
          if (jobId !== this.activeJobId) return;
          try {
            const analysis = analyzeHole(course, holeIndex, {
              preset,
              seed,
              onProgress,
            });
            this.rejectActive = null;
            resolve(analysis);
          } catch (err) {
            this.rejectActive = null;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }, 0);
      });
    }

    return new Promise<AiHoleAnalysis>((resolve, reject) => {
      this.rejectActive = reject;
      let worker: Worker;
      try {
        worker = new Worker('./ai-worker.min.js');
      } catch {
        // If worker script fails to construct (e.g. file://), gracefully fall back
        try {
          const analysis = analyzeHole(course, holeIndex, {
            preset,
            seed,
            onProgress,
          });
          this.rejectActive = null;
          resolve(analysis);
        } catch (err) {
          this.rejectActive = null;
          reject(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }

      this.worker = worker;

      worker.onmessage = (ev: MessageEvent<AiWorkerResponse>) => {
        const msg = ev.data;
        if (!msg || msg.jobId !== jobId || jobId !== this.activeJobId) return;

        if (msg.type === 'progress') {
          onProgress?.(msg.fraction, msg.stage);
        } else if (msg.type === 'result') {
          this.terminateWorker();
          this.rejectActive = null;
          resolve(msg.analysis);
        } else if (msg.type === 'error') {
          this.terminateWorker();
          this.rejectActive = null;
          reject(new Error(msg.error || 'AI analysis failed'));
        }
      };

      worker.onerror = (ev: ErrorEvent) => {
        if (jobId !== this.activeJobId) return;
        this.terminateWorker();
        this.rejectActive = null;
        reject(new Error(ev.message || 'AI Web Worker error'));
      };

      const req: AiWorkerAnalyzeRequest = {
        type: 'analyze_hole',
        jobId,
        course,
        holeIndex,
        preset,
        seed,
      };
      worker.postMessage(req);
    });
  }

  dispose(): void {
    this.cancel();
  }
}

/**
 * Dedicated persistent AI Bot Web Worker client (`./ai-worker.min.js`) so the
 * Host (or Solo player) runs hole solving and per-shot recovery planning off
 * the main thread with zero VR/60fps frame drops. Falls back gracefully to
 * in-process `BotHolePlanner` when Web Workers are unavailable.
 */
export class AiBotWorkerClient {
  private worker: Worker | null = null;
  private fallbackPlanner: BotHolePlanner | null = null;
  private nextJobId = 1;
  private activeHoleKey = '';
  private preparedInfo: BotPreparedHoleInfo | null = null;
  private pendingPrep = new Map<
    number,
    {
      resolve: (info: BotPreparedHoleInfo) => void;
      reject: (err: Error) => void;
    }
  >();
  private pendingShots = new Map<
    number,
    {
      resolve: (shot: AiShotSpec) => void;
      reject: (err: Error) => void;
    }
  >();

  private ensureWorker(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    if (this.worker) return this.worker;
    try {
      const w = new Worker('./ai-worker.min.js');
      w.onmessage = (ev: MessageEvent<AiWorkerResponse>) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'bot_hole_ready') {
          const p = this.pendingPrep.get(msg.jobId);
          this.pendingPrep.delete(msg.jobId);
          if (msg.info.holeKey === this.activeHoleKey) {
            this.preparedInfo = msg.info;
          }
          p?.resolve(msg.info);
        } else if (msg.type === 'bot_shot_plan') {
          const p = this.pendingShots.get(msg.jobId);
          this.pendingShots.delete(msg.jobId);
          p?.resolve(msg.shot);
        } else if (msg.type === 'error') {
          const err = new Error(msg.error || 'AI Bot worker error');
          const pp = this.pendingPrep.get(msg.jobId);
          if (pp) {
            this.pendingPrep.delete(msg.jobId);
            pp.reject(err);
          }
          const ps = this.pendingShots.get(msg.jobId);
          if (ps) {
            this.pendingShots.delete(msg.jobId);
            ps.reject(err);
          }
        }
      };
      w.onerror = (ev: ErrorEvent) => {
        const err = new Error(ev.message || 'AI Bot Web Worker error');
        for (const p of this.pendingPrep.values()) p.reject(err);
        for (const p of this.pendingShots.values()) p.reject(err);
        this.pendingPrep.clear();
        this.pendingShots.clear();
        w.terminate();
        if (this.worker === w) this.worker = null;
      };
      this.worker = w;
      return w;
    } catch {
      return null;
    }
  }

  getPreparedInfo(holeKey: string): BotPreparedHoleInfo | null {
    return this.preparedInfo && this.preparedInfo.holeKey === holeKey
      ? this.preparedInfo
      : null;
  }

  prepareHole(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number
  ): Promise<BotPreparedHoleInfo> {
    if (this.preparedInfo && this.preparedInfo.holeKey === holeKey) {
      return Promise.resolve(this.preparedInfo);
    }
    this.activeHoleKey = holeKey;
    this.preparedInfo = null;

    const w = this.ensureWorker();
    if (!w) {
      if (!this.fallbackPlanner) this.fallbackPlanner = new BotHolePlanner();
      const planner = this.fallbackPlanner;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            const info = planner.prepareHole(holeKey, course, holeIndex);
            if (holeKey === this.activeHoleKey) this.preparedInfo = info;
            resolve(info);
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }, 0);
      });
    }

    const jobId = this.nextJobId++;
    return new Promise((resolve, reject) => {
      this.pendingPrep.set(jobId, { resolve, reject });
      const req: AiWorkerPrepareBotHoleRequest = {
        type: 'prepare_bot_hole',
        jobId,
        holeKey,
        course,
        holeIndex,
      };
      w.postMessage(req);
    });
  }

  /**
   * Quietly pre-warms the next hole in the background worker (compile + full
   * stepwise route discovery) while players finish the current hole, so
   * entering the next hole is an instant 0 ms cache hit.
   */
  prewarmHole(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number
  ): void {
    const w = this.ensureWorker();
    if (!w) return;
    const req: AiWorkerPrewarmBotHoleRequest = {
      type: 'prewarm_bot_hole',
      holeKey,
      course,
      holeIndex,
    };
    w.postMessage(req);
  }

  planShot(params: BotPlanShotParams & { botId: string }): Promise<AiShotSpec> {
    const w = this.ensureWorker();
    if (!w) {
      if (!this.fallbackPlanner) this.fallbackPlanner = new BotHolePlanner();
      const planner = this.fallbackPlanner;
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            resolve(planner.planShot(params));
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }, 0);
      });
    }

    const jobId = this.nextJobId++;
    return new Promise((resolve, reject) => {
      this.pendingShots.set(jobId, { resolve, reject });
      const req: AiWorkerPlanBotShotRequest = {
        type: 'plan_bot_shot',
        jobId,
        holeKey: params.holeKey,
        botId: params.botId,
        skill: params.skill,
        position: [
          params.position[0],
          params.position[1],
          params.position[2],
        ] as Vec3Tuple,
        ridingOwnerId: params.ridingOwnerId,
        obstacleTimeSec: params.obstacleTimeSec,
        strokeIndex: params.strokeIndex,
        seed: params.seed,
      };
      w.postMessage(req);
    });
  }

  resetHole(): void {
    this.activeHoleKey = '';
    this.preparedInfo = null;
    if (this.worker) {
      this.worker.postMessage({ type: 'dispose_bot_hole' });
    }
    if (this.fallbackPlanner) {
      this.fallbackPlanner.dispose();
    }
  }

  dispose(): void {
    this.activeHoleKey = '';
    this.preparedInfo = null;
    for (const p of this.pendingPrep.values()) {
      p.reject(new Error('Bot worker disposed'));
    }
    for (const p of this.pendingShots.values()) {
      p.reject(new Error('Bot worker disposed'));
    }
    this.pendingPrep.clear();
    this.pendingShots.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.fallbackPlanner) {
      this.fallbackPlanner.dispose();
      this.fallbackPlanner = null;
    }
  }
}
