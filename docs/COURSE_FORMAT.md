# Course Format & Hybrid Course Designer Specification

PuttPutt uses a single, versioned JSON format (`CourseDefinition`) for **the 3D Clubhouse Main Menu**, **built-in courses**, and **player-authored custom courses**. Everything flows through one geometry compiler so visuals and physics always match 1:1.

---

## 1. Hybrid Authoring Philosophy

Mini-golf courses benefit from two complementary workflows:
1. **Modular Snap-Together Pieces:** Rapidly snap straights, 45°/90° curves, ramps, bridges, hills, split paths, and cup greens together via alignment sockets (fast for beginners, clean for classic layouts, even usable in VR).
2. **Arbitrary Shapes, Curves & Elevation Tools:** Sketch custom closed polygons (arbitrary putting greens, islands, kidneys, doglegs), extrude smooth spline fairways (Catmull-Rom / cubic Bezier paths with variable width, elevation, banking/roll, and per-edge bumpers), and sculpt smooth elevation mounds or depressions.

Both representations live side by side inside each hole's `surfaces` list and compile into unified render meshes + BVH physics triangles.

---

## 2. Versioned JSON Schema (`src/course/schema.ts`)

```ts
export const COURSE_SCHEMA_VERSION = 1;

export interface CourseDefinition {
  schemaVersion: 1;
  id: string;                     // Stable UUID or slug (e.g., 'coastal-breeze-9')
  name: string;
  author: string;
  description?: string;
  theme: CourseThemeId;           // 'coastal' | 'alpine' | 'sunset_desert' | 'midnight_neon' | 'custom'
  environment: EnvironmentConfig; // Sky colors, sunlight angle, fog, water plane height
  holes: HoleDefinition[];        // 1..18 holes (Clubhouse uses 1 practice zone with multiple cups)
  updatedAt: number;              // Epoch ms
}

export interface EnvironmentConfig {
  skyTopColor: string;            // Hex, e.g. '#4aa3df'
  skyHorizonColor: string;        // Hex, e.g. '#d9f0ff'
  fogColor: string;
  fogNear: number;
  fogFar: number;
  sunDirection: [number, number, number];
  sunColor: string;
  ambientColor: string;
  waterLevel?: number;            // Optional stylized water plane Y (meters); below triggers water hazard
  waterColor?: string;
  terrainColor?: string;
}

export interface HoleDefinition {
  id: string;
  name: string;
  par: number;                    // 1..7
  maxStrokes?: number;            // Defaults to par + 5 (or room setting)
  tee: Transform3D;               // Tee mat world position & initial facing yaw
  cups: CupDefinition[];          // Standard hole has 1 cup; Clubhouse practice green has 3+
  oobMinY: number;                // Global fall-off reset plane (meters)
  pieces: ModularPieceInstance[]; // Snap-together modular pieces
  splines: SplineTrack[];         // Arbitrary curved extruded fairways with banking & elevation
  polygons: PolygonSurface[];     // Arbitrary 2D/3D freeform shapes & sculpted greens
  obstacles: ObstacleInstance[];  // Static & animated obstacles (bumpers, windmills, gates, boosts)
  props: PropInstance[];          // Decorative low-poly props (trees, rocks, lanterns, clubhouse)
}
```

### 2.1 Modular Pieces (`ModularPieceInstance`)

Every modular piece exposes named **connection sockets** (`entry`, `exit`, `leftExit`, `rightExit`) with local position, yaw, width, and grade so adjacent pieces snap flush without seams.

Supported core piece kinds:
- `straight` (configurable `length`, `width`, `bumperLeft`, `bumperRight`, `surface`)
- `curve` (`angleDeg`: 30/45/90/180, `radius`, `width`, `bankDeg`, `bumperInner`, `bumperOuter`)
- `ramp` (`length`, `width`, `deltaY`, `profile`: `'linear' | 'smooth_s' | 'arch'`)
- `hill` (`length`, `width`, `peakHeight`, `bumperLeft`, `bumperRight`)
- `split_fork` (`width`, `splitAngleDeg`, central island divider)
- `green_pad` (`shape`: `'circle' | 'octagon' | 'rect'`, `radius` / `size`, optional cup recess cutout)
- `bridge` (elevated wooden deck with optional low rails)
- `tee_pad` (standard tee mat with decorative border)

### 2.2 Arbitrary Curves & Splines (`SplineTrack`)

Allows Walkabout-style organic holes, swooping S-bends, banked turns, and roller-coaster slopes:

```ts
export interface SplineControlPoint {
  position: [number, number, number]; // x, y (elevation), z
  width: number;                      // Fairway width at this point (m)
  bankDeg: number;                    // Cross-slope roll angle (degrees)
  leftBumper: boolean;                // Whether curb bumper is raised on left segment
  rightBumper: boolean;               // Whether curb bumper is raised on right segment
  surface?: SurfaceMaterialId;        // Optional material transition
}

export interface SplineTrack {
  id: string;
  closed: boolean;                    // Open ribbon or closed loop
  tension: number;                    // Catmull-Rom tension (0..1)
  samplesPerSegment: number;          // Tessellation density
  bumperHeight: number;               // Default 0.12 m
  bumperWidth: number;                // Default 0.08 m
  bumperMaterial: SurfaceMaterialId;  // 'wood_bumper' | 'stone'
  points: SplineControlPoint[];
}
```

### 2.3 Arbitrary Shapes & Elevation Sculpting (`PolygonSurface`)

Allows authoring arbitrary putting greens, islands, doglegs, sand bunkers, and smooth mounds:

```ts
export interface PolygonVertex {
  x: number;
  z: number;
  y?: number;                         // Optional per-vertex elevation override
  bumperToNext?: boolean;             // Raise a bumper wall along the edge to the next vertex
}

export interface ElevationNode {
  x: number;
  z: number;
  radius: number;                     // Smooth falloff radius (meters)
  deltaY: number;                     // + mound / - basin (meters)
  falloff: 'smoothstep' | 'cone' | 'flat_top';
}

export interface PolygonSurface {
  id: string;
  position: [number, number, number]; // Origin offset
  surface: SurfaceMaterialId;
  thickness: number;                  // Underside skirt depth (meters)
  bumperHeight: number;
  bumperMaterial: SurfaceMaterialId;
  subdivisionSpacing: number;         // Interior grid density for smooth elevation sculpting (e.g. 0.4 m)
  vertices: PolygonVertex[];          // Counter-clockwise 2D perimeter polygon
  elevationNodes: ElevationNode[];    // Local hills, ridges, bowls, and slopes
}
```

### 2.4 Obstacles & Props

- **Static & Dynamic Obstacles (`ObstacleInstance`):**
  - `bumper_block`, `bumper_cylinder`, `wedge_ramp` (Mini Ramp), `bank_ramp` (Bumper Ramp), `bounce_rock` (low-poly faceted ricochet boulder), `dome_bump` (Speed Mound), `arch_tunnel`, `boost_pad`, `sand_patch`, `water_basin`
  - **Animated (deterministic function of `matchTime` so all peers stay perfectly in sync without streaming obstacle positions!):**
    - `rotating_windmill` (`rpm`, `phaseOffset`, `bladeCount`, `bladeLength`)
    - `sliding_gate` (`pointA`, `pointB`, `gateRatio`, `speed`, `phaseOffset`)
    - `pendulum_blocker` (`arcDeg`, `periodSec`, `phaseOffset`)
- **Props (`PropInstance`):**
  - Low-poly procedural assets (`pine_tree`, `palm_tree`, `boulder`, `wooden_fence`, `lantern`, `clubhouse_pavilion`, `signboard`, `flag_pole`, `bench`, `flower_cluster`) rendered via `InstancedMesh` where repeated.
  - Optional `gltfUrl?: string` field reserved for future custom/theme glTF models while falling back to a procedural placeholder if offline.

---

## 3. Unified Geometry Compiler (`src/course/compiler.ts`)

Given a `HoleDefinition`, `compileHole(hole)` produces a `CompiledHole`:

```ts
export interface CompiledHole {
  holeId: string;
  renderGroup: THREE.Group;           // Batched static meshes by material + InstancedMesh props + animated obstacle groups
  staticTriangles: PhysicsTriangle[]; // Flat array of triangles tagged with SurfaceMaterialId & smooth-seam flags
  bvh: TriangleBVH;                   // Prebuilt spatial acceleration structure
  dynamicColliders: DynamicObstacle[];// Deterministic time-parameterized moving colliders
  cups: CompiledCup[];                // World positions + surface normals + flag animation handles
  tee: Transform3D;
  bounds: THREE.Box3;                 // Used for tight directional shadow frustum & aerial camera framing
}
```

### Key Compilation Rules & Course Craft Lessons Learned
1. **Cup Cutout:** Whenever a cup sits on a modular green pad, polygon surface, or spline segment, the compiler punches a real 16-gon circular cutout (`R_cup = 0.054 m`, `depth = 0.10 m`) into both the visual mesh and static collision triangles, inserting a recessed white rim, inner cup liner, dark cup floor, and proximity-lifting flagstick.
2. **Cross-Piece Continuous Mitered Curbs (`buildStitchedCurbs`):** Every modular piece, spline track, and polygon outputs canonically-oriented `CurbSegment`s that `compileHole()` stitches across piece boundaries (`snapEps = 0.025 m`) into single watertight miter-extruded rails. Result: zero protruding 90°/non-90° corners, zero V-notches between pieces, and zero spline segment gaps.
   - *Socket Matching Rule:* For flush connections from a ramp/straight of width `W` into an octagon `green_pad` (`openEdges: [1]`), set `radius = W / (2 * sin(PI/8))` and offset the octagon center by `apothem = W / (2 * tan(PI/8))`. Open-spline start/end cross-sections align perpendicular to the first/last control chords so they meet polygon doorways to sub-millimeter precision.
   - *Doorway Skirts:* Skip edge skirts on open fairway doorways and recess all remaining skirt tops by `2 mm` so dark hairline seams never bleed through piece boundaries.
3. **Flush Surface Overlays (`sand`, `ice`, `boost` & `boost_pad`):** Flush overlay polygons (`thickness: 0`, no perimeter walls) and `boost_pad` obstacles are **subdivided and imprinted directly into the underlying sculpted fairway triangles** (`imprintConvexRegionsIntoTriangles`) at exact `0.000 mm` vertical offset. No fairway triangles remain underneath, so sculpted mounds/bowls/ramps never clip through sand or ice, there is zero raised lip, zero z-fighting, and patches automatically trim cleanly at fairway walls.
4. **Zero Coplanar Faces on Obstacles:** Static pillars and animated parts (e.g., `rotating_windmill` archway lintels, roof caps, and 4 separate radiating sail arms) must never share coplanar faces with compiled static geometry.
5. **Non-Pinching Splines (`normal.y > 0.2` Invariant):** Keep spline curve bend radii comfortably larger than `width / 2` so inner edges never fold back or invert normals. The Course Designer validates every compiled playable triangle's upward normal live and warns if a curve pinches!
6. **Readable Slopes & Mobile-Safe Turf Rendering:** Keep flat putting lanes dead-flat (`0°`) and make intentional mounds/hills bold (`deltaY >= 0.20 m`) so slopes read immediately through the world-space mowed checkerboard `DataTexture` (`generateMipmaps = false`, `LinearFilter` for mobile WebGL2 safety) + directional hill vertex shading.
7. **Smooth-Seam Tagging & Deterministic Compilation:** `compileHole()` is pure and deterministic — given identical `HoleDefinition` JSON, every client builds identical collision triangles, BVH, walkable terrain collider, and deterministic time-driven moving obstacles.
8. **Unified Island Lawn + Flared Coastal Rock:** Island lawn polygons (`surface: 'rough'`, `thickness >= 1.0`) directly extrude a 2-tier flared rock cliff from their perimeter down below the water line (using `terrainColor`) with no separate top-capped cylinder underneath, so deep sculpted bowls never hit a flat brown lid.
9. **Hole-Wide Sculpting & Two-Point Wall Openings:** `HoleDefinition.elevationNodes` subdivide and smoothly deform any existing modular piece, spline, polygon, side skirt, and curb rail in place without creating extra pieces (leaving `rough` backdrop un-raised on mounds and smoothly depressed beneath bowls). `HoleDefinition.wallOpenings` cut clean two-point openings along straight or curved perimeter chains before curb stitching.

---

## 4. Collaborative Hybrid Course Designer UX (`src/designer/`)

The Course Designer runs directly inside the 3D Three.js viewport and supports **both offline solo authoring and real-time collaborative multiplayer editing** inside any Lobby room (with spatial voice chat active while you build together!):

- **Camera & Playtest Modes:**
  - Smooth orbit/pan/zoom architectural camera + overhead top-down snap.
  - **Instant Playtest & Drop-Ball-Anywhere Practice:** Toggle Playtest right inside the Designer to drop your ball on the tee OR click **"Drop Ball Here"** to place your ball onto **any spot on the hole** (right before a ramp, bank shot, windmill, or mound) and immediately take practice putts using the real unified physics & putter to dial in the geometry — then switch right back to editing in one click!
- **Unrestricted Creative Hybrid Tools:**
  1. **Modular Stamp Tool:** Pick a piece (`straight`, `curve` L/R, `ramp`, `hill`, `bridge`, `green_pad`, `tee_pad`); auto-snaps magnetically to open sockets of existing pieces (matching exact position, yaw, elevation, width — including exact octagon apothems for stitched mitered curbs!) or snap to grid / free-place.
  2. **Spline Path Tool:** Create sweeping freeform curved fairways, add/insert/delete control points anywhere in 3D (`X / Y / Z`), adjust width, banking angle (`-25°..+25°`), surface (`fairway` / `ice` / `sand` / `boost`), and left/right/cap bumpers.
  3. **Freeform Polygon, Curves & Hole-Wide Sculpting:** Draw shapes directly point-by-point with straight or quadratic-curved edges (`curveControl`), round corners, self-join shapes with automatic interior dividing-wall removal, stamp flush `thickness: 0` sand/ice/boost overlays, and sculpt mounds/bowls directly onto any existing piece, spline, or green (`HoleDefinition.elevationNodes`).
  4. **Auto-Joining Walls & Two-Point Openings:** Draw standalone auto-joining line/spline bumper walls, or use **Remove Wall** / **Add Wall Back** between any two snapped points on a course piece edge (with draggable red endpoint handles for openings).
  5. **Tee, Cup, Obstacles & Props:** Place/move Tee & Cup(s) anywhere (cups auto-snap & cut real 3D holes on slopes/splines!), static bumpers/pillars/mini-ramps/bumper-ramps/bounce-rocks/speed-mounds/boost pads, live-animated `rotating_windmill` / `sliding_gate` / `pendulum_blocker`, and decorative low-poly props.
  6. **Themes & Environment:** Switch environment presets (`coastal`, `alpine`, `sunset_desert`, `midnight_neon`), sky/sun/water level, hole par/name, and multi-hole management (add/duplicate/reorder/delete holes).
- **Safety, Quality Guardrails & Collaboration:**
  - Full **Undo / Redo** command stack (`Ctrl+Z` / `Ctrl+Y`).
  - **Live Hole Quality & Validation Checklist:** Checks tee, cup, upward playable normals (catches pinched splines!), OOB plane, and Lobby JSON size budget (`< 128 KB`).
  - **Collaborative Room Sync (`state.ordered.designer`):** When inside a Lobby room, peers can open the shared Collaborative Designer together — every edit commits cleanly to `state.ordered.designer` so all collaborators see updates live, can chat via spatial voice, drop practice balls anywhere to test together, and launch a full multiplayer match on their creation with one click!

---

## 5. Course Storage, Import/Export & Lobby Sync (`src/course/storage.ts`)

1. **Built-in Courses:** Bundled in `src/course/builtin/` (always available offline). To feature any exported Course Designer `.puttputt.json` (or `.json`) file, simply drop it into `courses/` at the repository root — `scripts/generate-builtin-courses.mjs` automatically detects it during `lint`, `test`, `dev`, and `build` and registers it in `BUILTIN_COURSES` (`src/course/builtin/catalog.ts`).
2. **Local Custom Courses (`localStorage`):** Saved under namespaced keys (`puttputt:courses:v1:<id>` + index) with auto-save draft recovery in the Course Designer.
3. **JSON File Import / Export:** Download any custom course as `<slug>.puttputt.json` and import via file picker or drag-and-drop (validated & sanitized by `validateCourseDefinition()`).
4. **Zero-Upload Multiplayer Sharing via Lobby:**
   - When a room host selects a custom course, PuttPutt serializes a compact `CourseDefinition` JSON payload (stripping default fields; typically 5–40 KB for a 9-hole course) and writes it into `state.ordered.coursePayload` with a content hash (`courseHash`).
   - Peers check if they already have that `courseHash` cached locally; otherwise they compile directly from `state.ordered.coursePayload` and start playing immediately—no file hosting or backend upload needed!
   - *Size guard:* Enforce a soft limit (e.g., 128 KB compressed/minified JSON per course) with clear Designer feedback so WebRTC snapshots stay snappy.
