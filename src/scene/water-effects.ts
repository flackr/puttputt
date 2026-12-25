import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  CompiledLavaPond,
  CompiledRiverFlowPath,
  CompiledWaterfall,
  LiquidVisualKind,
} from '../course/water-builder.ts';

interface WaterParticle {
  active: boolean;
  age: number;
  life: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  gravity: number;
  drag: number;
  r: number;
  g: number;
  b: number;
}

interface RippleSlot {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  active: boolean;
  age: number;
  life: number;
  maxScale: number;
}

interface LavaGlob {
  active: boolean;
  age: number;
  life: number;
  surfaceY: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  rx: number;
  ry: number;
  vrx: number;
  vry: number;
  baseScale: number;
  hotness: number;
}

interface LavaPondEmitter {
  pond: CompiledLavaPond;
  timer: number;
}

interface LavaRiverEmitter {
  pathIndex: number;
  timer: number;
}

interface FlowStreakState {
  pathIndex: number;
  s: number;
  minS: number;
  maxS: number;
  laneU: number;
  length: number;
  halfWidth: number;
  phase: number;
  alphaScale: number;
  isWaterfallDedicated: boolean;
}

interface SampledFlowPoint {
  px: number;
  py: number;
  pz: number;
  rx: number;
  rz: number;
  nx: number;
  ny: number;
  nz: number;
  width: number;
  flowSpeed: number;
  isWaterfall: boolean;
}

function createDropletTexture(): THREE.DataTexture {
  const size = 32;
  const half = size * 0.5;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - half) / half;
      const dy = (y + 0.5 - half) / half;
      const d = Math.hypot(dx, dy);
      const alpha = d >= 1 ? 0 : Math.pow(1 - d, 1.5);
      const idx = (y * size + x) * 4;
      data[idx] = 255;
      data[idx + 1] = 255;
      data[idx + 2] = 255;
      data[idx + 3] = Math.round(alpha * 255);
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const MAX_FLOW_STREAKS = 112;
const STREAK_SEGMENTS = 5;
const VERTS_PER_STREAK = (STREAK_SEGMENTS + 1) * 2;
const TRIS_PER_STREAK = STREAK_SEGMENTS * 2;
const MAX_LAVA_GLOBS = 64;

/**
 * Lightweight VR-budget water splash, waterfall mist, and animated river flow-line manager.
 *
 * Uses:
 * - 1 pooled `THREE.Points` draw call for ball splash bursts & waterfall base spray/mist
 * - 1 pooled dynamic ribbon `THREE.Mesh` draw call for animated translucent white river & waterfall flow lines
 * - 6 pooled expanding surface ripple rings
 * Zero per-frame heap allocations!
 */
export class WaterEffectsManager {
  readonly group = new THREE.Group();

  private readonly maxParticles = 260;
  private readonly particles: WaterParticle[] = [];
  private readonly positions: Float32Array;
  private readonly colors: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colorAttr: THREE.BufferAttribute;
  private readonly pointsGeo: THREE.BufferGeometry;
  private readonly pointsMat: THREE.PointsMaterial;
  private readonly dropletTex: THREE.DataTexture;
  private readonly pointsMesh: THREE.Points;
  private nextParticleCursor = 0;

  private readonly ripples: RippleSlot[] = [];
  private readonly rippleGeo: THREE.RingGeometry;
  private nextRippleCursor = 0;

  // Animated translucent white flow ribbons (1 single draw call!)
  private flowPaths: CompiledRiverFlowPath[] = [];
  private readonly streaks: FlowStreakState[] = [];
  private readonly flowPositions: Float32Array;
  private readonly flowColors: Float32Array;
  private readonly flowPosAttr: THREE.BufferAttribute;
  private readonly flowColorAttr: THREE.BufferAttribute;
  private readonly flowGeo: THREE.BufferGeometry;
  private readonly flowMat: THREE.MeshBasicMaterial;
  private readonly flowMesh: THREE.Mesh;
  private readonly scratchSample: SampledFlowPoint = {
    px: 0,
    py: 0,
    pz: 0,
    rx: 1,
    rz: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    width: 1,
    flowSpeed: 1,
    isWaterfall: false,
  };
  private readonly scratchSampleNext: SampledFlowPoint = {
    px: 0,
    py: 0,
    pz: 0,
    rx: 1,
    rz: 0,
    nx: 0,
    ny: 1,
    nz: 0,
    width: 1,
    flowSpeed: 1,
    isWaterfall: false,
  };
  private flowElapsed = 0;

  private waterfalls: CompiledWaterfall[] = [];
  private waterfallEmitAcc = 0;

  // Pooled 3D glowing molten lava globs (1 single InstancedMesh draw call!)
  private readonly lavaGlobs: LavaGlob[] = [];
  private readonly lavaGlobGeo: THREE.IcosahedronGeometry;
  private readonly lavaGlobMat: THREE.MeshBasicMaterial;
  private readonly lavaGlobMesh: THREE.InstancedMesh;
  private nextLavaGlobCursor = 0;
  private lavaPonds: LavaPondEmitter[] = [];
  private lavaRivers: LavaRiverEmitter[] = [];
  private lavaFallGlobAcc = 0;
  private readonly scratchMat4 = new THREE.Matrix4();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchEuler = new THREE.Euler();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchColor = new THREE.Color();
  private readonly scratchXZ: [number, number] = [0, 0];

  constructor() {
    this.group.name = 'water-effects';

    this.positions = new Float32Array(this.maxParticles * 3);
    this.colors = new Float32Array(this.maxParticles * 3);
    for (let i = 0; i < this.maxParticles; i++) {
      this.particles.push({
        active: false,
        age: 0,
        life: 0.5,
        x: 0,
        y: -999,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        gravity: 9.81,
        drag: 0.5,
        r: 0.9,
        g: 0.97,
        b: 1.0,
      });
      this.positions[i * 3 + 1] = -999;
    }

    this.pointsGeo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.positions, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.colorAttr = new THREE.BufferAttribute(this.colors, 3);
    this.colorAttr.setUsage(THREE.DynamicDrawUsage);
    this.pointsGeo.setAttribute('position', this.posAttr);
    this.pointsGeo.setAttribute('color', this.colorAttr);

    this.dropletTex = createDropletTexture();
    this.pointsMat = new THREE.PointsMaterial({
      size: 0.19,
      map: this.dropletTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      sizeAttenuation: true,
    });
    this.pointsMesh = new THREE.Points(this.pointsGeo, this.pointsMat);
    this.pointsMesh.frustumCulled = false;
    this.group.add(this.pointsMesh);

    this.rippleGeo = new THREE.RingGeometry(0.03, 0.052, 18);
    this.rippleGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < 6; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xe0f7ff,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this.rippleGeo, mat);
      mesh.visible = false;
      this.group.add(mesh);
      this.ripples.push({
        mesh,
        mat,
        active: false,
        age: 0,
        life: 0.55,
        maxScale: 5.5,
      });
    }

    // Build shared indexed buffer geometry for up to MAX_FLOW_STREAKS curved flow ribbons
    const totalVerts = MAX_FLOW_STREAKS * VERTS_PER_STREAK;
    const totalIndices = MAX_FLOW_STREAKS * TRIS_PER_STREAK * 3;
    this.flowPositions = new Float32Array(totalVerts * 3);
    this.flowColors = new Float32Array(totalVerts * 4);
    const indices = new Uint16Array(totalIndices);
    let idxOff = 0;
    for (let s = 0; s < MAX_FLOW_STREAKS; s++) {
      const baseV = s * VERTS_PER_STREAK;
      for (let seg = 0; seg < STREAK_SEGMENTS; seg++) {
        const v0 = baseV + seg * 2;
        const v1 = v0 + 1;
        const v2 = v0 + 2;
        const v3 = v0 + 3;
        indices[idxOff++] = v0;
        indices[idxOff++] = v1;
        indices[idxOff++] = v3;
        indices[idxOff++] = v0;
        indices[idxOff++] = v3;
        indices[idxOff++] = v2;
      }
    }
    this.flowGeo = new THREE.BufferGeometry();
    this.flowPosAttr = new THREE.BufferAttribute(this.flowPositions, 3);
    this.flowPosAttr.setUsage(THREE.DynamicDrawUsage);
    this.flowColorAttr = new THREE.BufferAttribute(this.flowColors, 4);
    this.flowColorAttr.setUsage(THREE.DynamicDrawUsage);
    this.flowGeo.setAttribute('position', this.flowPosAttr);
    this.flowGeo.setAttribute('color', this.flowColorAttr);
    this.flowGeo.setIndex(new THREE.BufferAttribute(indices, 1));
    this.flowGeo.setDrawRange(0, 0);

    this.flowMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.flowMesh = new THREE.Mesh(this.flowGeo, this.flowMat);
    this.flowMesh.frustumCulled = false;
    this.flowMesh.renderOrder = 2;
    this.flowMesh.name = 'water-flow-lines';
    this.group.add(this.flowMesh);

    // Pooled 3D glowing molten lava droplets (1 single InstancedMesh draw call!)
    this.lavaGlobGeo = new THREE.IcosahedronGeometry(0.056, 0);
    this.lavaGlobMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: false,
    });
    this.lavaGlobMesh = new THREE.InstancedMesh(
      this.lavaGlobGeo,
      this.lavaGlobMat,
      MAX_LAVA_GLOBS
    );
    this.lavaGlobMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.lavaGlobMesh.frustumCulled = false;
    this.lavaGlobMesh.visible = false;
    this.lavaGlobMesh.count = 0;
    this.lavaGlobMesh.name = 'lava-spatter-globs';
    this.scratchColor.setRGB(1, 0.55, 0.08);
    for (let i = 0; i < MAX_LAVA_GLOBS; i++) {
      this.lavaGlobs.push({
        active: false,
        age: 0,
        life: 0.8,
        surfaceY: 0,
        x: 0,
        y: -999,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        rx: 0,
        ry: 0,
        vrx: 0,
        vry: 0,
        baseScale: 1,
        hotness: 1,
      });
      this.lavaGlobMesh.setColorAt(i, this.scratchColor);
    }
    if (this.lavaGlobMesh.instanceColor) {
      this.lavaGlobMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    this.group.add(this.lavaGlobMesh);
  }

  setWaterfalls(waterfalls: readonly CompiledWaterfall[]): void {
    this.waterfalls = [...waterfalls];
    this.waterfallEmitAcc = 0;
    this.lavaFallGlobAcc = 0;
    this.clearParticles();
  }

  setLavaPonds(ponds: readonly CompiledLavaPond[]): void {
    this.lavaPonds = ponds
      .filter((p) => p.trianglesXZ.length > 0 && p.totalArea > 1e-3)
      .map((pond, i) => ({
        pond,
        // Stagger initial pop timers so lava ponds visibly spit soon after load
        timer: 0.18 + ((i * 0.31) % 0.55) + Math.random() * 0.25,
      }));
    this.clearLavaGlobs();
  }

  setFlowPaths(paths: readonly CompiledRiverFlowPath[]): void {
    this.flowPaths = paths.filter((p) => p.points.length >= 2 && p.totalLength > 0.3);
    this.streaks.length = 0;
    this.lavaRivers = [];
    for (let i = 0; i < this.flowPaths.length; i++) {
      if (this.flowPaths[i].material === 'lava') {
        this.lavaRivers.push({
          pathIndex: i,
          timer: 0.22 + ((i * 0.37) % 0.6) + Math.random() * 0.3,
        });
      }
    }

    let totalLen = 0;
    for (let i = 0; i < this.flowPaths.length; i++) {
      totalLen += this.flowPaths[i].totalLength;
    }

    if (totalLen > 0) {
      const lanes = [-0.36, -0.18, 0.0, 0.18, 0.36];
      const baseBudget = 76;
      for (let pIdx = 0; pIdx < this.flowPaths.length; pIdx++) {
        const path = this.flowPaths[pIdx];
        const share = Math.max(
          8,
          Math.round((path.totalLength / totalLen) * baseBudget)
        );
        const count = Math.min(
          baseBudget - this.streaks.length,
          Math.max(8, Math.min(share, Math.ceil(path.totalLength * 2.8)))
        );
        for (let k = 0; k < count; k++) {
          const lane = lanes[(k * 2 + pIdx) % lanes.length];
          const jitter = (((k * 37 + pIdx * 13) % 11) / 10 - 0.5) * 0.06;
          this.streaks.push({
            pathIndex: pIdx,
            s: ((k + 0.35) / count) * path.totalLength,
            minS: 0,
            maxS: path.totalLength,
            laneU: Math.max(-0.4, Math.min(0.4, lane + jitter)),
            length: 0.78 + ((k * 19) % 7) * 0.09,
            halfWidth: 0.025 + ((k * 11) % 5) * 0.004,
            phase: k * 1.7 + pIdx * 2.3,
            alphaScale: 0.8 + ((k * 23) % 5) * 0.05,
            isWaterfallDedicated: false,
          });
        }

        // Add dedicated dense, fast-cascading white-water streaks across every waterfall span
        // so waterfalls ALWAYS display rich, lively flowing foam from crest to splash pool!
        let wfStart = -1;
        const flushWfBand = (startIdx: number, endIdx: number) => {
          const s0 = Math.max(0, path.points[startIdx].s - 0.35);
          const s1 = Math.min(path.totalLength, path.points[endIdx].s + 0.45);
          const span = s1 - s0;
          if (span < 0.3) return;
          const wfLanes = [-0.38, -0.24, -0.1, 0.04, 0.18, 0.32, -0.31, -0.03, 0.25, 0.39];
          for (
            let k = 0;
            k < 14 && this.streaks.length < MAX_FLOW_STREAKS;
            k++
          ) {
            this.streaks.push({
              pathIndex: pIdx,
              s: s0 + ((k + 0.25) / 14) * span,
              minS: s0,
              maxS: s1,
              laneU: wfLanes[k % wfLanes.length],
              length: Math.min(span * 0.72, 0.68 + ((k * 13) % 5) * 0.1),
              halfWidth: 0.032 + ((k * 7) % 4) * 0.006,
              phase: k * 2.1 + pIdx,
              alphaScale: 0.85 + ((k * 17) % 4) * 0.05,
              isWaterfallDedicated: true,
            });
          }
        };
        for (let i = 0; i < path.points.length; i++) {
          if (path.points[i].isWaterfall) {
            if (wfStart < 0) wfStart = i;
          } else if (wfStart >= 0) {
            flushWfBand(wfStart, i - 1);
            wfStart = -1;
          }
        }
        if (wfStart >= 0) {
          flushWfBand(wfStart, path.points.length - 1);
        }
      }
    }

    this.flowGeo.setDrawRange(0, this.streaks.length * TRIS_PER_STREAK * 3);
    this.flowMesh.visible = this.streaks.length > 0;
    if (this.streaks.length > 0) {
      this.rebuildFlowRibbonGeometry();
    }
  }

  private sampleFlowPathInto(
    path: CompiledRiverFlowPath,
    sRaw: number,
    out: SampledFlowPoint
  ): void {
    const pts = path.points;
    const n = pts.length;
    const s = Math.max(0, Math.min(path.totalLength, sRaw));

    // Binary search for segment containing arc-length `s`
    let lo = 0;
    let hi = n - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (pts[mid].s <= s) lo = mid;
      else hi = mid - 1;
    }

    const a = pts[lo];
    const b = pts[Math.min(n - 1, lo + 1)];
    const segSpan = b.s - a.s;
    const t = segSpan > 1e-6 ? Math.max(0, Math.min(1, (s - a.s) / segSpan)) : 0;

    out.px = a.pos[0] + (b.pos[0] - a.pos[0]) * t;
    out.py = a.pos[1] + (b.pos[1] - a.pos[1]) * t;
    out.pz = a.pos[2] + (b.pos[2] - a.pos[2]) * t;

    let rx = a.right[0] + (b.right[0] - a.right[0]) * t;
    let rz = a.right[1] + (b.right[1] - a.right[1]) * t;
    const rLen = Math.hypot(rx, rz) || 1;
    rx /= rLen;
    rz /= rLen;
    out.rx = rx;
    out.rz = rz;

    const nx = a.normal[0] + (b.normal[0] - a.normal[0]) * t;
    const ny = a.normal[1] + (b.normal[1] - a.normal[1]) * t;
    const nz = a.normal[2] + (b.normal[2] - a.normal[2]) * t;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    out.nx = nx / nLen;
    out.ny = ny / nLen;
    out.nz = nz / nLen;

    out.width = a.width + (b.width - a.width) * t;
    out.flowSpeed = a.flowSpeed + (b.flowSpeed - a.flowSpeed) * t;
    out.isWaterfall = a.isWaterfall || b.isWaterfall;
  }

  private rebuildFlowRibbonGeometry(): void {
    const sample = this.scratchSample;
    const posArr = this.flowPositions;
    const colArr = this.flowColors;
    const tNow = this.flowElapsed;

    for (let stIdx = 0; stIdx < this.streaks.length; stIdx++) {
      const st = this.streaks[stIdx];
      const path = this.flowPaths[st.pathIndex];
      if (!path) continue;

      this.sampleFlowPathInto(path, st.s, sample);
      const isWfCenter = sample.isWaterfall;
      const effLen = isWfCenter ? st.length * 1.25 : st.length;
      const halfLen = effLen * 0.5;
      const baseV = stIdx * VERTS_PER_STREAK;

      // Smooth fade at streak bounds so streaks appear & vanish organically
      const spanFade = Math.min(0.45, (st.maxS - st.minS) * 0.28);
      const edgeFade = Math.min(
        1,
        Math.min(
          (st.s - st.minS) / Math.max(0.05, spanFade),
          (st.maxS - st.s) / Math.max(0.05, spanFade)
        )
      );

      for (let k = 0; k <= STREAK_SEGMENTS; k++) {
        const u = k / STREAK_SEGMENTS; // 0 = tail, 1 = head
        const sSample = st.s - halfLen + u * effLen;
        this.sampleFlowPathInto(path, sSample, sample);

        // Smooth pointed taper & alpha envelope along the ribbon
        const profile = Math.sin(u * Math.PI);
        const wfBoost = sample.isWaterfall ? 1.75 : 1.0;
        const isLavaPath = path.material === 'lava';
        const hw = st.halfWidth * wfBoost * (0.25 + 0.75 * profile);
        const sway =
          Math.sin(tNow * (isLavaPath ? 0.5 : 1.4) + st.phase + u * 2.4) *
          (isLavaPath ? 0.015 : 0.025);
        const lateral = (st.laneU + sway) * sample.width;
        const lift = sample.isWaterfall ? 0.028 : 0.018;

        const cx = sample.px + sample.rx * lateral + sample.nx * lift;
        const cy = sample.py + sample.ny * lift;
        const cz = sample.pz + sample.rz * lateral + sample.nz * lift;

        const alpha =
          Math.max(0, edgeFade) *
          profile *
          st.alphaScale *
          (isLavaPath
            ? sample.isWaterfall
              ? 0.72
              : 0.56
            : sample.isWaterfall
              ? 0.76
              : 0.46);

        const vLeft = baseV + k * 2;
        const vRight = vLeft + 1;

        const pL = vLeft * 3;
        posArr[pL] = cx - sample.rx * hw;
        posArr[pL + 1] = cy;
        posArr[pL + 2] = cz - sample.rz * hw;

        const pR = vRight * 3;
        posArr[pR] = cx + sample.rx * hw;
        posArr[pR + 1] = cy;
        posArr[pR + 2] = cz + sample.rz * hw;

        const cr = isLavaPath ? 1.0 : 0.94;
        const cg = isLavaPath ? (sample.isWaterfall ? 0.74 : 0.62) : 0.985;
        const cb = isLavaPath ? (sample.isWaterfall ? 0.14 : 0.06) : 1.0;

        const cL = vLeft * 4;
        colArr[cL] = cr;
        colArr[cL + 1] = cg;
        colArr[cL + 2] = cb;
        colArr[cL + 3] = alpha;

        const cR = vRight * 4;
        colArr[cR] = cr;
        colArr[cR + 1] = cg;
        colArr[cR + 2] = cb;
        colArr[cR + 3] = alpha;
      }
    }

    this.flowPosAttr.needsUpdate = true;
    this.flowColorAttr.needsUpdate = true;
  }

  clearLavaGlobs(): void {
    for (let i = 0; i < MAX_LAVA_GLOBS; i++) {
      this.lavaGlobs[i].active = false;
    }
    this.lavaGlobMesh.count = 0;
    this.lavaGlobMesh.visible = false;
  }

  clearParticles(): void {
    for (let i = 0; i < this.maxParticles; i++) {
      this.particles[i].active = false;
      this.positions[i * 3 + 1] = -999;
    }
    this.posAttr.needsUpdate = true;
    for (const r of this.ripples) {
      r.active = false;
      r.mesh.visible = false;
    }
    this.clearLavaGlobs();
  }

  private allocLavaGlob(): LavaGlob {
    for (let tries = 0; tries < MAX_LAVA_GLOBS; tries++) {
      const idx = (this.nextLavaGlobCursor + tries) % MAX_LAVA_GLOBS;
      if (!this.lavaGlobs[idx].active) {
        this.nextLavaGlobCursor = (idx + 1) % MAX_LAVA_GLOBS;
        return this.lavaGlobs[idx];
      }
    }
    const idx = this.nextLavaGlobCursor;
    this.nextLavaGlobCursor = (idx + 1) % MAX_LAVA_GLOBS;
    return this.lavaGlobs[idx];
  }

  private samplePointInLavaPond(
    pond: CompiledLavaPond,
    outXZ: [number, number]
  ): void {
    const tris = pond.trianglesXZ;
    const cum = pond.cumulativeAreas;
    const target = Math.random() * pond.totalArea;
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    const tri = tris[lo];
    let r1 = Math.random();
    let r2 = Math.random();
    if (r1 + r2 > 1) {
      r1 = 1 - r1;
      r2 = 1 - r2;
    }
    const r0 = 1 - r1 - r2;
    outXZ[0] = tri[0] * r0 + tri[2] * r1 + tri[4] * r2;
    outXZ[1] = tri[1] * r0 + tri[3] * r1 + tri[5] * r2;
  }

  private spawnLavaSpitBurst(
    x: number,
    surfaceY: number,
    z: number,
    globCount: number,
    power = 1.0,
    baseVx = 0,
    baseVy = 0,
    baseVz = 0,
    dropMargin = 0.03
  ): void {
    for (let i = 0; i < globCount; i++) {
      const g = this.allocLavaGlob();
      const ang = Math.random() * Math.PI * 2;
      const radial = (0.18 + Math.random() * 0.68) * power;
      g.active = true;
      g.age = 0;
      g.life = 0.75 + Math.random() * 0.45;
      g.surfaceY = surfaceY - dropMargin;
      g.x = x + (Math.random() - 0.5) * 0.08;
      g.y = surfaceY + 0.03;
      g.z = z + (Math.random() - 0.5) * 0.08;
      g.vx = baseVx + Math.cos(ang) * radial;
      g.vy = baseVy + (2.6 + Math.random() * 1.85) * power;
      g.vz = baseVz + Math.sin(ang) * radial;
      g.rx = Math.random() * Math.PI * 2;
      g.ry = Math.random() * Math.PI * 2;
      g.vrx = (Math.random() - 0.5) * 9.0;
      g.vry = (Math.random() - 0.5) * 9.0;
      g.baseScale = 0.7 + Math.random() * 0.8;
      g.hotness = 0.75 + Math.random() * 0.25;
    }

    const sparkCount = Math.max(3, Math.round(globCount * 1.6));
    for (let i = 0; i < sparkCount; i++) {
      const p = this.allocParticle();
      const ang = Math.random() * Math.PI * 2;
      const radial = (0.2 + Math.random() * 0.7) * power;
      p.active = true;
      p.age = 0;
      p.life = 0.4 + Math.random() * 0.42;
      p.x = x + (Math.random() - 0.5) * 0.09;
      p.y = surfaceY + 0.03;
      p.z = z + (Math.random() - 0.5) * 0.09;
      p.vx = baseVx + Math.cos(ang) * radial;
      p.vy = baseVy + (1.1 + Math.random() * 1.55) * power;
      p.vz = baseVz + Math.sin(ang) * radial;
      p.gravity = 3.2;
      p.drag = 1.25;
      const hot = Math.random();
      p.r = 1.0;
      p.g = 0.42 + hot * 0.52;
      p.b = 0.05 + hot * 0.28;
    }

    const slot = this.ripples[this.nextRippleCursor];
    this.nextRippleCursor = (this.nextRippleCursor + 1) % this.ripples.length;
    slot.active = true;
    slot.age = 0;
    slot.life = 0.55;
    slot.maxScale = 3.6 + power * 1.8;
    slot.mat.color.setHex(0xffa424);
    slot.mesh.position.set(x, surfaceY + 0.012, z);
    slot.mesh.scale.setScalar(1);
    slot.mat.opacity = 0.78;
    slot.mesh.visible = true;
  }

  private allocParticle(): WaterParticle {
    for (let tries = 0; tries < this.maxParticles; tries++) {
      const idx = (this.nextParticleCursor + tries) % this.maxParticles;
      if (!this.particles[idx].active) {
        this.nextParticleCursor = (idx + 1) % this.maxParticles;
        return this.particles[idx];
      }
    }
    const idx = this.nextParticleCursor;
    this.nextParticleCursor = (idx + 1) % this.maxParticles;
    return this.particles[idx];
  }

  /**
   * Fires a stylized splash droplet burst + expanding ripple ring when a ball
   * skims across or plunges into water, or a fiery molten burst when hitting lava.
   */
  spawnBallSplash(
    position: Vec3Tuple,
    intensity: number,
    skimmed: boolean,
    material: LiquidVisualKind = 'water'
  ): void {
    const power = Math.max(0.2, Math.min(1.2, intensity));
    if (material === 'lava') {
      this.spawnLavaSpitBurst(
        position[0],
        position[1],
        position[2],
        Math.round(6 + power * 4),
        Math.max(0.85, power * 1.1)
      );
      return;
    }

    const count = skimmed
      ? Math.round(10 + power * 10)
      : Math.round(18 + power * 16);

    for (let i = 0; i < count; i++) {
      const p = this.allocParticle();
      const ang = Math.random() * Math.PI * 2;
      const radial = (skimmed ? 0.55 : 0.4) + Math.random() * (0.95 * power);
      p.active = true;
      p.age = 0;
      p.life = (skimmed ? 0.28 : 0.42) + Math.random() * 0.26;
      p.x = position[0] + (Math.random() - 0.5) * 0.04;
      p.y = position[1] + 0.015;
      p.z = position[2] + (Math.random() - 0.5) * 0.04;
      p.vx = Math.cos(ang) * radial;
      p.vy =
        (skimmed ? 1.15 : 1.55) * power + Math.random() * (skimmed ? 0.8 : 1.35);
      p.vz = Math.sin(ang) * radial;
      p.gravity = 7.8;
      p.drag = 0.8;
      const whiteMix = 0.55 + Math.random() * 0.45;
      p.r = 0.72 + 0.28 * whiteMix;
      p.g = 0.91 + 0.09 * whiteMix;
      p.b = 1.0;
    }

    const slot = this.ripples[this.nextRippleCursor];
    this.nextRippleCursor = (this.nextRippleCursor + 1) % this.ripples.length;
    slot.active = true;
    slot.age = 0;
    slot.life = skimmed ? 0.42 : 0.68;
    slot.maxScale = skimmed ? 4.2 + power * 2.2 : 6.0 + power * 3.8;
    slot.mat.color.setHex(0xe0f7ff);
    slot.mesh.position.set(position[0], position[1] + 0.008, position[2]);
    slot.mesh.scale.setScalar(1);
    slot.mat.opacity = skimmed ? 0.65 : 0.8;
    slot.mesh.visible = true;
  }

  update(dt: number): void {
    const safeDt = Math.min(0.05, Math.max(0, dt));
    if (safeDt <= 0) return;

    // 1. Advance animated translucent white flow streaks along rivers & waterfalls
    if (this.streaks.length > 0) {
      this.flowElapsed += safeDt;
      const sample = this.scratchSample;
      for (let i = 0; i < this.streaks.length; i++) {
        const st = this.streaks[i];
        const path = this.flowPaths[st.pathIndex];
        if (!path) continue;
        this.sampleFlowPathInto(path, st.s, sample);
        const isLavaPath = path.material === 'lava';
        const speedMul = isLavaPath
          ? st.isWaterfallDedicated
            ? 0.34
            : 0.28
          : st.isWaterfallDedicated
            ? 0.92
            : 0.72;
        const visualSpeed = Math.max(
          isLavaPath ? 0.1 : 0.45,
          sample.flowSpeed * speedMul
        );
        st.s += visualSpeed * safeDt;
        const span = Math.max(0.1, st.maxS - st.minS);
        if (st.s > st.maxS) {
          st.s = st.minS + ((st.s - st.minS) % span);
        }
      }
      this.rebuildFlowRibbonGeometry();
    }

    // 2. Emit continuous frothy spray/mist from waterfalls (or fiery embers/spatter from lavafalls!)
    if (this.waterfalls.length > 0) {
      const emitRatePerWaterfall = 36;
      this.waterfallEmitAcc += safeDt * emitRatePerWaterfall;
      this.lavaFallGlobAcc += safeDt * 1.4;
      const toEmit = Math.min(8, Math.floor(this.waterfallEmitAcc));
      const emitLavaGlob = this.lavaFallGlobAcc >= 1;
      if (emitLavaGlob) this.lavaFallGlobAcc -= Math.floor(this.lavaFallGlobAcc);
      if (toEmit > 0 || emitLavaGlob) {
        if (toEmit > 0) this.waterfallEmitAcc -= toEmit;
        for (let w = 0; w < this.waterfalls.length; w++) {
          const wf = this.waterfalls[w];
          const isLavaWf = wf.material === 'lava';
          const fx = wf.flowDir[0];
          const fz = wf.flowDir[1];
          const rx = -fz;
          const rz = fx;
          const dropBoost = Math.min(1.5, 0.72 + wf.dropHeight * 0.32);

          if (isLavaWf && emitLavaGlob) {
            const span = (Math.random() - 0.5) * wf.width * 0.8;
            const gx = wf.basePos[0] + rx * span + fx * 0.14;
            const gz = wf.basePos[2] + rz * span + fz * 0.14;
            this.spawnLavaSpitBurst(gx, wf.basePos[1], gz, 2, 0.85 * dropBoost);
          }

          const count = isLavaWf ? Math.ceil(toEmit * 0.55) : toEmit;
          for (let k = 0; k < count; k++) {
            const p = this.allocParticle();
            const span = (Math.random() - 0.5) * wf.width * 0.92;
            const isMist = Math.random() < 0.55;
            p.active = true;
            p.age = 0;
            p.life = isMist
              ? 0.55 + Math.random() * 0.48
              : 0.32 + Math.random() * 0.25;
            p.x = wf.basePos[0] + rx * span + fx * (Math.random() * 0.22);
            p.y = wf.basePos[1] + 0.04 + Math.random() * 0.1;
            p.z = wf.basePos[2] + rz * span + fz * (Math.random() * 0.22);
            const spread = (Math.random() - 0.5) * 1.05;
            const fwd = (0.3 + Math.random() * 0.85) * dropBoost;
            p.vx = fx * fwd + rx * spread;
            p.vy = (isMist ? 0.65 : 1.15) * dropBoost + Math.random() * 0.7;
            p.vz = fz * fwd + rz * spread;
            p.gravity = isMist ? (isLavaWf ? -0.35 : 1.35) : 6.0;
            p.drag = isMist ? 1.7 : 0.6;
            if (isLavaWf) {
              const hot = Math.random();
              p.r = 1.0;
              p.g = isMist ? 0.42 + hot * 0.35 : 0.6 + hot * 0.36;
              p.b = isMist ? 0.06 : 0.08 + hot * 0.24;
            } else {
              p.r = isMist ? 0.94 : 0.84;
              p.g = isMist ? 0.985 : 0.95;
              p.b = 1.0;
            }
          }
        }
      }
    }

    // 2b. Periodically spit occasional bits of glowing molten lava from lava ponds!
    if (this.lavaPonds.length > 0) {
      for (let i = 0; i < this.lavaPonds.length; i++) {
        const em = this.lavaPonds[i];
        em.timer -= safeDt;
        if (em.timer <= 0) {
          this.samplePointInLavaPond(em.pond, this.scratchXZ);
          const globCount = 2 + Math.floor(Math.random() * 3); // 2..4 molten globs
          const power = 0.8 + Math.random() * 0.45;
          this.spawnLavaSpitBurst(
            this.scratchXZ[0],
            em.pond.surfaceY,
            this.scratchXZ[1],
            globCount,
            power
          );
          const areaFactor = Math.sqrt(Math.max(1, em.pond.totalArea / 4.0));
          const baseInterval = Math.max(0.55, 1.55 / areaFactor);
          em.timer = baseInterval * (0.65 + Math.random() * 0.85);
        }
      }
    }

    // 2c. Periodically emit molten lava globs from flowing lava rivers & lavafalls
    //     inheriting the exact downstream flow velocity at the emission point!
    if (this.lavaRivers.length > 0) {
      const sA = this.scratchSample;
      const sB = this.scratchSampleNext;
      for (let i = 0; i < this.lavaRivers.length; i++) {
        const em = this.lavaRivers[i];
        em.timer -= safeDt;
        if (em.timer <= 0) {
          const path = this.flowPaths[em.pathIndex];
          if (path && path.totalLength > 0.3) {
            const s = Math.random() * path.totalLength;
            const eps = Math.min(0.14, path.totalLength * 0.25);
            const s0 = Math.max(0, Math.min(path.totalLength - eps, s));
            const s1 = Math.min(path.totalLength, s0 + eps);
            this.sampleFlowPathInto(path, s0, sA);
            this.sampleFlowPathInto(path, s1, sB);
            const tx = sB.px - sA.px;
            const ty = sB.py - sA.py;
            const tz = sB.pz - sA.pz;
            const tLen = Math.hypot(tx, ty, tz) || 1;
            const flowSpeed = sA.flowSpeed;
            const flowVx = (tx / tLen) * flowSpeed;
            const flowVy = (ty / tLen) * flowSpeed;
            const flowVz = (tz / tLen) * flowSpeed;
            const lateral = (Math.random() - 0.5) * sA.width * 0.7;
            const gx = sA.px + sA.rx * lateral;
            const gz = sA.pz + sA.rz * lateral;
            const globCount = 1 + Math.floor(Math.random() * 3); // 1..3 globs
            const power = 0.7 + Math.random() * 0.35;
            this.spawnLavaSpitBurst(
              gx,
              sA.py,
              gz,
              globCount,
              power,
              flowVx,
              Math.max(-0.5, flowVy),
              flowVz,
              sA.isWaterfall ? 0.9 : 0.25
            );
            const lenFactor = Math.sqrt(Math.max(1, path.totalLength / 4.0));
            const baseInterval = Math.max(0.6, 1.5 / lenFactor);
            em.timer = baseInterval * (0.65 + Math.random() * 0.85);
          } else {
            em.timer = 1.2;
          }
        }
      }
    }

    // 3. Step all active droplets in-place
    let anyDirty = false;
    for (let i = 0; i < this.maxParticles; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      anyDirty = true;
      p.age += safeDt;
      if (p.age >= p.life) {
        p.active = false;
        this.positions[i * 3 + 1] = -999;
        continue;
      }
      const damp = Math.max(0, 1 - p.drag * safeDt);
      p.vx *= damp;
      p.vz *= damp;
      p.vy -= p.gravity * safeDt;
      p.x += p.vx * safeDt;
      p.y += p.vy * safeDt;
      p.z += p.vz * safeDt;

      const fade = 1 - p.age / p.life;
      const off = i * 3;
      this.positions[off] = p.x;
      this.positions[off + 1] = p.y;
      this.positions[off + 2] = p.z;
      this.colors[off] = p.r * fade;
      this.colors[off + 1] = p.g * fade;
      this.colors[off + 2] = p.b * fade;
    }
    if (anyDirty) {
      this.posAttr.needsUpdate = true;
      this.colorAttr.needsUpdate = true;
    }

    // 4. Step expanding surface ripple rings
    for (let i = 0; i < this.ripples.length; i++) {
      const r = this.ripples[i];
      if (!r.active) continue;
      r.age += safeDt;
      if (r.age >= r.life) {
        r.active = false;
        r.mesh.visible = false;
        continue;
      }
      const u = r.age / r.life;
      const scale = 1 + (r.maxScale - 1) * (1 - (1 - u) * (1 - u));
      r.mesh.scale.setScalar(scale);
      r.mat.opacity = 0.72 * (1 - u);
    }

    // 5. Step 3D glowing molten lava globs (single InstancedMesh, zero allocations!)
    let activeGlobCount = 0;
    for (let i = 0; i < MAX_LAVA_GLOBS; i++) {
      const g = this.lavaGlobs[i];
      if (!g.active) continue;
      g.age += safeDt;
      g.vy -= 9.2 * safeDt;
      g.x += g.vx * safeDt;
      g.y += g.vy * safeDt;
      g.z += g.vz * safeDt;
      g.rx += g.vrx * safeDt;
      g.ry += g.vry * safeDt;
      if (g.age >= g.life || (g.vy < 0 && g.y < g.surfaceY)) {
        g.active = false;
        continue;
      }
      const u = g.age / g.life;
      const shrink = 1 - u * 0.38;
      const stretch = 1 + Math.min(0.6, Math.abs(g.vy) * 0.18);
      const sx = g.baseScale * shrink * (1 / Math.sqrt(stretch));
      const sy = g.baseScale * shrink * stretch;
      this.scratchPos.set(g.x, g.y, g.z);
      this.scratchEuler.set(g.rx, g.ry, 0);
      this.scratchQuat.setFromEuler(this.scratchEuler);
      this.scratchScale.set(sx, sy, sx);
      this.scratchMat4.compose(
        this.scratchPos,
        this.scratchQuat,
        this.scratchScale
      );
      this.lavaGlobMesh.setMatrixAt(activeGlobCount, this.scratchMat4);
      // Cool smoothly from blazing incandescent gold-yellow -> fiery orange-red
      const heat = Math.max(0, g.hotness * (1 - u * 0.75));
      this.scratchColor.setRGB(
        1.0,
        0.26 + heat * 0.68,
        0.04 + Math.max(0, heat - 0.45) * 0.65
      );
      this.lavaGlobMesh.setColorAt(activeGlobCount, this.scratchColor);
      activeGlobCount++;
    }
    if (activeGlobCount > 0) {
      this.lavaGlobMesh.count = activeGlobCount;
      this.lavaGlobMesh.visible = true;
      this.lavaGlobMesh.instanceMatrix.needsUpdate = true;
      if (this.lavaGlobMesh.instanceColor) {
        this.lavaGlobMesh.instanceColor.needsUpdate = true;
      }
    } else if (this.lavaGlobMesh.visible) {
      this.lavaGlobMesh.count = 0;
      this.lavaGlobMesh.visible = false;
    }
  }

  dispose(): void {
    this.pointsGeo.dispose();
    this.pointsMat.dispose();
    this.dropletTex.dispose();
    this.rippleGeo.dispose();
    this.flowGeo.dispose();
    this.flowMat.dispose();
    this.lavaGlobGeo.dispose();
    this.lavaGlobMat.dispose();
    for (const r of this.ripples) {
      r.mat.dispose();
    }
  }
}
