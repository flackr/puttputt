import { describe, expect, it } from '@jest/globals';
import type { StorageLike } from '../../src/core/settings.ts';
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
  getRoomCourseSaveStatus,
} from '../../src/ui/store.ts';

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
      localClientId: 'alice',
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
      localClientId: 'alice',
    });
    expect(getRoomCourseSaveStatus(store.getState())).toBe('outdated');
  });
});
