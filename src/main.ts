import * as THREE from 'three';
import {
  AiAnalyzerWorkerClient,
  AiBotWorkerClient,
  AiRoutePlaybackController,
  BotMatchController,
  MAX_PLAYERS_WITH_BOTS,
  assignBotAliases,
  createBotLobbyAvatarConfig,
  createBotPlayerSpec,
  isBotClientId,
  reconcileBotBallColors,
  type BotLiveBallInfo,
  type BotResetCommand,
  type BotStrikeCommand,
} from './ai/index.ts';
import { SoundEffects } from './audio/sfx.ts';
import { AmbientSoundscape } from './audio/soundscape.ts';
import { FixedStepLoop } from './core/loop.ts';
import { loadSettings } from './core/settings.ts';
import type { PlatformKind, Vec3Tuple } from './core/types.ts';
import {
  BUILTIN_COURSES,
  getBuiltinCourseById,
} from './course/builtin/catalog.ts';
import { createClubhouseCourse } from './course/builtin/clubhouse.ts';
import {
  compileHole,
  computeCompiledHoleFingerprint,
  diffCompiledHoleFingerprints,
  HoleCompileCache,
  samplePlayableSurfaceHeight,
  type CompiledHole,
} from './course/compiler.ts';
import {
  resolveFeaturedHoleIndex,
  resolveHoleViewpoint,
  validateCourseDefinition,
  type CourseDefinition,
  type HoleDefinition,
} from './course/schema.ts';
import {
  computeCourseHash,
  computeCourseThumbnailHash,
  createNewCustomCourse,
  deleteSavedCustomCourse,
  doesCustomCourseThumbnailNeedUpdate,
  loadSavedCustomCourse,
  parseCourseJson,
  saveCustomCourse,
  saveCustomCourseThumbnail,
  serializeCourseJson,
} from './course/storage.ts';
import {
  CourseDesignerEngine,
  isSameDesignerSelection,
  isSubPointSelection,
  type DesignerSelection,
  type GizmoActionKind,
} from './designer/editor-state.ts';
import { DesignerAiRouteOverlay } from './designer/ai-overlay.ts';
import { DesignerGizmos } from './designer/gizmos.ts';
import {
  collectGroupDescendantIds,
  findTopLevelGroup,
  getEntitySelectionById,
  isSelectionLocked,
} from './designer/grouping.ts';
import {
  describeHoleSelection,
  listHoleSceneObjects,
} from './designer/shape-tools.ts';
import {
  SoloMatchSession,
  canLocalPlayerPutt,
  evaluateSkipTurnEligibility,
  isBallPlacedOnHole,
  isPlayerFinishedOnHole,
  pickNextTurnPlayer,
  pickSkipTurnPlayer,
  reconcileMatchProgress,
  shouldNotifyLocalTurnStart,
} from './game/match-controller.ts';
import {
  computeReplayShooterPose,
  countReplayWatchers,
  isVrLookingAtBall,
  MatchReplayRecorder,
  parseReplayFile,
  REPLAY_BROADCAST_MAX_AGE_MS,
  ReplayPlayer,
  serializeReplayFile,
  shouldAutoPlayIncomingShotReplay,
  type RecordedShot,
  type ReplayBallState,
  type ReplayFile,
  type ReplayHoleBinding,
  type ReplayPlayerInfo,
  type ShotReplayBroadcast,
} from './game/replay.ts';
import {
  buildScorecardRows,
  getScoreCallout,
  getStrokeCap,
  loadPersonalBest,
  type ScorecardPlayerInfo,
} from './game/scorecard.ts';
import {
  MotionSwingInput,
  type MagicWindowPose,
} from './input/motion-input.ts';
import { MouseSwingInput } from './input/mouse-input.ts';
import { computeCoarseAimYawToward } from './input/swing-math.ts';
import { TouchSwingInput } from './input/touch-input.ts';
import { XrControllerTracker } from './input/xr-controllers.ts';
import { XrPutterInput } from './input/xr-input.ts';
import {
  LobbyAdapter,
  parseRoomCodeFromSearch,
} from './multiplayer/lobby-client.ts';
import {
  isExpectedLobbyWriteError,
  normalizeHexColor,
  swallowExpectedLobbyWriteError,
  type LobbyRoomLike,
  type RoomConnectionStatus,
} from './multiplayer/lobby-types.ts';
import {
  MultiplayerPuttSimulator,
  evaluateSimulationDesync,
  type CompletedStrokeAudit,
  type UnifiedRemoteBallDisturbance,
} from './multiplayer/putt-simulator.ts';
import { enumerateAudioInputDevices } from './multiplayer/audio-input.ts';
import { SpatialVoiceController } from './multiplayer/spatial-voice.ts';
import { resolveRidingWorldPosition } from './physics/moving-obstacles.ts';
import {
  RoomStateSync,
  type CommittedBallState,
  type PuttEvent,
  type PuttEventBallSnapshot,
  type PuttEventKind,
  type RoomPlayerProfile,
  type SyncedRoomSnapshot,
} from './multiplayer/state-sync.ts';
import { BALL_RADIUS, FIXED_PHYSICS_DT } from './physics/constants.ts';
import { createDefaultPutterState } from './physics/putter-impact.ts';
import { WalkableCollider } from './physics/walkable.ts';
import {
  PhysicsWorld,
  type BallState,
  type PhysicsEvent,
} from './physics/world.ts';
import {
  AvatarManager,
  LocalPlayerShadowCaster,
  type RemoteAvatarInput,
} from './scene/avatars.ts';
import { BallVisual } from './scene/ball-visuals.ts';
import {
  computeVrOcclusionXrayStrength,
  resetCameraOcclusion,
  stepCameraOcclusion,
} from './scene/camera-occlusion.ts';
import { CameraRigController, type WorldPose } from './scene/camera-rig.ts';
import { captureLoadedSceneThumbnail } from './scene/course-thumbnail.ts';
import { PutterVisual } from './scene/putter-visual.ts';
import { RemoteBallManager } from './scene/remote-balls.ts';
import { WaterEffectsManager } from './scene/water-effects.ts';
import { createSceneRenderer } from './scene/renderer.ts';
import { DomUiController } from './ui/dom-ui.ts';
import {
  AppStore,
  DEFAULT_DESIGNER_AI_ANALYSIS,
  DEFAULT_MATCH_HUD,
  findCatalogCourse,
  makeCourseSelectionKey,
  parseCourseSelectionKey,
} from './ui/store.ts';
import { ClubhouseVrBoard } from './ui/vr-panels.ts';
import { VrScorecardPanel } from './ui/vr-scorecard.ts';
import { VrTutorialPanel } from './ui/vr-tutorial-panel.ts';
import { VrWristMenu } from './ui/vr-wrist-menu.ts';

function detectPlatform(): PlatformKind {
  if (typeof window === 'undefined') return 'desktop';
  const coarse = window.matchMedia?.('(pointer: coarse)').matches;
  return coarse ? 'mobile' : 'desktop';
}

function registerServiceWorker(onUpdateAvailable: () => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => {
      if (typeof window !== 'undefined') window.location.reload();
    };
  }
  let registration: ServiceWorkerRegistration | null = null;
  let reloadingForUpdate = false;
  let lastUpdateCheckMs = Date.now();

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloadingForUpdate) {
      window.location.reload();
    } else {
      onUpdateAvailable();
    }
  });

  const watchInstalling = (worker: ServiceWorker | null): void => {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (
        worker.state === 'installed' &&
        navigator.serviceWorker.controller
      ) {
        onUpdateAvailable();
      }
    });
  };

  const registerNow = (): void => {
    void navigator.serviceWorker
      .register('./sw.js')
      .then((reg) => {
        registration = reg;
        if (reg.waiting && navigator.serviceWorker.controller) {
          onUpdateAvailable();
        }
        watchInstalling(reg.installing);
        reg.addEventListener('updatefound', () => {
          watchInstalling(reg.installing);
        });
      })
      .catch(() => {
        // Service worker registration is optional in local HTTP dev
      });
  };

  if (document.readyState === 'complete') {
    registerNow();
  } else {
    window.addEventListener('load', registerNow, { once: true });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !registration) return;
    const now = Date.now();
    if (now - lastUpdateCheckMs < 5 * 60_000) return;
    lastUpdateCheckMs = now;
    void registration.update().catch(() => {});
  });

  return () => {
    if (reloadingForUpdate) return;
    reloadingForUpdate = true;
    if (registration?.waiting) {
      registration.waiting.postMessage({ type: 'SKIP_WAITING' });
      window.setTimeout(() => {
        window.location.reload();
      }, 1500);
    } else {
      window.location.reload();
    }
  };
}

async function boot(): Promise<void> {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement | null;
  const uiRoot = document.getElementById('ui-root');
  if (!canvas || !uiRoot) {
    throw new Error('Missing #game-canvas or #ui-root elements');
  }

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

  const reloadAppForUpdate = registerServiceWorker(() => {
    store.setAppUpdateAvailable(true);
  });

  // 1. Initialize Three.js + WebXR renderer, audio SFX, and ambient music/soundscape
  const sceneRenderer = createSceneRenderer(canvas);
  sceneRenderer.applyShadowQuality(initialSettings.shadowQuality);
  const sfx = new SoundEffects();
  sfx.setVolume(initialSettings.sfxVolume);
  const soundscape = new AmbientSoundscape({
    theme: 'coastal',
    ambientVolume: initialSettings.ambientVolume,
    musicVolume: initialSettings.musicVolume,
  });

  // Authoritative 1:1 WebXR left/right hand controller tracker (survives VR exit/re-entry!)
  const xrControllers = new XrControllerTracker(sceneRenderer.renderer);

  const mouseSwing = new MouseSwingInput(canvas);
  const cameraRig = new CameraRigController(
    sceneRenderer.renderer,
    sceneRenderer.camera,
    sceneRenderer.xrRig,
    sceneRenderer.scene,
    canvas,
    {
      onPointerLockChange: (locked) => {
        const prevLocked = store.getState().pointerLocked;
        store.setPointerLocked(locked);
        // If pointer lock is lost while in Desktop Walk Mode (e.g. Esc or alt-tab),
        // fall back cleanly to classic Putt Mode so you're never stuck in an unlocked
        // walk state; pressing W immediately re-enters Walk Mode.
        if (
          prevLocked &&
          !locked &&
          !sceneRenderer.isInXr() &&
          store.getState().platform === 'desktop' &&
          store.getState().mode === 'designer' &&
          cameraRig.isDesignerFlyMode()
        ) {
          cameraRig.exitDesignerFlyMode();
          store.updateDesigner({ flyMode: false });
        }
        if (
          prevLocked &&
          !locked &&
          !sceneRenderer.isInXr() &&
          store.getState().platform === 'desktop' &&
          store.getState().mode !== 'designer' &&
          !replayPlayer.isActive() &&
          store.getState().putting.walkMode &&
          cameraRig.getMode() === 'free_walk'
        ) {
          store.getHandlers().enterPracticePutting?.();
        }
      },
      isSwingArmed: () => mouseSwing.isArmed(),
      canDesignerKeyOrbit: () => {
        const snap = designerEngine.getSnapshot();
        return !snap.selection && snap.multiSelection.length === 0;
      },
      suppressArrowPan: () =>
        store.getState().mode === 'designer' &&
        store.getState().designer.objectsPanelOpen,
      xrControllers,
    }
  );
  cameraRig.setMouseLookSensitivity(initialSettings.mouseLookSensitivity);

  // 2. Active Course & Hole Lifecycle (starts in the 3D Clubhouse & Practice Green)
  const clubhouseCourse = createClubhouseCourse();
  const LOCAL_BALL_ID = 'local-player';
  const fixedLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 24, 0.1);

  const ballVisual = new BallVisual({
    color: initialSettings.ballColor,
    pattern: initialSettings.ballPattern,
    secondaryColor: initialSettings.ballSecondaryColor,
  });
  sceneRenderer.scene.add(ballVisual.group);

  const waterEffects = new WaterEffectsManager();
  sceneRenderer.scene.add(waterEffects.group);

  const remoteBalls = new RemoteBallManager();
  sceneRenderer.scene.add(remoteBalls.group);

  const puttSim = new MultiplayerPuttSimulator();
  const replayRecorder = new MatchReplayRecorder();
  const replayPlayer = new ReplayPlayer();
  let loadedMatchReplay: ReplayFile | null = null;
  let loadedMatchReplayCourse: CourseDefinition | null = null;
  let lastRecordedMatchId = '';
  let lastFlatActivityMs = performance.now();
  let lastVrMovementMs = performance.now();
  let lastVrLookedAtBallMs = 0;
  let lastRemoteReplayEndedMs = -Infinity;
  let activeShotReplayId: string | null = null;
  let activeShotReplayWasRemote = false;
  let pendingSharedReplayEntry: {
    broadcast: ShotReplayBroadcast;
    focusAlias: string;
    expiresAtMs: number;
  } | null = null;
  const replayCamAnchorPos: Vec3Tuple = [0, 0, 0];
  let replayCamAnchorInit = false;
  let lastReplayCamShotKey = '';
  let lastReplayAvatarShotKey = '';
  const replayAvatarInputsScratch: RemoteAvatarInput[] = [];
  const vrHeadPosScratch = new THREE.Vector3();
  const vrHeadForwardScratch = new THREE.Vector3();
  const vrHeadQuatScratch = new THREE.Quaternion();
  const vrHeadPosTupleScratch: Vec3Tuple = [0, 0, 0];
  const vrHeadForwardTupleScratch: Vec3Tuple = [0, 0, -1];
  const lastVrStillHeadPos = new THREE.Vector3();
  const lastVrStillHeadQuat = new THREE.Quaternion();
  let lastVrStillInit = false;
  let vrReplaySkipLatched = false;
  let lastReplayHudSig = '';
  const replayPlayersScratch: Record<string, RoomPlayerProfile> = {};

  // Track Desktop/Mobile user activity so broadcast shot replays never disrupt active players
  const markFlatUserActivity = (): void => {
    lastFlatActivityMs = performance.now();
  };
  window.addEventListener('pointerdown', markFlatUserActivity, { passive: true });
  window.addEventListener('pointermove', markFlatUserActivity, { passive: true });
  window.addEventListener('touchstart', markFlatUserActivity, { passive: true });
  window.addEventListener('touchmove', markFlatUserActivity, { passive: true });
  window.addEventListener('keydown', markFlatUserActivity, { passive: true });
  window.addEventListener('wheel', markFlatUserActivity, { passive: true });

  const putterState = createDefaultPutterState();
  const putterVisual = new PutterVisual();
  sceneRenderer.scene.add(putterVisual.group);

  // 3b. Hybrid 3D Course Designer Engine & Viewport Gizmos
  const designerEngine = new CourseDesignerEngine();
  const designerGizmos = new DesignerGizmos();
  sceneRenderer.scene.add(designerGizmos.group);
  const aiWorkerClient = new AiAnalyzerWorkerClient();
  const aiRoutePlayback = new AiRoutePlaybackController();
  const aiRouteOverlay = new DesignerAiRouteOverlay();
  sceneRenderer.scene.add(aiRouteOverlay.group);
  const botWorkerClient = new AiBotWorkerClient();
  const botController = new BotMatchController();
  let activeBotHoleKey = '';
  let lastBotPosePublishMs = 0;
  let soloBotPuttSeq = 0;
  const finalizedBotStrokeIds = new Set<string>();
  const clubFilteredPlayersScratch: Record<string, RoomPlayerProfile> = {};
  const soloBotPlayersScratch: Record<string, RoomPlayerProfile> = {};
  const soloBotAvatarInputs: RemoteAvatarInput[] = [];
  const botBallInfoScratch: BotLiveBallInfo = {
    position: [0, 0, 0],
    atRest: true,
    sunk: false,
    strokeCount: 0,
    ridingOwnerId: null,
  };
  let lastDesignerAiHoleId = '';
  const aiPlaybackCamAnchorPos: Vec3Tuple = [0, 0, 0];
  let aiPlaybackCamInit = false;
  let aiPlaybackLastStrokeIdx = -1;
  const aiPlaybackAvatarInputsScratch: RemoteAvatarInput[] = [];
  let lastAiAvatarShotKey = '';
  const aiPlaybackSyntheticShot: RecordedShot = {
    id: '__ai_shot__',
    holeIndex: 0,
    shooterClientId: '__ai_golfer__',
    hitTimeSec: 0,
    snapshotTimeSec: 0,
    preShotBalls: [],
    kind: 'putt',
    position: [0, 0, 0],
    velocity: [0, 0, -1],
    lastSafePosition: [0, 0, 0],
    impactSpeed: 1,
    sweetSpot: 1,
    strokeCount: 1,
  };
  const designerCompileCache = new HoleCompileCache();
  let designerPublishTimer: number | null = null;
  let designerDragActive = false;
  let designerPhysicsDirty = false;
  let lastMountedEnvKey = '';
  let lastMountedLavaSig = '';
  let lastDesignerGeometryKey = '';
  let lastDesignerPointerNdc: [number, number] | null = null;
  let designerCtrlHoverActive = false;
  let designerDragDeadzoneStart: { x: number; y: number } | null = null;
  let designerDragPlaneY = 0;
  let designerDragAction: GizmoActionKind = 'move_xz';
  let designerDragAnchor: Vec3Tuple = [0, 0, 0];
  let designerDragOffset: Vec3Tuple = [0, 0, 0];
  let designerDragAxisDir: Vec3Tuple | null = null;
  let designerPendingCycleNext: DesignerSelection | null = null;
  let designerVisualObstacleSec = 0;
  let designerVisualClockInit = false;
  const designerMarqueeEl = document.createElement('div');
  designerMarqueeEl.id = 'des-marquee-box';
  document.body.appendChild(designerMarqueeEl);
  let designerMarqueeState: {
    startClientX: number;
    startClientY: number;
    startNdcX: number;
    startNdcY: number;
    active: boolean;
    clickCandidate: DesignerSelection | null;
  } | null = null;
  const hideDesignerMarquee = (): void => {
    designerMarqueeEl.style.display = 'none';
    designerMarqueeState = null;
  };

  // 4. Cross-Platform Unified Physical Putting Inputs
  const touchSwing = new TouchSwingInput(canvas);
  if (platform === 'desktop') {
    window.addEventListener(
      'pointerdown',
      (e) => {
        const isTouch = e.pointerType === 'touch';
        const isMouse = e.pointerType === 'mouse';
        if (!isTouch && !isMouse) return;
        queueMicrotask(() => {
          const cur = store.getState().putting.lastInputTouch;
          if (isTouch && !cur) {
            store.updatePutting({ lastInputTouch: true });
          } else if (isMouse && cur) {
            store.updatePutting({ lastInputTouch: false });
          }
        });
      },
      { capture: true, passive: true }
    );
  }
  const motionSwing = new MotionSwingInput();
  const xrPutter = new XrPutterInput(sceneRenderer.renderer, xrControllers);
  sceneRenderer.scene.add(xrPutter.heldBallMesh);
  store.updatePutting({ motionPermission: motionSwing.getPermissionState() });

  // Active hole / physics / match runtime state
  let activeCourse: CourseDefinition = clubhouseCourse;
  let activeCourseSource: 'builtin' | 'custom' = 'builtin';
  let activeHoleIndex = -1; // -1 = Clubhouse practice green, 0..N-1 = course hole
  let mountedHoleIndex = -1; // Actual 0-based hole index currently loaded in scene (-1 = Clubhouse)
  const thumbnailHiddenObjects: THREE.Object3D[] = [
    ballVisual.group,
    remoteBalls.group,
    putterVisual.group,
    designerGizmos.group,
    aiRouteOverlay.group,
    xrPutter.heldBallMesh,
  ];
  let activeHole: CompiledHole = compileHole(
    clubhouseCourse.holes[0],
    clubhouseCourse.environment.terrainColor,
    clubhouseCourse.environment.groundColor
  );
  let physics: PhysicsWorld = new PhysicsWorld({
    triangles: activeHole.staticTriangles,
    cups: activeHole.cups.map((c) => ({
      id: c.id,
      position: c.position,
      normal: c.normal,
    })),
    oobMinY: clubhouseCourse.holes[0].oobMinY,
    waterLevel: clubhouseCourse.environment.waterLevel,
    gravity: activeHole.gravity,
    ballCollisions: false,
  });
  let localBall: BallState = physics.spawnBall(
    LOCAL_BALL_ID,
    activeHole.tee.position
  );
  let unsubPhysics: (() => void) | null = null;
  let soloSession: SoloMatchSession | null = null;
  let activeMatchStartTimeMs = Date.now();
  let lastSyncedCommittedStrokeId: string | null = null;
  let lastLocalStrokeId: string | undefined;
  let localDisturbStrokeSeq = 0;
  let pendingLocalCommit: { sunk: boolean; hitCap: boolean } | null = null;
  let localShotWentOob = false;
  let committingLocalShot = false;
  let lastMobileTouchDriverState: { enabled: boolean; aimOnly: boolean } | null =
    null;
  let pendingTurnNotifyAfterPlayback = false;
  const auditedDesyncKeys = new Set<string>();
  let latestRoomSnapshot: SyncedRoomSnapshot | null = null;
  let vrBoardRef: ClubhouseVrBoard | null = null;

  sceneRenderer.scene.add(activeHole.renderGroup);
  sceneRenderer.applyEnvironment(
    clubhouseCourse.environment,
    activeHole.bounds
  );
  const initialWalkable = new WalkableCollider(activeHole.staticTriangles);
  initialWalkable.setDynamicTriangles(activeHole.movingObstacles.dynamicTriangles);
  cameraRig.setWalkableCollider(initialWalkable);

  const getTeeAimYawRad = (): number =>
    ((activeHole.tee.yawDeg ?? 0) * Math.PI) / 180;

  let aimYawRad = getTeeAimYawRad();

  const alignAimToTee = (): void => {
    aimYawRad = getTeeAimYawRad();
  };

  /**
   * Returns the aim direction for every putting method after a shot:
   * - Initial tee shot: exact direction of the tee piece.
   * - After the initial shot: direction toward the nearest cup rounded to 30°
   *   at >= 2.0 m, smoothly becoming more accurate under 2.0 m and exact at <= 0.1 m.
   */
  const getResetToBallAimYawRad = (): number => {
    const dxTee = localBall.position[0] - activeHole.tee.position[0];
    const dzTee = localBall.position[2] - activeHole.tee.position[2];
    if (localBall.strokes === 0 && dxTee * dxTee + dzTee * dzTee < 0.15 * 0.15) {
      return getTeeAimYawRad();
    }
    if (activeHole.cups.length === 0) return getTeeAimYawRad();
    let bestCup = activeHole.cups[0];
    let bestDist = Infinity;
    for (const cup of activeHole.cups) {
      const d = Math.hypot(
        cup.position[0] - localBall.position[0],
        cup.position[2] - localBall.position[2]
      );
      if (d < bestDist) {
        bestDist = d;
        bestCup = cup;
      }
    }
    return computeCoarseAimYawToward(localBall.position, bestCup.position);
  };

  const alignAimToCoarseCup = (): void => {
    aimYawRad = getResetToBallAimYawRad();
  };

  // Stationary viewer anchor used when Appearance -> "Follow ball after putting" is off
  // (holds the shot origin across Desktop, Mobile Touch, and Magic Window)
  const shotViewerPos: Vec3Tuple = [
    localBall.position[0],
    localBall.position[1],
    localBall.position[2],
  ];
  let shotViewerInitialized = false;

  const spectateAnchorPos: Vec3Tuple = [0, 0, 0];
  let spectateAnchorClientId: string | null = null;
  let spectateAnchorInitialized = false;
  const spectateBallStateScratch = {
    pos: [0, 0, 0] as Vec3Tuple,
    moving: false,
    sunk: false,
  };
  const walkPosScratch: Vec3Tuple = [0, 0, 0];
  const walkSpawnScratch: Vec3Tuple = [0, 0, 0];
  const lastWalkAlignedBallPos: Vec3Tuple = [Number.NaN, Number.NaN, Number.NaN];

  const isWalkModeActive = (): boolean => {
    const st = store.getState();
    return (
      st.putting.walkMode &&
      !sceneRenderer.isInXr() &&
      st.platform === 'desktop'
    );
  };

  const exitWalkPuttingStance = (): void => {
    cameraRig.exitWalkPutting();
    mouseSwing.setEnabled(false);
    mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
    if (store.getState().putting.walkPutting) {
      store.updatePutting({ walkPutting: false, armed: false });
    }
  };

  const getNearestCupDistance = (): number => {
    if (activeHole.cups.length === 0) return 10;
    let best = Infinity;
    for (const cup of activeHole.cups) {
      const d = Math.hypot(
        cup.position[0] - localBall.position[0],
        cup.position[2] - localBall.position[2]
      );
      if (d < best) best = d;
    }
    return Number.isFinite(best) ? best : 10;
  };

  const enterWalkPuttingStance = (): void => {
    const st = store.getState();
    const dx = localBall.position[0] - lastWalkAlignedBallPos[0];
    const dy = localBall.position[1] - lastWalkAlignedBallPos[1];
    const dz = localBall.position[2] - lastWalkAlignedBallPos[2];
    if (
      !Number.isFinite(lastWalkAlignedBallPos[0]) ||
      dx * dx + dy * dy + dz * dz > 0.02 * 0.02
    ) {
      alignAimToCoarseCup();
      lastWalkAlignedBallPos[0] = localBall.position[0];
      lastWalkAlignedBallPos[1] = localBall.position[1];
      lastWalkAlignedBallPos[2] = localBall.position[2];
    }
    snapShotViewerToBall();
    cameraRig.enterWalkPutting(
      localBall.position,
      aimYawRad,
      st.settings.handedness,
      true,
      getNearestCupDistance()
    );
    mouseSwing.setWalkPuttingMode(true, st.settings.handedness);
    mouseSwing.setEnabled(true);
    store.updatePutting({ walkPutting: true, armed: false });
  };

  const snapShotViewerToBall = (): void => {
    shotViewerPos[0] = localBall.position[0];
    shotViewerPos[1] = localBall.position[1];
    shotViewerPos[2] = localBall.position[2];
    shotViewerInitialized = true;
    if (store.getState().putting.magicAwayFromBall) {
      store.updatePutting({ magicAwayFromBall: false });
    }
  };

  // Putting & match keyboard shortcuts (A/D aim, T reset tee, B place, Hold Tab scores, H overview)
  const puttKeys = new Set<string>();
  let tabOpenedScorecard = false;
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
    const stNow = store.getState();

    // Active Replay hotkeys: W toggles free Walk mode; Esc/Space skips shot replay;
    // Space pauses, Arrows scrub shots, [ / ] jumps holes, Esc exits saved match replay
    if (replayPlayer.isActive() && !sceneRenderer.isInXr()) {
      if (e.code === 'KeyW' && !e.repeat) {
        if (cameraRig.getMode() !== 'free_walk') {
          e.preventDefault();
          store.getHandlers().toggleReplayWalkMode?.();
          return;
        }
        // When already in free_walk, let W walk forward!
      } else if (replayPlayer.getKind() === 'shot') {
        if (
          (e.code === 'Escape' ||
            (e.code === 'Space' && cameraRig.getMode() !== 'free_walk')) &&
          !e.repeat
        ) {
          e.preventDefault();
          store.getHandlers().skipReplay?.();
          return;
        }
      } else if (replayPlayer.getKind() === 'match') {
        if (e.code === 'Escape' && !cameraRig.isPointerLocked()) {
          e.preventDefault();
          store.getHandlers().exitMatchReplay?.();
          return;
        }
        if (e.code === 'Space' && cameraRig.getMode() !== 'free_walk') {
          e.preventDefault();
          store.getHandlers().toggleReplayPause?.();
          return;
        }
        if (e.code === 'ArrowLeft') {
          e.preventDefault();
          store.getHandlers().stepReplayShot?.(-1);
          return;
        }
        if (e.code === 'ArrowRight') {
          e.preventDefault();
          store.getHandlers().stepReplayShot?.(1);
          return;
        }
        if (e.code === 'BracketLeft') {
          e.preventDefault();
          store.getHandlers().stepReplayHole?.(-1);
          return;
        }
        if (e.code === 'BracketRight') {
          e.preventDefault();
          store.getHandlers().stepReplayHole?.(1);
          return;
        }
      }
    }

    // Hold Tab to peek at the Scorecard during any match (works in Walk, Spectate, and Putting!)
    if (e.code === 'Tab' && stNow.mode !== 'designer' && stNow.match.phase !== 'clubhouse') {
      e.preventDefault();
      if (!e.repeat && !stNow.match.scorecardOpen) {
        tabOpenedScorecard = true;
        store.setScorecardOpen(true);
      }
      return;
    }

    // Course Designer keyboard shortcuts (Undo/Redo, Delete, Rotate Q/E, Drop Ball P)
    if (stNow.mode === 'designer') {
      if (e.key === 'Control' || e.key === 'Alt') {
        updateDesignerPointModifierPreview(e.ctrlKey, e.altKey);
        updateDesignerHoverHighlight(e.ctrlKey, e.altKey);
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
        e.preventDefault();
        if (e.shiftKey) {
          store.getHandlers().designerRedo?.();
        } else {
          store.getHandlers().designerUndo?.();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') {
        e.preventDefault();
        store.getHandlers().designerRedo?.();
        return;
      }
      if (!stNow.putting.active && (e.ctrlKey || e.metaKey)) {
        if (e.code === 'KeyG') {
          e.preventDefault();
          if (e.shiftKey) {
            store.getHandlers().designerUngroupSelected?.();
          } else {
            store.getHandlers().designerGroupSelection?.();
          }
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault();
          store.getHandlers().designerCopySelection?.();
          return;
        }
        if (e.code === 'KeyV') {
          e.preventDefault();
          store.getHandlers().designerPaste?.();
          return;
        }
      }
      if (!stNow.putting.active) {
        if (
          e.code === 'KeyF' &&
          !e.repeat &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          e.preventDefault();
          store.getHandlers().designerToggleFlyMode?.();
          return;
        }
        if (e.code === 'Escape' && cameraRig.isDesignerFlyMode()) {
          e.preventDefault();
          cameraRig.exitDesignerFlyMode();
          store.updateDesigner({ flyMode: false });
          return;
        }
        if (
          e.code === 'Escape' &&
          designerEngine.getSnapshot().polygonLineMode
        ) {
          e.preventDefault();
          designerEngine.setPolygonLineMode(false);
          return;
        }
        if (
          e.code === 'Escape' &&
          designerEngine.getSnapshot().tool === 'pick_anchor'
        ) {
          designerEngine.setTool('select');
          return;
        }
        if (e.code === 'Delete' || e.code === 'Backspace') {
          designerEngine.deleteSelected();
          return;
        }
        if (e.code === 'KeyQ' || e.code === 'KeyE') {
          if (store.getState().designer.flyMode) return;
          const step = e.shiftKey ? 5 : 15;
          const delta = e.code === 'KeyQ' ? step : -step;
          if (designerEngine.rotateSelectedBy(delta)) {
            e.preventDefault();
          }
          return;
        }
        if (
          (e.code === 'ArrowDown' || e.code === 'ArrowUp') &&
          !store.getState().designer.flyMode &&
          store.getState().designer.objectsPanelOpen &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey
        ) {
          const dState = store.getState().designer;
          const holeNow = designerEngine.getActiveHole();
          const items = listHoleSceneObjects(holeNow, dState.objectsFilter);
          if (items.length > 0) {
            e.preventDefault();
            const curSel = designerEngine.getSnapshot().selection;
            let curIdx = -1;
            if (curSel) {
              curIdx = items.findIndex((item) => {
                if (item.selection.kind === 'hole_elevation') {
                  return (
                    curSel.kind === 'hole_elevation' &&
                    curSel.subIndex === item.selection.subIndex
                  );
                }
                if (item.selection.kind === 'tee') {
                  return curSel.kind === 'tee';
                }
                return curSel.id === item.selection.id;
              });
            }
            const stepDir = e.code === 'ArrowDown' ? 1 : -1;
            const nextIdx =
              curIdx < 0
                ? stepDir > 0
                  ? 0
                  : items.length - 1
                : (curIdx + stepDir + items.length) % items.length;
            const targetItem = items[nextIdx];
            designerListHoverActive = false;
            setDesignerHoverState(null, null, null);
            store.updateDesigner({ holeSelected: false });
            designerEngine.setSelection(targetItem.selection, false);
            requestAnimationFrame(() => {
              document
                .querySelector<HTMLElement>('.des-obj-row.selected')
                ?.scrollIntoView({ block: 'nearest' });
            });
          }
          return;
        }
      }
    }

    // Hole Complete / Course Complete modal hotkeys (E = next hole / play again, Q = leave / clubhouse)
    // Works without needing to exit pointer lock in Walk Mode!
    if (
      !e.repeat &&
      stNow.platform === 'desktop' &&
      !sceneRenderer.isInXr() &&
      stNow.mode !== 'designer' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (stNow.match.phase === 'hole_summary' ||
        stNow.match.phase === 'course_complete')
    ) {
      const canAdvance =
        !stNow.match.isMultiplayer ||
        Boolean(stNow.activeRoom?.isHost) ||
        (stNow.activeRoom?.players.length ?? 0) <= 1;
      if (e.code === 'KeyE' && canAdvance) {
        if (stNow.match.phase === 'hole_summary') {
          void store.getHandlers().advanceNextHole?.();
        } else {
          void store.getHandlers().playAgain?.();
        }
        return;
      }
      if (e.code === 'KeyQ') {
        store.getHandlers().returnToClubhouse?.();
        return;
      }
    }

    // Desktop camera mode hotkeys: P -> Putt (leaves pointer lock), W -> Walk, H -> Hole/Island (leaves pointer lock)
    if (
      !e.repeat &&
      stNow.platform === 'desktop' &&
      !sceneRenderer.isInXr() &&
      stNow.mode !== 'designer' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      if (e.code === 'KeyP') {
        store.getHandlers().enterPracticePutting?.();
        return;
      }
      if (e.code === 'KeyH') {
        store.setMenuCollapsed(true);
        store.getHandlers().setCameraPreset?.('island_overview');
        return;
      }
      if (e.code === 'KeyW' && !stNow.putting.walkMode) {
        store.getHandlers().enterFreeWalk?.();
        return;
      }
    }

    if (
      stNow.putting.walkMode &&
      !sceneRenderer.isInXr() &&
      stNow.platform === 'desktop' &&
      stNow.mode !== 'designer'
    ) {
      if (!stNow.menuCollapsed || stNow.match.scorecardOpen) return;
      if (e.code === 'KeyE' && !e.repeat) {
        if (stNow.putting.walkPutting) {
          exitWalkPuttingStance();
        } else {
          const isTurnBasedNow = stNow.match.mode === 'turn_based';
          const readyNow = isTurnBasedNow
            ? !physics.hasMovingBalls()
            : localBall.atRest && !localBall.sunk;
          const allowedNow =
            !stNow.spectating &&
            !puttSim.isTurnBasedPlaybackActive() &&
            !(isTurnBasedNow && committingLocalShot) &&
            pendingLocalCommit === null &&
            readyNow &&
            (stNow.match.phase === 'clubhouse' || stNow.match.canPutt);
          cameraRig.getFreeWalkPosition(walkPosScratch);
          const nearBall =
            Math.hypot(
              walkPosScratch[0] - localBall.position[0],
              walkPosScratch[2] - localBall.position[2]
            ) <= 2.75 &&
            Math.abs(walkPosScratch[1] - 1.65 - localBall.position[1]) <= 1.6;
          if (allowedNow && nearBall) {
            enterWalkPuttingStance();
          }
        }
        return;
      }
      if (e.code === 'KeyR' && !e.repeat) {
        snapFreeWalkToBallOrSpectate();
        return;
      }
      if (e.code === 'KeyT' && !e.repeat && stNow.match.phase === 'clubhouse') {
        exitWalkPuttingStance();
        store.getHandlers().resetBallToTee?.();
        return;
      }
      return;
    }

    if (!stNow.putting.active) return;

    if (
      e.code === 'KeyT' &&
      (stNow.match.phase === 'clubhouse' || stNow.mode === 'designer')
    ) {
      store.getHandlers().resetBallToTee?.();
    } else if (
      e.code === 'KeyB' &&
      (stNow.match.phase === 'clubhouse' || stNow.mode === 'designer')
    ) {
      store.getHandlers().togglePlaceBallMode?.();
    } else if (e.code === 'Escape' && stNow.putting.placingBall) {
      store.getHandlers().togglePlaceBallMode?.();
    }
  });
  window.addEventListener('keyup', (e) => {
    puttKeys.delete(e.code);
    if (e.key === 'Control' || e.key === 'Alt') {
      updateDesignerPointModifierPreview(e.ctrlKey, e.altKey);
      updateDesignerHoverHighlight(e.ctrlKey, e.altKey);
    }
    if (e.code === 'Tab' && tabOpenedScorecard) {
      tabOpenedScorecard = false;
      store.setScorecardOpen(false);
    }
  });
  window.addEventListener('blur', () => {
    puttKeys.clear();
    lastDesignerPointerNdc = null;
    updateDesignerPointModifierPreview(false, false);
    designerGizmos.setSnapPreview(null);
    if (tabOpenedScorecard) {
      tabOpenedScorecard = false;
      store.setScorecardOpen(false);
    }
  });

  // Forward declarations initialized below (needed by mountHole & physics callbacks)
  let stateSync: RoomStateSync | null = null;

  const getLiveObstacleSec = (): number => {
    const nowMs = stateSync ? stateSync.getRoomNowMs() : Date.now();
    return Math.max(0, (nowMs - activeMatchStartTimeMs) * 0.001);
  };

  const playPhysicsEventSfx = (ev: PhysicsEvent): void => {
    if (ev.type === 'putt') {
      sfx.playPutt(ev.speed);
    } else if (ev.type === 'bounce') {
      sfx.playBounce(ev.speed, ev.material);
    } else if (ev.type === 'rim') {
      sfx.playRimRattle(ev.speed);
    } else if (ev.type === 'sunk') {
      sfx.playCupDrop();
    } else if (ev.type === 'water_splash') {
      waterEffects.spawnBallSplash(
        ev.position,
        ev.intensity,
        ev.skimmed,
        ev.material ?? 'water'
      );
      sfx.playSplash(ev.intensity, ev.skimmed, ev.material ?? 'water');
    } else if (ev.type === 'oob') {
      if (ev.reason !== 'water' && ev.reason !== 'lava') {
        sfx.playRimRattle(0.4);
      }
    } else if (ev.type === 'ball_hit') {
      sfx.playPutt(Math.min(2.5, ev.pair.impactSpeed * 0.8));
    }
  };

  const triggerLocalTurnStart = (): void => {
    if (localBall.oobOffCourse) {
      localBall.oobOffCourse = false;
      localBall.inPlay = true;
    }
    sfx.playYourTurn();
    xrPutter.triggerTurnHaptic();
    vrWristMenu.showTurnNotification(3.2);
    alignAimToCoarseCup();
    snapShotViewerToBall();
    cameraRig.resetSpectateOrbit();
    if (!sceneRenderer.isInXr()) {
      if (isWalkModeActive()) {
        exitWalkPuttingStance();
      } else {
        store.updatePutting({ active: true });
        syncPuttingDrivers(true);
      }
    }
    if (turnNotifyTimer !== null) {
      window.clearTimeout(turnNotifyTimer);
    }
    turnNotificationSeq++;
    store.updateMatch({
      turnNotification: true,
      turnNotificationSeq,
    });
    turnNotifyTimer = window.setTimeout(() => {
      turnNotifyTimer = null;
      store.updateMatch({ turnNotification: false });
    }, 3200);
  };

  const syncRemoteExactPosScratch: Vec3Tuple = [0, 0, 0];
  const resolveActiveMovingSurfaceMotion = (ownerId: string) =>
    activeHole.movingObstacles.getDynamicSurfaceMotion(ownerId);

  const syncPlacedRemoteBallsIntoPhysics = (): void => {
    const useRoom = Boolean(
      latestRoomSnapshot && latestRoomSnapshot.config.ballCollisions
    );
    const useSolo = Boolean(
      !latestRoomSnapshot &&
        soloSession &&
        soloSession.hasBots() &&
        soloSession.ballCollisions
    );
    if ((!useRoom && !useSolo) || activeHoleIndex < 0) {
      return;
    }

    const activeMode = useRoom
      ? latestRoomSnapshot!.config.mode
      : soloSession!.mode;
    const isTurnBased = activeMode === 'turn_based';
    if (
      isTurnBased &&
      (!localBall.atRest ||
        committingLocalShot ||
        pendingLocalCommit !== null ||
        puttSim.getClockMode() === 'local_shot' ||
        puttSim.isTurnBasedPlaybackActive() ||
        physics.hasMovingBalls())
    ) {
      return;
    }

    const activeTurnId = useRoom
      ? latestRoomSnapshot!.match.activeTurnClientId
      : soloSession!.activeTurnClientId;
    const localId = useRoom
      ? latestRoomSnapshot!.localClientId
      : soloSession!.playerId;
    const committedMap = useRoom
      ? latestRoomSnapshot!.committedBalls
      : soloSession!.committedBalls;
    const candidateIds = useRoom
      ? Object.keys(latestRoomSnapshot!.players).sort()
      : soloSession!.bots.map((b) => b.id);
    const simBalls = puttSim.getSimulatedBalls();
    const placedIds = new Set<string>();

    for (const cid of candidateIds) {
      if (cid === localId) continue;
      if (useRoom && latestRoomSnapshot!.players[cid]?.spectator) continue;
      const existing = physics.getBall(cid);
      const committed = committedMap[cid];
      const sim = simBalls.get(cid);
      const committedMatches = Boolean(
        committed && committed.holeIndex === activeHoleIndex
      );
      const simMatches = Boolean(sim && sim.holeIndex === activeHoleIndex);

      // In Simultaneous + Collisions, never overwrite a live rolling remote ball!
      if (!isTurnBased && existing && (!existing.atRest && !existing.sunk)) {
        placedIds.add(cid);
        continue;
      }

      if (!committedMatches && !simMatches) continue;

      const useSim =
        simMatches &&
        (sim!.moving ||
          !committedMatches ||
          committed!.lastStrokeId !== sim!.strokeId);
      const sunk = useSim ? sim!.sunk : committed!.sunk;
      const placed = isBallPlacedOnHole({
        mode: activeMode,
        holeIndex: activeHoleIndex,
        clientId: cid,
        activeTurnClientId: activeTurnId,
        strokeCount: committedMatches ? committed!.strokeCount : 0,
        lastStrokeId: committedMatches ? committed!.lastStrokeId : null,
        sunk,
        moving: useSim ? sim!.moving : false,
        offCourseUntilTurn: useSim
          ? Boolean(sim!.offCourse)
          : Boolean(committed?.offCourseUntilTurn),
        hitStrokeCap: !useSim && Boolean(committed?.hitStrokeCap),
      });
      if (!placed) continue;

      placedIds.add(cid);
      if (!isTurnBased && existing && useSim) {
        // Unified simulation already owns this resting/moving remote ball in mainPhysics
        continue;
      }

      const onInitialTee =
        !useSim &&
        committedMatches &&
        committed!.strokeCount === 0 &&
        !committed!.lastStrokeId &&
        committed!.atRest &&
        !committed!.sunk;
      const exactPos: Vec3Tuple = useSim
        ? sim!.ridingOwnerId && sim!.ridingLocalPos && !sim!.moving
          ? resolveRidingWorldPosition(
              sim!,
              resolveActiveMovingSurfaceMotion,
              syncRemoteExactPosScratch
            )
          : sim!.position
        : onInitialTee
          ? [
              activeHole.tee.position[0],
              activeHole.tee.position[1] + BALL_RADIUS + 0.001,
              activeHole.tee.position[2],
            ]
          : committed!.ridingOwnerId && committed!.ridingLocalPos
            ? resolveRidingWorldPosition(
                committed!,
                resolveActiveMovingSurfaceMotion,
                syncRemoteExactPosScratch
              )
            : committed!.position;
      const ridingAnchor = useSim
        ? !sim!.moving && sim!.ridingOwnerId && sim!.ridingLocalPos
          ? { ownerId: sim!.ridingOwnerId, localPos: sim!.ridingLocalPos }
          : null
        : !onInitialTee && committed!.ridingOwnerId && committed!.ridingLocalPos
          ? {
              ownerId: committed!.ridingOwnerId,
              localPos: committed!.ridingLocalPos,
            }
          : null;

      const peerStrokes = committedMatches
        ? committed!.strokeCount
        : useRoom
          ? (latestRoomSnapshot!.scores[cid]?.strokesByHole?.[activeHoleIndex] ?? 0)
          : (soloSession!.scoresByPlayer[cid]?.strokesByHole?.[activeHoleIndex] ?? 0);

      if (
        !isTurnBased &&
        existing &&
        existing.atRest &&
        existing.sunk === sunk &&
        existing.strokes === peerStrokes &&
        (existing.ridingOwnerId ?? null) === (ridingAnchor?.ownerId ?? null) &&
        Math.abs(existing.position[0] - exactPos[0]) < 1e-4 &&
        Math.abs(existing.position[1] - exactPos[1]) < 1e-4 &&
        Math.abs(existing.position[2] - exactPos[2]) < 1e-4
      ) {
        continue;
      }

      const placedBall = physics.setBallRestingState(
        cid,
        exactPos,
        sunk,
        peerStrokes,
        ridingAnchor
      );
      placedBall.ownerId = cid;
      if (!isTurnBased) {
        puttSim.seedUnifiedRemoteBaseline(
          cid,
          committedMatches ? committed!.lastStrokeId : null,
          exactPos,
          sunk,
          peerStrokes
        );
      }
    }

    for (const b of physics.getAllBalls()) {
      if (b.id !== LOCAL_BALL_ID && !placedIds.has(b.id)) {
        physics.removeBall(b.id);
        const stillInRoster = useRoom
          ? Boolean(latestRoomSnapshot!.players[b.id])
          : Boolean(soloSession!.bots.some((bot) => bot.id === b.id));
        if (!stillInRoster) {
          puttSim.removePeer(b.id);
        }
      }
    }
  };

  const emitLocalPuttEvent = (
    kind: PuttEventKind,
    impactSpeed: number,
    sweetSpot = 1
  ): void => {
    const hitTimeMs = stateSync ? stateSync.getRoomNowMs() : Date.now();
    const rawObstacleSec = Math.max(0, (hitTimeMs - activeMatchStartTimeMs) * 0.001);
    const obstacleTimeSec = puttSim.isUnifiedSimCollisionsActive()
      ? puttSim.getUnifiedSimTick(rawObstacleSec) * FIXED_PHYSICS_DT
      : puttSim.getClockMode() === 'catch_up'
        ? puttSim.getVisualObstacleSec()
        : rawObstacleSec;

    let strokeId = '';
    let publishedEv: PuttEvent | undefined;
    if (stateSync) {
      let otherBalls: PuttEventBallSnapshot[] | undefined;
      if (
        kind === 'putt' &&
        latestRoomSnapshot?.config.mode === 'turn_based' &&
        latestRoomSnapshot.config.ballCollisions &&
        activeHoleIndex >= 0
      ) {
        otherBalls = [];
        for (const b of physics.getAllBalls()) {
          if (b.id === LOCAL_BALL_ID || !b.inPlay) continue;
          otherBalls.push({
            clientId: b.id,
            position: [b.position[0], b.position[1], b.position[2]],
            sunk: b.sunk,
            ...(b.atRest && !b.sunk && b.ridingOwnerId
              ? {
                  ridingOwnerId: b.ridingOwnerId,
                  ridingLocalPos: [
                    b.ridingLocalPos[0],
                    b.ridingLocalPos[1],
                    b.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        }
      }

      const ev = stateSync.publishPuttEvent({
        holeIndex: activeHoleIndex,
        kind,
        hitTimeMs,
        obstacleTimeSec,
        position: localBall.position,
        velocity: localBall.velocity,
        lastSafePosition: localBall.lastSafePosition,
        impactSpeed,
        sweetSpot,
        strokeCount: localBall.strokes,
        otherBalls,
      });
      publishedEv = ev;
      strokeId = ev.strokeId;
      lastLocalStrokeId = ev.strokeId;
    }

    if (kind === 'reset') {
      puttSim.notifyLocalReset(obstacleTimeSec, publishedEv);
    }

    if (kind === 'putt' || kind === 'drop') {
      puttSim.notifyLocalShotStarted(
        obstacleTimeSec,
        fixedLoop,
        strokeId,
        publishedEv
      );
      if (activeHoleIndex >= 0) {
        const localReplayId = getLocalPlayerReplayId();
        const recId = strokeId || `solo-${activeHoleIndex}-${localBall.strokes}-${Math.round(hitTimeMs)}`;
        const fallbackBalls = collectCurrentHoleBallStates();
        // Replace local ball in fallback with its pre-shot resting position/velocity
        const preFallback = fallbackBalls.map((b) =>
          b.clientId === localReplayId
            ? {
                ...b,
                position: [
                  localBall.lastSafePosition[0],
                  localBall.lastSafePosition[1],
                  localBall.lastSafePosition[2],
                ] as Vec3Tuple,
                velocity: [0, 0, 0] as Vec3Tuple,
                atRest: true,
                sunk: false,
                inPlay: true,
                oobOffCourse: false,
                ...(localBall.lastSafeRidingOwnerId
                  ? {
                      ridingOwnerId: localBall.lastSafeRidingOwnerId,
                      ridingLocalPos: [
                        localBall.lastSafeRidingLocalPos[0],
                        localBall.lastSafeRidingLocalPos[1],
                        localBall.lastSafeRidingLocalPos[2],
                      ] as Vec3Tuple,
                    }
                  : {}),
              }
            : b
        );
        replayRecorder.recordShot({
          id: recId,
          holeIndex: activeHoleIndex,
          shooterClientId: localReplayId,
          hitTimeSec: obstacleTimeSec,
          kind,
          position: localBall.position,
          velocity: localBall.velocity,
          lastSafePosition: localBall.lastSafePosition,
          impactSpeed,
          sweetSpot,
          strokeCount: localBall.strokes,
          fallbackPreShotBalls: preFallback,
        });
        syncReplayAvailability();
      }
    }
  };

  /**
   * Checks a completed local simulation audit against the shooter's authoritative
   * `committedBalls`. Logs full reproduction details to console if any ball
   * diverges beyond 1.5 cm or mismatches `sunk` so bugs on built-in courses can
   * be reproduced deterministically!
   */
  const auditCommittedMatchesSimulation = (
    snap: SyncedRoomSnapshot,
    audit?: CompletedStrokeAudit
  ): void => {
    if (activeHoleIndex < 0) return;
    const holeDef = activeCourse.holes[activeHoleIndex];
    const holeName = holeDef?.name ?? `Hole ${activeHoleIndex + 1}`;
    const checkOne = (a: CompletedStrokeAudit) => {
      if (a.holeIndex !== activeHoleIndex) return;
      for (const ballClientId of Object.keys(a.finalBalls)) {
        const committed = snap.committedBalls[ballClientId];
        if (
          !committed ||
          committed.holeIndex !== activeHoleIndex ||
          committed.lastStrokeId !== a.strokeId
        ) {
          continue;
        }
        const key = `${a.strokeId}:${ballClientId}`;
        if (auditedDesyncKeys.has(key)) continue;
        auditedDesyncKeys.add(key);

        const report = evaluateSimulationDesync({
          audit: a,
          ballClientId,
          authoritativePosition: committed.position,
          authoritativeSunk: committed.sunk,
          courseId: activeCourse.id,
          courseName: activeCourse.name,
          holeName,
          mode: snap.config.mode,
          ballCollisions: snap.config.ballCollisions,
        });
        if (report) {
          console.warn(
            `[PuttPutt][SimDesync] Local simulation diverged by ${(report.deltaMeters * 100).toFixed(2)} cm on "${report.courseName}" Hole ${report.holeIndex + 1} (${report.holeName}) — reconciled to shooter's final position. Repro payload:`,
            JSON.stringify(report)
          );
        }
      }
    };

    if (audit) {
      checkOne(audit);
      return;
    }

    // Check every committed ball whose lastStrokeId corresponds to a completed local audit
    const checkedStrokes = new Set<string>();
    for (const committed of Object.values(snap.committedBalls)) {
      if (
        !committed ||
        committed.holeIndex !== activeHoleIndex ||
        !committed.lastStrokeId ||
        checkedStrokes.has(committed.lastStrokeId)
      ) {
        continue;
      }
      checkedStrokes.add(committed.lastStrokeId);
      const found = puttSim.getCompletedAudit(committed.lastStrokeId);
      if (found) {
        checkOne(found);
      }
    }
  };

  const getSinkBannerColor = (strokes: number, par: number): string => {
    if (strokes === 1 || strokes - par <= -2) return '#facc15';
    if (strokes - par <= 0) return '#4ade80';
    return '#38bdf8';
  };

  const notifyPlayerSunkHole = (params: {
    alias: string | null;
    strokes: number;
    par: number;
    knockedIn?: boolean;
    suppressVr?: boolean;
  }): string => {
    const callout = getScoreCallout(params.strokes, params.par, false);
    const strokeWord = params.strokes === 1 ? 'stroke' : 'strokes';
    const text = params.alias
      ? `⛳ ${params.alias}: ${callout} (${params.strokes} ${strokeWord})`
      : params.knockedIn
        ? `⛳ ${callout} — knocked into the cup (${params.strokes} ${strokeWord})!`
        : `⛳ ${callout} (${params.strokes} ${strokeWord})`;
    store.setStatusBanner({ kind: 'success', text });
    if (!params.suppressVr) {
      const vrLabel = params.alias
        ? `⛳ ${params.alias.slice(0, 12).toUpperCase()}: ${callout.toUpperCase()} (${params.strokes})`
        : `⛳ ${callout.toUpperCase()} (${params.strokes})`;
      vrWristMenu.showNotification(
        vrLabel,
        getSinkBannerColor(params.strokes, params.par),
        3.6
      );
    }
    return callout;
  };

  const notifyLocalStrokeLimitReached = (
    cap: number,
    options: { wasOob?: boolean; knockedOob?: boolean; playSound?: boolean } = {}
  ): void => {
    localBall.sunk = true;
    localBall.inCup = false;
    localBall.inPlay = false;
    ballVisual.group.visible = false;
    ballVisual.clearTrail();
    store.updatePutting({
      strokes: localBall.strokes,
      sunk: true,
      ballAtRest: true,
      armed: false,
      canResetBall: false,
      resetIsFree: false,
    });
    store.updateMatch({ lastHoleCallout: 'Stroke Limit' });
    if (options.playSound !== false) {
      sfx.playRimRattle(0.45);
    }
    const waitingTail = stateSync ? ' — waiting for next hole.' : '.';
    const text = options.knockedOob
      ? `Stroke limit reached (${cap}/${cap}) after being knocked out of bounds${waitingTail}`
      : options.wasOob
        ? `Stroke limit reached (${cap}/${cap}) after penalty${waitingTail}`
        : `Stroke limit reached (${cap}/${cap})${waitingTail}`;
    store.setStatusBanner({ kind: 'info', text });
    vrWristMenu.showNotification(`⛔ STROKE LIMIT (${cap}/${cap})`, '#f59e0b', 4.0);
  };

  const reconcileDisturbedLocalBall = (
    myCommitted: CommittedBallState,
    shouldAlignAim: boolean
  ): void => {
    const prevStrokes = localBall.strokes;
    const wasSunk = localBall.sunk;
    lastSyncedCommittedStrokeId = myCommitted.lastStrokeId;
    physics.setBallRestingState(
      LOCAL_BALL_ID,
      myCommitted.position,
      myCommitted.sunk,
      myCommitted.strokeCount,
      myCommitted.ridingOwnerId && myCommitted.ridingLocalPos
        ? {
            ownerId: myCommitted.ridingOwnerId,
            localPos: myCommitted.ridingLocalPos,
          }
        : null
    );
    const hitCap = Boolean(myCommitted.hitStrokeCap);
    if (hitCap) {
      localBall.inCup = false;
      localBall.inPlay = false;
      ballVisual.group.visible = false;
    }
    localBall.oobOffCourse = Boolean(
      myCommitted.offCourseUntilTurn && !myCommitted.sunk && !shouldAlignAim
    );
    if (localBall.oobOffCourse) {
      localBall.inPlay = false;
    }
    const gotPenalty = myCommitted.strokeCount > prevStrokes;
    const newlySunk = myCommitted.sunk && !wasSunk;
    store.updatePutting({
      strokes: localBall.strokes,
      sunk: localBall.sunk,
      ballAtRest: true,
      canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
    });
    if (newlySunk && (hitCap || gotPenalty)) {
      const cap = store.getState().match.strokeCap;
      notifyLocalStrokeLimitReached(cap, { knockedOob: true });
    } else if (newlySunk) {
      const par =
        activeHoleIndex >= 0
          ? (activeCourse.holes[activeHoleIndex]?.par ?? 3)
          : 2;
      const callout = notifyPlayerSunkHole({
        alias: null,
        strokes: localBall.strokes,
        par,
        knockedIn: true,
      });
      store.updateMatch({ lastHoleCallout: callout });
    } else if (gotPenalty) {
      store.setStatusBanner({
        kind: 'info',
        text: myCommitted.offCourseUntilTurn
          ? 'Your ball was knocked out of bounds (+1 stroke) — it will return on your next turn.'
          : 'Your ball was knocked out of bounds (+1 stroke) — reset to its previous lie.',
      });
    }
    if (shouldAlignAim && !localBall.sunk) {
      alignAimToCoarseCup();
      snapShotViewerToBall();
    }
  };

  const configurePuttSimForActiveHole = (
    holeDef: CourseDefinition['holes'][number],
    course: CourseDefinition
  ): void => {
    puttSim.configureHole({
      mainPhysics: physics,
      localBallId: LOCAL_BALL_ID,
      holeIndex: activeHoleIndex,
      cups: activeHole.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: holeDef.oobMinY,
      waterLevel: course.environment.waterLevel,
      obstacleSampler: activeHole.movingObstacles.hasObstacles()
        ? activeHole.movingObstacles.createPhysicsSampler()
        : null,
      updateVisualObstacles: (sec) => {
        if (activeHole.movingObstacles.hasObstacles()) {
          activeHole.movingObstacles.update(sec);
        }
      },
      onRemotePhysicsEvent: (ev) => {
        playPhysicsEventSfx(ev);
      },
      onRemoteSimComplete: (audit) => {
        if (latestRoomSnapshot) {
          auditCommittedMatchesSimulation(latestRoomSnapshot, audit);
        }
        if (isBotClientId(audit.shooterClientId)) {
          void finalizeBotShotAudit(audit.shooterClientId, audit);
        }
      },
      onUnifiedLocalBallDisturbed: (change) => {
        if (
          (change.startedMoving || change.sunk || change.oobPenalized) &&
          latestRoomSnapshot
        ) {
          lastLocalStrokeId = `${latestRoomSnapshot.localClientId}-${activeHoleIndex}-disturbed-${++localDisturbStrokeSeq}`;
        }
        if (change.cancelledLocalShot) {
          mouseSwing.notifyBallStruck();
          touchSwing.notifyBallStruck();
          motionSwing.notifyBallStruck();
          store.updatePutting({
            strokes: localBall.strokes,
            sunk: localBall.sunk,
            ballAtRest: localBall.atRest,
            armed: false,
            canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          });
          store.setStatusBanner({
            kind: 'info',
            text: 'Your ball was bumped right before your putt — stroke cancelled, wait for it to stop.',
          });
        } else if (change.startedMoving) {
          mouseSwing.notifyBallStruck();
          touchSwing.notifyBallStruck();
          motionSwing.notifyBallStruck();
          store.updatePutting({
            ballAtRest: false,
            armed: false,
            canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          });
        }
        if (change.sunk) {
          sfx.playCupDrop();
          const par =
            activeHoleIndex >= 0
              ? (activeCourse.holes[activeHoleIndex]?.par ?? 3)
              : 2;
          const callout = notifyPlayerSunkHole({
            alias: null,
            strokes: localBall.strokes,
            par,
            knockedIn: true,
          });
          store.updatePutting({
            sunk: true,
            strokes: localBall.strokes,
            ballAtRest: true,
            canResetBall: false,
          });
          store.updateMatch({ lastHoleCallout: callout });
          void commitLocalBallToRoom(true, false);
        } else if (change.oobPenalized) {
          const m = store.getState().match;
          const hitCap = m.phase === 'playing' && localBall.strokes >= m.strokeCap;
          if (hitCap) {
            notifyLocalStrokeLimitReached(m.strokeCap, { knockedOob: true });
          } else {
            store.updatePutting({
              strokes: localBall.strokes,
              sunk: localBall.sunk,
              ballAtRest: localBall.atRest,
              canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
            });
            store.setStatusBanner({
              kind: 'info',
              text: 'Your ball was knocked out of bounds (+1 stroke) — reset to last safe lie.',
            });
          }
          void commitLocalBallToRoom(localBall.sunk, hitCap);
        } else if (change.settledToRest) {
          handleLocalBallRest();
        }
      },
      onUnifiedRemoteBallDisturbed: (dist) => {
        if (isBotClientId(dist.clientId)) {
          void finalizeBotDisturbance(dist);
        }
      },
      onTurnPlaybackComplete: (shooterId, audit) => {
        if (isBotClientId(shooterId) && audit) {
          void finalizeBotShotAudit(shooterId, audit);
        }
        // Reconcile any authoritative disturbed-ball lie that arrived while playback was finishing
        if (latestRoomSnapshot) {
          if (audit) {
            auditCommittedMatchesSimulation(latestRoomSnapshot, audit);
          }
          const myCommitted =
            latestRoomSnapshot.committedBalls[latestRoomSnapshot.localClientId];
          if (
            myCommitted &&
            myCommitted.holeIndex === activeHoleIndex &&
            myCommitted.lastStrokeId &&
            myCommitted.lastStrokeId !== lastSyncedCommittedStrokeId &&
            !myCommitted.lastStrokeId.startsWith(
              `${latestRoomSnapshot.localClientId}-`
            )
          ) {
            reconcileDisturbedLocalBall(myCommitted, false);
          }
        }
        if (pendingTurnNotifyAfterPlayback) {
          pendingTurnNotifyAfterPlayback = false;
          if (
            store.getState().match.phase === 'playing' &&
            store.getState().match.isLocalTurn &&
            !localBall.sunk
          ) {
            triggerLocalTurnStart();
          }
        }
      },
    });
    if (latestRoomSnapshot) {
      puttSim.setMatchConfig(
        latestRoomSnapshot.config.mode,
        latestRoomSnapshot.config.ballCollisions,
        latestRoomSnapshot.localClientId
      );
    } else if (soloSession) {
      puttSim.setMatchConfig(
        soloSession.mode,
        soloSession.hasBots() && soloSession.ballCollisions,
        soloSession.playerId
      );
    }
  };

  const finalizeBotShotAudit = async (
    botId: string,
    audit: CompletedStrokeAudit
  ): Promise<void> => {
    const final = audit.finalBalls[botId];
    if (!final || audit.holeIndex !== activeHoleIndex) return;
    if (finalizedBotStrokeIds.has(audit.strokeId)) return;
    finalizedBotStrokeIds.add(audit.strokeId);
    if (finalizedBotStrokeIds.size > 128) {
      const first = finalizedBotStrokeIds.values().next().value;
      if (first) finalizedBotStrokeIds.delete(first);
    }
    const simBall = puttSim.getSimulatedBalls().get(botId);
    const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
    const teePos = activeHole.tee.position;
    const resolvedShotStrokes = Math.max(
      audit.event.strokeCount,
      typeof final.strokes === 'number' ? final.strokes : 0
    );

    if (stateSync && latestRoomSnapshot?.isHost) {
      const snap = stateSync.getSnapshot();
      if (snap.match.phase !== 'playing' || !snap.players[botId]) return;
      const holePar = activeCourse.holes[activeHoleIndex]?.par ?? 3;
      const strokeCap = getStrokeCap(holePar, snap.config.maxStrokesOverPar);
      const hitCap = !final.sunk && resolvedShotStrokes >= strokeCap;
      const finished = final.sunk || hitCap;
      const finalStrokes = hitCap ? strokeCap : resolvedShotStrokes;
      const offCourseUntilTurn =
        snap.config.mode === 'turn_based' &&
        !finished &&
        Boolean(simBall?.offCourse);

      const disturbedBalls: Array<{
        clientId: string;
        position: Vec3Tuple;
        sunk: boolean;
        hitStrokeCap?: boolean;
        strokeCount?: number;
        oobPenalized?: boolean;
        ridingOwnerId?: string | null;
        ridingLocalPos?: Vec3Tuple;
      }> = [];
      if (snap.config.mode === 'turn_based' && snap.config.ballCollisions) {
        for (const [cid, fb] of Object.entries(audit.finalBalls)) {
          if (cid === botId) continue;
          const prev = snap.committedBalls[cid];
          const moved =
            !prev ||
            Math.hypot(
              fb.position[0] - prev.position[0],
              fb.position[1] - prev.position[1],
              fb.position[2] - prev.position[2]
            ) > 0.008 ||
            fb.sunk !== prev.sunk;
          if (!moved) continue;
          const prevStrokes =
            prev?.strokeCount ??
            snap.scores[cid]?.strokesByHole?.[activeHoleIndex] ??
            0;
          const otherSim = puttSim.getSimulatedBalls().get(cid);
          disturbedBalls.push({
            clientId: cid,
            position: fb.position,
            sunk: fb.sunk,
            strokeCount: prevStrokes,
            ...(otherSim?.ridingOwnerId && otherSim.ridingLocalPos
              ? {
                  ridingOwnerId: otherSim.ridingOwnerId,
                  ridingLocalPos: otherSim.ridingLocalPos,
                }
              : {}),
          });
        }
      }

      let nextTurnClientId: string | null | undefined;
      if (snap.config.mode === 'turn_based') {
        const nextScores = {
          ...snap.scores,
          [botId]: {
            strokesByHole: {
              ...(snap.scores[botId]?.strokesByHole ?? {}),
              [activeHoleIndex]: finalStrokes,
            },
            sunkByHole: {
              ...(snap.scores[botId]?.sunkByHole ?? {}),
              [activeHoleIndex]: finished,
            },
          },
        };
        const nextCommitted = {
          ...snap.committedBalls,
          [botId]: {
            holeIndex: activeHoleIndex,
            position: final.position,
            atRest: true,
            sunk: finished,
            strokeCount: finalStrokes,
            lastStrokeId: audit.strokeId,
            ...(offCourseUntilTurn ? { offCourseUntilTurn: true } : {}),
            ...(hitCap ? { hitStrokeCap: true } : {}),
          },
        };
        for (const d of disturbedBalls) {
          const dStrokes = d.strokeCount ?? 0;
          const dFinished = Boolean(d.sunk || d.hitStrokeCap);
          nextCommitted[d.clientId] = {
            holeIndex: activeHoleIndex,
            position: d.position,
            atRest: true,
            sunk: dFinished,
            strokeCount: dStrokes,
            lastStrokeId: `${audit.strokeId}-dist-${d.clientId}`,
          };
          if (dFinished) {
            nextScores[d.clientId] = {
              strokesByHole: {
                ...(snap.scores[d.clientId]?.strokesByHole ?? {}),
                [activeHoleIndex]: Math.max(1, dStrokes),
              },
              sunkByHole: {
                ...(snap.scores[d.clientId]?.sunkByHole ?? {}),
                [activeHoleIndex]: true,
              },
            };
          }
        }
        nextTurnClientId = pickNextTurnPlayer(
          snap.match.turnOrder,
          activeHoleIndex,
          holePar,
          snap.config.maxStrokesOverPar,
          cupPos,
          teePos,
          nextScores,
          nextCommitted,
          botId
        );
      }

      try {
        await stateSync.commitBallAndScore({
          clientId: botId,
          holeIndex: activeHoleIndex,
          position: final.position,
          atRest: true,
          sunk: finished,
          strokeCount: finalStrokes,
          strokeId: audit.strokeId,
          offCourseUntilTurn,
          hitStrokeCap: hitCap,
          ridingOwnerId: simBall?.ridingOwnerId ?? null,
          ridingLocalPos: simBall?.ridingLocalPos,
          recordScore: true,
          ...(nextTurnClientId !== undefined ? { nextTurnClientId } : {}),
          ...(disturbedBalls.length > 0 ? { disturbedBalls } : {}),
        });
      } catch (err) {
        if (!isExpectedLobbyWriteError(err)) {
          console.warn('[PuttPutt] Bot shot commit failed:', err);
        }
        return;
      }
      botController.notifyShotSettled(botId, finished, snap.config.mode);
      for (const d of disturbedBalls) {
        if (isBotClientId(d.clientId)) {
          botController.notifyShotSettled(
            d.clientId,
            Boolean(d.sunk || d.hitStrokeCap),
            snap.config.mode
          );
        }
      }
      return;
    }

    if (soloSession && soloSession.phase === 'playing') {
      const cap = soloSession.getCurrentStrokeCap();
      const holePar = soloSession.getCurrentHole().par;
      const hitCap = !final.sunk && resolvedShotStrokes >= cap;
      const finished = final.sunk || hitCap;
      const finalStrokes = hitCap ? cap : resolvedShotStrokes;
      const offCourseUntilTurn =
        soloSession.mode === 'turn_based' &&
        !finished &&
        Boolean(simBall?.offCourse);

      const soloDisturbed: Array<{
        clientId: string;
        position: Vec3Tuple;
        sunk: boolean;
        strokeCount: number;
        newlySunk: boolean;
        offCourseUntilTurn?: boolean;
        ridingOwnerId?: string | null;
        ridingLocalPos?: Vec3Tuple;
      }> = [];
      if (soloSession.mode === 'turn_based' && soloSession.ballCollisions) {
        for (const [cid, fb] of Object.entries(audit.finalBalls)) {
          if (cid === botId) continue;
          if (cid === soloSession.playerId && soloSession.localSpectating) {
            continue;
          }
          const prev = soloSession.committedBalls[cid];
          const moved =
            !prev ||
            Math.hypot(
              fb.position[0] - prev.position[0],
              fb.position[1] - prev.position[1],
              fb.position[2] - prev.position[2]
            ) > 0.008 ||
            fb.sunk !== prev.sunk;
          if (!moved) continue;
          const prevStrokes =
            prev?.holeIndex === activeHoleIndex
              ? prev.strokeCount
              : (soloSession.scoresByPlayer[cid]?.strokesByHole?.[
                  activeHoleIndex
                ] ?? 0);
          const otherSim = puttSim.getSimulatedBalls().get(cid);
          const dStrokes = Math.max(prevStrokes, fb.sunk ? 1 : 0);
          soloDisturbed.push({
            clientId: cid,
            position: fb.position,
            sunk: fb.sunk,
            strokeCount: dStrokes,
            newlySunk: fb.sunk && !prev?.sunk,
            offCourseUntilTurn: Boolean(!fb.sunk && otherSim?.offCourse),
            ...(otherSim?.ridingOwnerId && otherSim.ridingLocalPos
              ? {
                  ridingOwnerId: otherSim.ridingOwnerId,
                  ridingLocalPos: otherSim.ridingLocalPos,
                }
              : {}),
          });
        }
      }

      soloSession.commitBallState(
        botId,
        {
          position: final.position,
          atRest: true,
          sunk: finished,
          strokeCount: finalStrokes,
          strokeId: audit.strokeId,
          offCourseUntilTurn,
          hitStrokeCap: hitCap,
          ridingOwnerId: simBall?.ridingOwnerId ?? null,
          ridingLocalPos: simBall?.ridingLocalPos,
          ...(soloDisturbed.length > 0
            ? { disturbedBalls: soloDisturbed }
            : {}),
        },
        cupPos,
        teePos
      );
      for (const d of soloDisturbed) {
        if (isBotClientId(d.clientId)) {
          botController.notifyShotSettled(d.clientId, d.sunk, soloSession.mode);
          if (d.newlySunk) {
            const dSpec = soloSession.bots.find((b) => b.id === d.clientId);
            notifyPlayerSunkHole({
              alias: dSpec?.alias ?? 'Bot',
              strokes: d.strokeCount,
              par: holePar,
              knockedIn: true,
            });
          }
        } else if (d.clientId === soloSession.playerId) {
          physics.setBallRestingState(
            LOCAL_BALL_ID,
            d.position,
            d.sunk,
            d.strokeCount,
            d.ridingOwnerId && d.ridingLocalPos
              ? { ownerId: d.ridingOwnerId, localPos: d.ridingLocalPos }
              : null
          );
          if (d.offCourseUntilTurn && !d.sunk) {
            localBall.oobOffCourse = true;
            localBall.inPlay = false;
          }
          store.updatePutting({
            sunk: d.sunk,
            strokes: d.strokeCount,
            ballAtRest: true,
            canResetBall: !d.sunk && physics.canResetBallToLastSafe(LOCAL_BALL_ID),
            resetIsFree: !d.sunk && physics.isNextResetFree(LOCAL_BALL_ID),
          });
          if (d.newlySunk) {
            notifyPlayerSunkHole({
              alias: null,
              strokes: d.strokeCount,
              par: holePar,
              knockedIn: true,
            });
          }
        }
      }
      if (finished) {
        const botSpec = soloSession.bots.find((b) => b.id === botId);
        const alias = botSpec?.alias ?? 'Bot';
        if (hitCap) {
          store.setStatusBanner({
            kind: 'info',
            text: `⛔ ${alias} reached the stroke limit (${finalStrokes}/${cap}).`,
          });
          vrWristMenu.showNotification(
            `⛔ ${alias.slice(0, 12).toUpperCase()}: STROKE LIMIT`,
            '#f59e0b',
            3.2
          );
        } else {
          notifyPlayerSunkHole({
            alias,
            strokes: finalStrokes,
            par: holePar,
          });
        }
      }
      botController.notifyShotSettled(botId, finished, soloSession.mode);
      refreshSoloMatchHud();
      if (
        soloSession.phase === 'playing' &&
        soloSession.mode === 'turn_based' &&
        soloSession.activeTurnClientId === soloSession.playerId &&
        !localBall.sunk
      ) {
        triggerLocalTurnStart();
      }
    }
  };

  const finalizeBotDisturbance = async (
    dist: UnifiedRemoteBallDisturbance
  ): Promise<void> => {
    const botId = dist.clientId;
    if (dist.holeIndex !== activeHoleIndex) return;
    if (finalizedBotStrokeIds.has(dist.strokeId)) return;
    finalizedBotStrokeIds.add(dist.strokeId);
    if (finalizedBotStrokeIds.size > 128) {
      const first = finalizedBotStrokeIds.values().next().value;
      if (first) finalizedBotStrokeIds.delete(first);
    }
    const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
    const teePos = activeHole.tee.position;

    if (stateSync && latestRoomSnapshot?.isHost) {
      const snap = stateSync.getSnapshot();
      if (snap.match.phase !== 'playing' || !snap.players[botId]) return;
      const holePar = activeCourse.holes[activeHoleIndex]?.par ?? 3;
      const strokeCap = getStrokeCap(holePar, snap.config.maxStrokesOverPar);
      const prevStrokes =
        snap.committedBalls[botId]?.holeIndex === activeHoleIndex
          ? snap.committedBalls[botId].strokeCount
          : (snap.scores[botId]?.strokesByHole?.[activeHoleIndex] ?? 0);
      const resolvedStrokes = Math.max(
        prevStrokes,
        dist.strokes,
        dist.sunk ? 1 : 0
      );
      const hitCap = !dist.sunk && resolvedStrokes >= strokeCap;
      const finished = dist.sunk || hitCap;
      const finalStrokes = hitCap ? strokeCap : resolvedStrokes;

      try {
        await stateSync.commitBallAndScore({
          clientId: botId,
          holeIndex: activeHoleIndex,
          position: dist.position,
          atRest: true,
          sunk: finished,
          strokeCount: finalStrokes,
          strokeId: dist.strokeId,
          hitStrokeCap: hitCap,
          ridingOwnerId: dist.ridingOwnerId ?? null,
          ridingLocalPos: dist.ridingLocalPos,
          recordScore: finished || dist.oobPenalized,
        });
      } catch (err) {
        if (!isExpectedLobbyWriteError(err)) {
          console.warn('[PuttPutt] Bot disturbance commit failed:', err);
        }
        return;
      }
      botController.notifyShotSettled(botId, finished, snap.config.mode);
      return;
    }

    if (soloSession && soloSession.phase === 'playing') {
      const cap = soloSession.getCurrentStrokeCap();
      const holePar = soloSession.getCurrentHole().par;
      const prevStrokes =
        soloSession.committedBalls[botId]?.holeIndex === activeHoleIndex
          ? soloSession.committedBalls[botId].strokeCount
          : (soloSession.scoresByPlayer[botId]?.strokesByHole?.[activeHoleIndex] ?? 0);
      const resolvedStrokes = Math.max(
        prevStrokes,
        dist.strokes,
        dist.sunk ? 1 : 0
      );
      const hitCap = !dist.sunk && resolvedStrokes >= cap;
      const finished = dist.sunk || hitCap;
      const finalStrokes = hitCap ? cap : resolvedStrokes;

      soloSession.commitBallState(
        botId,
        {
          position: dist.position,
          atRest: true,
          sunk: finished,
          strokeCount: finalStrokes,
          strokeId: dist.strokeId,
          hitStrokeCap: hitCap,
          ridingOwnerId: dist.ridingOwnerId ?? null,
          ridingLocalPos: dist.ridingLocalPos,
        },
        cupPos,
        teePos
      );
      if (finished) {
        const botSpec = soloSession.bots.find((b) => b.id === botId);
        const alias = botSpec?.alias ?? 'Bot';
        if (hitCap) {
          store.setStatusBanner({
            kind: 'info',
            text: `⛔ ${alias} reached the stroke limit (${finalStrokes}/${cap}).`,
          });
          vrWristMenu.showNotification(
            `⛔ ${alias.slice(0, 12).toUpperCase()}: STROKE LIMIT`,
            '#f59e0b',
            3.2
          );
        } else {
          notifyPlayerSunkHole({
            alias,
            strokes: finalStrokes,
            par: holePar,
            knockedIn: true,
          });
        }
      }
      botController.notifyShotSettled(botId, finished, soloSession.mode);
      refreshSoloMatchHud();
    }
  };

  const dispatchBotStrike = (cmd: BotStrikeCommand): void => {
    if (activeHoleIndex < 0) return;

    // Final live-physics guard right before emitting a bot strike: if another
    // player's ball bumped, moved, or knocked the bot's ball into the cup on
    // the same tick, abort cleanly instead of putting from a stale position!
    const liveBotBall = physics.getBall(cmd.botId);
    if (liveBotBall && puttSim.isUnifiedSimCollisionsActive()) {
      const drift = Math.hypot(
        liveBotBall.position[0] - cmd.ballPos[0],
        liveBotBall.position[1] - cmd.ballPos[1],
        liveBotBall.position[2] - cmd.ballPos[2]
      );
      if (
        !liveBotBall.atRest ||
        liveBotBall.sunk ||
        (!liveBotBall.ridingOwnerId && drift > 0.03)
      ) {
        const activeMode =
          latestRoomSnapshot?.config.mode ?? soloSession?.mode ?? 'simultaneous';
        botController.notifyShotSettled(cmd.botId, liveBotBall.sunk, activeMode);
        return;
      }
    }

    if (stateSync && latestRoomSnapshot?.isHost) {
      const snap = stateSync.getSnapshot();
      if (snap.match.phase !== 'playing') return;
      const otherBalls: PuttEventBallSnapshot[] = [];
      if (snap.config.mode === 'turn_based' && snap.config.ballCollisions) {
        for (const cid of Object.keys(snap.players)) {
          if (cid === cmd.botId) continue;
          const b =
            cid === snap.localClientId
              ? localBall
              : physics.getBall(cid);
          if (b && b.inPlay) {
            otherBalls.push({
              clientId: cid,
              position: [b.position[0], b.position[1], b.position[2]],
              sunk: b.sunk,
              ...(b.ridingOwnerId
                ? {
                    ridingOwnerId: b.ridingOwnerId,
                    ridingLocalPos: [
                      b.ridingLocalPos[0],
                      b.ridingLocalPos[1],
                      b.ridingLocalPos[2],
                    ] as Vec3Tuple,
                  }
                : {}),
            });
          }
        }
      }
      const ev = stateSync.publishPuttEvent({
        clientId: cmd.botId,
        holeIndex: activeHoleIndex,
        kind: 'putt',
        hitTimeMs: stateSync.getRoomNowMs(),
        obstacleTimeSec: cmd.obstacleTimeSec,
        position: cmd.ballPos,
        velocity: cmd.velocity,
        lastSafePosition: cmd.ballPos,
        impactSpeed: cmd.impactSpeed,
        sweetSpot: cmd.sweetSpot,
        strokeCount: cmd.strokeCount,
        ...(otherBalls.length > 0 ? { otherBalls } : {}),
      });
      // Immediately ingest on Host too (idempotent via strokeId dedup)
      puttSim.ingestPuttEvents(
        { [cmd.botId]: ev },
        stateSync.getRoomNowMs(),
        getLiveObstacleSec(),
        fixedLoop
      );
      return;
    }

    if (soloSession && soloSession.phase === 'playing') {
      soloBotPuttSeq++;
      const nowMs = Date.now();
      const strokeId = `${cmd.botId}-${activeHoleIndex}-${soloBotPuttSeq}-${Math.round(nowMs)}`;
      const otherBalls: PuttEventBallSnapshot[] = [];
      if (soloSession.mode === 'turn_based' && soloSession.ballCollisions) {
        if (!soloSession.localSpectating && localBall.inPlay) {
          otherBalls.push({
            clientId: soloSession.playerId,
            position: [
              localBall.position[0],
              localBall.position[1],
              localBall.position[2],
            ],
            sunk: localBall.sunk,
            ...(localBall.ridingOwnerId
              ? {
                  ridingOwnerId: localBall.ridingOwnerId,
                  ridingLocalPos: [
                    localBall.ridingLocalPos[0],
                    localBall.ridingLocalPos[1],
                    localBall.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        }
        for (const otherBot of soloSession.bots) {
          if (otherBot.id === cmd.botId) continue;
          const b = physics.getBall(otherBot.id);
          if (b && b.inPlay) {
            otherBalls.push({
              clientId: otherBot.id,
              position: [b.position[0], b.position[1], b.position[2]],
              sunk: b.sunk,
            });
          }
        }
      }
      const ev: PuttEvent = {
        strokeId,
        seq: soloBotPuttSeq,
        clientId: cmd.botId,
        holeIndex: activeHoleIndex,
        kind: 'putt',
        hitTimeMs: nowMs,
        obstacleTimeSec: cmd.obstacleTimeSec,
        position: cmd.ballPos,
        velocity: cmd.velocity,
        lastSafePosition: cmd.ballPos,
        impactSpeed: cmd.impactSpeed,
        sweetSpot: cmd.sweetSpot,
        strokeCount: cmd.strokeCount,
        ...(otherBalls.length > 0 ? { otherBalls } : {}),
      };
      replayRecorder.recordShot({
        id: ev.strokeId,
        holeIndex: ev.holeIndex,
        shooterClientId: ev.clientId,
        hitTimeSec: ev.obstacleTimeSec,
        kind: ev.kind,
        position: ev.position,
        velocity: ev.velocity,
        lastSafePosition: ev.lastSafePosition,
        impactSpeed: ev.impactSpeed,
        sweetSpot: ev.sweetSpot,
        strokeCount: ev.strokeCount,
        fallbackPreShotBalls: collectCurrentHoleBallStates(),
      });
      syncReplayAvailability();
      if (soloSession.ballCollisions) {
        syncPlacedRemoteBallsIntoPhysics();
      }
      puttSim.ingestPuttEvents(
        { [cmd.botId]: ev },
        nowMs,
        getLiveObstacleSec(),
        fixedLoop
      );
    }
  };

  const dispatchBotReset = async (cmd: BotResetCommand): Promise<void> => {
    if (activeHoleIndex < 0) return;

    // Live-physics guard: never reset if another player already moved/sunk the bot's ball
    const liveBotBall = physics.getBall(cmd.botId);
    if (
      liveBotBall &&
      puttSim.isUnifiedSimCollisionsActive() &&
      (!liveBotBall.atRest || liveBotBall.sunk)
    ) {
      const activeMode =
        latestRoomSnapshot?.config.mode ?? soloSession?.mode ?? 'simultaneous';
      botController.notifyShotSettled(cmd.botId, liveBotBall.sunk, activeMode);
      return;
    }

    const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
    const teePos = activeHole.tee.position;

    if (stateSync && latestRoomSnapshot?.isHost) {
      const snap = stateSync.getSnapshot();
      if (snap.match.phase !== 'playing' || !snap.players[cmd.botId]) return;
      const holePar = activeCourse.holes[activeHoleIndex]?.par ?? 3;
      const strokeCap = getStrokeCap(holePar, snap.config.maxStrokesOverPar);
      const hitCap = cmd.strokeCount >= strokeCap;
      const finalStrokes = hitCap ? strokeCap : cmd.strokeCount;
      const alias = snap.players[cmd.botId]?.alias ?? 'Bot';

      const ev = stateSync.publishPuttEvent({
        clientId: cmd.botId,
        holeIndex: activeHoleIndex,
        kind: 'reset',
        hitTimeMs: stateSync.getRoomNowMs(),
        obstacleTimeSec: cmd.obstacleTimeSec,
        position: cmd.targetPos,
        velocity: [0, 0, 0],
        lastSafePosition: cmd.targetPos,
        impactSpeed: 0,
        sweetSpot: 1,
        strokeCount: finalStrokes,
      });
      puttSim.ingestPuttEvents(
        { [cmd.botId]: ev },
        stateSync.getRoomNowMs(),
        getLiveObstacleSec(),
        fixedLoop
      );

      let nextTurnClientId: string | null | undefined;
      if (snap.config.mode === 'turn_based') {
        const nextScores = {
          ...snap.scores,
          [cmd.botId]: {
            strokesByHole: {
              ...(snap.scores[cmd.botId]?.strokesByHole ?? {}),
              [activeHoleIndex]: finalStrokes,
            },
            sunkByHole: {
              ...(snap.scores[cmd.botId]?.sunkByHole ?? {}),
              [activeHoleIndex]: hitCap,
            },
          },
        };
        const nextCommitted = {
          ...snap.committedBalls,
          [cmd.botId]: {
            holeIndex: activeHoleIndex,
            position: cmd.targetPos,
            atRest: true,
            sunk: hitCap,
            strokeCount: finalStrokes,
            lastStrokeId: ev.strokeId,
            ...(hitCap ? { hitStrokeCap: true } : {}),
          },
        };
        nextTurnClientId = pickNextTurnPlayer(
          snap.match.turnOrder,
          activeHoleIndex,
          holePar,
          snap.config.maxStrokesOverPar,
          cupPos,
          teePos,
          nextScores,
          nextCommitted,
          cmd.botId
        );
      }

      try {
        await stateSync.commitBallAndScore({
          clientId: cmd.botId,
          holeIndex: activeHoleIndex,
          position: cmd.targetPos,
          atRest: true,
          sunk: hitCap,
          strokeCount: finalStrokes,
          strokeId: ev.strokeId,
          hitStrokeCap: hitCap,
          ridingOwnerId: null,
          recordScore: true,
          ...(nextTurnClientId !== undefined ? { nextTurnClientId } : {}),
        });
      } catch (err) {
        if (!isExpectedLobbyWriteError(err)) {
          console.warn('[PuttPutt] Bot reset commit failed:', err);
        }
        return;
      }
      store.setStatusBanner({
        kind: 'info',
        text: hitCap
          ? `⛔ ${alias} reached the stroke limit (${finalStrokes}/${strokeCap}).`
          : `↩️ ${alias} reset ball (+1 stroke).`,
      });
      botController.notifyShotSettled(cmd.botId, hitCap, snap.config.mode);
      return;
    }

    if (soloSession && soloSession.phase === 'playing') {
      const cap = soloSession.getCurrentStrokeCap();
      const hitCap = cmd.strokeCount >= cap;
      const finalStrokes = hitCap ? cap : cmd.strokeCount;
      const botSpec = soloSession.bots.find((b) => b.id === cmd.botId);
      const alias = botSpec?.alias ?? 'Bot';
      soloBotPuttSeq++;
      const nowMs = Date.now();
      const strokeId = `${cmd.botId}-${activeHoleIndex}-reset-${soloBotPuttSeq}-${Math.round(nowMs)}`;
      const ev: PuttEvent = {
        strokeId,
        seq: soloBotPuttSeq,
        clientId: cmd.botId,
        holeIndex: activeHoleIndex,
        kind: 'reset',
        hitTimeMs: nowMs,
        obstacleTimeSec: cmd.obstacleTimeSec,
        position: cmd.targetPos,
        velocity: [0, 0, 0],
        lastSafePosition: cmd.targetPos,
        impactSpeed: 0,
        sweetSpot: 1,
        strokeCount: finalStrokes,
      };
      replayRecorder.recordShot({
        id: ev.strokeId,
        holeIndex: ev.holeIndex,
        shooterClientId: ev.clientId,
        hitTimeSec: ev.obstacleTimeSec,
        kind: ev.kind,
        position: ev.position,
        velocity: ev.velocity,
        lastSafePosition: ev.lastSafePosition,
        impactSpeed: 0,
        sweetSpot: 1,
        strokeCount: finalStrokes,
        fallbackPreShotBalls: collectCurrentHoleBallStates(),
      });
      syncReplayAvailability();
      puttSim.ingestPuttEvents(
        { [cmd.botId]: ev },
        nowMs,
        getLiveObstacleSec(),
        fixedLoop
      );
      soloSession.commitBallState(
        cmd.botId,
        {
          position: cmd.targetPos,
          atRest: true,
          sunk: hitCap,
          strokeCount: finalStrokes,
          strokeId,
          hitStrokeCap: hitCap,
          ridingOwnerId: null,
        },
        cupPos,
        teePos
      );
      store.setStatusBanner({
        kind: 'info',
        text: hitCap
          ? `⛔ ${alias} reached the stroke limit (${finalStrokes}/${cap}).`
          : `↩️ ${alias} reset ball (+1 stroke).`,
      });
      if (hitCap) {
        vrWristMenu.showNotification(
          `⛔ ${alias.slice(0, 12).toUpperCase()}: STROKE LIMIT`,
          '#f59e0b',
          3.2
        );
      }
      botController.notifyShotSettled(cmd.botId, hitCap, soloSession.mode);
      refreshSoloMatchHud();
      if (
        soloSession.phase === 'playing' &&
        soloSession.mode === 'turn_based' &&
        soloSession.activeTurnClientId === soloSession.playerId &&
        !localBall.sunk
      ) {
        triggerLocalTurnStart();
      }
    }
  };

  const refreshSoloMatchHud = (): void => {
    if (!soloSession) return;
    const hole = soloSession.getCurrentHole();
    const st = store.getState();
    const soloPlayer: ScorecardPlayerInfo = {
      clientId: soloSession.playerId,
      alias: st.authUser?.alias ?? 'You',
      ballColor: st.settings.ballColor,
      ballPattern: st.settings.ballPattern,
      ballSecondaryColor: st.settings.ballSecondaryColor,
      avatarColor: st.settings.avatarColor,
      isLocal: true,
    };
    const playerHasSoloScores = Object.keys(
      soloSession.scores.strokesByHole
    ).some((k) => (soloSession!.scores.strokesByHole[Number(k)] ?? 0) > 0);
    const allPlayers: ScorecardPlayerInfo[] = [
      ...(!soloSession.localSpectating || playerHasSoloScores
        ? [soloPlayer]
        : []),
      ...soloSession.bots.map((b) => ({
        clientId: b.id,
        alias: b.alias,
        ballColor: b.ballColor,
        ballPattern: b.ballPattern,
        ballSecondaryColor: b.ballSecondaryColor,
        avatarColor: b.avatarColor,
        isLocal: false,
      })),
    ];
    const holePars = soloSession.course.holes.map((h) => h.par);
    const rows = buildScorecardRows(
      allPlayers,
      soloSession.scoresByPlayer,
      holePars
    );
    const cap = soloSession.getCurrentStrokeCap();
    const callout =
      !soloSession.localSpectating &&
      (soloSession.phase === 'hole_summary' ||
        soloSession.phase === 'course_complete')
        ? getScoreCallout(
            soloSession.scores.strokesByHole[soloSession.holeIndex] ??
              localBall.strokes,
            hole.par,
            soloSession.lastHoleHitCap
          )
        : null;
    const pb =
      soloSession.personalBest ?? loadPersonalBest(soloSession.course.id);

    const activeTurnId =
      soloSession.mode === 'turn_based'
        ? (soloSession.activeTurnClientId ??
            (soloSession.localSpectating
              ? (soloSession.bots[0]?.id ?? null)
              : soloSession.playerId))
        : soloSession.localSpectating
          ? null
          : soloSession.playerId;
    const activeTurnAlias =
      allPlayers.find((p) => p.clientId === activeTurnId)?.alias ??
      soloSession.bots.find((b) => b.id === activeTurnId)?.alias ??
      soloPlayer.alias;
    const isLocalTurn =
      !soloSession.localSpectating &&
      (soloSession.mode !== 'turn_based' ||
        activeTurnId === soloSession.playerId);
    const canPutt = canLocalPlayerPutt({
      phase: soloSession.phase,
      mode: soloSession.mode,
      activeTurnClientId: activeTurnId,
      localClientId: soloSession.playerId,
      localSunk: localBall.sunk,
      localStrokes: localBall.strokes,
      par: hole.par,
      maxStrokesOverPar: soloSession.maxStrokesOverPar,
      localSpectating: soloSession.localSpectating,
    });

    const session = soloSession;
    const unfinishedBots = session.bots
      .filter(
        (b) =>
          !isPlayerFinishedOnHole(
            b.id,
            session.holeIndex,
            hole.par,
            session.maxStrokesOverPar,
            session.scoresByPlayer,
            session.committedBalls
          )
      )
      .map((b) => ({
        clientId: b.id,
        alias: b.alias,
        strokes:
          session.committedBalls[b.id]?.strokeCount ??
          session.scoresByPlayer[b.id]?.strokesByHole?.[session.holeIndex] ??
          0,
      }));

    const prevSpectate = st.match.spectateTargetClientId;
    const chosenSpectate =
      (soloSession.mode === 'turn_based' &&
      !isLocalTurn &&
      unfinishedBots.find((u) => u.clientId === activeTurnId)) ||
      unfinishedBots.find((u) => u.clientId === prevSpectate) ||
      unfinishedBots[0] ||
      null;

    store.updateMatch({
      phase: soloSession.phase,
      isMultiplayer: false,
      courseId: soloSession.course.id,
      courseName: soloSession.course.name,
      holeIndex: soloSession.holeIndex,
      holeCount: soloSession.course.holes.length,
      holeName: hole.name,
      par: hole.par,
      strokeCap: cap,
      mode: soloSession.mode,
      ballCollisions: soloSession.hasBots() && soloSession.ballCollisions,
      activeTurnClientId: activeTurnId,
      activeTurnAlias,
      isLocalTurn,
      canPutt,
      holePars,
      holeNames: soloSession.course.holes.map((h) => h.name),
      scorecardRows: rows,
      lastHoleCallout: callout,
      isNewPersonalBest: soloSession.isNewPersonalBest,
      personalBestStrokes: pb?.bestStrokes ?? null,
      unfinishedPlayers: unfinishedBots,
      spectateTargetClientId: chosenSpectate?.clientId ?? null,
      spectateTargetAlias: chosenSpectate?.alias ?? null,
    });
  };

  const commitLocalBallToRoom = async (
    sunk: boolean,
    hitCap = false,
    keepTurn = false
  ): Promise<void> => {
    if (!stateSync) return;
    const snap = stateSync.getSnapshot();
    const cid = snap.localClientId;

    if (snap.match.phase !== 'playing' || activeHoleIndex < 0) {
      try {
        await stateSync.commitBallAndScore({
          holeIndex: -1,
          position: localBall.position,
          atRest: true,
          sunk,
          strokeCount: localBall.strokes,
          strokeId: lastLocalStrokeId,
          ridingOwnerId: localBall.ridingOwnerId,
          ridingLocalPos: localBall.ridingOwnerId
            ? localBall.ridingLocalPos
            : undefined,
          recordScore: false,
        });
      } catch (err) {
        if (!isExpectedLobbyWriteError(err)) {
          console.warn('[PuttPutt] Clubhouse ball commit failed:', err);
        }
      }
      return;
    }

    const holeDef = activeCourse.holes[activeHoleIndex];
    const par = holeDef?.par ?? 3;
    const cap = getStrokeCap(par, snap.config.maxStrokesOverPar);
    const finalStrokes = hitCap ? cap : localBall.strokes;
    const finished = sunk || finalStrokes >= cap;

    // Collect any remote balls disturbed during a ball-collision stroke
    // (preserving current putts if knocked into the cup, or applying +1 OOB penalty & reset!)
    const disturbedBalls: Array<{
      clientId: string;
      position: Vec3Tuple;
      sunk: boolean;
      hitStrokeCap?: boolean;
      strokeCount: number;
      oobPenalized: boolean;
      ridingOwnerId?: string | null;
      ridingLocalPos?: Vec3Tuple;
    }> = [];
    if (snap.config.ballCollisions && snap.config.mode === 'turn_based') {
      for (const b of physics.getAllBalls()) {
        if (b.id === LOCAL_BALL_ID || (!b.inPlay && !b.oobOffCourse)) continue;
        const prevOther = snap.committedBalls[b.id];
        if (prevOther?.holeIndex === activeHoleIndex && prevOther.sunk) {
          continue;
        }
        const prevStrokes =
          prevOther?.holeIndex === activeHoleIndex
            ? prevOther.strokeCount
            : (snap.scores[b.id]?.strokesByHole?.[activeHoleIndex] ?? 0);
        const oobPenalized = b.strokes > prevStrokes;
        const otherStrokes = Math.min(cap, Math.max(prevStrokes, b.strokes));
        const otherHitCap = !b.sunk && otherStrokes >= cap;
        const otherSunk = b.sunk || otherHitCap;
        const moved =
          !prevOther ||
          prevOther.holeIndex !== activeHoleIndex ||
          Math.hypot(
            b.position[0] - prevOther.position[0],
            b.position[1] - prevOther.position[1],
            b.position[2] - prevOther.position[2]
          ) > 0.002 ||
          otherSunk !== Boolean(prevOther.sunk) ||
          oobPenalized ||
          Boolean(b.oobOffCourse) !== Boolean(prevOther.offCourseUntilTurn) ||
          (b.ridingOwnerId ?? null) !== (prevOther.ridingOwnerId ?? null);
        if (!moved) continue;
        disturbedBalls.push({
          clientId: b.id,
          position: [b.position[0], b.position[1], b.position[2]],
          sunk: otherSunk,
          ...(otherHitCap ? { hitStrokeCap: true } : {}),
          strokeCount: otherStrokes,
          oobPenalized,
          ...(b.ridingOwnerId && !otherSunk && !oobPenalized
            ? {
                ridingOwnerId: b.ridingOwnerId,
                ridingLocalPos: [
                  b.ridingLocalPos[0],
                  b.ridingLocalPos[1],
                  b.ridingLocalPos[2],
                ] as Vec3Tuple,
              }
            : {}),
        });
      }
    }

    // Build prospective committedBalls & scores (including disturbed balls!) to pick exact honor-order next turn
    const nextCommitted = {
      ...snap.committedBalls,
      [cid]: {
        holeIndex: activeHoleIndex,
        position: [
          localBall.position[0],
          localBall.position[1],
          localBall.position[2],
        ] as Vec3Tuple,
        atRest: true,
        sunk: finished,
        strokeCount: finalStrokes,
        lastStrokeId: lastLocalStrokeId ?? `${cid}-${activeHoleIndex}-${finalStrokes}`,
      },
    };
    const prevScore = snap.scores[cid] ?? {
      strokesByHole: {},
      sunkByHole: {},
    };
    const nextScores = {
      ...snap.scores,
      [cid]: {
        strokesByHole: {
          ...prevScore.strokesByHole,
          [activeHoleIndex]: finalStrokes,
        },
        sunkByHole: {
          ...prevScore.sunkByHole,
          [activeHoleIndex]: finished,
        },
      },
    };
    for (const other of disturbedBalls) {
      nextCommitted[other.clientId] = {
        holeIndex: activeHoleIndex,
        position: [other.position[0], other.position[1], other.position[2]],
        atRest: true,
        sunk: other.sunk,
        strokeCount: other.strokeCount,
        lastStrokeId:
          lastLocalStrokeId ?? `${cid}-${activeHoleIndex}-${finalStrokes}`,
      };
      if (other.sunk || other.oobPenalized) {
        const prevOtherScore = snap.scores[other.clientId] ?? {
          strokesByHole: {},
          sunkByHole: {},
        };
        nextScores[other.clientId] = {
          strokesByHole: {
            ...prevOtherScore.strokesByHole,
            [activeHoleIndex]: other.sunk
              ? Math.max(1, other.strokeCount)
              : other.strokeCount,
          },
          sunkByHole: {
            ...prevOtherScore.sunkByHole,
            [activeHoleIndex]: Boolean(
              other.sunk || prevOtherScore.sunkByHole[activeHoleIndex]
            ),
          },
        };
      }
    }

    const cupPos = activeHole.cups[0]?.position ?? [0, 0, 0];
    const turnOrder =
      snap.match.turnOrder.length > 0
        ? snap.match.turnOrder
        : Object.keys(snap.players).sort();
    const nextTurnClientId =
      snap.config.mode === 'turn_based'
        ? keepTurn && !finished
          ? cid
          : pickNextTurnPlayer(
              turnOrder,
              activeHoleIndex,
              par,
              snap.config.maxStrokesOverPar,
              cupPos,
              activeHole.tee.position,
              nextScores,
              nextCommitted,
              cid
            )
        : undefined;

    const localOffCourse =
      localShotWentOob &&
      !finished &&
      snap.config.mode === 'turn_based' &&
      nextTurnClientId !== cid;
    localShotWentOob = false;
    localBall.oobOffCourse = localOffCourse;
    if (localOffCourse) {
      localBall.inPlay = false;
    } else if (!finished) {
      localBall.inPlay = true;
    }

    committingLocalShot = true;
    store.updatePutting({ syncingShot: true });
    let commitSucceeded = false;
    try {
      await stateSync.commitBallAndScore({
        holeIndex: activeHoleIndex,
        position: localBall.position,
        atRest: true,
        sunk: finished,
        hitStrokeCap: hitCap && !localBall.inCup,
        strokeCount: finalStrokes,
        strokeId: lastLocalStrokeId,
        offCourseUntilTurn: localOffCourse,
        ridingOwnerId: localBall.ridingOwnerId,
        ridingLocalPos: localBall.ridingOwnerId
          ? localBall.ridingLocalPos
          : undefined,
        recordScore: true,
        nextTurnClientId,
        disturbedBalls,
      });
      commitSucceeded = true;
    } catch (err) {
      console.warn(
        '[PuttPutt] Shot commit aborted (hole/state changed or disconnected):',
        err
      );
    } finally {
      committingLocalShot = false;
      store.updatePutting({ syncingShot: pendingLocalCommit !== null });
    }
    if (!commitSucceeded) return;

    // In Turn-Based mode, if it is STILL our turn after our putt (e.g. we are
    // still farthest from the cup, or went OOB/reset), announce our turn again!
    if (
      snap.config.mode === 'turn_based' &&
      !finished &&
      nextTurnClientId === cid &&
      store.getState().match.phase === 'playing'
    ) {
      triggerLocalTurnStart();
    }
  };

  const commitLocalBallToSolo = (
    sunk: boolean,
    hitCap: boolean,
    options: { keepTurn?: boolean; offCourseUntilTurn?: boolean } = {}
  ): void => {
    if (!soloSession || soloSession.phase !== 'playing' || activeHoleIndex < 0) {
      return;
    }
    const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
    const holePar = soloSession.getCurrentHole().par;
    const disturbedBots: Array<{
      clientId: string;
      position: Vec3Tuple;
      sunk: boolean;
      strokeCount: number;
      newlySunk: boolean;
      offCourseUntilTurn?: boolean;
      ridingOwnerId?: string | null;
      ridingLocalPos?: Vec3Tuple;
    }> = [];
    if (soloSession.mode === 'turn_based' && soloSession.ballCollisions) {
      for (const bot of soloSession.bots) {
        const rb = physics.getBall(bot.id);
        if (!rb) continue;
        const prev = soloSession.committedBalls[bot.id];
        const moved =
          !prev ||
          Math.hypot(
            rb.position[0] - prev.position[0],
            rb.position[1] - prev.position[1],
            rb.position[2] - prev.position[2]
          ) > 0.008 ||
          rb.sunk !== prev.sunk ||
          Boolean(rb.oobOffCourse) !== Boolean(prev.offCourseUntilTurn);
        if (!moved) continue;
        const prevStrokes =
          prev?.holeIndex === activeHoleIndex
            ? prev.strokeCount
            : (soloSession.scoresByPlayer[bot.id]?.strokesByHole?.[
                activeHoleIndex
              ] ?? 0);
        const dStrokes = Math.max(prevStrokes, rb.sunk ? 1 : 0);
        disturbedBots.push({
          clientId: bot.id,
          position: [rb.position[0], rb.position[1], rb.position[2]],
          sunk: rb.sunk,
          strokeCount: dStrokes,
          newlySunk: rb.sunk && !prev?.sunk,
          offCourseUntilTurn: Boolean(!rb.sunk && rb.oobOffCourse),
          ...(rb.ridingOwnerId
            ? {
                ridingOwnerId: rb.ridingOwnerId,
                ridingLocalPos: [
                  rb.ridingLocalPos[0],
                  rb.ridingLocalPos[1],
                  rb.ridingLocalPos[2],
                ] as Vec3Tuple,
              }
            : {}),
        });
      }
    }
    const finished = sunk || hitCap;
    soloSession.commitBallState(
      soloSession.playerId,
      {
        position: [
          localBall.position[0],
          localBall.position[1],
          localBall.position[2],
        ],
        atRest: true,
        sunk: finished,
        strokeCount: localBall.strokes,
        strokeId:
          lastLocalStrokeId ?? `solo-${activeHoleIndex}-${localBall.strokes}`,
        hitStrokeCap: hitCap,
        offCourseUntilTurn: Boolean(options.offCourseUntilTurn && !finished),
        keepTurn: Boolean(options.keepTurn),
        ridingOwnerId: localBall.ridingOwnerId,
        ridingLocalPos: localBall.ridingOwnerId
          ? [
              localBall.ridingLocalPos[0],
              localBall.ridingLocalPos[1],
              localBall.ridingLocalPos[2],
            ]
          : undefined,
        ...(disturbedBots.length > 0 ? { disturbedBalls: disturbedBots } : {}),
      },
      cupPos,
      activeHole.tee.position
    );
    for (const d of disturbedBots) {
      botController.notifyShotSettled(d.clientId, d.sunk, soloSession.mode);
      if (d.newlySunk) {
        const dSpec = soloSession.bots.find((b) => b.id === d.clientId);
        notifyPlayerSunkHole({
          alias: dSpec?.alias ?? 'Bot',
          strokes: d.strokeCount,
          par: holePar,
          knockedIn: true,
        });
      }
    }
    refreshSoloMatchHud();
    if (
      soloSession.phase === 'playing' &&
      soloSession.mode === 'turn_based' &&
      !finished &&
      soloSession.activeTurnClientId === soloSession.playerId
    ) {
      triggerLocalTurnStart();
    }
  };

  const flushPendingLocalCommitIfSettled = (): void => {
    if (!pendingLocalCommit || physics.hasMovingBalls()) return;
    const pending = pendingLocalCommit;
    pendingLocalCommit = null;
    puttSim.notifyLocalShotFinished();
    if (soloSession) {
      commitLocalBallToSolo(pending.sunk, pending.hitCap, {
        offCourseUntilTurn:
          localShotWentOob && soloSession.mode === 'turn_based',
      });
    } else {
      void commitLocalBallToRoom(pending.sunk, pending.hitCap);
    }
  };

  const commitOrDeferLocalBall = (
    sunk: boolean,
    hitCap: boolean,
    keepTurn = false
  ): void => {
    if (soloSession) {
      const isTurnBased = soloSession.mode === 'turn_based';
      if (isTurnBased && soloSession.ballCollisions && physics.hasMovingBalls()) {
        pendingLocalCommit = { sunk, hitCap };
        return;
      }
      pendingLocalCommit = null;
      puttSim.notifyLocalShotFinished();
      commitLocalBallToSolo(sunk, hitCap, {
        keepTurn,
        offCourseUntilTurn:
          localShotWentOob && !keepTurn && soloSession.mode === 'turn_based',
      });
      return;
    }
    if (!stateSync) return;
    // In Turn-Based + Collisions, wait until any disturbed remote balls finish
    // rolling too before committing all final resting positions & handing off turn!
    // In Simultaneous mode, commit our own ball immediately without waiting on others.
    const isTurnBased = latestRoomSnapshot?.config.mode === 'turn_based';
    if (isTurnBased && physics.hasMovingBalls()) {
      pendingLocalCommit = { sunk, hitCap };
      return;
    }
    pendingLocalCommit = null;
    puttSim.notifyLocalShotFinished();
    void commitLocalBallToRoom(sunk, hitCap, keepTurn);
  };

  const handleLocalBallRest = (): void => {
    // In Turn-Based mode, wait for triggerLocalTurnStart when it's our turn again.
    // In Magic Window stay-put mode, wait until the player taps "Go to Ball" so we
    // don't abruptly rotate their view while they watch their ball settle.
    const stRest = store.getState();
    const inMagicStayPut =
      !sceneRenderer.isInXr() &&
      stRest.platform === 'mobile' &&
      stRest.settings.mobileSwingMode === 'motion' &&
      !stRest.settings.followBall;
    if (stRest.match.mode !== 'turn_based' && !inMagicStayPut) {
      alignAimToCoarseCup();
    }
    store.updatePutting({
      ballAtRest: true,
      canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
      resetIsFree: physics.isNextResetFree(LOCAL_BALL_ID),
    });

    const m = store.getState().match;
    if (m.phase === 'playing' && localBall.strokes >= m.strokeCap) {
      notifyLocalStrokeLimitReached(m.strokeCap, { wasOob: false });
      if (soloSession || stateSync) {
        commitOrDeferLocalBall(true, true);
      }
    } else if (soloSession || stateSync) {
      commitOrDeferLocalBall(false, false);
    } else {
      puttSim.notifyLocalShotFinished();
    }
  };

  const attachPhysicsEvents = (): void => {
    unsubPhysics?.();
    unsubPhysics = physics.onEvent((ev) => {
      // During Turn-Based remote playback, mainPhysics is simulating a remote
      // player's shot (and any bumped balls including ours). Play local SFX only!
      if (puttSim.isTurnBasedPlaybackActive() || aiRoutePlayback.isActive()) {
        playPhysicsEventSfx(ev);
        return;
      }

      if (ev.type === 'ball_hit') {
        playPhysicsEventSfx(ev);
        if (
          ev.pair.ballAId === LOCAL_BALL_ID ||
          ev.pair.ballBId === LOCAL_BALL_ID
        ) {
          if (latestRoomSnapshot) {
            lastLocalStrokeId = `${latestRoomSnapshot.localClientId}-${activeHoleIndex}-disturbed-${++localDisturbStrokeSeq}`;
          }
          // Local ball was knocked into motion by another player's ball:
          // lock putting until our ball comes to rest again!
          mouseSwing.notifyBallStruck();
          touchSwing.notifyBallStruck();
          motionSwing.notifyBallStruck();
          store.updatePutting({
            ballAtRest: false,
            armed: false,
            canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          });
        }
        return;
      }

      // Remote ball moving inside mainPhysics during our local Turn-Based + Collisions shot
      if (ev.ballId !== LOCAL_BALL_ID) {
        if (ev.type !== 'rest') {
          playPhysicsEventSfx(ev);
        }
        if (
          (ev.type === 'rest' || ev.type === 'sunk' || ev.type === 'oob') &&
          pendingLocalCommit &&
          !physics.hasMovingBalls()
        ) {
          flushPendingLocalCommitIfSettled();
        }
        return;
      }

      if (ev.type === 'putt') {
        localShotWentOob = false;
        sfx.playPutt(ev.speed);
        xrPutter.triggerImpactHaptic(ev.speed);
        mouseSwing.notifyBallStruck();
        store.recordTutorialSignal('swing');
        touchSwing.notifyBallStruck();
        motionSwing.notifyBallStruck();
        store.updatePutting({
          strokes: localBall.strokes,
          ballAtRest: false,
          canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          resetIsFree: physics.isNextResetFree(LOCAL_BALL_ID),
          armed: false,
          lastPuttSpeed: ev.speed,
        });
        if (soloSession) {
          soloSession.recordLiveStrokes(localBall.strokes);
          refreshSoloMatchHud();
        }
        emitLocalPuttEvent('putt', ev.speed, ev.sweetSpot);
      } else if (ev.type === 'water_splash') {
        waterEffects.spawnBallSplash(
          ev.position,
          ev.intensity,
          ev.skimmed,
          ev.material ?? 'water'
        );
        sfx.playSplash(ev.intensity, ev.skimmed, ev.material ?? 'water');
      } else if (ev.type === 'bounce') {
        sfx.playBounce(ev.speed, ev.material);
      } else if (ev.type === 'rim') {
        sfx.playRimRattle(ev.speed);
      } else if (ev.type === 'sunk') {
        sfx.playCupDrop();
        const cup = activeHole.cups.find((c) => c.id === ev.cupId);
        const par =
          activeHoleIndex >= 0
            ? (activeCourse.holes[activeHoleIndex]?.par ?? 3)
            : 2;
        const callout = getScoreCallout(ev.strokes, par, false);

        store.updatePutting({
          sunk: true,
          sunkCupLabel: cup?.label ?? 'Cup',
          strokes: ev.strokes,
          ballAtRest: true,
          canResetBall: false,
          resetIsFree: false,
        });
        store.updateMatch({ lastHoleCallout: callout });
        if (activeHoleIndex >= 0) {
          notifyPlayerSunkHole({
            alias: null,
            strokes: ev.strokes,
            par,
          });
        }

        if (soloSession || stateSync) {
          commitOrDeferLocalBall(true, false);
        }
      } else if (ev.type === 'oob') {
        if (ev.reason !== 'manual') {
          localShotWentOob = true;
        }
        if (ev.reason !== 'water' && ev.reason !== 'lava') {
          sfx.playRimRattle(0.4);
        }
        ballVisual.clearTrail();
        if (
          store.getState().match.mode !== 'turn_based' ||
          store.getState().match.isLocalTurn
        ) {
          alignAimToCoarseCup();
          snapShotViewerToBall();
        }
        store.updatePutting({
          strokes: localBall.strokes,
          ballAtRest: true,
          canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          resetIsFree: physics.isNextResetFree(LOCAL_BALL_ID),
        });
        const isTurnBasedHole =
          store.getState().match.mode === 'turn_based' && activeHoleIndex >= 0;
        const isFreeManualReset =
          ev.reason === 'manual' && ev.penaltyStrokes === 0;
        store.setStatusBanner({
          kind: 'info',
          text:
            ev.reason === 'manual'
              ? isFreeManualReset
                ? 'Ball reset further back to earlier lie (no extra stroke).'
                : 'Ball reset to previous lie (+1 stroke). Further resets before putting are free.'
              : ev.reason === 'lava'
                ? isTurnBasedHole
                  ? 'Ball melted in lava (+1 stroke) — returns to last safe lie on your next turn.'
                  : 'Ball melted in lava (+1 stroke) — returned to last safe lie.'
                : ev.reason === 'off_green'
                ? isTurnBasedHole
                  ? 'Ball stopped off the green (+1 stroke) — returns on your next turn.'
                  : 'Ball stopped off the green (+1 stroke) — reset onto the green.'
                : isTurnBasedHole
                  ? 'Out of bounds (+1 stroke) — ball returns to last safe lie on your next turn.'
                  : 'Out of bounds (+1 stroke) — ball returned to last safe lie.',
        });
        if (ev.reason === 'manual') {
          emitLocalPuttEvent('reset', 0.4, 1);
        }

        // Check stroke cap after OOB penalty
        const m = store.getState().match;
        if (m.phase === 'playing' && localBall.strokes >= m.strokeCap) {
          notifyLocalStrokeLimitReached(m.strokeCap, {
            wasOob: true,
            playSound: false,
          });
          if (soloSession || stateSync) {
            commitOrDeferLocalBall(true, true);
          }
        } else if (soloSession || stateSync) {
          commitOrDeferLocalBall(false, false, ev.reason === 'manual');
        }
      } else if (ev.type === 'rest') {
        handleLocalBallRest();
      }
    });
  };
  configurePuttSimForActiveHole(clubhouseCourse.holes[0], clubhouseCourse);
  attachPhysicsEvents();

  const rebuildActiveHolePhysicsAndWalkable = (
    course: CourseDefinition,
    holeDef: CourseDefinition['holes'][number],
    isClubhouse: boolean,
    customHoleIndexTag?: number
  ): void => {
    const activeCollisions = latestRoomSnapshot
      ? latestRoomSnapshot.config.ballCollisions
      : Boolean(soloSession?.hasBots() && soloSession.ballCollisions);
    const activeMode = latestRoomSnapshot
      ? latestRoomSnapshot.config.mode
      : soloSession?.hasBots()
        ? soloSession.mode
        : 'simultaneous';
    const ballCollisions = Boolean(
      activeCollisions && !isClubhouse && customHoleIndexTag === undefined
    );
    const useTeeClearZone = Boolean(
      ballCollisions && activeMode === 'simultaneous'
    );
    const keepOobBallsOffCourse = Boolean(
      activeMode === 'turn_based' &&
        !isClubhouse &&
        customHoleIndexTag === undefined
    );
    localShotWentOob = false;
    physics = new PhysicsWorld({
      triangles: activeHole.staticTriangles,
      cups: activeHole.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: holeDef.oobMinY,
      waterLevel: course.environment.waterLevel,
      gravity: activeHole.gravity,
      ballCollisions,
      teeClearZonePosition: useTeeClearZone ? activeHole.tee.position : null,
      keepOobBallsOffCourse,
    });
    physics.setDynamicTriangles(activeHole.movingObstacles.dynamicTriangles);
    localBall = physics.spawnBall(LOCAL_BALL_ID, activeHole.tee.position);
    configurePuttSimForActiveHole(holeDef, course);
    const nextWalkable = new WalkableCollider(activeHole.staticTriangles);
    nextWalkable.setDynamicTriangles(activeHole.movingObstacles.dynamicTriangles);
    cameraRig.setWalkableCollider(nextWalkable);
    attachPhysicsEvents();
    designerPhysicsDirty = false;
  };

  const flushDeferredDesignerPhysics = (): void => {
    if (!designerPhysicsDirty) return;
    const snap = designerEngine.getSnapshot();
    const hole = designerEngine.getActiveHole();
    rebuildActiveHolePhysicsAndWalkable(
      snap.course,
      hole,
      false,
      -100 - snap.activeHoleIndex
    );
  };

  /**
   * Unmounts the current 3D hole, compiles and mounts the target hole (Clubhouse or
   * any built-in/custom course hole), rebuilds PhysicsWorld + WalkableCollider, and
   * snaps the ball to the tee.
   */
  const mountHole = (
    course: CourseDefinition,
    holeIndex: number,
    isClubhouse: boolean,
    options: {
      preserveCamera?: boolean;
      customHoleIndexTag?: number;
      compileCache?: HoleCompileCache;
      deferPhysics?: boolean;
      courseSource?: 'builtin' | 'custom';
    } = {}
  ): void => {
    const holeDef = course.holes[Math.max(0, Math.min(course.holes.length - 1, holeIndex))];

    if (replayPlayer.getKind() === 'shot') {
      stopActiveReplay(false);
    }
    clearPendingSharedReplay();

    if (!options.compileCache) {
      designerCompileCache.clear();
      lastDesignerGeometryKey = '';
    }

    sceneRenderer.scene.remove(activeHole.renderGroup);
    activeHole.dispose();
    remoteBalls.clear();

    activeCourse = course;
    activeCourseSource =
      options.courseSource ??
      (isClubhouse || getBuiltinCourseById(course.id) ? 'builtin' : 'custom');
    mountedHoleIndex = isClubhouse ? -1 : holeIndex;
    activeHoleIndex =
      options.customHoleIndexTag !== undefined
        ? options.customHoleIndexTag
        : isClubhouse
          ? -1
          : holeIndex;
    activeHole = compileHole(
      holeDef,
      course.environment.terrainColor,
      course.environment.groundColor,
      options.compileCache
    );
    sceneRenderer.scene.add(activeHole.renderGroup);

    const waterChanged =
      !activeHole.cacheStats || activeHole.cacheStats.waterChanged;
    const lavaPondSig = activeHole.lavaPonds
      .map((p) => `${p.surfaceY.toFixed(3)}:${p.totalArea.toFixed(3)}:${p.trianglesXZ.length}`)
      .join('|');
    if (waterChanged) {
      waterEffects.setWaterfalls(activeHole.waterfalls);
      waterEffects.setFlowPaths(activeHole.riverFlowPaths);
      soundscape.setWaterSources(activeHole.waterAudioSources);
    }
    if (waterChanged || lavaPondSig !== lastMountedLavaSig) {
      lastMountedLavaSig = lavaPondSig;
      waterEffects.setLavaPonds(activeHole.lavaPonds);
    }

    const envKey = `${course.theme}:${JSON.stringify(course.environment)}`;
    if (envKey !== lastMountedEnvKey) {
      soundscape.setTheme(course.theme, course.environment);
      lastMountedEnvKey = envKey;
    }
    sceneRenderer.applyEnvironment(course.environment, activeHole.bounds);

    if (vrBoardRef) {
      vrBoardRef.mesh.visible = isClubhouse;
    }

    lastSyncedCommittedStrokeId = null;
    lastLocalStrokeId = undefined;
    pendingLocalCommit = null;
    committingLocalShot = false;
    lastMobileTouchDriverState = null;
    store.updatePutting({ syncingShot: false });
    pendingTurnNotifyAfterPlayback = false;
    lastMountedMatchId = '';
    lastMountedHoleStartedAtMs = 0;
    lastSnapshotMatchId = '';
    lastSnapshotHoleStartedAtMs = 0;
    lastKnownHostClientId = null;
    auditedDesyncKeys.clear();

    if (options.deferPhysics) {
      designerPhysicsDirty = true;
      physics.setDynamicTriangles(activeHole.movingObstacles.dynamicTriangles);
    } else {
      rebuildActiveHolePhysicsAndWalkable(
        course,
        holeDef,
        isClubhouse,
        options.customHoleIndexTag
      );
    }
    if (soloSession && !isClubhouse && soloSession.holeIndex === holeIndex) {
      soloSession.syncInitialTeePosition(activeHole.tee.position);
    }
    ballVisual.clearTrail();
    ballVisual.resetOrientation();
    resetCameraOcclusion();
    alignAimToTee();
    snapShotViewerToBall();
    spectateAnchorInitialized = false;
    spectateAnchorClientId = null;
    lastWalkAlignedBallPos[0] = Number.NaN;
    cameraRig.exitWalkPutting();
    if (!options.preserveCamera) {
      cameraRig.snapToHoleTee(activeHole.tee.position, aimYawRad);
      if (sceneRenderer.isInXr()) {
        cameraRig.snapXrRigToBall(
          localBall.position,
          aimYawRad,
          store.getState().settings.handedness
        );
        xrPutter.resetTracking();
      } else if (isWalkModeActive()) {
        lastWalkAlignedBallPos[0] = localBall.position[0];
        lastWalkAlignedBallPos[1] = localBall.position[1];
        lastWalkAlignedBallPos[2] = localBall.position[2];
        cameraRig.snapFreeWalkToBall(
          localBall.position,
          aimYawRad,
          store.getState().settings.handedness
        );
      }
    }

    store.updatePutting({
      strokes: 0,
      ballAtRest: true,
      canResetBall: false,
      resetIsFree: false,
      sunk: false,
      sunkCupLabel: null,
      armed: false,
      placingBall: false,
      walkPutting: false,
    });

    // If we just mounted the featured hole of a custom course anyway (not mid-drag),
    // update its cached thumbnail if missing/outdated — or remember it in session memory
    // so saving a multiplayer room course later on another hole still gets a fresh thumbnail!
    if (
      !isClubhouse &&
      !options.deferPhysics &&
      activeCourseSource === 'custom' &&
      holeIndex === resolveFeaturedHoleIndex(course)
    ) {
      const savedCopy = loadSavedCustomCourse(course.id);
      const isDesignerMount = options.customHoleIndexTag !== undefined;
      if (
        savedCopy &&
        computeCourseThumbnailHash(savedCopy) ===
          computeCourseThumbnailHash(course)
      ) {
        if (persistFeaturedThumbnailForCourse(course)) {
          store.refreshSavedCourses();
        }
      } else if (!isDesignerMount) {
        captureSessionFeaturedThumbnailIfMatches(course);
      }
    }
  };

  const sessionCustomThumbnails = new Map<
    string,
    { hash: string; dataUrl: string }
  >();

  const rememberSessionThumbnail = (
    courseId: string,
    hash: string,
    dataUrl: string
  ): void => {
    sessionCustomThumbnails.set(courseId, { hash, dataUrl });
    if (sessionCustomThumbnails.size > 12) {
      const oldestKey = sessionCustomThumbnails.keys().next().value;
      if (oldestKey) sessionCustomThumbnails.delete(oldestKey);
    }
  };

  /**
   * Captures a featured-hole thumbnail into session memory when that featured hole
   * is currently loaded in the live scene (used for unsaved room custom courses so
   * clicking "Save Course" later on another hole still has a crisp thumbnail ready).
   */
  const captureSessionFeaturedThumbnailIfMatches = (
    course: CourseDefinition
  ): { hash: string; dataUrl: string } | null => {
    const featuredIdx = resolveFeaturedHoleIndex(course);
    if (activeCourse.id !== course.id || mountedHoleIndex !== featuredIdx) {
      return null;
    }
    const hole = course.holes[featuredIdx];
    if (!hole) return null;
    const thumbHash = computeCourseThumbnailHash(course);
    const existing = sessionCustomThumbnails.get(course.id);
    if (existing && existing.hash === thumbHash) {
      return existing;
    }
    const dataUrl = captureLoadedSceneThumbnail(
      sceneRenderer.renderer,
      sceneRenderer.scene,
      hole,
      activeHole.bounds,
      thumbnailHiddenObjects
    );
    if (!dataUrl) return null;
    rememberSessionThumbnail(course.id, thumbHash, dataUrl);
    return { hash: thumbHash, dataUrl };
  };

  /**
   * Persists a custom course's featured-hole screenshot to storage ONLY when the
   * cached thumbnail is missing or outdated AND we either already captured it
   * while playing that hole or currently have the featured hole loaded in the scene.
   */
  const persistFeaturedThumbnailForCourse = (
    course: CourseDefinition
  ): boolean => {
    if (!doesCustomCourseThumbnailNeedUpdate(course)) {
      return false;
    }
    const thumbHash = computeCourseThumbnailHash(course);
    const sessionCached = sessionCustomThumbnails.get(course.id);
    if (sessionCached && sessionCached.hash === thumbHash) {
      saveCustomCourseThumbnail(course.id, thumbHash, sessionCached.dataUrl);
      return true;
    }
    const captured = captureSessionFeaturedThumbnailIfMatches(course);
    if (!captured) return false;
    saveCustomCourseThumbnail(course.id, captured.hash, captured.dataUrl);
    return true;
  };

  // --- Course Designer Live Mount, Quality Check & Collaborative Sync ---
  const publishDesignerDraftSoon = (immediate = false): void => {
    if (!stateSync || store.getState().mode !== 'designer') return;
    if (designerPublishTimer !== null) {
      window.clearTimeout(designerPublishTimer);
      designerPublishTimer = null;
    }
    const doPublish = () => {
      if (!stateSync || store.getState().mode !== 'designer') return;
      const snap = designerEngine.getSnapshot();
      const alias = store.getState().authUser?.alias ?? 'Builder';
      swallowExpectedLobbyWriteError(
        stateSync.publishDesignerDraft(
          snap.course,
          snap.activeHoleIndex,
          snap.revision,
          alias
        ),
        'publishDesignerDraft'
      );
    };
    if (immediate) {
      doPublish();
    } else {
      designerPublishTimer = window.setTimeout(doPublish, 140);
    }
  };

  const syncDesignerAiOverlay = (): void => {
    const st = store.getState();
    const ai = st.designer.aiAnalysis;
    const inDesignerEdit =
      st.mode === 'designer' && !designerEngine.getSnapshot().playtesting;
    aiRouteOverlay.rebuild(
      ai.result,
      ai.selectedRouteId,
      inDesignerEdit && ai.showRibbons,
      ai.playbackActive || aiRoutePlayback.isActive(),
      inDesignerEdit && ai.showHotspots
    );
  };

  const restoreDesignerViewAfterAiPlayback = (): void => {
    aiPlaybackCamInit = false;
    aiPlaybackLastStrokeIdx = -1;
    lastAiAvatarShotKey = '';
    avatarManager.syncPeers(stateSync ? remoteAvatarInputs : []);
    cameraRig.setSpectateActive(false);
    resetCameraOcclusion();
    if (store.getState().mode === 'designer') {
      const snap = designerEngine.getSnapshot();
      activeHole.movingObstacles.setPreviewOverrides(
        designerEngine.getMotionPreviewOverrides()
      );
      if (!snap.playtesting) {
        cameraRig.setDesignerOrbitMode(true);
        designerGizmos.rebuild(
          designerEngine.getActiveHole(),
          snap.selection,
          snap.tool,
          true,
          snap.pendingWallPointA,
          snap.polygonInsertAnchor,
          snap.multiSelection,
          snap.pendingConstraintPointA
        );
        designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
      }
    }
  };

  const stopDesignerAiPlayback = (resetBall = true): void => {
    const wasActive = aiRoutePlayback.isActive();
    aiRoutePlayback.stop();
    if (wasActive) {
      restoreDesignerViewAfterAiPlayback();
      if (resetBall && store.getState().mode === 'designer') {
        physics.resetBall(LOCAL_BALL_ID, activeHole.tee.position, true);
        ballVisual.clearTrail();
      }
    }
    const cur = store.getState().designer.aiAnalysis;
    if (cur.playbackActive || cur.playbackRouteId !== null) {
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          playbackActive: false,
          playbackRouteId: null,
          playbackStrokeIndex: 0,
          playbackTotalStrokes: 0,
        },
      });
    }
    syncDesignerAiOverlay();
  };

  const resetDesignerAiState = (keepPanelOpen = true): void => {
    aiWorkerClient.cancel();
    const wasPlaying = aiRoutePlayback.isActive();
    aiRoutePlayback.stop();
    if (wasPlaying) {
      restoreDesignerViewAfterAiPlayback();
    }
    aiRouteOverlay.clear();
    const cur = store.getState().designer.aiAnalysis;
    store.updateDesigner({
      aiAnalysis: {
        ...DEFAULT_DESIGNER_AI_ANALYSIS,
        panelOpen: keepPanelOpen ? cur.panelOpen : false,
        preset: cur.preset,
        showRibbons: cur.showRibbons,
        showHotspots: cur.showHotspots,
      },
    });
  };

  const markDesignerAiStale = (): void => {
    if (aiRoutePlayback.isActive()) {
      stopDesignerAiPlayback(false);
    }
    const cur = store.getState().designer.aiAnalysis;
    if (cur.result && !cur.stale) {
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          stale: true,
        },
      });
    }
  };

  const syncDesignerHoleView = (
    recompile: boolean,
    focusCamera = false,
    forceFullRefresh = false
  ): void => {
    const snap = designerEngine.getSnapshot();
    const hole = designerEngine.getActiveHole();
    if (recompile) {
      const geomKey = JSON.stringify({
        holeId: hole.id,
        oobMinY: hole.oobMinY,
        tee: hole.tee,
        cups: hole.cups,
        pieces: hole.pieces,
        splines: hole.splines,
        polygons: hole.polygons,
        obstacles: hole.obstacles,
        props: hole.props,
        solids: hole.solids ?? [],
        groups: hole.groups ?? [],
        bumpers: hole.bumpers ?? [],
        wallOpenings: hole.wallOpenings ?? [],
        elevationNodes: hole.elevationNodes ?? [],
        theme: snap.course.theme,
        env: snap.course.environment,
      });
      if (forceFullRefresh || geomKey !== lastDesignerGeometryKey) {
        const hadPrevGeom = lastDesignerGeometryKey !== '';
        mountHole(snap.course, snap.activeHoleIndex, false, {
          preserveCamera: true,
          customHoleIndexTag: -100 - snap.activeHoleIndex,
          compileCache: designerCompileCache,
          deferPhysics:
            designerDragActive && !snap.playtesting && !forceFullRefresh,
          courseSource: 'custom',
        });
        lastDesignerGeometryKey = geomKey;
        if (hole.id !== lastDesignerAiHoleId) {
          lastDesignerAiHoleId = hole.id;
          resetDesignerAiState(true);
        } else if (hadPrevGeom) {
          markDesignerAiStale();
        }
      }
    }
    if (focusCamera) {
      const view = resolveHoleViewpoint(hole, {
        min: [
          activeHole.bounds.min.x,
          activeHole.bounds.min.y,
          activeHole.bounds.min.z,
        ],
        max: [
          activeHole.bounds.max.x,
          activeHole.bounds.max.y,
          activeHole.bounds.max.z,
        ],
      });
      cameraRig.focusOrbitOnViewpoint(view, true);
    }
    if (store.getState().mode === 'designer') {
      activeHole.movingObstacles.setPreviewOverrides(
        designerEngine.getMotionPreviewOverrides()
      );
    }
    designerGizmos.rebuild(
      hole,
      snap.selection,
      snap.tool,
      store.getState().mode === 'designer' && !snap.playtesting,
      snap.pendingWallPointA,
      snap.polygonInsertAnchor,
      snap.multiSelection,
      snap.pendingConstraintPointA
    );
    designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
    syncDesignerAiOverlay();
    const clearHolePatch =
      snap.selection !== null || snap.multiSelection.length > 0
        ? { holeSelected: false }
        : {};
    if (designerDragActive && !forceFullRefresh) {
      store.updateDesigner({ snapshot: snap, ...clearHolePatch });
    } else {
      const quality = designerEngine.runQualityCheck(activeHole);
      store.updateDesigner({ snapshot: snap, quality, ...clearHolePatch });
      if (quality.issues.length === 0) {
        designerGizmos.setIssueHighlight(null);
      }
    }
  };

  let lastDesignerHoleIndex = -1;
  designerEngine.subscribe((snap, courseMutated, fromRemote) => {
    if (store.getState().mode !== 'designer') {
      store.updateDesigner({ snapshot: snap });
      return;
    }
    const holeChanged = snap.activeHoleIndex !== lastDesignerHoleIndex;
    lastDesignerHoleIndex = snap.activeHoleIndex;

    if (holeChanged) {
      lastDesignerAiHoleId = designerEngine.getActiveHole().id;
      resetDesignerAiState(true);
    }

    if (courseMutated || holeChanged) {
      syncDesignerHoleView(true, holeChanged && !snap.playtesting);
      if (!fromRemote && stateSync) {
        publishDesignerDraftSoon(!designerDragActive);
      }
    } else {
      activeHole.movingObstacles.setPreviewOverrides(
        designerEngine.getMotionPreviewOverrides()
      );
      designerGizmos.rebuild(
        designerEngine.getActiveHole(),
        snap.selection,
        snap.tool,
        !snap.playtesting,
        snap.pendingWallPointA,
        snap.polygonInsertAnchor,
        snap.multiSelection,
        snap.pendingConstraintPointA
      );
      designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
      store.updateDesigner({
        snapshot: snap,
        ...(snap.selection !== null || snap.multiSelection.length > 0
          ? { holeSelected: false }
          : {}),
      });
    }
  });

  // 5. Mount Multiplayer Avatar Manager, Local Self-Shadow Caster & World-Space VR Clubhouse Board
  const avatarManager = new AvatarManager();
  sceneRenderer.scene.add(avatarManager.group);
  const localShadowCaster = new LocalPlayerShadowCaster();
  sceneRenderer.scene.add(localShadowCaster.group);

  const boardTransform = activeHole.boardMountTransform ?? {
    position: new THREE.Vector3(0, 1.53, -4.07),
    quaternion: new THREE.Quaternion(),
  };
  const vrBoard = new ClubhouseVrBoard(
    store,
    boardTransform.position,
    boardTransform.quaternion
  );
  vrBoardRef = vrBoard;
  vrBoard.attachXrControllers(sceneRenderer.renderer, sceneRenderer.xrRig);
  sceneRenderer.scene.add(vrBoard.mesh);

  const spectateBallScratch: Vec3Tuple = [0, 0, 0];
  const resolveSpectatedBallState = (
    targetClientId: string | null,
    out: { pos: Vec3Tuple; moving: boolean; sunk: boolean }
  ): { pos: Vec3Tuple; moving: boolean; sunk: boolean } => {
    if (targetClientId) {
      if (remoteBalls.readRemoteBallState(targetClientId, out)) {
        return out;
      }
      const committed =
        latestRoomSnapshot?.committedBalls[targetClientId] ??
        soloSession?.committedBalls[targetClientId];
      if (committed && committed.holeIndex === activeHoleIndex) {
        resolveRidingWorldPosition(
          committed,
          resolveActiveMovingSurfaceMotion,
          out.pos
        );
        out.moving = false;
        out.sunk = committed.sunk;
        return out;
      }
    }
    out.pos[0] = activeHole.tee.position[0];
    out.pos[1] = activeHole.tee.position[1] + BALL_RADIUS + 0.001;
    out.pos[2] = activeHole.tee.position[2];
    out.moving = false;
    out.sunk = false;
    return out;
  };

  const resolveSpectatedBallPosition = (
    targetClientId: string | null,
    out: Vec3Tuple
  ): Vec3Tuple => {
    spectateBallStateScratch.pos[0] = out[0];
    spectateBallStateScratch.pos[1] = out[1];
    spectateBallStateScratch.pos[2] = out[2];
    resolveSpectatedBallState(targetClientId, spectateBallStateScratch);
    out[0] = spectateBallStateScratch.pos[0];
    out[1] = spectateBallStateScratch.pos[1];
    out[2] = spectateBallStateScratch.pos[2];
    return out;
  };

  const snapVrRigToSpectateTarget = (targetId: string): void => {
    const ballPos = resolveSpectatedBallPosition(targetId, spectateBallScratch);
    const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
    const pose = stateSync?.getPoses()[targetId];
    const handedness =
      latestRoomSnapshot?.players[targetId]?.handedness ?? 'right';
    cameraRig.snapXrRigToSpectate(
      ballPos,
      cupPos,
      pose?.headPos ?? null,
      handedness
    );
    xrPutter.resetTracking();
  };

  const snapVrRigToBallOrSpectate = (
    handednessOverride?: 'left' | 'right'
  ): void => {
    const st = store.getState();
    const m = st.match;
    const shouldSpectate =
      m.phase === 'playing' &&
      m.unfinishedPlayers.length > 0 &&
      (st.spectating ||
        localBall.sunk ||
        (m.mode === 'turn_based' && !m.isLocalTurn));
    if (shouldSpectate) {
      const preferredId =
        m.mode === 'turn_based' &&
        m.activeTurnClientId &&
        m.unfinishedPlayers.some((u) => u.clientId === m.activeTurnClientId)
          ? m.activeTurnClientId
          : (m.spectateTargetClientId ?? m.unfinishedPlayers[0].clientId);
      snapVrRigToSpectateTarget(preferredId);
      return;
    }
    const effHandedness = handednessOverride ?? st.settings.handedness;
    aimYawRad = getResetToBallAimYawRad();
    cameraRig.snapXrRigToBall(
      localBall.position,
      aimYawRad,
      effHandedness,
      localBall.ridingOwnerId
    );
    xrPutter.resetTracking();
  };

  const snapFreeWalkToBallOrSpectate = (): void => {
    const st = store.getState();
    const m = st.match;
    const shouldSpectate =
      m.phase === 'playing' &&
      m.unfinishedPlayers.length > 0 &&
      (st.spectating ||
        localBall.sunk ||
        (m.mode === 'turn_based' && !m.isLocalTurn));
    if (shouldSpectate) {
      const preferredId =
        m.mode === 'turn_based' &&
        m.activeTurnClientId &&
        m.unfinishedPlayers.some((u) => u.clientId === m.activeTurnClientId)
          ? m.activeTurnClientId
          : (m.spectateTargetClientId ?? m.unfinishedPlayers[0].clientId);
      const ballPos = resolveSpectatedBallPosition(
        preferredId,
        spectateBallScratch
      );
      const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
      const pose = stateSync?.getPoses()[preferredId];
      const handedness =
        latestRoomSnapshot?.players[preferredId]?.handedness ?? 'right';
      exitWalkPuttingStance();
      cameraRig.snapFreeWalkToSpectate(
        ballPos,
        cupPos,
        pose?.headPos ?? null,
        handedness
      );
      return;
    }
    alignAimToCoarseCup();
    lastWalkAlignedBallPos[0] = localBall.position[0];
    lastWalkAlignedBallPos[1] = localBall.position[1];
    lastWalkAlignedBallPos[2] = localBall.position[2];
    cameraRig.snapFreeWalkToBall(
      localBall.position,
      aimYawRad,
      st.settings.handedness
    );
  };

  // Off-hand VR Wrist Menu (look at wrist or press B/Y to toggle)
  const vrWristMenu = new VrWristMenu(
    store,
    {
      snapToBall: () => {
        snapVrRigToBallOrSpectate();
      },
      spectateActivePlayer: () => {
        const m = store.getState().match;
        if (m.unfinishedPlayers.length === 0) return;
        if (m.unfinishedPlayers.length > 1) {
          store.getHandlers().cycleSpectateTarget?.(1);
        }
        const nextTargetId =
          store.getState().match.spectateTargetClientId ??
          m.unfinishedPlayers[0].clientId;
        snapVrRigToSpectateTarget(nextTargetId);
      },
      goToBoard: () => {
        sceneRenderer.xrRig.position.set(0, 0, -1.2);
        sceneRenderer.xrRig.rotation.y = 0;
      },
    },
    xrControllers
  );
  sceneRenderer.scene.add(vrWristMenu.group);
  sceneRenderer.scene.add(vrWristMenu.getLaserLine());
  sceneRenderer.scene.add(vrWristMenu.turnBannerGroup);

  // Floating 3D VR Tutorial Panel (continues onboarding inside the headset)
  const vrTutorialPanel = new VrTutorialPanel(store, xrControllers);
  sceneRenderer.scene.add(vrTutorialPanel.group);
  sceneRenderer.scene.add(vrTutorialPanel.getLaserLine());
  sceneRenderer.scene.add(vrTutorialPanel.ballBeaconGroup);

  // Floating 3D VR Scorecard, Hole Summary & Course Complete Podium panel
  const vrScorecard = new VrScorecardPanel(store);
  vrScorecard.attachXrControllers(sceneRenderer.renderer);
  sceneRenderer.scene.add(vrScorecard.group);

  thumbnailHiddenObjects.push(
    avatarManager.group,
    localShadowCaster.group,
    vrBoard.mesh,
    vrWristMenu.group,
    vrWristMenu.getLaserLine(),
    vrWristMenu.turnBannerGroup,
    vrTutorialPanel.group,
    vrTutorialPanel.getLaserLine(),
    vrTutorialPanel.ballBeaconGroup,
    vrScorecard.group
  );

  // Free Practice Ball Placement & Course Designer 3D Viewport Interaction
  const getCanvasNdc = (e: PointerEvent): [number, number] => {
    const rect = canvas.getBoundingClientRect();
    return [
      ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1,
      -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1,
    ];
  };

  // Always suppress native browser right-click menu on the 3D canvas (used for
  // camera orbit in Hole View, Island View, Spectate, Putting aim, and Designer!)
  canvas.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  const dropBallAtPointAndPutt = (pt: Vec3Tuple, enterPlaytest = false): void => {
    physics.resetBall(LOCAL_BALL_ID, [pt[0], pt[1], pt[2]], false);
    ballVisual.clearTrail();
    resetCameraOcclusion();
    alignAimToCoarseCup();
    snapShotViewerToBall();
    if (enterPlaytest && store.getState().mode === 'designer') {
      if (designerEngine.getSnapshot().tool === 'drop_ball') {
        designerEngine.setTool('select');
      }
      designerEngine.setPlaytesting(true);
      cameraRig.setDesignerOrbitMode(false);
    }
    store.updatePutting({
      active: true,
      placingBall: false,
      ballAtRest: true,
      canResetBall: false,
      resetIsFree: false,
      sunk: false,
      sunkCupLabel: null,
    });
    syncPuttingDrivers(true);
    sfx.playPutt(0.3);
    if (store.getState().mode !== 'designer') {
      emitLocalPuttEvent('reset', 0.3, 1);
      void commitLocalBallToRoom(false, false);
    }
  };

  let boardPointerDownPos: { x: number; y: number } | null = null;

  const updateDesignerPlacementSnapPreview = (): void => {
    const st = store.getState();
    const dSnap = designerEngine.getSnapshot();
    const isPlaceSnapTool =
      dSnap.tool === 'place_piece' ||
      dSnap.tool === 'place_spline' ||
      dSnap.tool === 'place_bumper' ||
      (dSnap.tool === 'place_polygon' && dSnap.polygonDrawMode === 'draw');
    if (
      st.mode !== 'designer' ||
      st.putting.active ||
      designerDragActive ||
      !isPlaceSnapTool ||
      !lastDesignerPointerNdc ||
      !dSnap.socketSnap
    ) {
      designerGizmos.setSnapPreview(null);
      return;
    }
    const hit = designerGizmos.pickSurfaceOrPlane(
      lastDesignerPointerNdc[0],
      lastDesignerPointerNdc[1],
      sceneRenderer.camera,
      activeHole.renderGroup,
      0
    );
    if (!hit) {
      designerGizmos.setSnapPreview(null);
      return;
    }
    const preview = designerEngine.previewPlacementSnap(hit.position, false);
    designerGizmos.setSnapPreview(preview);
  };

  let lastHoverLabel: string | null = null;
  let designerListHoverActive = false;
  const setDesignerHoverState = (
    hole: HoleDefinition | null,
    sel: DesignerSelection | null,
    label: string | null
  ): void => {
    designerGizmos.setHoverHighlight(hole, sel);
    if (label !== lastHoverLabel) {
      lastHoverLabel = label;
      store.updateDesigner({ hoveredLabel: label });
    }
  };

  const updateDesignerHoverHighlight = (
    ctrlHeld = false,
    altHeld = false
  ): void => {
    const st = store.getState();
    const dSnap = designerEngine.getSnapshot();
    const canHover =
      st.mode === 'designer' &&
      !st.putting.active &&
      !st.designer.flyMode &&
      !aiRoutePlayback.isActive() &&
      !designerDragActive &&
      !designerMarqueeState?.active &&
      !altHeld &&
      (dSnap.tool === 'select' || dSnap.tool === 'pick_anchor') &&
      lastDesignerPointerNdc !== null;
    if (!canHover || !lastDesignerPointerNdc) {
      setDesignerHoverState(null, null, null);
      return;
    }
    const [ndcX, ndcY] = lastDesignerPointerNdc;
    const hole = designerEngine.getActiveHole();

    if (ctrlHeld) {
      if (dSnap.tool !== 'select' || designerCtrlHoverActive) {
        setDesignerHoverState(null, null, null);
        return;
      }
      // Ctrl+Hover: preview group member drill-in (if a group is selected) or locked objects
      if (dSnap.selection?.kind === 'group') {
        const desc = collectGroupDescendantIds(hole, dSnap.selection.id);
        const memberHit = designerGizmos.pickCourseObject(
          ndcX,
          ndcY,
          sceneRenderer.camera,
          activeHole.renderGroup,
          hole,
          (s) => desc.entityIds.has(s.id) && !isSelectionLocked(hole, s)
        );
        if (memberHit) {
          const name = describeHoleSelection(hole, memberHit.selection);
          setDesignerHoverState(
            hole,
            memberHit.selection,
            `${name} — Ctrl+Click to select inside group`
          );
          return;
        }
      }
      const lockedHit = designerGizmos.pickCourseObject(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        activeHole.renderGroup,
        hole,
        (s) => isSelectionLocked(hole, s)
      );
      if (lockedHit) {
        const name = describeHoleSelection(hole, lockedHit.selection);
        setDesignerHoverState(
          hole,
          lockedHit.selection,
          `🔒 ${name} (Locked) — Ctrl+Click to select`
        );
        return;
      }
      setDesignerHoverState(null, null, null);
      return;
    }

    const pickedHandle = designerGizmos.pickHandle(
      ndcX,
      ndcY,
      sceneRenderer.camera
    );
    if (pickedHandle) {
      const locked = isSelectionLocked(hole, pickedHandle.selection);
      const label = locked
        ? `🔒 ${describeHoleSelection(hole, pickedHandle.selection)} (Locked)`
        : `${describeHoleSelection(hole, pickedHandle.selection)} — Drag to move • Alt: no snap`;
      setDesignerHoverState(null, null, label);
      return;
    }
    const objHit = designerGizmos.pickCourseObject(
      ndcX,
      ndcY,
      sceneRenderer.camera,
      activeHole.renderGroup,
      hole,
      dSnap.tool === 'pick_anchor'
        ? undefined
        : (s) => !isSelectionLocked(hole, s)
    );
    if (!objHit) {
      setDesignerHoverState(null, null, null);
      return;
    }
    let resolvedSel = objHit.selection;
    const topGroup =
      resolvedSel.kind !== 'tee' && resolvedSel.kind !== 'cup'
        ? findTopLevelGroup(hole, resolvedSel.id, dSnap.activeEditGroupId)
        : null;
    if (topGroup) {
      resolvedSel = { kind: 'group', id: topGroup.id };
    }
    const isAlreadySelected =
      (dSnap.selection?.id === resolvedSel.id &&
        (resolvedSel.kind !== 'tee' || dSnap.selection?.kind === 'tee')) ||
      dSnap.multiSelection.some(
        (m) => !isSubPointSelection(m) && m.id === resolvedSel.id
      );
    const name = describeHoleSelection(hole, resolvedSel);
    if (dSnap.tool === 'pick_anchor') {
      setDesignerHoverState(hole, resolvedSel, `${name} — Click to anchor`);
    } else if (isAlreadySelected) {
      setDesignerHoverState(
        null,
        null,
        `${name} (Selected) — Drag to move • Q/E rotate • Alt: no snap`
      );
    } else {
      setDesignerHoverState(hole, resolvedSel, `${name} — Click to select`);
    }
  };

  const updateDesignerPointModifierPreview = (
    ctrlHeld: boolean,
    altHeld: boolean
  ): void => {
    const st = store.getState();
    const canPreview =
      st.mode === 'designer' &&
      !st.putting.active &&
      !designerDragActive &&
      (ctrlHeld !== altHeld) &&
      lastDesignerPointerNdc !== null &&
      designerEngine.getSnapshot().tool === 'select';
    if (!canPreview || !lastDesignerPointerNdc) {
      designerGizmos.setCtrlInsertPreview(null, null);
      if (designerCtrlHoverActive) {
        designerCtrlHoverActive = false;
        canvas.style.cursor = '';
      }
      return;
    }
    const aspect =
      canvas.clientWidth > 0 && canvas.clientHeight > 0
        ? canvas.clientWidth / canvas.clientHeight
        : 1.6;
    if (ctrlHeld) {
      const candidate = designerGizmos.pickCtrlInsertCandidate(
        lastDesignerPointerNdc[0],
        lastDesignerPointerNdc[1],
        sceneRenderer.camera,
        designerEngine.getActiveHole(),
        designerEngine.getSnapshot().selection,
        aspect
      );
      designerGizmos.setCtrlInsertPreview(candidate, sceneRenderer.camera);
      if (candidate) {
        designerCtrlHoverActive = true;
        canvas.style.cursor = 'copy';
      } else if (designerCtrlHoverActive) {
        designerCtrlHoverActive = false;
        canvas.style.cursor = '';
      }
    } else {
      const candidate = designerGizmos.pickAltRemoveCandidate(
        lastDesignerPointerNdc[0],
        lastDesignerPointerNdc[1],
        sceneRenderer.camera,
        designerEngine.getActiveHole(),
        designerEngine.getSnapshot().selection,
        aspect
      );
      designerGizmos.setAltRemovePreview(candidate, sceneRenderer.camera);
      if (candidate) {
        designerCtrlHoverActive = true;
        canvas.style.cursor = 'pointer';
      } else if (designerCtrlHoverActive) {
        designerCtrlHoverActive = false;
        canvas.style.cursor = '';
      }
    }
  };

  canvas.addEventListener('pointerdown', (e) => {
    const st = store.getState();

    // 0. Track clicks on the 3D Clubhouse Board for Desktop/Mobile players
    //    (in pointer-locked Walk Mode, clicking left mouse activates whichever
    //    board button the center crosshair is aimed at!)
    if (
      !sceneRenderer.isInXr() &&
      st.mode === 'clubhouse' &&
      vrBoard.mesh.visible &&
      st.putting.walkMode &&
      !st.putting.walkPutting &&
      cameraRig.isPointerLocked() &&
      e.button === 0
    ) {
      vrBoard.handleDesktopClick(0, 0, sceneRenderer.camera);
      boardPointerDownPos = null;
      return;
    }
    if (
      !sceneRenderer.isInXr() &&
      st.mode === 'clubhouse' &&
      vrBoard.mesh.visible &&
      !st.putting.active &&
      cameraRig.getMode() !== 'free_walk' &&
      e.button === 0
    ) {
      boardPointerDownPos = { x: e.clientX, y: e.clientY };
    } else {
      boardPointerDownPos = null;
    }

    // 1. Free Ball Drop / Placement (Clubhouse Practice Green OR Designer Playtest!)
    if (st.putting.active && st.putting.placingBall && e.button === 0) {
      const [ndcX, ndcY] = getCanvasNdc(e);
      const hit = designerGizmos.pickSurfaceOrPlane(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        activeHole.renderGroup,
        0
      );
      if (hit && hit.hitSurface) {
        dropBallAtPointAndPutt(hit.position, false);
      }
      return;
    }

    // Blur any focused Inspector input/select when clicking the 3D canvas so hotkeys (Q/E, Del, Ctrl+Z, F) work immediately
    if (st.mode === 'designer') {
      if (st.designer.holeSelected) {
        store.updateDesigner({ holeSelected: false });
      }
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.tagName === 'SELECT')
      ) {
        activeEl.blur();
      }
      if (st.designer.flyMode || aiRoutePlayback.isActive()) {
        return;
      }
    }

    // 2a. Alt / Option + Click on a removable point of the SELECTED object removes it!
    //     (Clicking an already-selected object/handle with Alt starts a no-snap drag;
    //      clicking open space with Alt falls through to Alt+Left-drag camera orbit.)
    if (
      st.mode === 'designer' &&
      !st.putting.active &&
      e.button === 0 &&
      e.altKey &&
      !e.ctrlKey &&
      designerEngine.getSnapshot().tool === 'select'
    ) {
      const [ndcX, ndcY] = getCanvasNdc(e);
      const aspect =
        canvas.clientWidth > 0 && canvas.clientHeight > 0
          ? canvas.clientWidth / canvas.clientHeight
          : 1.6;
      const removeCand = designerGizmos.pickAltRemoveCandidate(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        designerEngine.getActiveHole(),
        designerEngine.getSnapshot().selection,
        aspect
      );
      if (removeCand) {
        e.preventDefault();
        cameraRig.cancelPointerOrbit();
        designerEngine.applyAltRemoveCandidate(removeCand);
        lastDesignerPointerNdc = [ndcX, ndcY];
        updateDesignerPointModifierPreview(false, true);
        return;
      }
    }

    // 2. Course Designer 3D Editing Viewport (Left-click selects/edits, Right-drag orbits!)
    if (st.mode === 'designer' && !st.putting.active && e.button === 0) {
      const [ndcX, ndcY] = getCanvasNdc(e);
      const dSnap = designerEngine.getSnapshot();
      // Preserve Alt+Left-drag camera orbit when using placement tools
      if (e.altKey && dSnap.tool !== 'select') {
        return;
      }

      if (dSnap.tool === 'drop_ball') {
        const hit = designerGizmos.pickSurfaceOrPlane(
          ndcX,
          ndcY,
          sceneRenderer.camera,
          activeHole.renderGroup,
          0
        );
        if (hit) {
          dropBallAtPointAndPutt(hit.position, true);
        }
        return;
      }

      if (dSnap.tool === 'pick_anchor') {
        const pickedHandle = designerGizmos.pickHandle(
          ndcX,
          ndcY,
          sceneRenderer.camera
        );
        if (pickedHandle) {
          designerEngine.completePickAnchorAt(pickedHandle.selection);
          return;
        }
        const holeNow = designerEngine.getActiveHole();
        const objHit = designerGizmos.pickCourseObject(
          ndcX,
          ndcY,
          sceneRenderer.camera,
          activeHole.renderGroup,
          holeNow
        );
        let pickedSel = objHit?.selection ?? null;
        if (pickedSel && pickedSel.kind !== 'tee' && pickedSel.kind !== 'cup') {
          const topGroup = findTopLevelGroup(
            holeNow,
            pickedSel.id,
            dSnap.activeEditGroupId
          );
          if (topGroup) {
            pickedSel = { kind: 'group', id: topGroup.id };
          }
        }
        designerEngine.completePickAnchorAt(pickedSel);
        return;
      }

      if (dSnap.tool === 'select') {
        if (e.ctrlKey) {
          const holeNow = designerEngine.getActiveHole();
          const aspect =
            canvas.clientWidth > 0 && canvas.clientHeight > 0
              ? canvas.clientWidth / canvas.clientHeight
              : 1.6;
          const candidate =
            !isSelectionLocked(holeNow, dSnap.selection)
              ? designerGizmos.pickCtrlInsertCandidate(
                  ndcX,
                  ndcY,
                  sceneRenderer.camera,
                  holeNow,
                  dSnap.selection,
                  aspect
                )
              : null;
          if (candidate) {
            e.preventDefault();
            designerGizmos.setCtrlInsertPreview(null, null);
            designerCtrlHoverActive = false;
            canvas.style.cursor = '';
            designerEngine.beginDragUndo();
            const created = designerEngine.applyCtrlInsertCandidate(
              candidate,
              false
            );
            if (created) {
              designerDragActive = true;
              designerDragPlaneY = created.anchorPos[1];
              designerDragAnchor = [...created.anchorPos];
              designerDragAction = e.shiftKey ? 'move_y' : 'move_xz';
              designerDragOffset = [0, 0, 0];
              designerDragDeadzoneStart =
                candidate.kind === 'spline_extend'
                  ? { x: e.clientX, y: e.clientY }
                  : null;
              if (designerDragAction === 'move_y') {
                const vHit = designerGizmos.pickVerticalAxis(
                  ndcX,
                  ndcY,
                  sceneRenderer.camera,
                  designerDragAnchor
                );
                if (vHit) {
                  designerDragOffset[1] = vHit[1] - designerDragAnchor[1];
                }
              }
            }
            return;
          }
          // Ctrl+Click when a group is selected -> select an individual unlocked member inside it!
          if (dSnap.selection?.kind === 'group') {
            const desc = collectGroupDescendantIds(holeNow, dSnap.selection.id);
            const memberHit = designerGizmos.pickCourseObject(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              activeHole.renderGroup,
              holeNow,
              (s) => desc.entityIds.has(s.id) && !isSelectionLocked(holeNow, s)
            );
            if (memberHit) {
              e.preventDefault();
              designerEngine.setSelection(memberHit.selection, false);
              setDesignerHoverState(null, null, null);
              return;
            }
          }
          // Ctrl+Click on a locked object -> select it so the user can inspect or unlock it!
          const lockedHit = designerGizmos.pickCourseObject(
            ndcX,
            ndcY,
            sceneRenderer.camera,
            activeHole.renderGroup,
            holeNow,
            (s) => isSelectionLocked(holeNow, s)
          );
          if (lockedHit) {
            e.preventDefault();
            designerEngine.setSelection(lockedHit.selection, true);
            setDesignerHoverState(null, null, null);
            return;
          }
          // While holding Ctrl in Select mode, strictly ignore all other unlocked objects!
          return;
        }

        const picked = designerGizmos.pickHandle(
          ndcX,
          ndcY,
          sceneRenderer.camera
        );

        // Connect Line mode: click two vertices / interior points on the selected shape
        // to toggle a forced triangulation ridge/fold line without dragging handles.
        if (dSnap.polygonLineMode && !e.ctrlKey && !e.altKey) {
          const activePolyId = dSnap.selection?.id;
          if (
            picked &&
            activePolyId &&
            picked.selection.id === activePolyId &&
            (picked.selection.kind === 'polygon_vertex' ||
              picked.selection.kind === 'polygon_interior') &&
            picked.selection.subIndex !== undefined
          ) {
            const res = designerEngine.pickPolygonConstraintPoint(activePolyId, {
              kind:
                picked.selection.kind === 'polygon_interior'
                  ? 'interior'
                  : 'vertex',
              index: picked.selection.subIndex,
            });
            if (res === 'invalid') {
              store.setStatusBanner({
                kind: 'info',
                text: 'Pick two non-adjacent points on this shape to connect a triangulation line.',
              });
            }
            return;
          }
          if (picked && activePolyId && picked.selection.id === activePolyId) {
            // Clicked another handle on the same shape (e.g. centroid) — ignore so we don't drag it while drawing lines
            return;
          }
          const objHit = designerGizmos.pickCourseObject(
            ndcX,
            ndcY,
            sceneRenderer.camera,
            activeHole.renderGroup,
            designerEngine.getActiveHole(),
            (s) => !isSelectionLocked(designerEngine.getActiveHole(), s)
          );
          if (objHit && objHit.selection.id === activePolyId) {
            // Missed a vertex slightly while clicking inside the same polygon — stay in Connect Line mode
            return;
          }
          // Clicking empty space or another object exits Connect Line mode cleanly
          designerEngine.setPolygonLineMode(false);
          if (!objHit) return;
        }

        // Shift+Click / Shift+Drag: either toggle multi-select on release (< 6px) OR draw marquee selection box (>= 6px)!
        if (e.shiftKey && !e.altKey) {
          const holeNow = designerEngine.getActiveHole();
          let clickCandidate: DesignerSelection | null = null;
          if (picked && !isSelectionLocked(holeNow, picked.selection)) {
            clickCandidate = picked.selection;
          } else {
            const hit = designerGizmos.pickCourseObject(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              activeHole.renderGroup,
              holeNow,
              (s) => !isSelectionLocked(holeNow, s)
            );
            if (hit) clickCandidate = hit.selection;
          }
          designerMarqueeState = {
            startClientX: e.clientX,
            startClientY: e.clientY,
            startNdcX: ndcX,
            startNdcY: ndcY,
            active: false,
            clickCandidate,
          };
          setDesignerHoverState(null, null, null);
          return;
        }

        const isVerticalAction = (act: GizmoActionKind): boolean =>
          act === 'move_y' ||
          act === 'piece_rise' ||
          act === 'piece_bank' ||
          act === 'poly_tilt_x' ||
          act === 'poly_tilt_z';

        if (picked) {
          const holeNow = designerEngine.getActiveHole();
          const curSnap = designerEngine.getSnapshot();
          const isInCurMulti = curSnap.multiSelection.some((m) =>
            isSubPointSelection(m)
              ? isSameDesignerSelection(m, picked.selection)
              : m.id === picked.selection.id
          );
          // Clicking an unselected standalone pin (like a hole elevation sculpt node) selects first
          // without accidentally dragging; handles/vertices/controls on an already-selected object drag immediately!
          const isHandleOnSelectedObject =
            picked.action !== 'move_xz' ||
            (curSnap.selection !== null &&
              curSnap.selection.id === picked.selection.id &&
              (picked.selection.kind !== 'hole_elevation' ||
                (curSnap.selection.kind === 'hole_elevation' &&
                  curSnap.selection.subIndex === picked.selection.subIndex))) ||
            isInCurMulti;

          // While holding Alt, never select an unselected object's handle (fall through to Alt+Orbit)
          if (e.altKey && !isHandleOnSelectedObject) {
            return;
          }
          if (e.altKey) {
            cameraRig.cancelPointerOrbit();
          }

          const overridesBefore = designerEngine.getMotionPreviewOverrides();
          const keepMultiSub =
            curSnap.multiSelection.length > 1 &&
            (isInCurMulti ||
              (picked.action === 'move_y' &&
                curSnap.multiSelection.every((m) => isSubPointSelection(m))));
          if (!keepMultiSub) {
            designerEngine.setSelection(picked.selection, true);
          } else if (isInCurMulti) {
            designerEngine.setPrimaryInMultiSelection(picked.selection);
          }
          setDesignerHoverState(null, null, null);
          if (
            !isHandleOnSelectedObject ||
            isSelectionLocked(holeNow, picked.selection)
          ) {
            return;
          }
          const overridesAfter = designerEngine.getMotionPreviewOverrides();
          // If clicking a moving vertex/sub-handle just snapped its animated object from
          // live motion to Keyframe #1, stop after selecting & freezing so the vertex does
          // not jump on the initial pointermove; dragging it immediately afterward works 1:1.
          let justFrozeAnimatedOwner = false;
          if (overridesAfter && picked.selection.kind !== 'motion_node') {
            for (const ownerId of overridesAfter.keys()) {
              if (!overridesBefore?.has(ownerId)) {
                justFrozeAnimatedOwner = true;
                break;
              }
            }
          }
          if (justFrozeAnimatedOwner) {
            return;
          }
          designerEngine.beginDragUndo();
          designerDragActive = true;
          designerPendingCycleNext = null;
          designerDragDeadzoneStart = null;
          if (
            picked.action === 'move_xz' &&
            !e.altKey &&
            curSnap.multiSelection.length <= 1 &&
            isSameDesignerSelection(curSnap.selection, picked.selection)
          ) {
            const cycleCands = designerGizmos.pickClickCycleCandidates(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              activeHole.renderGroup,
              holeNow,
              curSnap.activeEditGroupId,
              (s) => !isSelectionLocked(holeNow, s)
            );
            if (cycleCands.length > 1) {
              const curIdx = cycleCands.findIndex((c) =>
                isSameDesignerSelection(c.selection, curSnap.selection)
              );
              const nextIdx = curIdx >= 0 ? (curIdx + 1) % cycleCands.length : 0;
              designerPendingCycleNext = cycleCands[nextIdx].selection;
              designerDragDeadzoneStart = { x: e.clientX, y: e.clientY };
            }
          }
          designerDragPlaneY = picked.anchorY;
          designerDragAnchor = [...picked.anchorPos];
          designerDragAction = picked.action;
          designerDragAxisDir = picked.axisDir ? [...picked.axisDir] : null;
          designerDragOffset = [0, 0, 0];
          if (
            (designerDragAction === 'solid_scale_x' ||
              designerDragAction === 'solid_scale_y' ||
              designerDragAction === 'solid_scale_z') &&
            designerDragAxisDir
          ) {
            const aHit = designerGizmos.pickAlongAxis(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              designerDragAnchor,
              designerDragAxisDir
            );
            if (aHit) {
              designerDragOffset[0] = aHit[0] - designerDragAnchor[0];
              designerDragOffset[1] = aHit[1] - designerDragAnchor[1];
              designerDragOffset[2] = aHit[2] - designerDragAnchor[2];
            }
          } else if (isVerticalAction(designerDragAction)) {
            const vHit = designerGizmos.pickVerticalAxis(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              designerDragAnchor
            );
            if (vHit) {
              designerDragOffset[1] = vHit[1] - designerDragAnchor[1];
            }
          }
        } else {
          // Pixel-exact click-anywhere object selection & click-cycling on the 3D hole:
          //  - First click selects the frontmost unlocked object.
          //  - Clicking & dragging an already-selected object under the cursor moves it.
          //  - Clicking again WITHOUT dragging cycles through overlapping handles/vertices
          //    and objects behind it along the same ray!
          const holeNow = designerEngine.getActiveHole();
          const curSnap = designerEngine.getSnapshot();
          const cycleCands = designerGizmos.pickClickCycleCandidates(
            ndcX,
            ndcY,
            sceneRenderer.camera,
            activeHole.renderGroup,
            holeNow,
            curSnap.activeEditGroupId,
            (s) => !isSelectionLocked(holeNow, s)
          );
          if (cycleCands.length > 0) {
            let matchedIdx = curSnap.selection
              ? cycleCands.findIndex((c) =>
                  isSameDesignerSelection(c.selection, curSnap.selection)
                )
              : -1;
            if (matchedIdx < 0 && curSnap.multiSelection.length > 1) {
              matchedIdx = cycleCands.findIndex((c) =>
                curSnap.multiSelection.some(
                  (m) => !isSubPointSelection(m) && m.id === c.selection.id
                )
              );
            }
            const isAlreadySelected = matchedIdx >= 0;

            // Alt+Click on an UNSELECTED object falls through to Alt+Orbit camera nav
            if (e.altKey && !isAlreadySelected) {
              return;
            }
            if (e.altKey) {
              cameraRig.cancelPointerOrbit();
            }
            if (!isAlreadySelected) {
              designerEngine.setSelection(cycleCands[0].selection, false);
              setDesignerHoverState(null, null, null);
              return;
            }
            const targetCand = cycleCands[matchedIdx];
            if (isSelectionLocked(holeNow, targetCand.selection)) {
              return;
            }
            if (curSnap.multiSelection.length > 1) {
              designerEngine.setPrimaryInMultiSelection(targetCand.selection);
            }
            setDesignerHoverState(null, null, null);
            designerEngine.beginDragUndo();
            designerDragActive = true;
            designerPendingCycleNext =
              !e.altKey &&
              curSnap.multiSelection.length <= 1 &&
              cycleCands.length > 1
                ? cycleCands[(matchedIdx + 1) % cycleCands.length].selection
                : null;
            designerDragDeadzoneStart = designerPendingCycleNext
              ? { x: e.clientX, y: e.clientY }
              : null;
            designerDragPlaneY = targetCand.anchorPos[1];
            designerDragAnchor = [...targetCand.anchorPos];
            designerDragAction = 'move_xz';
            designerDragOffset = [0, 0, 0];
            const hHit = designerGizmos.pickHorizontalPlane(
              ndcX,
              ndcY,
              sceneRenderer.camera,
              designerDragPlaneY
            );
            if (hHit) {
              designerDragOffset[0] = hHit[0] - designerDragAnchor[0];
              designerDragOffset[2] = hHit[2] - designerDragAnchor[2];
            }
          } else if (!e.altKey) {
            designerEngine.setSelection(null);
            setDesignerHoverState(null, null, null);
          }
        }
        return;
      }

      const hit = designerGizmos.pickSurfaceOrPlane(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        activeHole.renderGroup,
        0
      );
      if (!hit) return;

      let returnToSelect = false;
      if (dSnap.tool === 'place_piece') {
        designerEngine.placeModularPieceAt(hit.position, 0, false);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'place_spline') {
        const wasHub = dSnap.splineWalkwayHub;
        designerEngine.placeOrExtendSplineAt(hit.position, false);
        returnToSelect = wasHub && !e.shiftKey;
      } else if (dSnap.tool === 'place_polygon') {
        const wasPreset = dSnap.polygonDrawMode === 'preset';
        designerEngine.placePolygonAt(hit.position, false);
        returnToSelect = wasPreset && !e.shiftKey;
      } else if (dSnap.tool === 'place_bumper') {
        const wasSpan =
          dSnap.bumperKind === 'remove_span' || dSnap.bumperKind === 'add_span';
        designerEngine.placeOrExtendBumperAt(hit.position, false);
        returnToSelect =
          wasSpan &&
          designerEngine.getSnapshot().pendingWallPointA === null &&
          !e.shiftKey;
      } else if (dSnap.tool === 'sculpt') {
        designerEngine.sculptElevationAt(hit.position, false);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'place_solid') {
        designerEngine.placeSolidAt(hit.position, 0, e.altKey, hit.normal);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'place_obstacle') {
        designerEngine.placeObstacleAt(hit.position, 0, e.altKey, hit.normal);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'place_prop') {
        designerEngine.placePropAt(hit.position, 0, e.altKey, hit.normal);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'move_tee') {
        designerEngine.moveTeeTo(hit.position);
        returnToSelect = !e.shiftKey;
      } else if (dSnap.tool === 'move_cup') {
        designerEngine.moveCupTo(hit.position);
        returnToSelect = !e.shiftKey;
      }
      if (returnToSelect) {
        designerEngine.setTool('select');
        designerGizmos.setSnapPreview(null);
      } else {
        updateDesignerPlacementSnapPreview();
      }
    }
  });

  window.addEventListener('pointermove', (e) => {
    if (designerMarqueeState) {
      if (store.getState().mode !== 'designer') {
        hideDesignerMarquee();
        return;
      }
      const dx = e.clientX - designerMarqueeState.startClientX;
      const dy = e.clientY - designerMarqueeState.startClientY;
      if (!designerMarqueeState.active && Math.hypot(dx, dy) >= 6) {
        designerMarqueeState.active = true;
      }
      if (designerMarqueeState.active) {
        const left = Math.min(designerMarqueeState.startClientX, e.clientX);
        const top = Math.min(designerMarqueeState.startClientY, e.clientY);
        const width = Math.abs(dx);
        const height = Math.abs(dy);
        designerMarqueeEl.style.display = 'block';
        designerMarqueeEl.style.left = `${left}px`;
        designerMarqueeEl.style.top = `${top}px`;
        designerMarqueeEl.style.width = `${width}px`;
        designerMarqueeEl.style.height = `${height}px`;
      }
      return;
    }
    if (!designerDragActive) {
      const st = store.getState();
      if (st.mode === 'designer' && !st.putting.active) {
        if (e.target === canvas) {
          designerListHoverActive = false;
          lastDesignerPointerNdc = getCanvasNdc(e);
          updateDesignerPointModifierPreview(e.ctrlKey, e.altKey);
          updateDesignerPlacementSnapPreview();
          updateDesignerHoverHighlight(e.ctrlKey, e.altKey);
        } else {
          lastDesignerPointerNdc = null;
          updateDesignerPointModifierPreview(false, false);
          designerGizmos.setSnapPreview(null);
          if (!designerListHoverActive) {
            setDesignerHoverState(null, null, null);
          }
        }
        return;
      }
      if (
        !sceneRenderer.isInXr() &&
        st.mode === 'clubhouse' &&
        vrBoard.mesh.visible &&
        !st.putting.active &&
        cameraRig.getMode() !== 'free_walk' &&
        e.target === canvas
      ) {
        const [ndcX, ndcY] = getCanvasNdc(e);
        const hovering = vrBoard.updateDesktopPointer(
          ndcX,
          ndcY,
          sceneRenderer.camera
        );
        canvas.style.cursor = hovering ? 'pointer' : '';
      } else if (
        !sceneRenderer.isInXr() &&
        !(
          st.mode === 'clubhouse' &&
          vrBoard.mesh.visible &&
          st.putting.walkMode &&
          !st.putting.walkPutting &&
          cameraRig.isPointerLocked()
        ) &&
        vrBoard.isHovered()
      ) {
        vrBoard.clearDesktopHover();
        canvas.style.cursor = '';
      }
      return;
    }
    if (store.getState().mode !== 'designer') {
      designerDragActive = false;
      designerDragDeadzoneStart = null;
      designerPendingCycleNext = null;
      return;
    }
    if (designerDragDeadzoneStart) {
      const distPx = Math.hypot(
        e.clientX - designerDragDeadzoneStart.x,
        e.clientY - designerDragDeadzoneStart.y
      );
      if (distPx < 4) return;
      designerDragDeadzoneStart = null;
      designerPendingCycleNext = null;
    }
    const [ndcX, ndcY] = getCanvasNdc(e);
    const activeAction: GizmoActionKind =
      designerDragAction === 'move_xz' && e.shiftKey
        ? 'move_y'
        : designerDragAction;
    if (
      (activeAction === 'solid_scale_x' ||
        activeAction === 'solid_scale_y' ||
        activeAction === 'solid_scale_z') &&
      designerDragAxisDir
    ) {
      const aPos = designerGizmos.pickAlongAxis(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        designerDragAnchor,
        designerDragAxisDir
      );
      if (aPos) {
        designerEngine.applyGizmoDrag(
          activeAction,
          [
            aPos[0] - designerDragOffset[0],
            aPos[1] - designerDragOffset[1],
            aPos[2] - designerDragOffset[2],
          ],
          false,
          e.altKey
        );
      }
      return;
    }
    const isVert =
      activeAction === 'move_y' ||
      activeAction === 'piece_rise' ||
      activeAction === 'piece_bank' ||
      activeAction === 'poly_tilt_x' ||
      activeAction === 'poly_tilt_z';

    if (isVert) {
      const vPos = designerGizmos.pickVerticalAxis(
        ndcX,
        ndcY,
        sceneRenderer.camera,
        designerDragAnchor
      );
      if (vPos) {
        designerEngine.applyGizmoDrag(
          activeAction,
          [vPos[0], vPos[1] - designerDragOffset[1], vPos[2]],
          false
        );
      }
      return;
    }

    const pos = designerGizmos.pickHorizontalPlane(
      ndcX,
      ndcY,
      sceneRenderer.camera,
      designerDragPlaneY
    );
    if (pos) {
      designerEngine.applyGizmoDrag(
        activeAction,
        [
          pos[0] - designerDragOffset[0],
          pos[1],
          pos[2] - designerDragOffset[2],
        ],
        false,
        e.altKey
      );
      designerGizmos.setSnapPreview(designerEngine.getActiveDragSnapPreview());
    }
  });

  window.addEventListener('pointerup', (e) => {
    if (designerMarqueeState) {
      const mState = designerMarqueeState;
      hideDesignerMarquee();
      if (store.getState().mode === 'designer') {
        if (mState.active) {
          const [endNdcX, endNdcY] = getCanvasNdc(e);
          const dSnap = designerEngine.getSnapshot();
          const matched = designerGizmos.pickInScreenRect(
            mState.startNdcX,
            mState.startNdcY,
            endNdcX,
            endNdcY,
            sceneRenderer.camera,
            designerEngine.getActiveHole(),
            dSnap.selection,
            dSnap.activeEditGroupId
          );
          designerEngine.setMultiSelection(matched);
        } else if (mState.clickCandidate) {
          designerEngine.toggleMultiSelect(mState.clickCandidate);
        }
      }
      return;
    }
    if (designerDragActive) {
      const nextCycle = designerPendingCycleNext;
      designerPendingCycleNext = null;
      designerDragActive = false;
      designerDragDeadzoneStart = null;
      designerDragAxisDir = null;
      designerEngine.endDragUndo();
      designerGizmos.setSnapPreview(null);
      if (nextCycle) {
        designerEngine.setSelection(nextCycle, false);
        updateDesignerHoverHighlight(e.ctrlKey, e.altKey);
      } else {
        flushDeferredDesignerPhysics();
        const quality = designerEngine.runQualityCheck(activeHole);
        store.updateDesigner({ quality });
        publishDesignerDraftSoon(true);
      }
      updateDesignerPointModifierPreview(e.ctrlKey, e.altKey);
    }
    if (boardPointerDownPos && e.button === 0) {
      const down = boardPointerDownPos;
      boardPointerDownPos = null;
      const dragDist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const st = store.getState();
      if (
        dragDist <= 8 &&
        !sceneRenderer.isInXr() &&
        st.mode === 'clubhouse' &&
        vrBoard.mesh.visible &&
        !st.putting.active &&
        cameraRig.getMode() !== 'free_walk' &&
        e.target === canvas
      ) {
        const [ndcX, ndcY] = getCanvasNdc(e);
        vrBoard.handleDesktopClick(ndcX, ndcY, sceneRenderer.camera);
      }
    }
  });

  // 6. Mount 2D Desktop/Mobile UI bound to the same shared AppStore
  const domUi = new DomUiController(uiRoot, store);

  // 7. Lobby Multiplayer & Spatial Voice Lifecycle
  const lobby = new LobbyAdapter();
  let spatialVoice: SpatialVoiceController | null = null;
  let unsubSync: (() => void) | null = null;
  let unsubPuttEvents: (() => void) | null = null;
  let unsubShotReplay: (() => void) | null = null;

  const getLocalPlayerReplayId = (): string =>
    latestRoomSnapshot?.localClientId ?? 'solo-player';

  const getLocalPlayerReplayProfile = (): ReplayPlayerInfo => {
    const st = store.getState();
    const cid = getLocalPlayerReplayId();
    const roomPlayer = latestRoomSnapshot?.players[cid];
    return {
      clientId: cid,
      alias: roomPlayer?.alias ?? st.authUser?.alias ?? 'You',
      ballColor: roomPlayer?.ballColor ?? st.settings.ballColor,
      ballPattern: roomPlayer?.ballPattern ?? st.settings.ballPattern,
      ballSecondaryColor:
        roomPlayer?.ballSecondaryColor ?? st.settings.ballSecondaryColor,
      avatarColor:
        roomPlayer?.avatarColor ??
        normalizeHexColor(st.authUser?.preferred_color) ??
        st.settings.avatarColor,
      avatar: roomPlayer?.avatar ?? st.authUser?.avatar ?? null,
    };
  };

  const collectCurrentHoleBallStates = (): ReplayBallState[] => {
    const out: ReplayBallState[] = [];
    if (activeHoleIndex < 0) return out;
    const localId = getLocalPlayerReplayId();
    out.push({
      clientId: localId,
      position: [
        localBall.position[0],
        localBall.position[1],
        localBall.position[2],
      ],
      velocity: [
        localBall.velocity[0],
        localBall.velocity[1],
        localBall.velocity[2],
      ],
      lastSafePosition: [
        localBall.lastSafePosition[0],
        localBall.lastSafePosition[1],
        localBall.lastSafePosition[2],
      ],
      atRest: localBall.atRest,
      sunk: localBall.sunk,
      inPlay: localBall.inPlay,
      ...(localBall.oobOffCourse ? { oobOffCourse: true } : {}),
      ...(localBall.atRest && !localBall.sunk && localBall.ridingOwnerId
        ? {
            ridingOwnerId: localBall.ridingOwnerId,
            ridingLocalPos: [
              localBall.ridingLocalPos[0],
              localBall.ridingLocalPos[1],
              localBall.ridingLocalPos[2],
            ] as Vec3Tuple,
          }
        : {}),
    });

    if (latestRoomSnapshot) {
      const simBalls = puttSim.getSimulatedBalls();
      for (const cid of Object.keys(latestRoomSnapshot.players)) {
        if (cid === localId) continue;
        const sim = simBalls.get(cid);
        const committed = latestRoomSnapshot.committedBalls[cid];
        const useSim = Boolean(
          sim &&
            sim.holeIndex === activeHoleIndex &&
            (sim.moving || !committed || committed.lastStrokeId !== sim.strokeId)
        );
        if (useSim && sim) {
          out.push({
            clientId: cid,
            position: [sim.position[0], sim.position[1], sim.position[2]],
            velocity: [sim.velocity[0], sim.velocity[1], sim.velocity[2]],
            lastSafePosition: committed
              ? [
                  committed.position[0],
                  committed.position[1],
                  committed.position[2],
                ]
              : [sim.position[0], sim.position[1], sim.position[2]],
            atRest: !sim.moving,
            sunk: sim.sunk,
            inPlay: !sim.offCourse,
            ...(sim.offCourse ? { oobOffCourse: true } : {}),
            ...(!sim.moving && !sim.sunk && sim.ridingOwnerId && sim.ridingLocalPos
              ? {
                  ridingOwnerId: sim.ridingOwnerId,
                  ridingLocalPos: [
                    sim.ridingLocalPos[0],
                    sim.ridingLocalPos[1],
                    sim.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        } else if (committed && committed.holeIndex === activeHoleIndex) {
          out.push({
            clientId: cid,
            position: [
              committed.position[0],
              committed.position[1],
              committed.position[2],
            ],
            velocity: [0, 0, 0],
            lastSafePosition: [
              committed.position[0],
              committed.position[1],
              committed.position[2],
            ],
            atRest: committed.atRest,
            sunk: committed.sunk,
            inPlay: !committed.offCourseUntilTurn && !committed.sunk,
            ...(committed.offCourseUntilTurn ? { oobOffCourse: true } : {}),
            ...(committed.atRest &&
            !committed.sunk &&
            committed.ridingOwnerId &&
            committed.ridingLocalPos
              ? {
                  ridingOwnerId: committed.ridingOwnerId,
                  ridingLocalPos: [
                    committed.ridingLocalPos[0],
                    committed.ridingLocalPos[1],
                    committed.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        }
      }
    } else if (soloSession && soloSession.hasBots()) {
      const simBalls = puttSim.getSimulatedBalls();
      for (const bot of soloSession.bots) {
        const cid = bot.id;
        const sim = simBalls.get(cid);
        const committed = soloSession.committedBalls[cid];
        const simMatches = Boolean(sim && sim.holeIndex === activeHoleIndex);
        const committedMatches = Boolean(
          committed && committed.holeIndex === activeHoleIndex
        );
        const useSim = Boolean(
          simMatches &&
            (sim!.moving ||
              !committedMatches ||
              committed!.lastStrokeId !== sim!.strokeId)
        );
        if (useSim && sim) {
          out.push({
            clientId: cid,
            position: [sim.position[0], sim.position[1], sim.position[2]],
            velocity: [sim.velocity[0], sim.velocity[1], sim.velocity[2]],
            lastSafePosition: committedMatches
              ? [
                  committed!.position[0],
                  committed!.position[1],
                  committed!.position[2],
                ]
              : [sim.position[0], sim.position[1], sim.position[2]],
            atRest: !sim.moving,
            sunk: sim.sunk,
            inPlay: !sim.offCourse && !sim.sunk,
            ...(sim.offCourse ? { oobOffCourse: true } : {}),
            ...(!sim.moving &&
            !sim.sunk &&
            sim.ridingOwnerId &&
            sim.ridingLocalPos
              ? {
                  ridingOwnerId: sim.ridingOwnerId,
                  ridingLocalPos: [
                    sim.ridingLocalPos[0],
                    sim.ridingLocalPos[1],
                    sim.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        } else if (committedMatches && committed) {
          const onInitialTee =
            committed.strokeCount === 0 &&
            !committed.lastStrokeId &&
            committed.atRest &&
            !committed.sunk;
          const pos: Vec3Tuple = onInitialTee
            ? [
                activeHole.tee.position[0],
                activeHole.tee.position[1] + BALL_RADIUS + 0.001,
                activeHole.tee.position[2],
              ]
            : [
                committed.position[0],
                committed.position[1],
                committed.position[2],
              ];
          const waitingOnTee =
            soloSession.mode === 'turn_based' &&
            onInitialTee &&
            soloSession.activeTurnClientId !== cid;
          out.push({
            clientId: cid,
            position: pos,
            velocity: [0, 0, 0],
            lastSafePosition: [pos[0], pos[1], pos[2]],
            atRest: committed.atRest,
            sunk: committed.sunk,
            inPlay:
              !waitingOnTee &&
              !committed.offCourseUntilTurn &&
              !committed.sunk &&
              !committed.hitStrokeCap,
            ...(committed.offCourseUntilTurn ? { oobOffCourse: true } : {}),
            ...(committed.atRest &&
            !committed.sunk &&
            committed.ridingOwnerId &&
            committed.ridingLocalPos
              ? {
                  ridingOwnerId: committed.ridingOwnerId,
                  ridingLocalPos: [
                    committed.ridingLocalPos[0],
                    committed.ridingLocalPos[1],
                    committed.ridingLocalPos[2],
                  ] as Vec3Tuple,
                }
              : {}),
          });
        }
      }
    }
    return out;
  };

  const syncReplayAvailability = (): void => {
    const localId = getLocalPlayerReplayId();
    const canReplayLastShot =
      activeHoleIndex >= 0 &&
      (replayRecorder.getLastShotByPlayer(localId, activeHoleIndex) !== null ||
        replayRecorder.getLastShotOnHole(activeHoleIndex) !== null);
    const canSaveReplay = replayRecorder.getShotCount() > 0;
    const cur = store.getState().replay;
    if (
      cur.canReplayLastShot !== canReplayLastShot ||
      cur.canSaveReplay !== canSaveReplay
    ) {
      store.updateReplay({ canReplayLastShot, canSaveReplay });
    }
  };

  const clearPendingSharedReplay = (): void => {
    if (pendingSharedReplayEntry !== null) {
      pendingSharedReplayEntry = null;
      if (store.getState().replay.pendingSharedReplay !== null) {
        store.updateReplay({ pendingSharedReplay: null });
      }
    }
  };

  const syncReplayHudStatus = (force = false): void => {
    const st = replayPlayer.getStatus();
    const watchingCount =
      st.active &&
      st.kind === 'shot' &&
      activeShotReplayId &&
      latestRoomSnapshot
        ? countReplayWatchers(
            latestRoomSnapshot.players,
            activeShotReplayId,
            latestRoomSnapshot.localClientId
          )
        : 0;
    const sig = `${st.active}|${st.kind}|${st.paused}|${st.finished}|${st.playbackSpeed}|${st.viewMode}|${st.holeIndex}|${st.shotIndex}|${st.totalShots}|${st.focusAlias}|${st.requestedByAlias}|${st.courseName}|${watchingCount}|${st.holeNumbers.join(',')}`;
    if (!force && sig === lastReplayHudSig) return;
    lastReplayHudSig = sig;
    store.updateReplay({
      active: st.active,
      kind: st.kind,
      paused: st.paused,
      finished: st.finished,
      playbackSpeed: st.playbackSpeed,
      viewMode: st.viewMode,
      holeIndex: st.holeIndex,
      holeNumbers: st.holeNumbers,
      shotIndex: st.shotIndex,
      totalShots: st.totalShots,
      focusAlias: st.focusAlias,
      requestedByAlias: st.requestedByAlias,
      courseName: st.courseName,
      watchingCount,
    });
  };

  const makeReplayHoleBinding = (holeIdx: number): ReplayHoleBinding => {
    const holeDef = activeCourse.holes[holeIdx] ?? activeCourse.holes[0];
    return {
      holeIndex: holeIdx,
      bvh: physics.getBVH(),
      cups: activeHole.cups.map((c) => ({
        id: c.id,
        position: c.position,
        normal: c.normal,
      })),
      oobMinY: holeDef.oobMinY,
      waterLevel: activeCourse.environment.waterLevel,
      gravity: activeHole.gravity,
      teePosition: activeHole.tee.position,
      obstacleSampler: activeHole.movingObstacles.hasObstacles()
        ? activeHole.movingObstacles.createPhysicsSampler()
        : null,
      onPhysicsEvent: (ev) => {
        playPhysicsEventSfx(ev);
      },
    };
  };

  const stopActiveReplay = (returnToClubhouseIfMatch = false): void => {
    const wasMatch = replayPlayer.getKind() === 'match';
    const wasShot = replayPlayer.getKind() === 'shot';
    if (!replayPlayer.isActive()) return;
    replayPlayer.stop();
    if (wasShot) {
      if (activeShotReplayWasRemote) {
        lastRemoteReplayEndedMs = performance.now();
      }
      activeShotReplayId = null;
      activeShotReplayWasRemote = false;
      stateSync?.patchLocalPlayer({ watchingReplayId: null });
    }
    vrReplaySkipLatched = false;
    replayCamAnchorInit = false;
    lastReplayCamShotKey = '';
    lastReplayAvatarShotKey = '';
    cameraRig.setSpectateActive(false);
    cameraRig.resetSpectateOrbit();
    ballVisual.group.visible = true;
    remoteBalls.clear();
    if (!stateSync) {
      avatarManager.syncPeers([]);
    }
    if (activeHole.movingObstacles.hasObstacles()) {
      activeHole.movingObstacles.update(getLiveObstacleSec());
    }
    syncReplayHudStatus(true);
    syncReplayAvailability();
    if (wasMatch && returnToClubhouseIfMatch) {
      loadedMatchReplay = null;
      loadedMatchReplayCourse = null;
      enterClubhouseOverview();
    } else {
      // Restore Desktop/Mobile putting drivers (especially touchSwing & motionSwing)
      // that were disabled when the replay began!
      syncPuttingDrivers(store.getState().putting.active);
    }
  };

  const collectCompanionShotsForBroadcast = (
    shot: RecordedShot,
    broadcastCompanionShots?: readonly RecordedShot[]
  ): RecordedShot[] | undefined => {
    if (!latestRoomSnapshot?.config.ballCollisions) return undefined;
    const localCompanions = replayRecorder.getCompanionShotsForReplay(shot);
    if (
      (!broadcastCompanionShots || broadcastCompanionShots.length === 0) &&
      localCompanions.length === 0
    ) {
      return undefined;
    }
    const merged: RecordedShot[] = [];
    const seen = new Set<string>([shot.id]);
    if (broadcastCompanionShots) {
      for (const cs of broadcastCompanionShots) {
        if (!cs || seen.has(cs.id)) continue;
        seen.add(cs.id);
        merged.push(cs);
      }
    }
    for (const cs of localCompanions) {
      if (seen.has(cs.id)) continue;
      seen.add(cs.id);
      merged.push(cs);
    }
    return merged.length > 0 ? merged : undefined;
  };

  const startInGameShotReplay = (
    shot: RecordedShot,
    requestedByAlias: string,
    replayId: string,
    isRemote: boolean,
    companionShots?: readonly RecordedShot[]
  ): void => {
    if (activeHoleIndex < 0 || shot.holeIndex !== activeHoleIndex) return;
    if (store.getState().mode === 'designer') return;
    if (replayPlayer.getKind() === 'match') return;

    activeShotReplayId = replayId;
    activeShotReplayWasRemote = isRemote;
    replayCamAnchorInit = false;
    lastReplayCamShotKey = '';
    lastReplayAvatarShotKey = '';
    clearPendingSharedReplay();
    stateSync?.patchLocalPlayer({ watchingReplayId: replayId });

    const players: ReplayPlayerInfo[] = [];
    if (latestRoomSnapshot) {
      for (const p of Object.values(latestRoomSnapshot.players)) {
        players.push({
          clientId: p.clientId,
          alias: p.alias,
          ballColor: p.ballColor,
          ballPattern: p.ballPattern,
          ballSecondaryColor: p.ballSecondaryColor,
          avatarColor: p.avatarColor,
          avatar: p.avatar ?? null,
        });
      }
    } else {
      players.push(getLocalPlayerReplayProfile());
      if (soloSession) {
        for (const bot of soloSession.bots) {
          players.push({
            clientId: bot.id,
            alias: bot.alias,
            ballColor: bot.ballColor,
            ballPattern: bot.ballPattern,
            ballSecondaryColor: bot.ballSecondaryColor,
            avatarColor: bot.avatarColor,
            avatar: createBotLobbyAvatarConfig(bot.skill),
          });
        }
      }
    }
    if (!players.some((p) => p.clientId === shot.shooterClientId)) {
      const recorded = replayRecorder.getPlayer(shot.shooterClientId);
      players.push(
        recorded ?? {
          clientId: shot.shooterClientId,
          alias: requestedByAlias || 'Player',
          ballColor: '#ffffff',
          avatarColor: '#38bdf8',
        }
      );
    }
    if (companionShots) {
      for (const cs of companionShots) {
        if (!players.some((p) => p.clientId === cs.shooterClientId)) {
          const recorded = replayRecorder.getPlayer(cs.shooterClientId);
          players.push(
            recorded ?? {
              clientId: cs.shooterClientId,
              alias: 'Player',
              ballColor: '#ffffff',
              avatarColor: '#38bdf8',
            }
          );
        }
      }
    }

    mouseSwing.setEnabled(false);
    touchSwing.setEnabled(false);
    motionSwing.setEnabled(false);
    cameraRig.resetSpectateOrbit();
    vrReplaySkipLatched = true; // require fresh button press after replay starts to skip!

    const alreadyWalking =
      !sceneRenderer.isInXr() && cameraRig.getMode() === 'free_walk';
    if (alreadyWalking && cameraRig.isWalkPutting()) {
      cameraRig.exitWalkPutting();
      store.updatePutting({ walkPutting: false });
    }
    replayPlayer.startSingleShot({
      shot,
      companionShots,
      players,
      courseName: activeCourse.name,
      requestedByAlias,
      mode: latestRoomSnapshot?.config.mode ?? soloSession?.mode ?? 'simultaneous',
      ballCollisions: Boolean(
        latestRoomSnapshot?.config.ballCollisions ??
          (soloSession && soloSession.hasBots() && soloSession.ballCollisions)
      ),
      initialViewMode: alreadyWalking ? 'walk' : 'follow',
      binding: makeReplayHoleBinding(activeHoleIndex),
    });
    syncReplayHudStatus(true);
    if (sceneRenderer.isInXr()) {
      vrWristMenu.showNotification(
        '🎬 SHOT REPLAY • PRESS A/B/X/Y TO SKIP',
        '#38bdf8',
        3.2
      );
    }
  };

  const startSavedMatchReplay = (replay: ReplayFile): void => {
    const resolvedFallback = resolveCourseWithSource(
      makeCourseSelectionKey(replay.courseSource, replay.courseId)
    );
    const course =
      replay.courseData ??
      resolvedFallback?.course ??
      resolveCourseById(replay.courseId);
    if (!course) {
      store.setStatusBanner({
        kind: 'error',
        text: `Could not find course "${replay.courseName}" (${replay.courseId}) for this replay.`,
      });
      return;
    }
    if (store.getState().mode === 'designer') {
      resetDesignerAiState(false);
      designerGizmos.rebuild(null, null, 'select', false);
      cameraRig.setDesignerOrbitMode(false);
    }
    soloSession = null;
    loadedMatchReplay = replay;
    loadedMatchReplayCourse = course;
    replayCamAnchorInit = false;
    lastReplayCamShotKey = '';
    lastReplayAvatarShotKey = '';
    clearPendingSharedReplay();
    const preserveWalk =
      !sceneRenderer.isInXr() &&
      store.getState().platform === 'desktop' &&
      (cameraRig.getMode() === 'free_walk' || store.getState().putting.walkMode);
    replayPlayer.startMatchReplay(replay, preserveWalk ? 'walk' : 'follow');
    const firstHoleIdx = Math.max(
      0,
      Math.min(course.holes.length - 1, replayPlayer.getRequiredHoleIndex())
    );
    mountHole(course, firstHoleIdx, false);
    replayPlayer.bindHole(makeReplayHoleBinding(firstHoleIdx));
    store.setMode('playing');
    store.setMenuCollapsed(true);
    store.updateMatch({ ...DEFAULT_MATCH_HUD });
    store.updatePutting({
      active: false,
      walkMode: preserveWalk,
      walkPutting: false,
    });
    if (preserveWalk) {
      cameraRig.setSpectateActive(false);
      cameraRig.enterFreeWalk(false);
    }
    mouseSwing.setEnabled(false);
    touchSwing.setEnabled(false);
    motionSwing.setEnabled(false);
    cameraRig.resetSpectateOrbit();
    syncReplayHudStatus(true);
    store.setStatusBanner({
      kind: 'info',
      text: `🎬 Watching replay of "${replay.courseName}" (${replay.shots.length} shot${replay.shots.length === 1 ? '' : 's'}).`,
    });
  };
  let unsubVoice: (() => void) | null = null;
  let unsubVoiceSpeaking: (() => void) | null = null;
  let unsubVoiceLevel: (() => void) | null = null;

  let soloCourseSource: 'builtin' | 'custom' = 'builtin';
  let soloCourseKey = makeCourseSelectionKey('builtin', BUILTIN_COURSES[0].id);

  const resolveCourseWithSource = (
    courseKeyOrId: string
  ): { course: CourseDefinition; source: 'builtin' | 'custom' } | null => {
    const { source, courseId } = parseCourseSelectionKey(courseKeyOrId);
    if (source === 'custom') {
      const custom = loadSavedCustomCourse(courseId);
      if (custom) return { course: custom, source: 'custom' };
      const builtinFallback = getBuiltinCourseById(courseId);
      return builtinFallback
        ? { course: builtinFallback, source: 'builtin' }
        : null;
    }
    if (source === 'builtin') {
      const builtin = getBuiltinCourseById(courseId);
      return builtin ? { course: builtin, source: 'builtin' } : null;
    }
    const builtin = getBuiltinCourseById(courseId);
    if (builtin) return { course: builtin, source: 'builtin' };
    const custom = loadSavedCustomCourse(courseId);
    return custom ? { course: custom, source: 'custom' } : null;
  };

  const resolveCourseById = (courseKeyOrId: string): CourseDefinition | null => {
    return resolveCourseWithSource(courseKeyOrId)?.course ?? null;
  };

  const resolveCourseForRoom = (snap: SyncedRoomSnapshot): CourseDefinition => {
    if (snap.course?.customPayload) {
      return snap.course.customPayload;
    }
    const id = snap.course?.courseId ?? BUILTIN_COURSES[0].id;
    const key = snap.course?.source
      ? makeCourseSelectionKey(snap.course.source, id)
      : id;
    return resolveCourseById(key) ?? getBuiltinCourseById(BUILTIN_COURSES[0].id)!;
  };

  const enterClubhouseOverview = (): void => {
    soloSession = null;
    pendingLocalCommit = null;
    localShotWentOob = false;
    committingLocalShot = false;
    lastMobileTouchDriverState = null;
    store.updatePutting({ syncingShot: false });
    pendingTurnNotifyAfterPlayback = false;
    lastMountedMatchId = '';
    lastMountedHoleStartedAtMs = 0;
    lastSnapshotMatchId = '';
    lastSnapshotHoleStartedAtMs = 0;
    lastKnownHostClientId = null;
    auditedDesyncKeys.clear();
    resetDesignerAiState(false);
    designerGizmos.rebuild(null, null, 'select', false);
    cameraRig.setDesignerOrbitMode(false);
    cameraRig.setSpectateActive(false);
    cameraRig.resetSpectateOrbit();
    const keepWalkMode = isWalkModeActive();
    if (activeHoleIndex !== -1) {
      mountHole(clubhouseCourse, 0, true, { preserveCamera: !keepWalkMode });
    }
    store.setMode('clubhouse');
    store.setMenuCollapsed(keepWalkMode);
    store.updatePutting({
      active: false,
      placingBall: false,
      armed: false,
      walkPutting: false,
    });
    store.updateMatch({ ...DEFAULT_MATCH_HUD });
    syncPuttingDrivers(false);
    if (keepWalkMode) {
      cameraRig.enterFreeWalk(false);
    } else {
      cameraRig.applyPreset('practice_green', true);
    }
  };

  const applyMultiplayerSnapshot = (snap: SyncedRoomSnapshot): void => {
    latestRoomSnapshot = snap;
    store.applyRoomSnapshot(snap);
    const nextConnStatus = snap.connectionStatus ?? 'connected';
    if (nextConnStatus !== lastRoomConnectionStatus) {
      const prevConnStatus = lastRoomConnectionStatus;
      lastRoomConnectionStatus = nextConnStatus;
      if (nextConnStatus === 'reconnecting') {
        store.setStatusBanner({
          kind: 'info',
          text: 'Reconnecting to room…',
        });
        vrWristMenu.showNotification('RECONNECTING…', '#facc15', 3.4);
      } else if (nextConnStatus === 'disconnected') {
        store.setStatusBanner({
          kind: 'error',
          text: 'Disconnected from room — rejoin to continue.',
        });
        vrWristMenu.showNotification('DISCONNECTED', '#f87171', 4.5);
      } else if (
        nextConnStatus === 'connected' &&
        (prevConnStatus === 'reconnecting' || prevConnStatus === 'disconnected')
      ) {
        store.setStatusBanner({
          kind: 'success',
          text: 'Reconnected to room.',
        });
        vrWristMenu.showNotification('RECONNECTED', '#4ade80', 3.0);
      }
    }
    // Notify everyone in the room whenever the session host changes (via Make Host or host departure)
    const nextHostId = snap.config.hostClientId;
    if (lastKnownHostClientId === null) {
      if (nextHostId) {
        lastKnownHostClientId = nextHostId;
      }
    } else if (nextHostId && nextHostId !== lastKnownHostClientId) {
      lastKnownHostClientId = nextHostId;
      if (nextHostId === snap.localClientId) {
        store.setStatusBanner({
          kind: 'success',
          text: '👑 You are now the room host!',
        });
        sfx.playYourTurn();
        vrWristMenu.showNotification('👑 YOU ARE NOW HOST!', '#facc15', 3.8);
      } else {
        const hostAlias = snap.players[nextHostId]?.alias ?? 'Another player';
        store.setStatusBanner({
          kind: 'info',
          text: `👑 ${hostAlias} is now the room host.`,
        });
        vrWristMenu.showNotification(
          `👑 ${hostAlias.slice(0, 14)} IS HOST`,
          '#38bdf8',
          3.4
        );
      }
    }
    if (snap.isBroadcaster) {
      stateSync?.ensureHostPresent();
    }
    // Spatial audio mode is strictly a per-player local setting (UserSettings.spatialVoiceMode),
    // never overwritten by room-wide config!
    physics.ballCollisions = Boolean(
      snap.config.ballCollisions && activeHoleIndex >= 0
    );
    physics.setTeeClearZone(
      snap.config.ballCollisions &&
        snap.config.mode === 'simultaneous' &&
        activeHoleIndex >= 0
        ? activeHole.tee.position
        : null
    );
    physics.keepOobBallsOffCourse = Boolean(
      snap.config.mode === 'turn_based' && activeHoleIndex >= 0
    );
    localBall.ownerId = snap.localClientId;
    puttSim.setMatchConfig(
      snap.config.mode,
      snap.config.ballCollisions,
      snap.localClientId
    );

    // Collaborative Course Designer live sync
    if (snap.designer?.active) {
      const localSnap = designerEngine.getSnapshot();
      const inDesigner = store.getState().mode === 'designer';
      if (
        inDesigner &&
        snap.designer.lastEditorClientId !== snap.localClientId &&
        snap.designer.revision > localSnap.revision
      ) {
        designerEngine.applyRemoteCourse(
          snap.designer.course,
          snap.designer.activeHoleIndex,
          snap.designer.revision,
          snap.designer.lastEditorAlias
        );
      } else if (inDesigner && !localSnap.collaborativeActive) {
        designerEngine.setCollaborativeState(
          true,
          snap.designer.lastEditorAlias
        );
      }
    }

    const matchPhase = snap.match.phase;
    if (matchPhase === 'clubhouse') {
      if (store.getState().mode === 'designer') {
        return;
      }
      if (
        !soloSession &&
        (activeHoleIndex >= 0 || store.getState().mode === 'playing')
      ) {
        enterClubhouseOverview();
      }
      return;
    }

    // Active Multiplayer Match (`playing` | `hole_summary` | `course_complete`)
    if (store.getState().mode === 'designer') {
      resetDesignerAiState(false);
      designerGizmos.rebuild(null, null, 'select', false);
      cameraRig.setDesignerOrbitMode(false);
    }
    soloSession = null;
    const course = resolveCourseForRoom(snap);
    const holeIdx = Math.max(
      0,
      Math.min(course.holes.length - 1, snap.match.holeIndex)
    );
    activeMatchStartTimeMs = snap.match.startTimeMs || Date.now();

    const roomCourseSource: 'builtin' | 'custom' =
      snap.course?.source === 'custom' || !getBuiltinCourseById(course.id)
        ? 'custom'
        : 'builtin';
    const matchChanged =
      matchPhase === 'playing' &&
      Boolean(snap.match.matchId) &&
      snap.match.matchId !== lastRecordedMatchId;
    if (matchChanged) {
      lastRecordedMatchId = snap.match.matchId;
      replayRecorder.startMatch({
        courseId: course.id,
        courseName: course.name,
        courseSource: roomCourseSource,
        courseData: course,
        mode: snap.config.mode,
        scoringMode: snap.config.scoringMode,
        ballCollisions: snap.config.ballCollisions,
      });
    }
    for (const p of Object.values(snap.players)) {
      replayRecorder.upsertPlayer({
        clientId: p.clientId,
        alias: p.alias,
        ballColor: p.ballColor,
        ballPattern: p.ballPattern,
        ballSecondaryColor: p.ballSecondaryColor,
        avatarColor: p.avatarColor,
        avatar: p.avatar ?? null,
      });
    }
    syncReplayAvailability();

    const needsMount =
      activeCourse.id !== course.id ||
      activeCourseSource !== roomCourseSource ||
      activeHoleIndex !== holeIdx ||
      (matchPhase === 'playing' &&
        Boolean(snap.match.matchId) &&
        snap.match.matchId !== lastMountedMatchId) ||
      (matchPhase === 'playing' &&
        snap.match.holeStartedAtMs > 0 &&
        snap.match.holeStartedAtMs !== lastMountedHoleStartedAtMs);
    if (needsMount) {
      mountHole(course, holeIdx, false, { courseSource: roomCourseSource });
      lastMountedMatchId = snap.match.matchId;
      lastMountedHoleStartedAtMs = snap.match.holeStartedAtMs;
      cameraRig.resetSpectateOrbit();
      store.setMode('playing');
      store.setMenuCollapsed(true);
      if (isWalkModeActive()) {
        exitWalkPuttingStance();
        store.updatePutting({ active: false, walkPutting: false });
        cameraRig.enterFreeWalk(false);
      } else {
        store.updatePutting({ active: true });
        syncPuttingDrivers(true);
      }

      // Restore returning player's exact lie, strokes & sunk status on browser refresh/rejoin!
      const restoredBall = snap.committedBalls[snap.localClientId];
      const restoredScore = snap.scores[snap.localClientId];
      const restoredStrokes =
        restoredScore?.strokesByHole?.[holeIdx] ??
        (restoredBall?.holeIndex === holeIdx ? restoredBall.strokeCount : 0);
      const restoredSunk = Boolean(
        restoredScore?.sunkByHole?.[holeIdx] ||
          (restoredBall?.holeIndex === holeIdx && restoredBall.sunk)
      );
      if (
        restoredBall &&
        restoredBall.holeIndex === holeIdx &&
        (restoredStrokes > 0 || restoredSunk)
      ) {
        localBall.position[0] = restoredBall.position[0];
        localBall.position[1] = restoredBall.position[1];
        localBall.position[2] = restoredBall.position[2];
        localBall.lastSafePosition[0] = restoredBall.position[0];
        localBall.lastSafePosition[1] = restoredBall.position[1];
        localBall.lastSafePosition[2] = restoredBall.position[2];
        localBall.velocity[0] = 0;
        localBall.velocity[1] = 0;
        localBall.velocity[2] = 0;
        localBall.atRest = true;
        localBall.sunk = restoredSunk;
        const restoredHitCap = Boolean(restoredBall.hitStrokeCap);
        localBall.inCup = restoredSunk && !restoredHitCap;
        if (restoredHitCap) {
          localBall.inPlay = false;
        }
        localBall.strokes = restoredStrokes;
        if (
          !restoredSunk &&
          restoredBall.ridingOwnerId &&
          restoredBall.ridingLocalPos
        ) {
          localBall.ridingOwnerId = restoredBall.ridingOwnerId;
          localBall.ridingLocalPos[0] = restoredBall.ridingLocalPos[0];
          localBall.ridingLocalPos[1] = restoredBall.ridingLocalPos[1];
          localBall.ridingLocalPos[2] = restoredBall.ridingLocalPos[2];
          localBall.lastSafeRidingOwnerId = restoredBall.ridingOwnerId;
          localBall.lastSafeRidingLocalPos[0] = restoredBall.ridingLocalPos[0];
          localBall.lastSafeRidingLocalPos[1] = restoredBall.ridingLocalPos[1];
          localBall.lastSafeRidingLocalPos[2] = restoredBall.ridingLocalPos[2];
          physics.syncRidingBalls();
        }
        localBall.oobOffCourse = Boolean(
          restoredBall.offCourseUntilTurn &&
            !restoredSunk &&
            snap.match.activeTurnClientId !== snap.localClientId
        );
        if (localBall.oobOffCourse) {
          localBall.inPlay = false;
        }
        localBall.previousSafePositions.length = 0;
        const teeX = activeHole.tee.position[0];
        const teeY = activeHole.tee.position[1] + BALL_RADIUS + 0.001;
        const teeZ = activeHole.tee.position[2];
        if (
          !restoredSunk &&
          Math.hypot(
            restoredBall.position[0] - teeX,
            restoredBall.position[1] - teeY,
            restoredBall.position[2] - teeZ
          ) > 0.05
        ) {
          localBall.previousSafePositions.push([teeX, teeY, teeZ]);
        }
        lastSyncedCommittedStrokeId = restoredBall.lastStrokeId;
        ballVisual.clearTrail();
        alignAimToCoarseCup();
        snapShotViewerToBall();
        store.updatePutting({
          strokes: restoredStrokes,
          sunk: restoredSunk,
          ballAtRest: true,
          canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          resetIsFree: physics.isNextResetFree(LOCAL_BALL_ID),
        });
      }
    }

    // Audit any completed local remote simulation against shooter's authoritative committedBalls
    // (logs full repro details on console if any mismatch > 1.5 cm occurs)
    auditCommittedMatchesSimulation(snap);

    // Reconcile local ball if another player disturbed it in Turn-Based + Collisions mode
    // (skip while Turn-Based rollback playback is actively rolling our bumped ball!)
    const myCommitted = snap.committedBalls[snap.localClientId];
    if (
      myCommitted &&
      myCommitted.holeIndex === holeIdx &&
      myCommitted.lastStrokeId &&
      myCommitted.lastStrokeId !== lastSyncedCommittedStrokeId &&
      !myCommitted.lastStrokeId.startsWith(`${snap.localClientId}-`) &&
      localBall.atRest &&
      !puttSim.isTurnBasedPlaybackActive()
    ) {
      reconcileDisturbedLocalBall(
        myCommitted,
        snap.config.mode !== 'turn_based' ||
          snap.match.activeTurnClientId === snap.localClientId
      );
    }

    const holeDef = course.holes[holeIdx];
    const holePars = course.holes.map((h) => h.par);
    const localSpectatingNow =
      store.getState().spectating ||
      Boolean(snap.players[snap.localClientId]?.spectator);
    const playersInfo: ScorecardPlayerInfo[] = Object.values(snap.players)
      .filter((pl) => {
        if (!pl.spectator) return true;
        const sc = snap.scores[pl.clientId];
        return Boolean(
          sc &&
            Object.values(sc.strokesByHole ?? {}).some(
              (v) => typeof v === 'number' && v > 0
            )
        );
      })
      .map((pl) => ({
        clientId: pl.clientId,
        alias: pl.alias,
        ballColor: pl.ballColor,
        ballPattern: pl.ballPattern,
        ballSecondaryColor: pl.ballSecondaryColor,
        avatarColor: pl.avatarColor,
        isLocal: pl.clientId === snap.localClientId,
      }));
    const rows = buildScorecardRows(
      playersInfo,
      snap.scores,
      holePars,
      snap.config.scoringMode
    );
    const activeTurnId = snap.match.activeTurnClientId;
    const activeTurnAlias = activeTurnId
      ? (snap.players[activeTurnId]?.alias ?? 'Player')
      : null;
    const cap = getStrokeCap(holeDef.par, snap.config.maxStrokesOverPar);
    const canPuttNow = canLocalPlayerPutt({
      phase: matchPhase,
      mode: snap.config.mode,
      activeTurnClientId: activeTurnId,
      localClientId: snap.localClientId,
      localSunk: localBall.sunk,
      localStrokes: localBall.strokes,
      par: holeDef.par,
      maxStrokesOverPar: snap.config.maxStrokesOverPar,
      localSpectating: localSpectatingNow,
    });

    const unfinishedPlayers =
      matchPhase === 'playing'
        ? Object.values(snap.players)
            .filter(
              (pl) =>
                pl.clientId !== snap.localClientId &&
                !pl.spectator &&
                !isPlayerFinishedOnHole(
                  pl.clientId,
                  holeIdx,
                  holeDef.par,
                  snap.config.maxStrokesOverPar,
                  snap.scores,
                  snap.committedBalls
                )
            )
            .sort((a, b) => a.alias.localeCompare(b.alias))
            .map((pl) => ({
              clientId: pl.clientId,
              alias: pl.alias,
              strokes:
                snap.scores[pl.clientId]?.strokesByHole?.[holeIdx] ??
                snap.committedBalls[pl.clientId]?.strokeCount ??
                0,
            }))
        : [];

    const prevMatch = store.getState().match;
    if (
      activeTurnId !== trackedTurnClientId ||
      holeIdx !== trackedTurnHoleIndex ||
      matchPhase !== 'playing'
    ) {
      trackedTurnClientId = activeTurnId;
      trackedTurnHoleIndex = holeIdx;
      activeTurnStartedAtMs = stateSync ? stateSync.getRoomNowMs() : Date.now();
    }
    const isLocalTurnNow =
      !localSpectatingNow &&
      (snap.config.mode !== 'turn_based' ||
        (matchPhase !== 'playing' && activeTurnId === null) ||
        activeTurnId === snap.localClientId);

    // In Turn-Based mode, notify the player (chime + VR haptics + VR 3D banner + 2D toast)
    // whenever their turn begins — including when they are first on a new or restarted hole!
    const becameLocalTurn =
      !localSpectatingNow &&
      shouldNotifyLocalTurnStart({
      mode: snap.config.mode,
      phase: matchPhase,
      holeIndex: holeIdx,
      matchId: snap.match.matchId,
      holeStartedAtMs: snap.match.holeStartedAtMs,
      activeTurnClientId: activeTurnId,
      localClientId: snap.localClientId,
      localSunk: localBall.sunk,
      prevPhase: prevMatch.phase,
      prevHoleIndex: prevMatch.holeIndex,
      prevMatchId: lastSnapshotMatchId,
      prevHoleStartedAtMs: lastSnapshotHoleStartedAtMs,
      prevIsLocalTurn: prevMatch.isLocalTurn,
    });
    lastSnapshotMatchId = snap.match.matchId;
    lastSnapshotHoleStartedAtMs = snap.match.holeStartedAtMs;

    const deferTurnNotify =
      becameLocalTurn && puttSim.isTurnBasedPlaybackActive();
    if (deferTurnNotify) {
      // Wait the remaining ~50-100ms for the previous player's smooth rollback
      // shot to finish rolling before chiming & swinging the camera to our ball!
      pendingTurnNotifyAfterPlayback = true;
    }

    let spectateTargetClientId: string | null = null;
    if (unfinishedPlayers.length > 0) {
      if (
        snap.config.mode === 'turn_based' &&
        activeTurnId &&
        activeTurnId !== snap.localClientId &&
        unfinishedPlayers.some((u) => u.clientId === activeTurnId)
      ) {
        // In Turn-Based mode, automatically follow the active shooter when their turn begins
        spectateTargetClientId = activeTurnId;
      } else if (
        prevMatch.spectateTargetClientId &&
        unfinishedPlayers.some(
          (u) => u.clientId === prevMatch.spectateTargetClientId
        )
      ) {
        spectateTargetClientId = prevMatch.spectateTargetClientId;
      } else if (
        activeTurnId &&
        unfinishedPlayers.some((u) => u.clientId === activeTurnId)
      ) {
        spectateTargetClientId = activeTurnId;
      } else {
        spectateTargetClientId = unfinishedPlayers[0].clientId;
      }
    }
    const spectateTargetAlias = spectateTargetClientId
      ? (unfinishedPlayers.find((u) => u.clientId === spectateTargetClientId)
          ?.alias ?? null)
      : null;

    store.updateMatch({
      phase: matchPhase,
      isMultiplayer: true,
      courseId: course.id,
      courseName: course.name,
      holeIndex: holeIdx,
      holeCount: course.holes.length,
      holeName: holeDef.name,
      par: holeDef.par,
      strokeCap: cap,
      mode: snap.config.mode,
      scoringMode: snap.config.scoringMode,
      ballCollisions: snap.config.ballCollisions,
      activeTurnClientId: activeTurnId,
      activeTurnAlias,
      isLocalTurn: isLocalTurnNow,
      canPutt: canPuttNow,
      turnNotification: isLocalTurnNow ? prevMatch.turnNotification : false,
      scorecardOpen:
        needsMount || matchPhase !== 'playing' ? false : prevMatch.scorecardOpen,
      ...(needsMount
        ? {
            lastHoleCallout: snap.committedBalls[snap.localClientId]?.hitStrokeCap
              ? 'Stroke Limit'
              : null,
          }
        : {}),
      holePars,
      holeNames: course.holes.map((h) => h.name),
      scorecardRows: rows,
      spectateTargetClientId,
      spectateTargetAlias,
      unfinishedPlayers,
    });

    // Announce when remote players sink a ball (or hit the stroke limit) on the active hole
    const finishTrackKey =
      matchPhase === 'playing'
        ? `${snap.match.matchId}:${holeIdx}:${snap.match.holeStartedAtMs}`
        : '';
    if (finishTrackKey !== knownFinishedPeersKey) {
      knownFinishedPeersKey = finishTrackKey;
      knownFinishedPeersForHole.clear();
      if (matchPhase === 'playing') {
        for (const cid of Object.keys(snap.players)) {
          if (cid === snap.localClientId) continue;
          const cb = snap.committedBalls[cid];
          const sc = snap.scores[cid];
          const peerFinished =
            Boolean(sc?.sunkByHole?.[holeIdx]) ||
            (cb?.holeIndex === holeIdx && Boolean(cb.sunk));
          if (peerFinished) {
            knownFinishedPeersForHole.add(cid);
          }
        }
      }
      if (needsMount && matchPhase === 'playing') {
        store.setStatusBanner(null);
      }
    } else if (matchPhase === 'playing') {
      for (const [cid, pl] of Object.entries(snap.players)) {
        if (cid === snap.localClientId) continue;
        if (knownFinishedPeersForHole.has(cid)) continue;
        const cb = snap.committedBalls[cid];
        const sc = snap.scores[cid];
        const peerFinished =
          Boolean(sc?.sunkByHole?.[holeIdx]) ||
          (cb?.holeIndex === holeIdx && Boolean(cb.sunk));
        if (!peerFinished) continue;
        knownFinishedPeersForHole.add(cid);
        const peerStrokes = Math.max(
          1,
          (cb?.holeIndex === holeIdx ? cb.strokeCount : 0) ||
            (sc?.strokesByHole?.[holeIdx] ?? 1)
        );
        const alias = pl.alias || 'Player';
        if (cb?.holeIndex === holeIdx && cb.hitStrokeCap) {
          store.setStatusBanner({
            kind: 'info',
            text: `⛔ ${alias} reached the stroke limit (${peerStrokes}/${cap}).`,
          });
          if (!(becameLocalTurn && !deferTurnNotify)) {
            vrWristMenu.showNotification(
              `⛔ ${alias.slice(0, 12).toUpperCase()}: STROKE LIMIT`,
              '#f59e0b',
              3.2
            );
          }
        } else {
          notifyPlayerSunkHole({
            alias,
            strokes: peerStrokes,
            par: holeDef.par,
            suppressVr: becameLocalTurn && !deferTurnNotify,
          });
        }
      }
    }

    if (becameLocalTurn && !deferTurnNotify) {
      triggerLocalTurnStart();
    }

    // Broadcaster reconciles match progress on every stroke or peer departure:
    // - Advances to hole_summary / course_complete once all remaining players finish
    // - Reassigns turn immediately if the active turn holder left in Turn-Based mode
    if (snap.isBroadcaster && matchPhase === 'playing') {
      const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
      const activeNonSpectators = Object.values(snap.players)
        .filter((p) => !p.spectator)
        .map((p) => p.clientId);
      const progress = reconcileMatchProgress({
        mode: snap.config.mode,
        turnOrder: snap.match.turnOrder,
        presentPlayerIds: activeNonSpectators,
        activeTurnClientId: snap.match.activeTurnClientId,
        holeIndex: holeIdx,
        par: holeDef.par,
        maxStrokesOverPar: snap.config.maxStrokesOverPar,
        cupPosition: cupPos,
        teePosition: activeHole.tee.position,
        scores: snap.scores,
        committedBalls: snap.committedBalls,
      });

      if (progress.holeComplete) {
        const nextPhase =
          holeIdx >= course.holes.length - 1
            ? 'course_complete'
            : 'hole_summary';
        swallowExpectedLobbyWriteError(
          stateSync?.setMatchPhase(nextPhase, holeIdx),
          'autoAdvanceHole'
        );
      } else if (progress.shouldAdvanceTurn) {
        swallowExpectedLobbyWriteError(
          stateSync?.setActiveTurn(progress.nextTurnClientId),
          'autoAdvanceTurn'
        );
      }
    }
  };

  let turnNotifyTimer: number | null = null;
  let turnNotificationSeq = 0;
  let lastMountedMatchId = '';
  let lastMountedHoleStartedAtMs = 0;
  let lastSnapshotMatchId = '';
  let lastSnapshotHoleStartedAtMs = 0;
  let knownFinishedPeersKey = '';
  const knownFinishedPeersForHole = new Set<string>();
  let lastKnownHostClientId: string | null = null;
  let lastRoomConnectionStatus: RoomConnectionStatus = 'connected';
  let trackedTurnClientId: string | null = null;
  let trackedTurnHoleIndex = -1;
  let activeTurnStartedAtMs = Date.now();
  let localTurnActivityAtMs = 0;
  let lastCheckedAimYaw = aimYawRad;
  const lastVrActivityHeadPos: Vec3Tuple = [0, 0, 0];
  const lastVrActivityPutterPos: Vec3Tuple = [0, 0, 0];
  let lastSkipEvalTimeMs = 0;

  const cleanupRoomSession = (): void => {
    unsubSync?.();
    unsubSync = null;
    unsubPuttEvents?.();
    unsubPuttEvents = null;
    unsubShotReplay?.();
    unsubShotReplay = null;
    stopActiveReplay(false);
    clearPendingSharedReplay();
    lastRecordedMatchId = '';
    unsubVoice?.();
    unsubVoice = null;
    unsubVoiceSpeaking?.();
    unsubVoiceSpeaking = null;
    unsubVoiceLevel?.();
    unsubVoiceLevel = null;
    spatialVoice?.dispose();
    spatialVoice = null;
    stateSync?.dispose();
    stateSync = null;
    latestRoomSnapshot = null;
    pendingLocalCommit = null;
    localShotWentOob = false;
    committingLocalShot = false;
    lastMobileTouchDriverState = null;
    store.updatePutting({ syncingShot: false });
    pendingTurnNotifyAfterPlayback = false;
    lastMountedMatchId = '';
    lastMountedHoleStartedAtMs = 0;
    lastSnapshotMatchId = '';
    lastSnapshotHoleStartedAtMs = 0;
    lastKnownHostClientId = null;
    lastRoomConnectionStatus = 'connected';
    auditedDesyncKeys.clear();
    puttSim.resetAll();
    if (turnNotifyTimer !== null) {
      window.clearTimeout(turnNotifyTimer);
      turnNotifyTimer = null;
    }
    avatarManager.syncPeers([]);
    remoteBalls.clear();
    store.setActiveRoomMeta(null);
  };

  const attachRoom = async (
    room: LobbyRoomLike,
    isRoomCreator = false
  ): Promise<void> => {
    cleanupRoomSession();

    store.setActiveRoomMeta({
      id: room.room.id,
      name: room.room.name,
      code: room.room.code,
      visibility: room.room.visibility,
      isBroadcaster: room.isBroadcaster,
      isHost: isRoomCreator,
      localClientId: room.clientId,
    });

    stateSync = new RoomStateSync(room);
    spatialVoice = new SpatialVoiceController(
      room,
      store.getState().settings.spatialVoiceMode
    );

    lastRoomConnectionStatus = room.connectionStatus ?? 'connected';
    unsubSync = stateSync.subscribe((snap) => {
      applyMultiplayerSnapshot(snap);
    });

    await stateSync.waitUntilReady();

    // Seed already-present putt events so joining mid-hole never replays old shots,
    // then subscribe to live deterministic putt events for smooth 240 Hz local replay!
    puttSim.seedConsumedEvents(stateSync.getPuttEvents());
    unsubPuttEvents = stateSync.onPuttEvents((events) => {
      if (!stateSync) return;
      const localId = stateSync.getSnapshot().localClientId;
      const fallbackBalls = collectCurrentHoleBallStates();
      for (const evList of Object.values(events)) {
        for (let i = 0; i < evList.length; i++) {
          const ev = evList[i];
          if (ev.holeIndex >= 0 && ev.clientId !== localId) {
            replayRecorder.recordShot({
              id: ev.strokeId,
              holeIndex: ev.holeIndex,
              shooterClientId: ev.clientId,
              hitTimeSec: ev.obstacleTimeSec,
              kind: ev.kind,
              position: ev.position,
              velocity: ev.velocity,
              lastSafePosition: ev.lastSafePosition,
              impactSpeed: ev.impactSpeed,
              sweetSpot: ev.sweetSpot,
              strokeCount: ev.strokeCount,
              fallbackPreShotBalls: fallbackBalls,
            });
          }
        }
      }
      syncReplayAvailability();
      puttSim.ingestPuttEvents(
        events,
        stateSync.getRoomNowMs(),
        getLiveObstacleSec(),
        fixedLoop
      );
    });

    unsubShotReplay = stateSync.onShotReplay((broadcast) => {
      if (!stateSync) return;
      const st = store.getState();
      const inCourseMatch =
        st.mode === 'playing' &&
        (st.match.phase === 'playing' ||
          st.match.phase === 'hole_summary' ||
          st.match.phase === 'course_complete') &&
        activeHoleIndex >= 0 &&
        replayPlayer.getKind() !== 'match';
      const presentingNow = sceneRenderer.isInXr();
      let vrDistToBall = Infinity;
      if (presentingNow) {
        sceneRenderer.camera.getWorldPosition(vrHeadPosScratch);
        vrDistToBall = Math.hypot(
          vrHeadPosScratch.x - localBall.position[0],
          vrHeadPosScratch.z - localBall.position[2]
        );
      }
      const isArmedNow =
        mouseSwing.isArmed() ||
        mouseSwing.isAimingDrag() ||
        touchSwing.isArmed() ||
        motionSwing.isArmed() ||
        st.putting.armed;
      const roomNowMs = stateSync.getRoomNowMs();
      const localClientId = stateSync.getSnapshot().localClientId;
      const eligible = shouldAutoPlayIncomingShotReplay({
        broadcast,
        localClientId,
        currentHoleIndex: activeHoleIndex,
        inCourseMatch,
        nowMs: roomNowMs,
        localNowMs: performance.now(),
        platform: presentingNow ? 'vr' : st.platform,
        isLocalBallMoving: !localBall.atRest,
        isLocalArmed: isArmedNow,
        localBallSunk: localBall.sunk,
        isWatchingReplay: replayPlayer.isActive(),
        lastRemoteReplayEndedMs,
        lastFlatActivityMs,
        lastVrMovementMs,
        vrDistanceToBallM: vrDistToBall,
        lastVrLookedAtBallMs,
      });
      const isRemote = broadcast.requestedByClientId !== localClientId;
      if (eligible) {
        const companionShots = collectCompanionShotsForBroadcast(
          broadcast.shot,
          broadcast.companionShots
        );
        startInGameShotReplay(
          broadcast.shot,
          broadcast.requestedByAlias,
          broadcast.replayId,
          isRemote,
          companionShots
        );
      } else if (
        isRemote &&
        inCourseMatch &&
        broadcast.shot.holeIndex === activeHoleIndex &&
        roomNowMs - broadcast.requestedAtMs <= REPLAY_BROADCAST_MAX_AGE_MS
      ) {
        const focusAlias =
          latestRoomSnapshot?.players[broadcast.shot.shooterClientId]?.alias ??
          broadcast.requestedByAlias;
        pendingSharedReplayEntry = {
          broadcast,
          focusAlias,
          expiresAtMs: performance.now() + 15_000,
        };
        store.updateReplay({
          pendingSharedReplay: {
            replayId: broadcast.replayId,
            requestedByAlias: broadcast.requestedByAlias,
            focusAlias,
          },
        });
        if (presentingNow) {
          vrWristMenu.showNotification(
            `🎬 ${broadcast.requestedByAlias.toUpperCase().slice(0, 14)} REPLAYED A SHOT`,
            '#38bdf8',
            3.4
          );
        }
      }
    });

    const st = store.getState();
    const localAlias = st.authUser?.alias ?? 'Player';

    // Reclaim prior scorecard, resting ball lie & turn-order slot if this user refreshed
    // their browser and rejoined the same room under a new ephemeral clientId!
    const reclaimed = await stateSync.reclaimRejoinedPlayer(
      room.userId,
      localAlias
    );
    if (reclaimed) {
      store.setStatusBanner({
        kind: 'success',
        text: 'Welcome back! Restored your scorecard and ball position.',
      });
    }

    stateSync.publishLocalPlayer({
      alias: localAlias,
      ballColor: st.settings.ballColor,
      ballPattern: st.settings.ballPattern,
      ballSecondaryColor: st.settings.ballSecondaryColor,
      avatarColor:
        normalizeHexColor(st.authUser?.preferred_color) ??
        st.settings.avatarColor,
      avatar: st.authUser?.avatar ?? null,
      handedness: st.settings.handedness,
      platform: st.platform,
      ready: false,
      voiceJoined: false,
      ...(st.spectating ? { spectator: true } : {}),
    });

    // Only publish default Clubhouse ball if the room is still in the Clubhouse
    // (don't clobber an active course match's committed ball when rejoining mid-hole!).
    if (stateSync.getSnapshot().match.phase === 'clubhouse') {
      void commitLocalBallToRoom(localBall.sunk, false);
    } else {
      // Ensure we reconcile onto the live match hole immediately after reclaiming scores
      applyMultiplayerSnapshot(stateSync.getSnapshot());
    }

    let lastVoiceJoined = false;
    unsubVoice = spatialVoice.subscribe((voiceSnap) => {
      store.setVoiceSnapshot(voiceSnap);
      if (voiceSnap.connected !== lastVoiceJoined) {
        lastVoiceJoined = voiceSnap.connected;
        stateSync?.patchLocalPlayer({ voiceJoined: voiceSnap.connected });
      }
    });
    unsubVoiceSpeaking = spatialVoice.onSpeakingChange((localSpeaking, peers) => {
      domUi.updateSpeakingIndicators(room.clientId, localSpeaking, peers);
    });
    unsubVoiceLevel = spatialVoice.onLevel(
      (rms, speaking, effectiveThreshold) => {
        domUi.updateVoiceInputMeter(rms, speaking, effectiveThreshold);
      }
    );
  };

  const syncPuttingDrivers = (puttingActive: boolean): void => {
    const st = store.getState();
    const isMobile = st.platform === 'mobile';
    const isMotion = isMobile && st.settings.mobileSwingMode === 'motion';
    const useFlatDrivers =
      puttingActive &&
      !st.inXr &&
      !st.putting.placingBall &&
      !replayPlayer.isActive();

    mouseSwing.setEnabled(useFlatDrivers && !isMobile);
    touchSwing.setEnabled(
      useFlatDrivers && (isMobile || !st.putting.walkMode),
      isMotion
    );
    lastMobileTouchDriverState = null;
    motionSwing.setEnabled(useFlatDrivers && isMobile && isMotion);

    if (
      puttingActive &&
      !st.inXr &&
      !st.putting.walkMode &&
      !replayPlayer.isActive()
    ) {
      cameraRig.enterPuttingMode(isMotion && !st.putting.placingBall);
    }
  };

  // Bind UI action handlers (used identically by 2D DOM UI and 3D VR Clubhouse Board)
  store.bindHandlers({
    async signIn() {
      // Browser OAuth popups cannot render inside an active WebXR session:
      // cleanly exit VR first and guide the user right to the Sign In button!
      if (sceneRenderer.isInXr()) {
        try {
          const presenting = await sceneRenderer.toggleXrSession();
          store.setXrStatus(true, presenting);
        } catch {
          // ignore if session already ended
        }
        store.setActiveTab('multiplayer');
        store.setMenuCollapsed(false);
        store.setStatusBanner({
          kind: 'info',
          text: 'Exited VR — click "Sign In via Lobby" below to complete sign-in, then re-enter VR!',
        });
        return;
      }

      try {
        store.setAuthUser(store.getState().authUser, true);
        const auth = await lobby.signIn(false);
        if (auth) {
          store.setAuthUser(auth.user, false);
          const nextSettings = store.getState().settings;
          ballVisual.setDesign({
            color: nextSettings.ballColor,
            pattern: nextSettings.ballPattern,
            secondaryColor: nextSettings.ballSecondaryColor,
          });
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
        await attachRoom(room, true);
        await stateSync?.updateConfig({
          hostClientId: room.clientId,
          mode: options.mode,
          scoringMode: options.scoringMode ?? 'strokes',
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
      const wasInMultiMatch =
        store.getState().match.isMultiplayer &&
        store.getState().match.phase !== 'clubhouse';
      if (stateSync?.getSnapshot().isHost) {
        try {
          await stateSync.transferHostBeforeLeaving();
        } catch {
          // Ignore if room transport is already closing
        }
      }
      cleanupRoomSession();
      await lobby.leaveRoom();
      if (wasInMultiMatch) {
        enterClubhouseOverview();
      }
      store.setStatusBanner({ kind: 'info', text: 'Left room.' });
      await store.getHandlers().refreshRooms?.();
    },

    async updateRoomConfig(partial) {
      if (stateSync && !stateSync.getSnapshot().isHost) return;
      await stateSync?.updateConfig(partial);
    },

    async transferHost(targetClientId) {
      if (!stateSync) return;
      const snap = stateSync.getSnapshot();
      if (!snap.isHost) return;
      const activePlayers = Object.values(snap.players).filter(
        (p) => !p.spectator
      );
      if (activePlayers.length === 0) {
        store.setStatusBanner({
          kind: 'info',
          text: 'At least one non-spectating player or AI bot is needed to start a round.',
        });
        return;
      }
      const targetAlias = snap.players[targetClientId]?.alias ?? 'Player';
      const ok = await stateSync.transferHost(targetClientId);
      if (ok) {
        lastKnownHostClientId = targetClientId;
        store.setStatusBanner({
          kind: 'info',
          text: `👑 Made ${targetAlias} the room host.`,
        });
      }
    },

    async selectRoomCourse(courseKeyOrId) {
      if (stateSync && !stateSync.getSnapshot().isHost) return;
      const item = findCatalogCourse(store.getState().courses, courseKeyOrId);
      if (!item) return;
      if (item.source === 'custom') {
        const customCourse = loadSavedCustomCourse(item.id);
        if (!customCourse) return;
        await stateSync?.selectCourse({
          source: 'custom',
          courseId: customCourse.id,
          courseName: customCourse.name,
          courseHash: computeCourseHash(customCourse),
          holeCount: customCourse.holes.length,
          customPayload: customCourse,
        });
        return;
      }
      await stateSync?.selectCourse({
        source: 'builtin',
        courseId: item.id,
        courseName: item.name,
        courseHash: item.id,
        holeCount: item.holeCount,
      });
    },

    async importAndSelectRoomCourse(jsonText) {
      if (stateSync && !stateSync.getSnapshot().isHost) return;
      const parsed = parseCourseJson(jsonText);
      if (!parsed.course) {
        store.setStatusBanner({
          kind: 'error',
          text: parsed.errors[0] ?? 'Invalid .puttputt.json file.',
        });
        return;
      }
      saveCustomCourse(parsed.course);
      store.refreshSavedCourses();
      await store
        .getHandlers()
        .selectRoomCourse?.(makeCourseSelectionKey('custom', parsed.course.id));
      store.setStatusBanner({
        kind: 'success',
        text: `Imported & selected "${parsed.course.name}"!`,
      });
    },

    saveActiveRoomCourse() {
      const payload =
        latestRoomSnapshot?.course?.customPayload ??
        store.getState().activeRoom?.course?.customPayload;
      if (!payload) {
        store.setStatusBanner({
          kind: 'error',
          text: 'No custom course available to save in this room.',
        });
        return;
      }
      const check = validateCourseDefinition(payload);
      if (!check.valid) {
        store.setStatusBanner({
          kind: 'error',
          text: `Unable to save course: ${check.errors[0] ?? 'invalid course data'}.`,
        });
        return;
      }
      saveCustomCourse(payload);
      persistFeaturedThumbnailForCourse(payload);
      store.refreshSavedCourses();
      store.setStatusBanner({
        kind: 'success',
        text: `Saved "${payload.name}" (${payload.holes.length} hole${payload.holes.length === 1 ? '' : 's'}) to your courses!`,
      });
    },

    startSoloCourse(courseKeyOrId) {
      const resolved = resolveCourseWithSource(courseKeyOrId) ?? {
        course: getBuiltinCourseById(BUILTIN_COURSES[0].id)!,
        source: 'builtin' as const,
      };
      const { course, source } = resolved;
      if (course.id === 'clubhouse-island' && source === 'builtin') {
        soloSession = null;
        if (activeHoleIndex !== -1) {
          mountHole(clubhouseCourse, 0, true);
        }
        store.setMode('clubhouse');
        store.updateMatch({ ...DEFAULT_MATCH_HUD });
        if (isWalkModeActive()) {
          store.setMenuCollapsed(true);
          exitWalkPuttingStance();
          cameraRig.enterFreeWalk(true);
        } else {
          store.getHandlers().enterPracticePutting?.();
        }
        return;
      }

      soloCourseSource = source;
      soloCourseKey = makeCourseSelectionKey(source, course.id);
      const stSolo = store.getState();
      if (stSolo.spectating && stSolo.soloBots.length === 0) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Add at least one AI bot to spectate a solo round, or disable Spectate to play.',
        });
        return;
      }
      const { bots: reconciledBots, changed: botsRecolored } =
        reconcileBotBallColors(stSolo.soloBots, [stSolo.settings.ballColor]);
      if (botsRecolored) {
        store.setSoloBots(reconciledBots);
      }
      soloSession = new SoloMatchSession(course, 'solo-player', 5, Date.now(), {
        bots: reconciledBots,
        mode: stSolo.soloMode,
        ballCollisions: stSolo.soloBallCollisions,
        spectator: stSolo.spectating,
      });
      activeMatchStartTimeMs = soloSession.startTimeMs;
      activeBotHoleKey = '';
      botController.clear();
      replayRecorder.startMatch({
        courseId: course.id,
        courseName: course.name,
        courseSource: source,
        courseData: course,
        mode: soloSession.mode,
        scoringMode: 'strokes',
        ballCollisions: soloSession.hasBots() && soloSession.ballCollisions,
      });
      replayRecorder.upsertPlayer(getLocalPlayerReplayProfile());
      for (const bot of soloSession.bots) {
        replayRecorder.upsertPlayer({
          clientId: bot.id,
          alias: bot.alias,
          ballColor: bot.ballColor,
          ballPattern: bot.ballPattern,
          ballSecondaryColor: bot.ballSecondaryColor,
          avatarColor: bot.avatarColor,
        });
      }
      mountHole(course, 0, false, { courseSource: source });
      syncReplayAvailability();
      store.setMode('playing');
      refreshSoloMatchHud();
      if (isWalkModeActive()) {
        store.setMenuCollapsed(true);
        exitWalkPuttingStance();
        cameraRig.enterFreeWalk(true);
      } else {
        store.getHandlers().enterPracticePutting?.();
      }
    },

    async startRoomMatch() {
      if (!stateSync) {
        store.getHandlers().startSoloCourse?.(store.getState().selectedSoloCourseId);
        return;
      }
      const snap = stateSync.getSnapshot();
      if (!snap.isHost) return;
      const activePlayers = Object.values(snap.players).filter(
        (p) => !p.spectator
      );
      if (activePlayers.length === 0) {
        store.setStatusBanner({
          kind: 'info',
          text: 'At least one non-spectating player or AI bot is needed to start a round.',
        });
        return;
      }
      const selectedId = snap.course?.courseId ?? BUILTIN_COURSES[0].id;
      const course =
        snap.course?.customPayload ??
        getBuiltinCourseById(selectedId) ??
        getBuiltinCourseById(BUILTIN_COURSES[0].id)!;
      if (!snap.course) {
        await stateSync.selectCourse({
          source: 'builtin',
          courseId: course.id,
          courseName: course.name,
          courseHash: course.id,
          holeCount: course.holes.length,
        });
      }
      await stateSync.setMatchPhase('playing', 0, {
        resetScores: true,
        teePosition: course.holes[0].tee.position,
      });
      if (isWalkModeActive()) {
        cameraRig.enterFreeWalk(true);
      }
    },

    async addBot(skill) {
      if (stateSync) {
        const added = await stateSync.addBot(skill, activeHole.tee.position);
        if (added) {
          store.setStatusBanner({
            kind: 'success',
            text: `Added ${added.alias} to the room.`,
          });
        }
        return;
      }
      const st = store.getState();
      if (st.soloBots.length + 1 >= MAX_PLAYERS_WITH_BOTS) return;
      const created = createBotPlayerSpec(skill, st.soloBots, [
        st.settings.ballColor,
      ]);
      const nextBots = assignBotAliases([...st.soloBots, created]);
      const assigned = nextBots.find((b) => b.id === created.id) ?? created;
      store.setSoloBots(nextBots);
      if (soloSession) {
        soloSession.addBotMidMatch(assigned, activeHole.tee.position);
        replayRecorder.upsertPlayer({
          clientId: assigned.id,
          alias: assigned.alias,
          ballColor: assigned.ballColor,
          ballPattern: assigned.ballPattern,
          ballSecondaryColor: assigned.ballSecondaryColor,
          avatarColor: assigned.avatarColor,
        });
        puttSim.setMatchConfig(
          soloSession.mode,
          soloSession.hasBots() && soloSession.ballCollisions,
          soloSession.playerId
        );
        refreshSoloMatchHud();
      }
      store.setStatusBanner({
        kind: 'success',
        text: `Added ${assigned.alias}.`,
      });
    },

    async removeBot(botId) {
      if (stateSync) {
        const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
        const holePar = activeCourse.holes[activeHoleIndex]?.par ?? 3;
        const ok = await stateSync.removeBot(botId, {
          cupPosition: cupPos,
          teePosition: activeHole.tee.position,
          par: holePar,
        });
        if (ok) {
          physics.removeBall(botId);
        }
        return;
      }
      const st = store.getState();
      const nextBots = assignBotAliases(
        st.soloBots.filter((b) => b.id !== botId)
      );
      store.setSoloBots(nextBots);
      physics.removeBall(botId);
      if (soloSession) {
        const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
        soloSession.removeBotMidMatch(botId, cupPos, activeHole.tee.position);
        if (soloSession.localSpectating && !soloSession.hasBots()) {
          store.getHandlers().setSpectating?.(false);
          return;
        }
        refreshSoloMatchHud();
      }
    },

    updateSoloRules(partial) {
      store.updateSoloRules(partial);
      if (soloSession) {
        if (partial.mode !== undefined) {
          soloSession.mode = partial.mode;
          soloSession.activeTurnClientId =
            partial.mode === 'turn_based'
              ? (soloSession.activeTurnClientId ??
                  (soloSession.localSpectating
                    ? (soloSession.bots[0]?.id ?? null)
                    : soloSession.playerId))
              : null;
        }
        if (partial.ballCollisions !== undefined) {
          soloSession.ballCollisions = partial.ballCollisions;
        }
        puttSim.setMatchConfig(
          soloSession.mode,
          soloSession.hasBots() && soloSession.ballCollisions,
          soloSession.playerId
        );
        refreshSoloMatchHud();
      }
    },

    setSpectating(spectating) {
      const prev = store.getState().spectating;
      if (prev === spectating) return;
      if (
        spectating &&
        soloSession &&
        soloSession.phase === 'playing' &&
        !soloSession.hasBots()
      ) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Add at least one AI bot before switching to Spectator mode in a solo round.',
        });
        return;
      }
      store.setSpectating(spectating);
      if (stateSync) {
        stateSync.patchLocalPlayer({ spectator: spectating });
      }
      if (spectating) {
        mouseSwing.cancelActiveInteraction();
        touchSwing.notifyBallStruck();
        motionSwing.notifyBallStruck();
        if (store.getState().putting.walkPutting) {
          exitWalkPuttingStance();
        }
        store.updatePutting({
          placingBall: false,
          armed: false,
          rotating: false,
        });
        localBall.inPlay = false;
        ballVisual.group.visible = false;
        if (soloSession) {
          const cupPos =
            activeHole.cups[0]?.position ?? activeHole.tee.position;
          soloSession.setLocalSpectating(
            true,
            cupPos,
            activeHole.tee.position
          );
          refreshSoloMatchHud();
        }
        store.setStatusBanner({
          kind: 'info',
          text: '👀 Spectator mode enabled — watching active players (no ball on course).',
        });
      } else {
        if (soloSession) {
          const cupPos =
            activeHole.cups[0]?.position ?? activeHole.tee.position;
          soloSession.setLocalSpectating(
            false,
            cupPos,
            activeHole.tee.position
          );
          if (
            soloSession.phase === 'playing' &&
            localBall.strokes === 0 &&
            !localBall.sunk
          ) {
            physics.setBallRestingState(
              LOCAL_BALL_ID,
              [
                activeHole.tee.position[0],
                activeHole.tee.position[1] + BALL_RADIUS + 0.001,
                activeHole.tee.position[2],
              ],
              false,
              0
            );
            alignAimToTee();
          }
          refreshSoloMatchHud();
        } else if (
          activeHoleIndex >= 0 &&
          localBall.strokes === 0 &&
          !localBall.sunk
        ) {
          physics.setBallRestingState(
            LOCAL_BALL_ID,
            [
              activeHole.tee.position[0],
              activeHole.tee.position[1] + BALL_RADIUS + 0.001,
              activeHole.tee.position[2],
            ],
            false,
            0
          );
          alignAimToTee();
        }
        localBall.inPlay = !localBall.sunk;
        ballVisual.group.visible = !localBall.sunk;
        store.updatePutting({
          ballAtRest: localBall.atRest,
          sunk: localBall.sunk,
          strokes: localBall.strokes,
          canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          resetIsFree: physics.isNextResetFree(LOCAL_BALL_ID),
        });
        syncPuttingDrivers(store.getState().putting.active);
        store.setStatusBanner({
          kind: 'info',
          text: '⛳ Switched back to Playing — your ball is on the course.',
        });
      }
    },

    replayLastShot() {
      if (activeHoleIndex < 0) return;
      const localId = getLocalPlayerReplayId();
      const shot =
        replayRecorder.getLastShotByPlayer(localId, activeHoleIndex) ??
        replayRecorder.getLastShotOnHole(activeHoleIndex);
      if (!shot) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Take a shot first to replay it.',
        });
        return;
      }
      const profile = getLocalPlayerReplayProfile();
      const collisionsEnabled = Boolean(
        latestRoomSnapshot?.config.ballCollisions ??
          (soloSession && soloSession.hasBots() && soloSession.ballCollisions)
      );
      const companionShots = collisionsEnabled
        ? replayRecorder.getCompanionShotsForReplay(shot)
        : undefined;
      if (stateSync) {
        const replayId = `${stateSync.getSnapshot().localClientId}-${shot.id}-${Math.round(stateSync.getRoomNowMs())}`;
        swallowExpectedLobbyWriteError(
          stateSync.broadcastShotReplay(
            shot,
            profile.alias,
            replayId,
            companionShots
          ),
          'broadcastShotReplay'
        );
        startInGameShotReplay(
          shot,
          profile.alias,
          replayId,
          false,
          companionShots
        );
      } else {
        startInGameShotReplay(
          shot,
          profile.alias,
          `local-${shot.id}`,
          false,
          companionShots
        );
      }
    },

    watchPendingSharedReplay() {
      const entry = pendingSharedReplayEntry;
      clearPendingSharedReplay();
      if (!entry) return;
      if (entry.broadcast.shot.holeIndex !== activeHoleIndex) return;
      const companionShots = collectCompanionShotsForBroadcast(
        entry.broadcast.shot,
        entry.broadcast.companionShots
      );
      startInGameShotReplay(
        entry.broadcast.shot,
        entry.broadcast.requestedByAlias,
        entry.broadcast.replayId,
        true,
        companionShots
      );
    },

    dismissPendingSharedReplay() {
      clearPendingSharedReplay();
    },

    skipReplay() {
      if (replayPlayer.getKind() === 'shot') {
        stopActiveReplay(false);
      }
    },

    toggleReplayPause() {
      if (!replayPlayer.isActive()) return;
      const nextPaused = !replayPlayer.getStatus().paused;
      replayPlayer.setPaused(nextPaused);
      syncReplayHudStatus(true);
    },

    toggleReplayViewMode() {
      if (!replayPlayer.isActive()) return;
      if (cameraRig.getMode() === 'free_walk') {
        cameraRig.exitFreeWalk();
        if (replayPlayer.getKind() === 'match') {
          store.updatePutting({ walkMode: false });
        }
      }
      replayPlayer.toggleViewMode();
      cameraRig.resetSpectateOrbit();
      syncReplayHudStatus(true);
    },

    toggleReplayWalkMode() {
      if (!replayPlayer.isActive() || sceneRenderer.isInXr()) return;
      const isWalking = replayPlayer.getStatus().viewMode === 'walk';
      if (isWalking) {
        cameraRig.exitFreeWalk();
        if (replayPlayer.getKind() === 'match') {
          store.updatePutting({ walkMode: false });
        }
        replayPlayer.setViewMode('follow');
        cameraRig.resetSpectateOrbit();
      } else {
        replayPlayer.setViewMode('walk');
        cameraRig.setSpectateActive(false);
        cameraRig.enterFreeWalk(true);
      }
      syncReplayHudStatus(true);
    },

    cycleReplaySpeed() {
      if (!replayPlayer.isActive()) return;
      replayPlayer.cyclePlaybackSpeed();
      syncReplayHudStatus(true);
    },

    setReplaySpeed(speed) {
      if (!replayPlayer.isActive()) return;
      replayPlayer.setPlaybackSpeed(speed);
      syncReplayHudStatus(true);
    },

    stepReplayHole(delta) {
      if (replayPlayer.getKind() !== 'match' || !loadedMatchReplayCourse) return;
      if (!replayPlayer.stepHole(delta)) return;
      const hIdx = replayPlayer.getRequiredHoleIndex();
      mountHole(loadedMatchReplayCourse, hIdx, false);
      replayPlayer.bindHole(makeReplayHoleBinding(hIdx));
      if (replayPlayer.getStatus().viewMode === 'walk') {
        cameraRig.enterFreeWalk(false);
      } else {
        cameraRig.resetSpectateOrbit();
      }
      syncReplayHudStatus(true);
    },

    stepReplayShot(delta) {
      if (replayPlayer.getKind() !== 'match' || !loadedMatchReplayCourse) return;
      const res = replayPlayer.stepShot(delta);
      if (res.needsRebind) {
        const hIdx = replayPlayer.getRequiredHoleIndex();
        mountHole(loadedMatchReplayCourse, hIdx, false);
        replayPlayer.bindHole(makeReplayHoleBinding(hIdx), res.startAtHoleShotIndex);
        if (replayPlayer.getStatus().viewMode === 'walk') {
          cameraRig.enterFreeWalk(false);
        } else {
          cameraRig.resetSpectateOrbit();
        }
      }
      syncReplayHudStatus(true);
    },

    jumpReplayHole(holeIndex) {
      if (replayPlayer.getKind() !== 'match' || !loadedMatchReplayCourse) return;
      if (!replayPlayer.jumpToHole(holeIndex)) return;
      mountHole(loadedMatchReplayCourse, holeIndex, false);
      replayPlayer.bindHole(makeReplayHoleBinding(holeIndex));
      if (replayPlayer.getStatus().viewMode === 'walk') {
        cameraRig.enterFreeWalk(false);
      } else {
        cameraRig.resetSpectateOrbit();
      }
      syncReplayHudStatus(true);
    },

    restartMatchReplay() {
      if (!loadedMatchReplay) return;
      startSavedMatchReplay(loadedMatchReplay);
    },

    exitMatchReplay() {
      stopActiveReplay(true);
    },

    saveMatchReplay() {
      const replay = replayRecorder.buildReplayFile();
      if (!replay) {
        store.setStatusBanner({
          kind: 'error',
          text: 'No recorded shots available to save yet.',
        });
        return;
      }
      const json = serializeReplayFile(replay);
      const slug = replay.courseName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'course';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}-replay-${stamp}.puttputt-replay.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      store.setStatusBanner({
        kind: 'success',
        text: `Saved replay (${replay.shots.length} shot${replay.shots.length === 1 ? '' : 's'})!`,
      });
    },

    importReplayJson(jsonText) {
      const parsed = parseReplayFile(jsonText);
      if (!parsed.ok) {
        store.setStatusBanner({ kind: 'error', text: parsed.error });
        return;
      }
      startSavedMatchReplay(parsed.replay);
    },

    toggleScorecard() {
      store.toggleScorecardOpen();
    },

    async advanceNextHole() {
      if (soloSession) {
        const hasNext = soloSession.advanceToNextHole();
        if (hasNext) {
          store.setStatusBanner(null);
          mountHole(soloSession.course, soloSession.holeIndex, false, {
            courseSource: soloCourseSource,
          });
          refreshSoloMatchHud();
          if (isWalkModeActive()) {
            exitWalkPuttingStance();
            cameraRig.enterFreeWalk(false);
          } else {
            store.updatePutting({ active: true });
            syncPuttingDrivers(true);
          }
        } else {
          refreshSoloMatchHud();
        }
        return;
      }
      if (stateSync) {
        const snap = stateSync.getSnapshot();
        const canAdvance =
          snap.isHost || Object.keys(snap.players).length <= 1;
        if (!canAdvance) return;
        const course = resolveCourseForRoom(snap);
        const nextIdx = snap.match.holeIndex + 1;
        if (nextIdx >= course.holes.length) {
          await stateSync.setMatchPhase('course_complete', snap.match.holeIndex);
        } else {
          await stateSync.setMatchPhase('playing', nextIdx, {
            teePosition: course.holes[nextIdx].tee.position,
          });
        }
      }
    },

    async jumpToHole(targetIndex: number) {
      if (soloSession) {
        if (soloSession.jumpToHole(targetIndex)) {
          mountHole(soloSession.course, soloSession.holeIndex, false, {
            courseSource: soloCourseSource,
          });
          refreshSoloMatchHud();
          if (isWalkModeActive()) {
            exitWalkPuttingStance();
            cameraRig.enterFreeWalk(false);
          } else {
            store.updatePutting({ active: true });
            syncPuttingDrivers(true);
          }
        }
        return;
      }
      if (stateSync) {
        const snap = stateSync.getSnapshot();
        const canJump =
          snap.isHost || Object.keys(snap.players).length <= 1;
        if (!canJump) return;
        const course = resolveCourseForRoom(snap);
        const clamped = Math.max(
          0,
          Math.min(course.holes.length - 1, Math.floor(targetIndex))
        );
        await stateSync.setMatchPhase('playing', clamped, {
          teePosition: course.holes[clamped].tee.position,
        });
      }
    },

    async skipCurrentTurn() {
      if (!stateSync) return;
      if (!stateSync.getSnapshot().isHost) return;
      const stSkip = store.getState().match;
      if (!stSkip.canSkipTurn) {
        store.setStatusBanner({
          kind: 'info',
          text:
            stSkip.skipTurnWaitSec > 0
              ? `Player is active — skip unlocks in ${stSkip.skipTurnWaitSec}s of inactivity.`
              : 'Cannot skip while player is actively taking a shot.',
        });
        return;
      }
      const snap = stateSync.getSnapshot();
      const course = resolveCourseForRoom(snap);
      const holeDef = course.holes[snap.match.holeIndex];
      if (!holeDef) return;
      const order =
        snap.match.turnOrder.length > 0
          ? snap.match.turnOrder
          : Object.keys(snap.players).sort();
      const next = pickSkipTurnPlayer(
        order,
        snap.match.activeTurnClientId,
        snap.match.holeIndex,
        holeDef.par,
        snap.config.maxStrokesOverPar,
        snap.scores,
        snap.committedBalls
      );
      try {
        await stateSync.setActiveTurn(next);
      } catch (err) {
        if (!isExpectedLobbyWriteError(err)) {
          console.warn('[PuttPutt] Skip turn failed:', err);
        }
      }
    },

    async playAgain() {
      if (soloSession) {
        store.getHandlers().startSoloCourse?.(soloCourseKey);
        return;
      }
      await store.getHandlers().startRoomMatch?.();
    },

    enterPracticePutting() {
      cameraRig.exitWalkPutting();
      mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
      store.setMenuCollapsed(true);
      store.updatePutting({
        active: true,
        walkMode: false,
        walkPutting: false,
        walkNearBall: false,
      });
      snapShotViewerToBall();
      syncPuttingDrivers(true);
    },

    resetBallToTee() {
      physics.resetBall(LOCAL_BALL_ID, activeHole.tee.position, true);
      ballVisual.clearTrail();
      alignAimToTee();
      snapShotViewerToBall();
      store.updatePutting({
        strokes: 0,
        ballAtRest: true,
        canResetBall: false,
        resetIsFree: false,
        sunk: false,
        sunkCupLabel: null,
        armed: false,
        placingBall: false,
      });
      syncPuttingDrivers(store.getState().putting.active);
      emitLocalPuttEvent('reset', 0.25, 1);
      void commitLocalBallToRoom(false, false);
    },

    resetBallToLastSafe() {
      const m = store.getState().match;
      if (m.phase === 'clubhouse') {
        store.getHandlers().resetBallToTee?.();
        return;
      }
      if (localBall.sunk) return;
      if (m.mode === 'turn_based' && !m.isLocalTurn) return;
      if (puttSim.isUnifiedSimCollisionsActive()) {
        puttSim.saveUnifiedPreStrikeCheckpoint(getLiveObstacleSec());
      }
      physics.resetBallToLastSafe(LOCAL_BALL_ID);
    },

    togglePlaceBallMode() {
      const st = store.getState();
      const next = !st.putting.placingBall;
      store.updatePutting({ placingBall: next, armed: false });
      syncPuttingDrivers(st.putting.active);
      if (next) {
        if (st.mode === 'designer') {
          const cx = (activeHole.bounds.min.x + activeHole.bounds.max.x) * 0.5;
          const cz = (activeHole.bounds.min.z + activeHole.bounds.max.z) * 0.5;
          cameraRig.focusOrbitOn([cx, 0.25, cz], 11.5);
        } else {
          cameraRig.applyPreset('practice_green');
        }
      } else {
        cameraRig.enterPuttingMode(
          st.platform === 'mobile' && st.settings.mobileSwingMode === 'motion'
        );
      }
    },

    nudgeAimYaw(deltaRad) {
      aimYawRad += deltaRad;
      store.recordTutorialSignal('aim');
    },

    toggleAerialPreview() {
      cameraRig.toggleAerialPreview();
      store.recordTutorialSignal('overview');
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

    magicGoToBall() {
      alignAimToCoarseCup();
      snapShotViewerToBall();
    },

    beginTouchPadSwing(touch, padEl) {
      // Never trigger a store re-render on touchstart — replacing innerHTML destroys
      // the touch target and aborts mobile browsers' active touchmove/touchend stream!
      mouseSwing.cancelActiveInteraction();
      touchSwing.beginPadTouch(touch, padEl);
    },

    beginMousePutt(e) {
      mouseSwing.beginSwingFromButton(e);
    },

    cycleSpectateTarget(delta) {
      const m = store.getState().match;
      const list = m.unfinishedPlayers;
      if (list.length === 0) return;
      const idx = Math.max(
        0,
        list.findIndex((u) => u.clientId === m.spectateTargetClientId)
      );
      const next = list[(idx + delta + list.length) % list.length];
      cameraRig.resetSpectateOrbit();
      if (cameraRig.getMode() === 'free_walk') {
        cameraRig.exitFreeWalk();
      }
      store.updatePutting({ active: true });
      store.updateMatch({
        spectateTargetClientId: next.clientId,
        spectateTargetAlias: next.alias,
      });
    },

    toggleSpectateView() {
      const cur = store.getState().match.spectateView;
      cameraRig.resetSpectateOrbit();
      if (cameraRig.getMode() === 'free_walk') {
        cameraRig.exitFreeWalk();
      }
      store.updatePutting({ active: true });
      store.updateMatch({
        spectateView: cur === 'follow' ? 'overview' : 'follow',
      });
    },

    enterCourseDesigner(courseId) {
      soloSession = null;
      let explicitLoad = false;
      if (courseId) {
        const loaded = resolveCourseById(courseId);
        if (loaded) {
          designerEngine.loadCourse(loaded, 0);
          explicitLoad = true;
        }
      } else if (latestRoomSnapshot?.designer?.active) {
        designerEngine.applyRemoteCourse(
          latestRoomSnapshot.designer.course,
          latestRoomSnapshot.designer.activeHoleIndex,
          latestRoomSnapshot.designer.revision,
          latestRoomSnapshot.designer.lastEditorAlias
        );
      } else if (stateSync && latestRoomSnapshot?.course) {
        // When starting multiplayer designer with no active room draft yet,
        // load the room's currently selected course so players edit what they picked!
        const roomCourse =
          latestRoomSnapshot.course.customPayload ??
          resolveCourseById(
            makeCourseSelectionKey(
              latestRoomSnapshot.course.source,
              latestRoomSnapshot.course.courseId
            )
          );
        if (roomCourse) {
          designerEngine.loadCourse(roomCourse, 0);
          explicitLoad = true;
        }
      }
      designerEngine.setPlaytesting(false);
      designerEngine.setCollaborativeState(
        Boolean(stateSync),
        explicitLoad
          ? store.getState().authUser?.alias ?? null
          : latestRoomSnapshot?.designer?.lastEditorAlias ??
              store.getState().authUser?.alias ??
              null
      );
      store.setMode('designer');
      store.setMenuCollapsed(true);
      store.updateDesigner({ flyMode: false, hoveredLabel: null });
      cameraRig.exitWalkPutting();
      mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
      store.updatePutting({
        active: false,
        placingBall: false,
        walkMode: false,
        walkPutting: false,
        walkNearBall: false,
      });
      store.updateMatch({ ...DEFAULT_MATCH_HUD });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      lastDesignerHoleIndex = designerEngine.getSnapshot().activeHoleIndex;
      lastDesignerAiHoleId = designerEngine.getActiveHole().id;
      resetDesignerAiState(false);
      syncDesignerHoleView(true, true);

      if (stateSync && (!latestRoomSnapshot?.designer?.active || explicitLoad)) {
        publishDesignerDraftSoon(true);
      }
    },

    designerNewCourse() {
      const fresh = createNewCustomCourse(
        'Untitled Course',
        store.getState().authUser?.alias ?? 'Creator'
      );
      designerEngine.loadCourse(fresh, 0);
      lastDesignerAiHoleId = designerEngine.getActiveHole().id;
      resetDesignerAiState(false);
      if (store.getState().mode === 'designer') {
        lastDesignerHoleIndex = 0;
        syncDesignerHoleView(true, true);
        if (stateSync) publishDesignerDraftSoon(true);
      } else {
        // Temporarily mark as explicit load when entering designer from lobby/menu
        soloSession = null;
        designerEngine.setPlaytesting(false);
        designerEngine.setCollaborativeState(
          Boolean(stateSync),
          store.getState().authUser?.alias ?? null
        );
        store.setMode('designer');
        store.setMenuCollapsed(true);
        store.updateDesigner({ flyMode: false, hoveredLabel: null });
        cameraRig.exitWalkPutting();
        mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
        store.updatePutting({
          active: false,
          placingBall: false,
          walkMode: false,
          walkPutting: false,
          walkNearBall: false,
        });
        store.updateMatch({ ...DEFAULT_MATCH_HUD });
        syncPuttingDrivers(false);
        cameraRig.setDesignerOrbitMode(true);
        lastDesignerHoleIndex = 0;
        syncDesignerHoleView(true, true);
        if (stateSync) publishDesignerDraftSoon(true);
      }
    },

    designerOpenSaved(courseId) {
      store.getHandlers().enterCourseDesigner?.(courseId);
    },

    designerDeleteSaved(courseId) {
      deleteSavedCustomCourse(courseId);
      store.refreshSavedCourses();
      store.setStatusBanner({ kind: 'info', text: 'Deleted saved custom course.' });
    },

    designerSaveCourse() {
      const course = designerEngine.getCourse();
      saveCustomCourse(course);
      persistFeaturedThumbnailForCourse(course);
      store.refreshSavedCourses();
      store.setStatusBanner({
        kind: 'success',
        text: `Saved "${course.name}" (${course.holes.length} hole${course.holes.length === 1 ? '' : 's'}) to your course library.`,
      });
    },

    designerExportJson() {
      const course = designerEngine.getCourse();
      const json = serializeCourseJson(course);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const slug = course.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'course';
      a.download = `${slug}.puttputt.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      store.setStatusBanner({
        kind: 'success',
        text: `Exported "${a.download}".`,
      });
    },

    designerImportJson(jsonText) {
      const parsed = parseCourseJson(jsonText);
      if (!parsed.course) {
        store.setStatusBanner({
          kind: 'error',
          text: parsed.errors[0] ?? 'Invalid .puttputt.json file.',
        });
        return;
      }
      saveCustomCourse(parsed.course);
      store.refreshSavedCourses();
      store
        .getHandlers()
        .enterCourseDesigner?.(
          makeCourseSelectionKey('custom', parsed.course.id)
        );
      store.setStatusBanner({
        kind: 'success',
        text: `Imported "${parsed.course.name}"!`,
      });
    },

    designerJoinCollab() {
      store.getHandlers().enterCourseDesigner?.();
    },

    designerUndo() {
      const res = designerEngine.undoWithResult();
      if (res.conflict && res.message) {
        store.setStatusBanner({ kind: 'error', text: res.message });
      }
    },

    designerRedo() {
      const res = designerEngine.redoWithResult();
      if (res.conflict && res.message) {
        store.setStatusBanner({ kind: 'error', text: res.message });
      }
    },

    designerRefreshGeometry() {
      if (store.getState().mode !== 'designer') return;
      const beforeFp = computeCompiledHoleFingerprint(activeHole);
      designerCompileCache.clear();
      lastDesignerGeometryKey = '';
      syncDesignerHoleView(true, false, true);
      const afterFp = computeCompiledHoleFingerprint(activeHole);
      const diff = diffCompiledHoleFingerprints(beforeFp, afterFp);
      if (diff) {
        const snap = designerEngine.getSnapshot();
        const hole = designerEngine.getActiveHole();
        const payload = {
          courseId: snap.course.id,
          courseName: snap.course.name,
          holeIndex: snap.activeHoleIndex,
          holeId: hole.id,
          holeName: hole.name,
          revision: snap.revision,
          diff,
          mostRecentChange: designerEngine.getLastChange(),
          recentChanges: designerEngine.getRecentChanges(),
          hole,
          environment: snap.course.environment,
        };
        console.warn(
          `[PuttPutt][DesignerCacheMismatch] Pre-refresh cached geometry differed from full uncached rebuild (${diff.mismatchedFields.join(', ')}). Repro payload:`,
          JSON.stringify(payload)
        );
        store.setStatusBanner({
          kind: 'error',
          text: `Refreshed geometry — cache mismatch (${diff.mismatchedFields.join(', ')}) logged to console.`,
        });
      } else {
        store.setStatusBanner({
          kind: 'info',
          text: 'Hole geometry refreshed (cache matched full rebuild).',
        });
      }
    },

    designerSetTool(tool) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setTool(tool);
    },

    designerSetPiecePreset(preset) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setPiecePreset(preset);
    },

    designerSetPolygonPreset(preset) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setPolygonPreset(preset);
    },

    designerSetPolygonDrawOptions(opts) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setPolygonDrawOptions(opts);
    },

    designerToggleEdgeCurve() {
      designerEngine.toggleSelectedEdgeCurve();
    },

    designerRoundCorner() {
      designerEngine.roundSelectedCorner();
    },

    designerTogglePolygonLineMode() {
      const cur = designerEngine.getSnapshot().polygonLineMode;
      designerEngine.setPolygonLineMode(!cur);
    },

    designerClearPolygonLines() {
      designerEngine.clearSelectedPolygonConstraintLines();
    },

    designerToggleObjectsPanel(open) {
      const next =
        open !== undefined ? open : !store.getState().designer.objectsPanelOpen;
      if (!next && designerListHoverActive) {
        designerListHoverActive = false;
        setDesignerHoverState(null, null, null);
      }
      store.updateDesigner({ objectsPanelOpen: next });
    },

    designerSetObjectsFilter(filter) {
      if (designerListHoverActive) {
        designerListHoverActive = false;
        setDesignerHoverState(null, null, null);
      }
      store.updateDesigner({ objectsFilter: filter });
    },

    designerHoverObjectItem(selection) {
      if (!selection || store.getState().mode !== 'designer') {
        designerListHoverActive = false;
        setDesignerHoverState(null, null, null);
        return;
      }
      designerListHoverActive = true;
      const hole = designerEngine.getActiveHole();
      setDesignerHoverState(
        hole,
        selection,
        `${describeHoleSelection(hole, selection)} — Click to select`
      );
    },

    designerSelectObjectItem(selection) {
      designerListHoverActive = false;
      setDesignerHoverState(null, null, null);
      if (designerEngine.getSnapshot().tool !== 'select') {
        designerEngine.setTool('select');
      }
      store.updateDesigner({ holeSelected: false });
      designerEngine.setSelection(selection, false);
    },

    designerSetBumperKind(kind) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setBumperKind(kind);
    },

    designerSetObstacleKind(kind) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setObstacleKind(kind);
    },

    designerSetPropKind(kind) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setPropKind(kind);
    },

    designerSetSolidOptions(opts) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setSolidOptions(opts);
    },

    designerGroupSelection() {
      const gid = designerEngine.groupSelection();
      if (gid) {
        store.setStatusBanner({
          kind: 'success',
          text: 'Grouped selected objects! Drag, rotate, or scale them together (Ctrl+Shift+G to ungroup).',
        });
      } else {
        store.setStatusBanner({
          kind: 'info',
          text: 'Shift+Click at least 2 objects or groups first to create a group.',
        });
      }
    },

    designerUngroupSelected() {
      if (designerEngine.ungroupSelected()) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Ungrouped objects (press Ctrl+Z to undo).',
        });
      }
    },

    designerEnterGroup() {
      if (designerEngine.enterSelectedGroup()) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Editing inside group — click objects directly or click Exit Group when done.',
        });
      }
    },

    designerExitGroup() {
      designerEngine.exitEditGroup();
    },

    designerToggleLock() {
      if (designerEngine.toggleSelectedLocked()) {
        const snap = designerEngine.getSnapshot();
        const locked = isSelectionLocked(
          designerEngine.getActiveHole(),
          snap.selection
        );
        store.setStatusBanner({
          kind: 'info',
          text: locked
            ? 'Object locked — normal clicks will ignore it (Ctrl+Click or Objects list to select).'
            : 'Object unlocked.',
        });
      }
    },

    designerConvertToShape() {
      if (designerEngine.convertSelectedToShape()) {
        store.setStatusBanner({
          kind: 'success',
          text: 'Converted to editable shape — drag vertices, Ctrl+Click to add points, or Alt+Click to remove.',
        });
      }
    },

    designerCopySelection() {
      const copied = designerEngine.copySelectionToClipboard();
      if (!copied) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Select an object or group first to copy.',
        });
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(copied.text).catch(() => {});
      }
      store.setStatusBanner({
        kind: 'success',
        text: `Copied ${copied.count} item(s) — press Ctrl+V to paste in this hole or another course.`,
      });
    },

    designerCopyHole() {
      const copied = designerEngine.copyActiveHoleToClipboard();
      if (!copied) return;
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(copied.text).catch(() => {});
      }
      store.setStatusBanner({
        kind: 'success',
        text: `Copied "${copied.holeName}" — click Paste (or Ctrl+V) in this or any other course to insert after the current hole.`,
      });
    },

    designerPaste() {
      const res = designerEngine.pasteFromClipboard();
      if (!res) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Clipboard is empty — copy an object, group, or hole first.',
        });
        return;
      }
      if (res.kind === 'hole') {
        store.setStatusBanner({
          kind: 'success',
          text: `Pasted hole as Hole ${(res.holeIndex ?? 0) + 1} (press Ctrl+Z to undo).`,
        });
      } else {
        store.setStatusBanner({
          kind: 'success',
          text: `Pasted ${res.count} object(s) (press Ctrl+Z to undo).`,
        });
      }
    },

    designerAddMotionPath() {
      if (designerEngine.addMotionPathToSelected()) {
        store.setStatusBanner({
          kind: 'success',
          text: 'Added motion path! Drag Node #2 in 3D or edit its pose, duration, delay & easing in the Inspector.',
        });
      }
    },

    designerRemoveMotionPath() {
      if (designerEngine.removeMotionPathFromSelected()) {
        store.setStatusBanner({
          kind: 'info',
          text: 'Removed motion path (press Ctrl+Z to undo).',
        });
      }
    },

    designerUpdateMotionSettings(ownerId, patch) {
      designerEngine.updateMotionPathSettings(ownerId, patch);
    },

    designerAddMotionKeyframe(ownerId, afterIndex) {
      designerEngine.addMotionKeyframe(ownerId, afterIndex);
    },

    designerRemoveMotionKeyframe(ownerId, index) {
      designerEngine.removeMotionKeyframe(ownerId, index);
    },

    designerSelectMotionKeyframe(ownerId, index) {
      designerEngine.selectMotionKeyframe(ownerId, index);
    },

    designerSelectMotionOwner(ownerId) {
      const hole = designerEngine.getActiveHole();
      const baseSel = getEntitySelectionById(hole, ownerId);
      designerEngine.setSelection(baseSel, false);
    },

    designerToggleMotionPreview() {
      const cur = designerEngine.getSnapshot().motionPreviewPlaying;
      designerEngine.setMotionPreviewPlaying(!cur);
      if (activeHole.movingObstacles.hasObstacles()) {
        activeHole.movingObstacles.setPreviewOverrides(
          designerEngine.getMotionPreviewOverrides()
        );
        activeHole.movingObstacles.update(designerVisualObstacleSec);
        if (designerGizmos.group.visible) {
          designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
        }
      }
    },

    designerSetSplineProfile(profile, entryHole, walkwayHub, lavaRiver) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setSplineProfile(profile, entryHole, walkwayHub, lavaRiver);
    },

    designerSetSculptBrush(deltaY, radius, affectGreen, affectIsland) {
      designerEngine.setSculptBrush(deltaY, radius, affectGreen, affectIsland);
      designerEngine.setTool('sculpt');
    },

    designerSetSnap(gridSnap, socketSnap) {
      designerEngine.setSnapOptions(gridSnap, socketSnap);
    },

    designerSelectHole(holeIndex) {
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      designerEngine.setActiveHoleIndex(holeIndex);
      designerEngine.setSelection(null);
      store.updateDesigner({ holeSelected: true });
      if (stateSync) {
        publishDesignerDraftSoon(true);
      }
    },

    designerAddHole() {
      designerEngine.addHole();
      store.updateDesigner({ holeSelected: true });
    },

    designerDuplicateHole() {
      designerEngine.duplicateActiveHole();
      store.updateDesigner({ holeSelected: true });
    },

    designerDeleteHole() {
      designerEngine.deleteActiveHole();
      store.updateDesigner({ holeSelected: true });
    },

    designerMoveHole(delta) {
      designerEngine.moveActiveHole(delta);
      store.updateDesigner({ holeSelected: true });
    },

    designerUpdateCourseMeta(partial) {
      designerEngine.setCourseMeta(partial);
    },

    designerUpdateHoleMeta(partial) {
      designerEngine.setHoleMeta(partial);
    },

    designerSetFeaturedHole(holeIndex) {
      designerEngine.setFeaturedHole(holeIndex);
      const idx =
        holeIndex ?? designerEngine.getSnapshot().activeHoleIndex;
      store.setStatusBanner({
        kind: 'success',
        text: `Hole ${idx + 1} set as the featured showcase hole for this course.`,
      });
    },

    designerCaptureFeaturedView() {
      const view = cameraRig.captureCurrentViewpoint();
      designerEngine.setHoleFeaturedView(view);
      store.setStatusBanner({
        kind: 'success',
        text: `Saved featured view (${view.position.join(', ')}, yaw ${view.yawDeg}°, pitch ${view.pitchDeg}°).`,
      });
    },

    designerPreviewFeaturedView() {
      const hole = designerEngine.getActiveHole();
      const view = resolveHoleViewpoint(hole, {
        min: [
          activeHole.bounds.min.x,
          activeHole.bounds.min.y,
          activeHole.bounds.min.z,
        ],
        max: [
          activeHole.bounds.max.x,
          activeHole.bounds.max.y,
          activeHole.bounds.max.z,
        ],
      });
      cameraRig.focusOrbitOnViewpoint(view, true);
    },

    designerUpdateFeaturedView(partial) {
      const hole = designerEngine.getActiveHole();
      const base = resolveHoleViewpoint(hole, {
        min: [
          activeHole.bounds.min.x,
          activeHole.bounds.min.y,
          activeHole.bounds.min.z,
        ],
        max: [
          activeHole.bounds.max.x,
          activeHole.bounds.max.y,
          activeHole.bounds.max.z,
        ],
      });
      const next = {
        position: [
          partial.x ?? base.position[0],
          partial.y ?? base.position[1],
          partial.z ?? base.position[2],
        ] as Vec3Tuple,
        yawDeg: partial.yawDeg ?? base.yawDeg,
        pitchDeg: partial.pitchDeg ?? base.pitchDeg,
      };
      designerEngine.setHoleFeaturedView(next);
      cameraRig.focusOrbitOnViewpoint(next, true);
    },

    designerClearFeaturedView() {
      designerEngine.setHoleFeaturedView(null);
      store.setStatusBanner({
        kind: 'info',
        text: 'Cleared featured view — hole will use the auto-framed default view.',
      });
    },

    designerLocateIssue(issueId) {
      const quality = store.getState().designer.quality;
      const issue = quality?.issues.find((i) => i.id === issueId);
      if (!issue) return;

      const snap = designerEngine.getSnapshot();
      if (
        issue.holeIndex !== undefined &&
        issue.holeIndex !== snap.activeHoleIndex
      ) {
        designerEngine.setActiveHoleIndex(issue.holeIndex);
      }
      if (snap.tool !== 'select') {
        designerEngine.setTool('select');
      }
      if (issue.selection) {
        designerEngine.setSelection(issue.selection);
      }

      const focusPos =
        issue.position ??
        (designerEngine.getActiveHole().tee?.position
          ? ([...designerEngine.getActiveHole().tee.position] as Vec3Tuple)
          : ([0, 0, 0] as Vec3Tuple));
      cameraRig.focusOrbitOn(focusPos, 5.2, 0.78);
      designerGizmos.setIssueHighlight({
        position: focusPos,
        triangles: issue.highlightTriangles,
        severity: issue.severity,
      });

      store.setStatusBanner({
        kind: issue.severity === 'error' ? 'error' : 'info',
        text: `${issue.message} Drag the highlighted handle or click Fix (undoable).`,
      });
    },

    designerFixIssue(issueId) {
      const quality = store.getState().designer.quality;
      const issue = quality?.issues.find((i) => i.id === issueId);
      if (!issue) return;

      const res = designerEngine.fixQualityIssue(issue);
      const nextQuality = designerEngine.runQualityCheck(activeHole);
      store.updateDesigner({ quality: nextQuality });

      const remainingSame = nextQuality.issues.find((i) => i.id === issue.id);
      if (remainingSame) {
        designerGizmos.setIssueHighlight({
          position: remainingSame.position,
          triangles: remainingSame.highlightTriangles,
          severity: remainingSame.severity,
        });
      } else {
        designerGizmos.setIssueHighlight(null);
      }

      if (res.focusPosition) {
        cameraRig.focusOrbitOn(res.focusPosition, 5.8, 0.76);
      }

      if (res.fixed) {
        store.setStatusBanner({
          kind: 'success',
          text: `${res.summary}. Press Undo (Ctrl+Z) to revert.`,
        });
      } else {
        store.setStatusBanner({
          kind: 'info',
          text: res.summary,
        });
      }
    },

    designerUpdateSelected(patch) {
      designerEngine.updateSelected(patch);
    },

    designerSetAnchor(parentId) {
      designerEngine.setSelectedAnchor(parentId);
    },

    designerStartPickAnchor() {
      designerEngine.startPickAnchor();
    },

    designerSetPivot(worldPivot) {
      designerEngine.setSelectedPivotWorld(worldPivot);
    },

    designerApplyPivotPreset(preset) {
      designerEngine.applySelectedPivotPreset(preset);
    },

    designerInsertSubPoint() {
      designerEngine.insertSubPointOnSelected();
    },

    designerDeleteSelected() {
      designerEngine.deleteSelected();
    },

    designerDeleteParent() {
      designerEngine.deleteSelectedParent();
    },

    designerClearSelection() {
      designerEngine.setSelection(null);
    },

    designerToggleFlyMode() {
      if (store.getState().mode !== 'designer' || designerEngine.getSnapshot().playtesting) {
        return;
      }
      if (cameraRig.isDesignerFlyMode()) {
        cameraRig.exitDesignerFlyMode();
        store.updateDesigner({ flyMode: false });
      } else {
        setDesignerHoverState(null, null, null);
        designerGizmos.setCtrlInsertPreview(null, null);
        designerGizmos.setSnapPreview(null);
        cameraRig.enterDesignerFlyMode(true);
        store.updateDesigner({ flyMode: true, hoveredLabel: null });
      }
    },

    designerTogglePlaytest() {
      stopDesignerAiPlayback(false);
      if (cameraRig.isDesignerFlyMode()) {
        cameraRig.exitDesignerFlyMode();
        store.updateDesigner({ flyMode: false });
      }
      setDesignerHoverState(null, null, null);
      const next = !designerEngine.getSnapshot().playtesting;
      designerEngine.setPlaytesting(next);
      syncDesignerAiOverlay();
      if (next) {
        flushDeferredDesignerPhysics();
        cameraRig.setDesignerOrbitMode(false);
        physics.resetBall(LOCAL_BALL_ID, activeHole.tee.position, true);
        ballVisual.clearTrail();
        alignAimToTee();
        snapShotViewerToBall();
        store.updatePutting({
          active: true,
          strokes: 0,
          ballAtRest: true,
          canResetBall: false,
          resetIsFree: false,
          sunk: false,
          sunkCupLabel: null,
          placingBall: false,
        });
        syncPuttingDrivers(true);
      } else {
        store.updatePutting({ active: false, placingBall: false });
        syncPuttingDrivers(false);
        cameraRig.setDesignerOrbitMode(true);
        syncDesignerHoleView(false, true);
      }
    },

    designerToggleAiPanel(open) {
      if (store.getState().mode !== 'designer') return;
      if (designerEngine.getSnapshot().playtesting) {
        store.getHandlers().designerTogglePlaytest?.();
      }
      const cur = store.getState().designer.aiAnalysis;
      const nextOpen = open !== undefined ? open : !cur.panelOpen;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          panelOpen: nextOpen,
        },
      });
      const activeHoleId = designerEngine.getActiveHole().id;
      if (
        nextOpen &&
        !cur.running &&
        (!cur.result || cur.holeId !== activeHoleId)
      ) {
        store.getHandlers().designerRunAiAnalysis?.();
      }
    },

    designerSetAiPreset(preset) {
      const cur = store.getState().designer.aiAnalysis;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          preset,
        },
      });
    },

    designerRunAiAnalysis(presetOverride) {
      if (store.getState().mode !== 'designer') return;
      if (designerEngine.getSnapshot().playtesting) {
        store.getHandlers().designerTogglePlaytest?.();
      }
      stopDesignerAiPlayback(true);
      flushDeferredDesignerPhysics();

      const cur = store.getState().designer.aiAnalysis;
      const preset = presetOverride ?? cur.preset;
      const courseClone = structuredClone(designerEngine.getCourse());
      const holeIndex = designerEngine.getSnapshot().activeHoleIndex;
      const holeId = courseClone.holes[holeIndex]?.id ?? '';
      lastDesignerAiHoleId = holeId;

      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          panelOpen: true,
          preset,
          running: true,
          progress: 0,
          progressStage: 'Starting AI solver…',
          error: null,
          stale: false,
          holeId,
          playbackActive: false,
          playbackRouteId: null,
          playbackStrokeIndex: 0,
          playbackTotalStrokes: 0,
        },
      });

      void aiWorkerClient
        .analyzeHoleAsync(courseClone, holeIndex, preset, (fraction, stage) => {
          const live = store.getState();
          if (
            live.mode !== 'designer' ||
            live.designer.aiAnalysis.holeId !== holeId ||
            !live.designer.aiAnalysis.running
          ) {
            return;
          }
          store.updateDesigner({
            aiAnalysis: {
              ...live.designer.aiAnalysis,
              progress: Math.max(0, Math.min(1, fraction)),
              progressStage: stage,
            },
          });
        })
        .then((analysis) => {
          const live = store.getState();
          if (
            live.mode !== 'designer' ||
            designerEngine.getActiveHole().id !== holeId
          ) {
            return;
          }
          const prev = live.designer.aiAnalysis;
          const nextSelected = analysis.routes[0]?.id ?? null;
          store.updateDesigner({
            aiAnalysis: {
              ...prev,
              running: false,
              progress: 1,
              progressStage: 'Complete',
              error: null,
              stale: false,
              holeId,
              result: analysis,
              selectedRouteId: nextSelected,
            },
          });
          syncDesignerAiOverlay();
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg === 'Analysis cancelled') return;
          const live = store.getState();
          if (live.mode !== 'designer') return;
          store.updateDesigner({
            aiAnalysis: {
              ...live.designer.aiAnalysis,
              running: false,
              progressStage: '',
              error: msg,
            },
          });
        });
    },

    designerCancelAiAnalysis() {
      aiWorkerClient.cancel();
      const cur = store.getState().designer.aiAnalysis;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          running: false,
          progressStage: '',
        },
      });
    },

    designerSelectAiRoute(routeId) {
      const cur = store.getState().designer.aiAnalysis;
      const next = cur.selectedRouteId === routeId ? null : routeId;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          selectedRouteId: next,
        },
      });
      syncDesignerAiOverlay();
    },

    designerToggleAiRibbons() {
      const cur = store.getState().designer.aiAnalysis;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          showRibbons: !cur.showRibbons,
        },
      });
      syncDesignerAiOverlay();
    },

    designerToggleAiHotspots() {
      const cur = store.getState().designer.aiAnalysis;
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          showHotspots: !cur.showHotspots,
        },
      });
      syncDesignerAiOverlay();
    },

    designerPlayAiRoute(routeId) {
      if (store.getState().mode !== 'designer') return;
      const cur = store.getState().designer.aiAnalysis;
      const route = cur.result?.routes.find((r) => r.id === routeId);
      if (!route || route.shots.length === 0) return;

      if (cameraRig.isDesignerFlyMode()) {
        cameraRig.exitDesignerFlyMode();
        store.updateDesigner({ flyMode: false });
      }
      if (designerEngine.getSnapshot().playtesting) {
        store.getHandlers().designerTogglePlaytest?.();
      }
      setDesignerHoverState(null, null, null);
      flushDeferredDesignerPhysics();
      designerGizmos.rebuild(null, null, 'select', false);
      activeHole.movingObstacles.setPreviewOverrides(null);
      ballVisual.clearTrail();
      aiRoutePlayback.start(
        route,
        activeHole.tee.position,
        physics,
        LOCAL_BALL_ID,
        activeHole.movingObstacles
      );
      aiPlaybackCamInit = false;
      aiPlaybackLastStrokeIdx = -1;
      cameraRig.setDesignerOrbitMode(false);
      cameraRig.resetSpectateOrbit();
      cameraRig.setSpectateActive(true);
      store.updateDesigner({
        aiAnalysis: {
          ...cur,
          selectedRouteId: route.id,
          playbackActive: true,
          playbackRouteId: route.id,
          playbackStrokeIndex: 0,
          playbackTotalStrokes: route.shots.length,
        },
      });
      syncDesignerAiOverlay();
    },

    designerStopAiPlayback() {
      stopDesignerAiPlayback(true);
    },

    designerApplySuggestedPar(par) {
      if (store.getState().mode !== 'designer') return;
      const clamped = Math.max(1, Math.min(7, Math.round(par)));
      designerEngine.setHoleMeta({ par: clamped });
      const holeNum = designerEngine.getSnapshot().activeHoleIndex + 1;
      store.setStatusBanner({
        kind: 'success',
        text: `Updated Hole ${holeNum} par to ${clamped} (Ctrl+Z to undo).`,
      });
    },

    designerDropBallTool() {
      stopDesignerAiPlayback(false);
      flushDeferredDesignerPhysics();
      designerEngine.setPlaytesting(false);
      store.updatePutting({ active: false, placingBall: false });
      syncPuttingDrivers(false);
      cameraRig.setDesignerOrbitMode(true);
      store.updateDesigner({ flyMode: false, hoveredLabel: null });
      designerEngine.setTool('drop_ball');
      store.setStatusBanner({
        kind: 'info',
        text: 'Click anywhere on the course to drop your ball and take a practice putt!',
      });
    },

    async designerLaunchPlay() {
      const course = designerEngine.getCourse();
      const report = designerEngine.runQualityCheck(activeHole);
      if (!report.valid) {
        store.setStatusBanner({
          kind: 'error',
          text: `Fix course errors before playing: ${report.errors[0]}`,
        });
        return;
      }
      saveCustomCourse(course);
      persistFeaturedThumbnailForCourse(course);
      store.refreshSavedCourses();
      resetDesignerAiState(false);
      designerGizmos.rebuild(null, null, 'select', false);
      cameraRig.setDesignerOrbitMode(false);

      if (stateSync) {
        await stateSync.closeDesignerSession();
        await stateSync.selectCourse({
          source: 'custom',
          courseId: course.id,
          courseName: course.name,
          courseHash: computeCourseHash(course),
          holeCount: course.holes.length,
          customPayload: course,
        });
        await stateSync.setMatchPhase('playing', 0, {
          resetScores: true,
          teePosition: course.holes[0].tee.position,
        });
      } else {
        store
          .getHandlers()
          .startSoloCourse?.(makeCourseSelectionKey('custom', course.id));
      }
    },

    returnToClubhouse() {
      if (replayPlayer.getKind() === 'match') {
        stopActiveReplay(true);
        return;
      }
      if (stateSync) {
        const snap = stateSync.getSnapshot();
        if (snap.match.phase !== 'clubhouse') {
          if (snap.isHost || Object.keys(snap.players).length <= 1) {
            swallowExpectedLobbyWriteError(
              stateSync.setMatchPhase('clubhouse', 0),
              'returnToClubhouse'
            );
          } else {
            // Non-host leaving an active multiplayer course exits the room cleanly
            // so the remaining players can continue their round uninterrupted!
            void store.getHandlers().leaveRoom?.();
            return;
          }
        }
      }
      enterClubhouseOverview();
    },

    async connectVoice(receiveOnly = false) {
      if (!spatialVoice) return;
      const s = store.getState().settings;
      try {
        await spatialVoice.connect({
          receiveOnly,
          mode: s.voiceMode,
          vadMode: s.voiceVadMode,
          vadThreshold: s.voiceVadThreshold,
          masterVolume: s.voiceMasterVolume,
          audioInputId: s.voiceAudioInputId,
          echoCancellation: s.voiceEchoCancellation,
          noiseSuppression: s.voiceNoiseSuppression,
          autoGainControl: s.voiceAutoGainControl,
        });
        void refreshAudioDevices();
        const snap = spatialVoice.getSnapshot();
        if (!receiveOnly && snap.receiveOnly) {
          store.setStatusBanner({
            kind: 'info',
            text: sceneRenderer.isInXr()
              ? 'Connected in Listen-Only mode — Exit VR to allow microphone permission in the browser.'
              : 'Connected in Listen-Only mode (microphone permission not granted).',
          });
        } else if (!receiveOnly && snap.activeMicFallback) {
          store.setStatusBanner({
            kind: 'info',
            text: `Saved microphone unavailable — using ${snap.activeMicLabel || 'System Default'}.`,
          });
        } else if (!receiveOnly && snap.activeMicMismatch) {
          store.setStatusBanner({
            kind: 'info',
            text: `OS/browser routed audio to ${snap.activeMicLabel || 'System Default'} instead of the selected mic.`,
          });
        }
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
      soundscape.unlock();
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

    async toggleFullscreen() {
      type FullscreenDoc = Document & {
        webkitFullscreenElement?: Element | null;
        webkitExitFullscreen?: () => Promise<void> | void;
      };
      type FullscreenEl = HTMLElement & {
        webkitRequestFullscreen?: () => Promise<void> | void;
      };
      const doc = document as FullscreenDoc;
      const rootEl = document.documentElement as FullscreenEl;
      const activeEl =
        doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
      try {
        if (activeEl) {
          if (typeof doc.exitFullscreen === 'function') {
            await doc.exitFullscreen();
          } else if (typeof doc.webkitExitFullscreen === 'function') {
            await doc.webkitExitFullscreen();
          }
        } else if (typeof rootEl.requestFullscreen === 'function') {
          await rootEl.requestFullscreen();
        } else if (typeof rootEl.webkitRequestFullscreen === 'function') {
          await rootEl.webkitRequestFullscreen();
        }
      } catch {
        // Ignore browser gesture/fullscreen rejection silently
      }
    },

    setCameraPreset(preset) {
      cameraRig.setSpectateActive(false);
      cameraRig.exitWalkPutting();
      mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
      store.updatePutting({
        active: false,
        walkMode: false,
        walkPutting: false,
        walkNearBall: false,
      });
      syncPuttingDrivers(false);
      cameraRig.applyPreset(preset);
      if (preset === 'island_overview') {
        store.recordTutorialSignal('overview');
      }
    },

    enterFreeWalk() {
      cameraRig.setSpectateActive(false);
      cameraRig.exitWalkPutting();
      mouseSwing.setWalkPuttingMode(false, store.getState().settings.handedness);
      store.setMenuCollapsed(true);
      store.updatePutting({
        active: false,
        walkMode: true,
        walkPutting: false,
        placingBall: false,
        armed: false,
      });
      syncPuttingDrivers(false);
      const cupPos = activeHole.cups[0]?.position;
      // Spawn cleanly 1.35 m behind the ball looking toward the cup (not on top of the ball!)
      const dx = cupPos ? cupPos[0] - localBall.position[0] : 0;
      const dz = cupPos ? cupPos[2] - localBall.position[2] : -1;
      const d = Math.hypot(dx, dz) || 1;
      walkSpawnScratch[0] = localBall.position[0] - (dx / d) * 1.35;
      walkSpawnScratch[1] = localBall.position[1];
      walkSpawnScratch[2] = localBall.position[2] - (dz / d) * 1.35;
      cameraRig.enterFreeWalk(true, walkSpawnScratch, cupPos);
    },

    updateSettings(partial) {
      const next = store.updateSettings(partial);
      sceneRenderer.applyShadowQuality(next.shadowQuality);
      cameraRig.setMouseLookSensitivity(next.mouseLookSensitivity);
      sfx.setVolume(next.sfxVolume);
      soundscape.setAmbientVolume(next.ambientVolume);
      soundscape.setMusicVolume(next.musicVolume);
      ballVisual.setDesign({
        color: next.ballColor,
        pattern: next.ballPattern,
        secondaryColor: next.ballSecondaryColor,
      });
      spatialVoice?.setMasterVolume(next.voiceMasterVolume);
      spatialVoice?.setSpatialMode(next.spatialVoiceMode);
      if (partial.voiceMode !== undefined) {
        spatialVoice?.setMode(next.voiceMode);
      }
      if (
        partial.voiceVadMode !== undefined ||
        partial.voiceVadThreshold !== undefined
      ) {
        spatialVoice?.setVadConfig({
          mode: next.voiceVadMode,
          threshold: next.voiceVadThreshold,
        });
      }
      if (
        partial.voiceAudioInputId !== undefined ||
        partial.voiceEchoCancellation !== undefined ||
        partial.voiceNoiseSuppression !== undefined ||
        partial.voiceAutoGainControl !== undefined
      ) {
        void spatialVoice
          ?.applyAudioInputSettings({
            mode: next.voiceMode,
            vadMode: next.voiceVadMode,
            vadThreshold: next.voiceVadThreshold,
            masterVolume: next.voiceMasterVolume,
            audioInputId: next.voiceAudioInputId,
            echoCancellation: next.voiceEchoCancellation,
            noiseSuppression: next.voiceNoiseSuppression,
            autoGainControl: next.voiceAutoGainControl,
          })
          .then(() => refreshAudioDevices())
          .catch(() => {
            // Error is already surfaced on spatialVoice snapshot
          });
      }
      stateSync?.patchLocalPlayer({
        avatarColor: next.avatarColor,
        ballColor: next.ballColor,
        ballPattern: next.ballPattern,
        ballSecondaryColor: next.ballSecondaryColor,
        handedness: next.handedness,
      });
      if (partial.ballColor !== undefined) {
        if (stateSync && latestRoomSnapshot?.isHost) {
          swallowExpectedLobbyWriteError(
            stateSync.reconcileBotColors(),
            'reconcileBotColors'
          );
        }
        const curSoloBots = store.getState().soloBots;
        if (curSoloBots.length > 0) {
          const rec = reconcileBotBallColors(curSoloBots, [next.ballColor]);
          if (rec.changed) {
            store.setSoloBots(rec.bots);
            soloSession?.syncBotRosterColors(rec.bots);
            if (soloSession) refreshSoloMatchHud();
          }
        }
      }
      if (partial.mobileSwingMode === 'motion' || partial.followBall === true) {
        snapShotViewerToBall();
      }
      if (store.getState().putting.active) {
        syncPuttingDrivers(true);
      }
    },

    async refreshAudioDevices() {
      await refreshAudioDevices();
    },

    selectTutorialPuttingMethod(method) {
      if (method === 'mobile_touch' || method === 'mobile_motion') {
        store.getHandlers().updateSettings?.({
          mobileSwingMode: method === 'mobile_motion' ? 'motion' : 'touch',
        });
      }
      store.chooseTutorialPuttingMethod(method);
    },

    reloadAppForUpdate() {
      reloadAppForUpdate();
    },
  });

  async function refreshAudioDevices(): Promise<void> {
    const devices = await enumerateAudioInputDevices();
    store.setAudioInputDevices(devices);
  }
  void refreshAudioDevices();
  if (
    typeof navigator !== 'undefined' &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.addEventListener === 'function'
  ) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      void refreshAudioDevices();
    });
  }

  // Check WebXR capability
  const xrSupported = await sceneRenderer.isXrSupported();
  store.setXrStatus(xrSupported, false);

  // Check Fullscreen capability & keep UI toggle synced with OS/Esc exits
  const fsDoc = document as Document & {
    webkitFullscreenEnabled?: boolean;
    webkitFullscreenElement?: Element | null;
  };
  const fsRoot = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
  };
  const fullscreenSupported = Boolean(
    (fsDoc.fullscreenEnabled ?? fsDoc.webkitFullscreenEnabled) &&
      (typeof fsRoot.requestFullscreen === 'function' ||
        typeof fsRoot.webkitRequestFullscreen === 'function')
  );
  const syncFullscreenState = (): void => {
    const active = Boolean(
      fsDoc.fullscreenElement ?? fsDoc.webkitFullscreenElement
    );
    store.setFullscreenStatus(fullscreenSupported, active);
  };
  syncFullscreenState();
  if (fullscreenSupported) {
    document.addEventListener('fullscreenchange', syncFullscreenState);
    document.addEventListener('webkitfullscreenchange', syncFullscreenState);
  }

  // Initialize Lobby session (non-blocking offline-safe)
  const sdkOk = lobby.isSdkAvailable();
  store.setLobbyStatus(sdkOk);
  if (sdkOk) {
    store.setAuthUser(null, true);
    const auth = await lobby.initSession();
    store.setAuthUser(auth?.user ?? null, false);
    if (auth?.user) {
      const nextSettings = store.getState().settings;
      ballVisual.setDesign({
        color: nextSettings.ballColor,
        pattern: nextSettings.ballPattern,
        secondaryColor: nextSettings.ballSecondaryColor,
      });
    }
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
  window.addEventListener('pagehide', () => {
    stateSync?.dispose();
  });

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
  let lastRotatingUi = false;
  let lastPeerSyncMs = 0;
  let tutAimBaselineYaw: number | null = null;

  const sampleGround = (x: number, z: number, hintY: number): number =>
    samplePlayableSurfaceHeight(
      x,
      z,
      hintY,
      activeHole.staticTriangles,
      activeHole.movingObstacles.dynamicTriangles
    );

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

    // Track VR stillness & gaze-at-ball for non-disruptive incoming shot replay eligibility
    if (presenting) {
      sceneRenderer.camera.getWorldPosition(vrHeadPosScratch);
      sceneRenderer.camera.getWorldQuaternion(vrHeadQuatScratch);
      sceneRenderer.camera.getWorldDirection(vrHeadForwardScratch);
      if (!localBall.sunk && activeHoleIndex >= 0) {
        vrHeadPosTupleScratch[0] = vrHeadPosScratch.x;
        vrHeadPosTupleScratch[1] = vrHeadPosScratch.y;
        vrHeadPosTupleScratch[2] = vrHeadPosScratch.z;
        vrHeadForwardTupleScratch[0] = vrHeadForwardScratch.x;
        vrHeadForwardTupleScratch[1] = vrHeadForwardScratch.y;
        vrHeadForwardTupleScratch[2] = vrHeadForwardScratch.z;
        if (
          isVrLookingAtBall(
            vrHeadPosTupleScratch,
            vrHeadForwardTupleScratch,
            localBall.position
          )
        ) {
          lastVrLookedAtBallMs = performance.now();
        }
      }
      if (!lastVrStillInit) {
        lastVrStillHeadPos.copy(vrHeadPosScratch);
        lastVrStillHeadQuat.copy(vrHeadQuatScratch);
        lastVrStillInit = true;
      } else {
        const headMoved =
          vrHeadPosScratch.distanceToSquared(lastVrStillHeadPos) > 0.015 * 0.015 ||
          vrHeadQuatScratch.angleTo(lastVrStillHeadQuat) > 0.03;
        let ctrlActive = false;
        const leftTracked = xrControllers.getHand('left');
        const rightTracked = xrControllers.getHand('right');
        for (const hand of [leftTracked, rightTracked]) {
          const gp = hand?.inputSource.gamepad;
          if (!gp) continue;
          for (let ai = 0; ai < gp.axes.length; ai++) {
            if (Math.abs(gp.axes[ai]) > 0.18) {
              ctrlActive = true;
              break;
            }
          }
          if (!ctrlActive) {
            for (let bi = 0; bi < gp.buttons.length; bi++) {
              if (gp.buttons[bi]?.pressed) {
                ctrlActive = true;
                break;
              }
            }
          }
          if (ctrlActive) break;
        }
        if (headMoved || ctrlActive) {
          lastVrStillHeadPos.copy(vrHeadPosScratch);
          lastVrStillHeadQuat.copy(vrHeadQuatScratch);
          lastVrMovementMs = performance.now();
        }
      }
    } else {
      lastVrStillInit = false;
    }

    // 0. Compute live synchronized match obstacle clock (driven by puttSim for
    //    exact 240 Hz substeps, Turn-Based rollback/catch-up, & Simultaneous sims)
    const designerAiPlaying =
      currentState.mode === 'designer' && aiRoutePlayback.isActive();
    const liveObstacleSec = getLiveObstacleSec();
    let visualObstacleSec = liveObstacleSec;
    if (
      currentState.mode === 'designer' &&
      !designerEngine.getSnapshot().playtesting
    ) {
      if (!designerVisualClockInit) {
        designerVisualObstacleSec = liveObstacleSec;
        designerVisualClockInit = true;
      } else if (designerEngine.getSnapshot().motionPreviewPlaying) {
        designerVisualObstacleSec += dt;
      }
      visualObstacleSec = designerVisualObstacleSec;
    } else {
      designerVisualObstacleSec = liveObstacleSec;
      designerVisualClockInit = false;
    }
    if (
      !designerAiPlaying &&
      puttSim.getClockMode() === 'live' &&
      activeHole.movingObstacles.hasObstacles()
    ) {
      activeHole.movingObstacles.update(visualObstacleSec);
      physics.syncRidingBalls();
      if (currentState.mode === 'designer' && designerGizmos.group.visible) {
        designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
      }
    }

    // Record ~20 Hz rolling pre-shot world snapshots during live course play
    if (
      activeHoleIndex >= 0 &&
      currentState.mode === 'playing' &&
      currentState.match.phase === 'playing' &&
      replayPlayer.getKind() !== 'match'
    ) {
      replayRecorder.sampleWorldState(
        activeHoleIndex,
        liveObstacleSec,
        collectCurrentHoleBallStates()
      );
    }

    const followBallSetting = currentState.settings.followBall;
    const walkModeActive =
      !presenting &&
      currentState.platform === 'desktop' &&
      currentState.putting.walkMode;
    const useMagic =
      !presenting &&
      currentState.putting.active &&
      currentState.platform === 'mobile' &&
      currentState.settings.mobileSwingMode === 'motion';

    let magicAwayFromBall = currentState.putting.magicAwayFromBall;
    if (!shotViewerInitialized) {
      shotViewerPos[0] = localBall.position[0];
      shotViewerPos[1] = localBall.position[1];
      shotViewerPos[2] = localBall.position[2];
      shotViewerInitialized = true;
      magicAwayFromBall = false;
    } else if (useMagic) {
      if (followBallSetting) {
        shotViewerPos[0] = localBall.position[0];
        shotViewerPos[1] = localBall.position[1];
        shotViewerPos[2] = localBall.position[2];
        magicAwayFromBall = false;
      } else {
        const dx = localBall.position[0] - shotViewerPos[0];
        const dy = localBall.position[1] - shotViewerPos[1];
        const dz = localBall.position[2] - shotViewerPos[2];
        magicAwayFromBall = dx * dx + dy * dy + dz * dz > 0.15 * 0.15;
      }
    } else {
      // Desktop / Mobile Touch: anchor tracks ball while at rest (not sunk), and freezes
      // at the shot spot while rolling or after sinking when Follow Ball is off or in Walk Mode.
      if (
        (followBallSetting && !walkModeActive) ||
        (localBall.atRest && !localBall.sunk)
      ) {
        shotViewerPos[0] = localBall.position[0];
        shotViewerPos[1] = localBall.position[1];
        shotViewerPos[2] = localBall.position[2];
      }
      magicAwayFromBall = false;
    }
    if (magicAwayFromBall !== currentState.putting.magicAwayFromBall) {
      store.updatePutting({ magicAwayFromBall });
    }
    const magicTargetPos =
      useMagic && !followBallSetting ? shotViewerPos : localBall.position;

    const isTurnBased = currentState.match.mode === 'turn_based';
    const syncingShotNow =
      committingLocalShot || pendingLocalCommit !== null;
    if (syncingShotNow !== currentState.putting.syncingShot) {
      store.updatePutting({ syncingShot: syncingShotNow });
    }
    const ballReadyToPutt = isTurnBased
      ? !physics.hasMovingBalls()
      : localBall.atRest && !localBall.sunk;
    const canPuttRightNow =
      !currentState.spectating &&
      !puttSim.isTurnBasedPlaybackActive() &&
      !(isTurnBased && committingLocalShot) &&
      pendingLocalCommit === null &&
      ballReadyToPutt &&
      !(useMagic && !followBallSetting && magicAwayFromBall) &&
      (currentState.match.phase === 'clubhouse' || currentState.match.canPutt);

    let walkPuttingActive = walkModeActive && currentState.putting.walkPutting;

    if (walkModeActive) {
      cameraRig.getFreeWalkPosition(walkPosScratch);
      const nearBall =
        Math.hypot(
          walkPosScratch[0] - localBall.position[0],
          walkPosScratch[2] - localBall.position[2]
        ) <= 2.75 &&
        Math.abs(walkPosScratch[1] - 1.65 - localBall.position[1]) <= 1.6;
      if (nearBall !== currentState.putting.walkNearBall) {
        store.updatePutting({ walkNearBall: nearBall });
      }
      if (
        walkPuttingActive &&
        (!canPuttRightNow ||
          !currentState.menuCollapsed ||
          currentState.match.scorecardOpen ||
          currentState.match.phase === 'hole_summary' ||
          currentState.match.phase === 'course_complete')
      ) {
        if (!canPuttRightNow) {
          // Ball was struck (or turn ended): return seamlessly to free walking right at this spot!
          exitWalkPuttingStance();
          walkPuttingActive = false;
        }
      }
    }

    // 1. Update active physical putter driver (VR, Desktop Walk-Putting, Desktop Mouse, Mobile Touch, or Magic Window Motion)
    let shaftLengthMeters = 0.88;
    let xrRidingSamePlatform = false;
    if (presenting) {
      // Update VR locomotion & VR floating menus FIRST on the same frame so joystick movement
      // and UI raycasts immediately suppress putter collisions & trigger hand-swaps!
      cameraRig.update(dt, currentState.settings);
      const xrRide = cameraRig.getLastXrPlatformRide();
      xrRidingSamePlatform = Boolean(
        localBall.ridingOwnerId && xrRide.ownerId === localBall.ridingOwnerId
      );
      vrScorecard.update(sceneRenderer.renderer, sceneRenderer.camera);
      // Update VR Tutorial Panel BEFORE Floating VR Menu & Clubhouse Board so it always stays
      // in front and clickable without clicking through to panels behind it!
      vrTutorialPanel.update(
        sceneRenderer.renderer,
        sceneRenderer.camera,
        localBall.position,
        dt,
        vrWristMenu.isMenuOpen(),
        vrScorecard.isHovered()
      );
      vrWristMenu.update(
        sceneRenderer.renderer,
        sceneRenderer.camera,
        dt,
        vrTutorialPanel.isHovered()
      );
      const anyVrPanelOpen =
        vrBoard.mesh.visible ||
        vrWristMenu.isMenuOpen() ||
        vrTutorialPanel.group.visible ||
        vrScorecard.group.visible;
      vrBoard.updateXrPointer(
        sceneRenderer.renderer,
        vrTutorialPanel.isHovered() || vrWristMenu.isPointerOverMenu(),
        anyVrPanelOpen
      );

      const uiBlockingTrigger =
        vrWristMenu.isPointerOverMenu() ||
        vrScorecard.isHovered() ||
        vrBoard.isHovered() ||
        vrTutorialPanel.isHovered();
      const suppressPuttCollision =
        replayPlayer.isActive() ||
        vrWristMenu.isMenuOpen() ||
        vrScorecard.isHovered() ||
        vrBoard.isHovered() ||
        vrTutorialPanel.isHovered() ||
        cameraRig.isXrLocomotionSuppressingPutt();

      const xrRes = xrPutter.update(
        putterState,
        localBall.position,
        currentState.settings,
        elapsedSec,
        sceneRenderer.camera,
        sampleGround,
        {
          suppressCollision: suppressPuttCollision,
          blockTriggerSwitch: uiBlockingTrigger,
          platformRide: xrRidingSamePlatform && xrRide.riding ? xrRide : null,
        }
      );
      if (xrRes.switchedHand) {
        store.getHandlers().updateSettings?.({
          handedness: xrRes.switchedHand,
        });
      }
      if (!canPuttRightNow) {
        putterState.active = false;
        if (currentState.spectating) {
          putterState.visible = false;
        }
      }
      shaftLengthMeters = xrPutter.getShaftLength();
      if (xrRes.snapToBall && !replayPlayer.isActive()) {
        snapVrRigToBallOrSpectate(xrRes.switchedHand ?? undefined);
        putterState.active = false;
        store.recordTutorialSignal('vr_reset_ball');
      }
      if (
        xrRes.dropBallPosition &&
        (currentState.match.phase === 'clubhouse' ||
          currentState.mode === 'designer')
      ) {
        physics.dropBallFromAir(LOCAL_BALL_ID, xrRes.dropBallPosition);
        ballVisual.clearTrail();
        store.updatePutting({
          ballAtRest: false,
          canResetBall: physics.canResetBallToLastSafe(LOCAL_BALL_ID),
          sunk: false,
          sunkCupLabel: null,
        });
        sfx.playPutt(0.25);
        emitLocalPuttEvent('drop', 0.25, 1);
      }
    } else if (
      walkPuttingActive &&
      currentState.menuCollapsed &&
      !currentState.match.scorecardOpen &&
      currentState.match.phase !== 'hole_summary' &&
      currentState.match.phase !== 'course_complete'
    ) {
      // Desktop Walk-Putting: W/S (and A/D) adjust angle at half speed; RMB drag adjusts angle;
      // Hold Q to peek up toward the hole; LMB swings left/right; free mouse-look when unarmed!
      const walkPeekHeld = puttKeys.has('KeyQ');
      cameraRig.setWalkPuttLookUpHeld(walkPeekHeld);
      if (walkPeekHeld) {
        store.recordTutorialSignal('aim');
      }
      const aimSpeed = 0.675;
      const handSign = currentState.settings.handedness === 'left' ? -1 : 1;
      if (puttKeys.has('KeyW') || puttKeys.has('ArrowUp')) {
        aimYawRad -= handSign * aimSpeed * dt;
      }
      if (puttKeys.has('KeyS') || puttKeys.has('ArrowDown')) {
        aimYawRad += handSign * aimSpeed * dt;
      }
      if (puttKeys.has('KeyA') || puttKeys.has('ArrowLeft')) {
        aimYawRad += aimSpeed * dt;
      }
      if (puttKeys.has('KeyD') || puttKeys.has('ArrowRight')) {
        aimYawRad -= aimSpeed * dt;
      }
      aimYawRad += mouseSwing.consumeAimYawDelta();
      mouseSwing.consumeAimPitchDelta();

      mouseSwing.setWalkPuttingMode(true, currentState.settings.handedness);
      mouseSwing.update(
        putterState,
        localBall.position,
        localBall.atRest,
        aimYawRad,
        currentState.settings,
        dt
      );
      const nowArmed = putterState.active;
      if (nowArmed !== lastArmedUi) {
        lastArmedUi = nowArmed;
        store.updatePutting({ armed: nowArmed });
      }
    } else if (walkModeActive && mouseSwing.isFollowThroughActive()) {
      // Finish brief post-strike follow-through right at the shot origin while the player watches/walks!
      mouseSwing.update(
        putterState,
        shotViewerPos,
        false,
        aimYawRad,
        currentState.settings,
        dt
      );
      putterState.active = false;
    } else if (
      currentState.putting.active &&
      (!currentState.menuCollapsed ||
        currentState.putting.placingBall ||
        currentState.match.scorecardOpen ||
        currentState.match.phase === 'hole_summary' ||
        currentState.match.phase === 'course_complete')
    ) {
      // Pause putting when menu, scorecard, summary modal, or placement mode is open
      putterState.active = false;
      putterState.visible = false;
    } else if (currentState.putting.active) {
      // Smooth keyboard aiming (A/D or ArrowLeft/ArrowRight — fine half-rate precision)
      const aimSpeed = 0.675;
      if (puttKeys.has('KeyA') || puttKeys.has('ArrowLeft')) {
        aimYawRad += aimSpeed * dt;
      }
      if (puttKeys.has('KeyD') || puttKeys.has('ArrowRight')) {
        aimYawRad -= aimSpeed * dt;
      }

      // Always allow rotating & tilting the camera view (even while the ball is in motion!)
      aimYawRad += touchSwing.consumeAimYawDelta();
      cameraRig.adjustPuttPitch(touchSwing.consumeAimPitchDelta());
      if (currentState.platform !== 'mobile') {
        aimYawRad += mouseSwing.consumeAimYawDelta();
        cameraRig.adjustPuttPitch(mouseSwing.consumeAimPitchDelta());
      }

      const desktopUsingTouch =
        currentState.platform !== 'mobile' && touchSwing.isDrivingPutter();

      if (!canPuttRightNow) {
        if (currentState.platform === 'mobile') {
          if (currentState.settings.mobileSwingMode === 'motion') {
            motionSwing.update(
              putterState,
              magicTargetPos,
              false,
              aimYawRad,
              currentState.settings,
              dt
            );
            if (
              currentState.match.phase === 'playing' &&
              !currentState.match.canPutt &&
              localBall.atRest
            ) {
              putterState.visible = false;
            }
          } else {
            touchSwing.update(putterState, localBall.position, false, aimYawRad, dt);
          }
        } else if (desktopUsingTouch) {
          touchSwing.update(putterState, localBall.position, false, aimYawRad, dt);
        } else {
          mouseSwing.update(
            putterState,
            localBall.position,
            false,
            aimYawRad,
            currentState.settings,
            dt
          );
        }
        putterState.active = false;
        if (!putterState.visible) {
          putterState.visible = false;
        }
      } else if (currentState.platform === 'mobile') {
        if (currentState.settings.mobileSwingMode === 'motion') {
          motionSwing.update(
            putterState,
            magicTargetPos,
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
      } else if (desktopUsingTouch) {
        touchSwing.update(
          putterState,
          localBall.position,
          localBall.atRest,
          aimYawRad,
          dt
        );
      } else {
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
      const nowRotating =
        currentState.platform === 'desktop' && mouseSwing.isAimingDrag();
      if (
        (!touchSwing.isArmed() && nowArmed !== lastArmedUi) ||
        nowRotating !== lastRotatingUi
      ) {
        if (!touchSwing.isArmed()) lastArmedUi = nowArmed;
        lastRotatingUi = nowRotating;
        store.updatePutting({ armed: lastArmedUi, rotating: nowRotating });
      }
    } else {
      if (lastRotatingUi) {
        lastRotatingUi = false;
        store.updatePutting({ rotating: false });
      }
      putterState.active = false;
      putterState.visible = false;
    }

    // Auto-advance the Aim & Pan Overview tutorial steps on real camera/aim movement
    if (
      currentState.tutorial.active &&
      currentState.tutorial.step === 'aiming'
    ) {
      if (tutAimBaselineYaw === null) {
        tutAimBaselineYaw = aimYawRad;
      } else if (Math.abs(aimYawRad - tutAimBaselineYaw) > 0.08) {
        store.recordTutorialSignal('aim');
        tutAimBaselineYaw = null;
      }
    } else {
      tutAimBaselineYaw = null;
    }
    if (cameraRig.consumeOverviewInteraction()) {
      store.recordTutorialSignal('pan_overview');
    }

    // 2. Test unified putter-ball impact & step deterministic 240 Hz local + remote simulations
    if (designerAiPlaying) {
      const stillPlaying = aiRoutePlayback.step(
        dt,
        physics,
        LOCAL_BALL_ID,
        activeHole.movingObstacles
      );
      if (
        designerGizmos.group.visible &&
        activeHole.movingObstacles.hasObstacles()
      ) {
        designerGizmos.syncAnimatedGizmos(activeHole.movingObstacles);
      }
      const pbStatus = aiRoutePlayback.getStatus();
      const curAi = currentState.designer.aiAnalysis;
      if (!stillPlaying) {
        restoreDesignerViewAfterAiPlayback();
        if (curAi.playbackActive) {
          store.updateDesigner({
            aiAnalysis: {
              ...curAi,
              playbackActive: false,
              playbackRouteId: null,
              playbackStrokeIndex: 0,
              playbackTotalStrokes: 0,
            },
          });
        }
        syncDesignerAiOverlay();
      } else if (curAi.playbackStrokeIndex !== pbStatus.strokeIndex) {
        store.updateDesigner({
          aiAnalysis: {
            ...curAi,
            playbackStrokeIndex: pbStatus.strokeIndex,
          },
        });
      }
    } else {
      if (putterState.active && canPuttRightNow) {
        // Ensure placed resting peer balls are initialized cleanly in PhysicsWorld right before strike
        syncPlacedRemoteBallsIntoPhysics();
        puttSim.saveUnifiedPreStrikeCheckpoint(liveObstacleSec);
        physics.applyPutterStrike(
          LOCAL_BALL_ID,
          putterState,
          presenting && !xrRidingSamePlatform
        );
      }
      puttSim.step(dt, liveObstacleSec, fixedLoop);
      flushPendingLocalCommitIfSettled();
      // Safety net: if localBall settled to rest without the UI store observing
      // the transition (e.g. suppressed rollback replay), reconcile immediately so
      // the PUTT button can never stay stuck on "BALL ROLLING…"!
      if (
        !puttSim.isTurnBasedPlaybackActive() &&
        !aiRoutePlayback.isActive() &&
        localBall.atRest &&
        !localBall.sunk &&
        !store.getState().putting.ballAtRest
      ) {
        handleLocalBallRest();
      }
    }

    // 3. Sync 3D Ball, Putter & Camera visuals
    const localCommitted =
      latestRoomSnapshot?.committedBalls[latestRoomSnapshot.localClientId];
    const localOffCourseUntilTurn =
      localBall.oobOffCourse ||
      Boolean(
        localCommitted &&
          localCommitted.holeIndex === activeHoleIndex &&
          localCommitted.offCourseUntilTurn
      );
    const localHitStrokeCap =
      activeHoleIndex >= 0 &&
      ((localBall.sunk && !localBall.inCup) ||
        Boolean(
          localCommitted &&
            localCommitted.holeIndex === activeHoleIndex &&
            localCommitted.hitStrokeCap
        ));
    const localBallPlaced =
      !latestRoomSnapshot || currentState.match.phase === 'clubhouse'
        ? !localHitStrokeCap
        : isBallPlacedOnHole({
            mode: latestRoomSnapshot.config.mode,
            holeIndex: activeHoleIndex,
            clientId: latestRoomSnapshot.localClientId,
            activeTurnClientId: latestRoomSnapshot.match.activeTurnClientId,
            strokeCount: localBall.strokes,
            lastStrokeId:
              localCommitted && localCommitted.holeIndex === activeHoleIndex
                ? localCommitted.lastStrokeId
                : null,
            sunk: localBall.sunk,
            moving: !localBall.atRest,
            offCourseUntilTurn: localOffCourseUntilTurn,
            hitStrokeCap: localHitStrokeCap,
          });
    const localBallWaitingOnShot =
      localBall.oobOffCourse &&
      (puttSim.isTurnBasedPlaybackActive() || physics.hasMovingBalls());
    const showLocalBall =
      designerAiPlaying ||
      (!currentState.spectating && localBallPlaced && !localBallWaitingOnShot);
    if (
      showLocalBall &&
      localBall.oobOffCourse &&
      latestRoomSnapshot?.match.activeTurnClientId ===
        latestRoomSnapshot?.localClientId
    ) {
      localBall.oobOffCourse = false;
    }
    ballVisual.group.visible = showLocalBall;
    if (!puttSim.isTurnBasedPlaybackActive()) {
      localBall.inPlay = showLocalBall;
    }

    const effectiveAimYaw = useMagic
      ? motionSwing.getEffectiveAimYaw(aimYawRad)
      : aimYawRad;

    const showAimGuide =
      localBallPlaced &&
      (currentState.putting.active || walkPuttingActive) &&
      currentState.menuCollapsed &&
      !presenting &&
      canPuttRightNow &&
      currentState.match.phase !== 'hole_summary' &&
      currentState.match.phase !== 'course_complete';
    ballVisual.update(
      localBall,
      dt,
      showAimGuide ? effectiveAimYaw : null,
      activeHole.cups,
      sampleGround
    );
    if (currentState.spectating) {
      putterState.active = false;
      putterState.visible = false;
    }
    // Show full shaft + grip in VR (held in hand); show clean unobstructed putter head only on flat screens
    putterVisual.sync(putterState, shaftLengthMeters, !presenting);

    const turnPlaybackActive = puttSim.isTurnBasedPlaybackActive();
    const canSpectateNow =
      !presenting &&
      currentState.match.phase === 'playing' &&
      (turnPlaybackActive ||
        (currentState.match.unfinishedPlayers.length > 0 &&
          (currentState.spectating ||
            localBall.sunk ||
            (currentState.match.mode === 'turn_based' &&
              !currentState.match.isLocalTurn))));

    // Only drive the broadcast spectate camera when the player hasn't switched
    // into Desktop Free Walk or Hole Orbit view. Keeping Tab held to peek at the
    // Scorecard overlays scores WITHOUT changing or jumping the camera view!
    const spectatingActive =
      canSpectateNow &&
      currentState.putting.active &&
      cameraRig.getMode() !== 'free_walk' &&
      currentState.menuCollapsed;

    cameraRig.setSpectateActive(spectatingActive || designerAiPlaying);
    if (!presenting && currentState.platform === 'desktop') {
      const wantClassicMousePutt =
        !replayPlayer.isActive() &&
        currentState.putting.active &&
        currentState.menuCollapsed &&
        !currentState.putting.placingBall &&
        !currentState.match.scorecardOpen &&
        currentState.match.phase !== 'hole_summary' &&
        currentState.match.phase !== 'course_complete' &&
        !spectatingActive &&
        (currentState.match.phase === 'clubhouse' ||
          currentState.match.canPutt ||
          !localBall.atRest) &&
        cameraRig.getMode() !== 'free_walk';
      const wantWalkMousePutt =
        !replayPlayer.isActive() &&
        walkPuttingActive &&
        currentState.menuCollapsed &&
        !currentState.match.scorecardOpen &&
        currentState.match.phase !== 'hole_summary' &&
        currentState.match.phase !== 'course_complete' &&
        canPuttRightNow;
      mouseSwing.setWalkPuttingMode(
        wantWalkMousePutt,
        currentState.settings.handedness
      );
      mouseSwing.setTouchpadFriendly(currentState.settings.touchpadFriendly);
      mouseSwing.setEnabled(wantClassicMousePutt || wantWalkMousePutt);
      touchSwing.setEnabled(wantClassicMousePutt, false);
      lastMobileTouchDriverState = null;
    } else if (!presenting && currentState.platform === 'mobile') {
      const wantMobileTouch =
        !replayPlayer.isActive() &&
        currentState.putting.active &&
        !currentState.putting.placingBall;
      const wantMobileAimOnly =
        currentState.settings.mobileSwingMode === 'motion';
      if (
        !lastMobileTouchDriverState ||
        lastMobileTouchDriverState.enabled !== wantMobileTouch ||
        lastMobileTouchDriverState.aimOnly !== wantMobileAimOnly
      ) {
        lastMobileTouchDriverState = {
          enabled: wantMobileTouch,
          aimOnly: wantMobileAimOnly,
        };
        touchSwing.setEnabled(wantMobileTouch, wantMobileAimOnly);
      }
    }

    if (spectatingActive && !replayPlayer.isActive()) {
      const spectateId = turnPlaybackActive
        ? (puttSim.getTurnPlaybackShooterId() ??
          currentState.match.spectateTargetClientId)
        : currentState.match.spectateTargetClientId;
      const targetState = resolveSpectatedBallState(
        spectateId,
        spectateBallStateScratch
      );
      const targetPos = targetState.pos;
      const targetMoving = targetState.moving || turnPlaybackActive;
      const targetSunk = targetState.sunk;
      if (
        !spectateAnchorInitialized ||
        spectateId !== spectateAnchorClientId ||
        followBallSetting ||
        (!targetMoving && !targetSunk)
      ) {
        spectateAnchorPos[0] = targetPos[0];
        spectateAnchorPos[1] = targetPos[1];
        spectateAnchorPos[2] = targetPos[2];
        spectateAnchorClientId = spectateId;
        spectateAnchorInitialized = true;
      }
      const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
      const isOverview = currentState.match.spectateView === 'overview';
      cameraRig.updateSpectateCamera(
        dt,
        targetPos,
        cupPos,
        activeHole.bounds,
        isOverview,
        followBallSetting,
        spectateAnchorPos,
        targetMoving || targetSunk
      );
      // Keep obstructing structures & elevated terrain smoothly faded whenever
      // occlusion fade is enabled (even while ball is rolling or spectating!)
      if (!currentState.settings.occlusionFade) {
        resetCameraOcclusion();
      } else {
        stepCameraOcclusion(
          dt,
          !isOverview,
          sceneRenderer.camera.position,
          targetPos
        );
      }
    } else if (designerAiPlaying && !presenting) {
      const pbStatus = aiRoutePlayback.getStatus();
      const strokeChanged =
        !aiPlaybackCamInit || pbStatus.strokeIndex !== aiPlaybackLastStrokeIdx;
      if (
        strokeChanged ||
        followBallSetting ||
        (localBall.atRest && !localBall.sunk)
      ) {
        aiPlaybackCamAnchorPos[0] = localBall.position[0];
        aiPlaybackCamAnchorPos[1] = localBall.position[1];
        aiPlaybackCamAnchorPos[2] = localBall.position[2];
        aiPlaybackLastStrokeIdx = pbStatus.strokeIndex;
        aiPlaybackCamInit = true;
      }
      const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
      cameraRig.updateSpectateCamera(
        dt,
        localBall.position,
        cupPos,
        activeHole.bounds,
        false,
        followBallSetting,
        aiPlaybackCamAnchorPos,
        !localBall.atRest || localBall.sunk,
        strokeChanged
      );
      if (!currentState.settings.occlusionFade) {
        resetCameraOcclusion();
      } else {
        stepCameraOcclusion(
          dt,
          true,
          sceneRenderer.camera.position,
          localBall.position
        );
      }
    } else if (
      !presenting &&
      !replayPlayer.isActive() &&
      currentState.putting.active &&
      currentState.menuCollapsed &&
      !currentState.putting.placingBall &&
      cameraRig.getMode() !== 'free_walk'
    ) {
      cameraRig.updatePuttingCamera(
        dt,
        localBall.position,
        effectiveAimYaw,
        localBall.atRest,
        useMagic ? motionSwing.getMagicWindowPose(aimYawRad, magicPose) : undefined,
        followBallSetting,
        shotViewerPos,
        useMagic ? magicAwayFromBall : !followBallSetting && localBall.sunk
      );
      // Keep obstructing structures & elevated greens smoothly faded whenever
      // occlusion fade is enabled in non-free-look putting (both aiming & rolling!)
      if (!currentState.settings.occlusionFade) {
        resetCameraOcclusion();
      } else {
        const wantOcclusion =
          cameraRig.getMode() === 'putting' && !cameraRig.isAerialPreview();
        stepCameraOcclusion(
          dt,
          wantOcclusion,
          sceneRenderer.camera.position,
          localBall.position
        );
      }
    } else {
      const replayOwnsDesktopCamera =
        replayPlayer.isActive() &&
        !(
          replayPlayer.getStatus().viewMode === 'walk' &&
          cameraRig.getMode() === 'free_walk'
        );
      if (!presenting && !replayOwnsDesktopCamera) {
        if (
          !replayPlayer.isActive() &&
          walkPuttingActive &&
          cameraRig.isWalkPutting()
        ) {
          cameraRig.updateWalkPuttingCamera(
            dt,
            localBall.position,
            aimYawRad,
            currentState.settings.handedness,
            getNearestCupDistance()
          );
        } else {
          cameraRig.update(dt, currentState.settings);
        }
      }
      if (
        presenting ||
        !currentState.settings.occlusionFade ||
        cameraRig.getMode() === 'free_walk' ||
        currentState.mode === 'designer'
      ) {
        resetCameraOcclusion();
      } else {
        const onCourseOrbit = currentState.match.phase !== 'clubhouse';
        stepCameraOcclusion(
          dt,
          onCourseOrbit,
          sceneRenderer.camera.position,
          localBall.position
        );
      }
    }

    sceneRenderer.updateWater(elapsedSec);
    activeHole.updateLava(elapsedSec);
    waterEffects.update(dt);
    if (!presenting) {
      vrBoard.updateXrPointer(sceneRenderer.renderer);
      if (
        walkModeActive &&
        !walkPuttingActive &&
        cameraRig.isPointerLocked() &&
        currentState.mode === 'clubhouse' &&
        vrBoard.mesh.visible
      ) {
        vrBoard.updateDesktopPointer(0, 0, sceneRenderer.camera);
      } else if (walkModeActive && vrBoard.isHovered()) {
        vrBoard.clearDesktopHover();
      }
      vrWristMenu.update(sceneRenderer.renderer, sceneRenderer.camera, dt);
      vrScorecard.update(sceneRenderer.renderer, sceneRenderer.camera);
    }

    // 4. Broadcast local head & putter pose + update remote avatars, remote balls & spatial voice
    cameraRig.getListenerPose(listenerPose);
    // Reveal occluded portions of the local ball & putter in VR via a crisp
    // GreaterDepth wireframe overlay whenever they are close to the player.
    const vrXrayAllowed =
      presenting &&
      currentState.settings.vrOcclusionXray &&
      !replayPlayer.isActive();
    ballVisual.setOccludedXrayStrength(
      computeVrOcclusionXrayStrength(
        listenerPose.position,
        localBall.position,
        vrXrayAllowed &&
          showLocalBall &&
          !localBall.sunk &&
          !localBall.sinkingLiquid
      )
    );
    putterVisual.setOccludedXrayStrength(
      computeVrOcclusionXrayStrength(
        listenerPose.position,
        putterState.position,
        vrXrayAllowed && putterState.visible
      )
    );
    // Cast a real shadow for the local player's body in VR & first-person Walk
    // without rendering the body itself (invisible colorWrite/depthWrite shadow caster)
    const showLocalShadow = presenting || cameraRig.getMode() === 'free_walk';
    const avatarFadeMode = showLocalShadow ? 'walk' : 'putting';
    localShadowCaster.update(
      listenerPose.position,
      listenerPose.quaternion,
      showLocalShadow
    );
    soundscape.updateListener(
      timeMs,
      listenerPose.position,
      listenerPose.forward,
      listenerPose.up
    );

    // Track local turn activity (prevents host from skipping an active player!):
    // - Ball currently rolling
    // - Desktop/mobile aiming or armed putter
    // - VR head/putter movement while standing near the ball
    if (stateSync) {
      const roomNowMs = stateSync.getRoomNowMs();
      let activeNow = !localBall.atRest && !localBall.sunk;
      if (presenting) {
        const distHeadToBall = Math.hypot(
          listenerPose.position[0] - localBall.position[0],
          listenerPose.position[2] - localBall.position[2]
        );
        const headMoved = Math.hypot(
          listenerPose.position[0] - lastVrActivityHeadPos[0],
          listenerPose.position[1] - lastVrActivityHeadPos[1],
          listenerPose.position[2] - lastVrActivityHeadPos[2]
        );
        const putterMoved = Math.hypot(
          putterState.position[0] - lastVrActivityPutterPos[0],
          putterState.position[1] - lastVrActivityPutterPos[1],
          putterState.position[2] - lastVrActivityPutterPos[2]
        );
        if (headMoved > 0.035) {
          lastVrActivityHeadPos[0] = listenerPose.position[0];
          lastVrActivityHeadPos[1] = listenerPose.position[1];
          lastVrActivityHeadPos[2] = listenerPose.position[2];
          if (distHeadToBall < 2.8) activeNow = true;
        }
        if (putterState.visible && putterMoved > 0.03) {
          lastVrActivityPutterPos[0] = putterState.position[0];
          lastVrActivityPutterPos[1] = putterState.position[1];
          lastVrActivityPutterPos[2] = putterState.position[2];
          if (distHeadToBall < 2.8) activeNow = true;
        }
      } else {
        if (walkModeActive) {
          const headMoved = Math.hypot(
            listenerPose.position[0] - lastVrActivityHeadPos[0],
            listenerPose.position[1] - lastVrActivityHeadPos[1],
            listenerPose.position[2] - lastVrActivityHeadPos[2]
          );
          if (headMoved > 0.035) {
            lastVrActivityHeadPos[0] = listenerPose.position[0];
            lastVrActivityHeadPos[1] = listenerPose.position[1];
            lastVrActivityHeadPos[2] = listenerPose.position[2];
            activeNow = true;
          }
        }
        if (
          Math.abs(aimYawRad - lastCheckedAimYaw) > 0.005 ||
          putterState.active ||
          mouseSwing.isArmed() ||
          touchSwing.isArmed() ||
          motionSwing.isArmed()
        ) {
          lastCheckedAimYaw = aimYawRad;
          activeNow = true;
        }
      }
      if (activeNow) {
        localTurnActivityAtMs = roomNowMs;
      }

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
          : undefined,
        localTurnActivityAtMs
      );

      // Periodically (~2 Hz) evaluate whether Skip Turn should be unlocked for the host
      if (
        latestRoomSnapshot &&
        latestRoomSnapshot.isHost &&
        currentState.match.phase === 'playing' &&
        currentState.match.mode === 'turn_based' &&
        !currentState.match.isLocalTurn &&
        currentState.match.activeTurnClientId &&
        timeMs - lastSkipEvalTimeMs >= 450
      ) {
        lastSkipEvalTimeMs = timeMs;
        const activeId = currentState.match.activeTurnClientId;
        const activePose = stateSync.getPoses()[activeId];
        const elig = evaluateSkipTurnEligibility({
          nowMs: roomNowMs,
          turnStartedAtMs: activeTurnStartedAtMs,
          lastActivityAtMs: activePose?.activeAtMs ?? null,
          ballMoving: puttSim.isRemoteBallMoving(activeId),
        });
        if (
          elig.canSkip !== currentState.match.canSkipTurn ||
          elig.waitSec !== currentState.match.skipTurnWaitSec
        ) {
          store.updateMatch({
            canSkipTurn: elig.canSkip,
            skipTurnWaitSec: elig.waitSec,
          });
        }
      }

      // Smooth 60-90 Hz visual rendering of all remote peers' golf balls directly
      // from local 240 Hz deterministic simulations + authoritative resting states!
      // Hide AI bots in the Clubhouse practice green (bots only play on course holes).
      if (latestRoomSnapshot && !replayPlayer.isActive()) {
        let ballPlayersMap = latestRoomSnapshot.players;
        if (activeHoleIndex < 0 && latestRoomSnapshot.bots.length > 0) {
          for (const k of Object.keys(clubFilteredPlayersScratch)) {
            delete clubFilteredPlayersScratch[k];
          }
          for (const [cid, pl] of Object.entries(latestRoomSnapshot.players)) {
            if (!pl.isBot) clubFilteredPlayersScratch[cid] = pl;
          }
          ballPlayersMap = clubFilteredPlayersScratch;
        }
        remoteBalls.sync({
          localClientId: latestRoomSnapshot.localClientId,
          mode: latestRoomSnapshot.config.mode,
          activeHoleIndex,
          activeTurnClientId: latestRoomSnapshot.match.activeTurnClientId,
          holeTeePosition: activeHole.tee.position,
          players: ballPlayersMap,
          simulatedBalls: puttSim.getSimulatedBalls(),
          committedBalls: latestRoomSnapshot.committedBalls,
          resolveMotion: resolveActiveMovingSurfaceMotion,
          dt,
          elapsedSec,
        });

        // Sync placed resting remote balls into PhysicsWorld ONLY in Turn-Based + Ball Collisions
        // while idle (not mid-rollback playback), using exact authoritative positions!
        syncPlacedRemoteBallsIntoPhysics();
      }

      // Sync remote avatars & read Lobby poses at 20 Hz (not 60 Hz deep-cloning!)
      if (timeMs - lastPeerSyncMs >= 50) {
        lastPeerSyncMs = timeMs;
        const activeRoom = currentState.activeRoom;
        const poses = stateSync.getPoses();
        const voiceParticipants =
          spatialVoice?.getParticipants() ?? currentState.voice.participants;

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
          // Bots do not appear in the Clubhouse, and once a bot finishes a hole
          // and clears its pose it smoothly fades out instead of lingering!
          if (player.isBot && (activeHoleIndex < 0 || !pose)) {
            continue;
          }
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
            avatar: player.avatar ?? null,
            headPos,
            headQuat,
            putterPos: pose?.putterPos,
            putterQuat: pose?.putterQuat,
            speaking: Boolean(vp?.speaking),
          });

          peerSpatialPositions[player.clientId] = headPos;
        }

        if (!replayPlayer.isActive() && !designerAiPlaying) {
          avatarManager.syncPeers(remoteAvatarInputs);
        }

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

      if (!replayPlayer.isActive() && !designerAiPlaying) {
        avatarManager.update(dt, elapsedSec, listenerPose.position, avatarFadeMode);
      }
    }

    // 4b. Live AI Bots (Multiplayer Host-driven OR Offline Solo + Bots)
    const mpHostBots =
      stateSync &&
      latestRoomSnapshot?.isHost &&
      latestRoomSnapshot.match.phase === 'playing' &&
      activeHoleIndex >= 0 &&
      latestRoomSnapshot.bots.length > 0
        ? latestRoomSnapshot.bots
        : null;
    const soloBotsActive =
      !stateSync &&
      soloSession &&
      soloSession.phase === 'playing' &&
      activeHoleIndex >= 0 &&
      soloSession.hasBots()
        ? soloSession.bots
        : null;
    const activeBots = mpHostBots ?? soloBotsActive;

    if (
      activeBots &&
      currentState.mode === 'playing' &&
      !replayPlayer.isActive()
    ) {
      const holeDef = activeCourse.holes[activeHoleIndex];
      const holeKey = `${activeCourse.id}:${activeHoleIndex}:${holeDef?.id ?? ''}`;
      const botMode = mpHostBots
        ? latestRoomSnapshot!.config.mode
        : soloSession!.mode;
      const botCollisions = mpHostBots
        ? latestRoomSnapshot!.config.ballCollisions
        : soloSession!.ballCollisions;
      const sessionTag = mpHostBots
        ? `${latestRoomSnapshot!.match.matchId}:${activeHoleIndex}`
        : `solo:${soloSession!.startTimeMs}:${activeHoleIndex}`;

      if (holeKey !== activeBotHoleKey) {
        activeBotHoleKey = holeKey;
        const clonedCourse = structuredClone(activeCourse);
        void botWorkerClient.prepareHole(
          holeKey,
          clonedCourse,
          activeHoleIndex
        );
        const nextIdx = activeHoleIndex + 1;
        if (nextIdx < activeCourse.holes.length) {
          const nextHoleDef = activeCourse.holes[nextIdx];
          const nextHoleKey = `${activeCourse.id}:${nextIdx}:${nextHoleDef?.id ?? ''}`;
          botWorkerClient.prewarmHole(nextHoleKey, clonedCourse, nextIdx);
        }
      }
      const prepInfo = botWorkerClient.getPreparedInfo(holeKey);
      botController.syncRoster(
        activeBots,
        sessionTag,
        botMode,
        activeHole.tee.position
      );

      const simBallsMap = puttSim.getSimulatedBalls();
      const committedMap = mpHostBots
        ? latestRoomSnapshot!.committedBalls
        : soloSession!.committedBalls;
      const activeTurnId = mpHostBots
        ? latestRoomSnapshot!.match.activeTurnClientId
        : soloSession!.activeTurnClientId;
      const anyMovingInTurnBased =
        botMode === 'turn_based' &&
        (puttSim.isTurnBasedPlaybackActive() ||
          !localBall.atRest ||
          physics.hasMovingBalls());
      const teeBusyByHuman =
        !currentState.spectating &&
        localBall.strokes === 0 &&
        (putterState.active || !localBall.atRest);
      const botNowMs = mpHostBots ? stateSync!.getRoomNowMs() : Date.now();
      const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;

      botController.step({
        dt,
        nowMs: botNowMs,
        mode: botMode,
        ballCollisions: botCollisions,
        holeIndex: activeHoleIndex,
        holeReady: Boolean(prepInfo),
        hasMovingObstacles:
          prepInfo?.hasMovingObstacles ?? activeHole.movingObstacles.hasObstacles(),
        obstaclePeriodSec: prepInfo?.obstaclePeriodSec ?? 0,
        liveObstacleSec,
        activeTurnClientId: activeTurnId,
        anyBallMovingInTurnBased: anyMovingInTurnBased,
        teeBusyByOther: teeBusyByHuman,
        teePosition: activeHole.tee.position,
        getBallInfo: (botId) => {
          const sim = simBallsMap.get(botId);
          const committed = committedMap[botId];
          const committedMatches = Boolean(
            committed && committed.holeIndex === activeHoleIndex
          );
          const simMatches = Boolean(sim && sim.holeIndex === activeHoleIndex);
          const useSim =
            simMatches &&
            (sim!.moving ||
              !committedMatches ||
              committed!.lastStrokeId !== sim!.strokeId);
          if (useSim && sim) {
            botBallInfoScratch.position[0] = sim.position[0];
            botBallInfoScratch.position[1] = sim.position[1];
            botBallInfoScratch.position[2] = sim.position[2];
            botBallInfoScratch.atRest = !sim.moving;
            botBallInfoScratch.sunk = sim.sunk;
            botBallInfoScratch.strokeCount = committedMatches
              ? committed!.strokeCount
              : 0;
            botBallInfoScratch.ridingOwnerId = sim.ridingOwnerId ?? null;
            botBallInfoScratch.hitStrokeCap = committedMatches
              ? Boolean(committed!.hitStrokeCap)
              : false;
            return botBallInfoScratch;
          }
          if (committedMatches && committed) {
            const onInitialTee =
              committed.strokeCount === 0 &&
              !committed.lastStrokeId &&
              committed.atRest &&
              !committed.sunk;
            if (onInitialTee) {
              botBallInfoScratch.position[0] = activeHole.tee.position[0];
              botBallInfoScratch.position[1] =
                activeHole.tee.position[1] + BALL_RADIUS + 0.001;
              botBallInfoScratch.position[2] = activeHole.tee.position[2];
            } else {
              resolveRidingWorldPosition(
                committed,
                resolveActiveMovingSurfaceMotion,
                botBallInfoScratch.position
              );
            }
            botBallInfoScratch.atRest = committed.atRest;
            botBallInfoScratch.sunk = committed.sunk;
            botBallInfoScratch.strokeCount = committed.strokeCount;
            botBallInfoScratch.ridingOwnerId = committed.ridingOwnerId ?? null;
            botBallInfoScratch.hitStrokeCap = Boolean(committed.hitStrokeCap);
            return botBallInfoScratch;
          }
          botBallInfoScratch.position[0] = activeHole.tee.position[0];
          botBallInfoScratch.position[1] =
            activeHole.tee.position[1] + BALL_RADIUS + 0.001;
          botBallInfoScratch.position[2] = activeHole.tee.position[2];
          botBallInfoScratch.atRest = true;
          botBallInfoScratch.sunk = false;
          botBallInfoScratch.strokeCount = 0;
          botBallInfoScratch.ridingOwnerId = null;
          botBallInfoScratch.hitStrokeCap = false;
          return botBallInfoScratch;
        },
        onRequestPlan: (req) => {
          void botWorkerClient
            .planShot({ ...req, holeKey })
            .then((shot) => {
              if (holeKey === activeBotHoleKey) {
                botController.receiveShotPlan(
                  req.botId,
                  shot,
                  botMode,
                  req.planRequestId
                );
              }
            })
            .catch(() => {
              // Hole switched or worker disposed
            });
        },
        onStrike: (cmd) => {
          dispatchBotStrike(cmd);
        },
        onReset: (cmd) => {
          void dispatchBotReset(cmd);
        },
      });

      if (mpHostBots && timeMs - lastBotPosePublishMs >= 50) {
        lastBotPosePublishMs = timeMs;
        for (let bi = 0; bi < mpHostBots.length; bi++) {
          const bot = mpHostBots[bi];
          const committed = committedMap[bot.id];
          const sim = simBallsMap.get(bot.id);
          const onInitialTee = Boolean(
            committed &&
              committed.holeIndex === activeHoleIndex &&
              committed.strokeCount === 0 &&
              !committed.lastStrokeId &&
              committed.atRest &&
              !committed.sunk
          );
          const pos: Vec3Tuple =
            sim && sim.holeIndex === activeHoleIndex
              ? sim.position
              : committed &&
                  committed.holeIndex === activeHoleIndex &&
                  !onInitialTee
                ? committed.position
                : [
                    activeHole.tee.position[0],
                    activeHole.tee.position[1] + BALL_RADIUS + 0.001,
                    activeHole.tee.position[2],
                  ];
          const res = botController.computeBotPose(bot.id, pos, cupPos);
          if (res) {
            stateSync!.publishBotPose(
              bot.id,
              res.pose.headPos,
              res.pose.headQuat,
              {
                pos: res.pose.putterPos,
                quat: res.pose.putterQuat,
                active: res.puttingActive,
              }
            );
          } else if (stateSync!.getPoses()[bot.id]) {
            // Bot finished hole & follow-through: clear pose so it fades out cleanly on all peers!
            stateSync!.clearBotPose(bot.id);
          }
        }
      }

      if (soloBotsActive && soloSession) {
        for (const k of Object.keys(soloBotPlayersScratch)) {
          delete soloBotPlayersScratch[k];
        }
        soloBotAvatarInputs.length = 0;
        for (let bi = 0; bi < soloBotsActive.length; bi++) {
          const bot = soloBotsActive[bi];
          soloBotPlayersScratch[bot.id] = {
            clientId: bot.id,
            userId: 0,
            alias: bot.alias,
            ballColor: bot.ballColor,
            ballPattern: bot.ballPattern,
            ballSecondaryColor: bot.ballSecondaryColor,
            avatarColor: bot.avatarColor,
            handedness: 'right',
            platform: 'desktop',
            ready: true,
            voiceJoined: false,
            isBot: true,
            botSkill: bot.skill,
          };
          const sim = simBallsMap.get(bot.id);
          const committed = soloSession.committedBalls[bot.id];
          const onInitialTee = Boolean(
            committed &&
              committed.holeIndex === activeHoleIndex &&
              committed.strokeCount === 0 &&
              !committed.lastStrokeId &&
              committed.atRest &&
              !committed.sunk
          );
          const pos: Vec3Tuple =
            sim && sim.holeIndex === activeHoleIndex
              ? sim.position
              : committed &&
                  committed.holeIndex === activeHoleIndex &&
                  !onInitialTee
                ? committed.position
                : [
                    activeHole.tee.position[0],
                    activeHole.tee.position[1] + BALL_RADIUS + 0.001,
                    activeHole.tee.position[2],
                  ];
          const poseRes = botController.computeBotPose(bot.id, pos, cupPos);
          if (poseRes) {
            soloBotAvatarInputs.push({
              clientId: bot.id,
              alias: bot.alias,
              avatarColor: bot.avatarColor,
              avatar: createBotLobbyAvatarConfig(bot.skill),
              headPos: poseRes.pose.headPos,
              headQuat: poseRes.pose.headQuat,
              putterPos: poseRes.pose.putterPos,
              putterQuat: poseRes.pose.putterQuat,
              speaking: false,
            });
          }
        }
        remoteBalls.sync({
          localClientId: soloSession.playerId,
          mode: soloSession.mode,
          activeHoleIndex,
          activeTurnClientId: soloSession.activeTurnClientId,
          holeTeePosition: activeHole.tee.position,
          players: soloBotPlayersScratch,
          simulatedBalls: simBallsMap,
          committedBalls: soloSession.committedBalls,
          resolveMotion: resolveActiveMovingSurfaceMotion,
          dt,
          elapsedSec,
        });
        syncPlacedRemoteBallsIntoPhysics();
        avatarManager.syncPeers(soloBotAvatarInputs);
        avatarManager.update(dt, elapsedSec, listenerPose.position, avatarFadeMode);
      }
    } else if (
      !stateSync &&
      !replayPlayer.isActive() &&
      !designerAiPlaying
    ) {
      // Clear any leftover solo bot balls/avatars when returning to Clubhouse or removing last bot
      if (Object.keys(soloBotPlayersScratch).length > 0) {
        for (const k of Object.keys(soloBotPlayersScratch)) {
          delete soloBotPlayersScratch[k];
        }
        remoteBalls.sync({
          localClientId: 'solo-player',
          mode: 'simultaneous',
          activeHoleIndex,
          activeTurnClientId: null,
          holeTeePosition: activeHole.tee.position,
          players: soloBotPlayersScratch,
          simulatedBalls: puttSim.getSimulatedBalls(),
          committedBalls: {},
          resolveMotion: resolveActiveMovingSurfaceMotion,
          dt,
          elapsedSec,
        });
        avatarManager.syncPeers([]);
        botController.clear();
        activeBotHoleKey = '';
      }
    }

    // Swinging AI Golfer avatar during Course Designer AI route playback
    if (designerAiPlaying && !replayPlayer.isActive()) {
      const shooter = aiRoutePlayback.getShooterVisualState();
      aiPlaybackAvatarInputsScratch.length = 0;
      let aiShotKey = '';
      if (shooter) {
        const fwdX = -Math.sin(shooter.aimYawRad);
        const fwdZ = -Math.cos(shooter.aimYawRad);
        aiPlaybackSyntheticShot.position[0] = shooter.shotOrigin[0];
        aiPlaybackSyntheticShot.position[1] = shooter.shotOrigin[1];
        aiPlaybackSyntheticShot.position[2] = shooter.shotOrigin[2];
        aiPlaybackSyntheticShot.velocity[0] = fwdX * shooter.clubSpeed;
        aiPlaybackSyntheticShot.velocity[1] = 0;
        aiPlaybackSyntheticShot.velocity[2] = fwdZ * shooter.clubSpeed;
        aiPlaybackSyntheticShot.impactSpeed = shooter.clubSpeed;
        const pose = computeReplayShooterPose(
          aiPlaybackSyntheticShot,
          shooter.tRelSec
        );
        if (pose) {
          aiPlaybackAvatarInputsScratch.push({
            clientId: '__ai_golfer__',
            alias: 'AI Pro',
            avatarColor: '#38bdf8',
            avatar: createBotLobbyAvatarConfig('pro'),
            headPos: pose.headPos,
            headQuat: pose.headQuat,
            putterPos: pose.putterPos,
            putterQuat: pose.putterQuat,
            speaking: false,
          });
          aiShotKey = `${aiRoutePlayback.getStatus().routeId ?? ''}:${shooter.strokeIndex}`;
        }
      }
      const aiShotChanged = aiShotKey !== lastAiAvatarShotKey;
      lastAiAvatarShotKey = aiShotKey;
      avatarManager.syncPeers(aiPlaybackAvatarInputsScratch, aiShotChanged);
      avatarManager.update(dt, elapsedSec, listenerPose.position, avatarFadeMode);
    }

    // Expire pending shared-replay toast automatically after 15s
    if (
      pendingSharedReplayEntry !== null &&
      performance.now() >= pendingSharedReplayEntry.expiresAtMs
    ) {
      clearPendingSharedReplay();
    }

    // 5. Replay Visual & Playback Pass (isolated replay world runs on top of live state!)
    if (replayPlayer.isActive()) {
      // Allow VR players to skip an in-game shot replay by pressing any face button (A/B/X/Y)
      if (
        presenting &&
        replayPlayer.getKind() === 'shot' &&
        !vrWristMenu.isMenuOpen()
      ) {
        let anySkipPressed = false;
        for (const hand of [
          xrControllers.getHand('left'),
          xrControllers.getHand('right'),
        ]) {
          const gp = hand?.inputSource.gamepad;
          if (!gp) continue;
          if (
            gp.buttons[4]?.pressed ||
            gp.buttons[5]?.pressed ||
            gp.buttons[3]?.pressed
          ) {
            anySkipPressed = true;
            break;
          }
        }
        if (anySkipPressed && !vrReplaySkipLatched) {
          vrReplaySkipLatched = true;
          stopActiveReplay(false);
        } else if (!anySkipPressed) {
          vrReplaySkipLatched = false;
        }
      }

      if (
        replayPlayer.isActive() &&
        replayPlayer.getKind() === 'match' &&
        replayPlayer.needsHoleBinding() &&
        loadedMatchReplayCourse
      ) {
        const nextHoleIdx = Math.max(
          0,
          Math.min(
            loadedMatchReplayCourse.holes.length - 1,
            replayPlayer.getRequiredHoleIndex()
          )
        );
        mountHole(loadedMatchReplayCourse, nextHoleIdx, false);
        replayPlayer.bindHole(makeReplayHoleBinding(nextHoleIdx));
        if (replayPlayer.getStatus().viewMode === 'walk') {
          cameraRig.enterFreeWalk(false);
        } else {
          cameraRig.resetSpectateOrbit();
        }
      }

      if (replayPlayer.isActive()) {
        replayPlayer.update(dt);
        if (replayPlayer.getKind() === 'shot' && replayPlayer.isFinished()) {
          stopActiveReplay(false);
        }
      }

      if (replayPlayer.isActive()) {
        const rStatus = replayPlayer.getStatus();
        if (activeHole.movingObstacles.hasObstacles()) {
          activeHole.movingObstacles.update(replayPlayer.getVisualObstacleSec());
        }
        ballVisual.group.visible = false;
        putterVisual.group.visible = false;

        // Populate reusable players map for RemoteBallManager
        for (const key of Object.keys(replayPlayersScratch)) {
          delete replayPlayersScratch[key];
        }
        for (const [cid, info] of replayPlayer.getPlayers().entries()) {
          replayPlayersScratch[cid] = {
            clientId: cid,
            userId: 0,
            alias: info.alias,
            ballColor: info.ballColor,
            ballPattern: info.ballPattern,
            ballSecondaryColor: info.ballSecondaryColor,
            avatarColor: info.avatarColor,
            handedness: 'right',
            platform: 'desktop',
            ready: true,
            voiceJoined: false,
          };
        }
        const replaySnaps = replayPlayer.getBallSnapshots();
        remoteBalls.sync({
          localClientId: '__replay__',
          mode: 'simultaneous',
          activeHoleIndex: rStatus.holeIndex,
          activeTurnClientId: rStatus.focusClientId,
          holeTeePosition: activeHole.tee.position,
          players: replayPlayersScratch,
          simulatedBalls: replaySnaps,
          committedBalls: {},
          resolveMotion: resolveActiveMovingSurfaceMotion,
          dt,
          elapsedSec,
        });

        // Synthesize shooter bodies + pendulum club swings so replays show all active strokes in context
        const activeReplayShot = replayPlayer.getActiveShot();
        const activeAvatarShots = replayPlayer.getActiveShotsForAvatars();
        replayAvatarInputsScratch.length = 0;
        let avatarShotKey = '';
        for (let i = 0; i < activeAvatarShots.length; i++) {
          const avShot = activeAvatarShots[i];
          const shooterPose = computeReplayShooterPose(
            avShot,
            rStatus.simTimeSec
          );
          if (!shooterPose) continue;
          const shooterInfo = replayPlayer
            .getPlayers()
            .get(avShot.shooterClientId);
          replayAvatarInputsScratch.push({
            clientId: `replay-${avShot.shooterClientId}`,
            alias: shooterInfo?.alias ?? rStatus.focusAlias,
            avatarColor: shooterInfo?.avatarColor ?? '#38bdf8',
            avatar: shooterInfo?.avatar ?? null,
            headPos: shooterPose.headPos,
            headQuat: shooterPose.headQuat,
            putterPos: shooterPose.putterPos,
            putterQuat: shooterPose.putterQuat,
            speaking: false,
          });
          avatarShotKey +=
            (avatarShotKey ? ',' : '') + `${avShot.id}:${rStatus.holeIndex}`;
        }
        const avatarShotChanged = avatarShotKey !== lastReplayAvatarShotKey;
        lastReplayAvatarShotKey = avatarShotKey;
        avatarManager.syncPeers(replayAvatarInputsScratch, avatarShotChanged);
        const replayFadeMode =
          presenting ||
          (rStatus.viewMode === 'walk' && cameraRig.getMode() === 'free_walk')
            ? 'walk'
            : 'putting';
        avatarManager.update(dt, elapsedSec, listenerPose.position, replayFadeMode);

        if (!presenting) {
          const replayWalking =
            rStatus.viewMode === 'walk' && cameraRig.getMode() === 'free_walk';
          if (replayWalking) {
            cameraRig.setSpectateActive(false);
          } else {
            cameraRig.setSpectateActive(true);
            const focusSnap = rStatus.focusClientId
              ? replaySnaps.get(rStatus.focusClientId)
              : replaySnaps.values().next().value;
            const focusPos: Vec3Tuple = focusSnap
              ? focusSnap.position
              : activeHole.tee.position;
            const focusMoving = Boolean(focusSnap?.moving);
            const focusSunk = Boolean(focusSnap?.sunk);
            const camShotKey = activeReplayShot
              ? `${activeReplayShot.id}:${rStatus.holeIndex}`
              : `${rStatus.holeIndex}:${rStatus.shotIndex}`;
            const camShotChanged =
              !replayCamAnchorInit || camShotKey !== lastReplayCamShotKey;
            if (
              camShotChanged ||
              followBallSetting ||
              (!focusMoving && !focusSunk)
            ) {
              replayCamAnchorPos[0] = focusPos[0];
              replayCamAnchorPos[1] = focusPos[1];
              replayCamAnchorPos[2] = focusPos[2];
              lastReplayCamShotKey = camShotKey;
              replayCamAnchorInit = true;
            }
            const cupPos = activeHole.cups[0]?.position ?? activeHole.tee.position;
            const isOverview = rStatus.viewMode === 'overview';
            cameraRig.updateSpectateCamera(
              dt,
              focusPos,
              cupPos,
              activeHole.bounds,
              isOverview,
              followBallSetting,
              replayCamAnchorPos,
              focusMoving || focusSunk,
              camShotChanged
            );
            if (!currentState.settings.occlusionFade) {
              resetCameraOcclusion();
            } else {
              stepCameraOcclusion(
                dt,
                !isOverview,
                sceneRenderer.camera.position,
                focusPos
              );
            }
          }
        }
        syncReplayHudStatus();
      }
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
