import * as THREE from 'three';
import type { PutterHeadState } from '../physics/putter-impact.ts';

/**
 * Stylized low-poly 3D golf putter driven directly by the unified `PutterHeadState`.
 * Local convention: putter head center at origin, striking face normal along -Z,
 * heel-to-toe width along +X, shaft rising along +Y (angled slightly back).
 */
export class PutterVisual {
  readonly group = new THREE.Group();
  private readonly headMat: THREE.MeshLambertMaterial;
  private readonly stripeMat: THREE.MeshLambertMaterial;
  private readonly shaftMesh: THREE.Mesh;
  private readonly gripMesh: THREE.Mesh;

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

    const shaftMat = new THREE.MeshPhongMaterial({
      color: 0xe2e8f0,
      shininess: 80,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    const gripMat = new THREE.MeshLambertMaterial({
      color: 0x0f172a,
      flatShading: true,
      transparent: true,
      opacity: 1,
      depthTest: true,
      depthWrite: true,
    });

    // Sleek putter blade/mallet head (12.4 cm wide, 4.4 cm tall, 4.4 cm deep)
    const head = new THREE.Mesh(
      new THREE.BoxGeometry(0.124, 0.04, 0.044),
      this.headMat
    );
    head.castShadow = true;
    head.renderOrder = 45;
    this.group.add(head);

    // Bright center sweet-spot sightline on top of the putter head
    const stripe = new THREE.Mesh(
      new THREE.BoxGeometry(0.012, 0.005, 0.042),
      this.stripeMat
    );
    stripe.position.set(0, 0.021, 0);
    stripe.renderOrder = 45;
    this.group.add(stripe);

    // Subtle brass/white striking face insert on front (-Z)
    const faceInsert = new THREE.Mesh(
      new THREE.BoxGeometry(0.112, 0.032, 0.004),
      new THREE.MeshLambertMaterial({
        color: 0xf8fafc,
        flatShading: true,
        transparent: true,
        opacity: 1,
        depthTest: true,
        depthWrite: true,
      })
    );
    faceInsert.position.set(0, 0, -0.0225);
    faceInsert.renderOrder = 45;
    this.group.add(faceInsert);

    // Shaft rises cleanly along local +Y so VR hand controller grip sits directly at y = shaftLength
    this.shaftMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.009, 0.011, 1.0, 6),
      shaftMat
    );
    this.shaftMesh.position.set(0, 0.5, 0);
    this.shaftMesh.castShadow = true;
    this.shaftMesh.renderOrder = 45;
    this.group.add(this.shaftMesh);

    this.gripMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.016, 0.014, 0.24, 6),
      gripMat
    );
    this.gripMesh.position.set(0, 0.78, 0);
    this.gripMesh.renderOrder = 45;
    this.group.add(this.gripMesh);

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
    if (state.active) {
      this.stripeMat.color.setHex(0x4ade80);
      this.stripeMat.emissive.setHex(0x22c55e);
      this.stripeMat.emissiveIntensity = 0.7;
    } else {
      this.stripeMat.color.setHex(0x38bdf8);
      this.stripeMat.emissive.setHex(0x0284c7);
      this.stripeMat.emissiveIntensity = 0.18;
    }

    this.shaftMesh.visible = !hideShaft;
    this.gripMesh.visible = !hideShaft;
    if (!hideShaft) {
      const len = Math.max(0.35, Math.min(1.4, shaftLengthMeters));
      this.shaftMesh.scale.y = len;
      this.shaftMesh.position.y = len * 0.5 + 0.015;
      this.gripMesh.position.y = Math.max(0.2, len - 0.1);
    }
  }

  dispose(): void {
    this.headMat.dispose();
    this.stripeMat.dispose();
  }
}
