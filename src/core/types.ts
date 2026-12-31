export type Vec2Tuple = [number, number];
export type Vec3Tuple = [number, number, number];
export type QuatTuple = [number, number, number, number];

export interface Transform3D {
  position: Vec3Tuple;
  yawDeg: number;
}

export type SurfaceMaterialId =
  | 'fairway'
  | 'rough'
  | 'dirt'
  | 'sand'
  | 'ice'
  | 'wood_bumper'
  | 'elastic_bumper'
  | 'stone'
  | 'boost'
  | 'oob'
  | 'water'
  | 'lava';

export type AppMode = 'clubhouse' | 'playing' | 'designer';

export type MenuTab = 'home' | 'solo' | 'multiplayer' | 'designer' | 'settings';

export type PlatformKind = 'vr' | 'desktop' | 'mobile';

export type Handedness = 'right' | 'left';

export type LocomotionMode = 'teleport' | 'smooth_walk';

export type TurnMode = 'snap' | 'smooth' | 'off';

export type MobileSwingMode = 'touch' | 'motion';

export type GameRoundMode = 'simultaneous' | 'turn_based';

export type ScoringMode = 'strokes' | 'ranked';

export type SpatialVoiceMode = 'spatial' | 'global';

export interface DynamicSurfaceMotion {
  /** Stable identifier of the moving obstacle or MotionPath assembly */
  ownerId?: string;
  /** World-space linear velocity (m/s) of the moving obstacle body/pivot */
  linearVel: Vec3Tuple;
  /** World-space rotation pivot point (used with `angularVel x (contact - pivot)`) */
  pivot: Vec3Tuple;
  /** World-space angular velocity vector (rad/s) */
  angularVel: Vec3Tuple;
  /** Current 4x4 column-major world transform of this moving body (16 floats, updated in-place) */
  worldMatrix?: Float64Array;
  /** Inverse of `worldMatrix` (16 floats, updated in-place) for world<->local surface anchoring */
  invWorldMatrix?: Float64Array;
  /** Current world-space horizontal yaw angle (rad, +CCW around +Y) extracted from `worldMatrix` */
  yawRad?: number;
  /** World-space bounding box [minX, minY, minZ, maxX, maxY, maxZ] updated in-place for fast culling */
  worldAabb?: Float64Array;
}

/** Reference back to the authoring entity that produced a compiled triangle or mesh */
export interface EntityOwnerRef {
  kind:
    | 'piece'
    | 'spline'
    | 'polygon'
    | 'obstacle'
    | 'prop'
    | 'solid'
    | 'bumper'
    | 'tee'
    | 'cup';
  id: string;
}

export interface PhysicsTriangle {
  a: Vec3Tuple;
  b: Vec3Tuple;
  c: Vec3Tuple;
  normal: Vec3Tuple;
  /** Optional per-vertex analytical/smooth normals `[nA, nB, nC]` for curved hills, bumpers, half-pipes & solids */
  smoothNormals?: [Vec3Tuple, Vec3Tuple, Vec3Tuple];
  /**
   * Optional smoothing-group ID for `computeSmoothVertexNormals`.
   * Only triangles sharing the same `smoothGroup` (within the crease angle)
   * blend per-vertex smooth physics normals. Plain faceted/flat polygons omit
   * `smoothGroup` while keeping `smoothSeam: true` for ghost-edge suppression.
   */
  smoothGroup?: string;
  material: SurfaceMaterialId;
  smoothSeam?: boolean;
  /** True for bumper tops/sides/railings so standing foot-height sampling ignores them */
  nonWalkable?: boolean;
  /** True for bumper bottom caps so standing over a bumper stays supported at green height */
  walkableBase?: boolean;
  /** True for non-course structures (e.g. pedestrian walkways) so stopping on them resets OOB */
  offCourse?: boolean;
  boostDirection?: Vec3Tuple;
  /** World-space water flow velocity (m/s) for flowing rivers & waterfalls (zero/undefined for still ponds/canals) */
  waterFlow?: Vec3Tuple;
  /** Analytical world-space surface velocity for animated dynamic obstacle triangles */
  motion?: DynamicSurfaceMotion;
  /** Optional custom hex color (e.g. '#ef4444') for arbitrary-colored Solid primitives */
  customColor?: string;
  /** Optional custom bounce restitution override (0..1.6) for Solid primitives */
  customRestitution?: number;
  /** Optional custom rolling friction override (0.01..2.0) for Solid primitives */
  customFriction?: number;
  /** Optional explicit per-vertex UVs `[uvA, uvB, uvC]` (e.g., flow-aligned lava rivers) */
  uvs?: [Vec2Tuple, Vec2Tuple, Vec2Tuple];
  /** Optional owning authoring entity for pixel-exact Designer raycast hit-testing */
  ownerRef?: EntityOwnerRef;
}
