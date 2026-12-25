import type { SpatialVoiceMode, Vec3Tuple } from '../core/types.ts';
import {
  acquireAudioInputStream,
  type AcquiredAudioInput,
} from './audio-input.ts';
import type {
  LobbyRoomLike,
  PeerAudioSettings,
  VoiceChatLike,
  VoicePeerState,
  VoiceTransmissionMode,
  VoiceVadMode,
} from './lobby-types.ts';

export interface SpatialVoiceSnapshot {
  connected: boolean;
  receiveOnly: boolean;
  muted: boolean;
  mode: VoiceTransmissionMode;
  spatialMode: SpatialVoiceMode;
  speaking: boolean;
  inputLevel: number;
  effectiveVadThreshold?: number;
  masterVolume: number;
  participants: VoicePeerState[];
  lastError: string | null;
  activeMicLabel: string;
  activeMicFallback: boolean;
  activeMicMismatch: boolean;
}

export interface VoiceConnectSettings {
  receiveOnly?: boolean;
  mode?: VoiceTransmissionMode;
  masterVolume?: number;
  vadMode?: VoiceVadMode;
  vadThreshold?: number;
  audioInputId?: string;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

/**
 * Wraps Lobby's `room.voice` with 3D spatial audio configuration, graceful
 * receive-only fallback when no mic is granted, and per-frame listener/peer
 * 3D coordinate updates.
 */
export class SpatialVoiceController {
  private readonly voice: VoiceChatLike;
  private readonly unsubs: Array<() => void> = [];
  private readonly listeners = new Set<(snap: SpatialVoiceSnapshot) => void>();
  private readonly speakingListeners = new Set<
    (localSpeaking: boolean, peers: VoicePeerState[]) => void
  >();

  private receiveOnly = false;
  private spatialMode: SpatialVoiceMode = 'spatial';
  private inputLevel = 0;
  private speaking = false;
  private lastError: string | null = null;
  private ownedAudioStream: MediaStream | null = null;
  private activeMicLabel = '';
  private activeMicFallback = false;
  private activeMicMismatch = false;
  private participants: VoicePeerState[] = [];
  private lastUiSignature = '';
  private lastSpeakingSignature = '';
  private lastSpatialTickMs = 0;
  private readonly spatialTickIntervalMs = 33; // ~30 Hz spatial coordinate updates
  private readonly levelListeners = new Set<
    (rms: number, speaking: boolean, effectiveThreshold?: number) => void
  >();
  /**
   * Maximum virtual distance (meters) clamped for inverse-distance spatial
   * attenuation. Preserves exact 3D stereo direction while guaranteeing a ~31%
   * minimum volume floor (`2.5 / (2.5 + 0.75 * 7.5) ≈ 0.308`) so distant
   * friends remain clearly audible across the entire hole without ever cutting
   * out. Lobby's `maxDistance` is set to `Infinity` (with `minGain: 0.3`) so
   * floating-point rounding near 10m can never trigger a hard silence cutoff!
   */
  private readonly maxSpatialAttenuationDistance = 10.0;
  private readonly minSpatialGain = 0.3;

  constructor(room: LobbyRoomLike, initialSpatialMode: SpatialVoiceMode = 'spatial') {
    this.voice = room.voice;
    this.spatialMode = initialSpatialMode;

    this.applySpatialConfig();

    this.unsubs.push(
      this.voice.on('statechange', () => this.emitIfChanged()),
      this.voice.on('participants', (peers) => {
        this.participants = peers;
        // Lobby fires `participants` on every setListenerPosition / setPeerPosition
        // call (~20-60 Hz) when distance/pan/attenuation change! Only trigger full
        // UI/store updates when structural voice state changes; route speaking
        // boolean flips through the lightweight in-place speaking listener.
        this.emitSpeakingIfChanged();
        this.emitIfChanged();
      }),
      this.voice.on('level', (rms, isSpeaking, effectiveThreshold) => {
        this.inputLevel = rms;
        const threshold =
          effectiveThreshold ?? this.voice.effectiveVadThreshold;
        for (const listener of this.levelListeners) {
          listener(rms, isSpeaking, threshold);
        }
        if (isSpeaking !== this.speaking) {
          this.speaking = isSpeaking;
          this.emitSpeakingIfChanged();
        }
      })
    );
  }

  subscribe(listener: (snap: SpatialVoiceSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Lightweight speaking-state callback for in-place CSS class toggles without
   * rebuilding DOM or uploading VR textures.
   */
  onSpeakingChange(
    listener: (localSpeaking: boolean, peers: VoicePeerState[]) => void
  ): () => void {
    this.speakingListeners.add(listener);
    return () => {
      this.speakingListeners.delete(listener);
    };
  }

  onLevel(
    listener: (
      rms: number,
      speaking: boolean,
      effectiveThreshold?: number
    ) => void
  ): () => void {
    this.levelListeners.add(listener);
    return () => {
      this.levelListeners.delete(listener);
    };
  }

  getParticipants(): VoicePeerState[] {
    return this.participants;
  }

  getLocalSpeaking(): boolean {
    return this.speaking || this.voice.isSpeaking;
  }

  getSnapshot(): SpatialVoiceSnapshot {
    return {
      connected: this.voice.connected,
      receiveOnly: this.receiveOnly,
      muted: this.voice.muted,
      mode: this.voice.mode,
      spatialMode: this.spatialMode,
      speaking: this.speaking || this.voice.isSpeaking,
      inputLevel: this.inputLevel,
      effectiveVadThreshold: this.voice.effectiveVadThreshold,
      masterVolume: this.voice.masterVolume,
      participants: this.participants,
      lastError: this.lastError,
      activeMicLabel: this.activeMicLabel,
      activeMicFallback: this.activeMicFallback,
      activeMicMismatch: this.activeMicMismatch,
    };
  }

  private computeUiSignature(): string {
    const peerSig = this.participants
      .map(
        (p) =>
          `${p.clientId}:${p.voiceJoined ? 1 : 0}:${p.connected ? 1 : 0}:${p.muted ? 1 : 0}:${Math.round(p.volume * 100)}`
      )
      .sort()
      .join(',');
    return [
      this.voice.connected ? 1 : 0,
      this.receiveOnly ? 1 : 0,
      this.voice.muted ? 1 : 0,
      this.voice.mode,
      this.spatialMode,
      Math.round(this.voice.masterVolume * 100),
      this.lastError ?? '',
      this.activeMicLabel,
      this.activeMicFallback ? 1 : 0,
      this.activeMicMismatch ? 1 : 0,
      peerSig,
    ].join('|');
  }

  private computeSpeakingSignature(): string {
    const local = this.speaking || this.voice.isSpeaking ? 1 : 0;
    const peerSpeak = this.participants
      .map((p) => `${p.clientId}:${p.speaking ? 1 : 0}`)
      .sort()
      .join(',');
    return `${local}|${peerSpeak}`;
  }

  private emitSpeakingIfChanged(): void {
    const sig = this.computeSpeakingSignature();
    if (sig === this.lastSpeakingSignature) return;
    this.lastSpeakingSignature = sig;
    const localSpeaking = this.speaking || this.voice.isSpeaking;
    for (const listener of this.speakingListeners) {
      listener(localSpeaking, this.participants);
    }
  }

  private emitIfChanged(force = false): void {
    const sig = this.computeUiSignature();
    if (!force && sig === this.lastUiSignature) {
      return;
    }
    this.lastUiSignature = sig;
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private emit(): void {
    this.emitIfChanged(true);
  }

  private applySpatialConfig(): void {
    if (typeof this.voice.setSpatialConfig !== 'function') return;
    if (this.spatialMode === 'global') {
      this.voice.setSpatialConfig({
        enabled: false,
        distanceModel: 'inverse',
        refDistance: 2.0,
        maxDistance: Number.POSITIVE_INFINITY,
        rolloffFactor: 0,
        minGain: 1.0,
      });
    } else {
      this.voice.setSpatialConfig({
        enabled: true,
        distanceModel: 'inverse',
        refDistance: 2.5,
        maxDistance: Number.POSITIVE_INFINITY,
        rolloffFactor: 0.75,
        minGain: this.minSpatialGain,
      });
    }
  }

  private releaseOwnedAudioStream(): void {
    if (this.ownedAudioStream) {
      for (const track of this.ownedAudioStream.getTracks()) {
        track.stop();
      }
      this.ownedAudioStream = null;
    }
    this.activeMicLabel = '';
    this.activeMicFallback = false;
    this.activeMicMismatch = false;
  }

  async connect(options: VoiceConnectSettings = {}): Promise<void> {
    this.lastError = null;
    const wantReceiveOnly = Boolean(options.receiveOnly);
    const vadMode: VoiceVadMode = options.vadMode ?? 'auto';
    const vadThreshold = options.vadThreshold ?? 0.01;
    const echoCancellation = options.echoCancellation ?? true;
    const noiseSuppression = options.noiseSuppression ?? true;
    const autoGainControl = options.autoGainControl ?? true;
    const requestedDeviceId = (options.audioInputId || '').trim();

    this.releaseOwnedAudioStream();

    let acquired: AcquiredAudioInput | null = null;
    try {
      if (
        !wantReceiveOnly &&
        typeof navigator !== 'undefined' &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === 'function'
      ) {
        acquired = await acquireAudioInputStream({
          deviceId: requestedDeviceId || undefined,
          echoCancellation,
          noiseSuppression,
          autoGainControl,
        });
        this.ownedAudioStream = acquired.stream;
        this.activeMicLabel = acquired.activeLabel;
        this.activeMicFallback = acquired.fellBackToDefault;
        this.activeMicMismatch = acquired.deviceMismatch;
      }

      const audioConstraints: MediaTrackConstraints = {
        echoCancellation,
        noiseSuppression,
        autoGainControl,
        ...(requestedDeviceId
          ? { deviceId: { exact: requestedDeviceId } }
          : {}),
      };

      await this.voice.connect({
        mode: options.mode ?? 'voice-activity',
        vadMode,
        vadThreshold,
        vadHoldMs: 300,
        receiveOnly: wantReceiveOnly,
        masterVolume: options.masterVolume ?? 1.0,
        ...(acquired ? { stream: acquired.stream } : { audioConstraints }),
      });
      this.receiveOnly = wantReceiveOnly;
      this.applySpatialConfig();
      this.emit();
    } catch (err) {
      this.releaseOwnedAudioStream();
      if (!wantReceiveOnly) {
        // Automatic listen-only fallback if microphone permission is denied/unavailable
        try {
          await this.voice.connect({
            receiveOnly: true,
            masterVolume: options.masterVolume ?? 1.0,
          });
          this.receiveOnly = true;
          this.lastError =
            'Microphone unavailable — joined in Listen-Only spatial audio mode.';
          this.applySpatialConfig();
          this.emit();
          return;
        } catch (fallbackErr) {
          this.lastError =
            fallbackErr instanceof Error
              ? fallbackErr.message
              : String(fallbackErr);
          this.emit();
          throw fallbackErr;
        }
      }
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
      throw err;
    }
  }

  disconnect(): void {
    this.voice.disconnect();
    this.releaseOwnedAudioStream();
    this.receiveOnly = false;
    this.speaking = false;
    this.inputLevel = 0;
    this.emit();
  }

  setMuted(muted: boolean): void {
    this.voice.setMuted(muted);
    this.emit();
  }

  setMode(mode: VoiceTransmissionMode): void {
    this.voice.setMode(mode);
    this.emit();
  }

  setVadThreshold(threshold: number): void {
    this.voice.setVadConfig?.({ threshold });
  }

  setVadConfig(config: { mode?: VoiceVadMode; threshold?: number }): void {
    this.voice.setVadConfig?.(config);
  }

  setPushToTalkActive(active: boolean): void {
    this.voice.setPushToTalkActive(active);
  }

  /**
   * Re-acquires the active microphone stream when device selection or browser
   * audio-processing toggles change mid-call.
   */
  async applyAudioInputSettings(options: VoiceConnectSettings): Promise<void> {
    if (!this.voice.connected || this.receiveOnly) return;
    const wasMuted = this.voice.muted;
    this.voice.disconnect();
    this.releaseOwnedAudioStream();
    await this.connect({
      ...options,
      receiveOnly: false,
    });
    if (wasMuted && this.voice.connected && !this.receiveOnly) {
      this.voice.setMuted(true);
    }
  }

  setMasterVolume(volume: number): void {
    this.voice.setMasterVolume(volume);
    this.emit();
  }

  setPeerAudio(clientId: string, settings: PeerAudioSettings): void {
    this.voice.setPeerAudio(clientId, settings);
    this.emit();
  }

  setSpatialMode(mode: SpatialVoiceMode): void {
    if (this.spatialMode === mode) return;
    this.spatialMode = mode;
    this.applySpatialConfig();
    this.emit();
  }

  /**
   * Updates Lobby's 3D spatial audio listener and peer positions (~30 Hz).
   */
  updateSpatialPositions(
    nowMs: number,
    listenerPos: Vec3Tuple,
    listenerForward: Vec3Tuple,
    listenerUp: Vec3Tuple,
    peerPositions: Record<string, Vec3Tuple>
  ): boolean {
    if (!this.voice.connected) return false;
    if (nowMs - this.lastSpatialTickMs < this.spatialTickIntervalMs) {
      return false;
    }
    this.lastSpatialTickMs = nowMs;

    if (typeof this.voice.setListenerPosition === 'function') {
      this.voice.setListenerPosition({
        x: listenerPos[0],
        y: listenerPos[1],
        z: listenerPos[2],
        forwardX: listenerForward[0],
        forwardY: listenerForward[1],
        forwardZ: listenerForward[2],
        upX: listenerUp[0],
        upY: listenerUp[1],
        upZ: listenerUp[2],
      });
    }

    if (typeof this.voice.setPeerPosition === 'function') {
      const maxDist = this.maxSpatialAttenuationDistance;
      for (const [clientId, pos] of Object.entries(peerPositions)) {
        let px = pos[0];
        let py = pos[1];
        let pz = pos[2];
        if (this.spatialMode === 'spatial') {
          const dx = px - listenerPos[0];
          const dy = py - listenerPos[1];
          const dz = pz - listenerPos[2];
          const dist = Math.hypot(dx, dy, dz);
          if (dist > maxDist && dist > 1e-4) {
            const scale = maxDist / dist;
            px = listenerPos[0] + dx * scale;
            py = listenerPos[1] + dy * scale;
            pz = listenerPos[2] + dz * scale;
          }
        }
        this.voice.setPeerPosition(clientId, {
          x: px,
          y: py,
          z: pz,
        });
      }
    }

    return true;
  }

  dispose(): void {
    for (const unsub of this.unsubs) {
      unsub();
    }
    this.unsubs.length = 0;
    this.releaseOwnedAudioStream();
    this.listeners.clear();
    this.speakingListeners.clear();
    this.levelListeners.clear();
  }
}
