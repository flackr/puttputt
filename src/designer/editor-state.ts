import type { StorageLike } from '../core/settings.ts';
import type { SurfaceMaterialId, Vec3Tuple } from '../core/types.ts';
import type { CompiledHole } from '../course/compiler.ts';
import { buildModularPiece } from '../course/modular-pieces.ts';
import {
  pointInPolygon2D,
  samplePolygonPerimeter,
} from '../course/freeform-geometry.ts';
import {
  isPipeSplineProfile,
  resolveFeaturedHoleIndex,
  resolvePolygonEdgeWallHeight,
  resolveSlidingGateSpec,
  type CourseDefinition,
  type CourseThemeId,
  type DesignerGroup,
  type HoleDefinition,
  type HoleViewpoint,
  type MotionEasingKind,
  type ObstacleKind,
  type PolygonPointRef,
  type PropKind,
  type SlopeProfileKind,
  type SolidMaterialPreset,
  type SolidPrimitive,
  type SolidShapeKind,
  type SplineMouthKind,
  type SplineProfileKind,
  type WeatherEffectKind,
} from '../course/schema.ts';
import {
  defaultSolidSegments,
  eulerYXZMatrix3,
  getSolidBasisWorld,
  getSolidCenter,
  hasSolidArchHeightParam,
  hasSolidRadiusParam,
  hasSolidThicknessParam,
  isSmoothSolidShape,
  resolveArchParams,
  resolveTorusParams,
  SOLID_ARCH_HEIGHT_MAX,
  SOLID_ARCH_HEIGHT_MIN,
  SOLID_MATERIAL_PRESETS,
  SOLID_RADIUS_MAX,
  SOLID_RADIUS_MIN,
  SOLID_SEGMENTS_MAX,
  SOLID_SEGMENTS_MIN,
  SOLID_SHAPE_CATALOG,
  SOLID_THICKNESS_MIN,
  surfaceNormalToPitchRollDeg,
} from '../course/solid-geometry.ts';
import {
  COURSE_THEMES,
  cloneCourse,
  createNewCustomCourse,
  createStarterHole,
  loadDesignerDraft,
  saveDesignerDraft,
} from '../course/storage.ts';
import {
  autoAnchorMovedObject,
  captureAnchorFrame,
  findBestAutoAnchor,
  getAnchorableIdFromSelection,
  getObjectAnchorId,
  holeElevationNodeId,
  propagateAnchorDelta,
  reparentChildrenOnDelete,
  setObjectAnchorId,
  TEE_ANCHOR_ID,
  wouldCreateAnchorCycle,
} from './anchors.ts';
import {
  applyPieceDragSnap,
  createPieceFromPreset,
  findBestDragSnapForPiece,
  findNearestShapeEdgeTarget,
  findNearestSocket,
  findTrackLengthSnap,
  findNearestWallTarget,
  snapPieceToSocket,
  snapPieceToWall,
  snapSplinePointToSocket,
  snapSplinePointToWall,
  snapSplineStartToSocket,
  snapSplineStartToWall,
  type PieceDragSnapResult,
  type PiecePresetId,
} from './piece-palette.ts';
import {
  addElevationNodeToHole,
  addPolygonInteriorPoint,
  appendBumperPoint,
  appendPolygonVertex,
  appendSplineControlPoint,
  canConvertSelectionToPolygon,
  clearPolygonConstraintLines,
  convertEntityToPolygon,
  createBumperPathAt,
  createDrawnPolygonStart,
  createObstacleAt,
  createPolygonAt,
  createPropAt,
  createSplineAt,
  createWallOpeningBetweenPoints,
  deleteBumperPoint,
  deletePolygonConstraintLine,
  deletePolygonInteriorPoint,
  deletePolygonVertex,
  deleteSplineControlPoint,
  extendSplineEndpoint,
  findNearestBumperSnapPoint,
  findNearestPolygonEdgeAnchor,
  findNearestShapeVertexSnapTarget,
  insertBumperPointAfter,
  insertPolygonVertexAfter,
  insertPolygonVertexAt,
  insertSplineControlPointAfter,
  insertSplineControlPointAt,
  restoreWallBetweenPoints,
  roundPolygonCorner,
  snapPointToHoleWallEdge,
  togglePolygonConstraintLine,
  togglePolygonEdgeCurve,
  type AltRemoveCandidate,
  type CtrlInsertCandidate,
  type PolygonInsertAnchor,
  type PolygonPresetId,
  type ShapeVertexSnapTarget,
} from './shape-tools.ts';

export type BumperToolMode = 'line' | 'spline' | 'remove_span' | 'add_span';

export type GizmoActionKind =
  | 'move_xz'
  | 'move_y'
  | 'rotate_yaw'
  | 'piece_exit'
  | 'piece_rise'
  | 'piece_width'
  | 'piece_bank'
  | 'poly_tilt_x'
  | 'poly_tilt_z'
  | 'sculpt_radius'
  | 'obstacle_radius'
  | 'solid_scale_x'
  | 'solid_scale_y'
  | 'solid_scale_z';

export type DesignerToolMode =
  | 'select'
  | 'pick_anchor'
  | 'place_piece'
  | 'place_spline'
  | 'place_polygon'
  | 'place_bumper'
  | 'sculpt'
  | 'place_solid'
  | 'place_obstacle'
  | 'place_prop'
  | 'move_tee'
  | 'move_cup'
  | 'drop_ball';

export interface DesignerSelection {
  kind:
    | 'piece'
    | 'spline'
    | 'spline_point'
    | 'polygon'
    | 'polygon_vertex'
    | 'polygon_curve'
    | 'polygon_interior'
    | 'bumper'
    | 'bumper_point'
    | 'wall_opening'
    | 'wall_opening_a'
    | 'wall_opening_b'
    | 'elevation'
    | 'hole_elevation'
    | 'solid'
    | 'group'
    | 'obstacle'
    | 'obstacle_point'
    | 'prop'
    | 'tee'
    | 'cup'
    | 'motion_node';
  id: string;
  subIndex?: number;
}

export type PivotPresetKind = 'center' | 'bottom' | 'reset';

export interface SelectionPivotInfo {
  worldPivot: Vec3Tuple;
  isCustom: boolean;
  supportsBottom: boolean;
}

/**
 * Returns the editable world-space pivot/handle information for a whole-object
 * Designer selection, or `null` for non-pivotable selections (sub-points, tee, cup, etc.).
 */
export function getSelectionPivotInfo(
  hole: HoleDefinition,
  sel: DesignerSelection | null
): SelectionPivotInfo | null {
  if (!sel) return null;
  const nonZero = (v: Vec3Tuple | undefined): boolean =>
    Boolean(
      v &&
        (Math.abs(v[0]) > 1e-4 ||
          Math.abs(v[1]) > 1e-4 ||
          Math.abs(v[2]) > 1e-4)
    );
  if (sel.kind === 'group') {
    const grp = hole.groups?.find((g) => g.id === sel.id);
    if (!grp) return null;
    return {
      worldPivot: [grp.position[0], grp.position[1], grp.position[2]],
      isCustom: true,
      supportsBottom: true,
    };
  }
  if (sel.kind === 'solid') {
    const solid = hole.solids?.find((s) => s.id === sel.id);
    if (!solid) return null;
    return {
      worldPivot: [solid.position[0], solid.position[1], solid.position[2]],
      isCustom: nonZero(solid.pivot),
      supportsBottom: true,
    };
  }
  if (sel.kind === 'piece') {
    const p = hole.pieces.find((x) => x.id === sel.id);
    if (!p) return null;
    return {
      worldPivot: [p.position[0], p.position[1], p.position[2]],
      isCustom: nonZero(p.pivot),
      supportsBottom: false,
    };
  }
  if (sel.kind === 'obstacle') {
    const obs = hole.obstacles.find((x) => x.id === sel.id);
    if (!obs || obs.kind === 'sliding_gate') return null;
    return {
      worldPivot: [obs.position[0], obs.position[1], obs.position[2]],
      isCustom: nonZero(obs.pivot),
      supportsBottom: false,
    };
  }
  if (sel.kind === 'prop') {
    const pr = hole.props.find((x) => x.id === sel.id);
    if (!pr) return null;
    return {
      worldPivot: [pr.position[0], pr.position[1], pr.position[2]],
      isCustom: nonZero(pr.pivot),
      supportsBottom: false,
    };
  }
  if (sel.kind === 'polygon') {
    const poly = hole.polygons.find((x) => x.id === sel.id);
    if (!poly) return null;
    return {
      worldPivot: getPolygonPivotWorld(poly),
      isCustom: Boolean(poly.pivot),
      supportsBottom: false,
    };
  }
  if (sel.kind === 'spline') {
    const sp = hole.splines.find((x) => x.id === sel.id);
    if (!sp || sp.points.length === 0) return null;
    return {
      worldPivot: getSplinePivotWorld(sp),
      isCustom: Boolean(sp.pivot),
      supportsBottom: false,
    };
  }
  if (sel.kind === 'bumper') {
    const bm = hole.bumpers?.find((x) => x.id === sel.id);
    if (!bm || bm.points.length === 0) return null;
    return {
      worldPivot: getBumperPivotWorld(bm),
      isCustom: Boolean(bm.pivot),
      supportsBottom: false,
    };
  }
  return null;
}

export function isSubPointSelection(sel: DesignerSelection | null): boolean {
  if (!sel || sel.subIndex === undefined) return false;
  return (
    sel.kind === 'polygon_vertex' ||
    sel.kind === 'polygon_interior' ||
    sel.kind === 'polygon_curve' ||
    sel.kind === 'spline_point' ||
    sel.kind === 'bumper_point'
  );
}

export function isSameDesignerSelection(
  a: DesignerSelection | null,
  b: DesignerSelection | null
): boolean {
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id && a.subIndex === b.subIndex;
}

export function getSubPointWorldPosition(
  hole: HoleDefinition,
  sel: DesignerSelection
): Vec3Tuple | null {
  if (sel.subIndex === undefined) return null;
  if (sel.kind === 'polygon_vertex') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const v = poly?.vertices[sel.subIndex];
    if (!poly || !v) return null;
    const tiltXSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    return [
      poly.position[0] + v.x,
      poly.position[1] + (v.y ?? 0) + v.x * tiltXSlope + v.z * tiltZSlope,
      poly.position[2] + v.z,
    ];
  }
  if (sel.kind === 'polygon_interior') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const ip = poly?.interiorPoints?.[sel.subIndex];
    if (!poly || !ip) return null;
    const tiltXSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    return [
      poly.position[0] + ip.x,
      poly.position[1] + (ip.y ?? 0) + ip.x * tiltXSlope + ip.z * tiltZSlope,
      poly.position[2] + ip.z,
    ];
  }
  if (sel.kind === 'polygon_curve') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const v = poly?.vertices[sel.subIndex];
    if (!poly || !v?.curveControl) return null;
    return [
      poly.position[0] + v.curveControl[0],
      poly.position[1] + (v.y ?? 0),
      poly.position[2] + v.curveControl[1],
    ];
  }
  if (sel.kind === 'spline_point') {
    const sp = hole.splines.find((s) => s.id === sel.id);
    const pt = sp?.points[sel.subIndex];
    return pt ? [pt.position[0], pt.position[1], pt.position[2]] : null;
  }
  if (sel.kind === 'bumper_point') {
    const bm = hole.bumpers?.find((b) => b.id === sel.id);
    const pt = bm?.points[sel.subIndex];
    return pt ? [pt[0], pt[1], pt[2]] : null;
  }
  return null;
}

function translateSubPointBy(
  hole: HoleDefinition,
  sel: DesignerSelection,
  dx: number,
  dy: number,
  dz: number
): boolean {
  if (sel.subIndex === undefined || isSelectionLocked(hole, sel)) return false;
  const r3 = (n: number): number => Number(n.toFixed(3));
  if (sel.kind === 'polygon_vertex') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const v = poly?.vertices[sel.subIndex];
    if (!poly || !v) return false;
    if (dx !== 0) v.x = r3(v.x + dx);
    if (dz !== 0) v.z = r3(v.z + dz);
    if (dy !== 0) {
      const nextY = r3((v.y ?? 0) + dy);
      if (Math.abs(nextY) < 0.002) delete v.y;
      else v.y = nextY;
    }
    return true;
  }
  if (sel.kind === 'polygon_interior') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const ip = poly?.interiorPoints?.[sel.subIndex];
    if (!poly || !ip) return false;
    if (dx !== 0) ip.x = r3(ip.x + dx);
    if (dz !== 0) ip.z = r3(ip.z + dz);
    if (dy !== 0) {
      const nextY = r3((ip.y ?? 0) + dy);
      if (Math.abs(nextY) < 0.002) delete ip.y;
      else ip.y = nextY;
    }
    return true;
  }
  if (sel.kind === 'polygon_curve') {
    const poly = hole.polygons.find((p) => p.id === sel.id);
    const v = poly?.vertices[sel.subIndex];
    if (!poly || !v?.curveControl) return false;
    v.curveControl[0] = r3(v.curveControl[0] + dx);
    v.curveControl[1] = r3(v.curveControl[1] + dz);
    return true;
  }
  if (sel.kind === 'spline_point') {
    const sp = hole.splines.find((s) => s.id === sel.id);
    const pt = sp?.points[sel.subIndex];
    if (!pt) return false;
    pt.position[0] = r3(pt.position[0] + dx);
    pt.position[1] = r3(pt.position[1] + dy);
    pt.position[2] = r3(pt.position[2] + dz);
    return true;
  }
  if (sel.kind === 'bumper_point') {
    const bm = hole.bumpers?.find((b) => b.id === sel.id);
    const pt = bm?.points[sel.subIndex];
    if (!pt) return false;
    pt[0] = r3(pt[0] + dx);
    pt[1] = r3(pt[1] + dy);
    pt[2] = r3(pt[2] + dz);
    return true;
  }
  return false;
}

import {
  buildHoleClipboardPayload,
  buildObjectsClipboardPayload,
  pasteHoleIntoCourse,
  pasteObjectsIntoHole,
  readClipboardPayload,
  writeClipboardPayload,
} from './clipboard.ts';
import {
  collectGroupDescendantIds,
  createGroupFromIds,
  dissolveGroup,
  findTopLevelGroup,
  getEntitySelectionById,
  getEntityWorldAnchor,
  getGroupableIdFromSelection,
  isSelectionLocked,
  pruneDeletedIdFromGroups,
  replaceEntityIdReferences,
  rotateGroupAroundPivot,
  scaleGroupAroundPivot,
  setSelectionLockedDirect,
  translateEntityIds,
  translateGroup,
  translateMotionPath,
} from './grouping.ts';
import {
  createDefaultMotionPath,
  findMotionOwnerInHole,
  getBumperCentroid,
  getBumperHandlePosition,
  getBumperPivotWorld,
  getEntityHandlePosition,
  getMotionNodePose,
  getPolygonCentroidWorld,
  getPolygonHandlePosition,
  getPolygonPivotWorld,
  getSplineCentroid,
  getSplineHandlePosition,
  getSplinePivotWorld,
  listAllMotionOwnersInHole,
  shouldFreezeMotionOwnerAtBase,
} from './motion-tools.ts';
import {
  evaluateMotionPoseAt,
  hasActiveMotionPath,
  type EvaluatedMotionPose,
} from '../physics/motion-path.ts';
import {
  applyQualityIssueFix,
  buildQualityReport,
  type HoleQualityIssue,
  type HoleQualityIssueKind,
  type QualityFixResult,
} from './quality-fixer.ts';

export type { HoleQualityIssue, HoleQualityIssueKind, QualityFixResult };

export interface HoleQualityReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  issues: HoleQualityIssue[];
  payloadBytes: number;
  maxPayloadBytes: number;
  invertedPlayableTris: number;
}

export interface DesignerSnapshot {
  course: CourseDefinition;
  activeHoleIndex: number;
  tool: DesignerToolMode;
  piecePreset: PiecePresetId;
  splineProfile: SplineProfileKind;
  splineEntryHole: boolean;
  splineWalkwayHub: boolean;
  splineLavaRiver: boolean;
  polygonPreset: PolygonPresetId;
  polygonDrawMode: 'draw' | 'preset';
  polygonCurveEdge: boolean;
  polygonInsertAnchor: PolygonInsertAnchor | null;
  polygonLineMode: boolean;
  pendingConstraintPointA: { polyId: string; ref: PolygonPointRef } | null;
  bumperKind: BumperToolMode;
  pendingWallPointA: { position: Vec3Tuple; ownerId?: string } | null;
  obstacleKind: ObstacleKind;
  propKind: PropKind;
  solidShape: SolidShapeKind;
  solidPreset: SolidMaterialPreset;
  solidColor: string;
  sculptDeltaY: number;
  sculptRadius: number;
  sculptAffectGreen: boolean;
  sculptAffectIsland: boolean;
  gridSnap: number; // 0 = off, 0.25 or 0.5 m
  socketSnap: boolean;
  selection: DesignerSelection | null;
  multiSelection: DesignerSelection[];
  activeEditGroupId: string | null;
  clipboardKind: 'objects' | 'hole' | null;
  motionPreviewPlaying: boolean;
  playtesting: boolean;
  canUndo: boolean;
  canRedo: boolean;
  revision: number;
  collaborativeActive: boolean;
  lastEditorAlias: string | null;
}

export interface UndoActionResult {
  ok: boolean;
  conflict?: boolean;
  message?: string;
}

interface ScopedUndoEntry {
  before: CourseDefinition;
  after: CourseDefinition;
  coalesceKey?: string;
}

const ENTITY_ARRAY_KEYS = [
  'pieces',
  'splines',
  'polygons',
  'obstacles',
  'props',
  'cups',
  'solids',
  'bumpers',
  'wallOpenings',
  'groups',
] as const;

type EntityArrayKey = (typeof ENTITY_ARRAY_KEYS)[number];

interface IdEntity {
  id: string;
}

function stableJson(v: unknown): string {
  return JSON.stringify(v ?? null);
}

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

/**
 * Applies a scoped entity-level patch (`fromCourse` -> `toCourse`) onto `liveCourse`
 * for per-player multiplayer undo/redo.
 *
 * Only fields and entity IDs that actually changed between `fromCourse` and `toCourse`
 * are touched on `liveCourse`, leaving every teammate's edits to other objects or holes
 * completely intact. If another player modified or deleted any of the same entities or
 * course/hole properties since this edit, returns `{ ok: false, conflict: true, message }`
 * without mutating `liveCourse`.
 */
export function applyScopedCoursePatch(
  liveCourse: CourseDefinition,
  fromCourse: CourseDefinition,
  toCourse: CourseDefinition
): { ok: true; course: CourseDefinition } | { ok: false; conflict: true; message: string } {
  const next = cloneCourse(liveCourse);

  // 1. Course-level metadata
  const courseMetaKeys = [
    'name',
    'author',
    'description',
    'theme',
    'featuredHoleIndex',
    'environment',
  ] as const;
  for (const key of courseMetaKeys) {
    const fVal = fromCourse[key];
    const tVal = toCourse[key];
    if (stableJson(fVal) === stableJson(tVal)) continue;
    const lVal = next[key];
    if (stableJson(lVal) !== stableJson(fVal)) {
      return {
        ok: false,
        conflict: true,
        message: 'Cannot undo: another player changed course settings.',
      };
    }
    if (tVal === undefined) {
      delete (next as unknown as Record<string, unknown>)[key];
    } else {
      (next as unknown as Record<string, unknown>)[key] = cloneJson(tVal);
    }
  }

  // 2. Hole additions, deletions & reordering
  const fromHoleMap = new Map(fromCourse.holes.map((h) => [h.id, h]));
  const toHoleMap = new Map(toCourse.holes.map((h) => [h.id, h]));

  // Holes present in `from` but removed in `to` (e.g. undoing an Add Hole)
  for (const fh of fromCourse.holes) {
    if (toHoleMap.has(fh.id)) continue;
    const liveIdx = next.holes.findIndex((h) => h.id === fh.id);
    if (liveIdx < 0) continue; // already gone
    if (stableJson(next.holes[liveIdx]) !== stableJson(fh)) {
      return {
        ok: false,
        conflict: true,
        message: `Cannot undo: another player edited "${next.holes[liveIdx].name}".`,
      };
    }
    next.holes.splice(liveIdx, 1);
  }

  // Holes absent in `from` but restored in `to` (e.g. undoing a Delete Hole)
  for (let idx = 0; idx < toCourse.holes.length; idx++) {
    const th = toCourse.holes[idx];
    if (fromHoleMap.has(th.id)) continue;
    if (next.holes.some((h) => h.id === th.id)) {
      return {
        ok: false,
        conflict: true,
        message: `Cannot undo: hole "${th.name}" was already recreated.`,
      };
    }
    const insertAt = Math.min(idx, next.holes.length);
    next.holes.splice(insertAt, 0, cloneJson(th));
  }

  // Pure hole reorder (same IDs in different order)
  const fromIds = fromCourse.holes.map((h) => h.id);
  const toIds = toCourse.holes.map((h) => h.id);
  if (
    fromIds.length === toIds.length &&
    fromIds.every((id) => toHoleMap.has(id)) &&
    fromIds.some((id, i) => id !== toIds[i])
  ) {
    const liveIds = next.holes.map((h) => h.id);
    if (stableJson(liveIds) !== stableJson(fromIds)) {
      return {
        ok: false,
        conflict: true,
        message: 'Cannot undo: another player changed the hole order.',
      };
    }
    const liveById = new Map(next.holes.map((h) => [h.id, h]));
    next.holes = toIds
      .map((id) => liveById.get(id))
      .filter((h): h is HoleDefinition => Boolean(h));
  }

  // 3. Per-hole field & entity-level diffs
  for (const fh of fromCourse.holes) {
    const th = toHoleMap.get(fh.id);
    if (!th) continue;
    if (stableJson(fh) === stableJson(th)) continue;

    const liveHole = next.holes.find((h) => h.id === fh.id);
    if (!liveHole) {
      return {
        ok: false,
        conflict: true,
        message: `Cannot undo: another player deleted "${fh.name}".`,
      };
    }

    // Hole scalar / non-ID fields
    const holeFieldKeys = [
      'name',
      'par',
      'gravity',
      'oobMinY',
      'featuredView',
      'tee',
      'elevationNodes',
    ] as const;
    for (const key of holeFieldKeys) {
      const fVal = fh[key];
      const tVal = th[key];
      if (stableJson(fVal) === stableJson(tVal)) continue;
      const lVal = liveHole[key];
      if (stableJson(lVal) !== stableJson(fVal)) {
        return {
          ok: false,
          conflict: true,
          message: `Cannot undo: another player modified ${key === 'tee' ? 'the tee' : key === 'elevationNodes' ? 'terrain sculpting' : 'hole settings'}.`,
        };
      }
      if (tVal === undefined) {
        delete (liveHole as unknown as Record<string, unknown>)[key];
      } else {
        (liveHole as unknown as Record<string, unknown>)[key] = cloneJson(tVal);
      }
    }

    // ID-keyed entity collections
    for (const arrKey of ENTITY_ARRAY_KEYS) {
      const fArr = ((fh[arrKey] as unknown as IdEntity[] | undefined) ?? []);
      const tArr = ((th[arrKey] as unknown as IdEntity[] | undefined) ?? []);
      if (stableJson(fArr) === stableJson(tArr)) continue;

      const fMap = new Map(fArr.map((item) => [item.id, item]));
      const tMap = new Map(tArr.map((item) => [item.id, item]));
      const existingLive = liveHole[arrKey] as unknown as IdEntity[] | undefined;
      const liveArr: IdEntity[] = existingLive ? [...existingLive] : [];

      // Modified or deleted (relative to `from -> to`)
      for (const fItem of fArr) {
        const tItem = tMap.get(fItem.id);
        if (tItem && stableJson(fItem) === stableJson(tItem)) continue;

        const liveIdx = liveArr.findIndex((x) => x.id === fItem.id);
        if (liveIdx < 0) {
          return {
            ok: false,
            conflict: true,
            message: 'Cannot undo: another player deleted this object.',
          };
        }
        if (stableJson(liveArr[liveIdx]) !== stableJson(fItem)) {
          return {
            ok: false,
            conflict: true,
            message: 'Cannot undo: another player modified this object.',
          };
        }

        if (tItem) {
          liveArr[liveIdx] = cloneJson(tItem);
        } else {
          liveArr.splice(liveIdx, 1);
        }
      }

      // Re-inserted (present in `to`, absent in `from`)
      for (const tItem of tArr) {
        if (fMap.has(tItem.id)) continue;
        if (liveArr.some((x) => x.id === tItem.id)) {
          return {
            ok: false,
            conflict: true,
            message: 'Cannot undo: another player recreated this object.',
          };
        }
        liveArr.push(cloneJson(tItem));
      }

      if (liveArr.length === 0 && th[arrKey] === undefined && existingLive === undefined) {
        delete (liveHole as unknown as Record<string, unknown>)[arrKey];
      } else {
        (liveHole as unknown as Record<EntityArrayKey, unknown>)[arrKey] = liveArr;
      }
    }
  }

  return { ok: true, course: next };
}

export interface PlacementSnapPreview {
  kind: 'socket' | 'wall' | 'point';
  position: Vec3Tuple;
  yawDeg: number;
  pitchDeg: number;
  width: number;
}

export interface DesignerChangeRecord {
  revision: number;
  holeIndex: number;
  holeId: string;
  action: string;
  tool: DesignerToolMode;
  selectionBefore: DesignerSelection | null;
  selectionAfter: DesignerSelection | null;
  fromRemote: boolean;
  timestampMs: number;
}

const MAX_HISTORY = 60;
const MAX_RECENT_CHANGES = 12;
export const MAX_LOBBY_COURSE_BYTES = 128 * 1024;

/**
 * Pure, headless-testable Course Designer state manager with:
 *  - Full Undo / Redo command stack
 *  - Modular socket snapping + freeform splines + polygons + flush overlays + elevation sculpt
 *  - Multi-hole CRUD (add, duplicate, reorder, delete)
 *  - Course quality & Lobby size budget validation
 *  - Real-time collaborative multiplayer synchronization hook
 */
export class CourseDesignerEngine {
  private course: CourseDefinition;
  private activeHoleIndex = 0;
  private tool: DesignerToolMode = 'select';
  private piecePreset: PiecePresetId = 'straight';
  private splineProfile: SplineProfileKind = 'flat';
  private splineEntryHole = false;
  private splineWalkwayHub = false;
  private splineLavaRiver = false;
  private polygonPreset: PolygonPresetId = 'fairway_green';
  private polygonDrawMode: 'draw' | 'preset' = 'draw';
  private polygonCurveEdge = false;
  private polygonInsertAnchor: PolygonInsertAnchor | null = null;
  private polygonLineMode = false;
  private pendingConstraintPointA: {
    polyId: string;
    ref: PolygonPointRef;
  } | null = null;
  private bumperKind: BumperToolMode = 'line';
  private pendingWallPointA: { position: Vec3Tuple; ownerId?: string } | null =
    null;
  private obstacleKind: ObstacleKind = 'bumper_block';
  private propKind: PropKind = 'palm_tree';
  private solidShape: SolidShapeKind = 'box';
  private solidPreset: SolidMaterialPreset = 'wood_bumper';
  private solidColor = SOLID_MATERIAL_PRESETS.wood_bumper.color;
  private sculptDeltaY = 0.24;
  private sculptRadius = 1.15;
  private sculptAffectGreen = true;
  private sculptAffectIsland = false;
  private gridSnap = 0.25;
  private socketSnap = true;
  private selection: DesignerSelection | null = null;
  private multiSelection: DesignerSelection[] = [];
  private activeEditGroupId: string | null = null;
  private motionPreviewPlaying = true;
  private playtesting = false;
  private revision = 1;
  private dragPieceBaseline: {
    id: string;
    baseY: number;
    yawDeg: number;
    entryAngleDeg?: number;
    exitAngleDeg?: number;
    deltaY?: number;
    slopeProfile?: SlopeProfileKind;
  } | null = null;
  private activePieceDragSnap: {
    pieceId: string;
    snap: PieceDragSnapResult;
  } | null = null;
  private activeVertexDragSnap: ShapeVertexSnapTarget | null = null;
  private collaborativeActive = false;
  private lastEditorAlias: string | null = null;

  private readonly undoStack: ScopedUndoEntry[] = [];
  private readonly redoStack: ScopedUndoEntry[] = [];
  private dragUndoPending = false;
  private readonly recentChanges: DesignerChangeRecord[] = [];
  private readonly storage?: StorageLike | null;
  private readonly listeners = new Set<
    (snap: DesignerSnapshot, courseMutated: boolean, fromRemote: boolean) => void
  >();

  constructor(
    initialCourse?: CourseDefinition,
    storage?: StorageLike | null
  ) {
    this.storage = storage;
    this.course = initialCourse
      ? cloneCourse(initialCourse)
      : loadDesignerDraft(storage) ?? createNewCustomCourse();
    if (this.course.holes.length === 0) {
      this.course.holes.push(createStarterHole(0));
    }
  }

  subscribe(
    listener: (
      snap: DesignerSnapshot,
      courseMutated: boolean,
      fromRemote: boolean
    ) => void
  ): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot(), false, false);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): DesignerSnapshot {
    return {
      course: this.course,
      activeHoleIndex: this.activeHoleIndex,
      tool: this.tool,
      piecePreset: this.piecePreset,
      splineProfile: this.splineProfile,
      splineEntryHole: this.splineEntryHole,
      splineWalkwayHub: this.splineWalkwayHub,
      splineLavaRiver: this.splineLavaRiver,
      polygonPreset: this.polygonPreset,
      polygonDrawMode: this.polygonDrawMode,
      polygonCurveEdge: this.polygonCurveEdge,
      polygonInsertAnchor: this.polygonInsertAnchor
        ? { ...this.polygonInsertAnchor }
        : null,
      polygonLineMode: this.polygonLineMode,
      pendingConstraintPointA: this.pendingConstraintPointA
        ? {
            polyId: this.pendingConstraintPointA.polyId,
            ref: { ...this.pendingConstraintPointA.ref },
          }
        : null,
      bumperKind: this.bumperKind,
      pendingWallPointA: this.pendingWallPointA
        ? {
            position: [...this.pendingWallPointA.position],
            ...(this.pendingWallPointA.ownerId
              ? { ownerId: this.pendingWallPointA.ownerId }
              : {}),
          }
        : null,
      obstacleKind: this.obstacleKind,
      propKind: this.propKind,
      solidShape: this.solidShape,
      solidPreset: this.solidPreset,
      solidColor: this.solidColor,
      sculptDeltaY: this.sculptDeltaY,
      sculptRadius: this.sculptRadius,
      sculptAffectGreen: this.sculptAffectGreen,
      sculptAffectIsland: this.sculptAffectIsland,
      gridSnap: this.gridSnap,
      socketSnap: this.socketSnap,
      selection: this.selection ? { ...this.selection } : null,
      multiSelection: this.multiSelection.map((s) => ({ ...s })),
      activeEditGroupId: this.activeEditGroupId,
      clipboardKind: readClipboardPayload(this.storage)?.kind ?? null,
      motionPreviewPlaying: this.motionPreviewPlaying,
      playtesting: this.playtesting,
      canUndo: this.undoStack.length > 0,
      canRedo: this.redoStack.length > 0,
      revision: this.revision,
      collaborativeActive: this.collaborativeActive,
      lastEditorAlias: this.lastEditorAlias,
    };
  }

  getCourse(): CourseDefinition {
    return this.course;
  }

  getActiveHole(): HoleDefinition {
    return this.course.holes[this.activeHoleIndex];
  }

  getRecentChanges(): DesignerChangeRecord[] {
    return this.recentChanges.map((r) => ({
      ...r,
      selectionBefore: r.selectionBefore ? { ...r.selectionBefore } : null,
      selectionAfter: r.selectionAfter ? { ...r.selectionAfter } : null,
    }));
  }

  getLastChange(): DesignerChangeRecord | null {
    const last = this.recentChanges[this.recentChanges.length - 1];
    if (!last) return null;
    return {
      ...last,
      selectionBefore: last.selectionBefore
        ? { ...last.selectionBefore }
        : null,
      selectionAfter: last.selectionAfter ? { ...last.selectionAfter } : null,
    };
  }

  private recordChange(
    action: string,
    selectionBefore: DesignerSelection | null,
    fromRemote = false
  ): void {
    const hole = this.course.holes[this.activeHoleIndex];
    this.recentChanges.push({
      revision: this.revision,
      holeIndex: this.activeHoleIndex,
      holeId: hole?.id ?? '',
      action,
      tool: this.tool,
      selectionBefore: selectionBefore ? { ...selectionBefore } : null,
      selectionAfter: this.selection ? { ...this.selection } : null,
      fromRemote,
      timestampMs: Date.now(),
    });
    if (this.recentChanges.length > MAX_RECENT_CHANGES) {
      this.recentChanges.shift();
    }
  }

  private emit(courseMutated: boolean, fromRemote = false): void {
    if (
      this.tool !== 'select' &&
      (this.polygonLineMode || this.pendingConstraintPointA)
    ) {
      this.clearPolygonLineMode();
    }
    if (courseMutated) {
      this.pendingConstraintPointA = null;
      saveDesignerDraft(this.course, this.storage);
    }
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap, courseMutated, fromRemote);
    }
  }

  private pushUndo(coalesceKey?: string): void {
    const snap = cloneCourse(this.course);
    this.undoStack.push({
      before: snap,
      after: cloneCourse(snap),
      ...(coalesceKey ? { coalesceKey } : {}),
    });
    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack.length = 0;
  }

  private breakUndoCoalesce(): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top) {
      delete top.coalesceKey;
    }
  }

  private finalizeTopUndoAfter(): void {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top) {
      top.after = cloneCourse(this.course);
    }
  }

  snapScalar(v: number): number {
    if (this.gridSnap <= 0) return Number(v.toFixed(3));
    return Number((Math.round(v / this.gridSnap) * this.gridSnap).toFixed(3));
  }

  private clearPolygonLineMode(): void {
    this.polygonLineMode = false;
    this.pendingConstraintPointA = null;
  }

  setTool(tool: DesignerToolMode): void {
    this.tool = tool;
    if (tool !== 'select') {
      this.clearPolygonLineMode();
    }
    if (tool !== 'place_bumper') {
      this.pendingWallPointA = null;
    }
    if (tool !== 'place_polygon') {
      this.polygonInsertAnchor = null;
    }
    this.emit(false);
  }

  setPolygonLineMode(enabled: boolean): void {
    if (!enabled) {
      if (!this.polygonLineMode && !this.pendingConstraintPointA) return;
      this.clearPolygonLineMode();
      this.emit(false);
      return;
    }
    const sel = this.selection;
    if (
      !sel ||
      (sel.kind !== 'polygon' &&
        sel.kind !== 'polygon_vertex' &&
        sel.kind !== 'polygon_curve' &&
        sel.kind !== 'polygon_interior')
    ) {
      return;
    }
    this.tool = 'select';
    this.polygonLineMode = true;
    this.pendingConstraintPointA = null;
    this.emit(false);
  }

  pickPolygonConstraintPoint(
    polyId: string,
    ref: PolygonPointRef
  ): 'picked_a' | 'cancelled' | 'added' | 'removed' | 'invalid' {
    const hole = this.getActiveHole();
    const poly = hole.polygons.find((p) => p.id === polyId);
    if (!poly) return 'invalid';
    const valid =
      ref.kind === 'vertex'
        ? ref.index >= 0 && ref.index < poly.vertices.length
        : ref.index >= 0 && ref.index < (poly.interiorPoints?.length ?? 0);
    if (!valid) return 'invalid';

    if (
      !this.pendingConstraintPointA ||
      this.pendingConstraintPointA.polyId !== polyId
    ) {
      this.pendingConstraintPointA = { polyId, ref: { ...ref } };
      this.emit(false);
      return 'picked_a';
    }

    const pointA = this.pendingConstraintPointA.ref;
    if (pointA.kind === ref.kind && pointA.index === ref.index) {
      this.pendingConstraintPointA = null;
      this.emit(false);
      return 'cancelled';
    }
    const nVerts = poly.vertices.length;
    if (
      pointA.kind === 'vertex' &&
      ref.kind === 'vertex' &&
      ((pointA.index + 1) % nVerts === ref.index ||
        (ref.index + 1) % nVerts === pointA.index)
    ) {
      this.pendingConstraintPointA = null;
      this.emit(false);
      return 'invalid';
    }

    let result: 'added' | 'removed' | 'invalid' = 'invalid';
    this.pendingConstraintPointA = null;
    this.mutateCourse(
      (_, h) => {
        const target = h.polygons.find((p) => p.id === polyId);
        if (!target) return;
        result = togglePolygonConstraintLine(target, pointA, ref);
      },
      true,
      'toggle_polygon_constraint_line'
    );
    return result;
  }

  clearSelectedPolygonConstraintLines(): boolean {
    const sel = this.selection;
    if (
      !sel ||
      (sel.kind !== 'polygon' &&
        sel.kind !== 'polygon_vertex' &&
        sel.kind !== 'polygon_curve' &&
        sel.kind !== 'polygon_interior')
    ) {
      return false;
    }
    const polyId = sel.id;
    const existing = this.getActiveHole().polygons.find((p) => p.id === polyId);
    if (!existing?.constraintLines || existing.constraintLines.length === 0) {
      return false;
    }
    let cleared = false;
    this.mutateCourse(
      (_, h) => {
        const target = h.polygons.find((p) => p.id === polyId);
        if (target && clearPolygonConstraintLines(target)) {
          cleared = true;
        }
      },
      true,
      'clear_polygon_constraint_lines'
    );
    this.pendingConstraintPointA = null;
    return cleared;
  }

  setPiecePreset(preset: PiecePresetId): void {
    this.piecePreset = preset;
    this.tool = 'place_piece';
    this.emit(false);
  }

  setPolygonPreset(preset: PolygonPresetId): void {
    this.polygonPreset = preset;
    this.tool = 'place_polygon';
    this.emit(false);
  }

  setPolygonDrawOptions(options: {
    mode?: 'draw' | 'preset';
    curved?: boolean;
  }): void {
    if (options.mode) {
      this.polygonDrawMode = options.mode;
      if (options.mode !== 'draw') {
        this.polygonInsertAnchor = null;
      }
    }
    if (options.curved !== undefined) this.polygonCurveEdge = options.curved;
    this.tool = 'place_polygon';
    this.emit(false);
  }

  toggleSelectedEdgeCurve(): boolean {
    if (
      !this.selection ||
      (this.selection.kind !== 'polygon_vertex' &&
        this.selection.kind !== 'polygon_curve') ||
      this.selection.subIndex === undefined
    ) {
      return false;
    }
    const sel = this.selection;
    let changed = false;
    this.mutateCourse((_, hole) => {
      const poly = hole.polygons.find((p) => p.id === sel.id);
      if (!poly || sel.subIndex === undefined) return;
      const nowCurved = togglePolygonEdgeCurve(poly, sel.subIndex);
      this.selection = {
        kind: nowCurved ? 'polygon_curve' : 'polygon_vertex',
        id: poly.id,
        subIndex: sel.subIndex,
      };
      changed = true;
    });
    return changed;
  }

  roundSelectedCorner(): boolean {
    if (
      !this.selection ||
      this.selection.kind !== 'polygon_vertex' ||
      this.selection.subIndex === undefined
    ) {
      return false;
    }
    const sel = this.selection;
    let changed = false;
    this.mutateCourse((_, hole) => {
      const poly = hole.polygons.find((p) => p.id === sel.id);
      if (!poly || sel.subIndex === undefined) return;
      const curveIdx = roundPolygonCorner(poly, sel.subIndex);
      this.selection = {
        kind: 'polygon_curve',
        id: poly.id,
        subIndex: curveIdx,
      };
      changed = true;
    });
    return changed;
  }

  setBumperKind(kind: BumperToolMode): void {
    this.bumperKind = kind;
    this.pendingWallPointA = null;
    this.tool = 'place_bumper';
    this.emit(false);
  }

  setObstacleKind(kind: ObstacleKind): void {
    this.obstacleKind = kind;
    this.tool = 'place_obstacle';
    this.emit(false);
  }

  setPropKind(kind: PropKind): void {
    this.propKind = kind;
    this.tool = 'place_prop';
    this.emit(false);
  }

  setSplineProfile(
    profile: SplineProfileKind,
    entryHole = false,
    walkwayHub = false,
    lavaRiver = false
  ): void {
    this.splineProfile = profile;
    this.splineEntryHole = isPipeSplineProfile(profile) && entryHole;
    this.splineWalkwayHub = profile === 'walkway' && walkwayHub;
    this.splineLavaRiver = profile === 'river' && lavaRiver;
    this.tool = 'place_spline';
    this.emit(false);
  }

  setSculptBrush(
    deltaY: number,
    radius: number,
    affectGreen?: boolean,
    affectIsland?: boolean
  ): void {
    this.sculptDeltaY = Math.max(-0.8, Math.min(0.8, deltaY));
    this.sculptRadius = Math.max(0.4, Math.min(3.5, radius));
    if (affectGreen !== undefined) this.sculptAffectGreen = affectGreen;
    if (affectIsland !== undefined) this.sculptAffectIsland = affectIsland;
    this.emit(false);
  }

  setSnapOptions(gridSnap: number, socketSnap: boolean): void {
    this.gridSnap = gridSnap;
    this.socketSnap = socketSnap;
    this.emit(false);
  }

  setSolidOptions(opts: {
    shape?: SolidShapeKind;
    preset?: SolidMaterialPreset;
    color?: string;
  }): void {
    if (opts.shape !== undefined) this.solidShape = opts.shape;
    if (opts.preset !== undefined) {
      this.solidPreset = opts.preset;
      const spec = SOLID_MATERIAL_PRESETS[opts.preset];
      if (spec && opts.color === undefined) {
        this.solidColor = spec.color;
      }
    }
    if (opts.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(opts.color)) {
      this.solidColor = opts.color;
    }
    this.tool = 'place_solid';
    this.emit(false);
  }

  setSelection(selection: DesignerSelection | null, resolveGroup = false): void {
    const hole = this.getActiveHole();
    let effective = selection;
    if (resolveGroup && selection) {
      const id = getGroupableIdFromSelection(selection);
      if (id) {
        const top = findTopLevelGroup(hole, id, this.activeEditGroupId);
        if (top) {
          effective = { kind: 'group', id: top.id };
        }
      }
    }
    const prevPolyId =
      this.selection &&
      (this.selection.kind === 'polygon' ||
        this.selection.kind === 'polygon_vertex' ||
        this.selection.kind === 'polygon_curve' ||
        this.selection.kind === 'polygon_interior')
        ? this.selection.id
        : this.pendingConstraintPointA?.polyId ?? null;
    this.selection = effective;
    this.multiSelection = effective ? [{ ...effective }] : [];
    if (effective === null) {
      this.pendingWallPointA = null;
      this.polygonInsertAnchor = null;
      this.clearPolygonLineMode();
      this.activeEditGroupId = null;
      if (this.tool === 'pick_anchor') {
        this.tool = 'select';
      }
    } else {
      if (
        this.polygonInsertAnchor &&
        effective.id !== this.polygonInsertAnchor.polyId
      ) {
        this.polygonInsertAnchor = null;
      }
      if (this.polygonLineMode) {
        const isSamePoly =
          (effective.kind === 'polygon' ||
            effective.kind === 'polygon_vertex' ||
            effective.kind === 'polygon_curve' ||
            effective.kind === 'polygon_interior') &&
          prevPolyId !== null &&
          effective.id === prevPolyId;
        if (!isSamePoly) {
          this.clearPolygonLineMode();
        }
      }
    }
    this.emit(false);
  }

  /**
   * Shift+Click multi-select toggle: supports both whole objects/groups AND
   * individual sub-points (polygon vertices/interior points, spline points, bumper points).
   */
  toggleMultiSelect(selection: DesignerSelection): void {
    const hole = this.getActiveHole();
    if (isSubPointSelection(selection)) {
      // Seed current sub-point selection if present; replace whole-object selection
      if (this.multiSelection.length === 0 && this.selection && isSubPointSelection(this.selection)) {
        this.multiSelection = [{ ...this.selection }];
      } else if (this.multiSelection.some((s) => !isSubPointSelection(s))) {
        this.multiSelection = [];
      }
      const existingIdx = this.multiSelection.findIndex((s) =>
        isSameDesignerSelection(s, selection)
      );
      if (existingIdx >= 0) {
        this.multiSelection.splice(existingIdx, 1);
        this.selection =
          this.multiSelection.length > 0
            ? { ...this.multiSelection[this.multiSelection.length - 1] }
            : null;
      } else {
        this.multiSelection.push({ ...selection });
        this.selection = { ...selection };
      }
      this.emit(false);
      return;
    }

    const id = getGroupableIdFromSelection(selection);
    if (!id) {
      this.setSelection(selection);
      return;
    }
    const top = findTopLevelGroup(hole, id, this.activeEditGroupId);
    const resolved: DesignerSelection = top
      ? { kind: 'group', id: top.id }
      : { ...selection };

    // Replace any sub-point multi-selection when toggling whole objects
    if (this.multiSelection.some((s) => isSubPointSelection(s))) {
      this.multiSelection = [];
    }

    // Ensure current sole selection is seeded into multiSelection first
    if (
      this.multiSelection.length === 0 &&
      this.selection &&
      !isSubPointSelection(this.selection)
    ) {
      const curId = getGroupableIdFromSelection(this.selection);
      if (curId) {
        this.multiSelection = [{ ...this.selection }];
      }
    }

    const existingIdx = this.multiSelection.findIndex(
      (s) => getGroupableIdFromSelection(s) === resolved.id
    );
    if (existingIdx >= 0) {
      this.multiSelection.splice(existingIdx, 1);
      this.selection =
        this.multiSelection.length > 0
          ? { ...this.multiSelection[this.multiSelection.length - 1] }
          : null;
    } else {
      this.multiSelection.push(resolved);
      this.selection = { ...resolved };
    }
    this.emit(false);
  }

  /**
   * Replaces the active selection with a batch of objects OR sub-points
   * (used by Shift+Drag marquee box selection).
   */
  setMultiSelection(selections: readonly DesignerSelection[]): void {
    const deduped: DesignerSelection[] = [];
    for (const s of selections) {
      if (
        !deduped.some((existing) =>
          isSubPointSelection(s)
            ? isSameDesignerSelection(existing, s)
            : existing.kind === s.kind &&
              existing.id === s.id &&
              existing.subIndex === s.subIndex
        )
      ) {
        deduped.push({ ...s });
      }
    }
    if (deduped.length === 0) {
      this.setSelection(null);
      return;
    }
    if (deduped.length === 1) {
      this.setSelection(deduped[0], false);
      return;
    }
    this.multiSelection = deduped;
    this.selection = { ...deduped[deduped.length - 1] };
    this.pendingWallPointA = null;
    this.polygonInsertAnchor = null;
    this.clearPolygonLineMode();
    this.emit(false);
  }

  setPrimaryInMultiSelection(selection: DesignerSelection): void {
    if (isSubPointSelection(selection)) {
      this.selection = { ...selection };
      this.emit(false);
      return;
    }
    const hole = this.getActiveHole();
    const id = getGroupableIdFromSelection(selection);
    const top = id ? findTopLevelGroup(hole, id, this.activeEditGroupId) : null;
    const resolved: DesignerSelection = top
      ? { kind: 'group', id: top.id }
      : { ...selection };
    this.selection = resolved;
    this.emit(false);
  }

  /** Locks or unlocks the currently selected object(s). Undoable. */
  setSelectedLocked(locked: boolean): boolean {
    if (!this.selection) return false;
    const targets =
      this.multiSelection.length > 1
        ? [...this.multiSelection]
        : [this.selection];
    let changed = false;
    this.mutateCourse(
      (_, hole) => {
        for (const t of targets) {
          if (setSelectionLockedDirect(hole, t, locked)) {
            changed = true;
          }
        }
      },
      true,
      locked ? 'lock:sel' : 'unlock:sel'
    );
    return changed;
  }

  /** Toggles the locked flag on the currently selected object(s). */
  toggleSelectedLocked(): boolean {
    if (!this.selection) return false;
    const hole = this.getActiveHole();
    const currentlyLocked = isSelectionLocked(hole, this.selection);
    return this.setSelectedLocked(!currentlyLocked);
  }

  /**
   * Converts the selected solid, modular piece, spline, or static obstacle into
   * an editable `PolygonSurface` shape with vertices, migrating group & anchor references.
   */
  convertSelectedToShape(): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    const curHole = this.getActiveHole();
    if (isSelectionLocked(curHole, sel)) return false;
    if (!canConvertSelectionToPolygon(curHole, sel)) return false;

    const newId = this.makeUniqueDesignerId('poly');
    let converted = false;
    this.mutateCourse(
      (_, hole) => {
        const res = convertEntityToPolygon(hole, sel, newId);
        if (!res) return;
        const { poly, oldId, oldKind } = res;
        if (oldKind === 'piece') {
          hole.pieces = hole.pieces.filter((p) => p.id !== oldId);
        } else if (oldKind === 'spline') {
          hole.splines = hole.splines.filter((s) => s.id !== oldId);
        } else if (oldKind === 'solid') {
          hole.solids = (hole.solids ?? []).filter((s) => s.id !== oldId);
        } else if (oldKind === 'obstacle') {
          hole.obstacles = hole.obstacles.filter((o) => o.id !== oldId);
        }
        hole.polygons.push(poly);
        replaceEntityIdReferences(hole, oldId, poly.id);
        this.selection = { kind: 'polygon', id: poly.id };
        this.multiSelection = [{ kind: 'polygon', id: poly.id }];
        converted = true;
      },
      true,
      `convert-shape:${sel.id}`
    );
    return converted;
  }

  enterSelectedGroup(): boolean {
    if (this.selection?.kind !== 'group') return false;
    const grp = this.getActiveHole().groups?.find(
      (g) => g.id === this.selection!.id
    );
    if (!grp) return false;
    this.activeEditGroupId = grp.id;
    const firstChild =
      grp.memberIds.length > 0
        ? getEntitySelectionById(this.getActiveHole(), grp.memberIds[0])
        : null;
    this.selection = firstChild;
    this.multiSelection = firstChild ? [{ ...firstChild }] : [];
    this.emit(false);
    return true;
  }

  exitEditGroup(): void {
    if (!this.activeEditGroupId) return;
    const grpId = this.activeEditGroupId;
    const hole = this.getActiveHole();
    const parent = findTopLevelGroup(hole, grpId);
    this.activeEditGroupId =
      parent && parent.id !== grpId ? parent.id : null;
    this.selection = { kind: 'group', id: grpId };
    this.multiSelection = [{ kind: 'group', id: grpId }];
    this.emit(false);
  }

  // ── Keyframe Motion Path Editing ───────────────────────────────────────────

  /**
   * Resolves the motion-capable owner ID for the current selection (works both
   * when an entity/group is selected and when one of its motion nodes is selected).
   */
  getSelectedMotionOwnerId(): string | null {
    if (!this.selection) return null;
    if (this.selection.kind === 'motion_node') return this.selection.id;
    return getGroupableIdFromSelection(this.selection);
  }

  /**
   * Translates an animated owner's base pose (Node #1 / Start), including its group
   * descendants and anchored children, WITHOUT moving its target `motion.keyframes` (Nodes #2..N).
   */
  private moveMotionOwnerBasePose(
    hole: HoleDefinition,
    ownerId: string,
    dx: number,
    dy: number,
    dz: number
  ): boolean {
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) {
      return false;
    }
    const owner = findMotionOwnerInHole(hole, ownerId);
    if (!owner) return false;
    const beforeFrame = captureAnchorFrame(hole, ownerId);
    const savedMotion = owner.getMotion();
    owner.setMotion(undefined);

    const round3 = (n: number) => Number(n.toFixed(3));
    const grp = hole.groups?.find((g) => g.id === ownerId);
    const solid = hole.solids?.find((s) => s.id === ownerId);
    const piece = hole.pieces.find((p) => p.id === ownerId);
    const sp = hole.splines.find((s) => s.id === ownerId);
    const poly = hole.polygons.find((p) => p.id === ownerId);
    const obs = hole.obstacles.find((o) => o.id === ownerId);
    const prop = hole.props.find((p) => p.id === ownerId);
    const bm = hole.bumpers?.find((b) => b.id === ownerId);

    if (grp) {
      translateGroup(hole, grp, dx, dy, dz);
    } else if (solid) {
      solid.position = [
        round3(solid.position[0] + dx),
        round3(solid.position[1] + dy),
        round3(solid.position[2] + dz),
      ];
    } else if (piece) {
      piece.position = [
        round3(piece.position[0] + dx),
        round3(piece.position[1] + dy),
        round3(piece.position[2] + dz),
      ];
    } else if (sp) {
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
    } else if (poly) {
      poly.position = [
        round3(poly.position[0] + dx),
        round3(poly.position[1] + dy),
        round3(poly.position[2] + dz),
      ];
    } else if (obs) {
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
    } else if (prop) {
      prop.position = [
        round3(prop.position[0] + dx),
        round3(prop.position[1] + dy),
        round3(prop.position[2] + dz),
      ];
    } else if (bm) {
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
    }

    owner.setMotion(savedMotion);
    if (beforeFrame) {
      propagateAnchorDelta(hole, ownerId, beforeFrame);
    }
    return true;
  }

  /**
   * Rotates an animated owner's base orientation (Node #1 / Start), including group
   * members & anchored children, WITHOUT rotating its target `motion.keyframes` (Nodes #2..N).
   */
  private rotateMotionOwnerBasePose(
    hole: HoleDefinition,
    ownerId: string,
    targetYaw?: number,
    targetPitch?: number,
    targetRoll?: number
  ): boolean {
    const owner = findMotionOwnerInHole(hole, ownerId);
    if (!owner || !owner.supportsYaw) return false;
    const beforeFrame = captureAnchorFrame(hole, ownerId);
    const savedMotion = owner.getMotion();
    owner.setMotion(undefined);

    let changed = false;
    const grp = hole.groups?.find((g) => g.id === ownerId);
    const solid = hole.solids?.find((s) => s.id === ownerId);
    const piece = hole.pieces.find((p) => p.id === ownerId);
    const obs = hole.obstacles.find((o) => o.id === ownerId);
    const prop = hole.props.find((p) => p.id === ownerId);

    if (grp) {
      const dYaw = targetYaw !== undefined ? targetYaw - grp.yawDeg : 0;
      const dPitch =
        targetPitch !== undefined ? targetPitch - (grp.pitchDeg ?? 0) : 0;
      const dRoll =
        targetRoll !== undefined ? targetRoll - (grp.rollDeg ?? 0) : 0;
      if (
        Math.abs(dYaw) > 1e-4 ||
        Math.abs(dPitch) > 1e-4 ||
        Math.abs(dRoll) > 1e-4
      ) {
        rotateGroupAroundPivot(hole, grp, dYaw, dPitch, dRoll);
        // Preserve unwrapped base rotation angles when editing Node #1 of a motion path
        if (savedMotion) {
          if (targetYaw !== undefined) grp.yawDeg = Number(targetYaw.toFixed(1));
          if (targetPitch !== undefined)
            grp.pitchDeg = Number(targetPitch.toFixed(1));
          if (targetRoll !== undefined)
            grp.rollDeg = Number(targetRoll.toFixed(1));
        }
        changed = true;
      }
    } else if (solid) {
      if (targetYaw !== undefined) {
        solid.yawDeg = Number(targetYaw.toFixed(1));
        changed = true;
      }
      if (targetPitch !== undefined) {
        solid.pitchDeg = Number(targetPitch.toFixed(1));
        changed = true;
      }
      if (targetRoll !== undefined) {
        solid.rollDeg = Number(targetRoll.toFixed(1));
        changed = true;
      }
    } else if (piece && targetYaw !== undefined) {
      piece.yawDeg = Number(targetYaw.toFixed(1));
      changed = true;
    } else if (obs) {
      if (targetYaw !== undefined) {
        obs.yawDeg = Number(targetYaw.toFixed(1));
        changed = true;
      }
      if (targetPitch !== undefined) {
        const p = Number(targetPitch.toFixed(1));
        if (Math.abs(p) < 0.05) delete obs.pitchDeg;
        else obs.pitchDeg = p;
        changed = true;
      }
      if (targetRoll !== undefined) {
        const r = Number(targetRoll.toFixed(1));
        if (Math.abs(r) < 0.05) delete obs.rollDeg;
        else obs.rollDeg = r;
        changed = true;
      }
    } else if (prop) {
      if (targetYaw !== undefined) {
        prop.yawDeg = Number(targetYaw.toFixed(1));
        changed = true;
      }
      if (targetPitch !== undefined) {
        const p = Number(targetPitch.toFixed(1));
        if (Math.abs(p) < 0.05) delete prop.pitchDeg;
        else prop.pitchDeg = p;
        changed = true;
      }
      if (targetRoll !== undefined) {
        const r = Number(targetRoll.toFixed(1));
        if (Math.abs(r) < 0.05) delete prop.rollDeg;
        else prop.rollDeg = r;
        changed = true;
      }
    }

    owner.setMotion(savedMotion);
    if (changed && beforeFrame) {
      propagateAnchorDelta(hole, ownerId, beforeFrame);
    }
    return changed;
  }

  /**
   * Removes motion node `index` (0 = base/start pose, 1..k = `keyframes[index - 1]`).
   * Deleting Node #1 promotes Node #2 into the entity's actual base pose; deleting the
   * final target keyframe removes the motion path cleanly.
   */
  private removeMotionNodeInHole(
    hole: HoleDefinition,
    ownerId: string,
    index: number
  ): boolean {
    const owner = findMotionOwnerInHole(hole, ownerId);
    const motion = owner?.getMotion();
    if (!owner || !motion || index < 0 || index > motion.keyframes.length) {
      return false;
    }
    if (motion.keyframes.length === 0) {
      owner.setMotion(undefined);
      const baseSel = getEntitySelectionById(hole, owner.id);
      this.selection = baseSel;
      this.multiSelection = baseSel ? [baseSel] : [];
      return true;
    }
    if (index === 0) {
      // Promote Node #2 (motion.keyframes[0]) into the entity's actual base pose
      const nextKf = motion.keyframes[0];
      const dx = nextKf.position[0] - owner.basePose.position[0];
      const dy = nextKf.position[1] - owner.basePose.position[1];
      const dz = nextKf.position[2] - owner.basePose.position[2];
      this.moveMotionOwnerBasePose(hole, owner.id, dx, dy, dz);
      if (owner.supportsYaw) {
        this.rotateMotionOwnerBasePose(
          hole,
          owner.id,
          nextKf.rotation[0],
          owner.supportsFullRotation ? nextKf.rotation[1] : undefined,
          owner.supportsFullRotation ? nextKf.rotation[2] : undefined
        );
      }
      motion.startDelaySec = nextKf.delaySec ?? 0;
      motion.keyframes.shift();
      if (motion.keyframes.length === 0) {
        owner.setMotion(undefined);
        const baseSel = getEntitySelectionById(hole, owner.id);
        this.selection = baseSel;
        this.multiSelection = baseSel ? [baseSel] : [];
      } else {
        this.selection = {
          kind: 'motion_node',
          id: owner.id,
          subIndex: 0,
        };
        this.multiSelection = [{ ...this.selection }];
      }
      return true;
    }

    motion.keyframes.splice(index - 1, 1);
    if (motion.keyframes.length === 0) {
      owner.setMotion(undefined);
      const baseSel = getEntitySelectionById(hole, owner.id);
      this.selection = baseSel;
      this.multiSelection = baseSel ? [baseSel] : [];
    } else {
      const nextIdx = Math.min(index, motion.keyframes.length);
      this.selection = {
        kind: 'motion_node',
        id: owner.id,
        subIndex: nextIdx,
      };
      this.multiSelection = [{ ...this.selection }];
    }
    return true;
  }

  /**
   * Attaches a default 2-node motion path (base pose = Node #1 + target Node #2)
   * to the currently selected object or group and selects Node #2 immediately.
   */
  addMotionPathToSelected(): boolean {
    const ownerId = this.getSelectedMotionOwnerId();
    if (!ownerId) return false;
    let added = false;
    this.mutateCourse(
      (_, hole) => {
        const owner = findMotionOwnerInHole(hole, ownerId);
        if (!owner) return;
        const existing = owner.getMotion();
        if (existing && existing.keyframes.length > 0) {
          this.selection = {
            kind: 'motion_node',
            id: owner.id,
            subIndex: 1,
          };
          this.multiSelection = [{ ...this.selection }];
          added = true;
          return;
        }
        owner.setMotion(createDefaultMotionPath(owner.basePose));
        this.selection = { kind: 'motion_node', id: owner.id, subIndex: 1 };
        this.multiSelection = [{ ...this.selection }];
        added = true;
      },
      true,
      'motion:add_path'
    );
    return added;
  }

  /** Removes the motion path from the selected object/group (or selected motion node's owner). */
  removeMotionPathFromSelected(): boolean {
    const ownerId = this.getSelectedMotionOwnerId();
    if (!ownerId) return false;
    let removed = false;
    this.mutateCourse(
      (_, hole) => {
        const owner = findMotionOwnerInHole(hole, ownerId);
        if (!owner || !owner.getMotion()) return;
        owner.setMotion(undefined);
        const baseSel = getEntitySelectionById(hole, owner.id);
        this.selection = baseSel;
        this.multiSelection = baseSel ? [baseSel] : [];
        removed = true;
      },
      true,
      'motion:remove_path'
    );
    return removed;
  }

  /** Updates path-level motion properties (`enabled`, `alternate`, `phaseSec`). */
  updateMotionPathSettings(
    ownerId: string,
    patch: { enabled?: boolean; alternate?: boolean; phaseSec?: number }
  ): boolean {
    let changed = false;
    const motionKeys = Object.keys(patch)
      .filter((k) => patch[k as keyof typeof patch] !== undefined)
      .sort()
      .join(',');
    const motionCoalesceKey = motionKeys
      ? `motionSettings:${this.activeHoleIndex}:${ownerId}:${motionKeys}`
      : undefined;
    this.mutateCourse(
      (_, hole) => {
        const owner = findMotionOwnerInHole(hole, ownerId);
        const motion = owner?.getMotion();
        if (!motion) return;
        if (patch.enabled !== undefined) {
          motion.enabled = patch.enabled;
          changed = true;
        }
        if (patch.alternate !== undefined) {
          motion.alternate = patch.alternate;
          changed = true;
        }
        if (patch.phaseSec !== undefined && Number.isFinite(patch.phaseSec)) {
          motion.phaseSec = Number(
            Math.max(-300, Math.min(300, patch.phaseSec)).toFixed(2)
          );
          changed = true;
        }
      },
      true,
      'motion:settings',
      motionCoalesceKey
    );
    return changed;
  }

  /**
   * Appends (or inserts after `afterIndex`, where 0 = Node #1 base pose and 1..k = target keyframes)
   * a new keyframe node on `ownerId`'s motion path and selects the new node immediately.
   */
  addMotionKeyframe(ownerId: string, afterIndex?: number): number {
    let newIndex = -1;
    this.mutateCourse(
      (_, hole) => {
        const owner = findMotionOwnerInHole(hole, ownerId);
        if (!owner) return;
        let motion = owner.getMotion();
        if (!motion) {
          motion = createDefaultMotionPath(owner.basePose);
          owner.setMotion(motion);
          newIndex = 1;
        } else {
          const kfs = motion.keyframes;
          // Total nodes = 1 + kfs.length (node 0 = owner.basePose, node i = kfs[i - 1])
          const maxNodeIdx = kfs.length;
          const insertAfterNode =
            afterIndex !== undefined &&
            afterIndex >= 0 &&
            afterIndex <= maxNodeIdx
              ? afterIndex
              : maxNodeIdx;
          const prevPose =
            insertAfterNode === 0 ? owner.basePose : kfs[insertAfterNode - 1];
          const nextPose =
            insertAfterNode < kfs.length ? kfs[insertAfterNode] : null;
          let pos: Vec3Tuple;
          let rot: Vec3Tuple;
          let scl: Vec3Tuple;
          if (nextPose) {
            pos = [
              Number(((prevPose.position[0] + nextPose.position[0]) * 0.5).toFixed(3)),
              Number(((prevPose.position[1] + nextPose.position[1]) * 0.5).toFixed(3)),
              Number(((prevPose.position[2] + nextPose.position[2]) * 0.5).toFixed(3)),
            ];
            rot = [
              Number(((prevPose.rotation[0] + nextPose.rotation[0]) * 0.5).toFixed(1)),
              Number(((prevPose.rotation[1] + nextPose.rotation[1]) * 0.5).toFixed(1)),
              Number(((prevPose.rotation[2] + nextPose.rotation[2]) * 0.5).toFixed(1)),
            ];
            scl = [
              Number(((prevPose.scale[0] + nextPose.scale[0]) * 0.5).toFixed(3)),
              Number(((prevPose.scale[1] + nextPose.scale[1]) * 0.5).toFixed(3)),
              Number(((prevPose.scale[2] + nextPose.scale[2]) * 0.5).toFixed(3)),
            ];
          } else {
            const beforePrev =
              insertAfterNode >= 2
                ? kfs[insertAfterNode - 2]
                : insertAfterNode === 1
                  ? owner.basePose
                  : null;
            const dx = beforePrev ? prevPose.position[0] - beforePrev.position[0] : 1.5;
            const dy = beforePrev ? prevPose.position[1] - beforePrev.position[1] : 0;
            const dz = beforePrev ? prevPose.position[2] - beforePrev.position[2] : 0;
            const len = Math.hypot(dx, dy, dz);
            const stepX = len > 0.15 ? (dx / len) * 1.5 : 1.5;
            const stepY = len > 0.15 ? (dy / len) * 1.5 : 0;
            const stepZ = len > 0.15 ? (dz / len) * 1.5 : 0;
            pos = [
              Number((prevPose.position[0] + stepX).toFixed(3)),
              Number((prevPose.position[1] + stepY).toFixed(3)),
              Number((prevPose.position[2] + stepZ).toFixed(3)),
            ];
            rot = [...prevPose.rotation];
            scl = [...prevPose.scale];
          }
          // Inserting after node `insertAfterNode` puts the new target at kfs[insertAfterNode]
          // which is node index `insertAfterNode + 1`!
          kfs.splice(insertAfterNode, 0, {
            position: pos,
            rotation: rot,
            scale: scl,
            durationSec: 2,
            delaySec: 0,
            easing: 'ease-in-out',
          });
          newIndex = insertAfterNode + 1;
        }
        this.selection = {
          kind: 'motion_node',
          id: owner.id,
          subIndex: newIndex,
        };
        this.multiSelection = [{ ...this.selection }];
      },
      true,
      'motion:add_node'
    );
    return newIndex;
  }

  /** Removes a motion node by index (0 = base/start pose, 1..k = target keyframes). */
  removeMotionKeyframe(ownerId: string, index: number): boolean {
    let removed = false;
    this.mutateCourse(
      (_, hole) => {
        removed = this.removeMotionNodeInHole(hole, ownerId, index);
      },
      true,
      'motion:remove_node'
    );
    return removed;
  }

  /** Selects a specific motion node (0 = base/start pose, 1..k = target keyframes). */
  selectMotionKeyframe(ownerId: string, index: number): void {
    const hole = this.getActiveHole();
    const owner = findMotionOwnerInHole(hole, ownerId);
    const motion = owner?.getMotion();
    if (!owner || !motion || index < 0 || index > motion.keyframes.length) {
      return;
    }
    this.selection = { kind: 'motion_node', id: owner.id, subIndex: index };
    this.multiSelection = [{ ...this.selection }];
    this.emit(false);
  }

  /** Toggles live in-editor motion preview playback. */
  setMotionPreviewPlaying(playing: boolean): void {
    if (this.motionPreviewPlaying === playing) return;
    this.motionPreviewPlaying = playing;
    this.emit(false);
  }

  /**
   * Computes Designer pose overrides for `MovingObstacleController.setPreviewOverrides(...)`:
   *  - Returns `null` when playtesting so all motion paths animate live.
   *  - When a specific `motion_node` is selected, freezes that owner at the selected
   *    node pose (Node #1 = basePose, Node #2+ = `keyframes[subIndex - 1]`).
   *  - When `motionPreviewPlaying` is true (default), all other motion owners animate live
   *    so designers can observe timing & phase alignment (just like built-in obstacles).
   *  - When `motionPreviewPlaying` is false (paused), freezes non-node-selected owners at
   *    their actual time-0 animation pose (including `phaseSec`).
   */
  getMotionPreviewOverrides(): Map<string, EvaluatedMotionPose> | null {
    if (this.playtesting) {
      return null;
    }
    const hole = this.getActiveHole();
    const owners = listAllMotionOwnersInHole(hole);
    const overrides = new Map<string, EvaluatedMotionPose>();
    for (const owner of owners) {
      const motion = owner.getMotion();
      if (!motion || motion.keyframes.length === 0) continue;
      if (
        this.selection?.kind === 'motion_node' &&
        this.selection.id === owner.id &&
        this.selection.subIndex !== undefined
      ) {
        const nodePose = getMotionNodePose(owner, this.selection.subIndex);
        if (nodePose) {
          overrides.set(owner.id, nodePose);
          continue;
        }
      }
      if (
        shouldFreezeMotionOwnerAtBase(
          hole,
          owner.id,
          this.selection,
          this.activeEditGroupId
        )
      ) {
        overrides.set(owner.id, {
          position: [...owner.basePose.position],
          rotation: [...owner.basePose.rotation],
          scale: [...owner.basePose.scale],
        });
        continue;
      }
      if (!this.motionPreviewPlaying) {
        const t0Pose: EvaluatedMotionPose = {
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        };
        evaluateMotionPoseAt(motion, 0, t0Pose, owner.basePose);
        overrides.set(owner.id, t0Pose);
      }
    }
    return overrides.size > 0 ? overrides : null;
  }

  private makeUniqueDesignerId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36).slice(-4)}${Math.floor(
      Math.random() * 1296
    )
      .toString(36)
      .padStart(2, '0')}`;
  }

  groupSelection(customName?: string): string | null {
    const rawIds: string[] = [];
    const list =
      this.multiSelection.length > 0
        ? this.multiSelection
        : this.selection
          ? [this.selection]
          : [];
    for (const s of list) {
      const id = getGroupableIdFromSelection(s);
      if (id) rawIds.push(id);
    }
    if (rawIds.length < 2) return null;

    let createdId: string | null = null;
    this.mutateCourse(
      (_, hole) => {
        const grp = createGroupFromIds(
          hole,
          rawIds,
          (p) => this.makeUniqueDesignerId(p),
          customName
        );
        if (grp) {
          createdId = grp.id;
          this.selection = { kind: 'group', id: grp.id };
          this.multiSelection = [{ kind: 'group', id: grp.id }];
        }
      },
      true,
      'group:create'
    );
    return createdId;
  }

  ungroupSelected(): boolean {
    if (this.selection?.kind !== 'group') return false;
    const grpId = this.selection.id;
    let releasedIds: string[] = [];
    this.mutateCourse(
      (_, hole) => {
        releasedIds = dissolveGroup(hole, grpId);
        if (this.activeEditGroupId === grpId) {
          this.activeEditGroupId = null;
        }
        const nextSels = releasedIds
          .map((id) => getEntitySelectionById(hole, id))
          .filter((s): s is DesignerSelection => Boolean(s));
        this.multiSelection = nextSels;
        this.selection =
          nextSels.length > 0 ? { ...nextSels[0] } : null;
      },
      true,
      'group:ungroup'
    );
    return releasedIds.length > 0;
  }

  copySelectionToClipboard(): { count: number; text: string } | null {
    const list =
      this.multiSelection.length > 0
        ? this.multiSelection
        : this.selection
          ? [this.selection]
          : [];
    const payload = buildObjectsClipboardPayload(
      this.course,
      this.activeHoleIndex,
      list
    );
    if (!payload) return null;
    const text = writeClipboardPayload(payload, this.storage);
    this.emit(false);
    return { count: payload.rootIds.length, text };
  }

  copyActiveHoleToClipboard(): { holeName: string; text: string } | null {
    const payload = buildHoleClipboardPayload(
      this.course,
      this.activeHoleIndex
    );
    if (!payload) return null;
    const text = writeClipboardPayload(payload, this.storage);
    this.emit(false);
    return { holeName: payload.hole.name, text };
  }

  pasteFromClipboard(
    externalText?: string | null
  ): { kind: 'objects' | 'hole'; count: number; holeIndex?: number } | null {
    const payload = readClipboardPayload(this.storage, externalText);
    if (!payload) return null;

    if (payload.kind === 'hole') {
      let insertedIndex = this.activeHoleIndex;
      this.mutateCourse(
        (course) => {
          const res = pasteHoleIntoCourse(
            course,
            this.activeHoleIndex,
            payload,
            (p) => this.makeUniqueDesignerId(p)
          );
          insertedIndex = res.insertedIndex;
          this.activeHoleIndex = insertedIndex;
          this.selection = null;
          this.multiSelection = [];
          this.activeEditGroupId = null;
        },
        true,
        'clipboard:paste_hole'
      );
      return { kind: 'hole', count: 1, holeIndex: insertedIndex };
    }

    const activeHole = this.getActiveHole();
    const sameHole =
      payload.sourceCourseId === this.course.id &&
      payload.sourceHoleId === activeHole.id;
    let pastedCount = 0;
    this.mutateCourse(
      (_, hole) => {
        const res = pasteObjectsIntoHole(
          hole,
          payload,
          sameHole,
          (p) => this.makeUniqueDesignerId(p)
        );
        pastedCount = res.pastedCount;
        this.multiSelection = res.pastedSelections;
        this.selection =
          res.pastedSelections.length > 0
            ? { ...res.pastedSelections[0] }
            : null;
      },
      true,
      'clipboard:paste_objects'
    );
    if (pastedCount === 0) return null;
    return { kind: 'objects', count: pastedCount };
  }

  private getWholeObjectAnchorId(
    sel: DesignerSelection | null,
    hole?: HoleDefinition | null
  ): string | null {
    if (!sel) return null;
    if (sel.kind === 'tee') return TEE_ANCHOR_ID;
    if (sel.kind === 'hole_elevation') {
      if (sel.subIndex === undefined) return null;
      const node = hole?.elevationNodes?.[sel.subIndex];
      return node ? holeElevationNodeId(node, sel.subIndex) : null;
    }
    if (
      sel.kind === 'cup' ||
      sel.kind === 'group' ||
      sel.kind === 'solid' ||
      sel.kind === 'piece' ||
      sel.kind === 'spline' ||
      sel.kind === 'polygon' ||
      sel.kind === 'bumper' ||
      sel.kind === 'wall_opening' ||
      sel.kind === 'obstacle' ||
      sel.kind === 'prop'
    ) {
      return sel.id;
    }
    return null;
  }

  setSelectedAnchor(parentId: string | null): boolean {
    const holeNow = this.getActiveHole();
    const childId = getAnchorableIdFromSelection(this.selection, holeNow);
    if (!childId) return false;
    const target = parentId && parentId.trim() ? parentId.trim() : null;
    if (target !== null && wouldCreateAnchorCycle(holeNow, childId, target)) {
      return false;
    }
    if ((getObjectAnchorId(holeNow, childId) ?? null) === target) {
      return true;
    }
    let ok = false;
    this.mutateCourse((_, hole) => {
      ok = setObjectAnchorId(hole, childId, target);
    });
    return ok;
  }

  startPickAnchor(): boolean {
    if (this.tool === 'pick_anchor') {
      this.tool = 'select';
      this.emit(false);
      return true;
    }
    const childId = getAnchorableIdFromSelection(
      this.selection,
      this.getActiveHole()
    );
    if (!childId) return false;
    this.tool = 'pick_anchor';
    this.emit(false);
    return true;
  }

  completePickAnchorAt(targetSelection: DesignerSelection | null): boolean {
    const holeNow = this.getActiveHole();
    const childId = getAnchorableIdFromSelection(this.selection, holeNow);
    const targetId = getAnchorableIdFromSelection(targetSelection, holeNow);
    this.tool = 'select';
    if (
      !childId ||
      !targetId ||
      childId === targetId ||
      wouldCreateAnchorCycle(holeNow, childId, targetId)
    ) {
      this.emit(false);
      return false;
    }
    let ok = false;
    this.mutateCourse((_, hole) => {
      ok = setObjectAnchorId(hole, childId, targetId);
    });
    return ok;
  }

  setPlaytesting(playtesting: boolean): void {
    this.playtesting = playtesting;
    this.emit(false);
  }

  setCollaborativeState(active: boolean, lastEditorAlias: string | null = null): void {
    this.collaborativeActive = active;
    if (lastEditorAlias !== null) {
      this.lastEditorAlias = lastEditorAlias;
    }
    this.emit(false);
  }

  loadCourse(course: CourseDefinition, holeIndex = 0): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.dragUndoPending = false;
    this.course = cloneCourse(course);
    if (this.course.holes.length === 0) {
      this.course.holes.push(createStarterHole(0));
    }
    this.activeHoleIndex = Math.max(
      0,
      Math.min(this.course.holes.length - 1, holeIndex)
    );
    this.selection = null;
    this.clearPolygonLineMode();
    this.revision++;
    this.emit(true);
  }

  /**
   * Applies an incoming collaborative edit from a peer in Lobby without echoing.
   */
  applyRemoteCourse(
    course: CourseDefinition,
    holeIndex: number,
    revision: number,
    editorAlias: string
  ): void {
    this.course = cloneCourse(course);
    if (this.course.holes.length === 0) {
      this.course.holes.push(createStarterHole(0));
    }
    this.activeHoleIndex = Math.max(
      0,
      Math.min(this.course.holes.length - 1, holeIndex)
    );
    this.revision = Math.max(this.revision, revision);
    this.collaborativeActive = true;
    this.lastEditorAlias = editorAlias;
    this.breakUndoCoalesce();
    this.recordChange('remote_sync', this.selection, true);
    this.emit(true, true);
  }

  mutateCourse(
    mutator: (course: CourseDefinition, hole: HoleDefinition) => void,
    recordUndo = true,
    changeLabel?: string,
    coalesceKey?: string
  ): void {
    let coalesced = false;
    if (recordUndo) {
      const top = this.undoStack[this.undoStack.length - 1];
      if (
        coalesceKey &&
        !this.dragUndoPending &&
        top?.coalesceKey === coalesceKey
      ) {
        coalesced = true;
        this.redoStack.length = 0;
      } else {
        this.pushUndo(coalesceKey);
        this.dragUndoPending = false;
      }
    }
    const selBefore = this.selection ? { ...this.selection } : null;
    mutator(this.course, this.course.holes[this.activeHoleIndex]);
    this.course.updatedAt = Date.now();
    this.revision++;
    if (recordUndo || this.dragUndoPending) {
      this.finalizeTopUndoAfter();
    }
    const inferredLabel =
      changeLabel ??
      (recordUndo
        ? `${this.tool}:${selBefore?.kind ?? this.selection?.kind ?? 'course'}`
        : `drag:${selBefore?.kind ?? this.selection?.kind ?? this.tool}`);
    if (!coalesced) {
      this.recordChange(inferredLabel, selBefore, false);
    }
    this.emit(true);
  }

  /**
   * Records a single undo checkpoint before starting a continuous viewport drag,
   * and captures a baseline pose for dragged track pieces so magnetic snapping
   * restores cleanly when dragging past nearby sockets without stickiness.
   */
  beginDragUndo(): void {
    this.pushUndo();
    this.dragUndoPending = true;
    this.activePieceDragSnap = null;
    this.activeVertexDragSnap = null;
    if (this.selection?.kind === 'piece') {
      const p = this.getActiveHole().pieces.find(
        (x) => x.id === this.selection!.id
      );
      if (p) {
        this.dragPieceBaseline = {
          id: p.id,
          baseY: p.position[1],
          yawDeg: p.yawDeg,
          entryAngleDeg: p.entryAngleDeg,
          exitAngleDeg: p.exitAngleDeg,
          deltaY: p.deltaY,
          slopeProfile: p.slopeProfile,
        };
      } else {
        this.dragPieceBaseline = null;
      }
    } else {
      this.dragPieceBaseline = null;
    }
  }

  /**
   * Computes the exact attachment point & orientation that clicking at `worldPos`
   * will snap to in the current placement tool (`place_piece`, `place_spline`,
   * `place_bumper`), so the 3D viewport can highlight it before the user clicks.
   */
  previewPlacementSnap(
    worldPos: Vec3Tuple,
    suppressSnap = false
  ): PlacementSnapPreview | null {
    if (!this.socketSnap || suppressSnap) return null;
    const hole = this.getActiveHole();

    if (this.tool === 'place_piece') {
      const isWalkwayHub = this.piecePreset === 'walkway_connector';
      const sy = isWalkwayHub
        ? Number(worldPos[1].toFixed(3))
        : this.resolvePlayablePlacementY(hole, worldPos);
      const match = findNearestSocket(
        hole,
        [worldPos[0], worldPos[2]],
        0.85,
        undefined,
        sy,
        0.75,
        isWalkwayHub ? 'walkway' : 'track'
      );
      if (match) {
        const s = match.socket;
        const yawDeg =
          s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
        const rawP = s.pitchDeg ?? 0;
        let normP = ((rawP % 360) + 360) % 360;
        if (normP > 180) normP -= 360;
        if (Math.abs(normP) < 0.5) normP = 0;
        const pitchDeg = s.name === 'entry' ? -normP : normP;
        return {
          kind: 'socket',
          position: [...s.position],
          yawDeg,
          pitchDeg,
          width: s.width || (isWalkwayHub ? 1.35 : 2.0),
        };
      }
      if (isWalkwayHub) {
        const shapeEdge = findNearestShapeEdgeTarget(
          hole,
          [worldPos[0], worldPos[2]],
          0.75,
          undefined,
          sy
        );
        if (shapeEdge) {
          return {
            kind: 'wall',
            position: [...shapeEdge.position],
            yawDeg: shapeEdge.yawDeg,
            pitchDeg: 0,
            width: 1.35,
          };
        }
      }
      const wall = findNearestWallTarget(
        hole,
        [worldPos[0], worldPos[2]],
        0.6,
        undefined,
        sy
      );
      if (wall) {
        return {
          kind: 'wall',
          position: [...wall.position],
          yawDeg: wall.yawDeg,
          pitchDeg: 0,
          width: isWalkwayHub ? 1.35 : 2.0,
        };
      }
      return null;
    }

    if (this.tool === 'place_spline') {
      const isWalkwayHub = this.splineWalkwayHub;
      const isWalkway = this.splineProfile === 'walkway' || isWalkwayHub;
      const sy =
        isWalkway || this.splineProfile === 'river'
          ? Number(worldPos[1].toFixed(3))
          : this.resolvePlayablePlacementY(hole, worldPos);
      const excludeId =
        !isWalkwayHub &&
        this.selection &&
        (this.selection.kind === 'spline' ||
          this.selection.kind === 'spline_point')
          ? this.selection.id
          : undefined;
      const match = findNearestSocket(
        hole,
        [worldPos[0], worldPos[2]],
        0.85,
        excludeId,
        sy,
        0.75,
        isWalkway ? 'walkway' : 'track'
      );
      if (match) {
        const s = match.socket;
        const yawDeg =
          s.name === 'entry' ? (s.yawDeg + 180) % 360 : s.yawDeg;
        return {
          kind: 'socket',
          position: [...s.position],
          yawDeg,
          pitchDeg: 0,
          width: s.width || (isWalkwayHub ? 1.35 : isWalkway ? 1.15 : 1.85),
        };
      }
      if (isWalkway) {
        const shapeEdge = findNearestShapeEdgeTarget(
          hole,
          [worldPos[0], worldPos[2]],
          0.75,
          excludeId,
          sy
        );
        if (shapeEdge) {
          return {
            kind: 'wall',
            position: [...shapeEdge.position],
            yawDeg: shapeEdge.yawDeg,
            pitchDeg: 0,
            width: isWalkwayHub ? 1.35 : 1.15,
          };
        }
      }
      const wall = findNearestWallTarget(
        hole,
        [worldPos[0], worldPos[2]],
        0.6,
        excludeId,
        sy
      );
      if (wall) {
        return {
          kind: 'wall',
          position: [...wall.position],
          yawDeg: wall.yawDeg,
          pitchDeg: 0,
          width: isWalkwayHub ? 1.35 : isWalkway ? 1.15 : 1.85,
        };
      }
      return null;
    }

    if (
      this.tool === 'place_polygon' &&
      this.polygonDrawMode === 'draw'
    ) {
      const targetSurface = this.getPolygonPresetSurface();
      const resolvedY = this.resolvePolygonPlacementY(hole, worldPos);
      let anchoredPoly = this.polygonInsertAnchor
        ? hole.polygons.find((p) => p.id === this.polygonInsertAnchor!.polyId)
        : null;
      if (anchoredPoly) {
        const surfaceMismatch = anchoredPoly.surface !== targetSurface;
        const farVertically =
          anchoredPoly.vertices.length >= 3 &&
          Math.abs(resolvedY - anchoredPoly.position[1]) > 1.25;
        if (surfaceMismatch || farVertically) anchoredPoly = null;
      }
      if (!anchoredPoly) {
        const preferredPolyId =
          this.selection &&
          (this.selection.kind === 'polygon' ||
            this.selection.kind === 'polygon_vertex' ||
            this.selection.kind === 'polygon_curve')
            ? this.selection.id
            : undefined;
        const edgeHit = findNearestPolygonEdgeAnchor(
          hole,
          [this.snapScalar(worldPos[0]), resolvedY, this.snapScalar(worldPos[2])],
          {
            preferredPolyId,
            includeRough: this.polygonPreset === 'island_lawn',
            targetSurface,
            maxDist: 0.78,
            maxDeltaY: 0.75,
          }
        );
        if (edgeHit) return null;
      }
      const snap = findNearestShapeVertexSnapTarget(
        hole,
        [worldPos[0], resolvedY, worldPos[2]],
        {
          excludePolygonId: anchoredPoly?.id,
          includeBackdrop:
            targetSurface === 'rough' || targetSurface === 'oob',
        }
      );
      if (snap) {
        return {
          kind:
            snap.kind === 'shape_edge' || snap.kind === 'track_edge'
              ? 'wall'
              : 'point',
          position: [...snap.position],
          yawDeg: 0,
          pitchDeg: 0,
          width: 0,
        };
      }
      return null;
    }

    if (
      this.tool === 'place_bumper' &&
      (this.bumperKind === 'line' || this.bumperKind === 'spline')
    ) {
      const snap = findNearestBumperSnapPoint(
        hole,
        [worldPos[0], worldPos[2]],
        0.45
      );
      if (snap) {
        return {
          kind: 'point',
          position: [...snap.position],
          yawDeg: 0,
          pitchDeg: 0,
          width: 0,
        };
      }
    }

    return null;
  }

  /**
   * Returns a highlight descriptor when a dragged track piece is currently
   * magnetically snapped to a socket or wall edge.
   */
  getActiveDragSnapPreview(): PlacementSnapPreview | null {
    if (this.activeVertexDragSnap) {
      return {
        kind:
          this.activeVertexDragSnap.kind === 'shape_edge' ||
          this.activeVertexDragSnap.kind === 'track_edge'
            ? 'wall'
            : 'point',
        position: [...this.activeVertexDragSnap.position],
        yawDeg: 0,
        pitchDeg: 0,
        width: 0,
      };
    }
    const active = this.activePieceDragSnap;
    if (!active) return null;
    const snap = active.snap;
    if (snap.kind === 'socket') {
      const s = snap.match.socket;
      const yawDeg =
        snap.pieceEnd === 'entry'
          ? s.name === 'entry'
            ? (s.yawDeg + 180) % 360
            : s.yawDeg
          : s.name === 'entry'
            ? s.yawDeg
            : (s.yawDeg + 180) % 360;
      const rawP = s.pitchDeg ?? 0;
      let normP = ((rawP % 360) + 360) % 360;
      if (normP > 180) normP -= 360;
      if (Math.abs(normP) < 0.5) normP = 0;
      return {
        kind: 'socket',
        position: [...s.position],
        yawDeg,
        pitchDeg: s.name === 'entry' ? -normP : normP,
        width: s.width || 2.0,
      };
    }
    return {
      kind: 'wall',
      position: [...snap.wall.position],
      yawDeg:
        snap.pieceEnd === 'entry'
          ? snap.wall.yawDeg
          : (snap.wall.yawDeg + 180) % 360,
      pitchDeg: 0,
      width: 2.0,
    };
  }

  /**
   * Finalizes a continuous viewport drag: if a dragged track piece finished snapped
   * to a socket, opens the mated end-cap walls as part of the same drag Undo step.
   */
  endDragUndo(): void {
    const pending = this.activePieceDragSnap;
    this.dragPieceBaseline = null;
    this.activePieceDragSnap = null;
    this.activeVertexDragSnap = null;
    if (pending) {
      this.mutateCourse((_, hole) => {
        const p = hole.pieces.find((x) => x.id === pending.pieceId);
        if (!p) return;
        applyPieceDragSnap(p, pending.snap, hole, true);
        autoAnchorMovedObject(hole, p.id);
      }, false);
    }
    if (this.dragUndoPending) {
      this.dragUndoPending = false;
      const top = this.undoStack[this.undoStack.length - 1];
      if (top) {
        const bNorm = { ...top.before, updatedAt: 0 };
        const aNorm = { ...top.after, updatedAt: 0 };
        if (stableJson(bNorm) === stableJson(aNorm)) {
          this.undoStack.pop();
          this.emit(false);
        }
      }
    }
  }

  undoWithResult(): UndoActionResult {
    const entry = this.undoStack.pop();
    if (!entry) return { ok: false };
    this.dragUndoPending = false;
    this.breakUndoCoalesce();
    const selBefore = this.selection ? { ...this.selection } : null;

    if (this.collaborativeActive) {
      const patched = applyScopedCoursePatch(
        this.course,
        entry.after,
        entry.before
      );
      if (!patched.ok) {
        this.emit(false);
        return { ok: false, conflict: true, message: patched.message };
      }
      this.redoStack.push({
        before: cloneCourse(entry.before),
        after: cloneCourse(entry.after),
      });
      this.course = patched.course;
    } else {
      this.redoStack.push({
        before: cloneCourse(entry.before),
        after: cloneCourse(this.course),
      });
      this.course = cloneCourse(entry.before);
    }

    this.course.updatedAt = Date.now();
    this.activeHoleIndex = Math.max(
      0,
      Math.min(this.course.holes.length - 1, this.activeHoleIndex)
    );
    this.selection = null;
    this.revision++;
    this.recordChange('undo', selBefore, false);
    this.emit(true);
    return { ok: true };
  }

  redoWithResult(): UndoActionResult {
    const entry = this.redoStack.pop();
    if (!entry) return { ok: false };
    this.dragUndoPending = false;
    const selBefore = this.selection ? { ...this.selection } : null;

    if (this.collaborativeActive) {
      const patched = applyScopedCoursePatch(
        this.course,
        entry.before,
        entry.after
      );
      if (!patched.ok) {
        this.emit(false);
        return {
          ok: false,
          conflict: true,
          message: patched.message.replace('Cannot undo:', 'Cannot redo:'),
        };
      }
      this.undoStack.push({
        before: cloneCourse(entry.before),
        after: cloneCourse(entry.after),
      });
      this.course = patched.course;
    } else {
      this.undoStack.push({
        before: cloneCourse(this.course),
        after: cloneCourse(entry.after),
      });
      this.course = cloneCourse(entry.after);
    }

    this.course.updatedAt = Date.now();
    this.activeHoleIndex = Math.max(
      0,
      Math.min(this.course.holes.length - 1, this.activeHoleIndex)
    );
    this.selection = null;
    this.revision++;
    this.recordChange('redo', selBefore, false);
    this.emit(true);
    return { ok: true };
  }

  undo(): boolean {
    return this.undoWithResult().ok;
  }

  redo(): boolean {
    return this.redoWithResult().ok;
  }

  // --- Course & Hole Metadata / Multi-Hole Management ---

  setCourseMeta(partial: {
    name?: string;
    author?: string;
    description?: string;
    theme?: CourseThemeId;
    waterLevel?: number;
    weather?: WeatherEffectKind;
  }): void {
    const metaKeys = Object.keys(partial)
      .filter((k) => partial[k as keyof typeof partial] !== undefined)
      .sort()
      .join(',');
    const coalesceKey = metaKeys ? `courseMeta:${metaKeys}` : undefined;
    this.mutateCourse(
      (course) => {
        if (typeof partial.name === 'string' && partial.name.trim()) {
          course.name = partial.name.trim();
        }
        if (typeof partial.author === 'string') {
          course.author = partial.author.trim();
        }
        if (typeof partial.description === 'string') {
          const trimmed = partial.description.trim();
          if (trimmed) {
            course.description = trimmed;
          } else {
            delete course.description;
          }
        }
        if (partial.theme && COURSE_THEMES[partial.theme]) {
          course.theme = partial.theme;
          course.environment = { ...COURSE_THEMES[partial.theme].env };
        }
        if (
          typeof partial.waterLevel === 'number' &&
          Number.isFinite(partial.waterLevel)
        ) {
          course.environment.waterLevel = partial.waterLevel;
        }
        if (partial.weather === 'none' || partial.weather === 'snow') {
          course.environment.weather = partial.weather;
        }
      },
      true,
      undefined,
      coalesceKey
    );
  }

  setActiveHoleIndex(index: number): void {
    const clamped = Math.max(0, Math.min(this.course.holes.length - 1, index));
    if (clamped === this.activeHoleIndex) return;
    this.activeHoleIndex = clamped;
    this.selection = null;
    this.clearPolygonLineMode();
    this.emit(false);
  }

  setHoleMeta(partial: {
    name?: string;
    par?: number;
    oobMinY?: number;
    gravity?: number | null;
  }): void {
    const holeMetaKeys = Object.keys(partial)
      .filter((k) => partial[k as keyof typeof partial] !== undefined)
      .sort()
      .join(',');
    const coalesceKey = holeMetaKeys
      ? `holeMeta:${this.activeHoleIndex}:${holeMetaKeys}`
      : undefined;
    this.mutateCourse(
      (_, hole) => {
        if (typeof partial.name === 'string' && partial.name.trim()) {
          hole.name = partial.name.trim();
        }
        if (typeof partial.par === 'number' && Number.isFinite(partial.par)) {
          hole.par = Math.max(1, Math.min(7, Math.round(partial.par)));
        }
        if (
          typeof partial.oobMinY === 'number' &&
          Number.isFinite(partial.oobMinY)
        ) {
          hole.oobMinY = partial.oobMinY;
        }
        if (partial.gravity === null) {
          delete hole.gravity;
        } else if (
          typeof partial.gravity === 'number' &&
          Number.isFinite(partial.gravity)
        ) {
          const clamped = Number(
            Math.max(0.5, Math.min(40, partial.gravity)).toFixed(2)
          );
          if (Math.abs(clamped - 9.81) < 0.01) {
            delete hole.gravity;
          } else {
            hole.gravity = clamped;
          }
        }
      },
      true,
      undefined,
      coalesceKey
    );
  }

  setFeaturedHole(index = this.activeHoleIndex): void {
    this.mutateCourse((course) => {
      const clamped = Math.max(0, Math.min(course.holes.length - 1, Math.round(index)));
      course.featuredHoleIndex = clamped;
    });
  }

  setHoleFeaturedView(view: HoleViewpoint | null): void {
    this.mutateCourse(
      (_, hole) => {
        if (!view) {
          delete hole.featuredView;
        } else {
          hole.featuredView = {
            position: [
              Number(view.position[0].toFixed(2)),
              Number(view.position[1].toFixed(2)),
              Number(view.position[2].toFixed(2)),
            ],
            yawDeg: Number(view.yawDeg.toFixed(1)),
            pitchDeg: Number(
              Math.max(-89, Math.min(89, view.pitchDeg)).toFixed(1)
            ),
          };
        }
      },
      true,
      undefined,
      `featuredView:${this.activeHoleIndex}`
    );
  }

  addHole(): void {
    if (this.course.holes.length >= 18) return;
    this.mutateCourse((course) => {
      const next = createStarterHole(course.holes.length);
      course.holes.push(next);
      this.activeHoleIndex = course.holes.length - 1;
      this.selection = null;
    });
  }

  duplicateActiveHole(): void {
    if (this.course.holes.length >= 18) return;
    this.mutateCourse((course, hole) => {
      const copy = JSON.parse(JSON.stringify(hole)) as HoleDefinition;
      copy.id = `h${course.holes.length + 1}-${Math.random().toString(36).slice(2, 6)}`;
      copy.name = `${hole.name} Copy`;
      course.holes.splice(this.activeHoleIndex + 1, 0, copy);
      this.activeHoleIndex = this.activeHoleIndex + 1;
      this.selection = null;
    });
  }

  deleteActiveHole(): boolean {
    if (this.course.holes.length <= 1) return false;
    this.mutateCourse((course) => {
      const removed = this.activeHoleIndex;
      const prevFeat = resolveFeaturedHoleIndex(course);
      course.holes.splice(removed, 1);
      if (course.featuredHoleIndex !== undefined) {
        if (prevFeat === removed) {
          course.featuredHoleIndex = Math.max(
            0,
            Math.min(course.holes.length - 1, removed)
          );
        } else if (prevFeat > removed) {
          course.featuredHoleIndex = prevFeat - 1;
        }
      }
      this.activeHoleIndex = Math.max(
        0,
        Math.min(course.holes.length - 1, removed)
      );
      this.selection = null;
    });
    return true;
  }

  moveActiveHole(delta: -1 | 1): boolean {
    const target = this.activeHoleIndex + delta;
    if (target < 0 || target >= this.course.holes.length) return false;
    this.mutateCourse((course) => {
      const from = this.activeHoleIndex;
      const prevFeat = course.featuredHoleIndex;
      const [moved] = course.holes.splice(from, 1);
      course.holes.splice(target, 0, moved);
      if (prevFeat !== undefined) {
        if (prevFeat === from) {
          course.featuredHoleIndex = target;
        } else if (prevFeat === target) {
          course.featuredHoleIndex = from;
        }
      }
      this.activeHoleIndex = target;
    });
    return true;
  }

  // --- Authoring Actions (Modular, Spline, Polygon, Sculpt, Obstacles, Props) ---

  /**
   * When placing a solid playable fairway green, Track piece, or spline directly onto
   * a `rough` island lawn (e.g. y = -0.06) or elevated cliff mesa (e.g. y = 2.34),
   * lifts it +6 cm cleanly above the rough terrain so it never z-clips with the ground!
   */
  private resolvePlayablePlacementY(
    hole: HoleDefinition,
    worldPos: Vec3Tuple
  ): number {
    const [wx, wy, wz] = worldPos;
    for (const poly of hole.polygons) {
      if (poly.surface !== 'rough' && poly.surface !== 'oob') continue;
      if (Math.abs(wy - poly.position[1]) > 0.04) continue;
      const sampled = samplePolygonPerimeter(poly);
      if (sampled.length < 3) continue;
      if (pointInPolygon2D(wx - poly.position[0], wz - poly.position[2], sampled)) {
        return Number((wy + 0.06).toFixed(3));
      }
    }
    return Number(wy.toFixed(3));
  }

  placeModularPieceAt(
    worldPos: Vec3Tuple,
    yawDeg = 0,
    suppressSnap = false,
    presetOverride?: PiecePresetId
  ): string {
    let createdId = '';
    const presetToPlace = presetOverride ?? this.piecePreset;
    this.mutateCourse((_, hole) => {
      const isWalkwayHub = presetToPlace === 'walkway_connector';
      const sx = this.snapScalar(worldPos[0]);
      const sz = this.snapScalar(worldPos[2]);
      const sy = isWalkwayHub
        ? Number(worldPos[1].toFixed(3))
        : this.resolvePlayablePlacementY(hole, worldPos);
      const piece = createPieceFromPreset(
        presetToPlace,
        [sx, sy, sz],
        yawDeg
      );

      let snappedOwnerId: string | undefined;
      if (this.socketSnap && !suppressSnap) {
        const match = findNearestSocket(
          hole,
          [worldPos[0], worldPos[2]],
          0.85,
          undefined,
          sy,
          0.75,
          isWalkwayHub ? 'walkway' : 'track'
        );
        if (match) {
          snapPieceToSocket(piece, match, hole);
          snappedOwnerId = match.pieceId;
        } else if (isWalkwayHub) {
          const shapeEdge = findNearestShapeEdgeTarget(
            hole,
            [worldPos[0], worldPos[2]],
            0.75,
            undefined,
            sy
          );
          if (shapeEdge) {
            snapPieceToWall(piece, shapeEdge);
            snappedOwnerId = shapeEdge.ownerId;
          } else {
            const wall = findNearestWallTarget(
              hole,
              [worldPos[0], worldPos[2]],
              0.6,
              undefined,
              sy
            );
            if (wall) {
              snapPieceToWall(piece, wall);
              snappedOwnerId = wall.ownerId;
            }
          }
        } else {
          const wall = findNearestWallTarget(
            hole,
            [worldPos[0], worldPos[2]],
            0.6,
            undefined,
            sy
          );
          if (wall) {
            snapPieceToWall(piece, wall);
            snappedOwnerId = wall.ownerId;
          }
        }
      }

      if (!suppressSnap) {
        const autoParent = findBestAutoAnchor(hole, 'track', piece.position, {
          excludeId: piece.id,
          snappedOwnerId,
        });
        if (autoParent) piece.anchorId = autoParent;
      }

      hole.pieces.push(piece);
      createdId = piece.id;
      this.selection = { kind: 'piece', id: piece.id };
    });
    return createdId;
  }

  placeOrExtendSplineAt(
    worldPos: Vec3Tuple,
    suppressSnap = false
  ): string {
    if (this.splineWalkwayHub) {
      return this.placeModularPieceAt(
        worldPos,
        0,
        suppressSnap,
        'walkway_connector'
      );
    }
    let splineId = '';
    this.mutateCourse((_, hole) => {
      const pt: Vec3Tuple = [
        this.snapScalar(worldPos[0]),
        this.splineProfile === 'walkway' || this.splineProfile === 'river'
          ? Number(worldPos[1].toFixed(3))
          : this.resolvePlayablePlacementY(hole, worldPos),
        this.snapScalar(worldPos[2]),
      ];
      // If a spline is currently selected, append a new control point onto it!
      if (
        this.selection &&
        (this.selection.kind === 'spline' ||
          this.selection.kind === 'spline_point')
      ) {
        const sp = hole.splines.find((s) => s.id === this.selection!.id);
        if (sp) {
          const isWalkwaySp = sp.profile === 'walkway';
          const idx = appendSplineControlPoint(sp, pt);
          if (this.socketSnap && !suppressSnap) {
            const match = findNearestSocket(
              hole,
              [worldPos[0], worldPos[2]],
              0.85,
              sp.id,
              pt[1],
              0.75,
              isWalkwaySp ? 'walkway' : 'track'
            );
            if (match) {
              snapSplinePointToSocket(sp, idx, match, hole);
            } else if (isWalkwaySp) {
              const shapeEdge = findNearestShapeEdgeTarget(
                hole,
                [worldPos[0], worldPos[2]],
                0.75,
                sp.id,
                pt[1]
              );
              if (shapeEdge) {
                snapSplinePointToWall(sp, idx, shapeEdge);
              } else {
                const wall = findNearestWallTarget(
                  hole,
                  [worldPos[0], worldPos[2]],
                  0.6,
                  sp.id,
                  pt[1]
                );
                if (wall) {
                  snapSplinePointToWall(sp, idx, wall);
                }
              }
            } else {
              const wall = findNearestWallTarget(
                hole,
                [worldPos[0], worldPos[2]],
                0.6,
                sp.id,
                pt[1]
              );
              if (wall) {
                snapSplinePointToWall(sp, idx, wall);
              }
            }
          }
          splineId = sp.id;
          this.selection = { kind: 'spline_point', id: sp.id, subIndex: idx };
          return;
        }
      }

      const created = createSplineAt(pt, this.splineProfile, {
        entryHole: this.splineEntryHole,
        lavaRiver: this.splineLavaRiver,
      });
      let snappedOwnerId: string | undefined;
      if (
        this.socketSnap &&
        !suppressSnap &&
        !this.splineEntryHole &&
        this.splineProfile !== 'river'
      ) {
        const isWalkway = this.splineProfile === 'walkway';
        const match = findNearestSocket(
          hole,
          [worldPos[0], worldPos[2]],
          0.85,
          undefined,
          pt[1],
          0.75,
          isWalkway ? 'walkway' : 'track'
        );
        if (match) {
          snapSplineStartToSocket(created, match, hole);
          snappedOwnerId = match.pieceId;
        } else if (isWalkway) {
          const shapeEdge = findNearestShapeEdgeTarget(
            hole,
            [worldPos[0], worldPos[2]],
            0.75,
            undefined,
            pt[1]
          );
          if (shapeEdge) {
            snapSplineStartToWall(created, shapeEdge);
            snappedOwnerId = shapeEdge.ownerId;
          } else {
            const wall = findNearestWallTarget(
              hole,
              [worldPos[0], worldPos[2]],
              0.6,
              undefined,
              pt[1]
            );
            if (wall) {
              snapSplineStartToWall(created, wall);
              snappedOwnerId = wall.ownerId;
            }
          }
        } else {
          const wall = findNearestWallTarget(
            hole,
            [worldPos[0], worldPos[2]],
            0.6,
            undefined,
            pt[1]
          );
          if (wall) {
            snapSplineStartToWall(created, wall);
            snappedOwnerId = wall.ownerId;
          }
        }
      }
      if (!suppressSnap) {
        const anchorPos = created.points[0]?.position ?? pt;
        const autoParent = findBestAutoAnchor(hole, 'spline', anchorPos, {
          excludeId: created.id,
          snappedOwnerId,
        });
        if (autoParent) created.anchorId = autoParent;
      }
      hole.splines.push(created);
      splineId = created.id;
      this.selection = {
        kind: 'spline_point',
        id: created.id,
        subIndex: created.points.length - 1,
      };
    });
    return splineId;
  }

  placeOrExtendBumperAt(worldPos: Vec3Tuple, suppressSnap = false): string {
    // Two-point perimeter wall editing on existing course pieces:
    // Click 1 sets Point A on a course piece wall; Click 2 removes or restores the wall span!
    if (this.bumperKind === 'remove_span' || this.bumperKind === 'add_span') {
      const hole = this.getActiveHole();
      const snapped = snapPointToHoleWallEdge(
        hole,
        worldPos,
        this.pendingWallPointA?.ownerId,
        1.15
      );
      const pt: Vec3Tuple = snapped
        ? [...snapped.position]
        : [
            this.snapScalar(worldPos[0]),
            Number(worldPos[1].toFixed(3)),
            this.snapScalar(worldPos[2]),
          ];
      const ownerId = snapped?.ownerId || this.pendingWallPointA?.ownerId;

      if (!this.pendingWallPointA) {
        this.pendingWallPointA = {
          position: pt,
          ...(ownerId ? { ownerId } : {}),
        };
        this.emit(false);
        return '';
      }

      const pointA = this.pendingWallPointA.position;
      const resolvedOwner =
        snapped?.ownerId &&
        (!this.pendingWallPointA.ownerId ||
          snapped.ownerId === this.pendingWallPointA.ownerId)
          ? snapped.ownerId
          : this.pendingWallPointA.ownerId;
      this.pendingWallPointA = null;

      if (Math.hypot(pt[0] - pointA[0], pt[2] - pointA[2]) < 0.08) {
        this.emit(false);
        return '';
      }

      let resultId = '';
      if (this.bumperKind === 'remove_span') {
        this.mutateCourse((_, activeHole) => {
          if (!activeHole.wallOpenings) {
            activeHole.wallOpenings = [];
          }
          const opening = createWallOpeningBetweenPoints(
            pointA,
            pt,
            resolvedOwner
          );
          if (resolvedOwner) {
            opening.anchorId = resolvedOwner;
          }
          activeHole.wallOpenings.push(opening);
          resultId = opening.id;
          this.selection = { kind: 'wall_opening', id: opening.id };
        });
      } else {
        this.mutateCourse((_, activeHole) => {
          const res = restoreWallBetweenPoints(
            activeHole,
            pointA,
            pt,
            resolvedOwner,
            snapped?.material === 'stone' ? 'stone' : 'wood_bumper'
          );
          resultId = res.id ?? '';
          if (res.action === 'added_bumper' && res.id) {
            this.selection = { kind: 'bumper', id: res.id };
          } else {
            this.selection = null;
          }
        });
      }
      return resultId;
    }

    let bumperId = '';
    this.mutateCourse((_, hole) => {
      if (!hole.bumpers) {
        hole.bumpers = [];
      }
      let pt: Vec3Tuple = [
        this.snapScalar(worldPos[0]),
        Number(Math.max(0, worldPos[1]).toFixed(3)),
        this.snapScalar(worldPos[2]),
      ];

      // Auto-join snap onto existing bumper endpoints when socketSnap is enabled
      const snapMatch = this.socketSnap
        ? findNearestBumperSnapPoint(hole, [worldPos[0], worldPos[2]], 0.55)
        : null;
      if (snapMatch) {
        pt = [...snapMatch.position];
      }

      if (
        this.selection &&
        (this.selection.kind === 'bumper' ||
          this.selection.kind === 'bumper_point')
      ) {
        const bm = hole.bumpers.find((b) => b.id === this.selection!.id);
        if (bm) {
          // Clicking back onto our own start point closes the wall into a seamless loop!
          if (
            snapMatch &&
            snapMatch.bumperId === bm.id &&
            snapMatch.pointIndex === 0 &&
            bm.points.length >= 3
          ) {
            bm.closed = true;
            bumperId = bm.id;
            this.selection = { kind: 'bumper', id: bm.id };
            return;
          }
          const idx = appendBumperPoint(bm, pt);
          bumperId = bm.id;
          this.selection = { kind: 'bumper_point', id: bm.id, subIndex: idx };
          return;
        }
      }

      const created = createBumperPathAt(
        this.bumperKind === 'spline' ? 'spline' : 'line',
        pt
      );
      if (!suppressSnap) {
        const autoParent = findBestAutoAnchor(hole, 'bumper', pt, {
          excludeId: created.id,
        });
        if (autoParent) created.anchorId = autoParent;
      }
      hole.bumpers.push(created);
      bumperId = created.id;
      this.selection = {
        kind: 'bumper_point',
        id: created.id,
        subIndex: created.points.length - 1,
      };
    });
    return bumperId;
  }

  private getPolygonPresetSurface(): SurfaceMaterialId {
    return this.polygonPreset === 'dirt_path'
      ? 'dirt'
      : this.polygonPreset === 'sand_overlay'
        ? 'sand'
        : this.polygonPreset === 'ice_overlay' ||
            this.polygonPreset === 'frozen_pond'
          ? 'ice'
          : this.polygonPreset === 'lava_pond'
            ? 'lava'
            : this.polygonPreset === 'pond'
              ? 'water'
              : this.polygonPreset === 'boost_overlay'
                ? 'boost'
                : this.polygonPreset === 'island_lawn' ||
                    this.polygonPreset === 'cliff_mesa'
                  ? 'rough'
                  : 'fairway';
  }

  private resolvePolygonPlacementY(
    hole: HoleDefinition,
    worldPos: Vec3Tuple
  ): number {
    return this.polygonPreset === 'fairway_green'
      ? this.resolvePlayablePlacementY(hole, worldPos)
      : Number(worldPos[1].toFixed(3));
  }

  placePolygonAt(worldPos: Vec3Tuple, suppressSnap = false): string {
    const holeForY = this.getActiveHole();
    const resolvedY = this.resolvePolygonPlacementY(holeForY, worldPos);
    let pt: Vec3Tuple = [
      this.snapScalar(worldPos[0]),
      resolvedY,
      this.snapScalar(worldPos[2]),
    ];
    const isFlushPreset =
      this.polygonPreset === 'dirt_path' ||
      this.polygonPreset === 'sand_overlay' ||
      this.polygonPreset === 'ice_overlay' ||
      this.polygonPreset === 'boost_overlay';
    const autoCategory = isFlushPreset
      ? ('flush_overlay' as const)
      : this.polygonPreset === 'fairway_green'
        ? ('fairway_polygon' as const)
        : null;

    // In Draw mode (default):
    // 1. If we don't have an active insertion anchor yet, clicking near any wall of an
    //    existing shape picks the exact vertex & wall side to start inserting after!
    // 2. Once anchored, every click inserts a new point starting right after that anchor
    //    along the chosen side (snapping tightly to nearby shape vertices/edges & track edges).
    // 3. Clicking open space (away from existing polygon walls) starts a fresh drawn shape!
    if (this.polygonDrawMode === 'draw') {
      const holeNow = this.getActiveHole();
      const targetSurface = this.getPolygonPresetSurface();
      const includeBackdrop =
        targetSurface === 'rough' || targetSurface === 'oob';
      let anchoredPoly = this.polygonInsertAnchor
        ? holeNow.polygons.find(
            (p) => p.id === this.polygonInsertAnchor!.polyId
          )
        : null;

      // Release stale draw anchor if switching surface types or clicking on a different
      // vertical deck once the previous shape already has >= 3 vertices!
      if (anchoredPoly) {
        const surfaceMismatch = anchoredPoly.surface !== targetSurface;
        const farVertically =
          anchoredPoly.vertices.length >= 3 &&
          Math.abs(pt[1] - anchoredPoly.position[1]) > 1.25;
        if (surfaceMismatch || farVertically) {
          anchoredPoly = null;
          this.polygonInsertAnchor = null;
        }
      }

      if (!anchoredPoly) {
        this.polygonInsertAnchor = null;
        const preferredPolyId =
          this.selection &&
          (this.selection.kind === 'polygon' ||
            this.selection.kind === 'polygon_vertex' ||
            this.selection.kind === 'polygon_curve')
            ? this.selection.id
            : undefined;
        const edgeHit = findNearestPolygonEdgeAnchor(holeNow, pt, {
          preferredPolyId,
          includeRough: this.polygonPreset === 'island_lawn',
          targetSurface,
          maxDist: 0.78,
          maxDeltaY: 0.75,
        });
        if (edgeHit) {
          this.polygonInsertAnchor = {
            polyId: edgeHit.polyId,
            edgeIndex: edgeHit.edgeIndex,
            direction: edgeHit.direction,
          };
          this.selection = {
            kind: 'polygon_vertex',
            id: edgeHit.polyId,
            subIndex: edgeHit.anchorVertexIndex,
          };
          this.emit(false);
          return edgeHit.polyId;
        }
      }

      const externalSnap =
        this.socketSnap && !suppressSnap
          ? findNearestShapeVertexSnapTarget(
              holeNow,
              [worldPos[0], resolvedY, worldPos[2]],
              {
                excludePolygonId: anchoredPoly?.id,
                includeBackdrop,
              }
            )
          : null;
      if (externalSnap) {
        pt = [...externalSnap.position];
      }

      let polyId = '';
      this.mutateCourse((_, hole) => {
        const activeAnchor = this.polygonInsertAnchor;
        if (activeAnchor) {
          const existing = hole.polygons.find(
            (p) => p.id === activeAnchor.polyId
          );
          if (existing) {
            const res = appendPolygonVertex(existing, pt, {
              curved: this.polygonCurveEdge,
              selfSnapRadius:
                this.socketSnap && !suppressSnap && !externalSnap ? 0.55 : 0,
              anchor: activeAnchor,
            });
            polyId = existing.id;
            this.polygonInsertAnchor = res.nextAnchor;
            this.selection = {
              kind: 'polygon_vertex',
              id: existing.id,
              subIndex: res.index,
            };
            return;
          }
        }

        const started = createDrawnPolygonStart(this.polygonPreset, pt);
        if (!suppressSnap && autoCategory) {
          const autoParent = findBestAutoAnchor(hole, autoCategory, pt, {
            excludeId: started.id,
          });
          if (autoParent) started.anchorId = autoParent;
        }
        hole.polygons.push(started);
        polyId = started.id;
        this.polygonInsertAnchor = {
          polyId: started.id,
          edgeIndex: 0,
          direction: 'forward',
        };
        this.selection = {
          kind: 'polygon_vertex',
          id: started.id,
          subIndex: 0,
        };
      });
      return polyId;
    }

    let polyId = '';
    this.mutateCourse((_, hole) => {
      const poly = createPolygonAt(this.polygonPreset, pt);
      if (!suppressSnap && autoCategory) {
        const autoParent = findBestAutoAnchor(hole, autoCategory, pt, {
          excludeId: poly.id,
        });
        if (autoParent) poly.anchorId = autoParent;
      }
      hole.polygons.push(poly);
      polyId = poly.id;
      this.selection = { kind: 'polygon', id: poly.id };
    });
    return polyId;
  }

  sculptElevationAt(worldPos: Vec3Tuple, suppressSnap = false): boolean {
    let sculpted = false;
    this.mutateCourse((_, hole) => {
      // Sculpt ANY existing piece, spline, or polygon in-place via hole-wide
      // elevation nodes — never forces creating a new polygon!
      const sx = this.snapScalar(worldPos[0]);
      const sz = this.snapScalar(worldPos[2]);
      const sy = Number(worldPos[1].toFixed(3));
      const nodeIdx = addElevationNodeToHole(
        hole,
        sx,
        sz,
        this.sculptDeltaY,
        this.sculptRadius,
        'smoothstep',
        this.sculptAffectGreen,
        this.sculptAffectIsland,
        sy
      );
      const node = hole.elevationNodes?.[nodeIdx];
      if (node && !suppressSnap) {
        const nid = holeElevationNodeId(node, nodeIdx);
        const autoParent = findBestAutoAnchor(
          hole,
          'sculpt',
          [sx, sy, sz],
          { excludeId: nid }
        );
        if (autoParent) {
          node.anchorId = autoParent;
        }
      }
      this.selection = {
        kind: 'hole_elevation',
        id: 'hole',
        subIndex: nodeIdx,
      };
      sculpted = true;
    });
    return sculpted;
  }

  /**
   * Snaps X/Z to the placement grid and projects Y back onto the clicked
   * surface's tangent plane so objects placed on sloped fairways sit flush
   * instead of floating above or sinking below the slope.
   */
  private snapXZOnSurface(
    worldPos: Vec3Tuple,
    suppressSnap: boolean,
    surfaceNormal?: Vec3Tuple
  ): Vec3Tuple {
    const px = suppressSnap
      ? Number(worldPos[0].toFixed(3))
      : this.snapScalar(worldPos[0]);
    const pz = suppressSnap
      ? Number(worldPos[2].toFixed(3))
      : this.snapScalar(worldPos[2]);
    let py = worldPos[1];
    if (!suppressSnap && surfaceNormal && surfaceNormal[1] > 0.35) {
      const dx = px - worldPos[0];
      const dz = pz - worldPos[2];
      py =
        worldPos[1] -
        (dx * surfaceNormal[0] + dz * surfaceNormal[2]) / surfaceNormal[1];
    }
    return [px, Number(py.toFixed(3)), pz];
  }

  placeObstacleAt(
    worldPos: Vec3Tuple,
    yawDeg = 0,
    suppressSnap = false,
    surfaceNormal?: Vec3Tuple
  ): string {
    let obsId = '';
    this.mutateCourse((_, hole) => {
      const obs = createObstacleAt(
        this.obstacleKind,
        this.snapXZOnSurface(worldPos, suppressSnap, surfaceNormal),
        yawDeg
      );
      if (surfaceNormal && !suppressSnap) {
        const tilt = surfaceNormalToPitchRollDeg(surfaceNormal, obs.yawDeg);
        if (Math.abs(tilt.pitchDeg) >= 0.2) obs.pitchDeg = tilt.pitchDeg;
        if (Math.abs(tilt.rollDeg) >= 0.2) obs.rollDeg = tilt.rollDeg;
      }
      if (!suppressSnap) {
        const autoParent = findBestAutoAnchor(hole, 'obstacle', obs.position, {
          excludeId: obs.id,
        });
        if (autoParent) obs.anchorId = autoParent;
      }
      hole.obstacles.push(obs);
      obsId = obs.id;
      this.selection = { kind: 'obstacle', id: obs.id };
    });
    return obsId;
  }

  placePropAt(
    worldPos: Vec3Tuple,
    yawDeg = 0,
    suppressSnap = false,
    surfaceNormal?: Vec3Tuple
  ): string {
    let propId = '';
    this.mutateCourse((_, hole) => {
      const [px, snappedY, pz] = this.snapXZOnSurface(
        worldPos,
        suppressSnap,
        surfaceNormal
      );
      const propY =
        snappedY > -0.03 ? snappedY : Number(Math.min(snappedY, -0.06).toFixed(3));
      const prop = createPropAt(this.propKind, [px, propY, pz], yawDeg);
      const conformPropToGround =
        this.propKind === 'boulder' ||
        this.propKind === 'wooden_fence' ||
        this.propKind === 'bench' ||
        this.propKind === 'flower_cluster' ||
        this.propKind === 'mesa_pillar' ||
        this.propKind === 'island_cliff';
      if (surfaceNormal && !suppressSnap && conformPropToGround) {
        const tilt = surfaceNormalToPitchRollDeg(surfaceNormal, prop.yawDeg ?? 0);
        if (Math.abs(tilt.pitchDeg) >= 0.2) prop.pitchDeg = tilt.pitchDeg;
        if (Math.abs(tilt.rollDeg) >= 0.2) prop.rollDeg = tilt.rollDeg;
      }
      if (!suppressSnap) {
        const autoParent = findBestAutoAnchor(hole, 'prop', prop.position, {
          excludeId: prop.id,
        });
        if (autoParent) prop.anchorId = autoParent;
      }
      hole.props.push(prop);
      propId = prop.id;
      this.selection = { kind: 'prop', id: prop.id };
      this.multiSelection = [{ kind: 'prop', id: prop.id }];
    });
    return propId;
  }

  placeSolidAt(
    worldPos: Vec3Tuple,
    yawDeg = 0,
    suppressSnap = false,
    surfaceNormal?: Vec3Tuple
  ): string {
    let solidId = '';
    this.mutateCourse(
      (_, hole) => {
        const shapeSpec =
          SOLID_SHAPE_CATALOG.find((s) => s.id === this.solidShape) ??
          SOLID_SHAPE_CATALOG[0];
        const presetSpec =
          SOLID_MATERIAL_PRESETS[this.solidPreset] ??
          SOLID_MATERIAL_PRESETS.wood_bumper;
        const pos = this.snapXZOnSurface(worldPos, suppressSnap, surfaceNormal);
        const tilt =
          surfaceNormal && !suppressSnap
            ? surfaceNormalToPitchRollDeg(surfaceNormal, yawDeg)
            : { pitchDeg: 0, rollDeg: 0 };
        const solid: SolidPrimitive = {
          id: this.makeUniqueDesignerId(`sol-${this.solidShape}`),
          shape: this.solidShape,
          position: pos,
          yawDeg: Number(yawDeg.toFixed(1)),
          pitchDeg: tilt.pitchDeg,
          rollDeg: tilt.rollDeg,
          scale: [...shapeSpec.defaultScale],
          ...(this.solidShape === 'arch'
            ? { radius: 0.9, thickness: 0.3, archHeight: 0.5 }
            : this.solidShape === 'torus'
              ? { radius: 0.7, thickness: 0.32 }
              : {}),
          color: this.solidColor || presetSpec.color,
          materialPreset: this.solidPreset,
          restitution: presetSpec.restitution,
          friction: presetSpec.friction,
          playable: presetSpec.playable,
        };
        if (!hole.solids) hole.solids = [];
        hole.solids.push(solid);
        solidId = solid.id;
        this.selection = { kind: 'solid', id: solid.id };
        this.multiSelection = [{ kind: 'solid', id: solid.id }];
      },
      true,
      `place_solid:${this.solidShape}`
    );
    return solidId;
  }

  moveTeeTo(worldPos: Vec3Tuple): void {
    this.mutateCourse((_, hole) => {
      const beforeFrame = captureAnchorFrame(hole, TEE_ANCHOR_ID);
      hole.tee.position = [
        this.snapScalar(worldPos[0]),
        Number(worldPos[1].toFixed(3)),
        this.snapScalar(worldPos[2]),
      ];
      if (beforeFrame) {
        propagateAnchorDelta(hole, TEE_ANCHOR_ID, beforeFrame);
      }
      autoAnchorMovedObject(hole, TEE_ANCHOR_ID);
      this.selection = { kind: 'tee', id: 'tee' };
    });
  }

  moveCupTo(worldPos: Vec3Tuple): void {
    this.mutateCourse((_, hole) => {
      const targetPos: Vec3Tuple = [
        this.snapScalar(worldPos[0]),
        Number(worldPos[1].toFixed(3)),
        this.snapScalar(worldPos[2]),
      ];
      if (hole.cups.length === 0) {
        const id = `${hole.id}-cup`;
        const autoParent = findBestAutoAnchor(hole, 'cup', targetPos, {
          excludeId: id,
        });
        hole.cups.push({
          id,
          position: targetPos,
          flagColor: '#ef4444',
          ...(autoParent ? { anchorId: autoParent } : {}),
        });
      } else {
        const cup = hole.cups[0];
        const beforeFrame = captureAnchorFrame(hole, cup.id);
        cup.position = targetPos;
        if (beforeFrame) {
          propagateAnchorDelta(hole, cup.id, beforeFrame);
        }
        autoAnchorMovedObject(hole, cup.id);
      }
      this.selection = { kind: 'cup', id: hole.cups[0].id };
    });
  }

  moveSelectedTo(
    worldPos: Vec3Tuple,
    recordUndo = true,
    suppressSnap = false
  ): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    if (
      this.multiSelection.length <= 1 &&
      isSelectionLocked(this.getActiveHole(), sel)
    ) {
      return false;
    }
    const sx = suppressSnap
      ? Number(worldPos[0].toFixed(3))
      : this.snapScalar(worldPos[0]);
    const sz = suppressSnap
      ? Number(worldPos[2].toFixed(3))
      : this.snapScalar(worldPos[2]);
    let moved = false;

    this.mutateCourse((_, hole) => {
      const anchorOwnerId = this.getWholeObjectAnchorId(sel, hole);
      const beforeFrame = anchorOwnerId
        ? captureAnchorFrame(hole, anchorOwnerId)
        : null;
      if (
        this.multiSelection.length > 1 &&
        this.multiSelection.every((ms) => isSubPointSelection(ms))
      ) {
        const primaryPos = getSubPointWorldPosition(hole, sel);
        if (primaryPos) {
          const dx = sx - primaryPos[0];
          const dz = sz - primaryPos[2];
          for (const ms of this.multiSelection) {
            if (translateSubPointBy(hole, ms, dx, 0, dz)) {
              moved = true;
            }
          }
        }
      } else if (this.multiSelection.length > 1) {
        const primaryId = getGroupableIdFromSelection(sel);
        const primaryPos = primaryId
          ? getEntityWorldAnchor(hole, primaryId)
          : null;
        if (primaryPos) {
          const dx = sx - primaryPos[0];
          const dz = sz - primaryPos[2];
          const entityIds = new Set<string>();
          const groupIds = new Set<string>();
          for (const ms of this.multiSelection) {
            if (isSelectionLocked(hole, ms)) continue;
            const id = getGroupableIdFromSelection(ms);
            if (!id) continue;
            if (hole.groups?.some((g) => g.id === id)) {
              groupIds.add(id);
              const desc = collectGroupDescendantIds(hole, id);
              for (const e of desc.entityIds) entityIds.add(e);
              for (const cg of desc.childGroupIds) groupIds.add(cg);
            } else {
              entityIds.add(id);
            }
          }
          if (entityIds.size > 0 || groupIds.size > 0) {
            translateEntityIds(hole, entityIds, groupIds, dx, 0, dz);
            moved = true;
          }
        }
      } else if (sel.kind === 'group') {
        const grp = hole.groups?.find((g) => g.id === sel.id);
        if (grp) {
          const anchor = getEntityHandlePosition(grp.position, grp.motion);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          translateGroup(hole, grp, dx, 0, dz);
          moved = true;
        }
      } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
        const owner = findMotionOwnerInHole(hole, sel.id);
        if (owner) {
          if (sel.subIndex === 0) {
            const dx = sx - owner.basePose.position[0];
            const dz = sz - owner.basePose.position[2];
            moved = this.moveMotionOwnerBasePose(hole, owner.id, dx, 0, dz);
          } else {
            const kf = owner.getMotion()?.keyframes[sel.subIndex - 1];
            if (kf) {
              kf.position[0] = sx;
              kf.position[2] = sz;
              moved = true;
            }
          }
        }
      } else if (sel.kind === 'solid') {
        const solid = hole.solids?.find((s) => s.id === sel.id);
        if (solid) {
          const anchor = getEntityHandlePosition(solid.position, solid.motion);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          solid.position[0] = Number((solid.position[0] + dx).toFixed(3));
          solid.position[2] = Number((solid.position[2] + dz).toFixed(3));
          translateMotionPath(solid.motion, dx, 0, dz);
          moved = true;
        }
      } else if (sel.kind === 'tee') {
        hole.tee.position = [sx, Number(worldPos[1].toFixed(3)), sz];
        moved = true;
      } else if (sel.kind === 'cup') {
        const cup = hole.cups.find((c) => c.id === sel.id) ?? hole.cups[0];
        if (cup) {
          cup.position = [sx, Number(worldPos[1].toFixed(3)), sz];
          moved = true;
        }
      } else if (sel.kind === 'piece') {
        const p = hole.pieces.find((x) => x.id === sel.id);
        if (p) {
          const base =
            this.dragPieceBaseline && this.dragPieceBaseline.id === p.id
              ? this.dragPieceBaseline
              : null;
          const baseY = base ? base.baseY : p.position[1];
          // Restore pre-snap baseline pose before evaluating free position or magnetic snap
          if (base) {
            p.position[1] = base.baseY;
            p.yawDeg = base.yawDeg;
            if (base.entryAngleDeg !== undefined) {
              p.entryAngleDeg = base.entryAngleDeg;
            } else {
              delete p.entryAngleDeg;
            }
            if (base.exitAngleDeg !== undefined) {
              p.exitAngleDeg = base.exitAngleDeg;
            } else {
              delete p.exitAngleDeg;
            }
            if (base.deltaY !== undefined) {
              p.deltaY = base.deltaY;
            } else {
              delete p.deltaY;
            }
            if (base.slopeProfile !== undefined) {
              p.slopeProfile = base.slopeProfile;
            } else {
              delete p.slopeProfile;
            }
          }

          let snapHit: PieceDragSnapResult | null = null;
          if (this.socketSnap && !suppressSnap) {
            // Never snap a dragged piece onto itself or onto any of its anchored descendants
            const excludeIds = new Set<string>([p.id]);
            const queue: string[] = [p.id];
            while (queue.length > 0) {
              const cur = queue.shift()!;
              for (const child of hole.pieces) {
                if (child.anchorId === cur && !excludeIds.has(child.id)) {
                  excludeIds.add(child.id);
                  queue.push(child.id);
                }
              }
              for (const child of hole.splines) {
                if (child.anchorId === cur && !excludeIds.has(child.id)) {
                  excludeIds.add(child.id);
                  queue.push(child.id);
                }
              }
              for (const child of hole.polygons) {
                if (child.anchorId === cur && !excludeIds.has(child.id)) {
                  excludeIds.add(child.id);
                  queue.push(child.id);
                }
              }
            }
            const probe: typeof p = {
              ...p,
              position: [worldPos[0], baseY, worldPos[2]],
            };
            snapHit = findBestDragSnapForPiece(hole, probe, excludeIds);
          }

          if (snapHit) {
            applyPieceDragSnap(p, snapHit, hole, recordUndo);
            this.activePieceDragSnap = !recordUndo
              ? { pieceId: p.id, snap: snapHit }
              : null;
          } else {
            const anchor = getEntityHandlePosition(p.position, p.motion);
            const dx = sx - anchor[0];
            const dy = baseY - p.position[1];
            const dz = sz - anchor[2];
            p.position[0] = Number((p.position[0] + dx).toFixed(3));
            p.position[1] = baseY;
            p.position[2] = Number((p.position[2] + dz).toFixed(3));
            translateMotionPath(p.motion, dx, dy, dz);
            this.activePieceDragSnap = null;
          }
          moved = true;
        }
      } else if (sel.kind === 'spline') {
        const sp = hole.splines.find((x) => x.id === sel.id);
        if (sp && sp.points.length > 0) {
          const anchor = getSplineHandlePosition(sp);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          for (const pt of sp.points) {
            pt.position[0] = Number((pt.position[0] + dx).toFixed(3));
            pt.position[2] = Number((pt.position[2] + dz).toFixed(3));
          }
          if (sp.pivot) {
            sp.pivot[0] = Number((sp.pivot[0] + dx).toFixed(3));
            sp.pivot[2] = Number((sp.pivot[2] + dz).toFixed(3));
          }
          translateMotionPath(sp.motion, dx, 0, dz);
          moved = true;
        }
      } else if (sel.kind === 'spline_point' && sel.subIndex !== undefined) {
        const sp = hole.splines.find((x) => x.id === sel.id);
        const pt = sp?.points[sel.subIndex];
        if (sp && pt) {
          const isEnd = sel.subIndex === 0 || sel.subIndex === sp.points.length - 1;
          const isWalkwaySp = sp.profile === 'walkway';
          const allowSnap = this.socketSnap && !suppressSnap;
          const sock =
            isEnd && allowSnap
              ? findNearestSocket(
                  hole,
                  [worldPos[0], worldPos[2]],
                  0.75,
                  sp.id,
                  pt.position[1],
                  0.75,
                  isWalkwaySp ? 'walkway' : 'track'
                )
              : null;
          if (sock) {
            snapSplinePointToSocket(sp, sel.subIndex, sock, hole);
          } else {
            const shapeEdge =
              isEnd && allowSnap && isWalkwaySp
                ? findNearestShapeEdgeTarget(
                    hole,
                    [worldPos[0], worldPos[2]],
                    0.65,
                    sp.id,
                    pt.position[1]
                  )
                : null;
            if (shapeEdge) {
              snapSplinePointToWall(sp, sel.subIndex, shapeEdge);
            } else {
              const wall =
                isEnd && allowSnap
                  ? findNearestWallTarget(
                      hole,
                      [worldPos[0], worldPos[2]],
                      0.55,
                      sp.id,
                      pt.position[1]
                    )
                  : null;
              if (wall) {
                snapSplinePointToWall(sp, sel.subIndex, wall);
              } else {
                pt.position[0] = sx;
                pt.position[2] = sz;
              }
            }
          }
          moved = true;
        }
      } else if (sel.kind === 'bumper') {
        const bm = hole.bumpers?.find((x) => x.id === sel.id);
        if (bm && bm.points.length > 0) {
          const anchor = getBumperHandlePosition(bm);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          for (const p of bm.points) {
            p[0] = Number((p[0] + dx).toFixed(3));
            p[2] = Number((p[2] + dz).toFixed(3));
          }
          if (bm.pivot) {
            bm.pivot[0] = Number((bm.pivot[0] + dx).toFixed(3));
            bm.pivot[2] = Number((bm.pivot[2] + dz).toFixed(3));
          }
          translateMotionPath(bm.motion, dx, 0, dz);
          moved = true;
        }
      } else if (sel.kind === 'bumper_point' && sel.subIndex !== undefined) {
        const bm = hole.bumpers?.find((x) => x.id === sel.id);
        const pt = bm?.points[sel.subIndex];
        if (bm && pt) {
          const snap =
            this.socketSnap && !suppressSnap
              ? findNearestBumperSnapPoint(
                  hole,
                  [worldPos[0], worldPos[2]],
                  0.45,
                  bm.id,
                  sel.subIndex
                )
              : null;
          if (snap) {
            pt[0] = snap.position[0];
            pt[1] = snap.position[1];
            pt[2] = snap.position[2];
          } else {
            pt[0] = sx;
            pt[2] = sz;
          }
          moved = true;
        }
      } else if (
        sel.kind === 'wall_opening_a' ||
        sel.kind === 'wall_opening_b'
      ) {
        const op = hole.wallOpenings?.find((x) => x.id === sel.id);
        if (op) {
          const snapped =
            this.socketSnap && !suppressSnap
              ? snapPointToHoleWallEdge(hole, [sx, worldPos[1], sz], op.ownerId, 0.9)
              : null;
          const targetPt: Vec3Tuple = snapped
            ? [...snapped.position]
            : [sx, Number(worldPos[1].toFixed(3)), sz];
          if (sel.kind === 'wall_opening_a') {
            op.pointA = targetPt;
          } else {
            op.pointB = targetPt;
          }
          moved = true;
        }
      } else if (sel.kind === 'polygon') {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        if (poly) {
          const anchor = getPolygonHandlePosition(poly);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          poly.position[0] = Number((poly.position[0] + dx).toFixed(3));
          poly.position[2] = Number((poly.position[2] + dz).toFixed(3));
          translateMotionPath(poly.motion, dx, 0, dz);
          moved = true;
        }
      } else if (sel.kind === 'polygon_vertex' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        const v = poly?.vertices[sel.subIndex];
        if (poly && v) {
          const tiltXSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
          );
          const tiltZSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
          );
          const curWorldY =
            poly.position[1] + (v.y ?? 0) + v.x * tiltXSlope + v.z * tiltZSlope;
          const snap =
            this.socketSnap && !suppressSnap
              ? findNearestShapeVertexSnapTarget(
                  hole,
                  [worldPos[0], curWorldY, worldPos[2]],
                  {
                    excludePolygonId: poly.id,
                    includeBackdrop:
                      poly.surface === 'rough' || poly.surface === 'oob',
                  }
                )
              : null;
          if (snap) {
            v.x = Number((snap.position[0] - poly.position[0]).toFixed(3));
            v.z = Number((snap.position[2] - poly.position[2]).toFixed(3));
            const planeY =
              poly.position[1] + v.x * tiltXSlope + v.z * tiltZSlope;
            const relY = snap.position[1] - planeY;
            if (Math.abs(relY) <= 0.65) {
              if (Math.abs(relY) < 0.002) {
                delete v.y;
              } else {
                v.y = Number(relY.toFixed(3));
              }
            }
            this.activeVertexDragSnap = snap;
          } else {
            v.x = Number((sx - poly.position[0]).toFixed(3));
            v.z = Number((sz - poly.position[2]).toFixed(3));
            this.activeVertexDragSnap = null;
          }
          moved = true;
        }
      } else if (sel.kind === 'polygon_curve' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        const v = poly?.vertices[sel.subIndex];
        if (poly && v) {
          v.curveControl = [
            Number((sx - poly.position[0]).toFixed(3)),
            Number((sz - poly.position[2]).toFixed(3)),
          ];
          moved = true;
        }
      } else if (sel.kind === 'polygon_interior' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        const ip = poly?.interiorPoints?.[sel.subIndex];
        if (poly && ip) {
          ip.x = Number((sx - poly.position[0]).toFixed(3));
          ip.z = Number((sz - poly.position[2]).toFixed(3));
          moved = true;
        }
      } else if (sel.kind === 'elevation' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        const node = poly?.elevationNodes?.[sel.subIndex];
        if (poly && node) {
          node.x = Number((sx - poly.position[0]).toFixed(3));
          node.z = Number((sz - poly.position[2]).toFixed(3));
          moved = true;
        }
      } else if (sel.kind === 'hole_elevation' && sel.subIndex !== undefined) {
        const node = hole.elevationNodes?.[sel.subIndex];
        if (node) {
          node.x = sx;
          node.z = sz;
          moved = true;
        }
      } else if (sel.kind === 'obstacle') {
        const obs = hole.obstacles.find((x) => x.id === sel.id);
        if (obs) {
          const anchor = getEntityHandlePosition(obs.position, obs.motion);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          obs.position[0] = Number((obs.position[0] + dx).toFixed(3));
          obs.position[2] = Number((obs.position[2] + dz).toFixed(3));
          translateMotionPath(obs.motion, dx, 0, dz);
          if (obs.pointA && obs.pointB) {
            obs.pointA[0] = Number((obs.pointA[0] + dx).toFixed(3));
            obs.pointA[2] = Number((obs.pointA[2] + dz).toFixed(3));
            obs.pointB[0] = Number((obs.pointB[0] + dx).toFixed(3));
            obs.pointB[2] = Number((obs.pointB[2] + dz).toFixed(3));
          }
          moved = true;
        }
      } else if (sel.kind === 'obstacle_point' && sel.subIndex !== undefined) {
        const obs = hole.obstacles.find((x) => x.id === sel.id);
        if (obs && obs.kind === 'sliding_gate') {
          if (!obs.pointA || !obs.pointB) {
            const spec = resolveSlidingGateSpec(obs);
            const rad = (spec.yawDeg * Math.PI) / 180;
            const rx = Math.cos(rad) * spec.postOffset;
            const rz = -Math.sin(rad) * spec.postOffset;
            obs.pointA = [spec.center[0] - rx, spec.center[1], spec.center[2] - rz];
            obs.pointB = [spec.center[0] + rx, spec.center[1], spec.center[2] + rz];
          }
          const wall =
            this.socketSnap && !suppressSnap
              ? findNearestWallTarget(hole, [worldPos[0], worldPos[2]], 0.45)
              : null;
          const targetPt: Vec3Tuple = wall
            ? [...wall.position]
            : [sx, Number(worldPos[1].toFixed(3)), sz];
          if (sel.subIndex === 0) {
            obs.pointA = targetPt;
          } else {
            obs.pointB = targetPt;
          }
          const spec = resolveSlidingGateSpec(obs);
          obs.position = [...spec.center];
          obs.yawDeg = Number(spec.yawDeg.toFixed(2));
          obs.amplitude = Number(spec.amplitude.toFixed(3));
          moved = true;
        }
      } else if (sel.kind === 'prop') {
        const prop = hole.props.find((x) => x.id === sel.id);
        if (prop) {
          const anchor = getEntityHandlePosition(prop.position, prop.motion);
          const dx = sx - anchor[0];
          const dz = sz - anchor[2];
          prop.position[0] = Number((prop.position[0] + dx).toFixed(3));
          prop.position[2] = Number((prop.position[2] + dz).toFixed(3));
          translateMotionPath(prop.motion, dx, 0, dz);
          moved = true;
        }
      }
      if (moved && anchorOwnerId && beforeFrame) {
        propagateAnchorDelta(hole, anchorOwnerId, beforeFrame);
        autoAnchorMovedObject(hole, anchorOwnerId);
      }
    }, recordUndo);

    return moved;
  }

  /**
   * Direct 3D visual gizmo manipulation (elevation Y, yaw rotation, Track stretch/curve/rise/width/bank,
   * Polygon tilt X/Z, sculpt radius, and obstacle radius) — works identically on Desktop, Touch, and VR!
   */
  applyGizmoDrag(
    action: GizmoActionKind,
    worldPos: Vec3Tuple,
    recordUndo = false,
    suppressSnap = false
  ): boolean {
    if (!this.selection) return false;
    if (action === 'move_xz') {
      return this.moveSelectedTo(worldPos, recordUndo, suppressSnap);
    }

    const sel = this.selection;
    if (
      this.multiSelection.length <= 1 &&
      isSelectionLocked(this.getActiveHole(), sel)
    ) {
      return false;
    }
    let changed = false;
    const snapY = (v: number): number =>
      this.gridSnap > 0 && !suppressSnap
        ? Number((Math.round(v / 0.05) * 0.05).toFixed(3))
        : Number(v.toFixed(3));

    this.mutateCourse((_, hole) => {
      const anchorOwnerId = this.getWholeObjectAnchorId(sel, hole);
      const beforeFrame = anchorOwnerId
        ? captureAnchorFrame(hole, anchorOwnerId)
        : null;
      try {
      if (action === 'move_y') {
        const ty = snapY(worldPos[1]);
        if (
          this.multiSelection.length > 1 &&
          this.multiSelection.every((ms) => isSubPointSelection(ms))
        ) {
          const primaryPos = getSubPointWorldPosition(hole, sel);
          if (primaryPos) {
            const dy = ty - primaryPos[1];
            for (const ms of this.multiSelection) {
              if (translateSubPointBy(hole, ms, 0, dy, 0)) {
                changed = true;
              }
            }
          }
        } else if (this.multiSelection.length > 1) {
          const primaryId = getGroupableIdFromSelection(sel);
          const primaryPos = primaryId
            ? getEntityWorldAnchor(hole, primaryId)
            : null;
          if (primaryPos) {
            const dy = ty - primaryPos[1];
            const entityIds = new Set<string>();
            const groupIds = new Set<string>();
            for (const ms of this.multiSelection) {
              if (isSelectionLocked(hole, ms)) continue;
              const id = getGroupableIdFromSelection(ms);
              if (!id) continue;
              if (hole.groups?.some((g) => g.id === id)) {
                groupIds.add(id);
                const desc = collectGroupDescendantIds(hole, id);
                for (const e of desc.entityIds) entityIds.add(e);
                for (const cg of desc.childGroupIds) groupIds.add(cg);
              } else {
                entityIds.add(id);
              }
            }
            if (entityIds.size > 0 || groupIds.size > 0) {
              translateEntityIds(hole, entityIds, groupIds, 0, dy, 0);
              changed = true;
            }
          }
        } else if (sel.kind === 'tee') {
          hole.tee.position[1] = ty;
          changed = true;
        } else if (sel.kind === 'cup') {
          const cup = hole.cups.find((c) => c.id === sel.id) ?? hole.cups[0];
          if (cup) {
            cup.position[1] = ty;
            changed = true;
          }
        } else if (sel.kind === 'piece') {
          const p = hole.pieces.find((x) => x.id === sel.id);
          if (p) {
            const anchor = getEntityHandlePosition(p.position, p.motion);
            const dy = ty - anchor[1];
            p.position[1] = Number((p.position[1] + dy).toFixed(3));
            translateMotionPath(p.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'spline') {
          const sp = hole.splines.find((x) => x.id === sel.id);
          if (sp && sp.points.length > 0) {
            const baseY = getSplineHandlePosition(sp)[1];
            const dy = ty - baseY;
            for (const pt of sp.points) {
              pt.position[1] = Number((pt.position[1] + dy).toFixed(3));
            }
            if (sp.pivot) {
              sp.pivot[1] = Number((sp.pivot[1] + dy).toFixed(3));
            }
            translateMotionPath(sp.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'spline_point' && sel.subIndex !== undefined) {
          const sp = hole.splines.find((x) => x.id === sel.id);
          const pt = sp?.points[sel.subIndex];
          if (pt) {
            pt.position[1] = ty;
            changed = true;
          }
        } else if (sel.kind === 'polygon') {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          if (poly) {
            const anchor = getPolygonHandlePosition(poly);
            const dy = ty - anchor[1];
            poly.position[1] = Number((poly.position[1] + dy).toFixed(3));
            translateMotionPath(poly.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'polygon_vertex' && sel.subIndex !== undefined) {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          const v = poly?.vertices[sel.subIndex];
          if (poly && v) {
            const tiltXSlope = Math.tan(
              (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
            );
            const tiltZSlope = Math.tan(
              (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
            );
            const planeY =
              poly.position[1] + v.x * tiltXSlope + v.z * tiltZSlope;
            const relY = Number((ty - planeY).toFixed(3));
            if (Math.abs(relY) < 0.002) {
              delete v.y;
            } else {
              v.y = relY;
            }
            changed = true;
          }
        } else if (sel.kind === 'polygon_interior' && sel.subIndex !== undefined) {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          const ip = poly?.interiorPoints?.[sel.subIndex];
          if (poly && ip) {
            const tiltXSlope = Math.tan(
              (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
            );
            const tiltZSlope = Math.tan(
              (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
            );
            const planeY =
              poly.position[1] + ip.x * tiltXSlope + ip.z * tiltZSlope;
            const relY = Number((ty - planeY).toFixed(3));
            if (Math.abs(relY) < 0.002) {
              delete ip.y;
            } else {
              ip.y = relY;
            }
            changed = true;
          }
        } else if (sel.kind === 'bumper') {
          const bm = hole.bumpers?.find((x) => x.id === sel.id);
          if (bm && bm.points.length > 0) {
            const baseY = getBumperHandlePosition(bm)[1];
            const dy = ty - baseY;
            for (const p of bm.points) {
              p[1] = Number((p[1] + dy).toFixed(3));
            }
            if (bm.pivot) {
              bm.pivot[1] = Number((bm.pivot[1] + dy).toFixed(3));
            }
            translateMotionPath(bm.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'bumper_point' && sel.subIndex !== undefined) {
          const bm = hole.bumpers?.find((x) => x.id === sel.id);
          const pt = bm?.points[sel.subIndex];
          if (pt) {
            pt[1] = ty;
            changed = true;
          }
        } else if (sel.kind === 'hole_elevation' && sel.subIndex !== undefined) {
          const node = hole.elevationNodes?.[sel.subIndex];
          if (node) {
            node.deltaY = Math.max(
              -1.2,
              Math.min(1.8, Number((ty - (node.baseY ?? 0)).toFixed(3)))
            );
            changed = true;
          }
        } else if (sel.kind === 'elevation' && sel.subIndex !== undefined) {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          const node = poly?.elevationNodes?.[sel.subIndex];
          if (poly && node) {
            node.deltaY = Math.max(
              -1.2,
              Math.min(1.8, Number((ty - poly.position[1]).toFixed(3)))
            );
            changed = true;
          }
        } else if (sel.kind === 'obstacle') {
          const obs = hole.obstacles.find((x) => x.id === sel.id);
          if (obs) {
            const anchor = getEntityHandlePosition(obs.position, obs.motion);
            const dy = ty - anchor[1];
            obs.position[1] = Number((obs.position[1] + dy).toFixed(3));
            translateMotionPath(obs.motion, 0, dy, 0);
            if (obs.pointA && obs.pointB) {
              obs.pointA[1] = Number((obs.pointA[1] + dy).toFixed(3));
              obs.pointB[1] = Number((obs.pointB[1] + dy).toFixed(3));
            }
            changed = true;
          }
        } else if (sel.kind === 'obstacle_point' && sel.subIndex !== undefined) {
          const obs = hole.obstacles.find((x) => x.id === sel.id);
          if (obs && obs.pointA && obs.pointB) {
            const target = sel.subIndex === 0 ? obs.pointA : obs.pointB;
            target[1] = ty;
            const spec = resolveSlidingGateSpec(obs);
            obs.position = [...spec.center];
            changed = true;
          }
        } else if (sel.kind === 'prop') {
          const prop = hole.props.find((x) => x.id === sel.id);
          if (prop) {
            const anchor = getEntityHandlePosition(prop.position, prop.motion);
            const dy = ty - anchor[1];
            prop.position[1] = Number((prop.position[1] + dy).toFixed(3));
            translateMotionPath(prop.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
          const owner = findMotionOwnerInHole(hole, sel.id);
          if (owner) {
            if (sel.subIndex === 0) {
              const dy = ty - owner.basePose.position[1];
              changed = this.moveMotionOwnerBasePose(hole, owner.id, 0, dy, 0);
            } else {
              const kf = owner.getMotion()?.keyframes[sel.subIndex - 1];
              if (kf) {
                kf.position[1] = ty;
                changed = true;
              }
            }
          }
        } else if (sel.kind === 'solid') {
          const solid = hole.solids?.find((x) => x.id === sel.id);
          if (solid) {
            const anchor = getEntityHandlePosition(solid.position, solid.motion);
            const dy = ty - anchor[1];
            solid.position[1] = Number((solid.position[1] + dy).toFixed(3));
            translateMotionPath(solid.motion, 0, dy, 0);
            changed = true;
          }
        } else if (sel.kind === 'group') {
          const grp = hole.groups?.find((x) => x.id === sel.id);
          if (grp) {
            const anchor = getEntityHandlePosition(grp.position, grp.motion);
            const dy = ty - anchor[1];
            translateGroup(hole, grp, 0, dy, 0);
            changed = true;
          }
        }
        return;
      }

      if (action === 'rotate_yaw') {
        const computeYaw = (ox: number, oz: number): number => {
          const raw = (Math.atan2(-(worldPos[0] - ox), -(worldPos[2] - oz)) * 180) / Math.PI;
          const snapped =
            this.gridSnap > 0 && !suppressSnap ? Math.round(raw / 5) * 5 : raw;
          return Number(snapped.toFixed(1));
        };
        if (sel.kind === 'piece') {
          const p = hole.pieces.find((x) => x.id === sel.id);
          if (p) {
            const anchor = getEntityHandlePosition(p.position, p.motion);
            p.yawDeg = computeYaw(anchor[0], anchor[2]);
            changed = true;
          }
        } else if (sel.kind === 'obstacle') {
          const obs = hole.obstacles.find((x) => x.id === sel.id);
          if (obs) {
            const anchor = getEntityHandlePosition(obs.position, obs.motion);
            obs.yawDeg = computeYaw(anchor[0], anchor[2]);
            changed = true;
          }
        } else if (sel.kind === 'prop') {
          const pr = hole.props.find((x) => x.id === sel.id);
          if (pr) {
            const anchor = getEntityHandlePosition(pr.position, pr.motion);
            pr.yawDeg = computeYaw(anchor[0], anchor[2]);
            changed = true;
          }
        } else if (sel.kind === 'solid') {
          const solid = hole.solids?.find((x) => x.id === sel.id);
          if (solid) {
            const anchor = getEntityHandlePosition(solid.position, solid.motion);
            solid.yawDeg = computeYaw(anchor[0], anchor[2]);
            changed = true;
          }
        } else if (sel.kind === 'group') {
          const grp = hole.groups?.find((x) => x.id === sel.id);
          if (grp) {
            const anchor = getEntityHandlePosition(grp.position, grp.motion);
            const targetYaw = computeYaw(anchor[0], anchor[2]);
            const dYaw = targetYaw - grp.yawDeg;
            if (Math.abs(dYaw) > 0.05) {
              rotateGroupAroundPivot(hole, grp, dYaw, 0, 0);
              changed = true;
            }
          }
        } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
          const owner = findMotionOwnerInHole(hole, sel.id);
          if (owner) {
            const unwrapDeg = (rawDeg: number, refDeg: number): number => {
              let delta = (rawDeg - refDeg) % 360;
              if (delta > 180) delta -= 360;
              if (delta < -180) delta += 360;
              return Number((refDeg + delta).toFixed(1));
            };
            if (sel.subIndex === 0) {
              const rawYaw = computeYaw(
                owner.basePose.position[0],
                owner.basePose.position[2]
              );
              const yaw = unwrapDeg(rawYaw, owner.basePose.rotation[0]);
              changed = this.rotateMotionOwnerBasePose(hole, owner.id, yaw);
            } else {
              const kf = owner.getMotion()?.keyframes[sel.subIndex - 1];
              if (kf) {
                const rawYaw = computeYaw(kf.position[0], kf.position[2]);
                kf.rotation[0] = unwrapDeg(rawYaw, kf.rotation[0]);
                changed = true;
              }
            }
          }
        } else if (sel.kind === 'tee') {
          hole.tee.yawDeg = computeYaw(
            hole.tee.position[0],
            hole.tee.position[2]
          );
          changed = true;
        }
        return;
      }

      if (sel.kind === 'piece') {
        const p = hole.pieces.find((x) => x.id === sel.id);
        if (!p || p.kind === 'green_pad' || p.kind === 'walkway_connector') {
          return;
        }
        const yawRad = (p.yawDeg * Math.PI) / 180;
        const cosY = Math.cos(yawRad);
        const sinY = Math.sin(yawRad);
        const dx = worldPos[0] - p.position[0];
        const dz = worldPos[2] - p.position[2];
        // Transform into piece local space (+X right, -Z forward)
        const localX = dx * cosY - dz * sinY;
        const localZ = dx * sinY + dz * cosY;

        if (action === 'piece_exit') {
          const rawAngle = p.angleDeg ?? (p.kind === 'curve' ? 90 : 0);
          if (Math.abs(rawAngle) <= 0.5) {
            // Straight track: stretch length along -localZ and snap to track ends or shapes ahead!
            const fwdDist = Math.max(0.8, -localZ);
            const lenSnap =
              this.socketSnap && !suppressSnap
                ? findTrackLengthSnap(hole, p, fwdDist)
                : null;
            if (lenSnap) {
              p.length = lenSnap.length;
              this.activeVertexDragSnap = {
                kind:
                  lenSnap.targetKind === 'socket'
                    ? 'track_corner'
                    : lenSnap.targetKind === 'wall'
                      ? 'track_edge'
                      : 'shape_edge',
                position: [...lenSnap.position],
                ownerId: lenSnap.ownerId,
                dist: lenSnap.distance,
              };
            } else {
              this.activeVertexDragSnap = null;
              p.length = Number(
                (this.gridSnap > 0 && !suppressSnap
                  ? Math.round(fwdDist / 0.2) * 0.2
                  : fwdDist
                ).toFixed(2)
              );
            }
            changed = true;
          } else {
            // Curved track: drag exit point to adjust Arc° and arc Length visually,
            // snapping cleanly onto nearby track ends or shape edges!
            const sign = rawAngle >= 0 ? 1 : -1;
            const hw = (p.width ?? 1.8) * 0.5;
            const minR = hw + 0.35;
            const exitY =
              p.position[1] + (p.deltaY ?? (p.kind === 'ramp' ? 0.45 : 0));
            let snappedCurve = false;
            if (this.socketSnap && !suppressSnap) {
              const sockSnap = findNearestSocket(
                hole,
                [worldPos[0], worldPos[2]],
                0.75,
                p.id,
                exitY,
                0.85,
                'track'
              );
              const shapeSnap = findNearestShapeEdgeTarget(
                hole,
                [worldPos[0], worldPos[2]],
                0.65,
                undefined,
                exitY,
                0.85
              );
              const chosenSnap =
                sockSnap &&
                (!shapeSnap || sockSnap.distance <= shapeSnap.distance + 0.05)
                  ? {
                      kind: 'track_corner' as const,
                      pos: sockSnap.socket.position,
                      ownerId: sockSnap.pieceId,
                      dist: sockSnap.distance,
                    }
                  : shapeSnap
                    ? {
                        kind: 'shape_edge' as const,
                        pos: shapeSnap.position,
                        ownerId: shapeSnap.ownerId,
                        dist: shapeSnap.distance,
                      }
                    : null;
              if (chosenSnap) {
                const sdx = chosenSnap.pos[0] - p.position[0];
                const sdz = chosenSnap.pos[2] - p.position[2];
                const slx = sdx * cosY - sdz * sinY;
                const slz = sdx * sinY + sdz * cosY;
                if (sign * slx > 0.15) {
                  const exactR = (slx * slx + slz * slz) / (2 * sign * slx);
                  if (exactR >= minR && exactR <= 16.0) {
                    let exactTheta = Math.atan2(-slz, exactR - sign * slx);
                    if (exactTheta < 0) exactTheta += Math.PI * 2;
                    const exactDeg = (exactTheta * 180) / Math.PI;
                    if (exactDeg >= 10 && exactDeg <= 360) {
                      p.angleDeg = Number((sign * exactDeg).toFixed(2));
                      p.length = Number((exactR * exactTheta).toFixed(3));
                      delete p.radius;
                      this.activeVertexDragSnap = {
                        kind: chosenSnap.kind,
                        position: [...chosenSnap.pos],
                        ownerId: chosenSnap.ownerId,
                        dist: chosenSnap.dist,
                      };
                      snappedCurve = true;
                    }
                  }
                }
              }
            }
            if (!snappedCurve) {
              this.activeVertexDragSnap = null;
              const curAbsRad = (Math.abs(rawAngle) * Math.PI) / 180;
              const rCur = Math.max(
                minR,
                p.length !== undefined
                  ? p.length / Math.max(1e-4, curAbsRad)
                  : (p.radius ?? 2.4)
              );
              const cx = sign * rCur;
              const rx = localX - cx;
              const rz = localZ;
              const newRad = Math.max(
                minR,
                Math.min(16.0, Math.hypot(rx, rz))
              );
              // theta from entry radial vector (-sign, 0) to (rx, rz)
              let theta = Math.atan2(-rz, -sign * rx);
              if (theta < 0) theta += Math.PI * 2;
              const deg = Math.max(15, Math.min(360, (theta * 180) / Math.PI));
              const snappedDeg =
                this.gridSnap > 0 && !suppressSnap
                  ? Math.round(deg / 5) * 5
                  : deg;
              const snappedRad = (snappedDeg * Math.PI) / 180;
              p.angleDeg = Number((sign * snappedDeg).toFixed(1));
              p.length = Number(
                (this.gridSnap > 0 && !suppressSnap
                  ? Math.round(newRad * snappedRad * 10) / 10
                  : newRad * snappedRad
                ).toFixed(2)
              );
              delete p.radius;
            }
            changed = true;
          }
        } else if (action === 'piece_rise') {
          const rise = snapY(worldPos[1] - p.position[1]);
          p.deltaY = Math.max(-4.0, Math.min(4.0, rise));
          changed = true;
        } else if (action === 'piece_width') {
          const newW = Math.max(0.6, Math.min(6.0, Math.abs(localX) * 2));
          p.width = Number((Math.round(newW * 10) / 10).toFixed(2));
          changed = true;
        } else if (action === 'piece_bank') {
          const hw = (p.width ?? 2.0) * 0.5;
          const midElev =
            p.position[1] + (p.deltaY ?? 0) * 0.5;
          const bankLift = worldPos[1] - midElev;
          const bankDeg = Math.max(
            -85,
            Math.min(
              85,
              (Math.asin(
                Math.max(-0.996, Math.min(0.996, -bankLift / Math.max(0.3, hw)))
              ) *
                180) /
                Math.PI
            )
          );
          p.bankDeg = Number(Math.round(bankDeg).toFixed(1));
          changed = true;
        }
        return;
      }

      if (sel.kind === 'polygon') {
        const poly = hole.polygons.find((x) => x.id === sel.id);
        if (!poly) return;
        const centroid = getPolygonCentroidWorld(poly);
        const cxLocal = centroid[0] - poly.position[0];
        const czLocal = centroid[2] - poly.position[2];
        const dy = worldPos[1] - centroid[1];
        if (action === 'poly_tilt_x') {
          const span = Math.max(
            0.8,
            Math.max(0, ...poly.vertices.map((v) => Math.abs(v.x - cxLocal)))
          );
          const deg = Math.max(
            -30,
            Math.min(30, (Math.atan2(dy, span) * 180) / Math.PI)
          );
          poly.tiltXDeg = Number(Math.round(deg).toFixed(1));
          changed = true;
        } else if (action === 'poly_tilt_z') {
          const span = Math.max(
            0.8,
            Math.max(0, ...poly.vertices.map((v) => Math.abs(v.z - czLocal)))
          );
          const deg = Math.max(
            -30,
            Math.min(30, (Math.atan2(dy, span) * 180) / Math.PI)
          );
          poly.tiltZDeg = Number(Math.round(deg).toFixed(1));
          changed = true;
        }
        return;
      }

      if (
        action === 'sculpt_radius' &&
        (sel.kind === 'hole_elevation' || sel.kind === 'elevation') &&
        sel.subIndex !== undefined
      ) {
        const poly =
          sel.kind === 'elevation'
            ? hole.polygons.find((x) => x.id === sel.id)
            : null;
        const node =
          sel.kind === 'hole_elevation'
            ? hole.elevationNodes?.[sel.subIndex]
            : poly?.elevationNodes?.[sel.subIndex];
        if (node) {
          const cx = poly ? poly.position[0] + node.x : node.x;
          const cz = poly ? poly.position[2] + node.z : node.z;
          const dist = Math.hypot(worldPos[0] - cx, worldPos[2] - cz);
          node.radius = Number(
            Math.max(0.35, Math.min(5.0, Math.round(dist * 20) / 20)).toFixed(2)
          );
          changed = true;
        }
        return;
      }

      if (action === 'obstacle_radius' && sel.kind === 'obstacle') {
        const obs = hole.obstacles.find((x) => x.id === sel.id);
        if (obs) {
          const dist = Math.hypot(
            worldPos[0] - obs.position[0],
            worldPos[2] - obs.position[2]
          );
          if (obs.radius !== undefined) {
            obs.radius = Number(
              Math.max(0.1, Math.min(2.5, Math.round(dist * 20) / 20)).toFixed(2)
            );
            if (obs.kind === 'rotating_sweeper' && obs.size) {
              obs.size[0] = Number((obs.radius * 2).toFixed(2));
            }
            changed = true;
          } else if (obs.size) {
            obs.size[0] = Number(
              Math.max(0.25, Math.min(4.0, Math.round(dist * 2 * 20) / 20)).toFixed(2)
            );
            changed = true;
          }
        }
      }

      if (
        (action === 'solid_scale_x' ||
          action === 'solid_scale_y' ||
          action === 'solid_scale_z') &&
        sel.kind === 'solid'
      ) {
        const solid = hole.solids?.find((x) => x.id === sel.id);
        if (solid) {
          const basis = getSolidBasisWorld(solid);
          const snapScale = (v: number): number => {
            const clamped = Math.max(0.05, Math.min(40, v));
            return this.gridSnap > 0 && !suppressSnap
              ? Number((Math.round(clamped * 20) / 20).toFixed(3))
              : Number(clamped.toFixed(3));
          };
          if (action === 'solid_scale_x') {
            const proj =
              (worldPos[0] - basis.center[0]) * basis.right[0] +
              (worldPos[1] - basis.center[1]) * basis.right[1] +
              (worldPos[2] - basis.center[2]) * basis.right[2];
            solid.scale[0] = snapScale(proj * 2);
            changed = true;
          } else if (action === 'solid_scale_y') {
            const proj =
              (worldPos[0] - basis.origin[0]) * basis.up[0] +
              (worldPos[1] - basis.origin[1]) * basis.up[1] +
              (worldPos[2] - basis.origin[2]) * basis.up[2];
            solid.scale[1] = snapScale(proj);
            changed = true;
          } else {
            const proj =
              (worldPos[0] - basis.center[0]) * basis.forward[0] +
              (worldPos[1] - basis.center[1]) * basis.forward[1] +
              (worldPos[2] - basis.center[2]) * basis.forward[2];
            solid.scale[2] = snapScale(proj * 2);
            changed = true;
          }
        }
      }
      } finally {
        if (changed && anchorOwnerId && beforeFrame) {
          propagateAnchorDelta(hole, anchorOwnerId, beforeFrame);
          if (action === 'move_y' && sel.kind !== 'hole_elevation') {
            autoAnchorMovedObject(hole, anchorOwnerId);
          }
        }
      }
    }, recordUndo);

    return changed;
  }

  /**
   * Rotates the currently selected object (or multi-selection / group / drawn shape / spline / bumper /
   * solid / motion node) by `deltaYawDeg` around its anchor or centroid (used by Q/E hotkeys).
   */
  rotateSelectedBy(deltaYawDeg: number): boolean {
    if (!this.selection || Math.abs(deltaYawDeg) < 1e-4) return false;
    const sel = this.selection;
    if (
      this.multiSelection.length <= 1 &&
      isSelectionLocked(this.getActiveHole(), sel)
    ) {
      return false;
    }
    let rotated = false;

    const normYaw = (deg: number): number => {
      let r = ((deg % 360) + 360) % 360;
      if (r > 180) r -= 360;
      return Number(r.toFixed(1));
    };
    const rad = (deltaYawDeg * Math.PI) / 180;
    const cosY = Math.cos(rad);
    const sinY = Math.sin(rad);
    const rotXZ = (
      x: number,
      z: number,
      cx: number,
      cz: number
    ): [number, number] => {
      const dx = x - cx;
      const dz = z - cz;
      return [
        Number((cx + dx * cosY + dz * sinY).toFixed(3)),
        Number((cz - dx * sinY + dz * cosY).toFixed(3)),
      ];
    };

    const rotTargetKey =
      this.multiSelection.length > 1
        ? this.multiSelection
            .map((ms) => `${ms.kind}:${ms.id}:${ms.subIndex ?? ''}`)
            .sort()
            .join('|')
        : `${sel.kind}:${sel.id}:${sel.subIndex ?? ''}`;
    const rotCoalesceKey = `rotate:${this.activeHoleIndex}:${rotTargetKey}`;

    this.mutateCourse(
      (_, hole) => {
        if (this.multiSelection.length > 1) {
          const entityIds = new Set<string>();
          const groupIds = new Set<string>();
          const pivots: Vec3Tuple[] = [];
          for (const ms of this.multiSelection) {
            const id = getGroupableIdFromSelection(ms);
            if (!id) continue;
            const pos = getEntityWorldAnchor(hole, id);
            if (pos) pivots.push(pos);
            if (hole.groups?.some((g) => g.id === id)) {
              groupIds.add(id);
              const desc = collectGroupDescendantIds(hole, id);
              for (const e of desc.entityIds) entityIds.add(e);
              for (const cg of desc.childGroupIds) groupIds.add(cg);
            } else {
              entityIds.add(id);
            }
          }
          if (pivots.length > 0) {
            const cx = pivots.reduce((a, p) => a + p[0], 0) / pivots.length;
            const cz = pivots.reduce((a, p) => a + p[2], 0) / pivots.length;
            const cy = pivots.reduce((a, p) => a + p[1], 0) / pivots.length;
            const syntheticGroup: DesignerGroup = {
              id: '__multi_rot__',
              name: 'multi',
              position: [cx, cy, cz],
              yawDeg: 0,
              memberIds: [...entityIds, ...groupIds],
            };
            rotateGroupAroundPivot(hole, syntheticGroup, deltaYawDeg);
            rotated = true;
          }
          return;
        }

        const anchorOwnerId = this.getWholeObjectAnchorId(sel, hole);
        const beforeFrame = anchorOwnerId
          ? captureAnchorFrame(hole, anchorOwnerId)
          : null;

        if (sel.kind === 'group') {
          const grp = hole.groups?.find((g) => g.id === sel.id);
          if (grp) {
            rotateGroupAroundPivot(hole, grp, deltaYawDeg);
            rotated = true;
          }
        } else if (sel.kind === 'piece') {
          const p = hole.pieces.find((x) => x.id === sel.id);
          if (p) {
            p.yawDeg = normYaw(p.yawDeg + deltaYawDeg);
            rotated = true;
          }
        } else if (sel.kind === 'obstacle') {
          const o = hole.obstacles.find((x) => x.id === sel.id);
          if (o) {
            o.yawDeg = normYaw((o.yawDeg ?? 0) + deltaYawDeg);
            if (o.pointA) {
              const [nx, nz] = rotXZ(
                o.pointA[0],
                o.pointA[2],
                o.position[0],
                o.position[2]
              );
              o.pointA = [nx, o.pointA[1], nz];
            }
            if (o.pointB) {
              const [nx, nz] = rotXZ(
                o.pointB[0],
                o.pointB[2],
                o.position[0],
                o.position[2]
              );
              o.pointB = [nx, o.pointB[1], nz];
            }
            rotated = true;
          }
        } else if (sel.kind === 'prop') {
          const pr = hole.props.find((x) => x.id === sel.id);
          if (pr) {
            pr.yawDeg = normYaw((pr.yawDeg ?? 0) + deltaYawDeg);
            rotated = true;
          }
        } else if (sel.kind === 'solid') {
          const s = hole.solids?.find((x) => x.id === sel.id);
          if (s) {
            s.yawDeg = normYaw((s.yawDeg ?? 0) + deltaYawDeg);
            rotated = true;
          }
        } else if (sel.kind === 'tee') {
          hole.tee.yawDeg = normYaw(hole.tee.yawDeg + deltaYawDeg);
          rotated = true;
        } else if (
          sel.kind === 'polygon' ||
          sel.kind === 'polygon_vertex' ||
          sel.kind === 'polygon_curve' ||
          sel.kind === 'polygon_interior'
        ) {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          if (poly && poly.vertices.length > 0) {
            const c = getPolygonPivotWorld(poly);
            const clx = c[0] - poly.position[0];
            const clz = c[2] - poly.position[2];
            for (const v of poly.vertices) {
              const [nx, nz] = rotXZ(v.x, v.z, clx, clz);
              v.x = nx;
              v.z = nz;
              if (v.curveControl) {
                const [cx, cz] = rotXZ(
                  v.curveControl[0],
                  v.curveControl[1],
                  clx,
                  clz
                );
                v.curveControl = [cx, cz];
              }
            }
            if (poly.interiorPoints) {
              for (const ip of poly.interiorPoints) {
                const [nx, nz] = rotXZ(ip.x, ip.z, clx, clz);
                ip.x = nx;
                ip.z = nz;
              }
            }
            if (poly.elevationNodes) {
              for (const n of poly.elevationNodes) {
                const [nx, nz] = rotXZ(n.x, n.z, clx, clz);
                n.x = nx;
                n.z = nz;
              }
            }
            rotated = true;
          }
        } else if (sel.kind === 'spline' || sel.kind === 'spline_point') {
          const sp = hole.splines.find((x) => x.id === sel.id);
          if (sp && sp.points.length > 0) {
            const c = getSplinePivotWorld(sp);
            for (const pt of sp.points) {
              const [nx, nz] = rotXZ(pt.position[0], pt.position[2], c[0], c[2]);
              pt.position[0] = nx;
              pt.position[2] = nz;
            }
            rotated = true;
          }
        } else if (sel.kind === 'bumper' || sel.kind === 'bumper_point') {
          const bm = hole.bumpers?.find((x) => x.id === sel.id);
          if (bm && bm.points.length > 0) {
            const c = getBumperPivotWorld(bm);
            for (const pt of bm.points) {
              const [nx, nz] = rotXZ(pt[0], pt[2], c[0], c[2]);
              pt[0] = nx;
              pt[2] = nz;
            }
            rotated = true;
          }
        } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
          const owner = findMotionOwnerInHole(hole, sel.id);
          if (owner) {
            if (sel.subIndex === 0) {
              const nextYaw = Number(
                (owner.basePose.rotation[0] + deltaYawDeg).toFixed(1)
              );
              rotated = this.rotateMotionOwnerBasePose(hole, owner.id, nextYaw);
            } else {
              const kf = owner.getMotion()?.keyframes[sel.subIndex - 1];
              if (kf) {
                kf.rotation[0] = Number(
                  (kf.rotation[0] + deltaYawDeg).toFixed(1)
                );
                rotated = true;
              }
            }
          }
        }

        if (rotated && anchorOwnerId && beforeFrame) {
          propagateAnchorDelta(hole, anchorOwnerId, beforeFrame);
        }
      },
      true,
      'rotate_selected',
      rotCoalesceKey
    );
    return rotated;
  }

  /**
   * Moves the active selection's pivot/handle point to `worldPivot` WITHOUT moving
   * the object's rendered/collided geometry in world space. Any attached `MotionPath`
   * keyframes are shifted by the same world delta so animations stay coherent.
   */
  setSelectedPivotWorld(worldPivot: Vec3Tuple): boolean {
    if (!this.selection) return false;
    if (
      !Number.isFinite(worldPivot[0]) ||
      !Number.isFinite(worldPivot[1]) ||
      !Number.isFinite(worldPivot[2])
    ) {
      return false;
    }
    const sel = this.selection;
    const holeNow = this.getActiveHole();
    if (!holeNow || isSelectionLocked(holeNow, sel)) return false;
    if (!getSelectionPivotInfo(holeNow, sel)) return false;

    const r3 = (v: number): number => Number(v.toFixed(3));
    const target: Vec3Tuple = [r3(worldPivot[0]), r3(worldPivot[1]), r3(worldPivot[2])];
    let changed = false;

    const applyLocalPivotEntity = (
      entity: {
        position: Vec3Tuple;
        pivot?: Vec3Tuple;
        motion?: import('../course/schema.ts').MotionPath;
      },
      yawDeg: number,
      pitchDeg: number,
      rollDeg: number
    ): boolean => {
      const dx = target[0] - entity.position[0];
      const dy = target[1] - entity.position[1];
      const dz = target[2] - entity.position[2];
      if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) {
        return false;
      }
      const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = eulerYXZMatrix3(
        yawDeg,
        pitchDeg,
        rollDeg
      );
      const dlx = r00 * dx + r10 * dy + r20 * dz;
      const dly = r01 * dx + r11 * dy + r21 * dz;
      const dlz = r02 * dx + r12 * dy + r22 * dz;
      const curPv = entity.pivot ?? [0, 0, 0];
      const nextPv: Vec3Tuple = [
        r3(curPv[0] + dlx),
        r3(curPv[1] + dly),
        r3(curPv[2] + dlz),
      ];
      if (
        Math.abs(nextPv[0]) < 1e-3 &&
        Math.abs(nextPv[1]) < 1e-3 &&
        Math.abs(nextPv[2]) < 1e-3
      ) {
        delete entity.pivot;
      } else {
        entity.pivot = nextPv;
      }
      entity.position = [target[0], target[1], target[2]];
      translateMotionPath(entity.motion, dx, dy, dz);
      return true;
    };

    const coalesceKey = `pivot:${this.activeHoleIndex}:${sel.kind}:${sel.id}`;
    this.mutateCourse(
      (_, hole) => {
        if (sel.kind === 'group') {
          const grp = hole.groups?.find((g) => g.id === sel.id);
          if (!grp) return;
          const dx = target[0] - grp.position[0];
          const dy = target[1] - grp.position[1];
          const dz = target[2] - grp.position[2];
          if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6 && Math.abs(dz) < 1e-6) {
            return;
          }
          grp.position = [target[0], target[1], target[2]];
          translateMotionPath(grp.motion, dx, dy, dz);
          changed = true;
        } else if (sel.kind === 'solid') {
          const solid = hole.solids?.find((s) => s.id === sel.id);
          if (solid) {
            changed = applyLocalPivotEntity(
              solid,
              solid.yawDeg ?? 0,
              solid.pitchDeg ?? 0,
              solid.rollDeg ?? 0
            );
          }
        } else if (sel.kind === 'piece') {
          const p = hole.pieces.find((x) => x.id === sel.id);
          if (p) {
            changed = applyLocalPivotEntity(p, p.yawDeg, 0, 0);
          }
        } else if (sel.kind === 'obstacle') {
          const obs = hole.obstacles.find((x) => x.id === sel.id);
          if (obs && obs.kind !== 'sliding_gate') {
            changed = applyLocalPivotEntity(
              obs,
              obs.yawDeg,
              obs.pitchDeg ?? 0,
              obs.rollDeg ?? 0
            );
          }
        } else if (sel.kind === 'prop') {
          const pr = hole.props.find((x) => x.id === sel.id);
          if (pr) {
            changed = applyLocalPivotEntity(
              pr,
              pr.yawDeg ?? 0,
              pr.pitchDeg ?? 0,
              pr.rollDeg ?? 0
            );
          }
        } else if (sel.kind === 'polygon') {
          const poly = hole.polygons.find((x) => x.id === sel.id);
          if (!poly) return;
          const oldBase: Vec3Tuple = poly.pivot
            ? getPolygonPivotWorld(poly)
            : [poly.position[0], poly.position[1], poly.position[2]];
          poly.pivot = [
            r3(target[0] - poly.position[0]),
            r3(target[1] - poly.position[1]),
            r3(target[2] - poly.position[2]),
          ];
          translateMotionPath(
            poly.motion,
            target[0] - oldBase[0],
            target[1] - oldBase[1],
            target[2] - oldBase[2]
          );
          changed = true;
        } else if (sel.kind === 'spline') {
          const sp = hole.splines.find((x) => x.id === sel.id);
          if (!sp || sp.points.length === 0) return;
          const oldBase: Vec3Tuple = sp.pivot
            ? [...sp.pivot]
            : [...sp.points[0].position];
          sp.pivot = [target[0], target[1], target[2]];
          translateMotionPath(
            sp.motion,
            target[0] - oldBase[0],
            target[1] - oldBase[1],
            target[2] - oldBase[2]
          );
          changed = true;
        } else if (sel.kind === 'bumper') {
          const bm = hole.bumpers?.find((x) => x.id === sel.id);
          if (!bm || bm.points.length === 0) return;
          const oldBase: Vec3Tuple = bm.pivot
            ? [...bm.pivot]
            : [...bm.points[0]];
          bm.pivot = [target[0], target[1], target[2]];
          translateMotionPath(
            bm.motion,
            target[0] - oldBase[0],
            target[1] - oldBase[1],
            target[2] - oldBase[2]
          );
          changed = true;
        }
      },
      true,
      'set_pivot',
      coalesceKey
    );
    return changed;
  }

  /**
   * Moves the active selection's pivot to a convenient preset (`'center'`, `'bottom'`,
   * or `'reset'`) while keeping its world geometry stationary.
   */
  applySelectedPivotPreset(preset: PivotPresetKind): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    const hole = this.getActiveHole();
    if (!hole || isSelectionLocked(hole, sel)) return false;

    const r3 = (v: number): number => Number(v.toFixed(3));
    const computeLocalOriginWorld = (
      position: Vec3Tuple,
      pivot: Vec3Tuple | undefined,
      yawDeg: number,
      pitchDeg: number,
      rollDeg: number
    ): Vec3Tuple => {
      if (!pivot) return [position[0], position[1], position[2]];
      const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = eulerYXZMatrix3(
        yawDeg,
        pitchDeg,
        rollDeg
      );
      return [
        r3(position[0] - (r00 * pivot[0] + r01 * pivot[1] + r02 * pivot[2])),
        r3(position[1] - (r10 * pivot[0] + r11 * pivot[1] + r12 * pivot[2])),
        r3(position[2] - (r20 * pivot[0] + r21 * pivot[1] + r22 * pivot[2])),
      ];
    };

    if (sel.kind === 'solid') {
      const solid = hole.solids?.find((s) => s.id === sel.id);
      if (!solid) return false;
      if (preset === 'center') {
        return this.setSelectedPivotWorld(getSolidCenter(solid));
      }
      // Both 'bottom' and 'reset' return a solid's pivot to its bottom-center local origin.
      return this.setSelectedPivotWorld(getSolidBasisWorld(solid).origin);
    }

    if (sel.kind === 'group') {
      const grp = hole.groups?.find((g) => g.id === sel.id);
      if (!grp) return false;
      const desc = collectGroupDescendantIds(hole, grp.id);
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let minY = Infinity;
      let count = 0;
      for (const eid of desc.entityIds) {
        const s = hole.solids?.find((x) => x.id === eid);
        if (s) {
          const b = getSolidBasisWorld(s);
          sx += b.center[0];
          sy += b.center[1];
          sz += b.center[2];
          minY = Math.min(minY, b.origin[1], b.center[1] - s.scale[1] * 0.5);
          count++;
          continue;
        }
        const a = getEntityWorldAnchor(hole, eid);
        if (a) {
          sx += a[0];
          sy += a[1];
          sz += a[2];
          minY = Math.min(minY, a[1]);
          count++;
        }
      }
      if (count === 0) return false;
      const cx = r3(sx / count);
      const cy = r3(sy / count);
      const cz = r3(sz / count);
      if (preset === 'bottom') {
        return this.setSelectedPivotWorld([cx, r3(minY), cz]);
      }
      return this.setSelectedPivotWorld([cx, cy, cz]);
    }

    if (sel.kind === 'piece') {
      const p = hole.pieces.find((x) => x.id === sel.id);
      if (!p) return false;
      if (preset === 'center') {
        const built = buildModularPiece(p);
        if (built.surfaceTriangles.length > 0) {
          let minX = Infinity,
            minY = Infinity,
            minZ = Infinity;
          let maxX = -Infinity,
            maxY = -Infinity,
            maxZ = -Infinity;
          for (const tri of built.surfaceTriangles) {
            for (const v of [tri.a, tri.b, tri.c]) {
              if (v[0] < minX) minX = v[0];
              if (v[1] < minY) minY = v[1];
              if (v[2] < minZ) minZ = v[2];
              if (v[0] > maxX) maxX = v[0];
              if (v[1] > maxY) maxY = v[1];
              if (v[2] > maxZ) maxZ = v[2];
            }
          }
          return this.setSelectedPivotWorld([
            r3((minX + maxX) * 0.5),
            r3((minY + maxY) * 0.5),
            r3((minZ + maxZ) * 0.5),
          ]);
        }
      }
      return this.setSelectedPivotWorld(
        computeLocalOriginWorld(p.position, p.pivot, p.yawDeg, 0, 0)
      );
    }

    if (sel.kind === 'obstacle') {
      const obs = hole.obstacles.find((x) => x.id === sel.id);
      if (!obs || obs.kind === 'sliding_gate') return false;
      const origin = computeLocalOriginWorld(
        obs.position,
        obs.pivot,
        obs.yawDeg,
        obs.pitchDeg ?? 0,
        obs.rollDeg ?? 0
      );
      if (preset === 'center') {
        const [, r01, , , r11, , , r21] = eulerYXZMatrix3(
          obs.yawDeg,
          obs.pitchDeg ?? 0,
          obs.rollDeg ?? 0
        );
        const halfH = Math.max(0.2, (obs.height ?? 0.9) * 0.5);
        return this.setSelectedPivotWorld([
          r3(origin[0] + r01 * halfH),
          r3(origin[1] + r11 * halfH),
          r3(origin[2] + r21 * halfH),
        ]);
      }
      return this.setSelectedPivotWorld(origin);
    }

    if (sel.kind === 'prop') {
      const pr = hole.props.find((x) => x.id === sel.id);
      if (!pr) return false;
      const origin = computeLocalOriginWorld(
        pr.position,
        pr.pivot,
        pr.yawDeg ?? 0,
        pr.pitchDeg ?? 0,
        pr.rollDeg ?? 0
      );
      if (preset === 'center') {
        const [, r01, , , r11, , , r21] = eulerYXZMatrix3(
          pr.yawDeg ?? 0,
          pr.pitchDeg ?? 0,
          pr.rollDeg ?? 0
        );
        const sy = Array.isArray(pr.scale) ? pr.scale[1] : (pr.scale ?? 1);
        const halfH = Math.max(0.25, sy * 0.55);
        return this.setSelectedPivotWorld([
          r3(origin[0] + r01 * halfH),
          r3(origin[1] + r11 * halfH),
          r3(origin[2] + r21 * halfH),
        ]);
      }
      return this.setSelectedPivotWorld(origin);
    }

    if (sel.kind === 'polygon') {
      const poly = hole.polygons.find((x) => x.id === sel.id);
      if (!poly) return false;
      if (preset === 'center') {
        const c = getPolygonCentroidWorld(poly);
        if (hasActiveMotionPath(poly.motion)) {
          return this.setSelectedPivotWorld(c);
        }
        if (!poly.pivot) return false;
        this.mutateCourse((_, h) => {
          const targetPoly = h.polygons.find((x) => x.id === sel.id);
          if (targetPoly) delete targetPoly.pivot;
        }, true, 'reset_pivot');
        return true;
      }
      if (!poly.pivot) return false;
      this.mutateCourse((_, h) => {
        const targetPoly = h.polygons.find((x) => x.id === sel.id);
        if (!targetPoly || !targetPoly.pivot) return;
        const oldBase = getPolygonPivotWorld(targetPoly);
        delete targetPoly.pivot;
        translateMotionPath(
          targetPoly.motion,
          targetPoly.position[0] - oldBase[0],
          targetPoly.position[1] - oldBase[1],
          targetPoly.position[2] - oldBase[2]
        );
      }, true, 'reset_pivot');
      return true;
    }

    if (sel.kind === 'spline') {
      const sp = hole.splines.find((x) => x.id === sel.id);
      if (!sp || sp.points.length === 0) return false;
      if (preset === 'center') {
        const c = getSplineCentroid(sp);
        if (hasActiveMotionPath(sp.motion)) {
          return this.setSelectedPivotWorld(c);
        }
        if (!sp.pivot) return false;
        this.mutateCourse((_, h) => {
          const targetSp = h.splines.find((x) => x.id === sel.id);
          if (targetSp) delete targetSp.pivot;
        }, true, 'reset_pivot');
        return true;
      }
      if (!sp.pivot) return false;
      this.mutateCourse((_, h) => {
        const targetSp = h.splines.find((x) => x.id === sel.id);
        if (!targetSp || !targetSp.pivot || targetSp.points.length === 0) return;
        const oldBase: Vec3Tuple = [...targetSp.pivot];
        delete targetSp.pivot;
        translateMotionPath(
          targetSp.motion,
          targetSp.points[0].position[0] - oldBase[0],
          targetSp.points[0].position[1] - oldBase[1],
          targetSp.points[0].position[2] - oldBase[2]
        );
      }, true, 'reset_pivot');
      return true;
    }

    if (sel.kind === 'bumper') {
      const bm = hole.bumpers?.find((x) => x.id === sel.id);
      if (!bm || bm.points.length === 0) return false;
      if (preset === 'center') {
        const c = getBumperCentroid(bm);
        if (hasActiveMotionPath(bm.motion)) {
          return this.setSelectedPivotWorld(c);
        }
        if (!bm.pivot) return false;
        this.mutateCourse((_, h) => {
          const targetBm = h.bumpers?.find((x) => x.id === sel.id);
          if (targetBm) delete targetBm.pivot;
        }, true, 'reset_pivot');
        return true;
      }
      if (!bm.pivot) return false;
      this.mutateCourse((_, h) => {
        const targetBm = h.bumpers?.find((x) => x.id === sel.id);
        if (!targetBm || !targetBm.pivot || targetBm.points.length === 0) return;
        const oldBase: Vec3Tuple = [...targetBm.pivot];
        delete targetBm.pivot;
        translateMotionPath(
          targetBm.motion,
          targetBm.points[0][0] - oldBase[0],
          targetBm.points[0][1] - oldBase[1],
          targetBm.points[0][2] - oldBase[2]
        );
      }, true, 'reset_pivot');
      return true;
    }

    return false;
  }

  /**
   * Inspector mutation helper: updates numeric/boolean/string fields on the active selection.
   */
  updateSelected(
    patch: Record<string, number | boolean | string | null>
  ): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    let updated = false;

    const num = (key: string): number | undefined => {
      const v = patch[key];
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    };
    const bool = (key: string): boolean | undefined => {
      const v = patch[key];
      return typeof v === 'boolean' ? v : undefined;
    };
    const str = (key: string): string | undefined => {
      const v = patch[key];
      return typeof v === 'string' ? v : undefined;
    };
    const applyOptionalColor = (target: { color?: string }): void => {
      if (patch.color === null || patch.color === '') {
        delete target.color;
      } else if (
        typeof patch.color === 'string' &&
        /^#[0-9a-fA-F]{6}$/.test(patch.color)
      ) {
        target.color = patch.color;
      }
    };

    const patchKeys = Object.keys(patch)
      .filter((k) => patch[k] !== undefined)
      .sort()
      .join(',');
    const selTargetKey =
      this.multiSelection.length > 1 &&
      this.multiSelection.every((ms) => isSubPointSelection(ms))
        ? this.multiSelection
            .map((ms) => `${ms.kind}:${ms.id}:${ms.subIndex ?? ''}`)
            .sort()
            .join('|')
        : `${sel.kind}:${sel.id}:${sel.subIndex ?? ''}`;
    const selCoalesceKey = patchKeys
      ? `sel:${this.activeHoleIndex}:${selTargetKey}:${patchKeys}`
      : undefined;

    this.mutateCourse(
      (_, hole) => {
        if (
          this.multiSelection.length > 1 &&
          this.multiSelection.every((ms) => isSubPointSelection(ms))
        ) {
        const smooth = bool('smooth');
        const y = num('y');
        const width = num('width');
        const bankDeg = num('bankDeg');
        for (const ms of this.multiSelection) {
          if (ms.subIndex === undefined || isSelectionLocked(hole, ms)) continue;
          if (ms.kind === 'polygon_vertex') {
            const poly = hole.polygons.find((p) => p.id === ms.id);
            const v = poly?.vertices[ms.subIndex];
            if (!v) continue;
            if (smooth !== undefined) {
              if (smooth) v.smooth = true;
              else delete v.smooth;
              updated = true;
            }
            if (y !== undefined) {
              if (Math.abs(y) < 0.002) delete v.y;
              else v.y = Number(y.toFixed(3));
              updated = true;
            }
          } else if (ms.kind === 'polygon_interior') {
            const poly = hole.polygons.find((p) => p.id === ms.id);
            const ip = poly?.interiorPoints?.[ms.subIndex];
            if (!ip) continue;
            if (smooth !== undefined) {
              if (smooth) ip.smooth = true;
              else delete ip.smooth;
              updated = true;
            }
            if (y !== undefined) {
              if (Math.abs(y) < 0.002) delete ip.y;
              else ip.y = Number(y.toFixed(3));
              updated = true;
            }
          } else if (ms.kind === 'spline_point') {
            const sp = hole.splines.find((s) => s.id === ms.id);
            const pt = sp?.points[ms.subIndex];
            if (!pt) continue;
            if (y !== undefined) {
              pt.position[1] = Number(y.toFixed(3));
              updated = true;
            }
            if (width !== undefined) {
              pt.width = Math.max(0.25, Math.min(8, Number(width.toFixed(3))));
              updated = true;
            }
            if (bankDeg !== undefined) {
              pt.bankDeg = Math.max(-65, Math.min(65, bankDeg));
              updated = true;
            }
          } else if (ms.kind === 'bumper_point') {
            const bm = hole.bumpers?.find((b) => b.id === ms.id);
            const pt = bm?.points[ms.subIndex];
            if (pt && y !== undefined) {
              pt[1] = Number(y.toFixed(3));
              updated = true;
            }
          }
        }
        return;
      }

      const anchorOwnerId = this.getWholeObjectAnchorId(sel, hole);
      const beforeFrame = anchorOwnerId
        ? captureAnchorFrame(hole, anchorOwnerId)
        : null;
      if (sel.kind === 'tee') {
        const x = num('x');
        const y = num('y');
        const z = num('z');
        const yawDeg = num('yawDeg');
        if (x !== undefined) hole.tee.position[0] = x;
        if (y !== undefined) hole.tee.position[1] = y;
        if (z !== undefined) hole.tee.position[2] = z;
        if (yawDeg !== undefined) hole.tee.yawDeg = yawDeg;
        updated = true;
      } else if (sel.kind === 'cup') {
        const cup = hole.cups.find((c) => c.id === sel.id) ?? hole.cups[0];
        if (cup) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const flagColor = str('flagColor');
          if (x !== undefined) cup.position[0] = x;
          if (y !== undefined) cup.position[1] = y;
          if (z !== undefined) cup.position[2] = z;
          if (flagColor !== undefined) cup.flagColor = flagColor;
          updated = true;
        }
      } else if (sel.kind === 'piece') {
        const p = hole.pieces.find((item) => item.id === sel.id);
        if (p) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const yawDeg = num('yawDeg');
          const length = num('length');
          const width = num('width');
          const deltaY = num('deltaY');
          const peakHeight = num('peakHeight');
          const radius = num('radius');
          const angleDeg = num('angleDeg');
          const entryAngleDeg = num('entryAngleDeg');
          const exitAngleDeg = num('exitAngleDeg');
          const skew = num('skew');
          const bankDeg = num('bankDeg');
          const startBankDeg = num('startBankDeg');
          const endBankDeg = num('endBankDeg');
          const slopeProfile = str('slopeProfile');
          const trackShape = str('trackShape');
          const surface = str('surface');
          if (x !== undefined) p.position[0] = x;
          if (y !== undefined) p.position[1] = y;
          if (z !== undefined) p.position[2] = z;
          if (yawDeg !== undefined) p.yawDeg = yawDeg;
          if (length !== undefined) {
            p.length = Math.max(0.5, length);
            if (p.kind !== 'green_pad') {
              delete p.radius;
            }
          }
          if (width !== undefined) p.width = Math.max(0.6, width);
          if (deltaY !== undefined) p.deltaY = deltaY;
          if (peakHeight !== undefined) p.peakHeight = peakHeight;
          if (radius !== undefined) {
            p.radius = Math.max(0.8, radius);
            if (p.kind !== 'green_pad') {
              delete p.length;
            }
          }
          if (angleDeg !== undefined) {
            const prevAngle = p.angleDeg ?? (p.kind === 'curve' ? 90 : 0);
            if (
              p.length === undefined &&
              p.radius !== undefined &&
              Math.abs(prevAngle) > 0.5
            ) {
              // Convert legacy radius-only curve smoothly into length-preserving arc
              p.length = Number(
                (p.radius * ((Math.abs(prevAngle) * Math.PI) / 180)).toFixed(2)
              );
              delete p.radius;
            }
            p.angleDeg = Math.max(-360, Math.min(360, angleDeg));
          }
          if (entryAngleDeg !== undefined) {
            const clampedEntry = Math.max(-360, Math.min(720, entryAngleDeg));
            if (Math.abs(clampedEntry) < 1e-4) {
              delete p.entryAngleDeg;
            } else {
              p.entryAngleDeg = Number(clampedEntry.toFixed(1));
              delete p.slopeProfile;
            }
          }
          if (exitAngleDeg !== undefined) {
            const clampedExit = Math.max(-360, Math.min(720, exitAngleDeg));
            if (Math.abs(clampedExit) < 1e-4) {
              delete p.exitAngleDeg;
            } else {
              p.exitAngleDeg = Number(clampedExit.toFixed(1));
              delete p.slopeProfile;
            }
          }
          if (trackShape !== undefined && p.kind !== 'green_pad') {
            delete p.slopeProfile;
            delete p.peakHeight;
            if (trackShape === 'flat') {
              delete p.entryAngleDeg;
              delete p.exitAngleDeg;
              delete p.skew;
              p.deltaY = 0;
            } else if (trackShape === 'jump') {
              p.entryAngleDeg = 0;
              p.exitAngleDeg = 35;
              p.deltaY = 0;
              if (!p.length || p.length > 4) p.length = 2.4;
              if (p.thickness === undefined) p.thickness = 0.22;
            } else if (trackShape === 'crest') {
              const curEntry = p.entryAngleDeg ?? 35;
              p.entryAngleDeg = Math.abs(curEntry) > 0.5 ? curEntry : 35;
              delete p.exitAngleDeg;
              p.deltaY = 0;
              if (p.thickness === undefined) p.thickness = 0.22;
            } else if (trackShape === 'arch') {
              p.entryAngleDeg = 24;
              p.exitAngleDeg = -24;
              p.deltaY = 0;
              if (!p.length || p.length < 2) p.length = 3.2;
              if (p.thickness === undefined) p.thickness = 0.22;
            } else if (trackShape === 'loop') {
              p.entryAngleDeg = 0;
              p.exitAngleDeg = 360;
              p.deltaY = 0;
              p.length = 7.5;
              p.skew = Number(((p.width ?? 1.4) + 0.35).toFixed(2));
              p.surface = 'wood_bumper';
              p.thickness = 0.22;
            }
          }
          if (skew !== undefined) {
            const clampedSkew = Math.max(-24, Math.min(24, skew));
            if (Math.abs(clampedSkew) < 1e-4) {
              delete p.skew;
            } else {
              p.skew = Number(clampedSkew.toFixed(2));
            }
          }
          if (bankDeg !== undefined) {
            p.bankDeg = Math.max(-85, Math.min(85, bankDeg));
          }
          if (patch.startBankDeg === null) {
            delete p.startBankDeg;
          } else if (startBankDeg !== undefined) {
            p.startBankDeg = Math.max(-85, Math.min(85, startBankDeg));
          }
          if (patch.endBankDeg === null) {
            delete p.endBankDeg;
          } else if (endBankDeg !== undefined) {
            p.endBankDeg = Math.max(-85, Math.min(85, endBankDeg));
          }
          if (
            slopeProfile === 'smooth' ||
            slopeProfile === 'linear' ||
            slopeProfile === 'launch_quarter' ||
            slopeProfile === 'hill'
          ) {
            p.slopeProfile = slopeProfile;
            if (slopeProfile === 'hill' && p.peakHeight === undefined) {
              p.peakHeight = 0.35;
            } else if (
              slopeProfile === 'launch_quarter' &&
              Math.abs(p.deltaY ?? 0) < 0.05
            ) {
              p.deltaY = 0.6;
            }
          }
          if (surface !== undefined) {
            p.surface = surface as typeof p.surface;
          }
          const bumperMaterial = str('bumperMaterial');
          if (
            bumperMaterial === 'wood_bumper' ||
            bumperMaterial === 'stone' ||
            bumperMaterial === 'elastic_bumper'
          ) {
            p.bumperMaterial = bumperMaterial;
          }
          const walkwaySupports = bool('walkwaySupports');
          if (walkwaySupports !== undefined) {
            p.walkwaySupports = walkwaySupports;
          }
          const walkwayRailings = bool('walkwayRailings');
          if (walkwayRailings !== undefined) {
            p.walkwayRailings = walkwayRailings;
          }
          for (const [key, field] of [
            ['railNorth', 'bumperFront'],
            ['railSouth', 'bumperBack'],
            ['railEast', 'bumperRight'],
            ['railWest', 'bumperLeft'],
          ] as const) {
            const mode = str(key);
            if (mode === 'auto') {
              delete p[field];
            } else if (mode === 'on') {
              p[field] = true;
            } else if (mode === 'off') {
              p[field] = false;
            }
          }
          for (const flag of [
            'bumperLeft',
            'bumperRight',
            'bumperFront',
            'bumperBack',
            'bumperInner',
            'bumperOuter',
          ] as const) {
            const b = bool(flag);
            if (b !== undefined) {
              p[flag] = b;
              const defH = p.bumperHeight ?? 0.12;
              if (flag === 'bumperLeft') p.bumperLeftHeight = b ? defH : 0;
              else if (flag === 'bumperRight')
                p.bumperRightHeight = b ? defH : 0;
              else if (flag === 'bumperBack') p.bumperBackHeight = b ? defH : 0;
              else if (flag === 'bumperFront')
                p.bumperFrontHeight = b ? defH : 0;
            }
          }
          const bumperHeight = num('bumperHeight');
          const thickness = num('thickness');
          const bumperLeftHeight = num('bumperLeftHeight');
          const bumperRightHeight = num('bumperRightHeight');
          const bumperBackHeight = num('bumperBackHeight');
          const bumperFrontHeight = num('bumperFrontHeight');
          if (bumperHeight !== undefined) {
            const h = Math.max(0, Math.min(1.2, bumperHeight));
            p.bumperHeight = Number(h.toFixed(3));
            if (p.kind === 'green_pad') p.bumperOuter = h > 0.001;
          }
          if (thickness !== undefined) {
            p.thickness = Number(
              Math.max(0, Math.min(12.0, thickness)).toFixed(3)
            );
          }
          if (bumperLeftHeight !== undefined) {
            const h = Math.max(0, Math.min(1.2, bumperLeftHeight));
            p.bumperLeftHeight = Number(h.toFixed(3));
            p.bumperLeft = h > 0.001;
          }
          if (bumperRightHeight !== undefined) {
            const h = Math.max(0, Math.min(1.2, bumperRightHeight));
            p.bumperRightHeight = Number(h.toFixed(3));
            p.bumperRight = h > 0.001;
          }
          if (bumperBackHeight !== undefined) {
            const h = Math.max(0, Math.min(1.2, bumperBackHeight));
            p.bumperBackHeight = Number(h.toFixed(3));
            p.bumperBack = h > 0.001;
          }
          if (bumperFrontHeight !== undefined) {
            const h = Math.max(0, Math.min(1.2, bumperFrontHeight));
            p.bumperFrontHeight = Number(h.toFixed(3));
            p.bumperFront = h > 0.001;
          }
          const bottomCap = bool('bottomCap');
          if (bottomCap !== undefined) {
            p.bottomCap = bottomCap;
          }
          const walkable = bool('walkable');
          if (walkable !== undefined) {
            if (walkable) delete p.walkable;
            else p.walkable = false;
          }
          const openMode = str('openEdgesMode');
          if (openMode === 'entry') {
            p.openEdges = [1];
            p.bumperOuter = true;
          } else if (openMode === 'all_closed') {
            p.openEdges = [];
            p.bumperOuter = true;
          } else if (openMode === 'all_open') {
            p.bumperOuter = false;
          }
          applyOptionalColor(p);
          updated = true;
        }
      } else if (sel.kind === 'spline' || sel.kind === 'spline_point') {
        const sp = hole.splines.find((item) => item.id === sel.id);
        if (sp) {
          applyOptionalColor(sp);
          const surface = str('surface');
          const startCap = bool('startCapBumper');
          const endCap = bool('endCapBumper');
          const startMouth = str('startMouth');
          const endMouth = str('endMouth');
          const allRails = bool('allRails');
          const allFillAngleDeg = num('allFillAngleDeg');
          const bottomCap = bool('bottomCap');
          const spThickness = num('thickness');
          const spBumperH = num('bumperHeight');
          if (surface !== undefined) sp.surface = surface as typeof sp.surface;
          if (startCap !== undefined) {
            sp.startCapBumper = startCap;
            sp.startMouth = startCap ? 'closed' : 'shaped';
          }
          if (endCap !== undefined) {
            sp.endCapBumper = endCap;
            sp.endMouth = endCap ? 'closed' : 'shaped';
          }
          if (
            startMouth === 'shaped' ||
            startMouth === 'ledge' ||
            startMouth === 'open' ||
            startMouth === 'closed'
          ) {
            sp.startMouth = startMouth as SplineMouthKind;
            sp.startCapBumper = startMouth === 'closed';
          }
          if (
            endMouth === 'shaped' ||
            endMouth === 'ledge' ||
            endMouth === 'open' ||
            endMouth === 'closed'
          ) {
            sp.endMouth = endMouth as SplineMouthKind;
            sp.endCapBumper = endMouth === 'closed';
          }
          if (bottomCap !== undefined) sp.bottomCap = bottomCap;
          if (spThickness !== undefined) {
            sp.thickness = Number(
              Math.max(0, Math.min(12.0, spThickness)).toFixed(3)
            );
          }
          if (spBumperH !== undefined) {
            sp.bumperHeight = Number(
              Math.max(0, Math.min(1.2, spBumperH)).toFixed(3)
            );
          }
          if (allRails !== undefined) {
            for (const p of sp.points) {
              p.leftBumper = allRails;
              p.rightBumper = allRails;
            }
            if (!allRails) {
              sp.startCapBumper = false;
              sp.endCapBumper = false;
              if (sp.startMouth === 'closed') sp.startMouth = 'shaped';
              if (sp.endMouth === 'closed') sp.endMouth = 'shaped';
            }
          }
          if (allFillAngleDeg !== undefined) {
            const clampedFill = Math.round(
              Math.max(30, Math.min(360, allFillAngleDeg))
            );
            for (const p of sp.points) {
              p.fillAngleDeg = clampedFill;
            }
          }
          const profile = str('profile');
          if (
            profile === 'flat' ||
            profile === 'half_pipe' ||
            profile === 'tube' ||
            profile === 'cliff_ledge' ||
            profile === 'walkway' ||
            profile === 'river'
          ) {
            const prevProfile = sp.profile ?? 'flat';
            sp.profile = profile;
            if (profile === 'walkway' && !sp.surface) {
              sp.surface = 'wood_bumper';
            } else if (profile === 'river') {
              if (
                sp.surface !== 'water' &&
                sp.surface !== 'ice' &&
                sp.surface !== 'lava'
              ) {
                sp.surface = 'water';
              }
              if (sp.recessionDepth === undefined) sp.recessionDepth = 0.45;
              if (sp.flowSpeed === undefined) sp.flowSpeed = 1.0;
              if (!sp.bankStyle) sp.bankStyle = 'terrain';
            } else if (
              (profile === 'tube' || profile === 'half_pipe') &&
              prevProfile !== profile
            ) {
              const targetFill = profile === 'tube' ? 360 : 180;
              for (const p of sp.points) {
                p.fillAngleDeg = targetFill;
              }
            }
          }
          const spRecessionDepth = num('recessionDepth');
          if (spRecessionDepth !== undefined) {
            sp.recessionDepth = Number(
              Math.max(0.1, Math.min(3.0, spRecessionDepth)).toFixed(3)
            );
          }
          const spFlowSpeed = num('flowSpeed');
          if (spFlowSpeed !== undefined) {
            sp.flowSpeed = Number(
              Math.max(0, Math.min(3.5, spFlowSpeed)).toFixed(2)
            );
          }
          const spBankStyle = str('bankStyle');
          if (
            spBankStyle === 'terrain' ||
            spBankStyle === 'rock_wall' ||
            spBankStyle === 'none'
          ) {
            sp.bankStyle = spBankStyle;
          }
          const walkwaySupports = bool('walkwaySupports');
          if (walkwaySupports !== undefined) sp.walkwaySupports = walkwaySupports;
          const walkwayRailings = bool('walkwayRailings');
          if (walkwayRailings !== undefined) sp.walkwayRailings = walkwayRailings;
          const walkwayStairs = bool('walkwayStairs');
          if (walkwayStairs !== undefined) sp.walkwayStairs = walkwayStairs;
          const walkwayGroundBorder = str('walkwayGroundBorder');
          if (
            walkwayGroundBorder === 'none' ||
            walkwayGroundBorder === 'bumper' ||
            walkwayGroundBorder === 'rock_wall'
          ) {
            sp.walkwayGroundBorder = walkwayGroundBorder;
          }
          const entryHole = bool('entryHole');
          if (entryHole !== undefined) {
            sp.entryHole = entryHole;
            if (entryHole && !sp.entryHoleRadius) {
              sp.entryHoleRadius = 0.078;
            }
          }
          const entryHoleRadius = num('entryHoleRadius');
          if (entryHoleRadius !== undefined) {
            sp.entryHoleRadius = Math.max(0.055, Math.min(0.16, entryHoleRadius));
          }
          const spWalkable = bool('walkable');
          if (spWalkable !== undefined) {
            if (spWalkable) delete sp.walkable;
            else sp.walkable = false;
          }
          const spBumperMat = str('bumperMaterial');
          if (
            spBumperMat === 'wood_bumper' ||
            spBumperMat === 'stone' ||
            spBumperMat === 'elastic_bumper'
          ) {
            sp.bumperMaterial = spBumperMat;
          }
          if (sel.kind === 'spline_point' && sel.subIndex !== undefined) {
            const pt = sp.points[sel.subIndex];
            if (pt) {
              const x = num('x');
              const y = num('y');
              const z = num('z');
              const width = num('width');
              const bankDeg = num('bankDeg');
              const fillAngleDeg = num('fillAngleDeg');
              const leftBumper = bool('leftBumper');
              const rightBumper = bool('rightBumper');
              const isPipe = isPipeSplineProfile(sp.profile);
              if (x !== undefined) pt.position[0] = x;
              if (y !== undefined) pt.position[1] = y;
              if (z !== undefined) pt.position[2] = z;
              if (width !== undefined) {
                const minW = isPipe ? 0.36 : 0.6;
                pt.width = Math.max(minW, width);
              }
              if (bankDeg !== undefined) {
                const maxBank = isPipe ? 180 : 80;
                pt.bankDeg = Math.max(-maxBank, Math.min(maxBank, bankDeg));
              }
              if (fillAngleDeg !== undefined) {
                pt.fillAngleDeg = Math.round(
                  Math.max(30, Math.min(360, fillAngleDeg))
                );
              }
              if (leftBumper !== undefined) pt.leftBumper = leftBumper;
              if (rightBumper !== undefined) pt.rightBumper = rightBumper;
            }
          }
          updated = true;
        }
      } else if (
        sel.kind === 'polygon' ||
        sel.kind === 'polygon_vertex' ||
        sel.kind === 'polygon_curve' ||
        sel.kind === 'polygon_interior'
      ) {
        const poly = hole.polygons.find((item) => item.id === sel.id);
        if (poly) {
          applyOptionalColor(poly);
          const allRails = bool('allRails');
          if (allRails !== undefined) {
            if (allRails) {
              if ((poly.bumperHeight ?? 0.12) <= 0.001) {
                poly.bumperHeight = 0.12;
              }
              for (const v of poly.vertices) {
                v.bumperToNext = true;
                delete v.wallHeightToNext;
              }
            } else {
              for (const v of poly.vertices) {
                v.bumperToNext = false;
                v.wallHeightToNext = 0;
              }
            }
          }
          if (sel.kind === 'polygon') {
            const x = num('x');
            const y = num('y');
            const z = num('z');
            const thickness = num('thickness');
            const bumperHeight = num('bumperHeight');
            const bottomCap = bool('bottomCap');
            const tiltXDeg = num('tiltXDeg');
            const tiltZDeg = num('tiltZDeg');
            const surface = str('surface');
            const borderStyle = str('borderStyle');
            const bumperMaterial = str('bumperMaterial');
            const recessionDepth = num('recessionDepth');
            const bankStyle = str('bankStyle');
            const fillMaterial = str('fillMaterial');
            const fillElevation = num('fillElevation');
            if (x !== undefined) poly.position[0] = x;
            if (y !== undefined) poly.position[1] = y;
            if (z !== undefined) poly.position[2] = z;
            if (thickness !== undefined) {
              poly.thickness = Math.max(0, Math.min(12.0, thickness));
            }
            if (bumperHeight !== undefined) {
              const nextH = Number(
                Math.max(0, Math.min(1.2, bumperHeight)).toFixed(3)
              );
              for (const v of poly.vertices) {
                const curH = resolvePolygonEdgeWallHeight(poly, v);
                if (curH <= 0.001) {
                  continue;
                }
                if (nextH <= 0.001) {
                  v.bumperToNext = false;
                  v.wallHeightToNext = 0;
                } else {
                  v.bumperToNext = true;
                  delete v.wallHeightToNext;
                }
              }
              poly.bumperHeight = nextH;
            }
            if (bottomCap !== undefined) {
              poly.bottomCap = bottomCap;
            }
            if (tiltXDeg !== undefined) {
              poly.tiltXDeg = Math.max(-65, Math.min(65, tiltXDeg));
            }
            if (tiltZDeg !== undefined) {
              poly.tiltZDeg = Math.max(-65, Math.min(65, tiltZDeg));
            }
            if (borderStyle === 'bumper' || borderStyle === 'rock_wall') {
              poly.borderStyle = borderStyle;
              if (borderStyle === 'bumper' && poly.bumperMaterial === 'stone') {
                poly.bumperMaterial = 'wood_bumper';
              }
            }
            if (
              bumperMaterial === 'wood_bumper' ||
              bumperMaterial === 'stone' ||
              bumperMaterial === 'elastic_bumper'
            ) {
              poly.bumperMaterial = bumperMaterial;
            }
            if (recessionDepth !== undefined) {
              const clamped = Math.max(0, Math.min(4.0, recessionDepth));
              if (
                clamped <= 0.005 &&
                poly.surface !== 'water' &&
                poly.surface !== 'lava'
              ) {
                delete poly.recessionDepth;
              } else {
                poly.recessionDepth = Number(clamped.toFixed(3));
              }
            }
            if (
              bankStyle === 'terrain' ||
              bankStyle === 'rock_wall' ||
              bankStyle === 'none'
            ) {
              poly.bankStyle = bankStyle;
            }
            if (surface !== undefined) {
              poly.surface = surface as typeof poly.surface;
              if (surface === 'water' || surface === 'lava') {
                if (poly.recessionDepth === undefined) {
                  poly.recessionDepth = 0.55;
                }
                if (!poly.bankStyle) {
                  poly.bankStyle =
                    surface === 'lava' ? 'rock_wall' : 'terrain';
                }
                poly.thickness = Math.max(0.2, poly.recessionDepth);
              } else if (
                surface === 'sand' ||
                surface === 'boost' ||
                (surface === 'ice' && (poly.recessionDepth ?? 0) <= 0.01)
              ) {
                poly.thickness = 0;
              }
            }
            if (fillMaterial === 'none') {
              delete poly.fillMaterial;
              delete poly.fillElevation;
            } else if (
              fillMaterial === 'water' ||
              fillMaterial === 'ice' ||
              fillMaterial === 'lava'
            ) {
              poly.fillMaterial = fillMaterial;
              if (typeof poly.fillElevation !== 'number') {
                poly.fillElevation = Number((poly.position[1] - 0.18).toFixed(3));
              }
            }
            if (fillElevation !== undefined) {
              poly.fillElevation = Number(fillElevation.toFixed(3));
            }
            const polyWalkable = bool('walkable');
            if (polyWalkable !== undefined) {
              if (polyWalkable) delete poly.walkable;
              else poly.walkable = false;
            }
          } else if (sel.kind === 'polygon_curve' && sel.subIndex !== undefined) {
            const v = poly.vertices[sel.subIndex];
            if (v) {
              const cx = num('cx');
              const cz = num('cz');
              const bumperToNext = bool('bumperToNext');
              const skirtToNext = bool('skirtToNext');
              const wallHeightToNext = num('wallHeightToNext');
              const skirtHeightToNext = num('skirtHeightToNext');
              const borderStyleToNext = str('borderStyleToNext');
              if (cx !== undefined || cz !== undefined) {
                const cur = v.curveControl ?? [v.x, v.z];
                v.curveControl = [
                  cx !== undefined
                    ? Number((cx - poly.position[0]).toFixed(3))
                    : cur[0],
                  cz !== undefined
                    ? Number((cz - poly.position[2]).toFixed(3))
                    : cur[1],
                ];
              }
              if (bumperToNext !== undefined) {
                v.bumperToNext = bumperToNext;
                if (bumperToNext) {
                  if ((poly.bumperHeight ?? 0.12) > 0.001) {
                    delete v.wallHeightToNext;
                  } else {
                    v.wallHeightToNext = 0.12;
                  }
                } else {
                  v.wallHeightToNext = 0;
                }
              }
              if (skirtToNext !== undefined) {
                v.skirtHeightToNext = skirtToNext
                  ? Math.max(0.1, poly.thickness ?? 0.4)
                  : 0;
              }
              if (wallHeightToNext !== undefined) {
                const clamped = Math.max(0, Math.min(1.2, wallHeightToNext));
                v.wallHeightToNext = Number(clamped.toFixed(3));
                v.bumperToNext = clamped > 0.001;
              }
              if (skirtHeightToNext !== undefined) {
                const clamped = Math.max(0, Math.min(4.0, skirtHeightToNext));
                v.skirtHeightToNext = Number(clamped.toFixed(3));
              }
              if (borderStyleToNext === 'inherit') {
                delete v.borderStyleToNext;
              } else if (
                borderStyleToNext === 'bumper' ||
                borderStyleToNext === 'rock_wall'
              ) {
                v.borderStyleToNext = borderStyleToNext;
              }
            }
          } else if (sel.kind === 'polygon_interior' && sel.subIndex !== undefined) {
            const ip = poly.interiorPoints?.[sel.subIndex];
            if (ip) {
              const x = num('x');
              const y = num('y');
              const z = num('z');
              const smooth = bool('smooth');
              if (x !== undefined) ip.x = Number((x - poly.position[0]).toFixed(3));
              if (z !== undefined) ip.z = Number((z - poly.position[2]).toFixed(3));
              if (y !== undefined) {
                const tiltXSlope = Math.tan(
                  (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
                );
                const tiltZSlope = Math.tan(
                  (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
                );
                const planeY =
                  poly.position[1] + ip.x * tiltXSlope + ip.z * tiltZSlope;
                const relY = Number((y - planeY).toFixed(3));
                if (Math.abs(relY) < 0.002) {
                  delete ip.y;
                } else {
                  ip.y = relY;
                }
              }
              if (smooth !== undefined) {
                if (smooth) ip.smooth = true;
                else delete ip.smooth;
              }
            }
          } else if (sel.subIndex !== undefined) {
            const v = poly.vertices[sel.subIndex];
            if (v) {
              const x = num('x');
              const y = num('y');
              const z = num('z');
              const smooth = bool('smooth');
              const bumperToNext = bool('bumperToNext');
              const skirtToNext = bool('skirtToNext');
              const wallHeightToNext = num('wallHeightToNext');
              const skirtHeightToNext = num('skirtHeightToNext');
              const borderStyleToNext = str('borderStyleToNext');
              if (x !== undefined) v.x = Number((x - poly.position[0]).toFixed(3));
              if (y !== undefined) v.y = Number((y - poly.position[1]).toFixed(3));
              if (z !== undefined) v.z = Number((z - poly.position[2]).toFixed(3));
              if (smooth !== undefined) {
                if (smooth) v.smooth = true;
                else delete v.smooth;
              }
              if (bumperToNext !== undefined) {
                v.bumperToNext = bumperToNext;
                if (bumperToNext) {
                  if ((poly.bumperHeight ?? 0.12) > 0.001) {
                    delete v.wallHeightToNext;
                  } else {
                    v.wallHeightToNext = 0.12;
                  }
                } else {
                  v.wallHeightToNext = 0;
                }
              }
              if (skirtToNext !== undefined) {
                v.skirtHeightToNext = skirtToNext
                  ? Math.max(0.1, poly.thickness ?? 0.4)
                  : 0;
              }
              if (wallHeightToNext !== undefined) {
                const clamped = Math.max(0, Math.min(1.2, wallHeightToNext));
                v.wallHeightToNext = Number(clamped.toFixed(3));
                v.bumperToNext = clamped > 0.001;
              }
              if (skirtHeightToNext !== undefined) {
                const clamped = Math.max(0, Math.min(4.0, skirtHeightToNext));
                v.skirtHeightToNext = Number(clamped.toFixed(3));
              }
              if (borderStyleToNext === 'inherit') {
                delete v.borderStyleToNext;
              } else if (
                borderStyleToNext === 'bumper' ||
                borderStyleToNext === 'rock_wall'
              ) {
                v.borderStyleToNext = borderStyleToNext;
              }
            }
          }
          updated = true;
        }
      } else if (sel.kind === 'bumper' || sel.kind === 'bumper_point') {
        const bm = hole.bumpers?.find((item) => item.id === sel.id);
        if (bm) {
          applyOptionalColor(bm);
          const kind = str('kind');
          const material = str('material');
          const width = num('width');
          const height = num('height');
          const closed = bool('closed');
          if (kind === 'line' || kind === 'spline') bm.kind = kind;
          if (material === 'wood_bumper' || material === 'stone') {
            bm.material = material;
          }
          if (width !== undefined) bm.width = Math.max(0.06, Math.min(0.4, width));
          if (height !== undefined) bm.height = Math.max(0.06, Math.min(0.5, height));
          if (closed !== undefined) bm.closed = closed;
          if (sel.kind === 'bumper_point' && sel.subIndex !== undefined) {
            const pt = bm.points[sel.subIndex];
            if (pt) {
              const x = num('x');
              const y = num('y');
              const z = num('z');
              if (x !== undefined) pt[0] = x;
              if (y !== undefined) pt[1] = y;
              if (z !== undefined) pt[2] = z;
            }
          }
          updated = true;
        }
      } else if (
        sel.kind === 'wall_opening' ||
        sel.kind === 'wall_opening_a' ||
        sel.kind === 'wall_opening_b'
      ) {
        const op = hole.wallOpenings?.find((item) => item.id === sel.id);
        if (op) {
          const ax = num('ax');
          const az = num('az');
          const bx = num('bx');
          const bz = num('bz');
          if (ax !== undefined) op.pointA[0] = ax;
          if (az !== undefined) op.pointA[2] = az;
          if (bx !== undefined) op.pointB[0] = bx;
          if (bz !== undefined) op.pointB[2] = bz;
          updated = true;
        }
      } else if (sel.kind === 'elevation' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((item) => item.id === sel.id);
        const node = poly?.elevationNodes?.[sel.subIndex];
        if (poly && node) {
          const x = num('x');
          const z = num('z');
          const deltaY = num('deltaY');
          const radius = num('radius');
          const falloff = str('falloff');
          if (x !== undefined) node.x = Number((x - poly.position[0]).toFixed(3));
          if (z !== undefined) node.z = Number((z - poly.position[2]).toFixed(3));
          if (deltaY !== undefined) node.deltaY = Math.max(-0.8, Math.min(1.5, deltaY));
          if (radius !== undefined) node.radius = Math.max(0.35, Math.min(4.5, radius));
          if (
            falloff === 'smoothstep' ||
            falloff === 'cone' ||
            falloff === 'flat_top'
          ) {
            node.falloff = falloff;
          }
          updated = true;
        }
      } else if (sel.kind === 'hole_elevation' && sel.subIndex !== undefined) {
        const node = hole.elevationNodes?.[sel.subIndex];
        if (node) {
          const x = num('x');
          const z = num('z');
          const deltaY = num('deltaY');
          const radius = num('radius');
          const falloff = str('falloff');
          const affectGreen = bool('affectGreen');
          const affectIsland = bool('affectIsland');
          if (x !== undefined) node.x = x;
          if (z !== undefined) node.z = z;
          if (deltaY !== undefined) node.deltaY = Math.max(-1.2, Math.min(1.8, deltaY));
          if (radius !== undefined) node.radius = Math.max(0.35, Math.min(5.0, radius));
          if (
            falloff === 'smoothstep' ||
            falloff === 'cone' ||
            falloff === 'flat_top'
          ) {
            node.falloff = falloff;
          }
          if (affectGreen !== undefined) node.affectGreen = affectGreen;
          if (affectIsland !== undefined) node.affectIsland = affectIsland;
          updated = true;
        }
      } else if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
        const obs = hole.obstacles.find((item) => item.id === sel.id);
        if (obs) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const yawDeg = num('yawDeg');
          const pitchDeg = num('pitchDeg');
          const rollDeg = num('rollDeg');
          const speed = num('speed');
          const phaseOffset = num('phaseOffset');
          const amplitude = num('amplitude');
          const gateRatio = num('gateRatio');
          const radius = num('radius');
          const height = num('height');
          const sizeX = num('sizeX');
          const sizeY = num('sizeY');
          const sizeZ = num('sizeZ');
          const material = str('material');
          if (
            material === 'fairway' ||
            material === 'wood_bumper' ||
            material === 'elastic_bumper' ||
            material === 'stone' ||
            material === 'ice' ||
            material === 'sand'
          ) {
            obs.material = material;
          }

          if (
            sel.kind === 'obstacle_point' &&
            sel.subIndex !== undefined &&
            obs.pointA &&
            obs.pointB
          ) {
            const target = sel.subIndex === 0 ? obs.pointA : obs.pointB;
            if (x !== undefined) target[0] = x;
            if (y !== undefined) target[1] = y;
            if (z !== undefined) target[2] = z;
          } else {
            if (x !== undefined) {
              const dx = x - obs.position[0];
              obs.position[0] = x;
              if (obs.pointA && obs.pointB) {
                obs.pointA[0] = Number((obs.pointA[0] + dx).toFixed(3));
                obs.pointB[0] = Number((obs.pointB[0] + dx).toFixed(3));
              }
            }
            if (y !== undefined) {
              const dy = y - obs.position[1];
              obs.position[1] = y;
              if (obs.pointA && obs.pointB) {
                obs.pointA[1] = Number((obs.pointA[1] + dy).toFixed(3));
                obs.pointB[1] = Number((obs.pointB[1] + dy).toFixed(3));
              }
            }
            if (z !== undefined) {
              const dz = z - obs.position[2];
              obs.position[2] = z;
              if (obs.pointA && obs.pointB) {
                obs.pointA[2] = Number((obs.pointA[2] + dz).toFixed(3));
                obs.pointB[2] = Number((obs.pointB[2] + dz).toFixed(3));
              }
            }
            if (yawDeg !== undefined) obs.yawDeg = yawDeg;
            if (pitchDeg !== undefined) {
              if (Math.abs(pitchDeg) < 0.05) delete obs.pitchDeg;
              else obs.pitchDeg = Number(pitchDeg.toFixed(1));
            }
            if (rollDeg !== undefined) {
              if (Math.abs(rollDeg) < 0.05) delete obs.rollDeg;
              else obs.rollDeg = Number(rollDeg.toFixed(1));
            }
          }

          if (speed !== undefined) obs.speed = speed;
          if (phaseOffset !== undefined) obs.phaseOffset = phaseOffset;
          if (amplitude !== undefined) obs.amplitude = Math.max(0.05, amplitude);
          if (gateRatio !== undefined) {
            obs.gateRatio = Math.max(0.15, Math.min(0.85, gateRatio));
          }
          if (radius !== undefined) obs.radius = Math.max(0.08, radius);
          if (height !== undefined) obs.height = Math.max(0.05, height);
          if (sizeX !== undefined || sizeY !== undefined || sizeZ !== undefined) {
            const cur = obs.size ?? [1.0, 0.16, 0.16];
            obs.size = [
              Math.max(0.1, sizeX ?? cur[0]),
              Math.max(0.01, sizeY ?? cur[1]),
              Math.max(0.1, sizeZ ?? cur[2]),
            ];
          }
          if (obs.kind === 'sliding_gate' && obs.pointA && obs.pointB) {
            const spec = resolveSlidingGateSpec(obs);
            obs.position = [...spec.center];
            obs.yawDeg = Number(spec.yawDeg.toFixed(2));
            obs.amplitude = Number(spec.amplitude.toFixed(3));
          }
          const obsWalkable = bool('walkable');
          if (obsWalkable !== undefined) {
            obs.walkable = obsWalkable;
          }
          applyOptionalColor(obs);
          updated = true;
        }
      } else if (sel.kind === 'prop') {
        const prop = hole.props.find((item) => item.id === sel.id);
        if (prop) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const yawDeg = num('yawDeg');
          const pitchDeg = num('pitchDeg');
          const rollDeg = num('rollDeg');
          const scale = num('scale');
          if (x !== undefined) prop.position[0] = x;
          if (y !== undefined) prop.position[1] = y;
          if (z !== undefined) prop.position[2] = z;
          if (yawDeg !== undefined) prop.yawDeg = yawDeg;
          if (pitchDeg !== undefined) {
            if (Math.abs(pitchDeg) < 0.05) delete prop.pitchDeg;
            else prop.pitchDeg = Number(pitchDeg.toFixed(1));
          }
          if (rollDeg !== undefined) {
            if (Math.abs(rollDeg) < 0.05) delete prop.rollDeg;
            else prop.rollDeg = Number(rollDeg.toFixed(1));
          }
          if (scale !== undefined) prop.scale = Math.max(0.25, Math.min(3.5, scale));
          const propWalkable = bool('walkable');
          if (propWalkable !== undefined) {
            if (propWalkable) delete prop.walkable;
            else prop.walkable = false;
          }
          updated = true;
        }
      } else if (sel.kind === 'solid') {
        const solid = hole.solids?.find((item) => item.id === sel.id);
        if (solid) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const yawDeg = num('yawDeg');
          const pitchDeg = num('pitchDeg');
          const rollDeg = num('rollDeg');
          const scaleX = num('scaleX');
          const scaleY = num('scaleY');
          const scaleZ = num('scaleZ');
          const restitution = num('restitution');
          const friction = num('friction');
          const segments = num('segments');
          const radius = num('radius');
          const thickness = num('thickness');
          const archHeight = num('archHeight');
          if (typeof patch.shape === 'string') {
            solid.shape = patch.shape as SolidShapeKind;
            if (!isSmoothSolidShape(solid.shape)) {
              delete solid.segments;
            }
            if (!hasSolidRadiusParam(solid.shape)) {
              delete solid.radius;
            }
            if (!hasSolidThicknessParam(solid.shape)) {
              delete solid.thickness;
            }
            if (!hasSolidArchHeightParam(solid.shape)) {
              delete solid.archHeight;
            }
          }
          if (typeof patch.materialPreset === 'string') {
            const preset = patch.materialPreset as SolidMaterialPreset;
            solid.materialPreset = preset;
            const spec = SOLID_MATERIAL_PRESETS[preset];
            if (spec && preset !== 'custom') {
              solid.color = spec.color;
              solid.restitution = spec.restitution;
              solid.friction = spec.friction;
              solid.playable = spec.playable;
            }
          }
          if (
            typeof patch.color === 'string' &&
            /^#[0-9a-fA-F]{6}$/.test(patch.color)
          ) {
            solid.color = patch.color;
          }
          if (typeof patch.playable === 'boolean') {
            solid.playable = patch.playable;
          }
          if (typeof patch.walkable === 'boolean') {
            solid.walkable = patch.walkable;
          }
          if (x !== undefined) solid.position[0] = x;
          if (y !== undefined) solid.position[1] = y;
          if (z !== undefined) solid.position[2] = z;
          if (yawDeg !== undefined) solid.yawDeg = yawDeg;
          if (pitchDeg !== undefined) solid.pitchDeg = pitchDeg;
          if (rollDeg !== undefined) solid.rollDeg = rollDeg;
          if (scaleX !== undefined) {
            solid.scale[0] = Math.max(0.05, Math.min(20, scaleX));
          }
          if (scaleY !== undefined) {
            solid.scale[1] = Math.max(0.05, Math.min(20, scaleY));
          }
          if (scaleZ !== undefined) {
            solid.scale[2] = Math.max(0.05, Math.min(20, scaleZ));
          }
          if (restitution !== undefined) {
            solid.restitution = Math.max(0, Math.min(1.8, restitution));
          }
          if (friction !== undefined) {
            solid.friction = Math.max(0.005, Math.min(3, friction));
          }
          if (segments !== undefined && isSmoothSolidShape(solid.shape)) {
            const clampedSegs = Math.max(
              SOLID_SEGMENTS_MIN,
              Math.min(SOLID_SEGMENTS_MAX, Math.round(segments))
            );
            if (clampedSegs === defaultSolidSegments(solid.shape)) {
              delete solid.segments;
            } else {
              solid.segments = clampedSegs;
            }
          }
          if (
            solid.shape === 'arch' &&
            (radius !== undefined ||
              thickness !== undefined ||
              archHeight !== undefined)
          ) {
            const prev = resolveArchParams(solid);
            const nextR = Number(
              Math.max(
                SOLID_RADIUS_MIN,
                Math.min(SOLID_RADIUS_MAX, radius ?? prev.outerR)
              ).toFixed(3)
            );
            const maxThick = Math.max(SOLID_THICKNESS_MIN, nextR - 0.02);
            const nextThick = Number(
              Math.max(
                SOLID_THICKNESS_MIN,
                Math.min(maxThick, thickness ?? prev.thickness)
              ).toFixed(3)
            );
            const nextLegH = Number(
              Math.max(
                SOLID_ARCH_HEIGHT_MIN,
                Math.min(SOLID_ARCH_HEIGHT_MAX, archHeight ?? prev.legHeight)
              ).toFixed(3)
            );
            solid.radius = nextR;
            solid.thickness = nextThick;
            solid.archHeight = nextLegH;
            solid.scale[0] = Number(
              Math.max(0.05, Math.min(20, nextR * 2)).toFixed(3)
            );
            solid.scale[1] = Number(
              Math.max(0.05, Math.min(20, nextLegH + nextR)).toFixed(3)
            );
          } else if (
            solid.shape === 'torus' &&
            (radius !== undefined || thickness !== undefined)
          ) {
            const prev = resolveTorusParams(solid);
            const nextR = Number(
              Math.max(
                SOLID_RADIUS_MIN,
                Math.min(SOLID_RADIUS_MAX, radius ?? prev.outerR)
              ).toFixed(3)
            );
            const maxThick = Math.max(SOLID_THICKNESS_MIN, nextR - 0.02);
            const nextThick = Number(
              Math.max(
                SOLID_THICKNESS_MIN,
                Math.min(maxThick, thickness ?? prev.thickness)
              ).toFixed(3)
            );
            solid.radius = nextR;
            solid.thickness = nextThick;
            const diam = Number(
              Math.max(0.05, Math.min(20, nextR * 2)).toFixed(3)
            );
            solid.scale[0] = diam;
            solid.scale[1] = diam;
            if (thickness !== undefined || !prev.isParametric) {
              solid.scale[2] = Number(
                Math.max(0.05, Math.min(20, nextThick)).toFixed(3)
              );
            }
          }
          updated = true;
        }
      } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
        const owner = findMotionOwnerInHole(hole, sel.id);
        const motion = owner?.getMotion();
        if (owner && motion) {
          const x = num('x');
          const y = num('y');
          const z = num('z');
          const yawDeg = num('yawDeg');
          const pitchDeg = num('pitchDeg');
          const rollDeg = num('rollDeg');
          const delaySec = num('delaySec');
          if (sel.subIndex === 0) {
            if (x !== undefined || y !== undefined || z !== undefined) {
              const dx = (x ?? owner.basePose.position[0]) - owner.basePose.position[0];
              const dy = (y ?? owner.basePose.position[1]) - owner.basePose.position[1];
              const dz = (z ?? owner.basePose.position[2]) - owner.basePose.position[2];
              this.moveMotionOwnerBasePose(hole, owner.id, dx, dy, dz);
              updated = true;
            }
            if (
              owner.supportsYaw &&
              (yawDeg !== undefined ||
                (owner.supportsFullRotation &&
                  (pitchDeg !== undefined || rollDeg !== undefined)))
            ) {
              this.rotateMotionOwnerBasePose(
                hole,
                owner.id,
                yawDeg,
                owner.supportsFullRotation ? pitchDeg : undefined,
                owner.supportsFullRotation ? rollDeg : undefined
              );
              updated = true;
            }
            if (delaySec !== undefined) {
              motion.startDelaySec = Number(
                Math.max(0, Math.min(60, delaySec)).toFixed(2)
              );
              updated = true;
            }
          } else {
            const kf = motion.keyframes[sel.subIndex - 1];
            if (kf) {
              const scaleX = num('scaleX');
              const scaleY = num('scaleY');
              const scaleZ = num('scaleZ');
              const durationSec = num('durationSec');
              const speedMps = num('speedMps');
              const easing = str('easing');
              if (x !== undefined) kf.position[0] = Number(x.toFixed(3));
              if (y !== undefined) kf.position[1] = Number(y.toFixed(3));
              if (z !== undefined) kf.position[2] = Number(z.toFixed(3));
              if (yawDeg !== undefined) kf.rotation[0] = Number(yawDeg.toFixed(1));
              if (pitchDeg !== undefined)
                kf.rotation[1] = Number(pitchDeg.toFixed(1));
              if (rollDeg !== undefined)
                kf.rotation[2] = Number(rollDeg.toFixed(1));
              if (scaleX !== undefined)
                kf.scale[0] = Number(Math.max(0.05, Math.min(20, scaleX)).toFixed(3));
              if (scaleY !== undefined)
                kf.scale[1] = Number(Math.max(0.05, Math.min(20, scaleY)).toFixed(3));
              if (scaleZ !== undefined)
                kf.scale[2] = Number(Math.max(0.05, Math.min(20, scaleZ)).toFixed(3));
              if (durationSec !== undefined)
                kf.durationSec = Number(
                  Math.max(0, Math.min(120, durationSec)).toFixed(2)
                );
              if (speedMps !== undefined && speedMps > 1e-4) {
                const prevPos =
                  sel.subIndex === 1
                    ? owner.basePose.position
                    : motion.keyframes[sel.subIndex - 2].position;
                const segDist = Math.hypot(
                  kf.position[0] - prevPos[0],
                  kf.position[1] - prevPos[1],
                  kf.position[2] - prevPos[2]
                );
                if (segDist > 1e-3) {
                  kf.durationSec = Number(
                    Math.max(0.05, Math.min(120, segDist / speedMps)).toFixed(2)
                  );
                }
              }
              if (delaySec !== undefined)
                kf.delaySec = Number(
                  Math.max(0, Math.min(60, delaySec)).toFixed(2)
                );
              if (
                easing === 'linear' ||
                easing === 'ease' ||
                easing === 'ease-in' ||
                easing === 'ease-out' ||
                easing === 'ease-in-out'
              ) {
                kf.easing = easing as MotionEasingKind;
              }
              updated = true;
            }
          }
        }
      } else if (sel.kind === 'group') {
        const grp = hole.groups?.find((item) => item.id === sel.id);
        if (grp) {
          if (typeof patch.name === 'string' && patch.name.trim()) {
            grp.name = patch.name.trim().slice(0, 32);
            updated = true;
          }
          const x = num('x');
          const y = num('y');
          const z = num('z');
          if (x !== undefined || y !== undefined || z !== undefined) {
            const dx = (x ?? grp.position[0]) - grp.position[0];
            const dy = (y ?? grp.position[1]) - grp.position[1];
            const dz = (z ?? grp.position[2]) - grp.position[2];
            translateGroup(hole, grp, dx, dy, dz);
            updated = true;
          }
          const yawDeg = num('yawDeg');
          const pitchDeg = num('pitchDeg');
          const rollDeg = num('rollDeg');
          if (
            yawDeg !== undefined ||
            pitchDeg !== undefined ||
            rollDeg !== undefined
          ) {
            const dYaw = (yawDeg ?? grp.yawDeg) - grp.yawDeg;
            const dPitch = (pitchDeg ?? grp.pitchDeg ?? 0) - (grp.pitchDeg ?? 0);
            const dRoll = (rollDeg ?? grp.rollDeg ?? 0) - (grp.rollDeg ?? 0);
            rotateGroupAroundPivot(hole, grp, dYaw, dPitch, dRoll);
            updated = true;
          }
          const curScale = grp.scale ?? [1, 1, 1];
          const scaleUniform = num('scaleUniform');
          const scaleX = num('scaleX');
          const scaleY = num('scaleY');
          const scaleZ = num('scaleZ');
          if (scaleUniform !== undefined && scaleUniform > 0.05) {
            const curAvg = (curScale[0] + curScale[1] + curScale[2]) / 3;
            const ratio = Math.max(0.1, Math.min(10, scaleUniform / Math.max(0.05, curAvg)));
            scaleGroupAroundPivot(hole, grp, ratio, ratio, ratio);
            updated = true;
          } else if (
            scaleX !== undefined ||
            scaleY !== undefined ||
            scaleZ !== undefined
          ) {
            const fx =
              scaleX !== undefined
                ? Math.max(0.1, scaleX) / Math.max(0.05, curScale[0])
                : 1;
            const fy =
              scaleY !== undefined
                ? Math.max(0.1, scaleY) / Math.max(0.05, curScale[1])
                : 1;
            const fz =
              scaleZ !== undefined
                ? Math.max(0.1, scaleZ) / Math.max(0.05, curScale[2])
                : 1;
            scaleGroupAroundPivot(hole, grp, fx, fy, fz);
            updated = true;
          }
        }
      }
      if (updated && anchorOwnerId && beforeFrame) {
        propagateAnchorDelta(hole, anchorOwnerId, beforeFrame);
        if (
          patch.x !== undefined ||
          patch.y !== undefined ||
          patch.z !== undefined
        ) {
          autoAnchorMovedObject(hole, anchorOwnerId);
        }
      }
    }, true, undefined, selCoalesceKey);

    return updated;
  }

  deleteSelected(): boolean {
    if (!this.selection) return false;
    if (
      this.multiSelection.length > 1 &&
      this.multiSelection.every((ms) => isSubPointSelection(ms))
    ) {
      let anyDeleted = false;
      const targets = [...this.multiSelection];
      this.mutateCourse(
        (_, hole) => {
          // Delete in descending subIndex order per (kind, id) so earlier indices stay valid!
          const sorted = targets
            .filter(
              (ms) =>
                ms.subIndex !== undefined && !isSelectionLocked(hole, ms)
            )
            .sort((a, b) => (b.subIndex ?? 0) - (a.subIndex ?? 0));
          for (const ms of sorted) {
            const idx = ms.subIndex!;
            if (ms.kind === 'polygon_vertex') {
              const poly = hole.polygons.find((p) => p.id === ms.id);
              if (poly && deletePolygonVertex(poly, idx)) anyDeleted = true;
            } else if (ms.kind === 'polygon_interior') {
              const poly = hole.polygons.find((p) => p.id === ms.id);
              if (poly && deletePolygonInteriorPoint(poly, idx)) anyDeleted = true;
            } else if (ms.kind === 'polygon_curve') {
              const poly = hole.polygons.find((p) => p.id === ms.id);
              const v = poly?.vertices[idx];
              if (v?.curveControl) {
                delete v.curveControl;
                anyDeleted = true;
              }
            } else if (ms.kind === 'spline_point') {
              const sp = hole.splines.find((s) => s.id === ms.id);
              if (sp && deleteSplineControlPoint(sp, idx)) anyDeleted = true;
            } else if (ms.kind === 'bumper_point') {
              const bm = hole.bumpers?.find((b) => b.id === ms.id);
              if (bm && deleteBumperPoint(bm, idx)) anyDeleted = true;
            }
          }
          if (anyDeleted) {
            const first = targets[0];
            if (
              first.kind === 'polygon_vertex' ||
              first.kind === 'polygon_interior' ||
              first.kind === 'polygon_curve'
            ) {
              this.selection = { kind: 'polygon', id: first.id };
            } else if (first.kind === 'spline_point') {
              this.selection = { kind: 'spline', id: first.id };
            } else if (first.kind === 'bumper_point') {
              this.selection = { kind: 'bumper', id: first.id };
            } else {
              this.selection = null;
            }
            this.multiSelection = this.selection ? [{ ...this.selection }] : [];
          }
        },
        true,
        'delete:multi-sub'
      );
      return anyDeleted;
    }
    if (this.multiSelection.length > 1) {
      let anyDeleted = false;
      const targets = [...this.multiSelection];
      this.mutateCourse(
        (_, hole) => {
          const dropEntities = new Set<string>();
          const dropGroups = new Set<string>();
          for (const ms of targets) {
            if (isSelectionLocked(hole, ms)) continue;
            const id = getGroupableIdFromSelection(ms);
            if (!id) continue;
            if (hole.groups?.some((g) => g.id === id)) {
              dropGroups.add(id);
              const desc = collectGroupDescendantIds(hole, id);
              for (const e of desc.entityIds) dropEntities.add(e);
              for (const cg of desc.childGroupIds) dropGroups.add(cg);
            } else {
              dropEntities.add(id);
            }
          }
          if (dropEntities.size === 0 && dropGroups.size === 0) return;
          hole.solids = (hole.solids ?? []).filter((s) => !dropEntities.has(s.id));
          hole.pieces = hole.pieces.filter((p) => !dropEntities.has(p.id));
          hole.splines = hole.splines.filter((s) => !dropEntities.has(s.id));
          hole.polygons = hole.polygons.filter((p) => !dropEntities.has(p.id));
          hole.obstacles = hole.obstacles.filter((o) => !dropEntities.has(o.id));
          hole.props = hole.props.filter((p) => !dropEntities.has(p.id));
          hole.bumpers = (hole.bumpers ?? []).filter((b) => !dropEntities.has(b.id));
          hole.wallOpenings = (hole.wallOpenings ?? []).filter(
            (w) => !dropEntities.has(w.id)
          );
          for (const gid of dropGroups) {
            pruneDeletedIdFromGroups(hole, gid);
          }
          for (const eid of dropEntities) {
            pruneDeletedIdFromGroups(hole, eid);
          }
          if (this.activeEditGroupId && dropGroups.has(this.activeEditGroupId)) {
            this.activeEditGroupId = null;
          }
          this.selection = null;
          this.multiSelection = [];
          anyDeleted = true;
        },
        true,
        'delete:multi'
      );
      return anyDeleted;
    }
    const sel = this.selection;
    if (sel.kind === 'tee' || sel.kind === 'cup') return false;
    if (isSelectionLocked(this.getActiveHole(), sel)) return false;

    let deleted = false;
    this.mutateCourse((_, hole) => {
      const deletedAnchorId = getAnchorableIdFromSelection(sel, hole);
      const prevAnchor = deletedAnchorId
        ? getObjectAnchorId(hole, deletedAnchorId)
        : undefined;
      if (sel.kind === 'piece') {
        const before = hole.pieces.length;
        hole.pieces = hole.pieces.filter((p) => p.id !== sel.id);
        deleted = hole.pieces.length < before;
      } else if (sel.kind === 'spline') {
        const before = hole.splines.length;
        hole.splines = hole.splines.filter((s) => s.id !== sel.id);
        deleted = hole.splines.length < before;
      } else if (sel.kind === 'spline_point' && sel.subIndex !== undefined) {
        const sp = hole.splines.find((s) => s.id === sel.id);
        if (sp) {
          if (sp.points.length <= 2) {
            // Removing the last segment deletes the entire spline cleanly
            hole.splines = hole.splines.filter((s) => s.id !== sel.id);
            deleted = true;
          } else {
            deleted = deleteSplineControlPoint(sp, sel.subIndex);
            if (deleted) {
              this.selection = {
                kind: 'spline_point',
                id: sp.id,
                subIndex: Math.min(sel.subIndex, sp.points.length - 1),
              };
              return;
            }
          }
        }
      } else if (sel.kind === 'polygon') {
        const before = hole.polygons.length;
        hole.polygons = hole.polygons.filter((p) => p.id !== sel.id);
        deleted = hole.polygons.length < before;
      } else if (sel.kind === 'polygon_vertex' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        if (poly) {
          if (poly.vertices.length <= 3) {
            hole.polygons = hole.polygons.filter((p) => p.id !== sel.id);
            deleted = true;
          } else {
            deleted = deletePolygonVertex(poly, sel.subIndex);
            if (deleted) {
              this.selection = {
                kind: 'polygon_vertex',
                id: poly.id,
                subIndex: Math.min(sel.subIndex, poly.vertices.length - 1),
              };
              return;
            }
          }
        }
      } else if (sel.kind === 'bumper') {
        const before = hole.bumpers?.length ?? 0;
        hole.bumpers = (hole.bumpers ?? []).filter((b) => b.id !== sel.id);
        deleted = (hole.bumpers?.length ?? 0) < before;
      } else if (sel.kind === 'bumper_point' && sel.subIndex !== undefined) {
        const bm = hole.bumpers?.find((b) => b.id === sel.id);
        if (bm) {
          if (bm.points.length <= 2) {
            hole.bumpers = (hole.bumpers ?? []).filter((b) => b.id !== sel.id);
            deleted = true;
          } else {
            deleted = deleteBumperPoint(bm, sel.subIndex);
            if (deleted) {
              this.selection = {
                kind: 'bumper_point',
                id: bm.id,
                subIndex: Math.min(sel.subIndex, bm.points.length - 1),
              };
              return;
            }
          }
        }
      } else if (
        sel.kind === 'wall_opening' ||
        sel.kind === 'wall_opening_a' ||
        sel.kind === 'wall_opening_b'
      ) {
        const before = hole.wallOpenings?.length ?? 0;
        hole.wallOpenings = (hole.wallOpenings ?? []).filter(
          (w) => w.id !== sel.id
        );
        deleted = (hole.wallOpenings?.length ?? 0) < before;
      } else if (sel.kind === 'polygon_curve' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        const v = poly?.vertices[sel.subIndex];
        if (poly && v && v.curveControl) {
          delete v.curveControl;
          this.selection = {
            kind: 'polygon_vertex',
            id: poly.id,
            subIndex: sel.subIndex,
          };
          deleted = true;
          return;
        }
      } else if (sel.kind === 'polygon_interior' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        if (poly && deletePolygonInteriorPoint(poly, sel.subIndex)) {
          if (poly.interiorPoints && poly.interiorPoints.length > 0) {
            this.selection = {
              kind: 'polygon_interior',
              id: poly.id,
              subIndex: Math.min(sel.subIndex, poly.interiorPoints.length - 1),
            };
          } else {
            this.selection = { kind: 'polygon', id: poly.id };
          }
          deleted = true;
          return;
        }
      } else if (sel.kind === 'elevation' && sel.subIndex !== undefined) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        if (poly?.elevationNodes && sel.subIndex < poly.elevationNodes.length) {
          poly.elevationNodes.splice(sel.subIndex, 1);
          deleted = true;
        }
      } else if (sel.kind === 'hole_elevation' && sel.subIndex !== undefined) {
        if (
          hole.elevationNodes &&
          sel.subIndex < hole.elevationNodes.length
        ) {
          hole.elevationNodes.splice(sel.subIndex, 1);
          deleted = true;
        }
      } else if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
        const before = hole.obstacles.length;
        hole.obstacles = hole.obstacles.filter((o) => o.id !== sel.id);
        deleted = hole.obstacles.length < before;
      } else if (sel.kind === 'prop') {
        const before = hole.props.length;
        hole.props = hole.props.filter((p) => p.id !== sel.id);
        deleted = hole.props.length < before;
      } else if (sel.kind === 'solid') {
        const before = hole.solids?.length ?? 0;
        hole.solids = (hole.solids ?? []).filter((s) => s.id !== sel.id);
        deleted = (hole.solids?.length ?? 0) < before;
      } else if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
        if (this.removeMotionNodeInHole(hole, sel.id, sel.subIndex)) {
          deleted = true;
          return;
        }
      } else if (sel.kind === 'group') {
        const desc = collectGroupDescendantIds(hole, sel.id);
        const dropGroups = new Set<string>([sel.id, ...desc.childGroupIds]);
        const dropEntities = desc.entityIds;
        hole.solids = (hole.solids ?? []).filter((s) => !dropEntities.has(s.id));
        hole.pieces = hole.pieces.filter((p) => !dropEntities.has(p.id));
        hole.splines = hole.splines.filter((s) => !dropEntities.has(s.id));
        hole.polygons = hole.polygons.filter((p) => !dropEntities.has(p.id));
        hole.obstacles = hole.obstacles.filter((o) => !dropEntities.has(o.id));
        hole.props = hole.props.filter((p) => !dropEntities.has(p.id));
        hole.bumpers = (hole.bumpers ?? []).filter((b) => !dropEntities.has(b.id));
        hole.wallOpenings = (hole.wallOpenings ?? []).filter(
          (w) => !dropEntities.has(w.id)
        );
        for (const gid of dropGroups) {
          pruneDeletedIdFromGroups(hole, gid);
          reparentChildrenOnDelete(hole, gid, prevAnchor);
        }
        for (const eid of dropEntities) {
          reparentChildrenOnDelete(hole, eid, prevAnchor);
        }
        if (this.activeEditGroupId && dropGroups.has(this.activeEditGroupId)) {
          this.activeEditGroupId = null;
        }
        deleted = true;
      }
      if (deleted) {
        if (deletedAnchorId && sel.kind !== 'elevation') {
          reparentChildrenOnDelete(hole, deletedAnchorId, prevAnchor);
        }
        const delGroupId = getGroupableIdFromSelection(sel);
        if (delGroupId && sel.kind !== 'group') {
          pruneDeletedIdFromGroups(hole, delGroupId);
        }
        this.selection = null;
        this.multiSelection = [];
      }
    });
    return deleted;
  }

  /**
   * Deletes the entire selected object (e.g. deletes the whole Spline, Polygon,
   * or Bumper Wall even when one of its sub-points is selected!).
   */
  deleteSelectedParent(): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    if (sel.kind === 'tee' || sel.kind === 'cup') return false;
    if (isSelectionLocked(this.getActiveHole(), sel)) return false;

    let deleted = false;
    this.mutateCourse((_, hole) => {
      const deletedAnchorId = getAnchorableIdFromSelection(sel, hole);
      const prevAnchor = deletedAnchorId
        ? getObjectAnchorId(hole, deletedAnchorId)
        : undefined;
      if (sel.kind === 'spline' || sel.kind === 'spline_point') {
        const before = hole.splines.length;
        hole.splines = hole.splines.filter((s) => s.id !== sel.id);
        deleted = hole.splines.length < before;
      } else if (
        sel.kind === 'polygon' ||
        sel.kind === 'polygon_vertex' ||
        sel.kind === 'polygon_curve' ||
        sel.kind === 'elevation'
      ) {
        const before = hole.polygons.length;
        hole.polygons = hole.polygons.filter((p) => p.id !== sel.id);
        deleted = hole.polygons.length < before;
      } else if (sel.kind === 'hole_elevation' && sel.subIndex !== undefined) {
        if (
          hole.elevationNodes &&
          sel.subIndex < hole.elevationNodes.length
        ) {
          hole.elevationNodes.splice(sel.subIndex, 1);
          deleted = true;
        }
      } else if (sel.kind === 'bumper' || sel.kind === 'bumper_point') {
        const before = hole.bumpers?.length ?? 0;
        hole.bumpers = (hole.bumpers ?? []).filter((b) => b.id !== sel.id);
        deleted = (hole.bumpers?.length ?? 0) < before;
      } else if (
        sel.kind === 'wall_opening' ||
        sel.kind === 'wall_opening_a' ||
        sel.kind === 'wall_opening_b'
      ) {
        const before = hole.wallOpenings?.length ?? 0;
        hole.wallOpenings = (hole.wallOpenings ?? []).filter(
          (w) => w.id !== sel.id
        );
        deleted = (hole.wallOpenings?.length ?? 0) < before;
      } else if (sel.kind === 'piece') {
        const before = hole.pieces.length;
        hole.pieces = hole.pieces.filter((p) => p.id !== sel.id);
        deleted = hole.pieces.length < before;
      } else if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
        const before = hole.obstacles.length;
        hole.obstacles = hole.obstacles.filter((o) => o.id !== sel.id);
        deleted = hole.obstacles.length < before;
      } else if (sel.kind === 'prop') {
        const before = hole.props.length;
        hole.props = hole.props.filter((p) => p.id !== sel.id);
        deleted = hole.props.length < before;
      }
      if (deleted) {
        if (deletedAnchorId) {
          reparentChildrenOnDelete(hole, deletedAnchorId, prevAnchor);
        }
        this.selection = null;
      }
    });
    return deleted;
  }

  /**
   * Executes a Ctrl+Click point insertion on a spline segment, spline start/end extension,
   * or polygon edge, selects the newly created control point, and returns its selection +
   * anchor position so pointerdown can immediately begin dragging it in one gesture.
   */
  applyCtrlInsertCandidate(
    candidate: CtrlInsertCandidate,
    recordUndo = true
  ): { selection: DesignerSelection; anchorPos: Vec3Tuple } | null {
    let result: { selection: DesignerSelection; anchorPos: Vec3Tuple } | null =
      null;
    const label =
      candidate.kind === 'spline_extend'
        ? `ctrl_extend_spline:${candidate.end}`
        : candidate.kind === 'spline_insert'
          ? 'ctrl_insert_spline_point'
          : candidate.kind === 'polygon_interior_insert'
            ? 'ctrl_insert_polygon_interior'
            : 'ctrl_insert_polygon_vertex';

    this.mutateCourse(
      (_, hole) => {
        if (candidate.kind === 'spline_insert') {
          const sp = hole.splines.find((s) => s.id === candidate.splineId);
          if (!sp) return;
          const idx = insertSplineControlPointAt(
            sp,
            candidate.afterIndex,
            candidate.position,
            candidate.t
          );
          const pt = sp.points[idx];
          const sel: DesignerSelection = {
            kind: 'spline_point',
            id: sp.id,
            subIndex: idx,
          };
          this.selection = sel;
          result = { selection: sel, anchorPos: [...pt.position] };
        } else if (candidate.kind === 'spline_extend') {
          const sp = hole.splines.find((s) => s.id === candidate.splineId);
          if (!sp) return;
          const idx = extendSplineEndpoint(sp, candidate.end, candidate.position);
          const pt = sp.points[idx];
          const sel: DesignerSelection = {
            kind: 'spline_point',
            id: sp.id,
            subIndex: idx,
          };
          this.selection = sel;
          result = { selection: sel, anchorPos: [...pt.position] };
        } else if (candidate.kind === 'polygon_interior_insert') {
          const poly = hole.polygons.find((p) => p.id === candidate.polyId);
          if (!poly) return;
          const idx = addPolygonInteriorPoint(poly, candidate.position);
          const ip = poly.interiorPoints![idx];
          const tiltXSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
          );
          const tiltZSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
          );
          const wy =
            poly.position[1] +
            (ip.y ?? 0) +
            ip.x * tiltXSlope +
            ip.z * tiltZSlope;
          const sel: DesignerSelection = {
            kind: 'polygon_interior',
            id: poly.id,
            subIndex: idx,
          };
          this.selection = sel;
          result = {
            selection: sel,
            anchorPos: [poly.position[0] + ip.x, wy, poly.position[2] + ip.z],
          };
        } else {
          const poly = hole.polygons.find((p) => p.id === candidate.polyId);
          if (!poly) return;
          const idx = insertPolygonVertexAt(
            poly,
            candidate.edgeIndex,
            candidate.position,
            candidate.t
          );
          const v = poly.vertices[idx];
          const tiltXSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
          );
          const tiltZSlope = Math.tan(
            (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
          );
          const wy =
            poly.position[1] +
            (v.y ?? 0) +
            v.x * tiltXSlope +
            v.z * tiltZSlope;
          const sel: DesignerSelection = {
            kind: 'polygon_vertex',
            id: poly.id,
            subIndex: idx,
          };
          this.selection = sel;
          result = {
            selection: sel,
            anchorPos: [poly.position[0] + v.x, wy, poly.position[2] + v.z],
          };
        }
      },
      recordUndo,
      label
    );

    return result;
  }

  /**
   * Executes an Alt/Option+Click point removal on a spline control point, polygon vertex,
   * or standalone bumper point (respecting minimum point counts so shapes stay valid).
   */
  applyAltRemoveCandidate(candidate: AltRemoveCandidate): boolean {
    let removed = false;
    this.mutateCourse(
      (_, hole) => {
        if (candidate.kind === 'spline_point') {
          const sp = hole.splines.find((s) => s.id === candidate.splineId);
          if (!sp) return;
          if (deleteSplineControlPoint(sp, candidate.pointIndex)) {
            removed = true;
            if (
              this.selection &&
              this.selection.id === sp.id &&
              this.selection.kind === 'spline_point'
            ) {
              const nextSub = Math.min(
                sp.points.length - 1,
                Math.max(0, candidate.pointIndex - 1)
              );
              this.selection = {
                kind: 'spline_point',
                id: sp.id,
                subIndex: nextSub,
              };
            }
          }
        } else if (candidate.kind === 'polygon_vertex') {
          const poly = hole.polygons.find((p) => p.id === candidate.polyId);
          if (!poly) return;
          if (deletePolygonVertex(poly, candidate.vertexIndex)) {
            removed = true;
            if (
              this.selection &&
              this.selection.id === poly.id &&
              (this.selection.kind === 'polygon_vertex' ||
                this.selection.kind === 'polygon_curve')
            ) {
              const nextSub = Math.min(
                poly.vertices.length - 1,
                Math.max(0, candidate.vertexIndex - 1)
              );
              this.selection = {
                kind: 'polygon_vertex',
                id: poly.id,
                subIndex: nextSub,
              };
            }
          }
        } else if (candidate.kind === 'polygon_interior') {
          const poly = hole.polygons.find((p) => p.id === candidate.polyId);
          if (!poly) return;
          if (deletePolygonInteriorPoint(poly, candidate.pointIndex)) {
            removed = true;
            if (
              this.selection &&
              this.selection.id === poly.id &&
              this.selection.kind === 'polygon_interior'
            ) {
              if (poly.interiorPoints && poly.interiorPoints.length > 0) {
                this.selection = {
                  kind: 'polygon_interior',
                  id: poly.id,
                  subIndex: Math.min(
                    poly.interiorPoints.length - 1,
                    Math.max(0, candidate.pointIndex - 1)
                  ),
                };
              } else {
                this.selection = { kind: 'polygon', id: poly.id };
              }
            }
          }
        } else if (candidate.kind === 'polygon_constraint_line') {
          const poly = hole.polygons.find((p) => p.id === candidate.polyId);
          if (!poly) return;
          if (deletePolygonConstraintLine(poly, candidate.lineIndex)) {
            removed = true;
          }
        } else {
          const bm = hole.bumpers?.find((b) => b.id === candidate.bumperId);
          if (!bm) return;
          if (deleteBumperPoint(bm, candidate.pointIndex)) {
            removed = true;
            if (
              this.selection &&
              this.selection.id === bm.id &&
              this.selection.kind === 'bumper_point'
            ) {
              const nextSub = Math.min(
                bm.points.length - 1,
                Math.max(0, candidate.pointIndex - 1)
              );
              this.selection = {
                kind: 'bumper_point',
                id: bm.id,
                subIndex: nextSub,
              };
            }
          }
        }
      },
      true,
      `alt_remove:${candidate.kind}`
    );
    return removed;
  }

  insertSubPointOnSelected(): boolean {
    if (!this.selection) return false;
    const sel = this.selection;
    let inserted = false;
    this.mutateCourse((_, hole) => {
      if (sel.kind === 'spline' || sel.kind === 'spline_point') {
        const sp = hole.splines.find((s) => s.id === sel.id);
        if (sp) {
          const idx = sel.subIndex ?? Math.max(0, sp.points.length - 2);
          const nextIdx = insertSplineControlPointAfter(sp, idx);
          this.selection = { kind: 'spline_point', id: sp.id, subIndex: nextIdx };
          inserted = true;
        }
      } else if (
        sel.kind === 'polygon' ||
        sel.kind === 'polygon_vertex' ||
        sel.kind === 'polygon_curve' ||
        sel.kind === 'polygon_interior'
      ) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        if (poly) {
          const idx = sel.subIndex ?? 0;
          const nextIdx = insertPolygonVertexAfter(poly, idx);
          this.selection = { kind: 'polygon_vertex', id: poly.id, subIndex: nextIdx };
          inserted = true;
        }
      } else if (sel.kind === 'bumper' || sel.kind === 'bumper_point') {
        const bm = hole.bumpers?.find((b) => b.id === sel.id);
        if (bm) {
          const idx = sel.subIndex ?? Math.max(0, bm.points.length - 2);
          const nextIdx = insertBumperPointAfter(bm, idx);
          this.selection = { kind: 'bumper_point', id: bm.id, subIndex: nextIdx };
          inserted = true;
        }
      }
    });
    return inserted;
  }

  /**
   * Runs full schema + craft quality checks on the current course & compiled hole
   * (tee, cup, non-pinching upward playable normals, Lobby payload size budget)
   * and returns actionable 3D locate/fix descriptors for each issue.
   */
  runQualityCheck(compiled?: CompiledHole | null): HoleQualityReport {
    return buildQualityReport(
      this.course,
      this.activeHoleIndex,
      MAX_LOBBY_COURSE_BYTES,
      compiled
    );
  }

  /**
   * Applies an undoable auto-fix for a reported quality issue. If the fix
   * produces no change, the undo history is left untouched.
   */
  fixQualityIssue(issue: HoleQualityIssue): QualityFixResult {
    const targetHoleIdx = issue.holeIndex ?? this.activeHoleIndex;
    if (
      targetHoleIdx >= 0 &&
      targetHoleIdx < this.course.holes.length &&
      targetHoleIdx !== this.activeHoleIndex
    ) {
      this.setActiveHoleIndex(targetHoleIdx);
    }

    const trialCourse = cloneCourse(this.course);
    const trialRes = applyQualityIssueFix(
      trialCourse,
      this.activeHoleIndex,
      issue
    );
    if (!trialRes.fixed) {
      return trialRes;
    }

    let result: QualityFixResult = trialRes;
    this.mutateCourse(
      (course) => {
        result = applyQualityIssueFix(course, this.activeHoleIndex, issue);
        if (result.selection !== undefined) {
          this.selection = result.selection;
        }
      },
      true,
      `auto_fix:${issue.kind}`
    );
    return result;
  }
}
