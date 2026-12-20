import type { SurfaceMaterialId, Vec3Tuple } from '../core/types.ts';
import type {
  BumperPath,
  ElevationNode,
  HoleDefinition,
  ObstacleInstance,
  ObstacleKind,
  PolygonSurface,
  PropInstance,
  PropKind,
  SplineControlPoint,
  SplineTrack,
} from '../course/schema.ts';

export type PolygonPresetId =
  | 'fairway_green'
  | 'sand_overlay'
  | 'ice_overlay'
  | 'boost_overlay'
  | 'island_lawn';

export function createSplineAt(pos: Vec3Tuple): SplineTrack {
  const id = `sp-${Math.random().toString(36).slice(2, 6)}`;
  const [x, y, z] = pos;
  return {
    id,
    surface: 'fairway',
    bumperMaterial: 'wood_bumper',
    samplesPerSegment: 14,
    startCapBumper: true,
    endCapBumper: true,
    points: [
      {
        position: [x, y, z + 2.2],
        width: 1.8,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [x + 1.1, y + 0.08, z],
        width: 1.85,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [x, y + 0.16, z - 2.4],
        width: 2.0,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
    ],
  };
}

export function appendSplineControlPoint(
  spline: SplineTrack,
  pos: Vec3Tuple
): number {
  const prev = spline.points[spline.points.length - 1];
  const next: SplineControlPoint = {
    position: [pos[0], pos[1], pos[2]],
    width: prev?.width ?? 1.85,
    bankDeg: prev?.bankDeg ?? 0,
    leftBumper: prev?.leftBumper ?? true,
    rightBumper: prev?.rightBumper ?? true,
  };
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
  const mid: SplineControlPoint = {
    position: [
      Number(((a.position[0] + b.position[0]) * 0.5).toFixed(3)),
      Number(((a.position[1] + b.position[1]) * 0.5).toFixed(3)),
      Number(((a.position[2] + b.position[2]) * 0.5).toFixed(3)),
    ],
    width: Number(((a.width + b.width) * 0.5).toFixed(2)),
    bankDeg: Number((((a.bankDeg ?? 0) + (b.bankDeg ?? 0)) * 0.5).toFixed(1)),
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
 *    use `y = baseY + 0.0015` and `thickness = 0` so there is ZERO raised stone lip!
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
      position: [x, Number((y + 0.0015).toFixed(4)), z],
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

  if (preset === 'island_lawn') {
    return {
      id,
      position: [x, -0.06, z],
      surface: 'rough',
      thickness: 2.35,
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

export function insertPolygonVertexAfter(
  poly: PolygonSurface,
  index: number
): number {
  const n = poly.vertices.length;
  if (n < 3) return index;
  const a = poly.vertices[index];
  const b = poly.vertices[(index + 1) % n];
  const mid = {
    x: Number(((a.x + b.x) * 0.5).toFixed(3)),
    z: Number(((a.z + b.z) * 0.5).toFixed(3)),
    bumperToNext: a.bumperToNext,
  };
  poly.vertices.splice(index + 1, 0, mid);
  return index + 1;
}

export function deletePolygonVertex(
  poly: PolygonSurface,
  index: number
): boolean {
  if (poly.vertices.length <= 3) return false;
  if (index < 0 || index >= poly.vertices.length) return false;
  poly.vertices.splice(index, 1);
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
