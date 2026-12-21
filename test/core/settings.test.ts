import { describe, expect, it } from '@jest/globals';
import {
  AmbientSoundscape,
  SOUNDSCAPE_PROFILES,
  computeWindAlignmentTuning,
  pickSpatialAmbientLocation,
  resolveSoundscapeTheme,
} from '../../src/audio/soundscape.ts';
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
        sfxVolume: 0.65,
        ambientVolume: 0.3,
        musicVolume: 0.25,
        spatialVoiceMode: 'global',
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
    expect(loaded.sfxVolume).toBeCloseTo(0.65, 5);
    expect(loaded.ambientVolume).toBeCloseTo(0.3, 5);
    expect(loaded.musicVolume).toBeCloseTo(0.25, 5);
    expect(loaded.spatialVoiceMode).toBe('global');
  });

  it('falls back safely on corrupted settings payloads', () => {
    const cleaned = sanitizeSettings({
      handedness: 'invalid',
      gripToPutt: 'yes',
      walkSpeed: Number.NaN,
      ballColor: 'not-a-color',
      shadowQuality: 'ultra',
      sfxVolume: 9,
      ambientVolume: -4,
      musicVolume: Number.NaN,
      spatialVoiceMode: 'invalid',
    });
    expect(cleaned.handedness).toBe('right');
    expect(cleaned.gripToPutt).toBe(false);
    expect(cleaned.walkSpeed).toBe(DEFAULT_SETTINGS.walkSpeed);
    expect(cleaned.ballColor).toBe(DEFAULT_SETTINGS.ballColor);
    expect(cleaned.shadowQuality).toBe(DEFAULT_SETTINGS.shadowQuality);
    expect(cleaned.sfxVolume).toBe(1);
    expect(cleaned.ambientVolume).toBe(0);
    expect(cleaned.musicVolume).toBe(DEFAULT_SETTINGS.musicVolume);
    expect(cleaned.spatialVoiceMode).toBe('spatial');
  });

  it('resolves soundscape themes cleanly and operates headlessly without Web Audio', () => {
    expect(resolveSoundscapeTheme('coastal')).toBe('coastal');
    expect(resolveSoundscapeTheme('alpine')).toBe('alpine');
    expect(resolveSoundscapeTheme('sunset_desert')).toBe('sunset_desert');
    expect(resolveSoundscapeTheme('midnight_neon')).toBe('midnight_neon');
    expect(resolveSoundscapeTheme('custom', { weather: 'snow' })).toBe(
      'alpine'
    );
    expect(resolveSoundscapeTheme('custom', { skyTopColor: '#090d1f' })).toBe(
      'midnight_neon'
    );
    expect(resolveSoundscapeTheme('custom', { skyTopColor: '#c2410c' })).toBe(
      'sunset_desert'
    );
    expect(resolveSoundscapeTheme('custom', { skyTopColor: '#38bdf8' })).toBe(
      'coastal'
    );

    // Every profile defines a calm tempo and non-empty chord progression
    for (const profile of Object.values(SOUNDSCAPE_PROFILES)) {
      expect(profile.bpm).toBeGreaterThanOrEqual(55);
      expect(profile.bpm).toBeLessThanOrEqual(80);
      expect(profile.chords.length).toBeGreaterThanOrEqual(4);
    }

    // Headless lifecycle (Node/Jest) never throws
    const scape = new AmbientSoundscape({
      theme: 'coastal',
      ambientVolume: 0.45,
      musicVolume: 0.35,
    });
    scape.unlock();
    scape.setTheme('sunset_desert');
    expect(scape.getTheme()).toBe('sunset_desert');
    scape.updateListener(100, [0, 1.6, 0], [0, 0, -1], [0, 1, 0]);
    scape.setAmbientVolume(0.2);
    scape.setMusicVolume(0.5);
    scape.dispose();
  });

  it('modulates wind tone with listener alignment and spreads spatial ambient calls around the world', () => {
    // Wind blowing toward +X:
    // - Facing -X (directly into wind): brighter than wind at back
    const intoWind = computeWindAlignmentTuning(-1, 0, 1, 0, 320, 0.8);
    // - Facing +X (wind at back): sheltered, lower cutoff
    const backToWind = computeWindAlignmentTuning(1, 0, 1, 0, 320, 0.8);
    // - Facing -Z (side-on crosswind hitting left ear): highest pitch & Q, left ear bias
    const crossLeft = computeWindAlignmentTuning(0, -1, 1, 0, 320, 0.8);
    // - Facing +Z (side-on crosswind hitting right ear): highest pitch & Q, right ear bias
    const crossRight = computeWindAlignmentTuning(0, 1, 1, 0, 320, 0.8);

    expect(crossLeft.filterHz).toBeGreaterThan(intoWind.filterHz);
    expect(intoWind.filterHz).toBeGreaterThan(backToWind.filterHz);
    expect(crossLeft.filterQ).toBeGreaterThan(intoWind.filterQ);
    expect(crossLeft.pan).toBeLessThan(-0.15);
    expect(crossRight.pan).toBeGreaterThan(0.15);

    // Consecutive world-space bird/cricket locations are angularly separated
    const first = pickSpatialAmbientLocation(
      [2, 1.6, -3],
      6,
      14,
      3,
      7,
      null,
      () => 0.25
    );
    const second = pickSpatialAmbientLocation(
      [2, 1.6, -3],
      6,
      14,
      3,
      7,
      first.azimuth,
      () => 0.0
    );
    const angularDiff = Math.abs(second.azimuth - first.azimuth);
    const wrappedDiff = Math.min(angularDiff, Math.PI * 2 - angularDiff);
    expect(wrappedDiff).toBeGreaterThanOrEqual(Math.PI / 3 - 1e-4);
    expect(first.position[1]).toBeGreaterThanOrEqual(4.6);
  });
});
