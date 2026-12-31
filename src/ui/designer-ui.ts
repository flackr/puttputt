import type { SurfaceMaterialId } from '../core/types.ts';
import { SURFACE_PALETTE } from '../scene/materials.ts';
import { resolvePieceRailHeights } from '../course/modular-pieces.ts';
import {
  isPipeSplineProfile,
  resolveFeaturedHoleIndex,
  resolvePolygonEdgeSkirtHeight,
  resolvePolygonEdgeWallHeight,
  resolveSlidingGateSpec,
  resolveSplineMouth,
  resolveSplinePointFillAngleDeg,
  type CourseThemeId,
  type HoleDefinition,
  type ObstacleKind,
  type PropKind,
  type SolidMaterialPreset,
  type SolidShapeKind,
  type SplineMouthKind,
  type SplineProfileKind,
  type WeatherEffectKind,
} from '../course/schema.ts';
import {
  isSmoothSolidShape,
  resolveArchParams,
  resolveSolidSegments,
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
} from '../course/solid-geometry.ts';
import { COURSE_THEMES } from '../course/storage.ts';
import { isPondPolygon } from '../course/water-builder.ts';
import { getAiRouteColorHex } from '../designer/ai-overlay.ts';
import {
  getAnchorableIdFromSelection,
  getObjectAnchorId,
  listDirectAnchoredChildren,
  listValidAnchorTargets,
} from '../designer/anchors.ts';
import {
  findLockableEntity,
  getGroupableIdFromSelection,
  isSelectionLocked,
} from '../designer/grouping.ts';
import {
  findMotionOwnerInHole,
  MOTION_EASING_OPTIONS,
  shouldFreezeMotionOwnerAtBase,
} from '../designer/motion-tools.ts';
import { computeMotionCycleDuration } from '../physics/motion-path.ts';
import {
  getSelectionPivotInfo,
  isSubPointSelection,
  type BumperToolMode,
  type DesignerSelection,
  type DesignerSnapshot,
  type DesignerToolMode,
  type PivotPresetKind,
} from '../designer/editor-state.ts';
import {
  CORE_PIECE_PRESETS,
  type PiecePresetId,
} from '../designer/piece-palette.ts';
import {
  canConvertSelectionToPolygon,
  listGroupMemberEntries,
  listHoleSceneObjects,
  type DesignerObjectFilter,
  type PolygonPresetId,
} from '../designer/shape-tools.ts';
import {
  makeCourseSelectionKey,
  type AppStore,
  type AppUiState,
} from './store.ts';

function esc(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TOOL_BUTTONS: Array<{ id: DesignerToolMode; icon: string; label: string }> = [
  { id: 'select', icon: '↖', label: 'Select' },
  { id: 'place_piece', icon: '🧱', label: 'Track' },
  { id: 'place_spline', icon: '〰', label: 'Path' },
  { id: 'place_polygon', icon: '⬟', label: 'Shapes' },
  { id: 'place_bumper', icon: '🪵', label: 'Walls' },
  { id: 'sculpt', icon: '⛰', label: 'Sculpt' },
  { id: 'place_solid', icon: '🧊', label: 'Solids' },
  { id: 'place_obstacle', icon: '🚧', label: 'Obstacles' },
  { id: 'place_prop', icon: '🌴', label: 'Props' },
  { id: 'move_tee', icon: '🟢', label: 'Tee' },
  { id: 'move_cup', icon: '🚩', label: 'Cup' },
  { id: 'drop_ball', icon: '📍', label: 'Drop Ball' },
];

const POLYGON_PRESETS: Array<{ id: PolygonPresetId; label: string }> = [
  { id: 'fairway_green', label: 'Fairway Green' },
  { id: 'dirt_path', label: '🪨 Dirt Path' },
  { id: 'sand_overlay', label: 'Sand (Flush)' },
  { id: 'ice_overlay', label: 'Ice (Flush)' },
  { id: 'boost_overlay', label: 'Boost (Flush)' },
  { id: 'pond', label: '💧 Pond' },
  { id: 'frozen_pond', label: '🧊 Frozen Pond' },
  { id: 'lava_pond', label: '🌋 Lava Pond' },
  { id: 'island_lawn', label: 'Island Lawn' },
  { id: 'cliff_mesa', label: 'Cliff Land / Mesa' },
];

const OBSTACLE_PRESETS: Array<{ id: ObstacleKind; label: string }> = [
  { id: 'bumper_block', label: 'Wood Bumper' },
  { id: 'bumper_cylinder', label: 'Stone Pillar' },
  { id: 'bumper_pin', label: '🔴 Pinball Pin' },
  { id: 'wedge_ramp', label: 'Mini Ramp' },
  { id: 'bank_ramp', label: 'Bumper Ramp' },
  { id: 'bounce_rock', label: 'Bounce Rock' },
  { id: 'dome_bump', label: 'Speed Mound' },
  { id: 'boost_pad', label: 'Boost Strip' },
  { id: 'rotating_windmill', label: 'Windmill' },
  { id: 'sliding_gate', label: 'Sliding Gate' },
  { id: 'pendulum_blocker', label: 'Pendulum' },
  { id: 'rotating_sweeper', label: '🌀 Sweeper Bar' },
];

const PROP_PRESETS: Array<{ id: PropKind; label: string }> = [
  { id: 'palm_tree', label: 'Palm Tree' },
  { id: 'pine_tree', label: 'Pine Tree' },
  { id: 'snow_pine', label: 'Snow Pine' },
  { id: 'boulder', label: 'Boulder' },
  { id: 'mesa_pillar', label: 'Mesa Spire' },
  { id: 'bench', label: 'Bench' },
  { id: 'lantern', label: 'Lantern' },
  { id: 'wooden_fence', label: 'Fence' },
  { id: 'flower_cluster', label: 'Flowers' },
  { id: 'clubhouse_pavilion', label: 'Pavilion' },
  { id: 'island_cliff', label: 'Cliff' },
];

const SPLINE_PROFILES: Array<{ id: SplineProfileKind; label: string }> = [
  { id: 'flat', label: 'Flat Track' },
  { id: 'half_pipe', label: 'Half-Pipe' },
  { id: 'tube', label: 'Pipe / Tube' },
  { id: 'cliff_ledge', label: 'Cliff Ledge' },
  { id: 'walkway', label: '🪜 Walkway' },
  { id: 'river', label: '🌊 River' },
];

const OBJECT_FILTER_CHIPS: Array<{ id: DesignerObjectFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'tracks', label: 'Tracks' },
  { id: 'shapes', label: 'Shapes' },
  { id: 'animated', label: '🎬 Anim' },
  { id: 'obstacles', label: 'Obstacles' },
  { id: 'solids', label: 'Solids' },
  { id: 'props', label: 'Props' },
  { id: 'groups', label: 'Groups' },
  { id: 'other', label: 'Other' },
];

function isObjectEntrySelected(
  entrySel: DesignerSelection,
  activeSel: DesignerSelection | null,
  multiSel: readonly DesignerSelection[]
): boolean {
  const matches = (s: DesignerSelection | null): boolean => {
    if (!s) return false;
    if (entrySel.kind === 'hole_elevation') {
      return s.kind === 'hole_elevation' && s.subIndex === entrySel.subIndex;
    }
    if (entrySel.kind === 'tee') return s.kind === 'tee';
    if (s.id === entrySel.id) return true;
    return false;
  };
  if (matches(activeSel)) return true;
  return multiSel.some((m) => matches(m));
}

function renderObjectsListPanel(
  hole: HoleDefinition | undefined,
  snap: DesignerSnapshot,
  filter: DesignerObjectFilter
): string {
  if (!hole) return '';
  const allEntries = listHoleSceneObjects(hole, 'all');
  const entries =
    filter === 'all' ? allEntries : listHoleSceneObjects(hole, filter);

  const countFor = (f: DesignerObjectFilter): number => {
    if (f === 'all') return allEntries.length;
    if (f === 'animated') return allEntries.filter((e) => e.animated).length;
    return allEntries.filter((e) => e.category === f).length;
  };

  const filterChips = OBJECT_FILTER_CHIPS.map((chip) => {
    const cnt = countFor(chip.id);
    if (chip.id !== 'all' && chip.id !== 'animated' && chip.id !== filter && cnt === 0) {
      return '';
    }
    return `<button class="des-obj-filter-chip ${filter === chip.id ? 'active' : ''}" data-des-obj-filter="${chip.id}">${esc(chip.label)} <span class="des-obj-count">${cnt}</span></button>`;
  }).join('');

  const rowsHtml =
    entries.length === 0
      ? `<div class="muted small des-obj-empty">No matching objects in this hole.</div>`
      : entries
          .map((entry) => {
            const selected = isObjectEntrySelected(
              entry.selection,
              snap.selection,
              snap.multiSelection
            );
            const depthCls =
              entry.depth && entry.depth > 0
                ? ` depth-${Math.min(2, entry.depth)}`
                : '';
            const lockCls = entry.locked ? ' locked' : '';
            return `<button
              class="des-obj-row ${selected ? 'selected' : ''}${depthCls}${lockCls}"
              data-key="obj-${esc(entry.key)}"
              data-des-obj-kind="${esc(entry.selection.kind)}"
              data-des-obj-id="${esc(entry.selection.id)}"
              ${entry.selection.subIndex !== undefined ? `data-des-obj-sub="${entry.selection.subIndex}"` : ''}
            >
              <span class="des-obj-icon">${entry.icon}</span>
              <span class="des-obj-label">${esc(entry.label)}</span>
              ${entry.locked ? '<span class="des-obj-badge" title="Locked (Ctrl+Click in 3D to select)">🔒</span>' : ''}
              ${entry.animated ? '<span class="des-obj-badge" title="Animated">🎬</span>' : ''}
              ${entry.sublabel ? `<span class="des-obj-sub">${esc(entry.sublabel)}</span>` : ''}
            </button>`;
          })
          .join('');

  return `
    <div class="des-objects-panel" data-key="des-objects-panel">
      <div class="des-obj-filters">${filterChips}</div>
      <div class="des-objects-list" role="listbox" aria-label="Scene Objects">${rowsHtml}</div>
      <div class="muted small des-obj-hint">Hover to highlight • Click or ↑/↓ to select</div>
    </div>
  `;
}

export function renderDesignerLibraryTab(state: AppUiState): string {
  const collab = state.activeRoom?.designer;
  const saved = state.designer.savedCourses;

  const collabBanner = collab?.active
    ? `
      <div class="collab-card">
        <div>
          <strong>🤝 Collaborative Build Active in Room</strong>
          <div class="muted small">
            "${esc(collab.course.name)}" (${collab.course.holes.length} hole${collab.course.holes.length === 1 ? '' : 's'}) • Last edit by ${esc(collab.lastEditorAlias)}
          </div>
        </div>
        <button class="primary-btn" data-action="des-join-collab">Join Build</button>
      </div>
    `
    : '';

  const savedRows =
    saved.length === 0
      ? `<p class="muted small">No saved custom courses yet. Create a new course or import a <code>.puttputt.json</code> file below!</p>`
      : saved
          .map(
            (c) => `
          <div class="room-row designer-saved-row">
            <div class="designer-saved-main">
              ${
                c.thumbnailUrl
                  ? `<img class="designer-course-thumb" src="${esc(c.thumbnailUrl)}" alt="${esc(c.name)} preview" loading="lazy" />`
                  : `<div class="designer-course-thumb designer-course-thumb-fallback" aria-hidden="true">⛳</div>`
              }
              <div>
                <strong>${esc(c.name)}</strong>
                <div class="muted small">${c.holeCount} hole${c.holeCount === 1 ? '' : 's'} • ${esc(c.description || 'Custom course')}</div>
              </div>
            </div>
            <div class="inline-actions">
              <button class="secondary-btn" data-des-open="${esc(makeCourseSelectionKey('custom', c.id))}">Edit</button>
              <button class="chip-btn" data-des-play="${esc(makeCourseSelectionKey('custom', c.id))}">Play</button>
              <button class="icon-btn" data-des-del="${esc(c.id)}" title="Delete">✕</button>
            </div>
          </div>
        `
          )
          .join('');

  return `
    <div class="section">
      <h2 class="panel-subtitle">Hybrid 3D Course Designer</h2>
      <p class="muted small">
        Snap together modular tracks with watertight mitered rails, sculpt curved 3D splines,
        paint flush sand/ice traps, add moving windmills, build together in Multiplayer rooms,
        and drop your ball anywhere to playtest!
      </p>
      ${collabBanner}
      <div class="two-col">
        <button class="primary-btn" data-action="des-new-course">+ New Course</button>
        <button class="secondary-btn" data-action="enter-designer">Continue Draft</button>
      </div>
      <label class="secondary-btn file-import-btn">
        ⬆ Import .puttputt.json
        <input id="des-import-file" type="file" accept=".json,application/json" style="display:none" />
      </label>

      <div class="divider"></div>
      <h3 class="section-heading">Saved Custom Courses (${saved.length})</h3>
      <div class="stack-sm">${savedRows}</div>
    </div>
  `;
}

function renderSubPalette(state: AppUiState): string {
  const snap = state.designer.snapshot;
  if (!snap) return '';

  if (snap.tool === 'place_piece') {
    const chips = CORE_PIECE_PRESETS.map(
      (p) =>
        `<button class="des-sub-btn ${snap.piecePreset === p.id ? 'active' : ''}" data-des-piece="${p.id}">${esc(p.shortLabel)}</button>`
    ).join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Parametric Track Segments</div>
        <div class="des-chip-grid">${chips}</div>
        <p class="muted small">
          Click to place (hold <strong>Shift</strong> to place multiple). Any Track segment can bend (±360°), climb/drop, bank, or toggle rails in the inspector!
        </p>
        <label class="checkbox-row small">
          <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
          <span>🧲 Snap to Nearby Sockets</span>
        </label>
        <label class="des-inline-field">
          <span>Grid</span>
          <select id="des-grid-snap" class="select-input compact">
            <option value="0" ${snap.gridSnap === 0 ? 'selected' : ''}>Free</option>
            <option value="0.25" ${snap.gridSnap === 0.25 ? 'selected' : ''}>0.25m</option>
            <option value="0.5" ${snap.gridSnap === 0.5 ? 'selected' : ''}>0.50m</option>
          </select>
        </label>
      </div>
    `;
  }

  if (snap.tool === 'place_spline') {
    const profileChips = SPLINE_PROFILES.map((p) => {
      const active =
        snap.splineProfile === p.id &&
        !(p.id === 'tube' && snap.splineEntryHole) &&
        !(p.id === 'walkway' && snap.splineWalkwayHub) &&
        !(p.id === 'river' && snap.splineLavaRiver);
      return `<button class="des-sub-btn ${active ? 'active' : ''}" data-des-spline-profile="${p.id}">${esc(p.label)}</button>`;
    }).join('');
    const pipeHoleActive = snap.splineProfile === 'tube' && snap.splineEntryHole;
    const walkwayHubActive =
      snap.splineProfile === 'walkway' && snap.splineWalkwayHub;
    const lavaRiverActive =
      snap.splineProfile === 'river' && snap.splineLavaRiver;
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">3D Paths, Walkways &amp; Rivers</div>
        <div class="des-chip-grid">
          ${profileChips}
          <button class="des-sub-btn ${lavaRiverActive ? 'active' : ''}" data-des-spline-profile="river" data-des-spline-lava="1">🌋 Lava River</button>
          <button class="des-sub-btn ${walkwayHubActive ? 'active' : ''}" data-des-spline-profile="walkway" data-des-spline-hub="1">🪜 Walkway Hub</button>
          <button class="des-sub-btn ${pipeHoleActive ? 'active' : ''}" data-des-spline-profile="tube" data-des-spline-hole="1">🕳 Pipe Hole</button>
        </div>
        <label class="checkbox-row small">
          <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
          <span>🧲 Snap to Sockets &amp; Walls</span>
        </label>
        ${
          walkwayHubActive
            ? ''
            : '<button class="secondary-btn compact-btn" data-action="des-clear-sel">+ Start New Spline</button>'
        }
        <p class="muted small">
          ${
            walkwayHubActive
              ? 'Click near any cliff/shape edge or walkway to snap a 4-way <strong>Walkway Hub</strong> with auto-open railings for cliff landings, 90° turns, T-junctions &amp; 4-way hubs!'
              : 'Click to place &amp; extend 3D control points. Use <strong>Half-Pipe</strong>, <strong>Pipe / Tube</strong>, <strong>Pipe Hole</strong>, <strong>Walkway</strong>, <strong>Walkway Hub</strong>, or <strong>River</strong>!'
          }
        </p>
      </div>
    `;
  }

  if (snap.tool === 'place_bumper') {
    const isSpanMode =
      snap.bumperKind === 'remove_span' || snap.bumperKind === 'add_span';
    const hasPointA = Boolean(snap.pendingWallPointA);
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Bumper Walls & Openings</div>
        <div class="des-chip-grid">
          <button class="des-sub-btn ${snap.bumperKind === 'line' ? 'active' : ''}" data-des-bumper="line">Line Wall</button>
          <button class="des-sub-btn ${snap.bumperKind === 'spline' ? 'active' : ''}" data-des-bumper="spline">Spline Wall</button>
          <button class="des-sub-btn ${snap.bumperKind === 'remove_span' ? 'active' : ''}" data-des-bumper="remove_span">✂ Remove Wall</button>
          <button class="des-sub-btn ${snap.bumperKind === 'add_span' ? 'active' : ''}" data-des-bumper="add_span">＋ Add Wall Back</button>
        </div>
        ${
          isSpanMode
            ? `
          <p class="muted small">
            ${
              hasPointA
                ? `<strong>Point A placed</strong> — click <strong>Point B</strong> along the course edge to ${snap.bumperKind === 'remove_span' ? 'remove the bumper wall' : 'add the bumper wall back'}!`
                : `Click <strong>Point A</strong>, then <strong>Point B</strong> along any course piece edge to ${snap.bumperKind === 'remove_span' ? 'cut out the bumper wall between them' : 'restore or add a bumper wall between them'}.`
            }
          </p>
          ${hasPointA ? '<button class="secondary-btn compact-btn" data-action="des-clear-sel">Cancel Point A</button>' : ''}
        `
            : `
          <label class="checkbox-row small">
            <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
            <span>🧲 Auto-Join Endpoints</span>
          </label>
          <button class="secondary-btn compact-btn" data-action="des-clear-sel">+ Start New Wall</button>
          <p class="muted small">
            Click to start & extend wall segments. Touching line & spline bumper endpoints automatically weld into seamless mitered rails!
          </p>
        `
        }
      </div>
    `;
  }

  if (snap.tool === 'place_polygon') {
    const chips = POLYGON_PRESETS.map(
      (p) =>
        `<button class="des-sub-btn ${snap.polygonPreset === p.id ? 'active' : ''}" data-des-poly="${p.id}">${esc(p.label)}</button>`
    ).join('');
    const isDraw = snap.polygonDrawMode === 'draw';
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Draw Shapes & Curves</div>
        <div class="des-chip-grid">
          <button class="des-sub-btn ${isDraw ? 'active' : ''}" data-des-poly-mode="draw">✏ Draw Points</button>
          <button class="des-sub-btn ${!isDraw ? 'active' : ''}" data-des-poly-mode="preset">⬟ Stamp Preset</button>
        </div>
        ${
          isDraw
            ? `
          <div class="des-chip-grid">
            <button class="des-sub-btn ${!snap.polygonCurveEdge ? 'active' : ''}" data-des-poly-curve="0">📏 Straight</button>
            <button class="des-sub-btn ${snap.polygonCurveEdge ? 'active' : ''}" data-des-poly-curve="1">〰 Curved</button>
          </div>
          <label class="checkbox-row small">
            <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
            <span>🧲 Snap & Auto-Open Self-Join</span>
          </label>
          <button class="secondary-btn compact-btn" data-action="des-clear-sel">${snap.polygonInsertAnchor ? '↺ Pick Edge / New Shape' : '+ Start New Shape'}</button>
        `
            : ''
        }
        <div class="des-sub-title" style="margin-top:6px;">Surface</div>
        <div class="des-chip-grid">${chips}</div>
        <p class="muted small">
          ${
            isDraw
              ? snap.polygonInsertAnchor
                ? '<strong>Start side marked</strong> — click to insert new points along the highlighted wall side! Click <em>Pick Edge / New Shape</em> to switch walls or start fresh.'
                : 'Click a wall near a vertex on an existing shape to choose which side to insert on, or click open space to draw a new shape!'
              : 'Click anywhere to stamp a preset shape (hold <strong>Shift</strong> to place multiple). Switch to Draw Points or Select a vertex to curve any edge or corner!'
          }
        </p>
      </div>
    `;
  }

  if (snap.tool === 'sculpt') {
    const isRaise = snap.sculptDeltaY >= 0;
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Elevation Sculpt</div>
        <div class="des-chip-grid">
          <button class="des-sub-btn ${isRaise ? 'active' : ''}" data-des-sculpt-dir="raise">+ Mound</button>
          <button class="des-sub-btn ${!isRaise ? 'active' : ''}" data-des-sculpt-dir="lower">- Bowl</button>
        </div>
        <label class="des-slider-field">
          <span>Height (${snap.sculptDeltaY > 0 ? '+' : ''}${snap.sculptDeltaY.toFixed(2)}m)</span>
          <input id="des-sculpt-dy" type="range" min="-0.65" max="0.65" step="0.05" value="${snap.sculptDeltaY}" />
        </label>
        <label class="des-slider-field">
          <span>Radius (${snap.sculptRadius.toFixed(2)}m)</span>
          <input id="des-sculpt-rad" type="range" min="0.45" max="3.0" step="0.05" value="${snap.sculptRadius}" />
        </label>
        <div class="des-check-grid">
          <label class="checkbox-row small">
            <input id="des-sculpt-green" type="checkbox" ${snap.sculptAffectGreen ? 'checked' : ''} />
            <span>Sculpt Green</span>
          </label>
          <label class="checkbox-row small">
            <input id="des-sculpt-island" type="checkbox" ${snap.sculptAffectIsland ? 'checked' : ''} />
            <span>Sculpt Island</span>
          </label>
        </div>
        <p class="muted small">Toggle Green and/or Island Lawn targets to raise hills, snowbanks, or sunken basins!</p>
      </div>
    `;
  }

  if (snap.tool === 'place_obstacle') {
    const chips = OBSTACLE_PRESETS.map(
      (o) =>
        `<button class="des-sub-btn ${snap.obstacleKind === o.id ? 'active' : ''}" data-des-obs="${o.id}">${esc(o.label)}</button>`
    ).join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Static & Animated Obstacles</div>
        <div class="des-chip-grid">${chips}</div>
        <p class="muted small" style="margin-top:6px;">Click to place (hold <strong>Shift</strong> to place multiple).</p>
      </div>
    `;
  }

  if (snap.tool === 'place_solid') {
    const shapeChips = SOLID_SHAPE_CATALOG.map(
      (s) =>
        `<button class="des-sub-btn ${snap.solidShape === s.id ? 'active' : ''}" data-des-solid-shape="${s.id}">${s.icon} ${esc(s.label)}</button>`
    ).join('');
    const presetOpts = Object.values(SOLID_MATERIAL_PRESETS)
      .map(
        (p) =>
          `<option value="${p.id}" ${snap.solidPreset === p.id ? 'selected' : ''}>${esc(p.label)}</option>`
      )
      .join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Composable 3D Solids</div>
        <div class="des-chip-grid">${shapeChips}</div>
        <label class="des-inline-field" style="margin-top:8px;">
          <span>Preset</span>
          <select id="des-solid-preset" class="select-input compact">${presetOpts}</select>
        </label>
        <label class="des-inline-field" style="margin-top:6px;">
          <span>Color</span>
          <input id="des-solid-color" type="color" value="${esc(snap.solidColor)}" style="height:26px;width:54px;border:none;background:transparent;cursor:pointer;" />
        </label>
        <p class="muted small" style="margin-top:6px;">
          Click anywhere to place (hold <strong>Shift</strong> to place multiple). In Select mode, Shift+Click objects and press <strong>Ctrl+G</strong> to group!
        </p>
      </div>
    `;
  }

  if (snap.tool === 'place_prop') {
    const chips = PROP_PRESETS.map(
      (p) =>
        `<button class="des-sub-btn ${snap.propKind === p.id ? 'active' : ''}" data-des-prop="${p.id}">${esc(p.label)}</button>`
    ).join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Scenery Props</div>
        <div class="des-chip-grid">${chips}</div>
        <p class="muted small" style="margin-top:6px;">Click to place (hold <strong>Shift</strong> to place multiple).</p>
      </div>
    `;
  }

  if (snap.tool === 'drop_ball') {
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Drop Ball Anywhere</div>
        <p class="muted small">
          Click any spot on a ramp, green, spline, or sand trap to immediately drop your ball there and take a practice putt!
        </p>
      </div>
    `;
  }

  if (snap.tool === 'pick_anchor') {
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">📌 Pick Anchor Parent</div>
        <p class="muted small">
          Click any track, shape, spline, ground, or handle in 3D to anchor the selected object to it. Moving or rotating the parent will carry this object along. Press <strong>Esc</strong> to cancel.
        </p>
        <button class="secondary-btn compact-btn" data-action="des-pick-anchor">✕ Cancel Pick</button>
      </div>
    `;
  }

  return `
    <div class="des-sub-section">
      <div class="des-sub-title">Select &amp; Direct Edit</div>
      <p class="muted small">
        Click <strong>anywhere</strong> on a piece, shape, obstacle, or handle to select &amp; drag. Hold <strong>Ctrl</strong> and click/drag a spline or polygon edge to insert a point (or a spline end to extend it); hold <strong>Alt / Option</strong> and click a point to remove it. Hold <strong>Shift</strong> while dragging to move vertically (<strong>Q/E</strong> rotates, <strong>Del</strong> removes).
      </p>
    </div>
  `;
}

function numField(label: string, key: string, value: number, step = 0.05): string {
  return `
    <label class="des-num-field">
      <span>${esc(label)}</span>
      <input type="number" step="${step}" value="${Number(value.toFixed(3))}" data-sel-num="${key}" />
    </label>
  `;
}

function optNumField(
  label: string,
  key: string,
  value: number | undefined,
  step = 1,
  placeholder = 'Auto'
): string {
  const valStr =
    typeof value === 'number' && Number.isFinite(value)
      ? String(Number(value.toFixed(3)))
      : '';
  return `
    <label class="des-num-field">
      <span>${esc(label)}</span>
      <input type="number" step="${step}" value="${valStr}" placeholder="${esc(placeholder)}" data-sel-opt-num="${key}" />
    </label>
  `;
}

function checkField(label: string, key: string, checked: boolean): string {
  return `
    <label class="checkbox-row small">
      <input type="checkbox" ${checked ? 'checked' : ''} data-sel-bool="${key}" />
      <span>${esc(label)}</span>
    </label>
  `;
}

function defaultHexForSurface(surface: SurfaceMaterialId | undefined): string {
  const num =
    SURFACE_PALETTE[surface ?? 'fairway']?.color ??
    SURFACE_PALETTE.fairway.color;
  return `#${num.toString(16).padStart(6, '0')}`;
}

function surfaceColorField(
  currentColor: string | undefined,
  surface: SurfaceMaterialId | undefined,
  label = 'Color'
): string {
  const hex = currentColor ?? defaultHexForSurface(surface);
  return `
    <div class="des-inline-field">
      <span>${esc(label)}</span>
      <div style="display:flex;align-items:center;gap:4px;">
        <input data-key="sel-color-input" type="color" value="${esc(hex)}" data-sel-str="color" style="height:24px;width:44px;border:none;background:transparent;cursor:pointer;" title="Custom surface color (fairways keep checkerboard pattern)" />
        ${
          currentColor
            ? '<button data-key="sel-color-reset" class="chip-btn" data-sel-quick-str="color:" title="Reset to default surface color">↺</button>'
            : ''
        }
      </div>
    </div>
  `;
}

function renderAnchorCard(
  hole: HoleDefinition,
  sel: DesignerSelection,
  isPickingAnchor: boolean
): string {
  const childId = getAnchorableIdFromSelection(sel, hole);
  if (!childId) return '';
  const currentParentId = getObjectAnchorId(hole, childId) ?? '';
  const targets = listValidAnchorTargets(hole, childId);
  const children = listDirectAnchoredChildren(hole, childId);

  const options = [
    `<option value="" ${currentParentId === '' ? 'selected' : ''}>None (Free)</option>`,
    ...targets.map(
      (t) =>
        `<option value="${esc(t.id)}" ${currentParentId === t.id ? 'selected' : ''}>${esc(t.label)}</option>`
    ),
  ].join('');

  return `
    <div class="des-sel-card">
      <div class="des-sel-header">
        <strong>⚓ Anchor Parent</strong>
      </div>
      <label class="des-inline-field">
        <span>Follows</span>
        <select class="select-input compact" data-sel-anchor>
          ${options}
        </select>
      </label>
      <div class="des-hole-ops">
        <button class="chip-btn ${isPickingAnchor ? 'chip-accent' : ''}" data-action="des-pick-anchor">
          ${isPickingAnchor ? '✕ Cancel Pick' : '📌 Pick in 3D'}
        </button>
        ${
          currentParentId
            ? '<button class="chip-btn" data-action="des-unanchor">✕ Unanchor</button>'
            : ''
        }
      </div>
      ${
        children.length > 0
          ? `<div class="muted small">↳ ${children.length} anchored ${children.length === 1 ? 'part follows' : 'parts follow'} this</div>`
          : ''
      }
    </div>
  `;
}

function renderMotionCard(
  hole: HoleDefinition,
  sel: DesignerSelection,
  motionPreviewPlaying: boolean
): string {
  const ownerId =
    sel.kind === 'motion_node' ? sel.id : getGroupableIdFromSelection(sel);
  if (!ownerId) return '';
  const owner = findMotionOwnerInHole(hole, ownerId);
  if (!owner) return '';
  const motion = owner.getMotion();

  if (!motion) {
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🎬 Motion Path</strong>
          <button class="chip-btn chip-accent" data-action="des-motion-add-path">+ Add Motion</button>
        </div>
        <div class="muted small">Animate position, rotation, and scale along keyframes (moves groups &amp; anchored children together).</div>
      </div>
    `;
  }

  const cycleSec = computeMotionCycleDuration(motion);
  const frozenAtStart = shouldFreezeMotionOwnerAtBase(hole, owner.id, sel);
  const activeNodeIdx =
    sel.kind === 'motion_node' && sel.id === owner.id
      ? (sel.subIndex ?? -1)
      : frozenAtStart
        ? 0
        : -1;
  const kfs = motion.keyframes;
  const totalNodes = 1 + kfs.length;

  const startDelay = motion.startDelaySec ?? 0;
  const startDurTag =
    startDelay > 0.001
      ? `Start (Base) +${Number(startDelay.toFixed(1))}s`
      : 'Start (Base)';
  const startRow = `
    <button class="chip-btn ${activeNodeIdx === 0 ? 'chip-accent' : ''}"
      style="width:100%;justify-content:space-between;display:flex;align-items:center;padding:4px 8px;text-align:left;"
      data-motion-select-node="${esc(owner.id)}:0"
      title="Click to inspect &amp; edit Node #1 (object base pose)">
      <span><strong>#1</strong> (${owner.basePose.position[0].toFixed(1)}, ${owner.basePose.position[1].toFixed(1)}, ${owner.basePose.position[2].toFixed(1)})</span>
      <span class="muted small">${startDurTag}</span>
    </button>
  `;

  const targetRows = kfs
    .map((kf, kfIdx) => {
      const nodeIdx = kfIdx + 1;
      const active = nodeIdx === activeNodeIdx;
      const delayTag =
        (kf.delaySec ?? 0) > 0.001
          ? ` +${Number((kf.delaySec ?? 0).toFixed(1))}s`
          : '';
      const durTag = `${Number((kf.durationSec ?? 0).toFixed(1))}s${delayTag} • ${esc(kf.easing ?? 'ease-in-out')}`;
      return `
        <button class="chip-btn ${active ? 'chip-accent' : ''}"
          style="width:100%;justify-content:space-between;display:flex;align-items:center;padding:4px 8px;text-align:left;"
          data-motion-select-node="${esc(owner.id)}:${nodeIdx}"
          title="Click to inspect &amp; edit Node #${nodeIdx + 1} pose">
          <span><strong>#${nodeIdx + 1}</strong> (${kf.position[0].toFixed(1)}, ${kf.position[1].toFixed(1)}, ${kf.position[2].toFixed(1)})</span>
          <span class="muted small">${durTag}</span>
        </button>
      `;
    })
    .join('');

  const nodeRows = `${startRow}${targetRows}`;

  return `
    <div class="des-sel-card">
      <div class="des-sel-header">
        <strong>🎬 Motion (${cycleSec.toFixed(1)}s)</strong>
        <button class="text-btn danger-text" data-action="des-motion-remove-path">Remove</button>
      </div>
      <div class="des-hole-ops" style="margin-bottom:6px;">
        <button class="chip-btn ${motionPreviewPlaying ? 'chip-live' : 'chip-accent'}" data-action="des-motion-preview">
          ${motionPreviewPlaying ? '⏸ Pause' : '▶ Preview'}
        </button>
        <button class="chip-btn" data-motion-add-node="${esc(owner.id)}" data-motion-after="${activeNodeIdx >= 0 ? activeNodeIdx : totalNodes - 1}">+ Node</button>
        ${
          sel.kind === 'motion_node'
            ? `<button class="chip-btn" data-motion-select-owner="${esc(owner.id)}" title="Back to base object properties">← Object</button>`
            : ''
        }
      </div>
      <label class="checkbox-row small">
        <input type="checkbox" ${motion.enabled !== false ? 'checked' : ''} data-motion-setting="enabled" data-motion-owner="${esc(owner.id)}" />
        <span>Enabled</span>
      </label>
      <label class="checkbox-row small">
        <input type="checkbox" ${motion.alternate === true ? 'checked' : ''} data-motion-setting="alternate" data-motion-owner="${esc(owner.id)}" />
        <span>Alternate (Reverse Back)</span>
      </label>
      <div class="des-num-grid" style="margin-top:4px;">
        <label class="des-num-field">
          <span>Phase (s)</span>
          <input type="number" step="0.25" value="${Number((motion.phaseSec ?? 0).toFixed(2))}" data-motion-phase="${esc(owner.id)}" />
        </label>
      </div>
      <div class="des-sub-title" style="margin-top:6px;">Keyframes (${totalNodes})</div>
      <div class="stack-xs">${nodeRows}</div>
    </div>
  `;
}

function renderPivotCard(
  hole: HoleDefinition,
  sel: DesignerSelection,
  isLocked: boolean
): string {
  const info = getSelectionPivotInfo(hole, sel);
  if (!info) return '';
  const [px, py, pz] = info.worldPivot;
  const disabledAttr = isLocked ? 'disabled' : '';
  return `
    <div class="des-sel-card">
      <div class="des-sel-header">
        <strong>🎯 Pivot / Handle</strong>
        ${info.isCustom ? '<span class="muted small">Rotation &amp; motion center</span>' : '<span class="muted small">Default</span>'}
      </div>
      <div class="des-num-grid">
        <label class="des-num-field">
          <span>Pivot X</span>
          <input type="number" step="0.1" value="${Number(px.toFixed(3))}" data-pivot-axis="0" ${disabledAttr} />
        </label>
        <label class="des-num-field">
          <span>Pivot Y</span>
          <input type="number" step="0.1" value="${Number(py.toFixed(3))}" data-pivot-axis="1" ${disabledAttr} />
        </label>
        <label class="des-num-field">
          <span>Pivot Z</span>
          <input type="number" step="0.1" value="${Number(pz.toFixed(3))}" data-pivot-axis="2" ${disabledAttr} />
        </label>
      </div>
      <div class="des-hole-ops" style="margin-top:6px;">
        <button class="chip-btn" data-pivot-preset="center" ${disabledAttr} title="Move pivot to object center without moving geometry">Center</button>
        ${
          info.supportsBottom
            ? `<button class="chip-btn" data-pivot-preset="bottom" ${disabledAttr} title="Move pivot to bottom-center without moving geometry">Bottom</button>`
            : `<button class="chip-btn" data-pivot-preset="reset" ${disabledAttr} title="Reset pivot to default origin without moving geometry">Reset</button>`
        }
      </div>
    </div>
  `;
}

function renderSelectionInspector(state: AppUiState): string {
  const snap = state.designer.snapshot;
  if (!snap) return '';
  const hole = snap.course.holes[snap.activeHoleIndex];
  if (!hole) return '';

  const editGroupBanner = snap.activeEditGroupId
    ? `<div class="des-sel-card" style="padding:6px 8px;">
         <div class="des-sel-header">
           <span>📂 Editing Inside Group</span>
           <button class="chip-btn" data-action="des-exit-group">↑ Exit Group</button>
         </div>
       </div>`
    : '';

  if (snap.multiSelection.length > 1) {
    const allSubPoints = snap.multiSelection.every((ms) =>
      isSubPointSelection(ms)
    );
    if (allSubPoints) {
      const hasPolyPts = snap.multiSelection.some(
        (ms) =>
          ms.kind === 'polygon_vertex' || ms.kind === 'polygon_interior'
      );
      const anySmooth =
        hasPolyPts &&
        snap.multiSelection.every((ms) => {
          if (ms.subIndex === undefined) return false;
          const poly = hole.polygons.find((p) => p.id === ms.id);
          if (!poly) return false;
          if (ms.kind === 'polygon_vertex') {
            return Boolean(poly.vertices[ms.subIndex]?.smooth);
          }
          if (ms.kind === 'polygon_interior') {
            return Boolean(poly.interiorPoints?.[ms.subIndex]?.smooth);
          }
          return true;
        });
      return `
        ${editGroupBanner}
        <div class="des-sel-card">
          <div class="des-sel-header">
            <strong>🔹 ${snap.multiSelection.length} Vertices Selected</strong>
            <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
          </div>
          ${
            hasPolyPts
              ? `<label class="checkbox-row small" style="margin-bottom:4px;">
                   <input type="checkbox" data-sel-bool="smooth" ${anySmooth ? 'checked' : ''} />
                   <span>Smooth Slope Transition</span>
                 </label>`
              : ''
          }
          <p class="muted small">
            Drag any selected vertex to move all together, drag the yellow arrow to raise/lower together, or Shift+Click / Shift+Drag box to change selection.
          </p>
        </div>
      `;
    }

    const itemLabels = snap.multiSelection.map((ms) => {
      if (ms.kind === 'group') {
        const g = hole.groups?.find((x) => x.id === ms.id);
        return `📦 ${g?.name ?? 'Group'}`;
      }
      if (ms.kind === 'solid') {
        const s = hole.solids?.find((x) => x.id === ms.id);
        return `🧊 ${s?.shape ?? 'Solid'}`;
      }
      if (ms.kind === 'prop') {
        const p = hole.props.find((x) => x.id === ms.id);
        return `🌴 ${p?.kind ?? 'Prop'}`;
      }
      return ms.kind;
    });
    const allLocked = snap.multiSelection.every((ms) =>
      isSelectionLocked(hole, ms)
    );
    return `
      ${editGroupBanner}
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🧩 ${snap.multiSelection.length} Objects Selected</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete All</button>
        </div>
        <div class="muted small" style="margin-bottom:4px;">${esc(itemLabels.join(' • '))}</div>
        <p class="muted small">Drag any highlighted object to move all together, Shift+Click or Shift+Drag box to adjust, or group them.</p>
        <div class="des-hole-ops" style="margin-top:6px;">
          <button class="chip-btn chip-accent" data-action="des-group-sel" title="Group selected objects (Ctrl+G)">📦 Group (Ctrl+G)</button>
          <button class="chip-btn" data-action="des-copy-sel" title="Copy selected objects (Ctrl+C)">📋 Copy</button>
          <button class="chip-btn" data-action="des-toggle-lock" title="Lock or unlock all selected objects">${allLocked ? '🔓 Unlock All' : '🔒 Lock All'}</button>
        </div>
      </div>
    `;
  }

  if (!snap.selection) {
    return `${editGroupBanner}<p class="muted small">Select any object in the scene (or from <strong>Objects</strong> on the left), or click <strong>H${snap.activeHoleIndex + 1}</strong> above for Hole Settings. Shift+Click or Shift+Drag to multi-select (<strong>Ctrl+G</strong> to group).</p>${
      snap.clipboardKind
        ? `<div class="des-hole-ops" style="margin-top:6px;"><button class="chip-btn" data-action="des-paste">📥 Paste ${snap.clipboardKind === 'hole' ? 'Hole' : 'Objects'}</button></div>`
        : ''
    }`;
  }
  const sel = snap.selection;

  const mainCard = renderSelectionInspectorCard(hole, sel, snap);
  if (!mainCard) return editGroupBanner;
  const isLocked = isSelectionLocked(hole, sel);
  const isLockable = Boolean(findLockableEntity(hole, sel));
  const canConvert = !isLocked && canConvertSelectionToPolygon(hole, sel);
  const lockedBanner = isLocked
    ? `<div class="des-locked-banner">
         <span>🔒 Locked (Ctrl+Click to select)</span>
         <button class="chip-btn" data-action="des-toggle-lock">🔓 Unlock</button>
       </div>`
    : '';
  const canCopy =
    sel.kind !== 'tee' &&
    sel.kind !== 'cup' &&
    sel.kind !== 'hole_elevation' &&
    sel.kind !== 'motion_node';
  const clipRow =
    canCopy || isLockable || canConvert
      ? `<div class="des-hole-ops" style="margin-top:6px;">
           ${canCopy ? '<button class="chip-btn" data-action="des-copy-sel" title="Copy selection (Ctrl+C)">📋 Copy</button>' : ''}
           ${
             canCopy && snap.clipboardKind
               ? `<button class="chip-btn" data-action="des-paste" title="Paste clipboard (Ctrl+V)">📥 Paste</button>`
               : ''
           }
           ${
             isLockable
               ? `<button class="chip-btn ${isLocked ? 'chip-accent' : ''}" data-action="des-toggle-lock" title="Lock object so normal clicks ignore it (Ctrl+Click still selects)">${isLocked ? '🔓 Unlock' : '🔒 Lock'}</button>`
               : ''
           }
           ${
             canConvert
               ? `<button class="chip-btn chip-accent" data-action="des-convert-to-shape" title="Convert into an editable vertex shape">⬟ Convert to Shape</button>`
               : ''
           }
         </div>`
      : '';
  const pivotCard = renderPivotCard(hole, sel, isLocked);
  const motionCard = renderMotionCard(hole, sel, snap.motionPreviewPlaying);
  return `${editGroupBanner}${lockedBanner}${mainCard}${clipRow}${pivotCard}${motionCard}${renderAnchorCard(hole, sel, snap.tool === 'pick_anchor')}`;
}

function renderSelectionInspectorCard(
  hole: HoleDefinition,
  sel: DesignerSelection,
  snap: DesignerSnapshot
): string {

  if (sel.kind === 'tee') {
    return `
      <div class="des-sel-card">
        <div class="des-sel-header"><strong>🟢 Tee Position</strong></div>
        <div class="des-num-grid">
          ${numField('X', 'x', hole.tee.position[0])}
          ${numField('Y', 'y', hole.tee.position[1])}
          ${numField('Z', 'z', hole.tee.position[2])}
          ${numField('Yaw°', 'yawDeg', hole.tee.yawDeg, 15)}
        </div>
      </div>
    `;
  }

  if (sel.kind === 'cup') {
    const cup = hole.cups.find((c) => c.id === sel.id) ?? hole.cups[0];
    if (!cup) return '';
    return `
      <div class="des-sel-card">
        <div class="des-sel-header"><strong>🚩 Recessed Cup</strong></div>
        <div class="des-num-grid">
          ${numField('X', 'x', cup.position[0])}
          ${numField('Y', 'y', cup.position[1])}
          ${numField('Z', 'z', cup.position[2])}
        </div>
      </div>
    `;
  }

  if (sel.kind === 'piece') {
    const p = hole.pieces.find((item) => item.id === sel.id);
    if (!p) return '';
    if (p.kind === 'walkway_connector') {
      const railMode = (flag: boolean | undefined): 'auto' | 'on' | 'off' =>
        flag === undefined ? 'auto' : flag ? 'on' : 'off';
      const railSelect = (label: string, key: string, flag: boolean | undefined): string => {
        const val = railMode(flag);
        return `
          <label class="des-inline-field">
            <span>${label}</span>
            <select class="select-input compact" data-sel-str="${key}">
              <option value="auto" ${val === 'auto' ? 'selected' : ''}>Auto</option>
              <option value="on" ${val === 'on' ? 'selected' : ''}>Railing</option>
              <option value="off" ${val === 'off' ? 'selected' : ''}>Open</option>
            </select>
          </label>
        `;
      };
      const w = p.width ?? 1.35;
      const l = p.length ?? w;
      return `
        <div class="des-sel-card">
          <div class="des-sel-header">
            <strong>🪜 Walkway Hub (4-Way)</strong>
            <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
          </div>
          <div class="des-num-grid">
            ${numField('X', 'x', p.position[0])}
            ${numField('Y', 'y', p.position[1])}
            ${numField('Z', 'z', p.position[2])}
            ${numField('Yaw°', 'yawDeg', p.yawDeg, 15)}
            ${numField('Width', 'width', w, 0.1)}
            ${numField('Length', 'length', l, 0.1)}
          </div>
          <label class="des-inline-field">
            <span>Deck</span>
            <select class="select-input compact" data-sel-str="surface">
              <option value="wood_bumper" ${(p.surface ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood Boardwalk</option>
              <option value="stone" ${p.surface === 'stone' ? 'selected' : ''}>Stone Platform</option>
              <option value="dirt" ${p.surface === 'dirt' ? 'selected' : ''}>Dirt</option>
              <option value="sand" ${p.surface === 'sand' ? 'selected' : ''}>Sand</option>
            </select>
          </label>
          ${surfaceColorField(p.color, p.surface ?? 'wood_bumper')}
          <label class="des-inline-field">
            <span>Railings</span>
            <select class="select-input compact" data-sel-str="bumperMaterial">
              <option value="wood_bumper" ${(p.bumperMaterial ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood</option>
              <option value="stone" ${p.bumperMaterial === 'stone' ? 'selected' : ''}>Stone</option>
            </select>
          </label>
          <div class="des-check-grid">
            ${checkField('Supports', 'walkwaySupports', p.walkwaySupports !== false)}
            ${checkField('Auto Railings', 'walkwayRailings', p.walkwayRailings !== false)}
          </div>
          <details class="des-advanced" data-key="adv-walkway-hub-sides">
            <summary>Per-Side Railing Overrides (N / S / E / W)</summary>
            ${railSelect('North (-Z)', 'railNorth', p.bumperFront)}
            ${railSelect('South (+Z)', 'railSouth', p.bumperBack)}
            ${railSelect('East (+X)', 'railEast', p.bumperRight)}
            ${railSelect('West (-X)', 'railWest', p.bumperLeft)}
          </details>
          <p class="muted small">
            4-way docking hub: snaps to cliff/shape edges &amp; walkways; railings auto-open on connected sides!
          </p>
        </div>
      `;
    }
    const isPad = p.kind === 'green_pad';
    const rawAngle = p.angleDeg ?? (p.kind === 'curve' ? 90 : 0);
    const rawEntryAngle = p.entryAngleDeg ?? 0;
    const rawExitAngle = p.exitAngleDeg ?? 0;
    const isPitched =
      !isPad &&
      (Math.abs(rawEntryAngle) > 0.5 || Math.abs(rawExitAngle) > 0.5);
    const isCurved = !isPad && !isPitched && Math.abs(rawAngle) > 0.5;
    const slopeProfile =
      p.slopeProfile ?? (p.kind === 'hill' ? 'hill' : 'smooth');
    const effDeltaY = p.deltaY ?? (p.kind === 'ramp' ? 0.45 : 0);
    const { leftH, rightH, backH, frontH, defaultH } =
      resolvePieceRailHeights(p);
    const hasLeft = leftH > 0.001;
    const hasRight = rightH > 0.001;
    const hasBack = backH > 0.001;
    const hasFront = frontH > 0.001;
    const effThickness = p.thickness ?? (isPitched ? 0.22 : 0.35);

    const absRad = (Math.abs(rawAngle) * Math.PI) / 180;
    const minCurveR = (p.width ?? 2.0) * 0.5 + 0.35;
    const effLen = isPitched
      ? (p.length ?? (Math.abs(rawExitAngle - rawEntryAngle) >= 180 ? 7.5 : 3.2))
      : isCurved
        ? p.length !== undefined
          ? Math.max(p.length, minCurveR * absRad)
          : Math.max(minCurveR, p.radius ?? 2.4) * absRad
        : (p.length ?? 3.0);

    const extraNums = isPad
      ? numField('Rad', 'radius', p.radius ?? 2.2, 0.1)
      : [
          numField('Length', 'length', effLen, 0.2),
          numField('Width', 'width', p.width ?? 2.0, 0.1),
          numField('Arc°', 'angleDeg', rawAngle, 15),
          numField('Entry°', 'entryAngleDeg', rawEntryAngle, 15),
          numField('Exit°', 'exitAngleDeg', rawExitAngle, 15),
          numField('Skew', 'skew', p.skew ?? 0, 0.2),
          numField('Rise', 'deltaY', effDeltaY, 0.05),
          numField('Bank°', 'bankDeg', p.bankDeg ?? 0, 2),
          !isPitched && slopeProfile === 'hill'
            ? numField('Peak', 'peakHeight', p.peakHeight ?? 0.35, 0.05)
            : '',
        ].join('');

    const railChecks = isPad
      ? checkField(
          'Outer Rail',
          'bumperOuter',
          p.bumperOuter !== false && defaultH > 0.001
        )
      : `${checkField('Left Rail', 'bumperLeft', hasLeft)}
         ${checkField('Right Rail', 'bumperRight', hasRight)}
         ${checkField('Back Cap', 'bumperBack', hasBack)}
         ${checkField('Front Cap', 'bumperFront', hasFront)}`;

    const advancedHeights = isPad
      ? `
        <details class="des-advanced" data-key="adv-piece-heights">
          <summary>Advanced: Rail &amp; Skirt Heights</summary>
          <div class="des-num-grid">
            ${numField('Rail H', 'bumperHeight', p.bumperOuter === false ? 0 : defaultH, 0.02)}
            ${numField('Skirt H', 'thickness', effThickness, 0.05)}
          </div>
          <div class="des-check-grid">
            ${checkField('Bottom Face', 'bottomCap', p.bottomCap !== false)}
          </div>
        </details>`
      : `
        <details class="des-advanced" data-key="adv-piece-heights">
          <summary>Advanced: Rail, Skirt &amp; Bank</summary>
          <div class="des-num-grid">
            ${optNumField('Start Bank°', 'startBankDeg', p.startBankDeg, 2, 'Auto')}
            ${optNumField('End Bank°', 'endBankDeg', p.endBankDeg, 2, 'Auto')}
            ${numField('Left H', 'bumperLeftHeight', leftH, 0.02)}
            ${numField('Right H', 'bumperRightHeight', rightH, 0.02)}
            ${numField('Back H', 'bumperBackHeight', backH, 0.02)}
            ${numField('Front H', 'bumperFrontHeight', frontH, 0.02)}
            ${numField('Skirt H', 'thickness', effThickness, 0.05)}
          </div>
          <div class="des-check-grid">
            ${checkField('Bottom Face', 'bottomCap', p.bottomCap !== false)}
          </div>
        </details>`;

    const pieceSurfaceOptions = (
      [
        ['fairway', 'Green Fairway'],
        ['wood_bumper', 'Wood (Fast / OOB)'],
        ['sand', 'Sand'],
        ['ice', 'Glacier Ice'],
        ['boost', 'Boost'],
        ['stone', 'Stone (OOB)'],
      ] as const
    )
      .map(
        ([m, label]) =>
          `<option value="${m}" ${(p.surface ?? 'fairway') === m ? 'selected' : ''}>${label}</option>`
      )
      .join('');

    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🧱 ${isPad ? 'Green Pad' : isPitched ? (Math.abs(rawExitAngle - rawEntryAngle) >= 350 ? 'Vertical Loop' : 'Pitched Track') : isCurved ? 'Curved Track' : 'Track Segment'}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', p.position[0])}
          ${numField('Y', 'y', p.position[1])}
          ${numField('Z', 'z', p.position[2])}
          ${numField('Yaw°', 'yawDeg', p.yawDeg, 15)}
          ${extraNums}
        </div>
        ${
          !isPad
            ? `
          <div class="des-hole-ops">
            <button class="chip-btn" data-sel-quick-str="trackShape:flat">Flat</button>
            <button class="chip-btn" data-sel-quick-str="trackShape:jump">Jump 35°</button>
            <button class="chip-btn" data-sel-quick-str="trackShape:crest">Crest</button>
            <button class="chip-btn" data-sel-quick-str="trackShape:arch">Arch</button>
            <button class="chip-btn" data-sel-quick-str="trackShape:loop">360° Loop</button>
          </div>
        `
            : ''
        }
        <label class="des-inline-field">
          <span>Surface</span>
          <select class="select-input compact" data-sel-str="surface">
            ${pieceSurfaceOptions}
          </select>
        </label>
        ${surfaceColorField(p.color, p.surface ?? 'fairway')}
        <label class="des-inline-field">
          <span>Rail Material</span>
          <select class="select-input compact" data-sel-str="bumperMaterial">
            <option value="wood_bumper" ${(p.bumperMaterial ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood</option>
            <option value="stone" ${p.bumperMaterial === 'stone' ? 'selected' : ''}>Stone</option>
            <option value="elastic_bumper" ${p.bumperMaterial === 'elastic_bumper' ? 'selected' : ''}>Bouncy Rubber</option>
          </select>
        </label>
        <div class="des-check-grid">${railChecks}</div>
        ${checkField('Walkable (Player Can Stand)', 'walkable', p.walkable !== false)}
        ${advancedHeights}
        ${
          isPad
            ? `<div class="des-hole-ops">
                 <button class="chip-btn" data-sel-quick-str="openEdgesMode:entry">Open Entry</button>
                 <button class="chip-btn" data-sel-quick-str="openEdgesMode:all_closed">All Walls</button>
                 <button class="chip-btn" data-sel-quick-str="openEdgesMode:all_open">No Walls</button>
               </div>`
            : ''
        }
      </div>
    `;
  }

  if (sel.kind === 'spline' || sel.kind === 'spline_point') {
    const sp = hole.splines.find((item) => item.id === sel.id);
    if (!sp) return '';
    const pt =
      sel.kind === 'spline_point' && sel.subIndex !== undefined
        ? sp.points[sel.subIndex]
        : null;
    const isPipe = isPipeSplineProfile(sp.profile);
    const startMouth = resolveSplineMouth(sp, 'start');
    const endMouth = resolveSplineMouth(sp, 'end');
    const ptFillDeg = pt ? resolveSplinePointFillAngleDeg(sp, pt) : 180;
    const mouthOptions = (selected: SplineMouthKind): string => `
      <option value="shaped" ${selected === 'shaped' ? 'selected' : ''}>Shaped (Flush Funnel)</option>
      <option value="ledge" ${selected === 'ledge' ? 'selected' : ''}>Ledge (Extend Surface)</option>
      <option value="open" ${selected === 'open' ? 'selected' : ''}>Open (No Join)</option>
      <option value="closed" ${selected === 'closed' ? 'selected' : ''}>Closed (End Cap)</option>
    `;
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>〰 ${pt ? `Spline Pt #${(sel.subIndex ?? 0) + 1}/${sp.points.length}` : 'Curved Spline'}</strong>
          <button class="text-btn danger-text" data-action="des-delete-parent">Delete Spline</button>
        </div>
        ${
          pt
            ? `
          <div class="des-num-grid">
            ${numField('X', 'x', pt.position[0])}
            ${numField('Y', 'y', pt.position[1])}
            ${numField('Z', 'z', pt.position[2])}
            ${numField('Width', 'width', pt.width, 0.1)}
            ${numField('Bank°', 'bankDeg', pt.bankDeg ?? 0, isPipe ? 5 : 2)}
            ${isPipe ? numField('Fill°', 'fillAngleDeg', ptFillDeg, 15) : ''}
          </div>
          ${
            !isPipe && sp.profile !== 'river'
              ? `
          <div class="des-check-grid">
            ${checkField('Left Rail', 'leftBumper', pt.leftBumper !== false)}
            ${checkField('Right Rail', 'rightBumper', pt.rightBumper !== false)}
          </div>
          `
              : ''
          }
        `
            : ''
        }
        <label class="des-inline-field">
          <span>Profile</span>
          <select class="select-input compact" data-sel-str="profile">
            ${SPLINE_PROFILES.map(
              (p) =>
                `<option value="${p.id}" ${(sp.profile ?? 'flat') === p.id ? 'selected' : ''}>${esc(p.label)}</option>`
            ).join('')}
          </select>
        </label>
        <label class="des-inline-field">
          <span>Surface</span>
          <select class="select-input compact" data-sel-str="surface">
            <option value="fairway" ${(sp.surface ?? 'fairway') === 'fairway' ? 'selected' : ''}>Green Fairway</option>
            <option value="water" ${sp.surface === 'water' ? 'selected' : ''}>Water (River)</option>
            <option value="lava" ${sp.surface === 'lava' ? 'selected' : ''}>Lava (River)</option>
            <option value="wood_bumper" ${sp.surface === 'wood_bumper' ? 'selected' : ''}>Wood Boardwalk</option>
            <option value="dirt" ${sp.surface === 'dirt' ? 'selected' : ''}>Dirt Path</option>
            <option value="stone" ${sp.surface === 'stone' ? 'selected' : ''}>Stone Path</option>
            <option value="sand" ${sp.surface === 'sand' ? 'selected' : ''}>Sand Path</option>
            <option value="ice" ${sp.surface === 'ice' ? 'selected' : ''}>Glacier Ice</option>
            <option value="boost" ${sp.surface === 'boost' ? 'selected' : ''}>Boost</option>
          </select>
        </label>
        ${surfaceColorField(sp.color, sp.surface ?? 'fairway')}
        ${
          sp.profile !== 'river'
            ? `
          <label class="des-inline-field">
            <span>Rail Material</span>
            <select class="select-input compact" data-sel-str="bumperMaterial">
              <option value="wood_bumper" ${(sp.bumperMaterial ?? (sp.profile === 'cliff_ledge' || sp.profile === 'tube' ? 'stone' : 'wood_bumper')) === 'wood_bumper' ? 'selected' : ''}>Wood</option>
              <option value="stone" ${(sp.bumperMaterial ?? (sp.profile === 'cliff_ledge' || sp.profile === 'tube' ? 'stone' : 'wood_bumper')) === 'stone' ? 'selected' : ''}>Stone</option>
              <option value="elastic_bumper" ${sp.bumperMaterial === 'elastic_bumper' ? 'selected' : ''}>Bouncy Rubber</option>
            </select>
          </label>
        `
            : ''
        }
        ${
          sp.profile === 'river'
            ? `
          <div class="des-num-grid">
            ${numField('Depth', 'recessionDepth', sp.recessionDepth ?? 0.45, 0.05)}
            ${numField('Flow', 'flowSpeed', sp.flowSpeed ?? 1.0, 0.1)}
          </div>
          <label class="des-inline-field">
            <span>Banks</span>
            <select class="select-input compact" data-sel-str="bankStyle">
              <option value="terrain" ${(sp.bankStyle ?? 'terrain') === 'terrain' ? 'selected' : ''}>Earth / Turf</option>
              <option value="rock_wall" ${sp.bankStyle === 'rock_wall' ? 'selected' : ''}>Rock Wall</option>
              <option value="none" ${sp.bankStyle === 'none' ? 'selected' : ''}>Open / None</option>
            </select>
          </label>
          <p class="muted small">
            Flat = still canal • Sloped = flowing river • Steep drop = waterfall • Ends near a Pond auto-connect!
          </p>
        `
            : ''
        }
        ${
          sp.profile === 'walkway'
            ? `
          <div class="des-check-grid">
            ${checkField('Supports', 'walkwaySupports', sp.walkwaySupports !== false)}
            ${checkField('Railings', 'walkwayRailings', sp.walkwayRailings !== false)}
            ${checkField('Auto Stairs', 'walkwayStairs', sp.walkwayStairs !== false)}
          </div>
          <label class="des-inline-field">
            <span>Ground Edge</span>
            <select class="select-input compact" data-sel-str="walkwayGroundBorder">
              <option value="rock_wall" ${(sp.walkwayGroundBorder ?? 'rock_wall') === 'rock_wall' ? 'selected' : ''}>Low Rock Wall</option>
              <option value="bumper" ${sp.walkwayGroundBorder === 'bumper' ? 'selected' : ''}>Low Wood Curb</option>
              <option value="none" ${sp.walkwayGroundBorder === 'none' ? 'selected' : ''}>None (Flush Path)</option>
            </select>
          </label>
        `
            : ''
        }
        ${
          isPipe
            ? `
          <div class="des-hole-ops">
            <button class="chip-btn" data-sel-quick-num="${pt ? 'fillAngleDeg' : 'allFillAngleDeg'}:180">180° Half</button>
            <button class="chip-btn" data-sel-quick-num="${pt ? 'fillAngleDeg' : 'allFillAngleDeg'}:270">270° 3/4</button>
            <button class="chip-btn" data-sel-quick-num="${pt ? 'fillAngleDeg' : 'allFillAngleDeg'}:360">360° Full</button>
          </div>
          <p class="muted small">
            Set <strong>Fill°</strong> per point (30°–360°) &amp; <strong>Bank°</strong> to rotate the open side!
          </p>
          <div class="des-check-grid">
            ${checkField('Floor Entry Hole', 'entryHole', Boolean(sp.entryHole))}
          </div>
          ${
            sp.entryHole
              ? `<div class="des-num-grid">${numField('Hole R', 'entryHoleRadius', sp.entryHoleRadius ?? 0.078, 0.01)}</div>`
              : ''
          }
        `
            : ''
        }
        ${
          !sp.closed && sp.profile !== 'river' && sp.profile !== 'walkway'
            ? `
          <label class="des-inline-field">
            <span>Start Mouth</span>
            <select class="select-input compact" data-sel-str="startMouth">
              ${mouthOptions(startMouth)}
            </select>
          </label>
          <label class="des-inline-field">
            <span>End Mouth</span>
            <select class="select-input compact" data-sel-str="endMouth">
              ${mouthOptions(endMouth)}
            </select>
          </label>
        `
            : ''
        }
        <details class="des-advanced" data-key="adv-spline-heights">
          <summary>Advanced: Rail &amp; Skirt Heights</summary>
          <div class="des-num-grid">
            ${numField('Rail H', 'bumperHeight', sp.bumperHeight ?? 0.12, 0.02)}
            ${numField('Skirt H', 'thickness', sp.thickness ?? (sp.profile === 'cliff_ledge' ? 3.6 : 0.35), 0.05)}
          </div>
          <div class="des-check-grid">
            ${checkField('Bottom Face', 'bottomCap', sp.bottomCap !== false)}
            ${checkField('Walkable', 'walkable', sp.walkable !== false)}
          </div>
        </details>
        ${
          !isPipe && sp.profile !== 'river'
            ? `
        <div class="des-hole-ops">
          <button class="chip-btn" data-sel-quick-bool="allRails:true">All Rails</button>
          <button class="chip-btn" data-sel-quick-bool="allRails:false">No Walls</button>
        </div>
        `
            : ''
        }
        <div class="des-hole-ops">
          <button class="secondary-btn compact-btn" data-action="des-insert-sub">+ Insert Pt</button>
          ${
            pt && sp.points.length > 2
              ? '<button class="chip-btn danger-text" data-action="des-delete-sel">Del Pt</button>'
              : ''
          }
        </div>
      </div>
    `;
  }

  if (
    sel.kind === 'polygon' ||
    sel.kind === 'polygon_vertex' ||
    sel.kind === 'polygon_curve' ||
    sel.kind === 'polygon_interior'
  ) {
    const poly = hole.polygons.find((item) => item.id === sel.id);
    if (!poly) return '';
    const v =
      (sel.kind === 'polygon_vertex' || sel.kind === 'polygon_curve') &&
      sel.subIndex !== undefined
        ? poly.vertices[sel.subIndex]
        : null;
    const ip =
      sel.kind === 'polygon_interior' && sel.subIndex !== undefined
        ? (poly.interiorPoints?.[sel.subIndex] ?? null)
        : null;
    const isCurveHandle = sel.kind === 'polygon_curve' && Boolean(v);
    const hasCurve = Boolean(v?.curveControl);
    const edgeWallH = v ? resolvePolygonEdgeWallHeight(poly, v) : 0;
    const edgeSkirtH = v ? resolvePolygonEdgeSkirtHeight(poly, v) : 0;
    const tiltXSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = Math.tan(
      (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    const ipWorldY = ip
      ? poly.position[1] + (ip.y ?? 0) + ip.x * tiltXSlope + ip.z * tiltZSlope
      : poly.position[1];
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>⬟ ${
            ip
              ? `Interior Pt #${(sel.subIndex ?? 0) + 1}/${poly.interiorPoints?.length ?? 1}`
              : isCurveHandle
                ? `Curve Edge #${(sel.subIndex ?? 0) + 1}`
                : v
                  ? `Vertex #${(sel.subIndex ?? 0) + 1}/${poly.vertices.length}`
                  : `Shape (${poly.surface})`
          }</strong>
          <button class="text-btn danger-text" data-action="des-delete-parent">Delete Shape</button>
        </div>
        ${
          ip
            ? `
          <div class="des-num-grid">
            ${numField('X', 'x', poly.position[0] + ip.x)}
            ${numField('Y', 'y', ipWorldY)}
            ${numField('Z', 'z', poly.position[2] + ip.z)}
          </div>
          <div class="des-check-grid">
            ${checkField('Smooth Slope', 'smooth', Boolean(ip.smooth))}
          </div>
          <p class="muted small">
            Drag the purple arrow (or Shift+Drag) up/down to sculpt a slope or dome. Alt+Click to remove.
          </p>
          <div class="des-hole-ops">
            <button class="chip-btn danger-text" data-action="des-delete-sel">Del Pt</button>
          </div>
        `
            : isCurveHandle && v
            ? `
          <div class="des-num-grid">
            ${numField('Curve X', 'cx', poly.position[0] + (v.curveControl?.[0] ?? v.x))}
            ${numField('Curve Z', 'cz', poly.position[2] + (v.curveControl?.[1] ?? v.z))}
          </div>
          <div class="des-check-grid">
            ${checkField('Edge Wall', 'bumperToNext', edgeWallH > 0.001)}
            ${checkField('Edge Skirt', 'skirtToNext', edgeSkirtH > 0.001)}
            ${checkField('Smooth Slope', 'smooth', Boolean(v.smooth))}
          </div>
          <label class="des-inline-field">
            <span>Edge Border</span>
            <select class="select-input compact" data-sel-str="borderStyleToNext">
              <option value="inherit" ${!v.borderStyleToNext ? 'selected' : ''}>Inherit Shape</option>
              <option value="bumper" ${v.borderStyleToNext === 'bumper' ? 'selected' : ''}>Wood Bumper</option>
              <option value="rock_wall" ${v.borderStyleToNext === 'rock_wall' ? 'selected' : ''}>Rock Wall</option>
            </select>
          </label>
          <details class="des-advanced" data-key="adv-poly-edge-heights">
            <summary>Advanced: Edge Heights</summary>
            <div class="des-num-grid">
              ${numField('Wall H', 'wallHeightToNext', edgeWallH, 0.02)}
              ${numField('Skirt H', 'skirtHeightToNext', edgeSkirtH, 0.05)}
            </div>
          </details>
          <div class="des-hole-ops">
            <button class="secondary-btn compact-btn" data-action="des-toggle-curve">📏 Straighten Edge</button>
          </div>
        `
            : v
              ? `
          <div class="des-num-grid">
            ${numField('X', 'x', poly.position[0] + v.x)}
            ${numField('Y', 'y', poly.position[1] + (v.y ?? 0))}
            ${numField('Z', 'z', poly.position[2] + v.z)}
          </div>
          <div class="des-check-grid">
            ${checkField('Edge Wall', 'bumperToNext', edgeWallH > 0.001)}
            ${checkField('Edge Skirt', 'skirtToNext', edgeSkirtH > 0.001)}
            ${checkField('Smooth Slope', 'smooth', Boolean(v.smooth))}
          </div>
          <label class="des-inline-field">
            <span>Edge Border</span>
            <select class="select-input compact" data-sel-str="borderStyleToNext">
              <option value="inherit" ${!v.borderStyleToNext ? 'selected' : ''}>Inherit Shape</option>
              <option value="bumper" ${v.borderStyleToNext === 'bumper' ? 'selected' : ''}>Wood Bumper</option>
              <option value="rock_wall" ${v.borderStyleToNext === 'rock_wall' ? 'selected' : ''}>Rock Wall</option>
            </select>
          </label>
          <details class="des-advanced" data-key="adv-poly-edge-heights">
            <summary>Advanced: Edge Heights</summary>
            <div class="des-num-grid">
              ${numField('Wall H', 'wallHeightToNext', edgeWallH, 0.02)}
              ${numField('Skirt H', 'skirtHeightToNext', edgeSkirtH, 0.05)}
            </div>
          </details>
          <div class="des-hole-ops">
            <button class="secondary-btn compact-btn" data-action="des-toggle-curve">
              ${hasCurve ? '📏 Straighten Edge' : '〰 Curve Edge'}
            </button>
            ${
              poly.vertices.length >= 3
                ? '<button class="chip-btn" data-action="des-round-corner">🌀 Round Corner</button>'
                : ''
            }
          </div>
        `
              : `
          <div class="des-num-grid">
            ${numField('X', 'x', poly.position[0])}
            ${numField('Y', 'y', poly.position[1])}
            ${numField('Z', 'z', poly.position[2])}
            ${numField('Tilt X°', 'tiltXDeg', poly.tiltXDeg ?? 0, 1)}
            ${numField('Tilt Z°', 'tiltZDeg', poly.tiltZDeg ?? 0, 1)}
          </div>
          <details class="des-advanced" data-key="adv-poly-heights">
            <summary>Advanced: Skirt &amp; Bottom</summary>
            <div class="des-num-grid">
              ${numField('Skirt H', 'thickness', poly.thickness ?? 0.4, 0.05)}
            </div>
            <div class="des-check-grid">
              ${checkField('Bottom Face', 'bottomCap', poly.bottomCap !== false)}
            </div>
          </details>
          <label class="des-inline-field">
            <span>Surface</span>
            <select class="select-input compact" data-sel-str="surface">
              ${(['fairway', 'stone', 'dirt', 'wood_bumper', 'elastic_bumper', 'water', 'lava', 'sand', 'ice', 'boost', 'rough'] as const)
                .map(
                  (m) =>
                    `<option value="${m}" ${poly.surface === m ? 'selected' : ''}>${
                      m === 'water'
                        ? 'Water (Pond)'
                        : m === 'lava'
                          ? 'Lava (Pond)'
                          : m === 'dirt'
                            ? 'Dirt Path (OOB)'
                            : m === 'wood_bumper'
                              ? 'Wood (Fast / OOB)'
                              : m === 'elastic_bumper'
                                ? 'Bouncy Rubber'
                                : m === 'stone'
                                  ? 'Stone'
                                  : m === 'ice' && (poly.recessionDepth ?? 0) > 0.01
                                    ? 'Ice (Frozen Pond)'
                                    : m
                    }</option>`
                )
                .join('')}
            </select>
          </label>
          ${surfaceColorField(poly.color, poly.surface)}
          ${
            isPondPolygon(poly)
              ? `
            <div class="des-num-grid">
              ${numField('Depth', 'recessionDepth', poly.recessionDepth ?? 0.55, 0.05)}
              ${numField('Rock H', 'bumperHeight', poly.bumperHeight ?? 0.18, 0.03)}
            </div>
            <label class="des-inline-field">
              <span>Banks</span>
              <select class="select-input compact" data-sel-str="bankStyle">
                <option value="terrain" ${(poly.bankStyle ?? 'terrain') === 'terrain' ? 'selected' : ''}>Earth / Turf</option>
                <option value="rock_wall" ${poly.bankStyle === 'rock_wall' ? 'selected' : ''}>Rock Wall</option>
                <option value="none" ${poly.bankStyle === 'none' ? 'selected' : ''}>Open / None</option>
              </select>
            </label>
          `
              : `
            <label class="des-inline-field">
              <span>Border Style</span>
              <select class="select-input compact" data-sel-str="borderStyle">
                <option value="bumper" ${(poly.borderStyle ?? 'bumper') === 'bumper' ? 'selected' : ''}>Wood Bumper</option>
                <option value="rock_wall" ${poly.borderStyle === 'rock_wall' ? 'selected' : ''}>Rock Wall (Wall H = size)</option>
              </select>
            </label>
            ${
              (poly.borderStyle ?? 'bumper') !== 'rock_wall'
                ? `
            <label class="des-inline-field">
              <span>Rail Material</span>
              <select class="select-input compact" data-sel-str="bumperMaterial">
                <option value="wood_bumper" ${(poly.bumperMaterial ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood</option>
                <option value="stone" ${poly.bumperMaterial === 'stone' ? 'selected' : ''}>Stone</option>
                <option value="elastic_bumper" ${poly.bumperMaterial === 'elastic_bumper' ? 'selected' : ''}>Bouncy Rubber</option>
              </select>
            </label>
            `
                : ''
            }
            <div class="des-num-grid">
              ${numField((poly.borderStyle ?? 'bumper') === 'rock_wall' ? 'Wall H' : 'Rail H', 'bumperHeight', poly.bumperHeight ?? 0.12, 0.02)}
              ${
                poly.surface === 'ice'
                  ? numField('Pond Depth', 'recessionDepth', poly.recessionDepth ?? 0, 0.05)
                  : ''
              }
            </div>
          `
          }
          <label class="des-inline-field">
            <span>Basin Fill</span>
            <select class="select-input compact" data-sel-str="fillMaterial">
              <option value="none" ${!poly.fillMaterial ? 'selected' : ''}>None</option>
              <option value="water" ${poly.fillMaterial === 'water' ? 'selected' : ''}>Water Trap</option>
              <option value="lava" ${poly.fillMaterial === 'lava' ? 'selected' : ''}>Lava Pool</option>
              <option value="ice" ${poly.fillMaterial === 'ice' ? 'selected' : ''}>Ice Sheet</option>
            </select>
          </label>
          ${
            poly.fillMaterial
              ? `<div class="des-num-grid">${numField('Fill Y', 'fillElevation', poly.fillElevation ?? poly.position[1] - 0.18, 0.05)}</div>`
              : ''
          }
        `
        }
        <div class="des-hole-ops">
          <button class="chip-btn" data-sel-quick-bool="allRails:true">All Walls</button>
          <button class="chip-btn" data-sel-quick-bool="allRails:false">No Walls</button>
        </div>
        ${checkField('Walkable (Player Can Stand)', 'walkable', poly.walkable !== false)}
        <div class="des-hole-ops">
          <button class="secondary-btn compact-btn" data-action="des-insert-sub">+ Split Edge</button>
          ${
            v && !isCurveHandle && poly.vertices.length > 3
              ? '<button class="chip-btn danger-text" data-action="des-delete-sel">Del Vtx</button>'
              : ''
          }
        </div>
        <div class="des-hole-ops">
          <button class="secondary-btn compact-btn ${snap.polygonLineMode ? 'active' : ''}" data-action="des-toggle-poly-line" title="Force a triangulation line between two vertices or interior points on this shape">
            ${snap.polygonLineMode ? '📐 Drawing Line • Done' : '📐 Connect Line'}
          </button>
          ${
            (poly.constraintLines?.length ?? 0) > 0
              ? `<button class="chip-btn danger-text" data-action="des-clear-poly-lines" title="Remove all forced triangulation lines on this shape">Clear Lines (${poly.constraintLines!.length})</button>`
              : ''
          }
        </div>
        ${
          snap.polygonLineMode
            ? `<p class="muted small">${
                snap.pendingConstraintPointA
                  ? 'Click a second vertex or interior point on this shape to connect (or toggle off) the line. Esc to finish.'
                  : 'Click two vertices or interior points on this shape to lock a triangulation ridge/fold line. Alt+Click any line to delete.'
              }</p>`
            : ''
        }
      </div>
    `;
  }

  if (sel.kind === 'bumper' || sel.kind === 'bumper_point') {
    const bm = hole.bumpers?.find((item) => item.id === sel.id);
    if (!bm) return '';
    const pt =
      sel.kind === 'bumper_point' && sel.subIndex !== undefined
        ? bm.points[sel.subIndex]
        : null;
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🪵 ${pt ? `Wall Pt #${(sel.subIndex ?? 0) + 1}/${bm.points.length}` : 'Bumper Wall'}</strong>
          <button class="text-btn danger-text" data-action="des-delete-parent">Delete Wall</button>
        </div>
        ${
          pt
            ? `
          <div class="des-num-grid">
            ${numField('X', 'x', pt[0])}
            ${numField('Y', 'y', pt[1])}
            ${numField('Z', 'z', pt[2])}
          </div>
        `
            : ''
        }
        <div class="des-num-grid">
          <label class="des-num-field">
            <span>Curve</span>
            <select class="select-input compact" data-sel-str="kind">
              <option value="line" ${bm.kind === 'line' ? 'selected' : ''}>Line</option>
              <option value="spline" ${bm.kind === 'spline' ? 'selected' : ''}>Spline</option>
            </select>
          </label>
          <label class="des-num-field">
            <span>Material</span>
            <select class="select-input compact" data-sel-str="material">
              <option value="wood_bumper" ${(bm.material ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood</option>
              <option value="stone" ${bm.material === 'stone' ? 'selected' : ''}>Stone</option>
            </select>
          </label>
          ${numField('Width', 'width', bm.width ?? 0.11, 0.02)}
          ${numField('Height', 'height', bm.height ?? 0.13, 0.02)}
        </div>
        ${surfaceColorField(bm.color, bm.material ?? 'wood_bumper')}
        ${checkField('Closed Loop', 'closed', Boolean(bm.closed))}
        <div class="des-hole-ops">
          <button class="secondary-btn compact-btn" data-action="des-insert-sub">+ Insert Pt</button>
          ${
            pt && bm.points.length > 2
              ? '<button class="chip-btn danger-text" data-action="des-delete-sel">Del Pt</button>'
              : ''
          }
        </div>
      </div>
    `;
  }

  if (
    sel.kind === 'wall_opening' ||
    sel.kind === 'wall_opening_a' ||
    sel.kind === 'wall_opening_b'
  ) {
    const op = hole.wallOpenings?.find((item) => item.id === sel.id);
    if (!op) return '';
    const spanLen = Math.hypot(
      op.pointB[0] - op.pointA[0],
      op.pointB[2] - op.pointA[2]
    );
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>✂ Wall Opening (${spanLen.toFixed(2)}m)</strong>
          <button class="text-btn" data-action="des-delete-sel">＋ Restore Wall</button>
        </div>
        <div class="des-num-grid">
          ${numField('A X', 'ax', op.pointA[0])}
          ${numField('A Z', 'az', op.pointA[2])}
          ${numField('B X', 'bx', op.pointB[0])}
          ${numField('B Z', 'bz', op.pointB[2])}
        </div>
        <p class="muted small">
          Drag the two red handles in 3D to widen or narrow the wall gap, or click <strong>Restore Wall</strong> to bring the wall back.
        </p>
      </div>
    `;
  }

  if (
    (sel.kind === 'elevation' || sel.kind === 'hole_elevation') &&
    sel.subIndex !== undefined
  ) {
    const poly =
      sel.kind === 'elevation'
        ? hole.polygons.find((item) => item.id === sel.id)
        : null;
    const node =
      sel.kind === 'hole_elevation'
        ? hole.elevationNodes?.[sel.subIndex]
        : poly?.elevationNodes?.[sel.subIndex];
    if (!node) return '';
    const wx = poly ? poly.position[0] + node.x : node.x;
    const wz = poly ? poly.position[2] + node.z : node.z;
    const falloff = node.falloff ?? 'smoothstep';
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>⛰ Sculpt Node #${sel.subIndex + 1}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', wx)}
          ${numField('Z', 'z', wz)}
          ${numField('Height', 'deltaY', node.deltaY, 0.05)}
          ${numField('Radius', 'radius', node.radius, 0.1)}
        </div>
        <label class="des-inline-field">
          <span>Profile</span>
          <select class="select-input compact" data-sel-str="falloff">
            <option value="smoothstep" ${falloff === 'smoothstep' ? 'selected' : ''}>Smooth Dome</option>
            <option value="cone" ${falloff === 'cone' ? 'selected' : ''}>Pointed Cone</option>
            <option value="flat_top" ${falloff === 'flat_top' ? 'selected' : ''}>Flat Plateau</option>
          </select>
        </label>
        ${
          sel.kind === 'hole_elevation'
            ? `<div class="des-check-grid">
                 ${checkField('Sculpt Green', 'affectGreen', node.affectGreen !== false)}
                 ${checkField('Sculpt Island', 'affectIsland', node.affectIsland === true)}
               </div>`
            : ''
        }
      </div>
    `;
  }

  if (sel.kind === 'obstacle' || sel.kind === 'obstacle_point') {
    const obs = hole.obstacles.find((item) => item.id === sel.id);
    if (!obs) return '';
    if (obs.kind === 'sliding_gate') {
      const spec = resolveSlidingGateSpec(obs);
      const ratioPct = Math.round((obs.gateRatio ?? 0.42) * 100);
      const isPt = sel.kind === 'obstacle_point' && sel.subIndex !== undefined;
      const pt = isPt
        ? sel.subIndex === 0
          ? (obs.pointA ?? spec.center)
          : (obs.pointB ?? spec.center)
        : spec.center;
      const label = isPt
        ? sel.subIndex === 0
          ? 'Sliding Gate Post A'
          : 'Sliding Gate Post B'
        : 'Sliding Gate';
      return `
        <div class="des-sel-card">
          <div class="des-sel-header">
            <strong>🚧 ${label}</strong>
            <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
          </div>
          <div class="des-num-grid">
            ${numField('X', 'x', pt[0])}
            ${numField('Y', 'y', pt[1])}
            ${numField('Z', 'z', pt[2])}
            ${!isPt ? numField('Pitch°', 'pitchDeg', obs.pitchDeg ?? 0, 5) : ''}
            ${!isPt ? numField('Roll°', 'rollDeg', obs.rollDeg ?? 0, 5) : ''}
            ${numField('Speed', 'speed', obs.speed ?? 1.5, 0.15)}
          </div>
          <label class="des-slider-field">
            <span>Gate Proportion (${ratioPct}% • ${spec.bladeWidth.toFixed(2)}m / ${spec.span.toFixed(2)}m)</span>
            <input type="range" min="0.15" max="0.85" step="0.01" value="${Number((obs.gateRatio ?? 0.42).toFixed(2))}" data-sel-num="gateRatio" />
          </label>
          ${checkField('Walkable (Player Can Stand)', 'walkable', obs.walkable === true)}
          <p class="muted small">Drag the two pink endpoint handles in the 3D view to span the gate between any two walls!</p>
        </div>
      `;
    }
    const showMat =
      obs.kind === 'wedge_ramp' ||
      obs.kind === 'bank_ramp' ||
      obs.kind === 'bounce_rock' ||
      obs.kind === 'dome_bump' ||
      obs.kind === 'bumper_block' ||
      obs.kind === 'bumper_cylinder';
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🚧 ${esc(obs.kind)}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', obs.position[0])}
          ${numField('Y', 'y', obs.position[1])}
          ${numField('Z', 'z', obs.position[2])}
          ${numField('Yaw°', 'yawDeg', obs.yawDeg ?? 0, 15)}
          ${numField('Pitch°', 'pitchDeg', obs.pitchDeg ?? 0, 5)}
          ${numField('Roll°', 'rollDeg', obs.rollDeg ?? 0, 5)}
          ${obs.radius !== undefined ? numField('Rad', 'radius', obs.radius, 0.05) : ''}
          ${obs.height !== undefined ? numField('Ht', 'height', obs.height, 0.02) : ''}
          ${obs.speed !== undefined ? numField('Speed', 'speed', obs.speed, 0.15) : ''}
          ${obs.speed !== undefined ? numField('Phase', 'phaseOffset', obs.phaseOffset ?? 0, 0.25) : ''}
          ${obs.amplitude !== undefined ? numField('Amp', 'amplitude', obs.amplitude, 0.1) : ''}
          ${obs.size && obs.kind !== 'rotating_sweeper' ? numField('W', 'sizeX', obs.size[0], 0.1) : ''}
          ${obs.size ? numField('H', 'sizeY', obs.size[1], 0.05) : ''}
          ${obs.size ? numField('D', 'sizeZ', obs.size[2], 0.1) : ''}
        </div>
        ${
          showMat
            ? `
          <label class="des-inline-field">
            <span>Material</span>
            <select class="select-input compact" data-sel-str="material">
              <option value="fairway" ${obs.material === 'fairway' ? 'selected' : ''}>Turf Green</option>
              <option value="wood_bumper" ${(obs.material ?? 'wood_bumper') === 'wood_bumper' ? 'selected' : ''}>Wood Bumper</option>
              <option value="elastic_bumper" ${obs.material === 'elastic_bumper' ? 'selected' : ''}>Elastic Red</option>
              <option value="stone" ${obs.material === 'stone' ? 'selected' : ''}>Stone Rock</option>
              <option value="ice" ${obs.material === 'ice' ? 'selected' : ''}>Ice</option>
            </select>
          </label>
        `
            : ''
        }
        ${surfaceColorField(
          obs.color,
          obs.material ?? (obs.kind === 'boost_pad' ? 'boost' : 'wood_bumper')
        )}
        ${checkField(
          'Walkable (Player Can Stand)',
          'walkable',
          obs.kind === 'rotating_windmill' ||
            obs.kind === 'pendulum_blocker' ||
            obs.kind === 'rotating_sweeper'
            ? obs.walkable === true
            : obs.walkable !== false
        )}
      </div>
    `;
  }

  if (sel.kind === 'prop') {
    const pr = hole.props.find((item) => item.id === sel.id);
    if (!pr) return '';
    const sc = typeof pr.scale === 'number' ? pr.scale : (pr.scale?.[0] ?? 1);
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🌴 ${esc(pr.kind)}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', pr.position[0])}
          ${numField('Y', 'y', pr.position[1])}
          ${numField('Z', 'z', pr.position[2])}
          ${numField('Yaw°', 'yawDeg', pr.yawDeg ?? 0, 15)}
          ${numField('Pitch°', 'pitchDeg', pr.pitchDeg ?? 0, 5)}
          ${numField('Roll°', 'rollDeg', pr.rollDeg ?? 0, 5)}
          ${numField('Scale', 'scale', sc, 0.1)}
        </div>
        ${checkField('Walkable (Player Can Stand)', 'walkable', pr.walkable !== false)}
      </div>
    `;
  }

  if (sel.kind === 'solid') {
    const solid = hole.solids?.find((item) => item.id === sel.id);
    if (!solid) return '';
    const shapeOpts = SOLID_SHAPE_CATALOG.map(
      (s) =>
        `<option value="${s.id}" ${solid.shape === s.id ? 'selected' : ''}>${s.icon} ${esc(s.label)}</option>`
    ).join('');
    const presetOpts = Object.values(SOLID_MATERIAL_PRESETS)
      .map(
        (p) =>
          `<option value="${p.id}" ${(solid.materialPreset ?? 'wood_bumper') === p.id ? 'selected' : ''}>${esc(p.label)}</option>`
      )
      .join('');
    const presetDefault =
      SOLID_MATERIAL_PRESETS[solid.materialPreset ?? 'wood_bumper'] ??
      SOLID_MATERIAL_PRESETS.wood_bumper;
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🧊 Solid (${esc(solid.shape)})</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <label class="des-inline-field">
          <span>Shape</span>
          <select class="select-input compact" data-sel-str="shape">${shapeOpts}</select>
        </label>
        ${
          isSmoothSolidShape(solid.shape)
            ? `
        <label class="des-inline-field">
          <span>Points</span>
          <input type="number" class="text-input compact" min="${SOLID_SEGMENTS_MIN}" max="${SOLID_SEGMENTS_MAX}" step="1" value="${resolveSolidSegments(solid)}" data-sel-num="segments" style="width:76px;" />
        </label>
        `
            : ''
        }
        ${
          solid.shape === 'arch'
            ? (() => {
                const ap = resolveArchParams(solid);
                const maxT = Number(
                  Math.max(SOLID_THICKNESS_MIN, ap.outerR - 0.02).toFixed(3)
                );
                return `
        <div class="des-num-grid">
          <label class="des-num-field">
            <span>Radius</span>
            <input type="number" min="${SOLID_RADIUS_MIN}" max="${SOLID_RADIUS_MAX}" step="0.05" value="${ap.outerR}" data-sel-num="radius" title="Uniform semicircular outer arch radius (m)" />
          </label>
          <label class="des-num-field">
            <span>Thickness</span>
            <input type="number" min="${SOLID_THICKNESS_MIN}" max="${maxT}" step="0.05" value="${ap.thickness}" data-sel-num="thickness" title="Uniform pillar and arch crown wall thickness (m)" />
          </label>
          <label class="des-num-field">
            <span>Pillar Height</span>
            <input type="number" min="${SOLID_ARCH_HEIGHT_MIN}" max="${SOLID_ARCH_HEIGHT_MAX}" step="0.05" value="${ap.legHeight}" data-sel-num="archHeight" title="Straight vertical pillar height below the arch curve (m); 0 = pure half-circle" />
          </label>
        </div>
        `;
              })()
            : solid.shape === 'torus'
              ? (() => {
                  const tp = resolveTorusParams(solid);
                  const maxT = Number(
                    Math.max(SOLID_THICKNESS_MIN, tp.outerR - 0.02).toFixed(3)
                  );
                  return `
        <div class="des-num-grid">
          <label class="des-num-field">
            <span>Radius</span>
            <input type="number" min="${SOLID_RADIUS_MIN}" max="${SOLID_RADIUS_MAX}" step="0.05" value="${tp.outerR}" data-sel-num="radius" title="Uniform outer ring radius (m)" />
          </label>
          <label class="des-num-field">
            <span>Thickness</span>
            <input type="number" min="${SOLID_THICKNESS_MIN}" max="${maxT}" step="0.05" value="${tp.thickness}" data-sel-num="thickness" title="Uniform circular tube thickness (m)" />
          </label>
        </div>
        `;
                })()
              : ''
        }
        <label class="des-inline-field">
          <span>Material</span>
          <select class="select-input compact" data-sel-str="materialPreset">${presetOpts}</select>
        </label>
        <label class="des-inline-field">
          <span>Color</span>
          <input data-key="sel-solid-color-input" type="color" value="${esc(solid.color)}" data-sel-str="color" style="height:26px;width:54px;border:none;background:transparent;cursor:pointer;" />
        </label>
        <div class="des-num-grid">
          ${numField('Bounce', 'restitution', solid.restitution ?? presetDefault.restitution, 0.05)}
          ${numField('Friction', 'friction', solid.friction ?? presetDefault.friction, 0.05)}
        </div>
        ${checkField('Playable Surface (Ball Can Rest)', 'playable', solid.playable ?? presetDefault.playable)}
        ${checkField('Walkable (Player Can Stand)', 'walkable', solid.walkable !== false)}
        <div class="des-num-grid">
          ${numField('X', 'x', solid.position[0])}
          ${numField('Y', 'y', solid.position[1])}
          ${numField('Z', 'z', solid.position[2])}
          ${numField('Scale X', 'scaleX', solid.scale[0], 0.1)}
          ${numField('Scale Y', 'scaleY', solid.scale[1], 0.1)}
          ${numField('Scale Z', 'scaleZ', solid.scale[2], 0.1)}
          ${numField('Yaw°', 'yawDeg', solid.yawDeg ?? 0, 15)}
          ${numField('Pitch°', 'pitchDeg', solid.pitchDeg ?? 0, 15)}
          ${numField('Roll°', 'rollDeg', solid.rollDeg ?? 0, 15)}
        </div>
      </div>
    `;
  }

  if (sel.kind === 'group') {
    const grp = hole.groups?.find((item) => item.id === sel.id);
    if (!grp) return '';
    const sc = grp.scale ?? [1, 1, 1];
    const avgSc = Number(((sc[0] + sc[1] + sc[2]) / 3).toFixed(2));
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>📦 ${esc(grp.name)} (${grp.memberIds.length})</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <input type="text" class="text-input compact" value="${esc(grp.name)}" maxlength="32" data-sel-str="name" aria-label="Group Name" />
        <div class="des-hole-ops" style="margin-top:6px;">
          <button class="chip-btn" data-action="des-enter-group" title="Edit individual members inside this group">📂 Enter</button>
          <button class="chip-btn" data-action="des-ungroup-sel" title="Ungroup members (Ctrl+Shift+G)">🔓 Ungroup</button>
        </div>
        <div class="des-num-grid" style="margin-top:6px;">
          ${numField('X', 'x', grp.position[0])}
          ${numField('Y', 'y', grp.position[1])}
          ${numField('Z', 'z', grp.position[2])}
          ${numField('Yaw°', 'yawDeg', grp.yawDeg ?? 0, 15)}
          ${numField('Pitch°', 'pitchDeg', grp.pitchDeg ?? 0, 15)}
          ${numField('Roll°', 'rollDeg', grp.rollDeg ?? 0, 15)}
          ${numField('Scale', 'scaleUniform', avgSc, 0.1)}
          ${numField('Scale X', 'scaleX', sc[0], 0.1)}
          ${numField('Scale Y', 'scaleY', sc[1], 0.1)}
          ${numField('Scale Z', 'scaleZ', sc[2], 0.1)}
        </div>
      </div>
    `;
  }

  if (sel.kind === 'motion_node' && sel.subIndex !== undefined) {
    const owner = findMotionOwnerInHole(hole, sel.id);
    const motion = owner?.getMotion();
    if (!owner || !motion) return '';
    if (sel.subIndex === 0) {
      const bp = owner.basePose;
      return `
        <div class="des-sel-card">
          <div class="des-sel-header">
            <strong>🎬 Node #1 (Start) • ${esc(owner.label)}</strong>
            <button class="text-btn danger-text" data-motion-remove-node="${esc(owner.id)}:0">Delete</button>
          </div>
          <div class="muted small" style="margin-bottom:6px;">Start pose uses the object's base position${owner.supportsYaw ? ' &amp; orientation' : ''}.</div>
          <div class="des-num-grid">
            ${numField('Delay (s)', 'delaySec', motion.startDelaySec ?? 0, 0.25)}
          </div>
          <div class="des-num-grid" style="margin-top:6px;">
            ${numField('X', 'x', bp.position[0])}
            ${numField('Y', 'y', bp.position[1])}
            ${numField('Z', 'z', bp.position[2])}
            ${owner.supportsYaw ? numField('Yaw°', 'yawDeg', bp.rotation[0], 15) : ''}
            ${owner.supportsFullRotation ? numField('Pitch°', 'pitchDeg', bp.rotation[1], 15) : ''}
            ${owner.supportsFullRotation ? numField('Roll°', 'rollDeg', bp.rotation[2], 15) : ''}
          </div>
        </div>
      `;
    }
    const kf = motion.keyframes[sel.subIndex - 1];
    if (!kf) return '';
    const prevPos =
      sel.subIndex === 1
        ? owner.basePose.position
        : motion.keyframes[sel.subIndex - 2].position;
    const segDist = Math.hypot(
      kf.position[0] - prevPos[0],
      kf.position[1] - prevPos[1],
      kf.position[2] - prevPos[2]
    );
    const hasMoveDist = segDist > 1e-3;
    const derivedSpeed =
      hasMoveDist && kf.durationSec > 1e-4
        ? Number((segDist / kf.durationSec).toFixed(2))
        : 0;
    const easingOpts = MOTION_EASING_OPTIONS.map(
      (opt) =>
        `<option value="${opt.id}" ${(kf.easing ?? 'ease-in-out') === opt.id ? 'selected' : ''}>${esc(opt.label)}</option>`
    ).join('');
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🎬 Node #${sel.subIndex + 1} • ${esc(owner.label)}</strong>
          <button class="text-btn danger-text" data-motion-remove-node="${esc(owner.id)}:${sel.subIndex}">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('Duration (s)', 'durationSec', kf.durationSec, 0.25)}
          <label class="des-num-field">
            <span>Speed (m/s)</span>
            ${
              hasMoveDist
                ? `<input type="number" min="0.05" step="0.1" value="${derivedSpeed}" data-sel-num="speedMps" title="Convenience helper: sets Duration = distance (${segDist.toFixed(2)}m) ÷ speed" />`
                : `<input type="number" value="" placeholder="—" disabled title="No distance moved from previous node" />`
            }
          </label>
          ${numField('Delay (s)', 'delaySec', kf.delaySec ?? 0, 0.25)}
        </div>
        <label class="des-inline-field" style="margin-top:4px;">
          <span>Easing</span>
          <select class="select-input compact" data-sel-str="easing">${easingOpts}</select>
        </label>
        <div class="des-num-grid" style="margin-top:6px;">
          ${numField('X', 'x', kf.position[0])}
          ${numField('Y', 'y', kf.position[1])}
          ${numField('Z', 'z', kf.position[2])}
          ${numField('Yaw°', 'yawDeg', kf.rotation[0], 15)}
          ${numField('Pitch°', 'pitchDeg', kf.rotation[1], 15)}
          ${numField('Roll°', 'rollDeg', kf.rotation[2], 15)}
          ${numField('Scale X', 'scaleX', kf.scale[0], 0.1)}
          ${numField('Scale Y', 'scaleY', kf.scale[1], 0.1)}
          ${numField('Scale Z', 'scaleZ', kf.scale[2], 0.1)}
        </div>
      </div>
    `;
  }

  return '';
}

function renderAiAnalysisPanel(state: AppUiState): string {
  const ai = state.designer.aiAnalysis;
  const snap = state.designer.snapshot;
  const currentHole = snap?.course.holes[snap.activeHoleIndex] ?? null;
  const currentHolePar = currentHole?.par ?? 3;
  const pct = Math.max(0, Math.min(100, Math.round(ai.progress * 100)));
  const res = ai.result;

  let bodyHtml = '';
  if (ai.error) {
    bodyHtml += `<div class="des-quality err">⚠ ${esc(ai.error)}</div>`;
  }

  if (ai.running) {
    bodyHtml += `
      <div class="des-ai-progress-box">
        <div class="des-ai-progress-head">
          <span>${esc(ai.progressStage || 'Simulating hole…')}</span>
          <strong>${pct}%</strong>
        </div>
        <div class="des-ai-progress-track">
          <div class="des-ai-progress-fill" style="width:${pct}%"></div>
        </div>
      </div>
    `;
  }

  if (res) {
    if (ai.stale) {
      bodyHtml += `<div class="des-quality warn">⚠ Hole edited since last analysis — re-run to refresh.</div>`;
    }

    const parDiffers = res.solvable && res.suggestedPar !== currentHolePar;
    const solvCls = res.solvable ? 'ok' : 'err';
    const solvText = res.solvable
      ? `Best ${res.bestStrokes ?? '?'}`
      : 'Unsolved';

    bodyHtml += `
      <div class="des-ai-metrics-grid">
        <div class="des-ai-metric ${solvCls}">
          <span class="des-ai-metric-k">Solvable</span>
          <strong class="des-ai-metric-v">${solvText}</strong>
        </div>
        <div class="des-ai-metric">
          <span class="des-ai-metric-k">Par</span>
          <strong class="des-ai-metric-v">${currentHolePar} → ${res.suggestedPar}</strong>
        </div>
        <div class="des-ai-metric">
          <span class="des-ai-metric-k">Difficulty</span>
          <strong class="des-ai-metric-v">${res.difficultyScore.toFixed(1)} · ${esc(res.difficultyLabel)}</strong>
        </div>
        <div class="des-ai-metric">
          <span class="des-ai-metric-k">Fun</span>
          <strong class="des-ai-metric-v">${res.funScore}/100</strong>
        </div>
        <div class="des-ai-metric">
          <span class="des-ai-metric-k">Risk / Reward</span>
          <strong class="des-ai-metric-v">${res.riskRewardScore}/100</strong>
        </div>
        <div class="des-ai-metric">
          <span class="des-ai-metric-k">Accessibility</span>
          <strong class="des-ai-metric-v">${res.accessibilityScore}/100</strong>
        </div>
      </div>
    `;

    if (parDiffers) {
      bodyHtml += `
        <button class="chip-btn chip-accent des-ai-apply-par" data-action="des-ai-apply-par" data-par="${res.suggestedPar}" title="Update this hole's par (undoable)">
          ✓ Apply Suggested Par ${res.suggestedPar}
        </button>
      `;
    }

    const tiers: Array<['pro' | 'average' | 'beginner', string]> = [
      ['pro', 'Pro'],
      ['average', 'Avg'],
      ['beginner', 'Beg'],
    ];
    const skillRows = tiers
      .map(([tier, label]) => {
        const s = res.skillSummaries[tier];
        return `
          <tr>
            <td>${label}</td>
            <td>${s.expectedStrokes.toFixed(2)}</td>
            <td>${s.medianStrokes.toFixed(0)}</td>
            <td>${s.p90Strokes.toFixed(0)}</td>
            <td>${Math.round(s.oobRate * 100)}%</td>
          </tr>
        `;
      })
      .join('');

    bodyHtml += `
      <div class="des-sub-title" style="margin-top:6px;">Skill Simulation</div>
      <table class="des-ai-skill-table">
        <thead>
          <tr><th>Tier</th><th>Avg</th><th>Med</th><th>P90</th><th>OOB</th></tr>
        </thead>
        <tbody>${skillRows}</tbody>
      </table>
    `;

    if (res.routes.length > 0) {
      const routeCards = res.routes
        .map((route, idx) => {
          const color = getAiRouteColorHex(route, idx);
          const isSel = ai.selectedRouteId === route.id;
          const isPlaying = ai.playbackActive && ai.playbackRouteId === route.id;
          const tags: string[] = [];
          tags.push(route.bounces === 0 ? 'clean' : `${route.bounces}b`);
          if (route.usedJump) tags.push('jump');
          if (route.usesMovingTiming) tags.push('timed');
          tags.push(`±${Math.round(route.openingAimMarginDeg)}°`);

          const proAvg = route.robustness.pro.expectedStrokes.toFixed(1);
          const midAvg = route.robustness.average.expectedStrokes.toFixed(1);
          const begAvg = route.robustness.beginner.expectedStrokes.toFixed(1);
          const proOob = Math.round(route.robustness.pro.oobRate * 100);
          const midOob = Math.round(route.robustness.average.oobRate * 100);
          const begOob = Math.round(route.robustness.beginner.oobRate * 100);
          const oobCls = (pctVal: number) =>
            pctVal >= 45 ? 'oob-high' : pctVal >= 18 ? 'oob-med' : '';

          return `
            <div class="des-ai-route-card ${isSel ? 'selected' : ''} ${isPlaying ? 'playing' : ''}" data-key="ai-route-${esc(route.id)}" data-ai-route="${esc(route.id)}">
              <div class="des-ai-route-top">
                <span class="des-ai-route-dot" style="background:${color}"></span>
                <span class="des-ai-route-label">${esc(route.label)}</span>
                <span class="des-ai-route-strokes">${route.strokes} st</span>
              </div>
              <div class="des-ai-route-meta">
                <span>${esc(tags.join(' • '))}</span>
              </div>
              <div class="des-ai-route-tiers">
                <span>Pro ${proAvg} <em class="${oobCls(proOob)}">(${proOob}% OOB)</em></span>
                <span>Int ${midAvg} <em class="${oobCls(midOob)}">(${midOob}% OOB)</em></span>
                <span>Beg ${begAvg} <em class="${oobCls(begOob)}">(${begOob}% OOB)</em></span>
              </div>
              <div class="des-ai-route-foot">
                <span class="muted small">Click card to highlight path</span>
                ${
                  isPlaying
                    ? `<button class="chip-btn chip-live des-ai-watch-btn" data-action="des-ai-stop-playback" title="Stop AI shot playback">⏹ ${Math.min(route.strokes, ai.playbackStrokeIndex + 1)}/${route.strokes}</button>`
                    : `<button class="chip-btn des-ai-watch-btn" data-ai-play-route="${esc(route.id)}" title="Watch this AI route play out live in the viewport">▶ Watch</button>`
                }
              </div>
            </div>
          `;
        })
        .join('');

      bodyHtml += `
        <div class="des-sub-title" style="margin-top:6px;">Discovered Routes (${res.routes.length})</div>
        <div class="des-ai-route-list">${routeCards}</div>
      `;
    } else {
      bodyHtml += `<div class="muted small" style="margin-top:4px;">No tee-to-cup routes discovered yet. Try Deep mode or check for blocked geometry.</div>`;
    }

    if (
      (res.oobHotspots && res.oobHotspots.length > 0) ||
      (res.restHotspots && res.restHotspots.length > 0)
    ) {
      const oobCount = res.oobHotspots?.length ?? 0;
      const restCount = res.restHotspots?.length ?? 0;
      bodyHtml += `
        <div class="des-ai-hotspot-legend">
          <span class="des-ai-legend-item"><i class="dot-oob"></i>${oobCount} OOB zone${oobCount === 1 ? '' : 's'}</span>
          <span class="des-ai-legend-item"><i class="dot-rest"></i>${restCount} landing zone${restCount === 1 ? '' : 's'}</span>
        </div>
      `;
    }

    if (res.diagnostics.length > 0) {
      const diagItems = res.diagnostics
        .map((d) => {
          const cls =
            d.severity === 'error'
              ? 'err'
              : d.severity === 'warning'
                ? 'warn'
                : 'info';
          const icon =
            d.severity === 'error' ? '✕' : d.severity === 'warning' ? '⚠' : 'ℹ';
          return `<div class="des-ai-diag ${cls}"><span>${icon}</span><span>${esc(d.message)}</span></div>`;
        })
        .join('');
      bodyHtml += `
        <div class="des-sub-title" style="margin-top:6px;">Diagnostics</div>
        <div class="des-ai-diag-list">${diagItems}</div>
      `;
    }

    bodyHtml += `
      <div class="des-ai-stats muted small">
        ${res.stats.simulationsRun} sims • ${(res.stats.elapsedMs / 1000).toFixed(1)}s • ${res.stats.teeToCupGeodesicDist.toFixed(1)}m path
      </div>
    `;
  } else if (!ai.running) {
    bodyHtml += `
      <div class="muted small des-ai-empty">
        Simulate Pro, Average, and Beginner golfers on this hole to discover distinct routes, evaluate difficulty &amp; fun, tune par, and watch AI shots live.
      </div>
    `;
  }

  return `
    <div class="des-ai-panel" data-key="des-ai-panel">
      <div class="des-ai-header">
        <div class="des-sub-title" style="margin:0;">🧠 AI Hole Analysis</div>
        <button class="chip-btn des-ai-close-btn" data-action="des-ai-toggle" title="Close AI Analysis panel">✕</button>
      </div>
      <div class="des-ai-controls">
        <select id="des-ai-preset" class="select-input compact" aria-label="AI Analysis Depth" ${ai.running ? 'disabled' : ''}>
          <option value="fast" ${ai.preset === 'fast' ? 'selected' : ''}>Fast</option>
          <option value="standard" ${ai.preset === 'standard' ? 'selected' : ''}>Standard</option>
          <option value="deep" ${ai.preset === 'deep' ? 'selected' : ''}>Deep</option>
        </select>
        ${
          ai.running
            ? '<button class="chip-btn chip-live" data-action="des-ai-cancel">✕ Cancel</button>'
            : '<button class="chip-btn chip-accent" data-action="des-ai-run">▶ Analyze</button>'
        }
      </div>
      <div class="des-ai-toggles">
        <button class="chip-btn ${ai.showRibbons ? 'chip-accent' : ''}" data-action="des-ai-toggle-ribbons" title="Toggle 3D route ribbons in the viewport">
          ${ai.showRibbons ? '👁 Paths' : '🙈 Paths'}
        </button>
        <button class="chip-btn ${ai.showHotspots ? 'chip-accent' : ''}" data-action="des-ai-toggle-hotspots" title="Highlight frequent OOB danger edges (red) and ball stopping zones (cyan)">
          ${ai.showHotspots ? '🔥 Zones' : '⬜ Zones'}
        </button>
      </div>
      ${bodyHtml}
    </div>
  `;
}

export function renderDesignerStudioHtml(
  state: AppUiState,
  bannerHtml: string,
  playtestHudHtml: string
): string {
  const snap = state.designer.snapshot;
  const quality = state.designer.quality;
  if (!snap) return bannerHtml;

  const course = snap.course;
  const hole = course.holes[snap.activeHoleIndex];

  const featuredHoleIdx = resolveFeaturedHoleIndex(course);
  const isFeaturedHole = snap.activeHoleIndex === featuredHoleIdx;
  const featuredView = hole?.featuredView;

  const holePills = course.holes
    .map(
      (_, i) =>
        `<button class="chip-btn ${i === snap.activeHoleIndex ? 'chip-accent' : ''}" data-des-hole="${i}" title="${i === featuredHoleIdx ? 'Featured Course Hole' : `Hole ${i + 1}`}">H${i + 1}${i === featuredHoleIdx ? ' ★' : ''}</button>`
    )
    .join('');

  const savedOpts = state.designer.savedCourses
    .map(
      (c) =>
        `<option value="course:${esc(makeCourseSelectionKey('custom', c.id))}">${esc(c.name)} (${c.holeCount}h)</option>`
    )
    .join('');
  const builtinOpts = state.courses
    .filter((c) => c.source === 'builtin')
    .map(
      (c) =>
        `<option value="course:${esc(makeCourseSelectionKey('builtin', c.id))}">${esc(c.name)} (${c.holeCount}h)</option>`
    )
    .join('');
  const loadCoursePicker = `
    <select id="des-load-course" class="select-input compact des-load-select" aria-label="Load Course" title="Load a course into the Designer">
      <option value="" selected>📂 Load…</option>
      <option value="__new__">＋ New Blank Course</option>
      <option value="__import__">⬆ Import JSON…</option>
      ${savedOpts ? `<optgroup label="Saved Custom Courses">${savedOpts}</optgroup>` : ''}
      ${builtinOpts ? `<optgroup label="Built-in Courses">${builtinOpts}</optgroup>` : ''}
    </select>
    <input id="des-toolbar-import-file" type="file" accept=".json,.puttputt.json" style="display:none" />
  `;

  const topBar = `
    <header class="top-bar des-top-bar" data-key="des-top-bar">
      <div class="brand-cluster">
        <span class="brand-dot"></span>
        <input id="des-course-name" class="des-title-input" value="${esc(course.name)}" maxlength="40" aria-label="Course Name" />
        ${
          snap.collaborativeActive
            ? `<span class="mode-pill collab-pill">🤝 Live${snap.lastEditorAlias ? ` • ${esc(snap.lastEditorAlias)}` : ''}</span>`
            : ''
        }
      </div>

      <div class="des-hole-strip">
        <div class="des-hole-scroll">${holePills}</div>
        <button class="chip-btn des-add-hole-btn" data-action="des-add-hole" title="Add Hole">+ Hole</button>
      </div>

      <div class="top-actions">
        ${loadCoursePicker}
        <button class="chip-btn" data-action="des-undo" ${snap.canUndo ? '' : 'disabled'} title="Undo (Ctrl+Z)">↶</button>
        <button class="chip-btn" data-action="des-redo" ${snap.canRedo ? '' : 'disabled'} title="Redo (Ctrl+Y)">↷</button>
        <button class="chip-btn" data-action="des-refresh" title="Refresh hole geometry (full uncached rebuild)">🔄</button>
        <button class="chip-btn ${snap.motionPreviewPlaying ? '' : 'chip-accent'}" data-action="des-motion-preview" title="Pause or resume hole animations">
          ${snap.motionPreviewPlaying ? '⏸ Pause' : '▶ Play'}
        </button>
        <button class="chip-btn ${state.designer.flyMode ? 'chip-live' : ''}" data-action="des-fly-mode" title="Toggle Free Fly Camera (F) — WASD in any direction">
          ${state.designer.flyMode ? '🛸 Flying (F)' : '🛸 Fly (F)'}
        </button>
        <button class="chip-btn ${snap.playtesting ? 'chip-live' : 'chip-accent'}" data-action="des-playtest">
          ${snap.playtesting ? '✎ Edit' : '▶ Playtest'}
        </button>
        <button class="chip-btn ${state.designer.aiAnalysis.running ? 'chip-live' : state.designer.aiAnalysis.panelOpen ? 'chip-accent' : ''}" data-action="des-ai-toggle" title="Analyze hole solvability, par, difficulty, fun, and distinct routes with AI">
          ${state.designer.aiAnalysis.running ? `🧠 ${Math.round(state.designer.aiAnalysis.progress * 100)}%` : '🧠 Analyze'}
        </button>
        <button class="chip-btn ${snap.tool === 'drop_ball' || state.putting.placingBall ? 'chip-accent' : ''}" data-action="des-drop-ball">
          📍 Drop Ball
        </button>
        <button class="chip-btn" data-action="des-save">💾 Save</button>
        <button class="chip-btn" data-action="des-export">⬇ JSON</button>
        <button class="chip-btn chip-live" data-action="des-launch-play">
          🚀 ${state.activeRoom ? 'Play Room' : 'Play Solo'}
        </button>
        ${
          state.activeRoom
            ? `<button class="chip-btn ${state.voice.connected && !state.voice.muted ? 'chip-live' : ''}" data-action="quick-voice">
                 ${!state.voice.connected ? '🎙 Voice' : state.voice.muted ? '🔇' : '🎙 Live'}
               </button>`
            : ''
        }
        <button class="chip-btn" data-action="return-clubhouse">🏠 Exit</button>
      </div>
    </header>
  `;

  if (snap.playtesting) {
    return `${topBar}${bannerHtml}${playtestHudHtml}`;
  }

  const toolButtons = TOOL_BUTTONS.map(
    (t) =>
      `<button class="des-tool-btn ${snap.tool === t.id ? 'active' : ''}" data-des-tool="${t.id}">
         <span>${t.icon}</span>
         <small>${esc(t.label)}</small>
       </button>`
  ).join('');

  const kb = quality ? (quality.payloadBytes / 1024).toFixed(1) : '0.0';
  const maxKb = quality ? Math.round(quality.maxPayloadBytes / 1024) : 128;
  const qualityBadge = quality
    ? quality.issues.length > 0
      ? `<div class="des-quality-list">${quality.issues
          .slice(0, 4)
          .map((issue) => {
            const canLocate = Boolean(
              issue.position ||
                issue.selection ||
                issue.holeIndex !== undefined
            );
            const cls = issue.severity === 'error' ? 'err' : 'warn';
            return `<div class="des-quality ${cls}">
              <div class="des-quality-msg">⚠ ${esc(issue.message)}</div>
              ${
                canLocate || issue.canFix
                  ? `<div class="des-quality-actions">
                      ${
                        canLocate
                          ? `<button class="chip-btn des-quality-btn" data-action="des-locate-issue" data-issue-id="${esc(issue.id)}" title="Focus camera &amp; highlight problematic geometry">🎯 Locate</button>`
                          : ''
                      }
                      ${
                        issue.canFix
                          ? `<button class="chip-btn des-quality-btn" data-action="des-fix-issue" data-issue-id="${esc(issue.id)}" title="${esc(issue.fixLabel ?? 'Auto-fix issue (undoable)')}">🔧 Fix</button>`
                          : ''
                      }
                    </div>`
                  : ''
              }
            </div>`;
          })
          .join('')}${
          quality.issues.length > 4
            ? `<div class="muted small">+${quality.issues.length - 4} more issue(s)</div>`
            : ''
        }</div>`
      : quality.errors.length > 0
        ? `<div class="des-quality err">⚠ ${esc(quality.errors[0])}</div>`
        : quality.warnings.length > 0
          ? `<div class="des-quality warn">⚠ ${esc(quality.warnings[0])}</div>`
          : `<div class="des-quality ok">✓ Watertight & Ready • ${kb}/${maxKb} KB</div>`
    : '';

  const themeOpts = Object.entries(COURSE_THEMES)
    .map(
      ([id, t]) =>
        `<option value="${id}" ${course.theme === id ? 'selected' : ''}>${esc(t.label)}</option>`
    )
    .join('');

  const allObjCount = hole ? listHoleSceneObjects(hole, 'all').length : 0;
  const showHoleSettings =
    state.designer.holeSelected &&
    !snap.selection &&
    snap.multiSelection.length === 0;

  let selectedGroupMembersHtml = '';
  if (
    !state.designer.objectsPanelOpen &&
    hole &&
    snap.selection?.kind === 'group'
  ) {
    const grp = hole.groups?.find((g) => g.id === snap.selection!.id);
    const members = grp ? listGroupMemberEntries(hole, grp.id) : [];
    if (grp && members.length > 0) {
      const mRows = members
        .map((entry) => {
          const depthCls =
            entry.depth && entry.depth > 0
              ? ` depth-${Math.min(2, entry.depth)}`
              : '';
          const lockCls = entry.locked ? ' locked' : '';
          return `<button
            class="des-obj-row${depthCls}${lockCls}"
            data-key="gm-${esc(entry.key)}"
            data-des-obj-kind="${esc(entry.selection.kind)}"
            data-des-obj-id="${esc(entry.selection.id)}"
            ${entry.selection.subIndex !== undefined ? `data-des-obj-sub="${entry.selection.subIndex}"` : ''}
          >
            <span class="des-obj-icon">${entry.icon}</span>
            <span class="des-obj-label">${esc(entry.label)}</span>
            ${entry.locked ? '<span class="des-obj-badge" title="Locked">🔒</span>' : ''}
            ${entry.animated ? '<span class="des-obj-badge" title="Animated">🎬</span>' : ''}
          </button>`;
        })
        .join('');
      selectedGroupMembersHtml = `
        <div class="des-group-members-card" data-key="des-group-members">
          <div class="des-sub-title">📦 ${esc(grp.name || 'Group')} (${members.length})</div>
          <div class="muted small">Click member below or Ctrl+Click in 3D</div>
          <div class="des-group-members-list">${mRows}</div>
        </div>
      `;
    }
  }

  return `
    ${topBar}
    ${bannerHtml}
    <div class="des-workspace-row" data-key="des-workspace-row">
    <aside class="des-left-rail" data-key="des-left-rail" aria-label="Course Designer Tools">
      <div class="des-rail-tabs">
        <button class="des-rail-tab ${!state.designer.objectsPanelOpen ? 'active' : ''}" data-action="des-rail-tools">🛠 Tools</button>
        <button class="des-rail-tab ${state.designer.objectsPanelOpen ? 'active' : ''}" data-action="des-rail-objects">📋 Objects (${allObjCount})</button>
      </div>
      ${
        state.designer.objectsPanelOpen
          ? renderObjectsListPanel(hole, snap, state.designer.objectsFilter)
          : `<div class="des-tool-grid">${toolButtons}</div>${renderSubPalette(state)}${selectedGroupMembersHtml}`
      }
    </aside>

    <aside class="des-right-inspector" data-key="des-right-inspector" aria-label="Inspector">
      ${
        state.designer.aiAnalysis.panelOpen
          ? renderAiAnalysisPanel(state)
          : showHoleSettings
            ? `
      <div class="des-sub-title">Hole ${snap.activeHoleIndex + 1} Settings</div>
      <div class="stack-xs">
        <input id="des-hole-name" class="text-input compact" value="${esc(hole?.name ?? '')}" maxlength="32" placeholder="Hole name" />
        <div class="des-num-grid">
          <label class="des-num-field">
            <span>Par</span>
            <input id="des-hole-par" type="number" min="1" max="7" step="1" value="${hole?.par ?? 3}" />
          </label>
          <label class="des-num-field" title="Gravity acceleration in m/s² (Earth 9.81, Moon 1.62, Mars 3.72)">
            <span>Gravity</span>
            <input id="des-hole-gravity" type="number" min="0.5" max="40" step="0.25" value="${Number((hole?.gravity ?? 9.81).toFixed(2))}" />
          </label>
          <label class="des-num-field">
            <span>Water Y</span>
            <input id="des-water-level" type="number" step="0.1" value="${Number((course.environment.waterLevel ?? -2.2).toFixed(2))}" />
          </label>
        </div>
        <label class="des-inline-field">
          <span>Theme</span>
          <select id="des-theme" class="select-input compact">${themeOpts}</select>
        </label>
        <label class="des-inline-field">
          <span>Weather</span>
          <select id="des-weather" class="select-input compact">
            <option value="none" ${(course.environment.weather ?? 'none') === 'none' ? 'selected' : ''}>Clear</option>
            <option value="snow" ${course.environment.weather === 'snow' ? 'selected' : ''}>Light Snow</option>
          </select>
        </label>
        <div class="des-hole-ops">
          <button class="chip-btn ${isFeaturedHole ? 'chip-accent' : ''}" data-action="des-set-featured-hole" title="Use this hole for course previews and thumbnails">
            ${isFeaturedHole ? '★ Featured Hole' : '☆ Make Featured'}
          </button>
        </div>
        <div class="des-sub-title" style="margin-top:6px;">Featured Viewpoint</div>
        <div class="des-hole-ops">
          <button class="chip-btn" data-action="des-capture-view" title="Save current camera position &amp; angle as this hole's ideal view">📷 Set From View</button>
          <button class="chip-btn" data-action="des-preview-view" title="Snap camera to this hole's featured view">👁 Preview</button>
          ${featuredView ? '<button class="chip-btn" data-action="des-clear-view" title="Revert to auto-framed default view">✕</button>' : ''}
        </div>
        ${
          featuredView
            ? `
          <div class="des-num-grid">
            <label class="des-num-field"><span>Cam X</span><input type="number" step="0.25" value="${Number(featuredView.position[0].toFixed(2))}" data-des-view-num="x" /></label>
            <label class="des-num-field"><span>Cam Y</span><input type="number" step="0.25" value="${Number(featuredView.position[1].toFixed(2))}" data-des-view-num="y" /></label>
            <label class="des-num-field"><span>Cam Z</span><input type="number" step="0.25" value="${Number(featuredView.position[2].toFixed(2))}" data-des-view-num="z" /></label>
            <label class="des-num-field"><span>Yaw°</span><input type="number" step="5" value="${Number(featuredView.yawDeg.toFixed(1))}" data-des-view-num="yawDeg" /></label>
            <label class="des-num-field"><span>Pitch°</span><input type="number" step="5" value="${Number(featuredView.pitchDeg.toFixed(1))}" data-des-view-num="pitchDeg" /></label>
          </div>
        `
            : '<div class="muted small">Using auto-framed default view.</div>'
        }
        <div class="des-hole-ops">
          <button class="chip-btn" data-action="des-copy-hole" title="Copy entire hole (paste into this or another course)">📋 Copy Hole</button>
          <button class="chip-btn" data-action="des-paste" ${snap.clipboardKind ? '' : 'disabled'} title="Paste copied objects or hole after current hole (Ctrl+V)">📥 Paste</button>
        </div>
        <div class="des-hole-ops">
          <button class="chip-btn" data-action="des-dup-hole">Duplicate</button>
          <button class="chip-btn" data-action="des-move-left" ${snap.activeHoleIndex === 0 ? 'disabled' : ''}>◀</button>
          <button class="chip-btn" data-action="des-move-right" ${snap.activeHoleIndex >= course.holes.length - 1 ? 'disabled' : ''}>▶</button>
          <button class="chip-btn" data-action="des-del-hole" ${course.holes.length <= 1 ? 'disabled' : ''}>✕ Hole</button>
        </div>
        <div class="divider"></div>
        <div class="des-sub-title">Course Details</div>
        <label class="des-inline-field">
          <span>Author</span>
          <input id="des-course-author" class="text-input compact" value="${esc(course.author ?? '')}" maxlength="40" placeholder="Author name" />
        </label>
        <label class="stack-xs" style="gap:3px;">
          <span class="muted small">Description</span>
          <textarea id="des-course-description" class="text-input compact des-textarea" rows="3" maxlength="280" placeholder="Short description of this course...">${esc(course.description ?? '')}</textarea>
        </label>
      </div>
          `
          : `
      <div class="des-sub-title">Inspector</div>
      ${renderSelectionInspector(state)}
          `
      }

      <div class="divider"></div>
      ${qualityBadge}
    </aside>
    </div>
    ${
      state.designer.aiAnalysis.playbackActive
        ? `<div class="des-hover-pill des-fly-pill" data-key="des-hover-pill">🧠 Watching AI Route — Stroke ${Math.min(Math.max(1, state.designer.aiAnalysis.playbackTotalStrokes), state.designer.aiAnalysis.playbackStrokeIndex + 1)}/${Math.max(1, state.designer.aiAnalysis.playbackTotalStrokes)} • Orbit freely or click Stop</div>`
        : state.designer.flyMode
          ? '<div class="des-hover-pill des-fly-pill" data-key="des-hover-pill">🛸 Fly Mode — WASD fly in look direction • Space/C up/down • Shift fast • F or Esc to edit</div>'
          : snap.polygonLineMode
            ? `<div class="des-hover-pill des-fly-pill" data-key="des-hover-pill">📐 Connect Line — ${snap.pendingConstraintPointA ? 'Click second point on shape to connect/toggle line' : 'Click first vertex or interior point on shape'} • Alt+Click line to remove • Esc to finish</div>`
            : state.designer.hoveredLabel
              ? `<div class="des-hover-pill" data-key="des-hover-pill">${esc(state.designer.hoveredLabel)}</div>`
              : ''
    }
  `;
}

/**
 * Attaches all Course Designer event listeners ONCE via delegation on `root`
 * so incremental DOM morphing never detaches or duplicates handlers.
 */
export function attachDesignerEvents(
  root: HTMLElement,
  store: AppStore
): () => void {
  const onClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const handlers = store.getHandlers();

    const actionEl = target.closest<HTMLElement>('[data-action]');
    if (actionEl) {
      switch (actionEl.dataset.action) {
        case 'des-new-course':
          handlers.designerNewCourse?.();
          return;
        case 'des-join-collab':
          handlers.designerJoinCollab?.();
          return;
        case 'des-add-hole':
          handlers.designerAddHole?.();
          return;
        case 'des-dup-hole':
          handlers.designerDuplicateHole?.();
          return;
        case 'des-del-hole':
          handlers.designerDeleteHole?.();
          return;
        case 'des-move-left':
          handlers.designerMoveHole?.(-1);
          return;
        case 'des-ai-toggle':
          handlers.designerToggleAiPanel?.();
          return;
        case 'des-ai-run':
          handlers.designerRunAiAnalysis?.();
          return;
        case 'des-ai-cancel':
          handlers.designerCancelAiAnalysis?.();
          return;
        case 'des-ai-toggle-ribbons':
          handlers.designerToggleAiRibbons?.();
          return;
        case 'des-ai-toggle-hotspots':
          handlers.designerToggleAiHotspots?.();
          return;
        case 'des-ai-stop-playback':
          handlers.designerStopAiPlayback?.();
          return;
        case 'des-ai-apply-par': {
          const par = Number(actionEl.dataset.par);
          if (Number.isFinite(par)) {
            handlers.designerApplySuggestedPar?.(par);
          }
          return;
        }
        case 'des-move-right':
          handlers.designerMoveHole?.(1);
          return;
        case 'des-undo':
          handlers.designerUndo?.();
          return;
        case 'des-redo':
          handlers.designerRedo?.();
          return;
        case 'des-refresh':
          handlers.designerRefreshGeometry?.();
          return;
        case 'des-playtest':
          handlers.designerTogglePlaytest?.();
          return;
        case 'des-fly-mode':
          handlers.designerToggleFlyMode?.();
          return;
        case 'des-drop-ball': {
          const st = store.getState();
          if (st.putting.active) {
            handlers.togglePlaceBallMode?.();
          } else {
            handlers.designerDropBallTool?.();
          }
          return;
        }
        case 'des-save':
          handlers.designerSaveCourse?.();
          return;
        case 'des-export':
          handlers.designerExportJson?.();
          return;
        case 'des-launch-play':
          void handlers.designerLaunchPlay?.();
          return;
        case 'des-clear-sel':
          handlers.designerClearSelection?.();
          return;
        case 'des-delete-sel':
          handlers.designerDeleteSelected?.();
          return;
        case 'des-delete-parent':
          handlers.designerDeleteParent?.();
          return;
        case 'des-insert-sub':
          handlers.designerInsertSubPoint?.();
          return;
        case 'des-toggle-curve':
          handlers.designerToggleEdgeCurve?.();
          return;
        case 'des-round-corner':
          handlers.designerRoundCorner?.();
          return;
        case 'des-toggle-poly-line':
          handlers.designerTogglePolygonLineMode?.();
          return;
        case 'des-clear-poly-lines':
          handlers.designerClearPolygonLines?.();
          return;
        case 'des-rail-tools':
          handlers.designerToggleObjectsPanel?.(false);
          return;
        case 'des-rail-objects':
          handlers.designerToggleObjectsPanel?.(true);
          return;
        case 'des-pick-anchor':
          handlers.designerStartPickAnchor?.();
          return;
        case 'des-unanchor':
          handlers.designerSetAnchor?.(null);
          return;
        case 'des-set-featured-hole':
          handlers.designerSetFeaturedHole?.();
          return;
        case 'des-capture-view':
          handlers.designerCaptureFeaturedView?.();
          return;
        case 'des-preview-view':
          handlers.designerPreviewFeaturedView?.();
          return;
        case 'des-clear-view':
          handlers.designerClearFeaturedView?.();
          return;
        case 'des-locate-issue':
          if (actionEl.dataset.issueId) {
            handlers.designerLocateIssue?.(actionEl.dataset.issueId);
          }
          return;
        case 'des-fix-issue':
          if (actionEl.dataset.issueId) {
            handlers.designerFixIssue?.(actionEl.dataset.issueId);
          }
          return;
        case 'des-group-sel':
          handlers.designerGroupSelection?.();
          return;
        case 'des-ungroup-sel':
          handlers.designerUngroupSelected?.();
          return;
        case 'des-enter-group':
          handlers.designerEnterGroup?.();
          return;
        case 'des-exit-group':
          handlers.designerExitGroup?.();
          return;
        case 'des-toggle-lock':
          handlers.designerToggleLock?.();
          return;
        case 'des-convert-to-shape':
          handlers.designerConvertToShape?.();
          return;
        case 'des-copy-sel':
          handlers.designerCopySelection?.();
          return;
        case 'des-copy-hole':
          handlers.designerCopyHole?.();
          return;
        case 'des-paste':
          handlers.designerPaste?.();
          return;
        case 'des-motion-add-path':
          handlers.designerAddMotionPath?.();
          return;
        case 'des-motion-remove-path':
          handlers.designerRemoveMotionPath?.();
          return;
        case 'des-motion-preview':
          handlers.designerToggleMotionPreview?.();
          return;
      }
    }

    const motionSelBtn = target.closest<HTMLElement>('[data-motion-select-node]');
    if (motionSelBtn?.dataset.motionSelectNode) {
      const raw = motionSelBtn.dataset.motionSelectNode;
      const sep = raw.lastIndexOf(':');
      if (sep > 0) {
        const ownerId = raw.slice(0, sep);
        const idx = Number(raw.slice(sep + 1));
        if (Number.isFinite(idx)) {
          handlers.designerSelectMotionKeyframe?.(ownerId, idx);
        }
      }
      return;
    }

    const motionAddBtn = target.closest<HTMLElement>('[data-motion-add-node]');
    if (motionAddBtn?.dataset.motionAddNode) {
      const afterRaw = motionAddBtn.dataset.motionAfter;
      const afterIdx =
        afterRaw !== undefined && afterRaw !== '' ? Number(afterRaw) : undefined;
      handlers.designerAddMotionKeyframe?.(
        motionAddBtn.dataset.motionAddNode,
        Number.isFinite(afterIdx) ? afterIdx : undefined
      );
      return;
    }

    const motionRemBtn = target.closest<HTMLElement>('[data-motion-remove-node]');
    if (motionRemBtn?.dataset.motionRemoveNode) {
      const raw = motionRemBtn.dataset.motionRemoveNode;
      const sep = raw.lastIndexOf(':');
      if (sep > 0) {
        const ownerId = raw.slice(0, sep);
        const idx = Number(raw.slice(sep + 1));
        if (Number.isFinite(idx)) {
          handlers.designerRemoveMotionKeyframe?.(ownerId, idx);
        }
      }
      return;
    }

    const motionOwnerBtn = target.closest<HTMLElement>('[data-motion-select-owner]');
    if (motionOwnerBtn?.dataset.motionSelectOwner) {
      handlers.designerSelectMotionOwner?.(
        motionOwnerBtn.dataset.motionSelectOwner
      );
      return;
    }

    const openBtn = target.closest<HTMLElement>('[data-des-open]');
    if (openBtn?.dataset.desOpen) {
      handlers.designerOpenSaved?.(openBtn.dataset.desOpen);
      return;
    }

    const playBtn = target.closest<HTMLElement>('[data-des-play]');
    if (playBtn?.dataset.desPlay) {
      handlers.startSoloCourse?.(playBtn.dataset.desPlay);
      return;
    }

    const delBtn = target.closest<HTMLElement>('[data-des-del]');
    if (delBtn?.dataset.desDel) {
      handlers.designerDeleteSaved?.(delBtn.dataset.desDel);
      return;
    }

    const holeBtn = target.closest<HTMLElement>('[data-des-hole]');
    if (holeBtn?.dataset.desHole !== undefined) {
      handlers.designerSelectHole?.(Number(holeBtn.dataset.desHole));
      return;
    }

    const toolBtn = target.closest<HTMLElement>('[data-des-tool]');
    if (toolBtn?.dataset.desTool) {
      handlers.designerSetTool?.(toolBtn.dataset.desTool as DesignerToolMode);
      return;
    }

    const objFilterBtn = target.closest<HTMLElement>('[data-des-obj-filter]');
    if (objFilterBtn?.dataset.desObjFilter) {
      handlers.designerSetObjectsFilter?.(
        objFilterBtn.dataset.desObjFilter as DesignerObjectFilter
      );
      return;
    }

    const objRowBtn = target.closest<HTMLElement>('[data-des-obj-kind]');
    if (objRowBtn?.dataset.desObjKind && objRowBtn.dataset.desObjId) {
      const sub =
        objRowBtn.dataset.desObjSub !== undefined
          ? Number(objRowBtn.dataset.desObjSub)
          : undefined;
      handlers.designerSelectObjectItem?.({
        kind: objRowBtn.dataset.desObjKind as DesignerSelection['kind'],
        id: objRowBtn.dataset.desObjId,
        ...(sub !== undefined && Number.isFinite(sub) ? { subIndex: sub } : {}),
      });
      return;
    }

    const pieceBtn = target.closest<HTMLElement>('[data-des-piece]');
    if (pieceBtn?.dataset.desPiece) {
      handlers.designerSetPiecePreset?.(
        pieceBtn.dataset.desPiece as PiecePresetId
      );
      return;
    }

    const splineProfBtn = target.closest<HTMLElement>('[data-des-spline-profile]');
    if (splineProfBtn?.dataset.desSplineProfile) {
      handlers.designerSetSplineProfile?.(
        splineProfBtn.dataset.desSplineProfile as SplineProfileKind,
        splineProfBtn.dataset.desSplineHole === '1',
        splineProfBtn.dataset.desSplineHub === '1',
        splineProfBtn.dataset.desSplineLava === '1'
      );
      return;
    }

    const polyModeBtn = target.closest<HTMLElement>('[data-des-poly-mode]');
    if (polyModeBtn?.dataset.desPolyMode) {
      handlers.designerSetPolygonDrawOptions?.({
        mode: polyModeBtn.dataset.desPolyMode as 'draw' | 'preset',
      });
      return;
    }

    const polyCurveBtn = target.closest<HTMLElement>('[data-des-poly-curve]');
    if (polyCurveBtn?.dataset.desPolyCurve !== undefined) {
      handlers.designerSetPolygonDrawOptions?.({
        curved: polyCurveBtn.dataset.desPolyCurve === '1',
      });
      return;
    }

    const polyBtn = target.closest<HTMLElement>('[data-des-poly]');
    if (polyBtn?.dataset.desPoly) {
      handlers.designerSetPolygonPreset?.(
        polyBtn.dataset.desPoly as PolygonPresetId
      );
      return;
    }

    const bumperBtn = target.closest<HTMLElement>('[data-des-bumper]');
    if (bumperBtn?.dataset.desBumper) {
      handlers.designerSetBumperKind?.(
        bumperBtn.dataset.desBumper as BumperToolMode
      );
      return;
    }

    const obsBtn = target.closest<HTMLElement>('[data-des-obs]');
    if (obsBtn?.dataset.desObs) {
      handlers.designerSetObstacleKind?.(obsBtn.dataset.desObs as ObstacleKind);
      return;
    }

    const propBtn = target.closest<HTMLElement>('[data-des-prop]');
    if (propBtn?.dataset.desProp) {
      handlers.designerSetPropKind?.(propBtn.dataset.desProp as PropKind);
      return;
    }

    const solidShapeBtn = target.closest<HTMLElement>('[data-des-solid-shape]');
    if (solidShapeBtn?.dataset.desSolidShape) {
      handlers.designerSetSolidOptions?.({
        shape: solidShapeBtn.dataset.desSolidShape as SolidShapeKind,
      });
      return;
    }

    const sculptDirBtn = target.closest<HTMLElement>('[data-des-sculpt-dir]');
    if (sculptDirBtn?.dataset.desSculptDir) {
      const cur = store.getState().designer.snapshot;
      const mag = Math.max(0.15, Math.abs(cur?.sculptDeltaY ?? 0.24));
      const nextDy = sculptDirBtn.dataset.desSculptDir === 'lower' ? -mag : mag;
      handlers.designerSetSculptBrush?.(nextDy, cur?.sculptRadius ?? 1.15);
      return;
    }

    const pivotPresetBtn = target.closest<HTMLElement>('[data-pivot-preset]');
    if (pivotPresetBtn?.dataset.pivotPreset) {
      handlers.designerApplyPivotPreset?.(
        pivotPresetBtn.dataset.pivotPreset as PivotPresetKind
      );
      return;
    }

    const quickBoolBtn = target.closest<HTMLElement>('[data-sel-quick-bool]');
    if (quickBoolBtn?.dataset.selQuickBool) {
      const [k, raw] = quickBoolBtn.dataset.selQuickBool.split(':');
      if (k) {
        handlers.designerUpdateSelected?.({ [k]: raw === 'true' });
      }
      return;
    }

    const quickStrBtn = target.closest<HTMLElement>('[data-sel-quick-str]');
    if (quickStrBtn?.dataset.selQuickStr) {
      const [k, raw] = quickStrBtn.dataset.selQuickStr.split(':');
      if (k && raw !== undefined) {
        handlers.designerUpdateSelected?.({ [k]: raw });
      }
      return;
    }

    const aiPlayBtn = target.closest<HTMLElement>('[data-ai-play-route]');
    if (aiPlayBtn?.dataset.aiPlayRoute) {
      handlers.designerPlayAiRoute?.(aiPlayBtn.dataset.aiPlayRoute);
      return;
    }

    const aiRouteCard = target.closest<HTMLElement>('[data-ai-route]');
    if (aiRouteCard?.dataset.aiRoute) {
      handlers.designerSelectAiRoute?.(aiRouteCard.dataset.aiRoute);
      return;
    }

    const quickNumBtn = target.closest<HTMLElement>('[data-sel-quick-num]');
    if (quickNumBtn?.dataset.selQuickNum) {
      const [k, raw] = quickNumBtn.dataset.selQuickNum.split(':');
      const val = Number(raw);
      if (k && Number.isFinite(val)) {
        handlers.designerUpdateSelected?.({ [k]: val });
      }
    }
  };

  const onChange = (e: Event): void => {
    const el = e.target as HTMLElement | null;
    if (!el) return;
    const handlers = store.getHandlers();

    if (el.id === 'des-import-file' || el.id === 'des-toolbar-import-file') {
      const input = el as HTMLInputElement;
      const file = input.files?.[0];
      if (file) {
        void file.text().then((txt) => handlers.designerImportJson?.(txt));
        input.value = '';
      }
      return;
    }

    if (el.id === 'des-load-course') {
      const selEl = el as HTMLSelectElement;
      const val = selEl.value;
      selEl.value = '';
      selEl.blur();
      if (!val) return;
      if (val === '__new__') {
        handlers.designerNewCourse?.();
      } else if (val === '__import__') {
        const fileInput = root.querySelector<HTMLInputElement>(
          '#des-toolbar-import-file'
        );
        fileInput?.click();
      } else if (val.startsWith('course:')) {
        const cid = val.slice('course:'.length);
        handlers.designerOpenSaved?.(cid);
      }
      return;
    }

    if (el.id === 'des-course-name') {
      const input = el as HTMLInputElement;
      if (input.value.trim()) {
        handlers.designerUpdateCourseMeta?.({ name: input.value.trim() });
      }
      return;
    }

    if (el.id === 'des-course-author') {
      const input = el as HTMLInputElement;
      handlers.designerUpdateCourseMeta?.({ author: input.value });
      return;
    }

    if (el.id === 'des-course-description') {
      const area = el as HTMLTextAreaElement;
      handlers.designerUpdateCourseMeta?.({ description: area.value });
      return;
    }

    if (el.id === 'des-socket-snap' || el.id === 'des-grid-snap') {
      const sockSnap = root.querySelector<HTMLInputElement>('#des-socket-snap');
      const gridSnap = root.querySelector<HTMLSelectElement>('#des-grid-snap');
      const cur = store.getState().designer.snapshot;
      handlers.designerSetSnap?.(
        Number(gridSnap?.value ?? cur?.gridSnap ?? 0.25),
        sockSnap?.checked ?? cur?.socketSnap ?? true
      );
      return;
    }

    if (
      el.id === 'des-sculpt-dy' ||
      el.id === 'des-sculpt-rad' ||
      el.id === 'des-sculpt-green' ||
      el.id === 'des-sculpt-island'
    ) {
      const sculptDy = root.querySelector<HTMLInputElement>('#des-sculpt-dy');
      const sculptRad = root.querySelector<HTMLInputElement>('#des-sculpt-rad');
      const sculptGreen =
        root.querySelector<HTMLInputElement>('#des-sculpt-green');
      const sculptIsland =
        root.querySelector<HTMLInputElement>('#des-sculpt-island');
      const cur = store.getState().designer.snapshot;
      handlers.designerSetSculptBrush?.(
        Number(sculptDy?.value ?? cur?.sculptDeltaY ?? 0.24),
        Number(sculptRad?.value ?? cur?.sculptRadius ?? 1.15),
        sculptGreen?.checked ?? cur?.sculptAffectGreen ?? true,
        sculptIsland?.checked ?? cur?.sculptAffectIsland ?? false
      );
      return;
    }

    if (el.dataset.desViewNum) {
      const input = el as HTMLInputElement;
      const val = Number(input.value);
      if (Number.isFinite(val)) {
        handlers.designerUpdateFeaturedView?.({
          [el.dataset.desViewNum]: val,
        });
      }
      return;
    }

    if (el.dataset.pivotAxis !== undefined) {
      const axis = Number(el.dataset.pivotAxis);
      const input = el as HTMLInputElement;
      const val = Number(input.value);
      const snap = store.getState().designer.snapshot;
      const hole = snap?.course.holes[snap.activeHoleIndex];
      const info = hole && snap?.selection ? getSelectionPivotInfo(hole, snap.selection) : null;
      if (info && Number.isFinite(val) && (axis === 0 || axis === 1 || axis === 2)) {
        const next: [number, number, number] = [
          info.worldPivot[0],
          info.worldPivot[1],
          info.worldPivot[2],
        ];
        next[axis] = val;
        handlers.designerSetPivot?.(next);
      }
      return;
    }

    if (el.dataset.selNum) {
      const input = el as HTMLInputElement;
      const val = Number(input.value);
      if (Number.isFinite(val)) {
        handlers.designerUpdateSelected?.({ [el.dataset.selNum]: val });
      }
      return;
    }

    if (el.dataset.selOptNum) {
      const input = el as HTMLInputElement;
      const raw = input.value.trim();
      if (raw === '') {
        handlers.designerUpdateSelected?.({ [el.dataset.selOptNum]: null });
      } else {
        const val = Number(raw);
        if (Number.isFinite(val)) {
          handlers.designerUpdateSelected?.({ [el.dataset.selOptNum]: val });
        }
      }
      return;
    }

    if (el.dataset.selBool) {
      const input = el as HTMLInputElement;
      handlers.designerUpdateSelected?.({ [el.dataset.selBool]: input.checked });
      return;
    }

    if (el.dataset.selStr) {
      const sel = el as HTMLSelectElement;
      handlers.designerUpdateSelected?.({ [el.dataset.selStr]: sel.value });
      return;
    }

    if (el.dataset.selAnchor !== undefined) {
      const sel = el as HTMLSelectElement;
      handlers.designerSetAnchor?.(sel.value || null);
      return;
    }

    if (el.dataset.motionSetting && el.dataset.motionOwner) {
      const input = el as HTMLInputElement;
      const key = el.dataset.motionSetting;
      if (key === 'enabled' || key === 'alternate') {
        handlers.designerUpdateMotionSettings?.(el.dataset.motionOwner, {
          [key]: input.checked,
        });
      }
      return;
    }

    if (el.dataset.motionPhase) {
      const input = el as HTMLInputElement;
      const val = Number(input.value);
      if (Number.isFinite(val)) {
        handlers.designerUpdateMotionSettings?.(el.dataset.motionPhase, {
          phaseSec: val,
        });
      }
      return;
    }

    if (el.id === 'des-hole-name') {
      const input = el as HTMLInputElement;
      if (input.value.trim()) {
        handlers.designerUpdateHoleMeta?.({ name: input.value.trim() });
      }
      return;
    }

    if (el.id === 'des-hole-par') {
      const input = el as HTMLInputElement;
      handlers.designerUpdateHoleMeta?.({ par: Number(input.value) });
      return;
    }

    if (el.id === 'des-hole-gravity') {
      const input = el as HTMLInputElement;
      const val = Number(input.value);
      if (Number.isFinite(val)) {
        handlers.designerUpdateHoleMeta?.({ gravity: val });
      }
      return;
    }

    if (el.id === 'des-water-level') {
      const input = el as HTMLInputElement;
      handlers.designerUpdateCourseMeta?.({ waterLevel: Number(input.value) });
      return;
    }

    if (el.id === 'des-theme') {
      const sel = el as HTMLSelectElement;
      handlers.designerUpdateCourseMeta?.({
        theme: sel.value as CourseThemeId,
      });
      return;
    }

    if (el.id === 'des-solid-preset') {
      const sel = el as HTMLSelectElement;
      handlers.designerSetSolidOptions?.({
        preset: sel.value as SolidMaterialPreset,
      });
      return;
    }

    if (el.id === 'des-solid-color') {
      const input = el as HTMLInputElement;
      handlers.designerSetSolidOptions?.({ color: input.value });
      return;
    }

    if (el.id === 'des-ai-preset') {
      const sel = el as HTMLSelectElement;
      handlers.designerSetAiPreset?.(
        sel.value as 'fast' | 'standard' | 'deep'
      );
      return;
    }

    if (el.id === 'des-weather') {
      const sel = el as HTMLSelectElement;
      handlers.designerUpdateCourseMeta?.({
        weather: sel.value as WeatherEffectKind,
      });
    }
  };

  const parseObjectRowSelection = (
    el: HTMLElement | null
  ): DesignerSelection | null => {
    const row = el?.closest<HTMLElement>('[data-des-obj-kind]');
    if (!row?.dataset.desObjKind || !row.dataset.desObjId) return null;
    const sub =
      row.dataset.desObjSub !== undefined
        ? Number(row.dataset.desObjSub)
        : undefined;
    return {
      kind: row.dataset.desObjKind as DesignerSelection['kind'],
      id: row.dataset.desObjId,
      ...(sub !== undefined && Number.isFinite(sub) ? { subIndex: sub } : {}),
    };
  };

  let lastHoveredObjKey = '';
  const onMouseOver = (e: MouseEvent): void => {
    const sel = parseObjectRowSelection(e.target as HTMLElement | null);
    if (!sel) return;
    const key = `${sel.kind}:${sel.id}:${sel.subIndex ?? ''}`;
    if (key === lastHoveredObjKey) return;
    lastHoveredObjKey = key;
    store.getHandlers().designerHoverObjectItem?.(sel);
  };

  const onMouseOut = (e: MouseEvent): void => {
    if (!lastHoveredObjKey) return;
    const nextSel = parseObjectRowSelection(
      e.relatedTarget as HTMLElement | null
    );
    if (!nextSel) {
      lastHoveredObjKey = '';
      store.getHandlers().designerHoverObjectItem?.(null);
    }
  };

  const onInput = (e: Event): void => {
    const el = e.target as HTMLElement | null;
    if (!el || el.tagName !== 'INPUT') return;
    const input = el as HTMLInputElement;
    const type = input.type;
    const handlers = store.getHandlers();

    if (type === 'color') {
      if (el.dataset.selStr) {
        handlers.designerUpdateSelected?.({ [el.dataset.selStr]: input.value });
        return;
      }
      if (el.id === 'des-solid-color') {
        handlers.designerSetSolidOptions?.({ color: input.value });
        return;
      }
    }

    if (type === 'range') {
      if (el.dataset.selNum) {
        const val = Number(input.value);
        if (Number.isFinite(val)) {
          handlers.designerUpdateSelected?.({ [el.dataset.selNum]: val });
        }
        return;
      }
      if (el.id === 'des-sculpt-dy' || el.id === 'des-sculpt-rad') {
        const sculptDy = root.querySelector<HTMLInputElement>('#des-sculpt-dy');
        const sculptRad = root.querySelector<HTMLInputElement>('#des-sculpt-rad');
        const sculptGreen =
          root.querySelector<HTMLInputElement>('#des-sculpt-green');
        const sculptIsland =
          root.querySelector<HTMLInputElement>('#des-sculpt-island');
        const cur = store.getState().designer.snapshot;
        handlers.designerSetSculptBrush?.(
          Number(sculptDy?.value ?? cur?.sculptDeltaY ?? 0.24),
          Number(sculptRad?.value ?? cur?.sculptRadius ?? 1.15),
          sculptGreen?.checked ?? cur?.sculptAffectGreen ?? true,
          sculptIsland?.checked ?? cur?.sculptAffectIsland ?? false
        );
      }
    }
  };

  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  root.addEventListener('change', onChange);
  root.addEventListener('mouseover', onMouseOver);
  root.addEventListener('mouseout', onMouseOut);

  return () => {
    root.removeEventListener('click', onClick);
    root.removeEventListener('input', onInput);
    root.removeEventListener('change', onChange);
    root.removeEventListener('mouseover', onMouseOver);
    root.removeEventListener('mouseout', onMouseOut);
  };
}
