# Controls & Physics Specification

PuttPutt's defining gameplay goal is that **putting feels physically grounded and skill-based on every platform** — whether swinging a WebXR controller, a desktop mouse, a mobile touch swipe, or a physical phone.

---

## 1. Unified Physical Putter Model

Rather than building a separate "power bar + arrow" minigame for desktop and mobile, **all four input methods drive the same physical `PutterHead` state**:

```ts
export interface PutterHeadState {
  active: boolean;           // Whether the putter can strike the ball (armed / gripped)
  position: Vec3;            // World-space center of putter face (meters)
  previousPosition: Vec3;    // Position at previous physics tick
  velocity: Vec3;            // Filtered linear velocity of clubhead (m/s)
  faceNormal: Vec3;          // Unit vector pointing out of the striking face
  orientation: Quat;         // Full 3D putter orientation (for rendering & sweet-spot offset)
  angularVelocity: Vec3;     // Twist rate around shaft (optional face-rotation spin)
}
```

### Putter-Ball Strike Resolution (`src/physics/putter-impact.ts`)
1. During each fixed physics substep (`dt = 1 / 240` s), we sweep the putter head's oriented bounding box (OBB) from `previousPosition` to `position` against the player's resting (or moving, if allowed) ball sphere.
2. **Debounce / Stroke Lock:** Once a valid strike occurs, the putter enters a short strike cooldown (~350 ms) and cannot re-strike the ball until the ball comes to rest (preventing accidental double-taps on follow-through).
3. **Impact Calculation:**
   - Compute clubhead velocity along the striking face normal: `vNormal = dot(putterVelocity, faceNormal)`.
   - Only strike if `vNormal > MIN_STRIKE_SPEED` (e.g. `0.06 m/s`, prevents resting the putter softly against the ball from counting as a stroke!).
   - Transfer momentum using putter-ball restitution (`e ≈ 0.78`, effective mass ratio `≈ 1.65`) along `faceNormal`, blended slightly with the swing path direction (tangential friction imparts realistic slight push/pull when swinging across the ball).
   - **Sweet-Spot Factor:** Striking near the toe or heel of the putter face subtly reduces energy transfer (~5–10%) and deflects the angle slightly — rewarding centered strikes without feeling unfair.
   - Emit a `StrokeImpactEvent` (used for audio loudness/pitch, VR haptic pulse intensity, and multiplayer sync).

---

## 2. Cross-Platform Input Drivers

### 2.1 VR — WebXR Hand Controllers (`src/input/xr-input.ts`)
- **Dominant Hand Putter (Left/Right Switchable):** Players can toggle right-handed or left-handed putter mode directly from Settings, the 3D Clubhouse Board, or the off-hand Wrist Menu — swapping which controller holds the putter and which displays the wrist menu.
- **Auto-Length Tilted Shaft & Swept Club-Ball Impact:** Putter shaft tilts strictly along your hand controller's pointing ray and extends down to the actual 3D green/mound/ramp elevation underneath your clubhead (up to `1.35 m` max), with continuous swept OBB-vs-sphere impact detection so fast VR swings never tunnel past the ball.
- **Off-Hand Wrist Menu (`src/ui/vr-wrist-menu.ts`) & Floating 3D Scorecard (`src/ui/vr-scorecard.ts`):** Tilt your off-hand wrist toward your eyes (like checking a watch) or press off-hand `B`/`Y` to toggle Snap-to-Ball (switches to `Watch <Player>` when spectating after finishing a hole), Reset/Scorecard, Putter Hand swap, Walk/Teleport, Snap/Smooth Turn, Voice Mute, Next Hole / Clubhouse, and **Exit VR** (for browser OAuth sign-in or first-time microphone permissions). Floating 3D scorecards appear automatically on hole completion/podium or when toggled, including a one-click **Save Course** button for shared custom courses.
- **Over-the-Shoulder Ball Drop (Practice):** Reach your off-hand near/behind your shoulder and pull the trigger to grab a practice ball; move over any spot on the green and release the trigger to drop it freely!
- **Velocity Filtering:** Raw XR controller poses can jitter frame-to-frame. Maintain a 35 ms ring buffer of controller pose samples and compute weighted linear velocity + angular velocity so soft tap-ins are smooth and fast swings stay responsive.
- **Anti-Accidental-Hit Safety:** Optional setting (on by default on tight slopes) where pulling/holding a light grip or stepping into stance arms the putter, or free-swing anytime with the `MIN_STRIKE_SPEED` threshold.
- **Locomotion (Configurable in Settings):**
  - **Movement Mode (`locomotionMode: 'teleport' | 'smooth_walk'`):**
    - **Smooth Walk:** Thumbstick smoothly walks the player across walkable surfaces (following ground/slope elevation and preventing walking off cliffs), with configurable walk speed and optional comfort vignette.
    - **Teleport Arc:** Thumbstick forward projects a parabolic teleport arc onto walkable surfaces; release to teleport.
  - **Turning (`turnMode: 'snap' | 'smooth'`):** Thumbstick left/right performs 30°/45° snap turns (default) or continuous smooth turning.
  - **Snap-to-Ball:** Available in both locomotion modes—press primary button (`A`/`X` or trigger when pointing at ball) to jump directly into putting stance beside your ball, facing the cup.
- **Haptics:** Trigger `gamepad.hapticActuators[0].pulse(intensity, durationMs)` scaled to strike speed on ball contact.

### 2.2 Desktop — Direct Mouse Swing (`src/input/mouse-input.ts`)
Designed so putting on desktop requires the same touch, timing, and straightness as VR:
- **Camera & Aiming:**
  - Drag right mouse button (or move mouse when not armed, or `A`/`D` / arrow keys) to orbit around the ball and line up your putt.
  - Mouse wheel adjusts camera zoom (low crouch behind the ball up to aerial hole overview).
  - `Space` or `Tab` toggles Free-Look / Aerial Hole Preview.
  - `R` resets view behind the ball facing the cup.
- **Swing Mechanics (Pointer Lock or Capture Drag):**
  - Hold **Left Mouse Button** (or toggle Swing Stance) to enter putting stance and lock the cursor to the putter head.
  - **Forward / Back mouse movement (`movementY`)** moves the physical putter head back on the backswing and forward through the ball in 1:1 real time.
  - **Lateral mouse movement (`movementX`)** shifts the swing path slightly sideways and subtly twists the clubface angle! Pulling straight back and pushing smoothly straight forward produces a dead-straight putt; jerking diagonally pulls or pushes the ball just like an unsteady wrist in VR.
  - **Speed Sensitivity:** Directly proportional to real-time mouse velocity (configurable DPI/sensitivity multiplier in Settings), with a subtle visual putter-head shadow & arc so the player feels the physical weight of the swing.
  - Releasing Left Mouse Button before touching the ball cancels the swing cleanly without taking a stroke.

### 2.3 Mobile — Continuous Touch Swipe Swing (`src/input/touch-input.ts`)
- **Camera & Aiming:**
  - Single-finger drag on the upper/side viewport orbits the camera around the ball to aim.
- **Putting Pad Continuous Upward Swipe:**
  - Touch the bottom **Putt Pad** and swipe continuously upward in one fluid motion (optionally pulling down first); the pad stays mounted in-place through release (never interrupted by DOM re-renders).
  - Stroke **speed** and upward **travel distance** map smoothly into physical clubhead impact speed, while the swipe's **direction angle** steers the putt (`±35°`) through the unified `PutterHeadState` strike model (without artificial rolling side-spin).
  - Releasing with minimal upward movement cancels cleanly without taking a stroke.

### 2.4 Mobile — Physical Phone Swing ("Magic Window" Mode) (`src/input/motion-input.ts`)
Allows players on smartphones to hold their phone **at arm's length facing upward** so the screen acts like a **magic window** looking directly down at the 3D green, the ball, and your putter head as you physically swing at the ball!
- **Permissions & Compatibility:**
  - Uses `DeviceMotionEvent` (`acceleration`, `accelerationIncludingGravity`, `rotationRate`) and `DeviceOrientationEvent`.
  - On iOS Safari, explicitly triggers `DeviceMotionEvent.requestPermission()` / `DeviceOrientationEvent.requestPermission()` from a user tap in the Clubhouse / HUD.
  - Automatically falls back gracefully with a clear hint to Touch Swing if sensors are unavailable or denied.
- **Magic Window Camera & Aiming:**
  - While standing over the ball, the camera renders a top-down / shoulder-perspective view of the 3D turf, ball, aiming line context, and putter head right beneath the screen.
  - Moving or tilting the phone shifts the magic window view naturally over the green so you can inspect the slope, align your feet/stance (by physically turning in place or using subtle on-screen orbit buttons), and watch your putter head move in real time relative to the ball.
- **Arm's-Length Swing Ergonomics & Safety:**
  - Because you need to see the ball and putter head clearly in the center of the screen, arming uses a non-intrusive **"Hold to Arm"** corner/side thumb zone (or toggleable Arm button) rather than covering the center viewport.
  - When armed:
    - The current phone orientation is captured as the **address pose** (works cleanly whether you hold the phone completely flat or slightly tilted toward your face).
    - Swinging your arms/phone back and forward in a pendulum arc drives the 3D putter head across the green through the magic window toward the ball!
    - Sensor fusion combines **gyroscope angular velocity (`rotationRate`)**, **gravity tilt (`accelerationIncludingGravity` / `DeviceOrientationEvent`)**, and **linear swing acceleration (`acceleration`)** with a lightweight complementary filter mapped onto a virtual arm-length pendulum (`L ≈ 0.65 m`, tunable in Settings) so the putter tracks smoothly without drift.
    - Twisting the phone's yaw/roll relative to the address pose rotates the putter face angle—keeping the screen square through impact produces a straight putt, while twisting slices or hooks the ball just like VR.
  - Releasing "Hold to Arm" (or disarming) prevents accidental hits while walking or inspecting the hole.
- **Calibration UI:** Quick sensitivity / arm-length calibration and live putter preview on the Clubhouse practice green so different phones feel consistent.

---

## 3. Deterministic 3D Mini-Golf Physics Engine (`src/physics/`)

### Why a Custom Mini-Golf Engine?
Mini-golf lives or dies on **putting feel**: smooth rolling on gentle slopes, crisp wood-bumper rebounds, believable **cup rim lip-outs**, and balls settling cleanly without jittering forever. General-purpose rigid-body engines (e.g., Bullet/Cannon/Rapier) often struggle with microscopic triangle seams ("ghost collisions"), cup-rim capture tuning, and large WASM payloads. A focused, custom fixed-timestep sphere-vs-triangle-mesh engine gives us:
- **Zero external WASM payload** (~10 KB TypeScript).
- **100% deterministic simulation** in Node/Jest for automated physics regression tests and synced multiplayer replays.
- **Exact control over cup capture, rolling vs. sliding friction, and seam-free triangle traversal.**

### Simulation Parameters
- **Units:** SI meters, kilograms, seconds.
- **Golf Ball:** Radius `R = 0.02135 m` (standard 42.7 mm diameter), mass `m = 0.0459 kg`.
- **Golf Cup:** Radius `R_cup = 0.054 m` (standard 108 mm diameter), depth `0.10 m`.
- **Fixed Timestep:** `FIXED_DT = 1 / 240` s (240 Hz internal substeps, max 8 substeps per rendered frame to prevent spiral-of-death on lag spikes).

### Core Collision & Motion Pipeline
1. **Spatial Index (`src/physics/bvh.ts`):**
   - Compiled hole static triangles (tagged with `SurfaceMaterialId`: `fairway`, `rough`, `sand`, `ice`, `wood_bumper`, `stone`, `boost`, `oob`, `water`) are stored in an AABB Bounding Volume Hierarchy (BVH).
   - Dynamic obstacles (rotating windmill blades, moving blocks) transform the ball into obstacle-local space (or update a small dynamic collider list) and include surface velocity at the contact point.
2. **Continuous / Swept Sphere-Triangle Resolution:**
   - Prevents high-speed putts from tunneling through thin bumpers or ramp lips.
   - Resolves contacts in order of earliest time-of-impact (TOI) and handles **multi-contact corners** (e.g., ball rolling along a bumper wall while resting on a sloped green) cleanly using iterative projection.
   - **Seam-Free Rolling:** Flat-surface triangles on the same plane suppress internal edge normals when the ball rolls smoothly across shared vertices/edges (preventing phantom hops on tessellated splines or modular joints).
3. **Surface Materials:**
   | Material | Rolling Friction (`μ_r`) | Bounce Restitution (`e`) | Special Behavior |
   | :--- | :---: | :---: | :--- |
   | `fairway` | `0.088` (eases to `0.45x` at slow roll) | `0.45` | Speed-dependent rolling friction: crisp high-speed braking with natural slow-speed glide |
   | `rough` | `0.22` | `0.25` | Slows ball rapidly |
   | `sand` | `0.55` | `0.08` | Heavy drag, damped bounce |
   | `ice` | `0.008` | `0.55` | Very low friction |
   | `wood_bumper` | `0.05` | `0.82` | Crisp mini-golf bank shots |
   | `stone` | `0.05` | `0.65` | Medium-firm rebound |
   | `boost` | `0.04` | `0.45` | Adds tangent acceleration along pad direction |
   | `water` / `oob` | — | — | Triggers +1 penalty & resets ball to last safe lie |
4. **Cup Physics (Lip-Out & Capture):**
   - The cup rim is modeled analytically around the hole's `cupPosition` and local surface normal (while the visual mesh has a real recessed cylinder cutout!).
   - When the ball center enters within `R_cup + R` of the cup center:
     - On the lip (`R_cup - R*0.35 < dist < R_cup`), radial gravity pulls the ball toward the rim edge and tangential speed causes realistic **lip-outs** if hit too fast off-center.
     - If the ball drops below the rim plane and settles inside the cup cylinder (`dist < R_cup - R*0.2` and speed below capture threshold), the hole is marked **sunk** and triggers the cup-drop sound & celebration.
5. **Sleep / Rest Detection:**
   - When a ball is grounded on a surface whose slope component of gravity is below static friction (`sin(θ) < μ_static`) and speed `< 0.015 m/s` for `0.25 s`, snap velocity to `0` and transition state to `at_rest`.
   - On steep slopes where `sin(θ) >= μ_static`, the ball never falsely sleeps—it rolls back down naturally!
6. **Optional Ball-to-Ball Collisions (`src/physics/ball-collision.ts`):**
   - Enabled when room config `ballCollisions: true`.
   - Pairwise swept sphere-sphere elastic collision (`e = 0.88`) between live balls on the same hole (ignoring balls already sunk or waiting on tee if desired).
   - If a resting ball is struck by another player's ball, it wakes up and rolls out naturally; its owner then plays from its new resting lie (without incurring an extra stroke).
