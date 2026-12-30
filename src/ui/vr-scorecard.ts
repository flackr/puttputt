import * as THREE from 'three';
import {
  drawBallDesignIcon2D,
  normalizeBallDesign,
} from '../scene/ball-decoration.ts';
import {
  getRoomCourseSaveStatus,
  willReturnToClubhouseLeaveRoom,
  type AppStore,
  type AppUiState,
} from './store.ts';

interface PanelButton {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  accent: string;
  primary?: boolean;
  onClick: () => void;
}

const CANVAS_W = 1024;
const CANVAS_H = 640;
const PANEL_W = 1.72;
const PANEL_H = 1.075;
const SPAWN_DISTANCE_M = 1.85;

function drawRoundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
}

/**
 * Floating 3D world-space VR Scorecard, Hole Summary, and Final Podium panel.
 *
 * Binds directly to the shared `AppStore` so WebXR players see the exact same
 * scorecard, golf callouts, podium standings, and action buttons ("Start Hole X",
 * "Play Again", "Return to Clubhouse", "Close") as 2D Desktop/Mobile users,
 * without duplicating any game or Lobby logic.
 */
export class VrScorecardPanel {
  readonly group = new THREE.Group();
  readonly panelMesh: THREE.Mesh;
  private readonly store: AppStore;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly raycaster = new THREE.Raycaster();
  private readonly controllerRays: THREE.Line[] = [];
  private readonly unsubscribe: () => void;

  private buttons: PanelButton[] = [];
  private hoveredButtonId: string | null = null;
  private lastDrawSignature = '';

  isHovered(): boolean {
    return this.group.visible && this.hoveredButtonId !== null;
  }
  private wasVisible = false;
  private lastAnchorPhase = '';
  private lastAnchorHole = -99;

  // Reusable scratch math (zero per-frame heap allocations)
  private readonly scratchHeadPos = new THREE.Vector3();
  private readonly scratchHeadDir = new THREE.Vector3();
  private readonly scratchMat = new THREE.Matrix4();
  private readonly scratchOrigin = new THREE.Vector3();
  private readonly scratchDir = new THREE.Vector3();

  constructor(store: AppStore) {
    this.store = store;
    this.group.name = 'vr-scorecard-panel';
    this.group.visible = false;

    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for VR Scorecard Panel');
    }
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.anisotropy = 1;

    // Subtle dark backing bezel for crisp contrast in bright outdoor VR scenes
    const bezelGeo = new THREE.BoxGeometry(PANEL_W + 0.05, PANEL_H + 0.05, 0.025);
    const bezelMat = new THREE.MeshLambertMaterial({
      color: 0x0b161b,
      flatShading: true,
    });
    const bezel = new THREE.Mesh(bezelGeo, bezelMat);
    bezel.position.z = -0.015;
    this.group.add(bezel);

    const planeGeo = new THREE.PlaneGeometry(PANEL_W, PANEL_H);
    const planeMat = new THREE.MeshBasicMaterial({
      map: this.texture,
      toneMapped: false,
    });
    this.panelMesh = new THREE.Mesh(planeGeo, planeMat);
    this.panelMesh.name = 'vr-scorecard-screen';
    this.group.add(this.panelMesh);

    this.unsubscribe = this.store.subscribe((state) => {
      this.redraw(state);
    });
  }

  /**
   * Attaches controller laser rays and `select` trigger click handlers for
   * interacting with buttons on the floating 3D VR scorecard.
   */
  attachXrControllers(renderer: THREE.WebGLRenderer): void {
    for (let i = 0; i < 2; i++) {
      const controller = renderer.xr.getController(i);
      const rayGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -4.5),
      ]);
      const rayMat = new THREE.LineBasicMaterial({
        color: 0x4ade80,
        transparent: true,
        opacity: 0.8,
        depthTest: true,
        depthWrite: false,
      });
      const rayLine = new THREE.Line(rayGeo, rayMat);
      rayLine.visible = false;
      rayLine.renderOrder = 46;
      controller.add(rayLine);
      this.controllerRays.push(rayLine);

      controller.addEventListener('select', () => {
        if (!this.group.visible) return;
        const hit = this.raycastController(controller);
        if (hit) {
          hit.onClick();
        }
      });
    }
  }

  private shouldBeVisible(state: AppUiState): boolean {
    if (!state.inXr) return false;
    // Temporarily hide scorecard panel while watching an active shot replay
    if (state.replay.active) return false;
    const m = state.match;
    if (m.phase === 'clubhouse') return false;
    return (
      m.phase === 'hole_summary' ||
      m.phase === 'course_complete' ||
      m.scorecardOpen
    );
  }

  private placeInFrontOfPlayer(camera: THREE.PerspectiveCamera): void {
    camera.getWorldPosition(this.scratchHeadPos);
    camera.getWorldDirection(this.scratchHeadDir);
    this.scratchHeadDir.y = 0;
    if (this.scratchHeadDir.lengthSq() < 1e-5) {
      this.scratchHeadDir.set(0, 0, -1);
    } else {
      this.scratchHeadDir.normalize();
    }

    this.group.position.set(
      this.scratchHeadPos.x + this.scratchHeadDir.x * SPAWN_DISTANCE_M,
      Math.max(0.85, this.scratchHeadPos.y - 0.06),
      this.scratchHeadPos.z + this.scratchHeadDir.z * SPAWN_DISTANCE_M
    );

    // Face cleanly back toward the player's horizontal gaze (upright, zero roll)
    const yaw = Math.atan2(-this.scratchHeadDir.x, -this.scratchHeadDir.z);
    this.group.rotation.set(0, yaw, 0);
  }

  private raycastController(controller: THREE.Object3D): PanelButton | null {
    this.scratchMat.identity().extractRotation(controller.matrixWorld);
    this.scratchOrigin.setFromMatrixPosition(controller.matrixWorld);
    this.scratchDir.set(0, 0, -1).applyMatrix4(this.scratchMat).normalize();

    this.raycaster.set(this.scratchOrigin, this.scratchDir);
    const hits = this.raycaster.intersectObject(this.panelMesh, false);
    if (hits.length === 0 || !hits[0].uv) return null;

    const u = hits[0].uv.x;
    const v = 1 - hits[0].uv.y;
    const px = u * CANVAS_W;
    const py = v * CANVAS_H;

    for (const btn of this.buttons) {
      if (px >= btn.x && px <= btn.x + btn.w && py >= btn.y && py <= btn.y + btn.h) {
        return btn;
      }
    }
    return null;
  }

  /**
   * Per-frame VR visibility, smart world-space anchoring, and laser hover update.
   */
  update(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera
  ): void {
    const state = this.store.getState();
    const visible = renderer.xr.isPresenting && this.shouldBeVisible(state);
    this.group.visible = visible;

    if (!visible) {
      this.wasVisible = false;
      for (const ray of this.controllerRays) {
        ray.visible = false;
      }
      if (this.hoveredButtonId !== null) {
        this.hoveredButtonId = null;
      }
      return;
    }

    // Spawn cleanly in front of the player when opening, changing match phase, or walking far away
    const phaseKey = `${state.match.phase}|${state.match.scorecardOpen ? '1' : '0'}`;
    camera.getWorldPosition(this.scratchHeadPos);
    const distSq = this.group.position.distanceToSquared(this.scratchHeadPos);
    if (
      !this.wasVisible ||
      phaseKey !== this.lastAnchorPhase ||
      state.match.holeIndex !== this.lastAnchorHole ||
      distSq > 25
    ) {
      this.placeInFrontOfPlayer(camera);
      this.wasVisible = true;
      this.lastAnchorPhase = phaseKey;
      this.lastAnchorHole = state.match.holeIndex;
    }

    let nextHover: string | null = null;
    for (let i = 0; i < this.controllerRays.length; i++) {
      const controller = renderer.xr.getController(i);
      this.scratchMat.identity().extractRotation(controller.matrixWorld);
      this.scratchOrigin.setFromMatrixPosition(controller.matrixWorld);
      this.scratchDir.set(0, 0, -1).applyMatrix4(this.scratchMat).normalize();
      this.raycaster.set(this.scratchOrigin, this.scratchDir);

      const hits = this.raycaster.intersectObject(this.panelMesh, false);
      const pointingAtPanel = hits.length > 0 && hits[0].distance < 5.0;
      this.controllerRays[i].visible = pointingAtPanel;

      if (pointingAtPanel && !nextHover) {
        const hitBtn = this.raycastController(controller);
        if (hitBtn) nextHover = hitBtn.id;
      }
    }

    if (nextHover !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHover;
      this.redraw(state);
    }
  }

  private packFooterButtons(
    specs: Array<Omit<PanelButton, 'x' | 'y' | 'w' | 'h'> & { weight?: number }>
  ): PanelButton[] {
    if (specs.length === 0) return [];
    const marginX = 36;
    const gap = 12;
    const availW = CANVAS_W - marginX * 2 - gap * (specs.length - 1);
    const totalWeight = specs.reduce((s, b) => s + (b.weight ?? 1), 0);
    const btnY = CANVAS_H - 92;
    const btnH = 62;
    let curX = marginX;
    return specs.map((spec) => {
      const w = Math.round((availW * (spec.weight ?? 1)) / totalWeight);
      const btn: PanelButton = {
        id: spec.id,
        label: spec.label,
        x: curX,
        y: btnY,
        w,
        h: btnH,
        accent: spec.accent,
        primary: spec.primary,
        onClick: spec.onClick,
      };
      curX += w + gap;
      return btn;
    });
  }

  private buildButtons(state: AppUiState): PanelButton[] {
    const m = state.match;
    const h = this.store.getHandlers();
    const canAdvance =
      !m.isMultiplayer ||
      Boolean(state.activeRoom?.isHost) ||
      (state.activeRoom?.players.length ?? 0) <= 1;
    const willLeaveRoom = willReturnToClubhouseLeaveRoom(state);
    const leaveOrClubhouseLabel = willLeaveRoom ? 'Leave' : 'Clubhouse';
    const leaveOrClubhouseAccent = willLeaveRoom ? '#f97316' : '#6366f1';
    const saveStatus = getRoomCourseSaveStatus(state);

    type ButtonSpec = Omit<PanelButton, 'x' | 'y' | 'w' | 'h'> & {
      weight?: number;
    };
    const specs: ButtonSpec[] = [];

    if (state.replay.canReplayLastShot) {
      specs.push({
        id: 'replay-last-shot',
        label: '🎬 Replay Shot',
        accent: '#38bdf8',
        weight: 1.05,
        onClick: () => h.replayLastShot?.(),
      });
    }
    if (state.replay.canSaveReplay) {
      specs.push({
        id: 'save-replay',
        label: '💾 Save Replay',
        accent: '#a855f7',
        weight: 1.05,
        onClick: () => h.saveMatchReplay?.(),
      });
    }
    if (saveStatus !== 'none') {
      specs.push({
        id: 'save-room-course',
        label:
          saveStatus === 'saved'
            ? '✓ Saved'
            : saveStatus === 'outdated'
              ? 'Update Map'
              : 'Save Map',
        accent: saveStatus === 'saved' ? '#64748b' : '#38bdf8',
        weight: 0.95,
        onClick: () => {
          if (saveStatus !== 'saved') {
            h.saveActiveRoomCourse?.();
          }
        },
      });
    }

    if (m.phase === 'course_complete') {
      if (canAdvance) {
        specs.push({
          id: 'play-again',
          label: 'Play Again',
          accent: '#22c55e',
          primary: true,
          weight: 1.1,
          onClick: () => void h.playAgain?.(),
        });
      }
      specs.push({
        id: 'return-clubhouse',
        label: leaveOrClubhouseLabel,
        accent: leaveOrClubhouseAccent,
        weight: 0.95,
        onClick: () => h.returnToClubhouse?.(),
      });
      return this.packFooterButtons(specs);
    }

    if (m.phase === 'hole_summary') {
      const isLast = m.holeIndex >= m.holeCount - 1;
      if (canAdvance) {
        specs.push({
          id: 'next-hole',
          label: isLast ? 'Final Podium' : `Hole ${m.holeIndex + 2} ▶`,
          accent: '#22c55e',
          primary: true,
          weight: 1.15,
          onClick: () => void h.advanceNextHole?.(),
        });
      }
      specs.push({
        id: 'return-clubhouse',
        label: leaveOrClubhouseLabel,
        accent: leaveOrClubhouseAccent,
        weight: 0.95,
        onClick: () => h.returnToClubhouse?.(),
      });
      return this.packFooterButtons(specs);
    }

    // Live mid-round scorecard overlay
    if (
      m.isMultiplayer &&
      m.mode === 'turn_based' &&
      !m.isLocalTurn &&
      state.activeRoom?.isHost
    ) {
      specs.push({
        id: 'skip-turn',
        label: 'Skip Turn',
        accent: '#f59e0b',
        weight: 0.95,
        onClick: () => void h.skipCurrentTurn?.(),
      });
    }
    specs.push(
      {
        id: 'return-clubhouse',
        label: leaveOrClubhouseLabel,
        accent: leaveOrClubhouseAccent,
        weight: 0.95,
        onClick: () => h.returnToClubhouse?.(),
      },
      {
        id: 'close-scorecard',
        label: 'Close',
        accent: '#38bdf8',
        primary: true,
        weight: 0.9,
        onClick: () => h.toggleScorecard?.(),
      }
    );
    return this.packFooterButtons(specs);
  }

  private redraw(state: AppUiState): void {
    const m = state.match;
    if (m.phase === 'clubhouse') return;

    const isRanked = m.scoringMode === 'ranked';
    const rowsSig = m.scorecardRows
      .map(
        (r) =>
          `${r.clientId}:${r.rank}:${r.totalScore}:${r.totalStrokes}:${r.holeScoreByHole.join(',')}:${r.strokesByHole.join(',')}:${r.sunkByHole.map((v) => (v ? 1 : 0)).join(',')}`
      )
      .join(';');
    const sig = [
      m.phase,
      m.scoringMode,
      m.holeIndex,
      m.courseName,
      m.holeName,
      m.scorecardOpen ? '1' : '0',
      m.lastHoleCallout ?? '',
      m.isNewPersonalBest ? '1' : '0',
      m.personalBestStrokes ?? '',
      state.activeRoom?.isHost ? '1' : '0',
      getRoomCourseSaveStatus(state),
      state.replay.canReplayLastShot ? '1' : '0',
      state.replay.canSaveReplay ? '1' : '0',
      this.hoveredButtonId ?? '',
      rowsSig,
    ].join('|');
    if (sig === this.lastDrawSignature) return;
    this.lastDrawSignature = sig;

    const ctx = this.ctx;
    this.buttons = this.buildButtons(state);

    // Rich dark coastal glass card background
    ctx.fillStyle = '#0d1d24';
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.38)';
    ctx.lineWidth = 4;
    ctx.strokeRect(6, 6, CANVAS_W - 12, CANVAS_H - 12);

    // Header title
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const title =
      m.phase === 'course_complete'
        ? `${m.courseName} Complete!`
        : m.phase === 'hole_summary'
          ? `Hole ${m.holeIndex + 1} Complete — ${m.holeName}`
          : `${m.courseName} Scorecard`;
    ctx.fillText(title, 36, 28);

    // Subtitle / Callout / Personal Best pill
    let tableTopY = 128;
    if (m.phase === 'course_complete') {
      if (m.isNewPersonalBest && m.personalBestStrokes !== null) {
        drawRoundRect(ctx, 36, 78, 390, 38, 19);
        ctx.fillStyle = 'rgba(34, 197, 94, 0.24)';
        ctx.fill();
        ctx.strokeStyle = '#4ade80';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = '#bbf7d0';
        ctx.font = 'bold 20px system-ui, sans-serif';
        ctx.fillText(`New Personal Best: ${m.personalBestStrokes} strokes!`, 56, 86);
      }

      // Top-3 podium cards
      const podiumRows = m.scorecardRows.slice(0, 3);
      const cardW = 295;
      const gap = 24;
      for (let i = 0; i < podiumRows.length; i++) {
        const row = podiumRows[i];
        const cx = 36 + i * (cardW + gap);
        const cy = 128;
        drawRoundRect(ctx, cx, cy, cardW, 88, 14);
        ctx.fillStyle =
          row.rank === 1
            ? 'rgba(234, 179, 8, 0.18)'
            : 'rgba(255, 255, 255, 0.06)';
        ctx.fill();
        ctx.strokeStyle =
          row.rank === 1 ? '#facc15' : 'rgba(255, 255, 255, 0.18)';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = row.rank === 1 ? '#fde047' : '#e2e8f0';
        ctx.font = 'bold 24px system-ui, sans-serif';
        ctx.fillText(`#${row.rank}  ${row.alias.slice(0, 14)}`, cx + 18, cy + 16);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '20px system-ui, sans-serif';
        ctx.fillText(
          isRanked
            ? `${row.totalScore} pts (${row.relativeLabel})`
            : `${row.totalStrokes} strokes (${row.relativeLabel})`,
          cx + 18,
          cy + 50
        );
      }
      tableTopY = 234;
    } else if (m.phase === 'hole_summary' && m.lastHoleCallout) {
      drawRoundRect(ctx, 36, 78, 250, 40, 20);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.24)';
      ctx.fill();
      ctx.strokeStyle = '#4ade80';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#bbf7d0';
      ctx.font = 'bold 22px system-ui, sans-serif';
      ctx.fillText(m.lastHoleCallout, 56, 87);
      tableTopY = 138;
    } else {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '20px system-ui, sans-serif';
      ctx.fillText(
        `Hole ${m.holeIndex + 1} of ${m.holeCount} • ${m.holeName} • Par ${m.par}${isRanked ? ' • Ranked Scoring' : ''}`,
        36,
        74
      );
      tableTopY = 118;
    }

    // Scorecard table (Player | 1..N | Tot | Par)
    const pars = m.holePars;
    const holeCount = Math.max(1, pars.length);
    const totalPar = pars.reduce((s, p) => s + p, 0);
    const tableX = 36;
    const tableW = CANVAS_W - 72;
    const nameColW = 240;
    const totColW = 78;
    const parColW = 78;
    const holeColW = (tableW - nameColW - totColW - parColW) / holeCount;
    const rowH = 44;

    // Header row
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(tableX, tableTopY, tableW, rowH);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText('Player', tableX + 14, tableTopY + rowH * 0.5);

    ctx.textAlign = 'center';
    for (let h = 0; h < holeCount; h++) {
      const colX = tableX + nameColW + h * holeColW;
      if (h === m.holeIndex) {
        ctx.fillStyle = 'rgba(74, 222, 128, 0.16)';
        ctx.fillRect(colX, tableTopY, holeColW, rowH);
      }
      ctx.fillStyle = '#e2e8f0';
      ctx.fillText(String(h + 1), colX + holeColW * 0.5, tableTopY + rowH * 0.5);
    }
    ctx.fillText(
      isRanked ? 'Pts' : 'Tot',
      tableX + nameColW + holeCount * holeColW + totColW * 0.5,
      tableTopY + rowH * 0.5
    );
    ctx.fillText(
      'Par',
      tableX + nameColW + holeCount * holeColW + totColW + parColW * 0.5,
      tableTopY + rowH * 0.5
    );

    // Par row
    const parY = tableTopY + rowH;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
    ctx.fillRect(tableX, parY, tableW, rowH);
    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 19px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('Par', tableX + 14, parY + rowH * 0.5);
    ctx.textAlign = 'center';
    for (let h = 0; h < holeCount; h++) {
      const colX = tableX + nameColW + h * holeColW;
      ctx.fillText(String(pars[h] ?? 3), colX + holeColW * 0.5, parY + rowH * 0.5);
    }
    ctx.fillText(
      isRanked ? '—' : String(totalPar),
      tableX + nameColW + holeCount * holeColW + totColW * 0.5,
      parY + rowH * 0.5
    );
    ctx.fillText(
      'E',
      tableX + nameColW + holeCount * holeColW + totColW + parColW * 0.5,
      parY + rowH * 0.5
    );

    // Player rows (leave extra room above footer when waiting-for-host notice is visible)
    const showWaitingNotice =
      (m.phase === 'hole_summary' || m.phase === 'course_complete') &&
      m.isMultiplayer &&
      !state.activeRoom?.isHost &&
      (state.activeRoom?.players.length ?? 0) > 1;
    const footerReserve = showWaitingNotice ? 148 : 118;
    const maxRows = Math.max(
      1,
      Math.floor((CANVAS_H - footerReserve - (parY + rowH)) / rowH)
    );
    const visibleRows = m.scorecardRows.slice(0, maxRows);
    for (let r = 0; r < visibleRows.length; r++) {
      const row = visibleRows[r];
      const ry = parY + rowH * (r + 1);
      if (row.isLocal) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
        ctx.fillRect(tableX, ry, tableW, rowH);
      }

      // Row divider
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(tableX, ry);
      ctx.lineTo(tableX + tableW, ry);
      ctx.stroke();

      // Rank + ball dot + alias
      ctx.fillStyle = '#94a3b8';
      ctx.font = 'bold 17px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(`#${row.rank}`, tableX + 10, ry + rowH * 0.5);

      drawBallDesignIcon2D(
        ctx,
        tableX + 54,
        ry + rowH * 0.5,
        9,
        normalizeBallDesign(row)
      );

      ctx.fillStyle = '#f8fafc';
      ctx.font = '20px system-ui, sans-serif';
      ctx.fillText(row.alias.slice(0, 14), tableX + 72, ry + rowH * 0.5);

      ctx.textAlign = 'center';
      ctx.font = 'bold 20px system-ui, sans-serif';
      for (let h = 0; h < holeCount; h++) {
        const colX = tableX + nameColW + h * holeColW;
        const s = row.strokesByHole[h];
        const holeScore = row.holeScoreByHole[h];
        const finished = Boolean(row.sunkByHole[h]);
        const par = pars[h] ?? 3;
        ctx.fillStyle =
          s === null
            ? '#64748b'
            : !finished
              ? '#94a3b8'
              : s < par
                ? '#4ade80'
                : s > par
                  ? '#fca5a5'
                  : '#f8fafc';
        let cellText = '—';
        if (isRanked) {
          if (holeScore !== null) {
            cellText = String(holeScore);
          } else if (s !== null) {
            cellText = finished ? `${s}p` : `${s}…`;
          }
        } else if (s !== null) {
          cellText = finished ? String(s) : `${s}…`;
        }
        ctx.fillText(cellText, colX + holeColW * 0.5, ry + rowH * 0.5);
      }

      const totVal = isRanked ? row.totalScore : row.totalStrokes;
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(
        totVal ? String(totVal) : '—',
        tableX + nameColW + holeCount * holeColW + totColW * 0.5,
        ry + rowH * 0.5
      );
      ctx.fillStyle =
        row.relativeToPar < 0
          ? '#4ade80'
          : row.relativeToPar > 0
            ? '#fca5a5'
            : '#e2e8f0';
      ctx.fillText(
        row.relativeLabel,
        tableX + nameColW + holeCount * holeColW + totColW + parColW * 0.5,
        ry + rowH * 0.5
      );
    }

    // Waiting notice for non-host peers positioned cleanly ABOVE the button row
    if (showWaitingNotice) {
      ctx.fillStyle = '#cbd5e1';
      ctx.font = '20px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        m.phase === 'course_complete'
          ? '⏳ Waiting for host to start another round…'
          : '⏳ Waiting for host to advance to the next hole…',
        CANVAS_W * 0.5,
        CANVAS_H - 118
      );
    }

    // Interactive action buttons (point controller laser & pull trigger)
    const btnFontPx = this.buttons.length >= 5 ? 19 : this.buttons.length === 4 ? 21 : 24;
    for (const btn of this.buttons) {
      const hovered = this.hoveredButtonId === btn.id;
      drawRoundRect(ctx, btn.x, btn.y, btn.w, btn.h, 14);
      ctx.fillStyle = hovered
        ? btn.primary
          ? '#22c55e'
          : 'rgba(255, 255, 255, 0.22)'
        : btn.primary
          ? 'rgba(34, 197, 94, 0.34)'
          : 'rgba(255, 255, 255, 0.09)';
      ctx.fill();
      ctx.strokeStyle = hovered ? '#ffffff' : btn.accent;
      ctx.lineWidth = hovered ? 4 : 2.5;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = `bold ${btnFontPx}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
    }

    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    for (const ray of this.controllerRays) {
      ray.geometry.dispose();
      (ray.material as THREE.Material).dispose();
    }
    this.panelMesh.geometry.dispose();
    (this.panelMesh.material as THREE.Material).dispose();
    this.texture.dispose();
  }
}
