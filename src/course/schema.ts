import type {
  SurfaceMaterialId,
  Transform3D,
  Vec3Tuple,
} from '../core/types.ts';

export const COURSE_SCHEMA_VERSION = 1 as const;

export type CourseThemeId =
  | 'coastal'
  | 'alpine'
  | 'sunset_desert'
  | 'midnight_neon'
  | 'custom';

export interface EnvironmentConfig {
  skyTopColor: string;
  skyHorizonColor: string;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  sunDirection: Vec3Tuple;
  sunColor: string;
  ambientColor: string;
  waterLevel?: number;
  waterColor?: string;
  terrainColor?: string;
}

export interface CupDefinition {
  id: string;
  position: Vec3Tuple;
  label?: string;
  flagColor?: string;
  showFlag?: boolean;
}

export type ModularPieceKind =
  | 'straight'
  | 'curve'
  | 'ramp'
  | 'hill'
  | 'green_pad'
  | 'bridge'
  | 'tee_pad';

export interface ModularPieceInstance {
  id: string;
  kind: ModularPieceKind;
  position: Vec3Tuple;
  yawDeg: number;
  surface?: SurfaceMaterialId;
  bumperMaterial?: SurfaceMaterialId;
  bumperHeight?: number;
  bumperWidth?: number;
  length?: number;
  width?: number;
  radius?: number;
  angleDeg?: number;
  bankDeg?: number;
  deltaY?: number;
  peakHeight?: number;
  shape?: 'circle' | 'octagon' | 'rect';
  bumperLeft?: boolean;
  bumperRight?: boolean;
  bumperBack?: boolean;
  bumperFront?: boolean;
  bumperInner?: boolean;
  bumperOuter?: boolean;
  /** Optional edge indices (0..sides-1) on green_pad left open without a bumper (e.g. ramp entry) */
  openEdges?: number[];
  thickness?: number;
}

export interface SplineControlPoint {
  position: Vec3Tuple;
  width: number;
  bankDeg?: number;
  leftBumper?: boolean;
  rightBumper?: boolean;
  surface?: SurfaceMaterialId;
}

export interface SplineTrack {
  id: string;
  closed?: boolean;
  tension?: number;
  samplesPerSegment?: number;
  bumperHeight?: number;
  bumperWidth?: number;
  bumperMaterial?: SurfaceMaterialId;
  surface?: SurfaceMaterialId;
  thickness?: number;
  startCapBumper?: boolean;
  endCapBumper?: boolean;
  points: SplineControlPoint[];
}

export interface PolygonVertex {
  x: number;
  z: number;
  y?: number;
  bumperToNext?: boolean;
}

export interface ElevationNode {
  x: number;
  z: number;
  radius: number;
  deltaY: number;
  falloff?: 'smoothstep' | 'cone' | 'flat_top';
}

export interface PolygonSurface {
  id: string;
  position: Vec3Tuple;
  surface: SurfaceMaterialId;
  thickness?: number;
  bumperHeight?: number;
  bumperWidth?: number;
  bumperMaterial?: SurfaceMaterialId;
  subdivisionSpacing?: number;
  vertices: PolygonVertex[];
  elevationNodes?: ElevationNode[];
}

export type ObstacleKind =
  | 'bumper_block'
  | 'bumper_cylinder'
  | 'wedge_ramp'
  | 'boost_pad'
  | 'rotating_windmill'
  | 'sliding_gate'
  | 'pendulum_blocker';

export interface ObstacleInstance {
  id: string;
  kind: ObstacleKind;
  position: Vec3Tuple;
  yawDeg: number;
  size?: Vec3Tuple;
  radius?: number;
  height?: number;
  material?: SurfaceMaterialId;
  speed?: number;
  amplitude?: number;
  rpm?: number;
  phaseOffset?: number;
  periodSec?: number;
  slideDistance?: number;
}

export type PropKind =
  | 'pine_tree'
  | 'palm_tree'
  | 'boulder'
  | 'wooden_fence'
  | 'lantern'
  | 'clubhouse_pavilion'
  | 'signboard'
  | 'bench'
  | 'flower_cluster'
  | 'island_cliff'
  | 'ball_dispenser';

export interface PropInstance {
  id: string;
  kind: PropKind;
  position: Vec3Tuple;
  yawDeg?: number;
  scale?: number | Vec3Tuple;
  color?: string;
  label?: string;
  gltfUrl?: string;
}

export interface HoleDefinition {
  id: string;
  name: string;
  par: number;
  maxStrokes?: number;
  tee: Transform3D;
  cups: CupDefinition[];
  oobMinY: number;
  pieces: ModularPieceInstance[];
  splines: SplineTrack[];
  polygons: PolygonSurface[];
  obstacles: ObstacleInstance[];
  props: PropInstance[];
}

export interface CourseDefinition {
  schemaVersion: typeof COURSE_SCHEMA_VERSION;
  id: string;
  name: string;
  author: string;
  description?: string;
  theme: CourseThemeId;
  environment: EnvironmentConfig;
  holes: HoleDefinition[];
  updatedAt: number;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const VALID_SURFACES = new Set<string>([
  'fairway',
  'rough',
  'sand',
  'ice',
  'wood_bumper',
  'stone',
  'boost',
  'oob',
  'water',
]);

function isFiniteVec3(v: unknown): v is Vec3Tuple {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

export function validateCourseDefinition(course: unknown): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!course || typeof course !== 'object') {
    return { valid: false, errors: ['Course must be an object'], warnings };
  }

  const c = course as Partial<CourseDefinition>;
  if (c.schemaVersion !== COURSE_SCHEMA_VERSION) {
    errors.push(
      `Unsupported schemaVersion: ${String(c.schemaVersion)} (expected ${COURSE_SCHEMA_VERSION})`
    );
  }
  if (typeof c.id !== 'string' || c.id.trim().length === 0) {
    errors.push('Course id must be a non-empty string');
  }
  if (typeof c.name !== 'string' || c.name.trim().length === 0) {
    errors.push('Course name must be a non-empty string');
  }
  if (!c.environment || !isFiniteVec3(c.environment.sunDirection)) {
    errors.push('Course environment.sunDirection must be a finite 3-tuple');
  }
  if (!Array.isArray(c.holes) || c.holes.length === 0) {
    errors.push('Course must contain at least one hole');
  } else {
    c.holes.forEach((hole, index) => {
      const prefix = `Hole[${index}] (${hole?.id ?? 'unknown'})`;
      if (!hole || typeof hole !== 'object') {
        errors.push(`${prefix} must be an object`);
        return;
      }
      if (typeof hole.par !== 'number' || hole.par < 1 || hole.par > 10) {
        errors.push(`${prefix} par must be between 1 and 10`);
      }
      if (!hole.tee || !isFiniteVec3(hole.tee.position)) {
        errors.push(`${prefix} missing valid tee.position`);
      }
      if (!Array.isArray(hole.cups) || hole.cups.length === 0) {
        errors.push(`${prefix} must define at least one cup`);
      } else {
        hole.cups.forEach((cup, cupIdx) => {
          if (!cup || !isFiniteVec3(cup.position)) {
            errors.push(`${prefix} cup[${cupIdx}] missing valid position`);
          }
        });
      }
      const pieceCount = Array.isArray(hole.pieces) ? hole.pieces.length : 0;
      const splineCount = Array.isArray(hole.splines) ? hole.splines.length : 0;
      const polyCount = Array.isArray(hole.polygons) ? hole.polygons.length : 0;
      if (pieceCount + splineCount + polyCount === 0) {
        warnings.push(`${prefix} has no playable surface geometry`);
      }
      if (Array.isArray(hole.splines)) {
        hole.splines.forEach((sp, spIdx) => {
          if (!Array.isArray(sp.points) || sp.points.length < 2) {
            errors.push(`${prefix} spline[${spIdx}] needs at least 2 points`);
          }
        });
      }
      if (Array.isArray(hole.polygons)) {
        hole.polygons.forEach((poly, polyIdx) => {
          if (!VALID_SURFACES.has(poly.surface)) {
            errors.push(`${prefix} polygon[${polyIdx}] has invalid surface`);
          }
          if (!Array.isArray(poly.vertices) || poly.vertices.length < 3) {
            errors.push(
              `${prefix} polygon[${polyIdx}] needs at least 3 vertices`
            );
          }
        });
      }
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
