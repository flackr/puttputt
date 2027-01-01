import type { Vec3Tuple } from '../core/types.ts';
import type {
  BumperPath,
  HoleDefinition,
  MotionEasingKind,
  MotionKeyframe,
  MotionPath,
  PolygonSurface,
  SplineTrack,
} from '../course/schema.ts';
import {
  hasActiveMotionPath,
  type EvaluatedMotionPose,
} from '../physics/motion-path.ts';
import type { DesignerSelection } from './editor-state.ts';
import {
  collectGroupDescendantIds,
  getGroupableIdFromSelection,
} from './grouping.ts';

export interface MotionOwnerHandle {
  id: string;
  label: string;
  basePose: EvaluatedMotionPose;
  /** Whether the base entity schema supports yaw rotation (Node #1 Yaw editing) */
  supportsYaw: boolean;
  /** Whether the base entity schema supports full yaw/pitch/roll rotation (Node #1 Pitch/Roll editing) */
  supportsFullRotation: boolean;
  getMotion: () => MotionPath | undefined;
  setMotion: (m: MotionPath | undefined) => void;
}

/**
 * Resolves any motion-capable entity or group in `hole` by ID so Designer state,
 * Inspector UI, and 3D path gizmos share one unified motion-owner interface.
 */
export function findMotionOwnerInHole(
  hole: HoleDefinition,
  id: string
): MotionOwnerHandle | null {
  const grp = hole.groups?.find((g) => g.id === id);
  if (grp) {
    return {
      id: grp.id,
      label: `📦 ${grp.name}`,
      basePose: {
        position: [...grp.position],
        rotation: [grp.yawDeg ?? 0, grp.pitchDeg ?? 0, grp.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      supportsYaw: true,
      supportsFullRotation: true,
      getMotion: () => grp.motion,
      setMotion: (m) => {
        grp.motion = m;
      },
    };
  }
  const solid = hole.solids?.find((s) => s.id === id);
  if (solid) {
    return {
      id: solid.id,
      label: `🧊 ${solid.shape}`,
      basePose: {
        position: [...solid.position],
        rotation: [solid.yawDeg ?? 0, solid.pitchDeg ?? 0, solid.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      supportsYaw: true,
      supportsFullRotation: true,
      getMotion: () => solid.motion,
      setMotion: (m) => {
        solid.motion = m;
      },
    };
  }
  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) {
    return {
      id: piece.id,
      label: `🧱 ${piece.kind}`,
      basePose: {
        position: [...piece.position],
        rotation: [piece.yawDeg ?? 0, 0, 0],
        scale: [1, 1, 1],
      },
      supportsYaw: true,
      supportsFullRotation: false,
      getMotion: () => piece.motion,
      setMotion: (m) => {
        piece.motion = m;
      },
    };
  }
  const sp = hole.splines.find((s) => s.id === id);
  if (sp && sp.points.length > 0) {
    return {
      id: sp.id,
      label: `〰 Spline`,
      basePose: {
        position: sp.pivot ? [...sp.pivot] : [...sp.points[0].position],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      supportsYaw: false,
      supportsFullRotation: false,
      getMotion: () => sp.motion,
      setMotion: (m) => {
        sp.motion = m;
      },
    };
  }
  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) {
    return {
      id: poly.id,
      label: `⬟ ${poly.surface}`,
      basePose: {
        position: poly.pivot
          ? [
              poly.position[0] + poly.pivot[0],
              poly.position[1] + poly.pivot[1],
              poly.position[2] + poly.pivot[2],
            ]
          : [...poly.position],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      supportsYaw: false,
      supportsFullRotation: false,
      getMotion: () => poly.motion,
      setMotion: (m) => {
        poly.motion = m;
      },
    };
  }
  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) {
    return {
      id: obs.id,
      label: `🚧 ${obs.kind}`,
      basePose: {
        position: [...obs.position],
        rotation: [obs.yawDeg ?? 0, obs.pitchDeg ?? 0, obs.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      supportsYaw: true,
      supportsFullRotation: true,
      getMotion: () => obs.motion,
      setMotion: (m) => {
        obs.motion = m;
      },
    };
  }
  const prop = hole.props.find((p) => p.id === id);
  if (prop) {
    return {
      id: prop.id,
      label: `🌴 ${prop.kind}`,
      basePose: {
        position: [...prop.position],
        rotation: [prop.yawDeg ?? 0, prop.pitchDeg ?? 0, prop.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      supportsYaw: true,
      supportsFullRotation: true,
      getMotion: () => prop.motion,
      setMotion: (m) => {
        prop.motion = m;
      },
    };
  }
  const bm = hole.bumpers?.find((b) => b.id === id);
  if (bm && bm.points.length > 0) {
    return {
      id: bm.id,
      label: `🪵 Bumper`,
      basePose: {
        position: bm.pivot ? [...bm.pivot] : [...bm.points[0]],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      supportsYaw: false,
      supportsFullRotation: false,
      getMotion: () => bm.motion,
      setMotion: (m) => {
        bm.motion = m;
      },
    };
  }
  return null;
}

export function listAllMotionOwnersInHole(
  hole: HoleDefinition
): MotionOwnerHandle[] {
  const out: MotionOwnerHandle[] = [];
  const check = (id: string) => {
    const h = findMotionOwnerInHole(hole, id);
    if (h && h.getMotion()) out.push(h);
  };
  for (const g of hole.groups ?? []) check(g.id);
  for (const s of hole.solids ?? []) check(s.id);
  for (const p of hole.pieces) check(p.id);
  for (const sp of hole.splines) check(sp.id);
  for (const poly of hole.polygons) check(poly.id);
  for (const obs of hole.obstacles) check(obs.id);
  for (const pr of hole.props) check(pr.id);
  for (const bm of hole.bumpers ?? []) check(bm.id);
  return out;
}

export function createDefaultMotionPath(basePose: EvaluatedMotionPose): MotionPath {
  const k2: MotionKeyframe = {
    position: [
      Number((basePose.position[0] + 2.0).toFixed(3)),
      basePose.position[1],
      basePose.position[2],
    ],
    rotation: [...basePose.rotation],
    scale: [1, 1, 1],
    durationSec: 2.0,
    delaySec: 0,
    easing: 'ease-in-out',
  };
  return {
    enabled: true,
    alternate: true,
    phaseSec: 0,
    startDelaySec: 0,
    keyframes: [k2],
  };
}

/**
 * Resolves the pose of motion node `nodeIndex` (0 = base/start pose, 1..k = `keyframes[nodeIndex - 1]`).
 */
export function getMotionNodePose(
  owner: MotionOwnerHandle,
  nodeIndex: number
): EvaluatedMotionPose | null {
  const motion = owner.getMotion();
  if (!motion) return null;
  if (nodeIndex === 0) {
    return {
      position: [...owner.basePose.position],
      rotation: [...owner.basePose.rotation],
      scale: [...owner.basePose.scale],
    };
  }
  const kf = motion.keyframes[nodeIndex - 1];
  if (!kf) return null;
  return {
    position: [...kf.position],
    rotation: [...kf.rotation],
    scale: [...kf.scale],
  };
}

export function getMotionCentroid(
  basePos: Vec3Tuple,
  motion?: MotionPath | null
): Vec3Tuple | null {
  if (!motion || motion.keyframes.length === 0) return null;
  let sx = basePos[0];
  let sy = basePos[1];
  let sz = basePos[2];
  const n = motion.keyframes.length + 1;
  for (let i = 0; i < motion.keyframes.length; i++) {
    sx += motion.keyframes[i].position[0];
    sy += motion.keyframes[i].position[1];
    sz += motion.keyframes[i].position[2];
  }
  return [
    Number((sx / n).toFixed(3)),
    Number((sy / n).toFixed(3)),
    Number((sz / n).toFixed(3)),
  ];
}

/**
 * Returns the 3D Designer handle position for an object: the average (centroid) of
 * its base pose (Node #1) plus its target keyframe positions when it has an active
 * motion path, or its static `basePos` otherwise.
 */
export function getEntityHandlePosition(
  basePos: Vec3Tuple,
  motion?: MotionPath | null
): Vec3Tuple {
  if (hasActiveMotionPath(motion)) {
    const centroid = getMotionCentroid(basePos, motion);
    if (centroid) return centroid;
  }
  return basePos;
}

/**
 * Center of gravity (centroid) of all drawn control points of a spline track.
 */
export function getSplineCentroid(sp: SplineTrack): Vec3Tuple {
  const n = sp.points.length;
  if (n === 0) return [0, 0, 0];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    sx += sp.points[i].position[0];
    sy += sp.points[i].position[1];
    sz += sp.points[i].position[2];
  }
  return [
    Number((sx / n).toFixed(3)),
    Number((sy / n).toFixed(3)),
    Number((sz / n).toFixed(3)),
  ];
}

export function getSplinePivotWorld(sp: SplineTrack): Vec3Tuple {
  return sp.pivot ? [...sp.pivot] : getSplineCentroid(sp);
}

/**
 * Whole-object 3D Designer handle position for a drawn spline track: sits at its
 * custom `pivot` if set, otherwise at the center of gravity of all drawn nodes
 * (shifted by motion centroid when animated).
 */
export function getSplineHandlePosition(sp: SplineTrack): Vec3Tuple {
  const pivot = getSplinePivotWorld(sp);
  if (hasActiveMotionPath(sp.motion) && sp.points.length > 0) {
    const base0 = sp.pivot ?? sp.points[0].position;
    const motionHandle = getEntityHandlePosition(base0, sp.motion);
    return [
      Number((pivot[0] + (motionHandle[0] - base0[0])).toFixed(3)),
      Number((pivot[1] + (motionHandle[1] - base0[1])).toFixed(3)),
      Number((pivot[2] + (motionHandle[2] - base0[2])).toFixed(3)),
    ];
  }
  return pivot;
}

/**
 * Center of gravity (centroid) of all drawn vertices of a polygon surface in world space
 * (including plane tilt and per-vertex elevation offsets).
 */
export function getPolygonCentroidWorld(poly: PolygonSurface): Vec3Tuple {
  const n = poly.vertices.length;
  if (n === 0) return [...poly.position];
  const tiltXSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
  );
  const tiltZSlope = Math.tan(
    (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
  );
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    const v = poly.vertices[i];
    sx += poly.position[0] + v.x;
    sy += poly.position[1] + (v.y ?? 0) + v.x * tiltXSlope + v.z * tiltZSlope;
    sz += poly.position[2] + v.z;
  }
  return [
    Number((sx / n).toFixed(3)),
    Number((sy / n).toFixed(3)),
    Number((sz / n).toFixed(3)),
  ];
}

export function getPolygonPivotWorld(poly: PolygonSurface): Vec3Tuple {
  if (poly.pivot) {
    return [
      Number((poly.position[0] + poly.pivot[0]).toFixed(3)),
      Number((poly.position[1] + poly.pivot[1]).toFixed(3)),
      Number((poly.position[2] + poly.pivot[2]).toFixed(3)),
    ];
  }
  return getPolygonCentroidWorld(poly);
}

/**
 * Whole-object 3D Designer handle position for a polygon surface: sits at its
 * custom `pivot` if set, otherwise at the center of gravity of all drawn vertices
 * (shifted by motion centroid when animated).
 */
export function getPolygonHandlePosition(poly: PolygonSurface): Vec3Tuple {
  const pivot = getPolygonPivotWorld(poly);
  if (hasActiveMotionPath(poly.motion)) {
    const base0 = poly.pivot ? pivot : poly.position;
    const motionHandle = getEntityHandlePosition(base0, poly.motion);
    return [
      Number((pivot[0] + (motionHandle[0] - base0[0])).toFixed(3)),
      Number((pivot[1] + (motionHandle[1] - base0[1])).toFixed(3)),
      Number((pivot[2] + (motionHandle[2] - base0[2])).toFixed(3)),
    ];
  }
  return pivot;
}

/**
 * Center of gravity (centroid) of all drawn points of a standalone line/spline bumper.
 */
export function getBumperCentroid(bm: BumperPath): Vec3Tuple {
  const n = bm.points.length;
  if (n === 0) return [0, 0, 0];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < n; i++) {
    sx += bm.points[i][0];
    sy += bm.points[i][1];
    sz += bm.points[i][2];
  }
  return [
    Number((sx / n).toFixed(3)),
    Number((sy / n).toFixed(3)),
    Number((sz / n).toFixed(3)),
  ];
}

export function getBumperPivotWorld(bm: BumperPath): Vec3Tuple {
  return bm.pivot ? [...bm.pivot] : getBumperCentroid(bm);
}

/**
 * Whole-object 3D Designer handle position for a standalone bumper: sits at its
 * custom `pivot` if set, otherwise at the center of gravity of all drawn points
 * (shifted by motion centroid when animated).
 */
export function getBumperHandlePosition(bm: BumperPath): Vec3Tuple {
  const pivot = getBumperPivotWorld(bm);
  if (hasActiveMotionPath(bm.motion) && bm.points.length > 0) {
    const base0 = bm.pivot ?? bm.points[0];
    const motionHandle = getEntityHandlePosition(base0, bm.motion);
    return [
      Number((pivot[0] + (motionHandle[0] - base0[0])).toFixed(3)),
      Number((pivot[1] + (motionHandle[1] - base0[1])).toFixed(3)),
      Number((pivot[2] + (motionHandle[2] - base0[2])).toFixed(3)),
    ];
  }
  return pivot;
}

/**
 * Collects all entity & group IDs animated together under `ownerId`
 * (the owner itself, any nested group descendants, and any recursively anchored children).
 */
export function collectMotionAssemblyMemberIds(
  hole: HoleDefinition,
  ownerId: string
): Set<string> {
  const anchorMap = new Map<string, string>();
  for (const s of hole.solids ?? []) if (s.anchorId) anchorMap.set(s.id, s.anchorId);
  for (const p of hole.pieces) if (p.anchorId) anchorMap.set(p.id, p.anchorId);
  for (const sp of hole.splines) if (sp.anchorId) anchorMap.set(sp.id, sp.anchorId);
  for (const poly of hole.polygons) if (poly.anchorId) anchorMap.set(poly.id, poly.anchorId);
  for (const obs of hole.obstacles) if (obs.anchorId) anchorMap.set(obs.id, obs.anchorId);
  for (const pr of hole.props) if (pr.anchorId) anchorMap.set(pr.id, pr.anchorId);
  for (const bm of hole.bumpers ?? []) if (bm.anchorId) anchorMap.set(bm.id, bm.anchorId);
  for (const g of hole.groups ?? []) if (g.anchorId) anchorMap.set(g.id, g.anchorId);
  if (hole.tee.anchorId) anchorMap.set('tee', hole.tee.anchorId);
  for (const c of hole.cups) if (c.anchorId) anchorMap.set(c.id, c.anchorId);

  const members = new Set<string>([ownerId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const id of Array.from(members)) {
      const desc = collectGroupDescendantIds(hole, id);
      for (const e of desc.entityIds) {
        if (!members.has(e)) {
          members.add(e);
          grew = true;
        }
      }
      for (const cg of desc.childGroupIds) {
        if (!members.has(cg)) {
          members.add(cg);
          grew = true;
        }
      }
    }
    for (const [childId, parentId] of anchorMap) {
      if (members.has(parentId) && !members.has(childId)) {
        members.add(childId);
        grew = true;
      }
    }
  }
  return members;
}

/**
 * Returns true when the active Designer selection (or open group edit context) is
 * editing a vertex/sub-handle of `ownerId` or a descendant inside `ownerId`'s animated
 * assembly — in which case `ownerId` should freeze cleanly at Keyframe #1 (`basePose`).
 */
export function shouldFreezeMotionOwnerAtBase(
  hole: HoleDefinition,
  ownerId: string,
  selection: DesignerSelection | null,
  activeEditGroupId?: string | null
): boolean {
  const members = collectMotionAssemblyMemberIds(hole, ownerId);
  if (activeEditGroupId && members.has(activeEditGroupId)) {
    return true;
  }
  if (!selection) {
    return false;
  }
  if (selection.kind === 'motion_node') {
    // When editing a keyframe on an anchored or nested child motion owner,
    // freeze this ancestor owner at Keyframe #1 so the child's local keyframe
    // gizmo stays steady in world space.
    return selection.id !== ownerId && members.has(selection.id);
  }

  let targetId: string | null = null;
  if (
    selection.kind === 'wall_opening' ||
    selection.kind === 'wall_opening_a' ||
    selection.kind === 'wall_opening_b'
  ) {
    const op = hole.wallOpenings?.find((w) => w.id === selection.id);
    targetId = op?.ownerId ?? selection.id;
  } else if (selection.kind === 'tee') {
    targetId = 'tee';
  } else if (selection.kind === 'cup' || selection.kind === 'elevation') {
    targetId = selection.id;
  } else {
    targetId = getGroupableIdFromSelection(selection);
  }

  if (!targetId || !members.has(targetId)) {
    return false;
  }

  if (targetId === ownerId) {
    return (
      selection.kind === 'polygon_vertex' ||
      selection.kind === 'polygon_curve' ||
      selection.kind === 'polygon_interior' ||
      selection.kind === 'elevation' ||
      selection.kind === 'spline_point' ||
      selection.kind === 'bumper_point' ||
      selection.kind === 'obstacle_point' ||
      selection.kind === 'wall_opening_a' ||
      selection.kind === 'wall_opening_b'
    );
  }

  // Any child/descendant entity or child vertex inside this animated assembly freezes the owner at Keyframe #1!
  return true;
}

export const MOTION_EASING_OPTIONS: ReadonlyArray<{
  id: MotionEasingKind;
  label: string;
}> = [
  { id: 'linear', label: 'Linear' },
  { id: 'ease', label: 'Ease' },
  { id: 'ease-in', label: 'Ease In' },
  { id: 'ease-out', label: 'Ease Out' },
  { id: 'ease-in-out', label: 'Ease In-Out' },
];
