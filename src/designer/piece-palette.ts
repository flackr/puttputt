import type { Vec3Tuple } from '../core/types.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
  samplePolygonPerimeter,
} from '../course/freeform-geometry.ts';
import {
  buildModularPiece,
  type CurbSegment,
  type PieceSocket,
} from '../course/modular-pieces.ts';
import type {
  HoleDefinition,
  ModularPieceInstance,
  SplineTrack,
} from '../course/schema.ts';
import { isPondPolygon } from '../course/water-builder.ts';

export type PiecePresetId =
  | 'straight'
  | 'curve_right'
  | 'curve_left'
  | 'curve_ramp_up'
  | 'curve_ramp_down'
  | 'ramp_up'
  | 'ramp_down'
  | 'launch_ramp'
  | 'loop'
  | 'hill'
  | 'bridge'
  | 'green_octagon'
  | 'green_circle'
  | 'tee_pad'
  | 'walkway_connector';

export interface PiecePresetMeta {
  id: PiecePresetId;
  label: string;
  shortLabel: string;
  create: (id: string, pos: Vec3Tuple, yawDeg: number) => ModularPieceInstance;
}

export interface SocketMatch {
  sourceKind: 'piece' | 'spline';
  pieceId: string;
  socket: PieceSocket;
  distance: number;
}

export const PIECE_PRESETS: readonly PiecePresetMeta[] = [
  {
    id: 'straight',
    label: 'Straight Fairway',
    shortLabel: 'Straight',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.2,
      width: 2.0,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'curve_right',
    label: '90° Curve Right',
    shortLabel: 'Curve R',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.77,
      angleDeg: 90,
      width: 2.0,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'curve_left',
    label: '90° Curve Left',
    shortLabel: 'Curve L',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.77,
      angleDeg: -90,
      width: 2.0,
      deltaY: 0,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'curve_ramp_up',
    label: 'Curved Ramp Up (+0.45m)',
    shortLabel: 'Curve ↑',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.93,
      angleDeg: 90,
      width: 2.0,
      deltaY: 0.45,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'curve_ramp_down',
    label: 'Curved Ramp Down (-0.45m)',
    shortLabel: 'Curve ↓',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.93,
      angleDeg: -90,
      width: 2.0,
      deltaY: -0.45,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'ramp_up',
    label: 'Ramp Up (+0.45m)',
    shortLabel: 'Ramp ↑',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 2.8,
      width: 2.0,
      deltaY: 0.45,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'ramp_down',
    label: 'Ramp Down (-0.45m)',
    shortLabel: 'Ramp ↓',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 2.8,
      width: 2.0,
      deltaY: -0.45,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'launch_ramp',
    label: 'Quarter Jump Ramp (0° → 35°)',
    shortLabel: 'Jump Ramp',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 2.4,
      width: 2.0,
      entryAngleDeg: 0,
      exitAngleDeg: 35,
      thickness: 0.22,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'hill',
    label: 'Arch Hill (24° → -24°)',
    shortLabel: 'Hill',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 3.2,
      width: 2.0,
      entryAngleDeg: 24,
      exitAngleDeg: -24,
      thickness: 0.22,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'bridge',
    label: 'Open Bridge',
    shortLabel: 'Bridge',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 2.8,
      width: 1.6,
      surface: 'fairway',
      bumperLeft: false,
      bumperRight: false,
    }),
  },
  {
    id: 'green_octagon',
    label: 'Octagon Green',
    shortLabel: 'Octagon',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'green_pad',
      position: [...pos],
      yawDeg,
      shape: 'octagon',
      radius: 2.6131, // exact match for width=2.0 m doorway
      surface: 'fairway',
      bumperOuter: true,
      openEdges: [1],
    }),
  },
  {
    id: 'green_circle',
    label: 'Round Green',
    shortLabel: 'Circle',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'green_pad',
      position: [...pos],
      yawDeg,
      shape: 'circle',
      radius: 2.2,
      surface: 'fairway',
      bumperOuter: true,
    }),
  },
  {
    id: 'tee_pad',
    label: 'Tee Pad',
    shortLabel: 'Tee Pad',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'tee_pad',
      position: [...pos],
      yawDeg,
      length: 2.0,
      width: 2.0,
      surface: 'fairway',
      bumperLeft: true,
      bumperRight: true,
      bumperBack: true,
    }),
  },
  {
    id: 'loop',
    label: '360° Vertical Loop',
    shortLabel: 'Loop',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'straight',
      position: [...pos],
      yawDeg,
      length: 7.5,
      width: 1.4,
      exitAngleDeg: 360,
      skew: 1.75,
      thickness: 0.22,
      surface: 'wood_bumper',
      bumperMaterial: 'wood_bumper',
      bumperLeft: true,
      bumperRight: true,
    }),
  },
  {
    id: 'walkway_connector',
    label: 'Walkway Hub (4-Way)',
    shortLabel: '🪜 Hub',
    create: (id, pos, yawDeg) => ({
      id,
      kind: 'walkway_connector',
      position: [...pos],
      yawDeg,
      width: 1.35,
      surface: 'wood_bumper',
      bumperMaterial: 'wood_bumper',
      walkwaySupports: true,
      walkwayRailings: true,
    }),
  },
];

/**
 * Simplified generic Track presets exposed in the Designer UI: every straight,
 * curve, spiral, banked lane, ramp, hill, bridge, loop, or jump is authored cleanly
 * from these presets plus Track inspector parameters.
 */
export const CORE_PIECE_PRESETS: ReadonlyArray<{
  id: PiecePresetId;
  shortLabel: string;
}> = [
  { id: 'straight', shortLabel: 'Track' },
  { id: 'curve_right', shortLabel: 'Curved' },
  { id: 'launch_ramp', shortLabel: 'Jump Ramp' },
  { id: 'loop', shortLabel: '360° Loop' },
  { id: 'green_octagon', shortLabel: 'Green Pad' },
];

function headingToYawDeg(dx: number, dz: number): number {
  const len = Math.hypot(dx, dz);
  if (len < 1e-6) return 0;
  // Forward for yawDeg = 0 is (0, -1), forward = (-sin(yaw), -cos(yaw))
  return Number(((Math.atan2(-dx, -dz) * 180) / Math.PI).toFixed(2));
}

export function collectHoleSockets(
  hole: HoleDefinition
): Array<{ sourceKind: 'piece' | 'spline'; pieceId: string; socket: PieceSocket }> {
  const out: Array<{
    sourceKind: 'piece' | 'spline';
    pieceId: string;
    socket: PieceSocket;
  }> = [];

  for (const piece of hole.pieces) {
    const built = buildModularPiece(piece, { deferCurbs: true });
    for (const socket of built.sockets) {
      out.push({ sourceKind: 'piece', pieceId: piece.id, socket });
    }
  }

  for (const sp of hole.splines) {
    if (sp.closed || sp.points.length < 2) continue;
    if (sp.profile === 'river') continue;
    const isWalkway = sp.profile === 'walkway';
    const first = sp.points[0];
    const second = sp.points[1];
    const prev = sp.points[sp.points.length - 2];
    const last = sp.points[sp.points.length - 1];

    // Entry socket faces into the spline (same convention as piece entry sockets)
    out.push({
      sourceKind: 'spline',
      pieceId: sp.id,
      socket: {
        name: 'entry',
        position: [...first.position],
        yawDeg: headingToYawDeg(
          second.position[0] - first.position[0],
          second.position[2] - first.position[2]
        ),
        width: first.width,
        ...(isWalkway ? { walkway: true } : {}),
      },
    });

    // Exit socket faces outward from the spline end
    out.push({
      sourceKind: 'spline',
      pieceId: sp.id,
      socket: {
        name: 'exit',
        position: [...last.position],
        yawDeg: headingToYawDeg(
          last.position[0] - prev.position[0],
          last.position[2] - prev.position[2]
        ),
        width: last.width,
        ...(isWalkway ? { walkway: true } : {}),
      },
    });
  }

  return out;
}

export type SocketFilterMode = 'track' | 'walkway' | 'all';

function isAttachableSocketName(name: string, mode: SocketFilterMode): boolean {
  if (mode === 'walkway') {
    return (
      name === 'north' ||
      name === 'south' ||
      name === 'east' ||
      name === 'west' ||
      name === 'entry' ||
      name === 'exit'
    );
  }
  if (mode === 'all') {
    return name !== 'center';
  }
  return name === 'exit' || name === 'entry';
}

/**
 * Finds the nearest modular or spline attachment socket within `snapRadius`
 * so newly stamped pieces, walkways, and splines magnetically align flush.
 */
export function findNearestSocket(
  hole: HoleDefinition,
  targetXZ: [number, number],
  snapRadius = 1.25,
  excludeId?: string,
  targetY?: number,
  maxDeltaY = 0.75,
  mode: SocketFilterMode = 'track'
): SocketMatch | null {
  const all = collectHoleSockets(hole);
  let best: SocketMatch | null = null;
  let bestScore = Infinity;

  for (const item of all) {
    if (excludeId && item.pieceId === excludeId) continue;
    const isWalk = Boolean(item.socket.walkway);
    if (mode === 'track' && isWalk) continue;
    if (mode === 'walkway' && !isWalk) continue;
    if (!isAttachableSocketName(item.socket.name, mode)) continue;
    const dx = item.socket.position[0] - targetXZ[0];
    const dz = item.socket.position[2] - targetXZ[1];
    const distXZ = Math.hypot(dx, dz);
    if (distXZ > snapRadius) continue;
    const dy =
      targetY !== undefined ? Math.abs(item.socket.position[1] - targetY) : 0;
    if (targetY !== undefined && dy > maxDeltaY) continue;
    const dist3D = Math.hypot(distXZ, dy);
    // Slightly prefer exit / connector side sockets over entry sockets when equidistant
    const bias = item.socket.name === 'entry' ? 0.05 : 0;
    if (dist3D + bias < bestScore) {
      bestScore = dist3D + bias;
      best = {
        sourceKind: item.sourceKind,
        pieceId: item.pieceId,
        socket: item.socket,
        distance: dist3D,
      };
    }
  }

  return best;
}

/**
 * Automatically removes the end-cap wall on the target piece or spline at `match`.
 */
export function openSocketWall(match: SocketMatch, hole: HoleDefinition): void {
  const s = match.socket;
  if (match.sourceKind === 'piece') {
    const parent = hole.pieces.find((p) => p.id === match.pieceId);
    if (!parent) return;
    if (s.name === 'exit') {
      parent.bumperFront = false;
      if (parent.bumperFrontHeight !== undefined) {
        parent.bumperFrontHeight = 0;
      }
    } else if (s.name === 'entry') {
      parent.bumperBack = false;
      if (parent.bumperBackHeight !== undefined) {
        parent.bumperBackHeight = 0;
      }
    }
  } else {
    const sp = hole.splines.find((x) => x.id === match.pieceId);
    if (!sp) return;
    if (s.name === 'exit') {
      sp.endCapBumper = false;
      if (sp.endMouth === 'closed') sp.endMouth = 'shaped';
    } else if (s.name === 'entry') {
      sp.startCapBumper = false;
      if (sp.startMouth === 'closed') sp.startMouth = 'shaped';
    }
  }
}

/**
 * Applies exact millimeter socket alignment onto `piece` so its entry meets
 * `socket` cleanly (works for both modular pieces AND splines, including exact
 * octagon radius & apothem so continuous mitered curbs stitch with zero gaps!)
 * and opens the parent piece/spline's connecting wall automatically.
 */
export function snapPieceToSocket(
  piece: ModularPieceInstance,
  match: SocketMatch,
  hole: HoleDefinition
): void {
  const s = match.socket;
  const yawDeg =
    s.name === 'entry' ? ((s.yawDeg + 180) % 360) : s.yawDeg;
  const yawRad = (yawDeg * Math.PI) / 180;
  const fwdX = -Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);

  if (piece.kind === 'walkway_connector') {
    const w = Math.max(0.5, piece.width ?? 1.35);
    const l = Math.max(0.5, piece.length ?? w);
    const halfL = l * 0.5;
    piece.yawDeg = yawDeg;
    piece.position = [
      Number((s.position[0] + fwdX * halfL).toFixed(4)),
      Number(s.position[1].toFixed(4)),
      Number((s.position[2] + fwdZ * halfL).toFixed(4)),
    ];
    return;
  }

  if (piece.kind === 'green_pad' && (piece.shape ?? 'octagon') === 'octagon') {
    const w = s.width || 2.0;
    const radius = Number((w / (2 * Math.sin(Math.PI / 8))).toFixed(4));
    const apothem = w / (2 * Math.tan(Math.PI / 8));
    piece.radius = radius;
    piece.yawDeg = yawDeg;
    piece.position = [
      Number((s.position[0] + fwdX * apothem).toFixed(4)),
      Number(s.position[1].toFixed(4)),
      Number((s.position[2] + fwdZ * apothem).toFixed(4)),
    ];
    piece.openEdges = [1];
  } else {
    piece.position = [
      Number(s.position[0].toFixed(4)),
      Number(s.position[1].toFixed(4)),
      Number(s.position[2].toFixed(4)),
    ];
    piece.yawDeg = yawDeg;
    if (piece.kind !== 'green_pad') {
      piece.width = s.width || piece.width || 2.0;
      // Match parent socket pitch by default for a smooth vertical continuation!
      // Normalize modulo 360 into (-180, 180] so a 360° loop exit continues flat (0°).
      const rawParentPitch = s.pitchDeg ?? 0;
      let normPitch = ((rawParentPitch % 360) + 360) % 360;
      if (normPitch > 180) normPitch -= 360;
      if (Math.abs(normPitch) < 0.5) normPitch = 0;
      if (normPitch !== 0) {
        const matchedEntry = Number(
          (s.name === 'entry' ? -normPitch : normPitch).toFixed(1)
        );
        const relSweep =
          (piece.exitAngleDeg ?? 0) - (piece.entryAngleDeg ?? 0);
        piece.entryAngleDeg = matchedEntry;
        piece.exitAngleDeg = Number(
          Math.max(-360, Math.min(720, matchedEntry + relSweep)).toFixed(1)
        );
        delete piece.slopeProfile;
        if (Math.abs(relSweep) < 0.5) {
          delete piece.deltaY;
        }
        if (piece.thickness === undefined) {
          piece.thickness = 0.22;
        }
      }
    }
    piece.bumperBack = false;
    if (piece.bumperBackHeight !== undefined) {
      piece.bumperBackHeight = 0;
    }
  }

  openSocketWall(match, hole);
}

/**
 * Aligns a newly created spline's start cleanly onto a modular piece or spline socket
 * (matching exact X/Y/Z, outward tangent heading, and track width) and automatically
 * removes both connecting end-cap walls so curbs stitch continuously!
 */
export function snapSplineStartToSocket(
  spline: SplineTrack,
  match: SocketMatch,
  hole: HoleDefinition
): void {
  const s = match.socket;
  const yawDeg = s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
  const yawRad = (yawDeg * Math.PI) / 180;
  const fwdX = -Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);
  const rightX = Math.cos(yawRad);
  const rightZ = -Math.sin(yawRad);
  const isWalkway = spline.profile === 'walkway';
  const w = isWalkway
    ? Number(Math.max(0.85, Math.min(1.6, s.width || 1.15)).toFixed(2))
    : s.width || 2.0;

  const [sx, sy, sz] = s.position;
  if (isWalkway) {
    spline.points = [
      {
        position: [Number(sx.toFixed(4)), Number(sy.toFixed(4)), Number(sz.toFixed(4))],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [
          Number((sx + fwdX * 1.8).toFixed(4)),
          Number(sy.toFixed(4)),
          Number((sz + fwdZ * 1.8).toFixed(4)),
        ],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [
          Number((sx + fwdX * 3.6).toFixed(4)),
          Number(sy.toFixed(4)),
          Number((sz + fwdZ * 3.6).toFixed(4)),
        ],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
    ];
    spline.startCapBumper = false;
    spline.endCapBumper = false;
    return;
  }

  spline.points = [
    {
      position: [Number(sx.toFixed(4)), Number(sy.toFixed(4)), Number(sz.toFixed(4))],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
    {
      position: [
        Number((sx + fwdX * 2.2 + rightX * 0.55).toFixed(4)),
        Number(sy.toFixed(4)),
        Number((sz + fwdZ * 2.2 + rightZ * 0.55).toFixed(4)),
      ],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
    {
      position: [
        Number((sx + fwdX * 4.4 + rightX * 0.1).toFixed(4)),
        Number(sy.toFixed(4)),
        Number((sz + fwdZ * 4.4 + rightZ * 0.1).toFixed(4)),
      ],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
  ];
  spline.startCapBumper = false;
  openSocketWall(match, hole);
}

/**
 * Snaps a spline's first or last control point flush onto a modular piece or spline
 * socket and automatically opens both connecting end-cap walls.
 */
export function snapSplinePointToSocket(
  spline: SplineTrack,
  pointIndex: number,
  match: SocketMatch,
  hole: HoleDefinition
): void {
  const pt = spline.points[pointIndex];
  if (!pt) return;
  const s = match.socket;
  pt.position = [
    Number(s.position[0].toFixed(4)),
    Number(s.position[1].toFixed(4)),
    Number(s.position[2].toFixed(4)),
  ];
  pt.width = s.width || pt.width;
  if (pointIndex === 0) {
    spline.startCapBumper = false;
  } else if (pointIndex === spline.points.length - 1) {
    spline.endCapBumper = false;
  }
  openSocketWall(match, hole);
}

export interface WallEdgeMatch {
  ownerId: string;
  position: Vec3Tuple;
  outDir: [number, number];
  yawDeg: number;
  distance: number;
}

/**
 * Finds the nearest point along ANY wall/rail segment of any piece, spline, or polygon
 * so builders can connect a new branch segment or spline to ANY point along an existing wall!
 */
export function findNearestWallTarget(
  hole: HoleDefinition,
  targetXZ: [number, number],
  snapRadius = 0.95,
  excludeId?: string,
  targetY?: number,
  maxDeltaY = 0.75
): WallEdgeMatch | null {
  const allSegs: Array<{ ownerId: string; seg: CurbSegment }> = [];

  for (const p of hole.pieces) {
    if (excludeId && p.id === excludeId) continue;
    const built = buildModularPiece(p, { deferCurbs: true });
    for (const seg of built.curbSegments) {
      allSegs.push({ ownerId: p.id, seg });
    }
  }
  for (const sp of hole.splines) {
    if (excludeId && sp.id === excludeId) continue;
    const built = buildSplineTrack(sp, { deferCurbs: true });
    for (const seg of built.curbSegments) {
      allSegs.push({ ownerId: sp.id, seg });
    }
  }
  for (const poly of hole.polygons) {
    if (excludeId && poly.id === excludeId) continue;
    const built = buildPolygonSurface(poly, { deferCurbs: true });
    for (const seg of built.curbSegments) {
      allSegs.push({ ownerId: poly.id, seg });
    }
  }

  let best: WallEdgeMatch | null = null;
  let bestDist = snapRadius;

  for (const { ownerId, seg } of allSegs) {
    const dx = seg.p1[0] - seg.p0[0];
    const dz = seg.p1[2] - seg.p0[2];
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1e-6) continue;
    const t = Math.max(
      0,
      Math.min(1, ((targetXZ[0] - seg.p0[0]) * dx + (targetXZ[1] - seg.p0[2]) * dz) / lenSq)
    );
    const qx = seg.p0[0] + t * dx;
    const qy = seg.p0[1] + t * (seg.p1[1] - seg.p0[1]);
    const qz = seg.p0[2] + t * dz;
    const dXZ = Math.hypot(targetXZ[0] - qx, targetXZ[1] - qz);
    if (dXZ > snapRadius) continue;
    const dy = targetY !== undefined ? Math.abs(qy - targetY) : 0;
    if (targetY !== undefined && dy > maxDeltaY) continue;
    const d = Math.hypot(dXZ, dy);
    if (d <= bestDist) {
      bestDist = d;
      best = {
        ownerId,
        position: [
          Number(qx.toFixed(4)),
          Number(qy.toFixed(4)),
          Number(qz.toFixed(4)),
        ],
        outDir: [seg.out[0], seg.out[1]],
        yawDeg: headingToYawDeg(seg.out[0], seg.out[1]),
        distance: d,
      };
    }
  }

  return best;
}

/**
 * Finds the nearest perimeter edge point on ANY non-pond polygon shape (including
 * borderless `island_lawn`, `cliff_mesa`, cultivated `dirt` paths, and `fairway` greens)
 * with strictly outward-facing normal `outDir` so square walkway connectors and walkway
 * splines can snap cleanly onto cliff edges, dirt plazas, and green sides!
 */
export function findNearestShapeEdgeTarget(
  hole: HoleDefinition,
  targetXZ: [number, number],
  snapRadius = 0.95,
  excludeId?: string,
  targetY?: number,
  maxDeltaY = 0.85
): WallEdgeMatch | null {
  let best: WallEdgeMatch | null = null;
  let bestDist = snapRadius;

  for (const poly of hole.polygons) {
    if (excludeId && poly.id === excludeId) continue;
    if (isPondPolygon(poly)) continue;
    const sampled = samplePolygonPerimeter(poly);
    const n = sampled.length;
    if (n < 3) continue;

    // Signed area in XZ plane determines winding so outward normal always points OUTSIDE the shape
    let area2 = 0;
    for (let i = 0; i < n; i++) {
      const a = sampled[i];
      const b = sampled[(i + 1) % n];
      area2 += a.x * b.z - b.x * a.z;
    }
    const outSign = area2 >= 0 ? 1 : -1;
    const [ox, oy, oz] = poly.position;

    for (let i = 0; i < n; i++) {
      const a = sampled[i];
      const b = sampled[(i + 1) % n];
      const ax = ox + a.x;
      const ay = oy + a.y;
      const az = oz + a.z;
      const bx = ox + b.x;
      const by = oy + b.y;
      const bz = oz + b.z;
      const dx = bx - ax;
      const dz = bz - az;
      const lenSq = dx * dx + dz * dz;
      if (lenSq < 1e-6) continue;
      const t = Math.max(
        0,
        Math.min(1, ((targetXZ[0] - ax) * dx + (targetXZ[1] - az) * dz) / lenSq)
      );
      const qx = ax + t * dx;
      const qy = ay + t * (by - ay);
      const qz = az + t * dz;
      const dXZ = Math.hypot(targetXZ[0] - qx, targetXZ[1] - qz);
      if (dXZ > snapRadius) continue;
      const dy = targetY !== undefined ? Math.abs(qy - targetY) : 0;
      if (targetY !== undefined && dy > maxDeltaY) continue;
      const d = Math.hypot(dXZ, dy);
      if (d <= bestDist) {
        const len = Math.sqrt(lenSq);
        const outX = (outSign * dz) / len;
        const outZ = (-outSign * dx) / len;
        bestDist = d;
        best = {
          ownerId: poly.id,
          position: [
            Number(qx.toFixed(4)),
            Number(qy.toFixed(4)),
            Number(qz.toFixed(4)),
          ],
          outDir: [outX, outZ],
          yawDeg: headingToYawDeg(outX, outZ),
          distance: d,
        };
      }
    }
  }

  return best;
}

export interface TrackLengthSnapMatch {
  length: number;
  position: Vec3Tuple;
  targetKind: 'socket' | 'shape_edge' | 'wall';
  ownerId: string;
  distance: number;
}

/**
 * Casts a ray along a straight modular track's forward direction (`-localZ` from its entry)
 * and snaps `desiredLength` to any track/spline end socket, polygon shape perimeter edge,
 * or other piece/spline wall lying in that direction within `snapThreshold` meters.
 */
export function findTrackLengthSnap(
  hole: HoleDefinition,
  piece: ModularPieceInstance,
  desiredLength: number,
  snapThreshold = 0.7
): TrackLengthSnapMatch | null {
  const yawRad = (piece.yawDeg * Math.PI) / 180;
  const cosY = Math.cos(yawRad);
  const sinY = Math.sin(yawRad);
  const skew = piece.skew ?? 0;
  const rayOriginX = piece.position[0] + skew * cosY;
  const rayOriginZ = piece.position[2] - skew * sinY;
  const rayDirX = -sinY;
  const rayDirZ = -cosY;
  const exitY =
    piece.position[1] + (piece.deltaY ?? (piece.kind === 'ramp' ? 0.45 : 0));
  const halfWidth = (piece.width ?? 1.8) * 0.5;
  const maxDeltaY = 0.85;
  const minLength = 0.5;

  let best: TrackLengthSnapMatch | null = null;
  let bestScore = Infinity;

  const consider = (
    length: number,
    hitY: number,
    targetKind: TrackLengthSnapMatch['targetKind'],
    ownerId: string,
    scorePenalty = 0
  ): void => {
    if (!Number.isFinite(length) || length < minLength) return;
    const dist = Math.abs(length - desiredLength);
    if (dist > snapThreshold) return;
    const dy = Math.abs(hitY - exitY);
    if (dy > maxDeltaY) return;
    const score = dist + scorePenalty;
    if (score < bestScore) {
      bestScore = score;
      best = {
        length: Number(length.toFixed(3)),
        position: [
          Number((rayOriginX + length * rayDirX).toFixed(4)),
          Number(hitY.toFixed(4)),
          Number((rayOriginZ + length * rayDirZ).toFixed(4)),
        ],
        targetKind,
        ownerId,
        distance: dist,
      };
    }
  };

  const intersectRaySegmentXZ = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    uMargin = 1e-4
  ): { t: number; hitY: number } | null => {
    const ex = bx - ax;
    const ez = bz - az;
    const denom = rayDirX * ez - rayDirZ * ex;
    if (Math.abs(denom) < 1e-6) return null;
    const qx = ax - rayOriginX;
    const qz = az - rayOriginZ;
    const t = (qx * ez - qz * ex) / denom;
    const u = (qx * rayDirZ - qz * rayDirX) / denom;
    if (t < minLength || u < -uMargin || u > 1 + uMargin) return null;
    const uClamped = Math.max(0, Math.min(1, u));
    return { t, hitY: ay + uClamped * (by - ay) };
  };

  // 1. Track & spline end sockets (both exact end-edge intersection and coaxial projection)
  const sockets = collectHoleSockets(hole);
  for (const item of sockets) {
    if (item.pieceId === piece.id) continue;
    if (item.socket.walkway) continue;
    if (item.socket.name === 'center') continue;
    const sock = item.socket;
    const sYawRad = (sock.yawDeg * Math.PI) / 180;
    const sRightX = Math.cos(sYawRad);
    const sRightZ = -Math.sin(sYawRad);
    const sHalfW = Math.max(0.4, (sock.width || 1.8) * 0.5);
    const hit = intersectRaySegmentXZ(
      sock.position[0] - sRightX * sHalfW,
      sock.position[1],
      sock.position[2] - sRightZ * sHalfW,
      sock.position[0] + sRightX * sHalfW,
      sock.position[1],
      sock.position[2] + sRightZ * sHalfW,
      0.05
    );
    if (hit) {
      consider(hit.t, hit.hitY, 'socket', item.pieceId, -0.04);
    }

    const sdx = sock.position[0] - rayOriginX;
    const sdz = sock.position[2] - rayOriginZ;
    const along = sdx * rayDirX + sdz * rayDirZ;
    const lateral = Math.abs(sdx * cosY - sdz * sinY);
    if (lateral <= Math.max(0.55, halfWidth * 0.9)) {
      consider(
        along,
        sock.position[1],
        'socket',
        item.pieceId,
        -0.03 + lateral * 0.1
      );
    }
  }

  // 2. Polygon shape perimeters (including curved edges & borderless shapes)
  for (const poly of hole.polygons) {
    if (isPondPolygon(poly)) continue;
    const sampled = samplePolygonPerimeter(poly);
    const n = sampled.length;
    if (n < 3) continue;
    const [ox, oy, oz] = poly.position;
    for (let i = 0; i < n; i++) {
      const a = sampled[i];
      const b = sampled[(i + 1) % n];
      const hit = intersectRaySegmentXZ(
        ox + a.x,
        oy + a.y,
        oz + a.z,
        ox + b.x,
        oy + b.y,
        oz + b.z
      );
      if (hit) {
        consider(hit.t, hit.hitY, 'shape_edge', poly.id, 0);
      }
    }
  }

  // 3. Side walls & perimeter edges of other modular pieces (e.g. green pads, T-junctions) & splines
  for (const other of hole.pieces) {
    if (other.id === piece.id) continue;
    const built = buildModularPiece(other, { deferCurbs: true });
    for (const seg of built.curbSegments) {
      const hit = intersectRaySegmentXZ(
        seg.p0[0],
        seg.p0[1],
        seg.p0[2],
        seg.p1[0],
        seg.p1[1],
        seg.p1[2]
      );
      if (hit) {
        consider(hit.t, hit.hitY, 'wall', other.id, 0.02);
      }
    }
  }
  for (const sp of hole.splines) {
    if (sp.profile === 'river') continue;
    const built = buildSplineTrack(sp, { deferCurbs: true });
    for (const seg of built.curbSegments) {
      const hit = intersectRaySegmentXZ(
        seg.p0[0],
        seg.p0[1],
        seg.p0[2],
        seg.p1[0],
        seg.p1[1],
        seg.p1[2]
      );
      if (hit) {
        consider(hit.t, hit.hitY, 'wall', sp.id, 0.02);
      }
    }
  }

  return best;
}

/**
 * Snaps a modular piece flush onto a point along another segment's wall, heading
 * outward from the wall with an open entry so `resolveHoleJunctions` cuts the exact
 * doorway and stitches the mitered corners cleanly!
 */
export function snapPieceToWall(
  piece: ModularPieceInstance,
  wall: WallEdgeMatch
): void {
  const yawDeg = wall.yawDeg;
  const yawRad = (yawDeg * Math.PI) / 180;
  const fwdX = -Math.sin(yawRad);
  const fwdZ = -Math.cos(yawRad);

  if (piece.kind === 'walkway_connector') {
    const w = Math.max(0.5, piece.width ?? 1.35);
    const l = Math.max(0.5, piece.length ?? w);
    const halfL = l * 0.5;
    piece.yawDeg = yawDeg;
    piece.position = [
      Number((wall.position[0] + fwdX * halfL).toFixed(4)),
      Number(wall.position[1].toFixed(4)),
      Number((wall.position[2] + fwdZ * halfL).toFixed(4)),
    ];
    return;
  }

  if (piece.kind === 'green_pad' && (piece.shape ?? 'octagon') === 'octagon') {
    const w = 2.0;
    const radius = Number((w / (2 * Math.sin(Math.PI / 8))).toFixed(4));
    const apothem = w / (2 * Math.tan(Math.PI / 8));
    piece.radius = radius;
    piece.yawDeg = yawDeg;
    piece.position = [
      Number((wall.position[0] + fwdX * apothem).toFixed(4)),
      Number(wall.position[1].toFixed(4)),
      Number((wall.position[2] + fwdZ * apothem).toFixed(4)),
    ];
    piece.openEdges = [1];
  } else {
    piece.position = [...wall.position];
    piece.yawDeg = yawDeg;
    piece.bumperBack = false;
    if (piece.bumperBackHeight !== undefined) {
      piece.bumperBackHeight = 0;
    }
  }
}

/**
 * Snaps a newly created spline's start flush onto any point along another segment's wall.
 */
export function snapSplineStartToWall(
  spline: SplineTrack,
  wall: WallEdgeMatch
): void {
  const [sx, sy, sz] = wall.position;
  const [fwdX, fwdZ] = wall.outDir;
  const rightX = -fwdZ;
  const rightZ = fwdX;
  const isWalkway = spline.profile === 'walkway';
  const w = isWalkway ? 1.15 : 1.9;
  if (isWalkway) {
    spline.points = [
      {
        position: [sx, sy, sz],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [
          Number((sx + fwdX * 1.8).toFixed(4)),
          sy,
          Number((sz + fwdZ * 1.8).toFixed(4)),
        ],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
      {
        position: [
          Number((sx + fwdX * 3.6).toFixed(4)),
          sy,
          Number((sz + fwdZ * 3.6).toFixed(4)),
        ],
        width: w,
        bankDeg: 0,
        leftBumper: true,
        rightBumper: true,
      },
    ];
    spline.startCapBumper = false;
    spline.endCapBumper = false;
    return;
  }
  spline.points = [
    {
      position: [sx, sy, sz],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
    {
      position: [
        Number((sx + fwdX * 2.1 + rightX * 0.45).toFixed(4)),
        sy,
        Number((sz + fwdZ * 2.1 + rightZ * 0.45).toFixed(4)),
      ],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
    {
      position: [
        Number((sx + fwdX * 4.2 + rightX * 0.1).toFixed(4)),
        sy,
        Number((sz + fwdZ * 4.2 + rightZ * 0.1).toFixed(4)),
      ],
      width: w,
      bankDeg: 0,
      leftBumper: true,
      rightBumper: true,
    },
  ];
  spline.startCapBumper = false;
}

/**
 * Snaps an existing spline's first or last point onto a point along another segment's wall.
 */
export function snapSplinePointToWall(
  spline: SplineTrack,
  pointIndex: number,
  wall: WallEdgeMatch
): void {
  const pt = spline.points[pointIndex];
  if (!pt) return;
  pt.position = [...wall.position];
  if (pointIndex === 0) {
    spline.startCapBumper = false;
  } else if (pointIndex === spline.points.length - 1) {
    spline.endCapBumper = false;
  }
}

export function createPieceFromPreset(
  presetId: PiecePresetId,
  pos: Vec3Tuple,
  yawDeg: number
): ModularPieceInstance {
  const preset =
    PIECE_PRESETS.find((p) => p.id === presetId) ?? PIECE_PRESETS[0];
  const uid = `pc-${presetId}-${Math.random().toString(36).slice(2, 6)}`;
  return preset.create(uid, pos, yawDeg);
}

export type PieceDragSnapResult =
  | {
      kind: 'socket';
      pieceEnd: 'entry' | 'exit';
      match: SocketMatch;
    }
  | {
      kind: 'wall';
      pieceEnd: 'entry' | 'exit';
      wall: WallEdgeMatch;
    };

/**
 * Finds the best magnetic socket (matching EITHER the dragged piece's `entry` OR `exit`
 * against any other piece/spline's `entry`/`exit` socket) or nearby wall edge for a
 * track piece being dragged in the Designer.
 */
export function findBestDragSnapForPiece(
  hole: HoleDefinition,
  candidate: ModularPieceInstance,
  excludeIds: ReadonlySet<string>,
  snapRadius = 0.7,
  maxDeltaY = 0.85
): PieceDragSnapResult | null {
  const isWalkwayConnector = candidate.kind === 'walkway_connector';
  const allTargets = collectHoleSockets(hole).filter((item) => {
    if (excludeIds.has(item.pieceId)) return false;
    if (isWalkwayConnector) {
      return (
        Boolean(item.socket.walkway) &&
        isAttachableSocketName(item.socket.name, 'walkway')
      );
    }
    return (
      !item.socket.walkway &&
      (item.socket.name === 'exit' || item.socket.name === 'entry')
    );
  });
  const built = buildModularPiece(candidate, { deferCurbs: true });

  if (isWalkwayConnector) {
    const w = Math.max(0.5, candidate.width ?? 1.35);
    const l = Math.max(0.5, candidate.length ?? w);
    const halfL = l * 0.5;
    let bestWalkSock: { match: SocketMatch; score: number } | null = null;
    for (const target of allTargets) {
      const s = target.socket;
      const outYaw = s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
      const outRad = (outYaw * Math.PI) / 180;
      const expectedCx = s.position[0] + -Math.sin(outRad) * halfL;
      const expectedCz = s.position[2] + -Math.cos(outRad) * halfL;
      const distXZ = Math.hypot(
        candidate.position[0] - expectedCx,
        candidate.position[2] - expectedCz
      );
      if (distXZ > snapRadius + 0.15) continue;
      const dy = Math.abs(candidate.position[1] - s.position[1]);
      if (dy > maxDeltaY) continue;
      const dist3D = Math.hypot(distXZ, dy);
      if (!bestWalkSock || dist3D < bestWalkSock.score) {
        bestWalkSock = {
          match: {
            sourceKind: target.sourceKind,
            pieceId: target.pieceId,
            socket: s,
            distance: dist3D,
          },
          score: dist3D,
        };
      }
    }
    if (bestWalkSock) {
      return { kind: 'socket', pieceEnd: 'entry', match: bestWalkSock.match };
    }

    const sideSockets = built.sockets.filter(
      (s) =>
        s.name === 'north' ||
        s.name === 'south' ||
        s.name === 'east' ||
        s.name === 'west'
    );
    let bestEdge: WallEdgeMatch | null = null;
    for (const ss of sideSockets) {
      const shapeEdge = findNearestShapeEdgeTarget(
        hole,
        [ss.position[0], ss.position[2]],
        0.55,
        candidate.id,
        ss.position[1],
        maxDeltaY
      );
      if (shapeEdge && !excludeIds.has(shapeEdge.ownerId)) {
        if (!bestEdge || shapeEdge.distance < bestEdge.distance) {
          bestEdge = shapeEdge;
        }
      }
      const wall = findNearestWallTarget(
        hole,
        [ss.position[0], ss.position[2]],
        0.45,
        candidate.id,
        ss.position[1],
        maxDeltaY
      );
      if (wall && !excludeIds.has(wall.ownerId)) {
        if (!bestEdge || wall.distance < bestEdge.distance) {
          bestEdge = wall;
        }
      }
    }
    if (bestEdge) {
      return { kind: 'wall', pieceEnd: 'entry', wall: bestEdge };
    }
    return null;
  }

  let bestSocket: {
    pieceEnd: 'entry' | 'exit';
    match: SocketMatch;
    score: number;
  } | null = null;

  if (candidate.kind === 'green_pad') {
    const r = candidate.radius ?? 2.2;
    const apothem =
      (candidate.shape ?? 'octagon') === 'octagon'
        ? r * Math.cos(Math.PI / 8)
        : r;
    for (const target of allTargets) {
      const s = target.socket;
      const yawDeg = s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
      const yawRad = (yawDeg * Math.PI) / 180;
      const expectedCx = s.position[0] + -Math.sin(yawRad) * apothem;
      const expectedCz = s.position[2] + -Math.cos(yawRad) * apothem;
      const distXZ = Math.hypot(
        candidate.position[0] - expectedCx,
        candidate.position[2] - expectedCz
      );
      if (distXZ > snapRadius) continue;
      const dy = Math.abs(candidate.position[1] - s.position[1]);
      if (dy > maxDeltaY) continue;
      const dist3D = Math.hypot(distXZ, dy);
      const bias = s.name === 'exit' ? 0 : 0.05;
      if (!bestSocket || dist3D + bias < bestSocket.score) {
        bestSocket = {
          pieceEnd: 'entry',
          match: {
            sourceKind: target.sourceKind,
            pieceId: target.pieceId,
            socket: s,
            distance: dist3D,
          },
          score: dist3D + bias,
        };
      }
    }
    return bestSocket
      ? { kind: 'socket', pieceEnd: bestSocket.pieceEnd, match: bestSocket.match }
      : null;
  }

  const candSockets = built.sockets.filter(
    (s): s is PieceSocket & { name: 'entry' | 'exit' } =>
      s.name === 'entry' || s.name === 'exit'
  );

  for (const cs of candSockets) {
    for (const target of allTargets) {
      const ts = target.socket;
      const distXZ = Math.hypot(
        cs.position[0] - ts.position[0],
        cs.position[2] - ts.position[2]
      );
      if (distXZ > snapRadius) continue;
      const dy = Math.abs(cs.position[1] - ts.position[1]);
      if (dy > maxDeltaY) continue;
      const dist3D = Math.hypot(distXZ, dy);
      // Slightly prefer natural head-to-tail joins (`entry <-> exit`) over head-to-head
      const oppositeEnds = cs.name !== ts.name;
      const bias = oppositeEnds ? 0 : 0.06;
      const score = dist3D + bias;
      if (!bestSocket || score < bestSocket.score) {
        bestSocket = {
          pieceEnd: cs.name,
          match: {
            sourceKind: target.sourceKind,
            pieceId: target.pieceId,
            socket: ts,
            distance: dist3D,
          },
          score,
        };
      }
    }
  }

  if (bestSocket) {
    return {
      kind: 'socket',
      pieceEnd: bestSocket.pieceEnd,
      match: bestSocket.match,
    };
  }

  // Fallback: snap piece entry OR exit flush onto a nearby wall/green edge
  let bestWallSnap: { pieceEnd: 'entry' | 'exit'; wall: WallEdgeMatch } | null =
    null;
  for (const cs of candSockets) {
    const wall = findNearestWallTarget(
      hole,
      [cs.position[0], cs.position[2]],
      0.45,
      candidate.id,
      cs.position[1]
    );
    if (!wall || excludeIds.has(wall.ownerId)) continue;
    if (!bestWallSnap || wall.distance < bestWallSnap.wall.distance) {
      bestWallSnap = { pieceEnd: cs.name, wall };
    }
  }
  if (bestWallSnap) {
    return {
      kind: 'wall',
      pieceEnd: bestWallSnap.pieceEnd,
      wall: bestWallSnap.wall,
    };
  }

  return null;
}

function normalizePitchForSnap(rawPitch: number): number {
  let norm = ((rawPitch % 360) + 360) % 360;
  if (norm > 180) norm -= 360;
  return Math.abs(norm) < 0.5 ? 0 : Number(norm.toFixed(1));
}

/**
 * Aligns a dragged track piece onto a `PieceDragSnapResult` while preserving its
 * authored width. Pass `openWalls = true` on drop/commit to remove mated end-caps.
 */
export function applyPieceDragSnap(
  piece: ModularPieceInstance,
  snap: PieceDragSnapResult,
  hole: HoleDefinition,
  openWalls = false
): void {
  if (snap.kind === 'wall') {
    if (snap.pieceEnd === 'entry') {
      snapPieceToWall(piece, snap.wall);
    } else {
      // Align piece's EXIT socket flush onto the wall facing inward (`wall.yawDeg + 180`)
      const desiredExitYaw = (snap.wall.yawDeg + 180) % 360;
      const probeZero = buildModularPiece(
        { ...piece, position: [0, 0, 0], yawDeg: 0 },
        { deferCurbs: true }
      );
      const exitRelYaw =
        probeZero.sockets.find((sock) => sock.name === 'exit')?.yawDeg ?? 0;
      const alignedYaw = Number((desiredExitYaw - exitRelYaw).toFixed(2));
      const probeAligned = buildModularPiece(
        { ...piece, position: [0, 0, 0], yawDeg: alignedYaw },
        { deferCurbs: true }
      );
      const exitOffset = probeAligned.sockets.find(
        (sock) => sock.name === 'exit'
      )?.position ?? [0, 0, 0];
      piece.yawDeg = alignedYaw;
      piece.position = [
        Number((snap.wall.position[0] - exitOffset[0]).toFixed(4)),
        Number((snap.wall.position[1] - exitOffset[1]).toFixed(4)),
        Number((snap.wall.position[2] - exitOffset[2]).toFixed(4)),
      ];
      piece.bumperFront = false;
      if (piece.bumperFrontHeight !== undefined) {
        piece.bumperFrontHeight = 0;
      }
    }
    return;
  }

  const s = snap.match.socket;
  if (piece.kind === 'walkway_connector') {
    snapPieceToSocket(piece, snap.match, hole);
    return;
  }
  if (piece.kind === 'green_pad') {
    const yawDeg = s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
    const yawRad = (yawDeg * Math.PI) / 180;
    const r = piece.radius ?? 2.2;
    const apothem =
      (piece.shape ?? 'octagon') === 'octagon'
        ? r * Math.cos(Math.PI / 8)
        : r;
    piece.yawDeg = yawDeg;
    piece.position = [
      Number((s.position[0] + -Math.sin(yawRad) * apothem).toFixed(4)),
      Number(s.position[1].toFixed(4)),
      Number((s.position[2] + -Math.cos(yawRad) * apothem).toFixed(4)),
    ];
    if (openWalls) {
      openSocketWall(snap.match, hole);
    }
    return;
  }

  const normPitch = normalizePitchForSnap(s.pitchDeg ?? 0);
  const relSweep = (piece.exitAngleDeg ?? 0) - (piece.entryAngleDeg ?? 0);

  if (snap.pieceEnd === 'entry') {
    const yawDeg = s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
    piece.position = [
      Number(s.position[0].toFixed(4)),
      Number(s.position[1].toFixed(4)),
      Number(s.position[2].toFixed(4)),
    ];
    piece.yawDeg = yawDeg;
    if (normPitch !== 0) {
      const matchedEntry = Number(
        (s.name === 'entry' ? -normPitch : normPitch).toFixed(1)
      );
      piece.entryAngleDeg = matchedEntry;
      piece.exitAngleDeg = Number(
        Math.max(-360, Math.min(720, matchedEntry + relSweep)).toFixed(1)
      );
      delete piece.slopeProfile;
      if (Math.abs(relSweep) < 0.5) {
        delete piece.deltaY;
      }
    }
    if (openWalls) {
      piece.bumperBack = false;
      if (piece.bumperBackHeight !== undefined) piece.bumperBackHeight = 0;
      openSocketWall(snap.match, hole);
    }
    return;
  }

  // snap.pieceEnd === 'exit': align piece's EXIT socket millimeter-exact onto target socket!
  const desiredExitYaw =
    s.name === 'entry' ? s.yawDeg : (s.yawDeg + 180) % 360;
  if (normPitch !== 0) {
    const matchedExit = Number(
      (s.name === 'exit' ? -normPitch : normPitch).toFixed(1)
    );
    const matchedEntry = Number(
      Math.max(-360, Math.min(720, matchedExit - relSweep)).toFixed(1)
    );
    if (Math.abs(matchedEntry) < 0.5) {
      delete piece.entryAngleDeg;
    } else {
      piece.entryAngleDeg = matchedEntry;
    }
    piece.exitAngleDeg = matchedExit;
    delete piece.slopeProfile;
    if (Math.abs(relSweep) < 0.5) {
      delete piece.deltaY;
    }
  }
  const probeZero = buildModularPiece(
    { ...piece, position: [0, 0, 0], yawDeg: 0 },
    { deferCurbs: true }
  );
  const exitZero = probeZero.sockets.find((sock) => sock.name === 'exit');
  const exitRelYaw = exitZero?.yawDeg ?? 0;
  const alignedYaw = Number((desiredExitYaw - exitRelYaw).toFixed(2));
  const probeAligned = buildModularPiece(
    { ...piece, position: [0, 0, 0], yawDeg: alignedYaw },
    { deferCurbs: true }
  );
  const exitOffset = probeAligned.sockets.find(
    (sock) => sock.name === 'exit'
  )?.position ?? [0, 0, 0];

  piece.yawDeg = alignedYaw;
  piece.position = [
    Number((s.position[0] - exitOffset[0]).toFixed(4)),
    Number((s.position[1] - exitOffset[1]).toFixed(4)),
    Number((s.position[2] - exitOffset[2]).toFixed(4)),
  ];
  if (openWalls) {
    piece.bumperFront = false;
    if (piece.bumperFrontHeight !== undefined) piece.bumperFrontHeight = 0;
    openSocketWall(snap.match, hole);
  }
}
