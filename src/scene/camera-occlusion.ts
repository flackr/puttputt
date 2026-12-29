import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';

export interface CameraOcclusionParams {
  innerRadius: number;
  outerRadius: number;
  ballMargin: number;
  depthFeather: number;
  minOpacity: number;
  elevFeatherStart: number;
  elevFeatherEnd: number;
}

export const DEFAULT_CAMERA_OCCLUSION_PARAMS: CameraOcclusionParams = {
  innerRadius: 0.48,
  outerRadius: 1.05,
  ballMargin: 0.12,
  depthFeather: 0.18,
  minOpacity: 0.22,
  elevFeatherStart: 0.04,
  elevFeatherEnd: 0.18,
};

/** Duration (seconds) to fade obstructing structures out on aim / back in on shot. */
export const CAMERA_OCCLUSION_FADE_SEC = 0.5;

/**
 * Proximity distances (meters from the VR headset) controlling the occluded-only
 * X-ray wireframe overlay for the player's ball and putter in VR.
 * Full strength within `VR_OCCLUSION_XRAY_FULL_DIST_M`, fading smoothly to 0 at
 * `VR_OCCLUSION_XRAY_FADE_END_DIST_M` so distant occluded objects stay uncluttered.
 */
export const VR_OCCLUSION_XRAY_FULL_DIST_M = 2.5;
export const VR_OCCLUSION_XRAY_FADE_END_DIST_M = 4.0;

interface SharedOcclusionUniforms {
  uCutoutStrength: { value: number };
  uCutoutCamPos: { value: THREE.Vector3 };
  uCutoutTargetPos: { value: THREE.Vector3 };
  uCutoutInnerRadius: { value: number };
  uCutoutOuterRadius: { value: number };
  uCutoutBallMargin: { value: number };
  uCutoutDepthFeather: { value: number };
  uCutoutMinOpacity: { value: number };
  uCutoutElevStart: { value: number };
  uCutoutElevEnd: { value: number };
}

/**
 * Single shared uniform table bound by all occluding course materials (walls,
 * windmill, arches, trees, pavilion, and elevated greens) so updating per frame
 * requires zero scene traversals, zero raycasts, and zero heap allocations.
 */
export const CAMERA_OCCLUSION_UNIFORMS: SharedOcclusionUniforms = {
  uCutoutStrength: { value: 0 },
  uCutoutCamPos: { value: new THREE.Vector3() },
  uCutoutTargetPos: { value: new THREE.Vector3() },
  uCutoutInnerRadius: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.innerRadius },
  uCutoutOuterRadius: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.outerRadius },
  uCutoutBallMargin: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.ballMargin },
  uCutoutDepthFeather: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.depthFeather },
  uCutoutMinOpacity: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.minOpacity },
  uCutoutElevStart: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.elevFeatherStart },
  uCutoutElevEnd: { value: DEFAULT_CAMERA_OCCLUSION_PARAMS.elevFeatherEnd },
};

let rawFadeProgress = 0;

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Immediately disables the occlusion cutout (e.g., when switching holes, entering
 * VR, or disabling the setting).
 */
export function resetCameraOcclusion(): void {
  rawFadeProgress = 0;
  CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength.value = 0;
}

/**
 * Smoothly ramps camera-to-ball occlusion fade in/out over `fadeDurationSec`
 * (default 500 ms) in-place with zero allocations.
 *
 * When `wantCutout` transitions from `false -> true` (entering aiming mode),
 * obstructing structures fade out smoothly over 500 ms.
 * When `wantCutout` transitions from `true -> false` (ball starts moving after
 * a putt), they fade smoothly back to solid over 500 ms.
 */
export function stepCameraOcclusion(
  dt: number,
  wantCutout: boolean,
  camPos?: THREE.Vector3,
  targetPos?: Vec3Tuple,
  fadeDurationSec = CAMERA_OCCLUSION_FADE_SEC
): number {
  const step = Math.max(0, dt) / Math.max(1e-4, fadeDurationSec);
  if (wantCutout) {
    rawFadeProgress = Math.min(1, rawFadeProgress + step);
  } else {
    rawFadeProgress = Math.max(0, rawFadeProgress - step);
  }

  const strength = smoothstep(0, 1, rawFadeProgress);
  CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength.value = strength;

  if (strength > 0.001 && camPos && targetPos) {
    CAMERA_OCCLUSION_UNIFORMS.uCutoutCamPos.value.copy(camPos);
    CAMERA_OCCLUSION_UNIFORMS.uCutoutTargetPos.value.set(
      targetPos[0],
      targetPos[1] + 0.05,
      targetPos[2]
    );
  }

  return strength;
}

/**
 * Computes the 0..1 visibility strength of the VR occluded-only X-ray wireframe
 * overlay based on 3D distance from the VR player's head to the target (ball or putter).
 *
 * - Returns `0` whenever disabled (non-VR, sunk/hidden ball, hidden putter).
 * - Returns `1` within `fullDistM` (default 2.5 m — normal VR putting & leaning reach).
 * - Smoothly fades to `0` at `fadeEndDistM` (default 4.0 m) so distant occluded
 *   objects down the fairway never clutter the player's view.
 */
export function computeVrOcclusionXrayStrength(
  viewerPos: Vec3Tuple,
  targetPos: Vec3Tuple,
  enabled: boolean,
  options: {
    fullDistM?: number;
    fadeEndDistM?: number;
  } = {}
): number {
  if (!enabled) return 0;
  const fullDistM = options.fullDistM ?? VR_OCCLUSION_XRAY_FULL_DIST_M;
  const fadeEndDistM = options.fadeEndDistM ?? VR_OCCLUSION_XRAY_FADE_END_DIST_M;

  const dx = targetPos[0] - viewerPos[0];
  const dy = targetPos[1] - viewerPos[1];
  const dz = targetPos[2] - viewerPos[2];
  const dist = Math.hypot(dx, dy, dz);

  if (dist <= fullDistM) return 1;
  if (dist >= fadeEndDistM) return 0;
  return 1 - smoothstep(fullDistM, fadeEndDistM, dist);
}

/**
 * Pure deterministic reference implementation of the fragment shader's
 * camera-to-ball occlusion opacity calculation (used by headless Jest tests).
 *
 * - `strength`: smooth 0..1 transition envelope (0 = solid, 1 = full aiming fade).
 * - `aboveBallOnly`: when true (ground/green surfaces), only fades geometry
 *   elevated above the ball so the turf under the ball always stays solid.
 */
export function computeCameraOcclusionOpacity(
  fragPos: Vec3Tuple,
  camPos: Vec3Tuple,
  targetPos: Vec3Tuple,
  options: {
    strength?: number;
    aboveBallOnly?: boolean;
    params?: CameraOcclusionParams;
  } = {}
): number {
  const strength = clamp01(options.strength ?? 1);
  if (strength <= 0.001) return 1;
  const params = options.params ?? DEFAULT_CAMERA_OCCLUSION_PARAMS;

  const rx = targetPos[0] - camPos[0];
  const ry = targetPos[1] - camPos[1];
  const rz = targetPos[2] - camPos[2];
  const ballDist = Math.hypot(rx, ry, rz);
  if (ballDist <= params.ballMargin + 0.05) return 1;

  const invDist = 1 / ballDist;
  const dirX = rx * invDist;
  const dirY = ry * invDist;
  const dirZ = rz * invDist;

  const fx = fragPos[0] - camPos[0];
  const fy = fragPos[1] - camPos[1];
  const fz = fragPos[2] - camPos[2];
  const proj = fx * dirX + fy * dirY + fz * dirZ;

  const maxCutDist = ballDist - params.ballMargin;
  if (proj <= 0.04 || proj >= maxCutDist) return 1;

  // Smooth fade-out right before the ball plane so there is no hard slicing edge
  const depthFactor =
    1 - smoothstep(maxCutDist - params.depthFeather, maxCutDist, proj);

  // Perpendicular distance from the camera -> ball sightline
  const px = fx - dirX * proj;
  const py = fy - dirY * proj;
  const pz = fz - dirZ * proj;
  const perpDist = Math.hypot(px, py, pz);

  const radialFactor =
    1 - smoothstep(params.innerRadius, params.outerRadius, perpDist);

  // For playable green/ground surfaces, only fade portions ABOVE the ball's elevation
  const elevFactor = options.aboveBallOnly
    ? smoothstep(
        targetPos[1] + params.elevFeatherStart,
        targetPos[1] + params.elevFeatherEnd,
        fragPos[1]
      )
    : 1;

  const cutAmount = depthFactor * radialFactor * elevFactor * strength;
  return 1 - cutAmount * (1 - params.minOpacity);
}

const VERT_PARS_INJECT = /* glsl */ `
#include <common>
varying vec3 vOccWorldPos;
`;

const VERT_MAIN_INJECT = /* glsl */ `
#include <project_vertex>
vec4 occWorldPosition = vec4( transformed, 1.0 );
#ifdef USE_INSTANCING
  occWorldPosition = instanceMatrix * occWorldPosition;
#endif
occWorldPosition = modelMatrix * occWorldPosition;
vOccWorldPos = occWorldPosition.xyz;
`;

const FRAG_PARS_INJECT = /* glsl */ `
#include <common>
uniform float uCutoutStrength;
uniform float uCutoutAboveBallOnly;
uniform vec3 uCutoutCamPos;
uniform vec3 uCutoutTargetPos;
uniform float uCutoutInnerRadius;
uniform float uCutoutOuterRadius;
uniform float uCutoutBallMargin;
uniform float uCutoutDepthFeather;
uniform float uCutoutMinOpacity;
uniform float uCutoutElevStart;
uniform float uCutoutElevEnd;
varying vec3 vOccWorldPos;

float occBayer2(vec2 p) {
  vec2 c = mod(p, 2.0);
  return mod(2.0 * c.x + 3.0 * c.y - 4.0 * c.x * c.y, 4.0);
}

float occBayer4(vec2 fragCoord) {
  vec2 p = floor(fragCoord);
  return (4.0 * occBayer2(p) + occBayer2(floor(p * 0.5)) + 0.5) / 16.0;
}
`;

const FRAG_MAIN_INJECT = /* glsl */ `
#include <clipping_planes_fragment>
if (uCutoutStrength > 0.001) {
  vec3 occRay = uCutoutTargetPos - uCutoutCamPos;
  float occBallDist = length(occRay);
  float occMaxDist = occBallDist - uCutoutBallMargin;
  if (occMaxDist > 0.05) {
    vec3 occDir = occRay / occBallDist;
    vec3 occToFrag = vOccWorldPos - uCutoutCamPos;
    float occProj = dot(occToFrag, occDir);
    if (occProj > 0.04 && occProj < occMaxDist) {
      float occDepthFactor = 1.0 - smoothstep(occMaxDist - uCutoutDepthFeather, occMaxDist, occProj);
      float occPerpDist = length(occToFrag - occDir * occProj);
      float occRadialFactor = 1.0 - smoothstep(uCutoutInnerRadius, uCutoutOuterRadius, occPerpDist);
      float occElevFactor = mix(
        1.0,
        smoothstep(uCutoutTargetPos.y + uCutoutElevStart, uCutoutTargetPos.y + uCutoutElevEnd, vOccWorldPos.y),
        uCutoutAboveBallOnly
      );
      float occAlpha = 1.0 - (occDepthFactor * occRadialFactor * occElevFactor * uCutoutStrength) * (1.0 - uCutoutMinOpacity);
      if (occAlpha < 0.995 && occAlpha < occBayer4(gl_FragCoord.xy)) {
        discard;
      }
    }
  }
}
`;

/**
 * Patches any Three.js `MeshLambertMaterial` or `MeshBasicMaterial` with a
 * zero-draw-call, WebGL1/WebGL2-safe 4x4 Bayer screen-door transparency cutout
 * whenever the geometry lies between the third-person aiming camera and the ball.
 *
 * Pass `{ aboveBallOnly: true }` for playable ground/green surfaces so only
 * elevated hills/ramps/bridges above the ball fade out, never the flat turf under it.
 */
export function applyCameraOcclusionFade<T extends THREE.Material>(
  material: T,
  options: { aboveBallOnly?: boolean } = {}
): T {
  const aboveBallOnlyUniform = { value: options.aboveBallOnly ? 1 : 0 };
  const prevCompile = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    if (typeof prevCompile === 'function') {
      prevCompile.call(material, shader, renderer);
    }
    shader.uniforms.uCutoutStrength = CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength;
    shader.uniforms.uCutoutAboveBallOnly = aboveBallOnlyUniform;
    shader.uniforms.uCutoutCamPos = CAMERA_OCCLUSION_UNIFORMS.uCutoutCamPos;
    shader.uniforms.uCutoutTargetPos =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutTargetPos;
    shader.uniforms.uCutoutInnerRadius =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutInnerRadius;
    shader.uniforms.uCutoutOuterRadius =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutOuterRadius;
    shader.uniforms.uCutoutBallMargin =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutBallMargin;
    shader.uniforms.uCutoutDepthFeather =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutDepthFeather;
    shader.uniforms.uCutoutMinOpacity =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutMinOpacity;
    shader.uniforms.uCutoutElevStart =
      CAMERA_OCCLUSION_UNIFORMS.uCutoutElevStart;
    shader.uniforms.uCutoutElevEnd = CAMERA_OCCLUSION_UNIFORMS.uCutoutElevEnd;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', VERT_PARS_INJECT)
      .replace('#include <project_vertex>', VERT_MAIN_INJECT);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', FRAG_PARS_INJECT)
      .replace('#include <clipping_planes_fragment>', FRAG_MAIN_INJECT);
  };
  material.customProgramCacheKey = () => 'camera-occlusion-dither-v2';
  return material;
}
