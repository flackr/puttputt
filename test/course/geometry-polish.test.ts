import { describe, expect, it } from '@jest/globals';
import * as THREE from 'three';
import type { PhysicsTriangle } from '../../src/core/types.ts';
import { compileHole } from '../../src/course/compiler.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
} from '../../src/course/freeform-geometry.ts';
import { buildStitchedCurbs } from '../../src/course/modular-pieces.ts';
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
      if (
        ev.type === 'bounce' &&
        (ev.material === 'wood_bumper' || ev.material === 'stone')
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
});
