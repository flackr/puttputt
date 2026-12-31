import type {
  Handedness,
  LocomotionMode,
  MobileSwingMode,
  SpatialVoiceMode,
  TurnMode,
} from './types.ts';

export type ShadowQuality = 'off' | 'low' | 'high';
export type VoiceInputModeSetting = 'voice-activity' | 'open';
export type VoiceVadModeSetting = 'auto' | 'manual';
export type BallPattern =
  | 'solid'
  | 'stripe'
  | 'half'
  | 'gradient'
  | 'pentagons';

export interface BallPatternOption {
  id: BallPattern;
  label: string;
  shortLabel: string;
}

export const BALL_PATTERN_OPTIONS: readonly BallPatternOption[] = [
  { id: 'solid', label: 'Solid', shortLabel: 'Solid' },
  { id: 'stripe', label: 'Stripe', shortLabel: 'Stripe' },
  { id: 'half', label: 'Half & Half', shortLabel: 'Half' },
  { id: 'gradient', label: 'Gradient', shortLabel: 'Grad' },
  { id: 'pentagons', label: 'Pentagon Spots', shortLabel: 'Spots' },
];

export function isValidBallPattern(value: unknown): value is BallPattern {
  return (
    value === 'solid' ||
    value === 'stripe' ||
    value === 'half' ||
    value === 'gradient' ||
    value === 'pentagons'
  );
}

export const MIN_VAD_RMS = 0.001;
export const MAX_VAD_RMS = 0.35;

/** Maps linear RMS (0..0.35) to a perceptual 0..100 slider scale. */
export function rmsToMeterPercent(rms: number): number {
  const norm = Math.max(0, Math.min(1, rms / MAX_VAD_RMS));
  return Math.sqrt(norm) * 100;
}

/** Inverse of `rmsToMeterPercent`: maps 0..100 slider value back to RMS. */
export function meterPercentToRms(percent: number): number {
  const p = Math.max(0, Math.min(100, percent)) / 100;
  return Math.max(MIN_VAD_RMS, Math.min(MAX_VAD_RMS, p * p * MAX_VAD_RMS));
}

export interface UserSettings {
  handedness: Handedness;
  gripToPutt: boolean;
  locomotionMode: LocomotionMode;
  turnMode: TurnMode;
  walkSpeed: number; // m/s for smooth walk (1.5 .. 4.5)
  snapTurnDeg: number; // 30 or 45
  rotateWithMovingPlatform: boolean;
  comfortVignette: boolean;
  shadowQuality: ShadowQuality;
  occlusionFade: boolean;
  vrOcclusionXray: boolean;
  followBall: boolean;
  mobileSwingMode: MobileSwingMode;
  touchpadFriendly: boolean;
  mouseSensitivity: number; // 0.4 .. 2.5
  mouseLookSensitivity: number; // 0.2 .. 2.5
  motionArmLength: number; // virtual pendulum length in meters (0.45 .. 0.9)
  motionSensitivity: number; // 0.5 .. 2.0
  sfxVolume: number; // 0 .. 1
  ambientVolume: number; // 0 .. 1
  musicVolume: number; // 0 .. 1
  voiceMasterVolume: number; // 0 .. 2
  spatialVoiceMode: SpatialVoiceMode;
  voiceMode: VoiceInputModeSetting;
  voiceVadMode: VoiceVadModeSetting;
  voiceVadThreshold: number; // RMS 0.001 .. 0.35
  voiceAudioInputId: string; // '' = System Default
  voiceEchoCancellation: boolean;
  voiceNoiseSuppression: boolean;
  voiceAutoGainControl: boolean;
  ballColor: string;
  /** True once the player explicitly chose a ball color in PuttPutt (overrides Lobby preferred_color default). */
  ballColorCustomized: boolean;
  ballPattern: BallPattern;
  ballSecondaryColor: string;
  avatarColor: string;
}

export interface BallColorPreset {
  name: string;
  hex: string;
}

export const BALL_COLOR_PRESETS: readonly BallColorPreset[] = [
  { name: 'Classic White', hex: '#ffffff' },
  { name: 'Solar Yellow', hex: '#facc15' },
  { name: 'Coral Red', hex: '#ef4444' },
  { name: 'Tangerine', hex: '#fb923c' },
  { name: 'Hot Pink', hex: '#ec4899' },
  { name: 'Sky Blue', hex: '#38bdf8' },
  { name: 'Neon Mint', hex: '#4ade80' },
  { name: 'Royal Purple', hex: '#a855f7' },
];

export const DEFAULT_SETTINGS: UserSettings = {
  handedness: 'right',
  gripToPutt: false,
  locomotionMode: 'smooth_walk',
  turnMode: 'snap',
  walkSpeed: 2.6,
  snapTurnDeg: 45,
  rotateWithMovingPlatform: false,
  comfortVignette: true,
  shadowQuality: 'high',
  occlusionFade: true,
  vrOcclusionXray: true,
  followBall: true,
  mobileSwingMode: 'touch',
  touchpadFriendly: true,
  mouseSensitivity: 1.0,
  mouseLookSensitivity: 1.0,
  motionArmLength: 0.65,
  motionSensitivity: 1.0,
  sfxVolume: 0.8,
  ambientVolume: 0.45,
  musicVolume: 0.35,
  voiceMasterVolume: 1.0,
  spatialVoiceMode: 'spatial',
  voiceMode: 'voice-activity',
  voiceVadMode: 'auto',
  voiceVadThreshold: 0.01,
  voiceAudioInputId: '',
  voiceEchoCancellation: true,
  voiceNoiseSuppression: true,
  voiceAutoGainControl: true,
  ballColor: '#ffffff',
  ballColorCustomized: false,
  ballPattern: 'solid',
  ballSecondaryColor: '#ef4444',
  avatarColor: '#38bdf8',
};

const STORAGE_KEY = 'puttputt:settings:v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function sanitizeSettings(raw: unknown): UserSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    handedness: obj.handedness === 'left' ? 'left' : 'right',
    gripToPutt:
      typeof obj.gripToPutt === 'boolean'
        ? obj.gripToPutt
        : DEFAULT_SETTINGS.gripToPutt,
    locomotionMode:
      obj.locomotionMode === 'teleport' ? 'teleport' : 'smooth_walk',
    turnMode:
      obj.turnMode === 'smooth' || obj.turnMode === 'off'
        ? obj.turnMode
        : 'snap',
    walkSpeed:
      typeof obj.walkSpeed === 'number' && Number.isFinite(obj.walkSpeed)
        ? clamp(obj.walkSpeed, 1.5, 4.5)
        : DEFAULT_SETTINGS.walkSpeed,
    snapTurnDeg: obj.snapTurnDeg === 30 ? 30 : 45,
    rotateWithMovingPlatform:
      typeof obj.rotateWithMovingPlatform === 'boolean'
        ? obj.rotateWithMovingPlatform
        : DEFAULT_SETTINGS.rotateWithMovingPlatform,
    comfortVignette:
      typeof obj.comfortVignette === 'boolean'
        ? obj.comfortVignette
        : DEFAULT_SETTINGS.comfortVignette,
    shadowQuality:
      obj.shadowQuality === 'off' ||
      obj.shadowQuality === 'low' ||
      obj.shadowQuality === 'high'
        ? obj.shadowQuality
        : DEFAULT_SETTINGS.shadowQuality,
    occlusionFade:
      typeof obj.occlusionFade === 'boolean'
        ? obj.occlusionFade
        : DEFAULT_SETTINGS.occlusionFade,
    vrOcclusionXray:
      typeof obj.vrOcclusionXray === 'boolean'
        ? obj.vrOcclusionXray
        : DEFAULT_SETTINGS.vrOcclusionXray,
    followBall:
      typeof obj.followBall === 'boolean'
        ? obj.followBall
        : DEFAULT_SETTINGS.followBall,
    mobileSwingMode: obj.mobileSwingMode === 'motion' ? 'motion' : 'touch',
    touchpadFriendly:
      typeof obj.touchpadFriendly === 'boolean'
        ? obj.touchpadFriendly
        : DEFAULT_SETTINGS.touchpadFriendly,
    mouseSensitivity:
      typeof obj.mouseSensitivity === 'number' &&
      Number.isFinite(obj.mouseSensitivity)
        ? clamp(obj.mouseSensitivity, 0.4, 2.5)
        : DEFAULT_SETTINGS.mouseSensitivity,
    mouseLookSensitivity:
      typeof obj.mouseLookSensitivity === 'number' &&
      Number.isFinite(obj.mouseLookSensitivity)
        ? clamp(obj.mouseLookSensitivity, 0.2, 2.5)
        : DEFAULT_SETTINGS.mouseLookSensitivity,
    motionArmLength:
      typeof obj.motionArmLength === 'number' &&
      Number.isFinite(obj.motionArmLength)
        ? clamp(obj.motionArmLength, 0.45, 0.9)
        : DEFAULT_SETTINGS.motionArmLength,
    motionSensitivity:
      typeof obj.motionSensitivity === 'number' &&
      Number.isFinite(obj.motionSensitivity)
        ? clamp(obj.motionSensitivity, 0.5, 2.0)
        : DEFAULT_SETTINGS.motionSensitivity,
    sfxVolume:
      typeof obj.sfxVolume === 'number' && Number.isFinite(obj.sfxVolume)
        ? clamp(obj.sfxVolume, 0, 1)
        : DEFAULT_SETTINGS.sfxVolume,
    ambientVolume:
      typeof obj.ambientVolume === 'number' && Number.isFinite(obj.ambientVolume)
        ? clamp(obj.ambientVolume, 0, 1)
        : DEFAULT_SETTINGS.ambientVolume,
    musicVolume:
      typeof obj.musicVolume === 'number' && Number.isFinite(obj.musicVolume)
        ? clamp(obj.musicVolume, 0, 1)
        : DEFAULT_SETTINGS.musicVolume,
    voiceMasterVolume:
      typeof obj.voiceMasterVolume === 'number' &&
      Number.isFinite(obj.voiceMasterVolume)
        ? clamp(obj.voiceMasterVolume, 0, 2)
        : DEFAULT_SETTINGS.voiceMasterVolume,
    spatialVoiceMode:
      obj.spatialVoiceMode === 'global' ? 'global' : 'spatial',
    voiceMode: obj.voiceMode === 'open' ? 'open' : 'voice-activity',
    voiceVadMode: obj.voiceVadMode === 'manual' ? 'manual' : 'auto',
    voiceVadThreshold:
      typeof obj.voiceVadThreshold === 'number' &&
      Number.isFinite(obj.voiceVadThreshold)
        ? clamp(obj.voiceVadThreshold, MIN_VAD_RMS, MAX_VAD_RMS)
        : DEFAULT_SETTINGS.voiceVadThreshold,
    voiceAudioInputId:
      typeof obj.voiceAudioInputId === 'string'
        ? obj.voiceAudioInputId.trim()
        : DEFAULT_SETTINGS.voiceAudioInputId,
    voiceEchoCancellation:
      typeof obj.voiceEchoCancellation === 'boolean'
        ? obj.voiceEchoCancellation
        : DEFAULT_SETTINGS.voiceEchoCancellation,
    voiceNoiseSuppression:
      typeof obj.voiceNoiseSuppression === 'boolean'
        ? obj.voiceNoiseSuppression
        : DEFAULT_SETTINGS.voiceNoiseSuppression,
    voiceAutoGainControl:
      typeof obj.voiceAutoGainControl === 'boolean'
        ? obj.voiceAutoGainControl
        : DEFAULT_SETTINGS.voiceAutoGainControl,
    ballColor:
      typeof obj.ballColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(obj.ballColor)
        ? obj.ballColor
        : DEFAULT_SETTINGS.ballColor,
    ballColorCustomized:
      typeof obj.ballColorCustomized === 'boolean'
        ? obj.ballColorCustomized
        : typeof obj.ballColor === 'string' &&
            /^#[0-9a-fA-F]{6}$/.test(obj.ballColor) &&
            obj.ballColor.toLowerCase() !==
              DEFAULT_SETTINGS.ballColor.toLowerCase(),
    ballPattern: isValidBallPattern(obj.ballPattern)
      ? obj.ballPattern
      : DEFAULT_SETTINGS.ballPattern,
    ballSecondaryColor:
      typeof obj.ballSecondaryColor === 'string' &&
      /^#[0-9a-fA-F]{6}$/.test(obj.ballSecondaryColor)
        ? obj.ballSecondaryColor
        : DEFAULT_SETTINGS.ballSecondaryColor,
    avatarColor:
      typeof obj.avatarColor === 'string' &&
      /^#[0-9a-fA-F]{6}$/.test(obj.avatarColor)
        ? obj.avatarColor
        : DEFAULT_SETTINGS.avatarColor,
  };
}

export function applyLobbyProfileDefaultsToSettings(
  settings: UserSettings,
  user: { preferred_color?: string | null } | null | undefined
): { settings: UserSettings; changed: boolean } {
  const raw =
    typeof user?.preferred_color === 'string'
      ? user.preferred_color.trim()
      : '';
  if (!/^#[0-9a-fA-F]{6}$/.test(raw)) {
    return { settings, changed: false };
  }
  const preferred = raw.toLowerCase();
  const nextAvatarColor = preferred;
  const nextBallColor = settings.ballColorCustomized
    ? settings.ballColor
    : preferred;
  if (
    nextAvatarColor === settings.avatarColor.toLowerCase() &&
    nextBallColor.toLowerCase() === settings.ballColor.toLowerCase()
  ) {
    return { settings, changed: false };
  }
  return {
    settings: {
      ...settings,
      avatarColor: nextAvatarColor,
      ballColor: nextBallColor,
    },
    changed: true,
  };
}

export function loadSettings(storage?: StorageLike | null): UserSettings {
  const store =
    storage ??
    (typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? globalThis.localStorage
      : null);
  if (!store) {
    return { ...DEFAULT_SETTINGS };
  }
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(
  settings: UserSettings,
  storage?: StorageLike | null
): void {
  const store =
    storage ??
    (typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? globalThis.localStorage
      : null);
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(sanitizeSettings(settings)));
  } catch {
    // Ignore quota / privacy mode storage errors
  }
}
