import type { Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import { clusterDiscoveredSolutions } from './analyzer.ts';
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
  solveRecoveryShotWithOutcome,
  type DiscoveredSolution,
} from './solver.ts';
import { AI_SKILL_PROFILES, type AiShotSpec } from './types.ts';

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
  routesSolved: boolean;
  solverGen: Generator<void, DiscoveredSolution[], void> | null;
  localRoutes: CachedLocalRoute[];
  localBucketsAttempted: Set<string>;
  pendingLocalSolves: Map<string, PendingLocalSolve>;
}

const MAX_CACHED_HOLES = 2; // Active hole + pre-warmed next hole
const MAX_CACHED_LOCAL_ROUTES = 24; // Shared off-route escape cache per hole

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

  private finalizeRoutes(
    entry: CachedHolePlan,
    raw: DiscoveredSolution[]
  ): void {
    const clustered = clusterDiscoveredSolutions(
      raw,
      4,
      entry.sim.geodesic,
      entry.sim
    );

    // Pick skill-appropriate preferred routes from the shared hole solutions:
    //  - Pro: lowest strokes (optimal/shortcut line)
    //  - Average: clean non-jump line if within +1 stroke, else optimal
    //  - Beginner: cleanest / fewest-bounce non-jump route if available
    const proRoute = clustered[0] ?? null;
    const nonJump = clustered.filter((r) => !r.usedJump);
    const avgRoute =
      nonJump.find((r) => proRoute && r.strokes <= proRoute.strokes + 1) ??
      proRoute;
    const begRoute =
      nonJump
        .slice()
        .sort((a, b) => a.bounces - b.bounces || a.strokes - b.strokes)[0] ??
      avgRoute;

    entry.routes = clustered;
    entry.routeBySkill = {
      pro: proRoute,
      average: avgRoute,
      beginner: begRoute,
    };
    entry.routesSolved = true;
    entry.solverGen = null;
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
    isPrewarm = false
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
      routesSolved: false,
      solverGen: discoverHoleSolutionsStepwise(sim, 'fast', undefined, 25),
      localRoutes: [],
      localBucketsAttempted: new Set<string>(),
      pendingLocalSolves: new Map<string, PendingLocalSolve>(),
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
   * Advances background route discovery for `holeKey` by a single ~25 ms slice.
   * Returns `true` once route discovery is complete (or if `holeKey` is missing).
   */
  stepPendingSolve(holeKey: string): boolean {
    const entry = this.cache.get(holeKey);
    if (!entry || entry.routesSolved || !entry.solverGen) {
      return true;
    }
    const step = entry.solverGen.next();
    if (step.done) {
      this.finalizeRoutes(entry, step.value);
      return true;
    }
    return false;
  }

  /**
   * Synchronous full preparation (Stage 1 + full route discovery to completion).
   * Reuses any already-cached / pre-warmed hole instantaneously.
   */
  prepareHole(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number
  ): BotPreparedHoleInfo {
    this.initHoleFast(holeKey, course, holeIndex, false);
    const entry = this.cache.get(holeKey)!;
    while (!entry.routesSolved && entry.solverGen) {
      const step = entry.solverGen.next();
      if (step.done) {
        this.finalizeRoutes(entry, step.value);
      }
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
   * Searches the bot's preferred tee route, alternate tee routes, AND shared
   * cached off-route local escape routes across ALL stroke steps to reuse a
   * previously discovered trajectory whenever the ball is nearby.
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
        : !cupHasLos || directDist > 1.8
          ? 0.48
          : 0.14;

    const prefRoute = entry.routeBySkill[params.skill];
    let targetHint: Vec3Tuple | undefined;

    // 1. Exact preferred-route stroke progression first (preserves skill-tier tee/route lines)
    if (prefRoute && prefRoute.shots.length > 0) {
      const sIdx = Math.min(params.strokeIndex, prefRoute.shots.length - 1);
      const seg = prefRoute.segments[sIdx];
      const plannedStart = seg && seg.length > 0 ? seg[0] : sim.teeBallPos;
      if (seg && seg.length > 0) {
        targetHint = seg[seg.length - 1];
      }
      const distToPlanned = Math.hypot(
        params.position[0] - plannedStart[0],
        params.position[1] - plannedStart[1],
        params.position[2] - plannedStart[2]
      );
      if (
        params.strokeIndex < prefRoute.shots.length &&
        !params.ridingOwnerId &&
        distToPlanned < maxMatchDist
      ) {
        return { baseShot: { ...prefRoute.shots[params.strokeIndex] }, targetHint };
      }
    }

    // 2. Scan all steps across preferred route, other tee routes, and cached local escape routes
    let bestShot: AiShotSpec | null = null;
    let bestRemaining = Number.POSITIVE_INFINITY;
    let bestDist = Number.POSITIVE_INFINITY;

    const scanRoute = (
      route: DiscoveredSolution,
      originRidingOwnerId: string | null
    ): void => {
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
        const remaining = route.shots.length - k;
        if (
          remaining < bestRemaining ||
          (remaining === bestRemaining && d < bestDist)
        ) {
          bestRemaining = remaining;
          bestDist = d;
          bestShot = { ...route.shots[k] };
          targetHint = seg[seg.length - 1];
        }
      }
    };

    if (prefRoute) scanRoute(prefRoute, null);
    for (let i = 0; i < entry.routes.length; i++) {
      if (entry.routes[i] !== prefRoute) {
        scanRoute(entry.routes[i], null);
      }
    }
    for (let i = 0; i < entry.localRoutes.length; i++) {
      const lr = entry.localRoutes[i];
      scanRoute(lr.solution, lr.ridingOwnerId);
    }

    return { baseShot: bestShot, targetHint };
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

  /**
   * Fast shot planning step: checks cached tee & local escape routes, then runs
   * a quick 1-stroke recovery solver. If the bot is knocked far off all
   * discovered routes (without clear LOS to the cup) or 1-stroke recovery fails
   * to make solid progress (e.g. trapped behind a wall/corner), flags
   * `needsLocalDiscovery: true` so the worker can run time-sliced multi-stroke
   * route discovery from this spot and cache it for all bots!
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
        bucketKey,
        fallbackBaseShot: fallback,
      };
    }

    const matched = this.findMatchingCachedShot(entry, params);
    if (matched.baseShot) {
      return {
        shot: this.applySkillNoise(sim, matched.baseShot, params),
        needsLocalDiscovery: false,
        bucketKey,
        fallbackBaseShot: matched.baseShot,
      };
    }

    const recovery = solveRecoveryShotWithOutcome(
      sim,
      params.position,
      params.ridingOwnerId,
      params.obstacleTimeSec,
      matched.targetHint,
      180
    );

    const cupPos = sim.geodesic.getNearestCupPosition(params.position);
    const cupHasLos = !sim.geodesic.isSegmentBlockedByWall(
      params.position[0],
      params.position[1],
      params.position[2],
      cupPos[0],
      cupPos[1],
      cupPos[2]
    );
    const farOffAllRoutes =
      entry.routesSolved &&
      !cupHasLos &&
      this.minDistanceToAnyCachedRoute(entry, params.position) > 1.8;

    const needsLocalDiscovery =
      !recovery.outcome?.sunk &&
      (!recovery.madeSolidProgress || farOffAllRoutes) &&
      (!entry.localBucketsAttempted.has(bucketKey) ||
        entry.pendingLocalSolves.has(bucketKey));

    return {
      shot: this.applySkillNoise(sim, recovery.shot, params),
      needsLocalDiscovery,
      bucketKey,
      fallbackBaseShot: recovery.shot,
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
    sliceMs = 25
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
      { sliceMs, maxStrokes: 4, maxWallMs: 1400 }
    );
    entry.pendingLocalSolves.set(bucketKey, {
      origin,
      ridingOwnerId,
      gen,
    });
    return true;
  }

  /**
   * Advances a single ~25 ms slice of local route discovery for `bucketKey`.
   * When complete, caches the best discovered route (if any) in `localRoutes`
   * so the current bot AND any other bot landing nearby reuse it immediately.
   */
  stepLocalDiscovery(
    holeKey: string,
    bucketKey: string
  ): { done: boolean; baseShot: AiShotSpec | null } {
    const entry = this.cache.get(holeKey);
    if (!entry) return { done: true, baseShot: null };
    const job = entry.pendingLocalSolves.get(bucketKey);
    if (!job) return { done: true, baseShot: null };

    const step = job.gen.next();
    if (!step.done) {
      return { done: false, baseShot: null };
    }

    entry.pendingLocalSolves.delete(bucketKey);
    entry.localBucketsAttempted.add(bucketKey);

    const sols = step.value;
    if (!sols || sols.length === 0) {
      return { done: true, baseShot: null };
    }

    sols.sort((a, b) => a.strokes - b.strokes || a.bounces - b.bounces);
    const best = sols[0];
    if (best.shots.length === 0) {
      return { done: true, baseShot: null };
    }

    entry.localRoutes.push({
      origin: job.origin,
      ridingOwnerId: job.ridingOwnerId,
      solution: best,
    });
    while (entry.localRoutes.length > MAX_CACHED_LOCAL_ROUTES) {
      entry.localRoutes.shift();
    }

    return { done: true, baseShot: { ...best.shots[0] } };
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
      0
    );
    if (!started) {
      return fast.shot;
    }

    let baseShot: AiShotSpec | null = null;
    while (true) {
      const res = this.stepLocalDiscovery(params.holeKey, fast.bucketKey);
      if (res.done) {
        baseShot = res.baseShot;
        break;
      }
    }

    return this.finalizeShotWithNoise(
      baseShot ?? fast.fallbackBaseShot,
      params
    );
  }

  dispose(): void {
    for (const entry of this.cache.values()) {
      entry.sim.compiled.dispose();
    }
    this.cache.clear();
    this.activeHoleKey = '';
  }
}
