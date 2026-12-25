import * as THREE from 'three';
import {
  resolveHoleViewpoint,
  type HoleDefinition,
} from '../course/schema.ts';

export const CUSTOM_THUMBNAIL_WIDTH = 480;
export const CUSTOM_THUMBNAIL_HEIGHT = 300;

function linearToSrgbByte(linear: number): number {
  const c = Math.max(0, Math.min(1, linear));
  const srgb =
    c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(srgb * 255)));
}

function rrtAndOdtFit(v: number): number {
  const a = v * (v + 0.0245786) - 0.000090537;
  const b = v * (0.983729 * v + 0.432951) + 0.238081;
  return a / b;
}

function acesFilmicToneMap(
  rIn: number,
  gIn: number,
  bIn: number,
  exposure: number
): [number, number, number] {
  const scale = exposure / 0.6;
  const r0 = rIn * scale;
  const g0 = gIn * scale;
  const b0 = bIn * scale;
  const r1 = 0.59719 * r0 + 0.35458 * g0 + 0.04823 * b0;
  const g1 = 0.076 * r0 + 0.90834 * g0 + 0.01566 * b0;
  const b1 = 0.0284 * r0 + 0.13383 * g0 + 0.83777 * b0;
  const r2 = rrtAndOdtFit(r1);
  const g2 = rrtAndOdtFit(g1);
  const b2 = rrtAndOdtFit(b1);
  const rOut = 1.60475 * r2 - 0.53108 * g2 - 0.07367 * b2;
  const gOut = -0.10208 * r2 + 1.10813 * g2 - 0.00605 * b2;
  const bOut = -0.00327 * r2 - 0.07276 * g2 + 1.07602 * b2;
  return [
    Math.max(0, Math.min(1, rOut)),
    Math.max(0, Math.min(1, gOut)),
    Math.max(0, Math.min(1, bOut)),
  ];
}

/**
 * Captures a featured-hole thumbnail directly from the ALREADY-LOADED live
 * Three.js scene into a temporary offscreen WebGLRenderTarget. Never compiles
 * or loads a course/hole just to take a screenshot, never creates an extra
 * WebGL context, and temporarily hides transient overlays (gizmos, ball,
 * putter, avatars, VR panels) for the single offscreen draw call.
 */
export function captureLoadedSceneThumbnail(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  hole: HoleDefinition,
  bounds: THREE.Box3,
  hiddenObjects: ReadonlyArray<THREE.Object3D | null | undefined>,
  width = CUSTOM_THUMBNAIL_WIDTH,
  height = CUSTOM_THUMBNAIL_HEIGHT
): string | null {
  if (typeof document === 'undefined') {
    return null;
  }

  const view = resolveHoleViewpoint(hole, {
    min: [bounds.min.x, bounds.min.y, bounds.min.z],
    max: [bounds.max.x, bounds.max.y, bounds.max.z],
  });

  const camera = new THREE.PerspectiveCamera(60, width / height, 0.08, 220);
  camera.position.set(view.position[0], view.position[1], view.position[2]);
  camera.quaternion.setFromEuler(
    new THREE.Euler(
      (view.pitchDeg * Math.PI) / 180,
      (view.yawDeg * Math.PI) / 180,
      0,
      'YXZ'
    )
  );
  camera.updateMatrixWorld(true);

  const useFloat =
    renderer.capabilities.isWebGL2 &&
    Boolean(renderer.extensions.has('EXT_color_buffer_float'));
  const rt = new THREE.WebGLRenderTarget(width, height, {
    type: useFloat ? THREE.FloatType : THREE.UnsignedByteType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });

  const prevVisibility: Array<{ obj: THREE.Object3D; visible: boolean }> = [];
  for (const obj of hiddenObjects) {
    if (!obj) continue;
    prevVisibility.push({ obj, visible: obj.visible });
    obj.visible = false;
  }

  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevXrEnabled = renderer.xr.enabled;
  try {
    // Temporarily disable XR stereo override so offscreen thumbnail capture works
    // cleanly even when playing a custom course inside a live WebXR session.
    renderer.xr.enabled = false;
    renderer.autoClear = true;
    renderer.setRenderTarget(rt);
    renderer.clear();
    renderer.render(scene, camera);

    const canvas2d = document.createElement('canvas');
    canvas2d.width = width;
    canvas2d.height = height;
    const ctx = canvas2d.getContext('2d');
    if (!ctx) return null;

    const imgData = ctx.createImageData(width, height);
    const dst = imgData.data;
    const useAces = renderer.toneMapping === THREE.ACESFilmicToneMapping;
    const exposure = renderer.toneMappingExposure || 1.05;

    if (useFloat) {
      const pixels = new Float32Array(width * height * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, width, height, pixels);
      for (let y = 0; y < height; y++) {
        const srcRow = (height - 1 - y) * width * 4;
        const dstRow = y * width * 4;
        for (let x = 0; x < width; x++) {
          const si = srcRow + x * 4;
          const di = dstRow + x * 4;
          let r = pixels[si];
          let g = pixels[si + 1];
          let b = pixels[si + 2];
          if (useAces) {
            [r, g, b] = acesFilmicToneMap(r, g, b, exposure);
          }
          dst[di] = linearToSrgbByte(r);
          dst[di + 1] = linearToSrgbByte(g);
          dst[di + 2] = linearToSrgbByte(b);
          dst[di + 3] = 255;
        }
      }
    } else {
      const pixels = new Uint8Array(width * height * 4);
      renderer.readRenderTargetPixels(rt, 0, 0, width, height, pixels);
      for (let y = 0; y < height; y++) {
        const srcRow = (height - 1 - y) * width * 4;
        const dstRow = y * width * 4;
        for (let x = 0; x < width; x++) {
          const si = srcRow + x * 4;
          const di = dstRow + x * 4;
          let r = pixels[si] / 255;
          let g = pixels[si + 1] / 255;
          let b = pixels[si + 2] / 255;
          if (useAces) {
            [r, g, b] = acesFilmicToneMap(r, g, b, exposure);
          }
          dst[di] = linearToSrgbByte(r);
          dst[di + 1] = linearToSrgbByte(g);
          dst[di + 2] = linearToSrgbByte(b);
          dst[di + 3] = 255;
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas2d.toDataURL('image/jpeg', 0.85);
  } catch {
    return null;
  } finally {
    for (const item of prevVisibility) {
      item.obj.visible = item.visible;
    }
    renderer.xr.enabled = prevXrEnabled;
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAutoClear;
    rt.dispose();
  }
}
