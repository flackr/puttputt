#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  analyzeHole,
  summarizeCourseAnalysis,
} from '../src/ai/analyzer.ts';
import {
  BUILTIN_COURSES,
  getBuiltinCourseById,
} from '../src/course/builtin/catalog.ts';
import { parseCourseJson } from '../src/course/storage.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, 'analyze-worker.mjs');

function printUsage() {
  console.log(`Usage: npm run analyze -- <course-path-or-id | --all> [options]

Headless AI physics solver & course analyzer for PuttPutt.
Discovers distinct tee-to-cup routes, simulates Pro / Average / Beginner skill tiers,
estimates par & difficulty, evaluates risk/reward & accessibility, and flags broken paths.

Options:
  --course, -c <path|id>   Course JSON path or built-in ID (e.g. coastal-breeze, icy-pass)
  --all                    Analyze all bundled official & featured courses
  --hole <1..N>            Analyze only a single 1-based hole number
  --preset <mode>          fast | standard | deep (default: standard)
  --seed <int>             Deterministic PRNG seed (default: 1337)
  --workers <int>          Parallel worker threads (default: auto)
  --json <file.json>       Write full structured JSON report to file
  --compact                Print concise per-hole summary table only
  --help, -h               Show this help message
`);
}

function parseArgs(argv) {
  const args = {
    course: null,
    all: false,
    holeNumber: null,
    preset: 'standard',
    seed: 1337,
    workers: Math.max(1, Math.min(8, os.cpus().length - 1)),
    jsonOut: null,
    compact: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--help' || a === '-h') {
      args.help = true;
    } else if (a === '--all') {
      args.all = true;
    } else if (a === '--compact') {
      args.compact = true;
    } else if (a === '--course' || a === '-c') {
      args.course = next();
    } else if (a === '--hole') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) {
        throw new Error('--hole must be a positive 1-based integer.');
      }
      args.holeNumber = n;
    } else if (a === '--preset') {
      const p = next();
      if (p !== 'fast' && p !== 'standard' && p !== 'deep') {
        throw new Error('--preset must be fast, standard, or deep.');
      }
      args.preset = p;
    } else if (a === '--seed') {
      const s = Number(next());
      if (!Number.isFinite(s)) throw new Error('--seed must be a number.');
      args.seed = Math.round(s);
    } else if (a === '--workers') {
      const w = Number(next());
      if (!Number.isInteger(w) || w < 1) {
        throw new Error('--workers must be a positive integer.');
      }
      args.workers = w;
    } else if (a === '--json') {
      args.jsonOut = next();
    } else if (!a.startsWith('-') && !args.course) {
      args.course = a;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function loadCourseSpec(spec) {
  const builtin = getBuiltinCourseById(spec);
  if (builtin) return builtin;

  const directPath = path.resolve(process.cwd(), spec);
  if (fs.existsSync(directPath) && fs.statSync(directPath).isFile()) {
    const raw = fs.readFileSync(directPath, 'utf8');
    const parsed = parseCourseJson(raw);
    if (!parsed.course) {
      throw new Error(
        `Invalid course JSON "${spec}": ${parsed.errors.join('; ')}`
      );
    }
    return parsed.course;
  }

  const known = BUILTIN_COURSES.map((c) => c.id).join(', ');
  throw new Error(
    `Course "${spec}" not found as a file or built-in ID (${known}).`
  );
}

function runHoleWorker(course, holeIndex, preset, seed) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, {
      workerData: { course, holeIndex, preset, seed },
    });
    let settled = false;
    worker.on('message', (msg) => {
      if (settled) return;
      settled = true;
      if (msg?.ok) resolve(msg.result);
      else reject(new Error(msg?.error || 'Worker analysis failed'));
    });
    worker.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    worker.on('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        reject(new Error(`Worker exited with code ${code}`));
      }
    });
  });
}

async function analyzeCourseParallel(course, holeIndices, preset, seed, maxWorkers) {
  const t0 = performance.now();
  const concurrency = Math.max(1, Math.min(maxWorkers, holeIndices.length));

  if (concurrency === 1 || holeIndices.length === 1) {
    const results = holeIndices.map((idx) =>
      analyzeHole(course, idx, { preset, seed })
    );
    return summarizeCourseAnalysis(course, results, t0);
  }

  const results = new Array(holeIndices.length);
  let cursor = 0;

  const runners = Array.from({ length: concurrency }, async () => {
    while (cursor < holeIndices.length) {
      const slot = cursor++;
      const holeIdx = holeIndices[slot];
      results[slot] = await runHoleWorker(course, holeIdx, preset, seed);
    }
  });
  await Promise.all(runners);
  return summarizeCourseAnalysis(course, results, t0);
}

function pad(str, width, alignRight = false) {
  const s = String(str);
  if (s.length >= width) return s.slice(0, width);
  const gap = ' '.repeat(width - s.length);
  return alignRight ? gap + s : s + gap;
}

function printCourseReport(report, compact) {
  const header = `=== ${report.courseName} (${report.courseId}) ===`;
  console.log(`\n${header}`);
  console.log(
    `Solvable: ${report.solvableHoles}/${report.totalHoles}  |  Par: ${report.totalAuthoredPar} (Suggested: ${report.totalSuggestedPar})  |  Avg Diff: ${report.averageDifficulty}/10  |  Fun: ${report.averageFunScore}/100  |  Time: ${(report.elapsedMs / 1000).toFixed(1)}s`
  );
  console.log(
    `${pad('Hole', 24)} ${pad('Par', 7)} ${pad('Best', 4, true)} ${pad('Pro', 5, true)} ${pad('Avg', 5, true)} ${pad('Beg', 5, true)} ${pad('OOB%', 5, true)} ${pad('Diff', 12)} ${pad('R/R', 4, true)} ${pad('Acc', 4, true)} ${pad('Fun', 4, true)} ${pad('Routes', 6, true)}`
  );
  console.log('-'.repeat(98));

  for (const h of report.holes) {
    const holeLabel = `H${h.holeIndex + 1} ${h.holeName}`;
    const parLabel =
      h.authoredPar === h.suggestedPar
        ? `${h.authoredPar}`
        : `${h.authoredPar}->${h.suggestedPar}`;
    const best = h.bestStrokes === null ? 'X' : String(h.bestStrokes);
    const pro = h.skillSummaries.pro.expectedStrokes.toFixed(1);
    const avg = h.skillSummaries.average.expectedStrokes.toFixed(1);
    const beg = h.skillSummaries.beginner.expectedStrokes.toFixed(1);
    const oobPct = `${Math.round(h.skillSummaries.beginner.oobRate * 100)}%`;
    const diff = `${h.difficultyScore.toFixed(1)} ${h.difficultyLabel}`;
    console.log(
      `${pad(holeLabel, 24)} ${pad(parLabel, 7)} ${pad(best, 4, true)} ${pad(pro, 5, true)} ${pad(avg, 5, true)} ${pad(beg, 5, true)} ${pad(oobPct, 5, true)} ${pad(diff, 12)} ${pad(h.riskRewardScore, 4, true)} ${pad(h.accessibilityScore, 4, true)} ${pad(h.funScore, 4, true)} ${pad(h.routes.length, 6, true)}`
    );

    if (!compact) {
      for (const r of h.routes) {
        const flags = [
          r.bounces > 0 ? `${r.bounces}b` : 'clean',
          r.usedJump ? 'jump' : null,
          r.usesMovingTiming ? 'timed' : null,
          `margin ±${r.openingAimMarginDeg}°`,
        ]
          .filter(Boolean)
          .join(', ');
        console.log(
          `    • ${pad(r.label, 24)} ${r.strokes}s  (Pro ${r.robustness.pro.expectedStrokes.toFixed(1)}, Avg ${r.robustness.average.expectedStrokes.toFixed(1)}, Beg ${r.robustness.beginner.expectedStrokes.toFixed(1)}, BegOOB ${Math.round(r.robustness.beginner.oobRate * 100)}%) [${flags}]`
        );
      }
      for (const d of h.diagnostics) {
        const icon =
          d.severity === 'error' ? '✖' : d.severity === 'warning' ? '⚠' : 'ℹ';
        console.log(`    ${icon} [${d.code}] ${d.message}`);
      }
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.course && !args.all)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const coursesToRun = args.all
    ? BUILTIN_COURSES.map((entry) => getBuiltinCourseById(entry.id)).filter(
        Boolean
      )
    : [loadCourseSpec(args.course)];

  const reports = [];
  for (const course of coursesToRun) {
    let holeIndices;
    if (args.holeNumber !== null) {
      if (args.holeNumber > course.holes.length) {
        throw new Error(
          `Requested --hole ${args.holeNumber}, but "${course.name}" only has ${course.holes.length} hole(s).`
        );
      }
      holeIndices = [args.holeNumber - 1];
    } else {
      holeIndices = course.holes.map((_, i) => i);
    }

    const report = await analyzeCourseParallel(
      course,
      holeIndices,
      args.preset,
      args.seed,
      args.workers
    );
    reports.push(report);
    printCourseReport(report, args.compact);
  }

  if (args.jsonOut) {
    const outPath = path.resolve(process.cwd(), args.jsonOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2),
      'utf8'
    );
    console.log(`\nSaved JSON report to ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
