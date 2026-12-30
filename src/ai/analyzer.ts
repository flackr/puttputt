import type { Vec3Tuple } from '../core/types.ts';
import type { CompiledHole } from '../course/compiler.ts';
import type { CourseDefinition } from '../course/schema.ts';
import type { HoleGeodesicField } from './geodesic.ts';
import {
  AI_MAX_CLUB_SPEED,
  AI_MIN_CLUB_SPEED,
  HoleSimulator,
} from './simulator.ts';
import {
  compareResampledPaths,
  createSeededRng,
  discoverHoleSolutions,
  solveRecoveryShot,
  type DiscoveredSolution,
} from './solver.ts';
import {
  AI_SKILL_PROFILES,
  type AiAnalyzerOptions,
  type AiCourseAnalysis,
  type AiDifficultyLabel,
  type AiHoleAnalysis,
  type AiHoleDiagnostic,
  type AiOobReason,
  type AiPathRoute,
  type AiRouteArchetype,
  type AiShotSpec,
  type AiSkillEvaluation,
  type AiSkillProfile,
  type AiSkillTierId,
  type AiSpatialHotspot,
} from './types.ts';

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = clamp(q * (sorted.length - 1), 0, sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * Groups verified solutions into fundamentally distinct topological routes.
 * When `geodesic` is provided, uses a homotopy barrier test so open-fairway
 * rail-bank variants collapse into 1 single route, while paths separated by an
 * obstacle, divider wall, water/OOB gap, or distinct elevation/jump layer stay
 * cleanly separated as distinct routes.
 */
function hasPointlessCloseBacktrack(
  sol: DiscoveredSolution,
  geodesic?: HoleGeodesicField
): boolean {
  if (!geodesic || sol.segments.length < 2) return false;
  for (let i = 0; i < sol.segments.length - 1; i++) {
    const seg = sol.segments[i];
    if (seg.length < 2) continue;
    const start = seg[0];
    const end = seg[seg.length - 1];
    const cup = geodesic.getNearestCupPosition(start);
    const startDirect = Math.hypot(
      cup[0] - start[0],
      cup[1] - start[1],
      cup[2] - start[2]
    );
    const endDirect = Math.hypot(
      cup[0] - end[0],
      cup[1] - end[1],
      cup[2] - end[2]
    );
    // Reject any stroke that starts right next to the cup with unobstructed flat LOS
    // and blasts significantly further away from the cup without climbing to a higher deck!
    if (
      startDirect < 3.5 &&
      Math.abs(cup[1] - start[1]) < 0.4 &&
      end[1] <= start[1] + 0.35 &&
      endDirect > startDirect + 0.85 &&
      !geodesic.isSegmentBlockedByWall(
        start[0],
        start[1],
        start[2],
        cup[0],
        cup[1],
        cup[2]
      )
    ) {
      return true;
    }
  }
  return false;
}

function scoreOpeningStability(
  sim: HoleSimulator,
  sol: DiscoveredSolution
): { score: number; oobRate: number } {
  const shot0 = sol.shots[0];
  if (!shot0) return { score: 1000, oobRate: 1 };
  const probes: ReadonlyArray<readonly [number, number]> = [
    [-2.8, 1.0],
    [2.8, 1.0],
    [0, 0.88],
    [0, 1.12],
    [-2.0, 0.92],
    [2.0, 1.08],
  ];
  let sum = 0;
  let oobCount = 0;
  for (let i = 0; i < probes.length; i++) {
    const [deg, mult] = probes[i];
    const out = sim.simulateShot(
      sim.teeBallPos,
      {
        aimYawRad: shot0.aimYawRad + (deg * Math.PI) / 180,
        clubSpeed: clamp(
          shot0.clubSpeed * mult,
          AI_MIN_CLUB_SPEED,
          AI_MAX_CLUB_SPEED
        ),
        releaseTimeSec: shot0.releaseTimeSec,
      },
      { simHz: 120, recordTrail: false, maxDurationSec: 14.0 }
    );
    if (out.sunk) {
      sum += -2;
    } else if (out.wentOob && out.oobReason !== 'timeout') {
      oobCount++;
      sum += 22;
    } else {
      sum += out.endGeodesicDist;
    }
  }
  return {
    score: sum / probes.length + sol.bounces * 0.18,
    oobRate: oobCount / probes.length,
  };
}

export function clusterDiscoveredSolutions(
  solutions: readonly DiscoveredSolution[],
  maxClusters = 5,
  geodesic?: HoleGeodesicField,
  sim?: HoleSimulator
): DiscoveredSolution[] {
  if (solutions.length === 0) return [];

  const nonDetour = solutions.filter(
    (s) => !hasPointlessCloseBacktrack(s, geodesic)
  );
  const sanePool = nonDetour.length > 0 ? nonDetour : solutions;

  const minStrokes = Math.min(...sanePool.map((s) => s.strokes));
  const minBounces = Math.min(...sanePool.map((s) => s.bounces));
  const filtered = sanePool.filter((s) => {
    if (s.strokes > minStrokes + 2) return false;
    if (minBounces <= 2 && s.bounces >= 6 && s.strokes > minStrokes) return false;
    if (minBounces <= 1 && s.bounces >= 7 && s.strokes >= minStrokes) return false;
    return true;
  });
  const pool = filtered.length > 0 ? filtered : sanePool;

  // Prefer lower strokes first, then cleaner (fewer wall bounces) trajectories
  const sorted = [...pool].sort((a, b) => {
    if (a.strokes !== b.strokes) return a.strokes - b.strokes;
    if (a.usedJump !== b.usedJump) return a.usedJump ? 1 : -1;
    return a.bounces - b.bounces;
  });

  const buckets: Array<{
    sameStroke: DiscoveredSolution[];
    layups: DiscoveredSolution[];
  }> = [];

  for (const sol of sorted) {
    let matchedBucket: (typeof buckets)[number] | null = null;
    for (const bucket of buckets) {
      const rep = bucket.sameStroke[0];
      if (geodesic) {
        const distinct = geodesic.arePathsTopologicallyDistinct(
          sol.resampledPath,
          rep.resampledPath,
          sol.usedJump,
          rep.usedJump
        );
        if (!distinct) {
          matchedBucket = bucket;
          break;
        }
      } else {
        const sep = compareResampledPaths(sol.resampledPath, rep.resampledPath);
        const sameJumpClass = sol.usedJump === rep.usedJump;
        if (sameJumpClass && sep.avgDist < 0.85 && sep.maxDist < 1.65) {
          matchedBucket = bucket;
          break;
        }
        if (sep.avgDist < 0.4 && sep.maxDist < 0.95) {
          matchedBucket = bucket;
          break;
        }
      }
    }
    if (matchedBucket) {
      const baseStrokes = matchedBucket.sameStroke[0].strokes;
      if (sol.strokes === baseStrokes && matchedBucket.sameStroke.length < 4) {
        matchedBucket.sameStroke.push(sol);
      } else if (
        sol.strokes === baseStrokes + 1 &&
        matchedBucket.layups.length < 4
      ) {
        matchedBucket.layups.push(sol);
      }
    } else if (buckets.length < maxClusters) {
      buckets.push({ sameStroke: [sol], layups: [] });
    }
  }

  const pickBestStable = (
    cands: readonly DiscoveredSolution[]
  ): { sol: DiscoveredSolution; score: number; oobRate: number } => {
    if (!sim || cands.length === 0) {
      return { sol: cands[0], score: 0, oobRate: 0 };
    }
    let best = cands[0];
    let bestRes = scoreOpeningStability(sim, best);
    for (let i = 1; i < cands.length; i++) {
      const res = scoreOpeningStability(sim, cands[i]);
      if (res.score < bestRes.score) {
        bestRes = res;
        best = cands[i];
      }
    }
    return { sol: best, score: bestRes.score, oobRate: bestRes.oobRate };
  };

  const results: DiscoveredSolution[] = [];
  const safeLayupExtras: DiscoveredSolution[] = [];

  for (const bucket of buckets) {
    const primary = pickBestStable(bucket.sameStroke);
    results.push(primary.sol);

    // If a corridor's fastest line (e.g. a risky 1-stroke HIO) has real opening OOB risk,
    // preserve a safer +1-stroke layup from the SAME corridor so both the course analyzer
    // and live bots can compare risky fast shot vs. reliable layup!
    if (sim && primary.oobRate > 0 && bucket.layups.length > 0) {
      const layup = pickBestStable(bucket.layups);
      if (layup.oobRate < primary.oobRate) {
        safeLayupExtras.push(layup.sol);
      }
    }
  }

  for (const extra of safeLayupExtras) {
    if (results.length < maxClusters + 2) {
      results.push(extra);
    }
  }

  return results;
}

/**
 * Measures the angular half-margin (degrees) around shot 1 that still stays
 * in-bounds (non-OOB), giving a direct geometric measure of opening forgiveness.
 */
function measureOpeningAimMarginDeg(
  sim: HoleSimulator,
  shot0: AiShotSpec
): number {
  const probeAnglesDeg = [1.5, 3.5, 6.5, 10.5, 16];
  let safeLeft = 0;
  let safeRight = 0;

  for (const sign of [-1, 1]) {
    for (const deg of probeAnglesDeg) {
      const out = sim.simulateShot(sim.teeBallPos, {
        ...shot0,
        aimYawRad: shot0.aimYawRad + sign * ((deg * Math.PI) / 180),
      }, { simHz: 120, recordTrail: false, maxDurationSec: 13.5 });
      if (!out.wentOob || out.oobReason === 'timeout') {
        if (sign < 0) safeLeft = deg;
        else safeRight = deg;
      } else {
        break;
      }
    }
  }

  return Number(((safeLeft + safeRight) * 0.5).toFixed(1));
}

interface HotspotSample {
  position: Vec3Tuple;
  reason?: AiOobReason;
}

function clusterSpatialHotspots(
  samples: readonly HotspotSample[],
  totalDenominator: number,
  radiusMeters = 0.85,
  maxHotspots = 6,
  minCount = 2
): AiSpatialHotspot[] {
  if (samples.length === 0 || totalDenominator <= 0) return [];
  const clusters: Array<{
    sumX: number;
    sumY: number;
    sumZ: number;
    count: number;
    reasonCounts: Map<AiOobReason, number>;
  }> = [];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    let best: (typeof clusters)[number] | null = null;
    let bestDist = radiusMeters;
    for (let j = 0; j < clusters.length; j++) {
      const c = clusters[j];
      const cx = c.sumX / c.count;
      const cy = c.sumY / c.count;
      const cz = c.sumZ / c.count;
      const d = Math.hypot(
        s.position[0] - cx,
        (s.position[1] - cy) * 1.6,
        s.position[2] - cz
      );
      if (d < bestDist) {
        bestDist = d;
        best = c;
      }
    }
    if (best) {
      best.sumX += s.position[0];
      best.sumY += s.position[1];
      best.sumZ += s.position[2];
      best.count++;
      if (s.reason) {
        best.reasonCounts.set(
          s.reason,
          (best.reasonCounts.get(s.reason) ?? 0) + 1
        );
      }
    } else {
      const rc = new Map<AiOobReason, number>();
      if (s.reason) rc.set(s.reason, 1);
      clusters.push({
        sumX: s.position[0],
        sumY: s.position[1],
        sumZ: s.position[2],
        count: 1,
        reasonCounts: rc,
      });
    }
  }

  clusters.sort((a, b) => b.count - a.count);
  const out: AiSpatialHotspot[] = [];
  for (const c of clusters) {
    if (c.count < minCount) continue;
    let topReason: AiOobReason | undefined;
    let topReasonCount = 0;
    for (const [r, cnt] of c.reasonCounts.entries()) {
      if (cnt > topReasonCount) {
        topReasonCount = cnt;
        topReason = r;
      }
    }
    out.push({
      position: [
        Number((c.sumX / c.count).toFixed(3)),
        Number((c.sumY / c.count).toFixed(3)),
        Number((c.sumZ / c.count).toFixed(3)),
      ],
      count: c.count,
      rate: Number(Math.min(1, c.count / totalDenominator).toFixed(3)),
      ...(topReason ? { reason: topReason } : {}),
    });
    if (out.length >= maxHotspots) break;
  }
  return out;
}

/**
 * Evaluates a discovered route under human-like aim, speed, and timing noise
 * using Monte Carlo rollouts with realistic recovery re-aiming whenever a noisy
 * putt lands off the planned line.
 */
export function evaluateRouteForSkill(
  sim: HoleSimulator,
  route: DiscoveredSolution,
  profile: AiSkillProfile,
  rollouts: number,
  authoredPar: number,
  rng: () => number,
  oobSamples?: HotspotSample[],
  restSamples?: HotspotSample[]
): AiSkillEvaluation {
  const strokeCap = Math.max(6, authoredPar + 5);
  const strokesList: number[] = [];
  let completed = 0;
  let attemptsWithOob = 0;
  let totalOobs = 0;
  let aces = 0;
  let parOrBetter = 0;

  const aimSigmaRad = (profile.aimSigmaDeg * Math.PI) / 180;

  // Precompute planned start positions for each stroke in the reference route
  const plannedStarts: Vec3Tuple[] = route.segments.map((seg) =>
    seg.length > 0 ? seg[0] : sim.teeBallPos
  );
  const plannedTargets: Vec3Tuple[] = route.segments.map((seg) =>
    seg.length > 0 ? seg[seg.length - 1] : sim.geodesic.getNearestCupPosition(sim.teeBallPos)
  );

  for (let r = 0; r < rollouts; r++) {
    let curPos: Vec3Tuple = [...sim.teeBallPos];
    let curRiding: string | null = null;
    let curTimeSec =
      route.shots[0]?.releaseTimeSec ??
      (sim.hasMovingObstacles ? rng() * sim.obstaclePeriodSec : 0);
    let strokes = 0;
    let oobs = 0;
    let sunk = false;
    let planIdx = 0;

    while (strokes < strokeCap && !sunk) {
      let baseShot: AiShotSpec;
      const plannedStart = plannedStarts[planIdx];
      const distToPlanned = plannedStart
        ? Math.hypot(
            curPos[0] - plannedStart[0],
            curPos[1] - plannedStart[1],
            curPos[2] - plannedStart[2]
          )
        : Number.POSITIVE_INFINITY;

      const maxPlanMatch = planIdx === 0 ? 0.42 : 0.16;
      if (planIdx < route.shots.length && distToPlanned < maxPlanMatch) {
        baseShot = {
          ...route.shots[planIdx],
          releaseTimeSec:
            planIdx === 0
              ? route.shots[0].releaseTimeSec
              : Math.max(curTimeSec, route.shots[planIdx].releaseTimeSec),
        };
      } else {
        // Off the planned lie: human player re-aims toward the next waypoint or cup
        const hint =
          planIdx < plannedTargets.length ? plannedTargets[planIdx] : undefined;
        baseShot = solveRecoveryShot(sim, curPos, curRiding, curTimeSec, hint);
      }

      const noisyYaw =
        baseShot.aimYawRad + sampleStandardNormal(rng) * aimSigmaRad;
      const noisySpeed = clamp(
        baseShot.clubSpeed * (1 + sampleStandardNormal(rng) * profile.speedSigmaRel),
        AI_MIN_CLUB_SPEED,
        AI_MAX_CLUB_SPEED
      );
      const noisyTime = sim.hasMovingObstacles
        ? Math.max(
            0,
            baseShot.releaseTimeSec +
              sampleStandardNormal(rng) * profile.timingSigmaSec
          )
        : 0;

      const out = sim.simulateShot(
        curPos,
        {
          aimYawRad: noisyYaw,
          clubSpeed: noisySpeed,
          releaseTimeSec: noisyTime,
        },
        { simHz: 120, recordTrail: false, maxDurationSec: 15.5 },
        curRiding
      );

      strokes++;
      if (out.sunk) {
        sunk = true;
        break;
      }

      if (out.wentOob) {
        oobs++;
        // Real mini-golf penalty: +1 stroke for the OOB shot (already counted above)
        // PLUS +1 penalty stroke when resetting to the previous safe lie (2 total).
        strokes = Math.min(strokeCap, strokes + 1);
        if (oobSamples && out.oobPos && out.oobReason !== 'timeout') {
          oobSamples.push({
            position: out.oobPos,
            reason: out.oobReason,
          });
        }
        curTimeSec = out.endTimeSec + 0.35;
      } else {
        if (restSamples && out.settled) {
          restSamples.push({ position: out.endPos });
        }
        curPos = out.endPos;
        curRiding = out.endRidingOwnerId;
        curTimeSec = out.endTimeSec + 0.25;
        if (planIdx < route.shots.length - 1) {
          planIdx++;
        }
      }
    }

    strokesList.push(strokes);
    if (sunk) completed++;
    if (oobs > 0) attemptsWithOob++;
    totalOobs += oobs;
    if (sunk && strokes === 1) aces++;
    if (sunk && strokes <= authoredPar) parOrBetter++;
  }

  strokesList.sort((a, b) => a - b);
  const sum = strokesList.reduce((acc, v) => acc + v, 0);
  const expectedStrokes = sum / Math.max(1, strokesList.length);

  return {
    tier: profile.id,
    rollouts,
    expectedStrokes: Number(expectedStrokes.toFixed(2)),
    medianStrokes: Number(quantile(strokesList, 0.5).toFixed(2)),
    p90Strokes: Number(quantile(strokesList, 0.9).toFixed(2)),
    completionRate: Number((completed / Math.max(1, rollouts)).toFixed(3)),
    oobRate: Number((attemptsWithOob / Math.max(1, rollouts)).toFixed(3)),
    avgOobCount: Number((totalOobs / Math.max(1, rollouts)).toFixed(2)),
    aceRate: Number((aces / Math.max(1, rollouts)).toFixed(3)),
    parOrBetterRate: Number((parOrBetter / Math.max(1, rollouts)).toFixed(3)),
  };
}

function makeUnplayableSkillEval(
  tier: AiSkillTierId,
  authoredPar: number
): AiSkillEvaluation {
  const cap = Math.max(6, authoredPar + 5);
  return {
    tier,
    rollouts: 0,
    expectedStrokes: cap,
    medianStrokes: cap,
    p90Strokes: cap,
    completionRate: 0,
    oobRate: 1,
    avgOobCount: 3,
    aceRate: 0,
    parOrBetterRate: 0,
  };
}

function difficultyLabelFromScore(score: number, solvable: boolean): AiDifficultyLabel {
  if (!solvable) return 'Unplayable';
  if (score < 2.8) return 'Easy';
  if (score < 4.8) return 'Moderate';
  if (score < 6.8) return 'Challenging';
  if (score < 8.5) return 'Hard';
  return 'Extreme';
}

function assignRouteArchetypes(routes: AiPathRoute[]): void {
  if (routes.length === 0) return;

  // Optimal route: lowest robot strokes, tie-break by Pro expected strokes
  let optIdx = 0;
  for (let i = 1; i < routes.length; i++) {
    if (
      routes[i].strokes < routes[optIdx].strokes ||
      (routes[i].strokes === routes[optIdx].strokes &&
        routes[i].robustness.pro.expectedStrokes <
          routes[optIdx].robustness.pro.expectedStrokes)
    ) {
      optIdx = i;
    }
  }

  // Safest route: lowest beginner OOB rate, tie-break by beginner expected strokes
  let safeIdx = optIdx;
  for (let i = 0; i < routes.length; i++) {
    if (i === optIdx) continue;
    const a = routes[i].robustness.beginner;
    const b = routes[safeIdx].robustness.beginner;
    if (
      a.oobRate < b.oobRate - 0.06 ||
      (Math.abs(a.oobRate - b.oobRate) <= 0.06 &&
        a.expectedStrokes < b.expectedStrokes - 0.15)
    ) {
      safeIdx = i;
    }
  }

  let altCounter = 1;
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    let archetype: AiRouteArchetype = 'alternate';
    let label = `Alt Route ${altCounter}`;

    if (i === optIdx && i === safeIdx) {
      archetype = r.usedJump
        ? 'shortcut'
        : r.bounces >= 2
          ? 'bank'
          : 'optimal';
      label =
        archetype === 'shortcut'
          ? 'Optimal Jump Line'
          : archetype === 'bank'
            ? 'Optimal Bank Line'
            : 'Optimal & Safe Line';
    } else if (i === optIdx) {
      archetype = r.usedJump ? 'shortcut' : 'optimal';
      label = r.usedJump ? 'Risky Jump Shortcut' : 'Optimal Aggressive Line';
    } else if (i === safeIdx) {
      archetype = 'safe';
      label = 'Safe / Beginner Route';
    } else if (r.usedJump) {
      archetype = 'shortcut';
      label = `Jump Route ${altCounter++}`;
    } else if (r.bounces >= 2) {
      archetype = 'bank';
      label = `Bank Shot Route ${altCounter++}`;
    } else {
      altCounter++;
    }

    r.archetype = archetype;
    r.label = label;
  }
}

/**
 * Runs complete headless AI analysis on a single hole:
 *  1. Builds 3D multi-layer playable geodesic field
 *  2. Discovers diverse verified 240 Hz tee-to-cup routes
 *  3. Clusters topologically distinct paths
 *  4. Runs Pro / Average / Beginner Monte Carlo evaluations
 *  5. Computes suggested par, difficulty, risk/reward, accessibility, fun score & diagnostics
 */
export function analyzeHole(
  course: CourseDefinition,
  holeIndex: number,
  options: AiAnalyzerOptions = {},
  precompiled?: CompiledHole
): AiHoleAnalysis {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const preset = options.preset ?? 'standard';
  const seed = (options.seed ?? 1337) + holeIndex * 7919;

  const sim = new HoleSimulator(course, holeIndex, precompiled);
  const ownedCompiled = !precompiled;

  try {
    const holeDef = sim.holeDef;
    const authoredPar = holeDef.par;
    const teeToCupDirectDist = Number(
      sim.geodesic.sampleDirectDistance(sim.teeBallPos).toFixed(2)
    );
    const teeToCupGeodesicDist = Number(
      sim.geodesic.sampleDistance(sim.teeBallPos).toFixed(2)
    );

    const rawSolutions = discoverHoleSolutions(
      sim,
      preset,
      options.onProgress
    );
    const maxClusters = preset === 'fast' ? 4 : preset === 'deep' ? 6 : 5;
    const clustered = clusterDiscoveredSolutions(
      rawSolutions,
      maxClusters,
      sim.geodesic,
      sim
    );

    const rolloutsPerTier =
      preset === 'fast' ? 10 : preset === 'deep' ? 24 : 16;

    const oobSamples: HotspotSample[] = [];
    const restSamples: HotspotSample[] = [];
    let totalMonteCarloAttempts = 0;

    const routes: AiPathRoute[] = [];
    for (let i = 0; i < clustered.length; i++) {
      options.onProgress?.(
        0.65 + ((i + 1) / Math.max(1, clustered.length)) * 0.35,
        `Evaluating route ${i + 1}/${clustered.length}`
      );
      const sol = clustered[i];
      const openingAimMarginDeg = measureOpeningAimMarginDeg(sim, sol.shots[0]);
      // Use Common Random Numbers across tiers on each route so Pro <= Average <= Beginner
      // comparisons stay low-variance even with modest rollout budgets.
      const routeSeed = seed + (i + 1) * 104729;
      totalMonteCarloAttempts += rolloutsPerTier * 3;
      const robustness: Record<AiSkillTierId, AiSkillEvaluation> = {
        pro: evaluateRouteForSkill(
          sim,
          sol,
          AI_SKILL_PROFILES.pro,
          rolloutsPerTier,
          authoredPar,
          createSeededRng(routeSeed),
          oobSamples,
          restSamples
        ),
        average: evaluateRouteForSkill(
          sim,
          sol,
          AI_SKILL_PROFILES.average,
          rolloutsPerTier,
          authoredPar,
          createSeededRng(routeSeed),
          oobSamples,
          restSamples
        ),
        beginner: evaluateRouteForSkill(
          sim,
          sol,
          AI_SKILL_PROFILES.beginner,
          rolloutsPerTier,
          authoredPar,
          createSeededRng(routeSeed),
          oobSamples,
          restSamples
        ),
      };
      routes.push({
        id: `route-${i + 1}`,
        label: `Route ${i + 1}`,
        archetype: 'alternate',
        strokes: sol.strokes,
        shots: sol.shots,
        segments: sol.segments,
        bounces: sol.bounces,
        usedJump: sol.usedJump,
        usesMovingTiming: sol.usesMovingTiming,
        openingAimMarginDeg,
        robustness,
      });
    }

    // Prune strictly dominated high-stroke routes that offer NO safety/risk-reward benefit
    // (e.g. a 3-stroke 5-bounce pinball wander on an open par-2 hole with 0% OOB)
    const prunedRoutes = routes.filter((r) => {
      const dominated = routes.some(
        (other) =>
          other !== r &&
          other.strokes < r.strokes &&
          other.robustness.beginner.oobRate <= r.robustness.beginner.oobRate + 0.04 &&
          other.robustness.beginner.expectedStrokes <=
            r.robustness.beginner.expectedStrokes + 0.15
      );
      return !dominated;
    });
    if (prunedRoutes.length > 0 && prunedRoutes.length < routes.length) {
      routes.length = 0;
      routes.push(...prunedRoutes);
    }
    assignRouteArchetypes(routes);

    const solvable = routes.length > 0;
    const bestStrokes = solvable
      ? Math.min(...routes.map((r) => r.strokes))
      : null;

    // Pick best achievable outcome per skill tier (each skill tier chooses its best-fit route!)
    const pickBestForTier = (tier: AiSkillTierId): AiSkillEvaluation => {
      if (!solvable) return makeUnplayableSkillEval(tier, authoredPar);
      let best = routes[0].robustness[tier];
      for (let i = 1; i < routes.length; i++) {
        const cand = routes[i].robustness[tier];
        if (
          cand.expectedStrokes < best.expectedStrokes ||
          (cand.expectedStrokes === best.expectedStrokes &&
            cand.oobRate < best.oobRate)
        ) {
          best = cand;
        }
      }
      return best;
    };

    const skillSummaries: Record<AiSkillTierId, AiSkillEvaluation> = {
      pro: pickBestForTier('pro'),
      average: pickBestForTier('average'),
      beginner: pickBestForTier('beginner'),
    };

    // Suggested Par calculation:
    // Anchored on Average player median/expected strokes, bounded cleanly around Pro & optimal strokes.
    let suggestedPar = authoredPar;
    if (solvable && bestStrokes !== null) {
      const avgBlend =
        skillSummaries.average.medianStrokes * 0.65 +
        skillSummaries.average.expectedStrokes * 0.35;
      suggestedPar = Math.round(avgBlend);
      suggestedPar = Math.max(2, Math.min(7, suggestedPar));
      // Par should never be lower than the optimal robot stroke count
      if (suggestedPar < bestStrokes) {
        suggestedPar = bestStrokes;
      }
    }

    // Difficulty Score (1..10)
    let difficultyScore = 10;
    if (solvable && bestStrokes !== null) {
      const avgOverBest = Math.max(
        0,
        skillSummaries.average.expectedStrokes - bestStrokes
      );
      const avgOob = skillSummaries.average.oobRate;
      const begFail = 1 - skillSummaries.beginner.completionRate;
      const strokeBase = clamp((bestStrokes - 1) * 1.1, 0, 3.2);
      difficultyScore = Number(
        clamp(
          1.2 +
            strokeBase +
            avgOverBest * 1.45 +
            avgOob * 2.6 +
            begFail * 2.4 +
            (sim.hasMovingObstacles ? 0.5 : 0),
          1,
          10
        ).toFixed(1)
      );
    }
    const difficultyLabel = difficultyLabelFromScore(difficultyScore, solvable);

    // Accessibility Score (0..100): how forgiving & non-frustrating the hole is for beginners
    let accessibilityScore = 0;
    if (solvable) {
      const beg = skillSummaries.beginner;
      const overParPenalty = clamp(
        (beg.p90Strokes - suggestedPar - 1.5) / 4.5,
        0,
        1
      );
      accessibilityScore = Math.round(
        clamp(
          beg.completionRate * 50 +
            (1 - clamp(beg.oobRate, 0, 1)) * 32 +
            (1 - overParPenalty) * 18,
          0,
          100
        )
      );
    }

    // Risk vs Reward Score (0..100)
    let riskRewardScore = 0;
    let strongRiskReward = false;
    let shortcutFound = false;
    if (solvable) {
      const fastest = [...routes].sort((a, b) => a.strokes - b.strokes)[0];
      const safest = [...routes].sort(
        (a, b) =>
          a.robustness.beginner.oobRate - b.robustness.beginner.oobRate ||
          a.robustness.beginner.expectedStrokes -
            b.robustness.beginner.expectedStrokes
      )[0];

      const routeDiversityBonus = Math.min(35, (routes.length - 1) * 16);
      const strokeSaving = Math.max(0, safest.strokes - fastest.strokes);
      const proSaving = Math.max(
        0,
        safest.robustness.pro.expectedStrokes -
          fastest.robustness.pro.expectedStrokes
      );
      const riskSpread = Math.max(
        0,
        fastest.robustness.average.oobRate - safest.robustness.average.oobRate
      );
      const skillGradient = clamp(
        (skillSummaries.average.expectedStrokes -
          skillSummaries.pro.expectedStrokes) *
          18,
        0,
        28
      );
      const bankOrJumpInterest = routes.some(
        (r) => r.bounces >= 1 || r.usedJump
      )
        ? 15
        : 0;

      if (
        routes.length >= 2 &&
        (strokeSaving >= 1 || proSaving >= 0.45) &&
        riskSpread >= 0.1
      ) {
        strongRiskReward = true;
      }
      if (fastest.usedJump && safest !== fastest && strokeSaving >= 1) {
        shortcutFound = true;
      }

      riskRewardScore = Math.round(
        clamp(
          15 +
            routeDiversityBonus +
            Math.min(28, (strokeSaving * 18 + proSaving * 14)) +
            Math.min(22, riskSpread * 55) +
            skillGradient +
            bankOrJumpInterest,
          0,
          100
        )
      );
    }

    // Fun / Design Quality Score (0..100)
    let funScore = 0;
    if (solvable && bestStrokes !== null) {
      const trivialPenalty =
        skillSummaries.average.aceRate > 0.55
          ? 24
          : skillSummaries.average.aceRate > 0.35
            ? 10
            : 0;
      const unsettledPenalty = Math.min(25, sim.unsettledCount * 2.5);
      // Sweet spot difficulty around 3.0..6.5 gets highest pacing score
      const pacingScore =
        100 - Math.min(60, Math.abs(difficultyScore - 4.5) * 11);
      funScore = Math.round(
        clamp(
          accessibilityScore * 0.34 +
            riskRewardScore * 0.38 +
            pacingScore * 0.28 -
            trivialPenalty -
            unsettledPenalty,
          0,
          100
        )
      );
    }

    // Actionable Design Diagnostics
    const diagnostics: AiHoleDiagnostic[] = [];
    if (!solvable) {
      diagnostics.push({
        severity: 'error',
        code: 'UNREACHABLE_CUP',
        message:
          'No valid tee-to-cup path was found within the stroke budget. Check for blocked corridors, missing bridges, or overly steep slopes.',
      });
    } else {
      if (Math.abs(suggestedPar - authoredPar) >= 1) {
        diagnostics.push({
          severity: Math.abs(suggestedPar - authoredPar) >= 2 ? 'warning' : 'info',
          code: 'PAR_MISMATCH',
          message: `Authored par is ${authoredPar}, but Average simulated play suggests par ${suggestedPar} (Pro avg ${skillSummaries.pro.expectedStrokes}, Average avg ${skillSummaries.average.expectedStrokes}).`,
        });
      }
      if (
        skillSummaries.beginner.completionRate < 0.75 ||
        skillSummaries.beginner.oobRate > 0.5
      ) {
        diagnostics.push({
          severity: 'warning',
          code: 'NO_SAFE_ROUTE',
          message: `Even on the safest discovered line, Beginner play had ${Math.round(skillSummaries.beginner.oobRate * 100)}% OOB rate and ${Math.round(skillSummaries.beginner.completionRate * 100)}% completion. Consider widening the safe corridor or adding a guard rail.`,
        });
      } else if (
        skillSummaries.beginner.avgOobCount >= 1.1 ||
        skillSummaries.beginner.p90Strokes >= suggestedPar + 4
      ) {
        diagnostics.push({
          severity: 'warning',
          code: 'HIGH_BEGINNER_FRUSTRATION',
          message: `Beginner P90 strokes (${skillSummaries.beginner.p90Strokes}) / avg OOBs (${skillSummaries.beginner.avgOobCount}) indicate potential frustration spikes.`,
        });
      }
      if (skillSummaries.average.aceRate >= 0.45) {
        diagnostics.push({
          severity: 'info',
          code: 'EASY_ACE',
          message: `Average players sink a hole-in-one ${Math.round(skillSummaries.average.aceRate * 100)}% of the time — consider adding an obstacle, angle, or slope if this isn't meant as an intro hole.`,
        });
      }
      if (strongRiskReward) {
        diagnostics.push({
          severity: 'info',
          code: 'STRONG_RISK_REWARD',
          message: `Great risk/reward tradeoff: ${routes.length} distinct routes found with a faster high-skill line vs. a safer forgiving alternative.`,
        });
      }
      if (shortcutFound) {
        diagnostics.push({
          severity: 'info',
          code: 'SHORTCUT_FOUND',
          message:
            'Discovered an airborne jump/shortcut line that saves strokes over the standard fairway route — verify whether this skip is intended.',
        });
      }
      if (routes.length === 1 && authoredPar >= 3) {
        diagnostics.push({
          severity: 'info',
          code: 'SINGLE_LINE_ONLY',
          message:
            'Only one distinct corridor was found on this par-3+ hole; adding a bank-shot angle, split lane, or risk/reward shortcut could increase replayability.',
        });
      }
    }

    if (sim.unsettledCount >= 5) {
      diagnostics.push({
        severity: 'warning',
        code: 'UNSETTLING_SLOPE',
        message: `${sim.unsettledCount} simulated shots timed out without settling — check for endless steep slopes, oscillating crevices, or boost loops.`,
      });
    }

    const elapsedMs = Math.round(
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0
    );

    const oobHotspots = clusterSpatialHotspots(
      oobSamples,
      Math.max(1, totalMonteCarloAttempts),
      0.95,
      6,
      2
    );
    const restHotspots = clusterSpatialHotspots(
      restSamples,
      Math.max(1, restSamples.length),
      0.85,
      6,
      3
    );

    return {
      holeIndex,
      holeId: holeDef.id,
      holeName: holeDef.name,
      authoredPar,
      solvable,
      bestStrokes,
      suggestedPar,
      difficultyScore,
      difficultyLabel,
      funScore,
      riskRewardScore,
      accessibilityScore,
      skillSummaries,
      routes,
      oobHotspots,
      restHotspots,
      diagnostics,
      stats: {
        simulationsRun: sim.simulationsRun,
        elapsedMs,
        hasMovingObstacles: sim.hasMovingObstacles,
        teeToCupDirectDist,
        teeToCupGeodesicDist,
        unsettledCount: sim.unsettledCount,
      },
    };
  } finally {
    if (ownedCompiled) {
      sim.dispose();
    }
  }
}

/**
 * Analyzes all holes of a course sequentially (in single-threaded environments
 * like a browser Web Worker or Jest tests). The CLI tool parallelizes across
 * holes using Node `worker_threads`.
 */
export function analyzeCourse(
  course: CourseDefinition,
  options: AiAnalyzerOptions = {}
): AiCourseAnalysis {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const holes: AiHoleAnalysis[] = [];
  for (let i = 0; i < course.holes.length; i++) {
    holes.push(
      analyzeHole(course, i, {
        ...options,
        onProgress: options.onProgress
          ? (frac, stage) =>
              options.onProgress!(
                (i + frac) / Math.max(1, course.holes.length),
                `Hole ${i + 1}/${course.holes.length}: ${stage}`
              )
          : undefined,
      })
    );
  }
  return summarizeCourseAnalysis(course, holes, t0);
}

/** Aggregates per-hole analyses (from sequential or multi-worker runs) into a course report. */
export function summarizeCourseAnalysis(
  course: CourseDefinition,
  holes: AiHoleAnalysis[],
  startTimeMs: number
): AiCourseAnalysis {
  const totalAuthoredPar = holes.reduce((s, h) => s + h.authoredPar, 0);
  const totalSuggestedPar = holes.reduce((s, h) => s + h.suggestedPar, 0);
  const solvableHoles = holes.filter((h) => h.solvable).length;
  const averageDifficulty = Number(
    (
      holes.reduce((s, h) => s + h.difficultyScore, 0) /
      Math.max(1, holes.length)
    ).toFixed(1)
  );
  const averageFunScore = Math.round(
    holes.reduce((s, h) => s + h.funScore, 0) / Math.max(1, holes.length)
  );
  const elapsedMs = Math.round(
    (typeof performance !== 'undefined' ? performance.now() : Date.now()) -
      startTimeMs
  );

  return {
    courseId: course.id,
    courseName: course.name,
    totalAuthoredPar,
    totalSuggestedPar,
    averageDifficulty,
    averageFunScore,
    solvableHoles,
    totalHoles: holes.length,
    holes,
    elapsedMs,
  };
}
