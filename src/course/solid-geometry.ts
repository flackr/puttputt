import { detAsin, detAtan2, detCos, detHypot, detSin } from '../core/det-math.ts';
import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import type {
  SolidMaterialPreset,
  SolidPrimitive,
  SolidShapeKind,
} from './schema.ts';

export interface SolidShapeSpec {
  id: SolidShapeKind;
  label: string;
  icon: string;
  defaultScale: Vec3Tuple;
}

export const SOLID_SEGMENTS_MIN = 3;
export const SOLID_SEGMENTS_MAX = 64;
export const SOLID_RADIUS_MIN = 0.08;
export const SOLID_RADIUS_MAX = 10;
export const SOLID_THICKNESS_MIN = 0.02;
export const SOLID_ARCH_HEIGHT_MIN = 0;
export const SOLID_ARCH_HEIGHT_MAX = 15;

export function hasSolidRadiusParam(shape: SolidShapeKind): boolean {
  return shape === 'arch' || shape === 'torus';
}

export function hasSolidThicknessParam(shape: SolidShapeKind): boolean {
  return shape === 'arch' || shape === 'torus';
}

export function hasSolidArchHeightParam(shape: SolidShapeKind): boolean {
  return shape === 'arch';
}

export interface ResolvedArchParams {
  isParametric: boolean;
  outerR: number;
  thickness: number;
  innerR: number;
  legHeight: number;
}

export function resolveArchParams(
  solid: Pick<
    SolidPrimitive,
    'scale' | 'radius' | 'thickness' | 'archHeight'
  >
): ResolvedArchParams {
  const sx = Math.max(0.04, solid.scale[0]);
  const sy = Math.max(0.04, solid.scale[1]);
  const isParametric =
    solid.radius !== undefined ||
    solid.thickness !== undefined ||
    solid.archHeight !== undefined;
  const rawOuterR =
    typeof solid.radius === 'number' && Number.isFinite(solid.radius)
      ? solid.radius
      : sx * 0.5;
  const outerR = Math.max(
    SOLID_RADIUS_MIN,
    Math.min(SOLID_RADIUS_MAX, rawOuterR)
  );
  const maxThick = Math.max(SOLID_THICKNESS_MIN, outerR - 0.02);
  const rawThick =
    typeof solid.thickness === 'number' && Number.isFinite(solid.thickness)
      ? solid.thickness
      : isParametric
        ? Math.min(0.3, outerR * 0.4)
        : sx * 0.2;
  const thickness = Math.max(SOLID_THICKNESS_MIN, Math.min(maxThick, rawThick));
  const innerR = Math.max(0.01, outerR - thickness);
  const rawLegH =
    typeof solid.archHeight === 'number' && Number.isFinite(solid.archHeight)
      ? solid.archHeight
      : Math.max(0, sy - outerR);
  const legHeight = Math.max(
    SOLID_ARCH_HEIGHT_MIN,
    Math.min(SOLID_ARCH_HEIGHT_MAX, rawLegH)
  );
  return {
    isParametric,
    outerR: Number(outerR.toFixed(3)),
    thickness: Number(thickness.toFixed(3)),
    innerR: Number(innerR.toFixed(3)),
    legHeight: Number(legHeight.toFixed(3)),
  };
}

export interface ResolvedTorusParams {
  isParametric: boolean;
  outerR: number;
  thickness: number;
  majorR: number;
  tubeR: number;
}

export function resolveTorusParams(
  solid: Pick<SolidPrimitive, 'scale' | 'radius' | 'thickness'>
): ResolvedTorusParams {
  const sx = Math.max(0.04, solid.scale[0]);
  const sy = Math.max(0.04, solid.scale[1]);
  const isParametric =
    solid.radius !== undefined || solid.thickness !== undefined;
  const rawOuterR =
    typeof solid.radius === 'number' && Number.isFinite(solid.radius)
      ? solid.radius
      : Math.max(sx, sy) * 0.5;
  const outerR = Math.max(
    SOLID_RADIUS_MIN,
    Math.min(SOLID_RADIUS_MAX, rawOuterR)
  );
  const maxThick = Math.max(SOLID_THICKNESS_MIN, outerR - 0.02);
  const rawThick =
    typeof solid.thickness === 'number' && Number.isFinite(solid.thickness)
      ? solid.thickness
      : isParametric
        ? Math.min(0.32, outerR * 0.45)
        : Math.min(sx, sy) * 0.28;
  const thickness = Math.max(SOLID_THICKNESS_MIN, Math.min(maxThick, rawThick));
  const tubeR = thickness * 0.5;
  const majorR = Math.max(0.01, outerR - tubeR);
  return {
    isParametric,
    outerR: Number(outerR.toFixed(3)),
    thickness: Number(thickness.toFixed(3)),
    majorR,
    tubeR,
  };
}

export function isSmoothSolidShape(shape: SolidShapeKind): boolean {
  return (
    shape === 'cylinder' ||
    shape === 'cone' ||
    shape === 'sphere' ||
    shape === 'arch' ||
    shape === 'torus'
  );
}

export function defaultSolidSegments(shape: SolidShapeKind): number {
  switch (shape) {
    case 'arch':
      return 8;
    case 'torus':
      return 14;
    case 'cylinder':
    case 'cone':
    case 'sphere':
      return 12;
    default:
      return 0;
  }
}

export function resolveSolidSegments(
  solid: Pick<SolidPrimitive, 'shape' | 'segments'>
): number {
  if (!isSmoothSolidShape(solid.shape)) return 0;
  const raw =
    typeof solid.segments === 'number' && Number.isFinite(solid.segments)
      ? Math.round(solid.segments)
      : defaultSolidSegments(solid.shape);
  return Math.max(SOLID_SEGMENTS_MIN, Math.min(SOLID_SEGMENTS_MAX, raw));
}

export const SOLID_SHAPE_CATALOG: readonly SolidShapeSpec[] = [
  { id: 'box', label: 'Box', icon: '🧊', defaultScale: [1.0, 0.5, 1.0] },
  { id: 'cylinder', label: 'Cylinder', icon: '🛢', defaultScale: [0.8, 0.9, 0.8] },
  { id: 'sphere', label: 'Sphere', icon: '⚪', defaultScale: [0.8, 0.8, 0.8] },
  { id: 'cone', label: 'Cone', icon: '🔺', defaultScale: [0.8, 1.0, 0.8] },
  { id: 'wedge', label: 'Wedge', icon: '📐', defaultScale: [1.2, 0.5, 1.4] },
  { id: 'pyramid', label: 'Pyramid', icon: '🔻', defaultScale: [1.0, 0.9, 1.0] },
  { id: 'arch', label: 'Arch', icon: '🌉', defaultScale: [1.8, 1.4, 0.55] },
  { id: 'torus', label: 'Ring', icon: '⭕', defaultScale: [1.4, 1.4, 0.32] },
];

export interface SolidMaterialPresetSpec {
  id: SolidMaterialPreset;
  label: string;
  color: string;
  restitution: number;
  friction: number;
  playable: boolean;
  baseMaterial: SurfaceMaterialId;
}

export const SOLID_MATERIAL_PRESETS: Record<
  SolidMaterialPreset,
  SolidMaterialPresetSpec
> = {
  wood_bumper: {
    id: 'wood_bumper',
    label: 'Wood Bumper',
    color: '#b67b4b',
    restitution: 0.62,
    friction: 0.25,
    playable: false,
    baseMaterial: 'wood_bumper',
  },
  stone: {
    id: 'stone',
    label: 'Stone',
    color: '#8e99a4',
    restitution: 0.76,
    friction: 0.28,
    playable: false,
    baseMaterial: 'stone',
  },
  elastic_bumper: {
    id: 'elastic_bumper',
    label: 'Bouncy Rubber',
    color: '#ef4444',
    restitution: 1.05,
    friction: 0.2,
    playable: false,
    baseMaterial: 'elastic_bumper',
  },
  fairway: {
    id: 'fairway',
    label: 'Turf (Playable)',
    color: '#46b864',
    restitution: 0.36,
    friction: 0.16,
    playable: true,
    baseMaterial: 'fairway',
  },
  ice: {
    id: 'ice',
    label: 'Ice (Slippery)',
    color: '#a5e4ff',
    restitution: 0.42,
    friction: 0.03,
    playable: true,
    baseMaterial: 'ice',
  },
  sand: {
    id: 'sand',
    label: 'Sand (Soft)',
    color: '#e9cf96',
    restitution: 0.08,
    friction: 0.65,
    playable: true,
    baseMaterial: 'sand',
  },
  boost: {
    id: 'boost',
    label: 'Super Bounce',
    color: '#f59e0b',
    restitution: 1.35,
    friction: 0.12,
    playable: false,
    baseMaterial: 'elastic_bumper',
  },
  custom: {
    id: 'custom',
    label: 'Custom',
    color: '#38bdf8',
    restitution: 0.65,
    friction: 0.22,
    playable: false,
    baseMaterial: 'stone',
  },
};

export function resolveSolidPhysics(solid: SolidPrimitive): {
  material: SurfaceMaterialId;
  restitution: number;
  friction: number;
  playable: boolean;
  color: string;
} {
  const preset =
    SOLID_MATERIAL_PRESETS[solid.materialPreset ?? 'wood_bumper'] ??
    SOLID_MATERIAL_PRESETS.wood_bumper;
  const playable = solid.playable ?? preset.playable;
  const restitution = Math.max(
    0,
    Math.min(1.8, solid.restitution ?? preset.restitution)
  );
  const friction = Math.max(
    0.005,
    Math.min(3.0, solid.friction ?? preset.friction)
  );
  const material: SurfaceMaterialId = playable
    ? preset.playable
      ? preset.baseMaterial
      : 'fairway'
    : restitution >= 0.9
      ? 'elastic_bumper'
      : preset.baseMaterial === 'fairway' ||
          preset.baseMaterial === 'ice' ||
          preset.baseMaterial === 'sand'
        ? 'stone'
        : preset.baseMaterial;
  const color =
    typeof solid.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(solid.color)
      ? solid.color
      : preset.color;
  return { material, restitution, friction, playable, color };
}

/**
 * Computes the deterministic 3x3 rotation matrix rows for Euler YXZ
 * (`Ry(yaw) * Rx(pitch) * Rz(roll)`), matching Three.js `'YXZ'` order.
 */
export function eulerYXZMatrix3(
  yawDeg: number,
  pitchDeg: number,
  rollDeg: number
): [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
] {
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const roll = (rollDeg * Math.PI) / 180;

  const cy = detCos(yaw);
  const syr = detSin(yaw);
  const cx = detCos(pitch);
  const sxr = detSin(pitch);
  const cz = detCos(roll);
  const szr = detSin(roll);

  return [
    cy * cz + syr * sxr * szr,
    -cy * szr + syr * sxr * cz,
    syr * cx,
    cx * szr,
    cx * cz,
    -sxr,
    -syr * cz + cy * sxr * szr,
    syr * szr + cy * sxr * cz,
    cy * cx,
  ];
}

/**
 * Converts a world-space upward surface normal `normal` and desired `yawDeg`
 * into exact Euler YXZ `{ pitchDeg, rollDeg }` so local `+Y` aligns with `normal`.
 */
export function surfaceNormalToPitchRollDeg(
  normal: Vec3Tuple,
  yawDeg = 0
): { pitchDeg: number; rollDeg: number } {
  const len = detHypot(normal[0], normal[1], normal[2]);
  if (len < 1e-6) return { pitchDeg: 0, rollDeg: 0 };
  const nx = normal[0] / len;
  const ny = normal[1] / len;
  const nz = normal[2] / len;
  if (ny < 0.25) return { pitchDeg: 0, rollDeg: 0 };

  const yaw = (yawDeg * Math.PI) / 180;
  const cy = detCos(yaw);
  const syr = detSin(yaw);
  // Rotate normal into yaw-unrotated space: Ry(-yaw) * N
  const lx = nx * cy - nz * syr;
  const ly = ny;
  const lz = nx * syr + nz * cy;

  const rollRad = -detAsin(Math.max(-1, Math.min(1, lx)));
  const pitchRad = detAtan2(lz, ly);
  const pitchDeg = Number(((pitchRad * 180) / Math.PI).toFixed(1));
  const rollDeg = Number(((rollRad * 180) / Math.PI).toFixed(1));
  if (Math.abs(pitchDeg) < 0.2 && Math.abs(rollDeg) < 0.2) {
    return { pitchDeg: 0, rollDeg: 0 };
  }
  return {
    pitchDeg: Math.abs(pitchDeg) < 0.2 ? 0 : pitchDeg,
    rollDeg: Math.abs(rollDeg) < 0.2 ? 0 : rollDeg,
  };
}

function makeTransform(solid: SolidPrimitive): (local: Vec3Tuple) => Vec3Tuple {
  const [px, py, pz] = solid.position;
  const pivX = solid.pivot?.[0] ?? 0;
  const pivY = solid.pivot?.[1] ?? 0;
  const pivZ = solid.pivot?.[2] ?? 0;
  const sx = Math.max(0.04, solid.scale[0]);
  const sy = Math.max(0.04, solid.scale[1]);
  const sz = Math.max(0.04, solid.scale[2]);
  const [m00, m01, m02, m10, m11, m12, m20, m21, m22] = eulerYXZMatrix3(
    solid.yawDeg ?? 0,
    solid.pitchDeg ?? 0,
    solid.rollDeg ?? 0
  );

  return (local: Vec3Tuple): Vec3Tuple => {
    const x = local[0] * sx - pivX;
    const y = local[1] * sy - pivY;
    const z = local[2] * sz - pivZ;
    return [
      px + m00 * x + m01 * y + m02 * z,
      py + m10 * x + m11 * y + m12 * z,
      pz + m20 * x + m21 * y + m22 * z,
    ];
  };
}

function pushSolidTri(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  meta: {
    material: SurfaceMaterialId;
    color: string;
    restitution: number;
    friction: number;
    playable: boolean;
    walkable: boolean;
    smoothSeam?: boolean;
    smoothGroup?: string;
  }
): void {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const acx = c[0] - a[0];
  const acy = c[1] - a[1];
  const acz = c[2] - a[2];
  const nx = aby * acz - abz * acy;
  const ny = abz * acx - abx * acz;
  const nz = abx * acy - aby * acx;
  const len = detHypot(nx, ny, nz);
  if (len < 1e-7) return;
  out.push({
    a: [a[0], a[1], a[2]],
    b: [b[0], b[1], b[2]],
    c: [c[0], c[1], c[2]],
    normal: [nx / len, ny / len, nz / len],
    material: meta.material,
    customColor: meta.color,
    customRestitution: meta.restitution,
    customFriction: meta.friction,
    ...(meta.smoothSeam ? { smoothSeam: true } : {}),
    ...(meta.smoothGroup ? { smoothGroup: meta.smoothGroup } : {}),
    ...(!meta.playable ? { offCourse: true } : {}),
    ...(!meta.walkable ? { nonWalkable: true } : {}),
  });
}

function pushSolidQuad(
  out: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  d: Vec3Tuple,
  meta: {
    material: SurfaceMaterialId;
    color: string;
    restitution: number;
    friction: number;
    playable: boolean;
    walkable: boolean;
    smoothSeam?: boolean;
    smoothGroup?: string;
  }
): void {
  pushSolidTri(out, a, b, c, meta);
  pushSolidTri(out, a, c, d, meta);
}

/**
 * Compiles a deterministic low-poly 3D SolidPrimitive into outward-facing
 * `PhysicsTriangle[]` (local bottom rests at y = 0 so placed shapes sit flush).
 */
export function buildSolidTriangles(solid: SolidPrimitive): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = [];
  const xf = makeTransform(solid);
  const phys = resolveSolidPhysics(solid);
  const meta = {
    material: phys.material,
    color: phys.color,
    restitution: phys.restitution,
    friction: phys.friction,
    playable: phys.playable,
    walkable: solid.walkable !== false,
  };

  switch (solid.shape) {
    case 'box': {
      const b0 = xf([-0.5, 0, 0.5]);
      const b1 = xf([0.5, 0, 0.5]);
      const b2 = xf([0.5, 0, -0.5]);
      const b3 = xf([-0.5, 0, -0.5]);
      const t0 = xf([-0.5, 1, 0.5]);
      const t1 = xf([0.5, 1, 0.5]);
      const t2 = xf([0.5, 1, -0.5]);
      const t3 = xf([-0.5, 1, -0.5]);
      // Top (+Y), Bottom (-Y), Front (+Z), Right (+X), Back (-Z), Left (-X)
      pushSolidQuad(out, t0, t1, t2, t3, meta);
      pushSolidQuad(out, b3, b2, b1, b0, meta);
      pushSolidQuad(out, b0, b1, t1, t0, meta);
      pushSolidQuad(out, b1, b2, t2, t1, meta);
      pushSolidQuad(out, b2, b3, t3, t2, meta);
      pushSolidQuad(out, b3, b0, t0, t3, meta);
      break;
    }

    case 'wedge': {
      // Ramp rising from z=+0.5 (y=0) to z=-0.5 (y=1)
      const f0 = xf([-0.5, 0, 0.5]);
      const f1 = xf([0.5, 0, 0.5]);
      const b0 = xf([-0.5, 0, -0.5]);
      const b1 = xf([0.5, 0, -0.5]);
      const t0 = xf([-0.5, 1, -0.5]);
      const t1 = xf([0.5, 1, -0.5]);
      // Sloped ramp face (smoothSeam for seamless ball roll-up!)
      pushSolidQuad(out, f0, f1, t1, t0, { ...meta, smoothSeam: true });
      // Back vertical face (-Z)
      pushSolidQuad(out, b1, b0, t0, t1, meta);
      // Bottom (-Y)
      pushSolidQuad(out, b0, b1, f1, f0, meta);
      // Left (-X) and Right (+X) triangular cheeks
      pushSolidTri(out, b0, f0, t0, meta);
      pushSolidTri(out, f1, b1, t1, meta);
      break;
    }

    case 'pyramid': {
      const b0 = xf([-0.5, 0, 0.5]);
      const b1 = xf([0.5, 0, 0.5]);
      const b2 = xf([0.5, 0, -0.5]);
      const b3 = xf([-0.5, 0, -0.5]);
      const apex = xf([0, 1, 0]);
      pushSolidQuad(out, b3, b2, b1, b0, meta);
      pushSolidTri(out, b0, b1, apex, meta);
      pushSolidTri(out, b1, b2, apex, meta);
      pushSolidTri(out, b2, b3, apex, meta);
      pushSolidTri(out, b3, b0, apex, meta);
      break;
    }

    case 'cylinder': {
      const segs = resolveSolidSegments(solid);
      const botCenter = xf([0, 0, 0]);
      const topCenter = xf([0, 1, 0]);
      const botRing: Vec3Tuple[] = [];
      const topRing: Vec3Tuple[] = [];
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const x = detCos(a) * 0.5;
        const z = -detSin(a) * 0.5;
        botRing.push(xf([x, 0, z]));
        topRing.push(xf([x, 1, z]));
      }
      const solidSmoothGroup = `solid:${solid.id}`;
      for (let i = 0; i < segs; i++) {
        const next = (i + 1) % segs;
        pushSolidQuad(
          out,
          botRing[i],
          botRing[next],
          topRing[next],
          topRing[i],
          { ...meta, smoothSeam: true, smoothGroup: solidSmoothGroup }
        );
        pushSolidTri(out, topCenter, topRing[i], topRing[next], meta);
        pushSolidTri(out, botCenter, botRing[next], botRing[i], meta);
      }
      break;
    }

    case 'cone': {
      const segs = resolveSolidSegments(solid);
      const botCenter = xf([0, 0, 0]);
      const apex = xf([0, 1, 0]);
      const botRing: Vec3Tuple[] = [];
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const x = detCos(a) * 0.5;
        const z = -detSin(a) * 0.5;
        botRing.push(xf([x, 0, z]));
      }
      const coneSmoothGroup = `solid:${solid.id}`;
      for (let i = 0; i < segs; i++) {
        const next = (i + 1) % segs;
        pushSolidTri(out, botRing[i], botRing[next], apex, {
          ...meta,
          smoothSeam: true,
          smoothGroup: coneSmoothGroup,
        });
        pushSolidTri(out, botCenter, botRing[next], botRing[i], meta);
      }
      break;
    }

    case 'sphere': {
      const segs = resolveSolidSegments(solid);
      const rings = Math.max(3, Math.min(32, Math.round((segs * 7) / 12)));
      const south = xf([0, 0, 0]);
      const north = xf([0, 1, 0]);
      const rows: Vec3Tuple[][] = [];
      for (let r = 1; r < rings; r++) {
        const phi = (r / rings) * Math.PI; // 0 (north) .. PI (south)
        const y = 0.5 + 0.5 * detCos(phi);
        const rad = 0.5 * detSin(phi);
        const row: Vec3Tuple[] = [];
        for (let s = 0; s < segs; s++) {
          const theta = (s / segs) * Math.PI * 2;
          row.push(xf([detCos(theta) * rad, y, -detSin(theta) * rad]));
        }
        rows.push(row);
      }
      const sphereSmoothGroup = `solid:${solid.id}`;
      // North cap (outward normal points +Y)
      for (let s = 0; s < segs; s++) {
        const next = (s + 1) % segs;
        pushSolidTri(out, north, rows[0][s], rows[0][next], {
          ...meta,
          smoothSeam: true,
          smoothGroup: sphereSmoothGroup,
        });
      }
      // Middle bands
      for (let r = 0; r < rows.length - 1; r++) {
        const upper = rows[r];
        const lower = rows[r + 1];
        for (let s = 0; s < segs; s++) {
          const next = (s + 1) % segs;
          pushSolidQuad(out, lower[s], lower[next], upper[next], upper[s], {
            ...meta,
            smoothSeam: true,
            smoothGroup: sphereSmoothGroup,
          });
        }
      }
      // South cap (outward normal points -Y)
      const lastRow = rows[rows.length - 1];
      for (let s = 0; s < segs; s++) {
        const next = (s + 1) % segs;
        pushSolidTri(out, south, lastRow[next], lastRow[s], {
          ...meta,
          smoothSeam: true,
          smoothGroup: sphereSmoothGroup,
        });
      }
      break;
    }

    case 'arch': {
      // Hollow navigable archway: outer x in [-0.5, 0.5], y in [0, 1], z in [-0.5, 0.5].
      // Legacy arches (no radius/thickness/archHeight) preserve exact normalized proportions;
      // parametric arches build a true circular semicircular arc with uniform wall thickness
      // and straight vertical pillars of height `archHeight` normalized into `solid.scale`.
      const archParams = resolveArchParams(solid);
      const arcSegs = resolveSolidSegments(solid);

      let outerRx = 0.5;
      let innerRx = 0.3;
      let outerRy = 0.5;
      let innerRy = 0.3;
      let springY = 0.5;
      if (archParams.isParametric) {
        const natW = Math.max(0.04, archParams.outerR * 2);
        const natH = Math.max(0.04, archParams.legHeight + archParams.outerR);
        outerRx = 0.5;
        innerRx = archParams.innerR / natW;
        outerRy = archParams.outerR / natH;
        innerRy = archParams.innerR / natH;
        springY = archParams.legHeight / natH;
      }

      // Cross-section path from bottom-left pillar up around arch to bottom-right pillar
      const innerPts: Array<[number, number]> = [];
      const outerPts: Array<[number, number]> = [];
      if (springY > 1e-6) {
        innerPts.push([-innerRx, 0]);
        outerPts.push([-outerRx, 0]);
      }
      for (let i = 0; i <= arcSegs; i++) {
        const ang = Math.PI - (i / arcSegs) * Math.PI; // PI (left) -> 0 (right)
        innerPts.push([detCos(ang) * innerRx, springY + detSin(ang) * innerRy]);
        outerPts.push([detCos(ang) * outerRx, springY + detSin(ang) * outerRy]);
      }
      if (springY > 1e-6) {
        innerPts.push([innerRx, 0]);
        outerPts.push([outerRx, 0]);
      }

      const count = innerPts.length;
      for (let i = 0; i < count - 1; i++) {
        const [ix0, iy0] = innerPts[i];
        const [ix1, iy1] = innerPts[i + 1];
        const [ox0, oy0] = outerPts[i];
        const [ox1, oy1] = outerPts[i + 1];

        const fIn0 = xf([ix0, iy0, 0.5]);
        const fIn1 = xf([ix1, iy1, 0.5]);
        const fOut0 = xf([ox0, oy0, 0.5]);
        const fOut1 = xf([ox1, oy1, 0.5]);

        const bIn0 = xf([ix0, iy0, -0.5]);
        const bIn1 = xf([ix1, iy1, -0.5]);
        const bOut0 = xf([ox0, oy0, -0.5]);
        const bOut1 = xf([ox1, oy1, -0.5]);

        // Front face (+Z)
        pushSolidQuad(out, fOut0, fIn0, fIn1, fOut1, meta);
        // Back face (-Z)
        pushSolidQuad(out, bIn0, bOut0, bOut1, bIn1, meta);
        // Outer perimeter
        pushSolidQuad(out, bOut0, fOut0, fOut1, bOut1, {
          ...meta,
          smoothSeam: true,
          smoothGroup: `solid:${solid.id}:outer`,
        });
        // Inner tunnel lining
        pushSolidQuad(out, fIn0, bIn0, bIn1, fIn1, {
          ...meta,
          smoothSeam: true,
          smoothGroup: `solid:${solid.id}:inner`,
        });
      }

      // Bottom caps of left & right pillar feet
      pushSolidQuad(
        out,
        xf([-outerRx, 0, -0.5]),
        xf([-innerRx, 0, -0.5]),
        xf([-innerRx, 0, 0.5]),
        xf([-outerRx, 0, 0.5]),
        meta
      );
      pushSolidQuad(
        out,
        xf([innerRx, 0, -0.5]),
        xf([outerRx, 0, -0.5]),
        xf([outerRx, 0, 0.5]),
        xf([innerRx, 0, 0.5]),
        meta
      );
      break;
    }

    case 'torus': {
      // Standing upright ring in XY plane resting at y = 0 (center at y = 0.5)
      const torusParams = resolveTorusParams(solid);
      const majorSegs = resolveSolidSegments(solid);
      const minorSegs = Math.max(
        4,
        Math.min(32, Math.round((majorSegs * 8) / 14))
      );
      const normR = torusParams.isParametric
        ? torusParams.majorR / (torusParams.outerR * 2)
        : 0.36;
      const normr = torusParams.isParametric
        ? torusParams.tubeR / (torusParams.outerR * 2)
        : 0.14;
      const zHalf = torusParams.isParametric ? 0.5 : normr * 2.5;
      const rings: Vec3Tuple[][] = [];
      for (let i = 0; i < majorSegs; i++) {
        const u = (i / majorSegs) * Math.PI * 2;
        const cu = detCos(u);
        const su = detSin(u);
        const ring: Vec3Tuple[] = [];
        for (let j = 0; j < minorSegs; j++) {
          const v = (j / minorSegs) * Math.PI * 2;
          const cv = detCos(v);
          const sv = detSin(v);
          const radial = normR + normr * cv;
          const x = radial * cu;
          const y = 0.5 + radial * su;
          const z = zHalf * sv;
          ring.push(xf([x, y, z]));
        }
        rings.push(ring);
      }
      const torusSmoothGroup = `solid:${solid.id}`;
      for (let i = 0; i < majorSegs; i++) {
        const nextI = (i + 1) % majorSegs;
        for (let j = 0; j < minorSegs; j++) {
          const nextJ = (j + 1) % minorSegs;
          pushSolidQuad(
            out,
            rings[i][j],
            rings[nextI][j],
            rings[nextI][nextJ],
            rings[i][nextJ],
            { ...meta, smoothSeam: true, smoothGroup: torusSmoothGroup }
          );
        }
      }
      break;
    }
  }

  return out;
}

export interface SolidWorldBasis {
  origin: Vec3Tuple;
  center: Vec3Tuple;
  right: Vec3Tuple;
  up: Vec3Tuple;
  forward: Vec3Tuple;
  scale: Vec3Tuple;
}

/**
 * Returns the world-space orthonormal axes (Euler YXZ matching `makeTransform`),
 * base origin, true rotated center, and clamped scale of a `SolidPrimitive`.
 */
export function getSolidBasisWorld(
  solid: Pick<
    SolidPrimitive,
    'position' | 'scale' | 'yawDeg' | 'pitchDeg' | 'rollDeg' | 'pivot'
  >
): SolidWorldBasis {
  const [px, py, pz] = solid.position;
  const pivX = solid.pivot?.[0] ?? 0;
  const pivY = solid.pivot?.[1] ?? 0;
  const pivZ = solid.pivot?.[2] ?? 0;
  const sx = Math.max(0.04, solid.scale[0]);
  const sy = Math.max(0.04, solid.scale[1]);
  const sz = Math.max(0.04, solid.scale[2]);
  const yaw = ((solid.yawDeg ?? 0) * Math.PI) / 180;
  const pitch = ((solid.pitchDeg ?? 0) * Math.PI) / 180;
  const roll = ((solid.rollDeg ?? 0) * Math.PI) / 180;

  const cy = detCos(yaw);
  const syr = detSin(yaw);
  const cx = detCos(pitch);
  const sxr = detSin(pitch);
  const cz = detCos(roll);
  const szr = detSin(roll);

  // Columns of R = Ry(yaw) * Rx(pitch) * Rz(roll)
  const right: Vec3Tuple = [
    cy * cz + syr * sxr * szr,
    cx * szr,
    -syr * cz + cy * sxr * szr,
  ];
  const up: Vec3Tuple = [
    -cy * szr + syr * sxr * cz,
    cx * cz,
    syr * szr + cy * sxr * cz,
  ];
  const forward: Vec3Tuple = [syr * cx, -sxr, cy * cx];

  // Base origin of local geometry [0, 0, 0] in world space = position - R * pivot
  const ox = px - (right[0] * pivX + up[0] * pivY + forward[0] * pivZ);
  const oy = py - (right[1] * pivX + up[1] * pivY + forward[1] * pivZ);
  const oz = pz - (right[2] * pivX + up[2] * pivY + forward[2] * pivZ);

  const halfY = sy * 0.5;
  const center: Vec3Tuple = [
    ox + up[0] * halfY,
    oy + up[1] * halfY,
    oz + up[2] * halfY,
  ];

  return {
    origin: [ox, oy, oz],
    center,
    right,
    up,
    forward,
    scale: [sx, sy, sz],
  };
}

/**
 * Returns all 8 world-space corners of a `SolidPrimitive`'s oriented bounding box
 * (`x ∈ [-sx/2, sx/2]`, `y ∈ [0, sy]`, `z ∈ [-sz/2, sz/2]`).
 */
export function getSolidWorldCorners(solid: SolidPrimitive): Vec3Tuple[] {
  const b = getSolidBasisWorld(solid);
  const hx = b.scale[0] * 0.5;
  const sy = b.scale[1];
  const hz = b.scale[2] * 0.5;
  const pt = (lx: number, ly: number, lz: number): Vec3Tuple => [
    b.origin[0] + b.right[0] * lx + b.up[0] * ly + b.forward[0] * lz,
    b.origin[1] + b.right[1] * lx + b.up[1] * ly + b.forward[1] * lz,
    b.origin[2] + b.right[2] * lx + b.up[2] * ly + b.forward[2] * lz,
  ];
  return [
    pt(-hx, 0, -hz),
    pt(hx, 0, -hz),
    pt(hx, 0, hz),
    pt(-hx, 0, hz),
    pt(-hx, sy, -hz),
    pt(hx, sy, -hz),
    pt(hx, sy, hz),
    pt(-hx, sy, hz),
  ];
}

/**
 * Computes exact Euclidean distance from `worldPos` to a `SolidPrimitive`'s rotated
 * oriented bounding box (`0` if inside the box).
 */
export function distanceToSolidObb(
  solid: SolidPrimitive,
  worldPos: Vec3Tuple
): { dist: number; inside: boolean; localPos: Vec3Tuple } {
  const b = getSolidBasisWorld(solid);
  const dx = worldPos[0] - b.origin[0];
  const dy = worldPos[1] - b.origin[1];
  const dz = worldPos[2] - b.origin[2];
  const lx = dx * b.right[0] + dy * b.right[1] + dz * b.right[2];
  const ly = dx * b.up[0] + dy * b.up[1] + dz * b.up[2];
  const lz = dx * b.forward[0] + dy * b.forward[1] + dz * b.forward[2];

  const hx = b.scale[0] * 0.5;
  const sy = b.scale[1];
  const hz = b.scale[2] * 0.5;

  const ex = Math.max(0, Math.abs(lx) - hx);
  const ey = ly < 0 ? -ly : ly > sy ? ly - sy : 0;
  const ez = Math.max(0, Math.abs(lz) - hz);
  const dist = detHypot(ex, ey, ez);
  return {
    dist,
    inside: dist <= 1e-6,
    localPos: [lx, ly, lz],
  };
}

export function getSolidCenter(solid: SolidPrimitive): Vec3Tuple {
  return getSolidBasisWorld(solid).center;
}

export function getSolidBoundingRadius(solid: SolidPrimitive): number {
  return Math.max(
    0.25,
    detHypot(solid.scale[0] * 0.5, solid.scale[1] * 0.5, solid.scale[2] * 0.5)
  );
}
