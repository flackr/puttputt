import { describe, expect, it } from '@jest/globals';
import type { PhysicsTriangle, Vec3Tuple } from '../../src/core/types.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { pushQuad } from '../../src/course/modular-pieces.ts';
import type { HoleDefinition, MotionPath } from '../../src/course/schema.ts';
import { computeSmoothVertexNormals } from '../../src/course/smooth-normals.ts';
import {
  interpolateTriangleSmoothNormal,
} from '../../src/physics/bvh.ts';
import { MovingObstaclePhysics } from '../../src/physics/moving-obstacles.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

function makeCurvedWallHole(): HoleDefinition {
  return {
    id: 'smooth-curve-test',
    name: 'Smooth Curve Test',
    par: 2,
    oobMinY: -3,
    tee: { position: [0, 0, 2.2], yawDeg: 0 },
    cups: [{ id: 'cup-1', position: [-3.5, 0, -2.5], flagColor: '#ef4444' }],
    pieces: [
      {
        id: 'straight-in',
        kind: 'straight',
        position: [0, 0, 2.5],
        yawDeg: 0,
        length: 2.5,
        width: 1.8,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
        bumperFront: false,
      },
      {
        id: 'curve-left',
        kind: 'curve',
        position: [0, 0, 0],
        yawDeg: 0,
        radius: 2.4,
        angleDeg: -90,
        width: 1.8,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: true,
        bumperBack: false,
        bumperFront: false,
      },
      {
        id: 'straight-out',
        kind: 'straight',
        position: [-2.4, 0, -2.4],
        yawDeg: 90,
        length: 2.5,
        width: 1.8,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: true,
        bumperBack: false,
        bumperFront: true,
      },
    ],
    splines: [],
    polygons: [],
    obstacles: [],
    props: [],
  };
}

function makeContinuousHillHole(): HoleDefinition {
  return {
    id: 'smooth-hill-test',
    name: 'Smooth Hill Test',
    par: 2,
    oobMinY: -3,
    tee: { position: [0, 0, 4.0], yawDeg: 0 },
    cups: [{ id: 'cup-hill', position: [0, 0, -4.5], flagColor: '#ef4444' }],
    pieces: [],
    splines: [
      {
        id: 'hill-spline',
        surface: 'fairway',
        bumperMaterial: 'wood_bumper',
        samplesPerSegment: 10,
        startCapBumper: true,
        endCapBumper: true,
        points: [
          { position: [0, 0, 4.5], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          { position: [0, 0.02, 2.2], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          { position: [0, 0.42, 0.0], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          { position: [0, 0.02, -2.2], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          { position: [0, 0, -5.0], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
        ],
      },
    ],
    polygons: [],
    obstacles: [],
    props: [],
  };
}

describe('Analytical & smooth vertex normals for curved hills and bumper walls', () => {
  it('computes crease-respecting smooth vertex normals and leaves flat planes & 90° edges crisp', () => {
    const tris: PhysicsTriangle[] = [];
    // Two tilted hill quads meeting at a 15° valley crease at z = 0 (smoothSeam = true)
    pushQuad(tris, [-1, 0.25, 1], [1, 0.25, 1], [1, 0, 0], [-1, 0, 0], 'fairway', true);
    pushQuad(tris, [-1, 0, 0], [1, 0, 0], [1, 0.25, -1], [-1, 0.25, -1], 'fairway', true);
    // Sharp 90° vertical wall along x = 1 sharing vertices with the floor
    pushQuad(tris, [1, 0, 0], [1, 0.2, 0], [1, 0.45, -1], [1, 0.25, -1], 'wood_bumper', true);

    computeSmoothVertexNormals(tris);

    // At the z = 0 valley seam, both hill quads should blend to straight-up [0, 1, 0]
    const nOut: Vec3Tuple = [0, 0, 0];
    expect(tris[0].smoothNormals).toBeDefined();
    expect(interpolateTriangleSmoothNormal(tris[0], 0, 0, 0, nOut)).toBe(true);
    expect(nOut[0]).toBeCloseTo(0, 3);
    expect(nOut[1]).toBeGreaterThan(0.995);
    expect(Math.abs(nOut[2])).toBeLessThan(0.02);

    // Meanwhile the 90° vertical wall must NOT blend with the floor (stays flat -> no smoothNormals)
    expect(tris[4].smoothNormals).toBeUndefined();
    expect(tris[5].smoothNormals).toBeUndefined();
  });

  it('eliminates mini-bumps when sweeping along a curved bumper wall while preserving crisp bank shots', () => {
    const hole = makeCurvedWallHole();
    const compiled = compileHole(hole);

    // Curved bumper inner walls must have horizontal smoothNormals; straight walls stay unsmoothed
    const curvedBumperTris = compiled.staticTriangles.filter(
      (t) => t.material === 'wood_bumper' && Boolean(t.smoothNormals)
    );
    expect(curvedBumperTris.length).toBeGreaterThan(8);
    for (const t of curvedBumperTris) {
      expect(t.smoothSeam).toBe(true);
      for (const vn of t.smoothNormals!) {
        expect(Math.abs(vn[1])).toBeLessThan(1e-4);
      }
    }

    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: hole.oobMinY,
    });
    let sweepBounces = 0;
    world.onEvent((ev) => {
      if (ev.type === 'bounce' && ev.material === 'wood_bumper') {
        sweepBounces += 1;
      }
    });

    // Roll ball hugging the outer right curved wall of the 90° left turn at 2.8 m/s
    const ball = world.spawnBall('sweeper', [0.85, 0, 0.5]);
    world.applyBallImpulse('sweeper', [0, 0, -2.8], true);

    const dt = 1 / 240;
    for (let i = 0; i < 650 && !ball.atRest; i++) {
      world.step(dt);
    }

    // Ball must glide cleanly around the 90° left curve into -X with zero mini-bump clacks!
    expect(sweepBounces).toBe(0);
    expect(ball.position[0]).toBeLessThan(-0.4);
    expect(ball.position[2]).toBeLessThan(-2.2);

    // Direct angled bank shot (~45°) into the curved wall MUST still bounce crisply
    let bankBounces = 0;
    const bankWorld = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: hole.oobMinY,
    });
    bankWorld.onEvent((ev) => {
      if (ev.type === 'bounce' && ev.material === 'wood_bumper') {
        bankBounces += 1;
      }
    });
    const bankBall = bankWorld.spawnBall('banker', [0.0, 0, 0.2]);
    bankWorld.applyBallImpulse('banker', [1.4, 0, -1.6], true);
    for (let i = 0; i < 240; i++) {
      bankWorld.step(dt);
    }
    expect(bankBounces).toBeGreaterThan(0);
    expect(bankBall.position[0]).toBeLessThan(0.85);

    compiled.dispose();
  });

  it('rolls smoothly across a continuous curved spline hill without facet-seam hops', () => {
    const hole = makeContinuousHillHole();
    const compiled = compileHole(hole);

    const smoothHillTris = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway' && Boolean(t.smoothNormals)
    );
    expect(smoothHillTris.length).toBeGreaterThan(10);

    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: hole.oobMinY,
    });
    let hillBounces = 0;
    world.onEvent((ev) => {
      if (ev.type === 'bounce' && ev.material === 'fairway') {
        hillBounces += 1;
      }
    });

    const ball = world.spawnBall('hill-runner', [0, 0, 3.8]);
    world.applyBallImpulse('hill-runner', [0, 0, -4.3], true);

    const dt = 1 / 240;
    let maxY = -Infinity;
    let minZ = Infinity;
    for (let i = 0; i < 900 && !ball.atRest; i++) {
      world.step(dt);
      if (ball.position[1] > maxY) {
        maxY = ball.position[1];
      }
      if (ball.position[2] < minZ) {
        minZ = ball.position[2];
      }
    }

    // Must crest the hill cleanly with zero artificial seam bounces and reach the far side
    expect(hillBounces).toBe(0);
    expect(maxY).toBeGreaterThan(0.35);
    expect(maxY).toBeLessThan(0.55); // never launched flying off a seam!
    expect(minZ).toBeLessThan(-1.5);

    compiled.dispose();
  });

  it('transforms smoothNormals cleanly on rotating MovingObstaclePhysics assemblies', () => {
    const localTris: PhysicsTriangle[] = [];
    // Two tilted hill quads meeting along z = 0 (smooth seam normal at z = 0 is +Y, tilted on outer edges)
    pushQuad(localTris, [-1, 0.3, 1], [1, 0.3, 1], [1, 0, 0], [-1, 0, 0], 'fairway', true);
    pushQuad(localTris, [-1, 0, 0], [1, 0, 0], [1, 0.3, -1], [-1, 0.3, -1], 'fairway', true);

    const motion: MotionPath = {
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [90, 0, 0], // 90 deg yaw CCW around +Y
          scale: [1, 1, 1],
          durationSec: 1.0,
          easing: 'linear',
          delaySec: 0,
        },
      ],
    };

    const obs = new MovingObstaclePhysics(
      [],
      [{ ownerId: 'curved-plat', motion, localTriangles: localTris }]
    );
    expect(obs.dynamicTriangles[0].smoothNormals).toBeDefined();
    const nBefore = [...obs.dynamicTriangles[0].smoothNormals![0]] as Vec3Tuple;
    // Before rotation, outer edge normal at z = +1 tilts toward -Z (nz < -0.1, nx ~ 0)
    expect(Math.abs(nBefore[0])).toBeLessThan(1e-3);
    expect(nBefore[2]).toBeLessThan(-0.1);

    // At t = 0.99s (~89.1 deg CCW around +Y), -Z rotates to -X!
    obs.update(0.99);
    const nAfter = obs.dynamicTriangles[0].smoothNormals![0];
    expect(nAfter[0]).toBeLessThan(-0.1);
    expect(Math.abs(nAfter[2])).toBeLessThan(0.02);
    expect(nAfter[1]).toBeCloseTo(nBefore[1], 3);
  });
});
