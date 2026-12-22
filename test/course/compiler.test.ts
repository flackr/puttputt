import { describe, expect, it } from '@jest/globals';
import { createClubhouseCourse } from '../../src/course/builtin/clubhouse.ts';
import { compileHole } from '../../src/course/compiler.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
  triangulatePolygonXZ,
} from '../../src/course/freeform-geometry.ts';
import {
  addEdgeBumper,
  addEdgeSkirt,
  buildContinuousCurb,
  buildCyclicCurbRuns,
  buildModularPiece,
  buildStitchedCurbs,
  type CurbSegment,
} from '../../src/course/modular-pieces.ts';
import {
  applyCurbCutouts,
  resolveHoleJunctions,
  type OpenTrackEnd,
} from '../../src/course/junction-solver.ts';
import type { PhysicsTriangle } from '../../src/core/types.ts';
import { validateCourseDefinition } from '../../src/course/schema.ts';
import { PhysicsWorld } from '../../src/physics/world.ts';

describe('Course schema & unified geometry compiler', () => {
  it('validates the built-in Clubhouse course definition cleanly', () => {
    const clubhouse = createClubhouseCourse();
    const result = validateCourseDefinition(clubhouse);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  it('rejects invalid course definitions with actionable errors', () => {
    const result = validateCourseDefinition({
      schemaVersion: 99,
      id: '',
      name: '',
      holes: [],
    });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(4);
  });

  it('generates modular ramp pieces with aligned entry/exit sockets and upward normals', () => {
    const built = buildModularPiece({
      id: 'ramp-1',
      kind: 'ramp',
      position: [1, 0, 2],
      yawDeg: 0,
      length: 3,
      width: 2,
      deltaY: 0.6,
    });
    expect(built.surfaceTriangles.length).toBeGreaterThan(10);
    const entry = built.sockets.find((s) => s.name === 'entry');
    const exit = built.sockets.find((s) => s.name === 'exit');
    expect(entry?.position).toEqual([1, 0, 2]);
    expect(exit?.position[0]).toBeCloseTo(1, 5);
    expect(exit?.position[1]).toBeCloseTo(0.6, 5);
    expect(exit?.position[2]).toBeCloseTo(-1, 5);
  });

  it('compiles curved banked spline tracks with bumpers', () => {
    const built = buildSplineTrack({
      id: 's-curve',
      samplesPerSegment: 6,
      points: [
        { position: [0, 0, 0], width: 1.6, bankDeg: 0 },
        { position: [2, 0.2, -3], width: 1.8, bankDeg: 10 },
        { position: [0, 0.4, -6], width: 2.0, bankDeg: -8 },
      ],
    });
    expect(built.surfaceTriangles.length).toBeGreaterThan(24);
    expect(built.skirtTriangles.length).toBeGreaterThan(12);
  });

  it('triangulates concave polygons and applies elevation sculpting nodes', () => {
    // L-shaped concave polygon
    const lShape = [
      { x: 0, z: 0 },
      { x: 4, z: 0 },
      { x: 4, z: 1 },
      { x: 1, z: 1 },
      { x: 1, z: 4 },
      { x: 0, z: 4 },
    ];
    const tris = triangulatePolygonXZ(lShape);
    expect(tris).toHaveLength(lShape.length - 2);

    const sculpted = buildPolygonSurface({
      id: 'sculpted-green',
      position: [0, 0, 0],
      surface: 'fairway',
      subdivisionSpacing: 0.8,
      vertices: [
        { x: -2, z: -2, bumperToNext: true },
        { x: 2, z: -2, bumperToNext: true },
        { x: 2, z: 2, bumperToNext: true },
        { x: -2, z: 2, bumperToNext: true },
      ],
      elevationNodes: [{ x: 0, z: 0, radius: 1.5, deltaY: 0.3 }],
    });

    const maxY = Math.max(
      ...sculpted.surfaceTriangles.flatMap((t) => [t.a[1], t.b[1], t.c[1]])
    );
    expect(maxY).toBeGreaterThan(0.2);
  });

  it('compiles the full 3D Clubhouse headless in Node with 3 cups and a VR board mount', () => {
    const clubhouse = createClubhouseCourse();
    const compiled = compileHole(
      clubhouse.holes[0],
      clubhouse.environment.terrainColor
    );

    expect(compiled.holeId).toBe('clubhouse-green');
    expect(compiled.cups).toHaveLength(3);
    expect(compiled.staticTriangles.length).toBeGreaterThan(100);
    expect(compiled.boardMountTransform).not.toBeNull();
    expect(compiled.bounds.isEmpty()).toBe(false);

    // Every cup must snap cleanly onto the playable surface (not floating or buried)
    const shortCup = compiled.cups.find((c) => c.id === 'practice-cup-short')!;
    const rampCup = compiled.cups.find((c) => c.id === 'practice-cup-ramp')!;
    const bankCup = compiled.cups.find((c) => c.id === 'practice-cup-bank')!;
    expect(shortCup.position[1]).toBeCloseTo(0.0, 1);
    expect(rampCup.position[1]).toBeCloseTo(0.45, 3);
    expect(bankCup.normal[1]).toBeGreaterThan(0.8);

    // Verify all playable turf/rough surfaces in the Clubhouse face cleanly upward
    // with no pinched vertical ridges on the curved right ramp
    const playableTris = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway' || t.material === 'rough'
    );
    expect(playableTris.length).toBeGreaterThan(50);
    for (const tri of playableTris) {
      expect(tri.normal[1]).toBeGreaterThan(0.85);
    }

    // Verify both auto-joined Clubhouse doorways (right curved lane at x=2.4 and left
    // ramp at z=1.4) are 100% flush with zero fairway gaps!
    const fairwayTris = compiled.staticTriangles.filter(
      (t) => t.material === 'fairway' && t.normal[1] > 0.2
    );
    const hasFairwayAt = (x: number, z: number): boolean =>
      fairwayTris.some((t) => {
        const det =
          (t.b[2] - t.c[2]) * (t.a[0] - t.c[0]) +
          (t.c[0] - t.b[0]) * (t.a[2] - t.c[2]);
        if (Math.abs(det) < 1e-9) return false;
        const w1 =
          ((t.b[2] - t.c[2]) * (x - t.c[0]) +
            (t.c[0] - t.b[0]) * (z - t.c[2])) /
          det;
        const w2 =
          ((t.c[2] - t.a[2]) * (x - t.c[0]) +
            (t.a[0] - t.c[0]) * (z - t.c[2])) /
          det;
        const w3 = 1 - w1 - w2;
        return w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4;
      });
    for (let z = 0.85; z <= 2.25; z += 0.14) {
      for (const x of [2.36, 2.4, 2.44]) {
        expect(hasFairwayAt(x, z)).toBe(true);
      }
    }
    for (let x = -4.55; x <= -3.25; x += 0.14) {
      for (const z of [1.36, 1.4, 1.44]) {
        expect(hasFairwayAt(x, z)).toBe(true);
      }
    }

    compiled.dispose();
  });

  it('orients edge bumpers and skirts outward regardless of edge vertex order', () => {
    for (const reversed of [false, true]) {
      const p0: [number, number, number] = reversed ? [2, 0, 0] : [0, 0, 0];
      const p1: [number, number, number] = reversed ? [0, 0, 0] : [2, 0, 0];
      const outX = 0;
      const outZ = -1;

      const bumperTris: PhysicsTriangle[] = [];
      addEdgeBumper(bumperTris, p0, p1, outX, outZ, 0.1, 0.12, 'wood_bumper');
      // Centroid of bumper box is (1, 0.06, -0.05)
      for (const tri of bumperTris) {
        const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
        const cy = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
        const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
        const dotOut =
          (cx - 1) * tri.normal[0] +
          (cy - 0.06) * tri.normal[1] +
          (cz - -0.05) * tri.normal[2];
        expect(dotOut).toBeGreaterThan(0);
      }

      const skirtTris: PhysicsTriangle[] = [];
      addEdgeSkirt(skirtTris, p0, p1, outX, outZ, 0.5);
      expect(skirtTris).toHaveLength(2);
      for (const tri of skirtTris) {
        const dotOut = tri.normal[0] * outX + tri.normal[2] * outZ;
        expect(dotOut).toBeGreaterThan(0.99);
      }
    }
  });

  it('orients obstacle bumper blocks and green_pad skirts outward', () => {
    const hole = createClubhouseCourse().holes[0];
    const compiled = compileHole(hole);

    // Check green_pad piece directly
    const pad = buildModularPiece({
      id: 'pad-test',
      kind: 'green_pad',
      position: [0, 0, 0],
      yawDeg: 0,
      radius: 2,
      shape: 'octagon',
    });
    const padSideSkirts = pad.skirtTriangles.filter(
      (tri) => Math.abs(tri.normal[1]) < 0.5
    );
    const padBottomCaps = pad.skirtTriangles.filter(
      (tri) => tri.normal[1] <= -0.5
    );
    expect(padSideSkirts.length).toBeGreaterThanOrEqual(16);
    expect(padBottomCaps).toHaveLength(8);
    for (const tri of padSideSkirts) {
      const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
      const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
      expect(cx * tri.normal[0] + cz * tri.normal[2]).toBeGreaterThan(0);
    }
    for (const tri of padBottomCaps) {
      expect(tri.normal[1]).toBeLessThan(-0.99);
    }

    // Check bumper_block obstacle faces point outward from block center (-0.9, 0.075, 2.3)
    const blockCenter: [number, number, number] = [-0.9, 0.075, 2.3];
    const nearBlock = compiled.staticTriangles.filter((tri) => {
      if (tri.material !== 'wood_bumper') return false;
      const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
      const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
      return Math.hypot(cx - blockCenter[0], cz - blockCenter[2]) < 0.7;
    });
    expect(nearBlock.length).toBeGreaterThanOrEqual(10);
    for (const tri of nearBlock) {
      const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
      const cy = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
      const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
      const dotOut =
        (cx - blockCenter[0]) * tri.normal[0] +
        (cy - blockCenter[1]) * tri.normal[1] +
        (cz - blockCenter[2]) * tri.normal[2];
      expect(dotOut).toBeGreaterThan(0);
    }

    compiled.dispose();
  });

  it('miters continuous curbs cleanly at 90-degree, non-90-degree, and concave corners with zero gaps', () => {
    // 1. Closed octagon (45-degree bends)
    const octPts: [number, number, number][] = [];
    const octOut: [number, number][] = [];
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      octPts.push([Math.cos(a) * 2, 0, Math.sin(a) * 2]);
      const midA = ((i + 0.5) / 8) * Math.PI * 2;
      octOut.push([Math.cos(midA), Math.sin(midA)]);
    }
    const octTris: PhysicsTriangle[] = [];
    buildContinuousCurb(octTris, octPts, octOut, true, 0.1, 0.12, 'wood_bumper');
    // 8 segments * (top 2 + inner 2 + outer 2 + bottom 2) = 64 triangles, zero end caps!
    expect(octTris).toHaveLength(64);
    const topTris = octTris.filter((tri) => tri.normal[1] > 0.5);
    expect(topTris).toHaveLength(16);
    for (const tri of topTris) {
      expect(tri.normal[1]).toBeGreaterThan(0.99);
    }
    for (const tri of octTris) {
      const len = Math.hypot(tri.normal[0], tri.normal[1], tri.normal[2]);
      expect(len).toBeCloseTo(1, 4);
    }

    // 2. Concave L-shape with one open side via buildCyclicCurbRuns
    const lLoop: [number, number, number][] = [
      [0, 0, 0],
      [3, 0, 0],
      [3, 0, 1],
      [1, 0, 1],
      [1, 0, 3],
      [0, 0, 3],
    ];
    const lOut: [number, number][] = [
      [0, -1],
      [1, 0],
      [0, 1],
      [1, 0],
      [0, 1],
      [-1, 0],
    ];
    const lActive = [true, true, true, true, false, true]; // 5 active edges in 1 contiguous wrapped run
    const lTris: PhysicsTriangle[] = [];
    buildCyclicCurbRuns(lTris, lLoop, lOut, lActive, 0.1, 0.12, 'wood_bumper');
    // 5 segments * 8 tris + 2 end caps * 2 tris = 44 triangles
    expect(lTris).toHaveLength(44);
    for (const tri of lTris) {
      const len = Math.hypot(tri.normal[0], tri.normal[1], tri.normal[2]);
      expect(len).toBeCloseTo(1, 4);
      // Every outer miter corner should stay bounded (no exploded spikes)
      for (const v of [tri.a, tri.b, tri.c]) {
        expect(Math.abs(v[0])).toBeLessThan(3.5);
        expect(Math.abs(v[2])).toBeLessThan(3.5);
      }
    }

    // 3. Cross-piece stitching with automatic junction resolution: all Clubhouse pieces
    // (polygon + ramp + octagon + curved spline) must auto-open doorways and stitch into
    // ONE closed continuous mitered curb loop with zero open end caps!
    const hole = createClubhouseCourse().holes[0];
    const allSegs: CurbSegment[] = [];
    const openEnds: OpenTrackEnd[] = [];
    for (const p of hole.pieces) {
      const built = buildModularPiece(p, { deferCurbs: true });
      for (const seg of built.curbSegments) {
        seg.ownerId = p.id;
        allSegs.push(seg);
      }
      if (p.kind === 'ramp') {
        const entry = built.sockets.find((s) => s.name === 'entry')!;
        const hw = entry.width * 0.5;
        openEnds.push({
          ownerId: p.id,
          center: [...entry.position],
          outDir: [0, 1],
          width: entry.width,
          leftPt: [entry.position[0] + hw, entry.position[1], entry.position[2]],
          rightPt: [entry.position[0] - hw, entry.position[1], entry.position[2]],
          hasLeftWall: true,
          hasRightWall: true,
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          bumperWidth: 0.08,
          bumperHeight: 0.12,
          thickness: 0.35,
          isFlat: false,
        });
      }
    }
    for (const s of hole.splines) {
      const built = buildSplineTrack(s, { deferCurbs: true });
      for (const seg of built.curbSegments) {
        seg.ownerId = s.id;
        allSegs.push(seg);
      }
      const p0 = s.points[0];
      const p1 = s.points[1];
      const dx = p1.position[0] - p0.position[0];
      const dz = p1.position[2] - p0.position[2];
      const len = Math.hypot(dx, dz) || 1;
      const outDir: [number, number] = [-dx / len, -dz / len];
      const hw = p0.width * 0.5;
      openEnds.push({
        ownerId: s.id,
        center: [...p0.position],
        outDir,
        width: p0.width,
        leftPt: [p0.position[0] + outDir[1] * hw, p0.position[1], p0.position[2] - outDir[0] * hw],
        rightPt: [p0.position[0] - outDir[1] * hw, p0.position[1], p0.position[2] + outDir[0] * hw],
        hasLeftWall: true,
        hasRightWall: true,
        surface: 'fairway',
        bumperMaterial: 'wood_bumper',
        bumperWidth: 0.08,
        bumperHeight: 0.12,
        thickness: 0.35,
        isFlat: false,
      });
    }
    for (const poly of hole.polygons) {
      const built = buildPolygonSurface(poly, { deferCurbs: true });
      for (const seg of built.curbSegments) {
        seg.ownerId = poly.id;
        allSegs.push(seg);
      }
    }
    const jRes = resolveHoleJunctions(openEnds, allSegs);
    expect(jRes.wallBranchCount).toBe(2);
    const resolvedSegs = [
      ...applyCurbCutouts(allSegs, jRes.cutouts),
      ...jRes.addedCurbs,
    ];
    const stitchedTris: PhysicsTriangle[] = [];
    buildStitchedCurbs(stitchedTris, resolvedSegs);
    // Every closed loop has exactly 8 tris per segment (top + inner + outer + bottom, 0 open end caps)
    expect(stitchedTris).toHaveLength(resolvedSegs.length * 8);
  });

  it('compiles static anchor pillar colliders for sliding gates so balls bounce off the pillars', () => {
    const compiled = compileHole({
      id: 'sliding-gate-pillars-test',
      name: 'Gate Pillars',
      par: 2,
      tee: { position: [0, 0, 2], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -2] }],
      pieces: [],
      splines: [],
      polygons: [
        {
          id: 'green',
          position: [0, 0, 0],
          surface: 'fairway',
          thickness: 0.4,
          vertices: [
            { x: -2, z: 3, wallHeightToNext: 0.12 },
            { x: 2, z: 3, wallHeightToNext: 0.12 },
            { x: 2, z: -3, wallHeightToNext: 0.12 },
            { x: -2, z: -3, wallHeightToNext: 0.12 },
          ],
        },
      ],
      obstacles: [
        {
          id: 'gate-1',
          kind: 'sliding_gate',
          position: [0, 0, 0],
          yawDeg: 0,
          pointA: [-0.8, 0, 0],
          pointB: [0.8, 0, 0],
          gateRatio: 0.35,
        },
      ],
      props: [],
      oobMinY: -4,
    });

    // Shoot balls directly at both anchor pillars (x = -0.8 and x = +0.8, z = 0)
    // using ONLY staticTriangles (so the moving blade isn't even involved!)
    for (const pillarX of [-0.8, 0.8]) {
      const world = new PhysicsWorld({
        triangles: compiled.staticTriangles,
        cups: [],
        oobMinY: -4,
      });
      const ball = world.spawnBall('p1', [pillarX, 0, 1.0]);
      world.applyBallImpulse('p1', [0, 0, -2.5]);
      let minZ = ball.position[2];
      for (let i = 0; i < 180; i++) {
        world.step(1 / 120);
        if (ball.position[2] < minZ) minZ = ball.position[2];
      }
      // Ball must bounce off the pillar (+Z front face at z = +0.09) and never pass z = 0!
      expect(minZ).toBeGreaterThan(0.05);
      expect(ball.position[2]).toBeGreaterThan(0.2);
    }

    compiled.dispose();
  });
});
