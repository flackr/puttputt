import {
  resolveSlidingGateSpec,
  type CourseThemeId,
  type ObstacleKind,
  type PropKind,
} from '../course/schema.ts';
import { COURSE_THEMES } from '../course/storage.ts';
import type { DesignerToolMode } from '../designer/editor-state.ts';
import { PIECE_PRESETS, type PiecePresetId } from '../designer/piece-palette.ts';
import type { PolygonPresetId } from '../designer/shape-tools.ts';
import type { AppStore, AppUiState } from './store.ts';

function esc(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const TOOL_BUTTONS: Array<{ id: DesignerToolMode; icon: string; label: string }> = [
  { id: 'select', icon: '↖', label: 'Select' },
  { id: 'place_piece', icon: '🧱', label: 'Pieces' },
  { id: 'place_spline', icon: '〰', label: 'Spline' },
  { id: 'place_polygon', icon: '⬟', label: 'Shapes' },
  { id: 'place_bumper', icon: '🪵', label: 'Walls' },
  { id: 'sculpt', icon: '⛰', label: 'Sculpt' },
  { id: 'place_obstacle', icon: '🚧', label: 'Obstacles' },
  { id: 'place_prop', icon: '🌴', label: 'Props' },
  { id: 'move_tee', icon: '🟢', label: 'Tee' },
  { id: 'move_cup', icon: '🚩', label: 'Cup' },
  { id: 'drop_ball', icon: '📍', label: 'Drop Ball' },
];

const POLYGON_PRESETS: Array<{ id: PolygonPresetId; label: string }> = [
  { id: 'fairway_green', label: 'Fairway Green' },
  { id: 'sand_overlay', label: 'Sand (Flush)' },
  { id: 'ice_overlay', label: 'Ice (Flush)' },
  { id: 'boost_overlay', label: 'Boost (Flush)' },
  { id: 'island_lawn', label: 'Island Lawn' },
];

const OBSTACLE_PRESETS: Array<{ id: ObstacleKind; label: string }> = [
  { id: 'bumper_block', label: 'Wood Bumper' },
  { id: 'bumper_cylinder', label: 'Stone Pillar' },
  { id: 'boost_pad', label: 'Boost Strip' },
  { id: 'rotating_windmill', label: 'Windmill' },
  { id: 'sliding_gate', label: 'Sliding Gate' },
  { id: 'pendulum_blocker', label: 'Pendulum' },
];

const PROP_PRESETS: Array<{ id: PropKind; label: string }> = [
  { id: 'palm_tree', label: 'Palm Tree' },
  { id: 'pine_tree', label: 'Pine Tree' },
  { id: 'boulder', label: 'Boulder' },
  { id: 'bench', label: 'Bench' },
  { id: 'lantern', label: 'Lantern' },
  { id: 'wooden_fence', label: 'Fence' },
  { id: 'flower_cluster', label: 'Flowers' },
  { id: 'clubhouse_pavilion', label: 'Pavilion' },
  { id: 'island_cliff', label: 'Cliff' },
];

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
          <div class="room-row">
            <div>
              <strong>${esc(c.name)}</strong>
              <div class="muted small">${c.holeCount} hole${c.holeCount === 1 ? '' : 's'} • ${esc(c.description || 'Custom course')}</div>
            </div>
            <div class="inline-actions">
              <button class="secondary-btn" data-des-open="${esc(c.id)}">Edit</button>
              <button class="chip-btn" data-des-play="${esc(c.id)}">Play</button>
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
    const chips = PIECE_PRESETS.map(
      (p) =>
        `<button class="des-sub-btn ${snap.piecePreset === p.id ? 'active' : ''}" data-des-piece="${p.id}">${esc(p.shortLabel)}</button>`
    ).join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Modular Pieces</div>
        <div class="des-chip-grid">${chips}</div>
        <label class="checkbox-row small">
          <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
          <span>🧲 Snap to Sockets</span>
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
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">3D Curved Spline</div>
        <label class="checkbox-row small">
          <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
          <span>🧲 Snap to Sockets & Walls</span>
        </label>
        <button class="secondary-btn compact-btn" data-action="des-clear-sel">+ Start New Spline</button>
        <p class="muted small">
          Click near a cyan socket OR any side wall to connect flush (walls & ground auto-miter!).
          Drag points to angle or raise into a curved ramp.
        </p>
      </div>
    `;
  }

  if (snap.tool === 'place_bumper') {
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Auto-Joining Bumper Walls</div>
        <div class="des-chip-grid">
          <button class="des-sub-btn ${snap.bumperKind === 'line' ? 'active' : ''}" data-des-bumper="line">Line Wall</button>
          <button class="des-sub-btn ${snap.bumperKind === 'spline' ? 'active' : ''}" data-des-bumper="spline">Spline Wall</button>
        </div>
        <label class="checkbox-row small">
          <input id="des-socket-snap" type="checkbox" ${snap.socketSnap ? 'checked' : ''} />
          <span>🧲 Auto-Join Endpoints</span>
        </label>
        <button class="secondary-btn compact-btn" data-action="des-clear-sel">+ Start New Wall</button>
        <p class="muted small">
          Click to start & extend wall segments. Touching line & spline bumper endpoints automatically weld into seamless mitered rails!
        </p>
      </div>
    `;
  }

  if (snap.tool === 'place_polygon') {
    const chips = POLYGON_PRESETS.map(
      (p) =>
        `<button class="des-sub-btn ${snap.polygonPreset === p.id ? 'active' : ''}" data-des-poly="${p.id}">${esc(p.label)}</button>`
    ).join('');
    return `
      <div class="des-sub-section">
        <div class="des-sub-title">Polygons & Flush Traps</div>
        <div class="des-chip-grid">${chips}</div>
        <p class="muted small">Sand, Ice & Boost auto-place flush (0 lip) over greens!</p>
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
          <input id="des-sculpt-dy" type="range" min="-0.45" max="0.65" step="0.05" value="${snap.sculptDeltaY}" />
        </label>
        <label class="des-slider-field">
          <span>Radius (${snap.sculptRadius.toFixed(2)}m)</span>
          <input id="des-sculpt-rad" type="range" min="0.45" max="3.0" step="0.05" value="${snap.sculptRadius}" />
        </label>
        <p class="muted small">Click any fairway green to add a smooth mound or bowl.</p>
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

  return `
    <div class="des-sub-section">
      <div class="des-sub-title">Select & Drag</div>
      <p class="muted small">
        Click any colored 3D handle to select & drag. Press <strong>Q/E</strong> to rotate or <strong>Del</strong> to remove.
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

function checkField(label: string, key: string, checked: boolean): string {
  return `
    <label class="checkbox-row small">
      <input type="checkbox" ${checked ? 'checked' : ''} data-sel-bool="${key}" />
      <span>${esc(label)}</span>
    </label>
  `;
}

function renderSelectionInspector(state: AppUiState): string {
  const snap = state.designer.snapshot;
  if (!snap || !snap.selection) {
    return `<p class="muted small">Select any 3D handle in the viewport to fine-tune its position, angle, size, rails, or speed.</p>`;
  }
  const sel = snap.selection;
  const hole = snap.course.holes[snap.activeHoleIndex];
  if (!hole) return '';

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
    const extraNums = [
      p.length !== undefined ? numField('Len', 'length', p.length, 0.2) : '',
      p.width !== undefined ? numField('Wid', 'width', p.width, 0.1) : '',
      p.deltaY !== undefined || p.kind === 'curve'
        ? numField('Rise', 'deltaY', p.deltaY ?? 0, 0.05)
        : '',
      p.peakHeight !== undefined ? numField('Peak', 'peakHeight', p.peakHeight, 0.05) : '',
      p.radius !== undefined ? numField('Rad', 'radius', p.radius, 0.1) : '',
      p.angleDeg !== undefined ? numField('Arc°', 'angleDeg', p.angleDeg, 15) : '',
    ].join('');

    const railChecks =
      p.kind === 'curve'
        ? `${checkField('Inner Rail', 'bumperInner', p.bumperInner !== false)}
           ${checkField('Outer Rail', 'bumperOuter', p.bumperOuter !== false)}`
        : p.kind === 'green_pad'
          ? checkField('Outer Rail', 'bumperOuter', p.bumperOuter !== false)
          : `${checkField('Left Rail', 'bumperLeft', p.bumperLeft !== false)}
             ${checkField('Right Rail', 'bumperRight', p.bumperRight !== false)}
             ${checkField('Back Cap', 'bumperBack', Boolean(p.bumperBack))}
             ${checkField('Front Cap', 'bumperFront', Boolean(p.bumperFront))}`;

    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>🧱 ${esc(p.kind)}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', p.position[0])}
          ${numField('Y', 'y', p.position[1])}
          ${numField('Z', 'z', p.position[2])}
          ${numField('Yaw°', 'yawDeg', p.yawDeg, 15)}
          ${extraNums}
        </div>
        <div class="des-check-grid">${railChecks}</div>
        ${
          p.kind === 'green_pad'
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
            ${numField('Wid', 'width', pt.width, 0.1)}
            ${numField('Bank°', 'bankDeg', pt.bankDeg ?? 0, 2)}
          </div>
          <div class="des-check-grid">
            ${checkField('Left Rail', 'leftBumper', pt.leftBumper !== false)}
            ${checkField('Right Rail', 'rightBumper', pt.rightBumper !== false)}
          </div>
        `
            : ''
        }
        <div class="des-check-grid">
          ${checkField('Start Cap', 'startCapBumper', Boolean(sp.startCapBumper))}
          ${checkField('End Cap', 'endCapBumper', Boolean(sp.endCapBumper))}
        </div>
        <div class="des-hole-ops">
          <button class="chip-btn" data-sel-quick-bool="allRails:true">All Rails</button>
          <button class="chip-btn" data-sel-quick-bool="allRails:false">No Walls</button>
        </div>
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

  if (sel.kind === 'polygon' || sel.kind === 'polygon_vertex') {
    const poly = hole.polygons.find((item) => item.id === sel.id);
    if (!poly) return '';
    const v =
      sel.kind === 'polygon_vertex' && sel.subIndex !== undefined
        ? poly.vertices[sel.subIndex]
        : null;
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>⬟ ${v ? `Vertex #${(sel.subIndex ?? 0) + 1}/${poly.vertices.length}` : `Polygon (${poly.surface})`}</strong>
          <button class="text-btn danger-text" data-action="des-delete-parent">Delete Shape</button>
        </div>
        ${
          v
            ? `
          <div class="des-num-grid">
            ${numField('X', 'x', poly.position[0] + v.x)}
            ${numField('Z', 'z', poly.position[2] + v.z)}
          </div>
          ${checkField('Rail to Next Vertex', 'bumperToNext', Boolean(v.bumperToNext))}
        `
            : `
          <div class="des-num-grid">
            ${numField('X', 'x', poly.position[0])}
            ${numField('Y', 'y', poly.position[1])}
            ${numField('Z', 'z', poly.position[2])}
            ${numField('Thick', 'thickness', poly.thickness ?? 0.25, 0.05)}
          </div>
          <label class="des-inline-field">
            <span>Surface</span>
            <select class="select-input compact" data-sel-str="surface">
              ${(['fairway', 'sand', 'ice', 'boost', 'rough'] as const)
                .map(
                  (m) =>
                    `<option value="${m}" ${poly.surface === m ? 'selected' : ''}>${m}</option>`
                )
                .join('')}
            </select>
          </label>
        `
        }
        <div class="des-hole-ops">
          <button class="chip-btn" data-sel-quick-bool="allRails:true">All Walls</button>
          <button class="chip-btn" data-sel-quick-bool="allRails:false">No Walls</button>
        </div>
        <div class="des-hole-ops">
          <button class="secondary-btn compact-btn" data-action="des-insert-sub">+ Insert Vtx</button>
          ${
            v && poly.vertices.length > 3
              ? '<button class="chip-btn danger-text" data-action="des-delete-sel">Del Vtx</button>'
              : ''
          }
        </div>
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

  if (sel.kind === 'elevation' && sel.subIndex !== undefined) {
    const poly = hole.polygons.find((item) => item.id === sel.id);
    const node = poly?.elevationNodes?.[sel.subIndex];
    if (!poly || !node) return '';
    return `
      <div class="des-sel-card">
        <div class="des-sel-header">
          <strong>⛰ Sculpt Node #${sel.subIndex + 1}</strong>
          <button class="text-btn danger-text" data-action="des-delete-sel">Delete</button>
        </div>
        <div class="des-num-grid">
          ${numField('X', 'x', poly.position[0] + node.x)}
          ${numField('Z', 'z', poly.position[2] + node.z)}
          ${numField('Height', 'deltaY', node.deltaY, 0.05)}
          ${numField('Radius', 'radius', node.radius, 0.1)}
        </div>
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
            ${numField('Speed', 'speed', obs.speed ?? 1.5, 0.15)}
          </div>
          <label class="des-slider-field">
            <span>Gate Proportion (${ratioPct}% • ${spec.bladeWidth.toFixed(2)}m / ${spec.span.toFixed(2)}m)</span>
            <input type="range" min="0.15" max="0.85" step="0.01" value="${Number((obs.gateRatio ?? 0.42).toFixed(2))}" data-sel-num="gateRatio" />
          </label>
          <p class="muted small">Drag the two pink endpoint handles in the 3D view to span the gate between any two walls!</p>
        </div>
      `;
    }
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
          ${obs.speed !== undefined ? numField('Speed', 'speed', obs.speed, 0.15) : ''}
          ${obs.amplitude !== undefined ? numField('Amp', 'amplitude', obs.amplitude, 0.1) : ''}
          ${obs.size ? numField('W', 'sizeX', obs.size[0], 0.1) : ''}
          ${obs.size ? numField('D', 'sizeZ', obs.size[2], 0.1) : ''}
        </div>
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
          ${numField('Scale', 'scale', sc, 0.1)}
        </div>
      </div>
    `;
  }

  return '';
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

  const holePills = course.holes
    .map(
      (_, i) =>
        `<button class="chip-btn ${i === snap.activeHoleIndex ? 'chip-accent' : ''}" data-des-hole="${i}">H${i + 1}</button>`
    )
    .join('');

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
        ${holePills}
        <button class="chip-btn" data-action="des-add-hole" title="Add Hole">+ Hole</button>
      </div>

      <div class="top-actions">
        <button class="chip-btn" data-action="des-undo" ${snap.canUndo ? '' : 'disabled'} title="Undo (Ctrl+Z)">↶</button>
        <button class="chip-btn" data-action="des-redo" ${snap.canRedo ? '' : 'disabled'} title="Redo (Ctrl+Y)">↷</button>
        <button class="chip-btn ${snap.playtesting ? 'chip-live' : 'chip-accent'}" data-action="des-playtest">
          ${snap.playtesting ? '✎ Edit' : '▶ Playtest'}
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
    ? quality.errors.length > 0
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

  return `
    ${topBar}
    ${bannerHtml}
    <aside class="des-left-rail" data-key="des-left-rail" aria-label="Course Designer Tools">
      <div class="des-tool-grid">${toolButtons}</div>
      ${renderSubPalette(state)}
    </aside>

    <aside class="des-right-inspector" data-key="des-right-inspector" aria-label="Inspector">
      <div class="des-sub-title">Inspector</div>
      ${renderSelectionInspector(state)}

      <div class="divider"></div>
      <div class="des-sub-title">Hole ${snap.activeHoleIndex + 1} Settings</div>
      <div class="stack-xs">
        <input id="des-hole-name" class="text-input compact" value="${esc(hole?.name ?? '')}" maxlength="32" placeholder="Hole name" />
        <div class="des-num-grid">
          <label class="des-num-field">
            <span>Par</span>
            <input id="des-hole-par" type="number" min="1" max="7" step="1" value="${hole?.par ?? 3}" />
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
        <div class="des-hole-ops">
          <button class="chip-btn" data-action="des-dup-hole">Duplicate</button>
          <button class="chip-btn" data-action="des-move-left" ${snap.activeHoleIndex === 0 ? 'disabled' : ''}>◀</button>
          <button class="chip-btn" data-action="des-move-right" ${snap.activeHoleIndex >= course.holes.length - 1 ? 'disabled' : ''}>▶</button>
          <button class="chip-btn" data-action="des-del-hole" ${course.holes.length <= 1 ? 'disabled' : ''}>✕ Hole</button>
        </div>
      </div>

      <div class="divider"></div>
      ${qualityBadge}
    </aside>

    <div class="roam-hint des-hint" data-key="des-hint">
      Left-click: Place / Select & Drag • Right-drag: Orbit • Scroll: Zoom • WASD: Pan • Q/E: Rotate • 📍 Drop Ball to Playtest
    </div>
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
        case 'des-move-right':
          handlers.designerMoveHole?.(1);
          return;
        case 'des-undo':
          handlers.designerUndo?.();
          return;
        case 'des-redo':
          handlers.designerRedo?.();
          return;
        case 'des-playtest':
          handlers.designerTogglePlaytest?.();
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
      }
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

    const pieceBtn = target.closest<HTMLElement>('[data-des-piece]');
    if (pieceBtn?.dataset.desPiece) {
      handlers.designerSetPiecePreset?.(
        pieceBtn.dataset.desPiece as PiecePresetId
      );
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
        bumperBtn.dataset.desBumper as 'line' | 'spline'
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

    const sculptDirBtn = target.closest<HTMLElement>('[data-des-sculpt-dir]');
    if (sculptDirBtn?.dataset.desSculptDir) {
      const cur = store.getState().designer.snapshot;
      const mag = Math.max(0.15, Math.abs(cur?.sculptDeltaY ?? 0.24));
      const nextDy = sculptDirBtn.dataset.desSculptDir === 'lower' ? -mag : mag;
      handlers.designerSetSculptBrush?.(nextDy, cur?.sculptRadius ?? 1.15);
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
    }
  };

  const onChange = (e: Event): void => {
    const el = e.target as HTMLElement | null;
    if (!el) return;
    const handlers = store.getHandlers();

    if (el.id === 'des-import-file') {
      const input = el as HTMLInputElement;
      const file = input.files?.[0];
      if (file) {
        void file.text().then((txt) => handlers.designerImportJson?.(txt));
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

    if (el.id === 'des-sculpt-dy' || el.id === 'des-sculpt-rad') {
      const sculptDy = root.querySelector<HTMLInputElement>('#des-sculpt-dy');
      const sculptRad = root.querySelector<HTMLInputElement>('#des-sculpt-rad');
      const cur = store.getState().designer.snapshot;
      handlers.designerSetSculptBrush?.(
        Number(sculptDy?.value ?? cur?.sculptDeltaY ?? 0.24),
        Number(sculptRad?.value ?? cur?.sculptRadius ?? 1.15)
      );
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
    }
  };

  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);

  return () => {
    root.removeEventListener('click', onClick);
    root.removeEventListener('change', onChange);
  };
}
