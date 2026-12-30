import {
  assignBotAliases,
  type BotPlayerSpec,
} from '../ai/bot-roster.ts';
import type { StorageLike } from '../core/settings.ts';
import type { GameRoundMode, Vec3Tuple } from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import type {
  CommittedBallState,
  PlayerHoleScores,
} from '../multiplayer/state-sync.ts';
import { BALL_RADIUS } from '../physics/constants.ts';
import {
  getStrokeCap,
  recordPersonalBest,
  type CoursePersonalBest,
} from './scorecard.ts';

export type MatchPhase =
  | 'clubhouse'
  | 'playing'
  | 'hole_summary'
  | 'course_complete';

/**
 * Checks whether a specific player has finished the given hole (either sunk or
 * reached the stroke cap `par + maxStrokesOverPar`).
 */
export function isPlayerFinishedOnHole(
  clientId: string,
  holeIndex: number,
  par: number,
  maxStrokesOverPar: number,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>
): boolean {
  const cap = getStrokeCap(par, maxStrokesOverPar);
  const scoreEntry = scores[clientId];
  if (scoreEntry?.sunkByHole?.[holeIndex]) return true;
  if ((scoreEntry?.strokesByHole?.[holeIndex] ?? 0) >= cap) return true;

  const ball = committedBalls[clientId];
  if (ball && ball.holeIndex === holeIndex) {
    if (ball.sunk || ball.strokeCount >= cap) return true;
  }
  return false;
}

/**
 * Returns true when EVERY active player in `playerIds` has sunk or hit the stroke cap.
 */
export function isHoleComplete(
  playerIds: readonly string[],
  holeIndex: number,
  par: number,
  maxStrokesOverPar: number,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>
): boolean {
  if (playerIds.length === 0) return false;
  return playerIds.every((cid) =>
    isPlayerFinishedOnHole(
      cid,
      holeIndex,
      par,
      maxStrokesOverPar,
      scores,
      committedBalls
    )
  );
}

const TURN_DISTANCE_TIE_EPS_M = 0.025;

function getPlayerHoleStrokes(
  clientId: string,
  holeIndex: number,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>
): number {
  const scoreStrokes = scores[clientId]?.strokesByHole?.[holeIndex] ?? 0;
  const ball = committedBalls[clientId];
  const ballStrokes =
    ball && ball.holeIndex === holeIndex ? ball.strokeCount : 0;
  return Math.max(scoreStrokes, ballStrokes);
}

function hasPlayerTakenStrokeOnHole(
  clientId: string,
  holeIndex: number,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>
): boolean {
  if (getPlayerHoleStrokes(clientId, holeIndex, scores, committedBalls) > 0) {
    return true;
  }
  const ball = committedBalls[clientId];
  return Boolean(
    ball && ball.holeIndex === holeIndex && ball.lastStrokeId !== null
  );
}

function buildRotatedTurnOrder(
  turnOrder: readonly string[],
  currentTurnClientId?: string | null
): string[] {
  if (turnOrder.length <= 1 || !currentTurnClientId) {
    return [...turnOrder];
  }
  const curIdx = turnOrder.indexOf(currentTurnClientId);
  if (curIdx < 0) {
    return [...turnOrder];
  }
  const rotated: string[] = [];
  for (let offset = 1; offset <= turnOrder.length; offset++) {
    rotated.push(turnOrder[(curIdx + offset) % turnOrder.length]);
  }
  return rotated;
}

/**
 * Turn-Based player selection:
 * 1. Opening tee-off round: every unfinished player who has not yet taken a
 *    stroke on this hole putts in `turnOrder` (rotating past `currentTurnClientId`)
 *    before anyone takes a second stroke — even if an earlier player went OOB
 *    or ended up farther from the cup than the tee pad.
 * 2. Once all unfinished players have teed off, classic mini-golf honor order
 *    picks the unfinished player FURTHEST from the cup.
 * 3. Distance ties (within ~2.5 cm, e.g., multiple players back on the tee
 *    after OOB) go to the player with FEWER putts on this hole, and equal-putt
 *    ties continue looping through `turnOrder` starting after
 *    `currentTurnClientId`.
 * Returns `null` when every player has finished the hole.
 */
export function pickNextTurnPlayer(
  turnOrder: readonly string[],
  holeIndex: number,
  par: number,
  maxStrokesOverPar: number,
  cupPosition: Vec3Tuple,
  teePosition: Vec3Tuple,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>,
  currentTurnClientId?: string | null
): string | null {
  const rotatedOrder = buildRotatedTurnOrder(turnOrder, currentTurnClientId);
  const unfinished: Array<{
    clientId: string;
    dist: number;
    strokes: number;
    hasTakenStroke: boolean;
  }> = [];

  for (const cid of rotatedOrder) {
    if (
      isPlayerFinishedOnHole(
        cid,
        holeIndex,
        par,
        maxStrokesOverPar,
        scores,
        committedBalls
      )
    ) {
      continue;
    }

    const ball = committedBalls[cid];
    const pos =
      ball && ball.holeIndex === holeIndex ? ball.position : teePosition;
    const dx = pos[0] - cupPosition[0];
    const dy = pos[1] - cupPosition[1];
    const dz = pos[2] - cupPosition[2];
    const dist = Math.hypot(dx, dy, dz);
    const strokes = getPlayerHoleStrokes(cid, holeIndex, scores, committedBalls);
    const hasTakenStroke = hasPlayerTakenStrokeOnHole(
      cid,
      holeIndex,
      scores,
      committedBalls
    );
    unfinished.push({ clientId: cid, dist, strokes, hasTakenStroke });
  }

  if (unfinished.length === 0) return null;

  // Phase 1: Every unfinished player gets their opening tee shot in order.
  const nextUnteed = unfinished.find((p) => !p.hasTakenStroke);
  if (nextUnteed) {
    return nextUnteed.clientId;
  }

  // Phase 2: Furthest from cup; tie-break by fewest putts, then rotated turnOrder.
  let maxDist = -1;
  for (const p of unfinished) {
    if (p.dist > maxDist) maxDist = p.dist;
  }

  let best: (typeof unfinished)[number] | null = null;
  for (const p of unfinished) {
    if (p.dist < maxDist - TURN_DISTANCE_TIE_EPS_M) continue;
    if (!best || p.strokes < best.strokes) {
      best = p;
    }
  }

  return best?.clientId ?? unfinished[0].clientId;
}

/**
 * Computes the Turn-Based tee-off order for `holeIndex`:
 * - Hole 0 (or fresh match): deterministic order of active players.
 * - Hole N > 0: players who achieved the LOWEST (best) score on the previous
 *   hole (`holeIndex - 1`) tee off first! Ties preserve the previous hole's
 *   honor order (`prevTurnOrder`), matching classic golf honors.
 */
export function computeHoleTurnOrder(params: {
  holeIndex: number;
  presentPlayerIds: readonly string[];
  prevTurnOrder: readonly string[];
  scores: Readonly<Record<string, PlayerHoleScores>>;
  resetScores?: boolean;
}): string[] {
  const uniqueIds = Array.from(new Set(params.presentPlayerIds));
  if (uniqueIds.length <= 1) return uniqueIds;

  const prevRank = new Map<string, number>();
  params.prevTurnOrder.forEach((cid, idx) => prevRank.set(cid, idx));

  const fallbackCompare = (a: string, b: string): number => {
    const ra = prevRank.has(a) ? prevRank.get(a)! : Number.MAX_SAFE_INTEGER;
    const rb = prevRank.has(b) ? prevRank.get(b)! : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  };

  if (params.resetScores || params.holeIndex <= 0) {
    return [...uniqueIds].sort((a, b) => a.localeCompare(b));
  }

  const prevHole = params.holeIndex - 1;
  return [...uniqueIds].sort((a, b) => {
    const sa = params.scores[a]?.strokesByHole?.[prevHole];
    const sb = params.scores[b]?.strokesByHole?.[prevHole];
    const scoreA = typeof sa === 'number' && sa > 0 ? sa : Number.MAX_SAFE_INTEGER;
    const scoreB = typeof sb === 'number' && sb > 0 ? sb : Number.MAX_SAFE_INTEGER;
    if (scoreA !== scoreB) return scoreA - scoreB;
    return fallbackCompare(a, b);
  });
}

/**
 * Picks the next unfinished player in `turnOrder` after `currentClientId`
 * (used for the host "Skip Turn" action in Turn-Based mode).
 */
export function pickSkipTurnPlayer(
  turnOrder: readonly string[],
  currentClientId: string | null,
  holeIndex: number,
  par: number,
  maxStrokesOverPar: number,
  scores: Readonly<Record<string, PlayerHoleScores>>,
  committedBalls: Readonly<Record<string, CommittedBallState>>
): string | null {
  if (turnOrder.length === 0) return null;
  const startIdx = currentClientId
    ? Math.max(0, turnOrder.indexOf(currentClientId))
    : -1;
  for (let offset = 1; offset <= turnOrder.length; offset++) {
    const cid = turnOrder[(startIdx + offset) % turnOrder.length];
    if (
      !isPlayerFinishedOnHole(
        cid,
        holeIndex,
        par,
        maxStrokesOverPar,
        scores,
        committedBalls
      )
    ) {
      return cid;
    }
  }
  return null;
}

/**
 * Computes the active match roster by removing players who left the room while
 * preserving the original `turnOrder` and deterministically appending any newly
 * present players.
 */
export function resolveActiveRoster(
  turnOrder: readonly string[],
  presentPlayerIds: readonly string[]
): string[] {
  const presentSet = new Set(presentPlayerIds);
  const roster: string[] = [];
  const seen = new Set<string>();

  for (const cid of turnOrder) {
    if (presentSet.has(cid) && !seen.has(cid)) {
      roster.push(cid);
      seen.add(cid);
    }
  }

  const extras = presentPlayerIds.filter((cid) => !seen.has(cid)).sort();
  for (const cid of extras) {
    roster.push(cid);
  }
  return roster;
}

export interface MatchProgressReconciliation {
  activeRoster: string[];
  holeComplete: boolean;
  shouldAdvanceTurn: boolean;
  nextTurnClientId: string | null;
}

/**
 * Reconciles active hole progress & turn ownership after any stroke or peer
 * departure so remaining players can always continue the course cleanly.
 */
export function reconcileMatchProgress(params: {
  mode: GameRoundMode;
  turnOrder: readonly string[];
  presentPlayerIds: readonly string[];
  activeTurnClientId: string | null;
  holeIndex: number;
  par: number;
  maxStrokesOverPar: number;
  cupPosition: Vec3Tuple;
  teePosition: Vec3Tuple;
  scores: Readonly<Record<string, PlayerHoleScores>>;
  committedBalls: Readonly<Record<string, CommittedBallState>>;
}): MatchProgressReconciliation {
  const activeRoster = resolveActiveRoster(
    params.turnOrder,
    params.presentPlayerIds
  );
  if (activeRoster.length === 0) {
    return {
      activeRoster,
      holeComplete: false,
      shouldAdvanceTurn: false,
      nextTurnClientId: null,
    };
  }

  const holeComplete = isHoleComplete(
    activeRoster,
    params.holeIndex,
    params.par,
    params.maxStrokesOverPar,
    params.scores,
    params.committedBalls
  );
  if (holeComplete) {
    return {
      activeRoster,
      holeComplete: true,
      shouldAdvanceTurn: false,
      nextTurnClientId: null,
    };
  }

  if (params.mode !== 'turn_based') {
    return {
      activeRoster,
      holeComplete: false,
      shouldAdvanceTurn: false,
      nextTurnClientId: params.activeTurnClientId,
    };
  }

  const activePresent =
    params.activeTurnClientId !== null &&
    activeRoster.includes(params.activeTurnClientId);
  const activeFinished =
    activePresent &&
    isPlayerFinishedOnHole(
      params.activeTurnClientId!,
      params.holeIndex,
      params.par,
      params.maxStrokesOverPar,
      params.scores,
      params.committedBalls
    );

  if (!activePresent || activeFinished) {
    let rotationAnchor: string | null = activePresent
      ? params.activeTurnClientId
      : null;
    if (!activePresent && params.activeTurnClientId && activeRoster.length > 0) {
      const oldIdx = params.turnOrder.indexOf(params.activeTurnClientId);
      if (oldIdx >= 0) {
        const rosterSet = new Set(activeRoster);
        for (let offset = 1; offset <= params.turnOrder.length; offset++) {
          const prevCid =
            params.turnOrder[
              (oldIdx - offset + params.turnOrder.length) %
                params.turnOrder.length
            ];
          if (rosterSet.has(prevCid)) {
            rotationAnchor = prevCid;
            break;
          }
        }
      }
    }
    const nextTurnClientId = pickNextTurnPlayer(
      activeRoster,
      params.holeIndex,
      params.par,
      params.maxStrokesOverPar,
      params.cupPosition,
      params.teePosition,
      params.scores,
      params.committedBalls,
      rotationAnchor
    );
    return {
      activeRoster,
      holeComplete: false,
      shouldAdvanceTurn: nextTurnClientId !== params.activeTurnClientId,
      nextTurnClientId,
    };
  }

  return {
    activeRoster,
    holeComplete: false,
    shouldAdvanceTurn: false,
    nextTurnClientId: params.activeTurnClientId,
  };
}

/**
 * Pure decision helper determining whether the local player should receive a
 * "Your Turn!" notification (2D toast, VR 3D banner, audio chime, VR haptics)
 * on a multiplayer state snapshot.
 *
 * Fires whenever the local player holds the active turn in Turn-Based play and:
 * - transitions into `'playing'` from Clubhouse / Hole Summary / Podium, OR
 * - enters a new hole (including being first on a new hole!), OR
 * - starts a fresh match / restarted hole (`matchId` or `holeStartedAtMs` changed), OR
 * - receives turn ownership from another player (or from an unassigned `null` turn).
 */
export function shouldNotifyLocalTurnStart(params: {
  mode: GameRoundMode;
  phase: MatchPhase;
  holeIndex: number;
  matchId: string;
  holeStartedAtMs: number;
  activeTurnClientId: string | null;
  localClientId: string;
  localSunk: boolean;
  prevPhase: MatchPhase;
  prevHoleIndex: number;
  prevMatchId: string;
  prevHoleStartedAtMs: number;
  prevIsLocalTurn: boolean;
}): boolean {
  if (params.mode !== 'turn_based') return false;
  if (params.phase !== 'playing') return false;
  if (params.localSunk) return false;
  if (
    !params.activeTurnClientId ||
    params.activeTurnClientId !== params.localClientId
  ) {
    return false;
  }
  return (
    !params.prevIsLocalTurn ||
    params.prevPhase !== 'playing' ||
    params.prevHoleIndex !== params.holeIndex ||
    params.prevMatchId !== params.matchId ||
    params.prevHoleStartedAtMs !== params.holeStartedAtMs
  );
}

export const TURN_SKIP_INACTIVITY_MS = 12_000;

export interface SkipTurnEligibility {
  canSkip: boolean;
  waitSec: number;
  reason: 'active_shot' | 'recent_activity' | 'eligible';
}

/**
 * Determines whether the host is allowed to skip the active player's turn.
 * Prevents skipping while the player's ball is rolling or if they have shown
 * recent turn activity (aiming, arming putter, or moving near their ball in VR).
 */
export function evaluateSkipTurnEligibility(params: {
  nowMs: number;
  turnStartedAtMs: number;
  lastActivityAtMs: number | null;
  ballMoving: boolean;
  inactivityThresholdMs?: number;
}): SkipTurnEligibility {
  if (params.ballMoving) {
    return { canSkip: false, waitSec: 0, reason: 'active_shot' };
  }
  const threshold = params.inactivityThresholdMs ?? TURN_SKIP_INACTIVITY_MS;
  const latestActivity = Math.max(
    params.turnStartedAtMs,
    params.lastActivityAtMs ?? 0
  );
  const elapsed = Math.max(0, params.nowMs - latestActivity);
  if (elapsed < threshold) {
    return {
      canSkip: false,
      waitSec: Math.max(1, Math.ceil((threshold - elapsed) / 1000)),
      reason: 'recent_activity',
    };
  }
  return { canSkip: true, waitSec: 0, reason: 'eligible' };
}

/**
 * Determines whether a player's ball is currently placed on the hole (visible and
 * collidable). In Turn-Based mode on a course hole, waiting players do not place
 * their ball on the tee until their first turn (or once they have taken a stroke),
 * so the opening tee shot never collides with stacked balls on the tee!
 *
 * In Simultaneous mode (and in the Clubhouse), every player's ball is placed
 * immediately since ball-to-ball collisions are disabled.
 */
export function isBallPlacedOnHole(params: {
  mode: GameRoundMode;
  holeIndex: number;
  clientId: string;
  activeTurnClientId: string | null;
  strokeCount: number;
  lastStrokeId: string | null;
  sunk: boolean;
  moving?: boolean;
  offCourseUntilTurn?: boolean;
  hitStrokeCap?: boolean;
}): boolean {
  if (params.holeIndex >= 0 && params.hitStrokeCap && !params.moving) {
    return false;
  }
  if (params.mode !== 'turn_based' || params.holeIndex < 0) {
    return true;
  }
  if (params.sunk || params.moving) return true;
  if (params.offCourseUntilTurn) {
    return params.activeTurnClientId === params.clientId;
  }
  if (params.strokeCount > 0 || params.lastStrokeId !== null) return true;
  return params.activeTurnClientId === params.clientId;
}

/**
 * Determines whether the local player is allowed to strike their ball right now.
 */
export function canLocalPlayerPutt(params: {
  phase: MatchPhase;
  mode: GameRoundMode;
  activeTurnClientId: string | null;
  localClientId: string;
  localSunk: boolean;
  localStrokes: number;
  par: number;
  maxStrokesOverPar: number;
  localSpectating?: boolean;
}): boolean {
  if (params.localSpectating) return false;
  if (params.phase === 'clubhouse') return !params.localSunk;
  if (params.phase !== 'playing') return false;
  if (params.localSunk) return false;
  if (params.localStrokes >= getStrokeCap(params.par, params.maxStrokesOverPar)) {
    return false;
  }
  if (params.mode === 'turn_based') {
    return (
      params.activeTurnClientId === null ||
      params.activeTurnClientId === params.localClientId
    );
  }
  return true;
}

/**
 * Offline-first Solo round state machine operating over any `CourseDefinition`,
 * supporting both pure solo play and offline rounds against AI bots (`GreenBot`,
 * `ParBot`, `ProBot`) in Simultaneous or Turn-Based mode.
 */
export class SoloMatchSession {
  readonly course: CourseDefinition;
  readonly playerId: string;
  readonly maxStrokesOverPar: number;
  readonly startTimeMs: number;
  mode: GameRoundMode;
  ballCollisions: boolean;
  localSpectating: boolean;

  phase: MatchPhase = 'playing';
  holeIndex = 0;
  readonly scores: PlayerHoleScores = {
    strokesByHole: {},
    sunkByHole: {},
  };
  readonly scoresByPlayer: Record<string, PlayerHoleScores> = {};
  readonly committedBalls: Record<string, CommittedBallState> = {};
  bots: BotPlayerSpec[] = [];
  turnOrder: string[] = [];
  activeTurnClientId: string | null = null;

  lastHoleHitCap = false;
  isNewPersonalBest = false;
  personalBest: CoursePersonalBest | null = null;

  constructor(
    course: CourseDefinition,
    playerId = 'solo-player',
    maxStrokesOverPar = 5,
    startTimeMs = Date.now(),
    options?: {
      bots?: readonly BotPlayerSpec[];
      mode?: GameRoundMode;
      ballCollisions?: boolean;
      spectator?: boolean;
    }
  ) {
    this.course = course;
    this.playerId = playerId;
    this.maxStrokesOverPar = maxStrokesOverPar;
    this.startTimeMs = startTimeMs;
    this.mode = options?.mode ?? 'simultaneous';
    this.ballCollisions = Boolean(options?.ballCollisions);
    this.localSpectating = Boolean(options?.spectator);
    this.bots = assignBotAliases(options?.bots ?? []);
    this.scoresByPlayer[this.playerId] = this.scores;
    for (const bot of this.bots) {
      this.scoresByPlayer[bot.id] = {
        strokesByHole: {},
        sunkByHole: {},
        alias: bot.alias,
      };
    }
    this.initHoleState(0);
  }

  hasBots(): boolean {
    return this.bots.length > 0;
  }

  getAllPlayerIds(): string[] {
    return this.localSpectating
      ? this.bots.map((b) => b.id)
      : [this.playerId, ...this.bots.map((b) => b.id)];
  }

  setLocalSpectating(
    spectating: boolean,
    cupPosition: Vec3Tuple,
    teePosition: Vec3Tuple,
    storage?: StorageLike | null
  ): MatchPhase {
    if (this.localSpectating === spectating) return this.phase;
    this.localSpectating = spectating;
    if (spectating) {
      delete this.committedBalls[this.playerId];
      this.turnOrder = this.turnOrder.filter((id) => id !== this.playerId);
      if (this.phase === 'playing') {
        if (
          this.mode === 'turn_based' &&
          this.activeTurnClientId === this.playerId
        ) {
          this.activeTurnClientId = pickNextTurnPlayer(
            this.turnOrder,
            this.holeIndex,
            this.getCurrentHole().par,
            this.maxStrokesOverPar,
            cupPosition,
            teePosition,
            this.scoresByPlayer,
            this.committedBalls,
            null
          );
        }
        return this.checkAndFinalizeHoleIfComplete(storage);
      }
      return this.phase;
    }

    // Switching back from spectator to playing mid-hole
    if (!this.turnOrder.includes(this.playerId)) {
      this.turnOrder.push(this.playerId);
    }
    if (this.phase === 'playing' && !this.committedBalls[this.playerId]) {
      const priorStrokes = this.scores.strokesByHole[this.holeIndex] ?? 0;
      const priorSunk = Boolean(this.scores.sunkByHole[this.holeIndex]);
      this.committedBalls[this.playerId] = {
        holeIndex: this.holeIndex,
        position: [
          teePosition[0],
          teePosition[1] + BALL_RADIUS + 0.001,
          teePosition[2],
        ],
        atRest: true,
        sunk: priorSunk,
        strokeCount: priorStrokes,
        lastStrokeId: null,
      };
      if (this.mode === 'turn_based' && !this.activeTurnClientId && !priorSunk) {
        this.activeTurnClientId = this.playerId;
      }
    }
    return this.phase;
  }

  private initHoleState(holeIdx: number): void {
    const hole = this.course.holes[holeIdx];
    const tee = hole?.tee.position ?? [0, 0, 0];
    const ballCenterY = tee[1] + BALL_RADIUS + 0.001;
    const allIds = this.getAllPlayerIds();
    this.turnOrder = computeHoleTurnOrder({
      holeIndex: holeIdx,
      presentPlayerIds: allIds,
      prevTurnOrder: this.turnOrder,
      scores: this.scoresByPlayer,
      resetScores: holeIdx === 0,
    });
    for (const key of Object.keys(this.committedBalls)) {
      delete this.committedBalls[key];
    }
    for (const cid of allIds) {
      this.committedBalls[cid] = {
        holeIndex: holeIdx,
        position: [tee[0], ballCenterY, tee[2]],
        atRest: true,
        sunk: false,
        strokeCount: 0,
        lastStrokeId: null,
      };
    }
    this.activeTurnClientId =
      this.mode === 'turn_based' ? (this.turnOrder[0] ?? this.playerId) : null;
  }

  /**
   * Aligns all un-putted players on the current hole's tee to the compiled
   * ground-snapped tee position so bots and players never spawn below the turf
   * when an authored `hole.tee.position[1]` sits slightly under the surface.
   */
  syncInitialTeePosition(teePosition: Vec3Tuple): void {
    const ballCenterY = teePosition[1] + BALL_RADIUS + 0.001;
    for (const ball of Object.values(this.committedBalls)) {
      if (
        ball.holeIndex === this.holeIndex &&
        ball.strokeCount === 0 &&
        !ball.lastStrokeId &&
        ball.atRest &&
        !ball.sunk
      ) {
        ball.position = [teePosition[0], ballCenterY, teePosition[2]];
      }
    }
  }

  addBotMidMatch(bot: BotPlayerSpec, teePosition: Vec3Tuple): void {
    if (this.bots.some((b) => b.id === bot.id)) return;
    this.bots = assignBotAliases([...this.bots, bot]);
    for (const b of this.bots) {
      if (!this.scoresByPlayer[b.id]) {
        this.scoresByPlayer[b.id] = {
          strokesByHole: {},
          sunkByHole: {},
          alias: b.alias,
        };
      } else {
        this.scoresByPlayer[b.id].alias = b.alias;
      }
    }
    if (!this.turnOrder.includes(bot.id)) {
      this.turnOrder.push(bot.id);
    }
    this.committedBalls[bot.id] = {
      holeIndex: this.holeIndex,
      position: [
        teePosition[0],
        teePosition[1] + BALL_RADIUS + 0.001,
        teePosition[2],
      ],
      atRest: true,
      sunk: false,
      strokeCount: 0,
      lastStrokeId: null,
    };
  }

  removeBotMidMatch(
    botId: string,
    cupPosition: Vec3Tuple,
    teePosition: Vec3Tuple,
    storage?: StorageLike | null
  ): boolean {
    if (!this.bots.some((b) => b.id === botId)) return false;
    this.bots = assignBotAliases(this.bots.filter((b) => b.id !== botId));
    for (const b of this.bots) {
      if (this.scoresByPlayer[b.id]) {
        this.scoresByPlayer[b.id].alias = b.alias;
      }
    }
    delete this.committedBalls[botId];
    this.turnOrder = this.turnOrder.filter((id) => id !== botId);
    if (this.phase === 'playing') {
      if (this.mode === 'turn_based' && this.activeTurnClientId === botId) {
        this.activeTurnClientId = pickNextTurnPlayer(
          this.turnOrder,
          this.holeIndex,
          this.getCurrentHole().par,
          this.maxStrokesOverPar,
          cupPosition,
          teePosition,
          this.scoresByPlayer,
          this.committedBalls,
          null
        );
      }
      this.checkAndFinalizeHoleIfComplete(storage);
    }
    return true;
  }

  syncBotRosterColors(updatedBots: readonly BotPlayerSpec[]): void {
    const byId = new Map(updatedBots.map((b) => [b.id, b]));
    this.bots = assignBotAliases(
      this.bots.map((b) => {
        const next = byId.get(b.id);
        return next
          ? {
              ...b,
              ballColor: next.ballColor,
              ballPattern: next.ballPattern,
              ballSecondaryColor: next.ballSecondaryColor,
              avatarColor: next.avatarColor,
            }
          : b;
      })
    );
  }

  getCurrentHole() {
    return this.course.holes[this.holeIndex];
  }

  getCurrentStrokeCap(): number {
    return getStrokeCap(this.getCurrentHole().par, this.maxStrokesOverPar);
  }

  recordLiveStrokes(strokes: number, clientId = this.playerId): void {
    const entry =
      this.scoresByPlayer[clientId] ??
      (this.scoresByPlayer[clientId] = { strokesByHole: {}, sunkByHole: {} });
    entry.strokesByHole[this.holeIndex] = strokes;
  }

  commitBallState(
    clientId: string,
    params: {
      position: Vec3Tuple;
      atRest: boolean;
      sunk: boolean;
      strokeCount: number;
      strokeId: string | null;
      offCourseUntilTurn?: boolean;
      hitStrokeCap?: boolean;
      keepTurn?: boolean;
      ridingOwnerId?: string | null;
      ridingLocalPos?: Vec3Tuple;
      disturbedBalls?: ReadonlyArray<{
        clientId: string;
        position: Vec3Tuple;
        sunk: boolean;
        hitStrokeCap?: boolean;
        strokeCount: number;
        offCourseUntilTurn?: boolean;
        ridingOwnerId?: string | null;
        ridingLocalPos?: Vec3Tuple;
      }>;
    },
    cupPosition: Vec3Tuple,
    teePosition: Vec3Tuple,
    storage?: StorageLike | null
  ): MatchPhase {
    const cap = this.getCurrentStrokeCap();
    const hitCap = Boolean(params.hitStrokeCap || (!params.sunk && params.strokeCount >= cap));
    const finished = params.sunk || hitCap;
    const finalStrokes = hitCap ? cap : params.strokeCount;

    this.committedBalls[clientId] = {
      holeIndex: this.holeIndex,
      position: [params.position[0], params.position[1], params.position[2]],
      atRest: params.atRest,
      sunk: finished,
      strokeCount: finalStrokes,
      lastStrokeId: params.strokeId,
      ...(params.offCourseUntilTurn && !finished
        ? { offCourseUntilTurn: true }
        : {}),
      ...(hitCap ? { hitStrokeCap: true } : {}),
      ...(!finished &&
      !params.offCourseUntilTurn &&
      params.ridingOwnerId &&
      params.ridingLocalPos
        ? {
            ridingOwnerId: params.ridingOwnerId,
            ridingLocalPos: [
              params.ridingLocalPos[0],
              params.ridingLocalPos[1],
              params.ridingLocalPos[2],
            ] as Vec3Tuple,
          }
        : {}),
    };

    const scoreEntry =
      this.scoresByPlayer[clientId] ??
      (this.scoresByPlayer[clientId] = { strokesByHole: {}, sunkByHole: {} });
    scoreEntry.strokesByHole[this.holeIndex] = finished
      ? Math.max(1, finalStrokes)
      : finalStrokes;
    if (finished) {
      scoreEntry.sunkByHole[this.holeIndex] = true;
      if (clientId === this.playerId) {
        this.lastHoleHitCap = hitCap;
      }
    }

    // Atomically apply any other players'/bots' balls disturbed or knocked into
    // the cup during this shot BEFORE picking the next turn or checking hole end!
    if (params.disturbedBalls && params.disturbedBalls.length > 0) {
      for (const d of params.disturbedBalls) {
        if (d.clientId === clientId) continue;
        const dHitCap = Boolean(
          d.hitStrokeCap || (!d.sunk && d.strokeCount >= cap)
        );
        const dFinished = d.sunk || dHitCap;
        const dFinalStrokes = dHitCap ? cap : d.strokeCount;
        this.committedBalls[d.clientId] = {
          holeIndex: this.holeIndex,
          position: [d.position[0], d.position[1], d.position[2]],
          atRest: true,
          sunk: dFinished,
          strokeCount: dFinalStrokes,
          lastStrokeId: params.strokeId
            ? `${params.strokeId}-dist-${d.clientId}`
            : null,
          ...(d.offCourseUntilTurn && !dFinished
            ? { offCourseUntilTurn: true }
            : {}),
          ...(dHitCap ? { hitStrokeCap: true } : {}),
          ...(!dFinished &&
          !d.offCourseUntilTurn &&
          d.ridingOwnerId &&
          d.ridingLocalPos
            ? {
                ridingOwnerId: d.ridingOwnerId,
                ridingLocalPos: [
                  d.ridingLocalPos[0],
                  d.ridingLocalPos[1],
                  d.ridingLocalPos[2],
                ] as Vec3Tuple,
              }
            : {}),
        };
        const dScore =
          this.scoresByPlayer[d.clientId] ??
          (this.scoresByPlayer[d.clientId] = {
            strokesByHole: {},
            sunkByHole: {},
          });
        dScore.strokesByHole[this.holeIndex] = dFinished
          ? Math.max(1, dFinalStrokes)
          : dFinalStrokes;
        if (dFinished) {
          dScore.sunkByHole[this.holeIndex] = true;
          if (d.clientId === this.playerId) {
            this.lastHoleHitCap = dHitCap;
          }
        }
      }
    }

    if (this.mode === 'turn_based' && this.phase === 'playing') {
      this.activeTurnClientId =
        params.keepTurn && !finished
          ? clientId
          : pickNextTurnPlayer(
              this.turnOrder,
              this.holeIndex,
              this.getCurrentHole().par,
              this.maxStrokesOverPar,
              cupPosition,
              teePosition,
              this.scoresByPlayer,
              this.committedBalls,
              clientId
            );
    }

    return this.checkAndFinalizeHoleIfComplete(storage);
  }

  private checkAndFinalizeHoleIfComplete(
    storage?: StorageLike | null
  ): MatchPhase {
    if (this.phase !== 'playing') return this.phase;
    const allIds = this.getAllPlayerIds();
    const complete = isHoleComplete(
      allIds,
      this.holeIndex,
      this.getCurrentHole().par,
      this.maxStrokesOverPar,
      this.scoresByPlayer,
      this.committedBalls
    );
    if (!complete) return this.phase;

    if (this.holeIndex >= this.course.holes.length - 1) {
      this.phase = 'course_complete';
      const playerFinishedAllHoles =
        !this.localSpectating &&
        this.course.holes.every((_, i) => Boolean(this.scores.sunkByHole[i]));
      if (playerFinishedAllHoles) {
        const totalStrokes = this.course.holes.reduce(
          (sum, _, i) => sum + (this.scores.strokesByHole[i] ?? 0),
          0
        );
        const totalPar = this.course.holes.reduce((sum, h) => sum + h.par, 0);
        const res = recordPersonalBest(
          this.course.id,
          totalStrokes,
          totalPar,
          storage
        );
        this.isNewPersonalBest = res.isNewBest;
        this.personalBest = res.best;
      } else {
        this.isNewPersonalBest = false;
      }
    } else {
      this.phase = 'hole_summary';
    }
    return this.phase;
  }

  /**
   * Marks the local solo player's current hole finished (sunk or stroke cap).
   * In pure solo play (no bots), transitions immediately to `hole_summary` or
   * `course_complete`; when playing with bots, waits until all bots finish too!
   */
  completeCurrentHole(
    strokes: number,
    hitCap = false,
    storage?: StorageLike | null
  ): MatchPhase {
    const cap = this.getCurrentStrokeCap();
    const finalStrokes = hitCap ? cap : Math.max(1, strokes);
    this.scores.strokesByHole[this.holeIndex] = finalStrokes;
    this.scores.sunkByHole[this.holeIndex] = true;
    this.lastHoleHitCap = hitCap;
    const existing = this.committedBalls[this.playerId];
    if (existing && existing.holeIndex === this.holeIndex) {
      existing.sunk = true;
      existing.strokeCount = finalStrokes;
      if (hitCap) existing.hitStrokeCap = true;
    }
    return this.checkAndFinalizeHoleIfComplete(storage);
  }

  advanceToNextHole(): boolean {
    if (this.holeIndex + 1 >= this.course.holes.length) {
      this.phase = 'course_complete';
      return false;
    }
    this.holeIndex++;
    this.lastHoleHitCap = false;
    this.phase = 'playing';
    this.initHoleState(this.holeIndex);
    return true;
  }

  jumpToHole(targetIndex: number): boolean {
    if (this.course.holes.length === 0) return false;
    const clamped = Math.max(
      0,
      Math.min(this.course.holes.length - 1, Math.floor(targetIndex))
    );
    this.holeIndex = clamped;
    this.lastHoleHitCap = false;
    this.phase = 'playing';
    this.initHoleState(this.holeIndex);
    return true;
  }
}
