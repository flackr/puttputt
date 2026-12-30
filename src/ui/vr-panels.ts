import * as THREE from 'three';
import { MAX_PLAYERS_WITH_BOTS } from '../ai/bot-roster.ts';
import {
  BALL_COLOR_PRESETS,
  BALL_PATTERN_OPTIONS,
} from '../core/settings.ts';
import {
  drawBallDesignIcon2D,
  normalizeBallDesign,
} from '../scene/ball-decoration.ts';
import {
  findCatalogCourse,
  findCatalogCourseIndex,
  makeCourseSelectionKey,
  type AppStore,
  type AppUiState,
  type CourseCatalogItem,
} from './store.ts';

type BoardTabId = 'solo' | 'multiplayer' | 'room' | 'settings';

interface BoardButton {
  id: string;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  accent?: string;
  primary?: boolean;
  isTab?: boolean;
  isKey?: boolean;
  swatchColor?: string;
  selected?: boolean;
  disabled?: boolean;
  thumbnailUrl?: string;
  isCoursePreview?: boolean;
  badgeText?: string;
  onClick: () => void;
}

const CANVAS_W = 1280;
const CANVAS_H = 720;
const PANEL_W = 3.16;
const PANEL_H = 1.78;

function drawRoundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.arcTo(x + w, y, x + w, y + radius, radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.arcTo(x + w, y + h, x + w - radius, y + h, radius);
  ctx.lineTo(x + radius, y + h);
  ctx.arcTo(x, y + h, x, y + h - radius, radius);
  ctx.lineTo(x, y + radius);
  ctx.arcTo(x, y, x + radius, y, radius);
  ctx.closePath();
}

function truncateText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let end = text.length;
  while (end > 1 && ctx.measureText(`${text.slice(0, end)}…`).width > maxWidth) {
    end--;
  }
  return `${text.slice(0, Math.max(1, end))}…`;
}

function drawWrappedText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxLines: number
): void {
  const words = text.trim().split(/\s+/);
  let line = '';
  let lineIdx = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (lineIdx >= maxLines - 1) {
        const rest = line ? `${line} ${word}` : word;
        ctx.fillText(truncateText(ctx, rest, maxWidth), x, y + lineIdx * lineHeight);
        return;
      }
      if (line) {
        ctx.fillText(line, x, y + lineIdx * lineHeight);
        lineIdx++;
      }
      line = word;
    }
  }
  if (line && lineIdx < maxLines) {
    ctx.fillText(truncateText(ctx, line, maxWidth), x, y + lineIdx * lineHeight);
  }
}

function formatCourseCategory(category: CourseCatalogItem['category']): string {
  switch (category) {
    case 'official':
      return 'Official';
    case 'featured':
      return 'Featured';
    case 'custom':
      return 'Custom';
  }
}

function getPlayableCourses(state: AppUiState): CourseCatalogItem[] {
  const playable = state.courses.filter((c) => c.id !== 'clubhouse-island');
  return playable.length > 0 ? playable : state.courses;
}

/**
 * World-space 3D interactive Clubhouse Board mounted on the signboard in the
 * 3D Clubhouse. Binds directly to the shared `AppStore` and adapts cleanly
 * between Solo Play, Multiplayer Lobby, Active Multiplayer Room, and Settings
 * views so there is zero redundant content on screen.
 */
export class ClubhouseVrBoard {
  readonly mesh: THREE.Mesh;
  private readonly store: AppStore;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly raycaster = new THREE.Raycaster();
  private readonly scratchMat = new THREE.Matrix4();
  private readonly scratchOrigin = new THREE.Vector3();
  private readonly scratchDir = new THREE.Vector3();
  private readonly scratchNdc = new THREE.Vector2();
  private readonly controllerRays: THREE.Line[] = [];
  private xrInteractionSuppressed = false;
  private readonly unsubscribe: () => void;

  private buttons: BoardButton[] = [];
  private hoveredButtonId: string | null = null;
  private wasInXr = false;
  private wasInRoom = false;
  private boardTab: BoardTabId = 'solo';
  private enteringRoomCode = false;
  private roomCodeDraft = '';
  private lastDrawSignature = '';
  private readonly imageCache = new Map<
    string,
    { img: HTMLImageElement; status: 'loading' | 'loaded' | 'error' }
  >();
  private imageLoadVersion = 0;

  isHovered(): boolean {
    return this.mesh.visible && this.hoveredButtonId !== null;
  }

  constructor(
    store: AppStore,
    position: THREE.Vector3,
    quaternion: THREE.Quaternion
  ) {
    this.store = store;
    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for VR Clubhouse Board');
    }
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.anisotropy = 1;

    const geo = new THREE.PlaneGeometry(PANEL_W, PANEL_H);
    const mat = new THREE.MeshBasicMaterial({
      map: this.texture,
      toneMapped: false,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.position.copy(position);
    this.mesh.quaternion.copy(quaternion);
    this.mesh.name = 'vr-clubhouse-board';

    this.unsubscribe = this.store.subscribe((state) => {
      this.syncTabForRoomState(state);
      this.redraw(state);
    });
  }

  private syncTabForRoomState(state: AppUiState): void {
    const inRoom = Boolean(state.activeRoom);
    if (inRoom && !this.wasInRoom) {
      this.boardTab = 'room';
      this.enteringRoomCode = false;
      this.roomCodeDraft = '';
    } else if (!inRoom && this.wasInRoom) {
      if (this.boardTab === 'room') {
        this.boardTab = state.authUser ? 'multiplayer' : 'solo';
      }
    } else if (inRoom && (this.boardTab === 'solo' || this.boardTab === 'multiplayer')) {
      this.boardTab = 'room';
      this.enteringRoomCode = false;
    } else if (!inRoom && this.boardTab === 'room') {
      this.boardTab = 'solo';
    }
    this.wasInRoom = inRoom;
  }

  private setBoardTab(tab: BoardTabId): void {
    if (this.boardTab === tab && !this.enteringRoomCode) return;
    this.boardTab = tab;
    this.enteringRoomCode = false;
    this.hoveredButtonId = null;
    this.redraw(this.store.getState());
  }

  private setEnteringRoomCode(active: boolean): void {
    if (this.enteringRoomCode === active) return;
    this.enteringRoomCode = active;
    this.hoveredButtonId = null;
    this.redraw(this.store.getState());
  }

  private appendRoomCodeChar(ch: string): void {
    if (this.roomCodeDraft.length >= 16) return;
    this.roomCodeDraft += ch;
    this.redraw(this.store.getState());
  }

  private backspaceRoomCode(): void {
    if (this.roomCodeDraft.length === 0) return;
    this.roomCodeDraft = this.roomCodeDraft.slice(0, -1);
    this.redraw(this.store.getState());
  }

  private clearRoomCode(): void {
    if (this.roomCodeDraft.length === 0) return;
    this.roomCodeDraft = '';
    this.redraw(this.store.getState());
  }

  /**
   * Attaches subtle laser pointer rays to WebXR controllers 0 & 1 and listens
   * for trigger `select` events to click buttons on the 3D board.
   */
  attachXrControllers(renderer: THREE.WebGLRenderer, xrRig: THREE.Group): void {
    for (let i = 0; i < 2; i++) {
      const controller = renderer.xr.getController(i);
      const rayGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0, 0, -5),
      ]);
      const rayMat = new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.75,
        depthTest: true,
        depthWrite: false,
      });
      const rayLine = new THREE.Line(rayGeo, rayMat);
      rayLine.visible = false;
      rayLine.renderOrder = 46;
      controller.add(rayLine);
      xrRig.add(controller);
      this.controllerRays.push(rayLine);

      controller.addEventListener('selectstart', () => {
        if (!this.mesh.visible || this.xrInteractionSuppressed) return;
        const hit = this.raycastController(controller);
        if (hit && !hit.disabled) {
          hit.onClick();
        }
      });
    }
  }

  private hitTestRay(): BoardButton | null {
    const hits = this.raycaster.intersectObject(this.mesh, false);
    if (hits.length === 0 || !hits[0].uv) return null;

    const uv = hits[0].uv;
    const cx = uv.x * CANVAS_W;
    const cy = (1 - uv.y) * CANVAS_H;

    for (const btn of this.buttons) {
      if (
        cx >= btn.x &&
        cx <= btn.x + btn.w &&
        cy >= btn.y &&
        cy <= btn.y + btn.h
      ) {
        return btn;
      }
    }
    return null;
  }

  private raycastController(controller: THREE.Object3D): BoardButton | null {
    if (!this.mesh.visible) return null;
    controller.getWorldPosition(this.scratchOrigin);
    this.scratchMat.extractRotation(controller.matrixWorld);
    this.scratchDir
      .set(0, 0, -1)
      .applyMatrix4(this.scratchMat)
      .normalize();

    this.raycaster.set(this.scratchOrigin, this.scratchDir);
    return this.hitTestRay();
  }

  private raycastScreen(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): BoardButton | null {
    if (!this.mesh.visible) return null;
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    return this.hitTestRay();
  }

  private setHoveredButtonId(nextHover: string | null): void {
    if (nextHover !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHover;
      this.redraw(this.store.getState());
    }
  }

  updateDesktopPointer(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): boolean {
    const hit = this.raycastScreen(ndcX, ndcY, camera);
    const nextHover = hit && !hit.disabled ? hit.id : null;
    this.setHoveredButtonId(nextHover);
    return nextHover !== null;
  }

  clearDesktopHover(): void {
    this.setHoveredButtonId(null);
  }

  handleDesktopClick(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): boolean {
    const hit = this.raycastScreen(ndcX, ndcY, camera);
    if (!hit || hit.disabled) return false;
    hit.onClick();
    return true;
  }

  updateXrPointer(
    renderer: THREE.WebGLRenderer,
    suppressInteraction = false,
    showPointerRays = this.mesh.visible
  ): void {
    const inXr = renderer.xr.isPresenting;
    this.xrInteractionSuppressed = suppressInteraction;
    const raysVisible = inXr && showPointerRays;
    for (let i = 0; i < this.controllerRays.length; i++) {
      this.controllerRays[i].visible = raysVisible;
    }

    if (!inXr) {
      if (this.wasInXr) {
        this.wasInXr = false;
        this.setHoveredButtonId(null);
      }
      return;
    }

    this.wasInXr = true;
    if (suppressInteraction) {
      this.setHoveredButtonId(null);
      return;
    }
    let nextHover: string | null = null;
    if (this.mesh.visible) {
      for (let i = 0; i < this.controllerRays.length; i++) {
        const controller = renderer.xr.getController(i);
        const hit = this.raycastController(controller);
        if (hit && !hit.disabled) {
          nextHover = hit.id;
        }
      }
    }

    this.setHoveredButtonId(nextHover);
  }

  private buildButtons(state: AppUiState): BoardButton[] {
    const handlers = this.store.getHandlers();
    const list: BoardButton[] = [];
    const courses = getPlayableCourses(state);
    const inRoom = Boolean(state.activeRoom);

    // --- HEADER NAVIGATION TABS & XR BUTTON ---
    const hasXrBtn = state.inXr || state.xrSupported;
    const rightEdge = hasXrBtn ? 1054 : 1238;

    if (inRoom) {
      const tabW = 176;
      const gap = 12;
      const startX = rightEdge - (tabW * 2 + gap);
      list.push(
        {
          id: 'tab-room',
          label: 'Room',
          x: startX,
          y: 34,
          w: tabW,
          h: 58,
          isTab: true,
          selected: this.boardTab === 'room',
          accent: '#22c55e',
          onClick: () => this.setBoardTab('room'),
        },
        {
          id: 'tab-settings',
          label: 'Settings',
          x: startX + tabW + gap,
          y: 34,
          w: tabW,
          h: 58,
          isTab: true,
          selected: this.boardTab === 'settings',
          accent: '#38bdf8',
          onClick: () => this.setBoardTab('settings'),
        }
      );
    } else {
      const tabs: Array<{ id: BoardTabId; label: string; w: number; accent: string }> = [
        { id: 'solo', label: 'Solo', w: 140, accent: '#22c55e' },
        { id: 'multiplayer', label: 'Multiplayer', w: 196, accent: '#6366f1' },
        { id: 'settings', label: 'Settings', w: 158, accent: '#38bdf8' },
      ];
      const gap = 10;
      const totalW = tabs.reduce((s, t) => s + t.w, 0) + gap * (tabs.length - 1);
      let cursorX = rightEdge - totalW;
      for (const t of tabs) {
        list.push({
          id: `tab-${t.id}`,
          label: t.label,
          x: cursorX,
          y: 34,
          w: t.w,
          h: 58,
          isTab: true,
          selected: this.boardTab === t.id,
          accent: t.accent,
          onClick: () => this.setBoardTab(t.id),
        });
        cursorX += t.w + gap;
      }
    }

    if (state.inXr) {
      list.push({
        id: 'btn-exit-vr',
        label: 'Exit VR',
        x: 1070,
        y: 34,
        w: 168,
        h: 58,
        accent: '#ef4444',
        onClick: () => void handlers.toggleXr?.(),
      });
    } else if (state.xrSupported) {
      list.push({
        id: 'btn-enter-vr',
        label: 'Enter VR',
        x: 1070,
        y: 34,
        w: 168,
        h: 58,
        accent: '#06b6d4',
        onClick: () => void handlers.toggleXr?.(),
      });
    }

    // --- ACTIVE VIEW CONTENT ---
    if (this.boardTab === 'solo' && !inRoom) {
      const soloIdx = Math.max(
        0,
        findCatalogCourseIndex(courses, state.selectedSoloCourseId)
      );
      const soloCourse = courses[soloIdx] ?? state.courses[0];

      // Left hero: huge 16:10 course screenshot carousel + Start Solo
      list.push(
        {
          id: 'btn-solo-prev',
          label: '◀',
          x: 44,
          y: 154,
          w: 64,
          h: 350,
          accent: '#38bdf8',
          disabled: courses.length <= 1,
          onClick: () => {
            const prev = courses[(soloIdx - 1 + courses.length) % courses.length];
            if (prev) this.store.setSelectedSoloCourse(prev.key);
          },
        },
        {
          id: 'btn-solo-course-info',
          label: soloCourse.name,
          sublabel: `${soloCourse.holeCount} hole${soloCourse.holeCount === 1 ? '' : 's'} • ${formatCourseCategory(soloCourse.category)}`,
          badgeText: formatCourseCategory(soloCourse.category),
          x: 118,
          y: 154,
          w: 560,
          h: 350,
          accent: '#22c55e',
          thumbnailUrl: soloCourse.thumbnailUrl,
          isCoursePreview: true,
          onClick: () => handlers.startSoloCourse?.(soloCourse.key),
        },
        {
          id: 'btn-solo-next',
          label: '▶',
          x: 688,
          y: 154,
          w: 64,
          h: 350,
          accent: '#38bdf8',
          disabled: courses.length <= 1,
          onClick: () => {
            const next = courses[(soloIdx + 1) % courses.length];
            if (next) this.store.setSelectedSoloCourse(next.key);
          },
        },
        {
          id: 'btn-solo-start',
          label: `▶ Start Solo: ${soloCourse.name}`,
          sublabel:
            state.soloBots.length > 0
              ? `Offline with ${state.soloBots.length} AI bot(s): ${state.soloBots.map((b) => b.alias).join(', ')}`
              : 'Play full course offline or add AI bots',
          x: 44,
          y: 522,
          w: 708,
          h: 96,
          accent: '#22c55e',
          primary: true,
          onClick: () => handlers.startSoloCourse?.(soloCourse.key),
        },
        // Right side: quick clubhouse actions + AI bot buttons + tutorial + ball color
        {
          id: 'btn-solo-bot-green',
          label: '+Green',
          sublabel: 'Bot',
          x: 786,
          y: 320,
          w: 106,
          h: 86,
          accent: '#4ade80',
          disabled: state.soloBots.length + 1 >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => void handlers.addBot?.('beginner'),
        },
        {
          id: 'btn-solo-bot-par',
          label: '+Par',
          sublabel: 'Bot',
          x: 901,
          y: 320,
          w: 106,
          h: 86,
          accent: '#38bdf8',
          disabled: state.soloBots.length + 1 >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => void handlers.addBot?.('average'),
        },
        {
          id: 'btn-solo-bot-pro',
          label: '+Pro',
          sublabel: 'Bot',
          x: 1016,
          y: 320,
          w: 106,
          h: 86,
          accent: '#facc15',
          disabled: state.soloBots.length + 1 >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => void handlers.addBot?.('pro'),
        },
        {
          id: 'btn-solo-bot-rem',
          label: state.soloBots.length > 0 ? '-Bot' : 'Reset',
          sublabel:
            state.soloBots.length > 0
              ? `${state.soloBots.length} active`
              : 'Tee ball',
          x: 1131,
          y: 320,
          w: 107,
          h: 86,
          accent: state.soloBots.length > 0 ? '#ef4444' : '#38bdf8',
          onClick: () => {
            if (state.soloBots.length > 0) {
              const last = state.soloBots[state.soloBots.length - 1];
              if (last) void handlers.removeBot?.(last.id);
            } else {
              handlers.resetBallToTee?.();
            }
          },
        },
        {
          id: 'btn-tutorial',
          label:
            state.tutorial.completed || state.tutorial.skipped
              ? '🎓 Replay Tutorial'
              : state.inXr
                ? '🎓 Start VR Tutorial'
                : '🎓 Start Interactive Tutorial',
          sublabel: state.inXr
            ? 'Guided putting, snap-to-ball & VR menu tour'
            : 'Quick guided walkthrough of controls & modes',
          x: 786,
          y: 418,
          w: 452,
          h: 86,
          accent: '#38bdf8',
          primary: !state.tutorial.completed && !state.tutorial.skipped,
          onClick: () => this.store.restartTutorial(),
        }
      );

      const activeBallColor = state.settings.ballColor.toLowerCase();
      BALL_COLOR_PRESETS.forEach((preset, idx) => {
        list.push({
          id: `btn-ball-color-${idx}`,
          label: '',
          x: 802 + idx * 53,
          y: 560,
          w: 44,
          h: 44,
          swatchColor: preset.hex,
          selected: preset.hex.toLowerCase() === activeBallColor,
          onClick: () => handlers.updateSettings?.({ ballColor: preset.hex }),
        });
      });
      const curPatIdx = Math.max(
        0,
        BALL_PATTERN_OPTIONS.findIndex(
          (o) => o.id === state.settings.ballPattern
        )
      );
      const curPatOpt = BALL_PATTERN_OPTIONS[curPatIdx];
      list.push({
        id: 'btn-home-spectate',
        label: state.spectating ? '👀 Spectating' : '👀 Spectate',
        x: 940,
        y: 520,
        w: 146,
        h: 32,
        isTab: true,
        selected: state.spectating,
        accent: '#38bdf8',
        onClick: () => handlers.setSpectating?.(!state.spectating),
      });
      list.push({
        id: 'btn-ball-pattern-cycle',
        label: curPatOpt.shortLabel,
        x: 1094,
        y: 520,
        w: 126,
        h: 32,
        isTab: true,
        selected: state.settings.ballPattern !== 'solid',
        accent: '#38bdf8',
        onClick: () => {
          const next =
            BALL_PATTERN_OPTIONS[(curPatIdx + 1) % BALL_PATTERN_OPTIONS.length];
          handlers.updateSettings?.({ ballPattern: next.id });
        },
      });
    } else if (this.boardTab === 'multiplayer' && !inRoom) {
      if (!state.authUser) {
        list.push({
          id: 'btn-signin',
          label: !state.lobbyAvailable
            ? 'Multiplayer Offline'
            : state.inXr
              ? 'Exit VR to Sign In'
              : 'Sign In to Lobby',
          sublabel: !state.lobbyAvailable
            ? 'Check your internet connection and reload'
            : state.inXr
              ? 'Exits VR so you can sign in via browser popup'
              : 'Create & join rooms, share custom courses, and use 3D spatial voice',
          x: 240,
          y: 356,
          w: 800,
          h: 118,
          accent: '#6366f1',
          primary: state.lobbyAvailable,
          disabled: !state.lobbyAvailable,
          onClick: () => {
            if (!state.lobbyAvailable) return;
            void handlers.signIn?.();
          },
        });
      } else if (this.enteringRoomCode) {
        const hasCode = this.roomCodeDraft.trim().length > 0;
        list.push(
          {
            id: 'btn-code-back',
            label: '← Back',
            x: 44,
            y: 148,
            w: 152,
            h: 80,
            isKey: true,
            accent: '#38bdf8',
            onClick: () => this.setEnteringRoomCode(false),
          },
          {
            id: 'btn-code-bksp',
            label: '⌫',
            x: 848,
            y: 148,
            w: 108,
            h: 80,
            isKey: true,
            accent: '#f59e0b',
            disabled: !hasCode,
            onClick: () => this.backspaceRoomCode(),
          },
          {
            id: 'btn-code-clear',
            label: 'Clear',
            x: 968,
            y: 148,
            w: 118,
            h: 80,
            isKey: true,
            accent: '#ef4444',
            disabled: !hasCode,
            onClick: () => this.clearRoomCode(),
          },
          {
            id: 'btn-code-join',
            label: 'Join',
            x: 1098,
            y: 148,
            w: 140,
            h: 80,
            isKey: true,
            primary: hasCode,
            accent: hasCode ? '#22c55e' : '#475569',
            disabled: !hasCode,
            onClick: () => {
              const code = this.roomCodeDraft.trim().toUpperCase();
              if (code) void handlers.joinRoom?.({ code });
            },
          }
        );

        const rows = [
          '1234567890',
          'QWERTYUIOP',
          'ASDFGHJKL',
          'ZXCVBNM',
        ];
        const keyW = 110;
        const keyH = 82;
        const gapX = 10;
        const gapY = 12;
        rows.forEach((chars, rowIdx) => {
          const rowW = chars.length * keyW + (chars.length - 1) * gapX;
          const startX = Math.round((CANVAS_W - rowW) * 0.5);
          const y = 248 + rowIdx * (keyH + gapY);
          for (let i = 0; i < chars.length; i++) {
            const ch = chars[i];
            list.push({
              id: `btn-key-${ch}`,
              label: ch,
              x: startX + i * (keyW + gapX),
              y,
              w: keyW,
              h: keyH,
              isKey: true,
              accent: '#38bdf8',
              onClick: () => this.appendRoomCodeChar(ch),
            });
          }
        });
      } else {
        list.push(
          {
            id: 'btn-create-room',
            label: '+ Public Room',
            sublabel: `Host as ${state.authUser.alias}`,
            x: 44,
            y: 150,
            w: 320,
            h: 88,
            accent: '#6366f1',
            primary: true,
            onClick: () =>
              void handlers.createRoom?.({
                name: `${state.authUser?.alias ?? 'Player'}'s Green`,
                visibility: 'public',
                mode: 'simultaneous',
                ballCollisions: false,
              }),
          },
          {
            id: 'btn-create-private-room',
            label: '🔒 Private Room',
            sublabel: 'Invite-only code',
            x: 378,
            y: 150,
            w: 300,
            h: 88,
            accent: '#a855f7',
            onClick: () =>
              void handlers.createRoom?.({
                name: `${state.authUser?.alias ?? 'Player'}'s Green`,
                visibility: 'private',
                mode: 'simultaneous',
                ballCollisions: false,
              }),
          },
          {
            id: 'btn-open-code-keypad',
            label: '# Join by Code',
            sublabel: 'Enter room code',
            x: 692,
            y: 150,
            w: 296,
            h: 88,
            accent: '#10b981',
            onClick: () => this.setEnteringRoomCode(true),
          },
          {
            id: 'btn-refresh-rooms',
            label: state.roomsLoading ? 'Loading…' : '↻ Refresh',
            sublabel: 'Open lobbies',
            x: 1002,
            y: 150,
            w: 236,
            h: 88,
            accent: '#38bdf8',
            onClick: () => void handlers.refreshRooms?.(),
          }
        );

        // Up to 6 open rooms in a spacious 2×3 grid
        const visibleRooms = state.rooms.slice(0, 6);
        visibleRooms.forEach((rm, idx) => {
          const col = idx % 2;
          const row = Math.floor(idx / 2);
          list.push({
            id: `btn-join-${rm.id}`,
            label: `Join: ${rm.name}`,
            sublabel: `${rm.description || rm.visibility} • Code: ${rm.code ?? '—'}`,
            x: 44 + col * 608,
            y: 298 + row * 112,
            w: 586,
            h: 96,
            accent: '#10b981',
            onClick: () => void handlers.joinRoom?.({ roomId: rm.id }),
          });
        });
      }
    } else if (this.boardTab === 'room' && state.activeRoom) {
      const room = state.activeRoom;
      const canHost = room.isHost;
      const roomCourseKey = room.course
        ? makeCourseSelectionKey(room.course.source, room.course.courseId)
        : (courses[0]?.key ?? '');
      const rIdx = Math.max(0, findCatalogCourseIndex(courses, roomCourseKey));
      const matchedRoomCourse = findCatalogCourse(courses, roomCourseKey);
      const roomCourse = matchedRoomCourse ?? courses[rIdx] ?? courses[0];
      const roomCourseName = room.course?.courseName ?? roomCourse.name;
      const roomHoleCount = room.course?.holeCount ?? roomCourse.holeCount;
      const roomCategoryLabel = matchedRoomCourse
        ? formatCourseCategory(matchedRoomCourse.category)
        : 'Shared';

      // Left hero: huge 16:10 room course screenshot carousel + Start Round
      list.push(
        {
          id: 'btn-room-course-prev',
          label: '◀',
          x: 44,
          y: 154,
          w: 64,
          h: 350,
          accent: canHost ? '#38bdf8' : '#475569',
          disabled: !canHost || courses.length <= 1,
          onClick: () => {
            if (!canHost) return;
            const prev = courses[(rIdx - 1 + courses.length) % courses.length];
            if (prev) void handlers.selectRoomCourse?.(prev.key);
          },
        },
        {
          id: 'btn-room-course-name',
          label: roomCourseName,
          sublabel: `${roomHoleCount} hole${roomHoleCount === 1 ? '' : 's'} • ${roomCategoryLabel}${canHost ? '' : ' • Host selects'}`,
          badgeText: roomCategoryLabel,
          x: 118,
          y: 154,
          w: 560,
          h: 350,
          accent: canHost ? '#38bdf8' : '#475569',
          thumbnailUrl: matchedRoomCourse?.thumbnailUrl,
          isCoursePreview: true,
          disabled: !canHost,
          onClick: () => {
            if (!canHost) return;
            const next = courses[(rIdx + 1) % courses.length];
            if (next) void handlers.selectRoomCourse?.(next.key);
          },
        },
        {
          id: 'btn-room-course-next',
          label: '▶',
          x: 688,
          y: 154,
          w: 64,
          h: 350,
          accent: canHost ? '#38bdf8' : '#475569',
          disabled: !canHost || courses.length <= 1,
          onClick: () => {
            if (!canHost) return;
            const next = courses[(rIdx + 1) % courses.length];
            if (next) void handlers.selectRoomCourse?.(next.key);
          },
        },
        {
          id: 'btn-start-room',
          label: canHost
            ? `▶ Start Round: ${roomCourseName}`
            : `⏳ Waiting for Host (${roomCourseName})`,
          sublabel: canHost
            ? `Launch match for all ${room.players.length} player(s)`
            : 'Only the room host can start the round',
          x: 44,
          y: 522,
          w: 708,
          h: 96,
          accent: canHost ? '#22c55e' : '#475569',
          primary: canHost,
          disabled: !canHost,
          onClick: () => {
            if (canHost) void handlers.startRoomMatch?.();
          },
        },
        // Right panel: Room rules, voice, and leave
        {
          id: 'btn-room-mode',
          label:
            room.config.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous',
          sublabel: canHost ? 'Mode' : 'Host',
          x: 786,
          y: 304,
          w: 144,
          h: 94,
          accent: canHost ? '#6366f1' : '#475569',
          disabled: !canHost,
          onClick: () => {
            if (!canHost) return;
            void handlers.updateRoomConfig?.({
              mode:
                room.config.mode === 'turn_based'
                  ? 'simultaneous'
                  : 'turn_based',
            });
          },
        },
        {
          id: 'btn-room-scoring',
          label:
            room.config.scoringMode === 'ranked' ? 'Ranked' : 'Strokes',
          sublabel:
            room.config.scoringMode === 'ranked' ? '1, 1, 3…' : 'Putts',
          x: 940,
          y: 304,
          w: 144,
          h: 94,
          accent: canHost
            ? room.config.scoringMode === 'ranked'
              ? '#eab308'
              : '#38bdf8'
            : '#475569',
          disabled: !canHost,
          onClick: () => {
            if (!canHost) return;
            void handlers.updateRoomConfig?.({
              scoringMode:
                room.config.scoringMode === 'ranked' ? 'strokes' : 'ranked',
            });
          },
        },
        {
          id: 'btn-room-coll',
          label: room.config.ballCollisions ? 'Bump: On' : 'Bump: Off',
          sublabel: canHost ? 'Collisions' : 'Host',
          x: 1094,
          y: 304,
          w: 144,
          h: 94,
          accent: canHost && room.config.ballCollisions ? '#f59e0b' : '#475569',
          disabled: !canHost,
          onClick: () => {
            if (!canHost) return;
            void handlers.updateRoomConfig?.({
              ballCollisions: !room.config.ballCollisions,
            });
          },
        },
        {
          id: 'btn-voice',
          label: state.voice.connected
            ? state.voice.receiveOnly
              ? 'Listen-Only'
              : state.voice.muted
                ? 'Unmute Mic'
                : 'Mute Mic'
            : 'Join Voice',
          sublabel: state.voice.connected
            ? `${state.voice.participants.length + 1} in voice`
            : 'Spatial audio',
          x: 786,
          y: 414,
          w: 218,
          h: 92,
          accent: state.voice.connected ? '#10b981' : '#0ea5e9',
          onClick: () => {
            if (state.voice.connected) {
              handlers.toggleVoiceMute?.();
            } else {
              void handlers.connectVoice?.(false);
            }
          },
        },
        {
          id: 'btn-room-bot-green',
          label: '+Green',
          x: 1014,
          y: 414,
          w: 108,
          h: 42,
          accent: canHost ? '#4ade80' : '#475569',
          disabled: !canHost || room.players.length >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => {
            if (canHost) void handlers.addBot?.('beginner');
          },
        },
        {
          id: 'btn-room-bot-par',
          label: '+Par',
          x: 1130,
          y: 414,
          w: 108,
          h: 42,
          accent: canHost ? '#38bdf8' : '#475569',
          disabled: !canHost || room.players.length >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => {
            if (canHost) void handlers.addBot?.('average');
          },
        },
        {
          id: 'btn-room-bot-pro',
          label: '+Pro',
          x: 1014,
          y: 464,
          w: 108,
          h: 42,
          accent: canHost ? '#facc15' : '#475569',
          disabled: !canHost || room.players.length >= MAX_PLAYERS_WITH_BOTS,
          onClick: () => {
            if (canHost) void handlers.addBot?.('pro');
          },
        },
        {
          id: 'btn-room-bot-rem',
          label: '-Bot',
          x: 1130,
          y: 464,
          w: 108,
          h: 42,
          accent: canHost ? '#ef4444' : '#475569',
          disabled: !canHost || !room.players.some((p) => p.isBot),
          onClick: () => {
            if (!canHost) return;
            const bots = room.players.filter((p) => p.isBot);
            const last = bots[bots.length - 1];
            if (last) void handlers.removeBot?.(last.clientId);
          },
        },
        {
          id: 'btn-reset-tee',
          label: 'Reset Ball',
          sublabel: 'Clubhouse tee',
          x: 786,
          y: 522,
          w: 218,
          h: 96,
          accent: '#38bdf8',
          onClick: () => handlers.resetBallToTee?.(),
        },
        {
          id: 'btn-leave-room',
          label: 'Leave Room',
          sublabel: `Code: ${room.code ?? '—'}`,
          x: 1020,
          y: 522,
          w: 218,
          h: 96,
          accent: '#ef4444',
          onClick: () => void handlers.leaveRoom?.(),
        }
      );
    } else {
      // Settings view (VR comfort, controls, audio, ball color & clubhouse tools)
      list.push(
        {
          id: 'btn-locomotion',
          label:
            state.settings.locomotionMode === 'smooth_walk'
              ? 'Move: Smooth Walk'
              : 'Move: Teleport Arc',
          sublabel: 'Left thumbstick VR locomotion',
          x: 44,
          y: 156,
          w: 584,
          h: 92,
          accent: '#a855f7',
          onClick: () =>
            handlers.updateSettings?.({
              locomotionMode:
                state.settings.locomotionMode === 'smooth_walk'
                  ? 'teleport'
                  : 'smooth_walk',
            }),
        },
        {
          id: 'btn-turn',
          label:
            state.settings.turnMode === 'snap'
              ? 'Turn: Snap'
              : state.settings.turnMode === 'smooth'
                ? 'Turn: Smooth'
                : 'Turn: Off (Strafe)',
          sublabel:
            state.settings.turnMode === 'off'
              ? 'Stick sides walk sideways'
              : 'Right thumbstick turning mode',
          x: 652,
          y: 156,
          w: 586,
          h: 92,
          accent: '#f59e0b',
          onClick: () =>
            handlers.updateSettings?.({
              turnMode:
                state.settings.turnMode === 'snap'
                  ? 'smooth'
                  : state.settings.turnMode === 'smooth'
                    ? 'off'
                    : 'snap',
            }),
        },
        {
          id: 'btn-grip-putt',
          label: state.settings.gripToPutt
            ? 'VR Grip to Putt: ON'
            : 'VR Grip to Putt: OFF',
          sublabel: state.settings.gripToPutt
            ? 'Hold grip button while swinging to hit the ball'
            : 'Putter head always collides with the ball',
          x: 44,
          y: 262,
          w: 584,
          h: 92,
          accent: state.settings.gripToPutt ? '#22c55e' : '#06b6d4',
          onClick: () =>
            handlers.updateSettings?.({
              gripToPutt: !state.settings.gripToPutt,
            }),
        },
        {
          id: 'btn-spatial-voice-mode',
          label:
            state.settings.spatialVoiceMode === 'spatial'
              ? 'Voice Audio: 3D Spatial'
              : 'Voice Audio: Global',
          sublabel:
            state.settings.spatialVoiceMode === 'spatial'
              ? 'Voices attenuate and pan by 3D player position'
              : 'Hear all players equally regardless of distance',
          x: 652,
          y: 262,
          w: 586,
          h: 92,
          accent: '#0ea5e9',
          onClick: () =>
            handlers.updateSettings?.({
              spatialVoiceMode:
                state.settings.spatialVoiceMode === 'spatial'
                  ? 'global'
                  : 'spatial',
            }),
        },
        {
          id: 'btn-reset-tee',
          label: 'Reset Practice Ball',
          sublabel: 'Return ball to Clubhouse tee',
          x: 44,
          y: 566,
          w: 584,
          h: 76,
          accent: '#38bdf8',
          onClick: () => handlers.resetBallToTee?.(),
        },
        {
          id: 'btn-designer',
          label: 'Course Designer',
          sublabel: 'Build & edit custom courses (best in 2D)',
          x: 652,
          y: 566,
          w: 586,
          h: 76,
          accent: '#f59e0b',
          onClick: () => handlers.enterCourseDesigner?.(),
        }
      );

      // Pattern selector pills
      BALL_PATTERN_OPTIONS.forEach((opt, idx) => {
        list.push({
          id: `btn-ball-pattern-${opt.id}`,
          label: opt.shortLabel,
          x: 332 + idx * 144,
          y: 380,
          w: 134,
          h: 44,
          isTab: true,
          selected: state.settings.ballPattern === opt.id,
          accent: '#22c55e',
          onClick: () => handlers.updateSettings?.({ ballPattern: opt.id }),
        });
      });

      list.push({
        id: 'btn-settings-spectate',
        label: state.spectating ? '👀 Spectating' : '👀 Spectate',
        x: 1060,
        y: 380,
        w: 162,
        h: 44,
        isTab: true,
        selected: state.spectating,
        accent: '#38bdf8',
        onClick: () => handlers.setSpectating?.(!state.spectating),
      });

      const activeBallColor = state.settings.ballColor.toLowerCase();
      BALL_COLOR_PRESETS.forEach((preset, idx) => {
        list.push({
          id: `btn-ball-color-${idx}`,
          label: '',
          x: 332 + idx * 66,
          y: 438,
          w: 48,
          h: 48,
          swatchColor: preset.hex,
          selected: preset.hex.toLowerCase() === activeBallColor,
          onClick: () => handlers.updateSettings?.({ ballColor: preset.hex }),
        });
      });

      if (state.settings.ballPattern !== 'solid') {
        const activeSecondary = state.settings.ballSecondaryColor.toLowerCase();
        BALL_COLOR_PRESETS.forEach((preset, idx) => {
          list.push({
            id: `btn-ball-secondary-${idx}`,
            label: '',
            x: 332 + idx * 66,
            y: 496,
            w: 48,
            h: 48,
            swatchColor: preset.hex,
            selected: preset.hex.toLowerCase() === activeSecondary,
            onClick: () =>
              handlers.updateSettings?.({ ballSecondaryColor: preset.hex }),
          });
        });
      }
    }

    return list;
  }

  private getCourseImage(url?: string): HTMLImageElement | null {
    if (!url || typeof Image === 'undefined') return null;
    const cached = this.imageCache.get(url);
    if (cached) {
      return cached.status === 'loaded' ? cached.img : null;
    }
    const img = new Image();
    const entry: {
      img: HTMLImageElement;
      status: 'loading' | 'loaded' | 'error';
    } = { img, status: 'loading' };
    this.imageCache.set(url, entry);
    img.onload = () => {
      entry.status = 'loaded';
      this.imageLoadVersion++;
      this.redraw(this.store.getState());
    };
    img.onerror = () => {
      entry.status = 'error';
    };
    img.src = url;
    return null;
  }

  private computeDrawSignature(state: AppUiState): string {
    const r = state.activeRoom;
    const soloThumb =
      findCatalogCourse(state.courses, state.selectedSoloCourseId)
        ?.thumbnailUrl ?? '';
    const roomCourseKey = r?.course
      ? makeCourseSelectionKey(r.course.source, r.course.courseId)
      : '';
    const roomThumb =
      (roomCourseKey
        ? findCatalogCourse(state.courses, roomCourseKey)?.thumbnailUrl
        : undefined) ?? '';
    return [
      this.boardTab,
      this.enteringRoomCode ? '1' : '0',
      this.roomCodeDraft,
      state.inXr ? '1' : '0',
      state.xrSupported ? '1' : '0',
      state.lobbyAvailable ? '1' : '0',
      state.authUser?.alias ?? '',
      state.selectedSoloCourseId,
      soloThumb.slice(0, 64),
      soloThumb.length,
      state.courses.length,
      state.rooms.map((rm) => rm.id).join(','),
      state.roomsLoading ? '1' : '0',
      state.settings.gripToPutt ? '1' : '0',
      state.settings.locomotionMode,
      state.settings.turnMode,
      state.settings.ballColor,
      state.settings.ballPattern,
      state.settings.ballSecondaryColor,
      state.spectating ? '1' : '0',
      r?.name ?? '',
      r?.code ?? '',
      r?.isHost ? '1' : '0',
      r?.players
        .map(
          (p) =>
            `${p.clientId}:${p.alias}:${p.spectator ? '1' : '0'}:${p.ballColor}:${p.ballPattern ?? 'solid'}:${p.ballSecondaryColor ?? ''}`
        )
        .join(',') ?? '',
      r?.config.hostClientId ?? '',
      r?.course?.source ?? '',
      r?.course?.courseId ?? '',
      r?.course?.courseName ?? '',
      roomThumb.slice(0, 64),
      roomThumb.length,
      r?.config.mode ?? '',
      r?.config.scoringMode ?? '',
      r?.config.ballCollisions ? '1' : '0',
      state.voice.connected ? '1' : '0',
      state.voice.receiveOnly ? '1' : '0',
      state.voice.muted ? '1' : '0',
      state.settings.spatialVoiceMode,
      state.voice.participants.length,
      state.voice.lastError ?? '',
      state.statusBanner?.kind ?? '',
      state.statusBanner?.text ?? '',
      state.tutorial.completed ? '1' : '0',
      state.tutorial.skipped ? '1' : '0',
      this.hoveredButtonId ?? '',
      this.imageLoadVersion,
    ].join('|');
  }

  private redraw(state: AppUiState): void {
    const sig = this.computeDrawSignature(state);
    if (sig === this.lastDrawSignature) {
      return;
    }
    this.lastDrawSignature = sig;

    const ctx = this.ctx;
    this.buttons = this.buildButtons(state);
    const courses = getPlayableCourses(state);

    // Rich dark clubhouse slate backdrop
    const grad = ctx.createLinearGradient(0, 0, 0, CANVAS_H);
    grad.addColorStop(0, '#102821');
    grad.addColorStop(1, '#091814');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // Outer frame border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 4;
    ctx.strokeRect(12, 12, CANVAS_W - 24, CANVAS_H - 24);

    // Header Title & Subtitle
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 42px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('PUTTPUTT CLUBHOUSE', 42, 26);

    ctx.fillStyle = '#94d3b8';
    ctx.font = '21px system-ui, -apple-system, sans-serif';
    const subtitle = state.activeRoom
      ? `Room: ${state.activeRoom.name} • Code: ${state.activeRoom.code ?? '—'} • ${state.activeRoom.players.length} Player(s)`
      : state.authUser
        ? `Signed in as ${state.authUser.alias} • ${state.inXr ? 'Point & pull trigger' : 'Click any button'}`
        : `Solo & Multiplayer Mini-Golf • ${state.inXr ? 'Point & pull trigger' : 'Click any button'}`;
    ctx.fillText(truncateText(ctx, subtitle, 540), 44, 78);

    // Divider
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(42, 118, CANVAS_W - 84, 2);

    // --- VIEW-SPECIFIC STATIC CARDS & LABELS ---
    if (this.boardTab === 'solo' && !state.activeRoom) {
      const soloIdx = Math.max(
        0,
        findCatalogCourseIndex(courses, state.selectedSoloCourseId)
      );
      const soloCourse = courses[soloIdx] ?? state.courses[0];

      // Right-side course info panel
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      drawRoundRectPath(ctx, 786, 154, 452, 150, 14);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 18px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(
        `COURSE DETAILS • ${soloIdx + 1} / ${courses.length}`,
        806,
        170
      );

      ctx.fillStyle = '#e2e8f0';
      ctx.font = '20px system-ui, -apple-system, sans-serif';
      drawWrappedText(
        ctx,
        soloCourse.description || 'Play all holes in Solo mode.',
        806,
        202,
        412,
        26,
        3
      );

      // Ball color panel frame
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      drawRoundRectPath(ctx, 786, 522, 452, 96, 14);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#94d3b8';
      ctx.font = 'bold 17px system-ui, sans-serif';
      ctx.fillText('BALL DESIGN', 804, 534);
      drawBallDesignIcon2D(
        ctx,
        1066,
        536,
        15,
        normalizeBallDesign(state.settings)
      );
    } else if (this.boardTab === 'multiplayer' && !state.activeRoom) {
      if (!state.authUser) {
        ctx.fillStyle = 'rgba(99, 102, 241, 0.14)';
        drawRoundRectPath(ctx, 200, 174, 880, 156, 16);
        ctx.fill();
        ctx.strokeStyle = 'rgba(129, 140, 248, 0.35)';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 30px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(
          state.lobbyAvailable ? 'MULTIPLAYER LOBBY' : 'MULTIPLAYER OFFLINE',
          CANVAS_W * 0.5,
          200
        );

        ctx.fillStyle = '#cbd5e1';
        ctx.font = '22px system-ui, sans-serif';
        ctx.fillText(
          state.lobbyAvailable
            ? 'Sign in via Lobby to host or join rooms with friends and spatial voice.'
            : 'Lobby SDK is unavailable offline. Switch to Solo to play offline anytime.',
          CANVAS_W * 0.5,
          248
        );
        if (state.inXr && state.lobbyAvailable) {
          ctx.fillStyle = '#fde68a';
          ctx.font = '19px system-ui, sans-serif';
          ctx.fillText(
            'Browser sign-in & first-time mic permission require exiting VR briefly.',
            CANVAS_W * 0.5,
            286
          );
        }
      } else if (this.enteringRoomCode) {
        // High-contrast room code display box
        ctx.fillStyle = 'rgba(2, 12, 10, 0.78)';
        drawRoundRectPath(ctx, 210, 148, 624, 80, 14);
        ctx.fill();
        ctx.strokeStyle =
          this.roomCodeDraft.length > 0
            ? '#22c55e'
            : 'rgba(148, 163, 184, 0.45)';
        ctx.lineWidth = 3;
        ctx.stroke();

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        if (this.roomCodeDraft.length > 0) {
          ctx.fillStyle = '#f8fafc';
          ctx.font = 'bold 42px ui-monospace, SFMono-Regular, Menlo, monospace';
          const spaced = this.roomCodeDraft.split('').join(' ');
          ctx.fillText(truncateText(ctx, `${spaced} _`, 596), 210 + 312, 188);
        } else {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '26px system-ui, -apple-system, sans-serif';
          ctx.fillText('Enter Room Code…', 210 + 312, 188);
        }
      } else {
        ctx.fillStyle = '#7dd3fc';
        ctx.font = 'bold 21px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(`OPEN ROOMS (${state.rooms.length})`, 46, 262);

        if (state.rooms.length === 0) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
          drawRoundRectPath(ctx, 44, 304, 1194, 140, 14);
          ctx.fill();
          ctx.fillStyle = '#94a3b8';
          ctx.font = '24px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(
            state.roomsLoading
              ? 'Checking open Lobby rooms…'
              : 'No open rooms right now — create a public room above or tap Refresh!',
            CANVAS_W * 0.5,
            374
          );
        }
      }
    } else if (this.boardTab === 'room' && state.activeRoom) {
      const room = state.activeRoom;
      // Right-top Room Players & Code card
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      drawRoundRectPath(ctx, 786, 154, 452, 134, 14);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 18px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(
        `PLAYERS (${room.players.length}) • CODE: ${room.code ?? '—'}`,
        806,
        168
      );

      const shownPlayers = room.players.slice(0, 6);
      shownPlayers.forEach((p, idx) => {
        const col = idx % 2;
        const row = Math.floor(idx / 2);
        const px = 808 + col * 212;
        const py = 204 + row * 28;
        drawBallDesignIcon2D(ctx, px + 7, py + 9, 8, normalizeBallDesign(p));
        ctx.fillStyle = '#e2e8f0';
        ctx.font = '18px system-ui, sans-serif';
        const isHost = p.clientId === room.config.hostClientId;
        const label = `${isHost ? '👑 ' : p.isBot ? '🤖 ' : ''}${p.spectator ? '👀 ' : ''}${p.alias}${p.clientId === room.localClientId ? ' (You)' : ''}`;
        ctx.fillText(truncateText(ctx, label, 186), px + 22, py);
      });
    } else {
      // Settings view Ball Design container
      ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      drawRoundRectPath(ctx, 44, 368, 1194, 184, 14);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 2;
      ctx.stroke();

      drawBallDesignIcon2D(
        ctx,
        110,
        460,
        40,
        normalizeBallDesign(state.settings)
      );
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.4)';
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(110, 460, 40, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = '#94d3b8';
      ctx.font = 'bold 20px system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('PATTERN:', 180, 402);
      ctx.fillText(
        state.settings.ballPattern === 'solid' ? 'COLOR:' : 'BASE COLOR:',
        180,
        462
      );
      if (state.settings.ballPattern !== 'solid') {
        ctx.fillText('PATTERN CLR:', 180, 520);
      } else {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
        ctx.font = '18px system-ui, sans-serif';
        ctx.fillText(
          'Select Stripe, Half, Grad, or Spots above to choose a second color',
          332,
          520
        );
      }
    }

    // --- DRAW ALL INTERACTIVE BUTTONS ---
    for (const btn of this.buttons) {
      const hovered = !btn.disabled && this.hoveredButtonId === btn.id;

      if (btn.swatchColor) {
        const cx = btn.x + btn.w * 0.5;
        const cy = btn.y + btn.h * 0.5;
        const rad = btn.w * 0.42;
        ctx.beginPath();
        ctx.arc(cx, cy, rad, 0, Math.PI * 2);
        ctx.fillStyle = btn.swatchColor;
        ctx.fill();
        ctx.lineWidth = btn.selected ? 5 : hovered ? 4 : 2;
        ctx.strokeStyle =
          btn.selected || hovered ? '#ffffff' : 'rgba(255, 255, 255, 0.35)';
        ctx.stroke();
        continue;
      }

      if (btn.isCoursePreview) {
        const img = this.getCourseImage(btn.thumbnailUrl);
        ctx.save();
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 16);
        ctx.clip();

        if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const imgAspect = img.naturalWidth / img.naturalHeight;
          const boxAspect = btn.w / btn.h;
          let drawW = btn.w;
          let drawH = btn.h;
          let drawX = btn.x;
          let drawY = btn.y;
          if (imgAspect > boxAspect) {
            drawW = btn.h * imgAspect;
            drawX = btn.x - (drawW - btn.w) * 0.5;
          } else {
            drawH = btn.w / imgAspect;
            drawY = btn.y - (drawH - btn.h) * 0.5;
          }
          ctx.drawImage(img, drawX, drawY, drawW, drawH);
        } else {
          const fallbackGrad = ctx.createLinearGradient(
            btn.x,
            btn.y,
            btn.x + btn.w,
            btn.y + btn.h
          );
          fallbackGrad.addColorStop(0, '#164e3b');
          fallbackGrad.addColorStop(1, '#0f2938');
          ctx.fillStyle = fallbackGrad;
          ctx.fillRect(btn.x, btn.y, btn.w, btn.h);
          ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
          ctx.font = 'bold 64px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('⛳', btn.x + btn.w * 0.5, btn.y + btn.h * 0.44);
        }

        // Bottom dark scrim for high-contrast VR readability
        const scrim = ctx.createLinearGradient(
          0,
          btn.y + btn.h * 0.52,
          0,
          btn.y + btn.h
        );
        scrim.addColorStop(0, 'rgba(6, 20, 16, 0.0)');
        scrim.addColorStop(1, 'rgba(6, 20, 16, 0.92)');
        ctx.fillStyle = scrim;
        ctx.fillRect(btn.x, btn.y, btn.w, btn.h);

        if (hovered) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
          ctx.fillRect(btn.x, btn.y, btn.w, btn.h);
        }

        if (btn.badgeText) {
          ctx.font = 'bold 17px system-ui, sans-serif';
          const bw = ctx.measureText(btn.badgeText).width + 22;
          ctx.fillStyle = 'rgba(6, 20, 16, 0.82)';
          drawRoundRectPath(ctx, btn.x + 16, btn.y + 16, bw, 32, 999);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.fillStyle = '#bae6fd';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(btn.badgeText, btn.x + 27, btn.y + 32);
        }

        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 32px system-ui, -apple-system, sans-serif';
        ctx.fillText(
          truncateText(ctx, btn.label, btn.w - 36),
          btn.x + 18,
          btn.y + btn.h - 42
        );

        if (btn.sublabel) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = '20px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            truncateText(ctx, btn.sublabel, btn.w - 36),
            btn.x + 18,
            btn.y + btn.h - 14
          );
        }
        ctx.restore();

        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 16);
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 3;
        ctx.stroke();
        continue;
      }

      if (btn.isTab) {
        ctx.fillStyle = btn.selected
          ? 'rgba(34, 197, 94, 0.24)'
          : hovered
            ? 'rgba(255, 255, 255, 0.18)'
            : 'rgba(255, 255, 255, 0.07)';
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 12);
        ctx.fill();
        ctx.strokeStyle = btn.selected
          ? (btn.accent ?? '#22c55e')
          : hovered
            ? '#ffffff'
            : 'rgba(255, 255, 255, 0.22)';
        ctx.lineWidth = btn.selected ? 3.5 : 2;
        ctx.stroke();

        ctx.fillStyle = btn.selected ? '#ffffff' : '#cbd5e1';
        ctx.font = 'bold 24px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
        continue;
      }

      if (btn.isKey) {
        ctx.fillStyle = btn.disabled
          ? 'rgba(15, 23, 42, 0.35)'
          : hovered
            ? 'rgba(255, 255, 255, 0.24)'
            : btn.primary
              ? 'rgba(34, 197, 94, 0.28)'
              : 'rgba(255, 255, 255, 0.10)';
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
        ctx.fill();
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : btn.disabled
            ? 'rgba(148, 163, 184, 0.22)'
            : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 2.5;
        ctx.stroke();

        ctx.fillStyle = btn.disabled ? '#64748b' : '#f8fafc';
        ctx.font =
          btn.label.length <= 2
            ? 'bold 34px system-ui, -apple-system, sans-serif'
            : 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
        continue;
      }

      ctx.fillStyle = btn.disabled
        ? 'rgba(15, 23, 42, 0.35)'
        : hovered
          ? 'rgba(255, 255, 255, 0.22)'
          : btn.primary
            ? 'rgba(34, 197, 94, 0.24)'
            : 'rgba(255, 255, 255, 0.08)';
      drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
      ctx.fill();

      ctx.strokeStyle = hovered
        ? '#ffffff'
        : (btn.accent ?? 'rgba(255, 255, 255, 0.25)');
      ctx.lineWidth = hovered ? 4 : 2.5;
      ctx.stroke();

      const isIconOnly = btn.w <= 80;
      if (isIconOnly) {
        if (btn.isKey) {
        ctx.fillStyle = btn.disabled
          ? 'rgba(15, 23, 42, 0.35)'
          : hovered
            ? 'rgba(255, 255, 255, 0.24)'
            : btn.primary
              ? 'rgba(34, 197, 94, 0.28)'
              : 'rgba(255, 255, 255, 0.10)';
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
        ctx.fill();
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : btn.disabled
            ? 'rgba(148, 163, 184, 0.22)'
            : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 2.5;
        ctx.stroke();

        ctx.fillStyle = btn.disabled ? '#64748b' : '#f8fafc';
        ctx.font =
          btn.label.length <= 2
            ? 'bold 34px system-ui, -apple-system, sans-serif'
            : 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
        continue;
      }

      ctx.fillStyle = btn.disabled ? '#64748b' : '#f8fafc';
        ctx.font = 'bold 34px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
      } else if (btn.w <= 165) {
        // Compact centered rule tiles (Mode / Scoring / Collisions)
        ctx.textAlign = 'center';
        ctx.textBaseline = btn.sublabel ? 'top' : 'middle';
        if (btn.isKey) {
        ctx.fillStyle = btn.disabled
          ? 'rgba(15, 23, 42, 0.35)'
          : hovered
            ? 'rgba(255, 255, 255, 0.24)'
            : btn.primary
              ? 'rgba(34, 197, 94, 0.28)'
              : 'rgba(255, 255, 255, 0.10)';
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
        ctx.fill();
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : btn.disabled
            ? 'rgba(148, 163, 184, 0.22)'
            : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 2.5;
        ctx.stroke();

        ctx.fillStyle = btn.disabled ? '#64748b' : '#f8fafc';
        ctx.font =
          btn.label.length <= 2
            ? 'bold 34px system-ui, -apple-system, sans-serif'
            : 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
        continue;
      }

      ctx.fillStyle = btn.disabled ? '#94a3b8' : '#f8fafc';
        ctx.font = 'bold 21px system-ui, -apple-system, sans-serif';
        ctx.fillText(
          truncateText(ctx, btn.label, btn.w - 16),
          btn.x + btn.w * 0.5,
          btn.sublabel ? btn.y + 18 : btn.y + btn.h * 0.5
        );
        if (btn.sublabel) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = '17px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            truncateText(ctx, btn.sublabel, btn.w - 16),
            btn.x + btn.w * 0.5,
            btn.y + 52
          );
        }
      } else {
        // Left accent stripe
        ctx.fillStyle = btn.accent ?? '#38bdf8';
        drawRoundRectPath(ctx, btn.x + 12, btn.y + 14, 8, btn.h - 28, 4);
        ctx.fill();

        const maxTextW = btn.w - 48;
        ctx.textAlign = 'left';
        ctx.textBaseline = btn.sublabel ? 'top' : 'middle';
        if (btn.isKey) {
        ctx.fillStyle = btn.disabled
          ? 'rgba(15, 23, 42, 0.35)'
          : hovered
            ? 'rgba(255, 255, 255, 0.24)'
            : btn.primary
              ? 'rgba(34, 197, 94, 0.28)'
              : 'rgba(255, 255, 255, 0.10)';
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
        ctx.fill();
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : btn.disabled
            ? 'rgba(148, 163, 184, 0.22)'
            : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 2.5;
        ctx.stroke();

        ctx.fillStyle = btn.disabled ? '#64748b' : '#f8fafc';
        ctx.font =
          btn.label.length <= 2
            ? 'bold 34px system-ui, -apple-system, sans-serif'
            : 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
        continue;
      }

      ctx.fillStyle = btn.disabled ? '#94a3b8' : '#f8fafc';
        ctx.font = 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.fillText(
          truncateText(ctx, btn.label, maxTextW),
          btn.x + 32,
          btn.sublabel ? btn.y + 16 : btn.y + btn.h * 0.5
        );

        if (btn.sublabel) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = '19px system-ui, -apple-system, sans-serif';
          ctx.fillText(
            truncateText(ctx, btn.sublabel, maxTextW),
            btn.x + 32,
            btn.y + 50
          );
        }
      }
    }

    // Bottom status / permission hint strip
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const hasBannerErr = state.statusBanner?.kind === 'error';
    const note =
      hasBannerErr && state.statusBanner
        ? `⚠ ${state.statusBanner.text}`
        : state.voice.lastError || state.voice.receiveOnly
          ? '⚠ Mic permission blocked in VR — click Exit VR to allow microphone in browser, then re-enter VR.'
          : 'Tip: Look at your off-hand wrist (or press B/Y) anytime for Wrist Menu • Switch Putter Hand • Exit VR.';
    ctx.fillStyle = hasBannerErr
      ? '#fca5a5'
      : state.voice.lastError || state.voice.receiveOnly
        ? '#fde68a'
        : '#94d3b8';
    ctx.font = '20px system-ui, sans-serif';
    ctx.fillText(truncateText(ctx, note, CANVAS_W - 88), 44, 672);

    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    this.imageCache.clear();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.texture.dispose();
    for (const ray of this.controllerRays) {
      ray.geometry.dispose();
      (ray.material as THREE.Material).dispose();
    }
  }
}
