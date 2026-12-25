import type { SurfaceMaterialId } from '../core/types.ts';

/**
 * Zero-asset procedural Web Audio SFX engine for mini-golf putting feedback.
 * Lazily unlocks AudioContext on first user gesture and respects settings.sfxVolume.
 */
export class SoundEffects {
  private ctx: AudioContext | null = null;
  private volume = 0.8;

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
  }

  private ensureContext(): AudioContext | null {
    if (this.volume <= 0.001 || typeof window === 'undefined') return null;
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  playPutt(speed: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const gainVal = Math.min(1, 0.15 + speed * 0.16) * this.volume;

    // Crisp percussive click + woody body resonance
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    const baseFreq = 260 + Math.min(240, speed * 38);
    osc.frequency.setValueAtTime(baseFreq * 1.8, now);
    osc.frequency.exponentialRampToValueAtTime(baseFreq * 0.65, now + 0.055);

    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);

    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  playBounce(speed: number, material: SurfaceMaterialId): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const gainVal = Math.min(0.75, 0.08 + speed * 0.13) * this.volume;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    const isWood = material === 'wood_bumper';
    const isStone = material === 'stone';
    osc.type = isStone ? 'sine' : 'triangle';

    const freq = isWood ? 195 : isStone ? 520 : 140;
    osc.frequency.setValueAtTime(freq * 1.25, now);
    osc.frequency.exponentialRampToValueAtTime(freq * 0.7, now + 0.07);

    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);

    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.085);
  }

  playRimRattle(speed: number): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const gainVal = Math.min(0.65, 0.14 + speed * 0.12) * this.volume;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(680, now);
    osc.frequency.exponentialRampToValueAtTime(420, now + 0.06);

    gain.gain.setValueAtTime(gainVal, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.065);

    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.07);
  }

  playCupDrop(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    // Hollow cup plunk + warm major triad celebratory chime
    const notes = [330, 523.25, 659.25, 783.99];
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = i === 0 ? 'triangle' : 'sine';
      const t = now + i * 0.065;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(
        (i === 0 ? 0.35 : 0.22) * this.volume,
        t + 0.015
      );
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.38);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.4);
    });
  }

  playSplash(
    intensity = 0.85,
    skimmed = false,
    material: 'water' | 'lava' = 'water'
  ): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const power = Math.max(0.2, Math.min(1.2, intensity));
    if (material === 'lava') {
      // Fiery molten sizzle (highpass hiss) + deep viscous bubble plop
      const dur = 0.44;
      const bufferSize = Math.floor(ctx.sampleRate * dur);
      const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) {
        const env = Math.exp(-i / (bufferSize * 0.42));
        data[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;

      const hissFilter = ctx.createBiquadFilter();
      hissFilter.type = 'bandpass';
      hissFilter.Q.value = 0.7;
      hissFilter.frequency.setValueAtTime(2800, now);
      hissFilter.frequency.exponentialRampToValueAtTime(950, now + dur * 0.9);

      const hissGain = ctx.createGain();
      hissGain.gain.setValueAtTime(0.32 * power * this.volume, now);
      hissGain.gain.exponentialRampToValueAtTime(0.001, now + dur);

      src.connect(hissFilter).connect(hissGain).connect(ctx.destination);
      src.start(now);

      const osc = ctx.createOscillator();
      const oscGain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(165, now);
      osc.frequency.exponentialRampToValueAtTime(58, now + 0.16);
      oscGain.gain.setValueAtTime(0.26 * power * this.volume, now);
      oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.connect(oscGain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.19);
      return;
    }

    const dur = skimmed ? 0.16 : 0.34;
    const bufferSize = Math.floor(ctx.sampleRate * dur);
    const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < bufferSize; i++) {
      const env = Math.exp(-i / (bufferSize * (skimmed ? 0.28 : 0.36)));
      data[i] = (Math.random() * 2 - 1) * env;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.Q.value = skimmed ? 1.4 : 0.85;
    filter.frequency.setValueAtTime(skimmed ? 1650 : 980, now);
    filter.frequency.exponentialRampToValueAtTime(
      skimmed ? 620 : 240,
      now + dur * 0.85
    );

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(
      (skimmed ? 0.24 : 0.38) * power * this.volume,
      now
    );
    gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

    src.connect(filter).connect(gain).connect(ctx.destination);
    src.start(now);
  }

  /**
   * Warm, crisp 2-note ascending chime notifying the player it is now their turn!
   */
  playYourTurn(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime;
    const notes = [587.33, 880.0]; // D5 -> A5 bright bell interval
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      const t = now + i * 0.11;
      osc.frequency.setValueAtTime(freq, t);
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.linearRampToValueAtTime(0.28 * this.volume, t + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.34);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.36);
    });
  }
}
