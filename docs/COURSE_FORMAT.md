# Course Format & Hybrid Course Designer Specification

PuttPutt uses a single, versioned JSON format (`CourseDefinition`) for **the 3D Clubhouse Main Menu**, **built-in official & featured courses**, and **player-authored custom courses**. Everything flows through one deterministic geometry compiler (`src/course/compiler.ts`) so visuals, ball physics, moving platforms, and player walking colliders always match 1:1.

---

## 1. Hybrid Authoring Philosophy

Mini-golf courses combine several complementary building blocks inside a single hole definition:
1. **Modular Snap-Together Track Pieces & Connectors:** Snap straights, curves, generalized ramps/loops (`entryAngleDeg`, `exitAngleDeg`, `skew`), hills, bridges, green pads, and 4-way `walkway_connector` hubs via magnetic alignment sockets.
2. **Arbitrary Splines & Profiles:** Extrude smooth 3D Catmull-Rom paths for putting fairways, unified pipes/half-pipes (with configurable per-point `fillAngleDeg` and shaped/ledge/open/closed mouths), cliff ledges, elevated pedestrian walkways (auto-stairs, railings, supports), and flowing rivers/waterfalls.
3. **Freeform Polygons, Water Basins & Elevation Sculpting:** Sketch arbitrary closed polygons with straight or quadratic-curved edges (`curveControl`), per-edge wall heights & styles (`bumper` or `rock_wall`), cultivated `dirt` paths, recessed ponds/frozen lakes, flush overlays (`sand`, `ice`, `boost`), and hole-wide elevation mounds/bowls.
4. **Composable Solids, Hierarchical Groups & Motion Paths:** Cobble together arbitrary colored 3D primitive solids with custom restitution/friction, group objects hierarchically (including nested groups and anchored children), and animate any object or group along deterministic keyframe `MotionPath`s.

All geometry compiles into unified batched render meshes, static `TriangleBVH` colliders, `WalkableCollider` surfaces, and deterministic time-driven dynamic colliders (`MovingObstaclePhysics`).

---

## 2. Versioned JSON Schema (`src/course/schema.ts`)

```ts
export const COURSE_SCHEMA_VERSION = 1;

export type CourseThemeId =
  | 'coastal'
  | 'alpine'
  | 'sunset_desert'
  | 'midnight_neon'
  | 'custom';

export type WeatherEffectKind = 'none' | 'snow';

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

export interface CourseDefinition {
  schemaVersion: 1;
  id: string;                     // Stable UUID or slug (e.g., 'coastal-breeze')
  name: string;
  author: string;
  description?: string;
  theme: CourseThemeId;
  environment: EnvironmentConfig; // Sky, sun, fog, water, terrain/ground colors, weather
  featuredHoleIndex?: number;     // 0-based showcase hole for thumbnails/previews (default 0)
  holes: HoleDefinition[];        // 1..18 holes (Clubhouse uses 1 practice zone with multiple cups)
  updatedAt: number;              // Epoch ms
}

export interface EnvironmentConfig {
  skyTopColor: string;
  skyHorizonColor: string;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  sunDirection: [number, number, number];
  sunColor: string;
  ambientColor: string;
  waterLevel?: number;            // World water plane Y (meters); below triggers water hazard
  waterColor?: string;
  terrainColor?: string;          // Flared cliff / rock wall tint
  groundColor?: string;           // Optional override for rough/island ground color (e.g. snow, terracotta)
  weather?: WeatherEffectKind;    // Optional ambient weather ('none' | 'snow')
}

export interface HoleViewpoint {
  position: [number, number, number];
  yawDeg: number;                 // 0 = -Z, +90 = -X, -90 = +X, 180 = +Z
  pitchDeg: number;               // Negative looks downward (e.g. -35)
}

export interface HoleDefinition {
  id: string;
  name: string;
  par: number;                    // 1..10
  maxStrokes?: number;            // Defaults to par + 5 (or room setting)
  gravity?: number;               // Optional per-hole gravity in m/s² (0.5..40; default 9.81)
  tee: TeeDefinition;             // Tee mat world position, yaw, optional anchorId
  cups: CupDefinition[];          // Standard hole has 1 cup; Clubhouse practice green has 3+
  oobMinY: number;                // Global fall-off reset plane (meters)
  featuredView?: HoleViewpoint;   // Optional ideal camera framing for previews & course thumbnails
  pieces: ModularPieceInstance[]; // Snap-together modular tracks, pads, & walkway connectors
  splines: SplineTrack[];         // Extruded fairways, pipes, walkways, cliff ledges, & rivers
  polygons: PolygonSurface[];     // Freeform greens, islands, dirt paths, ponds, & flush overlays
  bumpers?: BumperPath[];         // Standalone auto-joining line/spline bumper walls
  wallOpenings?: WallOpening[];   // Two-point perimeter wall cutouts
  elevationNodes?: ElevationNode[]; // Hole-wide mounds & bowls deforming existing geometry in place
  obstacles: ObstacleInstance[];  // Static & deterministic built-in animated obstacles
  props: PropInstance[];          // Low-poly procedural props
  solids?: SolidPrimitive[];      // Composable 3D solid shapes with custom colors & physics
  groups?: DesignerGroup[];       // Hierarchical object groups (supports nesting & motion)
}
```

### 2.1 Common Object Properties

Most placeable entities (`ModularPieceInstance`, `SplineTrack`, `PolygonSurface`, `ObstacleInstance`, `PropInstance`, `BumperPath`, `SolidPrimitive`) share four optional authoring fields:
- `pivot?: [number, number, number]`: Optional custom pivot/handle point (local-space offset in meters after scale before rotation on solids/pieces/obstacles/props, relative to `position` on polygons, or world-space point on splines/bumpers). The pivot serves as the object's 3D Designer handle, rotation center, and `MotionPath` origin; editing it in Designer Properties keeps rendered/collided geometry stationary.
- `anchorId?: string`: Parent object ID this entity moves/rotates/animates with in the Course Designer and at runtime.
- `motion?: MotionPath`: Deterministic keyframe animation path driving the object (and any anchored children or group members).
- `walkable?: boolean`: Controls whether players can stand/walk on the object (`false` tags all compiled triangles `nonWalkable: true` while keeping ball physics untouched). Defaults to `true` for all objects (including non-playable `SolidPrimitive`s), and defaults to `false` only on the animated moving pieces (blades/gates/bobs/sweepers) of built-in obstacles.

### 2.2 Modular Pieces (`ModularPieceInstance`)

Modular pieces expose alignment sockets (`entry`, `exit`) so pieces snap flush with matching width, elevation, banking, and entry/exit pitch:

- **Supported kinds (`ModularPieceKind`):**
  - `straight`, `curve`, `ramp`, `hill`, `green_pad` (`shape`: `'circle' | 'octagon' | 'rect'`, `openEdges`), `bridge`, `tee_pad`, `walkway_connector`
- **Generalized Loops, Jumps & Ramps:**
  - `entryAngleDeg` (`-360..720`): Vertical pitch angle at track entry (`0°` = flat, `+45°` = climbing). Snapping a track to an existing piece's exit automatically inherits its `exitAngleDeg` for smooth continuations.
  - `exitAngleDeg` (`-360..720`): Vertical pitch angle at track exit (`35°` = jump ramp, `90°` = quarter-pipe, `360°` = full vertical loop).
  - `skew` (`-24..24` m): Lateral offset of the track exit relative to the entrance (useful for helical loops and offset jumps).
  - `slopeProfile`: `'smooth' | 'linear' | 'launch_quarter' | 'hill'`
  - `bankDeg`, `startBankDeg`, `endBankDeg`: Cross-slope roll angle (auto-matches adjacent track bank angles when omitted).
- **Walls, Surfaces & Walkways:**
  - Supports `surface: 'wood_bumper'` (low friction, treated as off-course/not a valid safe rest spot if a ball stops there) in addition to `'fairway'`, `'sand'`, `'ice'`, `'boost'`, etc.
  - Per-side wall flags & custom heights: `bumperLeft/Right/Back/Front`, `bumperLeftHeight/RightHeight/BackHeight/FrontHeight`, `bumperInner/Outer`, `bumperMaterial`, `bottomCap`.
  - `walkway_connector`: Square 4-edge walkway junction hub that attaches cleanly to polygons or walkway splines, automatically opens connected sides, miters/extends intersecting walkways, adds ground-seated support pillars (`walkwaySupports`), and places pedestrian railings on exposed sides (`walkwayRailings`).

### 2.3 Arbitrary Curves, Pipes, Walkways & Rivers (`SplineTrack`)

```ts
export type SplineProfileKind =
  | 'flat'
  | 'half_pipe'
  | 'tube'
  | 'cliff_ledge'
  | 'walkway'
  | 'river';

export type SplineMouthKind = 'shaped' | 'ledge' | 'open' | 'closed';
export type WalkwayGroundBorderKind = 'none' | 'bumper' | 'rock_wall';
export type PondBankStyle = 'terrain' | 'rock_wall' | 'none';

export interface SplineControlPoint {
  position: [number, number, number]; // x, y (elevation), z
  width: number;                      // Width or pipe diameter (m)
  bankDeg?: number;                   // Cross-slope roll; on pipes rotates the filled arc center
  fillAngleDeg?: number;              // Pipes only: 30..360 deg (180 = half-pipe, 360 = full pipe)
  leftBumper?: boolean;
  rightBumper?: boolean;
  surface?: SurfaceMaterialId;
}
```

- **Unified Pipe / Half-Pipe Model (`profile: 'half_pipe' | 'tube'`):**
  - Half-pipes and full tubes share one unified arc-swept geometry differentiated only by default `fillAngleDeg` (`180°` vs `360°`), configurable per control point (`30°..360°`) for smooth transitions.
  - `bankDeg` rotates the center angle of the filled arc so banked half-pipes wrap higher on the outer side to catch fast balls.
  - **Mouth Types (`startMouth` / `endMouth`):**
    - `'shaped'` (default): Flared guiding mouth cut/extended flush to the connected parent shape or track edge.
    - `'ledge'`: Extends the connected surface (matching its material/properties) flush into the pipe mouth.
    - `'open'`: Raw cylindrical open end with no auto-connection.
    - `'closed'`: Watertight solid end cap (including top face) with no auto-connection.
  - `entryHole` / `entryHoleRadius`: Cuts a circular floor hole into a green at `points[0]` with a smooth curved elbow dropping into the pipe.
- **Pedestrian Walkways (`profile: 'walkway'`):**
  - Off-course walkways connecting tee/green areas across cliffs and terrain with `walkwaySupports`, `walkwayRailings`, automatic `walkwayStairs` on steep grades, and `walkwayGroundBorder` (`'none' | 'bumper' | 'rock_wall'`). Automatically connect and trim flush against `walkway_connector` pieces and cultivated `dirt` shapes.
- **Rivers & Waterfalls / Lavafalls (`profile: 'river'`):**
  - Carves recessed channels (`recessionDepth`) cleanly into surrounding terrain polygons, renders animated flowing water (`surface: 'water'`), molten lava (`surface: 'lava'`), or frozen ice (`surface: 'ice'`) with configurable `flowSpeed`, waterfalls/lavafalls over steep elevation drops (with capped cliff transition rock walls), and configurable `bankStyle` (`'terrain' | 'rock_wall' | 'none'`).

### 2.4 Freeform Polygons, Cultivated Paths & Ponds (`PolygonSurface`)

```ts
export interface PolygonVertex {
  x: number;
  z: number;
  y?: number;                         // Optional per-vertex elevation override
  smooth?: boolean;                   // When true, smoothly rounds vertical slope transitions at this vertex
  bumperToNext?: boolean;
  wallHeightToNext?: number;          // Per-edge wall height in meters (0 = open edge)
  borderStyleToNext?: 'bumper' | 'rock_wall';
  skirtHeightToNext?: number;         // Per-edge underside skirt depth override
  curveControl?: [number, number];    // Polygon-local XZ quadratic Bezier control point
}

export interface PolygonInteriorPoint {
  x: number;                          // Polygon-local X offset
  z: number;                          // Polygon-local Z offset
  y?: number;                         // Vertical elevation offset relative to tilted base plane
  smooth?: boolean;                   // When true, subdivides along a C¹ cubic Bezier dome/valley patch
}

export interface PolygonConstraintLine {
  a: { kind: 'vertex' | 'interior'; index: number };
  b: { kind: 'vertex' | 'interior'; index: number };
}

export interface ElevationNode {
  id?: string;
  x: number;
  z: number;
  baseY?: number;
  radius: number;
  deltaY: number;
  falloff?: 'smoothstep' | 'cone' | 'flat_top';
  affectGreen?: boolean;              // Default true
  affectIsland?: boolean;             // Optional island terrain sculpt control
  anchorId?: string;
}
```

- **Cultivated Terrain & Rock Borders:** Polygons support `surface: 'dirt'` (and `'wood_bumper'`) and `borderStyle: 'bumper' | 'rock_wall'` (global or per-edge via `borderStyleToNext`), acting as connecting plazas/edges for walkway splines and `walkway_connector` hubs.
- **Ponds, Lava Ponds & Frozen Lakes:** Polygons with `surface: 'water'`, `surface: 'lava'`, or recessed `surface: 'ice'` (`recessionDepth > 0`) use the same terrain-carving and bank pipeline as rivers (`bankStyle: 'terrain' | 'rock_wall' | 'none'`), ensuring clean watertight joins with surrounding ground. Lava ponds periodically spit glowing molten lava droplets and act as immediate hazards (`+1` stroke).
- **Interior Slope Points, Constrained Ridge/Valley Lines & Smooth Slopes:** `interiorPoints?: PolygonInteriorPoint[]` adds interior Steiner vertices triangulated cleanly with the perimeter, and `constraintLines?: PolygonConstraintLine[]` forces specific triangulation edges between any two perimeter vertices or interior points (for exact ridge/valley creases); toggling `smooth: true` on any interior point or edge vertex subdivides the surface along a watertight $C^1$ cubic Bézier patch with smooth normals.
- **Whole-Polygon Tilt & Basin Fill:** `tiltXDeg` / `tiltZDeg` tilt an entire polygon plane; `fillMaterial: 'water' | 'lava' | 'ice'` + `fillElevation` flood depressed bowls inside a polygon.

### 2.5 Composable Solids (`SolidPrimitive`)

Arbitrary low-poly 3D building blocks with custom colors and physical properties:

```ts
export type SolidShapeKind =
  | 'box' | 'cylinder' | 'sphere' | 'cone'
  | 'wedge' | 'pyramid' | 'arch' | 'torus';

export type SolidMaterialPreset =
  | 'custom' | 'wood_bumper' | 'stone' | 'elastic_bumper'
  | 'fairway' | 'ice' | 'sand' | 'boost';

export interface SolidPrimitive {
  id: string;
  shape: SolidShapeKind;
  position: [number, number, number];
  yawDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  scale: [number, number, number];    // Non-uniform dimensions in meters (base rests at y = 0)
  segments?: number;                  // Optional radial/curve point count (3..64) for smooth shapes (cylinder, cone, sphere, arch, torus)
  color: string;                      // Arbitrary CSS hex color
  materialPreset?: SolidMaterialPreset;
  restitution?: number;               // Bounce (0.0..1.8), overrides preset
  friction?: number;                  // Rolling friction (0.0..3.0), overrides preset
  playable?: boolean;                 // Whether balls can safely come to rest on top
  walkable?: boolean;                 // Whether players can stand/walk on top (default true)
  anchorId?: string;
  motion?: MotionPath;
}
```

### 2.6 Hierarchical Groups (`DesignerGroup`) & Motion Paths (`MotionPath`)

- **Groups (`DesignerGroup`):**
  - Stores `id`, `name`, pivot `position`, `yawDeg` / `pitchDeg` / `rollDeg`, `scale`, `memberIds` (may reference any entity ID or nested child `DesignerGroup` ID), optional `anchorId`, and optional `motion`.
  - Moving, rotating, scaling, copying, or animating a group transforms all members and nested/anchored descendants together.
- **Keyframe Motion Paths (`MotionPath` & `MotionKeyframe`):**
  - The object's or group's own base pose always acts as **Node #1 (Start)** (`startDelaySec` sets dwell time at start); `keyframes[]` stores subsequent target nodes (Node #2, #3, ...) with world-space `position`, `rotation` (`[yawDeg, pitchDeg, rollDeg]`), `scale`, `durationSec`, `delaySec`, and `easing` (`'linear' | 'ease' | 'ease-in' | 'ease-out' | 'ease-in-out'`).
  - `alternate: true` plays forward then reverses back to Node #1; `alternate: false` plays Node #1 → last node and wraps seamlessly back to Node #1 (ideal for continuous spinners).
  - `phaseSec` offsets animation timing so copied moving objects can run out of phase.
  - **Physics Integration & Hierarchical Articulation:** Moving assemblies compute exact rigid linear & angular surface velocities (`DynamicSurfaceMotion`) at every 240 Hz physics substep, imparting impact momentum to balls and carrying resting balls and standing players smoothly along with moving platforms. Animated groups may contain already-animated child objects or nested animated groups: the compiler assigns each geometry element exclusively to its nearest enclosing animated owner (zero duplicate triangles) and evaluates parent-before-child matrix chains (`W_child(t) = D_parent(t) * M_local(t)`) with exact compound world linear and angular velocities for articulated rigs (such as jointed tentacles or multi-stage arms).

### 2.7 Obstacles (`ObstacleInstance`), Bumpers & Props

- **Full 3D Rotation:** Both `ObstacleInstance` and `PropInstance` support optional `yawDeg`, `pitchDeg`, and `rollDeg` (Euler YXZ), matching `SolidPrimitive` and `DesignerGroup`. Placing obstacles, solids, or ground-conforming props onto a sloped surface in the Designer automatically aligns `pitchDeg`/`rollDeg` with the surface normal (hold `Alt` to keep upright).
- **Static Obstacles:**
  - `bumper_block`, `bumper_cylinder`, `bumper_pin` (high-restitution elastic rubber pin), `wedge_ramp`, `bank_ramp`, `bounce_rock`, `dome_bump`, `boost_pad`
- **Built-In Deterministic Animated Obstacles** (pure function of `matchTime` so all peers stay bit-exact without streaming transforms; moving pieces default to `walkable: false` so players never walk on them):
  - `rotating_windmill`: Static stone archway pillars + spinning 4-blade sail hub (`speed`, `phaseOffset`).
  - `sliding_gate`: Static flanking wood anchor posts + oscillating gate blade (`pointA`, `pointB`, `gateRatio`, `speed`, `phaseOffset`).
  - `pendulum_blocker`: Static flanking wood support posts (full ball collision) + overhead crossbar + swinging pendulum bob (`size`, `speed`, `amplitude`, `phaseOffset`).
  - `rotating_sweeper`: Static central stone turret hub + low horizontal spinning crossbar (`radius`, `size`, `speed`, `phaseOffset`).
- **Standalone Bumpers (`BumperPath`) & Wall Openings (`WallOpening`):**
  - Auto-joining straight or spline bumper walls (`kind: 'line' | 'spline'`, `width`, `height`, `closed`, `walkable`) and two-point perimeter wall cutouts (`pointA`, `pointB`, `ownerId`).
- **Props (`PropInstance`):**
  - `pine_tree`, `snow_pine`, `palm_tree`, `boulder`, `mesa_pillar`, `wooden_fence`, `lantern`, `clubhouse_pavilion`, `signboard`, `bench`, `flower_cluster`, `island_cliff`, `ball_dispenser` (optional `scale`, `color`, `label`, `gltfUrl`, `walkable`).

---

## 3. Unified Geometry Compiler (`src/course/compiler.ts`)

Given a `HoleDefinition`, `compileHole(hole)` produces a `CompiledHole` with batched static meshes, `TriangleBVH`, `WalkableCollider`, `MovingObstacleManager`, `CompiledWaterVisuals`, `CompiledCup[]`, and tight `bounds`.

### Key Compilation Rules & Invariants
1. **Cup Cutout:** Punches real 16-gon circular cutouts (`R_cup = 0.054 m`, `depth = 0.10 m`) into both visual meshes and collision triangles on any piece, spline, or polygon, inserting rim, liner, floor, and proximity-lifting flagstick.
2. **Cross-Piece Continuous Mitered Curbs & Automatic Wall Removal:** Pieces, splines, and polygons emit canonically oriented `CurbSegment`s stitched into watertight mitered rails. Snapping track pieces together (even with non-matching entry angles) removes colliding interior edge walls automatically.
3. **Flush Surface Overlays (`sand`, `ice`, `boost`, `boost_pad`):** Subdivided and imprinted directly into underlying fairway triangles at `0.000 mm` offset (zero z-fighting, zero raised lip).
4. **Unified Terrain Carving for Rivers & Ponds:** Both `river` splines and recessed pond/frozen-pond polygons share the terrain-carving and bank-wall pipeline so water edges and waterfall cliff caps join cleanly with surrounding terrain.
5. **Zero Coplanar Faces on Obstacles:** Static pillars/posts (`rotating_windmill`, `sliding_gate`, `pendulum_blocker`, `rotating_sweeper`) are compiled once into static geometry while animated parts sit strictly non-overlapping.
6. **Non-Pinching Normals & Live Quality Diagnostics:** Validates playable upward normals (`normal.y > 0.2`) and surfaces per-element **Locate** and **Fix** actions in the Designer if pinched/inverted triangles are detected.
7. **Walkable Surface Filtering:** Any triangle tagged `nonWalkable: true` (including `walkable: false` objects, narrow wall tops, and built-in moving obstacle blades/gates/bobs/sweepers) is excluded from `WalkableCollider` ground support and player platform riding while remaining fully active for ball physics.
8. **Deterministic Compilation & Multi-Tier Caching:** `compileHole()` is pure and deterministic across Node/Jest and browsers, using entity/pre-cup/post-cup caches (`HoleCompileCache`) for fast interactive editing.

---

## 4. Collaborative Hybrid Course Designer UX (`src/designer/`)

The Course Designer runs inside the 3D viewport for both offline solo editing and real-time collaborative Lobby rooms (with spatial voice active):

- **Playtest & Drop-Ball-Anywhere:** Toggle live Playtest at any time or drop a ball on any spot to test slopes, pipes, loops, and moving obstacles immediately with real physics.
- **Modular, Spline, Polygon, Solids & Water Tools:**
  - Snap preview highlights showing exact attachment points while hovering before placing pieces.
  - Drag-to-move snapping for track pieces, `Alt`/`Option+Click` with `-` hover badge to delete spline/polygon points, and `Shift+Click` multi-selection with multi-object highlight.
  - **Solids & Grouping:** Create arbitrary colored/custom-physics solids, group/ungroup selections (including nested groups), enter groups to edit children, and **Copy/Paste** objects or entire holes across courses.
  - **Motion Paths & Pivot Editing:** Edit any object's or group's pivot/handle point in the Properties panel (with **Center** and **Bottom** / **Reset** stay-in-place shortcuts); add keyframe nodes in the properties panel or drag path nodes in 3D, including nesting animated objects inside animated groups for articulated motion. Objects animate live in the Designer when idle (with animated wireframes/handles) and auto-freeze at Keyframe #1 when editing vertices, sub-handles, or group children.
  - **Walkable Toggle:** Configure `Walkable (Player Can Stand)` per object in the inspector.
- **Quality Guardrails & Undo/Redo:** Full undo/redo stack, live quality checklist (tee, cup, pinched triangles with **Locate** & **Auto-Fix**, subtle large-area slope warnings, short walkable moving-hazard warnings with one-click **Fix** to uncheck Walkable, VR standing-reachability warnings for playable areas blocked overhead within 0.3 m, OOB plane, `< 128 KB` Lobby payload guard).

---

## 5. Course Storage, Screenshots & Visual Verification (`src/course/storage.ts`)

1. **Built-in Official & Featured Courses:** Drop `.puttputt.json` files into `courses/official/` or `courses/featured/`. `scripts/generate-builtin-courses.mjs` (`npm run sync-courses`) automatically compiles the catalog (`src/course/builtin/catalog.ts`).
2. **Generating Course Catalog Screenshots (`npm run screenshots`):**
   - Set each course's showcase hole (`featuredHoleIndex`, 0-based) and ideal camera framing (`featuredView: { position, yawDeg, pitchDeg }`) in the Designer's **Hole Settings** panel (or directly in JSON).
   - Run `npm run screenshots` (`scripts/generate-course-screenshots.mjs`) to render each official/featured course's featured hole into `public/course-screenshots/` (640×400 JPEG) and update `public/course-screenshots/manifest.json`. Unchanged courses are automatically skipped using a deterministic SHA-256 hash of the featured hole and environment.
   - Useful flags:
     ```bash
     npm run screenshots                       # Generate/refresh only changed courses
     npm run screenshots -- --force            # Regenerate all built-in course screenshots
     npm run screenshots -- --chrome /path/to/chromium
     npm run verify-screenshots                # Verify manifest & files without launching Chrome (runs in prebuild)
     ```
   - Custom courses edited in the browser capture and cache thumbnails automatically in local storage when saved in the Designer (only regenerating when the featured hole actually changes).
3. **Rendering Any Hole or Custom Angle (`npm run render`):**
   - Use the headless WebGL CLI (`scripts/render-course.mjs`) to inspect geometry seams, lighting, slopes, water carving, and obstacles from any angle:
     ```bash
     # Render a built-in course's featured hole:
     npm run render -- coastal-breeze --out /tmp/coastal.png

     # Render a specific 1-based hole from a JSON file or built-in ID:
     npm run render -- courses/official/alpine-peaks.puttputt.json --hole 4 --out /tmp/alpine-h4.png

     # Render from a custom camera position + look-at target (or --yaw / --pitch):
     npm run render -- path/to/course.puttputt.json --hole 1 --pos -2.8,2.2,-1.2 --target 2.2,0.7,-4.8 --out /tmp/angle.png
     ```
   - Supported flags: `--course <path-or-id>`, `--hole <1..N>`, `--out <file.png>`, `--pos <x,y,z>`, `--target <x,y,z>`, `--yaw <deg>` (`0` = `-Z`, `+90` = `-X`), `--pitch <deg>` (negative looks down), `--width <px>`, `--height <px>`, `--time <sec>` (animation warmup for water/obstacles), `--chrome <path>`.
4. **Local Custom Courses & JSON Import/Export:** Saved in `localStorage` (`puttputt:courses:v1:*`) with export/import as `<slug>.puttputt.json`.
5. **Zero-Upload Multiplayer Sharing via Lobby:** Custom courses sync via `state.ordered.coursePayload` with a content hash (`courseHash`) and `< 128 KB` size guard so peers compile and play instantly without external hosting.

---

## 6. Running AI Course Analysis

PuttPutt includes a deterministic headless AI physics solver (documented in detail in [docs/AI.md](AI.md)) that discovers distinct tee-to-cup routes, simulates **Pro**, **Average**, and **Beginner** golfers, estimates par and difficulty, scores fun/risk-reward/accessibility, and flags broken paths or high-OOB traps.

### CLI Analysis (`npm run analyze`)

```bash
# Analyze a course JSON file or built-in course ID (default preset: standard):
npm run analyze -- courses/official/coastal-breeze.puttputt.json
npm run analyze -- coastal-breeze

# Deep-analyze a single 1-based hole:
npm run analyze -- courses/official/icy-pass.puttputt.json --hole 3 --preset deep

# Analyze all bundled official & featured courses in a compact summary table:
npm run analyze -- --all --compact

# Export the full structured JSON analysis report:
npm run analyze -- path/to/course.puttputt.json --preset standard --json /tmp/report.json
```

Supported flags: `--course / -c <path|id>`, `--all`, `--hole <1..N>`, `--preset fast|standard|deep`, `--seed <int>`, `--workers <int>`, `--json <file.json>`, `--compact`.

### In-Designer AI Analysis

Open the **🧠 Analyze** panel inside the Course Designer to run `Fast`, `Standard`, or `Deep` analysis on the active hole without leaving the viewport:
- View solvability, **Suggested Par** (with one-click undoable **Apply Suggested Par**), Difficulty, Fun, Risk/Reward, and Accessibility scores, plus per-tier expected strokes, median, P90, and OOB%.
- Click any discovered route card to highlight its 3D trajectory ribbon, inspect OOB and landing hotspots, and click **▶ Watch** to see the simulated shots play out live.

---

## 7. Course Design Guidelines & Lessons Learned

Follow these guidelines when authoring official, featured, or custom courses—they combine gameplay craft with practical lessons from VR/desktop playtesting and AI analysis:

### 7.1 Gameplay & Route Design
- **Design multiple routes with real risk vs. reward:** Great mini-golf holes reward creativity and precision. Offer daring lines—bank shots, bounce rocks, jump ramps, narrow ledges, split paths, or timed moving-obstacle windows—that save 1–2 strokes when executed cleanly, paired with a meaningful hazard or OOB cost on a miss.
- **Always provide a safe, accessible route:** Every hole should have a forgiving, reliable route that takes more strokes so beginners and average players can always make steady progress without getting trapped in frustrating OOB loops. Check the AI Analyzer's **Beginner/Average OOB%**, **P90 strokes**, and **Accessibility** score to confirm no hole forces low-margin trick shots just to finish.
- **Set fair par and pace the course:** Use the AI Analyzer's suggested par alongside real playtesting to tune hole pars, and vary hole rhythm across a course (clean technical openers, split risk/reward holes, sweeping curves/elevation changes, and memorable obstacle finales).

### 7.2 Slope Readability & Physics Craft
- **Avoid subtle slopes over large areas:** Large `fairway` or `ice` surfaces with shallow uniform tilts (`~0.8°–4.5°` on fairway, `~0.4°–3.0°` on ice) look flat to players while still causing unexpected roll-off. Keep flat putting areas truly flat (`0°`) and make intentional slopes bold enough to read visually (via sculpted mounds/bowls, clear grade breaks, or banking). Heed the Designer's `subtle_slope` quality warning.
- **Keep flat plateaus and edges clean:** Toggle `smooth: true` intentionally on sculpted curves/mounds rather than across sharp plateau crests so flat landings stay dead-flat.
- **Prevent pinched geometry & tight jams:** Fix all `pinched_turf` warnings in the Designer Quality Check, avoid coplanar overlapping faces, and keep ball passages (arches, gates, pipe mouths) comfortably wider than the ball (`>= 0.35–0.45 m` clearance).
- **Use wood or OOB surfaces where balls should not come to rest:** Only `fairway`, `sand`, `ice`, and `boost` are treated as in-bounds restable surfaces. Use `wood_bumper`, `stone`, `rough`, `dirt`, or `oob` for enclosed tubes/pipes, narrow bridge rims, rooftops, and decorative geometry so a stray ball resets cleanly instead of getting stuck in an unplayable spot.

### 7.3 VR Comfort, Walkability & Reachability
- **Make moving hazards non-walkable (`walkable: false`):** Short animated objects moving over the playable green (`<= 0.60 m` above the green, within player step-up height) will catch a walking or VR player's feet and unexpectedly carry them around. Uncheck **Walkable** on animated blockers, tentacles, sweepers, and decorative moving props (keep `walkable: true` only for intentional moving platforms, ferries, or gondolas). Use the Designer's `walkable_moving_hazard` warning and its one-click **Fix** to catch these automatically.
- **Ensure every playable surface is reachable by standing VR players:** Any `fairway`, `sand`, or `ice` area where a ball can stop must allow a standing player (~1.65 m headroom) to stand unobstructed within **0.3 m** of the lie. Avoid low roofs, bridges, tunnels, or rock overhangs directly above playable greens—either raise overhead clearance above `~1.75 m`, remove the overhang, or switch the covered floor to `wood_bumper` / `stone` / `oob` so balls cannot come to rest underneath. Check the Designer's `unreachable_playable_area` warning.
- **Support natural walking navigation:** Connect elevated tiers or islands with `walkway` splines / `walkway_connector` hubs and leave comfortable margins around greens so players in VR Smooth Walk or Teleport mode can move smoothly around every lie.

### 7.4 Articulated Animation, Performance & Quality Workflow
- **Build articulated rigs with Pivots + Anchors (or Groups):** Place each segment's **Pivot / Handle** at its rotation joint (using the Properties **Pivot / Handle** card so geometry stays stationary), then chain segments via **Anchor** (or group multi-part segments and anchor/nest them) so child motion composes cleanly in the parent's moving frame.
- **Respect VR performance & Lobby sync budgets:** Keep courses under the **128 KB** Lobby sync payload limit, avoid excessive spline subdivision, and rely on batched `SolidPrimitive`s and standard props to stay well within the 90 fps standalone-VR draw-call budget.
- **Pre-publish checklist:**
  1. Run the Designer **Quality Check** and resolve errors/warnings (`pinched_turf`, `subtle_slope`, `walkable_moving_hazard`, `unreachable_playable_area`, payload budget).
  2. Run `npm run analyze -- <course>` (or in-Designer **Analyze**) to verify solvability, route variety, risk/reward balance, beginner accessibility, and par.
  3. Visually inspect holes with `npm run render` and regenerate catalog thumbnails with `npm run screenshots` (then verify with `npm test && npm run build`).
