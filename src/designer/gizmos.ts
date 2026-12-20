import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import { resolveSlidingGateSpec, type HoleDefinition } from '../course/schema.ts';
import type {
  DesignerSelection,
  DesignerToolMode,
} from './editor-state.ts';
import { collectHoleSockets } from './piece-palette.ts';
import {
  collectBumperSnapPoints,
  type PolygonInsertAnchor,
} from './shape-tools.ts';

interface HandleUserData {
  selection: DesignerSelection;
  anchorY: number;
}

/**
 * Lightweight 3D Designer overlay:
 *  - World reference grid
 *  - Cyan magnetic socket markers on modular pieces
 *  - Clickable & draggable 3D handles for pieces, spline control points,
 *    polygon centers/vertices, elevation nodes, obstacles, props, tee, and cup
 *  - Exact surface/ground raycasting for placement & Drop-Ball-Anywhere playtest
 */
export class DesignerGizmos {
  readonly group = new THREE.Group();
  private readonly dynamicGroup = new THREE.Group();
  private readonly gridHelper: THREE.GridHelper;
  private readonly pickables: THREE.Object3D[] = [];

  // Shared geometries & materials (zero per-rebuild GPU buffer churn)
  private readonly sphereGeo = new THREE.SphereGeometry(0.14, 12, 10);
  private readonly smallSphereGeo = new THREE.SphereGeometry(0.11, 10, 8);
  private readonly ringGeo = new THREE.RingGeometry(0.18, 0.27, 20);
  private readonly socketRingGeo = new THREE.RingGeometry(0.16, 0.25, 16);
  private readonly radiusRingGeo = new THREE.RingGeometry(0.94, 1.0, 28);
  private readonly pinGeo = new THREE.CylinderGeometry(0.025, 0.025, 0.42, 8);

  private readonly matSelected = new THREE.MeshBasicMaterial({
    color: 0xfacc15,
    depthTest: false,
    transparent: true,
    opacity: 0.96,
  });
  private readonly matPiece = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    depthTest: false,
    transparent: true,
    opacity: 0.88,
  });
  private readonly matSpline = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    depthTest: false,
    transparent: true,
    opacity: 0.9,
  });
  private readonly matPolygon = new THREE.MeshBasicMaterial({
    color: 0x4ade80,
    depthTest: false,
    transparent: true,
    opacity: 0.88,
  });
  private readonly matElevation = new THREE.MeshBasicMaterial({
    color: 0xc084fc,
    depthTest: false,
    transparent: true,
    opacity: 0.88,
  });
  private readonly matObstacle = new THREE.MeshBasicMaterial({
    color: 0xf472b6,
    depthTest: false,
    transparent: true,
    opacity: 0.9,
  });
  private readonly matBumper = new THREE.MeshBasicMaterial({
    color: 0xfb923c,
    depthTest: false,
    transparent: true,
    opacity: 0.92,
  });
  private readonly matBumperLine = new THREE.LineBasicMaterial({
    color: 0xfdba74,
    transparent: true,
    opacity: 0.85,
    depthTest: false,
  });
  private readonly matOpeningLine = new THREE.LineBasicMaterial({
    color: 0xf87171,
    transparent: true,
    opacity: 0.92,
    depthTest: false,
  });
  private readonly matProp = new THREE.MeshBasicMaterial({
    color: 0x2dd4bf,
    depthTest: false,
    transparent: true,
    opacity: 0.85,
  });
  private readonly matTee = new THREE.MeshBasicMaterial({
    color: 0x22c55e,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  private readonly matCup = new THREE.MeshBasicMaterial({
    color: 0xef4444,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  private readonly matSocket = new THREE.MeshBasicMaterial({
    color: 0x06b6d4,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.82,
  });
  private readonly matRingSelected = new THREE.MeshBasicMaterial({
    color: 0xfacc15,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  private readonly matElevationRing = new THREE.MeshBasicMaterial({
    color: 0xc084fc,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.55,
  });
  private readonly matLine = new THREE.LineBasicMaterial({
    color: 0x7dd3fc,
    transparent: true,
    opacity: 0.75,
    depthTest: false,
  });

  private readonly raycaster = new THREE.Raycaster();
  private readonly scratchNdc = new THREE.Vector2();
  private readonly scratchPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly scratchHit = new THREE.Vector3();
  private readonly lineGeos: THREE.BufferGeometry[] = [];

  constructor() {
    this.group.name = 'designer-gizmos';
    this.group.visible = false;

    this.ringGeo.rotateX(-Math.PI / 2);
    this.socketRingGeo.rotateX(-Math.PI / 2);
    this.radiusRingGeo.rotateX(-Math.PI / 2);

    this.gridHelper = new THREE.GridHelper(28, 28, 0x38bdf8, 0x1e293b);
    this.gridHelper.position.y = -0.045;
    const gridMats = Array.isArray(this.gridHelper.material)
      ? this.gridHelper.material
      : [this.gridHelper.material];
    for (const m of gridMats) {
      m.transparent = true;
      m.opacity = 0.28;
    }

    this.group.add(this.gridHelper);
    this.group.add(this.dynamicGroup);
  }

  private clearDynamic(): void {
    this.pickables.length = 0;
    while (this.dynamicGroup.children.length > 0) {
      this.dynamicGroup.remove(this.dynamicGroup.children[0]);
    }
    for (const geo of this.lineGeos) {
      geo.dispose();
    }
    this.lineGeos.length = 0;
  }

  private isSameSelection(
    a: DesignerSelection | null,
    b: DesignerSelection
  ): boolean {
    if (!a) return false;
    return a.kind === b.kind && a.id === b.id && a.subIndex === b.subIndex;
  }

  private addHandle(
    pos: Vec3Tuple,
    selection: DesignerSelection,
    activeSelection: DesignerSelection | null,
    baseMat: THREE.Material,
    small = false,
    yOffset = 0.24
  ): void {
    const selected = this.isSameSelection(activeSelection, selection);
    const mesh = new THREE.Mesh(
      small ? this.smallSphereGeo : this.sphereGeo,
      selected ? this.matSelected : baseMat
    );
    mesh.position.set(pos[0], pos[1] + yOffset, pos[2]);
    mesh.renderOrder = selected ? 26 : 22;
    if (selected) {
      mesh.scale.setScalar(1.3);
    }
    const data: HandleUserData = {
      selection,
      anchorY: pos[1],
    };
    mesh.userData = data;
    this.dynamicGroup.add(mesh);
    this.pickables.push(mesh);

    if (selected) {
      const ring = new THREE.Mesh(this.ringGeo, this.matRingSelected);
      ring.position.set(pos[0], pos[1] + 0.03, pos[2]);
      ring.scale.setScalar(1.55);
      ring.renderOrder = 25;
      this.dynamicGroup.add(ring);
    }
  }

  rebuild(
    hole: HoleDefinition | null,
    selection: DesignerSelection | null,
    tool: DesignerToolMode,
    visible: boolean,
    pendingWallPointA?: { position: Vec3Tuple; ownerId?: string } | null,
    polygonInsertAnchor?: PolygonInsertAnchor | null
  ): void {
    this.group.visible = visible;
    this.clearDynamic();
    if (!visible || !hole) return;

    // 1. Magnetic sockets on modular pieces & splines
    if (tool === 'place_piece' || tool === 'place_spline' || tool === 'select') {
      const sockets = collectHoleSockets(hole);
      for (const { socket } of sockets) {
        if (socket.name !== 'entry' && socket.name !== 'exit') continue;
        const ring = new THREE.Mesh(this.socketRingGeo, this.matSocket);
        ring.position.set(
          socket.position[0],
          socket.position[1] + 0.035,
          socket.position[2]
        );
        ring.renderOrder = 20;
        this.dynamicGroup.add(ring);
      }
    }

    // 1b. Magnetic auto-join snap points for standalone bumper walls
    if (tool === 'place_bumper') {
      const snaps = collectBumperSnapPoints(hole);
      for (const s of snaps) {
        const ring = new THREE.Mesh(this.socketRingGeo, this.matSocket);
        ring.position.set(s.position[0], s.position[1] + 0.04, s.position[2]);
        ring.scale.setScalar(0.85);
        ring.renderOrder = 20;
        this.dynamicGroup.add(ring);
      }
    }

    // 2. Tee & Cup handles
    this.addHandle(
      hole.tee.position,
      { kind: 'tee', id: 'tee' },
      selection,
      this.matTee,
      false,
      0.26
    );
    for (const cup of hole.cups) {
      this.addHandle(
        cup.position,
        { kind: 'cup', id: cup.id },
        selection,
        this.matCup,
        false,
        0.26
      );
    }

    // 3. Modular pieces (center handle)
    for (const piece of hole.pieces) {
      this.addHandle(
        piece.position,
        { kind: 'piece', id: piece.id },
        selection,
        this.matPiece,
        false,
        0.28
      );
    }

    // 4. Splines (polyline + every control point handle)
    for (const sp of hole.splines) {
      if (sp.points.length >= 2) {
        const linePts = sp.points.map(
          (pt) => new THREE.Vector3(pt.position[0], pt.position[1] + 0.22, pt.position[2])
        );
        const geo = new THREE.BufferGeometry().setFromPoints(linePts);
        this.lineGeos.push(geo);
        const line = new THREE.Line(geo, this.matLine);
        line.renderOrder = 21;
        this.dynamicGroup.add(line);
      }
      for (let i = 0; i < sp.points.length; i++) {
        this.addHandle(
          sp.points[i].position,
          { kind: 'spline_point', id: sp.id, subIndex: i },
          selection,
          this.matSpline,
          true,
          0.22
        );
      }
    }

    // 5. Polygons (center handle + vertex handles + elevation node pins & radius rings)
    for (const poly of hole.polygons) {
      this.addHandle(
        poly.position,
        { kind: 'polygon', id: poly.id },
        selection,
        this.matPolygon,
        false,
        0.28
      );

      const showVerts =
        selection?.id === poly.id ||
        poly.surface === 'fairway' ||
        poly.surface === 'sand' ||
        poly.surface === 'ice' ||
        poly.surface === 'boost';

      if (showVerts) {
        // Draw polygon perimeter guide (especially helpful while drawing points 1..3!)
        if (poly.vertices.length >= 2) {
          const outlinePts = poly.vertices.map(
            (v) =>
              new THREE.Vector3(
                poly.position[0] + v.x,
                poly.position[1] + 0.16,
                poly.position[2] + v.z
              )
          );
          if (poly.vertices.length >= 3) {
            outlinePts.push(outlinePts[0].clone());
          }
          const geo = new THREE.BufferGeometry().setFromPoints(outlinePts);
          this.lineGeos.push(geo);
          const line = new THREE.Line(geo, this.matLine);
          line.renderOrder = 20;
          this.dynamicGroup.add(line);
        }

        // Highlight active polygon draw insertion edge & starting vertex side!
        if (
          polygonInsertAnchor &&
          polygonInsertAnchor.polyId === poly.id &&
          poly.vertices.length >= 2
        ) {
          const n = poly.vertices.length;
          const eIdx = Math.max(0, Math.min(n - 1, polygonInsertAnchor.edgeIndex));
          const startIdx =
            polygonInsertAnchor.direction === 'forward' ? eIdx : (eIdx + 1) % n;
          const nextIdx =
            polygonInsertAnchor.direction === 'forward' ? (eIdx + 1) % n : eIdx;
          const vStart = poly.vertices[startIdx];
          const vNext = poly.vertices[nextIdx];
          const sx = poly.position[0] + vStart.x;
          const sz = poly.position[2] + vStart.z;
          const nx = poly.position[0] + vNext.x;
          const nz = poly.position[2] + vNext.z;

          const activeGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(sx, poly.position[1] + 0.24, sz),
            new THREE.Vector3(nx, poly.position[1] + 0.24, nz),
          ]);
          this.lineGeos.push(activeGeo);
          const activeLine = new THREE.Line(activeGeo, this.matBumperLine);
          activeLine.renderOrder = 25;
          this.dynamicGroup.add(activeLine);

          // Glowing side-direction dot 28% along the chosen wall from the starting vertex
          const dx = nx - sx;
          const dz = nz - sz;
          const edgeLen = Math.hypot(dx, dz);
          const offsetFrac = edgeLen > 0.05 ? Math.min(0.35, 0.38 / edgeLen) : 0.25;
          const sideDot = new THREE.Mesh(this.smallSphereGeo, this.matSelected);
          sideDot.position.set(
            sx + dx * offsetFrac,
            poly.position[1] + 0.25,
            sz + dz * offsetFrac
          );
          sideDot.scale.setScalar(0.85);
          sideDot.renderOrder = 26;
          this.dynamicGroup.add(sideDot);
        }

        for (let i = 0; i < poly.vertices.length; i++) {
          const v = poly.vertices[i];
          const wx = poly.position[0] + v.x;
          const wz = poly.position[2] + v.z;
          this.addHandle(
            [wx, poly.position[1], wz],
            { kind: 'polygon_vertex', id: poly.id, subIndex: i },
            selection,
            this.matPolygon,
            true,
            0.18
          );

          // Draggable cyan Bézier curve handle + tangent legs on curved edges!
          if (v.curveControl && poly.vertices.length >= 2) {
            const nextV = poly.vertices[(i + 1) % poly.vertices.length];
            const cx = poly.position[0] + v.curveControl[0];
            const cz = poly.position[2] + v.curveControl[1];
            const cGeo = new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(wx, poly.position[1] + 0.19, wz),
              new THREE.Vector3(cx, poly.position[1] + 0.22, cz),
              new THREE.Vector3(
                poly.position[0] + nextV.x,
                poly.position[1] + 0.19,
                poly.position[2] + nextV.z
              ),
            ]);
            this.lineGeos.push(cGeo);
            const cLine = new THREE.Line(cGeo, this.matLine);
            cLine.renderOrder = 21;
            this.dynamicGroup.add(cLine);

            this.addHandle(
              [cx, poly.position[1], cz],
              { kind: 'polygon_curve', id: poly.id, subIndex: i },
              selection,
              this.matSpline,
              true,
              0.22
            );
          }
        }
      }

      if (poly.elevationNodes) {
        for (let i = 0; i < poly.elevationNodes.length; i++) {
          const node = poly.elevationNodes[i];
          const wx = poly.position[0] + node.x;
          const wy = poly.position[1] + Math.max(0, node.deltaY);
          const wz = poly.position[2] + node.z;
          this.addHandle(
            [wx, wy, wz],
            { kind: 'elevation', id: poly.id, subIndex: i },
            selection,
            this.matElevation,
            true,
            0.22
          );

          const pin = new THREE.Mesh(this.pinGeo, this.matElevation);
          pin.position.set(wx, poly.position[1] + 0.21, wz);
          pin.renderOrder = 20;
          this.dynamicGroup.add(pin);

          const rRing = new THREE.Mesh(this.radiusRingGeo, this.matElevationRing);
          rRing.position.set(wx, poly.position[1] + 0.03, wz);
          rRing.scale.setScalar(Math.max(0.3, node.radius));
          rRing.renderOrder = 20;
          this.dynamicGroup.add(rRing);
        }
      }
    }

    // 5b. Hole-wide Elevation Sculpt Nodes (deform existing modular pieces, splines & polygons!)
    if (hole.elevationNodes) {
      for (let i = 0; i < hole.elevationNodes.length; i++) {
        const node = hole.elevationNodes[i];
        const wx = node.x;
        const wy = Math.max(0, node.deltaY);
        const wz = node.z;
        this.addHandle(
          [wx, wy, wz],
          { kind: 'hole_elevation', id: 'hole', subIndex: i },
          selection,
          this.matElevation,
          true,
          0.22
        );

        const pin = new THREE.Mesh(this.pinGeo, this.matElevation);
        pin.position.set(wx, 0.21, wz);
        pin.renderOrder = 20;
        this.dynamicGroup.add(pin);

        const rRing = new THREE.Mesh(this.radiusRingGeo, this.matElevationRing);
        rRing.position.set(wx, 0.03, wz);
        rRing.scale.setScalar(Math.max(0.3, node.radius));
        rRing.renderOrder = 20;
        this.dynamicGroup.add(rRing);
      }
    }

    // 6. Standalone Line & Spline Bumper Walls
    if (hole.bumpers) {
      for (const bm of hole.bumpers) {
        if (bm.points.length >= 2) {
          const linePts = bm.points.map(
            (pt) => new THREE.Vector3(pt[0], pt[1] + 0.2, pt[2])
          );
          if (bm.closed && bm.points.length >= 3) {
            linePts.push(linePts[0].clone());
          }
          const geo = new THREE.BufferGeometry().setFromPoints(linePts);
          this.lineGeos.push(geo);
          const line = new THREE.Line(geo, this.matBumperLine);
          line.renderOrder = 21;
          this.dynamicGroup.add(line);
        }
        for (let i = 0; i < bm.points.length; i++) {
          this.addHandle(
            bm.points[i],
            { kind: 'bumper_point', id: bm.id, subIndex: i },
            selection,
            this.matBumper,
            true,
            0.2
          );
        }
      }
    }

    // 6b. Two-point perimeter wall openings (Remove Wall spans with draggable A/B handles!)
    if (hole.wallOpenings) {
      for (const op of hole.wallOpenings) {
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(op.pointA[0], op.pointA[1] + 0.16, op.pointA[2]),
          new THREE.Vector3(op.pointB[0], op.pointB[1] + 0.16, op.pointB[2]),
        ]);
        this.lineGeos.push(geo);
        const line = new THREE.Line(geo, this.matOpeningLine);
        line.renderOrder = 22;
        this.dynamicGroup.add(line);

        this.addHandle(
          op.pointA,
          { kind: 'wall_opening_a', id: op.id },
          selection,
          this.matCup,
          true,
          0.18
        );
        this.addHandle(
          op.pointB,
          { kind: 'wall_opening_b', id: op.id },
          selection,
          this.matCup,
          true,
          0.18
        );
      }
    }

    // 6c. Pending Point A marker while placing a 2-point Remove/Add Wall span
    if (pendingWallPointA) {
      const p = pendingWallPointA.position;
      const pinMesh = new THREE.Mesh(this.sphereGeo, this.matSelected);
      pinMesh.position.set(p[0], p[1] + 0.22, p[2]);
      pinMesh.renderOrder = 26;
      this.dynamicGroup.add(pinMesh);

      const ring = new THREE.Mesh(this.ringGeo, this.matRingSelected);
      ring.position.set(p[0], p[1] + 0.04, p[2]);
      ring.scale.setScalar(1.65);
      ring.renderOrder = 26;
      this.dynamicGroup.add(ring);
    }

    // 7. Obstacles (with two-point span handles on sliding gates!)
    for (const obs of hole.obstacles) {
      if (obs.kind === 'sliding_gate') {
        let pA = obs.pointA;
        let pB = obs.pointB;
        if (!pA || !pB) {
          const spec = resolveSlidingGateSpec(obs);
          const rad = (spec.yawDeg * Math.PI) / 180;
          const rx = Math.cos(rad) * spec.postOffset;
          const rz = -Math.sin(rad) * spec.postOffset;
          pA = [spec.center[0] - rx, spec.center[1], spec.center[2] - rz];
          pB = [spec.center[0] + rx, spec.center[1], spec.center[2] + rz];
        }
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(pA[0], pA[1] + 0.28, pA[2]),
          new THREE.Vector3(pB[0], pB[1] + 0.28, pB[2]),
        ]);
        this.lineGeos.push(geo);
        const line = new THREE.Line(geo, this.matBumperLine);
        line.renderOrder = 21;
        this.dynamicGroup.add(line);

        this.addHandle(
          pA,
          { kind: 'obstacle_point', id: obs.id, subIndex: 0 },
          selection,
          this.matObstacle,
          true,
          0.3
        );
        this.addHandle(
          pB,
          { kind: 'obstacle_point', id: obs.id, subIndex: 1 },
          selection,
          this.matObstacle,
          true,
          0.3
        );
      }

      this.addHandle(
        obs.position,
        { kind: 'obstacle', id: obs.id },
        selection,
        this.matObstacle,
        false,
        0.34
      );
    }

    // 7. Props
    for (const prop of hole.props) {
      this.addHandle(
        prop.position,
        { kind: 'prop', id: prop.id },
        selection,
        this.matProp,
        true,
        0.38
      );
    }
  }

  /**
   * Raycasts against interactive 3D Designer handles first.
   */
  pickHandle(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): { selection: DesignerSelection; anchorY: number } | null {
    if (!this.group.visible || this.pickables.length === 0) return null;
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return null;
    const data = hits[0].object.userData as HandleUserData | undefined;
    if (!data?.selection) return null;
    return { selection: data.selection, anchorY: data.anchorY };
  }

  /**
   * Raycasts against the live compiled hole meshes (for exact elevation on ramps,
   * greens, splines, and Drop-Ball-Anywhere), falling back to horizontal plane `y = fallbackY`.
   */
  pickSurfaceOrPlane(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    courseRoot: THREE.Object3D | null,
    fallbackY = 0
  ): { position: Vec3Tuple; hitSurface: boolean } | null {
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);

    if (courseRoot) {
      const hits = this.raycaster.intersectObject(courseRoot, true);
      for (const hit of hits) {
        if (!hit.object.visible) continue;
        // Prefer upward-facing surfaces (avoid hitting undersides/vertical walls when dropping)
        if (hit.face && hit.face.normal.y < 0.25) continue;
        return {
          position: [hit.point.x, hit.point.y, hit.point.z],
          hitSurface: true,
        };
      }
    }

    this.scratchPlane.constant = -fallbackY;
    const hit = this.raycaster.ray.intersectPlane(
      this.scratchPlane,
      this.scratchHit
    );
    if (!hit) return null;
    return {
      position: [hit.x, fallbackY, hit.z],
      hitSurface: false,
    };
  }

  /**
   * Raycasts purely onto the horizontal drag plane `y = planeY` (stable during handle drags).
   */
  pickHorizontalPlane(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    planeY = 0
  ): Vec3Tuple | null {
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    this.scratchPlane.constant = -planeY;
    const hit = this.raycaster.ray.intersectPlane(
      this.scratchPlane,
      this.scratchHit
    );
    if (!hit) return null;
    return [hit.x, planeY, hit.z];
  }

  dispose(): void {
    this.clearDynamic();
    this.sphereGeo.dispose();
    this.smallSphereGeo.dispose();
    this.ringGeo.dispose();
    this.socketRingGeo.dispose();
    this.radiusRingGeo.dispose();
    this.pinGeo.dispose();
    this.matSelected.dispose();
    this.matPiece.dispose();
    this.matSpline.dispose();
    this.matPolygon.dispose();
    this.matElevation.dispose();
    this.matObstacle.dispose();
    this.matBumper.dispose();
    this.matBumperLine.dispose();
    this.matOpeningLine.dispose();
    this.matProp.dispose();
    this.matTee.dispose();
    this.matCup.dispose();
    this.matSocket.dispose();
    this.matRingSelected.dispose();
    this.matElevationRing.dispose();
    this.matLine.dispose();
    this.gridHelper.geometry.dispose();
  }
}
