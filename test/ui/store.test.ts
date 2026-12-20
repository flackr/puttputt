import { describe, expect, it } from '@jest/globals';
import { AppStore } from '../../src/ui/store.ts';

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
  });
});
