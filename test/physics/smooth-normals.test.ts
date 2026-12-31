import { describe, expect, it } from '@jest/globals';
import type { PhysicsTriangle, Vec3Tuple } from '../../src/core/types.ts';
import { getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';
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
  it('computes crease-respecting smooth vertex normals within a smoothGroup and leaves flat/distinct groups crisp', () => {
    const tris: PhysicsTriangle[] = [];
    // Two tilted hill quads meeting at a 15° valley crease at z = 0 in the same smoothGroup
    pushQuad(tris, [-1, 0.25, 1], [1, 0.25, 1], [1, 0, 0], [-1, 0, 0], 'fairway', true, 'hill-1');
    pushQuad(tris, [-1, 0, 0], [1, 0, 0], [1, 0.25, -1], [-1, 0.25, -1], 'fairway', true, 'hill-1');
    // Sharp 90° vertical wall along x = 1 sharing vertices with the floor
    pushQuad(tris, [1, 0, 0], [1, 0.2, 0], [1, 0.45, -1], [1, 0.25, -1], 'wood_bumper', true, 'hill-1');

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

    // Two faceted polygons sharing an edge (smoothSeam = true, no smoothGroup) must NEVER blend
    const faceted: PhysicsTriangle[] = [];
    pushQuad(faceted, [-1, 0.5, 2], [1, 0.5, 2], [1, 0.5, 0], [-1, 0.5, 0], 'fairway', true);
    pushQuad(faceted, [-1, 0.5, 0], [1, 0.5, 0], [1, 0, -2], [-1, 0, -2], 'fairway', true);
    computeSmoothVertexNormals(faceted);
    for (const t of faceted) {
      expect(t.smoothNormals).toBeUndefined();
    }

    // Two triangles in DIFFERENT smoothGroups sharing a vertex must NEVER bleed normals into each other
    const separateGroups: PhysicsTriangle[] = [];
    pushQuad(separateGroups, [-1, 0.5, 2], [1, 0.5, 2], [1, 0.5, 0], [-1, 0.5, 0], 'fairway', true, 'group-a');
    pushQuad(separateGroups, [-1, 0.5, 0], [1, 0.5, 0], [1, 0, -2], [-1, 0, -2], 'fairway', true, 'group-b');
    computeSmoothVertexNormals(separateGroups);
    for (const t of separateGroups) {
      expect(t.smoothNormals).toBeUndefined();
    }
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
    pushQuad(localTris, [-1, 0.3, 1], [1, 0.3, 1], [1, 0, 0], [-1, 0, 0], 'fairway', true, 'moving-hill');
    pushQuad(localTris, [-1, 0, 0], [1, 0, 0], [1, 0.3, -1], [-1, 0.3, -1], 'fairway', true, 'moving-hill');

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

  it('keeps flat plateau tops on Icy Pass Hole 3 completely level with zero fake slope roll-back', () => {
    const icyPass = getBuiltinCourseById('icy-pass');
    expect(icyPass).toBeDefined();
    const hole3 = icyPass!.holes[2];
    const compiled = compileHole(hole3);

    // Every flat fairway triangle on Hole 3 must remain unpolluted by adjacent sharp ramps
    const pollutedFlat = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway' && t.normal[1] > 0.9995 && Boolean(t.smoothNormals)
    );
    expect(pollutedFlat).toHaveLength(0);

    // Balls placed on the flat tops right next to the sharp ramps must come to rest without rolling downhill
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: hole3.oobMinY,
    });
    const plateauPoints: Vec3Tuple[] = [
      [-3.37, 1.46, -1.42],
      [-3.33, 1.15, 0.5],
      [1.5, 0.45, 0.5],
    ];
    for (let i = 0; i < plateauPoints.length; i++) {
      world.spawnBall(`p${i}`, plateauPoints[i]);
      world.applyBallImpulse(`p${i}`, [0.001, 0, 0], true);
    }
    const dt = 1 / 240;
    for (let step = 0; step < 720; step++) {
      world.step(dt);
    }
    for (let i = 0; i < plateauPoints.length; i++) {
      const ball = world.getBall(`p${i}`)!;
      const drift = Math.hypot(
        ball.position[0] - plateauPoints[i][0],
        ball.position[2] - plateauPoints[i][2]
      );
      expect(ball.atRest).toBe(true);
      expect(drift).toBeLessThan(0.01);
    }
    compiled.dispose();
  });

  it('rolls cleanly up a sharp faceted polygon ramp onto a flat top without snagging or rolling back on the flat top', () => {
    const hole: HoleDefinition = {
      id: 'sharp-ramp-test',
      name: 'Sharp Ramp Test',
      par: 2,
      oobMinY: -3,
      tee: { position: [0, 0, 3.0], yawDeg: 0 },
      cups: [{ id: 'cup-top', position: [0, 0.5, -3.5], flagColor: '#ef4444' }],
      pieces: [],
      splines: [],
      polygons: [
        {
          id: 'lower-flat',
          position: [0, 0, 0],
          surface: 'fairway',
          vertices: [
            { x: -1.5, z: 4.0, bumperToNext: true },
            { x: 1.5, z: 4.0, bumperToNext: true },
            { x: 1.5, z: 1.0, bumperToNext: false, wallHeightToNext: 0 },
            { x: -1.5, z: 1.0, bumperToNext: true },
          ],
        },
        {
          id: 'sharp-ramp',
          position: [0, 0, 0],
          surface: 'fairway',
          vertices: [
            { x: -1.5, z: 1.0, y: 0, bumperToNext: false, wallHeightToNext: 0 },
            { x: 1.5, z: 1.0, y: 0, bumperToNext: true },
            { x: 1.5, z: -1.0, y: 0.5, bumperToNext: false, wallHeightToNext: 0 },
            { x: -1.5, z: -1.0, y: 0.5, bumperToNext: true },
          ],
        },
        {
          id: 'upper-flat',
          position: [0, 0.5, 0],
          surface: 'fairway',
          vertices: [
            { x: -1.5, z: -1.0, bumperToNext: false, wallHeightToNext: 0 },
            { x: 1.5, z: -1.0, bumperToNext: true },
            { x: 1.5, z: -4.0, bumperToNext: true },
            { x: -1.5, z: -4.0, bumperToNext: true },
          ],
        },
      ],
      obstacles: [],
      props: [],
    };
    const compiled = compileHole(hole);

    // None of the three faceted polygons should have smoothed normals bleeding across seams
    const smoothedFairway = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway' && Boolean(t.smoothNormals)
    );
    expect(smoothedFairway).toHaveLength(0);

    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: hole.oobMinY,
    });
    // 1. Putt from lower flat up the 14° sharp ramp onto the upper flat plateau
    const climber = world.spawnBall('climber', [0, 0, 2.5]);
    world.applyBallImpulse('climber', [0, 0, -5.2], true);
    const dt = 1 / 240;
    for (let i = 0; i < 1800 && !climber.atRest; i++) {
      world.step(dt);
    }
    expect(climber.atRest).toBe(true);
    expect(climber.position[1]).toBeGreaterThan(0.5);
    expect(climber.position[2]).toBeLessThan(-1.2);

    // 2. A ball gently resting just 0.25m behind the crest on the flat upper plateau must stay put!
    const rester = world.spawnBall('rester', [0, 0.5, -1.25]);
    world.applyBallImpulse('rester', [0, 0, 0.001], true);
    for (let i = 0; i < 720; i++) {
      world.step(dt);
    }
    expect(rester.atRest).toBe(true);
    expect(rester.position[2]).toBeCloseTo(-1.25, 2);

    compiled.dispose();
  });
});
