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
  holeStartedAtMs: number;
  turnOrder: string[];
  activeTurnClientId: string | null;
}

export interface PlayerHoleScores {
  strokesByHole: Record<number, number>;
  sunkByHole: Record<number, boolean>;
}

export interface CommittedBallState {
  holeIndex: number; // -1 = Clubhouse practice green, 0..N-1 = course hole
  position: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  strokeCount: number;
  lastStrokeId: string | null;
}

export interface TransientBallState {
  t: number; // Sender room.now() timestamp (ms)
  holeIndex: number; // -1 = Clubhouse practice green, 0..N-1 = course hole
  pos: Vec3Tuple;
  vel: Vec3Tuple;
  moving: boolean;
  sunk: boolean;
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

export interface SharedDesignerState {
  active: boolean;
  course: CourseDefinition;
  activeHoleIndex: number;
  revision: number;
  lastEditorClientId: string;
  lastEditorAlias: string;
  updatedAt: number;
}

export interface SyncedRoomSnapshot {
  config: RoomMatchConfig;
  course: RoomSelectedCourse | null;
  match: RoomMatchState;
  designer: SharedDesignerState | null;
  scores: Record<string, PlayerHoleScores>;
  committedBalls: Record<string, CommittedBallState>;
  players: Record<string, RoomPlayerProfile>;
  poses: Record<string, TransientAvatarPose>;
  liveBalls: Record<string, TransientBallState>;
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
  holeStartedAtMs: 0,
  turnOrder: [],
  activeTurnClientId: null,
};

/**
 * Headless-testable Lobby shared-state synchronization manager.
 * Enforces Lobby's consistency discipline:
 *  - ordered: config, selected course, match flow, authoritative scores & committed resting balls
 *  - eventual: player roster & customization
 *  - transient: high-frequency 3D avatar head/putter poses & rolling liveBalls (~25 Hz)
 */
export class RoomStateSync {
  private readonly room: LobbyRoomLike;
  private readonly state: RoomSharedStateLike;
  private readonly unsubs: Array<() => void> = [];
  private readonly listeners = new Set<(snap: SyncedRoomSnapshot) => void>();

  private lastPoseSentMs = 0;
  private readonly poseIntervalMs = 50; // 20 Hz transient pose streaming
  private lastBallSentMs = 0;
  private readonly ballMovingIntervalMs = 40; // 25 Hz while rolling
  private readonly ballRestIntervalMs = 450; // lightweight heartbeat when resting

  constructor(room: LobbyRoomLike) {
    this.room = room;
    this.state =
      typeof room.defineState === 'function'
        ? room.defineState({
            config: { ...DEFAULT_ROOM_CONFIG, hostClientId: room.clientId },
            course: null,
            match: { ...DEFAULT_MATCH_STATE },
            designer: null,
            scores: {},
            committedBalls: {},
            players: {},
            poses: {},
            liveBalls: {},
          })
        : room.state;

    const notify = () => this.emitSnapshot();
    // Subscribe UI/match updates to durable state only (never 25 Hz transient poses/liveBalls,
    // which are read directly inside the 3D render loop with zero UI re-renders!)
    this.unsubs.push(
      this.state.at('config').on(notify),
      this.state.at('course').on(notify),
      this.state.at('match').on(notify),
      this.state.at('designer').on(notify),
      this.state.at('scores').on(notify),
      this.state.at('committedBalls').on(notify),
      this.state.at('players').on(notify)
    );

    if (typeof room.onBroadcasterChange === 'function') {
      this.unsubs.push(
        room.onBroadcasterChange((clientId) => {
          if (clientId === this.room.clientId) {
            void this.updateConfig({ hostClientId: clientId });
            this.pruneDisconnectedPlayers();
          }
          this.emitSnapshot();
        })
      );
    }

    if (typeof room.onConnectionChange === 'function') {
      this.unsubs.push(
        room.onConnectionChange(() => {
          if (this.room.isBroadcaster) {
            this.pruneDisconnectedPlayers();
          }
          this.emitSnapshot();
        })
      );
    }

    if (typeof room.mesh?.onPeerLeft === 'function') {
      this.unsubs.push(
        room.mesh.onPeerLeft((leftClientId) => {
          this.handlePeerDeparted(leftClientId);
        })
      );
    }
  }

  private handlePeerDeparted(leftClientId: string): void {
    if (!leftClientId || leftClientId === this.room.clientId) return;
    if (this.room.isBroadcaster) {
      try {
        void this.state.eventual.at('players').at(leftClientId).delete();
        void this.state.transient.at('poses').at(leftClientId).delete();
        void this.state.transient.at('liveBalls').at(leftClientId).delete();
      } catch {
        // Ignore if room is closing
      }
    }
    this.emitSnapshot();
  }

  /**
   * When promoted to broadcaster (e.g. previous host closed their tab abruptly),
   * prune any ghost players no longer present in the live Lobby peer directory.
   */
  private pruneDisconnectedPlayers(): void {
    if (!this.room.isBroadcaster || typeof this.room.getPeers !== 'function') {
      return;
    }
    try {
      const peers = this.room.getPeers();
      if (!Array.isArray(peers)) return;
      const connectedIds = new Set<string>([
        this.room.clientId,
        ...peers.map((p) => p.clientId),
      ]);
      const rawPlayers =
        (this.state
          .at<Record<string, Partial<RoomPlayerProfile>>>('players')
          .get() ?? {}) as Record<string, Partial<RoomPlayerProfile>>;
      for (const cid of Object.keys(rawPlayers)) {
        if (!connectedIds.has(cid)) {
          void this.state.eventual.at('players').at(cid).delete();
          void this.state.transient.at('poses').at(cid).delete();
          void this.state.transient.at('liveBalls').at(cid).delete();
        }
      }
    } catch {
      // Ignore if mesh directory isn't populated yet
    }
  }

  getRoomNowMs(): number {
    return typeof this.room.now === 'function' ? this.room.now() : Date.now();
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

  /**
   * Lightweight live ball read for the 3D animation loop (~60 Hz visual sync).
   */
  getLiveBalls(): Record<string, TransientBallState> {
    return (this.state
      .at<Record<string, TransientBallState>>('liveBalls')
      .get() ?? {}) as Record<string, TransientBallState>;
  }

  getSnapshot(): SyncedRoomSnapshot {
    const rawConfig =
      (this.state.at<Partial<RoomMatchConfig>>('config').get() ??
        {}) as Partial<RoomMatchConfig>;
    const rawMatch =
      (this.state.at<Partial<RoomMatchState>>('match').get() ??
        {}) as Partial<RoomMatchState>;
    const rawCourse =
      (this.state.at<RoomSelectedCourse | null>('course').get() ??
        null) as RoomSelectedCourse | null;
    const rawDesigner =
      (this.state.at<SharedDesignerState | null>('designer').get() ??
        null) as SharedDesignerState | null;
    const rawScores =
      (this.state.at<Record<string, Partial<PlayerHoleScores>>>('scores').get() ??
        {}) as Record<string, Partial<PlayerHoleScores>>;
    const rawCommitted =
      (this.state
        .at<Record<string, Partial<CommittedBallState>>>('committedBalls')
        .get() ?? {}) as Record<string, Partial<CommittedBallState>>;
    const rawPlayers =
      (this.state
        .at<Record<string, Partial<RoomPlayerProfile>>>('players')
        .get() ?? {}) as Record<string, Partial<RoomPlayerProfile>>;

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

    const scores: Record<string, PlayerHoleScores> = {};
    for (const [cid, entry] of Object.entries(rawScores)) {
      if (!entry || typeof entry !== 'object') continue;
      scores[cid] = {
        strokesByHole:
          entry.strokesByHole && typeof entry.strokesByHole === 'object'
            ? { ...entry.strokesByHole }
            : {},
        sunkByHole:
          entry.sunkByHole && typeof entry.sunkByHole === 'object'
            ? { ...entry.sunkByHole }
            : {},
      };
    }

    const committedBalls: Record<string, CommittedBallState> = {};
    for (const [cid, entry] of Object.entries(rawCommitted)) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.position)) {
        continue;
      }
      committedBalls[cid] = {
        holeIndex: typeof entry.holeIndex === 'number' ? entry.holeIndex : -1,
        position: [
          Number(entry.position[0]) || 0,
          Number(entry.position[1]) || 0,
          Number(entry.position[2]) || 0,
        ],
        atRest: entry.atRest !== false,
        sunk: Boolean(entry.sunk),
        strokeCount:
          typeof entry.strokeCount === 'number' ? entry.strokeCount : 0,
        lastStrokeId:
          typeof entry.lastStrokeId === 'string' ? entry.lastStrokeId : null,
      };
    }

    const rawPoses =
      (this.state.at<Record<string, TransientAvatarPose>>('poses').get() ??
        {}) as Record<string, TransientAvatarPose>;
    const rawLiveBalls =
      (this.state.at<Record<string, TransientBallState>>('liveBalls').get() ??
        {}) as Record<string, TransientBallState>;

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
      designer: rawDesigner,
      scores,
      committedBalls,
      players,
      poses: rawPoses,
      liveBalls: rawLiveBalls,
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
      const snap = this.getSnapshot();
      const modeLabel =
        next.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous';
      const collLabel = next.ballCollisions ? ' • Collisions' : '';
      const place =
        snap.match.phase === 'playing' && snap.course
          ? `${snap.course.courseName} (H${snap.match.holeIndex + 1}/${snap.course.holeCount})`
          : 'Clubhouse';
      void this.room.description.set(`${place} • ${modeLabel}${collLabel}`);
    }
  }

  /**
   * Ordered tier: select a built-in or custom course for the room.
   */
  async selectCourse(course: RoomSelectedCourse): Promise<void> {
    await this.state.ordered.at('course').set(course);
  }

  /**
   * Ordered tier: publish a collaborative Course Designer revision so all peers
   * in the room can build & playtest the course together in real time.
   */
  async publishDesignerDraft(
    course: CourseDefinition,
    activeHoleIndex: number,
    revision: number,
    editorAlias: string
  ): Promise<void> {
    const payload: SharedDesignerState = {
      active: true,
      course: JSON.parse(JSON.stringify(course)) as CourseDefinition,
      activeHoleIndex,
      revision,
      lastEditorClientId: this.room.clientId,
      lastEditorAlias: editorAlias || 'Builder',
      updatedAt: this.getRoomNowMs(),
    };
    await this.state.ordered.at('designer').set(payload);
  }

  /**
   * Ordered tier: mark the collaborative Course Designer session inactive.
   */
  async closeDesignerSession(): Promise<void> {
    await this.state.ordered.at('designer').set(null);
  }

  /**
   * Ordered tier: transition match phase (e.g., clubhouse -> playing -> hole_summary -> course_complete).
   */
  async setMatchPhase(
    phase: RoomMatchState['phase'],
    holeIndex = 0,
    options: { resetScores?: boolean; teePosition?: Vec3Tuple } = {}
  ): Promise<void> {
    const snap = this.getSnapshot();
    const playerIds = Object.keys(snap.players).sort();
    if (!playerIds.includes(this.room.clientId)) {
      playerIds.unshift(this.room.clientId);
    }
    const now = this.getRoomNowMs();
    const startingFresh =
      phase === 'playing' &&
      (options.resetScores ||
        snap.match.phase === 'clubhouse' ||
        snap.match.phase === 'course_complete');

    const nextMatch: RoomMatchState = {
      phase,
      matchId: startingFresh ? `match-${now}` : snap.match.matchId || `match-${now}`,
      startTimeMs: startingFresh ? now : snap.match.startTimeMs || now,
      holeIndex,
      holeStartedAtMs: phase === 'playing' ? now : snap.match.holeStartedAtMs,
      turnOrder: playerIds,
      activeTurnClientId:
        phase === 'playing' && snap.config.mode === 'turn_based'
          ? (playerIds[0] ?? null)
          : null,
    };

    if (startingFresh) {
      const emptyScores: Record<string, PlayerHoleScores> = {};
      for (const cid of playerIds) {
        emptyScores[cid] = { strokesByHole: {}, sunkByHole: {} };
      }
      await this.state.ordered.at('scores').set(emptyScores);
    }

    if (phase === 'playing') {
      const tee = options.teePosition ?? [0, 0, 0];
      const nextCommitted: Record<string, CommittedBallState> = {};
      for (const cid of playerIds) {
        nextCommitted[cid] = {
          holeIndex,
          position: [tee[0], tee[1], tee[2]],
          atRest: true,
          sunk: false,
          strokeCount: 0,
          lastStrokeId: null,
        };
      }
      await this.state.ordered.at('committedBalls').set(nextCommitted);
    }

    await this.state.ordered.at('match').set(nextMatch);
  }

  /**
   * Ordered tier: commit a player's resting/sunk ball position & hole score,
   * optionally updating `activeTurnClientId` in Turn-Based mode.
   */
  async commitBallAndScore(params: {
    clientId?: string;
    holeIndex: number;
    position: Vec3Tuple;
    atRest: boolean;
    sunk: boolean;
    strokeCount: number;
    strokeId?: string;
    recordScore?: boolean;
    nextTurnClientId?: string | null;
    disturbedBalls?: Array<{
      clientId: string;
      position: Vec3Tuple;
      sunk: boolean;
    }>;
  }): Promise<void> {
    const cid = params.clientId ?? this.room.clientId;
    const committed: CommittedBallState = {
      holeIndex: params.holeIndex,
      position: [params.position[0], params.position[1], params.position[2]],
      atRest: params.atRest,
      sunk: params.sunk,
      strokeCount: params.strokeCount,
      lastStrokeId: params.strokeId ?? `${cid}-${params.holeIndex}-${params.strokeCount}`,
    };

    await this.state.ordered.at('committedBalls').at(cid).set(committed);

    if (params.disturbedBalls && params.disturbedBalls.length > 0) {
      const snap = this.getSnapshot();
      for (const other of params.disturbedBalls) {
        const prev = snap.committedBalls[other.clientId];
        await this.state.ordered
          .at('committedBalls')
          .at(other.clientId)
          .set({
            holeIndex: params.holeIndex,
            position: [other.position[0], other.position[1], other.position[2]],
            atRest: true,
            sunk: other.sunk,
            strokeCount: prev?.strokeCount ?? 0,
            lastStrokeId: committed.lastStrokeId,
          });
      }
    }

    if (params.recordScore && params.holeIndex >= 0) {
      const snap = this.getSnapshot();
      const existing = snap.scores[cid] ?? {
        strokesByHole: {},
        sunkByHole: {},
      };
      const nextScore: PlayerHoleScores = {
        strokesByHole: {
          ...existing.strokesByHole,
          [params.holeIndex]: params.strokeCount,
        },
        sunkByHole: {
          ...existing.sunkByHole,
          [params.holeIndex]: params.sunk,
        },
      };
      await this.state.ordered.at('scores').at(cid).set(nextScore);
    }

    if (params.nextTurnClientId !== undefined) {
      const snap = this.getSnapshot();
      if (snap.match.phase === 'playing') {
        await this.state.ordered.at('match').set({
          ...snap.match,
          activeTurnClientId: params.nextTurnClientId,
        });
      }
    }
  }

  /**
   * Ordered tier: set active turn player (Turn-Based honor order / skip turn).
   */
  async setActiveTurn(clientId: string | null): Promise<void> {
    const snap = this.getSnapshot();
    if (snap.match.phase !== 'playing') return;
    await this.state.ordered.at('match').set({
      ...snap.match,
      activeTurnClientId: clientId,
    });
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
      t: this.getRoomNowMs(),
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

  /**
   * Transient tier: stream local ball position & velocity over unreliable WebRTC
   * (~25 Hz while rolling, immediate when `force = true` on putt/bounce/rest/sunk).
   * Works in BOTH the Clubhouse (`holeIndex = -1`) and active course holes (`0..N-1`)!
   */
  publishLiveBall(
    holeIndex: number,
    pos: Vec3Tuple,
    vel: Vec3Tuple,
    moving: boolean,
    sunk: boolean,
    nowMs: number,
    force = false,
    targetClientId?: string
  ): boolean {
    const minInterval = moving
      ? this.ballMovingIntervalMs
      : this.ballRestIntervalMs;
    if (!force && nowMs - this.lastBallSentMs < minInterval) {
      return false;
    }
    if (!targetClientId || targetClientId === this.room.clientId) {
      this.lastBallSentMs = nowMs;
    }

    const cid = targetClientId ?? this.room.clientId;
    const payload: TransientBallState = {
      t: this.getRoomNowMs(),
      holeIndex,
      pos: [pos[0], pos[1], pos[2]],
      vel: [vel[0], vel[1], vel[2]],
      moving,
      sunk,
    };
    void this.state.transient.at('liveBalls').at(cid).set(payload);
    return true;
  }

  dispose(): void {
    try {
      void this.state.eventual
        .at('players')
        .at(this.room.clientId)
        .delete();
      void this.state.transient.at('poses').at(this.room.clientId).delete();
      void this.state.transient.at('liveBalls').at(this.room.clientId).delete();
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
