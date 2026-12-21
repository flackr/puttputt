import { describe, expect, it } from '@jest/globals';
import { FixedStepLoop } from '../../src/core/loop.ts';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  sanitizeSettings,
  saveSettings,
  type StorageLike,
} from '../../src/core/settings.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe('Core loop and user settings', () => {
  it('advances fixed substeps deterministically and clamps huge frame spikes', () => {
    const loop = new FixedStepLoop(1 / 100, 4, 0.05);
    let totalTime = 0;
    const res1 = loop.advance(0.025, (dt) => {
      totalTime += dt;
    });
    expect(res1.steps).toBe(2);
    expect(totalTime).toBeCloseTo(0.02, 6);
    expect(res1.alpha).toBeCloseTo(0.5, 6);

    // Massive lag spike should cap at maxSubsteps
    const res2 = loop.advance(5.0, (dt) => {
      totalTime += dt;
    });
    expect(res2.steps).toBe(4);
  });

  it('sanitizes and persists locomotion and mobile magic-window settings', () => {
    const storage = createMemoryStorage();
    saveSettings(
      {
        ...DEFAULT_SETTINGS,
        locomotionMode: 'teleport',
        turnMode: 'smooth',
        walkSpeed: 99, // clamped to 4.5
        mobileSwingMode: 'motion',
        motionArmLength: 0.72,
        shadowQuality: 'low',
        gripToPutt: true,
      },
      storage
    );

    const loaded = loadSettings(storage);
    expect(loaded.locomotionMode).toBe('teleport');
    expect(loaded.turnMode).toBe('smooth');
    expect(loaded.walkSpeed).toBe(4.5);
    expect(loaded.mobileSwingMode).toBe('motion');
    expect(loaded.motionArmLength).toBeCloseTo(0.72, 5);
    expect(loaded.shadowQuality).toBe('low');
    expect(loaded.gripToPutt).toBe(true);
  });

  it('falls back safely on corrupted settings payloads', () => {
    const cleaned = sanitizeSettings({
      handedness: 'invalid',
      gripToPutt: 'yes',
      walkSpeed: Number.NaN,
      ballColor: 'not-a-color',
      shadowQuality: 'ultra',
    });
    expect(cleaned.handedness).toBe('right');
    expect(cleaned.gripToPutt).toBe(false);
    expect(cleaned.walkSpeed).toBe(DEFAULT_SETTINGS.walkSpeed);
    expect(cleaned.ballColor).toBe(DEFAULT_SETTINGS.ballColor);
    expect(cleaned.shadowQuality).toBe(DEFAULT_SETTINGS.shadowQuality);
  });
});
