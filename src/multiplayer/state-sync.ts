import type {
  GameRoundMode,
  Handedness,
  PlatformKind,
  QuatTuple,
  SpatialVoiceMode,
  Vec3Tuple,
} from '../core/types.ts';
import type { CourseDefinition } from '../course/schema.ts';
import type { LobbyRoomLike, RoomSharedStateLike } from './lobby-types.ts';

export interface RoomMatchConfig {
  mode: GameRoundMode;
  ballCollisions: boolean;
  maxStrokesOverPar: number;
  spatialVoiceMode: SpatialVoiceMode;
  hostClientId: string;
}

export interface RoomSelectedCourse {
  source: 'builtin' | 'custom';
  courseId: string;
  courseName: string;
  courseHash: string;
  holeCount: number;
  customPayload?: CourseDefinition;
}

export interface RoomMatchState {
  phase: 'clubhouse' | 'playing' | 'hole_summary' | 'course_complete';
  matchId: string;
  startTimeMs: number;
  holeIndex: number;
  turnOrder: string[];
  activeTurnClientId: string | null;
}

export interface RoomPlayerProfile {
  clientId: string;
  userId: number;
  alias: string;
  ballColor: string;
  avatarColor: string;
  handedness: Handedness;
  platform: PlatformKind;
  ready: boolean;
  voiceJoined: boolean;
}

export interface TransientAvatarPose {
  t: number;
  headPos: Vec3Tuple;
  headQuat: QuatTuple;
  putterPos?: Vec3Tuple;
  putterQuat?: QuatTuple;
  puttingActive: boolean;
}

export interface SyncedRoomSnapshot {
  config: RoomMatchConfig;
  course: RoomSelectedCourse | null;
  match: RoomMatchState;
  players: Record<string, RoomPlayerProfile>;
  poses: Record<string, TransientAvatarPose>;
  isBroadcaster: boolean;
  localClientId: string;
}

export const DEFAULT_ROOM_CONFIG: RoomMatchConfig = {
  mode: 'simultaneous',
  ballCollisions: false,
  maxStrokesOverPar: 5,
  spatialVoiceMode: 'spatial',
  hostClientId: '',
};

export const DEFAULT_MATCH_STATE: RoomMatchState = {
  phase: 'clubhouse',
  matchId: '',
  startTimeMs: 0,
  holeIndex: 0,
  turnOrder: [],
  activeTurnClientId: null,
};

/**
 * Headless-testable Lobby shared-state synchronization manager.
 * Enforces Lobby's consistency discipline:
 *  - ordered: config, selected course, match flow
 *  - eventual: player roster & customization
 *  - transient: high-frequency 3D avatar head/putter poses
 */
export class RoomStateSync {
  private readonly room: LobbyRoomLike;
  private readonly state: RoomSharedStateLike;
  private readonly unsubs: Array<() => void> = [];
  private readonly listeners = new Set<(snap: SyncedRoomSnapshot) => void>();

  private lastPoseSentMs = 0;
  private readonly poseIntervalMs = 50; // 20 Hz transient pose streaming

  constructor(room: LobbyRoomLike) {
    this.room = room;
    this.state =
      typeof room.defineState === 'function'
        ? room.defineState({
            config: { ...DEFAULT_ROOM_CONFIG, hostClientId: room.clientId },
            course: null,
            match: { ...DEFAULT_MATCH_STATE },
            players: {},
            poses: {},
          })
        : room.state;

    const notify = () => this.emitSnapshot();
    // Subscribe UI updates to durable state only (never transient 20 Hz poses,
    // which are read directly inside the 3D render loop!)
    this.unsubs.push(
      this.state.at('config').on(notify),
      this.state.at('course').on(notify),
      this.state.at('match').on(notify),
      this.state.at('players').on(notify)
    );

    if (typeof room.onBroadcasterChange === 'function') {
      this.unsubs.push(
        room.onBroadcasterChange((clientId) => {
          if (clientId === this.room.clientId) {
            void this.updateConfig({ hostClientId: clientId });
          }
          this.emitSnapshot();
        })
      );
    }
  }

  async waitUntilReady(): Promise<void> {
    await this.state.ready;
    this.emitSnapshot();
  }

  subscribe(listener: (snap: SyncedRoomSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Lightweight pose read for the 3D animation loop (avoids deep-cloning
   * config/course/match/players 60 times a second).
   */
  getPoses(): Record<string, TransientAvatarPose> {
    return (this.state.at<Record<string, TransientAvatarPose>>('poses').get() ??
      {}) as Record<string, TransientAvatarPose>;
  }

  getSnapshot(): SyncedRoomSnapshot {
    const rawConfig =
      (this.state.at<Partial<RoomMatchConfig>>('config').get() ?? {}) as Partial<RoomMatchConfig>;
    const rawMatch =
      (this.state.at<Partial<RoomMatchState>>('match').get() ?? {}) as Partial<RoomMatchState>;
    const rawCourse =
      (this.state.at<RoomSelectedCourse | null>('course').get() ?? null) as RoomSelectedCourse | null;
    const rawPlayers =
      (this.state.at<Record<string, Partial<RoomPlayerProfile>>>('players').get() ?? {}) as Record<
        string,
        Partial<RoomPlayerProfile>
      >;
    const players: Record<string, RoomPlayerProfile> = {};
    for (const [key, entry] of Object.entries(rawPlayers)) {
      if (!entry || typeof entry !== 'object') continue;
      players[key] = {
        clientId: typeof entry.clientId === 'string' ? entry.clientId : key,
        userId: typeof entry.userId === 'number' ? entry.userId : 0,
        alias:
          typeof entry.alias === 'string' && entry.alias.trim().length > 0
            ? entry.alias
            : 'Player',
        ballColor:
          typeof entry.ballColor === 'string' ? entry.ballColor : '#ffffff',
        avatarColor:
          typeof entry.avatarColor === 'string' ? entry.avatarColor : '#38bdf8',
        handedness: entry.handedness === 'left' ? 'left' : 'right',
        platform:
          entry.platform === 'vr' || entry.platform === 'mobile'
            ? entry.platform
            : 'desktop',
        ready: Boolean(entry.ready),
        voiceJoined: Boolean(entry.voiceJoined),
      };
    }

    const rawPoses =
      (this.state.at<Record<string, TransientAvatarPose>>('poses').get() ?? {}) as Record<
        string,
        TransientAvatarPose
      >;

    return {
      config: {
        ...DEFAULT_ROOM_CONFIG,
        ...rawConfig,
      },
      course: rawCourse,
      match: {
        ...DEFAULT_MATCH_STATE,
        ...rawMatch,
      },
      players,
      poses: rawPoses,
      isBroadcaster: this.room.isBroadcaster,
      localClientId: this.room.clientId,
    };
  }

  private emitSnapshot(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  /**
   * Eventual tier: register or update the local player's profile/customization.
   */
  publishLocalPlayer(
    profile: Omit<RoomPlayerProfile, 'clientId' | 'userId'>
  ): void {
    const full: RoomPlayerProfile = {
      clientId: this.room.clientId,
      userId: this.room.userId,
      ...profile,
    };
    void this.state.eventual.at('players').at(this.room.clientId).set(full);
  }

  patchLocalPlayer(partial: Partial<RoomPlayerProfile>): void {
    const node = this.state.eventual.at('players').at(this.room.clientId);
    if (typeof node.patch === 'function') {
      void node.patch(partial as Record<string, unknown>);
    } else {
      const current = (node.get() as RoomPlayerProfile | undefined) ?? {
        clientId: this.room.clientId,
        userId: this.room.userId,
        alias: 'Player',
        ballColor: '#ffffff',
        avatarColor: '#38bdf8',
        handedness: 'right' as const,
        platform: 'desktop' as const,
        ready: false,
        voiceJoined: false,
      };
      void node.set({ ...current, ...partial });
    }
  }

  /**
   * Ordered tier: update room rules (Turn-Based vs. Simultaneous, Ball Collisions, etc.).
   */
  async updateConfig(partial: Partial<RoomMatchConfig>): Promise<void> {
    const current = this.getSnapshot().config;
    const next: RoomMatchConfig = { ...current, ...partial };
    await this.state.ordered.at('config').set(next);
    if (this.room.description) {
      const modeLabel =
        next.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous';
      const collLabel = next.ballCollisions ? ' • Collisions' : '';
      void this.room.description.set(`Clubhouse • ${modeLabel}${collLabel}`);
    }
  }

  /**
   * Ordered tier: select a built-in or custom course for the room.
   */
  async selectCourse(course: RoomSelectedCourse): Promise<void> {
    await this.state.ordered.at('course').set(course);
  }

  /**
   * Ordered tier: transition match phase (e.g., clubhouse -> playing).
   */
  async setMatchPhase(
    phase: RoomMatchState['phase'],
    holeIndex = 0
  ): Promise<void> {
    const snap = this.getSnapshot();
    const playerIds = Object.keys(snap.players);
    const now = typeof this.room.now === 'function' ? this.room.now() : Date.now();
    const nextMatch: RoomMatchState = {
      phase,
      matchId: phase === 'playing' ? `match-${now}` : snap.match.matchId,
      startTimeMs: phase === 'playing' ? now : snap.match.startTimeMs,
      holeIndex,
      turnOrder: playerIds,
      activeTurnClientId:
        phase === 'playing' && snap.config.mode === 'turn_based'
          ? (playerIds[0] ?? null)
          : null,
    };
    await this.state.ordered.at('match').set(nextMatch);
  }

  /**
   * Transient tier: stream local 3D head & putter pose over unreliable WebRTC (~20 Hz).
   */
  publishPose(
    headPos: Vec3Tuple,
    headQuat: QuatTuple,
    nowMs: number,
    putter?: { pos: Vec3Tuple; quat: QuatTuple; active: boolean }
  ): boolean {
    if (nowMs - this.lastPoseSentMs < this.poseIntervalMs) {
      return false;
    }
    this.lastPoseSentMs = nowMs;

    const payload: TransientAvatarPose = {
      t: typeof this.room.now === 'function' ? this.room.now() : nowMs,
      headPos: [headPos[0], headPos[1], headPos[2]],
      headQuat: [headQuat[0], headQuat[1], headQuat[2], headQuat[3]],
      puttingActive: putter?.active ?? false,
    };
    if (putter) {
      payload.putterPos = [putter.pos[0], putter.pos[1], putter.pos[2]];
      payload.putterQuat = [
        putter.quat[0],
        putter.quat[1],
        putter.quat[2],
        putter.quat[3],
      ];
    }

    void this.state.transient.at('poses').at(this.room.clientId).set(payload);
    return true;
  }

  dispose(): void {
    try {
      void this.state.eventual
        .at('players')
        .at(this.room.clientId)
        .delete();
      void this.state.transient.at('poses').at(this.room.clientId).delete();
    } catch {
      // Room may already be closed
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.listeners.clear();
  }
}
