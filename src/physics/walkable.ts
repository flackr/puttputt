import { detHypot2 } from '../core/det-math.ts';
import type {
  DynamicSurfaceMotion,
  PhysicsTriangle,
  Vec3Tuple,
} from '../core/types.ts';
import { TriangleBVH, closestPointOnTriangle } from './bvh.ts';
import { transformPointByMatrix4 } from './moving-obstacles.ts';

export interface GroundSurfaceSample {
  y: number | null;
  motion: DynamicSurfaceMotion | null;
}

export interface PlatformRideAnchor {
  ownerId: string | null;
  localPos: Vec3Tuple;
  prevYawRad: number;
}

export interface PlatformRideDelta {
  dx: number;
  dy: number;
  dz: number;
  dYaw: number;
  riding: boolean;
}

export function createPlatformRideAnchor(): PlatformRideAnchor {
  return {
    ownerId: null,
    localPos: [0, 0, 0],
    prevYawRad: 0,
  };
}

function wrapDeltaRad(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

const SCRATCH_RIDE_WORLD: Vec3Tuple = [0, 0, 0];
const SCRATCH_RIDE_SURFACE: GroundSurfaceSample = { y: null, motion: null };

/**
 * Computes the per-frame rigid displacement `(dx, dy, dz)` and optional yaw delta
 * `dYaw` for a standing player anchored to a moving platform.
 * When `rotateWithPlatform` is `false`, the player's position still orbits smoothly
 * with rotating platforms while their facing yaw stays steady for comfort.
 */
export function computePlayerPlatformRideDelta(
  footX: number,
  footY: number,
  footZ: number,
  anchor: PlatformRideAnchor,
  walkable: WalkableCollider | null,
  rotateWithPlatform: boolean,
  out: PlatformRideDelta
): PlatformRideDelta {
  out.dx = 0;
  out.dy = 0;
  out.dz = 0;
  out.dYaw = 0;
  out.riding = false;
  if (!walkable || !anchor.ownerId) {
    return out;
  }
  const motion = walkable.getDynamicMotion(anchor.ownerId);
  if (!motion || !motion.worldMatrix) {
    anchor.ownerId = null;
    return out;
  }
  transformPointByMatrix4(
    motion.worldMatrix,
    anchor.localPos[0],
    anchor.localPos[1],
    anchor.localPos[2],
    SCRATCH_RIDE_WORLD
  );
  out.dx = SCRATCH_RIDE_WORLD[0] - footX;
  out.dy = SCRATCH_RIDE_WORLD[1] - footY;
  out.dz = SCRATCH_RIDE_WORLD[2] - footZ;
  const curYaw = motion.yawRad ?? 0;
  const rawDYaw = wrapDeltaRad(curYaw - anchor.prevYawRad);
  anchor.prevYawRad = curYaw;
  out.dYaw = rotateWithPlatform ? rawDYaw : 0;
  out.riding = true;
  return out;
}

/**
 * Explicitly anchors a player's foot position `(footX, footY, footZ)` to a
 * specific moving platform `ownerId` (even when hovering slightly off the edge
 * of a narrow platform beside their ball). Returns true if anchored.
 */
export function attachPlayerToMovingPlatform(
  footX: number,
  footY: number,
  footZ: number,
  ownerId: string | null | undefined,
  walkable: WalkableCollider | null,
  anchor: PlatformRideAnchor
): boolean {
  if (!ownerId || !walkable) {
    anchor.ownerId = null;
    return false;
  }
  const m = walkable.getDynamicMotion(ownerId);
  if (!m || !m.invWorldMatrix) {
    anchor.ownerId = null;
    return false;
  }
  anchor.ownerId = ownerId;
  transformPointByMatrix4(m.invWorldMatrix, footX, footY, footZ, anchor.localPos);
  anchor.prevYawRad = m.yawRad ?? 0;
  return true;
}

/**
 * Refreshes the player's moving-platform anchor from their post-walk foot position.
 * Call after player walk/teleport/hover updates each frame.
 */
export function updatePlayerPlatformAnchor(
  footX: number,
  footY: number,
  footZ: number,
  hovering: boolean,
  walkable: WalkableCollider | null,
  anchor: PlatformRideAnchor
): void {
  if (hovering || !walkable) {
    anchor.ownerId = null;
    return;
  }
  walkable.sampleGroundSurface(footX, footZ, footY, 0.48, SCRATCH_RIDE_SURFACE);
  const m = SCRATCH_RIDE_SURFACE.motion;
  if (
    SCRATCH_RIDE_SURFACE.y !== null &&
    m &&
    m.ownerId &&
    m.invWorldMatrix &&
    Math.abs(SCRATCH_RIDE_SURFACE.y - footY) <= 0.48
  ) {
    anchor.ownerId = m.ownerId;
    transformPointByMatrix4(
      m.invWorldMatrix,
      footX,
      SCRATCH_RIDE_SURFACE.y,
      footZ,
      anchor.localPos
    );
    anchor.prevYawRad = m.yawRad ?? 0;
  } else {
    anchor.ownerId = null;
  }
}

export interface WalkStepResult {
  x: number;
  y: number;
  z: number;
  supported: boolean;
}

export interface WalkColliderOptions {
  playerRadius?: number;
  maxStepUp?: number;
  /** Maximum downward elevation change allowed in a single walking step (prevents walking off steep ledges; default 0.55 m) */
  maxStepDown?: number;
  bodyHeight?: number;
}

export interface SafeStandOptions {
  /** Player body radius for geometry clearance checks (default 0.24 m) */
  playerRadius?: number;
  /** Maximum acceptable ground height above anchor Y (default 0.65 m) */
  maxStepUp?: number;
  /** Maximum acceptable ground drop below anchor Y before entering flying/hover mode (default 0.65 m) */
  maxDropDown?: number;
  /** Player standing height for geometry obstruction checks (default 1.65 m) */
  bodyHeight?: number;
  /** Minimum offset fraction when stepping closer toward the anchor (default 0.2) */
  minOffsetScale?: number;
  /** Number of closer intervals to sample from 1.0 down to minOffsetScale (default 5) */
  steps?: number;
  /** Whether to also try scale = 0 (directly at anchor) during grounded pass (default false) */
  allowAnchorFallback?: boolean;
}

export interface SafeStandResult {
  x: number;
  y: number;
  z: number;
  /** True when no solid ground exists within acceptable height bounds so the player should enter flying/hover mode */
  hover: boolean;
  /** Fraction of desiredOffset selected (1.0 = exact desired offset, < 1.0 = pulled closer to anchor) */
  offsetScale: number;
}

const DEFAULT_PLAYER_RADIUS = 0.26;
const DEFAULT_MAX_STEP_UP = 0.52;
const DEFAULT_MAX_STEP_DOWN = 0.55;
const DEFAULT_BODY_HEIGHT = 1.65;

// 5-point foot footprint (center + 8 cm cross) bridges tiny 5.4 cm golf cup holes
const FOOT_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [0.08, 0],
  [-0.08, 0],
  [0, 0.08],
  [0, -0.08],
];

/**
 * Deterministic, headless-testable character walking & teleport collider built
 * over the unified course `TriangleBVH`.
 *
 * - Steps smoothly up/down across greens, ramps, mounds, wood curbs, low
 *   obstacles, benches, and pavilion decks (`<= maxStepUp`).
 * - Ignores overhead roofs/canopies above `currentFootY + maxStepUp`.
 * - Smoothly blocks and slides around tall solid obstacles (pavilion posts,
 *   signboards, tree trunks, tall boulders) at waist/chest height.
 * - Zero per-frame heap allocations.
 */
export class WalkableCollider {
  private readonly bvh: TriangleBVH;
  private readonly triangles: readonly PhysicsTriangle[];
  private dynamicTriangles: readonly PhysicsTriangle[] = [];
  private readonly dynamicMotionById = new Map<string, DynamicSurfaceMotion>();
  private readonly scratchIndices: number[] = [];
  private readonly scratchClosest: Vec3Tuple = [0, 0, 0];
  private readonly scratchSingleSurface: GroundSurfaceSample = {
    y: null,
    motion: null,
  };
  private readonly scratchGroundSurface: GroundSurfaceSample = {
    y: null,
    motion: null,
  };

  constructor(triangles: readonly PhysicsTriangle[], existingBvh?: TriangleBVH) {
    this.triangles = triangles;
    this.bvh = existingBvh ?? new TriangleBVH(triangles);
  }

  setDynamicTriangles(triangles: readonly PhysicsTriangle[]): void {
    this.dynamicTriangles = triangles;
    this.dynamicMotionById.clear();
    for (let i = 0; i < triangles.length; i++) {
      const m = triangles[i].motion;
      if (m && m.ownerId && !this.dynamicMotionById.has(m.ownerId)) {
        this.dynamicMotionById.set(m.ownerId, m);
      }
    }
  }

  getDynamicMotion(ownerId: string): DynamicSurfaceMotion | undefined {
    return this.dynamicMotionById.get(ownerId);
  }

  private sampleSinglePointSurface(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp: number,
    out: GroundSurfaceSample
  ): GroundSurfaceSample {
    const maxY = currentFootY + maxStepUp;
    const minY = currentFootY - 4.5;
    this.scratchIndices.length = 0;
    this.bvh.queryAABB(
      x - 0.02,
      minY,
      z - 0.02,
      x + 0.02,
      maxY + 0.05,
      z + 0.02,
      this.scratchIndices
    );

    let bestY = -Infinity;
    let found = false;
    let bestMotion: DynamicSurfaceMotion | null = null;

    const totalCount =
      this.scratchIndices.length + this.dynamicTriangles.length;
    for (let i = 0; i < totalCount; i++) {
      const tri =
        i < this.scratchIndices.length
          ? this.triangles[this.scratchIndices[i]]
          : this.dynamicTriangles[i - this.scratchIndices.length];
      if (tri.nonWalkable) continue;
      if (tri.normal[1] < 0.45 && !tri.walkableBase) continue;

      const ax = tri.a[0];
      const az = tri.a[2];
      const bx = tri.b[0];
      const bz = tri.b[2];
      const cx = tri.c[0];
      const cz = tri.c[2];

      const denom = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
      if (Math.abs(denom) < 1e-8) continue;

      const w1 = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denom;
      const w2 = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denom;
      const w3 = 1 - w1 - w2;

      if (w1 >= -1e-4 && w2 >= -1e-4 && w3 >= -1e-4) {
        const y = w1 * tri.a[1] + w2 * tri.b[1] + w3 * tri.c[1];
        if (y <= maxY && y >= minY && y > bestY) {
          bestY = y;
          found = true;
          bestMotion = tri.motion ?? null;
        }
      }
    }

    out.y = found ? bestY : null;
    out.motion = found ? bestMotion : null;
    return out;
  }

  /**
   * Samples the highest walkable surface (`normal.y >= 0.45`) at `(x, z)` that
   * does not exceed `currentFootY + maxStepUp` (so roofs overhead are ignored).
   */
  sampleSinglePointHeight(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp = DEFAULT_MAX_STEP_UP
  ): number | null {
    return this.sampleSinglePointSurface(
      x,
      z,
      currentFootY,
      maxStepUp,
      this.scratchSingleSurface
    ).y;
  }

  /**
   * Samples walkable foot height AND supporting dynamic surface motion (if any)
   * over a small 8 cm foot disk.
   */
  sampleGroundSurface(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp = DEFAULT_MAX_STEP_UP,
    out: GroundSurfaceSample = this.scratchGroundSurface
  ): GroundSurfaceSample {
    const center = this.sampleSinglePointSurface(
      x,
      z,
      currentFootY,
      maxStepUp,
      this.scratchSingleSurface
    );
    let bestY = center.y ?? -Infinity;
    let found = center.y !== null;
    let bestMotion: DynamicSurfaceMotion | null = center.motion;

    for (let k = 1; k < FOOT_OFFSETS.length; k++) {
      const sample = this.sampleSinglePointSurface(
        x + FOOT_OFFSETS[k][0],
        z + FOOT_OFFSETS[k][1],
        currentFootY,
        maxStepUp,
        this.scratchSingleSurface
      );
      if (sample.y !== null && (!found || sample.y > bestY)) {
        bestY = sample.y;
        found = true;
        bestMotion = sample.motion;
      }
    }

    out.y = found ? bestY : null;
    out.motion = found ? bestMotion : null;
    return out;
  }

  /**
   * Samples walkable foot height over a small 8 cm foot disk so the player
   * glides cleanly across cut 3D golf cups without dipping into them while
   * accurately stepping onto slopes, ramps, curbs, and low obstacles.
   */
  sampleGroundHeight(
    x: number,
    z: number,
    currentFootY: number,
    maxStepUp = DEFAULT_MAX_STEP_UP
  ): number | null {
    return this.sampleGroundSurface(
      x,
      z,
      currentFootY,
      maxStepUp,
      this.scratchGroundSurface
    ).y;
  }

  /**
   * Resolves a horizontal walking step from `(prevX, prevFootY, prevZ)` toward
   * `(targetX, targetZ)`:
   *  1. Pushes out of tall solid obstacles (`prevFootY + maxStepUp .. bodyHeight`)
   *  2. Samples the walkable ground/obstacle height beneath the resolved foot
   *  3. Keeps the player on supported terrain (sliding along island edges)
   */
  resolveWalkMove(
    prevX: number,
    prevFootY: number,
    prevZ: number,
    targetX: number,
    targetZ: number,
    out: WalkStepResult,
    options: WalkColliderOptions = {}
  ): WalkStepResult {
    const radius = options.playerRadius ?? DEFAULT_PLAYER_RADIUS;
    const maxStepUp = options.maxStepUp ?? DEFAULT_MAX_STEP_UP;
    const maxStepDown = options.maxStepDown ?? DEFAULT_MAX_STEP_DOWN;
    const bodyHeight = options.bodyHeight ?? DEFAULT_BODY_HEIGHT;

    let x = targetX;
    let z = targetZ;

    // 1. Horizontal slide-out against tall solid obstacles (above step-up height)
    const bodyMinY = prevFootY + maxStepUp;
    const bodyMaxY = prevFootY + bodyHeight;
    const checkY1 = bodyMinY + 0.14;
    const checkY2 = prevFootY + Math.min(bodyHeight - 0.25, 1.25);

    for (let iter = 0; iter < 2; iter++) {
      this.scratchIndices.length = 0;
      this.bvh.queryAABB(
        x - radius,
        bodyMinY,
        z - radius,
        x + radius,
        bodyMaxY,
        z + radius,
        this.scratchIndices
      );

      const totalObs =
        this.scratchIndices.length + this.dynamicTriangles.length;
      for (let i = 0; i < totalObs; i++) {
        const tri =
          i < this.scratchIndices.length
            ? this.triangles[this.scratchIndices[i]]
            : this.dynamicTriangles[i - this.scratchIndices.length];
        // Ignore flat floors and overhead roofs; collide with steep obstacle walls
        if (Math.abs(tri.normal[1]) > 0.65) continue;

        for (let hPass = 0; hPass < 2; hPass++) {
          const cy = hPass === 0 ? checkY1 : checkY2;
          closestPointOnTriangle(
            x,
            cy,
            z,
            tri.a,
            tri.b,
            tri.c,
            this.scratchClosest
          );
          const cpY = this.scratchClosest[1];
          if (cpY < bodyMinY - 0.04 || cpY > bodyMaxY + 0.04) continue;

          const dx = x - this.scratchClosest[0];
          const dz = z - this.scratchClosest[2];
          const distSq = dx * dx + dz * dz;
          if (distSq < radius * radius) {
            if (distSq > 1e-8) {
              const dist = Math.sqrt(distSq);
              const push = radius - dist;
              x += (dx / dist) * push;
              z += (dz / dist) * push;
            } else {
              const nLen = detHypot2(tri.normal[0], tri.normal[2]) || 1;
              x += (tri.normal[0] / nLen) * radius;
              z += (tri.normal[2] / nLen) * radius;
            }
          }
        }
      }
    }

    // 2. Sample walkable surface height beneath the new (x, z), rejecting steep ledge drops (> maxStepDown)
    const sampleSafeStep = (cx: number, cz: number): number | null => {
      const fy = this.sampleGroundHeight(cx, cz, prevFootY, maxStepUp);
      if (fy === null) return null;
      if (prevFootY - fy > maxStepDown) return null;
      return fy;
    };

    let footY = sampleSafeStep(x, z);
    if (footY !== null) {
      out.x = x;
      out.y = footY;
      out.z = z;
      out.supported = true;
      return out;
    }

    // Try sliding along X or Z alone if stepping off a steep ledge or island perimeter
    footY = sampleSafeStep(x, prevZ);
    if (footY !== null) {
      out.x = x;
      out.y = footY;
      out.z = prevZ;
      out.supported = true;
      return out;
    }

    footY = sampleSafeStep(prevX, z);
    if (footY !== null) {
      out.x = prevX;
      out.y = footY;
      out.z = z;
      out.supported = true;
      return out;
    }

    // Fallback: stay at previous supported position without plunging down a steep drop
    const fallbackY = sampleSafeStep(prevX, prevZ) ?? prevFootY;
    out.x = prevX;
    out.y = fallbackY;
    out.z = prevZ;
    out.supported = false;
    return out;
  }

  /**
   * Returns true if a standing/hovering player cylinder at `(x, footY, z)`
   * penetrates solid walls, cliffs, boulders, pillars, or low overhead slabs
   * across `[footY + 0.34, footY + bodyHeight]` (ignoring low <= 30 cm curbs).
   */
  isBodyObstructed(
    x: number,
    footY: number,
    z: number,
    playerRadius = 0.24,
    bodyHeight = DEFAULT_BODY_HEIGHT
  ): boolean {
    const bodyMinY = footY + 0.34;
    const bodyMaxY = footY + bodyHeight;
    this.scratchIndices.length = 0;
    this.bvh.queryAABB(
      x - playerRadius,
      bodyMinY,
      z - playerRadius,
      x + playerRadius,
      bodyMaxY,
      z + playerRadius,
      this.scratchIndices
    );

    const wallRadSq = playerRadius * playerRadius;
    const slabRadSq = playerRadius * 0.75 * (playerRadius * 0.75);
    const checkY0 = footY + 0.5;
    const checkY1 = footY + Math.min(bodyHeight * 0.62, 1.02);
    const checkY2 = footY + Math.max(0.6, bodyHeight - 0.14);

    const totalCheck =
      this.scratchIndices.length + this.dynamicTriangles.length;
    for (let i = 0; i < totalCheck; i++) {
      const tri =
        i < this.scratchIndices.length
          ? this.triangles[this.scratchIndices[i]]
          : this.dynamicTriangles[i - this.scratchIndices.length];
      const isSteep = Math.abs(tri.normal[1]) <= 0.72;
      const minY = isSteep ? footY + 0.32 : footY + 0.44;
      const radSq = isSteep ? wallRadSq : slabRadSq;

      for (let hPass = 0; hPass < 3; hPass++) {
        const cy = hPass === 0 ? checkY0 : hPass === 1 ? checkY1 : checkY2;
        closestPointOnTriangle(
          x,
          cy,
          z,
          tri.a,
          tri.b,
          tri.c,
          this.scratchClosest
        );
        const cpY = this.scratchClosest[1];
        if (cpY < minY || cpY > bodyMaxY) continue;
        const dx = x - this.scratchClosest[0];
        const dz = z - this.scratchClosest[2];
        if (dx * dx + dz * dz < radSq) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Tests whether the line segment from `(ax, ay, az)` to `(bx, by, bz)` crosses
   * any steep solid triangle (cliff face, tall rock/wall, signboard, pillar).
   * Prevents placing the player inside a wide solid cliff/mesa or behind a wall
   * relative to the anchor point.
   */
  isSegmentBlockedBySolid(
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number
  ): boolean {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const lenSq = dx * dx + dy * dy + dz * dz;
    if (lenSq < 1e-6) return false;

    const minX = Math.min(ax, bx) - 0.02;
    const minY = Math.min(ay, by) - 0.02;
    const minZ = Math.min(az, bz) - 0.02;
    const maxX = Math.max(ax, bx) + 0.02;
    const maxY = Math.max(ay, by) + 0.02;
    const maxZ = Math.max(az, bz) + 0.02;

    this.scratchIndices.length = 0;
    this.bvh.queryAABB(minX, minY, minZ, maxX, maxY, maxZ, this.scratchIndices);

    for (let i = 0; i < this.scratchIndices.length; i++) {
      const tri = this.triangles[this.scratchIndices[i]];
      if (Math.abs(tri.normal[1]) > 0.78) continue;

      const e1x = tri.b[0] - tri.a[0];
      const e1y = tri.b[1] - tri.a[1];
      const e1z = tri.b[2] - tri.a[2];
      const e2x = tri.c[0] - tri.a[0];
      const e2y = tri.c[1] - tri.a[1];
      const e2z = tri.c[2] - tri.a[2];

      const px = dy * e2z - dz * e2y;
      const py = dz * e2x - dx * e2z;
      const pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-8) continue;

      const invDet = 1 / det;
      const tx = ax - tri.a[0];
      const ty = ay - tri.a[1];
      const tz = az - tri.a[2];
      const u = (tx * px + ty * py + tz * pz) * invDet;
      if (u < -1e-4 || u > 1 + 1e-4) continue;

      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;
      const v = (dx * qx + dy * qy + dz * qz) * invDet;
      if (v < -1e-4 || u + v > 1 + 1e-4) continue;

      const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (t > 0.02 && t < 0.995) {
        return true;
      }
    }
    return false;
  }

  /**
   * Common VR positioning helper: given an `anchor` and a desired horizontal
   * `[offsetX, offsetZ]` from that anchor, finds a safe standing height that
   * avoids falling off steep drops or spawning inside geometry.
   *
   * 1. First tries grounded positions from full desired offset (`1.0`) stepping
   *    closer toward the anchor (`minOffsetScale`) that are within
   *    `[anchorY - maxDropDown, anchorY + maxStepUp]` and unobstructed.
   * 2. If no safe grounded spot exists (e.g. ball on a narrow bridge or cliff
   *    edge), tries unobstructed positions in flying/hover mode (`hover: true`)
   *    at `anchorY`, stepping closer toward the anchor if needed.
   * 3. Falls back to the anchor itself if every offset is obstructed.
   */
  resolveSafeStandPosition(
    anchor: Vec3Tuple,
    desiredOffset: readonly [number, number],
    options: SafeStandOptions = {},
    out: SafeStandResult = { x: 0, y: 0, z: 0, hover: false, offsetScale: 1 }
  ): SafeStandResult {
    const playerRadius = options.playerRadius ?? 0.24;
    const maxStepUp = options.maxStepUp ?? 0.65;
    const maxDropDown = options.maxDropDown ?? 0.65;
    const bodyHeight = options.bodyHeight ?? DEFAULT_BODY_HEIGHT;
    const minScale = Math.max(0, Math.min(1, options.minOffsetScale ?? 0.2));
    const steps = Math.max(1, options.steps ?? 5);
    const allowAnchorFallback = options.allowAnchorFallback ?? false;

    const [ax, ay, az] = anchor;
    const [offX, offZ] = desiredOffset;

    const isClear = (cx: number, footY: number, cz: number): boolean => {
      if (this.isBodyObstructed(cx, footY, cz, playerRadius, bodyHeight)) {
        return false;
      }
      if (
        this.isSegmentBlockedBySolid(
          ax,
          ay + 0.65,
          az,
          cx,
          footY + 0.65,
          cz
        )
      ) {
        return false;
      }
      if (
        this.isSegmentBlockedBySolid(
          ax,
          ay + 1.35,
          az,
          cx,
          footY + 1.35,
          cz
        )
      ) {
        return false;
      }
      return true;
    };

    // Pass 1: Solid ground within [ay - maxDropDown, ay + maxStepUp] & unobstructed
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      const scale = 1 - frac * (1 - minScale);
      const cx = ax + offX * scale;
      const cz = az + offZ * scale;
      const gy = this.sampleGroundHeight(cx, cz, ay, maxStepUp);
      if (
        gy !== null &&
        gy >= ay - maxDropDown &&
        gy <= ay + maxStepUp &&
        isClear(cx, gy, cz)
      ) {
        out.x = cx;
        out.y = gy;
        out.z = cz;
        out.hover = false;
        out.offsetScale = scale;
        return out;
      }
    }

    if (allowAnchorFallback && minScale > 0) {
      const gy = this.sampleGroundHeight(ax, az, ay, maxStepUp);
      if (
        gy !== null &&
        gy >= ay - maxDropDown &&
        gy <= ay + maxStepUp &&
        !this.isBodyObstructed(ax, gy, az, playerRadius, bodyHeight)
      ) {
        out.x = ax;
        out.y = gy;
        out.z = az;
        out.hover = false;
        out.offsetScale = 0;
        return out;
      }
    }

    // Pass 2: No safe ground nearby -> hover/flying mode at anchor height, stepping closer if obstructed
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      const scale = 1 - frac * (1 - minScale);
      const cx = ax + offX * scale;
      const cz = az + offZ * scale;
      if (isClear(cx, ay, cz)) {
        out.x = cx;
        out.y = ay;
        out.z = cz;
        out.hover = true;
        out.offsetScale = scale;
        return out;
      }
    }

    // Pass 3: Ultimate fallback right at the anchor
    const anchorGround = this.sampleGroundHeight(ax, az, ay, maxStepUp);
    const anchorGrounded =
      anchorGround !== null &&
      anchorGround >= ay - maxDropDown &&
      anchorGround <= ay + maxStepUp;
    out.x = ax;
    out.y = anchorGrounded ? anchorGround : ay;
    out.z = az;
    out.hover = !anchorGrounded;
    out.offsetScale = 0;
    return out;
  }

  /**
   * Checks if a VR teleport arc sample `(x, arcY, z)` has reached or passed a
   * walkable surface directly beneath it (allowing teleporting onto elevated
   * ramps, upper greens, and pavilion decks while ignoring roofs above).
   */
  sampleTeleportSurface(x: number, arcY: number, z: number): number | null {
    const groundY = this.sampleSinglePointHeight(x, z, arcY, 0.25);
    if (groundY !== null && arcY <= groundY + 0.05) {
      return groundY;
    }
    return null;
  }
}
