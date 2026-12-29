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
  solveRecoveryShot,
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

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-7, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

interface CachedHolePlan {
  holeKey: string;
  sim: HoleSimulator;
  routes: DiscoveredSolution[];
  routeBySkill: Record<BotSkillTier, DiscoveredSolution | null>;
  routesSolved: boolean;
  solverGen: Generator<void, DiscoveredSolution[], void> | null;
}

const MAX_CACHED_HOLES = 2; // Active hole + pre-warmed next hole

/**
 * Headless per-hole AI bot planner that caches up to TWO `HoleSimulator`s
 * (current hole + pre-warmed next hole) and shared discovered routes per hole,
 * supporting non-blocking time-sliced route discovery (`initHoleFast` +
 * `stepPendingSolve`) and fast per-bot shot queries with skill-appropriate
 * route selection and human-like aim/speed/timing noise.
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

  planShot(params: BotPlanShotParams): AiShotSpec {
    const entry = this.cache.get(params.holeKey);
    const sim = entry?.sim ?? null;
    if (!entry || !sim) {
      return {
        aimYawRad: 0,
        clubSpeed: 1.5,
        releaseTimeSec: params.obstacleTimeSec,
        needsTiming: false,
      };
    }

    const route = entry.routeBySkill[params.skill];
    let baseShot: AiShotSpec | null = null;
    let targetHint: Vec3Tuple | undefined;

    if (route && route.shots.length > 0) {
      const sIdx = Math.min(params.strokeIndex, route.shots.length - 1);
      const seg = route.segments[sIdx];
      const plannedStart = seg && seg.length > 0 ? seg[0] : sim.teeBallPos;
      if (seg && seg.length > 0) {
        targetHint = seg[seg.length - 1];
      }
      const distToPlanned = Math.hypot(
        params.position[0] - plannedStart[0],
        params.position[1] - plannedStart[1],
        params.position[2] - plannedStart[2]
      );
      if (params.strokeIndex < route.shots.length && distToPlanned < 0.45) {
        baseShot = { ...route.shots[params.strokeIndex] };
      }
    }

    if (!baseShot) {
      baseShot = solveRecoveryShot(
        sim,
        params.position,
        params.ridingOwnerId,
        params.obstacleTimeSec,
        targetHint,
        220
      );
    }

    // Apply skill-tier human-like aim, speed & obstacle timing noise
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

  dispose(): void {
    for (const entry of this.cache.values()) {
      entry.sim.compiled.dispose();
    }
    this.cache.clear();
    this.activeHoleKey = '';
  }
}
