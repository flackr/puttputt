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

export interface AuthUser {
  id: number;
  username: string;
  alias: string;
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
    transaction?: (fn: (tx: StateNodeLike<Record<string, unknown>>) => void) => Promise<void>;
  };
  readonly eventual: StateNodeLike<Record<string, unknown>>;
  readonly transient: StateNodeLike<Record<string, unknown>>;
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
  getPeers?(): Array<{ clientId: string }>;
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
}

declare global {
  interface Window {
    lobby?: LobbyGlobal;
    __lobbyScriptError?: boolean;
  }
}
