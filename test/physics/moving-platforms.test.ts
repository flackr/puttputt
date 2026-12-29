import { describe, expect, it } from '@jest/globals';
import * as THREE from 'three';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/settings.ts';
import type { PhysicsTriangle, Vec3Tuple } from '../../src/core/types.ts';
import {
  compileHole,
  samplePlayableSurfaceHeight,
} from '../../src/course/compiler.ts';
import type { HoleDefinition, MotionPath } from '../../src/course/schema.ts';
import { XrPutterInput } from '../../src/input/xr-input.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';
import {
  MovingObstaclePhysics,
  resolveRidingWorldPosition,
  type AnimatedMotionAssemblySpec,
} from '../../src/physics/moving-obstacles.ts';
import { createDefaultPutterState } from '../../src/physics/putter-impact.ts';
import {
  WalkableCollider,
  attachPlayerToMovingPlatform,
  computePlayerPlatformRideDelta,
  createPlatformRideAnchor,
  updatePlayerPlatformAnchor,
} from '../../src/physics/walkable.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

function makePlatformLocalTriangles(
  halfW: number,
  halfD: number,
  y = 0
): PhysicsTriangle[] {
  return [
    {
      a: [-halfW, y, halfD],
      b: [halfW, y, halfD],
      c: [halfW, y, -halfD],
      normal: [0, 1, 0],
      material: 'fairway',
    },
    {
      a: [-halfW, y, halfD],
      b: [halfW, y, -halfD],
      c: [-halfW, y, -halfD],
      normal: [0, 1, 0],
      material: 'fairway',
    },
  ];
}

function makeMovingAssembly(
  ownerId: string,
  motion: MotionPath,
  halfW = 2.0,
  halfD = 2.0
): AnimatedMotionAssemblySpec {
  return {
    ownerId,
    motion,
    localTriangles: makePlatformLocalTriangles(halfW, halfD, 0),
  };
}

describe('Moving surfaces: ball physics, resting anchors, collisions, and player riding', () => {
  it('settles balls stationary relative to a translating & elevating platform and rides with it', () => {
    const motion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [4, 1.2, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('plat-1', motion)]
    );
    const world = new PhysicsWorld({
      triangles: [],
      cups: [],
      oobMinY: -5,
    });
    world.setDynamicTriangles(obs.dynamicTriangles);

    // Roll ball gently onto moving platform (platform velocity is +1.0 m/s in X, +0.3 m/s in Y)
    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [1.12, 0.3, 0.05], true);

    const dt = 1 / 240;
    let t = 0;
    let settledAt = -1;
    for (let i = 0; i < 600; i++) {
      t += dt;
      obs.update(t);
      world.step(dt);
      if (ball.atRest && settledAt < 0) {
        settledAt = t;
      }
    }

    expect(settledAt).toBeGreaterThan(0);
    expect(settledAt).toBeLessThan(2.0);
    expect(ball.atRest).toBe(true);
    expect(ball.ridingOwnerId).toBe('plat-1');

    // Capture position right after settling and advance another 1.0 s while platform keeps moving!
    const xBefore = ball.position[0];
    const yBefore = ball.position[1];
    for (let i = 0; i < 240; i++) {
      t += dt;
      obs.update(t);
      world.step(dt);
    }
    expect(ball.atRest).toBe(true);
    expect(ball.position[0] - xBefore).toBeCloseTo(1.0, 2);
    expect(ball.position[1] - yBefore).toBeCloseTo(0.3, 2);
  });

  it('affects fast moving balls less than slow balls when rolling across moving ground', () => {
    const motion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [8, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };

    const runBall = (vz: number) => {
      const obs = new MovingObstaclePhysics(
        [],
        [makeMovingAssembly('conveyor', motion, 6, 4)]
      );
      const world = new PhysicsWorld({
        triangles: [],
        cups: [],
        oobMinY: -5,
      });
      world.setDynamicTriangles(obs.dynamicTriangles);
      const b = world.spawnBall('b', [0, 0, 1.5]);
      world.applyBallImpulse('b', [0, 0, vz], true);
      const dt = 1 / 240;
      let t = 0;
      // Travel for 0.6 s across the +2 m/s X-moving surface
      for (let i = 0; i < 144; i++) {
        t += dt;
        obs.update(t);
        world.step(dt);
      }
      return { vx: b.velocity[0], vz: b.velocity[2], x: b.position[0] };
    };

    const fast = runBall(-4.0);
    const slow = runBall(-0.6);

    // Both balls are tugged in +X by the moving surface
    expect(fast.vx).toBeGreaterThan(0.15);
    expect(slow.vx).toBeGreaterThan(0.3);
    // Relative deflection angle |vx / vz| is much smaller for the fast ball than the slow ball
    const fastRatio = Math.abs(fast.vx / fast.vz);
    const slowRatio = Math.abs(slow.vx / slow.vz);
    expect(fastRatio).toBeLessThan(slowRatio * 0.5);
  });

  it('rides resting balls in a circle on a rotating turntable and wakes them if the surface tilts steep', () => {
    // 1. Turntable rotating 90 deg CCW over 2 seconds
    const turntableMotion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [90, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('turntable', turntableMotion, 3, 3)]
    );
    const world = new PhysicsWorld({ triangles: [], cups: [], oobMinY: -5 });
    world.setDynamicTriangles(obs.dynamicTriangles);
    const ball = world.spawnBall('p1', [1.2, 0, 0]);
    expect(ball.ridingOwnerId).toBe('turntable');

    const dt = 1 / 240;
    let t = 0;
    for (let i = 0; i < 480; i++) {
      t += dt;
      obs.update(t);
      world.step(dt);
    }
    // After 90 deg CCW rotation around +Y, (1.2, 0) -> (0, -1.2)
    expect(ball.atRest).toBe(true);
    expect(ball.position[0]).toBeCloseTo(0, 1);
    expect(ball.position[2]).toBeCloseTo(-1.2, 1);

    // 2. Tilting ramp wakes a resting ball once slope exceeds staticSlopeThreshold
    const tiltMotion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [0, 30, 0],
          scale: [1, 1, 1],
          durationSec: 1.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const tiltObs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('seesaw', tiltMotion, 3, 3)]
    );
    const tiltWorld = new PhysicsWorld({ triangles: [], cups: [], oobMinY: -5 });
    tiltWorld.setDynamicTriangles(tiltObs.dynamicTriangles);
    const tiltBall = tiltWorld.spawnBall('p1', [0, 0, 0]);
    expect(tiltBall.atRest).toBe(true);

    t = 0;
    for (let i = 0; i < 180; i++) {
      t += dt;
      tiltObs.update(t);
      tiltWorld.step(dt);
    }
    expect(tiltBall.atRest).toBe(false);
  });

  it('handles VR & Desktop putter strikes off a moving platform and resets OOB back to its current position', () => {
    const motion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [4, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('ferry', motion, 1.0, 1.0)]
    );
    const world = new PhysicsWorld({ triangles: [], cups: [], oobMinY: -1.5 });
    world.setDynamicTriangles(obs.dynamicTriangles);
    const ball = world.spawnBall('p1', [0, 0, 0]);
    obs.update(0.5);
    world.syncRidingBalls();
    expect(ball.position[0]).toBeCloseTo(0.5, 2);

    // VR putter held stationary on the moving platform (putter velocity == platform velocity [+1, 0, 0])
    // must NOT phantom-strike the ball!
    const vrStillPutter = createDefaultPutterState();
    vrStillPutter.active = true;
    vrStillPutter.previousPosition = [ball.position[0], ball.position[1], ball.position[2]];
    vrStillPutter.position = [ball.position[0], ball.position[1], ball.position[2]];
    vrStillPutter.velocity = [1.0, 0, 0];
    vrStillPutter.faceNormal = [1, 0, 0];
    expect(world.applyPutterStrike('p1', vrStillPutter, true)).toBe(false);
    expect(ball.atRest).toBe(true);

    // Desktop strike along -Z off the ferry inherits ferry +X velocity (+1.0 m/s) + swing -Z!
    const deskPutter = createDefaultPutterState();
    deskPutter.active = true;
    deskPutter.previousPosition = [ball.position[0], ball.position[1], ball.position[2] + 0.08];
    deskPutter.position = [ball.position[0], ball.position[1], ball.position[2] - 0.04];
    deskPutter.velocity = [0, 0, -2.5];
    deskPutter.faceNormal = [0, 0, -1];
    expect(world.applyPutterStrike('p1', deskPutter, false)).toBe(true);
    expect(ball.velocity[0]).toBeCloseTo(1.0, 2);
    expect(ball.velocity[2]).toBeLessThan(-1.5);

    // Let ball roll off the ferry and fall OOB while the ferry keeps moving to x > 1.5
    const dt = 1 / 240;
    let t = 0.5;
    let oobFired = false;
    world.onEvent((ev) => {
      if (ev.type === 'oob') oobFired = true;
    });
    for (let i = 0; i < 480 && !oobFired; i++) {
      t += dt;
      obs.update(t);
      world.step(dt);
    }
    expect(oobFired).toBe(true);
    // Ball respawned right on the ferry's CURRENT x (~t * 1.0), NOT old x=0.5!
    expect(ball.position[0]).toBeCloseTo(t * 1.0, 1);
    expect(ball.position[1]).toBeCloseTo(BALL_RADIUS + 0.001, 2);
    expect(ball.ridingOwnerId).toBe('ferry');
  });

  it('wakes and strikes a resting ball when hit by a moving sliding gate', () => {
    const staticFloor = makePlatformLocalTriangles(4, 4, 0);
    const obs = new MovingObstaclePhysics([
      {
        id: 'gate-1',
        kind: 'sliding_gate',
        position: [0, 0, 0],
        yawDeg: 0,
        size: [0.3, 0.4, 0.2],
        amplitude: 0.9,
        speed: 2.5,
        phaseOffset: -0.9,
      },
    ]);
    const world = new PhysicsWorld({
      triangles: staticFloor,
      cups: [],
      oobMinY: -3,
    });
    world.setDynamicTriangles(obs.dynamicTriangles);
    const ball = world.spawnBall('p1', [0, 0, 0]);
    expect(ball.atRest).toBe(true);

    const dt = 1 / 240;
    let t = 0;
    for (let i = 0; i < 200; i++) {
      t += dt;
      obs.update(t);
      world.step(dt);
    }
    // Sliding gate swept through (0, 0, 0), woke the resting ball, and knocked it in +X!
    expect(ball.atRest).toBe(false);
    expect(ball.position[0]).toBeGreaterThan(0.2);
  });

  it('WalkableCollider & player riding track moving platforms and respect rotateWithMovingPlatform (default false)', () => {
    expect(DEFAULT_SETTINGS.rotateWithMovingPlatform).toBe(false);
    expect(sanitizeSettings({}).rotateWithMovingPlatform).toBe(false);
    expect(
      sanitizeSettings({ rotateWithMovingPlatform: true })
        .rotateWithMovingPlatform
    ).toBe(true);

    const turntableMotion: MotionPath = {
      alternate: true,
      phaseSec: 0,
      keyframes: [
        {
          position: [2, 0.5, 0],
          rotation: [90, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('lift-turn', turntableMotion, 3, 3)]
    );
    const walkable = new WalkableCollider([]);
    walkable.setDynamicTriangles(obs.dynamicTriangles);

    // Player stands at (1, 0, 0) on the platform at t=0
    const footPos: Vec3Tuple = [1, 0, 0];
    const anchor = createPlatformRideAnchor();
    updatePlayerPlatformAnchor(
      footPos[0],
      footPos[1],
      footPos[2],
      false,
      walkable,
      anchor
    );
    expect(anchor.ownerId).toBe('lift-turn');

    // Advance to t=2.0s (platform moved to (2, 0.5, 0) and rotated +90 deg CCW around +Y)
    obs.update(2.0);
    const deltaNoRotate = { dx: 0, dy: 0, dz: 0, dYaw: 0, riding: false };
    computePlayerPlatformRideDelta(
      footPos[0],
      footPos[1],
      footPos[2],
      anchor,
      walkable,
      false,
      deltaNoRotate
    );
    expect(deltaNoRotate.riding).toBe(true);
    // New foot position: (2, 0.5, 0) + R_y(+90)*(1,0,0) = (2, 0.5, -1)
    expect(footPos[0] + deltaNoRotate.dx).toBeCloseTo(2.0, 2);
    expect(footPos[1] + deltaNoRotate.dy).toBeCloseTo(0.5, 2);
    expect(footPos[2] + deltaNoRotate.dz).toBeCloseTo(-1.0, 2);
    // With rotateWithMovingPlatform=false (default), facing yaw does NOT change!
    expect(deltaNoRotate.dYaw).toBe(0);

    // Now test with rotateWithMovingPlatform=true from t=0 -> t=2.0
    obs.update(0);
    const anchorRot = createPlatformRideAnchor();
    updatePlayerPlatformAnchor(1, 0, 0, false, walkable, anchorRot);
    obs.update(2.0);
    const deltaRotate = { dx: 0, dy: 0, dz: 0, dYaw: 0, riding: false };
    computePlayerPlatformRideDelta(
      1,
      0,
      0,
      anchorRot,
      walkable,
      true,
      deltaRotate
    );
    expect(deltaRotate.dYaw).toBeCloseTo(Math.PI / 2, 2);
  });

  it('maintains smooth constant angular velocity across the 360° -> 0° jump on continuous non-alternating spinners', () => {
    const spinnerMotion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [360, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('spinner', spinnerMotion, 2, 2)]
    );
    const expectedOmega = (Math.PI * 2) / 4.0;
    // Sample right across the 4.0s wrap boundary (t = 3.999s)
    obs.update(3.999);
    const m = obs.dynamicTriangles[0].motion;
    expect(m?.angularVel[1]).toBeCloseTo(expectedOmega, 2);
  });

  it('compiles static ball-colliding posts for swinging pendulum_blocker obstacles', () => {
    const hole: HoleDefinition = {
      id: 'pendulum-post-test',
      name: 'Pendulum Posts',
      par: 3,
      oobMinY: -3,
      tee: { position: [0.775, 0, 1.5], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -2.5] }],
      pieces: [
        {
          id: 'p1',
          kind: 'straight',
          position: [0, 0, 2.5],
          yawDeg: 0,
          length: 6,
          width: 3,
          surface: 'fairway',
          bumperLeft: false,
          bumperRight: false,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [
        {
          id: 'pend-1',
          kind: 'pendulum_blocker',
          position: [0, 0, 0],
          yawDeg: 0,
          speed: 0,
          amplitude: 0,
        },
      ],
      props: [],
    };
    const compiled = compileHole(hole);
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -3,
    });
    // Roll ball straight along -Z directly into the right pendulum post at x = +0.775, z = 0
    const ball = world.spawnBall('p1', [0.775, 0, 0.8]);
    ball.velocity = [0, 0, -2.2];
    ball.atRest = false;

    let bounced = false;
    for (let i = 0; i < 200; i++) {
      world.step(1 / 240);
      if (ball.velocity[2] > 0.2) {
        bounced = true;
        break;
      }
    }
    expect(bounced).toBe(true);
    expect(ball.position[2]).toBeGreaterThan(0);
    compiled.dispose();
  });

  it('prevents players from walking on built-in moving obstacle pieces and respects walkable: false on objects', () => {
    const staticFloor = makePlatformLocalTriangles(4, 4, 0);
    const builtInMoving = new MovingObstaclePhysics([
      {
        id: 'gate-nw',
        kind: 'sliding_gate',
        position: [0, 0, 0],
        yawDeg: 0,
        size: [0.8, 0.22, 0.3],
        amplitude: 0,
        speed: 0,
      },
      {
        id: 'sweeper-nw',
        kind: 'rotating_sweeper',
        position: [1.5, 0, 0],
        yawDeg: 0,
        radius: 0.9,
        size: [1.8, 0.16, 0.2],
        speed: 0,
      },
    ]);
    // Every triangle of the built-in moving pieces must be marked nonWalkable by default
    expect(builtInMoving.dynamicTriangles.length).toBeGreaterThan(0);
    expect(
      builtInMoving.dynamicTriangles.every((tri) => tri.nonWalkable === true)
    ).toBe(true);

    const walkable = new WalkableCollider(staticFloor);
    walkable.setDynamicTriangles(builtInMoving.dynamicTriangles);

    // Sampling ground directly over the sliding gate & rotating sweeper stays on y = 0 floor, never stepping onto the blades
    const gateSample = walkable.sampleGroundSurface(0, 0, 0, 0.5);
    expect(gateSample.y).toBeCloseTo(0, 3);
    expect(gateSample.motion).toBeNull();

    const sweeperSample = walkable.sampleGroundSurface(1.9, 0, 0, 0.5);
    expect(sweeperSample.y).toBeCloseTo(0, 3);
    expect(sweeperSample.motion).toBeNull();

    // Explicit `walkable: false` on a playable solid & modular piece keeps ball support while excluding player walking!
    const hole: HoleDefinition = {
      id: 'walkable-flag-test',
      name: 'Walkable Flag',
      par: 3,
      oobMinY: -3,
      tee: { position: [0, 0, 1], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -1] }],
      pieces: [
        {
          id: 'non-walk-track',
          kind: 'straight',
          position: [0, 0, 2],
          yawDeg: 0,
          length: 4,
          width: 2,
          surface: 'fairway',
          walkable: false,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      solids: [
        {
          id: 'playable-non-walk-pad',
          shape: 'box',
          position: [4, 0, 0],
          scale: [2, 0.25, 2],
          color: '#46b864',
          materialPreset: 'fairway',
          playable: true,
          walkable: false,
        },
        {
          id: 'non-playable-walkable-block',
          shape: 'box',
          position: [8, 0, 0],
          scale: [2, 0.3, 2],
          color: '#b67b4b',
          materialPreset: 'wood_bumper',
          playable: false,
        },
      ],
    };
    const compiled = compileHole(hole);
    const compiledWalkable = new WalkableCollider(compiled.staticTriangles);
    // Neither the non-walkable track nor the non-walkable playable solid supports player feet
    expect(compiledWalkable.sampleGroundHeight(0, 0, 0.1, 0.5)).toBeNull();
    expect(compiledWalkable.sampleGroundHeight(4, 0, 0.3, 0.5)).toBeNull();
    // Non-playable solid primitives ARE walkable by default unless explicitly set walkable: false
    expect(compiledWalkable.sampleGroundHeight(8, 0, 0.3, 0.5)).toBeCloseTo(
      0.3,
      3
    );
    // Yet the ball still collides & rests cleanly on top of the playable solid!
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -3,
    });
    const ball = world.spawnBall('p1', [4, 0.4, 0]);
    ball.atRest = false;
    for (let i = 0; i < 120; i++) {
      world.step(1 / 240);
    }
    expect(ball.position[1]).toBeCloseTo(0.25 + BALL_RADIUS, 2);
    compiled.dispose();
  });

  it('resolves and syncs remote resting balls anchored to moving surfaces', () => {
    const motion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [4, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('raft-1', motion, 2, 2)]
    );

    // Advance the raft to t = 2.0s (world x = +2.0m), even though the committed snapshot was recorded at x = 0.2m
    obs.update(2.0);
    const resolved: Vec3Tuple = [0, 0, 0];
    resolveRidingWorldPosition(
      {
        position: [0.2, BALL_RADIUS, 0.1],
        ridingOwnerId: 'raft-1',
        ridingLocalPos: [0.2, BALL_RADIUS, 0.1],
      },
      (id) => obs.getDynamicSurfaceMotion(id),
      resolved
    );
    expect(resolved[0]).toBeCloseTo(2.2, 3);
    expect(resolved[1]).toBeCloseTo(BALL_RADIUS, 3);
    expect(resolved[2]).toBeCloseTo(0.1, 3);

    // PhysicsWorld.setBallRestingState with explicit ridingAnchor places & moves the remote peer's ball on the raft!
    const world = new PhysicsWorld({ triangles: [], cups: [], oobMinY: -5 });
    world.setDynamicTriangles(obs.dynamicTriangles);
    const peerBall = world.setBallRestingState(
      'peer-1',
      [0.2, BALL_RADIUS, 0.1],
      false,
      1,
      { ownerId: 'raft-1', localPos: [0.2, BALL_RADIUS, 0.1] }
    );
    expect(peerBall.ridingOwnerId).toBe('raft-1');
    expect(peerBall.position[0]).toBeCloseTo(2.2, 3);

    // Advancing the raft further to t = 3.0s (x = +3.0m) smoothly carries the peer's ball to x = 3.2m
    obs.update(3.0);
    world.syncRidingBalls();
    expect(peerBall.position[0]).toBeCloseTo(3.2, 3);
  });

  it('attaches stuck-settled or slightly hovering balls to a moving platform and never lets unattached balls hover in midair', () => {
    const motion: MotionPath = {
      alternate: true,
      phaseSec: 0,
      keyframes: [
        {
          position: [4, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 2.0, // pauses at origin for 2s before departing
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('ferry-delay', motion, 1.5, 1.5)]
    );

    // 1. Ball settling via stuckTimer on a paused moving platform MUST attach ridingOwnerId!
    const stuckWorld = new PhysicsWorld({
      triangles: [],
      cups: [],
      oobMinY: -5,
    });
    stuckWorld.setDynamicTriangles(obs.dynamicTriangles);
    const stuckBall = stuckWorld.spawnBall('p1', [0, 0, 0]);
    stuckWorld.applyBallImpulse('p1', [0.04, 0, 0], true);
    // Simulate a ball forced into stuckTimer sleep (e.g. micro-oscillating against a seam/bumper)
    stuckBall.stuckTimer = 1.499;
    stuckBall.sleepTimer = 0;
    stuckBall.slowSettleTimer = 0;
    const dt = 1 / 240;
    obs.update(0.05);
    stuckWorld.step(dt);
    expect(stuckBall.atRest).toBe(true);
    expect(stuckBall.ridingOwnerId).toBe('ferry-delay');

    // Once delaySec (2.0s) finishes and the ferry moves to x = +2.0m at t = 3.0s, ball rides with it!
    obs.update(3.0);
    stuckWorld.syncRidingBalls();
    expect(stuckBall.atRest).toBe(true);
    expect(stuckBall.position[0]).toBeGreaterThan(1.9);

    // 2. A ball left resting slightly above (2.5 cm) a moving platform with ridingOwnerId=null
    //    must automatically seat flush and attach to the platform!
    obs.update(0);
    const hoverWorld = new PhysicsWorld({
      triangles: [],
      cups: [],
      oobMinY: -5,
    });
    hoverWorld.setDynamicTriangles(obs.dynamicTriangles);
    const hoverBall = hoverWorld.spawnBall('p2', [0, 0, 0]);
    hoverBall.ridingOwnerId = null;
    hoverBall.position[1] = BALL_RADIUS + 0.025; // hovering 2.5 cm above platform
    hoverWorld.syncRidingBalls();
    expect(hoverBall.ridingOwnerId).toBe('ferry-delay');
    expect(hoverBall.position[1]).toBeCloseTo(BALL_RADIUS, 3);

    // 3. A resting unattached ball whose platform has moved completely away MUST wake up and fall!
    const midairWorld = new PhysicsWorld({
      triangles: [],
      cups: [],
      oobMinY: -5,
    });
    midairWorld.setDynamicTriangles(obs.dynamicTriangles);
    const midairBall = midairWorld.spawnBall('p3', [0, 0, 0]);
    midairBall.ridingOwnerId = null;
    // Move ferry completely away (x = +4m) while ball was unattached at x = 0
    obs.update(4.0);
    midairWorld.step(dt);
    expect(midairBall.atRest).toBe(false);
    // Stepping further lets gravity drop it instead of hovering in midair
    const yStart = midairBall.position[1];
    for (let i = 0; i < 60; i++) {
      midairWorld.step(dt);
    }
    expect(midairBall.position[1]).toBeLessThan(yStart - 0.15);

    // 4. Moving platform flush with a static surface at y = 0 still captures & rides resting ball
    obs.update(0);
    const flushWorld = new PhysicsWorld({
      triangles: makePlatformLocalTriangles(6, 4, 0),
      cups: [],
      oobMinY: -5,
    });
    flushWorld.setDynamicTriangles(obs.dynamicTriangles);
    const flushBall = flushWorld.spawnBall('p4', [0, 0, 0]);
    // Match ferry's +2.0 m/s motion with a tiny relative roll so it settles directly on the flush ferry
    flushWorld.applyBallImpulse('p4', [2.04, 0, 0], true);
    let t = 0;
    for (let i = 0; i < 400 && !flushBall.atRest; i++) {
      t += dt;
      obs.update(t);
      flushWorld.step(dt);
    }
    expect(flushBall.atRest).toBe(true);
    expect(flushBall.ridingOwnerId).toBe('ferry-delay');
  });

  it('allows VR putting cleanly off fast moving platforms, under overhead decks, and while hover-anchored', () => {
    // Fast moving platform (+4 m/s along +X) passing beneath an overhead static bridge at y = 2.0
    const fastMotion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [8, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };
    const obs = new MovingObstaclePhysics(
      [],
      [makeMovingAssembly('fast-ferry', fastMotion, 0.8, 0.8)]
    );
    const overheadBridge = makePlatformLocalTriangles(12, 4, 2.0);
    const walkable = new WalkableCollider(overheadBridge);
    walkable.setDynamicTriangles(obs.dynamicTriangles);
    const world = new PhysicsWorld({
      triangles: overheadBridge,
      cups: [],
      oobMinY: -5,
    });
    world.setDynamicTriangles(obs.dynamicTriangles);

    // 1. samplePlayableSurfaceHeight resolves the moving platform deck at y = 0 (not the bridge at y = 2.0)
    obs.update(0.5); // ferry at x = 2.0, y = 0
    expect(
      samplePlayableSurfaceHeight(
        2.0,
        0,
        BALL_RADIUS,
        overheadBridge,
        obs.dynamicTriangles
      )
    ).toBeCloseTo(0, 3);

    // 2. Hover-anchoring off the edge of a narrow moving platform keeps riding with it
    const hoverAnchor = createPlatformRideAnchor();
    expect(
      attachPlayerToMovingPlatform(
        2.0,
        0,
        1.25, // 45 cm past the 0.8 m half-depth edge of the narrow ferry!
        'fast-ferry',
        walkable,
        hoverAnchor
      )
    ).toBe(true);
    obs.update(0.75); // ferry moved +1.0 m in +X
    const rideDelta = { dx: 0, dy: 0, dz: 0, dYaw: 0, riding: false };
    computePlayerPlatformRideDelta(
      2.0,
      0,
      1.25,
      hoverAnchor,
      walkable,
      false,
      rideDelta
    );
    expect(rideDelta.riding).toBe(true);
    expect(rideDelta.dx).toBeCloseTo(1.0, 2);

    // 3. VR XrPutterInput with co-moving platformRide:
    //    - Does not lift off the ball even under the overhead bridge or over void
    //    - Produces ~0 relative velocity when held still (no phantom strikes)
    //    - Reliably strikes the ball off a 4 m/s moving platform at 60 Hz!
    obs.update(0.2);
    const ball = world.spawnBall('vr-p1', [0.8, 0, 0]);
    expect(ball.ridingOwnerId).toBe('fast-ferry');

    const xrRig = new THREE.Group();
    const camera = new THREE.PerspectiveCamera();
    const ctrl = new THREE.Group();
    xrRig.add(camera);
    xrRig.add(ctrl);
    xrRig.position.set(0.8, 0, 0.55);
    xrRig.updateMatrixWorld(true);

    const mockRenderer = {
      xr: {
        isPresenting: true,
        getSession: () => ({ inputSources: [] }),
        getController: () => ctrl,
      },
    } as unknown as THREE.WebGLRenderer;
    const mockTracker = {
      getHand: (side: 'left' | 'right') =>
        side === 'right'
          ? {
              index: 0,
              controller: ctrl,
              inputSource: {
                handedness: 'right',
                gamepad: {
                  buttons: [
                    { pressed: false },
                    { pressed: false },
                    { pressed: false },
                    { pressed: false },
                    { pressed: false },
                  ],
                  axes: [0, 0, 0, 0],
                },
              },
            }
          : null,
    } as unknown as ConstructorParameters<typeof XrPutterInput>[1];

    const xrPutter = new XrPutterInput(mockRenderer, mockTracker);
    const putterState = createDefaultPutterState();
    const sampleGround = (x: number, z: number, hintY: number) =>
      samplePlayableSurfaceHeight(
        x,
        z,
        hintY,
        overheadBridge,
        obs.dynamicTriangles
      );

    const dt = 1 / 60;
    let t = 0.2;
    const aimCtrlAt = (localTargetZ: number) => {
      const handWorld = new THREE.Vector3(
        ball.position[0] + 0.22,
        ball.position[1] + 0.85,
        ball.position[2] + localTargetZ
      );
      const targetWorld = new THREE.Vector3(
        ball.position[0],
        ball.position[1],
        ball.position[2] + localTargetZ
      );
      xrRig.updateMatrixWorld(true);
      ctrl.position.copy(handWorld).applyMatrix4(xrRig.matrixWorld.clone().invert());
      const lookMat = new THREE.Matrix4().lookAt(
        handWorld,
        targetWorld,
        new THREE.Vector3(0, 1, 0)
      );
      ctrl.quaternion.setFromRotationMatrix(lookMat);
      xrRig.updateMatrixWorld(true);
    };

    // 3a. Hold putter motionless right next to the ball for 5 frames -> zero phantom strike!
    for (let i = 0; i < 5; i++) {
      t += dt;
      obs.update(t);
      world.syncRidingBalls();
      const dx = 4.0 * dt;
      xrRig.position.x += dx;
      aimCtrlAt(0.0);
      xrPutter.update(
        putterState,
        ball.position,
        DEFAULT_SETTINGS,
        t,
        camera,
        sampleGround,
        { platformRide: { dx, dy: 0, dz: 0, dYaw: 0, pivotX: xrRig.position.x, pivotZ: xrRig.position.z } }
      );
      expect(putterState.position[1]).toBeCloseTo(ball.position[1], 2);
      expect(world.applyPutterStrike('vr-p1', putterState, false)).toBe(false);
    }
    expect(ball.atRest).toBe(true);

    // 3b. Reposition behind the ball and swing perpendicular (-Z) cleanly across it on the 4 m/s platform -> strikes cleanly!
    xrPutter.resetTracking();
    let struck = false;
    for (let step = 0; step < 20; step++) {
      t += dt;
      obs.update(t);
      world.syncRidingBalls();
      const dx = 4.0 * dt;
      xrRig.position.x += dx;
      aimCtrlAt(0.18 - step * 0.025);
      xrPutter.update(
        putterState,
        ball.position,
        DEFAULT_SETTINGS,
        t,
        camera,
        sampleGround,
        { platformRide: { dx, dy: 0, dz: 0, dYaw: 0, pivotX: xrRig.position.x, pivotZ: xrRig.position.z } }
      );
      if (world.applyPutterStrike('vr-p1', putterState, false)) {
        struck = true;
        break;
      }
    }
    expect(struck).toBe(true);
    expect(ball.atRest).toBe(false);
    expect(ball.ridingOwnerId).toBeNull();
    // Launched ball inherits the +4 m/s platform velocity AND the -Z putt impulse!
    expect(ball.velocity[0]).toBeGreaterThan(3.5);
    expect(ball.velocity[0]).toBeLessThan(4.5);
    expect(ball.velocity[2]).toBeLessThan(-1.5);
  });
});
