import * as THREE from 'three';
import { compileHole } from '../../src/course/compiler.ts';
import type {
  CourseDefinition,
  MotionEasingKind,
  MotionPath,
} from '../../src/course/schema.ts';
import { createNewCustomCourse } from '../../src/course/storage.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
import { DesignerGizmos } from '../../src/designer/gizmos.ts';
import {
  computeMotionCycleDuration,
  evalMotionEasing,
  evaluateMotionPoseAt,
  type EvaluatedMotionPose,
} from '../../src/physics/motion-path.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

describe('Deterministic Motion Path Solver', () => {
  const easings: MotionEasingKind[] = [
    'linear',
    'ease',
    'ease-in',
    'ease-out',
    'ease-in-out',
  ];

  test('all 5 easings are bounded, monotonic, and bit-exact deterministic', () => {
    for (const kind of easings) {
      expect(evalMotionEasing(kind, 0)).toBe(0);
      expect(evalMotionEasing(kind, 1)).toBe(1);
      expect(evalMotionEasing(kind, -0.5)).toBe(0);
      expect(evalMotionEasing(kind, 1.5)).toBe(1);

      let prev = 0;
      for (let i = 1; i <= 20; i++) {
        const u = i / 20;
        const v1 = evalMotionEasing(kind, u);
        const v2 = evalMotionEasing(kind, u);
        expect(v1).toBe(v2);
        expect(v1).toBeGreaterThanOrEqual(prev - 1e-9);
        expect(v1).toBeLessThanOrEqual(1 + 1e-9);
        prev = v1;
      }
    }

    // Qualitative curve shape checks
    expect(evalMotionEasing('linear', 0.25)).toBeCloseTo(0.25, 6);
    expect(evalMotionEasing('ease-in', 0.25)).toBeLessThan(0.25);
    expect(evalMotionEasing('ease-out', 0.25)).toBeGreaterThan(0.25);
    expect(evalMotionEasing('ease-in-out', 0.5)).toBeCloseTo(0.5, 4);
    expect(evalMotionEasing('ease', 0.25)).toBeGreaterThan(0.25);
  });

  test('evaluates duration, delay, alternate ping-pong, loop wrap, and phaseSec accurately', () => {
    const basePose: EvaluatedMotionPose = {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    };
    const pingPong: MotionPath = {
      enabled: true,
      alternate: true,
      phaseSec: 0,
      startDelaySec: 1,
      keyframes: [
        {
          position: [4, 2, 0],
          rotation: [180, 0, 0],
          scale: [2, 1, 0.5],
          durationSec: 2,
          delaySec: 1,
          easing: 'linear',
        },
      ],
    };

    // Forward: startDelay(1) + leg base->kf0(2) + delay1(1) + reverse leg kf0->base(2) = 6s
    expect(computeMotionCycleDuration(pingPong)).toBeCloseTo(6, 5);

    const out: EvaluatedMotionPose = {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    };
    // During initial dwell [0, 1]
    evaluateMotionPoseAt(pingPong, 0.5, out, basePose);
    expect(out.position).toEqual([0, 0, 0]);
    expect(out.rotation[0]).toBeCloseTo(0, 4);
    expect(out.scale).toEqual([1, 1, 1]);

    // Halfway from base -> node 2 at t = 2.0s
    evaluateMotionPoseAt(pingPong, 2.0, out, basePose);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.position[1]).toBeCloseTo(1, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);
    expect(out.scale[0]).toBeCloseTo(1.5, 4);
    expect(out.scale[2]).toBeCloseTo(0.75, 4);

    // Dwelling at node 2 at t = 3.5s
    evaluateMotionPoseAt(pingPong, 3.5, out, basePose);
    expect(out.position[0]).toBeCloseTo(4, 4);
    expect(out.rotation[0]).toBeCloseTo(180, 4);

    // Halfway reversing node 2 -> base at t = 5.0s
    evaluateMotionPoseAt(pingPong, 5.0, out, basePose);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);

    // Phase offset shifts elapsed time forward by phaseSec
    const phased: MotionPath = { ...pingPong, phaseSec: 2.0 };
    evaluateMotionPoseAt(phased, 0, out, basePose);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);

    // Non-alternating loop animates basePose -> last node, then jumps back to basePose
    // (enabling continuous 0° -> 360° spinners with a single target keyframe!)
    const spinnerPath: MotionPath = {
      enabled: true,
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [2, 0, 0],
          rotation: [360, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2,
          delaySec: 0,
          easing: 'linear',
        },
      ],
    };
    expect(computeMotionCycleDuration(spinnerPath)).toBeCloseTo(2, 5);
    evaluateMotionPoseAt(spinnerPath, 1.0, out, basePose);
    expect(out.position[0]).toBeCloseTo(1, 4);
    expect(out.rotation[0]).toBeCloseTo(180, 4);
    // After 2.0s it jumps cleanly back to basePose and continues forward (t = 2.5s -> 90°, x = 0.5)
    evaluateMotionPoseAt(spinnerPath, 2.5, out, basePose);
    expect(out.position[0]).toBeCloseTo(0.5, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);
  });
});

describe('Compiled Motion Assemblies & Physics Integration', () => {
  function buildAnimatedGroupCourse(): CourseDefinition {
    const course = createNewCustomCourse('Motion Test', 'Tester');
    const hole = course.holes[0];
    hole.solids = [
      {
        id: 'solid-pusher',
        shape: 'box',
        position: [-1.5, 0, 0],
        scale: [0.5, 0.4, 1.2],
        yawDeg: 0,
        color: '#ef4444',
        materialPreset: 'wood_bumper',
        restitution: 0.75,
        friction: 0.12,
        playable: false,
      },
      {
        id: 'solid-cap',
        shape: 'cylinder',
        position: [-1.5, 0.4, 0],
        scale: [0.28, 0.3, 0.28],
        yawDeg: 0,
        color: '#facc15',
        materialPreset: 'wood_bumper',
      },
    ];
    hole.props.push({
      id: 'prop-anchored-lantern',
      kind: 'lantern',
      position: [-1.5, 0.7, 0],
      yawDeg: 0,
      scale: 0.8,
      anchorId: 'solid-pusher',
    });
    hole.groups = [
      {
        id: 'grp-pusher',
        name: 'Moving Gate',
        position: [-1.5, 0, 0],
        yawDeg: 0,
        pitchDeg: 0,
        rollDeg: 0,
        scale: [1, 1, 1],
        memberIds: ['solid-pusher', 'solid-cap'],
        motion: {
          enabled: true,
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [1.5, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              durationSec: 1.0,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
    ];
    return course;
  }

  test('compiles animated group + anchored prop into MovingObstacleController and pushes ball deterministically', () => {
    const course = buildAnimatedGroupCourse();
    const compiled = compileHole(course.holes[0]);

    expect(compiled.movingObstacles.hasObstacles()).toBe(true);
    expect(compiled.movingObstacles.dynamicTriangles.length).toBeGreaterThan(20);

    // At t = 0.5s, pusher moves from x = -1.5 to x = 0.0 (speed +3 m/s)
    compiled.movingObstacles.update(0.5);
    const sampler = compiled.movingObstacles.createPhysicsSampler();
    sampler.update(0.5);

    // Main controller and headless physics sampler produce identical triangle transforms
    expect(sampler.dynamicTriangles.length).toBe(
      compiled.movingObstacles.dynamicTriangles.length
    );
    expect(sampler.dynamicTriangles[0].a[0]).toBeCloseTo(
      compiled.movingObstacles.dynamicTriangles[0].a[0],
      6
    );
    expect(sampler.dynamicTriangles[0].motion?.linearVel[0]).toBeCloseTo(3.0, 2);

    // Preview override freezes assembly cleanly at a custom pose with zero velocity
    compiled.movingObstacles.setPreviewOverrides(
      new Map([
        [
          'grp-pusher',
          {
            position: [2.25, 0.2, 0],
            rotation: [45, 0, 0],
            scale: [1.5, 1, 1],
          },
        ],
      ])
    );
    expect(
      compiled.movingObstacles.dynamicTriangles[0].motion?.linearVel[0]
    ).toBe(0);
    expect(compiled.movingObstacles.dynamicTriangles[0].motion?.pivot[0]).toBeCloseTo(
      2.25,
      4
    );

    // Release preview override and simulate ball impact in PhysicsWorld!
    compiled.movingObstacles.setPreviewOverrides(null);
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups,
      oobMinY: compiled.oobMinY,
    });
    world.setDynamicTriangles(compiled.movingObstacles.dynamicTriangles);

    // Place a resting ball directly in the pusher's path at x = 0.0
    const ball = world.spawnBall('p1', [0, 0, 0]);
    ball.atRest = false;

    const dt = 1 / 240;
    let maxPosX = ball.position[0];
    let maxVelX = ball.velocity[0];
    for (let step = 0; step < 180; step++) {
      const t = step * dt;
      compiled.movingObstacles.update(t);
      world.step(dt);
      if (ball.position[0] > maxPosX) maxPosX = ball.position[0];
      if (ball.velocity[0] > maxVelX) maxVelX = ball.velocity[0];
    }

    // Pusher sweeping +X should launch the ball strongly in the +X direction!
    expect(maxPosX).toBeGreaterThan(0.5);
    expect(maxVelX).toBeGreaterThan(1.5);

    compiled.dispose();
  });
});

describe('CourseDesignerEngine Motion Path Workflow', () => {
  test('supports adding, selecting, dragging, editing, copying, previewing, and undoing motion paths', () => {
    const engine = new CourseDesignerEngine(
      createNewCustomCourse('Designer Motion', 'Creator')
    );

    // Create two solids and group them
    engine.setSolidOptions({ shape: 'box', color: '#38bdf8' });
    engine.placeSolidAt([0, 0.25, 0]);
    const solidA = engine.getSnapshot().selection!;
    engine.placeSolidAt([0.8, 0.25, 0]);
    const solidB = engine.getSnapshot().selection!;
    engine.setSelection(solidA);
    engine.toggleMultiSelect(solidB);
    const groupId = engine.groupSelection()!;
    expect(groupId).toBeTruthy();

    // Add a motion path -> base pose acts as Node #1, creates target Node #2 (keyframes[0]) and selects Node #2 (subIndex: 1)
    expect(engine.addMotionPathToSelected()).toBe(true);
    let snap = engine.getSnapshot();
    expect(snap.selection).toEqual({
      kind: 'motion_node',
      id: groupId,
      subIndex: 1,
    });

    // While inspecting Node #2 in Edit Mode, preview overrides snap the group to Node #2's pose
    const node2Before = engine
      .getActiveHole()
      .groups?.find((g) => g.id === groupId)?.motion?.keyframes[0];
    expect(node2Before).toBeDefined();
    const overridesNode2 = engine.getMotionPreviewOverrides();
    expect(overridesNode2?.get(groupId)?.position).toEqual(node2Before?.position);

    // Drag Node #2 in XZ, lift in Y, rotate yaw, and update duration/delay/easing/scale
    expect(engine.moveSelectedTo([3.5, 0.25, -1.25], true)).toBe(true);
    expect(engine.applyGizmoDrag('move_y', [3.5, 1.4, -1.25], true)).toBe(true);
    expect(
      engine.updateSelected({
        durationSec: 3.5,
        delaySec: 0.75,
        easing: 'ease-out',
        yawDeg: 90,
        pitchDeg: 15,
        scaleX: 1.5,
      })
    ).toBe(true);

    const grp = engine.getActiveHole().groups!.find((g) => g.id === groupId)!;
    expect(grp.motion!.keyframes[0].position).toEqual([3.5, 1.4, -1.25]);
    expect(grp.motion!.keyframes[0].durationSec).toBe(3.5);
    expect(grp.motion!.keyframes[0].delaySec).toBe(0.75);
    expect(grp.motion!.keyframes[0].easing).toBe('ease-out');
    expect(grp.motion!.keyframes[0].rotation[0]).toBe(90);
    expect(grp.motion!.keyframes[0].rotation[1]).toBe(15);
    expect(grp.motion!.keyframes[0].scale[0]).toBe(1.5);

    // Add a 3rd node (2nd target keyframe), update alternate & phaseSec
    const idx3 = engine.addMotionKeyframe(groupId, 1);
    expect(idx3).toBe(2);
    expect(grp.motion!.keyframes.length).toBe(2);

    expect(
      engine.updateMotionPathSettings(groupId, {
        alternate: false,
        phaseSec: 1.25,
      })
    ).toBe(true);
    expect(grp.motion!.alternate).toBe(false);
    expect(grp.motion!.phaseSec).toBe(1.25);

    // Selecting Node #1 (subIndex: 0) freezes THAT owner at its base pose
    engine.selectMotionKeyframe(groupId, 0);
    expect(engine.getMotionPreviewOverrides()?.get(groupId)?.position).toEqual(
      grp.position
    );

    // Moving Node #1 directly moves the group's OWN base position & members while keeping Node #2+ fixed!
    const node2PosBeforeNode1Move = [...grp.motion!.keyframes[0].position];
    const solidABeforeX = engine
      .getActiveHole()
      .solids!.find((s) => s.id === solidA.id)!.position[0];
    const grpBeforeNode1MoveX = grp.position[0];
    engine.moveSelectedTo([-3.0, grp.position[1], 1.0], true);
    expect(grp.position[0]).toBeCloseTo(-3.0, 2);
    expect(grp.position[2]).toBeCloseTo(1.0, 2);
    expect(
      engine.getActiveHole().solids!.find((s) => s.id === solidA.id)!.position[0]
    ).toBeCloseTo(solidABeforeX + (grp.position[0] - grpBeforeNode1MoveX), 2);
    // Target Node #2 stayed untouched!
    expect(grp.motion!.keyframes[0].position).toEqual(node2PosBeforeNode1Move);

    // Setting Delay on Node #1 updates startDelaySec
    expect(engine.updateSelected({ delaySec: 0.5 })).toBe(true);
    expect(grp.motion!.startDelaySec).toBe(0.5);

    // Selecting back to the base group (no node selected) animates live by default (overrides === null)!
    engine.setSelection({ kind: 'group', id: groupId });
    expect(engine.getSnapshot().motionPreviewPlaying).toBe(true);
    expect(engine.getMotionPreviewOverrides()).toBeNull();

    // Pausing shows actual time-0 animation pose (including phaseSec & startDelaySec)
    engine.setMotionPreviewPlaying(false);
    const expectedT0: EvaluatedMotionPose = {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    };
    evaluateMotionPoseAt(grp.motion!, 0, expectedT0, {
      position: [...grp.position],
      rotation: [grp.yawDeg ?? 0, grp.pitchDeg ?? 0, grp.rollDeg ?? 0],
      scale: [1, 1, 1],
    });
    expect(engine.getMotionPreviewOverrides()?.get(groupId)?.position).toEqual(
      expectedT0.position
    );
    engine.setMotionPreviewPlaying(true);

    // Moving the base group via its motion centroid handle shifts base pose AND all target keyframes together!
    const grpBeforeX = grp.position[0];
    const kf0BeforeX = grp.motion!.keyframes[0].position[0];
    const allXs = [grp.position[0], ...grp.motion!.keyframes.map((k) => k.position[0])];
    const centroidBeforeX = allXs.reduce((s, x) => s + x, 0) / allXs.length;
    engine.moveSelectedTo(
      [centroidBeforeX + 2, grp.position[1], grp.position[2]],
      true
    );
    const movedGrp = engine.getActiveHole().groups!.find((g) => g.id === groupId)!;
    const actualDx = movedGrp.position[0] - grpBeforeX;
    expect(actualDx).toBeGreaterThan(1.5);
    expect(movedGrp.motion!.keyframes[0].position[0]).toBeCloseTo(
      kf0BeforeX + actualDx,
      2
    );

    // Copy & Paste preserves the motion path cleanly (and offsets coordinates!)
    expect(engine.copySelectionToClipboard()).not.toBeNull();
    const pasted = engine.pasteFromClipboard();
    expect(pasted?.kind).toBe('objects');
    expect(engine.getActiveHole().groups!.length).toBe(2);
    const pastedGrp = engine.getActiveHole().groups![1];
    expect(pastedGrp.motion?.keyframes.length).toBe(2);
    expect(pastedGrp.motion?.phaseSec).toBe(1.25);
    expect(pastedGrp.motion?.keyframes[0].position[0]).not.toBeCloseTo(
      movedGrp.motion!.keyframes[0].position[0],
      2
    );

    // Removing Node #1 promotes Node #2 into the group's base position (and is undoable)!
    const promotedPos = [...movedGrp.motion!.keyframes[0].position];
    expect(engine.removeMotionKeyframe(groupId, 0)).toBe(true);
    const afterPromote = engine
      .getActiveHole()
      .groups!.find((g) => g.id === groupId)!;
    expect(afterPromote.position[0]).toBeCloseTo(promotedPos[0], 2);
    expect(afterPromote.position[1]).toBeCloseTo(promotedPos[1], 2);
    expect(afterPromote.position[2]).toBeCloseTo(promotedPos[2], 2);
    expect(afterPromote.motion!.keyframes.length).toBe(1);
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion!
        .keyframes.length
    ).toBe(2);

    // Removing Node #3 (subIndex 2) and undoing restores it cleanly
    expect(engine.removeMotionKeyframe(groupId, 2)).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion!
        .keyframes.length
    ).toBe(1);
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion!
        .keyframes.length
    ).toBe(2);

    // Removing the entire motion path leaves the object at its Node #1 (base) pose & is undoable
    engine.setSelection({ kind: 'group', id: groupId });
    expect(engine.removeMotionPathFromSelected()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion
    ).toBeUndefined();
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion
        ?.keyframes.length
    ).toBe(2);

    snap = engine.getSnapshot();
    expect(snap.canRedo).toBe(true);
  });

  test('DesignerGizmos animates group wireframes, polygon vertices, and child handles with the live motion pose', () => {
    const course = createNewCustomCourse('Animated Gizmo Test', 'Tester');
    const hole = course.holes[0];
    hole.polygons.push({
      id: 'poly-moving',
      position: [4, 0.2, 0],
      surface: 'fairway',
      thickness: 0.2,
      vertices: [
        { x: -1, z: -1 },
        { x: 1, z: -1 },
        { x: 1, z: 1 },
        { x: -1, z: 1 },
      ],
    });
    hole.groups = [
      {
        id: 'grp-moving',
        name: 'Moving Platform',
        position: [4, 0.2, 0],
        yawDeg: 0,
        memberIds: ['poly-moving'],
        motion: {
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [8, 0.2, 0],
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

    const compiled = compileHole(hole, course.environment);
    const gizmos = new DesignerGizmos();
    gizmos.rebuild(
      hole,
      { kind: 'group', id: 'grp-moving' },
      'select',
      true
    );

    // At t = 0, object is at Node #1 (x = 4, NOT basePos x = 0)
    compiled.movingObstacles.update(0);
    gizmos.syncAnimatedGizmos(compiled.movingObstacles);
    gizmos.group.updateMatrixWorld(true);

    // Find the group wireframe LineSegments & polygon vertex handles in world space
    const worldVertexXs = (obj: THREE.Object3D): number[] => {
      const xs: number[] = [];
      const v = new THREE.Vector3();
      obj.traverse((child) => {
        if (child instanceof THREE.LineSegments && child.renderOrder === 29) {
          const pos = child.geometry.getAttribute('position');
          if (!pos) return;
          for (let i = 0; i < pos.count; i++) {
            v.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld);
            xs.push(v.x);
          }
        }
      });
      return xs;
    };

    const polyVertWorldXs = (): number[] => {
      const xs: number[] = [];
      const v = new THREE.Vector3();
      gizmos.group.traverse((child) => {
        const sel = (child.userData as { selection?: { kind?: string; id?: string } })
          ?.selection;
        if (sel?.kind === 'polygon_vertex' && sel.id === 'poly-moving') {
          child.getWorldPosition(v);
          xs.push(v.x);
        }
      });
      return xs;
    };

    const groupHandleWorldX = (): number => {
      const v = new THREE.Vector3();
      let found = NaN;
      gizmos.group.traverse((child) => {
        const sel = (child.userData as { selection?: { kind?: string; id?: string }; action?: string })
          ?.selection;
        const action = (child.userData as { action?: string })?.action;
        if (sel?.kind === 'group' && sel.id === 'grp-moving' && action === 'move_xz') {
          child.getWorldPosition(v);
          found = v.x;
        }
      });
      return found;
    };

    // At t = 0: wireframe box & polygon vertices are centered around x = 4 (3..5), never x = 0!
    const boxXsT0 = worldVertexXs(gizmos.group);
    expect(boxXsT0.length).toBeGreaterThan(0);
    expect(Math.min(...boxXsT0)).toBeCloseTo(3, 2);
    expect(Math.max(...boxXsT0)).toBeCloseTo(5, 2);
    const vertXsT0 = polyVertWorldXs();
    expect(vertXsT0.length).toBe(4);
    expect(Math.min(...vertXsT0)).toBeCloseTo(3, 2);
    expect(Math.max(...vertXsT0)).toBeCloseTo(5, 2);
    // Primary group handle stays at centroid (4 + 8) / 2 = 6
    expect(groupHandleWorldX()).toBeCloseTo(6, 2);

    // At t = 1.0 (halfway from x = 4 to x = 8): wireframe & vertices move to x = 6 (5..7)!
    compiled.movingObstacles.update(1.0);
    gizmos.syncAnimatedGizmos(compiled.movingObstacles);
    gizmos.group.updateMatrixWorld(true);
    const boxXsT1 = worldVertexXs(gizmos.group);
    expect(Math.min(...boxXsT1)).toBeCloseTo(5, 2);
    expect(Math.max(...boxXsT1)).toBeCloseTo(7, 2);
    const vertXsT1 = polyVertWorldXs();
    expect(Math.min(...vertXsT1)).toBeCloseTo(5, 2);
    expect(Math.max(...vertXsT1)).toBeCloseTo(7, 2);
    // Primary centroid handle remains steady at x = 6
    expect(groupHandleWorldX()).toBeCloseTo(6, 2);

    // Selecting Node #2 snaps wireframe & vertices to Node #2 (x = 8 -> 7..9)
    const overrides = new Map([
      [
        'grp-moving',
        {
          position: [8, 0.2, 0] as [number, number, number],
          rotation: [0, 0, 0] as [number, number, number],
          scale: [1, 1, 1] as [number, number, number],
        },
      ],
    ]);
    compiled.movingObstacles.setPreviewOverrides(overrides);
    gizmos.rebuild(
      hole,
      { kind: 'motion_node', id: 'grp-moving', subIndex: 1 },
      'select',
      true
    );
    gizmos.syncAnimatedGizmos(compiled.movingObstacles);
    gizmos.group.updateMatrixWorld(true);
    const boxXsNode2 = worldVertexXs(gizmos.group);
    expect(Math.min(...boxXsNode2)).toBeCloseTo(7, 2);
    expect(Math.max(...boxXsNode2)).toBeCloseTo(9, 2);

    gizmos.dispose();
    compiled.dispose();
  });

  test('selecting a vertex, spline point, or child inside an animated object/group freezes it at Keyframe #1', () => {
    const course = createNewCustomCourse('Freeze Sub-Selection Test', 'Tester');
    const hole = course.holes[0];
    hole.polygons.push({
      id: 'poly-anim',
      position: [2, 0.1, 0],
      surface: 'fairway',
      thickness: 0.2,
      vertices: [
        { x: -1, z: -1 },
        { x: 1, z: -1 },
        { x: 1, z: 1 },
        { x: -1, z: 1 },
      ],
      motion: {
        alternate: true,
        phaseSec: 0,
        keyframes: [
          {
            position: [6, 0.1, 0],
            rotation: [0, 0, 0],
            scale: [1, 1, 1],
            durationSec: 2,
            delaySec: 0,
            easing: 'linear',
          },
        ],
      },
    });
    hole.polygons.push({
      id: 'poly-in-group',
      position: [-3, 0.1, 0],
      surface: 'fairway',
      thickness: 0.2,
      vertices: [
        { x: -1, z: -1 },
        { x: 1, z: -1 },
        { x: 1, z: 1 },
        { x: -1, z: 1 },
      ],
    });
    hole.groups = [
      {
        id: 'grp-anim',
        name: 'Moving Group',
        position: [-3, 0.1, 0],
        yawDeg: 0,
        memberIds: ['poly-in-group'],
        motion: {
          alternate: true,
          phaseSec: 0,
          keyframes: [
            {
              position: [-3, 2.1, 0],
              rotation: [90, 0, 0],
              scale: [1, 1, 1],
              durationSec: 2,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
    ];

    const engine = new CourseDesignerEngine(course);

    // Selecting the animated polygon itself animates live (no override)
    engine.setSelection({ kind: 'polygon', id: 'poly-anim' });
    expect(engine.getMotionPreviewOverrides()).toBeNull();

    // Selecting any vertex on the animated polygon freezes ONLY that polygon at Keyframe #1 (basePose)
    engine.setSelection({ kind: 'polygon_vertex', id: 'poly-anim', subIndex: 1 });
    const polyVertOverrides = engine.getMotionPreviewOverrides();
    expect(polyVertOverrides?.get('poly-anim')?.position).toEqual([2, 0.1, 0]);
    expect(polyVertOverrides?.has('grp-anim')).toBe(false);

    // Selecting back to the polygon itself resumes live animation
    engine.setSelection({ kind: 'polygon', id: 'poly-anim' });
    expect(engine.getMotionPreviewOverrides()).toBeNull();

    // Selecting a child polygon or its vertex inside an animated group freezes the group at Keyframe #1
    engine.setSelection({
      kind: 'polygon_vertex',
      id: 'poly-in-group',
      subIndex: 0,
    });
    const grpChildOverrides = engine.getMotionPreviewOverrides();
    expect(grpChildOverrides?.get('grp-anim')?.position).toEqual([-3, 0.1, 0]);
    expect(grpChildOverrides?.has('poly-anim')).toBe(false);

    // Entering the animated group also freezes it at Keyframe #1, and exiting resumes live playback
    engine.setSelection({ kind: 'group', id: 'grp-anim' });
    expect(engine.getMotionPreviewOverrides()).toBeNull();
    expect(engine.enterSelectedGroup()).toBe(true);
    expect(engine.getMotionPreviewOverrides()?.get('grp-anim')?.position).toEqual([
      -3, 0.1, 0,
    ]);
    engine.exitEditGroup();
    expect(engine.getMotionPreviewOverrides()).toBeNull();
  });

  test('unwraps motion node rotations across ±180° for Q/E, yaw gizmo drag, and group rotation without breaking 360° spins', () => {
    const course = createNewCustomCourse('Unwrapped Rotation Test', 'Tester');
    const engine = new CourseDesignerEngine(course);
    engine.setSnapOptions(0, false);

    // 1. Q/E on a motion keyframe starting at 165° rotates +30° -> 195° (NOT wrapped to -165°!)
    engine.setSolidOptions({ shape: 'box', color: '#38bdf8' });
    const solId = engine.placeSolidAt([0, 0, -2], 165, true);
    engine.setSelection({ kind: 'solid', id: solId });
    expect(engine.addMotionPathToSelected()).toBe(true);
    engine.setSelection({ kind: 'motion_node', id: solId, subIndex: 1 });
    expect(engine.rotateSelectedBy(15)).toBe(true);
    expect(engine.rotateSelectedBy(15)).toBe(true);

    const sol = engine.getActiveHole().solids!.find((s) => s.id === solId)!;
    expect(sol.yawDeg).toBeCloseTo(165, 1);
    expect(sol.motion!.keyframes[0].rotation[0]).toBeCloseTo(195, 1);

    // Midpoint of linear motion goes through 180° (+15°), NOT 0° (the long way!)
    sol.motion!.keyframes[0].easing = 'linear';
    sol.motion!.keyframes[0].durationSec = 2;
    const pose: EvaluatedMotionPose = {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    };
    evaluateMotionPoseAt(sol.motion!, 1.0, pose, {
      position: [...sol.position],
      rotation: [sol.yawDeg ?? 0, 0, 0],
      scale: [1, 1, 1],
    });
    expect(pose.rotation[0]).toBeCloseTo(180, 1);

    // 2. Dragging the yaw gizmo across ±180° unwraps smoothly from 195° -> 210° (raw -150°)
    const kfPos = sol.motion!.keyframes[0].position;
    const radNeg150 = (-150 * Math.PI) / 180;
    const dragTarget: [number, number, number] = [
      kfPos[0] - Math.sin(radNeg150),
      kfPos[1],
      kfPos[2] - Math.cos(radNeg150),
    ];
    expect(engine.applyGizmoDrag('rotate_yaw', dragTarget, false, true)).toBe(
      true
    );
    expect(sol.motion!.keyframes[0].rotation[0]).toBeCloseTo(210, 1);

    // 3. Rotating a group with a 0° -> 360° spinner preserves exact +360° relative spin!
    const hole = engine.getActiveHole();
    const spinSolA = engine.placeSolidAt([4, 0, -2], 0, true);
    const spinSolB = engine.placeSolidAt([5, 0, -2], 0, true);
    engine.setSelection({ kind: 'solid', id: spinSolA });
    engine.toggleMultiSelect({ kind: 'solid', id: spinSolB });
    const grpId = engine.groupSelection('Spinner Group')!;
    expect(grpId).toBeTruthy();
    engine.setSelection({ kind: 'group', id: grpId });
    expect(engine.addMotionPathToSelected()).toBe(true);
    engine.setSelection({ kind: 'motion_node', id: grpId, subIndex: 1 });
    engine.updateSelected({ yawDeg: 360 });

    engine.setSelection({ kind: 'group', id: grpId });
    expect(engine.rotateSelectedBy(90)).toBe(true);
    const grp = hole.groups!.find((g) => g.id === grpId)!;
    const relSpin = grp.motion!.keyframes[0].rotation[0] - grp.yawDeg;
    expect(relSpin).toBeCloseTo(360, 1);
  });

  test('provides a derived Speed (m/s) field on motion keyframes that calculates durationSec without storing speed and disables when distance is 0', async () => {
    const { renderDesignerStudioHtml } = await import(
      '../../src/ui/designer-ui.ts'
    );
    const { AppStore } = await import('../../src/ui/store.ts');
    const course = createNewCustomCourse('Speed Convenience Test', 'Tester');
    const engine = new CourseDesignerEngine(course);
    engine.setSnapOptions(0, false);

    engine.setSolidOptions({ shape: 'box', color: '#38bdf8' });
    const solId = engine.placeSolidAt([0, 0, 0], 0, true);
    engine.setSelection({ kind: 'solid', id: solId });
    expect(engine.addMotionPathToSelected()).toBe(true);

    // Move Node #2 to [6, 0, 0] (distance = 6 m, default durationSec = 2 s -> speed = 3 m/s)
    engine.setSelection({ kind: 'motion_node', id: solId, subIndex: 1 });
    engine.updateSelected({ x: 6, y: 0, z: 0, durationSec: 2 });

    const store = new AppStore({ platform: 'desktop', mode: 'designer' });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const movingHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(movingHtml).toContain('Speed (m/s)');
    expect(movingHtml).toContain('data-sel-num="speedMps"');
    expect(movingHtml).toContain('value="3"');

    // Setting speed to 1.5 m/s computes durationSec = 6 / 1.5 = 4 s and does NOT store speed on keyframe
    expect(engine.updateSelected({ speedMps: 1.5 })).toBe(true);
    const kf = engine
      .getActiveHole()
      .solids!.find((s) => s.id === solId)!
      .motion!.keyframes[0];
    expect(kf.durationSec).toBeCloseTo(4.0, 2);
    expect('speed' in kf).toBe(false);
    expect('speedMps' in kf).toBe(false);

    // Zero distance moved (pure in-place rotation): Speed field renders disabled and setting speedMps does not alter durationSec
    engine.updateSelected({ x: 0, y: 0, z: 0, yawDeg: 360 });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const stationaryHtml = renderDesignerStudioHtml(store.getState(), '', '');
    expect(stationaryHtml).toContain('Speed (m/s)');
    expect(stationaryHtml).not.toContain('data-sel-num="speedMps"');
    expect(stationaryHtml).toContain('disabled');
    expect(engine.updateSelected({ speedMps: 2.0 })).toBe(true);
    expect(kf.durationSec).toBeCloseTo(4.0, 2);
  });

  test('composes hierarchical articulated animations (animated group containing animated child) with exact world pose, velocity, and zero duplicate triangles', () => {
    const course = createNewCustomCourse('Articulated Tentacle Test', 'Tester');
    const hole = course.holes[0];

    // Base segment: extends from [0, 0, 0] to [0, 0, -2] (centered at [0, 0, -1], length 2m)
    // Pivot of outer group is at [0, 0, 0] (shoulder), rotating +90° yaw in 1s.
    // Forearm solid: pivot at [0, 0, -2] (elbow), geometry extends from [0, 0, -2] to [0, 0, -4]
    // (local box centered at [0, 0, -1] via pivot=[0, 0, 1] at position=[0, 0, -2]), rotating +90° yaw in 1s.
    hole.solids = [
      {
        id: 'upper-arm',
        shape: 'box',
        position: [0, 0, -1],
        scale: [0.3, 0.3, 2.0],
        yawDeg: 0,
        color: '#8b5cf6',
        materialPreset: 'wood_bumper',
      },
      {
        id: 'forearm',
        shape: 'box',
        position: [0, 0, -2],
        pivot: [0, 0, 1],
        scale: [0.25, 0.25, 2.0],
        yawDeg: 0,
        color: '#ec4899',
        materialPreset: 'wood_bumper',
        motion: {
          enabled: true,
          alternate: false,
          phaseSec: 0,
          keyframes: [
            {
              position: [0, 0, -2],
              rotation: [90, 0, 0],
              scale: [1, 1, 1],
              durationSec: 1.0,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
    ];
    hole.groups = [
      {
        id: 'grp-tentacle',
        name: 'Articulated Tentacle',
        position: [0, 0, 0],
        yawDeg: 0,
        pitchDeg: 0,
        rollDeg: 0,
        scale: [1, 1, 1],
        memberIds: ['upper-arm', 'forearm'],
        motion: {
          enabled: true,
          alternate: false,
          phaseSec: 0,
          keyframes: [
            {
              position: [0, 0, 0],
              rotation: [90, 0, 0],
              scale: [1, 1, 1],
              durationSec: 1.0,
              delaySec: 0,
              easing: 'linear',
            },
          ],
        },
      },
    ];

    const compiled = compileHole(hole);
    // Each box has 12 triangles -> 24 dynamic triangles total (ZERO duplicates!)
    expect(compiled.movingObstacles.dynamicTriangles).toHaveLength(24);

    // At t = 0.5s:
    // - Shoulder rotates +45° around Y: elbow moves from (0, 0, -2) to (-sqrt(2), 0, -sqrt(2))
    // - Forearm ALSO rotates +45° locally around elbow -> total forearm yaw = +90°!
    // - So forearm tip (2m ahead along local -Z from elbow) is at (-sqrt(2) - 2, 0, -sqrt(2))!
    compiled.movingObstacles.update(0.5);
    const sampler = compiled.movingObstacles.createPhysicsSampler();
    sampler.update(0.5);

    const sqrt2 = Math.SQRT2;
    const expectedElbowX = -sqrt2;
    const expectedElbowZ = -sqrt2;
    const expectedTipX = -sqrt2 - 2.0;
    const expectedTipZ = -sqrt2;

    // Check forearm world matrix directly from controller
    const forearmMat = new THREE.Matrix4();
    expect(
      compiled.movingObstacles.getMotionWorldMatrix('forearm', forearmMat)
    ).toBe(true);
    // Forearm's origin in its local frame is its pivot (the elbow)
    const elbowPos = new THREE.Vector3(0, 0, 0).applyMatrix4(forearmMat);
    expect(elbowPos.x).toBeCloseTo(expectedElbowX, 3);
    expect(elbowPos.z).toBeCloseTo(expectedElbowZ, 3);

    // Forearm tip in forearm's local frame is (0, 0, -2)
    const tipPos = new THREE.Vector3(0, 0, -2).applyMatrix4(forearmMat);
    expect(tipPos.x).toBeCloseTo(expectedTipX, 3);
    expect(tipPos.z).toBeCloseTo(expectedTipZ, 3);

    // Verify dynamic triangles match headless physics sampler bit-for-bit
    expect(sampler.dynamicTriangles).toHaveLength(24);
    let minX = Infinity;
    for (let i = 0; i < 24; i++) {
      expect(sampler.dynamicTriangles[i].a[0]).toBeCloseTo(
        compiled.movingObstacles.dynamicTriangles[i].a[0],
        5
      );
      expect(sampler.dynamicTriangles[i].a[2]).toBeCloseTo(
        compiled.movingObstacles.dynamicTriangles[i].a[2],
        5
      );
      for (const v of [
        sampler.dynamicTriangles[i].a,
        sampler.dynamicTriangles[i].b,
        sampler.dynamicTriangles[i].c,
      ]) {
        if (v[0] < minX) minX = v[0];
      }
    }
    // Forearm tip has width 0.25 -> minX ≈ -sqrt(2) - 2.0 = -3.414
    expect(minX).toBeCloseTo(expectedTipX, 2);

    // Compound angular velocity of forearm around Y = shoulder (pi/2 rad/s) + elbow (pi/2 rad/s) = pi rad/s!
    const forearmMotion =
      compiled.movingObstacles.physics.getDynamicSurfaceMotion('forearm');
    expect(forearmMotion).not.toBeNull();
    expect(forearmMotion!.angularVel[1]).toBeCloseTo(Math.PI, 2);
    // Elbow's world linear velocity is omega_shoulder x r_elbow:
    // r_elbow = (-sqrt(2), 0, -sqrt(2)), omega = (0, pi/2, 0)
    // v = (-omega*z, 0, omega*x) -> wait: right-hand rule (0, w, 0) x (x, 0, z) = (w*z, 0, -w*x)
    // = ( (pi/2)*(-sqrt(2)), 0, -(pi/2)*(-sqrt(2)) ) = (-pi*sqrt(2)/2, 0, +pi*sqrt(2)/2)
    const expectedElbowVx = -(Math.PI * 0.5) * sqrt2;
    const expectedElbowVz = (Math.PI * 0.5) * sqrt2;
    expect(forearmMotion!.linearVel[0]).toBeCloseTo(expectedElbowVx, 1);
    expect(forearmMotion!.linearVel[2]).toBeCloseTo(expectedElbowVz, 1);

    // Rotating the outer parent group in Designer preserves the child forearm's relative +90° swing!
    const engine = new CourseDesignerEngine(course);
    engine.setSelection({ kind: 'group', id: 'grp-tentacle' });
    expect(engine.rotateSelectedBy(45)).toBe(true);
    const updatedForearm = engine
      .getActiveHole()
      .solids!.find((s) => s.id === 'forearm')!;
    const relForearmSwing =
      updatedForearm.motion!.keyframes[0].rotation[0] -
      (updatedForearm.yawDeg ?? 0);
    expect(relForearmSwing).toBeCloseTo(90, 1);

    compiled.dispose();
  });

  test('supports anchoring solids & groups at their pivots with full 3D Designer propagation, ancestor freeze on keyframe edit, and 3-segment articulated runtime motion', async () => {
    const { renderDesignerStudioHtml } = await import(
      '../../src/ui/designer-ui.ts'
    );
    const { AppStore } = await import('../../src/ui/store.ts');
    const course = createNewCustomCourse('Anchored Solids Chain Test', 'Tester');
    const engine = new CourseDesignerEngine(course);
    engine.setSnapOptions(0, false);
    const hole = engine.getActiveHole();

    // 3-segment tentacle built purely with Solids + custom Pivots + Anchors (no wrapper groups needed!)
    hole.solids = [
      {
        id: 'seg1',
        shape: 'box',
        position: [0, 0, 0],
        pivot: [0, 0, 1], // extends from z=0 to z=-2
        scale: [0.3, 0.3, 2.0],
        yawDeg: 0,
        color: '#8b5cf6',
        materialPreset: 'wood_bumper',
      },
      {
        id: 'seg2',
        shape: 'box',
        position: [0, 0, -2],
        pivot: [0, 0, 1], // extends from z=-2 to z=-4
        scale: [0.25, 0.25, 2.0],
        yawDeg: 0,
        color: '#ec4899',
        materialPreset: 'wood_bumper',
      },
      {
        id: 'seg3',
        shape: 'box',
        position: [0, 0, -4],
        pivot: [0, 0, 1], // extends from z=-4 to z=-6
        scale: [0.2, 0.2, 2.0],
        yawDeg: 0,
        color: '#f59e0b',
        materialPreset: 'wood_bumper',
      },
    ];

    // 1. Anchor card renders for Solids and sets anchorId cleanly (while rejecting cycles)
    engine.setSelection({ kind: 'solid', id: 'seg2' });
    const store = new AppStore({ platform: 'desktop', mode: 'designer' });
    store.updateDesigner({ snapshot: engine.getSnapshot() });
    const html = renderDesignerStudioHtml(store.getState(), '', '');
    expect(html).toContain('data-sel-anchor');
    expect(html).toContain('Solid: box (seg1)');

    expect(engine.setSelectedAnchor('seg1')).toBe(true);
    engine.setSelection({ kind: 'solid', id: 'seg3' });
    expect(engine.setSelectedAnchor('seg2')).toBe(true);
    // Cycle prevention: cannot anchor seg1 to its descendant seg3
    engine.setSelection({ kind: 'solid', id: 'seg1' });
    expect(engine.setSelectedAnchor('seg3')).toBe(false);

    // 2. Full 3D pitch rotation on seg1 around its pivot [0,0,0] transforms anchored seg2 & seg3 in 3D!
    expect(engine.updateSelected({ pitchDeg: 90 })).toBe(true);
    const s2Pitched = engine.getActiveHole().solids!.find((s) => s.id === 'seg2')!;
    const s3Pitched = engine.getActiveHole().solids!.find((s) => s.id === 'seg3')!;
    expect(s2Pitched.position[0]).toBeCloseTo(0, 2);
    expect(s2Pitched.position[1]).toBeCloseTo(2, 2);
    expect(s2Pitched.position[2]).toBeCloseTo(0, 2);
    expect(s2Pitched.pitchDeg).toBeCloseTo(90, 1);
    expect(s3Pitched.position[1]).toBeCloseTo(4, 2);
    expect(s3Pitched.position[2]).toBeCloseTo(0, 2);
    expect(s3Pitched.pitchDeg).toBeCloseTo(90, 1);

    // Undo restores horizontal rest pose
    expect(engine.undo()).toBe(true);
    const holeRest = engine.getActiveHole();
    const seg1 = holeRest.solids!.find((s) => s.id === 'seg1')!;
    const seg2 = holeRest.solids!.find((s) => s.id === 'seg2')!;
    const seg3 = holeRest.solids!.find((s) => s.id === 'seg3')!;
    expect(seg2.position).toEqual([0, 0, -2]);
    expect(seg3.position).toEqual([0, 0, -4]);

    // 3. Attach articulated 3-segment MotionPaths purely via anchorId:
    //    seg1 pitches +45°, seg2 pitches +45° (total +90° up!), seg3 yaws +90° in seg2's frame (-X)!
    seg1.motion = {
      enabled: true,
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [0, 45, 0],
          scale: [1, 1, 1],
          durationSec: 1.0,
          delaySec: 0,
          easing: 'linear',
        },
      ],
    };
    seg2.motion = {
      enabled: true,
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, -2],
          rotation: [0, 45, 0],
          scale: [1, 1, 1],
          durationSec: 1.0,
          delaySec: 0,
          easing: 'linear',
        },
      ],
    };
    seg3.motion = {
      enabled: true,
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, -4],
          rotation: [90, 0, 0],
          scale: [1, 1, 1],
          durationSec: 1.0,
          delaySec: 0,
          easing: 'linear',
        },
      ],
    };

    // Editing seg2's Keyframe #2 freezes ancestor seg1 at Keyframe #1 (basePose)
    engine.setSelection({ kind: 'motion_node', id: 'seg2', subIndex: 1 });
    const overrides = engine.getMotionPreviewOverrides();
    expect(overrides?.get('seg1')?.rotation).toEqual([0, 0, 0]);
    expect(overrides?.get('seg2')?.rotation).toEqual([0, 45, 0]);

    // Compile & evaluate at t = 0.999s (end of 1s linear sweep, just before wrap)
    const compiled = compileHole(holeRest);
    expect(compiled.movingObstacles.dynamicTriangles).toHaveLength(36);
    compiled.movingObstacles.update(0.999);

    const sqrt2 = Math.SQRT2;
    const mat2 = new THREE.Matrix4();
    const mat3 = new THREE.Matrix4();
    expect(compiled.movingObstacles.getMotionWorldMatrix('seg2', mat2)).toBe(
      true
    );
    expect(compiled.movingObstacles.getMotionWorldMatrix('seg3', mat3)).toBe(
      true
    );

    // seg2 pivot sits at seg1's pitched tip: (0, +sqrt(2), -sqrt(2))
    const p2 = new THREE.Vector3(0, 0, 0).applyMatrix4(mat2);
    expect(p2.x).toBeCloseTo(0, 2);
    expect(p2.y).toBeCloseTo(sqrt2, 2);
    expect(p2.z).toBeCloseTo(-sqrt2, 2);

    // seg3 pivot sits at seg2's compound tip (+90° pitch = straight up 2m from p2): (0, sqrt(2)+2, -sqrt(2))
    const p3 = new THREE.Vector3(0, 0, 0).applyMatrix4(mat3);
    expect(p3.x).toBeCloseTo(0, 2);
    expect(p3.y).toBeCloseTo(sqrt2 + 2, 2);
    expect(p3.z).toBeCloseTo(-sqrt2, 2);

    // seg3 tip (2m along local -Z, yawed +90° -> -X in world): (-2, sqrt(2)+2, -sqrt(2))
    const tip3 = new THREE.Vector3(0, 0, -2).applyMatrix4(mat3);
    expect(tip3.x).toBeCloseTo(-2, 2);
    expect(tip3.y).toBeCloseTo(sqrt2 + 2, 2);
    expect(tip3.z).toBeCloseTo(-sqrt2, 2);

    compiled.dispose();

    // 4. Grouping seg1 and anchoring an external solid to either the group OR a member inside it
    //    moves/rotates them rigidly around the group's pivot with zero double-transforms!
    const grpCourse = createNewCustomCourse('Group Anchor Test', 'Tester');
    const grpEngine = new CourseDesignerEngine(grpCourse);
    grpEngine.setSnapOptions(0, false);
    const gHole = grpEngine.getActiveHole();
    gHole.solids = [
      {
        id: 'g-arm',
        shape: 'box',
        position: [0, 0, -1],
        scale: [0.3, 0.3, 2.0],
        yawDeg: 0,
        color: '#8b5cf6',
        materialPreset: 'wood_bumper',
      },
      {
        id: 'g-tip-anchored-to-member',
        shape: 'box',
        position: [0, 0, -2],
        pivot: [0, 0, 1],
        scale: [0.25, 0.25, 2.0],
        yawDeg: 0,
        color: '#ec4899',
        materialPreset: 'wood_bumper',
        anchorId: 'g-arm',
      },
    ];
    gHole.groups = [
      {
        id: 'grp-base',
        name: 'Base Arm Group',
        position: [0, 0, 0],
        yawDeg: 0,
        pitchDeg: 0,
        rollDeg: 0,
        scale: [1, 1, 1],
        memberIds: ['g-arm'],
      },
    ];
    grpEngine.setSelection({ kind: 'group', id: 'grp-base' });
    expect(grpEngine.updateSelected({ pitchDeg: 90 })).toBe(true);
    const gArmAfter = grpEngine
      .getActiveHole()
      .solids!.find((s) => s.id === 'g-arm')!;
    const gTipAfter = grpEngine
      .getActiveHole()
      .solids!.find((s) => s.id === 'g-tip-anchored-to-member')!;
    expect(gArmAfter.position[1]).toBeCloseTo(1, 2);
    expect(gArmAfter.position[2]).toBeCloseTo(0, 2);
    expect(gTipAfter.position[1]).toBeCloseTo(2, 2);
    expect(gTipAfter.position[2]).toBeCloseTo(0, 2);
    expect(gTipAfter.pitchDeg).toBeCloseTo(90, 1);
  });
});
