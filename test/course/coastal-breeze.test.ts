import { describe, expect, it } from '@jest/globals';
import { compileHole } from '../../src/course/compiler.ts';
import type { HoleDefinition } from '../../src/course/schema.ts';
import { FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

describe('Deterministic animated obstacles, bridges, and flush sand traps', () => {
  it('deterministically animates rotating windmills, sliding gates across bridges, and pendulums', () => {
    // 1. Rotating Windmill dynamic triangles move deterministically with elapsedSec
    const windmillHole: HoleDefinition = {
      id: 'synth-windmill',
      name: 'Synthetic Windmill',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 3.0], yawDeg: 0 },
      cups: [{ id: 'cup-wm', position: [0, 0, -3.0] }],
      pieces: [
        {
          id: 'fw',
          kind: 'straight',
          position: [0, 0, 3.5],
          yawDeg: 0,
          length: 7.0,
          width: 2.0,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [
        {
          id: 'wm-1',
          kind: 'rotating_windmill',
          position: [0, 0, 0],
          yawDeg: 0,
          speed: 1.4,
          size: [1.4, 0.22, 0.14],
        },
      ],
      props: [],
    };
    const hWm = compileHole(windmillHole);
    expect(hWm.movingObstacles.hasObstacles()).toBe(true);
    expect(hWm.movingObstacles.dynamicTriangles.length).toBe(24); // 2 crossed blades * 12 tris
    hWm.movingObstacles.update(0);
    const snapA = [...hWm.movingObstacles.dynamicTriangles[0].a];
    hWm.movingObstacles.update(1.25);
    const snapB = [...hWm.movingObstacles.dynamicTriangles[0].a];
    expect(Math.hypot(snapA[0] - snapB[0], snapA[1] - snapB[1])).toBeGreaterThan(
      0.05
    );
    // Resetting clock to 0 reproduces exact same triangle coordinates (100% deterministic!)
    hWm.movingObstacles.update(0);
    expect(hWm.movingObstacles.dynamicTriangles[0].a).toEqual(snapA);
    hWm.dispose();

    // 2. Open-water bridge rolling cleanly across into a sliding gate onto a northern green
    const bridgeHole: HoleDefinition = {
      id: 'synth-bridge-gate',
      name: 'Synthetic Bridge Gate',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 3.0], yawDeg: 0 },
      cups: [{ id: 'cup-br', position: [0, 0, -3.2] }],
      pieces: [
        {
          id: 'tee-sec',
          kind: 'straight',
          position: [0, 0, 3.6],
          yawDeg: 0,
          length: 2.0,
          width: 2.0,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: false,
        },
        {
          id: 'bridge-sec',
          kind: 'bridge',
          position: [0, 0, 1.6],
          yawDeg: 0,
          length: 2.8,
          width: 1.3,
          surface: 'fairway',
          bumperLeft: false,
          bumperRight: false,
          bumperBack: false,
          bumperFront: false,
        },
        {
          id: 'landing-sec',
          kind: 'straight',
          position: [0, 0, -1.2],
          yawDeg: 0,
          length: 2.8,
          width: 2.2,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: false,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [
        {
          id: 'gate-1',
          kind: 'sliding_gate',
          position: [0, 0, -2.0],
          yawDeg: 0,
          speed: 1.2,
          amplitude: 0.65,
          phaseOffset: Math.PI / 2,
          size: [0.6, 0.2, 0.14],
        },
      ],
      props: [],
    };
    const hBr = compileHole(bridgeHole);
    expect(hBr.movingObstacles.hasObstacles()).toBe(true);
    const world = new PhysicsWorld({
      triangles: hBr.staticTriangles,
      cups: hBr.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: bridgeHole.oobMinY,
      waterLevel: -2.2,
    });
    world.setDynamicTriangles(hBr.movingObstacles.dynamicTriangles);
    const ball = world.spawnBall('p1', hBr.tee.position);
    world.applyBallImpulse('p1', [0, 0, -4.0]);
    let minZ = ball.position[2];
    for (let i = 0; i < 650; i++) {
      hBr.movingObstacles.update(i * FIXED_PHYSICS_DT);
      world.step(FIXED_PHYSICS_DT);
      if (ball.position[2] < minZ) {
        minZ = ball.position[2];
      }
    }
    expect(minZ).toBeLessThan(-1.5);
    hBr.dispose();

    // 3. Pendulum blocker
    const pendHole: HoleDefinition = {
      ...windmillHole,
      id: 'synth-pendulum',
      obstacles: [
        {
          id: 'pend-1',
          kind: 'pendulum_blocker',
          position: [0, 0, 0],
          yawDeg: 0,
          speed: 1.8,
          amplitude: 0.7,
          size: [0.5, 0.24, 0.16],
        },
      ],
    };
    const hPend = compileHole(pendHole);
    expect(hPend.movingObstacles.hasObstacles()).toBe(true);
    expect(hPend.movingObstacles.dynamicTriangles.length).toBe(12);
    hPend.dispose();
  });

  it('rolls smoothly into a flush sand trap with zero upward lip bounce and applies sand friction', () => {
    const sandHole: HoleDefinition = {
      id: 'synth-sand-trap',
      name: 'Synthetic Sand Trap',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 2.4], yawDeg: 0 },
      cups: [{ id: 'cup-sand', position: [0, 0, -2.6] }],
      pieces: [
        {
          id: 'fw-sand',
          kind: 'straight',
          position: [0, 0, 3.0],
          yawDeg: 0,
          length: 6.4,
          width: 2.4,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [
        {
          id: 'flush-sand',
          position: [0, 0, -0.2],
          surface: 'sand',
          thickness: 0,
          vertices: [
            { x: -0.9, z: 1.1 },
            { x: 0.9, z: 1.1 },
            { x: 0.9, z: -1.1 },
            { x: -0.9, z: -1.1 },
          ],
        },
      ],
      obstacles: [],
      props: [],
    };
    const compiled = compileHole(sandHole);
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: sandHole.oobMinY,
      waterLevel: -2.2,
    });

    const ball = world.spawnBall('p1', [0, 0, 1.8]);
    world.applyBallImpulse('p1', [0, 0, -2.5]);

    let maxY = 0;
    let maxVy = 0;
    let touchedSand = false;
    for (let i = 0; i < 600; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (ball.position[1] > maxY) maxY = ball.position[1];
      if (ball.velocity[1] > maxVy) maxVy = ball.velocity[1];
      if (ball.groundMaterial === 'sand') touchedSand = true;
    }

    expect(touchedSand).toBe(true);
    expect(maxVy).toBeLessThan(0.12);
    expect(maxY).toBeLessThan(0.028);
    expect(ball.atRest).toBe(true);
    expect(ball.position[2]).toBeGreaterThan(-1.2);
    compiled.dispose();
  });
});
