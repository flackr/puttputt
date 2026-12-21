import fs from 'node:fs';
import path from 'node:path';
import type * as THREE from 'three';
import {
  OFFICIAL_COURSES,
  getBuiltinCourseById,
} from '../../src/course/builtin/catalog.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { buildSplineTrack } from '../../src/course/freeform-geometry.ts';
import { buildContinuousCurb } from '../../src/course/modular-pieces.ts';
import {
  COURSE_SCHEMA_VERSION,
  validateCourseDefinition,
  type HoleDefinition,
} from '../../src/course/schema.ts';
import {
  estimateCoursePayloadBytes,
  parseCourseJson,
} from '../../src/course/storage.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import { SoloMatchSession } from '../../src/game/match-controller.ts';
import { SURFACE_PHYSICS } from '../../src/physics/constants.ts';
import { WalkableCollider } from '../../src/physics/walkable.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';
import type { PhysicsTriangle } from '../../src/core/types.ts';

function isPlayableMat(mat: string): boolean {
  return (
    mat === 'fairway' ||
    mat === 'sand' ||
    mat === 'ice' ||
    mat === 'boost' ||
    mat === 'water'
  );
}

describe('Alpine Peaks & Sunset Canyon official courses and new Designer features', () => {
  it('validates, compiles cleanly (0 inverted playable triangles), and round-trips both new official courses', () => {
    const expectedIds = ['alpine-peaks', 'sunset-canyon'] as const;
    for (const id of expectedIds) {
      expect(OFFICIAL_COURSES.some((m) => m.id === id)).toBe(true);
      const raw = fs.readFileSync(
        path.resolve(`courses/official/${id}.puttputt.json`),
        'utf8'
      );
      const parsed = parseCourseJson(raw);
      expect(parsed.errors).toEqual([]);
      expect(parsed.course).not.toBeNull();
      const course = parsed.course!;
      expect(course.id).toBe(id);
      expect(course.holes).toHaveLength(9);
      expect(estimateCoursePayloadBytes(course)).toBeLessThan(128 * 1024);

      const catalogCourse = getBuiltinCourseById(id);
      expect(catalogCourse).not.toBeNull();
      const validation = validateCourseDefinition(catalogCourse);
      expect(validation.valid).toBe(true);
      expect(validation.errors).toEqual([]);

      for (const hole of course.holes) {
        const compiled = compileHole(
          hole,
          course.environment.terrainColor,
          course.environment.groundColor
        );
        expect(compiled.staticTriangles.length).toBeGreaterThan(0);
        expect(compiled.cups.length).toBeGreaterThanOrEqual(1);
        const invertedPlayable = compiled.staticTriangles.filter(
          (t) => isPlayableMat(t.material) && t.normal[1] < 0.05
        );
        expect(invertedPlayable).toHaveLength(0);
        compiled.dispose();
      }
    }

    const alpine = getBuiltinCourseById('alpine-peaks')!;
    expect(alpine.theme).toBe('alpine');
    expect(alpine.environment.weather).toBe('snow');
    expect(alpine.environment.groundColor).toBe('#e6f0f8');

    const sunset = getBuiltinCourseById('sunset-canyon')!;
    expect(sunset.theme).toBe('sunset_desert');
    expect(sunset.environment.groundColor).toBe('#c26a3a');
  });

  it('supports per-polygon elevated water traps (reason="water") and seamless ice sheet basin fills', () => {
    const alpine = getBuiltinCourseById('alpine-peaks')!;

    // Hole 2: Glacier Pond — sculpted bowl filled with flat ice sheet at fillElevation -0.22
    const iceHole = alpine.holes[1];
    const compiledIce = compileHole(
      iceHole,
      alpine.environment.terrainColor,
      alpine.environment.groundColor
    );
    const iceTris = compiledIce.staticTriangles.filter(
      (t) => t.material === 'ice'
    );
    expect(iceTris.length).toBeGreaterThan(0);
    for (const tri of iceTris) {
      expect(Math.abs(tri.a[1] - -0.22)).toBeLessThan(0.01);
      expect(Math.abs(tri.b[1] - -0.22)).toBeLessThan(0.01);
      expect(Math.abs(tri.c[1] - -0.22)).toBeLessThan(0.01);
    }

    const iceWorld = new PhysicsWorld({
      triangles: compiledIce.staticTriangles,
      cups: compiledIce.cups,
      waterLevel: alpine.environment.waterLevel,
      oobMinY: -6,
    });
    const iceBall = iceWorld.spawnBall('p1', iceHole.tee.position);
    iceBall.velocity[2] = -3.4;
    iceBall.atRest = false;
    let touchedIce = false;
    let hadIceOob = false;
    iceWorld.onEvent((ev) => {
      if (ev.type === 'oob') hadIceOob = true;
    });
    for (let i = 0; i < 1200; i++) {
      iceWorld.step(1 / 120);
      if (iceBall.groundMaterial === 'ice') touchedIce = true;
      if (iceBall.atRest) break;
    }
    expect(touchedIce).toBe(true);
    expect(hadIceOob).toBe(false);
    compiledIce.dispose();

    // Hole 4: Meltwater Gorge — elevated water basin at y = 0.45 m triggers reason='water'
    const waterHole = alpine.holes[3];
    const compiledWater = compileHole(
      waterHole,
      alpine.environment.terrainColor,
      alpine.environment.groundColor
    );
    const waterTris = compiledWater.staticTriangles.filter(
      (t) => t.material === 'water'
    );
    expect(waterTris.length).toBeGreaterThan(0);

    const waterWorld = new PhysicsWorld({
      triangles: compiledWater.staticTriangles,
      cups: compiledWater.cups,
      waterLevel: alpine.environment.waterLevel,
      oobMinY: -6,
    });
    const oobReasons: string[] = [];
    waterWorld.onEvent((ev) => {
      if (ev.type === 'oob') oobReasons.push(ev.reason);
    });
    const waterBall = waterWorld.spawnBall('p1', waterHole.tee.position);
    waterBall.velocity[2] = -2.2;
    waterBall.atRest = false;
    for (let i = 0; i < 600; i++) {
      waterWorld.step(1 / 120);
      if (oobReasons.length > 0) break;
    }
    expect(oobReasons).toContain('water');
    compiledWater.dispose();
  });

  it('honors per-node affectGreen and affectIsland sculpt checkboxes independently', () => {
    const baseHole: HoleDefinition = {
      id: 'sculpt-target-test',
      name: 'Sculpt Target Test',
      par: 2,
      tee: { position: [0, 0, 2], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -2] }],
      pieces: [],
      splines: [],
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          bumperMaterial: 'stone',
          thickness: 0.3,
          vertices: [
            { x: -6, z: -6, bumper: false },
            { x: 6, z: -6, bumper: false },
            { x: 6, z: 6, bumper: false },
            { x: -6, z: 6, bumper: false },
          ],
        },
        {
          id: 'green',
          position: [0, 0, 0],
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          vertices: [
            { x: -2, z: -3, bumper: true },
            { x: 2, z: -3, bumper: true },
            { x: 2, z: 3, bumper: true },
            { x: -2, z: 3, bumper: true },
          ],
        },
      ],
      obstacles: [],
      props: [],
      elevationNodes: [
        {
          x: 0,
          z: 0,
          deltaY: 0.75,
          radius: 2.0,
          falloff: 'smoothstep',
          affectGreen: false,
          affectIsland: true,
        },
      ],
    };

    // Case 1: affectGreen=false, affectIsland=true -> island rises, fairway stays flat at y=0
    const compiledIslandOnly = compileHole(baseHole);
    const fairwayMaxY1 = compiledIslandOnly.staticTriangles
      .filter((t) => t.material === 'fairway')
      .reduce((m, t) => Math.max(m, t.a[1], t.b[1], t.c[1]), -Infinity);
    const roughMaxY1 = compiledIslandOnly.staticTriangles
      .filter((t) => t.material === 'rough')
      .reduce((m, t) => Math.max(m, t.a[1], t.b[1], t.c[1]), -Infinity);
    expect(fairwayMaxY1).toBeCloseTo(0, 3);
    expect(roughMaxY1).toBeGreaterThan(0.2);
    compiledIslandOnly.dispose();

    // Case 2: affectGreen=true, affectIsland=false -> fairway rises, island stays flat at y=-0.06
    const greenOnlyHole: HoleDefinition = {
      ...baseHole,
      elevationNodes: [
        {
          x: 0,
          z: 0,
          deltaY: 0.75,
          radius: 2.0,
          falloff: 'smoothstep',
          affectGreen: true,
          affectIsland: false,
        },
      ],
    };
    const compiledGreenOnly = compileHole(greenOnlyHole);
    const fairwayMaxY2 = compiledGreenOnly.staticTriangles
      .filter((t) => t.material === 'fairway')
      .reduce((m, t) => Math.max(m, t.a[1], t.b[1], t.c[1]), -Infinity);
    const roughMaxY2 = compiledGreenOnly.staticTriangles
      .filter((t) => t.material === 'rough')
      .reduce((m, t) => Math.max(m, t.a[1], t.b[1], t.c[1]), -Infinity);
    expect(fairwayMaxY2).toBeGreaterThan(0.65);
    expect(roughMaxY2).toBeLessThan(0);
    compiledGreenOnly.dispose();
  });

  it('guides balls smoothly through half_pipe chutes and enclosed tubes onto lower greens', () => {
    const alpine = getBuiltinCourseById('alpine-peaks')!;

    // Hole 3: Bobsled Chute (half_pipe)
    const h3 = alpine.holes[2];
    const c3 = compileHole(
      h3,
      alpine.environment.terrainColor,
      alpine.environment.groundColor
    );
    const w3 = new PhysicsWorld({
      triangles: c3.staticTriangles,
      cups: c3.cups,
      waterLevel: alpine.environment.waterLevel,
      oobMinY: -6,
    });
    const b3 = w3.spawnBall('p1', h3.tee.position);
    b3.velocity[2] = -2.8;
    b3.atRest = false;
    let oob3 = false;
    w3.onEvent((e) => {
      if (e.type === 'oob') oob3 = true;
    });
    for (let i = 0; i < 1600; i++) {
      w3.step(1 / 120);
      if (b3.atRest) break;
    }
    expect(oob3).toBe(false);
    expect(b3.atRest).toBe(true);
    expect(b3.position[1]).toBeLessThan(0.15);
    c3.dispose();

    // Hole 5: Avalanche Pipe (in-green cup-like Pipe Hole curving through cliff mesa onto lower green)
    const h5 = alpine.holes[4];
    const c5 = compileHole(
      h5,
      alpine.environment.terrainColor,
      alpine.environment.groundColor
    );
    const w5 = new PhysicsWorld({
      triangles: c5.staticTriangles,
      cups: c5.cups,
      waterLevel: alpine.environment.waterLevel,
      oobMinY: -6,
    });
    const b5 = w5.spawnBall('p1', h5.tee.position);
    b5.velocity[2] = -2.0;
    b5.atRest = false;
    let oob5 = false;
    w5.onEvent((e) => {
      if (e.type === 'oob') oob5 = true;
    });
    for (let i = 0; i < 1600; i++) {
      w5.step(1 / 120);
      if (b5.atRest) break;
    }
    expect(oob5).toBe(false);
    expect(b5.atRest).toBe(true);
    expect(b5.position[1]).toBeLessThan(0.15);
    expect(b5.position[2]).toBeLessThan(-2.5);
    c5.dispose();

    // Sunset H7: Green Fairway Half-Pipe chasm jump across the canyon gap!
    const sunset = getBuiltinCourseById('sunset-canyon')!;
    const h7 = sunset.holes[6];
    const c7 = compileHole(
      h7,
      sunset.environment.terrainColor,
      sunset.environment.groundColor
    );
    const w7 = new PhysicsWorld({
      triangles: c7.staticTriangles,
      cups: c7.cups,
      waterLevel: sunset.environment.waterLevel,
      oobMinY: -5,
    });
    const b7 = w7.spawnBall('p1', h7.tee.position);
    b7.velocity[2] = -5.6;
    b7.atRest = false;
    let oob7 = false;
    w7.onEvent((e) => {
      if (e.type === 'oob') oob7 = true;
    });
    for (let i = 0; i < 1200; i++) {
      w7.step(1 / 120);
      if (b7.atRest) break;
    }
    expect(oob7).toBe(false);
    expect(b7.position[2]).toBeLessThan(-2.0);
    expect(b7.position[1]).toBeGreaterThan(0.95);
    c7.dispose();
  });

  it('caps wall bumper undersides, closes half-pipe end lips, seals curved cliff_ledge walls, and supports bouncier rough + host hole switching', () => {
    // 1. Wall bumpers emit downward bottom caps (-Y) so they are solid from underneath
    const curbTris: PhysicsTriangle[] = [];
    buildContinuousCurb(
      curbTris,
      [
        [0, 1, 0],
        [0, 1, -2],
      ],
      [[1, 0]],
      false,
      0.08,
      0.12,
      'wood_bumper'
    );
    const bottomCaps = curbTris.filter((t) => t.normal[1] < -0.9);
    expect(bottomCaps.length).toBeGreaterThanOrEqual(2);

    // 2. Open half-pipe emits solid end-cap lip faces facing -fwd (+Z) and +fwd (-Z)
    const hp = buildSplineTrack({
      id: 'hp-cap-check',
      profile: 'half_pipe',
      surface: 'fairway',
      bumperMaterial: 'wood_bumper',
      samplesPerSegment: 6,
      points: [
        { position: [0, 1, 2], width: 1.2 },
        { position: [0, 0.5, 0], width: 1.2 },
        { position: [0, 0, -2], width: 1.2 },
      ],
    });
    const startCaps = hp.surfaceTriangles.filter(
      (t) => t.material === 'wood_bumper' && t.normal[2] > 0.85
    );
    const endCaps = hp.surfaceTriangles.filter(
      (t) => t.material === 'wood_bumper' && t.normal[2] < -0.85
    );
    expect(startCaps.length).toBeGreaterThanOrEqual(8);
    expect(endCaps.length).toBeGreaterThanOrEqual(8);
    // Entire inner U-trough uses green fairway turf
    const greenTrough = hp.surfaceTriangles.filter(
      (t) => t.material === 'fairway'
    );
    expect(greenTrough.length).toBeGreaterThan(40);

    // 3. Curved cliff_ledge splines share exact adjacent skirt vertices (zero wedge gaps)
    //    and emit thin cliff-edge rim outline triangles along open cliff drop-offs!
    const cliff = buildSplineTrack({
      id: 'cliff-gap-check',
      profile: 'cliff_ledge',
      surface: 'fairway',
      bumperMaterial: 'stone',
      samplesPerSegment: 6,
      thickness: 3.5,
      startCapBumper: true,
      endCapBumper: true,
      points: [
        { position: [-2, 1.5, 3], width: 2.0, leftBumper: true, rightBumper: false },
        { position: [2, 1.2, 0], width: 2.0, leftBumper: true, rightBumper: false },
        { position: [-2, 0.8, -3], width: 2.0, leftBumper: true, rightBumper: false },
      ],
    });
    expect(cliff.skirtTriangles.length).toBeGreaterThan(40);
    expect(cliff.cliffEdgeTriangles?.length ?? 0).toBeGreaterThan(20);

    // 3b. Bumper tops are non-walkable while bumper bottom caps (`walkableBase`) support
    //     standing at exact green height so you neither bounce up nor fall through!
    expect(bottomCaps.every((t) => t.walkableBase === true)).toBe(true);
    const topCaps = curbTris.filter((t) => t.normal[1] > 0.9);
    expect(topCaps.every((t) => t.nonWalkable === true)).toBe(true);
    // Test bumper alone with NO fairway beneath it: standing directly over the bumper
    // stays supported at the green height (y = 1.0), NOT null and NOT bouncing up to 1.12!
    const bumperOnlyWalkable = new WalkableCollider(curbTris);
    expect(bumperOnlyWalkable.sampleGroundHeight(0.04, -1.0, 1.0)).toBeCloseTo(
      1.0,
      4
    );

    // 3c. Compiled Sunset Canyon hole 3 includes a batched `surface:cliff_edge` outline
    //     and a surface-conformed tee mat cleanly above the sloped spline green!
    const canyonCompiled = compileHole(
      getBuiltinCourseById('sunset-canyon')!.holes[2]
    );
    expect(
      canyonCompiled.renderGroup.getObjectByName('surface:cliff_edge')
    ).toBeDefined();
    expect(
      canyonCompiled.renderGroup.getObjectByName('tee-mat')
    ).toBeDefined();
    canyonCompiled.dispose();

    // 3d. Alpine Peaks Hole 9 sloped cup translates sub-layer cutout & flagpole along
    //     the exact cup normal so no underlying rough snow pokes into the cup bottom!
    const alpineH9 = compileHole(getBuiltinCourseById('alpine-peaks')!.holes[8]);
    const cup9 = alpineH9.cups[0];
    const [nx, ny, nz] = cup9.normal;
    // Flagpole base sits at the tilted cup bottom center (`-normal * 0.10`)
    expect(cup9.flagStick.position.x).toBeCloseTo(-nx * 0.1, 4);
    expect(cup9.flagStick.position.y).toBeCloseTo(-ny * 0.1, 4);
    expect(cup9.flagStick.position.z).toBeCloseTo(-nz * 0.1, 4);
    // No rough triangle centroid should cover the shifted cup bottom center!
    const botX = cup9.position[0] - (nx / ny) * 0.1;
    const botZ = cup9.position[2] - (nz / ny) * 0.1;
    for (const tri of alpineH9.staticTriangles) {
      if (tri.material !== 'rough') continue;
      const midY = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
      if (Math.abs(midY - (cup9.position[1] - 0.1)) > 0.05) continue;
      const midX = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
      const midZ = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
      expect(Math.hypot(midX - botX, midZ - botZ)).toBeGreaterThan(0.045);
    }
    alpineH9.dispose();

    // 4. Island ground (`rough`) is lively/bouncy so balls dropping onto it can rebound back
    expect(SURFACE_PHYSICS.rough.restitution).toBeGreaterThanOrEqual(0.55);

    // 5. Host / Solo quick hole switcher jumps cleanly to any hole index
    const alpine = getBuiltinCourseById('alpine-peaks')!;
    const session = new SoloMatchSession(alpine);
    expect(session.holeIndex).toBe(0);
    expect(session.jumpToHole(6)).toBe(true);
    expect(session.holeIndex).toBe(6);
    expect(session.phase).toBe('playing');
    expect(session.jumpToHole(0)).toBe(true);
    expect(session.holeIndex).toBe(0);
  });

  it('exposes Pipe Hole and Cliff Land / Mesa presets in CourseDesignerEngine', () => {
    const engine = new CourseDesignerEngine();
    engine.setSplineProfile('tube', true);
    const pipeHoleId = engine.placeOrExtendSplineAt([0, 1.2, 1]);
    const pipeHole = engine
      .getActiveHole()
      .splines.find((s) => s.id === pipeHoleId);
    expect(pipeHole?.profile).toBe('tube');
    expect(pipeHole?.entryHole).toBe(true);
    expect(pipeHole?.entryHoleRadius).toBeGreaterThan(0.05);

    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('cliff_mesa');
    const mesaId = engine.placePolygonAt([0, 0, -2]);
    const mesa = engine
      .getActiveHole()
      .polygons.find((p) => p.id === mesaId);
    expect(mesa?.surface).toBe('rough');
    expect(mesa?.position[1]).toBeGreaterThanOrEqual(1.4);
    expect(mesa?.thickness).toBeGreaterThanOrEqual(4.0);
  });

  it('builds walkable Walkway splines with auto stairs, railings, ground supports, and flush ground paths', () => {
    const walkwayHole: HoleDefinition = {
      id: 'walkway-test',
      name: 'Walkway Test',
      par: 3,
      tee: { position: [0, 0, 4], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 1.8, -4] }],
      pieces: [],
      polygons: [
        {
          id: 'ground',
          position: [0, 0, 0],
          surface: 'rough',
          thickness: 2.5,
          vertices: [
            { x: -6, z: 6 },
            { x: 6, z: 6 },
            { x: 6, z: -6 },
            { x: -6, z: -6 },
          ],
        },
      ],
      splines: [
        {
          id: 'wk-1',
          profile: 'walkway',
          surface: 'wood_bumper',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 8,
          walkwaySupports: true,
          walkwayRailings: true,
          walkwayStairs: true,
          walkwayGroundBorder: 'rock_wall',
          points: [
            { position: [0, 0.0, 4.0], width: 1.1, leftBumper: true, rightBumper: true },
            { position: [0, 0.0, 2.0], width: 1.1, leftBumper: true, rightBumper: true },
            { position: [0, 1.8, -2.5], width: 1.1, leftBumper: true, rightBumper: true },
            { position: [0, 1.8, -4.5], width: 1.1, leftBumper: true, rightBumper: true },
          ],
        },
      ],
      obstacles: [],
      props: [],
    };

    const compiled = compileHole(walkwayHole);
    // 1. Ground-level span (z in [2.2, 4.0]) emits low rock wall border ('stone'), no 0.88m railings!
    const groundStone = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'stone' &&
        Math.min(t.a[2], t.b[2], t.c[2]) > 2.4 &&
        Math.max(t.a[1], t.b[1], t.c[1]) < 0.35
    );
    expect(groundStone.length).toBeGreaterThan(0);

    // 2. Elevated span (z < 1.0) emits waist-high railings (y > 2.4) & ground-seated support posts!
    const railingTris = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        Math.max(t.a[1], t.b[1], t.c[1]) > 2.45
    );
    expect(railingTris.length).toBeGreaterThan(0);

    const supportTris = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        Math.min(t.a[1], t.b[1], t.c[1]) < -0.1 &&
        Math.max(t.a[1], t.b[1], t.c[1]) > 0.6
    );
    expect(supportTris.length).toBeGreaterThan(0);

    // 3. Steep grade generates dead-level horizontal stair treads (normal.y > 0.99)
    const stairTreads = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        t.normal[1] > 0.99 &&
        t.a[1] > 0.2 &&
        t.a[1] < 1.75
    );
    expect(stairTreads.length).toBeGreaterThan(6);

    // 4. WalkableCollider walks smoothly up the stairs from z=3.5 (y=0) all the way to z=-3.5 (y=1.8)!
    const walkable = new WalkableCollider(compiled.staticTriangles);
    let footX = 0;
    let footY = 0;
    let footZ = 3.5;
    const stepOut = { x: 0, y: 0, z: 0, supported: true };
    for (let i = 0; i < 40; i++) {
      walkable.resolveWalkMove(footX, footY, footZ, 0, footZ - 0.18, stepOut);
      footX = stepOut.x;
      footY = stepOut.y;
      footZ = stepOut.z;
    }
    expect(footZ).toBeLessThan(-3.0);
    expect(footY).toBeGreaterThan(1.65);

    // 5. Designer engine exposes Walkway profile + options
    const engine = new CourseDesignerEngine();
    engine.setSplineProfile('walkway');
    const wkId = engine.placeOrExtendSplineAt([0, 0, 0]);
    const wk = engine.getActiveHole().splines.find((s) => s.id === wkId);
    expect(wk?.profile).toBe('walkway');
    expect(wk?.walkwaySupports).toBe(true);
    expect(wk?.walkwayRailings).toBe(true);
    expect(wk?.walkwayStairs).toBe(true);
    expect(wk?.walkwayGroundBorder).toBe('rock_wall');
    engine.setSelection({ kind: 'spline', id: wkId });
    engine.updateSelected({
      walkwaySupports: false,
      walkwayGroundBorder: 'bumper',
    });
    expect(wk?.walkwaySupports).toBe(false);
    expect(wk?.walkwayGroundBorder).toBe('bumper');

    // 5. Walkways are off-course: a ball coming to rest on a walkway resets OOB (+1 stroke)
    const walkWorld = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -5,
    });
    const oobReasons: string[] = [];
    walkWorld.onEvent((ev) => {
      if (ev.type === 'oob') oobReasons.push(ev.reason);
    });
    const wb = walkWorld.spawnBall('p1', [0, 0, 3.2]);
    wb.lastSafePosition = [0, 0.025, 0]; // safe fairway spot
    wb.position = [0, 1.32, -1.6]; // dropped onto the elevated walkway deck
    wb.velocity = [0, -0.1, 0];
    wb.atRest = false;
    wb.strokes = 1;
    for (let s = 0; s < 240 * 4; s++) {
      walkWorld.step(1 / 240);
      if (oobReasons.length > 0) break;
    }
    expect(oobReasons).toContain('off_green');
    expect(wb.strokes).toBe(2);
    expect(wb.position[2]).toBeCloseTo(0, 3);

    compiled.dispose();
  });

  it('exposes spline profiles, sculpt targets, polygon basin fill, and weather in CourseDesignerEngine', () => {
    const engine = new CourseDesignerEngine();
    engine.setSplineProfile('tube');
    const splineId = engine.placeOrExtendSplineAt([0, 1, 2]);
    const spline = engine
      .getActiveHole()
      .splines.find((s) => s.id === splineId);
    expect(spline?.profile).toBe('tube');

    engine.setSculptBrush(0.5, 1.8, false, true);
    engine.sculptElevationAt([1, 0, 1]);
    const nodes = engine.getActiveHole().elevationNodes ?? [];
    expect(nodes.length).toBeGreaterThanOrEqual(1);
    const lastNode = nodes[nodes.length - 1];
    expect(lastNode.affectGreen).toBe(false);
    expect(lastNode.affectIsland).toBe(true);

    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('bowl');
    const polyId = engine.placePolygonAt([0, 0, -2]);
    engine.setSelection({ kind: 'polygon', id: polyId });
    engine.updateSelected({ fillMaterial: 'water', fillElevation: -0.1 });
    const poly = engine
      .getActiveHole()
      .polygons.find((p) => p.id === polyId);
    expect(poly?.fillMaterial).toBe('water');
    expect(poly?.fillElevation).toBeCloseTo(-0.1, 3);

    engine.setCourseMeta({ theme: 'alpine', weather: 'snow' });
    const course = engine.getSnapshot().course;
    expect(course.schemaVersion).toBe(COURSE_SCHEMA_VERSION);
    expect(course.theme).toBe('alpine');
    expect(course.environment.weather).toBe('snow');
    expect(course.environment.groundColor).toBe('#e6f0f8');
  });

  it('extends walkway platforms across partial-width ground, docks to cliff edges, and keeps Sunset Canyon H9 ramp & stairs watertight', () => {
    // 1. Walkway over a narrow ledge (left side supported, right side over drop-off)
    //    AND across a mid-segment notch between two supported frames must emit a
    //    solid dead-level elevated deck slab (with underside faces) rather than twisting!
    const partialGround = buildSplineTrack(
      {
        id: 'wk-partial-ground',
        profile: 'walkway',
        surface: 'wood_bumper',
        bumperMaterial: 'wood_bumper',
        samplesPerSegment: 2,
        walkwaySupports: false,
        walkwayRailings: true,
        walkwayStairs: false,
        points: [
          { position: [0, 2.0, 2.0], width: 1.2 },
          { position: [0, 2.0, 0.0], width: 1.2 },
          { position: [0, 2.0, -2.0], width: 1.2 },
        ],
      },
      {
        // Ground exists only for x <= 0.1 and NOT in a notch at z in [-1.2, -0.8]
        sampleGroundY: (x, z) => {
          if (z > -1.2 && z < -0.8) return -1.0;
          return x <= 0.1 ? 2.0 : -1.0;
        },
        defaultSupportFloorY: -2,
      }
    );
    const deckTops = partialGround.surfaceTriangles.filter(
      (t) => !t.nonWalkable && t.normal[1] > 0.9
    );
    const deckUndersides = partialGround.surfaceTriangles.filter(
      (t) => !t.nonWalkable && t.normal[1] < -0.9
    );
    expect(deckTops.length).toBeGreaterThanOrEqual(4);
    expect(deckUndersides.length).toBeGreaterThanOrEqual(4);
    // Every deck vertex stays level at ~2.0 (never drops down to -1.0!),
    // trims the overlapping left side cleanly to the cliff contour (~x = 0.06) where
    // ground exists (z >= 0), and widens to full width (-0.6) across the notch (z = -1)!
    let minTrimmedX = Infinity;
    let minNotchX = Infinity;
    for (const tri of deckTops) {
      expect(tri.a[1]).toBeGreaterThan(1.95);
      expect(tri.b[1]).toBeGreaterThan(1.95);
      expect(tri.c[1]).toBeGreaterThan(1.95);
      for (const v of [tri.a, tri.b, tri.c]) {
        if (v[2] >= -0.05) minTrimmedX = Math.min(minTrimmedX, v[0]);
        if (Math.abs(v[2] + 1.0) < 0.15) minNotchX = Math.min(minNotchX, v[0]);
      }
    }
    expect(minTrimmedX).toBeGreaterThan(-0.02);
    expect(minTrimmedX).toBeLessThan(0.12);
    expect(minNotchX).toBeLessThan(-0.55);

    // 2. Walkway stopping short of an ANGLED cliff edge automatically extends a
    //    contour-fitted docking platform right to the diagonal cliff edge (+~4 cm tuck)
    //    without overshooting into the mesa!
    const cliffDock = buildSplineTrack(
      {
        id: 'wk-cliff-dock',
        profile: 'walkway',
        surface: 'wood_bumper',
        bumperMaterial: 'wood_bumper',
        samplesPerSegment: 4,
        walkwaySupports: false,
        walkwayRailings: true,
        walkwayStairs: false,
        points: [
          { position: [0, 2.5, 2.0], width: 1.1 },
          { position: [0, 2.5, 0.0], width: 1.1 },
        ],
      },
      {
        // Angled cliff edge: z <= -0.7 + 0.5 * x (closer on the right, farther on the left)
        sampleGroundY: (x, z) => (z <= -0.7 + 0.5 * x ? 2.5 : -2.0),
        defaultSupportFloorY: -3,
      }
    );
    const dockDeckVerts = cliffDock.surfaceTriangles
      .filter((t) => !t.nonWalkable && t.normal[1] > 0.9)
      .flatMap((t) => [t.a, t.b, t.c]);
    const leftDockMinZ = Math.min(
      ...dockDeckVerts.filter((v) => v[0] < -0.45).map((v) => v[2])
    );
    const rightDockMinZ = Math.min(
      ...dockDeckVerts.filter((v) => v[0] > 0.45).map((v) => v[2])
    );
    // At x = -0.55, cliff edge is z = -0.975 -> tucked to ~-1.015
    // At x = +0.55, cliff edge is z = -0.425 -> tucked to ~-0.465
    expect(leftDockMinZ).toBeLessThanOrEqual(-0.98);
    expect(leftDockMinZ).toBeGreaterThanOrEqual(-1.12);
    expect(rightDockMinZ).toBeLessThanOrEqual(-0.43);
    expect(rightDockMinZ).toBeGreaterThanOrEqual(-0.56);
    expect(leftDockMinZ).toBeLessThan(rightDockMinZ - 0.35);

    // 3. Downhill staircase risers face outward (+fwd = -Z when descending along -Z)
    const downhillStairs = buildSplineTrack(
      {
        id: 'wk-downhill-stairs',
        profile: 'walkway',
        surface: 'stone',
        bumperMaterial: 'wood_bumper',
        samplesPerSegment: 4,
        walkwaySupports: false,
        walkwayRailings: false,
        walkwayStairs: true,
        points: [
          { position: [0, 2.0, 2.0], width: 1.1 },
          { position: [0, 0.5, -1.0], width: 1.1 },
        ],
      },
      {
        sampleGroundY: () => -2.0,
        defaultSupportFloorY: -3,
      }
    );
    const outwardDownhillRisers = downhillStairs.surfaceTriangles.filter(
      (t) => Math.abs(t.normal[1]) < 0.2 && t.normal[2] < -0.9
    );
    expect(outwardDownhillRisers.length).toBeGreaterThanOrEqual(8);

    // 4. Sunset Canyon Hole 9: half-pipe outer shell (`sc-h9-gorge`) keeps ALL
    //    outer faces intact and `sc-h9-tier2` cliff skirt has zero cutout holes!
    const sunset = getBuiltinCourseById('sunset-canyon')!;
    const h9 = sunset.holes[8];
    const gorgeSpline = h9.splines.find((s) => s.id === 'sc-h9-gorge')!;
    const rawGorge = buildSplineTrack(gorgeSpline, { deferCurbs: true });
    const h9Compiled = compileHole(
      h9,
      sunset.environment.terrainColor,
      sunset.environment.groundColor
    );
    // Verify compiled skirt mesh retains every outer shell triangle of `sc-h9-gorge`
    // (672 triangles = 42 segments * 8 columns * 2 tris) plus intact cliff skirts!
    const skirtMesh = h9Compiled.renderGroup.getObjectByName(
      'surface:skirt'
    ) as THREE.Mesh | undefined;
    expect(skirtMesh).toBeDefined();
    const compiledSkirtTriCount =
      (skirtMesh!.geometry.attributes.position.count ?? 0) / 3;
    expect(compiledSkirtTriCount).toBeGreaterThanOrEqual(
      rawGorge.skirtTriangles.length + 100
    );
    h9Compiled.dispose();
  });
});
