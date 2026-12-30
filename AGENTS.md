# AGENTS.md — Instructions for Coding Agents

This file defines the architectural invariants, coding standards, testing expectations, and workflow rules for working on **PuttPutt**. Read the relevant design docs before making structural changes.

## Authoritative Design Docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Module boundaries, Three.js/WebXR scene pipeline, dual 2D/3D UI store, build & Pages deploy setup.
- [docs/CONTROLS_AND_PHYSICS.md](docs/CONTROLS_AND_PHYSICS.md) — Fixed-timestep physics engine, putter strike model, VR/Mouse/Touch/Accelerometer inputs.
- [docs/COURSE_FORMAT.md](docs/COURSE_FORMAT.md) — Versioned `CourseDefinition` JSON format, hybrid modular + spline/polygon geometry compiler.
- [docs/MULTIPLAYER.md](docs/MULTIPLAYER.md) — Lobby SDK usage (`https://lobby.serializer.ca/`), `room.state` schema, consistency tiers, spatial voice.
- [docs/AI.md](docs/AI.md) — Headless AI Course Analyzer, geodesic navigation, multi-stroke solver, risk-aware bot routing, 4-tier live bot shot planning, and thinking budgets.
- [docs/PLAN.md](docs/PLAN.md) — Phased roadmap and progress checklist. **Keep checkboxes and milestone notes updated as work lands.**

## Core Invariants (Do Not Violate)

1. **Deterministic, Headless-Testable Core Logic**
   - Physics (`src/physics/`), course geometry compilation (`src/course/`), AI analysis/planning (`src/ai/`), game rules/scoring (`src/game/`), and multiplayer state reducers (`src/multiplayer/`) MUST NOT depend on `window`, DOM, WebGL, or `THREE.WebGLRenderer`.
   - Pure math/geometry modules may use `three` math primitives (`Vector3`, `Quaternion`, `Matrix4`, `BufferGeometry`) only if they run cleanly in Node/Jest without a DOM or WebGL context.
   - Always write deterministic Jest tests for physics edge cases (slopes, bounces, cup lip-out/capture, OOB, ball-ball collisions), course compilation, and multiplayer state synchronization.

2. **Unified Course Pipeline**
   - The Main Menu Clubhouse, built-in courses, and Course Designer creations MUST all compile through the same `CourseDefinition` → mesh + collider pipeline. Do not hand-code one-off physics collisions for individual holes or the clubhouse.

3. **Unified Physical Putter Model**
   - VR controllers, desktop mouse swing, mobile touch swipe, and mobile accelerometer/gyroscope swing MUST all drive the same physical `PutterState` / swing impulse model (`src/input/` → `src/physics/`). Do not build a separate "arcade power bar" physics path for desktop/mobile.

4. **VR Performance Budget (90 fps on Standalone Headsets)**
   - Keep stylized low-poly geometry lean (`MeshStandardMaterial` / `MeshLambertMaterial` with flat shading, vertex colors or small palettes, merged static hole geometry, `InstancedMesh` for repeated props like trees/rocks/fences).
   - Avoid per-frame heap allocations (`new THREE.Vector3()`, array clones, closure allocations) inside `requestAnimationFrame` / `xr.setAnimationLoop` and physics step loops; reuse scratch vectors/quaternions.
   - Keep draw calls low (< 80 per hole ideally) and shadow map sizes modest (e.g., 1024–2048 directional shadow map tightly fitted to the active hole).

5. **Offline-First & Graceful Lobby Degradation**
   - Solo play, the 3D Clubhouse practice green, and the Course Designer MUST work with zero network connection and without authenticating with Lobby.
   - Load Lobby SDK (`https://lobby.serializer.ca/lobby.min.js`) gracefully so offline launches still boot into Solo/Designer mode cleanly.
   - Never assume microphone permission is granted; support `receiveOnly: true` spatial voice listening and silent play.

6. **Lobby Consistency Discipline**
   - Use `state.ordered.*` for authoritative match flow (room rules, course selection, turn index, scores, Turn-Based+Collisions `committedBalls`, hole/match resets, shared designer edits, shot replay broadcasts).
   - Use `state.eventual.*` for owner-keyed player metadata (alias, avatar/ball customization, ready flag), low-latency deterministic `puttEvents` (ordered locally by `obstacleTimeSec` and scoped by `matchId`/`holeIndex`), and owner-only `committedBalls` commits (Simultaneous mode, Clubhouse, and Turn-Based with collisions off).
   - Use `state.transient.*` ONLY for high-frequency ephemeral poses (avatar head/hand/putter transforms). Never put scores or course definitions in `transient`.

7. **Dual UI Without Logic Duplication**
   - Desktop/Mobile render crisp HTML/CSS overlays; WebXR renders interactive 3D world-space panels.
   - Both views MUST bind to the same framework-free UI state store (`src/ui/store.ts`) and dispatch the same actions. Never put game or Lobby business logic directly inside DOM event handlers or 3D panel meshes.

## Build, Toolchain & Code Style

Mirror the [voice](https://github.com/flackr/voice) project conventions:

- **TypeScript:** `strict: true`, ESM (`"type": "module"`), `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `rewriteRelativeImportExtensions: true`.
- **Bundler:** Rollup (`rollup.config.js`) bundling `src/main.ts` into `dist/` + copying `public/` static and PWA assets. Use `@rollup/plugin-node-resolve` (and `@rollup/plugin-commonjs` if needed) to bundle `three` cleanly into static output for GitHub Pages.
- **Testing:** Jest (`ts-jest` ESM preset) run via `npm test`.
- **Linting & Formatting:** ESLint 9 flat config (`eslint.config.mjs`) + Prettier (`.prettierrc`: `semi: true`, `singleQuote: true`, `tabWidth: 2`, `trailingComma: 'es5'`).
- **CI/CD:** GitHub Actions (`.github/workflows/deploy.yml`) runs `npm ci`, `npm run lint`, `npm test`, `npm run build`, adds `dist/.nojekyll`, and deploys `dist/` to GitHub Pages.

## Visual Verification & CLI Course Render Tool

Use the built-in headless WebGL render CLI (`scripts/render-course.mjs`, invoked via `npm run render`) to inspect geometry, water/waterfalls, materials, lighting, and course-layout changes visually before completing visual tasks:

```bash
# Render a course's featured showcase hole from its optimal/featured viewing position:
npm run render -- coastal-breeze --out /tmp/coastal.png

# Render a specific 1-based hole from a course JSON file or built-in course ID:
npm run render -- courses/official/alpine-peaks.puttputt.json --hole 4 --out /tmp/alpine-h4.png

# Render from a custom camera position and angle (or --target x,y,z):
npm run render -- path/to/course.json --hole 1 --pos -2.8,2.2,-1.2 --yaw -52 --pitch -18 --out /tmp/angle.png
npm run render -- path/to/course.json --hole 1 --pos -2.8,2.2,-1.2 --target 2.2,0.7,-4.8 --out /tmp/lookat.png
```

- Supported flags: `--course <path-or-id>`, `--hole <1..N>`, `--out <file.png>`, `--pos <x,y,z>`, `--yaw <deg>` (`0` = `-Z`, `+90` = `-X`), `--pitch <deg>` (negative looks down), `--target <x,y,z>`, `--width <px>`, `--height <px>`, `--time <sec>`, `--chrome <path>`.
- Always render from multiple angles (e.g., overview + close-up front/side views) when modifying course compilation, terrain carving, waterfalls, props, or shaders, and inspect the resulting PNGs directly.

## Verification Checklist Before Completing Any Task

1. Run `npm run lint` — zero errors or warnings.
2. Run `npm test` — all tests pass.
3. Run `npm run build` — clean production bundle in `dist/`.
4. When implementing visual, WebXR, or input changes, render affected holes with `npm run render` from relevant angles to verify the visual appearance and document manual verification steps (Desktop browser, mobile viewport/sensors, WebXR emulator or headset).
5. Update `docs/PLAN.md` checkboxes and relevant design docs if schemas or module boundaries changed.
