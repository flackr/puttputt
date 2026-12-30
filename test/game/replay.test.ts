import { describe, expect, it } from '@jest/globals';
import { compileHole } from '../../src/course/compiler.ts';
import { createNewCustomCourse } from '../../src/course/storage.ts';
import {
  computeReplayShooterPose,
  countReplayWatchers,
  isVrLookingAtBall,
  MatchReplayRecorder,
  parseReplayFile,
  REPLAY_FLAT_IDLE_THRESHOLD_MS,
  REPLAY_POST_STOP_HOLD_SEC,
  REPLAY_PRE_SHOT_LEAD_SEC,
  REPLAY_REMOTE_COOLDOWN_MS,
  REPLAY_VR_BALL_GAZE_TIMEOUT_MS,
  REPLAY_VR_NEAR_BALL_DIST_M,
  REPLAY_VR_STILL_THRESHOLD_MS,
  ReplayPlayer,
  serializeReplayFile,
  shouldAutoPlayIncomingShotReplay,
  type RecordedShot,
  type ReplayBallState,
  type ReplayFile,
  type ShotReplayBroadcast,
} from '../../src/game/replay.ts';
import { TriangleBVH } from '../../src/physics/bvh.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

function makeFlatTestHole() {
  const course = createNewCustomCourse('Replay Test Course', 'Tester');
  // Add a second hole so we can test multi-hole replay & hole transitions
  course.holes.push(structuredClone(course.holes[0]));
  course.holes[1].id = 'hole-2';
  course.holes[1].name = 'Hole 2';
  return course;
}

describe('MatchReplayRecorder, ReplayFile serialization & validation', () => {
  it('captures pre-shot rolling snapshots ~500 ms before impact and round-trips builtin & custom ReplayFile JSON', () => {
    const course = makeFlatTestHole();
    const recorder = new MatchReplayRecorder();
    recorder.startMatch({
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      courseData: course,
      mode: 'turn_based',
      scoringMode: 'strokes',
      ballCollisions: true,
    });
    recorder.upsertPlayer({
      clientId: 'p1',
      alias: 'Alice',
      ballColor: '#ef4444',
      avatarColor: '#38bdf8',
    });
    recorder.upsertPlayer({
      clientId: 'p2',
      alias: 'Bob',
      ballColor: '#22c55e',
      avatarColor: '#f59e0b',
    });

    // Feed rolling snapshots from t = 8.5s .. 10.0s (with Bob gently rolling during 1s lead-in)
    for (let i = 0; i <= 30; i++) {
      const t = 8.5 + i * 0.05;
      const balls: ReplayBallState[] = [
        {
          clientId: 'p1',
          position: [0, BALL_RADIUS, 2.5],
          velocity: [0, 0, 0],
          lastSafePosition: [0, BALL_RADIUS, 2.5],
          atRest: true,
          sunk: false,
          inPlay: true,
        },
        {
          clientId: 'p2',
          position: [0.3 + i * 0.01, BALL_RADIUS, 1.5],
          velocity: [0.2, 0, 0],
          lastSafePosition: [0.3, BALL_RADIUS, 1.5],
          atRest: false,
          sunk: false,
          inPlay: true,
        },
      ];
      recorder.sampleWorldState(0, t, balls);
    }

    const recorded = recorder.recordShot({
      id: 'shot-1',
      holeIndex: 0,
      shooterClientId: 'p1',
      hitTimeSec: 10.0,
      kind: 'putt',
      position: [0, BALL_RADIUS, 2.5],
      velocity: [0, 0, -2.5],
      lastSafePosition: [0, BALL_RADIUS, 2.5],
      impactSpeed: 2.5,
      sweetSpot: 1,
      strokeCount: 1,
      fallbackPreShotBalls: [],
    });

    expect(recorded).not.toBeNull();
    // Should have selected the snapshot ~1000 ms before t = 10.0s -> t = 9.0s (i = 10)!
    expect(REPLAY_PRE_SHOT_LEAD_SEC).toBe(1.0);
    expect(recorded!.snapshotTimeSec).toBeCloseTo(10.0 - REPLAY_PRE_SHOT_LEAD_SEC, 2);
    expect(recorded!.preShotBalls).toHaveLength(2);
    expect(recorded!.preShotBalls[1].position[0]).toBeCloseTo(0.4, 2);
    expect(recorded!.preShotBalls[1].velocity[0]).toBeCloseTo(0.2, 4);

    // Export & parse round-trip preserves custom courseData, players, and shots
    const file = recorder.buildReplayFile();
    expect(file).not.toBeNull();
    expect(file!.courseSource).toBe('custom');
    expect(file!.courseData?.id).toBe(course.id);

    const parsed = parseReplayFile(serializeReplayFile(file!));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.courseName).toBe(course.name);
    expect(parsed.replay.players.map((p) => p.alias)).toEqual(['Alice', 'Bob']);
    expect(parsed.replay.shots).toHaveLength(1);
    expect(parsed.replay.courseData?.holes).toHaveLength(2);

    // Built-in course replay ALSO embeds courseData so replays stay stable if built-in maps change!
    const builtinRec = new MatchReplayRecorder();
    builtinRec.startMatch({
      courseId: 'coastal-breeze',
      courseName: 'Coastal Breeze',
      courseSource: 'builtin',
      courseData: course,
      mode: 'simultaneous',
      scoringMode: 'strokes',
      ballCollisions: false,
    });
    builtinRec.upsertPlayer({
      clientId: 'solo',
      alias: 'You',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
    });
    builtinRec.recordShot({
      id: 'b-1',
      holeIndex: 0,
      shooterClientId: 'solo',
      hitTimeSec: 2.0,
      kind: 'putt',
      position: [0, BALL_RADIUS, 2.0],
      velocity: [0, 0, -1.5],
      lastSafePosition: [0, BALL_RADIUS, 2.0],
      impactSpeed: 1.5,
      sweetSpot: 1,
      strokeCount: 1,
      fallbackPreShotBalls: [],
    });
    const builtinFile = builtinRec.buildReplayFile()!;
    expect(builtinFile.courseData?.id).toBe(course.id);
    const parsedBuiltin = parseReplayFile(serializeReplayFile(builtinFile));
    expect(parsedBuiltin.ok).toBe(true);
  });

  it('rejects malformed or missing-custom-course replay JSON', () => {
    expect(parseReplayFile('not json').ok).toBe(false);
    expect(parseReplayFile('{}').ok).toBe(false);
    const missingCustom = parseReplayFile(
      JSON.stringify({
        schemaVersion: 1,
        courseId: 'custom-1',
        courseName: 'Missing Data',
        courseSource: 'custom',
        players: [{ clientId: 'p1', alias: 'A', ballColor: '#fff', avatarColor: '#000' }],
        shots: [
          {
            id: 's1',
            holeIndex: 0,
            shooterClientId: 'p1',
            hitTimeSec: 1,
            snapshotTimeSec: 0.5,
            preShotBalls: [],
            kind: 'putt',
            position: [0, 0, 0],
            velocity: [0, 0, -1],
            lastSafePosition: [0, 0, 0],
            impactSpeed: 1,
            sweetSpot: 1,
            strokeCount: 1,
          },
        ],
      })
    );
    expect(missingCustom.ok).toBe(false);
  });
});

describe('Non-disruptive incoming shot replay eligibility', () => {
  const sampleShot: RecordedShot = {
    id: 'shot-x',
    holeIndex: 2,
    shooterClientId: 'alice',
    hitTimeSec: 5.0,
    snapshotTimeSec: 4.5,
    preShotBalls: [],
    kind: 'putt',
    position: [0, BALL_RADIUS, 2],
    velocity: [0, 0, -2],
    lastSafePosition: [0, BALL_RADIUS, 2],
    impactSpeed: 2,
    sweetSpot: 1,
    strokeCount: 1,
  };
  const broadcast: ShotReplayBroadcast = {
    replayId: 'rep-1',
    requestedByClientId: 'alice',
    requestedByAlias: 'Alice',
    requestedAtMs: 50_000,
    shot: sampleShot,
  };

  it('always plays for the requester, requires 500ms idle on Desktop/Mobile, and 500ms stillness + away or not looking at ball in VR', () => {
    expect(REPLAY_FLAT_IDLE_THRESHOLD_MS).toBe(500);
    expect(REPLAY_VR_STILL_THRESHOLD_MS).toBe(500);
    expect(REPLAY_VR_BALL_GAZE_TIMEOUT_MS).toBe(500);

    // Requester always sees it immediately (even if active 0ms ago)
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'alice',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 50_100,
        lastVrMovementMs: 50_100,
        vrDistanceToBallM: 0.2,
        lastVrLookedAtBallMs: 50_100,
      })
    ).toBe(true);

    // Desktop peer active 400ms ago (< 500ms) is NOT disrupted
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 50_100 - 400,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 5,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(false);

    // Desktop/Mobile peer idle >= 500ms sees the replay (even with separate localNowMs clock)
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        localNowMs: 2_000,
        platform: 'mobile',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 2_000 - REPLAY_FLAT_IDLE_THRESHOLD_MS,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 5,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(true);

    // VR peer who moved recently while AWAY from their resting ball CAN still watch!
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'vr-bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'vr',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 50_100 - 100,
        vrDistanceToBallM: 3.0,
        lastVrLookedAtBallMs: 50_100,
      })
    ).toBe(true);

    // VR peer standing near their resting ball AND looking at it (< 500ms) is NOT disrupted
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'vr-bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'vr',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 50_100 - REPLAY_VR_STILL_THRESHOLD_MS - 100,
        vrDistanceToBallM: REPLAY_VR_NEAR_BALL_DIST_M - 0.3,
        lastVrLookedAtBallMs: 50_100 - 250,
      })
    ).toBe(false);

    // VR peer standing near their resting ball who has NOT looked at it in >= 500ms CAN watch!
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'vr-bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'vr',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 50_100 - REPLAY_VR_STILL_THRESHOLD_MS - 100,
        vrDistanceToBallM: REPLAY_VR_NEAR_BALL_DIST_M - 0.3,
        lastVrLookedAtBallMs: 50_100 - REPLAY_VR_BALL_GAZE_TIMEOUT_MS,
      })
    ).toBe(true);

    // VR peer who has been still >= 500ms and away from ball (or sunk) sees the replay!
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'vr-bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'vr',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 50_100 - REPLAY_VR_STILL_THRESHOLD_MS,
        vrDistanceToBallM: REPLAY_VR_NEAR_BALL_DIST_M + 0.5,
        lastVrLookedAtBallMs: 50_100,
      })
    ).toBe(true);

    // VR gaze helper accurately distinguishes looking down at ball vs looking away across green
    expect(isVrLookingAtBall([0, 1.6, 0], [0, -0.95, -0.31], [0, 0.02, -0.45])).toBe(true);
    expect(isVrLookingAtBall([0, 1.6, 0], [0, 0, -1], [0, 0.02, -0.45])).toBe(false);

    // Remote replay requests are ignored if the player is already watching a replay
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: true,
        isWatchingReplay: true,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 10,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(false);

    // Remote replay requests are ignored within 5s of the previous remote replay ending
    expect(REPLAY_REMOTE_COOLDOWN_MS).toBe(5_000);
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        localNowMs: 10_000,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: true,
        lastRemoteReplayEndedMs: 10_000 - 4_900,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 10,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(false);

    // After 5s have passed since the previous remote replay ended, remote replays play again
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        localNowMs: 10_000,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: true,
        lastRemoteReplayEndedMs: 10_000 - REPLAY_REMOTE_COOLDOWN_MS,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 10,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(true);

    // Requester can still replay locally even within 5s of a previous remote replay ending
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'alice',
        currentHoleIndex: 2,
        inCourseMatch: true,
        nowMs: 50_100,
        localNowMs: 10_000,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: false,
        lastRemoteReplayEndedMs: 9_900,
        lastFlatActivityMs: 10_000,
        lastVrMovementMs: 10_000,
        vrDistanceToBallM: 0.2,
        lastVrLookedAtBallMs: 10_000,
      })
    ).toBe(true);

    // Viewer counter counts all room peers watching the same replayId (plus local watcher before echo)
    expect(
      countReplayWatchers(
        {
          alice: { watchingReplayId: 'rep-1' },
          bob: { watchingReplayId: 'rep-1' },
          carol: { watchingReplayId: 'rep-old' },
          dave: { watchingReplayId: null },
        },
        'rep-1',
        'alice'
      )
    ).toBe(2);
    expect(
      countReplayWatchers(
        {
          alice: { watchingReplayId: null },
          bob: { watchingReplayId: 'rep-1' },
        },
        'rep-1',
        'alice'
      )
    ).toBe(2);

    // Synthetic replay avatar & pendulum swing pose spans address -> backswing -> impact -> follow-through
    const poseAddress = computeReplayShooterPose(sampleShot, sampleShot.hitTimeSec - 0.8);
    const poseBack = computeReplayShooterPose(sampleShot, sampleShot.hitTimeSec - 0.2);
    const poseImpact = computeReplayShooterPose(sampleShot, sampleShot.hitTimeSec);
    const poseFollow = computeReplayShooterPose(sampleShot, sampleShot.hitTimeSec + 0.34);
    expect(poseAddress).not.toBeNull();
    expect(poseBack).not.toBeNull();
    expect(poseImpact).not.toBeNull();
    expect(poseFollow).not.toBeNull();
    // Shot goes along -Z: backswing is +Z behind ball, impact at ball Z=2, follow-through is < 2
    expect(poseBack!.putterPos[2]).toBeGreaterThan(poseAddress!.putterPos[2]);
    expect(poseImpact!.putterPos[2]).toBeCloseTo(sampleShot.position[2], 3);
    expect(poseFollow!.putterPos[2]).toBeLessThan(sampleShot.position[2]);
    expect(computeReplayShooterPose(sampleShot, sampleShot.hitTimeSec + 2.5)).toBeNull();

    // Different hole is ignored
    expect(
      shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId: 'bob',
        currentHoleIndex: 1,
        inCourseMatch: true,
        nowMs: 50_100,
        platform: 'desktop',
        isLocalBallMoving: false,
        isLocalArmed: false,
        localBallSunk: true,
        lastFlatActivityMs: 0,
        lastVrMovementMs: 0,
        vrDistanceToBallM: 10,
        lastVrLookedAtBallMs: 0,
      })
    ).toBe(false);
  });
});

describe('ReplayPlayer isolated simulation, 500ms lead-in & gap skipping', () => {
  it('starts 500 ms before the shot, skips large idle gaps from 300 ms post-stop to 500 ms pre-next-putt, and never disturbs live PhysicsWorld', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0], course.environment.terrainColor);
    const livePhysics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: course.holes[0].oobMinY,
    });
    const liveBall = livePhysics.spawnBall('live', course.holes[0].tee.position);
    const liveStartZ = liveBall.position[2];

    const teePos = course.holes[0].tee.position;
    const startBallPos: [number, number, number] = [
      teePos[0],
      teePos[1] + BALL_RADIUS,
      teePos[2],
    ];

    const replay: ReplayFile = {
      schemaVersion: 1,
      recordedAt: Date.now(),
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      courseData: course,
      mode: 'turn_based',
      scoringMode: 'strokes',
      ballCollisions: false,
      players: [
        { clientId: 'p1', alias: 'Alice', ballColor: '#ef4444', avatarColor: '#38bdf8' },
        { clientId: 'p2', alias: 'Bob', ballColor: '#22c55e', avatarColor: '#f59e0b' },
      ],
      shots: [
        {
          id: 's1',
          holeIndex: 0,
          shooterClientId: 'p1',
          hitTimeSec: 2.0,
          snapshotTimeSec: 1.5,
          preShotBalls: [
            {
              clientId: 'p1',
              position: startBallPos,
              velocity: [0, 0, 0],
              lastSafePosition: startBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
          ],
          kind: 'putt',
          position: startBallPos,
          velocity: [0, 0, -0.6], // gentle tap that stops quickly
          lastSafePosition: startBallPos,
          impactSpeed: 0.6,
          sweetSpot: 1,
          strokeCount: 1,
        },
        {
          id: 's2',
          holeIndex: 0,
          shooterClientId: 'p2',
          hitTimeSec: 45.0, // Huge 40+ second real-world gap before next putt!
          snapshotTimeSec: 44.5,
          preShotBalls: [
            {
              clientId: 'p1',
              position: [startBallPos[0], startBallPos[1], startBallPos[2] - 0.3],
              velocity: [0, 0, 0],
              lastSafePosition: startBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
            {
              clientId: 'p2',
              position: startBallPos,
              velocity: [0, 0, 0],
              lastSafePosition: startBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
          ],
          kind: 'putt',
          position: startBallPos,
          velocity: [0, 0, -1.2],
          lastSafePosition: startBallPos,
          impactSpeed: 1.2,
          sweetSpot: 1,
          strokeCount: 1,
        },
      ],
    };

    const strikeLog: Array<{ ballId: string; simTime: number }> = [];
    const player = new ReplayPlayer();
    player.startMatchReplay(replay);
    expect(player.needsHoleBinding()).toBe(true);
    player.bindHole({
      holeIndex: 0,
      bvh: livePhysics.getBVH(),
      cups: compiled.cups,
      oobMinY: course.holes[0].oobMinY,
      teePosition: teePos,
      obstacleSampler: null,
      onPhysicsEvent: (ev) => {
        if (ev.type === 'putt') {
          strikeLog.push({ ballId: ev.ballId, simTime: player.getVisualObstacleSec() });
        }
      },
    });

    // Starts exactly 500 ms before Shot #1 (t = 1.5 s) and defaults to Follow mode watching p1
    expect(player.getVisualObstacleSec()).toBeCloseTo(1.5, 4);
    expect(player.getStatus().viewMode).toBe('follow');
    expect(player.getFocusClientId()).toBe('p1');

    // Advance 0.4s (still in lead-in before t = 2.0s): shot 1 has NOT fired yet
    for (let i = 0; i < 24; i++) player.update(1 / 60);
    expect(strikeLog).toHaveLength(0);

    // Advance past t = 2.0s -> Shot #1 fires!
    for (let i = 0; i < 12; i++) player.update(1 / 60);
    expect(strikeLog).toHaveLength(1);
    expect(strikeLog[0].ballId).toBe('p1');
    expect(strikeLog[0].simTime).toBeCloseTo(2.0, 1);

    // Keep advancing a few seconds (far less than the 43s real gap!) ->
    // after Shot #1 settles + 300ms hold, ReplayPlayer MUST skip straight to t = 44.5s
    // (500ms before Shot #2) and fire Shot #2 at t = 45.0s!
    let wallSec = 0;
    while (strikeLog.length < 2 && wallSec < 8.0) {
      player.update(1 / 60);
      wallSec += 1 / 60;
    }
    expect(strikeLog).toHaveLength(2);
    expect(strikeLog[1].ballId).toBe('p2');
    expect(strikeLog[1].simTime).toBeCloseTo(45.0, 1);
    expect(wallSec).toBeLessThan(7.0); // Proves the 40s gap was skipped cleanly!
    expect(player.getFocusClientId()).toBe('p2');
    expect(REPLAY_POST_STOP_HOLD_SEC).toBeCloseTo(0.3, 4);

    // Overview & Walk view modes and playback speed controls work smoothly
    expect(player.toggleViewMode()).toBe('overview');
    expect(player.getStatus().viewMode).toBe('overview');
    player.setViewMode('walk');
    expect(player.getStatus().viewMode).toBe('walk');

    expect(player.getPlaybackSpeed()).toBe(1);
    expect(player.cyclePlaybackSpeed()).toBe(2);
    expect(player.cyclePlaybackSpeed()).toBe(4);
    expect(player.cyclePlaybackSpeed()).toBe(0.25);
    player.setPlaybackSpeed(2);
    const tBeforeSpeed = player.getVisualObstacleSec();
    player.update(0.1);
    expect(player.getVisualObstacleSec() - tBeforeSpeed).toBeCloseTo(0.2, 2);

    // Live PhysicsWorld was NEVER disturbed during replay!
    expect(liveBall.position[2]).toBeCloseTo(liveStartZ, 6);
    expect(liveBall.atRest).toBe(true);

    player.stop();
    compiled.dispose();
  });

  it('supports jumping shot-to-shot and hole-to-hole in multi-hole match replays', () => {
    const course = makeFlatTestHole();
    const tee0 = course.holes[0].tee.position;
    const ball0: [number, number, number] = [tee0[0], tee0[1] + BALL_RADIUS, tee0[2]];
    const replay: ReplayFile = {
      schemaVersion: 1,
      recordedAt: Date.now(),
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      courseData: course,
      mode: 'simultaneous',
      scoringMode: 'strokes',
      ballCollisions: false,
      players: [
        { clientId: 'p1', alias: 'Alice', ballColor: '#ef4444', avatarColor: '#38bdf8' },
      ],
      shots: [
        {
          id: 'h0-s1',
          holeIndex: 0,
          shooterClientId: 'p1',
          hitTimeSec: 1.0,
          snapshotTimeSec: 0.5,
          preShotBalls: [],
          kind: 'putt',
          position: ball0,
          velocity: [0, 0, -1],
          lastSafePosition: ball0,
          impactSpeed: 1,
          sweetSpot: 1,
          strokeCount: 1,
        },
        {
          id: 'h1-s1',
          holeIndex: 1,
          shooterClientId: 'p1',
          hitTimeSec: 2.0,
          snapshotTimeSec: 1.5,
          preShotBalls: [],
          kind: 'putt',
          position: ball0,
          velocity: [0, 0, -1.5],
          lastSafePosition: ball0,
          impactSpeed: 1.5,
          sweetSpot: 1,
          strokeCount: 1,
        },
      ],
    };

    const player = new ReplayPlayer();
    player.startMatchReplay(replay);
    expect(player.getRequiredHoleIndex()).toBe(0);
    expect(player.stepHole(1)).toBe(true);
    expect(player.getRequiredHoleIndex()).toBe(1);
    expect(player.needsHoleBinding()).toBe(true);
    expect(player.stepHole(-1)).toBe(true);
    expect(player.getRequiredHoleIndex()).toBe(0);
    player.stop();
  });

  it('always shows the shooter ball before impact even if the 1s pre-shot snapshot had inPlay=false or oobOffCourse=true', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0]);
    const tee = compiled.tee.position;
    const ballPos: [number, number, number] = [
      tee[0],
      tee[1] + BALL_RADIUS + 0.001,
      tee[2],
    ];
    const shot: RecordedShot = {
      id: 'tb-shot-1',
      holeIndex: 0,
      shooterClientId: 'alice',
      hitTimeSec: 5.0,
      snapshotTimeSec: 4.0,
      preShotBalls: [
        {
          clientId: 'alice',
          position: ballPos,
          velocity: [0, 0, 0],
          lastSafePosition: ballPos,
          atRest: true,
          sunk: false,
          inPlay: false,
          oobOffCourse: true,
        },
      ],
      kind: 'putt',
      position: ballPos,
      velocity: [0, 0, -2.0],
      lastSafePosition: ballPos,
      impactSpeed: 2.0,
      sweetSpot: 1,
      strokeCount: 1,
    };

    const player = new ReplayPlayer();
    player.startSingleShot({
      shot,
      players: [
        {
          clientId: 'alice',
          alias: 'Alice',
          ballColor: '#ef4444',
          avatarColor: '#38bdf8',
        },
      ],
      courseName: course.name,
      requestedByAlias: 'Alice',
      mode: 'turn_based',
      ballCollisions: true,
      binding: {
        holeIndex: 0,
        bvh: new TriangleBVH(compiled.staticTriangles),
        cups: compiled.cups,
        oobMinY: course.holes[0].oobMinY,
        waterLevel: course.environment.waterLevel,
        teePosition: tee,
        obstacleSampler: null,
      },
    });

    // Immediately at t = 4.0s (1 full second BEFORE impact at t = 5.0s), Alice's ball MUST be visible!
    const preSnap = player.getBallSnapshots().get('alice');
    expect(preSnap).toBeDefined();
    expect(preSnap!.offCourse).toBe(false);
    expect(preSnap!.sunk).toBe(false);
    expect(preSnap!.position[2]).toBeCloseTo(ballPos[2], 3);

    // Mid-lead-in (t = 4.5s, still before impact): ball remains visible & ready for the club
    for (let i = 0; i < 30; i++) {
      player.update(1 / 60);
    }
    const midSnap = player.getBallSnapshots().get('alice');
    expect(midSnap).toBeDefined();
    expect(midSnap!.moving).toBe(false);

    // After impact (t = 5.2s): ball is struck and moving forward
    for (let i = 0; i < 42; i++) {
      player.update(1 / 60);
    }
    const postSnap = player.getBallSnapshots().get('alice');
    expect(postSnap).toBeDefined();
    expect(postSnap!.position[2]).toBeLessThan(ballPos[2] - 0.1);

    compiled.dispose();
  });

  it('replays concurrent peer shots during a single-shot replay when ballCollisions is enabled', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0], course.environment.terrainColor);
    const bvh = new TriangleBVH(compiled.staticTriangles);
    const tee = compiled.tee.position;
    const y = tee[1] + BALL_RADIUS + 0.001;

    // Alice starts on the centerline and putts straight along -Z;
    // Bob starts to the right (+X) and putts along -X so their paths intersect dead-center!
    const aliceStart: [number, number, number] = [tee[0], y, tee[2] - 0.8];
    const bobStart: [number, number, number] = [tee[0] + 0.52, y, tee[2] - 1.35];

    const recorder = new MatchReplayRecorder();
    recorder.startMatch({
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      courseData: course,
      mode: 'simultaneous',
      scoringMode: 'strokes',
      ballCollisions: true,
    });
    recorder.upsertPlayer({
      clientId: 'alice',
      alias: 'Alice',
      ballColor: '#ef4444',
      avatarColor: '#38bdf8',
    });
    recorder.upsertPlayer({
      clientId: 'bob',
      alias: 'Bob',
      ballColor: '#22c55e',
      avatarColor: '#f59e0b',
    });

    const preBalls: ReplayBallState[] = [
      {
        clientId: 'alice',
        position: aliceStart,
        velocity: [0, 0, 0],
        lastSafePosition: aliceStart,
        atRest: true,
        sunk: false,
        inPlay: true,
      },
      {
        clientId: 'bob',
        position: bobStart,
        velocity: [0, 0, 0],
        lastSafePosition: bobStart,
        atRest: true,
        sunk: false,
        inPlay: true,
      },
    ];
    for (let i = 0; i <= 25; i++) {
      recorder.sampleWorldState(0, 3.8 + i * 0.05, preBalls);
    }

    // Alice putts at t = 5.0s; Bob putts during Alice's roll at t = 5.02s toward the intersection;
    // Bob also takes an unrelated shot much later at t = 22.0s.
    const aliceShot = recorder.recordShot({
      id: 'alice-1',
      holeIndex: 0,
      shooterClientId: 'alice',
      hitTimeSec: 5.0,
      kind: 'putt',
      position: aliceStart,
      velocity: [0, 0, -1.6],
      lastSafePosition: aliceStart,
      impactSpeed: 1.6,
      sweetSpot: 1,
      strokeCount: 1,
      fallbackPreShotBalls: preBalls,
    })!;
    const bobCrossShot = recorder.recordShot({
      id: 'bob-1',
      holeIndex: 0,
      shooterClientId: 'bob',
      hitTimeSec: 5.02,
      kind: 'putt',
      position: bobStart,
      velocity: [-1.6, 0, 0],
      lastSafePosition: bobStart,
      impactSpeed: 1.6,
      sweetSpot: 1,
      strokeCount: 1,
      fallbackPreShotBalls: preBalls,
    })!;
    recorder.recordShot({
      id: 'bob-late',
      holeIndex: 0,
      shooterClientId: 'bob',
      hitTimeSec: 22.0,
      kind: 'putt',
      position: bobStart,
      velocity: [-0.5, 0, 0],
      lastSafePosition: bobStart,
      impactSpeed: 0.5,
      sweetSpot: 1,
      strokeCount: 2,
      fallbackPreShotBalls: preBalls,
    });
    // Another shot by Alice later should NOT be included as a companion shot
    recorder.recordShot({
      id: 'alice-2',
      holeIndex: 0,
      shooterClientId: 'alice',
      hitTimeSec: 12.0,
      kind: 'putt',
      position: aliceStart,
      velocity: [0, 0, -0.5],
      lastSafePosition: aliceStart,
      impactSpeed: 0.5,
      sweetSpot: 1,
      strokeCount: 2,
      fallbackPreShotBalls: preBalls,
    });

    const companions = recorder.getCompanionShotsForReplay(aliceShot);
    expect(companions.map((s) => s.id)).toEqual(['bob-1', 'bob-late']);
    expect(companions[0].preShotBalls).toEqual([]);

    const players = [
      { clientId: 'alice', alias: 'Alice', ballColor: '#ef4444', avatarColor: '#38bdf8' },
      { clientId: 'bob', alias: 'Bob', ballColor: '#22c55e', avatarColor: '#f59e0b' },
    ];
    let ballHitCount = 0;
    const replay = new ReplayPlayer();
    replay.startSingleShot({
      shot: aliceShot,
      companionShots: companions,
      players,
      courseName: course.name,
      requestedByAlias: 'Alice',
      mode: 'simultaneous',
      ballCollisions: true,
      binding: {
        holeIndex: 0,
        bvh,
        cups: compiled.cups,
        oobMinY: course.holes[0].oobMinY,
        waterLevel: course.environment.waterLevel,
        teePosition: tee,
        obstacleSampler: null,
        onPhysicsEvent: (ev) => {
          if (ev.type === 'ball_hit') {
            ballHitCount += 1;
          }
        },
      },
    });

    expect(replay.getFocusClientId()).toBe('alice');
    expect(replay.getStatus().totalShots).toBe(1);
    expect(replay.getStatus().shotIndex).toBe(0);

    // Advance into the overlapping swing window around t = 5.0s: both Alice and Bob avatars animate!
    let sawBothAvatars = false;
    let simElapsed = 0;
    while (!replay.isFinished() && simElapsed < 12.0) {
      replay.update(1 / 60);
      simElapsed += 1 / 60;
      const avIds = replay.getActiveShotsForAvatars().map((s) => s.shooterClientId);
      if (avIds.includes('alice') && avIds.includes('bob')) {
        sawBothAvatars = true;
      }
      // Focus MUST remain pinned on Alice even when Bob's companion shot fires!
      expect(replay.getFocusClientId()).toBe('alice');
    }

    expect(sawBothAvatars).toBe(true);
    expect(ballHitCount).toBeGreaterThan(0);
    // Replay must finish soon after the balls settle — NOT wait for bob-late at t = 22.0s!
    expect(replay.isFinished()).toBe(true);
    expect(replay.getVisualObstacleSec()).toBeLessThan(15.0);

    // Alice's ball was deflected significantly to the left (-X) by Bob's crossing shot!
    const aliceFinal = replay.getBallSnapshots().get('alice')!;
    expect(aliceFinal.position[0]).toBeLessThan(aliceStart[0] - 0.12);

    // Also verify companion shot firing DURING the 1s lead-in (before primaryShot.hitTimeSec)
    const bobHeadOnPos: [number, number, number] = [tee[0], y, tee[2] - 2.0];
    const bobEarlyShot: RecordedShot = {
      ...bobCrossShot,
      id: 'bob-leadin',
      hitTimeSec: 4.6, // 0.4s BEFORE Alice's hitTimeSec, AFTER aliceShot.snapshotTimeSec (4.0s)
      position: bobHeadOnPos,
      lastSafePosition: bobHeadOnPos,
      velocity: [0, 0, 1.1], // head-on along +Z into Alice's -Z path
      impactSpeed: 1.1,
    };
    let leadInBallHits = 0;
    const leadInReplay = new ReplayPlayer();
    leadInReplay.startSingleShot({
      shot: aliceShot,
      companionShots: [bobEarlyShot],
      players,
      courseName: course.name,
      requestedByAlias: 'Alice',
      mode: 'simultaneous',
      ballCollisions: true,
      binding: {
        holeIndex: 0,
        bvh,
        cups: compiled.cups,
        oobMinY: course.holes[0].oobMinY,
        waterLevel: course.environment.waterLevel,
        teePosition: tee,
        obstacleSampler: null,
        onPhysicsEvent: (ev) => {
          if (ev.type === 'ball_hit') {
            leadInBallHits += 1;
          }
        },
      },
    });
    // Must still start at Alice's snapshotTimeSec (~4.0s) and focus Alice!
    expect(leadInReplay.getVisualObstacleSec()).toBeCloseTo(
      aliceShot.snapshotTimeSec,
      3
    );
    expect(leadInReplay.getFocusClientId()).toBe('alice');
    for (let i = 0; i < 600 && !leadInReplay.isFinished(); i++) {
      leadInReplay.update(1 / 60);
    }
    expect(leadInReplay.isFinished()).toBe(true);
    expect(leadInBallHits).toBeGreaterThan(0);

    replay.stop();
    leadInReplay.stop();
    compiled.dispose();
  });

  it('waits only for the shooter and transitively collided balls to settle, ignoring unrelated concurrent shots', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0], course.environment.terrainColor);
    const bvh = new TriangleBVH(compiled.staticTriangles);
    const tee = compiled.tee.position;
    const y = tee[1] + BALL_RADIUS + 0.001;

    // 1. Alice takes a tiny tap (settles quickly), while Dave shoots a fast unrelated ball
    //    down the far side of the fairway that keeps rolling for several seconds!
    const alicePos: [number, number, number] = [tee[0] - 0.5, y, tee[2] - 0.6];
    const davePos: [number, number, number] = [tee[0] + 0.65, y, tee[2] - 0.6];
    const aliceTap: RecordedShot = {
      id: 'alice-tap',
      holeIndex: 0,
      shooterClientId: 'alice',
      hitTimeSec: 2.0,
      snapshotTimeSec: 1.0,
      preShotBalls: [
        {
          clientId: 'alice',
          position: alicePos,
          velocity: [0, 0, 0],
          lastSafePosition: alicePos,
          atRest: true,
          sunk: false,
          inPlay: true,
        },
        {
          clientId: 'dave',
          position: davePos,
          velocity: [0, 0, 0],
          lastSafePosition: davePos,
          atRest: true,
          sunk: false,
          inPlay: true,
        },
      ],
      kind: 'putt',
      position: alicePos,
      velocity: [0, 0, -0.35], // settles in < 0.8s
      lastSafePosition: alicePos,
      impactSpeed: 0.35,
      sweetSpot: 1,
      strokeCount: 1,
    };
    const daveFastShot: RecordedShot = {
      id: 'dave-fast',
      holeIndex: 0,
      shooterClientId: 'dave',
      hitTimeSec: 2.05,
      snapshotTimeSec: 1.05,
      preShotBalls: [],
      kind: 'putt',
      position: davePos,
      velocity: [0, 0, -4.5], // bounces off back wall & rolls for > 5s!
      lastSafePosition: davePos,
      impactSpeed: 4.5,
      sweetSpot: 1,
      strokeCount: 1,
    };

    const unrelatedReplay = new ReplayPlayer();
    unrelatedReplay.startSingleShot({
      shot: aliceTap,
      companionShots: [daveFastShot],
      players: [
        { clientId: 'alice', alias: 'Alice', ballColor: '#ef4444', avatarColor: '#38bdf8' },
        { clientId: 'dave', alias: 'Dave', ballColor: '#a855f7', avatarColor: '#a855f7' },
      ],
      courseName: course.name,
      requestedByAlias: 'Alice',
      mode: 'simultaneous',
      ballCollisions: true,
      binding: {
        holeIndex: 0,
        bvh,
        cups: compiled.cups,
        oobMinY: course.holes[0].oobMinY,
        waterLevel: course.environment.waterLevel,
        teePosition: tee,
        obstacleSampler: null,
      },
    });

    for (let i = 0; i < 400 && !unrelatedReplay.isFinished(); i++) {
      unrelatedReplay.update(1 / 60);
    }
    expect(unrelatedReplay.isFinished()).toBe(true);
    // Replay must finish right after Alice settles even though Dave's unrelated ball is still moving!
    expect(unrelatedReplay.getBallSnapshots().get('alice')?.moving).toBe(false);
    expect(unrelatedReplay.getBallSnapshots().get('dave')?.moving).toBe(true);
    expect(unrelatedReplay.getVisualObstacleSec()).toBeLessThan(5.0);

    // 2. Transitive billiard chain: Alice -> Bob -> Carol!
    //    Alice stops almost immediately after transferring momentum to Bob -> Carol,
    //    so replay MUST keep waiting until Carol (transitively hit) settles too!
    const aChainPos: [number, number, number] = [tee[0], y, tee[2] - 0.5];
    const bChainPos: [number, number, number] = [tee[0], y, tee[2] - 0.72];
    const cChainPos: [number, number, number] = [tee[0], y, tee[2] - 0.85];
    const chainShot: RecordedShot = {
      id: 'alice-chain',
      holeIndex: 0,
      shooterClientId: 'alice',
      hitTimeSec: 2.0,
      snapshotTimeSec: 1.0,
      preShotBalls: [
        {
          clientId: 'alice',
          position: aChainPos,
          velocity: [0, 0, 0],
          lastSafePosition: aChainPos,
          atRest: true,
          sunk: false,
          inPlay: true,
        },
        {
          clientId: 'bob',
          position: bChainPos,
          velocity: [0, 0, 0],
          lastSafePosition: bChainPos,
          atRest: true,
          sunk: false,
          inPlay: true,
        },
        {
          clientId: 'carol',
          position: cChainPos,
          velocity: [0, 0, 0],
          lastSafePosition: cChainPos,
          atRest: true,
          sunk: false,
          inPlay: true,
        },
      ],
      kind: 'putt',
      position: aChainPos,
      velocity: [0, 0, -2.4],
      lastSafePosition: aChainPos,
      impactSpeed: 2.4,
      sweetSpot: 1,
      strokeCount: 1,
    };

    const chainReplay = new ReplayPlayer();
    chainReplay.startSingleShot({
      shot: chainShot,
      players: [
        { clientId: 'alice', alias: 'Alice', ballColor: '#ef4444', avatarColor: '#38bdf8' },
        { clientId: 'bob', alias: 'Bob', ballColor: '#22c55e', avatarColor: '#f59e0b' },
        { clientId: 'carol', alias: 'Carol', ballColor: '#eab308', avatarColor: '#eab308' },
      ],
      courseName: course.name,
      requestedByAlias: 'Alice',
      mode: 'simultaneous',
      ballCollisions: true,
      binding: {
        holeIndex: 0,
        bvh,
        cups: compiled.cups,
        oobMinY: course.holes[0].oobMinY,
        waterLevel: course.environment.waterLevel,
        teePosition: tee,
        obstacleSampler: null,
      },
    });

    let sawAliceRestWhileCarolRolling = false;
    for (let i = 0; i < 600 && !chainReplay.isFinished(); i++) {
      chainReplay.update(1 / 60);
      const aSnap = chainReplay.getBallSnapshots().get('alice');
      const cSnap = chainReplay.getBallSnapshots().get('carol');
      if (
        chainReplay.getVisualObstacleSec() > 2.4 &&
        aSnap &&
        !aSnap.moving &&
        cSnap?.moving
      ) {
        sawAliceRestWhileCarolRolling = true;
      }
    }
    expect(sawAliceRestWhileCarolRolling).toBe(true);
    expect(chainReplay.isFinished()).toBe(true);
    // Replay waited until Carol (transitively hit via Bob) also came to rest!
    expect(chainReplay.getBallSnapshots().get('carol')?.moving).toBe(false);
    expect(chainReplay.getBallSnapshots().get('carol')!.position[2]).toBeLessThan(
      cChainPos[2] - 0.8
    );

    unrelatedReplay.stop();
    chainReplay.stop();
    compiled.dispose();
  });

  it('match replay preserves already-placed balls across gap skips and reproduces collisions even when preShotBalls omits peers', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0]);
    const bvh = new TriangleBVH(compiled.staticTriangles);
    const tee = compiled.tee.position;
    const cup = compiled.cups[0].position;

    // Shot 1: GreenBot putts from tee and stops directly in front of the cup.
    // Shot 2: ProBot putts from behind GreenBot with preShotBalls ONLY listing
    // a spectating solo-player (omitting GreenBot, just like older solo replays!).
    // Match replay must preserve GreenBot's ball across the gap skip so BOTH balls
    // remain visible and ProBot collides with GreenBot!
    const startPos: [number, number, number] = [
      tee[0],
      tee[1] + BALL_RADIUS + 0.001,
      tee[2],
    ];
    const replay: ReplayFile = {
      schemaVersion: 1,
      recordedAt: Date.now(),
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      mode: 'turn_based',
      scoringMode: 'strokes',
      ballCollisions: true,
      players: [
        { clientId: 'greenbot', alias: 'GreenBot', ballColor: '#14b8a6', avatarColor: '#14b8a6' },
        { clientId: 'probot', alias: 'ProBot', ballColor: '#ef4444', avatarColor: '#ef4444' },
        { clientId: 'solo-player', alias: 'Rob', ballColor: '#facc15', avatarColor: '#38bdf8' },
      ],
      shots: [
        {
          id: 's-green-1',
          holeIndex: 0,
          shooterClientId: 'greenbot',
          hitTimeSec: 1.5,
          snapshotTimeSec: 0.5,
          preShotBalls: [
            {
              clientId: 'solo-player',
              position: startPos,
              velocity: [0, 0, 0],
              lastSafePosition: startPos,
              atRest: true,
              sunk: false,
              inPlay: false,
            },
          ],
          kind: 'putt',
          position: [cup[0], tee[1] + BALL_RADIUS + 0.001, cup[2] + 0.85],
          velocity: [0, 0, -0.8],
          lastSafePosition: [cup[0], tee[1] + BALL_RADIUS + 0.001, cup[2] + 0.85],
          impactSpeed: 0.8,
          sweetSpot: 1,
          strokeCount: 1,
        },
        {
          id: 's-pro-2',
          holeIndex: 0,
          shooterClientId: 'probot',
          hitTimeSec: 12.0,
          snapshotTimeSec: 11.0,
          preShotBalls: [
            {
              clientId: 'solo-player',
              position: startPos,
              velocity: [0, 0, 0],
              lastSafePosition: startPos,
              atRest: true,
              sunk: false,
              inPlay: false,
            },
          ],
          kind: 'putt',
          position: [cup[0], tee[1] + BALL_RADIUS + 0.001, cup[2] + 1.2],
          velocity: [0, 0, -1.8],
          lastSafePosition: [cup[0], tee[1] + BALL_RADIUS + 0.001, cup[2] + 1.2],
          impactSpeed: 1.8,
          sweetSpot: 1,
          strokeCount: 1,
        },
      ],
    };

    const player = new ReplayPlayer();
    player.startMatchReplay(replay);
    let sawBallHit = false;
    player.bindHole({
      holeIndex: 0,
      bvh,
      cups: compiled.cups,
      oobMinY: course.holes[0].oobMinY,
      waterLevel: course.environment.waterLevel,
      teePosition: tee,
      obstacleSampler: null,
      onPhysicsEvent: (ev) => {
        if (ev.type === 'ball_hit') sawBallHit = true;
      },
    });

    let sawBothBallsDuringShot2 = false;
    for (let i = 0; i < 600 && !player.isFinished(); i++) {
      player.update(1 / 60);
      if (player.getVisualObstacleSec() >= 11.0) {
        const snaps = player.getBallSnapshots();
        if (snaps.has('greenbot') && snaps.has('probot')) {
          sawBothBallsDuringShot2 = true;
        }
      }
    }

    expect(sawBothBallsDuringShot2).toBe(true);
    expect(sawBallHit).toBe(true);
    player.stop();
    compiled.dispose();
  });

  test('ReplayPlayer skips invalidated Simultaneous+Collisions putts whose ball was already knocked into motion', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0], course.environment);
    const bvh = new TriangleBVH(compiled.staticTriangles);
    const tee = compiled.tee.position;
    const y = tee[1] + BALL_RADIUS + 0.001;

    const aliceStart: [number, number, number] = [tee[0], y, tee[2]];
    const bobStart: [number, number, number] = [tee[0], y, tee[2] - 0.55];

    const replay: ReplayFile = {
      schemaVersion: 1,
      recordedAt: Date.now(),
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      mode: 'simultaneous',
      scoringMode: 'strokes',
      ballCollisions: true,
      players: [
        {
          clientId: 'alice',
          alias: 'Alice',
          ballColor: '#ef4444',
          avatarColor: '#38bdf8',
        },
        {
          clientId: 'bob',
          alias: 'Bob',
          ballColor: '#22c55e',
          avatarColor: '#f59e0b',
        },
      ],
      shots: [
        {
          id: 'alice-1',
          holeIndex: 0,
          shooterClientId: 'alice',
          hitTimeSec: 1.0,
          snapshotTimeSec: 0.5,
          preShotBalls: [
            {
              clientId: 'alice',
              position: aliceStart,
              velocity: [0, 0, 0],
              lastSafePosition: aliceStart,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
            {
              clientId: 'bob',
              position: bobStart,
              velocity: [0, 0, 0],
              lastSafePosition: bobStart,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
          ],
          kind: 'putt',
          position: aliceStart,
          velocity: [0, 0, -2.5],
          lastSafePosition: aliceStart,
          impactSpeed: 2.5,
          sweetSpot: 1,
          strokeCount: 1,
        },
        {
          id: 'bob-invalid-1',
          holeIndex: 0,
          shooterClientId: 'bob',
          // Fires while Bob's ball is already knocked moving forward by Alice!
          hitTimeSec: 1.35,
          snapshotTimeSec: 0.85,
          preShotBalls: [],
          kind: 'putt',
          position: bobStart,
          velocity: [2.2, 0, 0], // Would launch sideways +X if not skipped!
          lastSafePosition: bobStart,
          impactSpeed: 2.2,
          sweetSpot: 1,
          strokeCount: 1,
        },
      ],
    };

    const puttEvents: string[] = [];
    const player = new ReplayPlayer();
    player.startMatchReplay(replay);
    player.bindHole({
      holeIndex: 0,
      bvh,
      cups: compiled.cups,
      oobMinY: course.holes[0].oobMinY,
      waterLevel: course.environment.waterLevel,
      teePosition: tee,
      obstacleSampler: null,
      onPhysicsEvent: (ev, cid) => {
        if (ev.type === 'putt' && cid) puttEvents.push(cid);
      },
    });

    for (let i = 0; i < 420 && !player.isFinished(); i++) {
      player.update(1 / 60);
    }

    // Only Alice's putt fired; Bob's invalidated putt was skipped and Bob did not launch +X!
    expect(puttEvents).toEqual(['alice']);
    const bobSnap = player.getBallSnapshots().get('bob')!;
    expect(bobSnap).toBeDefined();
    expect(Math.abs(bobSnap.position[0] - bobStart[0])).toBeLessThan(0.15);
    player.stop();
    compiled.dispose();
  });

  it('ignores initial collisions with overlapping tee balls in turn-based match replays until they clear', () => {
    const course = makeFlatTestHole();
    const compiled = compileHole(course.holes[0], course.environment.terrainColor);
    const bvh = new TriangleBVH(compiled.staticTriangles);
    const tee = compiled.tee.position;
    const teeBallPos: [number, number, number] = [
      tee[0],
      tee[1] + BALL_RADIUS + 0.001,
      tee[2],
    ];

    const replay: ReplayFile = {
      schemaVersion: 1,
      recordedAt: 1700000000000,
      courseId: course.id,
      courseName: course.name,
      courseSource: 'custom',
      mode: 'turn_based',
      scoringMode: 'strokes',
      ballCollisions: true,
      players: [
        { clientId: 'rob', alias: 'Rob', ballColor: '#ef4444', avatarColor: '#38bdf8' },
        { clientId: 'bot1', alias: 'Bot1', ballColor: '#22c55e', avatarColor: '#22c55e' },
        { clientId: 'parbot', alias: 'ParBot', ballColor: '#eab308', avatarColor: '#eab308' },
      ],
      shots: [
        {
          id: 'rob-tee-1',
          holeIndex: 0,
          shooterClientId: 'rob',
          hitTimeSec: 1.0,
          snapshotTimeSec: 0.5,
          preShotBalls: [
            {
              clientId: 'rob',
              position: [teeBallPos[0], teeBallPos[1] - 0.0004, teeBallPos[2]],
              velocity: [0, 0, 0],
              lastSafePosition: teeBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
            {
              clientId: 'bot1',
              position: teeBallPos,
              velocity: [0, 0, 0],
              lastSafePosition: teeBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
            {
              clientId: 'parbot',
              position: teeBallPos,
              velocity: [0, 0, 0],
              lastSafePosition: teeBallPos,
              atRest: true,
              sunk: false,
              inPlay: true,
            },
          ],
          kind: 'putt',
          position: [teeBallPos[0], teeBallPos[1] - 0.0004, teeBallPos[2]],
          velocity: [0, 0, -2.5],
          lastSafePosition: teeBallPos,
          impactSpeed: 2.5,
          sweetSpot: 1,
          strokeCount: 1,
        },
      ],
    };

    let ballHits = 0;
    const player = new ReplayPlayer();
    player.startMatchReplay(replay);
    player.bindHole({
      holeIndex: 0,
      bvh,
      cups: compiled.cups,
      oobMinY: course.holes[0].oobMinY,
      waterLevel: course.environment.waterLevel,
      teePosition: tee,
      obstacleSampler: null,
      onPhysicsEvent: (ev) => {
        if (ev.type === 'ball_hit') ballHits++;
      },
    });

    for (let i = 0; i < 360 && !player.isFinished(); i++) {
      player.update(1 / 60);
    }

    expect(ballHits).toBe(0);
    const snaps = player.getBallSnapshots();
    // Rob rolled cleanly downrange while both overlapping tee balls stayed completely undisturbed
    expect(snaps.get('rob')!.position[2]).toBeLessThan(teeBallPos[2] - 1.5);
    expect(snaps.get('bot1')!.position[0]).toBeCloseTo(teeBallPos[0], 4);
    expect(snaps.get('bot1')!.position[2]).toBeCloseTo(teeBallPos[2], 4);
    expect(snaps.get('parbot')!.position[0]).toBeCloseTo(teeBallPos[0], 4);
    expect(snaps.get('parbot')!.position[2]).toBeCloseTo(teeBallPos[2], 4);
    player.stop();
    compiled.dispose();
  });
});
