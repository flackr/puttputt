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

  it('unifies half-pipe and pipe via per-point fillAngleDeg and rotates the filled arc with bankDeg', () => {
    // 1. Banked 180° half-pipe (+35° bank along -Z -> right is +X):
    //    right wall wraps higher (> 1.3 * R) while left side opens lower (< 0.6 * R)!
    const bankedPipe = buildSplineTrack({
      id: 'banked-hp',
      profile: 'half_pipe',
      surface: 'ice',
      bumperMaterial: 'wood_bumper',
      samplesPerSegment: 6,
      startMouth: 'open',
      endMouth: 'open',
      points: [
        { position: [0, 0, 2], width: 1.2, bankDeg: 35, fillAngleDeg: 180 },
        { position: [0, 0, -2], width: 1.2, bankDeg: 35, fillAngleDeg: 180 },
      ],
    });
    const innerIceVerts = bankedPipe.surfaceTriangles
      .filter((t) => t.material === 'ice')
      .flatMap((t) => [t.a, t.b, t.c]);
    const leftMaxY = Math.max(
      ...innerIceVerts.filter((v) => v[0] < -0.35).map((v) => v[1])
    );
    const rightMaxY = Math.max(
      ...innerIceVerts.filter((v) => v[0] > 0.35).map((v) => v[1])
    );
    // R = 0.6: left rim at -55° -> y ≈ 0.256m; right rim at +125° -> y ≈ 0.944m!
    expect(leftMaxY).toBeLessThan(0.35);
    expect(rightMaxY).toBeGreaterThan(0.85);
    expect(rightMaxY - leftMaxY).toBeGreaterThan(0.55);

    // 2. Same spline seamlessly transitioning from 180° half-pipe -> 360° full pipe!
    const morphPipe = buildSplineTrack({
      id: 'morph-pipe',
      profile: 'half_pipe',
      surface: 'fairway',
      bumperMaterial: 'stone',
      samplesPerSegment: 8,
      startMouth: 'open',
      endMouth: 'open',
      points: [
        { position: [0, 0, 3], width: 1.0, bankDeg: 0, fillAngleDeg: 180 },
        { position: [0, 0, -3], width: 1.0, bankDeg: 0, fillAngleDeg: 360 },
      ],
    });
    const startMaxY = Math.max(
      ...morphPipe.surfaceTriangles
        .flatMap((t) => [t.a, t.b, t.c])
        .filter((v) => v[2] > 2.8)
        .map((v) => v[1])
    );
    const endMaxY = Math.max(
      ...morphPipe.surfaceTriangles
        .flatMap((t) => [t.a, t.b, t.c])
        .filter((v) => v[2] < -2.8)
        .map((v) => v[1])
    );
    // Start (180°, R = 0.5) rises to ~0.5m; end (360°, 2R = 1.0) closes overhead at ~1.07m!
    expect(startMaxY).toBeLessThan(0.6);
    expect(endMaxY).toBeGreaterThan(0.98);

    // 3. Closed partial-arc (180°) end caps emit upward-facing top chord faces at BOTH start & end!
    const cappedHalfPipe = buildSplineTrack({
      id: 'capped-hp',
      profile: 'half_pipe',
      surface: 'fairway',
      bumperMaterial: 'wood_bumper',
      samplesPerSegment: 4,
      startMouth: 'closed',
      endMouth: 'closed',
      points: [
        { position: [0, 0, 2], width: 1.0, bankDeg: 0, fillAngleDeg: 180 },
        { position: [0, 0, -2], width: 1.0, bankDeg: 0, fillAngleDeg: 180 },
      ],
    });
    const startCapTopTris = cappedHalfPipe.surfaceTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        t.normal[1] > 0.9 &&
        Math.max(t.a[2], t.b[2], t.c[2]) > 2.02
    );
    const endCapTopTris = cappedHalfPipe.surfaceTriangles.filter(
      (t) =>
        t.material === 'wood_bumper' &&
        t.normal[1] > 0.9 &&
        Math.min(t.a[2], t.b[2], t.c[2]) < -2.02
    );
    expect(startCapTopTris.length).toBeGreaterThanOrEqual(4);
    expect(endCapTopTris.length).toBeGreaterThanOrEqual(4);
  });

  it('supports shaped, ledge, open, and closed spline mouths with flush joins, parent-matched ledges, and physics', () => {
    // 1. Shaped mouth funnels an off-center ball smoothly into a pipe & out onto a lower green!
    const shapedHole = compileHole({
      id: 'mouth-shaped-test',
      name: 'Shaped Mouth Test',
      par: 3,
      oobMinY: -5,
      tee: { position: [0, 0.5, 2.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -4.5] }],
      pieces: [],
      polygons: [
        {
          id: 'upper-pad',
          position: [0, 0.5, 1.8],
          surface: 'fairway',
          thickness: 0.35,
          bumperMaterial: 'wood_bumper',
          vertices: [
            { x: -1.8, z: 1.4, bumperToNext: true },
            { x: 1.8, z: 1.4, bumperToNext: true },
            { x: 1.8, z: -1.4, bumperToNext: true },
            { x: -1.8, z: -1.4, bumperToNext: true },
          ],
        },
        {
          id: 'lower-pad',
          position: [0, 0, -4.2],
          surface: 'fairway',
          thickness: 0.35,
          bumperMaterial: 'wood_bumper',
          vertices: [
            { x: -2.0, z: 1.4, bumperToNext: true },
            { x: 2.0, z: 1.4, bumperToNext: true },
            { x: 2.0, z: -1.4, bumperToNext: true },
            { x: -2.0, z: -1.4, bumperToNext: true },
          ],
        },
      ],
      splines: [
        {
          id: 'sp-shaped',
          profile: 'tube',
          surface: 'fairway',
          bumperMaterial: 'stone',
          samplesPerSegment: 10,
          startMouth: 'shaped',
          endMouth: 'shaped',
          points: [
            { position: [0, 0.5, 0.35], width: 0.72, fillAngleDeg: 360 },
            { position: [0, 0.25, -1.2], width: 0.72, fillAngleDeg: 270 },
            { position: [0, 0.0, -2.85], width: 0.72, fillAngleDeg: 180 },
          ],
        },
      ],
      obstacles: [],
      props: [],
    });

    const wShaped = new PhysicsWorld({
      triangles: shapedHole.staticTriangles,
      cups: [],
      oobMinY: -5,
    });
    // Start 0.22 m off-center (near the flared funnel cheek!) and putt straight -Z
    const bShaped = wShaped.spawnBall('p1', [0.22, 0.5, 1.5]);
    wShaped.applyBallImpulse('p1', [0, 0, -2.8]);
    let oobShaped = false;
    wShaped.onEvent((e) => {
      if (e.type === 'oob') oobShaped = true;
    });
    for (let i = 0; i < 1400; i++) {
      wShaped.step(1 / 120);
      if (bShaped.atRest) break;
    }
    expect(oobShaped).toBe(false);
    expect(bShaped.position[2]).toBeLessThan(-2.9);
    expect(bShaped.position[1]).toBeLessThan(0.1);
    shapedHole.dispose();

    // 2. Ledge mouth extends the CONNECTED parent's surface material ('ice') & stone bumpers
    //    flush to the pipe opening without recoloring the ledge to the pipe's own surface!
    const ledgeHole = compileHole({
      id: 'mouth-ledge-test',
      name: 'Ledge Mouth Test',
      par: 2,
      oobMinY: -5,
      tee: { position: [0, 0, 1.5], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -3.5] }],
      pieces: [],
      polygons: [
        {
          id: 'ice-parent',
          position: [0, 0, 1.0],
          surface: 'ice',
          thickness: 0.35,
          bumperMaterial: 'stone',
          vertices: [
            { x: -1.6, z: 1.2, bumperToNext: true },
            { x: 1.6, z: 1.2, bumperToNext: true },
            { x: 1.6, z: -1.0, bumperToNext: true },
            { x: -1.6, z: -1.0, bumperToNext: true },
          ],
        },
      ],
      splines: [
        {
          id: 'sp-ledge',
          profile: 'tube',
          surface: 'fairway',
          bumperMaterial: 'wood_bumper',
          samplesPerSegment: 8,
          startMouth: 'ledge',
          endMouth: 'closed',
          points: [
            { position: [0, 0, -0.32], width: 0.72, fillAngleDeg: 360 },
            { position: [0, 0, -2.5], width: 0.72, fillAngleDeg: 360 },
          ],
        },
      ],
      obstacles: [],
      props: [],
    });
    // Ledge bridge lies between parent edge (z = 0.0) and pipe start (z = -0.32) -> MUST be 'ice'!
    const iceLedgeTris = ledgeHole.staticTriangles.filter((t) => {
      const cz = (t.a[2] + t.b[2] + t.c[2]) / 3;
      return t.material === 'ice' && t.normal[1] > 0.9 && cz < -0.02 && cz > -0.34;
    });
    expect(iceLedgeTris.length).toBeGreaterThanOrEqual(2);

    // Closed end cap at z = -2.5 MUST block a ball shot down the pipe!
    const wClosed = new PhysicsWorld({
      triangles: ledgeHole.staticTriangles,
      cups: [],
      oobMinY: -5,
    });
    const bClosed = wClosed.spawnBall('p1', [0, 0, -0.8]);
    wClosed.applyBallImpulse('p1', [0, 0, -3.5]);
    let minZClosed = bClosed.position[2];
    for (let i = 0; i < 360; i++) {
      wClosed.step(1 / 120);
      if (bClosed.position[2] < minZClosed) minZClosed = bClosed.position[2];
    }
    expect(minZClosed).toBeGreaterThan(-2.55);
    expect(bClosed.position[2]).toBeGreaterThan(-2.4);
    ledgeHole.dispose();

    // 3. Open mouth placed right against a walled green makes ZERO wall cutout!
    const openMouthHole = compileHole({
      id: 'mouth-open-no-join',
      name: 'Open Mouth No Join',
      par: 2,
      oobMinY: -5,
      tee: { position: [0, 0, 1.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -1.0] }],
      pieces: [],
      polygons: [
        {
          id: 'walled-green',
          position: [0, 0, 1.0],
          surface: 'fairway',
          thickness: 0.35,
          bumperMaterial: 'wood_bumper',
          vertices: [
            { x: -1.5, z: 1.0, bumperToNext: true },
            { x: 1.5, z: 1.0, bumperToNext: true },
            { x: 1.5, z: -1.0, bumperToNext: true },
            { x: -1.5, z: -1.0, bumperToNext: true },
          ],
        },
      ],
      splines: [
        {
          id: 'sp-open-detached',
          profile: 'half_pipe',
          surface: 'ice',
          bumperMaterial: 'stone',
          samplesPerSegment: 6,
          startMouth: 'open',
          endMouth: 'open',
          points: [
            { position: [0, 0, -0.05], width: 1.0, fillAngleDeg: 180 },
            { position: [0, 0, -2.5], width: 1.0, fillAngleDeg: 180 },
          ],
        },
      ],
      obstacles: [],
      props: [],
    });
    const wOpen = new PhysicsWorld({
      triangles: openMouthHole.staticTriangles,
      cups: [],
      oobMinY: -5,
    });
    const bOpen = wOpen.spawnBall('p1', [0, 0, 1.0]);
    wOpen.applyBallImpulse('p1', [0, 0, -2.5]);
    let minZOpen = bOpen.position[2];
    for (let i = 0; i < 240; i++) {
      wOpen.step(1 / 120);
      if (bOpen.position[2] < minZOpen) minZOpen = bOpen.position[2];
    }
    // Intact front bumper at z = 0 must bounce the ball back into the green!
    expect(minZOpen).toBeGreaterThan(-0.02);
    expect(bOpen.position[2]).toBeGreaterThan(0.15);
    openMouthHole.dispose();
  });

  it('compiles 360° skewed vertical loops, pitched ramps, flat skew tracks, and low-friction OOB wood_bumper surfaces', () => {
    // 1. Full 360° skewed wooden loop: a fast putt rides all the way over the inverted top
    //    and exits cleanly onto the offset landing green!
    const loopHole = compileHole({
      id: 'loop-360-physics',
      name: 'Loop 360',
      par: 3,
      oobMinY: -4,
      tee: { position: [0, 0, 2.5], yawDeg: 0 },
      cups: [{ id: 'c1', position: [1.75, 0, -4.5] }],
      pieces: [
        {
          id: 'runup',
          kind: 'straight',
          position: [0, 0, 3.0],
          yawDeg: 0,
          length: 3.0,
          width: 1.4,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: true,
          bumperFront: false,
        },
        {
          id: 'loop-piece',
          kind: 'straight',
          position: [0, 0, 0],
          yawDeg: 0,
          length: 7.5,
          width: 1.4,
          exitAngleDeg: 360,
          skew: 1.75,
          thickness: 0.22,
          surface: 'wood_bumper',
          bumperMaterial: 'wood_bumper',
          bumperLeft: true,
          bumperRight: true,
        },
        {
          id: 'exit-green',
          kind: 'straight',
          position: [1.75, 0, 0],
          yawDeg: 0,
          length: 9.0,
          width: 1.8,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
          bumperBack: false,
          bumperFront: true,
        },
      ],
      splines: [],
      polygons: [],
      obstacles: [],
      props: [],
    });

    const loopWorld = new PhysicsWorld({
      triangles: loopHole.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    const lb = loopWorld.spawnBall('p1', [0, 0, 2.2]);
    loopWorld.applyBallImpulse('p1', [0, 0, -9.0]);
    let peakY = 0;
    let loopOobReason: string | null = null;
    loopWorld.onEvent((ev) => {
      if (ev.type === 'oob') loopOobReason = ev.reason;
    });
    for (let i = 0; i < 240 * 8; i++) {
      loopWorld.step(1 / 240);
      if (lb.position[1] > peakY) peakY = lb.position[1];
      if (lb.atRest) break;
    }
    expect(loopOobReason).toBeNull();
    // R = 7.5 / (2*pi) ≈ 1.19 m -> inverted top is at y ≈ 2.38 m!
    expect(peakY).toBeGreaterThan(2.15);
    expect(lb.atRest).toBe(true);
    expect(lb.position[0]).toBeGreaterThan(1.0);
    expect(lb.position[0]).toBeLessThan(2.5);
    expect(lb.position[2]).toBeLessThan(-0.5);
    loopHole.dispose();

    // 2. wood_bumper surface has lower rolling friction than fairway AND triggers off_green
    //    OOB (not a valid safe position) if the ball comes to rest on a wood track or polygon!
    const woodVsFairway = compileHole({
      id: 'wood-friction-oob',
      name: 'Wood Friction & OOB',
      par: 2,
      oobMinY: -4,
      tee: { position: [0, 0, 4.0], yawDeg: 0 },
      cups: [{ id: 'c1', position: [0, 0, -4.0] }],
      pieces: [
        {
          id: 'fairway-lane',
          kind: 'straight',
          position: [-2.5, 0, 4.0],
          yawDeg: 0,
          length: 10.0,
          width: 1.4,
          surface: 'fairway',
          bumperLeft: true,
          bumperRight: true,
        },
        {
          id: 'wood-lane',
          kind: 'straight',
          position: [2.5, 0, 4.0],
          yawDeg: 0,
          length: 10.0,
          width: 1.4,
          surface: 'wood_bumper',
          bumperLeft: true,
          bumperRight: true,
        },
      ],
      splines: [],
      polygons: [
        {
          id: 'wood-poly',
          position: [7.0, 0, 0],
          surface: 'wood_bumper',
          thickness: 0.3,
          vertices: [
            { x: -1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: 1.5, bumperToNext: true },
            { x: 1.5, z: -1.5, bumperToNext: true },
            { x: -1.5, z: -1.5, bumperToNext: true },
          ],
        },
      ],
      obstacles: [],
      props: [],
    });

    // Compare rolling distance over 1.2s at identical 2.4 m/s launch (wood rolls much farther!)
    const wFric = new PhysicsWorld({
      triangles: woodVsFairway.staticTriangles,
      cups: [],
      oobMinY: -4,
      resetWhenStoppedOffGreen: false,
    });
    const bf = wFric.spawnBall('fairway', [-2.5, 0, 3.5]);
    const bw = wFric.spawnBall('wood', [2.5, 0, 3.5]);
    wFric.applyBallImpulse('fairway', [0, 0, -2.4]);
    wFric.applyBallImpulse('wood', [0, 0, -2.4]);
    for (let i = 0; i < 240 * 3; i++) {
      wFric.step(1 / 240);
    }
    const fairwayDist = 3.5 - bf.position[2];
    const woodDist = 3.5 - bw.position[2];
    expect(woodDist).toBeGreaterThan(fairwayDist * 1.35);

    // Coming to rest on a wood_bumper polygon MUST trigger off_green OOB back to lastSafePosition!
    const wOob = new PhysicsWorld({
      triangles: woodVsFairway.staticTriangles,
      cups: [],
      oobMinY: -4,
    });
    const oobReasons: string[] = [];
    wOob.onEvent((ev) => {
      if (ev.type === 'oob') oobReasons.push(ev.reason);
    });
    const bp = wOob.spawnBall('poly-ball', [-2.5, 0, 3.5]);
    bp.position = [7.0, 0.025, 0];
    bp.velocity = [0, 0, -0.15];
    bp.atRest = false;
    bp.strokes = 1;
    for (let i = 0; i < 240 * 4; i++) {
      wOob.step(1 / 240);
      if (oobReasons.length > 0) break;
    }
    expect(oobReasons).toContain('off_green');
    expect(bp.position[0]).toBeCloseTo(-2.5, 2);
    expect(bp.strokes).toBe(2);
    woodVsFairway.dispose();

    // 3. Pitched 45° ramp launches ball airborne & flat track with skew offsets exit socket cleanly!
    const rampBuilt = buildModularPiece({
      id: 'ramp-45',
      kind: 'straight',
      position: [0, 0, 0],
      yawDeg: 0,
      length: 2.8,
      width: 1.4,
      exitAngleDeg: 45,
      surface: 'wood_bumper',
    });
    const rampExit = rampBuilt.sockets.find((s) => s.name === 'exit')!;
    expect(rampExit.position[1]).toBeGreaterThan(0.9);
    expect(rampExit.position[2]).toBeLessThan(-2.0);

    const skewBuilt = buildModularPiece({
      id: 'skew-flat',
      kind: 'straight',
      position: [0, 0, 0],
      yawDeg: 0,
      length: 3.6,
      width: 1.4,
      skew: -1.5,
      surface: 'fairway',
    });
    const skewExit = skewBuilt.sockets.find((s) => s.name === 'exit')!;
    expect(skewExit.position[0]).toBeCloseTo(-1.5, 3);
    expect(skewExit.position[2]).toBeCloseTo(-3.6, 3);
  });
});
