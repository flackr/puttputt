import * as THREE from 'three';
import {
  DEFAULT_SETTINGS,
  isValidBallPattern,
  type BallPattern,
} from '../core/settings.ts';
import type { SurfaceMaterialId, Vec3Tuple } from '../core/types.ts';
import { BALL_RADIUS } from '../physics/constants.ts';

export interface BallDesign {
  color: string;
  pattern: BallPattern;
  secondaryColor: string;
}

export function normalizeBallDesign(partial?: {
  ballColor?: string;
  color?: string;
  ballPattern?: BallPattern;
  pattern?: BallPattern;
  ballSecondaryColor?: string;
  secondaryColor?: string;
}): BallDesign {
  const color = partial?.color || partial?.ballColor || DEFAULT_SETTINGS.ballColor;
  const rawPat = partial?.pattern ?? partial?.ballPattern;
  const pattern: BallPattern = isValidBallPattern(rawPat)
    ? rawPat
    : DEFAULT_SETTINGS.ballPattern;
  const secondaryColor =
    partial?.secondaryColor ||
    partial?.ballSecondaryColor ||
    DEFAULT_SETTINGS.ballSecondaryColor;
  return { color, pattern, secondaryColor };
}

export function ballPatternToShaderIndex(pattern: BallPattern): number {
  switch (pattern) {
    case 'stripe':
      return 1;
    case 'half':
      return 2;
    case 'gradient':
      return 3;
    case 'pentagons':
      return 4;
    case 'solid':
    default:
      return 0;
  }
}

// Normalized icosahedron vertex constants:
// I_A = 1 / sqrt(1 + phi^2), I_B = phi / sqrt(1 + phi^2), where phi = (1 + sqrt(5)) / 2
const ICO_A = 0.5257311121191336;
const ICO_B = 0.8506508083520399;
const STRIPE_HALF_WIDTH = 0.24;
const PENTAGON_MARGIN_THRESHOLD = 0.22;

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstepJS(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / Math.max(1e-6, edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Pure deterministic JS evaluator matching the GPU ball decoration fragment
 * shader. Returns the secondary-color blend factor in `[0, 1]` at unit-sphere
 * local direction `(x, y, z)`.
 */
export function evaluateBallPatternMix(
  x: number,
  y: number,
  z: number,
  pattern: BallPattern
): number {
  const len = Math.hypot(x, y, z);
  if (len < 1e-8 || pattern === 'solid') return 0;
  const px = x / len;
  const py = y / len;
  const pz = z / len;

  if (pattern === 'stripe') {
    return Math.abs(px) < STRIPE_HALF_WIDTH ? 1 : 0;
  }
  if (pattern === 'half') {
    return px > 0 ? 1 : 0;
  }
  if (pattern === 'gradient') {
    return smoothstepJS(-0.62, 0.62, px);
  }
  if (pattern === 'pentagons') {
    // Top-2 of 6 antipodal icosahedron axes gives exact Voronoi margin (d0 - d1)
    // across all 12 regular spherical pentagons.
    let d0 = 0;
    let d1 = 0;
    const vals = [
      Math.abs(py * ICO_A + pz * ICO_B),
      Math.abs(-py * ICO_A + pz * ICO_B),
      Math.abs(px * ICO_A + py * ICO_B),
      Math.abs(-px * ICO_A + py * ICO_B),
      Math.abs(px * ICO_B + pz * ICO_A),
      Math.abs(px * ICO_B - pz * ICO_A),
    ];
    for (let i = 0; i < 6; i++) {
      const v = vals[i];
      if (v > d0) {
        d1 = d0;
        d0 = v;
      } else if (v > d1) {
        d1 = v;
      }
    }
    return d0 - d1 >= PENTAGON_MARGIN_THRESHOLD ? 1 : 0;
  }
  return 0;
}

interface BallDecorationUniforms {
  uBallColorA: { value: THREE.Color };
  uBallColorB: { value: THREE.Color };
  uBallPattern: { value: number };
}

export interface DecoratedBallMaterial extends THREE.MeshPhongMaterial {
  userData: {
    ballDecoration?: BallDecorationUniforms;
    [key: string]: unknown;
  };
}

const BALL_VERT_PARS = /* glsl */ `
#include <common>
varying vec3 vBallLocalPos;
`;

const BALL_VERT_MAIN = /* glsl */ `
#include <begin_vertex>
vBallLocalPos = position;
`;

const BALL_FRAG_PARS = /* glsl */ `
#include <common>
uniform vec3 uBallColorA;
uniform vec3 uBallColorB;
uniform float uBallPattern;
varying vec3 vBallLocalPos;
`;

const BALL_FRAG_COLOR = /* glsl */ `
#include <color_fragment>
{
  vec3 bp = normalize(vBallLocalPos);
  float mixT = 0.0;
  if (uBallPattern > 0.5 && uBallPattern < 1.5) {
    // 1: Stripe (classic alignment band running over the top of the ball)
    #if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
      float aa = max(fwidth(bp.x), 0.01);
    #else
      float aa = 0.016;
    #endif
    mixT = 1.0 - smoothstep(0.24 - aa, 0.24 + aa, abs(bp.x));
  } else if (uBallPattern >= 1.5 && uBallPattern < 2.5) {
    // 2: Half & Half (sharp split visible from top and sides)
    #if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
      float aa = max(fwidth(bp.x), 0.01);
    #else
      float aa = 0.016;
    #endif
    mixT = smoothstep(-aa, aa, bp.x);
  } else if (uBallPattern >= 2.5 && uBallPattern < 3.5) {
    // 3: Gradient (smooth blend across the middle)
    mixT = smoothstep(-0.62, 0.62, bp.x);
  } else if (uBallPattern >= 3.5) {
    // 4: 12 exact regular spherical pentagons centered on icosahedron vertices
    const float I_A = 0.52573111212;
    const float I_B = 0.85065080835;
    float d0 = 0.0;
    float d1 = 0.0;
    float v;
    v = abs(bp.y * I_A + bp.z * I_B); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    v = abs(-bp.y * I_A + bp.z * I_B); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    v = abs(bp.x * I_A + bp.y * I_B); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    v = abs(-bp.x * I_A + bp.y * I_B); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    v = abs(bp.x * I_B + bp.z * I_A); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    v = abs(bp.x * I_B - bp.z * I_A); if (v > d0) { d1 = d0; d0 = v; } else if (v > d1) { d1 = v; }
    float margin = d0 - d1;
    #if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
      float aa = max(fwidth(margin), 0.012);
    #else
      float aa = 0.018;
    #endif
    mixT = smoothstep(0.22 - aa, 0.22 + aa, margin);
  }
  diffuseColor.rgb = mix(uBallColorA, uBallColorB, mixT);
}
`;

/**
 * Creates a Three.js `MeshPhongMaterial` patched with zero-seam 3D object-space
 * procedural two-color ball decorations (`solid`, `stripe`, `half`, `gradient`,
 * `pentagons`) that rotate accurately with the ball mesh quaternion at 90 fps.
 */
export function createBallDecorationMaterial(
  design: BallDesign
): DecoratedBallMaterial {
  const mat = new THREE.MeshPhongMaterial({
    color: 0xffffff,
    shininess: 52,
    specular: 0x666666,
  }) as DecoratedBallMaterial;

  const uniforms: BallDecorationUniforms = {
    uBallColorA: { value: new THREE.Color(design.color) },
    uBallColorB: { value: new THREE.Color(design.secondaryColor) },
    uBallPattern: { value: ballPatternToShaderIndex(design.pattern) },
  };
  mat.userData.ballDecoration = uniforms;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uBallColorA = uniforms.uBallColorA;
    shader.uniforms.uBallColorB = uniforms.uBallColorB;
    shader.uniforms.uBallPattern = uniforms.uBallPattern;

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', BALL_VERT_PARS)
      .replace('#include <begin_vertex>', BALL_VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', BALL_FRAG_PARS)
      .replace('#include <color_fragment>', BALL_FRAG_COLOR);
  };
  mat.customProgramCacheKey = () => 'ball-decoration-v1';
  return mat;
}

/**
 * Updates an existing decorated ball material in-place (zero allocations,
 * instant live color/pattern updates without shader recompilation).
 */
export function updateBallDecorationMaterial(
  mat: DecoratedBallMaterial,
  design: BallDesign
): void {
  const u = mat.userData.ballDecoration;
  if (!u) {
    mat.color.set(design.color);
    return;
  }
  u.uBallColorA.value.set(design.color);
  u.uBallColorB.value.set(design.secondaryColor);
  u.uBallPattern.value = ballPatternToShaderIndex(design.pattern);
}

/**
 * Headless rolling spin state tracked per visual ball (zero per-frame heap
 * allocations) so balls roll accurately on flat greens, steep slopes, banked
 * bowls, ice (with glide), airborne jumps (preserving angular momentum), and
 * moving platforms (zero false spin while anchored).
 */
export interface BallRollingState {
  angularVelocity: Vec3Tuple;
  prevPos: Vec3Tuple;
  initialized: boolean;
}

export function createBallRollingState(): BallRollingState {
  return {
    angularVelocity: [0, 0, 0],
    prevPos: [0, 0, 0],
    initialized: false,
  };
}

export function resetBallRollingState(
  state: BallRollingState,
  quat?: THREE.Quaternion
): void {
  state.angularVelocity[0] = 0;
  state.angularVelocity[1] = 0;
  state.angularVelocity[2] = 0;
  state.initialized = false;
  if (quat) {
    quat.identity();
  }
}

export interface StepBallRollingParams {
  position: readonly [number, number, number];
  velocity?: readonly [number, number, number] | null;
  grounded: boolean;
  groundNormal?: readonly [number, number, number] | null;
  groundMaterial?: SurfaceMaterialId;
  atRest: boolean;
  ridingPlatform: boolean;
  inWater?: boolean;
  dt: number;
  ballRadius?: number;
}

/**
 * Advances `quat` by one visual frame using physically accurate 3D rolling spin:
 *  - Grounded: no-slip `omega = (N x v_tangent) / R` along the true 3D surface
 *    normal `N` (with smooth glide blend on `ice`).
 *  - Airborne: preserves existing angular velocity with gentle aerodynamic drag.
 *  - Moving platform / resting / teleport: zero false spin.
 */
export function stepBallRollingQuaternion(
  state: BallRollingState,
  quat: THREE.Quaternion,
  params: StepBallRollingParams,
  scratchAxis: THREE.Vector3,
  scratchQuat: THREE.Quaternion
): void {
  const px = params.position[0];
  const py = params.position[1];
  const pz = params.position[2];
  const dt = Math.max(0, Math.min(0.1, params.dt));
  const radius = params.ballRadius ?? BALL_RADIUS;

  if (!state.initialized) {
    state.prevPos[0] = px;
    state.prevPos[1] = py;
    state.prevPos[2] = pz;
    state.angularVelocity[0] = 0;
    state.angularVelocity[1] = 0;
    state.angularVelocity[2] = 0;
    state.initialized = true;
    return;
  }

  const dx = px - state.prevPos[0];
  const dy = py - state.prevPos[1];
  const dz = pz - state.prevPos[2];
  state.prevPos[0] = px;
  state.prevPos[1] = py;
  state.prevPos[2] = pz;

  const moveDist3D = Math.hypot(dx, dy, dz);
  // Large discontinuous jump (hole switch, OOB reset, tee snap): stop spin cleanly
  if (moveDist3D > 0.85) {
    state.angularVelocity[0] = 0;
    state.angularVelocity[1] = 0;
    state.angularVelocity[2] = 0;
    return;
  }

  if (params.atRest || params.ridingPlatform || dt <= 1e-6) {
    state.angularVelocity[0] = 0;
    state.angularVelocity[1] = 0;
    state.angularVelocity[2] = 0;
    return;
  }

  // Resolve 3D velocity (prefer exact physics velocity, else displacement / dt)
  let vx: number;
  let vy: number;
  let vz: number;
  if (params.velocity) {
    vx = params.velocity[0];
    vy = params.velocity[1];
    vz = params.velocity[2];
  } else {
    vx = dx / dt;
    vy = dy / dt;
    vz = dz / dt;
  }

  if (params.inWater) {
    const drag = Math.exp(-4.0 * dt);
    const invR = 1 / (radius * 2.4);
    const twx = vz * invR;
    const twz = -vx * invR;
    const blend = 1 - drag;
    state.angularVelocity[0] = state.angularVelocity[0] * drag + twx * blend;
    state.angularVelocity[1] *= drag;
    state.angularVelocity[2] = state.angularVelocity[2] * drag + twz * blend;
  } else if (params.grounded) {
    // Resolve unit surface normal N (exact groundNormal if available, else
    // slope normal perpendicular to 3D velocity in the vertical motion plane!)
    let nx = 0;
    let ny = 1;
    let nz = 0;
    if (params.groundNormal) {
      const nLen = Math.hypot(
        params.groundNormal[0],
        params.groundNormal[1],
        params.groundNormal[2]
      );
      if (nLen > 1e-5) {
        nx = params.groundNormal[0] / nLen;
        ny = params.groundNormal[1] / nLen;
        nz = params.groundNormal[2] / nLen;
      }
    } else {
      const vLen = Math.hypot(vx, vy, vz);
      const vh = Math.hypot(vx, vz);
      if (vLen > 1e-4 && vh > 1e-4 && Math.abs(vy) > 1e-4) {
        // Slope normal in the vertical plane of (vx, vy, vz): perpendicular to v with +Y up
        const tx = vx / vLen;
        const ty = vy / vLen;
        const tz = vz / vLen;
        const hDirX = vx / vh;
        const hDirZ = vz / vh;
        nx = -ty * hDirX;
        ny = Math.hypot(tx, tz);
        nz = -ty * hDirZ;
      }
    }

    // Project velocity onto surface tangent plane: v_t = v - N * (v . N)
    const vDotN = vx * nx + vy * ny + vz * nz;
    const vtx = vx - nx * vDotN;
    const vty = vy - ny * vDotN;
    const vtz = vz - nz * vDotN;

    // Pure no-slip rolling angular velocity: omega = (N x v_t) / R
    const invR = 1 / radius;
    const targetWx = (ny * vtz - nz * vty) * invR;
    const targetWy = (nz * vtx - nx * vtz) * invR;
    const targetWz = (nx * vty - ny * vtx) * invR;

    // Ice glides with delayed spin catch-up; turf/fairway/wood roll with near-zero slip
    const gripRate = params.groundMaterial === 'ice' ? 3.5 : 36.0;
    const alpha = 1 - Math.exp(-gripRate * dt);
    state.angularVelocity[0] += (targetWx - state.angularVelocity[0]) * alpha;
    state.angularVelocity[1] += (targetWy - state.angularVelocity[1]) * alpha;
    state.angularVelocity[2] += (targetWz - state.angularVelocity[2]) * alpha;
  } else {
    // Airborne: preserve spin angular momentum with gentle air drag
    const airDrag = Math.exp(-0.35 * dt);
    state.angularVelocity[0] *= airDrag;
    state.angularVelocity[1] *= airDrag;
    state.angularVelocity[2] *= airDrag;
  }

  const wx = state.angularVelocity[0];
  const wy = state.angularVelocity[1];
  const wz = state.angularVelocity[2];
  const wMag = Math.hypot(wx, wy, wz);
  if (wMag > 1e-4) {
    scratchAxis.set(wx / wMag, wy / wMag, wz / wMag);
    scratchQuat.setFromAxisAngle(scratchAxis, wMag * dt);
    quat.premultiply(scratchQuat);
    quat.normalize();
  }
}

/**
 * Generates a crisp CSS `background` property string rendering any 2-color ball
 * design inside circular DOM swatches, player lists, scorecards, and previews.
 */
export function renderBallSwatchCss(design: BallDesign): string {
  const c1 = design.color || DEFAULT_SETTINGS.ballColor;
  const c2 = design.secondaryColor || DEFAULT_SETTINGS.ballSecondaryColor;
  if (design.pattern === 'solid') {
    return c1;
  }
  if (design.pattern === 'stripe') {
    return `linear-gradient(90deg, ${c1} 0%, ${c1} 34%, ${c2} 34%, ${c2} 66%, ${c1} 66%, ${c1} 100%)`;
  }
  if (design.pattern === 'half') {
    return `linear-gradient(90deg, ${c1} 0%, ${c1} 50%, ${c2} 50%, ${c2} 100%)`;
  }
  if (design.pattern === 'gradient') {
    return `linear-gradient(90deg, ${c1} 12%, ${c2} 88%)`;
  }
  if (design.pattern === 'pentagons') {
    // Crisp inline SVG showing a central pentagon + 5 surrounding partial pentagons
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="${c1}"/><polygon points="16,10 21.7,14.1 19.5,20.9 12.5,20.9 10.3,14.1" fill="${c2}"/><polygon points="16,-2 20,2 18.5,6.2 13.5,6.2 12,2" fill="${c2}"/><polygon points="30,11 33,15 29,19 25.2,16.5 26,12" fill="${c2}"/><polygon points="2,11 6,12 6.8,16.5 3,19 -1,15" fill="${c2}"/><polygon points="25,25 29,28 24,33 20.5,29.5 21.5,25.5" fill="${c2}"/><polygon points="7,25 10.5,25.5 11.5,29.5 8,33 3,28" fill="${c2}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}") center/cover no-repeat`;
  }
  return c1;
}

function traceRegularPentagon(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  rotRad: number
): void {
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = rotRad + (i * Math.PI * 2) / 5;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

/**
 * Draws a crisp circular two-color ball decoration preview onto any Canvas2D
 * context (used by VR Clubhouse Board, VR Scorecard, and VR Wrist Menu).
 */
export function drawBallDesignIcon2D(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  design: BallDesign
): void {
  const c1 = design.color || DEFAULT_SETTINGS.ballColor;
  const c2 = design.secondaryColor || DEFAULT_SETTINGS.ballSecondaryColor;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  if (design.pattern === 'solid') {
    ctx.fillStyle = c1;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
  } else if (design.pattern === 'stripe') {
    ctx.fillStyle = c1;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    ctx.fillStyle = c2;
    const sw = radius * 0.64;
    ctx.fillRect(cx - sw * 0.5, cy - radius, sw, radius * 2);
  } else if (design.pattern === 'half') {
    ctx.fillStyle = c1;
    ctx.fillRect(cx - radius, cy - radius, radius, radius * 2);
    ctx.fillStyle = c2;
    ctx.fillRect(cx, cy - radius, radius, radius * 2);
  } else if (design.pattern === 'gradient') {
    const grad = ctx.createLinearGradient(cx - radius * 0.85, cy, cx + radius * 0.85, cy);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);
    ctx.fillStyle = grad;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
  } else if (design.pattern === 'pentagons') {
    ctx.fillStyle = c1;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    ctx.fillStyle = c2;
    const pr = radius * 0.36;
    traceRegularPentagon(ctx, cx, cy, pr, -Math.PI / 2);
    ctx.fill();
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 5;
      const sx = cx + Math.cos(a) * radius * 0.96;
      const sy = cy + Math.sin(a) * radius * 0.96;
      traceRegularPentagon(ctx, sx, sy, pr * 0.92, a + Math.PI);
      ctx.fill();
    }
  }

  // Subtle 3D spherical shading highlight for depth
  const shade = ctx.createRadialGradient(
    cx - radius * 0.32,
    cy - radius * 0.32,
    radius * 0.1,
    cx,
    cy,
    radius
  );
  shade.addColorStop(0, 'rgba(255,255,255,0.28)');
  shade.addColorStop(0.55, 'rgba(255,255,255,0)');
  shade.addColorStop(1, 'rgba(0,0,0,0.28)');
  ctx.fillStyle = shade;
  ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

  ctx.restore();
}
