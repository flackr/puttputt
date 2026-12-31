export {
  analyzeCourse,
  analyzeHole,
  clusterDiscoveredSolutions,
  summarizeCourseAnalysis,
} from './analyzer.ts';
export {
  HoleGeodesicField,
  type PathElevationProfile,
} from './geodesic.ts';
export {
  AI_MAX_CLUB_SPEED,
  AI_MIN_CLUB_SPEED,
  HoleSimulator,
  estimateHoleObstaclePeriodSec,
  type SimulateShotOptions,
} from './simulator.ts';
export {
  compareResampledPaths,
  createSeededRng,
  discoverHoleSolutions,
  estimateClubSpeedForDistance,
  estimateClubSpeedForProfile,
  getSolverBudget,
  indexSolutionPath,
  projectOntoIndexedRoute,
  refineSingleShot,
  resampleTrajectory,
  solveRecoveryShot,
  solveRouteRejoinShot,
  type DiscoveredSolution,
  type IndexedRoutePath,
  type IndexedRouteWaypoint,
  type RouteProjection,
  type RouteRejoinResult,
  type SolverBudget,
} from './solver.ts';
export {
  AiRoutePlaybackController,
  type AiPlaybackShooterFrame,
  type AiRoutePlaybackStatus,
} from './playback.ts';
export {
  AiAnalyzerWorkerClient,
  AiBotWorkerClient,
  type AiAnalyzeProgressCallback,
} from './worker-client.ts';
export {
  BotHolePlanner,
  pickRiskAwareBotRoute,
  scoreBotRouteForSkill,
  type BotPlanShotParams,
  type BotPreparedHoleInfo,
} from './bot-planner.ts';
export {
  BOT_ID_PREFIX,
  MAX_PLAYERS_WITH_BOTS,
  assignBotAliases,
  createBotLobbyAvatarConfig,
  createBotPlayerSpec,
  getBotBaseName,
  getBotSkillLabel,
  isBotClientId,
  pickUniqueBotBallColor,
  reconcileBotBallColors,
  type BotPlayerSpec,
  type BotSkillTier,
} from './bot-roster.ts';
export {
  BotMatchController,
  computeUnifiedBotStrikeVelocity,
  type BotLiveBallInfo,
  type BotPacingPhase,
  type BotResetCommand,
  type BotShotPlanRequest,
  type BotStepContext,
  type BotStrikeCommand,
} from './bot-controller.ts';
export {
  AI_SKILL_PROFILES,
  type AiAnalyzerOptions,
  type AiCourseAnalysis,
  type AiDiagnosticCode,
  type AiDiagnosticSeverity,
  type AiDifficultyLabel,
  type AiHoleAnalysis,
  type AiHoleDiagnostic,
  type AiOobReason,
  type AiPathRoute,
  type AiRouteArchetype,
  type AiShotOutcome,
  type AiShotSpec,
  type AiSkillEvaluation,
  type AiSkillProfile,
  type AiSkillTierId,
} from './types.ts';
