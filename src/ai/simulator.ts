import type { DynamicSurfaceMotion, Vec3Tuple } from '../core/types.ts';
import { compileHole, type CompiledHole } from '../course/compiler.ts';
import type {
  CourseDefinition,
  HoleDefinition,
  MotionPath,
} from '../course/schema.ts';
import { TriangleBVH } from '../physics/bvh.ts';
import { BALL_RADIUS, FIXED_PHYSICS_DT } from '../physics/constants.ts';
import { resolveRidingWorldPosition } from '../physics/moving-obstacles.ts';
import {
  createDefaultPutterState,
  type PutterHeadState,
} from '../physics/putter-impact.ts';
import {
  PhysicsWorld,
  type BallState,
  type PhysicsEvent,
} from '../physics/world.ts';
import { HoleGeodesicField } from './geodesic.ts';
import type { AiOobReason, AiShotOutcome, AiShotSpec } from './types.ts';

const SIM_BALL_ID = 'ai-ball';
export const AI_MIN_CLUB_SPEED = 0.22;
export const AI_MAX_CLUB_SPEED = 6.35; // Matches desktop/VR playable clubhead speed cap (6.4 m/s)

export interface SimulateShotOptions {
  /** Simulation step rate in Hz (120 for fast screening, 240 for exact verification). */
  simHz?: number;
  /** Maximum physical roll duration in seconds before timing out as unsettled. */
  maxDurationSec?: number;
  /** Whether to record a polyline trail (default true). */
  recordTrail?: boolean;
  /** Minimum distance between sampled trail points in meters (default 0.22). */
  trailSampleDist?: number;
  /** Optional platform-local coordinates if ball starts riding a moving surface. */
  startRidingLocalPos?: Vec3Tuple | null;
}

/**
 * Estimates a representative motion cycle period (seconds) across all animated
 * obstacles and motion paths on a hole so the solver can sample timing phases.
 */
export function estimateHoleObstaclePeriodSec(holeDef: HoleDefinition): number {
  const periods: number[] = [];

  for (const obs of holeDef.obstacles ?? []) {
    if (
      obs.kind === 'rotating_windmill' ||
      obs.kind === 'sliding_gate' ||
      obs.kind === 'pendulum_blocker' ||
      obs.kind === 'rotating_sweeper'
    ) {
      const spd = Math.abs(obs.speed ?? 1.2);
      if (spd > 0.05) {
        const p = (Math.PI * 2) / spd;
        if (Number.isFinite(p) && p > 0.2 && p < 60) {
          periods.push(p);
        }
      }
    }
  }

  const collectMotion = (motion?: MotionPath) => {
    if (!motion || motion.enabled === false || !motion.keyframes?.length) {
      return;
    }
    let total = Math.max(0, motion.startDelaySec ?? 0);
    for (const kf of motion.keyframes) {
      total += Math.max(0, kf.durationSec ?? 0) + Math.max(0, kf.delaySec ?? 0);
    }
    if (motion.alternate) total *= 2;
    if (total > 0.2 && total < 60) {
      periods.push(total);
    }
  };

  for (const p of holeDef.pieces ?? []) collectMotion(p.motion);
  for (const s of holeDef.splines ?? []) collectMotion(s.motion);
  for (const poly of holeDef.polygons ?? []) collectMotion(poly.motion);
  for (const sol of holeDef.solids ?? []) collectMotion(sol.motion);
  for (const g of holeDef.groups ?? []) collectMotion(g.motion);
  for (const obs of holeDef.obstacles ?? []) collectMotion(obs.motion);

  if (periods.length === 0) return 4.0;
  periods.sort((a, b) => a - b);
  return periods[Math.floor(periods.length / 2)];
}

/**
 * Reusable headless single-ball physics simulator backed by PuttPutt's exact
 * `PhysicsWorld`, `TriangleBVH`, `MovingObstacleController`, and `applyPutterStrike`.
 * Zero DOM/WebGL dependencies — runs identically in Node CLI and browser Web Workers.
 */
export class HoleSimulator {
  readonly course: CourseDefinition;
  readonly holeDef: HoleDefinition;
  readonly holeIndex: number;
  readonly compiled: CompiledHole;
  readonly bvh: TriangleBVH;
  readonly geodesic: HoleGeodesicField;
  readonly world: PhysicsWorld;
  readonly hasMovingObstacles: boolean;
  readonly obstaclePeriodSec: number;
  readonly teeBallPos: Vec3Tuple;

  private readonly putter: PutterHeadState = createDefaultPutterState();
  private readonly scratchRidingPos: Vec3Tuple = [0, 0, 0];
  private readonly nearOwnersScratch = new Set<string>();
  private readonly motionByOwner = new Map<string, DynamicSurfaceMotion>();
  private activeEventState: {
    bounces: number;
    wentOob: boolean;
    oobReason: AiOobReason;
    sunkCupId: string | null;
  } = { bounces: 0, wentOob: false, oobReason: null, sunkCupId: null };

  simulationsRun = 0;
  unsettledCount = 0;

  constructor(
    course: CourseDefinition,
    holeIndex: number,
    precompiled?: CompiledHole
  ) {
    this.course = course;
    this.holeIndex = holeIndex;
    this.holeDef = course.holes[holeIndex];
    this.compiled =
      precompiled ??
      compileHole(
        this.holeDef,
        course.environment.terrainColor,
        course.environment.groundColor
      );

    this.bvh = new TriangleBVH(this.compiled.staticTriangles);
    const cups = this.compiled.cups.map((c) => ({
      id: c.id,
      position: c.position,
      normal: c.normal,
    }));

    this.world = new PhysicsWorld({
      triangles: this.compiled.staticTriangles,
      bvh: this.bvh,
      cups,
      oobMinY: this.holeDef.oobMinY,
      waterLevel: course.environment.waterLevel,
      gravity: this.compiled.gravity,
      ballCollisions: false,
      keepOobBallsOffCourse: false,
    });
    this.world.setDynamicTriangles(
      this.compiled.movingObstacles.dynamicTriangles
    );
    for (const tri of this.compiled.movingObstacles.dynamicTriangles) {
      const m = tri.motion;
      if (m?.ownerId && !this.motionByOwner.has(m.ownerId)) {
        this.motionByOwner.set(m.ownerId, m);
      }
    }
    this.hasMovingObstacles = this.compiled.movingObstacles.hasObstacles();
    this.obstaclePeriodSec = this.hasMovingObstacles
      ? estimateHoleObstaclePeriodSec(this.holeDef)
      : 0;

    this.teeBallPos = [
      this.compiled.tee.position[0],
      this.compiled.tee.position[1] + BALL_RADIUS + 0.001,
      this.compiled.tee.position[2],
    ];

    this.geodesic = new HoleGeodesicField(
      this.compiled.staticTriangles,
      this.bvh,
      cups,
      this.compiled.tee.position,
      this.compiled.movingObstacles.dynamicTriangles
    );

    this.world.onEvent((ev: PhysicsEvent) => {
      if (ev.type === 'bounce') {
        // Count genuine wall/bumper/stone bank impacts (not minor turf/cup drops)
        if (
          (ev.material === 'wood_bumper' ||
            ev.material === 'elastic_bumper' ||
            ev.material === 'stone') &&
          ev.speed > 0.25
        ) {
          this.activeEventState.bounces++;
        }
      } else if (ev.type === 'oob') {
        this.activeEventState.wentOob = true;
        if (ev.reason === 'water') this.activeEventState.oobReason = 'water';
        else if (ev.reason === 'lava') this.activeEventState.oobReason = 'lava';
        else if (ev.reason === 'off_green')
          this.activeEventState.oobReason = 'off_course';
        else this.activeEventState.oobReason = 'fall';
      } else if (ev.type === 'sunk') {
        this.activeEventState.sunkCupId = ev.cupId;
      }
    });

    this.world.spawnBall(SIM_BALL_ID, this.compiled.tee.position);
  }

  private resetBallAt(
    ballCenterPos: Vec3Tuple,
    ridingOwnerId: string | null,
    ridingLocalPos: Vec3Tuple | null
  ): BallState {
    const ball = this.world.getBall(SIM_BALL_ID)!;
    let px = ballCenterPos[0];
    let py = ballCenterPos[1];
    let pz = ballCenterPos[2];
    if (ridingOwnerId && ridingLocalPos) {
      resolveRidingWorldPosition(
        {
          position: ballCenterPos,
          ridingOwnerId,
          ridingLocalPos,
        },
        (id) => this.motionByOwner.get(id),
        this.scratchRidingPos
      );
      px = this.scratchRidingPos[0];
      py = this.scratchRidingPos[1];
      pz = this.scratchRidingPos[2];
    }
    ball.position[0] = px;
    ball.position[1] = py;
    ball.position[2] = pz;
    ball.velocity[0] = 0;
    ball.velocity[1] = 0;
    ball.velocity[2] = 0;
    ball.lastSafePosition[0] = px;
    ball.lastSafePosition[1] = py;
    ball.lastSafePosition[2] = pz;
    ball.previousSafePositions.length = 0;
    ball.resetPenaltyPaid = false;
    ball.atRest = true;
    ball.sunk = false;
    ball.inCup = false;
    ball.inPlay = true;
    ball.teeGhost = false;
    ball.oobOffCourse = false;
    ball.sunkCupId = null;
    ball.grounded = true;
    ball.groundNormal[0] = 0;
    ball.groundNormal[1] = 1;
    ball.groundNormal[2] = 0;
    ball.groundMaterial = 'fairway';
    ball.groundOffCourse = false;
    ball.sleepTimer = 0;
    ball.slowSettleTimer = 0;
    ball.cupSettleTimer = 0;
    ball.stuckAnchorPos[0] = px;
    ball.stuckAnchorPos[1] = py;
    ball.stuckAnchorPos[2] = pz;
    ball.stuckTimer = 0;
    ball.inWater = false;
    ball.waterRestTimer = 0;
    ball.waterDriftTimer = 0;
    ball.sinkingLiquid = null;
    ball.sinkSurfaceY = 0;
    ball.sinkTimer = 0;
    ball.splashCooldown = 0;
    ball.ridingOwnerId = ridingOwnerId;
    if (ridingLocalPos) {
      ball.ridingLocalPos[0] = ridingLocalPos[0];
      ball.ridingLocalPos[1] = ridingLocalPos[1];
      ball.ridingLocalPos[2] = ridingLocalPos[2];
    } else {
      ball.ridingLocalPos[0] = 0;
      ball.ridingLocalPos[1] = 0;
      ball.ridingLocalPos[2] = 0;
    }
    ball.ridingLocalNormal[0] = 0;
    ball.ridingLocalNormal[1] = 1;
    ball.ridingLocalNormal[2] = 0;
    ball.lastSafeRidingOwnerId = ridingOwnerId;
    ball.lastSafeRidingLocalPos[0] = ball.ridingLocalPos[0];
    ball.lastSafeRidingLocalPos[1] = ball.ridingLocalPos[1];
    ball.lastSafeRidingLocalPos[2] = ball.ridingLocalPos[2];
    ball.boostTimeUsed = 0;
    ball.strikeCooldown = 0;
    ball.rimSoundCooldown = 0;
    ball.strokes = 0;
    return ball;
  }

  /**
   * Simulates a single putt starting from `startPos` using PuttPutt's unified
   * `applyPutterStrike` physics model until the ball sinks, settles, or goes OOB.
   */
  simulateShot(
    startPos: Vec3Tuple,
    shot: AiShotSpec,
    options: SimulateShotOptions = {},
    startRidingOwnerId: string | null = null
  ): AiShotOutcome {
    this.simulationsRun++;
    const simHz = options.simHz ?? 240;
    const dt = simHz === 240 ? FIXED_PHYSICS_DT : 1 / simHz;
    const maxDurationSec = options.maxDurationSec ?? 15.5;
    const maxSteps = Math.ceil(maxDurationSec / dt);
    const recordTrail = options.recordTrail ?? true;
    const trailSampleDist = options.trailSampleDist ?? 0.22;

    let elapsedObstacleTime = Math.max(0, shot.releaseTimeSec);
    if (this.hasMovingObstacles) {
      this.compiled.movingObstacles.physics.update(
        elapsedObstacleTime,
        startPos,
        2.0,
        startRidingOwnerId
      );
    }

    const ball = this.resetBallAt(
      startPos,
      startRidingOwnerId,
      options.startRidingLocalPos ?? null
    );
    const launchX = ball.position[0];
    const launchY = ball.position[1];
    const launchZ = ball.position[2];

    const speed = Math.max(
      AI_MIN_CLUB_SPEED,
      Math.min(AI_MAX_CLUB_SPEED, shot.clubSpeed)
    );
    const sinY = Math.sin(shot.aimYawRad);
    const cosY = Math.cos(shot.aimYawRad);
    const fwdX = -sinY;
    const fwdZ = -cosY;

    // Position the virtual putter head sweeping cleanly through the ball center
    const p = this.putter;
    p.active = true;
    p.visible = true;
    p.faceNormal[0] = fwdX;
    p.faceNormal[1] = 0;
    p.faceNormal[2] = fwdZ;
    p.rightAxis[0] = cosY;
    p.rightAxis[1] = 0;
    p.rightAxis[2] = -sinY;
    p.upAxis[0] = 0;
    p.upAxis[1] = 1;
    p.upAxis[2] = 0;
    p.previousPosition[0] = launchX - fwdX * 0.03;
    p.previousPosition[1] = launchY;
    p.previousPosition[2] = launchZ - fwdZ * 0.03;
    p.position[0] = launchX + fwdX * 0.01;
    p.position[1] = launchY;
    p.position[2] = launchZ + fwdZ * 0.01;
    p.velocity[0] = fwdX * speed;
    p.velocity[1] = 0;
    p.velocity[2] = fwdZ * speed;

    this.activeEventState.bounces = 0;
    this.activeEventState.wentOob = false;
    this.activeEventState.oobReason = null;
    this.activeEventState.sunkCupId = null;
    this.nearOwnersScratch.clear();
    if (startRidingOwnerId) {
      this.nearOwnersScratch.add(startRidingOwnerId);
    }
    if (this.hasMovingObstacles) {
      this.compiled.movingObstacles.physics.collectOwnersNearPoint(
        ball.position,
        0.65,
        this.nearOwnersScratch
      );
    }

    this.world.applyPutterStrike(SIM_BALL_ID, p, false);

    const trail: Vec3Tuple[] = recordTrail ? [[launchX, launchY, launchZ]] : [];
    let lastTrailX = launchX;
    let lastTrailY = launchY;
    let lastTrailZ = launchZ;
    let prevX = launchX;
    let prevY = launchY;
    let prevZ = launchZ;
    let lastOnCourseX = launchX;
    let lastOnCourseY = launchY;
    let lastOnCourseZ = launchZ;
    let wasOnCourse = true;
    let edgeExitPos: Vec3Tuple | null = null;
    let firstOffCoursePos: Vec3Tuple | null = null;
    let liquidEntryPos: Vec3Tuple | null = null;
    let traveledDist = 0;
    let maxAirHeight = 0;
    let groundBaseY = launchY;
    let steps = 0;

    const obstacleUpdateStride = simHz < 240 ? 4 : 1;
    const strideDt = dt * obstacleUpdateStride;
    for (steps = 0; steps < maxSteps; steps++) {
      elapsedObstacleTime += dt;
      if (this.hasMovingObstacles && steps % obstacleUpdateStride === 0) {
        const bSpd = Math.hypot(
          ball.velocity[0],
          ball.velocity[1],
          ball.velocity[2]
        );
        const cullRadius = Math.max(1.6, bSpd * strideDt * 2.5 + 0.85);
        this.compiled.movingObstacles.physics.update(
          elapsedObstacleTime,
          ball.position,
          cullRadius,
          ball.ridingOwnerId
        );
        this.compiled.movingObstacles.physics.collectOwnersNearPoint(
          ball.position,
          0.65,
          this.nearOwnersScratch
        );
        if (ball.ridingOwnerId) {
          this.nearOwnersScratch.add(ball.ridingOwnerId);
        }
      }
      this.world.step(dt);

      // Stop immediately on OOB BEFORE reading ball.position, because PhysicsWorld
      // resets ball.position back to lastSafePosition (the tee/start lie) on OOB!
      if (this.activeEventState.wentOob) {
        break;
      }

      const bx = ball.position[0];
      const by = ball.position[1];
      const bz = ball.position[2];

      traveledDist += Math.hypot(bx - prevX, by - prevY, bz - prevZ);

      const inLiquidNow = Boolean(ball.inWater || ball.sinkingLiquid);
      if (inLiquidNow && !liquidEntryPos) {
        liquidEntryPos = [bx, by, bz];
      }

      const onCourseNow =
        ball.grounded && !ball.groundOffCourse && !inLiquidNow;
      if (onCourseNow) {
        groundBaseY = by;
        lastOnCourseX = bx;
        lastOnCourseY = by;
        lastOnCourseZ = bz;
        wasOnCourse = true;
        // Returned to a playable surface (e.g. landed a jump) — clear any earlier leave-edge
        edgeExitPos = null;
        firstOffCoursePos = null;
      } else {
        if (wasOnCourse) {
          // Ball just crossed off a playable edge (either airborne off a ledge or onto off-course ground).
          // Record the edge exit point (skip if still right on top of the tee launch spot).
          const dFromLaunch = Math.hypot(
            lastOnCourseX - launchX,
            lastOnCourseZ - launchZ
          );
          if (dFromLaunch > 0.25) {
            edgeExitPos = [lastOnCourseX, lastOnCourseY, lastOnCourseZ];
          }
          wasOnCourse = false;
        }
        if (ball.grounded && ball.groundOffCourse && !firstOffCoursePos) {
          firstOffCoursePos = [bx, by, bz];
        }
        if (!ball.grounded && !inLiquidNow) {
          const air = by - groundBaseY;
          if (air > maxAirHeight) maxAirHeight = air;
        }
      }

      prevX = bx;
      prevY = by;
      prevZ = bz;

      if (recordTrail) {
        const dTrail = Math.hypot(
          bx - lastTrailX,
          by - lastTrailY,
          bz - lastTrailZ
        );
        if (dTrail >= trailSampleDist) {
          trail.push([bx, by, bz]);
          lastTrailX = bx;
          lastTrailY = by;
          lastTrailZ = bz;
        }
      }

      if (ball.sunk || ball.atRest) {
        break;
      }
    }

    const timedOut =
      !ball.sunk && !this.activeEventState.wentOob && !ball.atRest;
    // Only flag genuine full-horizon timeouts as unsettling slopes (not short margin/recovery probes)
    if (timedOut && maxDurationSec >= 14.0) {
      this.unsettledCount++;
    }

    const endPos: Vec3Tuple = [
      ball.position[0],
      ball.position[1],
      ball.position[2],
    ];
    if (recordTrail) {
      const last = trail[trail.length - 1];
      if (
        !last ||
        Math.hypot(
          endPos[0] - last[0],
          endPos[1] - last[1],
          endPos[2] - last[2]
        ) > 0.02
      ) {
        trail.push([...endPos]);
      }
    }

    const eventWentOob = this.activeEventState.wentOob;
    const eventOobReason = this.activeEventState.oobReason as AiOobReason;
    const wentOob = eventWentOob || timedOut;
    const oobReason: AiOobReason = eventWentOob
      ? eventOobReason
      : timedOut
        ? 'timeout'
        : null;
    let oobPos: Vec3Tuple | null = null;
    if (eventWentOob) {
      if (eventOobReason === 'water' || eventOobReason === 'lava') {
        // For in-course water/lava ponds, show the entry edge of the hazard;
        // for falling off a high cliff/island into surrounding ocean below, show the cliff exit edge.
        if (
          liquidEntryPos &&
          (!edgeExitPos || Math.abs(edgeExitPos[1] - liquidEntryPos[1]) <= 0.65)
        ) {
          oobPos = liquidEntryPos;
        } else {
          oobPos = edgeExitPos ?? liquidEntryPos ?? [prevX, prevY, prevZ];
        }
      } else {
        // For rolling/falling off the course, show the common course edge where it exited!
        oobPos = edgeExitPos ?? firstOffCoursePos ?? [prevX, prevY, prevZ];
      }
    }

    return {
      startPos: [launchX, launchY, launchZ],
      endPos,
      endRidingOwnerId: ball.ridingOwnerId,
      endTimeSec: elapsedObstacleTime,
      sunk: ball.sunk,
      sunkCupId: ball.sunkCupId ?? this.activeEventState.sunkCupId,
      wentOob,
      oobReason,
      oobPos,
      settled: ball.atRest && !wentOob,
      durationSec: steps * dt,
      bounces: this.activeEventState.bounces,
      maxAirHeight,
      traveledDist,
      endGeodesicDist: ball.sunk ? 0 : this.geodesic.sampleDistance(endPos),
      trail,
      nearDynamicOwners:
        this.nearOwnersScratch.size > 0
          ? Array.from(this.nearOwnersScratch)
          : [],
    };
  }

  /**
   * Returns the cycle period (seconds) relevant ONLY to the specific moving
   * obstacle/assembly `ownerIds` encountered by a shot (ignoring unrelated
   * animations elsewhere on the hole). Returns `0` if none are periodic.
   */
  getDynamicOwnersPeriodSec(ownerIds: readonly string[]): number {
    let best = 0;
    for (let i = 0; i < ownerIds.length; i++) {
      const p = this.compiled.movingObstacles.physics.getOwnerPeriodSec(
        ownerIds[i]
      );
      if (p > best) best = p;
    }
    return best;
  }

  /**
   * Simulates an entire multi-stroke sequence from `startPos` (defaults to the
   * hole tee) at the requested Hz (default exact 240 Hz) and returns all
   * per-stroke outcomes.
   */
  simulateSequence(
    shots: readonly AiShotSpec[],
    simHz = 240,
    startPos?: Vec3Tuple,
    startRidingOwnerId: string | null = null
  ): {
    sunk: boolean;
    wentOob: boolean;
    strokes: number;
    outcomes: AiShotOutcome[];
    totalBounces: number;
    usedJump: boolean;
  } {
    let curPos: Vec3Tuple = startPos
      ? [startPos[0], startPos[1], startPos[2]]
      : [...this.teeBallPos];
    let curRiding: string | null = startRidingOwnerId;
    let curTimeSec = shots[0]?.releaseTimeSec ?? 0;
    const outcomes: AiShotOutcome[] = [];
    let totalBounces = 0;
    let usedJump = false;

    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      const relTime = i === 0 ? s.releaseTimeSec : Math.max(curTimeSec, s.releaseTimeSec);
      const out = this.simulateShot(
        curPos,
        {
          aimYawRad: s.aimYawRad,
          clubSpeed: s.clubSpeed,
          releaseTimeSec: relTime,
        },
        { simHz, recordTrail: true },
        curRiding
      );
      outcomes.push(out);
      totalBounces += out.bounces;
      if (out.maxAirHeight > 0.14) usedJump = true;
      if (out.sunk) {
        return {
          sunk: true,
          wentOob: false,
          strokes: i + 1,
          outcomes,
          totalBounces,
          usedJump,
        };
      }
      if (out.wentOob) {
        return {
          sunk: false,
          wentOob: true,
          strokes: i + 1,
          outcomes,
          totalBounces,
          usedJump,
        };
      }
      curPos = out.endPos;
      curRiding = out.endRidingOwnerId;
      curTimeSec = out.endTimeSec + 0.1;
    }

    return {
      sunk: false,
      wentOob: false,
      strokes: shots.length,
      outcomes,
      totalBounces,
      usedJump,
    };
  }

  dispose(): void {
    this.compiled.dispose();
  }
}
