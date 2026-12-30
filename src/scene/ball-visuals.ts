import * as THREE from 'three';
import type { CompiledCup } from '../course/compiler.ts';
import { BALL_RADIUS } from '../physics/constants.ts';
import type { BallState } from '../physics/world.ts';
import {
  createBallDecorationMaterial,
  createBallRollingState,
  normalizeBallDesign,
  resetBallRollingState,
  stepBallRollingQuaternion,
  updateBallDecorationMaterial,
  type BallDesign,
  type BallRollingState,
  type DecoratedBallMaterial,
} from './ball-decoration.ts';
import {
  VR_BALL_XRAY_RENDER_ORDER,
  createBallOcclusionXrayMaterial,
} from './xray-materials.ts';

const TRAIL_POINTS = 36;
const AIM_GUIDE_POINTS = 11;
const AIM_GUIDE_START = 0.04;
const AIM_GUIDE_END = 0.62;
const AIM_GUIDE_LIFT = 0.022; // Lifted clearly above turf & sloped greens so it never hides underground

/**
 * Renders the local (or remote) golf ball with a grounded contact shadow,
 * subtle rolling trail, aim direction tick, and proximity flag-lift animation.
 */
export class BallVisual {
  readonly group = new THREE.Group();
  readonly ballMesh: THREE.Mesh;
  readonly xrayMesh: THREE.Mesh;
  private readonly ballMat: DecoratedBallMaterial;
  private design: BallDesign;
  private readonly xrayMat: THREE.ShaderMaterial;
  private readonly shadowMesh: THREE.Mesh;
  private readonly trailLine: THREE.Line;
  private readonly trailPositions: Float32Array;
  private trailCount = 0;
  private trailSampleTimer = 0;

  // Subtle short aiming chevron on the ground ahead of resting ball
  private readonly aimGuide: THREE.Line;
  private readonly aimPositions: Float32Array;

  // Reusable scratch vectors & rolling spin state (zero per-frame allocations)
  private readonly rollingState: BallRollingState = createBallRollingState();
  private readonly scratchAxis = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();

  constructor(initial: string | BallDesign = '#ffffff') {
    this.group.name = 'golf-ball-visual';
    this.design =
      typeof initial === 'string'
        ? normalizeBallDesign({ color: initial })
        : normalizeBallDesign(initial);

    this.ballMat = createBallDecorationMaterial(this.design);
    this.ballMesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(BALL_RADIUS, 2),
      this.ballMat
    );
    this.ballMesh.castShadow = true;
    this.ballMesh.receiveShadow = true;
    this.group.add(this.ballMesh);

    // Occluded-only VR wireframe + silhouette overlay sharing the exact ball
    // geometry so unobstructed pixels never self-occlude under GreaterDepth.
    this.xrayMat = createBallOcclusionXrayMaterial();
    (
      this.xrayMat.uniforms.uWireColor as THREE.IUniform<THREE.Color>
    ).value.setHex(0xe0f2fe);
    this.xrayMesh = new THREE.Mesh(this.ballMesh.geometry, this.xrayMat);
    this.xrayMesh.name = 'golf-ball-occlusion-xray';
    this.xrayMesh.renderOrder = VR_BALL_XRAY_RENDER_ORDER;
    this.xrayMesh.castShadow = false;
    this.xrayMesh.receiveShadow = false;
    this.xrayMesh.visible = false;
    this.ballMesh.add(this.xrayMesh);

    // Grounded contact shadow blob for crisp depth perception in VR & flat screens
    const shadowGeo = new THREE.CircleGeometry(BALL_RADIUS * 1.18, 14);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      color: 0x06150e,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    this.shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    this.group.add(this.shadowMesh);

    // Rolling trail
    this.trailPositions = new Float32Array(TRAIL_POINTS * 3);
    const trailGeo = new THREE.BufferGeometry();
    trailGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.trailPositions, 3)
    );
    trailGeo.setDrawRange(0, 0);
    const trailMat = new THREE.LineBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.45,
    });
    this.trailLine = new THREE.Line(trailGeo, trailMat);
    this.trailLine.frustumCulled = false;
    this.group.add(this.trailLine);

    // Subtle short aiming line that conforms to slopes & stays cleanly above ground
    this.aimPositions = new Float32Array(AIM_GUIDE_POINTS * 3);
    const aimGeo = new THREE.BufferGeometry();
    aimGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.aimPositions, 3)
    );
    const aimMat = new THREE.LineBasicMaterial({
      color: 0xfef08a,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    this.aimGuide = new THREE.Line(aimGeo, aimMat);
    this.aimGuide.renderOrder = 5;
    this.aimGuide.frustumCulled = false;
    this.aimGuide.visible = false;
    this.group.add(this.aimGuide);
  }

  setColor(colorHex: string): void {
    this.design = { ...this.design, color: colorHex };
    updateBallDecorationMaterial(this.ballMat, this.design);
  }

  setDesign(design: BallDesign): void {
    this.design = normalizeBallDesign(design);
    updateBallDecorationMaterial(this.ballMat, this.design);
  }

  resetOrientation(): void {
    resetBallRollingState(this.rollingState, this.ballMesh.quaternion);
  }

  /**
   * Controls visibility & opacity (0..1) of the VR occluded-only wireframe
   * overlay that renders only behind blocking scene geometry.
   */
  setOccludedXrayStrength(strength: number): void {
    const clamped = strength <= 0 ? 0 : strength >= 1 ? 1 : strength;
    this.xrayMesh.visible = clamped > 0.005;
    (this.xrayMat.uniforms.uStrength as THREE.IUniform<number>).value = clamped;
  }

  clearTrail(): void {
    this.trailCount = 0;
    this.trailLine.geometry.setDrawRange(0, 0);
  }

  update(
    ball: BallState,
    dt: number,
    aimYawRad: number | null,
    cups: readonly CompiledCup[],
    sampleGround?: (x: number, z: number, hintY: number) => number
  ): void {
    const bx = ball.position[0];
    const by = ball.position[1];
    const bz = ball.position[2];

    // Physically accurate 3D rolling & airborne spin from full physics state
    stepBallRollingQuaternion(
      this.rollingState,
      this.ballMesh.quaternion,
      {
        position: ball.position,
        velocity: ball.velocity,
        grounded: ball.grounded,
        groundNormal: ball.groundNormal,
        groundMaterial: ball.groundMaterial,
        atRest: ball.atRest,
        ridingPlatform: Boolean(ball.ridingOwnerId),
        inWater: Boolean(ball.inWater || ball.sinkingLiquid),
        dt,
      },
      this.scratchAxis,
      this.scratchQuat
    );

    this.ballMesh.position.set(bx, by, bz);

    // Contact shadow sits right below the ball when on/above turf, hides once sunk or submerging in liquid
    this.shadowMesh.visible = !ball.sunk && !ball.sinkingLiquid;
    this.shadowMesh.position.set(bx, by - BALL_RADIUS + 0.002, bz);

    // Update subtle shot trail while rolling
    if (!ball.atRest && !ball.sunk) {
      this.trailSampleTimer += dt;
      if (this.trailSampleTimer >= 0.025) {
        this.trailSampleTimer = 0;
        if (this.trailCount < TRAIL_POINTS) {
          const idx = this.trailCount * 3;
          this.trailPositions[idx] = bx;
          this.trailPositions[idx + 1] = by;
          this.trailPositions[idx + 2] = bz;
          this.trailCount++;
        } else {
          this.trailPositions.copyWithin(0, 3);
          const idx = (TRAIL_POINTS - 1) * 3;
          this.trailPositions[idx] = bx;
          this.trailPositions[idx + 1] = by;
          this.trailPositions[idx + 2] = bz;
        }
        const attr = this.trailLine.geometry.attributes
          .position as THREE.BufferAttribute;
        attr.needsUpdate = true;
        this.trailLine.geometry.setDrawRange(0, this.trailCount);
      }
    }

    // Short ground-conforming stance direction guide when ball is at rest and putting
    if (ball.atRest && !ball.sunk && aimYawRad !== null) {
      const fx = -Math.sin(aimYawRad);
      const fz = -Math.cos(aimYawRad);
      const baseGroundY = by - BALL_RADIUS;
      let prevGroundY = baseGroundY;

      for (let i = 0; i < AIM_GUIDE_POINTS; i++) {
        const u = i / (AIM_GUIDE_POINTS - 1);
        const dist = AIM_GUIDE_START + (AIM_GUIDE_END - AIM_GUIDE_START) * u;
        const px = bx + fx * dist;
        const pz = bz + fz * dist;
        let groundY = baseGroundY;
        if (sampleGround) {
          const sampled = sampleGround(px, pz, prevGroundY);
          // Follow uphill/downhill slopes cleanly while avoiding plunging off steep edges
          groundY =
            sampled >= prevGroundY - 0.35 && sampled <= prevGroundY + 0.45
              ? sampled
              : prevGroundY;
        }
        prevGroundY = groundY;

        const idx = i * 3;
        this.aimPositions[idx] = px;
        this.aimPositions[idx + 1] =
          (i === 0 ? Math.max(baseGroundY, groundY) : groundY) + AIM_GUIDE_LIFT;
        this.aimPositions[idx + 2] = pz;
      }

      const attr = this.aimGuide.geometry.attributes
        .position as THREE.BufferAttribute;
      attr.needsUpdate = true;
      this.aimGuide.visible = true;
    } else {
      this.aimGuide.visible = false;
    }

    // Smoothly lift nearby cup flagstick so it never blocks a putt dropping in!
    for (const cup of cups) {
      const dist = Math.hypot(bx - cup.position[0], bz - cup.position[2]);
      const targetLift = dist < 0.9 ? 0.55 : 0;
      cup.flagStick.position.y +=
        (targetLift - cup.flagStick.position.y) * Math.min(1, dt * 10);
    }
  }

  dispose(): void {
    this.ballMesh.geometry.dispose();
    this.ballMat.dispose();
    this.xrayMat.dispose();
    this.shadowMesh.geometry.dispose();
    (this.shadowMesh.material as THREE.Material).dispose();
    this.trailLine.geometry.dispose();
    (this.trailLine.material as THREE.Material).dispose();
    this.aimGuide.geometry.dispose();
    (this.aimGuide.material as THREE.Material).dispose();
  }
}
