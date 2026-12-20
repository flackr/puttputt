import * as THREE from 'three';
import { SoundEffects } from './audio/sfx.ts';
import { FixedStepLoop } from './core/loop.ts';
import { loadSettings } from './core/settings.ts';
import type { PlatformKind, Vec3Tuple } from './core/types.ts';
import { createClubhouseCourse } from './course/builtin/clubhouse.ts';
import {
  compileHole,
  samplePlayableSurfaceHeight,
  type CompiledHole,
} from './course/compiler.ts';
import {
  MotionSwingInput,
  type MagicWindowPose,
} from './input/motion-input.ts';
import { MouseSwingInput } from './input/mouse-input.ts';
import { computeAimYawToward } from './input/swing-math.ts';
import { TouchSwingInput } from './input/touch-input.ts';
import { XrPutterInput } from './input/xr-input.ts';
import {
  LobbyAdapter,
  parseRoomCodeFromSearch,
} from './multiplayer/lobby-client.ts';
import type { LobbyRoomLike } from './multiplayer/lobby-types.ts';
import { SpatialVoiceController } from './multiplayer/spatial-voice.ts';
import { RoomStateSync } from './multiplayer/state-sync.ts';
import { FIXED_PHYSICS_DT } from './physics/constants.ts';
import { createDefaultPutterState } from './physics/putter-impact.ts';
import { WalkableCollider } from './physics/walkable.ts';
import { PhysicsWorld } from './physics/world.ts';
import { AvatarManager, type RemoteAvatarInput } from './scene/avatars.ts';
import { BallVisual } from './scene/ball-visuals.ts';
import { CameraRigController, type WorldPose } from './scene/camera-rig.ts';
import { PutterVisual } from './scene/putter-visual.ts';
import { createSceneRenderer } from './scene/renderer.ts';
import { DomUiController } from './ui/dom-ui.ts';
import { AppStore } from './ui/store.ts';
import { ClubhouseVrBoard } from './ui/vr-panels.ts';
import { VrWristMenu } from './ui/vr-wrist-menu.ts';

function detectPlatform(): PlatformKind {
  if (typeof window === 'undefined') return 'desktop';
  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  return coarse ? 'mobile' : 'desktop';
}

function registerServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./sw.js').catch(() => {
      // Service worker registration is optional in local HTTP dev
    });
  });
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
  const uiRoot = document.getElementById('ui-root');
  if (!canvas || !uiRoot) {
    throw new Error('Missing #game-canvas or #ui-root elements');
  }

  registerServiceWorker();

  const platform = detectPlatform();
  const initialSettings = loadSettings();
  if (platform === 'mobile') {
    // Default shadows OFF on mobile unless the user explicitly chose a setting
    let hasExplicitShadowSetting = false;
    try {
      const rawStored = window.localStorage?.getItem('puttputt:settings:v1');
      if (rawStored) {
        const parsed = JSON.parse(rawStored) as Record<string, unknown>;
        hasExplicitShadowSetting = typeof parsed?.shadowQuality === 'string';
      }
    } catch {
      // ignore storage errors
    }
    if (!hasExplicitShadowSetting) {
      initialSettings.shadowQuality = 'off';
    }
  }
  const inviteCode = parseRoomCodeFromSearch(window.location.search);
  const store = new AppStore({
    platform,
    settings: initialSettings,
    pendingInviteCode: inviteCode,
  });

  // 1. Initialize Three.js + WebXR renderer & audio SFX
  const sceneRenderer = createSceneRenderer(canvas);
  sceneRenderer.applyShadowQuality(initialSettings.shadowQuality);
  const sfx = new SoundEffects();
  sfx.setVolume(initialSettings.sfxVolume);

  const cameraRig = new CameraRigController(
    sceneRenderer.renderer,
    sceneRenderer.camera,
    sceneRenderer.xrRig,
    sceneRenderer.scene,
    canvas,
    {
      onPointerLockChange: (locked) => {
        store.setPointerLocked(locked);
      },
    }
  );

  // 2. Compile & mount the First Environment: 3D Clubhouse & Practice Green
  const clubhouseCourse = createClubhouseCourse();
  const clubhouseHole: CompiledHole = compileHole(
    clubhouseCourse.holes[0],
    clubhouseCourse.environment.terrainColor
  );
  sceneRenderer.scene.add(clubhouseHole.renderGroup);
  sceneRenderer.applyEnvironment(
    clubhouseCourse.environment,
    clubhouseHole.bounds
  );

  // 3. Deterministic 240 Hz Physics World + Live Ball & Putter Visuals
  const fixedLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 8, 0.05);
  const physics = new PhysicsWorld({
    triangles: clubhouseHole.staticTriangles,
    cups: clubhouseHole.cups.map((c) => ({
      id: c.id,
      position: c.position,
      normal: c.normal,
    })),
    oobMinY: clubhouseCourse.holes[0].oobMinY,
    waterLevel: clubhouseCourse.environment.waterLevel,
    ballCollisions: false,
  });
  cameraRig.setWalkableCollider(
    new WalkableCollider(clubhouseHole.staticTriangles)
  );

  const LOCAL_BALL_ID = 'local-player';
  const localBall = physics.spawnBall(LOCAL_BALL_ID, clubhouseHole.tee.position);
  const ballVisual = new BallVisual(initialSettings.ballColor);
  sceneRenderer.scene.add(ballVisual.group);

  const putterState = createDefaultPutterState();
  const putterVisual = new PutterVisual();
  sceneRenderer.scene.add(putterVisual.group);

  // 4. Cross-Platform Unified Physical Putting Inputs
  const mouseSwing = new MouseSwingInput(canvas);
  const touchSwing = new TouchSwingInput(canvas);
  const motionSwing = new MotionSwingInput();
  const xrPutter = new XrPutterInput(sceneRenderer.renderer);
  sceneRenderer.scene.add(xrPutter.heldBallMesh);
  store.updatePutting({ motionPermission: motionSwing.getPermissionState() });

  let aimYawRad = computeAimYawToward(
    localBall.position,
    clubhouseHole.cups[0].position
  );

  const alignAimToNearestCup = (): void => {
    let bestCup = clubhouseHole.cups[0];
    let bestDist = Infinity;
    for (const cup of clubhouseHole.cups) {
      const d = Math.hypot(
        cup.position[0] - localBall.position[0],
        cup.position[2] - localBall.position[2]
      );
      if (d < bestDist) {
        bestDist = d;
        bestCup = cup;
      }
    }
    aimYawRad = computeAimYawToward(localBall.position, bestCup.position);
  };

  // Putting keyboard shortcuts (A/D aim, R align cup, T reset tee, Tab aerial preview)
  const puttKeys = new Set<string>();
  window.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT')
    ) {
      return;
    }
    puttKeys.add(e.code);
    if (!store.getState().putting.active) return;

    if (e.code === 'KeyR') {
      alignAimToNearestCup();
    } else if (e.code === 'KeyT') {
      store.getHandlers().resetBallToTee?.();
    } else if (e.code === 'KeyP') {
      store.getHandlers().togglePlaceBallMode?.();
    } else if (e.code === 'Escape' && store.getState().putting.placingBall) {
      store.getHandlers().togglePlaceBallMode?.();
    } else if (e.code === 'Tab') {
      e.preventDefault();
      cameraRig.toggleAerialPreview();
    }
  });
  window.addEventListener('keyup', (e) => {
    puttKeys.delete(e.code);
  });

  // Subscribe to physics events for Web Audio SFX, VR haptics, and UI feedback
  physics.onEvent((ev) => {
    if (ev.type === 'putt') {
      sfx.playPutt(ev.speed);
      xrPutter.triggerImpactHaptic(ev.speed);
      mouseSwing.notifyBallStruck();
      touchSwing.notifyBallStruck();
      motionSwing.notifyBallStruck();
      store.updatePutting({
        strokes: localBall.strokes,
        ballAtRest: false,
        armed: false,
        lastPuttSpeed: ev.speed,
      });
    } else if (ev.type === 'bounce') {
      sfx.playBounce(ev.speed, ev.material);
    } else if (ev.type === 'rim') {
      sfx.playRimRattle(ev.speed);
    } else if (ev.type === 'sunk') {
      sfx.playCupDrop();
      const cup = clubhouseHole.cups.find((c) => c.id === ev.cupId);
      store.updatePutting({
        sunk: true,
        sunkCupLabel: cup?.label ?? 'Cup',
        strokes: ev.strokes,
        ballAtRest: true,
      });
    } else if (ev.type === 'oob') {
      if (ev.reason === 'water') {
        sfx.playSplash();
      } else {
        sfx.playRimRattle(0.4);
      }
      ballVisual.clearTrail();
      alignAimToNearestCup();
      store.updatePutting({
        strokes: localBall.strokes,
        ballAtRest: true,
      });
      store.setStatusBanner({
        kind: 'info',
        text:
          ev.reason === 'off_green'
            ? 'Ball stopped off the green (+1 stroke) — reset onto the green.'
            : 'Out of bounds (+1 stroke) — ball returned to last safe lie.',
      });
    } else if (ev.type === 'rest') {
      alignAimToNearestCup();
      store.updatePutting({ ballAtRest: true });
    }
  });

  // 5. Mount Multiplayer Avatar Manager & World-Space VR Clubhouse Board
  const avatarManager = new AvatarManager();
  sceneRenderer.scene.add(avatarManager.group);

  const boardTransform = clubhouseHole.boardMountTransform ?? {
    position: new THREE.Vector3(0, 1.53, -4.07),
    quaternion: new THREE.Quaternion(),
  };
  const vrBoard = new ClubhouseVrBoard(
    store,
    boardTransform.position,
    boardTransform.quaternion
  );
  vrBoard.attachXrControllers(sceneRenderer.renderer, sceneRenderer.xrRig);
  sceneRenderer.scene.add(vrBoard.mesh);

  // Off-hand VR Wrist Menu (look at wrist or press B/Y to toggle)
  const vrWristMenu = new VrWristMenu(store, {
    snapToBall: () => {
      alignAimToNearestCup();
      cameraRig.snapXrRigToBall(
        localBall.position,
        aimYawRad,
        store.getState().settings.handedness
      );
    },
    goToBoard: () => {
      sceneRenderer.xrRig.position.set(0, 0, -1.2);
      sceneRenderer.xrRig.rotation.y = 0;
    },
  });
  sceneRenderer.scene.add(vrWristMenu.group);

  // Free Practice Ball Placement (click/tap anywhere on green when placingBall=true)
  const placeRaycaster = new THREE.Raycaster();
  const placePointerNdc = new THREE.Vector2();
  const fairwayMesh = clubhouseHole.renderGroup.getObjectByName('surface:fairway');
  canvas.addEventListener('pointerdown', (e) => {
    const st = store.getState();
    if (!st.putting.active || !st.putting.placingBall || !fairwayMesh) return;
    const rect = canvas.getBoundingClientRect();
    placePointerNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
    placePointerNdc.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1;
    placeRaycaster.setFromCamera(placePointerNdc, sceneRenderer.camera);
    const hits = placeRaycaster.intersectObject(fairwayMesh, false);
    if (hits.length > 0) {
      const pt = hits[0].point;
      physics.resetBall(LOCAL_BALL_ID, [pt.x, pt.y, pt.z], false);
      ballVisual.clearTrail();
      alignAimToNearestCup();
      store.updatePutting({
        placingBall: false,
        ballAtRest: true,
        sunk: false,
        sunkCupLabel: null,
      });
      syncPuttingDrivers(true);
      sfx.playPutt(0.3);
    }
  });

  // 6. Mount 2D Desktop/Mobile UI bound to the same shared AppStore
  const domUi = new DomUiController(uiRoot, store);
  void domUi;

  // 7. Lobby Multiplayer & Spatial Voice Lifecycle
  const lobby = new LobbyAdapter();
  let stateSync: RoomStateSync | null = null;
  let spatialVoice: SpatialVoiceController | null = null;
  let unsubSync: (() => void) | null = null;
  let unsubVoice: (() => void) | null = null;

  const cleanupRoomSession = (): void => {
    unsubSync?.();
    unsubSync = null;
    unsubVoice?.();
    unsubVoice = null;
    spatialVoice?.dispose();
    spatialVoice = null;
    stateSync?.dispose();
    stateSync = null;
    avatarManager.syncPeers([]);
    store.setActiveRoomMeta(null);
  };

  const attachRoom = async (room: LobbyRoomLike): Promise<void> => {
    cleanupRoomSession();

    store.setActiveRoomMeta({
      id: room.room.id,
      name: room.room.name,
      code: room.room.code,
      visibility: room.room.visibility,
      isBroadcaster: room.isBroadcaster,
      localClientId: room.clientId,
    });

    stateSync = new RoomStateSync(room);
    spatialVoice = new SpatialVoiceController(
      room,
      store.getState().settings.spatialVoiceMode
    );

    unsubSync = stateSync.subscribe((snap) => {
      store.applyRoomSnapshot(snap);
      if (spatialVoice) {
        spatialVoice.setSpatialMode(snap.config.spatialVoiceMode);
      }
      physics.ballCollisions = snap.config.ballCollisions;
    });

    await stateSync.waitUntilReady();

    const st = store.getState();
    stateSync.publishLocalPlayer({
      alias: st.authUser?.alias ?? 'Player',
      ballColor: st.settings.ballColor,
      avatarColor: st.settings.avatarColor,
      handedness: st.settings.handedness,
      platform: st.platform,
      ready: false,
      voiceJoined: false,
    });

    let lastVoiceJoined = false;
    unsubVoice = spatialVoice.subscribe((voiceSnap) => {
      store.setVoiceSnapshot(voiceSnap);
      if (voiceSnap.connected !== lastVoiceJoined) {
        lastVoiceJoined = voiceSnap.connected;
        stateSync?.patchLocalPlayer({ voiceJoined: voiceSnap.connected });
      }
    });
  };

  const syncPuttingDrivers = (puttingActive: boolean): void => {
    const st = store.getState();
    const isMobile = st.platform === 'mobile';
    const isMotion = isMobile && st.settings.mobileSwingMode === 'motion';
    const useFlatDrivers = puttingActive && !st.inXr && !st.putting.placingBall;

    mouseSwing.setEnabled(useFlatDrivers && !isMobile);
    touchSwing.setEnabled(useFlatDrivers && isMobile, isMotion);
    motionSwing.setEnabled(useFlatDrivers && isMobile && isMotion);

    if (puttingActive && !st.inXr) {
      cameraRig.enterPuttingMode(isMotion && !st.putting.placingBall);
    }
  };

  // Bind UI action handlers (used identically by 2D DOM UI and 3D VR Clubhouse Board)
  store.bindHandlers({
    async signIn() {
      try {
        store.setAuthUser(store.getState().authUser, true);
        const auth = await lobby.signIn(sceneRenderer.isInXr());
        if (auth) {
          store.setAuthUser(auth.user, false);
          await store.getHandlers().refreshRooms?.();
        }
      } catch (err) {
        store.setAuthUser(null, false);
        store.setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Sign-in failed',
        });
      }
    },

    async logout() {
      cleanupRoomSession();
      await lobby.logout();
      store.setAuthUser(null, false);
      store.setRooms([]);
    },

    async refreshRooms() {
      if (!lobby.session) return;
      store.setRoomsLoading(true);
      try {
        const rooms = await lobby.listRooms();
        store.setRooms(rooms, false);
      } catch (err) {
        store.setRoomsLoading(false);
        store.setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to list rooms',
        });
      }
    },

    async createRoom(options) {
      try {
        const room = await lobby.createAndJoinRoom({
          name: options.name,
          visibility: options.visibility,
          persistenceMode: 'p2p_only',
          description: `Clubhouse • ${options.mode === 'turn_based' ? 'Turn-Based' : 'Simultaneous'}`,
        });
        await attachRoom(room);
        await stateSync?.updateConfig({
          mode: options.mode,
          ballCollisions: options.ballCollisions,
          spatialVoiceMode: store.getState().settings.spatialVoiceMode,
        });
        store.setStatusBanner({
          kind: 'success',
          text: `Joined room "${room.room.name}"${room.room.code ? ` (Code: ${room.room.code})` : ''}`,
        });
      } catch (err) {
        store.setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to create room',
        });
      }
    },

    async joinRoom(target) {
      try {
        const room = await lobby.joinRoom(target);
        await attachRoom(room);
        store.setPendingInviteCode(null);
        store.setStatusBanner({
          kind: 'success',
          text: `Connected to "${room.room.name}"`,
        });
      } catch (err) {
        store.setStatusBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : 'Failed to join room',
        });
      }
    },

    async leaveRoom() {
      cleanupRoomSession();
      await lobby.leaveRoom();
      store.setStatusBanner({ kind: 'info', text: 'Left room.' });
      await store.getHandlers().refreshRooms?.();
    },

    async updateRoomConfig(partial) {
      await stateSync?.updateConfig(partial);
    },

    async selectRoomCourse(courseId) {
      const item = store.getState().courses.find((c) => c.id === courseId);
      if (!item) return;
      await stateSync?.selectCourse({
        source: item.source,
        courseId: item.id,
        courseName: item.name,
        courseHash: item.id,
        holeCount: item.holeCount,
      });
    },

    startSoloCourse() {
      store.setMode('playing');
      store.getHandlers().enterPracticePutting?.();
    },

    async startRoomMatch() {
      await stateSync?.setMatchPhase('playing', 0);
      store.setMode('playing');
      store.getHandlers().enterPracticePutting?.();
    },

    enterPracticePutting() {
      store.setMenuCollapsed(true);
      store.updatePutting({ active: true });
      alignAimToNearestCup();
      syncPuttingDrivers(true);
    },

    resetBallToTee() {
      physics.resetBall(LOCAL_BALL_ID, clubhouseHole.tee.position, true);
      ballVisual.clearTrail();
      alignAimToNearestCup();
      store.updatePutting({
        strokes: 0,
        ballAtRest: true,
        sunk: false,
        sunkCupLabel: null,
        armed: false,
        placingBall: false,
      });
      syncPuttingDrivers(store.getState().putting.active);
    },

    togglePlaceBallMode() {
      const next = !store.getState().putting.placingBall;
      store.updatePutting({ placingBall: next, armed: false });
      syncPuttingDrivers(store.getState().putting.active);
      if (next) {
        cameraRig.applyPreset('practice_green');
      } else {
        cameraRig.enterPuttingMode(
          store.getState().platform === 'mobile' &&
            store.getState().settings.mobileSwingMode === 'motion'
        );
      }
    },

    nudgeAimYaw(deltaRad) {
      aimYawRad += deltaRad;
    },

    alignAimToCup() {
      alignAimToNearestCup();
    },

    toggleAerialPreview() {
      cameraRig.toggleAerialPreview();
    },

    async requestMotionSensors() {
      const perm = await motionSwing.requestPermissions();
      store.updatePutting({ motionPermission: perm });
    },

    setMotionArmed(armed) {
      motionSwing.setArmed(armed);
      store.updatePutting({ armed });
    },

    flipMotionSide() {
      motionSwing.flipStanceSide();
    },

    beginTouchPadSwing(touch) {
      touchSwing.beginPadTouch(touch);
      store.updatePutting({ armed: true });
    },

    enterCourseDesigner() {
      store.setMode('designer');
      store.setMenuCollapsed(true);
      store.updatePutting({ active: false });
      syncPuttingDrivers(false);
      cameraRig.applyPreset('island_overview');
      store.setStatusBanner({
        kind: 'info',
        text: 'Course Designer preview camera active — interactive modular + spline authoring lands in Phase 4.',
      });
    },

    returnToClubhouse() {
      store.setMode('clubhouse');
      store.setMenuCollapsed(false);
      store.updatePutting({ active: false });
      syncPuttingDrivers(false);
      cameraRig.applyPreset('practice_green');
    },

    async connectVoice(receiveOnly = false) {
      if (!spatialVoice) return;
      try {
        await spatialVoice.connect({
          receiveOnly,
          masterVolume: store.getState().settings.voiceMasterVolume,
        });
      } catch (err) {
        store.setStatusBanner({
          kind: 'error',
          text:
            err instanceof Error
              ? err.message
              : 'Failed to connect spatial voice',
        });
      }
    },

    disconnectVoice() {
      spatialVoice?.disconnect();
    },

    toggleVoiceMute() {
      if (!spatialVoice) return;
      const snap = spatialVoice.getSnapshot();
      if (!snap.receiveOnly) {
        spatialVoice.setMuted(!snap.muted);
      }
    },

    setPeerVolume(clientId, volume) {
      spatialVoice?.setPeerAudio(clientId, { volume });
    },

    togglePeerMute(clientId, muted) {
      spatialVoice?.setPeerAudio(clientId, { muted });
    },

    async toggleXr() {
      try {
        const presenting = await sceneRenderer.toggleXrSession();
        store.setXrStatus(true, presenting);
        syncPuttingDrivers(store.getState().putting.active);
      } catch (err) {
        store.setStatusBanner({
          kind: 'error',
          text:
            err instanceof Error
              ? `WebXR error: ${err.message}`
              : 'Unable to enter VR session',
        });
      }
    },

    setCameraPreset(preset) {
      store.updatePutting({ active: false });
      syncPuttingDrivers(false);
      cameraRig.applyPreset(preset);
    },

    enterFreeWalk() {
      store.updatePutting({ active: false });
      syncPuttingDrivers(false);
      cameraRig.enterFreeWalk(true);
    },

    updateSettings(partial) {
      const next = store.updateSettings(partial);
      sceneRenderer.applyShadowQuality(next.shadowQuality);
      sfx.setVolume(next.sfxVolume);
      ballVisual.setColor(next.ballColor);
      spatialVoice?.setMasterVolume(next.voiceMasterVolume);
      spatialVoice?.setSpatialMode(next.spatialVoiceMode);
      stateSync?.patchLocalPlayer({
        avatarColor: next.avatarColor,
        ballColor: next.ballColor,
        handedness: next.handedness,
      });
      if (store.getState().putting.active) {
        syncPuttingDrivers(true);
      }
    },
  });

  // Check WebXR capability
  const xrSupported = await sceneRenderer.isXrSupported();
  store.setXrStatus(xrSupported, false);

  // Initialize Lobby session (non-blocking offline-safe)
  const sdkOk = lobby.isSdkAvailable();
  store.setLobbyStatus(sdkOk);
  if (sdkOk) {
    store.setAuthUser(null, true);
    const auth = await lobby.initSession();
    store.setAuthUser(auth?.user ?? null, false);
    if (auth && inviteCode) {
      store.setActiveTab('multiplayer');
      await store.getHandlers().joinRoom?.({ code: inviteCode });
    } else if (inviteCode) {
      store.setActiveTab('multiplayer');
    }
  }

  // Debounced resize handler (prevents 30+ WebGL backbuffer reallocations/sec
  // when mobile on-screen keyboard slides open/closed!)
  let resizeTimer: number | null = null;
  const handleResize = () => {
    if (resizeTimer !== null) window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      resizeTimer = null;
      const w = Math.max(1, canvas.clientWidth || window.innerWidth);
      const h = Math.max(1, canvas.clientHeight || window.innerHeight);
      sceneRenderer.resize(w, h);
    }, 120);
  };
  window.addEventListener('resize', handleResize);
  window.visualViewport?.addEventListener('resize', handleResize);

  // Reusable per-frame scratch buffers (zero allocations in animation loop)
  const listenerPose: WorldPose = {
    position: [0, 1.6, 0],
    quaternion: [0, 0, 0, 1],
    forward: [0, 0, -1],
    up: [0, 1, 0],
  };
  const magicPose: MagicWindowPose = {
    quaternion: [0, 0, 0, 1],
    offsetX: 0,
    offsetZ: 0,
    lookUpFactor: 0,
    handedness: 'right',
  };
  const remoteAvatarInputs: RemoteAvatarInput[] = [];
  const peerSpatialPositions: Record<string, Vec3Tuple> = {};
  let prevTimeMs = performance.now();
  let lastArmedUi = false;
  let lastPeerSyncMs = 0;

  const sampleGround = (x: number, z: number, hintY: number): number =>
    samplePlayableSurfaceHeight(x, z, hintY, clubhouseHole.staticTriangles);

  sceneRenderer.renderer.setAnimationLoop((timeMs) => {
    // Never issue WebGL draw calls while context is lost
    if (sceneRenderer.isContextLost()) return;

    const dt = Math.min(0.05, Math.max(0.001, (timeMs - prevTimeMs) * 0.001));
    prevTimeMs = timeMs;
    const elapsedSec = timeMs * 0.001;

    const currentState = store.getState();
    const presenting = sceneRenderer.isInXr();
    if (presenting !== currentState.inXr) {
      store.setXrStatus(currentState.xrSupported, presenting);
      syncPuttingDrivers(currentState.putting.active);
    }

    // 1. Update active physical putter driver (VR, Desktop Mouse, Mobile Touch, or Magic Window Motion)
    let shaftLengthMeters = 0.88;
    if (presenting) {
      const xrRes = xrPutter.update(
        putterState,
        localBall.position,
        currentState.settings,
        elapsedSec,
        sceneRenderer.camera,
        sampleGround
      );
      shaftLengthMeters = xrPutter.getShaftLength();
      if (xrRes.snapToBall) {
        alignAimToNearestCup();
        cameraRig.snapXrRigToBall(
          localBall.position,
          aimYawRad,
          currentState.settings.handedness
        );
      }
      if (xrRes.dropBallPosition) {
        physics.dropBallFromAir(LOCAL_BALL_ID, xrRes.dropBallPosition);
        ballVisual.clearTrail();
        store.updatePutting({
          ballAtRest: false,
          sunk: false,
          sunkCupLabel: null,
        });
        sfx.playPutt(0.25);
      }
    } else if (
      currentState.putting.active &&
      (!currentState.menuCollapsed || currentState.putting.placingBall)
    ) {
      // Pause putting when menu overlay or free ball-placement mode is open
      putterState.active = false;
      putterState.visible = false;
    } else if (currentState.putting.active) {
      // Smooth keyboard aiming (A/D or ArrowLeft/ArrowRight)
      const aimSpeed = 1.35;
      if (puttKeys.has('KeyA') || puttKeys.has('ArrowLeft')) {
        aimYawRad += aimSpeed * dt;
      }
      if (puttKeys.has('KeyD') || puttKeys.has('ArrowRight')) {
        aimYawRad -= aimSpeed * dt;
      }

      if (currentState.platform === 'mobile') {
        aimYawRad += touchSwing.consumeAimYawDelta();
        if (currentState.settings.mobileSwingMode === 'motion') {
          motionSwing.update(
            putterState,
            localBall.position,
            localBall.atRest,
            aimYawRad,
            currentState.settings,
            dt
          );
        } else {
          touchSwing.update(
            putterState,
            localBall.position,
            localBall.atRest,
            aimYawRad,
            dt
          );
        }
      } else {
        aimYawRad += mouseSwing.consumeAimYawDelta();
        mouseSwing.update(
          putterState,
          localBall.position,
          localBall.atRest,
          aimYawRad,
          currentState.settings,
          dt
        );
      }

      const nowArmed = putterState.active;
      if (nowArmed !== lastArmedUi) {
        lastArmedUi = nowArmed;
        store.updatePutting({ armed: nowArmed });
      }
    } else {
      putterState.active = false;
      putterState.visible = false;
    }

    // 2. Step deterministic 240 Hz physics + test unified putter-ball impact
    if (putterState.active) {
      physics.applyPutterStrike(LOCAL_BALL_ID, putterState);
    }
    fixedLoop.advance(dt, (subDt) => {
      physics.step(subDt);
    });

    // 3. Sync 3D Ball, Putter & Camera visuals
    ballVisual.update(
      localBall,
      dt,
      currentState.putting.active && !presenting ? aimYawRad : null,
      clubhouseHole.cups
    );
    const useMagic =
      !presenting &&
      currentState.putting.active &&
      currentState.platform === 'mobile' &&
      currentState.settings.mobileSwingMode === 'motion';
    // Show full shaft + grip in VR (held in hand); show clean unobstructed putter head only on flat screens
    putterVisual.sync(putterState, shaftLengthMeters, !presenting);

    if (
      !presenting &&
      currentState.putting.active &&
      currentState.menuCollapsed &&
      !currentState.putting.placingBall
    ) {
      cameraRig.updatePuttingCamera(
        dt,
        localBall.position,
        aimYawRad,
        localBall.atRest,
        useMagic ? motionSwing.getMagicWindowPose(aimYawRad, magicPose) : undefined
      );
    } else {
      cameraRig.update(dt, currentState.settings);
    }

    sceneRenderer.updateWater(elapsedSec);
    vrBoard.updateXrPointer(sceneRenderer.renderer);
    vrWristMenu.update(sceneRenderer.renderer, sceneRenderer.camera);

    // 4. Broadcast local head & putter pose + update remote avatars + 3D spatial voice
    cameraRig.getListenerPose(listenerPose);

    if (stateSync) {
      stateSync.publishPose(
        listenerPose.position,
        listenerPose.quaternion,
        timeMs,
        putterState.visible
          ? {
              pos: putterState.position,
              quat: putterState.orientation,
              active: putterState.active,
            }
          : undefined
      );

      // Sync remote avatars & read Lobby poses at 20 Hz (not 60 Hz deep-cloning!)
      if (timeMs - lastPeerSyncMs >= 50) {
        lastPeerSyncMs = timeMs;
        const activeRoom = currentState.activeRoom;
        const poses = stateSync.getPoses();
        const voiceParticipants = currentState.voice.participants;

        remoteAvatarInputs.length = 0;
        for (const key of Object.keys(peerSpatialPositions)) {
          delete peerSpatialPositions[key];
        }

        let fallbackIdx = 0;
        const playersList = activeRoom?.players ?? [];
        const localId = activeRoom?.localClientId ?? '';

        for (const player of playersList) {
          if (player.clientId === localId) continue;

          const pose = poses[player.clientId];
          const angle = fallbackIdx * 1.1 - 0.8;
          fallbackIdx++;
          const headPos: Vec3Tuple = pose
            ? pose.headPos
            : [Math.sin(angle) * 2.4, 1.55, 2.0 + Math.cos(angle) * 1.4];
          const headQuat = pose
            ? pose.headQuat
            : ([0, 0, 0, 1] as [number, number, number, number]);

          const vp = voiceParticipants.find((v) => v.clientId === player.clientId);
          remoteAvatarInputs.push({
            clientId: player.clientId,
            alias: player.alias,
            avatarColor: player.avatarColor,
            headPos,
            headQuat,
            putterPos: pose?.putterPos,
            putterQuat: pose?.putterQuat,
            speaking: Boolean(vp?.speaking),
          });

          peerSpatialPositions[player.clientId] = headPos;
        }

        avatarManager.syncPeers(remoteAvatarInputs);

        if (spatialVoice) {
          spatialVoice.updateSpatialPositions(
            timeMs,
            listenerPose.position,
            listenerPose.forward,
            listenerPose.up,
            peerSpatialPositions
          );
        }
      }

      avatarManager.update(dt, elapsedSec);
    }

    sceneRenderer.renderer.render(sceneRenderer.scene, sceneRenderer.camera);
  });
}

void boot().catch((err) => {
  const uiRoot = document.getElementById('ui-root');
  if (uiRoot) {
    const msg = err instanceof Error ? err.message : String(err);
    uiRoot.innerHTML = `<div class="banner banner-error" style="pointer-events:auto;margin:20px auto;max-width:440px;flex-direction:column;align-items:flex-start;">
      <strong>PuttPutt failed to initialize 3D view</strong>
      <span>${msg}</span>
      <button class="secondary-btn" onclick="window.location.reload()">Retry</button>
    </div>`;
  }
});
