export const LOBBY_SERVER_URL = 'https://lobby.serializer.ca';

export type AuthScope =
  | 'profile'
  | 'rooms'
  | 'rooms:read'
  | 'friends'
  | 'friends:read';

export type RoomVisibility = 'public' | 'friends' | 'private';
export type PersistenceMode = 'p2p_only' | 'persisted';
export type VoiceTransmissionMode = 'open' | 'push-to-talk' | 'voice-activity';
export type VoiceConnectionState =
  | 'idle'
  | 'new'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

export type RoomConnectionStatus =
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export type LobbyAvatarConfig = Record<string, unknown> & {
  type: 'parametric';
  version: 1;
};

export interface LobbyAvatarExpression {
  mouthOpen?: number;
  blink?: number;
  lookX?: number;
  lookY?: number;
}

export interface LobbyCreateThreeAvatarOptions {
  preferredColor?: string | null;
  expression?: LobbyAvatarExpression;
  lowPowerMaterial?: boolean;
  scale?: number;
  opacity?: number;
}

export interface LobbyThreeAvatarController<TGroup = unknown> {
  group: TGroup;
  headGroup: TGroup;
  bodyGroup: TGroup;
  update(avatar?: LobbyAvatarConfig | null, preferredColor?: string | null): void;
  setExpression(expression: LobbyAvatarExpression): void;
  setAudioLevel(level: number): void;
  setOpacity?(opacity: number): void;
  dispose(): void;
}

export interface RoomMemberEntry {
  userId: number;
  username: string;
  alias: string;
  preferredColor?: string | null;
  avatar?: LobbyAvatarConfig | null;
  joinedAt?: string;
  leftAt?: string | null;
  active?: boolean;
  connected?: boolean;
  clientIds?: string[];
}

export interface AuthUser {
  id: number;
  username: string;
  alias: string;
  preferred_color?: string | null;
  avatar?: LobbyAvatarConfig | null;
}

export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : null;
}

export interface AuthTokenResponse {
  token: string;
  tokenType: 'Bearer';
  baseUrl: string;
  scopes: AuthScope[];
  user: AuthUser;
  key: unknown | null;
  serverTime: number;
}

export interface RoomSummary {
  id: number;
  code: string | null;
  creator_user_id: number;
  url: string;
  base_url: string | null;
  name: string;
  description: string | null;
  visibility: RoomVisibility;
  persistence_mode: PersistenceMode;
  broadcaster_epoch: number;
  active_players?: number;
  created_at: string | Date;
  updated_at: string | Date;
  closed_at: string | Date | null;
}

export interface VoicePeerState {
  clientId: string;
  userId?: number;
  username?: string;
  alias?: string;
  voiceJoined: boolean;
  sending: boolean;
  connected: boolean;
  connectionState: VoiceConnectionState;
  speaking: boolean;
  remoteMuted: boolean;
  remoteMode: VoiceTransmissionMode;
  volume: number;
  muted: boolean;
  pan: number;
  distance: number;
  attenuation: number;
  effectiveGain: number;
  effectivePan: number;
}

export type VoiceVadMode = 'auto' | 'manual';

export interface VoiceConnectOptions {
  mode?: VoiceTransmissionMode;
  muted?: boolean;
  receiveOnly?: boolean;
  stream?: MediaStream;
  audioConstraints?: boolean | MediaTrackConstraints;
  vadMode?: VoiceVadMode;
  vadThreshold?: number;
  vadHoldMs?: number;
  masterVolume?: number;
}

export interface PeerAudioSettings {
  volume?: number;
  muted?: boolean;
  pan?: number;
}

export interface SpatialAudioConfig {
  enabled?: boolean;
  distanceModel?: 'linear' | 'inverse' | 'exponential';
  refDistance?: number;
  maxDistance?: number;
  rolloffFactor?: number;
  minGain?: number;
}

export interface ListenerPositionInput {
  x: number;
  y: number;
  z: number;
  forwardX?: number;
  forwardY?: number;
  forwardZ?: number;
  upX?: number;
  upY?: number;
  upZ?: number;
}

export interface PeerPositionInput {
  x: number;
  y: number;
  z: number;
}

export interface VoiceChatLike {
  readonly connected: boolean;
  readonly mode: VoiceTransmissionMode;
  readonly muted: boolean;
  readonly isSpeaking: boolean;
  readonly pushToTalkActive: boolean;
  readonly inputLevel: number;
  readonly masterVolume: number;
  readonly vadMode?: VoiceVadMode;
  readonly effectiveVadThreshold?: number;
  connect(options?: VoiceConnectOptions): Promise<void>;
  disconnect(): void;
  setMuted(muted: boolean): void;
  setMode(mode: VoiceTransmissionMode): void;
  setPushToTalkActive(active: boolean): void;
  setVadConfig?(config: {
    mode?: VoiceVadMode;
    threshold?: number;
    holdMs?: number;
  }): void;
  setMasterVolume(volume: number): void;
  setPeerAudio(clientId: string, settings: PeerAudioSettings): void;
  setSpatialConfig?(config: SpatialAudioConfig): void;
  setListenerPosition?(pos: ListenerPositionInput): void;
  setPeerPosition?(clientId: string, pos: PeerPositionInput): void;
  getParticipants(): VoicePeerState[];
  on(event: 'statechange', listener: () => void): () => void;
  on(
    event: 'level',
    listener: (
      level: number,
      speaking: boolean,
      effectiveThreshold?: number
    ) => void
  ): () => void;
  on(
    event: 'participants',
    listener: (participants: VoicePeerState[]) => void
  ): () => void;
}

export interface StateChangeDescriptor {
  op: string;
  path: string[];
  relativePath: string[];
  source?: string;
  consistency?: 'ordered' | 'eventual' | 'transient';
  seq?: number;
  value?: unknown;
  item?: unknown;
  delta?: number;
}

export interface StateNodeLike<T = unknown> {
  get(): T;
  set(value: T, opts?: { ifUnmodified?: boolean }): Promise<void> | void;
  patch?(
    partial: Record<string, unknown>,
    opts?: { ifUnmodified?: boolean }
  ): Promise<void> | void;
  delete(opts?: { ifUnmodified?: boolean }): Promise<void> | void;
  at<V = unknown>(key: string): StateNodeLike<V>;
  on(
    listener: (node: StateNodeLike<T>, change: StateChangeDescriptor) => void
  ): () => void;
  readonly ordered?: StateNodeLike<T>;
  readonly eventual?: StateNodeLike<T>;
  readonly transient?: StateNodeLike<T>;
  [key: string]: unknown;
}

export interface RoomSharedStateLike extends StateNodeLike<Record<string, unknown>> {
  readonly ready: Promise<void>;
  readonly ordered: StateNodeLike<Record<string, unknown>> & {
    transaction?: (
      fn: (tx: StateNodeLike<Record<string, unknown>>) => void
    ) => Promise<void>;
  };
  readonly eventual: StateNodeLike<Record<string, unknown>>;
  readonly transient: StateNodeLike<Record<string, unknown>>;
  transaction?: (
    fn: (tx: StateNodeLike<Record<string, unknown>>) => void
  ) => Promise<void>;
}

/**
 * Returns true when an error is an expected Lobby state-write rejection:
 * - `RoomDisconnectedError` (disconnect / `room.leave()` / destroyed room)
 * - `StateConflictError` (`{ ifUnmodified: true }` mismatch, replaced parent
 *   object on hole change, superseded eventual write, or state divergence)
 */
export function isExpectedLobbyWriteError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === 'RoomDisconnectedError' ||
    e.name === 'StateConflictError' ||
    e.code === 'ROOM_DISCONNECTED' ||
    e.code === 'ROOM_LEFT' ||
    e.code === 'ROOM_DESTROYED' ||
    e.code === 'VERSION_CONFLICT' ||
    e.code === 'ANCESTOR_MODIFIED' ||
    e.code === 'ORDERED_SUPERSEDED' ||
    e.code === 'STATE_DIVERGED'
  );
}

/**
 * Attaches a rejection handler to fire-and-forget Lobby `eventual`/`ordered`
 * writes so expected disconnects or concurrent hole-change conflicts never
 * produce unhandled Promise rejections.
 */
export function swallowExpectedLobbyWriteError(
  result: Promise<unknown> | void,
  context: string
): void {
  if (result && typeof (result as Promise<unknown>).catch === 'function') {
    void (result as Promise<unknown>).catch((err: unknown) => {
      if (!isExpectedLobbyWriteError(err)) {
        console.warn(`[PuttPutt] Lobby write failed (${context}):`, err);
      }
    });
  }
}

export interface RoomConnectionEvent {
  status: RoomConnectionStatus;
  reason?: string;
  broadcasterClientId: string | null;
  epoch: number;
  attempt: number;
}

export interface LobbyRoomLike {
  readonly room: RoomSummary;
  readonly clientId: string;
  readonly userId: number;
  readonly isBroadcaster: boolean;
  readonly epoch: number;
  readonly connectionStatus: RoomConnectionStatus;
  readonly voice: VoiceChatLike;
  readonly state: RoomSharedStateLike;
  readonly description?: StateNodeLike<string | null>;
  readonly mesh?: {
    onPeerLeft?(listener: (clientId: string) => void): () => void;
    onPeerDisconnected?(listener: (clientId: string) => void): () => void;
  };
  getPeers?(): Array<{
    clientId: string;
    userId?: number;
    alias?: string;
    preferredColor?: string | null;
    avatar?: LobbyAvatarConfig | null;
  }>;
  getMember?(userId: number): RoomMemberEntry | undefined;
  getMembers?(options?: { includeLeft?: boolean }): RoomMemberEntry[];
  onMembersChange?(listener: (members: RoomMemberEntry[]) => void): () => void;
  defineState?(defaults: Record<string, unknown>): RoomSharedStateLike;
  now?(): number;
  onConnectionChange?(
    listener: (event: RoomConnectionEvent) => void
  ): () => void;
  onBroadcasterChange?(
    listener: (clientId: string, epoch: number) => void
  ): () => void;
  leave(): Promise<void>;
}

export interface LobbyClientLike {
  readonly session: AuthTokenResponse | null;
  startRedirectAuth(options: { scopes: AuthScope[] }): Promise<string>;
  authenticateWithPopup?(options: {
    scopes: AuthScope[];
  }): Promise<AuthTokenResponse>;
  handleRedirectCallback(): Promise<AuthTokenResponse | null>;
  restoreSession(): Promise<AuthTokenResponse | null>;
  logout(): Promise<void>;
  listRooms(): Promise<RoomSummary[]>;
  createRoom(options: {
    name: string;
    description?: string;
    visibility?: RoomVisibility;
    persistenceMode?: PersistenceMode;
    code?: string;
  }): Promise<RoomSummary>;
  joinRoom(options: {
    roomId?: number;
    code?: string;
  }): Promise<LobbyRoomLike>;
}

export interface LobbyGlobal {
  LobbyClient: new (config: {
    serverUrl: string;
    baseUrl?: string;
    persistSession?: boolean;
    logLevel?: 'silent' | 'error' | 'warn' | 'info' | 'debug';
  }) => LobbyClientLike;
  DEFAULT_PREFERRED_COLOR?: string;
  createThreeAvatar?: <TGroup = unknown>(
    THREE: unknown,
    avatar?: LobbyAvatarConfig | null,
    options?: LobbyCreateThreeAvatarOptions
  ) => LobbyThreeAvatarController<TGroup>;
}

declare global {
  interface Window {
    lobby?: LobbyGlobal;
    __lobbyScriptError?: boolean;
  }
}
