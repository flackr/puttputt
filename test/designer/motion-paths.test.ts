import { compileHole } from '../../src/course/compiler.ts';
import type {
  CourseDefinition,
  MotionEasingKind,
  MotionPath,
} from '../../src/course/schema.ts';
import { createNewCustomCourse } from '../../src/course/storage.ts';
import { CourseDesignerEngine } from '../../src/designer/editor-state.ts';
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
    const pingPong: MotionPath = {
      enabled: true,
      alternate: true,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 2,
          delaySec: 1,
          easing: 'linear',
        },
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

    // Forward: delay0(1) + leg0->1(2) + delay1(1) + reverse leg1->0(2) = 6s
    expect(computeMotionCycleDuration(pingPong)).toBeCloseTo(6, 5);

    const out: EvaluatedMotionPose = {
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    };
    // During initial dwell [0, 1]
    evaluateMotionPoseAt(pingPong, 0.5, out);
    expect(out.position).toEqual([0, 0, 0]);
    expect(out.rotation[0]).toBeCloseTo(0, 4);
    expect(out.scale).toEqual([1, 1, 1]);

    // Halfway from node 0 -> node 1 at t = 2.0s
    evaluateMotionPoseAt(pingPong, 2.0, out);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.position[1]).toBeCloseTo(1, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);
    expect(out.scale[0]).toBeCloseTo(1.5, 4);
    expect(out.scale[2]).toBeCloseTo(0.75, 4);

    // Dwelling at node 1 at t = 3.5s
    evaluateMotionPoseAt(pingPong, 3.5, out);
    expect(out.position[0]).toBeCloseTo(4, 4);
    expect(out.rotation[0]).toBeCloseTo(180, 4);

    // Halfway reversing node 1 -> node 0 at t = 5.0s
    evaluateMotionPoseAt(pingPong, 5.0, out);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);

    // Phase offset shifts elapsed time forward by phaseSec
    const phased: MotionPath = { ...pingPong, phaseSec: 2.0 };
    evaluateMotionPoseAt(phased, 0, out);
    expect(out.position[0]).toBeCloseTo(2, 4);
    expect(out.rotation[0]).toBeCloseTo(90, 4);

    // Non-alternating loop wraps back using kf[0].durationSec
    const loopPath: MotionPath = {
      enabled: true,
      alternate: false,
      phaseSec: 0,
      keyframes: [
        {
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          durationSec: 1,
          delaySec: 0,
          easing: 'linear',
        },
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
    expect(computeMotionCycleDuration(loopPath)).toBeCloseTo(3, 5);
    evaluateMotionPoseAt(loopPath, 1.0, out);
    expect(out.position[0]).toBeCloseTo(1, 4);
    expect(out.rotation[0]).toBeCloseTo(180, 4);
    // Return leg t in [2, 3]
    evaluateMotionPoseAt(loopPath, 2.5, out);
    expect(out.position[0]).toBeCloseTo(1, 4);
    expect(out.rotation[0]).toBeCloseTo(180, 4);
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
              position: [-1.5, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              durationSec: 1.0,
              delaySec: 0,
              easing: 'linear',
            },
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

    // Add a motion path -> automatically creates 2 nodes and selects Node #2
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
      .groups?.find((g) => g.id === groupId)?.motion?.keyframes[1];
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
    expect(grp.motion!.keyframes[1].position).toEqual([3.5, 1.4, -1.25]);
    expect(grp.motion!.keyframes[1].durationSec).toBe(3.5);
    expect(grp.motion!.keyframes[1].delaySec).toBe(0.75);
    expect(grp.motion!.keyframes[1].easing).toBe('ease-out');
    expect(grp.motion!.keyframes[1].rotation[0]).toBe(90);
    expect(grp.motion!.keyframes[1].rotation[1]).toBe(15);
    expect(grp.motion!.keyframes[1].scale[0]).toBe(1.5);

    // Add a 3rd keyframe node, update alternate & phaseSec
    const idx3 = engine.addMotionKeyframe(groupId, 1);
    expect(idx3).toBe(2);
    expect(grp.motion!.keyframes.length).toBe(3);

    expect(
      engine.updateMotionPathSettings(groupId, {
        alternate: false,
        phaseSec: 1.25,
      })
    ).toBe(true);
    expect(grp.motion!.alternate).toBe(false);
    expect(grp.motion!.phaseSec).toBe(1.25);

    // Toggling preview playback clears overrides so live animation runs
    engine.setMotionPreviewPlaying(true);
    expect(engine.getMotionPreviewOverrides()).toBeNull();

    // Selecting Node #1 pauses preview and snaps to Node #1
    engine.selectMotionKeyframe(groupId, 0);
    expect(engine.getSnapshot().motionPreviewPlaying).toBe(false);
    expect(engine.getMotionPreviewOverrides()?.get(groupId)?.position).toEqual(
      grp.motion!.keyframes[0].position
    );

    // Moving the base group shifts its entire motion path along with it!
    engine.setSelection({ kind: 'group', id: groupId });
    const grpBeforeX = grp.position[0];
    const kf0BeforeX = grp.motion!.keyframes[0].position[0];
    const kf1BeforeX = grp.motion!.keyframes[1].position[0];
    engine.moveSelectedTo([grpBeforeX + 2, grp.position[1], grp.position[2]], true);
    const movedGrp = engine.getActiveHole().groups!.find((g) => g.id === groupId)!;
    const actualDx = movedGrp.position[0] - grpBeforeX;
    expect(actualDx).toBeGreaterThan(1.5);
    expect(movedGrp.motion!.keyframes[0].position[0]).toBeCloseTo(
      kf0BeforeX + actualDx,
      2
    );
    expect(movedGrp.motion!.keyframes[1].position[0]).toBeCloseTo(
      kf1BeforeX + actualDx,
      2
    );

    // Copy & Paste preserves the motion path cleanly (and offsets coordinates!)
    expect(engine.copySelectionToClipboard()).not.toBeNull();
    const pasted = engine.pasteFromClipboard();
    expect(pasted?.kind).toBe('objects');
    expect(engine.getActiveHole().groups!.length).toBe(2);
    const pastedGrp = engine.getActiveHole().groups![1];
    expect(pastedGrp.motion?.keyframes.length).toBe(3);
    expect(pastedGrp.motion?.phaseSec).toBe(1.25);
    expect(pastedGrp.motion?.keyframes[0].position[0]).not.toBeCloseTo(
      movedGrp.motion!.keyframes[0].position[0],
      2
    );

    // Removing a node and undoing restores it cleanly
    expect(engine.removeMotionKeyframe(groupId, 2)).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion!
        .keyframes.length
    ).toBe(2);
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion!
        .keyframes.length
    ).toBe(3);

    // Removing the entire motion path works & is undoable
    engine.setSelection({ kind: 'group', id: groupId });
    expect(engine.removeMotionPathFromSelected()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion
    ).toBeUndefined();
    expect(engine.undo()).toBe(true);
    expect(
      engine.getActiveHole().groups!.find((g) => g.id === groupId)!.motion
        ?.keyframes.length
    ).toBe(3);

    snap = engine.getSnapshot();
    expect(snap.canRedo).toBe(true);
  });
});
