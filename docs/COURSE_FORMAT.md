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
  - `bumper_block`, `bumper_cylinder`, `wedge_ramp`, `arch_tunnel`, `boost_pad`, `sand_patch`, `water_basin`
  - **Animated (deterministic function of `matchTime` so all peers stay perfectly in sync without streaming obstacle positions!):**
    - `rotating_windmill` (`rpm`, `phaseOffset`, `bladeCount`, `bladeLength`)
    - `sliding_gate` (`axis`, `distance`, `periodSec`, `phaseOffset`)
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

### Key Compilation Rules
1. **Cup Cutout:** Whenever a cup sits on a modular green pad, polygon surface, or spline segment, the compiler punches a real circular cutout (`R_cup = 0.054 m`) into both the visual mesh and the static collision triangles and inserts a dark recessed cup cylinder wall + bottom + removable flagstick.
2. **Smooth-Seam Tagging:** Adjacent coplanar triangles from modular pieces, splines, and subdivided polygons are tagged so the physics engine avoids internal-edge ghost bounces.
3. **Deterministic Compilation:** `compileHole()` is pure and deterministic — given identical `HoleDefinition` JSON, every client builds identical collision triangles and BVH.

---

## 4. Course Designer UX (`src/designer/`)

The Course Designer runs directly inside the 3D Three.js viewport (primarily Desktop/Tablet, with touch support and future VR viewing/playtesting):

- **Camera Modes:** Smooth orbit/pan/zoom architectural camera + top-down orthographic snap + instant **Playtest** toggle (drops a live ball on the tee so you can putt your hole immediately, then press Esc/Edit to return to editing).
- **Authoring Tools:**
  1. **Modular Stamp Tool:** Pick a piece from the palette; hover near an existing piece socket to auto-snap flush (auto-matches position, yaw, and elevation) or hold `Shift` for free placement / grid snap.
  2. **Spline Path Tool:** Click to add control points in 3D, drag gizmos to adjust `X/Y/Z` height, drag width handles, dial banking angle (`-30°..+30°`), and toggle left/right bumpers per segment.
  3. **Freeform Polygon & Sculpt Tool:** Click perimeter points to draw any arbitrary green or fairway shape, toggle bumper edges per edge, then use the **Elevation Brush** (raise mound, lower bowl, flatten, smooth slope) to sculpt undulations.
  4. **Tee, Cup & Obstacle Tool:** Place tee mat, cup(s), bumpers, boosts, hazards, and animated windmills/gates (with live animation preview).
  5. **Environment & Props Tool:** Choose theme presets, adjust sky/sun/water level, and scatter decorative low-poly props.
- **Safety & Ergonomics:**
  - Full **Undo / Redo** command stack.
  - **Hole Validation Checklist:** Warns if a hole is missing a tee, missing a cup, has an invalid par, or exceeds the Lobby custom-course JSON size budget.

---

## 5. Course Storage, Import/Export & Lobby Sync (`src/course/storage.ts`)

1. **Built-in Courses:** Bundled in `src/course/builtin/` (always available offline).
2. **Local Custom Courses (`localStorage`):** Saved under namespaced keys (`puttputt:courses:v1:<id>` + index) with auto-save draft recovery in the Course Designer.
3. **JSON File Import / Export:** Download any custom course as `<slug>.puttputt.json` and import via file picker or drag-and-drop (validated & sanitized by `validateCourseDefinition()`).
4. **Zero-Upload Multiplayer Sharing via Lobby:**
   - When a room host selects a custom course, PuttPutt serializes a compact `CourseDefinition` JSON payload (stripping default fields; typically 5–40 KB for a 9-hole course) and writes it into `state.ordered.coursePayload` with a content hash (`courseHash`).
   - Peers check if they already have that `courseHash` cached locally; otherwise they compile directly from `state.ordered.coursePayload` and start playing immediately—no file hosting or backend upload needed!
   - *Size guard:* Enforce a soft limit (e.g., 128 KB compressed/minified JSON per course) with clear Designer feedback so WebRTC snapshots stay snappy.
