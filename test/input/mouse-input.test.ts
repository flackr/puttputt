import { DEFAULT_SETTINGS } from '../../src/core/settings.ts';
import {
  MouseSwingInput,
  type MouseSwingEventTarget,
  type MouseSwingHost,
} from '../../src/input/mouse-input.ts';
import {
  COARSE_CUP_AIM_STEP_RAD,
  computeCoarseAimYawToward,
} from '../../src/input/swing-math.ts';
import { createDefaultPutterState } from '../../src/physics/putter-impact.ts';

type ListenerFn = (event: unknown) => void;

class MockEventBus {
  private readonly listeners = new Map<string, Set<ListenerFn>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const fn =
      typeof listener === 'function'
        ? (listener as ListenerFn)
        : (e: unknown) => listener.handleEvent(e as Event);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject
  ): void {
    if (typeof listener === 'function') {
      this.listeners.get(type)?.delete(listener as ListenerFn);
    }
  }

  dispatch(type: string, event: unknown = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of set) {
      fn(event);
    }
  }
}

function createMockMouseEnv(options?: { deferLock?: boolean }) {
  const canvasBus = new MockEventBus();
  const winBus = new MockEventBus();
  const docBus = new MockEventBus();

  let lockEl: unknown = null;
  let requestCount = 0;
  let exitCount = 0;

  const canvas: MouseSwingEventTarget & {
    dispatch: (type: string, ev?: unknown) => void;
  } = {
    addEventListener: (t, l) => canvasBus.addEventListener(t, l),
    removeEventListener: (t, l) => canvasBus.removeEventListener(t, l),
    dispatch: (t, ev) => canvasBus.dispatch(t, ev),
    requestPointerLock: () => {
      requestCount += 1;
      if (!options?.deferLock) {
        lockEl = canvas;
        docBus.dispatch('pointerlockchange');
      }
    },
  };

  const host: MouseSwingHost = {
    win: {
      addEventListener: (t, l) => winBus.addEventListener(t, l),
      removeEventListener: (t, l) => winBus.removeEventListener(t, l),
    },
    doc: {
      get pointerLockElement() {
        return lockEl;
      },
      exitPointerLock: () => {
        exitCount += 1;
        if (lockEl !== null) {
          lockEl = null;
          docBus.dispatch('pointerlockchange');
        }
      },
      addEventListener: (t, l) => docBus.addEventListener(t, l),
      removeEventListener: (t, l) => docBus.removeEventListener(t, l),
    },
  };

  return {
    canvas,
    host,
    winBus,
    docBus,
    get lockEl() {
      return lockEl;
    },
    setLock(el: unknown) {
      lockEl = el;
      docBus.dispatch('pointerlockchange');
    },
    get requestCount() {
      return requestCount;
    },
    get exitCount() {
      return exitCount;
    },
  };
}

describe('MouseSwingInput pointer lock & click-or-drag putting', () => {
  test('PUTT button click without dragging locks pointer, keeps putter armed after mouseup, and keeps pointer locked after strike until follow-through slows down', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    // Mousedown inside the bottom PUTT button -> arms putter and acquires pointer lock
    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 600,
    });
    expect(input.isArmed()).toBe(true);
    expect(env.requestCount).toBe(1);
    expect(env.lockEl).toBe(env.canvas);

    // Tiny tremor (< 8 px) before release is still treated as a click
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 402,
      clientY: 601,
      movementX: 2,
      movementY: 1,
    });
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });

    // Stays armed & pointer-locked after releasing the click!
    expect(input.isArmed()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    // Free mouse movement swings the putter without holding LMB
    const putter = createDefaultPutterState();
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 402,
      clientY: 301,
      movementX: 0,
      movementY: 120,
    });
    input.update(putter, [0, 0, 0], true, 0, DEFAULT_SETTINGS, 1 / 60);
    expect(putter.active).toBe(true);
    expect(putter.position[2]).toBeGreaterThan(0.1);

    // Hitting the ball disarms immediately, but keeps pointer locked while mouse still moves fast
    input.notifyBallStruck();
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    // Continued fast follow-through keeps pointer locked so OS cursor doesn't creep upward
    for (let i = 0; i < 6; i++) {
      env.winBus.dispatch('pointermove', {
        pointerType: 'mouse',
        clientX: 402,
        clientY: 301,
        movementX: 0,
        movementY: -18, // ~1080 px/s at 60 Hz
      });
      input.update(putter, [0, 0, 0], false, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    // Once mouse slows down / stops for ~100ms, pointer lock cleanly releases
    for (let i = 0; i < 8; i++) {
      input.update(putter, [0, 0, 0], false, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);

    input.dispose();
  });

  test('PUTT button click without dragging exits pointer lock and disarms when clicking a second time or losing pointer lock', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    // Click PUTT button to arm
    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 300,
      clientY: 600,
    });
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    // Second click (delivered to locked canvas) disarms and exits pointer lock
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 300,
      clientY: 300,
    });
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBeNull();
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(false);

    // Re-arm via PUTT button click, then lose pointer lock externally (e.g. Esc) -> disarms!
    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 300,
      clientY: 600,
    });
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    env.setLock(null);
    expect(input.isArmed()).toBe(false);

    input.dispose();
  });

  test('dragging from PUTT button while holding mouse down disarms and exits pointer lock upon mouse release', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 600,
    });
    expect(input.isArmed()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    // Drag backswing > 8 px while holding button (first post-lock move is skipped cleanly)
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 310,
      movementX: 0,
      movementY: 10,
    });
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 350,
      movementX: 0,
      movementY: 40,
    });
    expect(input.isArmed()).toBe(true);

    // Releasing after dragging disarms AND leaves pointer lock
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);

    input.dispose();
  });

  test('drag-to-putt strike from PUTT button keeps pointer locked until mouse button is released', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 600,
    });
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 340,
      movementX: 0,
      movementY: 40,
    });

    // Ball is struck while mouse button is still held -> disarms but stays locked!
    input.notifyBallStruck();
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    // Even after time passes, stays locked while user still holds the mouse button
    const putter = createDefaultPutterState();
    for (let i = 0; i < 15; i++) {
      input.update(putter, [0, 0, 0], false, 0, DEFAULT_SETTINGS, 1 / 60);
    }
    expect(env.lockEl).toBe(env.canvas);

    // Releasing LMB exits pointer lock immediately
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);

    input.dispose();
  });

  test('preserves pre-existing Walk Mode pointer lock after strike or cancel while still supporting click-to-putt', () => {
    const env = createMockMouseEnv();
    // Simulate Walk Mode already holding pointer lock before arming!
    env.setLock(env.canvas);

    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);
    input.setWalkPuttingMode(true, 'right');

    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(env.requestCount).toBe(0);
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(true);

    // Ball strike disarms without exiting Walk Mode's pointer lock
    input.notifyBallStruck();
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    input.dispose();
  });

  test('releases pointer lock cleanly even if strike or drag-release happens before async lock settles', () => {
    const env = createMockMouseEnv({ deferLock: true });
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 600,
    });
    expect(env.requestCount).toBe(1);
    expect(env.lockEl).toBeNull();

    // Fast drag-flick hits ball and user releases button BEFORE browser fires pointerlockchange
    input.notifyBallStruck();
    expect(input.isArmed()).toBe(false);
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });

    // Async pointer lock now settles -> MouseSwingInput exits it immediately!
    env.setLock(env.canvas);
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);

    input.dispose();
  });

  test('skips the first non-zero pointermove after acquiring pointer lock without relying on a pixel threshold', () => {
    const env = createMockMouseEnv({ deferLock: true });
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    input.beginSwingFromButton({
      button: 0,
      pointerType: 'mouse',
      clientX: 120,
      clientY: 780,
    });
    expect(input.isArmed()).toBe(true);

    // Small pre-lock tremor before async pointerlockchange settles
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 121,
      clientY: 780,
      movementX: 1,
      movementY: 0,
    });

    // Browser enters pointer lock and emits a zero-delta move followed by a cursor-warp delta
    env.setLock(env.canvas);
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
      movementX: 0,
      movementY: 0,
    });
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
      movementX: 520,
      movementY: -420,
    });

    const putter = createDefaultPutterState();
    input.update(putter, [0, 0, 0], true, 0, DEFAULT_SETTINGS, 1 / 60);
    // Putter must remain calmly at address behind the ball (not launched forward past z=0!)
    expect(putter.position[2]).toBeGreaterThan(0.05);
    expect(Math.hypot(putter.velocity[0], putter.velocity[2])).toBeLessThan(0.05);

    // Releasing the click still treats it as a click (skipped warp did NOT pollute dragAccumPx)
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    // Immediately after the skipped first move, normal mouse movement swings smoothly (even a small or fast move)
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
      movementX: 0,
      movementY: 45,
    });
    input.update(putter, [0, 0, 0], true, 0, DEFAULT_SETTINGS, 1 / 60);
    expect(putter.position[2]).toBeGreaterThan(0.12);

    input.dispose();
  });

  test('clicking and dragging anywhere on canvas rotates view with pointer lock, ignores first locked move, and unlocks on mouseup', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    // Left-click down on canvas rotates instead of arming the putter
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(input.isArmed()).toBe(false);
    expect(input.isAimingDrag()).toBe(true);
    expect(env.requestCount).toBe(1);
    expect(env.lockEl).toBe(env.canvas);

    // First non-zero pointermove after lock entry is ignored cleanly
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
      movementX: 600,
      movementY: -350,
    });
    expect(input.consumeAimYawDelta()).toBe(0);
    expect(input.consumeAimPitchDelta()).toBe(0);

    // Subsequent drag rotates yaw and pitch with unlimited pointer-locked deltas
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
      movementX: 80,
      movementY: 30,
    });
    expect(input.consumeAimYawDelta()).toBeLessThan(-0.2);
    expect(input.consumeAimPitchDelta()).toBeGreaterThan(0.05);

    // Releasing after dragging exits pointer lock and stops rotating
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isAimingDrag()).toBe(false);
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);

    input.dispose();
  });

  test('clicking anywhere on canvas without moving keeps pointer lock for rotation until a second click or Esc', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);

    // Click without dragging
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 350,
      clientY: 260,
    });
    expect(input.isAimingDrag()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    // First post-lock warp move is skipped and does NOT count as a drag
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
      movementX: 290,
      movementY: 100,
    });
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });

    // Stays locked & rotating after release!
    expect(input.isAimingDrag()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);
    expect(env.exitCount).toBe(0);

    // Free mouse movement rotates camera smoothly
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
      movementX: -50,
      movementY: 20,
    });
    expect(input.consumeAimYawDelta()).toBeGreaterThan(0.1);
    expect(input.consumeAimPitchDelta()).toBeGreaterThan(0.05);

    // Second click stops rotating and exits pointer lock
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 640,
      clientY: 360,
    });
    expect(input.isAimingDrag()).toBe(false);
    expect(env.lockEl).toBeNull();
    expect(env.exitCount).toBe(1);
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isAimingDrag()).toBe(false);

    // Re-enter click-to-rotate, then lose pointer lock externally (Esc) -> stops rotating cleanly
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 300,
      clientY: 300,
    });
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isAimingDrag()).toBe(true);
    env.setLock(null);
    expect(input.isAimingDrag()).toBe(false);

    input.dispose();
  });

  test('when touchpadFriendly is disabled, left-click anywhere on canvas starts a putt and right-click rotates aim', () => {
    const env = createMockMouseEnv();
    const input = new MouseSwingInput(env.canvas, env.host);
    input.setEnabled(true);
    input.setTouchpadFriendly(false);

    // Left-click anywhere on canvas arms the putter with pointer lock (not aim rotation!)
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(input.isArmed()).toBe(true);
    expect(input.isAimingDrag()).toBe(false);
    expect(env.lockEl).toBe(env.canvas);

    // Releasing without dragging keeps putter armed (click-to-putt)
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });
    expect(input.isArmed()).toBe(true);

    // Second click disarms and exits pointer lock
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(input.isArmed()).toBe(false);
    expect(env.lockEl).toBeNull();
    env.winBus.dispatch('pointerup', { button: 0, pointerType: 'mouse' });

    // Right-click & drag rotates aim with pointer lock and unlocks on release
    env.canvas.dispatch('pointerdown', {
      button: 2,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(input.isArmed()).toBe(false);
    expect(input.isAimingDrag()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);

    // First locked move skipped cleanly, next drag rotates yaw/pitch
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
      movementX: 450,
      movementY: -200,
    });
    expect(input.consumeAimYawDelta()).toBe(0);
    env.winBus.dispatch('pointermove', {
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
      movementX: 60,
      movementY: 20,
    });
    expect(input.consumeAimYawDelta()).toBeLessThan(-0.15);
    expect(input.consumeAimPitchDelta()).toBeGreaterThan(0.05);

    env.winBus.dispatch('pointerup', { button: 2, pointerType: 'mouse' });
    expect(input.isAimingDrag()).toBe(false);
    expect(env.lockEl).toBeNull();

    // Right-click without moving keeps rotation locked until a second click
    env.canvas.dispatch('pointerdown', {
      button: 2,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    env.winBus.dispatch('pointerup', { button: 2, pointerType: 'mouse' });
    expect(input.isAimingDrag()).toBe(true);
    expect(env.lockEl).toBe(env.canvas);
    env.canvas.dispatch('pointerdown', {
      button: 0,
      pointerType: 'mouse',
      clientX: 400,
      clientY: 300,
    });
    expect(input.isAimingDrag()).toBe(false);
    expect(env.lockEl).toBeNull();

    input.dispose();
  });

  test('computeCoarseAimYawToward rounds cup direction to nearest 30 degrees at >= 2m and scales smoothly to exact at <= 0.1m', () => {
    const step = COARSE_CUP_AIM_STEP_RAD; // 30° = π/6
    const cupAt = (deg: number, dist: number): [number, number, number] => {
      const rad = (deg * Math.PI) / 180;
      return [-Math.sin(rad) * dist, 0, -Math.cos(rad) * dist];
    };

    // At >= 2.0 m: rounds to nearest 30°
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(10, 5.0))).toBeCloseTo(
      0,
      6
    );
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(20, 2.0))).toBeCloseTo(
      step,
      6
    );
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(-43, 4.0))).toBeCloseTo(
      -step,
      6
    );
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(-47, 3.0))).toBeCloseTo(
      -2 * step,
      6
    );

    // Halfway between 0.1 m and 2.0 m (1.05 m): error is cut exactly in half
    const ang12 = (12 * Math.PI) / 180;
    const midAim = computeCoarseAimYawToward([0, 0, 0], cupAt(12, 1.05));
    expect(midAim).toBeCloseTo(ang12 * 0.5, 6);

    // Closer still (0.5 m): more accurate than at 1.05 m, still slightly coarse vs exact
    const closeAim = computeCoarseAimYawToward([0, 0, 0], cupAt(12, 0.5));
    expect(Math.abs(closeAim - ang12)).toBeLessThan(Math.abs(midAim - ang12));
    expect(Math.abs(closeAim - ang12)).toBeGreaterThan(0);

    // At <= 0.1 m: perfectly accurate (exact direction to the hole)
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(12, 0.1))).toBeCloseTo(
      ang12,
      6
    );
    expect(computeCoarseAimYawToward([0, 0, 0], cupAt(-43, 0.05))).toBeCloseTo(
      (-43 * Math.PI) / 180,
      6
    );
  });
});
