import * as THREE from 'three';
import type { AppStore, AppUiState } from './store.ts';

interface BoardButton {
  id: string;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  accent?: string;
  onClick: () => void;
}

const CANVAS_W = 1024;
const CANVAS_H = 512;
const PANEL_W = 3.04;
const PANEL_H = 1.78;

/**
 * World-space 3D interactive Clubhouse Board mounted on the signboard in the
 * 3D Clubhouse. Binds directly to the shared `AppStore` so WebXR VR players
 * interact with the exact same menus, rooms, voice, and settings as 2D users.
 */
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
  private readonly controllerRays: THREE.Line[] = [];
  private readonly unsubscribe: () => void;

  private buttons: BoardButton[] = [];
  private hoveredButtonId: string | null = null;
  private lastDrawSignature = '';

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
        const hit = this.raycastController(controller);
        if (hit) {
          hit.onClick();
        }
      });
    }
  }

  private raycastController(controller: THREE.Object3D): BoardButton | null {
    controller.getWorldPosition(this.scratchOrigin);
    this.scratchMat.extractRotation(controller.matrixWorld);
    this.scratchDir
      .set(0, 0, -1)
      .applyMatrix4(this.scratchMat)
      .normalize();

    this.raycaster.set(this.scratchOrigin, this.scratchDir);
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

  updateXrPointer(renderer: THREE.WebGLRenderer): void {
    const inXr = renderer.xr.isPresenting;
    let nextHover: string | null = null;

    for (let i = 0; i < this.controllerRays.length; i++) {
      this.controllerRays[i].visible = inXr;
      if (inXr) {
        const controller = renderer.xr.getController(i);
        const hit = this.raycastController(controller);
        if (hit) {
          nextHover = hit.id;
        }
      }
    }

    if (nextHover !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHover;
      this.redraw(this.store.getState());
    }
  }

  private buildButtons(state: AppUiState): BoardButton[] {
    const handlers = this.store.getHandlers();
    const list: BoardButton[] = [];

    // Left column: primary destinations
    list.push(
      {
        id: 'btn-solo',
        label: 'Play Solo',
        sublabel: 'Practice Green / Offline',
        x: 42,
        y: 146,
        w: 440,
        h: 88,
        accent: '#22c55e',
        onClick: () => handlers.startSoloCourse?.(state.selectedSoloCourseId),
      },
      {
        id: 'btn-designer',
        label: 'Course Designer',
        sublabel: 'Modular + Splines & Shapes',
        x: 42,
        y: 248,
        w: 440,
        h: 88,
        accent: '#f59e0b',
        onClick: () => handlers.enterCourseDesigner?.(),
      },
      {
        id: 'btn-locomotion',
        label:
          state.settings.locomotionMode === 'smooth_walk'
            ? 'Move: Smooth Walk'
            : 'Move: Teleport Arc',
        sublabel: 'Click to toggle VR locomotion',
        x: 42,
        y: 350,
        w: 440,
        h: 84,
        accent: '#38bdf8',
        onClick: () =>
          handlers.updateSettings?.({
            locomotionMode:
              state.settings.locomotionMode === 'smooth_walk'
                ? 'teleport'
                : 'smooth_walk',
          }),
      }
    );

    // Right column: Lobby room & spatial voice
    if (!state.activeRoom) {
      if (!state.authUser) {
        list.push({
          id: 'btn-signin',
          label: state.lobbyAvailable ? 'Sign In to Lobby' : 'Offline Mode',
          sublabel: state.lobbyAvailable
            ? 'Multiplayer & Spatial Voice'
            : 'Reconnect for Lobby rooms',
          x: 520,
          y: 146,
          w: 462,
          h: 102,
          accent: '#6366f1',
          onClick: () => {
            if (state.lobbyAvailable) {
              void handlers.signIn?.();
            }
          },
        });
      } else {
        list.push({
          id: 'btn-create-room',
          label: 'Create Clubhouse Room',
          sublabel: `Signed in as ${state.authUser.alias}`,
          x: 520,
          y: 146,
          w: 462,
          h: 102,
          accent: '#6366f1',
          onClick: () =>
            void handlers.createRoom?.({
              name: `${state.authUser?.alias ?? 'Player'}'s Green`,
              visibility: 'public',
              mode: 'simultaneous',
              ballCollisions: false,
            }),
        });
      }
    } else {
      list.push(
        {
          id: 'btn-voice',
          label: state.voice.connected
            ? state.voice.muted
              ? 'Unmute Spatial Mic'
              : 'Mute Spatial Mic'
            : 'Join Spatial Voice',
          sublabel: state.voice.connected
            ? `${state.voice.participants.length + 1} in voice • ${state.voice.spatialMode}`
            : 'Hear players directionally in 3D',
          x: 520,
          y: 256,
          w: 462,
          h: 84,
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
          sublabel: `Code: ${state.activeRoom.code ?? '—'}`,
          x: 520,
          y: 350,
          w: 462,
          h: 84,
          accent: '#ef4444',
          onClick: () => void handlers.leaveRoom?.(),
        }
      );
    }

    return list;
  }

  private computeDrawSignature(state: AppUiState): string {
    const r = state.activeRoom;
    return [
      state.inXr ? '1' : '0',
      state.lobbyAvailable ? '1' : '0',
      state.authUser?.alias ?? '',
      state.settings.locomotionMode,
      r?.name ?? '',
      r?.code ?? '',
      r?.players.length ?? 0,
      r?.config.mode ?? '',
      r?.config.ballCollisions ? '1' : '0',
      state.voice.connected ? '1' : '0',
      state.voice.muted ? '1' : '0',
      state.voice.spatialMode,
      state.voice.participants.length,
      this.hoveredButtonId ?? '',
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
    grad.addColorStop(1, '#0a1915');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // Subtle border
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.lineWidth = 4;
    ctx.strokeRect(12, 12, CANVAS_W - 24, CANVAS_H - 24);

    // Header
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 46px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('PUTTPUTT CLUBHOUSE', 42, 34);

    ctx.fillStyle = '#94d3b8';
    ctx.font = '22px system-ui, -apple-system, sans-serif';
    const subtitle = state.activeRoom
      ? `Room: ${state.activeRoom.name}  •  Code: ${state.activeRoom.code ?? '—'}  •  ${state.activeRoom.players.length} Player(s)`
      : '3D Multiplayer Mini-Golf • Practice Green Ready';
    ctx.fillText(subtitle, 44, 94);

    // Divider
    ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.fillRect(42, 134, CANVAS_W - 84, 2);

    // Room status card on right when in a room
    if (state.activeRoom) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
      drawRoundRectPath(ctx, 520, 146, 462, 96, 16);
      ctx.fill();

      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 24px system-ui, sans-serif';
      ctx.fillText(
        `Mode: ${state.activeRoom.config.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous'}`,
        542,
        164
      );
      ctx.fillStyle = '#94a3b8';
      ctx.font = '20px system-ui, sans-serif';
      ctx.fillText(
        `Ball Collisions: ${state.activeRoom.config.ballCollisions ? 'On' : 'Off'}  •  Voice: ${state.voice.connected ? 'Live' : 'Off'}`,
        542,
        202
      );
    }

    // Draw interactive buttons
    for (const btn of this.buttons) {
      const hovered = this.hoveredButtonId === btn.id;
      ctx.fillStyle = hovered
        ? 'rgba(255, 255, 255, 0.18)'
        : 'rgba(255, 255, 255, 0.08)';
      drawRoundRectPath(ctx, btn.x, btn.y, btn.w, btn.h, 16);
      ctx.fill();

      ctx.strokeStyle = hovered
        ? '#ffffff'
        : (btn.accent ?? 'rgba(255, 255, 255, 0.25)');
      ctx.lineWidth = hovered ? 4 : 3;
      ctx.stroke();

      // Left accent stripe
      ctx.fillStyle = btn.accent ?? '#38bdf8';
      drawRoundRectPath(ctx, btn.x + 12, btn.y + 14, 10, btn.h - 28, 5);
      ctx.fill();

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 28px system-ui, -apple-system, sans-serif';
      ctx.fillText(btn.label, btn.x + 38, btn.y + 18);

      if (btn.sublabel) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '20px system-ui, -apple-system, sans-serif';
        ctx.fillText(btn.sublabel, btn.x + 38, btn.y + 54);
      }
    }

    // Footer hint
    ctx.fillStyle = '#94a3b8';
    ctx.font = '20px system-ui, sans-serif';
    ctx.fillText(
      state.inXr
        ? 'VR Tip: Point controller laser at a button & pull trigger'
        : 'Drag to orbit • WASD to walk around the Clubhouse • Switch modes anytime',
      42,
      CANVAS_H - 46
    );

    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.texture.dispose();
    for (const ray of this.controllerRays) {
      ray.geometry.dispose();
      (ray.material as THREE.Material).dispose();
    }
  }
}
