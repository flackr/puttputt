import type { Vec3Tuple } from '../core/types.ts';
import { isPipeSplineProfile } from '../course/schema.ts';
import { GRAVITY, PUTTER_MASS_TRANSFER } from '../physics/constants.ts';
import type { PathElevationProfile } from './geodesic.ts';
import {
  AI_MAX_CLUB_SPEED,
  AI_MIN_CLUB_SPEED,
  type HoleSimulator,
} from './simulator.ts';
import type { AiShotOutcome, AiShotSpec } from './types.ts';

export interface DiscoveredSolution {
  strokes: number;
  shots: AiShotSpec[];
  segments: Vec3Tuple[][];
  bounces: number;
  usedJump: boolean;
  usesMovingTiming: boolean;
  /** Resampled 3D polyline along the full tee-to-cup trajectory for topological clustering. */
  resampledPath: Vec3Tuple[];
  /** True when the verified rollout sinks into the cup; false for partial best-progress escape fallbacks. */
  reachedCup?: boolean;
}

interface BeamState {
  pos: Vec3Tuple;
  ridingOwnerId: string | null;
  timeSec: number;
  geodesicDist: number;
  directDist: number;
  shots: AiShotSpec[];
  segments: Vec3Tuple[][];
  bounces: number;
  usedJump: boolean;
  usesMovingTiming: boolean;
}

export interface SolverBudget {
  beamWidth: number;
  maxStrokes: number;
  radialDirsTee: number;
  radialDirsMid: number;
  refineBudget: number;
  timingPhases: number;
  compactFans: boolean;
}

export function getSolverBudget(
  preset: 'fast' | 'standard' | 'deep',
  authoredPar: number
): SolverBudget {
  const maxStrokes = Math.max(5, Math.min(8, authoredPar + 2));
  if (preset === 'fast') {
    return {
      beamWidth: 5,
      maxStrokes,
      radialDirsTee: 14,
      radialDirsMid: 6,
      refineBudget: 14,
      timingPhases: 3,
      compactFans: true,
    };
  }
  if (preset === 'deep') {
    return {
      beamWidth: 12,
      maxStrokes: Math.max(6, Math.min(9, authoredPar + 3)),
      radialDirsTee: 26,
      radialDirsMid: 10,
      refineBudget: 30,
      timingPhases: 5,
      compactFans: false,
    };
  }
  return {
    beamWidth: 8,
    maxStrokes,
    radialDirsTee: 20,
    radialDirsMid: 8,
    refineBudget: 20,
    timingPhases: 4,
    compactFans: false,
  };
}

/** Deterministic fast PRNG (Mulberry32). */
export function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Estimates putter clubhead speed (m/s) needed to roll `distMeters`,
 * accounting for peak intermediate hill/ridge rise and surface rolling friction.
 */
export function estimateClubSpeedForDistance(
  distMeters: number,
  deltaY = 0,
  gravity = GRAVITY,
  effectiveFriction = 0.068
): number {
  const mu = Math.max(0.012, Math.min(0.65, effectiveFriction));
  const climb = Math.max(0, deltaY);
  // Extra 1.25x crest margin ensures the ball clears ridges/ramps instead of rolling back!
  const energy = Math.max(
    0.05,
    2 * gravity * (mu * Math.max(0.18, distMeters) + climb * 1.28)
  );
  const ballSpeed = Math.sqrt(energy);
  const clubSpeed = ballSpeed / PUTTER_MASS_TRANSFER;
  return Math.max(AI_MIN_CLUB_SPEED, Math.min(AI_MAX_CLUB_SPEED, clubSpeed));
}

export function estimateClubSpeedForProfile(
  profile: PathElevationProfile,
  gravity = GRAVITY
): number {
  return estimateClubSpeedForDistance(
    profile.pathLength,
    Math.max(profile.maxRise, profile.netDeltaY),
    gravity,
    profile.avgFriction
  );
}

function normalizeAngle(rad: number): number {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function angleDiff(a: number, b: number): number {
  return Math.abs(normalizeAngle(a - b));
}

/**
 * Resamples a multi-segment 3D trajectory into `count` evenly-spaced points
 * along arc length for comparing route topology cleanly.
 */
export function resampleTrajectory(
  segments: readonly Vec3Tuple[][],
  count = 20
): Vec3Tuple[] {
  const flat: Vec3Tuple[] = [];
  for (const seg of segments) {
    for (const pt of seg) {
      if (flat.length === 0) {
        flat.push(pt);
      } else {
        const prev = flat[flat.length - 1];
        if (
          Math.hypot(pt[0] - prev[0], pt[1] - prev[1], pt[2] - prev[2]) > 0.02
        ) {
          flat.push(pt);
        }
      }
    }
  }
  if (flat.length === 0) return [];
  if (flat.length === 1) {
    return Array.from({ length: count }, () => [...flat[0]] as Vec3Tuple);
  }

  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 1; i < flat.length; i++) {
    const a = flat[i - 1];
    const b = flat[i];
    total += Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    cumLen.push(total);
  }
  if (total < 1e-4) {
    return Array.from({ length: count }, () => [...flat[0]] as Vec3Tuple);
  }

  const out: Vec3Tuple[] = [];
  let segIdx = 0;
  for (let k = 0; k < count; k++) {
    const target = (k / (count - 1)) * total;
    while (segIdx < cumLen.length - 2 && cumLen[segIdx + 1] < target) {
      segIdx++;
    }
    const d0 = cumLen[segIdx];
    const d1 = cumLen[segIdx + 1];
    const span = Math.max(1e-6, d1 - d0);
    const t = Math.max(0, Math.min(1, (target - d0) / span));
    const a = flat[segIdx];
    const b = flat[segIdx + 1];
    out.push([
      a[0] + (b[0] - a[0]) * t,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ]);
  }
  return out;
}

/**
 * Computes average and maximum 3D separation between two resampled paths.
 */
export function compareResampledPaths(
  a: readonly Vec3Tuple[],
  b: readonly Vec3Tuple[]
): { avgDist: number; maxDist: number } {
  const n = Math.min(a.length, b.length);
  if (n === 0) return { avgDist: 0, maxDist: 0 };
  let sum = 0;
  let maxD = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.hypot(
      a[i][0] - b[i][0],
      a[i][1] - b[i][1],
      a[i][2] - b[i][2]
    );
    sum += d;
    if (d > maxD) maxD = d;
  }
  return { avgDist: sum / n, maxDist: maxD };
}

/**
 * Generates high-signal, ridge/ice-aware candidate shots from `state`:
 *  - String-pulled line-of-sight geodesic corridor aim (never aims into corner walls!)
 *  - Direct-to-cup aim (when unobstructed or for jump shortcuts)
 *  - Wall bank-shot mirror angles around corners & obstacles
 *  - Exploratory radial & high-speed jump probes for alternate lanes & skips
 */
function generateCandidateShots(
  sim: HoleSimulator,
  state: BeamState,
  isTee: boolean,
  budget: SolverBudget
): AiShotSpec[] {
  const cup = sim.geodesic.getNearestCupPosition(state.pos);
  const directDx = cup[0] - state.pos[0];
  const directDz = cup[2] - state.pos[2];
  const directDist = Math.hypot(directDx, directDz);
  const directYaw = Math.atan2(-directDx, -directDz);

  // String-pulled corridor waypoint: aims cleanly down the hallway to the turn apex!
  const losTarget = sim.geodesic.sampleLineOfSightWaypoint(state.pos, 26);
  const losDx = losTarget[0] - state.pos[0];
  const losDz = losTarget[2] - state.pos[2];
  const losDist = Math.hypot(losDx, losDz);
  const losYaw =
    losDist > 0.08 ? Math.atan2(-losDx, -losDz) : directYaw;

  const grav = sim.compiled.gravity;
  const directProfile = sim.geodesic.samplePathElevationProfile(state.pos, cup);
  const losProfile = sim.geodesic.samplePathElevationProfile(
    state.pos,
    losTarget
  );
  const baseSpeedDirect = estimateClubSpeedForProfile(directProfile, grav);
  const baseSpeedLos = estimateClubSpeedForProfile(losProfile, grav);
  // Also include a speed aimed to roll BEYOND the turn apex along the remaining geodesic
  const extendedGeoSpeed = estimateClubSpeedForDistance(
    Math.min(state.geodesicDist, 14),
    Math.max(losProfile.maxRise, directProfile.maxRise),
    grav,
    losProfile.avgFriction
  );

  const rawShots: AiShotSpec[] = [];
  const baseTime = state.timeSec;

  const addShot = (yaw: number, speed: number, timeSec = baseTime) => {
    const clampedSpeed = Math.max(
      AI_MIN_CLUB_SPEED,
      Math.min(AI_MAX_CLUB_SPEED, speed)
    );
    rawShots.push({
      aimYawRad: normalizeAngle(yaw),
      clubSpeed: clampedSpeed,
      releaseTimeSec: timeSec,
    });
  };

  const cupHasLos = !sim.geodesic.isSegmentBlockedByWall(
    state.pos[0],
    state.pos[1],
    state.pos[2],
    cup[0],
    cup[1],
    cup[2]
  );

  // When sitting right near the cup on an unobstructed green with gentle terrain,
  // focus on clean direct / slope-reading putts instead of wild bank or 360° blast shots!
  const cupHasCleanDirectPath =
    cupHasLos &&
    directDist < 4.4 &&
    directProfile.maxRise < 0.35 &&
    Math.abs(cup[1] - state.pos[1]) < 0.4;

  // 1. Short/medium clear-LOS putt precision fan
  if (cupHasLos && directDist < 5.0) {
    const offsetsDeg = cupHasCleanDirectPath
      ? budget.compactFans
        ? [-12, -5, -2, 0, 2, 5, 12]
        : [-18, -9, -4, -1.5, 0, 1.5, 4, 9, 18]
      : budget.compactFans
        ? [-8, -3, 0, 3, 8]
        : [-12, -5, -2, 0, 2, 5, 12];
    const mults =
      directProfile.maxRise > 0.15
        ? [0.95, 1.15, 1.38, 1.65]
        : [0.85, 1.0, 1.16, 1.35];
    for (const deg of offsetsDeg) {
      for (const m of mults) {
        addShot(directYaw + (deg * Math.PI) / 180, baseSpeedDirect * m);
      }
    }
    if (cupHasCleanDirectPath && !isTee) {
      // Also include modest ±25° side-slope touch putts in case of a severe camber,
      // then return early so we never explore pointless bank shots or backward blasts!
      for (const deg of [-28, 28]) {
        for (const m of [0.95, 1.25]) {
          addShot(directYaw + (deg * Math.PI) / 180, baseSpeedDirect * m);
        }
      }
      return rawShots;
    }
  }

  // 2. String-pulled corridor fan (handles doglegs, switchbacks, hills, ice & ramps!)
  const fanDegs = budget.compactFans
    ? isTee
      ? [-22, -10, 0, 10, 22]
      : [-15, 0, 15]
    : isTee
      ? [-28, -14, -6, 0, 6, 14, 28]
      : [-18, -8, 0, 8, 18];
  const losSpeedList = [
    baseSpeedLos * 0.85,
    baseSpeedLos * 1.12,
    Math.max(baseSpeedLos * 1.4, extendedGeoSpeed * 0.95),
    Math.max(baseSpeedLos * 1.85, extendedGeoSpeed * 1.25),
  ];
  // Steep downhill holes (e.g. Icy Pass H6, Alpine Peaks H3): add gentle touch speeds
  const isDownhill =
    cup[1] < state.pos[1] - 0.8 || losTarget[1] < state.pos[1] - 0.5;
  if (isDownhill) {
    losSpeedList.push(0.75, 1.35);
  }
  // Steep uphill climbs (e.g. Pirate Cove H3, Icy Pass H5): add power climb speeds
  const isUphill =
    losProfile.maxRise > 0.5 || cup[1] > state.pos[1] + 0.7;
  if (isUphill) {
    losSpeedList.push(3.8, 5.0, 6.0);
  }
  const losSpeeds = Array.from(new Set(losSpeedList));
  for (const deg of fanDegs) {
    for (const spd of losSpeeds) {
      addShot(losYaw + (deg * Math.PI) / 180, spd);
    }
  }

  // If direct cup direction differs from corridor aim (e.g. jump shortcut over wall/gap), probe it too!
  if (angleDiff(directYaw, losYaw) > 0.18) {
    for (const deg of [-10, 0, 10]) {
      for (const spd of [
        baseSpeedDirect * 1.05,
        baseSpeedDirect * 1.45,
        Math.min(AI_MAX_CLUB_SPEED, Math.max(4.8, baseSpeedDirect * 1.8)),
      ]) {
        addShot(directYaw + (deg * Math.PI) / 180, spd);
      }
    }
  }

  // 3. Bank-shot wall reflection angles toward cup AND toward string-pulled apex
  //    Skip bank shots on non-tee lies that already have a clear medium-range LOS to the cup.
  if (isTee || !cupHasLos || directDist > 5.5) {
    const bankYaws = [
      ...sim.geodesic.findBankShotYaws(
        state.pos,
        cup,
        budget.compactFans ? 3 : 5
      ),
      ...sim.geodesic.findBankShotYaws(
        state.pos,
        losTarget,
        budget.compactFans ? 2 : 3
      ),
    ];
    const bankBase = Math.max(baseSpeedLos, extendedGeoSpeed);
    for (const by of bankYaws) {
      for (const sc of budget.compactFans ? [1.05, 1.45] : [0.95, 1.3, 1.7]) {
        addShot(by, bankBase * sc);
      }
    }
  }

  // 3b. Authored tee aim direction, nearby boost pads, & pipe/chute entrances (key mini-golf cues!)
  if (isTee && Number.isFinite(sim.holeDef.tee.yawDeg)) {
    const teeYaw = (sim.holeDef.tee.yawDeg * Math.PI) / 180;
    for (const deg of [-7, 0, 7]) {
      for (const spd of [1.8, 3.2, 4.5, 5.7]) {
        addShot(teeYaw + (deg * Math.PI) / 180, spd);
      }
    }
  }
  for (const obs of sim.holeDef.obstacles ?? []) {
    if (obs.kind !== 'boost_pad') continue;
    const bdx = obs.position[0] - state.pos[0];
    const bdy = obs.position[1] - state.pos[1];
    const bdz = obs.position[2] - state.pos[2];
    const bDist = Math.hypot(bdx, bdz);
    if (bDist < 0.35 || bDist > 7.5 || Math.abs(bdy) > 0.9) continue;
    if (
      !sim.geodesic.isSegmentBlockedByWall(
        state.pos[0],
        state.pos[1],
        state.pos[2],
        obs.position[0],
        obs.position[1],
        obs.position[2]
      )
    ) {
      const bYaw = Math.atan2(-bdx, -bdz);
      const boostOffsets = isTee && !budget.compactFans ? [-4, 0, 4] : [0];
      const boostSpeeds = budget.compactFans
        ? [2.2, 3.8, 4.8, 5.4]
        : [1.8, 3.2, 4.5, 5.0, 5.5, 6.0];
      for (const deg of boostOffsets) {
        for (const spd of boostSpeeds) {
          addShot(bYaw + (deg * Math.PI) / 180, spd);
        }
      }
    }
  }
  // Target pipe/tube/chute entrances AND open fairway spline branch mouths (discovers split lanes like Pirate Cove H6!)
  for (const sp of sim.holeDef.splines ?? []) {
    if (sp.points.length < 2) continue;
    const isPipe = isPipeSplineProfile(sp.profile) || Boolean(sp.entryHole);
    if (!isPipe && !isTee && budget.compactFans) continue;
    const candidatesPts: Vec3Tuple[] = [];
    if (sp.startMouth !== 'closed') {
      candidatesPts.push(sp.points[0].position);
    }
    if (!sp.entryHole && sp.endMouth !== 'closed' && !sp.endCapBumper) {
      candidatesPts.push(sp.points[sp.points.length - 1].position);
    }
    for (const pt of candidatesPts) {
      const pdx = pt[0] - state.pos[0];
      const pdy = pt[1] - state.pos[1];
      const pdz = pt[2] - state.pos[2];
      const pDist = Math.hypot(pdx, pdz);
      if (pDist < 0.25 || pDist > 7.5 || Math.abs(pdy) > 0.85) continue;
      if (
        !sim.geodesic.isSegmentBlockedByWall(
          state.pos[0],
          state.pos[1],
          state.pos[2],
          pt[0],
          pt[1],
          pt[2]
        )
      ) {
        const pYaw = Math.atan2(-pdx, -pdz);
        if (isPipe) {
          const estSpd = estimateClubSpeedForDistance(
            pDist + 0.35,
            Math.max(0, pdy),
            grav,
            0.068
          );
          const pipeSpeeds = budget.compactFans
            ? sp.entryHole
              ? [estSpd * 0.8, estSpd * 1.15, estSpd * 1.6]
              : [estSpd * 0.95, estSpd * 1.45]
            : sp.entryHole
              ? [estSpd * 0.72, estSpd * 1.0, estSpd * 1.35, estSpd * 1.85]
              : [estSpd * 0.9, estSpd * 1.35, Math.min(AI_MAX_CLUB_SPEED, estSpd * 1.9)];
          const pipeOffsets = budget.compactFans ? [0] : [-4, 0, 4];
          for (const deg of pipeOffsets) {
            for (const spd of pipeSpeeds) {
              addShot(pYaw + (deg * Math.PI) / 180, spd);
            }
          }
        } else {
          // Open fairway branch spline (e.g. split sea-cave bridge): send firm shots down the lane!
          const branchSpeeds = budget.compactFans
            ? [2.6, 3.8, 5.0]
            : [2.2, 3.4, 4.6, 5.6];
          for (const spd of branchSpeeds) {
            addShot(pYaw, spd);
          }
        }
      }
    }
  }

  // 4. Exploratory radial sweep (discovers alternate lanes, split dividers, ramps & jumps)
  const radialDirs = isTee ? budget.radialDirsTee : budget.radialDirsMid;
  const radialSpeeds = isTee
    ? isDownhill
      ? [1.0, 1.8, 3.6, 5.4]
      : isUphill
        ? [2.4, 4.2, 5.8]
        : budget.compactFans
          ? [2.0, 4.2, 5.8]
          : [1.5, 2.8, 4.4, 5.9]
    : isDownhill
      ? [1.1, 2.6, 4.6]
      : [2.4, 4.6];
  for (let i = 0; i < radialDirs; i++) {
    const yaw = -Math.PI + (i / radialDirs) * Math.PI * 2;
    for (const spd of radialSpeeds) {
      addShot(yaw, spd);
    }
  }

  // Deduplicate close (yaw, speed) pairs to avoid wasted rollouts
  const deduped: AiShotSpec[] = [];
  for (const s of rawShots) {
    let dup = false;
    for (let i = 0; i < deduped.length; i++) {
      const e = deduped[i];
      if (
        angleDiff(e.aimYawRad, s.aimYawRad) < 0.045 &&
        Math.abs(e.clubSpeed - s.clubSpeed) < 0.24 &&
        Math.abs(e.releaseTimeSec - s.releaseTimeSec) < 0.1
      ) {
        dup = true;
        break;
      }
    }
    if (!dup) deduped.push(s);
  }
  return deduped;
}

/**
 * Local 2D coordinate refinement at exact 240 Hz to either:
 *  - Turn a near-miss shot into a clean sink, OR
 *  - Center a winning shot in the middle of its safe acceptance corridor.
 */
export function refineSingleShot(
  sim: HoleSimulator,
  startPos: Vec3Tuple,
  startRidingOwnerId: string | null,
  seedShot: AiShotSpec,
  maxEvals = 24
): { shot: AiShotSpec; outcome: AiShotOutcome } {
  let bestShot: AiShotSpec = { ...seedShot };
  let bestOut = sim.simulateShot(
    startPos,
    bestShot,
    { simHz: 240, recordTrail: true },
    startRidingOwnerId
  );

  const scoreOutcome = (o: AiShotOutcome): number => {
    if (o.sunk) return -1000 + o.durationSec * 0.05;
    if (o.wentOob) return 500 + o.endGeodesicDist;
    return o.endGeodesicDist;
  };

  let bestScore = scoreOutcome(bestOut);
  let evals = 1;

  const yawSteps = [0.1, 0.042, 0.016, 0.006];
  const spdSteps = [0.55, 0.24, 0.1, 0.045];

  for (let level = 0; level < yawSteps.length && evals < maxEvals; level++) {
    const dy = yawSteps[level];
    const ds = spdSteps[level];
    const deltas: ReadonlyArray<readonly [number, number]> = [
      [dy, 0],
      [-dy, 0],
      [0, ds],
      [0, -ds],
      [dy, ds],
      [-dy, ds],
      [dy, -ds],
      [-dy, -ds],
    ];
    for (const [oy, os] of deltas) {
      if (evals >= maxEvals) break;
      const cand: AiShotSpec = {
        aimYawRad: normalizeAngle(bestShot.aimYawRad + oy),
        clubSpeed: Math.max(
          AI_MIN_CLUB_SPEED,
          Math.min(AI_MAX_CLUB_SPEED, bestShot.clubSpeed + os)
        ),
        releaseTimeSec: bestShot.releaseTimeSec,
      };
      const out = sim.simulateShot(
        startPos,
        cand,
        { simHz: 240, recordTrail: true },
        startRidingOwnerId
      );
      evals++;
      const sc = scoreOutcome(out);
      if (sc < bestScore - 1e-4) {
        bestScore = sc;
        bestShot = cand;
        bestOut = out;
        if (bestOut.sunk) break;
      }
    }
    if (bestOut.sunk) break;
  }

  // If moving obstacles exist and shot still missed, try alternate cycle phases
  if (!bestOut.sunk && sim.hasMovingObstacles && evals + 3 <= maxEvals) {
    const period = sim.obstaclePeriodSec;
    for (const frac of [0.25, 0.5, 0.75]) {
      const cand: AiShotSpec = {
        ...bestShot,
        releaseTimeSec: bestShot.releaseTimeSec + period * frac,
      };
      const out = sim.simulateShot(
        startPos,
        cand,
        { simHz: 240, recordTrail: true },
        startRidingOwnerId
      );
      evals++;
      const sc = scoreOutcome(out);
      if (sc < bestScore - 1e-4) {
        bestScore = sc;
        bestShot = cand;
        bestOut = out;
        if (bestOut.sunk) break;
      }
    }
  }

  // Center a winning shot inside its left/right cup acceptance window
  if (bestOut.sunk && evals + 4 <= maxEvals) {
    const probeRad = (1.5 * Math.PI) / 180;
    let leftMax = 0;
    let rightMax = 0;
    for (const sign of [-1, 1]) {
      for (let step = 1; step <= 2; step++) {
        const cand: AiShotSpec = {
          ...bestShot,
          aimYawRad: normalizeAngle(bestShot.aimYawRad + sign * step * probeRad),
        };
        const out = sim.simulateShot(
          startPos,
          cand,
          { simHz: 240, recordTrail: false },
          startRidingOwnerId
        );
        evals++;
        if (out.sunk) {
          if (sign < 0) leftMax = step * probeRad;
          else rightMax = step * probeRad;
        } else {
          break;
        }
      }
    }
    const shift = (rightMax - leftMax) * 0.5;
    if (Math.abs(shift) > 0.004) {
      const centered: AiShotSpec = {
        ...bestShot,
        aimYawRad: normalizeAngle(bestShot.aimYawRad + shift),
      };
      const centeredOut = sim.simulateShot(
        startPos,
        centered,
        { simHz: 240, recordTrail: true },
        startRidingOwnerId
      );
      if (centeredOut.sunk) {
        bestShot = centered;
        bestOut = centeredOut;
      }
    }
  }

  return { shot: bestShot, outcome: bestOut };
}

/**
 * Slope- and ridge-aware human putting/recovery aimer from an arbitrary resting lie.
 * Uses string-pulled geodesic aiming, ridge/ice-aware speed bracketing, and a
 * fast slope-break correction for short putts (< 3.5 m) so simulated Pro/Average
 * players make realistic follow-up putts instead of under-hitting ridges or aiming
 * into corner walls.
 */
function isShotTimingSensitive(
  sim: HoleSimulator,
  startPos: Vec3Tuple,
  ridingOwnerId: string | null,
  shot: AiShotSpec,
  baseOut: AiShotOutcome,
  specificPeriod: number | undefined
): boolean {
  if (ridingOwnerId || baseOut.endRidingOwnerId) return true;
  const fracs = [0.17, 0.34, 0.51, 0.68, 0.85];
  const span = specificPeriod ? Math.min(specificPeriod, 12.0) : 3.0;
  for (let i = 0; i < fracs.length; i++) {
    const alt = sim.simulateShot(
      startPos,
      {
        aimYawRad: shot.aimYawRad,
        clubSpeed: shot.clubSpeed,
        releaseTimeSec: shot.releaseTimeSec + span * fracs[i],
      },
      { simHz: 120, recordTrail: false, maxDurationSec: 9.0 },
      ridingOwnerId
    );
    const endShift = Math.hypot(
      alt.endPos[0] - baseOut.endPos[0],
      alt.endPos[1] - baseOut.endPos[1],
      alt.endPos[2] - baseOut.endPos[2]
    );
    if (
      (baseOut.sunk && !alt.sunk) ||
      (!baseOut.wentOob && alt.wentOob) ||
      endShift > 0.35
    ) {
      return true;
    }
  }
  return false;
}

export interface IndexedRouteWaypoint {
  pos: Vec3Tuple;
  /** Cumulative 3D arc length along the route from its start. */
  distanceAlong: number;
  /** Remaining arc length along the route to the cup (0 at the cup). */
  remainingDist: number;
  /** Normalized progress along the route in [0, 1]. */
  progress: number;
  segmentIndex: number;
  /** True when this waypoint is the exact start of a cached stroke (`seg[0]`). */
  isShotStart: boolean;
}

export interface IndexedRoutePath {
  route: DiscoveredSolution;
  waypoints: IndexedRouteWaypoint[];
  totalLength: number;
}

export interface RouteProjection {
  routeIndex: number;
  waypointIndex: number;
  lateralDist: number;
  verticalDelta: number;
  remainingDist: number;
  progress: number;
  isNearShotStart: boolean;
}

/**
 * Samples a discovered multi-stroke solution's 240 Hz trajectory into an ordered
 * polyline of waypoints from tee to cup, always preserving every stroke start
 * point (`seg[0]`) and end point so off-route bots can rejoin any point along
 * the path and advance forward.
 */
export function indexSolutionPath(
  route: DiscoveredSolution,
  spacingMeters = 0.42
): IndexedRoutePath {
  const rawPts: Array<{
    pos: Vec3Tuple;
    distanceAlong: number;
    segmentIndex: number;
    isShotStart: boolean;
  }> = [];

  let cumDist = 0;
  let lastKept: Vec3Tuple | null = null;
  let lastAny: Vec3Tuple | null = null;

  for (let s = 0; s < route.segments.length; s++) {
    const seg = route.segments[s];
    if (!seg || seg.length === 0) continue;
    for (let i = 0; i < seg.length; i++) {
      const pt = seg[i];
      if (lastAny) {
        cumDist += Math.hypot(
          pt[0] - lastAny[0],
          pt[1] - lastAny[1],
          pt[2] - lastAny[2]
        );
      }
      lastAny = pt;

      const isStart = i === 0;
      const isEnd = i === seg.length - 1;
      const distFromKept = lastKept
        ? Math.hypot(
            pt[0] - lastKept[0],
            pt[1] - lastKept[1],
            pt[2] - lastKept[2]
          )
        : Number.POSITIVE_INFINITY;

      if (isStart || isEnd || distFromKept >= spacingMeters) {
        // If this is a stroke start right on top of the previous segment's end,
        // upgrade the existing waypoint's `isShotStart` + `segmentIndex` instead
        // of duplicating the exact same 3D coordinate.
        if (
          isStart &&
          rawPts.length > 0 &&
          distFromKept < 0.08
        ) {
          const prev = rawPts[rawPts.length - 1];
          prev.isShotStart = true;
          prev.segmentIndex = s;
        } else {
          rawPts.push({
            pos: [pt[0], pt[1], pt[2]],
            distanceAlong: cumDist,
            segmentIndex: s,
            isShotStart: isStart,
          });
        }
        lastKept = pt;
      }
    }
  }

  const totalLength = Math.max(0.01, cumDist);
  const waypoints: IndexedRouteWaypoint[] = rawPts.map((p) => ({
    pos: p.pos,
    distanceAlong: p.distanceAlong,
    remainingDist: Math.max(0, totalLength - p.distanceAlong),
    progress: Math.min(1, p.distanceAlong / totalLength),
    segmentIndex: p.segmentIndex,
    isShotStart: p.isShotStart,
  }));

  return { route, waypoints, totalLength };
}

/**
 * Projects `pos` onto an indexed route polyline, weighting vertical separation
 * so overlapping elevated ramps/bridges do not falsely match lower decks.
 */
export function projectOntoIndexedRoute(
  pos: Vec3Tuple,
  indexed: IndexedRoutePath,
  routeIndex = 0
): RouteProjection | null {
  const wps = indexed.waypoints;
  if (wps.length === 0) return null;

  let bestIdx = 0;
  let bestWeighted = Number.POSITIVE_INFINITY;
  let bestLateral = Number.POSITIVE_INFINITY;
  let bestDy = Number.POSITIVE_INFINITY;

  for (let i = 0; i < wps.length; i++) {
    const wp = wps[i];
    const dx = pos[0] - wp.pos[0];
    const dy = Math.abs(pos[1] - wp.pos[1]);
    const dz = pos[2] - wp.pos[2];
    const d3 = Math.hypot(dx, dy, dz);
    const weighted = d3 + dy * 2.2;
    if (
      weighted < bestWeighted - 1e-4 ||
      (Math.abs(weighted - bestWeighted) <= 1e-4 &&
        wp.remainingDist < wps[bestIdx].remainingDist)
    ) {
      bestWeighted = weighted;
      bestIdx = i;
      bestLateral = d3;
      bestDy = dy;
    }
  }

  // Also check if `pos` is close to any cached stroke-start point on this route
  let isNearShotStart = false;
  for (let i = 0; i < wps.length; i++) {
    const wp = wps[i];
    if (!wp.isShotStart) continue;
    const dy = Math.abs(pos[1] - wp.pos[1]);
    if (dy > 0.28) continue;
    const d = Math.hypot(
      pos[0] - wp.pos[0],
      pos[1] - wp.pos[1],
      pos[2] - wp.pos[2]
    );
    if (d <= 0.42) {
      isNearShotStart = true;
      break;
    }
  }

  const best = wps[bestIdx];
  return {
    routeIndex,
    waypointIndex: bestIdx,
    lateralDist: bestLateral,
    verticalDelta: bestDy,
    remainingDist: best.remainingDist,
    progress: best.progress,
    isNearShotStart,
  };
}

function projectOntoBestKnownRoute(
  pos: Vec3Tuple,
  indexedRoutes: readonly IndexedRoutePath[],
  maxLateral = 0.9,
  maxVertical = 0.38
): {
  onRoute: RouteProjection | null;
  nearest: RouteProjection | null;
} {
  let bestOn: RouteProjection | null = null;
  let bestOnScore = Number.POSITIVE_INFINITY;
  let nearest: RouteProjection | null = null;
  let nearestScore = Number.POSITIVE_INFINITY;

  for (let r = 0; r < indexedRoutes.length; r++) {
    const proj = projectOntoIndexedRoute(pos, indexedRoutes[r], r);
    if (!proj) continue;
    const nearSc = proj.lateralDist + proj.verticalDelta * 2.2;
    if (nearSc < nearestScore) {
      nearestScore = nearSc;
      nearest = proj;
    }
    if (proj.lateralDist <= maxLateral && proj.verticalDelta <= maxVertical) {
      // Strongly prefer further progress along a route, with slight tie-break
      // for lower lateral offset and preferred route order
      const onSc =
        proj.remainingDist +
        proj.lateralDist * 1.15 -
        (proj.isNearShotStart ? 0.35 : 0) +
        r * 0.04;
      if (onSc < bestOnScore) {
        bestOnScore = onSc;
        bestOn = proj;
      }
    }
  }
  return { onRoute: bestOn, nearest };
}

export interface RouteRejoinResult {
  shot: AiShotSpec;
  outcome: AiShotOutcome;
  /** True when this putt either sinks, advances materially further along a known route, or cleanly rejoins from off-route. */
  madeSolidProgress: boolean;
  /** True when the ball finishes inside the corridor of a known route. */
  landedOnRoute: boolean;
  endRemainingDist: number;
  routeAdvance: number;
  /** Estimated total strokes to cup if we take this rejoin putt and follow the rejoined route. */
  estimatedTotalStrokes?: number;
}

/**
 * Fast route-rejoin and route-advancement fallback: given previously computed
 * tee/local routes, searches for a single putt that gets the ball back onto a
 * known route and as far forward along it as possible (preferring landing near
 * upcoming cached stroke starts when reachable). Runs within a tight wall-clock
 * budget (~75 ms) so bots make smart progress without stalling on a full search.
 */
export function solveRouteRejoinShot(
  sim: HoleSimulator,
  pos: Vec3Tuple,
  ridingOwnerId: string | null,
  timeSec: number,
  indexedRoutes: readonly IndexedRoutePath[],
  maxTimeMs = 75
): RouteRejoinResult | null {
  if (indexedRoutes.length === 0) return null;
  const tStart = maxTimeMs > 0 ? performance.now() : 0;
  const isOutOfTime = (): boolean =>
    maxTimeMs > 0 && performance.now() - tStart >= maxTimeMs;

  const startGeo = sim.geodesic.sampleDistance(pos);
  const startProjPerRoute: Array<RouteProjection | null> = indexedRoutes.map(
    (ir, rIdx) => projectOntoIndexedRoute(pos, ir, rIdx)
  );
  const startProj = projectOntoBestKnownRoute(pos, indexedRoutes, 0.9, 0.38);
  const startOnRoute = startProj.onRoute !== null;
  const startRemainingDist = startProj.onRoute
    ? startProj.onRoute.remainingDist
    : (startProj.nearest?.remainingDist ?? Number.POSITIVE_INFINITY);
  const startDistToRoute = startProj.nearest
    ? startProj.nearest.lateralDist
    : Number.POSITIVE_INFINITY;

  // Pick up to 2 routes to target: the preferred route (index 0) plus the
  // closest route if it is different.
  const routeIndices: number[] = [0];
  if (
    startProj.nearest &&
    startProj.nearest.routeIndex > 0 &&
    startProj.nearest.routeIndex < indexedRoutes.length
  ) {
    routeIndices.push(startProj.nearest.routeIndex);
  } else if (indexedRoutes.length > 1) {
    routeIndices.push(1);
  }

  interface TargetCandidate {
    wp: IndexedRouteWaypoint;
    hasLos: boolean;
    priority: number;
  }

  const chosenTargets: TargetCandidate[] = [];
  const addTarget = (
    wp: IndexedRouteWaypoint,
    hasLos: boolean,
    priority: number
  ): void => {
    const distFromBall = Math.hypot(
      wp.pos[0] - pos[0],
      wp.pos[1] - pos[1],
      wp.pos[2] - pos[2]
    );
    if (distFromBall < 0.25) return;
    for (let i = 0; i < chosenTargets.length; i++) {
      const existing = chosenTargets[i].wp.pos;
      if (
        Math.hypot(
          existing[0] - wp.pos[0],
          existing[1] - wp.pos[1],
          existing[2] - wp.pos[2]
        ) < 0.48
      ) {
        return;
      }
    }
    chosenTargets.push({ wp, hasLos, priority });
  };

  for (let ri = 0; ri < routeIndices.length; ri++) {
    const rIdx = routeIndices[ri];
    const indexed = indexedRoutes[rIdx];
    const wps = indexed.waypoints;
    if (wps.length === 0) continue;

    const proj = startProjPerRoute[rIdx];
    const onThisRoute =
      proj !== null && proj.lateralDist <= 0.9 && proj.verticalDelta <= 0.38;
    // Never aim backwards toward the tee: always target waypoints at or ahead of
    // our projection onto this route!
    const minIdx = proj
      ? Math.min(wps.length - 1, proj.waypointIndex + (onThisRoute ? 1 : 0))
      : 0;

    // Collect line-of-sight waypoints ahead of our current projection (or anywhere on the route if off-route)
    const losAhead: IndexedRouteWaypoint[] = [];
    for (let i = wps.length - 1; i >= minIdx; i--) {
      const wp = wps[i];
      const dist2d = Math.hypot(wp.pos[0] - pos[0], wp.pos[2] - pos[2]);
      if (dist2d < 0.25 || dist2d > 14.0) continue;
      if (wp.pos[1] - pos[1] > 1.6) continue;
      const blocked = sim.geodesic.isSegmentBlockedByWall(
        pos[0],
        pos[1],
        pos[2],
        wp.pos[0],
        wp.pos[1],
        wp.pos[2]
      );
      if (!blocked) {
        losAhead.push(wp);
      }
    }

    if (losAhead.length > 0) {
      // 1. Farthest LOS waypoint along this route (furthest progress in 1 putt!)
      addTarget(losAhead[0], true, ri * 10 + 1);
      // 2. Furthest upcoming cached stroke-start waypoint with LOS (next putt becomes a 0ms cache hit!)
      const shotStartLos = losAhead.find(
        (w) => w.isShotStart && (!onThisRoute || w.remainingDist < startRemainingDist - 0.35)
      );
      if (shotStartLos) {
        addTarget(shotStartLos, true, ri * 10 + 2);
      }
      // 3. Intermediate LOS waypoints (safer/shorter advances if farthest is over a ridge or too fast)
      if (losAhead.length >= 3) {
        addTarget(losAhead[Math.floor(losAhead.length * 0.35)], true, ri * 10 + 3);
      }
      if (losAhead.length >= 5) {
        addTarget(losAhead[Math.floor(losAhead.length * 0.7)], true, ri * 10 + 4);
      }
    }

    // 4. Nearest rejoin point on the route (useful when off-route or blocked by a corner)
    if (proj && (!onThisRoute || losAhead.length === 0)) {
      const rejoinIdx = Math.min(
        wps.length - 1,
        proj.waypointIndex + (losAhead.length === 0 ? 2 : 0)
      );
      const rejoinWp = wps[rejoinIdx];
      const blocked = sim.geodesic.isSegmentBlockedByWall(
        pos[0],
        pos[1],
        pos[2],
        rejoinWp.pos[0],
        rejoinWp.pos[1],
        rejoinWp.pos[2]
      );
      addTarget(rejoinWp, !blocked, ri * 10 + 5);
    }
  }

  if (chosenTargets.length === 0) return null;
  chosenTargets.sort((a, b) => a.priority - b.priority);
  const cappedTargets = chosenTargets.slice(0, 7);

  const candidates: AiShotSpec[] = [];
  for (let i = 0; i < cappedTargets.length; i++) {
    const { wp, hasLos } = cappedTargets[i];
    const dx = wp.pos[0] - pos[0];
    const dz = wp.pos[2] - pos[2];
    const yaw = Math.atan2(-dx, -dz);
    const profile = sim.geodesic.samplePathElevationProfile(pos, wp.pos);
    const aimDist =
      wp.remainingDist < 0.25 ? profile.pathLength + 0.26 : profile.pathLength;
    const baseSpeed = estimateClubSpeedForDistance(
      aimDist,
      Math.max(profile.maxRise, profile.netDeltaY),
      sim.compiled.gravity,
      profile.avgFriction
    );

    if (hasLos) {
      const mults =
        profile.maxRise > 0.12 ? [0.95, 1.25, 1.58] : [0.92, 1.12];
      for (const m of mults) {
        candidates.push({
          aimYawRad: yaw,
          clubSpeed: Math.max(
            AI_MIN_CLUB_SPEED,
            Math.min(AI_MAX_CLUB_SPEED, baseSpeed * m)
          ),
          releaseTimeSec: timeSec,
        });
      }
    } else {
      // Blocked by a wall/corner: try bank angles toward the route waypoint!
      const banks = sim.geodesic.findBankShotYaws(pos, wp.pos, 3);
      for (const by of banks) {
        for (const mult of [1.05, 1.5]) {
          candidates.push({
            aimYawRad: by,
            clubSpeed: Math.max(
              AI_MIN_CLUB_SPEED,
              Math.min(AI_MAX_CLUB_SPEED, Math.max(1.4, baseSpeed * mult))
            ),
            releaseTimeSec: timeSec,
          });
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  let bestShot: AiShotSpec | null = null;
  let bestOut: AiShotOutcome | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestLandedOnRoute = false;
  let bestEndRemaining = Number.POSITIVE_INFINITY;
  let bestRouteAdvance = 0;

  for (let i = 0; i < candidates.length; i++) {
    if (i >= 6 && isOutOfTime()) break;
    const c = candidates[i];
    const out = sim.simulateShot(
      pos,
      c,
      { simHz: 120, recordTrail: false, maxDurationSec: 11.0 },
      ridingOwnerId
    );
    if (out.wentOob) continue;

    if (out.sunk) {
      bestShot = c;
      bestOut = out;
      bestScore = -1000;
      bestLandedOnRoute = true;
      bestEndRemaining = 0;
      bestRouteAdvance = Number.isFinite(startRemainingDist)
        ? startRemainingDist
        : startGeo;
      break;
    }

    const moved = Math.hypot(
      out.endPos[0] - pos[0],
      out.endPos[1] - pos[1],
      out.endPos[2] - pos[2]
    );
    const endProj = projectOntoBestKnownRoute(
      out.endPos,
      indexedRoutes,
      0.85,
      0.35
    );
    const onRoute = endProj.onRoute;
    const landedOnRoute = onRoute !== null;
    const sameRouteStart = onRoute
      ? startProjPerRoute[onRoute.routeIndex]
      : null;
    const sameRouteStartRem =
      sameRouteStart?.remainingDist ?? startRemainingDist;
    const sameRouteAdvance = onRoute
      ? sameRouteStartRem - onRoute.remainingDist
      : 0;
    const endRem = onRoute
      ? onRoute.remainingDist
      : (endProj.nearest?.remainingDist ?? Number.POSITIVE_INFINITY);
    const geoRegression =
      Number.isFinite(startGeo) && out.endGeodesicDist > startGeo + 0.9
        ? out.endGeodesicDist - startGeo
        : 0;
    const routeAdvance =
      startOnRoute && onRoute
        ? sameRouteAdvance
        : !startOnRoute && onRoute
          ? Math.max(0, startDistToRoute - onRoute.lateralDist) +
            Math.max(0, sameRouteAdvance)
          : 0;

    // Score prefers landing ON a known route as far forward as possible without
    // sliding backwards down a slope or regressing away from the cup!
    const stallPen = moved < 0.28 ? 2.4 : 0;
    const regressPen =
      geoRegression * 4.0 +
      (onRoute && sameRouteAdvance < -0.35
        ? Math.abs(sameRouteAdvance) * 3.5
        : 0);
    // Only award the shot-start bonus when landing strictly ahead of the tee & start
    const validShotStartBonus =
      onRoute &&
      onRoute.isNearShotStart &&
      onRoute.waypointIndex > 0 &&
      sameRouteAdvance >= 0.15 &&
      geoRegression === 0
        ? 0.35
        : 0;
    let sc: number;
    if (onRoute) {
      sc =
        onRoute.remainingDist +
        onRoute.lateralDist * 1.15 -
        validShotStartBonus +
        out.bounces * 0.08 +
        stallPen +
        regressPen;
    } else if (endProj.nearest) {
      sc =
        20 +
        endProj.nearest.lateralDist * 2.5 +
        endProj.nearest.remainingDist * 0.5 +
        out.bounces * 0.08 +
        stallPen +
        regressPen;
    } else {
      sc = 40 + out.endGeodesicDist + stallPen + regressPen;
    }

    if (sc < bestScore) {
      bestScore = sc;
      bestShot = c;
      bestOut = out;
      bestLandedOnRoute = landedOnRoute;
      bestEndRemaining = endRem;
      bestRouteAdvance = routeAdvance;
    }
  }

  if (!bestShot || !bestOut) return null;

  // Annotate moving-obstacle timing sensitivity just like `solveRecoveryShotWithOutcome`
  let finalizedShot: AiShotSpec = {
    aimYawRad: bestShot.aimYawRad,
    clubSpeed: bestShot.clubSpeed,
    releaseTimeSec: bestShot.releaseTimeSec,
    needsTiming: false,
  };
  if (sim.hasMovingObstacles && bestOut.nearDynamicOwners.length > 0) {
    const specificPeriod = sim.getDynamicOwnersPeriodSec(
      bestOut.nearDynamicOwners
    );
    const periodVal = specificPeriod > 0.25 ? specificPeriod : undefined;
    if (ridingOwnerId || bestOut.endRidingOwnerId) {
      finalizedShot = {
        ...finalizedShot,
        needsTiming: true,
        ...(periodVal ? { timingPeriodSec: periodVal } : {}),
      };
    } else {
      const timingSensitive = isShotTimingSensitive(
        sim,
        pos,
        ridingOwnerId,
        bestShot,
        bestOut,
        periodVal
      );
      finalizedShot = {
        ...finalizedShot,
        needsTiming: timingSensitive,
        ...(timingSensitive && periodVal ? { timingPeriodSec: periodVal } : {}),
      };
    }
  }

  let madeSolidProgress = false;
  let estimatedTotalStrokes: number | undefined;
  if (bestOut.sunk) {
    madeSolidProgress = true;
    estimatedTotalStrokes = 1;
  } else {
    const moved = Math.hypot(
      bestOut.endPos[0] - pos[0],
      bestOut.endPos[1] - pos[1],
      bestOut.endPos[2] - pos[2]
    );
    const geoGain = startGeo - bestOut.endGeodesicDist;
    const isGeoRegression =
      Number.isFinite(startGeo) && bestOut.endGeodesicDist > startGeo + 0.75;
    const endProj = projectOntoBestKnownRoute(
      bestOut.endPos,
      indexedRoutes,
      0.85,
      0.35
    );
    if (bestLandedOnRoute && endProj.onRoute) {
      const targetIndexed = indexedRoutes[endProj.onRoute.routeIndex];
      const wp = targetIndexed?.waypoints[endProj.onRoute.waypointIndex];
      if (targetIndexed && wp) {
        const remainingRouteStrokes =
          endProj.onRoute.remainingDist < 0.08
            ? 0
            : Math.max(1, targetIndexed.route.shots.length - wp.segmentIndex);
        estimatedTotalStrokes = 1 + remainingRouteStrokes;
      }
    }
    if (bestLandedOnRoute && endProj.onRoute && moved >= 0.3 && !isGeoRegression) {
      const sameStart = startProjPerRoute[endProj.onRoute.routeIndex];
      const sameStartRem = sameStart?.remainingDist ?? startRemainingDist;
      const sameAdvance = sameStartRem - endProj.onRoute.remainingDist;
      const onSameStart =
        sameStart !== null &&
        sameStart.lateralDist <= 0.9 &&
        sameStart.verticalDelta <= 0.38;
      if (startOnRoute || onSameStart) {
        const minAdvance = Math.min(0.45, Math.max(0.2, sameStartRem * 0.22));
        madeSolidProgress =
          sameAdvance >= minAdvance ||
          Boolean(
            endProj.onRoute.isNearShotStart &&
              endProj.onRoute.waypointIndex > 0 &&
              sameAdvance >= 0.2
          );
      } else {
        // Off-route -> rejoined cleanly onto a known route without sliding backwards!
        const noRouteBacktrack = sameAdvance >= -0.35;
        madeSolidProgress =
          noRouteBacktrack &&
          (startDistToRoute - endProj.onRoute.lateralDist >= 0.45 ||
            Boolean(
              endProj.onRoute.isNearShotStart &&
                endProj.onRoute.waypointIndex > 0
            ));
      }
    }
    if (!madeSolidProgress && moved >= 0.35) {
      const minGeoGain = Math.min(0.45, startGeo * 0.25);
      if (geoGain >= minGeoGain && (bestOut.bounces === 0 || geoGain >= 0.25)) {
        madeSolidProgress = true;
      }
    }
  }

  return {
    shot: finalizedShot,
    outcome: bestOut,
    madeSolidProgress,
    landedOnRoute: bestLandedOnRoute,
    endRemainingDist: bestEndRemaining,
    routeAdvance: bestRouteAdvance,
    ...(estimatedTotalStrokes !== undefined ? { estimatedTotalStrokes } : {}),
  };
}

export interface RecoveryShotResult {
  shot: AiShotSpec;
  outcome: AiShotOutcome | null;
  startGeodesicDist: number;
  /** True if the recovery shot sinks or makes meaningful non-OOB progress toward the cup. */
  madeSolidProgress: boolean;
}

export function solveRecoveryShotWithOutcome(
  sim: HoleSimulator,
  pos: Vec3Tuple,
  ridingOwnerId: string | null,
  timeSec: number,
  targetHint?: Vec3Tuple,
  maxTimeMs?: number
): RecoveryShotResult {
  const tStart = maxTimeMs !== undefined ? performance.now() : 0;
  const isOutOfTime = (): boolean =>
    maxTimeMs !== undefined && performance.now() - tStart >= maxTimeMs;

  const cup = sim.geodesic.getNearestCupPosition(pos);
  const directDist = sim.geodesic.sampleDirectDistance(pos);
  const cupHasLos = !sim.geodesic.isSegmentBlockedByWall(
    pos[0],
    pos[1],
    pos[2],
    cup[0],
    cup[1],
    cup[2]
  );

  // Pick the smartest aim target: cup if unobstructed & reasonable, else string-pulled geodesic apex
  let target: Vec3Tuple;
  if (cupHasLos && directDist < 7.5) {
    target = cup;
  } else {
    const losTarget = sim.geodesic.sampleLineOfSightWaypoint(pos, 22);
    const losDist = Math.hypot(losTarget[0] - pos[0], losTarget[2] - pos[2]);
    if (losDist > 0.25) {
      target = losTarget;
    } else if (targetHint) {
      target = targetHint;
    } else {
      target = cup;
    }
  }

  const dx = target[0] - pos[0];
  const dz = target[2] - pos[2];
  const baseYaw = Math.atan2(-dx, -dz);
  const profile = sim.geodesic.samplePathElevationProfile(pos, target);
  // Real-life golf rule: aim slightly past the cup (+0.28m) so the ball arrives
  // with ideal cup-capture speed (~0.45 m/s) instead of dying 3 cm short!
  const aimDist =
    target === cup ? profile.pathLength + 0.28 : profile.pathLength;
  const baseSpeed = estimateClubSpeedForDistance(
    aimDist,
    Math.max(profile.maxRise, profile.netDeltaY),
    sim.compiled.gravity,
    profile.avgFriction
  );

  // Build smart speed bracket (extra power when clearing a ridge/hill!)
  const speedMults =
    profile.maxRise > 0.14
      ? [0.95, 1.18, 1.45, 1.85]
      : directDist < 2.2
        ? [0.86, 1.0, 1.14, 1.3]
        : [0.88, 1.05, 1.25, 1.48];

  const candidates: AiShotSpec[] = [];
  for (const m of speedMults) {
    candidates.push({
      aimYawRad: baseYaw,
      clubSpeed: Math.max(
        AI_MIN_CLUB_SPEED,
        Math.min(AI_MAX_CLUB_SPEED, baseSpeed * m)
      ),
      releaseTimeSec: timeSec,
    });
  }

  const startGeo = sim.geodesic.sampleDistance(pos);

  // If line to cup is blocked by a wall/corner, also add multi-speed bank-shot options right away
  if (!cupHasLos && directDist > 0.5) {
    const banks = [
      ...sim.geodesic.findBankShotYaws(pos, cup, 4),
      ...sim.geodesic.findBankShotYaws(pos, target, 2),
    ];
    for (const by of banks) {
      for (const mult of [1.0, 1.45, 1.95]) {
        candidates.push({
          aimYawRad: by,
          clubSpeed: Math.max(
            AI_MIN_CLUB_SPEED,
            Math.min(AI_MAX_CLUB_SPEED, Math.max(1.4, baseSpeed * mult))
          ),
          releaseTimeSec: timeSec,
        });
      }
    }
  }

  let bestShot = candidates[0];
  let bestOut: AiShotOutcome | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  const encounteredDynamicOwners = new Set<string>();

  const finalizeShot = (
    shot: AiShotSpec,
    out: AiShotOutcome | null
  ): AiShotSpec => {
    if (
      !sim.hasMovingObstacles ||
      !out ||
      out.nearDynamicOwners.length === 0
    ) {
      return {
        aimYawRad: shot.aimYawRad,
        clubSpeed: shot.clubSpeed,
        releaseTimeSec: shot.releaseTimeSec,
        needsTiming: false,
      };
    }
    const specificPeriod = sim.getDynamicOwnersPeriodSec(out.nearDynamicOwners);
    const periodVal = specificPeriod > 0.25 ? specificPeriod : undefined;
    if (shot.needsTiming || ridingOwnerId || out.endRidingOwnerId) {
      return {
        aimYawRad: shot.aimYawRad,
        clubSpeed: shot.clubSpeed,
        releaseTimeSec: shot.releaseTimeSec,
        needsTiming: true,
        timingPeriodSec: periodVal,
      };
    }
    // Verify whether timing actually matters for the specific moving obstacle(s) near this shot
    const timingSensitive = isShotTimingSensitive(
      sim,
      pos,
      ridingOwnerId,
      shot,
      out,
      periodVal
    );
    return {
      aimYawRad: shot.aimYawRad,
      clubSpeed: shot.clubSpeed,
      releaseTimeSec: shot.releaseTimeSec,
      needsTiming: timingSensitive,
      ...(timingSensitive && periodVal ? { timingPeriodSec: periodVal } : {}),
    };
  };

  const evalRecoveryCandidate = (c: AiShotSpec): boolean => {
    const out = sim.simulateShot(
      pos,
      c,
      { simHz: 120, recordTrail: false, maxDurationSec: 11.0 },
      ridingOwnerId
    );
    for (let i = 0; i < out.nearDynamicOwners.length; i++) {
      encounteredDynamicOwners.add(out.nearDynamicOwners[i]);
    }
    const moved = Math.hypot(
      out.endPos[0] - pos[0],
      out.endPos[1] - pos[1],
      out.endPos[2] - pos[2]
    );
    // Penalize wall-bonk stalls that leave the ball right back where it started!
    const stallPen = !out.sunk && directDist > 0.4 && moved < 0.28 ? 2.4 : 0;
    const sc = out.sunk
      ? -1000
      : out.wentOob
        ? 500 + out.endGeodesicDist
        : out.endGeodesicDist + stallPen + out.bounces * 0.06;
    if (sc < bestScore) {
      bestScore = sc;
      bestShot = c;
      bestOut = out;
      if (out.sunk) return true;
    }
    return false;
  };

  const buildResult = (
    shot: AiShotSpec,
    out: AiShotOutcome | null
  ): RecoveryShotResult => {
    const finalized = finalizeShot(shot, out);
    let madeSolidProgress = false;
    if (out) {
      if (out.sunk) {
        madeSolidProgress = true;
      } else if (!out.wentOob) {
        const moved = Math.hypot(
          out.endPos[0] - pos[0],
          out.endPos[1] - pos[1],
          out.endPos[2] - pos[2]
        );
        const geoGain = startGeo - out.endGeodesicDist;
        if (directDist <= 0.75) {
          madeSolidProgress =
            out.endGeodesicDist < Math.min(0.25, startGeo * 0.5);
        } else {
          const minGain = Math.min(0.45, startGeo * 0.25);
          madeSolidProgress =
            moved >= 0.35 &&
            geoGain >= minGain &&
            (out.bounces === 0 || geoGain >= 0.25);
        }
      }
    }
    return {
      shot: finalized,
      outcome: out,
      startGeodesicDist: startGeo,
      madeSolidProgress,
    };
  };

  const primaryCount = speedMults.length;
  for (let i = 0; i < candidates.length; i++) {
    if (i >= primaryCount && isOutOfTime()) break;
    if (evalRecoveryCandidate(candidates[i])) {
      return buildResult(bestShot, bestOut);
    }
  }

  // Fast 2-step slope-break & distance correction for short/medium clear-LOS putts:
  // if the straight putt missed laterally on a side slope, steer into the break!
  if (
    cupHasLos &&
    directDist < 4.8 &&
    !isOutOfTime() &&
    bestOut &&
    !(bestOut as AiShotOutcome).sunk &&
    !(bestOut as AiShotOutcome).wentOob
  ) {
    for (let iter = 0; iter < 2; iter++) {
      if (isOutOfTime()) break;
      const curOut = bestOut as AiShotOutcome | null;
      if (!curOut || curOut.sunk || curOut.wentOob) break;
      const toCupX = cup[0] - pos[0];
      const toCupZ = cup[2] - pos[2];
      const toEndX = curOut.endPos[0] - pos[0];
      const toEndZ = curOut.endPos[2] - pos[2];
      const cupYaw = Math.atan2(-toCupX, -toCupZ);
      const endYaw = Math.atan2(-toEndX, -toEndZ);
      const yawErr = normalizeAngle(endYaw - cupYaw);
      const endDist = Math.hypot(toEndX, toEndZ);
      const desiredDist = directDist + 0.25;
      const distRatio =
        endDist > 0.15
          ? Math.max(0.65, Math.min(1.5, desiredDist / endDist))
          : 1.18;

      const corrected: AiShotSpec = {
        aimYawRad: normalizeAngle(bestShot.aimYawRad - yawErr * 0.85),
        clubSpeed: Math.max(
          AI_MIN_CLUB_SPEED,
          Math.min(AI_MAX_CLUB_SPEED, bestShot.clubSpeed * Math.sqrt(distRatio))
        ),
        releaseTimeSec: timeSec,
      };
      const prevScore = bestScore;
      if (evalRecoveryCandidate(corrected)) {
        return buildResult(bestShot, bestOut);
      }
      if (bestScore >= prevScore - 1e-4) break;
    }
  }

  // Wall-escape & around-the-corner bank sweep: whenever blocked by a wall or when the
  // direct/LOS shots made poor geodesic progress (e.g. trapped behind a divider wall on
  // Alpine Peaks H3!), explore moving-obstacle timing phases (if a dynamic obstacle was
  // encountered) and a 12-direction bank & layup fan so bots NEVER repeatedly bang into walls!
  const curBest = bestOut as AiShotOutcome | null;
  const bestMoved = curBest
    ? Math.hypot(
        curBest.endPos[0] - pos[0],
        curBest.endPos[1] - pos[1],
        curBest.endPos[2] - pos[2]
      )
    : 0;
  let poorProgress =
    !curBest ||
    curBest.wentOob ||
    (directDist > 0.45 && bestMoved < 0.35) ||
    (!cupHasLos && curBest.endGeodesicDist > startGeo - 0.3) ||
    (curBest.bounces > 0 && curBest.endGeodesicDist > startGeo - 0.2);

  // If the ball encountered a specific moving obstacle along its path and made poor progress,
  // probe near-future phases of ONLY that obstacle's period before resorting to sideways escapes!
  if (
    poorProgress &&
    sim.hasMovingObstacles &&
    encounteredDynamicOwners.size > 0 &&
    !isOutOfTime()
  ) {
    const specificPeriod = sim.getDynamicOwnersPeriodSec(
      Array.from(encounteredDynamicOwners)
    );
    if (specificPeriod > 0.25) {
      const offsets =
        specificPeriod <= 14
          ? [
              specificPeriod * 0.25,
              specificPeriod * 0.5,
              specificPeriod * 0.75,
            ]
          : [2.0, 4.5, 7.5];
      const probeBase =
        candidates[Math.min(1, candidates.length - 1)] ?? candidates[0];
      for (const off of offsets) {
        if (isOutOfTime()) break;
        const phased: AiShotSpec = {
          aimYawRad: probeBase.aimYawRad,
          clubSpeed: probeBase.clubSpeed,
          releaseTimeSec: timeSec + off,
          needsTiming: true,
          timingPeriodSec: specificPeriod,
        };
        if (evalRecoveryCandidate(phased)) {
          return buildResult(bestShot, bestOut);
        }
      }
      const afterPhase = bestOut as AiShotOutcome | null;
      if (
        afterPhase &&
        !afterPhase.wentOob &&
        afterPhase.endGeodesicDist < startGeo - 0.4
      ) {
        poorProgress = false;
      }
    }
  }

  if (poorProgress && !isOutOfTime()) {
    // Also add bank angles even if zero-width ray falsely said cupHasLos=true (e.g. near a post/curb)
    if (cupHasLos && directDist > 0.5) {
      const extraBanks = sim.geodesic.findBankShotYaws(pos, cup, 3);
      for (const by of extraBanks) {
        if (isOutOfTime()) break;
        for (const spd of [1.8, 3.2]) {
          if (isOutOfTime()) break;
          if (
            evalRecoveryCandidate({
              aimYawRad: by,
              clubSpeed: spd,
              releaseTimeSec: timeSec,
            })
          ) {
            return buildResult(bestShot, bestOut);
          }
        }
      }
    }
    const radialAnglesDeg = [
      -150, -120, -90, -60, -30, 30, 60, 90, 120, 150, 180,
    ];
    for (const deg of radialAnglesDeg) {
      if (isOutOfTime()) break;
      for (const spd of [1.8, 3.1]) {
        if (isOutOfTime()) break;
        if (
          evalRecoveryCandidate({
            aimYawRad: normalizeAngle(baseYaw + (deg * Math.PI) / 180),
            clubSpeed: spd,
            releaseTimeSec: timeSec,
          })
        ) {
          return buildResult(bestShot, bestOut);
        }
      }
    }
  }

  return buildResult(bestShot, bestOut);
}

export function solveRecoveryShot(
  sim: HoleSimulator,
  pos: Vec3Tuple,
  ridingOwnerId: string | null,
  timeSec: number,
  targetHint?: Vec3Tuple,
  maxTimeMs?: number
): AiShotSpec {
  return solveRecoveryShotWithOutcome(
    sim,
    pos,
    ridingOwnerId,
    timeSec,
    targetHint,
    maxTimeMs
  ).shot;
}

export interface LocalSearchStart {
  pos: Vec3Tuple;
  ridingOwnerId: string | null;
  timeSec: number;
  stopOnFirstSolution?: boolean;
  returnBestProgressFallback?: boolean;
  maxWallMs?: number;
}

function* runBeamSearchPassStepwise(
  sim: HoleSimulator,
  budget: SolverBudget,
  onProgress?: (fraction: number, stage: string) => void,
  sliceMs = 0,
  start?: LocalSearchStart,
  maxComputeMs?: number,
  computeTracker?: { usedMs: number }
): Generator<void, DiscoveredSolution[], void> {
  const solutions: DiscoveredSolution[] = [];
  const searchStartMs =
    start?.maxWallMs !== undefined ? performance.now() : 0;
  let sliceStart =
    sliceMs > 0 || maxComputeMs !== undefined ? performance.now() : 0;
  let computeMs = 0;

  const flushSliceCompute = (): void => {
    if (sliceMs > 0 || maxComputeMs !== undefined) {
      const dt = Math.max(0, performance.now() - sliceStart);
      computeMs += dt;
      if (computeTracker) computeTracker.usedMs += dt;
    }
  };

  const isWallTimedOut = (): boolean => {
    if (
      start?.maxWallMs !== undefined &&
      performance.now() - searchStartMs >= start.maxWallMs
    ) {
      return true;
    }
    if (
      maxComputeMs !== undefined &&
      computeMs + (performance.now() - sliceStart) >= maxComputeMs
    ) {
      return true;
    }
    return false;
  };

  const startPos: Vec3Tuple = start
    ? [start.pos[0], start.pos[1], start.pos[2]]
    : [...sim.teeBallPos];
  const startRiding = start ? start.ridingOwnerId : null;
  const startTime = start ? start.timeSec : 0;

  const startGeo = sim.geodesic.sampleDistance(startPos);
  const startDirect = sim.geodesic.sampleDirectDistance(startPos);
  const cupPos = sim.geodesic.getNearestCupPosition(startPos);
  const expandedCells = new Set<string>();
  const cellKeyOf = (p: Vec3Tuple): string =>
    `${Math.round(p[0] / 0.7)},${Math.round(p[1] / 0.55)},${Math.round(p[2] / 0.7)}`;

  let frontier: BeamState[] = [
    {
      pos: [...startPos],
      ridingOwnerId: startRiding,
      timeSec: startTime,
      geodesicDist: startGeo,
      directDist: startDirect,
      shots: [],
      segments: [],
      bounces: 0,
      usedJump: false,
      usesMovingTiming: false,
    },
  ];

  let bestProgressState: BeamState | null = null;
  const considerProgressFallback = (st: BeamState): void => {
    if (!start?.returnBestProgressFallback || st.shots.length === 0) return;
    const gain = startGeo - st.geodesicDist;
    const moved = Math.hypot(
      st.pos[0] - startPos[0],
      st.pos[1] - startPos[1],
      st.pos[2] - startPos[2]
    );
    // Require genuine forward progress toward the cup (not merely bouncing
    // sideways/backwards inside a dead-end trap!)
    const minGain = Math.min(0.45, Math.max(0.2, startGeo * 0.2));
    if (gain < minGain || moved < 0.3) return;
    if (
      !bestProgressState ||
      st.geodesicDist + st.shots.length * 0.25 <
        bestProgressState.geodesicDist + bestProgressState.shots.length * 0.25
    ) {
      bestProgressState = st;
    }
  };

  const buildVerifiedSolution = (
    shots: AiShotSpec[],
    usesMovingTiming: boolean,
    requireSunk: boolean
  ): DiscoveredSolution | null => {
    const verified = sim.simulateSequence(shots, 240, startPos, startRiding);
    if (requireSunk && !verified.sunk) return null;
    if (!requireSunk && (verified.wentOob || verified.outcomes.length === 0)) {
      return null;
    }
    const segments = verified.outcomes.map((o) => o.trail);
    const resampledPath = resampleTrajectory(segments, 20);
    const annotatedShots: AiShotSpec[] = [];
    let anyStrokeTimed = false;
    let curRiding: string | null = startRiding;
    for (let i = 0; i < verified.strokes; i++) {
      const s = shots[i];
      const out = verified.outcomes[i];
      let needsTiming = false;
      let timingPeriodSec: number | undefined;
      if (sim.hasMovingObstacles && out && out.nearDynamicOwners.length > 0) {
        const sp = sim.getDynamicOwnersPeriodSec(out.nearDynamicOwners);
        if (sp > 0.25) timingPeriodSec = sp;
        needsTiming = isShotTimingSensitive(
          sim,
          out.startPos,
          curRiding,
          s,
          out,
          timingPeriodSec
        );
      }
      if (needsTiming) anyStrokeTimed = true;
      annotatedShots.push({
        aimYawRad: s.aimYawRad,
        clubSpeed: s.clubSpeed,
        releaseTimeSec: s.releaseTimeSec,
        needsTiming,
        ...(needsTiming && timingPeriodSec ? { timingPeriodSec } : {}),
      });
      curRiding = out?.endRidingOwnerId ?? null;
    }
    return {
      strokes: verified.strokes,
      shots: annotatedShots,
      segments,
      bounces: verified.totalBounces,
      usedJump: verified.usedJump,
      usesMovingTiming: usesMovingTiming || anyStrokeTimed,
      resampledPath,
      reachedCup: verified.sunk,
    };
  };

  const tryRecordVerifiedSolution = (
    shots: AiShotSpec[],
    usesMovingTiming: boolean
  ): boolean => {
    const sol = buildVerifiedSolution(shots, usesMovingTiming, true);
    if (!sol) return false;
    solutions.push(sol);
    return true;
  };

  let bestStrokeFound = Number.POSITIVE_INFINITY;

  for (let depth = 0; depth < budget.maxStrokes; depth++) {
    // Once we have verified solutions, explore at most +1 stroke deeper (to catch
    // safer layup / alternate routes), while NEVER aborting an unsolved hole early!
    if (start?.stopOnFirstSolution && solutions.length > 0) break;
    if (isWallTimedOut()) break;
    if (depth >= bestStrokeFound + 1) break;
    if (frontier.length === 0) break;

    onProgress?.(
      (depth / budget.maxStrokes) * 0.65,
      `Searching stroke ${depth + 1}/${budget.maxStrokes}`
    );

    const nextCandidates: Array<{ state: BeamState; score: number }> = [];
    const nearMisses: Array<{
      parent: BeamState;
      shot: AiShotSpec;
      dist: number;
    }> = [];

    for (let fi = 0; fi < frontier.length; fi++) {
      if (start?.stopOnFirstSolution && solutions.length > 0) break;
      if (isWallTimedOut()) break;
      const parent = frontier[fi];
      expandedCells.add(cellKeyOf(parent.pos));

      // Dedicated Short-Putt Finisher: if already within ~5.0m of the cup, try a
      // focused slope-aware sink + local 240 Hz polish right away!
      let directFinisherSunk = false;
      if (parent.geodesicDist < 5.0 || parent.directDist < 4.5) {
        const seedFinisher = solveRecoveryShot(
          sim,
          parent.pos,
          parent.ridingOwnerId,
          parent.timeSec
        );
        const finOut = sim.simulateShot(
          parent.pos,
          seedFinisher,
          { simHz: 240, recordTrail: false, maxDurationSec: 12.0 },
          parent.ridingOwnerId
        );
        if (finOut.sunk) {
          let recorded = tryRecordVerifiedSolution(
            [...parent.shots, seedFinisher],
            parent.usesMovingTiming
          );
          if (!recorded) {
            const ref = refineSingleShot(
              sim,
              parent.pos,
              parent.ridingOwnerId,
              seedFinisher,
              budget.refineBudget
            );
            if (ref.outcome.sunk) {
              recorded = tryRecordVerifiedSolution(
                [...parent.shots, ref.shot],
                parent.usesMovingTiming
              );
            }
          }
          if (recorded) {
            directFinisherSunk = true;
            bestStrokeFound = Math.min(bestStrokeFound, depth + 1);
          }
        } else if (!finOut.wentOob && sim.geodesic.sampleDirectDistance(finOut.endPos) < 1.2) {
          const ref = refineSingleShot(
            sim,
            parent.pos,
            parent.ridingOwnerId,
            seedFinisher,
            budget.refineBudget
          );
          if (ref.outcome.sunk) {
            if (
              tryRecordVerifiedSolution(
                [...parent.shots, ref.shot],
                parent.usesMovingTiming
              )
            ) {
              directFinisherSunk = true;
              bestStrokeFound = Math.min(bestStrokeFound, depth + 1);
            }
          }
        }
      }

      // If this non-tee state already sunk cleanly with a direct short putt, don't waste
      // search budget expanding chaotic multi-bounce / backtracking alternatives from the same spot!
      if (directFinisherSunk && depth > 0) {
        continue;
      }

      const isTee = depth === 0;
      const shots = generateCandidateShots(sim, parent, isTee, budget);

      const topPromisingForTiming: Array<{ shot: AiShotSpec; dist: number }> =
        [];

      for (let si = 0; si < shots.length; si++) {
        if (start?.stopOnFirstSolution && solutions.length > 0) break;
        if (isWallTimedOut()) break;
        if (sliceMs > 0 && performance.now() - sliceStart >= sliceMs) {
          flushSliceCompute();
          yield;
          sliceStart = performance.now();
        }
        const shot = shots[si];
        const out = sim.simulateShot(
          parent.pos,
          shot,
          { simHz: 120, recordTrail: true, maxDurationSec: 13.5 },
          parent.ridingOwnerId
        );

        const nextShots = [...parent.shots, shot];
        const nextSegments = [...parent.segments, out.trail];
        const nextBounces = parent.bounces + out.bounces;
        const nextJump = parent.usedJump || out.maxAirHeight > 0.14;

        if (out.sunk) {
          let recorded = tryRecordVerifiedSolution(
            nextShots,
            parent.usesMovingTiming
          );
          if (!recorded) {
            const refined = refineSingleShot(
              sim,
              parent.pos,
              parent.ridingOwnerId,
              shot,
              Math.floor(budget.refineBudget * 0.65)
            );
            if (refined.outcome.sunk) {
              recorded = tryRecordVerifiedSolution(
                [...parent.shots, refined.shot],
                parent.usesMovingTiming
              );
            }
          }
          if (recorded) {
            bestStrokeFound = Math.min(bestStrokeFound, depth + 1);
          }
          continue;
        }

        if (out.wentOob) {
          if (sim.hasMovingObstacles && out.traveledDist > 0.5) {
            topPromisingForTiming.push({
              shot,
              dist: out.endGeodesicDist,
            });
          }
          continue;
        }

        const moved = Math.hypot(
          out.endPos[0] - parent.pos[0],
          out.endPos[1] - parent.pos[1],
          out.endPos[2] - parent.pos[2]
        );
        if (moved < 0.18) continue;

        const endDirect = sim.geodesic.sampleDirectDistance(out.endPos);
        if (endDirect < 1.2) {
          nearMisses.push({ parent, shot, dist: endDirect });
        }

        if (sim.hasMovingObstacles && topPromisingForTiming.length < 8) {
          topPromisingForTiming.push({ shot, dist: out.endGeodesicDist });
        }

        const alreadyExpanded = expandedCells.has(cellKeyOf(out.endPos));
        const progress = parent.geodesicDist - out.endGeodesicDist;
        const climbedLayer = out.endPos[1] > parent.pos[1] + 0.35;
        const backtrackPenalty =
          !climbedLayer && progress < -0.35 ? 2.2 + Math.abs(progress) * 0.6 : 0;
        const stallPenalty =
          (progress < 0.25 && !climbedLayer ? 1.0 : 0) +
          (alreadyExpanded ? 2.5 : 0) +
          backtrackPenalty +
          out.bounces * 0.14;
        const score = out.endGeodesicDist + stallPenalty;

        const nextState: BeamState = {
          pos: out.endPos,
          ridingOwnerId: out.endRidingOwnerId,
          timeSec: out.endTimeSec + 0.1,
          geodesicDist: out.endGeodesicDist,
          directDist: endDirect,
          shots: nextShots,
          segments: nextSegments,
          bounces: nextBounces,
          usedJump: nextJump,
          usesMovingTiming: parent.usesMovingTiming,
        };
        considerProgressFallback(nextState);
        nextCandidates.push({
          score,
          state: nextState,
        });
      }

      // Probe moving-obstacle timing phases on top candidates
      if (
        sim.hasMovingObstacles &&
        budget.timingPhases > 1 &&
        topPromisingForTiming.length > 0
      ) {
        topPromisingForTiming.sort((a, b) => a.dist - b.dist);
        const toProbe = topPromisingForTiming.slice(0, isTee ? 5 : 3);
        const period = sim.obstaclePeriodSec;
        for (const item of toProbe) {
          for (let ph = 1; ph < budget.timingPhases; ph++) {
            const phasedShot: AiShotSpec = {
              ...item.shot,
              releaseTimeSec:
                parent.timeSec + (ph / budget.timingPhases) * period,
            };
            const out = sim.simulateShot(
              parent.pos,
              phasedShot,
              { simHz: 120, recordTrail: true, maxDurationSec: 13.5 },
              parent.ridingOwnerId
            );
            if (out.sunk) {
              if (
                tryRecordVerifiedSolution([...parent.shots, phasedShot], true)
              ) {
                bestStrokeFound = Math.min(bestStrokeFound, depth + 1);
              }
              continue;
            }
            if (out.wentOob) continue;
            const moved = Math.hypot(
              out.endPos[0] - parent.pos[0],
              out.endPos[2] - parent.pos[2]
            );
            if (moved < 0.25) continue;
            const endDirect = sim.geodesic.sampleDirectDistance(out.endPos);
            if (endDirect < 1.2) {
              nearMisses.push({ parent, shot: phasedShot, dist: endDirect });
            }
            nextCandidates.push({
              score: out.endGeodesicDist,
              state: {
                pos: out.endPos,
                ridingOwnerId: out.endRidingOwnerId,
                timeSec: out.endTimeSec + 0.1,
                geodesicDist: out.endGeodesicDist,
                directDist: endDirect,
                shots: [...parent.shots, phasedShot],
                segments: [...parent.segments, out.trail],
                bounces: parent.bounces + out.bounces,
                usedJump: parent.usedJump || out.maxAirHeight > 0.14,
                usesMovingTiming: true,
              },
            });
          }
        }
      }
    }

    // Refine top near-misses at exact 240 Hz to convert lip-outs / close misses into clean sinks!
    nearMisses.sort((a, b) => a.dist - b.dist);
    const maxRefines = depth === 0 ? 4 : 4;
    for (let ri = 0; ri < Math.min(maxRefines, nearMisses.length); ri++) {
      if (start?.stopOnFirstSolution && solutions.length > 0) break;
      if (isWallTimedOut()) break;
      if (sliceMs > 0 && performance.now() - sliceStart >= sliceMs) {
        flushSliceCompute();
        yield;
        sliceStart = performance.now();
      }
      const nm = nearMisses[ri];
      const refined = refineSingleShot(
        sim,
        nm.parent.pos,
        nm.parent.ridingOwnerId,
        nm.shot,
        budget.refineBudget
      );
      if (refined.outcome.sunk) {
        if (
          tryRecordVerifiedSolution(
            [...nm.parent.shots, refined.shot],
            nm.parent.usesMovingTiming ||
              Math.abs(
                refined.shot.releaseTimeSec - nm.shot.releaseTimeSec
              ) > 0.05
          )
        ) {
          bestStrokeFound = Math.min(bestStrokeFound, depth + 1);
        }
      }
    }

    // Split beam selection: ~60% best geodesic progress + ~40% corridor/spatial novelty
    // so split-lane branches landing on the SAME green (e.g. left vs right bridge) BOTH survive!
    nextCandidates.sort((a, b) => a.score - b.score);
    const nextFrontier: BeamState[] = [];
    const selectedKeys = new Set<string>();
    const progressSlots = Math.max(2, Math.ceil(budget.beamWidth * 0.6));

    const corridorMidpointOf = (st: BeamState): Vec3Tuple => {
      const seg = st.segments[0];
      if (!seg || seg.length === 0) return st.pos;
      return seg[Math.floor(seg.length * 0.5)];
    };

    const frontierKeyOf = (st: BeamState): string => {
      const mid = corridorMidpointOf(st);
      const midBucket = `${Math.round(mid[0] / 2.2)},${Math.round(mid[1] / 1.2)},${Math.round(mid[2] / 2.2)}`;
      return `${cellKeyOf(st.pos)}|${midBucket}`;
    };

    const tryAddFrontier = (st: BeamState): boolean => {
      const key = frontierKeyOf(st);
      if (selectedKeys.has(key)) return false;
      selectedKeys.add(key);
      nextFrontier.push(st);
      return true;
    };

    for (const cand of nextCandidates) {
      if (nextFrontier.length >= progressSlots) break;
      tryAddFrontier(cand.state);
    }

    // Remaining slots: pick spatially diverse OR corridor-distinct (different midpoints!) states
    const noveltyScored = nextCandidates
      .filter((c) => !selectedKeys.has(frontierKeyOf(c.state)))
      .map((c) => {
        const cMid = corridorMidpointOf(c.state);
        let minEndDist = Infinity;
        let minMidDist = Infinity;
        for (const f of nextFrontier) {
          const ed = Math.hypot(
            f.pos[0] - c.state.pos[0],
            f.pos[1] - c.state.pos[1],
            f.pos[2] - c.state.pos[2]
          );
          if (ed < minEndDist) minEndDist = ed;
          const fMid = corridorMidpointOf(f);
          const md = Math.hypot(
            fMid[0] - cMid[0],
            fMid[1] - cMid[1],
            fMid[2] - cMid[2]
          );
          if (md < minMidDist) minMidDist = md;
        }
        const elevGainTowardCup =
          cupPos[1] > startPos[1] + 0.5
            ? Math.max(0, c.state.pos[1] - startPos[1]) * 1.4
            : Math.max(0, c.state.pos[1] - startPos[1]) * 1.8;
        const unexpandedBonus = expandedCells.has(cellKeyOf(c.state.pos))
          ? -4
          : 2;
        const corridorBonus = Math.min(5.0, minMidDist) * 1.1;
        const novelty =
          Math.min(4.0, minEndDist) * 0.65 +
          corridorBonus +
          elevGainTowardCup +
          unexpandedBonus -
          c.state.geodesicDist * 0.35 -
          c.state.bounces * 0.12;
        return { state: c.state, novelty };
      })
      .sort((a, b) => b.novelty - a.novelty);

    for (const item of noveltyScored) {
      if (nextFrontier.length >= budget.beamWidth) break;
      tryAddFrontier(item.state);
    }

    // Re-verify the small selected frontier (5-12 states) at exact 240 Hz so the next
    // depth's Short-Putt Finisher and local refinement aim from true 240 Hz ball positions!
    const exactFrontier: BeamState[] = [];
    for (const st of nextFrontier) {
      if (start?.stopOnFirstSolution && solutions.length > 0) break;
      if (isWallTimedOut()) break;
      if (sliceMs > 0 && performance.now() - sliceStart >= sliceMs) {
        flushSliceCompute();
        yield;
        sliceStart = performance.now();
      }
      const seq = sim.simulateSequence(st.shots, 240, startPos, startRiding);
      if (seq.sunk) {
        if (tryRecordVerifiedSolution(st.shots, st.usesMovingTiming)) {
          bestStrokeFound = Math.min(bestStrokeFound, seq.strokes);
        }
        continue;
      }
      if (seq.wentOob || seq.outcomes.length === 0) continue;
      const last = seq.outcomes[seq.outcomes.length - 1];
      const nextSt: BeamState = {
        ...st,
        pos: last.endPos,
        ridingOwnerId: last.endRidingOwnerId,
        timeSec: last.endTimeSec + 0.1,
        geodesicDist: last.endGeodesicDist,
        directDist: sim.geodesic.sampleDirectDistance(last.endPos),
        segments: seq.outcomes.map((o) => o.trail),
        bounces: seq.totalBounces,
        usedJump: seq.usedJump,
      };
      considerProgressFallback(nextSt);
      exactFrontier.push(nextSt);
    }

    frontier = exactFrontier;
  }

  if (
    solutions.length === 0 &&
    start?.returnBestProgressFallback &&
    bestProgressState
  ) {
    const bp = bestProgressState as BeamState;
    const fallbackSol = buildVerifiedSolution(
      bp.shots,
      bp.usesMovingTiming,
      false
    );
    if (fallbackSol) {
      solutions.push(fallbackSol);
    }
  }

  flushSliceCompute();
  return solutions;
}

/**
 * Time-sliced multi-stroke route discovery starting from an arbitrary off-route
 * ball position (e.g., when a bot is knocked behind a wall or into a pocket
 * where 1-stroke greedy recovery stalls). Stops as soon as a verified route to
 * the cup is found, or returns the best multi-stroke escape sequence if the
 * cup is farther than `maxStrokes` away.
 */
export function* discoverLocalSolutionsStepwise(
  sim: HoleSimulator,
  pos: Vec3Tuple,
  ridingOwnerId: string | null,
  timeSec: number,
  options: {
    sliceMs?: number;
    maxStrokes?: number;
    maxWallMs?: number;
  } = {}
): Generator<void, DiscoveredSolution[], void> {
  const budget: SolverBudget = {
    beamWidth: 4,
    maxStrokes: options.maxStrokes ?? 4,
    radialDirsTee: 10,
    radialDirsMid: 4,
    refineBudget: 8,
    timingPhases: 2,
    compactFans: true,
  };
  return yield* runBeamSearchPassStepwise(
    sim,
    budget,
    undefined,
    options.sliceMs ?? 25,
    {
      pos,
      ridingOwnerId,
      timeSec,
      stopOnFirstSolution: true,
      returnBestProgressFallback: true,
      maxWallMs: options.maxWallMs ?? 800,
    }
  );
}

/**
 * Generator version of `discoverHoleSolutions` that yields cleanly every
 * `sliceMs` milliseconds so a persistent Web Worker can answer live bot shot
 * queries (`plan_bot_shot`) immediately without stalling behind a background
 * hole search or next-hole prewarm!
 */
export function* discoverHoleSolutionsStepwise(
  sim: HoleSimulator,
  preset: 'fast' | 'standard' | 'deep' = 'standard',
  onProgress?: (fraction: number, stage: string) => void,
  sliceMs = 25,
  maxComputeMs?: number
): Generator<void, DiscoveredSolution[], void> {
  const budget = getSolverBudget(preset, sim.holeDef.par);
  const tracker = maxComputeMs !== undefined ? { usedMs: 0 } : undefined;
  const pass1Cap =
    maxComputeMs !== undefined ? Math.max(500, maxComputeMs * 0.65) : undefined;
  let solutions = yield* runBeamSearchPassStepwise(
    sim,
    budget,
    onProgress,
    sliceMs,
    undefined,
    pass1Cap,
    tracker
  );

  // Automatic per-hole escalation: keep easy holes fast, while giving unsolved
  // complex holes (steep climbs, narrow arches, multi-turn chutes) a deeper pass!
  if (solutions.length === 0 && preset !== 'deep') {
    const remainingCap =
      maxComputeMs !== undefined && tracker
        ? Math.max(0, maxComputeMs - tracker.usedMs)
        : undefined;
    if (remainingCap === undefined || remainingCap >= 600) {
      const escalatedPreset = preset === 'fast' ? 'standard' : 'deep';
      const escalatedBudget = getSolverBudget(escalatedPreset, sim.holeDef.par);
      onProgress?.(
        0.45,
        `Escalating unsolved hole to ${escalatedPreset} search`
      );
      solutions = yield* runBeamSearchPassStepwise(
        sim,
        escalatedBudget,
        onProgress,
        sliceMs,
        undefined,
        remainingCap,
        tracker
      );
    }
  }

  return solutions;
}

/**
 * Discovers a diverse set of verified 240 Hz tee-to-cup solutions across
 * multiple strokes, spatial corridors, hills/ridges, bank shots, jumps, and
 * moving-obstacle phases. Automatically escalates search budget if an initial
 * pass fails to solve a complex hole.
 */
export function discoverHoleSolutions(
  sim: HoleSimulator,
  preset: 'fast' | 'standard' | 'deep' = 'standard',
  onProgress?: (fraction: number, stage: string) => void
): DiscoveredSolution[] {
  const gen = discoverHoleSolutionsStepwise(sim, preset, onProgress, 0);
  let step = gen.next();
  while (!step.done) {
    step = gen.next();
  }
  return step.value;
}
