import type { BotPlayerSpec, BotSkillTier } from '../ai/bot-roster.ts';
import type { AiHoleAnalysis } from '../ai/types.ts';
import {
  applyLobbyProfileDefaultsToSettings,
  DEFAULT_SETTINGS,
  sanitizeSettings,
  saveSettings,
  type StorageLike,
  type UserSettings,
} from '../core/settings.ts';
import type {
  AppMode,
  GameRoundMode,
  MenuTab,
  PlatformKind,
  ScoringMode,
} from '../core/types.ts';
import type {
  AuthUser,
  RoomConnectionStatus,
  RoomSummary,
  RoomVisibility,
} from '../multiplayer/lobby-types.ts';
import type { AudioInputDeviceOption } from '../multiplayer/audio-input.ts';
import type { SpatialVoiceSnapshot } from '../multiplayer/spatial-voice.ts';
import type { ReplayCameraViewMode } from '../game/replay.ts';

export type SettingsSubTab = 'controls' | 'appearance' | 'audio';
import {
  DEFAULT_MATCH_STATE,
  DEFAULT_ROOM_CONFIG,
  type RoomMatchConfig,
  type RoomMatchState,
  type RoomPlayerProfile,
  type RoomSelectedCourse,
  type SharedDesignerState,
  type SyncedRoomSnapshot,
} from '../multiplayer/state-sync.ts';

import { BUILTIN_COURSES } from '../course/builtin/catalog.ts';
import type {
  CourseThemeId,
  ObstacleKind,
  PropKind,
  SolidMaterialPreset,
  SolidShapeKind,
  SplineProfileKind,
  WeatherEffectKind,
} from '../course/schema.ts';
import {
  getCustomCourseThumbnailUrl,
  listSavedCustomCourses,
  type SavedCourseSummary,
} from '../course/storage.ts';
import type {
  BumperToolMode,
  DesignerSelection,
  DesignerSnapshot,
  DesignerToolMode,
  HoleQualityReport,
} from '../designer/editor-state.ts';
import type { PiecePresetId } from '../designer/piece-palette.ts';
import type {
  DesignerObjectFilter,
  PolygonPresetId,
} from '../designer/shape-tools.ts';
import type { MatchPhase } from '../game/match-controller.ts';
import type { ScorecardRow } from '../game/scorecard.ts';
import type { MotionPermissionState } from '../input/motion-input.ts';
import {
  createInitialTutorialState,
  defaultPuttingMethodForPlatform,
  getNextOnboardingStep,
  saveTutorialProgress,
  type TutorialActionSignal,
  type TutorialPuttingMethod,
  type TutorialState,
} from './tutorial.ts';

export interface PuttingHudState {
  active: boolean;
  strokes: number;
  ballAtRest: boolean;
  syncingShot: boolean;
  canResetBall: boolean;
  resetIsFree: boolean;
  sunk: boolean;
  sunkCupLabel: string | null;
  armed: boolean;
  rotating: boolean;
  lastInputTouch: boolean;
  placingBall: boolean;
  motionPermission: MotionPermissionState;
  magicAwayFromBall: boolean;
  walkMode: boolean;
  walkPutting: boolean;
  walkNearBall: boolean;
  lastPuttSpeed: number;
}

export interface MatchHudState {
  phase: MatchPhase;
  isMultiplayer: boolean;
  courseId: string;
  courseName: string;
  holeIndex: number; // -1 in Clubhouse, 0..N-1 in match
  holeCount: number;
  holeName: string;
  par: number;
  strokeCap: number;
  mode: GameRoundMode;
  scoringMode: ScoringMode;
  ballCollisions: boolean;
  activeTurnClientId: string | null;
  activeTurnAlias: string | null;
  isLocalTurn: boolean;
  canPutt: boolean;
  canSkipTurn: boolean;
  skipTurnWaitSec: number;
  turnNotification: boolean;
  turnNotificationSeq: number;
  scorecardOpen: boolean;
  holePars: number[];
  holeNames: string[];
  scorecardRows: ScorecardRow[];
  lastHoleCallout: string | null;
  isNewPersonalBest: boolean;
  personalBestStrokes: number | null;
  spectateTargetClientId: string | null;
  spectateTargetAlias: string | null;
  spectateView: 'follow' | 'overview';
  unfinishedPlayers: Array<{
    clientId: string;
    alias: string;
    strokes: number;
  }>;
}

export type CourseCategory = 'official' | 'featured' | 'custom';

export const BUILTIN_COURSE_KEY_PREFIX = 'builtin:';
export const CUSTOM_COURSE_KEY_PREFIX = 'custom:';

export function makeCourseSelectionKey(
  source: 'builtin' | 'custom',
  courseId: string
): string {
  return source === 'custom'
    ? `${CUSTOM_COURSE_KEY_PREFIX}${courseId}`
    : `${BUILTIN_COURSE_KEY_PREFIX}${courseId}`;
}

export function parseCourseSelectionKey(keyOrId: string): {
  source: 'builtin' | 'custom' | null;
  courseId: string;
} {
  if (keyOrId.startsWith(CUSTOM_COURSE_KEY_PREFIX)) {
    return {
      source: 'custom',
      courseId: keyOrId.slice(CUSTOM_COURSE_KEY_PREFIX.length),
    };
  }
  if (keyOrId.startsWith(BUILTIN_COURSE_KEY_PREFIX)) {
    return {
      source: 'builtin',
      courseId: keyOrId.slice(BUILTIN_COURSE_KEY_PREFIX.length),
    };
  }
  return { source: null, courseId: keyOrId };
}

export interface CourseCatalogItem {
  /** Source-qualified catalog selection key (`builtin:<id>` or `custom:<id>`). */
  key: string;
  id: string;
  name: string;
  description: string;
  holeCount: number;
  source: 'builtin' | 'custom';
  category: CourseCategory;
  thumbnailUrl?: string;
}

export function findCatalogCourseIndex(
  courses: readonly CourseCatalogItem[],
  keyOrId: string,
  preferredSource?: 'builtin' | 'custom'
): number {
  if (!keyOrId) return -1;
  const parsed = parseCourseSelectionKey(keyOrId);
  if (parsed.source) {
    return courses.findIndex(
      (c) => c.source === parsed.source && c.id === parsed.courseId
    );
  }
  if (preferredSource) {
    const exact = courses.findIndex(
      (c) => c.source === preferredSource && c.id === parsed.courseId
    );
    if (exact >= 0) return exact;
  }
  return courses.findIndex((c) => c.id === parsed.courseId);
}

export function findCatalogCourse(
  courses: readonly CourseCatalogItem[],
  keyOrId: string,
  preferredSource?: 'builtin' | 'custom'
): CourseCatalogItem | undefined {
  const idx = findCatalogCourseIndex(courses, keyOrId, preferredSource);
  return idx >= 0 ? courses[idx] : undefined;
}

export interface ActiveRoomUiState {
  id: number;
  name: string;
  code: string | null;
  visibility: RoomVisibility;
  isBroadcaster: boolean;
  isHost: boolean;
  localClientId: string;
  connectionStatus?: RoomConnectionStatus;
  config: RoomMatchConfig;
  course: RoomSelectedCourse | null;
  match: RoomMatchState;
  designer: SharedDesignerState | null;
  players: RoomPlayerProfile[];
}

export interface DesignerAiAnalysisState {
  panelOpen: boolean;
  running: boolean;
  preset: 'fast' | 'standard' | 'deep';
  progress: number;
  progressStage: string;
  holeId: string | null;
  stale: boolean;
  result: AiHoleAnalysis | null;
  error: string | null;
  selectedRouteId: string | null;
  showRibbons: boolean;
  showHotspots: boolean;
  playbackActive: boolean;
  playbackRouteId: string | null;
  playbackStrokeIndex: number;
  playbackTotalStrokes: number;
}

export const DEFAULT_DESIGNER_AI_ANALYSIS: DesignerAiAnalysisState = {
  panelOpen: false,
  running: false,
  preset: 'fast',
  progress: 0,
  progressStage: '',
  holeId: null,
  stale: false,
  result: null,
  error: null,
  selectedRouteId: null,
  showRibbons: true,
  showHotspots: true,
  playbackActive: false,
  playbackRouteId: null,
  playbackStrokeIndex: 0,
  playbackTotalStrokes: 0,
};

export interface DesignerUiState {
  snapshot: DesignerSnapshot | null;
  quality: HoleQualityReport | null;
  savedCourses: SavedCourseSummary[];
  flyMode: boolean;
  hoveredLabel: string | null;
  holeSelected: boolean;
  objectsPanelOpen: boolean;
  objectsFilter: DesignerObjectFilter;
  aiAnalysis: DesignerAiAnalysisState;
}

export interface PendingSharedReplayPrompt {
  replayId: string;
  requestedByAlias: string;
  focusAlias: string;
}

export interface ReplayUiState {
  active: boolean;
  kind: 'none' | 'shot' | 'match';
  paused: boolean;
  finished: boolean;
  playbackSpeed: number;
  viewMode: ReplayCameraViewMode;
  holeIndex: number;
  holeNumbers: number[];
  shotIndex: number;
  totalShots: number;
  focusAlias: string;
  requestedByAlias: string;
  courseName: string;
  /** Number of room players currently watching this shot replay (0 in solo or when inactive). */
  watchingCount: number;
  /** Non-null when a peer replayed a shot that wasn't auto-played, offering an opt-in Watch button. */
  pendingSharedReplay: PendingSharedReplayPrompt | null;
  canReplayLastShot: boolean;
  canSaveReplay: boolean;
}

export interface AppUiState {
  mode: AppMode;
  activeTab: MenuTab;
  settingsSubTab: SettingsSubTab;
  menuCollapsed: boolean;
  pointerLocked: boolean;
  platform: PlatformKind;
  xrSupported: boolean;
  inXr: boolean;
  fullscreenSupported: boolean;
  isFullscreen: boolean;
  lobbyAvailable: boolean;
  authUser: AuthUser | null;
  authLoading: boolean;
  rooms: RoomSummary[];
  roomsLoading: boolean;
  activeRoom: ActiveRoomUiState | null;
  voice: SpatialVoiceSnapshot;
  audioInputDevices: AudioInputDeviceOption[];
  courses: CourseCatalogItem[];
  selectedSoloCourseId: string;
  soloBots: BotPlayerSpec[];
  soloMode: GameRoundMode;
  soloBallCollisions: boolean;
  /** Session-only spectator mode: player has no ball on course and watches others putt. */
  spectating: boolean;
  settings: UserSettings;
  putting: PuttingHudState;
  match: MatchHudState;
  replay: ReplayUiState;
  designer: DesignerUiState;
  statusBanner: { kind: 'info' | 'error' | 'success'; text: string } | null;
  pendingInviteCode: string | null;
  tutorial: TutorialState;
  tutorialLeaveRoomPrompt: boolean;
  appUpdateAvailable: boolean;
  appUpdateDismissed: boolean;
}

export interface UiActionHandlers {
  signIn(): Promise<void>;
  logout(): Promise<void>;
  refreshRooms(): Promise<void>;
  createRoom(options: {
    name: string;
    visibility: RoomVisibility;
    mode: GameRoundMode;
    scoringMode?: ScoringMode;
    ballCollisions: boolean;
  }): Promise<void>;
  joinRoom(target: { roomId?: number; code?: string }): Promise<void>;
  leaveRoom(): Promise<void>;
  updateRoomConfig(partial: Partial<RoomMatchConfig>): Promise<void>;
  transferHost(targetClientId: string): Promise<void>;
  selectRoomCourse(courseId: string): Promise<void>;
  importAndSelectRoomCourse?(jsonText: string): Promise<void>;
  saveActiveRoomCourse(): void;
  startSoloCourse(courseId: string): void;
  startRoomMatch(): Promise<void>;
  addBot(skill: BotSkillTier): Promise<void> | void;
  removeBot(botId: string): Promise<void> | void;
  updateSoloRules(partial: {
    mode?: GameRoundMode;
    ballCollisions?: boolean;
  }): void;
  setSpectating(spectating: boolean): void;
  replayLastShot(): void;
  skipReplay(): void;
  toggleReplayPause(): void;
  toggleReplayViewMode(): void;
  toggleReplayWalkMode(): void;
  cycleReplaySpeed(): void;
  setReplaySpeed(speed: number): void;
  stepReplayShot(delta: -1 | 1): void;
  stepReplayHole(delta: -1 | 1): void;
  jumpReplayHole(holeIndex: number): void;
  restartMatchReplay(): void;
  exitMatchReplay(): void;
  saveMatchReplay(): void;
  importReplayJson(jsonText: string): void;
  watchPendingSharedReplay?(): void;
  dismissPendingSharedReplay?(): void;
  enterCourseDesigner(courseId?: string): void;
  designerNewCourse(): void;
  designerOpenSaved(courseId: string): void;
  designerDeleteSaved(courseId: string): void;
  designerSaveCourse(): void;
  designerExportJson(): void;
  designerImportJson(jsonText: string): void;
  designerJoinCollab(): void;
  designerUndo(): void;
  designerRedo(): void;
  designerRefreshGeometry(): void;
  designerSetTool(tool: DesignerToolMode): void;
  designerSetPiecePreset(preset: PiecePresetId): void;
  designerSetSplineProfile(
    profile: SplineProfileKind,
    entryHole?: boolean,
    walkwayHub?: boolean,
    lavaRiver?: boolean
  ): void;
  designerSetPolygonPreset(preset: PolygonPresetId): void;
  designerSetPolygonDrawOptions(opts: {
    mode?: 'draw' | 'preset';
    curved?: boolean;
  }): void;
  designerToggleEdgeCurve(): void;
  designerRoundCorner(): void;
  designerTogglePolygonLineMode(): void;
  designerClearPolygonLines(): void;
  designerToggleObjectsPanel(open?: boolean): void;
  designerToggleAiPanel(open?: boolean): void;
  designerSetAiPreset(preset: 'fast' | 'standard' | 'deep'): void;
  designerRunAiAnalysis(preset?: 'fast' | 'standard' | 'deep'): void;
  designerCancelAiAnalysis(): void;
  designerSelectAiRoute(routeId: string | null): void;
  designerToggleAiRibbons(): void;
  designerToggleAiHotspots(): void;
  designerPlayAiRoute(routeId: string): void;
  designerStopAiPlayback(): void;
  designerApplySuggestedPar(par: number): void;
  designerSetObjectsFilter(filter: DesignerObjectFilter): void;
  designerHoverObjectItem(selection: DesignerSelection | null): void;
  designerSelectObjectItem(selection: DesignerSelection): void;
  designerSetBumperKind(kind: BumperToolMode): void;
  designerSetObstacleKind(kind: ObstacleKind): void;
  designerSetPropKind(kind: PropKind): void;
  designerSetSolidOptions(opts: {
    shape?: SolidShapeKind;
    preset?: SolidMaterialPreset;
    color?: string;
  }): void;
  designerGroupSelection(): void;
  designerUngroupSelected(): void;
  designerEnterGroup(): void;
  designerExitGroup(): void;
  designerToggleLock(): void;
  designerConvertToShape(): void;
  designerCopySelection(): void;
  designerCopyHole(): void;
  designerPaste(): void;
  designerAddMotionPath(): void;
  designerRemoveMotionPath(): void;
  designerUpdateMotionSettings(
    ownerId: string,
    patch: { enabled?: boolean; alternate?: boolean; phaseSec?: number }
  ): void;
  designerAddMotionKeyframe(ownerId: string, afterIndex?: number): void;
  designerRemoveMotionKeyframe(ownerId: string, index: number): void;
  designerSelectMotionKeyframe(ownerId: string, index: number): void;
  designerSelectMotionOwner(ownerId: string): void;
  designerToggleMotionPreview(): void;
  designerSetSculptBrush(
    deltaY: number,
    radius: number,
    affectGreen?: boolean,
    affectIsland?: boolean
  ): void;
  designerSetSnap(gridSnap: number, socketSnap: boolean): void;
  designerSelectHole(holeIndex: number): void;
  designerAddHole(): void;
  designerDuplicateHole(): void;
  designerDeleteHole(): void;
  designerMoveHole(delta: -1 | 1): void;
  designerUpdateCourseMeta(partial: {
    name?: string;
    author?: string;
    description?: string;
    theme?: CourseThemeId;
    waterLevel?: number;
    weather?: WeatherEffectKind;
  }): void;
  designerUpdateHoleMeta(partial: {
    name?: string;
    par?: number;
    oobMinY?: number;
    gravity?: number | null;
  }): void;
  designerSetFeaturedHole(holeIndex?: number): void;
  designerCaptureFeaturedView(): void;
  designerPreviewFeaturedView(): void;
  designerUpdateFeaturedView(partial: {
    x?: number;
    y?: number;
    z?: number;
    yawDeg?: number;
    pitchDeg?: number;
  }): void;
  designerClearFeaturedView(): void;
  designerLocateIssue(issueId: string): void;
  designerFixIssue(issueId: string): void;
  designerUpdateSelected(patch: Record<string, number | boolean | string | null>): void;
  designerSetAnchor(parentId: string | null): void;
  designerStartPickAnchor(): void;
  designerSetPivot?(worldPivot: [number, number, number]): void;
  designerApplyPivotPreset?(preset: 'center' | 'bottom' | 'reset'): void;
  designerInsertSubPoint(): void;
  designerDeleteSelected(): void;
  designerDeleteParent(): void;
  designerClearSelection(): void;
  designerTogglePlaytest(): void;
  designerToggleFlyMode?(): void;
  designerDropBallTool(): void;
  designerLaunchPlay(): Promise<void>;
  returnToClubhouse(): void;
  connectVoice(receiveOnly?: boolean): Promise<void>;
  disconnectVoice(): void;
  toggleVoiceMute(): void;
  setPeerVolume(clientId: string, volume: number): void;
  togglePeerMute(clientId: string, muted: boolean): void;
  toggleXr(): Promise<void>;
  toggleFullscreen(): Promise<void>;
  setCameraPreset(
    preset: 'clubhouse_board' | 'practice_green' | 'island_overview'
  ): void;
  enterFreeWalk(): void;
  enterPracticePutting(): void;
  resetBallToTee(): void;
  resetBallToLastSafe(): void;
  togglePlaceBallMode(): void;
  nudgeAimYaw(deltaRad: number): void;
  toggleAerialPreview(): void;
  requestMotionSensors(): Promise<void>;
  setMotionArmed(armed: boolean): void;
  flipMotionSide(): void;
  magicGoToBall(): void;
  beginTouchPadSwing(touch: Touch, padEl?: HTMLElement | null): void;
  beginMousePutt(e: PointerEvent): void;
  cycleSpectateTarget(delta: -1 | 1): void;
  toggleSpectateView(): void;
  toggleScorecard(): void;
  advanceNextHole(): Promise<void>;
  jumpToHole(holeIndex: number): Promise<void>;
  skipCurrentTurn(): Promise<void>;
  playAgain(): Promise<void>;
  updateSettings(partial: Partial<UserSettings>): void;
  refreshAudioDevices(): Promise<void>;
  selectTutorialPuttingMethod(method: TutorialPuttingMethod): void;
  reloadAppForUpdate(): void;
}

const DEFAULT_VOICE_SNAPSHOT: SpatialVoiceSnapshot = {
  connected: false,
  receiveOnly: false,
  muted: false,
  mode: 'voice-activity',
  spatialMode: 'spatial',
  speaking: false,
  inputLevel: 0,
  masterVolume: 1.0,
  participants: [],
  lastError: null,
  activeMicLabel: '',
  activeMicFallback: false,
  activeMicMismatch: false,
};

export const BUILTIN_COURSE_CATALOG: CourseCatalogItem[] = BUILTIN_COURSES.map(
  (c) => ({
    key: makeCourseSelectionKey(c.source, c.id),
    id: c.id,
    name: c.name,
    description: c.description,
    holeCount: c.holeCount,
    source: c.source,
    category: c.category,
    ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
  })
);

export const DEFAULT_MATCH_HUD: MatchHudState = {
  phase: 'clubhouse',
  isMultiplayer: false,
  courseId: 'clubhouse-island',
  courseName: 'Coastal Clubhouse',
  holeIndex: -1,
  holeCount: 1,
  holeName: 'Clubhouse Practice Green',
  par: 2,
  strokeCap: 99,
  mode: 'simultaneous',
  scoringMode: 'strokes',
  ballCollisions: false,
  activeTurnClientId: null,
  activeTurnAlias: null,
  isLocalTurn: true,
  canPutt: true,
  canSkipTurn: false,
  skipTurnWaitSec: 0,
  turnNotification: false,
  turnNotificationSeq: 0,
  scorecardOpen: false,
  holePars: [2],
  holeNames: ['Clubhouse Practice Green'],
  scorecardRows: [],
  lastHoleCallout: null,
  isNewPersonalBest: false,
  personalBestStrokes: null,
  spectateTargetClientId: null,
  spectateTargetAlias: null,
  spectateView: 'follow',
  unfinishedPlayers: [],
};

export type RoomCourseSaveStatus = 'none' | 'unsaved' | 'outdated' | 'saved';

/**
 * Returns true when clicking the Clubhouse / Leave navigation button will
 * actually disconnect the local player from an active multiplayer room
 * (non-host leaving an in-progress match while other players remain).
 */
export function willReturnToClubhouseLeaveRoom(state: AppUiState): boolean {
  return (
    state.match.isMultiplayer &&
    state.match.phase !== 'clubhouse' &&
    !state.activeRoom?.isHost &&
    (state.activeRoom?.players.length ?? 0) > 1
  );
}

/**
 * Checks whether the active multiplayer room has a synced custom course payload
 * that the local player can save (or update) in their localStorage library.
 */
export function getRoomCourseSaveStatus(
  state: AppUiState
): RoomCourseSaveStatus {
  const roomCourse = state.activeRoom?.course;
  if (
    !roomCourse ||
    roomCourse.source !== 'custom' ||
    !roomCourse.customPayload
  ) {
    return 'none';
  }
  const saved = state.designer.savedCourses.find(
    (c) => c.id === roomCourse.courseId
  );
  if (!saved) return 'unsaved';
  if (saved.courseHash && saved.courseHash === roomCourse.courseHash) {
    return 'saved';
  }
  return 'outdated';
}

/**
 * Shared reactive state store consumed by BOTH the 2D Desktop/Mobile DOM UI
 * and the 3D World-Space WebXR Clubhouse Board panels.
 */
export class AppStore {
  private state: AppUiState;
  private readonly listeners = new Set<(state: AppUiState) => void>();
  private readonly storage?: StorageLike | null;
  private handlers: Partial<UiActionHandlers> = {};

  constructor(
    initial: Partial<AppUiState> = {},
    storage?: StorageLike | null
  ) {
    this.storage = storage;
    const savedCourses = listSavedCustomCourses(storage).map((c) => {
      const thumbnailUrl = getCustomCourseThumbnailUrl(c.id, storage);
      return thumbnailUrl ? { ...c, thumbnailUrl } : c;
    });
    const mergedCourses: CourseCatalogItem[] = [
      ...BUILTIN_COURSE_CATALOG,
      ...savedCourses.map((c) => ({
        key: makeCourseSelectionKey('custom', c.id),
        id: c.id,
        name: c.name,
        description: c.description,
        holeCount: c.holeCount,
        source: 'custom' as const,
        category: 'custom' as const,
        ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
      })),
    ];

    const initialPlatform = initial.platform ?? 'desktop';
    const initialSettings = initial.settings ?? { ...DEFAULT_SETTINGS };
    const initialTutorial =
      initial.tutorial ??
      createInitialTutorialState(
        initialPlatform,
        initialSettings.mobileSwingMode,
        storage
      );

    this.state = {
      mode: 'clubhouse',
      activeTab: 'home',
      settingsSubTab: 'controls',
      menuCollapsed:
        initial.menuCollapsed !== undefined
          ? initial.menuCollapsed
          : initialTutorial.active,
      pointerLocked: false,
      platform: initialPlatform,
      xrSupported: false,
      inXr: false,
      fullscreenSupported: false,
      isFullscreen: false,
      lobbyAvailable: false,
      authUser: null,
      authLoading: false,
      rooms: [],
      roomsLoading: false,
      activeRoom: null,
      voice: { ...DEFAULT_VOICE_SNAPSHOT },
      audioInputDevices: [],
      courses: mergedCourses,
      selectedSoloCourseId: mergedCourses[0].key,
      soloBots: [],
      soloMode: 'simultaneous',
      soloBallCollisions: false,
      spectating: false,
      settings: initialSettings,
      putting: {
        active: false,
        strokes: 0,
        ballAtRest: true,
        syncingShot: false,
        canResetBall: false,
        resetIsFree: false,
        sunk: false,
        sunkCupLabel: null,
        armed: false,
        rotating: false,
        lastInputTouch: false,
        placingBall: false,
        motionPermission: 'unknown',
        magicAwayFromBall: false,
        walkMode: false,
        walkPutting: false,
        walkNearBall: false,
        lastPuttSpeed: 0,
      },
      match: { ...DEFAULT_MATCH_HUD },
      replay: {
        active: false,
        kind: 'none',
        paused: false,
        finished: false,
        playbackSpeed: 1,
        viewMode: 'follow',
        holeIndex: 0,
        holeNumbers: [],
        shotIndex: 0,
        totalShots: 0,
        focusAlias: '',
        requestedByAlias: '',
        courseName: '',
        watchingCount: 0,
        pendingSharedReplay: null,
        canReplayLastShot: false,
        canSaveReplay: false,
      },
      designer: {
        snapshot: null,
        quality: null,
        savedCourses,
        flyMode: false,
        hoveredLabel: null,
        holeSelected: false,
        objectsPanelOpen: false,
        objectsFilter: 'all',
        aiAnalysis: { ...DEFAULT_DESIGNER_AI_ANALYSIS },
      },
      statusBanner: null,
      pendingInviteCode: null,
      tutorial: initialTutorial,
      tutorialLeaveRoomPrompt: false,
      appUpdateAvailable: false,
      appUpdateDismissed: false,
      ...initial,
    };
  }

  getState(): AppUiState {
    return this.state;
  }

  subscribe(listener: (state: AppUiState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(partial: Partial<AppUiState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  bindHandlers(handlers: Partial<UiActionHandlers>): void {
    this.handlers = { ...this.handlers, ...handlers };
  }

  getHandlers(): Partial<UiActionHandlers> {
    return this.handlers;
  }

  setMode(mode: AppMode): void {
    this.setState({ mode });
  }

  setActiveTab(activeTab: MenuTab): void {
    const resolvedTab: MenuTab =
      this.state.activeRoom &&
      (activeTab === 'home' || activeTab === 'solo' || activeTab === 'designer')
        ? 'multiplayer'
        : activeTab;
    this.setState({ activeTab: resolvedTab, menuCollapsed: false });
  }

  setMenuCollapsed(menuCollapsed: boolean): void {
    this.setState({ menuCollapsed });
    this.evaluatePassiveTutorialAdvance();
  }

  setPointerLocked(pointerLocked: boolean): void {
    this.setState({ pointerLocked });
  }

  setPlatform(platform: PlatformKind): void {
    this.setState({ platform });
  }

  setXrStatus(xrSupported: boolean, inXr: boolean): void {
    const prevInXr = this.state.inXr;
    this.setState({
      xrSupported,
      inXr,
      platform: inXr
        ? 'vr'
        : this.state.platform === 'vr'
          ? 'desktop'
          : this.state.platform,
    });
    if (inXr && !prevInXr) {
      const cur = this.state.tutorial;
      if (cur.active && cur.step && cur.step !== 'voice_chat') {
        const nextStep =
          cur.step === 'choose_method' ||
          cur.step === 'enter_vr' ||
          cur.step === 'enter_putting' ||
          cur.step === 'aiming' ||
          cur.step === 'swinging' ||
          cur.step === 'hole_overview' ||
          cur.step === 'pan_overview' ||
          cur.step === 'solo' ||
          cur.step === 'multiplayer' ||
          cur.step === 'settings'
            ? 'vr_swing'
            : cur.step;
        this.commitTutorial({
          ...cur,
          puttingMethod: 'vr_headset',
          step: nextStep,
        });
      }
    }
  }

  setFullscreenStatus(
    fullscreenSupported: boolean,
    isFullscreen: boolean
  ): void {
    this.setState({ fullscreenSupported, isFullscreen });
  }

  setLobbyStatus(lobbyAvailable: boolean): void {
    this.setState({ lobbyAvailable });
  }

  setAuthUser(authUser: AuthUser | null, authLoading = false): void {
    const applied = applyLobbyProfileDefaultsToSettings(
      this.state.settings,
      authUser
    );
    if (applied.changed) {
      saveSettings(applied.settings, this.storage);
      this.setState({ authUser, authLoading, settings: applied.settings });
    } else {
      this.setState({ authUser, authLoading });
    }
  }

  setRooms(rooms: RoomSummary[], roomsLoading = false): void {
    this.setState({ rooms, roomsLoading });
  }

  setRoomsLoading(roomsLoading: boolean): void {
    this.setState({ roomsLoading });
  }

  setActiveRoomMeta(meta: {
    id: number;
    name: string;
    code: string | null;
    visibility: RoomVisibility;
    isBroadcaster: boolean;
    isHost?: boolean;
    localClientId: string;
  } | null): void {
    if (!meta) {
      this.setState({
        activeRoom: null,
        tutorialLeaveRoomPrompt: false,
        voice: { ...DEFAULT_VOICE_SNAPSHOT },
      });
      return;
    }
    const isHost = meta.isHost ?? meta.isBroadcaster;
    const nextTab: MenuTab =
      this.state.activeTab === 'home' ||
      this.state.activeTab === 'solo' ||
      this.state.activeTab === 'designer'
        ? 'multiplayer'
        : this.state.activeTab;
    this.setState({
      activeTab: nextTab,
      tutorialLeaveRoomPrompt: false,
      activeRoom: {
        ...meta,
        isHost,
        connectionStatus: 'connected',
        config: {
          ...DEFAULT_ROOM_CONFIG,
          hostClientId: isHost ? meta.localClientId : '',
        },
        course: null,
        match: { ...DEFAULT_MATCH_STATE },
        designer: null,
        players: [],
      },
    });
    this.triggerMultiplayerVoiceTipIfNeeded();
  }

  applyRoomSnapshot(snapshot: SyncedRoomSnapshot): void {
    if (!this.state.activeRoom) return;
    const players = Object.values(snapshot.players).sort((a, b) =>
      a.alias.localeCompare(b.alias)
    );
    const isHost =
      typeof snapshot.isHost === 'boolean'
        ? snapshot.isHost
        : snapshot.config.hostClientId
          ? snapshot.config.hostClientId === snapshot.localClientId
          : snapshot.isBroadcaster;
    this.setState({
      activeRoom: {
        ...this.state.activeRoom,
        isBroadcaster: snapshot.isBroadcaster,
        isHost,
        localClientId: snapshot.localClientId,
        connectionStatus: snapshot.connectionStatus ?? 'connected',
        config: snapshot.config,
        course: snapshot.course,
        match: snapshot.match,
        designer: snapshot.designer,
        players,
      },
    });
  }

  setSpectating(spectating: boolean): void {
    if (this.state.spectating === spectating) return;
    this.setState({ spectating });
  }

  setVoiceSnapshot(voice: SpatialVoiceSnapshot): void {
    this.setState({ voice });
    if (
      voice.connected &&
      this.state.tutorial.active &&
      this.state.tutorial.step === 'voice_chat'
    ) {
      this.advanceTutorialStep();
    }
  }

  setSettingsSubTab(settingsSubTab: SettingsSubTab): void {
    if (this.state.settingsSubTab === settingsSubTab) return;
    this.setState({ settingsSubTab });
  }

  setAudioInputDevices(audioInputDevices: AudioInputDeviceOption[]): void {
    this.setState({ audioInputDevices });
  }

  setSelectedSoloCourse(courseId: string): void {
    this.setState({ selectedSoloCourseId: courseId });
  }

  setSoloBots(soloBots: BotPlayerSpec[]): void {
    this.setState({ soloBots: [...soloBots] });
  }

  updateSoloRules(partial: {
    mode?: GameRoundMode;
    ballCollisions?: boolean;
  }): void {
    this.setState({
      ...(partial.mode !== undefined ? { soloMode: partial.mode } : {}),
      ...(partial.ballCollisions !== undefined
        ? { soloBallCollisions: partial.ballCollisions }
        : {}),
    });
  }

  setPendingInviteCode(code: string | null): void {
    this.setState({ pendingInviteCode: code });
  }

  setStatusBanner(
    banner: { kind: 'info' | 'error' | 'success'; text: string } | null
  ): void {
    this.setState({ statusBanner: banner });
  }

  updatePutting(partial: Partial<PuttingHudState>): void {
    this.setState({
      putting: { ...this.state.putting, ...partial },
    });
    this.evaluatePassiveTutorialAdvance();
  }

  updateReplay(partial: Partial<ReplayUiState>): void {
    this.setState({
      replay: { ...this.state.replay, ...partial },
    });
  }

  private commitTutorial(next: TutorialState): void {
    saveTutorialProgress(next, this.storage);
    this.setState({ tutorial: next });
  }

  chooseTutorialPuttingMethod(method: TutorialPuttingMethod): void {
    const cur = this.state.tutorial;
    let nextStep = cur.step;
    if (cur.active && cur.step === 'choose_method') {
      if (method === 'vr_headset') {
        nextStep = this.state.inXr ? 'vr_swing' : 'enter_vr';
      } else {
        nextStep = 'enter_putting';
      }
    }
    this.commitTutorial({
      ...cur,
      puttingMethod: method,
      step: nextStep,
    });
    this.evaluatePassiveTutorialAdvance();
  }

  advanceTutorialStep(): void {
    const cur = this.state.tutorial;
    if (!cur.active || !cur.step) return;
    if (cur.step === 'voice_chat') {
      this.commitTutorial({
        ...cur,
        active: false,
        step: null,
        voiceTipSeen: true,
      });
      return;
    }
    const next = getNextOnboardingStep(cur.step, cur.puttingMethod);
    if (!next) {
      this.commitTutorial({
        ...cur,
        active: false,
        step: null,
        completed: true,
      });
      // If the player is already in a multiplayer room and hasn't seen the voice tip yet, show it now
      if (this.state.activeRoom) {
        this.triggerMultiplayerVoiceTipIfNeeded();
      }
      return;
    }
    this.commitTutorial({
      ...cur,
      active: true,
      step: next,
      controlsGuideOpenedInStep:
        next === 'controls_guide' ? !cur.controlsGuideCollapsed : false,
    });
    this.evaluatePassiveTutorialAdvance();
  }

  skipTutorial(): void {
    const cur = this.state.tutorial;
    this.commitTutorial({
      ...cur,
      active: false,
      step: null,
      completed: true,
      skipped: true,
      voiceTipSeen: true,
    });
  }

  private startTutorialNow(): void {
    const cur = this.state.tutorial;
    const inXr = this.state.inXr;
    const method = inXr
      ? 'vr_headset'
      : defaultPuttingMethodForPlatform(
          this.state.platform,
          this.state.settings.mobileSwingMode
        );
    this.setState({ menuCollapsed: true, tutorialLeaveRoomPrompt: false });
    this.commitTutorial({
      ...cur,
      active: true,
      step: inXr ? 'vr_swing' : 'choose_method',
      puttingMethod: method,
      completed: false,
      skipped: false,
      voiceTipSeen: false,
    });
  }

  restartTutorial(): void {
    if (this.state.activeRoom) {
      this.setState({ tutorialLeaveRoomPrompt: true });
      return;
    }
    this.startTutorialNow();
  }

  cancelTutorialLeaveRoomPrompt(): void {
    if (!this.state.tutorialLeaveRoomPrompt) return;
    this.setState({ tutorialLeaveRoomPrompt: false });
  }

  async confirmLeaveRoomForTutorial(): Promise<void> {
    this.setState({ tutorialLeaveRoomPrompt: false });
    if (this.state.activeRoom) {
      await this.handlers.leaveRoom?.();
    }
    if (!this.state.activeRoom) {
      this.startTutorialNow();
    }
  }

  recordTutorialSignal(signal: TutorialActionSignal): void {
    const cur = this.state.tutorial;
    if (!cur.active || !cur.step) return;
    if (signal === 'aim' && cur.step === 'aiming') {
      this.advanceTutorialStep();
    } else if (
      signal === 'swing' &&
      (cur.step === 'swinging' || cur.step === 'vr_swing')
    ) {
      this.advanceTutorialStep();
    } else if (signal === 'overview' && cur.step === 'hole_overview') {
      this.advanceTutorialStep();
    } else if (signal === 'pan_overview' && cur.step === 'pan_overview') {
      this.advanceTutorialStep();
    } else if (signal === 'vr_reset_ball' && cur.step === 'vr_reset_ball') {
      this.advanceTutorialStep();
    } else if (signal === 'vr_menu_open' && cur.step === 'vr_menu_button') {
      this.advanceTutorialStep();
    } else if (signal === 'vr_menu_close' && cur.step === 'vr_close_menu') {
      this.advanceTutorialStep();
    }
  }

  triggerMultiplayerVoiceTipIfNeeded(): void {
    const cur = this.state.tutorial;
    if (
      cur.skipped ||
      cur.voiceTipSeen ||
      cur.active ||
      this.state.voice.connected
    ) {
      return;
    }
    this.commitTutorial({
      ...cur,
      active: true,
      step: 'voice_chat',
    });
  }

  toggleControlsGuide(): void {
    const cur = this.state.tutorial;
    const nextCollapsed = !cur.controlsGuideCollapsed;
    if (cur.active && cur.step === 'controls_guide') {
      if (!nextCollapsed) {
        this.commitTutorial({
          ...cur,
          controlsGuideCollapsed: false,
          controlsGuideOpenedInStep: true,
        });
        return;
      }
      if (cur.controlsGuideOpenedInStep) {
        this.commitTutorial({
          ...cur,
          controlsGuideCollapsed: true,
          controlsGuideOpenedInStep: false,
        });
        this.advanceTutorialStep();
        return;
      }
    }
    this.commitTutorial({
      ...cur,
      controlsGuideCollapsed: nextCollapsed,
    });
  }

  setAppUpdateAvailable(available: boolean): void {
    if (this.state.appUpdateAvailable === available) return;
    this.setState({
      appUpdateAvailable: available,
      appUpdateDismissed: available ? false : this.state.appUpdateDismissed,
    });
  }

  dismissAppUpdateBanner(): void {
    if (this.state.appUpdateDismissed) return;
    this.setState({ appUpdateDismissed: true });
  }

  private evaluatePassiveTutorialAdvance(): void {
    const cur = this.state.tutorial;
    if (!cur.active || cur.step !== 'enter_putting') return;
    const p = this.state.putting;
    if (cur.puttingMethod === 'desktop_walk') {
      if (p.walkMode && p.walkPutting) {
        this.advanceTutorialStep();
      }
      return;
    }
    if (cur.puttingMethod === 'mobile_motion') {
      if (
        p.active &&
        !p.walkMode &&
        this.state.menuCollapsed &&
        p.motionPermission === 'granted'
      ) {
        this.advanceTutorialStep();
      }
      return;
    }
    if (p.active && !p.walkMode && this.state.menuCollapsed) {
      this.advanceTutorialStep();
    }
  }

  updateMatch(partial: Partial<MatchHudState>): void {
    this.setState({
      match: { ...this.state.match, ...partial },
    });
  }

  toggleScorecardOpen(): void {
    this.setState({
      match: {
        ...this.state.match,
        scorecardOpen: !this.state.match.scorecardOpen,
      },
    });
  }

  setScorecardOpen(open: boolean): void {
    if (this.state.match.scorecardOpen === open) return;
    this.setState({
      match: {
        ...this.state.match,
        scorecardOpen: open,
      },
    });
  }

  updateDesigner(
    partial: Partial<DesignerUiState>
  ): void {
    this.setState({
      designer: { ...this.state.designer, ...partial },
    });
  }

  refreshSavedCourses(): SavedCourseSummary[] {
    const savedCourses = listSavedCustomCourses(this.storage).map((c) => {
      const thumbnailUrl = getCustomCourseThumbnailUrl(c.id, this.storage);
      return thumbnailUrl ? { ...c, thumbnailUrl } : c;
    });
    const mergedCourses: CourseCatalogItem[] = [
      ...BUILTIN_COURSE_CATALOG,
      ...savedCourses.map((c) => ({
        key: makeCourseSelectionKey('custom', c.id),
        id: c.id,
        name: c.name,
        description: c.description,
        holeCount: c.holeCount,
        source: 'custom' as const,
        category: 'custom' as const,
        ...(c.thumbnailUrl ? { thumbnailUrl: c.thumbnailUrl } : {}),
      })),
    ];
    this.setState({
      courses: mergedCourses,
      designer: { ...this.state.designer, savedCourses },
    });
    return savedCourses;
  }

  updateSettings(partial: Partial<UserSettings>): UserSettings {
    const merged: Partial<UserSettings> = {
      ...this.state.settings,
      ...partial,
    };
    if (
      partial.ballColor !== undefined &&
      partial.ballColorCustomized === undefined
    ) {
      merged.ballColorCustomized = true;
    }
    const next = sanitizeSettings(merged);
    saveSettings(next, this.storage);
    this.setState({ settings: next });
    return next;
  }
}
