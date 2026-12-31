import { describe, expect, it, jest } from '@jest/globals';
import {
  computeCourseHash,
  createNewCustomCourse,
} from '../../src/course/storage.ts';
import {
  LobbyAdapter,
  parseRoomCodeFromSearch,
} from '../../src/multiplayer/lobby-client.ts';
import {
  isExpectedLobbyWriteError,
  type ListenerPositionInput,
  type LobbyRoomLike,
  type PeerPositionInput,
  type RoomConnectionEvent,
  type RoomConnectionStatus,
  type RoomSharedStateLike,
  type SpatialAudioConfig,
  type StateChangeDescriptor,
  type StateNodeLike,
  type VoiceChatLike,
  type VoicePeerState,
} from '../../src/multiplayer/lobby-types.ts';
import { SpatialVoiceController } from '../../src/multiplayer/spatial-voice.ts';
import {
  resolveNextHostClientId,
  RoomStateSync,
} from '../../src/multiplayer/state-sync.ts';
import { BALL_RADIUS } from '../../src/physics/constants.ts';

function createMockSharedState(): RoomSharedStateLike {
  const data: Record<string, unknown> = {};
  const listeners = new Map<
    string,
    Set<(node: StateNodeLike, change: StateChangeDescriptor) => void>
  >();

  const getAtPath = (path: string[]): unknown => {
    let cur: unknown = data;
    for (const key of path) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[key];
    }
    return cur;
  };

  const setAtPath = (path: string[], value: unknown): void => {
    if (path.length === 0) return;
    let cur: Record<string, unknown> = data;
    for (let i = 0; i < path.length - 1; i++) {
      const key = path[i];
      if (!cur[key] || typeof cur[key] !== 'object') {
        cur[key] = {};
      }
      cur = cur[key] as Record<string, unknown>;
    }
    if (value === undefined) {
      delete cur[path[path.length - 1]];
    } else {
      cur[path[path.length - 1]] = value;
    }
  };

  const notifyPath = (
    path: string[],
    op: string,
    consistency: 'ordered' | 'eventual' | 'transient'
  ): void => {
    for (let len = 0; len <= path.length; len++) {
      const prefix = path.slice(0, len).join('.');
      const set = listeners.get(prefix);
      if (!set) continue;
      const node = makeNode(path.slice(0, len), consistency);
      const change: StateChangeDescriptor = {
        op,
        path,
        relativePath: path.slice(len),
        consistency,
      };
      for (const fn of set) {
        fn(node, change);
      }
    }
  };

  const makeNode = (
    path: string[],
    consistency: 'ordered' | 'eventual' | 'transient' = 'eventual'
  ): StateNodeLike => {
    const node: StateNodeLike = {
      get: () => getAtPath(path),
      set: (value: unknown) => {
        setAtPath(path, value);
        notifyPath(path, 'set', consistency);
        return Promise.resolve();
      },
      patch: (partial: Record<string, unknown>) => {
        const cur = getAtPath(path);
        const base =
          cur && typeof cur === 'object'
            ? { ...(cur as Record<string, unknown>) }
            : {};
        setAtPath(path, { ...base, ...partial });
        notifyPath(path, 'patch', consistency);
        return Promise.resolve();
      },
      delete: () => {
        setAtPath(path, undefined);
        notifyPath(path, 'delete', consistency);
        return Promise.resolve();
      },
      at: <V = unknown>(key: string) =>
        makeNode([...path, key], consistency) as StateNodeLike<V>,
      on: (listener) => {
        const key = path.join('.');
        let set = listeners.get(key);
        if (!set) {
          set = new Set();
          listeners.set(key, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
    };
    return node;
  };

  const root = makeNode([], 'eventual') as RoomSharedStateLike;
  Object.defineProperties(root, {
    ready: { value: Promise.resolve() },
    ordered: { value: makeNode([], 'ordered') },
    eventual: { value: makeNode([], 'eventual') },
    transient: { value: makeNode([], 'transient') },
  });
  return root;
}

function createMockVoice(options: { failMic?: boolean } = {}) {
  let connected = false;
  let muted = false;
  let mode: 'open' | 'push-to-talk' | 'voice-activity' = 'voice-activity';
  let masterVolume = 1.0;
  let lastSpatialConfig: SpatialAudioConfig | null = null;
  let lastListenerPos: ListenerPositionInput | null = null;
  const peerPositions = new Map<string, PeerPositionInput>();
  const stateListeners = new Set<() => void>();
  const participantsListeners = new Set<(p: VoicePeerState[]) => void>();

  const voice: VoiceChatLike = {
    get connected() {
      return connected;
    },
    get mode() {
      return mode;
    },
    get muted() {
      return muted;
    },
    get isSpeaking() {
      return false;
    },
    get pushToTalkActive() {
      return false;
    },
    get inputLevel() {
      return 0;
    },
    get masterVolume() {
      return masterVolume;
    },
    connect: jest.fn(async (opts) => {
      if (options.failMic && !opts?.receiveOnly) {
        throw new Error('Permission denied');
      }
      connected = true;
      mode = opts?.mode ?? 'voice-activity';
      masterVolume = opts?.masterVolume ?? 1.0;
      for (const fn of stateListeners) fn();
    }),
    disconnect: jest.fn(() => {
      connected = false;
      for (const fn of stateListeners) fn();
    }),
    setMuted: jest.fn((m) => {
      muted = m;
    }),
    setMode: jest.fn((m) => {
      mode = m;
    }),
    setPushToTalkActive: jest.fn(),
    setMasterVolume: jest.fn((v) => {
      masterVolume = v;
    }),
    setPeerAudio: jest.fn(),
    setSpatialConfig: jest.fn((cfg) => {
      lastSpatialConfig = cfg;
    }),
    setListenerPosition: jest.fn((pos) => {
      lastListenerPos = pos;
    }),
    setPeerPosition: jest.fn((clientId, pos) => {
      peerPositions.set(clientId, pos);
    }),
    getParticipants: () => [],
    on: ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'statechange') {
        stateListeners.add(listener as () => void);
        return () => stateListeners.delete(listener as () => void);
      }
      if (event === 'participants') {
        participantsListeners.add(listener as (p: VoicePeerState[]) => void);
        return () =>
          participantsListeners.delete(
            listener as (p: VoicePeerState[]) => void
          );
      }
      return () => {};
    }) as VoiceChatLike['on'],
  };

  return {
    voice,
    getLastSpatialConfig: () => lastSpatialConfig,
    getLastListenerPos: () => lastListenerPos,
    getPeerPositions: () => peerPositions,
    emitParticipants: (peers: VoicePeerState[]) => {
      for (const fn of participantsListeners) fn(peers);
    },
  };
}

function createMockRoom(failMic = false): {
  room: LobbyRoomLike;
  mockVoice: ReturnType<typeof createMockVoice>;
} {
  const state = createMockSharedState();
  const mockVoice = createMockVoice({ failMic });
  const room: LobbyRoomLike = {
    room: {
      id: 42,
      code: 'PUTT99',
      creator_user_id: 1,
      url: 'https://example.com',
      base_url: 'https://example.com',
      name: 'Test Clubhouse',
      description: null,
      visibility: 'public',
      persistence_mode: 'p2p_only',
      broadcaster_epoch: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      closed_at: null,
    },
    clientId: 'client-alice',
    userId: 1,
    isBroadcaster: true,
    epoch: 1,
    connectionStatus: 'connected',
    voice: mockVoice.voice,
    state,
    defineState: (defaults) => {
      for (const [k, v] of Object.entries(defaults)) {
        void state.at(k).set(v);
      }
      return state;
    },
    now: () => 10000,
    leave: async () => {},
  };
  return { room, mockVoice };
}

describe('Lobby client, room state sync & 3D spatial voice', () => {
  it('parses ?room=CODE invite links cleanly', () => {
    expect(parseRoomCodeFromSearch('?room=abc123')).toBe('ABC123');
    expect(parseRoomCodeFromSearch('?foo=bar')).toBeNull();
    expect(parseRoomCodeFromSearch('')).toBeNull();
  });

  it('degrades gracefully when Lobby SDK is offline/absent', async () => {
    const adapter = new LobbyAdapter({ lobbyGlobal: null });
    expect(adapter.isSdkAvailable()).toBe(false);
    expect(await adapter.initSession()).toBeNull();
  });

  it('syncs room config (ordered), player profiles (eventual), and throttled poses (transient)', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'vr',
      ready: true,
      voiceJoined: false,
    });

    await sync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    await sync.setMatchPhase('playing', 0);

    // Pose streaming should throttle calls closer than 50ms
    const sent1 = sync.publishPose([1, 1.6, 2], [0, 0, 0, 1], 100);
    const sent2 = sync.publishPose([1.1, 1.6, 2], [0, 0, 0, 1], 120);
    const sent3 = sync.publishPose([1.2, 1.6, 2], [0, 0, 0, 1], 160);
    expect(sent1).toBe(true);
    expect(sent2).toBe(false);
    expect(sent3).toBe(true);

    const snap = sync.getSnapshot();
    expect(snap.config.mode).toBe('turn_based');
    expect(snap.config.ballCollisions).toBe(true);
    expect(snap.match.phase).toBe('playing');
    expect(snap.match.activeTurnClientId).toBe('client-alice');
    expect(snap.players['client-alice'].alias).toBe('Alice');
    expect(snap.poses['client-alice'].headPos).toEqual([1.2, 1.6, 2]);

    // Partial player patches (e.g. voiceJoined arriving before full profile) must
    // still produce complete safe defaults and poses must not spam UI subscribers
    let uiNotifyCount = 0;
    const unsub = sync.subscribe(() => {
      uiNotifyCount++;
    });
    const countBeforePose = uiNotifyCount;
    sync.publishPose([1.3, 1.6, 2], [0, 0, 0, 1], 300);
    expect(uiNotifyCount).toBe(countBeforePose);

    await room.state.eventual.at('players').at('client-bob').set({
      voiceJoined: true,
    });
    const bob = sync.getSnapshot().players['client-bob'];
    expect(bob.alias).toBe('Player');
    expect(bob.avatarColor).toBe('#38bdf8');
    expect(bob.platform).toBe('desktop');
    expect(bob.voiceJoined).toBe(true);

    unsub();
    sync.dispose();
  });

  it('forwards 3D spatial listener & peer positions and falls back to receiveOnly if mic fails', async () => {
    const { room, mockVoice } = createMockRoom(true);
    const spatial = new SpatialVoiceController(room, 'spatial');

    await spatial.connect();
    expect(spatial.getSnapshot().connected).toBe(true);
    expect(spatial.getSnapshot().receiveOnly).toBe(true);
    const spatialCfg = mockVoice.getLastSpatialConfig();
    expect(spatialCfg?.enabled).toBe(true);
    expect(spatialCfg?.rolloffFactor).toBeCloseTo(0.75);
    expect(spatialCfg?.maxDistance).toBe(Number.POSITIVE_INFINITY);
    expect(spatialCfg?.minGain).toBeCloseTo(0.3);

    const updated = spatial.updateSpatialPositions(
      100,
      [0, 1.6, 4],
      [0, 0, -1],
      [0, 1, 0],
      { 'client-bob': [3.5, 1.5, -2.0] }
    );
    expect(updated).toBe(true);
    expect(mockVoice.getLastListenerPos()).toEqual({
      x: 0,
      y: 1.6,
      z: 4,
      forwardX: 0,
      forwardY: 0,
      forwardZ: -1,
      upX: 0,
      upY: 1,
      upZ: 0,
    });
    expect(mockVoice.getPeerPositions().get('client-bob')).toEqual({
      x: 3.5,
      y: 1.5,
      z: -2.0,
    });

    // Distant peer (30m away along +X) is clamped to 10m along the exact direction
    // vector while maxDistance is Infinity + minGain=0.3 so floating-point
    // rounding at 10m can never hit a hard silence cutoff!
    const updatedFar = spatial.updateSpatialPositions(
      200,
      [0, 1.6, 4],
      [0, 0, -1],
      [0, 1, 0],
      { 'client-far': [30, 1.6, 4] }
    );
    expect(updatedFar).toBe(true);
    const farPos = mockVoice.getPeerPositions().get('client-far')!;
    expect(farPos.x).toBeCloseTo(10.0, 3);
    expect(farPos.y).toBeCloseTo(1.6, 3);
    expect(farPos.z).toBeCloseTo(4.0, 3);

    // Switching to global course radio disables spatial attenuation completely
    spatial.setSpatialMode('global');
    const globalCfg = mockVoice.getLastSpatialConfig();
    expect(globalCfg?.enabled).toBe(false);
    expect(globalCfg?.rolloffFactor).toBe(0);
    expect(globalCfg?.maxDistance).toBe(Number.POSITIVE_INFINITY);
    expect(globalCfg?.minGain).toBe(1.0);

    spatial.dispose();
  });

  it('publishes deterministic puttEvents on eventual tier without spamming UI and commits scores & turns', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await room.state.eventual.at('players').at('client-bob').set({
      clientId: 'client-bob',
      userId: 2,
      alias: 'Bob',
      ballColor: '#f59e0b',
      avatarColor: '#f59e0b',
      handedness: 'right',
      platform: 'vr',
      ready: true,
      voiceJoined: false,
    });

    await sync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    await sync.setMatchPhase('playing', 0, {
      resetScores: true,
      teePosition: [0, 0, 3],
    });

    const puttWriteTiers: Array<string | undefined> = [];
    const unsubTier = room.state.at('puttEvents').on((_node, change) => {
      puttWriteTiers.push(change.consistency);
    });

    let uiNotifies = 0;
    const unsub = sync.subscribe(() => {
      uiNotifies++;
    });
    let puttEventCalls = 0;
    const unsubPutts = sync.onPuttEvents(() => {
      puttEventCalls++;
    });
    const beforePutt = uiNotifies;

    // Emitting a deterministic puttEvent writes to eventual tier and notifies putt listeners
    // directly without triggering DOM UI re-renders!
    const emitted = sync.publishPuttEvent({
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 12345,
      obstacleTimeSec: 2.345,
      position: [0, 0.022, 3],
      velocity: [0, 0, -2.5],
      lastSafePosition: [0, 0.022, 3],
      impactSpeed: 2.1,
      sweetSpot: 0.96,
      strokeCount: 1,
      otherBalls: [
        { clientId: 'client-bob', position: [0.2, 0.022, 1.5], sunk: false },
      ],
    });
    expect(puttWriteTiers).toEqual(['eventual']);
    expect(uiNotifies).toBe(beforePutt);
    expect(puttEventCalls).toBe(1);
    const storedList = sync.getPuttEvents()['client-alice'];
    expect(Array.isArray(storedList)).toBe(true);
    expect(storedList.length).toBe(1);
    const stored = storedList[0];
    expect(stored.strokeId).toBe(emitted.strokeId);
    expect(stored.matchId).toBe(sync.getSnapshot().match.matchId);
    expect(stored.hitTimeMs).toBe(12345);
    expect(stored.obstacleTimeSec).toBeCloseTo(2.345, 5);
    expect(stored.velocity).toEqual([0, 0, -2.5]);
    expect(stored.otherBalls?.[0].clientId).toBe('client-bob');

    // A second putt on the same hole appends to the player's per-hole list rather than overwriting stroke 1
    const emitted2 = sync.publishPuttEvent({
      holeIndex: 0,
      kind: 'putt',
      hitTimeMs: 14500,
      obstacleTimeSec: 4.5,
      position: [0, 0.022, 0.5],
      velocity: [0, 0, -1.2],
      lastSafePosition: [0, 0.022, 0.5],
      impactSpeed: 1.2,
      sweetSpot: 0.98,
      strokeCount: 2,
    });
    const storedAfter2 = sync.getPuttEvents()['client-alice'];
    expect(storedAfter2.map((e) => e.strokeId)).toEqual([
      emitted.strokeId,
      emitted2.strokeId,
    ]);

    // Emitting a putt on the next hole starts a fresh per-hole list for that player
    const emittedNextHole = sync.publishPuttEvent({
      holeIndex: 1,
      kind: 'putt',
      hitTimeMs: 25000,
      obstacleTimeSec: 1.0,
      position: [0, 0.022, 2.0],
      velocity: [0, 0, -2.0],
      lastSafePosition: [0, 0.022, 2.0],
      impactSpeed: 2.0,
      sweetSpot: 1,
      strokeCount: 1,
    });
    const storedNextHole = sync.getPuttEvents()['client-alice'];
    expect(storedNextHole.map((e) => e.strokeId)).toEqual([
      emittedNextHole.strokeId,
    ]);

    // Stale eventual puttEvents from a previous matchId are ignored cleanly (both array and legacy object shapes)
    await room.state.eventual.at('puttEvents').at('client-bob').set([
      {
        ...stored,
        strokeId: 'stale-bob-stroke',
        clientId: 'client-bob',
        matchId: 'old-match-id',
      },
    ]);
    expect(sync.getPuttEvents()['client-bob']).toBeUndefined();
    unsubTier();

    const ballTiers: Array<string | undefined> = [];
    const scoreTiers: Array<string | undefined> = [];
    const unsubBallTier = room.state
      .at('committedBalls')
      .on((_node, change) => ballTiers.push(change.consistency));
    const unsubScoreTier = room.state
      .at('scores')
      .on((_node, change) => scoreTiers.push(change.consistency));

    // Turn-Based + Collisions: both committedBalls (including disturbedBalls) and scores stay ordered
    await sync.commitBallAndScore({
      holeIndex: 0,
      position: [0.2, 0.02, -1.5],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      strokeId: emitted.strokeId,
      recordScore: true,
      nextTurnClientId: 'client-bob',
      disturbedBalls: [
        { clientId: 'client-bob', position: [0.4, 0.02, 1.0], sunk: false },
      ],
    });
    expect(ballTiers).toEqual(['ordered', 'ordered']);
    expect(scoreTiers).toEqual(['ordered']);

    // Turn-Based with collisions OFF: committedBalls uses eventual, scores stays ordered
    await sync.updateConfig({ mode: 'turn_based', ballCollisions: false });
    ballTiers.length = 0;
    scoreTiers.length = 0;
    await sync.commitBallAndScore({
      holeIndex: 0,
      position: [0.3, 0.02, -1.0],
      atRest: true,
      sunk: false,
      strokeCount: 3,
      recordScore: true,
      nextTurnClientId: 'client-bob',
    });
    expect(ballTiers).toEqual(['eventual']);
    expect(scoreTiers).toEqual(['ordered']);

    // Simultaneous mode (even with collisions ON): owner-only committedBalls uses eventual, scores stays ordered
    await sync.updateConfig({ mode: 'simultaneous', ballCollisions: true });
    ballTiers.length = 0;
    scoreTiers.length = 0;
    await sync.commitBallAndScore({
      holeIndex: 0,
      position: [0.2, 0.02, -1.5],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      strokeId: emitted.strokeId,
      recordScore: true,
    });
    expect(ballTiers).toEqual(['eventual']);
    expect(scoreTiers).toEqual(['ordered']);

    unsubBallTier();
    unsubScoreTier();

    const snap = sync.getSnapshot();
    expect(snap.committedBalls['client-alice'].sunk).toBe(true);
    expect(snap.committedBalls['client-alice'].lastStrokeId).toBe(emitted.strokeId);
    expect(snap.committedBalls['client-bob'].position).toEqual([0.4, 0.02, 1.0]);
    expect(snap.scores['client-alice'].strokesByHole[0]).toBe(2);
    expect(snap.scores['client-alice'].sunkByHole[0]).toBe(true);
    expect(snap.match.activeTurnClientId).toBe('client-bob');

    unsubPutts();
    unsub();
    sync.dispose();
  });

  it('syncs collaborative Course Designer drafts and launches custom courses over ordered state', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    const customCourse = createNewCustomCourse('Collab Course', 'Alice');
    await sync.publishDesignerDraft(customCourse, 0, 4, 'Alice');

    const snapDuringBuild = sync.getSnapshot();
    expect(snapDuringBuild.designer?.active).toBe(true);
    expect(snapDuringBuild.designer?.course.name).toBe('Collab Course');
    expect(snapDuringBuild.designer?.revision).toBe(4);
    expect(snapDuringBuild.designer?.lastEditorAlias).toBe('Alice');

    await sync.closeDesignerSession();
    expect(sync.getSnapshot().designer).toBeNull();

    // Launch custom course directly into room ordered state with full payload & deterministic hash
    const hash = computeCourseHash(customCourse);
    await sync.selectCourse({
      source: 'custom',
      courseId: customCourse.id,
      courseName: customCourse.name,
      courseHash: hash,
      holeCount: customCourse.holes.length,
      customPayload: customCourse,
    });
    const snapAfterSelect = sync.getSnapshot();
    expect(snapAfterSelect.course?.source).toBe('custom');
    expect(snapAfterSelect.course?.courseHash).toBe(hash);
    expect(snapAfterSelect.course?.customPayload?.name).toBe('Collab Course');

    sync.dispose();
  });

  it('suppresses spurious UI re-renders during high-frequency spatial voice participant updates', async () => {
    const { room, mockVoice } = createMockRoom();
    const voice = new SpatialVoiceController(room, 'spatial');
    await voice.connect();

    let uiRenderCount = 0;
    let speakingUpdates = 0;
    const unsubUi = voice.subscribe(() => {
      uiRenderCount++;
    });
    const unsubSpeak = voice.onSpeakingChange(() => {
      speakingUpdates++;
    });

    const basePeer: VoicePeerState = {
      clientId: 'client-bob',
      voiceJoined: true,
      sending: true,
      connected: true,
      connectionState: 'connected',
      speaking: false,
      remoteMuted: false,
      remoteMode: 'voice-activity',
      volume: 1,
      muted: false,
      pan: 0,
      distance: 4.0,
      attenuation: 0.8,
      effectiveGain: 0.8,
      effectivePan: 0,
    };

    // First participant join triggers 1 structural UI update
    const beforeJoin = uiRenderCount;
    mockVoice.emitParticipants([basePeer]);
    expect(uiRenderCount).toBe(beforeJoin + 1);

    // 25 spatial coordinate ticks changing distance/pan/attenuation/speaking must NOT trigger UI re-renders!
    const afterJoin = uiRenderCount;
    for (let i = 0; i < 25; i++) {
      mockVoice.emitParticipants([
        {
          ...basePeer,
          distance: 4.0 + i * 0.1,
          pan: Math.sin(i * 0.2),
          attenuation: 0.8 - i * 0.01,
          speaking: i % 2 === 1,
        },
      ]);
    }
    expect(uiRenderCount).toBe(afterJoin);
    expect(speakingUpdates).toBeGreaterThan(0);

    // Structural change (peer muted) DOES trigger a UI update
    mockVoice.emitParticipants([{ ...basePeer, muted: true }]);
    expect(uiRenderCount).toBe(afterJoin + 1);

    unsubUi();
    unsubSpeak();
    voice.dispose();
  });

  it('reclaims a refreshed player scorecard, resting ball lie, and turn order by Lobby userId', async () => {
    const { room } = createMockRoom();
    room.userId = 42;
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ef4444',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await sync.updateConfig({ mode: 'turn_based' });
    await sync.setMatchPhase('playing', 0);

    // Finish hole 0 in 2 strokes, advance to hole 1, take 1 stroke mid-hole
    await sync.commitBallAndScore({
      holeIndex: 0,
      position: [0, 0, -2.5],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      recordScore: true,
    });
    await sync.setMatchPhase('playing', 1);
    await sync.commitBallAndScore({
      holeIndex: 1,
      position: [1.25, 0.02, -0.8],
      atRest: true,
      sunk: false,
      strokeCount: 1,
      recordScore: true,
      nextTurnClientId: 'client-alice',
    });

    // Simulate Alice's browser refresh: old client-alice disconnects & rejoins as client-alice-rejoined (same userId = 42!)
    await room.state.eventual.at('players').at('client-alice').delete();
    const rejoinedRoom: LobbyRoomLike = {
      ...room,
      clientId: 'client-alice-rejoined',
      userId: 42,
      defineState: undefined,
    };
    const rejoinedSync = new RoomStateSync(rejoinedRoom);
    await rejoinedSync.waitUntilReady();

    const reclaimed = await rejoinedSync.reclaimRejoinedPlayer(42, 'Alice');
    expect(reclaimed).not.toBeNull();
    expect(reclaimed!.reclaimedFromClientId).toBe('client-alice');

    const snap = rejoinedSync.getSnapshot();
    expect(snap.scores['client-alice']).toBeUndefined();
    expect(snap.scores['client-alice-rejoined'].strokesByHole[0]).toBe(2);
    expect(snap.scores['client-alice-rejoined'].sunkByHole[0]).toBe(true);
    expect(snap.scores['client-alice-rejoined'].strokesByHole[1]).toBe(1);
    expect(snap.committedBalls['client-alice-rejoined'].position).toEqual([
      1.25, 0.02, -0.8,
    ]);
    expect(snap.committedBalls['client-alice-rejoined'].strokeCount).toBe(1);
    expect(snap.match.turnOrder).toContain('client-alice-rejoined');
    expect(snap.match.activeTurnClientId).toBe('client-alice-rejoined');

    rejoinedSync.dispose();
    sync.dispose();
  });

  it('supports ballCollisions in both turn_based and simultaneous modes', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    // Turning on collisions in Turn-Based succeeds
    await sync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    expect(sync.getSnapshot().config.ballCollisions).toBe(true);

    // Switching to Simultaneous preserves ballCollisions
    await sync.updateConfig({ mode: 'simultaneous' });
    expect(sync.getSnapshot().config.mode).toBe('simultaneous');
    expect(sync.getSnapshot().config.ballCollisions).toBe(true);

    // Explicitly toggling ballCollisions off & back on in Simultaneous works
    await sync.updateConfig({ mode: 'simultaneous', ballCollisions: false });
    expect(sync.getSnapshot().config.ballCollisions).toBe(false);
    await sync.updateConfig({ mode: 'simultaneous', ballCollisions: true });
    expect(sync.getSnapshot().config.ballCollisions).toBe(true);

    sync.dispose();
  });

  it('spawns initial hole committedBalls on top of the tee ground and gives next-hole honors to lowest previous score', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await room.state.eventual.at('players').at('client-bob').set({
      clientId: 'client-bob',
      userId: 2,
      alias: 'Bob',
      ballColor: '#f59e0b',
      avatarColor: '#f59e0b',
      handedness: 'right',
      platform: 'vr',
      ready: true,
      voiceJoined: false,
    });

    await sync.updateConfig({ mode: 'turn_based' });
    await sync.setMatchPhase('playing', 0, {
      resetScores: true,
      teePosition: [1.5, 0.4, 3.0],
    });

    // Initial committed ball Y must sit at teeY + BALL_RADIUS + 0.001 (never sunk halfway in ground!)
    const hole0Snap = sync.getSnapshot();
    expect(hole0Snap.committedBalls['client-alice'].position[1]).toBeCloseTo(
      0.4 + BALL_RADIUS + 0.001,
      5
    );
    expect(hole0Snap.committedBalls['client-bob'].position[1]).toBeCloseTo(
      0.4 + BALL_RADIUS + 0.001,
      5
    );
    expect(hole0Snap.match.activeTurnClientId).toBe('client-alice');

    // Hole 0 finishes: Alice takes 4 strokes, Bob takes 2 strokes!
    await sync.commitBallAndScore({
      clientId: 'client-alice',
      holeIndex: 0,
      position: [0, 0, -2],
      atRest: true,
      sunk: true,
      strokeCount: 4,
      recordScore: true,
    });
    await sync.commitBallAndScore({
      clientId: 'client-bob',
      holeIndex: 0,
      position: [0, 0, -2],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      recordScore: true,
    });

    // Hole 1 begins -> Bob (best score on Hole 0) MUST go first!
    await sync.setMatchPhase('playing', 1, {
      teePosition: [0, 0.25, 4.0],
    });
    const hole1Snap = sync.getSnapshot();
    expect(hole1Snap.match.turnOrder).toEqual(['client-bob', 'client-alice']);
    expect(hole1Snap.match.activeTurnClientId).toBe('client-bob');
    expect(hole1Snap.committedBalls['client-bob'].position[1]).toBeCloseTo(
      0.25 + BALL_RADIUS + 0.001,
      5
    );

    sync.dispose();
  });

  it('commits disturbed-ball cup sinks (keeping current putts) and disturbed-ball OOB penalties (+1 stroke & reset)', async () => {
    const { room } = createMockRoom();
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await room.state.eventual.at('players').at('client-bob').set({
      clientId: 'client-bob',
      userId: 2,
      alias: 'Bob',
      ballColor: '#f59e0b',
      avatarColor: '#f59e0b',
      handedness: 'right',
      platform: 'vr',
      ready: true,
      voiceJoined: false,
    });
    await room.state.eventual.at('players').at('client-charlie').set({
      clientId: 'client-charlie',
      userId: 3,
      alias: 'Charlie',
      ballColor: '#22c55e',
      avatarColor: '#22c55e',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    await sync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    await sync.setMatchPhase('playing', 0, {
      resetScores: true,
      teePosition: [0, 0, 3],
    });

    // Bob previously took 2 strokes, Charlie previously took 1 stroke
    await sync.commitBallAndScore({
      clientId: 'client-bob',
      holeIndex: 0,
      position: [0.1, 0.022, -1.8],
      atRest: true,
      sunk: false,
      strokeCount: 2,
      recordScore: true,
    });
    await sync.commitBallAndScore({
      clientId: 'client-charlie',
      holeIndex: 0,
      position: [0.6, 0.022, 0.5],
      atRest: true,
      sunk: false,
      strokeCount: 1,
      recordScore: true,
    });

    // Alice putts: knocks Bob INTO the cup (keeps his 2 putts and finishes!)
    // AND knocks Charlie OOB (+1 penalty -> 2 strokes, reset to his pre-collision spot [0.6, 0.022, 0.5]!)
    await sync.commitBallAndScore({
      clientId: 'client-alice',
      holeIndex: 0,
      position: [0.2, 0.022, -1.0],
      atRest: true,
      sunk: false,
      strokeCount: 2,
      strokeId: 'alice-0-2',
      recordScore: true,
      disturbedBalls: [
        {
          clientId: 'client-bob',
          position: [0, -0.08, -2.0],
          sunk: true,
          strokeCount: 2,
          oobPenalized: false,
        },
        {
          clientId: 'client-charlie',
          position: [0.6, 0.022, 0.5],
          sunk: false,
          strokeCount: 2,
          oobPenalized: true,
        },
      ],
    });

    const snap = sync.getSnapshot();
    // Bob finished in his current 2 putts!
    expect(snap.committedBalls['client-bob'].sunk).toBe(true);
    expect(snap.committedBalls['client-bob'].strokeCount).toBe(2);
    expect(snap.scores['client-bob'].strokesByHole[0]).toBe(2);
    expect(snap.scores['client-bob'].sunkByHole[0]).toBe(true);

    // Charlie got +1 OOB penalty (1 -> 2), stayed reset at his previous lie,
    // AND is marked offCourseUntilTurn so his ball stays off the green until his next turn!
    expect(snap.committedBalls['client-charlie'].sunk).toBe(false);
    expect(snap.committedBalls['client-charlie'].strokeCount).toBe(2);
    expect(snap.committedBalls['client-charlie'].position).toEqual([0.6, 0.022, 0.5]);
    expect(snap.committedBalls['client-charlie'].offCourseUntilTurn).toBe(true);
    expect(snap.scores['client-charlie'].strokesByHole[0]).toBe(2);
    expect(snap.scores['client-charlie'].sunkByHole[0]).toBe(false);

    sync.dispose();
  });

  it('never reclaims stale scores from an earlier course when a former player rejoins mid-match', async () => {
    const { room } = createMockRoom();
    room.userId = 10;
    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();

    // Match 1: Alice & Bob both play Hole 0 and Bob sinks it
    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ef4444',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await room.state.eventual.at('players').at('client-bob-old').set({
      clientId: 'client-bob-old',
      userId: 99,
      alias: 'Bob',
      ballColor: '#22c55e',
      avatarColor: '#22c55e',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });
    await sync.updateConfig({ mode: 'turn_based' });
    await sync.setMatchPhase('playing', 0);
    const firstMatchId = sync.getSnapshot().match.matchId;

    await sync.commitBallAndScore({
      clientId: 'client-bob-old',
      holeIndex: 0,
      position: [0, -0.05, -2.5],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      recordScore: true,
    });

    // Bob leaves the room before Match 2 starts
    await room.state.eventual.at('players').at('client-bob-old').delete();

    // Alice returns to Clubhouse and starts a brand-new Match 2
    await sync.setMatchPhase('clubhouse', 0);
    await sync.setMatchPhase('playing', 0);
    const secondMatchId = sync.getSnapshot().match.matchId;
    expect(secondMatchId).not.toBe(firstMatchId);

    // Even if a Lobby CRDT merge somehow resurrected Bob's Match 1 score/ball,
    // Match 2 must ignore it and NEVER reclaim it when Bob rejoins!
    await room.state.ordered.at('scores').at('client-bob-old').set({
      strokesByHole: { 0: 2 },
      sunkByHole: { 0: true },
      matchId: firstMatchId,
      userId: 99,
      alias: 'Bob',
    });
    await room.state.ordered.at('committedBalls').at('client-bob-old').set({
      holeIndex: 0,
      position: [0, -0.05, -2.5],
      atRest: true,
      sunk: true,
      strokeCount: 2,
      lastStrokeId: 'client-bob-old-0-2',
      matchId: firstMatchId,
      userId: 99,
      alias: 'Bob',
    });

    // Bob rejoins mid-Match 2 with the same userId (99) under a new clientId
    const bobRoom: LobbyRoomLike = {
      ...room,
      clientId: 'client-bob-new',
      userId: 99,
      defineState: undefined,
    };
    const bobSync = new RoomStateSync(bobRoom);
    await bobSync.waitUntilReady();

    const reclaimed = await bobSync.reclaimRejoinedPlayer(99, 'Bob');
    expect(reclaimed).toBeNull();

    const snap = bobSync.getSnapshot();
    expect(snap.scores['client-bob-new']).toBeUndefined();
    expect(snap.committedBalls['client-bob-new']).toBeUndefined();
    expect(snap.scores['client-bob-old']).toBeUndefined();
    expect(snap.committedBalls['client-bob-old']).toBeUndefined();

    bobSync.dispose();
    sync.dispose();
  });

  it('tracks session host separately from Lobby broadcaster, enforces host-only config, and supports explicit & departure transfer', async () => {
    // 1. Pure deterministic host resolver preserves connected host and fails over cleanly when departed
    expect(
      resolveNextHostClientId('alice', ['alice', 'bob'], 'bob')
    ).toBe('alice');
    expect(
      resolveNextHostClientId('alice', ['bob', 'carol'], 'carol')
    ).toBe('carol');
    expect(resolveNextHostClientId('alice', ['carol', 'bob'])).toBe('bob');

    // 2. Alice creates room as host; Bob joins and becomes Lobby broadcaster (better connection)
    const { room: aliceRoom } = createMockRoom();
    const broadcasterListeners: Array<(cid: string) => void> = [];
    let connectedPeers: Array<{ clientId: string; userId: number; alias?: string }> = [
      { clientId: 'client-alice', userId: 1, alias: 'Alice' },
    ];
    const aliceSync = new RoomStateSync(aliceRoom);
    await aliceSync.waitUntilReady();
    aliceSync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    const bobRoom: LobbyRoomLike = {
      ...aliceRoom,
      clientId: 'client-bob',
      userId: 2,
      isBroadcaster: true,
      defineState: undefined,
      getPeers: () => connectedPeers,
      onBroadcasterChange: (cb) => {
        broadcasterListeners.push(cb);
        return () => {};
      },
    };
    const bobSync = new RoomStateSync(bobRoom);
    await bobSync.waitUntilReady();
    bobSync.publishLocalPlayer({
      alias: 'Bob',
      ballColor: '#ef4444',
      avatarColor: '#f59e0b',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    // Broadcaster migrates to Bob while Alice is still connected -> Alice MUST remain host!
    for (const cb of broadcasterListeners) cb('client-bob');
    expect(bobSync.getSnapshot().config.hostClientId).toBe('client-alice');
    expect(bobSync.getSnapshot().isBroadcaster).toBe(true);
    expect(bobSync.getSnapshot().isHost).toBe(false);
    expect(aliceSync.getSnapshot().isHost).toBe(true);

    // Non-host Bob cannot change room rules or select course even though he is broadcaster!
    await bobSync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    await bobSync.selectCourse({
      source: 'builtin',
      courseId: 'alpine-peaks',
      courseName: 'Alpine Peaks',
      holeCount: 9,
    });
    expect(bobSync.getSnapshot().config.mode).toBe('simultaneous');
    expect(bobSync.getSnapshot().config.ballCollisions).toBe(false);
    expect(bobSync.getSnapshot().course).toBeNull();

    // Host Alice CAN update rules and explicitly transfer host to Bob
    await aliceSync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    expect(bobSync.getSnapshot().config.mode).toBe('turn_based');
    expect(bobSync.getSnapshot().config.ballCollisions).toBe(true);

    const transferred = await aliceSync.transferHost('client-bob');
    expect(transferred).toBe(true);
    expect(bobSync.getSnapshot().config.hostClientId).toBe('client-bob');
    expect(bobSync.getSnapshot().isHost).toBe(true);
    expect(aliceSync.getSnapshot().isHost).toBe(false);

    // Now Bob (host) can change rules, and when Bob transfers back & Alice departs, Bob auto-becomes host!
    await bobSync.updateConfig({ scoringMode: 'ranked' });
    expect(aliceSync.getSnapshot().config.scoringMode).toBe('ranked');

    await bobSync.transferHost('client-alice');
    expect(bobSync.getSnapshot().isHost).toBe(false);
    connectedPeers = []; // Alice disconnected!
    bobSync.ensureHostPresent('client-alice');
    expect(bobSync.getSnapshot().config.hostClientId).toBe('client-bob');
    expect(bobSync.getSnapshot().isHost).toBe(true);

    bobSync.dispose();
    aliceSync.dispose();
  });

  it('does not clobber activeTurnClientId in commitBallAndScore if the turn already moved on', async () => {
    const { room: aliceRoom } = createMockRoom();
    const aliceSync = new RoomStateSync(aliceRoom);
    await aliceSync.waitUntilReady();
    const bobRoom: LobbyRoomLike = {
      ...aliceRoom,
      clientId: 'client-bob',
      userId: 2,
      isBroadcaster: false,
      defineState: undefined,
    };
    const bobSync = new RoomStateSync(bobRoom);
    await bobSync.waitUntilReady();
    bobSync.publishLocalPlayer({
      alias: 'Bob',
      ballColor: '#ef4444',
      avatarColor: '#f59e0b',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    await aliceSync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    await aliceSync.setMatchPhase('playing', 6, {
      resetScores: true,
      teePosition: [0, 0, 3.9],
    });
    await aliceSync.setActiveTurn('client-alice');
    expect(aliceSync.getSnapshot().match.activeTurnClientId).toBe('client-alice');

    await bobSync.commitBallAndScore({
      holeIndex: 6,
      position: [-0.13, 0.0214, -1.06],
      atRest: true,
      sunk: false,
      strokeCount: 1,
      strokeId: 'bob-6-1',
      recordScore: true,
      nextTurnClientId: 'client-bob', // stale turn target
    });
    expect(aliceSync.getSnapshot().match.activeTurnClientId).toBe('client-alice');
    expect(aliceSync.getSnapshot().committedBalls['client-bob']?.lastStrokeId).toBe(
      'bob-6-1'
    );

    // If the hole has already advanced, a stale commit for the previous hole is ignored
    await aliceSync.setMatchPhase('playing', 7, { teePosition: [0, 0, 3.9] });
    await bobSync.commitBallAndScore({
      holeIndex: 6,
      position: [-0.5, 0.0214, -2.0],
      atRest: true,
      sunk: false,
      strokeCount: 2,
      strokeId: 'bob-6-stale',
      recordScore: true,
      nextTurnClientId: 'client-bob',
    });
    expect(aliceSync.getSnapshot().committedBalls['client-bob']?.holeIndex).toBe(7);
    expect(aliceSync.getSnapshot().committedBalls['client-bob']?.lastStrokeId).toBeNull();

    bobSync.dispose();
    aliceSync.dispose();
  });

  it('exposes live room.connectionStatus on SyncedRoomSnapshot across connection transitions', async () => {
    const { room } = createMockRoom();
    let currentStatus: RoomConnectionStatus = 'connected';
    const connListeners: Array<(ev: RoomConnectionEvent) => void> = [];
    const trackedRoom: LobbyRoomLike = {
      ...room,
      get connectionStatus() {
        return currentStatus;
      },
      onConnectionChange: (cb) => {
        connListeners.push(cb);
        return () => {};
      },
    };
    const sync = new RoomStateSync(trackedRoom);
    await sync.waitUntilReady();

    const seenStatuses: RoomConnectionStatus[] = [];
    sync.subscribe((snap) => {
      seenStatuses.push(snap.connectionStatus);
    });
    expect(sync.getSnapshot().connectionStatus).toBe('connected');

    const transition = (status: RoomConnectionStatus) => {
      currentStatus = status;
      for (const cb of connListeners) {
        cb({
          status,
          broadcasterClientId: 'client-alice',
          epoch: 1,
          attempt: status === 'reconnecting' ? 1 : 0,
        });
      }
    };

    transition('reconnecting');
    expect(sync.getSnapshot().connectionStatus).toBe('reconnecting');
    transition('disconnected');
    expect(sync.getSnapshot().connectionStatus).toBe('disconnected');
    transition('connected');
    expect(sync.getSnapshot().connectionStatus).toBe('connected');

    expect(seenStatuses).toEqual([
      'connected',
      'reconnecting',
      'disconnected',
      'connected',
    ]);
    sync.dispose();
  });

  it('batches setMatchPhase and commitBallAndScore via ordered.transaction with ifUnmodified on match updates', async () => {
    const { room } = createMockRoom();
    const txBatches: Array<
      Array<{ op: string; path: string[]; opts?: { ifUnmodified?: boolean } }>
    > = [];
    const directMatchOpts: Array<{ ifUnmodified?: boolean } | undefined> = [];

    const origOrdered = room.state.ordered;
    const wrapTxNode = (
      base: StateNodeLike,
      path: string[],
      log: Array<{ op: string; path: string[]; opts?: { ifUnmodified?: boolean } }>
    ): StateNodeLike => ({
      ...base,
      set: (value: unknown, opts?: { ifUnmodified?: boolean }) => {
        log.push({ op: 'set', path, opts });
        return base.set(value, opts);
      },
      delete: (opts?: { ifUnmodified?: boolean }) => {
        log.push({ op: 'delete', path, opts });
        return base.delete(opts);
      },
      at: <V = unknown>(key: string) =>
        wrapTxNode(base.at(key), [...path, key], log) as StateNodeLike<V>,
    });

    const origMatchAt = origOrdered.at.bind(origOrdered);
    origOrdered.at = <V = unknown>(key: string): StateNodeLike<V> => {
      const node = origMatchAt<V>(key);
      if (key === 'match') {
        const origSet = node.set.bind(node);
        return {
          ...node,
          set: (value: V, opts?: { ifUnmodified?: boolean }) => {
            directMatchOpts.push(opts);
            return origSet(value, opts);
          },
        };
      }
      return node;
    };

    origOrdered.transaction = async (fn) => {
      const log: Array<{
        op: string;
        path: string[];
        opts?: { ifUnmodified?: boolean };
      }> = [];
      fn(wrapTxNode(origOrdered, [], log) as StateNodeLike<Record<string, unknown>>);
      txBatches.push(log);
    };

    const sync = new RoomStateSync(room);
    await sync.waitUntilReady();
    await sync.updateConfig({ mode: 'turn_based', ballCollisions: true });
    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ef4444',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    txBatches.length = 0;
    await sync.setMatchPhase('playing', 0, {
      resetScores: true,
      teePosition: [0, 0, 2],
    });
    expect(txBatches).toHaveLength(1);
    const phasePaths = txBatches[0].map((e) => e.path.join('.'));
    expect(phasePaths).toContain('scores');
    expect(phasePaths).toContain('committedBalls');
    expect(phasePaths).toContain('puttEvents');
    expect(phasePaths).toContain('match');

    txBatches.length = 0;
    await sync.commitBallAndScore({
      holeIndex: 0,
      position: [0.2, 0.022, 0.5],
      atRest: true,
      sunk: false,
      strokeCount: 1,
      strokeId: 'alice-0-1',
      recordScore: true,
      nextTurnClientId: 'client-alice',
    });
    expect(txBatches).toHaveLength(1);
    const commitBatch = txBatches[0];
    expect(commitBatch.map((e) => e.path.join('.'))).toEqual([
      'committedBalls.client-alice',
      'scores.client-alice',
      'match',
    ]);
    expect(commitBatch[2].opts).toEqual({ ifUnmodified: true });

    directMatchOpts.length = 0;
    await sync.setActiveTurn('client-alice');
    expect(directMatchOpts).toEqual([{ ifUnmodified: true }]);

    sync.dispose();
  });

  it('swallows expected RoomDisconnectedError and StateConflictError rejections on fire-and-forget eventual writes', async () => {
    const { room } = createMockRoom();
    const makeLobbyError = (name: string, code: string) => {
      const err = new Error(`${name}: ${code}`) as Error & { code: string };
      err.name = name;
      err.code = code;
      return err;
    };

    expect(
      isExpectedLobbyWriteError(
        makeLobbyError('RoomDisconnectedError', 'ROOM_DISCONNECTED')
      )
    ).toBe(true);
    expect(
      isExpectedLobbyWriteError(
        makeLobbyError('StateConflictError', 'ANCESTOR_MODIFIED')
      )
    ).toBe(true);
    expect(isExpectedLobbyWriteError(new Error('unexpected'))).toBe(false);

    let nextRejection: Error = makeLobbyError(
      'StateConflictError',
      'ANCESTOR_MODIFIED'
    );
    const wrapRejectingNode = (base: StateNodeLike): StateNodeLike => ({
      ...base,
      set: () => Promise.reject(nextRejection),
      patch: () => Promise.reject(nextRejection),
      delete: () => Promise.reject(nextRejection),
      at: <V = unknown>(key: string) =>
        wrapRejectingNode(base.at(key)) as StateNodeLike<V>,
    });

    const origEventualAt = room.state.eventual.at.bind(room.state.eventual);
    room.state.eventual.at = <V = unknown>(key: string) =>
      wrapRejectingNode(origEventualAt(key)) as StateNodeLike<V>;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const sync = new RoomStateSync(room);
      await sync.waitUntilReady();

      sync.publishLocalPlayer({
        alias: 'Alice',
        ballColor: '#ffffff',
        avatarColor: '#38bdf8',
        handedness: 'right',
        platform: 'desktop',
        ready: true,
        voiceJoined: false,
      });
      sync.patchLocalPlayer({ ready: false });
      sync.publishPuttEvent({
        holeIndex: 0,
        kind: 'putt',
        hitTimeMs: 1000,
        obstacleTimeSec: 1,
        position: [0, 0.022, 0],
        velocity: [0, 0, -2],
        lastSafePosition: [0, 0.022, 0],
        impactSpeed: 2,
        sweetSpot: 1,
        strokeCount: 1,
      });

      nextRejection = makeLobbyError('RoomDisconnectedError', 'ROOM_LEFT');
      sync.dispose();

      // Flush microtask & macrotask queues so any unhandled rejection would surface
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      warnSpy.mockRestore();
    }
  });

  it('resolves Lobby member avatar & preferredColor from room.getMember and refreshes on onMembersChange', async () => {
    const { room } = createMockRoom();
    const memberListeners: Array<() => void> = [];
    const memberAvatar = {
      type: 'parametric' as const,
      version: 1 as const,
      hat: 'crown',
      glasses: 'sunglasses',
    };
    let memberEntry: {
      userId: number;
      username: string;
      alias: string;
      preferredColor: string | null;
      avatar: typeof memberAvatar | null;
    } | undefined = undefined;

    const memberRoom: LobbyRoomLike = {
      ...room,
      userId: 101,
      getMember: (uid) => (uid === 101 ? memberEntry : undefined),
      onMembersChange: (cb) => {
        memberListeners.push(() => cb([]));
        return () => {};
      },
    };

    const sync = new RoomStateSync(memberRoom);
    await sync.waitUntilReady();
    sync.publishLocalPlayer({
      alias: 'Alice',
      ballColor: '#ffffff',
      avatarColor: '#38bdf8',
      handedness: 'right',
      platform: 'desktop',
      ready: true,
      voiceJoined: false,
    });

    expect(sync.getSnapshot().players['client-alice'].avatarColor).toBe('#38bdf8');
    expect(sync.getSnapshot().players['client-alice'].avatar).toBeNull();

    // Lobby delivers member profile with preferredColor & parametric avatar
    let snapshotCount = 0;
    sync.subscribe(() => {
      snapshotCount++;
    });
    snapshotCount = 0;
    memberEntry = {
      userId: 101,
      username: 'alice',
      alias: 'Alice',
      preferredColor: '#ef4444',
      avatar: memberAvatar,
    };
    for (const cb of memberListeners) cb();

    expect(snapshotCount).toBe(1);
    expect(sync.getSnapshot().players['client-alice'].avatarColor).toBe('#ef4444');
    expect(sync.getSnapshot().players['client-alice'].avatar).toEqual(
      memberAvatar
    );

    // Bots also receive a Lobby parametric avatar config
    await sync.addBot('pro', [0, 0, 0]);
    const botPlayer = Object.values(sync.getSnapshot().players).find(
      (p) => p.isBot
    );
    expect(botPlayer?.avatar).toEqual(
      expect.objectContaining({
        type: 'parametric',
        version: 1,
        glasses: 'sunglasses',
      })
    );

    sync.dispose();
  });
});
