import { describe, expect, it, jest } from '@jest/globals';
import * as THREE from 'three';
import {
  AvatarManager,
  AVATAR_FADE_FAR_M,
  AVATAR_FADE_NEAR_M,
  AVATAR_WALK_FADE_FAR_M,
  AVATAR_WALK_FADE_NEAR_M,
  computeAvatarProximityAlpha,
  LOBBY_AVATAR_SCALE,
  type CreateThreeAvatarFn,
} from '../../src/scene/avatars.ts';
import type {
  LobbyAvatarConfig,
  LobbyThreeAvatarController,
} from '../../src/multiplayer/lobby-types.ts';

function createFakeThreeAvatarFactory() {
  const created: Array<{
    avatar: LobbyAvatarConfig | null | undefined;
    preferredColor: string | null | undefined;
    scale: number | undefined;
    controller: LobbyThreeAvatarController<THREE.Group>;
    updateSpy: ReturnType<typeof jest.fn>;
    audioSpy: ReturnType<typeof jest.fn>;
    disposeSpy: ReturnType<typeof jest.fn>;
    headMesh: THREE.Mesh;
    bodyMesh: THREE.Mesh;
    faceMesh: THREE.Mesh;
  }> = [];

  const factory: CreateThreeAvatarFn = (_threeNs, avatar, options) => {
    const group = new THREE.Group();
    group.name = 'lobby-avatar';
    const scale = options?.scale ?? 1;
    group.scale.set(scale, scale, scale);

    const bodyGroup = new THREE.Group();
    bodyGroup.name = 'lobby-avatar-body';
    const bodyMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.4, 0.4, 0.6, 8),
      new THREE.MeshLambertMaterial({ color: options?.preferredColor ?? '#5b8def' })
    );
    bodyMesh.position.set(0, -0.76, 0);
    bodyGroup.add(bodyMesh);

    const headGroup = new THREE.Group();
    headGroup.name = 'lobby-avatar-head';
    headGroup.position.set(0, -0.33, 0); // matches Lobby neckPivotY = 0.2 - 0.53
    const headMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.53, 8, 6),
      new THREE.MeshLambertMaterial({ color: options?.preferredColor ?? '#5b8def' })
    );
    headMesh.position.set(0, 0.53, 0); // centerY - neckPivotY = 0.53

    const faceGroup = new THREE.Group();
    faceGroup.name = 'lobby-avatar-face';
    const faceMesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.2, 0.1, 0.05),
      new THREE.MeshLambertMaterial({ color: '#141820' })
    );
    faceMesh.position.set(0, 0.5, 0.51); // front is +Z in Lobby avatar space
    faceGroup.add(faceMesh);

    headGroup.add(headMesh, faceGroup);
    group.add(bodyGroup, headGroup);

    const updateSpy = jest.fn();
    const audioSpy = jest.fn();
    const opacitySpy = jest.fn();
    const disposeSpy = jest.fn();
    let currentOpacity = options?.opacity ?? 1;

    const applyMatOpacity = (mat: THREE.Material, opacity: number) => {
      mat.transparent = opacity < 0.999;
      mat.opacity = opacity;
      mat.depthWrite = true;
    };

    const controller: LobbyThreeAvatarController<THREE.Group> = {
      group,
      headGroup,
      bodyGroup,
      update: (nextAvatar, nextColor) => {
        updateSpy(nextAvatar, nextColor);
      },
      setExpression: () => {},
      setAudioLevel: (level) => {
        audioSpy(level);
        // Simulate Lobby's rebuildFaceOnly() replacing the face material while preserving opacity
        const oldMat = faceMesh.material as THREE.Material;
        oldMat.dispose();
        const nextMat = new THREE.MeshLambertMaterial({ color: '#141820' });
        applyMatOpacity(nextMat, currentOpacity);
        faceMesh.material = nextMat;
      },
      setOpacity: (opacity) => {
        opacitySpy(opacity);
        currentOpacity = opacity;
        applyMatOpacity(bodyMesh.material as THREE.Material, opacity);
        applyMatOpacity(headMesh.material as THREE.Material, opacity);
        applyMatOpacity(faceMesh.material as THREE.Material, opacity);
      },
      dispose: () => {
        disposeSpy();
        bodyMesh.geometry.dispose();
        (bodyMesh.material as THREE.Material).dispose();
        headMesh.geometry.dispose();
        (headMesh.material as THREE.Material).dispose();
        faceMesh.geometry.dispose();
        (faceMesh.material as THREE.Material).dispose();
      },
    };

    created.push({
      avatar,
      preferredColor: options?.preferredColor,
      scale: options?.scale,
      controller,
      updateSpy,
      audioSpy,
      disposeSpy,
      headMesh,
      bodyMesh,
      faceMesh,
    });
    return controller;
  };

  return { factory, created };
}

describe('AvatarManager with Lobby 3D avatars', () => {
  it('mounts Lobby 3D avatars facing -Z with upright body yaw, independent head pitch, shadows, and exact head anchoring', () => {
    const { factory, created } = createFakeThreeAvatarFactory();
    const manager = new AvatarManager({ createThreeAvatar: factory });

    const avatarCfg: LobbyAvatarConfig = {
      type: 'parametric',
      version: 1,
      hat: 'cap',
    };
    // Player looking down 45 deg along -Z
    const pitchedDownQuat = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(1, 0, 0),
      -Math.PI / 4
    );

    manager.syncPeers(
      [
        {
          clientId: 'peer-1',
          alias: 'Alice',
          avatarColor: '#22c55e',
          avatar: avatarCfg,
          headPos: [2, 1.6, -3],
          headQuat: [
            pitchedDownQuat.x,
            pitchedDownQuat.y,
            pitchedDownQuat.z,
            pitchedDownQuat.w,
          ],
          speaking: false,
        },
      ],
      true
    );

    expect(created).toHaveLength(1);
    const entry = created[0];
    expect(entry.avatar).toEqual(avatarCfg);
    expect(entry.preferredColor).toBe('#22c55e');
    expect(entry.scale).toBeCloseTo(LOBBY_AVATAR_SCALE, 6);

    // Body and head cast shadows, tiny facial features do not
    expect(entry.bodyMesh.castShadow).toBe(true);
    expect(entry.headMesh.castShadow).toBe(true);
    expect(entry.faceMesh.castShadow).toBe(false);

    // Update world matrices and verify Lobby's +Z face points along -Z pitched down 45 deg
    manager.group.updateMatrixWorld(true);
    const worldHeadCenter = new THREE.Vector3();
    entry.headMesh.getWorldPosition(worldHeadCenter);
    expect(worldHeadCenter.x).toBeCloseTo(2, 4);
    expect(worldHeadCenter.y).toBeCloseTo(1.6, 4);
    expect(worldHeadCenter.z).toBeCloseTo(-3, 4);

    // Body stays strictly upright (local +Y === world +Y)
    const bodyUp = new THREE.Vector3(0, 1, 0).applyQuaternion(
      entry.controller.group.quaternion
    );
    expect(bodyUp.x).toBeCloseTo(0, 5);
    expect(bodyUp.y).toBeCloseTo(1, 5);
    expect(bodyUp.z).toBeCloseTo(0, 5);

    // Face forward (+Z in Lobby headGroup space) points forward-and-down (0, -sin45, -cos45)
    const headWorldQuat = new THREE.Quaternion();
    entry.controller.headGroup.getWorldQuaternion(headWorldQuat);
    const faceForward = new THREE.Vector3(0, 0, 1).applyQuaternion(headWorldQuat);
    expect(faceForward.x).toBeCloseTo(0, 4);
    expect(faceForward.y).toBeCloseTo(-Math.SQRT1_2, 4);
    expect(faceForward.z).toBeCloseTo(-Math.SQRT1_2, 4);

    manager.dispose();
    expect(entry.disposeSpy).toHaveBeenCalledTimes(1);
  });

  it('updates Lobby avatar on config changes, drives speaking audio levels, and fades smoothly without opaque depth artifacts', () => {
    const { factory, created } = createFakeThreeAvatarFactory();
    const manager = new AvatarManager({ createThreeAvatar: factory });

    manager.syncPeers(
      [
        {
          clientId: 'peer-2',
          alias: 'Bob',
          avatarColor: '#3b82f6',
          avatar: null,
          headPos: [0, 1.5, -6],
          headQuat: [0, 0, 0, 1],
          speaking: true,
        },
      ],
      true
    );

    const entry = created[0];
    // At far distance (6m), avatar stays opaque with transparent=false & depthWrite=true
    manager.update(0.1, 1.0, [0, 1.5, 0]);
    const headMat = entry.headMesh.material as THREE.MeshLambertMaterial;
    expect(headMat.transparent).toBe(false);
    expect(headMat.depthWrite).toBe(true);
    expect(headMat.opacity).toBe(1);
    expect(entry.audioSpy).toHaveBeenCalled();

    // Moving viewer close (1.6m) in putting mode enables smooth transparency fade via setOpacity()
    // with depthWrite=true so background transparent water does not slice over the avatar
    for (let i = 0; i < 10; i++) {
      manager.update(0.1, 1.5 + i * 0.15, [0, 1.5, -4.4], 'putting');
    }
    expect(headMat.transparent).toBe(true);
    expect(headMat.depthWrite).toBe(true);
    expect(headMat.opacity).toBeGreaterThan(0.05);
    expect(headMat.opacity).toBeLessThan(0.95);
    const rebuiltFaceMat = entry.faceMesh.material as THREE.MeshLambertMaterial;
    expect(rebuiltFaceMat.transparent).toBe(true);
    expect(rebuiltFaceMat.depthWrite).toBe(true);
    expect(rebuiltFaceMat.opacity).toBeCloseTo(headMat.opacity, 2);

    // Same 1.6m distance in Walk / VR mode stays 100% opaque so players can stand close together
    for (let i = 0; i < 12; i++) {
      manager.update(0.1, 3.0 + i * 0.15, [0, 1.5, -4.4], 'walk');
    }
    expect(headMat.transparent).toBe(false);
    expect(headMat.opacity).toBe(1);
    expect(computeAvatarProximityAlpha(AVATAR_WALK_FADE_NEAR_M, 'walk')).toBe(0);
    expect(computeAvatarProximityAlpha(AVATAR_WALK_FADE_FAR_M, 'walk')).toBe(1);
    expect(computeAvatarProximityAlpha(AVATAR_FADE_NEAR_M, 'putting')).toBe(0);
    expect(computeAvatarProximityAlpha(AVATAR_FADE_FAR_M, 'putting')).toBe(1);

    // Updating peer's avatar config calls controller.update() once
    const updatedAvatar: LobbyAvatarConfig = {
      type: 'parametric',
      version: 1,
      hat: 'tophat',
    };
    manager.syncPeers([
      {
        clientId: 'peer-2',
        alias: 'Bob',
        avatarColor: '#ef4444',
        avatar: updatedAvatar,
        headPos: [0, 1.5, -6],
        headQuat: [0, 0, 0, 1],
        speaking: false,
      },
    ]);
    expect(entry.updateSpy).toHaveBeenCalledWith(updatedAvatar, '#ef4444');

    // Stopping speech resets audio level back to 0
    manager.update(0.1, 4.0, [0, 1.5, 0]);
    expect(entry.audioSpy).toHaveBeenLastCalledWith(0);

    manager.dispose();
  });

  it('falls back cleanly to low-poly avatar meshes when Lobby createThreeAvatar is unavailable offline', () => {
    const manager = new AvatarManager({ createThreeAvatar: null });
    manager.syncPeers(
      [
        {
          clientId: 'offline-bot',
          alias: 'GreenBot',
          avatarColor: '#4ade80',
          headPos: [1, 1.4, -2],
          headQuat: [0, 0, 0, 1],
          speaking: false,
        },
      ],
      true
    );

    manager.update(0.016, 1.0, [0, 1.4, 5]);
    expect(manager.getPeerHeadPosition('offline-bot')).toEqual([1, 1.4, -2]);
    expect(manager.group.children).toHaveLength(1);
    manager.dispose();
    expect(manager.group.children).toHaveLength(0);
  });
});
