import { describe, expect, it } from '@jest/globals';
import {
  HoleSimulator,
  analyzeHole,
  clusterDiscoveredSolutions,
  resampleTrajectory,
  type DiscoveredSolution,
} from '../../src/ai/index.ts';
import { getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';
import type { CourseDefinition } from '../../src/course/schema.ts';

function makeStraightTestCourse(
  options: { blocked?: boolean; splitDivider?: boolean } = {}
): CourseDefinition {
  const base = getBuiltinCourseById('coastal-breeze')!;
  const hole0 = structuredClone(base.holes[0]);
  hole0.id = 'ai-test-hole';
  hole0.name = options.blocked
    ? 'Blocked Test Hole'
    : options.splitDivider
      ? 'Split Lane Test Hole'
      : 'Straight Test Hole';
  hole0.par = 2;
  hole0.pieces = [
    {
      id: 'p-tee',
      kind: 'straight',
      position: [0, 0, 0],
      yawDeg: 0,
      length: 5.0,
      width: 2.2,
      bumperLeft: true,
      bumperRight: true,
      bumperBack: true,
      bumperFront: true,
    },
  ];
  hole0.splines = [];
  hole0.polygons = [];
  hole0.solids = [];
  hole0.groups = [];
  hole0.props = [];
  hole0.bumpers = [];
  hole0.wallOpenings = [];
  hole0.obstacles = [];
  hole0.elevationNodes = [];
  hole0.tee = { position: [0, 0, -0.8], yawDeg: 0 };
  hole0.cups = [{ id: 'cup-1', position: [0, 0, -4.2], radius: 0.054 }];

  if (options.blocked) {
    // Solid full-width wall seated on the turf (y=0) making cup unreachable
    hole0.solids = [
      {
        id: 'blocker-wall',
        shape: 'box',
        position: [0, 0, -2.5],
        scale: [2.4, 1.2, 0.3],
        color: '#64748b',
        materialPreset: 'stone',
      },
    ];
  } else if (options.splitDivider) {
    // Center divider seated on the turf (y=0) creating distinct left and right routes
    hole0.solids = [
      {
        id: 'center-pillar',
        shape: 'box',
        position: [0, 0, -2.5],
        scale: [0.65, 0.5, 0.55],
        color: '#b45309',
        materialPreset: 'wood_bumper',
      },
    ];
  }

  return {
    ...base,
    id: 'ai-test-course',
    name: 'AI Test Course',
    holes: [hole0],
  };
}

describe('Headless AI Solver & Course Analyzer (Phase 1)', () => {
  it('clusters near-identical trajectories while preserving distinct left/right corridors', () => {
    const makeSol = (xMid: number, strokes: number): DiscoveredSolution => {
      const seg: [number, number, number][] = [
        [0, 0.02, 0],
        [xMid, 0.02, -2],
        [0, 0.02, -4],
      ];
      return {
        strokes,
        shots: [{ aimYawRad: 0, clubSpeed: 2.0, releaseTimeSec: 0 }],
        segments: [seg],
        bounces: 0,
        usedJump: false,
        usesMovingTiming: false,
        resampledPath: resampleTrajectory([seg], 20),
      };
    };

    const clustered = clusterDiscoveredSolutions([
      makeSol(-1.2, 2),
      makeSol(-1.05, 2), // same left corridor
      makeSol(1.2, 2), // distinct right corridor
      makeSol(1.3, 3), // same right corridor
    ]);
    expect(clustered.length).toBe(2);
  });

  it('builds a wall-aware geodesic field and solves a clean straight hole with skill-tier ordering', () => {
    const course = makeStraightTestCourse();
    const sim = new HoleSimulator(course, 0);
    const teeGeo = sim.geodesic.sampleDistance(sim.teeBallPos);
    const teeDirect = sim.geodesic.sampleDirectDistance(sim.teeBallPos);
    expect(teeGeo).toBeGreaterThan(2.5);
    expect(teeGeo).toBeLessThan(teeDirect + 1.0);
    sim.dispose();

    const analysis = analyzeHole(course, 0, { preset: 'fast', seed: 42 });
    expect(analysis.solvable).toBe(true);
    expect(analysis.bestStrokes).toBe(1);
    expect(analysis.suggestedPar).toBe(2);
    // Open straight fairway with no obstacles must collapse to 1 topological route!
    expect(analysis.routes.length).toBe(1);
    expect(analysis.skillSummaries.pro.expectedStrokes).toBeLessThanOrEqual(
      analysis.skillSummaries.beginner.expectedStrokes + 0.1
    );
    expect(analysis.accessibilityScore).toBeGreaterThan(60);
    expect(analysis.stats.simulationsRun).toBeGreaterThan(20);
  });

  it('discovers distinct left and right routes around a center divider obstacle', () => {
    const course = makeStraightTestCourse({ splitDivider: true });
    const analysis = analyzeHole(course, 0, { preset: 'fast', seed: 101 });
    expect(analysis.solvable).toBe(true);
    expect(analysis.bestStrokes).not.toBeNull();
    expect(analysis.bestStrokes!).toBeLessThanOrEqual(2);
    // Should uncover at least 2 distinct corridors around the center pillar
    expect(analysis.routes.length).toBeGreaterThanOrEqual(2);
  });

  it('preserves a safer +1-stroke layup in the same corridor when the fastest line has opening OOB risk', () => {
    // Open-sided narrow strip (no side or back bumpers): a hard 1-stroke blast
    // to the far cup flies OOB under slight aim/speed perturbations, whereas a
    // gentle 2-stroke layup stays comfortably in-bounds.
    const base = makeStraightTestCourse();
    const hole = base.holes[0];
    hole.id = 'risky-hio-corridor';
    hole.pieces = [
      {
        id: 'p-narrow',
        kind: 'straight',
        position: [0, 0, 0],
        yawDeg: 0,
        length: 6.5,
        width: 0.7,
        bumperLeft: false,
        bumperRight: false,
        bumperBack: true,
        bumperFront: false,
      },
    ];
    hole.tee = { position: [0, 0, -0.5], yawDeg: 0 };
    hole.cups = [{ id: 'cup-1', position: [0, 0, -6.1], radius: 0.054 }];

    const sim = new HoleSimulator(base, 0);
    const riskyHioSeg: [number, number, number][] = [
      [0, 0.022, -0.5],
      [0, 0.022, -3.3],
      [0, 0.022, -6.1],
    ];
    const riskyHio: DiscoveredSolution = {
      strokes: 1,
      shots: [{ aimYawRad: 0, clubSpeed: 4.5, releaseTimeSec: 0 }],
      segments: [riskyHioSeg],
      bounces: 0,
      usedJump: false,
      usesMovingTiming: false,
      resampledPath: resampleTrajectory([riskyHioSeg], 20),
    };
    const safeSeg1: [number, number, number][] = [
      [0, 0.022, -0.5],
      [0, 0.022, -2.1],
    ];
    const safeSeg2: [number, number, number][] = [
      [0, 0.022, -2.1],
      [0, 0.022, -6.1],
    ];
    const safeLayup: DiscoveredSolution = {
      strokes: 2,
      shots: [
        { aimYawRad: 0, clubSpeed: 1.5, releaseTimeSec: 0 },
        { aimYawRad: 0, clubSpeed: 2.3, releaseTimeSec: 0 },
      ],
      segments: [safeSeg1, safeSeg2],
      bounces: 0,
      usedJump: false,
      usesMovingTiming: false,
      resampledPath: resampleTrajectory([safeSeg1, safeSeg2], 20),
    };

    const clustered = clusterDiscoveredSolutions(
      [riskyHio, safeLayup],
      4,
      sim.geodesic,
      sim
    );
    expect(clustered.length).toBe(2);
    expect(clustered.map((r) => r.strokes)).toEqual([1, 2]);
    sim.dispose();
  });

  it('flags an unreachable cup with UNREACHABLE_CUP error diagnostic', () => {
    const course = makeStraightTestCourse({ blocked: true });
    const analysis = analyzeHole(course, 0, { preset: 'fast', seed: 7 });
    expect(analysis.solvable).toBe(false);
    expect(analysis.bestStrokes).toBeNull();
    expect(analysis.difficultyLabel).toBe('Unplayable');
    expect(
      analysis.diagnostics.some(
        (d) => d.code === 'UNREACHABLE_CUP' && d.severity === 'error'
      )
    ).toBe(true);
  });
});
