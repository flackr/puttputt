import { describe, expect, it, jest } from '@jest/globals';
import * as THREE from 'three';
import { DEFAULT_SETTINGS } from '../../src/core/settings.ts';
import type { PhysicsTriangle } from '../../src/core/types.ts';
import { createClubhouseCourse } from '../../src/course/builtin/clubhouse.ts';
import { createStarterHole } from '../../src/course/storage.ts';
import {
  compileHole,
  CUP_DEPTH,
  CUP_RADIUS,
  cutCupHoleFromTriangles,
} from '../../src/course/compiler.ts';
import { pushQuad, pushTri } from '../../src/course/modular-pieces.ts';
import {
  computeMouseClubSpeed,
  mapMouseDeltaToSwingAxes,
} from '../../src/input/mouse-input.ts';
import { MotionSwingInput } from '../../src/input/motion-input.ts';
import { computeSwipeStrike } from '../../src/input/touch-input.ts';
import { updatePutterStateFromLocalSwing } from '../../src/input/swing-math.ts';
import {
  computeImpactHapticParams,
  triggerGamepadHaptic,
} from '../../src/input/xr-input.ts';
import {
  BALL_RADIUS,
  FIXED_PHYSICS_DT,
  SURFACE_PHYSICS,
  computeEffectiveRollingFriction,
} from '../../src/physics/constants.ts';
import { closestPointOnTriangle } from '../../src/physics/bvh.ts';
import { MovingObstaclePhysics } from '../../src/physics/moving-obstacles.ts';
import {
  createDefaultPutterState,
  resolvePutterImpact,
} from '../../src/physics/putter-impact.ts';
import { WalkableCollider } from '../../src/physics/walkable.ts';
import { PhysicsWorld, type PhysicsEvent } from '../../src/physics/world.ts';

function makeFlatGreen(size = 8): PhysicsTriangle[] {
  const tris: PhysicsTriangle[] = [];
  const h = size * 0.5;
  pushQuad(
    tris,
    [-h, 0, h],
    [h, 0, h],
    [h, 0, -h],
    [-h, 0, -h],
    'fairway',
    true
  );
  return tris;
}

function stepSeconds(world: PhysicsWorld, seconds: number): void {
  const steps = Math.round(seconds / FIXED_PHYSICS_DT);
  for (let i = 0; i < steps; i++) {
    world.step(FIXED_PHYSICS_DT);
  }
}

describe('Deterministic 240 Hz mini-golf physics & cup cutouts', () => {
  it('cuts a real circular 3D opening cleanly out of playable surface triangles', () => {
    const flat = makeFlatGreen(4);
    const cut = cutCupHoleFromTriangles(flat, 0, 0, 0, CUP_RADIUS);
    expect(cut.length).toBeGreaterThan(10);

    // No triangle centroid or interior point should cover the cup center (0, 0)
    for (const t of cut) {
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      expect(Math.hypot(cx, cz)).toBeGreaterThan(CUP_RADIUS * 0.85);
    }
  });

  it('rolls smoothly on flat fairway and comes to a clean rest', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
      oobMinY: -2,
    });
    const ball = world.spawnBall('p1', [0, 0, 3]);
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    world.applyBallImpulse('p1', [0, 0, -3.0]);
    stepSeconds(world, 6);

    // Realistic mini-golf felt roll: 3 m/s putt rolls ~4.2 m and stops cleanly
    expect(ball.atRest).toBe(true);
    expect(ball.position[2]).toBeLessThan(0.0);
    expect(ball.position[2]).toBeGreaterThan(-1.6);
    expect(ball.position[1]).toBeCloseTo(BALL_RADIUS, 3);
    expect(events.some((e) => e.type === 'rest')).toBe(true);
  });

  it('never falsely sleeps on a steep ramp and rolls back down under gravity', () => {
    // 18-degree inclined plane rising toward -Z
    const tris: PhysicsTriangle[] = [];
    const slope = Math.tan((18 * Math.PI) / 180);
    pushQuad(
      tris,
      [-2, 0, 2],
      [2, 0, 2],
      [2, 4 * slope, -2],
      [-2, 4 * slope, -2],
      'fairway',
      true
    );

    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -5,
    });
    const ball = world.spawnBall('p1', [0, 2 * slope, 0]);
    world.applyBallImpulse('p1', [0, 0, -0.6]); // Weak uphill putt
    stepSeconds(world, 1.4);

    // Gravity should have reversed the ball downhill (+Z)
    expect(ball.velocity[2]).toBeGreaterThan(0.5);
    expect(ball.position[2]).toBeGreaterThan(0.2);
  });

  it('rebounds crisply off a wood bumper wall', () => {
    const tris = makeFlatGreen(8);
    // Vertical wood bumper wall at z = -1 facing +Z
    pushQuad(
      tris,
      [-2, 0, -1],
      [2, 0, -1],
      [2, 0.25, -1],
      [-2, 0.25, -1],
      'wood_bumper',
      false
    );

    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -2,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [1.2, 0, -2.2]);
    stepSeconds(world, 0.7);

    expect(ball.velocity[2]).toBeGreaterThan(0.8); // Bounced back toward +Z
    expect(ball.velocity[0]).toBeGreaterThan(0.5); // Preserved tangential +X
    expect(
      events.some((e) => e.type === 'bounce' && e.material === 'wood_bumper')
    ).toBe(true);
  });

  it('drops a well-paced putt into a real cut 3D cup and marks it sunk', () => {
    const flat = cutCupHoleFromTriangles(makeFlatGreen(8), 0, 0, -1.5, CUP_RADIUS);
    const world = new PhysicsWorld({
      triangles: flat,
      cups: [{ id: 'cup-1', position: [0, 0, -1.5], normal: [0, 1, 0] }],
      oobMinY: -2,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [0, 0, -2.3]);
    stepSeconds(world, 3.0);

    expect(ball.sunk).toBe(true);
    expect(ball.sunkCupId).toBe('cup-1');
    expect(ball.position[1]).toBeCloseTo(-CUP_DEPTH + BALL_RADIUS, 3);
    expect(events.some((e) => e.type === 'sunk')).toBe(true);
  });

  it('resets out-of-bounds balls to lastSafePosition with a +1 stroke penalty', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(2),
      cups: [],
      oobMinY: -1.0,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [0, 0, -4.0]); // 1st stroke flies off edge
    stepSeconds(world, 2.0);

    expect(events.some((e) => e.type === 'oob')).toBe(true);
    expect(ball.atRest).toBe(true);
    expect(ball.strokes).toBe(2); // 1 stroke + 1 OOB penalty
    expect(ball.position[2]).toBeCloseTo(0, 3);
  });

  it('resolves unified physical putter strike, ignores micro-nudges, and handles elastic ball-ball collisions', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(8),
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
    });
    const b1 = world.spawnBall('p1', [0, 0, 0.5]);
    const b2 = world.spawnBall('p2', [0, 0, -0.2]);

    const putter = createDefaultPutterState();
    putter.active = true;
    putter.previousPosition = [0, BALL_RADIUS, 0.6];
    putter.position = [0, BALL_RADIUS, 0.5];
    putter.faceNormal = [0, 0, -1];
    putter.rightAxis = [1, 0, 0];

    // Tiny gentle brush below MIN_PUTTER_STRIKE_SPEED should NOT register a stroke
    putter.velocity = [0, 0, -0.02];
    expect(resolvePutterImpact(putter, b1)).toBeNull();
    expect(b1.atRest).toBe(true);

    // Real physical putter swing strikes b1 cleanly into resting b2
    putter.velocity = [0, 0, -1.6];
    expect(world.applyPutterStrike('p1', putter)).toBe(true);
    expect(b1.strokes).toBe(1);
    expect(b1.velocity[2]).toBeLessThan(-1.5);

    stepSeconds(world, 0.8);
    // b2 should have woken up and rolled forward after elastic impact!
    expect(b2.position[2]).toBeLessThan(-0.6);
    expect(b2.strokes).toBe(0); // Being hit by another ball does not add a stroke
  });

  it('drives the unified putter state from full-3D Magic Window (look-up + auto-handedness from any stance)', () => {
    const motion = new MotionSwingInput();
    motion.setEnabled(true);
    // Anchor at alpha = 0 (right-handed stance: hole at -Z sits cleanly to screen LEFT)
    motion.ingestOrientationSample(0, 0, 0);

    const putter = createDefaultPutterState();
    const ballPos: [number, number, number] = [0, BALL_RADIUS, 0];
    const pose = {
      quaternion: [0, 0, 0, 1] as [number, number, number, number],
      offsetX: 0,
      offsetZ: 0,
      lookUpFactor: 0,
      handedness: 'right' as const,
    };

    // 1. Looking up at the hole (turn 90° toward hole & tilt phone upright like a camera viewfinder!)
    motion.ingestOrientationSample(90, 82, 0);
    motion.getMagicWindowPose(0, pose);
    expect(pose.lookUpFactor).toBeGreaterThan(0.8);
    const lookDir = new THREE.Vector3(0, 0, -1).applyQuaternion(
      new THREE.Quaternion(...pose.quaternion)
    );
    expect(lookDir.z).toBeLessThan(-0.95); // Looking straight down the fairway along -Z!

    // 2. Right-handed swing (hole to LEFT at alpha = 0): swing right -> left (+gamma, -accelX)
    motion.ingestOrientationSample(0, 0, 0);
    motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    motion.setArmed(true);
    for (let i = 0; i < 8; i++) {
      motion.ingestOrientationSample(0, 0, i * 4);
      motion.ingestMotionSample(0, 180, 0, -5.5, 1 / 60);
      motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(putter.active).toBe(true);
    expect(putter.velocity[2]).toBeLessThan(-0.4); // Forward toward hole (-Z)

    // 3. Rotating the phone +35° rotates both the clubface and horizontal swing line 1:1!
    motion.setArmed(false);
    motion.ingestOrientationSample(35, 0, 0);
    motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    motion.setArmed(true);
    for (let i = 0; i < 8; i++) {
      motion.ingestOrientationSample(35, 0, i * 4);
      motion.ingestMotionSample(0, 180, 0, -5.5, 1 / 60);
      motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    const rad35 = (35 * Math.PI) / 180;
    expect(putter.faceNormal[0]).toBeCloseTo(-Math.sin(rad35), 3);
    expect(putter.faceNormal[2]).toBeCloseTo(-Math.cos(rad35), 3);
    // Velocity moves along the rotated horizontal phone axis (-sin35, 0, -cos35)
    expect(putter.velocity[0]).toBeLessThan(-0.2);
    expect(putter.velocity[2]).toBeLessThan(-0.3);

    // 4. Flipping stance (hole on screen RIGHT): swinging left -> right (-gamma, +accelX)
    //    drives the putter straight through the ball along -Z!
    motion.setArmed(false);
    motion.flipStanceSide();
    motion.ingestOrientationSample(0, 0, 0);
    motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    motion.setArmed(true);
    for (let i = 0; i < 8; i++) {
      motion.ingestOrientationSample(0, 0, -i * 4);
      motion.ingestMotionSample(0, -180, 0, 5.5, 1 / 60);
      motion.update(putter, ballPos, true, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(putter.faceNormal[2]).toBeCloseTo(-1, 3);
    expect(putter.velocity[2]).toBeLessThan(-0.4); // Forward toward hole (-Z)!

    // 5. After impact, putter stays anchored with the viewer instead of chasing the rolling ball!
    motion.notifyBallStruck();
    const rolledBallPos: [number, number, number] = [0, 0, -4.5];
    for (let i = 0; i < 30; i++) {
      motion.update(putter, rolledBallPos, false, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(putter.active).toBe(false);
    expect(putter.visible).toBe(true);
    expect(Math.abs(putter.position[2])).toBeLessThan(0.6); // Stays near viewer [0,0,0], NOT at -4.5!

    // Also verify local swing helper directly
    updatePutterStateFromLocalSwing(
      putter,
      ballPos,
      0,
      {
        forwardOffset: 0,
        lateralOffset: 0,
        faceTwistRad: 0,
        armed: true,
        visible: true,
      },
      1 / 60
    );
    expect(putter.position[2]).toBeCloseTo(0, 5);
  });

  it('maps mobile touch swipe speed and arc direction directly into putter club velocity & steering', () => {
    // Gentle straight upward swipe (300 px/s on 800 px viewport)
    const soft = computeSwipeStrike(
      [
        { x: 200, y: 600, t: 0 },
        { x: 200, y: 576, t: 80 },
      ],
      800
    );
    expect(soft).not.toBeNull();
    expect(soft!.clubSpeed).toBeGreaterThan(0.5);
    expect(soft!.clubSpeed).toBeLessThan(1.4);
    expect(Math.abs(soft!.arcRad)).toBeLessThan(0.01);

    // Brisk angled swipe up-and-right after a slight downward pull-back
    const firmRight = computeSwipeStrike(
      [
        { x: 200, y: 600, t: 0 },
        { x: 200, y: 630, t: 30 }, // pull back down (ignored!)
        { x: 245, y: 490, t: 100 }, // fast swipe up-and-right!
      ],
      800
    );
    expect(firmRight).not.toBeNull();
    expect(firmRight!.clubSpeed).toBeGreaterThan(3.0);
    expect(firmRight!.clubSpeed).toBeLessThanOrEqual(4.8);
    expect(firmRight!.arcRad).toBeGreaterThan(0.2); // steered right of aim (25% gentler twist)
    expect(firmRight!.arcRad).toBeLessThan(0.28);
  });

  it('sinks a dead-straight putt down the flat Clubhouse main lane into the real cut 3D Short Putt cup', () => {
    const clubhouse = createClubhouseCourse();
    const compiled = compileHole(
      clubhouse.holes[0],
      clubhouse.environment.terrainColor
    );
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: clubhouse.holes[0].oobMinY,
      waterLevel: clubhouse.environment.waterLevel,
    });

    const ball = world.spawnBall('player', compiled.tee.position);
    // Main tee (0, 0, 4.4) -> Short Putt cup (0, 0, 0.2) is 4.2 m of dead-flat turf
    world.applyBallImpulse('player', [0, 0, -3.4]);
    stepSeconds(world, 5.5);

    expect(ball.sunk).toBe(true);
    expect(ball.sunkCupId).toBe('practice-cup-short');
    compiled.dispose();
  });

  it('never tunnels through a thin wall at maximum speed (continuous swept TOI)', () => {
    const tris = makeFlatGreen(10);
    // Single paper-thin vertical wood wall at z = -0.5 facing +Z
    pushQuad(
      tris,
      [-2, 0, -0.5],
      [2, 0, -0.5],
      [2, 0.3, -0.5],
      [-2, 0.3, -0.5],
      'wood_bumper',
      false
    );

    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -2,
    });
    const ball = world.spawnBall('p1', [0, 0, 0.2]);
    // 13.5 m/s moves ~0.056 m per 240Hz step (> 2.6x ball radius) — would tunnel without swept TOI!
    world.applyBallImpulse('p1', [0, 0, -13.5]);
    stepSeconds(world, 0.25);

    expect(ball.position[2]).toBeGreaterThan(-0.5 + BALL_RADIUS * 0.9);
    expect(ball.velocity[2]).toBeGreaterThan(2.0);
  });

  it('collides with Clubhouse props such as the ball dispenser and boulders', () => {
    const clubhouse = createClubhouseCourse();
    const compiled = compileHole(
      clubhouse.holes[0],
      clubhouse.environment.terrainColor
    );
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: [],
      oobMinY: -3,
      resetWhenStoppedOffGreen: false,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    // Aim straight at ball-dispenser at [2.95, -0.02, 4.6] from [2.1, 0, 4.6]
    const ball = world.spawnBall('p1', [2.1, 0, 4.6]);
    world.applyBallImpulse('p1', [4.5, 0, 0]);
    stepSeconds(world, 0.6);

    // Ball must bounce back off the dispenser/curb instead of passing past x = 2.95
    expect(ball.position[0]).toBeLessThan(2.85);
    expect(events.some((e) => e.type === 'bounce')).toBe(true);
    compiled.dispose();
  });

  it('resets the ball back onto the green when it comes to rest on off-green rough', () => {
    const tris = makeFlatGreen(2); // fairway covers [-1, 1] x [-1, 1]
    // Surrounding rough apron at y = -0.02
    pushQuad(
      tris,
      [-5, -0.02, 5],
      [5, -0.02, 5],
      [5, -0.02, -5],
      [-5, -0.02, -5],
      'rough',
      true
    );

    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -2,
      resetWhenStoppedOffGreen: true,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    const ball = world.spawnBall('p1', [0, 0, 0]);
    world.applyBallImpulse('p1', [0, 0, -2.6]); // rolls off fairway onto rough and stops
    stepSeconds(world, 5.0);

    expect(
      events.some((e) => e.type === 'oob' && e.reason === 'off_green')
    ).toBe(true);
    expect(ball.atRest).toBe(true);
    expect(ball.strokes).toBe(2); // 1 stroke + 1 off-green penalty
    expect(ball.position[2]).toBeCloseTo(0, 3); // back on the fairway green!
  });

  it('settles a subtly creeping ball on a gentle sloped ramp after 1 second', () => {
    // 3.3-degree gentle slope (sin ~ 0.057, slightly above staticSlopeThreshold 0.05)
    // where gravity barely exceeds rolling friction and ball creeps subtly
    const tris: PhysicsTriangle[] = [];
    const slope = Math.tan((2.2 * Math.PI) / 180);
    pushQuad(
      tris,
      [-2, 0, 4],
      [2, 0, 4],
      [2, 8 * slope, -4],
      [-2, 8 * slope, -4],
      'fairway',
      true
    );

    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -5,
    });
    const ball = world.spawnBall('p1', [0, 4 * slope, 0]);
    world.applyBallImpulse('p1', [0, 0, 0.02]); // barely creeping downhill
    stepSeconds(world, 1.4);

    expect(ball.atRest).toBe(true);
    expect(ball.velocity).toEqual([0, 0, 0]);
  });

  it('keeps a ball resting against a wood bumper on a banked green IN BOUNDS (no false OOB)', () => {
    const clubhouse = createClubhouseCourse();
    const compiled = compileHole(
      clubhouse.holes[0],
      clubhouse.environment.terrainColor
    );
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: clubhouse.holes[0].oobMinY,
      waterLevel: clubhouse.environment.waterLevel,
      resetWhenStoppedOffGreen: true,
    });
    const events: PhysicsEvent[] = [];
    world.onEvent((e) => events.push(e));

    // Drop ball right onto the right-hand curved lane and let it roll gently into the curb wall
    const ball = world.spawnBall('p1', [4.1, 0.05, 1.55]);
    world.applyBallImpulse('p1', [0.5, 0, 0.4]);
    stepSeconds(world, 6.0);

    expect(ball.atRest).toBe(true);
    expect(events.some((e) => e.type === 'oob')).toBe(false);
    expect(ball.position[0]).toBeGreaterThan(3.0); // stayed on the banked lane!
    compiled.dispose();
  });

  it('follows ground/ramp/obstacle elevation while walking and blocks tall props without roof teleport', () => {
    const clubhouse = createClubhouseCourse();
    const compiled = compileHole(
      clubhouse.holes[0],
      clubhouse.environment.terrainColor
    );
    const walkable = new WalkableCollider(compiled.staticTriangles);
    const step = { x: 0, y: 0, z: 0, supported: true };

    // 1. Walk up the left 0.45 m ramp onto the upper octagon green
    let x = -3.9;
    let y = 0;
    let z = 1.6;
    for (let i = 0; i < 42; i++) {
      walkable.resolveWalkMove(x, y, z, x, z - 0.1, step);
      x = step.x;
      y = step.y;
      z = step.z;
    }
    expect(z).toBeLessThan(-2.0);
    expect(y).toBeCloseTo(0.45, 2);

    // 2. Standing on top of the sculpted dome mound (1.25, 1.5) elevates feet to ~0.24 m
    const moundY = walkable.sampleGroundHeight(1.25, 1.5, 0);
    expect(moundY).not.toBeNull();
    expect(moundY!).toBeGreaterThan(0.2);

    // 3. Stepping onto the low 0.24 m stone pillar elevates feet onto its top
    const pillarY = walkable.sampleGroundHeight(1.15, 0.2, 0);
    expect(pillarY).not.toBeNull();
    expect(pillarY!).toBeCloseTo(0.24, 2);

    // 4. Walking over the cut 3D cup at (0, 0.2) stays flush at y = 0 (does not drop into cup)
    const cupWalkY = walkable.sampleGroundHeight(0, 0.2, 0);
    expect(cupWalkY).not.toBeNull();
    expect(cupWalkY!).toBeCloseTo(0.0, 2);

    // 5. Standing inside the Clubhouse Pavilion under the roof stays on the deck (never snaps to roof!)
    const deckY = walkable.sampleGroundHeight(0, -6.0, 0.0);
    expect(deckY).not.toBeNull();
    expect(deckY!).toBeGreaterThan(0.1);
    expect(deckY!).toBeLessThan(0.6);

    // 6. Walking straight into the tall Clubhouse signboard at z = -4.15 is blocked horizontally
    let bx = 0;
    let by = -0.05;
    let bz = -3.5;
    for (let i = 0; i < 15; i++) {
      walkable.resolveWalkMove(bx, by, bz, bx, bz - 0.08, step);
      bx = step.x;
      by = step.y;
      bz = step.z;
    }
    expect(bz).toBeGreaterThan(-4.15);

    compiled.dispose();
  });

  it('prevents walking off steep ledges and resolves safe VR stand positions without falling or clipping geometry', () => {
    // Build a synthetic elevated ledge (y = 2.0, x in [-1, 1], z in [-2, 2])
    // above a lower ground floor (y = 0.0, x in [-6, 6], z in [-6, 6]), plus a
    // tall solid cliff wall blocking x <= -0.65 (y in [2.0, 4.5])!
    const quad = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
      normal: [number, number, number]
    ): PhysicsTriangle[] => [
      { a, b, c, normal, material: 'fairway' },
      { a, b: c, c: d, normal, material: 'fairway' },
    ];

    const tris: PhysicsTriangle[] = [
      // Lower floor at y = 0
      ...quad([-6, 0, 6], [6, 0, 6], [6, 0, -6], [-6, 0, -6], [0, 1, 0]),
      // Elevated platform at y = 2.0 (x in [-1, 1], z in [-2, 2])
      ...quad([-1, 2, 2], [1, 2, 2], [1, 2, -2], [-1, 2, -2], [0, 1, 0]),
      // Small nearby step platform at y = 1.75 (x in [1, 2.2], z in [-2, -0.2]) -> acceptable 25 cm drop
      ...quad(
        [1, 1.75, -0.2],
        [2.2, 1.75, -0.2],
        [2.2, 1.75, -2],
        [1, 1.75, -2],
        [0, 1, 0]
      ),
      // Tall solid vertical wall at x = -0.65 (y in [2, 4.5], z in [-2, 2])
      ...quad(
        [-0.65, 2, -2],
        [-0.65, 2, 2],
        [-0.65, 4.5, 2],
        [-0.65, 4.5, -2],
        [1, 0, 0]
      ),
    ];

    const walkable = new WalkableCollider(tris);
    const step = { x: 0, y: 2, z: 0, supported: true };

    // 1. Walking toward the steep 2.0 m drop at x > 1.0 (at z = 1.0 where no step exists) is BLOCKED!
    let wx = 0.5;
    let wy = 2.0;
    let wz = 1.0;
    for (let i = 0; i < 20; i++) {
      walkable.resolveWalkMove(wx, wy, wz, wx + 0.08, wz, step, {
        maxStepDown: 0.5,
      });
      wx = step.x;
      wy = step.y;
      wz = step.z;
    }
    expect(wx).toBeLessThanOrEqual(1.1);
    expect(wy).toBeCloseTo(2.0, 2);

    // 2. Walking gently down onto the 25 cm lower step at z = -1.0 IS allowed!
    walkable.resolveWalkMove(0.95, 2.0, -1.0, 1.2, -1.0, step, {
      maxStepDown: 0.5,
    });
    expect(step.supported).toBe(true);
    expect(step.x).toBeCloseTo(1.2, 2);
    expect(step.y).toBeCloseTo(1.75, 2);

    // 3. Safe stand: normal open offset lands grounded on the 25 cm lower step (slightly lower is fine!)
    const stepStand = walkable.resolveSafeStandPosition(
      [0.8, 2.0, -1.0],
      [0.8, 0]
    );
    expect(stepStand.hover).toBe(false);
    expect(stepStand.offsetScale).toBeCloseTo(1.0, 3);
    expect(stepStand.x).toBeCloseTo(1.6, 2);
    expect(stepStand.y).toBeCloseTo(1.75, 2);

    // 4. Safe stand: offset extending over the 2.0 m cliff drop pulls closer onto solid ground first!
    const pullCloser = walkable.resolveSafeStandPosition(
      [0.5, 2.0, 1.0],
      [1.2, 0]
    );
    expect(pullCloser.hover).toBe(false);
    expect(pullCloser.offsetScale).toBeLessThan(1.0);
    expect(pullCloser.x).toBeLessThanOrEqual(1.08);
    expect(pullCloser.y).toBeCloseTo(2.0, 2);

    // 5. Safe stand: ball right on the edge with no solid ground along the offset enters flying/hover mode at anchor height!
    const hoverStand = walkable.resolveSafeStandPosition(
      [0.98, 2.0, 1.0],
      [0.35, 0],
      { minOffsetScale: 0.35 }
    );
    expect(hoverStand.hover).toBe(true);
    expect(hoverStand.y).toBeCloseTo(2.0, 2);
    expect(hoverStand.x).toBeGreaterThan(1.0);

    // 6. Safe stand: desired offset behind/inside the tall solid wall at x = -0.65 pulls closer to stay OUTSIDE the wall!
    const wallSafe = walkable.resolveSafeStandPosition(
      [-0.2, 2.0, 0.5],
      [-1.0, 0],
      { minOffsetScale: 0.15 }
    );
    expect(wallSafe.x).toBeGreaterThan(-0.65);
    expect(walkable.isBodyObstructed(wallSafe.x, wallSafe.y, wallSafe.z)).toBe(
      false
    );
  });

  it('never misses fast 1-frame VR swings, diagonal heel/toe sweeps, or back-face symmetric blade swings', () => {
    // 1. Ultra-fast 70 cm 1-frame swing jumping completely past the ball
    const b1 = {
      position: [0, BALL_RADIUS, 0] as [number, number, number],
      velocity: [0, 0, 0] as [number, number, number],
      atRest: true,
      sunk: false,
      strikeCooldown: 0,
    };
    const p1 = createDefaultPutterState();
    p1.active = true;
    p1.previousPosition = [0, BALL_RADIUS, 0.35];
    p1.position = [0, BALL_RADIUS, -0.35];
    p1.velocity = [0, 0, -5.0];
    p1.faceNormal = [0, 0, -1];
    p1.rightAxis = [1, 0, 0];
    const hit1 = resolvePutterImpact(p1, b1);
    expect(hit1).not.toBeNull();
    expect(b1.velocity[2]).toBeLessThan(-3.0);

    // 2. Diagonal sweep where blade heel/toe clips the ball even though center path passes off-axis
    const b2 = {
      position: [0.045, BALL_RADIUS, 0] as [number, number, number],
      velocity: [0, 0, 0] as [number, number, number],
      atRest: true,
      sunk: false,
      strikeCooldown: 0,
    };
    const p2 = createDefaultPutterState();
    p2.active = true;
    p2.previousPosition = [-0.03, BALL_RADIUS, 0.25];
    p2.position = [0.09, BALL_RADIUS, -0.25];
    p2.velocity = [0.4, 0, -2.5];
    p2.faceNormal = [0, 0, -1];
    p2.rightAxis = [1, 0, 0];
    const hit2 = resolvePutterImpact(p2, b2);
    expect(hit2).not.toBeNull();
    expect(b2.velocity[2]).toBeLessThan(-1.5);

    // 3. Back-face symmetric blade swing (faceNormal points +Z while swinging fast along -Z)
    const b3 = {
      position: [0, BALL_RADIUS, 0] as [number, number, number],
      velocity: [0, 0, 0] as [number, number, number],
      atRest: true,
      sunk: false,
      strikeCooldown: 0,
    };
    const p3 = createDefaultPutterState();
    p3.active = true;
    p3.previousPosition = [0, BALL_RADIUS, 0.2];
    p3.position = [0, BALL_RADIUS, -0.2];
    p3.velocity = [0, 0, -2.4];
    p3.faceNormal = [0, 0, 1]; // opposite face!
    p3.rightAxis = [-1, 0, 0];
    const hit3 = resolvePutterImpact(p3, b3);
    expect(hit3).not.toBeNull();
    expect(b3.velocity[2]).toBeLessThan(-1.5);
  });

  it('keeps full fairway friction at high speed while smoothly lowering friction into pure rolling at slow speed', () => {
    const fairway = SURFACE_PHYSICS.fairway;
    const muFast = computeEffectiveRollingFriction(fairway, 2.2);
    const muMid = computeEffectiveRollingFriction(fairway, 0.75);
    const muSlow = computeEffectiveRollingFriction(fairway, 0.15);

    expect(muFast).toBeCloseTo(fairway.rollingFriction, 4);
    expect(muMid).toBeLessThan(muFast);
    expect(muSlow).toBeLessThan(muMid);
    expect(muSlow).toBeGreaterThan(fairway.rollingFriction * 0.44);

    // Gentle 0.65 m/s putt on a flat fairway glides smoothly (> 0.30 m) and still comes to rest cleanly
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
    });
    const ball = world.spawnBall('glide', [0, 0, 2]);
    ball.velocity = [0, 0, -0.65];
    ball.atRest = false;

    for (let i = 0; i < 240 * 5; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (ball.atRest) break;
    }
    const rolledDist = 2 - ball.position[2];
    expect(ball.atRest).toBe(true);
    expect(rolledDist).toBeGreaterThan(0.3);
    expect(rolledDist).toBeLessThan(1.0);
  });

  it('maps continuous upward touch swipes smoothly from soft tap-ins to fast angled putts', () => {
    // Gentle short upward swipe -> soft tap-in speed, straight angle
    const tapIn = computeSwipeStrike(
      [
        { x: 200, y: 700, t: 0 },
        { x: 200, y: 660, t: 90 },
        { x: 200, y: 625, t: 180 },
      ],
      800
    );
    expect(tapIn).not.toBeNull();
    expect(tapIn!.clubSpeed).toBeGreaterThanOrEqual(0.34);
    expect(tapIn!.clubSpeed).toBeLessThan(1.4);
    expect(Math.abs(tapIn!.arcRad)).toBeLessThan(0.02);

    // Long brisk upward swipe angled left -> higher club speed, negative arcRad
    const firmLeft = computeSwipeStrike(
      [
        { x: 240, y: 700, t: 0 },
        { x: 220, y: 580, t: 45 },
        { x: 195, y: 450, t: 90 },
        { x: 170, y: 330, t: 135 },
      ],
      800
    );
    expect(firmLeft).not.toBeNull();
    expect(firmLeft!.clubSpeed).toBeGreaterThan(tapIn!.clubSpeed * 2.2);
    expect(firmLeft!.clubSpeed).toBeLessThanOrEqual(4.8);
    expect(firmLeft!.arcRad).toBeLessThan(-0.11);
    expect(firmLeft!.arcRad).toBeGreaterThan(-0.18);
  });

  it('auto-resets a ball wedged between steep cliff faces and supports manual resetBallToLastSafe (+1 stroke)', () => {
    // Build a steep V-trough of stone cliff faces (70 deg walls, ny ~ 0.34 < 0.45 -> never "grounded"!)
    const makeTri = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      material: 'fairway' | 'stone'
    ): PhysicsTriangle => {
      const ux = b[0] - a[0];
      const uy = b[1] - a[1];
      const uz = b[2] - a[2];
      const vx = c[0] - a[0];
      const vy = c[1] - a[1];
      const vz = c[2] - a[2];
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      return { a, b, c, normal: [nx / len, ny / len, nz / len], material };
    };

    const triangles: PhysicsTriangle[] = [
      // Safe fairway patch at x = -2
      makeTri([-3, 0, 1], [-1, 0, 1], [-1, 0, -1], 'fairway'),
      makeTri([-3, 0, 1], [-1, 0, -1], [-3, 0, -1], 'fairway'),
      // Steep V-shaped stone cliff crevice centered at x = 0 (slope ~72 deg -> ny < 0.45!)
      makeTri([-0.15, 0.5, 1], [0, 0, 1], [0, 0, -1], 'stone'),
      makeTri([-0.15, 0.5, 1], [0, 0, -1], [-0.15, 0.5, -1], 'stone'),
      makeTri([0, 0, 1], [0.15, 0.5, 1], [0.15, 0.5, -1], 'stone'),
      makeTri([0, 0, 1], [0.15, 0.5, -1], [0, 0, -1], 'stone'),
    ];

    const world = new PhysicsWorld({
      triangles,
      cups: [],
      oobMinY: -5,
      resetWhenStoppedOffGreen: true,
    });
    const oobReasons: string[] = [];
    world.onEvent((ev) => {
      if (ev.type === 'oob') oobReasons.push(ev.reason);
    });

    const ball = world.spawnBall('p1', [-2, 0, 0]);
    // Drop the ball straight into the steep stone V-crevice at (0, 0.2, 0)
    ball.position = [0, 0.2, 0];
    ball.velocity = [0, 0, 0];
    ball.atRest = false;

    for (let i = 0; i < 240 * 3; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (ball.atRest) break;
    }

    // Stuck-ball displacement detector catches the cliff wedge and resets back to lastSafePosition!
    expect(ball.atRest).toBe(true);
    expect(oobReasons).toContain('off_green');
    expect(ball.position[0]).toBeCloseTo(-2, 1);
    expect(ball.strokes).toBe(1);

    // Manual Reset Ball button resets to lastSafePosition with +1 stroke and reason 'manual'
    ball.position = [-1.4, BALL_RADIUS, 0.5];
    ball.velocity = [0.5, 0, 0];
    ball.atRest = false;
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.atRest).toBe(true);
    expect(ball.position[0]).toBeCloseTo(-2, 1);
    expect(ball.strokes).toBe(2);
    expect(oobReasons[oobReasons.length - 1]).toBe('manual');
  });

  it('ignores collision between initially overlapping/intersecting balls until they cleanly separate, then re-enables collision', () => {
    const floor: PhysicsTriangle[] = [
      {
        a: [-4, 0, 4],
        b: [4, 0, 4],
        c: [4, 0, -4],
        normal: [0, 1, 0],
        material: 'fairway',
        smoothSeam: true,
      },
      {
        a: [-4, 0, 4],
        b: [4, 0, -4],
        c: [-4, 0, -4],
        normal: [0, 1, 0],
        material: 'fairway',
        smoothSeam: true,
      },
      // Back wall at z = -1.2 facing +Z so ball 1 bounces back into ball 2 AFTER separating!
      {
        a: [-4, 0, -1.2],
        b: [4, 0, -1.2],
        c: [4, 0.4, -1.2],
        normal: [0, 0, 1],
        material: 'wood_bumper',
        smoothSeam: false,
      },
      {
        a: [-4, 0, -1.2],
        b: [4, 0.4, -1.2],
        c: [-4, 0.4, -1.2],
        normal: [0, 0, 1],
        material: 'wood_bumper',
        smoothSeam: false,
      },
    ];

    const world = new PhysicsWorld({
      triangles: floor,
      cups: [],
      oobMinY: -5,
      ballCollisions: true,
    });
    const ballHitTimes: number[] = [];
    let stepNum = 0;
    world.onEvent((ev) => {
      if (ev.type === 'ball_hit') {
        ballHitTimes.push(stepNum);
      }
    });

    // Two balls start intersecting (only 1 cm apart on the tee!)
    const b1 = world.spawnBall('p1', [0, 0, 0]);
    const b2 = world.spawnBall('p2', [0, 0, -0.01]);
    world.applyBallImpulse('p1', [0, 0, -2.4], true);

    // First 20 substeps (~83ms): b1 separates cleanly past b2 with ZERO collision!
    for (let i = 0; i < 20; i++) {
      stepNum = i;
      world.step(FIXED_PHYSICS_DT);
    }
    expect(ballHitTimes.length).toBe(0);
    expect(b2.atRest).toBe(true);
    expect(b2.position[2]).toBeCloseTo(-0.01, 4);

    // Continue stepping: b1 bounces off the back wall at z = -1.2 and comes BACK to hit b2!
    for (let i = 20; i < 600; i++) {
      stepNum = i;
      world.step(FIXED_PHYSICS_DT);
      if (ballHitTimes.length > 0) break;
    }
    expect(ballHitTimes.length).toBeGreaterThan(0);
    expect(b2.atRest).toBe(false);
    expect(b1.position[2]).toBeLessThan(0.5);
  });

  it('ignores collisions with balls already inside the cup so multiple balls can sink without filling/blocking the hole', () => {
    const hole = compileHole(createStarterHole(0));
    const cup = hole.cups[0];
    const world = new PhysicsWorld({
      triangles: hole.staticTriangles,
      cups: [{ id: cup.id, position: cup.position, normal: cup.normal }],
      oobMinY: -5,
      ballCollisions: true,
    });

    let cupBallCollisions = 0;
    world.onEvent((ev) => {
      if (ev.type === 'ball_hit') {
        cupBallCollisions++;
      }
    });

    // Ball 1 is already dropping inside the recessed cup opening (not yet finished settling -> sunk still false!)
    const b1 = world.spawnBall('p1', [cup.position[0], cup.position[1], cup.position[2]]);
    b1.position = [cup.position[0], cup.position[1] - 0.04, cup.position[2]];
    b1.velocity = [0, -0.2, 0];
    b1.atRest = false;
    b1.inCup = true;

    // Ball 2 rolls straight into the cup right behind Ball 1!
    const b2 = world.spawnBall('p2', [cup.position[0], cup.position[1], cup.position[2] + 0.35]);
    world.applyBallImpulse('p2', [0, 0, -0.95], true);

    for (let i = 0; i < 400; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (b1.sunk && b2.sunk) break;
    }

    // Both balls sink cleanly into the hole with ZERO collision between them inside the cup!
    expect(b1.sunk).toBe(true);
    expect(b2.sunk).toBe(true);
    expect(cupBallCollisions).toBe(0);
  });

  it('disables manual reset on the initial tee and steps back to the previous lie after settled shots', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(16),
      cups: [],
      oobMinY: -2,
    });
    const tee: [number, number, number] = [0, 0, 5];
    const ball = world.spawnBall('p1', tee);

    // On initial tee: cannot reset and attempting reset adds no penalty stroke
    expect(world.canResetBallToLastSafe('p1')).toBe(false);
    expect(world.resetBallToLastSafe('p1')).toBe(false);
    expect(ball.strokes).toBe(0);

    // Putt 1 from Tee -> settles at P1
    world.applyBallImpulse('p1', [0, 0, -1.6], true);
    expect(world.canResetBallToLastSafe('p1')).toBe(true); // can reset mid-roll
    stepSeconds(world, 6);
    expect(ball.atRest).toBe(true);
    const p1Z = ball.position[2];
    expect(p1Z).toBeLessThan(4.5);
    expect(world.canResetBallToLastSafe('p1')).toBe(true);

    // Putt 2 from P1 -> settles at P2 (a "safe" spot that player decides is unplayable)
    world.applyBallImpulse('p1', [0, 0, -1.6], true);
    stepSeconds(world, 6);
    expect(ball.atRest).toBe(true);
    const p2Z = ball.position[2];
    expect(p2Z).toBeLessThan(p1Z - 0.5);
    expect(ball.strokes).toBe(2);

    // Manual Reset #1 from P2 -> steps back to P1 (+1 stroke), next reset is now free
    expect(world.isNextResetFree('p1')).toBe(false);
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(p1Z, 4);
    expect(ball.strokes).toBe(3);
    expect(world.canResetBallToLastSafe('p1')).toBe(true);
    expect(world.isNextResetFree('p1')).toBe(true);

    // Putt 3 mid-roll from P1 -> clears free-reset state, manual reset mid-roll returns to P1 (+1 stroke)
    world.applyBallImpulse('p1', [0, 0, -2.0], true);
    expect(world.isNextResetFree('p1')).toBe(false);
    stepSeconds(world, 0.25);
    expect(ball.atRest).toBe(false);
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(p1Z, 4);
    expect(ball.strokes).toBe(5);
    expect(world.isNextResetFree('p1')).toBe(true);

    // Manual Reset #2 immediately from P1 (without putting again) -> steps back to Tee for FREE (0 extra strokes!), then disables on initial tee
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(tee[2], 4);
    expect(ball.strokes).toBe(5);
    expect(world.canResetBallToLastSafe('p1')).toBe(false);
    expect(world.resetBallToLastSafe('p1')).toBe(false);
    expect(ball.strokes).toBe(5);
  });

  it('allows chaining multiple manual resets all the way back to the tee for only 1 total penalty stroke until putting again', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(24),
      cups: [],
      oobMinY: -2,
    });
    const tee: [number, number, number] = [0, 0, 8];
    const ball = world.spawnBall('p1', tee);

    const oobEvents: Array<{ reason: string; penaltyStrokes?: number }> = [];
    world.onEvent((ev) => {
      if (ev.type === 'oob') {
        oobEvents.push({
          reason: ev.reason,
          penaltyStrokes: ev.penaltyStrokes,
        });
      }
    });

    // Take 3 putts: Tee -> P1 -> P2 -> P3
    world.applyBallImpulse('p1', [0, 0, -1.4], true);
    stepSeconds(world, 6);
    const p1Z = ball.position[2];

    world.applyBallImpulse('p1', [0, 0, -1.4], true);
    stepSeconds(world, 6);
    const p2Z = ball.position[2];

    world.applyBallImpulse('p1', [0, 0, -1.4], true);
    stepSeconds(world, 6);
    expect(ball.strokes).toBe(3);

    // Reset 1 (P3 -> P2): costs +1 stroke
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(p2Z, 4);
    expect(ball.strokes).toBe(4);
    expect(world.isNextResetFree('p1')).toBe(true);

    // Reset 2 (P2 -> P1): costs 0 extra strokes
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(p1Z, 4);
    expect(ball.strokes).toBe(4);

    // Reset 3 (P1 -> Tee): costs 0 extra strokes
    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(tee[2], 4);
    expect(ball.strokes).toBe(4);
    expect(world.canResetBallToLastSafe('p1')).toBe(false);

    expect(oobEvents).toEqual([
      { reason: 'manual', penaltyStrokes: 1 },
      { reason: 'manual', penaltyStrokes: 0 },
      { reason: 'manual', penaltyStrokes: 0 },
    ]);

    // Putt again from Tee -> resets free flag, so a subsequent manual reset costs +1 again
    world.applyBallImpulse('p1', [0, 0, -1.4], true);
    expect(world.isNextResetFree('p1')).toBe(false);
    stepSeconds(world, 6);
    expect(ball.strokes).toBe(5);

    expect(world.resetBallToLastSafe('p1')).toBe(true);
    expect(ball.position[2]).toBeCloseTo(tee[2], 4);
    expect(ball.strokes).toBe(6);
  });

  it('imparts moving-obstacle velocity from a rotating sweeper and waits until the ball actually stops rolling', () => {
    const obstacles = new MovingObstaclePhysics([
      {
        id: 'sweeper-1',
        kind: 'rotating_sweeper',
        position: [0, 0, 0],
        yawDeg: 0,
        radius: 0.9,
        size: [1.8, 0.14, 0.12],
        speed: 1.5,
        phaseOffset: 0,
        material: 'wood_bumper',
      },
    ]);
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
      oobMinY: -2,
    });
    world.setDynamicTriangles(obstacles.dynamicTriangles);

    // Roll a gentle ball right into the rotating sweeper's sweep path
    const ball = world.spawnBall('p1', [0.55, 0, -0.35]);
    world.applyBallImpulse('p1', [0, 0, 0.35], true);

    let timeSec = 0;
    let maxSpeedAfterHit = 0;
    let everSettledWhileMoving = false;
    let prevPos: [number, number, number] = [...ball.position];

    for (let step = 0; step < 1800; step++) {
      timeSec += FIXED_PHYSICS_DT;
      obstacles.update(timeSec);
      world.step(FIXED_PHYSICS_DT);

      const disp = Math.hypot(
        ball.position[0] - prevPos[0],
        ball.position[2] - prevPos[2]
      );
      const realSpd = disp / FIXED_PHYSICS_DT;
      const spd = Math.hypot(ball.velocity[0], ball.velocity[2]);

      if (timeSec > 0.15 && spd > maxSpeedAfterHit) {
        maxSpeedAfterHit = spd;
      }
      if (ball.atRest && realSpd > 0.08) {
        everSettledWhileMoving = true;
      }
      prevPos = [...ball.position];
      if (ball.atRest) break;
    }

    // Sweeper must impart real momentum (> 0.6 m/s) to the slow ball, wait until it
    // rolls out cleanly, and never declare rest while actively moving!
    expect(everSettledWhileMoving).toBe(false);
    expect(maxSpeedAfterHit).toBeGreaterThan(0.6);
    expect(ball.atRest).toBe(true);
    expect(
      Math.hypot(ball.position[0] - 0.55, ball.position[2] + 0.35)
    ).toBeGreaterThan(0.5);
  });

  it('keeps knocked-out balls off-course mid-shot when keepOobBallsOffCourse is enabled', () => {
    const tris = makeFlatGreen(2); // fairway [-1, 1] x [-1, 1]
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -1.5,
      ballCollisions: true,
      keepOobBallsOffCourse: true,
    });

    const ball = world.spawnBall('victim', [0, 0, -0.5]);
    world.applyBallImpulse('victim', [0, 0, -4.0], false);
    stepSeconds(world, 2.0);

    // Ball fell OOB: saved lie & +1 penalty recorded, AND marked off-course / out of play until next turn
    expect(ball.strokes).toBe(1);
    expect(ball.atRest).toBe(true);
    expect(ball.oobOffCourse).toBe(true);
    expect(ball.inPlay).toBe(false);
    expect(ball.position[2]).toBeCloseTo(-0.5, 3);
  });

  it('fires WebXR controller haptics across legacy hapticActuators and modern vibrationActuator APIs', () => {
    const legacyPulse = jest.fn();
    expect(
      triggerGamepadHaptic({ hapticActuators: [{ pulse: legacyPulse }] }, 0.6, 50)
    ).toBe(true);
    expect(legacyPulse).toHaveBeenCalledWith(0.6, 50);

    const vibPulse = jest.fn();
    expect(
      triggerGamepadHaptic({ vibrationActuator: { pulse: vibPulse } }, 0.7, 45)
    ).toBe(true);
    expect(vibPulse).toHaveBeenCalledWith(0.7, 45);

    const playEffect = jest.fn();
    expect(
      triggerGamepadHaptic(
        { vibrationActuator: { playEffect } },
        0.5,
        40
      )
    ).toBe(true);
    expect(playEffect).toHaveBeenCalledWith('dual-rumble', {
      startDelay: 0,
      duration: 40,
      weakMagnitude: 0.5,
      strongMagnitude: 0.5,
    });

    const soft = computeImpactHapticParams(0.2);
    const hard = computeImpactHapticParams(4.0);
    expect(soft.intensity).toBeGreaterThanOrEqual(0.28);
    expect(hard.intensity).toBeGreaterThan(soft.intensity);
    expect(hard.durationMs).toBeGreaterThan(soft.durationMs);
  });

  it('ignores collisions for balls placed on or OOB-reset to the tee until they clear the tee intersection radius', () => {
    const tris = makeFlatGreen(2); // fairway [-1, 1] x [-1, 1]
    const teePos: [number, number, number] = [0, 0, 0.5];
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -1.5,
      ballCollisions: true,
      teeClearZonePosition: teePos,
    });

    // 1. Alice sits on the tee (teeGhost = true); Bob rolls straight across the tee -> NO collision!
    const alice = world.spawnBall('alice', teePos);
    const bob = world.spawnBall('bob', [-0.6, 0, 0.5]);
    expect(alice.teeGhost).toBe(true);
    expect(bob.teeGhost).toBe(false);

    world.applyBallImpulse('bob', [2.0, 0, 0], true);
    stepSeconds(world, 0.7);
    expect(alice.atRest).toBe(true);
    expect(alice.position[0]).toBeCloseTo(0, 5);
    expect(bob.position[0]).toBeGreaterThan(0.2);

    // 2. Alice launches off the tee and clears 2*BALL_RADIUS + eps -> teeGhost turns OFF!
    world.applyBallImpulse('alice', [0, 0, -4.5], true); // flies off the -Z edge into OOB!
    let sawAliceClearedTee = false;
    for (let i = 0; i < 600; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (!alice.teeGhost) sawAliceClearedTee = true;
      if (alice.strokes >= 2 && alice.atRest) break;
    }
    expect(sawAliceClearedTee).toBe(true);

    // 3. Alice went OOB and reset back to the tee (strokes = 2) -> teeGhost is TRUE AGAIN!
    expect(alice.strokes).toBe(2);
    expect(alice.position[2]).toBeCloseTo(0.5, 4);
    expect(alice.teeGhost).toBe(true);

    // Bob rolls across the tee again while Alice is reset on the tee -> STILL ignored!
    world.setBallRestingState('bob', [-0.6, BALL_RADIUS + 0.001, 0.5], false, 2);
    world.applyBallImpulse('bob', [2.2, 0, 0], true);
    stepSeconds(world, 0.7);
    expect(alice.atRest).toBe(true);
    expect(alice.position[0]).toBeCloseTo(0, 5);
    expect(bob.position[0]).toBeGreaterThan(0.2);
  });

  it('shapes desktop mouse swing velocity smoothly from delicate tap-ins to full power with tempo assist', () => {
    const gentle = computeMouseClubSpeed(0.3, 0.14);
    const medium = computeMouseClubSpeed(1.8, 0.3);
    const strong = computeMouseClubSpeed(4.5, 0.55);
    const slowDespiteDeepBackswing = computeMouseClubSpeed(0.3, 0.65);

    expect(gentle).toBeGreaterThan(0.2);
    expect(gentle).toBeLessThan(0.4);
    expect(medium).toBeGreaterThan(gentle * 3);
    expect(strong).toBeGreaterThan(medium * 1.8);
    // Deliberate slow push stays gentle even after a deep backswing
    expect(slowDespiteDeepBackswing).toBeCloseTo(gentle, 5);
  });

  it('maps left/right mouse deltas for Walk-Putting side stance based on handedness', () => {
    // Classic putting: pushing mouse up (-dy) swings forward, +dx shifts lateral right
    expect(mapMouseDeltaToSwingAxes(6, -10, false, 'right')).toEqual({
      forwardDelta: 10,
      lateralDelta: 6,
    });

    // Right-handed Walk-Putting (hole on screen LEFT): moving mouse LEFT (-dx) swings forward,
    // moving mouse UP (-dy) shifts putter away from feet (+right)
    expect(mapMouseDeltaToSwingAxes(-12, -4, true, 'right')).toEqual({
      forwardDelta: 12,
      lateralDelta: 4,
    });
    expect(mapMouseDeltaToSwingAxes(8, 3, true, 'right')).toEqual({
      forwardDelta: -8,
      lateralDelta: -3,
    });

    // Left-handed Walk-Putting (hole on screen RIGHT): moving mouse RIGHT (+dx) swings forward,
    // moving mouse UP (-dy) shifts putter away from feet (-right)
    expect(mapMouseDeltaToSwingAxes(12, -4, true, 'left')).toEqual({
      forwardDelta: 12,
      lateralDelta: -4,
    });
    expect(mapMouseDeltaToSwingAxes(-8, 3, true, 'left')).toEqual({
      forwardDelta: -8,
      lateralDelta: 3,
    });
  });

  it('aligns Magic Window putter face 1:1 with the phone’s horizontal rotation', () => {
    const motion = new MotionSwingInput();
    motion.setEnabled(true);
    // Anchor at alpha = 0, flat phone (beta = 0, gamma = 0)
    motion.ingestOrientationSample(0, 0, 0);
    const putter = createDefaultPutterState();

    // At anchor heading (alpha = 0, aimYawRad = 0), putter face points straight down -Z
    motion.update(putter, [0, BALL_RADIUS, 0], true, 0, DEFAULT_SETTINGS, 1 / 60);
    expect(putter.faceNormal[0]).toBeCloseTo(0, 4);
    expect(putter.faceNormal[2]).toBeCloseTo(-1, 4);

    // Rotate phone +30 deg horizontally (alpha = 30 deg) -> clubface rotates +30 deg 1:1!
    motion.ingestOrientationSample(30, 0, 0);
    motion.update(putter, [0, BALL_RADIUS, 0], true, 0, DEFAULT_SETTINGS, 1 / 60);
    const rad30 = (30 * Math.PI) / 180;
    expect(putter.faceNormal[0]).toBeCloseTo(-Math.sin(rad30), 4);
    expect(putter.faceNormal[2]).toBeCloseTo(-Math.cos(rad30), 4);
  });

  it('prevents max-speed (14 m/s) shots from tunneling through stationary or glancing balls via continuous swept TOI', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(24),
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
    });
    const hits: PhysicsEvent[] = [];
    world.onEvent((ev) => {
      if (ev.type === 'ball_hit') hits.push(ev);
    });

    // 1. Direct max-speed shot (14 m/s -> 0.0583 m/step > 2*BALL_RADIUS = 0.0427 m!)
    //    Place target at multiple sub-step phase offsets to guarantee zero tunneling at ANY phase.
    for (let offsetIdx = 0; offsetIdx < 5; offsetIdx++) {
      const targetZ = -(0.22 + offsetIdx * 0.011);
      const w = new PhysicsWorld({
        triangles: makeFlatGreen(24),
        cups: [],
        oobMinY: -2,
        ballCollisions: true,
      });
      const shooter = w.spawnBall('shooter', [0, 0, 0]);
      const target = w.spawnBall('target', [0, 0, targetZ]);
      let hitCount = 0;
      w.onEvent((ev) => {
        if (ev.type === 'ball_hit') hitCount++;
      });

      w.applyBallImpulse('shooter', [0, 0, -14.0]);
      stepSeconds(w, 0.06);

      expect(hitCount).toBeGreaterThanOrEqual(1);
      // Target should be launched strongly along -Z while shooter stays behind it!
      expect(target.position[2]).toBeLessThan(targetZ - 0.35);
      expect(shooter.position[2]).toBeGreaterThan(target.position[2]);
    }

    // 2. High-speed glancing shot (10 m/s, 85% off-center) catches outer edge cleanly
    const shooter = world.spawnBall('a', [0, 0, 0.5]);
    const target = world.spawnBall('b', [BALL_RADIUS * 2 * 0.85, 0, 0]);
    world.applyBallImpulse('a', [0, 0, -10.0]);
    stepSeconds(world, 0.12);

    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(target.atRest).toBe(false);
    expect(target.position[0]).toBeGreaterThan(BALL_RADIUS * 2 * 0.85 + 0.05);
    expect(shooter.position[0]).toBeLessThan(-0.02);
  });

  it('resolves head-on simultaneous max-speed (28 m/s closing) ball collisions without pass-through', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(24),
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
    });
    const a = world.spawnBall('alice', [-0.4, 0, 0]);
    const b = world.spawnBall('bob', [0.4, 0, 0]);
    let hitCount = 0;
    world.onEvent((ev) => {
      if (ev.type === 'ball_hit') hitCount++;
    });

    world.applyBallImpulse('alice', [14.0, 0, 0]);
    world.applyBallImpulse('bob', [-14.0, 0, 0]);
    stepSeconds(world, 0.08);

    expect(hitCount).toBeGreaterThanOrEqual(1);
    // Both balls rebound cleanly back to their own sides (never crossing past each other!)
    expect(a.velocity[0]).toBeLessThan(-5.0);
    expect(b.velocity[0]).toBeGreaterThan(5.0);
    expect(a.position[0]).toBeLessThan(b.position[0]);
  });

  it('steps to the earliest collision first when a ball sits directly in front of a wall', () => {
    const tris = makeFlatGreen(12);
    // Vertical bumper wall at z = -1.0 facing +Z
    pushQuad(
      tris,
      [-4, 0, -1.0],
      [4, 0, -1.0],
      [4, 0.5, -1.0],
      [-4, 0.5, -1.0],
      'wood_bumper',
      false
    );
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
    });

    const events: string[] = [];
    world.onEvent((ev) => {
      if (ev.type === 'ball_hit') events.push('ball_hit');
      if (ev.type === 'bounce' && ev.material === 'wood_bumper') {
        events.push(`wall:${ev.ballId}`);
      }
    });

    // Blocker sits right in front of the wall; shooter fires at 12 m/s straight into it
    const blocker = world.spawnBall('blocker', [0, 0, -1.0 + BALL_RADIUS + 0.015]);
    const shooter = world.spawnBall('shooter', [0, 0, -0.5]);

    world.applyBallImpulse('shooter', [0, 0, -12.0]);
    stepSeconds(world, 0.08);

    // First event MUST be ball_hit (shooter -> blocker), then blocker hits the wall!
    expect(events[0]).toBe('ball_hit');
    expect(events).toContain('wall:blocker');
    expect(blocker.atRest).toBe(false);
    expect(shooter.position[2]).toBeGreaterThan(blocker.position[2]);
  });

  it('collides when shooting into an adjacent/touching ball or a non-tee ball right outside the tee zone', () => {
    // 1. Two balls resting touching (dist = 2*BALL_RADIUS) -> shooting forward hits front ball!
    const world1 = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
    });
    const back = world1.spawnBall('back', [0, 0, 0]);
    const front = world1.spawnBall('front', [0, 0, -BALL_RADIUS * 2 - 0.0002]);
    world1.applyBallImpulse('back', [0, 0, -4.0]);
    stepSeconds(world1, 0.15);

    expect(front.atRest).toBe(false);
    expect(front.position[2]).toBeLessThan(-0.35);
    expect(back.position[2]).toBeGreaterThan(front.position[2]);

    // 2. Shooting off the tee into a non-tee ball resting 0.06 m ahead (just outside teeClearZone!)
    const teePos: [number, number, number] = [0, 0, 1.0];
    const world2 = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
      oobMinY: -2,
      ballCollisions: true,
      teeClearZonePosition: teePos,
    });
    const onTee = world2.spawnBall('on-tee', teePos);
    const ahead = world2.spawnBall('ahead', [0, 0, 1.0 - 0.06]);
    expect(onTee.teeGhost).toBe(true);
    expect(ahead.teeGhost).toBe(false);

    world2.applyBallImpulse('on-tee', [0, 0, -6.0]);
    stepSeconds(world2, 0.15);

    expect(ahead.atRest).toBe(false);
    expect(ahead.position[2]).toBeLessThan(0.5);
    expect(onTee.position[2]).toBeGreaterThan(ahead.position[2]);
  });

  it('never produces NaN or phantom mid-air ground contacts on degenerate zero-area triangles', () => {
    const out: [number, number, number] = [0, 0, 0];

    // 1. closestPointOnTriangle must stay finite and exact for every degenerate vertex configuration
    closestPointOnTriangle(
      0.5,
      1.0,
      0.0,
      [0, 0, 0],
      [0, 0, 0],
      [2, 0, 0],
      out
    );
    expect(Number.isFinite(out[0])).toBe(true);
    expect(out[0]).toBeCloseTo(0.5, 5);
    expect(out[1]).toBeCloseTo(0, 5);
    expect(out[2]).toBeCloseTo(0, 5);

    closestPointOnTriangle(
      1.5,
      1.0,
      0.0,
      [0, 0, 0],
      [2, 0, 0],
      [2, 0, 0],
      out
    );
    expect(Number.isFinite(out[0])).toBe(true);
    expect(out[0]).toBeCloseTo(1.5, 5);

    closestPointOnTriangle(
      1.0,
      1.0,
      0.0,
      [0, 0, 0],
      [1, 0, 0],
      [2, 0, 0],
      out
    );
    expect(Number.isFinite(out[0])).toBe(true);
    expect(out[0]).toBeCloseTo(1.0, 5);

    closestPointOnTriangle(
      1.0,
      2.0,
      3.0,
      [0.2, 0.3, 0.4],
      [0.2, 0.3, 0.4],
      [0.2, 0.3, 0.4],
      out
    );
    expect(out).toEqual([0.2, 0.3, 0.4]);

    // 2. pushTri skips zero-area degenerate triangles automatically
    const builtTris: PhysicsTriangle[] = [];
    pushTri(builtTris, [0, 0, 0], [0, 0, 0], [2, 0, 0], 'stone');
    pushTri(builtTris, [0, 0, 0], [1, 0, 0], [2, 0, 0], 'stone');
    expect(builtTris.length).toBe(0);

    // 3. Even if degenerate triangles with fallback [0, 1, 0] normals are fed directly into
    //    PhysicsWorld (static BVH or dynamic triangles), an airborne ball above them must fall
    //    freely under gravity instead of levitating/gliding with grounded = true.
    const floorY = 0;
    const tris: PhysicsTriangle[] = [
      ...makeFlatGreen(12, floorY),
      {
        a: [-2, 0.2, -2],
        b: [-2, 0.2, -2],
        c: [2, 0.8, 2],
        normal: [0, 1, 0],
        material: 'stone',
      },
      {
        a: [-2, 0.2, 2],
        b: [2, 0.8, -2],
        c: [2, 0.8, -2],
        normal: [0, 1, 0],
        material: 'stone',
      },
    ];
    const world = new PhysicsWorld({
      triangles: tris,
      cups: [],
      oobMinY: -2,
    });
    const ball = world.spawnBall('air', [0, 0.65, 0]);
    ball.position = [0, 0.65, 0];
    ball.atRest = false;
    ball.grounded = false;
    ball.velocity = [2.0, 0, 0];

    let midAirGroundedSteps = 0;
    for (let i = 0; i < 60; i++) {
      world.step(FIXED_PHYSICS_DT);
      if (ball.position[1] > 0.2 && ball.grounded) {
        midAirGroundedSteps++;
      }
    }
    expect(midAirGroundedSteps).toBe(0);
    // After 0.25s of freefall (0.5 * 9.81 * 0.25^2 ~= 0.306 m), ball must drop well below 0.55 m
    expect(ball.position[1]).toBeLessThan(0.5);
  });

  it('ignores out-of-play balls in hasMovingBalls()', () => {
    const world = new PhysicsWorld({
      triangles: makeFlatGreen(12),
      cups: [],
      oobMinY: -2,
    });
    const active = world.spawnBall('active', [0, 0, 0]);
    const hidden = world.spawnBall('hidden', [1, 0, 0]);
    hidden.atRest = false;
    hidden.inPlay = false;

    expect(active.atRest).toBe(true);
    expect(world.hasMovingBalls()).toBe(false);

    hidden.inPlay = true;
    expect(world.hasMovingBalls()).toBe(true);
  });
});
