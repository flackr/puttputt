import { describe, expect, it } from '@jest/globals';
import { DEFAULT_SETTINGS, sanitizeSettings } from '../../src/core/settings.ts';
import type { PhysicsTriangle, Vec3Tuple } from '../../src/core/types.ts';
import type { MotionPath } from '../../src/course/schema.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';
import {
  MovingObstaclePhysics,
  type AnimatedMotionAssemblySpec,
} from '../../src/physics/moving-obstacles.ts';
import { createDefaultPutterState } from '../../src/physics/putter-impact.ts';
import {
  WalkableCollider,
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
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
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
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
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
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 0,
        },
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
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 1.0,
          easing: 'linear',
          delaySec: 0,
        },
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
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 4.0,
          easing: 'linear',
          delaySec: 0,
        },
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
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2.0,
          easing: 'linear',
          delaySec: 0,
        },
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
});
