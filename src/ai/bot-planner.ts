import type { Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import {
  clusterDiscoveredSolutions,
  evaluateRouteForSkill,
} from './analyzer.ts';
import type { BotSkillTier } from './bot-roster.ts';
import {
  AI_MAX_CLUB_SPEED,
  AI_MIN_CLUB_SPEED,
  HoleSimulator,
} from './simulator.ts';
import {
  createSeededRng,
  discoverHoleSolutionsStepwise,
  discoverLocalSolutionsStepwise,
  indexSolutionPath,
  solveRecoveryShotWithOutcome,
  solveRouteRejoinShot,
  type DiscoveredSolution,
  type IndexedRoutePath,
} from './solver.ts';
import {
  AI_SKILL_PROFILES,
  type AiShotSpec,
  type AiSkillEvaluation,
} from './types.ts';

export interface BotPreparedHoleInfo {
  holeKey: string;
  routeCount: number;
  hasMovingObstacles: boolean;
  obstaclePeriodSec: number;
}

export interface BotPlanShotParams {
  holeKey: string;
  skill: BotSkillTier;
  position: Vec3Tuple;
  ridingOwnerId: string | null;
  obstacleTimeSec: number;
  strokeIndex: number;
  seed: number;
}

export interface FastBotShotPlanResult {
  shot: AiShotSpec;
  needsLocalDiscovery: boolean;
  /** True when `shot` already sinks or makes solid non-OOB forward progress (no reset needed if local discovery times out). */
  hasViableFallback: boolean;
  /** True when `shot` is a route-rejoin putt landing cleanly on a known route. */
  rejoinedRoute: boolean;
  /** Estimated total strokes to cup via the route-rejoin fallback, if applicable. */
  rejoinEstimatedStrokes?: number;
  bucketKey: string;
  fallbackBaseShot: AiShotSpec;
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

interface CachedLocalRoute {
  origin: Vec3Tuple;
  ridingOwnerId: string | null;
  solution: DiscoveredSolution;
}

interface PendingLocalSolve {
  origin: Vec3Tuple;
  ridingOwnerId: string | null;
  gen: Generator<void, DiscoveredSolution[], void>;
}

interface CachedHolePlan {
  holeKey: string;
  sim: HoleSimulator;
  routes: DiscoveredSolution[];
  routeBySkill: Record<BotSkillTier, DiscoveredSolution | null>;
  rankedRoutesBySkill: Record<BotSkillTier, DiscoveredSolution[]>;
  routeOobRateBySkill: Map<DiscoveredSolution, Record<BotSkillTier, number>>;
  routesSolved: boolean;
  solverGen: Generator<void, DiscoveredSolution[], void> | null;
  evalGen: Generator<void, void, void> | null;
  localRoutes: CachedLocalRoute[];
  localBucketsAttempted: Set<string>;
  pendingLocalSolves: Map<string, PendingLocalSolve>;
  indexedRouteCache: WeakMap<DiscoveredSolution, IndexedRoutePath>;
}

const MAX_CACHED_HOLES = 2; // Active hole + pre-warmed next hole
const MAX_CACHED_LOCAL_ROUTES = 24; // Shared off-route escape cache per hole
const BOT_ROUTE_EVAL_ROLLOUTS = 6;
const BOT_SKILL_TIERS: readonly BotSkillTier[] = ['pro', 'average', 'beginner'];

const SKILL_ROUTE_RISK_WEIGHTS: Record<
  BotSkillTier,
  { oobWeight: number; failWeight: number }
> = {
  pro: { oobWeight: 0.35, failWeight: 1.5 },
  average: { oobWeight: 0.9, failWeight: 2.5 },
  beginner: { oobWeight: 1.6, failWeight: 3.5 },
};

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

/**
 * Computes a risk-adjusted expected-stroke cost for choosing a candidate route
 * under a bot skill tier's noisy Monte Carlo evaluation. Lower is better.
 */
export function scoreBotRouteForSkill(
  ev: AiSkillEvaluation,
  skill: BotSkillTier
): number {
  const { oobWeight, failWeight } = SKILL_ROUTE_RISK_WEIGHTS[skill];
  return (
    ev.expectedStrokes +
    ev.oobRate * oobWeight +
    (1 - ev.completionRate) * failWeight
  );
}

/**
 * Ranks candidate solutions best-to-worst for a bot skill tier using risk-adjusted
 * expected strokes, avoiding suicidal low-stroke lines when a reliable +1-stroke
 * layup produces better risk-adjusted expected score.
 */
export function rankRiskAwareBotRoutes(
  routes: readonly DiscoveredSolution[],
  evalsByRoute: readonly Record<BotSkillTier, AiSkillEvaluation>[],
  skill: BotSkillTier
): DiscoveredSolution[] {
  if (routes.length <= 1) return [...routes];
  const indices = routes.map((_, idx) => idx);
  indices.sort((ai, bi) => {
    const aEv = evalsByRoute[ai]?.[skill];
    const bEv = evalsByRoute[bi]?.[skill];
    const aScore = aEv
      ? scoreBotRouteForSkill(aEv, skill)
      : Number.POSITIVE_INFINITY;
    const bScore = bEv
      ? scoreBotRouteForSkill(bEv, skill)
      : Number.POSITIVE_INFINITY;
    if (Math.abs(aScore - bScore) > 1e-6) return aScore - bScore;
    if (aEv && bEv && Math.abs(aEv.oobRate - bEv.oobRate) > 1e-6) {
      return aEv.oobRate - bEv.oobRate;
    }
    if (routes[ai].bounces !== routes[bi].bounces) {
      return routes[ai].bounces - routes[bi].bounces;
    }
    return routes[ai].strokes - routes[bi].strokes;
  });
  return indices.map((i) => routes[i]);
}

/**
 * Picks the preferred route for a bot skill tier from candidate solutions and
 * their per-tier noisy rollout evaluations, avoiding suicidal low-stroke lines
 * when a reliable +1-stroke layup produces better risk-adjusted expected score.
 */
export function pickRiskAwareBotRoute(
  routes: readonly DiscoveredSolution[],
  evalsByRoute: readonly Record<BotSkillTier, AiSkillEvaluation>[],
  skill: BotSkillTier
): DiscoveredSolution | null {
  return rankRiskAwareBotRoutes(routes, evalsByRoute, skill)[0] ?? null;
}

function makeLocalBucketKey(
  pos: Vec3Tuple,
  ridingOwnerId: string | null
): string {
  return `${Math.round(pos[0] / 0.65)},${Math.round(pos[1] / 0.5)},${Math.round(pos[2] / 0.65)}|${ridingOwnerId ?? ''}`;
}

/**
 * Headless per-hole AI bot planner that caches up to TWO `HoleSimulator`s
 * (current hole + pre-warmed next hole), shared discovered tee-to-cup routes,
 * and shared off-route local escape routes discovered on demand whenever a bot
 * gets knocked too far off the main routes to make greedy progress.
 */
export class BotHolePlanner {
  private activeHoleKey = '';
  private readonly cache = new Map<string, CachedHolePlan>();

  getPreparedHoleKey(): string {
    return this.activeHoleKey;
  }

  hasCachedHole(holeKey: string): boolean {
    return this.cache.has(holeKey);
  }

  isHoleSolved(holeKey: string): boolean {
    return this.cache.get(holeKey)?.routesSolved ?? false;
  }

  getCachedLocalRouteCount(holeKey: string): number {
    return this.cache.get(holeKey)?.localRoutes.length ?? 0;
  }

  getPreferredRoute(
    holeKey: string,
    skill: BotSkillTier
  ): DiscoveredSolution | null {
    return this.cache.get(holeKey)?.routeBySkill[skill] ?? null;
  }

  private evictIfNeeded(keepKey: string): void {
    while (this.cache.size > MAX_CACHED_HOLES) {
      let evictKey: string | null = null;
      for (const k of this.cache.keys()) {
        if (k !== keepKey && k !== this.activeHoleKey) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) {
        for (const k of this.cache.keys()) {
          if (k !== keepKey) {
            evictKey = k;
            break;
          }
        }
      }
      if (!evictKey) break;
      const victim = this.cache.get(evictKey);
      if (victim) {
        victim.sim.compiled.dispose();
        this.cache.delete(evictKey);
      }
    }
  }

  private *createRouteEvalGenerator(
    entry: CachedHolePlan,
    raw: DiscoveredSolution[],
    sliceMs = 25
  ): Generator<void, void, void> {
    let sliceStart = nowMs();
    const clustered = clusterDiscoveredSolutions(
      raw,
      4,
      entry.sim.geodesic,
      entry.sim
    );

    // Immediately populate routes + quick initial heuristic so any mid-eval
    // planShot query already has valid cached paths to draw from.
    const fallbackPro = clustered[0] ?? null;
    const nonJump = clustered.filter((r) => !r.usedJump);
    const fallbackAvg =
      nonJump.find((r) => fallbackPro && r.strokes <= fallbackPro.strokes + 1) ??
      fallbackPro;
    const fallbackBeg =
      nonJump
        .slice()
        .sort((a, b) => a.bounces - b.bounces || a.strokes - b.strokes)[0] ??
      fallbackAvg;

    entry.routes = clustered;
    const orderWithFirst = (
      first: DiscoveredSolution | null
    ): DiscoveredSolution[] =>
      first
        ? [first, ...clustered.filter((r) => r !== first)]
        : [...clustered];
    entry.routeBySkill = {
      pro: fallbackPro,
      average: fallbackAvg,
      beginner: fallbackBeg,
    };
    entry.rankedRoutesBySkill = {
      pro: orderWithFirst(fallbackPro),
      average: orderWithFirst(fallbackAvg),
      beginner: orderWithFirst(fallbackBeg),
    };
    entry.routeOobRateBySkill.clear();

    if (clustered.length <= 1) {
      entry.routesSolved = true;
      entry.evalGen = null;
      return;
    }

    if (sliceMs > 0 && nowMs() - sliceStart >= sliceMs) {
      yield;
      sliceStart = nowMs();
    }

    // Score each candidate route under each skill tier's actual aim/speed/timing
    // noise using Common Random Numbers, yielding every ~sliceMs so live shot
    // queries never stall.
    const evalsByRoute: Array<Record<BotSkillTier, AiSkillEvaluation>> = [];
    const authoredPar = entry.sim.holeDef.par;

    for (let i = 0; i < clustered.length; i++) {
      const sol = clustered[i];
      const routeSeed = 1337 + (i + 1) * 104729;
      const tierEvals = {} as Record<BotSkillTier, AiSkillEvaluation>;
      for (let t = 0; t < BOT_SKILL_TIERS.length; t++) {
        const tier = BOT_SKILL_TIERS[t];
        tierEvals[tier] = evaluateRouteForSkill(
          entry.sim,
          sol,
          AI_SKILL_PROFILES[tier],
          BOT_ROUTE_EVAL_ROLLOUTS,
          authoredPar,
          createSeededRng(routeSeed)
        );
        if (sliceMs > 0 && nowMs() - sliceStart >= sliceMs) {
          yield;
          sliceStart = nowMs();
        }
      }
      evalsByRoute.push(tierEvals);
      entry.routeOobRateBySkill.set(sol, {
        pro: tierEvals.pro.oobRate,
        average: tierEvals.average.oobRate,
        beginner: tierEvals.beginner.oobRate,
      });
    }

    entry.rankedRoutesBySkill = {
      pro: rankRiskAwareBotRoutes(clustered, evalsByRoute, 'pro'),
      average: rankRiskAwareBotRoutes(clustered, evalsByRoute, 'average'),
      beginner: rankRiskAwareBotRoutes(clustered, evalsByRoute, 'beginner'),
    };
    entry.routeBySkill = {
      pro: entry.rankedRoutesBySkill.pro[0] ?? null,
      average: entry.rankedRoutesBySkill.average[0] ?? null,
      beginner: entry.rankedRoutesBySkill.beginner[0] ?? null,
    };
    entry.routesSolved = true;
    entry.evalGen = null;
  }

  /**
   * Stage 1 (fast, non-blocking): compiles the hole's `HoleSimulator` (BVH +
   * geodesic field) and prepares a resumable route-discovery generator so bots
   * can begin playing immediately without stalling while route discovery runs
   * in background time slices.
   */
  initHoleFast(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number,
    isPrewarm = false,
    maxComputeMs?: number
  ): BotPreparedHoleInfo {
    if (!isPrewarm) {
      this.activeHoleKey = holeKey;
    }
    const existing = this.cache.get(holeKey);
    if (existing) {
      // Refresh LRU insertion order
      this.cache.delete(holeKey);
      this.cache.set(holeKey, existing);
      return {
        holeKey,
        routeCount: existing.routes.length,
        hasMovingObstacles: existing.sim.hasMovingObstacles,
        obstaclePeriodSec: existing.sim.obstaclePeriodSec,
      };
    }

    const sim = new HoleSimulator(course, holeIndex);
    const entry: CachedHolePlan = {
      holeKey,
      sim,
      routes: [],
      routeBySkill: { pro: null, average: null, beginner: null },
      rankedRoutesBySkill: { pro: [], average: [], beginner: [] },
      routeOobRateBySkill: new Map(),
      routesSolved: false,
      solverGen: discoverHoleSolutionsStepwise(
        sim,
        'fast',
        undefined,
        25,
        maxComputeMs
      ),
      evalGen: null,
      localRoutes: [],
      localBucketsAttempted: new Set<string>(),
      pendingLocalSolves: new Map<string, PendingLocalSolve>(),
      indexedRouteCache: new WeakMap<DiscoveredSolution, IndexedRoutePath>(),
    };
    this.cache.set(holeKey, entry);
    this.evictIfNeeded(holeKey);

    return {
      holeKey,
      routeCount: 0,
      hasMovingObstacles: sim.hasMovingObstacles,
      obstaclePeriodSec: sim.obstaclePeriodSec,
    };
  }

  /**
   * Advances background route discovery and risk-aware route evaluation for
   * `holeKey` by a single ~25 ms slice. Returns `true` once route selection is
   * complete (or if `holeKey` is missing).
   */
  stepPendingSolve(holeKey: string): boolean {
    const entry = this.cache.get(holeKey);
    if (!entry || entry.routesSolved) {
      return true;
    }
    if (entry.solverGen) {
      const step = entry.solverGen.next();
      if (!step.done) {
        return false;
      }
      entry.solverGen = null;
      entry.evalGen = this.createRouteEvalGenerator(entry, step.value, 25);
      return false;
    }
    if (entry.evalGen) {
      const evalStep = entry.evalGen.next();
      if (evalStep.done) {
        entry.evalGen = null;
        entry.routesSolved = true;
        return true;
      }
      return false;
    }
    entry.routesSolved = true;
    return true;
  }

  /**
   * Synchronous full preparation (Stage 1 + route discovery + risk-aware route
   * evaluation to completion). Reuses any already-cached / pre-warmed hole.
   */
  prepareHole(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number
  ): BotPreparedHoleInfo {
    this.initHoleFast(holeKey, course, holeIndex, false);
    const entry = this.cache.get(holeKey)!;
    while (!entry.routesSolved) {
      if (this.stepPendingSolve(holeKey)) break;
    }
    return {
      holeKey,
      routeCount: entry.routes.length,
      hasMovingObstacles: entry.sim.hasMovingObstacles,
      obstaclePeriodSec: entry.sim.obstaclePeriodSec,
    };
  }

  private applySkillNoise(
    sim: HoleSimulator,
    baseShot: AiShotSpec,
    params: BotPlanShotParams
  ): AiShotSpec {
    const profile = AI_SKILL_PROFILES[params.skill];
    const rng = createSeededRng(params.seed >>> 0);
    const aimSigmaRad = (profile.aimSigmaDeg * Math.PI) / 180;
    const noisyYaw =
      baseShot.aimYawRad + sampleStandardNormal(rng) * aimSigmaRad;
    const noisySpeed = Math.max(
      AI_MIN_CLUB_SPEED,
      Math.min(
        AI_MAX_CLUB_SPEED,
        baseShot.clubSpeed *
          (1 + sampleStandardNormal(rng) * profile.speedSigmaRel)
      )
    );
    const needsTiming = Boolean(baseShot.needsTiming && sim.hasMovingObstacles);
    const noisyRelease = needsTiming
      ? Math.max(
          0,
          baseShot.releaseTimeSec +
            sampleStandardNormal(rng) * profile.timingSigmaSec
        )
      : params.obstacleTimeSec;

    return {
      aimYawRad: noisyYaw,
      clubSpeed: noisySpeed,
      releaseTimeSec: noisyRelease,
      needsTiming,
      ...(needsTiming && baseShot.timingPeriodSec
        ? { timingPeriodSec: baseShot.timingPeriodSec }
        : {}),
    };
  }

  /**
   * Verifies that a cached route shot actually stays in bounds and makes
   * meaningful progress from the bot's real ball position (not just the
   * planned lie). For offset lies (> 4 cm away from the planned start), also
   * rejects knife-edge shots whose ±1° aim perturbations immediately go OOB.
   */
  private verifyCachedShot(
    sim: HoleSimulator,
    params: BotPlanShotParams,
    shot: AiShotSpec,
    distToPlanned: number,
    isFinalCupShot: boolean,
    targetHint?: Vec3Tuple
  ): boolean {
    const simShot: AiShotSpec = {
      aimYawRad: shot.aimYawRad,
      clubSpeed: shot.clubSpeed,
      releaseTimeSec:
        shot.needsTiming && sim.hasMovingObstacles
          ? shot.releaseTimeSec
          : params.obstacleTimeSec,
    };
    const startGeo = sim.geodesic.sampleDistance(params.position);
    const out = sim.simulateShot(
      params.position,
      simShot,
      { simHz: 120, recordTrail: false, maxDurationSec: 18.0 },
      params.ridingOwnerId
    );
    if (out.wentOob && out.oobReason !== 'timeout') return false;
    // If reusing a final cup-sinking putt from an offset lie (> 1.5 cm), it must
    // actually sink — otherwise let recovery re-aim straight into the cup!
    if (isFinalCupShot && distToPlanned > 0.015 && !out.sunk) {
      return false;
    }
    if (!out.sunk) {
      const progress = startGeo - out.endGeodesicDist;
      const startDistToTarget = targetHint
        ? Math.hypot(
            params.position[0] - targetHint[0],
            params.position[1] - targetHint[1],
            params.position[2] - targetHint[2]
          )
        : Number.POSITIVE_INFINITY;
      const distToTarget = targetHint
        ? Math.hypot(
            out.endPos[0] - targetHint[0],
            out.endPos[1] - targetHint[1],
            out.endPos[2] - targetHint[2]
          )
        : Number.POSITIVE_INFINITY;
      const reachedCloserToTarget =
        distToTarget <= 0.65 &&
        distToTarget < startDistToTarget - 0.08 &&
        out.endGeodesicDist <= startGeo + 0.05;
      if (progress < 0.12 && !reachedCloserToTarget) {
        return false;
      }
    }
    if (distToPlanned > 0.04) {
      const epsRad = (1.0 * Math.PI) / 180;
      for (const dir of [-1, 1] as const) {
        const probe = sim.simulateShot(
          params.position,
          {
            ...simShot,
            aimYawRad: simShot.aimYawRad + dir * epsRad,
          },
          { simHz: 120, recordTrail: false, maxDurationSec: 16.0 },
          params.ridingOwnerId
        );
        if (probe.wentOob && probe.oobReason !== 'timeout') return false;
      }
    }
    return true;
  }

  /**
   * Searches the bot's risk-ranked tee routes and shared cached off-route local
   * escape routes across all stroke steps, verifying that the matched shot
   * actually succeeds from `params.position` instead of blindly firing a stale
   * or guaranteed-OOB cached line. When retrying from the tee after a prior OOB
   * (`strokeIndex >= 2`), automatically adapts to a lower-OOB route if available.
   */
  private findMatchingCachedShot(
    entry: CachedHolePlan,
    params: BotPlanShotParams
  ): { baseShot: AiShotSpec | null; targetHint?: Vec3Tuple } {
    const sim = entry.sim;
    const directDist = sim.geodesic.sampleDirectDistance(params.position);
    const cupPos = sim.geodesic.getNearestCupPosition(params.position);
    const cupHasLos = !sim.geodesic.isSegmentBlockedByWall(
      params.position[0],
      params.position[1],
      params.position[2],
      cupPos[0],
      cupPos[1],
      cupPos[2]
    );
    const maxMatchDist =
      params.strokeIndex === 0
        ? 0.45
        : !cupHasLos || directDist > 2.0
          ? 0.48
          : Math.min(0.04, directDist * 0.12);

    const rankedBase =
      entry.rankedRoutesBySkill[params.skill].length > 0
        ? entry.rankedRoutesBySkill[params.skill]
        : entry.routes;
    let targetHint: Vec3Tuple | undefined;

    // Detect if the bot is back near the tee after going OOB on an earlier try:
    // if so, prefer strictly safer (lower-OOB) routes first so it adapts instead
    // of repeating a risky opening line.
    const distToTee = Math.hypot(
      params.position[0] - sim.teeBallPos[0],
      params.position[1] - sim.teeBallPos[1],
      params.position[2] - sim.teeBallPos[2]
    );
    const isTeeOobRetry =
      !params.ridingOwnerId && params.strokeIndex >= 2 && distToTee < 0.45;
    let orderedTeeRoutes = rankedBase;
    if (isTeeOobRetry && rankedBase.length > 1) {
      const primaryOob =
        entry.routeOobRateBySkill.get(rankedBase[0])?.[params.skill] ?? 0;
      const hasSaferAlt = rankedBase.some(
        (r, idx) =>
          idx > 0 &&
          (entry.routeOobRateBySkill.get(r)?.[params.skill] ?? primaryOob) <
            primaryOob - 0.08
      );
      if (hasSaferAlt) {
        orderedTeeRoutes = [...rankedBase].sort((a, b) => {
          const ao = entry.routeOobRateBySkill.get(a)?.[params.skill] ?? 0;
          const bo = entry.routeOobRateBySkill.get(b)?.[params.skill] ?? 0;
          if (Math.abs(ao - bo) > 1e-6) return ao - bo;
          return rankedBase.indexOf(a) - rankedBase.indexOf(b);
        });
      }
    }

    const matchBestStepInRoute = (
      route: DiscoveredSolution,
      originRidingOwnerId: string | null
    ): {
      shot: AiShotSpec;
      dist: number;
      target?: Vec3Tuple;
      stepIdx: number;
    } | null => {
      if (route.shots.length === 0) return null;
      // Check exact strokeIndex first when in range & valid
      if (
        params.strokeIndex < route.shots.length &&
        (params.strokeIndex > 0
          ? !params.ridingOwnerId
          : originRidingOwnerId === params.ridingOwnerId)
      ) {
        const seg = route.segments[params.strokeIndex];
        const plannedStart = seg && seg.length > 0 ? seg[0] : sim.teeBallPos;
        const target = seg && seg.length > 0 ? seg[seg.length - 1] : undefined;
        if (Math.abs(params.position[1] - plannedStart[1]) <= 0.28) {
          const d = Math.hypot(
            params.position[0] - plannedStart[0],
            params.position[1] - plannedStart[1],
            params.position[2] - plannedStart[2]
          );
          if (d < maxMatchDist) {
            return {
              shot: { ...route.shots[params.strokeIndex] },
              dist: d,
              target,
              stepIdx: params.strokeIndex,
            };
          }
        }
      }
      // Otherwise scan all steps on this route (handles OOB resets where
      // strokeIndex incremented past step index k!)
      let bestMatch: {
        shot: AiShotSpec;
        dist: number;
        target?: Vec3Tuple;
        stepIdx: number;
      } | null = null;
      for (let k = 0; k < route.shots.length; k++) {
        if (k === 0 && originRidingOwnerId !== params.ridingOwnerId) continue;
        if (k > 0 && params.ridingOwnerId) continue;
        const seg = route.segments[k];
        if (!seg || seg.length === 0) continue;
        const start = seg[0];
        if (Math.abs(params.position[1] - start[1]) > 0.28) continue;
        const d = Math.hypot(
          params.position[0] - start[0],
          params.position[1] - start[1],
          params.position[2] - start[2]
        );
        if (d >= maxMatchDist) continue;
        if (
          !bestMatch ||
          d < bestMatch.dist - 0.05 ||
          (Math.abs(d - bestMatch.dist) <= 0.05 && k > bestMatch.stepIdx)
        ) {
          bestMatch = {
            shot: { ...route.shots[k] },
            dist: d,
            target: seg[seg.length - 1],
            stepIdx: k,
          };
        }
      }
      return bestMatch;
    };

    // 1. Check preferred (risk-selected, or safest on tee OOB retry) route first!
    const primaryRoute = orderedTeeRoutes[0];
    if (primaryRoute) {
      const m = matchBestStepInRoute(primaryRoute, null);
      if (m) {
        targetHint = m.target;
        const isFinal = m.stepIdx === primaryRoute.shots.length - 1;
        if (
          this.verifyCachedShot(sim, params, m.shot, m.dist, isFinal, m.target)
        ) {
          return { baseShot: m.shot, targetHint };
        }
      }
    }

    // 2. Check cached off-route local escape routes (discovered from nearby spots)
    let bestLocal: {
      shot: AiShotSpec;
      dist: number;
      target?: Vec3Tuple;
      remaining: number;
    } | null = null;
    for (let i = 0; i < entry.localRoutes.length; i++) {
      const lr = entry.localRoutes[i];
      const m = matchBestStepInRoute(lr.solution, lr.ridingOwnerId);
      if (!m) continue;
      const remaining = lr.solution.shots.length - m.stepIdx;
      const isFinal = m.stepIdx === lr.solution.shots.length - 1;
      if (
        !bestLocal ||
        remaining < bestLocal.remaining ||
        (remaining === bestLocal.remaining && m.dist < bestLocal.dist)
      ) {
        if (
          this.verifyCachedShot(sim, params, m.shot, m.dist, isFinal, m.target)
        ) {
          bestLocal = {
            shot: m.shot,
            dist: m.dist,
            target: m.target,
            remaining,
          };
        }
      }
    }
    if (bestLocal) {
      return { baseShot: bestLocal.shot, targetHint: bestLocal.target ?? targetHint };
    }

    // 3. Check remaining risk-ranked tee routes in order (never jumping over a
    //    safer preferred route to a riskier high-OOB shortcut on an OOB retry!)
    for (let i = 1; i < orderedTeeRoutes.length; i++) {
      const route = orderedTeeRoutes[i];
      if (isTeeOobRetry) {
        const oobRate =
          entry.routeOobRateBySkill.get(route)?.[params.skill] ?? 0;
        if (oobRate >= 0.45) continue;
      }
      const m = matchBestStepInRoute(route, null);
      if (!m) continue;
      if (!targetHint && m.target) {
        targetHint = m.target;
      }
      const isFinal = m.stepIdx === route.shots.length - 1;
      if (
        this.verifyCachedShot(sim, params, m.shot, m.dist, isFinal, m.target)
      ) {
        return { baseShot: m.shot, targetHint: m.target ?? targetHint };
      }
    }

    return { baseShot: null, targetHint };
  }

  private minDistanceToAnyCachedRoute(
    entry: CachedHolePlan,
    pos: Vec3Tuple
  ): number {
    let best = Number.POSITIVE_INFINITY;
    const checkRoute = (route: DiscoveredSolution): void => {
      for (let s = 0; s < route.segments.length; s++) {
        const seg = route.segments[s];
        const step = Math.max(1, Math.floor(seg.length / 12));
        for (let i = 0; i < seg.length; i += step) {
          const pt = seg[i];
          const d = Math.hypot(
            pos[0] - pt[0],
            pos[1] - pt[1],
            pos[2] - pt[2]
          );
          if (d < best) best = d;
        }
        if (seg.length > 0) {
          const last = seg[seg.length - 1];
          const d = Math.hypot(
            pos[0] - last[0],
            pos[1] - last[1],
            pos[2] - last[2]
          );
          if (d < best) best = d;
        }
      }
    };
    for (let i = 0; i < entry.routes.length; i++) {
      checkRoute(entry.routes[i]);
    }
    for (let i = 0; i < entry.localRoutes.length; i++) {
      checkRoute(entry.localRoutes[i].solution);
    }
    return best;
  }

  private getIndexedRoutesForSkill(
    entry: CachedHolePlan,
    skill: BotSkillTier
  ): IndexedRoutePath[] {
    const ordered: DiscoveredSolution[] =
      entry.rankedRoutesBySkill[skill].length > 0
        ? [...entry.rankedRoutesBySkill[skill]]
        : [...entry.routes];
    for (let i = 0; i < entry.localRoutes.length; i++) {
      ordered.push(entry.localRoutes[i].solution);
    }
    const result: IndexedRoutePath[] = [];
    for (let i = 0; i < ordered.length; i++) {
      const sol = ordered[i];
      if (!sol || sol.segments.length === 0) continue;
      let indexed = entry.indexedRouteCache.get(sol);
      if (!indexed) {
        indexed = indexSolutionPath(sol, 0.42);
        entry.indexedRouteCache.set(sol, indexed);
      }
      if (indexed.waypoints.length > 0) {
        result.push(indexed);
      }
    }
    return result;
  }

  /**
   * Fast shot planning step:
   * 1. Checks cached tee & local escape routes at exact stroke starts,
   * 2. Runs a fast route-rejoin & progress fallback (`solveRouteRejoinShot`) to
   *    get back onto and advance as far as possible along any known route,
   * 3. Runs a quick 1-stroke geodesic recovery solver (comparing against rejoin
   *    so direct sinks or cleaner short cup putts still win),
   * 4. Only flags `needsLocalDiscovery: true` when BOTH route-rejoin and
   *    1-stroke geodesic recovery fail to make solid progress (or the bot stays
   *    trapped far off all routes without rejoining).
   */
  tryPlanShotFast(params: BotPlanShotParams): FastBotShotPlanResult {
    const entry = this.cache.get(params.holeKey);
    const sim = entry?.sim ?? null;
    const bucketKey = makeLocalBucketKey(params.position, params.ridingOwnerId);
    if (!entry || !sim) {
      const fallback: AiShotSpec = {
        aimYawRad: 0,
        clubSpeed: 1.5,
        releaseTimeSec: params.obstacleTimeSec,
        needsTiming: false,
      };
      return {
        shot: fallback,
        needsLocalDiscovery: false,
        hasViableFallback: true,
        rejoinedRoute: false,
        bucketKey,
        fallbackBaseShot: fallback,
      };
    }

    const matched = this.findMatchingCachedShot(entry, params);
    if (matched.baseShot) {
      return {
        shot: this.applySkillNoise(sim, matched.baseShot, params),
        needsLocalDiscovery: false,
        hasViableFallback: true,
        rejoinedRoute: false,
        bucketKey,
        fallbackBaseShot: matched.baseShot,
      };
    }

    const cupPos = sim.geodesic.getNearestCupPosition(params.position);
    const directDist = sim.geodesic.sampleDirectDistance(params.position);
    const cupHasLos = !sim.geodesic.isSegmentBlockedByWall(
      params.position[0],
      params.position[1],
      params.position[2],
      cupPos[0],
      cupPos[1],
      cupPos[2]
    );

    // Try fast route-rejoin & route-advancement along known tee/local routes!
    // Skip rejoin only on very short, clear-LOS tap-ins right next to the cup
    // where direct geodesic recovery aims straight into the cup immediately.
    const indexedRoutes =
      cupHasLos && directDist < 1.35
        ? []
        : this.getIndexedRoutesForSkill(entry, params.skill);
    const rejoin =
      indexedRoutes.length > 0
        ? solveRouteRejoinShot(
            sim,
            params.position,
            params.ridingOwnerId,
            params.obstacleTimeSec,
            indexedRoutes,
            110
          )
        : null;

    if (rejoin?.outcome.sunk) {
      return {
        shot: this.applySkillNoise(sim, rejoin.shot, params),
        needsLocalDiscovery: false,
        hasViableFallback: true,
        rejoinedRoute: true,
        rejoinEstimatedStrokes: 1,
        bucketKey,
        fallbackBaseShot: rejoin.shot,
      };
    }

    // Run 1-stroke geodesic recovery (keep the full 180 ms budget if route-rejoin
    // didn't find solid progress, and use a tight 75 ms check if rejoin already won).
    const recovery = solveRecoveryShotWithOutcome(
      sim,
      params.position,
      params.ridingOwnerId,
      params.obstacleTimeSec,
      matched.targetHint,
      rejoin?.madeSolidProgress ? 75 : 180
    );

    let chosenShot = recovery.shot;
    let chosenSunk = Boolean(recovery.outcome?.sunk);
    let chosenMadeSolidProgress = recovery.madeSolidProgress;
    let rejoinedRoute = false;

    if (recovery.outcome?.sunk) {
      chosenShot = recovery.shot;
      chosenSunk = true;
      chosenMadeSolidProgress = true;
    } else if (rejoin && rejoin.madeSolidProgress && rejoin.landedOnRoute) {
      // Prefer geodesic recovery if it finishes right near the cup OR makes
      // significantly stronger geodesic progress than the rejoin shot.
      const recoveryClearlyBetter =
        recovery.madeSolidProgress &&
        recovery.outcome !== null &&
        !recovery.outcome.wentOob &&
        ((cupHasLos &&
          directDist < 4.0 &&
          recovery.outcome.endGeodesicDist <
            Math.min(0.55, rejoin.outcome.endGeodesicDist - 0.2)) ||
          recovery.outcome.endGeodesicDist <
            rejoin.outcome.endGeodesicDist - 0.85);
      if (!recoveryClearlyBetter) {
        chosenShot = rejoin.shot;
        chosenMadeSolidProgress = true;
        rejoinedRoute = true;
      }
    } else if (
      rejoin &&
      !rejoin.outcome.wentOob &&
      (!recovery.outcome || recovery.outcome.wentOob)
    ) {
      chosenShot = rejoin.shot;
      chosenMadeSolidProgress = rejoin.madeSolidProgress;
      rejoinedRoute = rejoin.madeSolidProgress && rejoin.landedOnRoute;
    }

    const farOffAllRoutes =
      entry.routesSolved &&
      !cupHasLos &&
      this.minDistanceToAnyCachedRoute(entry, params.position) > 1.8;

    const hasViableFallback = Boolean(chosenSunk || chosenMadeSolidProgress);
    // When genuinely far off all known routes (without clear LOS to the cup),
    // STILL allow time-bounded local route discovery to look for a better new
    // route — keeping the route-rejoin putt as a ready fallback if local search
    // times out or finds nothing better!
    const needsLocalDiscovery =
      !chosenSunk &&
      ((!chosenMadeSolidProgress && !rejoinedRoute) || farOffAllRoutes) &&
      (!entry.localBucketsAttempted.has(bucketKey) ||
        entry.pendingLocalSolves.has(bucketKey));

    const noisyShot = this.applySkillNoise(sim, chosenShot, params);
    // If we already exhausted local discovery for this bucket and still have no
    // viable forward putt from an off-tee lie, recommend resetting to the prior lie.
    if (!needsLocalDiscovery && !hasViableFallback && params.strokeIndex > 0) {
      noisyShot.recommendReset = true;
    }

    return {
      shot: noisyShot,
      needsLocalDiscovery,
      hasViableFallback,
      rejoinedRoute,
      ...(rejoinedRoute && rejoin?.estimatedTotalStrokes !== undefined
        ? { rejoinEstimatedStrokes: rejoin.estimatedTotalStrokes }
        : {}),
      bucketKey,
      fallbackBaseShot: chosenShot,
    };
  }

  /**
   * Starts (or joins an in-progress) time-sliced local route discovery from
   * `position` on `holeKey`.
   */
  startLocalDiscovery(
    holeKey: string,
    bucketKey: string,
    position: Vec3Tuple,
    ridingOwnerId: string | null,
    obstacleTimeSec: number,
    sliceMs = 25,
    maxWallMs = 750
  ): boolean {
    const entry = this.cache.get(holeKey);
    if (!entry) return false;
    if (entry.pendingLocalSolves.has(bucketKey)) return true;
    if (entry.localBucketsAttempted.has(bucketKey)) return false;

    const origin: Vec3Tuple = [position[0], position[1], position[2]];
    const gen = discoverLocalSolutionsStepwise(
      entry.sim,
      origin,
      ridingOwnerId,
      obstacleTimeSec,
      { sliceMs, maxStrokes: 4, maxWallMs }
    );
    entry.pendingLocalSolves.set(bucketKey, {
      origin,
      ridingOwnerId,
      gen,
    });
    return true;
  }

  /**
   * Decides whether a locally discovered off-route solution should replace a
   * fast fallback shot (such as a route-rejoin putt). When the fast path
   * already found a clean route-rejoin, only override it if local discovery
   * found a verified cup-sinking route with equal or fewer total strokes!
   */
  shouldPreferLocalSolution(
    fallback: {
      hasViableFallback: boolean;
      rejoinedRoute: boolean;
      rejoinEstimatedStrokes?: number;
    },
    localSol: DiscoveredSolution | null | undefined
  ): boolean {
    if (!localSol || localSol.shots.length === 0) return false;
    if (!fallback.hasViableFallback) return true;
    const reachedCup = localSol.reachedCup !== false;
    if (fallback.rejoinedRoute) {
      if (!reachedCup) return false;
      if (
        fallback.rejoinEstimatedStrokes !== undefined &&
        localSol.strokes > fallback.rejoinEstimatedStrokes
      ) {
        return false;
      }
      return true;
    }
    return reachedCup;
  }

  /**
   * Advances a single ~25 ms slice of local route discovery for `bucketKey`.
   * When complete, caches the best discovered route (if any) in `localRoutes`
   * so the current bot AND any other bot landing nearby reuse it immediately.
   */
  stepLocalDiscovery(
    holeKey: string,
    bucketKey: string
  ): {
    done: boolean;
    baseShot: AiShotSpec | null;
    solution?: DiscoveredSolution | null;
  } {
    const entry = this.cache.get(holeKey);
    if (!entry) return { done: true, baseShot: null, solution: null };
    const job = entry.pendingLocalSolves.get(bucketKey);
    if (!job) return { done: true, baseShot: null, solution: null };

    const step = job.gen.next();
    if (!step.done) {
      return { done: false, baseShot: null, solution: null };
    }

    entry.pendingLocalSolves.delete(bucketKey);
    entry.localBucketsAttempted.add(bucketKey);

    const sols = step.value;
    if (!sols || sols.length === 0) {
      return { done: true, baseShot: null, solution: null };
    }

    sols.sort((a, b) => a.strokes - b.strokes || a.bounces - b.bounces);
    const best = sols[0];
    if (best.shots.length === 0) {
      return { done: true, baseShot: null, solution: null };
    }

    entry.localRoutes.push({
      origin: job.origin,
      ridingOwnerId: job.ridingOwnerId,
      solution: best,
    });
    while (entry.localRoutes.length > MAX_CACHED_LOCAL_ROUTES) {
      entry.localRoutes.shift();
    }

    return { done: true, baseShot: { ...best.shots[0] }, solution: best };
  }

  /**
   * Applies skill-appropriate aim/speed/timing noise to a resolved base shot.
   */
  finalizeShotWithNoise(
    baseShot: AiShotSpec,
    params: BotPlanShotParams
  ): AiShotSpec {
    const entry = this.cache.get(params.holeKey);
    if (!entry) return baseShot;
    return this.applySkillNoise(entry.sim, baseShot, params);
  }

  /**
   * Synchronous shot query (runs local route discovery to completion if needed
   * and caches the discovered route for subsequent nearby queries).
   */
  planShot(params: BotPlanShotParams): AiShotSpec {
    const fast = this.tryPlanShotFast(params);
    if (!fast.needsLocalDiscovery) {
      return fast.shot;
    }

    const started = this.startLocalDiscovery(
      params.holeKey,
      fast.bucketKey,
      params.position,
      params.ridingOwnerId,
      params.obstacleTimeSec,
      0,
      1500
    );
    if (!started) {
      return fast.shot;
    }

    let baseShot: AiShotSpec | null = null;
    let discoveredSol: DiscoveredSolution | null = null;
    while (true) {
      const res = this.stepLocalDiscovery(params.holeKey, fast.bucketKey);
      if (res.done) {
        baseShot = res.baseShot;
        discoveredSol = res.solution ?? null;
        break;
      }
    }

    const useDiscovered =
      baseShot !== null && this.shouldPreferLocalSolution(fast, discoveredSol);
    const finalShot = this.finalizeShotWithNoise(
      useDiscovered && baseShot ? baseShot : fast.fallbackBaseShot,
      params
    );
    if (!useDiscovered && !fast.hasViableFallback && params.strokeIndex > 0) {
      finalShot.recommendReset = true;
    }
    return finalShot;
  }

  dispose(): void {
    for (const entry of this.cache.values()) {
      entry.sim.compiled.dispose();
    }
    this.cache.clear();
    this.activeHoleKey = '';
  }
}
