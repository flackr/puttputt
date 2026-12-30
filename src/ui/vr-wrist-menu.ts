import * as THREE from 'three';
import {
  drawBallDesignIcon2D,
  normalizeBallDesign,
} from '../scene/ball-decoration.ts';
import type { XrControllerTracker } from '../input/xr-controllers.ts';
import {
  willReturnToClubhouseLeaveRoom,
  type AppStore,
  type AppUiState,
} from './store.ts';

type FloatingMenuPage = 'main' | 'players' | 'settings';

interface MenuButton {
  id: string;
  label: string;
  sublabel?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  accent: string;
  disabled?: boolean;
  onClick: () => void;
}

const MENU_CANVAS_W = 768;
const MENU_CANVAS_H = 600;
const MENU_PANEL_W = 0.96;
const MENU_PANEL_H = 0.75;
const MENU_SPAWN_DIST = 1.42;

const WRIST_CANVAS_W = 512;
const WRIST_CANVAS_H = 420;
const WRIST_PANEL_W = 0.24;
const WRIST_PANEL_H = 0.197;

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
 * Revamped Single-Controller-Friendly VR HUD & Floating Menu system:
 *  1. **Floating World-Space Menu** toggled via Secondary button (B / Y) on EITHER
 *     controller, featuring Main Controls, **Players & Volume** submenu, and
 *     **VR Settings** submenu (including Grip-to-Putt!).
 *  2. **Non-Interactive Off-Hand Wrist Scorecard** visible when glancing at the
 *     off-hand wrist (displays current hole, strokes, turn state, and live standings).
 *  3. **Floating "⛳ YOUR TURN!" Gaze Banner** for Turn-Based matches.
 */
export class VrWristMenu {
  /** Root container added to scene containing the floating menu + off-hand wrist card */
  readonly group = new THREE.Group();
  readonly floatingMenuGroup = new THREE.Group();
  readonly panelMesh: THREE.Mesh;
  readonly wristInfoGroup = new THREE.Group();
  readonly wristInfoMesh: THREE.Mesh;
  readonly turnBannerGroup = new THREE.Group();

  private readonly store: AppStore;
  private readonly actions: WristMenuActions;
  private readonly controllers: XrControllerTracker;

  private readonly menuCanvas: HTMLCanvasElement;
  private readonly menuCtx: CanvasRenderingContext2D;
  private readonly menuTexture: THREE.CanvasTexture;

  private readonly wristCanvas: HTMLCanvasElement;
  private readonly wristCtx: CanvasRenderingContext2D;
  private readonly wristTexture: THREE.CanvasTexture;

  private readonly laserLine: THREE.Line;
  private readonly turnBannerCanvas: HTMLCanvasElement;
  private readonly turnBannerCtx: CanvasRenderingContext2D | null;
  private readonly turnBannerTexture: THREE.CanvasTexture;
  private turnBannerRemainingSec = 0;
  private readonly raycaster = new THREE.Raycaster();
  private readonly unsubscribe: () => void;

  private menuOpen = false;
  private prevMenuOpen = false;
  private menuPage: FloatingMenuPage = 'main';
  private settingsSubtab: 'controls' | 'audio' = 'controls';
  private playersPageOffset = 0;
  private buttons: MenuButton[] = [];
  private hoveredButtonId: string | null = null;
  private pointerOverMenu = false;
  private lastMenuSignature = '';
  private lastWristSignature = '';
  private prevSecondaryPressed = false;
  private prevSelectPressed = false;

  // Reusable scratch objects (zero per-frame allocations)
  private readonly offPos = new THREE.Vector3();
  private readonly offQuat = new THREE.Quaternion();
  private readonly headPos = new THREE.Vector3();
  private readonly panelNormal = new THREE.Vector3();
  private readonly toHead = new THREE.Vector3();
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly rayMat = new THREE.Matrix4();
  private readonly headDir = new THREE.Vector3();

  constructor(
    store: AppStore,
    actions: WristMenuActions,
    controllers: XrControllerTracker
  ) {
    this.store = store;
    this.actions = actions;
    this.controllers = controllers;
    this.group.name = 'vr-hud-root';

    // 1. Floating World-Space Interactive Menu (B / Y toggle on either hand)
    this.menuCanvas = document.createElement('canvas');
    this.menuCanvas.width = MENU_CANVAS_W;
    this.menuCanvas.height = MENU_CANVAS_H;
    const mCtx = this.menuCanvas.getContext('2d');
    if (!mCtx) {
      throw new Error('Failed to create 2D context for Floating VR Menu');
    }
    this.menuCtx = mCtx;
    this.menuTexture = new THREE.CanvasTexture(this.menuCanvas);
    this.menuTexture.colorSpace = THREE.SRGBColorSpace;
    this.menuTexture.generateMipmaps = false;
    this.menuTexture.minFilter = THREE.LinearFilter;
    this.menuTexture.anisotropy = 1;

    const bezel = new THREE.Mesh(
      new THREE.BoxGeometry(MENU_PANEL_W + 0.036, MENU_PANEL_H + 0.036, 0.018),
      new THREE.MeshLambertMaterial({ color: 0x091614, flatShading: true })
    );
    bezel.position.z = -0.012;
    this.floatingMenuGroup.add(bezel);

    this.panelMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(MENU_PANEL_W, MENU_PANEL_H),
      new THREE.MeshBasicMaterial({
        map: this.menuTexture,
        toneMapped: false,
      })
    );
    this.floatingMenuGroup.add(this.panelMesh);
    this.floatingMenuGroup.name = 'vr-floating-menu';
    this.floatingMenuGroup.visible = false;
    this.group.add(this.floatingMenuGroup);

    // 2. Non-Interactive Off-Hand Wrist Scorecard & Info Display
    this.wristCanvas = document.createElement('canvas');
    this.wristCanvas.width = WRIST_CANVAS_W;
    this.wristCanvas.height = WRIST_CANVAS_H;
    const wCtx = this.wristCanvas.getContext('2d');
    if (!wCtx) {
      throw new Error('Failed to create 2D context for VR Wrist Info');
    }
    this.wristCtx = wCtx;
    this.wristTexture = new THREE.CanvasTexture(this.wristCanvas);
    this.wristTexture.colorSpace = THREE.SRGBColorSpace;
    this.wristTexture.generateMipmaps = false;
    this.wristTexture.minFilter = THREE.LinearFilter;
    this.wristTexture.anisotropy = 1;

    this.wristInfoMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(WRIST_PANEL_W, WRIST_PANEL_H),
      new THREE.MeshBasicMaterial({
        map: this.wristTexture,
        toneMapped: false,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 1,
        depthTest: true,
        depthWrite: true,
      })
    );
    this.wristInfoMesh.position.set(0, 0.08, -0.02);
    this.wristInfoMesh.rotation.x = -0.35;
    this.wristInfoMesh.renderOrder = 44;
    this.wristInfoGroup.add(this.wristInfoMesh);
    this.wristInfoGroup.name = 'vr-offhand-scorecard';
    this.wristInfoGroup.visible = false;
    this.group.add(this.wristInfoGroup);

    // 3. Laser pointer line shown while aiming at the floating VR menu
    const laserPositions = new Float32Array(6);
    const laserGeo = new THREE.BufferGeometry();
    laserGeo.setAttribute('position', new THREE.BufferAttribute(laserPositions, 3));
    const laserMat = new THREE.LineBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.9,
      depthTest: false,
      depthWrite: false,
    });
    this.laserLine = new THREE.Line(laserGeo, laserMat);
    this.laserLine.visible = false;
    this.laserLine.frustumCulled = false;
    this.laserLine.renderOrder = 47;

    // 4. Floating 3D VR gaze notification banner (turn start, host transfer, etc.)
    this.turnBannerCanvas = document.createElement('canvas');
    this.turnBannerCanvas.width = 512;
    this.turnBannerCanvas.height = 128;
    this.turnBannerCtx = this.turnBannerCanvas.getContext('2d');
    this.turnBannerTexture = new THREE.CanvasTexture(this.turnBannerCanvas);
    this.turnBannerTexture.colorSpace = THREE.SRGBColorSpace;
    this.turnBannerTexture.generateMipmaps = false;
    this.turnBannerTexture.minFilter = THREE.LinearFilter;
    this.drawTurnBanner('⛳ YOUR TURN!', '#4ade80');
    const bannerMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.74, 0.185),
      new THREE.MeshBasicMaterial({
        map: this.turnBannerTexture,
        transparent: true,
        toneMapped: false,
        depthTest: false,
      })
    );
    bannerMesh.renderOrder = 32;
    this.turnBannerGroup.name = 'vr-turn-banner';
    this.turnBannerGroup.visible = false;
    this.turnBannerGroup.add(bannerMesh);

    this.unsubscribe = this.store.subscribe((state) => {
      this.redrawFloatingMenu(state);
      this.redrawWristScorecard(state);
    });
  }

  getLaserLine(): THREE.Line {
    return this.laserLine;
  }

  isMenuOpen(): boolean {
    return this.menuOpen;
  }

  closeMenu(): void {
    this.menuOpen = false;
    this.floatingMenuGroup.visible = false;
    this.laserLine.visible = false;
    this.pointerOverMenu = false;
    this.hoveredButtonId = null;
    this.prevSelectPressed = false;
  }

  isPointerOverMenu(): boolean {
    return this.menuOpen && this.pointerOverMenu;
  }

  private syncMenuOpenTutorialSignal(): void {
    if (this.menuOpen === this.prevMenuOpen) return;
    this.prevMenuOpen = this.menuOpen;
    this.store.recordTutorialSignal(
      this.menuOpen ? 'vr_menu_open' : 'vr_menu_close'
    );
  }

  private drawTurnBanner(text: string, accent: string): void {
    const bCtx = this.turnBannerCtx;
    if (!bCtx) return;
    bCtx.clearRect(0, 0, 512, 128);
    drawRoundRect(bCtx, 8, 8, 496, 112, 24);
    bCtx.fillStyle = 'rgba(15, 23, 42, 0.94)';
    bCtx.fill();
    bCtx.lineWidth = 4;
    bCtx.strokeStyle = accent;
    bCtx.stroke();

    bCtx.fillStyle = accent;
    const fontSize = text.length > 22 ? 32 : text.length > 16 ? 40 : 52;
    bCtx.font = `bold ${fontSize}px system-ui, -apple-system, sans-serif`;
    bCtx.textAlign = 'center';
    bCtx.textBaseline = 'middle';
    bCtx.fillText(text.slice(0, 32), 256, 66);
    this.turnBannerTexture.needsUpdate = true;
  }

  showNotification(text: string, accent = '#38bdf8', durationSec = 3.6): void {
    this.drawTurnBanner(text, accent);
    this.turnBannerRemainingSec = Math.max(
      this.turnBannerRemainingSec,
      durationSec
    );
  }

  showTurnNotification(durationSec = 3.2): void {
    this.showNotification('⛳ YOUR TURN!', '#4ade80', durationSec);
  }

  private placeFloatingMenuInFront(camera: THREE.PerspectiveCamera): void {
    camera.getWorldPosition(this.headPos);
    camera.getWorldDirection(this.headDir);
    this.headDir.y = 0;
    if (this.headDir.lengthSq() < 1e-5) {
      this.headDir.set(0, 0, -1);
    } else {
      this.headDir.normalize();
    }
    this.floatingMenuGroup.position.set(
      this.headPos.x + this.headDir.x * MENU_SPAWN_DIST,
      this.headPos.y - 0.08,
      this.headPos.z + this.headDir.z * MENU_SPAWN_DIST
    );
    this.floatingMenuGroup.rotation.set(
      0,
      Math.atan2(-this.headDir.x, -this.headDir.z),
      0
    );
    this.floatingMenuGroup.updateMatrixWorld(true);
  }

  update(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    dt = 0.016,
    suppressInteraction = false
  ): void {
    const session = renderer.xr.getSession();
    if (!renderer.xr.isPresenting || !session) {
      this.floatingMenuGroup.visible = false;
      this.wristInfoGroup.visible = false;
      this.laserLine.visible = false;
      this.turnBannerGroup.visible = false;
      this.turnBannerRemainingSec = 0;
      this.menuOpen = false;
      this.prevMenuOpen = false;
      this.pointerOverMenu = false;
      this.prevSecondaryPressed = false;
      this.prevSelectPressed = false;
      return;
    }

    // 1. Floating "⛳ YOUR TURN!" gaze banner (follows pitch gently so it stays
    //    clearly visible even when looking down at your ball on a new tee!)
    if (this.turnBannerRemainingSec > 0) {
      this.turnBannerRemainingSec = Math.max(0, this.turnBannerRemainingSec - dt);
      camera.getWorldPosition(this.headPos);
      camera.getWorldDirection(this.headDir);
      const horizLen = Math.hypot(this.headDir.x, this.headDir.z);
      const hx = horizLen > 1e-4 ? this.headDir.x / horizLen : 0;
      const hz = horizLen > 1e-4 ? this.headDir.z / horizLen : -1;
      const clampedPitchY = Math.max(-0.55, Math.min(0.28, this.headDir.y));
      this.turnBannerGroup.position.set(
        this.headPos.x + hx * 1.4,
        this.headPos.y + clampedPitchY * 1.05 + 0.12,
        this.headPos.z + hz * 1.4
      );
      this.turnBannerGroup.rotation.set(0, Math.atan2(-hx, -hz), 0);
      this.turnBannerGroup.visible = this.turnBannerRemainingSec > 0;
    } else {
      this.turnBannerGroup.visible = false;
    }

    const state = this.store.getState();
    const activeHand = state.settings.handedness;
    const offHandSide = activeHand === 'right' ? 'left' : 'right';
    const leftTracked = this.controllers.getHand('left');
    const rightTracked = this.controllers.getHand('right');
    const domTracked = activeHand === 'right' ? rightTracked : leftTracked;
    const offTracked = offHandSide === 'right' ? rightTracked : leftTracked;

    // 2. Secondary button (B / Y, buttons[5]) on EITHER controller toggles the Floating VR Menu!
    const secondaryNow = Boolean(
      leftTracked?.inputSource.gamepad?.buttons[5]?.pressed ||
        rightTracked?.inputSource.gamepad?.buttons[5]?.pressed
    );
    if (secondaryNow && !this.prevSecondaryPressed) {
      this.menuOpen = !this.menuOpen;
      if (this.menuOpen) {
        this.menuPage = 'main';
        this.playersPageOffset = 0;
        this.hoveredButtonId = null;
        this.placeFloatingMenuInFront(camera);
        this.redrawFloatingMenu(state);
      }
    }
    this.prevSecondaryPressed = secondaryNow;
    this.floatingMenuGroup.visible = this.menuOpen;
    this.syncMenuOpenTutorialSignal();

    // 3. Non-interactive Off-Hand Wrist Scorecard (visible when looking at off-hand wrist)
    if (offTracked) {
      const offCtrl = offTracked.controller;
      offCtrl.getWorldPosition(this.offPos);
      offCtrl.getWorldQuaternion(this.offQuat);
      this.wristInfoGroup.position.copy(this.offPos);
      this.wristInfoGroup.quaternion.copy(this.offQuat);
      this.wristInfoGroup.updateMatrixWorld(true);

      camera.getWorldPosition(this.headPos);
      this.panelNormal
        .set(0, 0, 1)
        .applyQuaternion(this.wristInfoMesh.getWorldQuaternion(this.offQuat))
        .normalize();
      this.wristInfoMesh.getWorldPosition(this.offPos);
      this.toHead.subVectors(this.headPos, this.offPos);
      const distToHead = this.toHead.length();
      if (distToHead > 1e-4) this.toHead.divideScalar(distToHead);

      const lookingAtWrist =
        distToHead < 0.88 && this.panelNormal.dot(this.toHead) > 0.45;
      this.wristInfoGroup.visible = lookingAtWrist;
    } else {
      this.wristInfoGroup.visible = false;
    }

    // 4. Interactive raycast onto the Floating VR Menu (works with single or dual controllers!)
    if (!this.menuOpen || suppressInteraction) {
      this.laserLine.visible = false;
      this.pointerOverMenu = false;
      this.prevSelectPressed = false;
      return;
    }

    // Prefer active putting hand, fall back to whichever controller is tracked or hitting menu
    const candidates = [domTracked, offTracked].filter(
      (c): c is NonNullable<typeof c> => Boolean(c)
    );
    let hitBtn: MenuButton | null = null;
    let hitAnyMenu = false;
    let activeTriggerNow = false;

    for (const cand of candidates) {
      const ctrl = cand.controller;
      ctrl.getWorldPosition(this.rayOrigin);
      this.rayMat.extractRotation(ctrl.matrixWorld);
      this.rayDir.set(0, 0, -1).applyMatrix4(this.rayMat).normalize();

      this.raycaster.set(this.rayOrigin, this.rayDir);
      const hits = this.raycaster.intersectObject(this.panelMesh, false);
      if (hits.length > 0 && hits[0].uv && hits[0].distance < 3.6) {
        hitAnyMenu = true;
        activeTriggerNow = Boolean(
          cand.inputSource.gamepad?.buttons[0]?.pressed
        );
        const posAttr = this.laserLine.geometry.attributes
          .position as THREE.BufferAttribute;
        posAttr.setXYZ(0, this.rayOrigin.x, this.rayOrigin.y, this.rayOrigin.z);
        posAttr.setXYZ(1, hits[0].point.x, hits[0].point.y, hits[0].point.z);
        posAttr.needsUpdate = true;
        this.laserLine.visible = true;

        const cx = hits[0].uv.x * MENU_CANVAS_W;
        const cy = (1 - hits[0].uv.y) * MENU_CANVAS_H;
        for (const b of this.buttons) {
          if (
            !b.disabled &&
            cx >= b.x &&
            cx <= b.x + b.w &&
            cy >= b.y &&
            cy <= b.y + b.h
          ) {
            hitBtn = b;
            break;
          }
        }
        break;
      }
    }

    this.pointerOverMenu = hitAnyMenu;
    if (!hitAnyMenu) {
      this.laserLine.visible = false;
    }

    const nextHover = hitBtn?.id ?? null;
    if (nextHover !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHover;
      this.redrawFloatingMenu(state);
    }

    if (hitBtn && activeTriggerNow && !this.prevSelectPressed) {
      this.prevSelectPressed = true;
      hitBtn.onClick();
      this.floatingMenuGroup.visible = this.menuOpen;
      this.syncMenuOpenTutorialSignal();
      this.redrawFloatingMenu(this.store.getState());
      return;
    }
    this.prevSelectPressed = activeTriggerNow;
  }

  private buildMenuButtons(state: AppUiState): MenuButton[] {
    if (this.menuPage === 'players') {
      return this.buildPlayersSubmenuButtons(state);
    }
    if (this.menuPage === 'settings') {
      return this.buildSettingsSubmenuButtons(state);
    }
    return this.buildMainMenuButtons(state);
  }

  private buildMainMenuButtons(state: AppUiState): MenuButton[] {
    const h = this.store.getHandlers();
    const m = state.match;
    const inClubhouse = m.phase === 'clubhouse';
    const canSpectate =
      (state.putting.sunk ||
        (m.mode === 'turn_based' && !m.isLocalTurn)) &&
      m.phase === 'playing' &&
      m.unfinishedPlayers.length > 0;
    const spectateName = m.spectateTargetAlias
      ? m.spectateTargetAlias.slice(0, 11)
      : 'Player';
    const canSwitchHole =
      !inClubhouse &&
      m.holeCount > 1 &&
      (!m.isMultiplayer ||
        Boolean(state.activeRoom?.isHost) ||
        (state.activeRoom?.players.length ?? 0) <= 1);
    const peerCount = state.voice.participants.length;
    const playerCount = state.activeRoom?.players.length ?? 1;
    const willLeaveRoom = willReturnToClubhouseLeaveRoom(state);
    const canResetBall =
      !inClubhouse &&
      !state.putting.sunk &&
      state.putting.canResetBall &&
      (m.isLocalTurn || m.mode !== 'turn_based');

    const list: MenuButton[] = [
      {
        id: 'm-close',
        label: '✕ Close',
        x: 616,
        y: 22,
        w: 126,
        h: 52,
        accent: '#94a3b8',
        onClick: () => {
          this.menuOpen = false;
        },
      },
      {
        id: 'm-snap',
        label: canSpectate ? `👀 Watch ${spectateName}` : '⛳ Snap to Ball',
        sublabel: 'Or press A / X button',
        x: 26,
        y: 106,
        w: 348,
        h: 82,
        accent: canSpectate ? '#38bdf8' : '#22c55e',
        onClick: () => {
          this.menuOpen = false;
          if (canSpectate && this.actions.spectateActivePlayer) {
            this.actions.spectateActivePlayer();
          } else {
            this.actions.snapToBall();
          }
        },
      },
      {
        id: 'm-score-or-tee',
        label: inClubhouse
          ? '↺ Reset to Tee'
          : m.scorecardOpen
            ? '📋 Hide Scorecard'
            : '📋 Scorecard',
        sublabel: inClubhouse
          ? 'Drop ball on practice tee'
          : `Hole ${m.holeIndex + 1}/${m.holeCount} • Par ${m.par}`,
        x: 394,
        y: 106,
        w: 348,
        h: 82,
        accent: '#38bdf8',
        onClick: () => {
          if (inClubhouse) {
            h.resetBallToTee?.();
            this.menuOpen = false;
          } else {
            h.toggleScorecard?.();
            this.menuOpen = false;
          }
        },
      },
      {
        id: 'm-players',
        label: `👥 Players & Volume`,
        sublabel: state.activeRoom
          ? `${playerCount} in room • ${peerCount} voice peer${peerCount === 1 ? '' : 's'}`
          : 'Solo Mode (Voice & Audio)',
        x: 26,
        y: 204,
        w: 348,
        h: 82,
        accent: '#10b981',
        onClick: () => {
          this.menuPage = 'players';
          this.playersPageOffset = 0;
          this.hoveredButtonId = null;
        },
      },
      {
        id: 'm-settings',
        label: '⚙ VR Settings',
        sublabel: `Grip Putt: ${state.settings.gripToPutt ? 'ON' : 'OFF'} • ${state.settings.locomotionMode === 'smooth_walk' ? 'Walk' : 'Teleport'}`,
        x: 394,
        y: 204,
        w: 348,
        h: 82,
        accent: '#a855f7',
        onClick: () => {
          this.menuPage = 'settings';
          this.hoveredButtonId = null;
        },
      },
    ];

    if (inClubhouse) {
      list.push(
        {
          id: 'm-voice',
          label: !state.activeRoom
            ? '🎙 Voice (No Room)'
            : state.voice.connected
              ? state.voice.receiveOnly
                ? '🎧 Listen-Only'
                : state.voice.muted
                  ? '🔇 Unmute Mic'
                  : '🎙 Mute Mic'
              : '🎙 Join Voice',
          x: 26,
          y: 304,
          w: 716,
          h: 72,
          accent: state.voice.connected ? '#10b981' : '#0ea5e9',
          disabled: !state.activeRoom,
          onClick: () => {
            if (!state.activeRoom) return;
            if (state.voice.connected) {
              h.toggleVoiceMute?.();
            } else {
              void h.connectVoice?.(false);
            }
          },
        }
      );
    } else if (state.replay.active && state.replay.kind === 'match') {
      const r = state.replay;
      const curHolePos = r.holeNumbers.indexOf(r.holeIndex);
      list.push(
        {
          id: 'm-rep-prev',
          label: '⏮ Shot',
          x: 26,
          y: 304,
          w: 132,
          h: 72,
          accent: '#38bdf8',
          disabled: r.shotIndex <= 0,
          onClick: () => {
            h.stepReplayShot?.(-1);
          },
        },
        {
          id: 'm-rep-play',
          label: r.finished ? '↻' : r.paused ? '▶' : '⏸',
          x: 168,
          y: 304,
          w: 94,
          h: 72,
          accent: '#22c55e',
          onClick: () => {
            if (r.finished) {
              h.restartMatchReplay?.();
            } else {
              h.toggleReplayPause?.();
            }
          },
        },
        {
          id: 'm-rep-next',
          label: 'Shot ⏭',
          x: 272,
          y: 304,
          w: 132,
          h: 72,
          accent: '#38bdf8',
          disabled: r.shotIndex >= r.totalShots - 1,
          onClick: () => {
            h.stepReplayShot?.(1);
          },
        },
        {
          id: 'm-rep-speed',
          label: `⏩ ${r.playbackSpeed}×`,
          x: 414,
          y: 304,
          w: 122,
          h: 72,
          accent: '#a855f7',
          onClick: () => {
            h.cycleReplaySpeed?.();
          },
        },
        {
          id: 'm-rep-prev-hole',
          label: '◀ H',
          x: 546,
          y: 304,
          w: 94,
          h: 72,
          accent: '#f59e0b',
          disabled: curHolePos <= 0,
          onClick: () => {
            if (curHolePos > 0) {
              h.stepReplayHole?.(-1);
            }
          },
        },
        {
          id: 'm-rep-next-hole',
          label: 'H ▶',
          x: 648,
          y: 304,
          w: 94,
          h: 72,
          accent: '#f59e0b',
          disabled:
            curHolePos < 0 || curHolePos >= r.holeNumbers.length - 1,
          onClick: () => {
            if (curHolePos >= 0 && curHolePos < r.holeNumbers.length - 1) {
              h.stepReplayHole?.(1);
            }
          },
        }
      );
    } else if (state.replay.active) {
      const watchSuffix =
        state.replay.watchingCount > 0
          ? ` (👁 ${state.replay.watchingCount} watching)`
          : '';
      list.push({
        id: 'm-skip-replay',
        label: `⏭ Skip Shot Replay${watchSuffix}`,
        x: 26,
        y: 304,
        w: 716,
        h: 72,
        accent: '#38bdf8',
        onClick: () => {
          this.menuOpen = false;
          h.skipReplay?.();
        },
      });
    } else if (state.replay.pendingSharedReplay) {
      const pending = state.replay.pendingSharedReplay;
      const shortAlias = pending.requestedByAlias.slice(0, 12);
      list.push(
        {
          id: 'm-watch-pending-replay',
          label: `🎬 Watch ${shortAlias}'s Replay`,
          x: 26,
          y: 304,
          w: 520,
          h: 72,
          accent: '#38bdf8',
          onClick: () => {
            this.menuOpen = false;
            h.watchPendingSharedReplay?.();
          },
        },
        {
          id: 'm-dismiss-pending-replay',
          label: '✕ Dismiss',
          x: 558,
          y: 304,
          w: 184,
          h: 72,
          accent: '#64748b',
          onClick: () => {
            h.dismissPendingSharedReplay?.();
          },
        }
      );
    } else if (m.phase === 'hole_summary' || m.phase === 'course_complete') {
      list.push(
        {
          id: 'm-replay-shot',
          label: '🎬 Replay Shot',
          x: 26,
          y: 304,
          w: 348,
          h: 72,
          accent: '#38bdf8',
          disabled: !state.replay.canReplayLastShot,
          onClick: () => {
            if (!state.replay.canReplayLastShot) return;
            h.replayLastShot?.();
            this.menuOpen = false;
          },
        },
        {
          id: 'm-save-replay',
          label: '💾 Save Replay',
          x: 394,
          y: 304,
          w: 348,
          h: 72,
          accent: '#a855f7',
          disabled: !state.replay.canSaveReplay,
          onClick: () => {
            if (!state.replay.canSaveReplay) return;
            h.saveMatchReplay?.();
            this.menuOpen = false;
          },
        }
      );
    } else if (canSwitchHole) {
      list.push(
        {
          id: 'm-reset-safe',
          label: state.putting.resetIsFree ? '↺ Reset (Free)' : '↺ Reset (+1)',
          x: 26,
          y: 304,
          w: 170,
          h: 72,
          accent: '#f97316',
          disabled: !canResetBall,
          onClick: () => {
            if (!canResetBall) return;
            h.resetBallToLastSafe?.();
            this.menuOpen = false;
          },
        },
        {
          id: 'm-replay-shot',
          label: '🎬 Replay',
          x: 208,
          y: 304,
          w: 170,
          h: 72,
          accent: '#38bdf8',
          disabled: !state.replay.canReplayLastShot,
          onClick: () => {
            if (!state.replay.canReplayLastShot) return;
            h.replayLastShot?.();
            this.menuOpen = false;
          },
        },
        {
          id: 'm-prev-hole',
          label: '◀ Hole',
          x: 390,
          y: 304,
          w: 170,
          h: 72,
          accent: '#38bdf8',
          disabled: m.holeIndex <= 0,
          onClick: () => {
            if (m.holeIndex > 0) {
              void h.jumpToHole?.(m.holeIndex - 1);
              this.menuOpen = false;
            }
          },
        },
        {
          id: 'm-next-hole',
          label: 'Hole ▶',
          x: 572,
          y: 304,
          w: 170,
          h: 72,
          accent: '#38bdf8',
          disabled: m.holeIndex >= m.holeCount - 1,
          onClick: () => {
            if (m.holeIndex < m.holeCount - 1) {
              void h.jumpToHole?.(m.holeIndex + 1);
              this.menuOpen = false;
            }
          },
        }
      );
    } else if (m.phase === 'playing') {
      list.push(
        {
          id: 'm-reset-safe',
          label: state.putting.resetIsFree
            ? '↺ Reset Lie (Free)'
            : '↺ Reset Lie (+1)',
          x: 26,
          y: 304,
          w: 348,
          h: 72,
          accent: '#f97316',
          disabled: !canResetBall,
          onClick: () => {
            if (!canResetBall) return;
            h.resetBallToLastSafe?.();
            this.menuOpen = false;
          },
        },
        {
          id: 'm-replay-shot',
          label: '🎬 Replay Shot',
          x: 394,
          y: 304,
          w: 348,
          h: 72,
          accent: '#38bdf8',
          disabled: !state.replay.canReplayLastShot,
          onClick: () => {
            if (!state.replay.canReplayLastShot) return;
            h.replayLastShot?.();
            this.menuOpen = false;
          },
        }
      );
    }

    // Bottom navigation & Exit VR row
    list.push(
      {
        id: 'm-board',
        label:
          state.replay.active && state.replay.kind === 'match'
            ? '✕ Exit Replay'
            : m.phase === 'hole_summary'
              ? '▶ Next Hole'
              : m.phase === 'course_complete'
                ? '↻ Play Again'
                : m.phase === 'playing'
                  ? willLeaveRoom
                    ? '🚪 Leave'
                    : '🏠 Clubhouse'
                  : '📋 Go to Board',
        x: 26,
        y: 396,
        w: 348,
        h: 76,
        accent:
          state.replay.active && state.replay.kind === 'match'
            ? '#f97316'
            : m.phase === 'hole_summary' || m.phase === 'course_complete'
              ? '#22c55e'
              : m.phase === 'playing' && willLeaveRoom
                ? '#f97316'
                : '#6366f1',
        onClick: () => {
          this.menuOpen = false;
          if (state.replay.active && state.replay.kind === 'match') {
            h.exitMatchReplay?.();
          } else if (m.phase === 'hole_summary') {
            void h.advanceNextHole?.();
          } else if (m.phase === 'course_complete') {
            void h.playAgain?.();
          } else if (m.phase === 'playing') {
            h.returnToClubhouse?.();
          } else {
            this.actions.goToBoard();
          }
        },
      },
      {
        id: 'm-exit-vr',
        label: '🚪 Exit VR',
        x: 394,
        y: 396,
        w: 348,
        h: 76,
        accent: '#ef4444',
        onClick: () => {
          this.menuOpen = false;
          void h.toggleXr?.();
        },
      }
    );

    return list;
  }

  private buildPlayersSubmenuButtons(state: AppUiState): MenuButton[] {
    const h = this.store.getHandlers();
    const list: MenuButton[] = [
      {
        id: 'p-back',
        label: '← Back',
        x: 26,
        y: 22,
        w: 132,
        h: 52,
        accent: '#38bdf8',
        onClick: () => {
          this.menuPage = 'main';
          this.hoveredButtonId = null;
        },
      },
      {
        id: 'p-close',
        label: '✕ Close',
        x: 616,
        y: 22,
        w: 126,
        h: 52,
        accent: '#94a3b8',
        onClick: () => {
          this.menuOpen = false;
        },
      },
    ];

    // Top Audio Bar: Voice Join/Mute, Spatial Toggle, Master Volume -/+
    const masterPct = Math.round(state.settings.voiceMasterVolume * 100);
    list.push(
      {
        id: 'p-mic',
        label: !state.activeRoom
          ? 'No Room'
          : !state.voice.connected
            ? '🎙 Join Voice'
            : state.voice.receiveOnly
              ? '🎧 Listen-Only'
              : state.voice.muted
                ? '🔇 Unmute'
                : '🎙 Mute Mic',
        x: 26,
        y: 96,
        w: 224,
        h: 60,
        accent: state.voice.connected ? '#10b981' : '#0ea5e9',
        disabled: !state.activeRoom,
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
        id: 'p-spatial',
        label:
          state.settings.spatialVoiceMode === 'spatial'
            ? 'My Audio: Spatial'
            : 'My Audio: Global',
        x: 264,
        y: 96,
        w: 228,
        h: 60,
        accent: '#6366f1',
        onClick: () => {
          const next =
            state.settings.spatialVoiceMode === 'spatial'
              ? 'global'
              : 'spatial';
          h.updateSettings?.({ spatialVoiceMode: next });
        },
      },
      {
        id: 'p-master-down',
        label: '−',
        x: 506,
        y: 96,
        w: 64,
        h: 60,
        accent: '#f59e0b',
        onClick: () =>
          h.updateSettings?.({
            voiceMasterVolume: Math.max(
              0,
              Number((state.settings.voiceMasterVolume - 0.15).toFixed(2))
            ),
          }),
      },
      {
        id: 'p-master-up',
        label: '+',
        x: 678,
        y: 96,
        w: 64,
        h: 60,
        accent: '#f59e0b',
        onClick: () =>
          h.updateSettings?.({
            voiceMasterVolume: Math.min(
              2,
              Number((state.settings.voiceMasterVolume + 0.15).toFixed(2))
            ),
          }),
      }
    );
    // Keep reference so TypeScript doesn't warn on masterPct (drawn on canvas)
    void masterPct;

    // Connected Players list (remote peers with per-player volume & mute controls)
    const remotePlayers = this.getRemotePlayersWithAudio(state);
    const pageSize = 4;
    const maxOffset = Math.max(0, remotePlayers.length - pageSize);
    if (this.playersPageOffset > maxOffset) {
      this.playersPageOffset = maxOffset;
    }
    const visible = remotePlayers.slice(
      this.playersPageOffset,
      this.playersPageOffset + pageSize
    );

    const isRoomHost = Boolean(state.activeRoom?.isHost);
    visible.forEach((peer, idx) => {
      const rowY = 184 + idx * 82;
      if (isRoomHost) {
        list.push({
          id: `peer-make-host-${peer.clientId}`,
          label: '👑 Host',
          x: 304,
          y: rowY,
          w: 116,
          h: 62,
          accent: '#eab308',
          onClick: () => {
            void h.transferHost?.(peer.clientId);
          },
        });
      }
      list.push(
        {
          id: `peer-vol-down-${peer.clientId}`,
          label: '−',
          x: 432,
          y: rowY,
          w: 64,
          h: 62,
          accent: '#38bdf8',
          onClick: () => {
            const next = Math.max(0, Number((peer.volume - 0.15).toFixed(2)));
            h.setPeerVolume?.(peer.clientId, next);
          },
        },
        {
          id: `peer-vol-up-${peer.clientId}`,
          label: '+',
          x: 590,
          y: rowY,
          w: 64,
          h: 62,
          accent: '#38bdf8',
          onClick: () => {
            const next = Math.min(2, Number((peer.volume + 0.15).toFixed(2)));
            h.setPeerVolume?.(peer.clientId, next);
          },
        },
        {
          id: `peer-mute-${peer.clientId}`,
          label: peer.muted ? '🔇' : '🔊',
          x: 666,
          y: rowY,
          w: 76,
          h: 62,
          accent: peer.muted ? '#ef4444' : '#10b981',
          onClick: () => {
            h.togglePeerMute?.(peer.clientId, !peer.muted);
          },
        }
      );
    });

    if (remotePlayers.length > pageSize) {
      list.push(
        {
          id: 'p-prev-page',
          label: '◀ More',
          x: 26,
          y: 522,
          w: 160,
          h: 52,
          accent: '#38bdf8',
          disabled: this.playersPageOffset <= 0,
          onClick: () => {
            this.playersPageOffset = Math.max(0, this.playersPageOffset - pageSize);
          },
        },
        {
          id: 'p-next-page',
          label: 'More ▶',
          x: 582,
          y: 522,
          w: 160,
          h: 52,
          accent: '#38bdf8',
          disabled: this.playersPageOffset + pageSize >= remotePlayers.length,
          onClick: () => {
            this.playersPageOffset = Math.min(
              maxOffset,
              this.playersPageOffset + pageSize
            );
          },
        }
      );
    }

    return list;
  }

  private buildSettingsSubmenuButtons(state: AppUiState): MenuButton[] {
    const h = this.store.getHandlers();
    const s = state.settings;
    const shadowCycle: Array<'off' | 'low' | 'high'> = ['off', 'low', 'high'];
    const nextShadow =
      shadowCycle[(shadowCycle.indexOf(s.shadowQuality) + 1) % shadowCycle.length];

    const headerButtons: MenuButton[] = [
      {
        id: 's-back',
        label: '← Back',
        x: 26,
        y: 22,
        w: 132,
        h: 52,
        accent: '#38bdf8',
        onClick: () => {
          this.menuPage = 'main';
          this.hoveredButtonId = null;
        },
      },
      {
        id: 's-close',
        label: '✕ Close',
        x: 616,
        y: 22,
        w: 126,
        h: 52,
        accent: '#94a3b8',
        onClick: () => {
          this.menuOpen = false;
        },
      },
      {
        id: 's-tab-controls',
        label: '🎮 Controls',
        x: 26,
        y: 96,
        w: 348,
        h: 56,
        accent: this.settingsSubtab === 'controls' ? '#22c55e' : '#475569',
        onClick: () => {
          this.settingsSubtab = 'controls';
          this.hoveredButtonId = null;
        },
      },
      {
        id: 's-tab-audio',
        label: '🔊 Audio & Music',
        x: 394,
        y: 96,
        w: 348,
        h: 56,
        accent: this.settingsSubtab === 'audio' ? '#22c55e' : '#475569',
        onClick: () => {
          this.settingsSubtab = 'audio';
          this.hoveredButtonId = null;
        },
      },
    ];

    if (this.settingsSubtab === 'audio') {
      return [
        ...headerButtons,
        // Game SFX Volume row (y = 166)
        {
          id: 's-sfx-down',
          label: '−',
          x: 432,
          y: 166,
          w: 76,
          h: 58,
          accent: '#10b981',
          onClick: () =>
            h.updateSettings?.({
              sfxVolume: Math.max(0, Number((s.sfxVolume - 0.1).toFixed(2))),
            }),
        },
        {
          id: 's-sfx-up',
          label: '+',
          x: 666,
          y: 166,
          w: 76,
          h: 58,
          accent: '#10b981',
          onClick: () =>
            h.updateSettings?.({
              sfxVolume: Math.min(1, Number((s.sfxVolume + 0.1).toFixed(2))),
            }),
        },
        // Ambient Volume row (y = 236)
        {
          id: 's-ambient-down',
          label: '−',
          x: 432,
          y: 236,
          w: 76,
          h: 58,
          accent: '#38bdf8',
          onClick: () =>
            h.updateSettings?.({
              ambientVolume: Math.max(
                0,
                Number((s.ambientVolume - 0.1).toFixed(2))
              ),
            }),
        },
        {
          id: 's-ambient-up',
          label: '+',
          x: 666,
          y: 236,
          w: 76,
          h: 58,
          accent: '#38bdf8',
          onClick: () =>
            h.updateSettings?.({
              ambientVolume: Math.min(
                1,
                Number((s.ambientVolume + 0.1).toFixed(2))
              ),
            }),
        },
        // Music Volume row (y = 306)
        {
          id: 's-music-down',
          label: '−',
          x: 432,
          y: 306,
          w: 76,
          h: 58,
          accent: '#a855f7',
          onClick: () =>
            h.updateSettings?.({
              musicVolume: Math.max(
                0,
                Number((s.musicVolume - 0.1).toFixed(2))
              ),
            }),
        },
        {
          id: 's-music-up',
          label: '+',
          x: 666,
          y: 306,
          w: 76,
          h: 58,
          accent: '#a855f7',
          onClick: () =>
            h.updateSettings?.({
              musicVolume: Math.min(
                1,
                Number((s.musicVolume + 0.1).toFixed(2))
              ),
            }),
        },
        // Spatial Voice + Voice Input Mode side-by-side (y = 376)
        {
          id: 's-spatial-voice',
          label:
            s.spatialVoiceMode === 'spatial'
              ? 'Voice: 3D Spatial'
              : 'Voice: Global',
          sublabel: 'Personal spatial mix',
          x: 26,
          y: 376,
          w: 348,
          h: 68,
          accent: '#6366f1',
          onClick: () =>
            h.updateSettings?.({
              spatialVoiceMode:
                s.spatialVoiceMode === 'spatial' ? 'global' : 'spatial',
            }),
        },
        {
          id: 's-voice-mode',
          label:
            s.voiceMode === 'open'
              ? 'Mic: Open Mic'
              : s.voiceVadMode === 'auto'
                ? 'Mic: Auto VAD'
                : 'Mic: Manual VAD',
          sublabel: 'Tap to switch gating',
          x: 394,
          y: 376,
          w: 348,
          h: 68,
          accent: '#0ea5e9',
          onClick: () => {
            if (s.voiceMode === 'open') {
              h.updateSettings?.({
                voiceMode: 'voice-activity',
                voiceVadMode: 'auto',
              });
            } else if (s.voiceVadMode === 'auto') {
              h.updateSettings?.({ voiceVadMode: 'manual' });
            } else {
              h.updateSettings?.({ voiceMode: 'open' });
            }
          },
        },
        // Mic VAD Threshold row (y = 456)
        {
          id: 's-vad-down',
          label: '−',
          x: 432,
          y: 456,
          w: 76,
          h: 58,
          accent: '#22c55e',
          disabled: s.voiceMode === 'open',
          onClick: () => {
            if (s.voiceMode === 'open') return;
            h.updateSettings?.({
              voiceVadMode: 'manual',
              voiceVadThreshold: Math.max(
                0.001,
                Number((s.voiceVadThreshold - 0.005).toFixed(3))
              ),
            });
          },
        },
        {
          id: 's-vad-up',
          label: '+',
          x: 666,
          y: 456,
          w: 76,
          h: 58,
          accent: '#22c55e',
          disabled: s.voiceMode === 'open',
          onClick: () => {
            if (s.voiceMode === 'open') return;
            h.updateSettings?.({
              voiceVadMode: 'manual',
              voiceVadThreshold: Math.min(
                0.35,
                Number((s.voiceVadThreshold + 0.005).toFixed(3))
              ),
            });
          },
        },
      ];
    }

    return [
      ...headerButtons,
      {
        id: 's-grip-putt',
        label: s.gripToPutt ? 'Grip to Putt: ON' : 'Grip to Putt: OFF',
        sublabel: s.gripToPutt
          ? 'Hold grip to show & swing putter'
          : 'Putter always visible & ready',
        x: 26,
        y: 170,
        w: 716,
        h: 74,
        accent: s.gripToPutt ? '#22c55e' : '#06b6d4',
        onClick: () => h.updateSettings?.({ gripToPutt: !s.gripToPutt }),
      },
      {
        id: 's-move',
        label:
          s.locomotionMode === 'smooth_walk'
            ? 'Movement: Smooth Walk'
            : 'Movement: Teleport',
        sublabel: 'Forward on either stick',
        x: 26,
        y: 258,
        w: 348,
        h: 74,
        accent: '#a855f7',
        onClick: () =>
          h.updateSettings?.({
            locomotionMode:
              s.locomotionMode === 'smooth_walk' ? 'teleport' : 'smooth_walk',
          }),
      },
      {
        id: 's-turn',
        label:
          s.turnMode === 'snap'
            ? 'Turn: Snap'
            : s.turnMode === 'smooth'
              ? 'Turn: Smooth'
              : 'Turn: Off (Strafe)',
        sublabel:
          s.turnMode === 'off'
            ? 'Stick sides walk sideways'
            : 'Push stick far left/right to turn',
        x: 394,
        y: 258,
        w: 348,
        h: 74,
        accent: '#f59e0b',
        onClick: () =>
          h.updateSettings?.({
            turnMode:
              s.turnMode === 'snap'
                ? 'smooth'
                : s.turnMode === 'smooth'
                  ? 'off'
                  : 'snap',
          }),
      },
      {
        id: 's-snap-deg',
        label: `Snap Angle: ${s.snapTurnDeg}°`,
        x: 26,
        y: 346,
        w: 348,
        h: 66,
        accent: '#f59e0b',
        disabled: s.turnMode !== 'snap',
        onClick: () => {
          if (s.turnMode !== 'snap') return;
          h.updateSettings?.({
            snapTurnDeg: s.snapTurnDeg === 30 ? 45 : 30,
          });
        },
      },
      {
        id: 's-shadows',
        label: `Shadows: ${s.shadowQuality.toUpperCase()}`,
        x: 394,
        y: 346,
        w: 348,
        h: 66,
        accent: '#38bdf8',
        onClick: () => h.updateSettings?.({ shadowQuality: nextShadow }),
      },
      // Walk Speed row
      {
        id: 's-speed-down',
        label: '−',
        x: 26,
        y: 428,
        w: 96,
        h: 66,
        accent: '#a855f7',
        onClick: () =>
          h.updateSettings?.({
            walkSpeed: Math.max(1.5, Number((s.walkSpeed - 0.3).toFixed(1))),
          }),
      },
      {
        id: 's-speed-up',
        label: '+',
        x: 646,
        y: 428,
        w: 96,
        h: 66,
        accent: '#a855f7',
        onClick: () =>
          h.updateSettings?.({
            walkSpeed: Math.min(4.5, Number((s.walkSpeed + 0.3).toFixed(1))),
          }),
      },
      {
        id: 's-rotate-platform',
        label: `Platform Turn: ${s.rotateWithMovingPlatform ? 'ON' : 'OFF'}`,
        x: 26,
        y: 508,
        w: 228,
        h: 64,
        accent: s.rotateWithMovingPlatform ? '#22c55e' : '#64748b',
        onClick: () =>
          h.updateSettings?.({
            rotateWithMovingPlatform: !s.rotateWithMovingPlatform,
          }),
      },
      {
        id: 's-vr-xray',
        label: `Ball X-Ray: ${s.vrOcclusionXray ? 'ON' : 'OFF'}`,
        x: 270,
        y: 508,
        w: 228,
        h: 64,
        accent: s.vrOcclusionXray ? '#38bdf8' : '#64748b',
        onClick: () =>
          h.updateSettings?.({
            vrOcclusionXray: !s.vrOcclusionXray,
          }),
      },
      {
        id: 's-replay-tut',
        label: '🎓 Tutorial',
        x: 514,
        y: 508,
        w: 228,
        h: 64,
        accent: '#38bdf8',
        onClick: () => {
          this.menuOpen = false;
          this.floatingMenuGroup.visible = false;
          this.store.restartTutorial();
        },
      },
    ];
  }

  private getRemotePlayersWithAudio(state: AppUiState): Array<{
    clientId: string;
    alias: string;
    avatarColor: string;
    volume: number;
    muted: boolean;
    speaking: boolean;
    inVoice: boolean;
  }> {
    const room = state.activeRoom;
    const voiceMap = new Map(
      state.voice.participants.map((p) => [p.clientId, p])
    );
    const out: Array<{
      clientId: string;
      alias: string;
      avatarColor: string;
      volume: number;
      muted: boolean;
      speaking: boolean;
      inVoice: boolean;
    }> = [];
    const seen = new Set<string>();

    if (room) {
      for (const pl of room.players) {
        if (pl.clientId === room.localClientId) continue;
        seen.add(pl.clientId);
        const vp = voiceMap.get(pl.clientId);
        out.push({
          clientId: pl.clientId,
          alias: pl.alias || 'Player',
          avatarColor: pl.avatarColor || '#38bdf8',
          volume: vp?.volume ?? 1.0,
          muted: Boolean(vp?.muted),
          speaking: Boolean(vp?.speaking),
          inVoice: Boolean(vp),
        });
      }
    }
    for (const vp of state.voice.participants) {
      if (seen.has(vp.clientId)) continue;
      out.push({
        clientId: vp.clientId,
        alias: vp.alias || 'Player',
        avatarColor: '#38bdf8',
        volume: vp.volume,
        muted: vp.muted,
        speaking: vp.speaking,
        inVoice: true,
      });
    }
    return out;
  }

  private redrawFloatingMenu(state: AppUiState): void {
    const m = state.match;
    const remotePlayers = this.getRemotePlayersWithAudio(state);
    const sig = [
      this.menuPage,
      this.settingsSubtab,
      this.playersPageOffset,
      this.hoveredButtonId ?? '',
      state.putting.strokes,
      state.putting.sunk ? '1' : '0',
      state.putting.canResetBall ? '1' : '0',
      state.putting.resetIsFree ? '1' : '0',
      m.phase,
      m.holeIndex,
      m.holeCount,
      m.par,
      m.scorecardOpen ? '1' : '0',
      m.isLocalTurn ? '1' : '0',
      m.spectateTargetAlias ?? '',
      m.unfinishedPlayers.length,
      state.settings.gripToPutt ? '1' : '0',
      state.settings.locomotionMode,
      state.settings.turnMode,
      state.settings.snapTurnDeg,
      state.settings.walkSpeed.toFixed(1),
      state.settings.sfxVolume.toFixed(2),
      state.settings.ambientVolume.toFixed(2),
      state.settings.musicVolume.toFixed(2),
      state.settings.spatialVoiceMode,
      state.settings.voiceMode,
      state.settings.voiceVadMode,
      state.settings.voiceVadThreshold.toFixed(3),
      state.settings.voiceMasterVolume.toFixed(2),
      state.settings.shadowQuality,
      state.activeRoom ? `${state.activeRoom.players.length}:${state.activeRoom.isHost ? 1 : 0}:${state.activeRoom.config.hostClientId}` : '0',
      state.voice.connected ? '1' : '0',
      state.voice.receiveOnly ? '1' : '0',
      state.voice.muted ? '1' : '0',
      state.voice.spatialMode,
      state.settings.rotateWithMovingPlatform ? '1' : '0',
      state.settings.vrOcclusionXray ? '1' : '0',
      state.replay.active ? '1' : '0',
      state.replay.kind,
      state.replay.paused ? '1' : '0',
      state.replay.finished ? '1' : '0',
      state.replay.playbackSpeed,
      state.replay.holeIndex,
      state.replay.shotIndex,
      state.replay.watchingCount,
      state.replay.canReplayLastShot ? '1' : '0',
      state.replay.canSaveReplay ? '1' : '0',
      state.replay.pendingSharedReplay?.replayId ?? '',
      remotePlayers
        .map((p) => `${p.clientId}:${Math.round(p.volume * 100)}:${p.muted ? 1 : 0}:${p.speaking ? 1 : 0}`)
        .join(','),
    ].join('|');
    if (sig === this.lastMenuSignature) return;
    this.lastMenuSignature = sig;

    const ctx = this.menuCtx;
    this.buttons = this.buildMenuButtons(state);

    // Rich dark slate backdrop
    const grad = ctx.createLinearGradient(0, 0, 0, MENU_CANVAS_H);
    grad.addColorStop(0, '#0f2721');
    grad.addColorStop(1, '#081714');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, MENU_CANVAS_W, MENU_CANVAS_H);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, MENU_CANVAS_W - 8, MENU_CANVAS_H - 8);

    // Header Title
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 30px system-ui, -apple-system, sans-serif';
    ctx.textAlign = this.menuPage === 'main' ? 'left' : 'center';
    ctx.textBaseline = 'middle';
    const title =
      this.menuPage === 'players'
        ? '👥 PLAYERS & VOLUME'
        : this.menuPage === 'settings'
          ? '⚙ VR SETTINGS'
          : m.phase === 'clubhouse'
            ? `PUTTPUTT MENU  •  Strokes: ${state.putting.strokes}`
            : `HOLE ${m.holeIndex + 1}/${m.holeCount}  •  Par ${m.par}  •  Strokes ${state.putting.strokes}`;
    ctx.fillText(title, this.menuPage === 'main' ? 28 : MENU_CANVAS_W * 0.5, 48);

    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(26, 84, MENU_CANVAS_W - 52, 2);

    // Page-specific informative labels
    if (this.menuPage === 'players') {
      const masterPct = Math.round(state.settings.voiceMasterVolume * 100);
      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 21px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`Vol ${masterPct}%`, 624, 126);

      if (remotePlayers.length === 0) {
        ctx.fillStyle = '#94a3b8';
        ctx.font = '24px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(
          state.activeRoom
            ? 'Waiting for other players to join this room…'
            : 'Solo Mode — join a Multiplayer room to adjust peer volumes.',
          MENU_CANVAS_W * 0.5,
          310
        );
      } else {
        const pageSize = 4;
        const visible = remotePlayers.slice(
          this.playersPageOffset,
          this.playersPageOffset + pageSize
        );
        visible.forEach((peer, idx) => {
          const rowY = 184 + idx * 82;
          ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
          drawRoundRect(ctx, 26, rowY, 392, 62, 12);
          ctx.fill();
          ctx.strokeStyle = peer.speaking
            ? '#4ade80'
            : 'rgba(255, 255, 255, 0.14)';
          ctx.lineWidth = peer.speaking ? 3 : 1.5;
          ctx.stroke();

          // Avatar color dot
          ctx.beginPath();
          ctx.arc(54, rowY + 31, 12, 0, Math.PI * 2);
          ctx.fillStyle = peer.avatarColor;
          ctx.fill();

          ctx.fillStyle = '#f8fafc';
          ctx.font = 'bold 22px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          const shortName =
            peer.alias.length > 16
              ? `${peer.alias.slice(0, 15)}…`
              : peer.alias;
          ctx.fillText(shortName, 78, rowY + 25);

          ctx.fillStyle = peer.speaking ? '#4ade80' : '#94a3b8';
          ctx.font = '16px system-ui, sans-serif';
          ctx.fillText(
            peer.muted
              ? 'Muted'
              : peer.speaking
                ? 'Speaking…'
                : peer.inVoice
                  ? 'Connected'
                  : 'In Room',
            78,
            rowY + 48
          );

          // Volume readout between - and +
          ctx.fillStyle = '#bae6fd';
          ctx.font = 'bold 21px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(`${Math.round(peer.volume * 100)}%`, 543, rowY + 31);
        });
      }
    } else if (this.menuPage === 'settings') {
      if (this.settingsSubtab === 'audio') {
        const rows: Array<{
          label: string;
          sub: string;
          valueText: string;
          y: number;
        }> = [
          {
            label: '⛳ Game Sound Volume',
            sub: 'Putts, bounces, cups, alerts',
            valueText: `${Math.round(state.settings.sfxVolume * 100)}%`,
            y: 166,
          },
          {
            label: '🌿 Ambient Sound Volume',
            sub: 'Ocean breeze, wind, birds, crickets',
            valueText: `${Math.round(state.settings.ambientVolume * 100)}%`,
            y: 236,
          },
          {
            label: '🎵 Music Volume',
            sub: 'Subtle relaxing course tracks',
            valueText: `${Math.round(state.settings.musicVolume * 100)}%`,
            y: 306,
          },
          {
            label: '🎙 Mic Threshold',
            sub:
              state.settings.voiceMode === 'open'
                ? 'Open Mic active (always transmitting)'
                : state.settings.voiceVadMode === 'auto'
                  ? 'Auto-adapts (tap −/+ for manual)'
                  : 'Lower picks up quieter mics',
            valueText:
              state.settings.voiceMode === 'open'
                ? 'Open'
                : state.settings.voiceVadMode === 'auto'
                  ? 'Auto'
                  : state.settings.voiceVadThreshold.toFixed(3),
            y: 456,
          },
        ];
        for (const r of rows) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
          drawRoundRect(ctx, 26, r.y, 392, 58, 12);
          ctx.fill();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
          ctx.lineWidth = 1.5;
          ctx.stroke();

          ctx.fillStyle = '#f8fafc';
          ctx.font = 'bold 20px system-ui, sans-serif';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(r.label, 42, r.y + 21);

          ctx.fillStyle = '#94a3b8';
          ctx.font = '14px system-ui, sans-serif';
          ctx.fillText(r.sub, 42, r.y + 42);

          ctx.fillStyle = '#bae6fd';
          ctx.font = 'bold 22px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(r.valueText, 587, r.y + 29);
        }
      } else {
        // Walk speed center label between - and + buttons
        ctx.fillStyle = '#e2e8f0';
        ctx.font = 'bold 23px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          `Walk Speed: ${state.settings.walkSpeed.toFixed(1)} m/s`,
          MENU_CANVAS_W * 0.5,
          461
        );
      }
    }

    // Draw all interactive buttons
    for (const b of this.buttons) {
      const hovered = !b.disabled && this.hoveredButtonId === b.id;
      ctx.fillStyle = b.disabled
        ? 'rgba(15, 23, 42, 0.35)'
        : hovered
          ? 'rgba(255, 255, 255, 0.24)'
          : 'rgba(255, 255, 255, 0.09)';
      drawRoundRect(ctx, b.x, b.y, b.w, b.h, 13);
      ctx.fill();

      ctx.strokeStyle = b.disabled
        ? 'rgba(148, 163, 184, 0.2)'
        : hovered
          ? '#ffffff'
          : b.accent;
      ctx.lineWidth = hovered ? 4 : 2.5;
      ctx.stroke();

      ctx.fillStyle = b.disabled ? '#64748b' : '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (b.sublabel) {
        ctx.font = 'bold 23px system-ui, sans-serif';
        ctx.fillText(b.label, b.x + b.w * 0.5, b.y + b.h * 0.38, b.w - 16);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '17px system-ui, sans-serif';
        ctx.fillText(b.sublabel, b.x + b.w * 0.5, b.y + b.h * 0.72, b.w - 16);
      } else {
        ctx.font = 'bold 23px system-ui, sans-serif';
        ctx.fillText(b.label, b.x + b.w * 0.5, b.y + b.h * 0.5, b.w - 16);
      }
    }

    // Footer control hint
    ctx.fillStyle = '#94d3b8';
    ctx.font = '18px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      'Trigger either hand: swap club  •  A/X: Snap to Ball  •  B/Y: Toggle Menu',
      MENU_CANVAS_W * 0.5,
      MENU_CANVAS_H - 26
    );

    this.menuTexture.needsUpdate = true;
  }

  /**
   * Renders the non-interactive off-hand wrist Scorecard & Info card.
   */
  private redrawWristScorecard(state: AppUiState): void {
    const m = state.match;
    const isRanked = m.scoringMode === 'ranked';
    const rowsSig = m.scorecardRows
      .slice(0, 5)
      .map(
        (r) =>
          `${r.clientId}:${r.rank}:${r.totalScore}:${r.totalStrokes}:${r.relativeLabel}:${r.holeScoreByHole[m.holeIndex] ?? '-'}:${r.strokesByHole[m.holeIndex] ?? '-'}`
      )
      .join(',');
    const sig = [
      m.phase,
      m.scoringMode,
      m.courseName,
      m.holeIndex,
      m.holeCount,
      m.holeName,
      m.par,
      m.strokeCap,
      m.isLocalTurn ? '1' : '0',
      m.activeTurnAlias ?? '',
      state.putting.strokes,
      state.putting.sunk ? '1' : '0',
      m.lastHoleCallout ?? '',
      state.settings.handedness,
      state.settings.gripToPutt ? '1' : '0',
      state.replay.active ? '1' : '0',
      state.replay.kind,
      state.replay.watchingCount,
      rowsSig,
    ].join('|');
    if (sig === this.lastWristSignature) return;
    this.lastWristSignature = sig;

    const ctx = this.wristCtx;
    ctx.fillStyle = '#0c1f1a';
    ctx.fillRect(0, 0, WRIST_CANVAS_W, WRIST_CANVAS_H);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.45)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, WRIST_CANVAS_W - 8, WRIST_CANVAS_H - 8);

    // Header
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 26px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const header =
      m.phase === 'clubhouse'
        ? 'CLUBHOUSE PRACTICE'
        : `HOLE ${m.holeIndex + 1}/${m.holeCount}  •  PAR ${m.par}`;
    ctx.fillText(header, 22, 18);

    ctx.fillStyle = '#94d3b8';
    ctx.font = '20px system-ui, sans-serif';
    const sub =
      m.phase === 'clubhouse'
        ? `Practice Green  •  Strokes: ${state.putting.strokes}`
        : `${m.holeName.slice(0, 26)}  •  Strokes: ${state.putting.strokes}/${m.strokeCap}`;
    ctx.fillText(sub, 22, 52);

    // Replay, Finished/Stroke-Limit, or Turn status badge
    const showShotReplayBadge =
      state.replay.active && state.replay.kind === 'shot';
    const showFinishedBadge =
      !showShotReplayBadge && m.phase === 'playing' && state.putting.sunk;
    const showTurnBadge =
      !showShotReplayBadge &&
      !showFinishedBadge &&
      m.phase === 'playing' &&
      m.mode === 'turn_based' &&
      m.isMultiplayer;
    if (showShotReplayBadge) {
      const watchText =
        state.replay.watchingCount > 0
          ? `🎬 REPLAY  •  👁 ${state.replay.watchingCount} watching`
          : '🎬 SHOT REPLAY';
      drawRoundRect(ctx, 22, 86, WRIST_CANVAS_W - 44, 38, 10);
      ctx.fillStyle = 'rgba(56, 189, 248, 0.28)';
      ctx.fill();
      ctx.fillStyle = '#e0f2fe';
      ctx.font = 'bold 20px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(watchText, WRIST_CANVAS_W * 0.5, 105);
    } else if (showFinishedBadge) {
      const hitCap = m.lastHoleCallout === 'Stroke Limit';
      drawRoundRect(ctx, 22, 86, WRIST_CANVAS_W - 44, 38, 10);
      ctx.fillStyle = hitCap
        ? 'rgba(245, 158, 11, 0.28)'
        : 'rgba(34, 197, 94, 0.25)';
      ctx.fill();
      ctx.fillStyle = hitCap ? '#fde68a' : '#86efac';
      ctx.font = 'bold 19px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        hitCap
          ? '⛔ STROKE LIMIT  •  WAITING'
          : `⛳ ${(m.lastHoleCallout ?? 'FINISHED').toUpperCase()}`,
        WRIST_CANVAS_W * 0.5,
        105
      );
    } else if (showTurnBadge) {
      const turnText = m.isLocalTurn
        ? '⛳ YOUR TURN'
        : `👀 ${(m.activeTurnAlias ?? 'Player').slice(0, 14)}`;
      drawRoundRect(ctx, 22, 86, WRIST_CANVAS_W - 44, 38, 10);
      ctx.fillStyle = m.isLocalTurn
        ? 'rgba(34, 197, 94, 0.25)'
        : 'rgba(56, 189, 248, 0.2)';
      ctx.fill();
      ctx.fillStyle = m.isLocalTurn ? '#86efac' : '#bae6fd';
      ctx.font = 'bold 20px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(turnText, WRIST_CANVAS_W * 0.5, 105);
    }

    // Mini Live Scorecard Table
    const tableTop =
      showShotReplayBadge || showFinishedBadge || showTurnBadge ? 138 : 94;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(18, tableTop, WRIST_CANVAS_W - 36, 30);
    ctx.fillStyle = '#94a3b8';
    ctx.font = 'bold 17px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('PLAYER', 28, tableTop + 15);
    ctx.textAlign = 'right';
    ctx.fillText('HOLE', 350, tableTop + 15);
    ctx.fillText(isRanked ? 'PTS' : 'TOT', 420, tableTop + 15);
    ctx.fillText('PAR', 484, tableTop + 15);

    const rows = m.scorecardRows.slice(0, 5);
    if (rows.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '20px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(
        'Start a Solo or Room round for live scores',
        WRIST_CANVAS_W * 0.5,
        tableTop + 74
      );
    } else {
      rows.forEach((row, i) => {
        const ry = tableTop + 36 + i * 40;
        if (row.isLocal) {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
          ctx.fillRect(18, ry, WRIST_CANVAS_W - 36, 36);
        }
        drawBallDesignIcon2D(ctx, 34, ry + 18, 8, normalizeBallDesign(row));

        ctx.fillStyle = '#f8fafc';
        ctx.font = row.isLocal
          ? 'bold 19px system-ui, sans-serif'
          : '19px system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        const name = `#${row.rank} ${row.alias.slice(0, 12)}`;
        ctx.fillText(name, 48, ry + 18);

        const holeVal = isRanked
          ? (row.holeScoreByHole[m.holeIndex] ?? row.strokesByHole[m.holeIndex])
          : row.strokesByHole[m.holeIndex];
        const totalVal = isRanked ? row.totalScore : row.totalStrokes;
        ctx.textAlign = 'right';
        ctx.fillText(
          holeVal === null || holeVal === undefined ? '—' : String(holeVal),
          350,
          ry + 18
        );
        ctx.fillText(String(totalVal || '—'), 420, ry + 18);
        ctx.fillStyle = row.relativeLabel.startsWith('-')
          ? '#4ade80'
          : row.relativeLabel.startsWith('+')
            ? '#fca5a5'
            : '#e2e8f0';
        ctx.fillText(row.relativeLabel, 484, ry + 18);
      });
    }

    // Footer tip
    ctx.fillStyle = '#7dd3fc';
    ctx.font = '16px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.fillText(
      `B/Y: Menu  •  A/X: Snap to Ball  •  ${state.settings.gripToPutt ? 'Hold Grip to Putt' : 'Trigger: Swap Hand'}`,
      WRIST_CANVAS_W * 0.5,
      WRIST_CANVAS_H - 12
    );

    this.wristTexture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    this.menuTexture.dispose();
    this.wristTexture.dispose();
    this.turnBannerTexture.dispose();
    this.panelMesh.geometry.dispose();
    this.wristInfoMesh.geometry.dispose();
    this.laserLine.geometry.dispose();
  }
}
