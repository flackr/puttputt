import type { Vec3Tuple } from '../core/types.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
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
  | 'tee_pad';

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
      },
    });
  }

  return out;
}

/**
 * Finds the nearest modular or spline `exit` / `entry` socket within `snapRadius`
 * so newly stamped pieces and splines magnetically align flush with stitched curbs
 * and automatically remove walls between joined segments.
 */
export function findNearestSocket(
  hole: HoleDefinition,
  targetXZ: [number, number],
  snapRadius = 1.25,
  excludeId?: string,
  targetY?: number,
  maxDeltaY = 0.75
): SocketMatch | null {
  const all = collectHoleSockets(hole);
  let best: SocketMatch | null = null;
  let bestScore = Infinity;

  for (const item of all) {
    if (excludeId && item.pieceId === excludeId) continue;
    if (item.socket.name !== 'exit' && item.socket.name !== 'entry') continue;
    const dx = item.socket.position[0] - targetXZ[0];
    const dz = item.socket.position[2] - targetXZ[1];
    const distXZ = Math.hypot(dx, dz);
    if (distXZ > snapRadius) continue;
    const dy =
      targetY !== undefined ? Math.abs(item.socket.position[1] - targetY) : 0;
    if (targetY !== undefined && dy > maxDeltaY) continue;
    const dist3D = Math.hypot(distXZ, dy);
    // Slightly prefer exit sockets over entry sockets when equidistant
    const bias = item.socket.name === 'exit' ? 0 : 0.05;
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
    if (s.name === 'exit' && parent.bumperFront) {
      parent.bumperFront = false;
    } else if (s.name === 'entry' && parent.bumperBack) {
      parent.bumperBack = false;
    }
  } else {
    const sp = hole.splines.find((x) => x.id === match.pieceId);
    if (!sp) return;
    if (s.name === 'exit') {
      sp.endCapBumper = false;
    } else if (s.name === 'entry') {
      sp.startCapBumper = false;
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
  const w = s.width || 2.0;

  const [sx, sy, sz] = s.position;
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
  const w = 1.9;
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
