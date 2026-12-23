import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import type {
  CompiledRiverFlowPath,
  CompiledWaterfall,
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
  private flowElapsed = 0;

  private waterfalls: CompiledWaterfall[] = [];
  private waterfallEmitAcc = 0;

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
  }

  setWaterfalls(waterfalls: readonly CompiledWaterfall[]): void {
    this.waterfalls = [...waterfalls];
    this.waterfallEmitAcc = 0;
    this.clearParticles();
  }

  setFlowPaths(paths: readonly CompiledRiverFlowPath[]): void {
    this.flowPaths = paths.filter((p) => p.points.length >= 2 && p.totalLength > 0.3);
    this.streaks.length = 0;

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
        const hw = st.halfWidth * wfBoost * (0.25 + 0.75 * profile);
        const sway =
          Math.sin(tNow * 1.4 + st.phase + u * 2.4) * 0.025;
        const lateral = (st.laneU + sway) * sample.width;
        const lift = sample.isWaterfall ? 0.028 : 0.018;

        const cx = sample.px + sample.rx * lateral + sample.nx * lift;
        const cy = sample.py + sample.ny * lift;
        const cz = sample.pz + sample.rz * lateral + sample.nz * lift;

        const alpha =
          Math.max(0, edgeFade) *
          profile *
          st.alphaScale *
          (sample.isWaterfall ? 0.76 : 0.46);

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

        const cL = vLeft * 4;
        colArr[cL] = 0.94;
        colArr[cL + 1] = 0.985;
        colArr[cL + 2] = 1.0;
        colArr[cL + 3] = alpha;

        const cR = vRight * 4;
        colArr[cR] = 0.94;
        colArr[cR + 1] = 0.985;
        colArr[cR + 2] = 1.0;
        colArr[cR + 3] = alpha;
      }
    }

    this.flowPosAttr.needsUpdate = true;
    this.flowColorAttr.needsUpdate = true;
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
   * skims across or plunges into water.
   */
  spawnBallSplash(
    position: Vec3Tuple,
    intensity: number,
    skimmed: boolean
  ): void {
    const power = Math.max(0.2, Math.min(1.2, intensity));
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
        const visualSpeed = Math.max(
          0.45,
          sample.flowSpeed * (st.isWaterfallDedicated ? 0.92 : 0.72)
        );
        st.s += visualSpeed * safeDt;
        const span = Math.max(0.1, st.maxS - st.minS);
        if (st.s > st.maxS) {
          st.s = st.minS + ((st.s - st.minS) % span);
        }
      }
      this.rebuildFlowRibbonGeometry();
    }

    // 2. Emit continuous frothy spray & buoyant mist from waterfall bases
    if (this.waterfalls.length > 0) {
      const emitRatePerWaterfall = 36;
      this.waterfallEmitAcc += safeDt * emitRatePerWaterfall;
      const toEmit = Math.min(8, Math.floor(this.waterfallEmitAcc));
      if (toEmit > 0) {
        this.waterfallEmitAcc -= toEmit;
        for (let w = 0; w < this.waterfalls.length; w++) {
          const wf = this.waterfalls[w];
          const fx = wf.flowDir[0];
          const fz = wf.flowDir[1];
          const rx = -fz;
          const rz = fx;
          const dropBoost = Math.min(1.5, 0.72 + wf.dropHeight * 0.32);

          for (let k = 0; k < toEmit; k++) {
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
            p.gravity = isMist ? 1.35 : 6.0;
            p.drag = isMist ? 1.7 : 0.6;
            p.r = isMist ? 0.94 : 0.84;
            p.g = isMist ? 0.985 : 0.95;
            p.b = 1.0;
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
  }

  dispose(): void {
    this.pointsGeo.dispose();
    this.pointsMat.dispose();
    this.dropletTex.dispose();
    this.rippleGeo.dispose();
    this.flowGeo.dispose();
    this.flowMat.dispose();
    for (const r of this.ripples) {
      r.mat.dispose();
    }
  }
}
