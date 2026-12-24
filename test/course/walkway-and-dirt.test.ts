import { compileHole, HoleCompileCache } from '../../src/course/compiler.ts';
import {
  buildWalkwayConnectorGeometry,
  type WalkwayConnectorPortal,
} from '../../src/course/freeform-geometry.ts';
import { buildModularPiece } from '../../src/course/modular-pieces.ts';
import {
  COURSE_SCHEMA_VERSION,
  validateCourseDefinition,
  type CourseDefinition,
  type HoleDefinition,
  type ModularPieceInstance,
} from '../../src/course/schema.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import {
  CORE_PIECE_PRESETS,
  createPieceFromPreset,
  findBestDragSnapForPiece,
  findNearestShapeEdgeTarget,
  findNearestSocket,
  snapPieceToSocket,
  snapPieceToWall,
  snapSplineStartToSocket,
} from '../../src/designer/piece-palette.ts';
import {
  createDrawnPolygonStart,
  createPolygonAt,
  createSplineAt,
} from '../../src/designer/shape-tools.ts';
import { SURFACE_PHYSICS } from '../../src/physics/constants.ts';
import { PhysicsWorld, type PhysicsEvent } from '../../src/physics/world.ts';

function makeBaseHole(overrides: Partial<HoleDefinition> = {}): HoleDefinition {
  return {
    id: 'h-test',
    name: 'Test Hole',
    par: 3,
    oobMinY: -3,
    tee: { position: [0, 0, 2], yawDeg: 0 },
    cups: [{ id: 'cup-1', position: [0, 0, -2] }],
    pieces: [],
    splines: [],
    polygons: [],
    obstacles: [],
    props: [],
    ...overrides,
  };
}

describe('Cultivated dirt path shapes & rock-wall doorway cutouts', () => {
  it('validates dirt surface in schema and exposes dirt physics properties', () => {
    const course: CourseDefinition = {
      schemaVersion: COURSE_SCHEMA_VERSION,
      id: 'dirt-test',
      name: 'Dirt Test',
      author: 'Agent',
      theme: 'coastal',
      environment: {
        skyTopColor: '#2a90d9',
        skyHorizonColor: '#cdeeff',
        fogColor: '#cdeeff',
        fogNear: 30,
        fogFar: 100,
        sunDirection: [0.5, 0.7, 0.5],
        sunColor: '#ffffff',
        ambientColor: '#99bbdd',
      },
      holes: [
        makeBaseHole({
          polygons: [
            createPolygonAt('island_lawn', [0, -0.06, 0]),
            createPolygonAt('dirt_path', [0, -0.06, 0]),
          ],
        }),
      ],
      updatedAt: 1,
    };

    const res = validateCourseDefinition(course);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(SURFACE_PHYSICS.dirt.rollingFriction).toBeGreaterThan(
      SURFACE_PHYSICS.fairway.rollingFriction
    );
  });

  it('imprints flush dirt shapes with rock walls into rough terrain and cuts only the walkway doorway', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, -0.06, 0],
          surface: 'rough',
          thickness: 2.75,
          vertices: [
            { x: -5, z: 5 },
            { x: 5, z: 5 },
            { x: 5, z: -5 },
            { x: -5, z: -5 },
          ],
        },
        {
          id: 'dirt-plaza',
          position: [0, -0.06, 0],
          surface: 'dirt',
          thickness: 0,
          borderStyle: 'rock_wall',
          bumperMaterial: 'stone',
          bumperHeight: 0.2,
          vertices: [
            { x: -2, z: 2, bumperToNext: true },
            { x: 2, z: 2, bumperToNext: true },
            { x: 2, z: -2, bumperToNext: true },
            { x: -2, z: -2, bumperToNext: true },
          ],
        },
      ],
      splines: [
        {
          id: 'walk-in',
          profile: 'walkway',
          surface: 'wood_bumper',
          bumperMaterial: 'wood_bumper',
          walkwayGroundBorder: 'none',
          points: [
            { position: [3.6, -0.06, 0], width: 1.2, bankDeg: 0 },
            { position: [1.6, -0.06, 0], width: 1.2, bankDeg: 0 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);
    const dirtTris = compiled.staticTriangles.filter(
      (t) => t.material === 'dirt'
    );
    expect(dirtTris.length).toBeGreaterThan(0);
    // All imprinted dirt triangles lie flush at exact island elevation (-0.06)
    for (const t of dirtTris) {
      expect(t.a[1]).toBeCloseTo(-0.06, 3);
      expect(t.b[1]).toBeCloseTo(-0.06, 3);
      expect(t.c[1]).toBeCloseTo(-0.06, 3);
    }

    // Surrounding rock walls on West (x ≈ -2), North (z ≈ -2), South (z ≈ +2) remain intact!
    const stoneTris = compiled.staticTriangles.filter(
      (t) => t.material === 'stone'
    );
    expect(stoneTris.length).toBeGreaterThan(100);
    const westRocks = stoneTris.filter((t) => t.a[0] < -1.8);
    const northRocks = stoneTris.filter((t) => t.a[2] < -1.8);
    const southRocks = stoneTris.filter((t) => t.a[2] > 1.8);
    expect(westRocks.length).toBeGreaterThan(20);
    expect(northRocks.length).toBeGreaterThan(20);
    expect(southRocks.length).toBeGreaterThan(20);

    // The doorway center on the East edge (x ≈ +2, |z| < 0.45) is clear of rock-wall stones
    const blockingEastDoorway = stoneTris.filter(
      (t) =>
        t.a[0] > 1.75 &&
        t.a[0] < 2.35 &&
        Math.abs(t.a[2]) < 0.45 &&
        t.a[1] > -0.02
    );
    expect(blockingEastDoorway.length).toBe(0);
  });

  it('treats resting on a dirt shape as off-course OOB while rolling naturally', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'island',
          position: [0, 0, 0],
          surface: 'rough',
          thickness: 2.0,
          vertices: [
            { x: -4, z: 4 },
            { x: 4, z: 4 },
            { x: 4, z: -4 },
            { x: -4, z: -4 },
          ],
        },
        {
          id: 'dirt-pad',
          position: [0, 0, 0],
          surface: 'dirt',
          thickness: 0,
          vertices: [
            { x: -2, z: 2 },
            { x: 2, z: 2 },
            { x: 2, z: -2 },
            { x: -2, z: -2 },
          ],
        },
      ],
    });
    const compiled = compileHole(hole);
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -3,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));
    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [0.35, 0, 0]);

    let sawDirt = false;
    for (let i = 0; i < 600; i++) {
      world.step(1 / 120);
      if (ball.groundMaterial === 'dirt') sawDirt = true;
      if (events.some((e) => e.type === 'oob')) break;
    }
    expect(sawDirt).toBe(true);
    expect(events.some((e) => e.type === 'oob')).toBe(true);
  });

  it('creates dirt_path preset and drawn polygon with flush dirt and rock_wall defaults', () => {
    const preset = createPolygonAt('dirt_path', [1, -0.06, 2]);
    expect(preset.surface).toBe('dirt');
    expect(preset.thickness).toBe(0);
    expect(preset.borderStyle).toBe('rock_wall');
    expect(preset.vertices.every((v) => v.bumperToNext === true)).toBe(true);

    const drawn = createDrawnPolygonStart('dirt_path', [1, -0.06, 2]);
    expect(drawn.surface).toBe('dirt');
    expect(drawn.thickness).toBe(0);
    expect(drawn.borderStyle).toBe('rock_wall');
    expect(drawn.vertices[0].bumperToNext).toBe(true);
  });
});

describe('Square 4-way walkway_connector piece', () => {
  it('emits 4 outward walkway sockets on north, south, east, and west edges', () => {
    const piece = createPieceFromPreset('walkway_connector', [2, 1.5, -1], 0);
    const built = buildModularPiece(piece, { deferCurbs: true });
    expect(built.sockets).toHaveLength(4);
    const byName = new Map(built.sockets.map((s) => [s.name, s]));
    expect(byName.get('north')?.walkway).toBe(true);
    expect(byName.get('south')?.walkway).toBe(true);
    expect(byName.get('east')?.walkway).toBe(true);
    expect(byName.get('west')?.walkway).toBe(true);
    expect(byName.get('north')?.position[2]).toBeCloseTo(-1 - 0.675, 4);
    expect(byName.get('south')?.position[2]).toBeCloseTo(-1 + 0.675, 4);
    expect(byName.get('east')?.position[0]).toBeCloseTo(2 + 0.675, 4);
    expect(byName.get('west')?.position[0]).toBeCloseTo(2 - 0.675, 4);
  });

  it('auto-opens railings on cliff/terrain and walkway-connected sides for 90-deg, T, and 4-way hubs', () => {
    const basePiece: ModularPieceInstance = {
      id: 'hub-1',
      kind: 'walkway_connector',
      position: [0, 1.6, 0],
      yawDeg: 0,
      width: 1.35,
      surface: 'wood_bumper',
      bumperMaterial: 'wood_bumper',
      walkwaySupports: true,
      walkwayRailings: true,
    };

    // 1. Isolated floating hub -> 0 open sides (all 4 railings closed)
    const isolated = buildWalkwayConnectorGeometry(basePiece);
    expect(isolated.openSides).toEqual([]);
    expect(isolated.surfaceTriangles.every((t) => t.offCourse === true)).toBe(true);
    expect(isolated.surfaceTriangles.some((t) => t.nonWalkable === true)).toBe(true);

    // 2. Cliff on South (z >= +0.675) + Walkway portal on East (x = +0.675) -> 90-degree turn
    const sampleCliffSouth = (_x: number, z: number): number | null =>
      z >= 0.65 ? 1.6 : null;
    const eastPortal: WalkwayConnectorPortal = {
      ownerId: 'sp-east',
      side: 'start',
      position: [0.675, 1.6, 0],
      outDir: [-1, 0],
      width: 1.2,
    };
    const turn90 = buildWalkwayConnectorGeometry(basePiece, {
      sampleGroundY: sampleCliffSouth,
      portals: [eastPortal],
    });
    expect(turn90.openSides.sort()).toEqual(['east', 'south']);

    // 3. T-junction (South cliff + East & West walkways) -> only North closed
    const westPortal: WalkwayConnectorPortal = {
      ownerId: 'sp-west',
      side: 'start',
      position: [-0.675, 1.6, 0],
      outDir: [1, 0],
      width: 1.2,
    };
    const tJunction = buildWalkwayConnectorGeometry(basePiece, {
      sampleGroundY: sampleCliffSouth,
      portals: [eastPortal, westPortal],
    });
    expect(tJunction.openSides.sort()).toEqual(['east', 'south', 'west']);

    // 4. 4-way junction (all 4 sides connected) -> 0 railing triangles!
    const northPortal: WalkwayConnectorPortal = {
      ownerId: 'sp-north',
      side: 'start',
      position: [0, 1.6, -0.675],
      outDir: [0, 1],
      width: 1.2,
    };
    const fourWay = buildWalkwayConnectorGeometry(basePiece, {
      sampleGroundY: sampleCliffSouth,
      portals: [eastPortal, westPortal, northPortal],
    });
    expect(fourWay.openSides.sort()).toEqual(['east', 'north', 'south', 'west']);
    expect(
      fourWay.surfaceTriangles.filter((t) => t.nonWalkable === true).length
    ).toBe(0);

    // 5. Explicit per-side overrides take precedence over auto-detection
    const overridden = buildWalkwayConnectorGeometry(
      { ...basePiece, bumperFront: false, bumperBack: true },
      { sampleGroundY: sampleCliffSouth }
    );
    expect(overridden.openSides).toEqual(['north']);
  });

  it('cuts a doorway in an attached fairway green bumper and matches cached vs fresh compilation', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'green-1',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.28,
          vertices: [
            { x: -2, z: 2, bumperToNext: true },
            { x: 2, z: 2, bumperToNext: true },
            { x: 2, z: -2, bumperToNext: true },
            { x: -2, z: -2, bumperToNext: true },
          ],
        },
      ],
      pieces: [
        {
          id: 'hub-green',
          kind: 'walkway_connector',
          position: [2.675, 0, 0],
          yawDeg: -90,
          width: 1.35,
          surface: 'wood_bumper',
          bumperMaterial: 'wood_bumper',
        },
      ],
    });

    const fresh = compileHole(hole);
    // East edge of fairway green at x = 2, |z| < 0.55 should have its bumper opened (no non-offCourse wood bumper there)
    const blockingGreenCurb = fresh.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        !t.offCourse &&
        t.a[0] > 1.9 &&
        t.a[0] < 2.15 &&
        Math.abs(t.a[2]) < 0.55 &&
        t.a[1] > 0.04
    );
    expect(blockingGreenCurb.length).toBe(0);

    // HoleCompileCache parity check
    const cache = new HoleCompileCache();
    const firstCached = compileHole(hole, '#7c624c', undefined, cache);
    const secondCached = compileHole(hole, '#7c624c', undefined, cache);
    expect(firstCached.staticTriangles.length).toBe(fresh.staticTriangles.length);
    expect(secondCached.staticTriangles.length).toBe(fresh.staticTriangles.length);
  });

  it('snaps walkway connectors to shape edges, other connectors, and walkway splines without polluting golf track snaps', () => {
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'cliff-1',
          position: [0, 1.6, 0],
          surface: 'rough',
          thickness: 4.0,
          vertices: [
            { x: -2, z: 2 },
            { x: 2, z: 2 },
            { x: 2, z: -2 },
            { x: -2, z: -2 },
          ],
        },
      ],
    });

    // 1. Snap first walkway connector onto the borderless East cliff edge (x = +2)
    const edgeHit = findNearestShapeEdgeTarget(hole, [2.15, 0], 0.75, undefined, 1.6);
    expect(edgeHit).not.toBeNull();
    expect(edgeHit!.ownerId).toBe('cliff-1');
    expect(edgeHit!.outDir[0]).toBeCloseTo(1, 3);
    const hub1 = createPieceFromPreset('walkway_connector', [2.15, 1.6, 0], 0);
    snapPieceToWall(hub1, edgeHit!);
    expect(hub1.position[0]).toBeCloseTo(2.675, 3);
    expect(hub1.position[1]).toBeCloseTo(1.6, 3);
    hole.pieces.push(hub1);

    // 2. Golf track socket search ('track') ignores walkway connector sockets
    const trackSnap = findNearestSocket(hole, [2.675, -0.7], 1.0, undefined, 1.6, 0.75, 'track');
    expect(trackSnap).toBeNull();

    // 3. Walkway socket search ('walkway') finds hub1's North socket & snaps a second hub cleanly
    const walkSnap = findNearestSocket(hole, [2.675, -0.7], 1.0, undefined, 1.6, 0.75, 'walkway');
    expect(walkSnap).not.toBeNull();
    const hub2 = createPieceFromPreset('walkway_connector', [2.675, 1.6, -1.3], 0);
    snapPieceToSocket(hub2, walkSnap!, hole);
    expect(hub2.position[0]).toBeCloseTo(2.675, 3);
    expect(hub2.position[2]).toBeCloseTo(-1.35, 3);

    // 4. Walkway spline snaps cleanly onto hub1's socket
    const wsp = createSplineAt([2.675, 1.6, -0.7], 'walkway');
    snapSplineStartToSocket(wsp, walkSnap!, hole);
    expect(wsp.points[0].position[0]).toBeCloseTo(walkSnap!.socket.position[0], 3);
    expect(wsp.points[0].position[2]).toBeCloseTo(walkSnap!.socket.position[2], 3);

    // 5. Drag-snapping a walkway connector snaps to hub1's side socket
    const dragHub = createPieceFromPreset('walkway_connector', [2.7, 1.6, -1.25], 0);
    const dragSnap = findBestDragSnapForPiece(hole, dragHub, new Set([dragHub.id]));
    expect(dragSnap).not.toBeNull();
    expect(dragSnap!.kind).toBe('socket');
  });

  it('exposes Walkway Hub under Paths (place_spline) and supports placing/editing dirt_path shapes in CourseDesignerEngine', () => {
    expect(
      CORE_PIECE_PRESETS.some((p) => p.id === 'walkway_connector')
    ).toBe(false);

    const editor = new CourseDesignerEngine();
    editor.setTool('place_polygon');
    editor.setPolygonDrawOptions({ mode: 'preset' });
    editor.setPolygonPreset('dirt_path');
    const dirtId = editor.placePolygonAt([0, -0.06, 0]);
    const hole = editor.getActiveHole();
    const dirtPoly = hole.polygons.find((p) => p.id === dirtId);
    expect(dirtPoly?.surface).toBe('dirt');
    expect(dirtPoly?.borderStyle).toBe('rock_wall');

    // Select Walkway Hub under Paths (place_spline) and place via placeOrExtendSplineAt
    editor.setSplineProfile('walkway', false, true);
    expect(editor.getSnapshot().tool).toBe('place_spline');
    expect(editor.getSnapshot().splineWalkwayHub).toBe(true);
    const hubId = editor.placeOrExtendSplineAt([1.85, -0.06, 0]);
    const hub = hole.pieces.find((p) => p.id === hubId);
    expect(hub?.kind).toBe('walkway_connector');

    editor.setSelection({ kind: 'piece', id: hubId });
    editor.updateSelected({
      railNorth: 'off',
      railSouth: 'on',
      walkwaySupports: false,
    });
    expect(hub?.bumperFront).toBe(false);
    expect(hub?.bumperBack).toBe(true);
    expect(hub?.walkwaySupports).toBe(false);

    editor.updateSelected({ railNorth: 'auto' });
    expect(hub?.bumperFront).toBeUndefined();
  });

  it('auto-extends connectors onto cliff edges, auto-extends approaching walkways, and cuts back overlapping walkway sections', () => {
    // 1. Cliff-side connector 0.7 m off an East cliff auto-extends onto the cliff
    const cliffHub: ModularPieceInstance = {
      id: 'hub-cliff',
      kind: 'walkway_connector',
      position: [0.4, 1.6, -2.0],
      yawDeg: 0,
      width: 1.35,
      surface: 'wood_bumper',
      bumperMaterial: 'wood_bumper',
    };
    const sampleEastCliff = (x: number, z: number): number | null =>
      x >= 1.8 && Math.abs(z + 2.0) <= 2.4 ? 1.6 : null;
    const builtHub = buildWalkwayConnectorGeometry(cliffHub, {
      sampleGroundY: sampleEastCliff,
    });
    expect(builtHub.openSides).toContain('east');
    expect(builtHub.region.xMax).toBeGreaterThan(0.675 + 0.55);

    // 2. Full compile: approaching walkway auto-extends to meet the extended connector,
    //    and a pass-through walkway overlapping a rotated connector is cut back cleanly
    //    with zero overlapping walkway geometry inside the connector box!
    const hole = makeBaseHole({
      polygons: [
        {
          id: 'cliff',
          position: [4.8, 1.6, -2.0],
          surface: 'rough',
          thickness: 4.0,
          vertices: [
            { x: -3.0, z: 2.4 },
            { x: 2.5, z: 2.4 },
            { x: 2.5, z: -2.4 },
            { x: -3.0, z: -2.4 },
          ],
        },
      ],
      pieces: [
        cliffHub,
        {
          id: 'hub-pass',
          kind: 'walkway_connector',
          position: [0.0, 1.6, 2.5],
          yawDeg: 25,
          width: 1.35,
          surface: 'wood_bumper',
          bumperMaterial: 'wood_bumper',
        },
      ],
      splines: [
        {
          id: 'sp-short-approach',
          profile: 'walkway',
          surface: 'stone',
          bumperMaterial: 'wood_bumper',
          points: [
            { position: [1.45, 1.6, 0.5], width: 1.1, bankDeg: 0 },
            { position: [1.45, 1.6, -0.55], width: 1.1, bankDeg: 0 },
          ],
        },
        {
          id: 'sp-pass-through',
          profile: 'walkway',
          surface: 'sand',
          bumperMaterial: 'wood_bumper',
          points: [
            { position: [-2.8, 1.6, 2.5], width: 1.1, bankDeg: 0 },
            { position: [0.0, 1.6, 2.5], width: 1.1, bankDeg: 0 },
            { position: [2.8, 1.6, 2.5], width: 1.1, bankDeg: 0 },
          ],
        },
      ],
    });

    const compiled = compileHole(hole);

    // Approaching walkway (`stone` deck) auto-extended from z = -0.55 all the way to
    // the auto-extended connector's south face at z = -1.325!
    const approachDeckTris = compiled.staticTriangles.filter(
      (t) => t.material === 'stone' && t.offCourse && t.normal[1] > 0.5
    );
    const minApproachZ = Math.min(
      ...approachDeckTris.flatMap((t) => [t.a[2], t.b[2], t.c[2]])
    );
    expect(minApproachZ).toBeCloseTo(-1.325, 2);

    // Pass-through walkway (`sand` deck) has ZERO deck triangles inside hub-pass's interior!
    const passDeckTris = compiled.staticTriangles.filter(
      (t) => t.material === 'sand' && t.offCourse && t.normal[1] > 0.5
    );
    expect(passDeckTris.length).toBeGreaterThan(4);
    const rad = (25 * Math.PI) / 180;
    const cosY = Math.cos(rad);
    const sinY = Math.sin(rad);
    const interiorPassTris = passDeckTris.filter((t) => {
      const mx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const mz = (t.a[2] + t.b[2] + t.c[2]) / 3 - 2.5;
      const lx = mx * cosY - mz * sinY;
      const lz = mx * sinY + mz * cosY;
      return Math.abs(lx) < 0.62 && Math.abs(lz) < 0.62;
    });
    expect(interiorPassTris.length).toBe(0);

    // And hub-pass ONLY opened its East & West faces, keeping North & South railings intact!
    const passHubOnly = buildWalkwayConnectorGeometry(hole.pieces[1], {
      walkwaySegments: [
        { a: [-2.8, 1.6, 2.5], b: [0.0, 1.6, 2.5], halfW: 0.55 },
        { a: [0.0, 1.6, 2.5], b: [2.8, 1.6, 2.5], halfW: 0.55 },
      ],
    });
    expect(passHubOnly.openSides.sort()).toEqual(['east', 'west']);
  });

  it('keeps perpendicular railings closed and cleanly miters angled walkways snapped to a connector edge', () => {
    // Repro: cliff-edge connector (yawDeg=180, cliff on North z=-0.25) with a 1.35m walkway
    // starting at its South socket (z=+1.10) and heading diagonally South-West (~56 deg)
    const connector: ModularPieceInstance = {
      id: 'wc-angled-repro',
      kind: 'walkway_connector',
      position: [8.5681, 1.6, 0.425],
      yawDeg: 180,
      width: 1.35,
      surface: 'wood_bumper',
      bumperMaterial: 'wood_bumper',
      walkwaySupports: true,
      walkwayRailings: true,
    };

    const hole = makeBaseHole({
      polygons: [
        {
          id: 'cliff-lawn',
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
      pieces: [connector],
      splines: [
        {
          id: 'sp-angled',
          profile: 'walkway',
          surface: 'stone',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 10,
          walkwaySupports: true,
          walkwayRailings: true,
          points: [
            { position: [8.5681, 1.6, 1.1], width: 1.35, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [5.75, 1.6, 3.0], width: 1.35, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [2.25, 1.6, 5.5], width: 1.35, bankDeg: 0, leftBumper: true, rightBumper: true },
          ],
        },
      ],
    });

    // 1. Direct connector check: ONLY local north (world South) and local south (world North cliff)
    //    open — both East and West railings MUST remain CLOSED!
    const dx = 8.5681 - 5.75;
    const dz = 1.1 - 3.0;
    const len = Math.hypot(dx, dz);
    const builtConn = buildWalkwayConnectorGeometry(connector, {
      sampleGroundY: (_x, z) => (z <= -0.25 ? 1.6 : null),
      walkwayEndpointRays: [
        {
          ownerId: 'sp-angled',
          end: 'start',
          position: [8.5681, 1.6, 1.1],
          outDir: [dx / len, dz / len],
          width: 1.35,
        },
      ],
    });
    expect(builtConn.openSides.sort()).toEqual(['north', 'south']);
    expect(builtConn.miterJoins).toHaveLength(1);
    const mj = builtConn.miterJoins[0];
    // Outer (East, x = 9.2431) corner extended south past z = 1.10 to ~1.459;
    // Inner (West, x = 7.8931) corner trimmed north inside z = 1.10 to ~0.741!
    const eastCorner = mj.ptA[0] > mj.ptB[0] ? mj.ptA : mj.ptB;
    const westCorner = mj.ptA[0] < mj.ptB[0] ? mj.ptA : mj.ptB;
    expect(eastCorner[0]).toBeCloseTo(9.2431, 3);
    expect(eastCorner[2]).toBeGreaterThan(1.4);
    expect(westCorner[0]).toBeCloseTo(7.8931, 3);
    expect(westCorner[2]).toBeLessThan(0.8);

    // 2. Compiled hole check: walkway (`stone` deck) meets BOTH exact miter corners
    //    with ZERO triangles protruding north of the miter line into the connector!
    const compiled = compileHole(hole);
    const walkwayDeckTris = compiled.staticTriangles.filter(
      (t) => t.material === 'stone' && t.offCourse && t.normal[1] > 0.5
    );
    expect(walkwayDeckTris.length).toBeGreaterThan(6);
    const hasEastMiterVert = walkwayDeckTris.some((t) =>
      [t.a, t.b, t.c].some(
        (v) =>
          Math.hypot(v[0] - eastCorner[0], v[2] - eastCorner[2]) < 0.01
      )
    );
    const hasWestMiterVert = walkwayDeckTris.some((t) =>
      [t.a, t.b, t.c].some(
        (v) =>
          Math.hypot(v[0] - westCorner[0], v[2] - westCorner[2]) < 0.01
      )
    );
    expect(hasEastMiterVert).toBe(true);
    expect(hasWestMiterVert).toBe(true);

    // Zero walkway deck centroids penetrate behind the connector's miter edge (North side)!
    const edgeDx = westCorner[0] - eastCorner[0];
    const edgeDz = westCorner[2] - eastCorner[2];
    const overlappingWalkwayTris = walkwayDeckTris.filter((t) => {
      const mx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const mz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      // For east->west (-1.35, -0.718), cross < 0 is strictly North (inside the connector)
      const cross = (mx - eastCorner[0]) * edgeDz - (mz - eastCorner[2]) * edgeDx;
      return cross < -0.02;
    });
    expect(overlappingWalkwayTris.length).toBe(0);
  });
});
