# Multiplayer & Spatial Voice Design (Lobby Integration)

PuttPutt uses [Lobby](https://lobby.serializer.ca/) (`lobby.min.js`) for authentication, room discovery, WebRTC state synchronization, and 3D spatial voice chat.

Reference docs:
- [Lobby Game Author Guide](https://github.com/flackr/lobby/blob/main/docs/GAME_AUTHOR_GUIDE.md)
- [Lobby Shared Data Structures](https://github.com/flackr/lobby/blob/main/docs/DATA_STRUCTURES.md)

---

## 1. Offline-First & Authentication Flow

Players must be able to open PuttPutt, practice in the 3D Clubhouse, play Solo courses, and build courses in the Course Designer **without signing in or having internet access**.

When online and entering the Multiplayer panel:
1. Initialize `LobbyClient`:
   ```ts
   const client = new lobby.LobbyClient({
     serverUrl: 'https://lobby.serializer.ca',
     persistSession: true,
   });
   ```
2. On startup (non-blocking), check:
   ```ts
   const auth =
     (await client.handleRedirectCallback()) || (await client.restoreSession());
   ```
3. On **"Sign In"** click, trigger OAuth PKCE redirect (or popup fallback if inside a running WebXR session where page reload would drop VR):
   ```ts
   await client.startRedirectAuth({
     scopes: ['profile', 'rooms', 'friends:read'],
   });
   ```
4. Support deep-linked room invites via `?room=CODE` URL query parameter (auto-prompt sign-in if unauthenticated, then auto-join once authenticated).

---

## 2. Room Creation & Discovery

- **Visibility:** `'public' | 'friends' | 'private'` (shareable room code generated automatically by Lobby).
- **Persistence Mode:** Use `'p2p_only'` (ephemeral WebRTC rooms; when the Lobby server's approval level allows `'relayed'`, WebSocket relay fallback activates automatically if direct NAT traversal fails). Use `'persisted'` only if async resume-later rooms are desired.
- **Room Description Metadata:** Sync a compact summary string to `room.description` (e.g., `"Clubhouse • 9 Holes • Simultaneous"`) so the room browser shows live match context.

---

## 3. Shared State Schema (`room.state`)

We leverage Lobby's three consistency tiers strictly by durability and latency requirements:

```ts
export interface SharedRoomState {
  // --- ORDERED TIER (broadcaster-sequenced, strict global order) ---
  config: {
    mode: 'turn_based' | 'simultaneous';
    ballCollisions: boolean;
    maxStrokesOverPar: number;     // Default 5 (e.g. par 3 -> max 8)
    spatialVoiceMode: 'spatial' | 'global'; // Spatial by default; optional global radio
    hostClientId: string;
  };
  course: {
    source: 'builtin' | 'custom';
    courseId: string;
    courseName: string;
    courseHash: string;
    holeCount: number;
    customPayload?: CourseDefinition; // Synced directly for custom courses
  } | null;
  match: {
    phase: 'clubhouse' | 'playing' | 'hole_summary' | 'course_complete';
    matchId: string;
    startTimeMs: number;           // Anchored to room.now() for deterministic moving obstacles
    holeIndex: number;             // 0-based active hole
    turnOrder: string[];           // Ordered list of clientIds (for turn_based)
    activeTurnClientId: string | null;
    holeStartedAtMs: number;
  };
  scores: Record<
    string, // clientId
    {
      strokesByHole: Record<number, number>; // holeIndex -> stroke count
      sunkByHole: Record<number, boolean>;
    }
  >;
  committedBalls: Record<
    string, // clientId
    {
      holeIndex: number;
      position: [number, number, number];
      atRest: boolean;
      sunk: boolean;
      strokeCount: number;
      lastStrokeId: string | null;
    }
  >;
  designer: {
    active: boolean;               // Collaborative Course Designer session active in room
    course: CourseDefinition;      // Live shared course draft
    activeHoleIndex: number;       // Currently edited hole index
    revision: number;              // Monotonic edit counter
    lastEditorClientId: string;
    lastEditorAlias: string;
    updatedAt: number;
  } | null;

  // --- EVENTUAL TIER (reliable P2P broadcast, CRDT/LWW) ---
  players: Record<
    string, // clientId
    {
      userId: number;
      alias: string;
      ballColor: string;
      avatarColor: string;
      handedness: 'right' | 'left';
      platform: 'vr' | 'desktop' | 'mobile';
      ready: boolean;
      voiceJoined: boolean;
    }
  >;

  // --- TRANSIENT TIER (unreliable WebRTC channel, ~20-30 Hz, never persisted) ---
  poses: Record<
    string, // clientId
    {
      t: number;                   // Sender timestamp (room.now())
      headPos: [number, number, number];
      headQuat: [number, number, number, number];
      putterPos?: [number, number, number];
      putterQuat?: [number, number, number, number];
      puttingActive: boolean;
    }
  >;
  liveBalls: Record<
    string, // clientId
    {
      t: number;
      holeIndex: number;
      pos: [number, number, number];
      vel: [number, number, number];
      moving: boolean;
    }
  >;
}
```

### Why This Mapping Works Cleanly
- **Scores, turns, rules, and custom course payloads** live in `ordered` so every peer agrees on exact turn order, hole transitions, and final scores, with automatic broadcaster failover if the host disconnects (`room.onBroadcasterChange`).
- **Player roster & customization** live in `eventual` (using `.at(clientId).patch(...)` so players never clobber each other's profiles).
- **Avatar poses & rolling balls** stream over `transient` (`maxRetransmits: 0`) at 20–30 Hz with client-side dead-reckoning / interpolation—zero head-of-line blocking and minimal bandwidth.

---

## 4. Ball Synchronization & Collision Authority

### Mode A: `ballCollisions: false` (Default in Simultaneous, Optional in Turn-Based)
- **Local Authority (Zero Input Lag):** Each player simulates their own ball locally with deterministic physics immediately on putter strike.
- While the ball is moving, the player streams `state.transient.liveBalls.at(myClientId)` at ~25 Hz (plus immediate send on strike and bumper bounce).
- Remote peers render remote balls smoothly using a small interpolation buffer (~60 ms) blended with local physics extrapolation.
- When the ball comes to rest or drops in the cup, the player commits the authoritative resting position & stroke increment via `state.ordered.transaction(...)` updating both `committedBalls` and `scores`.
- In **Turn-Based** mode, once the active player's ball settles, the broadcaster (or active player via `ordered` transaction with `{ ifUnmodified: true }`) advances `activeTurnClientId` to the player furthest from the cup who has not yet sunk (classic mini-golf honor order!).

### Mode B: `ballCollisions: true`
- **In Turn-Based Mode:** Only one player strikes at a time, so the striking player's local deterministic physics simulates both their ball and any resting balls it collides with! While moving, it streams `liveBalls` for every disturbed ball; once all balls come to rest, it commits all updated resting positions in one atomic `state.ordered.transaction(...)`.
- **In Simultaneous + Collisions Mode:** The current Lobby broadcaster runs the authoritative multi-ball collision step whenever two live balls approach within `0.5 m` (or handles collision impulses authoritatively and publishes updated ball trajectories), while clients predict locally and smoothly reconcile over ~80 ms.

### Deterministic Moving Obstacles
- All animated obstacles (windmills, sliding gates, pendulums) compute their transform purely as a deterministic function of `room.now() - match.startTimeMs`.
- No per-frame obstacle network traffic is needed, and every player sees the windmill blades in the exact same orientation!

---

## 5. 3D Spatial Voice Chat (`room.voice`)

Spatial voice runs in both the **3D Clubhouse Main Menu** and on **every course hole**, making players feel like they are physically standing together on the green.

### Connection & Controls
- **Opt-In Mic:** Clicking "Join Voice" (in HUD or Clubhouse Board) calls:
  ```ts
  await room.voice.connect({
    mode: 'voice-activity', // User can switch to 'push-to-talk' or 'open'
    vadThreshold: 0.02,
    vadHoldMs: 300,
  });
  ```
- **Listen-Only Fallback:** If the player declines mic access or has no microphone, automatically offer/connect with `{ receiveOnly: true }` so they can still hear friends spatially.
- **Per-Peer Controls:** Reuse the proven UX from [voice](https://github.com/flackr/voice)—mute individual players, adjust per-peer volume (`0%–200%`), toggle local mic mute, and show live speaking halos above player avatars using `room.voice.on('participants', ...)`.

### Spatial Audio Configuration & Per-Frame Updates
```ts
room.voice.setSpatialConfig({
  distanceModel: 'inverse',
  refDistance: 2.0,    // Full volume within 2 meters (standing beside each other on a green)
  maxDistance: 45.0,   // Audible across most of a hole with natural distance attenuation
  rolloffFactor: 0.85,
});
```
Every render frame (throttled to ~30 Hz for audio-node updates):
1. **Local Listener:** Read the active camera (or WebXR viewer pose) world position `(x, y, z)`, forward vector `(forwardX, forwardY, forwardZ)`, and up vector `(upX, upY, upZ)`, and pass them to `room.voice.setListenerPosition(...)`.
2. **Remote Peers:** For each peer in `room.voice`, read their interpolated 3D avatar head position (from `state.transient.poses` or their ball/tee fallback position if pose hasn't arrived yet) and call `room.voice.setPeerPosition(peerClientId, { x, y, z })`.
3. **Optional "Course Radio" Mode:** When a room enables `spatialVoiceMode: 'global'` (or when players are spread very far apart in Simultaneous mode on a huge hole), flatten attenuation (`rolloffFactor: 0`) while optionally keeping subtle directional stereo panning so conversation never cuts out unexpectedly.

---

## 6. Automated Headless Multiplayer Testing

Because Lobby's `LobbyClient` accepts injected transports/clocks and our `state-sync.ts` / `match-controller.ts` operate on typed state interfaces (mirroring [`lobby-types.ts`](https://github.com/flackr/voice/blob/main/src/lobby-types.ts)), we can write deterministic Jest tests in `test/multiplayer/` verifying:
- Turn-based honor order (furthest-from-cup goes next) & hole completion transitions.
- Simultaneous scoring convergence & stroke-cap handling.
- Custom course payload serialization, hash caching, and remote compilation.
- Spatial voice listener/peer coordinate forwarding from 3D avatar transforms.
