import { describe, expect, it } from '@jest/globals';
import * as THREE from 'three';
import type { StorageLike } from '../../src/core/settings.ts';
import {
  compileHole,
  samplePlayableSurfaceHeight,
} from '../../src/course/compiler.ts';
import {
  buildAutoJoinedBumpers,
  buildPolygonSurface,
  samplePolygonPerimeter,
  samplePolygonSurfaceLocalY,
  triangulatePolygonXZ,
} from '../../src/course/freeform-geometry.ts';
import {
  resolveFeaturedHoleIndex,
  resolveHoleViewpoint,
  resolvePolygonEdgeWallHeight,
  resolveSlidingGateSpec,
  validateCourseDefinition,
  viewpointFromPositionAndTarget,
} from '../../src/course/schema.ts';
import {
  eulerYXZMatrix3,
  getSolidWorldCorners,
  surfaceNormalToPitchRollDeg,
} from '../../src/course/solid-geometry.ts';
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
import { DesignerGizmos } from '../../src/designer/gizmos.ts';
import {
  collectHoleSockets,
  findNearestSocket,
  findNearestWallTarget,
} from '../../src/designer/piece-palette.ts';
import {
  getPolygonHandlePosition,
  getSplineHandlePosition,
} from '../../src/designer/motion-tools.ts';
import {
  describeHoleSelection,
  findNearestShapeVertexSnapTarget,
  listGroupMemberEntries,
  listHoleSceneObjects,
  pickHoleObjectAt,
} from '../../src/designer/shape-tools.ts';
import { isSelectionLocked } from '../../src/designer/grouping.ts';
import { AppStore } from '../../src/ui/store.ts';
import {
  attachDesignerEvents,
  renderDesignerStudioHtml,
} from '../../src/ui/designer-ui.ts';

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

    // 2. Stamp a flush sand overlay -> must enforce thickness: 0 and y + 0.0015!
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('sand_overlay');
    const sandId = engine.placePolygonAt([0, 0, -3.5]);
    const sand = engine.getActiveHole().polygons.find((p) => p.id === sandId);
    expect(sand).toBeDefined();
    expect(sand!.surface).toBe('sand');
    expect(sand!.thickness).toBe(0);
    // Flush overlays sit at exact 0.000m (imprinted directly into the fairway mesh!)
    expect(sand!.position[1]).toBeCloseTo(0, 4);

    // 3. Place a fairway polygon & sculpt an elevation mound cleanly via hole-wide sculpt
    engine.setPolygonPreset('fairway_green');
    engine.placePolygonAt([-5, 0, -2]);
    engine.setSculptBrush(0.35, 1.4);
    expect(engine.sculptElevationAt([-4.8, 0, -2.2])).toBe(true);
    expect(engine.getActiveHole().elevationNodes?.length).toBe(1);
    expect(engine.getActiveHole().elevationNodes?.[0].deltaY).toBeCloseTo(
      0.35,
      3
    );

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
    const pinchIssue = report.issues.find((i) => i.kind === 'pinched_turf');
    expect(pinchIssue).toBeDefined();
    expect(pinchIssue!.canFix).toBe(true);
    expect(pinchIssue!.position).toBeDefined();
    expect(pinchIssue!.highlightTriangles?.length).toBeGreaterThan(0);
    expect(pinchIssue!.selection?.kind).toBe('spline_point');
    expect(pinchIssue!.selection?.id).toBe('tight-pinch');
    compiled.dispose();

    // Auto-fix widens the tight bend in a single undoable step
    const beforePts = JSON.stringify(engine.getActiveHole().splines[0].points);
    const fixRes = engine.fixQualityIssue(pinchIssue!);
    expect(fixRes.fixed).toBe(true);
    expect(engine.getSnapshot().canUndo).toBe(true);

    const compiledFixed = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    const fixedReport = engine.runQualityCheck(compiledFixed);
    expect(fixedReport.invertedPlayableTris).toBe(0);
    expect(fixedReport.issues.filter((i) => i.kind === 'pinched_turf')).toHaveLength(0);
    compiledFixed.dispose();

    // Undo restores the exact original spline control points
    expect(engine.undo()).toBe(true);
    expect(JSON.stringify(engine.getActiveHole().splines[0].points)).toBe(beforePts);
  });

  it('locates and undoably fixes self-intersecting polygons and schema errors', () => {
    const course = createNewCustomCourse('Polygon & Schema AutoFix');
    // Self-intersecting bowtie fairway polygon -> inverted turf triangles
    course.holes[0].polygons.push({
      id: 'bowtie-green',
      position: [4, 0, -2],
      surface: 'fairway',
      thickness: 0.25,
      vertices: [
        { x: -1.5, z: 1.5 },
        { x: 1.5, z: -1.5 },
        { x: 1.5, z: 1.5 },
        { x: -1.5, z: -1.5 },
      ],
    });
    // Out-of-range par & piece skew
    course.holes[0].par = 25;
    course.holes[0].pieces.push({
      id: 'bad-skew-piece',
      kind: 'straight',
      position: [-4, 0, 0],
      yawDeg: 0,
      length: 3,
      width: 1.8,
      skew: 99,
    });

    const engine = new CourseDesignerEngine(course, createMemoryStorage());
    const compiled = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    const report = engine.runQualityCheck(compiled);
    compiled.dispose();

    const polyIssue = report.issues.find(
      (i) => i.kind === 'pinched_turf' && i.entityId === 'bowtie-green'
    );
    expect(polyIssue).toBeDefined();
    expect(polyIssue!.selection?.kind).toBe('polygon_vertex');
    expect(polyIssue!.canFix).toBe(true);

    const parIssue = report.issues.find((i) => i.kind === 'invalid_par');
    expect(parIssue).toBeDefined();
    const pieceIssue = report.issues.find(
      (i) => i.kind === 'invalid_piece_param' && i.entityId === 'bad-skew-piece'
    );
    expect(pieceIssue).toBeDefined();

    // Fix polygon pinch -> bowtie-green issue resolves immediately
    expect(engine.fixQualityIssue(polyIssue!).fixed).toBe(true);
    const compiledPolyFixed = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    expect(
      engine
        .runQualityCheck(compiledPolyFixed)
        .issues.some((i) => i.entityId === 'bowtie-green')
    ).toBe(false);
    compiledPolyFixed.dispose();

    // Fix schema errors -> course becomes valid
    expect(engine.fixQualityIssue(parIssue!).fixed).toBe(true);
    expect(engine.fixQualityIssue(pieceIssue!).fixed).toBe(true);
    expect(engine.getActiveHole().par).toBe(10);
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'bad-skew-piece')?.skew
    ).toBe(24);
    expect(engine.runQualityCheck().valid).toBe(true);

    // Extreme skew (24 m over 3 m length) also flags a pinched-piece warning that Fix resolves!
    const compiledSkew = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    const skewPinchIssue = engine
      .runQualityCheck(compiledSkew)
      .issues.find(
        (i) => i.kind === 'pinched_turf' && i.entityId === 'bad-skew-piece'
      );
    compiledSkew.dispose();
    expect(skewPinchIssue).toBeDefined();
    expect(engine.fixQualityIssue(skewPinchIssue!).fixed).toBe(true);

    const compiledAllFixed = compileHole(
      engine.getActiveHole(),
      course.environment.terrainColor
    );
    const finalReport = engine.runQualityCheck(compiledAllFixed);
    expect(finalReport.valid).toBe(true);
    expect(finalReport.invertedPlayableTris).toBe(0);
    compiledAllFixed.dispose();

    // Undo reverts each fix cleanly in reverse order
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'bad-skew-piece')?.skew
    ).toBe(24);
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'bad-skew-piece')?.skew
    ).toBe(99);
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().par).toBe(25);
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

    // 1. Verify NO vertical skirt wall protrudes inside the straightaway interior (x in [-0.9, +0.95], z in [-2.8, +2.8])!
    const skirtMesh = compiled.renderGroup.getObjectByName('surface:skirt') as
      | { geometry?: { attributes?: { position?: { array: Float32Array; count: number } } } }
      | undefined;
    expect(skirtMesh).toBeDefined();
    const posArr = skirtMesh!.geometry!.attributes!.position!.array;
    const triCount = Math.floor(posArr.length / 9);
    let intrudingSkirtTris = 0;
    for (let i = 0; i < triCount; i++) {
      const cx = (posArr[i * 9] + posArr[i * 9 + 3] + posArr[i * 9 + 6]) / 3;
      const maxY = Math.max(posArr[i * 9 + 1], posArr[i * 9 + 4], posArr[i * 9 + 7]);
      const cz = (posArr[i * 9 + 2] + posArr[i * 9 + 5] + posArr[i * 9 + 8]) / 3;
      // Exclude the straightaway's own solid underside bottom cap at y = -0.35
      if (maxY > -0.15 && cx > -0.92 && cx < 0.94 && cz > -2.8 && cz < 2.8) {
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

  it('draws polygons point-by-point with curves, rounds corners, and removes interior walls on self-join', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Curved Shape Draw'),
      createMemoryStorage()
    );
    engine.setPolygonPreset('fairway_green');
    engine.setPolygonDrawOptions({ mode: 'draw', curved: false });
    engine.setSelection(null);

    // Draw a custom 4-point polygon directly by clicking (starts new shape, then extends it!)
    const id1 = engine.placePolygonAt([3.0, 0, 2.0]);
    const id2 = engine.placePolygonAt([6.0, 0, 2.0]);
    const id3 = engine.placePolygonAt([6.0, 0, -2.0]);
    engine.setPolygonDrawOptions({ curved: true });
    const id4 = engine.placePolygonAt([3.0, 0, -2.0]);
    expect(id2).toBe(id1);
    expect(id3).toBe(id1);
    expect(id4).toBe(id1);

    const poly = engine.getActiveHole().polygons.find((p) => p.id === id1)!;
    expect(poly.vertices).toHaveLength(4);
    // Edge 2 -> 3 was drawn in curved mode so vertex 2 has a quadratic curveControl!
    expect(poly.vertices[2].curveControl).toBeDefined();

    // Toggle edge 0 -> 1 into a curve, and round sharp corner vertex 1
    engine.setSelection({ kind: 'polygon_vertex', id: id1, subIndex: 0 });
    expect(engine.toggleSelectedEdgeCurve()).toBe(true);
    expect(poly.vertices[0].curveControl).toBeDefined();

    engine.setSelection({ kind: 'polygon_vertex', id: id1, subIndex: 1 });
    expect(engine.roundSelectedCorner()).toBe(true);
    expect(poly.vertices.length).toBe(5);

    // Tessellated perimeter expands curved edges into many smooth segments
    const sampled = samplePolygonPerimeter(poly);
    expect(sampled.length).toBeGreaterThan(20);

    // Self-joining polygon (two opposite-facing edges meet along a shared seam at x = 0):
    // interior dividing walls between the two joined segments must be automatically suppressed!
    const selfJoinedPoly = {
      id: 'self-join-loop',
      position: [0, 0, 0] as [number, number, number],
      surface: 'fairway' as const,
      thickness: 0.25,
      vertices: [
        { x: 0, z: 2, bumperToNext: true },
        { x: 3, z: 2, bumperToNext: true },
        { x: 3, z: -2, bumperToNext: true },
        { x: 0, z: -2, bumperToNext: true },
        { x: 0, z: -0.6, bumperToNext: true }, // seam down
        { x: 1.6, z: -0.6, bumperToNext: true },
        { x: 1.6, z: 0.6, bumperToNext: true },
        { x: 0, z: 0.6, bumperToNext: true }, // meets seam back up!
        { x: 0, z: -0.6, bumperToNext: true }, // opposite direction along exact same seam!
        { x: 0, z: 0.6, bumperToNext: true },
      ],
    };
    const builtLoop = buildPolygonSurface(selfJoinedPoly, { deferCurbs: true });
    expect(builtLoop.surfaceTriangles.length).toBeGreaterThan(4);
    // Seam edges along x = 0 between z in [-0.6, 0.6] must NOT produce interior curbs!
    const seamCurbs = builtLoop.curbSegments.filter(
      (c) =>
        Math.abs(c.p0[0]) < 0.05 &&
        Math.abs(c.p1[0]) < 0.05 &&
        Math.min(c.p0[2], c.p1[2]) >= -0.65 &&
        Math.max(c.p0[2], c.p1[2]) <= 0.65
    );
    expect(seamCurbs).toHaveLength(0);
  });

  it('sculpts existing modular pieces directly without creating a new polygon', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Sculpt Existing Piece'),
      createMemoryStorage()
    );
    const polyCountBefore = engine.getActiveHole().polygons.length;

    // Starter hole has a flat modular straightaway centered at (0, 0, 0)
    engine.setSculptBrush(0.32, 1.5);
    expect(engine.sculptElevationAt([0, 0, 0])).toBe(true);
    // Must NOT create any extra polygon!
    expect(engine.getActiveHole().polygons.length).toBe(polyCountBefore);
    expect(engine.getActiveHole().elevationNodes).toHaveLength(1);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(engine.runQualityCheck(compiled).valid).toBe(true);
    expect(engine.runQualityCheck(compiled).invertedPlayableTris).toBe(0);

    // Surface at (0, 0) on the existing modular straightaway actually rose by ~+0.32m!
    const sculptedY = samplePlayableSurfaceHeight(
      0,
      0,
      0.3,
      compiled.staticTriangles
    );
    expect(sculptedY).toBeGreaterThan(0.26);

    // Underlying rough island ground must NOT be lifted above -0.05m when raising a mound!
    const roughTris = compiled.staticTriangles.filter(
      (t) => t.material === 'rough'
    );
    const maxRoughY = Math.max(
      ...roughTris.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    expect(maxRoughY).toBeLessThanOrEqual(-0.055);
    compiled.dispose();

    // Starter hole uses unified island lawn+rock (no separate top-capped island_cliff prop!)
    expect(
      engine.getActiveHole().props.some((p) => p.kind === 'island_cliff')
    ).toBe(false);

    // Lowering a deep bowl (-0.80m — far deeper than the old -0.41m cylinder cliff cap!)
    // pushes the rough ground cleanly below the bowl with ZERO brown cliff poking through!
    engine.setSculptBrush(-0.8, 1.8);
    engine.sculptElevationAt([0, 0, 1.5]);
    const compiledBowl = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const bowlFairwayY = samplePlayableSurfaceHeight(
      0,
      1.5,
      0,
      compiledBowl.staticTriangles.filter((t) => t.material === 'fairway')
    );
    const bowlRoughY = samplePlayableSurfaceHeight(
      0,
      1.5,
      -0.2,
      compiledBowl.staticTriangles.filter((t) => t.material === 'rough')
    );
    expect(bowlFairwayY).toBeLessThan(-0.7);
    expect(bowlRoughY).toBeLessThan(bowlFairwayY - 0.04);

    // Unified island polygon builds flared coastal rock cliff walls down below the sea line
    const rockSkirtTris = compiledBowl.staticTriangles.filter(
      (t) => t.material === 'stone'
    );
    const minRockY = Math.min(
      ...rockSkirtTris.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    const maxRockRadius = Math.max(
      ...rockSkirtTris.flatMap((t) => [
        Math.hypot(t.a[0], t.a[2]),
        Math.hypot(t.b[0], t.b[2]),
        Math.hypot(t.c[0], t.c[2]),
      ])
    );
    expect(minRockY).toBeLessThan(-2.6);
    expect(maxRockRadius).toBeGreaterThan(8.5);
    // No brown stone/cliff geometry sitting above the bowl floor at the bowl center!
    const centerRockHit = samplePlayableSurfaceHeight(
      0,
      1.5,
      -99,
      rockSkirtTris
    );
    expect(centerRockHit).toBeLessThan(bowlFairwayY - 0.02);

    // And the straightaway's own side skirt along x = ±1.0 near z = 1.5 also dips with the bowl!
    const sideEdgeSkirtVerts = rockSkirtTris
      .flatMap((t) => [t.a, t.b, t.c])
      .filter((v) => Math.abs(Math.abs(v[0]) - 1.0) < 0.05 && Math.abs(v[2] - 1.5) < 0.35);
    expect(sideEdgeSkirtVerts.length).toBeGreaterThan(0);
    const maxSideEdgeSkirtY = Math.max(...sideEdgeSkirtVerts.map((v) => v[1]));
    expect(maxSideEdgeSkirtY).toBeLessThan(-0.2);
    compiledBowl.dispose();
  });

  it('compiles and simulates mini-ramps (wedge_ramp, bank_ramp), bounce rocks, and speed mounds', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Ramps And Rocks'),
      createMemoryStorage()
    );
    engine.setObstacleKind('wedge_ramp');
    engine.placeObstacleAt([0, 0, 0.5], 0);
    engine.setObstacleKind('bounce_rock');
    engine.placeObstacleAt([0, 0, -1.2], 0);
    engine.setObstacleKind('bank_ramp');
    engine.placeObstacleAt([0.6, 0, -2.0], 45);
    engine.setObstacleKind('dome_bump');
    engine.placeObstacleAt([-0.5, 0, 1.6], 0);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    expect(quality.invertedPlayableTris).toBe(0);

    // 1. Verify a ball rolled along -Z climbs the wedge_ramp (y > 0.14)
    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.2,
    });
    let rockBounces = 0;
    physics.onEvent((ev) => {
      if (ev.type === 'bounce' && ev.material === 'stone') {
        rockBounces++;
      }
    });
    const rampBall = physics.spawnBall('b-ramp', [0, 0, 1.8]);
    rampBall.velocity = [0, 0, -2.6];
    rampBall.atRest = false;

    let maxY = 0;
    for (let i = 0; i < 240; i++) {
      physics.step(1 / 240);
      if (rampBall.position[1] > maxY) maxY = rampBall.position[1];
    }
    expect(maxY).toBeGreaterThan(0.14);

    // 2. Verify a ball rolled directly into the bounce_rock at [0, 0, -1.2] ricochets off its stone facets!
    const rockBall = physics.spawnBall('b-rock', [0, 0, -0.4]);
    rockBall.velocity = [0, 0, -2.8];
    rockBall.atRest = false;
    for (let i = 0; i < 200; i++) {
      physics.step(1 / 240);
    }
    expect(rockBounces).toBeGreaterThan(0);
    expect(rockBall.position[2]).toBeGreaterThan(-1.2);
    compiled.dispose();
  });

  it('removes and restores a bumper wall span between two points on a course piece', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Wall Span Edit'),
      createMemoryStorage()
    );

    // 1. Remove left bumper wall on the starter straightaway between z = +1.0 and z = -1.0
    engine.setBumperKind('remove_span');
    engine.placeOrExtendBumperAt([-0.92, 0, 1.0]);
    expect(engine.getSnapshot().pendingWallPointA).not.toBeNull();
    expect(engine.getSnapshot().pendingWallPointA!.position[0]).toBeCloseTo(
      -1.0,
      2
    );

    const openingId = engine.placeOrExtendBumperAt([-1.05, 0, -1.0]);
    expect(openingId).not.toBe('');
    expect(engine.getSnapshot().pendingWallPointA).toBeNull();
    expect(engine.getActiveHole().wallOpenings).toHaveLength(1);

    const compiledOpen = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const physOpen = new PhysicsWorld({
      triangles: compiledOpen.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.2,
    });

    // Ball rolling toward -X at z = 0 exits right through the removed wall span!
    const passBall = physOpen.spawnBall('pass', [0, 0, 0]);
    passBall.velocity = [-2.4, 0, 0];
    passBall.atRest = false;
    // Ball rolling toward -X at z = 2.0 bounces off the intact wall outside the opening!
    const bounceBall = physOpen.spawnBall('bounce', [0, 0, 2.0]);
    bounceBall.velocity = [-2.4, 0, 0];
    bounceBall.atRest = false;

    for (let i = 0; i < 240; i++) {
      physOpen.step(1 / 240);
    }
    expect(passBall.position[0]).toBeLessThan(-1.35);
    expect(bounceBall.position[0]).toBeGreaterThan(-0.98);
    compiledOpen.dispose();

    // 2. Add a section of the wall back in the middle (z = +0.35 to z = -0.35) -> splits the opening!
    engine.setBumperKind('add_span');
    engine.placeOrExtendBumperAt([-1.0, 0, 0.35]);
    engine.placeOrExtendBumperAt([-1.0, 0, -0.35]);
    expect(engine.getActiveHole().wallOpenings).toHaveLength(2);

    const compiledSplit = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const physSplit = new PhysicsWorld({
      triangles: compiledSplit.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.2,
    });
    const blockedMid = physSplit.spawnBall('mid', [0, 0, 0]);
    blockedMid.velocity = [-2.4, 0, 0];
    blockedMid.atRest = false;
    for (let i = 0; i < 240; i++) {
      physSplit.step(1 / 240);
    }
    // Restored middle wall blocks the ball at z = 0 again!
    expect(blockedMid.position[0]).toBeGreaterThan(-0.98);
    compiledSplit.dispose();

    // 3. Add the entire span back (z = +1.2 to z = -1.2) -> removes both remaining openings!
    engine.placeOrExtendBumperAt([-1.0, 0, 1.2]);
    engine.placeOrExtendBumperAt([-1.0, 0, -1.2]);
    expect(engine.getActiveHole().wallOpenings).toHaveLength(0);
  });

  it('inserts new drawn points starting right after a clicked wall side near a vertex (both directions)', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Polygon Side Insert'),
      createMemoryStorage()
    );
    engine.setPolygonPreset('fairway_green');
    engine.setPolygonDrawOptions({ mode: 'draw', curved: false });
    engine.setSelection(null);

    // Build an initial 4-corner rectangle: v0(2,2) -> v1(5,2) -> v2(5,-2) -> v3(2,-2)
    const polyId = engine.placePolygonAt([2, 0, 2]);
    engine.placePolygonAt([5, 0, 2]);
    engine.placePolygonAt([5, 0, -2]);
    engine.placePolygonAt([2, 0, -2]);

    const poly = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    expect(poly.vertices).toHaveLength(4);

    // 1. Clear anchor, then click on wall v0->v1 NEAR v0 (forward direction along edge 0)
    engine.setSelection(null);
    engine.placePolygonAt([2.4, 0, 2.0]);
    expect(poly.vertices).toHaveLength(4); // First click picks the starting side only!
    expect(engine.getSnapshot().polygonInsertAnchor).toEqual({
      polyId,
      edgeIndex: 0,
      direction: 'forward',
    });

    // Next two clicks insert right after v0 moving toward v1: v0 -> P1(3,3) -> P2(4,3) -> v1
    engine.placePolygonAt([3, 0, 3]);
    engine.placePolygonAt([4, 0, 3]);
    expect(poly.vertices).toHaveLength(6);
    const toWorld = (idx: number) => [
      poly.position[0] + poly.vertices[idx].x,
      poly.position[2] + poly.vertices[idx].z,
    ];
    expect(toWorld(0)).toEqual([2, 2]);
    expect(toWorld(1)).toEqual([3, 3]);
    expect(toWorld(2)).toEqual([4, 3]);
    expect(toWorld(3)).toEqual([5, 2]);

    // 2. Clear anchor, then click on wall v1(5,2)->v2(5,-2) NEAR v2 (backward from v2 toward v1!)
    engine.setSelection(null);
    engine.placePolygonAt([5.0, 0, -1.6]);
    expect(poly.vertices).toHaveLength(6); // First click picks the starting side only!
    expect(engine.getSnapshot().polygonInsertAnchor).toEqual({
      polyId,
      edgeIndex: 3,
      direction: 'backward',
    });

    // Next two clicks start right next to v2(5,-2) moving toward v1(5,2):
    // In polygon order: v1(5,2) -> Q2(6,1) -> Q1(6,-1) -> v2(5,-2)!
    engine.placePolygonAt([6, 0, -1]);
    engine.placePolygonAt([6, 0, 1]);
    expect(poly.vertices).toHaveLength(8);
    expect(toWorld(3)).toEqual([5, 2]);
    expect(toWorld(4)).toEqual([6, 1]);
    expect(toWorld(5)).toEqual([6, -1]);
    expect(toWorld(6)).toEqual([5, -2]);
  });

  it('supports per-edge wallHeightToNext and skirtHeightToNext (0 = none) with sculpted skirt height matching', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Variable Wall And Skirt Heights'),
      createMemoryStorage()
    );
    engine.setPolygonPreset('fairway_green');
    engine.setPolygonDrawOptions({ mode: 'draw', curved: false });
    engine.setSelection(null);

    // Draw a 4-corner polygon away from the starter straightaway
    const polyId = engine.placePolygonAt([2.5, 0, 2]);
    engine.placePolygonAt([5.5, 0, 2]);
    engine.placePolygonAt([5.5, 0, -2]);
    engine.placePolygonAt([2.5, 0, -2]);

    // Edge 0 (z = 2): tall 0.42m wall + deep 0.90m skirt
    engine.setSelection({ kind: 'polygon_vertex', id: polyId, subIndex: 0 });
    engine.updateSelected({
      wallHeightToNext: 0.42,
      skirtHeightToNext: 0.9,
    });
    // Edge 1 (x = 5.5): short 0.05m lip wall + standard skirt
    engine.setSelection({ kind: 'polygon_vertex', id: polyId, subIndex: 1 });
    engine.updateSelected({
      wallHeightToNext: 0.05,
      skirtHeightToNext: 0.25,
    });
    // Edge 2 (z = -2): 0 wall + 0 skirt (completely open & flush!)
    engine.setSelection({ kind: 'polygon_vertex', id: polyId, subIndex: 2 });
    engine.updateSelected({
      wallHeightToNext: 0,
      skirtHeightToNext: 0,
    });

    // Sculpt a +0.35m mound right over edge 0 midpoint (4.0, 2.0)
    engine.setSculptBrush(0.35, 1.4);
    engine.sculptElevationAt([4.0, 0, 2.0]);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    expect(quality.invertedPlayableTris).toBe(0);

    // Edge 0 (z ~ 2, x in [3.4, 4.6]) wood wall rises to sculpted ground (~0.35) + 0.42 = ~0.77m!
    const edge0WallVerts = compiled.staticTriangles
      .filter((t) => t.material === 'wood_bumper')
      .flatMap((t) => [t.a, t.b, t.c])
      .filter((v) => v[0] >= 3.3 && v[0] <= 4.7 && Math.abs(v[2] - 2.0) < 0.25);
    expect(edge0WallVerts.length).toBeGreaterThan(0);
    expect(Math.max(...edge0WallVerts.map((v) => v[1]))).toBeGreaterThan(0.7);

    // Edge 0 skirt top follows the +0.35m mound while its bottom stays anchored at -0.90m!
    const edge0SkirtVerts = compiled.staticTriangles
      .filter((t) => t.material === 'stone')
      .flatMap((t) => [t.a, t.b, t.c])
      .filter((v) => v[0] >= 3.3 && v[0] <= 4.7 && Math.abs(v[2] - 2.0) < 0.08);
    expect(edge0SkirtVerts.length).toBeGreaterThan(0);
    expect(Math.max(...edge0SkirtVerts.map((v) => v[1]))).toBeGreaterThan(0.28);
    expect(Math.min(...edge0SkirtVerts.map((v) => v[1]))).toBeLessThan(-0.85);

    // Edge 2 (z ~ -2, x in [3.0, 5.0]) has wallHeightToNext = 0 and skirtHeightToNext = 0 -> NONE!
    const edge2Walls = compiled.staticTriangles
      .filter((t) => t.material === 'wood_bumper')
      .filter((t) => {
        const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
        const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
        return cx >= 3.0 && cx <= 5.0 && Math.abs(cz + 2.0) < 0.2;
      });
    const edge2Skirts = compiled.staticTriangles
      .filter((t) => t.material === 'stone')
      .filter((t) => {
        const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
        const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
        return cx >= 3.0 && cx <= 5.0 && Math.abs(cz + 2.0) < 0.08;
      });
    expect(edge2Walls).toHaveLength(0);
    expect(edge2Skirts).toHaveLength(0);

    compiled.dispose();
  });

  it('subdivides and imprints flush sand/ice overlays directly into sculpted fairways with zero overlap', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Imprinted Overlays'),
      createMemoryStorage()
    );
    engine.setPolygonDrawOptions({ mode: 'preset' });

    // Stamp a sand overlay on z = 1.2 and an ice overlay on z = -1.2 of the starter straightaway
    engine.setPolygonPreset('sand_overlay');
    engine.placePolygonAt([0, 0, 1.2]);
    engine.setPolygonPreset('ice_overlay');
    engine.placePolygonAt([0, 0, -1.2]);

    // Sculpt a bold +0.35m mound right through the sand patch and a -0.35m bowl through the ice patch!
    engine.setSculptBrush(0.35, 1.3);
    engine.sculptElevationAt([0, 0, 1.2]);
    engine.setSculptBrush(-0.35, 1.3);
    engine.sculptElevationAt([0, 0, -1.2]);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const quality = engine.runQualityCheck(compiled);
    expect(quality.valid).toBe(true);
    expect(quality.invertedPlayableTris).toBe(0);

    const fairwayTris = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway'
    );
    const sandTris = compiled.staticTriangles.filter(
      (t) => t.material === 'sand'
    );
    const iceTris = compiled.staticTriangles.filter(
      (t) => t.material === 'ice'
    );

    // 1. ZERO fairway triangles remain underneath the sand/ice patches (no overlap, impossible to clip!)
    expect(samplePlayableSurfaceHeight(0, 1.2, -99, fairwayTris)).toBe(-99);
    expect(samplePlayableSurfaceHeight(0, -1.2, -99, fairwayTris)).toBe(-99);

    // 2. Imprinted sand hugs the +0.35m sculpted mound and imprinted ice hugs the -0.35m bowl!
    const sandY = samplePlayableSurfaceHeight(0, 1.2, 0.3, sandTris);
    const iceY = samplePlayableSurfaceHeight(0, -1.2, -0.3, iceTris);
    expect(sandY).toBeGreaterThan(0.28);
    expect(iceY).toBeLessThan(-0.28);

    // 3. Sand stays trimmed cleanly inside the x = ±1.0 fairway walls (never bleeds outside!)
    const maxSandAbsX = Math.max(
      ...sandTris.flatMap((t) => [
        Math.abs(t.a[0]),
        Math.abs(t.b[0]),
        Math.abs(t.c[0]),
      ])
    );
    expect(maxSandAbsX).toBeLessThanOrEqual(1.01);

    compiled.dispose();
  });

  it('accelerates the ball along its current rolling direction on any boost surface polygon', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Omnidirectional Boost'),
      createMemoryStorage()
    );
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('boost_overlay');
    engine.placePolygonAt([0, 0, 0]);

    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );

    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.2,
    });

    // 1. Roll forward (-Z) onto boost polygon -> accelerates along -Z!
    const ballFwd = physics.spawnBall('fwd', [0, 0, 1.3]);
    ballFwd.velocity = [0, 0, -1.6];
    ballFwd.atRest = false;
    let peakFwd = 0;
    for (let i = 0; i < 240; i++) {
      physics.step(1 / 240);
      if (-ballFwd.velocity[2] > peakFwd) peakFwd = -ballFwd.velocity[2];
    }
    expect(peakFwd).toBeGreaterThan(3.0);

    // 2. Roll sideways (+X) onto the exact same boost polygon -> accelerates along +X!
    const ballSide = physics.spawnBall('side', [-0.6, 0, 0]);
    ballSide.velocity = [1.5, 0, 0];
    ballSide.atRest = false;
    let peakRight = 0;
    for (let i = 0; i < 140; i++) {
      physics.step(1 / 240);
      if (ballSide.velocity[0] > peakRight) peakRight = ballSide.velocity[0];
    }
    expect(peakRight).toBeGreaterThan(2.5);

    // 3. Ball trapped bouncing back and forth across the boost pad between side walls
    //    experiences diminishing boost over time and reliably settles to rest!
    for (let i = 0; i < 240 * 14; i++) {
      physics.step(1 / 240);
      if (ballSide.atRest) break;
    }
    expect(ballSide.atRest).toBe(true);

    compiled.dispose();
  });

  it('supports parametric Track curves/banking/quarter-jump ramps, polygon tilt & per-vertex Y, gentler snapping, pinball pins, and rotating sweepers', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Generic Primitives Test'),
      createMemoryStorage()
    );

    // 1. Place a Track piece with Alt/suppressSnap and convert it parametrically
    //    into a curved banked ramp, then into a green quarter-ramp launch jump!
    engine.setPiecePreset('straight');
    const trackId = engine.placeModularPieceAt([0, 0, -4.5], 0, true);
    const track = engine.getActiveHole().pieces.find((p) => p.id === trackId)!;
    expect(track.position[2]).toBeCloseTo(-4.5, 2); // did NOT aggressively snap to starter exit (-3.2)!

    // Bend & bank parametrically right on the Track piece
    engine.setSelection({ kind: 'piece', id: trackId });
    engine.updateSelected({
      angleDeg: 90,
      bankDeg: 14,
      deltaY: 0.4,
      bumperLeft: false,
      bumperRight: false,
    });
    expect(track.angleDeg).toBe(90);
    expect(track.bankDeg).toBe(14);
    expect(track.bumperLeft).toBe(false);

    // 2. Green Quarter-Ramp Jump (`launch_quarter`) actually launches a ball airborne across a gap!
    const jumpHole = compileHole({
      id: 'quarter-jump-test',
      name: 'Quarter Jump',
      par: 2,
      tee: { position: [0, 0, 2.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -5.5] }],
      pieces: [
        {
          id: 'runup',
          kind: 'straight',
          position: [0, 0, 2.5],
          yawDeg: 0,
          length: 2.5,
          width: 2.0,
        },
        {
          id: 'kicker',
          kind: 'ramp',
          position: [0, 0, 0],
          yawDeg: 0,
          length: 2.0,
          width: 2.0,
          deltaY: 0.65,
          slopeProfile: 'launch_quarter',
          bumperLeft: true,
          bumperRight: true,
        },
        {
          id: 'landing',
          kind: 'straight',
          position: [0, 0, -3.5],
          yawDeg: 0,
          length: 3.5,
          width: 2.6,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    });
    const jumpWorld = new PhysicsWorld({
      triangles: jumpHole.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    const jb = jumpWorld.spawnBall('p1', [0, 0, 1.8]);
    jumpWorld.applyBallImpulse('p1', [0, 0, -6.2]);
    let peakY = 0;
    let reachedLanding = false;
    for (let i = 0; i < 600; i++) {
      jumpWorld.step(1 / 240);
      if (jb.position[1] > peakY) peakY = jb.position[1];
      if (jb.position[2] < -3.6 && jb.grounded && jb.groundMaterial === 'fairway') {
        reachedLanding = true;
        break;
      }
    }
    expect(peakY).toBeGreaterThan(0.85); // launched well above the 0.65m lip!
    expect(reachedLanding).toBe(true);
    jumpHole.dispose();

    // 3. Polygon whole-shape tilt (`tiltXDeg`) and per-vertex `y` elevation
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([6, 0, 0]);
    engine.setSelection({ kind: 'polygon', id: polyId });
    engine.updateSelected({ tiltXDeg: 10 });
    const poly = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    expect(poly.tiltXDeg).toBe(10);
    engine.setSelection({ kind: 'polygon_vertex', id: polyId, subIndex: 0 });
    engine.updateSelected({ y: 0.35 });
    expect(poly.vertices[0].y).toBeCloseTo(0.35, 3);
    const builtTilted = buildPolygonSurface(poly);
    const tiltedMaxY = Math.max(
      ...builtTilted.surfaceTriangles.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    expect(tiltedMaxY).toBeGreaterThan(0.3);

    // 4. New obstacles: high-restitution `bumper_pin` & horizontal `rotating_sweeper`
    const obsHole = compileHole({
      id: 'new-obs-test',
      name: 'New Obstacles',
      par: 2,
      tee: { position: [0, 0, 2.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -2.0] }],
      pieces: [],
      splines: [],
      polygons: [
        {
          id: 'pad',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.4,
          vertices: [
            { x: -2.5, z: 3, wallHeightToNext: 0.12 },
            { x: 2.5, z: 3, wallHeightToNext: 0.12 },
            { x: 2.5, z: -3, wallHeightToNext: 0.12 },
            { x: -2.5, z: -3, wallHeightToNext: 0.12 },
          ],
        },
      ],
      obstacles: [
        {
          id: 'pin-1',
          kind: 'bumper_pin',
          position: [-1.0, 0, 0],
          yawDeg: 0,
          radius: 0.18,
          height: 0.22,
        },
        {
          id: 'sweep-1',
          kind: 'rotating_sweeper',
          position: [1.0, 0, 0],
          yawDeg: 0,
          radius: 0.85,
          speed: 1.5,
          phaseOffset: 0,
        },
      ],
      props: [],
      oobMinY: -4,
    });
    expect(
      obsHole.renderGroup.getObjectByName('surface:elastic_bumper')
    ).toBeDefined();

    // Shoot straight into the elastic pinball pin -> lively high-restitution bounce!
    const pinWorld = new PhysicsWorld({
      triangles: obsHole.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    const pb = pinWorld.spawnBall('p1', [-1.0, 0, 0.8]);
    pinWorld.applyBallImpulse('p1', [0, 0, -3.0]);
    let bouncedBackSpeed = 0;
    for (let i = 0; i < 120; i++) {
      pinWorld.step(1 / 240);
      if (pb.velocity[2] > bouncedBackSpeed) bouncedBackSpeed = pb.velocity[2];
    }
    expect(bouncedBackSpeed).toBeGreaterThan(2.2); // crisp elastic rebound!

    // Rotating sweeper dynamic collider rotates deterministically around Y and blocks balls!
    obsHole.movingObstacles.update(0); // arm lies along X axis at z = 0!
    const sweepWorld = new PhysicsWorld({
      triangles: obsHole.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    sweepWorld.setDynamicTriangles(obsHole.movingObstacles.dynamicTriangles);
    const sb = sweepWorld.spawnBall('p1', [1.5, 0, 0.5]);
    sweepWorld.applyBallImpulse('p1', [0, 0, -2.5]);
    let minSweepZ = sb.position[2];
    for (let i = 0; i < 120; i++) {
      sweepWorld.step(1 / 240);
      if (sb.position[2] < minSweepZ) minSweepZ = sb.position[2];
    }
    expect(minSweepZ).toBeGreaterThan(0.02); // stopped/deflected by sweeper bar!
    obsHole.dispose();
  });

  it('supports click-anywhere object selection and visual 3D parameter gizmo drags (height, yaw, stretch, rise, tilt, radius)', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Direct Gizmos Test'),
      createMemoryStorage()
    );

    // 1. Place a Track piece & an obstacle and verify click-anywhere picking finds them!
    engine.setPiecePreset('straight');
    const pId = engine.placeModularPieceAt([0, 0, -5], 0, true);
    engine.setObstacleKind('rotating_sweeper');
    const oId = engine.placeObstacleAt([3, 0, -1]);

    const hole = engine.getActiveHole();
    // Clicking halfway down the Track piece (away from its origin handle at [0,0,-5]) selects the piece!
    const pickedPiece = pickHoleObjectAt(hole, [0.2, 0, -6.5]);
    expect(pickedPiece?.selection).toEqual({ kind: 'piece', id: pId });

    // Clicking on the sweeper arm selects the obstacle!
    const pickedObs = pickHoleObjectAt(hole, [3.4, 0.08, -1.0]);
    expect(pickedObs?.selection).toEqual({ kind: 'obstacle', id: oId });

    // 2. Contextual gizmo drags mutate height, yaw, exit length, exit rise, width, bank!
    engine.setSelection({ kind: 'piece', id: pId });
    engine.applyGizmoDrag('move_y', [0, 1.25, -5]);
    const piece = engine.getActiveHole().pieces.find((x) => x.id === pId)!;
    expect(piece.position[1]).toBeCloseTo(1.25, 2);

    engine.applyGizmoDrag('piece_exit', [0, 1.25, -9.6]);
    expect(piece.length).toBeCloseTo(4.6, 1);

    engine.applyGizmoDrag('piece_rise', [0, 2.05, -9.6]);
    expect(piece.deltaY).toBeCloseTo(0.8, 2);

    engine.applyGizmoDrag('piece_width', [1.4, 1.65, -7.3]);
    expect(piece.width).toBeCloseTo(2.8, 1);

    engine.applyGizmoDrag('rotate_yaw', [-2, 1.25, -5]);
    expect(piece.yawDeg).toBeCloseTo(90, 1);

    // 3. Obstacle radius gizmo drag scales sweeper arm radius cleanly!
    engine.setSelection({ kind: 'obstacle', id: oId });
    engine.applyGizmoDrag('obstacle_radius', [4.2, 0, -1]);
    const obs = engine.getActiveHole().obstacles.find((x) => x.id === oId)!;
    expect(obs.radius).toBeCloseTo(1.2, 2);

    // 4. Polygon tilt gizmo drag tilts a green plane visually!
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([-5, 0, 0]);
    engine.setSelection({ kind: 'polygon', id: polyId });
    engine.applyGizmoDrag('poly_tilt_x', [-3, 0.45, 0]);
    const poly = engine.getActiveHole().polygons.find((x) => x.id === polyId)!;
    expect(poly.tiltXDeg ?? 0).toBeGreaterThan(5);

    // 5. Regression: pickVerticalAxis must NEVER corrupt scratchPlane for subsequent
    //    pickHorizontalPlane XZ drags!
    const gizmos = new DesignerGizmos();
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    cam.position.set(0, 6, 8);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    const vHit = gizmos.pickVerticalAxis(0, 0.2, cam, [0, 0, 0]);
    expect(vHit).not.toBeNull();
    const hHitA = gizmos.pickHorizontalPlane(-0.3, -0.3, cam, 0);
    const hHitB = gizmos.pickHorizontalPlane(0.3, 0.3, cam, 0);
    expect(hHitA).not.toBeNull();
    expect(hHitB).not.toBeNull();
    // Both X and Z must vary freely across the horizontal drag plane!
    expect(Math.abs(hHitB![0] - hHitA![0])).toBeGreaterThan(1.0);
    expect(Math.abs(hHitB![2] - hHitA![2])).toBeGreaterThan(1.0);
    gizmos.dispose();

    // 6. Regression: placing a new fairway_green on the -0.06 island lawn automatically
    //    lifts it +6 cm to y = 0.000 so it never z-clips with the island lawn!
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const islandFairwayId = engine.placePolygonAt([3.5, -0.06, 0]);
    const islandFairway = engine
      .getActiveHole()
      .polygons.find((p) => p.id === islandFairwayId)!;
    expect(islandFairway.position[1]).toBeCloseTo(0, 3);

    // 7. Adding an Arc° to a Track segment sweeps gently over its given length
    //    (e.g. 4.0 m at 30° stays ~4.0 m long instead of shrinking to radius=2.4!)
    //    and only expands past length if needed to satisfy minRadius on tight high-degree arcs!
    engine.setPiecePreset('straight');
    const gentleId = engine.placeModularPieceAt([-6, 0, 0], 0, true);
    engine.setSelection({ kind: 'piece', id: gentleId });
    engine.updateSelected({ length: 4.0, width: 2.0, angleDeg: 30 });
    const gentlePiece = engine.getActiveHole().pieces.find((p) => p.id === gentleId)!;
    const gentleSockets = collectHoleSockets({
      ...engine.getActiveHole(),
      pieces: [gentlePiece],
      splines: [],
    });
    const gentleExit = gentleSockets.find((s) => s.socket.name === 'exit')!.socket;
    const chordDist30 = Math.hypot(
      gentleExit.position[0] - gentlePiece.position[0],
      gentleExit.position[2] - gentlePiece.position[2]
    );
    // For arc length 4.0 m over 30° (radius = 7.64 m), chord length = 2*R*sin(15°) ≈ 3.95 m!
    expect(chordDist30).toBeGreaterThan(3.85);
    expect(chordDist30).toBeLessThan(4.02);

    // Increasing Arc° to 180° on that same 4.0 m piece expands radius cleanly to minRadius (1.35 m -> diameter 2.70 m)
    engine.updateSelected({ angleDeg: 180 });
    const tightSockets = collectHoleSockets({
      ...engine.getActiveHole(),
      pieces: [gentlePiece],
      splines: [],
    });
    const tightExit = tightSockets.find((s) => s.socket.name === 'exit')!.socket;
    const diam180 = Math.hypot(
      tightExit.position[0] - gentlePiece.position[0],
      tightExit.position[2] - gentlePiece.position[2]
    );
    expect(diam180).toBeCloseTo(2.7, 2);

    // 8. Vertical distance filtering: sockets & walls > 0.75 m below targetY do NOT snap!
    const lowHole = engine.getActiveHole();
    expect(findNearestSocket(lowHole, [0, -3.2], 0.85, undefined, 0)).not.toBeNull();
    expect(findNearestSocket(lowHole, [0, -3.2], 0.85, undefined, 1.2)).toBeNull();
    expect(findNearestWallTarget(lowHole, [1.0, 0], 0.6, undefined, 0)).not.toBeNull();
    expect(findNearestWallTarget(lowHole, [1.0, 0], 0.6, undefined, 1.2)).toBeNull();
  });

  it('supports asymmetric parent-child anchoring, rotation/exit propagation, cycle checks, and explicit anchor/unanchor', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Anchor Hierarchy Test'),
      createMemoryStorage()
    );
    const hole = engine.getActiveHole();
    const island = hole.polygons.find((p) => p.surface === 'rough')!;
    const startTrack = hole.pieces[0];

    // 1. Placing a tree on the island auto-anchors it to the island (asymmetric!)
    engine.setPropKind('palm_tree');
    const treeId = engine.placePropAt([3.5, -0.06, 1.5], 0);
    const tree = hole.props.find((p) => p.id === treeId)!;
    expect(tree.anchorId).toBe(island.id);

    // Moving the island moves the anchored tree by the same delta
    const islandStart = [...island.position];
    const treeStart = [...tree.position];
    engine.setSelection({ kind: 'polygon', id: island.id });
    engine.moveSelectedTo([islandStart[0] + 2.0, islandStart[1], islandStart[2] - 1.0]);
    expect(tree.position[0]).toBeCloseTo(treeStart[0] + 2.0, 3);
    expect(tree.position[2]).toBeCloseTo(treeStart[2] - 1.0, 3);

    // Moving the tree does NOT move the island (changes attachment offset on island!)
    const islandAfterMove = [...island.position];
    engine.setSelection({ kind: 'prop', id: tree.id });
    engine.moveSelectedTo([tree.position[0] + 1.0, tree.position[1], tree.position[2] + 0.5]);
    expect(island.position[0]).toBeCloseTo(islandAfterMove[0], 3);
    expect(island.position[2]).toBeCloseTo(islandAfterMove[2], 3);

    // Moving the island again carries the tree from its NEW attachment offset!
    const treeNewPos = [...tree.position];
    const islandYBefore = island.position[1];
    engine.setSelection({ kind: 'polygon', id: island.id });
    engine.applyGizmoDrag('move_y', [island.position[0], islandYBefore + 0.5, island.position[2]]);
    const actualDeltaY = island.position[1] - islandYBefore;
    expect(actualDeltaY).toBeGreaterThan(0.45);
    expect(tree.position[1]).toBeCloseTo(treeNewPos[1] + actualDeltaY, 3);

    // 2. Placing a flush ice surface on a Track auto-anchors to the Track (never vice versa!)
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('ice_overlay');
    const iceId = engine.placePolygonAt([0, 0, 0]);
    const ice = hole.polygons.find((p) => p.id === iceId)!;
    expect(ice.anchorId).toBe(startTrack.id);
    expect(startTrack.anchorId).toBeUndefined();

    // Moving the flush ice does NOT move the Track
    const trackBeforeIceMove = [...startTrack.position];
    engine.setSelection({ kind: 'polygon', id: ice.id });
    engine.moveSelectedTo([0.25, 0, -0.5]);
    expect(startTrack.position).toEqual(trackBeforeIceMove);

    // Rotating the parent Track by +90° rotates the flush ice's position AND local vertices!
    const icePosBeforeRot = [...ice.position];
    const iceVert0Before = { ...ice.vertices[0] };
    engine.setSelection({ kind: 'piece', id: startTrack.id });
    engine.updateSelected({ yawDeg: startTrack.yawDeg + 90 });
    // Relative vector (dx, dz) rotated by +90° around Y: (dx, dz) -> (dz, -dx)
    const relX = icePosBeforeRot[0] - startTrack.position[0];
    const relZ = icePosBeforeRot[2] - startTrack.position[2];
    expect(ice.position[0]).toBeCloseTo(startTrack.position[0] + relZ, 2);
    expect(ice.position[2]).toBeCloseTo(startTrack.position[2] - relX, 2);
    expect(ice.vertices[0].x).toBeCloseTo(iceVert0Before.z, 2);
    expect(ice.vertices[0].z).toBeCloseTo(-iceVert0Before.x, 2);

    // Rotate Track back to 0° for next chain test
    engine.updateSelected({ yawDeg: 0 });

    // 3. Multi-level recursive chain: startTrack -> snapped trackB -> bumper_pin
    //    Stretching & raising startTrack propagates its exit-socket delta to trackB & its pin!
    engine.setPiecePreset('straight');
    const trackBId = engine.placeModularPieceAt([0, 0, -3.4], 0, false);
    const trackB = hole.pieces.find((p) => p.id === trackBId)!;
    expect(trackB.anchorId).toBe(startTrack.id);

    engine.setObstacleKind('bumper_pin');
    const pinId = engine.placeObstacleAt([trackB.position[0], trackB.position[1], trackB.position[2] - 1.0]);
    const pin = hole.obstacles.find((o) => o.id === pinId)!;
    expect(pin.anchorId).toBe(trackB.id);

    const trackBStartZ = trackB.position[2];
    const trackBStartY = trackB.position[1];
    const pinStartZ = pin.position[2];
    const pinStartY = pin.position[1];

    // Stretch startTrack length by +1.5m and raise deltaY by +0.6m
    engine.setSelection({ kind: 'piece', id: startTrack.id });
    engine.updateSelected({ length: (startTrack.length ?? 6.4) + 1.5, deltaY: 0.6 });
    expect(trackB.position[2]).toBeCloseTo(trackBStartZ - 1.5, 2);
    expect(trackB.position[1]).toBeCloseTo(trackBStartY + 0.6, 2);
    expect(pin.position[2]).toBeCloseTo(pinStartZ - 1.5, 2);
    expect(pin.position[1]).toBeCloseTo(pinStartY + 0.6, 2);

    // 4. Cycle prevention: cannot anchor startTrack to trackB or to pin!
    engine.setSelection({ kind: 'piece', id: startTrack.id });
    expect(engine.setSelectedAnchor(trackB.id)).toBe(false);
    expect(engine.setSelectedAnchor(pin.id)).toBe(false);
    expect(engine.setSelectedAnchor(startTrack.id)).toBe(false);
    expect(startTrack.anchorId).toBeUndefined();

    // 5. Explicit unanchor & pick_anchor 3D workflow
    engine.setSelection({ kind: 'prop', id: tree.id });
    expect(engine.setSelectedAnchor(null)).toBe(true);
    expect(tree.anchorId).toBeUndefined();

    // Moving island no longer moves unanchored tree
    const treeBeforeIslandShift = [...tree.position];
    engine.setSelection({ kind: 'polygon', id: island.id });
    engine.moveSelectedTo([island.position[0] - 1.0, island.position[1], island.position[2]]);
    expect(tree.position).toEqual(treeBeforeIslandShift);

    // Re-anchor tree to startTrack via interactive pick_anchor mode!
    engine.setSelection({ kind: 'prop', id: tree.id });
    expect(engine.startPickAnchor()).toBe(true);
    expect(engine.getSnapshot().tool).toBe('pick_anchor');
    expect(engine.completePickAnchorAt({ kind: 'piece', id: startTrack.id })).toBe(true);
    expect(engine.getSnapshot().tool).toBe('select');
    expect(tree.anchorId).toBe(startTrack.id);

    // 6. Deleting intermediate parent (trackB) re-parents its child (pin) onto trackB's parent (startTrack)!
    engine.setSelection({ kind: 'piece', id: trackB.id });
    expect(engine.deleteSelected()).toBe(true);
    expect(pin.anchorId).toBe(startTrack.id);

    // 7. Shift+Click (suppressSnap = true) skips auto-anchoring on placement
    engine.setPropKind('boulder');
    const freeBoulderId = engine.placePropAt([2.0, -0.06, 2.0], 0, true);
    const freeBoulder = hole.props.find((p) => p.id === freeBoulderId)!;
    expect(freeBoulder.anchorId).toBeUndefined();

    // 8. Moving objects onto a different surface automatically re-anchors them to what they landed on!
    //    (and moving into open air unanchors them)
    engine.setSelection({ kind: 'prop', id: freeBoulder.id });
    // Move boulder onto startTrack -> auto-anchors to startTrack!
    engine.moveSelectedTo([startTrack.position[0], startTrack.position[1], startTrack.position[2] - 1.0]);
    expect(freeBoulder.anchorId).toBe(startTrack.id);

    // Move boulder out into empty space far away from island & tracks -> unanchors!
    engine.moveSelectedTo([35.0, 0, 35.0]);
    expect(freeBoulder.anchorId).toBeUndefined();

    // Move cup onto a brand-new fairway green -> cup auto-anchors to that green!
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const greenId = engine.placePolygonAt([5.0, 0.5, -5.0], true);
    const green = hole.polygons.find((p) => p.id === greenId)!;
    engine.moveCupTo([5.0, 0.5, -5.0]);
    expect(hole.cups[0].anchorId).toBe(green.id);

    // Moving the green now carries the auto-anchored cup along with it!
    engine.setSelection({ kind: 'polygon', id: green.id });
    engine.moveSelectedTo([7.0, 0.5, -5.0]);
    expect(hole.cups[0].position[0]).toBeCloseTo(7.0, 3);

    // Moving a flush ice surface onto the new green re-anchors it from startTrack to green!
    engine.setSelection({ kind: 'polygon', id: ice.id });
    engine.updateSelected({ x: 7.0, y: 0.5, z: -5.0 });
    expect(ice.anchorId).toBe(green.id);

    // 9. Sculpt nodes auto-anchor to terrain / greens, follow parent moves & rotations,
    //    re-anchor when moved onto another surface, and support explicit unanchor!
    // Sculpt Island mound on island terrain -> anchors to island!
    engine.setSculptBrush(0.4, 1.2, false, true);
    engine.sculptElevationAt([island.position[0] + 3.0, island.position[1], island.position[2] + 1.0]);
    const islandSculptIdx = hole.elevationNodes!.length - 1;
    const islandSculpt = hole.elevationNodes![islandSculptIdx];
    expect(islandSculpt.anchorId).toBe(island.id);

    // Moving the island carries the anchored sculpt node with it!
    const sculptBeforeX = islandSculpt.x;
    const sculptBeforeZ = islandSculpt.z;
    engine.setSelection({ kind: 'polygon', id: island.id });
    engine.moveSelectedTo([island.position[0] + 1.0, island.position[1], island.position[2] - 0.5]);
    expect(islandSculpt.x).toBeCloseTo(sculptBeforeX + 1.0, 3);
    expect(islandSculpt.z).toBeCloseTo(sculptBeforeZ - 0.5, 3);

    // Sculpt Green mound on startTrack -> anchors to startTrack and rotates with it!
    engine.setSculptBrush(0.25, 1.0, true, false);
    engine.sculptElevationAt([startTrack.position[0], startTrack.position[1], startTrack.position[2] - 2.0]);
    const greenSculptIdx = hole.elevationNodes!.length - 1;
    const greenSculpt = hole.elevationNodes![greenSculptIdx];
    expect(greenSculpt.anchorId).toBe(startTrack.id);

    const gSculptBeforeX = greenSculpt.x;
    const gSculptBeforeZ = greenSculpt.z;
    engine.setSelection({ kind: 'piece', id: startTrack.id });
    engine.updateSelected({ yawDeg: startTrack.yawDeg + 90 });
    const gRelX = gSculptBeforeX - startTrack.position[0];
    const gRelZ = gSculptBeforeZ - startTrack.position[2];
    expect(greenSculpt.x).toBeCloseTo(startTrack.position[0] + gRelZ, 2);
    expect(greenSculpt.z).toBeCloseTo(startTrack.position[2] - gRelX, 2);

    // Moving the sculpt node onto the new green re-anchors it to that green!
    engine.setSelection({ kind: 'hole_elevation', id: 'hole', subIndex: greenSculptIdx });
    engine.moveSelectedTo([green.position[0], green.position[1], green.position[2]]);
    expect(greenSculpt.anchorId).toBe(green.id);

    // Toggling Sculpt Green / Sculpt Island checkboxes must NOT alter its anchor!
    engine.updateSelected({ affectGreen: false, affectIsland: true });
    expect(greenSculpt.anchorId).toBe(green.id);

    // Explicit unanchor works on sculpt nodes too
    expect(engine.setSelectedAnchor(null)).toBe(true);
    expect(greenSculpt.anchorId).toBeUndefined();
  });

  it('supports featured hole selection and per-hole featured viewpoints with undo/redo and hole reorder tracking', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Featured Views Test'),
      createMemoryStorage()
    );

    // Defaults to hole 0 when featuredHoleIndex is unset
    expect(resolveFeaturedHoleIndex(engine.getSnapshot().course)).toBe(0);

    // Add two more holes (total 3), select hole 2 (index 1) and mark it featured
    engine.addHole();
    engine.addHole();
    engine.setActiveHoleIndex(1);
    engine.setFeaturedHole();
    expect(engine.getSnapshot().course.featuredHoleIndex).toBe(1);
    expect(resolveFeaturedHoleIndex(engine.getSnapshot().course)).toBe(1);

    // Set featured view on Hole 2 and verify validation & resolution
    engine.setHoleFeaturedView({
      position: [4.25, 6.5, 9.1],
      yawDeg: 18.5,
      pitchDeg: -32.0,
    });
    const hole2 = engine.getActiveHole();
    expect(hole2.featuredView).toEqual({
      position: [4.25, 6.5, 9.1],
      yawDeg: 18.5,
      pitchDeg: -32,
    });
    expect(resolveHoleViewpoint(hole2)).toEqual(hole2.featuredView);
    expect(validateCourseDefinition(engine.getSnapshot().course).valid).toBe(
      true
    );

    // Undo clears featuredView, Redo restores it
    engine.undo();
    expect(engine.getActiveHole().featuredView).toBeUndefined();
    engine.redo();
    expect(engine.getActiveHole().featuredView?.yawDeg).toBe(18.5);

    // Moving the featured hole keeps featuredHoleIndex tracking the same hole!
    engine.moveActiveHole(1); // index 1 -> index 2
    expect(engine.getSnapshot().activeHoleIndex).toBe(2);
    expect(engine.getSnapshot().course.featuredHoleIndex).toBe(2);

    // Deleting an earlier hole shifts featuredHoleIndex cleanly
    engine.setActiveHoleIndex(0);
    engine.deleteActiveHole();
    expect(engine.getSnapshot().course.featuredHoleIndex).toBe(1);

    // Clearing featuredView falls back to auto-framed viewpoint
    engine.setActiveHoleIndex(1);
    engine.setHoleFeaturedView(null);
    const fallback = resolveHoleViewpoint(engine.getActiveHole(), {
      min: [-5, -1, -5],
      max: [5, 2, 5],
    });
    expect(fallback.position[1]).toBeGreaterThan(2);
    expect(fallback.pitchDeg).toBeLessThan(0);

    // Helper converts position + target cleanly into yawDeg/pitchDeg
    const vp = viewpointFromPositionAndTarget([0, 5, 10], [0, 0, 0]);
    expect(vp.yawDeg).toBeCloseTo(0, 1);
    expect(vp.pitchDeg).toBeCloseTo(-26.6, 0);
  });

  it('supports Ctrl+Hover preview, Ctrl+Click/Drag point insertion on spline & polygon lines, and spline end extension in Select mode', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Ctrl Insert Test'),
      createMemoryStorage()
    );
    // Add a 2-point open spline and a 4-vertex polygon (with one curved edge)
    engine.mutateCourse((_, hole) => {
      hole.splines.push({
        id: 'sp-ctrl',
        surface: 'fairway',
        points: [
          { position: [-2, 0, 2], width: 1.6, bankDeg: 0 },
          { position: [2, 0.4, 2], width: 2.0, bankDeg: 10 },
        ],
      });
      hole.polygons.push({
        id: 'pg-ctrl',
        position: [0, 0.1, -2],
        surface: 'fairway',
        thickness: 0.25,
        vertices: [
          { x: -2, z: 1, bumperToNext: true },
          { x: 2, z: 1, bumperToNext: true, curveControl: [2.6, 0] },
          { x: 2, z: -1, bumperToNext: true },
          { x: -2, z: -1, bumperToNext: true },
        ],
      });
    });

    const gizmos = new DesignerGizmos();
    const hole = engine.getActiveHole();
    gizmos.rebuild(hole, null, 'select', true);

    const cam = new THREE.PerspectiveCamera(50, 1.6, 0.1, 100);
    cam.position.set(0, 10, 6);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    const projectNdc = (p: [number, number, number]): [number, number] => {
      const v = new THREE.Vector3(p[0], p[1], p[2]).project(cam);
      return [v.x, v.y];
    };

    // 1. Hovering near the middle of the spline line picks `spline_insert` ONLY when that spline is selected!
    const [midX, midY] = projectNdc([0, 0.42, 2]);
    // Unselected or different object selected -> Ctrl-insert returns null!
    expect(gizmos.pickCtrlInsertCandidate(midX, midY, cam, hole, null, 1.6)).toBeNull();
    expect(
      gizmos.pickCtrlInsertCandidate(
        midX,
        midY,
        cam,
        hole,
        { kind: 'polygon', id: 'pg-ctrl' },
        1.6
      )
    ).toBeNull();

    const spSel = { kind: 'spline' as const, id: 'sp-ctrl' };
    const pgSel = { kind: 'polygon' as const, id: 'pg-ctrl' };
    const midCand = gizmos.pickCtrlInsertCandidate(midX, midY, cam, hole, spSel, 1.6);
    expect(midCand).toMatchObject({
      kind: 'spline_insert',
      splineId: 'sp-ctrl',
      afterIndex: 0,
    });
    expect(midCand!.position[0]).toBeCloseTo(0, 1);
    expect(midCand!.position[2]).toBeCloseTo(2, 1);
    // Show "+" preview badge cleanly
    gizmos.setCtrlInsertPreview(midCand, cam);

    // 2. Ctrl+Click + Drag inserts point & drags it in ONE single undoable operation!
    engine.beginDragUndo();
    const createdMid = engine.applyCtrlInsertCandidate(midCand!, false);
    expect(createdMid).not.toBeNull();
    expect(createdMid!.selection).toEqual({
      kind: 'spline_point',
      id: 'sp-ctrl',
      subIndex: 1,
    });
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(3);
    // Interpolated width & bankDeg smoothly between endpoints
    const insertedPt = engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points[1];
    expect(insertedPt.width).toBeCloseTo(1.8, 1);
    expect(insertedPt.bankDeg).toBeCloseTo(5, 0);
    // Drag immediately in the same gesture without extra undo checkpoint
    engine.applyGizmoDrag('move_xz', [0.5, 0.2, 2.75], false);
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points[1].position[2]).toBeCloseTo(2.75, 2);
    // Single undo removes BOTH the drag and the inserted point!
    engine.undo();
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(2);

    // 3. Hovering on the LAST point of an open spline picks `spline_extend` (`end: 'end'`)
    const [endX, endY] = projectNdc([2, 0.62, 2]);
    const endCand = gizmos.pickCtrlInsertCandidate(
      endX,
      endY,
      cam,
      engine.getActiveHole(),
      spSel,
      1.6
    );
    expect(endCand).toMatchObject({
      kind: 'spline_extend',
      splineId: 'sp-ctrl',
      end: 'end',
    });
    expect(endCand!.position[0]).toBeGreaterThan(2.5);
    gizmos.setCtrlInsertPreview(endCand, cam);
    const createdEnd = engine.applyCtrlInsertCandidate(endCand!, true);
    expect(createdEnd!.selection).toEqual({
      kind: 'spline_point',
      id: 'sp-ctrl',
      subIndex: 2,
    });
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(3);

    // 4. Hovering on the FIRST point of an open spline picks `spline_extend` (`end: 'start'`)
    const [startX, startY] = projectNdc([-2, 0.22, 2]);
    const startCand = gizmos.pickCtrlInsertCandidate(
      startX,
      startY,
      cam,
      engine.getActiveHole(),
      spSel,
      1.6
    );
    expect(startCand).toMatchObject({
      kind: 'spline_extend',
      splineId: 'sp-ctrl',
      end: 'start',
    });
    expect(startCand!.position[0]).toBeLessThan(-2.5);
    const createdStart = engine.applyCtrlInsertCandidate(startCand!, true);
    expect(createdStart!.selection).toEqual({
      kind: 'spline_point',
      id: 'sp-ctrl',
      subIndex: 0,
    });
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(4);

    // 5. Hovering on a polygon's curved quadratic Bezier edge picks `polygon_insert` ONLY when that polygon is selected!
    const [polyX, polyY] = projectNdc([2.3, 0.26, -2]);
    expect(
      gizmos.pickCtrlInsertCandidate(polyX, polyY, cam, engine.getActiveHole(), spSel, 1.6)
    ).toBeNull();
    const polyCand = gizmos.pickCtrlInsertCandidate(
      polyX,
      polyY,
      cam,
      engine.getActiveHole(),
      pgSel,
      1.6
    );
    expect(polyCand).toMatchObject({
      kind: 'polygon_insert',
      polyId: 'pg-ctrl',
      edgeIndex: 1,
    });
    const createdVert = engine.applyCtrlInsertCandidate(polyCand!, true);
    expect(createdVert!.selection).toEqual({
      kind: 'polygon_vertex',
      id: 'pg-ctrl',
      subIndex: 2,
    });
    const updatedPoly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-ctrl')!;
    expect(updatedPoly.vertices).toHaveLength(5);
    expect(updatedPoly.vertices[1].curveControl).toBeDefined();
    expect(updatedPoly.vertices[2].curveControl).toBeDefined();
    expect(updatedPoly.vertices[2].x).toBeCloseTo(2.3, 1);

    // 6. Alt/Option + Hover/Click on a spline point (> 2 pts) ONLY targets the selected spline!
    const spNow = engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!;
    expect(spNow.points).toHaveLength(4);
    const pt2 = spNow.points[2].position;
    const [remSpX, remSpY] = projectNdc([pt2[0], pt2[1] + 0.22, pt2[2]]);
    expect(
      gizmos.pickAltRemoveCandidate(remSpX, remSpY, cam, engine.getActiveHole(), pgSel, 1.6)
    ).toBeNull();
    const remSpCand = gizmos.pickAltRemoveCandidate(
      remSpX,
      remSpY,
      cam,
      engine.getActiveHole(),
      spSel,
      1.6
    );
    expect(remSpCand).toMatchObject({
      kind: 'spline_point',
      splineId: 'sp-ctrl',
      pointIndex: 2,
    });
    gizmos.setAltRemovePreview(remSpCand, cam);
    expect(engine.applyAltRemoveCandidate(remSpCand!)).toBe(true);
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(3);

    // Removing down to 2 points prevents further removal (pickAltRemoveCandidate returns null!)
    const pt1 = engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points[1].position;
    const [remSp2X, remSp2Y] = projectNdc([pt1[0], pt1[1] + 0.22, pt1[2]]);
    const remSpCand2 = gizmos.pickAltRemoveCandidate(
      remSp2X,
      remSp2Y,
      cam,
      engine.getActiveHole(),
      spSel,
      1.6
    );
    expect(engine.applyAltRemoveCandidate(remSpCand2!)).toBe(true);
    expect(engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points).toHaveLength(2);
    const pt0 = engine.getActiveHole().splines.find((s) => s.id === 'sp-ctrl')!.points[0].position;
    const [minSpX, minSpY] = projectNdc([pt0[0], pt0[1] + 0.22, pt0[2]]);
    expect(
      gizmos.pickAltRemoveCandidate(
        minSpX,
        minSpY,
        cam,
        engine.getActiveHole(),
        spSel,
        1.6
      )
    ).toBeNull();

    // 7. Alt/Option + Hover/Click on a polygon vertex (> 3 verts) ONLY targets the selected polygon!
    const [remPgX, remPgY] = projectNdc([2.3, 0.28, -2]);
    expect(
      gizmos.pickAltRemoveCandidate(remPgX, remPgY, cam, engine.getActiveHole(), spSel, 1.6)
    ).toBeNull();
    const remPgCand = gizmos.pickAltRemoveCandidate(
      remPgX,
      remPgY,
      cam,
      engine.getActiveHole(),
      pgSel,
      1.6
    );
    expect(remPgCand).toMatchObject({
      kind: 'polygon_vertex',
      polyId: 'pg-ctrl',
      vertexIndex: 2,
    });
    expect(engine.applyAltRemoveCandidate(remPgCand!)).toBe(true);
    expect(engine.getActiveHole().polygons.find((p) => p.id === 'pg-ctrl')!.vertices).toHaveLength(4);
    engine.undo();
    expect(engine.getActiveHole().polygons.find((p) => p.id === 'pg-ctrl')!.vertices).toHaveLength(5);

    gizmos.setAltRemovePreview(null, null);
    gizmos.setCtrlInsertPreview(null, null);
    gizmos.dispose();
  });

  it('edits spline mouth modes, per-point fillAngleDeg, and wide pipe bank angles in CourseDesignerEngine', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Pipe Mouths Designer'),
      createMemoryStorage()
    );
    engine.setSplineProfile('half_pipe');
    const spId = engine.placeOrExtendSplineAt([0, 0.2, 0]);
    const sp = engine.getActiveHole().splines.find((s) => s.id === spId)!;
    expect(sp.startMouth).toBe('shaped');
    expect(sp.endMouth).toBe('shaped');
    expect(sp.points[0].fillAngleDeg).toBe(180);

    // Edit mouths & bulk fill angle at spline level
    engine.setSelection({ kind: 'spline', id: spId });
    engine.updateSelected({
      startMouth: 'ledge',
      endMouth: 'closed',
      allFillAngleDeg: 270,
    });
    expect(sp.startMouth).toBe('ledge');
    expect(sp.endMouth).toBe('closed');
    expect(sp.endCapBumper).toBe(true);
    expect(sp.startCapBumper).toBe(false);
    expect(sp.points.every((p) => p.fillAngleDeg === 270)).toBe(true);

    // Edit individual point fillAngleDeg (360°) & bankDeg (+110°)
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 1 });
    engine.updateSelected({ fillAngleDeg: 360, bankDeg: 110 });
    expect(sp.points[1].fillAngleDeg).toBe(360);
    expect(sp.points[1].bankDeg).toBe(110);

    // Insert a midpoint between pt0 (270°) and pt1 (360°) -> smoothly interpolates fillAngleDeg (315°)!
    engine.setSelection({ kind: 'spline_point', id: spId, subIndex: 0 });
    engine.insertSubPointOnSelected();
    expect(sp.points[1].fillAngleDeg).toBe(315);
  });

  it('places Loop presets and edits exitAngleDeg, skew, and wood_bumper surfaces on pieces and polygons', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Loops & Wood Designer'),
      createMemoryStorage()
    );
    engine.setPiecePreset('loop');
    const loopId = engine.placeModularPieceAt([0, 0, -4], 0, true);
    const loopPiece = engine.getActiveHole().pieces.find((p) => p.id === loopId)!;
    expect(loopPiece.exitAngleDeg).toBe(360);
    expect(loopPiece.skew).toBeCloseTo(1.75, 2);
    expect(loopPiece.surface).toBe('wood_bumper');

    engine.setSelection({ kind: 'piece', id: loopId });
    engine.updateSelected({ exitAngleDeg: 90, skew: -1.2, surface: 'fairway' });
    expect(loopPiece.exitAngleDeg).toBe(90);
    expect(loopPiece.skew).toBeCloseTo(-1.2, 2);
    expect(loopPiece.surface).toBe('fairway');

    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([3, 0, 0]);
    engine.setSelection({ kind: 'polygon', id: polyId });
    engine.updateSelected({ surface: 'wood_bumper' });
    const poly = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    expect(poly.surface).toBe('wood_bumper');
  });

  it('auto-matches entryAngleDeg on socket attachment for smooth multi-piece ramps and split loops', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Pitched Continuation Test'),
      createMemoryStorage()
    );

    // 1. Place a Jump Ramp (0° -> 35° saved cleanly as effective parameters, no slopeProfile!)
    engine.setPiecePreset('launch_ramp');
    const ramp1Id = engine.placeModularPieceAt([0, 0, -4], 0, true);
    const ramp1 = engine.getActiveHole().pieces.find((p) => p.id === ramp1Id)!;
    expect(ramp1.kind).toBe('straight');
    expect(ramp1.slopeProfile).toBeUndefined();
    expect(ramp1.entryAngleDeg).toBe(0);
    expect(ramp1.exitAngleDeg).toBe(35);

    const exit1 = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === ramp1Id && s.socket.name === 'exit'
    )!.socket;
    expect(exit1.pitchDeg).toBeCloseTo(35, 1);

    // 2. Attach a plain Track to ramp1's 35° exit -> auto-continues straight at 35° -> 35°!
    engine.setPiecePreset('straight');
    const midId = engine.placeModularPieceAt(exit1.position, 0, false);
    const mid = engine.getActiveHole().pieces.find((p) => p.id === midId)!;
    expect(mid.entryAngleDeg).toBeCloseTo(35, 1);
    expect(mid.exitAngleDeg).toBeCloseTo(35, 1);

    // 3. Attach a Crest piece to mid's 35° exit and level off smoothly to 0°!
    const exit2 = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === midId && s.socket.name === 'exit'
    )!.socket;
    const crestId = engine.placeModularPieceAt(exit2.position, 0, false);
    engine.setSelection({ kind: 'piece', id: crestId });
    engine.updateSelected({ trackShape: 'crest' });
    const crest = engine.getActiveHole().pieces.find((p) => p.id === crestId)!;
    expect(crest.entryAngleDeg).toBeCloseTo(35, 1);
    expect(crest.exitAngleDeg).toBeUndefined();

    // 4. Verify a ball rolls smoothly up the entire 3-piece chain (0°->35° + 35°->35° + 35°->0°)!
    const exit3 = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === crestId && s.socket.name === 'exit'
    )!.socket;
    expect(exit3.pitchDeg).toBeCloseTo(0, 1);
    expect(exit3.position[1]).toBeGreaterThan(2.5);

    // Attach flat landing green onto exit3 (0°) -> stays dead flat (0° -> 0°)!
    engine.setPiecePreset('straight');
    const topId = engine.placeModularPieceAt(exit3.position, 0, false);
    const top = engine.getActiveHole().pieces.find((p) => p.id === topId)!;
    expect(top.entryAngleDeg).toBeUndefined();
    expect(top.exitAngleDeg).toBeUndefined();
    expect(top.position[1]).toBeCloseTo(exit3.position[1], 3);

    // 5. Split 2-piece 360° loop: 0°->180° half-loop + attached piece continuing from 180° -> 360°!
    engine.setPiecePreset('straight');
    const half1Id = engine.placeModularPieceAt([5, 0, 0], 0, true);
    engine.setSelection({ kind: 'piece', id: half1Id });
    engine.updateSelected({ entryAngleDeg: 0, exitAngleDeg: 180, length: 3.75, skew: 0.9 });
    const half1Exit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === half1Id && s.socket.name === 'exit'
    )!.socket;
    expect(half1Exit.pitchDeg).toBeCloseTo(180, 1);

    const half2Id = engine.placeModularPieceAt(half1Exit.position, 0, false);
    const half2 = engine.getActiveHole().pieces.find((p) => p.id === half2Id)!;
    expect(half2.entryAngleDeg).toBeCloseTo(180, 1);
    expect(half2.exitAngleDeg).toBeCloseTo(180, 1);
    engine.setSelection({ kind: 'piece', id: half2Id });
    engine.updateSelected({ exitAngleDeg: 360, length: 3.75, skew: 0.9 });
    const half2Exit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === half2Id && s.socket.name === 'exit'
    )!.socket;
    // Returns cleanly back to ground level y ≈ 0 at x ≈ 5 + 1.8 = 6.8!
    expect(half2Exit.position[1]).toBeCloseTo(0, 2);
    expect(half2Exit.position[0]).toBeCloseTo(6.8, 2);
  });

  it('magnetically snaps track pieces by entry or exit when dragging, restores pose when dragging past, and opens walls on drop', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Drag Snap Test'),
      createMemoryStorage()
    );
    const starter = engine.getActiveHole().pieces[0];
    // Give starter a 90° curve so its exit is rotated (-90° yaw) and capped!
    engine.setSelection({ kind: 'piece', id: starter.id });
    engine.updateSelected({ angleDeg: 90, bumperFront: true });
    const starterExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === starter.id && s.socket.name === 'exit'
    )!.socket;

    // 1. Place a detached straight piece far away (yaw = 0, back capped)
    engine.setPiecePreset('straight');
    const freeId = engine.placeModularPieceAt([8, 0, 2], 0, true);
    const free = engine.getActiveHole().pieces.find((p) => p.id === freeId)!;
    engine.setSelection({ kind: 'piece', id: freeId });
    engine.updateSelected({ bumperBack: true, bumperFront: true });

    // Start dragging `free` near starter's rotated exit socket -> snaps entry to exit!
    engine.beginDragUndo();
    engine.applyGizmoDrag(
      'move_xz',
      [starterExit.position[0] + 0.25, 0, starterExit.position[2] - 0.15],
      false
    );
    expect(free.position[0]).toBeCloseTo(starterExit.position[0], 3);
    expect(free.position[2]).toBeCloseTo(starterExit.position[2], 3);
    expect(free.yawDeg).toBeCloseTo(starterExit.yawDeg, 1);
    // While still mid-drag, target's front cap hasn't been destructively removed yet
    expect(starter.bumperFront).toBe(true);

    // 2. Continue dragging past starter (away by > 1m) -> restores baseline yaw (0°) cleanly!
    engine.applyGizmoDrag('move_xz', [6, 0, 0], false);
    expect(free.yawDeg).toBeCloseTo(0, 1);
    expect(free.position[0]).toBeCloseTo(6, 2);
    expect(starter.bumperFront).toBe(true);

    // 3. Drag back onto starter's exit and drop (`endDragUndo`) -> snaps & opens mated caps!
    engine.applyGizmoDrag(
      'move_xz',
      [starterExit.position[0] + 0.2, 0, starterExit.position[2] + 0.1],
      false
    );
    engine.endDragUndo();
    expect(free.position[0]).toBeCloseTo(starterExit.position[0], 3);
    expect(free.position[2]).toBeCloseTo(starterExit.position[2], 3);
    expect(free.bumperBack).toBe(false);
    expect(starter.bumperFront).toBe(false);

    // 4. Dragging a second piece so its EXIT meets another piece's ENTRY snaps exit-to-entry!
    const targetId = engine.placeModularPieceAt([-6, 0, -4], 0, true);
    const targetEntry = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === targetId && s.socket.name === 'entry'
    )!.socket;
    const feederId = engine.placeModularPieceAt([-6, 0, 5], 0, true);
    const feeder = engine.getActiveHole().pieces.find((p) => p.id === feederId)!;
    engine.setSelection({ kind: 'piece', id: feederId });
    // Position feeder so its exit (at z - 3.2) lands within snapRadius of targetEntry (z = -4)
    engine.beginDragUndo();
    engine.applyGizmoDrag('move_xz', [-6.2, 0, -0.6], false);
    engine.endDragUndo();
    const feederExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === feederId && s.socket.name === 'exit'
    )!.socket;
    expect(feederExit.position[0]).toBeCloseTo(targetEntry.position[0], 3);
    expect(feederExit.position[2]).toBeCloseTo(targetEntry.position[2], 3);
    expect(feeder.bumperFront).toBe(false);

    // 5. Holding Alt (`suppressSnap = true`) allows free placement right next to a socket
    engine.beginDragUndo();
    engine.applyGizmoDrag('move_xz', [-6.25, 0, -0.5], false, true);
    engine.endDragUndo();
    expect(feeder.position[0]).toBeCloseTo(-6.25, 2);
  });

  it('removes connecting walls when snapping tracks with non-matching entry angles and previews snap attachment points before clicking', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Non-Matching Pitch Wall Removal & Preview'),
      createMemoryStorage()
    );
    const starter = engine.getActiveHole().pieces[0];
    // Explicitly toggle Front Cap via inspector (sets both bumperFront & bumperFrontHeight)
    engine.setSelection({ kind: 'piece', id: starter.id });
    engine.updateSelected({ bumperFront: true });
    expect(starter.bumperFront).toBe(true);
    expect(starter.bumperFrontHeight).toBeGreaterThan(0.05);

    const starterExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === starter.id && s.socket.name === 'exit'
    )!.socket;

    // 1. Placement hover preview BEFORE clicking highlights starter's exit socket!
    engine.setPiecePreset('hill'); // Arch Hill: entryAngleDeg = 24° (non-matching with 0°!)
    const hoverPreview = engine.previewPlacementSnap([
      starterExit.position[0] + 0.15,
      0,
      starterExit.position[2] - 0.2,
    ]);
    expect(hoverPreview).not.toBeNull();
    expect(hoverPreview!.kind).toBe('socket');
    expect(hoverPreview!.position[0]).toBeCloseTo(starterExit.position[0], 3);
    expect(hoverPreview!.position[2]).toBeCloseTo(starterExit.position[2], 3);
    expect(hoverPreview!.width).toBeCloseTo(starterExit.width, 2);
    // Holding Shift suppresses placement snap preview
    expect(
      engine.previewPlacementSnap(
        [starterExit.position[0] + 0.15, 0, starterExit.position[2] - 0.2],
        true
      )
    ).toBeNull();

    // Verify DesignerGizmos renders & hides the snap highlight cleanly
    const gizmos = new DesignerGizmos();
    gizmos.rebuild(engine.getActiveHole(), null, 'place_piece', true);
    gizmos.setSnapPreview(hoverPreview);
    gizmos.setSnapPreview(null);
    gizmos.dispose();

    // 2. Place the non-matching 24° Arch Hill onto starter's capped 0° exit -> clears BOTH bumperFront & bumperFrontHeight!
    const hillId = engine.placeModularPieceAt(
      [starterExit.position[0] + 0.15, 0, starterExit.position[2] - 0.2],
      0,
      false
    );
    const hill = engine.getActiveHole().pieces.find((p) => p.id === hillId)!;
    expect(hill.entryAngleDeg).toBe(24);
    expect(starter.bumperFront).toBe(false);
    expect(starter.bumperFrontHeight).toBe(0);

    // 3. Also snap a 24° pitched track directly onto a walled polygon edge -> compiler MUST cut the doorway!
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([8, 0, 0]);
    const poly = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    // Polygon front (-Z) edge is around z = -1.8..-2.2; hover near z = -2.1 -> wall snap preview!
    engine.setPiecePreset('hill');
    const wallPreview = engine.previewPlacementSnap([8, 0, -2.15]);
    expect(wallPreview?.kind).toBe('wall');
    const wallHillId = engine.placeModularPieceAt([8, 0, -2.15], 0, false);
    const wallHill = engine.getActiveHole().pieces.find((p) => p.id === wallHillId)!;
    expect(wallHill.entryAngleDeg).toBe(24);

    // Compile the hole and confirm ZERO bumper wall blocks the seam between starter & hill
    // AND ZERO bumper wall blocks the doorway between the polygon and wallHill!
    const compiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    const blockingStarterSeam = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'wood_bumper') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      const cy = (t.a[1] + t.b[1] + t.c[1]) / 3;
      return (
        Math.abs(cx - starterExit.position[0]) < 0.7 &&
        Math.abs(cz - starterExit.position[2]) < 0.12 &&
        cy > 0.01 &&
        cy < 0.2
      );
    });
    expect(blockingStarterSeam).toHaveLength(0);

    const blockingPolyWall = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'wood_bumper') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      const cy = (t.a[1] + t.b[1] + t.c[1]) / 3;
      return (
        Math.abs(cx - wallHill.position[0]) < 0.7 &&
        Math.abs(cz - wallHill.position[2]) < 0.14 &&
        cy > 0.01 &&
        cy < 0.2 &&
        Math.abs(t.normal[2]) > 0.7
      );
    });
    expect(blockingPolyWall).toHaveLength(0);
    expect(poly.vertices.length).toBeGreaterThanOrEqual(3);
    compiled.dispose();
  });

  it('places whole-object drag handles for drawn paths and drawn shapes at their center of gravity', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);

    // 1. Drawn spline path with 3 points -> centroid is (4, 0, -2), not node #0 (0, 0, 0)
    const hole = engine.getActiveHole();
    const spId = 'sp-centroid-test';
    hole.splines.push({
      id: spId,
      surface: 'fairway',
      thickness: 0.4,
      points: [
        { position: [0, 0, 0], width: 2, bankDeg: 0, leftBumper: true, rightBumper: true },
        { position: [6, 0, 0], width: 2, bankDeg: 0, leftBumper: true, rightBumper: true },
        { position: [6, 0, -6], width: 2, bankDeg: 0, leftBumper: true, rightBumper: true },
      ],
    });
    const sp = hole.splines.find((s) => s.id === spId)!;
    expect(getSplineHandlePosition(sp)).toEqual([4, 0, -2]);

    // Dragging the whole spline by its centroid handle shifts every node cleanly by (+1, 0, +1)
    engine.setSelection({ kind: 'spline', id: spId });
    engine.moveSelectedTo([5, 0, -1], false);
    const spAfter = engine.getActiveHole().splines.find((s) => s.id === spId)!;
    expect(spAfter.points[0].position).toEqual([1, 0, 1]);
    expect(spAfter.points[1].position).toEqual([7, 0, 1]);
    expect(spAfter.points[2].position).toEqual([7, 0, -5]);
    expect(getSplineHandlePosition(spAfter)).toEqual([5, 0, -1]);

    // 2. Drawn polygon starting at (1, 0, 1) -> centroid is (3, 0, 0), not vertex #0 (1, 0, 1)
    engine.setPolygonDrawOptions({ mode: 'draw' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([1, 0, 1], true);
    engine.placePolygonAt([4, 0, 1], true);
    engine.placePolygonAt([4, 0, -2], true);
    const poly = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    expect(poly.position).toEqual([1, 0, 1]);
    expect(getPolygonHandlePosition(poly)).toEqual([3, 0, 0]);

    // Dragging the whole polygon by its centroid handle shifts poly.position by (+1, 0, +1)
    engine.setSelection({ kind: 'polygon', id: polyId });
    engine.moveSelectedTo([4, 0, 1], false);
    const polyAfter = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    expect(polyAfter.position).toEqual([2, 0, 2]);
    expect(getPolygonHandlePosition(polyAfter)).toEqual([4, 0, 1]);

    // Verify DesignerGizmos builds cleanly with centroid handles for both spline & polygon
    const gizmos = new DesignerGizmos();
    gizmos.rebuild(engine.getActiveHole(), { kind: 'spline', id: spId }, 'select', true);
    gizmos.rebuild(engine.getActiveHole(), { kind: 'polygon', id: polyId }, 'select', true);
    gizmos.dispose();
  });

  it('snaps shape nodes tightly to nearby shape vertices, shape lines, and track edges without being sticky', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, true);

    // Clear starter pieces to set up deterministic targets
    const h = engine.getActiveHole();
    h.pieces = [
      {
        id: 'track-1',
        kind: 'straight',
        position: [0, 0.25, 0],
        yawDeg: 0,
        length: 4,
        width: 2,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: true,
        bumperFront: true,
        bumperBack: true,
      },
    ];
    h.polygons = [
      {
        id: 'green-a',
        position: [4, 0.15, 0],
        surface: 'fairway',
        thickness: 0.4,
        vertices: [
          { x: 0, z: 0, bumperToNext: true },
          { x: 3, z: 0, bumperToNext: true },
          { x: 3, z: -3, bumperToNext: true },
          { x: 0, z: -3, bumperToNext: true },
        ],
      },
      {
        id: 'green-b',
        position: [2, 0, -5],
        surface: 'fairway',
        thickness: 0.4,
        vertices: [
          { x: 0, z: 0, bumperToNext: true },
          { x: 2, z: 0, bumperToNext: true },
          { x: 2, z: -2, bumperToNext: true },
          { x: 0, z: -2, bumperToNext: true },
        ],
      },
    ];

    // 1. Drag green-b vertex 0 within 0.15 m of green-a corner (4, 0.15, -3) -> snaps to shape_vertex + matches Y!
    engine.setSelection({ kind: 'polygon_vertex', id: 'green-b', subIndex: 0 });
    engine.beginDragUndo();
    engine.moveSelectedTo([4.12, 0, -3.1], false);
    let bVert0 = engine.getActiveHole().polygons.find((p) => p.id === 'green-b')!.vertices[0];
    expect(2 + bVert0.x).toBeCloseTo(4, 2);
    expect(-5 + bVert0.z).toBeCloseTo(-3, 2);
    expect(bVert0.y).toBeCloseTo(0.15, 2);
    expect(engine.getActiveDragSnapPreview()?.kind).toBe('point');

    // 2. Drag within 0.10 m of green-a's south edge (x = 5.5, z = -3) -> snaps onto shape_edge line!
    engine.moveSelectedTo([5.5, 0, -3.11], false);
    bVert0 = engine.getActiveHole().polygons.find((p) => p.id === 'green-b')!.vertices[0];
    expect(2 + bVert0.x).toBeCloseTo(5.5, 2);
    expect(-5 + bVert0.z).toBeCloseTo(-3, 2);
    expect(engine.getActiveDragSnapPreview()?.kind).toBe('wall');

    // 3. Drag within 0.10 m of track-1's right side edge (x = 1, y = 0.25, z = -2) -> snaps onto track_edge + matches Y!
    engine.moveSelectedTo([1.11, 0, -2.0], false);
    bVert0 = engine.getActiveHole().polygons.find((p) => p.id === 'green-b')!.vertices[0];
    expect(2 + bVert0.x).toBeCloseTo(1.0, 2);
    expect(-5 + bVert0.z).toBeCloseTo(-2.0, 2);
    expect(bVert0.y).toBeCloseTo(0.25, 2);
    expect(engine.getActiveDragSnapPreview()?.kind).toBe('wall');

    // 4. Drag just outside the tight snap zone (0.30 m from track-1 right edge) -> does NOT snap!
    engine.moveSelectedTo([1.3, 0, -2.0], false);
    bVert0 = engine.getActiveHole().polygons.find((p) => p.id === 'green-b')!.vertices[0];
    expect(2 + bVert0.x).toBeCloseTo(1.3, 2);
    expect(engine.getActiveDragSnapPreview()).toBeNull();

    // 5. Alt/suppressSnap disables snapping even 0.05 m from a corner
    engine.moveSelectedTo([4.05, 0, -3.05], false, true);
    bVert0 = engine.getActiveHole().polygons.find((p) => p.id === 'green-b')!.vertices[0];
    expect(2 + bVert0.x).toBeCloseTo(4.05, 2);
    expect(-5 + bVert0.z).toBeCloseTo(-3.05, 2);
    expect(engine.getActiveDragSnapPreview()).toBeNull();
    engine.endDragUndo();

    // 6. Direct helper check: track corner wins over edge within 0.22 m
    const cornerHit = findNearestShapeVertexSnapTarget(
      engine.getActiveHole(),
      [1.14, 0.25, -4.1],
      { excludePolygonId: 'green-b' }
    );
    expect(cornerHit?.kind).toBe('track_corner');
    expect(cornerHit?.position[0]).toBeCloseTo(1, 2);
    expect(cornerHit?.position[2]).toBeCloseTo(-4, 2);

    // 7. Drawing a new polygon starting near track-1's left edge snaps its first vertex cleanly onto the track
    engine.setTool('place_polygon');
    engine.setPolygonDrawOptions({ mode: 'draw' });
    engine.setPolygonPreset('fairway_green');
    const preview = engine.previewPlacementSnap([-1.09, 0.25, -2.0]);
    expect(preview?.kind).toBe('wall');
    const drawnId = engine.placePolygonAt([-1.09, 0.25, -2.0]);
    const drawn = engine.getActiveHole().polygons.find((p) => p.id === drawnId)!;
    expect(drawn.position[0]).toBeCloseTo(-1.0, 2);
    expect(drawn.position[1]).toBeCloseTo(0.25, 2);
    expect(drawn.position[2]).toBeCloseTo(-2.0, 2);
  });

  it('triangulates polygon surfaces to minimize individual triangle edge lengths', () => {
    // 1. Narrow horizontal diamond: short vertical diagonal (1.6 m) MUST beat long horizontal diagonal (8.0 m)
    const diamond = [
      { x: -4, z: 0 },
      { x: 0, z: -0.8 },
      { x: 4, z: 0 },
      { x: 0, z: 0.8 },
    ];
    const diamondTris = triangulatePolygonXZ(diamond);
    expect(diamondTris).toHaveLength(2);
    const maxDiamondEdge = Math.max(
      ...diamondTris.flatMap(([a, b, c]) => [
        Math.hypot(diamond[a].x - diamond[b].x, diamond[a].z - diamond[b].z),
        Math.hypot(diamond[b].x - diamond[c].x, diamond[b].z - diamond[c].z),
        Math.hypot(diamond[c].x - diamond[a].x, diamond[c].z - diamond[a].z),
      ])
    );
    // Outer edges are ~4.08 m, short diagonal is 1.6 m (never the 8.0 m spanning diagonal!)
    expect(maxDiamondEdge).toBeLessThan(4.2);

    // 2. Elongated 10m x 1.5m corridor with vertices every 2m along both long sides:
    //    no diagonal should cut end-to-end across the corridor!
    const corridor = [
      { x: 0, z: 0 },
      { x: 2, z: 0 },
      { x: 4, z: 0 },
      { x: 6, z: 0 },
      { x: 8, z: 0 },
      { x: 10, z: 0 },
      { x: 10, z: 1.5 },
      { x: 8, z: 1.5 },
      { x: 6, z: 1.5 },
      { x: 4, z: 1.5 },
      { x: 2, z: 1.5 },
      { x: 0, z: 1.5 },
    ];
    const corridorTris = triangulatePolygonXZ(corridor);
    expect(corridorTris).toHaveLength(corridor.length - 2);
    let triAreaSum = 0;
    let maxCorridorEdge = 0;
    for (const [ia, ib, ic] of corridorTris) {
      const a = corridor[ia];
      const b = corridor[ib];
      const c = corridor[ic];
      const area2 = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      expect(area2).toBeGreaterThan(0);
      triAreaSum += area2 * 0.5;
      maxCorridorEdge = Math.max(
        maxCorridorEdge,
        Math.hypot(a.x - b.x, a.z - b.z),
        Math.hypot(b.x - c.x, b.z - c.z),
        Math.hypot(c.x - a.x, c.z - a.z)
      );
    }
    expect(triAreaSum).toBeCloseTo(15, 5);
    // Max diagonal across a 2m x 1.5m cell is 2.5 m (well under 3.0 m, vs ~10 m for naive fan/ear-clipping!)
    expect(maxCorridorEdge).toBeLessThan(2.6);

    // 3. Concave L-shape preserves exact area & positive winding
    const lShape = [
      { x: 0, z: 0 },
      { x: 6, z: 0 },
      { x: 6, z: 2 },
      { x: 2, z: 2 },
      { x: 2, z: 6 },
      { x: 0, z: 6 },
    ];
    const lTris = triangulatePolygonXZ(lShape);
    expect(lTris).toHaveLength(lShape.length - 2);
    const lArea = lTris.reduce((acc, [ia, ib, ic]) => {
      const a = lShape[ia];
      const b = lShape[ib];
      const c = lShape[ic];
      const area2 = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      expect(area2).toBeGreaterThan(0);
      return acc + area2 * 0.5;
    }, 0);
    expect(lArea).toBeCloseTo(20, 5);
  });

  it('rotates all selection types via rotateSelectedBy (Q/E) and disables grid+socket snapping with Alt (suppressSnap)', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0.5, true);

    const hole = engine.getActiveHole();
    const pieceId = hole.pieces[0].id;
    // Rotate modular piece
    engine.setSelection({ kind: 'piece', id: pieceId });
    expect(engine.rotateSelectedBy(15)).toBe(true);
    expect(engine.getActiveHole().pieces[0].yawDeg).toBeCloseTo(15, 1);

    // Rotate solid primitive
    const solidId = engine.placeSolidAt([3, 0, 0]);
    engine.setSelection({ kind: 'solid', id: solidId });
    expect(engine.rotateSelectedBy(-15)).toBe(true);
    expect(engine.getActiveHole().solids?.find((s) => s.id === solidId)?.yawDeg).toBeCloseTo(-15, 1);

    // Rotate drawn polygon 90° around its centroid
    engine.setPolygonDrawOptions({ mode: 'draw' });
    engine.setPolygonPreset('fairway_green');
    const polyId = engine.placePolygonAt([4, 0, 0], true);
    engine.placePolygonAt([8, 0, 0], true);
    engine.placePolygonAt([8, 0, -2], true);
    engine.setSelection({ kind: 'polygon', id: polyId });
    const centroidBefore = getPolygonHandlePosition(
      engine.getActiveHole().polygons.find((p) => p.id === polyId)!
    );
    expect(engine.rotateSelectedBy(90)).toBe(true);
    const polyAfter = engine.getActiveHole().polygons.find((p) => p.id === polyId)!;
    const centroidAfter = getPolygonHandlePosition(polyAfter);
    expect(centroidAfter[0]).toBeCloseTo(centroidBefore[0], 2);
    expect(centroidAfter[2]).toBeCloseTo(centroidBefore[2], 2);
    // Vertex 0 moved cleanly off its original X/Z after 90° rotation
    expect(Math.hypot(polyAfter.vertices[0].x, polyAfter.vertices[0].z)).toBeGreaterThan(0.5);

    // Dragging with suppressSnap = true disables BOTH gridSnap (0.5m) AND socket/vertex snapping!
    engine.setSelection({ kind: 'polygon_vertex', id: polyId, subIndex: 0 });
    engine.moveSelectedTo([4.13, 0, -0.17], true, true);
    const v0 = engine.getActiveHole().polygons.find((p) => p.id === polyId)!.vertices[0];
    expect(polyAfter.position[0] + v0.x).toBeCloseTo(4.13, 2);
    expect(polyAfter.position[2] + v0.z).toBeCloseTo(-0.17, 2);
  });

  it('maintains per-player entity-scoped undo/redo in multiplayer and surfaces conflict errors without clobbering peers', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);
    engine.setCollaborativeState(true, 'Alice');

    const pieceAId = engine.getActiveHole().pieces[0].id;
    const pieceBId = engine.placeModularPieceAt([5, 0, 0], 0, true);
    const pieceBInitialX = engine.getActiveHole().pieces.find((p) => p.id === pieceBId)!.position[0];

    // Alice moves Piece A to x = 2
    engine.setSelection({ kind: 'piece', id: pieceAId });
    engine.moveSelectedTo([2, 0, 3.2], true, true);
    expect(engine.getActiveHole().pieces.find((p) => p.id === pieceAId)!.position[0]).toBeCloseTo(2, 2);

    // Peer Bob moves Piece B to x = 9 and syncs remotely
    const remoteCourse1 = JSON.parse(JSON.stringify(engine.getCourse()));
    remoteCourse1.holes[0].pieces.find((p: { id: string }) => p.id === pieceBId).position[0] = 9;
    engine.applyRemoteCourse(remoteCourse1, 0, 99, 'Bob');

    // Alice undoes her edit to Piece A -> Piece A reverts to 0, while Bob's Piece B stays at x = 9!
    const undoOk = engine.undoWithResult();
    expect(undoOk.ok).toBe(true);
    expect(engine.getActiveHole().pieces.find((p) => p.id === pieceAId)!.position[0]).toBeCloseTo(0, 2);
    expect(engine.getActiveHole().pieces.find((p) => p.id === pieceBId)!.position[0]).toBeCloseTo(9, 2);

    // Now Alice edits Piece A again, then Bob ALSO edits Piece A -> conflict!
    engine.setSelection({ kind: 'piece', id: pieceAId });
    engine.moveSelectedTo([3, 0, 3.2], true, true);
    const remoteCourse2 = JSON.parse(JSON.stringify(engine.getCourse()));
    remoteCourse2.holes[0].pieces.find((p: { id: string }) => p.id === pieceAId).position[0] = -4;
    engine.applyRemoteCourse(remoteCourse2, 0, 105, 'Bob');

    // Alice hits undo -> refused with conflict error, Bob's x = -4 is NOT clobbered!
    const conflictRes = engine.undoWithResult();
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.conflict).toBe(true);
    expect(conflictRes.message).toMatch(/another player/i);
    expect(engine.getActiveHole().pieces.find((p) => p.id === pieceAId)!.position[0]).toBeCloseTo(-4, 2);
    expect(pieceBInitialX).toBeCloseTo(5, 2);
  });

  it('shows controls/vertices only for selected objects, highlights hovered objects, and avoids unintended stone walls', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);
    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('dirt_path');
    const dirtId = engine.placePolygonAt([4, 0, 0]);

    // Switching dirt path from Rock Wall to Wood Bumper resets stone bumperMaterial -> wood_bumper (no gray walls!)
    engine.setSelection({ kind: 'polygon', id: dirtId });
    engine.updateSelected({ borderStyle: 'bumper' });
    const dirtPoly = engine.getActiveHole().polygons.find((p) => p.id === dirtId)!;
    expect(dirtPoly.borderStyle).toBe('bumper');
    expect(dirtPoly.bumperMaterial).toBe('wood_bumper');
    const builtDirt = buildPolygonSurface(dirtPoly);
    expect(builtDirt.surfaceTriangles.some((t) => t.material === 'stone')).toBe(false);
    expect(builtDirt.surfaceTriangles.some((t) => t.material === 'wood_bumper')).toBe(true);

    // Unselected objects show ZERO vertex/piece handles in DesignerGizmos; selecting reveals them!
    const gizmos = new DesignerGizmos();
    gizmos.rebuild(engine.getActiveHole(), null, 'select', true);
    let handleCountUnselected = 0;
    gizmos.group.traverse((c) => {
      const sel = (c.userData as { selection?: { kind?: string } })?.selection;
      if (sel?.kind === 'polygon_vertex' || sel?.kind === 'piece') {
        handleCountUnselected++;
      }
    });
    expect(handleCountUnselected).toBe(0);

    gizmos.rebuild(engine.getActiveHole(), { kind: 'polygon', id: dirtId }, 'select', true);
    let vertCountSelected = 0;
    gizmos.group.traverse((c) => {
      const sel = (c.userData as { selection?: { kind?: string; id?: string } })?.selection;
      if (sel?.kind === 'polygon_vertex' && sel.id === dirtId) {
        vertCountSelected++;
      }
    });
    expect(vertCountSelected).toBe(dirtPoly.vertices.length);

    // Hover highlight activates cleanly and describeHoleSelection labels objects
    gizmos.setHoverHighlight(engine.getActiveHole(), { kind: 'polygon', id: dirtId });
    expect(describeHoleSelection(engine.getActiveHole(), { kind: 'polygon', id: dirtId })).toBe('Dirt Path');
    gizmos.setHoverHighlight(null, null);
    gizmos.dispose();
  });

  it('supports per-hole gravity in schema validation, compiler, designer metadata, and physics simulation', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());

    // Default gravity is Earth 9.81 m/s²
    const earthCompiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(earthCompiled.gravity).toBeCloseTo(9.81, 2);

    // Set Moon gravity (1.62 m/s²) on Hole 1
    engine.setHoleMeta({ gravity: 1.62 });
    expect(engine.getActiveHole().gravity).toBeCloseTo(1.62, 2);
    expect(validateCourseDefinition(engine.getCourse()).valid).toBe(true);

    const moonCompiled = compileHole(
      engine.getActiveHole(),
      engine.getCourse().environment.terrainColor
    );
    expect(moonCompiled.gravity).toBeCloseTo(1.62, 2);

    // Simulate identical upward launch on Earth vs Moon gravity: Moon reaches much higher apex!
    const runApex = (compiled: ReturnType<typeof compileHole>): number => {
      const world = new PhysicsWorld({
        triangles: compiled.staticTriangles,
        cups: compiled.cups.map((c) => ({
          id: c.id,
          position: c.position,
          normal: c.normal,
        })),
        oobMinY: -5,
        gravity: compiled.gravity,
      });
      const b = world.spawnBall('b1', [0, 0.2, 0]);
      b.velocity = [0, 3.0, 0];
      b.atRest = false;
      let maxY = b.position[1];
      for (let i = 0; i < 240; i++) {
        world.step(1 / 240);
        if (b.position[1] > maxY) maxY = b.position[1];
      }
      return maxY;
    };

    const earthApex = runApex(earthCompiled);
    const moonApex = runApex(moonCompiled);
    expect(moonApex).toBeGreaterThan(earthApex + 1.0);

    // Setting back to 9.81 cleans up optional field
    engine.setHoleMeta({ gravity: 9.81 });
    expect(engine.getActiveHole().gravity).toBeUndefined();

    // Validation catches out-of-range gravity
    const invalidCourse = JSON.parse(JSON.stringify(engine.getCourse()));
    invalidCourse.holes[0].gravity = 0.05;
    expect(validateCourseDefinition(invalidCourse).valid).toBe(false);

    earthCompiled.dispose();
    moonCompiled.dispose();
  });

  it('supports Ctrl+Click interior slope points on shapes, smooth slope subdivision, Alt+Click removal, and rotation', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);

    const hole = engine.getActiveHole();
    hole.polygons.push({
      id: 'pg-slope',
      position: [0, 0, 0],
      surface: 'fairway',
      thickness: 0.35,
      vertices: [
        { x: -3, z: 3, bumperToNext: true },
        { x: 3, z: 3, bumperToNext: true },
        { x: 3, z: -3, bumperToNext: true },
        { x: -3, z: -3, bumperToNext: true },
      ],
    });

    const gizmos = new DesignerGizmos();
    const cam = new THREE.PerspectiveCamera(50, 1.6, 0.1, 100);
    cam.position.set(0, 10, 0.01);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    // Unselected -> Ctrl-hover inside polygon returns null
    expect(gizmos.pickCtrlInsertCandidate(0, 0, cam, hole, null, 1.6)).toBeNull();

    // Selected -> Ctrl-hover at center (0, 0, 0) picks `polygon_interior_insert`
    const polySel = { kind: 'polygon' as const, id: 'pg-slope' };
    gizmos.rebuild(hole, polySel, 'select', true);
    const insertCand = gizmos.pickCtrlInsertCandidate(0, 0, cam, hole, polySel, 1.6);
    expect(insertCand).toMatchObject({
      kind: 'polygon_interior_insert',
      polyId: 'pg-slope',
    });

    // Apply Ctrl+Click -> inserts interior point and selects `polygon_interior`
    const created = engine.applyCtrlInsertCandidate(insertCand!, true);
    expect(created?.selection).toEqual({
      kind: 'polygon_interior',
      id: 'pg-slope',
      subIndex: 0,
    });

    // Raise interior point to y = 0.8 m -> crisp faceted pyramid (4 triangles, exact peak 0.8 m)
    engine.applyGizmoDrag('move_y', [0, 0.8, 0], true);
    let poly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!;
    expect(poly.interiorPoints).toHaveLength(1);
    expect(poly.interiorPoints![0].y).toBeCloseTo(0.8, 2);
    const faceted = buildPolygonSurface(poly);
    expect(faceted.surfaceTriangles.filter((t) => t.material === 'fairway')).toHaveLength(4);
    expect(samplePolygonSurfaceLocalY(poly, 0, 0)).toBeCloseTo(0.8, 2);
    // Midpoint (1.5, 0) on linear facet is exactly halfway = 0.4 m
    const linearMidY = samplePolygonSurfaceLocalY(poly, 1.5, 0);
    expect(linearMidY).toBeCloseTo(0.4, 2);

    // Toggle Smooth Slope on the interior point -> subdivided C¹ cubic Bezier dome with horizontal rounded top!
    engine.updateSelected({ smooth: true });
    poly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!;
    expect(poly.interiorPoints![0].smooth).toBe(true);
    const smoothBuilt = buildPolygonSurface(poly);
    const smoothFairwayTris = smoothBuilt.surfaceTriangles.filter((t) => t.material === 'fairway');
    expect(smoothFairwayTris.length).toBeGreaterThan(20);
    // Exact peak interpolation (zero overshoot, exact 0.8 m at center)
    expect(samplePolygonSurfaceLocalY(poly, 0, 0)).toBeCloseTo(0.8, 2);
    // Smooth horizontal tangent near peak (0.3 m from center stays close to peak, well above linear cone 0.72 m!)
    expect(samplePolygonSurfaceLocalY(poly, 0.3, 0)).toBeGreaterThan(0.76);

    // Edge vertex smooth toggle also works cleanly
    engine.setSelection({ kind: 'polygon_vertex', id: 'pg-slope', subIndex: 0 });
    engine.updateSelected({ y: 0.4, smooth: true });
    poly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!;
    expect(poly.vertices[0].smooth).toBe(true);

    // Move interior point off-center, then rotate polygon 90° -> interior point rotates cleanly!
    engine.setSelection({ kind: 'polygon_interior', id: 'pg-slope', subIndex: 0 });
    engine.moveSelectedTo([1.0, 0, 0], true, true);
    engine.rotateSelectedBy(90);
    poly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!;
    expect(Math.abs(poly.interiorPoints![0].z)).toBeGreaterThan(0.8);

    // Alt+Hover & Alt+Click removes the interior point cleanly (and is undoable!)
    const ip = poly.interiorPoints![0];
    const proj = new THREE.Vector3(ip.x, (ip.y ?? 0) + 0.2, ip.z).project(cam);
    const remCand = gizmos.pickAltRemoveCandidate(
      proj.x,
      proj.y,
      cam,
      engine.getActiveHole(),
      { kind: 'polygon', id: 'pg-slope' },
      1.6
    );
    expect(remCand).toMatchObject({
      kind: 'polygon_interior',
      polyId: 'pg-slope',
      pointIndex: 0,
    });
    expect(engine.applyAltRemoveCandidate(remCand!)).toBe(true);
    expect(engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!.interiorPoints).toBeUndefined();
    engine.undo();
    expect(engine.getActiveHole().polygons.find((p) => p.id === 'pg-slope')!.interiorPoints).toHaveLength(1);

    gizmos.dispose();
  });

  it('supports constrained triangulation lines on shapes, Connect Line mode, index remapping, and Alt+Click removal', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);

    // Narrow horizontal diamond: min-length triangulation naturally picks the short 1.6 m
    // vertical diagonal (0,-0.8)-(0,0.8) so center height at (0,0) = 0.0 m.
    // Forcing the 8 m horizontal diagonal (-4,0)-(4,0) with raised ends (y = 1.0 m)
    // must override min-length flipping and produce a 1.0 m ridge through (0,0)!
    const hole = engine.getActiveHole();
    hole.polygons.push({
      id: 'pg-ridge',
      position: [0, 0, 0],
      surface: 'fairway',
      thickness: 0.35,
      vertices: [
        { x: -4, z: 0, y: 1.0, bumperToNext: true }, // 0 (west peak)
        { x: 0, z: 0.8, y: 0.0, bumperToNext: true }, // 1 (south low)
        { x: 4, z: 0, y: 1.0, bumperToNext: true }, // 2 (east peak)
        { x: 0, z: -0.8, y: 0.0, bumperToNext: true }, // 3 (north low)
      ],
    });

    const getRidgePoly = () =>
      engine.getActiveHole().polygons.find((p) => p.id === 'pg-ridge')!;

    // Baseline without constraint line: short vertical diagonal (1-3) -> center height = 0 m
    expect(samplePolygonSurfaceLocalY(getRidgePoly(), 0, 0)).toBeCloseTo(0.0, 2);

    // Enter Connect Line mode on selected polygon
    engine.setSelection({ kind: 'polygon', id: 'pg-ridge' });
    engine.setPolygonLineMode(true);
    expect(engine.getSnapshot().polygonLineMode).toBe(true);

    // Reject adjacent perimeter vertices (0 -> 1 is already a boundary edge)
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 0 })
    ).toBe('picked_a');
    expect(engine.getSnapshot().pendingConstraintPointA).toEqual({
      polyId: 'pg-ridge',
      ref: { kind: 'vertex', index: 0 },
    });
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 1 })
    ).toBe('invalid');
    expect(getRidgePoly().constraintLines).toBeUndefined();

    // Connect vertex 0 (-4,0) to vertex 2 (4,0) -> forced 8 m ridge diagonal!
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 0 })
    ).toBe('picked_a');
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 2 })
    ).toBe('added');
    expect(getRidgePoly().constraintLines).toEqual([
      { a: { kind: 'vertex', index: 0 }, b: { kind: 'vertex', index: 2 } },
    ]);
    // Remains in Connect Line mode so user can draw additional lines, with Point A cleared
    expect(engine.getSnapshot().polygonLineMode).toBe(true);
    expect(engine.getSnapshot().pendingConstraintPointA).toBeNull();

    // Now center height at (0,0) sits right on the forced 1.0 m ridge!
    expect(samplePolygonSurfaceLocalY(getRidgePoly(), 0, 0)).toBeCloseTo(1.0, 2);
    const ridgeBuilt = buildPolygonSurface(getRidgePoly());
    const ridgeTris = ridgeBuilt.surfaceTriangles.filter(
      (t) => t.material === 'fairway'
    );
    expect(ridgeTris).toHaveLength(2);
    // Both triangles must share the forced (-4, 1, 0) <-> (4, 1, 0) diagonal edge
    for (const tri of ridgeTris) {
      const verts = [tri.a, tri.b, tri.c];
      expect(verts.some((v) => Math.abs(v[0] + 4) < 0.01)).toBe(true);
      expect(verts.some((v) => Math.abs(v[0] - 4) < 0.01)).toBe(true);
    }

    // Inserting a new vertex after vertex 0 (at index 1) must remap vertex 2 -> index 3!
    engine.setSelection({ kind: 'polygon_vertex', id: 'pg-ridge', subIndex: 0 });
    expect(engine.insertSubPointOnSelected()).toBe(true);
    expect(getRidgePoly().constraintLines).toEqual([
      { a: { kind: 'vertex', index: 0 }, b: { kind: 'vertex', index: 3 } },
    ]);
    // Ridge height at (0,0) is still preserved after vertex insertion!
    expect(samplePolygonSurfaceLocalY(getRidgePoly(), 0, 0)).toBeCloseTo(1.0, 2);

    // Deleting the inserted vertex at index 1 remaps index 3 back to 2 cleanly
    engine.setSelection({ kind: 'polygon_vertex', id: 'pg-ridge', subIndex: 1 });
    engine.deleteSelected();
    expect(getRidgePoly().constraintLines).toEqual([
      { a: { kind: 'vertex', index: 0 }, b: { kind: 'vertex', index: 2 } },
    ]);

    // Add two interior points and connect interior-to-interior & interior-to-vertex
    const polyBeforeInt = getRidgePoly();
    polyBeforeInt.interiorPoints = [
      { x: -1.5, z: 0.1, y: 0.9 },
      { x: 1.5, z: -0.1, y: 0.9 },
    ];
    // Clear the original vertex 0-2 line so interior-to-interior is clean & non-crossing
    expect(engine.clearSelectedPolygonConstraintLines()).toBe(true);
    expect(getRidgePoly().constraintLines).toBeUndefined();

    engine.setSelection({ kind: 'polygon', id: 'pg-ridge' });
    engine.setPolygonLineMode(true);
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'interior', index: 0 })
    ).toBe('picked_a');
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'interior', index: 1 })
    ).toBe('added');
    expect(samplePolygonSurfaceLocalY(getRidgePoly(), 0, 0)).toBeCloseTo(0.9, 1);

    // Alt+Hover & Alt+Click on the golden constraint line removes it cleanly (undoable!)
    const gizmos = new DesignerGizmos();
    const cam = new THREE.PerspectiveCamera(50, 1.6, 0.1, 100);
    cam.position.set(0, 10, 0.01);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    gizmos.rebuild(
      engine.getActiveHole(),
      { kind: 'polygon', id: 'pg-ridge' },
      'select',
      true,
      null,
      null,
      [],
      engine.getSnapshot().pendingConstraintPointA
    );
    const midProj = new THREE.Vector3(0, 0.9 + 0.19, 0).project(cam);
    const altLineCand = gizmos.pickAltRemoveCandidate(
      midProj.x,
      midProj.y,
      cam,
      engine.getActiveHole(),
      { kind: 'polygon', id: 'pg-ridge' },
      1.6
    );
    expect(altLineCand).toMatchObject({
      kind: 'polygon_constraint_line',
      polyId: 'pg-ridge',
      lineIndex: 0,
    });
    expect(engine.applyAltRemoveCandidate(altLineCand!)).toBe(true);
    expect(getRidgePoly().constraintLines).toBeUndefined();
    engine.undo();
    expect(getRidgePoly().constraintLines).toHaveLength(1);

    // Picking the same pair again toggles it back off
    engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'interior', index: 1 });
    expect(
      engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'interior', index: 0 })
    ).toBe('removed');
    expect(getRidgePoly().constraintLines).toBeUndefined();

    // Schema validation accepts constraintLines cleanly
    engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 0 });
    engine.pickPolygonConstraintPoint('pg-ridge', { kind: 'vertex', index: 2 });
    expect(validateCourseDefinition(engine.getCourse()).valid).toBe(true);

    // Exiting Connect Line mode via tool switch or deselect clears state
    engine.setSelection(null);
    expect(engine.getSnapshot().polygonLineMode).toBe(false);

    gizmos.dispose();
  });

  it('prefers higher putting greens over lower solids in pickHoleObjectAt, and supports solid X/Y/Z axis resize handles & rotated wireframes', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0, false);

    const hole = engine.getActiveHole();
    // Place a wide solid UNDERNEATH a higher putting green
    hole.solids = [
      {
        id: 'sol-under',
        shape: 'box',
        color: '#8899aa',
        position: [0, -1.0, 0],
        scale: [4.0, 0.9, 4.0], // top at y = -0.10
      },
      {
        id: 'sol-above',
        shape: 'box',
        color: '#8899aa',
        position: [0, 0.5, -2.0],
        scale: [1.0, 0.6, 1.0], // rests on top of green at y = 0.5..1.1
      },
      {
        id: 'sol-rot',
        shape: 'box',
        color: '#8899aa',
        position: [5, 0, 0],
        scale: [4.0, 0.5, 1.0],
        yawDeg: 90, // rotated 90°: local +X points along -Z, local +Z points along +X!
      },
    ];
    hole.polygons.push({
      id: 'pg-upper',
      position: [0, 0.5, 0],
      surface: 'fairway',
      thickness: 0.35,
      vertices: [
        { x: -3, z: 3, bumperToNext: true },
        { x: 3, z: 3, bumperToNext: true },
        { x: 3, z: -3, bumperToNext: true },
        { x: -3, z: -3, bumperToNext: true },
      ],
    });

    // 1. Clicking the upper putting green at (0, 0.5, 0) must select `pg-upper`, NOT `sol-under` below it!
    const upperPick = pickHoleObjectAt(hole, [0, 0.5, 0]);
    expect(upperPick?.selection).toEqual({ kind: 'polygon', id: 'pg-upper' });

    // Even if `sol-under` sits flush right underneath `pg-upper` (top at y = 0.50), `pg-upper` wins!
    hole.solids[0].position = [0, -0.4, 0]; // top = -0.4 + 0.9 = 0.50
    expect(pickHoleObjectAt(hole, [0, 0.5, 0])?.selection).toEqual({
      kind: 'polygon',
      id: 'pg-upper',
    });

    // Clicking the top of `sol-above` resting ON TOP of `pg-upper` selects `sol-above`!
    expect(pickHoleObjectAt(hole, [0, 1.1, -2.0])?.selection).toEqual({
      kind: 'solid',
      id: 'sol-above',
    });

    // 2. Solid X, Y, Z axis resize handles on rotated solid `sol-rot` (yaw = 90°)
    const gizmos = new DesignerGizmos();
    const cam = new THREE.PerspectiveCamera(50, 1.6, 0.1, 100);
    cam.position.set(5, 8, 8);
    cam.lookAt(5, 0.25, 0);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();

    engine.setSelection({ kind: 'solid', id: 'sol-rot' });
    gizmos.rebuild(
      engine.getActiveHole(),
      { kind: 'solid', id: 'sol-rot' },
      'select',
      true
    );

    // Local +X of a yaw=90° solid points along world -Z: handle is at (5, 0.25, -(2 + 0.24)) = (5, 0.25, -2.24)
    const projX = new THREE.Vector3(5, 0.25, -2.24).project(cam);
    const pickedX = gizmos.pickHandle(projX.x, projX.y, cam);
    expect(pickedX?.action).toBe('solid_scale_x');
    expect(pickedX?.axisDir?.[2]).toBeCloseTo(-1, 3);

    // Drag along rotated +X to z = -3.0 (3.0 m from center -> full scale[0] = 6.0 m!)
    expect(
      engine.applyGizmoDrag('solid_scale_x', [5, 0.25, -3.0], true, true)
    ).toBe(true);
    expect(
      engine.getActiveHole().solids!.find((s) => s.id === 'sol-rot')!.scale[0]
    ).toBeCloseTo(6.0, 2);

    // Drag along +Y to y = 1.4 -> scale[1] = 1.4 m (base stays at y = 0)
    expect(
      engine.applyGizmoDrag('solid_scale_y', [5, 1.4, 0], true, true)
    ).toBe(true);
    expect(
      engine.getActiveHole().solids!.find((s) => s.id === 'sol-rot')!.scale[1]
    ).toBeCloseTo(1.4, 2);

    // Drag along rotated +Z (world +X) to x = 6.5 (1.5 m from center x=5 -> scale[2] = 3.0 m!)
    expect(
      engine.applyGizmoDrag('solid_scale_z', [6.5, 0.7, 0], true, true)
    ).toBe(true);
    expect(
      engine.getActiveHole().solids!.find((s) => s.id === 'sol-rot')!.scale[2]
    ).toBeCloseTo(3.0, 2);

    // 3. Rotated wireframe on `sol-rot` (now 6×1.4×3 rotated 90° -> world X span is ±1.5, world Z span is ±3.0!)
    const rotSolid = engine.getActiveHole().solids!.find((s) => s.id === 'sol-rot')!;
    const expectedCorners = getSolidWorldCorners(rotSolid);
    const maxCornerZ = Math.max(...expectedCorners.map((c) => Math.abs(c[2])));
    const maxCornerX = Math.max(...expectedCorners.map((c) => Math.abs(c[0] - 5)));
    expect(maxCornerZ).toBeCloseTo(3.0, 2);
    expect(maxCornerX).toBeCloseTo(1.5, 2);

    gizmos.setHoverHighlight(engine.getActiveHole(), { kind: 'solid', id: 'sol-rot' });
    // Inspect the actual hover wireframe LineSegments geometry positions
    let maxWireX = 0;
    let maxWireZ = 0;
    gizmos.group.traverse((obj) => {
      if (obj instanceof THREE.LineSegments && obj.visible && obj.geometry.drawRange.count === 24) {
        const attr = obj.geometry.getAttribute('position') as THREE.BufferAttribute;
        for (let i = 0; i < 24; i++) {
          maxWireX = Math.max(maxWireX, Math.abs(attr.getX(i) - 5));
          maxWireZ = Math.max(maxWireZ, Math.abs(attr.getZ(i)));
        }
      }
    });
    expect(maxWireZ).toBeCloseTo(3.02, 1);
    expect(maxWireX).toBeCloseTo(1.52, 1);

    gizmos.dispose();
  });

  it('lists and filters all scene objects, toggles Hole Settings only when Hole is selected, and uses full Length/Width labels', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const hole = engine.getActiveHole();

    // Add a second straight track (duplicate label), a custom shape, a built-in animated windmill,
    // a keyframe-animated solid, and a prop
    const pieceId = engine.placeModularPieceAt([0, 0, -4], 0, true);
    const polyId = engine.placePolygonAt([4, 0, 0], true);
    engine.setObstacleKind('rotating_windmill');
    const windId = engine.placeObstacleAt([2, 0, -2], 0, true);
    const solidId = engine.placeSolidAt([-3, 0, 0], 0, true);
    engine.setSelection({ kind: 'solid', id: solidId });
    engine.addMotionPathToSelected();
    engine.setPropKind('palm_tree');
    const propId = engine.placePropAt([-4, 0, -3], 0, true);

    const all = listHoleSceneObjects(hole, 'all');
    expect(all.some((e) => e.selection.kind === 'tee')).toBe(true);
    expect(all.some((e) => e.selection.kind === 'cup')).toBe(true);
    expect(all.some((e) => e.selection.id === polyId)).toBe(true);
    expect(all.some((e) => e.selection.id === windId)).toBe(true);
    expect(all.some((e) => e.selection.id === solidId)).toBe(true);
    expect(all.some((e) => e.selection.id === propId)).toBe(true);

    // Duplicate track segments are numbered #1, #2
    const tracks = listHoleSceneObjects(hole, 'tracks');
    expect(tracks.length).toBeGreaterThanOrEqual(2);
    expect(tracks.some((t) => t.label.endsWith('#1'))).toBe(true);
    expect(tracks.some((t) => t.label.endsWith('#2'))).toBe(true);

    // Shapes filter returns only polygons
    const shapes = listHoleSceneObjects(hole, 'shapes');
    expect(shapes.length).toBeGreaterThanOrEqual(1);
    expect(shapes.every((s) => s.selection.kind === 'polygon')).toBe(true);

    // Animated filter catches BOTH built-in animated obstacles (windmill) AND keyframe-animated solids!
    const animated = listHoleSceneObjects(hole, 'animated');
    expect(animated.some((a) => a.selection.id === windId)).toBe(true);
    expect(animated.some((a) => a.selection.id === solidId)).toBe(true);
    expect(animated.every((a) => a.animated)).toBe(true);
    expect(animated.some((a) => a.selection.id === propId)).toBe(false);

    // Verify Hole Settings visibility & full Length/Width labels in Designer Inspector HTML
    const store = new AppStore({ platform: 'desktop', mode: 'designer' }, createMemoryStorage());
    engine.setSelection(null);
    store.updateDesigner({
      snapshot: engine.getSnapshot(),
      holeSelected: false,
      objectsPanelOpen: true,
    });
    const htmlIdle = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlIdle).not.toContain('id="des-hole-par"');
    expect(htmlIdle).toContain('des-objects-list');

    // Selecting the hole shows Hole Settings & Course Details (author + description)
    engine.setCourseMeta({
      author: 'Captain Hook',
      description: 'Swashbuckling island links.',
    });
    store.updateDesigner({
      snapshot: engine.getSnapshot(),
      holeSelected: true,
    });
    const htmlHole = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlHole).toContain('id="des-hole-par"');
    expect(htmlHole).toContain('Hole 1 Settings');
    expect(htmlHole).toContain('id="des-course-author"');
    expect(htmlHole).toContain('Captain Hook');
    expect(htmlHole).toContain('id="des-course-description"');
    expect(htmlHole).toContain('Swashbuckling island links.');
    expect(engine.undo()).toBe(true);
    expect(engine.getSnapshot().course.author).not.toBe('Captain Hook');

    // Selecting a track piece hides Hole Settings and uses full "Length" & "Width" labels (not "Len"/"Wid")
    engine.setSelection({ kind: 'piece', id: pieceId });
    store.updateDesigner({
      snapshot: engine.getSnapshot(),
      holeSelected: false,
    });
    const htmlPiece = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlPiece).not.toContain('id="des-hole-par"');
    expect(htmlPiece).toContain('<span>Length</span>');
    expect(htmlPiece).toContain('<span>Width</span>');
    expect(htmlPiece).not.toContain('<span>Len</span>');
    expect(htmlPiece).not.toContain('<span>Wid</span>');
  });

  it('supports top-bar Pause button, object locking, group member panel, Convert to Shape, multi-vertex editing, marquee selection, and pixel-exact hit-testing', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const hole = engine.getActiveHole();
    const store = new AppStore({ platform: 'desktop', mode: 'designer' }, createMemoryStorage());

    // 1. Top-bar Pause/Play animation button toggles cleanly
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const htmlPlaying = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlPlaying).toContain('data-action="des-motion-preview"');
    expect(htmlPlaying).toContain('⏸ Pause');
    engine.setMotionPreviewPlaying(false);
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const htmlPaused = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlPaused).toContain('▶ Play');
    engine.setMotionPreviewPlaying(true);

    // 2. Object locking blocks move/rotate/delete until unlocked, and group lock locks descendants
    const solidAId = engine.placeSolidAt([0, 0.5, -2], 0, true);
    const solidBId = engine.placeSolidAt([2, 0.5, -2], 0, true);
    engine.setSelection({ kind: 'solid', id: solidAId });
    expect(engine.toggleSelectedLocked()).toBe(true);
    expect(isSelectionLocked(hole, { kind: 'solid', id: solidAId })).toBe(true);
    const solidABefore = [...hole.solids!.find((s) => s.id === solidAId)!.position];
    expect(engine.moveSelectedTo([5, 0.5, -2])).toBe(false);
    expect(engine.rotateSelectedBy(45)).toBe(false);
    expect(engine.deleteSelected()).toBe(false);
    expect(hole.solids!.find((s) => s.id === solidAId)!.position).toEqual(solidABefore);

    // Locked badge in Objects list and Unlock button in Inspector
    store.updateDesigner({ snapshot: engine.getSnapshot(), objectsPanelOpen: true });
    const htmlLocked = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlLocked).toContain('🔓 Unlock');
    expect(htmlLocked).toContain('🔒');

    // Unlock restores editing
    expect(engine.toggleSelectedLocked()).toBe(true);
    expect(isSelectionLocked(hole, { kind: 'solid', id: solidAId })).toBe(false);
    expect(engine.moveSelectedTo([0.5, 0.5, -2])).toBe(true);

    // 3. Group member list (left panel + indented Objects list) & group lock inheritance
    engine.setSelection({ kind: 'solid', id: solidAId });
    engine.toggleMultiSelect({ kind: 'solid', id: solidBId });
    const grpId = engine.groupSelection('Wall Pair')!;
    expect(grpId).toBeTruthy();

    const members = listGroupMemberEntries(hole, grpId);
    expect(members.map((m) => m.selection.id)).toEqual([solidAId, solidBId]);

    const allObjs = listHoleSceneObjects(hole, 'all');
    const grpIdx = allObjs.findIndex((e) => e.selection.id === grpId);
    expect(grpIdx).toBeGreaterThanOrEqual(0);
    expect(allObjs[grpIdx + 1]?.selection.id).toBe(solidAId);
    expect(allObjs[grpIdx + 1]?.depth).toBe(1);
    expect(allObjs[grpIdx + 2]?.selection.id).toBe(solidBId);
    expect(allObjs[grpIdx + 2]?.depth).toBe(1);

    // Left rail renders "Group Members" card even on the Tools tab when a group is selected
    store.updateDesigner({ snapshot: engine.getSnapshot(), objectsPanelOpen: false });
    const htmlGroup = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlGroup).toContain('des-group-members');
    expect(htmlGroup).toContain('Wall Pair');

    // Locking the group locks its descendants too
    engine.setSelection({ kind: 'group', id: grpId });
    expect(engine.toggleSelectedLocked()).toBe(true);
    expect(isSelectionLocked(hole, { kind: 'solid', id: solidAId })).toBe(true);
    expect(engine.toggleSelectedLocked()).toBe(true);

    // 4. Convert to Shape works for solid (preserving group membership!), modular piece, spline & obstacle
    engine.setSelection({ kind: 'solid', id: solidAId }, false);
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    expect(renderDesignerStudioHtml(store.getState(), '', '')).toContain(
      'data-action="des-convert-to-shape"'
    );
    expect(engine.convertSelectedToShape()).toBe(true);
    const convertedSolidSel = engine.getSnapshot().selection!;
    expect(convertedSolidSel.kind).toBe('polygon');
    expect(hole.solids!.some((s) => s.id === solidAId)).toBe(false);
    const grpAfter = hole.groups!.find((g) => g.id === grpId)!;
    expect(grpAfter.memberIds).toContain(convertedSolidSel.id);
    expect(grpAfter.memberIds).not.toContain(solidAId);
    // Undo restores the original solid and group reference cleanly
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().solids!.some((s) => s.id === solidAId)).toBe(true);

    // Convert a modular piece, a spline, and a wedge_ramp obstacle
    const pieceId = engine.placeModularPieceAt([4, 0, -4], 0, true);
    engine.setSelection({ kind: 'piece', id: pieceId });
    expect(engine.convertSelectedToShape()).toBe(true);
    const piecePolyId = engine.getSnapshot().selection!.id;
    const piecePoly = engine.getActiveHole().polygons.find((p) => p.id === piecePolyId)!;
    expect(piecePoly.vertices.length).toBeGreaterThanOrEqual(4);

    engine.setSplineProfile('flat');
    const splineId = engine.placeOrExtendSplineAt([-4, 0, -4], true)!;
    engine.setSelection({ kind: 'spline', id: splineId });
    expect(engine.convertSelectedToShape()).toBe(true);
    expect(engine.getSnapshot().selection!.kind).toBe('polygon');

    engine.setObstacleKind('wedge_ramp');
    const rampId = engine.placeObstacleAt([0, 0, -6], 0, true);
    engine.setSelection({ kind: 'obstacle', id: rampId });
    expect(engine.convertSelectedToShape()).toBe(true);
    expect(engine.getSnapshot().selection!.kind).toBe('polygon');

    // 5. Multi-vertex selection & moving/lifting/smoothing together
    const editPoly = engine.getActiveHole().polygons.find((p) => p.id === piecePolyId)!;
    const v0Before = { x: editPoly.vertices[0].x, z: editPoly.vertices[0].z, y: editPoly.vertices[0].y ?? 0 };
    const v1Before = { x: editPoly.vertices[1].x, z: editPoly.vertices[1].z, y: editPoly.vertices[1].y ?? 0 };
    engine.setSelection({ kind: 'polygon_vertex', id: piecePolyId, subIndex: 0 });
    engine.toggleMultiSelect({ kind: 'polygon_vertex', id: piecePolyId, subIndex: 1 });
    expect(engine.getSnapshot().multiSelection).toHaveLength(2);

    // Move XZ together
    const v1WorldX = editPoly.position[0] + v1Before.x;
    const v1WorldZ = editPoly.position[2] + v1Before.z;
    expect(engine.moveSelectedTo([v1WorldX + 1.0, editPoly.position[1], v1WorldZ - 0.5], true, true)).toBe(true);
    expect(editPoly.vertices[0].x).toBeCloseTo(v0Before.x + 1.0, 2);
    expect(editPoly.vertices[0].z).toBeCloseTo(v0Before.z - 0.5, 2);
    expect(editPoly.vertices[1].x).toBeCloseTo(v1Before.x + 1.0, 2);
    expect(editPoly.vertices[1].z).toBeCloseTo(v1Before.z - 0.5, 2);

    // Lift Y together
    expect(
      engine.applyGizmoDrag('move_y', [0, editPoly.position[1] + 0.4, 0], true, true)
    ).toBe(true);
    expect(editPoly.vertices[0].y).toBeCloseTo(v0Before.y + 0.4, 2);
    expect(editPoly.vertices[1].y).toBeCloseTo(v1Before.y + 0.4, 2);

    // Batch smooth toggle
    expect(engine.updateSelected({ smooth: true })).toBe(true);
    expect(editPoly.vertices[0].smooth).toBe(true);
    expect(editPoly.vertices[1].smooth).toBe(true);

    // 6. Marquee selection (Shift+Drag) & Pixel-exact hit-testing (vertical faces, higher surface over lower solid, locked skip)
    const hitEngine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const hitHole = hitEngine.getActiveHole();
    // Place a tall solid box at (0, 0, -2) height 2m, and an elevated green polygon above another solid at (4, 1.2, 0)
    const tallSolidId = hitEngine.placeSolidAt([0, 0, -2], 0, true);
    const tallSolid = hitHole.solids!.find((s) => s.id === tallSolidId)!;
    tallSolid.scale = [1.2, 2.0, 1.2];

    const lowerSolidId = hitEngine.placeSolidAt([4, 0, 0], 0, true);
    hitHole.solids!.find((s) => s.id === lowerSolidId)!.scale = [2.4, 0.4, 2.4];
    hitEngine.setPolygonDrawOptions({ mode: 'preset' });
    hitEngine.setPolygonPreset('fairway_green');
    const upperGreenId = hitEngine.placePolygonAt([4, 1.2, 0], true);

    const compiled = compileHole(hitHole);
    compiled.renderGroup.updateMatrixWorld(true);
    const gizmos = new DesignerGizmos();

    // Camera looking horizontally at the VERTICAL side face of tallSolid!
    const sideCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);
    sideCam.position.set(0, 1.0, 2.0);
    sideCam.lookAt(0, 1.0, -2.0);
    sideCam.updateMatrixWorld(true);
    sideCam.updateProjectionMatrix();

    const sideHit = gizmos.pickCourseObject(0, 0, sideCam, compiled.renderGroup, hitHole);
    expect(sideHit?.selection).toEqual({ kind: 'solid', id: tallSolidId });

    // Locking tallSolid causes normal pickCourseObject to skip right past it, while locked accept picks it!
    tallSolid.locked = true;
    const skippedHit = gizmos.pickCourseObject(
      0,
      0,
      sideCam,
      compiled.renderGroup,
      hitHole,
      (s) => !isSelectionLocked(hitHole, s)
    );
    expect(skippedHit?.selection.id).not.toBe(tallSolidId);
    const ctrlLockedHit = gizmos.pickCourseObject(
      0,
      0,
      sideCam,
      compiled.renderGroup,
      hitHole,
      (s) => isSelectionLocked(hitHole, s)
    );
    expect(ctrlLockedHit?.selection).toEqual({ kind: 'solid', id: tallSolidId });

    // Top-down camera over (4, 1.2, 0) hits the upper green, NOT the lower solid beneath it!
    const topCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);
    topCam.position.set(4, 14, 0.01);
    topCam.lookAt(4, 0, 0);
    topCam.updateMatrixWorld(true);
    topCam.updateProjectionMatrix();

    const topHit = gizmos.pickCourseObject(0, 0, topCam, compiled.renderGroup, hitHole);
    expect(topHit?.selection).toEqual({ kind: 'polygon', id: upperGreenId });

    // Marquee over upperGreen while upperGreen is selected -> selects its vertices!
    const polyMarquee = gizmos.pickInScreenRect(
      -0.95,
      -0.95,
      0.95,
      0.95,
      topCam,
      hitHole,
      { kind: 'polygon', id: upperGreenId }
    );
    expect(polyMarquee.length).toBeGreaterThanOrEqual(4);
    expect(polyMarquee.every((s) => s.kind === 'polygon_vertex' && s.id === upperGreenId)).toBe(true);

    // Marquee with nothing selected -> selects unlocked objects (upperGreen & lowerSolid) and skips locked tallSolid!
    const objMarquee = gizmos.pickInScreenRect(
      -0.95,
      -0.95,
      0.95,
      0.95,
      topCam,
      hitHole,
      null
    );
    expect(objMarquee.some((s) => s.id === upperGreenId)).toBe(true);
    expect(objMarquee.some((s) => s.id === lowerSolidId)).toBe(true);
    expect(objMarquee.some((s) => s.id === tallSolidId)).toBe(false);

    gizmos.dispose();
    compiled.dispose();
  });

  it('cycles overlapping objects and center-of-gravity vertices on repeated clicks, and supports custom colors on all surfaces including checkerboard fairways', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const hole = engine.getActiveHole();

    // 1. Overlapping objects + interior vertex right at center of gravity for click-cycling
    const lowerSolidId = engine.placeSolidAt([4, 0, 0], 0, true);
    const lowerSolid = hole.solids!.find((s) => s.id === lowerSolidId)!;
    lowerSolid.scale = [2.4, 0.4, 2.4];
    lowerSolid.color = '#e11d48';

    engine.setPolygonDrawOptions({ mode: 'preset' });
    engine.setPolygonPreset('fairway_green');
    const upperGreenId = engine.placePolygonAt([4, 1.2, 0], true);
    const upperGreen = hole.polygons.find((p) => p.id === upperGreenId)!;
    upperGreen.interiorPoints = [{ x: 0, z: 0, y: 0.05 }];

    const compiled = compileHole(hole);
    compiled.renderGroup.updateMatrixWorld(true);
    const gizmos = new DesignerGizmos();

    const topCam = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100);
    topCam.position.set(4, 10, 0.01);
    topCam.lookAt(4, 0, 0);
    topCam.updateMatrixWorld(true);
    topCam.updateProjectionMatrix();

    // Nothing selected -> candidates are [upperGreen, lowerSolid, island]
    const islandId = hole.polygons.find((p) => p.id !== upperGreenId)!.id;
    gizmos.rebuild(hole, null, 'select', true);
    gizmos.group.updateMatrixWorld(true);
    const initialCands = gizmos.pickClickCycleCandidates(
      0,
      0,
      topCam,
      compiled.renderGroup,
      hole
    );
    expect(initialCands.map((c) => c.selection)).toEqual([
      { kind: 'polygon', id: upperGreenId },
      { kind: 'solid', id: lowerSolidId },
      { kind: 'polygon', id: islandId },
    ]);

    // With upperGreen selected, its center-of-gravity interior vertex handle is revealed ->
    // clicking at the same spot cycles: upperGreen -> interior vertex -> lowerSolid -> island!
    gizmos.rebuild(hole, { kind: 'polygon', id: upperGreenId }, 'select', true);
    gizmos.group.updateMatrixWorld(true);
    const selectedCands = gizmos.pickClickCycleCandidates(
      0,
      0,
      topCam,
      compiled.renderGroup,
      hole
    );
    expect(selectedCands.map((c) => c.selection)).toEqual([
      { kind: 'polygon', id: upperGreenId },
      { kind: 'polygon_interior', id: upperGreenId, subIndex: 0 },
      { kind: 'solid', id: lowerSolidId },
      { kind: 'polygon', id: islandId },
    ]);

    gizmos.dispose();
    compiled.dispose();

    // 2. Converting a colored solid to a shape preserves its custom color and renders Inspector color picker
    engine.setSelection({ kind: 'solid', id: lowerSolidId });
    expect(engine.convertSelectedToShape()).toBe(true);
    const convertedId = engine.getSnapshot().selection!.id;
    const convertedPoly = engine.getActiveHole().polygons.find((p) => p.id === convertedId)!;
    expect(convertedPoly.color).toBe('#e11d48');

    const store = new AppStore({ platform: 'desktop', mode: 'designer' }, createMemoryStorage());
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const htmlConverted = renderDesignerStudioHtml(store.getState(), '', '');
    expect(htmlConverted).toContain('data-sel-str="color"');
    expect(htmlConverted).toContain('#e11d48');
    expect(htmlConverted).toContain('data-sel-quick-str="color:"');

    // 3. Custom-colored fairway keeps the checkerboard fairway mesh & vertex colors in the custom hue!
    engine.setSelection({ kind: 'polygon', id: upperGreenId });
    expect(engine.updateSelected({ color: '#2563eb' })).toBe(true);
    expect(engine.getActiveHole().polygons.find((p) => p.id === upperGreenId)?.color).toBe(
      '#2563eb'
    );

    const coloredCompiled = compileHole(engine.getActiveHole());
    const fairwayMesh = coloredCompiled.renderGroup.children.find(
      (c) => c.name === 'surface:fairway'
    ) as THREE.Mesh | undefined;
    expect(fairwayMesh).toBeDefined();
    const mat = fairwayMesh!.material as THREE.MeshLambertMaterial;
    expect(mat.map).toBeTruthy(); // mowed checkerboard DataTexture still attached!
    expect(mat.vertexColors).toBe(true);

    const owners = fairwayMesh!.geometry.userData.faceOwners as Array<{ kind: string; id: string } | null>;
    const colorAttr = fairwayMesh!.geometry.attributes.color as THREE.BufferAttribute;
    const blueFaceIdx = owners.findIndex((o) => o?.id === upperGreenId);
    expect(blueFaceIdx).toBeGreaterThanOrEqual(0);
    const vIdx = blueFaceIdx * 3;
    // Blue channel strictly dominates red & green on the custom-colored blue fairway
    expect(colorAttr.getZ(vIdx)).toBeGreaterThan(colorAttr.getX(vIdx) * 2);
    expect(colorAttr.getZ(vIdx)).toBeGreaterThan(colorAttr.getY(vIdx) * 1.5);

    // Custom-colored converted stone shape tints both top & vertical skirt on surface:solids
    const solidsMesh = coloredCompiled.renderGroup.children.find(
      (c) => c.name === 'surface:solids'
    ) as THREE.Mesh | undefined;
    expect(solidsMesh).toBeDefined();
    const solidOwners = solidsMesh!.geometry.userData.faceOwners as Array<{ kind: string; id: string } | null>;
    expect(solidOwners.some((o) => o?.id === convertedId)).toBe(true);

    // Resetting color back to default removes `color` cleanly
    expect(engine.updateSelected({ color: '' })).toBe(true);
    expect(engine.getActiveHole().polygons.find((p) => p.id === upperGreenId)?.color).toBeUndefined();

    coloredCompiled.dispose();
  });

  it('allows changing rail material on tracks and splines, and updates all non-zero shape rail heights without modifying 0-height edges', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const store = new AppStore({ platform: 'desktop', mode: 'designer' }, createMemoryStorage());

    // 1. Modular track piece exposes Rail Material in the Inspector and compiles rails with the chosen material
    const trackPiece = engine.getActiveHole().pieces[0];
    expect(trackPiece).toBeDefined();
    engine.setSelection({ kind: 'piece', id: trackPiece.id });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const trackHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(trackHtml).toContain('Rail Material');
    expect(trackHtml).toContain('data-sel-str="bumperMaterial"');
    expect(trackHtml).toContain('value="stone"');
    expect(trackHtml).toContain('value="elastic_bumper"');

    expect(engine.updateSelected({ bumperMaterial: 'elastic_bumper' })).toBe(true);
    expect(engine.getActiveHole().pieces[0].bumperMaterial).toBe('elastic_bumper');
    const compiledElasticTrack = compileHole(engine.getActiveHole());
    expect(
      compiledElasticTrack.staticTriangles.some(
        (t) => t.material === 'elastic_bumper'
      )
    ).toBe(true);
    compiledElasticTrack.dispose();

    expect(engine.updateSelected({ bumperMaterial: 'stone' })).toBe(true);
    expect(engine.getActiveHole().pieces[0].bumperMaterial).toBe('stone');

    // 2. Spline track also exposes Rail Material (including Bouncy Rubber) and updates cleanly
    const hole = engine.getActiveHole();
    hole.splines.push({
      id: 'sp-rail-mat',
      surface: 'fairway',
      profile: 'flat',
      points: [
        { position: [4, 0, 0], width: 1.8, leftBumper: true, rightBumper: true },
        { position: [4, 0, -4], width: 1.8, leftBumper: true, rightBumper: true },
      ],
    });
    engine.setSelection({ kind: 'spline', id: 'sp-rail-mat' });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const splineHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(splineHtml).toContain('data-sel-str="bumperMaterial"');
    expect(splineHtml).toContain('value="elastic_bumper"');
    expect(engine.updateSelected({ bumperMaterial: 'elastic_bumper' })).toBe(true);
    expect(
      engine.getActiveHole().splines.find((s) => s.id === 'sp-rail-mat')?.bumperMaterial
    ).toBe('elastic_bumper');

    // 3. Shape default rail height updates all non-zero edges while preserving 0-height edges
    engine.getActiveHole().polygons.push({
      id: 'pg-rail-h',
      position: [-5, 0, 0],
      surface: 'fairway',
      bumperHeight: 0.12,
      thickness: 0.35,
      vertices: [
        { x: -2, z: 2, bumperToNext: true }, // edge 0: inherited default (0.12)
        { x: 2, z: 2, bumperToNext: true, wallHeightToNext: 0.24 }, // edge 1: explicit non-zero (0.24)
        { x: 2, z: -2, bumperToNext: false }, // edge 2: 0 via bumperToNext=false
        { x: -2, z: -2, bumperToNext: true, wallHeightToNext: 0 }, // edge 3: explicit 0
      ],
    });
    engine.setSelection({ kind: 'polygon', id: 'pg-rail-h' });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const polyHtml = renderDesignerStudioHtml(store.getState(), '', '');
    // Single Rail H input directly visible (no duplicate bumperHeight input)
    expect(polyHtml.match(/data-sel-num="bumperHeight"/g)).toHaveLength(1);
    expect(polyHtml).toContain('value="elastic_bumper"');

    // Raise default rail height to 0.36 -> edges 0 & 1 become 0.36, edges 2 & 3 stay 0!
    expect(engine.updateSelected({ bumperHeight: 0.36 })).toBe(true);
    const poly = engine.getActiveHole().polygons.find((p) => p.id === 'pg-rail-h')!;
    expect(poly.bumperHeight).toBeCloseTo(0.36, 3);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[0])).toBeCloseTo(0.36, 3);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[1])).toBeCloseTo(0.36, 3);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[2])).toBe(0);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[3])).toBe(0);
    expect(poly.vertices[2].bumperToNext).toBe(false);
    expect(poly.vertices[3].wallHeightToNext).toBe(0);

    // Lowering to 0.18 updates edges 0 & 1 again while edges 2 & 3 still remain 0
    expect(engine.updateSelected({ bumperHeight: 0.18 })).toBe(true);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[0])).toBeCloseTo(0.18, 3);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[1])).toBeCloseTo(0.18, 3);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[2])).toBe(0);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[3])).toBe(0);

    // Toggling edge 2 ON inherits the shape's current bumperHeight (0.18) rather than baking a stale height
    engine.setSelection({ kind: 'polygon_vertex', id: 'pg-rail-h', subIndex: 2 });
    expect(engine.updateSelected({ bumperToNext: true })).toBe(true);
    expect(resolvePolygonEdgeWallHeight(poly, poly.vertices[2])).toBeCloseTo(0.18, 3);
    expect(poly.vertices[2].wallHeightToNext).toBeUndefined();
  });

  it('applies color picker and range slider changes live on input events and coalesces repeated adjustments to the same value into one undo checkpoint', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const store = new AppStore(
      { platform: 'desktop', mode: 'designer' },
      createMemoryStorage()
    );
    store.bindHandlers({
      designerUpdateSelected(patch) {
        engine.updateSelected(patch);
      },
      designerSetSolidOptions(opts) {
        engine.setSolidOptions(opts);
      },
    });

    // 1. Live `input` events on color pickers & range sliders update immediately (not waiting for `change`)
    const listeners = new Map<string, Set<(e: Event) => void>>();
    const fakeRoot = {
      addEventListener(type: string, fn: (e: Event) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: Event) => void) {
        listeners.get(type)?.delete(fn);
      },
      querySelector() {
        return null;
      },
    } as unknown as HTMLElement;
    const unbind = attachDesignerEvents(fakeRoot, store);
    const dispatch = (type: string, target: unknown) => {
      for (const fn of listeners.get(type) ?? []) {
        fn({ target } as unknown as Event);
      }
    };

    const pieceId = engine.getActiveHole().pieces[0].id;
    engine.setSelection({ kind: 'piece', id: pieceId });
    expect(engine.getActiveHole().pieces[0].color).toBeUndefined();

    // Drag color picker across multiple colors (`input` events) followed by `change`
    const colorTarget = {
      tagName: 'INPUT',
      type: 'color',
      value: '#ef4444',
      dataset: { selStr: 'color' },
    };
    dispatch('input', colorTarget);
    expect(engine.getActiveHole().pieces[0].color).toBe('#ef4444');
    colorTarget.value = '#f59e0b';
    dispatch('input', colorTarget);
    expect(engine.getActiveHole().pieces[0].color).toBe('#f59e0b');
    colorTarget.value = '#3b82f6';
    dispatch('input', colorTarget);
    dispatch('change', colorTarget);
    expect(engine.getActiveHole().pieces[0].color).toBe('#3b82f6');

    // A SINGLE undo reverts ALL intermediate color adjustments back to undefined!
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().pieces[0].color).toBeUndefined();
    expect(engine.getSnapshot().canUndo).toBe(false);

    // Single redo restores the final color (#3b82f6)
    expect(engine.redo()).toBe(true);
    expect(engine.getActiveHole().pieces[0].color).toBe('#3b82f6');

    // 2. Repeated adjustments to width coalesce into one undo, while changing a different property (length) creates a separate undo
    engine.setSelection({ kind: 'piece', id: pieceId });
    const origWidth = engine.getActiveHole().pieces[0].width ?? 2.0;
    const origLength = engine.getActiveHole().pieces[0].length ?? 3.0;
    engine.updateSelected({ width: origWidth + 0.2 });
    engine.updateSelected({ width: origWidth + 0.4 });
    engine.updateSelected({ width: origWidth + 0.6 });
    engine.updateSelected({ length: origLength + 0.5 });
    engine.updateSelected({ length: origLength + 1.0 });

    // Undo #1 reverts ALL length adjustments in one step
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().pieces[0].length).toBeCloseTo(origLength, 3);
    expect(engine.getActiveHole().pieces[0].width).toBeCloseTo(origWidth + 0.6, 3);

    // Undo #2 reverts ALL width adjustments in one step
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().pieces[0].width).toBeCloseTo(origWidth, 3);

    // 3. Repeated Q/E rotations and hole meta steps also coalesce cleanly
    engine.setSelection({ kind: 'piece', id: pieceId });
    const origYaw = engine.getActiveHole().pieces[0].yawDeg;
    engine.rotateSelectedBy(15);
    engine.rotateSelectedBy(15);
    engine.rotateSelectedBy(15);
    expect(engine.getActiveHole().pieces[0].yawDeg).toBeCloseTo(origYaw + 45, 1);
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().pieces[0].yawDeg).toBeCloseTo(origYaw, 1);

    const origPar = engine.getActiveHole().par;
    engine.setHoleMeta({ par: origPar + 1 });
    engine.setHoleMeta({ par: origPar + 2 });
    expect(engine.getActiveHole().par).toBe(origPar + 2);
    expect(engine.undo()).toBe(true);
    expect(engine.getActiveHole().par).toBe(origPar);

    // 4. Solid tool color picker also updates live on `input`
    dispatch('input', {
      tagName: 'INPUT',
      type: 'color',
      id: 'des-solid-color',
      value: '#a855f7',
      dataset: {},
    });
    expect(engine.getSnapshot().solidColor).toBe('#a855f7');

    unbind();
  });

  it('snaps track length handle drags (piece_exit) to track ends and shape edges in that direction', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    engine.setSnapOptions(0.25, true);

    const hole = engine.getActiveHole();
    hole.pieces = [
      {
        id: 'track-a',
        kind: 'straight',
        position: [0, 0, 0],
        yawDeg: 0,
        length: 3.0,
        width: 1.8,
        surface: 'fairway',
      },
      {
        id: 'track-b',
        kind: 'straight',
        position: [0, 0, -4.37],
        yawDeg: 0,
        length: 3.0,
        width: 1.8,
        surface: 'fairway',
      },
      {
        id: 'curve-a',
        kind: 'curve',
        position: [8, 0, 0],
        yawDeg: 0,
        angleDeg: 90,
        length: 4.0,
        width: 1.8,
        surface: 'fairway',
      },
    ];
    hole.polygons = [
      {
        id: 'target-shape',
        position: [0, 0, -10.5],
        surface: 'fairway',
        thickness: 0.35,
        vertices: [
          { x: -3, z: 0.87, bumperToNext: true }, // south edge at z = -9.63
          { x: 3, z: 0.87, bumperToNext: true },
          { x: 3, z: -2, bumperToNext: true },
          { x: -3, z: -2, bumperToNext: true },
        ],
      },
      {
        id: 'curve-target-shape',
        position: [13, 0, -3],
        surface: 'fairway',
        thickness: 0.35,
        vertices: [
          { x: -2, z: 2, bumperToNext: true }, // west edge at x = 11.0
          { x: 2, z: 2, bumperToNext: true },
          { x: 2, z: -2, bumperToNext: true },
          { x: -2, z: -2, bumperToNext: true },
        ],
      },
    ];

    // 1. Straight track length drag near track-b's entry (-4.37) snaps exactly to 4.37 m
    engine.setSelection({ kind: 'piece', id: 'track-a' });
    engine.beginDragUndo();
    expect(engine.applyGizmoDrag('piece_exit', [0, 0, -4.15], false, false)).toBe(
      true
    );
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'track-a')!.length
    ).toBeCloseTo(4.37, 2);
    expect(engine.getActiveDragSnapPreview()).not.toBeNull();

    // 2. Holding Alt (suppressSnap=true) disables track-end snapping
    expect(engine.applyGizmoDrag('piece_exit', [0, 0, -4.15], false, true)).toBe(
      true
    );
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'track-a')!.length
    ).toBeCloseTo(4.15, 2);
    expect(engine.getActiveDragSnapPreview()).toBeNull();

    // 3. Straight track length drag near target-shape's south edge (z = -9.63) snaps to exact 9.63 m!
    expect(engine.applyGizmoDrag('piece_exit', [0, 0, -9.35], false, false)).toBe(
      true
    );
    expect(
      engine.getActiveHole().pieces.find((p) => p.id === 'track-a')!.length
    ).toBeCloseTo(9.63, 2);
    expect(engine.getActiveDragSnapPreview()?.kind).toBe('wall');
    engine.endDragUndo();

    // 4. Curved track exit drag near curve-target-shape's west edge (x = 11) snaps exit flush onto x = 11, z = -2.95!
    engine.setSelection({ kind: 'piece', id: 'curve-a' });
    engine.beginDragUndo();
    expect(
      engine.applyGizmoDrag('piece_exit', [10.75, 0, -2.95], false, false)
    ).toBe(true);
    const snappedCurve = engine
      .getActiveHole()
      .pieces.find((p) => p.id === 'curve-a')!;
    const curveExit = collectHoleSockets(engine.getActiveHole()).find(
      (s) => s.pieceId === 'curve-a' && s.socket.name === 'exit'
    )!.socket.position;
    expect(curveExit[0]).toBeCloseTo(11.0, 2);
    expect(curveExit[2]).toBeCloseTo(-2.95, 2);
    expect(snappedCurve.angleDeg).toBeCloseTo(90.96, 1);
    engine.endDragUndo();
  });

  it('supports yaw/pitch/roll on obstacles and props and auto-matches ground slope on placement', () => {
    // 1. Exact Euler YXZ alignment for arbitrary upward normals & yaw
    const slopeRad = (25 * Math.PI) / 180;
    const rampNormal: [number, number, number] = [
      0,
      Math.cos(slopeRad),
      Math.sin(slopeRad),
    ];
    const bankNormal: [number, number, number] = [
      Math.sin(slopeRad),
      Math.cos(slopeRad),
      0,
    ];
    for (const n of [rampNormal, bankNormal]) {
      for (const yawDeg of [0, 35, -70, 140]) {
        const { pitchDeg, rollDeg } = surfaceNormalToPitchRollDeg(n, yawDeg);
        const m = eulerYXZMatrix3(yawDeg, pitchDeg, rollDeg);
        // Column 1 (local +Y) must match the target surface normal!
        expect(m[1]).toBeCloseTo(n[0], 2);
        expect(m[4]).toBeCloseTo(n[1], 2);
        expect(m[7]).toBeCloseTo(n[2], 2);
      }
    }

    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const store = new AppStore(
      { platform: 'desktop', mode: 'designer' },
      createMemoryStorage()
    );

    // 2. Placing a bumper_pin on a 25° sloped ramp auto-matches ground angle
    engine.setObstacleKind('bumper_pin');
    const pinId = engine.placeObstacleAt([0, 0.5, -2], 0, false, rampNormal);
    const pin = engine.getActiveHole().obstacles.find((o) => o.id === pinId)!;
    expect(pin.pitchDeg).toBeCloseTo(25, 0);
    expect(pin.rollDeg ?? 0).toBeCloseTo(0, 1);

    // Inspector exposes Yaw°, Pitch°, Roll° on bumper_pin
    engine.setSelection({ kind: 'obstacle', id: pinId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const pinHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(pinHtml).toContain('data-sel-num="yawDeg"');
    expect(pinHtml).toContain('data-sel-num="pitchDeg"');
    expect(pinHtml).toContain('data-sel-num="rollDeg"');

    // Manual pitch/roll edit on bumper_cylinder compiles with rotated top-cap normal (not hardcoded [0,1,0])
    engine.setObstacleKind('bumper_cylinder');
    const cylId = engine.placeObstacleAt([2, 0, -2], 0, true, rampNormal); // suppressSnap keeps upright
    const cyl = engine.getActiveHole().obstacles.find((o) => o.id === cylId)!;
    expect(cyl.pitchDeg).toBeUndefined();
    expect(cyl.rollDeg).toBeUndefined();
    engine.setSelection({ kind: 'obstacle', id: cylId });
    expect(engine.updateSelected({ yawDeg: 0, pitchDeg: 30, rollDeg: 0 })).toBe(
      true
    );
    expect(cyl.pitchDeg).toBeCloseTo(30, 1);

    const compiled = compileHole(engine.getActiveHole());
    const tiltedPinTop = compiled.staticTriangles.find(
      (t) =>
        t.material === 'stone' &&
        Math.abs(t.normal[1] - Math.cos(slopeRad)) < 0.03 &&
        Math.abs(t.normal[2] - Math.sin(slopeRad)) < 0.03
    );
    expect(tiltedPinTop).toBeDefined();
    compiled.dispose();

    // 3. Solids and ground-conforming props (boulder) match slope; tall trees stay upright by default but support manual pitch/roll
    engine.setSolidOptions({ shape: 'cylinder' });
    const solId = engine.placeSolidAt([-2, 0.4, -2], 0, false, bankNormal);
    const sol = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    expect(sol.rollDeg).toBeCloseTo(-25, 0);

    engine.setPropKind('boulder');
    const boulderId = engine.placePropAt([-3, 0, -3], 0, false, bankNormal);
    const boulder = engine.getActiveHole().props.find((p) => p.id === boulderId)!;
    expect(boulder.rollDeg).toBeCloseTo(-25, 0);

    engine.setPropKind('pine_tree');
    const treeId = engine.placePropAt([3, 0, -3], 0, false, bankNormal);
    const tree = engine.getActiveHole().props.find((p) => p.id === treeId)!;
    expect(tree.pitchDeg).toBeUndefined();
    expect(tree.rollDeg).toBeUndefined();

    engine.setSelection({ kind: 'prop', id: treeId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const propHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(propHtml).toContain('data-sel-num="pitchDeg"');
    expect(propHtml).toContain('data-sel-num="rollDeg"');
    expect(engine.updateSelected({ pitchDeg: 15, rollDeg: -10 })).toBe(true);
    expect(tree.pitchDeg).toBe(15);
    expect(tree.rollDeg).toBe(-10);
  });

  it('keeps speed mounds (dome_bump) and ramps grounded on sloped/curved surfaces and projects grid-snapped Y onto slope planes', () => {
    // 1. Grid-snapped placement on a sloped surface adjusts Y onto the tangent plane
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Sloped Dome Grounding'),
      createMemoryStorage()
    );
    const slopeRad = (22 * Math.PI) / 180;
    // Slope descending toward -Z: y(z) = 2.0 + (z - (-1.0)) * tan(22°)
    // Surface normal points upward and toward -Z: [0, cos(22°), -sin(22°)]
    const slopeNormal: [number, number, number] = [
      0,
      Math.cos(slopeRad),
      -Math.sin(slopeRad),
    ];
    // Click at z = -1.09 -> grid-snaps to z = -1.0 (dz = +0.09 uphill -> y should rise by 0.09 * tan(22°))
    const clickZ = -1.09;
    const clickY = 2.0 + (clickZ + 1.0) * Math.tan(slopeRad);
    engine.setObstacleKind('dome_bump');
    const domeId = engine.placeObstacleAt(
      [0.04, clickY, clickZ],
      0,
      false,
      slopeNormal
    );
    const placedDome = engine
      .getActiveHole()
      .obstacles.find((o) => o.id === domeId)!;
    expect(placedDome.position[0]).toBe(0);
    expect(placedDome.position[2]).toBe(-1);
    expect(placedDome.position[1]).toBeCloseTo(2.0, 2);

    // Same tangent-plane Y projection for solids and props
    const solidId = engine.placeSolidAt(
      [0.04, clickY, clickZ],
      0,
      false,
      slopeNormal
    );
    const placedSolid = engine.getActiveHole().solids!.find((s) => s.id === solidId)!;
    expect(placedSolid.position[2]).toBe(-1);
    expect(placedSolid.position[1]).toBeCloseTo(2.0, 2);

    engine.setPropKind('boulder');
    const propId = engine.placePropAt(
      [0.04, clickY, clickZ],
      0,
      false,
      slopeNormal
    );
    const placedProp = engine.getActiveHole().props.find((p) => p.id === propId)!;
    expect(placedProp.position[2]).toBe(-1);
    expect(placedProp.position[1]).toBeCloseTo(2.0, 2);

    // 2. Even if an existing saved dome_bump or wedge_ramp sits ~5 cm above a
    // convexly curving/angled spline, its flared grounded skirt ensures a rolling
    // ball rides up and over it instead of slipping underneath into the hollow interior.
    const hole = engine.getActiveHole();
    hole.obstacles = [
      {
        id: 'obs-floating-dome',
        kind: 'dome_bump',
        position: [0, 0.045, -1.5], // 4.5 cm above flat fairway (simulating convex crest / offset rim)
        yawDeg: 0,
        size: [0.85, 0.14, 0.85],
        material: 'fairway',
      },
      {
        id: 'obs-floating-ramp',
        kind: 'wedge_ramp',
        position: [0, 0.045, 0.8],
        yawDeg: 0,
        size: [0.85, 0.22, 0.95],
        material: 'fairway',
      },
    ];
    const compiled = compileHole(
      hole,
      engine.getCourse().environment.terrainColor
    );
    const physics = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -4,
      waterLevel: -2.2,
    });

    // Ball approaching the elevated dome_bump climbs over the dome (y > 0.14)
    const domeBall = physics.spawnBall('b-dome', [0, 0.02135, -0.5]);
    physics.applyBallImpulse('b-dome', [0, 0, -2.5]);
    let domeMaxY = 0;
    for (let i = 0; i < 120; i++) {
      physics.step(1 / 120);
      const b = physics.getBall('b-dome')!;
      if (b.position[1] > domeMaxY) domeMaxY = b.position[1];
    }
    expect(domeMaxY).toBeGreaterThan(0.14);
    expect(domeBall.id).toBe('b-dome');

    // Ball approaching the elevated wedge_ramp climbs up the ramp instead of rolling underneath
    physics.spawnBall('b-ramp', [0, 0.02135, 1.9]);
    physics.applyBallImpulse('b-ramp', [0, 0, -2.8]);
    let rampMaxY = 0;
    for (let i = 0; i < 120; i++) {
      physics.step(1 / 120);
      const b = physics.getBall('b-ramp')!;
      if (b.position[1] > rampMaxY) rampMaxY = b.position[1];
    }
    expect(rampMaxY).toBeGreaterThan(0.18);
    compiled.dispose();
  });
});
