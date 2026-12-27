import type { SurfaceMaterialId, Vec3Tuple } from '../core/types.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
  evalElevation,
  pointInPolygon2D,
  samplePolygonPerimeter,
  samplePolygonSurfaceLocalY,
} from '../course/freeform-geometry.ts';
import {
  buildModularPiece,
  type CurbSegment,
} from '../course/modular-pieces.ts';
import {
  isPipeSplineProfile,
  resolvePolygonEdgeWallHeight,
  resolveSlidingGateSpec,
  resolveSplineMouth,
  resolveSplinePointFillAngleDeg,
  type BumperPath,
  type ElevationNode,
  type HoleDefinition,
  type ModularPieceInstance,
  type ObstacleInstance,
  type ObstacleKind,
  type PolygonInteriorPoint,
  type PolygonPointRef,
  type PolygonSurface,
  type PolygonVertex,
  type PropInstance,
  type PropKind,
  type SolidPrimitive,
  type SplineControlPoint,
  type SplineProfileKind,
  type SplineTrack,
  type WallOpening,
} from '../course/schema.ts';
import {
  distanceToSolidObb,
  getSolidBasisWorld,
  getSolidWorldCorners,
  resolveSolidSegments,
} from '../course/solid-geometry.ts';
import type { DesignerSelection } from './editor-state.ts';
import { findParentGroup, isSelectionLocked } from './grouping.ts';
import {
  getBumperHandlePosition,
  getPolygonHandlePosition,
  getSplineHandlePosition,
} from './motion-tools.ts';
import { hasActiveMotionPath } from '../physics/motion-path.ts';

export type PolygonPresetId =
  | 'fairway_green'
  | 'dirt_path'
  | 'sand_overlay'
  | 'ice_overlay'
  | 'boost_overlay'
  | 'pond'
  | 'frozen_pond'
  | 'lava_pond'
  | 'island_lawn'
  | 'cliff_mesa';

export function createSplineAt(
  pos: Vec3Tuple,
  profile: SplineProfileKind = 'flat',
  options: { entryHole?: boolean; lavaRiver?: boolean } = {}
): SplineTrack {
  const id = `sp-${Math.random().toString(36).slice(2, 6)}`;
  const [x, y, z] = pos;
  const isPipe = isPipeSplineProfile(profile);
  const isTube = profile === 'tube';
  const isHalfPipe = profile === 'half_pipe';
  const isCliff = profile === 'cliff_ledge';
  const isWalkway = profile === 'walkway';
  const isRiver = profile === 'river';
  const isLavaRiver = isRiver && Boolean(options.lavaRiver);
  const isPipeHole = isPipe && Boolean(options.entryHole);
  const defaultFillDeg = isTube ? 360 : isHalfPipe ? 180 : undefined;
  const defaultW = isPipeHole
    ? 0.28
    : isTube
      ? 0.56
      : isHalfPipe
        ? 1.15
        : isWalkway
          ? 1.15
          : isRiver
            ? 1.35
            : 1.85;
  const isGuided = isPipe || isWalkway || isRiver;
  return {
    id,
    profile,
    surface: isLavaRiver
      ? 'lava'
      : isRiver
        ? 'water'
        : isTube
          ? 'stone'
          : isWalkway
            ? 'wood_bumper'
            : 'fairway',
    bumperMaterial: isCliff || isTube || isRiver ? 'stone' : 'wood_bumper',
    samplesPerSegment: isWalkway ? 10 : 14,
    thickness: isCliff ? 3.6 : 0.35,
    startCapBumper: !isGuided,
    endCapBumper: !isGuided,
    ...(!isWalkway && !isRiver
      ? {
          startMouth: isPipeHole
            ? ('open' as const)
            : isPipe
              ? ('shaped' as const)
              : ('closed' as const),
          endMouth: isPipe ? ('shaped' as const) : ('closed' as const),
        }
      : {}),
    ...(isPipeHole ? { entryHole: true, entryHoleRadius: 0.078 } : {}),
    ...(isRiver
      ? {
          recessionDepth: 0.45,
          flowSpeed: 1.0,
          bankStyle: (isLavaRiver ? 'rock_wall' : 'terrain') as
            | 'rock_wall'
            | 'terrain',
        }
      : {}),
    ...(isWalkway
      ? {
          walkwaySupports: true,
          walkwayRailings: true,
          walkwayStairs: true,
          walkwayGroundBorder: 'rock_wall' as const,
        }
      : {}),
    points: [
      {
        position: isPipeHole ? [x, y, z] : [x, isRiver ? y - 0.06 : y, z + 2.2],
        width: defaultW,
        bankDeg: 0,
        ...(defaultFillDeg !== undefined ? { fillAngleDeg: defaultFillDeg } : {}),
        leftBumper: !isRiver,
        rightBumper: !isCliff && !isRiver,
      },
      {
        position: [
          x + (isPipeHole ? 0 : 1.1),
          isPipeHole
            ? y - 0.55
            : isRiver
              ? y - 0.22
              : isWalkway
                ? y + 0.65
                : isGuided
                  ? y - 0.35
                  : y + 0.08,
          isPipeHole ? z - 1.8 : z,
        ],
        width: defaultW,
        bankDeg: 0,
        ...(defaultFillDeg !== undefined ? { fillAngleDeg: defaultFillDeg } : {}),
        leftBumper: !isRiver,
        rightBumper: !isCliff && !isRiver,
      },
      {
        position: [
          x,
          isPipeHole
            ? y - 1.1
            : isRiver
              ? y - 0.42
              : isWalkway
                ? y + 1.35
                : isGuided
                  ? y - 0.7
                  : y + 0.16,
          isPipeHole ? z - 3.6 : z - 2.4,
        ],
        width: isGuided ? defaultW : 2.0,
        bankDeg: 0,
        ...(defaultFillDeg !== undefined ? { fillAngleDeg: defaultFillDeg } : {}),
        leftBumper: !isRiver,
        rightBumper: !isCliff && !isRiver,
      },
    ],
  };
}

export function appendSplineControlPoint(
  spline: SplineTrack,
  pos: Vec3Tuple
): number {
  const prev = spline.points[spline.points.length - 1];
  const fillAngleDeg =
    prev?.fillAngleDeg !== undefined
      ? prev.fillAngleDeg
      : isPipeSplineProfile(spline.profile)
        ? resolveSplinePointFillAngleDeg(spline, {})
        : undefined;
  const next: SplineControlPoint = {
    position: [pos[0], pos[1], pos[2]],
    width: prev?.width ?? 1.85,
    bankDeg: prev?.bankDeg ?? 0,
    ...(fillAngleDeg !== undefined ? { fillAngleDeg } : {}),
    leftBumper: prev?.leftBumper ?? true,
    rightBumper: prev?.rightBumper ?? true,
  };
  spline.points.push(next);
  return spline.points.length - 1;
}

export type AltRemoveCandidate =
  | {
      kind: 'spline_point';
      splineId: string;
      pointIndex: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'polygon_vertex';
      polyId: string;
      vertexIndex: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'polygon_interior';
      polyId: string;
      pointIndex: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'polygon_constraint_line';
      polyId: string;
      lineIndex: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'bumper_point';
      bumperId: string;
      pointIndex: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    };

export type CtrlInsertCandidate =
  | {
      kind: 'spline_insert';
      splineId: string;
      afterIndex: number;
      t: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'spline_extend';
      splineId: string;
      end: 'start' | 'end';
      endpointPos: Vec3Tuple;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'polygon_insert';
      polyId: string;
      edgeIndex: number;
      t: number;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    }
  | {
      kind: 'polygon_interior_insert';
      polyId: string;
      position: Vec3Tuple;
      visualPos: Vec3Tuple;
    };

export function addPolygonInteriorPoint(
  poly: PolygonSurface,
  worldPos: Vec3Tuple
): number {
  const tiltXSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
  );
  const tiltZSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
  );
  const lx = Number((worldPos[0] - poly.position[0]).toFixed(3));
  const lz = Number((worldPos[2] - poly.position[2]).toFixed(3));
  const planeY = poly.position[1] + lx * tiltXSlope + lz * tiltZSlope;
  const relY = Number((worldPos[1] - planeY).toFixed(3));
  if (!poly.interiorPoints) {
    poly.interiorPoints = [];
  }
  poly.interiorPoints.push({
    x: lx,
    z: lz,
    ...(Math.abs(relY) > 0.002 ? { y: relY } : {}),
  });
  return poly.interiorPoints.length - 1;
}

export function deletePolygonInteriorPoint(
  poly: PolygonSurface,
  pointIndex: number
): boolean {
  if (
    !poly.interiorPoints ||
    pointIndex < 0 ||
    pointIndex >= poly.interiorPoints.length
  ) {
    return false;
  }
  poly.interiorPoints.splice(pointIndex, 1);
  if (poly.interiorPoints.length === 0) {
    delete poly.interiorPoints;
  }
  remapPolygonConstraintLinesOnDelete(poly, 'interior', pointIndex);
  return true;
}

function isSamePolygonPointRef(a: PolygonPointRef, b: PolygonPointRef): boolean {
  return a.kind === b.kind && a.index === b.index;
}

function isAdjacentPolygonPerimeterPair(
  a: PolygonPointRef,
  b: PolygonPointRef,
  vertexCount: number
): boolean {
  if (a.kind !== 'vertex' || b.kind !== 'vertex' || vertexCount < 2) {
    return false;
  }
  return (
    (a.index + 1) % vertexCount === b.index ||
    (b.index + 1) % vertexCount === a.index
  );
}

export function remapPolygonConstraintLinesOnInsert(
  poly: PolygonSurface,
  kind: 'vertex' | 'interior',
  insertIndex: number,
  delta = 1
): void {
  if (!poly.constraintLines || poly.constraintLines.length === 0 || delta === 0) {
    return;
  }
  for (const line of poly.constraintLines) {
    if (line.a.kind === kind && line.a.index >= insertIndex) {
      line.a.index += delta;
    }
    if (line.b.kind === kind && line.b.index >= insertIndex) {
      line.b.index += delta;
    }
  }
}

export function remapPolygonConstraintLinesOnDelete(
  poly: PolygonSurface,
  kind: 'vertex' | 'interior',
  deleteIndex: number
): void {
  if (!poly.constraintLines || poly.constraintLines.length === 0) return;
  const nVerts = poly.vertices.length;
  const next = [];
  for (const line of poly.constraintLines) {
    if (
      (line.a.kind === kind && line.a.index === deleteIndex) ||
      (line.b.kind === kind && line.b.index === deleteIndex)
    ) {
      continue;
    }
    const a: PolygonPointRef = {
      kind: line.a.kind,
      index:
        line.a.kind === kind && line.a.index > deleteIndex
          ? line.a.index - 1
          : line.a.index,
    };
    const b: PolygonPointRef = {
      kind: line.b.kind,
      index:
        line.b.kind === kind && line.b.index > deleteIndex
          ? line.b.index - 1
          : line.b.index,
    };
    if (
      isSamePolygonPointRef(a, b) ||
      isAdjacentPolygonPerimeterPair(a, b, nVerts)
    ) {
      continue;
    }
    next.push({ a, b });
  }
  if (next.length > 0) {
    poly.constraintLines = next;
  } else {
    delete poly.constraintLines;
  }
}

export function togglePolygonConstraintLine(
  poly: PolygonSurface,
  a: PolygonPointRef,
  b: PolygonPointRef
): 'added' | 'removed' | 'invalid' {
  const nVerts = poly.vertices.length;
  const nInt = poly.interiorPoints?.length ?? 0;
  const validRef = (ref: PolygonPointRef): boolean =>
    ref.kind === 'vertex'
      ? ref.index >= 0 && ref.index < nVerts
      : ref.index >= 0 && ref.index < nInt;
  if (!validRef(a) || !validRef(b)) return 'invalid';
  if (isSamePolygonPointRef(a, b)) return 'invalid';
  if (isAdjacentPolygonPerimeterPair(a, b, nVerts)) return 'invalid';

  if (poly.constraintLines) {
    const existingIdx = poly.constraintLines.findIndex(
      (line) =>
        (isSamePolygonPointRef(line.a, a) && isSamePolygonPointRef(line.b, b)) ||
        (isSamePolygonPointRef(line.a, b) && isSamePolygonPointRef(line.b, a))
    );
    if (existingIdx >= 0) {
      poly.constraintLines.splice(existingIdx, 1);
      if (poly.constraintLines.length === 0) {
        delete poly.constraintLines;
      }
      return 'removed';
    }
  } else {
    poly.constraintLines = [];
  }

  poly.constraintLines.push({
    a: { kind: a.kind, index: a.index },
    b: { kind: b.kind, index: b.index },
  });
  return 'added';
}

export function deletePolygonConstraintLine(
  poly: PolygonSurface,
  lineIndex: number
): boolean {
  if (
    !poly.constraintLines ||
    lineIndex < 0 ||
    lineIndex >= poly.constraintLines.length
  ) {
    return false;
  }
  poly.constraintLines.splice(lineIndex, 1);
  if (poly.constraintLines.length === 0) {
    delete poly.constraintLines;
  }
  return true;
}

export function clearPolygonConstraintLines(poly: PolygonSurface): boolean {
  if (!poly.constraintLines || poly.constraintLines.length === 0) return false;
  delete poly.constraintLines;
  return true;
}

export function insertSplineControlPointAt(
  spline: SplineTrack,
  afterIndex: number,
  position: Vec3Tuple,
  t = 0.5
): number {
  const n = spline.points.length;
  if (n < 2) return afterIndex;
  const clampedIdx = Math.max(0, Math.min(n - 1, afterIndex));
  const nextIdx = spline.closed
    ? (clampedIdx + 1) % n
    : Math.min(n - 1, clampedIdx + 1);
  const a = spline.points[clampedIdx];
  const b = spline.points[nextIdx];
  const u = Math.max(0, Math.min(1, t));
  const hasFill =
    isPipeSplineProfile(spline.profile) ||
    a.fillAngleDeg !== undefined ||
    b.fillAngleDeg !== undefined;
  const fillA = resolveSplinePointFillAngleDeg(spline, a);
  const fillB = resolveSplinePointFillAngleDeg(spline, b);
  const inserted: SplineControlPoint = {
    position: [
      Number(position[0].toFixed(3)),
      Number(position[1].toFixed(3)),
      Number(position[2].toFixed(3)),
    ],
    width: Number((a.width + (b.width - a.width) * u).toFixed(2)),
    bankDeg: Number(
      ((a.bankDeg ?? 0) + ((b.bankDeg ?? 0) - (a.bankDeg ?? 0)) * u).toFixed(1)
    ),
    ...(hasFill
      ? { fillAngleDeg: Number((fillA + (fillB - fillA) * u).toFixed(0)) }
      : {}),
    leftBumper: a.leftBumper ?? true,
    rightBumper: a.rightBumper ?? true,
  };
  const insertAt = clampedIdx + 1;
  spline.points.splice(insertAt, 0, inserted);
  return insertAt;
}

export function extendSplineEndpoint(
  spline: SplineTrack,
  end: 'start' | 'end',
  position: Vec3Tuple
): number {
  const ref =
    end === 'start'
      ? spline.points[0]
      : spline.points[spline.points.length - 1];
  const fillAngleDeg =
    ref?.fillAngleDeg !== undefined
      ? ref.fillAngleDeg
      : isPipeSplineProfile(spline.profile)
        ? resolveSplinePointFillAngleDeg(spline, {})
        : undefined;
  const next: SplineControlPoint = {
    position: [
      Number(position[0].toFixed(3)),
      Number(position[1].toFixed(3)),
      Number(position[2].toFixed(3)),
    ],
    width: ref?.width ?? 1.8,
    bankDeg: ref?.bankDeg ?? 0,
    ...(fillAngleDeg !== undefined ? { fillAngleDeg } : {}),
    leftBumper: ref?.leftBumper ?? true,
    rightBumper: ref?.rightBumper ?? true,
  };
  if (end === 'start') {
    spline.points.unshift(next);
    return 0;
  }
  spline.points.push(next);
  return spline.points.length - 1;
}

export function insertSplineControlPointAfter(
  spline: SplineTrack,
  index: number
): number {
  const a = spline.points[index];
  const b = spline.points[Math.min(spline.points.length - 1, index + 1)];
  if (!a || !b) return index;
  const hasFill =
    isPipeSplineProfile(spline.profile) ||
    a.fillAngleDeg !== undefined ||
    b.fillAngleDeg !== undefined;
  const fillA = resolveSplinePointFillAngleDeg(spline, a);
  const fillB = resolveSplinePointFillAngleDeg(spline, b);
  const mid: SplineControlPoint = {
    position: [
      Number(((a.position[0] + b.position[0]) * 0.5).toFixed(3)),
      Number(((a.position[1] + b.position[1]) * 0.5).toFixed(3)),
      Number(((a.position[2] + b.position[2]) * 0.5).toFixed(3)),
    ],
    width: Number(((a.width + b.width) * 0.5).toFixed(2)),
    bankDeg: Number((((a.bankDeg ?? 0) + (b.bankDeg ?? 0)) * 0.5).toFixed(1)),
    ...(hasFill
      ? { fillAngleDeg: Number(((fillA + fillB) * 0.5).toFixed(0)) }
      : {}),
    leftBumper: a.leftBumper ?? true,
    rightBumper: a.rightBumper ?? true,
  };
  spline.points.splice(index + 1, 0, mid);
  return index + 1;
}

export function deleteSplineControlPoint(
  spline: SplineTrack,
  index: number
): boolean {
  if (spline.points.length <= 2) return false;
  if (index < 0 || index >= spline.points.length) return false;
  spline.points.splice(index, 1);
  return true;
}

/**
 * Creates a freeform polygon surface.
 * Enforces our course-craft rules automatically:
 *  - Flush surface overlays (`sand_overlay`, `ice_overlay`, `boost_overlay`)
 *    use `thickness = 0` so the compiler imprints them directly into the fairway mesh!
 */
export function createPolygonAt(
  preset: PolygonPresetId,
  pos: Vec3Tuple
): PolygonSurface {
  const id = `pg-${preset}-${Math.random().toString(36).slice(2, 6)}`;
  const [x, y, z] = pos;

  if (
    preset === 'sand_overlay' ||
    preset === 'ice_overlay' ||
    preset === 'boost_overlay'
  ) {
    const surface: SurfaceMaterialId =
      preset === 'sand_overlay'
        ? 'sand'
        : preset === 'ice_overlay'
          ? 'ice'
          : 'boost';
    return {
      id,
      position: [x, y, z],
      surface,
      thickness: 0,
      vertices: [
        { x: -0.9, z: 0.75 },
        { x: 0.9, z: 0.75 },
        { x: 1.15, z: 0.0 },
        { x: 0.75, z: -0.95 },
        { x: -0.75, z: -0.95 },
        { x: -1.15, z: 0.0 },
      ],
    };
  }

  if (
    preset === 'pond' ||
    preset === 'frozen_pond' ||
    preset === 'lava_pond'
  ) {
    const isFrozen = preset === 'frozen_pond';
    const isLava = preset === 'lava_pond';
    return {
      id,
      position: [x, Number((y - 0.08).toFixed(3)), z],
      surface: isFrozen ? 'ice' : isLava ? 'lava' : 'water',
      recessionDepth: 0.55,
      bankStyle: isFrozen || isLava ? 'rock_wall' : 'terrain',
      thickness: 0.55,
      vertices: [
        { x: -1.45, z: 1.15 },
        { x: 0.0, z: 1.65 },
        { x: 1.55, z: 1.1 },
        { x: 1.9, z: -0.1 },
        { x: 1.3, z: -1.35 },
        { x: -0.15, z: -1.65 },
        { x: -1.55, z: -1.2 },
        { x: -1.85, z: 0.05 },
      ],
    };
  }

  if (preset === 'cliff_mesa') {
    // Elevated cliff-like land / mesa plateau that greens & tracks sit cleanly on top of!
    const mesaY = Math.max(1.4, y + 1.4);
    return {
      id,
      position: [x, mesaY, z],
      surface: 'rough',
      thickness: mesaY + 4.2,
      vertices: [
        { x: -3.2, z: 2.6 },
        { x: 3.2, z: 2.6 },
        { x: 3.8, z: 0.0 },
        { x: 3.0, z: -2.6 },
        { x: -3.0, z: -2.6 },
        { x: -3.8, z: 0.0 },
      ],
    };
  }

  if (preset === 'dirt_path') {
    return {
      id,
      position: [x, y, z],
      surface: 'dirt',
      thickness: 0,
      borderStyle: 'rock_wall',
      bumperMaterial: 'stone',
      bumperHeight: 0.16,
      vertices: [
        { x: -1.6, z: 1.2, bumperToNext: true },
        { x: 1.6, z: 1.2, bumperToNext: true },
        { x: 1.8, z: 0.0, bumperToNext: true },
        { x: 1.6, z: -1.2, bumperToNext: true },
        { x: -1.6, z: -1.2, bumperToNext: true },
        { x: -1.8, z: 0.0, bumperToNext: true },
      ],
      elevationNodes: [],
    };
  }

  if (preset === 'island_lawn') {
    return {
      id,
      position: [x, -0.06, z],
      surface: 'rough',
      thickness: 2.75,
      vertices: [
        { x: -4.5, z: 4.0 },
        { x: 4.5, z: 4.0 },
        { x: 5.0, z: 0.0 },
        { x: 4.5, z: -4.0 },
        { x: -4.5, z: -4.0 },
        { x: -5.0, z: 0.0 },
      ],
    };
  }

  // Freeform sculpted fairway green with continuous mitered wood rails
  return {
    id,
    position: [x, y, z],
    surface: 'fairway',
    thickness: 0.28,
    subdivisionSpacing: 0.45,
    vertices: [
      { x: -1.8, z: 2.2, bumperToNext: true },
      { x: 1.8, z: 2.2, bumperToNext: true },
      { x: 2.2, z: -0.3, bumperToNext: true },
      { x: 1.4, z: -2.2, bumperToNext: true },
      { x: -1.4, z: -2.2, bumperToNext: true },
      { x: -2.2, z: -0.3, bumperToNext: true },
    ],
    elevationNodes: [],
  };
}

export function createDrawnPolygonStart(
  preset: PolygonPresetId,
  pos: Vec3Tuple
): PolygonSurface {
  const id = `pg-draw-${Math.random().toString(36).slice(2, 6)}`;
  const [x, y, z] = pos;
  const isOverlay =
    preset === 'sand_overlay' ||
    preset === 'ice_overlay' ||
    preset === 'boost_overlay';
  const isDirtPath = preset === 'dirt_path';
  const isPond =
    preset === 'pond' || preset === 'frozen_pond' || preset === 'lava_pond';
  const surface: SurfaceMaterialId =
    preset === 'dirt_path'
      ? 'dirt'
      : preset === 'sand_overlay'
        ? 'sand'
        : preset === 'ice_overlay' || preset === 'frozen_pond'
          ? 'ice'
          : preset === 'lava_pond'
            ? 'lava'
            : preset === 'pond'
              ? 'water'
              : preset === 'boost_overlay'
                ? 'boost'
                : preset === 'island_lawn' || preset === 'cliff_mesa'
                  ? 'rough'
                  : 'fairway';

  const startY =
    preset === 'island_lawn'
      ? -0.06
      : preset === 'cliff_mesa'
        ? Math.max(1.4, y + 1.4)
        : isPond
          ? Number((y - 0.08).toFixed(3))
          : y;

  return {
    id,
    position: [x, startY, z],
    surface,
    ...(isDirtPath
      ? {
          borderStyle: 'rock_wall' as const,
          bumperMaterial: 'stone' as const,
          bumperHeight: 0.16,
        }
      : {}),
    ...(isPond
      ? {
          recessionDepth: 0.55,
          bankStyle:
            preset === 'frozen_pond' || preset === 'lava_pond'
              ? ('rock_wall' as const)
              : ('terrain' as const),
        }
      : {}),
    thickness:
      isOverlay || isDirtPath
        ? 0
        : isPond
          ? 0.55
          : preset === 'cliff_mesa'
            ? startY + 4.2
            : preset === 'island_lawn'
              ? 2.75
              : 0.28,
    subdivisionSpacing: surface === 'fairway' ? 0.45 : undefined,
    vertices: [
      {
        x: 0,
        z: 0,
        bumperToNext: surface === 'fairway' || isDirtPath,
      },
    ],
    elevationNodes: [],
  };
}

export interface PolygonInsertAnchor {
  polyId: string;
  /** Index of the polygon edge `vertices[edgeIndex] -> vertices[(edgeIndex+1)%n]` being extended */
  edgeIndex: number;
  /**
   * 'forward': anchored at `vertices[edgeIndex]`, adding points toward `vertices[(edgeIndex+1)%n]`
   * 'backward': anchored at `vertices[(edgeIndex+1)%n]`, adding points toward `vertices[edgeIndex]`
   */
  direction: 'forward' | 'backward';
}

export interface PolygonEdgeAnchorHit extends PolygonInsertAnchor {
  anchorVertexIndex: number;
  pointOnEdge: Vec3Tuple;
  dist: number;
}

/**
 * Finds the nearest polygon edge to a clicked world position and determines
 * WHICH vertex and WHICH side/wall of that vertex the user indicated!
 * Clicking the first half of edge `i` (`t <= 0.5`) anchors at `v[i]` going forward
 * along edge `i`; clicking the second half (`t > 0.5`) anchors at `v[i+1]` going
 * backward along edge `i`!
 */
export function findNearestPolygonEdgeAnchor(
  hole: HoleDefinition,
  worldPos: Vec3Tuple,
  options: {
    preferredPolyId?: string;
    includeRough?: boolean;
    targetSurface?: SurfaceMaterialId;
    maxDist?: number;
    maxDeltaY?: number;
  } = {}
): PolygonEdgeAnchorHit | null {
  const maxDist = options.maxDist ?? 0.78;
  const maxDeltaY = options.maxDeltaY ?? 0.75;
  let best: PolygonEdgeAnchorHit | null = null;
  let bestScore = maxDist;

  for (const poly of hole.polygons) {
    const isRough = poly.surface === 'rough' || poly.surface === 'oob';
    if (
      isRough &&
      !options.includeRough &&
      poly.id !== options.preferredPolyId
    ) {
      continue;
    }
    if (
      options.targetSurface &&
      poly.surface !== options.targetSurface &&
      poly.id !== options.preferredPolyId
    ) {
      continue;
    }
    const n = poly.vertices.length;
    if (n < 2) continue;

    // Respect 3D elevation so lower-level polygons never hijack clicks on raised tracks!
    let minPolyY = poly.position[1];
    let maxPolyY = poly.position[1];
    for (const vert of poly.vertices) {
      const vy = poly.position[1] + (vert.y ?? 0);
      if (vy < minPolyY) minPolyY = vy;
      if (vy > maxPolyY) maxPolyY = vy;
    }
    if (
      worldPos[1] < minPolyY - maxDeltaY ||
      worldPos[1] > maxPolyY + maxDeltaY
    ) {
      continue;
    }

    const lx = worldPos[0] - poly.position[0];
    const lz = worldPos[2] - poly.position[2];
    const edgeCount = n >= 3 ? n : 1;

    for (let i = 0; i < edgeCount; i++) {
      const a = poly.vertices[i];
      const b = poly.vertices[(i + 1) % n];

      // Sample curved edges finely so clicking on a curved wall picks the exact side too!
      const ctrl = a.curveControl;
      const samples = ctrl ? 12 : 1;
      for (let s = 0; s < samples; s++) {
        const u0 = s / samples;
        const u1 = (s + 1) / samples;
        const evalEdge = (u: number): [number, number] => {
          if (!ctrl) {
            return [a.x + (b.x - a.x) * u, a.z + (b.z - a.z) * u];
          }
          const inv = 1 - u;
          return [
            inv * inv * a.x + 2 * inv * u * ctrl[0] + u * u * b.x,
            inv * inv * a.z + 2 * inv * u * ctrl[1] + u * u * b.z,
          ];
        };
        const [p0x, p0z] = evalEdge(u0);
        const [p1x, p1z] = evalEdge(u1);
        const dx = p1x - p0x;
        const dz = p1z - p0z;
        const lenSq = dx * dx + dz * dz;
        const localT =
          lenSq > 1e-8
            ? Math.max(
                0,
                Math.min(1, ((lx - p0x) * dx + (lz - p0z) * dz) / lenSq)
              )
            : 0;
        const cx = p0x + dx * localT;
        const cz = p0z + dz * localT;
        const dist = Math.hypot(lx - cx, lz - cz);
        if (dist > maxDist) continue;

        const score =
          dist + (options.preferredPolyId === poly.id ? -0.2 : 0);
        if (score < bestScore) {
          bestScore = score;
          const tEdge = u0 + (u1 - u0) * localT;
          const direction: 'forward' | 'backward' =
            tEdge <= 0.5 ? 'forward' : 'backward';
          const anchorVertexIndex =
            direction === 'forward' ? i : (i + 1) % n;
          best = {
            polyId: poly.id,
            edgeIndex: i,
            direction,
            anchorVertexIndex,
            pointOnEdge: [
              Number((poly.position[0] + cx).toFixed(3)),
              poly.position[1],
              Number((poly.position[2] + cz).toFixed(3)),
            ],
            dist,
          };
        }
      }
    }
  }

  return best;
}

/**
 * Inserts a new vertex onto an existing polygon in world space starting right
 * after the indicated `anchor` (edge + direction), or appends to the end if no
 * anchor is provided.
 * - Optionally adds a smooth curve handle on the new incoming edge (`curved = true`).
 * - If placed near a non-adjacent existing edge/vertex of the SAME polygon
 *   (self-joining a loop/ring), snaps cleanly onto the seam and opens the walls
 *   between the two joined segments (`bumperToNext = false`)!
 */
export function appendPolygonVertex(
  poly: PolygonSurface,
  worldPos: Vec3Tuple,
  options: {
    curved?: boolean;
    selfSnapRadius?: number;
    anchor?: Pick<PolygonInsertAnchor, 'edgeIndex' | 'direction'>;
  } = {}
): {
  index: number;
  selfJoined: boolean;
  nextAnchor: PolygonInsertAnchor;
} {
  let lx = Number((worldPos[0] - poly.position[0]).toFixed(3));
  let lz = Number((worldPos[2] - poly.position[2]).toFixed(3));
  const defaultBumper = poly.surface === 'fairway';
  let selfJoined = false;
  let joinedEdgeIdx = -1;

  const n = poly.vertices.length;
  const edgeIndex = options.anchor
    ? Math.max(0, Math.min(n - 1, options.anchor.edgeIndex))
    : Math.max(0, n - 1);
  const direction: 'forward' | 'backward' =
    options.anchor?.direction ?? 'forward';
  const anchorVertIdx =
    n > 0
      ? direction === 'forward'
        ? edgeIndex
        : (edgeIndex + 1) % n
      : 0;

  // Check for self-join against non-adjacent edges when >= 3 vertices exist
  const snapR = options.selfSnapRadius ?? 0.5;
  if (snapR > 0 && n >= 3) {
    const prevEdgeOfAnchor = (anchorVertIdx - 1 + n) % n;
    let bestDist = snapR;
    let bestPt: [number, number] | null = null;
    for (let i = 0; i < n; i++) {
      // Skip edges directly touching the anchor vertex or the split edge itself
      if (i === edgeIndex || i === anchorVertIdx || i === prevEdgeOfAnchor) {
        continue;
      }
      const a = poly.vertices[i];
      const b = poly.vertices[(i + 1) % n];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const lenSq = dx * dx + dz * dz;
      const t =
        lenSq > 1e-6
          ? Math.max(0, Math.min(1, ((lx - a.x) * dx + (lz - a.z) * dz) / lenSq))
          : 0;
      const px = a.x + dx * t;
      const pz = a.z + dz * t;
      const dist = Math.hypot(lx - px, lz - pz);
      if (dist < bestDist) {
        bestDist = dist;
        bestPt = [Number(px.toFixed(3)), Number(pz.toFixed(3))];
        joinedEdgeIdx = i;
      }
    }
    if (bestPt && joinedEdgeIdx >= 0) {
      lx = bestPt[0];
      lz = bestPt[1];
      selfJoined = true;
    }
  }

  // Clear any existing curve handle on the edge being split so it doesn't distort
  if (n >= 2 && poly.vertices[edgeIndex]?.curveControl) {
    delete poly.vertices[edgeIndex].curveControl;
  }

  const insertPos = n === 0 ? 0 : edgeIndex + 1;
  const srcVert = n > 0 ? poly.vertices[edgeIndex] : undefined;
  const inheritedBumper = srcVert?.bumperToNext ?? defaultBumper;
  const inheritedWallH = srcVert?.wallHeightToNext;
  const inheritedSkirtH = srcVert?.skirtHeightToNext;
  const tiltXSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
  );
  const tiltZSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
  );
  const planeY = poly.position[1] + lx * tiltXSlope + lz * tiltZSlope;
  const relY = Number((worldPos[1] - planeY).toFixed(3));

  poly.vertices.splice(insertPos, 0, {
    x: lx,
    z: lz,
    ...(Math.abs(relY) > 0.002 ? { y: relY } : {}),
    bumperToNext: selfJoined ? false : inheritedBumper,
    ...(selfJoined
      ? { wallHeightToNext: 0, skirtHeightToNext: 0 }
      : {
          ...(inheritedWallH !== undefined
            ? { wallHeightToNext: inheritedWallH }
            : {}),
          ...(inheritedSkirtH !== undefined
            ? { skirtHeightToNext: inheritedSkirtH }
            : {}),
        }),
  });
  remapPolygonConstraintLinesOnInsert(poly, 'vertex', insertPos, 1);
  const newIdx = insertPos;
  const newN = poly.vertices.length;

  if (selfJoined && joinedEdgeIdx >= 0) {
    const shiftedJoined =
      joinedEdgeIdx >= insertPos ? joinedEdgeIdx + 1 : joinedEdgeIdx;
    // Open the interior wall & skirt on BOTH sides of the self-join seam!
    poly.vertices[shiftedJoined].bumperToNext = false;
    poly.vertices[shiftedJoined].wallHeightToNext = 0;
    poly.vertices[shiftedJoined].skirtHeightToNext = 0;
    poly.vertices[newIdx].bumperToNext = false;
    poly.vertices[newIdx].wallHeightToNext = 0;
    poly.vertices[newIdx].skirtHeightToNext = 0;
  }

  // Optionally curve the incoming edge between the previous anchor vertex and newIdx
  if (options.curved && newN >= 2) {
    const curveStartIdx = direction === 'forward' ? edgeIndex : newIdx;
    const curveEndIdx = (curveStartIdx + 1) % newN;
    const a = poly.vertices[curveStartIdx];
    const b = poly.vertices[curveEndIdx];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len > 0.15) {
      const mx = (a.x + b.x) * 0.5;
      const mz = (a.z + b.z) * 0.5;
      // Bow gently perpendicular to the chord (user can drag the cyan curve handle freely!)
      const bow = Math.min(0.85, len * 0.24);
      a.curveControl = [
        Number((mx - (dz / len) * bow).toFixed(3)),
        Number((mz + (dx / len) * bow).toFixed(3)),
      ];
    }
  }

  const nextAnchor: PolygonInsertAnchor = {
    polyId: poly.id,
    edgeIndex: direction === 'forward' ? newIdx : edgeIndex,
    direction,
  };

  return { index: newIdx, selfJoined, nextAnchor };
}

/**
 * Toggles an edge (`index -> (index + 1) % n`) between a straight segment and
 * an editable smooth quadratic curve. Returns `true` if now curved, `false` if straightened.
 */
export function togglePolygonEdgeCurve(
  poly: PolygonSurface,
  index: number
): boolean {
  const n = poly.vertices.length;
  if (n < 3 || index < 0 || index >= n) return false;
  const a = poly.vertices[index];
  const b = poly.vertices[(index + 1) % n];
  if (a.curveControl) {
    delete a.curveControl;
    return false;
  }
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const bow = Math.min(0.9, Math.max(0.22, len * 0.24));
  const mx = (a.x + b.x) * 0.5;
  const mz = (a.z + b.z) * 0.5;
  a.curveControl = [
    Number((mx + (dz / len) * bow).toFixed(3)),
    Number((mz - (dx / len) * bow).toFixed(3)),
  ];
  return true;
}

/**
 * Converts a sharp polygon corner vertex into a smooth quadratic curve corner
 * (replaces corner `B` with two tangent endpoints + curve control at `B`).
 */
export function roundPolygonCorner(
  poly: PolygonSurface,
  index: number,
  ratio = 0.28
): number {
  const n = poly.vertices.length;
  if (n < 3 || index < 0 || index >= n) return index;
  const prevIdx = (index - 1 + n) % n;
  const nextIdx = (index + 1) % n;
  const a = poly.vertices[prevIdx];
  const b = poly.vertices[index];
  const c = poly.vertices[nextIdx];
  const r = Math.max(0.1, Math.min(0.42, ratio));

  const t1 = {
    x: Number((b.x + (a.x - b.x) * r).toFixed(3)),
    z: Number((b.z + (a.z - b.z) * r).toFixed(3)),
    y: b.y,
    bumperToNext: b.bumperToNext,
    ...(b.wallHeightToNext !== undefined
      ? { wallHeightToNext: b.wallHeightToNext }
      : {}),
    ...(b.skirtHeightToNext !== undefined
      ? { skirtHeightToNext: b.skirtHeightToNext }
      : {}),
    curveControl: [b.x, b.z] as [number, number],
  };
  const t2 = {
    x: Number((b.x + (c.x - b.x) * r).toFixed(3)),
    z: Number((b.z + (c.z - b.z) * r).toFixed(3)),
    y: b.y,
    bumperToNext: b.bumperToNext,
    ...(b.wallHeightToNext !== undefined
      ? { wallHeightToNext: b.wallHeightToNext }
      : {}),
    ...(b.skirtHeightToNext !== undefined
      ? { skirtHeightToNext: b.skirtHeightToNext }
      : {}),
  };
  poly.vertices.splice(index, 1, t1, t2);
  remapPolygonConstraintLinesOnInsert(poly, 'vertex', index + 1, 1);
  return index;
}

export function insertPolygonVertexAt(
  poly: PolygonSurface,
  edgeIndex: number,
  worldPos: Vec3Tuple,
  t = 0.5
): number {
  const n = poly.vertices.length;
  if (n < 2) return edgeIndex;
  const idx = ((edgeIndex % n) + n) % n;
  const a = poly.vertices[idx];
  const b = poly.vertices[(idx + 1) % n];
  const u = Math.max(0.02, Math.min(0.98, t));

  const lx = Number((worldPos[0] - poly.position[0]).toFixed(3));
  const lz = Number((worldPos[2] - poly.position[2]).toFixed(3));
  const hasVertY = a.y !== undefined || b.y !== undefined;
  const ly = hasVertY
    ? Number((((a.y ?? 0) + ((b.y ?? 0) - (a.y ?? 0)) * u)).toFixed(3))
    : undefined;

  const inheritedEdgeProps = {
    bumperToNext: a.bumperToNext,
    ...(a.wallHeightToNext !== undefined
      ? { wallHeightToNext: a.wallHeightToNext }
      : {}),
    ...(a.skirtHeightToNext !== undefined
      ? { skirtHeightToNext: a.skirtHeightToNext }
      : {}),
    ...(a.borderStyleToNext !== undefined
      ? { borderStyleToNext: a.borderStyleToNext }
      : {}),
    ...(ly !== undefined ? { y: ly } : {}),
  };

  if (a.curveControl) {
    // Split quadratic Bezier curve cleanly at exact parameter u using de Casteljau!
    const [cx, cz] = a.curveControl;
    const c1: [number, number] = [
      Number((a.x + (cx - a.x) * u).toFixed(3)),
      Number((a.z + (cz - a.z) * u).toFixed(3)),
    ];
    const c2: [number, number] = [
      Number((cx + (b.x - cx) * u).toFixed(3)),
      Number((cz + (b.z - cz) * u).toFixed(3)),
    ];
    a.curveControl = c1;
    const inserted = {
      x: lx,
      z: lz,
      ...inheritedEdgeProps,
      curveControl: c2,
    };
    poly.vertices.splice(idx + 1, 0, inserted);
    remapPolygonConstraintLinesOnInsert(poly, 'vertex', idx + 1, 1);
    return idx + 1;
  }

  const inserted = {
    x: lx,
    z: lz,
    ...inheritedEdgeProps,
  };
  poly.vertices.splice(idx + 1, 0, inserted);
  remapPolygonConstraintLinesOnInsert(poly, 'vertex', idx + 1, 1);
  return idx + 1;
}

export function insertPolygonVertexAfter(
  poly: PolygonSurface,
  index: number
): number {
  const n = poly.vertices.length;
  if (n < 2) return index;
  const a = poly.vertices[index];
  const b = poly.vertices[(index + 1) % n];
  let mx = (a.x + b.x) * 0.5;
  let mz = (a.z + b.z) * 0.5;
  if (a.curveControl) {
    // Split quadratic curve cleanly at t = 0.5 using de Casteljau!
    const [cx, cz] = a.curveControl;
    mx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x;
    mz = 0.25 * a.z + 0.5 * cz + 0.25 * b.z;
    const c1: [number, number] = [
      Number(((a.x + cx) * 0.5).toFixed(3)),
      Number(((a.z + cz) * 0.5).toFixed(3)),
    ];
    const c2: [number, number] = [
      Number(((cx + b.x) * 0.5).toFixed(3)),
      Number(((cz + b.z) * 0.5).toFixed(3)),
    ];
    a.curveControl = c1;
    const mid = {
      x: Number(mx.toFixed(3)),
      z: Number(mz.toFixed(3)),
      bumperToNext: a.bumperToNext,
      ...(a.wallHeightToNext !== undefined
        ? { wallHeightToNext: a.wallHeightToNext }
        : {}),
      ...(a.skirtHeightToNext !== undefined
        ? { skirtHeightToNext: a.skirtHeightToNext }
        : {}),
      curveControl: c2,
    };
    poly.vertices.splice(index + 1, 0, mid);
    remapPolygonConstraintLinesOnInsert(poly, 'vertex', index + 1, 1);
    return index + 1;
  }
  const mid = {
    x: Number(mx.toFixed(3)),
    z: Number(mz.toFixed(3)),
    bumperToNext: a.bumperToNext,
    ...(a.wallHeightToNext !== undefined
      ? { wallHeightToNext: a.wallHeightToNext }
      : {}),
    ...(a.skirtHeightToNext !== undefined
      ? { skirtHeightToNext: a.skirtHeightToNext }
      : {}),
  };
  poly.vertices.splice(index + 1, 0, mid);
  remapPolygonConstraintLinesOnInsert(poly, 'vertex', index + 1, 1);
  return index + 1;
}

export function deletePolygonVertex(
  poly: PolygonSurface,
  index: number
): boolean {
  if (poly.vertices.length <= 3) return false;
  if (index < 0 || index >= poly.vertices.length) return false;
  poly.vertices.splice(index, 1);
  remapPolygonConstraintLinesOnDelete(poly, 'vertex', index);
  return true;
}

export function addElevationNodeToPolygon(
  poly: PolygonSurface,
  localX: number,
  localZ: number,
  deltaY = 0.24,
  radius = 1.15,
  falloff: ElevationNode['falloff'] = 'smoothstep'
): number {
  if (!poly.elevationNodes) {
    poly.elevationNodes = [];
  }
  if (!poly.subdivisionSpacing || poly.subdivisionSpacing <= 0) {
    poly.subdivisionSpacing = 0.45;
  }
  poly.elevationNodes.push({
    x: Number(localX.toFixed(3)),
    z: Number(localZ.toFixed(3)),
    radius,
    deltaY,
    falloff,
  });
  return poly.elevationNodes.length - 1;
}

export function addElevationNodeToHole(
  hole: HoleDefinition,
  worldX: number,
  worldZ: number,
  deltaY = 0.24,
  radius = 1.15,
  falloff: ElevationNode['falloff'] = 'smoothstep',
  affectGreen = true,
  affectIsland = false,
  baseY = 0
): number {
  if (!hole.elevationNodes) {
    hole.elevationNodes = [];
  }
  const id = `el-${Math.random().toString(36).slice(2, 6)}`;
  hole.elevationNodes.push({
    id,
    x: Number(worldX.toFixed(3)),
    z: Number(worldZ.toFixed(3)),
    ...(Math.abs(baseY) > 1e-4 ? { baseY: Number(baseY.toFixed(3)) } : {}),
    radius,
    deltaY,
    falloff,
    affectGreen,
    affectIsland,
  });
  return hole.elevationNodes.length - 1;
}

export function createObstacleAt(
  kind: ObstacleKind,
  pos: Vec3Tuple,
  yawDeg = 0
): ObstacleInstance {
  const id = `ob-${kind}-${Math.random().toString(36).slice(2, 6)}`;
  const base: ObstacleInstance = {
    id,
    kind,
    position: [
      Number(pos[0].toFixed(3)),
      Number(pos[1].toFixed(3)),
      Number(pos[2].toFixed(3)),
    ],
    yawDeg,
  };
  if (kind === 'bumper_block') {
    base.size = [1.0, 0.15, 0.16];
    base.material = 'wood_bumper';
  } else if (kind === 'bumper_cylinder') {
    base.radius = 0.22;
    base.height = 0.24;
    base.material = 'stone';
  } else if (kind === 'bumper_pin') {
    base.radius = 0.16;
    base.height = 0.22;
    base.material = 'elastic_bumper';
  } else if (kind === 'wedge_ramp') {
    base.size = [0.85, 0.22, 0.95];
    base.material = 'fairway';
  } else if (kind === 'bank_ramp') {
    base.size = [1.0, 0.22, 0.38];
    base.material = 'wood_bumper';
  } else if (kind === 'bounce_rock') {
    base.size = [0.6, 0.36, 0.54];
    base.material = 'stone';
  } else if (kind === 'dome_bump') {
    base.size = [0.85, 0.14, 0.85];
    base.material = 'fairway';
  } else if (kind === 'boost_pad') {
    base.size = [0.8, 0.01, 1.3];
    base.material = 'boost';
  } else if (kind === 'rotating_windmill') {
    base.speed = 1.15;
    base.phaseOffset = 0;
    base.material = 'wood_bumper';
  } else if (kind === 'sliding_gate') {
    const yawRad = (yawDeg * Math.PI) / 180;
    const halfSpan = 0.95;
    const rx = Math.cos(yawRad) * halfSpan;
    const rz = -Math.sin(yawRad) * halfSpan;
    base.pointA = [
      Number((pos[0] - rx).toFixed(3)),
      Number(pos[1].toFixed(3)),
      Number((pos[2] - rz).toFixed(3)),
    ];
    base.pointB = [
      Number((pos[0] + rx).toFixed(3)),
      Number(pos[1].toFixed(3)),
      Number((pos[2] + rz).toFixed(3)),
    ];
    base.gateRatio = 0.42;
    base.size = [0.76, 0.18, 0.16];
    base.speed = 1.5;
    base.amplitude = 0.52;
    base.material = 'wood_bumper';
  } else if (kind === 'pendulum_blocker') {
    base.size = [0.46, 0.18, 0.16];
    base.speed = 1.6;
    base.amplitude = 0.72;
    base.material = 'wood_bumper';
  } else if (kind === 'rotating_sweeper') {
    base.radius = 0.85;
    base.size = [1.7, 0.14, 0.12];
    base.speed = 1.35;
    base.phaseOffset = 0;
    base.material = 'wood_bumper';
  }
  return base;
}

export function createPropAt(
  kind: PropKind,
  pos: Vec3Tuple,
  yawDeg = 0
): PropInstance {
  return {
    id: `pr-${kind}-${Math.random().toString(36).slice(2, 6)}`,
    kind,
    position: [
      Number(pos[0].toFixed(3)),
      Number(pos[1].toFixed(3)),
      Number(pos[2].toFixed(3)),
    ],
    yawDeg,
    scale: kind === 'island_cliff' ? [0.7, 1.0, 0.7] : 1.0,
  };
}

export function createBumperPathAt(
  kind: 'line' | 'spline',
  startPos: Vec3Tuple
): BumperPath {
  const id = `bm-${kind}-${Math.random().toString(36).slice(2, 6)}`;
  const [x, y, z] = startPos;
  if (kind === 'spline') {
    return {
      id,
      kind: 'spline',
      material: 'wood_bumper',
      width: 0.11,
      height: 0.13,
      closed: false,
      samplesPerSegment: 12,
      points: [
        [x, y, z],
        [Number((x + 0.85).toFixed(3)), y, Number((z - 0.85).toFixed(3))],
        [Number((x + 1.8).toFixed(3)), y, Number((z - 1.1).toFixed(3))],
      ],
    };
  }
  return {
    id,
    kind: 'line',
    material: 'wood_bumper',
    width: 0.11,
    height: 0.13,
    closed: false,
    points: [
      [x, y, z],
      [Number((x + 1.6).toFixed(3)), y, z],
    ],
  };
}

export function appendBumperPoint(bumper: BumperPath, pos: Vec3Tuple): number {
  bumper.points.push([
    Number(pos[0].toFixed(3)),
    Number(pos[1].toFixed(3)),
    Number(pos[2].toFixed(3)),
  ]);
  return bumper.points.length - 1;
}

export function insertBumperPointAfter(
  bumper: BumperPath,
  index: number
): number {
  const n = bumper.points.length;
  if (n < 2) return index;
  const a = bumper.points[index];
  const b = bumper.points[Math.min(n - 1, index + 1)];
  const mid: Vec3Tuple = [
    Number(((a[0] + b[0]) * 0.5).toFixed(3)),
    Number(((a[1] + b[1]) * 0.5).toFixed(3)),
    Number(((a[2] + b[2]) * 0.5).toFixed(3)),
  ];
  bumper.points.splice(index + 1, 0, mid);
  return index + 1;
}

export function deleteBumperPoint(bumper: BumperPath, index: number): boolean {
  if (bumper.points.length <= 2) return false;
  if (index < 0 || index >= bumper.points.length) return false;
  bumper.points.splice(index, 1);
  return true;
}

/**
 * Collects all bumper endpoint anchors across the hole so newly drawn line & spline
 * bumpers magnetically snap and auto-join into seamless mitered walls.
 */
export function collectBumperSnapPoints(
  hole: HoleDefinition,
  excludeBumperId?: string,
  excludePointIndex?: number
): Array<{ bumperId: string; pointIndex: number; position: Vec3Tuple }> {
  const out: Array<{
    bumperId: string;
    pointIndex: number;
    position: Vec3Tuple;
  }> = [];
  const bumpers = hole.bumpers ?? [];
  for (const b of bumpers) {
    if (b.points.length < 2) continue;
    const indices =
      b.points.length === 2 ? [0, 1] : [0, b.points.length - 1];
    for (const idx of indices) {
      if (excludeBumperId === b.id && excludePointIndex === idx) continue;
      out.push({
        bumperId: b.id,
        pointIndex: idx,
        position: [...b.points[idx]],
      });
    }
  }
  return out;
}

export function findNearestBumperSnapPoint(
  hole: HoleDefinition,
  targetXZ: [number, number],
  snapRadius = 0.55,
  excludeBumperId?: string,
  excludePointIndex?: number
): { bumperId: string; pointIndex: number; position: Vec3Tuple } | null {
  const candidates = collectBumperSnapPoints(
    hole,
    excludeBumperId,
    excludePointIndex
  );
  let best: {
    bumperId: string;
    pointIndex: number;
    position: Vec3Tuple;
  } | null = null;
  let bestDist = snapRadius;
  for (const c of candidates) {
    const d = Math.hypot(
      c.position[0] - targetXZ[0],
      c.position[2] - targetXZ[1]
    );
    if (d <= bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

export interface ShapeVertexSnapTarget {
  kind: 'shape_vertex' | 'track_corner' | 'shape_edge' | 'track_edge';
  position: Vec3Tuple;
  ownerId: string;
  dist: number;
}

export interface ShapeVertexSnapOptions {
  /** Polygon ID currently being drawn or edited (excluded from external snap targets). */
  excludePolygonId?: string;
  /** Tight snap radius for nearby shape vertices and track corners (default 0.22 m). */
  vertexRadius?: number;
  /** Tight snap radius for nearby shape edges/lines and track edges (default 0.16 m). */
  edgeRadius?: number;
  /** Maximum vertical difference between cursor and snap target (default 0.85 m). */
  maxDeltaY?: number;
  /** Include backdrop rough/oob polygons as snap targets (default false). */
  includeBackdrop?: boolean;
}

/**
 * Finds the nearest external snap target for a drawn shape node (polygon vertex):
 * - Nearby vertices of other shapes (`shape_vertex`, tight radius `0.22 m`)
 * - Nearby sharp corners of modular pieces & splines (`track_corner`, `0.22 m`)
 * - Points along edges/lines (including curved edges) of other shapes (`shape_edge`, `0.16 m`)
 * - Points along edges of nearby tracks (modular pieces & splines) (`track_edge`, `0.16 m`)
 *
 * Vertex/corner hits take priority over edge projections so corners join cleanly;
 * snap radii are intentionally tight so moving slightly away detaches effortlessly.
 */
export function findNearestShapeVertexSnapTarget(
  hole: HoleDefinition,
  worldPos: Vec3Tuple,
  options: ShapeVertexSnapOptions = {}
): ShapeVertexSnapTarget | null {
  const vertexRadius = options.vertexRadius ?? 0.22;
  const edgeRadius = options.edgeRadius ?? 0.16;
  const maxDeltaY = options.maxDeltaY ?? 0.85;
  const includeBackdrop = options.includeBackdrop ?? false;
  const excludeId = options.excludePolygonId;
  const elevNodes = hole.elevationNodes ?? [];

  const liftY = (x: number, y: number, z: number): number =>
    elevNodes.length > 0 ? y + evalElevation(x, z, elevNodes) : y;

  let bestVertex: ShapeVertexSnapTarget | null = null;
  let bestEdge: ShapeVertexSnapTarget | null = null;

  const tryVertex = (
    kind: 'shape_vertex' | 'track_corner',
    ownerId: string,
    x: number,
    y: number,
    z: number
  ): void => {
    if (Math.abs(y - worldPos[1]) > maxDeltaY) return;
    const d = Math.hypot(worldPos[0] - x, worldPos[2] - z);
    if (d > vertexRadius) return;
    if (
      !bestVertex ||
      d < bestVertex.dist - 1e-4 ||
      (Math.abs(d - bestVertex.dist) <= 1e-4 &&
        kind === 'shape_vertex' &&
        bestVertex.kind !== 'shape_vertex')
    ) {
      bestVertex = {
        kind,
        position: [
          Number(x.toFixed(3)),
          Number(y.toFixed(3)),
          Number(z.toFixed(3)),
        ],
        ownerId,
        dist: d,
      };
    }
  };

  const trySegment = (
    kind: 'shape_edge' | 'track_edge',
    ownerId: string,
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number
  ): void => {
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-8) return;
    const t = Math.max(
      0,
      Math.min(1, ((worldPos[0] - ax) * dx + (worldPos[2] - az) * dz) / lenSq)
    );
    const cx = ax + dx * t;
    const cy = ay + (by - ay) * t;
    const cz = az + dz * t;
    if (Math.abs(cy - worldPos[1]) > maxDeltaY) return;
    const d = Math.hypot(worldPos[0] - cx, worldPos[2] - cz);
    if (d > edgeRadius) return;
    if (!bestEdge || d < bestEdge.dist) {
      bestEdge = {
        kind,
        position: [
          Number(cx.toFixed(3)),
          Number(cy.toFixed(3)),
          Number(cz.toFixed(3)),
        ],
        ownerId,
        dist: d,
      };
    }
  };

  // 1. Nearby polygons (vertices + straight/curved edges)
  for (const poly of hole.polygons) {
    if (poly.id === excludeId || poly.vertices.length === 0) continue;
    const isBackdrop = poly.surface === 'rough' || poly.surface === 'oob';
    if (isBackdrop && !includeBackdrop) continue;

    const tiltXSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    const polyNodes = poly.elevationNodes ?? [];
    const toWorld = (lx: number, lz: number, ly = 0): Vec3Tuple => {
      const wx = poly.position[0] + lx;
      const wz = poly.position[2] + lz;
      const localElev =
        polyNodes.length > 0 ? evalElevation(lx, lz, polyNodes) : 0;
      const wy = liftY(
        wx,
        poly.position[1] + ly + lx * tiltXSlope + lz * tiltZSlope + localElev,
        wz
      );
      return [wx, wy, wz];
    };

    // Original vertices -> shape_vertex targets
    for (let i = 0; i < poly.vertices.length; i++) {
      const v = poly.vertices[i];
      const w = toWorld(v.x, v.z, v.y ?? 0);
      tryVertex('shape_vertex', poly.id, w[0], w[1], w[2]);
    }

    // Perimeter lines (sampled curved edges when >= 3 verts, or single segment when 2 verts)
    if (poly.vertices.length >= 3) {
      const sampled = samplePolygonPerimeter(poly, 10);
      for (let i = 0; i < sampled.length; i++) {
        const a = sampled[i];
        const b = sampled[(i + 1) % sampled.length];
        const wa = toWorld(a.x, a.z, a.y);
        const wb = toWorld(b.x, b.z, b.y);
        trySegment('shape_edge', poly.id, wa[0], wa[1], wa[2], wb[0], wb[1], wb[2]);
      }
    } else if (poly.vertices.length === 2) {
      const a = poly.vertices[0];
      const b = poly.vertices[1];
      const wa = toWorld(a.x, a.z, a.y ?? 0);
      const wb = toWorld(b.x, b.z, b.y ?? 0);
      trySegment('shape_edge', poly.id, wa[0], wa[1], wa[2], wb[0], wb[1], wb[2]);
    }
  }

  // Helper to process a track's perimeter curb segments:
  // detects true corners (sharp turns >= 25 deg between consecutive segments or open endpoints)
  // as `track_corner` targets, while all segments act as `track_edge` projections.
  const processTrackSegments = (
    ownerId: string,
    segs: readonly CurbSegment[]
  ): void => {
    const valid: Array<{
      p0: Vec3Tuple;
      p1: Vec3Tuple;
      dx: number;
      dz: number;
      len: number;
    }> = [];
    for (const s of segs) {
      if (s.virtualOpen) continue;
      const p0: Vec3Tuple = [
        s.p0[0],
        liftY(s.p0[0], s.p0[1], s.p0[2]),
        s.p0[2],
      ];
      const p1: Vec3Tuple = [
        s.p1[0],
        liftY(s.p1[0], s.p1[1], s.p1[2]),
        s.p1[2],
      ];
      const dx = p1[0] - p0[0];
      const dz = p1[2] - p0[2];
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      valid.push({ p0, p1, dx: dx / len, dz: dz / len, len });
      trySegment('track_edge', ownerId, p0[0], p0[1], p0[2], p1[0], p1[1], p1[2]);
    }

    // Identify sharp corners (cos(25 deg) ≈ 0.906) so smooth curve tessellation points
    // snap smoothly to `track_edge` (0.16 m) instead of pulsing at every curve sample!
    const CORNER_COS_THRESHOLD = 0.906;
    for (let i = 0; i < valid.length; i++) {
      const a = valid[i];
      for (const endIdx of [0, 1] as const) {
        const pt = endIdx === 0 ? a.p0 : a.p1;
        // Outgoing direction from this endpoint along segment `a`
        const dirAx = endIdx === 0 ? a.dx : -a.dx;
        const dirAz = endIdx === 0 ? a.dz : -a.dz;
        let isSmoothContinuation = false;
        for (let j = 0; j < valid.length; j++) {
          if (i === j) continue;
          const b = valid[j];
          let dirBx = 0;
          let dirBz = 0;
          if (
            Math.hypot(pt[0] - b.p0[0], pt[2] - b.p0[2]) < 0.025 &&
            Math.abs(pt[1] - b.p0[1]) < 0.08
          ) {
            dirBx = b.dx;
            dirBz = b.dz;
          } else if (
            Math.hypot(pt[0] - b.p1[0], pt[2] - b.p1[2]) < 0.025 &&
            Math.abs(pt[1] - b.p1[1]) < 0.08
          ) {
            dirBx = -b.dx;
            dirBz = -b.dz;
          } else {
            continue;
          }
          // Opposite outgoing directions (dot ≈ -1) means smooth collinear continuation
          const dot = dirAx * dirBx + dirAz * dirBz;
          if (dot < -CORNER_COS_THRESHOLD) {
            isSmoothContinuation = true;
            break;
          }
        }
        if (!isSmoothContinuation) {
          tryVertex('track_corner', ownerId, pt[0], pt[1], pt[2]);
        }
      }
    }
  };

  // 2. Nearby modular track pieces
  for (const piece of hole.pieces) {
    const built = buildModularPiece(
      {
        ...piece,
        bumperLeft: true,
        bumperRight: true,
        bumperFront: true,
        bumperBack: true,
        bumperInner: true,
        bumperOuter: true,
      },
      { deferCurbs: true }
    );
    processTrackSegments(piece.id, built.curbSegments);
  }

  // 3. Nearby spline tracks (excluding rivers)
  for (const spline of hole.splines) {
    if (spline.profile === 'river') continue;
    const built = buildSplineTrack(
      {
        ...spline,
        startCapBumper: true,
        endCapBumper: true,
        points: spline.points.map((pt) => ({
          ...pt,
          leftBumper: true,
          rightBumper: true,
        })),
      },
      { deferCurbs: true }
    );
    processTrackSegments(spline.id, built.curbSegments);
  }

  return bestVertex ?? bestEdge;
}

export interface WallEdgeSnap {
  position: Vec3Tuple;
  ownerId: string;
  material: SurfaceMaterialId;
  dist: number;
}

/**
 * Collects all perimeter edges (both currently walled and open/un-walled) across
 * every playable modular piece, spline track, and polygon in the hole so the
 * Remove Wall / Add Wall Back tools snap cleanly to any course edge!
 */
export function collectAllHolePerimeterSegments(
  hole: HoleDefinition
): CurbSegment[] {
  const segs: CurbSegment[] = [];
  const elevNodes = hole.elevationNodes ?? [];

  const lift = (p: Vec3Tuple): Vec3Tuple =>
    elevNodes.length > 0
      ? [
          p[0],
          Number((p[1] + evalElevation(p[0], p[2], elevNodes)).toFixed(3)),
          p[2],
        ]
      : [Number(p[0].toFixed(3)), Number(p[1].toFixed(3)), Number(p[2].toFixed(3))];

  for (const piece of hole.pieces) {
    const built = buildModularPiece(
      {
        ...piece,
        bumperLeft: true,
        bumperRight: true,
        bumperFront: true,
        bumperBack: true,
        bumperInner: true,
        bumperOuter: true,
      },
      { deferCurbs: true }
    );
    for (const s of built.curbSegments) {
      if (s.virtualOpen) continue;
      segs.push({
        ...s,
        ownerId: piece.id,
        p0: lift(s.p0),
        p1: lift(s.p1),
      });
    }
  }

  for (const spline of hole.splines) {
    if (spline.profile === 'river' || spline.profile === 'walkway') continue;
    const built = buildSplineTrack(
      {
        ...spline,
        startCapBumper: true,
        endCapBumper: true,
        points: spline.points.map((pt) => ({
          ...pt,
          leftBumper: true,
          rightBumper: true,
        })),
      },
      { deferCurbs: true }
    );
    for (const s of built.curbSegments) {
      segs.push({
        ...s,
        ownerId: spline.id,
        p0: lift(s.p0),
        p1: lift(s.p1),
      });
    }
  }

  for (const poly of hole.polygons) {
    if (poly.surface === 'rough' || poly.surface === 'oob') continue;
    const built = buildPolygonSurface(
      {
        ...poly,
        vertices: poly.vertices.map((v) => ({ ...v, bumperToNext: true })),
      },
      { deferCurbs: true }
    );
    for (const s of built.curbSegments) {
      segs.push({
        ...s,
        ownerId: poly.id,
        p0: lift(s.p0),
        p1: lift(s.p1),
      });
    }
  }

  return segs;
}

/**
 * Snaps a clicked 3D position onto the nearest perimeter wall edge of any
 * playable course piece, spline, or polygon (with optional preference for the
 * same owner when picking Point B after Point A).
 */
export function snapPointToHoleWallEdge(
  hole: HoleDefinition,
  worldPos: Vec3Tuple,
  preferredOwnerId?: string,
  maxDist = 0.95
): WallEdgeSnap | null {
  const segs = collectAllHolePerimeterSegments(hole);
  let best: WallEdgeSnap | null = null;
  let bestScore = maxDist;

  for (const seg of segs) {
    const dx = seg.p1[0] - seg.p0[0];
    const dz = seg.p1[2] - seg.p0[2];
    const lenSq = dx * dx + dz * dz;
    const t =
      lenSq > 1e-8
        ? Math.max(
            0,
            Math.min(
              1,
              ((worldPos[0] - seg.p0[0]) * dx +
                (worldPos[2] - seg.p0[2]) * dz) /
                lenSq
            )
          )
        : 0;
    const cx = seg.p0[0] + dx * t;
    const cy = seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t;
    const cz = seg.p0[2] + dz * t;
    const dist = Math.hypot(worldPos[0] - cx, worldPos[2] - cz);
    if (dist > maxDist) continue;
    const ownerBonus =
      preferredOwnerId && seg.ownerId === preferredOwnerId ? -0.18 : 0;
    const score = dist + ownerBonus;
    if (score < bestScore) {
      bestScore = score;
      best = {
        position: [
          Number(cx.toFixed(3)),
          Number(cy.toFixed(3)),
          Number(cz.toFixed(3)),
        ],
        ownerId: seg.ownerId ?? '',
        material: seg.material,
        dist,
      };
    }
  }

  return best;
}

export function createWallOpeningBetweenPoints(
  pointA: Vec3Tuple,
  pointB: Vec3Tuple,
  ownerId?: string
): WallOpening {
  return {
    id: `wo-${Math.random().toString(36).slice(2, 6)}`,
    pointA: [
      Number(pointA[0].toFixed(3)),
      Number(pointA[1].toFixed(3)),
      Number(pointA[2].toFixed(3)),
    ],
    pointB: [
      Number(pointB[0].toFixed(3)),
      Number(pointB[1].toFixed(3)),
      Number(pointB[2].toFixed(3)),
    ],
    ...(ownerId ? { ownerId } : {}),
  };
}

/**
 * Restores a bumper wall between two points on a course piece:
 *  1. First trims, splits, or deletes any overlapping `WallOpening` so the
 *     piece's native perimeter bumper wall returns cleanly between A and B.
 *  2. If no opening overlapped, re-enables a matching disabled polygon edge
 *     (`bumperToNext = true`) or inserts a flush auto-joining bumper wall
 *     directly along A -> B!
 */
export function restoreWallBetweenPoints(
  hole: HoleDefinition,
  pointA: Vec3Tuple,
  pointB: Vec3Tuple,
  ownerId?: string,
  material: SurfaceMaterialId = 'wood_bumper'
): {
  action: 'restored_opening' | 'enabled_polygon_edge' | 'added_bumper';
  id?: string;
} {
  // 1. Check overlapping WallOpenings first
  const openings = hole.wallOpenings ?? [];
  if (openings.length > 0) {
    let modified = false;
    const nextOpenings: WallOpening[] = [];
    for (const op of openings) {
      if (ownerId && op.ownerId && op.ownerId !== ownerId) {
        nextOpenings.push(op);
        continue;
      }
      const dx = op.pointB[0] - op.pointA[0];
      const dz = op.pointB[2] - op.pointA[2];
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) {
        modified = true;
        continue;
      }
      const ux = dx / len;
      const uz = dz / len;
      const nx = -uz;
      const nz = ux;
      const perpA = Math.abs(
        (pointA[0] - op.pointA[0]) * nx + (pointA[2] - op.pointA[2]) * nz
      );
      const perpB = Math.abs(
        (pointB[0] - op.pointA[0]) * nx + (pointB[2] - op.pointA[2]) * nz
      );
      if (perpA > 0.55 && perpB > 0.55) {
        nextOpenings.push(op);
        continue;
      }
      const sA =
        ((pointA[0] - op.pointA[0]) * ux + (pointA[2] - op.pointA[2]) * uz) /
        len;
      const sB =
        ((pointB[0] - op.pointA[0]) * ux + (pointB[2] - op.pointA[2]) * uz) /
        len;
      const tLo = Math.max(0, Math.min(sA, sB));
      const tHi = Math.min(1, Math.max(sA, sB));
      if (tHi - tLo <= 0.02) {
        nextOpenings.push(op);
        continue;
      }

      modified = true;
      const lerpOp = (t: number): Vec3Tuple => [
        Number((op.pointA[0] + dx * t).toFixed(3)),
        Number((op.pointA[1] + (op.pointB[1] - op.pointA[1]) * t).toFixed(3)),
        Number((op.pointA[2] + dz * t).toFixed(3)),
      ];
      if (tLo <= 0.05 && tHi >= 0.95) {
        // Fully restored! Drop the opening completely
      } else if (tLo <= 0.05) {
        nextOpenings.push({ ...op, pointA: lerpOp(tHi) });
      } else if (tHi >= 0.95) {
        nextOpenings.push({ ...op, pointB: lerpOp(tLo) });
      } else {
        // Split into two openings leaving a restored wall segment right between A and B!
        nextOpenings.push({ ...op, pointB: lerpOp(tLo) });
        nextOpenings.push({
          id: `wo-${Math.random().toString(36).slice(2, 6)}`,
          pointA: lerpOp(tHi),
          pointB: [...op.pointB],
          ...(op.ownerId ? { ownerId: op.ownerId } : {}),
        });
      }
    }
    if (modified) {
      hole.wallOpenings = nextOpenings;
      return { action: 'restored_opening' };
    }
  }

  // 2. Check if A and B span a disabled polygon edge (`bumperToNext === false`)
  for (const poly of hole.polygons) {
    if (poly.surface === 'rough' || poly.surface === 'oob') continue;
    if (ownerId && poly.id !== ownerId) continue;
    const n = poly.vertices.length;
    for (let i = 0; i < n; i++) {
      const v0 = poly.vertices[i];
      if (resolvePolygonEdgeWallHeight(poly, v0) > 0.001) continue;
      const v1 = poly.vertices[(i + 1) % n];
      const w0x = poly.position[0] + v0.x;
      const w0z = poly.position[2] + v0.z;
      const w1x = poly.position[0] + v1.x;
      const w1z = poly.position[2] + v1.z;
      const matchDirect =
        Math.hypot(pointA[0] - w0x, pointA[2] - w0z) < 0.45 &&
        Math.hypot(pointB[0] - w1x, pointB[2] - w1z) < 0.45;
      const matchRev =
        Math.hypot(pointA[0] - w1x, pointA[2] - w1z) < 0.45 &&
        Math.hypot(pointB[0] - w0x, pointB[2] - w0z) < 0.45;
      if (matchDirect || matchRev) {
        v0.bumperToNext = true;
        v0.wallHeightToNext = poly.bumperHeight ?? 0.12;
        return { action: 'enabled_polygon_edge', id: poly.id };
      }
    }
  }

  // 3. Otherwise place a flush auto-joining bumper wall segment directly along A -> B!
  if (!hole.bumpers) {
    hole.bumpers = [];
  }
  const bm: BumperPath = {
    id: `bm-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'line',
    material,
    width: 0.11,
    height: 0.13,
    closed: false,
    points: [
      [
        Number(pointA[0].toFixed(3)),
        Number(pointA[1].toFixed(3)),
        Number(pointA[2].toFixed(3)),
      ],
      [
        Number(pointB[0].toFixed(3)),
        Number(pointB[1].toFixed(3)),
        Number(pointB[2].toFixed(3)),
      ],
    ],
  };
  hole.bumpers.push(bm);
  return { action: 'added_bumper', id: bm.id };
}

function pointToSegDistXZ(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): { dist: number; t: number } {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  const t =
    lenSq > 1e-8
      ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq))
      : 0;
  return { dist: Math.hypot(px - (ax + dx * t), pz - (az + dz * t)), t };
}

function pointInTriXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple
): boolean {
  const det = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
  if (Math.abs(det) < 1e-8) return false;
  const w1 = ((b[2] - c[2]) * (px - c[0]) + (c[0] - b[0]) * (pz - c[2])) / det;
  const w2 = ((c[2] - a[2]) * (px - c[0]) + (a[0] - c[0]) * (pz - c[2])) / det;
  const w3 = 1 - w1 - w2;
  return w1 >= -0.02 && w2 >= -0.02 && w3 >= -0.02;
}

/**
 * Resolves a 3D surface click anywhere on a hole back to the closest visible
 * editable object (Tee, Cup, Obstacle, Prop, Solid, Bumper Wall, Wall Opening,
 * Track Piece, Spline, or Polygon) using actual surface distance to `hitPos` so
 * higher/closer surfaces ALWAYS beat lower objects beneath them.
 */
export function pickHoleObjectAt(
  hole: HoleDefinition,
  hitPos: Vec3Tuple
): { selection: DesignerSelection; anchorPos: Vec3Tuple } | null {
  const [hx, hy, hz] = hitPos;
  const elevNodes = hole.elevationNodes ?? [];
  const holeElevAt = (x: number, z: number): number =>
    elevNodes.length > 0 ? evalElevation(x, z, elevNodes) : 0;

  let best: {
    selection: DesignerSelection;
    anchorPos: Vec3Tuple;
    score: number;
  } | null = null;

  const consider = (
    selection: DesignerSelection,
    anchorPos: Vec3Tuple,
    surfaceDist: number,
    priorityBias: number
  ): void => {
    const score = surfaceDist + priorityBias;
    if (!best || score < best.score) {
      best = { selection, anchorPos, score };
    }
  };

  // 1. Tee & Cups
  {
    const tdXZ = Math.hypot(hx - hole.tee.position[0], hz - hole.tee.position[2]);
    const tdY = Math.abs(hy - hole.tee.position[1]);
    if (tdXZ < 0.45 && tdY < 0.45) {
      consider(
        { kind: 'tee', id: 'tee' },
        [...hole.tee.position],
        tdY + tdXZ * 0.12,
        -0.04
      );
    }
    for (const cup of hole.cups) {
      const cdXZ = Math.hypot(hx - cup.position[0], hz - cup.position[2]);
      const cdY =
        hy < cup.position[1] - 0.15
          ? cup.position[1] - 0.15 - hy
          : hy > cup.position[1] + 0.9
            ? hy - (cup.position[1] + 0.9)
            : 0;
      if (cdXZ < 0.42 && cdY < 0.35) {
        consider(
          { kind: 'cup', id: cup.id },
          [...cup.position],
          cdY + cdXZ * 0.12,
          -0.04
        );
      }
    }
  }

  // 2. Obstacles
  for (const obs of hole.obstacles) {
    if (obs.kind === 'sliding_gate') {
      const spec = resolveSlidingGateSpec(obs);
      const rad = (spec.yawDeg * Math.PI) / 180;
      const rx = Math.cos(rad) * spec.postOffset;
      const rz = -Math.sin(rad) * spec.postOffset;
      const d = pointToSegDistXZ(
        hx,
        hz,
        spec.center[0] - rx,
        spec.center[2] - rz,
        spec.center[0] + rx,
        spec.center[2] + rz
      );
      const h = obs.height ?? 0.65;
      const dy =
        hy < spec.center[1]
          ? spec.center[1] - hy
          : hy > spec.center[1] + h
            ? hy - (spec.center[1] + h)
            : 0;
      if (d.dist < 0.35 && dy < 0.35) {
        consider(
          { kind: 'obstacle', id: obs.id },
          [...obs.position],
          Math.hypot(Math.max(0, d.dist - 0.12), dy),
          -0.015
        );
      }
      continue;
    }
    const maxR =
      obs.kind === 'rotating_sweeper'
        ? Math.max(0.4, obs.radius ?? 0.85)
        : obs.kind === 'rotating_windmill'
          ? 0.95
          : obs.kind === 'pendulum_blocker'
            ? 0.9
            : obs.radius !== undefined
              ? Math.max(0.28, obs.radius + 0.12)
              : Math.max(
                  0.35,
                  Math.hypot(
                    (obs.size?.[0] ?? 0.8) * 0.5,
                    (obs.size?.[2] ?? 0.4) * 0.5
                  ) + 0.1
                );
    const obsH =
      obs.kind === 'rotating_windmill'
        ? 1.9
        : obs.kind === 'pendulum_blocker'
          ? 1.6
          : (obs.height ?? obs.size?.[1] ?? 0.55);
    const dXZ = Math.hypot(hx - obs.position[0], hz - obs.position[2]);
    const dy =
      hy < obs.position[1]
        ? obs.position[1] - hy
        : hy > obs.position[1] + obsH
          ? hy - (obs.position[1] + obsH)
          : 0;
    if (dXZ <= maxR && dy < 0.35) {
      consider(
        { kind: 'obstacle', id: obs.id },
        [...obs.position],
        Math.hypot(Math.max(0, dXZ - maxR * 0.75), dy),
        -0.015
      );
    }
  }

  // 3. Props
  for (const prop of hole.props) {
    const sc =
      typeof prop.scale === 'number' ? prop.scale : (prop.scale?.[0] ?? 1);
    const maxR = Math.max(0.42, 0.55 * sc);
    const propH = Math.max(0.6, 2.0 * sc);
    const dXZ = Math.hypot(hx - prop.position[0], hz - prop.position[2]);
    const dy =
      hy < prop.position[1]
        ? prop.position[1] - hy
        : hy > prop.position[1] + propH
          ? hy - (prop.position[1] + propH)
          : 0;
    if (dXZ <= maxR && dy < 0.35) {
      consider(
        { kind: 'prop', id: prop.id },
        [...prop.position],
        Math.hypot(Math.max(0, dXZ - maxR * 0.7), dy),
        -0.015
      );
    }
  }

  // 3b. Solids (exact oriented bounding box distance — never swallows greens above!)
  for (const solid of hole.solids ?? []) {
    const obb = distanceToSolidObb(solid, hitPos);
    if (obb.dist <= 0.14) {
      consider(
        { kind: 'solid', id: solid.id },
        [...solid.position],
        obb.dist,
        0.005
      );
    }
  }

  // 4. Standalone Bumper Walls
  if (hole.bumpers) {
    for (const bm of hole.bumpers) {
      const segs = bm.closed ? bm.points.length : bm.points.length - 1;
      for (let i = 0; i < segs; i++) {
        const a = bm.points[i];
        const b = bm.points[(i + 1) % bm.points.length];
        const d = pointToSegDistXZ(hx, hz, a[0], a[2], b[0], b[2]);
        const segY = a[1] + (b[1] - a[1]) * d.t;
        const bmH = bm.height ?? 0.18;
        const dy =
          hy < segY
            ? segY - hy
            : hy > segY + bmH
              ? hy - (segY + bmH)
              : 0;
        if (d.dist < 0.25 && dy < 0.28) {
          consider(
            { kind: 'bumper', id: bm.id },
            getBumperHandlePosition(bm),
            Math.hypot(Math.max(0, d.dist - 0.08), dy),
            -0.015
          );
        }
      }
    }
  }

  // 4b. Wall Openings
  if (hole.wallOpenings) {
    for (const op of hole.wallOpenings) {
      const d = pointToSegDistXZ(
        hx,
        hz,
        op.pointA[0],
        op.pointA[2],
        op.pointB[0],
        op.pointB[2]
      );
      const segY = op.pointA[1] + (op.pointB[1] - op.pointA[1]) * d.t;
      const dy = Math.abs(hy - segY);
      if (d.dist < 0.28 && dy < 0.35) {
        consider(
          { kind: 'wall_opening', id: op.id },
          [
            (op.pointA[0] + op.pointB[0]) * 0.5,
            segY,
            (op.pointA[2] + op.pointB[2]) * 0.5,
          ],
          Math.hypot(d.dist * 0.5, dy),
          -0.015
        );
      }
    }
  }

  // 5. Modular Track Pieces (exact barycentric triangle Y + hole sculpt elevation)
  const hElev = holeElevAt(hx, hz);
  for (const piece of hole.pieces) {
    const built = buildModularPiece(piece, { deferCurbs: true });
    let minDy = Infinity;
    for (const tri of built.surfaceTriangles) {
      if (tri.normal[1] < 0.2) continue;
      if (!pointInTriXZ(hx, hz, tri.a, tri.b, tri.c)) continue;
      const det =
        (tri.b[2] - tri.c[2]) * (tri.a[0] - tri.c[0]) +
        (tri.c[0] - tri.b[0]) * (tri.a[2] - tri.c[2]);
      let ty = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
      if (Math.abs(det) > 1e-8) {
        const w1 =
          ((tri.b[2] - tri.c[2]) * (hx - tri.c[0]) +
            (tri.c[0] - tri.b[0]) * (hz - tri.c[2])) /
          det;
        const w2 =
          ((tri.c[2] - tri.a[2]) * (hx - tri.c[0]) +
            (tri.a[0] - tri.c[0]) * (hz - tri.c[2])) /
          det;
        const w3 = 1 - w1 - w2;
        ty = w1 * tri.a[1] + w2 * tri.b[1] + w3 * tri.c[1];
      }
      const dy = Math.abs(hy - (ty + hElev));
      if (dy < minDy) minDy = dy;
    }
    if (minDy < 0.65) {
      consider({ kind: 'piece', id: piece.id }, [...piece.position], minDy, 0);
    }
  }

  // 6. Splines
  for (const sp of hole.splines) {
    const segs = sp.closed ? sp.points.length : sp.points.length - 1;
    let bestSpDist = Infinity;
    for (let i = 0; i < segs; i++) {
      const a = sp.points[i];
      const b = sp.points[(i + 1) % sp.points.length];
      const d = pointToSegDistXZ(
        hx,
        hz,
        a.position[0],
        a.position[2],
        b.position[0],
        b.position[2]
      );
      const hw = (a.width + b.width) * 0.275;
      const segY = a.position[1] + (b.position[1] - a.position[1]) * d.t + hElev;
      const dy = Math.abs(hy - segY);
      if (d.dist <= Math.max(0.45, hw) && dy < 0.85) {
        const score = dy + Math.max(0, d.dist - hw * 0.85);
        if (score < bestSpDist) bestSpDist = score;
      }
    }
    if (bestSpDist < Infinity) {
      consider(
        { kind: 'spline', id: sp.id },
        getSplineHandlePosition(sp),
        bestSpDist,
        0
      );
    }
  }

  // 7. Polygons (exact sampled local slope + tilt + elevation; flush overlays beat greens beat rough islands)
  for (const poly of hole.polygons) {
    const sampled = samplePolygonPerimeter(poly);
    if (sampled.length < 3) continue;
    const lx = hx - poly.position[0];
    const lz = hz - poly.position[2];
    if (!pointInPolygon2D(lx, lz, sampled)) continue;
    const isBackdrop = poly.surface === 'rough' || poly.surface === 'oob';
    const isFlush = (poly.thickness ?? 0.4) <= 0.01;
    const tiltXSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    const localElev =
      poly.elevationNodes && poly.elevationNodes.length > 0
        ? evalElevation(lx, lz, poly.elevationNodes)
        : 0;
    const surfY =
      poly.position[1] +
      samplePolygonSurfaceLocalY(poly, lx, lz) +
      lx * tiltXSlope +
      lz * tiltZSlope +
      localElev +
      (isBackdrop ? 0 : hElev);
    const dy = Math.abs(hy - surfY);
    if (dy < 0.95) {
      const bias = isFlush ? -0.03 : isBackdrop ? 0.18 : 0;
      consider(
        { kind: 'polygon', id: poly.id },
        getPolygonHandlePosition(poly),
        dy,
        bias
      );
    }
  }

  if (!best) return null;
  const winner = best as {
    selection: DesignerSelection;
    anchorPos: Vec3Tuple;
    score: number;
  };
  return { selection: winner.selection, anchorPos: winner.anchorPos };
}

/**
 * Returns a concise human-readable label for a hovered or selected object in the Designer.
 */
export function describeHoleSelection(
  hole: HoleDefinition,
  sel: DesignerSelection
): string {
  switch (sel.kind) {
    case 'tee':
      return 'Tee Pad';
    case 'cup':
      return 'Cup / Flag';
    case 'group': {
      const g = hole.groups?.find((x) => x.id === sel.id);
      return g ? `Group: ${g.name}` : 'Group';
    }
    case 'piece': {
      const p = hole.pieces.find((x) => x.id === sel.id);
      if (!p) return 'Track Piece';
      if (p.kind === 'green_pad') return 'Green Pad';
      if (p.kind === 'walkway_connector') return 'Walkway Hub';
      const ang = Math.abs(p.angleDeg ?? (p.kind === 'curve' ? 90 : 0));
      return ang > 0.5 ? 'Curved Track' : 'Track Segment';
    }
    case 'spline':
    case 'spline_point': {
      const sp = hole.splines.find((x) => x.id === sel.id);
      const prof = sp?.profile;
      const base =
        prof === 'river'
          ? sp?.surface === 'lava'
            ? 'Lava River'
            : 'River'
          : prof === 'walkway'
            ? 'Walkway'
            : prof === 'tube'
              ? 'Pipe / Tube'
              : prof === 'half_pipe'
                ? 'Half-Pipe'
                : prof === 'cliff_ledge'
                  ? 'Cliff Ledge'
                  : 'Spline Path';
      return sel.kind === 'spline_point' && sel.subIndex !== undefined
        ? `${base} Pt #${sel.subIndex + 1}`
        : base;
    }
    case 'polygon':
    case 'polygon_vertex':
    case 'polygon_curve':
    case 'polygon_interior': {
      const poly = hole.polygons.find((x) => x.id === sel.id);
      const surf = poly?.surface;
      const base =
        surf === 'rough'
          ? 'Island / Cliff'
          : surf === 'sand'
            ? 'Sand Trap'
            : surf === 'ice'
              ? 'Ice Surface'
              : surf === 'water'
                ? 'Water Pond'
                : surf === 'lava'
                  ? 'Lava Pond'
                  : surf === 'boost'
                    ? 'Boost Pad'
                    : surf === 'dirt'
                      ? 'Dirt Path'
                      : 'Fairway Shape';
      return sel.kind === 'polygon_vertex' && sel.subIndex !== undefined
        ? `${base} Vertex #${sel.subIndex + 1}`
        : sel.kind === 'polygon_interior' && sel.subIndex !== undefined
          ? `${base} Interior Pt #${sel.subIndex + 1}`
          : sel.kind === 'polygon_curve'
            ? `${base} Curve Handle`
            : base;
    }
    case 'bumper':
    case 'bumper_point':
      return sel.kind === 'bumper_point' ? 'Bumper Wall Point' : 'Bumper Wall';
    case 'wall_opening':
    case 'wall_opening_a':
    case 'wall_opening_b':
      return 'Wall Opening';
    case 'obstacle':
    case 'obstacle_point': {
      const o = hole.obstacles.find((x) => x.id === sel.id);
      return o ? o.kind.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Obstacle';
    }
    case 'prop': {
      const pr = hole.props.find((x) => x.id === sel.id);
      return pr ? pr.kind.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : 'Prop';
    }
    case 'solid': {
      const s = hole.solids?.find((x) => x.id === sel.id);
      return s ? `Solid ${s.shape.charAt(0).toUpperCase()}${s.shape.slice(1)}` : 'Solid';
    }
    case 'hole_elevation':
    case 'elevation':
      return 'Elevation Sculpt Node';
    case 'motion_node':
      return `Motion Keyframe #${(sel.subIndex ?? 0) + 1}`;
  }
}

export type DesignerObjectFilter =
  | 'all'
  | 'tracks'
  | 'shapes'
  | 'animated'
  | 'obstacles'
  | 'solids'
  | 'props'
  | 'groups'
  | 'other';

export interface HoleObjectListEntry {
  key: string;
  selection: DesignerSelection;
  icon: string;
  label: string;
  category: Exclude<DesignerObjectFilter, 'all' | 'animated'>;
  animated: boolean;
  locked: boolean;
  sublabel?: string;
  /** Nesting indentation depth when listed under a parent group in 'all' view or Group Members panel */
  depth?: number;
  parentGroupId?: string;
}

const BUILTIN_ANIMATED_OBSTACLE_KINDS = new Set<ObstacleKind>([
  'rotating_windmill',
  'sliding_gate',
  'pendulum_blocker',
  'rotating_sweeper',
]);

function buildRawHoleObjectEntries(hole: HoleDefinition): HoleObjectListEntry[] {
  const raw: HoleObjectListEntry[] = [];

  const teeSel: DesignerSelection = { kind: 'tee', id: 'tee' };
  raw.push({
    key: 'tee:tee',
    selection: teeSel,
    icon: '🟢',
    label: 'Tee Pad',
    category: 'other',
    animated: false,
    locked: isSelectionLocked(hole, teeSel),
  });

  for (let i = 0; i < hole.cups.length; i++) {
    const cup = hole.cups[i];
    const sel: DesignerSelection = { kind: 'cup', id: cup.id };
    raw.push({
      key: `cup:${cup.id}`,
      selection: sel,
      icon: '🚩',
      label: hole.cups.length > 1 ? `Cup #${i + 1}` : 'Cup / Flag',
      category: 'other',
      animated: false,
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const grp of hole.groups ?? []) {
    const sel: DesignerSelection = { kind: 'group', id: grp.id };
    raw.push({
      key: `group:${grp.id}`,
      selection: sel,
      icon: '📦',
      label: grp.name || 'Group',
      category: 'groups',
      animated: hasActiveMotionPath(grp.motion),
      locked: isSelectionLocked(hole, sel),
      sublabel: `${grp.memberIds.length} item${grp.memberIds.length === 1 ? '' : 's'}`,
    });
  }

  for (const piece of hole.pieces) {
    const sel: DesignerSelection = { kind: 'piece', id: piece.id };
    raw.push({
      key: `piece:${piece.id}`,
      selection: sel,
      icon: '🧱',
      label: describeHoleSelection(hole, sel),
      category: 'tracks',
      animated: hasActiveMotionPath(piece.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const sp of hole.splines) {
    const sel: DesignerSelection = { kind: 'spline', id: sp.id };
    raw.push({
      key: `spline:${sp.id}`,
      selection: sel,
      icon: '〰',
      label: describeHoleSelection(hole, sel),
      category: 'tracks',
      animated: hasActiveMotionPath(sp.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const poly of hole.polygons) {
    const sel: DesignerSelection = { kind: 'polygon', id: poly.id };
    raw.push({
      key: `polygon:${poly.id}`,
      selection: sel,
      icon: '⬟',
      label: describeHoleSelection(hole, sel),
      category: 'shapes',
      animated: hasActiveMotionPath(poly.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const obs of hole.obstacles) {
    const sel: DesignerSelection = { kind: 'obstacle', id: obs.id };
    raw.push({
      key: `obstacle:${obs.id}`,
      selection: sel,
      icon: '🚧',
      label: describeHoleSelection(hole, sel),
      category: 'obstacles',
      animated:
        hasActiveMotionPath(obs.motion) ||
        BUILTIN_ANIMATED_OBSTACLE_KINDS.has(obs.kind),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const solid of hole.solids ?? []) {
    const sel: DesignerSelection = { kind: 'solid', id: solid.id };
    raw.push({
      key: `solid:${solid.id}`,
      selection: sel,
      icon: '🧊',
      label: describeHoleSelection(hole, sel),
      category: 'solids',
      animated: hasActiveMotionPath(solid.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const prop of hole.props) {
    const sel: DesignerSelection = { kind: 'prop', id: prop.id };
    raw.push({
      key: `prop:${prop.id}`,
      selection: sel,
      icon: '🌴',
      label: describeHoleSelection(hole, sel),
      category: 'props',
      animated: hasActiveMotionPath(prop.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const bm of hole.bumpers ?? []) {
    const sel: DesignerSelection = { kind: 'bumper', id: bm.id };
    raw.push({
      key: `bumper:${bm.id}`,
      selection: sel,
      icon: '🪵',
      label: describeHoleSelection(hole, sel),
      category: 'other',
      animated: hasActiveMotionPath(bm.motion),
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (const op of hole.wallOpenings ?? []) {
    const sel: DesignerSelection = { kind: 'wall_opening', id: op.id };
    raw.push({
      key: `wall_opening:${op.id}`,
      selection: sel,
      icon: '✂',
      label: describeHoleSelection(hole, sel),
      category: 'other',
      animated: false,
      locked: isSelectionLocked(hole, sel),
    });
  }

  for (let i = 0; i < (hole.elevationNodes?.length ?? 0); i++) {
    const sel: DesignerSelection = {
      kind: 'hole_elevation',
      id: 'hole',
      subIndex: i,
    };
    raw.push({
      key: `hole_elevation:hole:${i}`,
      selection: sel,
      icon: '⛰',
      label: `Elevation Sculpt #${i + 1}`,
      category: 'other',
      animated: false,
      locked: false,
    });
  }

  // Disambiguate duplicate labels with #1, #2, ...
  const totals = new Map<string, number>();
  for (const item of raw) {
    totals.set(item.label, (totals.get(item.label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  for (const item of raw) {
    if ((totals.get(item.label) ?? 0) > 1) {
      const idx = (seen.get(item.label) ?? 0) + 1;
      seen.set(item.label, idx);
      item.label = `${item.label} #${idx}`;
    }
  }

  return raw;
}

/**
 * Lists every editable object in a hole for the Designer Objects panel,
 * supporting category/animation filtering, automatic numbering of duplicates,
 * and nested group hierarchy in the `'all'` view.
 */
export function listHoleSceneObjects(
  hole: HoleDefinition,
  filter: DesignerObjectFilter = 'all'
): HoleObjectListEntry[] {
  const raw = buildRawHoleObjectEntries(hole);

  if (filter === 'animated') return raw.filter((item) => item.animated);
  if (filter !== 'all') return raw.filter((item) => item.category === filter);

  const groups = hole.groups ?? [];
  if (groups.length === 0) return raw;

  // Organize grouped members indented directly beneath their parent group!
  const byId = new Map<string, HoleObjectListEntry>();
  for (const entry of raw) {
    if (entry.selection.kind !== 'hole_elevation' && entry.selection.kind !== 'tee') {
      byId.set(entry.selection.id, entry);
    }
  }
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const groupedIds = new Set<string>();
  for (const g of groups) {
    for (const mid of g.memberIds) groupedIds.add(mid);
  }

  const ordered: HoleObjectListEntry[] = [];
  const emitted = new Set<string>();

  const emitGroupTree = (
    groupId: string,
    depth: number,
    parentGroupId?: string
  ): void => {
    if (emitted.has(`group:${groupId}`)) return;
    const entry = byId.get(groupId);
    if (!entry) return;
    emitted.add(entry.key);
    ordered.push({ ...entry, depth, parentGroupId });
    const grp = groupById.get(groupId);
    if (!grp) return;
    for (const mid of grp.memberIds) {
      if (groupById.has(mid)) {
        emitGroupTree(mid, depth + 1, groupId);
      } else {
        const mEntry = byId.get(mid);
        if (mEntry && !emitted.has(mEntry.key)) {
          emitted.add(mEntry.key);
          ordered.push({ ...mEntry, depth: depth + 1, parentGroupId: groupId });
        }
      }
    }
  };

  for (const entry of raw) {
    if (emitted.has(entry.key)) continue;
    const isGroupable =
      entry.selection.kind !== 'hole_elevation' &&
      entry.selection.kind !== 'tee' &&
      entry.selection.kind !== 'cup';
    if (isGroupable && groupedIds.has(entry.selection.id)) {
      // Will be emitted under its parent group
      continue;
    }
    if (entry.selection.kind === 'group') {
      emitGroupTree(entry.selection.id, 0);
    } else {
      emitted.add(entry.key);
      ordered.push({ ...entry, depth: 0 });
    }
  }

  // Fallback for any orphaned/cyclic group entries so nothing is ever hidden
  for (const entry of raw) {
    if (!emitted.has(entry.key)) {
      emitted.add(entry.key);
      ordered.push({ ...entry, depth: 0 });
    }
  }

  return ordered;
}

/**
 * Returns the ordered member list (including nested child groups) for a specific
 * `DesignerGroup`, used by the left-rail "Group Members" panel when a group is selected.
 */
export function listGroupMemberEntries(
  hole: HoleDefinition,
  groupId: string
): HoleObjectListEntry[] {
  const groups = hole.groups ?? [];
  const rootGroup = groups.find((g) => g.id === groupId);
  if (!rootGroup) return [];

  const raw = buildRawHoleObjectEntries(hole);
  const byId = new Map<string, HoleObjectListEntry>();
  for (const entry of raw) {
    if (entry.selection.kind !== 'hole_elevation' && entry.selection.kind !== 'tee') {
      byId.set(entry.selection.id, entry);
    }
  }
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const result: HoleObjectListEntry[] = [];
  const visited = new Set<string>([groupId]);

  const walk = (grp: (typeof groups)[number], depth: number): void => {
    for (const mid of grp.memberIds) {
      if (visited.has(mid)) continue;
      visited.add(mid);
      const entry = byId.get(mid);
      if (!entry) continue;
      result.push({ ...entry, depth, parentGroupId: grp.id });
      const childGrp = groupById.get(mid);
      if (childGrp) {
        walk(childGrp, depth + 1);
      }
    }
  };
  walk(rootGroup, 0);
  return result;
}

const CONVERTIBLE_OBSTACLE_KINDS = new Set<ObstacleKind>([
  'wedge_ramp',
  'bank_ramp',
  'dome_bump',
  'boost_pad',
  'bumper_block',
  'bumper_cylinder',
  'bumper_pin',
  'bounce_rock',
]);

/**
 * Returns true if the selected entity can be converted into an editable
 * `PolygonSurface` shape with vertices (pieces, splines, solids, and static obstacles).
 */
export function canConvertSelectionToPolygon(
  hole: HoleDefinition,
  sel: DesignerSelection | null
): boolean {
  if (!sel) return false;
  if (sel.kind === 'piece') {
    return hole.pieces.some((p) => p.id === sel.id);
  }
  if (sel.kind === 'spline' || sel.kind === 'spline_point') {
    const sp = hole.splines.find((s) => s.id === sel.id);
    if (!sp) return false;
    return !isPipeSplineProfile(sp.profile);
  }
  if (sel.kind === 'solid') {
    return Boolean(hole.solids?.some((s) => s.id === sel.id));
  }
  if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
    const obs = hole.obstacles.find((o) => o.id === sel.id);
    return Boolean(obs && CONVERTIBLE_OBSTACLE_KINDS.has(obs.kind));
  }
  return false;
}

function r3(v: number): number {
  return Number(v.toFixed(3));
}

function buildPolygonFromWorldVertices(
  id: string,
  worldVerts: Array<{
    x: number;
    y: number;
    z: number;
    bumperToNext?: boolean;
    wallHeightToNext?: number;
    smooth?: boolean;
  }>,
  opts: {
    surface: SurfaceMaterialId;
    thickness: number;
    bumperMaterial?: SurfaceMaterialId;
    bumperHeight?: number;
    bumperWidth?: number;
    recessionDepth?: number;
    bankStyle?: PolygonSurface['bankStyle'];
    walkable?: boolean;
    color?: string;
    anchorId?: string;
    motion?: PolygonSurface['motion'];
    locked?: boolean;
    interiorWorldPoints?: Array<{ x: number; y: number; z: number; smooth?: boolean }>;
  }
): PolygonSurface | null {
  // Remove near-duplicate consecutive vertices in XZ
  const cleaned: typeof worldVerts = [];
  for (let i = 0; i < worldVerts.length; i++) {
    const cur = worldVerts[i];
    const prev = cleaned[cleaned.length - 1];
    if (prev && Math.hypot(cur.x - prev.x, cur.z - prev.z) < 0.015) {
      continue;
    }
    cleaned.push(cur);
  }
  if (
    cleaned.length > 3 &&
    Math.hypot(
      cleaned[0].x - cleaned[cleaned.length - 1].x,
      cleaned[0].z - cleaned[cleaned.length - 1].z
    ) < 0.015
  ) {
    cleaned.pop();
  }
  if (cleaned.length < 3) return null;

  let cx = 0;
  let cy = 0;
  let cz = 0;
  for (const v of cleaned) {
    cx += v.x;
    cy += v.y;
    cz += v.z;
  }
  cx /= cleaned.length;
  cy /= cleaned.length;
  cz /= cleaned.length;

  const pos: Vec3Tuple = [r3(cx), r3(cy), r3(cz)];
  const vertices: PolygonVertex[] = cleaned.map((v) => {
    const dy = r3(v.y - pos[1]);
    return {
      x: r3(v.x - pos[0]),
      z: r3(v.z - pos[2]),
      ...(Math.abs(dy) > 0.002 ? { y: dy } : {}),
      ...(v.smooth ? { smooth: true } : {}),
      ...(v.bumperToNext ? { bumperToNext: true } : {}),
      ...(v.wallHeightToNext !== undefined
        ? { wallHeightToNext: r3(v.wallHeightToNext) }
        : {}),
    };
  });

  const interiorPoints: PolygonInteriorPoint[] | undefined =
    opts.interiorWorldPoints && opts.interiorWorldPoints.length > 0
      ? opts.interiorWorldPoints.map((pt) => {
          const dy = r3(pt.y - pos[1]);
          return {
            x: r3(pt.x - pos[0]),
            z: r3(pt.z - pos[2]),
            ...(Math.abs(dy) > 0.002 ? { y: dy } : {}),
            ...(pt.smooth ? { smooth: true } : {}),
          };
        })
      : undefined;

  return {
    id,
    position: pos,
    surface: opts.surface,
    thickness: r3(Math.max(0, opts.thickness)),
    ...(opts.bumperMaterial ? { bumperMaterial: opts.bumperMaterial } : {}),
    ...(opts.bumperHeight !== undefined
      ? { bumperHeight: r3(opts.bumperHeight) }
      : {}),
    ...(opts.bumperWidth !== undefined
      ? { bumperWidth: r3(opts.bumperWidth) }
      : {}),
    ...(opts.recessionDepth !== undefined
      ? { recessionDepth: opts.recessionDepth }
      : {}),
    ...(opts.bankStyle ? { bankStyle: opts.bankStyle } : {}),
    ...(opts.walkable === false ? { walkable: false } : {}),
    ...(opts.color ? { color: opts.color } : {}),
    ...(opts.anchorId ? { anchorId: opts.anchorId } : {}),
    ...(opts.motion ? { motion: JSON.parse(JSON.stringify(opts.motion)) } : {}),
    ...(opts.locked ? { locked: true } : {}),
    vertices,
    ...(interiorPoints ? { interiorPoints } : {}),
  };
}

function convertPieceToPolygon(
  piece: ModularPieceInstance,
  newId: string
): PolygonSurface | null {
  const yawRad = (piece.yawDeg * Math.PI) / 180;
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);
  const [ox, oy, oz] = piece.position;
  const toW = (lx: number, ly: number, lz: number): { x: number; y: number; z: number } => ({
    x: ox + lx * cosY + lz * sinY,
    y: oy + ly,
    z: oz - lx * sinY + lz * cosY,
  });

  const surface: SurfaceMaterialId =
    piece.surface ?? (piece.kind === 'walkway_connector' ? 'wood_bumper' : 'fairway');
  const bumperMat: SurfaceMaterialId = piece.bumperMaterial ?? 'wood_bumper';
  const bumperH = piece.bumperHeight ?? 0.12;
  const bumperW = piece.bumperWidth ?? 0.08;
  const thickness = piece.thickness ?? 0.35;

  if (piece.kind === 'green_pad') {
    const w = piece.width ?? 3.0;
    const l = piece.length ?? w;
    const shape = piece.shape ?? 'octagon';
    const openSet = new Set(piece.openEdges ?? []);
    const worldVerts: Array<{ x: number; y: number; z: number; bumperToNext?: boolean }> = [];
    if (shape === 'rect') {
      const hw = w * 0.5;
      const hl = l * 0.5;
      const corners: Array<[number, number]> = [
        [-hw, hl],
        [hw, hl],
        [hw, -hl],
        [-hw, -hl],
      ];
      for (let i = 0; i < corners.length; i++) {
        const p = toW(corners[i][0], 0, corners[i][1]);
        worldVerts.push({ ...p, bumperToNext: !openSet.has(i) });
      }
    } else {
      const sides = shape === 'circle' ? 14 : 8;
      const rx = w * 0.5;
      const rz = l * 0.5;
      for (let i = 0; i < sides; i++) {
        const a = (i / sides) * Math.PI * 2 + Math.PI / sides;
        const p = toW(Math.cos(a) * rx, 0, Math.sin(a) * rz);
        worldVerts.push({ ...p, bumperToNext: !openSet.has(i) });
      }
    }
    return buildPolygonFromWorldVertices(newId, worldVerts, {
      surface,
      thickness,
      bumperMaterial: bumperMat,
      bumperHeight: bumperH,
      bumperWidth: bumperW,
      walkable: piece.walkable,
      color: piece.color,
      anchorId: piece.anchorId,
      motion: piece.motion,
      locked: piece.locked,
    });
  }

  if (piece.kind === 'walkway_connector') {
    const w = Math.max(0.5, piece.width ?? 1.35);
    const l = Math.max(0.5, piece.length ?? w);
    const hw = w * 0.5;
    const hl = l * 0.5;
    const worldVerts = [
      toW(-hw, 0, hl),
      toW(hw, 0, hl),
      toW(hw, 0, -hl),
      toW(-hw, 0, -hl),
    ].map((p) => ({ ...p, bumperToNext: false }));
    return buildPolygonFromWorldVertices(newId, worldVerts, {
      surface,
      thickness: 0.16,
      bumperMaterial: bumperMat,
      bumperHeight: bumperH,
      bumperWidth: bumperW,
      walkable: piece.walkable,
      color: piece.color,
      anchorId: piece.anchorId,
      motion: piece.motion,
      locked: piece.locked,
    });
  }

  // Straight, tee_pad, ramp, bridge, hill, or curve
  const width = piece.width ?? 1.8;
  const hw = width * 0.5;
  const angleDeg = piece.angleDeg ?? (piece.kind === 'curve' ? 90 : 0);
  const deltaY = piece.deltaY ?? (piece.kind === 'ramp' ? 0.45 : 0);
  const peakHeight = piece.peakHeight ?? (piece.kind === 'hill' ? 0.35 : 0);
  const bankRad = ((piece.bankDeg ?? 0) * Math.PI) / 180;
  const hasLeft =
    piece.bumperLeft ?? piece.bumperOuter ?? piece.kind !== 'bridge';
  const hasRight =
    piece.bumperRight ?? piece.bumperInner ?? piece.kind !== 'bridge';
  const hasBack = piece.bumperBack ?? piece.kind === 'tee_pad';
  const hasFront = piece.bumperFront ?? false;

  const evalProfileY = (t: number): number => {
    const prof = piece.slopeProfile ?? (piece.kind === 'hill' ? 'hill' : 'smooth');
    let y = 0;
    if (prof === 'linear') {
      y = deltaY * t;
    } else if (prof === 'launch_quarter') {
      y = deltaY * (1 - Math.cos(t * Math.PI * 0.5));
    } else {
      const s = t * t * (3 - 2 * t);
      y = deltaY * s;
    }
    if (Math.abs(peakHeight) > 1e-4) {
      y += peakHeight * Math.sin(t * Math.PI);
    }
    return y;
  };

  const leftPts: Array<{ x: number; y: number; z: number; smooth?: boolean }> = [];
  const rightPts: Array<{ x: number; y: number; z: number; smooth?: boolean }> = [];
  const bankDy = Math.sin(bankRad) * hw;

  if (Math.abs(angleDeg) >= 1) {
    const r = Math.max(hw + 0.15, piece.radius ?? 2.4);
    const totalRad = (angleDeg * Math.PI) / 180;
    const sign = totalRad >= 0 ? 1 : -1;
    const absDeg = Math.abs(angleDeg);
    const steps = Math.max(4, Math.min(12, Math.round(absDeg / 18)));
    const isSmooth = Math.abs(deltaY) > 0.01 || Math.abs(peakHeight) > 0.01;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const a = t * totalRad;
      const cy = evalProfileY(t);
      // Curve center sits at local x = sign * r, z = 0; entry at (0, 0) moving along -Z
      const cxLocal = sign * r * (1 - Math.cos(a));
      const czLocal = -r * Math.sin(Math.abs(a));
      // Outward radial direction from curve center
      const rx = -sign * Math.cos(a);
      const rz = -Math.sin(Math.abs(a));
      // Left vector (facing along tangent)
      const lxDir = sign >= 0 ? rx : -rx;
      const lzDir = sign >= 0 ? rz : -rz;
      leftPts.push({
        ...toW(cxLocal + lxDir * hw, cy + bankDy, czLocal + lzDir * hw),
        smooth: isSmooth,
      });
      rightPts.push({
        ...toW(cxLocal - lxDir * hw, cy - bankDy, czLocal - lzDir * hw),
        smooth: isSmooth,
      });
    }
  } else {
    const len = piece.length ?? (piece.kind === 'tee_pad' ? 1.8 : 2.6);
    const skew = piece.skew ?? 0;
    const isCurvedY =
      Math.abs(peakHeight) > 0.01 ||
      (Math.abs(deltaY) > 0.01 && (piece.slopeProfile ?? 'smooth') !== 'linear');
    const steps = isCurvedY ? 6 : 1;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const cy = evalProfileY(t);
      const cxLocal = skew * t;
      const czLocal = -len * t;
      leftPts.push({
        ...toW(cxLocal - hw, cy + bankDy, czLocal),
        smooth: isCurvedY,
      });
      rightPts.push({
        ...toW(cxLocal + hw, cy - bankDy, czLocal),
        smooth: isCurvedY,
      });
    }
  }

  // Loop: left[0..N] -> right[N..0]
  const worldVerts: Array<{
    x: number;
    y: number;
    z: number;
    bumperToNext?: boolean;
    smooth?: boolean;
  }> = [];
  for (let i = 0; i < leftPts.length; i++) {
    const isLastLeft = i === leftPts.length - 1;
    worldVerts.push({
      ...leftPts[i],
      bumperToNext: isLastLeft ? hasFront : hasLeft,
    });
  }
  for (let i = rightPts.length - 1; i >= 0; i--) {
    const isLastRight = i === 0;
    worldVerts.push({
      ...rightPts[i],
      bumperToNext: isLastRight ? hasBack : hasRight,
    });
  }

  return buildPolygonFromWorldVertices(newId, worldVerts, {
    surface,
    thickness,
    bumperMaterial: bumperMat,
    bumperHeight: bumperH,
    bumperWidth: bumperW,
    walkable: piece.walkable,
    color: piece.color,
    anchorId: piece.anchorId,
    motion: piece.motion,
    locked: piece.locked,
  });
}

function convertSplineToPolygon(
  spline: SplineTrack,
  newId: string
): PolygonSurface | null {
  if (spline.points.length < 2 || isPipeSplineProfile(spline.profile)) {
    return null;
  }
  const pts = spline.points;
  const closed = Boolean(spline.closed) && pts.length >= 3;
  const segCount = closed ? pts.length : pts.length - 1;
  const subPerSeg = Math.max(2, Math.min(4, Math.round((spline.samplesPerSegment ?? 10) / 3)));

  // Sample Catmull-Rom spine points
  interface SpineSample {
    pos: Vec3Tuple;
    width: number;
    bankDeg: number;
    leftBumper: boolean;
    rightBumper: boolean;
  }
  const samples: SpineSample[] = [];
  const getPt = (idx: number): SplineControlPoint => {
    if (closed) return pts[((idx % pts.length) + pts.length) % pts.length];
    return pts[Math.max(0, Math.min(pts.length - 1, idx))];
  };
  const catmull = (p0: number, p1: number, p2: number, p3: number, t: number): number => {
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      0.5 *
      (2 * p1 +
        (-p0 + p2) * t +
        (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
        (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
    );
  };

  for (let s = 0; s < segCount; s++) {
    const p0 = getPt(s - 1);
    const p1 = getPt(s);
    const p2 = getPt(s + 1);
    const p3 = getPt(s + 2);
    const kEnd = s === segCount - 1 && !closed ? subPerSeg : subPerSeg - 1;
    for (let k = 0; k <= kEnd; k++) {
      const t = k / subPerSeg;
      samples.push({
        pos: [
          catmull(p0.position[0], p1.position[0], p2.position[0], p3.position[0], t),
          catmull(p0.position[1], p1.position[1], p2.position[1], p3.position[1], t),
          catmull(p0.position[2], p1.position[2], p2.position[2], p3.position[2], t),
        ],
        width: p1.width + (p2.width - p1.width) * t,
        bankDeg: (p1.bankDeg ?? 0) + ((p2.bankDeg ?? 0) - (p1.bankDeg ?? 0)) * t,
        leftBumper: p1.leftBumper ?? true,
        rightBumper: p1.rightBumper ?? true,
      });
    }
  }
  if (samples.length < 2) return null;

  const leftPts: Array<{ x: number; y: number; z: number; bumperToNext: boolean }> = [];
  const rightPts: Array<{ x: number; y: number; z: number; bumperToNext: boolean }> = [];
  const isRiver = spline.profile === 'river';

  for (let i = 0; i < samples.length; i++) {
    const cur = samples[i];
    const prev = samples[closed ? (i - 1 + samples.length) % samples.length : Math.max(0, i - 1)];
    const next = samples[closed ? (i + 1) % samples.length : Math.min(samples.length - 1, i + 1)];
    const tx = next.pos[0] - prev.pos[0];
    const tz = next.pos[2] - prev.pos[2];
    const len = Math.hypot(tx, tz) || 1;
    // Left normal in XZ when forward is (tx, tz)
    const lx = tz / len;
    const lz = -tx / len;
    const hw = Math.max(0.2, cur.width * 0.5);
    const bankDy = Math.sin((cur.bankDeg * Math.PI) / 180) * hw;
    leftPts.push({
      x: cur.pos[0] + lx * hw,
      y: cur.pos[1] + bankDy,
      z: cur.pos[2] + lz * hw,
      bumperToNext: !isRiver && cur.leftBumper,
    });
    rightPts.push({
      x: cur.pos[0] - lx * hw,
      y: cur.pos[1] - bankDy,
      z: cur.pos[2] - lz * hw,
      bumperToNext: !isRiver && cur.rightBumper,
    });
  }

  const startClosed = !isRiver && resolveSplineMouth(spline, 'start') === 'closed';
  const endClosed = !isRiver && resolveSplineMouth(spline, 'end') === 'closed';

  const worldVerts: Array<{ x: number; y: number; z: number; bumperToNext?: boolean }> = [];
  if (closed) {
    // Closed spline: export the outer perimeter (whichever loop has larger area)
    const areaOf = (arr: typeof leftPts): number => {
      let a = 0;
      for (let i = 0; i < arr.length; i++) {
        const j = (i + 1) % arr.length;
        a += arr[i].x * arr[j].z - arr[j].x * arr[i].z;
      }
      return Math.abs(a * 0.5);
    };
    const outer = areaOf(leftPts) >= areaOf(rightPts) ? leftPts : rightPts;
    for (const pt of outer) worldVerts.push(pt);
  } else {
    for (let i = 0; i < leftPts.length; i++) {
      worldVerts.push({
        x: leftPts[i].x,
        y: leftPts[i].y,
        z: leftPts[i].z,
        bumperToNext: i === leftPts.length - 1 ? endClosed : leftPts[i].bumperToNext,
      });
    }
    for (let i = rightPts.length - 1; i >= 0; i--) {
      worldVerts.push({
        x: rightPts[i].x,
        y: rightPts[i].y,
        z: rightPts[i].z,
        bumperToNext: i === 0 ? startClosed : rightPts[i - 1].bumperToNext,
      });
    }
  }

  const surface: SurfaceMaterialId =
    spline.surface ??
    (isRiver
      ? 'water'
      : spline.profile === 'walkway'
        ? 'wood_bumper'
        : 'fairway');

  return buildPolygonFromWorldVertices(newId, worldVerts, {
    surface,
    thickness: spline.thickness ?? (spline.profile === 'cliff_ledge' ? 3.6 : 0.35),
    bumperMaterial: spline.bumperMaterial ?? 'wood_bumper',
    bumperHeight: spline.bumperHeight ?? 0.12,
    bumperWidth: spline.bumperWidth ?? 0.08,
    recessionDepth: isRiver ? (spline.recessionDepth ?? 0.45) : undefined,
    bankStyle: isRiver ? (spline.bankStyle ?? 'terrain') : undefined,
    walkable: spline.walkable,
    color: spline.color,
    anchorId: spline.anchorId,
    motion: spline.motion,
    locked: spline.locked,
  });
}

function convertSolidToPolygon(
  solid: SolidPrimitive,
  newId: string
): PolygonSurface | null {
  const b = getSolidBasisWorld(solid);
  const corners = getSolidWorldCorners(solid);
  const hx = b.scale[0] * 0.5;
  const sy = b.scale[1];
  const hz = b.scale[2] * 0.5;
  const pt = (lx: number, ly: number, lz: number): { x: number; y: number; z: number } => ({
    x: b.origin[0] + b.right[0] * lx + b.up[0] * ly + b.forward[0] * lz,
    y: b.origin[1] + b.right[1] * lx + b.up[1] * ly + b.forward[1] * lz,
    z: b.origin[2] + b.right[2] * lx + b.up[2] * ly + b.forward[2] * lz,
  });

  const preset = solid.materialPreset;
  const surface: SurfaceMaterialId =
    preset && preset !== 'custom'
      ? preset
      : solid.playable
        ? 'fairway'
        : 'stone';

  const worldVerts: Array<{ x: number; y: number; z: number; bumperToNext?: boolean }> = [];
  let interiorWorldPoints: Array<{ x: number; y: number; z: number; smooth?: boolean }> | undefined;
  let thickness = Math.max(0.08, sy);

  if (solid.shape === 'wedge') {
    // Sloped ramp rising from z=+hz (y=0) to z=-hz (y=sy)
    const c = [corners[4], corners[5], corners[2], corners[3]];
    for (const v of c) worldVerts.push({ x: v[0], y: v[1], z: v[2] });
    thickness = 0.12;
  } else if (solid.shape === 'pyramid') {
    const base = [corners[0], corners[1], corners[2], corners[3]];
    for (const v of base) worldVerts.push({ x: v[0], y: v[1], z: v[2] });
    interiorWorldPoints = [{ ...pt(0, sy, 0), smooth: false }];
    thickness = 0.08;
  } else if (solid.shape === 'cone') {
    const sides = resolveSolidSegments(solid);
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      worldVerts.push(pt(Math.cos(a) * hx, 0, Math.sin(a) * hz));
    }
    interiorWorldPoints = [{ ...pt(0, sy, 0), smooth: true }];
    thickness = 0.08;
  } else if (solid.shape === 'cylinder' || solid.shape === 'torus') {
    const sides = resolveSolidSegments(solid);
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      worldVerts.push(pt(Math.cos(a) * hx, sy, Math.sin(a) * hz));
    }
  } else if (solid.shape === 'sphere') {
    const sides = resolveSolidSegments(solid);
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      worldVerts.push(pt(Math.cos(a) * hx, sy * 0.5, Math.sin(a) * hz));
    }
    interiorWorldPoints = [{ ...pt(0, sy, 0), smooth: true }];
    thickness = Math.max(0.1, sy * 0.5);
  } else {
    // box, arch, etc. -> exact 4 rotated top corners
    const top = [corners[4], corners[5], corners[6], corners[7]];
    for (const v of top) worldVerts.push({ x: v[0], y: v[1], z: v[2] });
  }

  return buildPolygonFromWorldVertices(newId, worldVerts, {
    surface,
    thickness,
    walkable: solid.walkable,
    color: solid.color,
    anchorId: solid.anchorId,
    motion: solid.motion,
    locked: solid.locked,
    interiorWorldPoints,
  });
}

function convertObstacleToPolygon(
  obs: ObstacleInstance,
  newId: string
): PolygonSurface | null {
  if (!CONVERTIBLE_OBSTACLE_KINDS.has(obs.kind)) return null;
  const yawRad = ((obs.yawDeg ?? 0) * Math.PI) / 180;
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);
  const [ox, oy, oz] = obs.position;
  const toW = (lx: number, ly: number, lz: number): { x: number; y: number; z: number } => ({
    x: ox + lx * cosY + lz * sinY,
    y: oy + ly,
    z: oz - lx * sinY + lz * cosY,
  });

  const worldVerts: Array<{ x: number; y: number; z: number }> = [];
  let interiorWorldPoints: Array<{ x: number; y: number; z: number; smooth?: boolean }> | undefined;
  let surface: SurfaceMaterialId = obs.material ?? 'fairway';
  let thickness = 0.12;

  if (obs.kind === 'wedge_ramp' || obs.kind === 'bank_ramp') {
    const [sx, sy, sz] =
      obs.size ?? (obs.kind === 'bank_ramp' ? [1.0, 0.22, 0.38] : [0.85, 0.22, 0.95]);
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    worldVerts.push(
      toW(-hx, sy, -hz),
      toW(hx, sy, -hz),
      toW(hx, 0, hz),
      toW(-hx, 0, hz)
    );
    surface = obs.material ?? (obs.kind === 'bank_ramp' ? 'wood_bumper' : 'fairway');
    thickness = 0.08;
  } else if (obs.kind === 'boost_pad') {
    const [sx, , sz] = obs.size ?? [0.7, 0.01, 1.4];
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    worldVerts.push(
      toW(-hx, 0, -hz),
      toW(hx, 0, -hz),
      toW(hx, 0, hz),
      toW(-hx, 0, hz)
    );
    surface = 'boost';
    thickness = 0;
  } else if (obs.kind === 'bumper_block') {
    const [sx, sy, sz] = obs.size ?? [0.8, 0.18, 0.2];
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    worldVerts.push(
      toW(-hx, sy, -hz),
      toW(hx, sy, -hz),
      toW(hx, sy, hz),
      toW(-hx, sy, hz)
    );
    surface = obs.material ?? 'wood_bumper';
    thickness = sy;
  } else if (obs.kind === 'dome_bump') {
    const rad = obs.radius ?? 0.55;
    const h = obs.height ?? 0.14;
    const sides = 12;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      worldVerts.push(toW(Math.cos(a) * rad, 0, Math.sin(a) * rad));
    }
    interiorWorldPoints = [{ ...toW(0, h, 0), smooth: true }];
    surface = obs.material ?? 'fairway';
    thickness = 0.06;
  } else {
    // bumper_cylinder, bumper_pin, bounce_rock
    const rx =
      obs.kind === 'bounce_rock'
        ? (obs.size?.[0] ?? 0.6) * 0.5
        : obs.radius ?? (obs.kind === 'bumper_pin' ? 0.08 : 0.22);
    const rz =
      obs.kind === 'bounce_rock' ? (obs.size?.[2] ?? 0.54) * 0.5 : rx;
    const h =
      obs.kind === 'bounce_rock'
        ? obs.size?.[1] ?? 0.36
        : obs.height ?? 0.2;
    const sides = obs.kind === 'bounce_rock' ? 7 : 10;
    for (let i = 0; i < sides; i++) {
      const a = (i / sides) * Math.PI * 2;
      worldVerts.push(toW(Math.cos(a) * rx, h, Math.sin(a) * rz));
    }
    surface =
      obs.material ??
      (obs.kind === 'bounce_rock' ? 'stone' : 'elastic_bumper');
    thickness = h;
  }

  return buildPolygonFromWorldVertices(newId, worldVerts, {
    surface,
    thickness,
    walkable: obs.walkable,
    color: obs.color,
    anchorId: obs.anchorId,
    motion: obs.motion,
    locked: obs.locked,
    interiorWorldPoints,
  });
}

/**
 * Converts a modular track piece, spline track, solid primitive, or convertible
 * static obstacle into an editable `PolygonSurface` shape with vertices.
 */
export function convertEntityToPolygon(
  hole: HoleDefinition,
  sel: DesignerSelection | null,
  newId: string
): { poly: PolygonSurface; oldId: string; oldKind: 'piece' | 'spline' | 'solid' | 'obstacle' } | null {
  if (!sel) return null;
  if (sel.kind === 'piece') {
    const p = hole.pieces.find((item) => item.id === sel.id);
    if (!p) return null;
    const poly = convertPieceToPolygon(p, newId);
    return poly ? { poly, oldId: p.id, oldKind: 'piece' } : null;
  }
  if (sel.kind === 'spline' || sel.kind === 'spline_point') {
    const sp = hole.splines.find((item) => item.id === sel.id);
    if (!sp) return null;
    const poly = convertSplineToPolygon(sp, newId);
    return poly ? { poly, oldId: sp.id, oldKind: 'spline' } : null;
  }
  if (sel.kind === 'solid') {
    const s = hole.solids?.find((item) => item.id === sel.id);
    if (!s) return null;
    const poly = convertSolidToPolygon(s, newId);
    return poly ? { poly, oldId: s.id, oldKind: 'solid' } : null;
  }
  if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
    const o = hole.obstacles.find((item) => item.id === sel.id);
    if (!o) return null;
    const poly = convertObstacleToPolygon(o, newId);
    return poly ? { poly, oldId: o.id, oldKind: 'obstacle' } : null;
  }
  return null;
}

export { findParentGroup };
