import * as THREE from 'three';
import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
} from '../../src/core/settings.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';
import {
  createBallRollingState,
  evaluateBallPatternMix,
  renderBallSwatchCss,
  stepBallRollingQuaternion,
} from '../../src/scene/ball-decoration.ts';

describe('Two-Color Ball Decorations & Accurate Rolling Spin', () => {
  test('sanitizeSettings validates ballPattern and ballSecondaryColor with safe defaults', () => {
    const valid = sanitizeSettings({
      ballColor: '#38bdf8',
      ballPattern: 'pentagons',
      ballSecondaryColor: '#facc15',
    });
    expect(valid.ballColor).toBe('#38bdf8');
    expect(valid.ballPattern).toBe('pentagons');
    expect(valid.ballSecondaryColor).toBe('#facc15');

    const invalid = sanitizeSettings({
      ballPattern: 'polka-dots',
      ballSecondaryColor: 'blue',
    });
    expect(invalid.ballPattern).toBe(DEFAULT_SETTINGS.ballPattern);
    expect(invalid.ballSecondaryColor).toBe(
      DEFAULT_SETTINGS.ballSecondaryColor
    );
  });

  test('evaluateBallPatternMix produces exact geometry for all 5 patterns', () => {
    // 1. Solid: always 0
    expect(evaluateBallPatternMix(1, 0, 0, 'solid')).toBe(0);
    expect(evaluateBallPatternMix(0, 1, 0, 'solid')).toBe(0);

    // 2. Stripe: band near x = 0, base outside
    expect(evaluateBallPatternMix(0, 1, 0, 'stripe')).toBe(1);
    expect(evaluateBallPatternMix(0.1, 0, -1, 'stripe')).toBe(1);
    expect(evaluateBallPatternMix(0.8, 0.6, 0, 'stripe')).toBe(0);
    expect(evaluateBallPatternMix(-0.8, 0.6, 0, 'stripe')).toBe(0);

    // 3. Half & Half: sharp split at x = 0
    expect(evaluateBallPatternMix(-0.5, 0.5, 0, 'half')).toBe(0);
    expect(evaluateBallPatternMix(0.5, 0.5, 0, 'half')).toBe(1);

    // 4. Gradient: smooth monotonic transition across x = 0
    const gLeft = evaluateBallPatternMix(-1, 0, 0, 'gradient');
    const gMidLeft = evaluateBallPatternMix(-0.3, 0.95, 0, 'gradient');
    const gCenter = evaluateBallPatternMix(0, 1, 0, 'gradient');
    const gMidRight = evaluateBallPatternMix(0.3, 0.95, 0, 'gradient');
    const gRight = evaluateBallPatternMix(1, 0, 0, 'gradient');
    expect(gLeft).toBe(0);
    expect(gCenter).toBeCloseTo(0.5, 5);
    expect(gRight).toBe(1);
    expect(gMidLeft).toBeGreaterThan(0);
    expect(gMidLeft).toBeLessThan(0.5);
    expect(gMidRight).toBeGreaterThan(0.5);
    expect(gMidRight).toBeLessThan(1);

    // 5. Pentagon spots: all 12 regular icosahedron vertices are inside spots,
    //    and midpoints between adjacent vertices are outside spots.
    const phi = (1 + Math.sqrt(5)) / 2;
    const icoVerts: Array<[number, number, number]> = [
      [0, 1, phi],
      [0, -1, phi],
      [0, 1, -phi],
      [0, -1, -phi],
      [1, phi, 0],
      [-1, phi, 0],
      [1, -phi, 0],
      [-1, -phi, 0],
      [phi, 0, 1],
      [-phi, 0, 1],
      [phi, 0, -1],
      [-phi, 0, -1],
    ];
    for (const [x, y, z] of icoVerts) {
      expect(evaluateBallPatternMix(x, y, z, 'pentagons')).toBe(1);
    }
    // Midpoint between two adjacent vertices (0, 1, phi) and (0, -1, phi) is (0, 0, 1)
    expect(evaluateBallPatternMix(0, 0, 1, 'pentagons')).toBe(0);
    expect(evaluateBallPatternMix(0, 1, 0, 'pentagons')).toBe(0);
    expect(evaluateBallPatternMix(1, 0, 0, 'pentagons')).toBe(0);
  });

  test('stepBallRollingQuaternion rolls accurately on flat ground, 45° ramps, ice, airtime, and moving platforms', () => {
    const axis = new THREE.Vector3();
    const tmpQ = new THREE.Quaternion();

    // 1. Flat ground rolling forward along -Z: top point (0, +1, 0) must pitch forward toward -Z!
    const stFlat = createBallRollingState();
    const qFlat = new THREE.Quaternion();
    stepBallRollingQuaternion(
      stFlat,
      qFlat,
      {
        position: [0, BALL_RADIUS, 0],
        velocity: [0, 0, -1],
        grounded: true,
        groundNormal: [0, 1, 0],
        groundMaterial: 'fairway',
        atRest: false,
        ridingPlatform: false,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    // Step 18 frames moving at -1 m/s along -Z
    for (let i = 1; i <= 18; i++) {
      stepBallRollingQuaternion(
        stFlat,
        qFlat,
        {
          position: [0, BALL_RADIUS, (-1 * i) / 60],
          velocity: [0, 0, -1],
          grounded: true,
          groundNormal: [0, 1, 0],
          groundMaterial: 'fairway',
          atRest: false,
          ridingPlatform: false,
          dt: 1 / 60,
        },
        axis,
        tmpQ
      );
    }
    // Angular velocity should match -1 / BALL_RADIUS around X axis
    expect(stFlat.angularVelocity[0]).toBeCloseTo(-1 / BALL_RADIUS, 1);
    expect(Math.abs(stFlat.angularVelocity[1])).toBeLessThan(1e-4);
    expect(Math.abs(stFlat.angularVelocity[2])).toBeLessThan(1e-4);
    // Check a small step rotates the top of the ball toward -Z
    const topVec = new THREE.Vector3(0, 1, 0);
    const qSmall = new THREE.Quaternion();
    const stSmall = createBallRollingState();
    stepBallRollingQuaternion(
      stSmall,
      qSmall,
      {
        position: [0, BALL_RADIUS, 0],
        velocity: [0, 0, -0.5],
        grounded: true,
        groundNormal: [0, 1, 0],
        groundMaterial: 'fairway',
        atRest: false,
        ridingPlatform: false,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    stepBallRollingQuaternion(
      stSmall,
      qSmall,
      {
        position: [0, BALL_RADIUS, -0.5 / 60],
        velocity: [0, 0, -0.5],
        grounded: true,
        groundNormal: [0, 1, 0],
        groundMaterial: 'fairway',
        atRest: false,
        ridingPlatform: false,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    topVec.applyQuaternion(qSmall);
    expect(topVec.z).toBeLessThan(-0.05);

    // 2. 45° uphill ramp along -Z with 3D speed = 2.0 m/s: |omega| must match 2.0 / R (full 3D speed!)
    const stRamp = createBallRollingState();
    const qRamp = new THREE.Quaternion();
    const s2 = Math.SQRT1_2;
    const rampVel: [number, number, number] = [0, 2 * s2, -2 * s2];
    const rampN: [number, number, number] = [0, s2, s2];
    for (let i = 0; i <= 20; i++) {
      stepBallRollingQuaternion(
        stRamp,
        qRamp,
        {
          position: [0, (rampVel[1] * i) / 60, (rampVel[2] * i) / 60],
          velocity: rampVel,
          grounded: true,
          groundNormal: rampN,
          groundMaterial: 'fairway',
          atRest: false,
          ridingPlatform: false,
          dt: 1 / 60,
        },
        axis,
        tmpQ
      );
    }
    expect(stRamp.angularVelocity[0]).toBeCloseTo(-2.0 / BALL_RADIUS, 1);

    // 3. Airborne preserves angular velocity instead of zeroing or snapping
    const wxBeforeAir = stRamp.angularVelocity[0];
    stepBallRollingQuaternion(
      stRamp,
      qRamp,
      {
        position: [
          0,
          (rampVel[1] * 20) / 60 + 0.01,
          (rampVel[2] * 20) / 60 - 0.03,
        ],
        velocity: [0, 0.5, -2.0],
        grounded: false,
        atRest: false,
        ridingPlatform: false,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    expect(stRamp.angularVelocity[0]).toBeCloseTo(
      wxBeforeAir * Math.exp(-0.35 / 60),
      2
    );

    // 4. Ice glides with slower spin ramp-up than fairway
    const stIce = createBallRollingState();
    const stTurf = createBallRollingState();
    const qIce = new THREE.Quaternion();
    const qTurf = new THREE.Quaternion();
    for (let i = 0; i < 2; i++) {
      stepBallRollingQuaternion(
        stIce,
        qIce,
        {
          position: [0, BALL_RADIUS, -0.02 * i],
          velocity: [0, 0, -2.0],
          grounded: true,
          groundNormal: [0, 1, 0],
          groundMaterial: 'ice',
          atRest: false,
          ridingPlatform: false,
          dt: 1 / 60,
        },
        axis,
        tmpQ
      );
      stepBallRollingQuaternion(
        stTurf,
        qTurf,
        {
          position: [0, BALL_RADIUS, -0.02 * i],
          velocity: [0, 0, -2.0],
          grounded: true,
          groundNormal: [0, 1, 0],
          groundMaterial: 'fairway',
          atRest: false,
          ridingPlatform: false,
          dt: 1 / 60,
        },
        axis,
        tmpQ
      );
    }
    expect(Math.abs(stIce.angularVelocity[0])).toBeLessThan(
      Math.abs(stTurf.angularVelocity[0]) * 0.35
    );

    // 5. Riding a moving platform produces ZERO false rolling spin
    const stPlat = createBallRollingState();
    const qPlat = new THREE.Quaternion();
    stepBallRollingQuaternion(
      stPlat,
      qPlat,
      {
        position: [0, 1, 0],
        velocity: [2, 0, 0],
        grounded: true,
        atRest: true,
        ridingPlatform: true,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    stepBallRollingQuaternion(
      stPlat,
      qPlat,
      {
        position: [0.05, 1, 0],
        velocity: [2, 0, 0],
        grounded: true,
        atRest: true,
        ridingPlatform: true,
        dt: 1 / 60,
      },
      axis,
      tmpQ
    );
    expect(qPlat.equals(new THREE.Quaternion())).toBe(true);
  });

  test('renderBallSwatchCss generates valid CSS for all 5 patterns', () => {
    const patterns = ['solid', 'stripe', 'half', 'gradient', 'pentagons'] as const;
    for (const pattern of patterns) {
      const css = renderBallSwatchCss({
        color: '#ffffff',
        pattern,
        secondaryColor: '#ef4444',
      });
      expect(css.length).toBeGreaterThan(3);
    }
    expect(
      renderBallSwatchCss({
        color: '#ffffff',
        pattern: 'pentagons',
        secondaryColor: '#ef4444',
      })
    ).toContain('data:image/svg+xml');
  });
});
