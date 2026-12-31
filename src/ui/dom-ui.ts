import {
  findCatalogCourse,
  findCatalogCourseIndex,
  getRoomCourseSaveStatus,
  makeCourseSelectionKey,
  willReturnToClubhouseLeaveRoom,
  type AppStore,
  type AppUiState,
  type SettingsSubTab,
} from './store.ts';
import {
  LOBBY_SERVER_URL,
  normalizeHexColor,
  type RoomVisibility,
  type VoicePeerState,
} from '../multiplayer/lobby-types.ts';
import type { GameRoundMode, ScoringMode } from '../core/types.ts';
import {
  MAX_PLAYERS_WITH_BOTS,
  getBotSkillLabel,
  type BotSkillTier,
} from '../ai/bot-roster.ts';
import {
  BALL_COLOR_PRESETS,
  BALL_PATTERN_OPTIONS,
  isValidBallPattern,
  meterPercentToRms,
  rmsToMeterPercent,
  type UserSettings,
  type VoiceInputModeSetting,
} from '../core/settings.ts';
import {
  normalizeBallDesign,
  renderBallSwatchCss,
} from '../scene/ball-decoration.ts';
import {
  attachDesignerEvents,
  renderDesignerLibraryTab,
  renderDesignerStudioHtml,
} from './designer-ui.ts';
import { morphHtml } from './dom-morph.ts';
import {
  getControlsGuideModel,
  getTutorialStepView,
  type TutorialPuttingMethod,
} from './tutorial.ts';

function escapeHtml(text: unknown): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Crisp 2D HTML/CSS overlay for Desktop & Mobile bound to the shared AppStore.
 * Automatically hides when WebXR is presenting (VR uses the 3D Clubhouse Board).
 */
export class DomUiController {
  private readonly root: HTMLElement;
  private readonly store: AppStore;
  private readonly unsubscribe: () => void;
  private readonly disposeDesignerEvents: () => void;
  private lastRenderedHtml = '';
  private motionArmPointerDown = false;
  private topPopupOpen = false;
  private readonly liveSpeakingIds = new Set<string>();

  // Draft form values preserved across incremental updates
  private roomNameDraft = 'Sunny Green Room';
  private roomVisibilityDraft: RoomVisibility = 'public';
  private roomModeDraft: GameRoundMode = 'simultaneous';
  private roomScoringDraft: ScoringMode = 'strokes';
  private roomCollisionsDraft = false;
  private joinCodeDraft = '';

  constructor(root: HTMLElement, store: AppStore) {
    this.root = root;
    this.store = store;
    this.attachDelegatedEvents();
    this.disposeDesignerEvents = attachDesignerEvents(this.root, this.store);
    this.unsubscribe = this.store.subscribe((state) => this.render(state));
  }

  /**
   * Updates live voice-activity speaking glows in-place without morphing the DOM
   * (so open dropdowns, checkboxes, and inputs never lose focus while talking).
   */
  updateSpeakingIndicators(
    localClientId: string,
    localSpeaking: boolean,
    participants: readonly VoicePeerState[]
  ): void {
    this.liveSpeakingIds.clear();
    if (localSpeaking && localClientId) {
      this.liveSpeakingIds.add(localClientId);
    }
    for (const p of participants) {
      if (p.speaking) {
        this.liveSpeakingIds.add(p.clientId);
      }
    }
    this.root
      .querySelectorAll<HTMLElement>('[data-player-row]')
      .forEach((row) => {
        const cid = row.dataset.playerRow ?? '';
        row.classList.toggle('speaking', this.liveSpeakingIds.has(cid));
      });
  }

  /**
   * Updates the live mic input level bar (and adaptive threshold marker/label
   * when in Auto mode) in Settings → Audio in-place without triggering a full
   * DOM morph.
   */
  updateVoiceInputMeter(
    rms: number,
    speaking: boolean,
    effectiveThreshold?: number
  ): void {
    const fill = this.root.querySelector<HTMLElement>(
      '#setting-voice-meter-fill'
    );
    if (!fill) return;
    const pct = Math.max(0, Math.min(100, rmsToMeterPercent(rms)));
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.classList.toggle('speaking', speaking);

    const s = this.store.getState().settings;
    if (
      s.voiceVadMode === 'auto' &&
      effectiveThreshold !== undefined &&
      Number.isFinite(effectiveThreshold)
    ) {
      const marker = this.root.querySelector<HTMLElement>(
        '#setting-voice-meter-threshold'
      );
      if (marker) {
        const threshPct = Math.max(
          0,
          Math.min(100, rmsToMeterPercent(effectiveThreshold))
        );
        marker.style.left = `${threshPct.toFixed(1)}%`;
      }
      const label = this.root.querySelector<HTMLElement>(
        '#setting-voice-vad-label'
      );
      if (label) {
        label.textContent = `Activation Threshold (Auto · ${effectiveThreshold.toFixed(3)})`;
      }
    }
  }

  private render(state: AppUiState): void {
    if (state.inXr) {
      if (this.lastRenderedHtml !== '') {
        morphHtml(this.root, '');
        this.lastRenderedHtml = '';
      }
      return;
    }

    const activeRoom = state.activeRoom;
    const updateBannerHtml =
      state.appUpdateAvailable && !state.appUpdateDismissed
        ? `<div class="banner banner-update" data-key="app-update-banner" role="status">
             <span>✨ A new version of PuttPutt is available.</span>
             <div class="banner-actions">
               <button class="chip-btn chip-live" data-action="reload-app-update">Reload Now</button>
               <button class="icon-btn" data-action="dismiss-update-banner" aria-label="Dismiss update">✕</button>
             </div>
           </div>`
        : '';
    const statusBannerHtml = state.statusBanner
      ? `<div class="banner banner-${state.statusBanner.kind}" data-key="status-banner">
           <span>${escapeHtml(state.statusBanner.text)}</span>
           <button class="icon-btn" data-action="dismiss-banner" aria-label="Dismiss">✕</button>
         </div>`
      : '';
    const bannerHtml = `${updateBannerHtml}${statusBannerHtml}`;
    const controlsGuideHtml = this.renderControlsGuideDock(state);

    // Full-screen Solo Saved Match Replay viewer HUD (clean, zero Clubhouse clutter!)
    if (state.replay.active && state.replay.kind === 'match') {
      const r = state.replay;
      const isDesktop = state.platform === 'desktop';
      const curHolePos = r.holeNumbers.indexOf(r.holeIndex);
      const holeNavHtml =
        r.holeNumbers.length > 1
          ? `
            <button class="chip-btn" data-action="replay-prev-hole" ${curHolePos <= 0 ? 'disabled' : ''} title="Previous hole">◀ Hole</button>
            ${r.holeNumbers
              .map(
                (hIdx) =>
                  `<button class="chip-btn ${hIdx === r.holeIndex ? 'chip-accent' : ''}" data-replay-hole="${hIdx}">H${hIdx + 1}</button>`
              )
              .join('')}
            <button class="chip-btn" data-action="replay-next-hole" ${curHolePos < 0 || curHolePos >= r.holeNumbers.length - 1 ? 'disabled' : ''} title="Next hole">Hole ▶</button>
          `
          : '';
      const walkHint =
        isDesktop && r.viewMode === 'walk' && !state.pointerLocked
          ? '<span class="muted small">Click scene to walk &amp; look</span>'
          : '';
      const replayTopBar = `
        <header class="top-bar" data-key="replay-top-bar">
          <div class="brand-cluster">
            <span class="brand-dot"></span>
            <strong class="brand-name">🎬 Replay</strong>
            <span class="mode-pill">${escapeHtml(r.courseName)} • Hole ${r.holeIndex + 1}</span>
          </div>
          <div class="top-actions">
            ${holeNavHtml}
            <button class="chip-btn" data-action="watch-replay" title="Load another course replay JSON">📂 Load Course</button>
            ${state.xrSupported ? '<button class="chip-btn chip-accent" data-action="toggle-xr" title="Watch Replay in VR">🥽 VR</button>' : ''}
            <button class="chip-btn chip-accent" data-action="replay-exit">✕ Exit Replay</button>
          </div>
        </header>
      `;
      const replayBottomBar = `
        ${isDesktop && r.viewMode === 'walk' && state.pointerLocked ? '<div class="crosshair" aria-hidden="true"></div>' : ''}
        <div class="spectate-bar" data-key="match-replay-bar">
          <span class="stroke-badge">Shot ${Math.min(r.totalShots, r.shotIndex + 1)}/${r.totalShots}</span>
          <span class="spectate-label">⛳ <strong>${escapeHtml(r.focusAlias)}</strong>${r.finished ? ' • Complete' : r.paused ? ' • Paused' : ''}</span>
          ${walkHint}
          <button class="chip-btn" data-action="replay-prev-shot" ${r.shotIndex <= 0 ? 'disabled' : ''} title="Previous shot (←)">⏮</button>
          <button class="chip-btn chip-accent" data-action="${r.finished ? 'replay-restart' : 'replay-toggle-pause'}" title="Play / Pause (Space)">${r.finished ? '↻ Replay' : r.paused ? '▶ Play' : '⏸ Pause'}</button>
          <button class="chip-btn" data-action="replay-next-shot" ${r.shotIndex >= r.totalShots - 1 ? 'disabled' : ''} title="Next shot (→)">⏭</button>
          <button class="chip-btn" data-action="replay-cycle-speed" title="Playback speed (0.25x - 4x)">⏩ ${r.playbackSpeed}×</button>
          <button class="chip-btn ${r.viewMode === 'follow' ? 'chip-live' : ''}" data-action="replay-toggle-view">${r.viewMode === 'overview' ? '📷 Follow' : '🗺 Overview'}</button>
          ${isDesktop ? `<button class="chip-btn ${r.viewMode === 'walk' ? 'chip-live' : ''}" data-action="replay-toggle-walk" title="Walk & fly freely around the course (W)">🚶 Walk (W)</button>` : ''}
        </div>
        <input id="replay-file-input" type="file" accept=".json,.puttputt-replay.json" style="display:none" />
      `;
      const nextHtml = `${replayTopBar}${bannerHtml}${replayBottomBar}`;
      if (nextHtml === this.lastRenderedHtml) return;
      this.lastRenderedHtml = nextHtml;
      morphHtml(this.root, nextHtml);
      return;
    }

    if (state.mode === 'designer') {
      const playtestHud = state.putting.active
        ? this.renderCollapsedHud(state)
        : '';
      const nextHtml = `${renderDesignerStudioHtml(state, bannerHtml, playtestHud)}${controlsGuideHtml}`;
      if (nextHtml === this.lastRenderedHtml) return;
      this.lastRenderedHtml = nextHtml;
      morphHtml(this.root, nextHtml);
      return;
    }

    const tutView = getTutorialStepView(state);
    const menuBlocksTutorial =
      Boolean(tutView) &&
      !state.menuCollapsed &&
      tutView?.step !== 'solo' &&
      tutView?.step !== 'multiplayer' &&
      tutView?.step !== 'settings';
    const spot = menuBlocksTutorial ? 'menu_btn' : tutView?.spotlight;
    const spotClass = (id: NonNullable<typeof spot>): string =>
      spot === id ? ' tutorial-spotlight' : '';

    const m = state.match;
    const onCourse = m.phase !== 'clubhouse';
    const canSwitchHole =
      onCourse &&
      m.holeCount > 1 &&
      (!m.isMultiplayer ||
        Boolean(state.activeRoom?.isHost) ||
        (state.activeRoom?.players.length ?? 0) <= 1);
    const modeLabel = onCourse
      ? `Hole ${m.holeIndex + 1}/${m.holeCount} • ${m.holeName} • Par ${m.par}`
      : 'Clubhouse';

    const hostHoleSwitcherHtml = (idSuffix: string) =>
      canSwitchHole
        ? `<div class="preset-group hole-jump-group" role="group" aria-label="Jump to Hole" data-key="host-hole-switcher-${idSuffix}">
             <button class="chip-btn" data-action="prev-hole" ${m.holeIndex <= 0 ? 'disabled' : ''} title="Previous hole">◀</button>
             <select id="host-hole-select-${idSuffix}" class="chip-btn hole-select-compact" data-hole-select="1" aria-label="Jump to hole" title="Host quick hole switcher">
               ${m.holePars
                 .map((par, i) => {
                   const name = m.holeNames[i] ?? `Hole ${i + 1}`;
                   return `<option value="${i}" ${i === m.holeIndex ? 'selected' : ''}>H${i + 1}: ${escapeHtml(name)} (P${par})</option>`;
                 })
                 .join('')}
             </select>
             <button class="chip-btn" data-action="jump-next-hole" ${m.holeIndex >= m.holeCount - 1 ? 'disabled' : ''} title="Next hole">▶</button>
           </div>`
        : '';

    const voiceLabel = !state.voice.connected
      ? '🎙 Voice'
      : state.voice.receiveOnly
        ? '🎧 Listen'
        : state.voice.muted
          ? '🔇 Muted'
          : '🎙 Live';

    const voiceBtnHtml = activeRoom
      ? `<button class="chip-btn ${state.voice.connected && !state.voice.muted ? 'chip-live' : ''}${spotClass('voice_btn')}" data-action="quick-voice">${voiceLabel}</button>`
      : '';

    const vrBtnHtml = state.xrSupported
      ? `<button class="chip-btn chip-accent${spotClass('vr_btn')}" data-action="toggle-xr" title="Enter VR">🥽 VR</button>`
      : '';

    const fsBtnHtml = state.fullscreenSupported
      ? `<button class="chip-btn ${state.isFullscreen ? 'chip-live' : ''}" data-action="toggle-fullscreen" title="${state.isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}" aria-label="${state.isFullscreen ? 'Exit Fullscreen' : 'Enter Fullscreen'}">${state.isFullscreen ? '⛶ Exit' : '⛶ Full'}</button>`
      : '';

    const willLeaveRoom = willReturnToClubhouseLeaveRoom(state);
    const clubhouseBtnLabel = willLeaveRoom ? '🚪 Leave' : '🏠 Clubhouse';
    const clubhouseBtnTitle = willLeaveRoom
      ? 'Leave multiplayer match and return to Clubhouse'
      : 'Return to Clubhouse';

    const isDesktop = state.platform === 'desktop';
    const puttKeyHint = isDesktop ? ' (P)' : '';
    const walkKeyHint = isDesktop ? ' (W)' : '';
    const holeKeyHint = isDesktop ? ' (H)' : '';

    const topPopupHtml = this.topPopupOpen
      ? `
        <div class="top-popup-backdrop" data-action="close-top-popup" data-key="top-popup-backdrop"></div>
        <div class="top-overflow-popup" data-key="top-overflow-popup" role="menu">
          ${
            canSwitchHole
              ? `<div class="top-popup-section">
                   <span class="top-popup-label">Switch Hole</span>
                   ${hostHoleSwitcherHtml('popup')}
                 </div>`
              : ''
          }
          <div class="top-popup-section">
            <span class="top-popup-label">Camera &amp; Play</span>
            <div class="top-popup-grid">
              <button class="chip-btn ${state.putting.active && !state.putting.walkMode ? 'chip-live' : ''}${spotClass('putt_btn')}" data-action="cam-putt" data-popup-close="1">⛳ Putt${puttKeyHint}</button>
              <button class="chip-btn ${state.putting.walkMode ? 'chip-live' : ''}${spotClass('walk_btn')}" data-action="cam-walk" data-popup-close="1">🚶 Walk${walkKeyHint}</button>
              ${onCourse ? '' : '<button class="chip-btn" data-action="cam-board" data-popup-close="1">📋 Board</button>'}
              <button class="chip-btn ${!state.putting.active && !state.putting.walkMode ? 'chip-live' : ''}${spotClass('overview_btn')}" data-action="cam-overview" data-popup-close="1">🗺 ${onCourse ? 'Hole' : 'Island'}${holeKeyHint}</button>
            </div>
          </div>
          <div class="top-popup-section">
            <span class="top-popup-label">${onCourse ? 'Match' : 'Practice'}</span>
            <div class="top-popup-grid">
              ${
                onCourse
                  ? `<button class="chip-btn ${m.scorecardOpen ? 'chip-accent' : ''}" data-action="toggle-scorecard" data-popup-close="1">📋 Score</button>
                     <button class="chip-btn" data-action="return-clubhouse" data-popup-close="1" title="${clubhouseBtnTitle}">${clubhouseBtnLabel}</button>`
                  : `<button class="chip-btn ${state.putting.placingBall ? 'chip-accent' : ''}" data-action="place-ball" data-popup-close="1">📍 Place</button>
                     <button class="chip-btn" data-action="reset-ball" data-popup-close="1">↺ Tee</button>`
              }
            </div>
          </div>
          <div class="top-popup-section">
            <span class="top-popup-label">Display &amp; Menu</span>
            <div class="top-popup-grid">
              ${vrBtnHtml ? `<button class="chip-btn chip-accent${spotClass('vr_btn')}" data-action="toggle-xr" data-popup-close="1">🥽 VR</button>` : ''}
              ${
                state.fullscreenSupported
                  ? `<button class="chip-btn ${state.isFullscreen ? 'chip-live' : ''}" data-action="toggle-fullscreen" data-popup-close="1">${state.isFullscreen ? '⛶ Exit Full' : '⛶ Fullscreen'}</button>`
                  : ''
              }
              <button class="chip-btn${spotClass('menu_btn')}" data-action="toggle-menu" data-popup-close="1">
                ${state.menuCollapsed ? '☰ Open Menu' : '✕ Hide Menu'}
              </button>
            </div>
          </div>
        </div>
      `
      : '';

    const topBarHtml = `
      <header class="top-bar" data-key="top-bar">
        <div class="brand-cluster">
          <span class="brand-dot"></span>
          <strong class="brand-name">PuttPutt</strong>
          <span class="mode-pill" title="${escapeHtml(modeLabel)}">${escapeHtml(modeLabel)}</span>
        </div>

        <div class="top-actions">
          <div class="top-inline-extras">
            ${hostHoleSwitcherHtml('bar')}
            <div class="preset-group" role="group" aria-label="Camera Views">
              <button class="chip-btn ${state.putting.active && !state.putting.walkMode ? 'chip-live' : ''}${spotClass('putt_btn')}" data-action="cam-putt">⛳ Putt${puttKeyHint}</button>
              <button class="chip-btn ${state.putting.walkMode ? 'chip-live' : ''}${spotClass('walk_btn')}" data-action="cam-walk">Walk${walkKeyHint}</button>
              ${onCourse ? '' : '<button class="chip-btn" data-action="cam-board">Board</button>'}
              <button class="chip-btn ${!state.putting.active && !state.putting.walkMode ? 'chip-live' : ''}${spotClass('overview_btn')}" data-action="cam-overview">${onCourse ? 'Hole' : 'Island'}${holeKeyHint}</button>
            </div>
            ${
              onCourse
                ? `<button class="chip-btn ${m.scorecardOpen ? 'chip-accent' : ''}" data-action="toggle-scorecard">📋 Score</button>
                   <button class="chip-btn" data-action="return-clubhouse" title="${clubhouseBtnTitle}">${clubhouseBtnLabel}</button>`
                : ''
            }
            ${
              state.putting.active && !onCourse
                ? `<button class="chip-btn ${state.putting.placingBall ? 'chip-accent' : ''}" data-action="place-ball">📍 Place</button>
                   <button class="chip-btn" data-action="reset-ball">↺ Tee</button>`
                : ''
            }
            ${voiceBtnHtml}
            ${vrBtnHtml}
            ${fsBtnHtml}
            <button class="chip-btn${spotClass('menu_btn')}" data-action="toggle-menu">
              ${state.menuCollapsed ? 'Menu' : 'Hide'}
            </button>
          </div>

          <div class="top-compact-actions">
            ${voiceBtnHtml}
            ${vrBtnHtml || fsBtnHtml}
            <button class="chip-btn ${!state.tutorial.controlsGuideCollapsed ? 'chip-live' : ''}${spotClass('controls_btn')}" data-action="toggle-controls-guide" aria-expanded="${!state.tutorial.controlsGuideCollapsed ? 'true' : 'false'}" aria-label="Toggle controls guide" title="Show or hide controls">
              ?
            </button>
            <button class="chip-btn ${this.topPopupOpen ? 'chip-accent' : ''}${spot === 'putt_btn' || spot === 'walk_btn' || spot === 'overview_btn' || spot === 'menu_btn' ? ' tutorial-spotlight' : ''}" data-action="toggle-top-popup" aria-expanded="${this.topPopupOpen ? 'true' : 'false'}" aria-label="Open menu and actions">
              ${this.topPopupOpen ? '✕' : '☰'}
            </button>
          </div>
        </div>
        ${topPopupHtml}
      </header>
    `;

    const panelHtml =
      state.menuCollapsed || (state.replay.active && state.replay.kind === 'shot')
        ? this.renderCollapsedHud(state)
        : `
      <aside class="clubhouse-panel" data-key="clubhouse-panel" aria-label="Clubhouse Menu">
        <nav class="tab-bar" role="tablist">
          ${activeRoom ? '' : this.renderTab('home', 'Clubhouse', state.activeTab)}
          ${activeRoom ? '' : this.renderTab('solo', 'Solo', state.activeTab, spot === 'tab_solo')}
          ${this.renderTab('multiplayer', activeRoom ? `Room (${activeRoom.players.length})` : 'Multiplayer', state.activeTab, spot === 'tab_multiplayer')}
          ${activeRoom ? '' : this.renderTab('designer', 'Designer', state.activeTab)}
          ${this.renderTab('settings', 'Settings', state.activeTab, spot === 'tab_settings')}
        </nav>
        <div class="tab-body">
          ${this.renderTabBody(state)}
        </div>
      </aside>
    `;

    const matchOverlaysHtml = this.renderMatchOverlays(state);
    const sharedReplayToastHtml = this.renderPendingSharedReplayToast(state);
    const tutorialHtml = this.renderTutorialCard(state);
    const tutorialLeaveRoomHtml = this.renderTutorialLeaveRoomModal(state);
    const nextHtml = `${topBarHtml}${bannerHtml}${sharedReplayToastHtml}${panelHtml}${tutorialHtml}${tutorialLeaveRoomHtml}${controlsGuideHtml}${matchOverlaysHtml}`;
    if (nextHtml === this.lastRenderedHtml) return;
    this.lastRenderedHtml = nextHtml;
    morphHtml(this.root, nextHtml);
  }

  private renderTutorialLeaveRoomModal(state: AppUiState): string {
    if (!state.tutorialLeaveRoomPrompt || !state.activeRoom || state.inXr) {
      return '';
    }
    return `
      <div class="match-modal-backdrop" data-key="tut-leave-room-modal">
        <div class="match-modal" role="dialog" aria-modal="true" aria-labelledby="tut-leave-room-title">
          <div class="modal-header-row">
            <h2 id="tut-leave-room-title">🎓 Leave Room for Tutorial?</h2>
          </div>
          <p class="muted">You can't do the tutorial while connected to a multiplayer room. Would you like to leave <strong>${escapeHtml(state.activeRoom.name)}</strong> and start the tutorial?</p>
          <div class="modal-actions">
            <button class="secondary-btn" data-action="tut-cancel-leave-room">Stay in Room</button>
            <button class="primary-btn" data-action="tut-confirm-leave-room">Leave &amp; Start Tutorial</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderTutorialCard(state: AppUiState): string {
    const view = getTutorialStepView(state);
    if (!view) return '';

    const progressPct =
      view.totalSteps > 0
        ? Math.round((view.stepNumber / view.totalSteps) * 100)
        : 100;

    const choicesHtml =
      view.kind === 'choice' && view.choices
        ? `<div class="tutorial-choices">
             ${view.choices
               .map(
                 (c) => `
               <button class="action-card tutorial-choice-btn" data-tut-method="${escapeHtml(c.method)}">
                 <strong>${escapeHtml(c.title)}</strong>
                 <span>${escapeHtml(c.desc)}</span>
               </button>
             `
               )
               .join('')}
           </div>`
        : '';

    const isMenuStep =
      view.step === 'solo' ||
      view.step === 'multiplayer' ||
      view.step === 'settings';
    const menuBlockingHtml =
      !state.menuCollapsed && !isMenuStep
        ? `<div class="tutorial-menu-warn">
             <span>⚠ ${
               state.platform === 'mobile'
                 ? 'Menu is open — tap ☰ → Hide Menu in the top-right to close it.'
                 : 'Menu is open — click Hide in the top-right bar to close it.'
             }</span>
           </div>`
        : '';

    const tryBadgeHtml =
      view.kind === 'try' && view.actionHint
        ? `<div class="tutorial-try-pill">🎯 ${escapeHtml(view.actionHint)}</div>`
        : '';

    const footerHtml =
      view.kind === 'confirm'
        ? `<div class="tutorial-footer">
             <button class="primary-btn" data-action="tut-next">${escapeHtml(view.confirmLabel ?? 'Okay')}</button>
           </div>`
        : view.kind === 'try'
          ? `<div class="tutorial-footer tutorial-footer-try">
               <button class="text-btn" data-action="tut-next">${escapeHtml(view.confirmLabel ?? 'Next →')}</button>
             </div>`
          : '';

    return `
      <section class="tutorial-card tutorial-pos-${view.placement}" data-key="tutorial-card" aria-label="Tutorial Guide">
        <div class="tutorial-header">
          <span class="tutorial-badge">${escapeHtml(view.badge)}</span>
          <button class="text-btn tutorial-skip-btn" data-action="tut-skip" title="Disable tutorial hints">Skip Tutorial</button>
        </div>
        ${
          view.totalSteps > 0
            ? `<div class="tutorial-progress-track" aria-hidden="true">
                 <div class="tutorial-progress-fill" style="width:${progressPct}%"></div>
               </div>`
            : ''
        }
        <h3 class="tutorial-title">${escapeHtml(view.title)}</h3>
        <p class="tutorial-body">${escapeHtml(view.body)}</p>
        ${menuBlockingHtml}
        ${choicesHtml}
        ${tryBadgeHtml}
        ${footerHtml}
      </section>
    `;
  }

  private renderControlsGuideDock(state: AppUiState): string {
    if (state.inXr) return '';
    // Hide while a full match summary / scorecard modal is up or Clubhouse menu panel covers left side on small screens
    const m = state.match;
    if (
      m.phase === 'hole_summary' ||
      m.phase === 'course_complete' ||
      m.scorecardOpen
    ) {
      return '';
    }
    const model = getControlsGuideModel(state);
    const collapsed = state.tutorial.controlsGuideCollapsed;
    const inDesigner =
      state.mode === 'designer' && !state.designer.snapshot?.playtesting;
    const dockClass = `controls-guide-dock${inDesigner ? ' in-designer' : ''}${collapsed ? ' collapsed' : ''}`;
    const tutSpot = getTutorialStepView(state)?.spotlight;

    if (collapsed) {
      return `
        <div class="${dockClass}" data-key="controls-guide-dock">
          <button class="controls-guide-pill${tutSpot === 'controls_btn' ? ' tutorial-spotlight' : ''}" data-action="toggle-controls-guide" title="Show available controls for ${escapeHtml(model.modeTitle)}" aria-expanded="false">
            <span>${model.icon}</span>
            <strong>Controls</strong>
            <span class="controls-guide-caret">▴</span>
          </button>
        </div>
      `;
    }

    const rows = model.items
      .map(
        (item) => `
          <div class="controls-guide-row">
            <kbd class="controls-kbd">${escapeHtml(item.keys)}</kbd>
            <span class="controls-desc">${escapeHtml(item.label)}</span>
          </div>
        `
      )
      .join('');

    return `
      <aside class="${dockClass}" data-key="controls-guide-dock" aria-label="Mode Controls">
        <div class="controls-guide-header">
          <span class="controls-guide-title">${model.icon} ${escapeHtml(model.modeTitle)}</span>
          <button class="icon-btn controls-guide-toggle${tutSpot === 'controls_close_btn' ? ' tutorial-spotlight' : ''}" data-action="toggle-controls-guide" title="Hide controls guide" aria-label="Hide controls guide" aria-expanded="true">▾</button>
        </div>
        <div class="controls-guide-list">${rows}</div>
      </aside>
    `;
  }

  private renderScorecardTable(state: AppUiState): string {
    const m = state.match;
    const isRanked = m.scoringMode === 'ranked';
    const pars = m.holePars;
    const totalPar = pars.reduce((s, p) => s + p, 0);
    const holeHeaders = pars
      .map(
        (_, i) =>
          `<th class="${i === m.holeIndex ? 'sc-active-col' : ''}">${i + 1}</th>`
      )
      .join('');
    const parCells = pars
      .map(
        (par, i) =>
          `<td class="${i === m.holeIndex ? 'sc-active-col' : ''}">${par}</td>`
      )
      .join('');

    const playerRows = m.scorecardRows
      .map((row) => {
        const cells = row.strokesByHole
          .map((s, i) => {
            const finished = Boolean(row.sunkByHole[i]);
            const holeScore = row.holeScoreByHole[i];
            const cls = [
              i === m.holeIndex ? 'sc-active-col' : '',
              s !== null && !finished ? 'sc-in-progress' : '',
              s !== null && finished && s < (pars[i] ?? 3) ? 'sc-under' : '',
              s !== null && finished && s > (pars[i] ?? 3) ? 'sc-over' : '',
            ]
              .filter(Boolean)
              .join(' ');
            let label = '—';
            let titleAttr = '';
            if (isRanked) {
              if (holeScore !== null) {
                label = String(holeScore);
                if (s !== null) {
                  titleAttr = ` title="Hole rank ${holeScore} (${s} ${s === 1 ? 'putt' : 'putts'})"`;
                }
              } else if (s !== null) {
                label = finished ? `${s}p` : `${s}…`;
                titleAttr = ` title="${s} ${s === 1 ? 'putt' : 'putts'} (waiting for hole rank)"`;
              }
            } else if (s !== null) {
              label = finished ? String(s) : `${s}…`;
            }
            return `<td class="${cls}"${titleAttr}>${label}</td>`;
          })
          .join('');
        const totalDisplay = isRanked
          ? row.totalScore || '—'
          : row.totalStrokes || '—';
        const totalTitle =
          isRanked && row.totalStrokes > 0
            ? ` title="${row.totalScore} rank pts (${row.totalStrokes} putts)"`
            : '';
        return `
          <tr class="${row.isLocal ? 'sc-local-row' : ''}" data-key="sc-${escapeHtml(row.clientId)}">
            <td class="sc-player-cell">
              <span class="sc-rank">#${row.rank}</span>
              <span class="avatar-dot" style="background:${escapeHtml(renderBallSwatchCss(normalizeBallDesign(row)))}"></span>
              <span>${escapeHtml(row.alias)}</span>
            </td>
            ${cells}
            <td class="sc-total"${totalTitle}>${totalDisplay}</td>
            <td class="sc-rel">${escapeHtml(row.relativeLabel)}</td>
          </tr>
        `;
      })
      .join('');

    return `
      ${isRanked ? '<div class="muted small" style="margin-bottom:6px">🏆 Ranked Scoring — each hole awards your rank (ties share rank, e.g. 1, 1, 3). Lowest total wins; Par compares actual putts.</div>' : ''}
      <div class="scorecard-scroll">
        <table class="scorecard-table">
          <thead>
            <tr>
              <th>Player</th>
              ${holeHeaders}
              <th>${isRanked ? 'Pts' : 'Tot'}</th>
              <th>Par</th>
            </tr>
          </thead>
          <tbody>
            <tr class="sc-par-row">
              <td>Par</td>
              ${parCells}
              <td>${isRanked ? '—' : totalPar}</td>
              <td>E</td>
            </tr>
            ${playerRows}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderPendingSharedReplayToast(state: AppUiState): string {
    const pending = state.replay.pendingSharedReplay;
    if (!pending || state.inXr || state.replay.active) return '';
    return `
      <div class="shared-replay-toast" data-key="shared-replay-toast" role="status">
        <span>🎬 <strong>${escapeHtml(pending.requestedByAlias)}</strong> replayed a shot</span>
        <button class="chip-btn chip-accent" data-action="replay-watch-pending">▶ Watch</button>
        <button class="icon-btn" data-action="replay-dismiss-pending" aria-label="Dismiss">✕</button>
      </div>
    `;
  }

  private renderSaveReplayButton(state: AppUiState): string {
    if (!state.replay.canSaveReplay) return '';
    return '<button class="secondary-btn" data-action="save-replay">💾 Save Replay</button>';
  }

  private renderReplayLastShotButton(state: AppUiState): string {
    if (!state.replay.canReplayLastShot) return '';
    return '<button class="secondary-btn" data-action="replay-last-shot">🎬 Replay Shot</button>';
  }

  private renderSaveRoomCourseButton(state: AppUiState): string {
    const status = getRoomCourseSaveStatus(state);
    if (status === 'none') return '';
    if (status === 'saved') {
      return '<button class="secondary-btn" disabled>✓ Saved to My Courses</button>';
    }
    const label =
      status === 'outdated'
        ? '💾 Update Saved Course'
        : '💾 Save to My Courses';
    return `<button class="secondary-btn" data-action="save-room-course">${label}</button>`;
  }

  private renderMatchOverlays(state: AppUiState): string {
    const m = state.match;
    if (m.phase === 'clubhouse') return '';
    // Temporarily hide scorecard/summary modal while watching a replayed shot so the view is unobstructed
    if (state.replay.active && state.replay.kind === 'shot') return '';

    const isDesktop = state.platform === 'desktop';
    const nextKeyHint = isDesktop ? ' (E)' : '';
    const leaveKeyHint = isDesktop ? ' (Q)' : '';

    const canAdvance =
      !m.isMultiplayer ||
      Boolean(state.activeRoom?.isHost) ||
      (state.activeRoom?.players.length ?? 0) <= 1;

    if (m.phase === 'course_complete') {
      const podium = m.scorecardRows
        .slice(0, 3)
        .map(
          (row) => `
          <div class="podium-item podium-rank-${row.rank}">
            <span class="podium-medal">${row.rank === 1 ? '🥇' : row.rank === 2 ? '🥈' : '🥉'}</span>
            <strong>${escapeHtml(row.alias)}</strong>
            <span>${m.scoringMode === 'ranked' ? `${row.totalScore} pts (${escapeHtml(row.relativeLabel)})` : `${row.totalStrokes} (${escapeHtml(row.relativeLabel)})`}</span>
          </div>
        `
        )
        .join('');

      return `
        <div class="match-modal-backdrop" data-key="match-modal-complete">
          <div class="match-modal">
            <h2 class="panel-title">🏆 ${escapeHtml(m.courseName)} Complete!</h2>
            ${
              m.isNewPersonalBest
                ? `<div class="pb-badge">✨ New Personal Best: ${m.personalBestStrokes} strokes!</div>`
                : m.personalBestStrokes !== null
                  ? `<p class="muted small">Personal Best: ${m.personalBestStrokes} strokes</p>`
                  : ''
            }
            <div class="podium-row">${podium}</div>
            ${this.renderScorecardTable(state)}
            ${!canAdvance ? '<p class="modal-status-note muted small">⏳ Waiting for host to start another round…</p>' : ''}
            <div class="modal-actions">
              ${this.renderReplayLastShotButton(state)}
              ${this.renderSaveReplayButton(state)}
              ${this.renderSaveRoomCourseButton(state)}
              ${canAdvance ? `<button class="primary-btn" data-action="play-again">Play Again${nextKeyHint}</button>` : ''}
              <button class="secondary-btn" data-action="return-clubhouse">${willReturnToClubhouseLeaveRoom(state) ? 'Leave' : 'Return to Clubhouse'}${leaveKeyHint}</button>
            </div>
          </div>
        </div>
      `;
    }

    if (m.phase === 'hole_summary') {
      const isLast = m.holeIndex >= m.holeCount - 1;
      return `
        <div class="match-modal-backdrop" data-key="match-modal-summary">
          <div class="match-modal">
            <h2 class="panel-title">⛳ Hole ${m.holeIndex + 1} Complete — ${escapeHtml(m.holeName)}</h2>
            ${
              m.lastHoleCallout
                ? `<div class="callout-pill">${escapeHtml(m.lastHoleCallout)}</div>`
                : ''
            }
            ${this.renderScorecardTable(state)}
            ${!canAdvance ? '<p class="modal-status-note muted small">⏳ Waiting for host to advance to the next hole…</p>' : ''}
            <div class="modal-actions">
              ${this.renderReplayLastShotButton(state)}
              ${this.renderSaveReplayButton(state)}
              ${this.renderSaveRoomCourseButton(state)}
              ${
                canAdvance
                  ? `<button class="primary-btn" data-action="next-hole">${isLast ? `View Final Podium${nextKeyHint}` : `Start Hole ${m.holeIndex + 2}${nextKeyHint}`}</button>`
                  : ''
              }
              <button class="secondary-btn" data-action="return-clubhouse">${willReturnToClubhouseLeaveRoom(state) ? 'Leave' : 'Clubhouse'}${leaveKeyHint}</button>
            </div>
          </div>
        </div>
      `;
    }

    if (m.scorecardOpen) {
      const replayShotBtn = this.renderReplayLastShotButton(state);
      const saveBtn = this.renderSaveRoomCourseButton(state);
      const saveReplayBtn = this.renderSaveReplayButton(state);
      const footerActions = `${replayShotBtn}${saveReplayBtn}${saveBtn}`;
      return `
        <div class="match-modal-backdrop" data-key="match-modal-scorecard" data-close-scorecard="1">
          <div class="match-modal">
            <div class="modal-header-row">
              <h2 class="panel-subtitle">📋 ${escapeHtml(m.courseName)} Scorecard</h2>
              <button class="icon-btn" data-action="toggle-scorecard" aria-label="Close">✕</button>
            </div>
            ${this.renderScorecardTable(state)}
            ${footerActions ? `<div class="modal-actions">${footerActions}</div>` : ''}
          </div>
        </div>
      `;
    }

    return '';
  }

  private renderCollapsedHud(state: AppUiState): string {
    const p = state.putting;
    const m = state.match;
    const r = state.replay;
    const onCourse = m.phase === 'playing';
    const isMobile = state.platform === 'mobile';
    const isMotion = isMobile && state.settings.mobileSwingMode === 'motion';

    // In-game Instant Shot Replay bar (works cleanly for Desktop & Mobile, with Skip, Walk & View toggle!)
    if (r.active && r.kind === 'shot') {
      const bySuffix =
        r.requestedByAlias && r.requestedByAlias !== r.focusAlias
          ? ` • requested by ${escapeHtml(r.requestedByAlias)}`
          : '';
      const watchingPill =
        r.watchingCount > 0
          ? `<span class="mode-pill" title="Players currently watching this shot replay">👁 ${r.watchingCount} watching</span>`
          : '';
      return `
        ${!isMobile && r.viewMode === 'walk' && state.pointerLocked ? '<div class="crosshair" aria-hidden="true"></div>' : ''}
        <div class="spectate-bar" data-key="shot-replay-bar">
          <span class="stroke-badge">🎬 REPLAY</span>
          <span class="spectate-label">⛳ <strong>${escapeHtml(r.focusAlias)}</strong>${bySuffix}</span>
          ${watchingPill}
          <button class="chip-btn" data-action="replay-toggle-view">${r.viewMode === 'overview' ? '📷 Follow Ball' : '🗺 Overview'}</button>
          ${!isMobile ? `<button class="chip-btn ${r.viewMode === 'walk' ? 'chip-live' : ''}" data-action="replay-toggle-walk" title="Walk & fly freely (W)">🚶 Walk</button>` : ''}
          <button class="chip-btn chip-accent" data-action="replay-skip">⏭ Skip</button>
        </div>
      `;
    }

    const replayShotBtn =
      onCourse && r.canReplayLastShot
        ? `<button class="chip-btn" data-action="replay-last-shot" title="Replay your last shot">🎬 Replay</button>`
        : '';

    // Brief celebratory turn-start cue only when your turn begins (auto-fades so the
    // hole & aiming line stay 100% unobstructed; watching status lives in the bottom bar!)
    const turnBanner =
      onCourse &&
      m.isMultiplayer &&
      m.mode === 'turn_based' &&
      m.isLocalTurn &&
      m.turnNotification &&
      !p.sunk
        ? `
          <div class="turn-pill turn-yours turn-announce" data-key="turn-pill-${m.turnNotificationSeq}">
            <span>⛳ Your Turn!</span>
          </div>
        `
        : '';

    const sunkCard =
      p.sunk && m.phase === 'clubhouse'
        ? `
          <div class="sunk-toast">
            <strong>⛳ Sunk ${escapeHtml(p.sunkCupLabel ?? 'Cup')}!</strong>
            <span>${p.strokes} stroke${p.strokes === 1 ? '' : 's'}</span>
            <button class="primary-btn" data-action="reset-ball">Drop Ball on Tee</button>
          </div>
        `
        : p.sunk && onCourse
          ? `
            <div class="sunk-toast">
              <strong>${
                m.lastHoleCallout === 'Stroke Limit'
                  ? '⛔ Stroke Limit Reached'
                  : `⛳ ${escapeHtml(m.lastHoleCallout ?? 'In the Cup!')}`
              }</strong>
              <span>${p.strokes} stroke${p.strokes === 1 ? '' : 's'} • ${
                m.lastHoleCallout === 'Stroke Limit'
                  ? 'Waiting for next hole…'
                  : 'Finishing hole…'
              }</span>
            </div>
          `
          : '';

    // Persistent Desktop Walk Mode HUD (first-person walking + E to putt over the ball)
    if (p.walkMode) {
      const canPuttNow =
        p.ballAtRest &&
        !p.sunk &&
        (m.phase === 'clubhouse' || m.canPutt);
      const waitingOther =
        onCourse &&
        m.isMultiplayer &&
        m.mode === 'turn_based' &&
        !m.isLocalTurn &&
        !p.sunk;
      const skipBtn =
        waitingOther && state.activeRoom?.isHost
          ? `<button class="chip-btn" data-action="skip-turn" ${
              m.canSkipTurn ? '' : 'disabled'
            } title="${
              m.canSkipTurn
                ? 'Skip inactive player turn'
                : 'Cannot skip while player is actively playing'
            }">${
              m.canSkipTurn
                ? 'Skip Turn'
                : m.skipTurnWaitSec > 0
                  ? `Skip (${m.skipTurnWaitSec}s)`
                  : 'Playing…'
            }</button>`
          : '';
      const statusBadge = p.sunk
        ? `${m.lastHoleCallout === 'Stroke Limit' ? '⛔' : '⛳'} ${escapeHtml(m.lastHoleCallout ?? 'Finished')} (${p.strokes})`
        : `Strokes: <strong>${p.strokes}${onCourse ? `/${m.strokeCap}` : ''}</strong>`;
      const hintText = p.walkPutting
        ? p.armed
          ? 'Swing mouse Left / Right (Click or Esc to cancel)'
          : 'Ready to putt'
        : waitingOther
          ? `👀 ${escapeHtml(m.activeTurnAlias ?? 'Other player')}'s turn`
          : !state.pointerLocked
            ? 'Click scene to walk & look'
            : canPuttNow && p.walkNearBall
              ? '⛳ Press E to Putt!'
              : canPuttNow
                ? 'Walk to ball & press E'
                : p.ballAtRest
                  ? 'Walking'
                  : 'Ball rolling…';

      return `
        ${turnBanner}
        ${sunkCard}
        ${state.pointerLocked && !p.walkPutting ? '<div class="crosshair" aria-hidden="true"></div>' : ''}
        <div class="putt-hud-bar" data-key="walk-hud-bar">
          <span class="stroke-badge">${statusBadge}</span>
          <span class="putt-hint">${hintText}</span>
          ${skipBtn}
          ${
            onCourse && !p.sunk && (m.isLocalTurn || m.mode !== 'turn_based')
              ? `<button class="chip-btn" data-action="reset-last-safe" ${p.canResetBall ? '' : 'disabled'} title="${p.canResetBall ? (p.resetIsFree ? 'Reset ball further back to an earlier lie (no extra stroke)' : 'Reset ball to previous lie (+1 stroke)') : 'Cannot reset from the initial tee'}">↺ Reset ${p.resetIsFree ? '(Free)' : '(+1)'}</button>`
              : ''
          }
          ${replayShotBtn}
          ${onCourse ? '<button class="chip-btn" data-action="toggle-scorecard">📋 Score (Tab)</button>' : ''}
        </div>
      `;
    }

    if (!state.putting.active) {
      return `${state.pointerLocked ? '<div class="crosshair" aria-hidden="true"></div>' : ''}`;
    }

    const waitingOnOtherTurn =
      onCourse &&
      m.isMultiplayer &&
      m.mode === 'turn_based' &&
      !m.isLocalTurn &&
      !p.sunk;

    const spectatingOthers =
      onCourse &&
      (state.spectating ||
        (m.unfinishedPlayers.length > 0 &&
          (p.sunk || (m.mode === 'turn_based' && !m.isLocalTurn))) ||
        waitingOnOtherTurn);

    if (spectatingOthers) {
      const target =
        m.unfinishedPlayers.find(
          (u) => u.clientId === m.spectateTargetClientId
        ) ?? m.unfinishedPlayers[0];
      const watchingName =
        target?.alias ??
        m.activeTurnAlias ??
        (state.spectating ? 'Active Players' : 'Next Player');
      const watchingStrokes =
        target !== undefined ? ` (${target.strokes} str)` : '';
      const hasMultiple = m.unfinishedPlayers.length > 1;
      const viewLabel =
        m.spectateView === 'overview' ? '📷 Follow Ball' : '🗺 Hole View';
      const statusBadge = state.spectating
        ? '👀 Spectator'
        : p.sunk
          ? `${m.lastHoleCallout === 'Stroke Limit' ? '⛔' : '⛳'} ${escapeHtml(m.lastHoleCallout ?? 'Finished')} (${p.strokes})`
          : `Strokes: ${p.strokes}/${m.strokeCap}`;
      const skipBtn =
        !m.isLocalTurn &&
        m.mode === 'turn_based' &&
        state.activeRoom?.isHost
          ? `<button class="chip-btn" data-action="skip-turn" ${
              m.canSkipTurn ? '' : 'disabled'
            } title="${
              m.canSkipTurn
                ? 'Skip inactive player turn'
                : 'Cannot skip while player is actively playing'
            }">${
              m.canSkipTurn
                ? 'Skip Turn'
                : m.skipTurnWaitSec > 0
                  ? `Skip (${m.skipTurnWaitSec}s)`
                  : 'Playing…'
            }</button>`
          : '';
      const joinPlayBtn = state.spectating
        ? `<button class="chip-btn" data-action="toggle-spectate" title="Spawn your ball and join play">⛳ Join Play</button>`
        : '';
      return `
        <div class="spectate-bar" data-key="spectate-bar">
          <span class="stroke-badge">${statusBadge}</span>
          <div class="spectate-target">
            ${hasMultiple ? '<button class="chip-btn" data-action="spectate-prev" aria-label="Previous player">◀</button>' : ''}
            <span class="spectate-label">👀 Watching <strong>${escapeHtml(watchingName)}</strong>${watchingStrokes}</span>
            ${hasMultiple ? '<button class="chip-btn" data-action="spectate-next" aria-label="Next player">▶</button>' : ''}
          </div>
          ${joinPlayBtn}
          ${skipBtn}
          ${replayShotBtn}
          <button class="chip-btn" data-action="spectate-view">${viewLabel}</button>
          ${
            !isMobile
              ? `<button class="chip-btn ${state.putting.walkMode ? 'chip-live' : ''}" data-action="cam-walk">🚶 Walk (W)</button>`
              : ''
          }
          <button class="chip-btn" data-action="toggle-scorecard">📋 Score${isMobile ? '' : ' (Tab)'}</button>
        </div>
      `;
    }

    // When sunk on a course (waiting for hole summary transition), never show putting controls
    if (p.sunk && onCourse) {
      return `${sunkCard}`;
    }

    const desktopCanPuttNow =
      p.ballAtRest &&
      !p.sunk &&
      !p.syncingShot &&
      (m.phase === 'clubhouse' || m.canPutt);
    const touchpadFriendly = state.settings.touchpadFriendly;
    const showDesktopPuttBtn = touchpadFriendly || p.lastInputTouch;
    const desktopIdleLabel =
      !touchpadFriendly && p.lastInputTouch
        ? '⛳ SWIPE UP TO PUTT'
        : '⛳ PUTT — CLICK, DRAG, OR SWIPE UP';
    const desktopBar = `
      <div class="desktop-putt-hud" data-key="desktop-putt-hud">
        ${
          !p.placingBall && showDesktopPuttBtn
            ? `<div id="desktop-putt-btn" class="desktop-putt-btn ${p.armed ? 'armed' : ''} ${desktopCanPuttNow || p.armed ? '' : 'disabled'}" data-idle-label="${desktopIdleLabel}" role="button" aria-label="Putt">
                 ${
                   p.armed
                     ? '⛳ SWING TO PUTT • CLICK OR ESC TO CANCEL'
                     : desktopCanPuttNow
                       ? desktopIdleLabel
                       : p.syncingShot
                         ? 'SYNCING SHOT…'
                         : 'BALL ROLLING…'
                 }
               </div>`
            : ''
        }
        <div class="putt-hud-bar" data-key="putt-hud-bar">
          <span class="stroke-badge">Strokes: <strong>${p.strokes}${onCourse ? `/${m.strokeCap}` : ''}</strong></span>
          <span class="putt-hint">
            ${
              p.placingBall
                ? 'Click anywhere on the green to drop your ball'
                : p.armed
                  ? 'Pull back & push forward to putt (Click or Esc to cancel)'
                  : p.rotating
                    ? 'Move mouse to rotate view (Click or Esc to stop)'
                    : p.ballAtRest
                      ? touchpadFriendly
                        ? 'Click/drag anywhere to rotate • Click or drag PUTT above'
                        : p.lastInputTouch
                          ? 'Drag anywhere to rotate • Swipe up on PUTT above'
                          : 'Left-click/drag anywhere to putt • Right-click/drag to rotate'
                      : touchpadFriendly
                        ? 'Ball rolling… (Click/drag anywhere to rotate)'
                        : p.lastInputTouch
                          ? 'Ball rolling… (Drag anywhere to rotate)'
                          : 'Ball rolling… (Right-click/drag to rotate)'
            }
          </span>
          ${onCourse ? '' : `<button class="chip-btn ${p.placingBall ? 'chip-accent' : ''}" data-action="place-ball">📍 Place (B)</button>`}
          ${
            onCourse && !p.sunk && (m.isLocalTurn || m.mode !== 'turn_based')
              ? `<button class="chip-btn" data-action="reset-last-safe" ${p.canResetBall ? '' : 'disabled'} title="${p.canResetBall ? (p.resetIsFree ? 'Reset ball further back to an earlier lie (no extra stroke)' : 'Reset ball to previous lie (+1 stroke)') : 'Cannot reset from the initial tee'}">↺ Reset ${p.resetIsFree ? '(Free)' : '(+1)'}</button>`
              : ''
          }
          ${replayShotBtn}
        </div>
      </div>
    `;

    // Swipe pad sits ABOVE the control buttons (with a healthy bottom margin) so users
    // never accidentally trigger native OS swipe-up-from-bottom gestures!
    const mobileIdleLabel = '⛳ SWIPE UP TO PUTT • SPEED & ANGLE CONTROL SHOT';
    const mobileCanPuttNow =
      p.ballAtRest &&
      !p.sunk &&
      !p.syncingShot &&
      (m.phase === 'clubhouse' || m.canPutt);
    const mobileTouchControls = `
      <div class="mobile-putt-hud" data-key="mobile-putt-hud">
        ${
          p.placingBall
            ? `<div class="roam-hint">Tap anywhere on the green to place your ball</div>`
            : `<div id="touch-putt-pad" class="touch-putt-pad ${p.armed ? 'armed' : ''} ${mobileCanPuttNow || p.armed ? '' : 'disabled'}" data-idle-label="${mobileIdleLabel}" role="button" aria-label="Putt">
                 ${
                   mobileCanPuttNow
                     ? mobileIdleLabel
                     : p.syncingShot
                       ? 'SYNCING SHOT…'
                       : p.ballAtRest
                         ? 'WAITING…'
                         : 'BALL ROLLING…'
                 }
               </div>`
        }
        <div class="mobile-putt-row">
          <span class="stroke-badge">Strokes: <strong>${p.strokes}</strong></span>
          ${
            onCourse
              ? !p.sunk && (m.isLocalTurn || m.mode !== 'turn_based')
                ? `<button class="chip-btn" data-action="reset-last-safe" ${p.canResetBall ? '' : 'disabled'} title="${p.canResetBall ? (p.resetIsFree ? 'Reset ball further back to an earlier lie (no extra stroke)' : 'Reset ball to previous lie (+1 stroke)') : 'Cannot reset from the initial tee'}">↺ Reset ${p.resetIsFree ? '(Free)' : '(+1)'}</button>`
                : ''
              : `<button class="chip-btn ${p.placingBall ? 'chip-accent' : ''}" data-action="place-ball">📍 Place</button>`
          }
          ${replayShotBtn}
          <button class="chip-btn" data-action="switch-mobile-swing">Magic Window</button>
        </div>
      </div>
    `;

    const followBall = state.settings.followBall;
    const enableMotionSpot =
      getTutorialStepView(state)?.spotlight === 'enable_motion_btn'
        ? ' tutorial-spotlight'
        : '';
    const mobileMotionControls = `
      <div class="magic-window-hud" data-key="magic-window-hud">
        ${
          p.motionPermission === 'unknown'
            ? `<button class="primary-btn magic-perm-btn${enableMotionSpot}" data-action="enable-motion">Enable Phone Motion Sensors</button>`
            : p.motionPermission === 'denied' || p.motionPermission === 'unsupported'
              ? `<div class="roam-hint">Motion sensors unavailable — switch to Touch Mode below.</div>`
              : p.magicAwayFromBall && !followBall && p.ballAtRest && !p.sunk
                ? `<button class="primary-btn motion-arm-btn" data-action="magic-go-to-ball">📍 GO TO BALL</button>`
                : !p.ballAtRest && !followBall
                  ? `<button class="motion-arm-btn" data-action="toggle-follow-ball">🎯 FOLLOW BALL</button>`
                  : `<button id="motion-arm-btn" class="motion-arm-btn ${p.armed ? 'armed' : ''}">
                       ${
                         p.armed
                           ? 'ARMED — SWING TOWARD HOLE'
                           : p.ballAtRest
                             ? 'HOLD TO ARM • TILT UP TO LOOK AT HOLE'
                             : 'FOLLOWING BALL…'
                       }
                     </button>`
        }
        <div class="magic-top-strip">
          <span class="stroke-badge">Strokes: <strong>${p.strokes}</strong></span>
          <button class="chip-btn ${followBall ? 'chip-accent' : ''}" data-action="toggle-follow-ball">${followBall ? 'Follow: On' : 'Follow: Off'}</button>
          <button class="chip-btn" data-action="aim-left">◀ Aim</button>
          <button class="chip-btn" data-action="aim-right">Aim ▶</button>
          <button class="chip-btn" data-action="flip-motion-side">Flip L/R</button>
          ${replayShotBtn}
          <button class="chip-btn" data-action="switch-mobile-swing">Touch</button>
        </div>
      </div>
    `;

    return `
      ${turnBanner}
      ${sunkCard}
      ${isMobile ? (isMotion ? mobileMotionControls : mobileTouchControls) : desktopBar}
    `;
  }

  private renderTab(
    id: AppUiState['activeTab'],
    label: string,
    active: string,
    spotlight = false
  ): string {
    return `<button class="tab-btn ${id === active ? 'active' : ''}${spotlight ? ' tutorial-spotlight' : ''}" data-tab="${id}" role="tab" aria-selected="${id === active}">${escapeHtml(label)}</button>`;
  }

  private renderTabBody(state: AppUiState): string {
    if (
      state.activeRoom &&
      (state.activeTab === 'home' ||
        state.activeTab === 'solo' ||
        state.activeTab === 'designer')
    ) {
      return this.renderMultiplayerTab(state);
    }
    switch (state.activeTab) {
      case 'home':
        return this.renderHomeTab(state);
      case 'solo':
        return this.renderSoloTab(state);
      case 'multiplayer':
        return this.renderMultiplayerTab(state);
      case 'designer':
        return renderDesignerLibraryTab(state);
      case 'settings':
        return this.renderSettingsTab(state);
    }
  }

  private renderBotAddBar(atCap: boolean): string {
    const dis = atCap ? `disabled title="Room limit (${MAX_PLAYERS_WITH_BOTS} players) reached"` : '';
    return `
      <div class="bot-add-bar">
        <button type="button" class="chip-btn bot-add-btn bot-beginner" data-add-bot="beginner" ${dis} title="Add Beginner AI (GreenBot)">+ GreenBot</button>
        <button type="button" class="chip-btn bot-add-btn bot-average" data-add-bot="average" ${dis} title="Add Average AI (ParBot)">+ ParBot</button>
        <button type="button" class="chip-btn bot-add-btn bot-pro" data-add-bot="pro" ${dis} title="Add Pro AI (ProBot)">+ ProBot</button>
      </div>
    `;
  }

  private renderBallColorPicker(
    settings: UserSettings,
    spectating: boolean
  ): string {
    const primaryHex = settings.ballColor;
    const secondaryHex = settings.ballSecondaryColor;
    const activePattern = settings.ballPattern;
    const normPrimary = primaryHex.toLowerCase();
    const normSecondary = secondaryHex.toLowerCase();
    const currentPreview = renderBallSwatchCss({
      color: primaryHex,
      pattern: activePattern,
      secondaryColor: secondaryHex,
    });

    const spectateToggleBtn = `<button
      type="button"
      class="chip-btn ball-spectate-btn ${spectating ? 'chip-live' : ''}"
      data-action="toggle-spectate"
      aria-pressed="${spectating ? 'true' : 'false'}"
      title="${
        spectating
          ? 'Return to playing with your ball'
          : 'Watch others putt without a ball on the course'
      }"
    >${spectating ? '👀 Spectating' : '👀 Spectate'}</button>`;

    if (spectating) {
      return `
      <div class="ball-color-picker spectating">
        <div class="ball-picker-header">
          <span class="ball-color-label">Ball Design</span>
          <div class="ball-picker-header-right">
            ${spectateToggleBtn}
          </div>
        </div>
        <p class="muted small ball-spectate-note">
          Spectator mode active — no ball on course; holes finish once active players complete them. Click <strong>Spectating</strong> to rejoin play.
        </p>
      </div>
    `;
    }

    const patternBtns = BALL_PATTERN_OPTIONS.map((opt) => {
      const active = opt.id === activePattern;
      const iconBg = renderBallSwatchCss({
        color: primaryHex,
        pattern: opt.id,
        secondaryColor: secondaryHex,
      });
      return `<button
        type="button"
        class="ball-pattern-btn ${active ? 'selected' : ''}"
        data-ball-pattern="${escapeHtml(opt.id)}"
        title="${escapeHtml(opt.label)}"
        aria-pressed="${active ? 'true' : 'false'}"
      >
        <span class="ball-pattern-icon" style="background:${escapeHtml(iconBg)}"></span>
        <span>${escapeHtml(opt.shortLabel)}</span>
      </button>`;
    }).join('');

    const primarySwatches = BALL_COLOR_PRESETS.map((preset) => {
      const active = preset.hex.toLowerCase() === normPrimary;
      return `<button
        type="button"
        class="ball-swatch ${active ? 'selected' : ''}"
        style="background:${escapeHtml(preset.hex)}"
        data-ball-color="${escapeHtml(preset.hex)}"
        title="${escapeHtml(preset.name)}"
        aria-label="Ball primary color ${escapeHtml(preset.name)}"
        aria-pressed="${active ? 'true' : 'false'}"
      ></button>`;
    }).join('');

    const secondarySection =
      activePattern !== 'solid'
        ? `
        <span class="ball-sub-label">Pattern Color</span>
        <div class="ball-swatch-row">
          ${BALL_COLOR_PRESETS.map((preset) => {
            const active = preset.hex.toLowerCase() === normSecondary;
            return `<button
              type="button"
              class="ball-swatch ${active ? 'selected' : ''}"
              style="background:${escapeHtml(preset.hex)}"
              data-ball-secondary="${escapeHtml(preset.hex)}"
              title="${escapeHtml(preset.name)}"
              aria-label="Ball pattern color ${escapeHtml(preset.name)}"
              aria-pressed="${active ? 'true' : 'false'}"
            ></button>`;
          }).join('')}
          <label class="ball-custom-wrap" title="Custom pattern color">
            <input type="color" class="ball-custom-input" data-custom-ball-secondary="1" value="${escapeHtml(secondaryHex)}" aria-label="Custom ball pattern color" />
          </label>
        </div>`
        : '';

    return `
      <div class="ball-color-picker">
        <div class="ball-picker-header">
          <span class="ball-color-label">Ball Design</span>
          <div class="ball-picker-header-right">
            ${spectateToggleBtn}
            <span class="ball-design-preview" style="background:${escapeHtml(currentPreview)}" title="Current ball design"></span>
          </div>
        </div>
        <div class="ball-pattern-row" role="group" aria-label="Ball pattern">
          ${patternBtns}
        </div>
        <span class="ball-sub-label">${activePattern === 'solid' ? 'Color' : 'Base Color'}</span>
        <div class="ball-swatch-row">
          ${primarySwatches}
          <label class="ball-custom-wrap" title="Custom base color">
            <input type="color" class="ball-custom-input" data-custom-ball-color="1" value="${escapeHtml(primaryHex)}" aria-label="Custom ball color" />
          </label>
        </div>
        ${secondarySection}
      </div>
    `;
  }

  private renderHomeTab(state: AppUiState): string {
    const roomSummary = state.activeRoom
      ? `Connected to <strong>${escapeHtml(state.activeRoom.name)}</strong> (Code: <code>${escapeHtml(state.activeRoom.code ?? '—')}</code>)`
      : state.lobbyAvailable
        ? state.authUser
          ? `Signed in to Lobby as <strong>${escapeHtml(state.authUser.alias)}</strong>.`
          : 'Connect to Lobby to play courses with spatial voice chat.'
        : 'Offline Mode — Solo play & Course Designer ready anytime.';

    const showFeaturedTutorial =
      !state.tutorial.completed && !state.tutorial.skipped;

    return `
      <div class="section">
        <h1 class="panel-title">Welcome to the Clubhouse</h1>
        <p class="muted">${roomSummary}</p>
        ${
          showFeaturedTutorial
            ? `
        <button class="action-card tutorial-home-cta" data-action="tut-restart">
          <strong>🎓 Start Interactive Tutorial</strong>
          <span>New here? Learn putting, camera views &amp; controls in 1 minute</span>
        </button>
        `
            : ''
        }
        ${this.renderBallColorPicker(state.settings, state.spectating)}
        <div class="card-grid">
          <button class="action-card accent-green" data-action="goto-solo">
            <strong>Play Solo</strong>
            <span>Practice green & built-in courses offline</span>
          </button>
          <button class="action-card accent-indigo" data-action="goto-multiplayer">
            <strong>${state.activeRoom ? 'Open Active Room' : 'Multiplayer Lobby'}</strong>
            <span>Spatial voice chat, Turn-Based or Simultaneous</span>
          </button>
          <button class="action-card accent-amber" data-action="enter-designer">
            <strong>Course Designer</strong>
            <span>Modular pieces + arbitrary curves & elevation</span>
          </button>
          <button class="action-card accent-sky" data-action="start-practice-putt">
            <strong>Practice Putting</strong>
            <span>Putt live into all 3 recessed cups right now!</span>
          </button>
        </div>
        ${
          showFeaturedTutorial
            ? ''
            : `
        <div class="row-between">
          <span class="muted small">Need a quick walkthrough of controls &amp; modes?</span>
          <button class="text-btn" data-action="tut-restart">🎓 Replay Tutorial</button>
        </div>
        `
        }
      </div>
    `;
  }

  private renderCourseSelectOptions(
    courses: AppUiState['courses'],
    selectedKey: string
  ): string {
    return (
      [
        ['Official', 'official'],
        ['Featured', 'featured'],
        ['Custom', 'custom'],
      ] as const
    )
      .map(([label, cat]) => {
        const items = courses.filter((c) => c.category === cat);
        if (items.length === 0) return '';
        const opts = items
          .map(
            (c) =>
              `<option value="${escapeHtml(c.key)}" ${selectedKey === c.key ? 'selected' : ''}>${escapeHtml(c.name)} (${c.holeCount} ${c.holeCount === 1 ? 'hole' : 'holes'})</option>`
          )
          .join('');
        return `<optgroup label="${label}">${opts}</optgroup>`;
      })
      .join('');
  }

  private renderSoloTab(state: AppUiState): string {
    const selectedCourse =
      findCatalogCourse(state.courses, state.selectedSoloCourseId) ??
      state.courses[0];
    const selectedKey = selectedCourse?.key ?? '';
    const holesLabel = selectedCourse
      ? `${selectedCourse.holeCount} hole${selectedCourse.holeCount === 1 ? '' : 's'}`
      : '';
    const categoryLabel =
      selectedCourse?.category === 'official'
        ? 'Official'
        : selectedCourse?.category === 'featured'
          ? 'Featured'
          : 'Custom';
    const thumbHtml = selectedCourse?.thumbnailUrl
      ? `<img class="course-card-img" src="${escapeHtml(selectedCourse.thumbnailUrl)}" alt="${escapeHtml(selectedCourse.name)} preview" />`
      : `<div class="course-card-thumb-fallback" aria-hidden="true">⛳</div>`;

    return `
      <div class="section">
        <h2 class="panel-subtitle">Solo Play (Offline Ready)</h2>
        ${this.renderBallColorPicker(state.settings, state.spectating)}
        <h3 class="section-heading">Select Course</h3>
        <div class="course-picker-row">
          <button type="button" class="icon-btn course-picker-nav" data-action="solo-course-prev" aria-label="Previous course" ${state.courses.length <= 1 ? 'disabled' : ''}>◀</button>
          <select id="solo-course-select" class="select-input" aria-label="Select course">
            ${this.renderCourseSelectOptions(state.courses, selectedKey)}
          </select>
          <button type="button" class="icon-btn course-picker-nav" data-action="solo-course-next" aria-label="Next course" ${state.courses.length <= 1 ? 'disabled' : ''}>▶</button>
        </div>
        ${
          selectedCourse
            ? `
        <div class="course-preview-card">
          <div class="course-card-thumb">
            ${thumbHtml}
            <span class="course-card-cat-badge">${categoryLabel}</span>
            <span class="course-card-badge">${holesLabel}</span>
          </div>
          <div class="course-card-body">
            <strong>${escapeHtml(selectedCourse.name)}</strong>
            <div class="muted small course-card-desc">${escapeHtml(selectedCourse.description)}</div>
          </div>
        </div>
        `
            : ''
        }
        <div class="divider"></div>

        <h3 class="section-heading">AI Bots (${state.soloBots.length})</h3>
        ${
          state.soloBots.length > 0
            ? `
          <div class="stack-sm">
            ${state.soloBots
              .map(
                (bot) => `
              <div class="player-row" data-key="solo-bot-${escapeHtml(bot.id)}">
                <div class="player-info">
                  <span class="swatch" style="background:${escapeHtml(renderBallSwatchCss(normalizeBallDesign(bot)))}" title="Bot ball design"></span>
                  <div>
                    <strong>${escapeHtml(bot.alias)}</strong>
                    <div class="muted small">🤖 AI • ${escapeHtml(getBotSkillLabel(bot.skill))}</div>
                  </div>
                </div>
                <button type="button" class="chip-btn danger-chip" data-remove-bot="${escapeHtml(bot.id)}" title="Remove ${escapeHtml(bot.alias)}">✕</button>
              </div>
            `
              )
              .join('')}
          </div>
          <div class="solo-bot-rules">
            <select id="solo-mode" class="select-input compact" aria-label="Solo Bot Match Mode">
              <option value="simultaneous" ${state.soloMode === 'simultaneous' ? 'selected' : ''}>Simultaneous</option>
              <option value="turn_based" ${state.soloMode === 'turn_based' ? 'selected' : ''}>Turn-Based</option>
            </select>
            <label class="checkbox-row compact-check">
              <input id="solo-collisions" type="checkbox" ${state.soloBallCollisions ? 'checked' : ''} />
              <span>Ball Collisions</span>
            </label>
          </div>
        `
            : '<p class="muted small" style="margin:0 0 6px;">Play solo or add AI opponents anytime (even mid-round).</p>'
        }
        ${this.renderBotAddBar(state.soloBots.length + 1 >= MAX_PLAYERS_WITH_BOTS)}

        <div class="modal-actions" style="margin-top:10px;">
          <button
            class="primary-btn"
            data-action="start-solo"
            ${state.spectating && state.soloBots.length === 0 ? 'disabled title="Add at least one AI bot above to spectate a solo round"' : ''}
          >${state.spectating ? (state.soloBots.length === 0 ? 'Add a Bot to Spectate' : '👀 Spectate Selected Course') : 'Launch Selected Course'}</button>
          <button class="secondary-btn" data-action="watch-replay">🎬 Watch Replay</button>
        </div>
        <input id="replay-file-input" type="file" accept=".json,.puttputt-replay.json" style="display:none" />
      </div>
    `;
  }

  private renderMultiplayerTab(state: AppUiState): string {
    if (!state.lobbyAvailable) {
      return `
        <div class="section">
          <h2 class="panel-subtitle">Multiplayer Offline</h2>
          <p class="muted">
            Unable to load Lobby SDK from <code>https://lobby.serializer.ca/lobby.min.js</code>.
            Check your connection and reload to create or join rooms.
          </p>
        </div>
      `;
    }

    if (!state.authUser) {
      return `
        <div class="section">
          <h2 class="panel-subtitle">Connect with Lobby</h2>
          <p class="muted">
            Sign in with Lobby to create or join PuttPutt rooms, sync custom courses with friends,
            and talk with 3D spatial voice chat.
          </p>
          ${
            state.pendingInviteCode
              ? `<p class="invite-note">Invite code detected: <code>${escapeHtml(state.pendingInviteCode)}</code> — sign in to join automatically.</p>`
              : ''
          }
          <button class="primary-btn" data-action="lobby-signin" ${state.authLoading ? 'disabled' : ''}>
            ${state.authLoading ? 'Signing in…' : 'Sign In via Lobby'}
          </button>
        </div>
      `;
    }

    if (state.activeRoom) {
      return this.renderActiveRoom(state);
    }

    const roomRows =
      state.rooms.length === 0
        ? `<p class="muted small">${state.roomsLoading ? 'Loading rooms…' : 'No open rooms yet. Create one below!'}</p>`
        : state.rooms
            .map(
              (r) => `
          <div class="room-row" data-key="room-${r.id}">
            <div>
              <strong>${escapeHtml(r.name)}</strong>
              <div class="muted small">
                ${escapeHtml(r.description || r.visibility)} • Code: <code>${escapeHtml(r.code ?? '—')}</code>
              </div>
            </div>
            <button class="secondary-btn" data-join-room-id="${r.id}">Join</button>
          </div>
        `
            )
            .join('');

    return `
      <div class="section">
        <div class="row-between">
          <div>
            <strong>${escapeHtml(state.authUser.alias)}</strong>
            <span class="muted small">@${escapeHtml(state.authUser.username)}</span>
          </div>
          <button class="text-btn" data-action="lobby-logout">Log Out</button>
        </div>

        <div class="divider"></div>

        <h3 class="section-heading">Join by Room Code</h3>
        <div class="inline-form">
          <input id="join-code-input" class="text-input" placeholder="e.g. ABC123" value="${escapeHtml(this.joinCodeDraft || state.pendingInviteCode || '')}" maxlength="16" />
          <button class="secondary-btn" data-action="join-by-code">Join</button>
        </div>

        <div class="divider"></div>

        <h3 class="section-heading">Create Room</h3>
        <div class="stack-sm">
          <input id="create-room-name" class="text-input" placeholder="Room name" value="${escapeHtml(this.roomNameDraft)}" maxlength="48" />
          <div class="two-col">
            <select id="create-room-vis" class="select-input">
              <option value="public" ${this.roomVisibilityDraft === 'public' ? 'selected' : ''}>Public</option>
              <option value="friends" ${this.roomVisibilityDraft === 'friends' ? 'selected' : ''}>Friends Only</option>
              <option value="private" ${this.roomVisibilityDraft === 'private' ? 'selected' : ''}>Private (Code)</option>
            </select>
            <select id="create-room-mode" class="select-input">
              <option value="simultaneous" ${this.roomModeDraft === 'simultaneous' ? 'selected' : ''}>Simultaneous</option>
              <option value="turn_based" ${this.roomModeDraft === 'turn_based' ? 'selected' : ''}>Turn-Based</option>
            </select>
          </div>
          <select id="create-room-scoring" class="select-input">
            <option value="strokes" ${this.roomScoringDraft === 'strokes' ? 'selected' : ''}>Scoring: Stroke Play (Putts)</option>
            <option value="ranked" ${this.roomScoringDraft === 'ranked' ? 'selected' : ''}>Scoring: Ranked (Hole Rank: 1, 1, 3…)</option>
          </select>
          <label class="checkbox-row" title="Allow live golf balls to collide with each other in both Simultaneous and Turn-Based modes">
            <input id="create-room-collisions" type="checkbox" ${this.roomCollisionsDraft ? 'checked' : ''} />
            <span>Enable ball-to-ball collisions</span>
          </label>
          <button class="primary-btn" data-action="create-room">Create & Enter Room</button>
        </div>

        <div class="divider"></div>

        <div class="row-between">
          <h3 class="section-heading">Open Rooms</h3>
          <button class="text-btn" data-action="refresh-rooms">Refresh</button>
        </div>
        <div class="stack-sm">${roomRows}</div>
      </div>
    `;
  }

  private renderActiveRoom(state: AppUiState): string {
    const room = state.activeRoom!;
    const voice = state.voice;
    const peerVoiceMap = new Map(voice.participants.map((p) => [p.clientId, p]));

    const playerRows = room.players
      .map((p) => {
        const vp = peerVoiceMap.get(p.clientId);
        const isSelf = p.clientId === room.localClientId;
        const speaking =
          this.liveSpeakingIds.has(p.clientId) ||
          (isSelf ? voice.speaking : Boolean(vp?.speaking));
        const volPct = Math.round((vp?.volume ?? 1) * 100);
        const isBot = Boolean(p.isBot);
        const isSpectator = Boolean(p.spectator);
        const skillText =
          isBot && p.botSkill ? `🤖 AI • ${getBotSkillLabel(p.botSkill)}` : null;
        return `
          <div class="player-row ${speaking ? 'speaking' : ''}" data-key="player-${escapeHtml(p.clientId)}" data-player-row="${escapeHtml(p.clientId)}">
            <div class="player-info">
              ${
                isSpectator
                  ? `<span class="spectator-swatch" title="Spectator">👀</span>`
                  : `<span class="swatch" style="background:${escapeHtml(renderBallSwatchCss(normalizeBallDesign(p)))}" title="Ball design"></span>`
              }
              <div>
                <strong>${escapeHtml(p.alias)}${isSelf ? ' (You)' : ''}</strong>
                <div class="muted small">${skillText ? escapeHtml(skillText) : `${escapeHtml(p.platform.toUpperCase())}${p.clientId === room.config.hostClientId ? ' • 👑 Host' : ''}${isSpectator ? ' • 👀 Spectator' : ''}`}</div>
              </div>
            </div>
            <div class="peer-audio-controls">
              ${
                room.isHost && isBot
                  ? `<button type="button" class="chip-btn danger-chip" data-remove-bot="${escapeHtml(p.clientId)}" title="Remove ${escapeHtml(p.alias)}">✕</button>`
                  : ''
              }
              ${
                room.isHost && !isSelf && !isBot
                  ? `<button class="chip-btn" data-make-host="${escapeHtml(p.clientId)}" title="Make ${escapeHtml(p.alias)} the room host">Make Host</button>`
                  : ''
              }
              ${
                !isSelf && !isBot && voice.connected && vp
                  ? `<input type="range" min="0" max="200" value="${volPct}" data-peer-vol="${escapeHtml(p.clientId)}" aria-label="Volume for ${escapeHtml(p.alias)}" />
                     <button class="icon-btn" data-peer-mute="${escapeHtml(p.clientId)}" data-muted="${vp.muted ? '1' : '0'}">${vp.muted ? '🔇' : '🔊'}</button>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <div class="section">
        <div class="row-between">
          <div>
            <h2 class="panel-subtitle">${escapeHtml(room.name)}</h2>
            <div class="muted small">
              Code: <code>${escapeHtml(room.code ?? '—')}</code>
              ${room.code ? `<button class="text-btn" data-action="copy-invite">Copy Invite Link</button>` : ''}
            </div>
          </div>
          <button class="danger-btn" data-action="leave-room">Leave</button>
        </div>

        <div class="divider"></div>

        <h3 class="section-heading">3D Spatial Voice Chat</h3>
        <div class="voice-controls">
          ${
            !voice.connected
              ? `
                <button class="primary-btn" data-action="voice-join">Join Voice</button>
                <button class="secondary-btn" data-action="voice-listen">Listen Only</button>
              `
              : `
                <button class="secondary-btn" data-action="voice-mute">
                  ${voice.receiveOnly ? 'Listen-Only' : voice.muted ? 'Unmute Mic' : 'Mute Mic'}
                </button>
                <button class="secondary-btn" data-action="voice-spatial-toggle" title="Personal spatial audio preference (only affects how you hear others)">
                  My Audio: ${state.settings.spatialVoiceMode === 'spatial' ? '3D Spatial' : 'Global'}
                </button>
                <button class="text-btn" data-action="voice-leave">Disconnect</button>
              `
          }
        </div>
        ${voice.lastError ? `<p class="muted small">${escapeHtml(voice.lastError)}</p>` : ''}

        <div class="divider"></div>

        <h3 class="section-heading">Course & Room Rules${room.isHost ? '' : ' (Host Only)'}</h3>
        ${(() => {
          const roomCourseKey = room.course
            ? makeCourseSelectionKey(room.course.source, room.course.courseId)
            : (state.courses[0]?.key ?? '');
          const matchedCourse = findCatalogCourse(state.courses, roomCourseKey);
          const previewName =
            room.course?.courseName ?? matchedCourse?.name ?? 'Course';
          const previewHoles =
            room.course?.holeCount ?? matchedCourse?.holeCount ?? 1;
          const previewThumb = matchedCourse?.thumbnailUrl;
          const thumbHtml = previewThumb
            ? `<img class="course-card-img" src="${escapeHtml(previewThumb)}" alt="${escapeHtml(previewName)} preview" loading="lazy" />`
            : `<div class="course-card-thumb-fallback" aria-hidden="true">⛳</div>`;
          return `
            <div class="room-course-preview">
              <div class="course-card-thumb">
                ${thumbHtml}
                <div class="room-course-preview-overlay">
                  <strong>${escapeHtml(previewName)}</strong>
                  <span class="course-card-badge">${previewHoles} hole${previewHoles === 1 ? '' : 's'}</span>
                </div>
              </div>
            </div>
          `;
        })()}
        <select id="active-room-course" class="select-input" ${room.isHost ? '' : 'disabled'}>
          ${(() => {
            const roomCourseKey = room.course
              ? makeCourseSelectionKey(room.course.source, room.course.courseId)
              : (state.courses[0]?.key ?? '');
            const hasLocalMatch = Boolean(
              room.course && findCatalogCourse(state.courses, roomCourseKey)
            );
            const sharedOpt =
              room.course && !hasLocalMatch
                ? `<option value="${escapeHtml(roomCourseKey)}" selected>${escapeHtml(room.course.courseName)} (${room.course.holeCount} ${room.course.holeCount === 1 ? 'hole' : 'holes'} • Shared)</option>`
                : '';
            return `${sharedOpt}${this.renderCourseSelectOptions(state.courses, roomCourseKey)}`;
          })()}
        </select>
        ${
          room.isHost
            ? `<button class="secondary-btn" data-action="upload-room-course">📂 Upload Course (.json)</button>
               <input id="room-course-upload-input" type="file" accept=".json,.puttputt.json" style="display:none" />`
            : ''
        }
        ${this.renderSaveRoomCourseButton(state)}
        <div class="two-col">
          <select id="active-room-mode" class="select-input" ${room.isHost ? '' : 'disabled'}>
            <option value="simultaneous" ${room.config.mode === 'simultaneous' ? 'selected' : ''}>Simultaneous</option>
            <option value="turn_based" ${room.config.mode === 'turn_based' ? 'selected' : ''}>Turn-Based</option>
          </select>
          <select id="active-room-scoring" class="select-input" ${room.isHost ? '' : 'disabled'} title="Stroke Play counts total putts; Ranked awards each hole's rank (ties share rank, e.g. 1, 1, 3)">
            <option value="strokes" ${room.config.scoringMode !== 'ranked' ? 'selected' : ''}>Stroke Play</option>
            <option value="ranked" ${room.config.scoringMode === 'ranked' ? 'selected' : ''}>Ranked Scoring</option>
          </select>
        </div>
        <label class="checkbox-row" title="Allow live golf balls to collide with each other in both Simultaneous and Turn-Based modes">
          <input id="active-room-collisions" type="checkbox" ${room.config.ballCollisions ? 'checked' : ''} ${room.isHost ? '' : 'disabled'} />
          <span>Ball Collisions</span>
        </label>

        <div class="divider"></div>

        ${this.renderBallColorPicker(state.settings, state.spectating)}

        <div class="divider"></div>

        <h3 class="section-heading">Players in Room (${room.players.length}/${MAX_PLAYERS_WITH_BOTS})</h3>
        <div class="stack-sm">${playerRows || '<p class="muted small">Syncing players…</p>'}</div>
        ${
          room.isHost
            ? `<div style="margin-top:8px;">${this.renderBotAddBar(room.players.length >= MAX_PLAYERS_WITH_BOTS)}</div>`
            : ''
        }

        <div class="divider"></div>
        <div class="two-col">
          ${(() => {
            const activePlayerCount = room.players.filter(
              (p) => !p.spectator
            ).length;
            const noActivePlayers = room.isHost && activePlayerCount === 0;
            return `<button class="primary-btn" data-action="start-room-match" ${!room.isHost || noActivePlayers ? `disabled title="${!room.isHost ? 'Only the room host can start a round' : 'At least one non-spectating player or AI bot is needed to start'}"` : ''}>${!room.isHost ? 'Waiting for Host…' : noActivePlayers ? 'No Active Players' : 'Start Round'}</button>`;
          })()}
          <button class="secondary-btn" data-action="des-join-collab">
            ${room.designer?.active ? '🤝 Join Build' : '🛠 Build Together'}
          </button>
        </div>
      </div>
    `;
  }

  private renderSettingsTab(state: AppUiState): string {
    const sub = state.settingsSubTab;
    return `
      <div class="section stack-sm">
        <div class="settings-subtabs" role="tablist" aria-label="Settings categories">
          <button
            type="button"
            role="tab"
            aria-selected="${sub === 'controls' ? 'true' : 'false'}"
            class="subtab-btn ${sub === 'controls' ? 'active' : ''}"
            data-settings-tab="controls"
          >Controls</button>
          <button
            type="button"
            role="tab"
            aria-selected="${sub === 'appearance' ? 'true' : 'false'}"
            class="subtab-btn ${sub === 'appearance' ? 'active' : ''}"
            data-settings-tab="appearance"
          >Appearance</button>
          <button
            type="button"
            role="tab"
            aria-selected="${sub === 'audio' ? 'true' : 'false'}"
            class="subtab-btn ${sub === 'audio' ? 'active' : ''}"
            data-settings-tab="audio"
          >Audio</button>
        </div>

        ${
          sub === 'controls'
            ? this.renderControlsSettings(state)
            : sub === 'appearance'
              ? this.renderAppearanceSettings(state)
              : this.renderAudioSettings(state)
        }
      </div>
    `;
  }

  private renderControlsSettings(state: AppUiState): string {
    const s = state.settings;
    return `
      <div class="stack-sm">
        <h2 class="panel-subtitle">Controls &amp; Comfort</h2>

        <label class="field-row">
          <span>Handedness (Walk / Motion)</span>
          <select id="setting-handedness" class="select-input">
            <option value="right" ${s.handedness === 'right' ? 'selected' : ''}>Right-Handed</option>
            <option value="left" ${s.handedness === 'left' ? 'selected' : ''}>Left-Handed</option>
          </select>
        </label>

        <label class="field-row">
          <span>Locomotion (VR / Roam)</span>
          <select id="setting-locomotion" class="select-input">
            <option value="smooth_walk" ${s.locomotionMode === 'smooth_walk' ? 'selected' : ''}>Smooth Walk</option>
            <option value="teleport" ${s.locomotionMode === 'teleport' ? 'selected' : ''}>Teleport Arc</option>
          </select>
        </label>

        <label class="field-row">
          <span>VR Turning</span>
          <select id="setting-turn" class="select-input">
            <option value="snap" ${s.turnMode === 'snap' ? 'selected' : ''}>Snap Turn (${s.snapTurnDeg}°)</option>
            <option value="smooth" ${s.turnMode === 'smooth' ? 'selected' : ''}>Smooth Turn</option>
            <option value="off" ${s.turnMode === 'off' ? 'selected' : ''}>Off (Stick Sides Walk Sideways)</option>
          </select>
        </label>

        <label class="field-row">
          <span>Walk Speed (${s.walkSpeed.toFixed(1)} m/s)</span>
          <input id="setting-walk-speed" type="range" min="1.5" max="4.5" step="0.1" value="${s.walkSpeed}" />
        </label>

        <label class="checkbox-row">
          <input id="setting-grip-to-putt" type="checkbox" ${s.gripToPutt ? 'checked' : ''} />
          <span>VR: Hold Grip button to putt (hides club when released)</span>
        </label>

        <label class="checkbox-row">
          <input id="setting-rotate-platform" type="checkbox" ${s.rotateWithMovingPlatform ? 'checked' : ''} />
          <span>Rotate view with rotating platforms (off by default for comfort)</span>
        </label>

        <label class="field-row">
          <span>Mobile Swing Mode</span>
          <select id="setting-mobile-swing" class="select-input">
            <option value="touch" ${s.mobileSwingMode === 'touch' ? 'selected' : ''}>Touch Swipe</option>
            <option value="motion" ${s.mobileSwingMode === 'motion' ? 'selected' : ''}>Phone Swing (Magic Window)</option>
          </select>
        </label>

        <label class="checkbox-row">
          <input id="setting-touchpad-friendly" type="checkbox" ${s.touchpadFriendly ? 'checked' : ''} />
          <span>Touchpad-friendly mouse controls (left-click to aim, bottom button to putt; uncheck to left-click anywhere to putt &amp; right-click to aim)</span>
        </label>

        <label class="field-row">
          <span>Mouse Swing Sensitivity (${s.mouseSensitivity.toFixed(1)}x)</span>
          <input id="setting-mouse-sens" type="range" min="0.4" max="2.5" step="0.1" value="${s.mouseSensitivity}" />
        </label>

        <label class="field-row">
          <span>Mouse Look Sensitivity (${s.mouseLookSensitivity.toFixed(1)}x)</span>
          <input id="setting-mouse-look-sens" type="range" min="0.2" max="2.5" step="0.1" value="${s.mouseLookSensitivity}" />
        </label>

        <div class="divider"></div>
        <div class="row-between">
          <span>Interactive Walkthrough</span>
          <button class="secondary-btn" data-action="tut-restart">🎓 Replay Tutorial</button>
        </div>
      </div>
    `;
  }

  private renderAppearanceSettings(state: AppUiState): string {
    const s = state.settings;
    return `
      <div class="stack-sm">
        <h2 class="panel-subtitle">Graphics &amp; Style</h2>

        <label class="field-row">
          <span>Shadow Quality</span>
          <select id="setting-shadows" class="select-input">
            <option value="off" ${s.shadowQuality === 'off' ? 'selected' : ''}>Off (Fastest)</option>
            <option value="low" ${s.shadowQuality === 'low' ? 'selected' : ''}>Low (1024 — VR/Balanced)</option>
            <option value="high" ${s.shadowQuality === 'high' ? 'selected' : ''}>High (2048 — Crisp)</option>
          </select>
        </label>

        <label class="checkbox-row">
          <input id="setting-occlusion-fade" type="checkbox" ${s.occlusionFade ? 'checked' : ''} />
          <span>Fade blocking terrain &amp; structures between camera and ball</span>
        </label>

        <label class="checkbox-row">
          <input id="setting-vr-occlusion-xray" type="checkbox" ${s.vrOcclusionXray ? 'checked' : ''} />
          <span>Ball &amp; putter X-ray wireframe through obstacles (VR)</span>
        </label>

        <label class="checkbox-row">
          <input id="setting-follow-ball" type="checkbox" ${s.followBall ? 'checked' : ''} />
          <span>Follow ball after putting</span>
        </label>

        <div class="divider"></div>

        <h2 class="panel-subtitle">Player Customization</h2>

        ${this.renderBallColorPicker(s, state.spectating)}

        ${
          state.authUser
            ? `
        ${
          normalizeHexColor(state.authUser.preferred_color) &&
          s.ballColorCustomized
            ? `
        <div class="field-row">
          <span>Lobby Preferred Color</span>
          <button
            type="button"
            class="btn btn-sm"
            data-action="use-lobby-ball-color"
          >Use for Ball</button>
        </div>`
            : ''
        }
        <div class="field-row">
          <span>3D Avatar</span>
          <a
            class="btn btn-sm"
            href="${escapeHtml(`${LOBBY_SERVER_URL}/avatar`)}"
            target="_blank"
            rel="noopener noreferrer"
          >Edit on Lobby ↗</a>
        </div>`
            : `
        <label class="field-row">
          <span>Avatar Color</span>
          <input id="setting-avatar-color" type="color" value="${escapeHtml(s.avatarColor)}" title="Avatar Color" />
        </label>`
        }
      </div>
    `;
  }

  private renderAudioSettings(state: AppUiState): string {
    const s = state.settings;
    const voice = state.voice;
    const isAutoVad = s.voiceVadMode === 'auto';
    const displayedVad = isAutoVad
      ? (voice.effectiveVadThreshold ?? s.voiceVadThreshold)
      : s.voiceVadThreshold;
    const vadSliderPct = Math.round(rmsToMeterPercent(s.voiceVadThreshold));
    const vadMarkerPct = Math.round(rmsToMeterPercent(displayedVad));
    const livePct = Math.max(0, Math.min(100, rmsToMeterPercent(voice.inputLevel)));
    const hasSavedInList =
      !s.voiceAudioInputId ||
      state.audioInputDevices.some((d) => d.deviceId === s.voiceAudioInputId);

    const micOptionsHtml = [
      `<option value="" ${s.voiceAudioInputId === '' ? 'selected' : ''}>System Default</option>`,
      ...state.audioInputDevices.map(
        (d) =>
          `<option value="${escapeHtml(d.deviceId)}" ${s.voiceAudioInputId === d.deviceId ? 'selected' : ''}>${escapeHtml(d.label)}</option>`
      ),
      ...(!hasSavedInList
        ? [
            `<option value="${escapeHtml(s.voiceAudioInputId)}" selected>Saved Microphone (disconnected)</option>`,
          ]
        : []),
    ].join('');

    let micHintText =
      'Choose a specific microphone or follow your system default. Join voice to reveal full device names.';
    let micHintClass = 'mic-hint';
    if (voice.connected && !voice.receiveOnly && voice.activeMicLabel) {
      if (voice.activeMicMismatch) {
        micHintText = `Warning: OS/browser routed audio to "${voice.activeMicLabel}" instead of the selected mic.`;
        micHintClass = 'mic-hint mic-hint-warn';
      } else if (voice.activeMicFallback) {
        micHintText = `Saved mic unavailable — using "${voice.activeMicLabel}".`;
        micHintClass = 'mic-hint mic-hint-warn';
      } else {
        micHintText = `Active mic: ${voice.activeMicLabel}`;
      }
    }

    return `
      <div class="stack-sm">
        <h2 class="panel-subtitle">Game &amp; Soundscape</h2>

        <label class="field-row">
          <span>Game Sound Volume (${Math.round(s.sfxVolume * 100)}%)</span>
          <input id="setting-sfx-vol" type="range" min="0" max="1" step="0.05" value="${s.sfxVolume}" />
        </label>

        <label class="field-row">
          <span>Ambient Sound Volume (${Math.round(s.ambientVolume * 100)}%)</span>
          <input id="setting-ambient-vol" type="range" min="0" max="1" step="0.05" value="${s.ambientVolume}" />
        </label>

        <label class="field-row">
          <span>Music Volume (${Math.round(s.musicVolume * 100)}%)</span>
          <input id="setting-music-vol" type="range" min="0" max="1" step="0.05" value="${s.musicVolume}" />
        </label>

        <div class="divider"></div>

        <h2 class="panel-subtitle">Voice Chat &amp; Microphone</h2>

        <label class="field-row">
          <span>Voice Volume (${Math.round(s.voiceMasterVolume * 100)}%)</span>
          <input id="setting-voice-vol" type="range" min="0" max="2" step="0.05" value="${s.voiceMasterVolume}" />
        </label>

        <label class="field-row">
          <span>Spatial Audio (Personal)</span>
          <select id="setting-spatial-voice" class="select-input">
            <option value="spatial" ${s.spatialVoiceMode === 'spatial' ? 'selected' : ''}>3D Spatial (Directional)</option>
            <option value="global" ${s.spatialVoiceMode === 'global' ? 'selected' : ''}>Global (Non-Spatial)</option>
          </select>
        </label>

        <label class="field-row">
          <span>Voice Input Mode</span>
          <select id="setting-voice-mode" class="select-input">
            <option value="voice-activity" ${s.voiceMode === 'voice-activity' ? 'selected' : ''}>Voice Activity</option>
            <option value="open" ${s.voiceMode === 'open' ? 'selected' : ''}>Open Mic</option>
          </select>
        </label>

        ${
          s.voiceMode === 'voice-activity'
            ? `
          <div class="voice-vad-box">
            <label class="field-row">
              <span>Mic Sensitivity</span>
              <select id="setting-voice-vad-mode" class="select-input">
                <option value="auto" ${isAutoVad ? 'selected' : ''}>Auto (Adaptive)</option>
                <option value="manual" ${!isAutoVad ? 'selected' : ''}>Manual</option>
              </select>
            </label>
            <label class="field-row">
              <span id="setting-voice-vad-label">Activation Threshold (${isAutoVad ? (voice.effectiveVadThreshold !== undefined ? `Auto · ${voice.effectiveVadThreshold.toFixed(3)}` : 'Auto') : s.voiceVadThreshold.toFixed(3)})</span>
              <input id="setting-voice-vad" type="range" min="5" max="95" step="1" value="${vadSliderPct}" ${isAutoVad ? 'disabled' : ''} />
            </label>
            <div class="voice-meter-track" title="Live microphone level vs. activation threshold">
              <div id="setting-voice-meter-fill" class="voice-meter-fill ${voice.speaking ? 'speaking' : ''}" style="width:${livePct.toFixed(1)}%"></div>
              <div id="setting-voice-meter-threshold" class="voice-meter-threshold" style="left:${vadMarkerPct}%"></div>
            </div>
            <div class="mic-hint">${
              isAutoVad
                ? 'Automatically adapts to your mic volume and room noise.'
                : 'Lower threshold picks up quieter microphones (default 0.010).'
            }</div>
          </div>
        `
            : ''
        }

        <div class="mic-select-group">
          <div class="field-row">
            <label for="setting-voice-mic">Microphone</label>
            <button type="button" class="chip-btn" data-action="refresh-audio-devices">Refresh</button>
          </div>
          <select id="setting-voice-mic" class="select-input mic-select-full">
            ${micOptionsHtml}
          </select>
          <div class="${micHintClass}">${escapeHtml(micHintText)}</div>
        </div>

        <label class="checkbox-row">
          <input id="setting-voice-echo" type="checkbox" ${s.voiceEchoCancellation ? 'checked' : ''} />
          <span>Echo Cancellation</span>
        </label>

        <label class="checkbox-row">
          <input id="setting-voice-noise" type="checkbox" ${s.voiceNoiseSuppression ? 'checked' : ''} />
          <span>Noise Suppression</span>
        </label>

        <label class="checkbox-row">
          <input id="setting-voice-agc" type="checkbox" ${s.voiceAutoGainControl ? 'checked' : ''} />
          <span>Auto Gain Control</span>
        </label>
      </div>
    `;
  }

  private getEventElement(target: EventTarget | null): Element | null {
    if (!target) return null;
    if (target instanceof Element) return target;
    return (target as Node).parentElement ?? null;
  }

  private readonly onClick = (e: MouseEvent): void => {
    const target = this.getEventElement(e.target);
    if (!target) return;

    const state = this.store.getState();
    const handlers = this.store.getHandlers();

    // Backdrop click-to-close on live Scorecard modal
    if (target.getAttribute('data-close-scorecard') === '1') {
      handlers.toggleScorecard?.();
      return;
    }

    const tabBtn = target.closest<HTMLElement>('[data-tab]');
    if (tabBtn?.dataset.tab) {
      const tab = tabBtn.dataset.tab as AppUiState['activeTab'];
      this.store.setActiveTab(tab);
      if (tab === 'multiplayer' && state.authUser && !state.activeRoom) {
        void handlers.refreshRooms?.();
      } else if (tab === 'settings' && state.settingsSubTab === 'audio') {
        void handlers.refreshAudioDevices?.();
      }
      return;
    }

    const settingsTabBtn = target.closest<HTMLElement>('[data-settings-tab]');
    if (settingsTabBtn?.dataset.settingsTab) {
      const subTab = settingsTabBtn.dataset.settingsTab as SettingsSubTab;
      this.store.setSettingsSubTab(subTab);
      if (subTab === 'audio') {
        void handlers.refreshAudioDevices?.();
      }
      return;
    }

    const joinRoomBtn = target.closest<HTMLElement>('[data-join-room-id]');
    if (joinRoomBtn?.dataset.joinRoomId) {
      const roomId = Number(joinRoomBtn.dataset.joinRoomId);
      if (Number.isFinite(roomId)) {
        void handlers.joinRoom?.({ roomId });
      }
      return;
    }

    const addBotBtn = target.closest<HTMLElement>('[data-add-bot]');
    if (addBotBtn?.dataset.addBot) {
      void handlers.addBot?.(addBotBtn.dataset.addBot as BotSkillTier);
      return;
    }

    const removeBotBtn = target.closest<HTMLElement>('[data-remove-bot]');
    if (removeBotBtn?.dataset.removeBot) {
      void handlers.removeBot?.(removeBotBtn.dataset.removeBot);
      return;
    }

    const makeHostBtn = target.closest<HTMLElement>('[data-make-host]');
    if (makeHostBtn?.dataset.makeHost) {
      void handlers.transferHost?.(makeHostBtn.dataset.makeHost);
      return;
    }

    const peerMuteBtn = target.closest<HTMLElement>('[data-peer-mute]');
    if (peerMuteBtn?.dataset.peerMute) {
      const cid = peerMuteBtn.dataset.peerMute;
      const currentlyMuted = peerMuteBtn.dataset.muted === '1';
      handlers.togglePeerMute?.(cid, !currentlyMuted);
      return;
    }

    const ballSwatchBtn = target.closest<HTMLElement>('[data-ball-color]');
    if (ballSwatchBtn?.dataset.ballColor) {
      handlers.updateSettings?.({ ballColor: ballSwatchBtn.dataset.ballColor });
      return;
    }

    const ballSecondaryBtn = target.closest<HTMLElement>(
      '[data-ball-secondary]'
    );
    if (ballSecondaryBtn?.dataset.ballSecondary) {
      handlers.updateSettings?.({
        ballSecondaryColor: ballSecondaryBtn.dataset.ballSecondary,
      });
      return;
    }

    const ballPatternBtn = target.closest<HTMLElement>('[data-ball-pattern]');
    if (
      ballPatternBtn?.dataset.ballPattern &&
      isValidBallPattern(ballPatternBtn.dataset.ballPattern)
    ) {
      handlers.updateSettings?.({
        ballPattern: ballPatternBtn.dataset.ballPattern,
      });
      return;
    }

    const tutMethodBtn = target.closest<HTMLElement>('[data-tut-method]');
    if (tutMethodBtn?.dataset.tutMethod) {
      const method = tutMethodBtn.dataset.tutMethod as TutorialPuttingMethod;
      handlers.selectTutorialPuttingMethod?.(method);
      return;
    }

    const replayHoleBtn = target.closest<HTMLElement>('[data-replay-hole]');
    if (replayHoleBtn?.dataset.replayHole !== undefined) {
      const hIdx = Number(replayHoleBtn.dataset.replayHole);
      if (Number.isInteger(hIdx) && hIdx >= 0) {
        handlers.jumpReplayHole?.(hIdx);
      }
      return;
    }

    const actionEl = target.closest<HTMLElement>('[data-action]');
    const action = actionEl?.dataset.action;
    if (!action) return;

    if (actionEl?.dataset.popupClose === '1' && this.topPopupOpen) {
      this.topPopupOpen = false;
      this.render(state);
    }

    switch (action) {
      case 'toggle-top-popup':
        this.topPopupOpen = !this.topPopupOpen;
        this.render(state);
        return;
      case 'close-top-popup':
        this.topPopupOpen = false;
        this.render(state);
        return;
      case 'dismiss-banner':
        this.store.setStatusBanner(null);
        return;
      case 'dismiss-update-banner':
        this.store.dismissAppUpdateBanner();
        return;
      case 'reload-app-update':
        handlers.reloadAppForUpdate?.();
        return;
      case 'toggle-controls-guide':
        this.store.toggleControlsGuide();
        return;
      case 'tut-next':
        this.store.advanceTutorialStep();
        return;
      case 'tut-skip':
        this.store.skipTutorial();
        return;
      case 'tut-restart':
        this.store.restartTutorial();
        return;
      case 'tut-cancel-leave-room':
        this.store.cancelTutorialLeaveRoomPrompt();
        return;
      case 'tut-confirm-leave-room':
        void this.store.confirmLeaveRoomForTutorial();
        return;
      case 'watch-replay': {
        const fileEl = this.root.querySelector<HTMLInputElement>('#replay-file-input');
        if (fileEl) {
          fileEl.value = '';
          fileEl.click();
        }
        return;
      }
      case 'save-replay':
        handlers.saveMatchReplay?.();
        return;
      case 'replay-last-shot':
        handlers.replayLastShot?.();
        return;
      case 'replay-watch-pending':
        handlers.watchPendingSharedReplay?.();
        return;
      case 'replay-dismiss-pending':
        handlers.dismissPendingSharedReplay?.();
        return;
      case 'replay-skip':
        handlers.skipReplay?.();
        return;
      case 'replay-toggle-pause':
        handlers.toggleReplayPause?.();
        return;
      case 'replay-toggle-view':
        handlers.toggleReplayViewMode?.();
        return;
      case 'replay-toggle-walk':
        handlers.toggleReplayWalkMode?.();
        return;
      case 'replay-cycle-speed':
        handlers.cycleReplaySpeed?.();
        return;
      case 'replay-prev-shot':
        handlers.stepReplayShot?.(-1);
        return;
      case 'replay-next-shot':
        handlers.stepReplayShot?.(1);
        return;
      case 'replay-prev-hole':
        handlers.stepReplayHole?.(-1);
        return;
      case 'replay-next-hole':
        handlers.stepReplayHole?.(1);
        return;
      case 'replay-restart':
        handlers.restartMatchReplay?.();
        return;
      case 'replay-exit':
        handlers.exitMatchReplay?.();
        return;
      case 'toggle-menu':
        this.store.setMenuCollapsed(!state.menuCollapsed);
        return;
      case 'toggle-xr':
        void handlers.toggleXr?.();
        return;
      case 'toggle-fullscreen':
        void handlers.toggleFullscreen?.();
        return;
      case 'cam-board':
        handlers.setCameraPreset?.('clubhouse_board');
        return;
      case 'cam-green':
        handlers.setCameraPreset?.('practice_green');
        return;
      case 'cam-overview':
        handlers.setCameraPreset?.('island_overview');
        return;
      case 'cam-putt':
        handlers.enterPracticePutting?.();
        return;
      case 'cam-walk':
        this.store.setMenuCollapsed(true);
        handlers.enterFreeWalk?.();
        return;
      case 'reset-ball':
        handlers.resetBallToTee?.();
        return;
      case 'reset-last-safe':
        handlers.resetBallToLastSafe?.();
        return;
      case 'place-ball':
        handlers.togglePlaceBallMode?.();
        return;
      case 'toggle-aerial':
        handlers.toggleAerialPreview?.();
        return;
      case 'aim-left':
        handlers.nudgeAimYaw?.(0.12);
        return;
      case 'aim-right':
        handlers.nudgeAimYaw?.(-0.12);
        return;
      case 'enable-motion':
        void handlers.requestMotionSensors?.();
        return;
      case 'switch-mobile-swing': {
        const next =
          state.settings.mobileSwingMode === 'motion' ? 'touch' : 'motion';
        handlers.updateSettings?.({ mobileSwingMode: next });
        handlers.enterPracticePutting?.();
        return;
      }
      case 'spectate-prev':
        handlers.cycleSpectateTarget?.(-1);
        return;
      case 'spectate-next':
        handlers.cycleSpectateTarget?.(1);
        return;
      case 'spectate-view':
        handlers.toggleSpectateView?.();
        return;
      case 'toggle-spectate':
        handlers.setSpectating?.(!state.spectating);
        return;
      case 'use-lobby-ball-color': {
        const preferred = normalizeHexColor(state.authUser?.preferred_color);
        if (preferred) {
          handlers.updateSettings?.({
            ballColor: preferred,
            ballColorCustomized: false,
          });
        }
        return;
      }
      case 'flip-motion-side':
        handlers.flipMotionSide?.();
        return;
      case 'toggle-follow-ball':
        handlers.updateSettings?.({ followBall: !state.settings.followBall });
        return;
      case 'magic-go-to-ball':
        handlers.magicGoToBall?.();
        return;
      case 'quick-voice':
        if (state.voice.connected) {
          handlers.toggleVoiceMute?.();
        } else {
          void handlers.connectVoice?.(false);
        }
        return;
      case 'goto-solo':
        this.store.setActiveTab('solo');
        return;
      case 'goto-multiplayer':
        this.store.setActiveTab('multiplayer');
        if (state.authUser && !state.activeRoom) {
          void handlers.refreshRooms?.();
        }
        return;
      case 'enter-designer':
        handlers.enterCourseDesigner?.();
        return;
      case 'start-practice-putt':
        handlers.enterPracticePutting?.();
        return;
      case 'solo-course-prev':
      case 'solo-course-next': {
        const list = state.courses;
        if (list.length > 0) {
          const curIdx = Math.max(
            0,
            findCatalogCourseIndex(list, state.selectedSoloCourseId)
          );
          const step = action === 'solo-course-next' ? 1 : -1;
          const next = list[(curIdx + step + list.length) % list.length];
          if (next) this.store.setSelectedSoloCourse(next.key);
        }
        break;
      }
      case 'start-solo':
        handlers.startSoloCourse?.(this.store.getState().selectedSoloCourseId);
        return;
      case 'lobby-signin':
        void handlers.signIn?.();
        return;
      case 'lobby-logout':
        void handlers.logout?.();
        return;
      case 'refresh-rooms':
        void handlers.refreshRooms?.();
        return;
      case 'join-by-code': {
        const joinCodeInput =
          this.root.querySelector<HTMLInputElement>('#join-code-input');
        const code = (joinCodeInput?.value || this.joinCodeDraft).trim();
        if (code) {
          void handlers.joinRoom?.({ code: code.toUpperCase() });
        }
        return;
      }
      case 'create-room': {
        const nameInput =
          this.root.querySelector<HTMLInputElement>('#create-room-name');
        const visSelect =
          this.root.querySelector<HTMLSelectElement>('#create-room-vis');
        const modeSelect =
          this.root.querySelector<HTMLSelectElement>('#create-room-mode');
        const scoringSelect = this.root.querySelector<HTMLSelectElement>(
          '#create-room-scoring'
        );
        const collCheck = this.root.querySelector<HTMLInputElement>(
          '#create-room-collisions'
        );
        const resolvedMode =
          (modeSelect?.value as GameRoundMode) || this.roomModeDraft;
        const resolvedScoring =
          (scoringSelect?.value as ScoringMode) || this.roomScoringDraft;
        void handlers.createRoom?.({
          name: nameInput?.value || this.roomNameDraft,
          visibility:
            (visSelect?.value as RoomVisibility) || this.roomVisibilityDraft,
          mode: resolvedMode,
          scoringMode: resolvedScoring,
          ballCollisions: collCheck?.checked ?? this.roomCollisionsDraft,
        });
        return;
      }
      case 'leave-room':
        void handlers.leaveRoom?.();
        return;
      case 'copy-invite': {
        const code = state.activeRoom?.code;
        if (!code || typeof window === 'undefined') return;
        const url = new URL(window.location.href);
        url.searchParams.set('room', code);
        void navigator.clipboard?.writeText(url.toString());
        this.store.setStatusBanner({
          kind: 'success',
          text: `Invite link copied for room ${code}!`,
        });
        return;
      }
      case 'voice-join':
        void handlers.connectVoice?.(false);
        return;
      case 'voice-listen':
        void handlers.connectVoice?.(true);
        return;
      case 'voice-mute':
        handlers.toggleVoiceMute?.();
        return;
      case 'voice-leave':
        handlers.disconnectVoice?.();
        return;
      case 'refresh-audio-devices':
        void handlers.refreshAudioDevices?.();
        return;
      case 'voice-spatial-toggle': {
        const next =
          state.settings.spatialVoiceMode === 'spatial' ? 'global' : 'spatial';
        handlers.updateSettings?.({ spatialVoiceMode: next });
        return;
      }
      case 'start-room-match':
        void handlers.startRoomMatch?.();
        return;
      case 'save-room-course':
        handlers.saveActiveRoomCourse?.();
        return;
      case 'upload-room-course': {
        const fileEl = this.root.querySelector<HTMLInputElement>(
          '#room-course-upload-input'
        );
        if (fileEl) {
          fileEl.value = '';
          fileEl.click();
        }
        return;
      }
      case 'toggle-scorecard':
        handlers.toggleScorecard?.();
        return;
      case 'return-clubhouse':
        handlers.returnToClubhouse?.();
        return;
      case 'next-hole':
        void handlers.advanceNextHole?.();
        return;
      case 'prev-hole':
        if (state.match.holeIndex > 0) {
          void handlers.jumpToHole?.(state.match.holeIndex - 1);
        }
        return;
      case 'jump-next-hole':
        if (state.match.holeIndex < state.match.holeCount - 1) {
          void handlers.jumpToHole?.(state.match.holeIndex + 1);
        }
        return;
      case 'skip-turn':
        void handlers.skipCurrentTurn?.();
        return;
      case 'play-again':
        void handlers.playAgain?.();
        return;
    }
  };

  private readonly onInput = (e: Event): void => {
    const el = e.target as HTMLElement | null;
    if (!el) return;
    const handlers = this.store.getHandlers();

    if (el.dataset.customBallColor === '1') {
      handlers.updateSettings?.({ ballColor: (el as HTMLInputElement).value });
      return;
    }
    if (el.dataset.customBallSecondary === '1') {
      handlers.updateSettings?.({
        ballSecondaryColor: (el as HTMLInputElement).value,
      });
      return;
    }
    if (el.id === 'join-code-input') {
      this.joinCodeDraft = (el as HTMLInputElement).value.toUpperCase();
      return;
    }
    if (el.id === 'create-room-name') {
      this.roomNameDraft = (el as HTMLInputElement).value;
      return;
    }
    if (el.dataset.peerVol) {
      handlers.setPeerVolume?.(
        el.dataset.peerVol,
        Number((el as HTMLInputElement).value) / 100
      );
      return;
    }
    if (el.id === 'setting-sfx-vol') {
      handlers.updateSettings?.({
        sfxVolume: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-ambient-vol') {
      handlers.updateSettings?.({
        ambientVolume: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-music-vol') {
      handlers.updateSettings?.({
        musicVolume: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-voice-vol') {
      handlers.updateSettings?.({
        voiceMasterVolume: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-voice-vad') {
      const pct = Number((el as HTMLInputElement).value);
      handlers.updateSettings?.({
        voiceVadMode: 'manual',
        voiceVadThreshold: Number(meterPercentToRms(pct).toFixed(4)),
      });
      return;
    }
    if (el.id === 'setting-walk-speed') {
      handlers.updateSettings?.({
        walkSpeed: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-mouse-sens') {
      handlers.updateSettings?.({
        mouseSensitivity: Number((el as HTMLInputElement).value),
      });
      return;
    }
    if (el.id === 'setting-mouse-look-sens') {
      handlers.updateSettings?.({
        mouseLookSensitivity: Number((el as HTMLInputElement).value),
      });
    }
  };

  private readonly onChange = (e: Event): void => {
    const el = e.target as HTMLElement | null;
    if (!el) return;
    const handlers = this.store.getHandlers();

    if (
      el instanceof HTMLInputElement &&
      el.type === 'radio' &&
      el.name === 'solo-course'
    ) {
      this.store.setSelectedSoloCourse(el.value);
      return;
    }

    if (el.dataset.customBallColor === '1') {
      handlers.updateSettings?.({ ballColor: (el as HTMLInputElement).value });
      return;
    }
    if (el.dataset.customBallSecondary === '1') {
      handlers.updateSettings?.({
        ballSecondaryColor: (el as HTMLInputElement).value,
      });
      return;
    }

    if (el.dataset.holeSelect === '1') {
      const idx = Number((el as HTMLSelectElement).value);
      if (Number.isFinite(idx)) {
        this.topPopupOpen = false;
        void handlers.jumpToHole?.(idx);
      }
      return;
    }

    switch (el.id) {
      case 'solo-course-select':
        this.store.setSelectedSoloCourse((el as HTMLSelectElement).value);
        return;
      case 'replay-file-input': {
        const input = el as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;
        void file.text().then((txt) => {
          handlers.importReplayJson?.(txt);
        });
        input.value = '';
        return;
      }
      case 'create-room-vis':
        this.roomVisibilityDraft = (el as HTMLSelectElement)
          .value as RoomVisibility;
        return;
      case 'create-room-mode':
        this.roomModeDraft = (el as HTMLSelectElement).value as GameRoundMode;
        if (this.roomModeDraft !== 'turn_based') {
          this.roomCollisionsDraft = false;
        }
        this.render(this.store.getState());
        return;
      case 'create-room-scoring':
        this.roomScoringDraft = (el as HTMLSelectElement).value as ScoringMode;
        return;
      case 'create-room-collisions':
        this.roomCollisionsDraft = (el as HTMLInputElement).checked;
        return;
      case 'active-room-course':
        void handlers.selectRoomCourse?.((el as HTMLSelectElement).value);
        return;
      case 'room-course-upload-input': {
        const input = el as HTMLInputElement;
        const file = input.files?.[0];
        if (file) {
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') {
              void handlers.importAndSelectRoomCourse?.(reader.result);
            }
          };
          reader.readAsText(file);
        }
        input.value = '';
        return;
      }
      case 'solo-mode': {
        handlers.updateSoloRules?.({
          mode: (el as HTMLSelectElement).value as GameRoundMode,
        });
        return;
      }
      case 'solo-collisions': {
        handlers.updateSoloRules?.({
          ballCollisions: (el as HTMLInputElement).checked,
        });
        return;
      }
      case 'active-room-mode': {
        const nextMode = (el as HTMLSelectElement).value as GameRoundMode;
        void handlers.updateRoomConfig?.({
          mode: nextMode,
        });
        return;
      }
      case 'active-room-scoring':
        void handlers.updateRoomConfig?.({
          scoringMode: (el as HTMLSelectElement).value as ScoringMode,
        });
        return;
      case 'active-room-collisions':
        void handlers.updateRoomConfig?.({
          ballCollisions: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-spatial-voice':
        handlers.updateSettings?.({
          spatialVoiceMode: (el as HTMLSelectElement).value as
            | 'spatial'
            | 'global',
        });
        return;
      case 'setting-voice-mode':
        handlers.updateSettings?.({
          voiceMode: (el as HTMLSelectElement).value as VoiceInputModeSetting,
        });
        return;
      case 'setting-voice-vad-mode':
        handlers.updateSettings?.({
          voiceVadMode:
            (el as HTMLSelectElement).value === 'manual' ? 'manual' : 'auto',
        });
        return;
      case 'setting-voice-mic':
        handlers.updateSettings?.({
          voiceAudioInputId: (el as HTMLSelectElement).value,
        });
        return;
      case 'setting-voice-echo':
        handlers.updateSettings?.({
          voiceEchoCancellation: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-voice-noise':
        handlers.updateSettings?.({
          voiceNoiseSuppression: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-voice-agc':
        handlers.updateSettings?.({
          voiceAutoGainControl: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-shadows':
        handlers.updateSettings?.({
          shadowQuality: (el as HTMLSelectElement).value as
            | 'off'
            | 'low'
            | 'high',
        });
        return;
      case 'setting-occlusion-fade':
        handlers.updateSettings?.({
          occlusionFade: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-vr-occlusion-xray':
        handlers.updateSettings?.({
          vrOcclusionXray: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-follow-ball':
        handlers.updateSettings?.({
          followBall: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-handedness':
        handlers.updateSettings?.({
          handedness:
            (el as HTMLSelectElement).value === 'left' ? 'left' : 'right',
        });
        return;
      case 'setting-locomotion':
        handlers.updateSettings?.({
          locomotionMode: (el as HTMLSelectElement).value as
            | 'smooth_walk'
            | 'teleport',
        });
        return;
      case 'setting-rotate-platform':
        handlers.updateSettings?.({
          rotateWithMovingPlatform: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-turn':
        handlers.updateSettings?.({
          turnMode: (el as HTMLSelectElement).value as
            | 'snap'
            | 'smooth'
            | 'off',
        });
        return;
      case 'setting-grip-to-putt':
        handlers.updateSettings?.({
          gripToPutt: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-mobile-swing':
        handlers.updateSettings?.({
          mobileSwingMode: (el as HTMLSelectElement).value as
            | 'touch'
            | 'motion',
        });
        return;
      case 'setting-touchpad-friendly':
        handlers.updateSettings?.({
          touchpadFriendly: (el as HTMLInputElement).checked,
        });
        return;
      case 'setting-avatar-color':
        handlers.updateSettings?.({
          avatarColor: (el as HTMLInputElement).value,
        });
        return;
    }
  };

  private readonly onTouchStart = (e: TouchEvent): void => {
    const target = this.getEventElement(e.target);
    const touchPad = target?.closest<HTMLElement>(
      '#touch-putt-pad, #desktop-putt-btn'
    );
    if (touchPad) {
      e.preventDefault();
      const t = e.changedTouches[0];
      if (t) {
        this.store.getHandlers().beginTouchPadSwing?.(t, touchPad);
      }
      return;
    }

    // Prevent iOS Safari long-press text selection / callout on the Magic Window hold button
    const motionArmBtn = target?.closest<HTMLElement>('#motion-arm-btn');
    if (motionArmBtn) {
      e.preventDefault();
      if (!this.motionArmPointerDown) {
        this.motionArmPointerDown = true;
        this.store.getHandlers().setMotionArmed?.(true);
      }
    }
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    const target = this.getEventElement(e.target);
    const desktopPuttBtn = target?.closest<HTMLElement>('#desktop-putt-btn');
    if (desktopPuttBtn && e.pointerType !== 'touch' && e.button === 0) {
      e.preventDefault();
      this.store.getHandlers().beginMousePutt?.(e);
      return;
    }
    const motionArmBtn = target?.closest<HTMLElement>('#motion-arm-btn');
    if (!motionArmBtn) return;
    e.preventDefault();
    if (!this.motionArmPointerDown) {
      this.motionArmPointerDown = true;
      this.store.getHandlers().setMotionArmed?.(true);
    }
  };

  private readonly onPointerEnd = (): void => {
    if (!this.motionArmPointerDown) return;
    this.motionArmPointerDown = false;
    this.store.getHandlers().setMotionArmed?.(false);
  };

  private readonly onContextOrSelectStart = (e: Event): void => {
    const target = this.getEventElement(e.target);
    if (target?.closest('#motion-arm-btn, #touch-putt-pad, #desktop-putt-btn')) {
      e.preventDefault();
    }
  };

  private attachDelegatedEvents(): void {
    this.root.addEventListener('click', this.onClick);
    this.root.addEventListener('input', this.onInput);
    this.root.addEventListener('change', this.onChange);
    this.root.addEventListener('touchstart', this.onTouchStart, {
      passive: false,
    });
    this.root.addEventListener('pointerdown', this.onPointerDown);
    this.root.addEventListener('contextmenu', this.onContextOrSelectStart);
    this.root.addEventListener('selectstart', this.onContextOrSelectStart);
    window.addEventListener('pointerup', this.onPointerEnd);
    window.addEventListener('pointercancel', this.onPointerEnd);
    window.addEventListener('touchend', this.onPointerEnd);
    window.addEventListener('touchcancel', this.onPointerEnd);
  }

  dispose(): void {
    this.unsubscribe();
    this.disposeDesignerEvents();
    this.root.removeEventListener('click', this.onClick);
    this.root.removeEventListener('input', this.onInput);
    this.root.removeEventListener('change', this.onChange);
    this.root.removeEventListener('touchstart', this.onTouchStart);
    this.root.removeEventListener('pointerdown', this.onPointerDown);
    this.root.removeEventListener('contextmenu', this.onContextOrSelectStart);
    this.root.removeEventListener('selectstart', this.onContextOrSelectStart);
    window.removeEventListener('pointerup', this.onPointerEnd);
    window.removeEventListener('pointercancel', this.onPointerEnd);
    window.removeEventListener('touchend', this.onPointerEnd);
    window.removeEventListener('touchcancel', this.onPointerEnd);
    this.lastRenderedHtml = '';
    morphHtml(this.root, '');
  }
}
