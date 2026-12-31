import * as THREE from 'three';
import {
  detAsin,
  detCos,
  detHypot,
  detSin,
  detTan,
} from '../core/det-math.ts';
import type {
  EntityOwnerRef,
  PhysicsTriangle,
  SurfaceMaterialId,
  Transform3D,
  Vec3Tuple,
} from '../core/types.ts';
import {
  hasActiveMotionPath,
  writePoseMatrix,
  type EvaluatedMotionPose,
} from '../physics/motion-path.ts';
import {
  MovingObstacleController,
  type AnimatedMotionAssemblySpec,
  type AnimatedMotionAssemblyVisual,
} from '../physics/moving-obstacles.ts';
import { applyCameraOcclusionFade } from '../scene/camera-occlusion.ts';
import {
  createMaterialLibrary,
  SURFACE_PALETTE,
  type MaterialLibrary,
} from '../scene/materials.ts';
import { buildPropObject } from '../scene/props.ts';
import {
  applyHoleElevationSculpt,
  applyPolygonBasinFill,
  buildAutoJoinedBumpers,
  buildPolygonSurface,
  buildSplineTrack,
  buildWalkwayConnectorGeometry,
  computePipeMouthSpan,
  evalElevationForTarget,
  samplePolygonPerimeter,
  triangulatePolygonXZ,
  type WalkwayConnectorPortal,
  type WalkwayConnectorRegion,
  type WalkwayEndpointRay,
  type WalkwayMiterJoin,
} from './freeform-geometry.ts';
import {
  applyCurbCutouts,
  applyHeightBlendsToOwner,
  applySkirtCutouts,
  applyWallOpenings,
  clipCurbsByHalfPlaneNear,
  clipTrianglesByHalfPlaneNear,
  resolveHoleJunctions,
  type CurbCutout,
  type OpenTrackEnd,
  type OwnerSurfaceMeta,
} from './junction-solver.ts';
import {
  buildModularPiece,
  buildStitchedCurbs,
  computeNormal,
  getPieceLeftBankRad,
  pushQuad,
  pushTri,
  resolvePieceRailHeights,
  type CurbSegment,
  type PieceSocket,
} from './modular-pieces.ts';
import { computeSmoothVertexNormals } from './smooth-normals.ts';
import {
  isPipeSplineProfile,
  resolveHoleGravity,
  resolvePolygonEdgeWallHeight,
  resolveSlidingGateSpec,
  resolveSplineMouth,
  resolveSplinePointFillAngleDeg,
  type CupDefinition,
  type ElevationNode,
  type HoleDefinition,
  type MotionPath,
  type ObstacleInstance,
  type PolygonSurface,
  type PropKind,
} from './schema.ts';
import { buildSolidTriangles, eulerYXZMatrix3 } from './solid-geometry.ts';
import {
  buildPondGeometry,
  buildRiverSplineGeometry,
  buildRockWallSegments,
  carveTerrainForWaterAndSunkenShapes,
  isPondPolygon,
  resolveRiverPondConnections,
  sampleRiverSplineFrames,
  type CompiledLavaPond,
  type CompiledRiverFlowPath,
  type CompiledWaterAudioSource,
  type CompiledWaterfall,
  type CompiledWaterVisuals,
  type RiverSampleFrame,
} from './water-builder.ts';

export const CUP_RADIUS = 0.054;
export const CUP_DEPTH = 0.1;

export interface CompiledCup {
  id: string;
  position: Vec3Tuple;
  normal: Vec3Tuple;
  label?: string;
  flagGroup: THREE.Group;
  flagStick: THREE.Group;
}

export interface CompiledHoleCacheStats {
  hitTerrainWater: boolean;
  hitPreObstacle: boolean;
  hitPreCup: boolean;
  hitPostCup: boolean;
  rebuiltEntities: number;
  cachedEntities: number;
  waterChanged: boolean;
}

export interface CompiledHole {
  holeId: string;
  gravity: number;
  renderGroup: THREE.Group;
  staticTriangles: PhysicsTriangle[];
  movingObstacles: MovingObstacleController;
  cups: CompiledCup[];
  tee: Transform3D;
  bounds: THREE.Box3;
  sockets: PieceSocket[];
  waterfalls: CompiledWaterfall[];
  waterAudioSources: CompiledWaterAudioSource[];
  riverFlowPaths: CompiledRiverFlowPath[];
  lavaPonds: CompiledLavaPond[];
  updateLava(elapsedSec: number): void;
  boardMountTransform: {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
  } | null;
  cacheStats?: CompiledHoleCacheStats;
  dispose(): void;
}

export interface CompiledHoleFingerprint {
  holeId: string;
  staticTriangleCount: number;
  perMaterialCounts: Record<string, number>;
  staticVertexChecksum: number;
  skirtTriangleCount: number;
  skirtVertexChecksum: number;
  cliffEdgeTriangleCount: number;
  waterfallsCount: number;
  flowPathsCount: number;
  audioSourcesCount: number;
  cupsCount: number;
  socketsCount: number;
  teePosition: Vec3Tuple;
  boundsMin: Vec3Tuple;
  boundsMax: Vec3Tuple;
}

export interface CompiledHoleFingerprintDiff {
  mismatchedFields: string[];
  before: Partial<CompiledHoleFingerprint>;
  after: Partial<CompiledHoleFingerprint>;
}

function hashRoundedTriVertices(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number
): number {
  // Quantize to 1 mm and combine vertices symmetrically (order-independent per triangle)
  const hPt = (x: number, y: number, z: number): number => {
    const ix = Math.round(x * 1000) | 0;
    const iy = Math.round(y * 1000) | 0;
    const iz = Math.round(z * 1000) | 0;
    let h = Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791);
    h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
    return (h ^ (h >>> 16)) >>> 0;
  };
  return (hPt(ax, ay, az) + hPt(bx, by, bz) + hPt(cx, cy, cz)) >>> 0;
}

/**
 * Computes a deterministic, triangle-order-independent geometric fingerprint of a
 * CompiledHole so the Course Designer Refresh action (and automated tests) can
 * verify cached incremental compiles against full uncached rebuilds!
 */
export function computeCompiledHoleFingerprint(
  compiled: CompiledHole
): CompiledHoleFingerprint {
  const perMaterialCounts: Record<string, number> = {};
  let staticVertexChecksum = 0;
  for (let i = 0; i < compiled.staticTriangles.length; i++) {
    const t = compiled.staticTriangles[i];
    perMaterialCounts[t.material] = (perMaterialCounts[t.material] ?? 0) + 1;
    staticVertexChecksum =
      (staticVertexChecksum +
        hashRoundedTriVertices(
          t.a[0],
          t.a[1],
          t.a[2],
          t.b[0],
          t.b[1],
          t.b[2],
          t.c[0],
          t.c[1],
          t.c[2]
        )) >>>
      0;
  }

  let skirtTriangleCount = 0;
  let skirtVertexChecksum = 0;
  let cliffEdgeTriangleCount = 0;
  compiled.renderGroup.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const pos = obj.geometry.getAttribute('position');
    if (!pos) return;
    if (obj.name === 'surface:skirt') {
      skirtTriangleCount += Math.floor(pos.count / 3);
      for (let i = 0; i + 2 < pos.count; i += 3) {
        skirtVertexChecksum =
          (skirtVertexChecksum +
            hashRoundedTriVertices(
              pos.getX(i),
              pos.getY(i),
              pos.getZ(i),
              pos.getX(i + 1),
              pos.getY(i + 1),
              pos.getZ(i + 1),
              pos.getX(i + 2),
              pos.getY(i + 2),
              pos.getZ(i + 2)
            )) >>>
          0;
      }
    } else if (obj.name === 'surface:cliff_edge') {
      cliffEdgeTriangleCount += Math.floor(pos.count / 3);
    }
  });

  const round3 = (n: number): number =>
    Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;

  return {
    holeId: compiled.holeId,
    staticTriangleCount: compiled.staticTriangles.length,
    perMaterialCounts,
    staticVertexChecksum,
    skirtTriangleCount,
    skirtVertexChecksum,
    cliffEdgeTriangleCount,
    waterfallsCount: compiled.waterfalls.length,
    flowPathsCount: compiled.riverFlowPaths.length,
    audioSourcesCount: compiled.waterAudioSources.length,
    cupsCount: compiled.cups.length,
    socketsCount: compiled.sockets.length,
    teePosition: [
      round3(compiled.tee.position[0]),
      round3(compiled.tee.position[1]),
      round3(compiled.tee.position[2]),
    ],
    boundsMin: [
      round3(compiled.bounds.min.x),
      round3(compiled.bounds.min.y),
      round3(compiled.bounds.min.z),
    ],
    boundsMax: [
      round3(compiled.bounds.max.x),
      round3(compiled.bounds.max.y),
      round3(compiled.bounds.max.z),
    ],
  };
}

export function diffCompiledHoleFingerprints(
  before: CompiledHoleFingerprint,
  after: CompiledHoleFingerprint
): CompiledHoleFingerprintDiff | null {
  const mismatchedFields: string[] = [];
  const beforeDiff: Partial<CompiledHoleFingerprint> = {};
  const afterDiff: Partial<CompiledHoleFingerprint> = {};

  const scalarKeys: Array<keyof CompiledHoleFingerprint> = [
    'holeId',
    'staticTriangleCount',
    'staticVertexChecksum',
    'skirtTriangleCount',
    'skirtVertexChecksum',
    'cliffEdgeTriangleCount',
    'waterfallsCount',
    'flowPathsCount',
    'audioSourcesCount',
    'cupsCount',
    'socketsCount',
  ];
  for (const key of scalarKeys) {
    if (before[key] !== after[key]) {
      mismatchedFields.push(key);
      (beforeDiff as Record<string, unknown>)[key] = before[key];
      (afterDiff as Record<string, unknown>)[key] = after[key];
    }
  }

  const tupleKeys: Array<'teePosition' | 'boundsMin' | 'boundsMax'> = [
    'teePosition',
    'boundsMin',
    'boundsMax',
  ];
  for (const key of tupleKeys) {
    const a = before[key];
    const b = after[key];
    if (
      Math.abs(a[0] - b[0]) > 0.002 ||
      Math.abs(a[1] - b[1]) > 0.002 ||
      Math.abs(a[2] - b[2]) > 0.002
    ) {
      mismatchedFields.push(key);
      beforeDiff[key] = a;
      afterDiff[key] = b;
    }
  }

  const matKeys = new Set([
    ...Object.keys(before.perMaterialCounts),
    ...Object.keys(after.perMaterialCounts),
  ]);
  let matDiff = false;
  for (const m of matKeys) {
    if ((before.perMaterialCounts[m] ?? 0) !== (after.perMaterialCounts[m] ?? 0)) {
      matDiff = true;
      break;
    }
  }
  if (matDiff) {
    mismatchedFields.push('perMaterialCounts');
    beforeDiff.perMaterialCounts = before.perMaterialCounts;
    afterDiff.perMaterialCounts = after.perMaterialCounts;
  }

  if (mismatchedFields.length === 0) return null;
  return { mismatchedFields, before: beforeDiff, after: afterDiff };
}

function cloneTriList(tris: readonly PhysicsTriangle[]): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = new Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    out[i] = {
      ...t,
      a: [t.a[0], t.a[1], t.a[2]],
      b: [t.b[0], t.b[1], t.b[2]],
      c: [t.c[0], t.c[1], t.c[2]],
      normal: [t.normal[0], t.normal[1], t.normal[2]],
      ...(t.waterFlow
        ? { waterFlow: [t.waterFlow[0], t.waterFlow[1], t.waterFlow[2]] }
        : {}),
      ...(t.boostDirection
        ? {
            boostDirection: [
              t.boostDirection[0],
              t.boostDirection[1],
              t.boostDirection[2],
            ],
          }
        : {}),
    };
  }
  return out;
}

function cloneCurbList(curbs: readonly CurbSegment[]): CurbSegment[] {
  const out: CurbSegment[] = new Array(curbs.length);
  for (let i = 0; i < curbs.length; i++) {
    const s = curbs[i];
    out[i] = {
      ...s,
      p0: [s.p0[0], s.p0[1], s.p0[2]],
      p1: [s.p1[0], s.p1[1], s.p1[2]],
      out: [s.out[0], s.out[1]],
    };
  }
  return out;
}

function createSpatialGroundSampler(
  tris: readonly PhysicsTriangle[],
  cellSize = 2.0
): {
  sampleTier: (
    x: number,
    z: number,
    refY: number,
    minDeltaY?: number,
    maxDeltaY?: number
  ) => number | null;
  sampleHighestBelow: (x: number, z: number, maxY: number) => number | null;
} {
  const grid = new Map<string, number[]>();
  const minXs = new Float64Array(tris.length);
  const maxXs = new Float64Array(tris.length);
  const minZs = new Float64Array(tris.length);
  const maxZs = new Float64Array(tris.length);

  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const minX = Math.min(t.a[0], t.b[0], t.c[0]);
    const maxX = Math.max(t.a[0], t.b[0], t.c[0]);
    const minZ = Math.min(t.a[2], t.b[2], t.c[2]);
    const maxZ = Math.max(t.a[2], t.b[2], t.c[2]);
    minXs[i] = minX;
    maxXs[i] = maxX;
    minZs[i] = minZ;
    maxZs[i] = maxZ;

    const gx0 = Math.floor((minX - 1e-4) / cellSize);
    const gx1 = Math.floor((maxX + 1e-4) / cellSize);
    const gz0 = Math.floor((minZ - 1e-4) / cellSize);
    const gz1 = Math.floor((maxZ + 1e-4) / cellSize);
    for (let gx = gx0; gx <= gx1; gx++) {
      for (let gz = gz0; gz <= gz1; gz++) {
        const key = `${gx},${gz}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(i);
      }
    }
  }

  return {
    sampleTier(x, z, refY, minDeltaY = -2.0, maxDeltaY = 1.2) {
      const bucket = grid.get(
        `${Math.floor(x / cellSize)},${Math.floor(z / cellSize)}`
      );
      if (!bucket) return null;
      let bestY = 0;
      let bestDist = Infinity;
      let found = false;
      const minY = refY + minDeltaY;
      const maxY = refY + maxDeltaY;
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        if (
          x < minXs[i] - 1e-4 ||
          x > maxXs[i] + 1e-4 ||
          z < minZs[i] - 1e-4 ||
          z > maxZs[i] + 1e-4
        ) {
          continue;
        }
        const tri = tris[i];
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
          if (y >= minY && y <= maxY) {
            const d = Math.abs(y - refY);
            if (d < bestDist) {
              bestDist = d;
              bestY = y;
              found = true;
            }
          }
        }
      }
      return found ? bestY : null;
    },
    sampleHighestBelow(x, z, maxY) {
      const bucket = grid.get(
        `${Math.floor(x / cellSize)},${Math.floor(z / cellSize)}`
      );
      if (!bucket) return null;
      let bestY = -Infinity;
      let found = false;
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        if (
          x < minXs[i] - 1e-4 ||
          x > maxXs[i] + 1e-4 ||
          z < minZs[i] - 1e-4 ||
          z > maxZs[i] + 1e-4
        ) {
          continue;
        }
        const tri = tris[i];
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
          if (y <= maxY && y > bestY) {
            bestY = y;
            found = true;
          }
        }
      }
      return found ? bestY : null;
    },
  };
}

interface CachedEntityBuild {
  sig: string;
  surfaceTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  cliffEdgeTriangles: PhysicsTriangle[];
  curbSegments: CurbSegment[];
  sockets: PieceSocket[];
}

interface CachedWaterTerrainLayer {
  key: string;
  roughSurfaceByOwner: Map<string, PhysicsTriangle[]>;
  roughSkirtByOwner: Map<string, PhysicsTriangle[]>;
  roughCliffEdgesByOwner: Map<string, PhysicsTriangle[]>;
  waterSurfaceTriangles: PhysicsTriangle[];
  waterSkirtTriangles: PhysicsTriangle[];
  waterRockWallTriangles: PhysicsTriangle[];
  waterVisuals: CompiledWaterVisuals;
}

interface CachedPreObstacleLayer {
  key: string;
  workTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  cliffEdgeTriangles: PhysicsTriangle[];
  sockets: PieceSocket[];
  waterVisuals: CompiledWaterVisuals;
}

interface CachedPreCupLayer {
  key: string;
  workTriangles: PhysicsTriangle[];
  skirtTriangles: PhysicsTriangle[];
  cliffEdgeTriangles: PhysicsTriangle[];
  sockets: PieceSocket[];
  waterVisuals: CompiledWaterVisuals;
}

interface CachedPostCupLayer {
  key: string;
  cutTriangles: PhysicsTriangle[];
  cutSkirtTriangles: PhysicsTriangle[];
  skirtColliderTriangles: PhysicsTriangle[];
  cliffEdgeTriangles: PhysicsTriangle[];
  sampledCups: Array<{
    cup: CupDefinition;
    pos: Vec3Tuple;
    normal: Vec3Tuple;
  }>;
  pipeHoleVisuals: Array<{
    pos: Vec3Tuple;
    normal: Vec3Tuple;
    radius: number;
  }>;
  teePos: Vec3Tuple;
  teeVertices: Float32Array;
  sockets: PieceSocket[];
  waterVisuals: CompiledWaterVisuals;
  /** Pre-built GPU BufferGeometries owned by the cache (disposed on eviction/clear) */
  surfaceGeos: Array<{ matId: SurfaceMaterialId; geo: THREE.BufferGeometry }>;
  lavaFlowGeo: THREE.BufferGeometry | null;
  solidsGeo: THREE.BufferGeometry | null;
  skirtGeo: THREE.BufferGeometry | null;
  cliffEdgeGeo: THREE.BufferGeometry | null;
  foamGeo: THREE.BufferGeometry | null;
  teeGeo: THREE.BufferGeometry;
}

/**
 * Multi-tier incremental geometry cache for Course Designer editing.
 * Reuses unaffected geometry across edits:
 * - Tier 0: Per-entity base piece / spline / polygon builds
 * - Tier 1: Carved rough terrain + ponds + rivers + waterfalls + river rock walls
 * - Tier 2a/2b: Playable tracks/greens/curbs/overlays + static obstacles
 * - Tier 3: Post-cup-cutout static geometry, conformed tee mesh, and built BufferGeometries
 * - Tier 4: Per-prop collider triangles
 */
function hashTriArrayExact(tris: readonly PhysicsTriangle[]): string {
  // Fast deterministic 64-bit (2 × 32-bit) checksum over every vertex & normal of a
  // triangle bucket so unchanged Three.js BufferGeometries can be reused zero-copy!
  let h1 = (2166136261 ^ tris.length) >>> 0;
  let h2 = (0x9e3779b9 ^ tris.length) >>> 0;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    const ax = Math.round(t.a[0] * 10000) | 0;
    const ay = Math.round(t.a[1] * 10000) | 0;
    const az = Math.round(t.a[2] * 10000) | 0;
    const bx = Math.round(t.b[0] * 10000) | 0;
    const by = Math.round(t.b[1] * 10000) | 0;
    const bz = Math.round(t.b[2] * 10000) | 0;
    const cx = Math.round(t.c[0] * 10000) | 0;
    const cy = Math.round(t.c[1] * 10000) | 0;
    const cz = Math.round(t.c[2] * 10000) | 0;
    h1 = Math.imul(h1 ^ ax, 16777619);
    h1 = Math.imul(h1 ^ ay, 16777619);
    h1 = Math.imul(h1 ^ az, 16777619);
    h1 = Math.imul(h1 ^ bx, 16777619);
    h1 = Math.imul(h1 ^ by, 16777619);
    h1 = Math.imul(h1 ^ bz, 16777619);
    h1 = Math.imul(h1 ^ cx, 16777619);
    h1 = Math.imul(h1 ^ cy, 16777619);
    h1 = Math.imul(h1 ^ cz, 16777619);
    h2 = (h2 + Math.imul(ax ^ (bx << 1) ^ (cx << 2), 0x85ebca6b)) >>> 0;
    h2 = (h2 ^ Math.imul(ay ^ (by << 1) ^ (cy << 2), 0xc2b2ae35)) >>> 0;
    h2 = (h2 + Math.imul(az ^ (bz << 1) ^ (cz << 2), 0x27d4eb2f)) >>> 0;
  }
  return `${tris.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

export class HoleCompileCache {
  holeId: string | null = null;
  entityBase = new Map<string, CachedEntityBuild>();
  propColliders = new Map<string, { sig: string; triangles: PhysicsTriangle[] }>();
  geoCache = new Map<string, { sig: string; geo: THREE.BufferGeometry }>();
  waterTerrain: CachedWaterTerrainLayer | null = null;
  preObstacle: CachedPreObstacleLayer | null = null;
  preCup: CachedPreCupLayer | null = null;
  postCup: CachedPostCupLayer | null = null;
  lastWaterKey: string | null = null;

  getOrBuildGeo(
    slot: string,
    sig: string,
    build: () => THREE.BufferGeometry
  ): THREE.BufferGeometry {
    const existing = this.geoCache.get(slot);
    if (existing && existing.sig === sig) {
      return existing.geo;
    }
    if (existing) {
      existing.geo.dispose();
    }
    const geo = build();
    this.geoCache.set(slot, { sig, geo });
    return geo;
  }

  pruneGeoSlots(activeSlots: ReadonlySet<string>): void {
    for (const [slot, entry] of this.geoCache.entries()) {
      if (!activeSlots.has(slot)) {
        entry.geo.dispose();
        this.geoCache.delete(slot);
      }
    }
  }

  disposePostCupGeos(): void {
    this.postCup = null;
  }

  clear(): void {
    for (const entry of this.geoCache.values()) {
      entry.geo.dispose();
    }
    this.geoCache.clear();
    this.holeId = null;
    this.entityBase.clear();
    this.propColliders.clear();
    this.waterTerrain = null;
    this.preObstacle = null;
    this.preCup = null;
    this.postCup = null;
    this.lastWaterKey = null;
  }

  syncHoleId(holeId: string): void {
    if (this.holeId !== holeId) {
      this.clear();
      this.holeId = holeId;
    }
  }
}

interface XZBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function estimateWaterFeatureBoxes(hole: HoleDefinition): XZBox[] {
  const boxes: XZBox[] = [];
  const pad = 2.0;
  for (const poly of hole.polygons) {
    if (!isPondPolygon(poly)) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const v of poly.vertices) {
      const wx = poly.position[0] + v.x;
      const wz = poly.position[2] + v.z;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
    }
    if (Number.isFinite(minX)) {
      boxes.push({
        minX: minX - pad,
        maxX: maxX + pad,
        minZ: minZ - pad,
        maxZ: maxZ + pad,
      });
    }
  }
  for (const sp of hole.splines) {
    if (sp.profile !== 'river' || sp.points.length < 2) continue;
    // Emit tight per-segment XZ boxes along the river spline (instead of one giant
    // diagonal bounding box covering the whole island!) so editing distant tracks/greens
    // keeps Tier 1 water & carved terrain 100% cached!
    const pts = sp.points;
    const segCount = sp.closed ? pts.length : pts.length - 1;
    for (let i = 0; i < segCount; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      // samplePreCarveGroundY only probes up to hw + RIVER_BANK_WIDTH (0.52 m) from the centerline
      const r = Math.max(a.width, b.width) * 0.5 + 0.65;
      boxes.push({
        minX: Math.min(a.position[0], b.position[0]) - r,
        maxX: Math.max(a.position[0], b.position[0]) + r,
        minZ: Math.min(a.position[2], b.position[2]) - r,
        maxZ: Math.max(a.position[2], b.position[2]) + r,
      });
    }
  }
  return boxes;
}

function boxesOverlapXZ(a: XZBox, b: XZBox): boolean {
  return !(
    a.maxX < b.minX ||
    a.minX > b.maxX ||
    a.maxZ < b.minZ ||
    a.minZ > b.maxZ
  );
}

function triListGroundBoxXZ(tris: readonly PhysicsTriangle[]): XZBox | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let found = false;
  for (let i = 0; i < tris.length; i++) {
    const t = tris[i];
    if (
      t.normal[1] < 0.45 ||
      (t.material !== 'rough' &&
        t.material !== 'fairway' &&
        t.material !== 'stone')
    ) {
      continue;
    }
    found = true;
    const ax = t.a[0], bx = t.b[0], cx = t.c[0];
    const az = t.a[2], bz = t.b[2], cz = t.c[2];
    if (ax < minX) minX = ax;
    if (bx < minX) minX = bx;
    if (cx < minX) minX = cx;
    if (ax > maxX) maxX = ax;
    if (bx > maxX) maxX = bx;
    if (cx > maxX) maxX = cx;
    if (az < minZ) minZ = az;
    if (bz < minZ) minZ = bz;
    if (cz < minZ) minZ = cz;
    if (az > maxZ) maxZ = az;
    if (bz > maxZ) maxZ = bz;
    if (cz > maxZ) maxZ = cz;
  }
  return found ? { minX, maxX, minZ, maxZ } : null;
}

function buildBufferGeometryFromTriangles(
  triangles: PhysicsTriangle[],
  smoothSlopeShading = false,
  uvScale = 0,
  triplanarUvs = false,
  defaultVertexColorHex?: number
): THREE.BufferGeometry {
  const positions = new Float32Array(triangles.length * 9);
  const normals = new Float32Array(triangles.length * 9);
  const effectiveUvScale = uvScale > 0 ? uvScale : smoothSlopeShading ? 1 : 0;
  const uvs =
    effectiveUvScale > 0 ? new Float32Array(triangles.length * 6) : null;

  // For smooth turf fairways, accumulate shared-vertex normals so mounds & splines
  // render smoothly without jagged triangle crease lines!
  const normalAccum = smoothSlopeShading
    ? new Map<string, [number, number, number]>()
    : null;
  const vKey = (v: Vec3Tuple): string =>
    `${Math.round(v[0] * 500)},${Math.round(v[1] * 500)},${Math.round(v[2] * 500)}`;

  if (normalAccum) {
    // Area-weighted smooth vertex normals so tiny boundary triangles never pull or
    // distort normals across sculpted mounds, bowls, and curved spline transitions.
    for (let i = 0; i < triangles.length; i++) {
      const t = triangles[i];
      const abx = t.b[0] - t.a[0];
      const aby = t.b[1] - t.a[1];
      const abz = t.b[2] - t.a[2];
      const acx = t.c[0] - t.a[0];
      const acy = t.c[1] - t.a[1];
      const acz = t.c[2] - t.a[2];
      const area2 = detHypot(
        aby * acz - abz * acy,
        abz * acx - abx * acz,
        abx * acy - aby * acx
      );
      const weight = Math.max(1e-6, area2);
      for (const v of [t.a, t.b, t.c]) {
        const k = vKey(v);
        let acc = normalAccum.get(k);
        if (!acc) {
          acc = [0, 0, 0];
          normalAccum.set(k, acc);
        }
        acc[0] += t.normal[0] * weight;
        acc[1] += t.normal[1] * weight;
        acc[2] += t.normal[2] * weight;
      }
    }
    for (const acc of normalAccum.values()) {
      const len = detHypot(acc[0], acc[1], acc[2]) || 1;
      acc[0] /= len;
      acc[1] /= len;
      acc[2] /= len;
    }
  }

  const colors =
    smoothSlopeShading || defaultVertexColorHex !== undefined
      ? new Float32Array(triangles.length * 9)
      : null;
  const scratchColor = colors ? new THREE.Color() : null;

  // Light direction reference for strong directional hill shading (lower sun = stronger relief!)
  const sunX = 0.68;
  const sunZ = 0.52;

  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i];
    const base = i * 9;
    const verts: [Vec3Tuple, Vec3Tuple, Vec3Tuple] = [t.a, t.b, t.c];
    if (scratchColor) {
      if (t.customColor) {
        scratchColor.set(t.customColor);
      } else if (defaultVertexColorHex !== undefined) {
        scratchColor.setHex(defaultVertexColorHex);
      }
    }

    for (let vIdx = 0; vIdx < 3; vIdx++) {
      const v = verts[vIdx];
      const off = base + vIdx * 3;
      positions[off] = v[0];
      positions[off + 1] = v[1];
      positions[off + 2] = v[2];

      if (uvs) {
        const uvOff = i * 6 + vIdx * 2;
        if (t.uvs) {
          uvs[uvOff] = t.uvs[vIdx][0];
          uvs[uvOff + 1] = t.uvs[vIdx][1];
        } else if (triplanarUvs && Math.abs(t.normal[1]) < 0.5) {
          if (Math.abs(t.normal[0]) > Math.abs(t.normal[2])) {
            uvs[uvOff] = v[2] * effectiveUvScale;
            uvs[uvOff + 1] = v[1] * effectiveUvScale;
          } else {
            uvs[uvOff] = v[0] * effectiveUvScale;
            uvs[uvOff + 1] = v[1] * effectiveUvScale;
          }
        } else {
          uvs[uvOff] = v[0] * effectiveUvScale;
          uvs[uvOff + 1] = v[2] * effectiveUvScale;
        }
      }

      const n = normalAccum ? (normalAccum.get(vKey(v)) ?? t.normal) : t.normal;
      normals[off] = n[0];
      normals[off + 1] = n[1];
      normals[off + 2] = n[2];

      if (colors) {
        if (smoothSlopeShading && t.customColor && scratchColor) {
          // Preserve fairway checkerboard texture & 3D hill shading with any custom color!
          const slopeSun = n[0] * sunX + n[2] * sunZ;
          const elevLift = Math.max(-0.08, Math.min(0.24, v[1] * 0.46));
          const slopeTint = slopeSun * 0.48;
          const slopeShade = slopeSun < 0 ? Math.abs(slopeSun) * 0.28 : 0;
          const shade = Math.max(
            0.48,
            Math.min(1.32, 0.92 + elevLift * 0.55 + slopeTint - slopeShade)
          );
          colors[off] = Math.max(0.01, Math.min(0.98, scratchColor.r * shade));
          colors[off + 1] = Math.max(0.01, Math.min(0.98, scratchColor.g * shade));
          colors[off + 2] = Math.max(0.01, Math.min(0.98, scratchColor.b * shade));
        } else if (smoothSlopeShading) {
          // Base lush emerald golf green in Three.js LINEAR color space
          let r = 0.055;
          let g = 0.44;
          let b = 0.105;

          // Bold directional hill-shading so sunlit slopes glow warm bright green
          // and shaded downhill faces deepen clearly into cool forest emerald
          // without high-frequency per-vertex contour aliasing ripples on deep mounds/bowls!
          const slopeSun = n[0] * sunX + n[2] * sunZ;

          // Crest brightening + valley darkening + strong directional sun/shadow relief
          const elevLift = Math.max(-0.08, Math.min(0.24, v[1] * 0.46));
          const slopeTint = slopeSun * 1.15;
          const slopeShade = slopeSun < 0 ? Math.abs(slopeSun) * 0.48 : 0;

          r += elevLift * 0.72 + slopeTint * 0.65 - slopeShade * 0.14;
          g += elevLift * 0.58 + slopeTint * 0.55 - slopeShade * 0.34;
          b += -elevLift * 0.08 - slopeTint * 0.1 + slopeShade * 0.18;

          colors[off] = Math.max(0.012, Math.min(0.95, r));
          colors[off + 1] = Math.max(0.06, Math.min(0.96, g));
          colors[off + 2] = Math.max(0.018, Math.min(0.92, b));
        } else if (scratchColor) {
          colors[off] = scratchColor.r;
          colors[off + 1] = scratchColor.g;
          colors[off + 2] = scratchColor.b;
        }
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (uvs) {
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }
  if (colors) {
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Builds a single vertex-colored flat-shaded BufferGeometry for all custom-colored
 * SolidPrimitive triangles (1 draw call regardless of how many distinct colors exist!).
 */
function buildColoredSolidsGeometry(
  triangles: PhysicsTriangle[]
): THREE.BufferGeometry {
  const positions = new Float32Array(triangles.length * 9);
  const normals = new Float32Array(triangles.length * 9);
  const colors = new Float32Array(triangles.length * 9);
  const scratchColor = new THREE.Color();

  for (let i = 0; i < triangles.length; i++) {
    const t = triangles[i];
    const base = i * 9;
    scratchColor.set(t.customColor ?? '#8e99a4');
    const verts: [Vec3Tuple, Vec3Tuple, Vec3Tuple] = [t.a, t.b, t.c];
    for (let vIdx = 0; vIdx < 3; vIdx++) {
      const v = verts[vIdx];
      const off = base + vIdx * 3;
      positions[off] = v[0];
      positions[off + 1] = v[1];
      positions[off + 2] = v[2];
      normals[off] = t.normal[0];
      normals[off + 1] = t.normal[1];
      normals[off + 2] = t.normal[2];
      colors[off] = scratchColor.r;
      colors[off + 1] = scratchColor.g;
      colors[off + 2] = scratchColor.b;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function appendObstacleTriangles(
  obs: ObstacleInstance,
  triangles: PhysicsTriangle[]
): void {
  const obsStartIdx = triangles.length;
  const mat: SurfaceMaterialId = obs.material ?? 'wood_bumper';
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = eulerYXZMatrix3(
    obs.yawDeg ?? 0,
    obs.pitchDeg ?? 0,
    obs.rollDeg ?? 0
  );
  const upNormal: Vec3Tuple = [m01, m11, m21];
  const pivX = obs.pivot?.[0] ?? 0;
  const pivY = obs.pivot?.[1] ?? 0;
  const pivZ = obs.pivot?.[2] ?? 0;
  const ox = obs.position[0] - (m00 * pivX + m01 * pivY + m02 * pivZ);
  const oy = obs.position[1] - (m10 * pivX + m11 * pivY + m12 * pivZ);
  const oz = obs.position[2] - (m20 * pivX + m21 * pivY + m22 * pivZ);
  const W = (x: number, y: number, z: number): Vec3Tuple => [
    ox + m00 * x + m01 * y + m02 * z,
    oy + m10 * x + m11 * y + m12 * z,
    oz + m20 * x + m21 * y + m22 * z,
  ];

  if (obs.kind === 'bumper_block') {
    const [sx, sy, sz] = obs.size ?? [0.6, 0.16, 0.25];
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    const b0 = W(-hx, 0, -hz);
    const b1 = W(hx, 0, -hz);
    const b2 = W(hx, 0, hz);
    const b3 = W(-hx, 0, hz);
    const t0 = W(-hx, sy, -hz);
    const t1 = W(hx, sy, -hz);
    const t2 = W(hx, sy, hz);
    const t3 = W(-hx, sy, hz);

    // Top (+Y) + 4 outward-facing vertical sides
    pushQuad(triangles, t0, t3, t2, t1, mat, false);
    pushQuad(triangles, b0, t0, t1, b1, mat, false);
    pushQuad(triangles, b1, t1, t2, b2, mat, false);
    pushQuad(triangles, b2, t2, t3, b3, mat, false);
    pushQuad(triangles, b3, t3, t0, b0, mat, false);
  } else if (obs.kind === 'boost_pad') {
    // Boost pads are imprinted directly into the playable fairway surface in compileHole()
    // (fallback quad is emitted there only if no playable surface lies beneath it).
  } else if (obs.kind === 'rotating_windmill') {
    // Static archway pillars flanking the 48 cm ball tunnel
    const sideW = 0.42;
    const sideH = 1.45;
    const sideD = 0.36;
    const gapHalf = 0.24;
    for (const sign of [-1, 1]) {
      const cx = sign * (gapHalf + sideW * 0.5);
      const hx = sideW * 0.5;
      const hz = sideD * 0.5;
      const b0 = W(cx - hx, 0, -hz);
      const b1 = W(cx + hx, 0, -hz);
      const b2 = W(cx + hx, 0, hz);
      const b3 = W(cx - hx, 0, hz);
      const t0 = W(cx - hx, sideH, -hz);
      const t1 = W(cx + hx, sideH, -hz);
      const t2 = W(cx + hx, sideH, hz);
      const t3 = W(cx - hx, sideH, hz);
      pushQuad(triangles, t0, t3, t2, t1, 'stone', false);
      pushQuad(triangles, b0, t0, t1, b1, 'stone', false);
      pushQuad(triangles, b1, t1, t2, b2, 'stone', false);
      pushQuad(triangles, b2, t2, t3, b3, 'stone', false);
      pushQuad(triangles, b3, t3, t0, b0, 'stone', false);
    }
  } else if (obs.kind === 'sliding_gate') {
    // Static wooden anchor pillars flanking the sliding gate span (compiled & rendered
    // here so balls bounce cleanly off the pillars with zero visual/collider drift!)
    const gateSpec = resolveSlidingGateSpec(obs);
    const [g00, g01, g02, g10, g11, g12, g20, g21, g22] = eulerYXZMatrix3(
      gateSpec.yawDeg,
      obs.pitchDeg ?? 0,
      obs.rollDeg ?? 0
    );
    const [gx, gy, gz] = gateSpec.center;
    const GW = (x: number, y: number, z: number): Vec3Tuple => [
      gx + g00 * x + g01 * y + g02 * z,
      gy + g10 * x + g11 * y + g12 * z,
      gz + g20 * x + g21 * y + g22 * z,
    ];
    const postH = 0.24;
    const hx = 0.05;
    const hz = 0.09;
    for (const sign of [-1, 1]) {
      const cx = sign * gateSpec.postOffset;
      const b0 = GW(cx - hx, 0, -hz);
      const b1 = GW(cx + hx, 0, -hz);
      const b2 = GW(cx + hx, 0, hz);
      const b3 = GW(cx - hx, 0, hz);
      const t0 = GW(cx - hx, postH, -hz);
      const t1 = GW(cx + hx, postH, -hz);
      const t2 = GW(cx + hx, postH, hz);
      const t3 = GW(cx - hx, postH, hz);
      const topStart = triangles.length;
      pushQuad(triangles, t0, t3, t2, t1, 'wood_bumper', false);
      for (let i = topStart; i < triangles.length; i++) {
        triangles[i].nonWalkable = true;
      }
      pushQuad(triangles, b0, b1, b2, b3, 'wood_bumper', false);
      pushQuad(triangles, b0, t0, t1, b1, 'wood_bumper', false);
      pushQuad(triangles, b1, t1, t2, b2, 'wood_bumper', false);
      pushQuad(triangles, b2, t2, t3, b3, 'wood_bumper', false);
      pushQuad(triangles, b3, t3, t0, b0, 'wood_bumper', false);
    }
  } else if (obs.kind === 'pendulum_blocker') {
    // Static wooden support posts flanking the swinging pendulum frame (compiled & rendered
    // here so balls bounce cleanly off both posts with zero visual/collider drift!)
    const frameSpan = 1.55;
    const postH = 1.1; // Meets the underside of the overhead crossbar at y = 1.15 - 0.05
    const hx = 0.05;
    const hz = 0.05;
    for (const sign of [-1, 1]) {
      const cx = sign * (frameSpan * 0.5);
      const b0 = W(cx - hx, 0, -hz);
      const b1 = W(cx + hx, 0, -hz);
      const b2 = W(cx + hx, 0, hz);
      const b3 = W(cx - hx, 0, hz);
      const t0 = W(cx - hx, postH, -hz);
      const t1 = W(cx + hx, postH, -hz);
      const t2 = W(cx + hx, postH, hz);
      const t3 = W(cx - hx, postH, hz);
      const topStart = triangles.length;
      pushQuad(triangles, t0, t3, t2, t1, 'wood_bumper', false);
      for (let i = topStart; i < triangles.length; i++) {
        triangles[i].nonWalkable = true;
      }
      pushQuad(triangles, b0, b1, b2, b3, 'wood_bumper', false);
      pushQuad(triangles, b0, t0, t1, b1, 'wood_bumper', false);
      pushQuad(triangles, b1, t1, t2, b2, 'wood_bumper', false);
      pushQuad(triangles, b2, t2, t3, b3, 'wood_bumper', false);
      pushQuad(triangles, b3, t3, t0, b0, 'wood_bumper', false);
    }
  } else if (obs.kind === 'bumper_cylinder') {
    const radius = obs.radius ?? 0.22;
    const height = obs.height ?? 0.25;
    const segs = 10;
    const topCenter = W(0, height, 0);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const x0 = detCos(a0) * radius;
      const z0 = detSin(a0) * radius;
      const x1 = detCos(a1) * radius;
      const z1 = detSin(a1) * radius;
      const b0 = W(x0, 0, z0);
      const b1 = W(x1, 0, z1);
      const t0 = W(x0, height, z0);
      const t1 = W(x1, height, z1);
      pushQuad(triangles, b0, t0, t1, b1, mat, false);
      triangles.push({
        a: topCenter,
        b: t1,
        c: t0,
        normal: [...upNormal],
        material: mat,
      });
    }
  } else if (obs.kind === 'bumper_pin') {
    // High-restitution stylized pinball bumper post: stone pedestal base +
    // vibrant coral-red elastic bumper ring (`elastic_bumper`, e = 0.94) + crisp top cap!
    const radius = obs.radius ?? 0.16;
    const height = obs.height ?? 0.22;
    const baseR = radius * 0.62;
    const bandBot = height * 0.08;
    const bandTop = height * 0.78;
    const capR = radius * 0.76;
    const segs = 12;
    const topCenter = W(0, height, 0);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = detCos(a0);
      const s0 = detSin(a0);
      const c1 = detCos(a1);
      const s1 = detSin(a1);
      // Lower pedestal ring (stone)
      pushQuad(
        triangles,
        W(c0 * baseR, 0, s0 * baseR),
        W(c0 * radius, bandBot, s0 * radius),
        W(c1 * radius, bandBot, s1 * radius),
        W(c1 * baseR, 0, s1 * baseR),
        'stone',
        false
      );
      // Main high-restitution elastic bumper band (`elastic_bumper`)
      pushQuad(
        triangles,
        W(c0 * radius, bandBot, s0 * radius),
        W(c0 * radius, bandTop, s0 * radius),
        W(c1 * radius, bandTop, s1 * radius),
        W(c1 * radius, bandBot, s1 * radius),
        'elastic_bumper',
        false
      );
      // Beveled upper collar -> top cap (stone)
      const cap0 = W(c0 * capR, height, s0 * capR);
      const cap1 = W(c1 * capR, height, s1 * capR);
      pushQuad(
        triangles,
        W(c0 * radius, bandTop, s0 * radius),
        cap0,
        cap1,
        W(c1 * radius, bandTop, s1 * radius),
        'stone',
        false
      );
      triangles.push({
        a: topCenter,
        b: cap1,
        c: cap0,
        normal: [...upNormal],
        material: 'stone',
        nonWalkable: true,
      });
    }
  } else if (obs.kind === 'rotating_sweeper') {
    // Static central turret hub of the horizontal turntable sweeper bar
    const hubR = 0.14;
    const hubH = 0.22;
    const segs = 10;
    const topCenter = W(0, hubH, 0);
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const x0 = detCos(a0) * hubR;
      const z0 = detSin(a0) * hubR;
      const x1 = detCos(a1) * hubR;
      const z1 = detSin(a1) * hubR;
      const t0 = W(x0, hubH, z0);
      const t1 = W(x1, hubH, z1);
      pushQuad(triangles, W(x0, 0, z0), t0, t1, W(x1, 0, z1), 'stone', false);
      triangles.push({
        a: topCenter,
        b: t1,
        c: t0,
        normal: [...upNormal],
        material: 'stone',
        nonWalkable: true,
      });
    }
  } else if (obs.kind === 'wedge_ramp') {
    const rampMat: SurfaceMaterialId = obs.material ?? 'fairway';
    const sideMat: SurfaceMaterialId =
      rampMat === 'fairway' ? 'wood_bumper' : rampMat;
    const [sx, sy, sz] = obs.size ?? [0.85, 0.22, 0.95];
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    // Extend the ramp plane smoothly below local y = 0 (coplanar, zero seam)
    // so ramps placed on sloped or convexly curved splines stay grounded instead
    // of leaving an open toe gap that balls can slip underneath.
    const maxSkirtDepth = 0.08;
    const rampSlope = sy / Math.max(0.05, sz);
    const toeExtend = Math.min(sz * 0.45, maxSkirtDepth / Math.max(0.05, rampSlope));
    const skirtDepth = toeExtend * rampSlope;
    const fl = W(-hx, -skirtDepth, hz + toeExtend);
    const fr = W(hx, -skirtDepth, hz + toeExtend);
    const bl = W(-hx, sy, -hz);
    const br = W(hx, sy, -hz);
    const bbl = W(-hx, -skirtDepth, -hz);
    const bbr = W(hx, -skirtDepth, -hz);
    // Coplanar sloped ramp deck (+Y/+Z), vertical back (-Z), and triangular cheeks (+X/-X)
    pushQuad(triangles, fl, fr, br, bl, rampMat, true);
    pushQuad(triangles, bbr, bbl, bl, br, sideMat, false);
    pushTri(triangles, fr, bbr, br, sideMat, false);
    pushTri(triangles, fl, bl, bbl, sideMat, false);
  } else if (obs.kind === 'bank_ramp') {
    // Compact two-stage banked bumper-ramp rail (balls ride up & bank cleanly back!)
    const bankMat: SurfaceMaterialId = obs.material ?? 'wood_bumper';
    const [sx, sy, sz] = obs.size ?? [1.0, 0.22, 0.38];
    const hx = sx * 0.5;
    const hz = sz * 0.5;
    // Extend front toe coplanarly below local y = 0 so banked ramps stay grounded on slopes
    const lowerSlope = (sy * 0.36) / Math.max(0.05, hz * 0.85);
    const toeExtend = Math.min(hz * 0.8, 0.08 / Math.max(0.05, lowerSlope));
    const skirtDepth = toeExtend * lowerSlope;
    const prof: Array<[number, number]> = [
      [hz + toeExtend, -skirtDepth], // coplanar grounded front toe
      [hz * 0.15, sy * 0.36], // lower ramp knee
      [-hz * 0.55, sy], // upper bank crest
      [-hz, sy], // back top
      [-hz, -skirtDepth], // back bottom
    ];
    for (let i = 0; i < prof.length - 1; i++) {
      const [z0, y0] = prof[i];
      const [z1, y1] = prof[i + 1];
      pushQuad(
        triangles,
        W(-hx, y0, z0),
        W(hx, y0, z0),
        W(hx, y1, z1),
        W(-hx, y1, z1),
        bankMat,
        i < 2
      );
    }
    const r0 = W(hx, prof[0][1], prof[0][0]);
    const r1 = W(hx, prof[1][1], prof[1][0]);
    const r2 = W(hx, prof[2][1], prof[2][0]);
    const r3 = W(hx, prof[3][1], prof[3][0]);
    const r4 = W(hx, prof[4][1], prof[4][0]);
    pushTri(triangles, r0, r4, r1, bankMat, false);
    pushTri(triangles, r1, r4, r2, bankMat, false);
    pushTri(triangles, r2, r4, r3, bankMat, false);

    const l0 = W(-hx, prof[0][1], prof[0][0]);
    const l1 = W(-hx, prof[1][1], prof[1][0]);
    const l2 = W(-hx, prof[2][1], prof[2][0]);
    const l3 = W(-hx, prof[3][1], prof[3][0]);
    const l4 = W(-hx, prof[4][1], prof[4][0]);
    pushTri(triangles, l0, l1, l4, bankMat, false);
    pushTri(triangles, l1, l2, l4, bankMat, false);
    pushTri(triangles, l2, l3, l4, bankMat, false);
  } else if (obs.kind === 'bounce_rock') {
    // Stylized faceted low-poly bounceable stone rock (deterministic organic facets)
    const rockMat: SurfaceMaterialId = obs.material ?? 'stone';
    const [sx, sy, sz] = obs.size ?? [0.6, 0.36, 0.54];
    const rx = sx * 0.5;
    const rz = sz * 0.5;
    const sides = 7;
    const skirtDepth = 0.08;
    const skirtRing: Vec3Tuple[] = [];
    const baseRing: Vec3Tuple[] = [];
    const midRing: Vec3Tuple[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i / sides) * Math.PI * 2;
      const jitter = 0.86 + ((i * 37) % 10) * 0.028;
      const midJitter = 0.64 + ((i * 53) % 10) * 0.024;
      const midY = sy * (0.56 + ((i * 19) % 5) * 0.04);
      skirtRing.push(
        W(
          detCos(ang) * rx * jitter * 1.06,
          -skirtDepth,
          detSin(ang) * rz * jitter * 1.06
        )
      );
      baseRing.push(W(detCos(ang) * rx * jitter, 0, detSin(ang) * rz * jitter));
      midRing.push(
        W(
          detCos(ang + 0.16) * rx * midJitter,
          midY,
          detSin(ang + 0.16) * rz * midJitter
        )
      );
    }
    const crown = W(rx * 0.06, sy, -rz * 0.05);
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      pushQuad(
        triangles,
        skirtRing[j],
        skirtRing[i],
        baseRing[i],
        baseRing[j],
        rockMat,
        false
      );
      pushQuad(
        triangles,
        baseRing[j],
        baseRing[i],
        midRing[i],
        midRing[j],
        rockMat,
        false
      );
      pushTri(triangles, midRing[j], midRing[i], crown, rockMat, false);
    }
  } else if (obs.kind === 'dome_bump') {
    // Compact smooth low-poly speed mound / turtle-back bump.
    // Extend the outer frustum coplanarly below local y = 0 so mounds placed
    // on sloped or convexly curved fairways embed cleanly with zero extra
    // triangles, zero seam at y = 0, and no open rim gap for balls to slip under.
    const domeMat: SurfaceMaterialId = obs.material ?? 'fairway';
    const [sx, sy, sz] = obs.size ?? [0.85, 0.14, 0.85];
    const rx = sx * 0.5;
    const rz = sz * 0.5;
    const sides = 12;
    const bandRise = Math.max(0.04, sy * 0.72);
    const flareFrac = Math.min(0.38, (0.08 / bandRise) * 0.48);
    const skirtDepth = (flareFrac / 0.48) * bandRise;
    const skirtScale = 1 + flareFrac;
    const outerRing: Vec3Tuple[] = [];
    const innerRing: Vec3Tuple[] = [];
    for (let i = 0; i < sides; i++) {
      const ang = (i / sides) * Math.PI * 2;
      const ca = detCos(ang);
      const sa = detSin(ang);
      outerRing.push(W(ca * rx * skirtScale, -skirtDepth, sa * rz * skirtScale));
      innerRing.push(W(ca * rx * 0.52, sy * 0.72, sa * rz * 0.52));
    }
    const crown = W(0, sy, 0);
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      pushQuad(
        triangles,
        outerRing[j],
        outerRing[i],
        innerRing[i],
        innerRing[j],
        domeMat,
        true
      );
      pushTri(triangles, innerRing[j], innerRing[i], crown, domeMat, true);
    }
  }

  if (obs.walkable === false) {
    for (let i = obsStartIdx; i < triangles.length; i++) {
      triangles[i].nonWalkable = true;
      triangles[i].walkableBase = false;
    }
  }
}

export function samplePlayableSurfaceHeight(
  x: number,
  z: number,
  hintY: number,
  triangles: readonly PhysicsTriangle[],
  dynamicTriangles?: readonly PhysicsTriangle[]
): number {
  const hit = sampleSurfaceAtXZ(x, z, hintY, triangles, dynamicTriangles);
  return hit ? hit.y : hintY;
}

/**
 * Projects a cup's (x, z) onto the nearest playable static (and optional dynamic)
 * surface triangle so cups and VR putters sit flush on slopes, banked splines,
 * sculpted mounds, and moving platforms.
 */
function sampleSurfaceAtXZ(
  x: number,
  z: number,
  hintY: number,
  triangles: readonly PhysicsTriangle[],
  dynamicTriangles?: readonly PhysicsTriangle[]
): { y: number; normal: Vec3Tuple } | null {
  let bestY = hintY;
  let bestDistY = Infinity;
  let bestNormal: Vec3Tuple = [0, 1, 0];
  let found = false;

  const dynLen = dynamicTriangles ? dynamicTriangles.length : 0;
  const totalCount = triangles.length + dynLen;
  for (let i = 0; i < totalCount; i++) {
    const tri =
      i < triangles.length ? triangles[i] : dynamicTriangles![i - triangles.length];
    if (tri.normal[1] < 0.35) continue;
    const isNamedPlayable =
      tri.material === 'fairway' ||
      tri.material === 'rough' ||
      tri.material === 'ice' ||
      tri.material === 'sand' ||
      tri.material === 'boost';
    const isDynamicPlayableDeck =
      i >= triangles.length &&
      !tri.offCourse &&
      tri.material !== 'water' &&
      tri.material !== 'lava';
    if (!isNamedPlayable && !isDynamicPlayableDeck) {
      continue;
    }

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
      const dy = Math.abs(y - hintY);
      // Prefer playable course surfaces over underlying rough lawn if overlapping
      const isPlayable =
        tri.material === 'fairway' ||
        tri.material === 'sand' ||
        tri.material === 'ice' ||
        tri.material === 'boost' ||
        isDynamicPlayableDeck;
      const priorityBias = isPlayable ? 0 : 0.25;
      if (dy + priorityBias < bestDistY) {
        bestDistY = dy + priorityBias;
        bestY = y;
        bestNormal = tri.normal;
        found = true;
      }
    }
  }

  return found ? { y: bestY, normal: bestNormal } : null;
}

const CUP_CUTOUT_SIDES = 16;

interface ClipVertex {
  x: number;
  y: number;
  z: number;
}

/**
 * Splits a convex 2D (XZ) polygon with interpolated Y along the half-plane
 * defined by `nx*(x - px) + nz*(z - pz) >= 0` (outside) vs `< 0` (inside).
 */
function splitPolygonByHalfPlane(
  poly: ClipVertex[],
  px: number,
  pz: number,
  nx: number,
  nz: number
): { outside: ClipVertex[]; inside: ClipVertex[] } {
  const outside: ClipVertex[] = [];
  const inside: ClipVertex[] = [];
  const n = poly.length;
  if (n < 3) return { outside, inside };

  const dists = poly.map((v) => (v.x - px) * nx + (v.z - pz) * nz);

  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const da = dists[i];
    const db = dists[(i + 1) % n];
    const aOut = da >= -1e-7;
    const bOut = db >= -1e-7;

    if (aOut) outside.push(a);
    else inside.push(a);

    if (aOut !== bOut) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
      const inter: ClipVertex = {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        z: a.z + (b.z - a.z) * t,
      };
      outside.push(inter);
      inside.push(inter);
    }
  }

  return { outside, inside };
}

interface HalfPlane2D {
  px: number;
  pz: number;
  nx: number;
  nz: number;
}

interface ConvexRegion2D {
  planes: HalfPlane2D[];
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  /** Optional interpolated 3D elevation at (x, z) for sloped/multi-height flush overlays */
  evalY?: (x: number, z: number) => number;
}

function buildConvexRegion2D(
  verts: ReadonlyArray<[number, number]>,
  vertYs?: readonly number[]
): ConvexRegion2D | null {
  const n = verts.length;
  if (n < 3) return null;
  let cx = 0;
  let cz = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const [x, z] of verts) {
    cx += x;
    cz += z;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  cx /= n;
  cz /= n;

  const planes: HalfPlane2D[] = [];
  for (let i = 0; i < n; i++) {
    const [ax, az] = verts[i];
    const [bx, bz] = verts[(i + 1) % n];
    const dx = bx - ax;
    const dz = bz - az;
    const len = detHypot(dx, dz);
    if (len < 1e-6) continue;
    let nx = -dz / len;
    let nz = dx / len;
    // Guarantee outward-pointing normal: centroid MUST lie strictly inside (dot <= 0)
    if ((cx - ax) * nx + (cz - az) * nz > 0) {
      nx = -nx;
      nz = -nz;
    }
    planes.push({ px: ax, pz: az, nx, nz });
  }
  if (planes.length < 3) return null;

  let evalY: ((x: number, z: number) => number) | undefined;
  if (vertYs && vertYs.length === 3) {
    const [ax, az] = verts[0];
    const [bx, bz] = verts[1];
    const [cx0, cz0] = verts[2];
    const ya = vertYs[0];
    const yb = vertYs[1];
    const yc = vertYs[2];
    const denom = (bz - cz0) * (ax - cx0) + (cx0 - bx) * (az - cz0);
    if (Math.abs(denom) > 1e-8) {
      evalY = (x: number, z: number): number => {
        const w1 = ((bz - cz0) * (x - cx0) + (cx0 - bx) * (z - cz0)) / denom;
        const w2 = ((cz0 - az) * (x - cx0) + (ax - cx0) * (z - cz0)) / denom;
        const w3 = 1 - w1 - w2;
        return w1 * ya + w2 * yb + w3 * yc;
      };
    } else {
      const avg = (ya + yb + yc) / 3;
      evalY = () => avg;
    }
  }
  return { planes, minX, maxX, minZ, maxZ, evalY };
}

function tagTrianglesOwner(
  tris: PhysicsTriangle[],
  owner: EntityOwnerRef | undefined,
  startIdx = 0
): void {
  if (!owner) return;
  for (let i = startIdx; i < tris.length; i++) {
    tris[i].ownerRef = owner;
  }
}

function tagTrianglesColor(
  tris: PhysicsTriangle[],
  color: string | undefined,
  startIdx = 0
): void {
  if (!color) return;
  for (let i = startIdx; i < tris.length; i++) {
    tris[i].customColor = color;
  }
}

function attachFaceOwners(
  geo: THREE.BufferGeometry,
  tris: readonly PhysicsTriangle[]
): void {
  const owners: Array<EntityOwnerRef | null> = new Array(tris.length);
  for (let i = 0; i < tris.length; i++) {
    owners[i] = tris[i].ownerRef ?? null;
  }
  geo.userData.faceOwners = owners;
}

function emitClipPolyTriangles(
  out: PhysicsTriangle[],
  poly: ClipVertex[],
  normal: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam: boolean | undefined,
  boostDirection: Vec3Tuple | undefined,
  src?: PhysicsTriangle,
  overrideOwner?: EntityOwnerRef,
  overrideColor?: string
): number {
  if (poly.length < 3) return 0;
  let added = 0;
  const ownerRef = overrideOwner ?? src?.ownerRef;
  const customColor = overrideColor !== undefined ? overrideColor : src?.customColor;
  const v0 = poly[0];
  for (let k = 1; k < poly.length - 1; k++) {
    const v1 = poly[k];
    const v2 = poly[k + 1];
    const area2 = Math.abs(
      (v1.x - v0.x) * (v2.z - v0.z) - (v1.z - v0.z) * (v2.x - v0.x)
    );
    if (area2 > 1e-8) {
      const tri: PhysicsTriangle = {
        a: [v0.x, v0.y, v0.z],
        b: [v1.x, v1.y, v1.z],
        c: [v2.x, v2.y, v2.z],
        normal,
        material,
        smoothSeam,
        ...(src?.smoothGroup ? { smoothGroup: src.smoothGroup } : {}),
        ...(src?.nonWalkable ? { nonWalkable: true } : {}),
        ...(src?.walkableBase ? { walkableBase: true } : {}),
        ...(src?.offCourse ? { offCourse: true } : {}),
        ...(customColor ? { customColor } : {}),
        ...(src?.customRestitution !== undefined
          ? { customRestitution: src.customRestitution }
          : {}),
        ...(src?.customFriction !== undefined
          ? { customFriction: src.customFriction }
          : {}),
        ...(ownerRef ? { ownerRef } : {}),
      };
      if (boostDirection) {
        tri.boostDirection = boostDirection;
      }
      out.push(tri);
      added++;
    }
  }
  return added;
}

function isFlushDirtOverlay(poly: PolygonSurface): boolean {
  if (isPondPolygon(poly)) return false;
  if (poly.surface !== 'dirt') return false;
  if ((poly.thickness ?? 0) > 0.001) return false;
  if (poly.elevationNodes && poly.elevationNodes.length > 0) return false;
  return true;
}

function isFlushSurfaceOverlay(poly: PolygonSurface): boolean {
  if (isPondPolygon(poly)) return false;
  if (isFlushDirtOverlay(poly)) return true;
  if (
    poly.surface !== 'sand' &&
    poly.surface !== 'ice' &&
    poly.surface !== 'boost'
  ) {
    return false;
  }
  if ((poly.thickness ?? 0) > 0.001) return false;
  if (poly.elevationNodes && poly.elevationNodes.length > 0) return false;
  const hasAnyWallOrSkirt = poly.vertices.some(
    (v) =>
      resolvePolygonEdgeWallHeight(poly, v) > 0.001 ||
      (typeof v.skirtHeightToNext === 'number' && v.skirtHeightToNext > 0.001)
  );
  return !hasAnyWallOrSkirt;
}

/**
 * Subdivides and imprints flush surface regions (sand bunkers, ice patches, boost
 * pads — convex, concave, or curved!) directly INTO the underlying playable fairway
 * triangles at exact 0.000 mm vertical offset. Eliminates fairway clipping through
 * sculpted mounds/bowls, eliminates z-fighting, and trims cleanly at fairway walls!
 */
export function imprintConvexRegionsIntoTriangles(
  triangles: PhysicsTriangle[],
  regions: readonly ConvexRegion2D[],
  targetMaterial: SurfaceMaterialId,
  baseY: number,
  elevationNodes: readonly ElevationNode[] = [],
  boostDirection?: Vec3Tuple,
  imprintOwner?: EntityOwnerRef,
  imprintColor?: string
): { triangles: PhysicsTriangle[]; imprintedCount: number } {
  if (regions.length === 0) {
    return { triangles, imprintedCount: 0 };
  }

  let uMinX = Infinity;
  let uMaxX = -Infinity;
  let uMinZ = Infinity;
  let uMaxZ = -Infinity;
  for (const r of regions) {
    if (r.minX < uMinX) uMinX = r.minX;
    if (r.maxX > uMaxX) uMaxX = r.maxX;
    if (r.minZ < uMinZ) uMinZ = r.minZ;
    if (r.maxZ > uMaxZ) uMaxZ = r.maxZ;
  }

  const out: PhysicsTriangle[] = [];
  let imprintedCount = 0;

  const allowTerrainTargets = targetMaterial === 'dirt';
  for (const tri of triangles) {
    const canImprintMat =
      tri.material === 'fairway' ||
      tri.material === 'sand' ||
      tri.material === 'ice' ||
      tri.material === 'boost' ||
      (allowTerrainTargets &&
        (tri.material === 'rough' || tri.material === 'dirt'));
    if (tri.normal[1] < 0.35 || !canImprintMat) {
      out.push(tri);
      continue;
    }

    const tMinX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
    const tMaxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
    const tMinZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
    const tMaxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
    if (tMaxX < uMinX || tMinX > uMaxX || tMaxZ < uMinZ || tMinZ > uMaxZ) {
      out.push(tri);
      continue;
    }

    const midX = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
    const midY = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
    const midZ = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
    const sculptY =
      elevationNodes.length > 0
        ? evalElevationForTarget(
            midX,
            midZ,
            elevationNodes,
            tri.material === 'rough' ? 'island' : 'green'
          )
        : 0;

    // Match against the interpolated 3D elevation of any overlapping region so flush
    // overlays drawn along steep rising ramps and raised tracks never vanish above 0.85 m!
    let matchesAnyRegionY = false;
    for (const region of regions) {
      if (
        tMaxX < region.minX ||
        tMinX > region.maxX ||
        tMaxZ < region.minZ ||
        tMinZ > region.maxZ
      ) {
        continue;
      }
      const refY = (region.evalY ? region.evalY(midX, midZ) : baseY) + sculptY;
      if (Math.abs(midY - refY) <= 0.85) {
        matchesAnyRegionY = true;
        break;
      }
    }
    if (!matchesAnyRegionY) {
      out.push(tri);
      continue;
    }

    let pendingExterior: PhysicsTriangle[] = [tri];
    const imprintedForTri: PhysicsTriangle[] = [];

    for (const region of regions) {
      const nextExterior: PhysicsTriangle[] = [];
      for (const cand of pendingExterior) {
        const cMinX = Math.min(cand.a[0], cand.b[0], cand.c[0]);
        const cMaxX = Math.max(cand.a[0], cand.b[0], cand.c[0]);
        const cMinZ = Math.min(cand.a[2], cand.b[2], cand.c[2]);
        const cMaxZ = Math.max(cand.a[2], cand.b[2], cand.c[2]);
        if (
          cMaxX < region.minX ||
          cMinX > region.maxX ||
          cMaxZ < region.minZ ||
          cMinZ > region.maxZ
        ) {
          nextExterior.push(cand);
          continue;
        }

        let remainingInside: ClipVertex[] = [
          { x: cand.a[0], y: cand.a[1], z: cand.a[2] },
          { x: cand.b[0], y: cand.b[1], z: cand.b[2] },
          { x: cand.c[0], y: cand.c[1], z: cand.c[2] },
        ];
        const splitExterior: PhysicsTriangle[] = [];

        for (const plane of region.planes) {
          if (remainingInside.length < 3) break;
          const { outside, inside } = splitPolygonByHalfPlane(
            remainingInside,
            plane.px,
            plane.pz,
            plane.nx,
            plane.nz
          );
          if (outside.length >= 3) {
            emitClipPolyTriangles(
              splitExterior,
              outside,
              cand.normal,
              cand.material,
              cand.smoothSeam,
              cand.boostDirection,
              cand
            );
          }
          remainingInside = inside;
        }

        if (remainingInside.length >= 3) {
          const added = emitClipPolyTriangles(
            imprintedForTri,
            remainingInside,
            cand.normal,
            targetMaterial,
            true,
            boostDirection,
            cand,
            imprintOwner,
            imprintColor ?? ''
          );
          if (added > 0) {
            nextExterior.push(...splitExterior);
          } else {
            nextExterior.push(cand);
          }
        } else {
          nextExterior.push(cand);
        }
      }
      pendingExterior = nextExterior;
    }

    if (imprintedForTri.length > 0) {
      out.push(...pendingExterior, ...imprintedForTri);
      imprintedCount += imprintedForTri.length;
    } else {
      out.push(tri);
    }
  }

  return { triangles: out, imprintedCount };
}

/**
 * Punches a real 16-sided cylindrical hole cleanly out of every playable surface
 * triangle overlapping `(cx, cy, cz)` within `[cy - CUP_DEPTH - 0.06, cy + 0.05]`.
 * Translates the cutout center along `-normal` for lower layers (e.g. an island
 * surface directly beneath a sloped green) so the cutout stays concentrically
 * aligned with a tilted cup's bottom.
 * Zero cracks, zero overlapping faces, preserves exact slope/bank Y interpolation.
 */
export function cutCupHoleFromTriangles(
  triangles: PhysicsTriangle[],
  cx: number,
  cy: number,
  cz: number,
  radius = CUP_RADIUS,
  normal: Vec3Tuple = [0, 1, 0]
): PhysicsTriangle[] {
  const nLen = detHypot(normal[0], normal[1], normal[2]) || 1;
  const cupNx = normal[0] / nLen;
  const cupNy = Math.max(0.35, normal[1] / nLen);
  const cupNz = normal[2] / nLen;
  const slopeX = cupNx / cupNy;
  const slopeZ = cupNz / cupNy;

  // Precompute unit outward normals for the 16-gon cutout
  const planeDirs: Array<{ nx: number; nz: number }> = [];
  for (let i = 0; i < CUP_CUTOUT_SIDES; i++) {
    const a0 = (i / CUP_CUTOUT_SIDES) * Math.PI * 2;
    const a1 = ((i + 1) / CUP_CUTOUT_SIDES) * Math.PI * 2;
    const mid = (a0 + a1) * 0.5;
    planeDirs.push({
      nx: detCos(mid),
      nz: detSin(mid),
    });
  }
  const cosApothem = detCos(Math.PI / CUP_CUTOUT_SIDES);

  const out: PhysicsTriangle[] = [];
  const minCutY = cy - CUP_DEPTH - 0.06;
  const maxCutY = cy + 0.05;
  // Worst-case horizontal shift at bottom of cup for fast AABB reject
  const maxShiftX = Math.abs(slopeX) * (CUP_DEPTH + 0.06);
  const maxShiftZ = Math.abs(slopeZ) * (CUP_DEPTH + 0.06);
  const maxR = radius / cupNy + 0.006;

  for (const tri of triangles) {
    // Only cut walkable horizontal/sloped surfaces near the cup elevation
    if (
      tri.normal[1] < 0.35 ||
      (tri.material !== 'fairway' &&
        tri.material !== 'rough' &&
        tri.material !== 'ice' &&
        tri.material !== 'sand' &&
        tri.material !== 'boost')
    ) {
      out.push(tri);
      continue;
    }

    const minX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
    const maxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
    const minZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
    const maxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
    const minY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
    const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);

    if (
      maxX < cx - maxShiftX - maxR ||
      minX > cx + maxShiftX + maxR ||
      maxZ < cz - maxShiftZ - maxR ||
      minZ > cz + maxShiftZ + maxR ||
      maxY < minCutY ||
      minY > maxCutY
    ) {
      out.push(tri);
      continue;
    }

    // Shift cutout center along the cup's downward axis `-normal` at this triangle's
    // depth so lower layers (such as island terrain beneath a sloped green) have
    // their hole aligned cleanly with the tilted cup's bottom!
    const triMidY = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
    const depthBelowTop = Math.max(0, cy - triMidY);
    const isSubLayer = depthBelowTop > 0.035;
    const cutCx = isSubLayer ? cx - slopeX * depthBelowTop : cx;
    const cutCz = isSubLayer ? cz - slopeZ * depthBelowTop : cz;
    const cutRadius = isSubLayer ? radius / cupNy + 0.004 : radius;
    const apothem = cutRadius * cosApothem;

    // Iteratively carve out the convex 16-gon hole, keeping disjoint exterior shards
    let remainingInside: ClipVertex[] = [
      { x: tri.a[0], y: tri.a[1], z: tri.a[2] },
      { x: tri.b[0], y: tri.b[1], z: tri.b[2] },
      { x: tri.c[0], y: tri.c[1], z: tri.c[2] },
    ];

    for (const dir of planeDirs) {
      if (remainingInside.length < 3) break;
      const { outside, inside } = splitPolygonByHalfPlane(
        remainingInside,
        cutCx + dir.nx * apothem,
        cutCz + dir.nz * apothem,
        dir.nx,
        dir.nz
      );
      if (outside.length >= 3) {
        const v0 = outside[0];
        for (let k = 1; k < outside.length - 1; k++) {
          const v1 = outside[k];
          const v2 = outside[k + 1];
          // Skip degenerate sliver triangles
          const area2 = Math.abs(
            (v1.x - v0.x) * (v2.z - v0.z) - (v1.z - v0.z) * (v2.x - v0.x)
          );
          if (area2 > 1e-8) {
            out.push({
              a: [v0.x, v0.y, v0.z],
              b: [v1.x, v1.y, v1.z],
              c: [v2.x, v2.y, v2.z],
              normal: tri.normal,
              material: tri.material,
              smoothSeam: tri.smoothSeam,
              ...(tri.smoothGroup ? { smoothGroup: tri.smoothGroup } : {}),
              ...(tri.boostDirection
                ? { boostDirection: tri.boostDirection }
                : {}),
              ...(tri.nonWalkable ? { nonWalkable: true } : {}),
              ...(tri.walkableBase ? { walkableBase: true } : {}),
              ...(tri.offCourse ? { offCourse: true } : {}),
              ...(tri.customColor ? { customColor: tri.customColor } : {}),
              ...(tri.customRestitution !== undefined
                ? { customRestitution: tri.customRestitution }
                : {}),
              ...(tri.customFriction !== undefined
                ? { customFriction: tri.customFriction }
                : {}),
              ...(tri.ownerRef ? { ownerRef: tri.ownerRef } : {}),
            });
          }
        }
      }
      remainingInside = inside;
    }
    // Discard remainingInside — that's the exact 16-gon cylindrical cutout!
  }

  return out;
}

function getPropColliderMaterial(kind: PropKind): SurfaceMaterialId | null {
  switch (kind) {
    case 'boulder':
    case 'mesa_pillar':
      return 'stone';
    case 'pine_tree':
    case 'snow_pine':
    case 'palm_tree':
    case 'lantern':
    case 'bench':
    case 'wooden_fence':
    case 'clubhouse_pavilion':
    case 'signboard':
    case 'ball_dispenser':
      return 'wood_bumper';
    case 'flower_cluster':
    case 'island_cliff':
      return null;
  }
}

/**
 * Extracts world-space physics collision triangles directly from a low-poly
 * Three.js prop Object3D hierarchy so every tree, boulder, bench, lantern,
 * fence, pavilion, signboard, and ball dispenser has exact 1:1 collisions!
 */
function extractObjectColliderTriangles(
  root: THREE.Object3D,
  material: SurfaceMaterialId,
  outTriangles: PhysicsTriangle[],
  nonWalkable = false
): void {
  const startIdx = outTriangles.length;
  root.updateMatrixWorld(true);
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();

  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) return;
    const geo = child.geometry;
    const pos = geo.attributes.position as THREE.BufferAttribute | undefined;
    if (!pos) return;

    const index = geo.index;
    const triCount = index ? index.count / 3 : pos.count / 3;
    const matWorld = child.matrixWorld;

    for (let i = 0; i < triCount; i++) {
      const i0 = index ? index.getX(i * 3) : i * 3;
      const i1 = index ? index.getX(i * 3 + 1) : i * 3 + 1;
      const i2 = index ? index.getX(i * 3 + 2) : i * 3 + 2;

      va.fromBufferAttribute(pos, i0).applyMatrix4(matWorld);
      vb.fromBufferAttribute(pos, i1).applyMatrix4(matWorld);
      vc.fromBufferAttribute(pos, i2).applyMatrix4(matWorld);

      const a: Vec3Tuple = [va.x, va.y, va.z];
      const b: Vec3Tuple = [vb.x, vb.y, vb.z];
      const c: Vec3Tuple = [vc.x, vc.y, vc.z];
      const normal = computeNormal(a, b, c);
      outTriangles.push({
        a,
        b,
        c,
        normal,
        material,
        ...(nonWalkable ? { nonWalkable: true } : {}),
      });
    }
  });
  if (nonWalkable) {
    for (let i = startIdx; i < outTriangles.length; i++) {
      outTriangles[i].nonWalkable = true;
      outTriangles[i].walkableBase = false;
    }
  }
}

function buildCupVisual(
  cup: CupDefinition,
  pos: Vec3Tuple,
  normal: Vec3Tuple,
  materials: MaterialLibrary
): CompiledCup {
  const cupGroup = new THREE.Group();
  cupGroup.position.set(pos[0], pos[1], pos[2]);

  // Align the recessed 3D cup cylinder & rim with the exact local surface slope/bank
  const surfaceAlign = new THREE.Group();
  const upVec = new THREE.Vector3(0, 1, 0);
  const normVec = new THREE.Vector3(normal[0], normal[1], normal[2]).normalize();
  surfaceAlign.quaternion.setFromUnitVectors(upVec, normVec);

  // Real recessed 3D cup liner wall (visible from inside looking down into the cut hole!)
  const linerMat = new THREE.MeshLambertMaterial({
    color: 0xe7ece8,
    side: THREE.BackSide,
    flatShading: true,
  });
  const innerWall = new THREE.Mesh(
    new THREE.CylinderGeometry(
      CUP_RADIUS * 0.99,
      CUP_RADIUS * 0.99,
      CUP_DEPTH,
      CUP_CUTOUT_SIDES,
      1,
      true
    ),
    linerMat
  );
  innerWall.position.y = -CUP_DEPTH * 0.5;
  innerWall.receiveShadow = true;
  surfaceAlign.add(innerWall);

  // Recessed light-gray cup floor at bottom of the 10 cm hole (inside tilted surfaceAlign)
  const cupBottom = new THREE.Mesh(
    new THREE.CircleGeometry(CUP_RADIUS * 0.99, CUP_CUTOUT_SIDES),
    materials.cupInner
  );
  cupBottom.rotation.x = -Math.PI / 2;
  cupBottom.position.y = -CUP_DEPTH + 0.002;
  surfaceAlign.add(cupBottom);

  // Crisp flush cup lip ring right at the cutout edge
  const rim = new THREE.Mesh(
    new THREE.RingGeometry(CUP_RADIUS * 0.96, CUP_RADIUS + 0.011, CUP_CUTOUT_SIDES),
    materials.cupRim
  );
  rim.rotation.x = -Math.PI / 2;
  rim.position.y = 0.0015;
  surfaceAlign.add(rim);

  cupGroup.add(surfaceAlign);

  // Flagpole stands vertically upright (gravity-aligned) planted at the exact
  // center of the tilted cup bottom (`-normVec * CUP_DEPTH`)!
  const flagStick = new THREE.Group();
  flagStick.position.set(
    -normVec.x * CUP_DEPTH,
    -normVec.y * CUP_DEPTH,
    -normVec.z * CUP_DEPTH
  );
  if (cup.showFlag ?? true) {
    const pole = new THREE.Mesh(
      new THREE.CylinderGeometry(0.01, 0.012, 1.38, 6),
      materials.cupRim
    );
    pole.position.y = 0.69;
    pole.castShadow = true;
    flagStick.add(pole);

    const pennantGeo = new THREE.BufferGeometry();
    const pennantVerts = new Float32Array([
      0, 1.36, 0,
      0.42, 1.23, 0,
      0, 1.1, 0,
      0, 1.36, 0,
      0, 1.1, 0,
      0.42, 1.23, 0,
    ]);
    pennantGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(pennantVerts, 3)
    );
    pennantGeo.computeVertexNormals();
    const pennantMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: cup.flagColor ?? '#ef4444',
        flatShading: true,
      })
    );
    const pennant = new THREE.Mesh(pennantGeo, pennantMat);
    pennant.castShadow = true;
    flagStick.add(pennant);
  }

  cupGroup.add(flagStick);

  return {
    id: cup.id,
    position: pos,
    normal,
    label: cup.label,
    flagGroup: cupGroup,
    flagStick,
  };
}

/**
 * Punches clean 10-sided tunnel portals out of vertical/sloped cliff & deck skirt
 * triangles wherever an enclosed `tube` spline (or `Pipe Hole`) passes through them,
 * so underground pipes tunnel seamlessly out through hillsides and mesa walls!
 */
function cutTubePortalsFromSkirts(
  skirts: PhysicsTriangle[],
  splines: readonly HoleDefinition['splines'][number][]
): PhysicsTriangle[] {
  const tubeSegs: Array<{
    p0: Vec3Tuple;
    dir: Vec3Tuple;
    len: number;
    u: Vec3Tuple;
    v: Vec3Tuple;
    r: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  }> = [];

  for (const sp of splines) {
    if (!isPipeSplineProfile(sp.profile) || sp.points.length < 2) continue;
    const maxPipeFill = sp.points.reduce(
      (m, pt) => Math.max(m, resolveSplinePointFillAngleDeg(sp, pt)),
      0
    );
    // Open half-pipe troughs (< 220° without an underground floor entryHole) don't tunnel
    // through cliff skirts; enclosed tunnels (>= 220°) and entryHole pipes do!
    if (!sp.entryHole && maxPipeFill < 220) continue;
    const pts = sp.points;
    const samples = Math.max(4, Math.min(10, sp.samplesPerSegment ?? 8));
    const centers: Array<{ pos: Vec3Tuple; r: number }> = [];
    const getPt = (idx: number) => pts[Math.max(0, Math.min(pts.length - 1, idx))];
    const catmull = (a: number, b: number, c: number, d: number, t: number) => {
      const t2 = t * t;
      const t3 = t2 * t;
      return (
        0.5 *
        (2 * b +
          (-a + c) * t +
          (2 * a - 5 * b + 4 * c - d) * t2 +
          (-a + 3 * b - 3 * c + d) * t3)
      );
    };

    const totalRaw = (pts.length - 1) * samples;
    const holeDropShift = sp.entryHole
      ? -0.285 - Math.max(0.09, Math.min(0.32, pts[0].width * 0.5))
      : 0;
    let sampleIdx = 0;
    for (let s = 0; s < pts.length - 1; s++) {
      const p0 = getPt(s - 1);
      const p1 = getPt(s);
      const p2 = getPt(s + 1);
      const p3 = getPt(s + 2);
      for (let i = 0; i < samples; i++) {
        const t = i / samples;
        const uAll = sampleIdx / Math.max(1, totalRaw);
        const shiftW = 1 - uAll * uAll * (3 - 2 * uAll);
        const w = p1.width + (p2.width - p1.width) * t;
        const r = Math.max(0.09, Math.min(0.32, w * 0.5));
        const yRaw = catmull(
          p0.position[1],
          p1.position[1],
          p2.position[1],
          p3.position[1],
          t
        );
        centers.push({
          pos: [
            catmull(p0.position[0], p1.position[0], p2.position[0], p3.position[0], t),
            yRaw + r + holeDropShift * shiftW,
            catmull(p0.position[2], p1.position[2], p2.position[2], p3.position[2], t),
          ],
          r: r * 1.12,
        });
        sampleIdx++;
      }
    }
    const last = pts[pts.length - 1];
    const lastR = Math.max(0.09, Math.min(0.32, last.width * 0.5));
    centers.push({
      pos: [last.position[0], last.position[1] + lastR, last.position[2]],
      r: lastR * 1.06,
    });

    for (let i = 0; i < centers.length - 1; i++) {
      const a = centers[i];
      const b = centers[i + 1];
      const dx = b.pos[0] - a.pos[0];
      const dy = b.pos[1] - a.pos[1];
      const dz = b.pos[2] - a.pos[2];
      const len = detHypot(dx, dy, dz);
      if (len < 1e-4) continue;
      const dir: Vec3Tuple = [dx / len, dy / len, dz / len];
      // Build orthonormal (u, v) perpendicular to dir
      const ref: Vec3Tuple = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      const ux = dir[1] * ref[2] - dir[2] * ref[1];
      const uy = dir[2] * ref[0] - dir[0] * ref[2];
      const uz = dir[0] * ref[1] - dir[1] * ref[0];
      const uLen = detHypot(ux, uy, uz) || 1;
      const u: Vec3Tuple = [ux / uLen, uy / uLen, uz / uLen];
      const v: Vec3Tuple = [
        dir[1] * u[2] - dir[2] * u[1],
        dir[2] * u[0] - dir[0] * u[2],
        dir[0] * u[1] - dir[1] * u[0],
      ];
      const r = Math.max(a.r, b.r);
      tubeSegs.push({
        p0: a.pos,
        dir,
        len,
        u,
        v,
        r,
        minX: Math.min(a.pos[0], b.pos[0]) - r - 0.1,
        maxX: Math.max(a.pos[0], b.pos[0]) + r + 0.1,
        minY: Math.min(a.pos[1], b.pos[1]) - r - 0.1,
        maxY: Math.max(a.pos[1], b.pos[1]) + r + 0.1,
        minZ: Math.min(a.pos[2], b.pos[2]) - r - 0.1,
        maxZ: Math.max(a.pos[2], b.pos[2]) + r + 0.1,
      });
    }
  }

  if (tubeSegs.length === 0) return skirts;

  const SIDES = 10;
  const cosApothem = detCos(Math.PI / SIDES);
  const split3D = (
    poly: Vec3Tuple[],
    origin: Vec3Tuple,
    nx: number,
    ny: number,
    nz: number,
    dist: number
  ): { outside: Vec3Tuple[]; inside: Vec3Tuple[] } => {
    const outside: Vec3Tuple[] = [];
    const inside: Vec3Tuple[] = [];
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      const da =
        (a[0] - origin[0]) * nx +
        (a[1] - origin[1]) * ny +
        (a[2] - origin[2]) * nz -
        dist;
      const db =
        (b[0] - origin[0]) * nx +
        (b[1] - origin[1]) * ny +
        (b[2] - origin[2]) * nz -
        dist;
      const aOut = da >= -1e-6;
      const bOut = db >= -1e-6;
      if (aOut) outside.push(a);
      else inside.push(a);
      if (aOut !== bOut) {
        const denom = da - db;
        const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
        const inter: Vec3Tuple = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ];
        outside.push(inter);
        inside.push(inter);
      }
    }
    return { outside, inside };
  };

  let current = skirts;
  for (const seg of tubeSegs) {
    const next: PhysicsTriangle[] = [];
    const apothem = seg.r * cosApothem;
    const planes: Array<[number, number, number]> = [];
    for (let k = 0; k < SIDES; k++) {
      const a = ((k + 0.5) / SIDES) * Math.PI * 2;
      const ca = detCos(a);
      const sa = detSin(a);
      planes.push([
        seg.u[0] * ca + seg.v[0] * sa,
        seg.u[1] * ca + seg.v[1] * sa,
        seg.u[2] * ca + seg.v[2] * sa,
      ]);
    }

    for (const tri of current) {
      const tMinX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
      const tMaxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
      const tMinY = Math.min(tri.a[1], tri.b[1], tri.c[1]);
      const tMaxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      const tMinZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
      const tMaxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
      if (
        tMaxX < seg.minX ||
        tMinX > seg.maxX ||
        tMaxY < seg.minY ||
        tMinY > seg.maxY ||
        tMaxZ < seg.minZ ||
        tMinZ > seg.maxZ
      ) {
        next.push(tri);
        continue;
      }

      // Check axial intersection of the tube segment with this triangle's plane
      const denom =
        tri.normal[0] * seg.dir[0] +
        tri.normal[1] * seg.dir[1] +
        tri.normal[2] * seg.dir[2];
      if (Math.abs(denom) < 0.12) {
        next.push(tri);
        continue;
      }
      const num =
        (tri.a[0] - seg.p0[0]) * tri.normal[0] +
        (tri.a[1] - seg.p0[1]) * tri.normal[1] +
        (tri.a[2] - seg.p0[2]) * tri.normal[2];
      const tHit = num / denom;
      if (tHit < -0.18 || tHit > seg.len + 0.18) {
        next.push(tri);
        continue;
      }

      let remaining: Vec3Tuple[] = [tri.a, tri.b, tri.c];
      const keptPieces: Vec3Tuple[][] = [];
      for (const [nx, ny, nz] of planes) {
        if (remaining.length < 3) break;
        const { outside, inside } = split3D(
          remaining,
          seg.p0,
          nx,
          ny,
          nz,
          apothem
        );
        if (outside.length >= 3) keptPieces.push(outside);
        remaining = inside;
      }

      if (remaining.length < 3) {
        // Did not intersect the hollow cylinder interior at all
        next.push(tri);
        continue;
      }

      for (const poly of keptPieces) {
        for (let k = 1; k + 1 < poly.length; k++) {
          const a = poly[0];
          const b = poly[k];
          const c = poly[k + 1];
          const e1x = b[0] - a[0];
          const e1y = b[1] - a[1];
          const e1z = b[2] - a[2];
          const e2x = c[0] - a[0];
          const e2y = c[1] - a[1];
          const e2z = c[2] - a[2];
          const crx = e1y * e2z - e1z * e2y;
          const cry = e1z * e2x - e1x * e2z;
          const crz = e1x * e2y - e1y * e2x;
          if (detHypot(crx, cry, crz) < 1e-6) continue;
          next.push({
            a,
            b,
            c,
            normal: [...tri.normal],
            material: tri.material,
            smoothSeam: tri.smoothSeam,
            ...(tri.smoothGroup ? { smoothGroup: tri.smoothGroup } : {}),
            ...(tri.boostDirection
              ? { boostDirection: tri.boostDirection }
              : {}),
            ...(tri.nonWalkable ? { nonWalkable: true } : {}),
            ...(tri.walkableBase ? { walkableBase: true } : {}),
            ...(tri.offCourse ? { offCourse: true } : {}),
            ...(tri.customColor ? { customColor: tri.customColor } : {}),
            ...(tri.customRestitution !== undefined
              ? { customRestitution: tri.customRestitution }
              : {}),
            ...(tri.customFriction !== undefined
              ? { customFriction: tri.customFriction }
              : {}),
          });
        }
      }
    }
    current = next;
  }

  return current;
}

interface CompiledMotionRootInfo {
  id: string;
  parentOwnerId?: string;
  motion: MotionPath;
  basePose: EvaluatedMotionPose;
  /** All descendant IDs under this root (including nested animated sub-roots). */
  memberIds: Set<string>;
  /** Direct non-sub-animated member IDs whose geometry belongs to this assembly. */
  directMemberIds: Set<string>;
}

/**
 * Finds all active keyframe motion-path roots in a hole (solids, groups, pieces,
 * splines, polygons, obstacles, props, bumpers) and recursively collects all
 * descendant group members AND anchored children (`anchorId`) that move with them.
 */
function collectHoleMotionRoots(hole: HoleDefinition): {
  motionRoots: CompiledMotionRootInfo[];
  animatedIds: Set<string>;
} {
  const candidates: Array<{
    id: string;
    motion: MotionPath;
    basePose: EvaluatedMotionPose;
  }> = [];

  for (const g of hole.groups ?? []) {
    if (hasActiveMotionPath(g.motion)) {
      candidates.push({
        id: g.id,
        motion: g.motion,
        basePose: {
          position: [...g.position],
          rotation: [g.yawDeg ?? 0, g.pitchDeg ?? 0, g.rollDeg ?? 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const s of hole.solids ?? []) {
    if (hasActiveMotionPath(s.motion)) {
      candidates.push({
        id: s.id,
        motion: s.motion,
        basePose: {
          position: [...s.position],
          rotation: [s.yawDeg ?? 0, s.pitchDeg ?? 0, s.rollDeg ?? 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const p of hole.pieces) {
    if (hasActiveMotionPath(p.motion)) {
      candidates.push({
        id: p.id,
        motion: p.motion,
        basePose: {
          position: [...p.position],
          rotation: [p.yawDeg ?? 0, 0, 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const sp of hole.splines) {
    if (hasActiveMotionPath(sp.motion) && sp.points.length > 0) {
      const basePos: Vec3Tuple = sp.pivot
        ? [...sp.pivot]
        : [...sp.points[0].position];
      candidates.push({
        id: sp.id,
        motion: sp.motion,
        basePose: {
          position: basePos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const poly of hole.polygons) {
    if (hasActiveMotionPath(poly.motion)) {
      const basePos: Vec3Tuple = poly.pivot
        ? [
            poly.position[0] + poly.pivot[0],
            poly.position[1] + poly.pivot[1],
            poly.position[2] + poly.pivot[2],
          ]
        : [...poly.position];
      candidates.push({
        id: poly.id,
        motion: poly.motion,
        basePose: {
          position: basePos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const obs of hole.obstacles) {
    if (hasActiveMotionPath(obs.motion)) {
      candidates.push({
        id: obs.id,
        motion: obs.motion,
        basePose: {
          position: [...obs.position],
          rotation: [obs.yawDeg ?? 0, obs.pitchDeg ?? 0, obs.rollDeg ?? 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const pr of hole.props) {
    if (hasActiveMotionPath(pr.motion)) {
      candidates.push({
        id: pr.id,
        motion: pr.motion,
        basePose: {
          position: [...pr.position],
          rotation: [pr.yawDeg ?? 0, pr.pitchDeg ?? 0, pr.rollDeg ?? 0],
          scale: [1, 1, 1],
        },
      });
    }
  }
  for (const bm of hole.bumpers ?? []) {
    if (hasActiveMotionPath(bm.motion) && bm.points.length > 0) {
      const basePos: Vec3Tuple = bm.pivot ? [...bm.pivot] : [...bm.points[0]];
      candidates.push({
        id: bm.id,
        motion: bm.motion,
        basePose: {
          position: basePos,
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
      });
    }
  }

  if (candidates.length === 0) {
    return { motionRoots: [], animatedIds: new Set<string>() };
  }

  // Build parent->anchored-children adjacency map + group lookup
  const groupById = new Map<string, NonNullable<HoleDefinition['groups']>[number]>();
  for (const g of hole.groups ?? []) groupById.set(g.id, g);

  const anchoredChildren = new Map<string, string[]>();
  const addAnchorLink = (childId: string, parentId?: string) => {
    if (!parentId) return;
    let list = anchoredChildren.get(parentId);
    if (!list) {
      list = [];
      anchoredChildren.set(parentId, list);
    }
    list.push(childId);
  };
  for (const g of hole.groups ?? []) addAnchorLink(g.id, g.anchorId);
  for (const s of hole.solids ?? []) addAnchorLink(s.id, s.anchorId);
  for (const p of hole.pieces) addAnchorLink(p.id, p.anchorId);
  for (const sp of hole.splines) addAnchorLink(sp.id, sp.anchorId);
  for (const poly of hole.polygons) addAnchorLink(poly.id, poly.anchorId);
  for (const obs of hole.obstacles) addAnchorLink(obs.id, obs.anchorId);
  for (const pr of hole.props) addAnchorLink(pr.id, pr.anchorId);
  for (const bm of hole.bumpers ?? []) addAnchorLink(bm.id, bm.anchorId);

  const expandMembers = (rootId: string): Set<string> => {
    const members = new Set<string>();
    const queue = [rootId];
    while (queue.length > 0) {
      const cur = queue.pop()!;
      if (members.has(cur)) continue;
      members.add(cur);
      const grp = groupById.get(cur);
      if (grp) {
        for (const m of grp.memberIds) {
          if (!members.has(m)) queue.push(m);
        }
      }
      const children = anchoredChildren.get(cur);
      if (children) {
        for (const c of children) {
          if (!members.has(c)) queue.push(c);
        }
      }
    }
    return members;
  };

  const expanded = candidates.map((c) => ({
    ...c,
    memberIds: expandMembers(c.id),
  }));

  // Preserve nested articulated motion roots! For each animated root, find its
  // nearest enclosing animated ancestor (smallest superset containing `cand.id`)
  // and subtract nested animated sub-roots from `directMemberIds` so every entity
  // belongs to exactly one assembly while inheriting parent motion hierarchically.
  const parentMap = new Map<string, string>();
  const childrenByParent = new Map<string, number[]>();
  for (let i = 0; i < expanded.length; i++) {
    const cand = expanded[i];
    let bestParentIdx = -1;
    let bestParentSize = Infinity;
    for (let j = 0; j < expanded.length; j++) {
      if (i === j) continue;
      const other = expanded[j];
      if (!other.memberIds.has(cand.id)) continue;
      // Tie-break cycles safely: strictly larger superset, or lower index if identical
      if (
        other.memberIds.size < bestParentSize &&
        (other.memberIds.size > cand.memberIds.size || j < i)
      ) {
        bestParentSize = other.memberIds.size;
        bestParentIdx = j;
      }
    }
    if (bestParentIdx >= 0) {
      const parentId = expanded[bestParentIdx].id;
      parentMap.set(cand.id, parentId);
      let list = childrenByParent.get(parentId);
      if (!list) {
        list = [];
        childrenByParent.set(parentId, list);
      }
      list.push(i);
    }
  }

  // Topological order (parents before children) so hierarchical matrix composition
  // runs in a single linear pass in MovingObstaclePhysics.
  const motionRoots: CompiledMotionRootInfo[] = [];
  const animatedIds = new Set<string>();
  const visited = new Set<number>();
  const emitSubtree = (idx: number): void => {
    if (visited.has(idx)) return;
    visited.add(idx);
    const cand = expanded[idx];
    const childIndices = childrenByParent.get(cand.id) ?? [];
    const directMemberIds = new Set<string>(cand.memberIds);
    for (const cIdx of childIndices) {
      for (const subId of expanded[cIdx].memberIds) {
        directMemberIds.delete(subId);
      }
    }
    const parentOwnerId = parentMap.get(cand.id);
    motionRoots.push({
      ...cand,
      ...(parentOwnerId ? { parentOwnerId } : {}),
      directMemberIds,
    });
    for (const id of cand.memberIds) animatedIds.add(id);
    for (const cIdx of childIndices) {
      emitSubtree(cIdx);
    }
  };
  for (let i = 0; i < expanded.length; i++) {
    if (!parentMap.has(expanded[i].id)) {
      emitSubtree(i);
    }
  }
  for (let i = 0; i < expanded.length; i++) {
    emitSubtree(i);
  }

  return { motionRoots, animatedIds };
}

function filterStaticHoleEntities(
  hole: HoleDefinition,
  animatedIds: ReadonlySet<string>
): HoleDefinition {
  return {
    ...hole,
    pieces: hole.pieces.filter((p) => !animatedIds.has(p.id)),
    splines: hole.splines.filter((s) => !animatedIds.has(s.id)),
    polygons: hole.polygons.filter((p) => !animatedIds.has(p.id)),
    obstacles: hole.obstacles.filter((o) => !animatedIds.has(o.id)),
    props: hole.props.filter((p) => !animatedIds.has(p.id)),
    solids: (hole.solids ?? []).filter((s) => !animatedIds.has(s.id)),
    bumpers: (hole.bumpers ?? []).filter((b) => !animatedIds.has(b.id)),
  };
}

function inverseTransformTriangles(
  triangles: readonly PhysicsTriangle[],
  invMat: THREE.Matrix4
): PhysicsTriangle[] {
  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const n = new THREE.Vector3();
  const out: PhysicsTriangle[] = [];
  for (const t of triangles) {
    va.set(t.a[0], t.a[1], t.a[2]).applyMatrix4(invMat);
    vb.set(t.b[0], t.b[1], t.b[2]).applyMatrix4(invMat);
    vc.set(t.c[0], t.c[1], t.c[2]).applyMatrix4(invMat);
    ab.subVectors(vb, va);
    ac.subVectors(vc, va);
    n.crossVectors(ab, ac);
    const len = n.length();
    if (len < 1e-8) continue;
    n.divideScalar(len);
    out.push({
      ...t,
      a: [va.x, va.y, va.z],
      b: [vb.x, vb.y, vb.z],
      c: [vc.x, vc.y, vc.z],
      normal: [n.x, n.y, n.z],
    });
  }
  return out;
}

function buildMotionAssemblies(
  rawHole: HoleDefinition,
  motionRoots: readonly CompiledMotionRootInfo[],
  materials: MaterialLibrary
): {
  specs: AnimatedMotionAssemblySpec[];
  visuals: AnimatedMotionAssemblyVisual[];
} {
  const specs: AnimatedMotionAssemblySpec[] = [];
  const visuals: AnimatedMotionAssemblyVisual[] = [];
  const baseElems = new Float64Array(16);

  for (const root of motionRoots) {
    const worldSurfTris: PhysicsTriangle[] = [];
    const worldSkirtTris: PhysicsTriangle[] = [];
    const propObjs: THREE.Object3D[] = [];

    const owned = root.directMemberIds;
    for (const s of rawHole.solids ?? []) {
      if (owned.has(s.id)) {
        const startIdx = worldSurfTris.length;
        worldSurfTris.push(...buildSolidTriangles(s));
        tagTrianglesOwner(worldSurfTris, { kind: 'solid', id: s.id }, startIdx);
      }
    }
    for (const p of rawHole.pieces) {
      if (!owned.has(p.id)) continue;
      const built = buildModularPiece(p);
      const sStart = worldSurfTris.length;
      const kStart = worldSkirtTris.length;
      worldSurfTris.push(...built.surfaceTriangles);
      worldSkirtTris.push(...built.skirtTriangles);
      tagTrianglesOwner(worldSurfTris, { kind: 'piece', id: p.id }, sStart);
      tagTrianglesOwner(worldSkirtTris, { kind: 'piece', id: p.id }, kStart);
      if (p.color) {
        tagTrianglesColor(worldSurfTris, p.color, sStart);
        if ((p.surface ?? 'fairway') !== 'fairway') {
          tagTrianglesColor(worldSkirtTris, p.color, kStart);
        }
      }
    }
    for (const sp of rawHole.splines) {
      if (!owned.has(sp.id)) continue;
      const built = buildSplineTrack(sp);
      const sStart = worldSurfTris.length;
      const kStart = worldSkirtTris.length;
      worldSurfTris.push(...built.surfaceTriangles);
      worldSkirtTris.push(...built.skirtTriangles);
      tagTrianglesOwner(worldSurfTris, { kind: 'spline', id: sp.id }, sStart);
      tagTrianglesOwner(worldSkirtTris, { kind: 'spline', id: sp.id }, kStart);
      if (sp.color) {
        tagTrianglesColor(worldSurfTris, sp.color, sStart);
        if ((sp.surface ?? 'fairway') !== 'fairway') {
          tagTrianglesColor(worldSkirtTris, sp.color, kStart);
        }
      }
    }
    for (const poly of rawHole.polygons) {
      if (!owned.has(poly.id)) continue;
      const built = buildPolygonSurface(poly);
      const sStart = worldSurfTris.length;
      const kStart = worldSkirtTris.length;
      worldSurfTris.push(...built.surfaceTriangles);
      worldSkirtTris.push(...built.skirtTriangles);
      tagTrianglesOwner(worldSurfTris, { kind: 'polygon', id: poly.id }, sStart);
      tagTrianglesOwner(worldSkirtTris, { kind: 'polygon', id: poly.id }, kStart);
      if (poly.color) {
        tagTrianglesColor(worldSurfTris, poly.color, sStart);
        if (poly.surface !== 'fairway') {
          tagTrianglesColor(worldSkirtTris, poly.color, kStart);
        }
      }
    }
    const memberBumpers = (rawHole.bumpers ?? []).filter((bm) =>
      owned.has(bm.id)
    );
    if (memberBumpers.length > 0) {
      buildAutoJoinedBumpers(worldSurfTris, memberBumpers);
    }
    for (const obs of rawHole.obstacles) {
      if (!owned.has(obs.id)) continue;
      const sStart = worldSurfTris.length;
      appendObstacleTriangles(obs, worldSurfTris);
      tagTrianglesOwner(worldSurfTris, { kind: 'obstacle', id: obs.id }, sStart);
      tagTrianglesColor(worldSurfTris, obs.color, sStart);
    }
    for (const prop of rawHole.props) {
      if (!owned.has(prop.id)) continue;
      const obj = buildPropObject(prop);
      obj.userData.designerOwner = { kind: 'prop', id: prop.id };
      propObjs.push(obj);
      const colliderMat = getPropColliderMaterial(prop.kind);
      if (colliderMat) {
        const sStart = worldSurfTris.length;
        extractObjectColliderTriangles(
          obj,
          colliderMat,
          worldSurfTris,
          prop.walkable === false
        );
        tagTrianglesOwner(worldSurfTris, { kind: 'prop', id: prop.id }, sStart);
      }
    }

    writePoseMatrix(root.basePose, baseElems);
    const baseMat = new THREE.Matrix4().fromArray(baseElems);
    const invBaseMat = baseMat.clone().invert();

    const localSurfTris = inverseTransformTriangles(worldSurfTris, invBaseMat);
    const localSkirtTris = inverseTransformTriangles(worldSkirtTris, invBaseMat);
    const localColliderTris: PhysicsTriangle[] = [
      ...localSurfTris,
      ...localSkirtTris.map((t) => ({ ...t, material: 'stone' as const })),
    ];

    const visualPivot = new THREE.Group();
    visualPivot.name = `motion:${root.id}`;
    const disposables: Array<{ dispose(): void }> = [];

    // Batch local-space surface triangles cleanly into minimum draw calls
    const buckets = new Map<SurfaceMaterialId, PhysicsTriangle[]>();
    const coloredSolidTris: PhysicsTriangle[] = [];
    const plainLocalSkirtTris: PhysicsTriangle[] = [];
    for (const t of localSurfTris) {
      if (t.customColor && t.material !== 'fairway' && t.material !== 'water') {
        coloredSolidTris.push(t);
        continue;
      }
      let list = buckets.get(t.material);
      if (!list) {
        list = [];
        buckets.set(t.material, list);
      }
      list.push(t);
    }
    for (const t of localSkirtTris) {
      if (t.customColor) {
        coloredSolidTris.push(t);
      } else {
        plainLocalSkirtTris.push(t);
      }
    }
    for (const [matId, tris] of buckets.entries()) {
      const uvScale = matId === 'fairway' ? 1 : matId === 'boost' ? 2 : 0;
      const geo = buildBufferGeometryFromTriangles(
        tris,
        matId === 'fairway',
        uvScale,
        false,
        matId === 'water' ? SURFACE_PALETTE.water.color : undefined
      );
      attachFaceOwners(geo, tris);
      disposables.push(geo);
      const mesh = new THREE.Mesh(geo, materials.surfaces[matId]);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      visualPivot.add(mesh);
    }
    if (coloredSolidTris.length > 0) {
      const geo = buildColoredSolidsGeometry(coloredSolidTris);
      attachFaceOwners(geo, coloredSolidTris);
      disposables.push(geo);
      const mesh = new THREE.Mesh(geo, materials.solids);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      visualPivot.add(mesh);
    }
    if (plainLocalSkirtTris.length > 0) {
      const geo = buildBufferGeometryFromTriangles(plainLocalSkirtTris);
      attachFaceOwners(geo, plainLocalSkirtTris);
      disposables.push(geo);
      const mesh = new THREE.Mesh(geo, materials.skirt);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      visualPivot.add(mesh);
    }
    if (propObjs.length > 0) {
      // Wrap world-positioned prop objects in an inverse-base container so visualPivot moves them in lockstep!
      const propHolder = new THREE.Group();
      propHolder.matrixAutoUpdate = false;
      propHolder.matrix.copy(invBaseMat);
      for (const obj of propObjs) {
        propHolder.add(obj);
      }
      visualPivot.add(propHolder);
    }

    specs.push({
      ownerId: root.id,
      ...(root.parentOwnerId ? { parentOwnerId: root.parentOwnerId } : {}),
      motion: root.motion,
      basePose: root.basePose,
      localTriangles: localColliderTris,
    });
    visuals.push({
      ownerId: root.id,
      ...(root.parentOwnerId ? { parentOwnerId: root.parentOwnerId } : {}),
      motion: root.motion,
      basePose: root.basePose,
      visualPivot,
      disposables,
    });
  }

  return { specs, visuals };
}

/**
 * Compiles a HoleDefinition (whether Clubhouse, built-in course, or Course Designer)
 * into batched Three.js render meshes AND unified deterministic physics triangles.
 */
export function compileHole(
  rawHole: HoleDefinition,
  terrainColorHex = '#7c624c',
  groundColorHex?: string,
  cache?: HoleCompileCache
): CompiledHole {
  const { motionRoots, animatedIds } = collectHoleMotionRoots(rawHole);
  const hole: HoleDefinition =
    animatedIds.size > 0
      ? filterStaticHoleEntities(rawHole, animatedIds)
      : rawHole;
  const materials = createMaterialLibrary(terrainColorHex, groundColorHex);
  const renderGroup = new THREE.Group();
  renderGroup.name = `hole:${hole.id}`;

  if (cache) {
    cache.syncHoleId(hole.id);
  }

  const cacheStats: CompiledHoleCacheStats = {
    hitTerrainWater: false,
    hitPreObstacle: false,
    hitPreCup: false,
    hitPostCup: false,
    rebuiltEntities: 0,
    cachedEntities: 0,
    waterChanged: true,
  };

  const staticObstacles = hole.obstacles;
  const preObstacleKey = cache
    ? JSON.stringify({
        oobMinY: hole.oobMinY,
        pieces: hole.pieces,
        splines: hole.splines,
        polygons: hole.polygons,
        bumpers: hole.bumpers ?? [],
        wallOpenings: hole.wallOpenings ?? [],
        elevationNodes: hole.elevationNodes ?? [],
      })
    : '';
  const preCupKey = cache
    ? `${preObstacleKey}|obs:${JSON.stringify(staticObstacles)}|solids:${JSON.stringify(hole.solids ?? [])}`
    : '';
  const postCupKey = cache
    ? `${preCupKey}|cups:${JSON.stringify(hole.cups)}|tee:${JSON.stringify(hole.tee)}`
    : '';

  const holeElevNodes = hole.elevationNodes ?? [];

  let sockets: PieceSocket[] = [];
  let waterVisuals: CompiledWaterVisuals = {
    foamTriangles: [],
    flowingWaterTriangles: [],
    waterfalls: [],
    audioSources: [],
    flowPaths: [],
    lavaPonds: [],
  };
  let cutTriangles: PhysicsTriangle[] = [];
  let cutSkirtTriangles: PhysicsTriangle[] = [];
  let skirtColliderTriangles: PhysicsTriangle[] = [];
  let cliffEdgeTriangles: PhysicsTriangle[] = [];
  let sampledCups: Array<{
    cup: CupDefinition;
    pos: Vec3Tuple;
    normal: Vec3Tuple;
  }> = [];
  let pipeHoleVisuals: Array<{
    pos: Vec3Tuple;
    normal: Vec3Tuple;
    radius: number;
  }> = [];
  let teePos: Vec3Tuple = [...hole.tee.position];
  let teeVertices: Float32Array | null = null;
  let cachedPostCupRef: CachedPostCupLayer | null = null;

  if (cache && cache.postCup && cache.postCup.key === postCupKey) {
    // Tier 3 HIT: Only props, moving obstacles, or non-geometry metadata changed!
    // Reuse both static triangles AND already-built GPU BufferGeometries zero-copy!
    cacheStats.hitTerrainWater = true;
    cacheStats.hitPreObstacle = true;
    cacheStats.hitPreCup = true;
    cacheStats.hitPostCup = true;
    cacheStats.waterChanged = false;
    cachedPostCupRef = cache.postCup;
    cutTriangles = cache.postCup.cutTriangles;
    cutSkirtTriangles = cache.postCup.cutSkirtTriangles;
    skirtColliderTriangles = cache.postCup.skirtColliderTriangles;
    cliffEdgeTriangles = cache.postCup.cliffEdgeTriangles;
    sampledCups = cache.postCup.sampledCups;
    pipeHoleVisuals = cache.postCup.pipeHoleVisuals;
    teePos = cache.postCup.teePos;
    teeVertices = cache.postCup.teeVertices;
    sockets = cache.postCup.sockets;
    waterVisuals = cache.postCup.waterVisuals;
  } else {
    let workTriangles: PhysicsTriangle[] = [];
    let skirtTriangles: PhysicsTriangle[] = [];

    if (cache && cache.preCup && cache.preCup.key === preCupKey) {
      // Tier 2b HIT: Only cups or tee moved!
      cacheStats.hitTerrainWater = true;
      cacheStats.hitPreObstacle = true;
      cacheStats.hitPreCup = true;
      cacheStats.waterChanged = false;
      workTriangles = cache.preCup.workTriangles;
      skirtTriangles = cache.preCup.skirtTriangles;
      cliffEdgeTriangles = cache.preCup.cliffEdgeTriangles;
      sockets = cache.preCup.sockets;
      waterVisuals = cache.preCup.waterVisuals;
    } else {
      if (cache && cache.preObstacle && cache.preObstacle.key === preObstacleKey) {
        // Tier 2a HIT: Only static obstacles changed!
        cacheStats.hitTerrainWater = true;
        cacheStats.hitPreObstacle = true;
        cacheStats.waterChanged = false;
        workTriangles = cloneTriList(cache.preObstacle.workTriangles);
        skirtTriangles = cache.preObstacle.skirtTriangles;
        cliffEdgeTriangles = cache.preObstacle.cliffEdgeTriangles;
        sockets = cache.preObstacle.sockets;
        waterVisuals = cache.preObstacle.waterVisuals;
      } else {
        // Rebuild playable & (if needed) water/terrain layers using Tier 0 + Tier 1 caches!
        const staticTriangles: PhysicsTriangle[] = [];
        const allCurbSegments: CurbSegment[] = [];
        const openEnds: OpenTrackEnd[] = [];
        const ownerTriangles = new Map<string, PhysicsTriangle[]>();
        const ownerSkirts = new Map<string, PhysicsTriangle[]>();
        const activeEntityIds = new Set<string>();

        const getOrBuildPiece = (piece: HoleDefinition['pieces'][number]) => {
          activeEntityIds.add(piece.id);
          if (!cache) {
            return buildModularPiece(piece, { deferCurbs: true });
          }
          const sig = `piece:${JSON.stringify(piece)}`;
          const cached = cache.entityBase.get(piece.id);
          if (cached && cached.sig === sig) {
            cacheStats.cachedEntities++;
            return cached;
          }
          cacheStats.rebuiltEntities++;
          const built = buildModularPiece(piece, { deferCurbs: true });
          const entry: CachedEntityBuild = {
            sig,
            surfaceTriangles: built.surfaceTriangles,
            skirtTriangles: built.skirtTriangles,
            cliffEdgeTriangles: [],
            curbSegments: built.curbSegments,
            sockets: built.sockets,
          };
          cache.entityBase.set(piece.id, entry);
          return entry;
        };

        const getOrBuildSpline = (spline: HoleDefinition['splines'][number]) => {
          activeEntityIds.add(spline.id);
          if (!cache) {
            return buildSplineTrack(spline, { deferCurbs: true });
          }
          const sig = `spline:${JSON.stringify(spline)}`;
          const cached = cache.entityBase.get(spline.id);
          if (cached && cached.sig === sig) {
            cacheStats.cachedEntities++;
            return cached;
          }
          cacheStats.rebuiltEntities++;
          const built = buildSplineTrack(spline, { deferCurbs: true });
          const entry: CachedEntityBuild = {
            sig,
            surfaceTriangles: built.surfaceTriangles,
            skirtTriangles: built.skirtTriangles,
            cliffEdgeTriangles: built.cliffEdgeTriangles ?? [],
            curbSegments: built.curbSegments,
            sockets: [],
          };
          cache.entityBase.set(spline.id, entry);
          return entry;
        };

        const getOrBuildPolygon = (
          poly: PolygonSurface,
          forceSubdivide: boolean
        ) => {
          activeEntityIds.add(poly.id);
          if (!cache) {
            return buildPolygonSurface(poly, {
              deferCurbs: true,
              forceSubdivide,
            });
          }
          const sig = `poly:${forceSubdivide ? '1' : '0'}:${JSON.stringify(poly)}`;
          const cached = cache.entityBase.get(poly.id);
          if (cached && cached.sig === sig) {
            cacheStats.cachedEntities++;
            return cached;
          }
          cacheStats.rebuiltEntities++;
          const built = buildPolygonSurface(poly, {
            deferCurbs: true,
            forceSubdivide,
          });
          const entry: CachedEntityBuild = {
            sig,
            surfaceTriangles: built.surfaceTriangles,
            skirtTriangles: built.skirtTriangles,
            cliffEdgeTriangles: built.cliffEdgeTriangles ?? [],
            curbSegments: built.curbSegments,
            sockets: [],
          };
          cache.entityBase.set(poly.id, entry);
          return entry;
        };

  interface BankEndpointInfo {
    ownerId: string;
    piece?: HoleDefinition['pieces'][number];
    endKind: 'entry' | 'exit' | 'spline';
    position: Vec3Tuple;
    /** Unit XZ vector pointing to the track's left side when facing forward */
    leftDir: [number, number];
    /** Unit XZ vector pointing outward away from the track body */
    outDir: [number, number];
    /** Canonical left-side-up bank angle (rad) */
    leftBankRad: number;
    /** True when the author explicitly locked startBankDeg or endBankDeg on this end */
    explicitBank: boolean;
    isOpen: boolean;
    isClosedRing: boolean;
  }
  const bankEndpoints: BankEndpointInfo[] = [];

  const makeOpenEnd = (
    ownerId: string,
    center: Vec3Tuple,
    outDir: [number, number],
    width: number,
    hasLeftWall: boolean,
    hasRightWall: boolean,
    surface: SurfaceMaterialId,
    bumperMaterial: SurfaceMaterialId,
    thickness: number,
    isFlat: boolean,
    bumperWidth = 0.08,
    bumperHeight = 0.12
  ): OpenTrackEnd => {
    const hw = width * 0.5;
    const lx = outDir[1];
    const lz = -outDir[0];
    return {
      ownerId,
      center: [...center],
      outDir,
      width,
      leftPt: [center[0] + lx * hw, center[1], center[2] + lz * hw],
      rightPt: [center[0] - lx * hw, center[1], center[2] - lz * hw],
      hasLeftWall,
      hasRightWall,
      surface,
      bumperMaterial,
      bumperWidth,
      bumperHeight,
      thickness,
      isFlat,
    };
  };

  const ownerSurfaceMeta = new Map<string, OwnerSurfaceMeta>();
  const pitchedPieceIds = new Set<string>();
  const walkwayConnectorPieces: HoleDefinition['pieces'][number][] = [];

  for (const piece of hole.pieces) {
    const built = getOrBuildPiece(piece);
    sockets.push(...built.sockets);
    if (piece.kind === 'walkway_connector') {
      // Compile pedestrian walkway connectors after sculpted terrain, dirt paths & greens
      // so auto-railings & support pillars sample real terrain and neighboring walkways!
      walkwayConnectorPieces.push(piece);
      continue;
    }
    ownerTriangles.set(piece.id, cloneTriList(built.surfaceTriangles));
    ownerSkirts.set(piece.id, cloneTriList(built.skirtTriangles));
    ownerSurfaceMeta.set(piece.id, {
      surface: piece.surface ?? 'fairway',
      thickness: piece.thickness ?? 0.35,
      bumperMaterial: piece.bumperMaterial ?? 'wood_bumper',
      bumperWidth: piece.bumperWidth ?? 0.08,
      bumperHeight: piece.bumperHeight ?? 0.12,
    });
    for (const seg of cloneCurbList(built.curbSegments)) {
      seg.ownerId = piece.id;
      allCurbSegments.push(seg);
    }

    if (piece.kind !== 'green_pad') {
      const surface = piece.surface ?? 'fairway';
      const bumperMat = piece.bumperMaterial ?? 'wood_bumper';
      const bumperWidth = piece.bumperWidth ?? 0.08;
      const bumperHeight = piece.bumperHeight ?? 0.12;
      const thickness = piece.thickness ?? 0.35;
      const rawAngle = piece.angleDeg ?? (piece.kind === 'curve' ? 90 : 0);
      const effEntryAngle = piece.entryAngleDeg ?? 0;
      const effExitAngle = piece.exitAngleDeg ?? 0;
      const isPitched =
        Math.abs(effEntryAngle) > 0.5 || Math.abs(effExitAngle) > 0.5;
      if (isPitched) {
        pitchedPieceIds.add(piece.id);
      }
      const normPitchDeg = (deg: number): number => {
        let m = ((deg % 360) + 360) % 360;
        if (m > 180) m -= 360;
        return m;
      };
      const entryNormPitch = Math.abs(normPitchDeg(effEntryAngle));
      const exitNormPitch = Math.abs(normPitchDeg(effExitAngle));
      const entryIsHorizontal = !isPitched || entryNormPitch < 10;
      const exitIsHorizontal = !isPitched || exitNormPitch < 10;
      // Allow any non-vertical/non-inverted end (< 75° pitch) to register an OpenTrackEnd
      // so pitched tracks (e.g. 24° arch hills, 35° ramps) cleanly cut parent walls on join!
      const entryCanJoinWall = !isPitched || entryNormPitch < 75;
      const exitCanJoinWall = !isPitched || exitNormPitch < 75;
      const effDeltaY = piece.deltaY ?? (piece.kind === 'ramp' ? 0.45 : 0);
      const effPeak =
        piece.peakHeight ??
        (piece.kind === 'hill' || piece.slopeProfile === 'hill' ? 0.35 : 0);
      const isFlat =
        !isPitched &&
        Math.abs(piece.skew ?? 0) < 1e-4 &&
        Math.abs(effDeltaY) < 1e-4 &&
        Math.abs(effPeak) < 1e-4 &&
        Math.abs(piece.bankDeg ?? 0) < 0.1;
      const { leftH, rightH, backH, frontH } = resolvePieceRailHeights(piece);
      const hasLeft = leftH > 0.001;
      const hasRight = rightH > 0.001;

      const isClosedRing =
        !isPitched &&
        Math.abs(Math.abs(rawAngle) - 360) < 0.5 &&
        Math.abs(effDeltaY) < 1e-4 &&
        Math.abs(effPeak) < 1e-4;
      const isClosedLoop =
        isPitched &&
        entryIsHorizontal &&
        exitIsHorizontal &&
        Math.abs(effExitAngle - effEntryAngle) >= 350 &&
        Math.abs(piece.skew ?? 0) < 0.1 &&
        Math.abs(effDeltaY) < 0.1;
      const pieceLeftBankRad = getPieceLeftBankRad(piece);
      const entryExplicit = piece.startBankDeg !== undefined;
      const exitExplicit = piece.endBankDeg !== undefined;
      const entryLeftBankRad = entryExplicit
        ? getPieceLeftBankRad(piece, piece.startBankDeg)
        : pieceLeftBankRad;
      const exitLeftBankRad = exitExplicit
        ? getPieceLeftBankRad(piece, piece.endBankDeg)
        : pieceLeftBankRad;

      for (const s of built.sockets) {
        const yawRad = (s.yawDeg * Math.PI) / 180;
        const fwdX = -detSin(yawRad);
        const fwdZ = -detCos(yawRad);
        const leftDir: [number, number] = [-detCos(yawRad), detSin(yawRad)];
        if (s.name === 'entry') {
          const isOpen =
            backH <= 0.001 && entryCanJoinWall && !isClosedRing && !isClosedLoop;
          bankEndpoints.push({
            ownerId: piece.id,
            piece,
            endKind: 'entry',
            position: [...s.position],
            leftDir,
            outDir: [-fwdX, -fwdZ],
            leftBankRad: entryLeftBankRad,
            explicitBank: entryExplicit,
            isOpen,
            isClosedRing,
          });
          if (isOpen) {
            openEnds.push(
              makeOpenEnd(
                piece.id,
                s.position,
                [-fwdX, -fwdZ],
                s.width,
                !isPitched && hasRight,
                !isPitched && hasLeft,
                surface,
                bumperMat,
                isPitched ? 0 : thickness,
                isFlat,
                bumperWidth,
                Math.max(leftH, rightH, bumperHeight)
              )
            );
          }
        } else if (s.name === 'exit') {
          const isOpen =
            frontH <= 0.001 &&
            piece.slopeProfile !== 'launch_quarter' &&
            exitCanJoinWall &&
            !isClosedRing &&
            !isClosedLoop;
          bankEndpoints.push({
            ownerId: piece.id,
            piece,
            endKind: 'exit',
            position: [...s.position],
            leftDir,
            outDir: [fwdX, fwdZ],
            leftBankRad: exitLeftBankRad,
            explicitBank: exitExplicit,
            isOpen,
            isClosedRing,
          });
          if (isOpen) {
            openEnds.push(
              makeOpenEnd(
                piece.id,
                s.position,
                [fwdX, fwdZ],
                s.width,
                !isPitched && hasLeft,
                !isPitched && hasRight,
                surface,
                bumperMat,
                isPitched ? 0 : thickness,
                isFlat,
                bumperWidth,
                Math.max(leftH, rightH, bumperHeight)
              )
            );
          }
        }
      }
    }
  }

  const shapedPipeSplineIds = new Set<string>();
  const ownerCliffEdges = new Map<
    string,
    { triangles: PhysicsTriangle[]; target: 'green' | 'island' }
  >();
  const walkwaySplines: HoleDefinition['splines'][number][] = [];
  const riverSplines: HoleDefinition['splines'][number][] = [];
  for (const spline of hole.splines) {
    const profile = spline.profile ?? 'flat';
    if (profile === 'walkway') {
      // Compile pedestrian walkways after sculpted terrain & greens are built so they
      // auto-detect ground level (draping flush paths/landings) and seat supports on real terrain!
      walkwaySplines.push(spline);
      continue;
    }
    if (profile === 'river') {
      // Compile river/waterfall splines after terrain sculpting & carving!
      riverSplines.push(spline);
      continue;
    }
    if (isPipeSplineProfile(profile)) {
      shapedPipeSplineIds.add(spline.id);
    }
    const built = getOrBuildSpline(spline);
    ownerTriangles.set(spline.id, cloneTriList(built.surfaceTriangles));
    ownerSkirts.set(spline.id, cloneTriList(built.skirtTriangles));
    ownerSurfaceMeta.set(spline.id, {
      surface: spline.surface ?? 'fairway',
      thickness: spline.thickness ?? (profile === 'cliff_ledge' ? 3.6 : 0.35),
      bumperMaterial:
        spline.bumperMaterial ??
        (profile === 'cliff_ledge' || profile === 'tube' ? 'stone' : 'wood_bumper'),
      bumperWidth: spline.bumperWidth ?? 0.08,
      bumperHeight: spline.bumperHeight ?? 0.12,
    });
    if (built.cliffEdgeTriangles && built.cliffEdgeTriangles.length > 0) {
      ownerCliffEdges.set(spline.id, {
        triangles: cloneTriList(built.cliffEdgeTriangles),
        target: 'green',
      });
    }
    for (const seg of cloneCurbList(built.curbSegments)) {
      seg.ownerId = spline.id;
      allCurbSegments.push(seg);
    }

    if (!spline.closed && spline.points.length >= 2) {
      const surface = spline.surface ?? 'fairway';
      const bumperMat =
        spline.bumperMaterial ??
        (profile === 'cliff_ledge' || profile === 'tube' ? 'stone' : 'wood_bumper');
      const bumperWidth = spline.bumperWidth ?? 0.08;
      const bumperHeight = spline.bumperHeight ?? 0.12;
      const thickness =
        spline.thickness ?? (profile === 'cliff_ledge' ? 3.6 : 0.35);
      const isPipe = isPipeSplineProfile(profile);
      const startMouth = resolveSplineMouth(spline, 'start');
      const endMouth = resolveSplineMouth(spline, 'end');
      const p0 = spline.points[0];
      const p1 = spline.points[1];
      const pPrev = spline.points[spline.points.length - 2];
      const pLast = spline.points[spline.points.length - 1];

      if (
        (startMouth === 'shaped' || startMouth === 'ledge') &&
        !(isPipe && spline.entryHole)
      ) {
        const dx = p1.position[0] - p0.position[0];
        const dz = p1.position[2] - p0.position[2];
        const len = detHypot(dx, dz) || 1;
        const startFlat =
          Math.abs(p1.position[1] - p0.position[1]) < 0.005 &&
          Math.abs(p0.bankDeg ?? 0) < 0.1;
        bankEndpoints.push({
          ownerId: spline.id,
          endKind: 'spline',
          position: [...p0.position],
          leftDir: [dz / len, -dx / len],
          outDir: [-dx / len, -dz / len],
          leftBankRad: -(((p0.bankDeg ?? 0) * Math.PI) / 180),
          explicitBank: true,
          isOpen: true,
          isClosedRing: false,
        });
        let startCenter: Vec3Tuple = [...p0.position];
        let startW = p0.width;
        if (isPipe) {
          const span = computePipeMouthSpan(
            p0.width,
            resolveSplinePointFillAngleDeg(spline, p0),
            p0.bankDeg ?? 0,
            startMouth
          );
          // Frame right vector = (-dz/len, 0, dx/len)
          const rx = -dz / len;
          const rz = dx / len;
          startCenter = [
            p0.position[0] + rx * span.centerOffset,
            p0.position[1],
            p0.position[2] + rz * span.centerOffset,
          ];
          startW = span.spanWidth;
        }
        const openEnd = makeOpenEnd(
          spline.id,
          startCenter,
          [-dx / len, -dz / len],
          startW,
          !isPipe && p0.rightBumper !== false,
          !isPipe && p0.leftBumper !== false,
          surface,
          bumperMat,
          isPipe ? 0 : thickness,
          startFlat,
          bumperWidth,
          bumperHeight
        );
        openEnd.splineEnd = 'start';
        openEnd.mouthKind = startMouth;
        openEnd.isPipe = isPipe;
        openEnds.push(openEnd);
      }
      if (endMouth === 'shaped' || endMouth === 'ledge') {
        const dx = pLast.position[0] - pPrev.position[0];
        const dz = pLast.position[2] - pPrev.position[2];
        const len = detHypot(dx, dz) || 1;
        const endFlat =
          Math.abs(pLast.position[1] - pPrev.position[1]) < 0.005 &&
          Math.abs(pLast.bankDeg ?? 0) < 0.1;
        bankEndpoints.push({
          ownerId: spline.id,
          endKind: 'spline',
          position: [...pLast.position],
          leftDir: [dz / len, -dx / len],
          outDir: [dx / len, dz / len],
          leftBankRad: -(((pLast.bankDeg ?? 0) * Math.PI) / 180),
          explicitBank: true,
          isOpen: true,
          isClosedRing: false,
        });
        let endCenter: Vec3Tuple = [...pLast.position];
        let endW = pLast.width;
        if (isPipe) {
          const span = computePipeMouthSpan(
            pLast.width,
            resolveSplinePointFillAngleDeg(spline, pLast),
            pLast.bankDeg ?? 0,
            endMouth
          );
          const rx = -dz / len;
          const rz = dx / len;
          endCenter = [
            pLast.position[0] + rx * span.centerOffset,
            pLast.position[1],
            pLast.position[2] + rz * span.centerOffset,
          ];
          endW = span.spanWidth;
        }
        const openEnd = makeOpenEnd(
          spline.id,
          endCenter,
          [dx / len, dz / len],
          endW,
          !isPipe && pLast.leftBumper !== false,
          !isPipe && pLast.rightBumper !== false,
          surface,
          bumperMat,
          isPipe ? 0 : thickness,
          endFlat,
          bumperWidth,
          bumperHeight
        );
        openEnd.splineEnd = 'end';
        openEnd.mouthKind = endMouth;
        openEnd.isPipe = isPipe;
        openEnds.push(openEnd);
      }
    }
  }

  const flushOverlays: PolygonSurface[] = [];
  const pondPolys: PolygonSurface[] = [];
  const roughPolys: PolygonSurface[] = [];
  const sunkenGreenPolys: PolygonSurface[] = [];
  for (const p of hole.polygons) {
    if (isPondPolygon(p)) {
      pondPolys.push(p);
    } else if (p.surface === 'rough') {
      roughPolys.push(p);
    } else if (
      (p.surface === 'fairway' || p.surface === 'sand' || p.surface === 'ice') &&
      p.position[1] < -0.02
    ) {
      sunkenGreenPolys.push(p);
    }
  }
  const hasSunkenGreens = sunkenGreenPolys.length > 0;
  const needsTerrainCarving =
    riverSplines.length > 0 || hasSunkenGreens || pondPolys.length > 0;

  // Build non-rough / non-pond / non-flush polygons first so we know their exact XZ bounds
  // for checking whether any playable green sits near a pond/river (affecting ground sampling).
  for (const poly of hole.polygons) {
    if (isPondPolygon(poly)) continue;
    if (isFlushSurfaceOverlay(poly)) {
      if (isFlushDirtOverlay(poly)) {
        // Cultivated flush dirt shapes still emit their optional rock-wall / curb borders!
        const builtDirt = getOrBuildPolygon(poly, false);
        for (const seg of cloneCurbList(builtDirt.curbSegments)) {
          seg.ownerId = poly.id;
          allCurbSegments.push(seg);
        }
      }
      flushOverlays.push(poly);
      continue;
    }
    if (poly.surface === 'rough') continue;
    const built = getOrBuildPolygon(poly, false);
    ownerTriangles.set(poly.id, cloneTriList(built.surfaceTriangles));
    ownerSkirts.set(poly.id, cloneTriList(built.skirtTriangles));
    ownerSurfaceMeta.set(poly.id, {
      surface: poly.surface,
      thickness: poly.thickness ?? 0.35,
      bumperMaterial:
        poly.bumperMaterial ??
        (poly.borderStyle === 'rock_wall' ? 'stone' : 'wood_bumper'),
      bumperWidth: poly.bumperWidth ?? 0.08,
      bumperHeight: poly.bumperHeight ?? 0.12,
    });
    if (built.cliffEdgeTriangles && built.cliffEdgeTriangles.length > 0) {
      ownerCliffEdges.set(poly.id, {
        triangles: cloneTriList(built.cliffEdgeTriangles),
        target: 'green',
      });
    }
    for (const seg of cloneCurbList(built.curbSegments)) {
      seg.ownerId = poly.id;
      allCurbSegments.push(seg);
    }
  }

  // Check if Tier 1 (Carved Rough Terrain + Ponds + Rivers + Waterfalls + River Rock Walls)
  // can be reused untouched from the cache!
  const roughHasWalls = roughPolys.some((poly) =>
    poly.vertices.some(
      (v) => resolvePolygonEdgeWallHeight(poly, v) > 0.001
    )
  );
  const waterBoxes = needsTerrainCarving ? estimateWaterFeatureBoxes(hole) : [];
  const nearWaterPlayableSigs: string[] = [];
  if (cache && needsTerrainCarving && waterBoxes.length > 0) {
    const checkNear = (id: string, sig: string) => {
      const tris = ownerTriangles.get(id);
      if (!tris || tris.length === 0) return;
      const box = triListGroundBoxXZ(tris);
      if (!box) return;
      for (let i = 0; i < waterBoxes.length; i++) {
        if (boxesOverlapXZ(box, waterBoxes[i])) {
          nearWaterPlayableSigs.push(sig);
          return;
        }
      }
    };
    for (const piece of hole.pieces) {
      if (piece.kind === 'walkway_connector') continue;
      checkNear(piece.id, JSON.stringify(piece));
    }
    for (const sp of hole.splines) {
      if (sp.profile === 'river' || sp.profile === 'walkway') continue;
      checkNear(sp.id, JSON.stringify(sp));
    }
    for (const poly of hole.polygons) {
      if (poly.surface === 'rough' || isPondPolygon(poly) || isFlushSurfaceOverlay(poly)) {
        continue;
      }
      checkNear(poly.id, JSON.stringify(poly));
    }
  }
  const islandElevNodes = holeElevNodes.filter(
    (n) =>
      n.affectIsland === true || (n.affectIsland === undefined && n.deltaY < 0)
  );
  const waterTerrainKey =
    cache && needsTerrainCarving && !roughHasWalls
      ? JSON.stringify({
          oobMinY: hole.oobMinY,
          roughPolys,
          pondPolys,
          riverSplines,
          sunkenGreenPolys,
          islandElevNodes,
          nearWaterPlayableSigs,
          // When playable surfaces exist near water, green elevation nodes could shift their groundY
          greenElevNearWater:
            nearWaterPlayableSigs.length > 0 ? holeElevNodes : [],
        })
      : '';
  const reuseWaterTerrain = Boolean(
    cache &&
      needsTerrainCarving &&
      !roughHasWalls &&
      cache.waterTerrain &&
      cache.waterTerrain.key === waterTerrainKey
  );
  cacheStats.hitTerrainWater = reuseWaterTerrain;
  cacheStats.waterChanged =
    !reuseWaterTerrain || cache?.lastWaterKey !== waterTerrainKey;

  const roughNeedsSubdivide = hasSunkenGreens || islandElevNodes.length > 0;
  if (!reuseWaterTerrain) {
    for (const poly of roughPolys) {
      const built = getOrBuildPolygon(poly, roughNeedsSubdivide);
      ownerTriangles.set(poly.id, cloneTriList(built.surfaceTriangles));
      ownerSkirts.set(poly.id, cloneTriList(built.skirtTriangles));
      ownerSurfaceMeta.set(poly.id, {
        surface: poly.surface,
        thickness: poly.thickness ?? 0.35,
        bumperMaterial:
          poly.bumperMaterial ??
          (poly.borderStyle === 'rock_wall' ? 'stone' : 'wood_bumper'),
        bumperWidth: poly.bumperWidth ?? 0.08,
        bumperHeight: poly.bumperHeight ?? 0.12,
      });
      if (built.cliffEdgeTriangles && built.cliffEdgeTriangles.length > 0) {
        ownerCliffEdges.set(poly.id, {
          triangles: cloneTriList(built.cliffEdgeTriangles),
          target: 'island',
        });
      }
      for (const seg of cloneCurbList(built.curbSegments)) {
        seg.ownerId = poly.id;
        allCurbSegments.push(seg);
      }
    }
  } else {
    for (const poly of roughPolys) {
      activeEntityIds.add(poly.id);
      cacheStats.cachedEntities++;
    }
  }

  // Resolve connected end-to-end & wall-join banking for banked modular Track pieces:
  // - Freestanding ends (not connected to any other piece/wall) keep uniform full bank
  //   (works for 90°, 180°, 270°, 360° rings, and straightaways alike!).
  // - Two banked pieces meeting end-to-end meet seamlessly at the average of their
  //   world-space cross-slopes (so 10° -> 30° meets at ~20°, 20° -> 20° holds 20°,
  //   and an S-curve +15° -> -15° inflects smoothly through 0°!).
  // - A banked end meeting a flat piece or flat perimeter wall eases smoothly to 0°.
  const resolveEndBankRad = (ep: BankEndpointInfo): number => {
    if (ep.explicitBank || ep.isClosedRing || !ep.isOpen) return ep.leftBankRad;

    // 1. Check socket-to-socket / endpoint-to-endpoint connections first
    let bestNeighbor: BankEndpointInfo | null = null;
    let bestDistSq = 0.25 * 0.25;
    for (const other of bankEndpoints) {
      if (other.ownerId === ep.ownerId || !other.isOpen) continue;
      const dx = other.position[0] - ep.position[0];
      const dz = other.position[2] - ep.position[2];
      const distSq = dx * dx + dz * dz;
      if (distSq > bestDistSq) continue;
      if (Math.abs(other.position[1] - ep.position[1]) > 0.25) continue;
      bestDistSq = distSq;
      bestNeighbor = other;
    }

    if (bestNeighbor) {
      if (Math.abs(bestNeighbor.leftBankRad) < 1e-4) {
        return 0;
      }
      // If neighbor explicitly locked its end bank, match it directly; otherwise average tilts!
      const align =
        ep.leftDir[0] * bestNeighbor.leftDir[0] +
        ep.leftDir[1] * bestNeighbor.leftDir[1];
      if (bestNeighbor.explicitBank) {
        return Math.max(
          (-85 * Math.PI) / 180,
          Math.min((85 * Math.PI) / 180, bestNeighbor.leftBankRad * align)
        );
      }
      const sinA = detSin(ep.leftBankRad);
      const sinB = detSin(bestNeighbor.leftBankRad);
      const midX =
        0.5 * (sinA * ep.leftDir[0] + sinB * bestNeighbor.leftDir[0]);
      const midZ =
        0.5 * (sinA * ep.leftDir[1] + sinB * bestNeighbor.leftDir[1]);
      const proj = Math.max(
        -0.996,
        Math.min(0.996, midX * ep.leftDir[0] + midZ * ep.leftDir[1])
      );
      return detAsin(proj);
    }

    // 2. Check side-wall / polygon / octagon perimeter wall connections
    const vBx = -ep.outDir[0];
    const vBz = -ep.outDir[1];
    const maxWallDistSq = 0.34 * 0.34;
    for (const seg of allCurbSegments) {
      if (!seg.ownerId || seg.ownerId === ep.ownerId) continue;
      const sdx = seg.p1[0] - seg.p0[0];
      const sdz = seg.p1[2] - seg.p0[2];
      const lenSq = sdx * sdx + sdz * sdz;
      const t =
        lenSq > 1e-8
          ? Math.max(
              0,
              Math.min(
                1,
                ((ep.position[0] - seg.p0[0]) * sdx +
                  (ep.position[2] - seg.p0[2]) * sdz) /
                  lenSq
              )
            )
          : 0;
      const px = seg.p0[0] + sdx * t;
      const py = seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t;
      const pz = seg.p0[2] + sdz * t;
      const dx = ep.position[0] - px;
      const dz = ep.position[2] - pz;
      if (dx * dx + dz * dz > maxWallDistSq) continue;
      if (Math.abs(py - ep.position[1]) > 0.72) continue;
      if (vBx * seg.out[0] + vBz * seg.out[1] <= 0.22) continue;
      return 0;
    }

    // 3. Unconnected free end -> keep uniform full bank
    return ep.leftBankRad;
  };

  for (const piece of hole.pieces) {
    if (piece.kind === 'green_pad' || piece.kind === 'walkway_connector') {
      continue;
    }
    const midLeftBankRad = getPieceLeftBankRad(piece);
    const initStartRad =
      piece.startBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.startBankDeg)
        : midLeftBankRad;
    const initEndRad =
      piece.endBankDeg !== undefined
        ? getPieceLeftBankRad(piece, piece.endBankDeg)
        : midLeftBankRad;
    if (
      Math.abs(midLeftBankRad) < 1e-4 &&
      Math.abs(initStartRad) < 1e-4 &&
      Math.abs(initEndRad) < 1e-4
    ) {
      continue;
    }
    const entryEp = bankEndpoints.find(
      (e) => e.ownerId === piece.id && e.endKind === 'entry'
    );
    const exitEp = bankEndpoints.find(
      (e) => e.ownerId === piece.id && e.endKind === 'exit'
    );
    const startLeftBankRad = entryEp
      ? resolveEndBankRad(entryEp)
      : initStartRad;
    const endLeftBankRad = exitEp ? resolveEndBankRad(exitEp) : initEndRad;
    if (
      Math.abs(startLeftBankRad - initStartRad) > 1e-4 ||
      Math.abs(endLeftBankRad - initEndRad) > 1e-4
    ) {
      const rebuilt = buildModularPiece(piece, {
        deferCurbs: true,
        startLeftBankRad,
        endLeftBankRad,
      });
      ownerTriangles.set(piece.id, [...rebuilt.surfaceTriangles]);
      ownerSkirts.set(piece.id, [...rebuilt.skirtTriangles]);
      // Replace this piece's curb segments in-place
      for (let k = allCurbSegments.length - 1; k >= 0; k--) {
        if (allCurbSegments[k].ownerId === piece.id) {
          allCurbSegments.splice(k, 1);
        }
      }
      for (const seg of rebuilt.curbSegments) {
        seg.ownerId = piece.id;
        allCurbSegments.push(seg);
      }
    }
  }

  // Automatically resolve angled end-to-end miters & side-wall branch connections!
  const junctionRes = resolveHoleJunctions(
    openEnds,
    allCurbSegments,
    ownerSurfaceMeta
  );

  // 0. Conform `'shaped'` pipe mouths flush onto connected parent edges (exact 3D trim/extend + height match!)
  if (junctionRes.pipeMouthJoins.size > 0) {
    for (const [splineId, joins] of junctionRes.pipeMouthJoins.entries()) {
      const sp = hole.splines.find((item) => item.id === splineId);
      if (!sp) continue;
      const conformed = buildSplineTrack(sp, {
        deferCurbs: true,
        pipeMouthJoins: joins,
      });
      ownerTriangles.set(splineId, conformed.surfaceTriangles);
      ownerSkirts.set(splineId, conformed.skirtTriangles);
    }
  }

  // 1. Clip acute floor overlaps, protruding stone side skirts, AND curved wooden rails along mating planes FIRST
  //    (so exact boundary vertices are created right ON the mating plane dPlane = 0!).
  let clippedCurbs: CurbSegment[] = allCurbSegments;
  for (const clip of junctionRes.groundClips) {
    // Preserve 3D U-channel/tube & vertical loop/ramp cross-sections intact while still allowing them to open parent walls!
    if (shapedPipeSplineIds.has(clip.ownerId) || pitchedPieceIds.has(clip.ownerId)) continue;
    const clipMaxDeltaY = clip.maxDeltaY ?? 0.85;
    const tris = ownerTriangles.get(clip.ownerId);
    if (tris) {
      ownerTriangles.set(
        clip.ownerId,
        clipTrianglesByHalfPlaneNear(
          tris,
          clip.px,
          clip.pz,
          clip.nx,
          clip.nz,
          clip.center,
          clip.radius,
          false,
          clipMaxDeltaY,
          clip.convexPlanes,
          clip.inwardDir,
          clip.halfWidth,
          clip.maxBehind,
          clip.maxAhead
        )
      );
    }
    const skirts = ownerSkirts.get(clip.ownerId);
    if (skirts) {
      ownerSkirts.set(
        clip.ownerId,
        clipTrianglesByHalfPlaneNear(
          skirts,
          clip.px,
          clip.pz,
          clip.nx,
          clip.nz,
          clip.center,
          clip.radius,
          true,
          clipMaxDeltaY,
          clip.convexPlanes,
          clip.inwardDir,
          clip.halfWidth,
          clip.maxBehind,
          clip.maxAhead
        )
      );
    }
    clippedCurbs = clipCurbsByHalfPlaneNear(clippedCurbs, clip);
  }

  // 2. Height-match sloped/raised joining segments AFTER clipping so EVERY clipped boundary
  //    vertex right at dPlane = 0 sits at EXACT parent elevation (0.000 mm vertical step in floor & bumper!).
  for (const blend of junctionRes.heightBlends) {
    if (shapedPipeSplineIds.has(blend.ownerId) || pitchedPieceIds.has(blend.ownerId)) continue;
    const tris = ownerTriangles.get(blend.ownerId);
    const skirts = ownerSkirts.get(blend.ownerId);
    if (tris && skirts) {
      clippedCurbs = applyHeightBlendsToOwner(tris, skirts, clippedCurbs, [
        blend,
      ]);
    }
  }

  // 3. Remove stone side skirts directly beneath opened doorways & trimmed inner miter walls!
  //    (Preserve outer 3D shells of half-pipes/tubes intact!)
  for (const [ownerId, skirts] of ownerSkirts.entries()) {
    if (shapedPipeSplineIds.has(ownerId)) continue;
    ownerSkirts.set(
      ownerId,
      applySkirtCutouts(skirts, ownerId, junctionRes.cutouts)
    );
  }

  // Include junction bridge surfaces/skirts/curbs BEFORE elevation sculpting so sculpted
  // hills deform bridged junctions in lockstep with adjacent tracks!
  if (junctionRes.addedSurfaceTriangles.length > 0) {
    ownerTriangles.set('__junction_bridges__', [
      ...junctionRes.addedSurfaceTriangles,
    ]);
  }
  if (junctionRes.addedSkirtTriangles.length > 0) {
    ownerSkirts.set('__junction_bridges__', [
      ...junctionRes.addedSkirtTriangles,
    ]);
  }
  let mergedCurbs = [
    ...applyCurbCutouts(clippedCurbs, junctionRes.cutouts),
    ...junctionRes.addedCurbs,
  ];

  // 4. Apply hole-wide elevation sculpt nodes across ALL existing modular pieces, splines, polygons & bridges!
  if (hole.elevationNodes && hole.elevationNodes.length > 0) {
    mergedCurbs = applyHoleElevationSculpt(
      ownerTriangles,
      ownerSkirts,
      mergedCurbs,
      hole.elevationNodes
    );
    // Keep cliff-edge outlines flush with hole-level sculpted terrain & greens
    for (const entry of ownerCliffEdges.values()) {
      for (const tri of entry.triangles) {
        tri.a = [
          tri.a[0],
          tri.a[1] +
            evalElevationForTarget(
              tri.a[0],
              tri.a[2],
              hole.elevationNodes,
              entry.target
            ),
          tri.a[2],
        ];
        tri.b = [
          tri.b[0],
          tri.b[1] +
            evalElevationForTarget(
              tri.b[0],
              tri.b[2],
              hole.elevationNodes,
              entry.target
            ),
          tri.b[2],
        ];
        tri.c = [
          tri.c[0],
          tri.c[1] +
            evalElevationForTarget(
              tri.c[0],
              tri.c[2],
              hole.elevationNodes,
              entry.target
            ),
          tri.c[2],
        ];
      }
    }
  }

  // 4b. Apply per-polygon flat Water Trap / Lava Pool / Ice Sheet basin fills AFTER elevation sculpting
  //     so depressed valleys/bowls cleanly fill with motionless water, glowing lava, or mirror-flat ice!
  const basinLavaPonds: CompiledLavaPond[] = [];
  for (const poly of hole.polygons) {
    if (
      (poly.fillMaterial === 'water' ||
        poly.fillMaterial === 'ice' ||
        poly.fillMaterial === 'lava') &&
      typeof poly.fillElevation === 'number' &&
      Number.isFinite(poly.fillElevation)
    ) {
      const tris = ownerTriangles.get(poly.id);
      if (tris && tris.length > 0) {
        const filled = applyPolygonBasinFill(
          tris,
          poly.fillMaterial,
          poly.fillElevation
        );
        ownerTriangles.set(poly.id, filled);
        if (poly.fillMaterial === 'lava') {
          const lavaTrisXZ: Array<
            [number, number, number, number, number, number]
          > = [];
          const cumAreas: number[] = [];
          let areaSum = 0;
          for (const t of filled) {
            if (t.material !== 'lava') continue;
            const triArea =
              Math.abs(
                (t.b[0] - t.a[0]) * (t.c[2] - t.a[2]) -
                  (t.c[0] - t.a[0]) * (t.b[2] - t.a[2])
              ) * 0.5;
            if (triArea > 1e-4) {
              areaSum += triArea;
              lavaTrisXZ.push([
                t.a[0],
                t.a[2],
                t.b[0],
                t.b[2],
                t.c[0],
                t.c[2],
              ]);
              cumAreas.push(areaSum);
            }
          }
          if (lavaTrisXZ.length > 0 && areaSum > 1e-3) {
            basinLavaPonds.push({
              surfaceY: poly.fillElevation,
              trianglesXZ: lavaTrisXZ,
              cumulativeAreas: cumAreas,
              totalArea: areaSum,
            });
          }
        }
      }
    }
  }

  // 4c. Compile Ponds (open water & frozen ice), Rivers, Waterfalls & Sunken-Green Terrain Carving
  const waterRockWallTriangles: PhysicsTriangle[] = [];

  if (needsTerrainCarving) {
    if (reuseWaterTerrain && cache?.waterTerrain) {
      // Tier 1 HIT: Inject cached carved rough islands, ponds, rivers, waterfall gorges,
      // river rock walls, and waterVisuals in O(1) without re-carving a single triangle!
      const wt = cache.waterTerrain;
      for (const [ownerId, tris] of wt.roughSurfaceByOwner.entries()) {
        ownerTriangles.set(ownerId, tris);
      }
      for (const [ownerId, tris] of wt.roughSkirtByOwner.entries()) {
        ownerSkirts.set(ownerId, tris);
      }
      for (const [ownerId, tris] of wt.roughCliffEdgesByOwner.entries()) {
        ownerCliffEdges.set(ownerId, { triangles: tris, target: 'island' });
      }
      staticTriangles.push(...wt.waterSurfaceTriangles);
      skirtTriangles.push(...wt.waterSkirtTriangles);
      waterRockWallTriangles.push(...wt.waterRockWallTriangles);
      waterVisuals = {
        ...wt.waterVisuals,
        lavaPonds: [...wt.waterVisuals.lavaPonds, ...basinLavaPonds],
      };
    } else {
      const waterRockCurbs: CurbSegment[] = [];
      const pondPerimeters = new Map<string, Array<{ x: number; z: number }>>();
      const pondBaseTris = new Map<string, Array<[number, number, number]>>();
      for (const pond of pondPolys) {
        const sampled = samplePolygonPerimeter(pond);
        if (sampled.length < 3) continue;
        const [ox, , oz] = pond.position;
        const worldPts = sampled.map((v) => ({ x: ox + v.x, z: oz + v.z }));
        pondPerimeters.set(pond.id, worldPts);
        pondBaseTris.set(pond.id, triangulatePolygonXZ(sampled));
      }

      const riverFramesById = new Map<string, RiverSampleFrame[]>();
      for (const riv of riverSplines) {
        riverFramesById.set(riv.id, sampleRiverSplineFrames(riv));
      }

      const { openingsByPondId, connectedEndsByRiverId } =
        resolveRiverPondConnections(
          riverSplines,
          riverFramesById,
          pondPolys,
          pondPerimeters
        );

      // Sample uncarved sculpted ground Y using a 2D spatial grid (~500x faster than linear scan!)
      const preCarveGroundTris: PhysicsTriangle[] = [];
      for (const tris of ownerTriangles.values()) {
        for (let i = 0; i < tris.length; i++) {
          const t = tris[i];
          if (
            t.normal[1] >= 0.45 &&
            (t.material === 'rough' ||
              t.material === 'fairway' ||
              t.material === 'stone')
          ) {
            preCarveGroundTris.push(t);
          }
        }
      }
      const preCarveSampler = createSpatialGroundSampler(preCarveGroundTris, 2.0);
      const samplePreCarveGroundY = preCarveSampler.sampleTier;

      const sunkenGreenPerimeters: Array<{
        pts: Array<{ x: number; z: number }>;
        y: number;
      }> = [];
      for (const poly of sunkenGreenPolys) {
        const sampled = samplePolygonPerimeter(poly);
        if (sampled.length >= 3) {
          const [ox, oy, oz] = poly.position;
          sunkenGreenPerimeters.push({
            pts: sampled.map((v) => ({ x: ox + v.x, z: oz + v.z })),
            y: oy,
          });
        }
      }

      // Carve rough island & cliff-mesa terrain, side walls, and rim strips cleanly for ponds, rivers, waterfalls & sunken greens!
      carveTerrainForWaterAndSunkenShapes(
        ownerTriangles,
        hole,
        pondPerimeters,
        riverFramesById,
        sunkenGreenPerimeters,
        ownerSkirts,
        ownerCliffEdges
      );

      const fallbackFloorY = (hole.oobMinY ?? -4.5) - 0.5;
      const waterSurfaceTriangles: PhysicsTriangle[] = [];
      const waterSkirtTriangles: PhysicsTriangle[] = [];

      for (const pond of pondPolys) {
        const worldPts = pondPerimeters.get(pond.id);
        const baseTris = pondBaseTris.get(pond.id);
        if (!worldPts || !baseTris) continue;
        const surfTris: PhysicsTriangle[] = [];
        const skTris: PhysicsTriangle[] = [];
        buildPondGeometry(
          pond,
          worldPts,
          baseTris,
          openingsByPondId.get(pond.id) ?? [],
          samplePreCarveGroundY,
          fallbackFloorY,
          surfTris,
          skTris,
          waterRockCurbs,
          waterVisuals
        );
        tagTrianglesOwner(surfTris, { kind: 'polygon', id: pond.id });
        tagTrianglesOwner(skTris, { kind: 'polygon', id: pond.id });
        if (pond.color) {
          tagTrianglesColor(surfTris, pond.color);
        }
        waterSurfaceTriangles.push(...surfTris);
        waterSkirtTriangles.push(...skTris);
      }

      for (const riv of riverSplines) {
        const frames = riverFramesById.get(riv.id);
        if (!frames || frames.length < 2) continue;
        const conn = connectedEndsByRiverId.get(riv.id) ?? {
          start: false,
          end: false,
          ponds: [],
        };
        const surfTris: PhysicsTriangle[] = [];
        const skTris: PhysicsTriangle[] = [];
        buildRiverSplineGeometry(
          riv,
          frames,
          conn.start,
          conn.end,
          samplePreCarveGroundY,
          fallbackFloorY,
          surfTris,
          skTris,
          waterRockCurbs,
          waterVisuals,
          conn.ponds
        );
        tagTrianglesOwner(surfTris, { kind: 'spline', id: riv.id });
        tagTrianglesOwner(skTris, { kind: 'spline', id: riv.id });
        if (riv.color) {
          tagTrianglesColor(surfTris, riv.color);
        }
        waterSurfaceTriangles.push(...surfTris);
        waterSkirtTriangles.push(...skTris);
      }

      // Build pond/river rock-wall boulders right inside Layer A so they cache cleanly
      // alongside the carved terrain & waterfall gorges!
      if (waterRockCurbs.length > 0) {
        buildRockWallSegments(waterRockWallTriangles, waterRockCurbs);
      }

      staticTriangles.push(...waterSurfaceTriangles);
      skirtTriangles.push(...waterSkirtTriangles);

      if (cache && !roughHasWalls && waterTerrainKey) {
        const roughSurfaceByOwner = new Map<string, PhysicsTriangle[]>();
        const roughSkirtByOwner = new Map<string, PhysicsTriangle[]>();
        const roughCliffEdgesByOwner = new Map<string, PhysicsTriangle[]>();
        for (const poly of roughPolys) {
          const s = ownerTriangles.get(poly.id);
          if (s) roughSurfaceByOwner.set(poly.id, s);
          const sk = ownerSkirts.get(poly.id);
          if (sk) roughSkirtByOwner.set(poly.id, sk);
          const ce = ownerCliffEdges.get(poly.id);
          if (ce) roughCliffEdgesByOwner.set(poly.id, ce.triangles);
        }
        cache.waterTerrain = {
          key: waterTerrainKey,
          roughSurfaceByOwner,
          roughSkirtByOwner,
          roughCliffEdgesByOwner,
          waterSurfaceTriangles,
          waterSkirtTriangles,
          waterRockWallTriangles: [...waterRockWallTriangles],
          waterVisuals,
        };
        cache.lastWaterKey = waterTerrainKey;
      }
      if (basinLavaPonds.length > 0) {
        waterVisuals = {
          ...waterVisuals,
          lavaPonds: [...waterVisuals.lavaPonds, ...basinLavaPonds],
        };
      }
    }
  } else {
    if (basinLavaPonds.length > 0) {
      waterVisuals.lavaPonds.push(...basinLavaPonds);
    }
    if (cache) {
      cache.waterTerrain = null;
      cacheStats.waterChanged = cache.lastWaterKey !== '';
      cache.lastWaterKey = '';
    }
  }

  const ownerRefById = new Map<string, EntityOwnerRef>();
  const ownerColorById = new Map<string, string>();
  const ownerSkirtColorById = new Map<string, string>();
  for (const p of hole.pieces) {
    ownerRefById.set(p.id, { kind: 'piece', id: p.id });
    if (p.color) {
      ownerColorById.set(p.id, p.color);
      if ((p.surface ?? 'fairway') !== 'fairway') {
        ownerSkirtColorById.set(p.id, p.color);
      }
    }
  }
  for (const s of hole.splines) {
    ownerRefById.set(s.id, { kind: 'spline', id: s.id });
    if (s.color) {
      ownerColorById.set(s.id, s.color);
      if ((s.surface ?? 'fairway') !== 'fairway') {
        ownerSkirtColorById.set(s.id, s.color);
      }
    }
  }
  for (const poly of hole.polygons) {
    ownerRefById.set(poly.id, { kind: 'polygon', id: poly.id });
    if (poly.color) {
      ownerColorById.set(poly.id, poly.color);
      if (poly.surface !== 'fairway') {
        ownerSkirtColorById.set(poly.id, poly.color);
      }
    }
  }

  for (const [ownerId, tris] of ownerTriangles.entries()) {
    tagTrianglesOwner(tris, ownerRefById.get(ownerId));
    tagTrianglesColor(tris, ownerColorById.get(ownerId));
    staticTriangles.push(...tris);
  }
  for (const [ownerId, skirts] of ownerSkirts.entries()) {
    tagTrianglesOwner(skirts, ownerRefById.get(ownerId));
    tagTrianglesColor(skirts, ownerSkirtColorById.get(ownerId));
    skirtTriangles.push(...skirts);
  }

  // Automatically open rock-wall / bumper doorways wherever a pedestrian walkway spline
  // or square walkway connector meets or crosses a shape/green perimeter border!
  // Uses a strictly local, non-destructive oriented-box segment cutter so doorways NEVER
  // wrap around polygon corners and repeated overlapping doorways are 100% idempotent.
  interface WalkwayDoorwayCut {
    pA: Vec3Tuple;
    pB: Vec3Tuple;
    maxDist: number;
    ownerId?: string;
  }
  const walkwayDoorwayCuts: WalkwayDoorwayCut[] = [];
  if (walkwayConnectorPieces.length > 0 || walkwaySplines.length > 0) {
    // 1. Walkway connector 4 outer edge spans
    for (const wc of walkwayConnectorPieces) {
      const w = Math.max(0.5, wc.width ?? 1.35);
      const l = Math.max(0.5, wc.length ?? w);
      const hw = w * 0.5;
      const hl = l * 0.5;
      const yawRad = (wc.yawDeg * Math.PI) / 180;
      const cosY = detCos(yawRad);
      const sinY = detSin(yawRad);
      const [ox, oy, oz] = wc.position;
      const toW = (lx: number, lz: number): Vec3Tuple => [
        ox + lx * cosY + lz * sinY,
        oy,
        oz - lx * sinY + lz * cosY,
      ];
      const pad = 0.04;
      walkwayDoorwayCuts.push(
        { pA: toW(-hw - pad, -hl), pB: toW(hw + pad, -hl), maxDist: 0.24 },
        { pA: toW(hw, -hl - pad), pB: toW(hw, hl + pad), maxDist: 0.24 },
        { pA: toW(hw + pad, hl), pB: toW(-hw - pad, hl), maxDist: 0.24 },
        { pA: toW(-hw, hl + pad), pB: toW(-hw, -hl - pad), maxDist: 0.24 }
      );
    }

    // 2. Walkway spline start/end doorways + mid-span curb crossings
    const segIntersect2D = (
      ax: number,
      az: number,
      bx: number,
      bz: number,
      cx: number,
      cz: number,
      dx: number,
      dz: number
    ): { t: number; u: number; x: number; z: number } | null => {
      const rx = bx - ax;
      const rz = bz - az;
      const sx = dx - cx;
      const sz = dz - cz;
      const denom = rx * sz - rz * sx;
      if (Math.abs(denom) < 1e-7) return null;
      const qpx = cx - ax;
      const qpz = cz - az;
      const t = (qpx * sz - qpz * sx) / denom;
      const u = (qpx * rz - qpz * rx) / denom;
      if (t < -0.02 || t > 1.02 || u < -0.02 || u > 1.02) return null;
      return { t, u, x: ax + rx * t, z: az + rz * t };
    };

    for (const wsp of walkwaySplines) {
      if (wsp.points.length < 2) continue;
      const addEndpointDoorway = (
        pt: (typeof wsp.points)[number],
        other: (typeof wsp.points)[number]
      ) => {
        const dx = other.position[0] - pt.position[0];
        const dz = other.position[2] - pt.position[2];
        const len = detHypot(dx, dz) || 1;
        const rx = -dz / len;
        const rz = dx / len;
        const hw = Math.max(0.42, pt.width * 0.5) + 0.08;
        walkwayDoorwayCuts.push({
          pA: [pt.position[0] - rx * hw, pt.position[1], pt.position[2] - rz * hw],
          pB: [pt.position[0] + rx * hw, pt.position[1], pt.position[2] + rz * hw],
          maxDist: 0.26,
        });
      };
      if (!wsp.closed) {
        addEndpointDoorway(wsp.points[0], wsp.points[1]);
        addEndpointDoorway(
          wsp.points[wsp.points.length - 1],
          wsp.points[wsp.points.length - 2]
        );
      }

      const segCount = wsp.closed ? wsp.points.length : wsp.points.length - 1;
      for (let i = 0; i < segCount; i++) {
        const p0 = wsp.points[i];
        const p1 = wsp.points[(i + 1) % wsp.points.length];
        const halfW = Math.max(0.42, (p0.width + p1.width) * 0.25) + 0.1;
        for (const curb of mergedCurbs) {
          const hit = segIntersect2D(
            p0.position[0],
            p0.position[2],
            p1.position[0],
            p1.position[2],
            curb.p0[0],
            curb.p0[2],
            curb.p1[0],
            curb.p1[2]
          );
          if (!hit) continue;
          const wy = p0.position[1] + (p1.position[1] - p0.position[1]) * hit.t;
          const cy = curb.p0[1] + (curb.p1[1] - curb.p0[1]) * hit.u;
          if (Math.abs(wy - cy) > 0.5) continue;
          const cdx = curb.p1[0] - curb.p0[0];
          const cdz = curb.p1[2] - curb.p0[2];
          const clen = detHypot(cdx, cdz);
          if (clen < 1e-4) continue;
          const tx = cdx / clen;
          const tz = cdz / clen;
          walkwayDoorwayCuts.push({
            pA: [hit.x - tx * halfW, cy, hit.z - tz * halfW],
            pB: [hit.x + tx * halfW, cy, hit.z + tz * halfW],
            maxDist: 0.24,
            ownerId: curb.ownerId,
          });
        }
      }
    }
  }

  const cutCurbsByDoorways = (
    curbs: readonly CurbSegment[],
    cuts: readonly WalkwayDoorwayCut[]
  ): CurbSegment[] => {
    if (cuts.length === 0) return [...curbs];
    let current = [...curbs];
    const lerpPt = (seg: CurbSegment, t: number): Vec3Tuple => [
      seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
      seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
      seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
    ];

    for (const cut of cuts) {
      const dx = cut.pB[0] - cut.pA[0];
      const dz = cut.pB[2] - cut.pA[2];
      const spanLen = detHypot(dx, dz);
      if (spanLen < 0.04) continue;
      const ux = dx / spanLen;
      const uz = dz / spanLen;
      const nx = -uz;
      const nz = ux;
      const midX = (cut.pA[0] + cut.pB[0]) * 0.5;
      const midY = (cut.pA[1] + cut.pB[1]) * 0.5;
      const midZ = (cut.pA[2] + cut.pB[2]) * 0.5;
      const halfSpan = spanLen * 0.5;

      const next: CurbSegment[] = [];
      for (const seg of current) {
        if (cut.ownerId && seg.ownerId !== cut.ownerId) {
          next.push(seg);
          continue;
        }
        const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
        if (Math.abs(segY - midY) > 0.55) {
          next.push(seg);
          continue;
        }
        // Extra clearance for rock_wall boulders so stones flank the doorway cleanly
        const rockPad =
          seg.borderStyle === 'rock_wall' ? Math.max(0.08, seg.height * 0.65) : 0;
        const effHalfSpan = halfSpan + rockPad;
        const effMaxDist = cut.maxDist + rockPad * 0.4;

        // Clip segment parameter t in [0, 1] against oriented doorway rectangle in local (u, n) coords
        const u0 = (seg.p0[0] - midX) * ux + (seg.p0[2] - midZ) * uz;
        const n0 = (seg.p0[0] - midX) * nx + (seg.p0[2] - midZ) * nz;
        const u1 = (seg.p1[0] - midX) * ux + (seg.p1[2] - midZ) * uz;
        const n1 = (seg.p1[0] - midX) * nx + (seg.p1[2] - midZ) * nz;

        let tLo = 0;
        let tHi = 1;
        const clipRange = (v0: number, v1: number, limit: number): boolean => {
          const dv = v1 - v0;
          if (Math.abs(dv) < 1e-8) {
            return Math.abs(v0) <= limit;
          }
          const a = (-limit - v0) / dv;
          const b = (limit - v0) / dv;
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          if (lo > tLo) tLo = lo;
          if (hi < tHi) tHi = hi;
          return tLo <= tHi;
        };

        if (
          clipRange(u0, u1, effHalfSpan) &&
          clipRange(n0, n1, effMaxDist) &&
          tHi - tLo > 1e-4
        ) {
          if (tLo > 0.005) {
            next.push({
              ...seg,
              p0: [...seg.p0],
              p1: lerpPt(seg, tLo),
            });
          }
          if (tHi < 0.995) {
            next.push({
              ...seg,
              p0: lerpPt(seg, tHi),
              p1: [...seg.p1],
            });
          }
        } else {
          next.push(seg);
        }
      }
      current = next;
    }
    return current;
  };

  // Apply explicit two-point perimeter wall openings, then surgical automatic walkway doorways
  const afterManualOpenings =
    hole.wallOpenings && hole.wallOpenings.length > 0
      ? applyWallOpenings(mergedCurbs, hole.wallOpenings)
      : mergedCurbs;
  if (hole.wallOpenings && hole.wallOpenings.length > 0 && skirtTriangles.length > 0) {
    // When a wall opening connects two adjacent fairways/surfaces, cut the vertical
    // stone skirt along the opening too so no gray interior wall lingers across the doorway.
    const openingSkirtCutouts: CurbCutout[] = [];
    for (const op of hole.wallOpenings) {
      const mx = (op.pointA[0] + op.pointB[0]) * 0.5;
      const my = (op.pointA[1] + op.pointB[1]) * 0.5;
      const mz = (op.pointA[2] + op.pointB[2]) * 0.5;
      const odx = op.pointB[0] - op.pointA[0];
      const odz = op.pointB[2] - op.pointA[2];
      const oLen = detHypot(odx, odz);
      if (oLen < 1e-4) continue;
      const nx = -odz / oLen;
      const nz = odx / oLen;
      const sideA = sampleSurfaceAtXZ(mx + nx * 0.32, mz + nz * 0.32, my, staticTriangles);
      const sideB = sampleSurfaceAtXZ(mx - nx * 0.32, mz - nz * 0.32, my, staticTriangles);
      const hasBothSides =
        sideA !== null &&
        sideB !== null &&
        Math.abs(sideA.y - my) <= 0.35 &&
        Math.abs(sideB.y - my) <= 0.35;
      if (hasBothSides) {
        openingSkirtCutouts.push({
          ownerId: '__wall_opening__',
          a: op.pointA,
          b: op.pointB,
          y: my,
        });
      }
    }
    if (openingSkirtCutouts.length > 0) {
      skirtTriangles = applySkirtCutouts(
        skirtTriangles,
        '__wall_opening__',
        openingSkirtCutouts
      );
    }
  }
  const finalCurbs = cutCurbsByDoorways(afterManualOpenings, walkwayDoorwayCuts);

  // Stitch & miter ALL touching curbs across pieces, splines, and polygons into
  // continuous watertight rails with zero corner notches or doorway overlaps!
  buildStitchedCurbs(staticTriangles, finalCurbs, 0.025, (id) =>
    ownerRefById.get(id)
  );
  if (waterRockWallTriangles.length > 0) {
    staticTriangles.push(...waterRockWallTriangles);
  }

  // Compile & auto-join standalone line-segment and curved-spline bumper walls!
  if (hole.bumpers && hole.bumpers.length > 0) {
    buildAutoJoinedBumpers(staticTriangles, hole.bumpers);
  }

  workTriangles = staticTriangles;

  // 5. Subdivide & imprint flush surface overlays (sand, ice, boost) directly into
  //    the sculpted fairway mesh at exact 0.000 mm height (zero clipping, zero z-fighting!)
  for (const overlay of flushOverlays) {
    const sampled = samplePolygonPerimeter(overlay);
    if (sampled.length < 3) continue;
    const baseTris = triangulatePolygonXZ(sampled);
    const [ox, oy, oz] = overlay.position;
    const tiltXSlope = detTan(
      (Math.max(-65, Math.min(65, overlay.tiltXDeg ?? 0)) * Math.PI) / 180
    );
    const tiltZSlope = detTan(
      (Math.max(-65, Math.min(65, overlay.tiltZDeg ?? 0)) * Math.PI) / 180
    );
    const regions: ConvexRegion2D[] = [];
    for (const [ia, ib, ic] of baseTris) {
      const a = sampled[ia];
      const b = sampled[ib];
      const c = sampled[ic];
      const reg = buildConvexRegion2D(
        [
          [ox + a.x, oz + a.z],
          [ox + b.x, oz + b.z],
          [ox + c.x, oz + c.z],
        ],
        [
          oy + a.y + a.x * tiltXSlope + a.z * tiltZSlope,
          oy + b.y + b.x * tiltXSlope + b.z * tiltZSlope,
          oy + c.y + c.x * tiltXSlope + c.z * tiltZSlope,
        ]
      );
      if (reg) regions.push(reg);
    }
    let imprinted = imprintConvexRegionsIntoTriangles(
      workTriangles,
      regions,
      overlay.surface,
      oy,
      holeElevNodes,
      undefined,
      { kind: 'polygon', id: overlay.id },
      overlay.color
    );
    if (imprinted.imprintedCount === 0 && regions.length > 0) {
      // If a track/green was raised or lowered after placing a flush overlay on it,
      // snap the imprint search window to the vertically closest overlapping playable
      // surface so the overlay never silently disappears underground!
      let rMinX = Infinity;
      let rMaxX = -Infinity;
      let rMinZ = Infinity;
      let rMaxZ = -Infinity;
      for (const r of regions) {
        if (r.minX < rMinX) rMinX = r.minX;
        if (r.maxX > rMaxX) rMaxX = r.maxX;
        if (r.minZ < rMinZ) rMinZ = r.minZ;
        if (r.maxZ > rMaxZ) rMaxZ = r.maxZ;
      }
      let bestSurfY: number | null = null;
      let bestSurfDY = Infinity;
      const allowDirtTerrain = overlay.surface === 'dirt';
      for (const tri of workTriangles) {
        const validMat =
          tri.material === 'fairway' ||
          tri.material === 'sand' ||
          tri.material === 'ice' ||
          tri.material === 'boost' ||
          (allowDirtTerrain &&
            (tri.material === 'rough' || tri.material === 'dirt'));
        if (tri.normal[1] < 0.35 || !validMat) {
          continue;
        }
        const tMinX = Math.min(tri.a[0], tri.b[0], tri.c[0]);
        const tMaxX = Math.max(tri.a[0], tri.b[0], tri.c[0]);
        const tMinZ = Math.min(tri.a[2], tri.b[2], tri.c[2]);
        const tMaxZ = Math.max(tri.a[2], tri.b[2], tri.c[2]);
        if (tMaxX < rMinX || tMinX > rMaxX || tMaxZ < rMinZ || tMinZ > rMaxZ) {
          continue;
        }
        const ty = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
        const dy = Math.abs(ty - oy);
        if (dy < bestSurfDY) {
          bestSurfDY = dy;
          bestSurfY = ty;
        }
      }
      if (bestSurfY !== null) {
        const flatRegions = regions.map((r) => ({
          ...r,
          evalY: undefined,
        }));
        imprinted = imprintConvexRegionsIntoTriangles(
          workTriangles,
          flatRegions,
          overlay.surface,
          bestSurfY,
          holeElevNodes,
          undefined,
          { kind: 'polygon', id: overlay.id },
          overlay.color
        );
      }
    }
    workTriangles = imprinted.triangles;
    if (imprinted.imprintedCount === 0) {
      // Fallback: if placed completely off the fairway (e.g. standalone pad in open space),
      // render the polygon itself so it never silently vanishes.
      const fallback = buildPolygonSurface(overlay, { deferCurbs: true });
      tagTrianglesOwner(fallback.surfaceTriangles, {
        kind: 'polygon',
        id: overlay.id,
      });
      tagTrianglesColor(fallback.surfaceTriangles, overlay.color);
      if (holeElevNodes.length > 0) {
        const tmpMap = new Map<string, PhysicsTriangle[]>([
          [overlay.id, fallback.surfaceTriangles],
        ]);
        applyHoleElevationSculpt(tmpMap, new Map(), [], holeElevNodes);
        workTriangles.push(...(tmpMap.get(overlay.id) ?? []));
      } else {
        workTriangles.push(...fallback.surfaceTriangles);
      }
    }
  }

  // 5b. Compile terrain-aware pedestrian Walkway Connectors & Walkway Splines (automatic ground
  //     paths & landings, stairs on steep grades, auto side railings, decorative ground borders,
  //     and ground-seated supports!)
  if (walkwaySplines.length > 0 || walkwayConnectorPieces.length > 0) {
    const groundTris = workTriangles.filter(
      (t) =>
        t.normal[1] >= 0.45 &&
        (t.material === 'rough' ||
          t.material === 'dirt' ||
          t.material === 'fairway' ||
          t.material === 'sand' ||
          t.material === 'ice' ||
          t.material === 'stone')
    );
    const walkwaySampler = createSpatialGroundSampler(groundTris, 2.0);
    const sampleGroundY = walkwaySampler.sampleHighestBelow;
    const fallbackFloorY = (hole.oobMinY ?? -4.5) - 0.5;

    // Collect portals, endpoint rays & centerline segments from all connectors & walkway splines
    const connectorPortals: WalkwayConnectorPortal[] = [];
    const allWalkwayPortals: WalkwayConnectorPortal[] = [];
    const walkwaySegments: Array<{ a: Vec3Tuple; b: Vec3Tuple; halfW: number }> = [];
    const walkwayEndpointRays: WalkwayEndpointRay[] = [];

    for (const wc of walkwayConnectorPieces) {
      const builtMeta = getOrBuildPiece(wc);
      for (const s of builtMeta.sockets) {
        if (
          s.name !== 'north' &&
          s.name !== 'south' &&
          s.name !== 'east' &&
          s.name !== 'west'
        ) {
          continue;
        }
        const yawRad = (s.yawDeg * Math.PI) / 180;
        const portal: WalkwayConnectorPortal = {
          ownerId: wc.id,
          side: s.name,
          position: [...s.position],
          outDir: [-detSin(yawRad), -detCos(yawRad)],
          width: s.width,
        };
        connectorPortals.push(portal);
        allWalkwayPortals.push(portal);
      }
    }

    for (const wsp of walkwaySplines) {
      if (wsp.points.length < 2) continue;
      if (!wsp.closed) {
        const p0 = wsp.points[0];
        const p1 = wsp.points[1];
        const dx0 = p0.position[0] - p1.position[0];
        const dz0 = p0.position[2] - p1.position[2];
        const l0 = detHypot(dx0, dz0) || 1;
        allWalkwayPortals.push({
          ownerId: wsp.id,
          side: 'start',
          position: [...p0.position],
          outDir: [dx0 / l0, dz0 / l0],
          width: p0.width,
        });
        walkwayEndpointRays.push({
          ownerId: wsp.id,
          end: 'start',
          position: [...p0.position],
          outDir: [dx0 / l0, dz0 / l0],
          width: p0.width,
        });
        const pLast = wsp.points[wsp.points.length - 1];
        const pPrev = wsp.points[wsp.points.length - 2];
        const dx1 = pLast.position[0] - pPrev.position[0];
        const dz1 = pLast.position[2] - pPrev.position[2];
        const l1 = detHypot(dx1, dz1) || 1;
        allWalkwayPortals.push({
          ownerId: wsp.id,
          side: 'end',
          position: [...pLast.position],
          outDir: [dx1 / l1, dz1 / l1],
          width: pLast.width,
        });
        walkwayEndpointRays.push({
          ownerId: wsp.id,
          end: 'end',
          position: [...pLast.position],
          outDir: [dx1 / l1, dz1 / l1],
          width: pLast.width,
        });
      }
      const segCount = wsp.closed ? wsp.points.length : wsp.points.length - 1;
      for (let i = 0; i < segCount; i++) {
        const a = wsp.points[i];
        const b = wsp.points[(i + 1) % wsp.points.length];
        walkwaySegments.push({
          a: [...a.position],
          b: [...b.position],
          halfW: Math.max(0.42, (a.width + b.width) * 0.25),
        });
      }
    }

    // Build all square walkway connectors first, recording their resolved deckY,
    // auto-extended footprints, and exact mitered walkway joins!
    const resolvedDeckYById = new Map<string, number>();
    const connectorRegions: WalkwayConnectorRegion[] = [];
    const miterJoinsBySpline = new Map<
      string,
      { start?: WalkwayMiterJoin; end?: WalkwayMiterJoin }
    >();
    for (const wc of walkwayConnectorPieces) {
      const built = buildWalkwayConnectorGeometry(wc, {
        sampleGroundY,
        defaultSupportFloorY: fallbackFloorY,
        portals: allWalkwayPortals,
        walkwaySegments,
        walkwayEndpointRays,
      });
      resolvedDeckYById.set(wc.id, built.deckY);
      connectorRegions.push(built.region);
      for (const mj of built.miterJoins) {
        let entry = miterJoinsBySpline.get(mj.splineId);
        if (!entry) {
          entry = {};
          miterJoinsBySpline.set(mj.splineId, entry);
        }
        if (mj.end === 'start' && !entry.start) entry.start = mj;
        if (mj.end === 'end' && !entry.end) entry.end = mj;
      }
      tagTrianglesOwner(built.surfaceTriangles, { kind: 'piece', id: wc.id });
      tagTrianglesColor(built.surfaceTriangles, wc.color);
      workTriangles.push(...built.surfaceTriangles);
    }
    for (const p of connectorPortals) {
      const dy = resolvedDeckYById.get(p.ownerId);
      if (dy !== undefined) p.position[1] = dy;
    }

    for (const wsp of walkwaySplines) {
      const built = buildSplineTrack(wsp, {
        deferCurbs: true,
        sampleGroundY,
        defaultSupportFloorY: fallbackFloorY,
        walkwayConnectorPortals: connectorPortals,
        walkwayConnectors: connectorRegions,
        walkwayMiterJoins: miterJoinsBySpline.get(wsp.id),
      });
      tagTrianglesOwner(built.surfaceTriangles, { kind: 'spline', id: wsp.id });
      tagTrianglesOwner(built.skirtTriangles, { kind: 'spline', id: wsp.id });
      tagTrianglesColor(built.surfaceTriangles, wsp.color);
      workTriangles.push(...built.surfaceTriangles);
      skirtTriangles.push(...built.skirtTriangles);
    }
  }

  cliffEdgeTriangles = [];
  for (const [ownerId, entry] of ownerCliffEdges.entries()) {
    tagTrianglesOwner(entry.triangles, ownerRefById.get(ownerId));
    cliffEdgeTriangles.push(...entry.triangles);
  }

  if (cache) {
    // Prune deleted entities from Tier 0 cache so memory stays bounded during editing
    for (const id of cache.entityBase.keys()) {
      if (!activeEntityIds.has(id)) {
        cache.entityBase.delete(id);
      }
    }
    cache.preObstacle = {
      key: preObstacleKey,
      workTriangles: cloneTriList(workTriangles),
      skirtTriangles,
      cliffEdgeTriangles,
      sockets,
      waterVisuals,
    };
  }
      } // end Tier 2a miss

  for (const obs of staticObstacles) {
    if (obs.kind === 'boost_pad') {
      const yawRad = ((obs.yawDeg ?? 0) * Math.PI) / 180;
      const cosY = detCos(yawRad);
      const sinY = detSin(yawRad);
      const [ox, oy, oz] = obs.position;
      const [sx, , sz] = obs.size ?? [0.7, 0.01, 1.4];
      const hx = sx * 0.5;
      const hz = sz * 0.5;
      const toXZ = (lx: number, lz: number): [number, number] => [
        ox + lx * cosY + lz * sinY,
        oz - lx * sinY + lz * cosY,
      ];
      const p0 = toXZ(-hx, hz);
      const p1 = toXZ(hx, hz);
      const p2 = toXZ(hx, -hz);
      const p3 = toXZ(-hx, -hz);
      const boostDir: Vec3Tuple = [-sinY, 0, -cosY];
      const reg = buildConvexRegion2D([p0, p1, p2, p3]);
      const imprinted = reg
        ? imprintConvexRegionsIntoTriangles(
            workTriangles,
            [reg],
            'boost',
            oy,
            holeElevNodes,
            boostDir,
            { kind: 'obstacle', id: obs.id },
            obs.color
          )
        : { triangles: workTriangles, imprintedCount: 0 };
      workTriangles = imprinted.triangles;
      if (imprinted.imprintedCount === 0) {
        const startIdx = workTriangles.length;
        const y =
          oy +
          (holeElevNodes.length > 0
            ? evalElevationForTarget(ox, oz, holeElevNodes, 'green')
            : 0);
        pushQuad(
          workTriangles,
          [p0[0], y, p0[1]],
          [p1[0], y, p1[1]],
          [p2[0], y, p2[1]],
          [p3[0], y, p3[1]],
          'boost',
          true
        );
        for (let i = startIdx; i < workTriangles.length; i++) {
          workTriangles[i].boostDirection = boostDir;
          workTriangles[i].ownerRef = { kind: 'obstacle', id: obs.id };
          if (obs.color) workTriangles[i].customColor = obs.color;
        }
      }
      continue;
    }
    const obsStart = workTriangles.length;
    appendObstacleTriangles(obs, workTriangles);
    tagTrianglesOwner(workTriangles, { kind: 'obstacle', id: obs.id }, obsStart);
    tagTrianglesColor(workTriangles, obs.color, obsStart);
  }

  // Compile composable 3D SolidPrimitives (arbitrary colors & custom physics)
  if (hole.solids && hole.solids.length > 0) {
    for (const solid of hole.solids) {
      const solidStart = workTriangles.length;
      workTriangles.push(...buildSolidTriangles(solid));
      tagTrianglesOwner(workTriangles, { kind: 'solid', id: solid.id }, solidStart);
    }
  }

  if (cache) {
    cache.preCup = {
      key: preCupKey,
      workTriangles,
      skirtTriangles,
      cliffEdgeTriangles,
      sockets,
      waterVisuals,
    };
  }
    } // end Tier 2b miss

  // First sample each cup's exact flush surface position & normal, then cut
  // real cylindrical 3D holes right out of the playable triangles!
  sampledCups = hole.cups.map((cup) => {
    const sampled = sampleSurfaceAtXZ(
      cup.position[0],
      cup.position[2],
      cup.position[1],
      workTriangles
    );
    const pos: Vec3Tuple = [
      cup.position[0],
      sampled ? sampled.y : cup.position[1],
      cup.position[2],
    ];
    const normal: Vec3Tuple = sampled ? [...sampled.normal] : [0, 1, 0];
    return { cup, pos, normal };
  });

  cutTriangles = workTriangles;
  for (const sc of sampledCups) {
    cutTriangles = cutCupHoleFromTriangles(
      cutTriangles,
      sc.pos[0],
      sc.pos[1],
      sc.pos[2],
      CUP_RADIUS,
      sc.normal
    );
  }

  // Cut real circular floor holes into playable greens for in-green Pipe Hole tubes (`entryHole: true`)
  pipeHoleVisuals = [];
  for (const spline of hole.splines) {
    if (
      isPipeSplineProfile(spline.profile) &&
      spline.entryHole &&
      !spline.closed &&
      spline.points.length >= 2
    ) {
      const p0 = spline.points[0].position;
      const holeR = Math.max(
        0.055,
        Math.min(0.16, spline.entryHoleRadius ?? 0.075)
      );
      const sampled = sampleSurfaceAtXZ(p0[0], p0[2], p0[1], workTriangles);
      const holePos: Vec3Tuple = [
        p0[0],
        sampled ? sampled.y : p0[1],
        p0[2],
      ];
      const holeNormal: Vec3Tuple = sampled ? [...sampled.normal] : [0, 1, 0];
      cutTriangles = cutCupHoleFromTriangles(
        cutTriangles,
        holePos[0],
        holePos[1],
        holePos[2],
        holeR,
        holeNormal
      );
      pipeHoleVisuals.push({ pos: holePos, normal: holeNormal, radius: holeR });
    }
  }

  // Compute crease-respecting smooth per-vertex normals across curved hills,
  // banked spline decks, half-pipes, loops, and curved solids (preserving explicit
  // analytical normals on curved bumper walls) before Tier 3 caching!
  computeSmoothVertexNormals(cutTriangles);

  cutSkirtTriangles = cutTubePortalsFromSkirts(skirtTriangles, hole.splines);
  skirtColliderTriangles = cutSkirtTriangles.map((t) => ({
    ...t,
    material: 'stone',
  }));

  // Sample flush surface-conformed tee mat vertices once and cache them in Tier 3!
  const sampledTee = sampleSurfaceAtXZ(
    hole.tee.position[0],
    hole.tee.position[2],
    hole.tee.position[1],
    workTriangles
  );
  teePos = [
    hole.tee.position[0],
    sampledTee ? sampledTee.y : hole.tee.position[1],
    hole.tee.position[2],
  ];
  const tempTeeGeo = new THREE.PlaneGeometry(0.9, 0.45, 4, 2);
  tempTeeGeo.rotateX(-Math.PI / 2);
  const teeYawRad = (hole.tee.yawDeg * Math.PI) / 180;
  const cosTeeYaw = detCos(teeYawRad);
  const sinTeeYaw = detSin(teeYawRad);
  const tempTeePosAttr = tempTeeGeo.attributes.position as THREE.BufferAttribute;
  const teeLift = 0.0045;
  teeVertices = new Float32Array(tempTeePosAttr.count * 3);
  for (let i = 0; i < tempTeePosAttr.count; i++) {
    const lx = tempTeePosAttr.getX(i);
    const lz = tempTeePosAttr.getZ(i);
    const wx = teePos[0] + lx * cosTeeYaw + lz * sinTeeYaw;
    const wz = teePos[2] - lx * sinTeeYaw + lz * cosTeeYaw;
    const sample = sampleSurfaceAtXZ(wx, wz, teePos[1], workTriangles);
    const wy = (sample ? sample.y : teePos[1]) + teeLift;
    teeVertices[i * 3] = wx;
    teeVertices[i * 3 + 1] = wy;
    teeVertices[i * 3 + 2] = wz;
  }
  tempTeeGeo.dispose();
  } // end Tier 3 miss

  const geometriesToDispose: THREE.BufferGeometry[] = [];
  const trackOwnedGeo = (geo: THREE.BufferGeometry) => {
    // Only dispose geometries owned by THIS CompiledHole instance; cache-owned
    // geometries are disposed when evicted or when HoleCompileCache.clear() runs!
    if (!cache) {
      geometriesToDispose.push(geo);
    }
  };

  let surfaceGeos: Array<{ matId: SurfaceMaterialId; geo: THREE.BufferGeometry }>;
  let lavaFlowGeo: THREE.BufferGeometry | null;
  let solidsGeo: THREE.BufferGeometry | null;
  let skirtGeo: THREE.BufferGeometry | null;
  let cliffEdgeGeo: THREE.BufferGeometry | null;
  let foamGeo: THREE.BufferGeometry | null;
  let teeGeo: THREE.BufferGeometry;

  if (cachedPostCupRef) {
    surfaceGeos = cachedPostCupRef.surfaceGeos;
    lavaFlowGeo = cachedPostCupRef.lavaFlowGeo;
    solidsGeo = cachedPostCupRef.solidsGeo;
    skirtGeo = cachedPostCupRef.skirtGeo;
    cliffEdgeGeo = cachedPostCupRef.cliffEdgeGeo;
    foamGeo = cachedPostCupRef.foamGeo;
    teeGeo = cachedPostCupRef.teeGeo;
  } else {
    // Batch static course triangles by surface material (keeps VR draw calls low!)
    const buckets = new Map<SurfaceMaterialId, PhysicsTriangle[]>();
    const lavaFlowTris: PhysicsTriangle[] = [];
    const customColoredSolidTris: PhysicsTriangle[] = [];
    const plainSkirtTris: PhysicsTriangle[] = [];
    for (const tri of cutTriangles) {
      if (
        tri.customColor &&
        tri.material !== 'fairway' &&
        tri.material !== 'water'
      ) {
        customColoredSolidTris.push(tri);
        continue;
      }
      if (tri.material === 'lava' && tri.uvs) {
        lavaFlowTris.push(tri);
        continue;
      }
      let list = buckets.get(tri.material);
      if (!list) {
        list = [];
        buckets.set(tri.material, list);
      }
      list.push(tri);
    }
    for (const tri of cutSkirtTriangles) {
      if (tri.customColor) {
        customColoredSolidTris.push(tri);
      } else {
        plainSkirtTris.push(tri);
      }
    }

    const activeGeoSlots = new Set<string>();
    surfaceGeos = [];
    for (const [matId, tris] of buckets.entries()) {
      const uvScale =
        matId === 'fairway'
          ? 1
          : matId === 'boost'
            ? 2
            : matId === 'lava'
              ? 0.55
              : 0;
      const triplanar = matId === 'lava';
      const defaultVertColor =
        matId === 'water' ? SURFACE_PALETTE.water.color : undefined;
      const slot = `surface:${matId}`;
      activeGeoSlots.add(slot);
      const hasCustomColor =
        (matId === 'fairway' || matId === 'water') &&
        tris.some((t) => Boolean(t.customColor));
      const geoSig = hasCustomColor
        ? `${hashTriArrayExact(tris)}:${tris.map((t) => t.customColor ?? '').join(',')}`
        : hashTriArrayExact(tris);
      const geo = cache
        ? cache.getOrBuildGeo(slot, geoSig, () =>
            buildBufferGeometryFromTriangles(
              tris,
              matId === 'fairway',
              uvScale,
              triplanar,
              defaultVertColor
            )
          )
        : buildBufferGeometryFromTriangles(
            tris,
            matId === 'fairway',
            uvScale,
            triplanar,
            defaultVertColor
          );
      attachFaceOwners(geo, tris);
      trackOwnedGeo(geo);
      surfaceGeos.push({ matId, geo });
    }

    if (lavaFlowTris.length > 0) {
      activeGeoSlots.add('surface:lava_flow');
      lavaFlowGeo = cache
        ? cache.getOrBuildGeo(
            'surface:lava_flow',
            hashTriArrayExact(lavaFlowTris),
            () => buildBufferGeometryFromTriangles(lavaFlowTris, false, 0.55)
          )
        : buildBufferGeometryFromTriangles(lavaFlowTris, false, 0.55);
      attachFaceOwners(lavaFlowGeo, lavaFlowTris);
      trackOwnedGeo(lavaFlowGeo);
    } else {
      lavaFlowGeo = null;
    }

    if (customColoredSolidTris.length > 0) {
      activeGeoSlots.add('surface:solids');
      const solidsHash = `${hashTriArrayExact(customColoredSolidTris)}:${customColoredSolidTris.map((t) => t.customColor ?? '').join(',')}`;
      solidsGeo = cache
        ? cache.getOrBuildGeo('surface:solids', solidsHash, () =>
            buildColoredSolidsGeometry(customColoredSolidTris)
          )
        : buildColoredSolidsGeometry(customColoredSolidTris);
      attachFaceOwners(solidsGeo, customColoredSolidTris);
      trackOwnedGeo(solidsGeo);
    } else {
      solidsGeo = null;
    }

    if (plainSkirtTris.length > 0) {
      activeGeoSlots.add('surface:skirt');
      skirtGeo = cache
        ? cache.getOrBuildGeo(
            'surface:skirt',
            hashTriArrayExact(plainSkirtTris),
            () => buildBufferGeometryFromTriangles(plainSkirtTris)
          )
        : buildBufferGeometryFromTriangles(plainSkirtTris);
      attachFaceOwners(skirtGeo, plainSkirtTris);
      trackOwnedGeo(skirtGeo);
    } else {
      skirtGeo = null;
    }

    if (cliffEdgeTriangles.length > 0) {
      activeGeoSlots.add('surface:cliff_edge');
      cliffEdgeGeo = cache
        ? cache.getOrBuildGeo(
            'surface:cliff_edge',
            hashTriArrayExact(cliffEdgeTriangles),
            () => buildBufferGeometryFromTriangles(cliffEdgeTriangles)
          )
        : buildBufferGeometryFromTriangles(cliffEdgeTriangles);
      attachFaceOwners(cliffEdgeGeo, cliffEdgeTriangles);
      trackOwnedGeo(cliffEdgeGeo);
    } else {
      cliffEdgeGeo = null;
    }

    if (waterVisuals.foamTriangles.length > 0) {
      activeGeoSlots.add('surface:waterfall_foam');
      foamGeo = cache
        ? cache.getOrBuildGeo(
            'surface:waterfall_foam',
            hashTriArrayExact(waterVisuals.foamTriangles),
            () => buildBufferGeometryFromTriangles(waterVisuals.foamTriangles)
          )
        : buildBufferGeometryFromTriangles(waterVisuals.foamTriangles);
      trackOwnedGeo(foamGeo);
    } else {
      foamGeo = null;
    }

    const buildTeeGeo = () => {
      const g = new THREE.PlaneGeometry(0.9, 0.45, 4, 2);
      g.rotateX(-Math.PI / 2);
      const teePosAttr = g.attributes.position as THREE.BufferAttribute;
      if (teeVertices && teeVertices.length === teePosAttr.count * 3) {
        for (let i = 0; i < teePosAttr.count; i++) {
          teePosAttr.setXYZ(
            i,
            teeVertices[i * 3],
            teeVertices[i * 3 + 1],
            teeVertices[i * 3 + 2]
          );
        }
      }
      teePosAttr.needsUpdate = true;
      g.computeVertexNormals();
      return g;
    };
    activeGeoSlots.add('tee-mat');
    let teeSig = 'empty';
    if (teeVertices && teeVertices.length > 0) {
      let th = 2166136261 >>> 0;
      for (let i = 0; i < teeVertices.length; i++) {
        th = Math.imul(th ^ (Math.round(teeVertices[i] * 10000) | 0), 16777619);
      }
      teeSig = `${teeVertices.length}:${th >>> 0}`;
    }
    teeGeo = cache
      ? cache.getOrBuildGeo('tee-mat', teeSig, buildTeeGeo)
      : buildTeeGeo();
    trackOwnedGeo(teeGeo);

    if (cache) {
      cache.pruneGeoSlots(activeGeoSlots);
      cache.postCup = {
        key: postCupKey,
        cutTriangles,
        cutSkirtTriangles,
        skirtColliderTriangles,
        cliffEdgeTriangles,
        sampledCups,
        pipeHoleVisuals,
        teePos,
        teeVertices: teeVertices ?? new Float32Array(0),
        sockets,
        waterVisuals,
        surfaceGeos,
        lavaFlowGeo,
        solidsGeo,
        skirtGeo,
        cliffEdgeGeo,
        foamGeo,
        teeGeo,
      };
    }
  }

  for (const { matId, geo } of surfaceGeos) {
    const mesh = new THREE.Mesh(geo, materials.surfaces[matId]);
    mesh.receiveShadow = matId !== 'lava';
    mesh.castShadow =
      matId === 'wood_bumper' ||
      matId === 'elastic_bumper' ||
      matId === 'stone';
    mesh.name = `surface:${matId}`;
    renderGroup.add(mesh);
  }

  if (lavaFlowGeo) {
    const lavaFlowMesh = new THREE.Mesh(lavaFlowGeo, materials.lavaFlow);
    lavaFlowMesh.receiveShadow = false;
    lavaFlowMesh.castShadow = false;
    lavaFlowMesh.name = 'surface:lava_flow';
    renderGroup.add(lavaFlowMesh);
  }

  if (solidsGeo) {
    const solidsMesh = new THREE.Mesh(solidsGeo, materials.solids);
    solidsMesh.receiveShadow = true;
    solidsMesh.castShadow = true;
    solidsMesh.name = 'surface:solids';
    renderGroup.add(solidsMesh);
  }

  if (skirtGeo) {
    const skirtMesh = new THREE.Mesh(skirtGeo, materials.skirt);
    skirtMesh.receiveShadow = true;
    skirtMesh.castShadow = true;
    skirtMesh.name = 'surface:skirt';
    renderGroup.add(skirtMesh);
  }

  if (cliffEdgeGeo) {
    const cliffEdgeMesh = new THREE.Mesh(cliffEdgeGeo, materials.cliffEdge);
    cliffEdgeMesh.receiveShadow = true;
    cliffEdgeMesh.name = 'surface:cliff_edge';
    renderGroup.add(cliffEdgeMesh);
  }

  if (foamGeo) {
    const foamMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xf0f9ff,
        flatShading: true,
        transparent: true,
        opacity: 0.86,
        side: THREE.DoubleSide,
      })
    );
    const foamMesh = new THREE.Mesh(foamGeo, foamMat);
    foamMesh.name = 'surface:waterfall_foam';
    renderGroup.add(foamMesh);
  }

  const teeMesh = new THREE.Mesh(teeGeo, materials.teeMat);
  teeMesh.receiveShadow = true;
  teeMesh.name = 'tee-mat';
  teeMesh.userData.designerOwner = { kind: 'tee', id: 'tee' };
  renderGroup.add(teeMesh);

  // Cup-like rim collars for in-green Pipe Hole tubes (visually distinct metallic sky-ring, no flagpole)
  for (const ph of pipeHoleVisuals) {
    const rimGeo = new THREE.RingGeometry(
      ph.radius * 0.96,
      ph.radius + 0.016,
      CUP_CUTOUT_SIDES
    );
    rimGeo.rotateX(-Math.PI / 2);
    geometriesToDispose.push(rimGeo);
    const rimMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0x38bdf8,
        flatShading: true,
        side: THREE.DoubleSide,
      })
    );
    const rimMesh = new THREE.Mesh(rimGeo, rimMat);
    rimMesh.position.set(ph.pos[0], ph.pos[1] + 0.0018, ph.pos[2]);
    const phNorm = new THREE.Vector3(
      ph.normal[0],
      ph.normal[1],
      ph.normal[2]
    ).normalize();
    rimMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), phNorm);
    rimMesh.name = 'pipe-hole-rim';
    renderGroup.add(rimMesh);
  }

  // Cups & flags (sitting inside the real cut cylindrical holes!)
  const compiledCups: CompiledCup[] = [];
  for (const sc of sampledCups) {
    const compiled = buildCupVisual(sc.cup, sc.pos, sc.normal, materials);
    compiled.flagGroup.userData.designerOwner = { kind: 'cup', id: sc.cup.id };
    renderGroup.add(compiled.flagGroup);
    compiledCups.push(compiled);
  }

  // Decorative props + exact 1:1 low-poly prop colliders + Clubhouse signboard mount
  let boardMountTransform: {
    position: THREE.Vector3;
    quaternion: THREE.Quaternion;
  } | null = null;
  const propColliderTriangles: PhysicsTriangle[] = [];
  const activePropIds = new Set<string>();

  for (const prop of hole.props) {
    activePropIds.add(prop.id);
    const obj = buildPropObject(prop);
    obj.userData.designerOwner = { kind: 'prop', id: prop.id };
    renderGroup.add(obj);

    const colliderMat = getPropColliderMaterial(prop.kind);
    if (colliderMat) {
      if (cache) {
        const propSig = JSON.stringify(prop);
        const cachedProp = cache.propColliders.get(prop.id);
        if (cachedProp && cachedProp.sig === propSig) {
          cacheStats.cachedEntities++;
          propColliderTriangles.push(...cachedProp.triangles);
        } else {
          cacheStats.rebuiltEntities++;
          const extracted: PhysicsTriangle[] = [];
          extractObjectColliderTriangles(
            obj,
            colliderMat,
            extracted,
            prop.walkable === false
          );
          cache.propColliders.set(prop.id, {
            sig: propSig,
            triangles: extracted,
          });
          propColliderTriangles.push(...extracted);
        }
      } else {
        extractObjectColliderTriangles(
          obj,
          colliderMat,
          propColliderTriangles,
          prop.walkable === false
        );
      }
    }

    if (prop.kind === 'signboard' && !boardMountTransform) {
      const yawRad = ((prop.yawDeg ?? 0) * Math.PI) / 180;
      const pitchRad = ((prop.pitchDeg ?? 0) * Math.PI) / 180;
      const rollRad = ((prop.rollDeg ?? 0) * Math.PI) / 180;
      const quat = new THREE.Quaternion().setFromEuler(
        new THREE.Euler(pitchRad, yawRad, rollRad, 'YXZ')
      );
      const offset = new THREE.Vector3(0, 1.55, 0.075).applyQuaternion(quat);
      boardMountTransform = {
        position: new THREE.Vector3(
          prop.position[0],
          prop.position[1],
          prop.position[2]
        ).add(offset),
        quaternion: quat,
      };
    }
  }

  if (cache) {
    for (const id of cache.propColliders.keys()) {
      if (!activePropIds.has(id)) {
        cache.propColliders.delete(id);
      }
    }
  }

  const allColliderTriangles = [
    ...cutTriangles,
    ...skirtColliderTriangles,
    ...propColliderTriangles,
  ];

  // Deterministic animated obstacles & keyframe motion-path assemblies!
  const { specs: motionSpecs, visuals: motionVisuals } =
    motionRoots.length > 0
      ? buildMotionAssemblies(rawHole, motionRoots, materials)
      : { specs: [], visuals: [] };
  const movingObstacles = new MovingObstacleController(
    hole.obstacles,
    motionSpecs,
    motionVisuals
  );
  renderGroup.add(movingObstacles.group);

  const bounds = new THREE.Box3().setFromObject(renderGroup);

  return {
    holeId: hole.id,
    gravity: resolveHoleGravity(hole),
    renderGroup,
    staticTriangles: allColliderTriangles,
    movingObstacles,
    cups: compiledCups,
    tee: {
      position: teePos,
      yawDeg: hole.tee.yawDeg,
    },
    bounds,
    sockets,
    waterfalls: waterVisuals.waterfalls,
    waterAudioSources: waterVisuals.audioSources,
    riverFlowPaths: waterVisuals.flowPaths,
    lavaPonds: waterVisuals.lavaPonds,
    updateLava(elapsedSec: number): void {
      materials.updateLava(elapsedSec);
    },
    boardMountTransform,
    ...(cache ? { cacheStats } : {}),
    dispose(): void {
      for (const geo of geometriesToDispose) {
        geo.dispose();
      }
      movingObstacles.dispose();
      materials.dispose();
    },
  };
}
