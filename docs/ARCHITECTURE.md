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
│   │   ├── materials.ts           # Stylized low-poly palette materials (flat shading, vertex colors)
│   │   ├── props.ts               # Procedural low-poly props (trees, rocks, clubhouse, lanterns) + glTF hook
│   │   ├── avatars.ts             # Multiplayer player avatars (head, hands, putter, speaking ring, nameplate)
│   │   ├── ball-visuals.ts        # Ball mesh, shadow blob, trail, aim guide, cup flag animation
│   │   └── camera-rig.ts          # Orbit/aim/follow/magic-window camera (desktop/mobile) & XR smooth-walk/teleport rig
│   ├── physics/
│   │   ├── constants.ts           # Ball radius, gravity, friction, restitution, cup dimensions
│   │   ├── bvh.ts                 # Static & dynamic triangle-mesh BVH for fast swept-sphere queries
│   │   ├── world.ts               # Fixed-step rigid ball integrator, surface interaction, cup capture, OOB
│   │   ├── putter-impact.ts       # Putter head sweep -> impulse + spin/deflection model
│   │   └── ball-collision.ts      # Optional elastic ball-to-ball collision resolver
│   ├── input/
│   │   ├── types.ts               # Unified PutterFrame / InputAction interfaces
│   │   ├── xr-input.ts            # WebXR hand controllers, 6DOF putter smoothing, haptics, locomotion
│   │   ├── mouse-input.ts         # Desktop 1:1 mouse swing + camera orbit/aim controls
│   │   ├── touch-input.ts         # Mobile touch-swipe swing + pinch/orbit gestures
│   │   └── motion-input.ts        # Mobile accelerometer + gyroscope physical phone swing
│   ├── course/
│   │   ├── schema.ts              # Versioned CourseDefinition / HoleDefinition types + validator
│   │   ├── modular-pieces.ts      # Parametric modular piece generators (straight, bend, ramp, cup, etc.)
│   │   ├── freeform-geometry.ts   # Spline-extruded fairways, arbitrary polygons, elevation/banking
│   │   ├── compiler.ts            # Compiles CourseDefinition -> Three.js meshes + physics triangles
│   │   ├── storage.ts             # Built-in courses, localStorage persistence, JSON import/export
│   │   └── builtin/
│   │       ├── clubhouse.ts       # First environment: 3D Clubhouse & Practice Putting Green
│   │       └── courses/           # Built-in playable 9-hole courses
│   ├── game/
│   │   ├── match-controller.ts    # Solo & multiplayer match state machine, turn order, scoring
│   │   └── scorecard.ts           # Par/stroke tracking, hole summary, leaderboard calculation
│   ├── multiplayer/
│   │   ├── lobby-types.ts         # TypeScript declarations for lobby.min.js SDK
│   │   ├── lobby-client.ts        # Auth, room create/list/join/leave, offline fallback
│   │   ├── state-sync.ts          # Maps match/avatar/ball/custom-course data onto room.state tiers
│   │   └── spatial-voice.ts       # Connects room.voice and updates 3D listener/peer positions
│   ├── designer/
│   │   ├── editor-state.ts        # Selection, active tool, snap grid, undo/redo command stack
│   │   ├── gizmos.ts              # 3D move/rotate/scale/spline-node/elevation handles
│   │   ├── piece-palette.ts       # Modular piece placement & socket auto-snapping
│   │   ├── shape-tools.ts         # Spline path drawing, arbitrary polygon sketching, elevation sculpt
│   │   └── playtest.ts            # Instant one-click test putting inside the Course Designer
│   ├── ui/
│   │   ├── store.ts               # Reactive app/UI state store shared by 2D DOM & 3D VR panels
│   │   ├── dom-ui.ts              # Responsive HTML/CSS views (Main Menu, Room, HUD, Scorecard, Designer)
│   │   └── vr-panels.ts           # World-space interactive 3D canvas/raycast panels for WebXR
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
- **Ball Readability:** Every ball gets a subtle grounded contact-shadow decal directly beneath it (even when airborne over slopes/ramps) so depth perception is crystal clear on flat screens and in VR.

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
