import {
  compileHole,
  computeCompiledHoleFingerprint,
  diffCompiledHoleFingerprints,
  HoleCompileCache,
} from '../../src/course/compiler.ts';
import type { HoleDefinition } from '../../src/course/schema.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import { PhysicsWorld, type PhysicsEvent } from '../../src/physics/world.ts';
import { WaterEffectsManager } from '../../src/scene/water-effects.ts';

function makeBaseHole(overrides: Partial<HoleDefinition> = {}): HoleDefinition {
  return {
    id: 'test-water-hole',
    name: 'Water Feature Test',
    par: 3,
    oobMinY: -4.0,
    tee: { position: [0, 0, 3.0], yawDeg: 0 },
    cups: [{ id: 'cup-1', position: [0, 0, -3.5] }],
    pieces: [],
    splines: [],
    polygons: [
      {
        id: 'island',
        position: [0, -0.06, 0],
        surface: 'rough',
        thickness: 2.6,
        vertices: [
          { x: -6, z: 6 },
          { x: 6, z: 6 },
          { x: 6, z: -6 },
          { x: -6, z: -6 },
        ],
      },
    ],
    obstacles: [],
    props: [],
    ...overrides,
  };
}

describe('Ponds, Frozen Ponds, Rivers, Waterfalls & Rock Walls', () => {
  it('compiles a recessed Pond and cleanly subtracts overlapping rough island terrain with watertight welded banks', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -5, z: 5 },
            { x: 5, z: 5 },
            { x: 5, z: -5 },
            { x: -5, z: -5 },
          ],
        },
        {
          id: 'pond-1',
          position: [0, -0.1, 0],
          surface: 'water',
          recessionDepth: 0.65,
          bankStyle: 'terrain',
          vertices: [
            { x: -1.6, z: 1.4 },
            { x: 1.6, z: 1.4 },
            { x: 1.6, z: -1.4 },
            { x: -1.6, z: -1.4 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const waterTris = compiled.staticTriangles.filter(
      (t) => t.material === 'water'
    );
    expect(waterTris.length).toBeGreaterThanOrEqual(2);
    // Water surface sits cleanly at pond elevation (-0.1)
    for (const tri of waterTris) {
      expect(tri.a[1]).toBeCloseTo(-0.1, 3);
      expect(tri.waterFlow).toEqual([0, 0, 0]);
    }

    // Exact river-style subtraction removes ALL rough island terrain strictly inside the pond footprint
    const roughInside = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.abs(cx) < 1.55 && Math.abs(cz) < 1.35;
    });
    expect(roughInside.length).toBe(0);

    // Watertight mitered outer bank connects smoothly from pond rim to exact island height (-0.06)
    const bankTris = compiled.staticTriangles.filter(
      (t) => t.material === 'rough' && t.offCourse === true
    );
    expect(bankTris.length).toBeGreaterThanOrEqual(8);
    for (const tri of bankTris) {
      expect(tri.normal[1]).toBeGreaterThan(0);
    }

    compiled.dispose();
  });

  it('builds automatic raised containment rim for elevated ponds', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -5, z: 5 },
            { x: 5, z: 5 },
            { x: 5, z: -5 },
            { x: -5, z: -5 },
          ],
        },
        {
          id: 'elevated-pond',
          position: [0, 0.8, 0],
          surface: 'water',
          recessionDepth: 0.45,
          bankStyle: 'terrain',
          vertices: [
            { x: -1.5, z: 1.5 },
            { x: 1.5, z: 1.5 },
            { x: 1.5, z: -1.5 },
            { x: -1.5, z: -1.5 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    // Raised containment rim sits slightly above water level (0.8 + 0.14 = 0.94)
    const rimTris = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'rough' &&
        t.offCourse === true &&
        Math.max(t.a[1], t.b[1], t.c[1]) > 0.85
    );
    expect(rimTris.length).toBeGreaterThan(0);
    compiled.dispose();
  });

  it('compiles frozen ponds (surface="ice", recessionDepth > 0) as slippery solid ice surfaces without water OOB', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -5, z: 5 },
            { x: 5, z: 5 },
            { x: 5, z: -5 },
            { x: -5, z: -5 },
          ],
        },
        {
          id: 'frozen-pond',
          position: [0, 0.0, 0],
          surface: 'ice',
          recessionDepth: 0.5,
          bankStyle: 'rock_wall',
          vertices: [
            { x: -2.2, z: 2.2 },
            { x: 2.2, z: 2.2 },
            { x: 2.2, z: -2.2 },
            { x: -2.2, z: -2.2 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const iceTris = compiled.staticTriangles.filter((t) => t.material === 'ice');
    expect(iceTris.length).toBeGreaterThanOrEqual(2);
    expect(
      compiled.staticTriangles.filter((t) => t.material === 'water').length
    ).toBe(0);

    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.5,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((ev) => events.push(ev));

    const ball = world.spawnBall('p1', [0, 0, 1.5]);
    world.applyBallImpulse('p1', [0, 0, -1.6], true);
    for (let i = 0; i < 300; i++) {
      world.step(1 / 240);
    }

    // Ball slides cleanly on frozen ice pond and never triggers water OOB or splash
    expect(events.some((e) => e.type === 'water_splash')).toBe(false);
    expect(events.some((e) => e.type === 'oob' && e.reason === 'water')).toBe(
      false
    );
    expect(ball.position[2]).toBeLessThan(0.2);

    compiled.dispose();
  });

  it('carves island lawn beneath sunken negative-elevation putting greens', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -5, z: 5 },
            { x: 5, z: 5 },
            { x: 5, z: -5 },
            { x: -5, z: -5 },
          ],
        },
        {
          id: 'sunken-green',
          position: [0, -0.45, 0],
          surface: 'fairway',
          thickness: 0.25,
          vertices: [
            { x: -1.6, z: 1.6, bumperToNext: true },
            { x: 1.6, z: 1.6, bumperToNext: true },
            { x: 1.6, z: -1.6, bumperToNext: true },
            { x: -1.6, z: -1.6, bumperToNext: true },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const roughInside = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.abs(cx) < 0.7 && Math.abs(cz) < 0.7;
    });
    expect(roughInside.length).toBeGreaterThan(0);
    for (const tri of roughInside) {
      const avgY = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
      expect(avgY).toBeLessThan(-0.46);
    }
    compiled.dispose();
  });

  it('compiles flat canals (still), sloped rivers (high->low flow), waterfalls, and river-pond joins', () => {
    const canalHole = makeBaseHole({
      splines: [
        {
          id: 'flat-canal',
          profile: 'river',
          surface: 'water',
          recessionDepth: 0.45,
          points: [
            { position: [-2, -0.08, 0], width: 1.2 },
            { position: [2, -0.08, 0], width: 1.2 },
          ],
        },
      ],
    });
    const compiledCanal = compileHole(canalHole);
    const canalWater = compiledCanal.staticTriangles.filter(
      (t) => t.material === 'water'
    );
    expect(canalWater.length).toBeGreaterThan(0);
    for (const t of canalWater) {
      expect(t.waterFlow).toEqual([0, 0, 0]);
    }
    expect(compiledCanal.waterfalls.length).toBe(0);
    expect(compiledCanal.waterAudioSources.length).toBe(0);
    compiledCanal.dispose();

    // Sloped river -> steep waterfall -> lower pond
    const waterfallHole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -6, z: 6 },
            { x: 6, z: 6 },
            { x: 6, z: -6 },
            { x: -6, z: -6 },
          ],
        },
        {
          id: 'lower-pond',
          position: [0, -0.1, -3.5],
          surface: 'water',
          recessionDepth: 0.55,
          bankStyle: 'rock_wall',
          vertices: [
            { x: -1.8, z: 1.4 },
            { x: 1.8, z: 1.4 },
            { x: 1.8, z: -1.4 },
            { x: -1.8, z: -1.4 },
          ],
        },
      ],
      splines: [
        {
          id: 'mountain-river',
          profile: 'river',
          surface: 'water',
          recessionDepth: 0.4,
          flowSpeed: 1.1,
          bankStyle: 'rock_wall',
          points: [
            { position: [0, 1.5, 3.0], width: 1.2 },
            { position: [0, 1.35, 1.0], width: 1.2 },
            { position: [0, 1.25, 0.2], width: 1.2 },
            { position: [0, -0.08, -0.4], width: 1.3 },
            { position: [0, -0.1, -2.2], width: 1.3 },
          ],
        },
      ],
    });

    const compiledWf = compileHole(waterfallHole);
    // Flowing segments push in -Z (from higher Z=+3 down to lower Z=-2.2)
    const flowingTris = compiledWf.staticTriangles.filter(
      (t) =>
        t.material === 'water' &&
        t.waterFlow !== undefined &&
        Math.hypot(t.waterFlow[0], t.waterFlow[1], t.waterFlow[2]) > 0.2
    );
    expect(flowingTris.length).toBeGreaterThan(0);
    for (const tri of flowingTris) {
      expect(tri.waterFlow![2]).toBeLessThan(0);
    }

    // Waterfall detected with animated flow path & positional waterfall audio source!
    expect(compiledWf.waterfalls.length).toBeGreaterThanOrEqual(1);
    expect(compiledWf.waterfalls[0].dropHeight).toBeGreaterThan(0.5);
    expect(
      compiledWf.waterAudioSources.some((s) => s.isWaterfall)
    ).toBe(true);
    expect(compiledWf.riverFlowPaths.length).toBeGreaterThanOrEqual(1);
    expect(
      compiledWf.riverFlowPaths[0].points.some((p) => p.isWaterfall)
    ).toBe(true);
    compiledWf.dispose();
  });

  it('propagates continuous river flow across flat stretches when higher/lower points exist along the spline', () => {
    const hole = makeBaseHole({
      splines: [
        {
          id: 'stepped-river',
          profile: 'river',
          surface: 'water',
          recessionDepth: 0.45,
          flowSpeed: 1.0,
          points: [
            // Completely flat upper plateau (y = 1.4)
            { position: [0, 1.4, 4.0], width: 1.3 },
            { position: [0, 1.4, 1.0], width: 1.3 },
            // Waterfall drop down to completely flat lower stretch (y = -0.1)
            { position: [0, -0.1, 0.2], width: 1.3 },
            { position: [0, -0.1, -3.5], width: 1.3 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const waterTris = compiled.staticTriangles.filter(
      (t) => t.material === 'water'
    );
    expect(waterTris.length).toBeGreaterThan(4);
    // EVERY segment — including the flat upper plateau and flat lower outlet — must flow in -Z!
    for (const tri of waterTris) {
      expect(tri.waterFlow).toBeDefined();
      expect(tri.waterFlow![2]).toBeLessThan(-0.3);
    }
    expect(compiled.riverFlowPaths.length).toBe(1);
    expect(compiled.riverFlowPaths[0].totalLength).toBeGreaterThan(6.5);
    compiled.dispose();
  });

  it('compiles putting-green rock walls with boulder size scaling by wall height', () => {
    const lowRockHole = makeBaseHole({
      polygons: [
        {
          id: 'green-low',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.25,
          bumperHeight: 0.14,
          borderStyle: 'rock_wall',
          vertices: [
            { x: -1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: -1.5, bumperToNext: true },
            { x: -1.5, z: -1.5, bumperToNext: true },
          ],
        },
      ],
    });
    const tallRockHole = makeBaseHole({
      polygons: [
        {
          id: 'green-tall',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.25,
          bumperHeight: 0.55,
          borderStyle: 'rock_wall',
          vertices: [
            { x: -1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: -1.5, bumperToNext: true },
            { x: -1.5, z: -1.5, bumperToNext: true },
          ],
        },
      ],
    });

    const lowCompiled = compileHole(lowRockHole);
    const tallCompiled = compileHole(tallRockHole);

    const lowStone = lowCompiled.staticTriangles.filter(
      (t) => t.material === 'stone' && t.nonWalkable === true
    );
    const tallStone = tallCompiled.staticTriangles.filter(
      (t) => t.material === 'stone' && t.nonWalkable === true
    );
    expect(lowStone.length).toBeGreaterThan(20);
    expect(tallStone.length).toBeGreaterThan(10);

    const maxY = (tris: typeof lowStone) =>
      tris.reduce(
        (m, t) => Math.max(m, t.a[1], t.b[1], t.c[1]),
        -Infinity
      );
    expect(maxY(tallStone)).toBeGreaterThan(maxY(lowStone) * 2.5);

    // No wood_bumper rails emitted when borderStyle is rock_wall
    expect(
      lowCompiled.staticTriangles.filter((t) => t.material === 'wood_bumper')
        .length
    ).toBe(0);

    lowCompiled.dispose();
    tallCompiled.dispose();
  });

  it('skims fast shallow balls across water, slows & OOBs slow balls in still water, and carries balls down flowing rivers', () => {
    // 1. Pond flanked by tee fairway (z=+2..+4) and landing fairway (z=-4..-1.8)
    const pondTriangles = [
      // Launch green (z: +1.0 to +3.5)
      {
        a: [-2, 0, 3.5] as [number, number, number],
        b: [2, 0, 3.5] as [number, number, number],
        c: [2, 0, 1.0] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'fairway' as const,
      },
      {
        a: [-2, 0, 3.5] as [number, number, number],
        b: [2, 0, 1.0] as [number, number, number],
        c: [-2, 0, 1.0] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'fairway' as const,
      },
      // Still pond (z: -0.9 to +1.0, 1.9 m wide)
      {
        a: [-2, 0, 1.0] as [number, number, number],
        b: [2, 0, 1.0] as [number, number, number],
        c: [2, 0, -0.9] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'water' as const,
        waterFlow: [0, 0, 0] as [number, number, number],
      },
      {
        a: [-2, 0, 1.0] as [number, number, number],
        b: [2, 0, -0.9] as [number, number, number],
        c: [-2, 0, -0.9] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'water' as const,
        waterFlow: [0, 0, 0] as [number, number, number],
      },
      // Far landing green (z: -4.0 to -0.9)
      {
        a: [-2, 0, -0.9] as [number, number, number],
        b: [2, 0, -0.9] as [number, number, number],
        c: [2, 0, -4.0] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'fairway' as const,
      },
      {
        a: [-2, 0, -0.9] as [number, number, number],
        b: [2, 0, -4.0] as [number, number, number],
        c: [-2, 0, -4.0] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'fairway' as const,
      },
    ];

    // Fast shallow shot -> SKIMS across pond onto far green!
    const skimWorld = new PhysicsWorld({
      triangles: pondTriangles,
      cups: [],
      oobMinY: -3,
      waterLevel: -2,
    });
    const skimEvents: PhysicsEvent[] = [];
    skimWorld.onEvent((ev) => skimEvents.push(ev));
    const fastBall = skimWorld.spawnBall('fast', [0, 0, 1.5]);
    skimWorld.applyBallImpulse('fast', [0, 0, -5.2], true);
    for (let i = 0; i < 600; i++) {
      skimWorld.step(1 / 240);
    }
    expect(
      skimEvents.some((e) => e.type === 'water_splash' && e.skimmed)
    ).toBe(true);
    expect(skimEvents.some((e) => e.type === 'oob')).toBe(false);
    expect(fastBall.position[2]).toBeLessThan(-1.0);

    // Slow shot -> plunges into still pond, visibly sinks below the water surface, then triggers water OOB!
    const slowWorld = new PhysicsWorld({
      triangles: pondTriangles,
      cups: [],
      oobMinY: -3,
      waterLevel: -2,
    });
    const slowEvents: PhysicsEvent[] = [];
    slowWorld.onEvent((ev) => slowEvents.push(ev));
    const slowBall = slowWorld.spawnBall('slow', [0, 0, 1.2]);
    slowWorld.applyBallImpulse('slow', [0, 0, -1.6], true);
    let minWaterY = Infinity;
    for (let i = 0; i < 600; i++) {
      slowWorld.step(1 / 240);
      if (slowBall.sinkingLiquid === 'water' && slowBall.position[1] < minWaterY) {
        minWaterY = slowBall.position[1];
      }
    }
    expect(minWaterY).toBeLessThan(-0.1);
    expect(
      slowEvents.some((e) => e.type === 'water_splash' && !e.skimmed)
    ).toBe(true);
    expect(
      slowEvents.some((e) => e.type === 'oob' && e.reason === 'water')
    ).toBe(true);

    // Flowing river carries ball in current direction without falsely OOBing!
    const riverTriangles = [
      {
        a: [-2, 0, 4] as [number, number, number],
        b: [2, 0, 4] as [number, number, number],
        c: [2, 0, -6] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'water' as const,
        waterFlow: [0, 0, -2.2] as [number, number, number],
      },
      {
        a: [-2, 0, 4] as [number, number, number],
        b: [2, 0, -6] as [number, number, number],
        c: [-2, 0, -6] as [number, number, number],
        normal: [0, 1, 0] as [number, number, number],
        material: 'water' as const,
        waterFlow: [0, 0, -2.2] as [number, number, number],
      },
    ];
    const riverWorld = new PhysicsWorld({
      triangles: riverTriangles,
      cups: [],
      oobMinY: -3,
      waterLevel: -2,
    });
    const riverEvents: PhysicsEvent[] = [];
    riverWorld.onEvent((ev) => riverEvents.push(ev));
    const riverBall = riverWorld.spawnBall('riv', [0, 0, 3.0]);
    riverWorld.applyBallImpulse('riv', [0, 0, -0.3], true);
    for (let i = 0; i < 480; i++) {
      riverWorld.step(1 / 240);
    }
    // Carried downstream ~4 m by the -2.2 m/s river current without immediate OOB
    expect(riverEvents.some((e) => e.type === 'oob')).toBe(false);
    expect(riverBall.position[2]).toBeLessThan(-0.5);
    expect(riverBall.velocity[2]).toBeLessThan(-1.8);

    // Continuing to drift in moving water past 3 seconds triggers automatic water OOB reset
    for (let i = 0; i < 360; i++) {
      riverWorld.step(1 / 240);
    }
    expect(
      riverEvents.some((e) => e.type === 'oob' && e.reason === 'water')
    ).toBe(true);
  });

  it('supports placing and editing ponds, frozen ponds, rivers, and rock-wall borders in CourseDesignerEngine', () => {
    const engine = new CourseDesignerEngine();
    engine.setPolygonDrawOptions({ mode: 'preset' });

    engine.setPolygonPreset('pond');
    const pondId = engine.placePolygonAt([2, 0, 0], true);
    expect(pondId).toBeTruthy();
    engine.updateSelected({ recessionDepth: 0.7, bankStyle: 'rock_wall' });

    engine.setPolygonPreset('frozen_pond');
    const frozenId = engine.placePolygonAt([-2, 0, 0], true);
    expect(frozenId).toBeTruthy();

    engine.setSplineProfile('river');
    const riverId = engine.placeOrExtendSplineAt([0, 0.5, 2], true);
    expect(riverId).toBeTruthy();
    engine.updateSelected({ flowSpeed: 1.5, bankStyle: 'rock_wall' });

    engine.setPolygonPreset('fairway_green');
    const greenId = engine.placePolygonAt([0, 0, -2.5], true);
    expect(greenId).toBeTruthy();
    engine.updateSelected({ borderStyle: 'rock_wall', bumperHeight: 0.35 });

    const compiled = compileHole(engine.getActiveHole());
    expect(compiled.staticTriangles.some((t) => t.material === 'water')).toBe(
      true
    );
    expect(compiled.staticTriangles.some((t) => t.material === 'ice')).toBe(
      true
    );
    expect(compiled.staticTriangles.some((t) => t.material === 'stone')).toBe(
      true
    );
    compiled.dispose();
  });

  it('cuts away cliff mesa & island side walls at a waterfall and never adds land in front of the waterfall', () => {
    const hole = makeBaseHole({
      polygons: [
        // Lower island lawn at y = -0.06
        {
          id: 'lower-island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -6, z: 6 },
            { x: 6, z: 6 },
            { x: 6, z: -6 },
            { x: -6, z: -6 },
          ],
        },
        // Elevated cliff mesa at y = +1.4 whose north cliff edge sits right at z = 0
        {
          id: 'cliff-mesa',
          position: [0, 1.4, 2.5],
          surface: 'rough',
          thickness: 5.6,
          vertices: [
            { x: -3.5, z: 2.5 },
            { x: 3.5, z: 2.5 },
            { x: 3.5, z: -2.5 },
            { x: -3.5, z: -2.5 },
          ],
        },
      ],
      splines: [
        {
          id: 'cliff-waterfall',
          profile: 'river',
          surface: 'water',
          recessionDepth: 0.45,
          flowSpeed: 1.0,
          bankStyle: 'terrain',
          points: [
            { position: [0, 1.38, 3.2], width: 1.4 },
            { position: [0, 1.32, 0.25], width: 1.4 },
            { position: [0, -0.08, -0.45], width: 1.4 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    expect(compiled.waterfalls.length).toBeGreaterThanOrEqual(1);

    // 1. No cliff skirt wall triangles remain blocking the middle of the waterfall face (|x| < 0.35)
    //    between the cliff lip (z = 0) and the flared lower cliff zone in front (z = -1.6)
    const blockingCliffTris = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'stone' && t.material !== 'oob') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cy = (t.a[1] + t.b[1] + t.c[1]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      // Strictly in front of the water curtain & cliff face in the waterfall center
      return (
        Math.abs(cx) < 0.35 &&
        cz < -0.52 &&
        cz > -1.7 &&
        cy > 0.05 &&
        cy < 1.35
      );
    });
    expect(blockingCliffTris.length).toBe(0);

    // 2. Cliff side walls to the left and right of the waterfall (|x| > 1.5) remain intact!
    const sideCliffTris = compiled.staticTriangles.filter((t) => {
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cy = (t.a[1] + t.b[1] + t.c[1]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.abs(cx) > 1.5 && cz < 0.1 && cz > -1.8 && cy > 0.1 && cy < 1.35;
    });
    expect(sideCliffTris.length).toBeGreaterThan(0);

    // 3. Lower island lawn in front of the waterfall (z < -0.55) is NOT raised into a mound/dam!
    const frontLawnTris = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.abs(cx) < 1.5 && cz < -0.55 && cz > -2.5;
    });
    expect(frontLawnTris.length).toBeGreaterThan(0);
    for (const tri of frontLawnTris) {
      expect(Math.max(tri.a[1], tri.b[1], tri.c[1])).toBeLessThanOrEqual(-0.04);
    }

    compiled.dispose();
  });

  it('seals oblique waterfall-cliff corners watertightly with craggy back rock strictly behind the water', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'lower-island',
          position: [-1.5, -0.06, 1],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -6.5, z: 6.2 },
            { x: -7.2, z: 0 },
            { x: -6.5, z: -6.2 },
            { x: 0, z: -7 },
            { x: 6.5, z: -6.2 },
            { x: 7.2, z: 0 },
            { x: 6.5, z: 6.2 },
            { x: 0, z: 7 },
          ],
        },
        {
          id: 'upper-cliff',
          position: [7.25, 1.6, -4.25],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -4.5, z: 4 },
            { x: 4.5, z: 4 },
            { x: 5, z: 0 },
            { x: 4.5, z: -4 },
            { x: -4.5, z: -4 },
            { x: -5, z: 0 },
          ],
        },
      ],
      splines: [
        {
          id: 'cliff-corner-river',
          profile: 'river',
          surface: 'water',
          bumperMaterial: 'stone',
          samplesPerSegment: 14,
          recessionDepth: 0.45,
          flowSpeed: 1,
          bankStyle: 'rock_wall',
          points: [
            { position: [-4.25, -0.225, -2.5], width: 2.65 },
            { position: [-2.25, -0.2, -3], width: 2.35 },
            { position: [1.25, -0.15, -4.75], width: 1.35 },
            { position: [3.0, 1.413, -5.25], width: 1.35 },
            { position: [5.206, 1.385, -6.014], width: 1.35 },
            { position: [8.081, 1.33, -6.889], width: 1.35 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    expect(compiled.waterfalls.length).toBeGreaterThanOrEqual(1);

    // 1. Upper cliff top lawn near corner v5=(2.25, 1.6, -4.25) remains intact right up to
    //    the waterfall chute (not eaten away to +-1.2m by the waterfall!)
    const upperCornerRough = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const minY = Math.min(t.a[1], t.b[1], t.c[1]);
      if (minY < 1.5) return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return cx > 2.1 && cx < 3.4 && cz > -4.35 && cz < -3.6;
    });
    expect(upperCornerRough.length).toBeGreaterThan(0);

    // 2. Inspect skirt mesh to verify craggy cliff face exists behind the waterfall with
    //    varied organic facet normals (not a single flat plane) AND solid cliff enclosure
    //    sealing the right cheek near (x=2.3..2.9, y=0.6..1.5, z=-4.4..-4.1)
    let skirtPosCount = 0;
    let rightCheekTris = 0;
    const backFacetNormals = new Set<string>();
    compiled.renderGroup.traverse((obj) => {
      if (obj.name !== 'surface:skirt' || !('geometry' in obj)) return;
      const geom = (obj as { geometry: { getAttribute: (n: string) => { count: number; getX: (i: number) => number; getY: (i: number) => number; getZ: (i: number) => number } } }).geometry;
      const pos = geom.getAttribute('position');
      skirtPosCount = pos.count;
      for (let i = 0; i < pos.count; i += 3) {
        const ax = pos.getX(i), ay = pos.getY(i), az = pos.getZ(i);
        const bx = pos.getX(i + 1), by = pos.getY(i + 1), bz = pos.getZ(i + 1);
        const cx = pos.getX(i + 2), cy = pos.getY(i + 2), cz = pos.getZ(i + 2);
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const mz = (az + bz + cz) / 3;
        if (mx > 2.2 && mx < 3.1 && my > 0.5 && my < 1.6 && mz > -4.5 && mz < -3.8) {
          rightCheekTris++;
        }
        if (mx > 1.7 && mx < 3.2 && my > 0.05 && my < 1.35 && mz > -5.7 && mz < -4.4) {
          const ux = bx - ax, uy = by - ay, uz = bz - az;
          const vx = cx - ax, vy = cy - ay, vz = cz - az;
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz) || 1;
          backFacetNormals.add(
            `${Math.round((nx / len) * 10)},${Math.round((ny / len) * 10)},${Math.round((nz / len) * 10)}`
          );
        }
      }
    });
    expect(skirtPosCount).toBeGreaterThan(0);
    expect(rightCheekTris).toBeGreaterThan(0);
    // Natural craggy cliff face behind the waterfall has multiple distinct facet orientations
    expect(backFacetNormals.size).toBeGreaterThanOrEqual(4);

    compiled.dispose();
  });

  it('reuses unaffected water/terrain & geometry layers in HoleCompileCache with exact fingerprint parity and tracks recent designer changes', () => {
    const baseHole = makeBaseHole({
      polygons: [
        {
          id: 'lower-island',
          position: [-1.5, -0.06, 1],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -6.5, z: 6.2 },
            { x: -7.2, z: 0 },
            { x: -6.5, z: -6.2 },
            { x: 0, z: -7 },
            { x: 6.5, z: -6.2 },
            { x: 7.2, z: 0 },
            { x: 6.5, z: 6.2 },
            { x: 0, z: 7 },
          ],
        },
        {
          id: 'upper-cliff',
          position: [7.25, 1.6, -4.25],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -4.5, z: 4 },
            { x: 4.5, z: 4 },
            { x: 5, z: 0 },
            { x: 4.5, z: -4 },
            { x: -4.5, z: -4 },
            { x: -5, z: 0 },
          ],
        },
      ],
      pieces: [
        {
          id: 'p-start',
          kind: 'straight',
          position: [-2, 0, 3.5],
          yawDeg: 0,
          length: 3.0,
          width: 1.6,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: true,
        },
      ],
      splines: [
        {
          id: 'riv-wf',
          profile: 'river',
          surface: 'water',
          bumperMaterial: 'stone',
          samplesPerSegment: 10,
          recessionDepth: 0.45,
          flowSpeed: 1,
          bankStyle: 'rock_wall',
          points: [
            { position: [-4.5, -0.2, -2.5], width: 1.4 },
            { position: [1.2, -0.15, -4.7], width: 1.35 },
            { position: [3.0, 1.4, -5.25], width: 1.35 },
            { position: [7.5, 1.38, -6.5], width: 1.35 },
          ],
        },
      ],
      props: [
        {
          id: 'palm-1',
          kind: 'palm_tree',
          position: [-4.5, -0.06, 4.0],
          yawDeg: 20,
          scale: 1,
        },
      ],
    });

    const cache = new HoleCompileCache();
    const initial = compileHole(baseHole, '#7c624c', '#2d8a4e', cache);
    const initialFp = computeCompiledHoleFingerprint(initial);
    expect(initial.cacheStats?.hitTerrainWater).toBe(false);
    initial.dispose();

    const verifyEdit = (
      mutate: (h: HoleDefinition) => void,
      expectedHits: Partial<{
        hitTerrainWater: boolean;
        hitPreObstacle: boolean;
        hitPreCup: boolean;
        hitPostCup: boolean;
      }>
    ) => {
      const next = JSON.parse(JSON.stringify(baseHole)) as HoleDefinition;
      mutate(next);
      const cached = compileHole(next, '#7c624c', '#2d8a4e', cache);
      const cachedFp = computeCompiledHoleFingerprint(cached);
      const stats = cached.cacheStats!;
      cached.dispose();

      const fresh = compileHole(next, '#7c624c', '#2d8a4e');
      const freshFp = computeCompiledHoleFingerprint(fresh);
      fresh.dispose();

      expect(diffCompiledHoleFingerprints(cachedFp, freshFp)).toBeNull();
      for (const [k, v] of Object.entries(expectedHits)) {
        expect(stats[k as keyof typeof stats]).toBe(v);
      }
      // Restore baseHole in cache so subsequent assertions test single-step edits cleanly
      compileHole(baseHole, '#7c624c', '#2d8a4e', cache).dispose();
    };

    // Moving a prop reuses all 3 static geometry tiers!
    verifyEdit((h) => { h.props[0].position[0] += 0.6; }, {
      hitTerrainWater: true,
      hitPreObstacle: true,
      hitPreCup: true,
      hitPostCup: true,
    });

    // Adding a pendulum_blocker (which emits static ball-colliding support posts) reuses terrain/water + pre-obstacle!
    verifyEdit(
      (h) => {
        h.obstacles.push({
          id: 'obs-p',
          kind: 'pendulum_blocker',
          position: [-2, 0.1, 2.5],
          yawDeg: 0,
          speed: 1.2,
        });
      },
      { hitTerrainWater: true, hitPreObstacle: true, hitPreCup: false, hitPostCup: false }
    );

    // Adding a windmill / sliding gate (which emits static pillar colliders) reuses terrain/water + pre-obstacle!
    verifyEdit(
      (h) => {
        h.obstacles.push({
          id: 'obs-w',
          kind: 'rotating_windmill',
          position: [-2, 0.1, 2.5],
          yawDeg: 0,
          speed: 1.2,
        });
      },
      { hitTerrainWater: true, hitPreObstacle: true, hitPreCup: false }
    );

    // Moving a cup reuses terrain/water + pre-obstacle + pre-cup!
    verifyEdit((h) => { h.cups[0].position[0] += 0.35; }, {
      hitTerrainWater: true,
      hitPreObstacle: true,
      hitPreCup: true,
      hitPostCup: false,
    });

    // Editing a track piece away from the river reuses the expensive carved terrain & waterfall layer!
    verifyEdit((h) => { h.pieces[0].position[2] += 0.4; }, {
      hitTerrainWater: true,
      hitPreObstacle: false,
    });

    // Editing the river/waterfall recomputes Layer A and still matches a fresh uncached compile!
    verifyEdit((h) => { h.splines[0].points[2].position[1] += 0.12; }, {
      hitTerrainWater: false,
    });

    // Fingerprint diff detects real differences between distinct hole states
    const modifiedHole = JSON.parse(JSON.stringify(baseHole)) as HoleDefinition;
    modifiedHole.pieces[0].length = 4.5;
    const modCompiled = compileHole(modifiedHole, '#7c624c', '#2d8a4e');
    const modFp = computeCompiledHoleFingerprint(modCompiled);
    modCompiled.dispose();
    const realDiff = diffCompiledHoleFingerprints(initialFp, modFp);
    expect(realDiff).not.toBeNull();
    expect(realDiff!.mismatchedFields.length).toBeGreaterThan(0);

    // CourseDesignerEngine records recent mutation history for Refresh mismatch diagnostics
    const engine = new CourseDesignerEngine();
    engine.placePropAt([1.5, 0, 1.5]);
    const lastChange = engine.getLastChange();
    expect(lastChange).not.toBeNull();
    expect(engine.getRecentChanges().length).toBeGreaterThanOrEqual(1);

    cache.clear();
  });

  it('seals overhanging cliff-top waterfall junctions with upward-facing top rock caps and zero upside-down wing faces', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'lower-island',
          position: [-1.5, -0.06, 1],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -6.5, z: 6.2 },
            { x: -7.2, z: 0 },
            { x: -6.5, z: -6.2 },
            { x: 0, z: -7 },
            { x: 6.5, z: -6.2 },
            { x: 7.2, z: 0 },
            { x: 6.5, z: 6.2 },
            { x: 0, z: 7 },
          ],
        },
        {
          id: 'upper-cliff',
          position: [7.25, 1.6, -4.25],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -4.5, z: 4 },
            { x: 4.5, z: 4 },
            { x: 5, z: 0 },
            { x: 4.5, z: -4 },
            { x: -4.5, z: -4 },
            { x: -5, z: 0 },
          ],
        },
      ],
      splines: [
        {
          id: 'overhanging-terrain-river',
          profile: 'river',
          surface: 'water',
          bumperMaterial: 'stone',
          samplesPerSegment: 14,
          recessionDepth: 0.45,
          flowSpeed: 1,
          bankStyle: 'terrain',
          points: [
            { position: [-4.25, -0.225, -2.5], width: 1.35 },
            { position: [-2.25, -0.2, -3.0], width: 1.35 },
            { position: [0.75, -0.15, -4.25], width: 1.35 },
            { position: [2.0, 1.413, -4.75], width: 1.35 },
            { position: [5.206, 1.385, -6.014], width: 1.35 },
            { position: [8.081, 1.33, -6.889], width: 1.35 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    expect(compiled.waterfalls.length).toBeGreaterThanOrEqual(1);

    // 1. Overhanging cliff-edge riverbanks MUST use cliff-rock skirt geometry, NEVER
    //    slate-blue 'oob' surface triangles!
    const oobSurfaceTris = compiled.staticTriangles.filter(
      (t) => t.material === 'oob'
    );
    expect(oobSurfaceTris.length).toBe(0);

    // 2. Inspect skirt mesh at the waterfall crest & overhanging upper cliff bank:
    //    - Upward-facing top capping faces (ny > 0.4) seal the top of the rock wall to the cliff
    //    - Zero upside-down (ny < -0.5) wing/shoulder triangles exist at the upper crest
    let crestTopCapTris = 0;
    let upsideDownCrestWingTris = 0;
    compiled.renderGroup.traverse((obj) => {
      if (obj.name !== 'surface:skirt' || !('geometry' in obj)) return;
      const geom = (
        obj as {
          geometry: {
            getAttribute: (n: string) => {
              count: number;
              getX: (i: number) => number;
              getY: (i: number) => number;
              getZ: (i: number) => number;
            };
          };
        }
      ).geometry;
      const pos = geom.getAttribute('position');
      for (let i = 0; i < pos.count; i += 3) {
        const ax = pos.getX(i),
          ay = pos.getY(i),
          az = pos.getZ(i);
        const bx = pos.getX(i + 1),
          by = pos.getY(i + 1),
          bz = pos.getZ(i + 1);
        const cx = pos.getX(i + 2),
          cy = pos.getY(i + 2),
          cz = pos.getZ(i + 2);
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const mz = (az + bz + cz) / 3;
        if (mx < 1.3 || mx > 3.6 || mz < -7.2 || mz > -3.0 || my < 1.2) {
          continue;
        }
        const ux = bx - ax,
          uy = by - ay,
          uz = bz - az;
        const vx = cx - ax,
          vy = cy - ay,
          vz = cz - az;
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz) || 1;
        const normY = ny / len;
        if (normY > 0.4) {
          crestTopCapTris++;
        } else if (normY < -0.5) {
          upsideDownCrestWingTris++;
        }
      }
    });
    expect(crestTopCapTris).toBeGreaterThanOrEqual(4);
    expect(upsideDownCrestWingTris).toBe(0);

    // 3. No floating green rough grass vertex extends outside the upper island's western
    //    cliff edge (e.g., at z < -5.8 where the cliff edge is x >= 2.45, no grass lip at y > 1.52!)
    const floatingGrassVerts = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const verts = [t.a, t.b, t.c];
      return verts.some(
        (v) =>
          v[1] > 1.52 &&
          ((v[2] < -5.8 && v[0] < 2.44) || (v[2] >= -5.8 && v[0] < 2.24))
      );
    });
    expect(floatingGrassVerts.length).toBe(0);

    compiled.dispose();
  });

  it('carves octagonal frozen ponds, concave ponds, and angled river-pond mouths cleanly without expensive island remeshing', () => {
    // 1. Octagonal frozen pond on an unsubdivided rough island (repro case)
    const frozenPondHole = makeBaseHole({
      polygons: [
        {
          id: 'h1-iobk-island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -6.5, z: 6.2 },
            { x: -7.2, z: 0 },
            { x: -6.5, z: -6.2 },
            { x: 0, z: -7 },
            { x: 6.5, z: -6.2 },
            { x: 7.2, z: 0 },
            { x: 6.5, z: 6.2 },
            { x: 0, z: 7 },
          ],
        },
        {
          id: 'pg-frozen_pond-wb06',
          position: [0.5, 0, 2.25],
          surface: 'ice',
          recessionDepth: 0.55,
          bankStyle: 'rock_wall',
          thickness: 0.55,
          vertices: [
            { x: -1.45, z: 1.15 },
            { x: 0, z: 1.65 },
            { x: 1.55, z: 1.1 },
            { x: 1.9, z: -0.1 },
            { x: 1.3, z: -1.35 },
            { x: -0.15, z: -1.65 },
            { x: -1.55, z: -1.2 },
            { x: -1.85, z: 0.05 },
          ],
          anchorId: 'h1-iobk-island',
        },
      ],
    });

    const compiledFrozen = compileHole(frozenPondHole);
    const roughTris = compiledFrozen.staticTriangles.filter(
      (t) => t.material === 'rough'
    );
    // Flat rough island is NOT unnecessarily subdivided into ~1400 grid cells!
    expect(roughTris.length).toBeLessThan(200);
    // Zero rough triangles sit inside the frozen pond interior
    const roughInFrozen = roughTris.filter((t) => {
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.hypot(cx - 0.5, cz - 2.25) < 1.35;
    });
    expect(roughInFrozen.length).toBe(0);
    // All pond outer bank triangles face upward and weld at exact island height (-0.06)
    const pondBankTris = roughTris.filter((t) => t.offCourse === true);
    expect(pondBankTris.length).toBe(16);
    for (const tri of pondBankTris) {
      expect(tri.normal[1]).toBeGreaterThan(0.5);
      const minY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
      expect(minY).toBeCloseTo(-0.06, 3);
    }
    compiledFrozen.dispose();

    // 2. Concave L-shaped pond + angled river flowing into a recessed pond
    const combinedHole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -7.5, z: 7 },
            { x: 7.5, z: 7 },
            { x: 7.5, z: -7 },
            { x: -7.5, z: -7 },
          ],
        },
        {
          id: 'pond-recessed',
          position: [-3, -0.18, -0.5],
          surface: 'water',
          recessionDepth: 0.55,
          bankStyle: 'terrain',
          vertices: [
            { x: -1.6, z: 1.4 },
            { x: 1.6, z: 1.4 },
            { x: 1.6, z: -1.4 },
            { x: -1.6, z: -1.4 },
          ],
        },
        {
          id: 'pond-concave',
          position: [3, -0.14, 1.5],
          surface: 'water',
          recessionDepth: 0.55,
          bankStyle: 'rock_wall',
          vertices: [
            { x: -1.8, z: 1.8 },
            { x: 1.8, z: 1.8 },
            { x: 1.8, z: 0.2 },
            { x: 0.1, z: 0.2 },
            { x: 0.1, z: -1.8 },
            { x: -1.8, z: -1.8 },
          ],
        },
      ],
      splines: [
        {
          id: 'angled-river',
          profile: 'river',
          surface: 'water',
          recessionDepth: 0.45,
          flowSpeed: 1,
          bankStyle: 'terrain',
          points: [
            { position: [-5.2, 0.05, -4.8], width: 1.2 },
            { position: [-4.0, -0.15, -3.5], width: 1.25 },
            { position: [-3.0, -0.18, -2.0], width: 1.3 },
          ],
        },
      ],
    });

    const compiledCombined = compileHole(combinedHole);
    // Zero rough bank triangles poke over the water surface of the river-connected pond!
    const bankOverWater = compiledCombined.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return cx > -4.55 && cx < -1.45 && cz > -1.85 && cz < 0.85;
    });
    expect(bankOverWater.length).toBe(0);
    // Zero rough triangles poke inside the concave pond's arms
    const roughInConcave = compiledCombined.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      const inLeftArm = cx > 1.25 && cx < 3.05 && cz > -0.25 && cz < 3.25;
      const inTopArm = cx > 1.25 && cx < 4.75 && cz > 1.75 && cz < 3.25;
      return inLeftArm || inTopArm;
    });
    expect(roughInConcave.length).toBe(0);
    compiledCombined.dispose();
  });

  it('compiles Lava Ponds, Lava Rivers/Lavafalls, and Lava Basin Fills with spitting lava emitters', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -7, z: 7 },
            { x: 7, z: 7 },
            { x: 7, z: -7 },
            { x: -7, z: -7 },
          ],
        },
        {
          id: 'upper-mesa',
          position: [0, 1.8, -5.5],
          surface: 'rough',
          thickness: 2.2,
          vertices: [
            { x: -3.5, z: 2.0 },
            { x: 3.5, z: 2.0 },
            { x: 3.5, z: -2.0 },
            { x: -3.5, z: -2.0 },
          ],
        },
        {
          id: 'lava-pond-1',
          position: [0, -0.1, 0.5],
          surface: 'lava',
          recessionDepth: 0.55,
          bankStyle: 'rock_wall',
          vertices: [
            { x: -2.0, z: 1.5 },
            { x: 2.0, z: 1.5 },
            { x: 2.0, z: -1.5 },
            { x: -2.0, z: -1.5 },
          ],
        },
      ],
      splines: [
        {
          id: 'lava-river-1',
          profile: 'river',
          surface: 'lava',
          recessionDepth: 0.45,
          flowSpeed: 0.9,
          bankStyle: 'rock_wall',
          points: [
            { position: [0, 1.72, -6.2], width: 1.2 },
            { position: [0, 1.65, -3.7], width: 1.25 },
            { position: [0, -0.1, -2.5], width: 1.3 },
            { position: [0, -0.1, -0.9], width: 1.35 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const lavaTris = compiled.staticTriangles.filter(
      (t) => t.material === 'lava'
    );
    expect(lavaTris.length).toBeGreaterThanOrEqual(8);

    // Terrain strictly inside the lava pond footprint is cleanly carved out
    const roughInsidePond = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'rough') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return Math.abs(cx) < 1.85 && cz > -0.85 && cz < 1.85;
    });
    expect(roughInsidePond.length).toBe(0);

    // Lava pond emitter registered with exact area (~4m x 3m = 12 m^2)
    expect(compiled.lavaPonds.length).toBe(1);
    expect(compiled.lavaPonds[0].surfaceY).toBeCloseTo(-0.1, 3);
    expect(compiled.lavaPonds[0].totalArea).toBeCloseTo(12.0, 1);

    // Lava river flow path, lavafall, and volcanic audio sources tagged with material: 'lava'
    expect(compiled.riverFlowPaths.length).toBeGreaterThanOrEqual(1);
    expect(compiled.riverFlowPaths.every((p) => p.material === 'lava')).toBe(
      true
    );
    const maxLavaFlow = Math.max(
      ...compiled.riverFlowPaths[0].points.map((pt) => pt.flowSpeed)
    );
    expect(maxLavaFlow).toBeGreaterThan(0.15);
    expect(maxLavaFlow).toBeLessThanOrEqual(1.56);
    expect(compiled.waterfalls.length).toBeGreaterThanOrEqual(1);
    expect(compiled.waterfalls.every((w) => w.material === 'lava')).toBe(true);
    expect(
      compiled.waterAudioSources.some((a) => a.material === 'lava')
    ).toBe(true);

    // Lava river generates flow-aligned UVs and separate surface:lava_flow mesh for downstream scrolling
    const lavaFlowMesh = compiled.renderGroup.getObjectByName(
      'surface:lava_flow'
    );
    expect(lavaFlowMesh).toBeDefined();
    compiled.updateLava(2.5);

    // WaterEffectsManager emits 3D spitting lava globs from both lava ponds and lava rivers
    const fx = new WaterEffectsManager();
    fx.setWaterfalls(compiled.waterfalls);
    fx.setFlowPaths(compiled.riverFlowPaths);
    fx.setLavaPonds(compiled.lavaPonds);
    let sawActiveGlobs = false;
    for (let i = 0; i < 60; i++) {
      fx.update(0.05);
      const globMesh = fx.group.getObjectByName('lava-spatter-globs') as
        | { visible: boolean; count: number }
        | undefined;
      if (globMesh && globMesh.visible && globMesh.count > 0) {
        sawActiveGlobs = true;
        break;
      }
    }
    expect(sawActiveGlobs).toBe(true);
    fx.dispose();

    // River-only lava (no lava ponds) also emits globs carrying downstream river flow velocity
    const riverOnlyFx = new WaterEffectsManager();
    riverOnlyFx.setFlowPaths(compiled.riverFlowPaths);
    riverOnlyFx.setLavaPonds([]);
    let sawRiverGlobs = false;
    for (let i = 0; i < 60; i++) {
      riverOnlyFx.update(0.05);
      const globMesh = riverOnlyFx.group.getObjectByName('lava-spatter-globs') as
        | { visible: boolean; count: number }
        | undefined;
      if (globMesh && globMesh.visible && globMesh.count > 0) {
        sawRiverGlobs = true;
        break;
      }
    }
    expect(sawRiverGlobs).toBe(true);
    riverOnlyFx.dispose();
    compiled.dispose();

    // Basin fill with fillMaterial: 'lava' also emits lava triangles + lava pond emitter
    const craterHole = makeBaseHole({
      polygons: [
        {
          id: 'crater',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.4,
          subdivisionSpacing: 0.6,
          fillMaterial: 'lava',
          fillElevation: -0.25,
          vertices: [
            { x: -3, z: 3 },
            { x: 3, z: 3 },
            { x: 3, z: -3 },
            { x: -3, z: -3 },
          ],
          elevationNodes: [{ id: 'dip', x: 0, z: 0, deltaY: -0.6, radius: 2.0 }],
        },
      ],
    });
    const compiledCrater = compileHole(craterHole);
    expect(
      compiledCrater.staticTriangles.some((t) => t.material === 'lava')
    ).toBe(true);
    expect(compiledCrater.lavaPonds.length).toBe(1);
    compiledCrater.dispose();
  });

  it('treats lava as an immediate hazard with lava splash (no skimming even at high speed) and supports designer presets', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -6, z: 6 },
            { x: 6, z: 6 },
            { x: 6, z: -6 },
            { x: -6, z: -6 },
          ],
        },
        {
          id: 'fairway-pad',
          position: [0, 0, 2.8],
          surface: 'fairway',
          thickness: 0.25,
          vertices: [
            { x: -1.5, z: 1.2 },
            { x: 1.5, z: 1.2 },
            { x: 1.5, z: -1.0 },
            { x: -1.5, z: -1.0 },
          ],
        },
        {
          id: 'lava-pool',
          position: [0, -0.04, 0],
          surface: 'lava',
          recessionDepth: 0.5,
          bankStyle: 'none',
          vertices: [
            { x: -2.0, z: 1.4 },
            { x: 2.0, z: 1.4 },
            { x: 2.0, z: -1.4 },
            { x: -2.0, z: -1.4 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const events: PhysicsEvent[] = [];
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    world.onEvent((ev) => events.push(ev));
    const ball = world.spawnBall('b1', [0, 0, 2.5]);
    // Strike fast toward lava (> 3.5 m/s would skim across water, but sinks into lava!)
    ball.atRest = false;
    ball.velocity = [0, 0, -4.5];
    ball.strokes = 1;

    let minLavaY = Infinity;
    for (let i = 0; i < 180; i++) {
      world.step(1 / 60);
      if (ball.sinkingLiquid === 'lava' && ball.position[1] < minLavaY) {
        minLavaY = ball.position[1];
      }
      if (events.some((e) => e.type === 'oob')) break;
    }

    // Ball visibly sank below the lava surface (-0.04) but stayed above the solid pond bed (-0.54)!
    expect(minLavaY).toBeLessThan(-0.08);
    expect(minLavaY).toBeGreaterThan(-0.54);
    const lavaSplash = events.find(
      (e) => e.type === 'water_splash' && e.material === 'lava'
    );
    const lavaOob = events.find(
      (e) => e.type === 'oob' && e.reason === 'lava'
    );
    expect(lavaSplash).toBeDefined();
    expect(lavaOob).toBeDefined();
    expect(ball.strokes).toBe(2);
    compiled.dispose();

    // Shallow compiled water pond (waterY = -0.04, recessionDepth = 0.16 -> bedY = -0.20):
    // ball plunges beneath the water surface and rolls ON TOP of the submerged pond floor (never clipping below bedY)!
    const shallowPondHole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.6,
          vertices: [
            { x: -6, z: 6 },
            { x: 6, z: 6 },
            { x: 6, z: -6 },
            { x: -6, z: -6 },
          ],
        },
        {
          id: 'fairway-pad',
          position: [0, 0, 2.8],
          surface: 'fairway',
          thickness: 0.25,
          vertices: [
            { x: -1.5, z: 1.2 },
            { x: 1.5, z: 1.2 },
            { x: 1.5, z: -1.0 },
            { x: -1.5, z: -1.0 },
          ],
        },
        {
          id: 'shallow-water-pond',
          position: [0, -0.04, 0],
          surface: 'water',
          recessionDepth: 0.16,
          bankStyle: 'none',
          vertices: [
            { x: -2.0, z: 1.4 },
            { x: 2.0, z: 1.4 },
            { x: 2.0, z: -1.4 },
            { x: -2.0, z: -1.4 },
          ],
        },
      ],
    });
    const compiledShallow = compileHole(shallowPondHole);
    const shallowEvents: PhysicsEvent[] = [];
    const shallowWorld = new PhysicsWorld({
      triangles: compiledShallow.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    shallowWorld.onEvent((ev) => shallowEvents.push(ev));
    const shallowBall = shallowWorld.spawnBall('b2', [0, 0, 2.2]);
    shallowBall.atRest = false;
    shallowBall.velocity = [0, 0, -1.7];
    shallowBall.strokes = 1;
    let minShallowY = Infinity;
    let touchedBed = false;
    for (let i = 0; i < 300; i++) {
      shallowWorld.step(1 / 60);
      if (shallowBall.sinkingLiquid === 'water') {
        if (shallowBall.position[1] < minShallowY) {
          minShallowY = shallowBall.position[1];
        }
        if (shallowBall.grounded) {
          touchedBed = true;
        }
      }
      if (shallowEvents.some((e) => e.type === 'oob')) break;
    }
    // Sank below the water surface (-0.04) onto the submerged bed (-0.20 + BALL_RADIUS ≈ -0.17865), never clipping beneath!
    expect(minShallowY).toBeLessThan(-0.14);
    expect(minShallowY).toBeGreaterThan(-0.2);
    expect(touchedBed).toBe(true);
    expect(
      shallowEvents.some((e) => e.type === 'oob' && e.reason === 'water')
    ).toBe(true);
    compiledShallow.dispose();

    // Designer presets create Lava Pond and Lava River cleanly
    const designer = new CourseDesignerEngine();
    designer.setPolygonDrawOptions({ mode: 'preset' });
    designer.setPolygonPreset('lava_pond');
    const lavaPondId = designer.placePolygonAt([1, 0, 1], true);
    const placedPond = designer
      .getActiveHole()
      .polygons.find((p) => p.id === lavaPondId);
    expect(placedPond?.surface).toBe('lava');
    expect(placedPond?.bankStyle).toBe('rock_wall');

    designer.setSplineProfile('river', false, false, true);
    const lavaRiverId = designer.placeOrExtendSplineAt([-2, 0.5, -2], true);
    const placedRiver = designer
      .getActiveHole()
      .splines.find((s) => s.id === lavaRiverId);
    expect(placedRiver?.profile).toBe('river');
    expect(placedRiver?.surface).toBe('lava');
    expect(placedRiver?.bankStyle).toBe('rock_wall');
  });
});
