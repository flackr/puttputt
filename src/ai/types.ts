import type { Vec3Tuple } from '../core/types.ts';

/**
 * A single executable putt action in PuttPutt's unified putter strike space.
 * `aimYawRad = 0` aims along `-Z`, forward vector = `(-sin(yaw), 0, -cos(yaw))`.
 */
export interface AiShotSpec {
  aimYawRad: number;
  /** Physical putter clubhead speed in m/s (human playable range ~0.2..6.4 m/s). */
  clubSpeed: number;
  /** Obstacle clock time (seconds) at which the shot is struck. */
  releaseTimeSec: number;
  /**
   * True only when this shot genuinely requires synchronizing its release with
   * a moving obstacle/assembly along its path. Unset/false for static-path shots
   * so bots never stall waiting on unrelated animations elsewhere on the hole.
   */
  needsTiming?: boolean;
  /** Cycle period (seconds) of the specific moving obstacle(s) intersected by this shot. */
  timingPeriodSec?: number;
  /**
   * True when the planner timed out or found no viable forward shot from an
   * off-tee lie, recommending a +1 penalty reset back to the bot's prior
   * putting position (where a cached route is usually available).
   */
  recommendReset?: boolean;
}

export type AiOobReason =
  | 'fall'
  | 'water'
  | 'lava'
  | 'off_course'
  | 'timeout'
  | null;

export interface AiShotOutcome {
  startPos: Vec3Tuple;
  endPos: Vec3Tuple;
  endRidingOwnerId: string | null;
  endTimeSec: number;
  sunk: boolean;
  sunkCupId: string | null;
  wentOob: boolean;
  oobReason: AiOobReason;
  /** Last playable/exit 3D position where an OOB occurred (for Designer hotspot heatmaps). */
  oobPos: Vec3Tuple | null;
  settled: boolean;
  durationSec: number;
  bounces: number;
  maxAirHeight: number;
  traveledDist: number;
  endGeodesicDist: number;
  trail: Vec3Tuple[];
  /** Owner IDs of dynamic moving obstacles/assemblies the ball passed near or rode during this shot. */
  nearDynamicOwners: string[];
}

export type AiSkillTierId = 'pro' | 'average' | 'beginner';

export interface AiSkillProfile {
  id: AiSkillTierId;
  label: string;
  /** 1-sigma aim error in degrees. */
  aimSigmaDeg: number;
  /** 1-sigma relative club speed error (e.g. 0.075 = 7.5%). */
  speedSigmaRel: number;
  /** 1-sigma timing error in seconds (matters on holes with moving obstacles). */
  timingSigmaSec: number;
}

export const AI_SKILL_PROFILES: Record<AiSkillTierId, AiSkillProfile> = {
  pro: {
    id: 'pro',
    label: 'Pro',
    aimSigmaDeg: 0.6,
    speedSigmaRel: 0.025,
    timingSigmaSec: 0.06,
  },
  average: {
    id: 'average',
    label: 'Average',
    aimSigmaDeg: 2.4,
    speedSigmaRel: 0.075,
    timingSigmaSec: 0.22,
  },
  beginner: {
    id: 'beginner',
    label: 'Beginner',
    aimSigmaDeg: 4.8,
    speedSigmaRel: 0.14,
    timingSigmaSec: 0.42,
  },
};

export interface AiSkillEvaluation {
  tier: AiSkillTierId;
  rollouts: number;
  expectedStrokes: number;
  medianStrokes: number;
  p90Strokes: number;
  completionRate: number; // 0..1 fraction finishing within stroke cap
  oobRate: number; // 0..1 average OOB/hazard resets per attempt (clamped 0..1+ -> fraction of attempts with >= 1 OOB)
  avgOobCount: number; // mean OOB resets per attempt
  aceRate: number; // 0..1 hole-in-one rate
  parOrBetterRate: number; // 0..1 rate of finishing <= authoredPar
}

export type AiRouteArchetype =
  | 'optimal'
  | 'safe'
  | 'shortcut'
  | 'bank'
  | 'alternate';

export interface AiPathRoute {
  id: string;
  label: string;
  archetype: AiRouteArchetype;
  /** Exact noiseless robot stroke count for this line. */
  strokes: number;
  shots: AiShotSpec[];
  /** Compact 3D polyline per stroke (ready for Designer 3D ribbon visualization). */
  segments: Vec3Tuple[][];
  bounces: number;
  usedJump: boolean;
  usesMovingTiming: boolean;
  /** Approximate angular margin (degrees) around shot 1 that still avoids OOB. */
  openingAimMarginDeg: number;
  robustness: Record<AiSkillTierId, AiSkillEvaluation>;
}

export type AiDiagnosticSeverity = 'error' | 'warning' | 'info';

export type AiDiagnosticCode =
  | 'UNREACHABLE_CUP'
  | 'HIGH_BEGINNER_FRUSTRATION'
  | 'NO_SAFE_ROUTE'
  | 'UNSETTLING_SLOPE'
  | 'TIGHT_OBSTACLE_TIMING'
  | 'PAR_MISMATCH'
  | 'EASY_ACE'
  | 'STRONG_RISK_REWARD'
  | 'SINGLE_LINE_ONLY'
  | 'SHORTCUT_FOUND';

export interface AiHoleDiagnostic {
  severity: AiDiagnosticSeverity;
  code: AiDiagnosticCode;
  message: string;
  position?: Vec3Tuple;
}

export interface AiSpatialHotspot {
  position: Vec3Tuple;
  /** Number of simulated shots hitting this cluster. */
  count: number;
  /** Fraction of total simulated shots/attempts represented by this cluster (0..1). */
  rate: number;
  reason?: AiOobReason;
}

export type AiDifficultyLabel =
  | 'Easy'
  | 'Moderate'
  | 'Challenging'
  | 'Hard'
  | 'Extreme'
  | 'Unplayable';

export interface AiHoleAnalysis {
  holeIndex: number;
  holeId: string;
  holeName: string;
  authoredPar: number;
  solvable: boolean;
  bestStrokes: number | null;
  suggestedPar: number;
  /** 1..10 difficulty rating (1 = effortless, 10 = extreme/unplayable). */
  difficultyScore: number;
  difficultyLabel: AiDifficultyLabel;
  /** 0..100 overall fun/design quality score. */
  funScore: number;
  /** 0..100 strategic risk-vs-reward tradeoff score. */
  riskRewardScore: number;
  /** 0..100 beginner accessibility / anti-frustration score. */
  accessibilityScore: number;
  /** Best achievable skill-tier outcomes across all discovered routes. */
  skillSummaries: Record<AiSkillTierId, AiSkillEvaluation>;
  /** Distinct clustered tee-to-cup routes discovered on this hole. */
  routes: AiPathRoute[];
  /** Clustered 3D spots where simulated players frequently go OOB / hit hazards. */
  oobHotspots: AiSpatialHotspot[];
  /** Clustered 3D spots where simulated players' balls commonly stop/settle. */
  restHotspots: AiSpatialHotspot[];
  diagnostics: AiHoleDiagnostic[];
  stats: {
    simulationsRun: number;
    elapsedMs: number;
    hasMovingObstacles: boolean;
    teeToCupDirectDist: number;
    teeToCupGeodesicDist: number;
    unsettledCount: number;
  };
}

export interface AiCourseAnalysis {
  courseId: string;
  courseName: string;
  totalAuthoredPar: number;
  totalSuggestedPar: number;
  averageDifficulty: number;
  averageFunScore: number;
  solvableHoles: number;
  totalHoles: number;
  holes: AiHoleAnalysis[];
  elapsedMs: number;
}

export interface AiAnalyzerOptions {
  /** 'fast' for interactive Designer (<5s/hole), 'standard' for CLI, 'deep' for thorough audits. */
  preset?: 'fast' | 'standard' | 'deep';
  /** Deterministic PRNG seed (default 1337). */
  seed?: number;
  /** Optional progress callback (0..1). */
  onProgress?: (fraction: number, stage: string) => void;
}
