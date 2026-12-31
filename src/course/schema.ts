import { detAsin, detAtan2, detCos, detHypot, detSin } from '../core/det-math.ts';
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

export type WeatherEffectKind = 'none' | 'snow';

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
  /** Optional override color for the rough/island ground surface (e.g. snow white or mesa terracotta) */
  groundColor?: string;
  /** Optional ambient weather effect ('none' | 'snow') */
  weather?: WeatherEffectKind;
}

export interface CupDefinition {
  id: string;
  position: Vec3Tuple;
  label?: string;
  flagColor?: string;
  showFlag?: boolean;
  /** Optional parent object ID this cup moves/rotates with in the Course Designer */
  anchorId?: string;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface TeeDefinition extends Transform3D {
  /** Optional parent object ID this tee moves/rotates with in the Course Designer */
  anchorId?: string;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export type SlopeProfileKind =
  | 'smooth'
  | 'linear'
  | 'launch_quarter'
  | 'hill';

export type ModularPieceKind =
  | 'straight'
  | 'curve'
  | 'ramp'
  | 'hill'
  | 'green_pad'
  | 'bridge'
  | 'tee_pad'
  | 'walkway_connector';

export type MotionEasingKind =
  | 'linear'
  | 'ease'
  | 'ease-in'
  | 'ease-out'
  | 'ease-in-out';

export interface MotionKeyframe {
  /** World-space position [x, y, z] at this keyframe */
  position: Vec3Tuple;
  /** World-space rotation [yawDeg, pitchDeg, rollDeg] at this keyframe */
  rotation: Vec3Tuple;
  /** Relative scale multiplier [sx, sy, sz] at this keyframe (1,1,1 = base size) */
  scale: Vec3Tuple;
  /** Travel duration in seconds to arrive at this keyframe */
  durationSec: number;
  /** Dwell pause in seconds at this keyframe before moving on */
  delaySec: number;
  /** Easing curve for the transition arriving at this keyframe */
  easing: MotionEasingKind;
}

export interface MotionPath {
  enabled?: boolean;
  /** If true, reverses back through the keyframes after reaching the end */
  alternate?: boolean;
  /** Phase offset in seconds for synchronizing or offsetting copied moving objects */
  phaseSec?: number;
  /** Dwell pause in seconds at the object's base pose (Node #1 / Start) before departing */
  startDelaySec?: number;
  /**
   * Ordered target keyframe nodes (Node #2, #3, ...) along the motion path.
   * The object's own base position & orientation always acts as Node #1 (Start).
   */
  keyframes: MotionKeyframe[];
}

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
  /** Optional vertical entry pitch angle in degrees (0 = flat, +45 = climbing 45°, 180 = inverted). */
  entryAngleDeg?: number;
  /** Optional vertical exit pitch angle in degrees (0 = flat, 35 = jump ramp, 90 = quarter-pipe, 360 = full vertical loop). */
  exitAngleDeg?: number;
  /** Optional lateral exit offset in meters (negative = left, positive = right) relative to entrance. */
  skew?: number;
  bankDeg?: number;
  /** Optional explicit bank angle (degrees) at track entry (t = 0); when omitted, auto-matches neighbors or uniform `bankDeg` */
  startBankDeg?: number;
  /** Optional explicit bank angle (degrees) at track exit (t = 1); when omitted, auto-matches neighbors or uniform `bankDeg` */
  endBankDeg?: number;
  deltaY?: number;
  peakHeight?: number;
  /** Elevation curve profile for straight & curved track segments (default: 'smooth', or 'hill' for kind='hill') */
  slopeProfile?: SlopeProfileKind;
  shape?: 'circle' | 'octagon' | 'rect';
  bumperLeft?: boolean;
  bumperRight?: boolean;
  bumperBack?: boolean;
  bumperFront?: boolean;
  bumperLeftHeight?: number;
  bumperRightHeight?: number;
  bumperBackHeight?: number;
  bumperFrontHeight?: number;
  bumperInner?: boolean;
  bumperOuter?: boolean;
  /** Optional edge indices (0..sides-1) on green_pad left open without a bumper (e.g. ramp entry) */
  openEdges?: number[];
  thickness?: number;
  /** Whether to generate a solid underside bottom face across the bottom of the skirt (default: true) */
  bottomCap?: boolean;
  /** For `walkway_connector`: automatically generate ground-seated support pillars under overhanging corners (default: true) */
  walkwaySupports?: boolean;
  /** For `walkway_connector`: automatically generate waist-high pedestrian railings on exposed unconnected sides (default: true) */
  walkwayRailings?: boolean;
  /** Optional parent object ID this piece moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this piece (and anchored children) */
  motion?: MotionPath;
  /** Whether players can walk/stand on this piece (default: true; set false to prevent walking on it) */
  walkable?: boolean;
  /** Optional custom CSS hex color override for this piece's surface (preserves fairway checkerboard) */
  color?: string;
  /** Optional local-space pivot offset [px, py, pz] in meters (handle & rotation pivot) */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface SplineControlPoint {
  position: Vec3Tuple;
  width: number;
  bankDeg?: number;
  /** For pipe/half-pipe splines: angular cross-section span in degrees (30..360; 180 = half-pipe, 360 = full pipe). */
  fillAngleDeg?: number;
  leftBumper?: boolean;
  rightBumper?: boolean;
  surface?: SurfaceMaterialId;
}

export type SplineProfileKind =
  | 'flat'
  | 'half_pipe'
  | 'tube'
  | 'cliff_ledge'
  | 'walkway'
  | 'river';

export type SplineMouthKind = 'shaped' | 'ledge' | 'open' | 'closed';

export type WalkwayGroundBorderKind = 'none' | 'bumper' | 'rock_wall';
export type PolygonBorderStyle = 'bumper' | 'rock_wall';
export type PondBankStyle = 'terrain' | 'rock_wall' | 'none';

export interface SplineTrack {
  id: string;
  /** Cross-section geometry profile auto-generated along the 3D spline points (default: 'flat') */
  profile?: SplineProfileKind;
  closed?: boolean;
  tension?: number;
  samplesPerSegment?: number;
  bumperHeight?: number;
  bumperWidth?: number;
  bumperMaterial?: SurfaceMaterialId;
  surface?: SurfaceMaterialId;
  thickness?: number;
  /** Whether to generate a solid underside bottom face across the bottom of the skirt (default: true) */
  bottomCap?: boolean;
  /** Start mouth behavior: 'shaped' (flared guiding mouth flush-joined to edge), 'ledge' (extends connected surface flush to pipe), 'open' (raw open end, no connection), 'closed' (solid end cap, no connection). */
  startMouth?: SplineMouthKind;
  /** End mouth behavior (same options as `startMouth`). */
  endMouth?: SplineMouthKind;
  startCapBumper?: boolean;
  endCapBumper?: boolean;
  /** For pipe splines (`half_pipe` / `tube`), cuts a cup-like circular floor hole into the green at `points[0]` with a smooth curved elbow into the pipe */
  entryHole?: boolean;
  /** Optional floor entry hole radius in meters (default: 0.075 m) */
  entryHoleRadius?: number;
  /** For `profile: 'walkway'`: vertical support posts down to ground/water (default: true) */
  walkwaySupports?: boolean;
  /** For `profile: 'walkway'`: waist-high pedestrian side railings on elevated spans (default: true) */
  walkwayRailings?: boolean;
  /** For `profile: 'walkway'`: automatic stair treads & risers on steep grades (default: true) */
  walkwayStairs?: boolean;
  /** For `profile: 'walkway'`: decorative edge style on ground-level path spans (default: 'rock_wall') */
  walkwayGroundBorder?: WalkwayGroundBorderKind;
  /** For `profile: 'river'`: depth in meters the river channel cuts below its water surface (default: 0.45) */
  recessionDepth?: number;
  /** For `profile: 'river'`: flow velocity multiplier (default: 1.0; flat rivers remain still canals) */
  flowSpeed?: number;
  /** For `profile: 'river'`: edge bank style along river sides ('terrain' | 'rock_wall' | 'none') */
  bankStyle?: PondBankStyle;
  points: SplineControlPoint[];
  /** Optional parent object ID this spline moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this spline */
  motion?: MotionPath;
  /** Whether players can walk/stand on this spline (default: true; set false to prevent walking on it) */
  walkable?: boolean;
  /** Optional custom CSS hex color override for this spline's surface (preserves fairway checkerboard) */
  color?: string;
  /** Optional custom world-space pivot/handle point [x, y, z] for rotations & motion paths */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

/**
 * Returns true when a spline profile uses the unified cylindrical pipe builder
 * (`half_pipe` and `tube`, distinguished only by default `fillAngleDeg`).
 */
export function isPipeSplineProfile(profile?: SplineProfileKind): boolean {
  return profile === 'half_pipe' || profile === 'tube';
}

/**
 * Resolves the effective filled cross-section angle (30..360 deg) for a pipe
 * spline control point (default: 360 for `tube`, 180 for `half_pipe`).
 */
export function resolveSplinePointFillAngleDeg(
  track: Pick<SplineTrack, 'profile'>,
  point: Pick<SplineControlPoint, 'fillAngleDeg'>
): number {
  if (
    typeof point.fillAngleDeg === 'number' &&
    Number.isFinite(point.fillAngleDeg)
  ) {
    return Math.max(30, Math.min(360, point.fillAngleDeg));
  }
  return track.profile === 'tube' ? 360 : 180;
}

/**
 * Resolves the effective mouth behavior (`'shaped' | 'ledge' | 'open' | 'closed'`)
 * at the start or end of a spline track, remaining backwards compatible with
 * legacy `startCapBumper` / `endCapBumper` / `entryHole` fields.
 */
export function resolveSplineMouth(
  track: Pick<
    SplineTrack,
    | 'profile'
    | 'startMouth'
    | 'endMouth'
    | 'startCapBumper'
    | 'endCapBumper'
    | 'entryHole'
  >,
  end: 'start' | 'end'
): SplineMouthKind {
  const explicit = end === 'start' ? track.startMouth : track.endMouth;
  if (
    explicit === 'shaped' ||
    explicit === 'ledge' ||
    explicit === 'open' ||
    explicit === 'closed'
  ) {
    return explicit;
  }
  const capped =
    end === 'start'
      ? Boolean(track.startCapBumper)
      : Boolean(track.endCapBumper);
  if (capped) return 'closed';
  if (end === 'start' && isPipeSplineProfile(track.profile) && track.entryHole) {
    return 'open';
  }
  return 'shaped';
}

export interface PolygonVertex {
  x: number;
  z: number;
  y?: number;
  /** When true, smoothly rounds vertical slope transitions at this vertex instead of a crisp faceted edge */
  smooth?: boolean;
  bumperToNext?: boolean;
  /** Optional per-edge bumper wall height to the next vertex in meters (0 = no wall; overrides `bumperToNext`) */
  wallHeightToNext?: number;
  /** Optional per-edge border style ('bumper' | 'rock_wall'); overrides polygon `borderStyle` */
  borderStyleToNext?: PolygonBorderStyle;
  /** Optional per-edge underside skirt depth to the next vertex in meters (0 = no skirt; overrides polygon `thickness`) */
  skirtHeightToNext?: number;
  /** Optional quadratic curve control point [cx, cz] (polygon-local XZ) bending the edge to the next vertex */
  curveControl?: [number, number];
}

export interface PolygonInteriorPoint {
  /** Polygon-local X offset from `poly.position[0]` */
  x: number;
  /** Polygon-local Z offset from `poly.position[2]` */
  z: number;
  /** Vertical elevation offset relative to the polygon's tilted base plane (meters) */
  y?: number;
  /** When true, smoothly rounds the peak/valley & surrounding slopes instead of a crisp faceted pyramid */
  smooth?: boolean;
}

export interface PolygonPointRef {
  kind: 'vertex' | 'interior';
  index: number;
}

export interface PolygonConstraintLine {
  a: PolygonPointRef;
  b: PolygonPointRef;
}

/**
 * Resolves the effective bumper wall height (meters) for edge `v -> next`.
 * Returns `0` when the edge has no wall.
 */
export function resolvePolygonEdgeWallHeight(
  poly: Pick<PolygonSurface, 'bumperHeight'>,
  v: Pick<PolygonVertex, 'bumperToNext' | 'wallHeightToNext'>
): number {
  if (typeof v.wallHeightToNext === 'number' && Number.isFinite(v.wallHeightToNext)) {
    return Math.max(0, v.wallHeightToNext);
  }
  return v.bumperToNext ? Math.max(0, poly.bumperHeight ?? 0.12) : 0;
}

/**
 * Resolves the effective border style (`'bumper'` or `'rock_wall'`) for edge `v -> next`.
 */
export function resolvePolygonEdgeBorderStyle(
  poly: Pick<PolygonSurface, 'borderStyle'>,
  v: Pick<PolygonVertex, 'borderStyleToNext'>
): PolygonBorderStyle {
  if (v.borderStyleToNext === 'rock_wall' || v.borderStyleToNext === 'bumper') {
    return v.borderStyleToNext;
  }
  return poly.borderStyle === 'rock_wall' ? 'rock_wall' : 'bumper';
}

/**
 * Resolves the effective underside skirt height/depth (meters) for edge `v -> next`.
 * Returns `0` when the edge has no skirt (e.g. explicit `0`, flush overlay `thickness: 0`,
 * or an open doorway edge on a walled polygon).
 */
export function resolvePolygonEdgeSkirtHeight(
  poly: Pick<PolygonSurface, 'thickness' | 'bumperHeight' | 'vertices'>,
  v: Pick<PolygonVertex, 'bumperToNext' | 'wallHeightToNext' | 'skirtHeightToNext'>
): number {
  if (
    typeof v.skirtHeightToNext === 'number' &&
    Number.isFinite(v.skirtHeightToNext)
  ) {
    return Math.max(0, v.skirtHeightToNext);
  }
  const baseThickness = Math.max(0, poly.thickness ?? 0.4);
  if (baseThickness <= 0.001) return 0;
  const hasAnyWall = poly.vertices.some(
    (vert) => resolvePolygonEdgeWallHeight(poly, vert) > 0.001
  );
  if (hasAnyWall && resolvePolygonEdgeWallHeight(poly, v) <= 0.001) {
    return 0;
  }
  return baseThickness;
}

export interface ElevationNode {
  /** Optional stable ID for Course Designer anchoring */
  id?: string;
  x: number;
  z: number;
  /** Optional reference surface elevation Y (used by Course Designer gizmos & anchoring) */
  baseY?: number;
  radius: number;
  deltaY: number;
  falloff?: 'smoothstep' | 'cone' | 'flat_top';
  /** Whether this node sculpts playable course greens/tracks (default: true) */
  affectGreen?: boolean;
  /** Whether this node sculpts the rough island lawn (undefined = legacy lower-only for bowls; true = sculpt up & down; false = never touch island) */
  affectIsland?: boolean;
  /** Optional parent object ID this sculpt node moves/rotates with in the Course Designer */
  anchorId?: string;
}

export interface PolygonSurface {
  id: string;
  position: Vec3Tuple;
  surface: SurfaceMaterialId;
  thickness?: number;
  /** Whether to generate a solid underside bottom face across the bottom of the skirt (default: true) */
  bottomCap?: boolean;
  bumperHeight?: number;
  bumperWidth?: number;
  bumperMaterial?: SurfaceMaterialId;
  /** Border wall style for walled edges ('bumper' wood rails or 'rock_wall' boulders scaled by wall height) */
  borderStyle?: PolygonBorderStyle;
  /** For ponds (`surface: 'water'` / `'lava'`) or frozen ponds (`surface: 'ice'`): depth in meters cut into terrain below surface */
  recessionDepth?: number;
  /** For ponds / frozen ponds / lava ponds: surrounding bank/containment style ('terrain' | 'rock_wall' | 'none') */
  bankStyle?: PondBankStyle;
  subdivisionSpacing?: number;
  /** Optional whole-polygon plane tilt along local X axis (degrees, raises +X side when positive) */
  tiltXDeg?: number;
  /** Optional whole-polygon plane tilt along local Z axis (degrees, raises +Z side when positive) */
  tiltZDeg?: number;
  vertices: PolygonVertex[];
  /** Optional interior control points inside the polygon for creating custom sloped ramps, ridges, peaks & smooth domes */
  interiorPoints?: PolygonInteriorPoint[];
  /** Optional explicit constrained triangulation edges forcing a ridge/valley crease between two perimeter vertices or interior points */
  constraintLines?: PolygonConstraintLine[];
  elevationNodes?: ElevationNode[];
  /** Optional flat water trap, lava pool, or frozen ice sheet filling depressed basins of this polygon below `fillElevation` */
  fillMaterial?: 'water' | 'ice' | 'lava';
  /** World-space elevation Y of the flat water/ice fill sheet for this polygon */
  fillElevation?: number;
  /** Optional parent object ID this polygon moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this polygon */
  motion?: MotionPath;
  /** Whether players can walk/stand on this polygon (default: true; set false to prevent walking on it) */
  walkable?: boolean;
  /** Optional custom CSS hex color override for this shape's surface (preserves fairway checkerboard) */
  color?: string;
  /** Optional local-space pivot offset [px, py, pz] from `position` (handle & rotation pivot) */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export type ObstacleKind =
  | 'bumper_block'
  | 'bumper_cylinder'
  | 'bumper_pin'
  | 'wedge_ramp'
  | 'bank_ramp'
  | 'bounce_rock'
  | 'dome_bump'
  | 'boost_pad'
  | 'rotating_windmill'
  | 'sliding_gate'
  | 'pendulum_blocker'
  | 'rotating_sweeper';

export interface ObstacleInstance {
  id: string;
  kind: ObstacleKind;
  position: Vec3Tuple;
  yawDeg: number;
  pitchDeg?: number;
  rollDeg?: number;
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
  /** Two-point span anchor A (used by sliding_gate & span obstacles) */
  pointA?: Vec3Tuple;
  /** Two-point span anchor B (used by sliding_gate & span obstacles) */
  pointB?: Vec3Tuple;
  /** Fraction of span filled by sliding gate blade (0.15..0.85, default 0.42) */
  gateRatio?: number;
  /** Optional parent object ID this obstacle moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this obstacle */
  motion?: MotionPath;
  /** Whether players can walk/stand on this obstacle (moving pieces of built-in obstacles default to false) */
  walkable?: boolean;
  /** Optional custom CSS hex color override for this obstacle's surface */
  color?: string;
  /** Optional local-space pivot offset [px, py, pz] in meters (handle & rotation pivot) */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface ResolvedSlidingGateSpec {
  center: Vec3Tuple;
  yawDeg: number;
  span: number;
  bladeWidth: number;
  bladeHeight: number;
  bladeDepth: number;
  amplitude: number;
  postOffset: number;
}

/**
 * Resolves exact center, orientation, blade width, travel amplitude, and anchor post
 * spacing for a `sliding_gate` obstacle — supporting both two-point `(pointA, pointB, gateRatio)`
 * authoring and legacy `(position, yawDeg, size, amplitude)` definitions.
 */
export function resolveSlidingGateSpec(
  obs: ObstacleInstance
): ResolvedSlidingGateSpec {
  const defaultH = obs.size?.[1] ?? 0.18;
  const defaultD = obs.size?.[2] ?? 0.16;

  if (obs.pointA && obs.pointB) {
    const dx = obs.pointB[0] - obs.pointA[0];
    const dz = obs.pointB[2] - obs.pointA[2];
    const span = Math.max(0.4, detHypot(dx, dz));
    const center: Vec3Tuple = [
      (obs.pointA[0] + obs.pointB[0]) * 0.5,
      (obs.pointA[1] + obs.pointB[1]) * 0.5,
      (obs.pointA[2] + obs.pointB[2]) * 0.5,
    ];
    const yawDeg = (detAtan2(-dz, dx) * 180) / Math.PI;
    const ratio = Math.max(0.15, Math.min(0.85, obs.gateRatio ?? 0.42));
    // Leave tiny 5cm clearance from each anchor post so the blade never z-fights posts
    const usableSpan = Math.max(0.24, span - 0.1);
    const bladeWidth = Math.max(0.12, usableSpan * ratio);
    const amplitude = Math.max(0.02, (usableSpan - bladeWidth) * 0.5);
    return {
      center,
      yawDeg,
      span,
      bladeWidth,
      bladeHeight: defaultH,
      bladeDepth: defaultD,
      amplitude,
      postOffset: span * 0.5,
    };
  }

  const sx = obs.size?.[0] ?? 0.72;
  const amplitude = obs.amplitude ?? 0.52;
  const span = amplitude * 2 + sx + 0.16;
  return {
    center: [...obs.position],
    yawDeg: obs.yawDeg ?? 0,
    span,
    bladeWidth: sx,
    bladeHeight: defaultH,
    bladeDepth: defaultD,
    amplitude,
    postOffset: amplitude + sx * 0.5 + 0.08,
  };
}

export type PropKind =
  | 'pine_tree'
  | 'snow_pine'
  | 'palm_tree'
  | 'boulder'
  | 'mesa_pillar'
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
  pitchDeg?: number;
  rollDeg?: number;
  scale?: number | Vec3Tuple;
  color?: string;
  label?: string;
  gltfUrl?: string;
  /** Optional parent object ID this prop moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this prop */
  motion?: MotionPath;
  /** Whether players can walk/stand on this prop's collider (default: true; set false to prevent walking on it) */
  walkable?: boolean;
  /** Optional local-space pivot offset [px, py, pz] in meters (handle & rotation pivot) */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface BumperPath {
  id: string;
  kind: 'line' | 'spline';
  material?: SurfaceMaterialId;
  width?: number;
  height?: number;
  closed?: boolean;
  samplesPerSegment?: number;
  points: Vec3Tuple[];
  /** Optional parent object ID this bumper moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this bumper */
  motion?: MotionPath;
  /** Whether players can walk/stand on this bumper (default: false on top/sides; set false to also disable base support) */
  walkable?: boolean;
  /** Optional custom CSS hex color override for this bumper wall */
  color?: string;
  /** Optional custom world-space pivot/handle point [x, y, z] for rotations & motion paths */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface WallOpening {
  id: string;
  /** Start point of the removed perimeter bumper wall span */
  pointA: Vec3Tuple;
  /** End point of the removed perimeter bumper wall span */
  pointB: Vec3Tuple;
  /** Optional piece, spline, or polygon owner ID to target */
  ownerId?: string;
  /** Optional parent object ID this wall opening moves/rotates with in the Course Designer */
  anchorId?: string;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface HoleViewpoint {
  /** World-space camera position [x, y, z] */
  position: Vec3Tuple;
  /** Horizontal viewing angle in degrees (0° = -Z, +90° = -X, -90° = +X, 180° = +Z) */
  yawDeg: number;
  /** Vertical pitch angle in degrees (negative = looking downward, e.g. -35°) */
  pitchDeg: number;
}

export type SolidShapeKind =
  | 'box'
  | 'cylinder'
  | 'sphere'
  | 'cone'
  | 'wedge'
  | 'pyramid'
  | 'arch'
  | 'torus';

export type SolidMaterialPreset =
  | 'custom'
  | 'wood_bumper'
  | 'stone'
  | 'elastic_bumper'
  | 'fairway'
  | 'ice'
  | 'sand'
  | 'boost';

export interface SolidPrimitive {
  id: string;
  shape: SolidShapeKind;
  position: Vec3Tuple;
  yawDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  /** Non-uniform dimensions/scale [sx, sy, sz] in meters */
  scale: Vec3Tuple;
  /** Optional radial/curve point count (3..64) for smooth solids (`cylinder`, `cone`, `sphere`, `arch`, `torus`) */
  segments?: number;
  /** Optional outer radius in meters for `arch` (semicircular arch radius) and `torus` (outer ring radius) */
  radius?: number;
  /** Optional uniform wall/tube thickness in meters for `arch` (pillar & crown) and `torus` (tube diameter) */
  thickness?: number;
  /** Optional straight pillar height in meters below the semicircular curve of an `arch` (0 = pure half-circle) */
  archHeight?: number;
  /** Arbitrary CSS hex color (e.g. '#d97706') */
  color: string;
  /** Optional course-material physics/color preset */
  materialPreset?: SolidMaterialPreset;
  /** Normal bounce restitution (0.0..1.6); overrides preset */
  restitution?: number;
  /** Rolling friction coefficient (0.01..2.0); overrides preset */
  friction?: number;
  /** Whether a ball can safely come to rest on top of this solid (true for custom platforms/bridges) */
  playable?: boolean;
  /** Whether players can walk/stand on this solid (default: true; set false to prevent walking on it) */
  walkable?: boolean;
  /** Optional parent object ID this solid moves/rotates with in the Course Designer */
  anchorId?: string;
  /** Optional keyframe motion path animating this solid */
  motion?: MotionPath;
  /** Optional local-space pivot offset [px, py, pz] in meters (handle & rotation pivot) */
  pivot?: Vec3Tuple;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export interface DesignerGroup {
  id: string;
  name: string;
  /** World-space pivot position [x, y, z] */
  position: Vec3Tuple;
  /** Cumulative group yaw rotation metadata in degrees */
  yawDeg: number;
  /** Optional cumulative pitch rotation metadata in degrees */
  pitchDeg?: number;
  /** Optional cumulative roll rotation metadata in degrees */
  rollDeg?: number;
  /** Cumulative scale metadata [sx, sy, sz] (defaults to [1, 1, 1]) */
  scale?: Vec3Tuple;
  /** Direct member IDs (any entity IDs or nested child DesignerGroup IDs) */
  memberIds: string[];
  /** Optional parent object ID this group moves/rotates with */
  anchorId?: string;
  /** Optional keyframe motion path animating the entire group (including nested groups & anchored children) */
  motion?: MotionPath;
  /** When true, ignored by normal selection in the Course Designer unless holding Ctrl */
  locked?: boolean;
}

export const DEFAULT_HOLE_GRAVITY = 9.81;
export const MIN_HOLE_GRAVITY = 0.5;
export const MAX_HOLE_GRAVITY = 40.0;

export function resolveHoleGravity(
  hole: Pick<HoleDefinition, 'gravity'> | null | undefined
): number {
  const g = hole?.gravity;
  if (typeof g === 'number' && Number.isFinite(g)) {
    return Math.max(MIN_HOLE_GRAVITY, Math.min(MAX_HOLE_GRAVITY, g));
  }
  return DEFAULT_HOLE_GRAVITY;
}

export interface HoleDefinition {
  id: string;
  name: string;
  par: number;
  maxStrokes?: number;
  /** Optional per-hole gravity acceleration in m/s² (default: 9.81; e.g. 1.62 Moon, 3.72 Mars, 18 Heavy) */
  gravity?: number;
  tee: TeeDefinition;
  cups: CupDefinition[];
  oobMinY: number;
  /** Optional ideal viewing camera position & angle for previews and switching holes in the Designer */
  featuredView?: HoleViewpoint;
  pieces: ModularPieceInstance[];
  splines: SplineTrack[];
  polygons: PolygonSurface[];
  bumpers?: BumperPath[];
  /** Two-point openings where perimeter bumper walls are removed on course pieces */
  wallOpenings?: WallOpening[];
  /** Hole-wide elevation sculpt nodes that smoothly deform existing pieces, splines, and polygons */
  elevationNodes?: ElevationNode[];
  obstacles: ObstacleInstance[];
  props: PropInstance[];
  /** Composable colored 3D solid primitives with custom physical properties */
  solids?: SolidPrimitive[];
  /** Hierarchical designer object groups (may contain nested child groups) */
  groups?: DesignerGroup[];
}

export interface CourseDefinition {
  schemaVersion: typeof COURSE_SCHEMA_VERSION;
  id: string;
  name: string;
  author: string;
  description?: string;
  theme: CourseThemeId;
  environment: EnvironmentConfig;
  /** 0-based index of the course's featured showcase hole (defaults to 0) */
  featuredHoleIndex?: number;
  holes: HoleDefinition[];
  updatedAt: number;
}

/**
 * Resolves the course's featured hole index (0-based), defaulting cleanly to 0.
 */
export function resolveFeaturedHoleIndex(
  course: Pick<CourseDefinition, 'holes' | 'featuredHoleIndex'>
): number {
  const count = course.holes.length;
  if (count <= 0) return 0;
  const idx = course.featuredHoleIndex;
  if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx < count) {
    return idx;
  }
  return 0;
}

/**
 * Computes a unit forward direction vector from a `HoleViewpoint` (yawDeg, pitchDeg),
 * matching Three.js `Euler(pitchRad, yawRad, 0, 'YXZ')` applied to `(0, 0, -1)`.
 */
export function viewpointForwardDir(
  yawDeg: number,
  pitchDeg: number
): Vec3Tuple {
  const yawRad = (yawDeg * Math.PI) / 180;
  const pitchRad = (pitchDeg * Math.PI) / 180;
  const cosP = detCos(pitchRad);
  return [-detSin(yawRad) * cosP, detSin(pitchRad), -detCos(yawRad) * cosP];
}

/**
 * Converts a camera position and world look-at target into a `HoleViewpoint`.
 */
export function viewpointFromPositionAndTarget(
  position: Vec3Tuple,
  target: Vec3Tuple
): HoleViewpoint {
  const dx = target[0] - position[0];
  const dy = target[1] - position[1];
  const dz = target[2] - position[2];
  const len = detHypot(dx, dy, dz) || 1;
  const fx = dx / len;
  const fy = Math.max(-0.999, Math.min(0.999, dy / len));
  const fz = dz / len;
  const yawDeg = Number(((detAtan2(-fx, -fz) * 180) / Math.PI).toFixed(1));
  const pitchDeg = Number(((detAsin(fy) * 180) / Math.PI).toFixed(1));
  return {
    position: [
      Number(position[0].toFixed(2)),
      Number(position[1].toFixed(2)),
      Number(position[2].toFixed(2)),
    ],
    yawDeg,
    pitchDeg,
  };
}

/**
 * Resolves the optimal viewing position & angle for a hole: uses `hole.featuredView`
 * when defined, otherwise computes an elevated 3/4 framing from the compiled bounds.
 */
export function resolveHoleViewpoint(
  hole: Pick<HoleDefinition, 'featuredView' | 'tee' | 'cups'>,
  bounds?: { min: Vec3Tuple; max: Vec3Tuple }
): HoleViewpoint {
  if (
    hole.featuredView &&
    isFiniteVec3(hole.featuredView.position) &&
    Number.isFinite(hole.featuredView.yawDeg) &&
    Number.isFinite(hole.featuredView.pitchDeg)
  ) {
    return {
      position: [
        hole.featuredView.position[0],
        hole.featuredView.position[1],
        hole.featuredView.position[2],
      ],
      yawDeg: hole.featuredView.yawDeg,
      pitchDeg: hole.featuredView.pitchDeg,
    };
  }

  let cx = hole.tee.position[0];
  let cy = hole.tee.position[1] + 0.25;
  let cz = hole.tee.position[2];
  let span = 10;

  if (bounds) {
    cx = (bounds.min[0] + bounds.max[0]) * 0.5;
    cz = (bounds.min[2] + bounds.max[2]) * 0.5;
    cy = Math.max(bounds.min[1], 0) + 0.25;
    span = Math.max(
      6,
      detHypot(bounds.max[0] - bounds.min[0], bounds.max[2] - bounds.min[2])
    );
  } else if (hole.cups.length > 0) {
    const cup = hole.cups[0];
    cx = (hole.tee.position[0] + cup.position[0]) * 0.5;
    cz = (hole.tee.position[2] + cup.position[2]) * 0.5;
    span = Math.max(
      6,
      detHypot(
        cup.position[0] - hole.tee.position[0],
        cup.position[2] - hole.tee.position[2]
      ) * 1.6
    );
  }

  const dist = Math.min(22, span * 0.92 + 3.2);
  const orbitYawRad = 0.42;
  const orbitPitchRad = 0.62;
  const horiz = detCos(orbitPitchRad) * dist;
  const vert = detSin(orbitPitchRad) * dist;
  const pos: Vec3Tuple = [
    Number((cx + detSin(orbitYawRad) * horiz).toFixed(2)),
    Number(Math.max(1.2, cy + vert).toFixed(2)),
    Number((cz + detCos(orbitYawRad) * horiz).toFixed(2)),
  ];
  return viewpointFromPositionAndTarget(pos, [cx, cy, cz]);
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

const VALID_SURFACES = new Set<string>([
  'fairway',
  'rough',
  'dirt',
  'sand',
  'ice',
  'wood_bumper',
  'elastic_bumper',
  'stone',
  'boost',
  'oob',
  'water',
  'lava',
]);

const VALID_SOLID_SHAPES = new Set<string>([
  'box',
  'cylinder',
  'sphere',
  'cone',
  'wedge',
  'pyramid',
  'arch',
  'torus',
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
    if (
      c.featuredHoleIndex !== undefined &&
      (!Number.isInteger(c.featuredHoleIndex) ||
        c.featuredHoleIndex < 0 ||
        c.featuredHoleIndex >= c.holes.length)
    ) {
      errors.push(
        `featuredHoleIndex (${String(c.featuredHoleIndex)}) must be an integer between 0 and ${c.holes.length - 1}`
      );
    }
    c.holes.forEach((hole, index) => {
      const prefix = `Hole[${index}] (${hole?.id ?? 'unknown'})`;
      if (!hole || typeof hole !== 'object') {
        errors.push(`${prefix} must be an object`);
        return;
      }
      if (hole.featuredView !== undefined) {
        const fv = hole.featuredView;
        if (
          !fv ||
          typeof fv !== 'object' ||
          !isFiniteVec3(fv.position) ||
          typeof fv.yawDeg !== 'number' ||
          !Number.isFinite(fv.yawDeg) ||
          typeof fv.pitchDeg !== 'number' ||
          !Number.isFinite(fv.pitchDeg)
        ) {
          errors.push(`${prefix} featuredView must specify finite position, yawDeg, and pitchDeg`);
        }
      }
      if (typeof hole.par !== 'number' || hole.par < 1 || hole.par > 10) {
        errors.push(`${prefix} par must be between 1 and 10`);
      }
      if (
        hole.gravity !== undefined &&
        (typeof hole.gravity !== 'number' ||
          !Number.isFinite(hole.gravity) ||
          hole.gravity < MIN_HOLE_GRAVITY ||
          hole.gravity > MAX_HOLE_GRAVITY)
      ) {
        errors.push(
          `${prefix} gravity must be between ${MIN_HOLE_GRAVITY} and ${MAX_HOLE_GRAVITY}`
        );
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
      const solidCount = Array.isArray(hole.solids) ? hole.solids.length : 0;
      if (pieceCount + splineCount + polyCount + solidCount === 0) {
        warnings.push(`${prefix} has no playable surface geometry`);
      }
      if (Array.isArray(hole.pieces)) {
        hole.pieces.forEach((piece, pIdx) => {
          if (
            piece.entryAngleDeg !== undefined &&
            (typeof piece.entryAngleDeg !== 'number' ||
              !Number.isFinite(piece.entryAngleDeg) ||
              piece.entryAngleDeg < -360 ||
              piece.entryAngleDeg > 720)
          ) {
            errors.push(
              `${prefix} piece[${pIdx}].entryAngleDeg must be between -360 and 720`
            );
          }
          if (
            piece.exitAngleDeg !== undefined &&
            (typeof piece.exitAngleDeg !== 'number' ||
              !Number.isFinite(piece.exitAngleDeg) ||
              piece.exitAngleDeg < -360 ||
              piece.exitAngleDeg > 720)
          ) {
            errors.push(
              `${prefix} piece[${pIdx}].exitAngleDeg must be between -360 and 720`
            );
          }
          if (
            piece.skew !== undefined &&
            (typeof piece.skew !== 'number' ||
              !Number.isFinite(piece.skew) ||
              piece.skew < -24 ||
              piece.skew > 24)
          ) {
            errors.push(
              `${prefix} piece[${pIdx}].skew must be between -24 and 24`
            );
          }
        });
      }
      if (Array.isArray(hole.splines)) {
        const validMouths = new Set<string>(['shaped', 'ledge', 'open', 'closed']);
        hole.splines.forEach((sp, spIdx) => {
          if (!Array.isArray(sp.points) || sp.points.length < 2) {
            errors.push(`${prefix} spline[${spIdx}] needs at least 2 points`);
          } else {
            sp.points.forEach((pt, ptIdx) => {
              if (
                pt.fillAngleDeg !== undefined &&
                (typeof pt.fillAngleDeg !== 'number' ||
                  !Number.isFinite(pt.fillAngleDeg) ||
                  pt.fillAngleDeg < 30 ||
                  pt.fillAngleDeg > 360)
              ) {
                errors.push(
                  `${prefix} spline[${spIdx}].points[${ptIdx}].fillAngleDeg must be between 30 and 360`
                );
              }
            });
          }
          if (sp.startMouth !== undefined && !validMouths.has(sp.startMouth)) {
            errors.push(
              `${prefix} spline[${spIdx}].startMouth has invalid value "${String(sp.startMouth)}"`
            );
          }
          if (sp.endMouth !== undefined && !validMouths.has(sp.endMouth)) {
            errors.push(
              `${prefix} spline[${spIdx}].endMouth has invalid value "${String(sp.endMouth)}"`
            );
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
      if (Array.isArray(hole.solids)) {
        hole.solids.forEach((solid, sIdx) => {
          if (!solid || typeof solid !== 'object') {
            errors.push(`${prefix} solid[${sIdx}] must be an object`);
            return;
          }
          if (!VALID_SOLID_SHAPES.has(solid.shape)) {
            errors.push(
              `${prefix} solid[${sIdx}] has invalid shape "${String(solid.shape)}"`
            );
          }
          if (!isFiniteVec3(solid.position)) {
            errors.push(`${prefix} solid[${sIdx}] missing valid position`);
          }
          if (
            !isFiniteVec3(solid.scale) ||
            solid.scale[0] <= 0 ||
            solid.scale[1] <= 0 ||
            solid.scale[2] <= 0
          ) {
            errors.push(
              `${prefix} solid[${sIdx}] scale must be positive finite numbers`
            );
          }
          if (
            solid.restitution !== undefined &&
            (typeof solid.restitution !== 'number' ||
              !Number.isFinite(solid.restitution) ||
              solid.restitution < 0 ||
              solid.restitution > 1.8)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].restitution must be between 0 and 1.8`
            );
          }
          if (
            solid.friction !== undefined &&
            (typeof solid.friction !== 'number' ||
              !Number.isFinite(solid.friction) ||
              solid.friction < 0 ||
              solid.friction > 3)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].friction must be between 0 and 3`
            );
          }
          if (
            solid.segments !== undefined &&
            (typeof solid.segments !== 'number' ||
              !Number.isFinite(solid.segments) ||
              solid.segments < 3 ||
              solid.segments > 64)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].segments must be between 3 and 64`
            );
          }
          if (
            solid.radius !== undefined &&
            (typeof solid.radius !== 'number' ||
              !Number.isFinite(solid.radius) ||
              solid.radius < 0.05 ||
              solid.radius > 10)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].radius must be between 0.05 and 10`
            );
          }
          if (
            solid.thickness !== undefined &&
            (typeof solid.thickness !== 'number' ||
              !Number.isFinite(solid.thickness) ||
              solid.thickness < 0.02 ||
              solid.thickness > 10)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].thickness must be between 0.02 and 10`
            );
          }
          if (
            solid.archHeight !== undefined &&
            (typeof solid.archHeight !== 'number' ||
              !Number.isFinite(solid.archHeight) ||
              solid.archHeight < 0 ||
              solid.archHeight > 15)
          ) {
            errors.push(
              `${prefix} solid[${sIdx}].archHeight must be between 0 and 15`
            );
          }
        });
      }
      if (Array.isArray(hole.groups)) {
        hole.groups.forEach((grp, gIdx) => {
          if (!grp || typeof grp !== 'object') {
            errors.push(`${prefix} group[${gIdx}] must be an object`);
            return;
          }
          if (!isFiniteVec3(grp.position)) {
            errors.push(`${prefix} group[${gIdx}] missing valid position`);
          }
          if (!Array.isArray(grp.memberIds)) {
            errors.push(`${prefix} group[${gIdx}] memberIds must be an array`);
          }
        });
      }
      if (Array.isArray(hole.bumpers)) {
        hole.bumpers.forEach((b, bIdx) => {
          if (!Array.isArray(b.points) || b.points.length < 2) {
            errors.push(`${prefix} bumper[${bIdx}] needs at least 2 points`);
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
