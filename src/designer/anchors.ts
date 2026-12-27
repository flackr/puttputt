import type { Vec3Tuple } from '../core/types.ts';
import { pointInPolygon2D, samplePolygonPerimeter } from '../course/freeform-geometry.ts';
import { buildModularPiece } from '../course/modular-pieces.ts';
import {
  resolveSlidingGateSpec,
  type ElevationNode,
  type HoleDefinition,
} from '../course/schema.ts';
import { findNearestSocket, findNearestWallTarget } from './piece-palette.ts';

export type AnchorableKind =
  | 'piece'
  | 'spline'
  | 'polygon'
  | 'obstacle'
  | 'prop'
  | 'bumper'
  | 'sculpt'
  | 'wall_opening'
  | 'tee'
  | 'cup';

export interface AnchorableObjectInfo {
  id: string;
  kind: AnchorableKind;
  label: string;
  position: Vec3Tuple;
  yawDeg: number;
  anchorId?: string;
}

export interface AnchorTransformFrame {
  position: Vec3Tuple;
  yawDeg: number;
  exitPosition?: Vec3Tuple;
  exitYawDeg?: number;
}

export const TEE_ANCHOR_ID = 'tee';

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function round1(n: number): number {
  return Number(n.toFixed(1));
}

function rotatePointAroundY(
  pt: Vec3Tuple,
  pivotBefore: Vec3Tuple,
  pivotAfter: Vec3Tuple,
  cosY: number,
  sinY: number
): Vec3Tuple {
  const dx = pt[0] - pivotBefore[0];
  const dy = pt[1] - pivotBefore[1];
  const dz = pt[2] - pivotBefore[2];
  return [
    round3(pivotAfter[0] + dx * cosY + dz * sinY),
    round3(pivotAfter[1] + dy),
    round3(pivotAfter[2] - dx * sinY + dz * cosY),
  ];
}

function isFlushOverlayPolygon(poly: HoleDefinition['polygons'][number]): boolean {
  return (
    (poly.surface === 'sand' ||
      poly.surface === 'ice' ||
      poly.surface === 'boost') &&
    (poly.thickness ?? 0) <= 0.001
  );
}

export function holeElevationNodeId(
  node: ElevationNode,
  index: number
): string {
  return node.id && node.id.trim() ? node.id : `elev:${index}`;
}

function findHoleElevationNode(
  hole: HoleDefinition,
  id: string
): { node: ElevationNode; index: number } | null {
  const nodes = hole.elevationNodes;
  if (!nodes) return null;
  for (let i = 0; i < nodes.length; i++) {
    if (holeElevationNodeId(nodes[i], i) === id) {
      return { node: nodes[i], index: i };
    }
  }
  return null;
}

export function getAnchorableIdFromSelection(
  sel: { kind: string; id: string; subIndex?: number } | null,
  hole?: HoleDefinition | null
): string | null {
  if (!sel) return null;
  switch (sel.kind) {
    case 'tee':
      return TEE_ANCHOR_ID;
    case 'hole_elevation': {
      if (sel.subIndex === undefined) return null;
      const node = hole?.elevationNodes?.[sel.subIndex];
      return node ? holeElevationNodeId(node, sel.subIndex) : null;
    }
    case 'cup':
    case 'piece':
    case 'spline':
    case 'spline_point':
    case 'polygon':
    case 'polygon_vertex':
    case 'polygon_curve':
    case 'polygon_interior':
    case 'bumper':
    case 'bumper_point':
    case 'wall_opening':
    case 'wall_opening_a':
    case 'wall_opening_b':
    case 'obstacle':
    case 'obstacle_point':
    case 'prop':
      return sel.id;
    default:
      return null;
  }
}

export function listAnchorableObjects(
  hole: HoleDefinition
): AnchorableObjectInfo[] {
  const out: AnchorableObjectInfo[] = [];

  for (const p of hole.pieces) {
    const rawAngle = p.angleDeg ?? (p.kind === 'curve' ? 90 : 0);
    const typeName =
      p.kind === 'green_pad'
        ? 'Green Pad'
        : p.kind === 'walkway_connector'
          ? 'Walkway Hub'
          : Math.abs(rawAngle) > 0.5
            ? 'Curved Track'
            : 'Track';
    out.push({
      id: p.id,
      kind: 'piece',
      label: `${typeName} (${p.id})`,
      position: [...p.position],
      yawDeg: p.yawDeg,
      anchorId: p.anchorId,
    });
  }

  for (const sp of hole.splines) {
    const pos: Vec3Tuple =
      sp.points.length > 0 ? [...sp.points[0].position] : [0, 0, 0];
    const prof = sp.profile && sp.profile !== 'flat' ? ` ${sp.profile}` : '';
    out.push({
      id: sp.id,
      kind: 'spline',
      label: `Spline${prof} (${sp.id})`,
      position: pos,
      yawDeg: 0,
      anchorId: sp.anchorId,
    });
  }

  for (const poly of hole.polygons) {
    const kindLabel =
      poly.surface === 'rough'
        ? 'Ground'
        : isFlushOverlayPolygon(poly)
          ? `Flush ${poly.surface}`
          : `Shape (${poly.surface})`;
    out.push({
      id: poly.id,
      kind: 'polygon',
      label: `${kindLabel} (${poly.id})`,
      position: [...poly.position],
      yawDeg: 0,
      anchorId: poly.anchorId,
    });
  }

  for (const bm of hole.bumpers ?? []) {
    const pos: Vec3Tuple = bm.points.length > 0 ? [...bm.points[0]] : [0, 0, 0];
    out.push({
      id: bm.id,
      kind: 'bumper',
      label: `Bumper (${bm.id})`,
      position: pos,
      yawDeg: 0,
      anchorId: bm.anchorId,
    });
  }

  for (const obs of hole.obstacles) {
    out.push({
      id: obs.id,
      kind: 'obstacle',
      label: `Obstacle: ${obs.kind.replace(/_/g, ' ')} (${obs.id})`,
      position: [...obs.position],
      yawDeg: obs.yawDeg,
      anchorId: obs.anchorId,
    });
  }

  for (const prop of hole.props) {
    out.push({
      id: prop.id,
      kind: 'prop',
      label: `Prop: ${prop.kind.replace(/_/g, ' ')} (${prop.id})`,
      position: [...prop.position],
      yawDeg: prop.yawDeg ?? 0,
      anchorId: prop.anchorId,
    });
  }

  out.push({
    id: TEE_ANCHOR_ID,
    kind: 'tee',
    label: 'Tee',
    position: [...hole.tee.position],
    yawDeg: hole.tee.yawDeg,
    anchorId: hole.tee.anchorId,
  });

  for (const cup of hole.cups) {
    out.push({
      id: cup.id,
      kind: 'cup',
      label: `Cup (${cup.id})`,
      position: [...cup.position],
      yawDeg: 0,
      anchorId: cup.anchorId,
    });
  }

  for (let i = 0; i < (hole.elevationNodes?.length ?? 0); i++) {
    const node = hole.elevationNodes![i];
    out.push({
      id: holeElevationNodeId(node, i),
      kind: 'sculpt',
      label: `Sculpt #${i + 1} (${node.deltaY >= 0 ? 'Mound' : 'Bowl'})`,
      position: [node.x, node.baseY ?? 0, node.z],
      yawDeg: 0,
      anchorId: node.anchorId,
    });
  }

  for (const op of hole.wallOpenings ?? []) {
    out.push({
      id: op.id,
      kind: 'wall_opening',
      label: `Wall Opening (${op.id})`,
      position: [
        (op.pointA[0] + op.pointB[0]) * 0.5,
        (op.pointA[1] + op.pointB[1]) * 0.5,
        (op.pointA[2] + op.pointB[2]) * 0.5,
      ],
      yawDeg: 0,
      anchorId: op.anchorId,
    });
  }

  return out;
}

export function getObjectAnchorId(
  hole: HoleDefinition,
  id: string
): string | undefined {
  if (id === TEE_ANCHOR_ID) return hole.tee.anchorId;
  const cup = hole.cups.find((c) => c.id === id);
  if (cup) return cup.anchorId;
  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) return piece.anchorId;
  const sp = hole.splines.find((s) => s.id === id);
  if (sp) return sp.anchorId;
  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) return poly.anchorId;
  const bm = (hole.bumpers ?? []).find((b) => b.id === id);
  if (bm) return bm.anchorId;
  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) return obs.anchorId;
  const prop = hole.props.find((p) => p.id === id);
  if (prop) return prop.anchorId;
  const sculpt = findHoleElevationNode(hole, id);
  if (sculpt) return sculpt.node.anchorId;
  const op = (hole.wallOpenings ?? []).find((w) => w.id === id);
  if (op) return op.anchorId;
  return undefined;
}

/**
 * Returns true if anchoring `childId` to `parentId` would introduce a cycle
 * (including self-anchoring `childId === parentId`).
 */
export function wouldCreateAnchorCycle(
  hole: HoleDefinition,
  childId: string,
  parentId: string
): boolean {
  if (childId === parentId) return true;
  const visited = new Set<string>([childId]);
  let cur: string | undefined = parentId;
  let guard = 0;
  while (cur && guard < 128) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = getObjectAnchorId(hole, cur);
    guard++;
  }
  return false;
}

export function setObjectAnchorId(
  hole: HoleDefinition,
  childId: string,
  parentId: string | null | undefined
): boolean {
  const cleanParent = parentId && parentId.trim() ? parentId.trim() : undefined;
  if (cleanParent) {
    // Verify parent actually exists in the hole and creates no cycle
    const exists = listAnchorableObjects(hole).some((o) => o.id === cleanParent);
    if (!exists || wouldCreateAnchorCycle(hole, childId, cleanParent)) {
      return false;
    }
  }

  const assign = (obj: { anchorId?: string }): boolean => {
    if (cleanParent) {
      obj.anchorId = cleanParent;
    } else {
      delete obj.anchorId;
    }
    return true;
  };

  if (childId === TEE_ANCHOR_ID) return assign(hole.tee);
  const cup = hole.cups.find((c) => c.id === childId);
  if (cup) return assign(cup);
  const piece = hole.pieces.find((p) => p.id === childId);
  if (piece) return assign(piece);
  const sp = hole.splines.find((s) => s.id === childId);
  if (sp) return assign(sp);
  const poly = hole.polygons.find((p) => p.id === childId);
  if (poly) return assign(poly);
  const bm = (hole.bumpers ?? []).find((b) => b.id === childId);
  if (bm) return assign(bm);
  const obs = hole.obstacles.find((o) => o.id === childId);
  if (obs) return assign(obs);
  const prop = hole.props.find((p) => p.id === childId);
  if (prop) return assign(prop);
  const sculpt = findHoleElevationNode(hole, childId);
  if (sculpt) return assign(sculpt.node);
  const op = (hole.wallOpenings ?? []).find((w) => w.id === childId);
  if (op) return assign(op);
  return false;
}

export function listValidAnchorTargets(
  hole: HoleDefinition,
  childId: string
): AnchorableObjectInfo[] {
  return listAnchorableObjects(hole).filter(
    (obj) => !wouldCreateAnchorCycle(hole, childId, obj.id)
  );
}

export function listDirectAnchoredChildren(
  hole: HoleDefinition,
  parentId: string
): AnchorableObjectInfo[] {
  return listAnchorableObjects(hole).filter((obj) => obj.anchorId === parentId);
}

/**
 * Captures an object's current anchor transform frame (root pivot + yaw, plus
 * exit socket pose for modular track pieces) BEFORE a mutation so child deltas
 * can be propagated accurately afterward.
 */
export function captureAnchorFrame(
  hole: HoleDefinition,
  id: string
): AnchorTransformFrame | null {
  if (id === TEE_ANCHOR_ID) {
    return { position: [...hole.tee.position], yawDeg: hole.tee.yawDeg };
  }
  const cup = hole.cups.find((c) => c.id === id);
  if (cup) return { position: [...cup.position], yawDeg: 0 };

  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) {
    const frame: AnchorTransformFrame = {
      position: [...piece.position],
      yawDeg: piece.yawDeg,
    };
    if (piece.kind !== 'green_pad' && piece.kind !== 'walkway_connector') {
      const built = buildModularPiece(piece, { deferCurbs: true });
      const exitSock = built.sockets.find((s) => s.name === 'exit');
      if (exitSock) {
        frame.exitPosition = [...exitSock.position];
        frame.exitYawDeg = exitSock.yawDeg;
      }
    }
    return frame;
  }

  const sp = hole.splines.find((s) => s.id === id);
  if (sp && sp.points.length > 0) {
    return { position: [...sp.points[0].position], yawDeg: 0 };
  }

  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) return { position: [...poly.position], yawDeg: 0 };

  const bm = (hole.bumpers ?? []).find((b) => b.id === id);
  if (bm && bm.points.length > 0) {
    return { position: [...bm.points[0]], yawDeg: 0 };
  }

  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) return { position: [...obs.position], yawDeg: obs.yawDeg };

  const prop = hole.props.find((p) => p.id === id);
  if (prop) return { position: [...prop.position], yawDeg: prop.yawDeg ?? 0 };

  const sculpt = findHoleElevationNode(hole, id);
  if (sculpt) {
    return {
      position: [sculpt.node.x, sculpt.node.baseY ?? 0, sculpt.node.z],
      yawDeg: 0,
    };
  }

  const op = (hole.wallOpenings ?? []).find((w) => w.id === id);
  if (op) {
    return {
      position: [
        (op.pointA[0] + op.pointB[0]) * 0.5,
        (op.pointA[1] + op.pointB[1]) * 0.5,
        (op.pointA[2] + op.pointB[2]) * 0.5,
      ],
      yawDeg: 0,
    };
  }

  return null;
}

function applyRigidTransformToObject(
  hole: HoleDefinition,
  id: string,
  pivotBefore: Vec3Tuple,
  pivotAfter: Vec3Tuple,
  dYawDeg: number
): void {
  const rad = (dYawDeg * Math.PI) / 180;
  const cosY = Math.cos(rad);
  const sinY = Math.sin(rad);
  const hasRot = Math.abs(dYawDeg) > 1e-4;

  const xform = (pt: Vec3Tuple): Vec3Tuple =>
    rotatePointAroundY(pt, pivotBefore, pivotAfter, cosY, sinY);

  if (id === TEE_ANCHOR_ID) {
    hole.tee.position = xform(hole.tee.position);
    if (hasRot) hole.tee.yawDeg = round1(hole.tee.yawDeg + dYawDeg);
    return;
  }

  const cup = hole.cups.find((c) => c.id === id);
  if (cup) {
    cup.position = xform(cup.position);
    return;
  }

  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) {
    piece.position = xform(piece.position);
    if (hasRot) piece.yawDeg = round1(piece.yawDeg + dYawDeg);
    return;
  }

  const sp = hole.splines.find((s) => s.id === id);
  if (sp) {
    for (const pt of sp.points) {
      pt.position = xform(pt.position);
    }
    return;
  }

  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) {
    poly.position = xform(poly.position);
    if (hasRot) {
      for (const v of poly.vertices) {
        const vx = v.x;
        const vz = v.z;
        v.x = round3(vx * cosY + vz * sinY);
        v.z = round3(-vx * sinY + vz * cosY);
        if (v.curveControl) {
          const cx = v.curveControl[0];
          const cz = v.curveControl[1];
          v.curveControl = [
            round3(cx * cosY + cz * sinY),
            round3(-cx * sinY + cz * cosY),
          ];
        }
      }
      if (poly.elevationNodes) {
        for (const node of poly.elevationNodes) {
          const nx = node.x;
          const nz = node.z;
          node.x = round3(nx * cosY + nz * sinY);
          node.z = round3(-nx * sinY + nz * cosY);
        }
      }
    }
    return;
  }

  const bm = (hole.bumpers ?? []).find((b) => b.id === id);
  if (bm) {
    bm.points = bm.points.map((pt) => xform(pt));
    return;
  }

  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) {
    obs.position = xform(obs.position);
    if (hasRot) obs.yawDeg = round1(obs.yawDeg + dYawDeg);
    if (obs.pointA) obs.pointA = xform(obs.pointA);
    if (obs.pointB) obs.pointB = xform(obs.pointB);
    if (obs.kind === 'sliding_gate' && obs.pointA && obs.pointB) {
      const spec = resolveSlidingGateSpec(obs);
      obs.position = [...spec.center];
      obs.yawDeg = Number(spec.yawDeg.toFixed(2));
    }
    return;
  }

  const prop = hole.props.find((p) => p.id === id);
  if (prop) {
    prop.position = xform(prop.position);
    if (hasRot) prop.yawDeg = round1((prop.yawDeg ?? 0) + dYawDeg);
    return;
  }

  const sculpt = findHoleElevationNode(hole, id);
  if (sculpt) {
    const pt = xform([sculpt.node.x, sculpt.node.baseY ?? 0, sculpt.node.z]);
    sculpt.node.x = pt[0];
    sculpt.node.z = pt[2];
    if (sculpt.node.baseY !== undefined || Math.abs(pt[1]) > 1e-4) {
      sculpt.node.baseY = pt[1];
    }
    return;
  }

  const op = (hole.wallOpenings ?? []).find((w) => w.id === id);
  if (op) {
    op.pointA = xform(op.pointA);
    op.pointB = xform(op.pointB);
  }
}

/**
 * Propagates a parent object's transform change (translation, yaw rotation, and
 * for modular track pieces, exit-socket motion when length/arc/rise changes!)
 * recursively to every anchored child and descendant.
 */
export function propagateAnchorDelta(
  hole: HoleDefinition,
  parentId: string,
  beforeFrame: AnchorTransformFrame
): number {
  const afterFrame = captureAnchorFrame(hole, parentId);
  if (!afterFrame) return 0;

  const rootMoved =
    Math.hypot(
      afterFrame.position[0] - beforeFrame.position[0],
      afterFrame.position[1] - beforeFrame.position[1],
      afterFrame.position[2] - beforeFrame.position[2]
    ) > 1e-5 || Math.abs(afterFrame.yawDeg - beforeFrame.yawDeg) > 1e-4;

  const hasExitFrames = Boolean(
    beforeFrame.exitPosition &&
      afterFrame.exitPosition &&
      beforeFrame.exitYawDeg !== undefined &&
      afterFrame.exitYawDeg !== undefined
  );
  const exitMoved =
    hasExitFrames &&
    (Math.hypot(
      afterFrame.exitPosition![0] - beforeFrame.exitPosition![0],
      afterFrame.exitPosition![1] - beforeFrame.exitPosition![1],
      afterFrame.exitPosition![2] - beforeFrame.exitPosition![2]
    ) > 1e-5 ||
      Math.abs(afterFrame.exitYawDeg! - beforeFrame.exitYawDeg!) > 1e-4);

  if (!rootMoved && !exitMoved) return 0;

  const allObjects = listAnchorableObjects(hole);
  const childrenByParent = new Map<string, AnchorableObjectInfo[]>();
  for (const obj of allObjects) {
    if (!obj.anchorId) continue;
    let list = childrenByParent.get(obj.anchorId);
    if (!list) {
      list = [];
      childrenByParent.set(obj.anchorId, list);
    }
    list.push(obj);
  }

  const visited = new Set<string>([parentId]);
  let propagatedCount = 0;

  const walkSubtree = (
    nodeId: string,
    pivotBefore: Vec3Tuple,
    pivotAfter: Vec3Tuple,
    dYawDeg: number
  ): void => {
    const kids = childrenByParent.get(nodeId);
    if (!kids) return;
    for (const child of kids) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      applyRigidTransformToObject(
        hole,
        child.id,
        pivotBefore,
        pivotAfter,
        dYawDeg
      );
      propagatedCount++;
      walkSubtree(child.id, pivotBefore, pivotAfter, dYawDeg);
    }
  };

  const directKids = childrenByParent.get(parentId) ?? [];
  for (const child of directKids) {
    if (visited.has(child.id)) continue;
    visited.add(child.id);

    // If a child track/spline/green pad starts right at the parent Track piece's
    // exit socket, follow the exit socket's exact motion (handles stretching length,
    // curving arc°, and changing rise seamlessly!)
    const attachedToExit =
      hasExitFrames &&
      exitMoved &&
      Math.hypot(
        child.position[0] - beforeFrame.exitPosition![0],
        child.position[2] - beforeFrame.exitPosition![2]
      ) < 0.28 &&
      Math.abs(child.position[1] - beforeFrame.exitPosition![1]) < 0.28;

    const pBefore = attachedToExit
      ? beforeFrame.exitPosition!
      : beforeFrame.position;
    const pAfter = attachedToExit
      ? afterFrame.exitPosition!
      : afterFrame.position;
    const dYaw = attachedToExit
      ? afterFrame.exitYawDeg! - beforeFrame.exitYawDeg!
      : afterFrame.yawDeg - beforeFrame.yawDeg;

    if (
      Math.hypot(
        pAfter[0] - pBefore[0],
        pAfter[1] - pBefore[1],
        pAfter[2] - pBefore[2]
      ) > 1e-5 ||
      Math.abs(dYaw) > 1e-4
    ) {
      applyRigidTransformToObject(hole, child.id, pBefore, pAfter, dYaw);
      propagatedCount++;
      walkSubtree(child.id, pBefore, pAfter, dYaw);
    }
  }

  return propagatedCount;
}

/**
 * Re-parents any children pointing to `deletedId` onto `deletedId`'s own parent
 * (or unanchors them if `deletedId` had no parent) so no dangling anchor IDs remain.
 */
export function reparentChildrenOnDelete(
  hole: HoleDefinition,
  deletedId: string,
  fallbackParentId?: string
): void {
  const replacement =
    fallbackParentId && fallbackParentId !== deletedId
      ? fallbackParentId
      : undefined;

  const fix = (obj: { id?: string; anchorId?: string }): void => {
    if (obj.anchorId !== deletedId) return;
    if (replacement && obj.id !== replacement) {
      obj.anchorId = replacement;
    } else {
      delete obj.anchorId;
    }
  };

  if (hole.tee.anchorId === deletedId) {
    if (replacement && replacement !== TEE_ANCHOR_ID) {
      hole.tee.anchorId = replacement;
    } else {
      delete hole.tee.anchorId;
    }
  }
  for (const cup of hole.cups) fix(cup);
  for (const p of hole.pieces) fix(p);
  for (const s of hole.splines) fix(s);
  for (const poly of hole.polygons) fix(poly);
  for (const bm of hole.bumpers ?? []) fix(bm);
  for (const obs of hole.obstacles) fix(obs);
  for (const prop of hole.props) fix(prop);
  for (let i = 0; i < (hole.elevationNodes?.length ?? 0); i++) {
    const node = hole.elevationNodes![i];
    if (node.anchorId !== deletedId) continue;
    const nid = holeElevationNodeId(node, i);
    if (replacement && nid !== replacement) {
      node.anchorId = replacement;
    } else {
      delete node.anchorId;
    }
  }
  for (const op of hole.wallOpenings ?? []) fix(op);
}

function pointInTriXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple
): boolean {
  const det = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
  if (Math.abs(det) < 1e-9) return false;
  const w1 = ((b[2] - c[2]) * (px - c[0]) + (c[0] - b[0]) * (pz - c[2])) / det;
  const w2 = ((c[2] - a[2]) * (px - c[0]) + (a[0] - c[0]) * (pz - c[2])) / det;
  const w3 = 1 - w1 - w2;
  return w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4;
}

/**
 * Picks the most natural asymmetric parent anchor when placing a new object
 * at `worldPos` (e.g. tree -> ground/island, flush ice -> green/track, obstacle -> track/green,
 * fairway green -> island/mesa, snapped track -> parent track).
 */
export function findBestAutoAnchor(
  hole: HoleDefinition,
  childCategory:
    | 'prop'
    | 'obstacle'
    | 'flush_overlay'
    | 'tee'
    | 'cup'
    | 'bumper'
    | 'fairway_polygon'
    | 'track'
    | 'spline'
    | 'sculpt',
  worldPos: Vec3Tuple,
  options: {
    excludeId?: string;
    snappedOwnerId?: string;
    checkCycleForId?: string;
  } = {}
): string | undefined {
  const isBlocked = (candidateId: string): boolean => {
    if (candidateId === options.excludeId) return true;
    if (
      options.checkCycleForId &&
      wouldCreateAnchorCycle(hole, options.checkCycleForId, candidateId)
    ) {
      return true;
    }
    return false;
  };

  if (options.snappedOwnerId && !isBlocked(options.snappedOwnerId)) {
    return options.snappedOwnerId;
  }

  const [hx, hy, hz] = worldPos;
  const allowPlayable = childCategory !== 'fairway_polygon';
  const allowRough =
    childCategory === 'prop' ||
    childCategory === 'fairway_polygon' ||
    childCategory === 'track' ||
    childCategory === 'spline' ||
    childCategory === 'sculpt';

  let bestPlayable: { id: string; dy: number } | null = null;
  let bestRough: { id: string; dy: number } | null = null;

  if (allowPlayable) {
    // 1. Modular pieces
    for (const piece of hole.pieces) {
      if (isBlocked(piece.id)) continue;
      const built = buildModularPiece(piece, { deferCurbs: true });
      for (const tri of built.surfaceTriangles) {
        if (tri.normal[1] < 0.2) continue;
        if (!pointInTriXZ(hx, hz, tri.a, tri.b, tri.c)) continue;
        const ty = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
        const dy = Math.abs(hy - ty);
        if (dy <= 0.75 && (!bestPlayable || dy < bestPlayable.dy)) {
          bestPlayable = { id: piece.id, dy };
        }
      }
    }

    // 2. Splines
    for (const sp of hole.splines) {
      if (isBlocked(sp.id) || sp.points.length < 2) continue;
      const segs = sp.closed ? sp.points.length : sp.points.length - 1;
      for (let i = 0; i < segs; i++) {
        const a = sp.points[i];
        const b = sp.points[(i + 1) % sp.points.length];
        const dx = b.position[0] - a.position[0];
        const dz = b.position[2] - a.position[2];
        const lenSq = dx * dx + dz * dz;
        const t =
          lenSq > 1e-8
            ? Math.max(
                0,
                Math.min(
                  1,
                  ((hx - a.position[0]) * dx + (hz - a.position[2]) * dz) /
                    lenSq
                )
              )
            : 0;
        const px = a.position[0] + dx * t;
        const pz = a.position[2] + dz * t;
        const hw = (a.width + b.width) * 0.28;
        if (Math.hypot(hx - px, hz - pz) > Math.max(0.45, hw)) continue;
        const sy = a.position[1] + (b.position[1] - a.position[1]) * t;
        const dy = Math.abs(hy - sy);
        if (dy <= 0.75 && (!bestPlayable || dy < bestPlayable.dy)) {
          bestPlayable = { id: sp.id, dy };
        }
      }
    }
  }

  // 3. Polygons (playable non-flush greens AND/OR rough ground islands/mesas)
  for (const poly of hole.polygons) {
    if (isBlocked(poly.id)) continue;
    if (isFlushOverlayPolygon(poly)) continue; // never anchor onto a flush decal
    const isRough = poly.surface === 'rough' || poly.surface === 'oob';
    if (isRough && !allowRough) continue;
    if (!isRough && !allowPlayable) continue;
    const sampled = samplePolygonPerimeter(poly);
    if (sampled.length < 3) continue;
    const lx = hx - poly.position[0];
    const lz = hz - poly.position[2];
    if (!pointInPolygon2D(lx, lz, sampled)) continue;
    const tiltX = Math.tan(((poly.tiltXDeg ?? 0) * Math.PI) / 180);
    const tiltZ = Math.tan(((poly.tiltZDeg ?? 0) * Math.PI) / 180);
    const polyY = poly.position[1] + lx * tiltX + lz * tiltZ;
    const dy = Math.abs(hy - polyY);
    if (dy > 1.2) continue;
    if (isRough) {
      if (!bestRough || dy < bestRough.dy) {
        bestRough = { id: poly.id, dy };
      }
    } else if (!bestPlayable || dy < bestPlayable.dy) {
      bestPlayable = { id: poly.id, dy };
    }
  }

  return bestPlayable?.id ?? bestRough?.id;
}

/**
 * Automatically updates an object's anchor after it has been moved onto a new
 * surface/parent (or unanchors it if moved into empty space away from valid surfaces).
 * Top-level terrain polygons (rough islands/mesas) are never auto-anchored.
 */
export function autoAnchorMovedObject(
  hole: HoleDefinition,
  id: string
): string | undefined {
  let category:
    | 'prop'
    | 'obstacle'
    | 'flush_overlay'
    | 'tee'
    | 'cup'
    | 'bumper'
    | 'fairway_polygon'
    | 'track'
    | 'spline'
    | 'sculpt'
    | null = null;
  let pos: Vec3Tuple | null = null;
  let snappedOwnerId: string | undefined;

  if (id === TEE_ANCHOR_ID) {
    category = 'tee';
    pos = hole.tee.position;
  } else {
    const cup = hole.cups.find((c) => c.id === id);
    if (cup) {
      category = 'cup';
      pos = cup.position;
    }
  }

  if (!category) {
    const prop = hole.props.find((p) => p.id === id);
    if (prop) {
      category = 'prop';
      pos = prop.position;
    }
  }

  if (!category) {
    const obs = hole.obstacles.find((o) => o.id === id);
    if (obs) {
      category = 'obstacle';
      pos = obs.position;
    }
  }

  if (!category) {
    const bm = (hole.bumpers ?? []).find((b) => b.id === id);
    if (bm && bm.points.length > 0) {
      category = 'bumper';
      const n = bm.points.length;
      pos = [
        bm.points.reduce((a, p) => a + p[0], 0) / n,
        bm.points.reduce((a, p) => a + p[1], 0) / n,
        bm.points.reduce((a, p) => a + p[2], 0) / n,
      ];
    }
  }

  if (!category) {
    const poly = hole.polygons.find((p) => p.id === id);
    if (poly) {
      if (poly.surface === 'rough' || poly.surface === 'oob') {
        return poly.anchorId;
      }
      category = isFlushOverlayPolygon(poly)
        ? 'flush_overlay'
        : 'fairway_polygon';
      pos = poly.position;
    }
  }

  if (!category) {
    const piece = hole.pieces.find((p) => p.id === id);
    if (piece) {
      category = 'track';
      pos = piece.position;
      const sock = findNearestSocket(
        hole,
        [pos[0], pos[2]],
        0.45,
        piece.id,
        pos[1]
      );
      if (sock && !wouldCreateAnchorCycle(hole, piece.id, sock.pieceId)) {
        snappedOwnerId = sock.pieceId;
      } else {
        const wall = findNearestWallTarget(
          hole,
          [pos[0], pos[2]],
          0.35,
          piece.id,
          pos[1]
        );
        if (wall && !wouldCreateAnchorCycle(hole, piece.id, wall.ownerId)) {
          snappedOwnerId = wall.ownerId;
        }
      }
    }
  }

  if (!category) {
    const sp = hole.splines.find((s) => s.id === id);
    if (sp && sp.points.length > 0) {
      category = 'spline';
      pos = sp.points[0].position;
      const sock = findNearestSocket(
        hole,
        [pos[0], pos[2]],
        0.45,
        sp.id,
        pos[1]
      );
      if (sock && !wouldCreateAnchorCycle(hole, sp.id, sock.pieceId)) {
        snappedOwnerId = sock.pieceId;
      } else {
        const wall = findNearestWallTarget(
          hole,
          [pos[0], pos[2]],
          0.35,
          sp.id,
          pos[1]
        );
        if (wall && !wouldCreateAnchorCycle(hole, sp.id, wall.ownerId)) {
          snappedOwnerId = wall.ownerId;
        }
      }
    }
  }

  if (!category) {
    const sculpt = findHoleElevationNode(hole, id);
    if (sculpt) {
      category = 'sculpt';
      pos = [sculpt.node.x, sculpt.node.baseY ?? 0, sculpt.node.z];
    }
  }

  if (!category) {
    const op = (hole.wallOpenings ?? []).find((w) => w.id === id);
    if (op) {
      category = 'bumper';
      pos = [
        (op.pointA[0] + op.pointB[0]) * 0.5,
        (op.pointA[1] + op.pointB[1]) * 0.5,
        (op.pointA[2] + op.pointB[2]) * 0.5,
      ];
      if (op.ownerId && !wouldCreateAnchorCycle(hole, op.id, op.ownerId)) {
        snappedOwnerId = op.ownerId;
      }
    }
  }

  if (!category || !pos) return undefined;

  const nextParent = findBestAutoAnchor(hole, category, pos, {
    excludeId: id,
    checkCycleForId: id,
    snappedOwnerId,
  });
  setObjectAnchorId(hole, id, nextParent ?? null);
  return nextParent;
}
