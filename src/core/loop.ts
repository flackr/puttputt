/**
 * Fixed-timestep accumulator for deterministic physics and simulation ticks.
 * Reuses internal state with zero per-frame allocations.
 */
export class FixedStepLoop {
  readonly fixedDt: number;
  readonly maxSubsteps: number;
  readonly maxFrameDt: number;
  private accumulator = 0;

  constructor(
    fixedDt = 1 / 240,
    maxSubsteps = 8,
    maxFrameDt = 0.05
  ) {
    this.fixedDt = fixedDt;
    this.maxSubsteps = maxSubsteps;
    this.maxFrameDt = maxFrameDt;
  }

  /**
   * Advances simulation using clamped frame delta time (seconds).
   * Returns number of fixed substeps executed and interpolation alpha [0..1).
   */
  advance(
    rawFrameDt: number,
    stepFn: (dt: number) => void
  ): { steps: number; alpha: number } {
    const clampedDt =
      rawFrameDt > 0 && Number.isFinite(rawFrameDt)
        ? Math.min(rawFrameDt, this.maxFrameDt)
        : 0;

    this.accumulator += clampedDt;
    let steps = 0;

    while (this.accumulator >= this.fixedDt && steps < this.maxSubsteps) {
      stepFn(this.fixedDt);
      this.accumulator -= this.fixedDt;
      steps++;
    }

    if (steps === this.maxSubsteps && this.accumulator > this.fixedDt) {
      // Prevent spiral of death on sustained frame drops
      this.accumulator = 0;
    }

    return {
      steps,
      alpha: this.accumulator / this.fixedDt,
    };
  }

  reset(): void {
    this.accumulator = 0;
  }
}
