# Implementation Plan

This document tracks PuttPutt's phased build plan, concrete deliverables, and verification criteria. Update checkboxes as milestones are completed.

---

## Phase 0 — Project Scaffold, Tooling & CI/CD

Set up the TypeScript + Three.js + Rollup + Jest + ESLint + Prettier + GitHub Pages pipeline modeled after [voice](https://github.com/flackr/voice).

- [x] Initialize `package.json` (`type: "module"`, `three`, `@types/three`, Rollup + `@rollup/plugin-node-resolve` + `@rollup/plugin-typescript` + `@rollup/plugin-terser` + `rollup-plugin-copy`, Jest + `ts-jest`, ESLint 9 + `typescript-eslint`, Prettier).
- [x] Configure `tsconfig.json`, `rollup.config.js`, `eslint.config.mjs`, `.prettierrc`, `.gitignore`.
- [x] Create `public/index.html`, `public/css/style.css`, `public/manifest.json`, `public/sw.js`, and placeholder SVG/PNG PWA icons in `public/icons/`.
- [x] Create `scripts/serve.mjs` local static server (with optional HTTPS flags/certs for testing WebXR and mobile motion sensors on LAN devices).
- [x] Create `.github/workflows/deploy.yml` (runs `npm ci`, `npm run lint`, `npm test`, `npm run build`, adds `dist/.nojekyll`, deploys `./dist` to GitHub Pages).
- [x] Add initial smoke test in `test/` and verify `npm run lint && npm test && npm run build` all pass cleanly.

**Exit Criteria:** Clean green CI pipeline and local `npm run serve` renders an initialized Three.js canvas with WebXR support detection.

---

## Phase 1 — Core Course Pipeline & First Environment: 3D Clubhouse Main Menu

Build the foundational course schema/compiler and deliver the **3D Clubhouse Main Menu** with Lobby room connectivity, player avatars, and spatial voice chat.

- [x] Implement `src/course/schema.ts` (versioned `CourseDefinition`, `HoleDefinition`, modular pieces, splines, polygons, obstacles, props) and validator.
- [x] Implement initial `src/course/modular-pieces.ts`, `src/course/freeform-geometry.ts`, and `src/course/compiler.ts` (compiles stylized low-poly flat-shaded Three.js meshes + `InstancedMesh` props + static physics triangles).
- [x] Implement `src/scene/renderer.ts` (WebGLRenderer, WebXR session entry button, sky dome, hemisphere + directional shadows, fog) and `src/scene/props.ts` (low-poly clubhouse pavilion, pine/palm trees, rocks, lanterns, signboard, flags).
- [x] Author `src/course/builtin/clubhouse.ts`: sunny floating coastal clubhouse island with pavilion, Clubhouse Board, ball dispenser, and a 3-cup practice putting green.
- [x] Implement `src/ui/store.ts` (shared state store), `src/ui/dom-ui.ts` (crisp collapsible 2D Main Menu overlay: Play Solo, Multiplayer Lobby, Course Designer, Practice Green, Settings), and initial `src/ui/vr-panels.ts` (world-space interactive Clubhouse Board in WebXR).
- [x] Implement `src/multiplayer/lobby-types.ts`, `src/multiplayer/lobby-client.ts` (PKCE redirect + session restore, create/list/join room by code or `?room=CODE`, graceful offline mode), and `src/multiplayer/state-sync.ts` (player roster, room settings, avatar poses).
- [x] Implement `src/scene/avatars.ts` (stylized low-poly head/visor, hands, putter, floating nameplate, speaking ring) synced via `state.transient.poses`.
- [x] Implement `src/multiplayer/spatial-voice.ts` wrapping `room.voice` (opt-in mic + `receiveOnly` fallback, VAD / PTT / Open modes, per-peer mute/volume, 3D listener & peer spatial coordinate updates every tick).
- [x] Write Jest unit tests for course schema validation, clubhouse compilation, Lobby state reducers, and spatial voice coordinate forwarding.

**Exit Criteria:** Multiple players on desktop, mobile, and VR can open the 3D Clubhouse Main Menu, create/join a Lobby room, see each other's avatars around the clubhouse, talk with directional spatial voice chat, and navigate to Solo, Course Launch, or Course Designer.

---

## Phase 2 — Deterministic Mini-Golf Physics & Cross-Platform Swing Controls

Make putting feel crisp, physical, and genuinely skill-based across VR, Desktop, and Mobile (starting on the Clubhouse practice green!).

- [x] Implement `src/physics/bvh.ts` (static triangle AABB BVH with swept-sphere intersection and coplanar smooth-seam handling).
- [x] Implement `src/physics/world.ts` (240 Hz fixed-timestep integrator, surface materials `fairway`/`rough`/`sand`/`ice`/`wood_bumper`/`stone`/`boost`/`water`/`oob`, gravity on slopes, accurate sleep detection, analytical cup lip-out & capture physics, OOB reset).
- [x] Implement `src/physics/putter-impact.ts` (unified `PutterHeadState` OBB sweep, impact impulse, face-normal deflection, sweet-spot factor, strike debounce) and `src/physics/ball-collision.ts` (optional elastic ball-to-ball collisions).
- [x] Implement `src/scene/ball-visuals.ts` (ball mesh, grounded contact shadow, subtle motion trail, tee marker, cup drop + flag lift animation).
- [x] Implement `src/audio/sfx.ts` (procedural Web Audio putter tap, wood bumper knock, rim lip-out rattle, cup drop chime, water splash).
- [x] Implement **Desktop Mouse Swing** (`src/input/mouse-input.ts`) + `src/scene/camera-rig.ts` (orbit/aim/zoom/aerial preview + direct 1:1 mouse swing with lateral path/face twist).
- [x] Implement **Mobile Touch Swing** (`src/input/touch-input.ts`) (orbit/pinch + direct thumb swipe-through putter pad).
- [x] Implement **Mobile Physical Phone Swing ("Magic Window")** (`src/input/motion-input.ts`) (arm's-length upward-facing magic-window view of the 3D ground & putter, `DeviceMotionEvent` + `DeviceOrientationEvent` iOS permission flow, non-intrusive hold-to-arm zone, sensor-fused arm-length pendulum swing & face twist, Clubhouse calibration UI).
- [x] Implement **VR WebXR Controller Swing & Locomotion** (`src/input/xr-input.ts`) (6DOF putter with auto-length shaft, 35 ms velocity smoothing, impact haptics, snap-to-ball, configurable **Smooth Walk** vs. **Teleport Arc** locomotion, snap/smooth turn).
- [x] Write comprehensive deterministic Jest test suite in `test/physics/` (flat roll distance, slope roll-back, 45° wood bank shots, cup lip-out vs. capture, OOB reset, putter impact math, ball-to-ball elastic collisions).
- [x] **Quality & Craft Pass:** Unified cross-piece continuous miter-extruded curb stitching (`buildContinuousCurb` / `buildStitchedCurbs`), realistic mini-golf carpet friction tuning (`fairway.rollingFriction = 0.125`), dead-flat putting lanes with bold readable slopes, configurable Shadow Quality setting (`off` / `low` / `high`) with tight green-fitted shadow frustum, and close-up visual QA verification.

**Exit Criteria:** Players can practice putting into all 3 cups on the Clubhouse practice green using VR hand controllers, Desktop mouse swing, Mobile touch swipe, or Mobile physical phone swing with satisfying physics and audio feedback.

---

## Phase 3 — Multiplayer Round Loop & First Built-in 9-Hole Course

Turn the physics and Lobby foundation into a complete playable multiplayer mini-golf match.

- [x] Implement `src/game/scorecard.ts` and `src/game/match-controller.ts`:
  - Solo mode (offline, instant hole progression, personal best tracking in `localStorage`).
  - Multiplayer **Simultaneous** mode (local ball authority + `transient` live ball streaming + `ordered` resting state & score commits).
  - Multiplayer **Turn-Based** mode (honor order — furthest from cup putts next, spectate active player, turn timer / skip option).
  - Optional **Ball-to-Ball Collisions** toggle in room settings (turn-based multi-ball transaction + simultaneous broadcaster collision resolution).
  - Stroke cap (default `par + 5`), hole transition summary, final course podium/scorecard, and "Return to Clubhouse" / "Play Again" flow.
- [x] Implement deterministic animated obstacles (`rotating_windmill`, `sliding_gate`, `pendulum_blocker`) driven by `room.now() - match.startTimeMs`.
- [x] Implement in-game HUD (`src/ui/dom-ui.ts` & `src/ui/vr-panels.ts`): hole info, par/strokes, live multiplayer scorecard, quick reset-to-ball, aerial hole preview, voice mute/participants bar, VR wrist/pause menu.
- [x] Author first complete built-in 9-hole course (`src/course/builtin/courses/coastal-breeze.ts`): showcasing modular straights/bends/ramps, smooth banked spline holes, sculpted sloped greens, sand/water hazards, boost pads, and a windmill hole.
- [x] Write Jest tests in `test/game/` and `test/multiplayer/` covering turn order, simultaneous scoring convergence, OOB penalty accounting, and broadcaster failover.

**Exit Criteria:** A group of friends across VR, desktop, and mobile can connect in the Clubhouse, configure Turn-Based or Simultaneous rules (with or without ball collisions), play all 9 holes together with spatial voice chat, and view final scores.

---

## Phase 4 — Collaborative Hybrid 3D Course Designer & Custom Course Sharing

Build the in-app 3D Course Designer supporting both snap-together modular pieces and arbitrary shapes, curves, and elevation tools, with **collaborative multiplayer editing** and **drop-ball-anywhere playtest**.

- [x] Implement `src/designer/editor-state.ts`: tool modes, selection state, grid/angle snap settings, full **Undo / Redo** command history, hole list management (add/duplicate/reorder/delete holes, par, course metadata, environment themes), and live quality/craft validation (tee, cup, upward playable normals, spline pinch check, JSON size budget).
- [x] Implement `src/designer/piece-palette.ts`: modular piece library with **automatic socket-to-socket magnetic snapping** (matching exact position, yaw, elevation, width — including exact octagon apothems for stitched continuous mitered rails) + live 3D ghost/selection preview.
- [x] Implement `src/designer/shape-tools.ts`:
  - **Spline Fairway Tool:** create & edit curved splines, add/insert/delete 3D control points (`X/Y/Z`), adjust width, banking angle, surface material, and per-segment bumpers.
  - **Arbitrary Polygon, Flush Overlays & Elevation Tool:** create & edit custom polygon fairways/islands, flush `thickness: 0` sand/ice/boost surface patches (zero raised lip!), toggle per-edge bumpers, and sculpt smooth domes/cones/plateaus with elevation nodes.
- [x] Implement `src/designer/gizmos.ts`: interactive 3D viewport picking, ground-plane dragging, selection highlights, socket markers, obstacle placement (bumpers, pillars, boost pads, live-animated windmills/sliding gates/pendulums), environment themes/water controls, and decorative props.
- [x] Implement instant one-click live putting playtest right inside the editor (`src/main.ts` + `src/ui/designer-ui.ts`) with **Drop Ball Anywhere** practice placement (click/tap any surface or VR over-the-shoulder drop) so builders can test any ramp, bank shot, or obstacle immediately.
- [x] Implement `src/course/storage.ts`: `localStorage` custom course library + auto-save draft recovery + `.puttputt.json` file export/import, wired into the Solo & Multiplayer course catalog.
- [x] Wire **Collaborative Multiplayer Course Designer** (`state.ordered.designer`) and **Custom Course Launch** (`state.ordered.course.customPayload` + `courseHash`) into Lobby room sync so friends can build courses together in real time (with spatial voice & simultaneous live playtesting!) and launch matches on their custom creations with zero external uploads.
- [x] Write Jest tests for modular socket snapping, spline/polygon/elevation editing, undo/redo stack, quality validation, JSON import/export, and collaborative Lobby designer & custom course sync.

**Exit Criteria:** A player can enter the Course Designer from the Main Menu, build a multi-hole course mixing modular pieces + custom curves/polygons/elevation + obstacles, playtest it immediately, export/save it locally, and host a multiplayer Lobby room where friends automatically receive and play the custom course.

---

## Phase 5 — Polish, PWA Hardening & Additional Content

- [x] **Playtest QA & Ergonomics Polish:**
  - [x] VR world-space Clubhouse Board full parity (solo/room course picker, Start Round, Open Rooms, voice, handedness, Exit VR), left/right handedness swap, VR head/spatial-audio world-pose fix, and floating 3D VR Scorecard & Podium.
  - [x] Speed-dependent fairway rolling friction (full braking at high speed smoothly easing into true rolling glide at low speed).
  - [x] Proximity avatar opacity fade (`0.55–1.35 m`) so players never block each other's view.
  - [x] Live post-finish Spectate camera (Follow Ball & Panoramic Hole View + player switcher + VR wrist `Watch <Player>` snap).
  - [x] Seamless player-leave continuation (peer departure pruning, broadcaster failover, turn-based auto handoff, non-host exit isolation, and fixed Scorecard close button).
  - [x] Continuous upward mobile touch-swipe putt model (speed & angle, zero mid-gesture DOM teardown) + keyed incremental DOM morphing (`src/ui/dom-morph.ts`) with delegated events and deduplicated spatial voice UI notifications.
  - [x] Quick **Ball Color** swatch picker across Clubhouse, Solo, Multiplayer Room, Settings, and 3D VR Clubhouse Board (live-synced to peers & saved in `localStorage`).
  - [x] Smooth 500 ms aiming-only camera occlusion fade (`src/scene/camera-occlusion.ts`) for blocking structures & elevated greens above the ball, with a toggle in Settings.
  - [x] One-click **Save to My Courses** button (with hash-based Saved/Update detection) across Active Room, Scorecard, Hole Summary, Podium, and 3D VR Scorecard so friends can save shared custom courses to `localStorage`.
  - [x] **Advanced Course Designer Authoring:** point-by-point polygon drawing with easy quadratic curve edges & corner rounding (`curveControl`), self-joining shapes with automatic interior dividing-wall suppression, hole-wide elevation sculpting directly on existing pieces/splines/polygons (`HoleDefinition.elevationNodes`) with subdivided side skirts and independent **Sculpt Green** / **Sculpt Island** targets, unified island lawn + flared coastal rock cliff + **Cliff Land / Mesa** plateaus, per-polygon **Water Trap** and **Ice Sheet** basin fills (`fillMaterial` / `fillElevation`), guided 3D spline profiles (**Half-Pipe**, **Pipe / Tube**, **Pipe Hole** with automatic floor cutout & tunnel portals, **Cliff Ledge**, and terrain-aware **Walkway** with auto stairs, railings, ground supports, and flush ground paths/rock borders), compact obstacle ramps & bounceable rocks (`wedge_ramp`, `bank_ramp`, `bounce_rock`, `dome_bump`), two-point **Remove Wall** / **Add Wall Back** perimeter editing (`HoleDefinition.wallOpenings`), and ambient weather (`snow`) + themed props (`snow_pine`, `mesa_pillar`).
- [x] Author two additional themed 9-hole official built-in courses (*Alpine Peaks* with snow-covered ground, falling snow, glacier ice ponds, elevated meltwater hazards, and bobsled half-pipe/tube chutes; and *Sunset Canyon* with terracotta mesa terrain, stepped sandstone spires, multi-tier cliff drops, canyon bridges, and sandstone sluices) auto-discovered from `courses/official/`.
- [ ] Expand player customization in the Clubhouse (ball patterns/trails, avatar visor/hat accents, saved in `localStorage` and synced via `state.eventual.players`).
- [ ] Tune VR comfort & performance pass: verify 90 fps draw-call budgets, shadow frustum tightening, WebXR controller grip ergonomics, and stereo UI legibility.
- [ ] Harden PWA offline caching (`public/sw.js` precaching + versioned cache busting, install prompt, mobile landscape/portrait safe-area insets, wake-lock during phone motion putting).
- [ ] End-to-end QA checklist across Desktop (Chrome/Firefox), Mobile (iOS Safari + Android Chrome Touch & Motion), and WebXR (Meta Quest Browser / WebXR Emulator).
