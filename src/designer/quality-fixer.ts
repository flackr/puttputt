import { detHypot } from '../core/det-math.ts';
import type { PhysicsTriangle, Vec3Tuple } from '../core/types.ts';
import type { CompiledHole } from '../course/compiler.ts';
import {
  buildPolygonSurface,
  buildSplineTrack,
} from '../course/freeform-geometry.ts';
import { buildModularPiece } from '../course/modular-pieces.ts';
import {
  COURSE_SCHEMA_VERSION,
  validateCourseDefinition,
  type CourseDefinition,
  type HoleDefinition,
  type ModularPieceInstance,
  type PolygonSurface,
  type SplineTrack,
} from '../course/schema.ts';
import { estimateCoursePayloadBytes } from '../course/storage.ts';
import { holeElevationNodeId } from './anchors.ts';
import type { DesignerSelection } from './editor-state.ts';
import { createPieceFromPreset } from './piece-palette.ts';

export type HoleQualityIssueKind =
  | 'pinched_turf'
  | 'missing_geometry'
  | 'invalid_spline'
  | 'invalid_polygon'
  | 'invalid_piece_param'
  | 'invalid_par'
  | 'invalid_featured_hole'
  | 'invalid_featured_view'
  | 'missing_tee'
  | 'missing_cup'
  | 'payload_budget'
  | 'generic';

export interface HoleQualityIssue {
  id: string;
  severity: 'error' | 'warning';
  kind: HoleQualityIssueKind;
  message: string;
  /** 0-based hole index where this issue lives */
  holeIndex?: number;
  /** World-space position to focus the camera on when clicking Locate */
  position?: Vec3Tuple;
  /** Offending triangle vertex triples for glowing 3D viewport highlighting */
  highlightTriangles?: Array<[Vec3Tuple, Vec3Tuple, Vec3Tuple]>;
  /** Entity/handle to select on Locate so the user can inspect or drag it immediately */
  selection?: DesignerSelection;
  /** Whether an undoable one-click Fix is supported */
  canFix: boolean;
  /** Short tooltip describing what Fix will do */
  fixLabel?: string;
  /** Internal target entity ID for repair */
  entityId?: string;
  /** Internal target index (e.g. spline/polygon/piece/elevation node index) */
  entityIndex?: number;
}

export interface QualityFixResult {
  fixed: boolean;
  summary: string;
  focusPosition?: Vec3Tuple;
  selection?: DesignerSelection | null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function isPlayableTurfMaterial(material: PhysicsTriangle['material']): boolean {
  return material === 'fairway' || material === 'rough' || material === 'sand';
}

function collectInvertedPlayableTris(
  triangles: readonly PhysicsTriangle[]
): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = [];
  for (let i = 0; i < triangles.length; i++) {
    const tri = triangles[i];
    if (isPlayableTurfMaterial(tri.material) && tri.normal[1] <= 0.2) {
      out.push(tri);
    }
  }
  return out;
}

function computeTriListCentroid(tris: readonly PhysicsTriangle[]): Vec3Tuple {
  if (tris.length === 0) return [0, 0, 0];
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    sx += (t.a[0] + t.b[0] + t.c[0]) / 3;
    sy += (t.a[1] + t.b[1] + t.c[1]) / 3;
    sz += (t.a[2] + t.b[2] + t.c[2]) / 3;
  }
  return [sx / tris.length, sy / tris.length, sz / tris.length];
}

function toHighlightTris(
  tris: readonly PhysicsTriangle[],
  maxCount = 64
): Array<[Vec3Tuple, Vec3Tuple, Vec3Tuple]> {
  const limit = Math.min(tris.length, maxCount);
  const out: Array<[Vec3Tuple, Vec3Tuple, Vec3Tuple]> = [];
  for (let i = 0; i < limit; i++) {
    const t = tris[i];
    out.push([
      [t.a[0], t.a[1], t.a[2]],
      [t.b[0], t.b[1], t.b[2]],
      [t.c[0], t.c[1], t.c[2]],
    ]);
  }
  return out;
}

function findNearestSplinePointIndex(sp: SplineTrack, pos: Vec3Tuple): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < sp.points.length; i++) {
    const p = sp.points[i].position;
    const d = detHypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function findNearestPolygonVertexIndex(
  poly: PolygonSurface,
  pos: Vec3Tuple
): number {
  const [ox, oy, oz] = poly.position;
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < poly.vertices.length; i++) {
    const v = poly.vertices[i];
    const d = detHypot(
      ox + v.x - pos[0],
      oy + (v.y ?? 0) - pos[1],
      oz + v.z - pos[2]
    );
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function segmentsProperlyIntersect2D(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
  dx: number,
  dz: number
): boolean {
  const orient = (
    px: number,
    pz: number,
    qx: number,
    qz: number,
    rx: number,
    rz: number
  ): number => (qx - px) * (rz - pz) - (qz - pz) * (rx - px);
  const o1 = orient(ax, az, bx, bz, cx, cz);
  const o2 = orient(ax, az, bx, bz, dx, dz);
  const o3 = orient(cx, cz, dx, dz, ax, az);
  const o4 = orient(cx, cz, dx, dz, bx, bz);
  return (
    ((o1 > 1e-6 && o2 < -1e-6) || (o1 < -1e-6 && o2 > 1e-6)) &&
    ((o3 > 1e-6 && o4 < -1e-6) || (o3 < -1e-6 && o4 > 1e-6))
  );
}

/**
 * Inspects a course & active compiled hole and builds rich, actionable
 * `HoleQualityIssue` records with exact 3D coordinates, selections, highlight
 * triangles, and undoable fix metadata alongside legacy `errors`/`warnings` strings.
 */
export function buildQualityReport(
  course: CourseDefinition,
  activeHoleIndex: number,
  maxPayloadBytes: number,
  compiled?: CompiledHole | null
): {
  valid: boolean;
  errors: string[];
  warnings: string[];
  issues: HoleQualityIssue[];
  payloadBytes: number;
  maxPayloadBytes: number;
  invertedPlayableTris: number;
} {
  const schemaRes = validateCourseDefinition(course);
  const errors = [...schemaRes.errors];
  const warnings = [...schemaRes.warnings];
  const issues: HoleQualityIssue[] = [];
  const payloadBytes = estimateCoursePayloadBytes(course);

  // 1. Structured schema & course-level checks (mirrors validateCourseDefinition)
  if (
    course.featuredHoleIndex !== undefined &&
    (!Number.isInteger(course.featuredHoleIndex) ||
      course.featuredHoleIndex < 0 ||
      course.featuredHoleIndex >= course.holes.length)
  ) {
    issues.push({
      id: 'err-featured-hole',
      severity: 'error',
      kind: 'invalid_featured_hole',
      message: `Featured hole index (${String(course.featuredHoleIndex)}) is out of range (0..${Math.max(0, course.holes.length - 1)}).`,
      canFix: true,
      fixLabel: 'Clamp featured hole index into valid range (undoable)',
    });
  }

  course.holes.forEach((hole, hIdx) => {
    const holeLabel = `Hole ${hIdx + 1}`;
    const teePos: Vec3Tuple =
      hole.tee && Array.isArray(hole.tee.position)
        ? [hole.tee.position[0], hole.tee.position[1], hole.tee.position[2]]
        : [0, 0, 2.5];

    if (hole.featuredView !== undefined) {
      const fv = hole.featuredView;
      if (
        !fv ||
        !Array.isArray(fv.position) ||
        fv.position.length !== 3 ||
        fv.position.some((n) => !Number.isFinite(n)) ||
        !Number.isFinite(fv.yawDeg) ||
        !Number.isFinite(fv.pitchDeg)
      ) {
        issues.push({
          id: `err-featured-view-${hIdx}`,
          severity: 'error',
          kind: 'invalid_featured_view',
          message: `${holeLabel} has an invalid featured viewpoint.`,
          holeIndex: hIdx,
          position: teePos,
          canFix: true,
          fixLabel: 'Reset invalid featured viewpoint to auto-frame (undoable)',
        });
      }
    }

    if (typeof hole.par !== 'number' || !Number.isFinite(hole.par) || hole.par < 1 || hole.par > 10) {
      issues.push({
        id: `err-par-${hIdx}`,
        severity: 'error',
        kind: 'invalid_par',
        message: `${holeLabel} par (${String(hole.par)}) must be between 1 and 10.`,
        holeIndex: hIdx,
        position: teePos,
        canFix: true,
        fixLabel: 'Clamp par into 1..10 (undoable)',
      });
    }

    if (
      !hole.tee ||
      !Array.isArray(hole.tee.position) ||
      hole.tee.position.length !== 3 ||
      hole.tee.position.some((n) => !Number.isFinite(n))
    ) {
      issues.push({
        id: `err-tee-${hIdx}`,
        severity: 'error',
        kind: 'missing_tee',
        message: `${holeLabel} is missing a valid tee position.`,
        holeIndex: hIdx,
        position: [0, 0, 2.5],
        canFix: true,
        fixLabel: 'Restore default tee position (undoable)',
      });
    }

    if (!Array.isArray(hole.cups) || hole.cups.length === 0) {
      issues.push({
        id: `err-cup-${hIdx}`,
        severity: 'error',
        kind: 'missing_cup',
        message: `${holeLabel} must define at least one cup.`,
        holeIndex: hIdx,
        position: [0, 0, -2.5],
        canFix: true,
        fixLabel: 'Add a cup on the hole (undoable)',
      });
    }

    const pieceCount = hole.pieces.length;
    const splineCount = hole.splines.length;
    const polyCount = hole.polygons.length;
    if (pieceCount + splineCount + polyCount === 0) {
      issues.push({
        id: `warn-no-geom-${hIdx}`,
        severity: 'warning',
        kind: 'missing_geometry',
        message: `${holeLabel} has no playable surface geometry.`,
        holeIndex: hIdx,
        position: teePos,
        canFix: true,
        fixLabel: 'Add a starter fairway track piece at the tee (undoable)',
      });
    }

    hole.pieces.forEach((piece, pIdx) => {
      const badEntry =
        piece.entryAngleDeg !== undefined &&
        (!Number.isFinite(piece.entryAngleDeg) ||
          piece.entryAngleDeg < -360 ||
          piece.entryAngleDeg > 720);
      const badExit =
        piece.exitAngleDeg !== undefined &&
        (!Number.isFinite(piece.exitAngleDeg) ||
          piece.exitAngleDeg < -360 ||
          piece.exitAngleDeg > 720);
      const badSkew =
        piece.skew !== undefined &&
        (!Number.isFinite(piece.skew) || piece.skew < -24 || piece.skew > 24);
      if (badEntry || badExit || badSkew) {
        issues.push({
          id: `err-piece-${hIdx}-${piece.id}`,
          severity: 'error',
          kind: 'invalid_piece_param',
          message: `${holeLabel} piece "${piece.id}" has out-of-range angle/skew parameter.`,
          holeIndex: hIdx,
          position: [...piece.position],
          selection: { kind: 'piece', id: piece.id },
          canFix: true,
          fixLabel: 'Clamp piece angle & skew into valid range (undoable)',
          entityId: piece.id,
          entityIndex: pIdx,
        });
      }
    });

    const validMouths = new Set<string>(['shaped', 'ledge', 'open', 'closed']);
    hole.splines.forEach((sp, spIdx) => {
      const tooShort = !Array.isArray(sp.points) || sp.points.length < 2;
      const badFill =
        !tooShort &&
        sp.points.some(
          (pt) =>
            pt.fillAngleDeg !== undefined &&
            (!Number.isFinite(pt.fillAngleDeg) ||
              pt.fillAngleDeg < 30 ||
              pt.fillAngleDeg > 360)
        );
      const badMouth =
        (sp.startMouth !== undefined && !validMouths.has(sp.startMouth)) ||
        (sp.endMouth !== undefined && !validMouths.has(sp.endMouth));
      if (tooShort || badFill || badMouth) {
        const ptPos: Vec3Tuple =
          sp.points.length > 0 ? [...sp.points[0].position] : teePos;
        issues.push({
          id: `err-spline-${hIdx}-${sp.id}`,
          severity: 'error',
          kind: 'invalid_spline',
          message: tooShort
            ? `${holeLabel} spline "${sp.id}" needs at least 2 control points.`
            : `${holeLabel} spline "${sp.id}" has an invalid fill angle or mouth type.`,
          holeIndex: hIdx,
          position: ptPos,
          selection: { kind: 'spline', id: sp.id },
          canFix: true,
          fixLabel: tooShort
            ? 'Extend or remove degenerate spline (undoable)'
            : 'Clamp spline fill angles & mouth types (undoable)',
          entityId: sp.id,
          entityIndex: spIdx,
        });
      }
    });

    hole.polygons.forEach((poly, polyIdx) => {
      if (!Array.isArray(poly.vertices) || poly.vertices.length < 3) {
        issues.push({
          id: `err-poly-${hIdx}-${poly.id}`,
          severity: 'error',
          kind: 'invalid_polygon',
          message: `${holeLabel} shape "${poly.id}" needs at least 3 vertices.`,
          holeIndex: hIdx,
          position: [...poly.position],
          selection: { kind: 'polygon', id: poly.id },
          canFix: true,
          fixLabel: 'Remove degenerate polygon (< 3 vertices) (undoable)',
          entityId: poly.id,
          entityIndex: polyIdx,
        });
      }
    });
  });

  // 2. Payload size budget check
  if (payloadBytes > maxPayloadBytes) {
    const msg = `Course JSON (${(payloadBytes / 1024).toFixed(1)} KB) exceeds ${Math.round(maxPayloadBytes / 1024)} KB Lobby sync budget.`;
    warnings.push(msg);
    issues.push({
      id: 'warn-payload-budget',
      severity: 'warning',
      kind: 'payload_budget',
      message: msg,
      canFix: true,
      fixLabel: 'Compact coordinate precision & trim excess spline sampling (undoable)',
    });
  }

  // 3. Pinched / inverted playable turf detection with exact 3D attribution!
  let invertedPlayableTris = 0;
  const activeHole = course.holes[activeHoleIndex];
  if (compiled && activeHole) {
    const invertedAll = collectInvertedPlayableTris(compiled.staticTriangles);
    invertedPlayableTris = invertedAll.length;
    if (invertedPlayableTris > 0) {
      const legacyMsg = `${invertedPlayableTris} pinched/inverted turf triangle(s) detected — widen tight spline turns or adjust polygon vertices.`;
      warnings.push(legacyMsg);

      const attributedIssues = diagnosePinchedTurfIssues(
        activeHole,
        activeHoleIndex,
        invertedAll
      );
      issues.push(...attributedIssues);
    }
  }

  // Fallback for any schema error not matched above (e.g. blank course name / schemaVersion)
  if (
    errors.length > 0 &&
    !issues.some((iss) => iss.severity === 'error')
  ) {
    issues.unshift({
      id: 'err-schema-generic',
      severity: 'error',
      kind: 'generic',
      message: errors[0],
      canFix: course.schemaVersion !== COURSE_SCHEMA_VERSION || !course.name?.trim(),
      fixLabel: 'Repair course metadata (undoable)',
    });
  }

  // Sort errors first, then warnings
  issues.sort((a, b) => {
    if (a.severity === b.severity) return 0;
    return a.severity === 'error' ? -1 : 1;
  });

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    issues,
    payloadBytes,
    maxPayloadBytes,
    invertedPlayableTris,
  };
}

function diagnosePinchedTurfIssues(
  hole: HoleDefinition,
  holeIndex: number,
  compiledInverted: readonly PhysicsTriangle[]
): HoleQualityIssue[] {
  const found: HoleQualityIssue[] = [];

  // A. Check each playable spline individually
  for (let i = 0; i < hole.splines.length; i++) {
    const sp = hole.splines[i];
    if (sp.profile === 'river' || sp.profile === 'walkway') continue;
    if (sp.points.length < 2) continue;
    const built = buildSplineTrack(sp, { deferCurbs: true });
    const inv = collectInvertedPlayableTris(built.surfaceTriangles);
    if (inv.length > 0) {
      const pos = computeTriListCentroid(inv);
      const ptIdx = findNearestSplinePointIndex(sp, pos);
      found.push({
        id: `warn-pinched-spline-${sp.id}`,
        severity: 'warning',
        kind: 'pinched_turf',
        message: `${inv.length} pinched/inverted turf triangle(s) on spline "${sp.id}" (pt #${ptIdx + 1}).`,
        holeIndex,
        position: pos,
        highlightTriangles: toHighlightTris(inv),
        selection: { kind: 'spline_point', id: sp.id, subIndex: ptIdx },
        canFix: true,
        fixLabel: 'Widen tight spline bend & clamp extreme banking (undoable)',
        entityId: sp.id,
        entityIndex: i,
      });
    }
  }

  // B. Check each playable polygon individually
  for (let i = 0; i < hole.polygons.length; i++) {
    const poly = hole.polygons[i];
    if (poly.vertices.length < 3) continue;
    if (!isPlayableTurfMaterial(poly.surface)) continue;
    const built = buildPolygonSurface(poly, { deferCurbs: true });
    const inv = collectInvertedPlayableTris(built.surfaceTriangles);
    if (inv.length > 0) {
      const pos = computeTriListCentroid(inv);
      const vIdx = findNearestPolygonVertexIndex(poly, pos);
      found.push({
        id: `warn-pinched-poly-${poly.id}`,
        severity: 'warning',
        kind: 'pinched_turf',
        message: `${inv.length} pinched/inverted turf triangle(s) on shape "${poly.id}" (v${vIdx + 1}).`,
        holeIndex,
        position: pos,
        highlightTriangles: toHighlightTris(inv),
        selection: { kind: 'polygon_vertex', id: poly.id, subIndex: vIdx },
        canFix: true,
        fixLabel: 'Untangle / smooth pinched polygon vertices (undoable)',
        entityId: poly.id,
        entityIndex: i,
      });
    }
  }

  // C. Check each modular piece (excluding intentional vertical loops)
  for (let i = 0; i < hole.pieces.length; i++) {
    const piece = hole.pieces[i];
    if (piece.kind === 'walkway_connector') continue;
    const isIntentionalLoop =
      Math.abs(piece.exitAngleDeg ?? 0) > 80 ||
      Math.abs(piece.entryAngleDeg ?? 0) > 80;
    if (isIntentionalLoop) continue;
    const built = buildModularPiece(piece, { deferCurbs: true });
    const inv = collectInvertedPlayableTris(built.surfaceTriangles);
    if (inv.length > 0) {
      const pos = computeTriListCentroid(inv);
      found.push({
        id: `warn-pinched-piece-${piece.id}`,
        severity: 'warning',
        kind: 'pinched_turf',
        message: `${inv.length} pinched/inverted turf triangle(s) on track piece "${piece.id}".`,
        holeIndex,
        position: pos,
        highlightTriangles: toHighlightTris(inv),
        selection: { kind: 'piece', id: piece.id },
        canFix: true,
        fixLabel: 'Widen tight curve radius & clamp extreme banking (undoable)',
        entityId: piece.id,
        entityIndex: i,
      });
    }
  }

  if (found.length > 0) {
    return found;
  }

  // D. Fallback: pinch arose from hole-level elevation sculpt or a cross-entity junction/cut
  const pos = computeTriListCentroid(compiledInverted);

  // Check if a steep hole-level elevation node is right at this pinch
  const elevNodes = hole.elevationNodes ?? [];
  let bestElevIdx = -1;
  let bestElevDist = Infinity;
  for (let i = 0; i < elevNodes.length; i++) {
    const n = elevNodes[i];
    const d = detHypot(n.x - pos[0], n.z - pos[2]);
    if (d <= n.radius * 1.35 && Math.abs(n.deltaY) / Math.max(0.25, n.radius) > 0.6) {
      if (d < bestElevDist) {
        bestElevDist = d;
        bestElevIdx = i;
      }
    }
  }
  if (bestElevIdx >= 0) {
    const elevId = holeElevationNodeId(elevNodes[bestElevIdx], bestElevIdx);
    return [
      {
        id: `warn-pinched-elev-${bestElevIdx}`,
        severity: 'warning',
        kind: 'pinched_turf',
        message: `${compiledInverted.length} pinched/inverted turf triangle(s) near steep sculpt node #${bestElevIdx + 1}.`,
        holeIndex,
        position: pos,
        highlightTriangles: toHighlightTris(compiledInverted),
        selection: {
          kind: 'hole_elevation',
          id: elevId,
          subIndex: bestElevIdx,
        },
        canFix: true,
        fixLabel: 'Soften steep elevation sculpt slope (undoable)',
        entityId: elevId,
        entityIndex: bestElevIdx,
      },
    ];
  }

  // Otherwise locate the closest spline control point, polygon vertex, or piece to the pinch
  let bestSel: DesignerSelection | undefined;
  let bestDist = Infinity;
  let bestEntityId: string | undefined;

  for (const sp of hole.splines) {
    if (sp.profile === 'river' || sp.profile === 'walkway') continue;
    for (let k = 0; k < sp.points.length; k++) {
      const p = sp.points[k].position;
      const d = detHypot(p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]);
      if (d < bestDist) {
        bestDist = d;
        bestSel = { kind: 'spline_point', id: sp.id, subIndex: k };
        bestEntityId = sp.id;
      }
    }
  }
  for (const poly of hole.polygons) {
    if (!isPlayableTurfMaterial(poly.surface)) continue;
    const [ox, oy, oz] = poly.position;
    for (let k = 0; k < poly.vertices.length; k++) {
      const v = poly.vertices[k];
      const d = detHypot(
        ox + v.x - pos[0],
        oy + (v.y ?? 0) - pos[1],
        oz + v.z - pos[2]
      );
      if (d < bestDist) {
        bestDist = d;
        bestSel = { kind: 'polygon_vertex', id: poly.id, subIndex: k };
        bestEntityId = poly.id;
      }
    }
  }
  for (const piece of hole.pieces) {
    const d = detHypot(
      piece.position[0] - pos[0],
      piece.position[1] - pos[1],
      piece.position[2] - pos[2]
    );
    if (d < bestDist) {
      bestDist = d;
      bestSel = { kind: 'piece', id: piece.id };
      bestEntityId = piece.id;
    }
  }

  return [
    {
      id: 'warn-pinched-turf',
      severity: 'warning',
      kind: 'pinched_turf',
      message: `${compiledInverted.length} pinched/inverted turf triangle(s) detected — widen tight spline turns or adjust polygon vertices.`,
      holeIndex,
      position: pos,
      highlightTriangles: toHighlightTris(compiledInverted),
      selection: bestSel,
      canFix: Boolean(bestSel),
      fixLabel: 'Relax nearby geometry to resolve turf pinch (undoable)',
      entityId: bestEntityId,
    },
  ];
}

function fixPinchedSpline(sp: SplineTrack): { changed: boolean; summary: string } {
  let changed = false;
  const actions: string[] = [];

  const countInv = () =>
    collectInvertedPlayableTris(
      buildSplineTrack(sp, { deferCurbs: true }).surfaceTriangles
    );

  // 1. Clamp extreme banking (> 65°)
  for (const pt of sp.points) {
    if (pt.bankDeg !== undefined && Math.abs(pt.bankDeg) > 65) {
      pt.bankDeg = Math.sign(pt.bankDeg) * 65;
      changed = true;
    }
  }
  if (changed) {
    actions.push('clamped banking');
    if (countInv().length === 0) {
      return { changed: true, summary: `Fixed spline "${sp.id}" (${actions.join(', ')})` };
    }
  }

  // 2. Remove near-duplicate consecutive control points (< 0.35 m)
  if (sp.points.length > 2) {
    for (let i = sp.points.length - 1; i >= 1 && sp.points.length > 2; i--) {
      const a = sp.points[i - 1].position;
      const b = sp.points[i].position;
      if (detHypot(b[0] - a[0], b[2] - a[2]) < 0.35) {
        sp.points.splice(i, 1);
        changed = true;
      }
    }
    if (changed) {
      actions.push('removed overlapping control point');
      if (countInv().length === 0) {
        return { changed: true, summary: `Fixed spline "${sp.id}" (${actions.join(', ')})` };
      }
    }
  }

  // 3. Iteratively smooth sharp bends & gently trim overly wide pinch points until clean
  for (let iter = 0; iter < 18; iter++) {
    const inv = countInv();
    if (inv.length === 0) break;

    const centroid = computeTriListCentroid(inv);
    const n = sp.points.length;

    // Identify target control points near the pinch
    const targetIndices = new Set<number>();
    const nearest = findNearestSplinePointIndex(sp, centroid);
    if (sp.closed) {
      targetIndices.add(nearest);
    } else if (n >= 3) {
      if (nearest === 0) targetIndices.add(1);
      else if (nearest === n - 1) targetIndices.add(n - 2);
      else targetIndices.add(nearest);
    } else {
      targetIndices.add(nearest);
    }

    // Include any sharp-bend interior point close to the pinch (or all interior points after pass 6)
    for (let k = sp.closed ? 0 : 1; k < (sp.closed ? n : n - 1); k++) {
      const prev = sp.points[(k - 1 + n) % n].position;
      const curr = sp.points[k].position;
      const next = sp.points[(k + 1) % n].position;
      const d = detHypot(curr[0] - centroid[0], curr[2] - centroid[2]);
      if (iter >= 6 || d <= Math.max(2.5, sp.points[k].width * 1.6)) {
        const ax = curr[0] - prev[0];
        const az = curr[2] - prev[2];
        const bx = next[0] - curr[0];
        const bz = next[2] - curr[2];
        const la = detHypot(ax, az) || 1;
        const lb = detHypot(bx, bz) || 1;
        const cosTurn = (ax * bx + az * bz) / (la * lb);
        if (iter >= 6 || cosTurn < 0.5) {
          targetIndices.add(k);
        }
      }
    }

    let iterChanged = false;
    const blend = iter < 6 ? 0.22 : 0.35;
    for (const k of targetIndices) {
      const pt = sp.points[k];
      if (n >= 3 && (sp.closed || (k > 0 && k < n - 1))) {
        const prev = sp.points[(k - 1 + n) % n].position;
        const next = sp.points[(k + 1) % n].position;
        const midX = (prev[0] + next[0]) * 0.5;
        const midY = (prev[1] + next[1]) * 0.5;
        const midZ = (prev[2] + next[2]) * 0.5;
        pt.position = [
          round3(pt.position[0] + (midX - pt.position[0]) * blend),
          round3(pt.position[1] + (midY - pt.position[1]) * blend),
          round3(pt.position[2] + (midZ - pt.position[2]) * blend),
        ];
        iterChanged = true;
      }
      // After 3 smoothing passes, gently narrow overly wide pinch segments too
      if (iter >= 3 && pt.width > 0.9) {
        pt.width = Math.max(0.85, round2(pt.width * 0.88));
        iterChanged = true;
      }
    }

    // If an extreme hairpin still pinches at endpoints, trim endpoint width slightly too
    if (iter >= 6 && !sp.closed) {
      for (const endIdx of [0, n - 1]) {
        if (sp.points[endIdx].width > 0.9) {
          sp.points[endIdx].width = Math.max(
            0.85,
            round2(sp.points[endIdx].width * 0.9)
          );
          iterChanged = true;
        }
      }
    }

    if (iterChanged) changed = true;
    else break;
  }

  if (changed) {
    actions.push('widened tight turn');
  }
  return {
    changed,
    summary: changed
      ? `Adjusted spline "${sp.id}" (${actions.join(', ')})`
      : `Could not auto-fix spline "${sp.id}"`,
  };
}

function fixPinchedPolygon(poly: PolygonSurface): { changed: boolean; summary: string } {
  let changed = false;
  const actions: string[] = [];

  const countInv = () =>
    collectInvertedPlayableTris(
      buildPolygonSurface(poly, { deferCurbs: true }).surfaceTriangles
    );

  // 1. Clamp extreme tilts
  if (poly.tiltXDeg !== undefined && Math.abs(poly.tiltXDeg) > 55) {
    poly.tiltXDeg = Math.sign(poly.tiltXDeg) * 55;
    changed = true;
  }
  if (poly.tiltZDeg !== undefined && Math.abs(poly.tiltZDeg) > 55) {
    poly.tiltZDeg = Math.sign(poly.tiltZDeg) * 55;
    changed = true;
  }
  if (changed) {
    actions.push('clamped slope tilt');
    if (countInv().length === 0) {
      return { changed: true, summary: `Fixed shape "${poly.id}" (${actions.join(', ')})` };
    }
  }

  // 2. Remove consecutive near-duplicate vertices (< 0.08 m)
  for (let i = poly.vertices.length - 1; i >= 0 && poly.vertices.length > 3; i--) {
    const a = poly.vertices[i];
    const b = poly.vertices[(i + 1) % poly.vertices.length];
    if (detHypot(b.x - a.x, b.z - a.z) < 0.08) {
      poly.vertices.splice(i, 1);
      changed = true;
    }
  }
  if (changed) {
    actions.push('removed duplicate vertices');
    if (countInv().length === 0) {
      return { changed: true, summary: `Fixed shape "${poly.id}" (${actions.join(', ')})` };
    }
  }

  // 3. Untangle any self-intersecting edges via 2-opt swap
  let untangled = false;
  for (let pass = 0; pass < poly.vertices.length * 2; pass++) {
    const n = poly.vertices.length;
    let swapped = false;
    for (let i = 0; i < n && !swapped; i++) {
      const iNext = (i + 1) % n;
      const a = poly.vertices[i];
      const b = poly.vertices[iNext];
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue;
        const jNext = (j + 1) % n;
        const c = poly.vertices[j];
        const d = poly.vertices[jNext];
        if (segmentsProperlyIntersect2D(a.x, a.z, b.x, b.z, c.x, c.z, d.x, d.z)) {
          // Reverse sub-chain [i+1 .. j]
          let lo = i + 1;
          let hi = j;
          while (lo < hi) {
            const tmp = poly.vertices[lo];
            poly.vertices[lo] = poly.vertices[hi];
            poly.vertices[hi] = tmp;
            lo++;
            hi--;
          }
          // Clear conflicting curve control points on untangled edges
          poly.vertices[i].curveControl = undefined;
          poly.vertices[j].curveControl = undefined;
          swapped = true;
          untangled = true;
          changed = true;
          break;
        }
      }
    }
    if (!swapped) break;
  }
  if (untangled) {
    actions.push('untangled crossed edges');
    if (countInv().length === 0) {
      return { changed: true, summary: `Fixed shape "${poly.id}" (${actions.join(', ')})` };
    }
  }

  // 4. Attenuate aggressive curve control points that fold edges back over themselves
  for (let iter = 0; iter < 5; iter++) {
    if (countInv().length === 0) break;
    let curveReduced = false;
    const vCount = poly.vertices.length;
    for (let k = 0; k < vCount; k++) {
      const v = poly.vertices[k];
      const next = poly.vertices[(k + 1) % vCount];
      if (!v.curveControl) continue;
      const midX = (v.x + next.x) * 0.5;
      const midZ = (v.z + next.z) * 0.5;
      const dist = detHypot(v.curveControl[0] - midX, v.curveControl[1] - midZ);
      if (dist < 0.12) {
        v.curveControl = undefined;
      } else {
        v.curveControl = [
          round3(midX + (v.curveControl[0] - midX) * 0.5),
          round3(midZ + (v.curveControl[1] - midZ) * 0.5),
        ];
      }
      curveReduced = true;
      changed = true;
    }
    if (!curveReduced) break;
    if (!actions.includes('relaxed curved edge')) actions.push('relaxed curved edge');
  }
  if (countInv().length === 0 && changed) {
    return { changed: true, summary: `Fixed shape "${poly.id}" (${actions.join(', ')})` };
  }

  // 5. Soften overly steep local elevation nodes on the polygon
  if (poly.elevationNodes && poly.elevationNodes.length > 0) {
    for (let iter = 0; iter < 6; iter++) {
      if (countInv().length === 0) break;
      let elevSoftened = false;
      for (const node of poly.elevationNodes) {
        if (Math.abs(node.deltaY) / Math.max(0.25, node.radius) > 0.65) {
          node.deltaY = round3(node.deltaY * 0.78);
          node.radius = round3(node.radius * 1.18);
          elevSoftened = true;
          changed = true;
        }
      }
      if (!elevSoftened) break;
      if (!actions.includes('softened sculpt slope')) actions.push('softened sculpt slope');
    }
  }

  // 6. Relax acute folded spike vertex closest to the pinch
  for (let iter = 0; iter < 6; iter++) {
    const inv = countInv();
    if (inv.length === 0) break;
    const centroid = computeTriListCentroid(inv);
    const k = findNearestPolygonVertexIndex(poly, centroid);
    const n = poly.vertices.length;
    const prev = poly.vertices[(k - 1 + n) % n];
    const curr = poly.vertices[k];
    const next = poly.vertices[(k + 1) % n];
    const midX = (prev.x + next.x) * 0.5;
    const midZ = (prev.z + next.z) * 0.5;
    curr.x = round3(curr.x + (midX - curr.x) * 0.25);
    curr.z = round3(curr.z + (midZ - curr.z) * 0.25);
    if (curr.y !== undefined && Math.abs(curr.y) > 0.01) {
      curr.y = round3(curr.y * 0.75);
    }
    changed = true;
    if (!actions.includes('relaxed pinched vertex')) actions.push('relaxed pinched vertex');
  }

  return {
    changed,
    summary: changed
      ? `Adjusted shape "${poly.id}" (${actions.join(', ')})`
      : `Could not auto-fix shape "${poly.id}"`,
  };
}

function fixPinchedPiece(piece: ModularPieceInstance): {
  changed: boolean;
  summary: string;
} {
  let changed = false;
  const actions: string[] = [];
  const clampBank = (v: number | undefined): number | undefined => {
    if (v === undefined || Math.abs(v) <= 65) return v;
    changed = true;
    return Math.sign(v) * 65;
  };
  piece.bankDeg = clampBank(piece.bankDeg);
  piece.startBankDeg = clampBank(piece.startBankDeg);
  piece.endBankDeg = clampBank(piece.endBankDeg);
  if (changed) actions.push('clamped banking');

  const width = piece.width ?? 1.8;
  if (piece.kind === 'curve' && (piece.radius ?? 2.4) < width * 0.72) {
    piece.radius = round2(Math.max(1.2, width * 0.75));
    changed = true;
    actions.push('widened curve radius');
  }

  const len = piece.length ?? 3.0;
  if (piece.deltaY !== undefined && Math.abs(piece.deltaY) > len * 0.85) {
    piece.deltaY = round2(Math.sign(piece.deltaY) * len * 0.75);
    changed = true;
    actions.push('softened ramp height');
  }
  if (piece.peakHeight !== undefined && Math.abs(piece.peakHeight) > len * 0.45) {
    piece.peakHeight = round2(Math.sign(piece.peakHeight) * len * 0.35);
    changed = true;
    actions.push('softened hill height');
  }
  if (piece.skew !== undefined && Math.abs(piece.skew) > 0.01) {
    let invCount = collectInvertedPlayableTris(
      buildModularPiece(piece, { deferCurbs: true }).surfaceTriangles
    ).length;
    for (let iter = 0; iter < 8 && invCount > 0 && Math.abs(piece.skew) > 0.1; iter++) {
      piece.skew = round2(piece.skew * 0.6);
      changed = true;
      invCount = collectInvertedPlayableTris(
        buildModularPiece(piece, { deferCurbs: true }).surfaceTriangles
      ).length;
    }
    if (changed && !actions.includes('reduced extreme skew')) {
      actions.push('reduced extreme skew');
    }
  }

  return {
    changed,
    summary: changed
      ? `Adjusted piece "${piece.id}" (${actions.join(', ')})`
      : `Could not auto-fix piece "${piece.id}"`,
  };
}

/**
 * Applies a targeted, minimal, deterministic fix directly to `course` (intended
 * to run inside `CourseDesignerEngine.mutateCourse` so it is 100% Undoable!).
 */
export function applyQualityIssueFix(
  course: CourseDefinition,
  activeHoleIndex: number,
  issue: HoleQualityIssue
): QualityFixResult {
  const targetHoleIdx = issue.holeIndex ?? activeHoleIndex;
  const hole = course.holes[targetHoleIdx];

  switch (issue.kind) {
    case 'pinched_turf': {
      if (!hole) return { fixed: false, summary: 'Active hole not found.' };
      const sel = issue.selection;
      if (sel && (sel.kind === 'spline' || sel.kind === 'spline_point')) {
        const sp = hole.splines.find((s) => s.id === sel.id);
        if (sp) {
          const res = fixPinchedSpline(sp);
          return {
            fixed: res.changed,
            summary: res.summary,
            focusPosition: issue.position,
            selection: sel,
          };
        }
      }
      if (
        sel &&
        (sel.kind === 'polygon' ||
          sel.kind === 'polygon_vertex' ||
          sel.kind === 'polygon_curve')
      ) {
        const poly = hole.polygons.find((p) => p.id === sel.id);
        if (poly) {
          const res = fixPinchedPolygon(poly);
          return {
            fixed: res.changed,
            summary: res.summary,
            focusPosition: issue.position,
            selection: sel,
          };
        }
      }
      if (sel && sel.kind === 'piece') {
        const piece = hole.pieces.find((p) => p.id === sel.id);
        if (piece) {
          const res = fixPinchedPiece(piece);
          return {
            fixed: res.changed,
            summary: res.summary,
            focusPosition: issue.position,
            selection: sel,
          };
        }
      }
      if (sel && sel.kind === 'hole_elevation' && hole.elevationNodes) {
        const idx = sel.subIndex ?? issue.entityIndex ?? -1;
        const node = hole.elevationNodes[idx];
        if (node) {
          node.deltaY = round3(node.deltaY * 0.72);
          node.radius = round3(Math.max(node.radius * 1.25, Math.abs(node.deltaY) * 1.5));
          return {
            fixed: true,
            summary: `Softened steep elevation sculpt node #${idx + 1}`,
            focusPosition: [node.x, node.deltaY, node.z],
            selection: sel,
          };
        }
      }
      return {
        fixed: false,
        summary: 'Could not identify an auto-fixable target for this turf pinch.',
      };
    }

    case 'missing_geometry': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      const teePos: Vec3Tuple = hole.tee?.position
        ? [...hole.tee.position]
        : [0, 0, 2.5];
      const piece = createPieceFromPreset('straight', teePos, hole.tee?.yawDeg ?? 0);
      hole.pieces.push(piece);
      return {
        fixed: true,
        summary: `Added starter fairway piece "${piece.id}" at the tee`,
        focusPosition: [...piece.position],
        selection: { kind: 'piece', id: piece.id },
      };
    }

    case 'invalid_spline': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      const idx =
        issue.entityId !== undefined
          ? hole.splines.findIndex((s) => s.id === issue.entityId)
          : (issue.entityIndex ?? -1);
      if (idx < 0 || idx >= hole.splines.length) {
        return { fixed: false, summary: 'Spline not found.' };
      }
      const sp = hole.splines[idx];
      if (!Array.isArray(sp.points) || sp.points.length === 0) {
        hole.splines.splice(idx, 1);
        return {
          fixed: true,
          summary: `Removed empty spline "${sp.id}"`,
          selection: null,
        };
      }
      if (sp.points.length === 1) {
        const p0 = sp.points[0];
        sp.points.push({
          ...p0,
          position: [p0.position[0], p0.position[1], round3(p0.position[2] - 2.5)],
        });
      }
      const validMouths = new Set<string>(['shaped', 'ledge', 'open', 'closed']);
      if (sp.startMouth !== undefined && !validMouths.has(sp.startMouth)) {
        sp.startMouth = 'shaped';
      }
      if (sp.endMouth !== undefined && !validMouths.has(sp.endMouth)) {
        sp.endMouth = 'shaped';
      }
      for (const pt of sp.points) {
        if (pt.fillAngleDeg !== undefined) {
          pt.fillAngleDeg = Number.isFinite(pt.fillAngleDeg)
            ? Math.max(30, Math.min(360, pt.fillAngleDeg))
            : 180;
        }
      }
      return {
        fixed: true,
        summary: `Repaired spline "${sp.id}"`,
        focusPosition: [...sp.points[0].position],
        selection: { kind: 'spline', id: sp.id },
      };
    }

    case 'invalid_polygon': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      const idx =
        issue.entityId !== undefined
          ? hole.polygons.findIndex((p) => p.id === issue.entityId)
          : (issue.entityIndex ?? -1);
      if (idx < 0 || idx >= hole.polygons.length) {
        return { fixed: false, summary: 'Polygon not found.' };
      }
      const poly = hole.polygons[idx];
      hole.polygons.splice(idx, 1);
      return {
        fixed: true,
        summary: `Removed degenerate polygon "${poly.id}" (< 3 vertices)`,
        focusPosition: [...poly.position],
        selection: null,
      };
    }

    case 'invalid_piece_param': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      const piece =
        issue.entityId !== undefined
          ? hole.pieces.find((p) => p.id === issue.entityId)
          : hole.pieces[issue.entityIndex ?? -1];
      if (!piece) return { fixed: false, summary: 'Piece not found.' };
      if (piece.entryAngleDeg !== undefined) {
        piece.entryAngleDeg = Number.isFinite(piece.entryAngleDeg)
          ? Math.max(-360, Math.min(720, piece.entryAngleDeg))
          : 0;
      }
      if (piece.exitAngleDeg !== undefined) {
        piece.exitAngleDeg = Number.isFinite(piece.exitAngleDeg)
          ? Math.max(-360, Math.min(720, piece.exitAngleDeg))
          : 0;
      }
      if (piece.skew !== undefined) {
        piece.skew = Number.isFinite(piece.skew)
          ? Math.max(-24, Math.min(24, piece.skew))
          : 0;
      }
      return {
        fixed: true,
        summary: `Clamped angle/skew parameters on piece "${piece.id}"`,
        focusPosition: [...piece.position],
        selection: { kind: 'piece', id: piece.id },
      };
    }

    case 'invalid_par': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      hole.par = Number.isFinite(hole.par)
        ? Math.max(1, Math.min(10, Math.round(hole.par)))
        : 3;
      return {
        fixed: true,
        summary: `Set Hole ${targetHoleIdx + 1} par to ${hole.par}`,
      };
    }

    case 'invalid_featured_hole': {
      course.featuredHoleIndex = Math.max(
        0,
        Math.min(
          Math.max(0, course.holes.length - 1),
          Number.isFinite(course.featuredHoleIndex)
            ? Math.round(course.featuredHoleIndex!)
            : 0
        )
      );
      return {
        fixed: true,
        summary: `Set featured hole to Hole ${course.featuredHoleIndex + 1}`,
      };
    }

    case 'invalid_featured_view': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      delete hole.featuredView;
      return {
        fixed: true,
        summary: `Cleared invalid featured viewpoint on Hole ${targetHoleIdx + 1}`,
      };
    }

    case 'missing_tee': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      hole.tee = { position: [0, 0, 2.5], yawDeg: 0 };
      return {
        fixed: true,
        summary: `Restored default tee on Hole ${targetHoleIdx + 1}`,
        focusPosition: [0, 0, 2.5],
        selection: { kind: 'tee', id: 'tee' },
      };
    }

    case 'missing_cup': {
      if (!hole) return { fixed: false, summary: 'Hole not found.' };
      const cupId = `${hole.id}-cup`;
      hole.cups = [{ id: cupId, position: [0, 0, -2.5], flagColor: '#ef4444' }];
      return {
        fixed: true,
        summary: `Added cup on Hole ${targetHoleIdx + 1}`,
        focusPosition: [0, 0, -2.5],
        selection: { kind: 'cup', id: cupId },
      };
    }

    case 'payload_budget': {
      // Round overly precise numbers across all holes & trim excessive spline sampling
      for (const h of course.holes) {
        for (const sp of h.splines) {
          if ((sp.samplesPerSegment ?? 12) > 12) {
            sp.samplesPerSegment = 12;
          }
          for (const pt of sp.points) {
            pt.position = [
              round3(pt.position[0]),
              round3(pt.position[1]),
              round3(pt.position[2]),
            ];
            pt.width = round2(pt.width);
          }
        }
        for (const poly of h.polygons) {
          poly.position = [
            round3(poly.position[0]),
            round3(poly.position[1]),
            round3(poly.position[2]),
          ];
          for (const v of poly.vertices) {
            v.x = round3(v.x);
            v.z = round3(v.z);
            if (v.y !== undefined) v.y = round3(v.y);
          }
        }
      }
      return {
        fixed: true,
        summary: 'Compacted coordinate precision & spline sampling density',
      };
    }

    case 'generic': {
      let fixed = false;
      if (course.schemaVersion !== COURSE_SCHEMA_VERSION) {
        course.schemaVersion = COURSE_SCHEMA_VERSION;
        fixed = true;
      }
      if (!course.name || !course.name.trim()) {
        course.name = 'Untitled Course';
        fixed = true;
      }
      return {
        fixed,
        summary: fixed ? 'Repaired course metadata' : 'No automatic fix available',
      };
    }
  }
}
