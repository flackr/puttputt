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
      ridingOwnerId?: string | null;
      ridingLocalPos?: [number, number, number];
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
      watchingReplayId?: string | null;
    }
  >;
  puttEvents: Record<
    string, // clientId (owner-written list of all putts by that player on the current hole)
    Array<{
      strokeId: string;
      seq: number;
      clientId: string;
      holeIndex: number;
      matchId?: string;
      kind: 'putt' | 'drop' | 'reset';
      hitTimeMs: number;          // Exact room.now() timestamp when strike occurred
      obstacleTimeSec: number;    // Exact moving-obstacle clock (sec) at strike
      position: [number, number, number];
      velocity: [number, number, number];
      lastSafePosition: [number, number, number];
      impactSpeed: number;
      sweetSpot: number;
      strokeCount: number;
      otherBalls?: Array<{
        clientId: string;
        position: [number, number, number];
        sunk: boolean;
        ridingOwnerId?: string | null;
        ridingLocalPos?: [number, number, number];
      }>;
    }>
  >;

  // --- TRANSIENT TIER (unreliable WebRTC channel, ~20 Hz, never persisted) ---
  poses: Record<
    string, // clientId
    {
      t: number;                   // Sender timestamp (room.now())
      headPos: [number, number, number];
      headQuat: [number, number, number, number];
      putterPos?: [number, number, number];
      putterQuat?: [number, number, number, number];
      puttingActive: boolean;
      activeAtMs?: number;
    }
  >;
}
```

### Why This Mapping Works Cleanly
- **Scores, turns, rules, custom course payloads, and hole/match resets** live in `ordered` so every peer agrees on exact turn order, hole transitions, and final scores with zero scorecard blips, with automatic broadcaster failover if the host disconnects (`room.onBroadcasterChange`).
- **`committedBalls`** uses `eventual` for owner-only lies (Simultaneous mode, Clubhouse, and Turn-Based with `ballCollisions: false`) to avoid unnecessary broadcaster round-trips, and `ordered` for Turn-Based + `ballCollisions: true` (where `disturbedBalls` must stay causally ordered with `activeTurnClientId`) as well as host hole/match tee resets.
- **Player roster/customization and deterministic `puttEvents`** live in `eventual` (owner-keyed per `clientId`) for direct low-latency P2P propagation without broadcaster round-trips — especially important in Simultaneous + Ball Collisions mode to minimize rollback jumps (`puttEvents` are ordered deterministically by `obstacleTimeSec` and guarded by `matchId` + `holeIndex`).
- **Avatar poses** stream over `transient` (`maxRetransmits: 0`) at 20 Hz with client-side interpolation—zero head-of-line blocking and minimal bandwidth. Rolling balls are NOT streamed over the network; every peer simulates every putt locally at 240 Hz from a single `PuttEvent`!

---

## 4. Deterministic Local Putt Simulation & Collision Rules

Instead of streaming 25 Hz ball positions or sound events over the network, the striking player appends a deterministic `PuttEvent` to their per-hole list (`state.eventual.puttEvents[clientId]`) containing the exact `hitTimeMs`, `obstacleTimeSec`, post-impact ball `position`/`velocity`/`lastSafePosition`, and (in Turn-Based + Collisions mode) a snapshot of `otherBalls`. Every peer simulates the putts locally at 240 Hz (`MultiplayerPuttSimulator`), keeps pinned checkpoints at hole start (`tick = 0`) and immediately before every putt (skipping idle spans on rollback), and generates all putt, bounce, rim rattle, cup drop, splash, and ball-hit SFX locally for buttery-smooth 60–90+ fps visuals and audio!

### Mode A: Turn-Based Mode (Optional `ballCollisions: true | false`)
- **Shooter (Zero Input Lag):** Immediately simulates their own putt locally in real time, advancing moving obstacles by exact `1/240 s` substeps from `obstacleTimeSec`.
- **Spectators (Exact Rollback + Smooth Catch-Up):** When a remote peer receives the shooter's `PuttEvent` slightly delayed by network latency, `MultiplayerPuttSimulator` rolls the rendered moving obstacles back to `event.obstacleTimeSec` so windmills, sliding gates, and pendulums match the exact positions seen by the shooter! All balls (including bumped balls when `ballCollisions: true`) simulate locally at 240 Hz with local SFX. Once the shot settles, the visual obstacle clock smoothly catches back up to live `room.now()` time (`catch_up` → `live`).
- When all balls in the shot come to rest or drop in the cup, the shooter commits authoritative resting positions (`committedBalls`, including any `disturbedBalls`), updates `scores`, and advances `activeTurnClientId` to the unfinished player furthest from the cup (honor order).

### Mode B: Simultaneous Mode (and Clubhouse Practice Green — `ballCollisions` Always `false`)
- Because multiple players can putt concurrently at different `hitTimeMs` values, the rendered moving obstacles cannot roll back without being inconsistent for other active putts—and therefore **ball-to-ball collisions are disallowed in Simultaneous mode** (enforced in `RoomStateSync`, `PhysicsWorld`, 2D UI, and 3D VR Board).
- Each remote peer's putt runs in an isolated per-peer `PhysicsWorld` (reusing the hole's read-only static `TriangleBVH` and a shared headless `MovingObstaclePhysics` sampler) stepped at `1/240 s` starting from that putt's exact `event.obstacleTimeSec`, while the rendered moving obstacles stay smoothly locked to live time for the local player.
- When each player's own ball settles or sinks, they commit their own `committedBalls` & `scores` entry.

### Deterministic Moving Obstacles
- All animated obstacles (windmills, sliding gates, pendulums) compute their transform and collider triangles purely as a deterministic function of `elapsedSec = (roomNowMs - match.startTimeMs) * 0.001` via headless `MovingObstaclePhysics`.
- No per-frame obstacle network traffic is needed, and advancing `elapsedSec` per `1/240 s` physics substep makes trajectories bit-for-bit identical across 60 Hz desktop and 90 Hz VR headsets!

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
