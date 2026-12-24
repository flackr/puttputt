import type { StorageLike } from '../core/settings.ts';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  BumperPath,
  CourseDefinition,
  DesignerGroup,
  HoleDefinition,
  ModularPieceInstance,
  ObstacleInstance,
  PolygonSurface,
  PropInstance,
  SolidPrimitive,
  SplineTrack,
  WallOpening,
} from '../course/schema.ts';
import type { DesignerSelection } from './editor-state.ts';
import {
  collectGroupDescendantIds,
  getEntityWorldBounds,
  getGroupableIdFromSelection,
  translateEntityIds,
} from './grouping.ts';

export const CLIPBOARD_STORAGE_KEY = 'puttputt:designer-clipboard';
export const CLIPBOARD_FORMAT = 'puttputt-clipboard-v1' as const;

export interface ClipboardObjectsPayload {
  format: typeof CLIPBOARD_FORMAT;
  kind: 'objects';
  sourceCourseId: string;
  sourceHoleId: string;
  /** Top-level selected IDs in the copied bundle */
  rootIds: string[];
  center: Vec3Tuple;
  solids: SolidPrimitive[];
  pieces: ModularPieceInstance[];
  splines: SplineTrack[];
  polygons: PolygonSurface[];
  obstacles: ObstacleInstance[];
  props: PropInstance[];
  bumpers: BumperPath[];
  wallOpenings: WallOpening[];
  groups: DesignerGroup[];
}

export interface ClipboardHolePayload {
  format: typeof CLIPBOARD_FORMAT;
  kind: 'hole';
  sourceCourseId: string;
  sourceHoleId: string;
  hole: HoleDefinition;
}

export type DesignerClipboardPayload =
  | ClipboardObjectsPayload
  | ClipboardHolePayload;

let inMemoryClipboard: DesignerClipboardPayload | null = null;

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

export function writeClipboardPayload(
  payload: DesignerClipboardPayload,
  storage?: StorageLike | null
): string {
  inMemoryClipboard = deepClone(payload);
  const serialized = JSON.stringify(payload);
  try {
    storage?.setItem(CLIPBOARD_STORAGE_KEY, serialized);
  } catch {
    // Storage quota or unavailable storage — in-memory clipboard still works
  }
  return serialized;
}

export function parseClipboardText(
  raw: string | null | undefined
): DesignerClipboardPayload | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DesignerClipboardPayload>;
    if (!parsed || parsed.format !== CLIPBOARD_FORMAT) return null;
    if (parsed.kind === 'objects' && Array.isArray(parsed.rootIds)) {
      return parsed as ClipboardObjectsPayload;
    }
    if (parsed.kind === 'hole' && parsed.hole && typeof parsed.hole === 'object') {
      return parsed as ClipboardHolePayload;
    }
    return null;
  } catch {
    return null;
  }
}

export function readClipboardPayload(
  storage?: StorageLike | null,
  externalText?: string | null
): DesignerClipboardPayload | null {
  const fromExternal = parseClipboardText(externalText);
  if (fromExternal) return fromExternal;
  try {
    const stored = storage?.getItem(CLIPBOARD_STORAGE_KEY);
    const fromStorage = parseClipboardText(stored);
    if (fromStorage) return fromStorage;
  } catch {
    // Ignore storage access errors
  }
  return inMemoryClipboard ? deepClone(inMemoryClipboard) : null;
}

/**
 * Copies the selected object(s) and/or nested group(s) from the active hole into
 * a self-contained cross-course clipboard payload.
 */
export function buildObjectsClipboardPayload(
  course: CourseDefinition,
  holeIndex: number,
  selections: readonly DesignerSelection[]
): ClipboardObjectsPayload | null {
  const hole = course.holes[holeIndex];
  if (!hole) return null;

  const rootIdSet = new Set<string>();
  const entityIds = new Set<string>();
  const groupIds = new Set<string>();

  for (const sel of selections) {
    const id = getGroupableIdFromSelection(sel);
    if (!id) continue;
    rootIdSet.add(id);
    if (hole.groups?.some((g) => g.id === id)) {
      groupIds.add(id);
      const desc = collectGroupDescendantIds(hole, id);
      for (const eId of desc.entityIds) entityIds.add(eId);
      for (const gId of desc.childGroupIds) groupIds.add(gId);
    } else {
      entityIds.add(id);
    }
  }

  if (entityIds.size === 0 && groupIds.size === 0) return null;

  // Exclude root IDs that are descendants of another selected group
  const childOfSelected = new Set<string>();
  for (const gId of groupIds) {
    const g = hole.groups?.find((x) => x.id === gId);
    if (g) {
      for (const m of g.memberIds) childOfSelected.add(m);
    }
  }
  const rootIds = [...rootIdSet].filter((id) => !childOfSelected.has(id));

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const id of entityIds) {
    const b = getEntityWorldBounds(hole, id);
    if (!b) continue;
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    minZ = Math.min(minZ, b.min[2]);
    maxX = Math.max(maxX, b.max[0]);
    maxZ = Math.max(maxZ, b.max[2]);
  }
  const center: Vec3Tuple = Number.isFinite(minX)
    ? [(minX + maxX) * 0.5, minY, (minZ + maxZ) * 0.5]
    : [0, 0, 0];

  return {
    format: CLIPBOARD_FORMAT,
    kind: 'objects',
    sourceCourseId: course.id,
    sourceHoleId: hole.id,
    rootIds,
    center,
    solids: deepClone((hole.solids ?? []).filter((s) => entityIds.has(s.id))),
    pieces: deepClone(hole.pieces.filter((p) => entityIds.has(p.id))),
    splines: deepClone(hole.splines.filter((s) => entityIds.has(s.id))),
    polygons: deepClone(hole.polygons.filter((p) => entityIds.has(p.id))),
    obstacles: deepClone(hole.obstacles.filter((o) => entityIds.has(o.id))),
    props: deepClone(hole.props.filter((p) => entityIds.has(p.id))),
    bumpers: deepClone((hole.bumpers ?? []).filter((b) => entityIds.has(b.id))),
    wallOpenings: deepClone(
      (hole.wallOpenings ?? []).filter((w) => entityIds.has(w.id))
    ),
    groups: deepClone((hole.groups ?? []).filter((g) => groupIds.has(g.id))),
  };
}

export function buildHoleClipboardPayload(
  course: CourseDefinition,
  holeIndex: number
): ClipboardHolePayload | null {
  const hole = course.holes[holeIndex];
  if (!hole) return null;
  return {
    format: CLIPBOARD_FORMAT,
    kind: 'hole',
    sourceCourseId: course.id,
    sourceHoleId: hole.id,
    hole: deepClone(hole),
  };
}

function remapAnchor(
  anchorId: string | undefined,
  idMap: ReadonlyMap<string, string>
): string | undefined {
  if (!anchorId) return undefined;
  return idMap.get(anchorId);
}

/**
 * Pastes copied objects & nested groups into `targetHole` with fresh collision-free
 * IDs, remapped internal references (`anchorId`, `memberIds`, `ownerId`), and a
 * subtle offset when pasting back into the same hole.
 */
export function pasteObjectsIntoHole(
  targetHole: HoleDefinition,
  payload: ClipboardObjectsPayload,
  sameHole: boolean,
  makeId: (prefix: string) => string
): { pastedSelections: DesignerSelection[]; pastedCount: number } {
  const bundle = deepClone(payload);
  const idMap = new Map<string, string>();

  const register = (oldId: string, prefix: string): string => {
    const next = makeId(prefix);
    idMap.set(oldId, next);
    return next;
  };

  for (const s of bundle.solids) s.id = register(s.id, `sol-${s.shape}`);
  for (const p of bundle.pieces) p.id = register(p.id, `pc-${p.kind}`);
  for (const sp of bundle.splines) sp.id = register(sp.id, 'sp');
  for (const poly of bundle.polygons) poly.id = register(poly.id, 'pg');
  for (const obs of bundle.obstacles) obs.id = register(obs.id, `obs-${obs.kind}`);
  for (const prop of bundle.props) prop.id = register(prop.id, `pr-${prop.kind}`);
  for (const bm of bundle.bumpers) bm.id = register(bm.id, 'bm');
  for (const wo of bundle.wallOpenings) wo.id = register(wo.id, 'wo');
  for (const g of bundle.groups) g.id = register(g.id, 'grp');

  // Remap all internal anchor, owner, and group membership links
  for (const s of bundle.solids) s.anchorId = remapAnchor(s.anchorId, idMap);
  for (const p of bundle.pieces) p.anchorId = remapAnchor(p.anchorId, idMap);
  for (const sp of bundle.splines) sp.anchorId = remapAnchor(sp.anchorId, idMap);
  for (const poly of bundle.polygons) {
    poly.anchorId = remapAnchor(poly.anchorId, idMap);
  }
  for (const obs of bundle.obstacles) {
    obs.anchorId = remapAnchor(obs.anchorId, idMap);
  }
  for (const prop of bundle.props) {
    prop.anchorId = remapAnchor(prop.anchorId, idMap);
  }
  for (const bm of bundle.bumpers) {
    bm.anchorId = remapAnchor(bm.anchorId, idMap);
  }
  for (const wo of bundle.wallOpenings) {
    wo.anchorId = remapAnchor(wo.anchorId, idMap);
    wo.ownerId = wo.ownerId ? idMap.get(wo.ownerId) : undefined;
  }
  for (const g of bundle.groups) {
    g.anchorId = remapAnchor(g.anchorId, idMap);
    g.memberIds = g.memberIds
      .map((m) => idMap.get(m))
      .filter((m): m is string => Boolean(m));
  }

  // Append all remapped items to targetHole
  if (bundle.solids.length > 0) {
    if (!targetHole.solids) targetHole.solids = [];
    targetHole.solids.push(...bundle.solids);
  }
  targetHole.pieces.push(...bundle.pieces);
  targetHole.splines.push(...bundle.splines);
  targetHole.polygons.push(...bundle.polygons);
  targetHole.obstacles.push(...bundle.obstacles);
  targetHole.props.push(...bundle.props);
  if (bundle.bumpers.length > 0) {
    if (!targetHole.bumpers) targetHole.bumpers = [];
    targetHole.bumpers.push(...bundle.bumpers);
  }
  if (bundle.wallOpenings.length > 0) {
    if (!targetHole.wallOpenings) targetHole.wallOpenings = [];
    targetHole.wallOpenings.push(...bundle.wallOpenings);
  }
  if (bundle.groups.length > 0) {
    if (!targetHole.groups) targetHole.groups = [];
    targetHole.groups.push(...bundle.groups);
  }

  // Offset slightly when pasting into the same hole so copies don't overlap originals
  if (sameHole) {
    const pastedEntityIds = new Set<string>([
      ...bundle.solids.map((s) => s.id),
      ...bundle.pieces.map((p) => p.id),
      ...bundle.splines.map((s) => s.id),
      ...bundle.polygons.map((p) => p.id),
      ...bundle.obstacles.map((o) => o.id),
      ...bundle.props.map((p) => p.id),
      ...bundle.bumpers.map((b) => b.id),
      ...bundle.wallOpenings.map((w) => w.id),
    ]);
    const pastedGroupIds = new Set<string>(bundle.groups.map((g) => g.id));
    translateEntityIds(
      targetHole,
      pastedEntityIds,
      pastedGroupIds,
      0.75,
      0,
      0.75
    );
  }

  const pastedSelections: DesignerSelection[] = [];
  const resolveKind = (newId: string): DesignerSelection | null => {
    if (bundle.groups.some((g) => g.id === newId)) return { kind: 'group', id: newId };
    if (bundle.solids.some((s) => s.id === newId)) return { kind: 'solid', id: newId };
    if (bundle.pieces.some((p) => p.id === newId)) return { kind: 'piece', id: newId };
    if (bundle.splines.some((s) => s.id === newId)) return { kind: 'spline', id: newId };
    if (bundle.polygons.some((p) => p.id === newId)) return { kind: 'polygon', id: newId };
    if (bundle.obstacles.some((o) => o.id === newId)) return { kind: 'obstacle', id: newId };
    if (bundle.props.some((p) => p.id === newId)) return { kind: 'prop', id: newId };
    if (bundle.bumpers.some((b) => b.id === newId)) return { kind: 'bumper', id: newId };
    if (bundle.wallOpenings.some((w) => w.id === newId)) {
      return { kind: 'wall_opening', id: newId };
    }
    return null;
  };

  for (const oldRoot of bundle.rootIds) {
    const newId = idMap.get(oldRoot);
    if (!newId) continue;
    const sel = resolveKind(newId);
    if (sel) pastedSelections.push(sel);
  }

  const pastedCount =
    bundle.solids.length +
    bundle.pieces.length +
    bundle.splines.length +
    bundle.polygons.length +
    bundle.obstacles.length +
    bundle.props.length +
    bundle.bumpers.length +
    bundle.wallOpenings.length;

  return { pastedSelections, pastedCount };
}

/**
 * Inserts a deep-cloned, freshly ID-remapped copy of a clipboard hole right after
 * `afterHoleIndex` (works across courses!).
 */
export function pasteHoleIntoCourse(
  targetCourse: CourseDefinition,
  afterHoleIndex: number,
  payload: ClipboardHolePayload,
  makeId: (prefix: string) => string
): { insertedIndex: number; hole: HoleDefinition } {
  const hole = deepClone(payload.hole);
  const idMap = new Map<string, string>();
  const register = (oldId: string, prefix: string): string => {
    const next = makeId(prefix);
    idMap.set(oldId, next);
    return next;
  };

  hole.id = makeId(`h${targetCourse.holes.length + 1}`);
  for (const cup of hole.cups) cup.id = register(cup.id, `${hole.id}-cup`);
  for (const s of hole.solids ?? []) s.id = register(s.id, `sol-${s.shape}`);
  for (const p of hole.pieces) p.id = register(p.id, `pc-${p.kind}`);
  for (const sp of hole.splines) sp.id = register(sp.id, 'sp');
  for (const poly of hole.polygons) poly.id = register(poly.id, 'pg');
  for (const obs of hole.obstacles) obs.id = register(obs.id, `obs-${obs.kind}`);
  for (const prop of hole.props) prop.id = register(prop.id, `pr-${prop.kind}`);
  for (const bm of hole.bumpers ?? []) bm.id = register(bm.id, 'bm');
  for (const wo of hole.wallOpenings ?? []) wo.id = register(wo.id, 'wo');
  for (const g of hole.groups ?? []) g.id = register(g.id, 'grp');

  // Remap all internal links inside the cloned hole
  if (hole.tee.anchorId) {
    hole.tee.anchorId = idMap.get(hole.tee.anchorId);
  }
  for (const cup of hole.cups) {
    if (cup.anchorId) cup.anchorId = idMap.get(cup.anchorId);
  }
  for (const s of hole.solids ?? []) s.anchorId = remapAnchor(s.anchorId, idMap);
  for (const p of hole.pieces) p.anchorId = remapAnchor(p.anchorId, idMap);
  for (const sp of hole.splines) sp.anchorId = remapAnchor(sp.anchorId, idMap);
  for (const poly of hole.polygons) {
    poly.anchorId = remapAnchor(poly.anchorId, idMap);
  }
  for (const obs of hole.obstacles) {
    obs.anchorId = remapAnchor(obs.anchorId, idMap);
  }
  for (const prop of hole.props) {
    prop.anchorId = remapAnchor(prop.anchorId, idMap);
  }
  for (const bm of hole.bumpers ?? []) {
    bm.anchorId = remapAnchor(bm.anchorId, idMap);
  }
  for (const wo of hole.wallOpenings ?? []) {
    wo.anchorId = remapAnchor(wo.anchorId, idMap);
    wo.ownerId = wo.ownerId ? idMap.get(wo.ownerId) : undefined;
  }
  for (const g of hole.groups ?? []) {
    g.anchorId = remapAnchor(g.anchorId, idMap);
    g.memberIds = g.memberIds
      .map((m) => idMap.get(m))
      .filter((m): m is string => Boolean(m));
  }

  const insertAt = Math.max(
    0,
    Math.min(targetCourse.holes.length, afterHoleIndex + 1)
  );
  targetCourse.holes.splice(insertAt, 0, hole);
  return { insertedIndex: insertAt, hole };
}
