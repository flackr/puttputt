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
  discoverHoleSolutions,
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

/**
 * Headless per-hole AI bot planner that caches ONE `HoleSimulator` and ONE
 * shared set of discovered routes per hole, then answers fast per-bot shot
 * queries (`~15-40 ms`) with skill-appropriate route selection and human-like
 * aim/speed/timing noise. Runs inside `ai-worker.min.js` (or directly in Node/Jest).
 */
export class BotHolePlanner {
  private holeKey = '';
  private sim: HoleSimulator | null = null;
  private routes: DiscoveredSolution[] = [];
  private routeBySkill: Record<BotSkillTier, DiscoveredSolution | null> = {
    pro: null,
    average: null,
    beginner: null,
  };

  getPreparedHoleKey(): string {
    return this.holeKey;
  }

  prepareHole(
    holeKey: string,
    course: CourseDefinition,
    holeIndex: number
  ): BotPreparedHoleInfo {
    if (this.sim && this.holeKey === holeKey) {
      return {
        holeKey,
        routeCount: this.routes.length,
        hasMovingObstacles: this.sim.hasMovingObstacles,
        obstaclePeriodSec: this.sim.obstaclePeriodSec,
      };
    }

    this.dispose();

    const sim = new HoleSimulator(course, holeIndex);
    const raw = discoverHoleSolutions(sim, 'fast');
    const clustered = clusterDiscoveredSolutions(raw, 4, sim.geodesic, sim);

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

    this.holeKey = holeKey;
    this.sim = sim;
    this.routes = clustered;
    this.routeBySkill = {
      pro: proRoute,
      average: avgRoute,
      beginner: begRoute,
    };

    return {
      holeKey,
      routeCount: clustered.length,
      hasMovingObstacles: sim.hasMovingObstacles,
      obstaclePeriodSec: sim.obstaclePeriodSec,
    };
  }

  planShot(params: BotPlanShotParams): AiShotSpec {
    const sim = this.sim;
    if (!sim || this.holeKey !== params.holeKey) {
      return {
        aimYawRad: 0,
        clubSpeed: 1.5,
        releaseTimeSec: params.obstacleTimeSec,
      };
    }

    const route = this.routeBySkill[params.skill];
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
        targetHint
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
    const noisyRelease = sim.hasMovingObstacles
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
    };
  }

  dispose(): void {
    if (this.sim) {
      this.sim.compiled.dispose();
      this.sim = null;
    }
    this.holeKey = '';
    this.routes = [];
    this.routeBySkill = { pro: null, average: null, beginner: null };
  }
}
