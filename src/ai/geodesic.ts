import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import type { TriangleBVH } from '../physics/bvh.ts';
import { SURFACE_PHYSICS } from '../physics/constants.ts';
import type { PhysicsCupTarget } from '../physics/world.ts';

const GRID_CELL_SIZE = 0.4;
const LAYER_MERGE_DY = 0.42;
const MAX_UPHILL_STEP = 0.36;
const MAX_DOWNHILL_DROP = 3.6;
const WALL_CHECK_LIFT = 0.09;
const MAX_GRID_NODES = 18000;

interface GeodesicNode {
  id: number;
  gx: number;
  gz: number;
  x: number;
  y: number;
  z: number;
  material: SurfaceMaterialId;
  normalY: number;
  isDynamic: boolean;
  distToCup: number;
  nextTowardCup: number;
  incoming: Array<{ from: number; cost: number }>;
}

export interface PathElevationProfile {
  /** Highest point along the path above startPos[1] (catches intermediate hills & ridges). */
  maxRise: number;
  /** Net height change endPos[1] - startPos[1]. */
  netDeltaY: number;
  /** Average rolling friction coefficient along the path (accounts for ice vs fairway vs sand). */
  avgFriction: number;
  /** Total path length along the queried segment/chain. */
  pathLength: number;
}

function isPlayableNavMaterial(mat: SurfaceMaterialId): boolean {
  return mat !== 'oob' && mat !== 'water' && mat !== 'lava';
}

function materialNavWeight(mat: SurfaceMaterialId): number {
  switch (mat) {
    case 'fairway':
    case 'boost':
    case 'ice':
      return 1.0;
    case 'stone':
    case 'wood_bumper':
    case 'elastic_bumper':
      return 1.15;
    case 'rough':
    case 'dirt':
      return 1.35;
    case 'sand':
      return 1.55;
    default:
      return 2.0;
  }
}

/**
 * Tests whether a 3D segment (p0 -> p1) intersects a triangle (Moller-Trumbore).
 */
function segmentIntersectsTriangle(
  p0x: number,
  p0y: number,
  p0z: number,
  p1x: number,
  p1y: number,
  p1z: number,
  tri: PhysicsTriangle
): boolean {
  const dx = p1x - p0x;
  const dy = p1y - p0y;
  const dz = p1z - p0z;

  const ax = tri.a[0];
  const ay = tri.a[1];
  const az = tri.a[2];
  const e1x = tri.b[0] - ax;
  const e1y = tri.b[1] - ay;
  const e1z = tri.b[2] - az;
  const e2x = tri.c[0] - ax;
  const e2y = tri.c[1] - ay;
  const e2z = tri.c[2] - az;

  const hx = dy * e2z - dz * e2y;
  const hy = dz * e2x - dx * e2z;
  const hz = dx * e2y - dy * e2x;
  const det = e1x * hx + e1y * hy + e1z * hz;
  if (Math.abs(det) < 1e-8) return false;

  const invDet = 1 / det;
  const sx = p0x - ax;
  const sy = p0y - ay;
  const sz = p0z - az;
  const u = (sx * hx + sy * hy + sz * hz) * invDet;
  if (u < -1e-4 || u > 1 + 1e-4) return false;

  const qx = sy * e1z - sz * e1y;
  const qy = sz * e1x - sx * e1z;
  const qz = sx * e1y - sy * e1x;
  const v = (dx * qx + dy * qy + dz * qz) * invDet;
  if (v < -1e-4 || u + v > 1 + 1e-4) return false;

  const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
  return t > 0.02 && t < 0.98;
}

class MinHeap {
  private readonly ids: number[] = [];
  private readonly keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, key: number): void {
    let i = this.ids.length;
    this.ids.push(id);
    this.keys.push(key);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.keys[parent] <= key) break;
      this.ids[i] = this.ids[parent];
      this.keys[i] = this.keys[parent];
      i = parent;
    }
    this.ids[i] = id;
    this.keys[i] = key;
  }

  pop(): { id: number; key: number } {
    const id = this.ids[0];
    const key = this.keys[0];
    const lastId = this.ids.pop()!;
    const lastKey = this.keys.pop()!;
    if (this.ids.length > 0) {
      let i = 0;
      const n = this.ids.length;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < n && this.keys[left] < lastKey) {
          smallest = left;
        }
        if (
          right < n &&
          this.keys[right] < (smallest === i ? lastKey : this.keys[left])
        ) {
          smallest = right;
        }
        if (smallest === i) break;
        this.ids[i] = this.ids[smallest];
        this.keys[i] = this.keys[smallest];
        i = smallest;
      }
      this.ids[i] = lastId;
      this.keys[i] = lastKey;
    }
    return { id, key };
  }
}

/**
 * Multi-layer 3D playable-surface geodesic distance field built directly from
 * compiled static + dynamic triangles and BVH. Supports:
 *  - Backwards Dijkstra from all cups with wall clearance checks
 *  - Moving-platform & jump-gap bridge links
 *  - Line-of-sight string-pulled aiming (never aims into corner walls!)
 *  - Ridge/hill elevation & surface-friction profiling along paths
 *  - Homotopy / obstacle-separation tests for accurate route clustering
 */
export class HoleGeodesicField {
  private readonly nodes: GeodesicNode[] = [];
  private readonly columns = new Map<string, number[]>();
  private readonly cups: readonly PhysicsCupTarget[];
  private readonly triangles: readonly PhysicsTriangle[];
  private readonly dynamicTriangles: readonly PhysicsTriangle[];
  private readonly bvh: TriangleBVH;
  private readonly scratchCandidates: number[] = [];

  constructor(
    triangles: readonly PhysicsTriangle[],
    bvh: TriangleBVH,
    cups: readonly PhysicsCupTarget[],
    teePos?: Vec3Tuple,
    dynamicTriangles: readonly PhysicsTriangle[] = []
  ) {
    this.triangles = triangles;
    this.dynamicTriangles = dynamicTriangles;
    this.bvh = bvh;
    this.cups = cups;
    this.build(teePos);
  }

  private colKey(gx: number, gz: number): string {
    return `${gx},${gz}`;
  }

  private addSample(
    x: number,
    y: number,
    z: number,
    material: SurfaceMaterialId,
    normalY = 1,
    isDynamic = false
  ): number {
    const gx = Math.round(x / GRID_CELL_SIZE);
    const gz = Math.round(z / GRID_CELL_SIZE);
    const key = this.colKey(gx, gz);
    let col = this.columns.get(key);
    if (col) {
      for (let i = 0; i < col.length; i++) {
        const node = this.nodes[col[i]];
        if (Math.abs(node.y - y) <= LAYER_MERGE_DY) {
          if (
            materialNavWeight(material) < materialNavWeight(node.material)
          ) {
            node.material = material;
          }
          if (y > node.y) {
            node.y = y;
            node.normalY = normalY;
          }
          if (!isDynamic) node.isDynamic = false;
          return node.id;
        }
      }
    }
    if (this.nodes.length >= MAX_GRID_NODES) {
      return -1;
    }
    const id = this.nodes.length;
    this.nodes.push({
      id,
      gx,
      gz,
      x: gx * GRID_CELL_SIZE,
      y,
      z: gz * GRID_CELL_SIZE,
      material,
      normalY,
      isDynamic,
      distToCup: Number.POSITIVE_INFINITY,
      nextTowardCup: -1,
      incoming: [],
    });
    if (!col) {
      col = [];
      this.columns.set(key, col);
    }
    col.push(id);
    return id;
  }

  isSegmentBlockedByWall(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    liftY = WALL_CHECK_LIFT
  ): boolean {
    const p0y = y0 + liftY;
    const p1y = y1 + liftY;
    const minX = Math.min(x0, x1) - 0.04;
    const maxX = Math.max(x0, x1) + 0.04;
    const minY = Math.min(p0y, p1y) - 0.05;
    const maxY = Math.max(p0y, p1y) + 0.16;
    const minZ = Math.min(z0, z1) - 0.04;
    const maxZ = Math.max(z0, z1) + 0.04;

    const cands = this.scratchCandidates;
    cands.length = 0;
    this.bvh.queryAABB(minX, minY, minZ, maxX, maxY, maxZ, cands);
    for (let i = 0; i < cands.length; i++) {
      const tri = this.triangles[cands[i]];
      if (Math.abs(tri.normal[1]) > 0.62) continue;
      if (segmentIntersectsTriangle(x0, p0y, z0, x1, p1y, z1, tri)) {
        return true;
      }
    }
    return false;
  }

  isTransitionBlockedByWall(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number
  ): boolean {
    // Check two heights (low rail + upper rail) so 14 cm bumper walls never leak on steps/slopes
    return (
      this.isSegmentBlockedByWall(x0, y0, z0, x1, y1, z1, 0.055) ||
      this.isSegmentBlockedByWall(x0, y0, z0, x1, y1, z1, 0.135)
    );
  }
  /**
   * Returns true if there is playable non-hazard ground near `(x, y, z)`
   * (used for homotopy separation checks across water/OOB gaps).
   */
  hasPlayableSurfaceAt(x: number, y: number, z: number): boolean {
    const gx0 = Math.round(x / GRID_CELL_SIZE);
    const gz0 = Math.round(z / GRID_CELL_SIZE);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const col = this.columns.get(this.colKey(gx0 + dx, gz0 + dz));
        if (!col) continue;
        for (let i = 0; i < col.length; i++) {
          const n = this.nodes[col[i]];
          if (Math.abs(n.y - y) <= 0.55) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * Checks whether two tee-to-cup trajectories are topologically distinct
   * (homotopy barrier test): returns `true` only if the chords between them
   * cross a solid wall/obstacle, water/OOB gap, or separate elevation layer.
   * Prevents open-fairway rail-bank variants from being reported as separate routes!
   */
  arePathsTopologicallyDistinct(
    pathA: readonly Vec3Tuple[],
    pathB: readonly Vec3Tuple[],
    usedJumpA: boolean,
    usedJumpB: boolean
  ): boolean {
    const n = Math.min(pathA.length, pathB.length);
    if (n < 4) return false;

    const closestOn = (
      pt: Vec3Tuple,
      poly: readonly Vec3Tuple[]
    ): { point: Vec3Tuple; dist: number } => {
      let bestPt = poly[0];
      let bestDist = Number.POSITIVE_INFINITY;
      for (let j = 0; j < poly.length; j++) {
        const q = poly[j];
        const d = Math.hypot(pt[0] - q[0], pt[1] - q[1], pt[2] - q[2]);
        if (d < bestDist) {
          bestDist = d;
          bestPt = q;
        }
      }
      return { point: bestPt, dist: bestDist };
    };

    // Phase-invariant symmetric separation: immune to arc-length shift when
    // one path rolls slightly farther past the cup or climbs a loop at a different pace!
    let maxMinSep = 0;
    let sumMinSep = 0;
    for (let i = 0; i < pathA.length; i++) {
      const c = closestOn(pathA[i], pathB);
      sumMinSep += c.dist;
      if (c.dist > maxMinSep) maxMinSep = c.dist;
    }
    for (let i = 0; i < pathB.length; i++) {
      const c = closestOn(pathB[i], pathA);
      sumMinSep += c.dist;
      if (c.dist > maxMinSep) maxMinSep = c.dist;
    }
    const avgMinSep = sumMinSep / (pathA.length + pathB.length);
    // Physically very close everywhere -> same route
    if (avgMinSep < 0.52 && maxMinSep < 1.15) return false;

    // Distinct airborne jump over an open gap/obstacle
    if (usedJumpA !== usedJumpB && maxMinSep > 1.2) {
      return true;
    }

    const countBarriers = (
      src: readonly Vec3Tuple[],
      dst: readonly Vec3Tuple[]
    ): number => {
      let hits = 0;
      for (let i = 2; i < src.length - 2; i++) {
        const a = src[i];
        const nearest = closestOn(a, dst);
        if (nearest.dist < 0.42) continue;
        const b = nearest.point;

        // Distinct vertical deck/bridge vs lower fairway
        if (Math.abs(a[1] - b[1]) > 0.55) {
          hits++;
          continue;
        }

        // Solid obstacle / divider wall between the two paths
        if (
          this.isSegmentBlockedByWall(a[0], a[1], a[2], b[0], b[1], b[2], 0.09)
        ) {
          hits++;
          continue;
        }

        // Midpoint over water / OOB void / off-course gap between split lanes
        const mx = (a[0] + b[0]) * 0.5;
        const my = (a[1] + b[1]) * 0.5;
        const mz = (a[2] + b[2]) * 0.5;
        if (nearest.dist > 0.9 && !this.hasPlayableSurfaceAt(mx, my, mz)) {
          hits++;
        }
      }
      return hits;
    };

    const barrierHits = Math.max(
      countBarriers(pathA, pathB),
      countBarriers(pathB, pathA)
    );
    return barrierHits >= 2;
  }

  private rasterizeTriangles(
    tris: readonly PhysicsTriangle[],
    isDynamic: boolean
  ): void {
    for (let i = 0; i < tris.length; i++) {
      const tri = tris[i];
      if (tri.offCourse) continue;
      if (tri.normal[1] < 0.32) continue;
      if (!isPlayableNavMaterial(tri.material)) continue;

      const ax = tri.a[0];
      const ay = tri.a[1];
      const az = tri.a[2];
      const bx = tri.b[0];
      const by = tri.b[1];
      const bz = tri.b[2];
      const cx = tri.c[0];
      const cy = tri.c[1];
      const cz = tri.c[2];

      this.addSample(
        (ax + bx + cx) / 3,
        (ay + by + cy) / 3,
        (az + bz + cz) / 3,
        tri.material,
        tri.normal[1],
        isDynamic
      );

      const minGx = Math.floor(Math.min(ax, bx, cx) / GRID_CELL_SIZE);
      const maxGx = Math.ceil(Math.max(ax, bx, cx) / GRID_CELL_SIZE);
      const minGz = Math.floor(Math.min(az, bz, cz) / GRID_CELL_SIZE);
      const maxGz = Math.ceil(Math.max(az, bz, cz) / GRID_CELL_SIZE);

      const v0x = cx - ax;
      const v0z = cz - az;
      const v1x = bx - ax;
      const v1z = bz - az;
      const dot00 = v0x * v0x + v0z * v0z;
      const dot01 = v0x * v1x + v0z * v1z;
      const dot11 = v1x * v1x + v1z * v1z;
      const denom = dot00 * dot11 - dot01 * dot01;
      if (Math.abs(denom) < 1e-8) continue;
      const invDenom = 1 / denom;

      for (let gx = minGx; gx <= maxGx; gx++) {
        const px = gx * GRID_CELL_SIZE;
        for (let gz = minGz; gz <= maxGz; gz++) {
          const pz = gz * GRID_CELL_SIZE;
          const v2x = px - ax;
          const v2z = pz - az;
          const dot02 = v0x * v2x + v0z * v2z;
          const dot12 = v1x * v2x + v1z * v2z;
          const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
          const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
          if (u >= -0.05 && v >= -0.05 && u + v <= 1.05) {
            const w = 1 - u - v;
            const py = w * ay + v * by + u * cy;
            this.addSample(px, py, pz, tri.material, tri.normal[1], isDynamic);
          }
        }
      }
    }
  }

  private build(teePos?: Vec3Tuple): void {
    // 1. Rasterize static + playable moving platform surfaces onto multi-layer XZ grid
    this.rasterizeTriangles(this.triangles, false);
    if (this.dynamicTriangles.length > 0) {
      this.rasterizeTriangles(this.dynamicTriangles, true);
    }

    if (teePos) {
      this.addSample(teePos[0], teePos[1], teePos[2], 'fairway');
    }
    const cupNodeIds: number[] = [];
    for (const cup of this.cups) {
      const cid = this.addSample(
        cup.position[0],
        cup.position[1],
        cup.position[2],
        'fairway'
      );
      if (cid >= 0) cupNodeIds.push(cid);
    }

    // 2. Connect 8-neighbor cells with wall clearance checks
    const offsets: ReadonlyArray<readonly [number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ];

    for (let i = 0; i < this.nodes.length; i++) {
      const a = this.nodes[i];
      let neighborCount = 0;
      for (let oi = 0; oi < offsets.length; oi++) {
        const [ox, oz] = offsets[oi];
        const col = this.columns.get(this.colKey(a.gx + ox, a.gz + oz));
        if (!col) continue;
        for (let ci = 0; ci < col.length; ci++) {
          const b = this.nodes[col[ci]];
          const dy = b.y - a.y;
          if (dy > MAX_UPHILL_STEP || dy < -MAX_DOWNHILL_DROP) continue;
          if (this.isTransitionBlockedByWall(a.x, a.y, a.z, b.x, b.y, b.z)) {
            continue;
          }
          const dist = Math.hypot(b.x - a.x, dy, b.z - a.z);
          const slopePenalty = dy > 0 ? 1 + dy * 0.75 : 1;
          const dynPenalty = a.isDynamic || b.isDynamic ? 1.35 : 1;
          const cost =
            dist * materialNavWeight(b.material) * slopePenalty * dynPenalty;
          b.incoming.push({ from: a.id, cost });
          neighborCount++;
        }
      }

      // Add jump-gap / drop-bridge links from border/ramp/dynamic edge cells
      // so Dijkstra still finds valid routes across jump gaps & moving ferries!
      if (neighborCount < 6 || a.normalY < 0.94 || a.isDynamic) {
        const jumpDirs: ReadonlyArray<readonly [number, number]> = [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
          [1, 1],
          [1, -1],
          [-1, 1],
          [-1, -1],
        ];
        for (let di = 0; di < jumpDirs.length; di++) {
          const [dx, dz] = jumpDirs[di];
          // Only bridge gaps where the immediate 1-step cell is empty
          if (this.columns.has(this.colKey(a.gx + dx, a.gz + dz))) continue;
          for (let step = 2; step <= 7; step++) {
            const col = this.columns.get(
              this.colKey(a.gx + dx * step, a.gz + dz * step)
            );
            if (!col) continue;
            for (let ci = 0; ci < col.length; ci++) {
              const b = this.nodes[col[ci]];
              const dy = b.y - a.y;
              if (dy > 0.75 || dy < -4.5) continue;
              // Never bridge jump links straight through a bumper rail or divider wall!
              if (
                this.isSegmentBlockedByWall(a.x, a.y, a.z, b.x, b.y, b.z, 0.07) ||
                this.isSegmentBlockedByWall(a.x, a.y, a.z, b.x, b.y, b.z, 0.18) ||
                this.isSegmentBlockedByWall(a.x, a.y, a.z, b.x, b.y, b.z, 0.34)
              ) {
                continue;
              }
              const dist = Math.hypot(b.x - a.x, dy, b.z - a.z);
              // Heavily penalize jump gaps so Dijkstra only uses them when no connected fairway exists
              b.incoming.push({ from: a.id, cost: dist * 3.2 + 3.5 });
            }
            break;
          }
        }
      }
    }

    // 3. Backwards Dijkstra from all cup nodes
    const heap = new MinHeap();
    for (const cid of cupNodeIds) {
      this.nodes[cid].distToCup = 0;
      this.nodes[cid].nextTowardCup = cid;
      heap.push(cid, 0);
    }

    while (heap.size > 0) {
      const { id: curId, key: curDist } = heap.pop();
      const cur = this.nodes[curId];
      if (curDist > cur.distToCup + 1e-6) continue;
      for (let i = 0; i < cur.incoming.length; i++) {
        const edge = cur.incoming[i];
        const prev = this.nodes[edge.from];
        const nextDist = curDist + edge.cost;
        if (nextDist < prev.distToCup - 1e-6) {
          prev.distToCup = nextDist;
          prev.nextTowardCup = curId;
          heap.push(prev.id, nextDist);
        }
      }
    }
  }

  private findNearestNode(pos: Vec3Tuple): GeodesicNode | null {
    const gx0 = Math.round(pos[0] / GRID_CELL_SIZE);
    const gz0 = Math.round(pos[2] / GRID_CELL_SIZE);
    let best: GeodesicNode | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let dx = -2; dx <= 2; dx++) {
      for (let dz = -2; dz <= 2; dz++) {
        const col = this.columns.get(this.colKey(gx0 + dx, gz0 + dz));
        if (!col) continue;
        for (let i = 0; i < col.length; i++) {
          const n = this.nodes[col[i]];
          const dHoriz = Math.hypot(n.x - pos[0], n.z - pos[2]);
          const dVert = Math.abs(n.y - pos[1]);
          if (dVert > 0.95) continue;
          const score = dHoriz + dVert * 2.2;
          if (score < bestScore) {
            bestScore = score;
            best = n;
          }
        }
      }
    }
    return best;
  }

  sampleDirectDistance(pos: Vec3Tuple): number {
    let best = Number.POSITIVE_INFINITY;
    for (const cup of this.cups) {
      const d = Math.hypot(
        cup.position[0] - pos[0],
        cup.position[1] - pos[1],
        cup.position[2] - pos[2]
      );
      if (d < best) best = d;
    }
    return best;
  }

  getNearestCupPosition(pos: Vec3Tuple): Vec3Tuple {
    let bestCup = this.cups[0];
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cup of this.cups) {
      const d = Math.hypot(
        cup.position[0] - pos[0],
        cup.position[1] - pos[1],
        cup.position[2] - pos[2]
      );
      if (d < bestDist) {
        bestDist = d;
        bestCup = cup;
      }
    }
    return bestCup ? bestCup.position : [0, 0, 0];
  }

  sampleDistance(pos: Vec3Tuple): number {
    const direct = this.sampleDirectDistance(pos);
    const node = this.findNearestNode(pos);
    if (!node || !Number.isFinite(node.distToCup)) {
      return direct * 1.45;
    }
    const localOffset = Math.hypot(node.x - pos[0], node.z - pos[2]);
    return Math.min(node.distToCup + localOffset, direct * 4.5 + 3.0);
  }

  isStaticallyConnected(pos: Vec3Tuple): boolean {
    const node = this.findNearestNode(pos);
    return Boolean(node && Number.isFinite(node.distToCup));
  }

  /**
   * String-pulled line-of-sight waypoint along the geodesic path from `pos`:
   * walks forward along the shortest path as far as a clear, unobstructed line
   * of sight exists (never cutting through a corner wall!).
   */
  sampleLineOfSightWaypoint(pos: Vec3Tuple, maxHops = 24): Vec3Tuple {
    const start = this.findNearestNode(pos);
    if (!start || !Number.isFinite(start.distToCup)) {
      return this.getNearestCupPosition(pos);
    }

    let bestNode = start;
    let cur = start;
    for (let step = 0; step < maxHops; step++) {
      if (cur.nextTowardCup < 0 || cur.nextTowardCup === cur.id) {
        bestNode = cur;
        break;
      }
      const next = this.nodes[cur.nextTowardCup];
      if (!next) break;
      // Stop pulling if straight line from `pos` to `next` hits a wall or jumps over a void
      if (
        step >= 1 &&
        this.isSegmentBlockedByWall(pos[0], pos[1], pos[2], next.x, next.y, next.z)
      ) {
        break;
      }
      if (step >= 2) {
        const mx = (pos[0] + next.x) * 0.5;
        const my = (pos[1] + next.y) * 0.5;
        const mz = (pos[2] + next.z) * 0.5;
        if (!this.hasPlayableSurfaceAt(mx, my, mz)) {
          break;
        }
      }
      bestNode = next;
      cur = next;
    }

    // If we reached the cup node with clear line of sight, aim at the exact cup center!
    if (bestNode.distToCup < 0.5) {
      const cup = this.getNearestCupPosition(pos);
      if (
        !this.isSegmentBlockedByWall(
          pos[0],
          pos[1],
          pos[2],
          cup[0],
          cup[1],
          cup[2]
        )
      ) {
        return cup;
      }
    }

    return [bestNode.x, bestNode.y, bestNode.z];
  }

  /**
   * Returns a string-pulled descent heading (`aimYawRad`, where `0 = -Z`)
   * pointing down the open corridor toward the farthest visible geodesic apex.
   */
  sampleDescentYaw(pos: Vec3Tuple, maxHops = 24): number | null {
    const start = this.findNearestNode(pos);
    if (!start || !Number.isFinite(start.distToCup)) return null;
    const target = this.sampleLineOfSightWaypoint(pos, maxHops);
    const dx = target[0] - pos[0];
    const dz = target[2] - pos[2];
    if (Math.hypot(dx, dz) < 0.05) {
      const cup = this.getNearestCupPosition(pos);
      return Math.atan2(-(cup[0] - pos[0]), -(cup[2] - pos[2]));
    }
    return Math.atan2(-dx, -dz);
  }

  /**
   * Samples peak intermediate elevation (`maxRise`) and average surface rolling
   * friction between `fromPos` and `toPos` so speed estimation accurately handles
   * ridges (e.g. Twin Ridges), uphill ramps, sand traps, and low-friction ice!
   */
  samplePathElevationProfile(
    fromPos: Vec3Tuple,
    toPos: Vec3Tuple
  ): PathElevationProfile {
    const dx = toPos[0] - fromPos[0];
    const dz = toPos[2] - fromPos[2];
    const pathLength = Math.hypot(dx, dz);
    const steps = Math.max(4, Math.min(18, Math.ceil(pathLength / 0.45)));
    let maxRise = Math.max(0, toPos[1] - fromPos[1]);
    let frictionSum = 0;
    let frictionSamples = 0;

    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const sx = fromPos[0] + dx * t;
      const sy = fromPos[1] + (toPos[1] - fromPos[1]) * t;
      const sz = fromPos[2] + dz * t;
      const node = this.findNearestNode([sx, sy, sz]);
      if (node) {
        const rise = node.y - fromPos[1];
        if (rise > maxRise) maxRise = rise;
        const props = SURFACE_PHYSICS[node.material] ?? SURFACE_PHYSICS.fairway;
        const lowRatio = props.lowSpeedFrictionRatio ?? 0.85;
        frictionSum += props.rollingFriction * (0.55 + 0.45 * lowRatio);
        frictionSamples++;
      }
    }

    const avgFriction =
      frictionSamples > 0 ? frictionSum / frictionSamples : 0.068;

    return {
      maxRise,
      netDeltaY: toPos[1] - fromPos[1],
      avgFriction,
      pathLength,
    };
  }

  findBankShotYaws(
    pos: Vec3Tuple,
    targetPos: Vec3Tuple,
    maxCandidates = 8
  ): number[] {
    const minX = Math.min(pos[0], targetPos[0]) - 4.5;
    const maxX = Math.max(pos[0], targetPos[0]) + 4.5;
    const minY = Math.min(pos[1], targetPos[1]) - 0.8;
    const maxY = Math.max(pos[1], targetPos[1]) + 1.5;
    const minZ = Math.min(pos[2], targetPos[2]) - 4.5;
    const maxZ = Math.max(pos[2], targetPos[2]) + 4.5;

    const candidates: number[] = [];
    this.bvh.queryAABB(minX, minY, minZ, maxX, maxY, maxZ, candidates);

    const seenPlanes = new Set<string>();
    const yaws: number[] = [];

    for (
      let i = 0;
      i < candidates.length && yaws.length < maxCandidates * 2;
      i++
    ) {
      const tri = this.triangles[candidates[i]];
      if (
        tri.material !== 'wood_bumper' &&
        tri.material !== 'elastic_bumper' &&
        tri.material !== 'stone'
      ) {
        continue;
      }
      // Include slightly angled rock faces & cliff ledges in bank-shot reflections
      if (Math.abs(tri.normal[1]) > 0.52) continue;

      const nLen = Math.hypot(tri.normal[0], tri.normal[2]);
      if (nLen < 0.5) continue;
      const nx = tri.normal[0] / nLen;
      const nz = tri.normal[2] / nLen;
      const planeD = nx * tri.a[0] + nz * tri.a[2];

      const pKey = `${Math.round(nx * 10)},${Math.round(nz * 10)},${Math.round(planeD * 3)}`;
      if (seenPlanes.has(pKey)) continue;
      seenPlanes.add(pKey);

      const dPos = nx * pos[0] + nz * pos[2] - planeD;
      const dTgt = nx * targetPos[0] + nz * targetPos[2] - planeD;
      if (dPos <= 0.08 || dTgt <= 0.05) continue;

      const mx = targetPos[0] - 2 * dTgt * nx;
      const mz = targetPos[2] - 2 * dTgt * nz;

      const rx = mx - pos[0];
      const rz = mz - pos[2];
      const rLen = Math.hypot(rx, rz);
      if (rLen < 0.25) continue;

      const tHit = dPos / (dPos + dTgt);
      const hx = pos[0] + rx * tHit;
      const hz = pos[2] + rz * tHit;
      const triCx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
      const triCz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
      if (Math.hypot(hx - triCx, hz - triCz) > 3.2) continue;

      const yaw = Math.atan2(-rx, -rz);
      if (
        yaws.some((existing) => {
          let diff = Math.abs(existing - yaw) % (Math.PI * 2);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          return diff < 0.07;
        })
      ) {
        continue;
      }
      yaws.push(yaw);
    }

    return yaws.slice(0, maxCandidates);
  }
}
