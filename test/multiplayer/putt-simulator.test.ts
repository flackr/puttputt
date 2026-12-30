import { describe, expect, it } from '@jest/globals';
import { FixedStepLoop } from '../../src/core/loop.ts';
import type { PhysicsTriangle, Vec3Tuple } from '../../src/core/types.ts';
import { compileHole } from '../../src/course/compiler.ts';
import type { HoleDefinition, ObstacleInstance } from '../../src/course/schema.ts';
import {
  MultiplayerPuttSimulator,
  evaluateSimulationDesync,
  type CompletedStrokeAudit,
} from '../../src/multiplayer/putt-simulator.ts';
import type { PuttEvent } from '../../src/multiplayer/state-sync.ts';
import { BALL_RADIUS, FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { MovingObstaclePhysics } from '../../src/physics/moving-obstacles.ts';
import { PhysicsWorld, type PhysicsEvent } from '../../src/physics/world.ts';

function makeFlatGreenWithBackWall(): PhysicsTriangle[] {
  const tris: PhysicsTriangle[] = [];
  // Flat fairway from x=[-3..3], z=[-6..4] at y=0
  tris.push(
    {
      a: [-3, 0, 4],
      b: [3, 0, 4],
      c: [3, 0, -6],
      normal: [0, 1, 0],
      material: 'fairway',
      smoothSeam: true,
    },
    {
      a: [-3, 0, 4],
      b: [3, 0, -6],
      c: [-3, 0, -6],
      normal: [0, 1, 0],
      material: 'fairway',
      smoothSeam: true,
    }
  );
  // Back wood bumper at z = -6 facing +Z
  tris.push(
    {
      a: [-3, 0, -6],
      b: [3, 0, -6],
      c: [3, 0.3, -6],
      normal: [0, 0, 1],
      material: 'wood_bumper',
      smoothSeam: false,
    },
    {
      a: [-3, 0, -6],
      b: [3, 0.3, -6],
      c: [-3, 0.3, -6],
      normal: [0, 0, 1],
      material: 'wood_bumper',
      smoothSeam: false,
    }
  );
  return tris;
}

function makeSlidingGateObstacle(): ObstacleInstance {
  return {
    id: 'gate-1',
    kind: 'sliding_gate',
    position: [0, 0, 0],
    yawDeg: 0,
    pointA: [-1.4, 0, 0],
    pointB: [1.4, 0, 0],
    gateProportion: 0.45,
    speed: 2.0,
    phaseOffset: 0,
    material: 'wood_bumper',
  };
}

describe('Deterministic local multiplayer putt simulation (Turn-Based rollback & Simultaneous)', () => {
  it('reproduces identical trajectories across 90 Hz shooter and delayed 60 Hz Turn-Based spectator with moving obstacle rollback & catch-up', () => {
    const tris = makeFlatGreenWithBackWall();
    const obstacles = [makeSlidingGateObstacle()];

    // --- Shooter (90 Hz VR) ---
    const shooterObstacles = new MovingObstaclePhysics(obstacles);
    const shooterWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: false,
    });
    shooterWorld.setDynamicTriangles(shooterObstacles.dynamicTriangles);
    const shooterBall = shooterWorld.spawnBall('local-player', [0, 0, 2.0]);
    const shooterLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const shooterSim = new MultiplayerPuttSimulator();
    shooterSim.configureHole({
      mainPhysics: shooterWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: new MovingObstaclePhysics(obstacles),
      updateVisualObstacles: (sec) => shooterObstacles.update(sec),
      onRemotePhysicsEvent: () => {},
    });
    shooterSim.setMatchConfig('turn_based', false, 'alice');

    const hitObstacleSec = 5.0;
    const shooterEvents: PhysicsEvent[] = [];
    shooterWorld.onEvent((ev) => shooterEvents.push(ev));

    // Launch Alice's ball toward the moving sliding gate at t = 5.00 s
    shooterWorld.applyBallImpulse('local-player', [0, 0, -3.4], true);
    shooterSim.notifyLocalShotStarted(hitObstacleSec, shooterLoop);

    const emittedEvent: PuttEvent = {
      strokeId: 'alice-0-1-5000',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15000,
      obstacleTimeSec: hitObstacleSec,
      position: [...shooterBall.position] as Vec3Tuple,
      velocity: [...shooterBall.velocity] as Vec3Tuple,
      lastSafePosition: [...shooterBall.lastSafePosition] as Vec3Tuple,
      impactSpeed: 3.4,
      sweetSpot: 1,
      strokeCount: 1,
    };

    // Step Shooter at 90 Hz until settled
    let shooterLiveSec = hitObstacleSec;
    const dt90 = 1 / 90;
    for (let f = 0; f < 900 && !shooterBall.atRest; f++) {
      shooterLiveSec += dt90;
      shooterSim.step(dt90, shooterLiveSec, shooterLoop);
    }
    expect(shooterBall.atRest).toBe(true);

    // --- Spectator Bob (60 Hz Desktop, receives PuttEvent 180ms late at live time 5.18s!) ---
    const bobObstacles = new MovingObstaclePhysics(obstacles);
    const bobWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: false,
    });
    bobWorld.setDynamicTriangles(bobObstacles.dynamicTriangles);
    bobWorld.spawnBall('local-player', [1.5, 0, 2.0]);
    const bobLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const bobSim = new MultiplayerPuttSimulator();
    const bobVisualClockLog: number[] = [];
    const bobRemoteEvents: PhysicsEvent[] = [];
    let playbackCompleted = false;

    bobWorld.onEvent((ev) => {
      if (bobSim.isTurnBasedPlaybackActive()) {
        bobRemoteEvents.push(ev);
      }
    });
    bobSim.configureHole({
      mainPhysics: bobWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: new MovingObstaclePhysics(obstacles),
      updateVisualObstacles: (sec) => {
        bobObstacles.update(sec);
        bobVisualClockLog.push(sec);
      },
      onRemotePhysicsEvent: (ev) => bobRemoteEvents.push(ev),
      onTurnPlaybackComplete: () => {
        playbackCompleted = true;
      },
    });
    bobSim.setMatchConfig('turn_based', false, 'bob');

    // Before event arrives, Bob is at live time 5.18 s
    let bobLiveSec = 5.18;
    bobSim.step(1 / 60, bobLiveSec, bobLoop);
    expect(bobSim.getClockMode()).toBe('live');
    expect(bobSim.getVisualObstacleSec()).toBeCloseTo(5.18, 5);

    // Alice's PuttEvent arrives 180 ms late -> Bob rolls rendered obstacle clock BACK to 5.00 s!
    bobSim.ingestPuttEvents(
      { alice: emittedEvent },
      15180,
      bobLiveSec,
      bobLoop
    );
    expect(bobSim.getClockMode()).toBe('remote_playback');
    expect(bobSim.isTurnBasedPlaybackActive()).toBe(true);
    expect(bobSim.getVisualObstacleSec()).toBeCloseTo(hitObstacleSec, 6);
    expect(bobSim.isRemoteBallMoving('alice')).toBe(true);
    // Local 'putt' audio event fired immediately on arrival!
    expect(bobRemoteEvents.some((e) => e.type === 'putt')).toBe(true);

    // Step Bob at 60 Hz until playback completes
    const dt60 = 1 / 60;
    for (let f = 0; f < 600 && bobSim.isTurnBasedPlaybackActive(); f++) {
      bobLiveSec += dt60;
      bobSim.step(dt60, bobLiveSec, bobLoop);
    }

    expect(playbackCompleted).toBe(true);
    expect(bobSim.getClockMode()).toBe('catch_up');
    expect(bobSim.isRemoteBallMoving('alice')).toBe(false);

    // Final resting ball position on 60 Hz Bob MUST match 90 Hz Alice to sub-millimeter precision!
    const bobAliceSnap = bobSim.getSimulatedBalls().get('alice')!;
    expect(bobAliceSnap.position[0]).toBeCloseTo(shooterBall.position[0], 4);
    expect(bobAliceSnap.position[1]).toBeCloseTo(shooterBall.position[1], 4);
    expect(bobAliceSnap.position[2]).toBeCloseTo(shooterBall.position[2], 4);

    // Bob generated local bounce events matching Alice's trajectory
    const shooterBounces = shooterEvents.filter((e) => e.type === 'bounce').length;
    const bobBounces = bobRemoteEvents.filter((e) => e.type === 'bounce').length;
    expect(bobBounces).toBe(shooterBounces);

    // After playback finishes, Bob smoothly catches the rendered obstacle clock back up to live time!
    for (let f = 0; f < 30 && bobSim.getClockMode() === 'catch_up'; f++) {
      bobLiveSec += dt60;
      bobSim.step(dt60, bobLiveSec, bobLoop);
    }
    expect(bobSim.getClockMode()).toBe('live');
    expect(bobSim.getVisualObstacleSec()).toBeCloseTo(bobLiveSec, 4);
    expect(bobVisualClockLog.length).toBeGreaterThan(10);
  });

  it('simulates Turn-Based ball-to-ball caroms identically on BOTH the putting player and the spectator with zero desync', () => {
    const tris = makeFlatGreenWithBackWall();

    // --- Putting player Alice (90 Hz VR) ---
    const aliceWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const aliceLocalBall = aliceWorld.spawnBall('local-player', [0, 0, 2.0]);
    const bobInitialPos: Vec3Tuple = [0.015, BALL_RADIUS + 0.001, 0.5];
    aliceWorld.setBallRestingState('bob', bobInitialPos, false);

    const aliceLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const aliceSim = new MultiplayerPuttSimulator();
    aliceSim.configureHole({
      mainPhysics: aliceWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
    });
    aliceSim.setMatchConfig('turn_based', true, 'alice');

    const strokeId = 'alice-0-1-2000';
    aliceWorld.applyBallImpulse('local-player', [0, 0, -2.6], true);
    aliceSim.notifyLocalShotStarted(1.0, aliceLoop, strokeId);

    const puttEv: PuttEvent = {
      strokeId,
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 2000,
      obstacleTimeSec: 1.0,
      position: [...aliceLocalBall.position] as Vec3Tuple,
      velocity: [...aliceLocalBall.velocity] as Vec3Tuple,
      lastSafePosition: [...aliceLocalBall.lastSafePosition] as Vec3Tuple,
      impactSpeed: 2.6,
      sweetSpot: 1,
      strokeCount: 1,
      otherBalls: [
        {
          clientId: 'bob',
          position: [...bobInitialPos] as Vec3Tuple,
          sunk: false,
        },
      ],
    };

    // Step Alice at 90 Hz and confirm Alice sees Bob's ball moving smoothly in simulatedBalls!
    let aliceLiveSec = 1.0;
    let aliceSawBobMoving = false;
    for (let f = 0; f < 600 && aliceWorld.hasMovingBalls(); f++) {
      aliceLiveSec += 1 / 90;
      aliceSim.step(1 / 90, aliceLiveSec, aliceLoop);
      const bobSnapOnAlice = aliceSim.getSimulatedBalls().get('bob');
      if (bobSnapOnAlice?.moving) {
        aliceSawBobMoving = true;
      }
    }
    expect(aliceSawBobMoving).toBe(true);
    const bobFinalOnAlice = aliceSim.getSimulatedBalls().get('bob')!;
    expect(bobFinalOnAlice.moving).toBe(false);
    expect(bobFinalOnAlice.position[2]).toBeLessThan(-0.5);

    // --- Spectator Bob (60 Hz Desktop) ---
    const bobWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const bobLocalBall = bobWorld.spawnBall('local-player', [0, 0, 0.5]);
    const bobLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const bobSim = new MultiplayerPuttSimulator();
    const remoteAudioEvents: PhysicsEvent[] = [];

    bobWorld.onEvent((ev) => {
      if (bobSim.isTurnBasedPlaybackActive()) {
        remoteAudioEvents.push(ev);
      }
    });
    bobSim.configureHole({
      mainPhysics: bobWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: (ev) => remoteAudioEvents.push(ev),
    });
    bobSim.setMatchConfig('turn_based', true, 'bob');

    bobSim.ingestPuttEvents({ alice: puttEv }, 2080, 1.08, bobLoop);
    let liveSec = 1.08;
    for (let f = 0; f < 450 && bobSim.isTurnBasedPlaybackActive(); f++) {
      liveSec += 1 / 60;
      bobSim.step(1 / 60, liveSec, bobLoop);
    }

    // Bob's OWN local ball should have been knocked forward & generated a local ball_hit sound!
    expect(remoteAudioEvents.some((e) => e.type === 'ball_hit')).toBe(true);
    expect(bobLocalBall.atRest).toBe(true);

    // ZERO DESYNC: Both Alice's ball and Bob's bumped ball must match identically on both machines!
    const aliceFinalOnBob = bobSim.getSimulatedBalls().get('alice')!;
    expect(aliceFinalOnBob.position[0]).toBeCloseTo(aliceLocalBall.position[0], 4);
    expect(aliceFinalOnBob.position[1]).toBeCloseTo(aliceLocalBall.position[1], 4);
    expect(aliceFinalOnBob.position[2]).toBeCloseTo(aliceLocalBall.position[2], 4);

    expect(bobLocalBall.position[0]).toBeCloseTo(bobFinalOnAlice.position[0], 4);
    expect(bobLocalBall.position[1]).toBeCloseTo(bobFinalOnAlice.position[1], 4);
    expect(bobLocalBall.position[2]).toBeCloseTo(bobFinalOnAlice.position[2], 4);

    // Final-result audit confirms zero desync on BOTH balls, and reports full repro payload if divergent!
    const audit = bobSim.getCompletedAudit(strokeId);
    expect(audit).toBeDefined();
    expect(
      evaluateSimulationDesync({
        audit: audit!,
        ballClientId: 'bob',
        authoritativePosition: bobFinalOnAlice.position,
        authoritativeSunk: bobFinalOnAlice.sunk,
        courseId: 'coastal-breeze',
        courseName: 'Coastal Breeze',
        holeName: 'Welcome Dock',
        mode: 'turn_based',
        ballCollisions: true,
      })
    ).toBeNull();

    // Simulated divergence (> 1.5 cm) emits full reproducible diagnostic report!
    const desync = evaluateSimulationDesync({
      audit: audit as CompletedStrokeAudit,
      ballClientId: 'bob',
      authoritativePosition: [
        bobFinalOnAlice.position[0] + 0.12,
        bobFinalOnAlice.position[1],
        bobFinalOnAlice.position[2],
      ],
      authoritativeSunk: false,
      courseId: 'coastal-breeze',
      courseName: 'Coastal Breeze',
      holeName: 'Welcome Dock',
      mode: 'turn_based',
      ballCollisions: true,
    });
    expect(desync).not.toBeNull();
    expect(desync!.courseId).toBe('coastal-breeze');
    expect(desync!.deltaMeters).toBeCloseTo(0.12, 3);
    expect(desync!.puttEvent.strokeId).toBe(strokeId);
    expect(desync!.puttEvent.otherBalls?.[0].clientId).toBe('bob');
  });

  it('does NOT collide the opening Turn-Based tee shot with waiting players whose balls are not yet on the tee', () => {
    const tris = makeFlatGreenWithBackWall();
    const bobWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    // Bob's local ball is initialized at the EXACT same tee coordinates as Alice,
    // because Bob hasn't teed off yet!
    const bobLocalBall = bobWorld.spawnBall('local-player', [0, 0, 2.0]);
    const bobLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const bobSim = new MultiplayerPuttSimulator();
    const remoteAudioEvents: PhysicsEvent[] = [];

    bobWorld.onEvent((ev) => {
      if (bobSim.isTurnBasedPlaybackActive()) {
        remoteAudioEvents.push(ev);
      }
    });
    bobSim.configureHole({
      mainPhysics: bobWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: (ev) => remoteAudioEvents.push(ev),
    });
    bobSim.setMatchConfig('turn_based', true, 'bob');

    // Alice takes the opening tee shot — `otherBalls` is omitted because Bob is NOT placed yet!
    const openingPutt: PuttEvent = {
      strokeId: 'alice-0-1-opening',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 3000,
      obstacleTimeSec: 1.0,
      position: [0, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -2.5],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 2.5,
      sweetSpot: 1,
      strokeCount: 1,
    };

    bobSim.ingestPuttEvents({ alice: openingPutt }, 3050, 1.05, bobLoop);
    let liveSec = 1.05;
    for (let f = 0; f < 400 && bobSim.isTurnBasedPlaybackActive(); f++) {
      liveSec += 1 / 60;
      bobSim.step(1 / 60, liveSec, bobLoop);
    }

    // ZERO ball_hit events, Bob's unplaced ball stayed untouched at tee, and Alice's shot rolled cleanly!
    expect(remoteAudioEvents.some((e) => e.type === 'ball_hit')).toBe(false);
    expect(bobLocalBall.position[2]).toBeCloseTo(2.0, 5);
    const aliceFinal = bobSim.getSimulatedBalls().get('alice')!;
    expect(aliceFinal.position[2]).toBeLessThan(-0.5);
  });

  it('simulates Simultaneous remote putts at their own exact hit timestamps WITHOUT rolling back rendered obstacles', () => {
    const tris = makeFlatGreenWithBackWall();
    // Gate at z=0: at phase=0 (t=0) center x=0 (BLOCKS x=0!);
    // at phase=PI/2 (t=PI/4 ≈ 0.785s) center x=+amplitude (OPEN at x=0!)
    const gate: ObstacleInstance = {
      id: 'gate-sim',
      kind: 'sliding_gate',
      position: [0, 0, 0],
      yawDeg: 0,
      pointA: [-1.6, 0, 0],
      pointB: [1.6, 0, 0],
      gateProportion: 0.35,
      speed: 2.0,
      phaseOffset: 0,
      material: 'wood_bumper',
    };

    const visualObstacles = new MovingObstaclePhysics([gate]);
    const mainWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: false,
    });
    mainWorld.setDynamicTriangles(visualObstacles.dynamicTriangles);
    mainWorld.spawnBall('local-player', [2.0, 0, 2.0]);
    const mainLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);

    const sim = new MultiplayerPuttSimulator();
    const remoteSounds: Array<{ ev: PhysicsEvent; cid: string }> = [];
    sim.configureHole({
      mainPhysics: mainWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: new MovingObstaclePhysics([gate]),
      updateVisualObstacles: (sec) => visualObstacles.update(sec),
      onRemotePhysicsEvent: (ev, cid) => remoteSounds.push({ ev, cid }),
    });
    // Isolated simultaneous mode (ballCollisions=false) simulates each peer independently
    sim.setMatchConfig('simultaneous', false, 'alice');

    // Compute exact hit timestamps so Bob's ball arrives at z=0 when gate is BLOCKING (t ≈ PI/2 * 2 = 3.14s -> sin(2*t)=0),
    // while Charlie's ball arrives at z=0 when gate is WIDE OPEN (t ≈ 3.927s -> sin(2*t)=+1)!
    // At speed 3.0 m/s from z=1.5 to z=0 takes ~0.52s.
    const tHitBob = 2.62; // reaches z=0 around t=3.14s -> sin(6.28)=0 -> gate right at x=0 (BLOCKS!)
    const tHitCharlie = 3.41; // reaches z=0 around t=3.93s -> sin(7.85)=+1 -> gate slid away to +X (PASSES!)

    // Live clock is at 3.55 s when both events arrive!
    let liveSec = 3.55;
    sim.step(1 / 60, liveSec, mainLoop);
    expect(sim.getVisualObstacleSec()).toBeCloseTo(3.55, 5);

    const bobEv: PuttEvent = {
      strokeId: 'bob-0-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 10000 + tHitBob * 1000,
      obstacleTimeSec: tHitBob,
      position: [0, BALL_RADIUS + 0.001, 1.5],
      velocity: [0, 0, -3.0],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 1.5],
      impactSpeed: 3.0,
      sweetSpot: 1,
      strokeCount: 1,
    };
    const charlieEv: PuttEvent = {
      strokeId: 'charlie-0-1',
      seq: 1,
      clientId: 'charlie',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 10000 + tHitCharlie * 1000,
      obstacleTimeSec: tHitCharlie,
      position: [0, BALL_RADIUS + 0.001, 1.5],
      velocity: [0, 0, -3.0],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 1.5],
      impactSpeed: 3.0,
      sweetSpot: 1,
      strokeCount: 1,
    };

    sim.ingestPuttEvents(
      { bob: bobEv, charlie: charlieEv },
      10000 + liveSec * 1000,
      liveSec,
      mainLoop
    );

    // Rendered obstacle clock MUST NOT roll back in Simultaneous mode!
    expect(sim.getClockMode()).toBe('live');
    expect(sim.getVisualObstacleSec()).toBeCloseTo(3.55, 5);

    for (let f = 0; f < 450; f++) {
      liveSec += 1 / 60;
      sim.step(1 / 60, liveSec, mainLoop);
      // Rendered obstacles stay monotonically locked to live time throughout!
      expect(sim.getVisualObstacleSec()).toBeCloseTo(liveSec, 5);
    }

    const bobFinal = sim.getSimulatedBalls().get('bob')!;
    const charlieFinal = sim.getSimulatedBalls().get('charlie')!;

    // Bob's ball bounced BACK off the closed gate (stays on +Z side!)
    expect(bobFinal.position[2]).toBeGreaterThan(0.1);
    // Charlie's ball rolled cleanly THROUGH the open gate onto the -Z side!
    expect(charlieFinal.position[2]).toBeLessThan(-1.5);

    // Local SFX were generated for both remote players without network sound events!
    expect(
      remoteSounds.some((s) => s.cid === 'bob' && s.ev.type === 'putt')
    ).toBe(true);
    expect(
      remoteSounds.some((s) => s.cid === 'bob' && s.ev.type === 'bounce')
    ).toBe(true);
    expect(
      remoteSounds.some((s) => s.cid === 'charlie' && s.ev.type === 'putt')
    ).toBe(true);
  });

  it('ignores seeded pre-existing putt events on room join and handles manual reset events', () => {
    const tris = makeFlatGreenWithBackWall();
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: false,
    });
    world.spawnBall('local-player', [0, 0, 2]);
    const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
    const sim = new MultiplayerPuttSimulator();
    const events: PhysicsEvent[] = [];

    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: (ev) => events.push(ev),
    });
    sim.setMatchConfig('simultaneous', false, 'alice');

    const oldEv: PuttEvent = {
      strokeId: 'bob-0-old',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 5000,
      obstacleTimeSec: 1.0,
      position: [0, BALL_RADIUS + 0.001, 2],
      velocity: [0, 0, -2],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2],
      impactSpeed: 2,
      sweetSpot: 1,
      strokeCount: 1,
    };

    // Seeding prevents replaying strokes that already existed before we joined
    sim.seedConsumedEvents({ bob: oldEv });
    sim.ingestPuttEvents({ bob: oldEv }, 5100, 1.1, loop);
    expect(sim.getSimulatedBalls().size).toBe(0);
    expect(events.length).toBe(0);

    // Manual reset event snaps remote ball cleanly and emits local OOB audio cue
    const resetEv: PuttEvent = {
      strokeId: 'bob-0-reset',
      seq: 2,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'reset',
      hitTimeMs: 6000,
      obstacleTimeSec: 2.0,
      position: [0.5, BALL_RADIUS + 0.001, 1.0],
      velocity: [0, 0, 0],
      lastSafePosition: [0.5, BALL_RADIUS + 0.001, 1.0],
      impactSpeed: 0.4,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.ingestPuttEvents({ bob: resetEv }, 6050, 2.05, loop);
    const snap = sim.getSimulatedBalls().get('bob')!;
    expect(snap.moving).toBe(false);
    expect(snap.position[0]).toBeCloseTo(0.5, 4);
    expect(events.some((e) => e.type === 'oob')).toBe(true);
  });

  it('fast-forwards an interrupted Turn-Based playback to its exact resting position before starting the next shot', () => {
    const tris = makeFlatGreenWithBackWall();

    // 1. Reference uninterrupted simulation of Bob's shot
    const refWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const bobEv1: PuttEvent = {
      strokeId: 'bob-0-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 10000,
      obstacleTimeSec: 1.0,
      position: [0, BALL_RADIUS + 0.001, 2.5],
      velocity: [0.18, 0.04, -3.4],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.5],
      impactSpeed: 3.4,
      sweetSpot: 1,
      strokeCount: 1,
    };
    refWorld.launchBallFromEvent('bob', {
      position: bobEv1.position,
      velocity: bobEv1.velocity,
      lastSafePosition: bobEv1.lastSafePosition,
      strokeCount: 1,
    });
    for (let i = 0; i < 240 * 15; i++) {
      refWorld.step(FIXED_PHYSICS_DT);
      if (!refWorld.hasMovingBalls()) break;
    }
    const expectedPos = [...refWorld.getBall('bob')!.position];

    // 2. Receiver plays only 0.5 s of Bob's first shot (e.g., tab throttled)
    //    before Bob's second shot arrives and interrupts playback!
    const rxWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    rxWorld.spawnBall('local-player', [2.0, 0, 2.0]);
    const rxLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: rxWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
    });
    sim.setMatchConfig('turn_based', true, 'alice');

    sim.ingestPuttEvents({ bob: bobEv1 }, 10050, 1.05, rxLoop);
    for (let f = 0; f < 30; f++) {
      sim.step(1 / 60, 1.05 + f / 60, rxLoop);
    }
    // Still rolling at 0.5 s!
    expect(sim.isTurnBasedPlaybackActive()).toBe(true);

    // Second shot arrives early while first shot is still mid-roll
    const bobEv2: PuttEvent = {
      strokeId: 'bob-0-2',
      seq: 2,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 16000,
      obstacleTimeSec: 7.0,
      position: [expectedPos[0], expectedPos[1], expectedPos[2]],
      velocity: [0, 0, -1.0],
      lastSafePosition: [expectedPos[0], expectedPos[1], expectedPos[2]],
      impactSpeed: 1.0,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.ingestPuttEvents({ bob: bobEv2 }, 16050, 7.05, rxLoop);

    // First shot's completed audit must match the exact uninterrupted resting position!
    const audit1 = sim.getCompletedAudit('bob-0-1');
    expect(audit1).toBeDefined();
    expect(audit1!.finalBalls['bob'].position).toEqual(expectedPos);
  });

  it('supports Simultaneous + Ball Collisions by fast-forwarding arriving shots to unified live time and waking bumped balls', () => {
    const tris = makeFlatGreenWithBackWall();

    // Alice's ball is already resting on the fairway at (0, y, 0.2) after 1 stroke;
    // Bob putts from (0, y, 2.0) straight toward Alice at t = 2.0 s.
    const aliceWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
      teeClearZonePosition: [0, 0, 3.0],
    });
    const aliceLocal = aliceWorld.spawnBall('local-player', [0, 0, 0.2]);
    aliceLocal.strokes = 1;
    aliceLocal.ownerId = 'alice';
    const bobOnAlice = aliceWorld.spawnBall('bob', [0, 0, 2.0]);
    bobOnAlice.strokes = 1;
    bobOnAlice.ownerId = 'bob';

    const aliceLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const aliceSim = new MultiplayerPuttSimulator();
    let localDisturbed = false;
    aliceSim.configureHole({
      mainPhysics: aliceWorld,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
      onUnifiedLocalBallDisturbed: (ch) => {
        if (ch.startedMoving) localDisturbed = true;
      },
    });
    aliceSim.setMatchConfig('simultaneous', true, 'alice');
    expect(aliceSim.isUnifiedSimCollisionsActive()).toBe(true);

    // Advance unified clock to t = 2.10 s (Bob's shot at t = 2.00 s arrives 100 ms late!)
    let liveSec = 2.0;
    aliceSim.step(1 / 60, liveSec, aliceLoop);
    liveSec = 2.1;
    aliceSim.step(1 / 60, liveSec, aliceLoop);

    const bobEv: PuttEvent = {
      strokeId: 'bob-sim-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 12000,
      obstacleTimeSec: 2.0,
      position: [0, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -3.2],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 3.2,
      sweetSpot: 1,
      strokeCount: 2,
    };

    aliceSim.ingestPuttEvents({ bob: bobEv }, 12100, liveSec, aliceLoop);

    // Bob's ball immediately jumped forward ~0.31 m (100 ms at ~3.2 m/s) to match live time!
    const bobSnapImmediate = aliceSim.getSimulatedBalls().get('bob')!;
    expect(bobSnapImmediate.moving).toBe(true);
    expect(bobSnapImmediate.position[2]).toBeLessThan(1.75);

    // Step live until collision wakes Alice's ball, verify Alice must wait until it stops!
    let sawAliceMoving = false;
    for (let f = 0; f < 360; f++) {
      liveSec += 1 / 60;
      aliceSim.step(1 / 60, liveSec, aliceLoop);
      if (!aliceLocal.atRest) {
        sawAliceMoving = true;
      }
    }

    expect(sawAliceMoving || localDisturbed).toBe(true);
    // Alice's ball was pushed forward (z < -1.0) and came to rest cleanly without incrementing Alice's strokes!
    expect(aliceLocal.atRest).toBe(true);
    expect(aliceLocal.strokes).toBe(1);
    expect(aliceLocal.position[2]).toBeLessThan(-1.0);
  });

  it('converges bit-identically on both peers when two Simultaneous + Collisions shots overlap within network latency (rollback & replay)', () => {
    const tris = makeFlatGreenWithBackWall();

    // Setup Alice and Bob worlds with identical initial resting balls on a crossing collision course:
    // Alice at (-1.0, y, 0.0) shooting +X, Bob at (0.0, y, 1.0) shooting -Z!
    const makePeer = (localId: string, remoteId: string, localStart: [number, number, number], remoteStart: [number, number, number]) => {
      const world = new PhysicsWorld({
        triangles: tris,
        cups: [],
        oobMinY: -4,
        ballCollisions: true,
        ignoreUntouchedTeeBalls: true,
      });
      const lb = world.spawnBall('local-player', localStart);
      lb.strokes = 1;
      lb.ownerId = localId;
      const rb = world.spawnBall(remoteId, remoteStart);
      rb.strokes = 1;
      rb.ownerId = remoteId;
      const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
      const sim = new MultiplayerPuttSimulator();
      sim.configureHole({
        mainPhysics: world,
        localBallId: 'local-player',
        holeIndex: 0,
        cups: [],
        oobMinY: -4,
        obstacleSampler: null,
        updateVisualObstacles: () => {},
        onRemotePhysicsEvent: () => {},
      });
      sim.setMatchConfig('simultaneous', true, localId);
      return { world, lb, rb, loop, sim };
    };

    const alice = makePeer('alice', 'bob', [-1.0, 0, 0.0], [0.0, 0, 1.13]);
    const bob = makePeer('bob', 'alice', [0.0, 0, 1.13], [-1.0, 0, 0.0]);

    // Initialize both unified clocks at t = 5.0 s
    let t = 5.0;
    alice.sim.step(1 / 60, t, alice.loop);
    bob.sim.step(1 / 60, t, bob.loop);

    // Tick 1200 (t = 5.000 s): Bob shoots first locally
    const bobHitTick = bob.sim.getUnifiedSimTick(t);
    bob.sim.saveUnifiedPreStrikeCheckpoint(t);
    const bobEv: PuttEvent = {
      strokeId: 'bob-cross-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15000,
      obstacleTimeSec: bobHitTick * FIXED_PHYSICS_DT,
      position: [0.0, BALL_RADIUS + 0.001, 1.13],
      velocity: [0.0, 0, -2.6],
      lastSafePosition: [0.0, BALL_RADIUS + 0.001, 1.13],
      impactSpeed: 2.6,
      sweetSpot: 1,
      strokeCount: 2,
    };
    bob.world.launchBallFromEvent('local-player', {
      position: bobEv.position,
      velocity: bobEv.velocity,
      lastSafePosition: bobEv.lastSafePosition,
      strokeCount: 2,
    });
    bob.sim.notifyLocalShotStarted(bobEv.obstacleTimeSec, bob.loop, bobEv.strokeId, bobEv);

    // Advance 3 frames (~50 ms): Bob's event hasn't reached Alice yet!
    for (let f = 0; f < 3; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }

    // At t ≈ 5.050 s: Alice shoots locally BEFORE receiving Bob's earlier shot!
    const aliceHitTick = alice.sim.getUnifiedSimTick(t);
    alice.sim.saveUnifiedPreStrikeCheckpoint(t);
    const aliceEv: PuttEvent = {
      strokeId: 'alice-cross-1',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15050,
      obstacleTimeSec: aliceHitTick * FIXED_PHYSICS_DT,
      position: [-1.0, BALL_RADIUS + 0.001, 0.0],
      velocity: [2.6, 0, 0.0],
      lastSafePosition: [-1.0, BALL_RADIUS + 0.001, 0.0],
      impactSpeed: 2.6,
      sweetSpot: 1,
      strokeCount: 2,
    };
    alice.world.launchBallFromEvent('local-player', {
      position: aliceEv.position,
      velocity: aliceEv.velocity,
      lastSafePosition: aliceEv.lastSafePosition,
      strokeCount: 2,
    });
    alice.sim.notifyLocalShotStarted(aliceEv.obstacleTimeSec, alice.loop, aliceEv.strokeId, aliceEv);

    // Advance another 3 frames (~50 ms): BOTH peers now receive each other's PuttEvent late!
    for (let f = 0; f < 3; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }

    alice.sim.ingestPuttEvents({ bob: bobEv }, 15100, t, alice.loop);
    bob.sim.ingestPuttEvents({ alice: aliceEv }, 15100, t, bob.loop);

    // Step both worlds until both balls settle
    for (let f = 0; f < 360; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }

    const alicePosOnAlice = alice.world.getBall('local-player')!.position;
    const bobPosOnAlice = alice.world.getBall('bob')!.position;
    const bobPosOnBob = bob.world.getBall('local-player')!.position;
    const alicePosOnBob = bob.world.getBall('alice')!.position;

    // Both peers MUST converge to BIT-FOR-BIT IDENTICAL final resting positions!
    expect(alicePosOnAlice).toEqual(alicePosOnBob);
    expect(bobPosOnAlice).toEqual(bobPosOnBob);
    // And confirm the balls actually collided (deflecting off their original straight axes!)
    expect(Math.abs(alicePosOnAlice[2])).toBeGreaterThan(0.05);
    expect(Math.abs(bobPosOnBob[0])).toBeGreaterThan(0.05);
  });

  it('cancels a local putt on rollback if another player’s ball hit it first before the putt tick', () => {
    const tris = makeFlatGreenWithBackWall();

    // Alice's ball is resting at (0, y, 0.0); Bob's ball is 0.14 m behind at (0, y, 0.14).
    // At t = 5.000 s, Bob shoots straight into Alice at 4.0 m/s -> hits Alice ~25 ms later!
    // At t = 5.050 s (BEFORE Bob's PuttEvent arrives on Alice at 5.083 s), Alice putts sideways (+X).
    // When Bob's earlier shot arrives and rolls back, Alice discovers her ball was ALREADY moving at
    // t = 5.050 s -> Alice's putt is CANCELLED (stroke refunded, ball rolls purely along -Z from Bob's hit)!
    const makePeer = (localId: string, remoteId: string, localPos: [number, number, number], remotePos: [number, number, number]) => {
      const world = new PhysicsWorld({
        triangles: tris,
        cups: [],
        oobMinY: -4,
        ballCollisions: true,
        teeClearZonePosition: [0, 0, 3.0],
      });
      const lb = world.spawnBall('local-player', localPos);
      lb.strokes = 1;
      lb.ownerId = localId;
      const rb = world.spawnBall(remoteId, remotePos);
      rb.strokes = 1;
      rb.ownerId = remoteId;
      const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
      const sim = new MultiplayerPuttSimulator();
      let cancelledCount = 0;
      sim.configureHole({
        mainPhysics: world,
        localBallId: 'local-player',
        holeIndex: 0,
        cups: [],
        oobMinY: -4,
        obstacleSampler: null,
        updateVisualObstacles: () => {},
        onRemotePhysicsEvent: () => {},
        onUnifiedLocalBallDisturbed: (ch) => {
          if (ch.cancelledLocalShot) cancelledCount++;
        },
      });
      sim.setMatchConfig('simultaneous', true, localId);
      return { world, lb, rb, loop, sim, getCancelledCount: () => cancelledCount };
    };

    const alice = makePeer('alice', 'bob', [0, 0, 0.0], [0, 0, 0.14]);
    const bob = makePeer('bob', 'alice', [0, 0, 0.14], [0, 0, 0.0]);

    let t = 5.0;
    alice.sim.step(1 / 60, t, alice.loop);
    bob.sim.step(1 / 60, t, bob.loop);

    // Bob shoots at t = 5.000 s straight toward Alice (-Z)
    const bobHitTick = bob.sim.getUnifiedSimTick(t);
    bob.sim.saveUnifiedPreStrikeCheckpoint(t);
    const bobEv: PuttEvent = {
      strokeId: 'bob-hit-first',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15000,
      obstacleTimeSec: bobHitTick * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, 0.14],
      velocity: [0, 0, -4.0],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 0.14],
      impactSpeed: 4.0,
      sweetSpot: 1,
      strokeCount: 2,
    };
    bob.world.launchBallFromEvent('local-player', {
      position: bobEv.position,
      velocity: bobEv.velocity,
      lastSafePosition: bobEv.lastSafePosition,
      strokeCount: 2,
    });
    bob.sim.notifyLocalShotStarted(bobEv.obstacleTimeSec, bob.loop, bobEv.strokeId, bobEv);

    // Advance 3 frames (~50 ms): on Bob's world, Bob ALREADY collided with Alice (~25 ms in)!
    for (let f = 0; f < 3; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }

    // Alice (unaware of Bob's hit yet!) putts sideways (+X) at t ≈ 5.050 s
    const aliceHitTick = alice.sim.getUnifiedSimTick(t);
    alice.sim.saveUnifiedPreStrikeCheckpoint(t);
    const aliceEv: PuttEvent = {
      strokeId: 'alice-too-late',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15050,
      obstacleTimeSec: aliceHitTick * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, 0.0],
      velocity: [3.0, 0, 0],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 0.0],
      impactSpeed: 3.0,
      sweetSpot: 1,
      strokeCount: 2,
    };
    alice.world.launchBallFromEvent('local-player', {
      position: aliceEv.position,
      velocity: aliceEv.velocity,
      lastSafePosition: aliceEv.lastSafePosition,
      strokeCount: 2,
    });
    alice.sim.notifyLocalShotStarted(aliceEv.obstacleTimeSec, alice.loop, aliceEv.strokeId, aliceEv);

    // Advance 2 frames (~33 ms), then both receive each other's PuttEvent
    for (let f = 0; f < 2; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }
    alice.sim.ingestPuttEvents({ bob: bobEv }, 15083, t, alice.loop);
    bob.sim.ingestPuttEvents({ alice: aliceEv }, 15083, t, bob.loop);

    // Alice's local putt was cancelled and stroke count refunded back to 1!
    expect(alice.getCancelledCount()).toBe(1);
    expect(alice.lb.strokes).toBe(1);

    // Run both worlds to rest
    for (let f = 0; f < 360; f++) {
      t += 1 / 60;
      alice.sim.step(1 / 60, t, alice.loop);
      bob.sim.step(1 / 60, t, bob.loop);
    }

    // Both peers agree bit-for-bit, AND Alice's ball had ZERO sideways (+X) motion (putt never happened!)
    expect(alice.lb.position).toEqual(bob.world.getBall('alice')!.position);
    expect(bob.lb.position).toEqual(alice.world.getBall('bob')!.position);
    expect(Math.abs(alice.lb.position[0])).toBeLessThan(1e-6);
    expect(alice.lb.position[2]).toBeLessThan(-1.0);
  });

  it('notifies settledToRest and never double-steps a moving local ball when a late remote shot arrives in Simultaneous + Collisions', () => {
    const tris = makeFlatGreenWithBackWall();
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
      teeClearZonePosition: [0, 0, 3.0],
    });
    const localBall = world.spawnBall('local-player', [0, 0, 1.0]);
    localBall.strokes = 1;
    localBall.ownerId = 'rob';
    const remoteBall = world.spawnBall('cait', [1.5, 0, 1.0]);
    remoteBall.strokes = 1;
    remoteBall.ownerId = 'cait';

    let restEventCount = 0;
    let settledViaDisturbed = 0;
    world.onEvent((ev) => {
      if (ev.type === 'rest' && ev.ballId === 'local-player') {
        restEventCount++;
      }
    });

    const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
      onUnifiedLocalBallDisturbed: (change) => {
        if (change.settledToRest) settledViaDisturbed++;
      },
    });
    sim.setMatchConfig('simultaneous', true, 'rob');

    // Launch a gentle local putt at t = 10.0 s (rolls ~1.2 s before settling)
    let t = 10.0;
    sim.step(1 / 60, t, loop);
    const robEv: PuttEvent = {
      strokeId: 'rob-1',
      seq: 1,
      clientId: 'rob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 20000,
      obstacleTimeSec: sim.getUnifiedSimTick(t) * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, 1.0],
      velocity: [0, 0, -0.55],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 1.0],
      impactSpeed: 0.55,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.saveUnifiedPreStrikeCheckpoint(t);
    world.launchBallFromEvent('local-player', {
      position: robEv.position,
      velocity: robEv.velocity,
      lastSafePosition: robEv.lastSafePosition,
      strokeCount: 2,
    });
    sim.notifyLocalShotStarted(robEv.obstacleTimeSec, loop, robEv.strokeId, robEv);

    // Advance until right before localBall finishes settling
    for (let f = 0; f < 45; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
    }
    expect(localBall.atRest).toBe(false);

    // A very delayed remote shot arrives whose timestamp predates the earliest checkpoint
    // (previously fell into the else fast-forward branch, double-stepping localBall to rest
    // with suppressEvents=true and permanently stranding ballAtRest=false!)
    const lateRemoteEv: PuttEvent = {
      strokeId: 'cait-late',
      seq: 1,
      clientId: 'cait',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 18500,
      obstacleTimeSec: t - 2.5,
      position: [1.5, BALL_RADIUS + 0.001, 1.0],
      velocity: [0, 0, -1.2],
      lastSafePosition: [1.5, BALL_RADIUS + 0.001, 1.0],
      impactSpeed: 1.2,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.ingestPuttEvents({ cait: lateRemoteEv }, 20750, t, loop);

    // Finish stepping until everything settles
    for (let f = 0; f < 240; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
    }

    expect(localBall.atRest).toBe(true);
    // Either normal physics rest OR settledToRest notification MUST have fired!
    expect(restEventCount + settledViaDisturbed).toBeGreaterThanOrEqual(1);
  });

  it('emits onUnifiedRemoteBallDisturbed and updates strokeId when a resting bot ball is knocked into the cup', () => {
    const holeDef: HoleDefinition = {
      id: 'knock-in-hole',
      name: 'Knock In Test',
      par: 2,
      tee: { position: [0, 0, 2.0], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -2.0], label: 'Cup' }],
      oobMinY: -4,
      pieces: [
        {
          id: 'p1',
          kind: 'straight',
          position: [0, 0, 2.5],
          yawDeg: 0,
          length: 5.5,
          width: 2.0,
          surface: 'fairway',
          walls: { left: true, right: true, start: true, end: true },
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
    };
    const compiled = compileHole(holeDef);
    const cupPos = compiled.cups[0].position;
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: -4,
      ballCollisions: true,
      teeClearZonePosition: compiled.tee.position,
    });
    const localBall = world.spawnBall('local-player', [0, 0, -1.0]);
    localBall.strokes = 1;
    localBall.ownerId = 'host';

    const botId = 'bot-average-1';
    const botBall = world.setBallRestingState(
      botId,
      [0, BALL_RADIUS + 0.001, -1.75],
      false,
      1
    );
    botBall.ownerId = botId;

    const disturbances: Array<{
      clientId: string;
      strokeId: string;
      sunk: boolean;
      strokes: number;
    }> = [];

    const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [{ id: 'cup-1', position: cupPos, normal: [0, 1, 0] }],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
      onUnifiedRemoteBallDisturbed: (d) => disturbances.push(d),
    });
    sim.setMatchConfig('simultaneous', true, 'host');
    sim.seedUnifiedRemoteBaseline(
      botId,
      'bot-prev-stroke',
      botBall.position,
      false,
      1
    );

    let t = 5.0;
    sim.step(1 / 60, t, loop);
    expect(sim.getSimulatedBalls().get(botId)?.strokeId).toBe('bot-prev-stroke');

    // Host putts straight into the bot's ball, knocking it into the cup!
    sim.saveUnifiedPreStrikeCheckpoint(t);
    const hostEv: PuttEvent = {
      strokeId: 'host-knock-in',
      seq: 1,
      clientId: 'host',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 15000,
      obstacleTimeSec: sim.getUnifiedSimTick(t) * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, -1.2],
      velocity: [0, 0, -1.3],
      lastSafePosition: [0, BALL_RADIUS + 0.001, -1.2],
      impactSpeed: 1.3,
      sweetSpot: 1,
      strokeCount: 2,
    };
    world.launchBallFromEvent('local-player', {
      position: hostEv.position,
      velocity: hostEv.velocity,
      lastSafePosition: hostEv.lastSafePosition,
      strokeCount: 2,
    });
    sim.notifyLocalShotStarted(hostEv.obstacleTimeSec, loop, hostEv.strokeId, hostEv);

    for (let f = 0; f < 240; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
      if (botBall.sunk && localBall.atRest) break;
    }

    expect(botBall.sunk).toBe(true);
    expect(disturbances.length).toBe(1);
    expect(disturbances[0].clientId).toBe(botId);
    expect(disturbances[0].sunk).toBe(true);
    expect(disturbances[0].strokeId).not.toBe('bot-prev-stroke');

    // Simulated snapshot keeps the fresh disturbed strokeId and sunk=true so callers
    // NEVER fall back to the stale pre-bump committed ball outside the hole!
    const snap = sim.getSimulatedBalls().get(botId)!;
    expect(snap.sunk).toBe(true);
    expect(snap.moving).toBe(false);
    expect(snap.strokeId).toBe(disturbances[0].strokeId);

    // Even if a stale bot PuttEvent from outside the cup arrives later, unified physics rejects it
    // without overwriting the disturbed snapshot!
    const staleBotEv: PuttEvent = {
      strokeId: 'bot-stale-putt',
      seq: 2,
      clientId: botId,
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 16000,
      obstacleTimeSec: t,
      position: [0, BALL_RADIUS + 0.001, -1.75],
      velocity: [0, 0, -0.9],
      lastSafePosition: [0, BALL_RADIUS + 0.001, -1.75],
      impactSpeed: 0.9,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.ingestPuttEvents({ [botId]: staleBotEv }, 16050, t, loop);
    expect(botBall.sunk).toBe(true);
    expect(sim.getSimulatedBalls().get(botId)?.strokeId).toBe(
      disturbances[0].strokeId
    );
  });

  it('pins hole-start and per-putt checkpoints and replays arbitrarily delayed multi-putt lists deterministically', () => {
    const tris = makeFlatGreenWithBackWall();
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const localBall = world.spawnBall('local-player', [0, 0, 2.0]);
    const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: () => {},
    });
    sim.setMatchConfig('simultaneous', true, 'alice');

    // Hole-start checkpoint at tick 0 is pinned immediately!
    expect(sim.getUnifiedCheckpointStats().earliestTick).toBe(0);
    expect(sim.getUnifiedCheckpointStats().pinned).toBeGreaterThanOrEqual(1);

    // Local player (Alice) takes a putt at t = 2.0s and lets it roll + settle
    let t = 2.0;
    sim.step(1 / 60, t, loop);
    sim.saveUnifiedPreStrikeCheckpoint(t);
    const aliceEv: PuttEvent = {
      strokeId: 'alice-0-1',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 12000,
      obstacleTimeSec: sim.getUnifiedSimTick(t) * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -2.0],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 2.0,
      sweetSpot: 1,
      strokeCount: 1,
    };
    world.launchBallFromEvent('local-player', {
      position: aliceEv.position,
      velocity: aliceEv.velocity,
      lastSafePosition: aliceEv.lastSafePosition,
      strokeCount: 1,
    });
    sim.notifyLocalShotStarted(aliceEv.obstacleTimeSec, loop, aliceEv.strokeId, aliceEv);

    // Advance 14 seconds (well beyond the old 4.8s rolling checkpoint cap and 10s stale threshold!)
    for (let f = 0; f < 840; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
    }
    expect(localBall.atRest).toBe(true);
    const aliceZBeforeLateBob = localBall.position[2];

    // Hole-start (tick 0) AND Alice's pre-putt checkpoint are STILL pinned!
    const stats = sim.getUnifiedCheckpointStats();
    expect(stats.earliestTick).toBe(0);
    expect(stats.pinned).toBeGreaterThanOrEqual(2);

    // Pre-compute Charlie's exact resting lie after shot 1 on a clear side lane (x = 0.8)
    // so Charlie's follow-up shot 2 starts from the true physical rest position.
    const refWorld = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const refCharlie = refWorld.spawnBall('charlie', [0.8, 0, 2.0]);
    refWorld.launchBallFromEvent('charlie', {
      position: [0.8, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -1.2],
      lastSafePosition: [0.8, BALL_RADIUS + 0.001, 2.0],
      strokeCount: 1,
    });
    for (let s = 0; s < 1200 && !refCharlie.atRest; s++) {
      refWorld.step(FIXED_PHYSICS_DT);
    }
    expect(refCharlie.atRest).toBe(true);
    const charlieAfterShot1: [number, number, number] = [
      refCharlie.position[0],
      refCharlie.position[1],
      refCharlie.position[2],
    ];

    // Now Bob's and Charlie's FULL per-hole putt lists arrive 15 seconds late:
    //  - Bob shot 1 at t = 1.0s (BEFORE Alice putted at t = 2.0s!), rolling directly into Alice's path
    //  - Charlie shot 1 at t = 1.2s + shot 2 at t = 8.0s (multi-putt list for a single player)
    const bobShot1: PuttEvent = {
      strokeId: 'bob-0-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 11000,
      obstacleTimeSec: 1.0,
      position: [0, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -1.6],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 1.6,
      sweetSpot: 1,
      strokeCount: 1,
    };
    const charlieShot1: PuttEvent = {
      strokeId: 'charlie-0-1',
      seq: 1,
      clientId: 'charlie',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 11200,
      obstacleTimeSec: 1.2,
      position: [0.8, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -1.2],
      lastSafePosition: [0.8, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 1.2,
      sweetSpot: 1,
      strokeCount: 1,
    };
    const charlieShot2: PuttEvent = {
      strokeId: 'charlie-0-2',
      seq: 2,
      clientId: 'charlie',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 18000,
      obstacleTimeSec: 8.0,
      position: charlieAfterShot1,
      velocity: [0, 0, -1.5],
      lastSafePosition: charlieAfterShot1,
      impactSpeed: 1.5,
      sweetSpot: 1,
      strokeCount: 2,
    };

    sim.ingestPuttEvents(
      { bob: [bobShot1], charlie: [charlieShot1, charlieShot2] },
      10000 + t * 1000,
      t,
      loop
    );

    // All delayed shots were ingested (not dropped as >10s stale!), rollback replayed
    // from pinned tick 0 cleanly, Alice's ball collided with Bob's earlier shot (changing Alice's final lie),
    // and both of Charlie's shots in his per-hole list executed in chronological order!
    const bobSnap = sim.getSimulatedBalls().get('bob')!;
    const charlieSnap = sim.getSimulatedBalls().get('charlie')!;
    expect(bobSnap).toBeDefined();
    expect(bobSnap.strokeId).toBe('bob-0-1');
    expect(charlieSnap).toBeDefined();
    expect(charlieSnap.strokeId).toBe('charlie-0-2');
    expect(charlieSnap.position[2]).toBeLessThan(charlieAfterShot1[2] - 0.5);
    expect(charlieSnap.moving).toBe(false);
    expect(Math.abs(localBall.position[2] - aliceZBeforeLateBob)).toBeGreaterThan(
      0.05
    );
    expect(localBall.atRest).toBe(true);
    // Pinned checkpoints now include tick 0 + pre-putts for Bob #1, Charlie #1, Alice #1, and Charlie #2
    expect(sim.getUnifiedCheckpointStats().earliestTick).toBe(0);
    expect(sim.getUnifiedCheckpointStats().pinned).toBeGreaterThanOrEqual(5);
  });

  it('invalidates a delayed putt when an earlier already-settled shot had put that ball in motion, preserves deterministic stroke counts, and retains resets across rollbacks', () => {
    const tris = makeFlatGreenWithBackWall();
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -4,
      ballCollisions: true,
    });
    const localBall = world.spawnBall('local-player', [0, 0, 2.0]);
    const bobBall = world.spawnBall('bob', [0, 0, 1.3]);
    bobBall.ownerId = 'bob';
    const charlieBall = world.spawnBall('charlie', [0.9, 0, 2.0]);
    charlieBall.ownerId = 'charlie';

    const remoteAudio: Array<{ type: string; clientId: string }> = [];
    const loop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);
    const sim = new MultiplayerPuttSimulator();
    sim.configureHole({
      mainPhysics: world,
      localBallId: 'local-player',
      holeIndex: 0,
      cups: [],
      oobMinY: -4,
      obstacleSampler: null,
      updateVisualObstacles: () => {},
      onRemotePhysicsEvent: (ev, cid) => {
        remoteAudio.push({ type: ev.type, clientId: cid });
      },
    });
    sim.setMatchConfig('simultaneous', true, 'alice');

    // 1. Alice putts straight into Bob's stationary ball at t = 1.0s!
    //    Alice collides with Bob around t ≈ 1.25s, knocking Bob forward down -Z,
    //    and BOTH balls come completely to rest by t = 6.0s!
    let t = 1.0;
    sim.step(1 / 60, t, loop);
    sim.saveUnifiedPreStrikeCheckpoint(t);
    const aliceEv: PuttEvent = {
      strokeId: 'alice-0-1',
      seq: 1,
      clientId: 'alice',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 11000,
      obstacleTimeSec: sim.getUnifiedSimTick(t) * FIXED_PHYSICS_DT,
      position: [0, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -2.4],
      lastSafePosition: [0, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 2.4,
      sweetSpot: 1,
      strokeCount: 1,
    };
    world.launchBallFromEvent('local-player', {
      position: aliceEv.position,
      velocity: aliceEv.velocity,
      lastSafePosition: aliceEv.lastSafePosition,
      strokeCount: 1,
    });
    sim.notifyLocalShotStarted(aliceEv.obstacleTimeSec, loop, aliceEv.strokeId, aliceEv);

    for (let f = 0; f < 360; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
    }
    expect(localBall.atRest).toBe(true);
    expect(bobBall.atRest).toBe(true);
    expect(world.hasMovingBalls()).toBe(false);
    // Confirm Alice actually bumped Bob well forward of z = 1.3!
    const bobRestAfterBump: [number, number, number] = [
      bobBall.position[0],
      bobBall.position[1],
      bobBall.position[2],
    ];
    expect(bobRestAfterBump[2]).toBeLessThan(0.5);

    // 2. Now at t = 7.0s (AFTER Alice's shot already settled and hasMovingBalls() === false!),
    //    Bob's delayed putt list arrives containing:
    //    - bob-0-1 at t = 1.4s (INVALID: Bob's ball was already moving/displaced from z=1.3 by Alice!)
    //    - bob-0-2 at t = 6.5s (VALID: from Bob's true post-bump resting spot, carrying stale strokeCount: 2!)
    const bobInvalidShot: PuttEvent = {
      strokeId: 'bob-0-1',
      seq: 1,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 11400,
      obstacleTimeSec: 1.4,
      position: [0, BALL_RADIUS + 0.001, 1.3],
      velocity: [1.5, 0, 0], // Would launch sideways +X if falsely applied!
      lastSafePosition: [0, BALL_RADIUS + 0.001, 1.3],
      impactSpeed: 1.5,
      sweetSpot: 1,
      strokeCount: 1,
    };
    const bobValidShot: PuttEvent = {
      strokeId: 'bob-0-2',
      seq: 2,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 16500,
      obstacleTimeSec: 6.5,
      position: bobRestAfterBump,
      velocity: [0, 0, -1.0],
      lastSafePosition: bobRestAfterBump,
      impactSpeed: 1.0,
      sweetSpot: 1,
      strokeCount: 2, // Stale sender count assuming bob-0-1 counted!
    };

    remoteAudio.length = 0;
    sim.ingestPuttEvents(
      { bob: [bobInvalidShot, bobValidShot] },
      10000 + t * 1000,
      t,
      loop
    );

    // Step to settle Bob's valid shot
    for (let f = 0; f < 240; f++) {
      t += 1 / 60;
      sim.step(1 / 60, t, loop);
    }

    // Bob's invalid shot was rejected (only 1 putt SFX for Bob, NOT 2; stayed on x ≈ 0, NOT launched +X!)
    const bobPuttSfx = remoteAudio.filter(
      (a) => a.clientId === 'bob' && a.type === 'putt'
    );
    expect(bobPuttSfx.length).toBe(1);
    expect(Math.abs(bobBall.position[0])).toBeLessThan(0.15);
    expect(bobBall.position[2]).toBeLessThan(bobRestAfterBump[2] - 0.3);
    // Deterministic stroke count is 1 (only bob-0-2 counted, NOT the invalidated bob-0-1!)
    expect(bobBall.strokes).toBe(1);

    // 3. Now Bob performs a manual reset at t = 11.0s (back to [0.2, y, 1.8]),
    //    and THEN a delayed putt from Charlie at t = 2.0s triggers rollback to t = 2.0s:
    //    Bob's reset at t = 11.0s MUST survive the rollback!
    const resetTarget: [number, number, number] = [0.2, BALL_RADIUS + 0.001, 1.8];
    const bobResetEv: PuttEvent = {
      strokeId: 'bob-0-reset-3',
      seq: 3,
      clientId: 'bob',
      holeIndex: 0,
      kind: 'reset',
      hitTimeMs: 10000 + t * 1000,
      obstacleTimeSec: sim.getUnifiedSimTick(t) * FIXED_PHYSICS_DT,
      position: resetTarget,
      velocity: [0, 0, 0],
      lastSafePosition: resetTarget,
      impactSpeed: 0,
      sweetSpot: 1,
      strokeCount: 2,
    };
    sim.ingestPuttEvents(
      { bob: [bobInvalidShot, bobValidShot, bobResetEv] },
      10000 + t * 1000,
      t,
      loop
    );
    expect(bobBall.position[0]).toBeCloseTo(resetTarget[0], 3);
    expect(bobBall.position[2]).toBeCloseTo(resetTarget[2], 3);
    expect(bobBall.strokes).toBe(2);

    const charlieLateShot: PuttEvent = {
      strokeId: 'charlie-0-1',
      seq: 1,
      clientId: 'charlie',
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 12000,
      obstacleTimeSec: 2.0,
      position: [0.9, BALL_RADIUS + 0.001, 2.0],
      velocity: [0, 0, -1.2],
      lastSafePosition: [0.9, BALL_RADIUS + 0.001, 2.0],
      impactSpeed: 1.2,
      sweetSpot: 1,
      strokeCount: 1,
    };
    sim.ingestPuttEvents(
      { charlie: [charlieLateShot] },
      10000 + t * 1000,
      t,
      loop
    );

    // Charlie's delayed shot ran AND Bob's later reset was preserved across the rollback!
    expect(charlieBall.position[2]).toBeLessThan(1.2);
    expect(bobBall.position[0]).toBeCloseTo(resetTarget[0], 3);
    expect(bobBall.position[2]).toBeCloseTo(resetTarget[2], 3);
    expect(bobBall.strokes).toBe(2);
  });
});
