import {
  LOBBY_SERVER_URL,
  type AuthScope,
  type AuthTokenResponse,
  type LobbyClientLike,
  type LobbyGlobal,
  type LobbyRoomLike,
  type PersistenceMode,
  type RoomSummary,
  type RoomVisibility,
} from './lobby-types.ts';

const REQUIRED_SCOPES: AuthScope[] = ['profile', 'rooms', 'friends:read'];

export interface CreateRoomOptions {
  name: string;
  visibility: RoomVisibility;
  persistenceMode?: PersistenceMode;
  description?: string;
}

export interface LobbyAdapterOptions {
  serverUrl?: string;
  lobbyGlobal?: LobbyGlobal | null;
}

/**
 * Extracts a `?room=CODE` invite code from a URL search string if present.
 */
export function parseRoomCodeFromSearch(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const code = params.get('room');
    if (!code) return null;
    const trimmed = code.trim().toUpperCase();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Offline-first Lobby client wrapper. Never throws on construction when the
 * Lobby SDK is unavailable (offline / blocked); Solo & Designer keep working.
 */
export class LobbyAdapter {
  private readonly serverUrl: string;
  private readonly injectedGlobal?: LobbyGlobal | null;
  private client: LobbyClientLike | null = null;
  private activeRoom: LobbyRoomLike | null = null;

  constructor(options: LobbyAdapterOptions = {}) {
    this.serverUrl = options.serverUrl ?? LOBBY_SERVER_URL;
    this.injectedGlobal = options.lobbyGlobal;
  }

  isSdkAvailable(): boolean {
    return this.resolveGlobal() !== null;
  }

  private resolveGlobal(): LobbyGlobal | null {
    if (this.injectedGlobal !== undefined) {
      return this.injectedGlobal;
    }
    if (typeof window !== 'undefined' && window.lobby) {
      return window.lobby;
    }
    return null;
  }

  private ensureClient(): LobbyClientLike {
    if (this.client) return this.client;
    const globalLobby = this.resolveGlobal();
    if (!globalLobby) {
      throw new Error(
        `Lobby SDK unavailable (offline or failed to load from ${this.serverUrl}/lobby.min.js)`
      );
    }
    this.client = new globalLobby.LobbyClient({
      serverUrl: this.serverUrl,
      persistSession: true,
    });
    return this.client;
  }

  get session(): AuthTokenResponse | null {
    return this.client?.session ?? null;
  }

  get room(): LobbyRoomLike | null {
    return this.activeRoom;
  }

  async initSession(): Promise<AuthTokenResponse | null> {
    if (!this.isSdkAvailable()) return null;
    const client = this.ensureClient();
    try {
      const fromCallback = await client.handleRedirectCallback();
      if (fromCallback) return fromCallback;
      return await client.restoreSession();
    } catch {
      return null;
    }
  }

  async signIn(preferPopup = false): Promise<AuthTokenResponse | null> {
    const client = this.ensureClient();
    if (preferPopup && typeof client.authenticateWithPopup === 'function') {
      return client.authenticateWithPopup({ scopes: REQUIRED_SCOPES });
    }
    await client.startRedirectAuth({ scopes: REQUIRED_SCOPES });
    return client.session;
  }

  async logout(): Promise<void> {
    if (this.activeRoom) {
      await this.leaveRoom();
    }
    if (!this.client) return;
    await this.client.logout();
  }

  async listRooms(): Promise<RoomSummary[]> {
    const client = this.ensureClient();
    return client.listRooms();
  }

  async createAndJoinRoom(options: CreateRoomOptions): Promise<LobbyRoomLike> {
    const client = this.ensureClient();
    if (this.activeRoom) {
      await this.leaveRoom();
    }
    const created = await client.createRoom({
      name: options.name.trim() || 'PuttPutt Clubhouse',
      visibility: options.visibility,
      persistenceMode: options.persistenceMode ?? 'p2p_only',
      description: options.description ?? 'Clubhouse • Practice Green',
    });
    const joined = await client.joinRoom({ roomId: created.id });
    this.activeRoom = joined;
    return joined;
  }

  async joinRoom(target: {
    roomId?: number;
    code?: string;
  }): Promise<LobbyRoomLike> {
    const client = this.ensureClient();
    if (this.activeRoom) {
      await this.leaveRoom();
    }
    const joined = await client.joinRoom(target);
    this.activeRoom = joined;
    return joined;
  }

  async leaveRoom(): Promise<void> {
    const room = this.activeRoom;
    this.activeRoom = null;
    if (room) {
      try {
        await room.leave();
      } catch {
        // Ignore leave errors during disconnect cleanup
      }
    }
  }
}
