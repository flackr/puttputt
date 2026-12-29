import {
  BotHolePlanner,
  BotMatchController,
  assignBotAliases,
  createBotPlayerSpec,
  isBotClientId,
  pickUniqueBotBallColor,
  reconcileBotBallColors,
  type BotStrikeCommand,
} from '../../src/ai/index.ts';
import type { CourseDefinition } from '../../src/course/schema.ts';
import { SoloMatchSession } from '../../src/game/match-controller.ts';
import { resolveNextHostClientId } from '../../src/multiplayer/state-sync.ts';

function makeBotTestCourse(): CourseDefinition {
  return {
    version: 1,
    id: 'test-bots-course',
    name: 'Bot Test Course',
    author: 'Test',
    theme: 'meadow',
    environment: {
      skyColor: '#87ceeb',
      groundColor: '#56a352',
      waterLevel: -2.0,
    },
    holes: [
      {
        id: 'hole-1',
        name: 'Warmup',
        par: 2,
        oobMinY: -1.5,
        tee: { position: [0, 0, -0.6], yawDeg: 0 },
        cups: [{ id: 'cup-1', position: [0, 0, -4.6], radius: 0.054 }],
        pieces: [
          {
            id: 'p1',
            kind: 'straight',
            length: 6,
            width: 2.0,
            position: [0, 0, 0],
            yawDeg: 0,
            material: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: true,
            bumperFront: true,
          },
        ],
        splines: [],
        polygons: [],
        obstacles: [],
        props: [],
      },
      {
        id: 'hole-2',
        name: 'Second Hole',
        par: 3,
        oobMinY: -1.5,
        tee: { position: [0, 0, -0.6], yawDeg: 0 },
        cups: [{ id: 'cup-2', position: [0, 0, -4.6], radius: 0.054 }],
        pieces: [
          {
            id: 'p2',
            kind: 'straight',
            length: 6,
            width: 2.0,
            position: [0, 0, 0],
            yawDeg: 0,
            material: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: true,
            bumperFront: true,
          },
        ],
        splines: [],
        polygons: [],
        obstacles: [],
        props: [],
      },
    ],
  };
}

describe('Phase 3 Playable AI Bots', () => {
  test('assignBotAliases names single bots cleanly and numbers duplicates per skill tier', () => {
    const b1 = createBotPlayerSpec('beginner', [], ['#ffffff'], 100);
    const b2 = createBotPlayerSpec('average', [b1], ['#ffffff'], 101);
    const b3 = createBotPlayerSpec('pro', [b1, b2], ['#ffffff'], 102);

    const singleEach = assignBotAliases([b1, b2, b3]);
    expect(singleEach.map((b) => b.alias)).toEqual([
      'GreenBot',
      'ParBot',
      'ProBot',
    ]);

    const b4 = createBotPlayerSpec('beginner', singleEach, ['#ffffff'], 103);
    const withDup = assignBotAliases([...singleEach, b4]);
    expect(withDup.map((b) => b.alias)).toEqual([
      'GreenBot1',
      'ParBot',
      'ProBot',
      'GreenBot2',
    ]);

    // Removing GreenBot1 collapses the remaining beginner back to GreenBot
    const afterRemove = assignBotAliases(withDup.filter((b) => b.id !== b1.id));
    expect(afterRemove.map((b) => b.alias)).toEqual([
      'ParBot',
      'ProBot',
      'GreenBot',
    ]);
  });

  test('bots pick distinct unused ball colors and reconcile if a human copies their color', () => {
    const humanColors = ['#ffffff', '#ef4444'];
    const bots = [];
    for (let i = 0; i < 5; i++) {
      const tier = i % 3 === 0 ? 'beginner' : i % 3 === 1 ? 'average' : 'pro';
      bots.push(createBotPlayerSpec(tier, bots, humanColors, 200 + i));
    }

    const allColors = new Set([
      ...humanColors,
      ...bots.map((b) => b.ballColor.toLowerCase()),
    ]);
    expect(allColors.size).toBe(humanColors.length + bots.length);

    // Human switches to match bot[0]'s ball color -> reconcile shifts bot[0] to a fresh swatch
    const copiedColor = bots[0].ballColor;
    const { bots: reconciled, changed } = reconcileBotBallColors(bots, [
      ...humanColors,
      copiedColor,
    ]);
    expect(changed).toBe(true);
    expect(reconciled[0].ballColor.toLowerCase()).not.toBe(
      copiedColor.toLowerCase()
    );
    expect(pickUniqueBotBallColor(['#ffffff'])).not.toBe('#ffffff');
  });

  test('resolveNextHostClientId never elects an AI bot as room host', () => {
    const bot = createBotPlayerSpec('pro', [], ['#ffffff'], 300);
    expect(isBotClientId(bot.id)).toBe(true);
    expect(resolveNextHostClientId('', [bot.id, 'human-peer-1'])).toBe(
      'human-peer-1'
    );
    expect(resolveNextHostClientId(bot.id, [bot.id, 'human-peer-2'])).toBe(
      'human-peer-2'
    );
  });

  test('BotHolePlanner caches a hole once and plans skill-appropriate shots', () => {
    const course = makeBotTestCourse();
    const planner = new BotHolePlanner();
    const info = planner.prepareHole('test-bots:0:hole-1', course, 0);
    expect(info.routeCount).toBeGreaterThanOrEqual(1);

    for (const skill of ['pro', 'average', 'beginner'] as const) {
      const shot = planner.planShot({
        holeKey: 'test-bots:0:hole-1',
        skill,
        position: [0, 0.022, -0.6],
        ridingOwnerId: null,
        obstacleTimeSec: 0,
        strokeIndex: 0,
        seed: 12345,
      });
      expect(Number.isFinite(shot.aimYawRad)).toBe(true);
      expect(shot.clubSpeed).toBeGreaterThan(0.2);
    }
    planner.dispose();
  });

  test('BotMatchController staggers simultaneous openings, swings, and produces avatar poses', () => {
    const ctrl = new BotMatchController();
    const b1 = createBotPlayerSpec('pro', [], ['#ffffff'], 400);
    const b2 = createBotPlayerSpec('beginner', [b1], ['#ffffff'], 401);
    const roster = assignBotAliases([b1, b2]);
    const tee: [number, number, number] = [0, 0, -0.6];
    const cup: [number, number, number] = [0, 0, -4.6];

    ctrl.syncRoster(roster, 'session:0', 'simultaneous', tee);

    const strikes: Array<{ cmd: BotStrikeCommand; tSec: number }> = [];
    const struckIds = new Set<string>();
    let sawSwingingPose = false;

    for (let step = 0; step < 600; step++) {
      const tSec = step * (1 / 60);
      ctrl.step({
        dt: 1 / 60,
        nowMs: tSec * 1000,
        mode: 'simultaneous',
        ballCollisions: false,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: tSec,
        activeTurnClientId: null,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: (id) => ({
          position: [0, 0.022, -0.6],
          atRest: !struckIds.has(id),
          sunk: struckIds.has(id),
          strokeCount: struckIds.has(id) ? 1 : 0,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          ctrl.receiveShotPlan(
            req.botId,
            { aimYawRad: 0, clubSpeed: 2.1, releaseTimeSec: tSec },
            'simultaneous'
          );
        },
        onStrike: (cmd) => {
          struckIds.add(cmd.botId);
          strikes.push({ cmd, tSec });
        },
      });

      for (const b of roster) {
        if (ctrl.getBotPhase(b.id) === 'swinging') {
          const pose = ctrl.computeBotPose(b.id, [0, 0.022, -0.6], cup);
          if (pose && pose.puttingActive) sawSwingingPose = true;
        }
      }
      if (strikes.length === 2) break;
    }

    expect(strikes.length).toBe(2);
    expect(sawSwingingPose).toBe(true);
    // Simultaneous bots must be staggered (not both firing at t=0!)
    expect(strikes[0].tSec).toBeGreaterThan(1.5);
    expect(Math.abs(strikes[1].tSec - strikes[0].tSec)).toBeGreaterThan(0.5);
    // Unified physical putter velocity points along -Z (aimYawRad = 0)
    expect(strikes[0].cmd.velocity[2]).toBeLessThan(-1.0);
  });

  test('SoloMatchSession supports adding and removing bots mid-match cleanly', () => {
    const course = makeBotTestCourse();
    const bot = createBotPlayerSpec('average', [], ['#ffffff'], 500);
    const session = new SoloMatchSession(course, 'solo-player', 5, 1000, {
      bots: [bot],
      mode: 'turn_based',
      ballCollisions: true,
    });
    const tee = course.holes[0].tee.position;
    const cup = course.holes[0].cups[0].position;

    expect(session.hasBots()).toBe(true);
    expect(session.turnOrder).toContain(bot.id);

    // Human sinks hole 1 -> still playing while waiting for bot!
    const phaseAfterHuman = session.commitBallState(
      'solo-player',
      {
        position: cup,
        atRest: true,
        sunk: true,
        strokeCount: 1,
        strokeId: 'solo-0-1',
      },
      cup,
      tee
    );
    expect(phaseAfterHuman).toBe('playing');
    expect(session.activeTurnClientId).toBe(bot.id);

    // Removing the unfinished bot mid-match immediately completes the hole!
    const removed = session.removeBotMidMatch(bot.id, cup, tee);
    expect(removed).toBe(true);
    expect(session.phase).toBe('hole_summary');

    // Adding a fresh bot mid-match on Hole 2 registers it cleanly
    session.advanceToNextHole();
    const bot2 = createBotPlayerSpec('pro', [], ['#ffffff'], 501);
    session.addBotMidMatch(bot2, course.holes[1].tee.position);
    expect(session.bots.map((b) => b.alias)).toEqual(['ProBot']);
    expect(session.turnOrder).toContain(bot2.id);
  });
});
