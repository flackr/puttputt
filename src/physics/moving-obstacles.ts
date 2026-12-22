import * as THREE from 'three';
import { detCos, detSin } from '../core/det-math.ts';
import type {
  DynamicSurfaceMotion,
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import {
  resolveSlidingGateSpec,
  type ObstacleInstance,
} from '../course/schema.ts';
import { applyCameraOcclusionFade } from '../scene/camera-occlusion.ts';

interface BoxPart {
  // Local half-extents of dynamic collider box
  hx: number;
  hy: number;
  hz: number;
  // Local offset relative to the animated pivot
  ox: number;
  oy: number;
  oz: number;
  material: SurfaceMaterialId;
  // 12 pre-allocated world-space triangles (6 quads * 2 tris) updated in-place!
  triangles: PhysicsTriangle[];
}

interface PhysicsObstacleEntry {
  kind:
    | 'rotating_windmill'
    | 'sliding_gate'
    | 'pendulum_blocker'
    | 'rotating_sweeper';
  speed: number;
  phaseOffset: number;
  amplitude: number;
  rootYawRad: number;
  pivotBasePos: Vec3Tuple;
  rootMat: THREE.Matrix4;
  pivotMat: THREE.Matrix4;
  worldMat: THREE.Matrix4;
  motion: DynamicSurfaceMotion;
  parts: BoxPart[];
}

interface AnimatedObstacleVisualEntry {
  root: THREE.Group;
  movingPivot: THREE.Group;
  kind:
    | 'rotating_windmill'
    | 'sliding_gate'
    | 'pendulum_blocker'
    | 'rotating_sweeper';
  speed: number;
  phaseOffset: number;
  amplitude: number;
}

// 6 faces of an axis-aligned box in local coordinates (outward CCW)
const BOX_FACES: ReadonlyArray<
  readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ]
> = [
  // +Y top
  [
    [-1, 1, 1],
    [1, 1, 1],
    [1, 1, -1],
    [-1, 1, -1],
  ],
  // -Y bottom
  [
    [-1, -1, -1],
    [1, -1, -1],
    [1, -1, 1],
    [-1, -1, 1],
  ],
  // +Z front
  [
    [-1, -1, 1],
    [1, -1, 1],
    [1, 1, 1],
    [-1, 1, 1],
  ],
  // -Z back
  [
    [1, -1, -1],
    [-1, -1, -1],
    [-1, 1, -1],
    [1, 1, -1],
  ],
  // +X right
  [
    [1, -1, 1],
    [1, -1, -1],
    [1, 1, -1],
    [1, 1, 1],
  ],
  // -X left
  [
    [-1, -1, -1],
    [-1, -1, 1],
    [-1, 1, 1],
    [-1, 1, -1],
  ],
];

function createBoxPart(
  sx: number,
  sy: number,
  sz: number,
  ox: number,
  oy: number,
  oz: number,
  material: SurfaceMaterialId
): BoxPart {
  const triangles: PhysicsTriangle[] = [];
  for (let i = 0; i < 12; i++) {
    triangles.push({
      a: [0, 0, 0],
      b: [0, 0, 0],
      c: [0, 0, 0],
      normal: [0, 1, 0],
      material,
      smoothSeam: false,
    });
  }
  return {
    hx: sx * 0.5,
    hy: sy * 0.5,
    hz: sz * 0.5,
    ox,
    oy,
    oz,
    material,
    triangles,
  };
}

/**
 * Pure headless deterministic collider evaluator for animated obstacles
 * (`rotating_windmill`, `sliding_gate`, `pendulum_blocker`).
 * Creates ZERO Three.js meshes/materials and allocates ZERO objects per `update()`,
 * so both the rendered scene AND independent Simultaneous-mode per-putt simulations
 * can evaluate exact world-space collider triangles at any timestamp `elapsedSec`.
 */
export class MovingObstaclePhysics {
  readonly dynamicTriangles: PhysicsTriangle[] = [];
  private readonly entries: PhysicsObstacleEntry[] = [];

  private readonly scratchCorners: THREE.Vector3[] = Array.from(
    { length: 4 },
    () => new THREE.Vector3()
  );
  private readonly scratchAB = new THREE.Vector3();
  private readonly scratchAC = new THREE.Vector3();
  private readonly scratchN = new THREE.Vector3();
  private readonly scratchPivot = new THREE.Vector3();

  constructor(obstacles: readonly ObstacleInstance[]) {
    for (const obs of obstacles) {
      if (
        obs.kind !== 'rotating_windmill' &&
        obs.kind !== 'sliding_gate' &&
        obs.kind !== 'pendulum_blocker' &&
        obs.kind !== 'rotating_sweeper'
      ) {
        continue;
      }

      const gateSpec =
        obs.kind === 'sliding_gate' ? resolveSlidingGateSpec(obs) : null;
      const rootPos: Vec3Tuple = gateSpec
        ? [gateSpec.center[0], gateSpec.center[1], gateSpec.center[2]]
        : [obs.position[0], obs.position[1], obs.position[2]];
      const rootYawRad = ((gateSpec ? gateSpec.yawDeg : obs.yawDeg) * Math.PI) / 180;
      const rootCos = detCos(rootYawRad);
      const rootSin = detSin(rootYawRad);
      const rootMat = new THREE.Matrix4().set(
        rootCos,
        0,
        rootSin,
        rootPos[0],
        0,
        1,
        0,
        rootPos[1],
        -rootSin,
        0,
        rootCos,
        rootPos[2],
        0,
        0,
        0,
        1
      );

      const speed = obs.speed ?? (obs.kind === 'rotating_windmill' ? 1.15 : 1.6);
      const phaseOffset = obs.phaseOffset ?? 0;
      const amplitude = gateSpec
        ? gateSpec.amplitude
        : (obs.amplitude ?? (obs.kind === 'sliding_gate' ? 0.52 : 0.72));
      const matId: SurfaceMaterialId = obs.material ?? 'wood_bumper';

      const parts: BoxPart[] = [];
      let pivotBasePos: Vec3Tuple = [0, 0, 0];

      if (obs.kind === 'rotating_windmill') {
        const sideD = 0.36;
        pivotBasePos = [0, 0.86, sideD * 0.5 + 0.1];
        const armLen = 0.74;
        const bladeW = 0.16;
        const bladeD = 0.065;
        const fullBladeSpan = (0.095 + armLen) * 2;
        parts.push(
          createBoxPart(fullBladeSpan, bladeW, bladeD, 0, 0, 0, matId),
          createBoxPart(bladeW, fullBladeSpan, bladeD, 0, 0, 0, matId)
        );
      } else if (obs.kind === 'sliding_gate' && gateSpec) {
        parts.push(
          createBoxPart(
            gateSpec.bladeWidth,
            gateSpec.bladeHeight,
            gateSpec.bladeDepth,
            0,
            gateSpec.bladeHeight * 0.5,
            0,
            matId
          )
        );
      } else if (obs.kind === 'pendulum_blocker') {
        const pivotH = 1.15;
        pivotBasePos = [0, pivotH, 0];
        const [bx, by, bz] = obs.size ?? [0.42, 0.18, 0.16];
        const bobY = -(pivotH - by * 0.5 - 0.02);
        parts.push(createBoxPart(bx, by, bz, 0, bobY, 0, matId));
      } else if (obs.kind === 'rotating_sweeper') {
        // Low horizontal rotating crossbar sweeping flush across the green
        const span = Math.max(0.5, (obs.radius ?? 0.85) * 2);
        const armH = obs.size?.[1] ?? 0.14;
        const armD = obs.size?.[2] ?? 0.12;
        pivotBasePos = [0, armH * 0.5 + 0.015, 0];
        parts.push(createBoxPart(span, armH, armD, 0, 0, 0, matId));
      }

      const motion: DynamicSurfaceMotion = {
        linearVel: [0, 0, 0],
        pivot: [0, 0, 0],
        angularVel: [0, 0, 0],
      };

      for (const part of parts) {
        for (const tri of part.triangles) {
          tri.motion = motion;
          this.dynamicTriangles.push(tri);
        }
      }

      this.entries.push({
        kind: obs.kind,
        speed,
        phaseOffset,
        amplitude,
        rootYawRad,
        pivotBasePos,
        rootMat,
        pivotMat: new THREE.Matrix4(),
        worldMat: new THREE.Matrix4(),
        motion,
        parts,
      });
    }

    this.update(0);
  }

  hasObstacles(): boolean {
    return this.entries.length > 0;
  }

  update(elapsedSec: number): void {
    if (this.entries.length === 0) return;

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx];
      const phase = elapsedSec * entry.speed + entry.phaseOffset;

      const cosYaw = detCos(entry.rootYawRad);
      const sinYaw = detSin(entry.rootYawRad);
      this.scratchPivot
        .set(
          entry.pivotBasePos[0],
          entry.pivotBasePos[1],
          entry.pivotBasePos[2]
        )
        .applyMatrix4(entry.rootMat);
      entry.motion.pivot[0] = this.scratchPivot.x;
      entry.motion.pivot[1] = this.scratchPivot.y;
      entry.motion.pivot[2] = this.scratchPivot.z;
      entry.motion.linearVel[0] = 0;
      entry.motion.linearVel[1] = 0;
      entry.motion.linearVel[2] = 0;
      entry.motion.angularVel[0] = 0;
      entry.motion.angularVel[1] = 0;
      entry.motion.angularVel[2] = 0;

      if (entry.kind === 'rotating_windmill') {
        const cp = detCos(phase);
        const sp = detSin(phase);
        entry.pivotMat.set(
          cp,
          -sp,
          0,
          entry.pivotBasePos[0],
          sp,
          cp,
          0,
          entry.pivotBasePos[1],
          0,
          0,
          1,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        entry.motion.angularVel[0] = sinYaw * entry.speed;
        entry.motion.angularVel[2] = cosYaw * entry.speed;
      } else if (entry.kind === 'sliding_gate') {
        entry.pivotMat.makeTranslation(detSin(phase) * entry.amplitude, 0, 0);
        const vLocal = detCos(phase) * entry.amplitude * entry.speed;
        entry.motion.linearVel[0] = cosYaw * vLocal;
        entry.motion.linearVel[2] = -sinYaw * vLocal;
      } else if (entry.kind === 'pendulum_blocker') {
        const swingAngle = detSin(phase) * entry.amplitude;
        const cs = detCos(swingAngle);
        const ss = detSin(swingAngle);
        entry.pivotMat.set(
          cs,
          -ss,
          0,
          entry.pivotBasePos[0],
          ss,
          cs,
          0,
          entry.pivotBasePos[1],
          0,
          0,
          1,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        const omega = detCos(phase) * entry.amplitude * entry.speed;
        entry.motion.angularVel[0] = sinYaw * omega;
        entry.motion.angularVel[2] = cosYaw * omega;
      } else if (entry.kind === 'rotating_sweeper') {
        const cp = detCos(phase);
        const sp = detSin(phase);
        entry.pivotMat.set(
          cp,
          0,
          sp,
          entry.pivotBasePos[0],
          0,
          1,
          0,
          entry.pivotBasePos[1],
          -sp,
          0,
          cp,
          entry.pivotBasePos[2],
          0,
          0,
          0,
          1
        );
        entry.motion.angularVel[1] = entry.speed;
      }

      entry.worldMat.multiplyMatrices(entry.rootMat, entry.pivotMat);

      for (let pIdx = 0; pIdx < entry.parts.length; pIdx++) {
        const part = entry.parts[pIdx];
        let triCursor = 0;

        for (let f = 0; f < BOX_FACES.length; f++) {
          const face = BOX_FACES[f];
          for (let c = 0; c < 4; c++) {
            this.scratchCorners[c]
              .set(
                part.ox + face[c][0] * part.hx,
                part.oy + face[c][1] * part.hy,
                part.oz + face[c][2] * part.hz
              )
              .applyMatrix4(entry.worldMat);
          }

          const c0 = this.scratchCorners[0];
          const c1 = this.scratchCorners[1];
          const c2 = this.scratchCorners[2];
          const c3 = this.scratchCorners[3];

          this.scratchAB.subVectors(c1, c0);
          this.scratchAC.subVectors(c2, c0);
          this.scratchN.crossVectors(this.scratchAB, this.scratchAC).normalize();

          const t1 = part.triangles[triCursor++];
          writeVec(t1.a, c0);
          writeVec(t1.b, c1);
          writeVec(t1.c, c2);
          writeVec(t1.normal, this.scratchN);

          const t2 = part.triangles[triCursor++];
          writeVec(t2.a, c0);
          writeVec(t2.b, c2);
          writeVec(t2.c, c3);
          writeVec(t2.normal, this.scratchN);
        }
      }
    }
  }
}

/**
 * Deterministic animated course obstacles (`rotating_windmill`, `sliding_gate`,
 * `pendulum_blocker`) driven purely by `elapsedSec = (roomNowMs - matchStartTimeMs) * 0.001`.
 *
 * Updates both Three.js visuals and pre-allocated world-space `PhysicsTriangle[]`
 * buffers (via `MovingObstaclePhysics`) with ZERO per-frame heap allocations!
 */
export class MovingObstacleController {
  readonly group = new THREE.Group();
  readonly physics: MovingObstaclePhysics;
  readonly dynamicTriangles: PhysicsTriangle[];
  private readonly obstacles: readonly ObstacleInstance[];
  private readonly entries: AnimatedObstacleVisualEntry[] = [];
  private readonly disposables: Array<{ dispose(): void }> = [];

  constructor(obstacles: readonly ObstacleInstance[]) {
    this.group.name = 'moving-obstacles';
    this.obstacles = obstacles;
    this.physics = new MovingObstaclePhysics(obstacles);
    this.dynamicTriangles = this.physics.dynamicTriangles;

    const woodMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xa16236,
        flatShading: true,
      })
    );
    const creamMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xf4efe4,
        flatShading: true,
      })
    );
    const accentMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0xd9483b,
        flatShading: true,
      })
    );
    const metalMat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color: 0x475569,
        flatShading: true,
      })
    );
    this.disposables.push(woodMat, creamMat, accentMat, metalMat);

    for (const obs of obstacles) {
      if (
        obs.kind !== 'rotating_windmill' &&
        obs.kind !== 'sliding_gate' &&
        obs.kind !== 'pendulum_blocker' &&
        obs.kind !== 'rotating_sweeper'
      ) {
        continue;
      }

      const root = new THREE.Group();
      root.name = `moving:${obs.id}`;
      const gateSpec =
        obs.kind === 'sliding_gate' ? resolveSlidingGateSpec(obs) : null;
      if (gateSpec) {
        root.position.set(
          gateSpec.center[0],
          gateSpec.center[1],
          gateSpec.center[2]
        );
        root.rotation.y = (gateSpec.yawDeg * Math.PI) / 180;
      } else {
        root.position.set(obs.position[0], obs.position[1], obs.position[2]);
        root.rotation.y = (obs.yawDeg * Math.PI) / 180;
      }

      const movingPivot = new THREE.Group();
      const speed = obs.speed ?? (obs.kind === 'rotating_windmill' ? 1.15 : 1.6);
      const phaseOffset = obs.phaseOffset ?? 0;
      const amplitude = gateSpec
        ? gateSpec.amplitude
        : (obs.amplitude ?? (obs.kind === 'sliding_gate' ? 0.52 : 0.72));

      if (obs.kind === 'rotating_windmill') {
        // Stylized coastal mini-golf windmill:
        // The two static archway side pillars are already compiled & rendered by
        // `compiler.ts` (`sideW = 0.42, sideH = 1.45, sideD = 0.36, gapHalf = 0.24`),
        // so here we add ONLY the non-overlapping archway lintel, roof cap, hub,
        // and 4 separate non-overlapping sail arms (ZERO coplanar z-fighting!).
        const sideH = 1.45;
        const sideD = 0.36;
        const gapHalf = 0.24; // 48 cm open archway tunnel for the ball!

        // Lintel sits strictly BETWEEN the two stone side pillars (no face overlap!)
        const lintelGeo = new THREE.BoxGeometry(gapHalf * 2 - 0.004, 1.07, sideD - 0.03);
        const lintel = new THREE.Mesh(lintelGeo, creamMat);
        lintel.position.set(0, 0.37 + 1.07 * 0.5, 0);
        lintel.castShadow = true;
        lintel.receiveShadow = true;
        root.add(lintel);

        // Pyramid roof sits strictly ABOVE y = sideH (zero overlap with pillars/lintel!)
        const capGeo = new THREE.ConeGeometry(0.94, 0.65, 4);
        capGeo.rotateY(Math.PI / 4);
        const cap = new THREE.Mesh(capGeo, accentMat);
        cap.position.set(0, sideH + 0.326, 0);
        cap.castShadow = true;
        root.add(cap);

        // Hub sits cleanly in front of the archway so blades sweep down past the opening
        movingPivot.position.set(0, 0.86, sideD * 0.5 + 0.1);
        const hubGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.14, 8);
        hubGeo.rotateX(Math.PI / 2);
        const hub = new THREE.Mesh(hubGeo, woodMat);
        movingPivot.add(hub);

        // 4 individual non-overlapping sail arms radiating outward from hub (zero blade-to-blade z-fighting!)
        const armLen = 0.74;
        const bladeW = 0.16;
        const bladeD = 0.065;
        const armOffset = 0.095 + armLen * 0.5;
        const armHGeo = new THREE.BoxGeometry(armLen, bladeW, bladeD);
        const armVGeo = new THREE.BoxGeometry(bladeW, armLen, bladeD);

        const armRight = new THREE.Mesh(armHGeo, accentMat);
        armRight.position.set(armOffset, 0, 0);
        armRight.castShadow = true;
        const armLeft = new THREE.Mesh(armHGeo, accentMat);
        armLeft.position.set(-armOffset, 0, 0);
        armLeft.castShadow = true;
        const armUp = new THREE.Mesh(armVGeo, woodMat);
        armUp.position.set(0, armOffset, 0);
        armUp.castShadow = true;
        const armDown = new THREE.Mesh(armVGeo, woodMat);
        armDown.position.set(0, -armOffset, 0);
        armDown.castShadow = true;
        movingPivot.add(armRight, armLeft, armUp, armDown);

        this.disposables.push(lintelGeo, capGeo, hubGeo, armHGeo, armVGeo);
      } else if (obs.kind === 'sliding_gate' && gateSpec) {
        const sx = gateSpec.bladeWidth;
        const sy = gateSpec.bladeHeight;
        const sz = gateSpec.bladeDepth;
        const gateGeo = new THREE.BoxGeometry(sx, sy, sz);
        const gateMesh = new THREE.Mesh(gateGeo, accentMat);
        gateMesh.position.set(0, sy * 0.5, 0);
        gateMesh.castShadow = true;
        gateMesh.receiveShadow = true;
        movingPivot.add(gateMesh);

        // The two static anchor posts at ±gateSpec.postOffset are compiled & rendered
        // by `compiler.ts` (so balls collide 1:1 with the pillars with zero z-fighting!).
        this.disposables.push(gateGeo);
      } else if (obs.kind === 'pendulum_blocker') {
        const pivotH = 1.15;
        const frameSpan = 1.55;
        const postGeo = new THREE.BoxGeometry(0.1, pivotH, 0.1);
        const pL = new THREE.Mesh(postGeo, woodMat);
        pL.position.set(-frameSpan * 0.5, pivotH * 0.5, 0);
        const pR = new THREE.Mesh(postGeo, woodMat);
        pR.position.set(frameSpan * 0.5, pivotH * 0.5, 0);
        const beamGeo = new THREE.BoxGeometry(frameSpan + 0.14, 0.1, 0.12);
        const beam = new THREE.Mesh(beamGeo, woodMat);
        beam.position.set(0, pivotH, 0);
        root.add(pL, pR, beam);

        movingPivot.position.set(0, pivotH, 0);
        const rodGeo = new THREE.CylinderGeometry(0.02, 0.02, pivotH - 0.14, 6);
        const rod = new THREE.Mesh(rodGeo, metalMat);
        rod.position.set(0, -(pivotH - 0.14) * 0.5, 0);
        movingPivot.add(rod);

        const [bx, by, bz] = obs.size ?? [0.42, 0.18, 0.16];
        const bobGeo = new THREE.BoxGeometry(bx, by, bz);
        const bob = new THREE.Mesh(bobGeo, accentMat);
        const bobY = -(pivotH - by * 0.5 - 0.02);
        bob.position.set(0, bobY, 0);
        bob.castShadow = true;
        movingPivot.add(bob);

        this.disposables.push(postGeo, beamGeo, rodGeo, bobGeo);
      } else if (obs.kind === 'rotating_sweeper') {
        // Horizontal rotating crossbar (static center stone hub is compiled by `compiler.ts`)
        const radius = Math.max(0.25, obs.radius ?? 0.85);
        const armH = obs.size?.[1] ?? 0.14;
        const armD = obs.size?.[2] ?? 0.12;
        const armLen = Math.max(0.12, radius - 0.14);
        const armOffset = 0.14 + armLen * 0.5;
        movingPivot.position.set(0, armH * 0.5 + 0.015, 0);
        const armGeo = new THREE.BoxGeometry(armLen, armH, armD);
        const armL = new THREE.Mesh(armGeo, accentMat);
        armL.position.set(-armOffset, 0, 0);
        armL.castShadow = true;
        armL.receiveShadow = true;
        const armR = new THREE.Mesh(armGeo, accentMat);
        armR.position.set(armOffset, 0, 0);
        armR.castShadow = true;
        armR.receiveShadow = true;
        movingPivot.add(armL, armR);
        this.disposables.push(armGeo);
      }

      root.add(movingPivot);
      this.group.add(root);

      this.entries.push({
        root,
        movingPivot,
        kind: obs.kind,
        speed,
        phaseOffset,
        amplitude,
      });
    }

    // Initialize world matrices & triangles at t = 0
    this.update(0);
  }

  hasObstacles(): boolean {
    return this.entries.length > 0;
  }

  /**
   * Creates a lightweight headless `MovingObstaclePhysics` evaluator with identical
   * geometry & timing for independent Simultaneous-mode remote putt simulations.
   */
  createPhysicsSampler(): MovingObstaclePhysics {
    return new MovingObstaclePhysics(this.obstacles);
  }

  /**
   * Deterministic transform & dynamic collider update from synchronized match time.
   */
  update(elapsedSec: number): void {
    if (this.entries.length === 0) return;

    this.physics.update(elapsedSec);

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx];
      const phase = elapsedSec * entry.speed + entry.phaseOffset;

      if (entry.kind === 'rotating_windmill') {
        entry.movingPivot.rotation.z = phase;
      } else if (entry.kind === 'sliding_gate') {
        entry.movingPivot.position.x = detSin(phase) * entry.amplitude;
      } else if (entry.kind === 'pendulum_blocker') {
        entry.movingPivot.rotation.z = detSin(phase) * entry.amplitude;
      } else if (entry.kind === 'rotating_sweeper') {
        entry.movingPivot.rotation.y = phase;
      }
    }
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
  }
}

function writeVec(dst: Vec3Tuple, src: THREE.Vector3): void {
  dst[0] = src.x;
  dst[1] = src.y;
  dst[2] = src.z;
}
