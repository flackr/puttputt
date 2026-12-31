import { FixedStepLoop } from '../core/loop.ts';
import { isValidBallPattern, type BallPattern } from '../core/settings.ts';
import type {
  GameRoundMode,
  PlatformKind,
  QuatTuple,
  ScoringMode,
  Vec3Tuple,
} from '../core/types.ts';
import {
  validateCourseDefinition,
  type CourseDefinition,
} from '../course/schema.ts';
import type { SimulatedBallSnapshot } from '../multiplayer/putt-simulator.ts';
import type { LobbyAvatarConfig } from '../multiplayer/lobby-types.ts';
import type { PuttEventKind } from '../multiplayer/state-sync.ts';
import { BALL_RADIUS, FIXED_PHYSICS_DT } from '../physics/constants.ts';
import type { TriangleBVH } from '../physics/bvh.ts';
import type { MovingObstaclePhysics } from '../physics/moving-obstacles.ts';
import {
  PhysicsWorld,
  type PhysicsCupTarget,
  type PhysicsEvent,
} from '../physics/world.ts';

export const REPLAY_SCHEMA_VERSION = 1 as const;
/** Lead-in before a shot starts in replays (1000 ms so the backswing & stroke are clearly visible). */
export const REPLAY_PRE_SHOT_LEAD_SEC = 1.0;
/** Stationary hold after a ball stops before skipping ahead to 1000 ms before the next putt (300 ms). */
export const REPLAY_POST_STOP_HOLD_SEC = 0.3;
/** Desktop/Mobile idle window required to auto-watch a peer's broadcast shot replay (500 ms). */
export const REPLAY_FLAT_IDLE_THRESHOLD_MS = 500;
/** VR stillness window required to auto-watch a peer's broadcast shot replay (500 ms). */
export const REPLAY_VR_STILL_THRESHOLD_MS = 500;
/** Minimum VR horizontal distance from local resting ball before gaze check is waived. */
export const REPLAY_VR_NEAR_BALL_DIST_M = 1.4;
/** Time (ms) since last looking at their ball after which a nearby VR player can auto-watch a replay. */
export const REPLAY_VR_BALL_GAZE_TIMEOUT_MS = 500;
/** Cosine of half-angle cone (~35°) around VR gaze direction considered looking at the ball. */
export const REPLAY_VR_BALL_GAZE_COS = Math.cos((35 * Math.PI) / 180);
/** Minimum cooldown (ms) after a remote shot replay ends before another remote replay auto-plays. */
export const REPLAY_REMOTE_COOLDOWN_MS = 5_000;
/** Ignore broadcast replays older than this window (prevents late-join replay popups). */
export const REPLAY_BROADCAST_MAX_AGE_MS = 12_000;

export interface ReplayPlayerInfo {
  clientId: string;
  alias: string;
  ballColor: string;
  ballPattern?: BallPattern;
  ballSecondaryColor?: string;
  avatarColor: string;
  avatar?: LobbyAvatarConfig | null;
}

export interface ReplayBallState {
  clientId: string;
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  lastSafePosition: Vec3Tuple;
  atRest: boolean;
  sunk: boolean;
  inPlay: boolean;
  oobOffCourse?: boolean;
  ridingOwnerId?: string | null;
  ridingLocalPos?: Vec3Tuple;
}

export interface RecordedShot {
  id: string;
  holeIndex: number;
  shooterClientId: string;
  /** Exact obstacle/match clock (sec) at the instant of impact */
  hitTimeSec: number;
  /** Exact replay start clock (sec) ~500 ms before impact */
  snapshotTimeSec: number;
  /** Snapshot of all balls on the hole at `snapshotTimeSec` (before the shot) */
  preShotBalls: ReplayBallState[];
  kind: PuttEventKind;
  /** Exact post-impact ball position & velocity applied at `hitTimeSec` */
  position: Vec3Tuple;
  velocity: Vec3Tuple;
  lastSafePosition: Vec3Tuple;
  impactSpeed: number;
  sweetSpot: number;
  strokeCount: number;
}

export interface ShotReplayBroadcast {
  replayId: string;
  requestedByClientId: string;
  requestedByAlias: string;
  requestedAtMs: number;
  shot: RecordedShot;
  /** Other players' shots on the same hole during the replay window (included when ball collisions are enabled) */
  companionShots?: RecordedShot[];
}

export interface ReplayFile {
  schemaVersion: typeof REPLAY_SCHEMA_VERSION;
  recordedAt: number;
  courseId: string;
  courseName: string;
  courseSource: 'builtin' | 'custom';
  /** Embedded course snapshot so replays remain bit-exact even if built-in or custom maps change later */
  courseData?: CourseDefinition;
  mode: GameRoundMode;
  scoringMode: ScoringMode;
  ballCollisions: boolean;
  players: ReplayPlayerInfo[];
  shots: RecordedShot[];
}

export type ReplayParseResult =
  | { ok: true; replay: ReplayFile }
  | { ok: false; error: string };

function isVec3Tuple(v: unknown): v is Vec3Tuple {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    typeof v[0] === 'number' &&
    Number.isFinite(v[0]) &&
    typeof v[1] === 'number' &&
    Number.isFinite(v[1]) &&
    typeof v[2] === 'number' &&
    Number.isFinite(v[2])
  );
}

function cloneBallState(b: ReplayBallState): ReplayBallState {
  return {
    clientId: b.clientId,
    position: [b.position[0], b.position[1], b.position[2]],
    velocity: [b.velocity[0], b.velocity[1], b.velocity[2]],
    lastSafePosition: [
      b.lastSafePosition[0],
      b.lastSafePosition[1],
      b.lastSafePosition[2],
    ],
    atRest: b.atRest,
    sunk: b.sunk,
    inPlay: b.inPlay,
    ...(b.oobOffCourse ? { oobOffCourse: true } : {}),
    ...(b.ridingOwnerId && b.ridingLocalPos
      ? {
          ridingOwnerId: b.ridingOwnerId,
          ridingLocalPos: [
            b.ridingLocalPos[0],
            b.ridingLocalPos[1],
            b.ridingLocalPos[2],
          ] as Vec3Tuple,
        }
      : {}),
  };
}

export function cloneRecordedShot(shot: RecordedShot): RecordedShot {
  return {
    id: shot.id,
    holeIndex: shot.holeIndex,
    shooterClientId: shot.shooterClientId,
    hitTimeSec: shot.hitTimeSec,
    snapshotTimeSec: shot.snapshotTimeSec,
    preShotBalls: shot.preShotBalls.map(cloneBallState),
    kind: shot.kind,
    position: [shot.position[0], shot.position[1], shot.position[2]],
    velocity: [shot.velocity[0], shot.velocity[1], shot.velocity[2]],
    lastSafePosition: [
      shot.lastSafePosition[0],
      shot.lastSafePosition[1],
      shot.lastSafePosition[2],
    ],
    impactSpeed: shot.impactSpeed,
    sweetSpot: shot.sweetSpot,
    strokeCount: shot.strokeCount,
  };
}

export function serializeReplayFile(replay: ReplayFile): string {
  return JSON.stringify(replay, null, 2);
}

export function parseReplayFile(jsonText: string): ReplayParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return { ok: false, error: 'Invalid JSON in replay file.' };
  }
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'Replay file must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== REPLAY_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `Unsupported replay schemaVersion (${String(obj.schemaVersion)}).`,
    };
  }
  if (typeof obj.courseId !== 'string' || !obj.courseId.trim()) {
    return { ok: false, error: 'Replay is missing courseId.' };
  }
  if (typeof obj.courseName !== 'string' || !obj.courseName.trim()) {
    return { ok: false, error: 'Replay is missing courseName.' };
  }
  const courseSource =
    obj.courseSource === 'custom' ? 'custom' : 'builtin';

  let courseData: CourseDefinition | undefined;
  if (obj.courseData !== undefined) {
    const check = validateCourseDefinition(obj.courseData);
    if (!check.valid) {
      return {
        ok: false,
        error: `Embedded course data is invalid: ${check.errors[0] ?? 'unknown error'}`,
      };
    }
    courseData = obj.courseData as CourseDefinition;
  } else if (courseSource === 'custom') {
    return {
      ok: false,
      error: 'Custom course replay is missing embedded courseData.',
    };
  }

  if (!Array.isArray(obj.players) || obj.players.length === 0) {
    return { ok: false, error: 'Replay must include at least one player.' };
  }
  const players: ReplayPlayerInfo[] = [];
  for (const p of obj.players) {
    if (!p || typeof p !== 'object') continue;
    const po = p as Record<string, unknown>;
    if (typeof po.clientId !== 'string' || !po.clientId) continue;
    players.push({
      clientId: po.clientId,
      alias: typeof po.alias === 'string' && po.alias ? po.alias : 'Player',
      ballColor:
        typeof po.ballColor === 'string' && po.ballColor
          ? po.ballColor
          : '#ffffff',
      ...(isValidBallPattern(po.ballPattern)
        ? { ballPattern: po.ballPattern }
        : {}),
      ...(typeof po.ballSecondaryColor === 'string' &&
      /^#[0-9a-fA-F]{6}$/.test(po.ballSecondaryColor)
        ? { ballSecondaryColor: po.ballSecondaryColor }
        : {}),
      avatarColor:
        typeof po.avatarColor === 'string' && po.avatarColor
          ? po.avatarColor
          : '#38bdf8',
      ...(po.avatar &&
      typeof po.avatar === 'object' &&
      (po.avatar as { type?: unknown }).type === 'parametric'
        ? { avatar: po.avatar as LobbyAvatarConfig }
        : {}),
    });
  }
  if (players.length === 0) {
    return { ok: false, error: 'Replay contains no valid player records.' };
  }

  if (!Array.isArray(obj.shots) || obj.shots.length === 0) {
    return { ok: false, error: 'Replay contains no recorded shots.' };
  }
  const shots: RecordedShot[] = [];
  for (let i = 0; i < obj.shots.length; i++) {
    const s = obj.shots[i];
    if (!s || typeof s !== 'object') {
      return { ok: false, error: `Shot #${i + 1} is malformed.` };
    }
    const so = s as Record<string, unknown>;
    if (
      typeof so.id !== 'string' ||
      typeof so.holeIndex !== 'number' ||
      !Number.isInteger(so.holeIndex) ||
      so.holeIndex < 0 ||
      typeof so.shooterClientId !== 'string' ||
      typeof so.hitTimeSec !== 'number' ||
      !Number.isFinite(so.hitTimeSec) ||
      !isVec3Tuple(so.position) ||
      !isVec3Tuple(so.velocity) ||
      !isVec3Tuple(so.lastSafePosition)
    ) {
      return { ok: false, error: `Shot #${i + 1} is missing required fields.` };
    }
    const preShotBalls: ReplayBallState[] = [];
    if (Array.isArray(so.preShotBalls)) {
      for (const b of so.preShotBalls) {
        if (!b || typeof b !== 'object') continue;
        const bo = b as Record<string, unknown>;
        if (
          typeof bo.clientId !== 'string' ||
          !isVec3Tuple(bo.position) ||
          !isVec3Tuple(bo.velocity)
        ) {
          continue;
        }
        preShotBalls.push({
          clientId: bo.clientId,
          position: [bo.position[0], bo.position[1], bo.position[2]],
          velocity: [bo.velocity[0], bo.velocity[1], bo.velocity[2]],
          lastSafePosition: isVec3Tuple(bo.lastSafePosition)
            ? [
                bo.lastSafePosition[0],
                bo.lastSafePosition[1],
                bo.lastSafePosition[2],
              ]
            : [bo.position[0], bo.position[1], bo.position[2]],
          atRest: Boolean(bo.atRest),
          sunk: Boolean(bo.sunk),
          inPlay: bo.inPlay !== false,
          ...(bo.oobOffCourse ? { oobOffCourse: true } : {}),
          ...(typeof bo.ridingOwnerId === 'string' &&
          bo.ridingOwnerId.length > 0 &&
          isVec3Tuple(bo.ridingLocalPos)
            ? {
                ridingOwnerId: bo.ridingOwnerId,
                ridingLocalPos: [
                  bo.ridingLocalPos[0],
                  bo.ridingLocalPos[1],
                  bo.ridingLocalPos[2],
                ] as Vec3Tuple,
              }
            : {}),
        });
      }
    }
    const kind: PuttEventKind =
      so.kind === 'drop' || so.kind === 'reset' ? so.kind : 'putt';
    const snapshotTimeSec =
      typeof so.snapshotTimeSec === 'number' &&
      Number.isFinite(so.snapshotTimeSec)
        ? Math.max(0, Math.min(so.hitTimeSec, so.snapshotTimeSec))
        : Math.max(0, so.hitTimeSec - REPLAY_PRE_SHOT_LEAD_SEC);

    shots.push({
      id: so.id,
      holeIndex: so.holeIndex,
      shooterClientId: so.shooterClientId,
      hitTimeSec: Math.max(0, so.hitTimeSec),
      snapshotTimeSec,
      preShotBalls,
      kind,
      position: [so.position[0], so.position[1], so.position[2]],
      velocity: [so.velocity[0], so.velocity[1], so.velocity[2]],
      lastSafePosition: [
        so.lastSafePosition[0],
        so.lastSafePosition[1],
        so.lastSafePosition[2],
      ],
      impactSpeed:
        typeof so.impactSpeed === 'number' && Number.isFinite(so.impactSpeed)
          ? so.impactSpeed
          : Math.hypot(so.velocity[0], so.velocity[1], so.velocity[2]),
      sweetSpot:
        typeof so.sweetSpot === 'number' && Number.isFinite(so.sweetSpot)
          ? so.sweetSpot
          : 1,
      strokeCount:
        typeof so.strokeCount === 'number' && Number.isFinite(so.strokeCount)
          ? so.strokeCount
          : 1,
    });
  }

  return {
    ok: true,
    replay: {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      recordedAt:
        typeof obj.recordedAt === 'number' && Number.isFinite(obj.recordedAt)
          ? obj.recordedAt
          : Date.now(),
      courseId: obj.courseId,
      courseName: obj.courseName,
      courseSource,
      ...(courseData ? { courseData } : {}),
      mode: obj.mode === 'turn_based' ? 'turn_based' : 'simultaneous',
      scoringMode: obj.scoringMode === 'ranked' ? 'ranked' : 'strokes',
      ballCollisions: Boolean(obj.ballCollisions),
      players,
      shots,
    },
  };
}

/**
 * Returns true if a VR headset at `headPos` looking along `headForward` is gazing
 * within the ball-attention cone (`minCos`) of `ballPos`.
 */
export function isVrLookingAtBall(
  headPos: Vec3Tuple,
  headForward: Vec3Tuple,
  ballPos: Vec3Tuple,
  minCos = REPLAY_VR_BALL_GAZE_COS
): boolean {
  const dx = ballPos[0] - headPos[0];
  const dy = ballPos[1] - headPos[1];
  const dz = ballPos[2] - headPos[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist < 1e-4) return true;
  const fwdLen = Math.hypot(headForward[0], headForward[1], headForward[2]);
  if (fwdLen < 1e-4) return false;
  const dot =
    (dx * headForward[0] + dy * headForward[1] + dz * headForward[2]) /
    (dist * fwdLen);
  return dot >= minCos;
}

/**
 * Pure non-disruptive eligibility check deciding whether a local player should
 * automatically watch an incoming broadcast shot replay:
 * - The player who requested the replay always sees it immediately.
 * - Desktop & mobile peers see it if they haven't acted in the last 500 ms
 *   and aren't mid-stroke.
 * - VR peers see it if they haven't moved in the last 500 ms AND either aren't
 *   standing near their resting ball or haven't looked at it in the last 500 ms.
 */
export function shouldAutoPlayIncomingShotReplay(params: {
  broadcast: ShotReplayBroadcast;
  localClientId: string;
  currentHoleIndex: number;
  inCourseMatch: boolean;
  /** Room/epoch timestamp (ms) used to check broadcast staleness against `broadcast.requestedAtMs`. */
  nowMs: number;
  /** Monotonic local clock (ms) matching `lastFlatActivityMs`/`lastVrMovementMs`/`lastVrLookedAtBallMs` (defaults to `nowMs`). */
  localNowMs?: number;
  platform: PlatformKind;
  isLocalBallMoving: boolean;
  isLocalArmed: boolean;
  localBallSunk: boolean;
  /** True if the local player is already watching a replay (shot or saved match). */
  isWatchingReplay?: boolean;
  /** Timestamp (same clock as `localNowMs`) when the previous remote shot replay ended/was skipped. */
  lastRemoteReplayEndedMs?: number;
  lastFlatActivityMs: number;
  lastVrMovementMs: number;
  vrDistanceToBallM: number;
  /** Timestamp (same clock as `localNowMs`) when the VR player last looked toward their ball. */
  lastVrLookedAtBallMs: number;
}): boolean {
  if (!params.inCourseMatch) return false;
  if (params.broadcast.shot.holeIndex !== params.currentHoleIndex) return false;
  if (
    params.nowMs - params.broadcast.requestedAtMs >
    REPLAY_BROADCAST_MAX_AGE_MS
  ) {
    return false;
  }

  // Requester always watches their own requested replay immediately
  if (params.broadcast.requestedByClientId === params.localClientId) {
    return true;
  }

  // Never interrupt a player who is already watching a replay, mid-stroke, or whose ball is moving
  if (
    params.isWatchingReplay ||
    params.isLocalBallMoving ||
    params.isLocalArmed
  ) {
    return false;
  }

  const localNow = params.localNowMs ?? params.nowMs;

  // Anti-spam cooldown: ignore remote replay requests within 5s of the previous remote replay ending
  if (
    params.lastRemoteReplayEndedMs !== undefined &&
    Number.isFinite(params.lastRemoteReplayEndedMs) &&
    localNow - params.lastRemoteReplayEndedMs < REPLAY_REMOTE_COOLDOWN_MS
  ) {
    return false;
  }

  if (params.platform === 'vr') {
    // VR players only block shared replays while actively standing over & looking at
    // their resting ball; general head/hand movement while away or looking elsewhere allows replays.
    const awayOrNotLookingAtBall =
      params.localBallSunk ||
      params.vrDistanceToBallM > REPLAY_VR_NEAR_BALL_DIST_M ||
      localNow - params.lastVrLookedAtBallMs >= REPLAY_VR_BALL_GAZE_TIMEOUT_MS;
    return awayOrNotLookingAtBall;
  }

  // Desktop & Mobile: must be idle for at least 500 ms
  return localNow - params.lastFlatActivityMs >= REPLAY_FLAT_IDLE_THRESHOLD_MS;
}

export interface ReplayShooterPose {
  headPos: Vec3Tuple;
  headQuat: QuatTuple;
  putterPos: Vec3Tuple;
  putterQuat: QuatTuple;
}

function eulerYXZToQuat(pitchX: number, yawY: number, rollZ = 0): QuatTuple {
  const c1 = Math.cos(pitchX * 0.5);
  const s1 = Math.sin(pitchX * 0.5);
  const c2 = Math.cos(yawY * 0.5);
  const s2 = Math.sin(yawY * 0.5);
  const c3 = Math.cos(rollZ * 0.5);
  const s3 = Math.sin(rollZ * 0.5);
  // Three.js Euler order 'YXZ': q = qY * qX * qZ
  return [
    s1 * c2 * c3 + c1 * s2 * s3,
    c1 * s2 * c3 - s1 * c2 * s3,
    c1 * c2 * s3 - s1 * s2 * c3,
    c1 * c2 * c3 + s1 * s2 * s3,
  ];
}

function smoothstep01(t: number): number {
  const u = Math.max(0, Math.min(1, t));
  return u * u * (3 - 2 * u);
}

/**
 * Synthesizes an intuitive stylized avatar body + pendulum putter swing pose
 * around `shot.hitTimeSec` so replays clearly show the player addressing the
 * ball, taking a backswing, striking at impact, and following through.
 */
export function computeReplayShooterPose(
  shot: RecordedShot,
  simTimeSec: number
): ReplayShooterPose | null {
  if (shot.kind !== 'putt') return null;
  const tRel = simTimeSec - shot.hitTimeSec;
  if (tRel < -1.35 || tRel > 1.05) return null;

  const vx = shot.velocity[0];
  const vz = shot.velocity[2];
  const horizSpeed = Math.hypot(vx, vz);
  const fwdX = horizSpeed > 1e-4 ? vx / horizSpeed : 0;
  const fwdZ = horizSpeed > 1e-4 ? vz / horizSpeed : -1;
  const aimYawRad = Math.atan2(-fwdX, -fwdZ);
  const rightX = Math.cos(aimYawRad);
  const rightZ = -Math.sin(aimYawRad);

  const ballPos = shot.position;
  // Stand square beside the ball (right-handed stance, 0.54 m to the left of aim line)
  const standX = ballPos[0] - rightX * 0.54 - fwdX * 0.08;
  const standY = ballPos[1] + 1.48;
  const standZ = ballPos[2] - rightZ * 0.54 - fwdZ * 0.08;

  // Before impact look down at the ball; after impact turn gaze gently along the shot line
  const watchRollT = smoothstep01((tRel - 0.05) / 0.45);
  const lookTargetX = ballPos[0] + fwdX * (1.8 * watchRollT);
  const lookTargetY = ballPos[1] + 0.15 * watchRollT;
  const lookTargetZ = ballPos[2] + fwdZ * (1.8 * watchRollT);
  const ldx = lookTargetX - standX;
  const ldy = lookTargetY - standY;
  const ldz = lookTargetZ - standZ;
  const lHoriz = Math.max(1e-4, Math.hypot(ldx, ldz));
  const headYaw = Math.atan2(-ldx, -ldz);
  const headPitch = Math.atan2(ldy, lHoriz);

  // Pendulum putter swing synced so clubface meets the ball right at tRel = 0
  const speed = Math.max(0.5, shot.impactSpeed || horizSpeed);
  const backswingDepth = Math.min(0.56, 0.16 + speed * 0.075);
  const followDist = Math.min(0.46, 0.14 + speed * 0.065);
  const addressOffset = -0.11;

  let forwardOffset = addressOffset;
  if (tRel < -0.68) {
    forwardOffset = addressOffset;
  } else if (tRel < -0.2) {
    // Smooth backswing from address to peak backswing
    const u = smoothstep01((tRel - -0.68) / 0.48);
    forwardOffset = addressOffset + (-backswingDepth - addressOffset) * u;
  } else if (tRel < 0) {
    // Accelerating forward downswing reaching ball center (0) right at impact
    const u = Math.max(0, Math.min(1, (tRel + 0.2) / 0.2));
    const accel = u * u;
    forwardOffset = -backswingDepth * (1 - accel);
  } else if (tRel < 0.34) {
    // Decelerating follow-through past the ball
    const u = Math.max(0, Math.min(1, tRel / 0.34));
    const decel = 1 - (1 - u) * (1 - u);
    forwardOffset = followDist * decel;
  } else {
    // Gently relax follow-through pose
    const u = smoothstep01((tRel - 0.34) / 0.55);
    forwardOffset = followDist * (1 - 0.25 * u);
  }

  const pendulumLift = Math.min(0.14, forwardOffset * forwardOffset * 0.24);
  const putterPos: Vec3Tuple = [
    ballPos[0] + fwdX * forwardOffset,
    ballPos[1] + pendulumLift,
    ballPos[2] + fwdZ * forwardOffset,
  ];
  const pendulumPitch = Math.max(-0.45, Math.min(0.45, forwardOffset * 0.75));
  const putterQuat = eulerYXZToQuat(pendulumPitch, aimYawRad, 0);
  const headQuat = eulerYXZToQuat(headPitch, headYaw, 0);

  return {
    headPos: [standX, standY, standZ],
    headQuat,
    putterPos,
    putterQuat,
  };
}

/**
 * Counts how many players in a room are currently watching the given shot `replayId`,
 * always including `localClientId` if they are actively watching it locally.
 */
export function countReplayWatchers(
  players: Record<string, { watchingReplayId?: string | null }>,
  replayId: string | null,
  localClientId?: string | null
): number {
  if (!replayId) return 0;
  let count = 0;
  let localCounted = false;
  for (const [cid, p] of Object.entries(players)) {
    if (p?.watchingReplayId === replayId) {
      count += 1;
      if (localClientId && cid === localClientId) {
        localCounted = true;
      }
    }
  }
  if (localClientId && !localCounted) {
    count += 1;
  }
  return count;
}

interface RollingFrameSnapshot {
  holeIndex: number;
  timeSec: number;
  balls: ReplayBallState[];
}

export interface MatchReplayMeta {
  courseId: string;
  courseName: string;
  courseSource: 'builtin' | 'custom';
  courseData?: CourseDefinition;
  mode: GameRoundMode;
  scoringMode: ScoringMode;
  ballCollisions: boolean;
}

const ROLLING_SAMPLE_INTERVAL_SEC = 0.05;
const ROLLING_MAX_SAMPLES = 30; // ~1.5s rolling window (covers full 1.0s pre-shot lead-in)

/**
 * Records active players, a ~1s rolling pre-shot world snapshot buffer, and every
 * putt/shot across all holes of a Solo or Multiplayer match so players can:
 *  - Instantly replay their last shot (starting 500 ms before impact), and
 *  - Export the full match replay JSON from the scoresheet!
 */
export class MatchReplayRecorder {
  private meta: MatchReplayMeta | null = null;
  private readonly players = new Map<string, ReplayPlayerInfo>();
  private readonly shots: RecordedShot[] = [];
  private readonly shotIds = new Set<string>();
  private readonly rolling: RollingFrameSnapshot[] = [];
  private lastSampleTimeSec = -Infinity;
  private lastSampleHoleIndex = -2;

  startMatch(meta: MatchReplayMeta): void {
    this.meta = {
      ...meta,
      ...(meta.courseData
        ? { courseData: structuredClone(meta.courseData) }
        : { courseData: undefined }),
    };
    this.players.clear();
    this.shots.length = 0;
    this.shotIds.clear();
    this.rolling.length = 0;
    this.lastSampleTimeSec = -Infinity;
    this.lastSampleHoleIndex = -2;
  }

  clear(): void {
    this.meta = null;
    this.players.clear();
    this.shots.length = 0;
    this.shotIds.clear();
    this.rolling.length = 0;
    this.lastSampleTimeSec = -Infinity;
    this.lastSampleHoleIndex = -2;
  }

  upsertPlayer(player: ReplayPlayerInfo): void {
    if (!player.clientId) return;
    this.players.set(player.clientId, { ...player });
  }

  getPlayer(clientId: string): ReplayPlayerInfo | undefined {
    const p = this.players.get(clientId);
    return p ? { ...p } : undefined;
  }

  /**
   * Samples the current hole's balls into a compact ~1 s rolling buffer so any shot
   * can snapshot the exact world state from 500 ms prior to impact!
   */
  sampleWorldState(
    holeIndex: number,
    obstacleTimeSec: number,
    balls: readonly ReplayBallState[]
  ): void {
    if (!this.meta || holeIndex < 0) return;
    if (holeIndex !== this.lastSampleHoleIndex) {
      this.rolling.length = 0;
      this.lastSampleTimeSec = -Infinity;
      this.lastSampleHoleIndex = holeIndex;
    }
    if (
      obstacleTimeSec - this.lastSampleTimeSec <
        ROLLING_SAMPLE_INTERVAL_SEC - 1e-4 &&
      this.rolling.length > 0
    ) {
      return;
    }
    this.lastSampleTimeSec = obstacleTimeSec;
    this.rolling.push({
      holeIndex,
      timeSec: obstacleTimeSec,
      balls: balls.map(cloneBallState),
    });
    if (this.rolling.length > ROLLING_MAX_SAMPLES) {
      this.rolling.shift();
    }
  }

  /**
   * Picks the best pre-shot world snapshot ~500 ms before `hitTimeSec` (or falls
   * back to `fallbackBalls` when the hole started less than 500 ms ago).
   */
  capturePreShotSnapshot(
    holeIndex: number,
    hitTimeSec: number,
    fallbackBalls: readonly ReplayBallState[]
  ): { snapshotTimeSec: number; preShotBalls: ReplayBallState[] } {
    const desiredTime = Math.max(0, hitTimeSec - REPLAY_PRE_SHOT_LEAD_SEC);
    let best: RollingFrameSnapshot | null = null;
    let bestDiff = Infinity;
    for (let i = 0; i < this.rolling.length; i++) {
      const entry = this.rolling[i];
      if (entry.holeIndex !== holeIndex) continue;
      if (entry.timeSec > hitTimeSec + 1e-4) continue;
      const diff = Math.abs(entry.timeSec - desiredTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = entry;
      }
    }
    if (best && bestDiff <= 0.35) {
      return {
        snapshotTimeSec: Number(best.timeSec.toFixed(4)),
        preShotBalls: best.balls.map(cloneBallState),
      };
    }
    return {
      snapshotTimeSec: Number(desiredTime.toFixed(4)),
      preShotBalls: fallbackBalls.map(cloneBallState),
    };
  }

  recordShot(params: {
    id: string;
    holeIndex: number;
    shooterClientId: string;
    hitTimeSec: number;
    kind: PuttEventKind;
    position: Vec3Tuple;
    velocity: Vec3Tuple;
    lastSafePosition: Vec3Tuple;
    impactSpeed: number;
    sweetSpot: number;
    strokeCount: number;
    fallbackPreShotBalls: readonly ReplayBallState[];
  }): RecordedShot | null {
    if (!this.meta || params.holeIndex < 0) return null;
    if (this.shotIds.has(params.id)) {
      return this.shots.find((s) => s.id === params.id) ?? null;
    }
    const { snapshotTimeSec, preShotBalls } = this.capturePreShotSnapshot(
      params.holeIndex,
      params.hitTimeSec,
      params.fallbackPreShotBalls
    );
    const shot: RecordedShot = {
      id: params.id,
      holeIndex: params.holeIndex,
      shooterClientId: params.shooterClientId,
      hitTimeSec: Number(Math.max(0, params.hitTimeSec).toFixed(4)),
      snapshotTimeSec,
      preShotBalls,
      kind: params.kind,
      position: [
        Number(params.position[0].toFixed(5)),
        Number(params.position[1].toFixed(5)),
        Number(params.position[2].toFixed(5)),
      ],
      velocity: [
        Number(params.velocity[0].toFixed(5)),
        Number(params.velocity[1].toFixed(5)),
        Number(params.velocity[2].toFixed(5)),
      ],
      lastSafePosition: [
        Number(params.lastSafePosition[0].toFixed(5)),
        Number(params.lastSafePosition[1].toFixed(5)),
        Number(params.lastSafePosition[2].toFixed(5)),
      ],
      impactSpeed: Number(params.impactSpeed.toFixed(4)),
      sweetSpot: Number(params.sweetSpot.toFixed(4)),
      strokeCount: params.strokeCount,
    };
    this.shotIds.add(shot.id);
    this.shots.push(shot);
    this.shots.sort((a, b) =>
      a.holeIndex !== b.holeIndex
        ? a.holeIndex - b.holeIndex
        : a.hitTimeSec - b.hitTimeSec
    );
    return cloneRecordedShot(shot);
  }

  getShotCount(): number {
    return this.shots.length;
  }

  getLastShotByPlayer(
    clientId: string,
    holeIndex?: number
  ): RecordedShot | null {
    for (let i = this.shots.length - 1; i >= 0; i--) {
      const s = this.shots[i];
      if (s.shooterClientId !== clientId) continue;
      if (holeIndex !== undefined && s.holeIndex !== holeIndex) continue;
      return cloneRecordedShot(s);
    }
    return null;
  }

  getLastShotOnHole(holeIndex: number): RecordedShot | null {
    for (let i = this.shots.length - 1; i >= 0; i--) {
      const s = this.shots[i];
      if (s.holeIndex === holeIndex) {
        return cloneRecordedShot(s);
      }
    }
    return null;
  }

  /**
   * Collects other players' shots on the same hole that occurred during `primaryShot`'s
   * replay window (`[snapshotTimeSec, hitTimeSec + maxWindowSec]`) so single-shot replays
   * with ball collisions enabled faithfully reproduce concurrent peer putts and deflections.
   * Strips redundant `preShotBalls` snapshots to keep multiplayer broadcasts compact.
   */
  getCompanionShotsForReplay(
    primaryShot: RecordedShot,
    maxWindowSec = MAX_SINGLE_SHOT_SEC
  ): RecordedShot[] {
    const out: RecordedShot[] = [];
    const minT = primaryShot.snapshotTimeSec - 1e-4;
    const maxT = primaryShot.hitTimeSec + maxWindowSec;
    for (let i = 0; i < this.shots.length; i++) {
      const s = this.shots[i];
      if (s.holeIndex !== primaryShot.holeIndex) continue;
      if (s.id === primaryShot.id) continue;
      if (s.shooterClientId === primaryShot.shooterClientId) continue;
      if (s.hitTimeSec < minT || s.hitTimeSec > maxT) continue;
      const cloned = cloneRecordedShot(s);
      cloned.preShotBalls = [];
      out.push(cloned);
      if (out.length >= 24) break;
    }
    return out;
  }

  buildReplayFile(): ReplayFile | null {
    if (!this.meta || this.shots.length === 0) return null;
    const players = Array.from(this.players.values()).sort((a, b) =>
      a.alias.localeCompare(b.alias)
    );
    if (players.length === 0) return null;
    return {
      schemaVersion: REPLAY_SCHEMA_VERSION,
      recordedAt: Date.now(),
      courseId: this.meta.courseId,
      courseName: this.meta.courseName,
      courseSource: this.meta.courseSource,
      ...(this.meta.courseData
        ? { courseData: structuredClone(this.meta.courseData) }
        : {}),
      mode: this.meta.mode,
      scoringMode: this.meta.scoringMode,
      ballCollisions: this.meta.ballCollisions,
      players,
      shots: this.shots.map(cloneRecordedShot),
    };
  }
}

export type ReplayCameraViewMode = 'follow' | 'overview' | 'walk';
export const REPLAY_SPEED_OPTIONS = [0.25, 0.5, 1, 2, 4] as const;

export interface ReplayHoleBinding {
  holeIndex: number;
  bvh: TriangleBVH;
  cups: readonly PhysicsCupTarget[];
  oobMinY: number;
  waterLevel?: number;
  gravity?: number;
  teePosition: Vec3Tuple;
  obstacleSampler: MovingObstaclePhysics | null;
  onPhysicsEvent?: (ev: PhysicsEvent, shooterClientId: string) => void;
}

export interface ReplayPlaybackStatus {
  active: boolean;
  kind: 'none' | 'shot' | 'match';
  paused: boolean;
  finished: boolean;
  playbackSpeed: number;
  viewMode: ReplayCameraViewMode;
  holeIndex: number;
  holeNumbers: number[];
  shotIndex: number;
  totalShots: number;
  focusClientId: string | null;
  focusAlias: string;
  requestedByAlias: string;
  courseName: string;
  simTimeSec: number;
}

const SINGLE_SHOT_HOLD_AFTER_SETTLE_SEC = 0.65;
const HOLE_END_HOLD_SEC = 1.1;
const MAX_SINGLE_SHOT_SEC = 25.0;

/**
 * Headless-testable isolated deterministic replay playback engine.
 *
 * Runs its own `PhysicsWorld` (sharing read-only static BVH) + independent
 * `MovingObstaclePhysics` sampler so in-game instant replays NEVER disturb or
 * pause the real live game simulation, and saved full-match replays play back
 * bit-identically with automatic dead-time gap skipping (300 ms post-stop ->
 * 500 ms pre-next-putt)!
 */
export class ReplayPlayer {
  private kind: 'none' | 'shot' | 'match' = 'none';
  private paused = false;
  private finished = false;
  private playbackSpeed = 1;
  private viewMode: ReplayCameraViewMode = 'follow';
  private courseName = '';
  private requestedByAlias = '';
  private mode: GameRoundMode = 'simultaneous';
  private ballCollisions = false;

  private readonly players = new Map<string, ReplayPlayerInfo>();
  private shots: RecordedShot[] = [];
  private primaryShot: RecordedShot | null = null;
  private primaryShotFired = false;
  /** Ball IDs involved in the active single-shot replay (primary shooter + any transitively hit balls). */
  private readonly trackedSingleShotBalls = new Set<string>();
  private holeNumbers: number[] = [];
  private activeHoleIndex = -1;
  private boundHoleIndex = -1;
  private readonly avatarShotsScratch: RecordedShot[] = [];

  // Per-hole playback cursor
  private holeShots: RecordedShot[] = [];
  private nextHoleShotCursor = 0;
  private currentGlobalShotIndex = 0;
  private focusClientId: string | null = null;
  private simTimeSec = 0;
  private shotElapsedSec = 0;
  private stationarySec = 0;
  private holeDoneHoldSec = 0;
  private singleShotDoneHoldSec = 0;

  // Isolated replay physics
  private replayWorld: PhysicsWorld | null = null;
  private replayUnsub: (() => void) | null = null;
  private obstacleSampler: MovingObstaclePhysics | null = null;
  private onPhysicsEvent?: (ev: PhysicsEvent, shooterClientId: string) => void;
  private readonly fixedLoop = new FixedStepLoop(FIXED_PHYSICS_DT, 96, 0.4);
  private readonly snapshots = new Map<string, SimulatedBallSnapshot>();

  isActive(): boolean {
    return this.kind !== 'none';
  }

  getKind(): 'none' | 'shot' | 'match' {
    return this.kind;
  }

  isFinished(): boolean {
    return this.finished;
  }

  getRequiredHoleIndex(): number {
    return this.activeHoleIndex;
  }

  needsHoleBinding(): boolean {
    return this.kind !== 'none' && this.boundHoleIndex !== this.activeHoleIndex;
  }

  getVisualObstacleSec(): number {
    return this.simTimeSec;
  }

  getFocusClientId(): string | null {
    return this.focusClientId;
  }

  getBallSnapshots(): ReadonlyMap<string, SimulatedBallSnapshot> {
    return this.snapshots;
  }

  getPlayers(): ReadonlyMap<string, ReplayPlayerInfo> {
    return this.players;
  }

  /**
   * Returns the shot currently being addressed, swung, or watched (for camera
   * shot-origin tracking and primary focus).
   */
  getActiveShot(): RecordedShot | null {
    if (this.kind === 'shot') {
      return this.primaryShot;
    }
    if (this.kind === 'match') {
      if (this.nextHoleShotCursor < this.holeShots.length) {
        const upcoming = this.holeShots[this.nextHoleShotCursor];
        if (upcoming.hitTimeSec - this.simTimeSec <= 1.35) {
          return upcoming;
        }
      }
      if (this.nextHoleShotCursor > 0) {
        return this.holeShots[this.nextHoleShotCursor - 1];
      }
      return this.holeShots[0] ?? null;
    }
    return null;
  }

  /**
   * Returns all putt shots on the current hole whose swing animation window
   * overlaps `simTimeSec` (deduplicated per shooter, preferring closest to impact)
   * so concurrent shooters all animate their swing in replays.
   */
  getActiveShotsForAvatars(): readonly RecordedShot[] {
    this.avatarShotsScratch.length = 0;
    if (this.kind === 'none') {
      return this.avatarShotsScratch;
    }
    for (let i = 0; i < this.holeShots.length; i++) {
      const shot = this.holeShots[i];
      if (shot.kind !== 'putt') continue;
      const tRel = this.simTimeSec - shot.hitTimeSec;
      if (tRel < -1.35 || tRel > 1.05) continue;
      let existingIdx = -1;
      for (let j = 0; j < this.avatarShotsScratch.length; j++) {
        if (this.avatarShotsScratch[j].shooterClientId === shot.shooterClientId) {
          existingIdx = j;
          break;
        }
      }
      if (existingIdx >= 0) {
        const prevDiff = Math.abs(
          this.simTimeSec - this.avatarShotsScratch[existingIdx].hitTimeSec
        );
        if (Math.abs(tRel) < prevDiff) {
          this.avatarShotsScratch[existingIdx] = shot;
        }
      } else {
        this.avatarShotsScratch.push(shot);
      }
    }
    return this.avatarShotsScratch;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  getPlaybackSpeed(): number {
    return this.playbackSpeed;
  }

  setPlaybackSpeed(speed: number): void {
    if (!Number.isFinite(speed)) return;
    this.playbackSpeed = Math.max(0.125, Math.min(8, speed));
  }

  cyclePlaybackSpeed(): number {
    const idx = REPLAY_SPEED_OPTIONS.findIndex(
      (s) => Math.abs(s - this.playbackSpeed) < 0.01
    );
    const next =
      REPLAY_SPEED_OPTIONS[(idx + 1) % REPLAY_SPEED_OPTIONS.length] ?? 1;
    this.playbackSpeed = next;
    return next;
  }

  setViewMode(viewMode: ReplayCameraViewMode): void {
    this.viewMode = viewMode;
  }

  toggleViewMode(): ReplayCameraViewMode {
    this.viewMode = this.viewMode === 'overview' ? 'follow' : 'overview';
    return this.viewMode;
  }

  /**
   * Starts an in-game single-shot instant replay starting before the shot.
   * When `ballCollisions` is enabled, any concurrent `companionShots` from other
   * players on the same hole are also scheduled chronologically so ball-to-ball
   * deflections are replayed accurately.
   */
  startSingleShot(params: {
    shot: RecordedShot;
    companionShots?: readonly RecordedShot[];
    players: readonly ReplayPlayerInfo[];
    courseName: string;
    requestedByAlias: string;
    mode: GameRoundMode;
    ballCollisions: boolean;
    initialViewMode?: ReplayCameraViewMode;
    binding: ReplayHoleBinding;
  }): void {
    this.stop();
    this.kind = 'shot';
    this.paused = false;
    this.finished = false;
    this.playbackSpeed = 1;
    this.viewMode = params.initialViewMode ?? 'follow';
    this.courseName = params.courseName;
    this.requestedByAlias = params.requestedByAlias;
    this.mode = params.mode;
    this.ballCollisions = params.ballCollisions;
    this.players.clear();
    for (const p of params.players) {
      this.players.set(p.clientId, { ...p });
    }
    const primary = cloneRecordedShot(params.shot);
    this.primaryShot = primary;
    this.primaryShotFired = false;
    const combined: RecordedShot[] = [primary];
    if (params.ballCollisions && params.companionShots && params.companionShots.length > 0) {
      const seenIds = new Set<string>([primary.id]);
      const minT = primary.snapshotTimeSec - 1e-4;
      const maxT = primary.hitTimeSec + MAX_SINGLE_SHOT_SEC;
      for (const cs of params.companionShots) {
        if (!cs || seenIds.has(cs.id)) continue;
        if (cs.holeIndex !== primary.holeIndex) continue;
        if (cs.shooterClientId === primary.shooterClientId) continue;
        if (cs.hitTimeSec < minT || cs.hitTimeSec > maxT) continue;
        seenIds.add(cs.id);
        combined.push(cloneRecordedShot(cs));
      }
      combined.sort((a, b) => {
        if (a.hitTimeSec !== b.hitTimeSec) {
          return a.hitTimeSec - b.hitTimeSec;
        }
        if (a.id === primary.id) return -1;
        if (b.id === primary.id) return 1;
        return a.id.localeCompare(b.id);
      });
    }
    this.shots = combined;
    this.holeNumbers = [primary.holeIndex];
    this.activeHoleIndex = primary.holeIndex;
    this.bindHole(params.binding);
  }

  /**
   * Starts a full saved match replay (Solo Watch Replay viewer).
   * Caller must inspect `getRequiredHoleIndex()` and call `bindHole(...)` whenever
   * `needsHoleBinding()` is true (at start and on hole transitions).
   */
  startMatchReplay(
    replay: ReplayFile,
    initialViewMode: ReplayCameraViewMode = 'follow'
  ): void {
    this.stop();
    this.kind = 'match';
    this.paused = false;
    this.finished = false;
    this.playbackSpeed = 1;
    this.viewMode = initialViewMode;
    this.courseName = replay.courseName;
    this.requestedByAlias = '';
    this.mode = replay.mode;
    this.ballCollisions = replay.ballCollisions;
    this.players.clear();
    for (const p of replay.players) {
      this.players.set(p.clientId, { ...p });
    }
    this.shots = replay.shots
      .map(cloneRecordedShot)
      .sort((a, b) =>
        a.holeIndex !== b.holeIndex
          ? a.holeIndex - b.holeIndex
          : a.hitTimeSec - b.hitTimeSec
      );
    const holeSet = new Set<number>();
    for (const s of this.shots) holeSet.add(s.holeIndex);
    this.holeNumbers = Array.from(holeSet).sort((a, b) => a - b);
    this.activeHoleIndex = this.holeNumbers[0] ?? 0;
    this.boundHoleIndex = -1;
  }

  /**
   * Binds the compiled hole geometry & moving-obstacle sampler to the isolated
   * replay `PhysicsWorld` and initializes the timeline 500 ms before the first shot.
   */
  bindHole(binding: ReplayHoleBinding, startAtHoleShotIndex = 0): void {
    this.disposeWorld();
    this.boundHoleIndex = binding.holeIndex;
    this.activeHoleIndex = binding.holeIndex;
    this.obstacleSampler = binding.obstacleSampler;
    this.onPhysicsEvent = binding.onPhysicsEvent;

    this.replayWorld = new PhysicsWorld({
      triangles: [],
      bvh: binding.bvh,
      cups: binding.cups,
      oobMinY: binding.oobMinY,
      waterLevel: binding.waterLevel,
      gravity: binding.gravity,
      ballCollisions: this.ballCollisions,
      teeClearZonePosition:
        this.ballCollisions && this.mode === 'simultaneous'
          ? binding.teePosition
          : null,
      keepOobBallsOffCourse: this.mode === 'turn_based',
    });
    if (this.obstacleSampler) {
      this.replayWorld.setDynamicTriangles(
        this.obstacleSampler.dynamicTriangles
      );
    }
    this.replayUnsub = this.replayWorld.onEvent((ev) => {
      if (this.kind === 'shot' && ev.type === 'ball_hit') {
        const aTracked = this.trackedSingleShotBalls.has(ev.pair.ballAId);
        const bTracked = this.trackedSingleShotBalls.has(ev.pair.ballBId);
        if (aTracked && !bTracked) {
          this.trackedSingleShotBalls.add(ev.pair.ballBId);
        } else if (bTracked && !aTracked) {
          this.trackedSingleShotBalls.add(ev.pair.ballAId);
        }
      }
      const shooterId = ev.type === 'ball_hit' ? ev.pair.ballAId : ev.ballId;
      this.onPhysicsEvent?.(ev, shooterId);
    });

    this.holeShots = this.shots.filter((s) => s.holeIndex === binding.holeIndex);
    const clampedIdx = Math.max(
      0,
      Math.min(Math.max(0, this.holeShots.length - 1), startAtHoleShotIndex)
    );
    this.nextHoleShotCursor = clampedIdx;
    this.fixedLoop.reset();
    this.stationarySec = 0;
    this.holeDoneHoldSec = 0;
    this.singleShotDoneHoldSec = 0;
    this.shotElapsedSec = 0;
    this.primaryShotFired = false;
    this.trackedSingleShotBalls.clear();
    if (this.kind === 'shot' && this.primaryShot) {
      this.trackedSingleShotBalls.add(this.primaryShot.shooterClientId);
    }

    const firstShot =
      this.kind === 'shot' && this.primaryShot
        ? this.primaryShot
        : this.holeShots[clampedIdx];
    if (firstShot) {
      this.simTimeSec = firstShot.snapshotTimeSec;
      this.focusClientId = firstShot.shooterClientId;
      this.currentGlobalShotIndex =
        this.kind === 'shot'
          ? 0
          : Math.max(
              0,
              this.shots.findIndex((s) => s.id === firstShot.id)
            );
      if (this.obstacleSampler) {
        this.obstacleSampler.update(this.simTimeSec);
      }
      this.seedBallsFromSnapshot(firstShot.preShotBalls, binding.teePosition);
    } else {
      this.simTimeSec = 0;
      this.focusClientId = null;
      if (this.obstacleSampler) {
        this.obstacleSampler.update(this.simTimeSec);
      }
    }
    this.refreshSnapshots();
  }

  jumpToHole(holeIndex: number): boolean {
    if (this.kind !== 'match' || !this.holeNumbers.includes(holeIndex)) {
      return false;
    }
    this.finished = false;
    this.paused = false;
    this.activeHoleIndex = holeIndex;
    this.boundHoleIndex = -1;
    return true;
  }

  stepHole(delta: -1 | 1): boolean {
    if (this.kind !== 'match' || this.holeNumbers.length <= 1) {
      return false;
    }
    const curPos = this.holeNumbers.indexOf(this.activeHoleIndex);
    if (curPos < 0) return false;
    const nextPos = Math.max(
      0,
      Math.min(this.holeNumbers.length - 1, curPos + delta)
    );
    if (nextPos === curPos) return false;
    return this.jumpToHole(this.holeNumbers[nextPos]);
  }

  stepShot(delta: -1 | 1): { needsRebind: boolean; startAtHoleShotIndex: number } {
    if (this.kind !== 'match' || this.shots.length === 0) {
      return { needsRebind: false, startAtHoleShotIndex: 0 };
    }
    const targetGlobal = Math.max(
      0,
      Math.min(this.shots.length - 1, this.currentGlobalShotIndex + delta)
    );
    const shot = this.shots[targetGlobal];
    if (!shot) return { needsRebind: false, startAtHoleShotIndex: 0 };

    this.finished = false;
    const targetHoleShots = this.shots.filter(
      (s) => s.holeIndex === shot.holeIndex
    );
    const holeShotIdx = Math.max(
      0,
      targetHoleShots.findIndex((s) => s.id === shot.id)
    );
    if (shot.holeIndex !== this.boundHoleIndex) {
      this.activeHoleIndex = shot.holeIndex;
      this.boundHoleIndex = -1;
      return { needsRebind: true, startAtHoleShotIndex: holeShotIdx };
    }
    // Re-seed current bound hole right at 500ms before the chosen shot
    this.nextHoleShotCursor = holeShotIdx;
    this.currentGlobalShotIndex = targetGlobal;
    this.simTimeSec = shot.snapshotTimeSec;
    this.focusClientId = shot.shooterClientId;
    this.stationarySec = 0;
    this.holeDoneHoldSec = 0;
    this.shotElapsedSec = 0;
    this.fixedLoop.reset();
    this.seedBallsFromSnapshot(shot.preShotBalls, shot.lastSafePosition);
    if (this.obstacleSampler) {
      this.obstacleSampler.update(this.simTimeSec);
    }
    this.refreshSnapshots();
    return { needsRebind: false, startAtHoleShotIndex: holeShotIdx };
  }

  stop(): void {
    this.disposeWorld();
    this.kind = 'none';
    this.paused = false;
    this.finished = false;
    this.shots = [];
    this.primaryShot = null;
    this.primaryShotFired = false;
    this.trackedSingleShotBalls.clear();
    this.holeShots = [];
    this.holeNumbers = [];
    this.activeHoleIndex = -1;
    this.boundHoleIndex = -1;
    this.focusClientId = null;
    this.avatarShotsScratch.length = 0;
    this.snapshots.clear();
  }

  private disposeWorld(): void {
    this.replayUnsub?.();
    this.replayUnsub = null;
    this.replayWorld = null;
    this.obstacleSampler = null;
  }

  private seedBallsFromSnapshot(
    preShotBalls: readonly ReplayBallState[],
    fallbackPos: Vec3Tuple,
    preserveUnlistedBalls = false
  ): void {
    const world = this.replayWorld;
    if (!world) return;
    if (!preserveUnlistedBalls) {
      // Remove any existing balls before seeding exact snapshot
      for (const b of world.getAllBalls()) {
        world.removeBall(b.id);
      }
    }
    for (const bs of preShotBalls) {
      let ball = world.getBall(bs.clientId);
      if (!ball) {
        ball = world.spawnBall(bs.clientId, [
          bs.position[0],
          bs.position[1] - BALL_RADIUS,
          bs.position[2],
        ]);
      }
      ball.position = [bs.position[0], bs.position[1], bs.position[2]];
      ball.velocity = [bs.velocity[0], bs.velocity[1], bs.velocity[2]];
      ball.lastSafePosition = [
        bs.lastSafePosition[0],
        bs.lastSafePosition[1],
        bs.lastSafePosition[2],
      ];
      ball.atRest = bs.atRest;
      ball.sunk = bs.sunk;
      ball.inCup = bs.sunk;
      ball.inPlay = bs.inPlay;
      ball.oobOffCourse = Boolean(bs.oobOffCourse);
      if (bs.atRest && !bs.sunk && bs.ridingOwnerId && bs.ridingLocalPos) {
        ball.ridingOwnerId = bs.ridingOwnerId;
        ball.ridingLocalPos = [
          bs.ridingLocalPos[0],
          bs.ridingLocalPos[1],
          bs.ridingLocalPos[2],
        ];
        ball.lastSafeRidingOwnerId = bs.ridingOwnerId;
        ball.lastSafeRidingLocalPos = [
          bs.ridingLocalPos[0],
          bs.ridingLocalPos[1],
          bs.ridingLocalPos[2],
        ];
      } else {
        ball.ridingOwnerId = null;
      }
    }
    // Always ensure the upcoming shooter's ball is visibly in-play at its pre-shot
    // address position during the 1s lead-in (even if a Turn-Based turn started < 1s ago
    // or a rolling sample captured `inPlay: false` / `oobOffCourse: true`!).
    const primaryTarget =
      this.kind === 'shot' && this.primaryShot
        ? this.primaryShot
        : this.holeShots[this.nextHoleShotCursor];
    if (primaryTarget) {
      const existing = world.getBall(primaryTarget.shooterClientId);
      const needsPlacement =
        !existing ||
        !existing.inPlay ||
        existing.sunk ||
        existing.oobOffCourse;
      if (needsPlacement) {
        const p =
          primaryTarget.position ?? primaryTarget.lastSafePosition ?? fallbackPos;
        const placed = world.setBallRestingState(
          primaryTarget.shooterClientId,
          [p[0], p[1], p[2]],
          false,
          Math.max(0, primaryTarget.strokeCount - 1)
        );
        placed.inPlay = true;
        placed.oobOffCourse = false;
      }
    }
    if (this.kind === 'shot') {
      // Ensure any companion shooter missing from preShotBalls is visible at address before swinging
      for (let i = 0; i < this.holeShots.length; i++) {
        const cs = this.holeShots[i];
        if (cs.id === this.primaryShot?.id || cs.kind !== 'putt') continue;
        if (!world.getBall(cs.shooterClientId)) {
          const p = cs.position ?? cs.lastSafePosition ?? fallbackPos;
          const placed = world.setBallRestingState(
            cs.shooterClientId,
            [p[0], p[1], p[2]],
            false,
            Math.max(0, cs.strokeCount - 1)
          );
          placed.inPlay = true;
          placed.oobOffCourse = false;
        }
      }
    }
    world.syncRidingBalls();
    world.refreshTeeGhosts();
    world.markOverlappingPairsIgnored();
  }

  private applyRecordedShot(shot: RecordedShot): void {
    const world = this.replayWorld;
    if (!world) return;
    let ball = world.getBall(shot.shooterClientId);

    // In Simultaneous + Ball Collisions replays, mirror live rollback validity:
    // if an earlier collision already put this ball into motion, knocked it into
    // the cup, or (in chronological match replays) displaced it > 1.5 cm from
    // where the player swung, skip the invalidated shot instead of teleporting
    // the ball and double-firing!
    if (
      ball &&
      this.mode === 'simultaneous' &&
      this.ballCollisions &&
      (this.kind === 'match' || shot.id !== this.primaryShot?.id)
    ) {
      if (shot.kind === 'reset') {
        if (ball.sunk) return;
      } else if (shot.kind === 'putt') {
        const drift = Math.hypot(
          ball.position[0] - shot.position[0],
          ball.position[1] - shot.position[1],
          ball.position[2] - shot.position[2]
        );
        if (
          !ball.atRest ||
          ball.sunk ||
          (this.kind === 'match' && drift > 0.015)
        ) {
          return;
        }
      }
    }

    if (!ball) {
      ball = world.spawnBall(shot.shooterClientId, [
        shot.position[0],
        shot.position[1] - BALL_RADIUS,
        shot.position[2],
      ]);
    }
    ball.position = [shot.position[0], shot.position[1], shot.position[2]];
    ball.velocity = [shot.velocity[0], shot.velocity[1], shot.velocity[2]];
    ball.lastSafePosition = [
      shot.lastSafePosition[0],
      shot.lastSafePosition[1],
      shot.lastSafePosition[2],
    ];
    ball.atRest = shot.kind === 'reset';
    ball.sunk = false;
    ball.inCup = false;
    ball.inPlay = true;
    ball.oobOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckTimer = 0;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.strokes = shot.strokeCount;
    ball.ridingOwnerId = null;
    world.refreshTeeGhosts();
    world.markOverlappingPairsIgnored();

    if (this.kind === 'shot') {
      // Keep camera & focus locked to the primary replayed shooter even when
      // concurrent companion shots fire during a ball-collisions replay!
      this.focusClientId =
        this.primaryShot?.shooterClientId ?? shot.shooterClientId;
      if (shot.id === this.primaryShot?.id) {
        this.primaryShotFired = true;
        this.shotElapsedSec = 0;
      }
      this.stationarySec = 0;
      if (this.trackedSingleShotBalls.has(shot.shooterClientId)) {
        this.singleShotDoneHoldSec = 0;
      }
    } else {
      this.focusClientId = shot.shooterClientId;
      this.stationarySec = 0;
      this.shotElapsedSec = 0;
    }

    if (shot.kind === 'putt') {
      this.onPhysicsEvent?.(
        {
          type: 'putt',
          ballId: shot.shooterClientId,
          speed: shot.impactSpeed,
          sweetSpot: shot.sweetSpot,
        },
        shot.shooterClientId
      );
    }
  }

  private areAllBallsStationary(): boolean {
    const world = this.replayWorld;
    if (!world) return true;
    for (const b of world.getAllBalls()) {
      if (b.inPlay && !b.atRest && !b.sunk && !b.oobOffCourse) {
        return false;
      }
    }
    return true;
  }

  private areTrackedSingleShotBallsStationary(): boolean {
    const world = this.replayWorld;
    if (!world) return true;
    if (this.trackedSingleShotBalls.size === 0) {
      return this.areAllBallsStationary();
    }
    for (const id of this.trackedSingleShotBalls) {
      const b = world.getBall(id);
      if (b && b.inPlay && !b.atRest && !b.sunk && !b.oobOffCourse) {
        return false;
      }
    }
    return true;
  }

  update(dt: number): void {
    if (
      this.kind === 'none' ||
      this.paused ||
      this.finished ||
      !this.replayWorld ||
      this.needsHoleBinding()
    ) {
      return;
    }

    const clampedDt = Math.max(0, Math.min(0.1, dt)) * this.playbackSpeed;
    this.fixedLoop.advance(clampedDt, (stepDt) => {
      if (!this.replayWorld || this.finished) return;
      this.simTimeSec += stepDt;
      if (
        this.kind === 'shot'
          ? this.primaryShotFired
          : this.nextHoleShotCursor > 0
      ) {
        this.shotElapsedSec += stepDt;
      }

      if (this.obstacleSampler) {
        this.obstacleSampler.update(this.simTimeSec);
        this.replayWorld.syncRidingBalls();
      }

      // Fire any shots whose exact hitTimeSec has arrived!
      while (
        this.nextHoleShotCursor < this.holeShots.length &&
        this.simTimeSec >= this.holeShots[this.nextHoleShotCursor].hitTimeSec - 1e-5
      ) {
        const shot = this.holeShots[this.nextHoleShotCursor];
        if (this.kind !== 'shot') {
          this.currentGlobalShotIndex = Math.max(
            0,
            this.shots.findIndex((s) => s.id === shot.id)
          );
        }
        this.applyRecordedShot(shot);
        this.nextHoleShotCursor += 1;
      }

      this.replayWorld.step(stepDt);

      if (this.kind === 'shot') {
        const trackedStationary = this.areTrackedSingleShotBallsStationary();
        if (
          this.primaryShotFired &&
          (trackedStationary || this.shotElapsedSec >= MAX_SINGLE_SHOT_SEC)
        ) {
          this.singleShotDoneHoldSec += stepDt;
          if (this.singleShotDoneHoldSec >= SINGLE_SHOT_HOLD_AFTER_SETTLE_SEC) {
            this.finished = true;
          }
        } else {
          this.singleShotDoneHoldSec = 0;
        }
        return;
      }

      const allStationary = this.areAllBallsStationary();

      // Full match replay: gap skipping + automatic hole advancement
      if (this.nextHoleShotCursor < this.holeShots.length) {
        if (allStationary) {
          this.stationarySec += stepDt;
          const nextShot = this.holeShots[this.nextHoleShotCursor];
          const targetLeadTime = Math.max(
            0,
            nextShot.hitTimeSec - REPLAY_PRE_SHOT_LEAD_SEC
          );
          if (
            this.stationarySec >= REPLAY_POST_STOP_HOLD_SEC &&
            targetLeadTime > this.simTimeSec + 0.02
          ) {
            // Skip dead gap: jump from 300ms post-stationary to 1000ms before next putt!
            this.simTimeSec = nextShot.snapshotTimeSec;
            this.stationarySec = 0;
            this.focusClientId = nextShot.shooterClientId;
            if (this.obstacleSampler) {
              this.obstacleSampler.update(this.simTimeSec);
            }
            if (nextShot.preShotBalls.length > 0) {
              this.seedBallsFromSnapshot(
                nextShot.preShotBalls,
                nextShot.lastSafePosition,
                true
              );
            }
          }
        } else {
          this.stationarySec = 0;
        }
      } else {
        // All shots on this hole have fired — wait briefly after balls stop, then advance hole
        if (allStationary || this.shotElapsedSec >= MAX_SINGLE_SHOT_SEC) {
          this.holeDoneHoldSec += stepDt;
          if (this.holeDoneHoldSec >= HOLE_END_HOLD_SEC) {
            const curHolePos = this.holeNumbers.indexOf(this.activeHoleIndex);
            if (curHolePos >= 0 && curHolePos + 1 < this.holeNumbers.length) {
              this.activeHoleIndex = this.holeNumbers[curHolePos + 1];
              this.boundHoleIndex = -1;
            } else {
              this.finished = true;
            }
          }
        }
      }
    });

    this.refreshSnapshots();
  }

  private refreshSnapshots(): void {
    this.snapshots.clear();
    const world = this.replayWorld;
    if (!world) return;
    const strokeId =
      this.kind === 'shot'
        ? (this.primaryShot?.id ?? 'replay')
        : (this.holeShots[Math.max(0, this.nextHoleShotCursor - 1)]?.id ??
          'replay');
    for (const b of world.getAllBalls()) {
      if (!b.inPlay) continue;
      this.snapshots.set(b.id, {
        clientId: b.id,
        strokeId,
        holeIndex: this.activeHoleIndex,
        position: [b.position[0], b.position[1], b.position[2]],
        velocity: [b.velocity[0], b.velocity[1], b.velocity[2]],
        moving: !b.atRest && !b.sunk && !b.oobOffCourse,
        sunk: b.sunk,
        offCourse: b.oobOffCourse,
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

  getStatus(): ReplayPlaybackStatus {
    const focusInfo = this.focusClientId
      ? this.players.get(this.focusClientId)
      : undefined;
    return {
      active: this.kind !== 'none',
      kind: this.kind,
      paused: this.paused,
      finished: this.finished,
      playbackSpeed: this.playbackSpeed,
      viewMode: this.viewMode,
      holeIndex: this.activeHoleIndex,
      holeNumbers: [...this.holeNumbers],
      shotIndex: this.kind === 'shot' ? 0 : this.currentGlobalShotIndex,
      totalShots:
        this.kind === 'shot' ? (this.primaryShot ? 1 : 0) : this.shots.length,
      focusClientId: this.focusClientId,
      focusAlias: focusInfo?.alias ?? 'Player',
      requestedByAlias: this.requestedByAlias,
      courseName: this.courseName,
      simTimeSec: this.simTimeSec,
    };
  }
}
