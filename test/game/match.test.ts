import { describe, expect, it } from '@jest/globals';
import { createBotPlayerSpec } from '../../src/ai/bot-roster.ts';
import type { StorageLike } from '../../src/core/settings.ts';
import {
  createNewCustomCourse,
  createStarterHole,
} from '../../src/course/storage.ts';
import {
  SoloMatchSession,
  TURN_SKIP_INACTIVITY_MS,
  canLocalPlayerPutt,
  computeHoleTurnOrder,
  evaluateSkipTurnEligibility,
  isBallPlacedOnHole,
  isHoleComplete,
  pickNextTurnPlayer,
  pickSkipTurnPlayer,
  reconcileMatchProgress,
  shouldNotifyLocalTurnStart,
} from '../../src/game/match-controller.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';
import {
  AVATAR_FADE_FAR_M,
  AVATAR_FADE_NEAR_M,
  AvatarManager,
  computeAvatarProximityAlpha,
} from '../../src/scene/avatars.ts';
import { BallVisual } from '../../src/scene/ball-visuals.ts';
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

  it('progresses a SoloMatchSession through a 9-hole course and saves personal best', () => {
    const course = createNewCustomCourse('Synthetic 9-Hole');
    for (let i = 1; i < 9; i++) {
      course.holes.push(createStarterHole(i));
    }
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
    // Walk / VR uses a tighter fade range so players can stand closer face-to-face
    expect(computeAvatarProximityAlpha(1.2, 'walk')).toBe(1);
    expect(computeAvatarProximityAlpha(0.4, 'walk')).toBe(0);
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

  it('orders Turn-Based tee-off by best (lowest) previous-hole score and preserves honors on ties', () => {
    const scores = {
      alice: { strokesByHole: { 0: 4, 1: 2 }, sunkByHole: { 0: true, 1: true } },
      bob: { strokesByHole: { 0: 2, 1: 2 }, sunkByHole: { 0: true, 1: true } },
      charlie: { strokesByHole: { 0: 3, 1: 5 }, sunkByHole: { 0: true, 1: true } },
    };

    // Hole 1: Bob scored 2, Charlie scored 3, Alice scored 4 -> Bob goes first!
    const hole1Order = computeHoleTurnOrder({
      holeIndex: 1,
      presentPlayerIds: ['alice', 'bob', 'charlie'],
      prevTurnOrder: ['alice', 'bob', 'charlie'],
      scores,
    });
    expect(hole1Order).toEqual(['bob', 'charlie', 'alice']);

    // Hole 2: Bob and Alice tied with 2 on Hole 1 -> Bob had prior honors ahead of Alice, so Bob retains 1st!
    const hole2Order = computeHoleTurnOrder({
      holeIndex: 2,
      presentPlayerIds: ['alice', 'bob', 'charlie'],
      prevTurnOrder: hole1Order,
      scores,
    });
    expect(hole2Order).toEqual(['bob', 'alice', 'charlie']);
  });

  it('keeps VR avatar nameplates strictly vertical in world space regardless of head tilt or roll', () => {
    const avatars = new AvatarManager();
    // Remote player tilts & rolls their head sharply (pitch + roll quaternion)
    avatars.syncPeers([
      {
        clientId: 'bob',
        alias: 'Bob',
        avatarColor: '#38bdf8',
        headPos: [0, 1.6, -2],
        headQuat: [0.35, 0.2, 0.45, 0.8],
        speaking: true,
      },
    ]);
    avatars.update(0.1, 1.0, [2, 1.6, 2]);

    const root = avatars.group.children[0];
    // Nameplate is a direct child of avatar root (NOT headGroup!) with zero X/Z tilt
    const namePlate = root.children.find(
      (c) => c.renderOrder === 20
    );
    expect(namePlate).toBeDefined();
    expect(namePlate!.rotation.x).toBe(0);
    expect(namePlate!.rotation.z).toBe(0);
    expect(namePlate!.position.y).toBeCloseTo(1.6 + 0.38, 3);
    // Pure yaw pointing from Bob (0, -2) toward viewer (2, 2)
    expect(namePlate!.rotation.y).toBeCloseTo(Math.atan2(2, 4), 4);
    avatars.dispose();
  });

  it('elevates and conforms the aiming guideline above uphill terrain slopes', () => {
    const visual = new BallVisual('#ffffff');
    const restingBall = {
      id: 'local',
      position: [0, BALL_RADIUS + 0.001, 0] as [number, number, number],
      velocity: [0, 0, 0] as [number, number, number],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 0] as [number, number, number],
      previousSafePositions: [] as Array<[number, number, number]>,
      atRest: true,
      sunk: false,
      inCup: false,
      inPlay: true,
      sunkCupId: null,
      grounded: true,
      groundNormal: [0, 1, 0] as [number, number, number],
      groundMaterial: 'fairway' as const,
      sleepTimer: 0,
      slowSettleTimer: 0,
      cupSettleTimer: 0,
      stuckAnchorPos: [0, BALL_RADIUS + 0.001, 0] as [number, number, number],
      stuckTimer: 0,
      boostTimeUsed: 0,
      strikeCooldown: 0,
      rimSoundCooldown: 0,
      strokes: 0,
    };

    // Uphill ramp rising along -Z: groundY = -z * 0.25
    const uphillSampler = (_x: number, z: number) => Math.max(0, -z * 0.25);
    visual.update(restingBall, 1 / 60, 0, [], uphillSampler);

    const aimLine = visual.group.children.find(
      (c) => c.renderOrder === 5
    ) as unknown as {
      visible: boolean;
      frustumCulled: boolean;
      geometry: { attributes: { position: { array: Float32Array; count: number } } };
    };
    expect(aimLine).toBeDefined();
    expect(aimLine.visible).toBe(true);
    expect(aimLine.frustumCulled).toBe(false);

    const arr = aimLine.geometry.attributes.position.array;
    const count = aimLine.geometry.attributes.position.count;
    expect(count).toBeGreaterThanOrEqual(5);
    // Every vertex along the uphill guideline must sit strictly ABOVE the sloped ground!
    for (let i = 0; i < count; i++) {
      const y = arr[i * 3 + 1];
      const z = arr[i * 3 + 2];
      const groundY = uphillSampler(0, z);
      expect(y).toBeGreaterThan(groundY + 0.015);
    }
    visual.dispose();
  });

  it('keeps waiting players off the tee in Turn-Based mode until their turn, while placing all balls in Simultaneous', () => {
    // Turn-Based opening tee: Alice is up -> placed; Bob is waiting -> NOT placed!
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'alice',
        activeTurnClientId: 'alice',
        strokeCount: 0,
        lastStrokeId: null,
        sunk: false,
      })
    ).toBe(true);
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'bob',
        activeTurnClientId: 'alice',
        strokeCount: 0,
        lastStrokeId: null,
        sunk: false,
      })
    ).toBe(false);

    // Once Alice has taken a stroke and turn hands off to Bob, BOTH Alice and Bob are placed!
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'alice',
        activeTurnClientId: 'bob',
        strokeCount: 1,
        lastStrokeId: 'alice-0-1',
        sunk: false,
      })
    ).toBe(true);
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'bob',
        activeTurnClientId: 'bob',
        strokeCount: 0,
        lastStrokeId: null,
        sunk: false,
      })
    ).toBe(true);

    // Simultaneous mode: everyone's ball is placed immediately on the tee
    expect(
      isBallPlacedOnHole({
        mode: 'simultaneous',
        holeIndex: 0,
        clientId: 'bob',
        activeTurnClientId: null,
        strokeCount: 0,
        lastStrokeId: null,
        sunk: false,
      })
    ).toBe(true);
  });

  it('excludes in-progress unfinished holes from total score & relative-to-par while showing finished players accurately', () => {
    const rows = buildScorecardRows(
      [
        {
          clientId: 'alice',
          alias: 'Alice',
          ballColor: '#ffffff',
          avatarColor: '#38bdf8',
          isLocal: true,
        },
        {
          clientId: 'bob',
          alias: 'Bob',
          ballColor: '#f59e0b',
          avatarColor: '#f59e0b',
          isLocal: false,
        },
      ],
      {
        // Alice took 1 stroke (still playing Hole 1); Bob finished Hole 1 in 2 strokes!
        alice: { strokesByHole: { 0: 1 }, sunkByHole: { 0: false } },
        bob: { strokesByHole: { 0: 2 }, sunkByHole: { 0: true } },
      },
      [3, 3]
    );

    expect(rows[0].clientId).toBe('bob');
    expect(rows[0].totalStrokes).toBe(2);
    expect(rows[0].relativeLabel).toBe('-1');
    expect(rows[0].sunkByHole[0]).toBe(true);

    expect(rows[1].clientId).toBe('alice');
    expect(rows[1].strokesByHole[0]).toBe(1);
    expect(rows[1].sunkByHole[0]).toBe(false);
    expect(rows[1].totalStrokes).toBe(0);
    expect(rows[1].relativeLabel).toBe('—');
  });

  it('computes ranked scoring mode using competition hole ranks (1, 1, 3) while comparing actual putts to par', () => {
    const players = [
      {
        clientId: 'alice',
        alias: 'Alice',
        ballColor: '#ffffff',
        avatarColor: '#38bdf8',
        isLocal: true,
      },
      {
        clientId: 'bob',
        alias: 'Bob',
        ballColor: '#f59e0b',
        avatarColor: '#f59e0b',
        isLocal: false,
      },
      {
        clientId: 'carol',
        alias: 'Carol',
        ballColor: '#ec4899',
        avatarColor: '#ec4899',
        isLocal: false,
      },
    ];

    // Hole 1 (Par 3): Alice=2, Bob=2, Carol=4 -> ranks: Alice 1, Bob 1, Carol 3
    // Hole 2 (Par 3): Alice=7 (blowout!), Bob=3, Carol=2 -> ranks: Carol 1, Bob 2, Alice 3
    // Totals:
    //  - Bob:   1 + 2 = 3 pts  (5 putts -> -1 vs par 6) -> Overall #1
    //  - Carol: 3 + 1 = 4 pts  (6 putts -> E vs par 6)  -> Overall #2 (tied on 4 pts)
    //  - Alice: 1 + 3 = 4 pts  (9 putts -> +3 vs par 6) -> Overall #2 (tied on 4 pts)
    const rows = buildScorecardRows(
      players,
      {
        alice: {
          strokesByHole: { 0: 2, 1: 7 },
          sunkByHole: { 0: true, 1: true },
        },
        bob: {
          strokesByHole: { 0: 2, 1: 3 },
          sunkByHole: { 0: true, 1: true },
        },
        carol: {
          strokesByHole: { 0: 4, 1: 2 },
          sunkByHole: { 0: true, 1: true },
        },
      },
      [3, 3],
      'ranked'
    );

    const byId = Object.fromEntries(rows.map((r) => [r.clientId, r]));

    // Hole 1 competition ranks: 1, 1, 3
    expect(byId.alice.holeScoreByHole).toEqual([1, 3]);
    expect(byId.bob.holeScoreByHole).toEqual([1, 2]);
    expect(byId.carol.holeScoreByHole).toEqual([3, 1]);

    // Total ranked scores (lowest wins)
    expect(byId.bob.totalScore).toBe(3);
    expect(byId.carol.totalScore).toBe(4);
    expect(byId.alice.totalScore).toBe(4);

    // Overall standings & tie ranks
    expect(rows[0].clientId).toBe('bob');
    expect(rows[0].rank).toBe(1);
    expect(byId.carol.rank).toBe(2);
    expect(byId.alice.rank).toBe(2);

    // Par comparison ALWAYS reflects real putts vs par (NOT rank points!)
    expect(byId.bob.totalStrokes).toBe(5);
    expect(byId.bob.relativeToPar).toBe(-1);
    expect(byId.bob.relativeLabel).toBe('-1');
    expect(byId.carol.totalStrokes).toBe(6);
    expect(byId.carol.relativeToPar).toBe(0);
    expect(byId.carol.relativeLabel).toBe('E');
    expect(byId.alice.totalStrokes).toBe(9);
    expect(byId.alice.relativeToPar).toBe(3);
    expect(byId.alice.relativeLabel).toBe('+3');
  });

  it('waits to finalize current hole ranks until all players finish the hole in ranked mode', () => {
    const players = [
      {
        clientId: 'alice',
        alias: 'Alice',
        ballColor: '#ffffff',
        avatarColor: '#38bdf8',
        isLocal: true,
      },
      {
        clientId: 'bob',
        alias: 'Bob',
        ballColor: '#f59e0b',
        avatarColor: '#f59e0b',
        isLocal: false,
      },
    ];

    // Hole 1 complete (Alice 2, Bob 3 -> ranks 1, 2); Hole 2 mid-play (Alice sunk in 4, Bob still putting)
    const rows = buildScorecardRows(
      players,
      {
        alice: {
          strokesByHole: { 0: 2, 1: 4 },
          sunkByHole: { 0: true, 1: true },
        },
        bob: {
          strokesByHole: { 0: 3, 1: 1 },
          sunkByHole: { 0: true, 1: false },
        },
      },
      [3, 3],
      'ranked'
    );

    const byId = Object.fromEntries(rows.map((r) => [r.clientId, r]));
    // Hole 1 is ranked (1 vs 2), Hole 2 stays pending (null) until Bob finishes!
    expect(byId.alice.holeScoreByHole).toEqual([1, null]);
    expect(byId.bob.holeScoreByHole).toEqual([2, null]);
    expect(byId.alice.totalScore).toBe(1);
    expect(byId.bob.totalScore).toBe(2);
    // Real putts vs par still reflect Alice's 2 finished holes (2+4=6 vs par 6 -> E)
    expect(byId.alice.relativeLabel).toBe('E');
  });

  it('announces Your Turn whenever the local player is first on a new or restarted hole', () => {
    // 1. Starting Hole 1 from Clubhouse as first player -> notifies!
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 0,
        matchId: 'm1',
        holeStartedAtMs: 1000,
        activeTurnClientId: 'alice',
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'clubhouse',
        prevHoleIndex: -1,
        prevMatchId: '',
        prevHoleStartedAtMs: 0,
        prevIsLocalTurn: true,
      })
    ).toBe(true);

    // Second player on Hole 1 -> does NOT notify!
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 0,
        matchId: 'm1',
        holeStartedAtMs: 1000,
        activeTurnClientId: 'alice',
        localClientId: 'bob',
        localSunk: false,
        prevPhase: 'clubhouse',
        prevHoleIndex: -1,
        prevMatchId: '',
        prevHoleStartedAtMs: 0,
        prevIsLocalTurn: true,
      })
    ).toBe(false);

    // 2. Advancing from Hole 1 hole_summary -> Hole 2 playing as first player -> notifies!
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 1,
        matchId: 'm1',
        holeStartedAtMs: 2000,
        activeTurnClientId: 'alice',
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'hole_summary',
        prevHoleIndex: 0,
        prevMatchId: 'm1',
        prevHoleStartedAtMs: 1000,
        prevIsLocalTurn: true,
      })
    ).toBe(true);

    // 3. Host jumping directly from Hole 1 playing -> Hole 2 playing as first player -> notifies!
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 1,
        matchId: 'm1',
        holeStartedAtMs: 3000,
        activeTurnClientId: 'alice',
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'playing',
        prevHoleIndex: 0,
        prevMatchId: 'm1',
        prevHoleStartedAtMs: 1000,
        prevIsLocalTurn: true,
      })
    ).toBe(true);

    // 4. Replaying the same hole (Play Again with new matchId / holeStartedAtMs) -> notifies!
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 0,
        matchId: 'm2',
        holeStartedAtMs: 4000,
        activeTurnClientId: 'alice',
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'playing',
        prevHoleIndex: 0,
        prevMatchId: 'm1',
        prevHoleStartedAtMs: 1000,
        prevIsLocalTurn: true,
      })
    ).toBe(true);

    // 5. Intermediate snapshot with activeTurnClientId === null does NOT notify prematurely
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 1,
        matchId: 'm1',
        holeStartedAtMs: 2000,
        activeTurnClientId: null,
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'hole_summary',
        prevHoleIndex: 0,
        prevMatchId: 'm1',
        prevHoleStartedAtMs: 1000,
        prevIsLocalTurn: true,
      })
    ).toBe(false);

    // 6. Redundant snapshot during the same active turn on the same hole does NOT re-notify
    expect(
      shouldNotifyLocalTurnStart({
        mode: 'turn_based',
        phase: 'playing',
        holeIndex: 1,
        matchId: 'm1',
        holeStartedAtMs: 2000,
        activeTurnClientId: 'alice',
        localClientId: 'alice',
        localSunk: false,
        prevPhase: 'playing',
        prevHoleIndex: 1,
        prevMatchId: 'm1',
        prevHoleStartedAtMs: 2000,
        prevIsLocalTurn: true,
      })
    ).toBe(false);
  });

  it('keeps knocked-out Turn-Based balls off the course until the player’s next turn', () => {
    // Charlie took 1 stroke and was knocked OOB by Alice -> offCourseUntilTurn = true.
    // While it is Bob's turn, Charlie's ball stays OFF the course (not visible or collidable).
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: 'bob',
        strokeCount: 2,
        lastStrokeId: 'alice-0-1',
        sunk: false,
        moving: false,
        offCourseUntilTurn: true,
      })
    ).toBe(false);

    // As soon as it becomes Charlie's turn, Charlie's ball returns at its saved lie!
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: 'charlie',
        strokeCount: 2,
        lastStrokeId: 'alice-0-1',
        sunk: false,
        moving: false,
        offCourseUntilTurn: true,
      })
    ).toBe(true);

    // While actively rolling/falling off the course mid-shot, the ball stays visible so players see it go OOB
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: 'alice',
        strokeCount: 1,
        lastStrokeId: 'charlie-0-1',
        sunk: false,
        moving: true,
        offCourseUntilTurn: true,
      })
    ).toBe(true);

    // Once a player hits the stroke limit (in either Turn-Based or Simultaneous),
    // their settled ball is hidden off the course until the next hole!
    expect(
      isBallPlacedOnHole({
        mode: 'turn_based',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: 'charlie',
        strokeCount: 8,
        lastStrokeId: 'charlie-0-8',
        sunk: true,
        moving: false,
        hitStrokeCap: true,
      })
    ).toBe(false);
    expect(
      isBallPlacedOnHole({
        mode: 'simultaneous',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: null,
        strokeCount: 8,
        lastStrokeId: 'charlie-0-8',
        sunk: true,
        moving: false,
        hitStrokeCap: true,
      })
    ).toBe(false);
    // While the final stroke is still visibly rolling (e.g. during live shot / replay), keep it visible
    expect(
      isBallPlacedOnHole({
        mode: 'simultaneous',
        holeIndex: 0,
        clientId: 'charlie',
        activeTurnClientId: null,
        strokeCount: 8,
        lastStrokeId: 'charlie-0-8',
        sunk: true,
        moving: true,
        hitStrokeCap: true,
      })
    ).toBe(true);
  });

  it('lets every player tee off in order and loops through players tied on the tee (breaking ties by fewer putts)', () => {
    const order = ['p1', 'p2', 'p3'];
    const cup: [number, number, number] = [0, 0, -5];
    const tee: [number, number, number] = [0, 2, 5];
    const teeBall: [number, number, number] = [
      tee[0],
      tee[1] + BALL_RADIUS + 0.001,
      tee[2],
    ];

    // 1. Even if p1 bounces BEHIND the tee (farther than tee pad), p2 and p3
    // still get their opening tee shots in turnOrder before p1 shoots again.
    const p1BehindTee = {
      p1: {
        holeIndex: 0,
        position: [0, 2, 7] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        lastStrokeId: 'p1-0-1',
      },
      p2: {
        holeIndex: 0,
        position: teeBall,
        atRest: true,
        sunk: false,
        strokeCount: 0,
        lastStrokeId: null,
      },
      p3: {
        holeIndex: 0,
        position: teeBall,
        atRest: true,
        sunk: false,
        strokeCount: 0,
        lastStrokeId: null,
      },
    };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, p1BehindTee, 'p1')
    ).toBe('p2');

    // 2. If all players go OOB back onto the tee repeatedly, turns loop
    // cleanly p1 -> p2 -> p3 -> p1 -> p2 -> p3 instead of sticking on p1.
    const balls = {
      p1: {
        holeIndex: 0,
        position: teeBall,
        atRest: true,
        sunk: false,
        strokeCount: 2,
        lastStrokeId: 'p1-0-1',
      },
      p2: {
        holeIndex: 0,
        position: teeBall,
        atRest: true,
        sunk: false,
        strokeCount: 0,
        lastStrokeId: null,
      },
      p3: {
        holeIndex: 0,
        position: teeBall,
        atRest: true,
        sunk: false,
        strokeCount: 0,
        lastStrokeId: null,
      },
    };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p1')
    ).toBe('p2');

    balls.p2 = { ...balls.p2, strokeCount: 2, lastStrokeId: 'p2-0-1' };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p2')
    ).toBe('p3');

    balls.p3 = { ...balls.p3, strokeCount: 2, lastStrokeId: 'p3-0-1' };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p3')
    ).toBe('p1');

    // Round 2 of all-OOB on the tee: p1 now has 4 strokes, p2 & p3 have 2 -> p2 goes next!
    balls.p1 = { ...balls.p1, strokeCount: 4, lastStrokeId: 'p1-0-2' };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p1')
    ).toBe('p2');

    // p2 now has 4 strokes, p3 has 2 -> p3 goes next!
    balls.p2 = { ...balls.p2, strokeCount: 4, lastStrokeId: 'p2-0-2' };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p2')
    ).toBe('p3');

    // p3 now has 4 strokes -> all tied at 4 -> loops back to p1!
    balls.p3 = { ...balls.p3, strokeCount: 4, lastStrokeId: 'p3-0-2' };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, balls, 'p3')
    ).toBe('p1');

    // 3. Distance tie-breaker prefers fewer putts even away from the tee:
    // p1 (3 strokes) and p3 (1 stroke) are equidistant from the cup, while p2 is closer.
    const sameDistFairway = {
      p1: {
        holeIndex: 0,
        position: [3, 0, -5] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 3,
        lastStrokeId: 'p1-0-3',
      },
      p2: {
        holeIndex: 0,
        position: [0, 0, -4] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        lastStrokeId: 'p2-0-1',
      },
      p3: {
        holeIndex: 0,
        position: [-3, 0, -5] as [number, number, number],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        lastStrokeId: 'p3-0-1',
      },
    };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, sameDistFairway, 'p2')
    ).toBe('p3');

    // Once p3 also has 3 strokes (tied in both distance and strokes), rotation after p3 picks p1.
    sameDistFairway.p3 = { ...sameDistFairway.p3, strokeCount: 3 };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, sameDistFairway, 'p3')
    ).toBe('p1');

    // 4. When distances differ after everyone has teed off, furthest from cup still goes next.
    const distinctDist = {
      ...sameDistFairway,
      p1: { ...sameDistFairway.p1, position: [4, 0, -5] as [number, number, number] },
    };
    expect(
      pickNextTurnPlayer(order, 0, 3, 5, cup, tee, {}, distinctDist, 'p1')
    ).toBe('p1');

    // 5. If the active player leaves mid-hole while remaining players are tied on the tee,
    // reconciliation preserves turn rotation instead of resetting to index 0.
    const afterP2Leaves = reconcileMatchProgress({
      mode: 'turn_based',
      turnOrder: ['p1', 'p2', 'p3'],
      presentPlayerIds: ['p1', 'p3'],
      activeTurnClientId: 'p2',
      holeIndex: 0,
      par: 3,
      maxStrokesOverPar: 5,
      cupPosition: cup,
      teePosition: tee,
      scores: {},
      committedBalls: {
        p1: {
          holeIndex: 0,
          position: teeBall,
          atRest: true,
          sunk: false,
          strokeCount: 2,
          lastStrokeId: 'p1-0-1',
        },
        p3: {
          holeIndex: 0,
          position: teeBall,
          atRest: true,
          sunk: false,
          strokeCount: 2,
          lastStrokeId: 'p3-0-1',
        },
      },
    });
    expect(afterP2Leaves.nextTurnClientId).toBe('p3');
  });

  it('supports Spectator mode in SoloMatchSession and Turn-Based/Simultaneous hole completion', () => {
    const course = createNewCustomCourse('Spectate Test');
    course.holes = [createStarterHole(1), createStarterHole(2)];
    const bot1 = createBotPlayerSpec('pro', [], ['#ffffff'], 100);
    const bot2 = createBotPlayerSpec('beginner', [bot1], ['#ffffff'], 101);
    const tee = course.holes[0].tee.position;
    const cup = course.holes[0].cups[0].position;

    // 1. Start a Solo + Bots session while spectating: human is excluded from active players & turnOrder
    const session = new SoloMatchSession(course, 'solo-player', 5, 1000, {
      bots: [bot1, bot2],
      mode: 'turn_based',
      ballCollisions: true,
      spectator: true,
    });
    expect(session.localSpectating).toBe(true);
    expect(session.getAllPlayerIds()).toEqual([bot1.id, bot2.id]);
    expect(session.turnOrder).not.toContain('solo-player');
    expect(session.committedBalls['solo-player']).toBeUndefined();
    expect(
      canLocalPlayerPutt({
        phase: 'playing',
        mode: 'simultaneous',
        activeTurnClientId: null,
        localClientId: 'solo-player',
        localSunk: false,
        localStrokes: 0,
        par: 3,
        maxStrokesOverPar: 5,
        localSpectating: true,
      })
    ).toBe(false);

    // Hole finishes automatically as soon as BOTH bots sink (without human putting!)
    expect(
      session.commitBallState(
        bot1.id,
        { position: cup, atRest: true, sunk: true, strokeCount: 2, strokeId: 'b1-0-2' },
        cup,
        tee
      )
    ).toBe('playing');
    expect(
      session.commitBallState(
        bot2.id,
        { position: cup, atRest: true, sunk: true, strokeCount: 3, strokeId: 'b2-0-3' },
        cup,
        tee
      )
    ).toBe('hole_summary');

    // 2. Advance to Hole 2 -> still spectating; then join play mid-hole & toggle back to spectate!
    expect(session.advanceToNextHole()).toBe(true);
    expect(session.phase).toBe('playing');
    expect(session.committedBalls['solo-player']).toBeUndefined();

    const hole2Tee = course.holes[1].tee.position;
    const hole2Cup = course.holes[1].cups[0].position;

    // Join play mid-hole -> spawns resting ball & joins turnOrder
    session.setLocalSpectating(false, hole2Cup, hole2Tee);
    expect(session.localSpectating).toBe(false);
    expect(session.turnOrder).toContain('solo-player');
    expect(session.committedBalls['solo-player']).toBeDefined();

    // Both bots sink on Hole 2, but human is playing so hole stays open
    session.commitBallState(
      bot1.id,
      { position: hole2Cup, atRest: true, sunk: true, strokeCount: 2, strokeId: 'b1-1-2' },
      hole2Cup,
      hole2Tee
    );
    expect(
      session.commitBallState(
        bot2.id,
        { position: hole2Cup, atRest: true, sunk: true, strokeCount: 2, strokeId: 'b2-1-2' },
        hole2Cup,
        hole2Tee
      )
    ).toBe('playing');

    // Switching back to Spectator when all other active players have finished immediately finishes the course!
    const finalPhase = session.setLocalSpectating(true, hole2Cup, hole2Tee);
    expect(finalPhase).toBe('course_complete');
    expect(session.isNewPersonalBest).toBe(false);
  });
});
