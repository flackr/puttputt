# Architecture

This document describes PuttPutt's high-level system design, module layout, Three.js / WebXR rendering pipeline, Main Menu Clubhouse environment, dual 2D/3D UI architecture, and build/deployment toolchain.

---

## 1. System Overview

PuttPutt is a **100% static TypeScript web application** (PWA) deployed to GitHub Pages. All multiplayer room discovery, WebRTC signaling, shared game state, and spatial voice chat are delegated to the hosted [Lobby](https://lobby.serializer.ca/) server via `lobby.min.js`.

```mermaid
flowchart TB
    subgraph Presentation["Presentation & Input"]
        DOM["2D HTML/CSS HUD & Menus\n(Desktop / Mobile)"]
        XRUI["3D World-Space VR Panels\n(WebXR Raycast UI)"]
        Inputs["Input Drivers\n(WebXR Controllers / Mouse / Touch / Motion)"]
        Renderer["Three.js + WebXR Renderer\n(Stylized Low-Poly Scene)"]
        Audio["Web Audio SFX +\nLobby Spatial Voice"]
    end

    subgraph Core["Application Core (Headless-Testable)"]
        Store["UI & App State Store\n(Mode: Clubhouse / Playing / Designer)"]
        Game["Match Controller & Rules\n(Turn-Based / Simultaneous / Scoring)"]
        Physics["Deterministic 3D Ball Physics\n(Fixed-Step Swept Sphere + BVH)"]
        Compiler["Course Geometry Compiler\n(Modular + Spline/Polygon -> Mesh + BVH)"]
        Designer["Course Designer Engine\n(Commands, Undo/Redo, Snapping, Validation)"]
    end

    subgraph Network["Multiplayer & Storage"]
        LobbyAdapter["Lobby Client Adapter\n(Auth, Rooms, Ordered/Eventual/Transient State)"]
        Storage["Course Storage\n(Built-in, localStorage, JSON Import/Export)"]
    end

    DOM <--> Store
    XRUI <--> Store
    Inputs --> Game
    Inputs --> Designer
    Store <--> Game
    Store <--> Designer
    Store <--> LobbyAdapter
    Game <--> Physics
    Game <--> LobbyAdapter
    Compiler --> Renderer
    Compiler --> Physics
    Designer --> Compiler
    Designer <--> Storage
    LobbyAdapter --> Audio
    Renderer --> Audio
```

---

## 2. Repository & Source Layout

```text
puttputt/
├── .github/workflows/deploy.yml   # CI: lint, test, build, deploy dist/ to GitHub Pages
├── docs/                          # Architecture, physics, course format, multiplayer, plan
├── public/                        # Static & PWA assets copied to dist/
│   ├── index.html                 # App shell, loads lobby.min.js (graceful offline fallback) + app.min.js
│   ├── manifest.json              # PWA manifest (standalone / landscape & portrait friendly)
│   ├── sw.js                      # Service worker (offline cache for app shell & built-in courses)
│   ├── css/style.css              # Responsive desktop/mobile HUD & Course Designer panels
│   └── icons/                     # SVG + PNG PWA icons
├── scripts/
│   └── serve.mjs                  # Local static dev server (with optional self-signed HTTPS for WebXR/mobile)
├── src/
│   ├── main.ts                    # Bootstrap, mode router, main animation loop
│   ├── core/
│   │   ├── types.ts               # Shared math/app types, mode enums, IDs
│   │   ├── settings.ts            # Local preferences (handedness, smooth walk vs teleport, audio, mouse/motion cal)
│   │   └── loop.ts                # Fixed-timestep accumulator + frame delta clamping
│   ├── scene/
│   │   ├── renderer.ts            # Three.js WebGLRenderer, WebXR session lifecycle, lighting, fog, sky
│   │   ├── materials.ts           # Stylized low-poly palette materials (flat shading, vertex colors, turf grid)
│   │   ├── camera-occlusion.ts    # Aiming-only 500ms Bayer-dither cutout for blocking structures & elevated greens
│   │   ├── props.ts               # Procedural low-poly props (trees, rocks, clubhouse, lanterns)
│   │   ├── avatars.ts             # Multiplayer player avatars with proximity opacity fade & speaking ring
│   │   ├── ball-visuals.ts        # Local ball mesh, shadow blob, trail, aim guide, cup flag animation
│   │   ├── remote-balls.ts        # Interpolated remote peer golf balls in Clubhouse & on-course
│   │   ├── putter-visual.ts       # Physical 3D putter head/shaft visual synced to PutterHeadState
│   │   └── camera-rig.ts          # Orbit/aim/follow/spectate/magic-window camera & XR smooth-walk/teleport rig
│   ├── physics/
│   │   ├── constants.ts           # Ball radius, gravity, speed-dependent rolling friction, restitution, cup dimensions
│   │   ├── bvh.ts                 # Static & dynamic triangle-mesh BVH for fast swept-sphere queries
│   │   ├── world.ts               # Fixed-step rigid ball integrator, surface interaction, cup capture, OOB
│   │   ├── putter-impact.ts       # Swept putter head OBB -> impulse & sweet-spot deflection model
│   │   ├── ball-collision.ts      # Optional elastic ball-to-ball collision resolver
│   │   ├── moving-obstacles.ts    # Deterministic animated windmills, two-point sliding gates, pendulums
│   │   └── walkable.ts            # Walkable surface & obstacle elevation sampling for Desktop/VR locomotion
│   ├── input/
│   │   ├── swing-math.ts          # Shared local-swing putter geometry & aim-yaw helpers
│   │   ├── xr-input.ts            # WebXR hand controllers (left/right), 6DOF putter smoothing, haptics, locomotion
│   │   ├── mouse-input.ts         # Desktop 1:1 mouse swing + camera orbit/aim controls
│   │   ├── touch-input.ts         # Mobile continuous upward touch-swipe swing + aim drag
│   │   └── motion-input.ts        # Mobile accelerometer + gyroscope Magic Window physical phone swing
│   ├── course/
│   │   ├── schema.ts              # Versioned CourseDefinition / HoleDefinition types + validator
│   │   ├── modular-pieces.ts      # Parametric modular piece generators (straight, bend, ramp, curved ramp, cup)
│   │   ├── freeform-geometry.ts   # Spline-extruded fairways, arbitrary polygons, auto-joined bumpers, elevation
│   │   ├── junction-solver.ts     # Clip-first angled & side-wall junction merging + skirt cutouts
│   │   ├── compiler.ts            # Compiles CourseDefinition -> Three.js meshes + physics triangles
│   │   ├── storage.ts             # Built-in courses, localStorage persistence (with courseHash), JSON import/export
│   │   └── builtin/
│   │       ├── catalog.ts         # Built-in course catalog registry
│   │       ├── clubhouse.ts       # First environment: 3D Clubhouse & Practice Putting Green
│   │       └── courses/           # Built-in playable 9-hole courses (Coastal Breeze)
│   ├── game/
│   │   ├── match-controller.ts    # Solo & multiplayer match state machine, turn order, player-leave recovery
│   │   ├── replay.ts              # Deterministic shot replay recorder & sequential/simultaneous player
│   │   └── scorecard.ts           # Par/stroke tracking, hole summary, leaderboard calculation
│   ├── ai/
│   │   ├── simulator.ts           # Headless HoleSimulator wrapping PhysicsWorld + HoleGeodesicField
│   │   ├── geodesic.ts            # Surface-aware geodesic field, LOS waypoints, elevation profiles, bank angles
│   │   ├── solver.ts              # Time-sliced beam search, route-rejoin & advancement, 1-stroke recovery
│   │   ├── analyzer.ts            # Route clustering, Monte Carlo skill eval, OOB hotspots, par recommendations
│   │   ├── bot-planner.ts         # 4-tier live bot shot planner, prewarm cache, risk-aware route ranking
│   │   ├── bot-controller.ts      # Live bot pacing, simultaneous stagger, disturbance aborts, reset fallback
│   │   └── worker.ts              # Dedicated Web Worker (dist/ai-worker.min.js) with priority & deadlines
│   ├── multiplayer/
│   │   ├── lobby-types.ts         # TypeScript declarations for lobby.min.js SDK
│   │   ├── lobby-client.ts        # Auth, room create/list/join/leave, offline fallback
│   │   ├── state-sync.ts          # Maps match/avatar/ball/designer/custom-course data + peer-leave pruning
│   │   └── spatial-voice.ts       # Connects room.voice, 3D spatial updates, deduplicated UI notifications
│   ├── designer/
│   │   ├── editor-state.ts        # Selection, active tool, snap grid, undo/redo command stack, quality checks
│   │   ├── gizmos.ts              # 3D move/rotate/spline-node/bumper/gate-endpoint/elevation handles
│   │   ├── piece-palette.ts       # Modular piece placement & socket auto-snapping
│   │   └── shape-tools.ts         # Spline path drawing, arbitrary polygon sketching, bumper & elevation sculpt
│   ├── ui/
│   │   ├── store.ts               # Reactive app/UI state store shared by 2D DOM & 3D VR panels
│   │   ├── dom-morph.ts           # Keyed incremental DOM morpher preserving focus, dropdowns & sliders
│   │   ├── dom-ui.ts              # Delegated 2D HTML/CSS views (Main Menu, Room, HUD, Spectate, Scorecard)
│   │   ├── designer-ui.ts         # Delegated 2D Course Designer studio & custom course library UI
│   │   ├── vr-panels.ts           # Full-parity world-space 3D Clubhouse Board for WebXR
│   │   ├── vr-wrist-menu.ts       # Off-hand 3D VR Wrist Menu (hand swap, spectate, voice, locomotion, Exit VR)
│   │   └── vr-scorecard.ts        # Floating 3D VR Scorecard, Hole Summary, Podium & Save Course panel
│   └── audio/
│       └── sfx.ts                 # Procedural Web Audio sound effects (putt tap, rim bounce, cup drop, cheer)
└── test/                          # Headless Jest test suites mirroring src/
```

---

## 3. 3D Environment Strategy & Visual Aesthetic

We target a **stylized low-poly, flat-shaded aesthetic** (inspired by *Walkabout Mini Golf*):

- **Why this works best for VR, Mobile, and the Course Designer:**
  1. **Consistent 90 fps in WebXR:** Low triangle counts, baked/vertex colors, and merged static hole meshes keep GPU load minimal on standalone headsets (e.g., Meta Quest) and phones.
  2. **Cohesive Custom Courses:** Because built-in environments and Course Designer pieces use the same procedural palette, lighting, and flat-shaded shaders, user-made courses look native alongside built-in courses.
  3. **Tiny Bundle Size:** Courses are lightweight JSON descriptions (a few KB per course) instead of tens of megabytes of raw textures/models—making instant sharing over Lobby WebRTC state effortless.
  4. **Optional glTF/GLB Extensibility:** `src/scene/props.ts` defines a clean prop registry that generates procedural low-poly meshes by default and can optionally load external `.glb` props in future themes without changing the course schema.

### Rendering Details

- **Renderer:** `THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' })`, `renderer.xr.enabled = true`, ACESFilmic tone mapping, sRGB output.
- **Lighting:** One warm directional sunlight (casting soft PCF shadows fitted tightly to the active hole's bounding box) + hemisphere sky/ground fill light + subtle distance fog matching the sky dome horizon.
- **Geometry Batching:** Static course surfaces (fairway, rough, bumpers, terrain skirt) are merged by material during hole compilation (`src/course/compiler.ts`). Repeated decorative props (pine trees, boulders, wooden posts, lanterns) use `THREE.InstancedMesh`.
- **Ball Readability & Clear-Shot Occlusion Fade:** Every ball gets a grounded contact-shadow decal directly beneath it. In third-person aiming mode (Desktop & Mobile Touch Swipe, configurable in Settings), `src/scene/camera-occlusion.ts` uses a shared zero-draw-call 4×4 Bayer screen-door shader to smoothly fade structures (windmills, walls, trees, props) and elevated greens above the ball over 500 ms when they sit between the camera and the ball, then fades them back to solid over 500 ms once the ball starts rolling.
- **Proximity Avatar Fade:** Remote player avatars (`src/scene/avatars.ts`) smoothly fade down to `opacity: 0` when within `0.55–1.35 m` of the viewer so players standing close on tees or greens never obstruct each other's view.
- **Incremental DOM Updates:** The 2D overlay (`src/ui/dom-ui.ts` + `src/ui/designer-ui.ts`) uses keyed incremental DOM morphing (`src/ui/dom-morph.ts`) and one-time delegated event listeners rather than wholesale `innerHTML` replacement, keeping dropdowns, focused inputs, checkboxes, sliders, and mobile touch gestures rock-solid during live multiplayer updates.

---

## 4. First Environment: The 3D Clubhouse Main Menu

The **Clubhouse** is the landing environment when PuttPutt opens (and the gathering area between rounds).

### Physical Layout
- A sunny, low-poly floating island / coastal cliff terrace featuring:
  - A **cozy open-air wooden clubhouse pavilion** with an overhead welcome sign and a large **Clubhouse Board** (used for world-space VR UI panels).
  - A **live Practice Putting Green** right outside the pavilion with 3 practice cups at varying distances/slopes, a short ramp, and a bank-shot wall—compiled through the exact same `CourseDefinition` pipeline as real courses.
  - A **ball dispenser / tee mat** where players can immediately pick up and practice putting while waiting for friends to join or testing their VR/mouse/phone swing calibration.
  - **Multiplayer presence:** When connected to a Lobby room, all room members appear as stylized low-poly avatars (floating head/visor + hands + putter + nameplate + speaking halo) walking/teleporting around the clubhouse green with live **3D spatial voice chat**.

### Dual UI Presentation (Shared Store)
To give each platform the best ergonomics without duplicating logic:

| Platform | UI Surface | Interaction |
| :--- | :--- | :--- |
| **Desktop & Mobile** | Crisp 2D HTML/CSS overlay panels (docked/collapsible so you can still look around or practice putt on the 3D green behind them) | Mouse click / touch tap |
| **VR (WebXR)** | World-space 3D panels mounted on the Clubhouse Board (and a wrist/summonable pause menu on the course) | Controller laser pointer + trigger click |

Both layers subscribe to `src/ui/store.ts` and invoke identical actions:
- **Play Solo:** Pick a built-in or custom course and start immediately (works offline).
- **Multiplayer Room:** Sign in to Lobby, create a room (public/friends/private, Turn-Based or Simultaneous, Ball Collisions on/off), join from room list or room code / `?room=CODE`, select course (built-in or local custom course synced to peers), toggle spatial voice mic, and launch the round.
- **Course Designer:** Enter the hybrid 3D editor directly from the main menu.
- **Practice Green / Settings:** Collapse the overlay (on desktop/mobile) to putt freely on the clubhouse green, switch input modes (e.g., mobile Touch vs. Motion swing), calibrate phone motion, adjust handedness, or test voice settings.

---

## 5. Build, PWA & Deployment Pipeline

Matches the architecture of [voice](https://github.com/flackr/voice):

- **Bundler:** Rollup (`rollup.config.js`) compiling `src/main.ts` to `dist/app.min.js` (ESM or IIFE bundle with sourcemaps) using:
  - `@rollup/plugin-node-resolve` (to bundle `three` and any pure-TS helpers cleanly)
  - `@rollup/plugin-typescript`
  - `@rollup/plugin-terser`
  - `rollup-plugin-copy` (copies `public/index.html`, `manifest.json`, `sw.js`, `css/`, `icons/` to `dist/`)
- **Lobby SDK Loading:** `public/index.html` includes `<script src="https://lobby.serializer.ca/lobby.min.js" defer></script>` (wrapped with offline-safe detection in `src/multiplayer/lobby-client.ts` so Solo and Designer modes still boot offline).
- **Local Serving (`scripts/serve.mjs`):** Serves `dist/` locally. Supports optional HTTPS (`--https` or env cert) because WebXR and mobile `DeviceMotionEvent` require a secure context when testing over LAN on a phone or VR headset.
- **Testing:** Jest (`ts-jest` ESM preset) running headless in Node.
- **Linting & Formatting:** ESLint 9 flat config + `typescript-eslint` + `eslint-plugin-jest` + Prettier.
- **GitHub Actions (`.github/workflows/deploy.yml`):**
  - Triggers on `push` / `pull_request` to `main` and `workflow_dispatch`.
  - Runs `npm ci` → `npm run lint` → `npm test` → `npm run build` → `touch dist/.nojekyll`.
  - Uploads `./dist` and deploys to GitHub Pages on `main`.
