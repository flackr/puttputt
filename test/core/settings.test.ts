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
  meterPercentToRms,
  rmsToMeterPercent,
  sanitizeSettings,
  saveSettings,
  type StorageLike,
} from '../../src/core/settings.ts';
import * as THREE from 'three';
import {
  computeWalkPuttCameraQuat,
  computeWalkPuttStance,
  computeXrBallSnapStand,
  computeXrSpectateStand,
  evaluateXrFlightCharge,
  evaluateXrRoomscaleHeight,
  evaluateXrTurnInput,
  XR_FLIGHT_HOLD_DURATION_SEC,
  XR_FLIGHT_VERTICAL_CONE_COS,
} from '../../src/scene/camera-rig.ts';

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
        touchpadFriendly: false,
        mouseLookSensitivity: 0.6,
        motionArmLength: 0.72,
        shadowQuality: 'low',
        vrOcclusionXray: false,
        followBall: false,
        gripToPutt: true,
        sfxVolume: 0.65,
        ambientVolume: 0.3,
        musicVolume: 0.25,
        spatialVoiceMode: 'global',
        voiceMode: 'open',
        voiceVadMode: 'manual',
        voiceVadThreshold: 0.008,
        voiceAudioInputId: 'yeti-mic-id',
        voiceEchoCancellation: false,
        voiceNoiseSuppression: false,
        voiceAutoGainControl: false,
      },
      storage
    );

    const loaded = loadSettings(storage);
    expect(loaded.locomotionMode).toBe('teleport');
    expect(loaded.turnMode).toBe('smooth');
    expect(loaded.walkSpeed).toBe(4.5);
    expect(loaded.mobileSwingMode).toBe('motion');
    expect(loaded.touchpadFriendly).toBe(false);
    expect(loaded.mouseLookSensitivity).toBeCloseTo(0.6, 5);
    expect(loaded.motionArmLength).toBeCloseTo(0.72, 5);
    expect(loaded.shadowQuality).toBe('low');
    expect(loaded.vrOcclusionXray).toBe(false);
    expect(loaded.followBall).toBe(false);
    expect(loaded.gripToPutt).toBe(true);
    expect(loaded.sfxVolume).toBeCloseTo(0.65, 5);
    expect(loaded.ambientVolume).toBeCloseTo(0.3, 5);
    expect(loaded.musicVolume).toBeCloseTo(0.25, 5);
    expect(loaded.spatialVoiceMode).toBe('global');
    expect(loaded.voiceMode).toBe('open');
    expect(loaded.voiceVadMode).toBe('manual');
    expect(loaded.voiceVadThreshold).toBeCloseTo(0.008, 5);
    expect(loaded.voiceAudioInputId).toBe('yeti-mic-id');
    expect(loaded.voiceEchoCancellation).toBe(false);
    expect(loaded.voiceNoiseSuppression).toBe(false);
    expect(loaded.voiceAutoGainControl).toBe(false);
  });

  it('falls back safely on corrupted settings payloads', () => {
    const cleaned = sanitizeSettings({
      handedness: 'invalid',
      gripToPutt: 'yes',
      walkSpeed: Number.NaN,
      ballColor: 'not-a-color',
      shadowQuality: 'ultra',
      vrOcclusionXray: 'maybe',
      followBall: 'nope',
      touchpadFriendly: 'nope',
      mouseLookSensitivity: Number.NaN,
      sfxVolume: 9,
      ambientVolume: -4,
      musicVolume: Number.NaN,
      spatialVoiceMode: 'invalid',
      voiceMode: 'push-to-talk',
      voiceVadMode: 'bogus',
      voiceVadThreshold: -2,
      voiceAudioInputId: 12345,
      voiceEchoCancellation: 'no',
    });
    expect(cleaned.handedness).toBe('right');
    expect(cleaned.gripToPutt).toBe(false);
    expect(cleaned.walkSpeed).toBe(DEFAULT_SETTINGS.walkSpeed);
    expect(cleaned.ballColor).toBe(DEFAULT_SETTINGS.ballColor);
    expect(cleaned.shadowQuality).toBe(DEFAULT_SETTINGS.shadowQuality);
    expect(cleaned.vrOcclusionXray).toBe(true);
    expect(cleaned.followBall).toBe(DEFAULT_SETTINGS.followBall);
    expect(cleaned.touchpadFriendly).toBe(true);
    expect(cleaned.mouseLookSensitivity).toBe(
      DEFAULT_SETTINGS.mouseLookSensitivity
    );
    expect(cleaned.sfxVolume).toBe(1);
    expect(cleaned.ambientVolume).toBe(0);
    expect(cleaned.musicVolume).toBe(DEFAULT_SETTINGS.musicVolume);
    expect(cleaned.spatialVoiceMode).toBe('spatial');
    expect(cleaned.voiceMode).toBe('voice-activity');
    expect(cleaned.voiceVadMode).toBe('auto');
    expect(cleaned.voiceVadThreshold).toBe(0.001);
    expect(cleaned.voiceAudioInputId).toBe('');
    expect(cleaned.voiceEchoCancellation).toBe(true);
    expect(DEFAULT_SETTINGS.voiceVadMode).toBe('auto');
    expect(DEFAULT_SETTINGS.voiceVadThreshold).toBe(0.01);
    expect(meterPercentToRms(rmsToMeterPercent(0.01))).toBeCloseTo(0.01, 4);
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

  it('supports disabling VR joystick turn, requires strong side push for snap turn, and positions VR ball/spectate snaps accurately', () => {
    // Turn mode 'off' persists cleanly
    expect(sanitizeSettings({ turnMode: 'off' }).turnMode).toBe('off');

    // Snap turn: slight/moderate side deflection while walking forward must NOT fire
    expect(evaluateXrTurnInput(0.45, -0.8, 'snap', 0, false).snapDir).toBe(0);
    expect(evaluateXrTurnInput(0.65, 0.0, 'snap', 0, false).snapDir).toBe(0);
    // Deliberate strong side push engages cleanly and latches
    const snapRight = evaluateXrTurnInput(0.82, 0.05, 'snap', 0, false);
    expect(snapRight.snapDir).toBe(-1);
    expect(snapRight.nextLatched).toBe(true);
    // While latched during cooldown, does not re-trigger
    expect(evaluateXrTurnInput(0.82, 0.05, 'snap', 0.25, true).snapDir).toBe(0);
    // Turn mode 'off' never emits rotation
    expect(evaluateXrTurnInput(1.0, 0, 'off', 0, false)).toEqual({
      snapDir: 0,
      smoothRate: 0,
      nextLatched: false,
    });

    // Ball snap: closer laterally (0.30m) and slightly further from the hole (+0.12m behind ball along -Z aim)
    const rightStand = computeXrBallSnapStand([0, 0, 0], 0, 'right');
    expect(rightStand.standX).toBeCloseTo(-0.3, 4);
    expect(rightStand.standZ).toBeCloseTo(0.12, 4);
    expect(rightStand.desiredWorldYaw).toBeCloseTo(-Math.PI / 2, 4);

    // Roomscale physical walking: small slope/step follows ground; steep drop or void enters flying mode!
    expect(evaluateXrRoomscaleHeight(2.0, 1.8)).toEqual({
      targetFootY: 1.8,
      enterHover: false,
    });
    expect(evaluateXrRoomscaleHeight(2.0, 2.25)).toEqual({
      targetFootY: 2.25,
      enterHover: false,
    });
    expect(evaluateXrRoomscaleHeight(2.0, 0.2)).toEqual({
      targetFootY: 2.0,
      enterHover: true,
    });
    expect(evaluateXrRoomscaleHeight(2.0, null)).toEqual({
      targetFootY: 2.0,
      enterHover: true,
    });

    // Grounded VR smooth-walk flight charge when aiming mostly straight up (< 30° from vertical):
    // Suppresses ground walking, fires ONE subtle vibration hint on the first frame, stays quiet
    // while continuing to hold, and enters flight after XR_FLIGHT_HOLD_DURATION_SEC!
    const steepPitchY = Math.cos((15 * Math.PI) / 180); // 15° from vertical (> cos 30°)
    expect(steepPitchY).toBeGreaterThan(XR_FLIGHT_VERTICAL_CONE_COS);
    const firstHint = evaluateXrFlightCharge(steepPitchY, 0, -0.7, 0.016, 0, false);
    expect(firstHint.suppressGroundMove).toBe(true);
    expect(firstHint.enterHover).toBe(false);
    expect(firstHint.nextHintFired).toBe(true);
    expect(firstHint.hapticIntensity).toBeGreaterThan(0);
    expect(firstHint.hapticIntensity).toBeLessThanOrEqual(0.3);
    expect(firstHint.hapticDurationMs).toBeGreaterThan(0);

    // Subsequent frames while continuing to hold stay suppressed with NO extra pulses
    const heldFrame = evaluateXrFlightCharge(
      steepPitchY,
      0,
      -0.7,
      0.3,
      firstHint.nextHoldSec,
      firstHint.nextHintFired
    );
    expect(heldFrame.suppressGroundMove).toBe(true);
    expect(heldFrame.nextHintFired).toBe(true);
    expect(heldFrame.hapticIntensity).toBe(0);

    // Completing the hold duration enters flight without extra vibration
    const takeoff = evaluateXrFlightCharge(
      steepPitchY,
      0,
      -0.7,
      0.05,
      XR_FLIGHT_HOLD_DURATION_SEC - 0.02,
      true
    );
    expect(takeoff.enterHover).toBe(true);
    expect(takeoff.hapticIntensity).toBe(0);
    expect(takeoff.nextHintFired).toBe(false);

    // Releasing resets hint latch so pushing up again fires a subtle hint once more
    const released = evaluateXrFlightCharge(steepPitchY, 0, 0, 0.1, 0.3, true);
    expect(released.nextHintFired).toBe(false);
    expect(released.suppressGroundMove).toBe(false);

    // Aiming > 30° from vertical (e.g. 45° from vertical) does NOT suppress ground walking
    const shallowPitchY = Math.cos((45 * Math.PI) / 180);
    const walkUp = evaluateXrFlightCharge(shallowPitchY, 0, -0.7, 0.016, 0, false);
    expect(walkUp.suppressGroundMove).toBe(false);
    expect(walkUp.hapticIntensity).toBe(0);
    expect(walkUp.nextHoldSec).toBeGreaterThan(0);

    // Pulling backward while aiming straight up does NOT suppress ground walking or vibrate
    const pullBack = evaluateXrFlightCharge(steepPitchY, 0, 0.7, 0.016, 0, false);
    expect(pullBack.suppressGroundMove).toBe(false);
    expect(pullBack.hapticIntensity).toBe(0);

    // Spectate snap: stands behind (+Z) & off to the open side (+X for right-handed putter),
    // facing mostly toward the hole (-Z) and partly toward the player (-X)
    const spec = computeXrSpectateStand([0, 0, 0], [0, 0, -8], [-0.38, 1.6, 0.14], 'right');
    expect(spec.standZ).toBeGreaterThan(1.5);
    expect(spec.standX).toBeGreaterThan(0.8);
    // Facing vector from desiredWorldYaw: (-sin(yaw), -cos(yaw))
    const lookX = -Math.sin(spec.desiredWorldYaw);
    const lookZ = -Math.cos(spec.desiredWorldYaw);
    expect(lookZ).toBeLessThan(-0.9); // mostly toward the hole (-Z)
    expect(lookX).toBeLessThan(-0.1); // partly angled toward the player (-X)
    expect(lookX).toBeGreaterThan(-0.5);
  });

  it('computes square Desktop Walk-Putting stance with pure local neck turn keeping the putting line centered', () => {
    const ball: [number, number, number] = [0, 0, 0];
    // Aiming straight North (-Z, aimYawRad = 0), cup 6 m ahead
    const rightStance = computeWalkPuttStance(ball, 0, 'right', 6);
    // Right-handed stands squarely on -X (left of shot line, z = 0)
    expect(rightStance.standX).toBeCloseTo(-0.52, 4);
    expect(rightStance.standZ).toBeCloseTo(0, 4);
    // Square to the club (-PI/2) looking directly down at the ball
    expect(rightStance.stanceYaw).toBeCloseTo(-Math.PI / 2, 5);
    expect(rightStance.stancePitch).toBeLessThan(-1.1);

    // Pure local neck turn keeps the entire putting line (ball -> cup) centered along ndcY = 0!
    const qLookUp = computeWalkPuttCameraQuat(
      rightStance,
      0,
      0,
      rightStance.lookUpNeckTurnRad,
      new THREE.Quaternion(),
      new THREE.Euler(0, 0, 0, 'YXZ'),
      new THREE.Quaternion()
    );
    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.08, 220);
    cam.position.set(rightStance.standX, rightStance.eyeOffsetY, rightStance.standZ);
    cam.quaternion.copy(qLookUp);
    cam.updateMatrixWorld(true);
    const midLineNdc = new THREE.Vector3(0, 0.02, -4).project(cam);
    expect(Math.abs(midLineNdc.y)).toBeLessThan(0.03); // putting line passes dead through screen center!

    // Never peeks further than a nearby hole (1.2 m tap-in)
    const shortStance = computeWalkPuttStance(ball, 0, 'right', 1.2);
    expect(shortStance.maxNeckTurnRad).toBeLessThan((40 * Math.PI) / 180);
    expect(Math.abs(shortStance.lookUpNeckTurnRad)).toBeCloseTo(
      shortStance.maxNeckTurnRad,
      5
    );

    // Left-handed mirrors symmetrically (+X stand, +PI/2 yaw, -Y neck turn)
    const leftStance = computeWalkPuttStance(ball, 0, 'left', 6);
    expect(leftStance.standX).toBeCloseTo(-rightStance.standX, 5);
    expect(leftStance.standZ).toBeCloseTo(rightStance.standZ, 5);
    expect(leftStance.stanceYaw).toBeCloseTo(-rightStance.stanceYaw, 5);
    expect(leftStance.stancePitch).toBeCloseTo(rightStance.stancePitch, 5);
    expect(leftStance.lookUpNeckTurnRad).toBeCloseTo(
      -rightStance.lookUpNeckTurnRad,
      5
    );
  });
});
