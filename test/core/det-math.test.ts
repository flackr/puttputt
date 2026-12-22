import { describe, expect, it } from '@jest/globals';
import {
  detAsin,
  detAtan,
  detAtan2,
  detCos,
  detExp,
  detHypot,
  detHypot2,
  detHypot3,
  detLog,
  detPow,
  detSin,
  detTan,
} from '../../src/core/det-math.ts';
import { compileHole } from '../../src/course/compiler.ts';
import type { HoleDefinition } from '../../src/course/schema.ts';
import { FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

describe('det-math (cross-engine bit-exact IEEE-754 math)', () => {
  it('matches standard transcendental functions within ~1e-14 across full domains', () => {
    // sin, cos, tan across negative, zero, and large angles
    const angles = [
      -1234.567,
      -100,
      -Math.PI * 2,
      -Math.PI,
      -Math.PI / 2,
      -0.7,
      0,
      0.0001,
      0.5,
      1.2345,
      Math.PI / 4,
      Math.PI / 2,
      Math.PI,
      4.567,
      100,
      9876.543,
    ];
    for (const a of angles) {
      expect(Math.abs(detSin(a) - Math.sin(a))).toBeLessThan(2e-14);
      expect(Math.abs(detCos(a) - Math.cos(a))).toBeLessThan(2e-14);
    }
    const tanAngles = angles.filter((a) => Math.abs(Math.cos(a)) > 0.05);
    for (const a of tanAngles) {
      expect(Math.abs(detTan(a) - Math.tan(a))).toBeLessThan(1e-13);
    }

    // asin across [-1, 1] including near +/-1
    for (const x of [-1, -0.999, -0.8, -0.5, -0.1, 0, 0.1, 0.5, 0.8, 0.999, 1]) {
      expect(Math.abs(detAsin(x) - Math.asin(x))).toBeLessThan(2e-14);
    }

    // atan and atan2 across all 4 quadrants & axes
    for (const x of [-100, -3.5, -1, -0.4, 0, 0.4, 1, 3.5, 100]) {
      expect(Math.abs(detAtan(x) - Math.atan(x))).toBeLessThan(2e-14);
    }
    const pairs: Array<[number, number]> = [
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
      [0, 1],
      [0, -1],
      [1, 0],
      [-1, 0],
      [3.2, -0.7],
      [-0.25, 4.8],
    ];
    for (const [y, x] of pairs) {
      expect(Math.abs(detAtan2(y, x) - Math.atan2(y, x))).toBeLessThan(2e-14);
    }

    // exp, log, pow
    for (const x of [-20, -5, -1, -0.0416667, 0, 0.5, 1, 5, 20]) {
      const ref = Math.exp(x);
      expect(Math.abs(detExp(x) - ref) / Math.max(1e-15, ref)).toBeLessThan(2e-14);
    }
    for (const x of [0.001, 0.25, 0.5, 0.7071, 1, 1.4142, 2.71828, 10, 1234.5]) {
      expect(Math.abs(detLog(x) - Math.log(x))).toBeLessThan(2e-14);
    }
    for (const [b, e] of [
      [0.5, 2.3],
      [0.85, 3.2],
      [2, 10],
      [3.7, -1.4],
      [0, 2],
      [5, 0],
    ]) {
      const ref = Math.pow(b, e);
      expect(Math.abs(detPow(b, e) - ref) / Math.max(1e-15, ref)).toBeLessThan(5e-14);
    }

    // hypot helpers
    expect(detHypot(3, 4)).toBe(5);
    expect(detHypot2(3, 4)).toBe(5);
    expect(detHypot3(2, 3, 6)).toBe(7);
    expect(detHypot(2, 3, 6)).toBe(7);
  });

  it('compiles a complex hole and simulates physics bit-identically even when native Math transcendentals differ', () => {
    const hole: HoleDefinition = {
      id: 'det-test-hole',
      name: 'Det Test',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 3.2], yawDeg: 0 },
      cups: [{ id: 'c1', position: [2.8, 0.3, -2.5], flagColor: '#ef4444' }],
      pieces: [
        {
          id: 'p1',
          kind: 'straight',
          position: [0, 0, 3.6],
          yawDeg: 0,
          length: 4.0,
          width: 1.8,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: false,
        },
        {
          id: 'p2',
          kind: 'straight',
          position: [0, 0, -0.4],
          yawDeg: 0,
          length: 3.6,
          width: 1.8,
          angleDeg: 75,
          radius: 2.2,
          deltaY: 0.3,
          bankDeg: 14,
          surface: 'ice',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: false,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [
        {
          id: 'obs-gate',
          kind: 'sliding_gate',
          position: [0, 0, 1.0],
          yawDeg: 15,
          speed: 1.7,
          amplitude: 0.48,
          phaseOffset: 0.4,
        },
        {
          id: 'obs-cyl',
          kind: 'bumper_cylinder',
          position: [0.35, 0, 0.2],
          yawDeg: 0,
          radius: 0.22,
          size: [0.44, 0.3, 0.44],
        },
      ],
      props: [],
      elevationNodes: [
        {
          id: 'el-1',
          position: [-0.2, 0, 2.0],
          radius: 1.4,
          height: 0.14,
          falloff: 'smooth',
        },
      ],
      bumpers: [],
    };

    const run = () => {
      const compiled = compileHole(hole, '#64748b', '#22c55e');
      const sampler = compiled.movingObstacles.createPhysicsSampler();
      const world = new PhysicsWorld({
        triangles: compiled.staticTriangles,
        cups: compiled.cups.map((c) => ({
          id: c.id,
          position: c.position,
          normal: c.normal,
        })),
        oobMinY: hole.oobMinY,
        ballCollisions: true,
      });
      world.launchBallFromEvent('p1', {
        position: [0, 0.02235, 3.2],
        velocity: [0.22, 0.08, -4.4],
        lastSafePosition: [0, 0.02235, 3.2],
        strokeCount: 1,
      });
      let t = 12.345;
      for (let i = 0; i < 240 * 12; i++) {
        sampler.update(t);
        world.setDynamicTriangles(sampler.dynamicTriangles);
        world.step(FIXED_PHYSICS_DT);
        t += FIXED_PHYSICS_DT;
        if (!world.hasMovingBalls()) break;
      }
      const b = world.getBall('p1')!;
      const pos: [number, number, number] = [
        b.position[0],
        b.position[1],
        b.position[2],
      ];
      compiled.dispose();
      return pos;
    };

    const baseline = run();

    // Poison every implementation-defined Math transcendental to simulate a
    // radically different JS engine / CPU libm (e.g. V8 x86_64 vs JSC ARM64)
    const origSin = Math.sin;
    const origCos = Math.cos;
    const origTan = Math.tan;
    const origAsin = Math.asin;
    const origAtan2 = Math.atan2;
    const origExp = Math.exp;
    const origPow = Math.pow;
    const origHypot = Math.hypot;
    try {
      Math.sin = (x) => origSin(x) * (1 + 1e-11);
      Math.cos = (x) => origCos(x) * (1 - 1e-11);
      Math.tan = (x) => origTan(x) * (1 + 1e-11);
      Math.asin = (x) => origAsin(x) * (1 - 1e-11);
      Math.atan2 = (y, x) => origAtan2(y, x) * (1 + 1e-11);
      Math.exp = (x) => origExp(x) * (1 + 1e-11);
      Math.pow = (b, e) => origPow(b, e) * (1 - 1e-11);
      Math.hypot = (...args) => origHypot(...args) * (1 + 1e-11);

      const poisoned = run();
      // Must be BIT-FOR-BIT IDENTICAL (0.0 difference on all 3 axes!)
      expect(poisoned).toEqual(baseline);
    } finally {
      Math.sin = origSin;
      Math.cos = origCos;
      Math.tan = origTan;
      Math.asin = origAsin;
      Math.atan2 = origAtan2;
      Math.exp = origExp;
      Math.pow = origPow;
      Math.hypot = origHypot;
    }
  });
});
