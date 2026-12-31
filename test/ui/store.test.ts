import { describe, expect, it } from '@jest/globals';
import { loadSettings, type StorageLike } from '../../src/core/settings.ts';
import {
  computeCourseHash,
  createNewCustomCourse,
  saveCustomCourse,
} from '../../src/course/storage.ts';
import {
  DEFAULT_MATCH_STATE,
  DEFAULT_ROOM_CONFIG,
} from '../../src/multiplayer/state-sync.ts';
import {
  AppStore,
  findCatalogCourse,
  findCatalogCourseIndex,
  getRoomCourseSaveStatus,
  makeCourseSelectionKey,
  parseCourseSelectionKey,
  willReturnToClubhouseLeaveRoom,
} from '../../src/ui/store.ts';
import { getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe('Shared AppStore for 2D DOM & 3D VR panels', () => {
  it('notifies subscribers on tab, mode, and locomotion setting updates', () => {
    const store = new AppStore();
    const seenModes: string[] = [];
    const unsub = store.subscribe((st) => {
      seenModes.push(`${st.mode}:${st.settings.locomotionMode}`);
    });

    store.updateSettings({ locomotionMode: 'teleport' });
    store.setMode('designer');
    store.setActiveTab('multiplayer');

    expect(store.getState().mode).toBe('designer');
    expect(store.getState().activeTab).toBe('multiplayer');
    expect(store.getState().settings.locomotionMode).toBe('teleport');
    expect(seenModes.length).toBeGreaterThanOrEqual(4);

    unsub();
  });

  it('tracks WebXR presenting state cleanly', () => {
    const store = new AppStore();
    store.setXrStatus(true, true);
    expect(store.getState().inXr).toBe(true);
    expect(store.getState().platform).toBe('vr');

    store.setXrStatus(true, false);
    expect(store.getState().inXr).toBe(false);
    expect(store.getState().platform).toBe('desktop');

    store.setFullscreenStatus(true, true);
    expect(store.getState().fullscreenSupported).toBe(true);
    expect(store.getState().isFullscreen).toBe(true);

    expect(store.getState().putting.lastInputTouch).toBe(false);
    store.updatePutting({ lastInputTouch: true });
    expect(store.getState().putting.lastInputTouch).toBe(true);
    store.updatePutting({ lastInputTouch: false });
    expect(store.getState().putting.lastInputTouch).toBe(false);
    store.setFullscreenStatus(true, false);
    expect(store.getState().isFullscreen).toBe(false);
  });

  it('tracks custom room course save status (none -> unsaved -> saved -> outdated)', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({}, storage);
    expect(getRoomCourseSaveStatus(store.getState())).toBe('none');

    const friendCourse = createNewCustomCourse('Friend Reef', 'Bob');
    const hashV1 = computeCourseHash(friendCourse);

    store.setActiveRoomMeta({
      id: 7,
      name: 'Bob Room',
      code: 'REEF1',
      visibility: 'public',
      isBroadcaster: false,
      localClientId: 'alice',
    });
    store.applyRoomSnapshot({
      config: { ...DEFAULT_ROOM_CONFIG, hostClientId: 'bob' },
      course: {
        source: 'custom',
        courseId: friendCourse.id,
        courseName: friendCourse.name,
        courseHash: hashV1,
        holeCount: friendCourse.holes.length,
        customPayload: friendCourse,
      },
      match: { ...DEFAULT_MATCH_STATE },
      designer: null,
      scores: {},
      committedBalls: {},
      puttEvents: {},
      players: {},
      poses: {},
      isBroadcaster: false,
      isHost: false,
      localClientId: 'alice',
      connectionStatus: 'connected',
    });

    // Not yet in localStorage -> 'unsaved'
    expect(getRoomCourseSaveStatus(store.getState())).toBe('unsaved');

    // Save locally and refresh store -> 'saved'
    saveCustomCourse(friendCourse, storage);
    store.refreshSavedCourses();
    expect(getRoomCourseSaveStatus(store.getState())).toBe('saved');

    // Friend edits course and pushes new version -> 'outdated'
    const updatedCourse = {
      ...friendCourse,
      name: 'Friend Reef v2',
    };
    store.applyRoomSnapshot({
      config: { ...DEFAULT_ROOM_CONFIG, hostClientId: 'bob' },
      course: {
        source: 'custom',
        courseId: updatedCourse.id,
        courseName: updatedCourse.name,
        courseHash: computeCourseHash(updatedCourse),
        holeCount: updatedCourse.holes.length,
        customPayload: updatedCourse,
      },
      match: { ...DEFAULT_MATCH_STATE },
      designer: null,
      scores: {},
      committedBalls: {},
      puttEvents: {},
      players: {},
      poses: {},
      isBroadcaster: false,
      isHost: false,
      localClientId: 'alice',
      connectionStatus: 'connected',
    });
    expect(getRoomCourseSaveStatus(store.getState())).toBe('outdated');
  });

  it('flags non-hosts in active multi-player matches as leaving the room instead of returning everyone to Clubhouse', () => {
    const store = new AppStore();
    expect(willReturnToClubhouseLeaveRoom(store.getState())).toBe(false);

    const makePlayers = (count: number) => {
      const players: Record<
        string,
        {
          clientId: string;
          alias: string;
          avatarColor: string;
          ballColor: string;
          ready: boolean;
          platform: 'desktop';
          joinedAt: number;
          inXr: boolean;
          lastActivityMs: number;
        }
      > = {};
      for (let i = 0; i < count; i++) {
        const id = i === 0 ? 'host' : `guest-${i}`;
        players[id] = {
          clientId: id,
          alias: id,
          avatarColor: '#38bdf8',
          ballColor: '#ffffff',
          ready: true,
          platform: 'desktop',
          joinedAt: 1,
          inXr: false,
          lastActivityMs: 1,
        };
      }
      return players;
    };

    // Non-host in an active 2-player match (even if Lobby promoted them to broadcaster!) -> will leave room!
    store.setActiveRoomMeta({
      id: 9,
      name: 'Friends',
      code: 'ABCD',
      visibility: 'public',
      isBroadcaster: true,
      isHost: false,
      localClientId: 'guest-1',
    });
    store.applyRoomSnapshot({
      config: { ...DEFAULT_ROOM_CONFIG, hostClientId: 'host' },
      course: null,
      match: { ...DEFAULT_MATCH_STATE, phase: 'playing', holeIndex: 0 },
      designer: null,
      scores: {},
      committedBalls: {},
      puttEvents: {},
      players: makePlayers(2),
      poses: {},
      isBroadcaster: true,
      isHost: false,
      localClientId: 'guest-1',
      connectionStatus: 'connected',
    });
    store.updateMatch({ isMultiplayer: true, phase: 'playing' });
    expect(willReturnToClubhouseLeaveRoom(store.getState())).toBe(true);

    // Host in an active 2-player match (even if NOT broadcaster!) -> returns everyone to Clubhouse
    store.applyRoomSnapshot({
      config: { ...DEFAULT_ROOM_CONFIG, hostClientId: 'host' },
      course: null,
      match: { ...DEFAULT_MATCH_STATE, phase: 'playing', holeIndex: 0 },
      designer: null,
      scores: {},
      committedBalls: {},
      puttEvents: {},
      players: makePlayers(2),
      poses: {},
      isBroadcaster: false,
      isHost: true,
      localClientId: 'host',
      connectionStatus: 'connected',
    });
    expect(willReturnToClubhouseLeaveRoom(store.getState())).toBe(false);
  });

  it('disambiguates a modified saved custom copy of an official built-in course sharing the same id', () => {
    const storage = createMemoryStorage();
    const official = getBuiltinCourseById('coastal-breeze')!;
    expect(official).toBeTruthy();

    // Save a modified copy that keeps the exact same course id
    const modified = {
      ...official,
      name: 'Coastal Breeze (Remix)',
      description: 'Modified official layout',
    };
    saveCustomCourse(modified, storage);

    const store = new AppStore({}, storage);
    const courses = store.getState().courses;

    const builtinKey = makeCourseSelectionKey('builtin', official.id);
    const customKey = makeCourseSelectionKey('custom', official.id);
    expect(parseCourseSelectionKey(builtinKey)).toEqual({
      source: 'builtin',
      courseId: official.id,
    });
    expect(parseCourseSelectionKey(customKey)).toEqual({
      source: 'custom',
      courseId: official.id,
    });
    expect(parseCourseSelectionKey(official.id)).toEqual({
      source: null,
      courseId: official.id,
    });

    const builtinItem = findCatalogCourse(courses, builtinKey);
    const customItem = findCatalogCourse(courses, customKey);
    expect(builtinItem?.source).toBe('builtin');
    expect(builtinItem?.name).toBe(official.name);
    expect(customItem?.source).toBe('custom');
    expect(customItem?.name).toBe('Coastal Breeze (Remix)');
    expect(findCatalogCourseIndex(courses, builtinKey)).not.toBe(
      findCatalogCourseIndex(courses, customKey)
    );

    // Selecting the custom copy in solo keeps its distinct source-qualified key
    store.setSelectedSoloCourse(customKey);
    expect(store.getState().selectedSoloCourseId).toBe(customKey);
    expect(
      findCatalogCourse(courses, store.getState().selectedSoloCourseId)?.source
    ).toBe('custom');
  });

  it('uses Lobby preferred_color as the default ball & avatar color until the player customizes their ball color', () => {
    const storage = createMemoryStorage();
    const store = new AppStore({}, storage);

    expect(store.getState().settings.ballColor).toBe('#ffffff');
    expect(store.getState().settings.ballColorCustomized).toBe(false);

    // Signing into Lobby applies preferred_color as default ballColor & avatarColor
    store.setAuthUser(
      {
        id: 42,
        username: 'alex',
        alias: 'Alex',
        preferred_color: '#22c55e',
        avatar: { type: 'parametric', version: 1, hat: 'cap' },
      },
      false
    );
    expect(store.getState().settings.ballColor).toBe('#22c55e');
    expect(store.getState().settings.avatarColor).toBe('#22c55e');
    expect(store.getState().settings.ballColorCustomized).toBe(false);

    // Changing preferred_color on Lobby updates ballColor while still uncustomized
    store.setAuthUser(
      {
        id: 42,
        username: 'alex',
        alias: 'Alex',
        preferred_color: '#f97316',
        avatar: null,
      },
      false
    );
    expect(store.getState().settings.ballColor).toBe('#f97316');
    expect(store.getState().settings.avatarColor).toBe('#f97316');

    // Explicitly picking a ball color marks ballColorCustomized = true and preserves it across future auth refreshes
    store.updateSettings({ ballColor: '#ec4899' });
    expect(store.getState().settings.ballColor).toBe('#ec4899');
    expect(store.getState().settings.ballColorCustomized).toBe(true);

    store.setAuthUser(
      {
        id: 42,
        username: 'alex',
        alias: 'Alex',
        preferred_color: '#6366f1',
        avatar: null,
      },
      false
    );
    expect(store.getState().settings.ballColor).toBe('#ec4899');
    expect(store.getState().settings.avatarColor).toBe('#6366f1');

    // Legacy stored non-white ballColor migrates as ballColorCustomized = true
    const legacyStorage = createMemoryStorage();
    legacyStorage.setItem(
      'puttputt:settings:v1',
      JSON.stringify({ ballColor: '#a855f7' })
    );
    const legacyStore = new AppStore(
      { settings: loadSettings(legacyStorage) },
      legacyStorage
    );
    expect(legacyStore.getState().settings.ballColorCustomized).toBe(true);
    legacyStore.setAuthUser(
      {
        id: 7,
        username: 'sam',
        alias: 'Sam',
        preferred_color: '#14b8a6',
      },
      false
    );
    expect(legacyStore.getState().settings.ballColor).toBe('#a855f7');
  });
});
