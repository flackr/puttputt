import * as THREE from 'three';
import type { Vec3Tuple } from '../core/types.ts';
import { buildModularPiece } from '../course/modular-pieces.ts';
import { resolveSlidingGateSpec, type HoleDefinition } from '../course/schema.ts';
import {
  getAnchorableIdFromSelection,
  listAnchorableObjects,
} from './anchors.ts';
import type {
  DesignerSelection,
  DesignerToolMode,
  GizmoActionKind,
} from './editor-state.ts';
import { collectHoleSockets } from './piece-palette.ts';
import {
  collectBumperSnapPoints,
  type PolygonInsertAnchor,
} from './shape-tools.ts';

interface HandleUserData {
  selection: DesignerSelection;
  anchorPos: Vec3Tuple;
  action: GizmoActionKind;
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
  private readonly coneGeo = new THREE.ConeGeometry(0.12, 0.28, 10);
  private readonly octaGeo = new THREE.OctahedronGeometry(0.14, 0);
  private readonly torusKnobGeo = new THREE.TorusGeometry(0.13, 0.04, 8, 16);
  private readonly barGeo = new THREE.BoxGeometry(0.24, 0.09, 0.14);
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
  private readonly matAnchorParentLine = new THREE.LineBasicMaterial({
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
  });
  private readonly matAnchorChildLine = new THREE.LineBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.72,
    depthTest: false,
  });
  private readonly matAnchorParentRing = new THREE.MeshBasicMaterial({
    color: 0x22d3ee,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.9,
  });

  private readonly raycaster = new THREE.Raycaster();
  private readonly scratchNdc = new THREE.Vector2();
  private readonly scratchPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly scratchVertPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  private readonly scratchHit = new THREE.Vector3();
  private readonly scratchCamDir = new THREE.Vector3();
  private readonly scratchVertNormal = new THREE.Vector3();
  private readonly scratchAnchor = new THREE.Vector3();
  private readonly lineGeos: THREE.BufferGeometry[] = [];

  constructor() {
    this.group.name = 'designer-gizmos';
    this.group.visible = false;

    this.ringGeo.rotateX(-Math.PI / 2);
    this.socketRingGeo.rotateX(-Math.PI / 2);
    this.radiusRingGeo.rotateX(-Math.PI / 2);
    this.torusKnobGeo.rotateX(-Math.PI / 2);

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
      anchorPos: [...pos],
      action: 'move_xz',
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

  /**
   * Adds a contextual shape-hinted parameter handle (▲ elevation cone, ↻ yaw knob,
   * ◆ stretch/radius diamond, ▬ width/bank/tilt bar) tied to the active selection.
   */
  private addActionHandle(
    handlePos: Vec3Tuple,
    anchorPos: Vec3Tuple,
    selection: DesignerSelection,
    action: GizmoActionKind,
    shape: 'cone' | 'octa' | 'torus' | 'bar',
    mat: THREE.Material,
    stemFrom?: Vec3Tuple
  ): void {
    const geo =
      shape === 'cone'
        ? this.coneGeo
        : shape === 'octa'
          ? this.octaGeo
          : shape === 'torus'
            ? this.torusKnobGeo
            : this.barGeo;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(handlePos[0], handlePos[1], handlePos[2]);
    mesh.renderOrder = 28;
    const data: HandleUserData = {
      selection,
      anchorPos: [...anchorPos],
      action,
    };
    mesh.userData = data;
    this.dynamicGroup.add(mesh);
    this.pickables.push(mesh);

    if (stemFrom) {
      const stemGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(stemFrom[0], stemFrom[1], stemFrom[2]),
        new THREE.Vector3(handlePos[0], handlePos[1], handlePos[2]),
      ]);
      this.lineGeos.push(stemGeo);
      const stem = new THREE.Line(stemGeo, this.matLine);
      stem.renderOrder = 27;
      this.dynamicGroup.add(stem);
    }
  }

  private addContextualSelectionHandles(
    hole: HoleDefinition,
    selection: DesignerSelection
  ): void {
    const addElevArrow = (base: Vec3Tuple): void => {
      const top: Vec3Tuple = [base[0], base[1] + 0.78, base[2]];
      this.addActionHandle(
        top,
        base,
        selection,
        'move_y',
        'cone',
        this.matTee,
        [base[0], base[1] + 0.22, base[2]]
      );
    };

    const addYawKnob = (base: Vec3Tuple, yawDeg: number, dist = 1.15): void => {
      const rad = (yawDeg * Math.PI) / 180;
      const fx = -Math.sin(rad);
      const fz = -Math.cos(rad);
      const knob: Vec3Tuple = [
        base[0] + fx * dist,
        base[1] + 0.24,
        base[2] + fz * dist,
      ];
      this.addActionHandle(
        knob,
        base,
        selection,
        'rotate_yaw',
        'torus',
        this.matSpline,
        [base[0], base[1] + 0.24, base[2]]
      );
    };

    if (selection.kind === 'tee') {
      addElevArrow(hole.tee.position);
      addYawKnob(hole.tee.position, hole.tee.yawDeg, 0.95);
      return;
    }

    if (selection.kind === 'cup') {
      const cup =
        hole.cups.find((c) => c.id === selection.id) ?? hole.cups[0];
      if (cup) addElevArrow(cup.position);
      return;
    }

    if (selection.kind === 'piece') {
      const p = hole.pieces.find((x) => x.id === selection.id);
      if (!p) return;
      addElevArrow(p.position);
      addYawKnob(p.position, p.yawDeg, 1.1);
      if (p.kind !== 'green_pad') {
        const built = buildModularPiece(p, { deferCurbs: true });
        const exitSocket = built.sockets.find((s) => s.name === 'exit');
        if (exitSocket) {
          const ex = exitSocket.position;
          // ◆ Exit stretch / curve handle
          this.addActionHandle(
            [ex[0], ex[1] + 0.24, ex[2]],
            ex,
            selection,
            'piece_exit',
            'octa',
            this.matPiece,
            [ex[0], ex[1] + 0.04, ex[2]]
          );
          // ▲ Exit rise (deltaY) arrow right above exit!
          this.addActionHandle(
            [ex[0], ex[1] + 0.72, ex[2]],
            ex,
            selection,
            'piece_rise',
            'cone',
            this.matTee,
            [ex[0], ex[1] + 0.26, ex[2]]
          );
        }
        // Side Width (▬ horizontal) & Bank (▲ vertical) handles on right/left edges at midpoint!
        const yawRad = (p.yawDeg * Math.PI) / 180;
        const cosY = Math.cos(yawRad);
        const sinY = Math.sin(yawRad);
        const hw = (p.width ?? 2.0) * 0.5;
        const midLen = (p.length ?? 3.0) * 0.5;
        const midY = p.position[1] + (p.deltaY ?? 0) * 0.5;
        const isCurved = Math.abs(p.angleDeg ?? (p.kind === 'curve' ? 90 : 0)) > 0.5;
        if (!isCurved) {
          const rightMid: Vec3Tuple = [
            p.position[0] + hw * cosY - midLen * sinY,
            midY,
            p.position[2] - hw * sinY - midLen * cosY,
          ];
          const leftMid: Vec3Tuple = [
            p.position[0] - hw * cosY - midLen * sinY,
            midY,
            p.position[2] + hw * sinY - midLen * cosY,
          ];
          this.addActionHandle(
            [rightMid[0], rightMid[1] + 0.22, rightMid[2]],
            rightMid,
            selection,
            'piece_width',
            'bar',
            this.matBumper
          );
          this.addActionHandle(
            [leftMid[0], leftMid[1] + 0.52, leftMid[2]],
            leftMid,
            selection,
            'piece_bank',
            'cone',
            this.matElevation,
            [leftMid[0], leftMid[1] + 0.08, leftMid[2]]
          );
        }
      }
      return;
    }

    if (selection.kind === 'spline') {
      const sp = hole.splines.find((x) => x.id === selection.id);
      if (sp && sp.points.length > 0) {
        const mid = sp.points[Math.floor(sp.points.length / 2)].position;
        addElevArrow(mid);
      }
      return;
    }

    if (selection.kind === 'spline_point' && selection.subIndex !== undefined) {
      const sp = hole.splines.find((x) => x.id === selection.id);
      const pt = sp?.points[selection.subIndex];
      if (pt) addElevArrow(pt.position);
      return;
    }

    if (selection.kind === 'polygon') {
      const poly = hole.polygons.find((x) => x.id === selection.id);
      if (!poly) return;
      addElevArrow(poly.position);
      // Tilt X & Tilt Z bars at +X and +Z offsets for visual plane tilting!
      const tiltXSlope = Math.tan(((poly.tiltXDeg ?? 0) * Math.PI) / 180);
      const tiltZSlope = Math.tan(((poly.tiltZDeg ?? 0) * Math.PI) / 180);
      const spanX = Math.min(
        2.2,
        Math.max(0.85, Math.max(...poly.vertices.map((v) => Math.abs(v.x))) * 0.7)
      );
      const spanZ = Math.min(
        2.2,
        Math.max(0.85, Math.max(...poly.vertices.map((v) => Math.abs(v.z))) * 0.7)
      );
      const txPos: Vec3Tuple = [
        poly.position[0] + spanX,
        poly.position[1] + spanX * tiltXSlope,
        poly.position[2],
      ];
      const tzPos: Vec3Tuple = [
        poly.position[0],
        poly.position[1] + spanZ * tiltZSlope,
        poly.position[2] + spanZ,
      ];
      this.addActionHandle(
        [txPos[0], txPos[1] + 0.36, txPos[2]],
        txPos,
        selection,
        'poly_tilt_x',
        'bar',
        this.matElevation,
        [poly.position[0], poly.position[1] + 0.26, poly.position[2]]
      );
      this.addActionHandle(
        [tzPos[0], tzPos[1] + 0.36, tzPos[2]],
        tzPos,
        selection,
        'poly_tilt_z',
        'bar',
        this.matSpline,
        [poly.position[0], poly.position[1] + 0.26, poly.position[2]]
      );
      return;
    }

    if (selection.kind === 'polygon_vertex' && selection.subIndex !== undefined) {
      const poly = hole.polygons.find((x) => x.id === selection.id);
      const v = poly?.vertices[selection.subIndex];
      if (poly && v) {
        const tiltXSlope = Math.tan(((poly.tiltXDeg ?? 0) * Math.PI) / 180);
        const tiltZSlope = Math.tan(((poly.tiltZDeg ?? 0) * Math.PI) / 180);
        const wy =
          poly.position[1] + (v.y ?? 0) + v.x * tiltXSlope + v.z * tiltZSlope;
        addElevArrow([poly.position[0] + v.x, wy, poly.position[2] + v.z]);
      }
      return;
    }

    if (selection.kind === 'bumper_point' && selection.subIndex !== undefined) {
      const bm = hole.bumpers?.find((x) => x.id === selection.id);
      const pt = bm?.points[selection.subIndex];
      if (pt) addElevArrow(pt);
      return;
    }

    if (
      (selection.kind === 'hole_elevation' || selection.kind === 'elevation') &&
      selection.subIndex !== undefined
    ) {
      const poly =
        selection.kind === 'elevation'
          ? hole.polygons.find((x) => x.id === selection.id)
          : null;
      const node =
        selection.kind === 'hole_elevation'
          ? hole.elevationNodes?.[selection.subIndex]
          : poly?.elevationNodes?.[selection.subIndex];
      if (node) {
        const baseY = poly ? poly.position[1] : (node.baseY ?? 0);
        const cx = poly ? poly.position[0] + node.x : node.x;
        const cy = baseY + node.deltaY;
        const cz = poly ? poly.position[2] + node.z : node.z;
        addElevArrow([cx, cy, cz]);
        // ◆ Radius handle sitting right on the purple radius ring!
        const rPos: Vec3Tuple = [cx + node.radius, baseY, cz];
        this.addActionHandle(
          [rPos[0], rPos[1] + 0.2, rPos[2]],
          rPos,
          selection,
          'sculpt_radius',
          'octa',
          this.matElevation
        );
      }
      return;
    }

    if (selection.kind === 'obstacle') {
      const obs = hole.obstacles.find((x) => x.id === selection.id);
      if (!obs) return;
      addElevArrow(obs.position);
      if (obs.kind !== 'sliding_gate' && obs.kind !== 'bumper_pin') {
        addYawKnob(obs.position, obs.yawDeg ?? 0, 1.0);
      }
      if (
        obs.radius !== undefined ||
        obs.kind === 'bumper_block' ||
        obs.kind === 'rotating_sweeper'
      ) {
        const r =
          obs.radius ?? Math.max(0.35, (obs.size?.[0] ?? 1.0) * 0.5);
        const rPos: Vec3Tuple = [
          obs.position[0] + r,
          obs.position[1],
          obs.position[2],
        ];
        this.addActionHandle(
          [rPos[0], rPos[1] + 0.24, rPos[2]],
          rPos,
          selection,
          'obstacle_radius',
          'octa',
          this.matObstacle,
          [obs.position[0], obs.position[1] + 0.24, obs.position[2]]
        );
      }
      return;
    }

    if (selection.kind === 'prop') {
      const pr = hole.props.find((x) => x.id === selection.id);
      if (pr) {
        addElevArrow(pr.position);
        addYawKnob(pr.position, pr.yawDeg ?? 0, 0.95);
      }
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
        const tiltXSlope = Math.tan(
          (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
        );
        const tiltZSlope = Math.tan(
          (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
        );
        const polyVertY = (vx: number, vz: number, vy = 0): number =>
          poly.position[1] + vy + vx * tiltXSlope + vz * tiltZSlope;

        // Draw polygon perimeter guide (especially helpful while drawing points 1..3!)
        if (poly.vertices.length >= 2) {
          const outlinePts = poly.vertices.map(
            (v) =>
              new THREE.Vector3(
                poly.position[0] + v.x,
                polyVertY(v.x, v.z, v.y ?? 0) + 0.16,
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
          const sy = polyVertY(vStart.x, vStart.z, vStart.y ?? 0);
          const sz = poly.position[2] + vStart.z;
          const nx = poly.position[0] + vNext.x;
          const ny = polyVertY(vNext.x, vNext.z, vNext.y ?? 0);
          const nz = poly.position[2] + vNext.z;

          const activeGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(sx, sy + 0.24, sz),
            new THREE.Vector3(nx, ny + 0.24, nz),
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
            sy + (ny - sy) * offsetFrac + 0.25,
            sz + dz * offsetFrac
          );
          sideDot.scale.setScalar(0.85);
          sideDot.renderOrder = 26;
          this.dynamicGroup.add(sideDot);
        }

        for (let i = 0; i < poly.vertices.length; i++) {
          const v = poly.vertices[i];
          const wx = poly.position[0] + v.x;
          const wy = polyVertY(v.x, v.z, v.y ?? 0);
          const wz = poly.position[2] + v.z;
          this.addHandle(
            [wx, wy, wz],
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
            const cy = polyVertY(
              v.curveControl[0],
              v.curveControl[1],
              ((v.y ?? 0) + (nextV.y ?? 0)) * 0.5
            );
            const nextY = polyVertY(nextV.x, nextV.z, nextV.y ?? 0);
            const cGeo = new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(wx, wy + 0.19, wz),
              new THREE.Vector3(cx, cy + 0.22, cz),
              new THREE.Vector3(
                poly.position[0] + nextV.x,
                nextY + 0.19,
                poly.position[2] + nextV.z
              ),
            ]);
            this.lineGeos.push(cGeo);
            const cLine = new THREE.Line(cGeo, this.matLine);
            cLine.renderOrder = 21;
            this.dynamicGroup.add(cLine);

            this.addHandle(
              [cx, cy, cz],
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
        const baseY = node.baseY ?? 0;
        const wx = node.x;
        const wy = baseY + Math.max(0, node.deltaY);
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
        pin.position.set(wx, baseY + 0.21, wz);
        pin.renderOrder = 20;
        this.dynamicGroup.add(pin);

        const rRing = new THREE.Mesh(this.radiusRingGeo, this.matElevationRing);
        rRing.position.set(wx, baseY + 0.03, wz);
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

    // 8. Contextual visual parameter handles around ONLY the active selection
    if (selection) {
      this.addContextualSelectionHandles(hole, selection);

      // 8b. Anchor hierarchy tether lines (cyan to parent, emerald to direct children)
      const selAnchorId = getAnchorableIdFromSelection(selection, hole);
      if (selAnchorId) {
        const allObjs = listAnchorableObjects(hole);
        const byId = new Map(allObjs.map((o) => [o.id, o]));
        const selObj = byId.get(selAnchorId);
        if (selObj) {
          if (selObj.anchorId) {
            const parentObj = byId.get(selObj.anchorId);
            if (parentObj) {
              const geo = new THREE.BufferGeometry().setFromPoints([
                new THREE.Vector3(
                  selObj.position[0],
                  selObj.position[1] + 0.34,
                  selObj.position[2]
                ),
                new THREE.Vector3(
                  parentObj.position[0],
                  parentObj.position[1] + 0.34,
                  parentObj.position[2]
                ),
              ]);
              this.lineGeos.push(geo);
              const tether = new THREE.Line(geo, this.matAnchorParentLine);
              tether.renderOrder = 27;
              this.dynamicGroup.add(tether);

              const parentRing = new THREE.Mesh(
                this.ringGeo,
                this.matAnchorParentRing
              );
              parentRing.position.set(
                parentObj.position[0],
                parentObj.position[1] + 0.05,
                parentObj.position[2]
              );
              parentRing.scale.setScalar(1.4);
              parentRing.renderOrder = 26;
              this.dynamicGroup.add(parentRing);
            }
          }
          for (const obj of allObjs) {
            if (obj.anchorId !== selAnchorId) continue;
            const geo = new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(
                selObj.position[0],
                selObj.position[1] + 0.34,
                selObj.position[2]
              ),
              new THREE.Vector3(
                obj.position[0],
                obj.position[1] + 0.34,
                obj.position[2]
              ),
            ]);
            this.lineGeos.push(geo);
            const childTether = new THREE.Line(geo, this.matAnchorChildLine);
            childTether.renderOrder = 26;
            this.dynamicGroup.add(childTether);
          }
        }
      }
    }
  }

  /**
   * Raycasts against interactive 3D Designer handles first.
   */
  pickHandle(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): {
    selection: DesignerSelection;
    anchorPos: Vec3Tuple;
    anchorY: number;
    action: GizmoActionKind;
  } | null {
    if (!this.group.visible || this.pickables.length === 0) return null;
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return null;
    const data = hits[0].object.userData as HandleUserData | undefined;
    if (!data?.selection) return null;
    return {
      selection: data.selection,
      anchorPos: [...data.anchorPos],
      anchorY: data.anchorPos[1],
      action: data.action,
    };
  }

  /**
   * Intersects pointer ray with a camera-facing vertical plane through `anchorPos`
   * for smooth 1:1 world-meter elevation / vertical parameter drags from any camera angle.
   */
  pickVerticalAxis(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    anchorPos: Vec3Tuple
  ): Vec3Tuple | null {
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    camera.getWorldDirection(this.scratchCamDir);
    this.scratchVertNormal.set(this.scratchCamDir.x, 0, this.scratchCamDir.z);
    if (this.scratchVertNormal.lengthSq() < 1e-4) {
      this.scratchVertNormal.set(0, 0, 1);
    } else {
      this.scratchVertNormal.normalize();
    }
    this.scratchAnchor.set(anchorPos[0], anchorPos[1], anchorPos[2]);
    this.scratchVertPlane.setFromNormalAndCoplanarPoint(
      this.scratchVertNormal,
      this.scratchAnchor
    );
    const hit = this.raycaster.ray.intersectPlane(
      this.scratchVertPlane,
      this.scratchHit
    );
    if (!hit) return null;
    return [anchorPos[0], hit.y, anchorPos[2]];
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

    this.scratchPlane.normal.set(0, 1, 0);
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
    this.scratchPlane.normal.set(0, 1, 0);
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
    this.coneGeo.dispose();
    this.octaGeo.dispose();
    this.torusKnobGeo.dispose();
    this.barGeo.dispose();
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
    this.matAnchorParentLine.dispose();
    this.matAnchorChildLine.dispose();
    this.matAnchorParentRing.dispose();
    this.gridHelper.geometry.dispose();
  }
}
