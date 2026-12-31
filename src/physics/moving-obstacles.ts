import * as THREE from 'three';
import { detCos, detSin } from '../core/det-math.ts';
import type {
  DynamicSurfaceMotion,
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import {
  resolveSlidingGateSpec,
  type MotionPath,
  type ObstacleInstance,
} from '../course/schema.ts';
import { eulerYXZMatrix3 } from '../course/solid-geometry.ts';
import { computeSmoothVertexNormals } from '../course/smooth-normals.ts';
import { applyCameraOcclusionFade } from '../scene/camera-occlusion.ts';
import {
  evaluateMotionPoseAt,
  writePoseMatrix,
  type EvaluatedMotionPose,
} from './motion-path.ts';

export interface AnimatedMotionAssemblySpec {
  ownerId: string;
  /** Optional parent animated assembly ID for hierarchical/articulated motion chains */
  parentOwnerId?: string;
  motion: MotionPath;
  /** Base pose of the animated root acting as Node #1 (Start) */
  basePose?: EvaluatedMotionPose;
  /** Local-space triangles (already inverse-transformed by the owner's base pose) */
  localTriangles: PhysicsTriangle[];
}

export interface AnimatedMotionAssemblyVisual {
  ownerId: string;
  /** Optional parent animated assembly ID for hierarchical/articulated motion chains */
  parentOwnerId?: string;
  motion: MotionPath;
  /** Base pose of the animated root acting as Node #1 (Start) */
  basePose?: EvaluatedMotionPose;
  /** Local-space Three.js Group containing batched meshes & props of the assembly */
  visualPivot: THREE.Group;
  disposables: Array<{ dispose(): void }>;
}

interface MotionPhysicsEntry {
  ownerId: string;
  parentOwnerId?: string;
  parentIndex: number;
  motion: MotionPath;
  basePose?: EvaluatedMotionPose;
  invBaseMatrix: Float64Array;
  worldDelta: Float64Array;
  worldDeltaNext: Float64Array;
  localTriangles: PhysicsTriangle[];
  worldTriangles: PhysicsTriangle[];
  surfaceMotion: DynamicSurfaceMotion;
  localCenter: Vec3Tuple;
  localHalfExtents: Vec3Tuple;
  periodSec: number;
  trisDirty: boolean;
}

interface BoxPart {
  // Local half-extents of dynamic collider box
  hx: number;
  hy: number;
  hz: number;
  // Local offset relative to the animated pivot
  ox: number;
  oy: number;
  oz: number;
  material: SurfaceMaterialId;
  // 12 pre-allocated world-space triangles (6 quads * 2 tris) updated in-place!
  triangles: PhysicsTriangle[];
}

interface PhysicsObstacleEntry {
  kind:
    | 'rotating_windmill'
    | 'sliding_gate'
    | 'pendulum_blocker'
    | 'rotating_sweeper';
  speed: number;
  phaseOffset: number;
  amplitude: number;
  periodSec: number;
  rootYawRad: number;
  pivotBasePos: Vec3Tuple;
  rootMat: THREE.Matrix4;
  pivotMat: THREE.Matrix4;
  worldMat: THREE.Matrix4;
  motion: DynamicSurfaceMotion;
  parts: BoxPart[];
}

interface AnimatedObstacleVisualEntry {
  root: THREE.Group;
  movingPivot: THREE.Group;
  kind:
    | 'rotating_windmill'
    | 'sliding_gate'
    | 'pendulum_blocker'
    | 'rotating_sweeper';
  speed: number;
  phaseOffset: number;
  amplitude: number;
}

// 6 faces of an axis-aligned box in local coordinates (outward CCW)
const BOX_FACES: ReadonlyArray<
  readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ]
> = [
  // +Y top
  [
    [-1, 1, 1],
    [1, 1, 1],
    [1, 1, -1],
    [-1, 1, -1],
  ],
  // -Y bottom
  [
    [-1, -1, -1],
    [1, -1, -1],
    [1, -1, 1],
    [-1, -1, 1],
  ],
  // +Z front
  [
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ],
  // -Z back
  [
    [1, -1, -1],
    [-1, -1, -1],
    [-1, 1, -1],
    [1, 1, -1],
  ],
  // +X right
  [
    [1, -1, 1],
    [1, -1, -1],
    [1, 1, -1],
    [1, 1, 1],
  ],
  // -X left
  [
    [-1, -1, -1],
    [-1, -1, 1],
    [-1, 1, 1],
    [-1, 1, -1],
  ],
];

function createBoxPart(
  sx: number,
  sy: number,
  sz: number,
  ox: number,
  oy: number,
  oz: number,
  material: SurfaceMaterialId
): BoxPart {
  const triangles: PhysicsTriangle[] = [];
  for (let i = 0; i < 12; i++) {
    triangles.push({
      a: [0, 0, 0],
      b: [0, 0, 0],
      c: [0, 0, 0],
      normal: [0, 1, 0],
      material,
      smoothSeam: false,
    });
  }
  return {
    hx: sx * 0.5,
    hy: sy * 0.5,
    hz: sz * 0.5,
    ox,
    oy,
    oz,
    material,
    triangles,
  };
}

/**
 * Inverts a column-major 4x4 affine matrix (`m[3]=m[7]=m[11]=0, m[15]=1`) into `out`
 * with zero heap allocations. Returns false if degenerate (zero scale).
 */
export function invertAffineMatrix4(
  m: ArrayLike<number>,
  out: Float64Array
): boolean {
  const m0 = m[0],
    m1 = m[1],
    m2 = m[2];
  const m4 = m[4],
    m5 = m[5],
    m6 = m[6];
  const m8 = m[8],
    m9 = m[9],
    m10 = m[10];
  const m12 = m[12],
    m13 = m[13],
    m14 = m[14];

  const c00 = m5 * m10 - m6 * m9;
  const c10 = m8 * m6 - m4 * m10;
  const c20 = m4 * m9 - m8 * m5;
  const det = m0 * c00 + m1 * c10 + m2 * c20;
  if (Math.abs(det) < 1e-12) {
    return false;
  }
  const invDet = 1 / det;

  const o0 = c00 * invDet;
  const o1 = (m9 * m2 - m1 * m10) * invDet;
  const o2 = (m1 * m6 - m5 * m2) * invDet;

  const o4 = c10 * invDet;
  const o5 = (m0 * m10 - m8 * m2) * invDet;
  const o6 = (m4 * m2 - m0 * m6) * invDet;

  const o8 = c20 * invDet;
  const o9 = (m8 * m1 - m0 * m9) * invDet;
  const o10 = (m0 * m5 - m4 * m1) * invDet;

  out[0] = o0;
  out[1] = o1;
  out[2] = o2;
  out[3] = 0;
  out[4] = o4;
  out[5] = o5;
  out[6] = o6;
  out[7] = 0;
  out[8] = o8;
  out[9] = o9;
  out[10] = o10;
  out[11] = 0;
  out[12] = -(o0 * m12 + o4 * m13 + o8 * m14);
  out[13] = -(o1 * m12 + o5 * m13 + o9 * m14);
  out[14] = -(o2 * m12 + o6 * m13 + o10 * m14);
  out[15] = 1;
  return true;
}

/** Transforms a 3D point by a column-major 4x4 affine matrix, writing into `out`. */
export function transformPointByMatrix4(
  m: ArrayLike<number>,
  x: number,
  y: number,
  z: number,
  out: Vec3Tuple
): void {
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

/** Extracts horizontal yaw around +Y (`0` = -Z, +CCW) from a column-major 4x4 matrix. */
export function extractMatrixYawRad(m: ArrayLike<number>): number {
  const sx = m[8];
  const cz = m[10];
  if (sx * sx + cz * cz > 1e-8) {
    return Math.atan2(sx, cz);
  }
  return Math.atan2(-m[2], m[0]);
}

/**
 * Resolves a resting ball's live world position when anchored to a moving surface
 * (`ridingOwnerId` + `ridingLocalPos`), falling back cleanly to `state.position`.
 * Writes into `out` with zero heap allocations.
 */
export function resolveRidingWorldPosition(
  state: {
    position: Vec3Tuple;
    ridingOwnerId?: string | null;
    ridingLocalPos?: Vec3Tuple;
  },
  getMotion:
    | ((ownerId: string) => DynamicSurfaceMotion | null | undefined)
    | null
    | undefined,
  out: Vec3Tuple
): Vec3Tuple {
  if (state.ridingOwnerId && state.ridingLocalPos && getMotion) {
    const m = getMotion(state.ridingOwnerId);
    if (m?.worldMatrix) {
      transformPointByMatrix4(
        m.worldMatrix,
        state.ridingLocalPos[0],
        state.ridingLocalPos[1],
        state.ridingLocalPos[2],
        out
      );
      return out;
    }
  }
  out[0] = state.position[0];
  out[1] = state.position[1];
  out[2] = state.position[2];
  return out;
}

/** Computes rigid surface velocity `linearVel + angularVel x (point - pivot)` into `out`. */
export function computeDynamicSurfaceVelocity(
  motion: DynamicSurfaceMotion,
  px: number,
  py: number,
  pz: number,
  out: Vec3Tuple
): void {
  const rx = px - motion.pivot[0];
  const ry = py - motion.pivot[1];
  const rz = pz - motion.pivot[2];
  out[0] =
    motion.linearVel[0] +
    (motion.angularVel[1] * rz - motion.angularVel[2] * ry);
  out[1] =
    motion.linearVel[1] +
    (motion.angularVel[2] * rx - motion.angularVel[0] * rz);
  out[2] =
    motion.linearVel[2] +
    (motion.angularVel[0] * ry - motion.angularVel[1] * rx);
}

function makeIdentityMat64(): Float64Array {
  const arr = new Float64Array(16);
  arr[0] = 1;
  arr[5] = 1;
  arr[10] = 1;
  arr[15] = 1;
  return arr;
}

function mulMatrix4(
  out: Float64Array,
  a: Float64Array,
  b: Float64Array
): void {
  const a00 = a[0], a10 = a[1], a20 = a[2], a30 = a[3];
  const a01 = a[4], a11 = a[5], a21 = a[6], a31 = a[7];
  const a02 = a[8], a12 = a[9], a22 = a[10], a32 = a[11];
  const a03 = a[12], a13 = a[13], a23 = a[14], a33 = a[15];

  for (let col = 0; col < 4; col++) {
    const off = col * 4;
    const b0 = b[off], b1 = b[off + 1], b2 = b[off + 2], b3 = b[off + 3];
    out[off] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[off + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[off + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[off + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
}

function writeAngularVelocityFromMatrices(
  out: Vec3Tuple,
  mCurr: Float64Array,
  mNext: Float64Array,
  dt: number
): void {
  const invLen = (x: number, y: number, z: number): number => {
    const l = Math.sqrt(x * x + y * y + z * z);
    return l > 1e-8 ? 1 / l : 0;
  };
  const s0x = invLen(mCurr[0], mCurr[1], mCurr[2]);
  const s0y = invLen(mCurr[4], mCurr[5], mCurr[6]);
  const s0z = invLen(mCurr[8], mCurr[9], mCurr[10]);
  const s1x = invLen(mNext[0], mNext[1], mNext[2]);
  const s1y = invLen(mNext[4], mNext[5], mNext[6]);
  const s1z = invLen(mNext[8], mNext[9], mNext[10]);

  const r00 = mCurr[0] * s0x, r10 = mCurr[1] * s0x, r20 = mCurr[2] * s0x;
  const r01 = mCurr[4] * s0y, r11 = mCurr[5] * s0y, r21 = mCurr[6] * s0y;
  const r02 = mCurr[8] * s0z, r12 = mCurr[9] * s0z, r22 = mCurr[10] * s0z;

  const n00 = mNext[0] * s1x, n10 = mNext[1] * s1x, n20 = mNext[2] * s1x;
  const n01 = mNext[4] * s1y, n11 = mNext[5] * s1y, n21 = mNext[6] * s1y;
  const n02 = mNext[8] * s1z, n12 = mNext[9] * s1z, n22 = mNext[10] * s1z;

  // dR = R_next * R_curr^T => skew part gives exact compound world angular velocity
  const dR01 = n00 * r10 + n01 * r11 + n02 * r12;
  const dR02 = n00 * r20 + n01 * r21 + n02 * r22;
  const dR10 = n10 * r00 + n11 * r01 + n12 * r02;
  const dR12 = n10 * r20 + n11 * r21 + n12 * r22;
  const dR20 = n20 * r00 + n21 * r01 + n22 * r02;
  const dR21 = n20 * r10 + n21 * r11 + n22 * r12;

  const inv2Dt = 1 / (2 * dt);
  const wx = (dR21 - dR12) * inv2Dt;
  const wy = (dR02 - dR20) * inv2Dt;
  const wz = (dR10 - dR01) * inv2Dt;
  if (wx * wx + wy * wy + wz * wz <= 40 * 40) {
    out[0] = wx;
    out[1] = wy;
    out[2] = wz;
  } else {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
  }
}

function sortMotionSpecsTopologically(
  specs: readonly AnimatedMotionAssemblySpec[]
): AnimatedMotionAssemblySpec[] {
  if (specs.length <= 1) return [...specs];
  const byId = new Map<string, AnimatedMotionAssemblySpec>();
  for (const s of specs) byId.set(s.ownerId, s);
  const ordered: AnimatedMotionAssemblySpec[] = [];
  const state = new Map<string, 1 | 2>(); // 1 = visiting, 2 = done
  const visit = (s: AnimatedMotionAssemblySpec): void => {
    const st = state.get(s.ownerId);
    if (st === 2 || st === 1) return;
    state.set(s.ownerId, 1);
    if (s.parentOwnerId) {
      const p = byId.get(s.parentOwnerId);
      if (p) visit(p);
    }
    state.set(s.ownerId, 2);
    ordered.push(s);
  };
  for (const s of specs) visit(s);
  return ordered;
}

/**
 * Pure headless deterministic collider evaluator for animated obstacles
 * (`rotating_windmill`, `sliding_gate`, `pendulum_blocker`).
 * Creates ZERO Three.js meshes/materials and allocates ZERO objects per `update()`,
 * so both the rendered scene AND independent Simultaneous-mode per-putt simulations
 * can evaluate exact world-space collider triangles at any timestamp `elapsedSec`.
 */
export class MovingObstaclePhysics {
  readonly dynamicTriangles: PhysicsTriangle[] = [];
  private readonly entries: PhysicsObstacleEntry[] = [];
  private readonly motionEntries: MotionPhysicsEntry[] = [];
  private previewOverrides: ReadonlyMap<string, EvaluatedMotionPose> | null =
    null;

  private readonly scratchCorners: THREE.Vector3[] = Array.from(
    { length: 4 },
    () => new THREE.Vector3()
  );
  private readonly scratchAB = new THREE.Vector3();
  private readonly scratchAC = new THREE.Vector3();
  private readonly scratchN = new THREE.Vector3();
  private readonly scratchPivot = new THREE.Vector3();
  private readonly scratchPose: EvaluatedMotionPose = {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
  private readonly scratchPoseNext: EvaluatedMotionPose = {
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
  private readonly scratchMatElems = new Float64Array(16);
  private readonly scratchLocalMatElems = new Float64Array(16);
  private readonly scratchLocalNextMatElems = new Float64Array(16);
  private readonly scratchNextMatElems = new Float64Array(16);
  private readonly scratchLocalDeltaElems = new Float64Array(16);

  constructor(
    obstacles: readonly ObstacleInstance[],
    motionAssemblies: readonly AnimatedMotionAssemblySpec[] = []
  ) {
    for (const obs of obstacles) {
      if (
        obs.kind !== 'rotating_windmill' &&
        obs.kind !== 'sliding_gate' &&
        obs.kind !== 'pendulum_blocker' &&
        obs.kind !== 'rotating_sweeper'
      ) {
        continue;
      }

      const gateSpec =
        obs.kind === 'sliding_gate' ? resolveSlidingGateSpec(obs) : null;
      const rootYawDeg = gateSpec ? gateSpec.yawDeg : obs.yawDeg;
      const rootYawRad = (rootYawDeg * Math.PI) / 180;
      const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = eulerYXZMatrix3(
        rootYawDeg,
        obs.pitchDeg ?? 0,
        obs.rollDeg ?? 0
      );
      const pv = !gateSpec ? obs.pivot : undefined;
      const rootPos: Vec3Tuple = gateSpec
        ? [gateSpec.center[0], gateSpec.center[1], gateSpec.center[2]]
        : pv
          ? [
              obs.position[0] - (r00 * pv[0] + r01 * pv[1] + r02 * pv[2]),
              obs.position[1] - (r10 * pv[0] + r11 * pv[1] + r12 * pv[2]),
              obs.position[2] - (r20 * pv[0] + r21 * pv[1] + r22 * pv[2]),
            ]
          : [obs.position[0], obs.position[1], obs.position[2]];
      const rootMat = new THREE.Matrix4().set(
        r00,
        r01,
        r02,
        rootPos[0],
        r10,
        r11,
        r12,
        rootPos[1],
        r20,
        r21,
        r22,
        rootPos[2],
        0,
        0,
        0,
        1
      );

      const speed = obs.speed ?? (obs.kind === 'rotating_windmill' ? 1.15 : 1.6);
      const phaseOffset = obs.phaseOffset ?? 0;
      const amplitude = gateSpec
        ? gateSpec.amplitude
        : (obs.amplitude ?? (obs.kind === 'sliding_gate' ? 0.52 : 0.72));
      const matId: SurfaceMaterialId = obs.material ?? 'wood_bumper';

      const parts: BoxPart[] = [];
      let pivotBasePos: Vec3Tuple = [0, 0, 0];

      if (obs.kind === 'rotating_windmill') {
        const sideD = 0.36;
        pivotBasePos = [0, 0.86, sideD * 0.5 + 0.1];
        const armLen = 0.74;
        const bladeW = 0.16;
        const bladeD = 0.065;
        const fullBladeSpan = (0.095 + armLen) * 2;
        parts.push(
          createBoxPart(fullBladeSpan, bladeW, bladeD, 0, 0, 0, matId),
          createBoxPart(bladeW, fullBladeSpan, bladeD, 0, 0, 0, matId)
        );
      } else if (obs.kind === 'sliding_gate' && gateSpec) {
        parts.push(
          createBoxPart(
            gateSpec.bladeWidth,
            gateSpec.bladeHeight,
            gateSpec.bladeDepth,
            0,
            gateSpec.bladeHeight * 0.5,
            0,
            matId
          )
        );
      } else if (obs.kind === 'pendulum_blocker') {
        const pivotH = 1.15;
        pivotBasePos = [0, pivotH, 0];
        const [bx, by, bz] = obs.size ?? [0.42, 0.18, 0.16];
        const bobY = -(pivotH - by * 0.5 - 0.02);
        parts.push(createBoxPart(bx, by, bz, 0, bobY, 0, matId));
      } else if (obs.kind === 'rotating_sweeper') {
        // Low horizontal rotating crossbar sweeping flush across the green
        const span = Math.max(0.5, (obs.radius ?? 0.85) * 2);
        const armH = obs.size?.[1] ?? 0.14;
        const armD = obs.size?.[2] ?? 0.12;
        pivotBasePos = [0, armH * 0.5 + 0.015, 0];
        parts.push(createBoxPart(span, armH, armD, 0, 0, 0, matId));
      }

      const motion: DynamicSurfaceMotion = {
        ownerId: obs.id || `obs-${this.entries.length}`,
        linearVel: [0, 0, 0],
        pivot: [0, 0, 0],
        angularVel: [0, 0, 0],
        worldMatrix: makeIdentityMat64(),
        invWorldMatrix: makeIdentityMat64(),
        yawRad: 0,
        worldAabb: new Float64Array(6),
      };

      const movingPieceNonWalkable = obs.walkable !== true;
      for (const part of parts) {
        for (const tri of part.triangles) {
          tri.motion = motion;
          if (movingPieceNonWalkable) {
            tri.nonWalkable = true;
          }
          this.dynamicTriangles.push(tri);
        }
      }

      const absSpd = Math.abs(speed);
      const periodSec =
        absSpd > 1e-4
          ? obs.kind === 'rotating_windmill'
            ? (Math.PI * 0.5) / absSpd
            : obs.kind === 'rotating_sweeper'
              ? Math.PI / absSpd
              : (Math.PI * 2) / absSpd
          : 0;

      this.entries.push({
        kind: obs.kind,
        speed,
        phaseOffset,
        amplitude,
        periodSec,
        rootYawRad,
        pivotBasePos,
        rootMat,
        pivotMat: new THREE.Matrix4(),
        worldMat: new THREE.Matrix4(),
        motion,
        parts,
      });
    }

    const sortedSpecs = sortMotionSpecsTopologically(motionAssemblies);
    const ownerToIndex = new Map<string, number>();
    const tempBaseMat = makeIdentityMat64();
    for (const spec of sortedSpecs) {
      computeSmoothVertexNormals(spec.localTriangles);
      const surfaceMotion: DynamicSurfaceMotion = {
        ownerId: spec.ownerId,
        pivot: [0, 0, 0],
        linearVel: [0, 0, 0],
        angularVel: [0, 0, 0],
        worldMatrix: makeIdentityMat64(),
        invWorldMatrix: makeIdentityMat64(),
        yawRad: 0,
        worldAabb: new Float64Array(6),
      };
      let lMinX = Infinity,
        lMinY = Infinity,
        lMinZ = Infinity;
      let lMaxX = -Infinity,
        lMaxY = -Infinity,
        lMaxZ = -Infinity;
      const worldTriangles: PhysicsTriangle[] = [];
      for (const lt of spec.localTriangles) {
        if (lt.a[0] < lMinX) lMinX = lt.a[0];
        if (lt.b[0] < lMinX) lMinX = lt.b[0];
        if (lt.c[0] < lMinX) lMinX = lt.c[0];
        if (lt.a[1] < lMinY) lMinY = lt.a[1];
        if (lt.b[1] < lMinY) lMinY = lt.b[1];
        if (lt.c[1] < lMinY) lMinY = lt.c[1];
        if (lt.a[2] < lMinZ) lMinZ = lt.a[2];
        if (lt.b[2] < lMinZ) lMinZ = lt.b[2];
        if (lt.c[2] < lMinZ) lMinZ = lt.c[2];
        if (lt.a[0] > lMaxX) lMaxX = lt.a[0];
        if (lt.b[0] > lMaxX) lMaxX = lt.b[0];
        if (lt.c[0] > lMaxX) lMaxX = lt.c[0];
        if (lt.a[1] > lMaxY) lMaxY = lt.a[1];
        if (lt.b[1] > lMaxY) lMaxY = lt.b[1];
        if (lt.c[1] > lMaxY) lMaxY = lt.c[1];
        if (lt.a[2] > lMaxZ) lMaxZ = lt.a[2];
        if (lt.b[2] > lMaxZ) lMaxZ = lt.b[2];
        if (lt.c[2] > lMaxZ) lMaxZ = lt.c[2];

        const wt: PhysicsTriangle = {
          a: [lt.a[0], lt.a[1], lt.a[2]],
          b: [lt.b[0], lt.b[1], lt.b[2]],
          c: [lt.c[0], lt.c[1], lt.c[2]],
          normal: [lt.normal[0], lt.normal[1], lt.normal[2]],
          ...(lt.smoothNormals
            ? {
                smoothNormals: [
                  [lt.smoothNormals[0][0], lt.smoothNormals[0][1], lt.smoothNormals[0][2]],
                  [lt.smoothNormals[1][0], lt.smoothNormals[1][1], lt.smoothNormals[1][2]],
                  [lt.smoothNormals[2][0], lt.smoothNormals[2][1], lt.smoothNormals[2][2]],
                ] as [Vec3Tuple, Vec3Tuple, Vec3Tuple],
              }
            : {}),
          material: lt.material,
          ...(lt.smoothSeam ? { smoothSeam: true } : {}),
          ...(lt.nonWalkable ? { nonWalkable: true } : {}),
          ...(lt.walkableBase ? { walkableBase: true } : {}),
          ...(lt.offCourse ? { offCourse: true } : {}),
          ...(lt.customColor ? { customColor: lt.customColor } : {}),
          ...(lt.customRestitution !== undefined
            ? { customRestitution: lt.customRestitution }
            : {}),
          ...(lt.customFriction !== undefined
            ? { customFriction: lt.customFriction }
            : {}),
          motion: surfaceMotion,
        };
        worldTriangles.push(wt);
        this.dynamicTriangles.push(wt);
      }
      const hasLocalTris = spec.localTriangles.length > 0;
      const localCenter: Vec3Tuple = hasLocalTris
        ? [(lMinX + lMaxX) * 0.5, (lMinY + lMaxY) * 0.5, (lMinZ + lMaxZ) * 0.5]
        : [0, 0, 0];
      const localHalfExtents: Vec3Tuple = hasLocalTris
        ? [
            (lMaxX - lMinX) * 0.5,
            (lMaxY - lMinY) * 0.5,
            (lMaxZ - lMinZ) * 0.5,
          ]
        : [0, 0, 0];
      let motionPeriodSec = 0;
      if (spec.motion.enabled !== false && spec.motion.keyframes?.length) {
        let cycle = 0;
        for (const kf of spec.motion.keyframes) {
          cycle += Math.max(0, kf.durationSec ?? 0) + Math.max(0, kf.delaySec ?? 0);
        }
        if (spec.motion.alternate) cycle *= 2;
        if (Number.isFinite(cycle) && cycle > 0.1) {
          motionPeriodSec = cycle;
        }
      }
      const invBaseMatrix = makeIdentityMat64();
      if (spec.basePose) {
        writePoseMatrix(spec.basePose, tempBaseMat);
        invertAffineMatrix4(tempBaseMat, invBaseMatrix);
      } else {
        const defaultPose: EvaluatedMotionPose = {
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        };
        writePoseMatrix(defaultPose, tempBaseMat);
        invertAffineMatrix4(tempBaseMat, invBaseMatrix);
      }
      const parentIndex =
        spec.parentOwnerId !== undefined
          ? (ownerToIndex.get(spec.parentOwnerId) ?? -1)
          : -1;
      ownerToIndex.set(spec.ownerId, this.motionEntries.length);
      this.motionEntries.push({
        ownerId: spec.ownerId,
        ...(spec.parentOwnerId ? { parentOwnerId: spec.parentOwnerId } : {}),
        parentIndex,
        motion: spec.motion,
        basePose: spec.basePose,
        invBaseMatrix,
        worldDelta: makeIdentityMat64(),
        worldDeltaNext: makeIdentityMat64(),
        localTriangles: spec.localTriangles,
        worldTriangles,
        surfaceMotion,
        localCenter,
        localHalfExtents,
        periodSec: motionPeriodSec,
        trisDirty: true,
      });
    }

    this.update(0);
  }

  setPreviewOverrides(
    overrides: ReadonlyMap<string, EvaluatedMotionPose> | null
  ): void {
    this.previewOverrides = overrides;
  }

  hasObstacles(): boolean {
    return this.entries.length > 0 || this.motionEntries.length > 0;
  }

  /**
   * Returns the live `DynamicSurfaceMotion` (including current `worldMatrix` &
   * `invWorldMatrix`) for a moving obstacle or `MotionPath` assembly by `ownerId`.
   */
  getDynamicSurfaceMotion(ownerId: string): DynamicSurfaceMotion | null {
    for (let i = 0; i < this.motionEntries.length; i++) {
      if (this.motionEntries[i].ownerId === ownerId) {
        return this.motionEntries[i].surfaceMotion;
      }
    }
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].motion.ownerId === ownerId) {
        return this.entries[i].motion;
      }
    }
    return null;
  }

  /**
   * Returns the cycle period (seconds) of a specific moving obstacle or
   * keyframe-animated assembly, or `0` if not found / non-periodic.
   */
  getOwnerPeriodSec(ownerId: string): number {
    for (let i = 0; i < this.motionEntries.length; i++) {
      if (this.motionEntries[i].ownerId === ownerId) {
        return this.motionEntries[i].periodSec;
      }
    }
    for (let i = 0; i < this.entries.length; i++) {
      if (this.entries[i].motion.ownerId === ownerId) {
        return this.entries[i].periodSec;
      }
    }
    return 0;
  }

  /**
   * Appends any dynamic obstacle/assembly `ownerId` whose current world AABB
   * lies within `pad` meters of `pos`. Zero allocations per call.
   */
  collectOwnersNearPoint(
    pos: Vec3Tuple,
    pad: number,
    outSet: Set<string>
  ): void {
    const px = pos[0];
    const py = pos[1];
    const pz = pos[2];
    for (let i = 0; i < this.entries.length; i++) {
      const box = this.entries[i].motion.worldAabb;
      if (
        box &&
        px >= box[0] - pad &&
        px <= box[3] + pad &&
        py >= box[1] - pad &&
        py <= box[4] + pad &&
        pz >= box[2] - pad &&
        pz <= box[5] + pad
      ) {
        const oid = this.entries[i].motion.ownerId;
        if (oid) outSet.add(oid);
      }
    }
    for (let i = 0; i < this.motionEntries.length; i++) {
      const box = this.motionEntries[i].surfaceMotion.worldAabb;
      if (
        box &&
        px >= box[0] - pad &&
        px <= box[3] + pad &&
        py >= box[1] - pad &&
        py <= box[4] + pad &&
        pz >= box[2] - pad &&
        pz <= box[5] + pad
      ) {
        outSet.add(this.motionEntries[i].ownerId);
      }
    }
  }

  update(
    elapsedSec: number,
    cullPos?: Vec3Tuple | null,
    cullRadius = 0,
    forceOwnerId?: string | null
  ): void {
    if (this.entries.length === 0 && this.motionEntries.length === 0) return;

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx];
      const phase = elapsedSec * entry.speed + entry.phaseOffset;

      this.scratchPivot
        .set(
          entry.pivotBasePos[0],
          entry.pivotBasePos[1],
          entry.pivotBasePos[2]
        )
        .applyMatrix4(entry.rootMat);
      entry.motion.pivot[0] = this.scratchPivot.x;
      entry.motion.pivot[1] = this.scratchPivot.y;
      entry.motion.pivot[2] = this.scratchPivot.z;
      entry.motion.linearVel[0] = 0;
      entry.motion.linearVel[1] = 0;
      entry.motion.linearVel[2] = 0;
      entry.motion.angularVel[0] = 0;
      entry.motion.angularVel[1] = 0;
      entry.motion.angularVel[2] = 0;

      const rootEl = entry.rootMat.elements;
      if (entry.kind === 'rotating_windmill') {
        const cp = detCos(phase);
        const sp = detSin(phase);
        entry.pivotMat.set(
          cp,
          -sp,
          0,
          entry.pivotBasePos[0],
          sp,
          cp,
          0,
          entry.pivotBasePos[1],
          0,
          0,
          1,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        // Local +Z axis in world space = column 2 of rootMat
        entry.motion.angularVel[0] = rootEl[8] * entry.speed;
        entry.motion.angularVel[1] = rootEl[9] * entry.speed;
        entry.motion.angularVel[2] = rootEl[10] * entry.speed;
      } else if (entry.kind === 'sliding_gate') {
        entry.pivotMat.makeTranslation(detSin(phase) * entry.amplitude, 0, 0);
        const vLocal = detCos(phase) * entry.amplitude * entry.speed;
        // Local +X axis in world space = column 0 of rootMat
        entry.motion.linearVel[0] = rootEl[0] * vLocal;
        entry.motion.linearVel[1] = rootEl[1] * vLocal;
        entry.motion.linearVel[2] = rootEl[2] * vLocal;
      } else if (entry.kind === 'pendulum_blocker') {
        const swingAngle = detSin(phase) * entry.amplitude;
        const cs = detCos(swingAngle);
        const ss = detSin(swingAngle);
        entry.pivotMat.set(
          cs,
          -ss,
          0,
          entry.pivotBasePos[0],
          ss,
          cs,
          0,
          entry.pivotBasePos[1],
          0,
          0,
          1,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        const omega = detCos(phase) * entry.amplitude * entry.speed;
        entry.motion.angularVel[0] = rootEl[8] * omega;
        entry.motion.angularVel[1] = rootEl[9] * omega;
        entry.motion.angularVel[2] = rootEl[10] * omega;
      } else if (entry.kind === 'rotating_sweeper') {
        const cp = detCos(phase);
        const sp = detSin(phase);
        entry.pivotMat.set(
          cp,
          0,
          sp,
          entry.pivotBasePos[0],
          0,
          1,
          0,
          entry.pivotBasePos[1],
          -sp,
          0,
          cp,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        // Local +Y axis in world space = column 1 of rootMat
        entry.motion.angularVel[0] = rootEl[4] * entry.speed;
        entry.motion.angularVel[1] = rootEl[5] * entry.speed;
        entry.motion.angularVel[2] = rootEl[6] * entry.speed;
      }

      entry.worldMat.multiplyMatrices(entry.rootMat, entry.pivotMat);
      if (entry.motion.worldMatrix && entry.motion.invWorldMatrix) {
        const elems = entry.worldMat.elements;
        for (let k = 0; k < 16; k++) {
          entry.motion.worldMatrix[k] = elems[k];
        }
        invertAffineMatrix4(entry.motion.worldMatrix, entry.motion.invWorldMatrix);
        entry.motion.yawRad = extractMatrixYawRad(entry.motion.worldMatrix);
      }

      let eMinX = Infinity, eMinY = Infinity, eMinZ = Infinity;
      let eMaxX = -Infinity, eMaxY = -Infinity, eMaxZ = -Infinity;
      for (let pIdx = 0; pIdx < entry.parts.length; pIdx++) {
        const part = entry.parts[pIdx];
        let triCursor = 0;

        for (let f = 0; f < BOX_FACES.length; f++) {
          const face = BOX_FACES[f];
          for (let c = 0; c < 4; c++) {
            const corner = this.scratchCorners[c]
              .set(
                part.ox + face[c][0] * part.hx,
                part.oy + face[c][1] * part.hy,
                part.oz + face[c][2] * part.hz
              )
              .applyMatrix4(entry.worldMat);
            if (corner.x < eMinX) eMinX = corner.x;
            if (corner.y < eMinY) eMinY = corner.y;
            if (corner.z < eMinZ) eMinZ = corner.z;
            if (corner.x > eMaxX) eMaxX = corner.x;
            if (corner.y > eMaxY) eMaxY = corner.y;
            if (corner.z > eMaxZ) eMaxZ = corner.z;
          }

          const c0 = this.scratchCorners[0];
          const c1 = this.scratchCorners[1];
          const c2 = this.scratchCorners[2];
          const c3 = this.scratchCorners[3];

          this.scratchAB.subVectors(c1, c0);
          this.scratchAC.subVectors(c2, c0);
          this.scratchN.crossVectors(this.scratchAB, this.scratchAC).normalize();

          const t1 = part.triangles[triCursor++];
          writeVec(t1.a, c0);
          writeVec(t1.b, c1);
          writeVec(t1.c, c2);
          writeVec(t1.normal, this.scratchN);

          const t2 = part.triangles[triCursor++];
          writeVec(t2.a, c0);
          writeVec(t2.b, c2);
          writeVec(t2.c, c3);
          writeVec(t2.normal, this.scratchN);
        }
      }
      if (entry.motion.worldAabb) {
        entry.motion.worldAabb[0] = eMinX;
        entry.motion.worldAabb[1] = eMinY;
        entry.motion.worldAabb[2] = eMinZ;
        entry.motion.worldAabb[3] = eMaxX;
        entry.motion.worldAabb[4] = eMaxY;
        entry.motion.worldAabb[5] = eMaxZ;
      }
    }

    // Update keyframe motion-path assemblies in topological order (parents before children; zero allocations!)
    const m = this.scratchMatElems;
    const mNext = this.scratchNextMatElems;
    const mLocal = this.scratchLocalMatElems;
    const mLocalNext = this.scratchLocalNextMatElems;
    const dLocal = this.scratchLocalDeltaElems;
    const VEL_DT = 0.002;
    for (let i = 0; i < this.motionEntries.length; i++) {
      const me = this.motionEntries[i];
      const override = this.previewOverrides?.get(me.ownerId);
      if (override) {
        this.scratchPose.position[0] = override.position[0];
        this.scratchPose.position[1] = override.position[1];
        this.scratchPose.position[2] = override.position[2];
        this.scratchPose.rotation[0] = override.rotation[0];
        this.scratchPose.rotation[1] = override.rotation[1];
        this.scratchPose.rotation[2] = override.rotation[2];
        this.scratchPose.scale[0] = override.scale[0];
        this.scratchPose.scale[1] = override.scale[1];
        this.scratchPose.scale[2] = override.scale[2];
        writePoseMatrix(this.scratchPose, mLocal);
        mLocalNext.set(mLocal);
      } else {
        evaluateMotionPoseAt(
          me.motion,
          elapsedSec,
          this.scratchPose,
          me.basePose
        );
        evaluateMotionPoseAt(
          me.motion,
          elapsedSec + VEL_DT,
          this.scratchPoseNext,
          me.basePose
        );
        writePoseMatrix(this.scratchPose, mLocal);
        writePoseMatrix(this.scratchPoseNext, mLocalNext);
      }

      const parentEntry =
        me.parentIndex >= 0 ? this.motionEntries[me.parentIndex] : null;
      if (parentEntry) {
        mulMatrix4(dLocal, mLocal, me.invBaseMatrix);
        mulMatrix4(me.worldDelta, parentEntry.worldDelta, dLocal);
        mulMatrix4(m, parentEntry.worldDelta, mLocal);

        mulMatrix4(dLocal, mLocalNext, me.invBaseMatrix);
        mulMatrix4(me.worldDeltaNext, parentEntry.worldDeltaNext, dLocal);
        mulMatrix4(mNext, parentEntry.worldDeltaNext, mLocalNext);
      } else {
        mulMatrix4(me.worldDelta, mLocal, me.invBaseMatrix);
        m.set(mLocal);

        mulMatrix4(me.worldDeltaNext, mLocalNext, me.invBaseMatrix);
        mNext.set(mLocalNext);
      }

      me.surfaceMotion.pivot[0] = m[12];
      me.surfaceMotion.pivot[1] = m[13];
      me.surfaceMotion.pivot[2] = m[14];

      if (override && !parentEntry) {
        me.surfaceMotion.linearVel[0] = 0;
        me.surfaceMotion.linearVel[1] = 0;
        me.surfaceMotion.linearVel[2] = 0;
        me.surfaceMotion.angularVel[0] = 0;
        me.surfaceMotion.angularVel[1] = 0;
        me.surfaceMotion.angularVel[2] = 0;
      } else {
        const vx = (mNext[12] - m[12]) / VEL_DT;
        const vy = (mNext[13] - m[13]) / VEL_DT;
        const vz = (mNext[14] - m[14]) / VEL_DT;
        if (vx * vx + vy * vy + vz * vz <= 35 * 35) {
          me.surfaceMotion.linearVel[0] = vx;
          me.surfaceMotion.linearVel[1] = vy;
          me.surfaceMotion.linearVel[2] = vz;
        } else {
          me.surfaceMotion.linearVel[0] = 0;
          me.surfaceMotion.linearVel[1] = 0;
          me.surfaceMotion.linearVel[2] = 0;
        }
        writeAngularVelocityFromMatrices(
          me.surfaceMotion.angularVel,
          m,
          mNext,
          VEL_DT
        );
      }

      if (me.surfaceMotion.worldMatrix && me.surfaceMotion.invWorldMatrix) {
        me.surfaceMotion.worldMatrix.set(m);
        invertAffineMatrix4(
          me.surfaceMotion.worldMatrix,
          me.surfaceMotion.invWorldMatrix
        );
        me.surfaceMotion.yawRad = extractMatrixYawRad(
          me.surfaceMotion.worldMatrix
        );
      }

      // Compute exact enclosing world AABB from local bounding box in O(1) (Arvo's method)
      const lc = me.localCenter;
      const lh = me.localHalfExtents;
      const wcx = m[0] * lc[0] + m[4] * lc[1] + m[8] * lc[2] + m[12];
      const wcy = m[1] * lc[0] + m[5] * lc[1] + m[9] * lc[2] + m[13];
      const wcz = m[2] * lc[0] + m[6] * lc[1] + m[10] * lc[2] + m[14];
      const whx =
        Math.abs(m[0]) * lh[0] + Math.abs(m[4]) * lh[1] + Math.abs(m[8]) * lh[2];
      const why =
        Math.abs(m[1]) * lh[0] + Math.abs(m[5]) * lh[1] + Math.abs(m[9]) * lh[2];
      const whz =
        Math.abs(m[2]) * lh[0] + Math.abs(m[6]) * lh[1] + Math.abs(m[10]) * lh[2];
      if (me.surfaceMotion.worldAabb) {
        me.surfaceMotion.worldAabb[0] = wcx - whx;
        me.surfaceMotion.worldAabb[1] = wcy - why;
        me.surfaceMotion.worldAabb[2] = wcz - whz;
        me.surfaceMotion.worldAabb[3] = wcx + whx;
        me.surfaceMotion.worldAabb[4] = wcy + why;
        me.surfaceMotion.worldAabb[5] = wcz + whz;
      }

      // When headless single-ball simulation provides a proximity sphere, skip transforming
      // hundreds of triangles for far-away assemblies (their worldAabb is already up-to-date!)
      if (cullPos && me.ownerId !== forceOwnerId) {
        if (
          cullPos[0] < wcx - whx - cullRadius ||
          cullPos[0] > wcx + whx + cullRadius ||
          cullPos[1] < wcy - why - cullRadius ||
          cullPos[1] > wcy + why + cullRadius ||
          cullPos[2] < wcz - whz - cullRadius ||
          cullPos[2] > wcz + whz + cullRadius
        ) {
          me.trisDirty = true;
          continue;
        }
      }
      me.trisDirty = false;

      const localTris = me.localTriangles;
      const worldTris = me.worldTriangles;
      let aMinX = Infinity, aMinY = Infinity, aMinZ = Infinity;
      let aMaxX = -Infinity, aMaxY = -Infinity, aMaxZ = -Infinity;
      for (let tIdx = 0; tIdx < localTris.length; tIdx++) {
        const lt = localTris[tIdx];
        const wt = worldTris[tIdx];
        const ax = lt.a[0], ay = lt.a[1], az = lt.a[2];
        const bx = lt.b[0], by = lt.b[1], bz = lt.b[2];
        const cx = lt.c[0], cy = lt.c[1], cz = lt.c[2];

        const wax = m[0] * ax + m[4] * ay + m[8] * az + m[12];
        const way = m[1] * ax + m[5] * ay + m[9] * az + m[13];
        const waz = m[2] * ax + m[6] * ay + m[10] * az + m[14];

        const wbx = m[0] * bx + m[4] * by + m[8] * bz + m[12];
        const wby = m[1] * bx + m[5] * by + m[9] * bz + m[13];
        const wbz = m[2] * bx + m[6] * by + m[10] * bz + m[14];

        const wcx = m[0] * cx + m[4] * cy + m[8] * cz + m[12];
        const wcy = m[1] * cx + m[5] * cy + m[9] * cz + m[13];
        const wcz = m[2] * cx + m[6] * cy + m[10] * cz + m[14];

        wt.a[0] = wax; wt.a[1] = way; wt.a[2] = waz;
        wt.b[0] = wbx; wt.b[1] = wby; wt.b[2] = wbz;
        wt.c[0] = wcx; wt.c[1] = wcy; wt.c[2] = wcz;

        if (wax < aMinX) aMinX = wax;
        if (wbx < aMinX) aMinX = wbx;
        if (wcx < aMinX) aMinX = wcx;
        if (way < aMinY) aMinY = way;
        if (wby < aMinY) aMinY = wby;
        if (wcy < aMinY) aMinY = wcy;
        if (waz < aMinZ) aMinZ = waz;
        if (wbz < aMinZ) aMinZ = wbz;
        if (wcz < aMinZ) aMinZ = wcz;
        if (wax > aMaxX) aMaxX = wax;
        if (wbx > aMaxX) aMaxX = wbx;
        if (wcx > aMaxX) aMaxX = wcx;
        if (way > aMaxY) aMaxY = way;
        if (wby > aMaxY) aMaxY = wby;
        if (wcy > aMaxY) aMaxY = wcy;
        if (waz > aMaxZ) aMaxZ = waz;
        if (wbz > aMaxZ) aMaxZ = wbz;
        if (wcz > aMaxZ) aMaxZ = wcz;

        const abx = wbx - wax, aby = wby - way, abz = wbz - waz;
        const acx = wcx - wax, acy = wcy - way, acz = wcz - waz;
        const nx = aby * acz - abz * acy;
        const ny = abz * acx - abx * acz;
        const nz = abx * acy - aby * acx;
        const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
        if (nLen > 1e-8) {
          wt.normal[0] = nx / nLen;
          wt.normal[1] = ny / nLen;
          wt.normal[2] = nz / nLen;
        }
        if (lt.smoothNormals && wt.smoothNormals) {
          const im = me.surfaceMotion.invWorldMatrix;
          for (let sIdx = 0; sIdx < 3; sIdx++) {
            const ln = lt.smoothNormals[sIdx];
            const wn = wt.smoothNormals[sIdx];
            let wnx: number;
            let wny: number;
            let wnz: number;
            if (im) {
              // Inverse-transpose normal transform (handles non-uniform scale & rotation)
              wnx = im[0] * ln[0] + im[1] * ln[1] + im[2] * ln[2];
              wny = im[4] * ln[0] + im[5] * ln[1] + im[6] * ln[2];
              wnz = im[8] * ln[0] + im[9] * ln[1] + im[10] * ln[2];
            } else {
              wnx = m[0] * ln[0] + m[4] * ln[1] + m[8] * ln[2];
              wny = m[1] * ln[0] + m[5] * ln[1] + m[9] * ln[2];
              wnz = m[2] * ln[0] + m[6] * ln[1] + m[10] * ln[2];
            }
            const snLen = Math.sqrt(wnx * wnx + wny * wny + wnz * wnz);
            if (snLen > 1e-8) {
              wn[0] = wnx / snLen;
              wn[1] = wny / snLen;
              wn[2] = wnz / snLen;
            }
          }
        }
      }
      if (me.surfaceMotion.worldAabb) {
        me.surfaceMotion.worldAabb[0] = aMinX;
        me.surfaceMotion.worldAabb[1] = aMinY;
        me.surfaceMotion.worldAabb[2] = aMinZ;
        me.surfaceMotion.worldAabb[3] = aMaxX;
        me.surfaceMotion.worldAabb[4] = aMaxY;
        me.surfaceMotion.worldAabb[5] = aMaxZ;
      }
    }
  }
}

/**
 * Deterministic animated course obstacles (`rotating_windmill`, `sliding_gate`,
 * `pendulum_blocker`) driven purely by `elapsedSec = (roomNowMs - matchStartTimeMs) * 0.001`.
 *
 * Updates both Three.js visuals and pre-allocated world-space `PhysicsTriangle[]`
 * buffers (via `MovingObstaclePhysics`) with ZERO per-frame heap allocations!
 */
export class MovingObstacleController {
  readonly group = new THREE.Group();
  readonly physics: MovingObstaclePhysics;
  readonly dynamicTriangles: PhysicsTriangle[];
  private readonly obstacles: readonly ObstacleInstance[];
  private readonly motionAssemblies: readonly AnimatedMotionAssemblySpec[];
  private readonly motionVisuals: AnimatedMotionAssemblyVisual[] = [];
  private readonly entries: AnimatedObstacleVisualEntry[] = [];
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(
    obstacles: readonly ObstacleInstance[],
    motionAssemblies: readonly AnimatedMotionAssemblySpec[] = [],
    motionVisuals: readonly AnimatedMotionAssemblyVisual[] = []
  ) {
    this.group.name = 'moving-obstacles';
    this.obstacles = obstacles;
    this.motionAssemblies = motionAssemblies;
    this.physics = new MovingObstaclePhysics(obstacles, motionAssemblies);
    this.dynamicTriangles = this.physics.dynamicTriangles;

    const woodMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xa16236,
        flatShading: true,
      })
    );
    const creamMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xf4efe4,
        flatShading: true,
      })
    );
    const accentMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xd9483b,
        flatShading: true,
      })
    );
    const metalMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0x475569,
        flatShading: true,
      })
    );
    this.disposables.push(woodMat, creamMat, accentMat, metalMat);

    for (const obs of obstacles) {
      if (
        obs.kind !== 'rotating_windmill' &&
        obs.kind !== 'sliding_gate' &&
        obs.kind !== 'pendulum_blocker' &&
        obs.kind !== 'rotating_sweeper'
      ) {
        continue;
      }

      const root = new THREE.Group();
      root.name = `moving:${obs.id}`;
      const gateSpec =
        obs.kind === 'sliding_gate' ? resolveSlidingGateSpec(obs) : null;
      root.rotation.order = 'YXZ';
      const obsPitchRad = ((obs.pitchDeg ?? 0) * Math.PI) / 180;
      const obsRollRad = ((obs.rollDeg ?? 0) * Math.PI) / 180;
      if (gateSpec) {
        root.position.set(
          gateSpec.center[0],
          gateSpec.center[1],
          gateSpec.center[2]
        );
        root.rotation.set(
          obsPitchRad,
          (gateSpec.yawDeg * Math.PI) / 180,
          obsRollRad
        );
      } else {
        const pv = obs.pivot;
        if (pv) {
          const [r00, r01, r02, r10, r11, r12, r20, r21, r22] = eulerYXZMatrix3(
            obs.yawDeg,
            obs.pitchDeg ?? 0,
            obs.rollDeg ?? 0
          );
          root.position.set(
            obs.position[0] - (r00 * pv[0] + r01 * pv[1] + r02 * pv[2]),
            obs.position[1] - (r10 * pv[0] + r11 * pv[1] + r12 * pv[2]),
            obs.position[2] - (r20 * pv[0] + r21 * pv[1] + r22 * pv[2])
          );
        } else {
          root.position.set(obs.position[0], obs.position[1], obs.position[2]);
        }
        root.rotation.set(obsPitchRad, (obs.yawDeg * Math.PI) / 180, obsRollRad);
      }

      const movingPivot = new THREE.Group();
      const speed = obs.speed ?? (obs.kind === 'rotating_windmill' ? 1.15 : 1.6);
      const phaseOffset = obs.phaseOffset ?? 0;
      const amplitude = gateSpec
        ? gateSpec.amplitude
        : (obs.amplitude ?? (obs.kind === 'sliding_gate' ? 0.52 : 0.72));

      if (obs.kind === 'rotating_windmill') {
        // Stylized coastal mini-golf windmill:
        // The two static archway side pillars are already compiled & rendered by
        // `compiler.ts` (`sideW = 0.42, sideH = 1.45, sideD = 0.36, gapHalf = 0.24`),
        // so here we add ONLY the non-overlapping archway lintel, roof cap, hub,
        // and 4 separate non-overlapping sail arms (ZERO coplanar z-fighting!).
        const sideH = 1.45;
        const sideD = 0.36;
        const gapHalf = 0.24; // 48 cm open archway tunnel for the ball!

        // Lintel sits strictly BETWEEN the two stone side pillars (no face overlap!)
        const lintelGeo = new THREE.BoxGeometry(gapHalf * 2 - 0.004, 1.07, sideD - 0.03);
        const lintel = new THREE.Mesh(lintelGeo, creamMat);
        lintel.position.set(0, 0.37 + 1.07 * 0.5, 0);
        lintel.castShadow = true;
        lintel.receiveShadow = true;
        root.add(lintel);

        // Pyramid roof sits strictly ABOVE y = sideH (zero overlap with pillars/lintel!)
        const capGeo = new THREE.ConeGeometry(0.94, 0.65, 4);
        capGeo.rotateY(Math.PI / 4);
        const cap = new THREE.Mesh(capGeo, accentMat);
        cap.position.set(0, sideH + 0.326, 0);
        cap.castShadow = true;
        root.add(cap);

        // Hub sits cleanly in front of the archway so blades sweep down past the opening
        movingPivot.position.set(0, 0.86, sideD * 0.5 + 0.1);
        const hubGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.14, 8);
        hubGeo.rotateX(Math.PI / 2);
        const hub = new THREE.Mesh(hubGeo, woodMat);
        movingPivot.add(hub);

        // 4 individual non-overlapping sail arms radiating outward from hub (zero blade-to-blade z-fighting!)
        const armLen = 0.74;
        const bladeW = 0.16;
        const bladeD = 0.065;
        const armOffset = 0.095 + armLen * 0.5;
        const armHGeo = new THREE.BoxGeometry(armLen, bladeW, bladeD);
        const armVGeo = new THREE.BoxGeometry(bladeW, armLen, bladeD);

        const armRight = new THREE.Mesh(armHGeo, accentMat);
        armRight.position.set(armOffset, 0, 0);
        armRight.castShadow = true;
        const armLeft = new THREE.Mesh(armHGeo, accentMat);
        armLeft.position.set(-armOffset, 0, 0);
        armLeft.castShadow = true;
        const armUp = new THREE.Mesh(armVGeo, woodMat);
        armUp.position.set(0, armOffset, 0);
        armUp.castShadow = true;
        const armDown = new THREE.Mesh(armVGeo, woodMat);
        armDown.position.set(0, -armOffset, 0);
        armDown.castShadow = true;
        movingPivot.add(armRight, armLeft, armUp, armDown);

        this.disposables.push(lintelGeo, capGeo, hubGeo, armHGeo, armVGeo);
      } else if (obs.kind === 'sliding_gate' && gateSpec) {
        const sx = gateSpec.bladeWidth;
        const sy = gateSpec.bladeHeight;
        const sz = gateSpec.bladeDepth;
        const gateGeo = new THREE.BoxGeometry(sx, sy, sz);
        const gateMesh = new THREE.Mesh(gateGeo, accentMat);
        gateMesh.position.set(0, sy * 0.5, 0);
        gateMesh.castShadow = true;
        gateMesh.receiveShadow = true;
        movingPivot.add(gateMesh);

        // The two static anchor posts at ±gateSpec.postOffset are compiled & rendered
        // by `compiler.ts` (so balls collide 1:1 with the pillars with zero z-fighting!).
        this.disposables.push(gateGeo);
      } else if (obs.kind === 'pendulum_blocker') {
        // The two static wooden support posts at ±frameSpan/2 (0..pivotH-0.05) are compiled &
        // rendered by `compiler.ts` so balls collide 1:1 with the posts with zero z-fighting.
        const pivotH = 1.15;
        const frameSpan = 1.55;
        const beamGeo = new THREE.BoxGeometry(frameSpan + 0.14, 0.1, 0.12);
        const beam = new THREE.Mesh(beamGeo, woodMat);
        beam.position.set(0, pivotH, 0);
        beam.castShadow = true;
        beam.receiveShadow = true;
        root.add(beam);

        movingPivot.position.set(0, pivotH, 0);
        const rodGeo = new THREE.CylinderGeometry(0.02, 0.02, pivotH - 0.14, 6);
        const rod = new THREE.Mesh(rodGeo, metalMat);
        rod.position.set(0, -(pivotH - 0.14) * 0.5, 0);
        movingPivot.add(rod);

        const [bx, by, bz] = obs.size ?? [0.42, 0.18, 0.16];
        const bobGeo = new THREE.BoxGeometry(bx, by, bz);
        const bob = new THREE.Mesh(bobGeo, accentMat);
        const bobY = -(pivotH - by * 0.5 - 0.02);
        bob.position.set(0, bobY, 0);
        bob.castShadow = true;
        movingPivot.add(bob);

        this.disposables.push(beamGeo, rodGeo, bobGeo);
      } else if (obs.kind === 'rotating_sweeper') {
        // Horizontal rotating crossbar (static center stone hub is compiled by `compiler.ts`)
        const radius = Math.max(0.25, obs.radius ?? 0.85);
        const armH = obs.size?.[1] ?? 0.14;
        const armD = obs.size?.[2] ?? 0.12;
        const armLen = Math.max(0.12, radius - 0.14);
        const armOffset = 0.14 + armLen * 0.5;
        movingPivot.position.set(0, armH * 0.5 + 0.015, 0);
        const armGeo = new THREE.BoxGeometry(armLen, armH, armD);
        const armL = new THREE.Mesh(armGeo, accentMat);
        armL.position.set(-armOffset, 0, 0);
        armL.castShadow = true;
        armL.receiveShadow = true;
        const armR = new THREE.Mesh(armGeo, accentMat);
        armR.position.set(armOffset, 0, 0);
        armR.castShadow = true;
        armR.receiveShadow = true;
        movingPivot.add(armL, armR);
        this.disposables.push(armGeo);
      }

      root.userData.designerOwner = { kind: 'obstacle', id: obs.id };
      root.add(movingPivot);
      this.group.add(root);

      this.entries.push({
        root,
        movingPivot,
        kind: obs.kind,
        speed,
        phaseOffset,
        amplitude,
      });
    }

    for (const mv of motionVisuals) {
      mv.visualPivot.matrixAutoUpdate = false;
      this.group.add(mv.visualPivot);
      this.motionVisuals.push(mv);
      for (const d of mv.disposables) {
        this.disposables.push(d);
      }
    }

    // Initialize world matrices & triangles at t = 0
    this.update(0);
  }

  hasObstacles(): boolean {
    return this.entries.length > 0 || this.motionVisuals.length > 0;
  }

  getDynamicSurfaceMotion(ownerId: string): DynamicSurfaceMotion | null {
    return this.physics.getDynamicSurfaceMotion(ownerId);
  }

  setPreviewOverrides(
    overrides: ReadonlyMap<string, EvaluatedMotionPose> | null
  ): void {
    this.physics.setPreviewOverrides(overrides);
    this.update(0);
  }

  /**
   * Writes the live world transform matrix of a `MotionPath` assembly into `out`
   * (zero heap allocations) so 3D Designer gizmos & wireframes can animate in lock-step.
   */
  getMotionWorldMatrix(ownerId: string, out: THREE.Matrix4): boolean {
    for (let i = 0; i < this.motionVisuals.length; i++) {
      const mv = this.motionVisuals[i];
      if (mv.ownerId === ownerId) {
        out.copy(mv.visualPivot.matrix);
        return true;
      }
    }
    return false;
  }

  /**
   * Creates a lightweight headless `MovingObstaclePhysics` evaluator with identical
   * geometry & timing for independent Simultaneous-mode remote putt simulations.
   */
  createPhysicsSampler(): MovingObstaclePhysics {
    return new MovingObstaclePhysics(this.obstacles, this.motionAssemblies);
  }

  /**
   * Deterministic transform & dynamic collider update from synchronized match time.
   */
  update(elapsedSec: number): void {
    if (this.entries.length === 0 && this.motionVisuals.length === 0) return;

    this.physics.update(elapsedSec);

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx];
      const phase = elapsedSec * entry.speed + entry.phaseOffset;

      if (entry.kind === 'rotating_windmill') {
        entry.movingPivot.rotation.z = phase;
      } else if (entry.kind === 'sliding_gate') {
        entry.movingPivot.position.x = detSin(phase) * entry.amplitude;
      } else if (entry.kind === 'pendulum_blocker') {
        entry.movingPivot.rotation.z = detSin(phase) * entry.amplitude;
      } else if (entry.kind === 'rotating_sweeper') {
        entry.movingPivot.rotation.y = phase;
      }
    }

    for (let i = 0; i < this.motionVisuals.length; i++) {
      const mv = this.motionVisuals[i];
      const dynMotion = this.physics.getDynamicSurfaceMotion(mv.ownerId);
      const wm = dynMotion?.worldMatrix;
      if (wm) {
        const els = mv.visualPivot.matrix.elements;
        for (let k = 0; k < 16; k++) {
          els[k] = wm[k];
        }
        mv.visualPivot.matrixWorldNeedsUpdate = true;
      }
    }
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}

function writeVec(dst: Vec3Tuple, src: THREE.Vector3): void {
  dst[0] = src.x;
  dst[1] = src.y;
  dst[2] = src.z;
}
