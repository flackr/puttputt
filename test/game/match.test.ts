import { describe, expect, it } from '@jest/globals';
import type { StorageLike } from '../../src/core/settings.ts';
import { createCoastalBreezeCourse } from '../../src/course/builtin/courses/coastal-breeze.ts';
import {
  SoloMatchSession,
  TURN_SKIP_INACTIVITY_MS,
  canLocalPlayerPutt,
  evaluateSkipTurnEligibility,
  isHoleComplete,
  pickNextTurnPlayer,
  pickSkipTurnPlayer,
  reconcileMatchProgress,
} from '../../src/game/match-controller.ts';
import {
  AVATAR_FADE_FAR_M,
  AVATAR_FADE_NEAR_M,
  computeAvatarProximityAlpha,
} from '../../src/scene/avatars.ts';
import {
  buildScorecardRows,
  formatRelativePar,
  getScoreCallout,
  getStrokeCap,
  loadPersonalBest,
  recordPersonalBest,
} from '../../src/game/scorecard.ts';

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe('Scorecard, Solo round loop & Multiplayer match rules', () => {
  it('formats golf callouts, relative par labels, stroke caps, and tie ranks accurately', () => {
    expect(formatRelativePar(0)).toBe('E');
    expect(formatRelativePar(-2)).toBe('-2');
    expect(formatRelativePar(3)).toBe('+3');

    expect(getScoreCallout(1, 3)).toBe('Hole-in-One!');
    expect(getScoreCallout(2, 4)).toBe('Eagle!');
    expect(getScoreCallout(2, 3)).toBe('Birdie!');
    expect(getScoreCallout(3, 3)).toBe('Par');
    expect(getScoreCallout(4, 3)).toBe('Bogey');
    expect(getScoreCallout(5, 3)).toBe('Double Bogey');
    expect(getScoreCallout(8, 3, true)).toBe('Stroke Limit');
    expect(getStrokeCap(3, 5)).toBe(8);

    const rows = buildScorecardRows(
      [
        {
          clientId: 'a',
          alias: 'Alice',
          ballColor: '#fff',
          avatarColor: '#38bdf8',
          isLocal: true,
        },
        {
          clientId: 'b',
          alias: 'Bob',
          ballColor: '#f59e0b',
          avatarColor: '#f59e0b',
          isLocal: false,
        },
        {
          clientId: 'c',
          alias: 'Cara',
          ballColor: '#ef4444',
          avatarColor: '#ef4444',
          isLocal: false,
        },
      ],
      {
        a: { strokesByHole: { 0: 2, 1: 3 }, sunkByHole: { 0: true, 1: true } },
        b: { strokesByHole: { 0: 2, 1: 3 }, sunkByHole: { 0: true, 1: true } },
        c: { strokesByHole: { 0: 4, 1: 4 }, sunkByHole: { 0: true, 1: true } },
      },
      [2, 3]
    );

    expect(rows[0].rank).toBe(1);
    expect(rows[1].rank).toBe(1); // Tie for 1st!
    expect(rows[2].rank).toBe(3);
    expect(rows[0].relativeLabel).toBe('E');
    expect(rows[2].relativeLabel).toBe('+3');
  });

  it('persists offline personal best scores per course', () => {
    const store = makeMemoryStorage();
    expect(loadPersonalBest('coastal-breeze', store)).toBeNull();

    const first = recordPersonalBest('coastal-breeze', 31, 28, store);
    expect(first.isNewBest).toBe(true);
    expect(first.best.bestStrokes).toBe(31);

    const worse = recordPersonalBest('coastal-breeze', 34, 28, store);
    expect(worse.isNewBest).toBe(false);
    expect(worse.best.bestStrokes).toBe(31);

    const better = recordPersonalBest('coastal-breeze', 26, 28, store);
    expect(better.isNewBest).toBe(true);
    expect(better.best.bestStrokes).toBe(26);
    expect(loadPersonalBest('coastal-breeze', store)?.bestStrokes).toBe(26);
  });

  it('enforces classic Turn-Based honor order (furthest from cup putts next) and hole completion', () => {
    const order = ['p1', 'p2', 'p3'];
    const cup: [number, number, number] = [0, 0, -5];
    const tee: [number, number, number] = [0, 0, 5];

    // All at tee -> deterministic turnOrder[0]
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, {})
    ).toBe('p1');

    // p1 hits close (-4), p2 is further (+2), p3 is still at tee (+5) -> p3 goes next!
    const balls = {
      p1: {
        holeIndex: 0,
        position: [0, 0, -4] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        lastStrokeId: 's1',
      },
      p2: {
        holeIndex: 0,
        position: [0, 0, 2] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        lastStrokeId: 's2',
      },
    };
    expect(pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls)).toBe('p3');

    // Once p3 sinks and p2 hits stroke cap (par 3 + 5 = 8), only p1 remains!
    const scores = {
      p1: { strokesByHole: { 0: 1 }, sunkByHole: { 0: false } },
      p2: { strokesByHole: { 0: 8 }, sunkByHole: { 0: false } },
      p3: { strokesByHole: { 0: 2 }, sunkByHole: { 0: true } },
    };
    expect(isHoleComplete(order, 0, 3, 5, scores, balls)).toBe(false);
    expect(pickNextTurnPlayer(order, 0, 3, 5, cup, tee, scores, balls)).toBe(
      'p1'
    );
    expect(pickSkipTurnPlayer(order, 'p3', 0, 3, 5, scores, balls)).toBe('p1');

    // Once p1 sinks too, hole completes and next turn is null!
    scores.p1.sunkByHole[0] = true;
    expect(isHoleComplete(order, 0, 3, 5, scores, balls)).toBe(true);
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, scores, balls)
    ).toBeNull();

    // Putt lock checks
    expect(
      canLocalPlayerPutt({
        phase: 'playing',
        mode: 'turn_based',
        activeTurnClientId: 'p2',
        localClientId: 'p1',
        localSunk: false,
        localStrokes: 1,
        par: 3,
        maxStrokesOverPar: 5,
      })
    ).toBe(false);
    expect(
      canLocalPlayerPutt({
        phase: 'playing',
        mode: 'simultaneous',
        activeTurnClientId: null,
        localClientId: 'p1',
        localSunk: false,
        localStrokes: 2,
        par: 3,
        maxStrokesOverPar: 5,
      })
    ).toBe(true);
  });

  it('progresses a SoloMatchSession through all 9 holes of Coastal Breeze and saves personal best', () => {
    const course = createCoastalBreezeCourse();
    const store = makeMemoryStorage();
    const solo = new SoloMatchSession(course, 'solo', 5, 1000);

    for (let h = 0; h < course.holes.length - 1; h++) {
      expect(solo.holeIndex).toBe(h);
      expect(solo.phase).toBe('playing');
      expect(
        solo.completeCurrentHole(course.holes[h].par, false, store)
      ).toBe('hole_summary');
      expect(solo.advanceToNextHole()).toBe(true);
    }

    const lastIdx = course.holes.length - 1;
    expect(solo.holeIndex).toBe(lastIdx);
    expect(
      solo.completeCurrentHole(course.holes[lastIdx].par, false, store)
    ).toBe('course_complete');

    expect(solo.isNewPersonalBest).toBe(true);
    const totalPar = course.holes.reduce((s, h) => s + h.par, 0);
    expect(solo.personalBest?.bestStrokes).toBe(totalPar);
  });

  it('reconciles turn ownership and hole completion cleanly when a player leaves mid-hole', () => {
    const cup: [number, number, number] = [0, 0, -6];
    const tee: [number, number, number] = [0, 0, 4];

    // Turn-based: p1 is active turn holder, then p1 leaves the room!
    // p2 and p3 remain unfinished -> turn must immediately hand off to furthest remaining player (p3).
    const afterActiveLeaves = reconcileMatchProgress({
      mode: 'turn_based',
      turnOrder: ['p1', 'p2', 'p3'],
      presentPlayerIds: ['p2', 'p3'],
      activeTurnClientId: 'p1',
      holeIndex: 0,
      par: 3,
      maxStrokesOverPar: 5,
      cupPosition: cup,
      teePosition: tee,
      scores: {},
      committedBalls: {
        p2: {
          holeIndex: 0,
          position: [0, 0, -2],
          atRest: true,
          sunk: false,
          strokeCount: 1,
          lastStrokeId: 'p2-0-1',
        },
        p3: {
          holeIndex: 0,
          position: [0, 0, 2],
          atRest: true,
          sunk: false,
          strokeCount: 1,
          lastStrokeId: 'p3-0-1',
        },
      },
    });
    expect(afterActiveLeaves.holeComplete).toBe(false);
    expect(afterActiveLeaves.shouldAdvanceTurn).toBe(true);
    expect(afterActiveLeaves.nextTurnClientId).toBe('p3');

    // Simultaneous: p2 already sunk, p3 hasn't sunk yet -> p3 leaves!
    // All remaining players ([p2]) are finished -> hole completes cleanly.
    const afterUnfinishedLeaves = reconcileMatchProgress({
      mode: 'simultaneous',
      turnOrder: ['p2', 'p3'],
      presentPlayerIds: ['p2'],
      activeTurnClientId: null,
      holeIndex: 0,
      par: 3,
      maxStrokesOverPar: 5,
      cupPosition: cup,
      teePosition: tee,
      scores: {
        p2: { strokesByHole: { 0: 2 }, sunkByHole: { 0: true } },
      },
      committedBalls: {},
    });
    expect(afterUnfinishedLeaves.holeComplete).toBe(true);
    expect(afterUnfinishedLeaves.activeRoster).toEqual(['p2']);
  });

  it('fades nearby player avatars smoothly to opacity 0 to prevent blocking vision', () => {
    expect(computeAvatarProximityAlpha(0)).toBe(0);
    expect(computeAvatarProximityAlpha(AVATAR_FADE_NEAR_M)).toBe(0);
    const mid = (AVATAR_FADE_NEAR_M + AVATAR_FADE_FAR_M) * 0.5;
    expect(computeAvatarProximityAlpha(mid)).toBeCloseTo(0.5, 4);
    expect(computeAvatarProximityAlpha(AVATAR_FADE_FAR_M)).toBe(1);
    expect(computeAvatarProximityAlpha(4.0)).toBe(1);
  });

  it('prevents skipping an active player turn while shooting or recently aiming/moving near their ball', () => {
    // 1. Ball currently rolling -> cannot skip!
    const whileRolling = evaluateSkipTurnEligibility({
      nowMs: 50_000,
      turnStartedAtMs: 10_000,
      lastActivityAtMs: 10_000,
      ballMoving: true,
    });
    expect(whileRolling.canSkip).toBe(false);
    expect(whileRolling.reason).toBe('active_shot');

    // 2. Player aimed / moved near ball 3 seconds ago -> cannot skip, reports 9s remaining
    const recentAim = evaluateSkipTurnEligibility({
      nowMs: 50_000,
      turnStartedAtMs: 20_000,
      lastActivityAtMs: 47_000,
      ballMoving: false,
    });
    expect(recentAim.canSkip).toBe(false);
    expect(recentAim.reason).toBe('recent_activity');
    expect(recentAim.waitSec).toBe(9);

    // 3. Inactive for >= TURN_SKIP_INACTIVITY_MS -> skip unlocks!
    const inactive = evaluateSkipTurnEligibility({
      nowMs: 50_000 + TURN_SKIP_INACTIVITY_MS,
      turnStartedAtMs: 20_000,
      lastActivityAtMs: 47_000,
      ballMoving: false,
    });
    expect(inactive.canSkip).toBe(true);
    expect(inactive.waitSec).toBe(0);
    expect(inactive.reason).toBe('eligible');
  });
});
