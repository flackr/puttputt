import * as THREE from 'three';
import type { PutterHeadState } from '../physics/putter-impact.ts';
import {
  VR_PUTTER_XRAY_RENDER_ORDER,
  createBoxOcclusionXrayMaterial,
  createShaftOcclusionXrayMaterial,
} from './xray-materials.ts';

/**
 * Stylized low-poly 3D golf putter driven directly by the unified `PutterHeadState`.
 * Local convention: putter head center at origin, striking face normal along -Z,
 * heel-to-toe width along +X, shaft rising along +Y (angled slightly back).
 */
export class PutterVisual {
  readonly group = new THREE.Group();
  readonly xrayGroup = new THREE.Group();
  private readonly headMat: THREE.MeshLambertMaterial;
  private readonly stripeMat: THREE.MeshLambertMaterial;
  private readonly faceInsertMat: THREE.MeshLambertMaterial;
  private readonly shaftMat: THREE.MeshPhongMaterial;
  private readonly gripMat: THREE.MeshLambertMaterial;
  private readonly headMesh: THREE.Mesh;
  private readonly stripeMesh: THREE.Mesh;
  private readonly faceInsertMesh: THREE.Mesh;
  private readonly shaftMesh: THREE.Mesh;
  private readonly gripMesh: THREE.Mesh;
  private readonly xrayHeadMat: THREE.ShaderMaterial;
  private readonly xrayStripeMat: THREE.ShaderMaterial;
  private readonly xrayFaceMat: THREE.ShaderMaterial;
  private readonly xrayShaftMat: THREE.ShaderMaterial;
  private readonly xrayShaftMesh: THREE.Mesh;

  constructor() {
    this.group.name = 'local-putter';

    // Render putter with `transparent: true, opacity: 1, depthTest: true, depthWrite: true`
    // and high `renderOrder` (45) so in VR the player's held putter always shows cleanly in front
    // of depth-less HUD overlays like the VR Tutorial Panel while still depth-testing accurately
    // against real 3D geometry (ground, ball, walls) and self-occluding with zero alpha artifacts.
    this.headMat = new THREE.MeshLambertMaterial({
      color: 0x334155,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    this.stripeMat = new THREE.MeshLambertMaterial({
      color: 0x38bdf8,
      emissive: 0x0ea5e9,
      emissiveIntensity: 0.2,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    this.shaftMat = new THREE.MeshPhongMaterial({
      color: 0xe2e8f0,
      shininess: 80,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    this.gripMat = new THREE.MeshLambertMaterial({
      color: 0x0f172a,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    this.faceInsertMat = new THREE.MeshLambertMaterial({
      color: 0xf8fafc,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    // Sleek putter blade/mallet head (12.4 cm wide, 4.4 cm tall, 4.4 cm deep)
    const headGeo = new THREE.BoxGeometry(0.124, 0.04, 0.044);
    this.headMesh = new THREE.Mesh(headGeo, this.headMat);
    this.headMesh.castShadow = true;
    this.headMesh.renderOrder = 45;
    this.group.add(this.headMesh);

    // Bright center sweet-spot sightline on top of the putter head
    const stripeGeo = new THREE.BoxGeometry(0.012, 0.005, 0.042);
    this.stripeMesh = new THREE.Mesh(stripeGeo, this.stripeMat);
    this.stripeMesh.position.set(0, 0.021, 0);
    this.stripeMesh.renderOrder = 45;
    this.group.add(this.stripeMesh);

    // Subtle brass/white striking face insert on front (-Z)
    const faceInsertGeo = new THREE.BoxGeometry(0.112, 0.032, 0.004);
    this.faceInsertMesh = new THREE.Mesh(faceInsertGeo, this.faceInsertMat);
    this.faceInsertMesh.position.set(0, 0, -0.0225);
    this.faceInsertMesh.renderOrder = 45;
    this.group.add(this.faceInsertMesh);

    // Shaft rises cleanly along local +Y so VR hand controller grip sits directly at y = shaftLength
    const shaftGeo = new THREE.CylinderGeometry(0.009, 0.011, 1.0, 6);
    this.shaftMesh = new THREE.Mesh(shaftGeo, this.shaftMat);
    this.shaftMesh.position.set(0, 0.5, 0);
    this.shaftMesh.castShadow = true;
    this.shaftMesh.renderOrder = 45;
    this.group.add(this.shaftMesh);

    this.gripMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.016, 0.014, 0.24, 6),
      this.gripMat
    );
    this.gripMesh.position.set(0, 0.78, 0);
    this.gripMesh.renderOrder = 45;
    this.group.add(this.gripMesh);

    // Occluded-only VR wireframe overlay: renders strictly BEFORE normal putter
    // (renderOrder 43 vs 45) with `THREE.GreaterDepth` + `depthWrite: false` so an
    // unobstructed putter never self-occludes, while any portion behind course
    // geometry shows a crisp architectural wireframe + blade face/sightline guide.
    this.xrayGroup.name = 'local-putter-occlusion-xray';
    this.xrayGroup.visible = false;

    this.xrayHeadMat = createBoxOcclusionXrayMaterial({
      wireColor: 0x7dd3fc,
      fillColor: 0x0c4a6e,
      fillOpacity: 0.3,
      wireOpacity: 0.94,
    });
    const xrayHeadMesh = new THREE.Mesh(headGeo, this.xrayHeadMat);
    xrayHeadMesh.renderOrder = VR_PUTTER_XRAY_RENDER_ORDER;
    this.xrayGroup.add(xrayHeadMesh);

    this.xrayStripeMat = createBoxOcclusionXrayMaterial({
      wireColor: 0x38bdf8,
      fillColor: 0x38bdf8,
      fillOpacity: 0.72,
      wireOpacity: 0.98,
    });
    const xrayStripeMesh = new THREE.Mesh(stripeGeo, this.xrayStripeMat);
    xrayStripeMesh.position.copy(this.stripeMesh.position);
    xrayStripeMesh.renderOrder = VR_PUTTER_XRAY_RENDER_ORDER;
    this.xrayGroup.add(xrayStripeMesh);

    this.xrayFaceMat = createBoxOcclusionXrayMaterial({
      wireColor: 0xf8fafc,
      fillColor: 0x38bdf8,
      fillOpacity: 0.36,
      wireOpacity: 0.96,
    });
    const xrayFaceMesh = new THREE.Mesh(faceInsertGeo, this.xrayFaceMat);
    xrayFaceMesh.position.copy(this.faceInsertMesh.position);
    xrayFaceMesh.renderOrder = VR_PUTTER_XRAY_RENDER_ORDER;
    this.xrayGroup.add(xrayFaceMesh);

    this.xrayShaftMat = createShaftOcclusionXrayMaterial();
    this.xrayShaftMesh = new THREE.Mesh(shaftGeo, this.xrayShaftMat);
    this.xrayShaftMesh.position.copy(this.shaftMesh.position);
    this.xrayShaftMesh.renderOrder = VR_PUTTER_XRAY_RENDER_ORDER;
    this.xrayGroup.add(this.xrayShaftMesh);

    this.group.add(this.xrayGroup);

    this.group.visible = false;
  }

  sync(
    state: PutterHeadState,
    shaftLengthMeters = 0.88,
    hideShaft = false
  ): void {
    this.group.visible = state.visible;
    if (!state.visible) return;

    this.group.position.set(
      state.position[0],
      state.position[1],
      state.position[2]
    );
    this.group.quaternion.set(
      state.orientation[0],
      state.orientation[1],
      state.orientation[2],
      state.orientation[3]
    );

    // Visual armed feedback: bright emerald sightline when armed & ready to strike
    const stripeXrayWire = this.xrayStripeMat.uniforms
      .uWireColor as THREE.IUniform<THREE.Color>;
    const stripeXrayFill = this.xrayStripeMat.uniforms
      .uFillColor as THREE.IUniform<THREE.Color>;
    const faceXrayFill = this.xrayFaceMat.uniforms
      .uFillColor as THREE.IUniform<THREE.Color>;
    if (state.active) {
      this.stripeMat.color.setHex(0x4ade80);
      this.stripeMat.emissive.setHex(0x22c55e);
      this.stripeMat.emissiveIntensity = 0.7;
      stripeXrayWire.value.setHex(0x86efac);
      stripeXrayFill.value.setHex(0x22c55e);
      faceXrayFill.value.setHex(0x22c55e);
    } else {
      this.stripeMat.color.setHex(0x38bdf8);
      this.stripeMat.emissive.setHex(0x0284c7);
      this.stripeMat.emissiveIntensity = 0.18;
      stripeXrayWire.value.setHex(0x7dd3fc);
      stripeXrayFill.value.setHex(0x0ea5e9);
      faceXrayFill.value.setHex(0x0ea5e9);
    }

    this.shaftMesh.visible = !hideShaft;
    this.gripMesh.visible = !hideShaft;
    this.xrayShaftMesh.visible = !hideShaft;
    if (!hideShaft) {
      const len = Math.max(0.35, Math.min(1.4, shaftLengthMeters));
      this.shaftMesh.scale.y = len;
      this.shaftMesh.position.y = len * 0.5 + 0.015;
      this.xrayShaftMesh.scale.y = len;
      this.xrayShaftMesh.position.y = this.shaftMesh.position.y;
      this.gripMesh.position.y = Math.max(0.2, len - 0.1);
    }
  }

  /**
   * Controls visibility & opacity (0..1) of the VR occluded-only wireframe
   * overlay that reveals occluded portions of the putter through blocking surfaces.
   */
  setOccludedXrayStrength(strength: number): void {
    const clamped = strength <= 0 ? 0 : strength >= 1 ? 1 : strength;
    this.xrayGroup.visible = clamped > 0.005;
    (this.xrayHeadMat.uniforms.uStrength as THREE.IUniform<number>).value =
      clamped;
    (this.xrayStripeMat.uniforms.uStrength as THREE.IUniform<number>).value =
      clamped;
    (this.xrayFaceMat.uniforms.uStrength as THREE.IUniform<number>).value =
      clamped;
    (this.xrayShaftMat.uniforms.uStrength as THREE.IUniform<number>).value =
      clamped;
  }

  dispose(): void {
    this.headMesh.geometry.dispose();
    this.stripeMesh.geometry.dispose();
    this.faceInsertMesh.geometry.dispose();
    this.shaftMesh.geometry.dispose();
    this.gripMesh.geometry.dispose();
    this.headMat.dispose();
    this.stripeMat.dispose();
    this.faceInsertMat.dispose();
    this.shaftMat.dispose();
    this.gripMat.dispose();
    this.xrayHeadMat.dispose();
    this.xrayStripeMat.dispose();
    this.xrayFaceMat.dispose();
    this.xrayShaftMat.dispose();
  }
}
