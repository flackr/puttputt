# AI Course Analyzer & Playable Bots

This document describes PuttPutt's headless AI architecture (`src/ai/`): the physical simulator, geodesic field, multi-stroke route solver, Course Designer analyzer, risk-aware bot route selection, 4-tier live bot shot planning pipeline, thinking/compute budgets, and pacing controller.

---

## 1. Design Goals & Core Invariants

1. **Unified Physics & Unified Putter Model**
   - Every AI rollout runs through the exact same compiled hole BVH (`compileHole`), deterministic `PhysicsWorld`, moving-obstacle kinematics, and `resolvePutterImpact` strike model used by human players (`src/ai/simulator.ts` → `src/physics/`).
   - AI shots are represented as `AiShotSpec` (`aimYawRad`, `clubSpeed`, `releaseTimeSec`, optional `needsTiming` / `timingPeriodSec`, optional `recommendReset`) — never synthetic velocity shortcuts.
2. **100% Headless & Worker-Offloaded**
   - `src/ai/` has zero DOM/WebGL dependencies so both Course Analysis and Bot Planning run deterministically in Node/Jest (`npm test`), in the CLI (`scripts/analyze-course.mjs`), and off the main render thread in a dedicated Web Worker (`dist/ai-worker.min.js`) to keep VR at 90 fps.
3. **Host-Authoritative Bots in Multiplayer, Shared Core in Solo**
   - Bots can be added or removed at any time in both Offline Solo and Multiplayer rooms.
   - In Multiplayer, the room Host's AI worker plans shots and emits standard `PuttEvent`s (`kind: 'putt'` or `kind: 'reset'`) and ball commits (`commitBallAndScore`), so every peer simulates bots deterministically without running its own AI solver. Bots never appear in the Clubhouse practice green and are never elected room host.

---

## 2. Module Map (`src/ai/`)

| File | Responsibility |
| --- | --- |
| `types.ts` | Skill tier profiles (`pro`, `average`, `beginner`), `AiShotSpec`, `AiShotOutcome`, `AiHoleAnalysis`, diagnostics, and OOB hotspot types. |
| `simulator.ts` | `HoleSimulator`: wraps compiled hole geometry + `PhysicsWorld` + `HoleGeodesicField` for fast `120 Hz` search rollouts and exact `240 Hz` verification rollouts, including riding moving platforms and detecting nearby dynamic obstacles. |
| `geodesic.ts` | `HoleGeodesicField`: builds a 3D surface-aware walkable/rollable navigation graph over compiled turf triangles, computes cup geodesic distance, string-pulled line-of-sight waypoints, elevation/friction profiles, and wall-reflection bank-shot angles. |
| `solver.ts` | Multi-stroke beam search (`discoverHoleSolutionsStepwise`, `discoverLocalSolutionsStepwise`), single-shot refinement (`refineSingleShot`), fast route-rejoin & advancement (`solveRouteRejoinShot`), route polyline indexing (`indexSolutionPath`), and 1-stroke geodesic recovery (`solveRecoveryShotWithOutcome`). |
| `analyzer.ts` | Topological route clustering (`clusterDiscoveredSolutions`), Monte Carlo skill evaluations (`evaluateRouteForSkill`), OOB exit hotspot clustering, par/difficulty recommendations, and course diagnostics. |
| `bot-roster.ts` | Bot identities (`bot-*`), skill-based aliases (`GreenBot`, `ParBot`, `ProBot`, numbered on duplicates), and automatic unused ball-color/pattern selection. |
| `bot-planner.ts` | `BotHolePlanner`: caches up to 2 holes (active + pre-warmed next hole), time-sliced route discovery + risk-aware route ranking, shared off-route local escape cache, and the 4-tier live shot planner. |
| `bot-controller.ts` | `BotMatchController`: realistic per-mode pacing (`surveying` → `awaiting_plan` → `lining_up` → `swinging` → `rolling` → `post_shot_pause`), simultaneous tee-off staggering, per-obstacle phase waiting, disturbance aborts, prior-lie reset stack, and 3D avatar poses. |
| `worker.ts` / `worker-client.ts` | Dedicated Web Worker entry (`dist/ai-worker.min.js`) and typed main-thread RPC clients (`AiAnalyzerWorkerClient`, `AiBotWorkerClient`). |
| `playback.ts` | Designer route replay controller (animating discovered routes with a live swinging avatar). |

---

## 3. Course Discovery & Analysis Pipeline

### 3.1 Geodesic Navigation Field (`geodesic.ts`)
Before searching shots, `HoleSimulator` builds a `HoleGeodesicField` over all compiled rollable floor triangles:
- Computes shortest surface-connected distance from every reachable cell to the nearest cup (respecting walls, curbs, drops, and multi-tier elevation changes).
- Provides `sampleLineOfSightWaypoint(pos)` (string-pulled apex around corners), `samplePathElevationProfile(a, b)` (path length, net rise, crest `maxRise`, and average surface friction for physics-based club-speed estimation), and `findBankShotYaws(from, target)` (ray-reflected bank angles off nearby bumper/wall triangles).

### 3.2 Time-Sliced Multi-Stroke Beam Search (`solver.ts`)
`discoverHoleSolutionsStepwise` runs a resumable generator yielding every `~25 ms` so live bot queries never stall behind background work:
1. **Candidate generation per frontier state:** Combines direct cup aim, line-of-sight waypoints, bank-shot reflections, elevation/jump power brackets, radial corridor exploration fans, and moving-obstacle timing phases (only when a shot actually intersects or passes near a dynamic obstacle).
2. **Short-putt finisher & local refinement:** Near-misses are refined at exact `240 Hz` (`refineSingleShot`) to turn lip-outs and close misses into verified sinks.
3. **Novelty-preserving frontier selection:** Keeps both lowest-geodesic states and spatially/corridor-diverse states so multi-path holes (shortcuts, upper/lower decks, jump vs. safe layup) are discovered.
4. **Automatic escalation:** If `fast` fails to find a solution on a complex hole, it automatically escalates to `standard` (or `standard` → `deep` in the Course Analyzer).
5. **Exact `240 Hz` verification & timing annotation:** Every discovered solution is re-verified at `240 Hz`, tagged with `reachedCup: boolean`, and each stroke is individually tested (`isShotTimingSensitive`) against only the specific moving obstacle(s) near its trajectory (`timingPeriodSec`).

### 3.3 Risk-Aware Route Evaluation (`analyzer.ts` & `bot-planner.ts`)
- Discovered solutions are clustered into distinct topological archetypes (`clusterDiscoveredSolutions`), explicitly preserving safer `+1`-stroke layups along the same corridor when the lowest-stroke line is high-risk.
- Each clustered route is evaluated under each skill tier's Gaussian aim, speed, and timing noise (`AI_SKILL_PROFILES`: `pro`, `average`, `beginner`) using Common Random Numbers (`evaluateRouteForSkill`, `BOT_ROUTE_EVAL_ROLLOUTS = 6` for live bots).
- Routes are ranked per skill tier (`rankRiskAwareBotRoutes` / `scoreBotRouteForSkill`) by:

  $$\text{score} = \mathbb{E}[\text{strokes}] + w_{\text{oob}} \cdot P(\text{OOB}) + w_{\text{fail}} \cdot (1 - P(\text{complete}))$$

  with stricter OOB and failure penalties for `average` and `beginner` bots (`pro`: `0.35 / 1.5`, `average`: `0.9 / 2.5`, `beginner`: `1.6 / 3.5`), so bots avoid suicidal low-stroke shortcuts when a reliable layup has a better expected score.

---

## 4. Live Bot 4-Tier Shot Planning Strategy

When a bot is ready to putt from `params.position`, `BotHolePlanner` and `worker.ts` execute a **4-tier decision pipeline** designed to balance shot quality, route discovery, and snappy responsiveness:

```mermaid
flowchart TD
    Start["Bot requests shot plan from live lie"] --> T1["Tier 1: Exact Cached Stroke-Start Hit\n(tee routes + cached local routes, verified at live lie)"]
    T1 -- "Verified hit" --> Out["Apply skill noise & execute putt"]
    T1 -- "Miss" --> T2["Tier 2: Fast Route-Rejoin & 1-Stroke Recovery\n(solveRouteRejoinShot + solveRecoveryShotWithOutcome)"]
    T2 -- "Direct sink" --> Out
    T2 -- "Near a known route &\nsolid progress / rejoin" --> Out
    T2 -- "Far off all routes (>1.8m, no cup LOS)\nOR no solid 1-stroke progress" --> T3["Tier 3: Time-Bounded Local Route Discovery\n(worker: 750ms search / 1100ms deadline)"]
    T3 -- "Found verified cup route\n<= rejoin strokes (or needed escape)" --> Cache["Cache in localRoutes"] --> Out
    T3 -- "Timed out or no better route,\nbut Tier 2 had viable fallback" --> Fallback["Use Tier 2 route-rejoin / recovery shot"] --> Out
    T3 -- "Timed out / failed AND\nno viable Tier 2 fallback (off-tee)" --> T4["Tier 4: recommendReset = true\n(+1 stroke reset to prior putting lie)"]
```

### Tier 1 — Exact Cached Stroke-Start Match (`findMatchingCachedShot`)
- Checks the bot's risk-ranked tee routes and the hole's shared `localRoutes` cache (up to 24 off-route solutions discovered by any bot on the hole).
- If the bot is retrying from the tee after an earlier OOB (`strokeIndex >= 2`), automatically prioritizes strictly lower-OOB routes so it adapts instead of repeating a risky opening line.
- For short clear-LOS putts (`directDist <= 2.0 m`), shrinks match tolerance to `min(0.04, directDist * 0.12)` so a bot standing slightly past or opposite the cup aims straight in rather than reusing an opposite-side tap-in.
- Every matched shot is checked with `verifyCachedShot` from the **actual** ball position (rejecting OOB, stalls, non-sinking offset final cup shots, and knife-edge offset shots whose `±1°` aim perturbations immediately go OOB).

### Tier 2 — Fast Route-Rejoin & Progress + 1-Stroke Geodesic Recovery
- **Route-Rejoin & Advancement (`solveRouteRejoinShot`, `110 ms` budget):**
  - Every discovered route's `240 Hz` polyline is lazily indexed once (`indexSolutionPath`, `~0.42 m` spacing, preserving every cached stroke start `seg[0]`).
  - Projects the ball onto known routes (weighting vertical delta `dy * 2.2` so multi-tier bridges/underpasses don't cross-match) and aims elevation-compensated putts at:
    1. Farthest line-of-sight waypoints ahead on the route (maximizing single-putt progress),
    2. Upcoming cached stroke-start points (`seg[0]`, turning the *next* stroke into an instant Tier 1 cache hit),
    3. Intermediate waypoints (safer advances over ridges/hills),
    4. Nearest rejoin point + bank-shot reflections when blocked by a corner.
  - Scores each simulated landing lie by furthest safe forward progress along a known route, explicitly penalizing/rejecting backward slides down slopes (`endGeodesicDist > startGeo + 0.75` or same-route backtracking) and estimating `estimatedTotalStrokes` (`1 + remainingRouteStrokes`).
- **1-Stroke Geodesic Recovery (`solveRecoveryShotWithOutcome`, `75 ms` if rejoin already succeeded, else `180 ms`):**
  - Evaluates direct cup/LOS putts, 2-step side-slope break correction, bank angles, obstacle phase probes, and radial wall-escape sweeps.
  - Takes a direct sink immediately, or overrides route-rejoin if geodesic recovery finishes right next to the cup or beats rejoin by `> 0.85 m` in geodesic distance.
- **Fast exit when near a route:** If the bot is within `1.8 m` of a known route (or has clear cup LOS) and Tier 2 found solid forward progress/rejoin, the plan returns immediately without invoking Tier 3.

### Tier 3 — Time-Bounded Off-Route Local Discovery (`discoverLocalSolutionsStepwise`)
- Runs whenever **either**:
  - The bot is genuinely far off all known routes (`> 1.8 m` and no cup LOS) — ensuring bots don't overlook a shorter/cleaner new route on an unexplored wing of the hole, **or**
  - Tier 2 failed to find a solid forward/rejoin putt (e.g., trapped behind a divider wall or inside an alcove).
- Executes a compact 4-stroke beam search (`beamWidth = 4`, stopping on the first verified cup solution; progress fallbacks must make real forward geodesic progress `gain >= minGain && moved >= 0.3`).
- Successful discoveries are cached in `localRoutes` so any other bot landing in the same region gets an instant Tier 1 hit.
- **Override rule (`shouldPreferLocalSolution`):**
  - When Tier 2 already produced a clean route-rejoin (`rejoinedRoute = true`), Tier 3 only overrides it if local discovery finishes in time with a **verified cup-sinking route (`reachedCup === true`)** whose stroke count is `<= rejoinEstimatedStrokes`.
  - If local discovery times out or finds nothing better, the bot seamlessly executes its already-computed Tier 2 route-rejoin/recovery shot with zero penalty.

### Tier 4 — Stuck-Bot Reset Fallback (`recommendReset`)
- If an off-tee bot (`strokeIndex > 0`) has **no viable Tier 2 fallback** (`hasViableFallback = false`) AND Tier 3 fails to find an escape or hits its thinking deadline, the planner flags `shot.recommendReset = true`.
- `BotMatchController` pops the bot's stack of stationary prior putting lies (`priorSafePositions`, seeded with the tee and pushed on each non-riding putt) until finding a spot `> 0.15 m` away, then fires `onReset` (+1 stroke penalty, `kind: 'reset'` `PuttEvent`) — returning the bot to a known-good position (typically a Tier 1 cache hit!) instead of endlessly bouncing into a trap.
- Once the stack is exhausted (e.g., back on the tee), `recommendReset` is ignored so the bot can never enter a reset loop.

---

## 5. Thinking Budgets, Worker Scheduling & Pacing

| Budget / Limit | Value | Purpose |
| --- | --- | --- |
| Worker slice quantum | `25 ms` | Keeps the AI worker responsive to incoming `plan_bot_shot` messages during background solves and prewarms. |
| Background hole pre-solve cap (bots) | `6,000 ms` active compute | Bounds CPU work on unsolvable custom holes (65% pass 1 + remaining for escalation); Course Designer Analyzer remains uncapped. |
| Pre-warmed hole cache | `2` holes (`MAX_CACHED_HOLES`) | Holds active hole + pre-warmed next hole so transitions are usually instant. |
| Tier 2 route-rejoin budget | `110 ms` (min 6 candidates) | Fast off-line/mid-route progress along known paths. |
| Tier 2 geodesic recovery budget | `75 ms` (with rejoin) / `180 ms` (without) | Fast direct sinks, slope correction, and wall banks. |
| Tier 3 local discovery search cap | `750 ms` (worker) / `1,500 ms` (sync API) | Bounds per-bucket multi-stroke off-route search. |
| Tier 3 per-request worker deadline | `1,100 ms` (`flushExpiredLocalDiscoveryWaiters`) | Prevents queued bots from stalling behind another bot's local search; expired waiters immediately fall back to Tier 2 (or Tier 4 reset). |
| Lineup wait crediting | `max(0.35 s, rawLineup - planWaitSec)` | Subtracts `awaiting_plan` thinking time from `lining_up` delay so computation never stacks on top of natural pacing pauses. |

### Worker Priority Order (`src/ai/worker.ts`)
1. **Flush expired local-discovery waiters** (`now >= deadlineMs`).
2. **Priority 1:** Advance pending on-demand local discovery slices (`pendingLocalDiscoveries`).
3. **Priority 2:** Advance background route discovery + risk evaluation for the active hole (`activeSolveKey`).
4. **Priority 3:** Compile and pre-warm the upcoming hole (`prewarmPending`).

### Realistic Pacing & Safety Guards (`src/ai/bot-controller.ts`)
- **Simultaneous opening stagger & tee yielding:** Bots stagger opening putts by skill/index and politely yield the tee for `~1.6 s` when Ball Collisions is enabled and another player/bot just teed off.
- **Per-obstacle timing wait:** Bots only wait for animation phase alignment when `shot.needsTiming === true`, using that specific obstacle's `timingPeriodSec` (never waiting on unrelated animations elsewhere on the hole).
- **Ball disturbance abort:** While in `awaiting_plan`, `lining_up`, or `swinging`, if another player's ball bumps, moves (`> 3 cm`), or knocks the bot's ball into the cup, the pending plan/swing/reset is immediately aborted and the bot re-surveys from its new live lie.
