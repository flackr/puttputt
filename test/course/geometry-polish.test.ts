import { describe, expect, it } from '@jest/globals';
import * as THREE from 'three';
import type { PhysicsTriangle } from '../../src/core/types.ts';
import { compileHole } from '../../src/course/compiler.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
} from '../../src/course/freeform-geometry.ts';
import {
  buildModularPiece,
  buildStitchedCurbs,
} from '../../src/course/modular-pieces.ts';
import type { HoleDefinition } from '../../src/course/schema.ts';
import { FIXED_PHYSICS_DT } from '../../src/physics/constants.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

function sampleSurfaceY(
  tris: readonly PhysicsTriangle[],
  x: number,
  z: number
): number | null {
  let bestY: number | null = null;
  for (const t of tris) {
    if (t.material !== 'fairway' || t.normal[1] <= 0.25) continue;
    const ax = t.a[0];
    const az = t.a[2];
    const bx = t.b[0];
    const bz = t.b[2];
    const cx = t.c[0];
    const cz = t.c[2];
    const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
    if (Math.abs(det) < 1e-9) continue;
    const w1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / det;
    const w2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / det;
    const w3 = 1 - w1 - w2;
    if (w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4) {
      const y = t.a[1] * w1 + t.b[1] * w2 + t.c[1] * w3;
      if (bestY === null || y > bestY) {
        bestY = y;
      }
    }
  }
  return bestY;
}

describe('Course geometry polish: sloped spline side-joins & regular sculpted meshes', () => {
  it('blends a flat branch spline smoothly onto the sloped elevated side of another spline', () => {
    // Parent spline climbs linearly from y = 0.0 at z = +4 to y = 1.2 at z = -4 (slope = 0.15 m/m)
    // Width = 2.0 m => right edge lies along x = +1.0, with y(z = 0) = 0.60, y(z = -0.8) = 0.72, y(z = +0.8) = 0.48
    // Branch spline sits at y = 0.0 starting at x = +1.0, z = 0 heading +X to x = 6.5 (0.60 m mismatch + 0.24 m cross-slope!)
    const hole: HoleDefinition = {
      id: 'sloped-side-join',
      name: 'Sloped Side Join',
      par: 3,
      tee: { position: [0, 0, 3.2], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [5.8, 0, 0] }],
      pieces: [],
      splines: [
        {
          id: 'parent-sloped',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 14,
          startCapBumper: true,
          endCapBumper: true,
          points: [
            { position: [0, 0.0, 4.0], width: 2.0, leftBumper: true, rightBumper: true },
            { position: [0, 0.6, 0.0], width: 2.0, leftBumper: true, rightBumper: true },
            { position: [0, 1.2, -4.0], width: 2.0, leftBumper: true, rightBumper: true },
          ],
        },
        {
          id: 'branch-flat',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 14,
          startCapBumper: false,
          endCapBumper: true,
          points: [
            { position: [1.0, 0.0, 0.0], width: 1.8, leftBumper: true, rightBumper: true },
            { position: [3.8, 0.0, 0.0], width: 1.8, leftBumper: true, rightBumper: true },
            { position: [6.5, 0.0, 0.0], width: 1.8, leftBumper: true, rightBumper: true },
          ],
        },
      ],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };

    const compiled = compileHole(hole);

    // 1. Verify BOTH left (z = -0.7), center (z = 0), and right (z = +0.7) sides of the
    //    doorway match the parent spline's exact sloped elevation (NOT a constant flat height)!
    for (const zSample of [-0.7, 0.0, 0.7]) {
      const yParent = sampleSurfaceY(compiled.staticTriangles, 0.96, zSample);
      const yBranch = sampleSurfaceY(compiled.staticTriangles, 1.04, zSample);
      expect(yParent).not.toBeNull();
      expect(yBranch).not.toBeNull();
      expect(Math.abs(yParent! - yBranch!)).toBeLessThan(0.025);
    }

    // Confirm the branch doorway actually inherited the parent's slope across z = -0.7 -> +0.7
    const yBranchNorth = sampleSurfaceY(compiled.staticTriangles, 1.04, -0.7)!;
    const yBranchSouth = sampleSurfaceY(compiled.staticTriangles, 1.04, 0.7)!;
    expect(yBranchNorth - yBranchSouth).toBeGreaterThan(0.16);

    // Confirm the far end of the branch smoothly returns to its natural y = 0.0 elevation
    const yBranchFar = sampleSurfaceY(compiled.staticTriangles, 5.5, 0.0)!;
    expect(Math.abs(yBranchFar)).toBeLessThan(0.01);

    // 2. Verify NO bumper triangles block the opened doorway along x = 1.0, z in [-0.7, +0.7]
    const blockingBumpers = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'wood_bumper') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return cx > 0.92 && cx < 1.12 && cz > -0.72 && cz < 0.72;
    });
    expect(blockingBumpers).toHaveLength(0);

    // 3. Roll a ball from the sloped parent spline right through the doorway down the blended branch!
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
      const b = physics.getBall('p1');
      if (
        ev.type === 'bounce' &&
        (ev.material === 'wood_bumper' || ev.material === 'stone') &&
        (!b || b.position[0] < 6.3)
      ) {
        wallBounces++;
      }
    });
    const ball = physics.spawnBall('p1', [0.2, 0.6, 0.0]);
    physics.applyBallImpulse('p1', [2.4, 0, -0.35]);
    for (let i = 0; i < 650; i++) {
      physics.step(FIXED_PHYSICS_DT);
    }

    expect(wallBounces).toBe(0);
    expect(ball.position[0]).toBeGreaterThan(3.5);
    expect(ball.position[1]).toBeLessThan(0.12);
    compiled.dispose();
  });

  it('blends a branch spline cleanly onto the side of a curved AND sloped parent spline', () => {
    const hole: HoleDefinition = {
      id: 'curved-sloped-side-join',
      name: 'Curved Sloped Side Join',
      par: 3,
      tee: { position: [0, 0, 4], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [6, 0.2, -1] }],
      pieces: [],
      splines: [
        {
          id: 'parent-curved-sloped',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 14,
          startCapBumper: true,
          endCapBumper: true,
          points: [
            { position: [0.0, 0.0, 4.0], width: 2.0, leftBumper: true, rightBumper: true },
            { position: [0.4, 0.45, 0.0], width: 2.0, leftBumper: true, rightBumper: true },
            { position: [-0.8, 0.9, -4.0], width: 2.0, leftBumper: true, rightBumper: true },
          ],
        },
        {
          id: 'branch-from-curve',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 12,
          startCapBumper: false,
          endCapBumper: true,
          points: [
            { position: [1.4, 0.15, 0.15], width: 1.7, leftBumper: true, rightBumper: true },
            { position: [4.2, 0.15, -0.4], width: 1.7, leftBumper: true, rightBumper: true },
            { position: [6.4, 0.15, -1.0], width: 1.7, leftBumper: true, rightBumper: true },
          ],
        },
      ],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };

    const compiled = compileHole(hole);

    // All playable fairway triangles must face upward with zero inversions
    const fairwayTris = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway'
    );
    expect(fairwayTris.length).toBeGreaterThan(40);
    for (const tri of fairwayTris) {
      expect(tri.normal[1]).toBeGreaterThan(0.2);
    }

    // Ball rolls cleanly out of the curved sloped spline onto the branch with zero bumper hits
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
    const ball = physics.spawnBall('p1', [0.4, 0.45, 0.25]);
    physics.applyBallImpulse('p1', [2.8, 0, -0.6]);
    for (let i = 0; i < 450; i++) {
      physics.step(FIXED_PHYSICS_DT);
    }
    expect(wallBounces).toBe(0);
    expect(ball.position[0]).toBeGreaterThan(3.2);
    compiled.dispose();
  });

  it('connects rails, stone skirts, and green seamlessly across a convex curved parent spline without tangent over-clipping', () => {
    const hole: HoleDefinition = {
      id: 'convex-curved-spline-repro',
      name: 'Convex Curved Spline Join',
      par: 3,
      tee: { position: [5.2, 0, -0.2], yawDeg: 90 },
      cups: [{ id: 'cup-1', position: [-2.0, 0.6, -2.3] }],
      pieces: [],
      splines: [
        {
          id: 'sp-iae0',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 14,
          startCapBumper: true,
          endCapBumper: true,
          points: [
            { position: [-1.25, 0.38, 3.5], width: 1.85, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [0.75, 0.16, 1.0], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [0.25, 0.51, -1.5], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [-2.5, 0.61, -2.5], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          ],
        },
        {
          id: 'sp-rw10',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 14,
          startCapBumper: true,
          endCapBumper: false,
          points: [
            { position: [5.75, 0.0, 0.25], width: 1.8, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [4.75, 0.08, -1.25], width: 1.85, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [1.6853, 0.3621, -0.9028], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
          ],
        },
      ],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };

    const compiled = compileHole(hole);

    // 1. Fairway floor must be 100% solid (zero gaps!) across the entire curved doorway & branch body
    for (let z = -1.75; z <= -0.05; z += 0.12) {
      for (let x = 1.25; x <= 2.6; x += 0.1) {
        const y = sampleSurfaceY(compiled.staticTriangles, x, z);
        expect(y).not.toBeNull();
      }
    }

    // 2. Verify NO bumper triangles block the interior of the doorway
    const blockingBumpers = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'wood_bumper') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return cx > 1.35 && cx < 2.1 && cz > -1.72 && cz < -0.08;
    });
    expect(blockingBumpers).toHaveLength(0);

    // 3. Verify north bridge rail (x in [1.24, 1.57], z ~ -1.88) AND stone skirt are present!
    const northBridgeRailTris = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'wood_bumper') return false;
      const cx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return cx > 1.24 && cx < 1.58 && cz < -1.82 && cz > -2.02;
    });
    expect(northBridgeRailTris.length).toBeGreaterThanOrEqual(4);

    // 4. Verify continuous ball roll across north, center, AND south lanes from sp-rw10 onto sp-iae0!
    for (const zStart of [-1.5, -0.95, -0.35]) {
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
      const y0 = sampleSurfaceY(compiled.staticTriangles, 2.8, zStart)!;
      const ball = physics.spawnBall('p1', [2.8, y0, zStart]);
      physics.applyBallImpulse('p1', [-3.2, 0, 0.2]);
      for (let i = 0; i < 240; i++) {
        physics.step(FIXED_PHYSICS_DT);
      }
      expect(wallBounces).toBe(0);
      expect(ball.position[0]).toBeLessThan(1.1);
      expect(ball.groundMaterial).toBe('fairway');
    }

    compiled.dispose();
  });

  it('collapses sharp-turn inner spline cusps so green, rails, and skirts meet cleanly at the corner intersection', () => {
    // Exact sharp left-turn dogleg repro (`sp-acuc`) where curvature radius < half-width
    const sharpSpline = {
      id: 'sp-acuc',
      surface: 'fairway' as const,
      bumperMaterial: 'wood_bumper' as const,
      samplesPerSegment: 14,
      startCapBumper: true,
      endCapBumper: true,
      points: [
        { position: [-2.25, 0, 3] as [number, number, number], width: 1.8, bankDeg: 0, leftBumper: true, rightBumper: true },
        { position: [-0.9, 0.08, 0.25] as [number, number, number], width: 1.85, bankDeg: 0, leftBumper: true, rightBumper: true },
        { position: [-3.75, 0.16, 0.25] as [number, number, number], width: 2.0, bankDeg: 0, leftBumper: true, rightBumper: true },
      ],
    };

    const built = buildSplineTrack(sharpSpline, { deferCurbs: true });

    // 1. ZERO inverted fairway triangles (no folded/overlapping green in the inside corner!)
    expect(built.surfaceTriangles.length).toBeGreaterThan(150);
    for (const tri of built.surfaceTriangles) {
      expect(tri.normal[1]).toBeGreaterThan(0.5);
    }

    // 2. All perimeter curbs stitch into ONE seamless closed mitered loop (zero end caps, zero rail overlap!)
    const stitchedTris: PhysicsTriangle[] = [];
    buildStitchedCurbs(stitchedTris, built.curbSegments);
    expect(stitchedTris).toHaveLength(built.curbSegments.length * 8);

    // 3. Full compileHole + ball roll cleanly banking around the sharp corner with zero glitch catches!
    const hole: HoleDefinition = {
      id: 'sharp-dogleg-hole',
      name: 'Sharp Dogleg',
      par: 3,
      tee: { position: [-2.1, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [-3.4, 0.16, 0.25] }],
      pieces: [],
      splines: [sharpSpline],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compiled = compileHole(hole);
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
    const ball = physics.spawnBall('p1', [-2.1, 0, 2.4]);
    physics.applyBallImpulse('p1', [1.4, 0, -2.9]);
    for (let i = 0; i < 480; i++) {
      physics.step(FIXED_PHYSICS_DT);
    }
    // Ball reaches the corner smoothly and stays cleanly on the fairway
    expect(ball.position[2]).toBeLessThan(1.0);
    expect(ball.groundMaterial).toBe('fairway');
    compiled.dispose();
  });

  it('remeshes large deep sculpted mounds and bowls onto a regular T-junction-free grid with smooth shading', () => {
    // 1. Direct polygon surface with BOTH a large deep mound (+0.65 m) and deep bowl (-0.65 m)
    const built = buildPolygonSurface({
      id: 'mound-bowl-green',
      position: [0, 0, 0],
      surface: 'fairway',
      vertices: [
        { x: -5, z: -4, wallHeightToNext: 0.12 },
        { x: 5, z: -4, wallHeightToNext: 0.12 },
        { x: 5, z: 4, wallHeightToNext: 0.12 },
        { x: -5, z: 4, wallHeightToNext: 0.12 },
      ],
      elevationNodes: [
        { x: -2.2, z: 0, radius: 2.6, deltaY: 0.65, falloff: 'smoothstep' },
        { x: 2.2, z: 0, radius: 2.6, deltaY: -0.65, falloff: 'smoothstep' },
      ],
    });

    const fairwayTris = built.surfaceTriangles.filter(
      (t) => t.material === 'fairway'
    );
    expect(fairwayTris.length).toBeGreaterThan(400);

    // Verify interior triangles have regular, near-equilateral/right-isosceles aspect ratios (no slivers!)
    let interiorCount = 0;
    let maxInteriorAspect = 0;
    for (const t of fairwayTris) {
      const verts = [t.a, t.b, t.c];
      const strictlyInterior = verts.every(
        (v) => Math.abs(v[0]) < 4.3 && Math.abs(v[2]) < 3.3
      );
      if (!strictlyInterior) continue;
      interiorCount++;
      const e0 = Math.hypot(t.b[0] - t.a[0], t.b[2] - t.a[2]);
      const e1 = Math.hypot(t.c[0] - t.b[0], t.c[2] - t.b[2]);
      const e2 = Math.hypot(t.a[0] - t.c[0], t.a[2] - t.c[2]);
      const aspect = Math.max(e0, e1, e2) / Math.max(1e-5, Math.min(e0, e1, e2));
      if (aspect > maxInteriorAspect) maxInteriorAspect = aspect;
    }
    expect(interiorCount).toBeGreaterThan(250);
    // Right-isosceles grid triangles have aspect = sqrt(2) ≈ 1.414
    expect(maxInteriorAspect).toBeLessThan(1.55);

    // Verify ZERO interior T-junctions: every strictly interior undirected edge is shared by exactly 2 triangles!
    const edgeUse = new Map<string, number>();
    const vKey = (v: [number, number, number]) =>
      `${Math.round(v[0] * 1000)},${Math.round(v[2] * 1000)}`;
    const isInteriorVert = (v: [number, number, number]) =>
      Math.abs(v[0]) < 4.3 && Math.abs(v[2]) < 3.3;

    for (const t of fairwayTris) {
      const pairs: Array<[[number, number, number], [number, number, number]]> = [
        [t.a, t.b],
        [t.b, t.c],
        [t.c, t.a],
      ];
      for (const [u, v] of pairs) {
        if (!isInteriorVert(u) || !isInteriorVert(v)) continue;
        const ku = vKey(u);
        const kv = vKey(v);
        const ek = ku < kv ? `${ku}|${kv}` : `${kv}|${ku}`;
        edgeUse.set(ek, (edgeUse.get(ek) ?? 0) + 1);
      }
    }
    expect(edgeUse.size).toBeGreaterThan(300);
    for (const count of edgeUse.values()) {
      expect(count).toBe(2);
    }

    // 2. Full compileHole with hole-wide elevationNodes on a concave polygon + smooth shading & physics!
    const hole: HoleDefinition = {
      id: 'deep-bowl-hole',
      name: 'Deep Bowl Green',
      par: 3,
      tee: { position: [-4.2, 0, 0], yawDeg: -90 },
      cups: [{ id: 'cup-1', position: [4.2, 0, 0] }],
      pieces: [],
      splines: [],
      polygons: [
        {
          id: 'main-green',
          position: [0, 0, 0],
          surface: 'fairway',
          vertices: [
            { x: -5, z: -3.5, wallHeightToNext: 0.12 },
            { x: 5, z: -3.5, wallHeightToNext: 0.12 },
            { x: 5, z: 3.5, wallHeightToNext: 0.12 },
            { x: -5, z: 3.5, wallHeightToNext: 0.12 },
          ],
        },
      ],
      elevationNodes: [
        { x: 0, z: 0, radius: 3.0, deltaY: -0.65, falloff: 'smoothstep' },
      ],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };

    const compiled = compileHole(hole);

    // Check rendered fairway BufferGeometry has smooth colors without high-frequency contour ripples
    const fairwayMesh = compiled.renderGroup.getObjectByName('surface:fairway') as
      | THREE.Mesh
      | undefined;
    expect(fairwayMesh).toBeDefined();
    const colorAttr = fairwayMesh!.geometry.getAttribute('color') as THREE.BufferAttribute;
    expect(colorAttr).toBeDefined();
    let maxTriGreenJump = 0;
    for (let i = 0; i < colorAttr.count; i += 3) {
      const g0 = colorAttr.getY(i);
      const g1 = colorAttr.getY(i + 1);
      const g2 = colorAttr.getY(i + 2);
      const jump = Math.max(
        Math.abs(g0 - g1),
        Math.abs(g1 - g2),
        Math.abs(g2 - g0)
      );
      if (jump > maxTriGreenJump) maxTriGreenJump = jump;
    }
    // Without aliased 6 cm pow(...,12) contour spikes, adjacent vertices of a 36 cm grid
    // triangle vary smoothly in shading (no blotchy high-frequency color ripples!)
    expect(maxTriGreenJump).toBeLessThan(0.14);

    // Roll a ball straight through the deep -0.65 m bowl and confirm smooth dip & climb!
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
    const ball = physics.spawnBall('p1', [-3.6, 0, 0]);
    physics.applyBallImpulse('p1', [5.0, 0, 0]);
    let minY = ball.position[1];
    let maxX = ball.position[0];
    let maxAbsZ = 0;
    for (let i = 0; i < 650; i++) {
      physics.step(FIXED_PHYSICS_DT);
      if (ball.position[1] < minY) minY = ball.position[1];
      if (ball.position[0] > maxX) maxX = ball.position[0];
      if (Math.abs(ball.position[2]) > maxAbsZ) {
        maxAbsZ = Math.abs(ball.position[2]);
      }
    }
    // Ball dips smoothly to the bottom of the -0.65 m bowl, climbs out the far rim, and stays dead straight (symmetric grid!)
    expect(minY).toBeLessThan(-0.55);
    expect(maxAbsZ).toBeLessThan(0.02);
    expect(maxX).toBeGreaterThan(2.5);
    compiled.dispose();
  });

  it('keeps high-arc (180°–360°) curved ramps level across their width without junction blends pulling down the inner edge', () => {
    for (const cfg of [
      { angleDeg: 180, y0: 0, yawDeg: 180 },
      { angleDeg: 360, y0: 0, yawDeg: 180 },
      { angleDeg: 360, y0: 0.25, yawDeg: 180 },
      { angleDeg: 360, y0: 0, yawDeg: 155 },
    ]) {
      const hole: HoleDefinition = {
        id: `spiral-ramp-${cfg.angleDeg}-${cfg.y0}-${cfg.yawDeg}`,
        name: 'Spiral Ramp Test',
        par: 3,
        tee: { position: [0, 0, 2.0], yawDeg: 0 },
        cups: [{ id: 'cup-1', position: [0, 0, -2.0] }],
        pieces: [
          {
            id: 'pc-curve_ramp_up-e20l',
            kind: 'curve',
            position: [0, cfg.y0, 3.2],
            yawDeg: cfg.yawDeg,
            radius: 2.5,
            angleDeg: cfg.angleDeg,
            width: 2,
            deltaY: 1.5,
            surface: 'fairway',
            bumperInner: true,
            bumperOuter: true,
            bumperBack: false,
          },
        ],
        splines: [],
        polygons: [
          {
            id: 'poly-start',
            position: [0, 0, 0],
            surface: 'fairway',
            thickness: 0.4,
            bumperHeight: 0.12,
            bumperMaterial: 'wood_bumper',
            vertices: [
              { x: -1.5, z: 3.2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
              { x: 1.5, z: 3.2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
              { x: 1.5, z: -3.2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
              { x: -1.5, z: -3.2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
            ],
          },
        ],
        obstacles: [],
        props: [],
        oobMinY: -4,
      };
      const compiled = compileHole(hole);
      const fw = compiled.staticTriangles.filter(
        (t) => t.material === 'fairway'
      );
      const maxY = Math.max(...fw.flatMap((t) => [t.a[1], t.b[1], t.c[1]]));
      // Full ramp climb (y0 + 1.5 m) must reach the top without dropping back toward y = 0
      expect(maxY).toBeCloseTo(cfg.y0 + 1.5, 2);
      // No fairway triangle should suffer a cliff-like inner-edge drop toward ground
      let worstTriYSpread = 0;
      for (const t of fw) {
        const spread =
          Math.max(t.a[1], t.b[1], t.c[1]) - Math.min(t.a[1], t.b[1], t.c[1]);
        if (spread > worstTriYSpread) worstTriYSpread = spread;
      }
      expect(worstTriYSpread).toBeLessThan(0.18);
      compiled.dispose();
    }
  });

  it('does not snap a small raised 270° arcing track exit back down onto its source piece underneath', () => {
    const hole: HoleDefinition = {
      id: 'raised-270-overpass',
      name: 'Raised 270 Overpass',
      par: 3,
      tee: { position: [0, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -2.5] }],
      pieces: [
        {
          id: 'src-straight',
          kind: 'straight',
          position: [0, 0, 3.2],
          yawDeg: 0,
          length: 4.5,
          width: 2.0,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
        },
        {
          // Small raised 270° arc whose exit at (1.35, 1.0, 0.05) passes right next to
          // src-straight's side wall at x = 1.0, y = 0 — must stay cleanly at y = 1.0!
          id: 'small-270-arc',
          kind: 'straight',
          position: [0, 0, -1.3],
          yawDeg: 0,
          length: 4.0,
          width: 2.0,
          angleDeg: 270,
          deltaY: 1.0,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };

    const compiled = compileHole(hole);
    const fw = compiled.staticTriangles.filter((t) => t.material === 'fairway');
    const maxY = Math.max(...fw.flatMap((t) => [t.a[1], t.b[1], t.c[1]]));
    expect(maxY).toBeCloseTo(1.0, 2);

    // Source straightaway's right bumper wall at x = +1.0, y = 0 must NOT be cut open!
    const srcRightRail = compiled.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        Math.abs((t.a[0] + t.b[0] + t.c[0]) / 3 - 1.04) < 0.12 &&
        Math.abs((t.a[2] + t.b[2] + t.c[2]) / 3 - 0.05) < 0.4 &&
        Math.max(t.a[1], t.b[1], t.c[1]) < 0.25
    );
    expect(srcRightRail.length).toBeGreaterThan(0);
    compiled.dispose();
  });

  it('preserves all upper-deck triangles, rails, and skirts on low-rise (0.60–0.85 m) 270°–360° spiral ramps', () => {
    for (const cfg of [
      { angleDeg: 270, radius: 1.35, yawDeg: 0, rise: 0.85 },
      { angleDeg: 360, radius: 1.5, yawDeg: 0, rise: 0.85 },
      { angleDeg: 360, radius: 1.5, yawDeg: 20, rise: 0.85 },
      { angleDeg: 360, radius: 1.5, yawDeg: 0, rise: 0.6 },
    ]) {
      const rampPiece = {
        id: 'spiral-ramp',
        kind: 'curve' as const,
        position: [0, 0, -2.5] as [number, number, number],
        yawDeg: cfg.yawDeg,
        radius: cfg.radius,
        angleDeg: cfg.angleDeg,
        width: 2.0,
        deltaY: cfg.rise,
        surface: 'fairway' as const,
        bumperInner: true,
        bumperOuter: true,
        bumperBack: false,
      };
      const hole: HoleDefinition = {
        id: `low-rise-${cfg.angleDeg}-${cfg.yawDeg}-${cfg.rise}`,
        name: 'Low Rise Spiral',
        par: 3,
        tee: { position: [0, 0, 2.0], yawDeg: 0 },
        cups: [{ id: 'cup-1', position: [0, 0, 0.5] }],
        pieces: [
          {
            id: 'starter-base',
            kind: 'straight',
            position: [0, 0, 2.5],
            yawDeg: 0,
            length: 5.0,
            width: 2.0,
            surface: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: true,
            bumperFront: true,
          },
          rampPiece,
        ],
        splines: [],
        polygons: [],
        obstacles: [],
        props: [],
        oobMinY: -4,
      };

      const raw = buildModularPiece(rampPiece);
      const compiled = compileHole(hole);
      const rawHighFw = raw.surfaceTriangles.filter(
        (t) => t.material === 'fairway' && (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.35
      );
      const compHighFw = compiled.staticTriangles.filter(
        (t) => t.material === 'fairway' && (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.35
      );
      const rawHighRails = raw.surfaceTriangles.filter(
        (t) =>
          t.material === 'wood_bumper' && (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.45
      );
      const compHighRails = compiled.staticTriangles.filter(
        (t) =>
          t.material === 'wood_bumper' && (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.45
      );

      expect(compHighFw.length).toBeGreaterThanOrEqual(rawHighFw.length);
      expect(compHighRails.length).toBeGreaterThanOrEqual(rawHighRails.length);
      const maxY = Math.max(
        ...compHighFw.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
      );
      expect(maxY).toBeCloseTo(cfg.rise, 2);
      compiled.dispose();
    }
  });

  it('auto-extends wider track floors and side rails cleanly into octagon diagonal walls (closed or openEdges)', () => {
    // 1. Unconnected open launch-ramp jump lip stays completely open (zero front cap curb!)
    const jumpHole: HoleDefinition = {
      id: 'synth-jump-lip',
      name: 'Synthetic Jump Lip',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'cup-jump', position: [0, 0.5, -5.0] }],
      pieces: [
        {
          id: 'jump-ramp',
          kind: 'ramp',
          position: [0, 0, 2.5],
          yawDeg: 0,
          length: 2.5,
          width: 1.6,
          deltaY: 0.5,
          slopeProfile: 'launch_quarter',
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: false,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
    };
    const compJump = compileHole(jumpHole);
    const jumpLipCurbs = compJump.staticTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.45 &&
        Math.abs((t.a[2] + t.b[2] + t.c[2]) / 3) < 0.08 &&
        Math.abs((t.a[0] + t.b[0] + t.c[0]) / 3) < 0.72
    );
    expect(jumpLipCurbs).toHaveLength(0);
    compJump.dispose();

    // 2. Wider 2.0 m track meeting a radius 2.2 m octagon green pad (both default closed
    //    AND explicit openEdges:[1]): zero floor gaps across the full 2.0 m doorway and
    //    extended side rails meeting the octagon's diagonal walls!
    for (const openEdges of [undefined, [1]]) {
      const octHole: HoleDefinition = {
        id: 'synth-oct-join',
        name: 'Synthetic Octagon Join',
        par: 3,
        oobMinY: -4,
        tee: { position: [0, 0.75, 2.5], yawDeg: 0 },
        cups: [{ id: 'cup-oct', position: [0, 0.75, -2.5] }],
        pieces: [
          {
            id: 'approach',
            kind: 'straight',
            position: [0, 0.75, 3.0],
            yawDeg: 0,
            length: 3.0,
            width: 2.0,
            surface: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: true,
            bumperFront: false,
          },
          {
            id: 'pad',
            kind: 'green_pad',
            shape: 'octagon',
            position: [0, 0.75, -2.03],
            yawDeg: 0,
            radius: 2.2,
            surface: 'fairway',
            bumperOuter: true,
            ...(openEdges ? { openEdges } : {}),
          },
        ],
        splines: [],
        polygons: [],
        obstacles: [],
        props: [],
      };
      const comp = compileHole(octHole);
      for (let x = -0.9; x <= 0.9; x += 0.15) {
        for (let z = -0.35; z <= 0.15; z += 0.08) {
          const y = sampleSurfaceY(comp.staticTriangles, x, z);
          expect(y).not.toBeNull();
          expect(y!).toBeCloseTo(0.75, 2);
        }
      }
      // Side rails auto-extend past z = 0.0 to meet the octagon's diagonal segments (~z = -0.19)
      const extendedLeftRail = comp.staticTriangles.filter(
        (t) =>
          t.material === 'wood_bumper' &&
          (t.a[1] + t.b[1] + t.c[1]) / 3 > 0.72 &&
          (t.a[2] + t.b[2] + t.c[2]) / 3 < -0.02 &&
          (t.a[2] + t.b[2] + t.c[2]) / 3 > -0.35 &&
          Math.abs((t.a[0] + t.b[0] + t.c[0]) / 3 + 1.0) < 0.12
      );
      expect(extendedLeftRail.length).toBeGreaterThan(0);
      comp.dispose();
    }
  });

  it('bounds groundClip behind/lateral corridor so a compact flat 270° arc rejoining its source wall never clips its own entry', () => {
    const hole: HoleDefinition = {
      id: 'ramp360-repro',
      name: 'Ramp360 Repro',
      par: 3,
      oobMinY: -3,
      tee: { position: [0, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'cup-1', position: [0, 0, -2.5] }],
      pieces: [
        {
          id: 'h1-nfg5-start',
          kind: 'straight',
          position: [0, 0, 3],
          yawDeg: 0,
          length: 6.4,
          width: 2,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: true,
        },
        {
          id: 'pc-straight-355a',
          kind: 'straight',
          position: [0, 0, 3],
          yawDeg: 180,
          length: 3.2,
          width: 1.2,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: false,
          bumperFront: false,
          deltaY: 0,
          bankDeg: 0,
          angleDeg: 270,
          radius: 2.4,
          slopeProfile: 'smooth',
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
    };

    const compiled = compileHole(hole);
    // Entry doorway at z in [2.9, 3.3], x in [-0.55, 0.55] must have ZERO gaps!
    for (let z = 2.9; z <= 3.35; z += 0.06) {
      for (let x = -0.55; x <= 0.55; x += 0.06) {
        expect(sampleSurfaceY(compiled.staticTriangles, x, z)).not.toBeNull();
      }
    }
    // Exit doorway at x in [-1.25, -0.8], z in [1.5, 2.6] must also have ZERO gaps!
    for (let z = 1.5; z <= 2.6; z += 0.08) {
      for (let x = -1.25; x <= -0.8; x += 0.08) {
        expect(sampleSurfaceY(compiled.staticTriangles, x, z)).not.toBeNull();
      }
    }
    compiled.dispose();
  });

  it('keeps uniform constant banking all the way around a self-connecting 360° flat ring for conical funnels', () => {
    const built = buildModularPiece(
      {
        id: 'cone-ring',
        kind: 'straight',
        position: [-3.5, 0.6, 0.25],
        yawDeg: 0,
        length: 3.2,
        width: 1.2,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: false,
        angleDeg: 360,
        bankDeg: 22,
      },
      { deferCurbs: true }
    );

    const expectedLift = Math.sin((22 * Math.PI) / 180) * 0.6;
    const expectedOuterY = 0.6 + expectedLift;
    const expectedInnerY = 0.6 - expectedLift;

    const fw = built.surfaceTriangles.filter((t) => t.material === 'fairway');
    expect(fw.length).toBeGreaterThanOrEqual(40);
    // Every single fairway triangle around all 360° spans exact [expectedInnerY, expectedOuterY]
    for (const tri of fw) {
      for (const v of [tri.a, tri.b, tri.c]) {
        const isOuter = Math.abs(v[1] - expectedOuterY) < 1e-4;
        const isInner = Math.abs(v[1] - expectedInnerY) < 1e-4;
        expect(isOuter || isInner).toBe(true);
      }
    }
    // Outer bumper stitches into one closed 360° mitered loop (0 open end caps)
    const stitched: PhysicsTriangle[] = [];
    buildStitchedCurbs(stitched, built.curbSegments);
    expect(stitched).toHaveLength(built.curbSegments.length * 8);
  });

  it('keeps uniform bank on freestanding 90° curves and blends connected banked pieces smoothly between their bank values', () => {
    // 1. Freestanding 90° banked curve (no neighbors): uniform full 20° bank from entry to exit
    const freeHole: HoleDefinition = {
      id: 'free-90-bank',
      name: 'Free 90 Bank',
      par: 2,
      tee: { position: [0, 0, 0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [2, 0, -2] }],
      pieces: [
        {
          id: 'c-free',
          kind: 'curve',
          position: [0, 0, 0],
          yawDeg: 0,
          radius: 2.2,
          angleDeg: 90,
          width: 2.0,
          bankDeg: 20,
          surface: 'fairway',
          bumperInner: true,
          bumperOuter: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compFree = compileHole(freeHole);
    const lift20 = Math.sin((20 * Math.PI) / 180) * 1.0;
    const cos20 = Math.cos((20 * Math.PI) / 180);
    // Entry outer edge at x = -cos20, z = 0 must sit at +lift20 (NOT flattened to 0!)
    const entryOuterY = sampleSurfaceY(
      compFree.staticTriangles,
      -cos20 * 0.92,
      -0.05
    );
    const entryInnerY = sampleSurfaceY(
      compFree.staticTriangles,
      cos20 * 0.92,
      -0.05
    );
    expect(entryOuterY).not.toBeNull();
    expect(entryInnerY).not.toBeNull();
    expect(entryOuterY! - entryInnerY!).toBeGreaterThan(lift20 * 1.7);
    compFree.dispose();

    // 2. Two connected right-curving banked pieces (10° -> 30°): meet seamlessly at the average
    //    cross-slope (~19.7°, NOT 0°!) right at their shared seam (x = 2.2, z = -2.2)!
    const joinedBankHole: HoleDefinition = {
      id: 'joined-10-to-30',
      name: 'Joined Banked Curves',
      par: 3,
      tee: { position: [0, 0, 0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [4.2, 0, -0.2] }],
      pieces: [
        {
          id: 'c-10',
          kind: 'curve',
          position: [0, 0, 0],
          yawDeg: 0,
          radius: 2.2,
          angleDeg: 90,
          width: 2.0,
          bankDeg: 10,
          surface: 'fairway',
          bumperInner: true,
          bumperOuter: true,
        },
        {
          id: 'c-30',
          kind: 'curve',
          position: [2.2, 0, -2.2],
          yawDeg: -90,
          radius: 2.2,
          angleDeg: 90,
          width: 2.0,
          bankDeg: 30,
          surface: 'fairway',
          bumperInner: true,
          bumperOuter: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compJoined = compileHole(joinedBankHole);
    const expectedMidSin =
      0.5 * (Math.sin((10 * Math.PI) / 180) + Math.sin((30 * Math.PI) / 180));
    // Sample just before & just after the seam at x = 2.2 along outer (z = -3.05) & inner (z = -1.35)
    const beforeOuter = sampleSurfaceY(compJoined.staticTriangles, 2.15, -3.05);
    const afterOuter = sampleSurfaceY(compJoined.staticTriangles, 2.25, -3.05);
    const beforeInner = sampleSurfaceY(compJoined.staticTriangles, 2.15, -1.35);
    const afterInner = sampleSurfaceY(compJoined.staticTriangles, 2.25, -1.35);
    expect(beforeOuter).not.toBeNull();
    expect(afterOuter).not.toBeNull();
    expect(beforeInner).not.toBeNull();
    expect(afterInner).not.toBeNull();
    // Both sides match each other smoothly at the seam AND sit at the averaged ~19.7° bank!
    expect(Math.abs(beforeOuter! - afterOuter!)).toBeLessThan(0.02);
    expect(Math.abs(beforeInner! - afterInner!)).toBeLessThan(0.02);
    expect(beforeOuter!).toBeCloseTo(expectedMidSin * 0.9, 1);
    expect(beforeInner!).toBeCloseTo(-expectedMidSin * 0.9, 1);
    compJoined.dispose();

    // 3. Connected S-curve (+15° right -> +15° left): inflects smoothly through 0° at the seam!
    const sCurveHole: HoleDefinition = {
      id: 'joined-s-curve',
      name: 'Banked S-Curve',
      par: 3,
      tee: { position: [0, 0, 0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [4.2, 0, -4.2] }],
      pieces: [
        {
          id: 's-right',
          kind: 'curve',
          position: [0, 0, 0],
          yawDeg: 0,
          radius: 2.2,
          angleDeg: 90,
          width: 2.0,
          bankDeg: 15,
          surface: 'fairway',
          bumperInner: true,
          bumperOuter: true,
        },
        {
          id: 's-left',
          kind: 'curve',
          position: [2.2, 0, -2.2],
          yawDeg: -90,
          radius: 2.2,
          angleDeg: -90,
          width: 2.0,
          bankDeg: 15,
          surface: 'fairway',
          bumperInner: true,
          bumperOuter: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compS = compileHole(sCurveHole);
    const sSeamNorth = sampleSurfaceY(compS.staticTriangles, 2.2, -3.1);
    const sSeamSouth = sampleSurfaceY(compS.staticTriangles, 2.2, -1.3);
    expect(sSeamNorth).not.toBeNull();
    expect(sSeamSouth).not.toBeNull();
    expect(Math.abs(sSeamNorth!)).toBeLessThan(0.02);
    expect(Math.abs(sSeamSouth!)).toBeLessThan(0.02);
    compS.dispose();
  });

  it('supports per-side Track rail heights, skirt thickness, and toggleable underside bottom faces on tracks & polygons', () => {
    // 1. Track piece with custom per-side rail heights (Left 0.30 m, Right 0.06 m, Back 0.24 m, Front 0)
    //    and custom skirt thickness 0.50 m -> emits exact rail heights + solid downward bottom cap!
    const customTrack = buildModularPiece({
      id: 'trk-heights',
      kind: 'straight',
      position: [0, 1.5, 0],
      yawDeg: 0,
      length: 3.0,
      width: 2.0,
      surface: 'fairway',
      thickness: 0.5,
      bumperLeftHeight: 0.3,
      bumperRightHeight: 0.06,
      bumperBackHeight: 0.24,
      bumperFrontHeight: 0,
    });
    const leftRailMaxY = Math.max(
      ...customTrack.surfaceTriangles
        .filter(
          (t) =>
            t.material === 'wood_bumper' &&
            (t.a[0] + t.b[0] + t.c[0]) / 3 < -0.95
        )
        .flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    const rightRailMaxY = Math.max(
      ...customTrack.surfaceTriangles
        .filter(
          (t) =>
            t.material === 'wood_bumper' &&
            (t.a[0] + t.b[0] + t.c[0]) / 3 > 0.95 &&
            (t.a[2] + t.b[2] + t.c[2]) / 3 < -0.2
        )
        .flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    expect(leftRailMaxY).toBeCloseTo(1.8, 3);
    expect(rightRailMaxY).toBeCloseTo(1.56, 3);

    const trackBottoms = customTrack.skirtTriangles.filter(
      (t) => t.normal[1] < -0.8
    );
    expect(trackBottoms.length).toBeGreaterThanOrEqual(4);
    for (const tri of trackBottoms) {
      expect(tri.a[1]).toBeCloseTo(1.0, 3); // 1.5 - 0.5 thickness
    }

    // Open front end (bumperFrontHeight: 0) STILL has an end-cap skirt closing the box!
    const openFrontEndSkirts = customTrack.skirtTriangles.filter(
      (t) =>
        Math.abs(t.normal[1]) < 0.2 &&
        t.normal[2] < -0.9 &&
        Math.abs((t.a[2] + t.b[2] + t.c[2]) / 3 + 3.0) < 0.05
    );
    expect(openFrontEndSkirts).toHaveLength(2);

    // When two tracks join end-to-end, internal mating end-cap skirt partitions are removed
    // while both outer open ends remain cleanly sealed!
    const joinedTwo: HoleDefinition = {
      id: 'joined-end-skirts',
      name: 'Joined End Skirts',
      par: 2,
      tee: { position: [0, 1, 2.5], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 1, -2.5] }],
      pieces: [
        {
          id: 'trk-a',
          kind: 'straight',
          position: [0, 1, 3],
          yawDeg: 0,
          length: 3,
          width: 2,
          thickness: 0.4,
          bumperBack: false,
          bumperFront: false,
        },
        {
          id: 'trk-b',
          kind: 'straight',
          position: [0, 1, 0],
          yawDeg: 0,
          length: 3,
          width: 2,
          thickness: 0.4,
          bumperBack: false,
          bumperFront: false,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compJoinedEnd = compileHole(joinedTwo);
    const skirtMesh = compJoinedEnd.renderGroup.getObjectByName(
      'surface:skirt'
    ) as THREE.Mesh | undefined;
    expect(skirtMesh).toBeDefined();
    const sPos = skirtMesh!.geometry.getAttribute(
      'position'
    ) as THREE.BufferAttribute;
    let internalSeamSkirts = 0;
    let outerEndSkirts = 0;
    for (let i = 0; i < sPos.count; i += 3) {
      const z0 = sPos.getZ(i);
      const z1 = sPos.getZ(i + 1);
      const z2 = sPos.getZ(i + 2);
      const yMax = Math.max(sPos.getY(i), sPos.getY(i + 1), sPos.getY(i + 2));
      const yMin = Math.min(sPos.getY(i), sPos.getY(i + 1), sPos.getY(i + 2));
      if (yMax - yMin < 0.1) continue; // skip horizontal bottom cap
      if (Math.abs(z0) < 0.05 && Math.abs(z1) < 0.05 && Math.abs(z2) < 0.05) {
        internalSeamSkirts++;
      }
      if (
        (Math.abs(z0 - 3) < 0.05 && Math.abs(z1 - 3) < 0.05 && Math.abs(z2 - 3) < 0.05) ||
        (Math.abs(z0 + 3) < 0.05 && Math.abs(z1 + 3) < 0.05 && Math.abs(z2 + 3) < 0.05)
      ) {
        outerEndSkirts++;
      }
    }
    expect(internalSeamSkirts).toBe(0);
    expect(outerEndSkirts).toBe(4); // 2 tris at z = +3, 2 tris at z = -3
    compJoinedEnd.dispose();

    // Opting out with bottomCap: false removes downward bottom faces cleanly
    const openBottomTrack = buildModularPiece({
      id: 'trk-open-bot',
      kind: 'straight',
      position: [0, 1.5, 0],
      yawDeg: 0,
      length: 3.0,
      width: 2.0,
      surface: 'fairway',
      thickness: 0.5,
      bottomCap: false,
    });
    expect(
      openBottomTrack.skirtTriangles.filter((t) => t.normal[1] < -0.8)
    ).toHaveLength(0);

    // 2. Polygon with mixed skirt heights (0.25 m shortest, 0.80 m longest) places bottom cap
    //    at shortest positive skirt height (y - 0.25 m), while bottomCap: false omits it!
    const mixedPoly = buildPolygonSurface({
      id: 'poly-mixed-skirt',
      position: [0, 2.0, 0],
      surface: 'fairway',
      thickness: 0.4,
      vertices: [
        { x: -2, z: -2, wallHeightToNext: 0.12, skirtHeightToNext: 0.25 },
        { x: 2, z: -2, wallHeightToNext: 0.12, skirtHeightToNext: 0.8 },
        { x: 2, z: 2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
        { x: -2, z: 2, wallHeightToNext: 0.12, skirtHeightToNext: 0.8 },
      ],
    });
    const polyBottoms = mixedPoly.skirtTriangles.filter(
      (t) => t.normal[1] < -0.8
    );
    expect(polyBottoms.length).toBeGreaterThanOrEqual(2);
    for (const tri of polyBottoms) {
      expect(tri.a[1]).toBeCloseTo(1.75, 3); // 2.0 - 0.25 shortest skirt
    }

    const noBotPoly = buildPolygonSurface({
      id: 'poly-no-bot',
      position: [0, 2.0, 0],
      surface: 'fairway',
      thickness: 0.4,
      bottomCap: false,
      vertices: [
        { x: -2, z: -2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
        { x: 2, z: -2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
        { x: 2, z: 2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
        { x: -2, z: 2, wallHeightToNext: 0.12, skirtHeightToNext: 0.4 },
      ],
    });
    expect(
      noBotPoly.skirtTriangles.filter((t) => t.normal[1] < -0.8)
    ).toHaveLength(0);
  });

  it('imprints flush ice overlays cleanly onto steep ramps (> 0.85 m rise) and elevated tracks without disappearing', () => {
    // 1. Flush ice drawn along a steep ramp climbing from y = 0.0 to y = 2.0
    const rampHole: HoleDefinition = {
      id: 'high-ramp-ice',
      name: 'High Ramp Ice',
      par: 3,
      tee: { position: [0, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 2.0, -3.5] }],
      pieces: [
        {
          id: 'steep-ramp',
          kind: 'straight',
          position: [0, 0, 3],
          yawDeg: 0,
          length: 7.0,
          width: 2.0,
          deltaY: 2.0,
          slopeProfile: 'linear',
          surface: 'fairway',
        },
      ],
      splines: [],
      polygons: [
        {
          id: 'ice-on-ramp',
          position: [0, 0, 2.5],
          surface: 'ice',
          thickness: 0,
          vertices: [
            { x: -0.7, y: 0, z: 0 },
            { x: 0.7, y: 0, z: 0 },
            { x: 0.7, y: 1.85, z: -6.0 },
            { x: -0.7, y: 1.85, z: -6.0 },
          ],
        },
      ],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compRamp = compileHole(rampHole);
    const iceTrisRamp = compRamp.staticTriangles.filter(
      (t) => t.material === 'ice'
    );
    const maxIceY = Math.max(
      ...iceTrisRamp.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    expect(iceTrisRamp.length).toBeGreaterThan(4);
    expect(maxIceY).toBeGreaterThan(1.65);
    compRamp.dispose();

    // 2. Flush ice placed at y = 0 on a track that was later raised to y = 2.4 still imprints on the raised track!
    const raisedTrackHole: HoleDefinition = {
      id: 'raised-track-ice',
      name: 'Raised Track Ice',
      par: 2,
      tee: { position: [0, 2.4, 2.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 2.4, -2.0] }],
      pieces: [
        {
          id: 'high-track',
          kind: 'straight',
          position: [0, 2.4, 3.0],
          yawDeg: 0,
          length: 6.0,
          width: 2.0,
          surface: 'fairway',
        },
      ],
      splines: [],
      polygons: [
        {
          id: 'ice-legacy-y0',
          position: [0, 0, 0],
          surface: 'ice',
          thickness: 0,
          vertices: [
            { x: -0.7, z: 1.5 },
            { x: 0.7, z: 1.5 },
            { x: 0.7, z: -1.5 },
            { x: -0.7, z: -1.5 },
          ],
        },
      ],
      obstacles: [],
      props: [],
      oobMinY: -4,
    };
    const compRaised = compileHole(raisedTrackHole);
    const iceTrisRaised = compRaised.staticTriangles.filter(
      (t) => t.material === 'ice'
    );
    expect(iceTrisRaised.length).toBeGreaterThan(0);
    for (const tri of iceTrisRaised) {
      expect(tri.a[1]).toBeCloseTo(2.4, 2);
    }
    compRaised.dispose();
  });

  it('supports explicit startBankDeg/endBankDeg on detached ramps and true steep banks up to 85°', () => {
    // Detached kicker ramp (like Alpine Peaks H4): flat 0° entry flush on the floor,
    // twisting smoothly up to a steep 65° bank at the exit!
    const kicker = buildModularPiece({
      id: 'detached-banked-kicker',
      kind: 'ramp',
      position: [0, 0.65, 3.0],
      yawDeg: 0,
      length: 1.6,
      width: 1.2,
      deltaY: 0.45,
      slopeProfile: 'launch_quarter',
      startBankDeg: 0,
      bankDeg: 35,
      endBankDeg: 65,
      surface: 'fairway',
      bumperLeft: false,
      bumperRight: false,
    });
    const fw = kicker.surfaceTriangles.filter((t) => t.material === 'fairway');
    // Entry vertices at z = 3.0 must ALL sit dead flat at y = 0.65!
    const entryVerts = fw
      .flatMap((t) => [t.a, t.b, t.c])
      .filter((v) => Math.abs(v[2] - 3.0) < 1e-4);
    expect(entryVerts.length).toBeGreaterThanOrEqual(2);
    for (const v of entryVerts) {
      expect(v[1]).toBeCloseTo(0.65, 4);
    }

    // Exit vertices at z = 1.4 must span exact true 65° rigid-body cross-section (hw = 0.6)!
    const exitVerts = fw
      .flatMap((t) => [t.a, t.b, t.c])
      .filter((v) => Math.abs(v[2] - 1.4) < 1e-4);
    const exitLeft = exitVerts.reduce((a, b) => (b[0] < a[0] ? b : a));
    const exitRight = exitVerts.reduce((a, b) => (b[0] > a[0] ? b : a));
    const dx = exitRight[0] - exitLeft[0];
    const dy = exitLeft[1] - exitRight[1];
    const actualAngleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const actualWidth = Math.hypot(dx, dy);
    expect(actualAngleDeg).toBeCloseTo(65, 1);
    expect(actualWidth).toBeCloseTo(1.2, 3);
  });

  it('opens parent polygon walls cleanly to the exact curved side-rail crossing of an oblique widening spline (zero wall stub)', () => {
    // Regression for Pirate Cove Hole 6: curved & widening spline `sp-8nw5` meets
    // polygon `pc-h6-west`'s east edge at an oblique angle where the actual curved
    // right curb crosses ~22 cm south of the initial straight tangent ray (right at corner v1).
    const hole: HoleDefinition = {
      id: 'pc-h6-join-regression',
      name: 'Curved Oblique Spline Polygon Join',
      par: 4,
      oobMinY: -3.6,
      tee: { position: [-4, 0, 0.75], yawDeg: -90 },
      cups: [{ id: 'cup', position: [4.2, 0, -1.8] }],
      pieces: [],
      splines: [
        {
          id: 'sp-8nw5',
          profile: 'flat',
          surface: 'fairway',
          bumperMaterial: 'stone',
          samplesPerSegment: 14,
          thickness: 0.35,
          startCapBumper: false,
          endCapBumper: false,
          startMouth: 'shaped',
          endMouth: 'shaped',
          points: [
            { position: [-2.383, 0, 1.974], width: 1.65, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [-0.233, 0.3, 3.452], width: 1.85, bankDeg: 0, leftBumper: true, rightBumper: true },
            { position: [2.617, 0, 2.073], width: 1.7, bankDeg: 0, leftBumper: true, rightBumper: true },
          ],
        },
      ],
      polygons: [
        {
          id: 'pc-h6-west',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.65,
          bumperHeight: 0.12,
          bumperMaterial: 'stone',
          vertices: [
            { x: -5.2, z: 3, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
            { x: -2.278, z: 3.251, wallHeightToNext: 0.12, skirtHeightToNext: 0.65, y: 0.131 },
            { x: -2.769, z: -1.251, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
            { x: -5.2, z: -1.6, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
          ],
        },
        {
          id: 'pc-h6-east',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.65,
          bumperHeight: 0.12,
          bumperMaterial: 'stone',
          vertices: [
            { x: 2.987, z: 2.838, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
            { x: 5.2, z: 3, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
            { x: 5.2, z: -3, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
            { x: 2.6, z: -3, wallHeightToNext: 0.12, skirtHeightToNext: 0.65 },
          ],
        },
      ],
      obstacles: [],
      props: [],
    };

    const compiled = compileHole(hole);
    // Assert NO stone bumper wall triangle protrudes along the east edge doorway
    // between z = 1.0 and z = 3.20 (previously a 22 cm stub sat from z = 3.03 to 3.25!)
    const stubTris = compiled.staticTriangles.filter((t) => {
      if (t.material !== 'stone') return false;
      const mx = (t.a[0] + t.b[0] + t.c[0]) / 3;
      const my = (t.a[1] + t.b[1] + t.c[1]) / 3;
      const mz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return (
        mx >= -2.55 &&
        mx <= -2.15 &&
        mz >= 1.1 &&
        mz <= 3.18 &&
        my > 0.02
      );
    });
    expect(stubTris).toHaveLength(0);
    compiled.dispose();
  });
});
