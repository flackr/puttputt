import {
  MAX_PLAYERS_WITH_BOTS,
  assignBotAliases,
  createBotLobbyAvatarConfig,
  createBotPlayerSpec,
  isBotClientId,
  reconcileBotBallColors,
  type BotPlayerSpec,
  type BotSkillTier,
} from '../ai/bot-roster.ts';
import type {
  GameRoundMode,
  Handedness,
  PlatformKind,
  QuatTuple,
  ScoringMode,
  SpatialVoiceMode,
  Vec3Tuple,
} from '../core/types.ts';
import { isValidBallPattern, type BallPattern } from '../core/settings.ts';
import type { CourseDefinition } from '../course/schema.ts';
import {
  computeHoleTurnOrder,
  pickNextTurnPlayer,
} from '../game/match-controller.ts';
import type { RecordedShot, ShotReplayBroadcast } from '../game/replay.ts';
import { BALL_RADIUS } from '../physics/constants.ts';
import {
  normalizeHexColor,
  swallowExpectedLobbyWriteError,
  type LobbyAvatarConfig,
  type LobbyRoomLike,
  type RoomConnectionStatus,
  type RoomSharedStateLike,
  type StateNodeLike,
} from './lobby-types.ts';

export interface RoomMatchConfig {
  mode: GameRoundMode;
  scoringMode: ScoringMode;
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
  /** Match identifier these scores belong to (prevents reclaiming scores from an earlier course) */
  matchId?: string;
  /** Stable Lobby userId (and fallback alias) so refreshing the browser reclaims your scores! */
  userId?: number;
  alias?: string;
}

export interface CommittedBallState {
  holeIndex: number; // -1 = Clubhouse practice green, 0..N-1 = course hole
  position: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  strokeCount: number;
  lastStrokeId: string | null;
  /** Match identifier this committed ball belongs to */
  matchId?: string;
  /** When true (Turn-Based OOB), keep ball off the course until this player's next turn */
  offCourseUntilTurn?: boolean;
  /** When true, the player finished the hole by reaching the stroke limit (ball hidden until next hole) */
  hitStrokeCap?: boolean;
  /** Moving surface ownerId this resting ball is anchored to (null/omitted on static ground) */
  ridingOwnerId?: string | null;
  /** Resting ball center position in the moving surface's local coordinates */
  ridingLocalPos?: Vec3Tuple;
  userId?: number;
  alias?: string;
}

export interface PuttEventBallSnapshot {
  clientId: string;
  position: Vec3Tuple;
  sunk: boolean;
  ridingOwnerId?: string | null;
  ridingLocalPos?: Vec3Tuple;
}

export type PuttEventKind = 'putt' | 'drop' | 'reset';

/**
 * Authoritative deterministic putt event emitted on `state.eventual.puttEvents`
 * at the exact instant of impact (or air drop / manual reset) for minimal P2P
 * latency (especially important in Simultaneous + Ball Collisions mode). Every
 * peer uses this single event to simulate the full trajectory & local sound
 * effects at 240 Hz locally without relying on high-frequency position streams!
 */
export interface PuttEvent {
  strokeId: string;
  seq: number;
  clientId: string;
  holeIndex: number; // -1 = Clubhouse practice green, 0..N-1 = course hole
  /** Match identifier this putt belongs to (prevents stale eventual events leaking across matches) */
  matchId?: string;
  kind: PuttEventKind;
  /** Precise room.now() timestamp (ms) when the hit occurred */
  hitTimeMs: number;
  /** Exact moving-obstacle clock (sec) = (hitTimeMs - match.startTimeMs) * 0.001 at impact */
  obstacleTimeSec: number;
  /** Exact post-impact ball center position & velocity */
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  /** Exact pre-shot safe position so OOB resets match identically on every peer */
  lastSafePosition: Vec3Tuple;
  impactSpeed: number;
  sweetSpot: number;
  strokeCount: number;
  /** Snapshot of other resting balls on the hole at strike time (Turn-Based + Collisions only) */
  otherBalls?: PuttEventBallSnapshot[];
}

export interface RoomPlayerProfile {
  clientId: string;
  userId: number;
  alias: string;
  ballColor: string;
  ballPattern?: BallPattern;
  ballSecondaryColor?: string;
  avatarColor: string;
  /** Lobby parametric 3D/2D avatar config (null renders Lobby's neutral default in `avatarColor`). */
  avatar?: LobbyAvatarConfig | null;
  handedness: Handedness;
  platform: PlatformKind;
  ready: boolean;
  voiceJoined: boolean;
  /** Active shot replayId this player is currently watching (or null/undefined when not watching). */
  watchingReplayId?: string | null;
  /** True when this player is spectating (no ball on course; excluded from hole completion & turns). */
  spectator?: boolean;
  /** True when this player is a Host-driven AI bot. */
  isBot?: boolean;
  /** Skill tier for AI bots (`beginner` | `average` | `pro`). */
  botSkill?: BotSkillTier;
}

export interface TransientAvatarPose {
  t: number;
  headPos: Vec3Tuple;
  headQuat: QuatTuple;
  putterPos?: Vec3Tuple;
  putterQuat?: QuatTuple;
  puttingActive: boolean;
  /** Room timestamp (ms) of the player's most recent aiming, shooting, or near-ball VR movement */
  activeAtMs?: number;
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
  /**
   * Per-player list of deterministic putt/drop/reset events for that player on
   * the current hole (keyed by shooter `clientId`, ordered chronologically).
   */
  puttEvents: Record<string, PuttEvent[]>;
  players: Record<string, RoomPlayerProfile>;
  bots: BotPlayerSpec[];
  poses: Record<string, TransientAvatarPose>;
  /** Lobby transport/relay broadcaster (may migrate automatically by connection quality). */
  isBroadcaster: boolean;
  /** Session host (`config.hostClientId === localClientId`): owns room rules, course & match controls. */
  isHost: boolean;
  localClientId: string;
  /** Live Lobby room connection status (`connected` | `reconnecting` | `disconnected`). */
  connectionStatus: RoomConnectionStatus;
}

/**
 * Deterministically resolves which player should be the session host.
 * Preserves `currentHostId` whenever they are still present (broadcaster migrations
 * never steal host!). Only elects a replacement when `currentHostId` is empty or left.
 */
export function resolveNextHostClientId(
  currentHostId: string,
  presentPlayerIds: readonly string[],
  preferredClientId?: string
): string {
  const unique = Array.from(
    new Set(
      presentPlayerIds.filter(
        (id) => typeof id === 'string' && id.length > 0 && !isBotClientId(id)
      )
    )
  );
  if (currentHostId && unique.includes(currentHostId)) {
    return currentHostId;
  }
  if (preferredClientId && unique.includes(preferredClientId)) {
    return preferredClientId;
  }
  unique.sort();
  return unique[0] ?? '';
}

export const DEFAULT_ROOM_CONFIG: RoomMatchConfig = {
  mode: 'simultaneous',
  scoringMode: 'strokes',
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
 *  - ordered: config, selected course, match flow, authoritative scores, Turn-Based+Collisions committedBalls, shotReplay & hole/match resets
 *  - eventual: player roster/customization, low-latency deterministic puttEvents & owner-only committedBalls (Simultaneous, Clubhouse, Turn-Based without collisions)
 *  - transient: high-frequency 3D avatar head/putter poses (~20 Hz)
 */
export class RoomStateSync {
  private readonly room: LobbyRoomLike;
  private readonly state: RoomSharedStateLike;
  private readonly unsubs: Array<() => void> = [];
  private readonly listeners = new Set<(snap: SyncedRoomSnapshot) => void>();
  private readonly puttEventListeners = new Set<
    (events: Record<string, PuttEvent[]>) => void
  >();
  private readonly shotReplayListeners = new Set<
    (broadcast: ShotReplayBroadcast) => void
  >();
  private lastEmittedShotReplayId = '';

  private lastPoseSentMs = 0;
  private readonly poseIntervalMs = 50; // 20 Hz transient pose streaming
  private puttSeq = 0;
  private matchSeq = 0;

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
            puttEvents: {},
            shotReplay: null,
            players: {},
            bots: [],
            poses: {},
          })
        : room.state;

    const notify = () => this.emitSnapshot();
    const notifyPuttEvents = () => this.emitPuttEvents();
    const notifyShotReplay = () => this.emitShotReplay();
    // Subscribe UI/match updates to durable state only (never 20 Hz transient poses,
    // which are read directly inside the 3D render loop with zero UI re-renders!)
    this.unsubs.push(
      this.state.at('config').on(notify),
      this.state.at('course').on(notify),
      this.state.at('match').on(notify),
      this.state.at('designer').on(notify),
      this.state.at('scores').on(notify),
      this.state.at('committedBalls').on(notify),
      this.state.at('players').on(notify),
      this.state.at('bots').on(notify),
      this.state.at('puttEvents').on(notifyPuttEvents),
      this.state.at('shotReplay').on(notifyShotReplay)
    );

    if (typeof room.onBroadcasterChange === 'function') {
      this.unsubs.push(
        room.onBroadcasterChange((clientId) => {
          // Broadcaster migration (e.g. better connection) NEVER steals host from a
          // still-connected host; only prune ghosts & elect a host if the host left!
          if (clientId === this.room.clientId) {
            this.pruneDisconnectedPlayers();
            this.ensureHostPresent();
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
            this.ensureHostPresent();
          }
          this.emitSnapshot();
        })
      );
    }

    if (typeof room.onMembersChange === 'function') {
      this.unsubs.push(
        room.onMembersChange(() => {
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
        swallowExpectedLobbyWriteError(
          this.state.eventual.at('players').at(leftClientId).delete(),
          'peerDeparted:players'
        );
        swallowExpectedLobbyWriteError(
          this.state.transient.at('poses').at(leftClientId).delete(),
          'peerDeparted:poses'
        );
        swallowExpectedLobbyWriteError(
          this.state.eventual.at('puttEvents').at(leftClientId).delete(),
          'peerDeparted:puttEvents'
        );
      } catch {
        // Ignore if room is closing
      }
      this.ensureHostPresent(leftClientId);
    }
    this.emitSnapshot();
  }

  /**
   * Ensures a connected player holds `config.hostClientId`.
   * Only reassigns host if the current `hostClientId` is empty or has disconnected;
   * never overwrites a connected host when Lobby changes the broadcaster!
   */
  ensureHostPresent(departedClientId?: string): void {
    if (!this.room.isBroadcaster) return;
    const snap = this.getSnapshot();
    const currentHostId = snap.config.hostClientId;
    const presentIds = new Set<string>([this.room.clientId]);
    if (typeof this.room.getPeers === 'function') {
      try {
        const peers = this.room.getPeers();
        if (Array.isArray(peers)) {
          for (const p of peers) {
            if (p?.clientId) presentIds.add(p.clientId);
          }
        }
      } catch {
        // Fallback to player roster below
      }
    }
    if (presentIds.size <= 1) {
      for (const cid of Object.keys(snap.players)) {
        presentIds.add(cid);
      }
    }
    if (departedClientId) {
      presentIds.delete(departedClientId);
    }
    if (currentHostId && presentIds.has(currentHostId)) {
      return;
    }
    const nextHostId = resolveNextHostClientId(
      currentHostId,
      Array.from(presentIds),
      this.room.clientId
    );
    if (nextHostId && nextHostId !== currentHostId) {
      swallowExpectedLobbyWriteError(
        this.writeConfigDirect({ hostClientId: nextHostId }),
        'ensureHostPresent'
      );
    }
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
          swallowExpectedLobbyWriteError(
            this.state.eventual.at('players').at(cid).delete(),
            'prune:players'
          );
          swallowExpectedLobbyWriteError(
            this.state.transient.at('poses').at(cid).delete(),
            'prune:poses'
          );
          swallowExpectedLobbyWriteError(
            this.state.eventual.at('puttEvents').at(cid).delete(),
            'prune:puttEvents'
          );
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
    if (this.room.isBroadcaster) {
      this.ensureHostPresent();
    }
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
   * Subscribes to low-latency deterministic `eventual.puttEvents` updates without
   * triggering unnecessary UI snapshots.
   */
  onPuttEvents(
    listener: (events: Record<string, PuttEvent[]>) => void
  ): () => void {
    this.puttEventListeners.add(listener);
    return () => {
      this.puttEventListeners.delete(listener);
    };
  }

  onShotReplay(listener: (broadcast: ShotReplayBroadcast) => void): () => void {
    this.shotReplayListeners.add(listener);
    return () => {
      this.shotReplayListeners.delete(listener);
    };
  }

  private emitShotReplay(): void {
    const raw = this.state
      .at<ShotReplayBroadcast | null>('shotReplay')
      .get();
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.replayId !== 'string' ||
      !raw.replayId ||
      raw.replayId === this.lastEmittedShotReplayId ||
      !raw.shot
    ) {
      return;
    }
    this.lastEmittedShotReplayId = raw.replayId;
    for (const listener of this.shotReplayListeners) {
      listener(raw);
    }
  }

  /**
   * Ordered tier: broadcasts a player's instant shot replay (including exact pre-shot
   * world snapshot & impact event) so idle peers on the same hole can watch it live.
   */
  async broadcastShotReplay(
    shot: RecordedShot,
    requestedByAlias: string,
    replayId?: string,
    companionShots?: RecordedShot[]
  ): Promise<ShotReplayBroadcast> {
    const requestedAtMs = Math.round(this.getRoomNowMs());
    const broadcast: ShotReplayBroadcast = {
      replayId: replayId || `${this.room.clientId}-${shot.id}-${requestedAtMs}`,
      requestedByClientId: this.room.clientId,
      requestedByAlias: requestedByAlias || 'Player',
      requestedAtMs,
      shot,
      ...(companionShots && companionShots.length > 0
        ? { companionShots }
        : {}),
    };
    this.lastEmittedShotReplayId = broadcast.replayId;
    await this.state.ordered.at('shotReplay').set(broadcast);
    return broadcast;
  }

  private emitPuttEvents(): void {
    if (this.puttEventListeners.size === 0) return;
    const events = this.getPuttEvents();
    for (const listener of this.puttEventListeners) {
      listener(events);
    }
  }

  private normalizePuttEvent(
    cid: string,
    ev: Partial<PuttEvent> | null | undefined,
    activeMatchId: string
  ): PuttEvent | null {
    if (
      !ev ||
      typeof ev !== 'object' ||
      typeof ev.strokeId !== 'string' ||
      !Array.isArray(ev.position) ||
      !Array.isArray(ev.velocity)
    ) {
      return null;
    }
    const holeIndex = typeof ev.holeIndex === 'number' ? ev.holeIndex : -1;
    const evMatchId =
      typeof ev.matchId === 'string' && ev.matchId ? ev.matchId : undefined;
    if (
      holeIndex >= 0 &&
      activeMatchId &&
      evMatchId &&
      evMatchId !== activeMatchId
    ) {
      return null;
    }
    const lastSafe = Array.isArray(ev.lastSafePosition)
      ? ev.lastSafePosition
      : ev.position;
    const otherBalls: PuttEventBallSnapshot[] | undefined = Array.isArray(
      ev.otherBalls
    )
      ? ev.otherBalls
          .filter(
            (b): b is PuttEventBallSnapshot =>
              Boolean(b) &&
              typeof b.clientId === 'string' &&
              Array.isArray(b.position)
          )
          .map((b) => ({
            clientId: b.clientId,
            position: [
              Number(b.position[0]) || 0,
              Number(b.position[1]) || 0,
              Number(b.position[2]) || 0,
            ],
            sunk: Boolean(b.sunk),
            ...(typeof b.ridingOwnerId === 'string' &&
            b.ridingOwnerId.length > 0 &&
            Array.isArray(b.ridingLocalPos) &&
            b.ridingLocalPos.length === 3
              ? {
                  ridingOwnerId: b.ridingOwnerId,
                  ridingLocalPos: [
                    Number(b.ridingLocalPos[0]) || 0,
                    Number(b.ridingLocalPos[1]) || 0,
                    Number(b.ridingLocalPos[2]) || 0,
                  ] as Vec3Tuple,
                }
              : {}),
          }))
      : undefined;

    return {
      strokeId: ev.strokeId,
      seq: typeof ev.seq === 'number' ? ev.seq : 0,
      clientId: typeof ev.clientId === 'string' ? ev.clientId : cid,
      holeIndex,
      ...(evMatchId ? { matchId: evMatchId } : {}),
      kind: ev.kind === 'drop' || ev.kind === 'reset' ? ev.kind : 'putt',
      hitTimeMs: typeof ev.hitTimeMs === 'number' ? ev.hitTimeMs : 0,
      obstacleTimeSec:
        typeof ev.obstacleTimeSec === 'number' ? ev.obstacleTimeSec : 0,
      position: [
        Number(ev.position[0]) || 0,
        Number(ev.position[1]) || 0,
        Number(ev.position[2]) || 0,
      ],
      velocity: [
        Number(ev.velocity[0]) || 0,
        Number(ev.velocity[1]) || 0,
        Number(ev.velocity[2]) || 0,
      ],
      lastSafePosition: [
        Number(lastSafe[0]) || 0,
        Number(lastSafe[1]) || 0,
        Number(lastSafe[2]) || 0,
      ],
      impactSpeed: typeof ev.impactSpeed === 'number' ? ev.impactSpeed : 0,
      sweetSpot: typeof ev.sweetSpot === 'number' ? ev.sweetSpot : 1,
      strokeCount: typeof ev.strokeCount === 'number' ? ev.strokeCount : 0,
      ...(otherBalls ? { otherBalls } : {}),
    };
  }

  /**
   * Reads each player's chronological list of deterministic putt events for
   * their current hole, keyed by shooter `clientId`. Accepts both the list
   * format (`PuttEvent[]`) and legacy single-event objects for backwards compatibility.
   */
  getPuttEvents(): Record<string, PuttEvent[]> {
    const rawMatch =
      (this.state.at<Partial<RoomMatchState>>('match').get() ??
        {}) as Partial<RoomMatchState>;
    const activeMatchId =
      typeof rawMatch.matchId === 'string' ? rawMatch.matchId : '';
    const raw =
      (this.state
        .at<Record<string, Partial<PuttEvent> | Partial<PuttEvent>[]>>('puttEvents')
        .get() ?? {}) as Record<
        string,
        Partial<PuttEvent> | Partial<PuttEvent>[]
      >;
    const out: Record<string, PuttEvent[]> = {};
    for (const [cid, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      const items = Array.isArray(entry) ? entry : [entry];
      const seen = new Set<string>();
      const list: PuttEvent[] = [];
      for (let i = 0; i < items.length; i++) {
        const normalized = this.normalizePuttEvent(cid, items[i], activeMatchId);
        if (!normalized || seen.has(normalized.strokeId)) continue;
        seen.add(normalized.strokeId);
        list.push(normalized);
      }
      if (list.length > 0) {
        list.sort((a, b) => {
          if (a.obstacleTimeSec !== b.obstacleTimeSec) {
            return a.obstacleTimeSec - b.obstacleTimeSec;
          }
          if (a.seq !== b.seq) return a.seq - b.seq;
          return a.strokeId.localeCompare(b.strokeId);
        });
        out[cid] = list;
      }
    }
    return out;
  }

  /**
   * Eventual tier: appends a deterministic putt/drop/reset event to the
   * player's per-hole list (`state.eventual.puttEvents[clientId]`) directly
   * over P2P so every peer (even after packet drops, lag spikes, or mid-hole
   * reconnects) has the full sequence of putts for that hole!
   */
  publishPuttEvent(params: {
    clientId?: string;
    holeIndex: number;
    kind: PuttEventKind;
    hitTimeMs: number;
    obstacleTimeSec: number;
    position: Vec3Tuple;
    velocity: Vec3Tuple;
    lastSafePosition: Vec3Tuple;
    impactSpeed: number;
    sweetSpot: number;
    strokeCount: number;
    otherBalls?: PuttEventBallSnapshot[];
  }): PuttEvent {
    this.puttSeq++;
    const cid = params.clientId ?? this.room.clientId;
    const rawMatch =
      (this.state.at<Partial<RoomMatchState>>('match').get() ??
        {}) as Partial<RoomMatchState>;
    const activeMatchId =
      params.holeIndex >= 0 &&
      typeof rawMatch.matchId === 'string' &&
      rawMatch.matchId
        ? rawMatch.matchId
        : undefined;
    const strokeId = `${cid}-${params.holeIndex}-${this.puttSeq}-${Math.round(params.hitTimeMs)}`;
    const payload: PuttEvent = {
      strokeId,
      seq: this.puttSeq,
      clientId: cid,
      holeIndex: params.holeIndex,
      ...(activeMatchId ? { matchId: activeMatchId } : {}),
      kind: params.kind,
      hitTimeMs: params.hitTimeMs,
      obstacleTimeSec: params.obstacleTimeSec,
      position: [params.position[0], params.position[1], params.position[2]],
      velocity: [params.velocity[0], params.velocity[1], params.velocity[2]],
      lastSafePosition: [
        params.lastSafePosition[0],
        params.lastSafePosition[1],
        params.lastSafePosition[2],
      ],
      impactSpeed: params.impactSpeed,
      sweetSpot: params.sweetSpot,
      strokeCount: params.strokeCount,
      ...(params.otherBalls && params.otherBalls.length > 0
        ? {
            otherBalls: params.otherBalls
              .map((b) => ({
                clientId: b.clientId,
                position: [
                  b.position[0],
                  b.position[1],
                  b.position[2],
                ] as Vec3Tuple,
                sunk: b.sunk,
                ...(b.ridingOwnerId && b.ridingLocalPos
                  ? {
                      ridingOwnerId: b.ridingOwnerId,
                      ridingLocalPos: [
                        b.ridingLocalPos[0],
                        b.ridingLocalPos[1],
                        b.ridingLocalPos[2],
                      ] as Vec3Tuple,
                    }
                  : {}),
              }))
              .sort((a, b) => a.clientId.localeCompare(b.clientId)),
          }
        : {}),
    };
    const existingRaw = this.state
      .at('puttEvents')
      .at<Partial<PuttEvent> | Partial<PuttEvent>[]>(cid)
      .get();
    const existingItems = Array.isArray(existingRaw)
      ? existingRaw
      : existingRaw && typeof existingRaw === 'object'
        ? [existingRaw]
        : [];
    const nextList: PuttEvent[] = [];
    for (let i = 0; i < existingItems.length; i++) {
      const prev = this.normalizePuttEvent(
        cid,
        existingItems[i],
        activeMatchId ?? ''
      );
      if (!prev) continue;
      if (prev.holeIndex !== params.holeIndex) continue;
      if (
        params.holeIndex >= 0 &&
        activeMatchId &&
        prev.matchId &&
        prev.matchId !== activeMatchId
      ) {
        continue;
      }
      if (prev.strokeId === payload.strokeId) continue;
      nextList.push(prev);
    }
    nextList.push(payload);
    // Bound infinite Clubhouse practice green history while retaining every
    // putt on actual course holes (where stroke caps bound length naturally).
    if (params.holeIndex < 0 && nextList.length > 32) {
      nextList.splice(0, nextList.length - 32);
    }
    swallowExpectedLobbyWriteError(
      this.state.eventual.at('puttEvents').at(cid).set(nextList),
      'publishPuttEvent'
    );
    return payload;
  }

  /**
   * Reclaims a returning Lobby user's prior scorecard, resting ball lie, and turn
   * order slot after a browser refresh (which issues a new ephemeral `clientId`
   * while keeping the same authenticated `userId`!).
   *
   * Strictly scoped to the active `matchId` so a player who played in a previous
   * course and left before the current course started never imports stale scores
   * or `sunkByHole` flags from an earlier match.
   */
  async reclaimRejoinedPlayer(
    userId: number,
    alias: string
  ): Promise<{
    reclaimedFromClientId: string;
    scores: PlayerHoleScores | null;
    committedBall: CommittedBallState | null;
  } | null> {
    const snap = this.getSnapshot();
    const myCid = this.room.clientId;
    if (snap.match.phase === 'clubhouse' || !snap.match.matchId) {
      return null;
    }
    if (snap.scores[myCid] || snap.committedBalls[myCid]) {
      return null;
    }

    const activeMatchId = snap.match.matchId;
    const rawScores =
      (this.state
        .at<Record<string, Partial<PlayerHoleScores>>>('scores')
        .get() ?? {}) as Record<string, Partial<PlayerHoleScores>>;
    const rawCommitted =
      (this.state
        .at<Record<string, Partial<CommittedBallState>>>('committedBalls')
        .get() ?? {}) as Record<string, Partial<CommittedBallState>>;

    const activePlayerIds = new Set(Object.keys(snap.players));
    const normAlias = alias.trim().toLowerCase();
    const candidateIds = new Set<string>([
      ...Object.keys(rawScores),
      ...Object.keys(rawCommitted),
    ]);

    let matchCid: string | null = null;
    for (const cid of candidateIds) {
      if (cid === myCid || activePlayerIds.has(cid)) continue;
      const rawSc = rawScores[cid];
      const rawCb = rawCommitted[cid];
      const entryUserId =
        (typeof rawSc?.userId === 'number' ? rawSc.userId : 0) ||
        (typeof rawCb?.userId === 'number' ? rawCb.userId : 0);
      const entryAlias = (
        (typeof rawSc?.alias === 'string' ? rawSc.alias : '') ||
        (typeof rawCb?.alias === 'string' ? rawCb.alias : '')
      )
        .trim()
        .toLowerCase();

      const sameUser =
        userId > 0 && entryUserId > 0
          ? entryUserId === userId
          : normAlias.length > 0 && entryAlias === normAlias;
      if (!sameUser) continue;

      const scoreMatchesMatch = Boolean(
        rawSc && rawSc.matchId === activeMatchId
      );
      const ballMatchesMatch = Boolean(
        rawCb && rawCb.matchId === activeMatchId
      );

      if (!scoreMatchesMatch && !ballMatchesMatch) {
        // Stale entry from a previous course/match — clean it up instead of reclaiming!
        if (rawSc) {
          await this.state.ordered.at('scores').at(cid).delete();
        }
        if (rawCb) {
          await this.state.ordered.at('committedBalls').at(cid).delete();
        }
        continue;
      }

      matchCid = cid;
      break;
    }

    if (!matchCid) return null;

    const oldScore =
      snap.scores[matchCid]?.matchId === activeMatchId
        ? snap.scores[matchCid]
        : null;
    const oldBall =
      snap.committedBalls[matchCid]?.matchId === activeMatchId
        ? snap.committedBalls[matchCid]
        : null;

    if (!oldScore && !oldBall) {
      return null;
    }

    if (oldScore) {
      await this.state.ordered
        .at('scores')
        .at(myCid)
        .set({
          ...oldScore,
          matchId: activeMatchId,
          userId: userId || oldScore.userId,
          alias: alias || oldScore.alias,
        });
      await this.state.ordered.at('scores').at(matchCid).delete();
    } else if (rawScores[matchCid]) {
      await this.state.ordered.at('scores').at(matchCid).delete();
    }

    if (oldBall) {
      await this.state.ordered
        .at('committedBalls')
        .at(myCid)
        .set({
          ...oldBall,
          matchId: activeMatchId,
          userId: userId || oldBall.userId,
          alias: alias || oldBall.alias,
        });
      await this.state.ordered.at('committedBalls').at(matchCid).delete();
    } else if (rawCommitted[matchCid]) {
      await this.state.ordered.at('committedBalls').at(matchCid).delete();
    }

    // Replace old clientId in turnOrder / activeTurnClientId if present
    const nextMatch = { ...snap.match };
    let matchChanged = false;
    if (nextMatch.turnOrder.includes(matchCid)) {
      nextMatch.turnOrder = nextMatch.turnOrder.map((cid) =>
        cid === matchCid ? myCid : cid
      );
      matchChanged = true;
    }
    if (nextMatch.activeTurnClientId === matchCid) {
      nextMatch.activeTurnClientId = myCid;
      matchChanged = true;
    }
    if (matchChanged) {
      await this.state.ordered.at('match').set(nextMatch);
    }

    return {
      reclaimedFromClientId: matchCid,
      scores: oldScore,
      committedBall: oldBall,
    };
  }

  private resolveLobbyMemberProfile(
    clientId: string,
    userId: number
  ): { preferredColor: string | null; avatar: LobbyAvatarConfig | null } | null {
    if (userId > 0 && typeof this.room.getMember === 'function') {
      try {
        const m = this.room.getMember(userId);
        if (m) {
          return {
            preferredColor: normalizeHexColor(m.preferredColor),
            avatar: m.avatar ?? null,
          };
        }
      } catch {
        // Ignore if member cache unavailable
      }
    }
    if (typeof this.room.getMembers === 'function') {
      try {
        const members = this.room.getMembers({ includeLeft: true });
        if (Array.isArray(members)) {
          const matched = members.find(
            (m) =>
              (userId > 0 && m.userId === userId) ||
              (Array.isArray(m.clientIds) && m.clientIds.includes(clientId))
          );
          if (matched) {
            return {
              preferredColor: normalizeHexColor(matched.preferredColor),
              avatar: matched.avatar ?? null,
            };
          }
        }
      } catch {
        // Ignore if member cache unavailable
      }
    }
    if (typeof this.room.getPeers === 'function') {
      try {
        const peers = this.room.getPeers();
        if (Array.isArray(peers)) {
          const peer = peers.find((p) => p.clientId === clientId);
          if (
            peer &&
            (peer.preferredColor !== undefined || peer.avatar !== undefined)
          ) {
            return {
              preferredColor: normalizeHexColor(peer.preferredColor),
              avatar: peer.avatar ?? null,
            };
          }
        }
      } catch {
        // Ignore if peer directory unavailable
      }
    }
    return null;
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
    const rawBots =
      (this.state.at<BotPlayerSpec[]>('bots').get() ?? []) as BotPlayerSpec[];

    const bots: BotPlayerSpec[] = Array.isArray(rawBots)
      ? assignBotAliases(
          rawBots
            .filter(
              (b): b is BotPlayerSpec =>
                Boolean(b) &&
                typeof b.id === 'string' &&
                isBotClientId(b.id) &&
                (b.skill === 'beginner' ||
                  b.skill === 'average' ||
                  b.skill === 'pro')
            )
            .map((b) => ({
              id: b.id,
              skill: b.skill,
              alias: typeof b.alias === 'string' ? b.alias : 'Bot',
              ballColor:
                typeof b.ballColor === 'string' ? b.ballColor : '#38bdf8',
              ...(isValidBallPattern(b.ballPattern)
                ? { ballPattern: b.ballPattern }
                : {}),
              ...(typeof b.ballSecondaryColor === 'string' &&
              /^#[0-9a-fA-F]{6}$/.test(b.ballSecondaryColor)
                ? { ballSecondaryColor: b.ballSecondaryColor }
                : {}),
              avatarColor:
                typeof b.avatarColor === 'string' ? b.avatarColor : '#38bdf8',
            }))
        )
      : [];

    const players: Record<string, RoomPlayerProfile> = {};
    for (const [key, entry] of Object.entries(rawPlayers)) {
      if (!entry || typeof entry !== 'object') continue;
      if (isBotClientId(key)) continue;
      const clientId = typeof entry.clientId === 'string' ? entry.clientId : key;
      const userId = typeof entry.userId === 'number' ? entry.userId : 0;
      const memberProfile = this.resolveLobbyMemberProfile(clientId, userId);
      const entryAvatar =
        entry.avatar &&
        typeof entry.avatar === 'object' &&
        (entry.avatar as { type?: unknown }).type === 'parametric'
          ? entry.avatar
          : null;
      const resolvedAvatar = memberProfile?.avatar ?? entryAvatar;
      const resolvedAvatarColor =
        memberProfile?.preferredColor ??
        normalizeHexColor(entry.avatarColor) ??
        '#38bdf8';
      players[key] = {
        clientId,
        userId,
        alias:
          typeof entry.alias === 'string' && entry.alias.trim().length > 0
            ? entry.alias
            : 'Player',
        ballColor:
          typeof entry.ballColor === 'string' ? entry.ballColor : '#ffffff',
        ballPattern: isValidBallPattern(entry.ballPattern)
          ? entry.ballPattern
          : 'solid',
        ballSecondaryColor:
          typeof entry.ballSecondaryColor === 'string' &&
          /^#[0-9a-fA-F]{6}$/.test(entry.ballSecondaryColor)
            ? entry.ballSecondaryColor
            : '#ef4444',
        avatarColor: resolvedAvatarColor,
        avatar: resolvedAvatar,
        handedness: entry.handedness === 'left' ? 'left' : 'right',
        platform:
          entry.platform === 'vr' || entry.platform === 'mobile'
            ? entry.platform
            : 'desktop',
        ready: Boolean(entry.ready),
        voiceJoined: Boolean(entry.voiceJoined),
        watchingReplayId:
          typeof entry.watchingReplayId === 'string' &&
          entry.watchingReplayId.length > 0
            ? entry.watchingReplayId
            : null,
        ...(entry.spectator ? { spectator: true } : {}),
      };
    }

    for (const bot of bots) {
      players[bot.id] = {
        clientId: bot.id,
        userId: 0,
        alias: bot.alias,
        ballColor: bot.ballColor,
        ballPattern: bot.ballPattern ?? 'solid',
        ballSecondaryColor: bot.ballSecondaryColor ?? '#ffffff',
        avatarColor: bot.avatarColor,
        avatar: createBotLobbyAvatarConfig(bot.skill),
        handedness: 'right',
        platform: 'desktop',
        ready: true,
        voiceJoined: false,
        watchingReplayId: null,
        isBot: true,
        botSkill: bot.skill,
      };
    }

    const mergedMatch: RoomMatchState = {
      ...DEFAULT_MATCH_STATE,
      ...rawMatch,
    };
    const enforceMatchId =
      mergedMatch.phase !== 'clubhouse' && Boolean(mergedMatch.matchId)
        ? mergedMatch.matchId
        : null;

    const scores: Record<string, PlayerHoleScores> = {};
    for (const [cid, entry] of Object.entries(rawScores)) {
      if (!entry || typeof entry !== 'object') continue;
      if (
        enforceMatchId &&
        typeof entry.matchId === 'string' &&
        entry.matchId !== enforceMatchId
      ) {
        continue;
      }
      scores[cid] = {
        strokesByHole:
          entry.strokesByHole && typeof entry.strokesByHole === 'object'
            ? { ...entry.strokesByHole }
            : {},
        sunkByHole:
          entry.sunkByHole && typeof entry.sunkByHole === 'object'
            ? { ...entry.sunkByHole }
            : {},
        ...(typeof entry.matchId === 'string' ? { matchId: entry.matchId } : {}),
        ...(typeof entry.userId === 'number' ? { userId: entry.userId } : {}),
        ...(typeof entry.alias === 'string' ? { alias: entry.alias } : {}),
      };
    }

    const committedBalls: Record<string, CommittedBallState> = {};
    for (const [cid, entry] of Object.entries(rawCommitted)) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.position)) {
        continue;
      }
      const holeIdx =
        typeof entry.holeIndex === 'number' ? entry.holeIndex : -1;
      if (
        enforceMatchId &&
        holeIdx >= 0 &&
        typeof entry.matchId === 'string' &&
        entry.matchId !== enforceMatchId
      ) {
        continue;
      }
      committedBalls[cid] = {
        holeIndex: holeIdx,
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
        ...(typeof entry.matchId === 'string' ? { matchId: entry.matchId } : {}),
        ...(entry.offCourseUntilTurn ? { offCourseUntilTurn: true } : {}),
        ...(entry.hitStrokeCap ? { hitStrokeCap: true } : {}),
        ...(typeof entry.ridingOwnerId === 'string' &&
        entry.ridingOwnerId.length > 0 &&
        Array.isArray(entry.ridingLocalPos) &&
        entry.ridingLocalPos.length === 3
          ? {
              ridingOwnerId: entry.ridingOwnerId,
              ridingLocalPos: [
                Number(entry.ridingLocalPos[0]) || 0,
                Number(entry.ridingLocalPos[1]) || 0,
                Number(entry.ridingLocalPos[2]) || 0,
              ] as Vec3Tuple,
            }
          : {}),
        ...(typeof entry.userId === 'number' ? { userId: entry.userId } : {}),
        ...(typeof entry.alias === 'string' ? { alias: entry.alias } : {}),
      };
    }

    const rawPoses =
      (this.state.at<Record<string, TransientAvatarPose>>('poses').get() ??
        {}) as Record<string, TransientAvatarPose>;
    const mergedConfig: RoomMatchConfig = {
      ...DEFAULT_ROOM_CONFIG,
      ...rawConfig,
      scoringMode: rawConfig?.scoringMode === 'ranked' ? 'ranked' : 'strokes',
    };

    const isHost = mergedConfig.hostClientId
      ? mergedConfig.hostClientId === this.room.clientId
      : this.room.isBroadcaster;

    return {
      config: mergedConfig,
      course: rawCourse,
      match: mergedMatch,
      designer: rawDesigner,
      scores,
      committedBalls,
      puttEvents: this.getPuttEvents(),
      players,
      bots,
      poses: rawPoses,
      isBroadcaster: this.room.isBroadcaster,
      isHost,
      localClientId: this.room.clientId,
      connectionStatus: this.room.connectionStatus ?? 'connected',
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
    swallowExpectedLobbyWriteError(
      this.state.eventual.at('players').at(this.room.clientId).set(full),
      'publishLocalPlayer'
    );
  }

  patchLocalPlayer(partial: Partial<RoomPlayerProfile>): void {
    const node = this.state.eventual.at('players').at(this.room.clientId);
    if (typeof node.patch === 'function') {
      swallowExpectedLobbyWriteError(
        node.patch(partial as Record<string, unknown>),
        'patchLocalPlayer'
      );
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
      swallowExpectedLobbyWriteError(
        node.set({ ...current, ...partial }),
        'patchLocalPlayer'
      );
    }
  }

  /**
   * Ordered tier: update room rules (Turn-Based vs. Simultaneous, Ball Collisions, etc.).
   */
  private async writeConfigDirect(
    partial: Partial<RoomMatchConfig>
  ): Promise<void> {
    const current = this.getSnapshot().config;
    const next: RoomMatchConfig = { ...current, ...partial };
    await this.state.ordered.at('config').set(next);
    if (this.room.description) {
      const snap = this.getSnapshot();
      const modeLabel =
        next.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous';
      const scoreLabel = next.scoringMode === 'ranked' ? ' • Ranked' : '';
      const collLabel = next.ballCollisions ? ' • Collisions' : '';
      const place =
        snap.match.phase === 'playing' && snap.course
          ? `${snap.course.courseName} (H${snap.match.holeIndex + 1}/${snap.course.holeCount})`
          : 'Clubhouse';
      swallowExpectedLobbyWriteError(
        this.room.description.set(
          `${place} • ${modeLabel}${scoreLabel}${collLabel}`
        ),
        'room.description'
      );
    }
  }

  /**
   * Ordered tier: update room match rules (host-only).
   */
  async updateConfig(partial: Partial<RoomMatchConfig>): Promise<void> {
    if (!this.getSnapshot().isHost) return;
    await this.writeConfigDirect(partial);
  }

  /**
   * Ordered tier: explicitly hand off room host role to another player in the room.
   */
  async transferHost(targetClientId: string): Promise<boolean> {
    const snap = this.getSnapshot();
    if (!snap.isHost) return false;
    if (
      !targetClientId ||
      isBotClientId(targetClientId) ||
      targetClientId === snap.config.hostClientId ||
      !snap.players[targetClientId]
    ) {
      return false;
    }
    await this.writeConfigDirect({ hostClientId: targetClientId });
    return true;
  }

  /**
   * Proactively hands off host to another remaining player when the current host
   * leaves cleanly, so host transfer is immediate rather than waiting on peer timeout.
   */
  async transferHostBeforeLeaving(): Promise<void> {
    const snap = this.getSnapshot();
    if (!snap.isHost) return;
    const remaining = Object.keys(snap.players).filter(
      (cid) => cid !== this.room.clientId
    );
    const nextHostId = resolveNextHostClientId('', remaining);
    if (nextHostId) {
      await this.writeConfigDirect({ hostClientId: nextHostId });
    }
  }

  /**
   * Ordered tier: Host adds an AI bot (GreenBot / ParBot / ProBot) at any time
   * (Clubhouse lobby or mid-match). Automatically picks a unique ball color.
   */
  async addBot(
    skill: BotSkillTier,
    teePosition?: Vec3Tuple
  ): Promise<BotPlayerSpec | null> {
    const snap = this.getSnapshot();
    if (!snap.isHost) return null;
    if (Object.keys(snap.players).length >= MAX_PLAYERS_WITH_BOTS) return null;

    const humanColors = Object.values(snap.players)
      .filter((p) => !p.isBot)
      .map((p) => p.ballColor);
    const created = createBotPlayerSpec(skill, snap.bots, humanColors);
    const nextBots = assignBotAliases([...snap.bots, created]);
    const assigned = nextBots.find((b) => b.id === created.id) ?? created;

    await this.state.ordered.at('bots').set(nextBots);

    // If added mid-match, spawn the bot cleanly on the current hole's tee and add to turnOrder!
    if (snap.match.phase === 'playing') {
      const tee = teePosition ?? [0, 0, 0];
      const ballCenterY = tee[1] + BALL_RADIUS + 0.001;
      const activeMatchId = snap.match.matchId || undefined;
      await this.state.ordered
        .at('scores')
        .at(assigned.id)
        .set({
          strokesByHole: {},
          sunkByHole: {},
          ...(activeMatchId ? { matchId: activeMatchId } : {}),
          alias: assigned.alias,
        });
      await this.state.ordered
        .at('committedBalls')
        .at(assigned.id)
        .set({
          holeIndex: snap.match.holeIndex,
          position: [tee[0], ballCenterY, tee[2]],
          atRest: true,
          sunk: false,
          strokeCount: 0,
          lastStrokeId: null,
          ...(activeMatchId ? { matchId: activeMatchId } : {}),
          alias: assigned.alias,
        });
      if (!snap.match.turnOrder.includes(assigned.id)) {
        await this.state.ordered.at('match').set({
          ...snap.match,
          turnOrder: [...snap.match.turnOrder, assigned.id],
          activeTurnClientId:
            snap.config.mode === 'turn_based'
              ? (snap.match.activeTurnClientId ?? assigned.id)
              : snap.match.activeTurnClientId,
        });
      }
    }

    return assigned;
  }

  /**
   * Ordered tier: Host removes an AI bot at any time (Clubhouse or mid-match).
   * Cleans up its ball/events/poses and advances Turn-Based honor if needed.
   */
  async removeBot(
    botId: string,
    options?: { cupPosition?: Vec3Tuple; teePosition?: Vec3Tuple; par?: number }
  ): Promise<boolean> {
    const snap = this.getSnapshot();
    if (!snap.isHost || !isBotClientId(botId)) return false;
    if (!snap.bots.some((b) => b.id === botId)) return false;

    const nextBots = assignBotAliases(snap.bots.filter((b) => b.id !== botId));
    await this.state.ordered.at('bots').set(nextBots);
    try {
      await this.state.ordered.at('committedBalls').at(botId).delete();
      await this.state.ordered.at('puttEvents').at(botId).delete();
      void this.state.transient.at('poses').at(botId).delete();
    } catch {
      // Ignore if already deleted
    }

    if (snap.match.phase === 'playing') {
      const nextTurnOrder = snap.match.turnOrder.filter((id) => id !== botId);
      let nextTurn = snap.match.activeTurnClientId;
      if (snap.config.mode === 'turn_based' && nextTurn === botId) {
        const afterSnap = this.getSnapshot();
        nextTurn = pickNextTurnPlayer(
          nextTurnOrder,
          snap.match.holeIndex,
          options?.par ?? 3,
          snap.config.maxStrokesOverPar,
          options?.cupPosition ?? [0, 0, 0],
          options?.teePosition ?? [0, 0, 0],
          afterSnap.scores,
          afterSnap.committedBalls,
          null
        );
      }
      await this.state.ordered.at('match').set({
        ...snap.match,
        turnOrder: nextTurnOrder,
        activeTurnClientId: nextTurn,
      });
    }

    return true;
  }

  /**
   * Ordered tier: if any human player picked the same ball color as a bot,
   * automatically recolor that bot to an unused color so everyone stays distinct.
   */
  async reconcileBotColors(): Promise<boolean> {
    const snap = this.getSnapshot();
    if (!snap.isHost || snap.bots.length === 0) return false;
    const humanColors = Object.values(snap.players)
      .filter((p) => !p.isBot)
      .map((p) => p.ballColor);
    const { bots: nextBots, changed } = reconcileBotBallColors(
      snap.bots,
      humanColors
    );
    if (!changed) return false;
    await this.state.ordered.at('bots').set(assignBotAliases(nextBots));
    return true;
  }

  /**
   * Transient tier: Host publishes a bot's 3D head & swinging putter pose (~20 Hz)
   * so all peers see the bot standing beside its ball and swinging smoothly.
   */
  publishBotPose(
    botId: string,
    headPos: Vec3Tuple,
    headQuat: QuatTuple,
    putter?: { pos: Vec3Tuple; quat: QuatTuple; active: boolean }
  ): void {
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
    void this.state.transient.at('poses').at(botId).set(payload);
  }

  /**
   * Transient tier: Host removes a finished bot's transient avatar pose so it
   * cleanly fades away on all peers after completing the hole.
   */
  clearBotPose(botId: string): void {
    try {
      void this.state.transient.at('poses').at(botId).delete();
    } catch {
      // Ignore if room is closing
    }
  }

  /**
   * Ordered tier: select a built-in or custom course for the room (host-only).
   */
  async selectCourse(course: RoomSelectedCourse): Promise<void> {
    if (!this.getSnapshot().isHost) return;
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

  private runOrderedTransaction(
    build: (
      tx: StateNodeLike<Record<string, unknown>>
    ) => Array<void | Promise<void>>
  ): Promise<void> {
    const txFn =
      typeof this.state.ordered.transaction === 'function'
        ? this.state.ordered.transaction.bind(this.state.ordered)
        : typeof this.state.transaction === 'function'
          ? this.state.transaction.bind(this.state)
          : null;
    if (txFn) {
      return txFn((tx) => {
        build(tx);
      });
    }
    const writes = build(this.state.ordered);
    return Promise.all(writes).then(() => undefined);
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
    const playerIds = Object.values(snap.players)
      .filter((p) => !p.spectator)
      .map((p) => p.clientId)
      .sort();
    const localProfile = snap.players[this.room.clientId];
    if (!localProfile?.spectator && !playerIds.includes(this.room.clientId)) {
      playerIds.unshift(this.room.clientId);
    }
    const now = this.getRoomNowMs();
    const startingFresh =
      phase === 'playing' &&
      (options.resetScores ||
        snap.match.phase === 'clubhouse' ||
        snap.match.phase === 'course_complete');

    const turnOrder =
      phase === 'playing'
        ? computeHoleTurnOrder({
            holeIndex,
            presentPlayerIds: playerIds,
            prevTurnOrder: snap.match.turnOrder,
            scores: snap.scores,
            resetScores: startingFresh,
          })
        : playerIds;

    const nextMatchId =
      phase === 'clubhouse'
        ? ''
        : startingFresh || !snap.match.matchId
          ? `match-${now}-${++this.matchSeq}`
          : snap.match.matchId;

    const nextMatch: RoomMatchState = {
      phase,
      matchId: nextMatchId,
      startTimeMs: startingFresh ? now : snap.match.startTimeMs || now,
      holeIndex,
      holeStartedAtMs: phase === 'playing' ? now : snap.match.holeStartedAtMs,
      turnOrder,
      activeTurnClientId:
        phase === 'playing' && snap.config.mode === 'turn_based'
          ? (turnOrder[0] ?? null)
          : null,
    };

    const rawScores =
      (this.state
        .at<Record<string, Partial<PlayerHoleScores>>>('scores')
        .get() ?? {}) as Record<string, Partial<PlayerHoleScores>>;
    const rawCommitted =
      (this.state
        .at<Record<string, Partial<CommittedBallState>>>('committedBalls')
        .get() ?? {}) as Record<string, Partial<CommittedBallState>>;
    const rawPutts =
      (this.state.at<Record<string, unknown>>('puttEvents').get() ??
        {}) as Record<string, unknown>;

    await this.runOrderedTransaction((tx) => {
      const writes: Array<void | Promise<void>> = [];

      if (phase === 'clubhouse') {
        for (const oldCid of Object.keys(rawScores)) {
          writes.push(tx.at('scores').at(oldCid).delete());
        }
        for (const oldCid of Object.keys(rawCommitted)) {
          writes.push(tx.at('committedBalls').at(oldCid).delete());
        }
        for (const oldCid of Object.keys(rawPutts)) {
          writes.push(tx.at('puttEvents').at(oldCid).delete());
        }
      }

      if (startingFresh) {
        const turnOrderSet = new Set(turnOrder);
        // Explicitly delete every lingering score key (especially departed players
        // from previous courses!) so Lobby CRDT map merges never resurrect old scores.
        for (const oldCid of Object.keys(rawScores)) {
          if (!turnOrderSet.has(oldCid)) {
            writes.push(tx.at('scores').at(oldCid).delete());
          }
        }
        const emptyScores: Record<string, PlayerHoleScores> = {};
        for (const cid of turnOrder) {
          const pl = snap.players[cid];
          emptyScores[cid] = {
            strokesByHole: {},
            sunkByHole: {},
            matchId: nextMatchId,
            ...(pl?.userId ? { userId: pl.userId } : {}),
            ...(pl?.alias ? { alias: pl.alias } : {}),
          };
        }
        writes.push(tx.at('scores').set(emptyScores));
      }

      if (phase === 'playing') {
        const turnOrderSet = new Set(turnOrder);
        if (!startingFresh) {
          for (const oldCid of Object.keys(rawScores)) {
            if (
              rawScores[oldCid]?.matchId !== nextMatchId &&
              !turnOrderSet.has(oldCid)
            ) {
              writes.push(tx.at('scores').at(oldCid).delete());
            }
          }
        }
        for (const oldCid of Object.keys(rawCommitted)) {
          if (!turnOrderSet.has(oldCid)) {
            writes.push(tx.at('committedBalls').at(oldCid).delete());
          }
        }
        for (const oldCid of Object.keys(rawPutts)) {
          writes.push(tx.at('puttEvents').at(oldCid).delete());
        }

        const tee = options.teePosition ?? [0, 0, 0];
        const ballCenterY = tee[1] + BALL_RADIUS + 0.001;
        const nextCommitted: Record<string, CommittedBallState> = {};
        for (const cid of turnOrder) {
          const pl = snap.players[cid];
          nextCommitted[cid] = {
            holeIndex,
            position: [tee[0], ballCenterY, tee[2]],
            atRest: true,
            sunk: false,
            strokeCount: 0,
            lastStrokeId: null,
            matchId: nextMatchId,
            ...(pl?.userId ? { userId: pl.userId } : {}),
            ...(pl?.alias ? { alias: pl.alias } : {}),
          };
        }
        writes.push(tx.at('committedBalls').set(nextCommitted));
        writes.push(tx.at('puttEvents').set({}));
        writes.push(tx.at('shotReplay').set(null));
      }

      writes.push(tx.at('match').set(nextMatch));
      return writes;
    });
  }

  /**
   * Commits a player's resting/sunk ball position & hole score, optionally
   * updating `activeTurnClientId` in Turn-Based mode.
   *
   * `scores` and `match` always use `ordered` (avoiding scorecard blips on hole
   * transitions). `committedBalls` uses `eventual` whenever only the owner writes
   * their own lie (Simultaneous mode, Clubhouse, or Turn-Based with collisions
   * off) and `ordered` in Turn-Based + Collisions (where `disturbedBalls` must be
   * causally ordered with `activeTurnClientId`).
   */
  async commitBallAndScore(params: {
    clientId?: string;
    holeIndex: number;
    position: Vec3Tuple;
    atRest: boolean;
    sunk: boolean;
    strokeCount: number;
    strokeId?: string;
    offCourseUntilTurn?: boolean;
    hitStrokeCap?: boolean;
    ridingOwnerId?: string | null;
    ridingLocalPos?: Vec3Tuple;
    recordScore?: boolean;
    nextTurnClientId?: string | null;
    disturbedBalls?: Array<{
      clientId: string;
      position: Vec3Tuple;
      sunk: boolean;
      hitStrokeCap?: boolean;
      strokeCount?: number;
      oobPenalized?: boolean;
      ridingOwnerId?: string | null;
      ridingLocalPos?: Vec3Tuple;
    }>;
  }): Promise<void> {
    const cid = params.clientId ?? this.room.clientId;
    const preSnap = this.getSnapshot();
    const activeMatchId =
      params.holeIndex >= 0 && preSnap.match.matchId
        ? preSnap.match.matchId
        : undefined;
    const isStillSameHole = (snap: SyncedRoomSnapshot): boolean =>
      params.holeIndex < 0 ||
      (snap.match.phase === 'playing' &&
        snap.match.holeIndex === params.holeIndex &&
        (!activeMatchId || snap.match.matchId === activeMatchId));
    if (!isStillSameHole(preSnap)) {
      return;
    }
    const playerMeta = preSnap.players[cid];
    const resolvedUserId =
      playerMeta?.userId ?? (cid === this.room.clientId ? this.room.userId : 0);
    const resolvedAlias = playerMeta?.alias;
    const committed: CommittedBallState = {
      holeIndex: params.holeIndex,
      position: [params.position[0], params.position[1], params.position[2]],
      atRest: params.atRest,
      sunk: params.sunk,
      strokeCount: params.strokeCount,
      lastStrokeId: params.strokeId ?? `${cid}-${params.holeIndex}-${params.strokeCount}`,
      ...(activeMatchId ? { matchId: activeMatchId } : {}),
      ...(params.offCourseUntilTurn && !params.sunk
        ? { offCourseUntilTurn: true }
        : {}),
      ...(params.hitStrokeCap ? { hitStrokeCap: true } : {}),
      ...(!params.sunk &&
      !params.offCourseUntilTurn &&
      params.ridingOwnerId &&
      params.ridingLocalPos
        ? {
            ridingOwnerId: params.ridingOwnerId,
            ridingLocalPos: [
              params.ridingLocalPos[0],
              params.ridingLocalPos[1],
              params.ridingLocalPos[2],
            ] as Vec3Tuple,
          }
        : {}),
      ...(resolvedUserId ? { userId: resolvedUserId } : {}),
      ...(resolvedAlias ? { alias: resolvedAlias } : {}),
    };

    const useEventualBallCommit =
      !(params.disturbedBalls && params.disturbedBalls.length > 0) &&
      (params.holeIndex < 0 ||
        preSnap.config.mode === 'simultaneous' ||
        !preSnap.config.ballCollisions);

    const shouldUpdateTurn =
      params.nextTurnClientId !== undefined &&
      (preSnap.match.activeTurnClientId === cid ||
        preSnap.match.activeTurnClientId === null);
    const hasOrderedWrites =
      !useEventualBallCommit ||
      Boolean(params.disturbedBalls && params.disturbedBalls.length > 0) ||
      Boolean(params.recordScore && params.holeIndex >= 0) ||
      shouldUpdateTurn;

    const pending: Array<void | Promise<void>> = [];

    if (useEventualBallCommit) {
      pending.push(
        this.state.eventual.at('committedBalls').at(cid).set(committed)
      );
    }

    if (hasOrderedWrites) {
      pending.push(
        this.runOrderedTransaction((tx) => {
          const writes: Array<void | Promise<void>> = [];

          if (!useEventualBallCommit) {
            writes.push(tx.at('committedBalls').at(cid).set(committed));
          }

          if (params.disturbedBalls && params.disturbedBalls.length > 0) {
            for (const other of params.disturbedBalls) {
              const prev = preSnap.committedBalls[other.clientId];
              const otherMeta = preSnap.players[other.clientId];
              const prevOtherScore = preSnap.scores[other.clientId] ?? {
                strokesByHole: {},
                sunkByHole: {},
              };
              const resolvedStrokes =
                typeof other.strokeCount === 'number'
                  ? other.strokeCount
                  : (prev?.strokeCount ??
                    prevOtherScore.strokesByHole[params.holeIndex] ??
                    0);
              const otherOffCourse = Boolean(other.oobPenalized && !other.sunk);
              writes.push(
                tx
                  .at('committedBalls')
                  .at(other.clientId)
                  .set({
                    holeIndex: params.holeIndex,
                    position: [
                      other.position[0],
                      other.position[1],
                      other.position[2],
                    ],
                    atRest: true,
                    sunk: other.sunk,
                    strokeCount: resolvedStrokes,
                    lastStrokeId: committed.lastStrokeId,
                    ...(activeMatchId ? { matchId: activeMatchId } : {}),
                    ...(otherOffCourse ? { offCourseUntilTurn: true } : {}),
                    ...(other.hitStrokeCap ? { hitStrokeCap: true } : {}),
                    ...(!other.sunk &&
                    !otherOffCourse &&
                    other.ridingOwnerId &&
                    other.ridingLocalPos
                      ? {
                          ridingOwnerId: other.ridingOwnerId,
                          ridingLocalPos: [
                            other.ridingLocalPos[0],
                            other.ridingLocalPos[1],
                            other.ridingLocalPos[2],
                          ] as Vec3Tuple,
                        }
                      : {}),
                    ...(otherMeta?.userId
                      ? { userId: otherMeta.userId }
                      : prev?.userId
                        ? { userId: prev.userId }
                        : {}),
                    ...(otherMeta?.alias
                      ? { alias: otherMeta.alias }
                      : prev?.alias
                        ? { alias: prev.alias }
                        : {}),
                  })
              );

              // If a collision knocked another player's ball into the cup OR out-of-bounds (+1 penalty),
              // record their authoritative hole score & sunk/finished state!
              if (
                (other.sunk || other.oobPenalized) &&
                params.recordScore &&
                params.holeIndex >= 0
              ) {
                const scoreStrokes = other.sunk
                  ? Math.max(1, resolvedStrokes)
                  : resolvedStrokes;
                writes.push(
                  tx
                    .at('scores')
                    .at(other.clientId)
                    .set({
                      strokesByHole: {
                        ...prevOtherScore.strokesByHole,
                        [params.holeIndex]: scoreStrokes,
                      },
                      sunkByHole: {
                        ...prevOtherScore.sunkByHole,
                        [params.holeIndex]: Boolean(
                          other.sunk ||
                            prevOtherScore.sunkByHole[params.holeIndex]
                        ),
                      },
                      ...(activeMatchId ? { matchId: activeMatchId } : {}),
                      ...(otherMeta?.userId
                        ? { userId: otherMeta.userId }
                        : prevOtherScore.userId
                          ? { userId: prevOtherScore.userId }
                          : {}),
                      ...(otherMeta?.alias
                        ? { alias: otherMeta.alias }
                        : prevOtherScore.alias
                          ? { alias: prevOtherScore.alias }
                          : {}),
                    })
                );
              }
            }
          }

          if (params.recordScore && params.holeIndex >= 0) {
            const existing = preSnap.scores[cid] ?? {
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
              ...(activeMatchId ? { matchId: activeMatchId } : {}),
              ...(resolvedUserId
                ? { userId: resolvedUserId }
                : existing.userId
                  ? { userId: existing.userId }
                  : {}),
              ...(resolvedAlias
                ? { alias: resolvedAlias }
                : existing.alias
                  ? { alias: existing.alias }
                  : {}),
            };
            writes.push(tx.at('scores').at(cid).set(nextScore));
          }

          if (shouldUpdateTurn) {
            writes.push(
              tx.at('match').set(
                {
                  ...preSnap.match,
                  activeTurnClientId: params.nextTurnClientId ?? null,
                },
                { ifUnmodified: true }
              )
            );
          }

          return writes;
        })
      );
    }

    await Promise.all(pending);
  }

  /**
   * Ordered tier: set active turn player (Turn-Based honor order / skip turn).
   */
  async setActiveTurn(clientId: string | null): Promise<void> {
    const snap = this.getSnapshot();
    if (snap.match.phase !== 'playing') return;
    await this.state.ordered.at('match').set(
      {
        ...snap.match,
        activeTurnClientId: clientId,
      },
      { ifUnmodified: true }
    );
  }

  /**
   * Transient tier: stream local 3D head & putter pose over unreliable WebRTC (~20 Hz).
   */
  publishPose(
    headPos: Vec3Tuple,
    headQuat: QuatTuple,
    nowMs: number,
    putter?: { pos: Vec3Tuple; quat: QuatTuple; active: boolean },
    activeAtMs?: number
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
      ...(typeof activeAtMs === 'number' && activeAtMs > 0
        ? { activeAtMs }
        : {}),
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
      swallowExpectedLobbyWriteError(
        this.state.eventual.at('players').at(this.room.clientId).delete(),
        'dispose:players'
      );
      swallowExpectedLobbyWriteError(
        this.state.transient.at('poses').at(this.room.clientId).delete(),
        'dispose:poses'
      );
      swallowExpectedLobbyWriteError(
        this.state.eventual.at('puttEvents').at(this.room.clientId).delete(),
        'dispose:puttEvents'
      );
    } catch {
      // Room may already be closed
    }
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.listeners.clear();
    this.puttEventListeners.clear();
    this.shotReplayListeners.clear();
  }
}
