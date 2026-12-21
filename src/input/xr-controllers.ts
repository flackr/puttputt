import * as THREE from 'three';
import type { Handedness } from '../core/types.ts';

export interface TrackedXrController {
  index: number;
  controller: THREE.Group;
  inputSource: XRInputSource;
}

/**
 * Tracks the exact 1:1 mapping between Three.js `renderer.xr.getController(i)`
 * slots and WebXR `XRInputSource` handedness (`'left'` | `'right'`) via
 * `'connected'` / `'disconnected'` events.
 *
 * IMPORTANT: In Three.js `WebXRManager`, `getController(0/1)` slot indices do
 * NOT always match `session.inputSources[0/1]` indices—especially after exiting
 * and re-entering VR or when controllers reconnect in a different order.
 * Always resolve left/right controllers through this tracker!
 */
export class XrControllerTracker {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly slotSources: Array<XRInputSource | null> = [null, null];
  private readonly cleanups: Array<() => void> = [];

  constructor(renderer: THREE.WebGLRenderer) {
    this.renderer = renderer;

    for (let i = 0; i < 2; i++) {
      const ctrl = renderer.xr.getController(i);
      const onConnected = (event: { data?: XRInputSource }) => {
        if (event.data) {
          this.slotSources[i] = event.data;
        }
      };
      const onDisconnected = () => {
        this.slotSources[i] = null;
      };
      ctrl.addEventListener('connected', onConnected as never);
      ctrl.addEventListener('disconnected', onDisconnected as never);
      this.cleanups.push(() => {
        ctrl.removeEventListener('connected', onConnected as never);
        ctrl.removeEventListener('disconnected', onDisconnected as never);
      });
    }

    const onSessionEnd = () => {
      this.slotSources[0] = null;
      this.slotSources[1] = null;
    };
    renderer.xr.addEventListener('sessionend', onSessionEnd);
    this.cleanups.push(() => {
      renderer.xr.removeEventListener('sessionend', onSessionEnd);
    });
  }

  /**
   * Resolves the exact Three.js controller Group and live `XRInputSource`
   * corresponding to `'left'` or `'right'` hand.
   */
  getHand(handedness: Handedness): TrackedXrController | null {
    const session = this.renderer.xr.getSession();
    if (!this.renderer.xr.isPresenting || !session) return null;

    // 1. Authoritative lookup via Three.js controller `connected` event bindings
    for (let i = 0; i < 2; i++) {
      const src = this.slotSources[i];
      if (src && src.handedness === handedness) {
        return {
          index: i,
          controller: this.renderer.xr.getController(i),
          inputSource: src,
        };
      }
    }

    // 2. Safe fallback if a session started with controllers already connected
    //    before listeners ran (or under a WebXR polyfill/emulator)
    const sources = session.inputSources;
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      if (src.handedness === handedness) {
        const slotIdx = i < 2 ? i : 0;
        return {
          index: slotIdx,
          controller: this.renderer.xr.getController(slotIdx),
          inputSource: src,
        };
      }
    }

    return null;
  }

  /**
   * Returns all currently tracked controllers (up to 2).
   */
  getAllHands(): TrackedXrController[] {
    const out: TrackedXrController[] = [];
    const left = this.getHand('left');
    if (left) out.push(left);
    const right = this.getHand('right');
    if (right) out.push(right);
    return out;
  }

  dispose(): void {
    for (const fn of this.cleanups) {
      fn();
    }
    this.cleanups.length = 0;
    this.slotSources[0] = null;
    this.slotSources[1] = null;
  }
}
