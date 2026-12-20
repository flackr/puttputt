import {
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
} from '../core/types.ts';
import type {
  AuthUser,
  RoomSummary,
  RoomVisibility,
} from '../multiplayer/lobby-types.ts';
import type { SpatialVoiceSnapshot } from '../multiplayer/spatial-voice.ts';
import {
  DEFAULT_MATCH_STATE,
  DEFAULT_ROOM_CONFIG,
  type RoomMatchConfig,
  type RoomMatchState,
  type RoomPlayerProfile,
  type RoomSelectedCourse,
  type SyncedRoomSnapshot,
} from '../multiplayer/state-sync.ts';

import { BUILTIN_COURSES } from '../course/builtin/catalog.ts';
import type { MatchPhase } from '../game/match-controller.ts';
import type { ScorecardRow } from '../game/scorecard.ts';
import type { MotionPermissionState } from '../input/motion-input.ts';

export interface PuttingHudState {
  active: boolean;
  strokes: number;
  ballAtRest: boolean;
  sunk: boolean;
  sunkCupLabel: string | null;
  armed: boolean;
  placingBall: boolean;
  motionPermission: MotionPermissionState;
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
  ballCollisions: boolean;
  activeTurnClientId: string | null;
  activeTurnAlias: string | null;
  isLocalTurn: boolean;
  canPutt: boolean;
  scorecardOpen: boolean;
  holePars: number[];
  scorecardRows: ScorecardRow[];
  lastHoleCallout: string | null;
  isNewPersonalBest: boolean;
  personalBestStrokes: number | null;
}

export interface CourseCatalogItem {
  id: string;
  name: string;
  description: string;
  holeCount: number;
  source: 'builtin' | 'custom';
}

export interface ActiveRoomUiState {
  id: number;
  name: string;
  code: string | null;
  visibility: RoomVisibility;
  isBroadcaster: boolean;
  localClientId: string;
  config: RoomMatchConfig;
  course: RoomSelectedCourse | null;
  match: RoomMatchState;
  players: RoomPlayerProfile[];
}

export interface AppUiState {
  mode: AppMode;
  activeTab: MenuTab;
  menuCollapsed: boolean;
  pointerLocked: boolean;
  platform: PlatformKind;
  xrSupported: boolean;
  inXr: boolean;
  lobbyAvailable: boolean;
  authUser: AuthUser | null;
  authLoading: boolean;
  rooms: RoomSummary[];
  roomsLoading: boolean;
  activeRoom: ActiveRoomUiState | null;
  voice: SpatialVoiceSnapshot;
  courses: CourseCatalogItem[];
  selectedSoloCourseId: string;
  settings: UserSettings;
  putting: PuttingHudState;
  match: MatchHudState;
  statusBanner: { kind: 'info' | 'error' | 'success'; text: string } | null;
  pendingInviteCode: string | null;
}

export interface UiActionHandlers {
  signIn(): Promise<void>;
  logout(): Promise<void>;
  refreshRooms(): Promise<void>;
  createRoom(options: {
    name: string;
    visibility: RoomVisibility;
    mode: GameRoundMode;
    ballCollisions: boolean;
  }): Promise<void>;
  joinRoom(target: { roomId?: number; code?: string }): Promise<void>;
  leaveRoom(): Promise<void>;
  updateRoomConfig(partial: Partial<RoomMatchConfig>): Promise<void>;
  selectRoomCourse(courseId: string): Promise<void>;
  startSoloCourse(courseId: string): void;
  startRoomMatch(): Promise<void>;
  enterCourseDesigner(): void;
  returnToClubhouse(): void;
  connectVoice(receiveOnly?: boolean): Promise<void>;
  disconnectVoice(): void;
  toggleVoiceMute(): void;
  setPeerVolume(clientId: string, volume: number): void;
  togglePeerMute(clientId: string, muted: boolean): void;
  toggleXr(): Promise<void>;
  setCameraPreset(
    preset: 'clubhouse_board' | 'practice_green' | 'island_overview'
  ): void;
  enterFreeWalk(): void;
  enterPracticePutting(): void;
  resetBallToTee(): void;
  togglePlaceBallMode(): void;
  nudgeAimYaw(deltaRad: number): void;
  alignAimToCup(): void;
  toggleAerialPreview(): void;
  requestMotionSensors(): Promise<void>;
  setMotionArmed(armed: boolean): void;
  flipMotionSide(): void;
  beginTouchPadSwing(touch: Touch): void;
  toggleScorecard(): void;
  advanceNextHole(): Promise<void>;
  skipCurrentTurn(): Promise<void>;
  playAgain(): Promise<void>;
  updateSettings(partial: Partial<UserSettings>): void;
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
};

export const BUILTIN_COURSE_CATALOG: CourseCatalogItem[] = BUILTIN_COURSES.map(
  (c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    holeCount: c.holeCount,
    source: c.source,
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
  ballCollisions: false,
  activeTurnClientId: null,
  activeTurnAlias: null,
  isLocalTurn: true,
  canPutt: true,
  scorecardOpen: false,
  holePars: [2],
  scorecardRows: [],
  lastHoleCallout: null,
  isNewPersonalBest: false,
  personalBestStrokes: null,
};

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
    this.state = {
      mode: 'clubhouse',
      activeTab: 'home',
      menuCollapsed: false,
      pointerLocked: false,
      platform: 'desktop',
      xrSupported: false,
      inXr: false,
      lobbyAvailable: false,
      authUser: null,
      authLoading: false,
      rooms: [],
      roomsLoading: false,
      activeRoom: null,
      voice: { ...DEFAULT_VOICE_SNAPSHOT },
      courses: [...BUILTIN_COURSE_CATALOG],
      selectedSoloCourseId: BUILTIN_COURSE_CATALOG[0].id,
      settings: { ...DEFAULT_SETTINGS },
      putting: {
        active: false,
        strokes: 0,
        ballAtRest: true,
        sunk: false,
        sunkCupLabel: null,
        armed: false,
        placingBall: false,
        motionPermission: 'unknown',
        lastPuttSpeed: 0,
      },
      match: { ...DEFAULT_MATCH_HUD },
      statusBanner: null,
      pendingInviteCode: null,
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
    this.setState({ activeTab, menuCollapsed: false });
  }

  setMenuCollapsed(menuCollapsed: boolean): void {
    this.setState({ menuCollapsed });
  }

  setPointerLocked(pointerLocked: boolean): void {
    this.setState({ pointerLocked });
  }

  setPlatform(platform: PlatformKind): void {
    this.setState({ platform });
  }

  setXrStatus(xrSupported: boolean, inXr: boolean): void {
    this.setState({
      xrSupported,
      inXr,
      platform: inXr ? 'vr' : this.state.platform === 'vr' ? 'desktop' : this.state.platform,
    });
  }

  setLobbyStatus(lobbyAvailable: boolean): void {
    this.setState({ lobbyAvailable });
  }

  setAuthUser(authUser: AuthUser | null, authLoading = false): void {
    this.setState({ authUser, authLoading });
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
    localClientId: string;
  } | null): void {
    if (!meta) {
      this.setState({
        activeRoom: null,
        voice: { ...DEFAULT_VOICE_SNAPSHOT },
      });
      return;
    }
    this.setState({
      activeRoom: {
        ...meta,
        config: { ...DEFAULT_ROOM_CONFIG, hostClientId: meta.localClientId },
        course: null,
        match: { ...DEFAULT_MATCH_STATE },
        players: [],
      },
    });
  }

  applyRoomSnapshot(snapshot: SyncedRoomSnapshot): void {
    if (!this.state.activeRoom) return;
    const players = Object.values(snapshot.players).sort((a, b) =>
      a.alias.localeCompare(b.alias)
    );
    this.setState({
      activeRoom: {
        ...this.state.activeRoom,
        isBroadcaster: snapshot.isBroadcaster,
        localClientId: snapshot.localClientId,
        config: snapshot.config,
        course: snapshot.course,
        match: snapshot.match,
        players,
      },
    });
  }

  setVoiceSnapshot(voice: SpatialVoiceSnapshot): void {
    this.setState({ voice });
  }

  setSelectedSoloCourse(courseId: string): void {
    this.setState({ selectedSoloCourseId: courseId });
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

  updateSettings(partial: Partial<UserSettings>): UserSettings {
    const next = sanitizeSettings({ ...this.state.settings, ...partial });
    saveSettings(next, this.storage);
    this.setState({ settings: next });
    return next;
  }
}
