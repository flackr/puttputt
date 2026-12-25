import type { CourseThemeId, EnvironmentConfig } from '../course/schema.ts';
import type { CompiledWaterAudioSource } from '../course/water-builder.ts';

export type SoundscapeThemeId =
  | 'coastal'
  | 'alpine'
  | 'sunset_desert'
  | 'midnight_neon';

export interface SoundscapeChord {
  /** MIDI note numbers for warm pad / arpeggio harmony */
  notes: readonly number[];
  /** Optional gentle melodic tones (MIDI) that fit over this chord */
  melody: readonly number[];
}

export interface SoundscapeProfile {
  id: SoundscapeThemeId;
  /** Beats per minute (kept slow & relaxing: 60–72 BPM) */
  bpm: number;
  /** Base low-pass filter cutoff for warm musical voices (Hz) */
  musicFilterHz: number;
  /** Ambient wind/surf filter frequency center (Hz) */
  windCenterHz: number;
  /** Ambient wind filter type */
  windFilterType: 'lowpass' | 'bandpass';
  /** Ambient wind filter Q */
  windQ: number;
  /** Slow LFO frequency (Hz) for gentle surf/wind swells */
  windLfoHz: number;
  /** Wind swell modulation depth (Hz) */
  windLfoDepthHz: number;
  /** Base gain of the continuous breeze/surf bed */
  windGain: number;
  /** Prevailing horizontal unit wind travel vector [x, z] for directional tuning */
  windDirection: readonly [number, number];
  /** Occasional distant bird chirps enabled */
  hasBirds: boolean;
  /** Average interval between bird calls (seconds) */
  birdIntervalSec: number;
  /** Gentle evening crickets enabled */
  hasCrickets: boolean;
  /** Average interval between cricket trills (seconds) */
  cricketIntervalSec: number;
  /** Chord progression looped softly */
  chords: readonly SoundscapeChord[];
}

export const SOUNDSCAPE_PROFILES: Record<SoundscapeThemeId, SoundscapeProfile> =
  {
    coastal: {
      id: 'coastal',
      bpm: 66,
      musicFilterHz: 1350,
      windCenterHz: 320,
      windFilterType: 'lowpass',
      windQ: 0.7,
      windLfoHz: 0.105, // ~9.5 s gentle ocean surf swell
      windLfoDepthHz: 150,
      windGain: 0.2,
      windDirection: [0.766, -0.643],
      hasBirds: true,
      birdIntervalSec: 6.5,
      hasCrickets: false,
      cricketIntervalSec: 99,
      // Warm sunlit Fmaj9 -> Dm9 -> Bbmaj7 -> C6/9
      chords: [
        { notes: [53, 57, 60, 64, 67], melody: [72, 74, 76, 79, 81] },
        { notes: [50, 57, 60, 64, 65], melody: [69, 72, 74, 76, 77] },
        { notes: [46, 53, 57, 60, 62], melody: [69, 72, 74, 77, 81] },
        { notes: [48, 55, 57, 62, 64], melody: [72, 74, 76, 79, 84] },
      ],
    },
    alpine: {
      id: 'alpine',
      bpm: 60,
      musicFilterHz: 1650,
      windCenterHz: 480,
      windFilterType: 'bandpass',
      windQ: 1.15,
      windLfoHz: 0.075, // ~13 s airy mountain breeze
      windLfoDepthHz: 210,
      windGain: 0.17,
      windDirection: [-0.866, 0.5],
      hasBirds: true,
      birdIntervalSec: 11.5,
      hasCrickets: false,
      cricketIntervalSec: 99,
      // Serene Dmaj9 -> Bm7 -> Gmaj7 -> Asus4
      chords: [
        { notes: [50, 57, 61, 64, 66], melody: [74, 76, 78, 81, 83] },
        { notes: [47, 54, 57, 61, 62], melody: [71, 74, 76, 78, 81] },
        { notes: [43, 50, 54, 59, 62], melody: [71, 74, 76, 78, 83] },
        { notes: [45, 52, 57, 62, 64], melody: [73, 74, 76, 81, 86] },
      ],
    },
    sunset_desert: {
      id: 'sunset_desert',
      bpm: 64,
      musicFilterHz: 1150,
      windCenterHz: 270,
      windFilterType: 'lowpass',
      windQ: 0.9,
      windLfoHz: 0.085,
      windLfoDepthHz: 115,
      windGain: 0.15,
      windDirection: [0.94, 0.342],
      hasBirds: true,
      birdIntervalSec: 10.0,
      hasCrickets: true,
      cricketIntervalSec: 3.6,
      // Warm dusk Em9 -> Cmaj7 -> Gmaj9 -> Dsus2
      chords: [
        { notes: [52, 59, 62, 66, 67], melody: [71, 74, 76, 78, 79] },
        { notes: [48, 55, 59, 62, 64], melody: [71, 72, 74, 76, 79] },
        { notes: [43, 50, 55, 59, 62], melody: [71, 74, 76, 79, 83] },
        { notes: [50, 57, 62, 64, 66], melody: [74, 76, 78, 81, 83] },
      ],
    },
    midnight_neon: {
      id: 'midnight_neon',
      bpm: 70,
      musicFilterHz: 960,
      windCenterHz: 230,
      windFilterType: 'lowpass',
      windQ: 0.8,
      windLfoHz: 0.09,
      windLfoDepthHz: 85,
      windGain: 0.12,
      windDirection: [-0.5, -0.866],
      hasBirds: false,
      birdIntervalSec: 99,
      hasCrickets: true,
      cricketIntervalSec: 3.2,
      // Chill night lounge Am9 -> Fmaj7 -> Dm9 -> Em7
      chords: [
        { notes: [45, 52, 55, 59, 60], melody: [69, 71, 72, 76, 79] },
        { notes: [41, 48, 52, 55, 57], melody: [67, 69, 72, 76, 79] },
        { notes: [50, 57, 60, 64, 65], melody: [69, 72, 74, 76, 81] },
        { notes: [52, 55, 59, 62, 64], melody: [71, 72, 74, 76, 79] },
      ],
    },
  };

/**
 * Resolves a course theme + optional environment metadata into a concrete
 * soundscape profile (handles `custom` courses by inspecting weather & sky).
 */
export function resolveSoundscapeTheme(
  theme: CourseThemeId | undefined,
  environment?: Partial<EnvironmentConfig>
): SoundscapeThemeId {
  if (
    theme === 'coastal' ||
    theme === 'alpine' ||
    theme === 'sunset_desert' ||
    theme === 'midnight_neon'
  ) {
    return theme;
  }
  if (environment?.weather === 'snow') {
    return 'alpine';
  }
  const sky = (environment?.skyTopColor ?? '').toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(sky)) {
    const r = parseInt(sky.slice(1, 3), 16);
    const g = parseInt(sky.slice(3, 5), 16);
    const b = parseInt(sky.slice(5, 7), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (luminance < 0.22) return 'midnight_neon';
    if (r > b + 35 && g < r - 10) return 'sunset_desert';
  }
  return 'coastal';
}

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export interface WindAlignmentTuning {
  /** Modulated filter cutoff/center frequency (Hz) */
  filterHz: number;
  /** Modulated filter Q resonance */
  filterQ: number;
  /** Subtle stereo pan bias (-0.28..+0.28) favoring the upwind ear */
  pan: number;
}

/**
 * Computes how prevailing wind timbre and subtle ear balance shift as the
 * listener turns their head relative to the wind travel direction:
 * - Facing into the wind: slightly brighter, crisp rush.
 * - Crosswind (side-on across the ears): highest whistle pitch & subtle Q lift,
 *   gently leaning toward the upwind ear while still surrounding the listener.
 * - Back to the wind: warmer, sheltered tone.
 */
export function computeWindAlignmentTuning(
  forwardX: number,
  forwardZ: number,
  windDirX: number,
  windDirZ: number,
  baseHz: number,
  baseQ: number
): WindAlignmentTuning {
  const fLen = Math.hypot(forwardX, forwardZ);
  const wLen = Math.hypot(windDirX, windDirZ);
  if (fLen < 1e-5 || wLen < 1e-5) {
    return { filterHz: baseHz, filterQ: baseQ, pan: 0 };
  }
  const fx = forwardX / fLen;
  const fz = forwardZ / fLen;
  const wx = windDirX / wLen;
  const wz = windDirZ / wLen;

  // Listener horizontal right vector (forward × +Y)
  const rx = -fz;
  const rz = fx;

  // facingDot: -1 looking straight into wind, +1 wind at back, 0 side-on crosswind
  const facingDot = Math.max(-1, Math.min(1, fx * wx + fz * wz));
  const crosswind = Math.sqrt(Math.max(0, 1 - facingDot * facingDot));
  // Upwind side (-1 left ear, +1 right ear)
  const upwindRight = -(rx * wx + rz * wz);

  const freqFactor = 1.0 - 0.16 * facingDot + 0.24 * crosswind;
  const filterHz = Math.max(110, baseHz * freqFactor);
  const filterQ = Math.max(
    0.45,
    baseQ + 0.55 * crosswind - 0.12 * Math.max(0, facingDot)
  );
  const pan = Math.max(-0.28, Math.min(0.28, upwindRight * 0.26));
  return { filterHz, filterQ, pan };
}

/**
 * Picks a 3D world position around `listenerPos` at an azimuth well-separated
 * from `previousAzimuth` so consecutive nature calls come from distinct places.
 */
export function pickSpatialAmbientLocation(
  listenerPos: readonly [number, number, number],
  minRadius: number,
  maxRadius: number,
  minHeightOffset: number,
  maxHeightOffset: number,
  previousAzimuth: number | null,
  rand: () => number = Math.random
): { position: [number, number, number]; azimuth: number } {
  let azimuth = rand() * Math.PI * 2;
  if (previousAzimuth !== null) {
    // Shift at least ~60 deg away from previous call so spatial motion is vivid
    const minDelta = Math.PI / 3;
    const span = Math.PI * 2 - minDelta * 2;
    azimuth = (previousAzimuth + minDelta + rand() * span) % (Math.PI * 2);
  }
  const radius = minRadius + rand() * (maxRadius - minRadius);
  const yOff = minHeightOffset + rand() * (maxHeightOffset - minHeightOffset);
  return {
    position: [
      listenerPos[0] + Math.cos(azimuth) * radius,
      listenerPos[1] + yOff,
      listenerPos[2] + Math.sin(azimuth) * radius,
    ],
    azimuth,
  };
}

/**
 * Generates a seamless 4-second pink-noise AudioBuffer (Paul Kellet's filter)
 * with crossfaded loop boundaries so continuous wind/surf never clicks.
 */
function createPinkNoiseBuffer(ctx: AudioContext): AudioBuffer {
  const durationSec = 4.0;
  const length = Math.floor(ctx.sampleRate * durationSec);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const out = buffer.getChannelData(ch);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.045;
      b6 = white * 0.115926;
      out[i] = Math.max(-0.95, Math.min(0.95, pink));
    }
    // Crossfade last 0.15s with start so loop boundary is completely seamless
    const fadeSamples = Math.min(Math.floor(ctx.sampleRate * 0.15), length >> 2);
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const tailIdx = length - fadeSamples + i;
      out[tailIdx] = out[tailIdx] * (1 - t) + out[i] * t;
    }
  }
  return buffer;
}

/**
 * Procedural Web Audio background music & ambient nature soundscape engine.
 *
 * - Runs completely offline with zero audio asset downloads.
 * - Adapts seamlessly to each course theme (Coastal surf & songbirds, Alpine
 *   wind & crystal piano, Sunset Canyon desert breeze & twilight crickets,
 *   Midnight lounge & evening crickets).
 * - Independent `ambientVolume` and `musicVolume` buses with smooth ramping so
 *   players can tailor background audio without distracting from voice or putts.
 */
export class AmbientSoundscape {
  private ctx: AudioContext | null = null;
  private ambientBus: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private musicFilter: BiquadFilterNode | null = null;
  private delaySend: GainNode | null = null;

  // Continuous ambient wind/surf graph
  private noiseBuffer: AudioBuffer | null = null;
  private windSource: AudioBufferSourceNode | null = null;
  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private windPanner: StereoPannerNode | null = null;
  private windLfo: OscillatorNode | null = null;
  private windLfoGain: GainNode | null = null;

  // Positional 3D flowing-water & waterfall audio emitters
  private waterSourceSpecs: CompiledWaterAudioSource[] = [];
  private activeWaterNodes: Array<{
    source: AudioBufferSourceNode;
    filter: BiquadFilterNode;
    gain: GainNode;
    panner: AudioNode;
  }> = [];

  private theme: SoundscapeThemeId = 'coastal';
  private ambientVolume = 0.45;
  private musicVolume = 0.35;
  private unlocked = false;
  private pageHidden = false;
  private schedulerId: number | null = null;

  // Spatial listener state (updated ~30 Hz with zero allocations)
  private readonly listenerPos: [number, number, number] = [0, 1.6, 0];
  private readonly listenerForward: [number, number, number] = [0, 0, -1];
  private readonly listenerUp: [number, number, number] = [0, 1, 0];
  private lastListenerTickMs = 0;

  // Generative music & nature scheduling state (audio-clock seconds)
  private nextStepTime = 0;
  private stepIndex = 0;
  private chordIndex = 0;
  private lastMelodyIdx = 2;
  private nextBirdTime = 0;
  private nextCricketTime = 0;
  private lastBirdAzimuth: number | null = null;
  private lastCricketAzimuth: number | null = null;

  private readonly onUserGesture = (): void => {
    this.unlock();
  };

  private readonly onVisibilityChange = (): void => {
    if (typeof document === 'undefined') return;
    this.pageHidden = document.hidden;
    this.syncAudioActivity();
  };

  constructor(initial?: {
    theme?: SoundscapeThemeId;
    ambientVolume?: number;
    musicVolume?: number;
  }) {
    if (initial?.theme) this.theme = initial.theme;
    if (typeof initial?.ambientVolume === 'number') {
      this.ambientVolume = Math.max(0, Math.min(1, initial.ambientVolume));
    }
    if (typeof initial?.musicVolume === 'number') {
      this.musicVolume = Math.max(0, Math.min(1, initial.musicVolume));
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('pointerdown', this.onUserGesture, {
        passive: true,
      });
      window.addEventListener('keydown', this.onUserGesture, { passive: true });
      window.addEventListener('touchstart', this.onUserGesture, {
        passive: true,
      });
    }
    if (typeof document !== 'undefined') {
      this.pageHidden = document.hidden;
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  /**
   * Unlocks/starts the Web Audio graph on the first user gesture (or XR entry).
   */
  unlock(): void {
    if (typeof window === 'undefined') return;
    this.unlocked = true;
    if (this.ambientVolume <= 0.001 && this.musicVolume <= 0.001) {
      return;
    }
    this.ensureGraph();
    this.syncAudioActivity();
  }

  setAmbientVolume(volume: number): void {
    this.ambientVolume = Math.max(0, Math.min(1, volume));
    if (this.unlocked && this.ambientVolume > 0.001) {
      this.ensureGraph();
    }
    this.applyBusGains();
    this.syncAudioActivity();
  }

  setMusicVolume(volume: number): void {
    this.musicVolume = Math.max(0, Math.min(1, volume));
    if (this.unlocked && this.musicVolume > 0.001) {
      this.ensureGraph();
    }
    this.applyBusGains();
    this.syncAudioActivity();
  }

  setTheme(
    theme: CourseThemeId | undefined,
    environment?: Partial<EnvironmentConfig>
  ): void {
    const resolved = resolveSoundscapeTheme(theme, environment);
    if (resolved === this.theme) return;
    this.theme = resolved;
    this.chordIndex = 0;
    this.stepIndex = 0;
    this.applyThemeParams();
    if (this.ctx) {
      const now = this.ctx.currentTime;
      const profile = SOUNDSCAPE_PROFILES[this.theme];
      this.nextBirdTime = now + 2.0 + Math.random() * profile.birdIntervalSec;
      this.nextCricketTime =
        now + 1.5 + Math.random() * profile.cricketIntervalSec;
    }
  }

  getTheme(): SoundscapeThemeId {
    return this.theme;
  }

  /**
   * Configures positional 3D Web Audio emitters for flowing rivers, rapids, and
   * waterfalls on the active hole. Still ponds/canals (flowSpeed <= 0.15) stay silent.
   */
  setWaterSources(sources: readonly CompiledWaterAudioSource[]): void {
    const filtered = sources
      .filter((s) => s.flowSpeed > 0.15)
      .sort((a, b) => {
        if (a.isWaterfall !== b.isWaterfall) return a.isWaterfall ? -1 : 1;
        return b.flowSpeed - a.flowSpeed;
      })
      .slice(0, 5);
    this.waterSourceSpecs = filtered.map((s) => ({
      position: [s.position[0], s.position[1], s.position[2]],
      flowSpeed: s.flowSpeed,
      isWaterfall: s.isWaterfall,
      width: s.width,
      ...(s.material ? { material: s.material } : {}),
    }));
    this.rebuildWaterSourceNodes();
  }

  private clearWaterSourceNodes(): void {
    for (const node of this.activeWaterNodes) {
      try {
        node.source.stop();
      } catch {
        // Ignore already stopped
      }
      try {
        node.source.disconnect();
        node.filter.disconnect();
        node.gain.disconnect();
        node.panner.disconnect();
      } catch {
        // Ignore already disconnected
      }
    }
    this.activeWaterNodes = [];
  }

  private rebuildWaterSourceNodes(): void {
    this.clearWaterSourceNodes();
    if (
      !this.ctx ||
      !this.ambientBus ||
      !this.noiseBuffer ||
      this.waterSourceSpecs.length === 0
    ) {
      return;
    }
    const ctx = this.ctx;
    const bufDur = this.noiseBuffer.duration || 4.0;
    for (let i = 0; i < this.waterSourceSpecs.length; i++) {
      const spec = this.waterSourceSpecs[i];
      const source = ctx.createBufferSource();
      source.buffer = this.noiseBuffer;
      source.loop = true;

      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      const isLava = spec.material === 'lava';
      if (isLava) {
        // Deep volcanic molten rumble & viscous bubbling simmer
        filter.type = 'lowpass';
        filter.frequency.value = spec.isWaterfall
          ? Math.min(540, 260 + spec.flowSpeed * 42)
          : Math.min(340, 150 + spec.flowSpeed * 38);
        filter.Q.value = 1.1;
        gain.gain.value = spec.isWaterfall
          ? Math.min(0.42, 0.18 + spec.flowSpeed * 0.045)
          : Math.min(0.26, 0.08 + spec.flowSpeed * 0.035);
      } else if (spec.isWaterfall) {
        filter.type = 'lowpass';
        filter.frequency.value = Math.min(2600, 1250 + spec.flowSpeed * 140);
        filter.Q.value = 0.65;
        gain.gain.value = Math.min(0.46, 0.18 + spec.flowSpeed * 0.055);
      } else {
        filter.type = 'bandpass';
        filter.frequency.value = Math.min(1850, 620 + spec.flowSpeed * 220);
        filter.Q.value = 0.9;
        gain.gain.value = Math.min(0.28, 0.06 + spec.flowSpeed * 0.045);
      }

      const refDist = spec.isWaterfall ? 2.6 : 1.7;
      const maxDist = spec.isWaterfall ? 28 : 18;
      const rolloff = spec.isWaterfall ? 1.15 : 1.35;
      const panner = this.createWorldPanner(
        ctx,
        spec.position,
        refDist,
        maxDist,
        rolloff
      );

      source
        .connect(filter)
        .connect(gain)
        .connect(panner)
        .connect(this.ambientBus);
      source.start(0, (i * 0.73) % bufDur);
      this.activeWaterNodes.push({ source, filter, gain, panner });
    }
  }

  /**
   * Updates the Web Audio 3D listener pose (~30 Hz) so world-placed nature
   * sounds (birds, crickets) pan realistically as you turn your head, and
   * modulates continuous wind tone based on your alignment with wind direction.
   */
  updateListener(
    nowMs: number,
    position: readonly [number, number, number],
    forward: readonly [number, number, number],
    up: readonly [number, number, number]
  ): void {
    this.listenerPos[0] = position[0];
    this.listenerPos[1] = position[1];
    this.listenerPos[2] = position[2];
    this.listenerForward[0] = forward[0];
    this.listenerForward[1] = forward[1];
    this.listenerForward[2] = forward[2];
    this.listenerUp[0] = up[0];
    this.listenerUp[1] = up[1];
    this.listenerUp[2] = up[2];

    if (!this.ctx || this.ctx.state !== 'running') return;
    if (nowMs - this.lastListenerTickMs < 33) return;
    this.lastListenerTickMs = nowMs;

    this.applyListenerPoseToContext();
    this.applyWindAlignmentTuning();
  }

  private applyListenerPoseToContext(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const listener = ctx.listener;
    const now = ctx.currentTime;
    const [px, py, pz] = this.listenerPos;
    const [fx, fy, fz] = this.listenerForward;
    const [ux, uy, uz] = this.listenerUp;

    if (listener.positionX && listener.forwardX && listener.upX) {
      listener.positionX.setTargetAtTime(px, now, 0.03);
      listener.positionY.setTargetAtTime(py, now, 0.03);
      listener.positionZ.setTargetAtTime(pz, now, 0.03);
      listener.forwardX.setTargetAtTime(fx, now, 0.03);
      listener.forwardY.setTargetAtTime(fy, now, 0.03);
      listener.forwardZ.setTargetAtTime(fz, now, 0.03);
      listener.upX.setTargetAtTime(ux, now, 0.03);
      listener.upY.setTargetAtTime(uy, now, 0.03);
      listener.upZ.setTargetAtTime(uz, now, 0.03);
    } else if (
      typeof listener.setPosition === 'function' &&
      typeof listener.setOrientation === 'function'
    ) {
      listener.setPosition(px, py, pz);
      listener.setOrientation(fx, fy, fz, ux, uy, uz);
    }
  }

  private applyWindAlignmentTuning(): void {
    if (!this.ctx || !this.windFilter) return;
    const now = this.ctx.currentTime;
    const p = SOUNDSCAPE_PROFILES[this.theme];
    const tuning = computeWindAlignmentTuning(
      this.listenerForward[0],
      this.listenerForward[2],
      p.windDirection[0],
      p.windDirection[1],
      p.windCenterHz,
      p.windQ
    );
    this.windFilter.frequency.setTargetAtTime(tuning.filterHz, now, 0.16);
    this.windFilter.Q.setTargetAtTime(tuning.filterQ, now, 0.16);
    if (this.windPanner) {
      this.windPanner.pan.setTargetAtTime(tuning.pan, now, 0.16);
    }
  }

  private ensureGraph(): void {
    if (this.ctx || typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    this.ctx = ctx;

    // Master buses (scaled modestly so voice chat & putting SFX always stay clear)
    const ambientBus = ctx.createGain();
    ambientBus.gain.value = this.ambientVolume * 0.42;
    ambientBus.connect(ctx.destination);
    this.ambientBus = ambientBus;

    const musicBus = ctx.createGain();
    musicBus.gain.value = this.musicVolume * 0.34;
    musicBus.connect(ctx.destination);
    this.musicBus = musicBus;

    // Warm shared filter + subtle stereo echo for relaxing spatial depth
    const musicFilter = ctx.createBiquadFilter();
    musicFilter.type = 'lowpass';
    musicFilter.frequency.value = SOUNDSCAPE_PROFILES[this.theme].musicFilterHz;
    musicFilter.Q.value = 0.6;
    musicFilter.connect(musicBus);
    this.musicFilter = musicFilter;

    const delayL = ctx.createDelay(1.0);
    const delayR = ctx.createDelay(1.0);
    delayL.delayTime.value = 0.38;
    delayR.delayTime.value = 0.54;
    const fbL = ctx.createGain();
    const fbR = ctx.createGain();
    fbL.gain.value = 0.28;
    fbR.gain.value = 0.24;
    const delayFilter = ctx.createBiquadFilter();
    delayFilter.type = 'lowpass';
    delayFilter.frequency.value = 950;
    const delaySend = ctx.createGain();
    delaySend.gain.value = 0.32;
    this.delaySend = delaySend;

    // Cross-coupled gentle echo
    delaySend.connect(delayFilter);
    delayFilter.connect(delayL);
    delayFilter.connect(delayR);
    delayL.connect(fbL).connect(delayR);
    delayR.connect(fbR).connect(delayL);
    delayL.connect(musicBus);
    delayR.connect(musicBus);

    // Continuous pink-noise wind / ocean-breeze bed
    const noiseBuf = createPinkNoiseBuffer(ctx);
    this.noiseBuffer = noiseBuf;
    const windSource = ctx.createBufferSource();
    windSource.buffer = noiseBuf;
    windSource.loop = true;

    const windFilter = ctx.createBiquadFilter();
    const windGain = ctx.createGain();

    const windLfo = ctx.createOscillator();
    windLfo.type = 'sine';
    const windLfoGain = ctx.createGain();
    windLfo.connect(windLfoGain).connect(windFilter.frequency);

    if (typeof ctx.createStereoPanner === 'function') {
      const windPanner = ctx.createStereoPanner();
      windSource
        .connect(windFilter)
        .connect(windGain)
        .connect(windPanner)
        .connect(ambientBus);
      this.windPanner = windPanner;
    } else {
      windSource.connect(windFilter).connect(windGain).connect(ambientBus);
      this.windPanner = null;
    }
    windSource.start();
    windLfo.start();

    this.windSource = windSource;
    this.windFilter = windFilter;
    this.windGain = windGain;
    this.windLfo = windLfo;
    this.windLfoGain = windLfoGain;

    this.applyThemeParams();
    this.applyListenerPoseToContext();
    this.rebuildWaterSourceNodes();

    const now = ctx.currentTime;
    const profile = SOUNDSCAPE_PROFILES[this.theme];
    this.nextStepTime = now + 0.5;
    this.nextBirdTime = now + 2.5 + Math.random() * profile.birdIntervalSec;
    this.nextCricketTime =
      now + 1.8 + Math.random() * profile.cricketIntervalSec;

    this.schedulerId = window.setInterval(() => {
      this.scheduleTick();
    }, 320);
  }

  private applyBusGains(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.ambientBus) {
      this.ambientBus.gain.setTargetAtTime(
        this.ambientVolume * 0.42,
        now,
        0.12
      );
    }
    if (this.musicBus) {
      this.musicBus.gain.setTargetAtTime(this.musicVolume * 0.34, now, 0.12);
    }
  }

  private applyThemeParams(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const p = SOUNDSCAPE_PROFILES[this.theme];

    if (this.musicFilter) {
      this.musicFilter.frequency.setTargetAtTime(p.musicFilterHz, now, 0.6);
    }
    if (this.windFilter && this.windGain && this.windLfo && this.windLfoGain) {
      this.windFilter.type = p.windFilterType;
      this.windGain.gain.setTargetAtTime(p.windGain, now, 0.8);
      this.windLfo.frequency.setTargetAtTime(p.windLfoHz, now, 0.8);
      this.windLfoGain.gain.setTargetAtTime(p.windLfoDepthHz, now, 0.8);
      this.applyWindAlignmentTuning();
    }
  }

  private syncAudioActivity(): void {
    if (!this.ctx) return;
    const shouldPlay =
      this.unlocked &&
      !this.pageHidden &&
      (this.ambientVolume > 0.001 || this.musicVolume > 0.001);

    if (shouldPlay && this.ctx.state === 'suspended') {
      void this.ctx
        .resume()
        .then(() => {
          if (!this.ctx) return;
          const now = this.ctx.currentTime;
          if (this.nextStepTime < now) {
            this.nextStepTime = now + 0.25;
          }
          if (this.nextBirdTime < now) {
            this.nextBirdTime = now + 2.5;
          }
          if (this.nextCricketTime < now) {
            this.nextCricketTime = now + 1.8;
          }
        })
        .catch(() => {});
    } else if (!shouldPlay && this.ctx.state === 'running') {
      void this.ctx.suspend().catch(() => {});
    }
  }

  private scheduleTick(): void {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || this.pageHidden) return;

    const now = ctx.currentTime;
    const lookahead = now + 0.75;
    const profile = SOUNDSCAPE_PROFILES[this.theme];

    // 1. Subtle generative ambient music (eighth-note grid at slow BPM)
    if (this.musicVolume > 0.001) {
      const stepDur = 60 / profile.bpm / 2; // 8th note (~0.42–0.50 s)
      if (this.nextStepTime < now - 0.5) {
        this.nextStepTime = now + 0.15;
      }
      while (this.nextStepTime < lookahead) {
        this.scheduleMusicStep(ctx, profile, this.nextStepTime);
        this.nextStepTime += stepDur;
      }
    } else {
      this.nextStepTime = now + 0.5;
    }

    // 2. Subtle natural ambient accents (distant birds & evening crickets)
    if (this.ambientVolume > 0.001) {
      if (profile.hasBirds && now >= this.nextBirdTime - 0.3) {
        const t = Math.max(now + 0.05, this.nextBirdTime);
        this.scheduleBirdCall(ctx, t, this.theme === 'sunset_desert');
        const jitter = 0.55 + Math.random() * 1.1;
        this.nextBirdTime = t + profile.birdIntervalSec * jitter;
      }
      if (profile.hasCrickets && now >= this.nextCricketTime - 0.3) {
        const t = Math.max(now + 0.05, this.nextCricketTime);
        this.scheduleCricketTrill(ctx, t);
        const jitter = 0.5 + Math.random() * 1.1;
        this.nextCricketTime = t + profile.cricketIntervalSec * jitter;
      }
    }
  }

  private scheduleMusicStep(
    ctx: AudioContext,
    profile: SoundscapeProfile,
    time: number
  ): void {
    const stepsPerChord = 16; // 2 bars of 4/4 per chord
    const stepInChord = this.stepIndex % stepsPerChord;
    if (stepInChord === 0) {
      this.chordIndex = (this.chordIndex + 1) % profile.chords.length;
    }
    const chord = profile.chords[this.chordIndex];

    // On downbeat of each 2-bar chord: soft, lightly rolled acoustic chord strum
    // (gentle short-decay plucks instead of long sustained drone notes)
    if (stepInChord === 0) {
      const chordVoicing = [chord.notes[0], chord.notes[2], chord.notes[3]];
      for (let i = 0; i < chordVoicing.length; i++) {
        const strumOffset = i * 0.055;
        const pan = -0.25 + i * 0.25;
        this.playPluckVoice(
          ctx,
          midiToHz(chordVoicing[i]),
          time + strumOffset,
          1.35,
          0.055,
          pan
        );
      }
    }

    // Gentle mid-bar bass root pluck on step 8 occasionally
    if (stepInChord === 8 && Math.random() < 0.65) {
      this.playPluckVoice(ctx, midiToHz(chord.notes[0]), time, 1.4, 0.065, -0.15);
    }

    // Sparse, calm melodic pluck on gentle rhythmic beats (leaves plenty of space!)
    const melodyChance =
      stepInChord === 0
        ? 0.5
        : stepInChord === 3 || stepInChord === 6 || stepInChord === 10
          ? 0.42
          : stepInChord === 12 || stepInChord === 14
            ? 0.28
            : 0.06;

    if (Math.random() < melodyChance) {
      // Smooth stepwise drift so melody feels lyrical and non-jarring
      const delta = Math.random() < 0.5 ? -1 : 1;
      const nextIdx = Math.max(
        0,
        Math.min(chord.melody.length - 1, this.lastMelodyIdx + delta)
      );
      this.lastMelodyIdx =
        Math.random() < 0.72
          ? nextIdx
          : Math.floor(Math.random() * chord.melody.length);
      const midi = chord.melody[this.lastMelodyIdx];
      const pan = (Math.random() - 0.5) * 0.55;
      const vel = 0.065 + Math.random() * 0.04;
      this.playPluckVoice(ctx, midiToHz(midi), time, 1.35, vel, pan);
    }

    // Subtle harmonic sparkle note in Alpine or Midnight themes
    if (
      (profile.id === 'alpine' || profile.id === 'midnight_neon') &&
      stepInChord === 6 &&
      Math.random() < 0.35
    ) {
      const highMidi = chord.notes[chord.notes.length - 1] + 12;
      this.playPluckVoice(ctx, midiToHz(highMidi), time, 1.45, 0.04, 0.35);
    }

    this.stepIndex++;
  }

  private playPluckVoice(
    ctx: AudioContext,
    freq: number,
    time: number,
    decaySec: number,
    peakGain: number,
    pan: number
  ): void {
    if (!this.musicFilter || !this.delaySend) return;

    // Warm electric-piano / marimba blend: pure fundamental + soft 2nd harmonic
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const harmGain = ctx.createGain();
    const env = ctx.createGain();

    osc1.type = 'sine';
    osc2.type = 'triangle';
    osc1.frequency.setValueAtTime(freq, time);
    osc2.frequency.setValueAtTime(freq * 2, time);
    harmGain.gain.setValueAtTime(0.16, time);
    harmGain.gain.exponentialRampToValueAtTime(0.01, time + 0.35);

    env.gain.setValueAtTime(0.0001, time);
    env.gain.linearRampToValueAtTime(peakGain, time + 0.028);
    env.gain.exponentialRampToValueAtTime(0.0001, time + decaySec);

    osc1.connect(env);
    osc2.connect(harmGain).connect(env);

    if (typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.setValueAtTime(pan, time);
      env.connect(panner);
      panner.connect(this.musicFilter);
      panner.connect(this.delaySend);
    } else {
      env.connect(this.musicFilter);
      env.connect(this.delaySend);
    }

    osc1.start(time);
    osc2.start(time);
    osc1.stop(time + decaySec + 0.05);
    osc2.stop(time + decaySec + 0.05);
  }

  /**
   * Creates a 3D world-space Web Audio PannerNode anchored at `worldPos` so
   * turning your head rotates the bird/cricket smoothly around you in 3D.
   */
  private createWorldPanner(
    ctx: AudioContext,
    worldPos: readonly [number, number, number],
    refDistance: number,
    maxDistance: number,
    rolloffFactor: number
  ): AudioNode {
    if (typeof ctx.createPanner === 'function') {
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = refDistance;
      panner.maxDistance = maxDistance;
      panner.rolloffFactor = rolloffFactor;
      if (panner.positionX) {
        panner.positionX.value = worldPos[0];
        panner.positionY.value = worldPos[1];
        panner.positionZ.value = worldPos[2];
      } else if (typeof panner.setPosition === 'function') {
        panner.setPosition(worldPos[0], worldPos[1], worldPos[2]);
      }
      return panner;
    }
    const fallback = ctx.createGain();
    fallback.gain.value = 1;
    return fallback;
  }

  /**
   * Schedules a soft, distant natural bird chirp anchored at a 3D world
   * location overhead so turning your head localizes where it is coming from.
   */
  private scheduleBirdCall(
    ctx: AudioContext,
    startTime: number,
    warmDoveStyle: boolean
  ): void {
    if (!this.ambientBus) return;

    const loc = pickSpatialAmbientLocation(
      this.listenerPos,
      6.5,
      16.0,
      2.8,
      7.5,
      this.lastBirdAzimuth
    );
    this.lastBirdAzimuth = loc.azimuth;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = warmDoveStyle ? 700 : 2600;
    filter.Q.value = 1.2;

    const panner = this.createWorldPanner(ctx, loc.position, 5.5, 32, 0.65);
    filter.connect(panner).connect(this.ambientBus);

    if (warmDoveStyle) {
      // Gentle desert canyon mourning-dove coo (soft warm low descending notes)
      const base = 500 + Math.random() * 80;
      const notes = [
        { dt: 0, dur: 0.34, f0: base * 0.92, f1: base * 1.12 },
        { dt: 0.4, dur: 0.26, f0: base * 1.05, f1: base * 0.88 },
        { dt: 0.72, dur: 0.3, f0: base * 0.98, f1: base * 0.84 },
      ];
      for (const n of notes) {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        const t = startTime + n.dt;
        osc.frequency.setValueAtTime(n.f0, t);
        osc.frequency.exponentialRampToValueAtTime(n.f1, t + n.dur);
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(0.07, t + 0.05);
        g.gain.exponentialRampToValueAtTime(0.0001, t + n.dur);
        osc.connect(g).connect(filter);
        osc.start(t);
        osc.stop(t + n.dur + 0.03);
      }
      return;
    }

    // Soft coastal/alpine songbird (2 or 3 tiny delicate glides from its 3D perch)
    const syllables = Math.random() < 0.5 ? 2 : 3;
    const baseFreq = 2100 + Math.random() * 850;
    let cursor = startTime;
    for (let i = 0; i < syllables; i++) {
      const dur = 0.085 + Math.random() * 0.065;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      const up = i % 2 === 0;
      osc.frequency.setValueAtTime(
        up ? baseFreq * 0.88 : baseFreq * 1.16,
        cursor
      );
      osc.frequency.exponentialRampToValueAtTime(
        up ? baseFreq * 1.18 : baseFreq * 0.86,
        cursor + dur
      );
      const peak = 0.048 + Math.random() * 0.028;
      g.gain.setValueAtTime(0.0001, cursor);
      g.gain.linearRampToValueAtTime(peak, cursor + dur * 0.28);
      g.gain.exponentialRampToValueAtTime(0.0001, cursor + dur);
      osc.connect(g).connect(filter);
      osc.start(cursor);
      osc.stop(cursor + dur + 0.02);
      cursor += dur + 0.065 + Math.random() * 0.065;
    }
  }

  /**
   * Schedules a soft, warm evening cricket trill anchored at a 3D ground-level
   * location (with occasional call-and-response from a second spot in the grass).
   */
  private scheduleCricketTrill(ctx: AudioContext, startTime: number): void {
    if (!this.ambientBus) return;

    const triggerOne = (t0: number): void => {
      if (!this.ambientBus) return;
      const loc = pickSpatialAmbientLocation(
        this.listenerPos,
        3.5,
        10.5,
        -1.3,
        0.2,
        this.lastCricketAzimuth
      );
      this.lastCricketAzimuth = loc.azimuth;

      const carrierFreq = 3950 + Math.random() * 450;
      const pulses = 3 + Math.floor(Math.random() * 2);
      const pulseDur = 0.036;
      const pulseGap = 0.024;
      const totalDur = pulses * (pulseDur + pulseGap) + 0.05;

      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(carrierFreq, t0);

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = carrierFreq;
      filter.Q.value = 3.5;

      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t0);
      const peak = 0.028 + Math.random() * 0.016;
      for (let i = 0; i < pulses; i++) {
        const t = t0 + i * (pulseDur + pulseGap);
        env.gain.setValueAtTime(0.0001, t);
        env.gain.linearRampToValueAtTime(peak, t + 0.008);
        env.gain.exponentialRampToValueAtTime(0.0001, t + pulseDur);
      }

      const panner = this.createWorldPanner(ctx, loc.position, 3.5, 22, 0.72);
      osc.connect(filter).connect(env).connect(panner).connect(this.ambientBus);

      osc.start(t0);
      osc.stop(t0 + totalDur);
    };

    triggerOne(startTime);
    // 45% chance of a second cricket answering from another location in the grass
    if (Math.random() < 0.45) {
      triggerOne(startTime + 0.7 + Math.random() * 0.85);
    }
  }

  dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerdown', this.onUserGesture);
      window.removeEventListener('keydown', this.onUserGesture);
      window.removeEventListener('touchstart', this.onUserGesture);
      if (this.schedulerId !== null) {
        window.clearInterval(this.schedulerId);
        this.schedulerId = null;
      }
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.clearWaterSourceNodes();
    try {
      this.windSource?.stop();
      this.windLfo?.stop();
    } catch {
      // Ignore already-stopped nodes
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
