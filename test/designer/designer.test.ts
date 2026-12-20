import { describe, expect, it } from '@jest/globals';
import type { StorageLike } from '../../src/core/settings.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { buildAutoJoinedBumpers } from '../../src/course/freeform-geometry.ts';
import { resolveSlidingGateSpec } from '../../src/course/schema.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';
import {
  computeCourseHash,
  createNewCustomCourse,
  deleteSavedCustomCourse,
  listSavedCustomCourses,
  loadSavedCustomCourse,
  parseCourseJson,
  saveCustomCourse,
  serializeCourseJson,
} from '../../src/course/storage.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import { collectHoleSockets } from '../../src/designer/piece-palette.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

describe('Hybrid 3D Course Designer engine, snapping, craft checks & storage', () => {
  it('snaps modular pieces flush to sockets (including exact octagon apothem) and compiles cleanly', () => {
    const storage = createMemoryStorage();
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Socket Test'),
      storage
    );

    const holeBefore = engine.getActiveHole();
    const socketsBefore = collectHoleSockets(holeBefore);
    const exitSocket = socketsBefore.find((s) => s.socket.name === 'exit');
    expect(exitSocket).toBeDefined();

    // Place a ramp_up near the starter piece's exit socket
    engine.setPiecePreset('ramp_up');
    const nearExit: [number, number, number] = [
      exitSocket!.socket.position[0] + 0.12,
      0,
      exitSocket!.socket.position[2] - 0.15,
    ];
    const rampId = engine.placeModularPieceAt(nearExit);
    const ramp = engine.getActiveHole().pieces.find((p) => p.id === rampId);
    expect(ramp).toBeDefined();
    expect(ramp!.position[0]).toBeCloseTo(exitSocket!.socket.position[0], 3);
    expect(ramp!.position[2]).toBeCloseTo(exitSocket!.socket.position[2], 3);

    // Place an octagon green near the ramp's elevated exit socket -> exact apothem & elevation match!
    const rampSockets = collectHoleSockets(engine.getActiveHole()).filter(
      (s) => s.pieceId === rampId && s.socket.name === 'exit'
    );
    expect(rampSockets.length).toBe(1);
    const topSocket = rampSockets[0].socket;

    engine.setPiecePreset('green_octagon');
    const octId = engine.placeModularPieceAt([
      topSocket.position[0] + 0.1,
      topSocket.position[1],
      topSocket.position[2] - 0.1,
    ]);
    const oct = engine.getActiveHole().pieces.find((p) => p.id === octId);
    expect(oct).toBeDefined();
    expect(oct!.position[1]).toBeCloseTo(topSocket.position[1], 3);
    expect(oct!.openEdges).toEqual([1]);

    // Compile the stitched hole and verify zero inverted playable triangles
    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    expect(quality.invertedPlayableTris).toBe(0);
    compiled.dispose();
  });

  it('creates splines, inserts/deletes points, paints flush thickness=0 overlays, and sculpts mounds', () => {
    const storage = createMemoryStorage();
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Creative Test'),
      storage
    );

    // 1. Place spline & extend it by clicking again while selected
    engine.setTool('place_spline');
    const spId = engine.placeOrExtendSplineAt([4, 0, -2]);
    expect(engine.getActiveHole().splines).toHaveLength(1);
    expect(engine.getActiveHole().splines[0].points).toHaveLength(3);

    engine.placeOrExtendSplineAt([5.5, 0.25, -5.5]);
    expect(engine.getActiveHole().splines[0].points).toHaveLength(4);

    // Insert & delete a spline point via selection helpers
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 1 });
    expect(engine.insertSubPointOnSelected()).toBe(true);
    expect(engine.getActiveHole().splines[0].points).toHaveLength(5);
    expect(engine.deleteSelected()).toBe(true);
    expect(engine.getActiveHole().splines[0].points).toHaveLength(4);

    // 2. Place a flush sand overlay -> must enforce thickness: 0 and y + 0.0015!
    engine.setPolygonPreset('sand_overlay');
    const sandId = engine.placePolygonAt([0, 0, -3.5]);
    const sand = engine.getActiveHole().polygons.find((p) => p.id === sandId);
    expect(sand).toBeDefined();
    expect(sand!.surface).toBe('sand');
    expect(sand!.thickness).toBe(0);
    expect(sand!.position[1]).toBeCloseTo(0.0015, 4);

    // 3. Place a fairway polygon & sculpt an elevation mound onto it
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([-5, 0, -2]);
    engine.setSculptBrush(0.35, 1.4);
    expect(engine.sculptElevationAt([-4.8, 0, -2.2])).toBe(true);
    const sculpted = engine.getActiveHole().polygons.find((p) => p.id === polyId);
    expect(sculpted?.elevationNodes?.length).toBe(1);
    expect(sculpted?.elevationNodes?.[0].deltaY).toBeCloseTo(0.35, 3);

    // 4. Place animated windmill obstacle & prop
    const propsBefore = engine.getActiveHole().props.length;
    engine.setObstacleKind('rotating_windmill');
    engine.placeObstacleAt([0, 0, -2.0]);
    engine.setPropKind('palm_tree');
    engine.placePropAt([3.5, 0, 1.0]);
    expect(engine.getActiveHole().obstacles).toHaveLength(1);
    expect(engine.getActiveHole().props).toHaveLength(propsBefore + 1);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    compiled.dispose();
  });

  it('supports full Undo / Redo, multi-hole CRUD, and collaborative remote course application', () => {
    const storage = createMemoryStorage();
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Multi-Hole'),
      storage
    );

    expect(engine.getCourse().holes).toHaveLength(1);
    engine.addHole();
    expect(engine.getCourse().holes).toHaveLength(2);
    expect(engine.getSnapshot().activeHoleIndex).toBe(1);

    engine.duplicateActiveHole();
    expect(engine.getCourse().holes).toHaveLength(3);

    expect(engine.moveActiveHole(-1)).toBe(true);
    expect(engine.getSnapshot().activeHoleIndex).toBe(1);

    expect(engine.deleteActiveHole()).toBe(true);
    expect(engine.getCourse().holes).toHaveLength(2);

    // Undo restores deleted hole; Redo deletes it again
    expect(engine.undo()).toBe(true);
    expect(engine.getCourse().holes).toHaveLength(3);
    expect(engine.redo()).toBe(true);
    expect(engine.getCourse().holes).toHaveLength(2);

    // Applying a remote collaborative revision emits fromRemote=true without looping
    const remoteCourse = createNewCustomCourse('Collab Island', 'Bob');
    let lastFromRemote = false;
    const unsub = engine.subscribe((_, __, fromRemote) => {
      lastFromRemote = fromRemote;
    });
    engine.applyRemoteCourse(remoteCourse, 0, 99, 'Bob');
    expect(lastFromRemote).toBe(true);
    expect(engine.getCourse().name).toBe('Collab Island');
    expect(engine.getSnapshot().revision).toBe(99);
    expect(engine.getSnapshot().lastEditorAlias).toBe('Bob');
    unsub();
  });

  it('detects pinched inverted spline triangles in runQualityCheck()', () => {
    const course = createNewCustomCourse('Pinch Check');
    course.holes[0].splines.push({
      id: 'tight-pinch',
      surface: 'fairway',
      samplesPerSegment: 14,
      points: [
        { position: [0, 0, 2], width: 2.6 },
        { position: [0.4, 0, 0], width: 2.6 },
        { position: [0, 0, -0.3], width: 2.6 },
        { position: [-0.4, 0, 0.2], width: 2.6 },
      ],
    });
    const engine = new CourseDesignerEngine(course, createMemoryStorage());
    const compiled = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    const report = engine.runQualityCheck(compiled);
    expect(report.invertedPlayableTris).toBeGreaterThan(0);
    expect(
      report.warnings.some((w) => w.includes('pinched/inverted turf triangle'))
    ).toBe(true);
    compiled.dispose();
  });

  it('saves, lists, loads, deletes, and exports/imports .puttputt.json custom courses', () => {
    const storage = createMemoryStorage();
    const course = createNewCustomCourse('Sunset Links', 'Flackr');
    course.theme = 'sunset_desert';
    saveCustomCourse(course, storage);

    const list = listSavedCustomCourses(storage);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('Sunset Links');

    const loaded = loadSavedCustomCourse(course.id, storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.name).toBe('Sunset Links');
    expect(computeCourseHash(loaded!)).toBe(computeCourseHash(course));

    // JSON round-trip export & import
    const json = serializeCourseJson(course);
    const parsed = parseCourseJson(json);
    expect(parsed.course).not.toBeNull();
    expect(parsed.course!.name).toBe('Sunset Links');

    // Invalid JSON rejected cleanly
    const bad = parseCourseJson('{"schemaVersion": 99}');
    expect(bad.course).toBeNull();
    expect(bad.errors.length).toBeGreaterThan(0);

    deleteSavedCustomCourse(course.id, storage);
    expect(listSavedCustomCourses(storage)).toHaveLength(0);
  });

  it('deletes entire splines cleanly via deleteSelectedParent and when removing the last 2-point segment', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Spline Delete Test'),
      createMemoryStorage()
    );
    engine.setSnapOptions(0.25, false);
    engine.setTool('place_spline');
    const spId = engine.placeOrExtendSplineAt([4, 0, -2]);
    expect(engine.getActiveHole().splines).toHaveLength(1);
    expect(engine.getActiveHole().splines[0].points).toHaveLength(3);

    // Deleting via deleteSelectedParent removes the whole spline even when a spline_point is selected
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 1 });
    expect(engine.deleteSelectedParent()).toBe(true);
    expect(engine.getActiveHole().splines).toHaveLength(0);

    // Undo restores it; deleting down from 3 -> 2 -> 0 via deleteSelected also removes the whole spline!
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().splines).toHaveLength(1);
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 2 });
    expect(engine.deleteSelected()).toBe(true); // 3 -> 2 points
    expect(engine.getActiveHole().splines[0].points).toHaveLength(2);
    expect(engine.deleteSelected()).toBe(true); // 2 -> spline deleted!
    expect(engine.getActiveHole().splines).toHaveLength(0);
  });

  it('snaps splines to straightaways (and pieces to splines) while auto-removing walls between them', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Spline Join Test'),
      createMemoryStorage()
    );
    // Starter hole has 1 straightaway piece with bumperFront = true
    const straight = engine.getActiveHole().pieces[0];
    expect(straight.bumperFront).toBe(true);

    const exitSock = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === straight.id && s.socket.name === 'exit'
    );
    expect(exitSock).toBeDefined();

    // Place a spline near the straightaway's exit socket -> snaps flush & opens BOTH walls!
    engine.setTool('place_spline');
    const spId = engine.placeOrExtendSplineAt([
      exitSock!.socket.position[0] + 0.15,
      0,
      exitSock!.socket.position[2] - 0.15,
    ]);
    const updatedStraight = engine.getActiveHole().pieces[0];
    const spline = engine.getActiveHole().splines.find((s) => s.id === spId)!;
    expect(updatedStraight.bumperFront).toBe(false);
    expect(spline.startCapBumper).toBe(false);
    expect(spline.points[0].position[0]).toBeCloseTo(
      exitSock!.socket.position[0],
      3
    );
    expect(spline.points[0].position[2]).toBeCloseTo(
      exitSock!.socket.position[2],
      3
    );

    // Now snap a straight modular piece onto the spline's exit socket -> opens spline.endCapBumper!
    const splineExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.sourceKind === 'spline' && s.pieceId === spId && s.socket.name === 'exit'
    );
    expect(splineExit).toBeDefined();
    engine.setPiecePreset('straight');
    const nextPieceId = engine.placeModularPieceAt([
      splineExit!.socket.position[0] + 0.1,
      0,
      splineExit!.socket.position[2] - 0.1,
    ]);
    const nextPiece = engine.getActiveHole().pieces.find((p) => p.id === nextPieceId)!;
    expect(spline.endCapBumper).toBe(false);
    expect(nextPiece.bumperBack).toBe(false);

    // Toggle all spline walls off in one click
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 1 });
    engine.updateSelected({ allRails: false });
    expect(spline.points.every((p) => p.leftBumper === false && p.rightBumper === false)).toBe(
      true
    );

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(engine.runQualityCheck(compiled).valid).toBe(true);
    compiled.dispose();
  });

  it('creates line and spline bumper walls that auto-join regardless of drawing direction', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Bumper Auto-Join Test'),
      createMemoryStorage()
    );

    // Draw a line bumper wall and extend it
    engine.setBumperKind('line');
    const b1 = engine.placeOrExtendBumperAt([0, 0, 0]);
    engine.placeOrExtendBumperAt([2.0, 0, -1.5]);
    expect(engine.getActiveHole().bumpers).toHaveLength(1);
    const wall1 = engine.getActiveHole().bumpers![0];
    expect(wall1.points).toHaveLength(3);

    // Start a separate curved spline bumper near wall1's end -> snaps & auto-joins into 1 continuous chain!
    engine.setSelection(null);
    engine.setBumperKind('spline');
    const endPt = wall1.points[wall1.points.length - 1];
    const b2 = engine.placeOrExtendBumperAt([endPt[0] + 0.12, 0, endPt[2] - 0.1]);
    expect(engine.getActiveHole().bumpers).toHaveLength(2);
    const wall2 = engine.getActiveHole().bumpers!.find((b) => b.id === b2)!;
    expect(wall2.points[0][0]).toBeCloseTo(endPt[0], 3);
    expect(wall2.points[0][2]).toBeCloseTo(endPt[2], 3);

    // Verify compiler auto-joins both bumper paths (line + spline) into 1 unified mitered chain!
    const tris: import('../../src/core/types.ts').PhysicsTriangle[] = [];
    const { joinedChainCount } = buildAutoJoinedBumpers(
      tris,
      engine.getActiveHole().bumpers!
    );
    expect(joinedChainCount).toBe(1);
    expect(tris.length).toBeGreaterThan(20);

    // Also verify deleting a bumper wall works cleanly via deleteSelectedParent
    engine.setSelection({ kind: 'bumper_point', id: b1, subIndex: 0 });
    expect(engine.deleteSelectedParent()).toBe(true);
    expect(engine.getActiveHole().bumpers).toHaveLength(1);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(engine.runQualityCheck(compiled).valid).toBe(true);
    compiled.dispose();
  });

  it('resolves angled spline joins cleanly (extends outside ground/wall & trims inside wall)', () => {
    const course = createNewCustomCourse('Angled Spline Miter');
    const hole = course.holes[0];
    // Starter straightaway runs from z = +3.2 to z = -3.2 along -Z (width 2.0, bumperFront opened)
    hole.pieces[0].bumperFront = false;

    // Connect a spline right at (0, 0, -3.2) heading ~45 deg right (+X, -Z)
    hole.splines.push({
      id: 'angled-sp',
      surface: 'fairway',
      bumperMaterial: 'wood_bumper',
      samplesPerSegment: 10,
      startCapBumper: false,
      endCapBumper: true,
      points: [
        { position: [0, 0, -3.2], width: 2.0, leftBumper: true, rightBumper: true },
        { position: [2.2, 0, -5.4], width: 2.0, leftBumper: true, rightBumper: true },
        { position: [4.4, 0, -7.6], width: 2.0, leftBumper: true, rightBumper: true },
      ],
    });

    const compiled = compileHole(hole, course.environment.terrainColor);
    const engine = new CourseDesignerEngine(course, createMemoryStorage());
    const q = engine.runQualityCheck(compiled);
    expect(q.valid).toBe(true);
    expect(q.invertedPlayableTris).toBe(0);

    // Roll a ball straight from straightaway through the 45-degree inner-corner side -> ZERO wall bounce!
    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: -4,
      waterLevel: -2.2,
    });
    let bounces = 0;
    physics.onEvent((ev) => {
      if (ev.type === 'bounce') bounces++;
    });
    const ball = physics.spawnBall('b1', [0.55, 0, -2.1]);
    ball.velocity = [1.0, 0, -2.2];
    ball.atRest = false;
    for (let i = 0; i < 480; i++) {
      physics.step(1 / 240);
    }
    expect(bounces).toBe(0);
    expect(ball.position[2]).toBeLessThan(-4.1);
    expect(ball.position[0]).toBeGreaterThan(1.3);
    compiled.dispose();
  });

  it('connects a branch segment to ANY point along another segment wall and opens a seamless doorway', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Side Wall Branch'),
      createMemoryStorage()
    );
    // Starter straightaway is at x = 0, z in [-3, +3], right wall along x = +1.0!
    // Click near the middle of its right wall (x = 1.15, z = 0) with a Straight piece -> snaps to wall!
    engine.setPiecePreset('straight');
    const branchId = engine.placeModularPieceAt([1.15, 0, 0]);
    const branch = engine.getActiveHole().pieces.find((p) => p.id === branchId)!;
    expect(branch.position[0]).toBeCloseTo(1.0, 2);
    expect(branch.position[2]).toBeCloseTo(0.0, 2);
    expect(branch.bumperBack).toBe(false);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(engine.runQualityCheck(compiled).valid).toBe(true);

    // Roll a ball laterally from the starter straightaway straight through the opened wall doorway onto the branch!
    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: -4,
      waterLevel: -2.2,
    });
    const ball = physics.spawnBall('b1', [0.0, 0, 0.0]);
    ball.velocity = [2.2, 0, 0.0];
    ball.atRest = false;
    for (let i = 0; i < 360; i++) {
      physics.step(1 / 240);
    }
    // Ball rolled cleanly right through x = +1.0 (where the wall used to be!) well into the branch!
    expect(ball.position[0]).toBeGreaterThan(1.8);
    expect(Math.abs(ball.position[2])).toBeLessThan(0.25);
    compiled.dispose();
  });

  it('supports two-point sliding gates with adjustable gate proportion', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Two-Point Gate'),
      createMemoryStorage()
    );
    engine.setSnapOptions(0, false);
    engine.setObstacleKind('sliding_gate');
    const gateId = engine.placeObstacleAt([0, 0, -1]);
    const gate = engine.getActiveHole().obstacles.find((o) => o.id === gateId)!;
    expect(gate.pointA).toBeDefined();
    expect(gate.pointB).toBeDefined();

    // Drag Post A & Post B to span diagonally from (-1.2, 0, -2) to (1.6, 0, -1)
    engine.setSelection({ kind: 'obstacle_point', id: gateId, subIndex: 0 });
    engine.moveSelectedTo([-1.2, 0, -2]);
    engine.setSelection({ kind: 'obstacle_point', id: gateId, subIndex: 1 });
    engine.moveSelectedTo([1.6, 0, -1]);
    engine.updateSelected({ gateRatio: 0.65 });

    const spec = resolveSlidingGateSpec(gate);
    const expectedSpan = Math.hypot(2.8, 1.0);
    expect(spec.span).toBeCloseTo(expectedSpan, 2);
    expect(spec.center[0]).toBeCloseTo(0.2, 2);
    expect(spec.center[2]).toBeCloseTo(-1.5, 2);
    expect(spec.bladeWidth).toBeCloseTo((expectedSpan - 0.1) * 0.65, 2);
    expect(spec.amplitude).toBeCloseTo(
      ((expectedSpan - 0.1) - spec.bladeWidth) * 0.5,
      2
    );
  });

  it('creates curved ramps with elevated exit sockets and compiles cleanly', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Curved Ramp'),
      createMemoryStorage()
    );
    const straightExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.socket.name === 'exit'
    )!;
    engine.setPiecePreset('curve_ramp_up');
    const crId = engine.placeModularPieceAt([
      straightExit.socket.position[0] + 0.1,
      0,
      straightExit.socket.position[2] - 0.1,
    ]);
    const crExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === crId && s.socket.name === 'exit'
    )!;
    expect(crExit.socket.position[1]).toBeCloseTo(0.45, 3);

    // Snap an octagon green onto the top of the curved ramp -> lands flush at y = 0.45!
    engine.setPiecePreset('green_octagon');
    const greenId = engine.placeModularPieceAt([
      crExit.socket.position[0] + 0.1,
      0.45,
      crExit.socket.position[2],
    ]);
    const green = engine.getActiveHole().pieces.find((p) => p.id === greenId)!;
    expect(green.position[1]).toBeCloseTo(0.45, 3);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    expect(quality.invertedPlayableTris).toBe(0);
    compiled.dispose();
  });

  it('height-matches floor & bumpers and cuts off protruding skirts when a raised angled spline joins a straight wall', () => {
    const course = createNewCustomCourse('Raised Angled Wall Join');
    const hole = course.holes[0];
    // Flat straightaway: x in [-1, +1], z in [-3.2, +3.2], y = 0 (right wall along x = +1.0)
    // Attach a RAISED angled spline right onto x = +1.0, z = 0 climbing to y = +0.55 at 45 deg!
    hole.splines.push({
      id: 'raised-angled-branch',
      surface: 'fairway',
      bumperMaterial: 'wood_bumper',
      samplesPerSegment: 12,
      startCapBumper: false,
      endCapBumper: true,
      points: [
        { position: [1.0, 0.14, 0.0], width: 1.9, leftBumper: true, rightBumper: true },
        { position: [3.2, 0.48, -2.0], width: 1.9, leftBumper: true, rightBumper: true },
        { position: [5.4, 0.65, -3.5], width: 1.9, leftBumper: true, rightBumper: true },
      ],
    });

    const compiled = compileHole(hole, course.environment.terrainColor);
    const engine = new CourseDesignerEngine(course, createMemoryStorage());
    const q = engine.runQualityCheck(compiled);
    expect(q.valid).toBe(true);
    expect(q.invertedPlayableTris).toBe(0);

    // 1. Verify NO skirt triangle protrudes inside the straightaway interior (x in [-0.9, +0.95], z in [-2.8, +2.8])!
    const skirtMesh = compiled.renderGroup.getObjectByName('surface:skirt') as
      | { geometry?: { attributes?: { position?: { array: Float32Array; count: number } } } }
      | undefined;
    expect(skirtMesh).toBeDefined();
    const posArr = skirtMesh!.geometry!.attributes!.position!.array;
    const triCount = Math.floor(posArr.length / 9);
    let intrudingSkirtTris = 0;
    for (let i = 0; i < triCount; i++) {
      const cx = (posArr[i * 9] + posArr[i * 9 + 3] + posArr[i * 9 + 6]) / 3;
      const cz = (posArr[i * 9 + 2] + posArr[i * 9 + 5] + posArr[i * 9 + 8]) / 3;
      if (cx > -0.92 && cx < 0.94 && cz > -2.8 && cz < 2.8) {
        intrudingSkirtTris++;
      }
    }
    expect(intrudingSkirtTris).toBe(0);

    // 2. Roll a ball from the flat straightaway through the doorway up the raised angled spline -> ZERO wall bounce & climbs smoothly!
    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: -4,
      waterLevel: -2.2,
    });
    let wallBounces = 0;
    physics.onEvent((ev) => {
      if (
        ev.type === 'bounce' &&
        (ev.material === 'wood_bumper' || ev.material === 'stone')
      ) {
        wallBounces++;
      }
    });
    const ball = physics.spawnBall('b1', [0.0, 0, 0.8]);
    ball.velocity = [3.2, 0, -2.9];
    ball.atRest = false;
    let maxX = ball.position[0];
    let maxY = ball.position[1];
    for (let i = 0; i < 420; i++) {
      physics.step(1 / 240);
      if (ball.position[0] > maxX) maxX = ball.position[0];
      if (ball.position[1] > maxY) maxY = ball.position[1];
    }
    expect(wallBounces).toBe(0);
    expect(maxX).toBeGreaterThan(2.0);
    expect(maxY).toBeGreaterThan(0.18);
    compiled.dispose();
  });
});
