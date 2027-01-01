# PuttPutt

**[▶ Play PuttPutt Online](https://puttputt.serializer.ca/)**

A multiplayer 3D mini-golf web game built with TypeScript, Three.js, WebXR, and [Lobby](https://lobby.serializer.ca/).

Play together in VR with hand controllers, on desktop with a real-time mouse swing, or on mobile with continuous touch swipes or physical phone-swing motion controls — complete with 3D spatial voice chat, a 3D Clubhouse main menu with a live practice green, and a collaborative hybrid 3D Course Designer.

## Key Features

- **Cross-Platform Physical Putting**
  - **VR (WebXR):** Hold a 3D putter in either your right or left hand and swing naturally at 90 fps with swept club-ball collision, impact haptics, off-hand wrist menu, floating 3D scorecard, and configurable smooth-walk or teleport locomotion.
  - **Desktop (Mouse):** Direct mouse-driven swing mechanics where swing speed, path, and clubface control replicate the skill ceiling of VR putting, plus smooth aiming-mode camera occlusion fade so tall structures (like windmills or elevated greens) never block your shot.
  - **Mobile (Touch & Motion):** Swing with a continuous upward touch swipe from the Putt pad *or* hold your phone at arm's length facing up as a "magic window" looking down at the green and your putter, swinging physically using the accelerometer and gyroscope.
- **Multiplayer & Spatial Voice via Lobby**
  - Powered by `https://lobby.serializer.ca/` (`p2p_only` / `relayed` WebRTC rooms — no custom game backend required).
  - **3D Spatial Voice Chat:** Hear friends from their real position and direction in the 3D clubhouse and out on the course via Lobby's `room.voice`.
  - **Flexible Rules & Spectating:** Host-configurable **Turn-Based** or **Simultaneous** play, optional **ball-to-ball collisions**, customizable **ball colors**, proximity avatar fading (so friends standing close never block your view), live **post-finish spectate camera** (Follow Ball & Hole View), and seamless continuation if a player leaves mid-round.
  - **Offline-First Solo Mode:** Practice, play built-in or custom courses, and use the Course Designer without signing in.
- **3D Clubhouse Main Menu**
  - Hang out on an interactive low-poly clubhouse & practice putting green with your friends before starting a round.
  - Incremental DOM-morphed 2D overlay menus on desktop/mobile and full-parity world-space interactive 3D panels in WebXR.
- **Collaborative Hybrid 3D Course Designer**
  - Combine **snap-together modular course pieces** (straights, bends, curved ramps, bridges, cup greens) with **freeform 3D splines, arbitrary polygon shapes, auto-joining bumpers, live junction solver, and elevation/banking tools**, plus placeable animated obstacles and props.
  - **Build together in multiplayer rooms**, drop your ball anywhere to playtest, export/import `.puttputt.json` files, sync custom courses automatically over Lobby room state, and let friends save shared maps directly to their own library with one click (**Save to My Courses**).
- **Installable PWA & Static Deployment**
  - Bundled as static assets and deployed via GitHub Actions to GitHub Pages (mirroring the `voice` project's build pipeline).

## Documentation

| Document | Purpose |
| :--- | :--- |
| [AGENTS.md](AGENTS.md) | Engineering rules, conventions, invariants, and workflow for coding agents |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Module layout, Three.js/WebXR rendering pipeline, Clubhouse UI architecture, and build/CI setup |
| [docs/CONTROLS_AND_PHYSICS.md](docs/CONTROLS_AND_PHYSICS.md) | Deterministic mini-golf physics engine, putter impact model, and VR / Mouse / Touch / Motion controls |
| [docs/COURSE_FORMAT.md](docs/COURSE_FORMAT.md) | Hybrid course JSON schema, geometry compiler, modular + freeform authoring, screenshots, AI analysis, and course design guidelines |
| [docs/AI.md](docs/AI.md) | Headless AI Course Analyzer, route solver, skill simulation, and live bot shot planning |
| [docs/MULTIPLAYER.md](docs/MULTIPLAYER.md) | Lobby authentication, room lifecycle, shared state tiers, ball sync, and 3D spatial voice chat |
| [docs/PLAN.md](docs/PLAN.md) | Phased implementation roadmap, milestones, and acceptance criteria |

## Development Workflow

Requires Node.js >= 22.

```bash
npm install
npm run build      # Bundles dist/ via Rollup + copies public/ static & PWA assets
npm run serve      # Serves dist/ locally (HTTPS option for WebXR & DeviceMotion on phones)
npm run dev        # Rollup watch mode
npm test           # Runs Jest unit & simulation tests (headless, no WebGL required)
npm run lint       # Runs ESLint
npm run format     # Formats src/ and test/ with Prettier
npm run render -- <course> --hole 1 --out hole1.png  # Renders any hole/angle to PNG
npm run screenshots                                  # Regenerates changed built-in course thumbnails
npm run analyze -- <course>                          # Runs headless AI route, par & risk/reward analysis
```

### Featuring Custom Courses

To include a course created in the in-game Course Designer as a built-in course, export it (`.puttputt.json`) and drop the file into [`courses/`](courses/README.md). The build, test, and lint scripts automatically detect all `*.json` files in `courses/`, validate and compile every hole, and register them in the built-in catalog.

## License

See [LICENSE](LICENSE).
