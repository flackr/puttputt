import {
  BotHolePlanner,
  BotMatchController,
  HoleSimulator,
  assignBotAliases,
  createBotPlayerSpec,
  indexSolutionPath,
  isBotClientId,
  pickRiskAwareBotRoute,
  pickUniqueBotBallColor,
  projectOntoIndexedRoute,
  reconcileBotBallColors,
  resampleTrajectory,
  solveRecoveryShot,
  solveRouteRejoinShot,
  type AiSkillEvaluation,
  type BotResetCommand,
  type BotStrikeCommand,
  type DiscoveredSolution,
} from '../../src/ai/index.ts';
import { getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';
import { compileHole } from '../../src/course/compiler.ts';
import type { CourseDefinition } from '../../src/course/schema.ts';
import { FixedStepLoop } from '../../src/core/loop.ts';
import { SoloMatchSession } from '../../src/game/match-controller.ts';
import {
  MultiplayerPuttSimulator,
  type CompletedStrokeAudit,
} from '../../src/multiplayer/putt-simulator.ts';
import { resolveNextHostClientId } from '../../src/multiplayer/state-sync.ts';
import { FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';
import {
  AVATAR_FADE_NEAR_M,
  computeAvatarProximityAlpha,
} from '../../src/scene/avatars.ts';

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

  test('MultiplayerPuttSimulator emits onRemoteSimComplete for bots in Simultaneous + Collisions', () => {
    const course = makeBotTestCourse();
    const hole = course.holes[0];
    const compiled = compileHole(
      hole,
      course.environment.terrainColor,
      course.environment.groundColor
    );
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: hole.oobMinY,
      waterLevel: course.environment.waterLevel,
      gravity: compiled.gravity,
      ballCollisions: true,
    });
    world.spawnBall('local', compiled.tee.position);

    const audits: CompletedStrokeAudit[] = [];
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local',
      holeIndex: 0,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: hole.oobMinY,
      waterLevel: course.environment.waterLevel,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
      onRemoteSimComplete: (audit) => audits.push(audit),
    });
    sim.setMatchConfig('simultaneous', true, 'human-host');

    const botId = 'bot-pro-1';
    const fixedLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    sim.ingestPuttEvents(
      {
        [botId]: {
          strokeId: `${botId}-0-1`,
          seq: 1,
          clientId: botId,
          holeIndex: 0,
          kind: 'putt',
          hitTimeMs: 1000,
          obstacleTimeSec: 0,
          position: [0, 0.022, -0.6],
          velocity: [0, 0, -2.0],
          lastSafePosition: [0, 0.022, -0.6],
          impactSpeed: 1.4,
          sweetSpot: 1,
          strokeCount: 1,
        },
      },
      1000,
      0,
      fixedLoop
    );

    for (let f = 1; f <= 300 && audits.length === 0; f++) {
      sim.step(1 / 60, f / 60, fixedLoop);
    }

    expect(audits.length).toBe(1);
    expect(audits[0].shooterClientId).toBe(botId);
    expect(audits[0].finalBalls[botId]).toBeDefined();
    expect(audits[0].finalBalls[botId].strokes).toBe(1);
  });

  test('solveRecoveryShot banks around the Alpine Peaks H3 divider wall instead of hitting into it', () => {
    const alpine = getBuiltinCourseById('alpine-peaks')!;
    const sim = new HoleSimulator(alpine, 2);
    const behindWall: [number, number, number] = [1.8, 0.022, -5.0];
    const shot = solveRecoveryShot(sim, behindWall, null, 0);
    const out = sim.simulateShot(behindWall, shot, {
      simHz: 120,
      recordTrail: false,
    });
    expect(out.wentOob).toBe(false);
    // Must cross past the divider wall (z = -4) onto the cup side (z > -4)
    expect(out.endPos[2]).toBeGreaterThan(-4.0);
    expect(out.endGeodesicDist).toBeLessThan(1.5);
  });

  test('nearby player avatars fade close to the camera in putting mode and stay visible closer in walk/VR mode', () => {
    expect(AVATAR_FADE_NEAR_M).toBeGreaterThanOrEqual(0.8);
    expect(computeAvatarProximityAlpha(0.8, 'putting')).toBe(0);
    expect(computeAvatarProximityAlpha(1.4, 'putting')).toBeLessThan(0.35);
    expect(computeAvatarProximityAlpha(2.5, 'putting')).toBe(1);
    expect(computeAvatarProximityAlpha(1.2, 'walk')).toBe(1);
    expect(computeAvatarProximityAlpha(0.4, 'walk')).toBe(0);
  });

  test('BotMatchController does not wait on unrelated moving obstacles when needsTiming is false, and uses per-obstacle timingPeriodSec when true', () => {
    const bot = createBotPlayerSpec('pro', [], [], 901);
    const controller = new BotMatchController();
    const tee: [number, number, number] = [0, 0, 0];
    controller.syncRoster([bot], 'timing-test:0', 'turn_based', tee);

    const strikes: number[] = [];
    let planRequested = false;

    // 1. Shot with needsTiming=false on a hole with a 56.93s moving gondola
    //    must strike promptly (< 5s), NEVER waiting 57 seconds!
    for (let step = 0; step < 300 && strikes.length === 0; step++) {
      const tSec = 18.0 + step * 0.05;
      controller.step({
        dt: 0.05,
        nowMs: tSec * 1000,
        mode: 'turn_based',
        ballCollisions: false,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: true,
        obstaclePeriodSec: 56.93,
        liveObstacleSec: tSec,
        activeTurnClientId: bot.id,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: [0, 0.022, 0],
          atRest: true,
          sunk: false,
          strokeCount: 0,
          ridingOwnerId: null,
        }),
        onRequestPlan: () => {
          planRequested = true;
          controller.receiveShotPlan(
            bot.id,
            {
              aimYawRad: 0,
              clubSpeed: 2.0,
              releaseTimeSec: 12.0, // Already in the past!
              needsTiming: false,
            },
            'turn_based'
          );
        },
        onStrike: (cmd) => {
          strikes.push(cmd.obstacleTimeSec);
        },
      });
    }

    expect(planRequested).toBe(true);
    expect(strikes.length).toBe(1);
    expect(strikes[0] - 18.0).toBeLessThan(5.0);

    // 2. Shot with needsTiming=true and timingPeriodSec=1.4s must align cleanly
    //    within that specific 1.4s obstacle period (not the hole's 56.93s period).
    const controller2 = new BotMatchController();
    controller2.syncRoster([bot], 'timing-test:1', 'turn_based', tee);
    const timedStrikes: number[] = [];
    for (let step = 0; step < 300 && timedStrikes.length === 0; step++) {
      const tSec = 10.0 + step * 0.05;
      controller2.step({
        dt: 0.05,
        nowMs: tSec * 1000,
        mode: 'turn_based',
        ballCollisions: false,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: true,
        obstaclePeriodSec: 56.93,
        liveObstacleSec: tSec,
        activeTurnClientId: bot.id,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: [0, 0.022, 0],
          atRest: true,
          sunk: false,
          strokeCount: 0,
          ridingOwnerId: null,
        }),
        onRequestPlan: () => {
          controller2.receiveShotPlan(
            bot.id,
            {
              aimYawRad: 0,
              clubSpeed: 2.5,
              releaseTimeSec: 0.7, // phase 0.7 mod 1.4
              needsTiming: true,
              timingPeriodSec: 1.4,
            },
            'turn_based'
          );
        },
        onStrike: (cmd) => {
          timedStrikes.push(cmd.obstacleTimeSec);
        },
      });
    }

    expect(timedStrikes.length).toBe(1);
    expect(timedStrikes[0] - 10.0).toBeLessThan(6.5);
    const phaseAtImpact = ((timedStrikes[0] % 1.4) + 1.4) % 1.4;
    let phaseErr = Math.abs(phaseAtImpact - 0.7);
    if (phaseErr > 0.7) phaseErr = 1.4 - phaseErr;
    expect(phaseErr).toBeLessThan(0.25);
  });

  test('BotHolePlanner caches prewarmed holes and flags windmill timing only for shots through the windmill', () => {
    const cb = getBuiltinCourseById('coastal-breeze')!;
    const planner = new BotHolePlanner();

    // Non-blocking initHoleFast + prewarm caching
    const info5 = planner.initHoleFast('cb:4', cb, 4, false);
    expect(info5.hasMovingObstacles).toBe(true);
    expect(planner.hasCachedHole('cb:4')).toBe(true);

    // Step through background route discovery for Windmill Wharf (H5)
    let done = false;
    for (let i = 0; i < 500 && !done; i++) {
      done = planner.stepPendingSolve('cb:4');
    }
    expect(done).toBe(true);
    expect(planner.isHoleSolved('cb:4')).toBe(true);

    // Tee shot through the windmill must require timing using the windmill's ~1.37s blade period
    const teeShot = planner.planShot({
      holeKey: 'cb:4',
      skill: 'pro',
      position: [
        cb.holes[4].tee.position[0],
        cb.holes[4].tee.position[1] + 0.022,
        cb.holes[4].tee.position[2],
      ],
      ridingOwnerId: null,
      obstacleTimeSec: 12.0,
      strokeIndex: 0,
      seed: 101,
    });
    expect(teeShot.needsTiming).toBe(true);
    expect(teeShot.timingPeriodSec).toBeDefined();
    expect(teeShot.timingPeriodSec!).toBeLessThan(2.0);

    // Short putt near the cup (already past the windmill) must NOT wait on the windmill!
    const cup =
      cb.holes[4].cup?.position ??
      cb.holes[4].cups?.[0]?.position ??
      ([0, 0, -3] as const);
    const greenShot = planner.planShot({
      holeKey: 'cb:4',
      skill: 'pro',
      position: [cup[0], cup[1] + 0.022, cup[2] + 0.8],
      ridingOwnerId: null,
      obstacleTimeSec: 12.0,
      strokeIndex: 2,
      seed: 102,
    });
    expect(greenShot.needsTiming).toBe(false);

    // Pre-warming Hole 6 keeps BOTH Hole 5 and Hole 6 cached simultaneously
    planner.initHoleFast('cb:5', cb, 5, true);
    expect(planner.hasCachedHole('cb:4')).toBe(true);
    expect(planner.hasCachedHole('cb:5')).toBe(true);

    planner.dispose();
  });

  test('BotMatchController aborts swinging, lining up, and pending plans when its ball is bumped or knocked into the cup', () => {
    const bot = createBotPlayerSpec('pro', [], ['#ffffff'], 999);
    const tee: [number, number, number] = [0, 0, 0];

    // Case 1: Bot enters 'swinging', then another player bumps the ball into motion -> MUST abort!
    const ctrl = new BotMatchController();
    ctrl.syncRoster([bot], 'disturb-swing:0', 'simultaneous', tee);

    let ballPos: [number, number, number] = [0, 0.022, -2.0];
    let ballAtRest = true;
    let ballSunk = false;
    const strikes: BotStrikeCommand[] = [];
    const planOrigins: Array<[number, number, number]> = [];
    let bumpedMidSwing = false;

    for (let step = 0; step < 500; step++) {
      const tSec = step * 0.05;
      // The instant the bot begins swinging, bump its ball away and mark it moving!
      if (!bumpedMidSwing && ctrl.getBotPhase(bot.id) === 'swinging') {
        bumpedMidSwing = true;
        ballAtRest = false;
        ballPos = [0.6, 0.022, -2.4];
      } else if (bumpedMidSwing && !ballAtRest && step % 10 === 0) {
        // Ball settles at its new bumped location
        ballAtRest = true;
      }

      ctrl.step({
        dt: 0.05,
        nowMs: tSec * 1000,
        mode: 'simultaneous',
        ballCollisions: true,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: tSec,
        activeTurnClientId: null,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: ballPos,
          atRest: ballAtRest,
          sunk: ballSunk,
          strokeCount: 1,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          planOrigins.push([...req.position]);
          ctrl.receiveShotPlan(
            req.botId,
            { aimYawRad: 0, clubSpeed: 1.5, releaseTimeSec: tSec },
            'simultaneous',
            req.planRequestId
          );
        },
        onStrike: (cmd) => {
          strikes.push(cmd);
          ballSunk = true;
        },
      });
      if (strikes.length > 0) break;
    }

    expect(bumpedMidSwing).toBe(true);
    // Must have re-planned from the NEW position (0.6, 0.022, -2.4), never striking the old spot!
    expect(planOrigins.length).toBeGreaterThanOrEqual(2);
    expect(strikes.length).toBe(1);
    expect(strikes[0].ballPos[0]).toBeCloseTo(0.6, 4);
    expect(strikes[0].ballPos[2]).toBeCloseTo(-2.4, 4);

    // Case 2: Bot is knocked into the cup mid-swing -> immediately finishes with ZERO strike!
    const ctrl2 = new BotMatchController();
    ctrl2.syncRoster([bot], 'disturb-sunk:0', 'simultaneous', tee);
    let sunkMidSwing = false;
    let sunk2 = false;
    const strikes2: BotStrikeCommand[] = [];

    for (let step = 0; step < 300; step++) {
      const tSec = step * 0.05;
      if (!sunkMidSwing && ctrl2.getBotPhase(bot.id) === 'swinging') {
        sunkMidSwing = true;
        sunk2 = true;
      }
      ctrl2.step({
        dt: 0.05,
        nowMs: tSec * 1000,
        mode: 'simultaneous',
        ballCollisions: true,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: tSec,
        activeTurnClientId: null,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: [0, 0.022, -2.0],
          atRest: true,
          sunk: sunk2,
          strokeCount: 1,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          ctrl2.receiveShotPlan(
            req.botId,
            { aimYawRad: 0, clubSpeed: 1.5, releaseTimeSec: tSec },
            'simultaneous',
            req.planRequestId
          );
        },
        onStrike: (cmd) => strikes2.push(cmd),
      });
    }

    expect(sunkMidSwing).toBe(true);
    expect(strikes2.length).toBe(0);
    expect(ctrl2.getBotPhase(bot.id)).toBe('finished');

    // Case 3: Stale async worker plan with an outdated planRequestId is ignored after a bump!
    const ctrl3 = new BotMatchController();
    ctrl3.syncRoster([bot], 'disturb-async:0', 'simultaneous', tee);
    let pendingReq: { botId: string; planRequestId: number } | null = null;
    let pos3: [number, number, number] = [0, 0.022, -2.0];
    let rest3 = true;

    for (let step = 0; step < 200 && !pendingReq; step++) {
      const tSec = step * 0.05;
      ctrl3.step({
        dt: 0.05,
        nowMs: tSec * 1000,
        mode: 'simultaneous',
        ballCollisions: true,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: tSec,
        activeTurnClientId: null,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: pos3,
          atRest: rest3,
          sunk: false,
          strokeCount: 1,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          pendingReq = { botId: req.botId, planRequestId: req.planRequestId };
        },
        onStrike: () => {},
      });
    }

    expect(pendingReq).not.toBeNull();
    expect(ctrl3.getBotPhase(bot.id)).toBe('awaiting_plan');

    // Ball shifts while worker is still computing
    pos3 = [0.5, 0.022, -2.0];
    rest3 = true;
    ctrl3.step({
      dt: 0.05,
      nowMs: 12000,
      mode: 'simultaneous',
      ballCollisions: true,
      holeIndex: 0,
      holeReady: true,
      hasMovingObstacles: false,
      obstaclePeriodSec: 0,
      liveObstacleSec: 12,
      activeTurnClientId: null,
      anyBallMovingInTurnBased: false,
      teeBusyByOther: false,
      teePosition: tee,
      getBallInfo: () => ({
        position: pos3,
        atRest: rest3,
        sunk: false,
        strokeCount: 1,
        ridingOwnerId: null,
      }),
      onRequestPlan: () => {},
      onStrike: () => {},
    });
    expect(ctrl3.getBotPhase(bot.id)).toBe('surveying');

    // Stale plan arrives late -> must NOT enter lining_up!
    ctrl3.receiveShotPlan(
      pendingReq!.botId,
      { aimYawRad: 0, clubSpeed: 1.5, releaseTimeSec: 12 },
      'simultaneous',
      pendingReq!.planRequestId
    );
    expect(ctrl3.getBotPhase(bot.id)).toBe('surveying');
  });

  test('BotHolePlanner discovers and caches local escape routes when a bot is knocked into a trapped off-route pocket', () => {
    // Build a hole with a walled dead-end side alcove off the fairway where
    // straight/direct shots toward the cup hit the inner divider wall!
    const trappedCourse: CourseDefinition = {
      schemaVersion: 1,
      id: 'test-trapped-alcove',
      name: 'Trapped Alcove Course',
      author: 'Test',
      description: 'Test hole with walled side alcove',
      environment: {
        skyTopColor: '#7dd3fc',
        skyBottomColor: '#e0f2fe',
        fogColor: '#cfe8f8',
        fogDensity: 0.004,
        sunDirection: [0.4, 0.85, 0.3],
        sunColor: '#fffbeb',
        sunIntensity: 1.4,
        ambientIntensity: 0.65,
        terrainColor: '#6aa84f',
        groundColor: '#528b3b',
      },
      holes: [
        {
          id: 'alcove-h1',
          name: 'Alcove Escape',
          par: 3,
          tee: { position: [0, 0, 2.2], yawDeg: 0 },
          cups: [{ id: 'cup-1', position: [0, 0, -4.4], label: 'Cup' }],
          oobMinY: -4,
          pieces: [],
          splines: [],
          polygons: [
            {
              id: 'alcove-poly',
              position: [0, 0, 0],
              surface: 'fairway',
              vertices: [
                { x: -1.0, z: 3.0, bumperToNext: true },
                { x: 1.0, z: 3.0, bumperToNext: true },
                { x: 1.0, z: 1.6, bumperToNext: true },
                { x: 3.6, z: 1.6, bumperToNext: true },
                { x: 3.6, z: -4.5, bumperToNext: true },
                { x: 2.2, z: -4.5, bumperToNext: true },
                { x: 2.2, z: 0.2, bumperToNext: true },
                { x: 1.0, z: 0.2, bumperToNext: true },
                { x: 1.0, z: -5.0, bumperToNext: true },
                { x: -1.0, z: -5.0, bumperToNext: true },
              ],
            },
          ],
          obstacles: [],
          props: [],
        },
      ],
    };

    const holeKey = 'test-trapped-alcove:0:alcove-h1';
    const planner = new BotHolePlanner();
    planner.prepareHole(holeKey, trappedCourse, 0);
    expect(planner.getCachedLocalRouteCount(holeKey)).toBe(0);

    // Place a bot deep at the dead-end of the walled pocket (2.9, 0.022, -3.8):
    // Cup is at (0, 0, -4.4) directly through a solid wall, so escaping requires
    // shooting BACK toward +Z (z = +0.9), turning left (-X) onto the fairway, then -Z to cup!
    const trappedPos: [number, number, number] = [2.9, 0.022, -3.8];

    // Fast check detects the bot is far off all discovered routes with no LOS to the cup
    // and requests local route discovery from this spot!
    const fast1 = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: trappedPos,
      ridingOwnerId: null,
      obstacleTimeSec: 10,
      strokeIndex: 2,
      seed: 42,
    });
    expect(fast1.needsLocalDiscovery).toBe(true);
    const started = planner.startLocalDiscovery(
      holeKey,
      fast1.bucketKey,
      trappedPos,
      null,
      10,
      20
    );
    expect(started).toBe(true);

    let localBaseShot: ReturnType<
      typeof planner.stepLocalDiscovery
    >['baseShot'] = null;
    for (let i = 0; i < 200; i++) {
      const step = planner.stepLocalDiscovery(holeKey, fast1.bucketKey);
      if (step.done) {
        localBaseShot = step.baseShot;
        break;
      }
    }

    expect(localBaseShot).not.toBeNull();
    expect(planner.getCachedLocalRouteCount(holeKey)).toBe(1);

    // Verify the discovered first shot actually exits the dead-end pocket toward +Z!
    const sim = new HoleSimulator(trappedCourse, 0);
    const out = sim.simulateShot(trappedPos, localBaseShot!, {
      simHz: 240,
      recordTrail: false,
    });
    expect(out.wentOob).toBe(false);
    expect(out.endPos[2]).toBeGreaterThan(-1.5);

    // A SECOND bot landing nearby (~25 cm away in the same pocket) gets an
    // immediate cache hit without needing local route discovery again!
    const nearbyPos: [number, number, number] = [2.75, 0.022, -3.6];
    const fast2 = planner.tryPlanShotFast({
      holeKey,
      skill: 'average',
      position: nearbyPos,
      ridingOwnerId: null,
      obstacleTimeSec: 14,
      strokeIndex: 3,
      seed: 99,
    });
    expect(fast2.needsLocalDiscovery).toBe(false);
    expect(planner.getCachedLocalRouteCount(holeKey)).toBe(1);

    // And the second bot's cached shot aims along the same escape direction (+Z)!
    const sim2 = new HoleSimulator(trappedCourse, 0);
    const out2 = sim2.simulateShot(nearbyPos, fast2.fallbackBaseShot, {
      simHz: 240,
      recordTrail: false,
    });
    expect(out2.wentOob).toBe(false);
    expect(out2.endPos[2]).toBeGreaterThan(-1.5);

    planner.dispose();
  });

  test('pickRiskAwareBotRoute avoids suicidal hole-in-one lines in favor of reliable layups', () => {
    const makeRoute = (strokes: number, bounces = 0): DiscoveredSolution => {
      const seg: [number, number, number][] = [
        [0, 0.022, 0],
        [0, 0.022, -4],
      ];
      return {
        strokes,
        shots: Array.from({ length: strokes }, () => ({
          aimYawRad: 0,
          clubSpeed: 2.0,
          releaseTimeSec: 0,
        })),
        segments: Array.from({ length: strokes }, () => seg),
        bounces,
        usedJump: false,
        usesMovingTiming: false,
        resampledPath: resampleTrajectory([seg], 16),
      };
    };
    const makeEval = (
      tier: 'pro' | 'average' | 'beginner',
      expectedStrokes: number,
      oobRate: number,
      completionRate = 1
    ): AiSkillEvaluation => ({
      tier,
      rollouts: 6,
      completionRate,
      expectedStrokes,
      medianStrokes: Math.round(expectedStrokes),
      p90Strokes: Math.ceil(expectedStrokes + 1),
      oobRate,
      avgOobsPerAttempt: oobRate,
      aceRate: expectedStrokes <= 1.2 ? 0.8 : 0,
      parOrBetterRate: completionRate,
    });

    const riskyHio = makeRoute(1);
    const solidLayup = makeRoute(2);

    // Case 1: Extremely risky HIO loses to solid 2-stroke layup for ALL skill tiers
    const suicidalEvals = [
      {
        pro: makeEval('pro', 2.6, 0.65, 0.85),
        average: makeEval('average', 3.5, 0.8, 0.7),
        beginner: makeEval('beginner', 4.4, 0.9, 0.5),
      },
      {
        pro: makeEval('pro', 2.0, 0.0, 1.0),
        average: makeEval('average', 2.15, 0.02, 1.0),
        beginner: makeEval('beginner', 2.45, 0.05, 1.0),
      },
    ];
    expect(pickRiskAwareBotRoute([riskyHio, solidLayup], suicidalEvals, 'pro')).toBe(
      solidLayup
    );
    expect(
      pickRiskAwareBotRoute([riskyHio, solidLayup], suicidalEvals, 'average')
    ).toBe(solidLayup);
    expect(
      pickRiskAwareBotRoute([riskyHio, solidLayup], suicidalEvals, 'beginner')
    ).toBe(solidLayup);

    // Case 2: High-upside HIO pays off for ProBot, while ParBot & GreenBot play the safe layup
    const riskRewardEvals = [
      {
        pro: makeEval('pro', 1.35, 0.12, 1.0),
        average: makeEval('average', 2.55, 0.45, 0.9),
        beginner: makeEval('beginner', 3.4, 0.72, 0.75),
      },
      {
        pro: makeEval('pro', 2.0, 0.0, 1.0),
        average: makeEval('average', 2.1, 0.02, 1.0),
        beginner: makeEval('beginner', 2.35, 0.05, 1.0),
      },
    ];
    expect(
      pickRiskAwareBotRoute([riskyHio, solidLayup], riskRewardEvals, 'pro')
    ).toBe(riskyHio);
    expect(
      pickRiskAwareBotRoute([riskyHio, solidLayup], riskRewardEvals, 'average')
    ).toBe(solidLayup);
    expect(
      pickRiskAwareBotRoute([riskyHio, solidLayup], riskRewardEvals, 'beginner')
    ).toBe(solidLayup);
  });

  test('BotHolePlanner completes time-sliced route discovery + risk evaluation cleanly', () => {
    const course = makeBotTestCourse();
    // Add a center divider so multiple candidate corridors trigger risk-aware evaluation
    course.holes[0].solids = [
      {
        id: 'split-pillar',
        shape: 'box',
        position: [0, 0, -2.5],
        scale: [0.55, 0.5, 0.5],
        color: '#b45309',
        materialPreset: 'wood_bumper',
      },
    ];
    const planner = new BotHolePlanner();
    const holeKey = 'test-risk-eval:0:hole-1';
    planner.initHoleFast(holeKey, course, 0);
    expect(planner.isHoleSolved(holeKey)).toBe(false);

    let ticks = 0;
    while (!planner.stepPendingSolve(holeKey) && ticks < 200) {
      ticks++;
    }
    expect(planner.isHoleSolved(holeKey)).toBe(true);
    expect(planner.getPreferredRoute(holeKey, 'pro')).not.toBeNull();
    expect(planner.getPreferredRoute(holeKey, 'average')).not.toBeNull();
    expect(planner.getPreferredRoute(holeKey, 'beginner')).not.toBeNull();
    planner.dispose();
  });

  test('SoloMatchSession.syncInitialTeePosition snaps un-putted tee balls to compiled turf height', () => {
    const icy = getBuiltinCourseById('icy-pass')!;
    const bot = createBotPlayerSpec('pro', [], ['#ffffff'], 912);
    const session = new SoloMatchSession(icy, 'solo-player', 5, 2000, {
      bots: [bot],
      mode: 'simultaneous',
      ballCollisions: false,
    });
    session.jumpToHole(5); // Icy Pass Hole 6: raw tee.y=5.35 sits 5cm below fairway y=5.40
    const compiled = compileHole(
      icy.holes[5],
      icy.environment.terrainColor,
      icy.environment.groundColor
    );
    expect(compiled.tee.position[1]).toBeGreaterThan(
      icy.holes[5].tee.position[1] + 0.03
    );
    session.syncInitialTeePosition(compiled.tee.position);
    expect(session.committedBalls[bot.id].position[1]).toBeCloseTo(
      compiled.tee.position[1] + 0.02135 + 0.001,
      4
    );
    compiled.dispose();
  });

  test('BotHolePlanner verifies offset cached shots and avoids OOB loops on Icy Pass H5 & H6', () => {
    const icy = getBuiltinCourseById('icy-pass')!;
    const planner = new BotHolePlanner();

    // Hole 5: from the replay's 14.5 cm offset lie [-5.54651, 1.4216, 4.51905],
    // planner must NOT blindly fire an OOB cached bank shot; its planned shot stays in-bounds!
    const h5Key = 'icy-pass:4:h5';
    planner.prepareHole(h5Key, icy, 4);
    const sim5 = new HoleSimulator(icy, 4);
    const h5StuckPos: [number, number, number] = [-5.54651, 1.4216, 4.51905];
    const h5Shot = planner.planShot({
      holeKey: h5Key,
      skill: 'pro',
      position: h5StuckPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 1,
      seed: 42,
    });
    const h5Out = sim5.simulateShot(h5StuckPos, h5Shot, {
      simHz: 240,
      recordTrail: false,
    });
    expect(h5Out.wentOob).toBe(false);
    expect(h5Out.endGeodesicDist).toBeLessThan(
      sim5.geodesic.sampleDistance(h5StuckPos) - 0.25
    );
    sim5.dispose();

    // Hole 6: even on an OOB retry from the tee (strokeIndex = 2), planner keeps the
    // safe downhill preferred route (not jumping to the risky 1-stroke cliff shot!)
    const h6Key = 'icy-pass:5:h6';
    planner.prepareHole(h6Key, icy, 5);
    const sim6 = new HoleSimulator(icy, 5);
    const h6Pref = planner.getPreferredRoute(h6Key, 'pro');
    expect(h6Pref).not.toBeNull();
    const retryFast = planner.tryPlanShotFast({
      holeKey: h6Key,
      skill: 'pro',
      position: sim6.teeBallPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 2,
      seed: 77,
    });
    expect(retryFast.fallbackBaseShot.aimYawRad).toBeCloseTo(
      h6Pref!.shots[0].aimYawRad,
      2
    );
    const h6Out = sim6.simulateShot(
      sim6.teeBallPos,
      retryFast.fallbackBaseShot,
      { simHz: 240, recordTrail: false }
    );
    expect(h6Out.wentOob).toBe(false);
    sim6.dispose();
    planner.dispose();
  }, 45000);

  test('SoloMatchSession.commitBallState atomically commits knocked-in disturbedBalls without turn deadlock', () => {
    const course = makeBotTestCourse();
    const proBot = createBotPlayerSpec('pro', [], ['#ffffff'], 930);
    const greenBot = createBotPlayerSpec('beginner', [proBot], ['#ffffff'], 931);
    const session = new SoloMatchSession(course, 'solo-player', 5, 3000, {
      bots: [proBot, greenBot],
      mode: 'turn_based',
      ballCollisions: true,
      spectator: true,
    });
    const tee = course.holes[0].tee.position;
    const cup = course.holes[0].cups[0].position;

    // Both bots have taken their opening tee shots and are near the cup
    session.commitBallState(
      greenBot.id,
      {
        position: [0, 0.022, -4.45],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        strokeId: `${greenBot.id}-0-1`,
      },
      cup,
      tee
    );
    session.commitBallState(
      proBot.id,
      {
        position: [0, 0.022, -4.1],
        atRest: true,
        sunk: false,
        strokeCount: 1,
        strokeId: `${proBot.id}-0-1`,
      },
      cup,
      tee
    );
    expect(session.activeTurnClientId).toBe(proBot.id);

    // ProBot putts, knocks GreenBot INTO the cup, while ProBot stops short (stroke 2 of 7):
    // Turn MUST remain on ProBot (never deadlocking on already-sunk GreenBot)!
    const phase1 = session.commitBallState(
      proBot.id,
      {
        position: [0, 0.022, -4.4],
        atRest: true,
        sunk: false,
        strokeCount: 2,
        strokeId: `${proBot.id}-0-2`,
        disturbedBalls: [
          {
            clientId: greenBot.id,
            position: [cup[0], cup[1] - 0.08, cup[2]],
            sunk: true,
            strokeCount: 1,
          },
        ],
      },
      cup,
      tee
    );
    expect(phase1).toBe('playing');
    expect(session.committedBalls[greenBot.id].sunk).toBe(true);
    expect(session.scoresByPlayer[greenBot.id].sunkByHole[0]).toBe(true);
    expect(session.activeTurnClientId).toBe(proBot.id);

    // ProBot finishes its final putt -> hole immediately completes!
    const phase2 = session.commitBallState(
      proBot.id,
      {
        position: [cup[0], cup[1] - 0.08, cup[2]],
        atRest: true,
        sunk: true,
        strokeCount: 3,
        strokeId: `${proBot.id}-0-3`,
      },
      cup,
      tee
    );
    expect(phase2).toBe('hole_summary');
  });

  test('BotHolePlanner aims straight into the cup on short direct putts instead of reusing an opposite-side cached shot', () => {
    const icy = getBuiltinCourseById('icy-pass')!;
    const planner = new BotHolePlanner();
    const h2Key = 'icy-pass:1:h2';
    planner.prepareHole(h2Key, icy, 1);
    const sim = new HoleSimulator(icy, 1);

    // Exact replay position on Hole 2: 6.8 cm behind cup [1.5, 0, -1.25],
    // within 14 cm of Route 1's tap-in from the opposite side of the cup!
    const nearCupPos: [number, number, number] = [1.47802, 0.0216, -1.31499];
    const fast = planner.tryPlanShotFast({
      holeKey: h2Key,
      skill: 'pro',
      position: nearCupPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 2,
      seed: 102,
    });
    const out = sim.simulateShot(nearCupPos, fast.fallbackBaseShot, {
      simHz: 240,
      recordTrail: false,
    });
    expect(out.sunk).toBe(true);
    sim.dispose();
    planner.dispose();
  }, 30000);

  test('solveRouteRejoinShot rejoins and advances along a known route without needing local multi-stroke search', () => {
    // L-shaped dogleg: tee at [0, 0, -0.6], runs north to z = -6.0, then turns east to cup at [4.2, 0, -5.2]
    const doglegCourse: CourseDefinition = {
      schemaVersion: 1,
      id: 'test-route-rejoin-dogleg',
      name: 'Dogleg Rejoin Course',
      author: 'Test',
      description: 'Test L-bend dogleg hole',
      environment: {
        skyTopColor: '#7dd3fc',
        skyBottomColor: '#e0f2fe',
        fogColor: '#cfe8f8',
        fogDensity: 0.004,
        sunDirection: [0.4, 0.85, 0.3],
        sunColor: '#fffbeb',
        sunIntensity: 1.4,
        ambientIntensity: 0.65,
        terrainColor: '#6aa84f',
        groundColor: '#528b3b',
      },
      holes: [
        {
          id: 'dogleg-1',
          name: 'L-Bend',
          par: 2,
          oobMinY: -4,
          tee: { position: [0, 0, -0.6], yawDeg: 0 },
          cups: [{ id: 'cup-1', position: [4.2, 0, -5.2], label: 'Cup' }],
          pieces: [],
          splines: [],
          polygons: [
            {
              id: 'l-shape',
              position: [0, 0, 0],
              surface: 'fairway',
              vertices: [
                { x: -1.4, z: 0.2, bumperToNext: true },
                { x: 1.4, z: 0.2, bumperToNext: true },
                { x: 1.4, z: -4.0, bumperToNext: true },
                { x: 5.2, z: -4.0, bumperToNext: true },
                { x: 5.2, z: -6.4, bumperToNext: true },
                { x: -1.4, z: -6.4, bumperToNext: true },
              ],
            },
          ],
          obstacles: [],
          props: [],
        },
      ],
    };

    const planner = new BotHolePlanner();
    const holeKey = 'dogleg:0';
    planner.prepareHole(holeKey, doglegCourse, 0);
    const route = planner.getPreferredRoute(holeKey, 'pro');
    expect(route).not.toBeNull();

    const sim = new HoleSimulator(doglegCourse, 0);
    const indexed = indexSolutionPath(route!, 0.42);
    expect(indexed.waypoints.length).toBeGreaterThanOrEqual(4);

    // Place the ball halfway up the first leg and slightly off to the left
    // (> 1.5m from tee and no direct LOS to the cup around the L-corner!)
    const midOffRoutePos: [number, number, number] = [-0.95, 0.022, -2.4];
    const startProj = projectOntoIndexedRoute(midOffRoutePos, indexed, 0)!;
    expect(startProj).not.toBeNull();

    const rejoin = solveRouteRejoinShot(
      sim,
      midOffRoutePos,
      null,
      0,
      [indexed],
      120
    );
    expect(rejoin).not.toBeNull();
    expect(rejoin!.outcome.wentOob).toBe(false);
    expect(rejoin!.landedOnRoute).toBe(true);
    expect(rejoin!.madeSolidProgress).toBe(true);
    expect(rejoin!.endRemainingDist).toBeLessThan(
      startProj.remainingDist - 0.6
    );

    // Through BotHolePlanner.tryPlanShotFast, this mid-route lie should resolve
    // immediately via route-rejoin WITHOUT triggering expensive local discovery!
    const fast = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: midOffRoutePos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 1,
      seed: 314,
    });
    expect(fast.needsLocalDiscovery).toBe(false);
    const verifyOut = sim.simulateShot(midOffRoutePos, fast.fallbackBaseShot, {
      simHz: 240,
      recordTrail: false,
    });
    expect(verifyOut.wentOob).toBe(false);
    const endProj = projectOntoIndexedRoute(verifyOut.endPos, indexed, 0)!;
    expect(endProj.lateralDist).toBeLessThan(0.95);
    expect(endProj.remainingDist).toBeLessThan(startProj.remainingDist - 0.5);

    sim.dispose();
    planner.dispose();
  }, 20000);

  test('BotMatchController credits awaiting_plan think time against lining_up delay', () => {
    const controller = new BotMatchController();
    const proBot = createBotPlayerSpec('pro', [], ['#ffffff'], 501);
    const tee: [number, number, number] = [0, 0, -0.6];
    controller.syncRoster([proBot], 'credit-test:0', 'simultaneous', tee);

    let requestedId: number | null = null;
    let nowMs = 0;
    const stepFrame = (): void => {
      nowMs += 50;
      controller.step({
        dt: 0.05,
        nowMs,
        mode: 'simultaneous',
        ballCollisions: false,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: nowMs / 1000,
        activeTurnClientId: proBot.id,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: [tee[0], tee[1] + 0.02135, tee[2]],
          atRest: true,
          sunk: false,
          strokeCount: 0,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          requestedId = req.planRequestId;
        },
        onStrike: () => {},
      });
    };

    // Wait until bot enters `awaiting_plan`
    for (let i = 0; i < 120 && requestedId === null; i++) {
      stepFrame();
    }
    expect(requestedId).not.toBeNull();
    expect(controller.getBotPhase(proBot.id)).toBe('awaiting_plan');

    // Simulate 2.5s of worker thinking while awaiting_plan
    for (let i = 0; i < 50; i++) {
      stepFrame();
    }
    expect(controller.getBotPhase(proBot.id)).toBe('awaiting_plan');

    // Deliver the plan: because 2.5s was already spent thinking, lining_up
    // should compress down to ~0.35s minimum address instead of stacking 1.5-2.7s!
    controller.receiveShotPlan(
      proBot.id,
      { aimYawRad: 0, clubSpeed: 2.0, releaseTimeSec: 0, needsTiming: false },
      'simultaneous',
      requestedId!
    );
    expect(controller.getBotPhase(proBot.id)).toBe('lining_up');

    let lineupFrames = 0;
    while (
      controller.getBotPhase(proBot.id) === 'lining_up' &&
      lineupFrames < 40
    ) {
      stepFrame();
      lineupFrames++;
    }
    expect(controller.getBotPhase(proBot.id)).toBe('swinging');
    // 0.35s / 0.05s = 7 frames (well below an uncredited 1.35s = 27+ frames!)
    expect(lineupFrames).toBeLessThanOrEqual(10);
  });

  test('BotHolePlanner recommends reset when trapped off-tee with no viable escape plan', () => {
    // Fairway with a completely sealed-off bumper box beside it (no exit!)
    const sealedTrapCourse: CourseDefinition = {
      schemaVersion: 1,
      id: 'test-sealed-trap',
      name: 'Sealed Trap Course',
      author: 'Test',
      description: 'Fairway plus sealed side box',
      environment: {
        skyTopColor: '#7dd3fc',
        skyBottomColor: '#e0f2fe',
        fogColor: '#cfe8f8',
        fogDensity: 0.004,
        sunDirection: [0.4, 0.85, 0.3],
        sunColor: '#fffbeb',
        sunIntensity: 1.4,
        ambientIntensity: 0.65,
        terrainColor: '#6aa84f',
        groundColor: '#528b3b',
      },
      holes: [
        {
          id: 'sealed-1',
          name: 'Sealed Box',
          par: 2,
          oobMinY: -4,
          tee: { position: [0, 0, -0.6], yawDeg: 0 },
          cups: [{ id: 'cup-1', position: [0, 0, -4.6], label: 'Cup' }],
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
          polygons: [
            {
              id: 'sealed-box',
              position: [0, 0, 0],
              surface: 'fairway',
              vertices: [
                { x: 4.0, z: -1.5, bumperToNext: true },
                { x: 5.0, z: -1.5, bumperToNext: true },
                { x: 5.0, z: -2.5, bumperToNext: true },
                { x: 4.0, z: -2.5, bumperToNext: true },
              ],
            },
          ],
          obstacles: [],
          props: [],
        },
      ],
    };

    const planner = new BotHolePlanner();
    const holeKey = 'sealed:0';
    planner.prepareHole(holeKey, sealedTrapCourse, 0);

    // Wedged in the corner of the sealed 1m x 1m box closest to the cup at
    // strokeIndex = 1: no putt can exit or make forward progress, so after
    // local discovery fails/times out it recommends resetting to the prior lie!
    const trappedPos: [number, number, number] = [4.08, 0.022, -2.42];
    const fast = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: trappedPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 1,
      seed: 91,
    });
    expect(fast.hasViableFallback).toBe(false);

    // Simulate worker local discovery timing out / finding no escape
    const started = planner.startLocalDiscovery(
      holeKey,
      fast.bucketKey,
      trappedPos,
      null,
      0,
      0,
      250
    );
    expect(started).toBe(true);
    let localBase = null;
    while (true) {
      const step = planner.stepLocalDiscovery(holeKey, fast.bucketKey);
      if (step.done) {
        localBase = step.baseShot;
        break;
      }
    }
    expect(localBase).toBeNull();

    // Subsequent query on the same exhausted bucket immediately recommends reset
    const afterExhaust = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: trappedPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 1,
      seed: 92,
    });
    expect(afterExhaust.shot.recommendReset).toBe(true);

    // On the tee (strokeIndex = 0), never recommends reset
    const teeFast = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: [0, 0.022, -0.6],
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 0,
      seed: 93,
    });
    expect(teeFast.shot.recommendReset).toBeFalsy();
    planner.dispose();
  }, 15000);

  test('BotMatchController resets to prior putting position on recommendReset and avoids looping at the tee', () => {
    const controller = new BotMatchController();
    const proBot = createBotPlayerSpec('pro', [], ['#ffffff'], 610);
    const tee: [number, number, number] = [0, 0, -0.6];
    const teeBall: [number, number, number] = [0, 0.02235, -0.6];
    controller.syncRoster([proBot], 'reset-ctrl:0', 'simultaneous', tee);

    let ballPos: [number, number, number] = [...teeBall];
    let strokeCount = 0;
    let atRest = true;
    let lastReqId: number | null = null;
    const strikes: BotStrikeCommand[] = [];
    const resets: BotResetCommand[] = [];
    let nowMs = 0;

    const stepOnce = (): void => {
      nowMs += 50;
      controller.step({
        dt: 0.05,
        nowMs,
        mode: 'simultaneous',
        ballCollisions: false,
        holeIndex: 0,
        holeReady: true,
        hasMovingObstacles: false,
        obstaclePeriodSec: 0,
        liveObstacleSec: nowMs / 1000,
        activeTurnClientId: proBot.id,
        anyBallMovingInTurnBased: false,
        teeBusyByOther: false,
        teePosition: tee,
        getBallInfo: () => ({
          position: ballPos,
          atRest,
          sunk: false,
          strokeCount,
          ridingOwnerId: null,
        }),
        onRequestPlan: (req) => {
          lastReqId = req.planRequestId;
        },
        onStrike: (cmd) => {
          strikes.push(cmd);
          strokeCount = cmd.strokeCount;
          atRest = false;
        },
        onReset: (cmd) => {
          resets.push(cmd);
          ballPos = [...cmd.targetPos];
          strokeCount = cmd.strokeCount;
        },
      });
    };

    // 1. Wait for first plan request from tee, deliver a normal shot, and let bot strike
    for (let i = 0; i < 120 && lastReqId === null; i++) stepOnce();
    expect(lastReqId).not.toBeNull();
    controller.receiveShotPlan(
      proBot.id,
      { aimYawRad: 0, clubSpeed: 2.0, releaseTimeSec: 0, needsTiming: false },
      'simultaneous',
      lastReqId!
    );
    for (let i = 0; i < 120 && strikes.length === 0; i++) stepOnce();
    expect(strikes.length).toBe(1);

    // 2. Ball settles in a trapped off-route alcove
    ballPos = [3.5, 0.02235, -2.5];
    atRest = true;
    controller.notifyShotSettled(proBot.id, false, 'simultaneous');
    const prevReqId = lastReqId;
    for (let i = 0; i < 120 && lastReqId === prevReqId; i++) stepOnce();
    expect(lastReqId).not.toBe(prevReqId);

    // Deliver a plan with recommendReset: true -> bot should reset back to teeBall (+1 stroke) instead of striking!
    controller.receiveShotPlan(
      proBot.id,
      {
        aimYawRad: 0,
        clubSpeed: 1.5,
        releaseTimeSec: 0,
        needsTiming: false,
        recommendReset: true,
      },
      'simultaneous',
      lastReqId!
    );
    for (let i = 0; i < 60 && resets.length === 0; i++) stepOnce();
    expect(resets.length).toBe(1);
    expect(strikes.length).toBe(1);
    expect(resets[0].strokeCount).toBe(2);
    expect(resets[0].targetPos[0]).toBeCloseTo(teeBall[0], 3);
    expect(resets[0].targetPos[2]).toBeCloseTo(teeBall[2], 3);

    // 3. Now back at teeBall: even if another recommendReset arrives, priorSafePositions
    // is exhausted so it MUST swing instead of infinitely resetting!
    const reqAfterReset = lastReqId;
    for (let i = 0; i < 120 && lastReqId === reqAfterReset; i++) stepOnce();
    controller.receiveShotPlan(
      proBot.id,
      {
        aimYawRad: 0,
        clubSpeed: 2.0,
        releaseTimeSec: 0,
        needsTiming: false,
        recommendReset: true,
      },
      'simultaneous',
      lastReqId!
    );
    for (let i = 0; i < 120 && strikes.length < 2; i++) stepOnce();
    expect(resets.length).toBe(1);
    expect(strikes.length).toBe(2);
  });

  test('BotHolePlanner keeps local discovery enabled when far off-route and only overrides route-rejoin with a better cup solution', () => {
    const planner = new BotHolePlanner();
    const dummyShot = {
      aimYawRad: 0,
      clubSpeed: 2.0,
      releaseTimeSec: 0,
      needsTiming: false,
    };
    const makeSol = (
      strokes: number,
      reachedCup: boolean
    ): DiscoveredSolution => ({
      strokes,
      shots: Array.from({ length: strokes }, () => ({ ...dummyShot })),
      segments: Array.from({ length: strokes }, () => [
        [0, 0, 0],
        [0, 0, -1],
      ]),
      bounces: 0,
      usedJump: false,
      usesMovingTiming: false,
      resampledPath: [[0, 0, 0]],
      reachedCup,
    });

    const rejoinFallback = {
      hasViableFallback: true,
      rejoinedRoute: true,
      rejoinEstimatedStrokes: 2,
    };
    // Partial non-sinking progress fallback must NOT override a solid route-rejoin
    expect(
      planner.shouldPreferLocalSolution(rejoinFallback, makeSol(1, false))
    ).toBe(false);
    // Longer verified cup detour (3 strokes > 2) must NOT override a 2-stroke route-rejoin
    expect(
      planner.shouldPreferLocalSolution(rejoinFallback, makeSol(3, true))
    ).toBe(false);
    // Equal or shorter verified cup solution (<= 2 strokes) SHOULD override route-rejoin!
    expect(
      planner.shouldPreferLocalSolution(rejoinFallback, makeSol(2, true))
    ).toBe(true);
    expect(
      planner.shouldPreferLocalSolution(rejoinFallback, makeSol(1, true))
    ).toBe(true);
    // When fast fallback was NOT viable, accept even a partial escape fallback
    expect(
      planner.shouldPreferLocalSolution(
        { hasViableFallback: false, rejoinedRoute: false },
        makeSol(2, false)
      )
    ).toBe(true);

    // Wide L-bend with a large side bay > 2.2m off the tee-to-cup route:
    // from far inside the side bay (no cup LOS), route-rejoin succeeds as a
    // viable fallback AND `needsLocalDiscovery` stays true so local search can
    // still check for a better off-path route before falling back to rejoin!
    const bayCourse: CourseDefinition = {
      schemaVersion: 1,
      id: 'test-far-offroute-bay',
      name: 'Far Off-Route Bay',
      author: 'Test',
      description: 'Dogleg with wide side bay',
      environment: {
        skyTopColor: '#7dd3fc',
        skyBottomColor: '#e0f2fe',
        fogColor: '#cfe8f8',
        fogDensity: 0.004,
        sunDirection: [0.4, 0.85, 0.3],
        sunColor: '#fffbeb',
        sunIntensity: 1.4,
        ambientIntensity: 0.65,
        terrainColor: '#6aa84f',
        groundColor: '#528b3b',
      },
      holes: [
        {
          id: 'bay-1',
          name: 'Side Bay',
          par: 2,
          oobMinY: -4,
          tee: { position: [0, 0, -0.6], yawDeg: 0 },
          cups: [{ id: 'cup-1', position: [4.2, 0, -5.2], label: 'Cup' }],
          pieces: [],
          splines: [],
          polygons: [
            {
              id: 'bay-poly',
              position: [0, 0, 0],
              surface: 'fairway',
              vertices: [
                { x: -3.6, z: 0.2, bumperToNext: true },
                { x: 1.4, z: 0.2, bumperToNext: true },
                { x: 1.4, z: -4.0, bumperToNext: true },
                { x: 5.2, z: -4.0, bumperToNext: true },
                { x: 5.2, z: -6.4, bumperToNext: true },
                { x: -1.4, z: -6.4, bumperToNext: true },
                { x: -1.4, z: -3.4, bumperToNext: true },
                { x: -3.6, z: -3.4, bumperToNext: true },
              ],
            },
          ],
          obstacles: [],
          props: [],
        },
      ],
    };

    const holeKey = 'bay:0';
    planner.prepareHole(holeKey, bayCourse, 0);
    const bayRoute = planner.getPreferredRoute(holeKey, 'pro');
    expect(bayRoute).not.toBeNull();
    const baySim = new HoleSimulator(bayCourse, 0);
    const farBayPos: [number, number, number] = [-3.0, 0.022, -2.0];
    const bayRejoin = solveRouteRejoinShot(
      baySim,
      farBayPos,
      null,
      0,
      [indexSolutionPath(bayRoute!, 0.42)],
      110
    );
    expect(bayRejoin).not.toBeNull();
    expect(bayRejoin!.landedOnRoute).toBe(true);
    expect(bayRejoin!.madeSolidProgress).toBe(true);
    expect(bayRejoin!.estimatedTotalStrokes).toBeGreaterThanOrEqual(2);

    const fast = planner.tryPlanShotFast({
      holeKey,
      skill: 'pro',
      position: farBayPos,
      ridingOwnerId: null,
      obstacleTimeSec: 0,
      strokeIndex: 1,
      seed: 404,
    });
    expect(fast.hasViableFallback).toBe(true);
    expect(fast.needsLocalDiscovery).toBe(true);
    expect(fast.shot.recommendReset).toBeFalsy();
    baySim.dispose();
    planner.dispose();
  }, 20000);
});
