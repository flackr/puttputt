import { parentPort, workerData } from 'node:worker_threads';
import { analyzeHole } from '../src/ai/analyzer.ts';

const { course, holeIndex, preset, seed } = workerData;

try {
  const result = analyzeHole(course, holeIndex, { preset, seed });
  parentPort?.postMessage({ ok: true, result });
} catch (err) {
  parentPort?.postMessage({
    ok: false,
    error: err instanceof Error ? err.stack || err.message : String(err),
  });
}
