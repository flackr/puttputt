import type { StorageLike } from '../../src/core/settings.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { validateCourseDefinition } from '../../src/course/schema.ts';
import {
  SOLID_SHAPE_CATALOG,
  buildSolidTriangles,
  resolveSolidSegments,
} from '../../src/course/solid-geometry.ts';
import { createNewCustomCourse } from '../../src/course/storage.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';
import { renderDesignerStudioHtml } from '../../src/ui/designer-ui.ts';
import { AppStore } from '../../src/ui/store.ts';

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

describe('Solids, Nested Grouping & Cross-Course Copy/Paste', () => {
  it('compiles all 8 Solid shapes with custom colors into a single batched mesh and applies custom restitution/friction physics', () => {
    const course = createNewCustomCourse('Solids Physics Test');
    const hole = course.holes[0];
    hole.solids = SOLID_SHAPE_CATALOG.map((spec, idx) => ({
      id: `sol-${spec.id}`,
      shape: spec.id,
      position: [idx * 2 - 7, 0, -1],
      yawDeg: 0,
      scale: [...spec.defaultScale],
      color: idx % 2 === 0 ? '#ef4444' : '#38bdf8',
      materialPreset: 'stone',
    }));

    expect(validateCourseDefinition(course).valid).toBe(true);

    const compiled = compileHole(hole);
    // All 8 differently-colored solids batch into ONE single `surface:solids` mesh!
    let solidsMeshCount = 0;
    compiled.renderGroup.traverse((obj) => {
      if (obj.name === 'surface:solids') solidsMeshCount++;
    });
    expect(solidsMeshCount).toBe(1);
    compiled.dispose();

    // 1. Custom restitution test: bouncy wall (e=1.4) rebounds much faster than soft wall (e=0.05)
    const makeBounceWall = (restitution: number) => {
      const floor = buildSolidTriangles({
        id: 'floor',
        shape: 'box',
        position: [0, -0.2, 0],
        scale: [4, 0.2, 6],
        color: '#22c55e',
        playable: true,
        restitution: 0.1,
        friction: 0.05,
      });
      const wall = buildSolidTriangles({
        id: 'wall',
        shape: 'box',
        position: [0, 0, -1.0],
        scale: [2.0, 0.6, 0.2],
        color: '#ef4444',
        playable: false,
        restitution,
        friction: 0.1,
      });
      const world = new PhysicsWorld({
        triangles: [...floor, ...wall],
        cups: [],
        oobMinY: -3,
        waterLevel: -2,
      });
      const ball = world.spawnBall('p1', [0, 0, 0.2]);
      world.applyBallImpulse('p1', [0, 0, -2.5], true);
      for (let i = 0; i < 160; i++) world.step(1 / 240);
      return ball.velocity[2];
    };
    const bouncyVz = makeBounceWall(1.4);
    const softVz = makeBounceWall(0.05);
    expect(bouncyVz).toBeGreaterThan(2.4);
    expect(softVz).toBeLessThan(0.35);

    // 2. Custom friction test: slippery playable solid rolls far; sticky playable solid stops quickly
    const rollOnFriction = (friction: number) => {
      const slab = buildSolidTriangles({
        id: 'slab',
        shape: 'box',
        position: [0, -0.2, -2],
        scale: [3, 0.2, 8],
        color: '#a5e4ff',
        playable: true,
        restitution: 0.1,
        friction,
      });
      const world = new PhysicsWorld({
        triangles: slab,
        cups: [],
        oobMinY: -3,
        waterLevel: -2,
      });
      const ball = world.spawnBall('p1', [0, 0, 1.5]);
      world.applyBallImpulse('p1', [0, 0, -1.8], true);
      for (let i = 0; i < 400; i++) world.step(1 / 240);
      return -ball.position[2];
    };
    expect(rollOnFriction(0.02)).toBeGreaterThan(rollOnFriction(0.85) + 0.8);

    // 3. Hollow arch tunnel lets a ball roll cleanly straight underneath!
    const archFloor = buildSolidTriangles({
      id: 'floor',
      shape: 'box',
      position: [0, -0.2, 0],
      scale: [4, 0.2, 6],
      color: '#46b864',
      playable: true,
      friction: 0.05,
    });
    const arch = buildSolidTriangles({
      id: 'arch',
      shape: 'arch',
      position: [0, 0, 0],
      scale: [1.8, 1.4, 0.5],
      color: '#d97706',
      playable: false,
    });
    const archWorld = new PhysicsWorld({
      triangles: [...archFloor, ...arch],
      cups: [],
      oobMinY: -3,
      waterLevel: -2,
    });
    const archBall = archWorld.spawnBall('p1', [0, 0, 1.2]);
    archWorld.applyBallImpulse('p1', [0, 0, -2.2], true);
    for (let i = 0; i < 360; i++) archWorld.step(1 / 240);
    expect(archBall.position[2]).toBeLessThan(-1.0);
  });

  it('supports Shift+Click multi-select, nested groups, group move/rotate/scale, ungroup, and Undo', () => {
    const storage = createMemoryStorage();
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Grouping Test'),
      storage
    );

    engine.setSolidOptions({ shape: 'box', preset: 'wood_bumper', color: '#b67b4b' });
    const s1 = engine.placeSolidAt([-1, 0, 0], 0, true);
    engine.setSolidOptions({ shape: 'cone', preset: 'elastic_bumper', color: '#ef4444' });
    const s2 = engine.placeSolidAt([1, 0, 0], 0, true);
    engine.setSolidOptions({ shape: 'sphere', preset: 'ice', color: '#38bdf8' });
    const s3 = engine.placeSolidAt([0, 0, -2], 0, true);

    // Drag a single solid directly via applyGizmoDrag('move_xz') & ('move_y')
    engine.setSelection({ kind: 'solid', id: s1 }, true);
    expect(engine.applyGizmoDrag('move_xz', [-2.5, 0, 1.0], false, true)).toBe(true);
    expect(engine.applyGizmoDrag('move_y', [-2.5, 0.5, 1.0], false, true)).toBe(true);
    const draggedS1 = engine.getActiveHole().solids!.find((s) => s.id === s1)!;
    expect(draggedS1.position[0]).toBeCloseTo(-2.5, 2);
    expect(draggedS1.position[1]).toBeCloseTo(0.5, 2);
    expect(draggedS1.position[2]).toBeCloseTo(1.0, 2);
    // Reset s1 back to [-1, 0, 0] for multi-select & grouping assertions
    engine.applyGizmoDrag('move_xz', [-1, 0, 0], false, true);
    engine.applyGizmoDrag('move_y', [-1, 0, 0], false, true);

    // Shift+Click s1 and s2 -> drag BOTH together in XZ without jumping!
    engine.setSelection({ kind: 'solid', id: s1 }, true);
    engine.toggleMultiSelect({ kind: 'solid', id: s2 });
    expect(engine.getSnapshot().multiSelection).toHaveLength(2);
    engine.setPrimaryInMultiSelection({ kind: 'solid', id: s1 });
    expect(engine.applyGizmoDrag('move_xz', [0, 0, 1], false, true)).toBe(true);
    expect(engine.getActiveHole().solids!.find((s) => s.id === s1)!.position[0]).toBeCloseTo(0, 2);
    expect(engine.getActiveHole().solids!.find((s) => s.id === s2)!.position[0]).toBeCloseTo(2, 2);
    expect(engine.getActiveHole().solids!.find((s) => s.id === s2)!.position[2]).toBeCloseTo(1, 2);
    // Drag back
    engine.applyGizmoDrag('move_xz', [-1, 0, 0], false, true);

    const innerGroupId = engine.groupSelection('Twin Pillars');
    expect(innerGroupId).toBeTruthy();
    expect(engine.getSnapshot().selection).toEqual({
      kind: 'group',
      id: innerGroupId,
    });

    // Clicking a member resolves to its enclosing group
    engine.setSelection({ kind: 'solid', id: s1 }, true);
    expect(engine.getSnapshot().selection).toEqual({
      kind: 'group',
      id: innerGroupId,
    });

    // Nest innerGroup + s3 into an outer parent group!
    engine.toggleMultiSelect({ kind: 'solid', id: s3 });
    expect(engine.getSnapshot().multiSelection).toHaveLength(2);
    const outerGroupId = engine.groupSelection('Monument');
    expect(outerGroupId).toBeTruthy();

    const holeBefore = engine.getActiveHole();
    const outerGrp = holeBefore.groups!.find((g) => g.id === outerGroupId)!;
    expect(outerGrp.memberIds).toContain(innerGroupId);
    expect(outerGrp.memberIds).toContain(s3);

    // Move outer group by (+3, +0.5, -2) -> moves inner group AND all 3 descendant solids!
    const origS1 = [...holeBefore.solids!.find((s) => s.id === s1)!.position];
    const origS3 = [...holeBefore.solids!.find((s) => s.id === s3)!.position];
    engine.updateSelected({
      x: outerGrp.position[0] + 3,
      y: outerGrp.position[1] + 0.5,
      z: outerGrp.position[2] - 2,
    });
    const movedS1 = engine.getActiveHole().solids!.find((s) => s.id === s1)!;
    const movedS3 = engine.getActiveHole().solids!.find((s) => s.id === s3)!;
    expect(movedS1.position[0]).toBeCloseTo(origS1[0] + 3, 2);
    expect(movedS1.position[1]).toBeCloseTo(origS1[1] + 0.5, 2);
    expect(movedS3.position[2]).toBeCloseTo(origS3[2] - 2, 2);

    // Scale outer group by 2x -> scales descendant solid dimensions too!
    const s1ScaleBefore = [...movedS1.scale];
    engine.updateSelected({ scaleUniform: 2 });
    const scaledS1 = engine.getActiveHole().solids!.find((s) => s.id === s1)!;
    expect(scaledS1.scale[0]).toBeCloseTo(s1ScaleBefore[0] * 2, 2);
    expect(scaledS1.scale[1]).toBeCloseTo(s1ScaleBefore[1] * 2, 2);

    // Rotate outer group by 90° -> rotates descendant yawDeg cleanly!
    engine.updateSelected({ yawDeg: 90 });
    const rotatedS1 = engine.getActiveHole().solids!.find((s) => s.id === s1)!;
    expect(Math.abs(rotatedS1.yawDeg ?? 0)).toBeCloseTo(90, 1);

    // Enter group lets user edit child directly; Exit returns to outer group
    expect(engine.enterSelectedGroup()).toBe(true);
    expect(engine.getSnapshot().activeEditGroupId).toBe(outerGroupId);
    engine.exitEditGroup();
    expect(engine.getSnapshot().selection).toEqual({
      kind: 'group',
      id: outerGroupId,
    });

    // Ungroup outer dissolves outer while preserving inner group & undoability
    expect(engine.ungroupSelected()).toBe(true);
    expect(
      engine.getActiveHole().groups!.some((g) => g.id === outerGroupId)
    ).toBe(false);
    expect(
      engine.getActiveHole().groups!.some((g) => g.id === innerGroupId)
    ).toBe(true);

    // Undo restores the outer group!
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.some((g) => g.id === outerGroupId)
    ).toBe(true);
  });

  it('copies and pastes nested groups and entire holes across different courses with Undo', () => {
    const sharedStorage = createMemoryStorage();

    // Course A: build a grouped pair of colored solids on Hole 1
    const courseA = createNewCustomCourse('Course Alpha');
    courseA.holes[0].name = 'Alpha Archway';
    const engineA = new CourseDesignerEngine(courseA, sharedStorage);
    engineA.setSolidOptions({ shape: 'arch', color: '#d97706' });
    const archId = engineA.placeSolidAt([0, 0, -1], 0, true);
    engineA.setSolidOptions({ shape: 'torus', color: '#06b6d4' });
    const ringId = engineA.placeSolidAt([0, 0, -2.5], 0, true);

    engineA.setSelection({ kind: 'solid', id: archId }, true);
    engineA.toggleMultiSelect({ kind: 'solid', id: ringId });
    const grpId = engineA.groupSelection('Portal Pair');
    expect(grpId).toBeTruthy();

    // 1. Copy the grouped Portal Pair in Course A -> paste into Course B!
    const copiedObj = engineA.copySelectionToClipboard();
    expect(copiedObj).not.toBeNull();
    expect(copiedObj!.count).toBe(1);

    const courseB = createNewCustomCourse('Course Beta');
    const engineB = new CourseDesignerEngine(courseB, sharedStorage);
    expect(engineB.getSnapshot().clipboardKind).toBe('objects');

    const pastedObj = engineB.pasteFromClipboard();
    expect(pastedObj).toEqual({ kind: 'objects', count: 2 });
    const holeB = engineB.getActiveHole();
    expect(holeB.solids).toHaveLength(2);
    expect(holeB.groups).toHaveLength(1);
    // IDs were freshly remapped (no collisions with Course A!)
    expect(holeB.groups![0].id).not.toBe(grpId);
    expect(holeB.solids!.every((s) => s.id !== archId && s.id !== ringId)).toBe(
      true
    );
    // Group membership references the NEW remapped solid IDs
    for (const memberId of holeB.groups![0].memberIds) {
      expect(holeB.solids!.some((s) => s.id === memberId)).toBe(true);
    }

    // 2. Copy entire Hole 1 from Course A -> paste after Hole 1 in Course B!
    const copiedHole = engineA.copyActiveHoleToClipboard();
    expect(copiedHole?.holeName).toBe('Alpha Archway');

    const pastedHole = engineB.pasteFromClipboard();
    expect(pastedHole).toEqual({ kind: 'hole', count: 1, holeIndex: 1 });
    expect(engineB.getCourse().holes).toHaveLength(2);
    expect(engineB.getSnapshot().activeHoleIndex).toBe(1);
    expect(engineB.getActiveHole().name).toBe('Alpha Archway');
    expect(engineB.getActiveHole().solids).toHaveLength(2);
    expect(engineB.getActiveHole().groups).toHaveLength(1);
    expect(engineB.getActiveHole().id).not.toBe(engineA.getActiveHole().id);

    // Undo cleanly removes the pasted hole!
    expect(engineB.undo()).toBe(true);
    expect(engineB.getCourse().holes).toHaveLength(1);
  });

  it('supports configurable point counts (segments) on smooth solids, Inspector UI, Convert to Shape, validation, and undo coalescing', () => {
    const smoothShapes = ['cylinder', 'cone', 'sphere', 'arch', 'torus'] as const;
    for (const shape of smoothShapes) {
      const baseTris = buildSolidTriangles({
        id: `base-${shape}`,
        shape,
        position: [0, 0, 0],
        scale: [1, 1, 1],
        color: '#38bdf8',
      });
      const hiResTris = buildSolidTriangles({
        id: `hi-${shape}`,
        shape,
        position: [0, 0, 0],
        scale: [1, 1, 1],
        segments: 28,
        color: '#38bdf8',
      });
      const lowResTris = buildSolidTriangles({
        id: `lo-${shape}`,
        shape,
        position: [0, 0, 0],
        scale: [1, 1, 1],
        segments: 4,
        color: '#38bdf8',
      });
      expect(hiResTris.length).toBeGreaterThan(baseTris.length);
      expect(lowResTris.length).toBeLessThan(baseTris.length);
    }

    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const store = new AppStore(
      { platform: 'desktop', mode: 'designer' },
      createMemoryStorage()
    );

    // Non-smooth box hides the Points field
    engine.setSolidOptions({ shape: 'box', color: '#38bdf8' });
    const boxId = engine.placeSolidAt([0, 0, -1], 0, true);
    engine.setSelection({ kind: 'solid', id: boxId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    expect(renderDesignerStudioHtml(store.getState(), '', '')).not.toContain(
      'data-sel-num="segments"'
    );

    // Smooth cylinder exposes Points field, clamps to [3, 64], coalesces steps in undo, and preserves points in Convert to Shape
    engine.setSolidOptions({ shape: 'cylinder', color: '#f59e0b' });
    const cylId = engine.placeSolidAt([2, 0, -1], 0, true);
    engine.setSelection({ kind: 'solid', id: cylId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const cylHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(cylHtml).toContain('Points');
    expect(cylHtml).toContain('data-sel-num="segments"');

    // Step segments multiple times -> coalesces into one undo checkpoint
    engine.updateSelected({ segments: 18 });
    engine.updateSelected({ segments: 24 });
    engine.updateSelected({ segments: 32 });
    let cyl = engine.getActiveHole().solids!.find((s) => s.id === cylId)!;
    expect(cyl.segments).toBe(32);
    expect(resolveSolidSegments(cyl)).toBe(32);
    expect(validateCourseDefinition(engine.getCourse()).valid).toBe(true);

    // Clamping bounds (1 -> 3, 200 -> 64)
    engine.updateSelected({ segments: 200 });
    expect(engine.getActiveHole().solids!.find((s) => s.id === cylId)!.segments).toBe(64);
    engine.updateSelected({ segments: 24 });

    // Single undo reverts all coalesced segments steps back to default (undefined / 12)
    expect(engine.undo()).toBe(true);
    cyl = engine.getActiveHole().solids!.find((s) => s.id === cylId)!;
    expect(cyl.segments).toBeUndefined();
    expect(resolveSolidSegments(cyl)).toBe(12);

    // Single redo restores 24 points, and Convert to Shape produces a 24-vertex polygon
    expect(engine.redo()).toBe(true);
    engine.setSelection({ kind: 'solid', id: cylId });
    expect(engine.convertSelectedToShape()).toBe(true);
    const convertedId = engine.getSnapshot().selection!.id;
    const convertedPoly = engine
      .getActiveHole()
      .polygons.find((p) => p.id === convertedId)!;
    expect(convertedPoly.vertices).toHaveLength(24);

    // Schema rejects out-of-range segments
    const badCourse = JSON.parse(JSON.stringify(engine.getCourse()));
    badCourse.holes[0].solids.push({
      id: 'bad-seg',
      shape: 'sphere',
      position: [0, 0, 0],
      scale: [1, 1, 1],
      segments: 120,
      color: '#ffffff',
    });
    expect(validateCourseDefinition(badCourse).valid).toBe(false);
  });

  it('supports uniform radius, thickness, and pillar height on arches and rings without non-uniform distortion', () => {
    const engine = new CourseDesignerEngine(undefined, createMemoryStorage());
    const store = new AppStore(
      { platform: 'desktop', mode: 'designer' },
      createMemoryStorage()
    );

    // 1. Place an Arch -> defaults to parametric uniform arch
    engine.setSolidOptions({ shape: 'arch', color: '#d97706' });
    const archId = engine.placeSolidAt([0, 0, -2], 0, true);
    engine.setSelection({ kind: 'solid', id: archId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const archHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(archHtml).toContain('data-sel-num="radius"');
    expect(archHtml).toContain('data-sel-num="thickness"');
    expect(archHtml).toContain('data-sel-num="archHeight"');

    // Adjust thickness, radius, and pillar height independently
    expect(
      engine.updateSelected({ radius: 1.2, thickness: 0.15, archHeight: 1.5 })
    ).toBe(true);
    const arch = engine.getActiveHole().solids!.find((s) => s.id === archId)!;
    expect(arch.radius).toBe(1.2);
    expect(arch.thickness).toBe(0.15);
    expect(arch.archHeight).toBe(1.5);
    expect(arch.scale[0]).toBeCloseTo(2.4, 3);
    expect(arch.scale[1]).toBeCloseTo(2.7, 3); // 1.5 pillar + 1.2 circular curve
    expect(validateCourseDefinition(engine.getCourse()).valid).toBe(true);

    // Verify compiled arch geometry has uniform 0.15m wall thickness on BOTH pillars and crown
    const archTris = buildSolidTriangles({
      ...arch,
      position: [0, 0, 0],
      segments: 16,
    });
    const verts = archTris.flatMap((t) => [t.a, t.b, t.c]);
    const maxOuterX = Math.max(...verts.map((v) => v[0]));
    const minInnerRightX = Math.min(
      ...verts.filter((v) => v[0] > 0.05 && Math.abs(v[1]) < 1e-4).map((v) => v[0])
    );
    const maxCrownY = Math.max(...verts.map((v) => v[1]));
    const innerCrownY = Math.max(
      ...verts
        .filter((v) => Math.abs(v[0]) < 1e-3 && v[1] < maxCrownY - 0.01)
        .map((v) => v[1])
    );
    expect(maxOuterX).toBeCloseTo(1.2, 3);
    expect(maxOuterX - minInnerRightX).toBeCloseTo(0.15, 3); // pillar thickness
    expect(maxCrownY).toBeCloseTo(2.7, 3);
    expect(maxCrownY - innerCrownY).toBeCloseTo(0.15, 3); // crown thickness matches pillar!

    // Setting archHeight = 0 produces a clean pure semicircle (total height == radius)
    expect(engine.updateSelected({ archHeight: 0 })).toBe(true);
    expect(arch.scale[1]).toBeCloseTo(1.2, 3);
    const halfArchTris = buildSolidTriangles({
      ...arch,
      position: [0, 0, 0],
      segments: 12,
    });
    const halfVerts = halfArchTris.flatMap((t) => [t.a, t.b, t.c]);
    expect(Math.max(...halfVerts.map((v) => v[1]))).toBeCloseTo(1.2, 3);
    expect(Math.min(...halfVerts.map((v) => v[1]))).toBeCloseTo(0, 3);

    // 2. Place a Ring (torus) -> exposes Radius & Thickness (NOT Pillar Height)
    engine.setSolidOptions({ shape: 'torus', color: '#06b6d4' });
    const ringId = engine.placeSolidAt([3, 0, -2], 0, true);
    engine.setSelection({ kind: 'solid', id: ringId });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const ringHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(ringHtml).toContain('data-sel-num="radius"');
    expect(ringHtml).toContain('data-sel-num="thickness"');
    expect(ringHtml).not.toContain('data-sel-num="archHeight"');

    // Adjust ring radius & thickness -> uniform circular outer ring & uniform circular tube
    expect(engine.updateSelected({ radius: 1.5, thickness: 0.2 })).toBe(true);
    const ring = engine.getActiveHole().solids!.find((s) => s.id === ringId)!;
    expect(ring.radius).toBe(1.5);
    expect(ring.thickness).toBe(0.2);
    expect(ring.scale).toEqual([3, 3, 0.2]);
    expect(validateCourseDefinition(engine.getCourse()).valid).toBe(true);

    const ringTris = buildSolidTriangles({
      ...ring,
      position: [0, 0, 0],
      segments: 24,
    });
    const rVerts = ringTris.flatMap((t) => [t.a, t.b, t.c]);
    expect(Math.max(...rVerts.map((v) => v[0]))).toBeCloseTo(1.5, 2);
    expect(Math.max(...rVerts.map((v) => v[1]))).toBeCloseTo(3.0, 2);
    expect(Math.min(...rVerts.map((v) => v[1]))).toBeCloseTo(0, 2);
    expect(Math.max(...rVerts.map((v) => v[2]))).toBeCloseTo(0.1, 2);
    expect(Math.min(...rVerts.map((v) => v[2]))).toBeCloseTo(-0.1, 2);

    // Inner hole diameter = 2 * (1.5 - 0.2) = 2.6m -> minimum radial distance from center (0, 1.5) is 1.3m
    const minRadialFromCenter = Math.min(
      ...rVerts.map((v) => Math.hypot(v[0], v[1] - 1.5))
    );
    expect(minRadialFromCenter).toBeCloseTo(1.3, 2);

    // Switching ring shape to box cleans up radius/thickness
    expect(engine.updateSelected({ shape: 'box' })).toBe(true);
    expect(ring.radius).toBeUndefined();
    expect(ring.thickness).toBeUndefined();

    // Schema rejects invalid radius / thickness / archHeight
    const badSolidCourse = JSON.parse(JSON.stringify(engine.getCourse()));
    badSolidCourse.holes[0].solids.push({
      id: 'bad-arch',
      shape: 'arch',
      position: [0, 0, 0],
      scale: [1, 1, 1],
      radius: 0.01,
      thickness: -0.5,
      archHeight: -1,
      color: '#ffffff',
    });
    const badRes = validateCourseDefinition(badSolidCourse);
    expect(badRes.valid).toBe(false);
    expect(badRes.errors.some((e) => e.includes('.radius'))).toBe(true);
    expect(badRes.errors.some((e) => e.includes('.thickness'))).toBe(true);
    expect(badRes.errors.some((e) => e.includes('.archHeight'))).toBe(true);
  });

  it('edits object pivot/handle point without moving geometry, pivots rotations around it, and supports Center/Bottom presets', () => {
    const storage = createMemoryStorage();
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Pivot Edit Test'),
      storage
    );
    engine.setSnapOptions(0, false);

    // 1. Rotated solid box at [2, 0, -1], scale [2, 1, 1], yaw 30°
    engine.setSolidOptions({ shape: 'box', color: '#38bdf8' });
    const solId = engine.placeSolidAt([2, 0, -1], 30, true);
    engine.setSelection({ kind: 'solid', id: solId });
    engine.updateSelected({ scaleX: 2.0, scaleY: 1.0, scaleZ: 1.0 });

    const solBefore = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    const trisBefore = buildSolidTriangles(solBefore);
    const vertsBefore = trisBefore.flatMap((t) => [t.a, t.b, t.c]);

    // Move pivot to [3.0, 0.5, -1.5] -> geometry vertices MUST stay stationary!
    expect(engine.setSelectedPivotWorld([3.0, 0.5, -1.5])).toBe(true);
    const solAfter = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    expect(solAfter.position).toEqual([3, 0.5, -1.5]);
    expect(solAfter.pivot).toBeDefined();

    const trisAfter = buildSolidTriangles(solAfter);
    const vertsAfter = trisAfter.flatMap((t) => [t.a, t.b, t.c]);
    expect(vertsAfter).toHaveLength(vertsBefore.length);
    for (let i = 0; i < vertsBefore.length; i++) {
      expect(vertsAfter[i][0]).toBeCloseTo(vertsBefore[i][0], 2);
      expect(vertsAfter[i][1]).toBeCloseTo(vertsBefore[i][1], 2);
      expect(vertsAfter[i][2]).toBeCloseTo(vertsBefore[i][2], 2);
    }

    // Center preset moves pivot to geometric center (y = 0.5) while keeping geometry stationary
    expect(engine.applySelectedPivotPreset('center')).toBe(true);
    const solCentered = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    expect(solCentered.position[0]).toBeCloseTo(2, 2);
    expect(solCentered.position[1]).toBeCloseTo(0.5, 2);
    expect(solCentered.position[2]).toBeCloseTo(-1, 2);
    expect(solCentered.pivot?.[1]).toBeCloseTo(0.5, 2);

    // Bottom preset restores default bottom-center origin (deletes pivot)
    expect(engine.applySelectedPivotPreset('bottom')).toBe(true);
    const solBottom = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    expect(solBottom.position[0]).toBeCloseTo(2, 2);
    expect(solBottom.position[1]).toBeCloseTo(0, 2);
    expect(solBottom.position[2]).toBeCloseTo(-1, 2);
    expect(solBottom.pivot).toBeUndefined();

    // Properties UI renders Pivot / Handle card with axis inputs and Center/Bottom shortcuts
    const store = new AppStore({ platform: 'desktop', mode: 'designer' });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const html = renderDesignerStudioHtml(store.getState(), '', '');
    expect(html).toContain('Pivot / Handle');
    expect(html).toContain('data-pivot-axis="0"');
    expect(html).toContain('data-pivot-preset="center"');
    expect(html).toContain('data-pivot-preset="bottom"');

    // 2. Group pivot edit moves ONLY grp.position, NOT child entities, and rotates children around the new pivot!
    const sol2Id = engine.placeSolidAt([4, 0, -1], 0, true);
    engine.setSelection({ kind: 'solid', id: solId });
    engine.toggleMultiSelect({ kind: 'solid', id: sol2Id });
    const grpId = engine.groupSelection('Pivot Group')!;
    const childPosBefore = [
      ...engine.getActiveHole().solids!.find((s) => s.id === solId)!.position,
    ];
    expect(engine.setSelectedPivotWorld([0, 0, 0])).toBe(true);
    const childPosAfterPivot = engine
      .getActiveHole()
      .solids!.find((s) => s.id === solId)!.position;
    expect(childPosAfterPivot).toEqual(childPosBefore);

    // Rotating group +90° around world origin [0, 0, 0] moves child from [2, 0, -1] to [-1, 0, -2]
    expect(engine.rotateSelectedBy(90)).toBe(true);
    const childRotated = engine
      .getActiveHole()
      .solids!.find((s) => s.id === solId)!.position;
    expect(childRotated[0]).toBeCloseTo(-1, 2);
    expect(childRotated[2]).toBeCloseTo(-2, 2);
    expect(engine.getActiveHole().groups!.find((g) => g.id === grpId)!.position).toEqual([
      0, 0, 0,
    ]);

    // 3. Polygon pivot edit rotates vertices around custom pivot
    const polyId = engine.placePolygonAt([0, 0, 0], 'square');
    engine.setSelection({ kind: 'polygon', id: polyId });
    expect(engine.setSelectedPivotWorld([2, 0, 0])).toBe(true);
    const polyBeforeRot = engine
      .getActiveHole()
      .polygons.find((p) => p.id === polyId)!;
    expect(polyBeforeRot.pivot).toEqual([2, 0, 0]);
    expect(engine.rotateSelectedBy(90)).toBe(true);
    const polyAfterRot = engine
      .getActiveHole()
      .polygons.find((p) => p.id === polyId)!;
    // Centroid originally at [0, 0, 0], rotated +90° around [2, 0, 0] -> [2, 0, 2]
    const avgX =
      polyAfterRot.vertices.reduce((s, v) => s + v.x, 0) /
      polyAfterRot.vertices.length +
      polyAfterRot.position[0];
    const avgZ =
      polyAfterRot.vertices.reduce((s, v) => s + v.z, 0) /
      polyAfterRot.vertices.length +
      polyAfterRot.position[2];
    expect(avgX).toBeCloseTo(2, 2);
    expect(avgZ).toBeCloseTo(2, 2);
  });

  it('flags subtle_slope quality warnings for large gently-tilted greens/ice without false positives on flat or steep slopes', () => {
    const course = createNewCustomCourse('Subtle Slope Quality Test');
    const engine = new CourseDesignerEngine(course);
    const hole = engine.getActiveHole();

    // Baseline flat starter hole has zero subtle_slope warnings
    const flatReport = engine.runQualityCheck(compileHole(hole));
    expect(flatReport.issues.some((i) => i.kind === 'subtle_slope')).toBe(false);

    // Add a large 4m x 4m fairway polygon with a subtle 2.0° tilt -> MUST flag subtle_slope!
    hole.polygons.push({
      id: 'poly-subtle-fairway',
      position: [0, 0, -6],
      surface: 'fairway',
      tiltXDeg: 2.0,
      vertices: [
        { x: -2, z: -2 },
        { x: 2, z: -2 },
        { x: 2, z: 2 },
        { x: -2, z: 2 },
      ],
    });
    const subtleReport = engine.runQualityCheck(compileHole(hole));
    const subtleIssue = subtleReport.issues.find(
      (i) => i.kind === 'subtle_slope'
    );
    expect(subtleIssue).toBeDefined();
    expect(subtleIssue!.severity).toBe('warning');
    expect(subtleIssue!.selection).toEqual({
      kind: 'polygon',
      id: 'poly-subtle-fairway',
    });
    expect(subtleIssue!.highlightTriangles?.length ?? 0).toBeGreaterThan(0);

    // Increase tilt to a clearly visible 10° slope -> warning disappears!
    hole.polygons[hole.polygons.length - 1].tiltXDeg = 10.0;
    const steepReport = engine.runQualityCheck(compileHole(hole));
    expect(steepReport.issues.some((i) => i.kind === 'subtle_slope')).toBe(
      false
    );

    // Subtle 1.2° ice sheet is also flagged because ice rolls easily on shallow slopes
    hole.polygons[hole.polygons.length - 1].surface = 'ice';
    hole.polygons[hole.polygons.length - 1].tiltXDeg = 1.2;
    const iceReport = engine.runQualityCheck(compileHole(hole));
    expect(iceReport.issues.some((i) => i.kind === 'subtle_slope')).toBe(true);
  });

  it('warns on short walkable animated hazards over playable greens (with one-click Fix) and excludes playable platforms & tall walls', () => {
    const course = createNewCustomCourse('Walkable Moving Hazard Test');
    const engine = new CourseDesignerEngine(course);
    const hole = engine.getActiveHole();

    // Add a short (0.35m tall) non-playable animated solid sweeping over the starter green
    hole.solids = [
      {
        id: 'short-sweeper',
        shape: 'box',
        position: [-0.6, 0, 0],
        scale: [0.4, 0.35, 0.5],
        color: '#ef4444',
        materialPreset: 'wood_bumper',
        playable: false,
        motion: {
          enabled: true,
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [0.6, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              durationSec: 2,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
      // A tall 1.4m animated wall cannot be stepped onto (exceeds player step-up height) -> NOT flagged
      {
        id: 'tall-gate',
        shape: 'box',
        position: [-0.6, 0, -1.5],
        scale: [0.3, 1.4, 0.3],
        color: '#64748b',
        materialPreset: 'stone',
        playable: false,
        motion: {
          enabled: true,
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [0.6, 0, -1.5],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              durationSec: 2,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
      // An intentionally playable moving fairway ferry/platform -> NOT flagged
      {
        id: 'moving-ferry',
        shape: 'box',
        position: [3.5, -0.2, 0],
        scale: [1.2, 0.25, 1.2],
        color: '#22c55e',
        materialPreset: 'fairway',
        playable: true,
        motion: {
          enabled: true,
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [5.5, -0.2, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              durationSec: 2,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
    ];

    const compiledBefore = compileHole(hole);
    const reportBefore = engine.runQualityCheck(compiledBefore);
    compiledBefore.dispose();

    const hazardIssues = reportBefore.issues.filter(
      (i) => i.kind === 'walkable_moving_hazard'
    );
    expect(hazardIssues).toHaveLength(1);
    expect(hazardIssues[0].entityId).toBe('short-sweeper');
    expect(hazardIssues[0].canFix).toBe(true);
    expect(hazardIssues[0].highlightTriangles?.length ?? 0).toBeGreaterThan(0);

    // Applying one-click Fix sets walkable = false and clears the warning
    const fixRes = engine.fixQualityIssue(hazardIssues[0]);
    expect(fixRes.fixed).toBe(true);
    expect(
      engine.getActiveHole().solids!.find((s) => s.id === 'short-sweeper')!
        .walkable
    ).toBe(false);

    const compiledAfter = compileHole(engine.getActiveHole());
    const reportAfter = engine.runQualityCheck(compiledAfter);
    compiledAfter.dispose();
    expect(
      reportAfter.issues.some((i) => i.kind === 'walkable_moving_hazard')
    ).toBe(false);
  });

  it('warns on playable areas blocked overhead within 0.3m for standing VR players and clears when roof is raised or floor is wood/OOB', () => {
    const course = createNewCustomCourse('VR Unreachable Playable Area Test');
    const engine = new CourseDesignerEngine(course);
    const hole = engine.getActiveHole();

    // Add a 3m x 3m fairway pad covered by a low roof slab at y = 1.0m
    hole.polygons.push({
      id: 'poly-under-roof',
      position: [6, 0, 0],
      surface: 'fairway',
      vertices: [
        { x: -1.5, z: -1.5 },
        { x: 1.5, z: -1.5 },
        { x: 1.5, z: 1.5 },
        { x: -1.5, z: 1.5 },
      ],
    });
    hole.solids = [
      {
        id: 'low-roof',
        shape: 'box',
        position: [6, 1.0, 0],
        scale: [2.4, 0.2, 2.4],
        color: '#78716c',
        materialPreset: 'stone',
        playable: false,
      },
      // Narrow 0.2m beam at y = 1.0m over the starter green (player can easily stand within 0.3m to either side)
      {
        id: 'narrow-beam',
        shape: 'box',
        position: [0, 1.0, 0],
        scale: [0.2, 0.15, 1.8],
        color: '#b67b4b',
        materialPreset: 'wood_bumper',
        playable: false,
      },
    ];

    const compiledBlocked = compileHole(hole);
    const blockedReport = engine.runQualityCheck(compiledBlocked);
    compiledBlocked.dispose();

    const unreachable = blockedReport.issues.filter(
      (i) => i.kind === 'unreachable_playable_area'
    );
    expect(unreachable).toHaveLength(1);
    expect(unreachable[0].entityId).toBe('poly-under-roof');
    expect(unreachable[0].message).toContain('0.3 m');
    expect(unreachable[0].message.toLowerCase()).toContain('wood');
    expect(unreachable[0].highlightTriangles?.length ?? 0).toBeGreaterThan(0);

    // 1. Raising the roof above standing headroom (y = 2.0m) clears the warning
    hole.solids[0].position[1] = 2.0;
    const compiledTall = compileHole(hole);
    const tallReport = engine.runQualityCheck(compiledTall);
    compiledTall.dispose();
    expect(
      tallReport.issues.some((i) => i.kind === 'unreachable_playable_area')
    ).toBe(false);

    // 2. Lowering roof back to y = 1.0m but switching floor surface to wood_bumper (OOB) also clears the warning
    hole.solids[0].position[1] = 1.0;
    hole.polygons[hole.polygons.length - 1].surface = 'wood_bumper';
    const compiledWood = compileHole(hole);
    const woodReport = engine.runQualityCheck(compiledWood);
    compiledWood.dispose();
    expect(
      woodReport.issues.some((i) => i.kind === 'unreachable_playable_area')
    ).toBe(false);
  });
});
