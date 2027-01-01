import { detAsin, detAtan2, detCos, detSin } from '../core/det-math.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  DesignerGroup,
  HoleDefinition,
  MotionPath,
  SolidPrimitive,
} from '../course/schema.ts';
import { getSolidWorldCorners } from '../course/solid-geometry.ts';
import type { DesignerSelection } from './editor-state.ts';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function normDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return round1(d);
}

/** Builds 3x3 rotation matrix for Euler(pitch, yaw, roll, 'YXZ') matching solid-geometry.ts */
export function eulerYXZToMatrix(
  yawDeg: number,
  pitchDeg: number,
  rollDeg: number
): [number, number, number, number, number, number, number, number, number] {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const roll = (rollDeg * Math.PI) / 180;
  const cy = detCos(yaw);
  const sy = detSin(yaw);
  const cx = detCos(pitch);
  const sx = detSin(pitch);
  const cz = detCos(roll);
  const sz = detSin(roll);
  return [
    cy * cz + sy * sx * sz,
    -cy * sz + sy * sx * cz,
    sy * cx,
    cx * sz,
    cx * cz,
    -sx,
    -sy * cz + cy * sx * sz,
    sy * sz + cy * sx * cz,
    cy * cx,
  ];
}

export function mulMat3(
  a: [number, number, number, number, number, number, number, number, number],
  b: [number, number, number, number, number, number, number, number, number]
): [number, number, number, number, number, number, number, number, number] {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

/** Extracts Euler(pitch, yaw, roll, 'YXZ') in degrees from a 3x3 rotation matrix. */
export function matrixToEulerYXZ(
  m: [number, number, number, number, number, number, number, number, number]
): { yawDeg: number; pitchDeg: number; rollDeg: number } {
  // m[5] = -sin(pitch)
  const sinP = Math.max(-1, Math.min(1, -m[5]));
  const pitch = detAsin(sinP);
  let yaw = 0;
  let roll = 0;
  if (Math.abs(sinP) < 0.9999) {
    yaw = detAtan2(m[2], m[8]);
    roll = detAtan2(m[3], m[4]);
  } else {
    yaw = detAtan2(-m[6], m[0]);
    roll = 0;
  }
  return {
    yawDeg: normDeg((yaw * 180) / Math.PI),
    pitchDeg: normDeg((pitch * 180) / Math.PI),
    rollDeg: normDeg((roll * 180) / Math.PI),
  };
}

function rotatePointAroundPivot(
  pt: Vec3Tuple,
  pivot: Vec3Tuple,
  m: [number, number, number, number, number, number, number, number, number]
): Vec3Tuple {
  const dx = pt[0] - pivot[0];
  const dy = pt[1] - pivot[1];
  const dz = pt[2] - pivot[2];
  return [
    round3(pivot[0] + m[0] * dx + m[1] * dy + m[2] * dz),
    round3(pivot[1] + m[3] * dx + m[4] * dy + m[5] * dz),
    round3(pivot[2] + m[6] * dx + m[7] * dy + m[8] * dz),
  ];
}

export function getGroupableIdFromSelection(
  sel: DesignerSelection | null
): string | null {
  if (!sel) return null;
  switch (sel.kind) {
    case 'group':
    case 'solid':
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

export function getEntitySelectionById(
  hole: HoleDefinition,
  id: string
): DesignerSelection | null {
  if (hole.groups?.some((g) => g.id === id)) {
    return { kind: 'group', id };
  }
  if (hole.solids?.some((s) => s.id === id)) {
    return { kind: 'solid', id };
  }
  if (hole.pieces.some((p) => p.id === id)) {
    return { kind: 'piece', id };
  }
  if (hole.splines.some((s) => s.id === id)) {
    return { kind: 'spline', id };
  }
  if (hole.polygons.some((p) => p.id === id)) {
    return { kind: 'polygon', id };
  }
  if (hole.obstacles.some((o) => o.id === id)) {
    return { kind: 'obstacle', id };
  }
  if (hole.props.some((p) => p.id === id)) {
    return { kind: 'prop', id };
  }
  if (hole.bumpers?.some((b) => b.id === id)) {
    return { kind: 'bumper', id };
  }
  if (hole.wallOpenings?.some((w) => w.id === id)) {
    return { kind: 'wall_opening', id };
  }
  return null;
}

export function findParentGroup(
  hole: HoleDefinition,
  memberId: string
): DesignerGroup | null {
  const groups = hole.groups;
  if (!groups) return null;
  for (let i = 0; i < groups.length; i++) {
    if (groups[i].memberIds.includes(memberId)) {
      return groups[i];
    }
  }
  return null;
}

/**
 * Returns the mutable lockable object record for a DesignerSelection (resolving
 * sub-point selections to their owning entity).
 */
export function findLockableEntity(
  hole: HoleDefinition,
  sel: DesignerSelection | null
): { locked?: boolean } | null {
  if (!sel) return null;
  switch (sel.kind) {
    case 'tee':
      return hole.tee;
    case 'cup':
      return hole.cups.find((c) => c.id === sel.id) ?? hole.cups[0] ?? null;
    case 'group':
      return hole.groups?.find((g) => g.id === sel.id) ?? null;
    case 'piece':
      return hole.pieces.find((p) => p.id === sel.id) ?? null;
    case 'spline':
    case 'spline_point':
      return hole.splines.find((s) => s.id === sel.id) ?? null;
    case 'polygon':
    case 'polygon_vertex':
    case 'polygon_curve':
    case 'polygon_interior':
    case 'elevation':
      return hole.polygons.find((p) => p.id === sel.id) ?? null;
    case 'bumper':
    case 'bumper_point':
      return hole.bumpers?.find((b) => b.id === sel.id) ?? null;
    case 'wall_opening':
    case 'wall_opening_a':
    case 'wall_opening_b':
      return hole.wallOpenings?.find((w) => w.id === sel.id) ?? null;
    case 'solid':
      return hole.solids?.find((s) => s.id === sel.id) ?? null;
    case 'obstacle':
    case 'obstacle_point':
      return hole.obstacles.find((o) => o.id === sel.id) ?? null;
    case 'prop':
      return hole.props.find((p) => p.id === sel.id) ?? null;
    case 'motion_node': {
      const ownerSel = getEntitySelectionById(hole, sel.id);
      return ownerSel ? findLockableEntity(hole, ownerSel) : null;
    }
    default:
      return null;
  }
}

/**
 * Returns true if the selected entity itself is locked OR if any enclosing parent
 * group is locked.
 */
export function isSelectionLocked(
  hole: HoleDefinition,
  sel: DesignerSelection | null
): boolean {
  if (!sel) return false;
  const direct = findLockableEntity(hole, sel);
  if (direct?.locked) return true;
  const groupableId = getGroupableIdFromSelection(sel);
  if (!groupableId) return false;
  let curId = groupableId;
  const seen = new Set<string>([curId]);
  while (true) {
    const parent = findParentGroup(hole, curId);
    if (!parent || seen.has(parent.id)) break;
    if (parent.locked) return true;
    seen.add(parent.id);
    curId = parent.id;
  }
  return false;
}

/**
 * Sets or clears `locked` directly on the selected entity (or its owning entity
 * for sub-point selections). Returns true if the flag changed.
 */
export function setSelectionLockedDirect(
  hole: HoleDefinition,
  sel: DesignerSelection | null,
  locked: boolean
): boolean {
  const target = findLockableEntity(hole, sel);
  if (!target) return false;
  const prev = Boolean(target.locked);
  if (prev === locked) return false;
  if (locked) {
    target.locked = true;
  } else {
    delete target.locked;
  }
  return true;
}

/**
 * Replaces `oldId` with `newId` across all group `memberIds` and entity `anchorId`
 * references in the hole (used when converting a piece/solid/spline/obstacle to a shape).
 */
export function replaceEntityIdReferences(
  hole: HoleDefinition,
  oldId: string,
  newId: string
): void {
  if (!oldId || !newId || oldId === newId) return;
  for (const grp of hole.groups ?? []) {
    for (let i = 0; i < grp.memberIds.length; i++) {
      if (grp.memberIds[i] === oldId) {
        grp.memberIds[i] = newId;
      }
    }
    if (grp.anchorId === oldId) grp.anchorId = newId;
  }
  if (hole.tee.anchorId === oldId) hole.tee.anchorId = newId;
  for (const c of hole.cups) if (c.anchorId === oldId) c.anchorId = newId;
  for (const p of hole.pieces) if (p.anchorId === oldId) p.anchorId = newId;
  for (const s of hole.splines) if (s.anchorId === oldId) s.anchorId = newId;
  for (const poly of hole.polygons) if (poly.anchorId === oldId) poly.anchorId = newId;
  for (const o of hole.obstacles) if (o.anchorId === oldId) o.anchorId = newId;
  for (const pr of hole.props) if (pr.anchorId === oldId) pr.anchorId = newId;
  for (const bm of hole.bumpers ?? []) if (bm.anchorId === oldId) bm.anchorId = newId;
  for (const wo of hole.wallOpenings ?? []) {
    if (wo.anchorId === oldId) wo.anchorId = newId;
    if (wo.ownerId === oldId) wo.ownerId = newId;
  }
  for (const so of hole.solids ?? []) if (so.anchorId === oldId) so.anchorId = newId;
  for (const en of hole.elevationNodes ?? []) if (en.anchorId === oldId) en.anchorId = newId;
}

/**
 * Resolves the highest enclosing group for `memberId` (or stops one level below
 * `activeEditGroupId` when the user has entered a group to edit its children).
 */
export function findTopLevelGroup(
  hole: HoleDefinition,
  memberId: string,
  activeEditGroupId?: string | null
): DesignerGroup | null {
  let currId = memberId;
  let top: DesignerGroup | null = null;
  const visited = new Set<string>([memberId]);

  for (let depth = 0; depth < 32; depth++) {
    const parent = findParentGroup(hole, currId);
    if (!parent || visited.has(parent.id)) break;
    if (activeEditGroupId && parent.id === activeEditGroupId) {
      break;
    }
    visited.add(parent.id);
    top = parent;
    currId = parent.id;
  }
  return top;
}

/**
 * Traverses a group hierarchy (cycle-safe) and collects all descendant leaf
 * entity IDs and nested child group IDs.
 */
export function collectGroupDescendantIds(
  hole: HoleDefinition,
  groupId: string
): { entityIds: Set<string>; childGroupIds: Set<string> } {
  const entityIds = new Set<string>();
  const childGroupIds = new Set<string>();
  const groupById = new Map<string, DesignerGroup>();
  for (const g of hole.groups ?? []) {
    groupById.set(g.id, g);
  }
  const visited = new Set<string>([groupId]);
  const root = groupById.get(groupId);
  if (!root) return { entityIds, childGroupIds };

  const stack = [...root.memberIds];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const childGroup = groupById.get(id);
    if (childGroup) {
      childGroupIds.add(childGroup.id);
      for (const m of childGroup.memberIds) {
        stack.push(m);
      }
    } else {
      entityIds.add(id);
    }
  }
  return { entityIds, childGroupIds };
}

export function getEntityWorldBounds(
  hole: HoleDefinition,
  id: string
): { min: Vec3Tuple; max: Vec3Tuple } | null {
  const solid = hole.solids?.find((s) => s.id === id);
  if (solid) {
    const corners = getSolidWorldCorners(solid);
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const c of corners) {
      if (c[0] < minX) minX = c[0];
      if (c[1] < minY) minY = c[1];
      if (c[2] < minZ) minZ = c[2];
      if (c[0] > maxX) maxX = c[0];
      if (c[1] > maxY) maxY = c[1];
      if (c[2] > maxZ) maxZ = c[2];
    }
    return {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    };
  }
  const prop = hole.props.find((p) => p.id === id);
  if (prop) {
    const sc =
      typeof prop.scale === 'number' ? prop.scale : (prop.scale?.[0] ?? 1);
    const r = 0.45 * sc;
    return {
      min: [prop.position[0] - r, prop.position[1], prop.position[2] - r],
      max: [
        prop.position[0] + r,
        prop.position[1] + 1.2 * sc,
        prop.position[2] + r,
      ],
    };
  }
  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) {
    const r = Math.max(piece.width ?? 1.8, piece.length ?? 2.4) * 0.5;
    return {
      min: [piece.position[0] - r, piece.position[1], piece.position[2] - r],
      max: [
        piece.position[0] + r,
        piece.position[1] + Math.max(0.3, Math.abs(piece.deltaY ?? 0)),
        piece.position[2] + r,
      ],
    };
  }
  const sp = hole.splines.find((s) => s.id === id);
  if (sp && sp.points.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const pt of sp.points) {
      const hw = pt.width * 0.5;
      minX = Math.min(minX, pt.position[0] - hw);
      minY = Math.min(minY, pt.position[1]);
      minZ = Math.min(minZ, pt.position[2] - hw);
      maxX = Math.max(maxX, pt.position[0] + hw);
      maxY = Math.max(maxY, pt.position[1] + 0.25);
      maxZ = Math.max(maxZ, pt.position[2] + hw);
    }
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  }
  const poly = hole.polygons.find((p) => p.id === id);
  if (poly && poly.vertices.length > 0) {
    let minX = Infinity;
    let minY = poly.position[1];
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = poly.position[1] + 0.25;
    let maxZ = -Infinity;
    for (const v of poly.vertices) {
      const wx = poly.position[0] + v.x;
      const wy = poly.position[1] + (v.y ?? 0);
      const wz = poly.position[2] + v.z;
      minX = Math.min(minX, wx);
      minY = Math.min(minY, wy);
      minZ = Math.min(minZ, wz);
      maxX = Math.max(maxX, wx);
      maxY = Math.max(maxY, wy + 0.2);
      maxZ = Math.max(maxZ, wz);
    }
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  }
  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) {
    const r = Math.max(
      obs.radius ?? 0.5,
      (obs.size?.[0] ?? 0.8) * 0.5,
      (obs.size?.[2] ?? 0.8) * 0.5,
      0.4
    );
    const h = obs.height ?? obs.size?.[1] ?? 0.6;
    return {
      min: [obs.position[0] - r, obs.position[1], obs.position[2] - r],
      max: [obs.position[0] + r, obs.position[1] + h, obs.position[2] + r],
    };
  }
  const bm = hole.bumpers?.find((b) => b.id === id);
  if (bm && bm.points.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const p of bm.points) {
      minX = Math.min(minX, p[0] - 0.1);
      minY = Math.min(minY, p[1]);
      minZ = Math.min(minZ, p[2] - 0.1);
      maxX = Math.max(maxX, p[0] + 0.1);
      maxY = Math.max(maxY, p[1] + (bm.height ?? 0.16));
      maxZ = Math.max(maxZ, p[2] + 0.1);
    }
    return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
  }
  const wo = hole.wallOpenings?.find((w) => w.id === id);
  if (wo) {
    return {
      min: [
        Math.min(wo.pointA[0], wo.pointB[0]),
        Math.min(wo.pointA[1], wo.pointB[1]),
        Math.min(wo.pointA[2], wo.pointB[2]),
      ],
      max: [
        Math.max(wo.pointA[0], wo.pointB[0]),
        Math.max(wo.pointA[1], wo.pointB[1]) + 0.2,
        Math.max(wo.pointA[2], wo.pointB[2]),
      ],
    };
  }
  const grp = hole.groups?.find((g) => g.id === id);
  if (grp) {
    return getGroupBounds(hole, grp.id);
  }
  return null;
}

export function getGroupBounds(
  hole: HoleDefinition,
  groupId: string
): { min: Vec3Tuple; max: Vec3Tuple; center: Vec3Tuple } | null {
  const { entityIds } = collectGroupDescendantIds(hole, groupId);
  if (entityIds.size === 0) {
    const grp = hole.groups?.find((g) => g.id === groupId);
    if (!grp) return null;
    return {
      min: [grp.position[0] - 0.4, grp.position[1], grp.position[2] - 0.4],
      max: [
        grp.position[0] + 0.4,
        grp.position[1] + 0.4,
        grp.position[2] + 0.4,
      ],
      center: [...grp.position],
    };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const id of entityIds) {
    const b = getEntityWorldBounds(hole, id);
    if (!b) continue;
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    minZ = Math.min(minZ, b.min[2]);
    maxX = Math.max(maxX, b.max[0]);
    maxY = Math.max(maxY, b.max[1]);
    maxZ = Math.max(maxZ, b.max[2]);
  }
  if (!Number.isFinite(minX)) return null;
  return {
    min: [round3(minX), round3(minY), round3(minZ)],
    max: [round3(maxX), round3(maxY), round3(maxZ)],
    center: [round3((minX + maxX) * 0.5), round3(minY), round3((minZ + maxZ) * 0.5)],
  };
}

export function getEntityWorldAnchor(
  hole: HoleDefinition,
  id: string
): Vec3Tuple | null {
  const grp = hole.groups?.find((g) => g.id === id);
  if (grp) return [...grp.position];
  const solid = hole.solids?.find((s) => s.id === id);
  if (solid) return [...solid.position];
  const prop = hole.props.find((p) => p.id === id);
  if (prop) return [...prop.position];
  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) return [...piece.position];
  const sp = hole.splines.find((s) => s.id === id);
  if (sp && sp.points.length > 0) return [...sp.points[0].position];
  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) return [...poly.position];
  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) return [...obs.position];
  const bm = hole.bumpers?.find((b) => b.id === id);
  if (bm && bm.points.length > 0) return [...bm.points[0]];
  const wo = hole.wallOpenings?.find((w) => w.id === id);
  if (wo) {
    return [
      (wo.pointA[0] + wo.pointB[0]) * 0.5,
      (wo.pointA[1] + wo.pointB[1]) * 0.5,
      (wo.pointA[2] + wo.pointB[2]) * 0.5,
    ];
  }
  return null;
}

/**
 * Creates a new `DesignerGroup` from the given entity/group IDs (supports nested
 * groups, deduplicates any descendants already contained in another selected group,
 * and preserves nesting if all selected items share a common parent group).
 */
export function createGroupFromIds(
  hole: HoleDefinition,
  rawIds: readonly string[],
  makeId: (prefix: string) => string,
  customName?: string
): DesignerGroup | null {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of rawIds) {
    if (!id || seen.has(id)) continue;
    if (!getEntitySelectionById(hole, id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (uniqueIds.length < 2) return null;

  // Drop any ID that is already a descendant of another selected group (prevent cycles/dupes)
  const absorbedBySelectedGroup = new Set<string>();
  for (const id of uniqueIds) {
    if (hole.groups?.some((g) => g.id === id)) {
      const { entityIds, childGroupIds } = collectGroupDescendantIds(hole, id);
      for (const d of entityIds) absorbedBySelectedGroup.add(d);
      for (const c of childGroupIds) absorbedBySelectedGroup.add(c);
    }
  }
  const memberIds = uniqueIds.filter((id) => !absorbedBySelectedGroup.has(id));
  if (memberIds.length < 2) return null;

  // Check if all selected members share the same existing parent group (nest inside it!)
  const firstParent = findParentGroup(hole, memberIds[0]);
  const sharedParent =
    firstParent &&
    memberIds.every((id) => findParentGroup(hole, id)?.id === firstParent.id)
      ? firstParent
      : null;

  // Compute combined bounding-box pivot (bottom-center so Y sits flush with ground)
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const id of memberIds) {
    const b = getEntityWorldBounds(hole, id);
    if (!b) continue;
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    minZ = Math.min(minZ, b.min[2]);
    maxX = Math.max(maxX, b.max[0]);
    maxZ = Math.max(maxZ, b.max[2]);
  }
  const pivot: Vec3Tuple = Number.isFinite(minX)
    ? [round3((minX + maxX) * 0.5), round3(minY), round3((minZ + maxZ) * 0.5)]
    : [0, 0, 0];

  if (!hole.groups) hole.groups = [];

  // Detach members from any prior parent groups
  for (const g of hole.groups) {
    g.memberIds = g.memberIds.filter((m) => !memberIds.includes(m));
  }

  const groupNum = hole.groups.length + 1;
  const newGroup: DesignerGroup = {
    id: makeId('grp'),
    name: customName?.trim() || `Group ${groupNum}`,
    position: pivot,
    yawDeg: 0,
    pitchDeg: 0,
    rollDeg: 0,
    scale: [1, 1, 1],
    memberIds,
  };
  hole.groups.push(newGroup);

  if (sharedParent) {
    sharedParent.memberIds.push(newGroup.id);
  }

  // Prune any emptied legacy groups (excluding newGroup)
  hole.groups = hole.groups.filter(
    (g) => g.id === newGroup.id || g.memberIds.length > 0
  );

  return newGroup;
}

/**
 * Dissolves a group while keeping all members at their exact world transforms.
 * If the dissolved group was nested inside a parent group, its direct children
 * are promoted cleanly into that parent group.
 */
export function dissolveGroup(hole: HoleDefinition, groupId: string): string[] {
  if (!hole.groups) return [];
  const idx = hole.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) return [];
  const grp = hole.groups[idx];
  const released = [...grp.memberIds];
  const parent = findParentGroup(hole, groupId);
  if (parent) {
    const pos = parent.memberIds.indexOf(groupId);
    if (pos >= 0) {
      parent.memberIds.splice(pos, 1, ...released);
    }
  }
  hole.groups.splice(idx, 1);
  return released;
}

export function pruneDeletedIdFromGroups(
  hole: HoleDefinition,
  deletedId: string
): void {
  if (!hole.groups || hole.groups.length === 0) return;
  let changed = true;
  const toRemove = new Set<string>([deletedId]);
  while (changed) {
    changed = false;
    for (let i = hole.groups.length - 1; i >= 0; i--) {
      const g = hole.groups[i];
      if (toRemove.has(g.id)) {
        hole.groups.splice(i, 1);
        changed = true;
        continue;
      }
      const before = g.memberIds.length;
      g.memberIds = g.memberIds.filter((m) => !toRemove.has(m));
      if (g.memberIds.length === 0 && before > 0) {
        toRemove.add(g.id);
        hole.groups.splice(i, 1);
        changed = true;
      }
    }
  }
}

export function translateMotionPath(
  motion: MotionPath | undefined,
  dx: number,
  dy: number,
  dz: number
): void {
  if (!motion) return;
  for (const kf of motion.keyframes) {
    kf.position = [
      round3(kf.position[0] + dx),
      round3(kf.position[1] + dy),
      round3(kf.position[2] + dz),
    ];
  }
}

function unwrapAngleDeg(targetDeg: number, referenceDeg: number): number {
  let delta = (targetDeg - referenceDeg) % 360;
  if (delta > 180) delta -= 360;
  if (delta < -180) delta += 360;
  return Number((referenceDeg + delta).toFixed(1));
}

export function rotateMotionPathAroundPivot(
  motion: MotionPath | undefined,
  pivot: Vec3Tuple,
  rDelta: [number, number, number, number, number, number, number, number, number],
  baseYawDeltaDeg?: number,
  isPureYaw = false
): void {
  if (!motion) return;
  for (const kf of motion.keyframes) {
    kf.position = rotatePointAroundPivot(kf.position, pivot, rDelta);
    if (isPureYaw && baseYawDeltaDeg !== undefined) {
      kf.rotation = [
        Number((kf.rotation[0] + baseYawDeltaDeg).toFixed(1)),
        kf.rotation[1],
        kf.rotation[2],
      ];
    } else {
      const rCur = eulerYXZToMatrix(kf.rotation[0], kf.rotation[1], kf.rotation[2]);
      const next = matrixToEulerYXZ(mulMat3(rDelta, rCur));
      kf.rotation = [
        unwrapAngleDeg(next.yawDeg, kf.rotation[0]),
        unwrapAngleDeg(next.pitchDeg, kf.rotation[1]),
        unwrapAngleDeg(next.rollDeg, kf.rotation[2]),
      ];
    }
  }
}

function scaleMotionPathAroundPivot(
  motion: MotionPath | undefined,
  pivot: Vec3Tuple,
  fx: number,
  fy: number,
  fz: number
): void {
  if (!motion) return;
  for (const kf of motion.keyframes) {
    kf.position = [
      round3(pivot[0] + (kf.position[0] - pivot[0]) * fx),
      round3(pivot[1] + (kf.position[1] - pivot[1]) * fy),
      round3(pivot[2] + (kf.position[2] - pivot[2]) * fz),
    ];
  }
}

export function translateEntityIds(
  hole: HoleDefinition,
  entityIds: ReadonlySet<string>,
  childGroupIds: ReadonlySet<string>,
  dx: number,
  dy: number,
  dz: number
): void {
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) return;

  for (const g of hole.groups ?? []) {
    if (childGroupIds.has(g.id)) {
      g.position = [
        round3(g.position[0] + dx),
        round3(g.position[1] + dy),
        round3(g.position[2] + dz),
      ];
      translateMotionPath(g.motion, dx, dy, dz);
    }
  }
  for (const s of hole.solids ?? []) {
    if (entityIds.has(s.id)) {
      s.position = [
        round3(s.position[0] + dx),
        round3(s.position[1] + dy),
        round3(s.position[2] + dz),
      ];
      translateMotionPath(s.motion, dx, dy, dz);
    }
  }
  for (const p of hole.pieces) {
    if (entityIds.has(p.id)) {
      p.position = [
        round3(p.position[0] + dx),
        round3(p.position[1] + dy),
        round3(p.position[2] + dz),
      ];
      translateMotionPath(p.motion, dx, dy, dz);
    }
  }
  for (const sp of hole.splines) {
    if (entityIds.has(sp.id)) {
      for (const pt of sp.points) {
        pt.position = [
          round3(pt.position[0] + dx),
          round3(pt.position[1] + dy),
          round3(pt.position[2] + dz),
        ];
      }
      if (sp.pivot) {
        sp.pivot = [
          round3(sp.pivot[0] + dx),
          round3(sp.pivot[1] + dy),
          round3(sp.pivot[2] + dz),
        ];
      }
      translateMotionPath(sp.motion, dx, dy, dz);
    }
  }
  for (const poly of hole.polygons) {
    if (entityIds.has(poly.id)) {
      poly.position = [
        round3(poly.position[0] + dx),
        round3(poly.position[1] + dy),
        round3(poly.position[2] + dz),
      ];
      translateMotionPath(poly.motion, dx, dy, dz);
    }
  }
  for (const obs of hole.obstacles) {
    if (entityIds.has(obs.id)) {
      obs.position = [
        round3(obs.position[0] + dx),
        round3(obs.position[1] + dy),
        round3(obs.position[2] + dz),
      ];
      if (obs.pointA) {
        obs.pointA = [
          round3(obs.pointA[0] + dx),
          round3(obs.pointA[1] + dy),
          round3(obs.pointA[2] + dz),
        ];
      }
      if (obs.pointB) {
        obs.pointB = [
          round3(obs.pointB[0] + dx),
          round3(obs.pointB[1] + dy),
          round3(obs.pointB[2] + dz),
        ];
      }
      translateMotionPath(obs.motion, dx, dy, dz);
    }
  }
  for (const prop of hole.props) {
    if (entityIds.has(prop.id)) {
      prop.position = [
        round3(prop.position[0] + dx),
        round3(prop.position[1] + dy),
        round3(prop.position[2] + dz),
      ];
      translateMotionPath(prop.motion, dx, dy, dz);
    }
  }
  for (const bm of hole.bumpers ?? []) {
    if (entityIds.has(bm.id)) {
      bm.points = bm.points.map((pt) => [
        round3(pt[0] + dx),
        round3(pt[1] + dy),
        round3(pt[2] + dz),
      ]);
      if (bm.pivot) {
        bm.pivot = [
          round3(bm.pivot[0] + dx),
          round3(bm.pivot[1] + dy),
          round3(bm.pivot[2] + dz),
        ];
      }
      translateMotionPath(bm.motion, dx, dy, dz);
    }
  }
  for (const wo of hole.wallOpenings ?? []) {
    if (entityIds.has(wo.id)) {
      wo.pointA = [
        round3(wo.pointA[0] + dx),
        round3(wo.pointA[1] + dy),
        round3(wo.pointA[2] + dz),
      ];
      wo.pointB = [
        round3(wo.pointB[0] + dx),
        round3(wo.pointB[1] + dy),
        round3(wo.pointB[2] + dz),
      ];
    }
  }
}

export function translateGroup(
  hole: HoleDefinition,
  group: DesignerGroup,
  dx: number,
  dy: number,
  dz: number
): void {
  const { entityIds, childGroupIds } = collectGroupDescendantIds(hole, group.id);
  childGroupIds.add(group.id);
  translateEntityIds(hole, entityIds, childGroupIds, dx, dy, dz);
}

/**
 * Rotates a group and all its nested child groups & descendant entities cleanly
 * around `group.position` using exact 3D Euler YXZ composition.
 */
export function rotateGroupAroundPivot(
  hole: HoleDefinition,
  group: DesignerGroup,
  dYawDeg: number,
  dPitchDeg = 0,
  dRollDeg = 0
): void {
  if (
    Math.abs(dYawDeg) < 1e-4 &&
    Math.abs(dPitchDeg) < 1e-4 &&
    Math.abs(dRollDeg) < 1e-4
  ) {
    return;
  }
  const pivot: Vec3Tuple = [...group.position];
  const rDelta = eulerYXZToMatrix(dYawDeg, dPitchDeg, dRollDeg);
  const { entityIds, childGroupIds } = collectGroupDescendantIds(hole, group.id);

  const yawRad = (dYawDeg * Math.PI) / 180;
  const cosY = detCos(yawRad);
  const sinY = detSin(yawRad);

  const composeSolidAngles = (s: SolidPrimitive) => {
    const rCur = eulerYXZToMatrix(s.yawDeg ?? 0, s.pitchDeg ?? 0, s.rollDeg ?? 0);
    const next = matrixToEulerYXZ(mulMat3(rDelta, rCur));
    s.yawDeg = next.yawDeg;
    s.pitchDeg = next.pitchDeg;
    s.rollDeg = next.rollDeg;
  };

  const isPureYaw = Math.abs(dPitchDeg) < 1e-4 && Math.abs(dRollDeg) < 1e-4;

  for (const g of hole.groups ?? []) {
    if (!childGroupIds.has(g.id)) continue;
    g.position = rotatePointAroundPivot(g.position, pivot, rDelta);
    const rCur = eulerYXZToMatrix(g.yawDeg, g.pitchDeg ?? 0, g.rollDeg ?? 0);
    const next = matrixToEulerYXZ(mulMat3(rDelta, rCur));
    g.yawDeg = next.yawDeg;
    g.pitchDeg = next.pitchDeg;
    g.rollDeg = next.rollDeg;
    rotateMotionPathAroundPivot(g.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const s of hole.solids ?? []) {
    if (!entityIds.has(s.id)) continue;
    s.position = rotatePointAroundPivot(s.position, pivot, rDelta);
    composeSolidAngles(s);
    rotateMotionPathAroundPivot(s.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const p of hole.pieces) {
    if (!entityIds.has(p.id)) continue;
    p.position = rotatePointAroundPivot(p.position, pivot, rDelta);
    p.yawDeg = normDeg(p.yawDeg + dYawDeg);
    rotateMotionPathAroundPivot(p.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const sp of hole.splines) {
    if (!entityIds.has(sp.id)) continue;
    for (const pt of sp.points) {
      pt.position = rotatePointAroundPivot(pt.position, pivot, rDelta);
    }
    if (sp.pivot) {
      sp.pivot = rotatePointAroundPivot(sp.pivot, pivot, rDelta);
    }
    rotateMotionPathAroundPivot(sp.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const poly of hole.polygons) {
    if (!entityIds.has(poly.id)) continue;
    poly.position = rotatePointAroundPivot(poly.position, pivot, rDelta);
    for (const v of poly.vertices) {
      const nx = v.x * cosY + v.z * sinY;
      const nz = -v.x * sinY + v.z * cosY;
      v.x = round3(nx);
      v.z = round3(nz);
      if (v.curveControl) {
        const cx = v.curveControl[0] * cosY + v.curveControl[1] * sinY;
        const cz = -v.curveControl[0] * sinY + v.curveControl[1] * cosY;
        v.curveControl = [round3(cx), round3(cz)];
      }
    }
    if (poly.interiorPoints) {
      for (const ip of poly.interiorPoints) {
        const nx = ip.x * cosY + ip.z * sinY;
        const nz = -ip.x * sinY + ip.z * cosY;
        ip.x = round3(nx);
        ip.z = round3(nz);
      }
    }
    if (poly.pivot) {
      const px = poly.pivot[0] * cosY + poly.pivot[2] * sinY;
      const pz = -poly.pivot[0] * sinY + poly.pivot[2] * cosY;
      poly.pivot = [round3(px), poly.pivot[1], round3(pz)];
    }
    rotateMotionPathAroundPivot(poly.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const obs of hole.obstacles) {
    if (!entityIds.has(obs.id)) continue;
    obs.position = rotatePointAroundPivot(obs.position, pivot, rDelta);
    const rCur = eulerYXZToMatrix(
      obs.yawDeg ?? 0,
      obs.pitchDeg ?? 0,
      obs.rollDeg ?? 0
    );
    const next = matrixToEulerYXZ(mulMat3(rDelta, rCur));
    obs.yawDeg = next.yawDeg;
    if (Math.abs(next.pitchDeg) > 0.05) obs.pitchDeg = next.pitchDeg;
    else delete obs.pitchDeg;
    if (Math.abs(next.rollDeg) > 0.05) obs.rollDeg = next.rollDeg;
    else delete obs.rollDeg;
    if (obs.pointA) {
      obs.pointA = rotatePointAroundPivot(obs.pointA, pivot, rDelta);
    }
    if (obs.pointB) {
      obs.pointB = rotatePointAroundPivot(obs.pointB, pivot, rDelta);
    }
    rotateMotionPathAroundPivot(obs.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const prop of hole.props) {
    if (!entityIds.has(prop.id)) continue;
    prop.position = rotatePointAroundPivot(prop.position, pivot, rDelta);
    const rCur = eulerYXZToMatrix(
      prop.yawDeg ?? 0,
      prop.pitchDeg ?? 0,
      prop.rollDeg ?? 0
    );
    const next = matrixToEulerYXZ(mulMat3(rDelta, rCur));
    prop.yawDeg = next.yawDeg;
    if (Math.abs(next.pitchDeg) > 0.05) prop.pitchDeg = next.pitchDeg;
    else delete prop.pitchDeg;
    if (Math.abs(next.rollDeg) > 0.05) prop.rollDeg = next.rollDeg;
    else delete prop.rollDeg;
    rotateMotionPathAroundPivot(prop.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const bm of hole.bumpers ?? []) {
    if (!entityIds.has(bm.id)) continue;
    bm.points = bm.points.map((pt) =>
      rotatePointAroundPivot(pt, pivot, rDelta)
    );
    if (bm.pivot) {
      bm.pivot = rotatePointAroundPivot(bm.pivot, pivot, rDelta);
    }
    rotateMotionPathAroundPivot(bm.motion, pivot, rDelta, dYawDeg, isPureYaw);
  }

  for (const wo of hole.wallOpenings ?? []) {
    if (!entityIds.has(wo.id)) continue;
    wo.pointA = rotatePointAroundPivot(wo.pointA, pivot, rDelta);
    wo.pointB = rotatePointAroundPivot(wo.pointB, pivot, rDelta);
  }

  const prevGroupYaw = group.yawDeg;
  group.yawDeg = normDeg(group.yawDeg + dYawDeg);
  group.pitchDeg = normDeg((group.pitchDeg ?? 0) + dPitchDeg);
  group.rollDeg = normDeg((group.rollDeg ?? 0) + dRollDeg);
  rotateMotionPathAroundPivot(
    group.motion,
    pivot,
    rDelta,
    group.yawDeg - prevGroupYaw,
    isPureYaw
  );
}

/**
 * Scales a group and all its nested child groups & descendant entities relative
 * to `group.position` by multiplicative factors `(fx, fy, fz)`.
 */
export function scaleGroupAroundPivot(
  hole: HoleDefinition,
  group: DesignerGroup,
  fx: number,
  fy: number,
  fz: number
): void {
  if (fx <= 0.01 || fy <= 0.01 || fz <= 0.01) return;
  if (
    Math.abs(fx - 1) < 1e-4 &&
    Math.abs(fy - 1) < 1e-4 &&
    Math.abs(fz - 1) < 1e-4
  ) {
    return;
  }

  const pivot: Vec3Tuple = [...group.position];
  const fHoriz = (fx + fz) * 0.5;
  const fAvg = (fx + fy + fz) / 3;
  const { entityIds, childGroupIds } = collectGroupDescendantIds(hole, group.id);

  const scalePt = (pt: Vec3Tuple): Vec3Tuple => [
    round3(pivot[0] + (pt[0] - pivot[0]) * fx),
    round3(pivot[1] + (pt[1] - pivot[1]) * fy),
    round3(pivot[2] + (pt[2] - pivot[2]) * fz),
  ];

  for (const g of hole.groups ?? []) {
    if (!childGroupIds.has(g.id)) continue;
    g.position = scalePt(g.position);
    const cur = g.scale ?? [1, 1, 1];
    g.scale = [
      round3(Math.max(0.05, cur[0] * fx)),
      round3(Math.max(0.05, cur[1] * fy)),
      round3(Math.max(0.05, cur[2] * fz)),
    ];
  }

  for (const s of hole.solids ?? []) {
    if (!entityIds.has(s.id)) continue;
    s.position = scalePt(s.position);
    s.scale = [
      round3(Math.max(0.05, s.scale[0] * fx)),
      round3(Math.max(0.05, s.scale[1] * fy)),
      round3(Math.max(0.05, s.scale[2] * fz)),
    ];
  }

  for (const p of hole.pieces) {
    if (!entityIds.has(p.id)) continue;
    p.position = scalePt(p.position);
    if (p.width !== undefined) p.width = round2(Math.max(0.4, p.width * fx));
    if (p.length !== undefined) p.length = round2(Math.max(0.4, p.length * fz));
    if (p.radius !== undefined) p.radius = round2(Math.max(0.6, p.radius * fHoriz));
    if (p.deltaY !== undefined) p.deltaY = round3(p.deltaY * fy);
    if (p.peakHeight !== undefined) p.peakHeight = round3(p.peakHeight * fy);
  }

  for (const sp of hole.splines) {
    if (!entityIds.has(sp.id)) continue;
    for (const pt of sp.points) {
      pt.position = scalePt(pt.position);
      pt.width = round2(Math.max(0.4, pt.width * fHoriz));
    }
  }

  for (const poly of hole.polygons) {
    if (!entityIds.has(poly.id)) continue;
    poly.position = scalePt(poly.position);
    for (const v of poly.vertices) {
      v.x = round3(v.x * fx);
      v.z = round3(v.z * fz);
      if (v.y !== undefined) v.y = round3(v.y * fy);
      if (v.curveControl) {
        v.curveControl = [
          round3(v.curveControl[0] * fx),
          round3(v.curveControl[1] * fz),
        ];
      }
    }
    if (poly.interiorPoints) {
      for (const ip of poly.interiorPoints) {
        ip.x = round3(ip.x * fx);
        ip.z = round3(ip.z * fz);
        if (ip.y !== undefined) ip.y = round3(ip.y * fy);
      }
    }
    if (poly.thickness !== undefined && poly.thickness > 0.01) {
      poly.thickness = round3(Math.max(0.05, poly.thickness * fy));
    }
  }

  for (const obs of hole.obstacles) {
    if (!entityIds.has(obs.id)) continue;
    obs.position = scalePt(obs.position);
    if (obs.size) {
      obs.size = [
        round3(Math.max(0.1, obs.size[0] * fx)),
        round3(Math.max(0.05, obs.size[1] * fy)),
        round3(Math.max(0.1, obs.size[2] * fz)),
      ];
    }
    if (obs.height !== undefined) obs.height = round3(Math.max(0.1, obs.height * fy));
    if (obs.radius !== undefined) obs.radius = round3(Math.max(0.1, obs.radius * fHoriz));
    if (obs.pointA) obs.pointA = scalePt(obs.pointA);
    if (obs.pointB) obs.pointB = scalePt(obs.pointB);
  }

  for (const prop of hole.props) {
    if (!entityIds.has(prop.id)) continue;
    prop.position = scalePt(prop.position);
    if (Array.isArray(prop.scale)) {
      prop.scale = [
        round2(Math.max(0.2, prop.scale[0] * fx)),
        round2(Math.max(0.2, prop.scale[1] * fy)),
        round2(Math.max(0.2, prop.scale[2] * fz)),
      ];
    } else {
      prop.scale = round2(Math.max(0.2, (prop.scale ?? 1) * fAvg));
    }
  }

  for (const bm of hole.bumpers ?? []) {
    if (!entityIds.has(bm.id)) continue;
    bm.points = bm.points.map(scalePt);
    if (bm.height !== undefined) bm.height = round3(Math.max(0.06, bm.height * fy));
  }

  for (const wo of hole.wallOpenings ?? []) {
    if (!entityIds.has(wo.id)) continue;
    wo.pointA = scalePt(wo.pointA);
    wo.pointB = scalePt(wo.pointB);
  }

  const cur = group.scale ?? [1, 1, 1];
  group.scale = [
    round3(Math.max(0.05, cur[0] * fx)),
    round3(Math.max(0.05, cur[1] * fy)),
    round3(Math.max(0.05, cur[2] * fz)),
  ];
  scaleMotionPathAroundPivot(group.motion, pivot, fx, fy, fz);
}
