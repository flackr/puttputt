import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import type { XrControllerTracker } from '../input/xr-controllers.ts';
import type { AppStore, AppUiState } from './store.ts';
import { getTutorialStepView } from './tutorial.ts';

interface VrTutButton {
  id: string;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  fill: string;
  textColor: string;
  onClick: () => void;
}

const CANVAS_W = 860;
const CANVAS_H = 510;
const PANEL_W = 0.88;
const PANEL_H = 0.522;
const PANEL_DIST = 1.42;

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

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth) {
      current = test;
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Floating 3D world-space VR Tutorial Panel + Ball Locator Beacon bound to the shared AppStore.
 *  - Stays gently in view (`depthTest: false`, smooth gaze-follow positioned slightly above eye-line
 *    so looking down to putt at the ball stays clear while the instructions never disappear behind
 *    walls or the Clubhouse Board).
 *  - Renders a bright 3D pulsing beacon & floating arrow directly above the player's golf ball
 *    plus a live direction/distance cue on the panel during `vr_swing` & `vr_reset_ball` so VR
 *    players immediately know where to walk (or press A/X to snap right to their ball).
 */
export class VrTutorialPanel {
  readonly group = new THREE.Group();
  readonly panelMesh: THREE.Mesh;
  readonly ballBeaconGroup = new THREE.Group();

  private readonly store: AppStore;
  private readonly controllers: XrControllerTracker;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly laserLine: THREE.Line;
  private readonly cursorDot: THREE.Mesh;
  private readonly beaconArrowMesh: THREE.Mesh;
  private readonly beaconRingMesh: THREE.Mesh;
  private readonly raycaster = new THREE.Raycaster();
  private readonly unsubscribe: () => void;

  private buttons: VrTutButton[] = [];
  private hoveredButtonId: string | null = null;
  private pointerOver = false;
  private prevSelectPressed = false;
  private lastSignature = '';
  private placed = false;
  private vrMenuOpen = false;
  private ballDirectionHint = '';
  private beaconBobSec = 0;

  // Reusable scratch vectors (zero per-frame heap allocations)
  private readonly headPos = new THREE.Vector3();
  private readonly headDir = new THREE.Vector3();
  private readonly desiredPos = new THREE.Vector3();
  private readonly rayOrigin = new THREE.Vector3();
  private readonly rayDir = new THREE.Vector3();
  private readonly rayMat = new THREE.Matrix4();

  constructor(store: AppStore, controllers: XrControllerTracker) {
    this.store = store;
    this.controllers = controllers;
    this.group.name = 'vr-tutorial-panel';
    this.group.visible = false;

    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D context for VR Tutorial Panel');
    }
    this.ctx = ctx;
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.anisotropy = 1;

    // Render panel above world geometry (`depthTest: false, depthWrite: false`) so it is never
    // hidden behind boards/walls/menus while leaving the depth buffer untouched so the player's
    // held putter (renderOrder 45) & wrist scorecard (renderOrder 44) draw cleanly IN FRONT of it!
    const bezel = new THREE.Mesh(
      new THREE.BoxGeometry(PANEL_W + 0.026, PANEL_H + 0.026, 0.012),
      new THREE.MeshBasicMaterial({
        color: 0x07171a,
        transparent: true,
        opacity: 0.94,
        depthTest: false,
        depthWrite: false,
      })
    );
    bezel.position.z = -0.008;
    bezel.renderOrder = 39;
    this.group.add(bezel);

    this.panelMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PANEL_W, PANEL_H),
      new THREE.MeshBasicMaterial({
        map: this.texture,
        transparent: true,
        toneMapped: false,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.panelMesh.renderOrder = 40;
    this.group.add(this.panelMesh);

    const laserGeo = new THREE.BufferGeometry();
    laserGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array(6), 3)
    );
    this.laserLine = new THREE.Line(
      laserGeo,
      new THREE.LineBasicMaterial({
        color: 0x4ade80,
        transparent: true,
        opacity: 0.98,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.laserLine.visible = false;
    this.laserLine.frustumCulled = false;
    this.laserLine.renderOrder = 47;

    // Glowing reticle dot right on the tutorial panel surface where the laser hits
    this.cursorDot = new THREE.Mesh(
      new THREE.CircleGeometry(0.014, 16),
      new THREE.MeshBasicMaterial({
        color: 0x86efac,
        transparent: true,
        opacity: 0.98,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.cursorDot.visible = false;
    this.cursorDot.renderOrder = 48;
    this.group.add(this.cursorDot);

    // 3D Ball Locator Beacon (glowing ground ring + bobbing downward arrow above the ball!)
    const ringGeo = new THREE.RingGeometry(0.11, 0.19, 28);
    ringGeo.rotateX(-Math.PI / 2);
    this.beaconRingMesh = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: 0x4ade80,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.beaconRingMesh.position.y = 0.02;
    this.beaconRingMesh.renderOrder = 37;

    const arrowGeo = new THREE.ConeGeometry(0.12, 0.34, 12);
    arrowGeo.rotateX(Math.PI); // Point tip straight down toward the ball!
    this.beaconArrowMesh = new THREE.Mesh(
      arrowGeo,
      new THREE.MeshBasicMaterial({
        color: 0xfacc15,
        transparent: true,
        opacity: 0.96,
        depthTest: false,
        depthWrite: false,
      })
    );
    this.beaconArrowMesh.position.y = 0.58;
    this.beaconArrowMesh.renderOrder = 38;

    this.ballBeaconGroup.name = 'vr-tutorial-ball-beacon';
    this.ballBeaconGroup.add(this.beaconRingMesh, this.beaconArrowMesh);
    this.ballBeaconGroup.visible = false;

    this.unsubscribe = this.store.subscribe((state) => {
      this.redraw(state);
    });
  }

  getLaserLine(): THREE.Line {
    return this.laserLine;
  }

  isHovered(): boolean {
    return this.group.visible && this.pointerOver;
  }

  private computeBallDirectionHint(
    ballPos: Vec3Tuple,
    headPos: THREE.Vector3,
    fwdX: number,
    fwdZ: number
  ): string {
    const dx = ballPos[0] - headPos.x;
    const dz = ballPos[2] - headPos.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= 0.95) {
      return '⛳ Your ball is right at your feet — ready to putt!';
    }
    const dirX = dx / dist;
    const dirZ = dz / dist;
    const forwardDot = dirX * fwdX + dirZ * fwdZ;
    // Horizontal right = forward × +Y = (-fwdZ, 0, fwdX)
    const rightDot = dirX * -fwdZ + dirZ * fwdX;
    let arrow = '⬆ ahead';
    if (forwardDot < -0.45) {
      arrow = rightDot > 0.25 ? '↪ behind & right' : rightDot < -0.25 ? '↩ behind & left' : '⬇ behind you';
    } else if (rightDot > 0.38) {
      arrow = '➡ to your right';
    } else if (rightDot < -0.38) {
      arrow = '⬅ to your left';
    }
    return `⛳ Your ball is ${dist.toFixed(1)} m ${arrow} — walk over or press A/X to snap to it`;
  }

  update(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    ballPos: Vec3Tuple,
    dt = 0.016,
    vrMenuOpen = false,
    suppressInteraction = false
  ): void {
    const state = this.store.getState();
    const showLeavePrompt = Boolean(
      state.tutorialLeaveRoomPrompt && state.activeRoom
    );
    const view = showLeavePrompt ? null : getTutorialStepView(state);
    if (!renderer.xr.isPresenting || (!view && !showLeavePrompt)) {
      this.group.visible = false;
      this.ballBeaconGroup.visible = false;
      this.laserLine.visible = false;
      this.cursorDot.visible = false;
      this.pointerOver = false;
      this.prevSelectPressed = false;
      this.placed = false;
      this.vrMenuOpen = false;
      this.ballDirectionHint = '';
      return;
    }

    if (vrMenuOpen !== this.vrMenuOpen) {
      this.vrMenuOpen = vrMenuOpen;
      this.lastSignature = '';
      this.redraw(state);
    }

    this.group.visible = true;
    camera.getWorldPosition(this.headPos);
    camera.getWorldDirection(this.headDir);
    const pitchY = this.headDir.y;
    const hLen = Math.hypot(this.headDir.x, this.headDir.z);
    const fwdX = hLen > 1e-4 ? this.headDir.x / hLen : 0;
    const fwdZ = hLen > 1e-4 ? this.headDir.z / hLen : -1;

    // Smoothly keep the tutorial panel comfortably in view (lazy head-follow!).
    // Always keep it physically IN FRONT of the Floating VR Menu (1.16m-1.30m vs 1.42m) so users
    // never get stuck behind an open menu; on vr_close_menu and voice_chat shift gently above so
    // both the tutorial and the VR Menu's buttons remain visible and accessible.
    const liftAboveMenu =
      view !== null &&
      (view.step === 'voice_chat' || view.step === 'vr_close_menu');
    const baseHeightOffset = vrMenuOpen
      ? liftAboveMenu
        ? 0.48
        : 0.16
      : pitchY < -0.25
        ? Math.max(-0.1, pitchY * 0.55) + 0.28
        : 0.18;
    const targetDist = vrMenuOpen
      ? liftAboveMenu
        ? 1.26
        : 1.16
      : PANEL_DIST;
    this.desiredPos.set(
      this.headPos.x + fwdX * targetDist,
      this.headPos.y + baseHeightOffset,
      this.headPos.z + fwdZ * targetDist
    );

    if (!this.placed) {
      this.group.position.copy(this.desiredPos);
      this.placed = true;
    } else {
      // Freeze horizontal drift while the player is actively pointing a laser at the panel
      // so clicking buttons is rock-steady!
      const followRate = this.pointerOver ? 0.6 : 4.2;
      const alpha = 1 - Math.exp(-followRate * Math.max(0.001, dt));
      this.group.position.lerp(this.desiredPos, alpha);
    }

    // Face cleanly toward the player's eyes
    const toCamX = this.headPos.x - this.group.position.x;
    const toCamZ = this.headPos.z - this.group.position.z;
    this.group.rotation.set(0, Math.atan2(toCamX, toCamZ), 0);
    this.group.updateMatrixWorld(true);

    // Show glowing 3D Ball Locator Beacon + live directional hint during ball-finding steps!
    const showBallGuide =
      view !== null &&
      (view.step === 'vr_swing' || view.step === 'vr_reset_ball');
    if (showBallGuide) {
      this.beaconBobSec += dt;
      this.ballBeaconGroup.visible = true;
      this.ballBeaconGroup.position.set(ballPos[0], ballPos[1], ballPos[2]);
      this.beaconArrowMesh.position.y =
        0.56 + Math.sin(this.beaconBobSec * 4.5) * 0.09;
      this.beaconArrowMesh.rotation.y += dt * 1.8;
      const ringPulse = 1 + Math.sin(this.beaconBobSec * 4.0) * 0.14;
      this.beaconRingMesh.scale.setScalar(ringPulse);

      const nextHint = this.computeBallDirectionHint(
        ballPos,
        this.headPos,
        fwdX,
        fwdZ
      );
      if (nextHint !== this.ballDirectionHint) {
        this.ballDirectionHint = nextHint;
        this.lastSignature = '';
        this.redraw(state);
      }
    } else {
      this.ballBeaconGroup.visible = false;
      if (this.ballDirectionHint !== '') {
        this.ballDirectionHint = '';
        this.lastSignature = '';
        this.redraw(state);
      }
    }

    if (suppressInteraction) {
      this.laserLine.visible = false;
      this.cursorDot.visible = false;
      this.pointerOver = false;
      this.prevSelectPressed = false;
      return;
    }

    const leftTracked = this.controllers.getHand('left');
    const rightTracked = this.controllers.getHand('right');
    const activeHand = state.settings.handedness;
    const dom = activeHand === 'right' ? rightTracked : leftTracked;
    const off = activeHand === 'right' ? leftTracked : rightTracked;

    let hitBtn: VrTutButton | null = null;
    let hitAny = false;
    let triggerNow = false;

    for (let i = 0; i < 2; i++) {
      const cand = i === 0 ? dom : off;
      if (!cand) continue;
      cand.controller.getWorldPosition(this.rayOrigin);
      this.rayMat.extractRotation(cand.controller.matrixWorld);
      this.rayDir.set(0, 0, -1).applyMatrix4(this.rayMat).normalize();

      this.raycaster.set(this.rayOrigin, this.rayDir);
      const hits = this.raycaster.intersectObject(this.panelMesh, false);
      if (hits.length > 0 && hits[0].uv && hits[0].distance < 3.5) {
        hitAny = true;
        triggerNow = Boolean(cand.inputSource.gamepad?.buttons[0]?.pressed);
        const posAttr = this.laserLine.geometry.attributes
          .position as THREE.BufferAttribute;
        posAttr.setXYZ(0, this.rayOrigin.x, this.rayOrigin.y, this.rayOrigin.z);
        posAttr.setXYZ(1, hits[0].point.x, hits[0].point.y, hits[0].point.z);
        posAttr.needsUpdate = true;
        this.laserLine.visible = true;
        this.cursorDot.position.set(
          (hits[0].uv.x - 0.5) * PANEL_W,
          (hits[0].uv.y - 0.5) * PANEL_H,
          0.004
        );
        this.cursorDot.visible = true;

        const cx = hits[0].uv.x * CANVAS_W;
        const cy = (1 - hits[0].uv.y) * CANVAS_H;
        for (const b of this.buttons) {
          if (cx >= b.x && cx <= b.x + b.w && cy >= b.y && cy <= b.y + b.h) {
            hitBtn = b;
            break;
          }
        }
        break;
      }
    }

    this.pointerOver = hitAny;
    if (!hitAny) {
      this.laserLine.visible = false;
      this.cursorDot.visible = false;
    }

    const nextHoverId = hitBtn?.id ?? null;
    if (nextHoverId !== this.hoveredButtonId) {
      this.hoveredButtonId = nextHoverId;
      this.lastSignature = '';
      this.redraw(state);
    }

    if (hitBtn && triggerNow && !this.prevSelectPressed) {
      hitBtn.onClick();
    }
    this.prevSelectPressed = hitAny && triggerNow;
  }

  private redraw(state: AppUiState): void {
    if (!state.inXr) return;
    if (state.tutorialLeaveRoomPrompt && state.activeRoom) {
      const sig = `leave-room-prompt|${state.activeRoom.name}|${this.hoveredButtonId ?? ''}`;
      if (sig === this.lastSignature) return;
      this.lastSignature = sig;

      const ctx = this.ctx;
      this.buttons = [];
      ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
      drawRoundRect(ctx, 6, 6, CANVAS_W - 12, CANVAS_H - 12, 24);
      ctx.fillStyle = 'rgba(8, 25, 22, 0.96)';
      ctx.fill();
      ctx.lineWidth = 4;
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.85)';
      ctx.stroke();

      drawRoundRect(ctx, 28, 22, 240, 38, 19);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
      ctx.fill();
      ctx.fillStyle = '#fde68a';
      ctx.font = 'bold 19px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('MULTIPLAYER ROOM', 148, 42);

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 34px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('🎓 Leave Room for Tutorial?', 28, 92);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '23px system-ui, -apple-system, sans-serif';
      const bodyLines = wrapLines(
        ctx,
        `You can't do the tutorial while connected to "${state.activeRoom.name}". Would you like to leave the room and start the tutorial?`,
        CANVAS_W - 56
      );
      let yCursor = 152;
      for (const line of bodyLines.slice(0, 5)) {
        ctx.fillText(line, 28, yCursor);
        yCursor += 32;
      }

      const btnY = CANVAS_H - 86;
      this.buttons.push(
        {
          id: 'cancel-leave',
          label: 'Stay in Room',
          x: 28,
          y: btnY,
          w: 280,
          h: 58,
          fill: 'rgba(255, 255, 255, 0.14)',
          textColor: '#f8fafc',
          onClick: () => this.store.cancelTutorialLeaveRoomPrompt(),
        },
        {
          id: 'confirm-leave',
          label: 'Leave & Start Tutorial',
          x: CANVAS_W - 368,
          y: btnY,
          w: 340,
          h: 58,
          fill: '#22c55e',
          textColor: '#052e16',
          onClick: () => {
            void this.store.confirmLeaveRoomForTutorial();
          },
        }
      );

      for (const b of this.buttons) {
        const hovered = this.hoveredButtonId === b.id;
        drawRoundRect(ctx, b.x, b.y, b.w, b.h, 14);
        ctx.fillStyle = b.fill;
        ctx.fill();
        ctx.lineWidth = hovered ? 3 : 1.5;
        ctx.strokeStyle = hovered ? '#ffffff' : 'rgba(255, 255, 255, 0.25)';
        ctx.stroke();

        ctx.fillStyle = b.textColor;
        ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(b.label, b.x + b.w * 0.5, b.y + b.h * 0.5 + 1);
      }

      this.texture.needsUpdate = true;
      return;
    }

    const view = getTutorialStepView(state);
    if (!view) return;

    const sig = `${view.step}|${view.stepNumber}|${view.title}|${this.hoveredButtonId ?? ''}|${state.voice.connected}|${this.vrMenuOpen ? '1' : '0'}|${this.ballDirectionHint}`;
    if (sig === this.lastSignature) return;
    this.lastSignature = sig;

    const ctx = this.ctx;
    this.buttons = [];

    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    drawRoundRect(ctx, 6, 6, CANVAS_W - 12, CANVAS_H - 12, 24);
    ctx.fillStyle = 'rgba(8, 25, 22, 0.96)';
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
    ctx.stroke();

    // Header badge
    drawRoundRect(ctx, 28, 22, 225, 38, 19);
    ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
    ctx.fill();
    ctx.fillStyle = '#7dd3fc';
    ctx.font = 'bold 19px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(view.badge.toUpperCase(), 140, 42);

    // Skip Tutorial button (top-right)
    this.buttons.push({
      id: 'skip',
      label: 'Skip Tutorial',
      x: CANVAS_W - 208,
      y: 20,
      w: 180,
      h: 42,
      fill: 'rgba(255, 255, 255, 0.1)',
      textColor: '#cbd5e1',
      onClick: () => this.store.skipTutorial(),
    });

    // Progress bar
    if (view.totalSteps > 0) {
      const pct = Math.max(0, Math.min(1, view.stepNumber / view.totalSteps));
      drawRoundRect(ctx, 28, 72, CANVAS_W - 56, 8, 4);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.fill();
      drawRoundRect(ctx, 28, 72, (CANVAS_W - 56) * pct, 8, 4);
      ctx.fillStyle = '#38bdf8';
      ctx.fill();
    }

    // Title
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 33px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(view.title, 28, 94);

    // Wrapped Body
    ctx.fillStyle = '#cbd5e1';
    const showMenuOpenWarn =
      this.vrMenuOpen &&
      view.step !== 'voice_chat' &&
      view.step !== 'vr_close_menu';
    const hasBanner = showMenuOpenWarn || this.ballDirectionHint !== '';
    ctx.font = hasBanner
      ? '21px system-ui, -apple-system, sans-serif'
      : '22px system-ui, -apple-system, sans-serif';
    const bodyLines = wrapLines(ctx, view.body, CANVAS_W - 56);
    const lineStep = hasBanner ? 27 : 29;
    let yCursor = 140;
    for (const line of bodyLines.slice(0, 6)) {
      ctx.fillText(line, 28, yCursor);
      yCursor += lineStep;
    }

    // Priority banner: if the VR Menu is open in front of the player, tell them to close it!
    // Otherwise show the live Ball Direction & Distance Pointer Banner during ball-finding steps.
    if (showMenuOpenWarn) {
      const warnY = Math.min(CANVAS_H - 190, Math.max(yCursor + 6, 314));
      drawRoundRect(ctx, 28, warnY, CANVAS_W - 56, 46, 12);
      ctx.fillStyle = 'rgba(245, 158, 11, 0.24)';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        '⚠ VR Menu is open — press B or Y on your controller to close it',
        42,
        warnY + 24
      );
    } else if (this.ballDirectionHint !== '') {
      const dirY = Math.min(CANVAS_H - 190, Math.max(yCursor + 6, 314));
      drawRoundRect(ctx, 28, dirY, CANVAS_W - 56, 46, 12);
      ctx.fillStyle = 'rgba(250, 204, 21, 0.18)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.65)';
      ctx.stroke();
      ctx.fillStyle = '#fef08a';
      ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(this.ballDirectionHint, 42, dirY + 24);
    }

    // Interactive try-it pill
    if (view.kind === 'try' && view.actionHint) {
      const pillY = CANVAS_H - 134;
      drawRoundRect(ctx, 28, pillY, CANVAS_W - 56, 46, 12);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.2)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(74, 222, 128, 0.6)';
      ctx.stroke();
      ctx.fillStyle = '#bbf7d0';
      ctx.font = 'bold 21px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`🎯 ${view.actionHint}`, 42, pillY + 24);
    }

    // Footer action button (no shortcut buttons for game/menu actions so players learn the real controls)
    const btnY = CANVAS_H - 74;
    const nextLabel =
      view.kind === 'confirm' ? (view.confirmLabel ?? 'Okay') : 'Next →';
    this.buttons.push({
      id: 'next',
      label: nextLabel,
      x: CANVAS_W - 252,
      y: btnY,
      w: 224,
      h: 52,
      fill: view.kind === 'confirm' ? '#22c55e' : 'rgba(255, 255, 255, 0.14)',
      textColor: view.kind === 'confirm' ? '#052e16' : '#f8fafc',
      onClick: () => this.store.advanceTutorialStep(),
    });

    // Draw all buttons
    for (const b of this.buttons) {
      const hovered = this.hoveredButtonId === b.id;
      drawRoundRect(ctx, b.x, b.y, b.w, b.h, 14);
      ctx.fillStyle = b.fill;
      ctx.fill();
      ctx.lineWidth = hovered ? 3 : 1.5;
      ctx.strokeStyle = hovered ? '#ffffff' : 'rgba(255, 255, 255, 0.25)';
      ctx.stroke();

      ctx.fillStyle = b.textColor;
      ctx.font = 'bold 22px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(b.label, b.x + b.w * 0.5, b.y + b.h * 0.5 + 1);
    }

    this.texture.needsUpdate = true;
  }

  dispose(): void {
    this.unsubscribe();
    this.texture.dispose();
    this.panelMesh.geometry.dispose();
    (this.panelMesh.material as THREE.Material).dispose();
    this.laserLine.geometry.dispose();
    (this.laserLine.material as THREE.Material).dispose();
    this.cursorDot.geometry.dispose();
    (this.cursorDot.material as THREE.Material).dispose();
    this.beaconRingMesh.geometry.dispose();
    (this.beaconRingMesh.material as THREE.Material).dispose();
    this.beaconArrowMesh.geometry.dispose();
    (this.beaconArrowMesh.material as THREE.Material).dispose();
  }
}
