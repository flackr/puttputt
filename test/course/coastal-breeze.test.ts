import { describe, expect, it } from '@jest/globals';
import { getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { validateCourseDefinition } from '../../src/course/schema.ts';
import { FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

describe('Coastal Breeze 9-hole course & deterministic animated obstacles', () => {
  it('validates and compiles all 9 holes headless with upward playable normals and cut cups', () => {
    const course = getBuiltinCourseById('coastal-breeze')!;
    expect(course.holes).toHaveLength(9);

    const validation = validateCourseDefinition(course);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toHaveLength(0);

    for (const hole of course.holes) {
      const compiled = compileHole(hole, course.environment.terrainColor);
      expect(compiled.cups).toHaveLength(1);
      expect(compiled.staticTriangles.length).toBeGreaterThan(40);
      expect(compiled.bounds.isEmpty()).toBe(false);

      // Every playable surface triangle must face cleanly upward (zero inverted splines/polygons)
      const playable = compiled.staticTriangles.filter(
        (t) =>
          t.material === 'fairway' ||
          t.material === 'rough' ||
          t.material === 'sand'
      );
      expect(playable.length).toBeGreaterThan(20);
      for (const tri of playable) {
        expect(tri.normal[1]).toBeGreaterThan(0.2);
      }

      compiled.dispose();
    }
  });

  it('deterministically animates Hole 5 windmill, Hole 7 sliding gate & boost pad, and Hole 9 pendulum', () => {
    const course = getBuiltinCourseById('coastal-breeze')!;

    // Hole 5: Rotating Windmill dynamic triangles move deterministically with elapsedSec
    const h5 = compileHole(course.holes[4], course.environment.terrainColor);
    expect(h5.movingObstacles.hasObstacles()).toBe(true);
    expect(h5.movingObstacles.dynamicTriangles.length).toBe(24); // 2 crossed blades * 12 tris
    h5.movingObstacles.update(0);
    const snapA = [...h5.movingObstacles.dynamicTriangles[0].a];
    h5.movingObstacles.update(1.25);
    const snapB = [...h5.movingObstacles.dynamicTriangles[0].a];
    expect(Math.hypot(snapA[0] - snapB[0], snapA[1] - snapB[1])).toBeGreaterThan(
      0.05
    );
    // Resetting clock to 0 reproduces exact same triangle coordinates (100% deterministic!)
    h5.movingObstacles.update(0);
    expect(h5.movingObstacles.dynamicTriangles[0].a).toEqual(snapA);
    h5.dispose();

    // Hole 7: Tidepool Bridge (open-water bridge into sliding gate, no boost pad!)
    expect(
      course.holes[6].obstacles.some((o) => o.kind === 'boost_pad')
    ).toBe(false);
    const h7 = compileHole(course.holes[6], course.environment.terrainColor);
    expect(h7.movingObstacles.hasObstacles()).toBe(true); // sliding gate
    const world = new PhysicsWorld({
      triangles: h7.staticTriangles,
      cups: h7.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: course.holes[6].oobMinY,
      waterLevel: course.environment.waterLevel,
    });
    world.setDynamicTriangles(h7.movingObstacles.dynamicTriangles);
    const ball = world.spawnBall('p1', h7.tee.position);
    world.applyBallImpulse('p1', [0, 0, -4.0]);
    let minZ = ball.position[2];
    for (let i = 0; i < 650; i++) {
      h7.movingObstacles.update(i * FIXED_PHYSICS_DT);
      world.step(FIXED_PHYSICS_DT);
      if (ball.position[2] < minZ) {
        minZ = ball.position[2];
      }
    }
    // Ball rolls cleanly across the open-water bridge onto the northern landing green!
    expect(minZ).toBeLessThan(-1.5);
    h7.dispose();

    // Hole 9: Pendulum blocker
    const h9 = compileHole(course.holes[8], course.environment.terrainColor);
    expect(h9.movingObstacles.hasObstacles()).toBe(true);
    expect(h9.movingObstacles.dynamicTriangles.length).toBe(12);
    h9.dispose();
  });

  it('rolls smoothly into the Hole 8 sand trap with zero upward lip bounce and applies sand friction', () => {
    const course = getBuiltinCourseById('coastal-breeze')!;
    const h8 = compileHole(course.holes[7], course.environment.terrainColor);
    const world = new PhysicsWorld({
      triangles: h8.staticTriangles,
      cups: h8.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: course.holes[7].oobMinY,
      waterLevel: course.environment.waterLevel,
    });

    // Roll ball from fairway (0, 0, 1.8) straight into the sand bunker (z in [-1.35, 0.9])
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

    // Must enter sand smoothly without popping into the air off a raised stone lip!
    expect(touchedSand).toBe(true);
    expect(maxVy).toBeLessThan(0.12);
    expect(maxY).toBeLessThan(0.028); // BALL_RADIUS (0.02135) + 0.0015 sand + tiny tolerance
    expect(ball.atRest).toBe(true);
    expect(ball.position[2]).toBeGreaterThan(-1.2); // Stopped cleanly inside the sand bunker!
    h8.dispose();
  });
});
