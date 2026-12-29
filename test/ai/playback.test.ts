import { analyzeHole } from '../../src/ai/analyzer.ts';
import { AiRoutePlaybackController } from '../../src/ai/playback.ts';
import { HoleSimulator } from '../../src/ai/simulator.ts';
import { compileHole } from '../../src/course/compiler.ts';
import type { CourseDefinition } from '../../src/course/schema.ts';
import {
  DesignerAiRouteOverlay,
  getAiRouteColorHex,
} from '../../src/designer/ai-overlay.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

function makeStraightTestCourse(): CourseDefinition {
  return {
    version: 1,
    id: 'test-ai-playback',
    name: 'AI Playback Test Course',
    author: 'Test',
    theme: 'meadow',
    environment: {
      skyColor: '#87ceeb',
      groundColor: '#56a352',
      waterLevel: -2.0,
    },
    holes: [
      {
        id: 'hole-1',
        name: 'Straight Putt',
        par: 2,
        oobMinY: -1.5,
        tee: { position: [0, 0, -0.6], yawDeg: 0 },
        cups: [{ id: 'cup-1', position: [0, 0, -4.6], radius: 0.054 }],
        pieces: [
          {
            id: 'p1',
            kind: 'straight',
            length: 6,
            width: 1.8,
            position: [0, 0, 0],
            yawDeg: 0,
            material: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: true,
            bumperFront: true,
          },
        ],
        splines: [],
        polygons: [],
        obstacles: [],
        props: [],
      },
    ],
  };
}

describe('Phase 2 AI Route Playback & 3D Overlay', () => {
  test('AiRoutePlaybackController deterministically replays a discovered route and sinks the ball', () => {
    const course = makeStraightTestCourse();
    const analysis = analyzeHole(course, 0, { preset: 'fast', seed: 42 });
    expect(analysis.solvable).toBe(true);
    expect(analysis.routes.length).toBeGreaterThanOrEqual(1);

    const route = analysis.routes[0];
    const hole = course.holes[0];
    const compiled = compileHole(
      hole,
      course.environment.terrainColor,
      course.environment.groundColor
    );
    const world = new PhysicsWorld({
      triangles: compiled.staticTriangles,
      cups: compiled.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: hole.oobMinY,
      waterLevel: course.environment.waterLevel,
      gravity: compiled.gravity,
      ballCollisions: false,
    });
    world.spawnBall('local', compiled.tee.position);

    const playback = new AiRoutePlaybackController();
    expect(playback.isActive()).toBe(false);

    playback.start(
      route,
      compiled.tee.position,
      world,
      'local',
      compiled.movingObstacles
    );
    expect(playback.isActive()).toBe(true);
    expect(playback.getStatus().routeId).toBe(route.id);

    // During pre-shot windup, shooter visual state is ready with negative tRelSec
    const preFrame = playback.getShooterVisualState();
    expect(preFrame).not.toBeNull();
    expect(preFrame!.tRelSec).toBeLessThan(0);

    let sawPostStrikeFrame = false;
    let frames = 0;
    while (
      playback.step(1 / 60, world, 'local', compiled.movingObstacles) &&
      frames < 900
    ) {
      const f = playback.getShooterVisualState();
      if (f && f.tRelSec >= 0) sawPostStrikeFrame = true;
      frames++;
    }

    expect(sawPostStrikeFrame).toBe(true);
    expect(playback.isActive()).toBe(false);
    expect(world.getBall('local')?.sunk).toBe(true);

    // Stopping mid-playback resets active flag immediately
    playback.start(
      route,
      compiled.tee.position,
      world,
      'local',
      compiled.movingObstacles
    );
    expect(playback.isActive()).toBe(true);
    playback.stop();
    expect(playback.isActive()).toBe(false);
    expect(playback.getStatus().routeId).toBeNull();
  });

  test('DesignerAiRouteOverlay builds 3D ribbons, toggles visibility, and disposes cleanly', () => {
    const course = makeStraightTestCourse();
    const analysis = analyzeHole(course, 0, { preset: 'fast', seed: 42 });
    expect(analysis.routes.length).toBeGreaterThanOrEqual(1);

    const overlay = new DesignerAiRouteOverlay();
    expect(overlay.group.visible).toBe(false);

    const route0 = analysis.routes[0];
    expect(getAiRouteColorHex(route0, 0)).toMatch(/^#[0-9a-f]{6}$/i);

    overlay.rebuild(analysis, route0.id, true);
    expect(overlay.group.visible).toBe(true);
    expect(overlay.group.children.length).toBeGreaterThan(0);

    // During live playback, ribbons stay visible at reduced opacity
    overlay.rebuild(analysis, route0.id, true, true);
    expect(overlay.group.visible).toBe(true);
    const firstMesh = overlay.group.children[0] as {
      material?: { opacity?: number };
    };
    expect(firstMesh.material?.opacity).toBeLessThan(0.4);

    // Rebuild with no specific selection (all routes equally visible)
    overlay.rebuild(analysis, null, true);
    expect(overlay.group.visible).toBe(true);
    expect(overlay.group.children.length).toBeGreaterThan(0);

    // Hide ribbons & hotspots
    overlay.rebuild(analysis, route0.id, false, false, false);
    expect(overlay.group.visible).toBe(false);
    expect(overlay.group.children.length).toBe(0);

    // Render hotspots independently of route ribbons
    const withHotspots = {
      ...analysis,
      oobHotspots: [{ position: [0, 0, -2] as [number, number, number], count: 4, rate: 0.25, reason: 'fall' as const }],
      restHotspots: [{ position: [0, 0, -3] as [number, number, number], count: 6, rate: 0.4 }],
    };
    overlay.rebuild(withHotspots, route0.id, false, false, true);
    expect(overlay.group.visible).toBe(true);
    expect(overlay.group.children.length).toBeGreaterThan(0);

    overlay.dispose();
    expect(overlay.group.children.length).toBe(0);
  });

  test('HoleSimulator reports oobPos at the course exit edge rather than the reset tee position', () => {
    const course = makeStraightTestCourse();
    // Open the right bumper so a diagonal shot rolls cleanly off the right edge (+X = +0.9m)
    course.holes[0].pieces[0].bumperRight = false;
    const sim = new HoleSimulator(course, 0);
    // Aim +45° to the right (-Z is 0, -X is +90°, +X is -90°, so -45° aims +X/-Z)
    const out = sim.simulateShot(
      sim.teeBallPos,
      { aimYawRad: -Math.PI / 4, clubSpeed: 2.6, releaseTimeSec: 0 },
      { simHz: 240, recordTrail: false }
    );
    expect(out.wentOob).toBe(true);
    expect(out.oobPos).not.toBeNull();
    // Must be near the right edge (+X ~ 0.9), NOT back at the tee (X = 0)!
    expect(out.oobPos![0]).toBeGreaterThan(0.55);
  });
});
