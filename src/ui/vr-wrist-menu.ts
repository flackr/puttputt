import * as THREE from 'three';
import type { AppStore, AppUiState } from './store.ts';

interface WristButton {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  accent: string;
  onClick: () => void;
}

const CANVAS_W = 512;
const CANVAS_H = 420;
const PANEL_W = 0.25;
const PANEL_H = 0.205;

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

export interface WristMenuActions {
  snapToBall(): void;
  spectateActivePlayer?(): void;
  goToBoard(): void;
}

/**
 * Compact 3D VR Wrist Menu anchored to the off-hand WebXR controller.
 * Appears automatically when the player tilts their off-hand wrist toward their
 * eyes (like checking a watch) OR can be toggled via the off-hand B/Y button.
 */
export class VrWristMenu {
  readonly group = new THREE.Group();
  readonly panelMesh: THREE.Mesh;
  private readonly store: AppStore;
  private readonly actions: WristMenuActions;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly raycaster = new THREE.Raycaster();
  private readonly unsubscribe: () => void;

  private buttons: WristButton[] = [];
  private hoveredButtonId: string | null = null;
  private lastSignature = '';
  private pinnedOpen = false;
  private prevTogglePressed = false;
  private prevSelectPressed = false;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly offPos = new THREE.Vector3();
  private readonly offQuat = new THREE.Quaternion();
  private readonly headPos = new THREE.Vector3();
  private readonly panelNormal = new THREE.Vector3();
  private readonly toHead = new THREE.Vector3();
  private readonly domOrigin = new THREE.Vector3();
  private readonly domDir = new THREE.Vector3();
  private readonly domMat = new THREE.Matrix4();

  constructor(store: AppStore, actions: WristMenuActions) {
    this.store = store;
    this.actions = actions;
    this.group.name = 'vr-wrist-menu';
    this.group.visible = false;

    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for VR Wrist Menu');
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
      side: THREE.DoubleSide,
    });
    this.panelMesh = new THREE.Mesh(geo, mat);
    // Offset slightly above & inward from the off-hand wrist
    this.panelMesh.position.set(0, 0.08, -0.02);
    this.panelMesh.rotation.x = -0.35;
    this.group.add(this.panelMesh);

    this.unsubscribe = this.store.subscribe((state) => {
      this.redraw(state);
    });
  }

  update(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera
  ): void {
    const session = renderer.xr.getSession();
    if (!renderer.xr.isPresenting || !session) {
      this.group.visible = false;
      this.pinnedOpen = false;
      return;
    }

    const handedness = this.store.getState().settings.handedness;
    let offHandIdx = -1;
    let domHandIdx = -1;
    let toggleNow = false;
    let domTriggerNow = false;

    for (let i = 0; i < session.inputSources.length; i++) {
      const src = session.inputSources[i];
      if (src.handedness === handedness) {
        domHandIdx = i;
        if (src.gamepad && src.gamepad.buttons[0]?.pressed) {
          domTriggerNow = true;
        }
      } else if (src.handedness === 'left' || src.handedness === 'right') {
        offHandIdx = i;
        // B/Y button (index 5) toggles wrist menu pinned state
        if (src.gamepad && src.gamepad.buttons[5]?.pressed) {
          toggleNow = true;
        }
      }
    }

    if (toggleNow && !this.prevTogglePressed) {
      this.pinnedOpen = !this.pinnedOpen;
    }
    this.prevTogglePressed = toggleNow;

    if (offHandIdx < 0) {
      this.group.visible = false;
      this.prevSelectPressed = domTriggerNow;
      return;
    }

    const offCtrl = renderer.xr.getController(offHandIdx);
    offCtrl.getWorldPosition(this.offPos);
    offCtrl.getWorldQuaternion(this.offQuat);
    this.group.position.copy(this.offPos);
    this.group.quaternion.copy(this.offQuat);
    this.group.updateMatrixWorld(true);

    // Check if player is looking at their off-hand wrist
    camera.getWorldPosition(this.headPos);
    this.panelNormal
      .set(0, 0, 1)
      .applyQuaternion(this.panelMesh.getWorldQuaternion(this.offQuat))
      .normalize();
    this.panelMesh.getWorldPosition(this.offPos);
    this.toHead.subVectors(this.headPos, this.offPos);
    const distToHead = this.toHead.length();
    if (distToHead > 1e-4) this.toHead.divideScalar(distToHead);

    const lookingAtWrist =
      distToHead < 0.85 && this.panelNormal.dot(this.toHead) > 0.48;
    this.group.visible = this.pinnedOpen || lookingAtWrist;

    if (!this.group.visible || domHandIdx < 0) {
      this.prevSelectPressed = domTriggerNow;
      return;
    }

    // Raycast dominant hand controller onto wrist panel
    const domCtrl = renderer.xr.getController(domHandIdx);
    domCtrl.getWorldPosition(this.domOrigin);
    this.domMat.extractRotation(domCtrl.matrixWorld);
    this.domDir.set(0, 0, -1).applyMatrix4(this.domMat).normalize();

    this.raycaster.set(this.domOrigin, this.domDir);
    const hits = this.raycaster.intersectObject(this.panelMesh, false);
    let hitBtn: WristButton | null = null;
    if (hits.length > 0 && hits[0].uv) {
      const cx = hits[0].uv.x * CANVAS_W;
      const cy = (1 - hits[0].uv.y) * CANVAS_H;
      for (const b of this.buttons) {
        if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
          hitBtn = b;
          break;
        }
      }
    }

    const nextHover = hitBtn?.id ?? null;
    if (nextHover !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHover;
      this.redraw(this.store.getState());
    }

    if (hitBtn && domTriggerNow && !this.prevSelectPressed) {
      hitBtn.onClick();
    }
    this.prevSelectPressed = domTriggerNow;
  }

  private buildButtons(state: AppUiState): WristButton[] {
    const h = this.store.getHandlers();
    const isRight = state.settings.handedness === 'right';
    const inClubhouse = state.match.phase === 'clubhouse';
    const canSpectate =
      state.putting.sunk &&
      state.match.phase === 'playing' &&
      state.match.unfinishedPlayers.length > 0;
    const spectateName = state.match.spectateTargetAlias
      ? state.match.spectateTargetAlias.slice(0, 10)
      : 'Player';
    return [
      {
        id: 'w-snap',
        label: canSpectate ? `Watch ${spectateName}` : 'Snap to Ball',
        x: 18,
        y: 62,
        w: 230,
        h: 68,
        accent: canSpectate ? '#38bdf8' : '#22c55e',
        onClick: () => {
          if (canSpectate && this.actions.spectateActivePlayer) {
            this.actions.spectateActivePlayer();
          } else {
            this.actions.snapToBall();
          }
        },
      },
      {
        id: 'w-tee',
        label: inClubhouse
          ? 'Reset to Tee'
          : state.match.scorecardOpen
            ? 'Hide Score'
            : 'Scorecard',
        x: 264,
        y: 62,
        w: 230,
        h: 68,
        accent: '#38bdf8',
        onClick: () => {
          if (inClubhouse) {
            h.resetBallToTee?.();
          } else {
            h.toggleScorecard?.();
          }
        },
      },
      {
        id: 'w-hand',
        label: isRight ? 'Putter: Right' : 'Putter: Left',
        x: 18,
        y: 140,
        w: 230,
        h: 68,
        accent: '#06b6d4',
        onClick: () =>
          h.updateSettings?.({
            handedness: isRight ? 'left' : 'right',
          }),
      },
      {
        id: 'w-move',
        label:
          state.settings.locomotionMode === 'smooth_walk'
            ? 'Move: Walk'
            : 'Move: Teleport',
        x: 264,
        y: 140,
        w: 230,
        h: 68,
        accent: '#a855f7',
        onClick: () =>
          h.updateSettings?.({
            locomotionMode:
              state.settings.locomotionMode === 'smooth_walk'
                ? 'teleport'
                : 'smooth_walk',
          }),
      },
      {
        id: 'w-turn',
        label:
          state.settings.turnMode === 'snap' ? 'Turn: Snap' : 'Turn: Smooth',
        x: 18,
        y: 218,
        w: 230,
        h: 68,
        accent: '#f59e0b',
        onClick: () =>
          h.updateSettings?.({
            turnMode: state.settings.turnMode === 'snap' ? 'smooth' : 'snap',
          }),
      },
      {
        id: 'w-voice',
        label: !state.activeRoom
          ? 'Voice (No Room)'
          : state.voice.connected
            ? state.voice.receiveOnly
              ? 'Listen-Only'
              : state.voice.muted
                ? 'Unmute Mic'
                : 'Mute Mic'
            : 'Join Voice',
        x: 264,
        y: 218,
        w: 230,
        h: 68,
        accent: state.voice.connected ? '#10b981' : '#0ea5e9',
        onClick: () => {
          if (!state.activeRoom) return;
          if (state.voice.connected) {
            h.toggleVoiceMute?.();
          } else {
            void h.connectVoice?.(false);
          }
        },
      },
      {
        id: 'w-board',
        label:
          state.match.phase === 'hole_summary'
            ? 'Next Hole'
            : state.match.phase === 'course_complete'
              ? 'Play Again'
              : state.match.phase === 'playing'
                ? 'Clubhouse'
                : 'Go to Board',
        x: 18,
        y: 296,
        w: 230,
        h: 68,
        accent:
          state.match.phase === 'hole_summary' ||
          state.match.phase === 'course_complete'
            ? '#22c55e'
            : '#6366f1',
        onClick: () => {
          if (state.match.phase === 'hole_summary') {
            void h.advanceNextHole?.();
          } else if (state.match.phase === 'course_complete') {
            void h.playAgain?.();
          } else if (state.match.phase === 'playing') {
            h.returnToClubhouse?.();
          } else {
            this.actions.goToBoard();
          }
        },
      },
      {
        id: 'w-exit-vr',
        label: 'Exit VR',
        x: 264,
        y: 296,
        w: 230,
        h: 68,
        accent: '#ef4444',
        onClick: () => void h.toggleXr?.(),
      },
    ];
  }

  private redraw(state: AppUiState): void {
    const m = state.match;
    const sig = [
      state.putting.strokes,
      state.putting.sunk ? '1' : '0',
      m.phase,
      m.holeIndex,
      m.par,
      m.scorecardOpen ? '1' : '0',
      m.isLocalTurn ? '1' : '0',
      m.spectateTargetAlias ?? '',
      m.unfinishedPlayers.length,
      state.settings.handedness,
      state.settings.locomotionMode,
      state.settings.turnMode,
      state.activeRoom ? '1' : '0',
      state.voice.connected ? '1' : '0',
      state.voice.receiveOnly ? '1' : '0',
      state.voice.muted ? '1' : '0',
      state.voice.lastError ?? '',
      this.hoveredButtonId ?? '',
    ].join('|');
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;

    const ctx = this.ctx;
    this.buttons = this.buildButtons(state);

    ctx.fillStyle = '#0d221c';
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.strokeStyle = 'rgba(255,255,255,0.22)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, CANVAS_W - 8, CANVAS_H - 8);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 22px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const header =
      m.phase === 'clubhouse'
        ? `CLUBHOUSE • Strokes: ${state.putting.strokes}`
        : `H${m.holeIndex + 1}/${m.holeCount} • Par ${m.par} • Str ${state.putting.strokes}${
            m.mode === 'turn_based' && !m.isLocalTurn ? ' (Wait)' : ''
          }`;
    ctx.fillText(header, 20, 18);

    for (const b of this.buttons) {
      const hovered = this.hoveredButtonId === b.id;
      ctx.fillStyle = hovered
        ? 'rgba(255,255,255,0.22)'
        : 'rgba(255,255,255,0.09)';
      drawRoundRect(ctx, b.x, b.y, b.w, b.h, 12);
      ctx.fill();

      ctx.strokeStyle = hovered ? '#ffffff' : b.accent;
      ctx.lineWidth = hovered ? 4 : 2.5;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 22px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.label, b.x + b.w * 0.5, b.y + b.h * 0.5);
    }

    // Helpful footer tip for VR sign-in / first-time mic permissions
    ctx.fillStyle = '#94d3b8';
    ctx.font = '16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const footer =
      state.voice.lastError || state.voice.receiveOnly
        ? 'Mic permission needed — tap Exit VR to accept in browser'
        : !state.authUser && state.lobbyAvailable
          ? 'Need Lobby Sign-In? Tap Exit VR to sign in via browser'
          : 'Switch Putter Hand swaps putter & wrist menu hands';
    ctx.fillText(footer, CANVAS_W * 0.5, 392);

    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    this.panelMesh.geometry.dispose();
    (this.panelMesh.material as THREE.Material).dispose();
    this.texture.dispose();
  }
}
