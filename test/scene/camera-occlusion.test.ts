import { describe, expect, it } from '@jest/globals';
import * as THREE from 'three';
import { sanitizeSettings } from '../../src/core/settings.ts';
import {
  CAMERA_OCCLUSION_FADE_SEC,
  CAMERA_OCCLUSION_UNIFORMS,
  DEFAULT_CAMERA_OCCLUSION_PARAMS,
  applyCameraOcclusionFade,
  computeCameraOcclusionOpacity,
  resetCameraOcclusion,
  stepCameraOcclusion,
} from '../../src/scene/camera-occlusion.ts';
import { LocalPlayerShadowCaster } from '../../src/scene/avatars.ts';

describe('Camera-to-ball occlusion fade (aiming mode & elevated greens)', () => {
  it('fades structures between camera and ball while preserving behind-ball, off-axis, and flat-green turf', () => {
    const camPos: [number, number, number] = [0, 1.2, 2.0];
    const ballPos: [number, number, number] = [0, 0.05, 0.0];

    // Windmill pillar/lintel right on the sightline halfway between camera and ball
    const midBlocking: [number, number, number] = [0, 0.625, 1.0];
    expect(
      computeCameraOcclusionOpacity(midBlocking, camPos, ballPos)
    ).toBeCloseTo(DEFAULT_CAMERA_OCCLUSION_PARAMS.minOpacity, 3);

    // Structure behind the ball (e.g. windmill ahead of the shot) stays 100% solid
    const behindBall: [number, number, number] = [0, 0.6, -1.5];
    expect(computeCameraOcclusionOpacity(behindBall, camPos, ballPos)).toBe(1);

    // Off-axis structure well to the side of the sightline stays 100% solid
    const sideTree: [number, number, number] = [1.5, 0.625, 1.0];
    expect(computeCameraOcclusionOpacity(sideTree, camPos, ballPos)).toBe(1);

    // Playable green surface (`aboveBallOnly: true`):
    // - Flat turf at ball level (y = 0.0) stays 100% opaque even when along the sightline
    const flatTurf: [number, number, number] = [0, 0.0, 0.5];
    expect(
      computeCameraOcclusionOpacity(flatTurf, camPos, ballPos, {
        aboveBallOnly: true,
      })
    ).toBe(1);

    // - Elevated green/ramp ABOVE the ball (y = 0.625) between camera & ball fades cleanly!
    expect(
      computeCameraOcclusionOpacity(midBlocking, camPos, ballPos, {
        aboveBallOnly: true,
      })
    ).toBeCloseTo(DEFAULT_CAMERA_OCCLUSION_PARAMS.minOpacity, 3);
  });

  it('smoothly fades out over 500ms on entering aim mode and fades back in over 500ms after a shot', () => {
    resetCameraOcclusion();
    expect(CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength.value).toBe(0);

    const cam = new THREE.Vector3(0, 1.2, 2.0);
    const ball: [number, number, number] = [0, 0.02, 0];

    // Halfway into 500ms fade-out (250ms) -> smooth midpoint (0.5)
    const midFadeOut = stepCameraOcclusion(
      CAMERA_OCCLUSION_FADE_SEC * 0.5,
      true,
      cam,
      ball
    );
    expect(midFadeOut).toBeCloseTo(0.5, 4);
    expect(CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength.value).toBeCloseTo(0.5, 4);

    // Full 500ms reached -> full cutout strength (1.0)
    const fullFadeOut = stepCameraOcclusion(
      CAMERA_OCCLUSION_FADE_SEC * 0.5,
      true,
      cam,
      ball
    );
    expect(fullFadeOut).toBe(1);

    // Ball starts moving -> fade back in over 500ms (250ms = 0.5, 500ms = 0)
    const midFadeIn = stepCameraOcclusion(
      CAMERA_OCCLUSION_FADE_SEC * 0.5,
      false,
      cam,
      ball
    );
    expect(midFadeIn).toBeCloseTo(0.5, 4);

    const fullFadeIn = stepCameraOcclusion(
      CAMERA_OCCLUSION_FADE_SEC * 0.5,
      false,
      cam,
      ball
    );
    expect(fullFadeIn).toBe(0);
    expect(CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength.value).toBe(0);
  });

  it('injects Bayer dither cutout + aboveBallOnly uniform into Lambert shaders and persists setting', () => {
    expect(sanitizeSettings({}).occlusionFade).toBe(true);
    expect(sanitizeSettings({ occlusionFade: false }).occlusionFade).toBe(false);

    const groundMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial(),
      { aboveBallOnly: true }
    );
    const fakeShader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: THREE.ShaderLib.lambert.vertexShader,
      fragmentShader: THREE.ShaderLib.lambert.fragmentShader,
    };
    groundMat.onBeforeCompile(
      fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer
    );

    expect(fakeShader.uniforms.uCutoutStrength).toBe(
      CAMERA_OCCLUSION_UNIFORMS.uCutoutStrength
    );
    expect(
      (fakeShader.uniforms.uCutoutAboveBallOnly as { value: number }).value
    ).toBe(1);
    expect(fakeShader.vertexShader).toContain('varying vec3 vOccWorldPos;');
    expect(fakeShader.fragmentShader).toContain('occBayer4(gl_FragCoord.xy)');
    expect(fakeShader.fragmentShader).toContain('uCutoutAboveBallOnly');
    groundMat.dispose();
  });

  it('casts a local player shadow without writing color or depth to the main camera', () => {
    const caster = new LocalPlayerShadowCaster();
    expect(caster.group.visible).toBe(false);

    const headPos = new THREE.Vector3(1.2, 1.65, -2.4);
    const headQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      Math.PI * 0.25
    );
    caster.update(headPos, headQuat, true);
    expect(caster.group.visible).toBe(true);

    const meshes: THREE.Mesh[] = [];
    caster.group.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        meshes.push(obj as THREE.Mesh);
      }
    });
    expect(meshes.length).toBeGreaterThanOrEqual(2);
    for (const m of meshes) {
      expect(m.castShadow).toBe(true);
      expect(m.receiveShadow).toBe(false);
      const mat = m.material as THREE.MeshBasicMaterial;
      expect(mat.colorWrite).toBe(false);
      expect(mat.depthWrite).toBe(false);
    }

    caster.update(headPos, headQuat, false);
    expect(caster.group.visible).toBe(false);
    caster.dispose();
  });
});
