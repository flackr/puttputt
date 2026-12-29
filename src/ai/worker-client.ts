import type { CourseDefinition } from '../course/schema.ts';
import { analyzeHole } from './analyzer.ts';
import type { AiHoleAnalysis } from './types.ts';
import type { AiWorkerAnalyzeRequest, AiWorkerResponse } from './worker.ts';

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
