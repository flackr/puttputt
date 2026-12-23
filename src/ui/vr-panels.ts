import * as THREE from 'three';
import { BALL_COLOR_PRESETS } from '../core/settings.ts';
import type { AppStore, AppUiState, CourseCatalogItem } from './store.ts';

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
  swatchColor?: string;
  selected?: boolean;
  disabled?: boolean;
  thumbnailUrl?: string;
  isCoursePreview?: boolean;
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
 * 3D Clubhouse. Binds directly to the shared `AppStore` so WebXR VR players
 * have full control parity with PC players (Solo/Room Course Picker, Start Round,
 * Room Rules, Open Room Join, Spatial Voice, Handedness, Locomotion & Exit VR).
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
  private readonly unsubscribe: () => void;

  private buttons: BoardButton[] = [];
  private hoveredButtonId: string | null = null;
  private wasInXr = false;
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
      this.redraw(state);
    });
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
      });
      const rayLine = new THREE.Line(rayGeo, rayMat);
      rayLine.visible = false;
      controller.add(rayLine);
      xrRig.add(controller);
      this.controllerRays.push(rayLine);

      controller.addEventListener('selectstart', () => {
        if (!this.mesh.visible) return;
        const hit = this.raycastController(controller);
        if (hit) {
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

  updateXrPointer(renderer: THREE.WebGLRenderer): void {
    const inXr = renderer.xr.isPresenting;
    for (let i = 0; i < this.controllerRays.length; i++) {
      this.controllerRays[i].visible = inXr;
    }

    if (!inXr) {
      if (this.wasInXr) {
        this.wasInXr = false;
        this.setHoveredButtonId(null);
      }
      return;
    }

    this.wasInXr = true;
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
    const soloIdx = Math.max(
      0,
      courses.findIndex((c) => c.id === state.selectedSoloCourseId)
    );
    const soloCourse = courses[soloIdx] ?? state.courses[0];

    // Top Header Controls: VR-specific controls in XR, or Enter VR shortcut on flat screen
    if (state.inXr) {
      list.push(
        {
          id: 'btn-grip-putt',
          label: state.settings.gripToPutt ? 'Grip Putt: ON' : 'Grip Putt: OFF',
          x: 760,
          y: 34,
          w: 250,
          h: 64,
          accent: state.settings.gripToPutt ? '#22c55e' : '#06b6d4',
          onClick: () =>
            handlers.updateSettings?.({
              gripToPutt: !state.settings.gripToPutt,
            }),
        },
        {
          id: 'btn-exit-vr',
          label: 'Exit VR',
          x: 1028,
          y: 34,
          w: 210,
          h: 64,
          accent: '#ef4444',
          onClick: () => void handlers.toggleXr?.(),
        }
      );
    } else if (state.xrSupported) {
      list.push({
        id: 'btn-enter-vr',
        label: 'Enter VR',
        x: 1028,
        y: 34,
        w: 210,
        h: 64,
        accent: '#06b6d4',
        onClick: () => void handlers.toggleXr?.(),
      });
    }

    // --- LEFT COLUMN: Solo Play, Course Selector & VR Comfort ---
    list.push(
      {
        id: 'btn-solo-prev',
        label: '◀',
        x: 42,
        y: 174,
        w: 62,
        h: 172,
        accent: '#38bdf8',
        onClick: () => {
          const prev = courses[(soloIdx - 1 + courses.length) % courses.length];
          if (prev) this.store.setSelectedSoloCourse(prev.id);
        },
      },
      {
        id: 'btn-solo-course-info',
        label: soloCourse.name,
        sublabel: `${soloCourse.holeCount} hole${soloCourse.holeCount === 1 ? '' : 's'} • ${formatCourseCategory(soloCourse.category)}`,
        x: 112,
        y: 174,
        w: 428,
        h: 172,
        accent: '#22c55e',
        thumbnailUrl: soloCourse.thumbnailUrl,
        isCoursePreview: true,
        onClick: () => handlers.startSoloCourse?.(soloCourse.id),
      },
      {
        id: 'btn-solo-next',
        label: '▶',
        x: 548,
        y: 174,
        w: 62,
        h: 172,
        accent: '#38bdf8',
        onClick: () => {
          const next = courses[(soloIdx + 1) % courses.length];
          if (next) this.store.setSelectedSoloCourse(next.id);
        },
      },
      {
        id: 'btn-solo-start',
        label: `▶ Start Solo: ${soloCourse.name}`,
        sublabel: 'Play full course offline or solo',
        x: 42,
        y: 358,
        w: 568,
        h: 66,
        accent: '#22c55e',
        primary: true,
        onClick: () => handlers.startSoloCourse?.(soloCourse.id),
      },
      {
        id: 'btn-locomotion',
        label:
          state.settings.locomotionMode === 'smooth_walk'
            ? 'Move: Smooth Walk'
            : 'Move: Teleport Arc',
        sublabel: 'Left thumbstick',
        x: 42,
        y: 436,
        w: 276,
        h: 68,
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
            ? 'Sideways strafe'
            : 'Thumbstick turning',
        x: 334,
        y: 436,
        w: 276,
        h: 68,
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
        id: 'btn-reset-tee',
        label: 'Reset Practice Ball',
        sublabel: 'Return to tee',
        x: 42,
        y: 516,
        w: 276,
        h: 68,
        accent: '#38bdf8',
        onClick: () => handlers.resetBallToTee?.(),
      },
      {
        id: 'btn-designer',
        label: 'Course Designer',
        sublabel: 'Build courses (2D)',
        x: 334,
        y: 516,
        w: 276,
        h: 68,
        accent: '#f59e0b',
        onClick: () => handlers.enterCourseDesigner?.(),
      }
    );

    // Ball Color Picker Strip (left column bottom)
    const activeBallColor = state.settings.ballColor.toLowerCase();
    BALL_COLOR_PRESETS.forEach((preset, idx) => {
      list.push({
        id: `btn-ball-color-${idx}`,
        label: '',
        x: 196 + idx * 52,
        y: 600,
        w: 42,
        h: 42,
        swatchColor: preset.hex,
        selected: preset.hex.toLowerCase() === activeBallColor,
        onClick: () => handlers.updateSettings?.({ ballColor: preset.hex }),
      });
    });

    // --- RIGHT COLUMN: Multiplayer Lobby, Rooms, Rules, Voice & Start Round ---
    if (!state.activeRoom) {
      if (!state.authUser) {
        list.push({
          id: 'btn-signin',
          label: !state.lobbyAvailable
            ? 'Multiplayer Offline'
            : state.inXr
              ? 'Exit VR to Sign In'
              : 'Sign In to Lobby',
          sublabel: !state.lobbyAvailable
            ? 'Check connection & reload'
            : state.inXr
              ? 'Exits VR so you can sign in via browser popup'
              : 'Multiplayer rooms & 3D spatial voice',
          x: 650,
          y: 266,
          w: 588,
          h: 112,
          accent: '#6366f1',
          primary: state.lobbyAvailable,
          onClick: () => {
            if (!state.lobbyAvailable) return;
            void handlers.signIn?.();
          },
        });
      } else {
        list.push(
          {
            id: 'btn-create-room',
            label: '+ Create Public Room',
            sublabel: `Host as ${state.authUser.alias}`,
            x: 650,
            y: 190,
            w: 394,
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
            id: 'btn-refresh-rooms',
            label: state.roomsLoading ? 'Loading…' : '↻ Refresh',
            sublabel: 'Open rooms',
            x: 1058,
            y: 190,
            w: 180,
            h: 88,
            accent: '#38bdf8',
            onClick: () => void handlers.refreshRooms?.(),
          }
        );

        // Up to 3 joinable open rooms right from VR!
        const visibleRooms = state.rooms.slice(0, 3);
        visibleRooms.forEach((rm, idx) => {
          list.push({
            id: `btn-join-${rm.id}`,
            label: `Join: ${rm.name}`,
            sublabel: `${rm.description || rm.visibility} • Code: ${rm.code ?? '—'}`,
            x: 650,
            y: 300 + idx * 100,
            w: 588,
            h: 86,
            accent: '#10b981',
            onClick: () => void handlers.joinRoom?.({ roomId: rm.id }),
          });
        });
      }
    } else {
      const room = state.activeRoom;
      const canHost = room.isHost;
      const roomCourseId = room.course?.courseId ?? courses[0]?.id;
      const rIdx = Math.max(
        0,
        courses.findIndex((c) => c.id === roomCourseId)
      );
      const matchedRoomCourse = courses.find((c) => c.id === roomCourseId);
      const roomCourse = matchedRoomCourse ?? courses[rIdx] ?? courses[0];
      const roomCourseName = room.course?.courseName ?? roomCourse.name;
      const roomHoleCount = room.course?.holeCount ?? roomCourse.holeCount;
      const roomCategoryLabel = matchedRoomCourse
        ? formatCourseCategory(matchedRoomCourse.category)
        : 'Shared';

      list.push(
        {
          id: 'btn-room-course-prev',
          label: '◀',
          x: 650,
          y: 174,
          w: 62,
          h: 172,
          accent: canHost ? '#38bdf8' : '#475569',
          onClick: () => {
            if (!canHost) return;
            const prev = courses[(rIdx - 1 + courses.length) % courses.length];
            if (prev) void handlers.selectRoomCourse?.(prev.id);
          },
        },
        {
          id: 'btn-room-course-name',
          label: roomCourseName,
          sublabel: `${roomHoleCount} hole${roomHoleCount === 1 ? '' : 's'} • ${roomCategoryLabel}${canHost ? '' : ' (Host)'}`,
          x: 720,
          y: 174,
          w: 448,
          h: 172,
          accent: canHost ? '#38bdf8' : '#475569',
          thumbnailUrl: matchedRoomCourse?.thumbnailUrl,
          isCoursePreview: true,
          onClick: () => {
            if (!canHost) return;
            const next = courses[(rIdx + 1) % courses.length];
            if (next) void handlers.selectRoomCourse?.(next.id);
          },
        },
        {
          id: 'btn-room-course-next',
          label: '▶',
          x: 1176,
          y: 174,
          w: 62,
          h: 172,
          accent: canHost ? '#38bdf8' : '#475569',
          onClick: () => {
            if (!canHost) return;
            const next = courses[(rIdx + 1) % courses.length];
            if (next) void handlers.selectRoomCourse?.(next.id);
          },
        },
        {
          id: 'btn-start-room',
          label: canHost
            ? `▶ Start Round (${roomCourseName})`
            : `⏳ Waiting for Host (${roomCourseName})`,
          sublabel: canHost
            ? `Launch match for ${room.players.length} player(s)`
            : 'Only the room host can start',
          x: 650,
          y: 358,
          w: 588,
          h: 66,
          accent: canHost ? '#22c55e' : '#475569',
          primary: canHost,
          onClick: () => {
            if (canHost) void handlers.startRoomMatch?.();
          },
        },
        {
          id: 'btn-room-mode',
          label:
            room.config.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous',
          sublabel: canHost ? 'Round mode' : 'Host only',
          x: 650,
          y: 436,
          w: 188,
          h: 68,
          accent: canHost ? '#6366f1' : '#475569',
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
            room.config.scoringMode === 'ranked'
              ? 'Score: Ranked'
              : 'Score: Strokes',
          sublabel:
            room.config.scoringMode === 'ranked'
              ? 'Rank (1, 1, 3…)'
              : 'Total putts',
          x: 850,
          y: 436,
          w: 188,
          h: 68,
          accent: canHost
            ? room.config.scoringMode === 'ranked'
              ? '#eab308'
              : '#38bdf8'
            : '#475569',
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
          sublabel: canHost ? 'Ball collisions' : 'Host only',
          x: 1050,
          y: 436,
          w: 188,
          h: 68,
          accent: canHost && room.config.ballCollisions ? '#f59e0b' : '#475569',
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
              ? 'Listen-Only (No Mic)'
              : state.voice.muted
                ? 'Unmute Spatial Mic'
                : 'Mute Spatial Mic'
            : 'Join Voice',
          sublabel: state.voice.connected
            ? `${state.voice.participants.length + 1} in voice • ${state.settings.spatialVoiceMode}`
            : state.inXr
              ? 'First time? Exit VR if mic prompt hidden'
              : 'Talk & listen with room players',
          x: 650,
          y: 516,
          w: 382,
          h: 68,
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
          id: 'btn-leave-room',
          label: 'Leave Room',
          sublabel: `Code: ${room.code ?? '—'}`,
          x: 1046,
          y: 516,
          w: 192,
          h: 68,
          accent: '#ef4444',
          onClick: () => void handlers.leaveRoom?.(),
        }
      );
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
    const entry: { img: HTMLImageElement; status: 'loading' | 'loaded' | 'error' } =
      { img, status: 'loading' };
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
      state.courses.find((c) => c.id === state.selectedSoloCourseId)
        ?.thumbnailUrl ?? '';
    const roomThumb =
      state.courses.find((c) => c.id === r?.course?.courseId)?.thumbnailUrl ??
      '';
    return [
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
      r?.name ?? '',
      r?.code ?? '',
      r?.players.length ?? 0,
      r?.course?.courseId ?? '',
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

    // Header
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 46px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('PUTTPUTT CLUBHOUSE', 42, 30);

    ctx.fillStyle = '#94d3b8';
    ctx.font = '23px system-ui, -apple-system, sans-serif';
    const selectPrompt = state.inXr
      ? 'Point & pull trigger to select'
      : 'Click any button to select';
    const subtitle = state.activeRoom
      ? `Room: ${state.activeRoom.name}  •  Code: ${state.activeRoom.code ?? '—'}  •  ${state.activeRoom.players.length} Player(s)`
      : state.authUser
        ? `Signed in as ${state.authUser.alias}  •  ${selectPrompt}`
        : `3D Multiplayer Mini-Golf • ${selectPrompt}`;
    ctx.fillText(subtitle, 44, 88);

    // Divider
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(42, 128, CANVAS_W - 84, 2);

    // Column Section Titles
    ctx.fillStyle = '#7dd3fc';
    ctx.font = 'bold 22px system-ui, sans-serif';
    ctx.fillText(
      state.inXr ? 'SOLO PLAY & VR SETTINGS' : 'SOLO PLAY & SETTINGS',
      44,
      148
    );
    ctx.fillText(
      state.activeRoom ? 'MULTIPLAYER ROOM & VOICE' : 'MULTIPLAYER LOBBY',
      652,
      148
    );

    // Guidance card when not signed in
    if (!state.activeRoom && !state.authUser) {
      ctx.fillStyle = 'rgba(99, 102, 241, 0.16)';
      drawRoundRectPath(ctx, 650, 190, 588, 62, 12);
      ctx.fill();
      ctx.fillStyle = '#e0e7ff';
      ctx.font = '20px system-ui, sans-serif';
      ctx.fillText(
        'Browser sign-in & first-time mic permission require 2D view.',
        668,
        210
      );
    }

    // Empty room hint
    if (!state.activeRoom && state.authUser && state.rooms.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '22px system-ui, sans-serif';
      ctx.fillText(
        state.roomsLoading
          ? 'Checking open Lobby rooms…'
          : 'No open rooms right now — create one above or tap Refresh!',
        654,
        312
      );
    }

    // Ball Color strip label
    ctx.fillStyle = '#94d3b8';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('BALL COLOR:', 44, 621);

    // Draw all interactive buttons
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
        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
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
          ctx.font = 'bold 46px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('⛳', btn.x + btn.w * 0.5, btn.y + btn.h * 0.42);
        }

        // Bottom dark scrim for high-contrast VR readability
        const scrim = ctx.createLinearGradient(
          0,
          btn.y + btn.h * 0.38,
          0,
          btn.y + btn.h
        );
        scrim.addColorStop(0, 'rgba(6, 20, 16, 0.0)');
        scrim.addColorStop(1, 'rgba(6, 20, 16, 0.90)');
        ctx.fillStyle = scrim;
        ctx.fillRect(btn.x, btn.y, btn.w, btn.h);

        if (hovered) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
          ctx.fillRect(btn.x, btn.y, btn.w, btn.h);
        }

        ctx.textAlign = 'left';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 26px system-ui, -apple-system, sans-serif';
        ctx.fillText(btn.label, btn.x + 16, btn.y + btn.h - 32);

        if (btn.sublabel) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = '18px system-ui, -apple-system, sans-serif';
          ctx.fillText(btn.sublabel, btn.x + 16, btn.y + btn.h - 10);
        }
        ctx.restore();

        drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 14);
        ctx.strokeStyle = hovered
          ? '#ffffff'
          : (btn.accent ?? 'rgba(255, 255, 255, 0.28)');
        ctx.lineWidth = hovered ? 4 : 2.5;
        ctx.stroke();
        continue;
      }

      ctx.fillStyle = btn.disabled
        ? 'rgba(15, 23, 42, 0.35)'
        : hovered
          ? 'rgba(255, 255, 255, 0.22)'
          : btn.primary
            ? 'rgba(34, 197, 94, 0.22)'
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
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 30px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(btn.label, btn.x + btn.w * 0.5, btn.y + btn.h * 0.5);
      } else {
        // Left accent stripe
        ctx.fillStyle = btn.accent ?? '#38bdf8';
        drawRoundRectPath(ctx, btn.x + 10, btn.y + 10, 8, btn.h - 20, 4);
        ctx.fill();

        const compact = btn.h <= 72;
        ctx.textAlign = 'left';
        ctx.textBaseline = btn.sublabel ? 'top' : 'middle';
        ctx.fillStyle = '#f8fafc';
        ctx.font = compact
          ? 'bold 22px system-ui, -apple-system, sans-serif'
          : 'bold 25px system-ui, -apple-system, sans-serif';
        ctx.fillText(
          btn.label,
          btn.x + 28,
          btn.sublabel ? btn.y + (compact ? 11 : 14) : btn.y + btn.h * 0.5
        );

        if (btn.sublabel) {
          ctx.fillStyle = '#cbd5e1';
          ctx.font = compact
            ? '17px system-ui, -apple-system, sans-serif'
            : '19px system-ui, -apple-system, sans-serif';
          ctx.fillText(btn.sublabel, btn.x + 28, btn.y + (compact ? 40 : 48));
        }
      }
    }

    // Bottom status / permission hint strip
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const note =
      state.voice.lastError || state.voice.receiveOnly
        ? '⚠ Mic permission blocked in VR — click Exit VR to allow microphone in browser, then re-enter VR.'
        : 'Tip: Look at your off-hand wrist (or press B/Y) anytime for Wrist Menu • Switch Putter Hand • Exit VR.';
    ctx.fillStyle =
      state.voice.lastError || state.voice.receiveOnly ? '#fde68a' : '#94d3b8';
    ctx.font = '20px system-ui, sans-serif';
    ctx.fillText(note, 44, 678);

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
