import * as THREE from 'three';
import type { EntityOwnerRef, Vec3Tuple } from '../core/types.ts';
import {
  pointInPolygon2D,
  samplePolygonPerimeter,
  samplePolygonSurfaceLocalY,
} from '../course/freeform-geometry.ts';
import { buildModularPiece } from '../course/modular-pieces.ts';
import {
  resolveSlidingGateSpec,
  type HoleDefinition,
  type PolygonPointRef,
} from '../course/schema.ts';
import {
  getSolidBasisWorld,
  getSolidWorldCorners,
} from '../course/solid-geometry.ts';
import {
  getAnchorableIdFromSelection,
  listAnchorableObjects,
} from './anchors.ts';
import {
  getSubPointWorldPosition,
  isSubPointSelection,
  type DesignerSelection,
  type DesignerToolMode,
  type GizmoActionKind,
  type PlacementSnapPreview,
} from './editor-state.ts';
import {
  collectGroupDescendantIds,
  findTopLevelGroup,
  getEntityWorldAnchor,
  getEntityWorldBounds,
  getGroupableIdFromSelection,
  getGroupBounds,
  isSelectionLocked,
} from './grouping.ts';
import {
  findMotionOwnerInHole,
  getBumperHandlePosition,
  getEntityHandlePosition,
  getMotionNodePose,
  getPolygonCentroidWorld,
  getPolygonHandlePosition,
  getSplineHandlePosition,
  listAllMotionOwnersInHole,
} from './motion-tools.ts';
import {
  hasActiveMotionPath,
  writePoseMatrix,
} from '../physics/motion-path.ts';
import type { MovingObstacleController } from '../physics/moving-obstacles.ts';
import { collectHoleSockets } from './piece-palette.ts';
import {
  collectBumperSnapPoints,
  pickHoleObjectAt,
  type AltRemoveCandidate,
  type CtrlInsertCandidate,
  type PolygonInsertAnchor,
} from './shape-tools.ts';

interface HandleUserData {
  selection: DesignerSelection;
  anchorPos: Vec3Tuple;
  action: GizmoActionKind;
  axisDir?: Vec3Tuple;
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
  private readonly matConstraintLine = new THREE.LineBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.96,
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
  private readonly matMultiBoxLine = new THREE.LineBasicMaterial({
    color: 0xfacc15,
    transparent: true,
    opacity: 0.96,
    depthTest: false,
  });
  private readonly matMotionNode = new THREE.MeshBasicMaterial({
    color: 0xe879f9,
    depthTest: false,
    transparent: true,
    opacity: 0.96,
  });
  private readonly matMotionLine = new THREE.LineBasicMaterial({
    color: 0xf0abfc,
    transparent: true,
    opacity: 0.95,
    depthTest: false,
  });
  private activeMultiIds = new Set<string>();
  private activeMultiSubKeys = new Set<string>();
  private readonly animatedGizmoRoots: Array<{
    ownerId: string;
    group: THREE.Group;
    invBaseMat: THREE.Matrix4;
  }> = [];
  private readonly entityRootGroup = new Map<string, THREE.Group>();
  private readonly motionRootIds = new Set<string>();
  private readonly scratchPoseMat = new THREE.Matrix4();
  private readonly scratchMatElems = new Float64Array(16);

  // Reusable hover highlight wireframe (pooled LineSegments, zero per-frame allocations!)
  private readonly hoverHighlightGroup = new THREE.Group();
  private readonly hoverLineGeo = new THREE.BufferGeometry();
  private readonly hoverMaxSegs = 256;
  private readonly hoverPositions = new Float32Array(256 * 6);
  private readonly hoverLineMesh: THREE.LineSegments;
  private readonly matHoverLine = new THREE.LineBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.96,
    depthTest: false,
  });
  private lastHoverKey = '';

  // Reusable billboarded circular "+" / "-" modifier hover preview gizmo (zero per-frame allocations!)
  private readonly ctrlPreviewGroup = new THREE.Group();
  private readonly ctrlBadgeGroup = new THREE.Group();
  private readonly ctrlDiscGeo = new THREE.CircleGeometry(0.18, 24);
  private readonly ctrlBorderGeo = new THREE.RingGeometry(0.16, 0.205, 24);
  private readonly ctrlPlusHGeo = new THREE.PlaneGeometry(0.19, 0.048);
  private readonly ctrlPlusVGeo = new THREE.PlaneGeometry(0.048, 0.19);
  private readonly ctrlExtendLineGeo = new THREE.BufferGeometry();
  private readonly ctrlExtendPositions = new Float32Array(6);
  private readonly ctrlExtendLine: THREE.Line;
  private readonly ctrlDiscMesh: THREE.Mesh;
  private readonly ctrlPlusVMesh: THREE.Mesh;
  private readonly matCtrlDisc = new THREE.MeshBasicMaterial({
    color: 0x10b981,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.94,
  });
  private readonly matAltRemoveDisc = new THREE.MeshBasicMaterial({
    color: 0xef4444,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  private readonly matCtrlWhite = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.98,
  });
  private readonly matCtrlExtendLine = new THREE.LineBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.92,
    depthTest: false,
  });

  // Reusable 3D snap-attachment preview indicator (zero per-frame allocations!)
  private readonly snapPreviewGroup = new THREE.Group();
  private readonly snapRingGeo = new THREE.RingGeometry(0.16, 0.28, 28);
  private readonly snapDotGeo = new THREE.SphereGeometry(0.085, 14, 12);
  private readonly snapSpanBarGeo = new THREE.BoxGeometry(1, 0.045, 0.065);
  private readonly snapArrowShaftGeo = new THREE.BoxGeometry(0.055, 0.04, 0.58);
  private readonly snapArrowHeadGeo = new THREE.ConeGeometry(0.13, 0.26, 12);
  private readonly snapRingMesh: THREE.Mesh;
  private readonly snapDotMesh: THREE.Mesh;
  private readonly snapSpanBarMesh: THREE.Mesh;
  private readonly snapArrowShaftMesh: THREE.Mesh;
  private readonly snapArrowHeadMesh: THREE.Mesh;
  private readonly matSnapSocket = new THREE.MeshBasicMaterial({
    color: 0x22ffd8,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.94,
  });
  private readonly matSnapWall = new THREE.MeshBasicMaterial({
    color: 0xfbbf24,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.94,
  });

  // Reusable 3D quality-issue highlight overlay (glowing offending triangles + beacon)
  private readonly issueHighlightGroup = new THREE.Group();
  private readonly issueTriFillGeo = new THREE.BufferGeometry();
  private readonly issueTriWireGeo = new THREE.BufferGeometry();
  private readonly issueBeaconGroup = new THREE.Group();
  private readonly issueRingGeo = new THREE.RingGeometry(0.28, 0.42, 24);
  private readonly issuePinGeo = new THREE.CylinderGeometry(0.03, 0.03, 0.9, 8);
  private readonly issueDiamondGeo = new THREE.OctahedronGeometry(0.2, 0);
  private readonly matIssueFillWarn = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.42,
  });
  private readonly matIssueFillErr = new THREE.MeshBasicMaterial({
    color: 0xef4444,
    side: THREE.DoubleSide,
    depthTest: false,
    transparent: true,
    opacity: 0.46,
  });
  private readonly matIssueWireWarn = new THREE.LineBasicMaterial({
    color: 0xfde047,
    depthTest: false,
    transparent: true,
    opacity: 0.98,
  });
  private readonly matIssueWireErr = new THREE.LineBasicMaterial({
    color: 0xfca5a5,
    depthTest: false,
    transparent: true,
    opacity: 0.98,
  });
  private readonly issueTriFillMesh: THREE.Mesh;
  private readonly issueTriWireMesh: THREE.LineSegments;
  private readonly issueRingMesh: THREE.Mesh;
  private readonly issuePinMesh: THREE.Mesh;
  private readonly issueDiamondMesh: THREE.Mesh;

  private readonly raycaster = new THREE.Raycaster();
  private readonly scratchNdc = new THREE.Vector2();
  private readonly scratchPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly scratchVertPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  private readonly scratchHit = new THREE.Vector3();
  private readonly scratchCamDir = new THREE.Vector3();
  private readonly scratchVertNormal = new THREE.Vector3();
  private readonly scratchAnchor = new THREE.Vector3();
  private readonly scratchProj = new THREE.Vector3();
  private readonly scratchSegA = new THREE.Vector3();
  private readonly scratchSegB = new THREE.Vector3();
  private readonly scratchSegClosest = new THREE.Vector3();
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

    // Build reusable circular "+" / "-" modifier preview badge
    this.ctrlDiscMesh = new THREE.Mesh(this.ctrlDiscGeo, this.matCtrlDisc);
    this.ctrlDiscMesh.renderOrder = 40;
    const border = new THREE.Mesh(this.ctrlBorderGeo, this.matCtrlWhite);
    border.position.z = 0.001;
    border.renderOrder = 41;
    const plusH = new THREE.Mesh(this.ctrlPlusHGeo, this.matCtrlWhite);
    plusH.position.z = 0.002;
    plusH.renderOrder = 42;
    this.ctrlPlusVMesh = new THREE.Mesh(this.ctrlPlusVGeo, this.matCtrlWhite);
    this.ctrlPlusVMesh.position.z = 0.002;
    this.ctrlPlusVMesh.renderOrder = 42;
    this.ctrlBadgeGroup.add(
      this.ctrlDiscMesh,
      border,
      plusH,
      this.ctrlPlusVMesh
    );

    this.ctrlExtendLineGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.ctrlExtendPositions, 3)
    );
    this.ctrlExtendLine = new THREE.Line(
      this.ctrlExtendLineGeo,
      this.matCtrlExtendLine
    );
    this.ctrlExtendLine.renderOrder = 39;
    this.ctrlExtendLine.frustumCulled = false;

    this.ctrlPreviewGroup.add(this.ctrlExtendLine, this.ctrlBadgeGroup);
    this.ctrlPreviewGroup.visible = false;
    this.group.add(this.ctrlPreviewGroup);

    // Build reusable 3D snap-attachment highlight (beacon ring + seam span bar + heading/pitch arrow)
    this.snapRingGeo.rotateX(-Math.PI / 2);
    this.snapArrowHeadGeo.rotateX(-Math.PI / 2);
    this.snapRingMesh = new THREE.Mesh(this.snapRingGeo, this.matSnapSocket);
    this.snapRingMesh.renderOrder = 35;
    this.snapDotMesh = new THREE.Mesh(this.snapDotGeo, this.matCtrlWhite);
    this.snapDotMesh.renderOrder = 36;
    this.snapSpanBarMesh = new THREE.Mesh(
      this.snapSpanBarGeo,
      this.matSnapSocket
    );
    this.snapSpanBarMesh.renderOrder = 34;
    this.snapArrowShaftMesh = new THREE.Mesh(
      this.snapArrowShaftGeo,
      this.matSnapSocket
    );
    this.snapArrowShaftMesh.position.set(0, 0, -0.35);
    this.snapArrowShaftMesh.renderOrder = 35;
    this.snapArrowHeadMesh = new THREE.Mesh(
      this.snapArrowHeadGeo,
      this.matSnapSocket
    );
    this.snapArrowHeadMesh.position.set(0, 0, -0.74);
    this.snapArrowHeadMesh.renderOrder = 36;
    this.snapPreviewGroup.rotation.order = 'YXZ';
    this.snapPreviewGroup.add(
      this.snapRingMesh,
      this.snapDotMesh,
      this.snapSpanBarMesh,
      this.snapArrowShaftMesh,
      this.snapArrowHeadMesh
    );
    this.snapPreviewGroup.visible = false;
    this.group.add(this.snapPreviewGroup);

    // Build reusable quality-issue highlight overlay (offending triangles + vertical beacon)
    this.issueRingGeo.rotateX(-Math.PI / 2);
    this.issueTriFillMesh = new THREE.Mesh(
      this.issueTriFillGeo,
      this.matIssueFillWarn
    );
    this.issueTriFillMesh.renderOrder = 44;
    this.issueTriFillMesh.frustumCulled = false;

    this.issueTriWireMesh = new THREE.LineSegments(
      this.issueTriWireGeo,
      this.matIssueWireWarn
    );
    this.issueTriWireMesh.renderOrder = 45;
    this.issueTriWireMesh.frustumCulled = false;

    this.issueRingMesh = new THREE.Mesh(
      this.issueRingGeo,
      this.matIssueFillErr
    );
    this.issueRingMesh.position.y = 0.04;
    this.issueRingMesh.renderOrder = 45;

    this.issuePinMesh = new THREE.Mesh(
      this.issuePinGeo,
      this.matIssueFillErr
    );
    this.issuePinMesh.position.y = 0.48;
    this.issuePinMesh.renderOrder = 45;

    this.issueDiamondMesh = new THREE.Mesh(
      this.issueDiamondGeo,
      this.matIssueFillErr
    );
    this.issueDiamondMesh.position.y = 1.02;
    this.issueDiamondMesh.renderOrder = 46;

    this.issueBeaconGroup.add(
      this.issueRingMesh,
      this.issuePinMesh,
      this.issueDiamondMesh
    );
    this.issueHighlightGroup.add(
      this.issueTriFillMesh,
      this.issueTriWireMesh,
      this.issueBeaconGroup
    );
    this.issueHighlightGroup.visible = false;
    this.group.add(this.issueHighlightGroup);

    // Build reusable pre-selection hover highlight wireframe
    this.hoverLineGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(this.hoverPositions, 3)
    );
    this.hoverLineGeo.setDrawRange(0, 0);
    this.hoverLineMesh = new THREE.LineSegments(
      this.hoverLineGeo,
      this.matHoverLine
    );
    this.hoverLineMesh.renderOrder = 32;
    this.hoverLineMesh.frustumCulled = false;
    this.hoverHighlightGroup.add(this.hoverLineMesh);
    this.hoverHighlightGroup.visible = false;
    this.group.add(this.hoverHighlightGroup);
  }

  private clearDynamic(): void {
    this.pickables.length = 0;
    this.animatedGizmoRoots.length = 0;
    this.entityRootGroup.clear();
    this.motionRootIds.clear();
    while (this.dynamicGroup.children.length > 0) {
      this.dynamicGroup.remove(this.dynamicGroup.children[0]);
    }
    for (const geo of this.lineGeos) {
      geo.dispose();
    }
    this.lineGeos.length = 0;
  }

  private parentFor(
    entityId: string | null | undefined,
    keepRootStatic = false
  ): THREE.Group {
    if (!entityId) return this.dynamicGroup;
    if (keepRootStatic && this.motionRootIds.has(entityId)) {
      return this.dynamicGroup;
    }
    return this.entityRootGroup.get(entityId) ?? this.dynamicGroup;
  }

  private buildAnimatedGizmoRoots(hole: HoleDefinition): void {
    const owners = listAllMotionOwnersInHole(hole);
    if (owners.length === 0) return;

    // Collect only top-level active motion roots (ignore children inside an already-animated ancestor)
    const activeOwners = owners.filter((o) => hasActiveMotionPath(o.getMotion()));
    if (activeOwners.length === 0) return;

    const anchorMap = new Map<string, string>();
    for (const s of hole.solids ?? []) if (s.anchorId) anchorMap.set(s.id, s.anchorId);
    for (const p of hole.pieces) if (p.anchorId) anchorMap.set(p.id, p.anchorId);
    for (const sp of hole.splines) if (sp.anchorId) anchorMap.set(sp.id, sp.anchorId);
    for (const poly of hole.polygons) if (poly.anchorId) anchorMap.set(poly.id, poly.anchorId);
    for (const obs of hole.obstacles) if (obs.anchorId) anchorMap.set(obs.id, obs.anchorId);
    for (const pr of hole.props) if (pr.anchorId) anchorMap.set(pr.id, pr.anchorId);
    for (const bm of hole.bumpers ?? []) if (bm.anchorId) anchorMap.set(bm.id, bm.anchorId);
    for (const g of hole.groups ?? []) if (g.anchorId) anchorMap.set(g.id, g.anchorId);
    if (hole.tee.anchorId) anchorMap.set('tee', hole.tee.anchorId);
    for (const c of hole.cups) if (c.anchorId) anchorMap.set(c.id, c.anchorId);

    const claimed = new Set<string>();
    for (const owner of activeOwners) {
      if (claimed.has(owner.id)) continue;
      const members = new Set<string>([owner.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const id of Array.from(members)) {
          const desc = collectGroupDescendantIds(hole, id);
          for (const e of desc.entityIds) {
            if (!members.has(e)) {
              members.add(e);
              grew = true;
            }
          }
          for (const cg of desc.childGroupIds) {
            if (!members.has(cg)) {
              members.add(cg);
              grew = true;
            }
          }
        }
        for (const [childId, parentId] of anchorMap) {
          if (members.has(parentId) && !members.has(childId)) {
            members.add(childId);
            grew = true;
          }
        }
      }

      const grp = new THREE.Group();
      grp.matrixAutoUpdate = false;
      this.dynamicGroup.add(grp);

      writePoseMatrix(owner.basePose, this.scratchMatElems);
      const baseMat = new THREE.Matrix4().fromArray(this.scratchMatElems);
      const invBaseMat = baseMat.clone().invert();

      this.animatedGizmoRoots.push({
        ownerId: owner.id,
        group: grp,
        invBaseMat,
      });
      this.motionRootIds.add(owner.id);
      for (const mId of members) {
        claimed.add(mId);
        this.entityRootGroup.set(mId, grp);
      }
    }
  }

  /**
   * Synchronizes all animated gizmo subtrees (wireframes, vertices, spline points,
   * child handles) with the live transforms from `MovingObstacleController` with
   * zero per-frame heap allocations.
   */
  syncAnimatedGizmos(movingObstacles: MovingObstacleController | null): void {
    if (!movingObstacles || this.animatedGizmoRoots.length === 0) return;
    for (let i = 0; i < this.animatedGizmoRoots.length; i++) {
      const entry = this.animatedGizmoRoots[i];
      if (
        movingObstacles.getMotionWorldMatrix(entry.ownerId, this.scratchPoseMat)
      ) {
        entry.group.matrix.multiplyMatrices(
          this.scratchPoseMat,
          entry.invBaseMat
        );
        entry.group.updateMatrixWorld(true);
      }
    }
  }

  private isSameSelection(
    a: DesignerSelection | null,
    b: DesignerSelection
  ): boolean {
    if (!a) return false;
    return a.kind === b.kind && a.id === b.id && a.subIndex === b.subIndex;
  }

  private isInMultiSelection(sel: DesignerSelection): boolean {
    if (sel.subIndex !== undefined) {
      if (this.activeMultiSubKeys.size === 0) return false;
      return this.activeMultiSubKeys.has(
        `${sel.kind}:${sel.id}:${sel.subIndex}`
      );
    }
    if (this.activeMultiSubKeys.size > 0) return false;
    if (this.activeMultiIds.size <= 1) return false;
    const id = getGroupableIdFromSelection(sel);
    return id !== null && this.activeMultiIds.has(id);
  }

  private addHandle(
    pos: Vec3Tuple,
    selection: DesignerSelection,
    activeSelection: DesignerSelection | null,
    baseMat: THREE.Material,
    small = false,
    yOffset = 0.24,
    parent: THREE.Group = this.dynamicGroup
  ): void {
    const selected =
      this.isSameSelection(activeSelection, selection) ||
      this.isInMultiSelection(selection);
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
    parent.add(mesh);
    this.pickables.push(mesh);

    if (selected) {
      const ring = new THREE.Mesh(this.ringGeo, this.matRingSelected);
      ring.position.set(pos[0], pos[1] + 0.03, pos[2]);
      ring.scale.setScalar(1.55);
      ring.renderOrder = 25;
      parent.add(ring);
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
    stemFrom?: Vec3Tuple,
    parent: THREE.Group = this.dynamicGroup,
    axisDir?: Vec3Tuple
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
      ...(axisDir ? { axisDir: [...axisDir] } : {}),
    };
    mesh.userData = data;
    parent.add(mesh);
    this.pickables.push(mesh);

    if (stemFrom) {
      const stemGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(stemFrom[0], stemFrom[1], stemFrom[2]),
        new THREE.Vector3(handlePos[0], handlePos[1], handlePos[2]),
      ]);
      this.lineGeos.push(stemGeo);
      const stem = new THREE.Line(stemGeo, this.matLine);
      stem.renderOrder = 27;
      parent.add(stem);
    }
  }

  private addContextualSelectionHandles(
    hole: HoleDefinition,
    selection: DesignerSelection
  ): void {
    const addElevArrow = (
      base: Vec3Tuple,
      parent: THREE.Group = this.dynamicGroup
    ): void => {
      const top: Vec3Tuple = [base[0], base[1] + 0.78, base[2]];
      this.addActionHandle(
        top,
        base,
        selection,
        'move_y',
        'cone',
        this.matTee,
        [base[0], base[1] + 0.22, base[2]],
        parent
      );
    };

    const addYawKnob = (
      base: Vec3Tuple,
      yawDeg: number,
      dist = 1.15,
      parent: THREE.Group = this.dynamicGroup
    ): void => {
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
        [base[0], base[1] + 0.24, base[2]],
        parent
      );
    };

    if (selection.kind === 'tee') {
      const p = this.parentFor('tee', false);
      addElevArrow(hole.tee.position, p);
      addYawKnob(hole.tee.position, hole.tee.yawDeg, 0.95, p);
      return;
    }

    if (selection.kind === 'cup') {
      const cup =
        hole.cups.find((c) => c.id === selection.id) ?? hole.cups[0];
      if (cup) addElevArrow(cup.position, this.parentFor(cup.id, false));
      return;
    }

    if (selection.kind === 'piece') {
      const p = hole.pieces.find((x) => x.id === selection.id);
      if (!p) return;
      const pHandle = getEntityHandlePosition(p.position, p.motion);
      const rootParent = this.parentFor(p.id, true);
      const animParent = this.parentFor(p.id, false);
      addElevArrow(pHandle, rootParent);
      addYawKnob(pHandle, p.yawDeg, 1.1, rootParent);
      if (p.kind !== 'green_pad' && p.kind !== 'walkway_connector') {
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
            [ex[0], ex[1] + 0.04, ex[2]],
            animParent
          );
          // ▲ Exit rise (deltaY) arrow right above exit!
          this.addActionHandle(
            [ex[0], ex[1] + 0.72, ex[2]],
            ex,
            selection,
            'piece_rise',
            'cone',
            this.matTee,
            [ex[0], ex[1] + 0.26, ex[2]],
            animParent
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
            this.matBumper,
            undefined,
            animParent
          );
          this.addActionHandle(
            [leftMid[0], leftMid[1] + 0.52, leftMid[2]],
            leftMid,
            selection,
            'piece_bank',
            'cone',
            this.matElevation,
            [leftMid[0], leftMid[1] + 0.08, leftMid[2]],
            animParent
          );
        }
      }
      return;
    }

    if (selection.kind === 'spline') {
      const sp = hole.splines.find((x) => x.id === selection.id);
      if (sp && sp.points.length > 0) {
        addElevArrow(getSplineHandlePosition(sp), this.parentFor(sp.id, true));
      }
      return;
    }

    if (selection.kind === 'spline_point' && selection.subIndex !== undefined) {
      const sp = hole.splines.find((x) => x.id === selection.id);
      const pt = sp?.points[selection.subIndex];
      if (sp && pt) addElevArrow(pt.position, this.parentFor(sp.id, false));
      return;
    }

    if (selection.kind === 'polygon') {
      const poly = hole.polygons.find((x) => x.id === selection.id);
      if (!poly) return;
      const rootParent = this.parentFor(poly.id, true);
      const animParent = this.parentFor(poly.id, false);
      addElevArrow(getPolygonHandlePosition(poly), rootParent);
      // Tilt X & Tilt Z bars at +X and +Z offsets from the shape's centroid!
      const centroid = getPolygonCentroidWorld(poly);
      const cxLocal = centroid[0] - poly.position[0];
      const czLocal = centroid[2] - poly.position[2];
      const tiltXSlope = Math.tan(((poly.tiltXDeg ?? 0) * Math.PI) / 180);
      const tiltZSlope = Math.tan(((poly.tiltZDeg ?? 0) * Math.PI) / 180);
      const spanX = Math.min(
        2.2,
        Math.max(
          0.85,
          Math.max(0, ...poly.vertices.map((v) => Math.abs(v.x - cxLocal))) * 0.7
        )
      );
      const spanZ = Math.min(
        2.2,
        Math.max(
          0.85,
          Math.max(0, ...poly.vertices.map((v) => Math.abs(v.z - czLocal))) * 0.7
        )
      );
      const txPos: Vec3Tuple = [
        centroid[0] + spanX,
        centroid[1] + spanX * tiltXSlope,
        centroid[2],
      ];
      const tzPos: Vec3Tuple = [
        centroid[0],
        centroid[1] + spanZ * tiltZSlope,
        centroid[2] + spanZ,
      ];
      this.addActionHandle(
        [txPos[0], txPos[1] + 0.36, txPos[2]],
        txPos,
        selection,
        'poly_tilt_x',
        'bar',
        this.matElevation,
        [centroid[0], centroid[1] + 0.26, centroid[2]],
        animParent
      );
      this.addActionHandle(
        [tzPos[0], tzPos[1] + 0.36, tzPos[2]],
        tzPos,
        selection,
        'poly_tilt_z',
        'bar',
        this.matSpline,
        [centroid[0], centroid[1] + 0.26, centroid[2]],
        animParent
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
        addElevArrow(
          [poly.position[0] + v.x, wy, poly.position[2] + v.z],
          this.parentFor(poly.id, false)
        );
      }
      return;
    }

    if (selection.kind === 'polygon_interior' && selection.subIndex !== undefined) {
      const poly = hole.polygons.find((x) => x.id === selection.id);
      const ip = poly?.interiorPoints?.[selection.subIndex];
      if (poly && ip) {
        const tiltXSlope = Math.tan(((poly.tiltXDeg ?? 0) * Math.PI) / 180);
        const tiltZSlope = Math.tan(((poly.tiltZDeg ?? 0) * Math.PI) / 180);
        const wy =
          poly.position[1] + (ip.y ?? 0) + ip.x * tiltXSlope + ip.z * tiltZSlope;
        addElevArrow(
          [poly.position[0] + ip.x, wy, poly.position[2] + ip.z],
          this.parentFor(poly.id, false)
        );
      }
      return;
    }

    if (selection.kind === 'bumper') {
      const bm = hole.bumpers?.find((x) => x.id === selection.id);
      if (bm && bm.points.length > 0) {
        addElevArrow(getBumperHandlePosition(bm), this.parentFor(bm.id, true));
      }
      return;
    }

    if (selection.kind === 'bumper_point' && selection.subIndex !== undefined) {
      const bm = hole.bumpers?.find((x) => x.id === selection.id);
      const pt = bm?.points[selection.subIndex];
      if (bm && pt) addElevArrow(pt, this.parentFor(bm.id, false));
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
        const parent = poly
          ? this.parentFor(poly.id, false)
          : this.dynamicGroup;
        const baseY = poly ? poly.position[1] : (node.baseY ?? 0);
        const cx = poly ? poly.position[0] + node.x : node.x;
        const cy = baseY + node.deltaY;
        const cz = poly ? poly.position[2] + node.z : node.z;
        addElevArrow([cx, cy, cz], parent);
        // ◆ Radius handle sitting right on the purple radius ring!
        const rPos: Vec3Tuple = [cx + node.radius, baseY, cz];
        this.addActionHandle(
          [rPos[0], rPos[1] + 0.2, rPos[2]],
          rPos,
          selection,
          'sculpt_radius',
          'octa',
          this.matElevation,
          undefined,
          parent
        );
      }
      return;
    }

    if (selection.kind === 'obstacle') {
      const obs = hole.obstacles.find((x) => x.id === selection.id);
      if (!obs) return;
      const obsHandle = getEntityHandlePosition(obs.position, obs.motion);
      const rootParent = this.parentFor(obs.id, true);
      const animParent = this.parentFor(obs.id, false);
      addElevArrow(obsHandle, rootParent);
      if (obs.kind !== 'sliding_gate' && obs.kind !== 'bumper_pin') {
        addYawKnob(obsHandle, obs.yawDeg ?? 0, 1.0, rootParent);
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
          [obs.position[0], obs.position[1] + 0.24, obs.position[2]],
          animParent
        );
      }
      return;
    }

    if (selection.kind === 'prop') {
      const pr = hole.props.find((x) => x.id === selection.id);
      if (pr) {
        const prHandle = getEntityHandlePosition(pr.position, pr.motion);
        const rootParent = this.parentFor(pr.id, true);
        addElevArrow(prHandle, rootParent);
        addYawKnob(prHandle, pr.yawDeg ?? 0, 0.95, rootParent);
      }
      return;
    }

    if (selection.kind === 'solid') {
      const solid = hole.solids?.find((x) => x.id === selection.id);
      if (solid) {
        const sHandle = getEntityHandlePosition(solid.position, solid.motion);
        const rootParent = this.parentFor(solid.id, true);
        const animParent = this.parentFor(solid.id, false);
        const basis = getSolidBasisWorld(solid);
        const corners = getSolidWorldCorners(solid);
        let topWorldY = solid.position[1] + basis.scale[1];
        for (const c of corners) {
          if (c[1] > topWorldY) topWorldY = c[1];
        }
        const elevOffset = Math.max(0.25, topWorldY - solid.position[1] + 0.2);
        addElevArrow(
          [sHandle[0], sHandle[1] + elevOffset, sHandle[2]],
          rootParent
        );
        addYawKnob(
          sHandle,
          solid.yawDeg ?? 0,
          Math.max(0.95, Math.max(basis.scale[0], basis.scale[2]) * 0.65 + 0.3),
          rootParent
        );

        // X (red), Y (green), Z (blue) axis resize handles aligned with the solid's rotated local axes!
        const hx = basis.scale[0] * 0.5;
        const sy = basis.scale[1];
        const hz = basis.scale[2] * 0.5;
        const handlePad = 0.24;

        const xAnchor: Vec3Tuple = [
          basis.center[0] + basis.right[0] * hx,
          basis.center[1] + basis.right[1] * hx,
          basis.center[2] + basis.right[2] * hx,
        ];
        const xPos: Vec3Tuple = [
          basis.center[0] + basis.right[0] * (hx + handlePad),
          basis.center[1] + basis.right[1] * (hx + handlePad),
          basis.center[2] + basis.right[2] * (hx + handlePad),
        ];
        this.addActionHandle(
          xPos,
          xAnchor,
          selection,
          'solid_scale_x',
          'octa',
          this.matCup,
          basis.center,
          animParent,
          basis.right
        );

        const yAnchor: Vec3Tuple = [
          basis.origin[0] + basis.up[0] * sy,
          basis.origin[1] + basis.up[1] * sy,
          basis.origin[2] + basis.up[2] * sy,
        ];
        const yPos: Vec3Tuple = [
          basis.origin[0] + basis.up[0] * (sy + handlePad),
          basis.origin[1] + basis.up[1] * (sy + handlePad),
          basis.origin[2] + basis.up[2] * (sy + handlePad),
        ];
        this.addActionHandle(
          yPos,
          yAnchor,
          selection,
          'solid_scale_y',
          'octa',
          this.matTee,
          basis.center,
          animParent,
          basis.up
        );

        const zAnchor: Vec3Tuple = [
          basis.center[0] + basis.forward[0] * hz,
          basis.center[1] + basis.forward[1] * hz,
          basis.center[2] + basis.forward[2] * hz,
        ];
        const zPos: Vec3Tuple = [
          basis.center[0] + basis.forward[0] * (hz + handlePad),
          basis.center[1] + basis.forward[1] * (hz + handlePad),
          basis.center[2] + basis.forward[2] * (hz + handlePad),
        ];
        this.addActionHandle(
          zPos,
          zAnchor,
          selection,
          'solid_scale_z',
          'octa',
          this.matSpline,
          basis.center,
          animParent,
          basis.forward
        );
      }
      return;
    }

    if (selection.kind === 'group') {
      const grp = hole.groups?.find((x) => x.id === selection.id);
      if (grp) {
        const gHandle = getEntityHandlePosition(grp.position, grp.motion);
        const rootParent = this.parentFor(grp.id, true);
        const bounds = getGroupBounds(hole, grp.id);
        const topY = bounds
          ? gHandle[1] + Math.max(0.6, bounds.max[1] - grp.position[1])
          : gHandle[1] + 0.6;
        addElevArrow([gHandle[0], topY, gHandle[2]], rootParent);
        const span = bounds
          ? Math.max(
              1.1,
              Math.max(
                bounds.max[0] - bounds.min[0],
                bounds.max[2] - bounds.min[2]
              ) * 0.62
            )
          : 1.2;
        addYawKnob(gHandle, grp.yawDeg ?? 0, span, rootParent);
      }
      return;
    }

    if (selection.kind === 'motion_node' && selection.subIndex !== undefined) {
      const owner = findMotionOwnerInHole(hole, selection.id);
      const pose = owner ? getMotionNodePose(owner, selection.subIndex) : null;
      if (owner && pose) {
        addElevArrow(pose.position);
        if (selection.subIndex > 0 || owner.supportsYaw) {
          addYawKnob(pose.position, pose.rotation[0], 0.95);
        }
      }
    }
  }

  rebuild(
    hole: HoleDefinition | null,
    selection: DesignerSelection | null,
    tool: DesignerToolMode,
    visible: boolean,
    pendingWallPointA?: { position: Vec3Tuple; ownerId?: string } | null,
    polygonInsertAnchor?: PolygonInsertAnchor | null,
    multiSelection?: readonly DesignerSelection[],
    pendingConstraintPointA?: { polyId: string; ref: PolygonPointRef } | null
  ): void {
    this.group.visible = visible;
    if (!visible || tool !== 'select') {
      this.ctrlPreviewGroup.visible = false;
    }
    if (!visible) {
      this.snapPreviewGroup.visible = false;
    }
    this.clearDynamic();
    this.activeMultiIds.clear();
    this.activeMultiSubKeys.clear();
    if (multiSelection && multiSelection.length > 1) {
      for (const s of multiSelection) {
        if (isSubPointSelection(s) && s.subIndex !== undefined) {
          this.activeMultiSubKeys.add(`${s.kind}:${s.id}:${s.subIndex}`);
        } else {
          const id = getGroupableIdFromSelection(s);
          if (id) this.activeMultiIds.add(id);
        }
      }
    }
    if (!visible || !hole) return;

    this.buildAnimatedGizmoRoots(hole);

    // 1. Magnetic sockets on modular pieces & splines
    if (tool === 'place_piece' || tool === 'place_spline' || tool === 'select') {
      const sockets = collectHoleSockets(hole);
      for (const { pieceId, socket } of sockets) {
        if (socket.name !== 'entry' && socket.name !== 'exit') continue;
        const ring = new THREE.Mesh(this.socketRingGeo, this.matSocket);
        ring.position.set(
          socket.position[0],
          socket.position[1] + 0.035,
          socket.position[2]
        );
        ring.renderOrder = 20;
        this.parentFor(pieceId, false).add(ring);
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
        this.parentFor(s.bumperId, false).add(ring);
      }
    }

    const multiIds = new Set<string>(
      (multiSelection ?? [])
        .map((s) => getGroupableIdFromSelection(s))
        .filter((id): id is string => Boolean(id))
    );
    const selectedGroupMembers = new Set<string>();
    const expandGroupSelection = (sel: DesignerSelection | null): void => {
      if (!sel) return;
      if (
        (sel.kind === 'group' || sel.kind === 'motion_node') &&
        hole.groups?.some((g) => g.id === sel.id)
      ) {
        const desc = collectGroupDescendantIds(hole, sel.id);
        for (const eid of desc.entityIds) selectedGroupMembers.add(eid);
        for (const gid of desc.childGroupIds) selectedGroupMembers.add(gid);
      }
    };
    expandGroupSelection(selection);
    for (const ms of multiSelection ?? []) expandGroupSelection(ms);
    const isEntitySelected = (id: string): boolean =>
      selection?.id === id || multiIds.has(id) || selectedGroupMembers.has(id);

    // 2. Tee & Cup handles (only shown when selected or in move_tee / move_cup tool)
    if (selection?.kind === 'tee' || tool === 'move_tee') {
      this.addHandle(
        hole.tee.position,
        { kind: 'tee', id: 'tee' },
        selection,
        this.matTee,
        false,
        0.26,
        this.parentFor('tee', false)
      );
    }
    for (const cup of hole.cups) {
      if (isEntitySelected(cup.id) || tool === 'move_cup') {
        this.addHandle(
          cup.position,
          { kind: 'cup', id: cup.id },
          selection,
          this.matCup,
          false,
          0.26,
          this.parentFor(cup.id, false)
        );
      }
    }

    // 3. Modular pieces (center handle only shown when selected)
    for (const piece of hole.pieces) {
      if (!isEntitySelected(piece.id)) continue;
      this.addHandle(
        getEntityHandlePosition(piece.position, piece.motion),
        { kind: 'piece', id: piece.id },
        selection,
        this.matPiece,
        false,
        0.28,
        this.parentFor(piece.id, true)
      );
    }

    // 4. Splines (whole-path handle & control points only shown when selected or placing splines)
    for (const sp of hole.splines) {
      const showSpline =
        isEntitySelected(sp.id) ||
        (tool === 'place_spline' && selection?.id === sp.id);
      if (!showSpline) continue;
      const spParent = this.parentFor(sp.id, false);
      if (sp.points.length >= 2 || hasActiveMotionPath(sp.motion)) {
        this.addHandle(
          getSplineHandlePosition(sp),
          { kind: 'spline', id: sp.id },
          selection,
          this.matSpline,
          false,
          0.3,
          this.parentFor(sp.id, true)
        );
      }
      if (sp.points.length >= 2) {
        const linePts = sp.points.map(
          (pt) => new THREE.Vector3(pt.position[0], pt.position[1] + 0.22, pt.position[2])
        );
        const geo = new THREE.BufferGeometry().setFromPoints(linePts);
        this.lineGeos.push(geo);
        const line = new THREE.Line(geo, this.matLine);
        line.renderOrder = 21;
        spParent.add(line);
      }
      for (let i = 0; i < sp.points.length; i++) {
        this.addHandle(
          sp.points[i].position,
          { kind: 'spline_point', id: sp.id, subIndex: i },
          selection,
          this.matSpline,
          true,
          0.22,
          spParent
        );
      }
    }

    // 5. Polygons (centroid handle, outline, vertices & curves only shown when selected or actively drawing!)
    for (const poly of hole.polygons) {
      const showPoly =
        isEntitySelected(poly.id) ||
        polygonInsertAnchor?.polyId === poly.id;
      if (!showPoly) continue;
      const polyParent = this.parentFor(poly.id, false);
      if (poly.vertices.length >= 2 || hasActiveMotionPath(poly.motion)) {
        this.addHandle(
          getPolygonHandlePosition(poly),
          { kind: 'polygon', id: poly.id },
          selection,
          this.matPolygon,
          false,
          0.28,
          this.parentFor(poly.id, true)
        );
      }

      const showVerts = true;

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
          polyParent.add(line);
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
          polyParent.add(activeLine);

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
          polyParent.add(sideDot);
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
            0.18,
            polyParent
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
            polyParent.add(cLine);

            this.addHandle(
              [cx, cy, cz],
              { kind: 'polygon_curve', id: poly.id, subIndex: i },
              selection,
              this.matSpline,
              true,
              0.22,
              polyParent
            );
          }
        }
        if (poly.interiorPoints) {
          for (let i = 0; i < poly.interiorPoints.length; i++) {
            const ip = poly.interiorPoints[i];
            const wx = poly.position[0] + ip.x;
            const wy = polyVertY(ip.x, ip.z, ip.y ?? 0);
            const wz = poly.position[2] + ip.z;
            this.addHandle(
              [wx, wy, wz],
              { kind: 'polygon_interior', id: poly.id, subIndex: i },
              selection,
              ip.smooth ? this.matSpline : this.matTee,
              true,
              0.2,
              polyParent
            );
          }
        }

        // Constrained triangulation ridge/fold lines & active Point A highlight
        const resolvePolyRefWorld = (
          ref: PolygonPointRef
        ): { lx: number; lz: number; wx: number; wy: number; wz: number } | null => {
          if (ref.kind === 'vertex') {
            const v = poly.vertices[ref.index];
            if (!v) return null;
            return {
              lx: v.x,
              lz: v.z,
              wx: poly.position[0] + v.x,
              wy: polyVertY(v.x, v.z, v.y ?? 0),
              wz: poly.position[2] + v.z,
            };
          }
          const ip = poly.interiorPoints?.[ref.index];
          if (!ip) return null;
          return {
            lx: ip.x,
            lz: ip.z,
            wx: poly.position[0] + ip.x,
            wy: polyVertY(ip.x, ip.z, ip.y ?? 0),
            wz: poly.position[2] + ip.z,
          };
        };

        if (poly.constraintLines && poly.constraintLines.length > 0) {
          const hasSmooth =
            poly.vertices.some((v) => v.smooth) ||
            (poly.interiorPoints?.some((ip) => ip.smooth) ?? false);
          const steps = hasSmooth ? 8 : 1;
          for (const cline of poly.constraintLines) {
            const pa = resolvePolyRefWorld(cline.a);
            const pb = resolvePolyRefWorld(cline.b);
            if (!pa || !pb) continue;
            const pts: THREE.Vector3[] = [];
            for (let s = 0; s <= steps; s++) {
              const t = s / steps;
              const lx = pa.lx + (pb.lx - pa.lx) * t;
              const lz = pa.lz + (pb.lz - pa.lz) * t;
              const wx = poly.position[0] + lx;
              const wz = poly.position[2] + lz;
              const wy =
                s === 0
                  ? pa.wy
                  : s === steps
                    ? pb.wy
                    : polyVertY(lx, lz, samplePolygonSurfaceLocalY(poly, lx, lz));
              pts.push(new THREE.Vector3(wx, wy + 0.19, wz));
            }
            const cGeo = new THREE.BufferGeometry().setFromPoints(pts);
            this.lineGeos.push(cGeo);
            const cLine = new THREE.Line(cGeo, this.matConstraintLine);
            cLine.renderOrder = 24;
            polyParent.add(cLine);
          }
        }

        if (
          pendingConstraintPointA &&
          pendingConstraintPointA.polyId === poly.id
        ) {
          const pa = resolvePolyRefWorld(pendingConstraintPointA.ref);
          if (pa) {
            const ring = new THREE.Mesh(this.ringGeo, this.matRingSelected);
            ring.position.set(pa.wx, pa.wy + 0.05, pa.wz);
            ring.scale.setScalar(1.75);
            ring.renderOrder = 27;
            polyParent.add(ring);

            const dot = new THREE.Mesh(this.smallSphereGeo, this.matSelected);
            dot.position.set(pa.wx, pa.wy + 0.22, pa.wz);
            dot.scale.setScalar(1.45);
            dot.renderOrder = 28;
            polyParent.add(dot);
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
            0.22,
            polyParent
          );

          const pin = new THREE.Mesh(this.pinGeo, this.matElevation);
          pin.position.set(wx, poly.position[1] + 0.21, wz);
          pin.renderOrder = 20;
          polyParent.add(pin);

          const rRing = new THREE.Mesh(this.radiusRingGeo, this.matElevationRing);
          rRing.position.set(wx, poly.position[1] + 0.03, wz);
          rRing.scale.setScalar(Math.max(0.3, node.radius));
          rRing.renderOrder = 20;
          polyParent.add(rRing);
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

    // 6. Standalone Line & Spline Bumper Walls (only shown when selected or actively placing bumpers)
    if (hole.bumpers) {
      for (const bm of hole.bumpers) {
        if (!isEntitySelected(bm.id) && !(tool === 'place_bumper' && selection?.id === bm.id)) {
          continue;
        }
        const bmParent = this.parentFor(bm.id, false);
        if (bm.points.length >= 2 || hasActiveMotionPath(bm.motion)) {
          this.addHandle(
            getBumperHandlePosition(bm),
            { kind: 'bumper', id: bm.id },
            selection,
            this.matBumper,
            false,
            0.26,
            this.parentFor(bm.id, true)
          );
        }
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
          bmParent.add(line);
        }
        for (let i = 0; i < bm.points.length; i++) {
          this.addHandle(
            bm.points[i],
            { kind: 'bumper_point', id: bm.id, subIndex: i },
            selection,
            this.matBumper,
            true,
            0.2,
            bmParent
          );
        }
      }
    }

    // 6b. Two-point perimeter wall openings (shown when selected or in wall tool)
    if (hole.wallOpenings) {
      for (const op of hole.wallOpenings) {
        const showOp = isEntitySelected(op.id) || tool === 'place_bumper';
        if (!showOp) continue;
        const opParent = this.parentFor(op.ownerId, false);
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(op.pointA[0], op.pointA[1] + 0.16, op.pointA[2]),
          new THREE.Vector3(op.pointB[0], op.pointB[1] + 0.16, op.pointB[2]),
        ]);
        this.lineGeos.push(geo);
        const line = new THREE.Line(geo, this.matOpeningLine);
        line.renderOrder = 22;
        opParent.add(line);

        if (isEntitySelected(op.id)) {
          this.addHandle(
            op.pointA,
            { kind: 'wall_opening_a', id: op.id },
            selection,
            this.matCup,
            true,
            0.18,
            opParent
          );
          this.addHandle(
            op.pointB,
            { kind: 'wall_opening_b', id: op.id },
            selection,
            this.matCup,
            true,
            0.18,
            opParent
          );
        }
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

    // 7. Obstacles (center & sliding gate handles only shown when selected)
    for (const obs of hole.obstacles) {
      if (!isEntitySelected(obs.id)) continue;
      const obsAnimParent = this.parentFor(obs.id, false);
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
        obsAnimParent.add(line);

        this.addHandle(
          pA,
          { kind: 'obstacle_point', id: obs.id, subIndex: 0 },
          selection,
          this.matObstacle,
          true,
          0.3,
          obsAnimParent
        );
        this.addHandle(
          pB,
          { kind: 'obstacle_point', id: obs.id, subIndex: 1 },
          selection,
          this.matObstacle,
          true,
          0.3,
          obsAnimParent
        );
      }

      this.addHandle(
        getEntityHandlePosition(obs.position, obs.motion),
        { kind: 'obstacle', id: obs.id },
        selection,
        this.matObstacle,
        false,
        0.34,
        this.parentFor(obs.id, true)
      );
    }

    // 7. Props (only shown when selected)
    for (const prop of hole.props) {
      if (!isEntitySelected(prop.id)) continue;
      this.addHandle(
        getEntityHandlePosition(prop.position, prop.motion),
        { kind: 'prop', id: prop.id },
        selection,
        this.matProp,
        true,
        0.38,
        this.parentFor(prop.id, true)
      );
    }

    // 7b. Composable 3D Solids (only shown when selected)
    for (const solid of hole.solids ?? []) {
      if (!isEntitySelected(solid.id)) continue;
      this.addHandle(
        getEntityHandlePosition(solid.position, solid.motion),
        { kind: 'solid', id: solid.id },
        selection,
        this.matSpline,
        true,
        Math.max(0.28, solid.scale[1] * 0.5),
        this.parentFor(solid.id, true)
      );
    }

    // 7c. Hierarchical Groups (central pivot handle & wireframe box only shown when selected)
    for (const grp of hole.groups ?? []) {
      const isGrpSelected =
        ((selection?.kind === 'group' || selection?.kind === 'motion_node') &&
          selection.id === grp.id) ||
        multiIds.has(grp.id);
      if (!isGrpSelected) continue;
      this.addHandle(
        getEntityHandlePosition(grp.position, grp.motion),
        { kind: 'group', id: grp.id },
        selection,
        this.matElevation,
        true,
        0.55,
        this.parentFor(grp.id, true)
      );
      if (isGrpSelected) {
        const corners = this.getOrientedBoxCornersForGroup(hole, grp.id, 0);
        if (corners) {
          const edges: Array<[number, number]> = [
            [0, 1], [1, 2], [2, 3], [3, 0],
            [4, 5], [5, 6], [6, 7], [7, 4],
            [0, 4], [1, 5], [2, 6], [3, 7],
          ];
          const pts: THREE.Vector3[] = [];
          for (const [a, c] of edges) {
            pts.push(
              new THREE.Vector3(corners[a][0], corners[a][1], corners[a][2]),
              new THREE.Vector3(corners[c][0], corners[c][1], corners[c][2])
            );
          }
          const geo = new THREE.BufferGeometry().setFromPoints(pts);
          this.lineGeos.push(geo);
          const boxLines = new THREE.LineSegments(geo, this.matAnchorParentLine);
          boxLines.renderOrder = 29;
          this.parentFor(grp.id, false).add(boxLines);
        }
      }
    }

    // 7d. Bright yellow 3D wireframe bounding boxes around EVERY Shift-selected object
    //     (oriented with each object's rotation & attached to its animated root!)
    if (multiIds.size > 1) {
      const boxEdges: Array<[number, number]> = [
        [0, 1], [1, 2], [2, 3], [3, 0],
        [4, 5], [5, 6], [6, 7], [7, 4],
        [0, 4], [1, 5], [2, 6], [3, 7],
      ];
      for (const id of multiIds) {
        const corners = hole.groups?.some((g) => g.id === id)
          ? this.getOrientedBoxCornersForGroup(hole, id, 0.05)
          : this.getOrientedBoxCornersForEntity(hole, id, 0.05);
        if (!corners) continue;
        const boxPts: THREE.Vector3[] = [];
        for (const [a, c] of boxEdges) {
          boxPts.push(
            new THREE.Vector3(corners[a][0], corners[a][1], corners[a][2]),
            new THREE.Vector3(corners[c][0], corners[c][1], corners[c][2])
          );
        }
        const geo = new THREE.BufferGeometry().setFromPoints(boxPts);
        this.lineGeos.push(geo);
        const multiBox = new THREE.LineSegments(geo, this.matMultiBoxLine);
        multiBox.renderOrder = 30;
        this.parentFor(id, false).add(multiBox);
      }
    }

    // 8. Contextual visual parameter handles around ONLY the active selection
    if (selection) {
      // 8a. Motion path polyline + draggable keyframe node handles when selected object (or node) has motion
      const motionOwnerId =
        selection.kind === 'motion_node'
          ? selection.id
          : getGroupableIdFromSelection(selection);
      if (motionOwnerId) {
        const owner = findMotionOwnerInHole(hole, motionOwnerId);
        const motion = owner?.getMotion();
        if (owner && motion && motion.keyframes.length >= 1) {
          const allNodePositions: Vec3Tuple[] = [
            owner.basePose.position,
            ...motion.keyframes.map((kf) => kf.position),
          ];
          const pathPts = allNodePositions.map(
            (p) => new THREE.Vector3(p[0], p[1] + 0.28, p[2])
          );
          const pathGeo = new THREE.BufferGeometry().setFromPoints(pathPts);
          this.lineGeos.push(pathGeo);
          const pathLine = new THREE.Line(pathGeo, this.matMotionLine);
          pathLine.renderOrder = 32;
          this.dynamicGroup.add(pathLine);

          for (let k = 0; k < allNodePositions.length; k++) {
            const pos = allNodePositions[k];
            // Vertical locator pin down to exact keyframe Y
            const stemGeo = new THREE.BufferGeometry().setFromPoints([
              new THREE.Vector3(pos[0], pos[1], pos[2]),
              new THREE.Vector3(pos[0], pos[1] + 0.28, pos[2]),
            ]);
            this.lineGeos.push(stemGeo);
            const stem = new THREE.Line(stemGeo, this.matMotionLine);
            stem.renderOrder = 31;
            this.dynamicGroup.add(stem);

            // Clickable & draggable keyframe handle (0 = base/start pose, 1..k = target keyframes)
            this.addHandle(
              pos,
              { kind: 'motion_node', id: owner.id, subIndex: k },
              selection,
              this.matMotionNode,
              false,
              0.28
            );
          }
        }
      }

      this.addContextualSelectionHandles(hole, selection);

      // 8b. Anchor hierarchy tether lines (cyan to parent, emerald to direct children)
      const selAnchorId = getAnchorableIdFromSelection(selection, hole);
      if (selAnchorId) {
        const allObjs = listAnchorableObjects(hole);
        const byId = new Map(allObjs.map((o) => [o.id, o]));
        const selObj = byId.get(selAnchorId);
        if (selObj) {
          const selRoot = this.entityRootGroup.get(selObj.id);
          if (selObj.anchorId) {
            const parentObj = byId.get(selObj.anchorId);
            if (parentObj) {
              const parentRoot = this.entityRootGroup.get(parentObj.id);
              const sharedParent =
                selRoot && selRoot === parentRoot
                  ? selRoot
                  : this.dynamicGroup;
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
              sharedParent.add(tether);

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
              this.parentFor(parentObj.id, false).add(parentRing);
            }
          }
          for (const obj of allObjs) {
            if (obj.anchorId !== selAnchorId) continue;
            const childRoot = this.entityRootGroup.get(obj.id);
            const sharedParent =
              selRoot && selRoot === childRoot ? selRoot : this.dynamicGroup;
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
            sharedParent.add(childTether);
          }
        }
      }
    }
    this.group.updateMatrixWorld(true);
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
    axisDir?: Vec3Tuple;
  } | null {
    const all = this.pickAllHandles(ndcX, ndcY, camera);
    return all.length > 0 ? all[0] : null;
  }

  /**
   * Returns ALL visible gizmo handles intersecting the ray at `(ndcX, ndcY)`
   * front-to-back (deduplicated by selection + action), used for click-cycling
   * when a vertex/interior point overlaps an object's center handle.
   */
  pickAllHandles(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera
  ): Array<{
    selection: DesignerSelection;
    anchorPos: Vec3Tuple;
    anchorY: number;
    action: GizmoActionKind;
    axisDir?: Vec3Tuple;
  }> {
    if (!this.group.visible || this.pickables.length === 0) return [];
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return [];
    const results: Array<{
      selection: DesignerSelection;
      anchorPos: Vec3Tuple;
      anchorY: number;
      action: GizmoActionKind;
      axisDir?: Vec3Tuple;
    }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < hits.length; i++) {
      const data = hits[i].object.userData as HandleUserData | undefined;
      if (!data?.selection) continue;
      const key = `${data.selection.kind}:${data.selection.id}:${data.selection.subIndex ?? ''}:${data.action}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({
        selection: data.selection,
        anchorPos: [...data.anchorPos],
        anchorY: data.anchorPos[1],
        action: data.action,
        ...(data.axisDir ? { axisDir: [...data.axisDir] } : {}),
      });
    }
    return results;
  }

  /**
   * Projects the pointer ray onto the closest point along an arbitrary 3D axis line
   * `origin + t * axisDir` (for rotated X/Y/Z axis resize drags from any camera angle).
   */
  pickAlongAxis(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    origin: Vec3Tuple,
    axisDir: Vec3Tuple
  ): Vec3Tuple | null {
    const len = Math.hypot(axisDir[0], axisDir[1], axisDir[2]);
    if (len < 1e-6) return null;
    const ux = axisDir[0] / len;
    const uy = axisDir[1] / len;
    const uz = axisDir[2] / len;

    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    const ro = this.raycaster.ray.origin;
    const rd = this.raycaster.ray.direction;

    const wx = ro.x - origin[0];
    const wy = ro.y - origin[1];
    const wz = ro.z - origin[2];

    const a = rd.x * rd.x + rd.y * rd.y + rd.z * rd.z;
    const b = rd.x * ux + rd.y * uy + rd.z * uz;
    const c = 1; // u is unit length
    const d = rd.x * wx + rd.y * wy + rd.z * wz;
    const e = ux * wx + uy * wy + uz * wz;
    const denom = a * c - b * b;
    if (denom < 1e-5) return null;
    const t = (a * e - b * d) / denom;
    return [origin[0] + ux * t, origin[1] + uy * t, origin[2] + uz * t];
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
  ): { position: Vec3Tuple; normal: Vec3Tuple; hitSurface: boolean } | null {
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);

    if (courseRoot) {
      const hits = this.raycaster.intersectObject(courseRoot, true);
      const normalMat = new THREE.Matrix3();
      const worldNorm = new THREE.Vector3();
      for (const hit of hits) {
        if (!hit.object.visible) continue;
        // Prefer upward-facing surfaces (avoid hitting undersides/vertical walls when dropping)
        if (hit.face) {
          normalMat.getNormalMatrix(hit.object.matrixWorld);
          worldNorm.copy(hit.face.normal).applyMatrix3(normalMat).normalize();
          if (worldNorm.y < 0.25) continue;
        } else {
          worldNorm.set(0, 1, 0);
        }
        return {
          position: [hit.point.x, hit.point.y, hit.point.z],
          normal: [worldNorm.x, worldNorm.y, worldNorm.z],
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
      normal: [0, 1, 0],
      hitSurface: false,
    };
  }

  /**
   * Pixel-exact 3D object picker against the live compiled hole meshes (including
   * vertical walls, rotated solids, bumpers, skirts, props, and live moving objects!).
   * Walks intersections strictly front-to-back by camera ray distance, resolving each
   * triangle's exact `faceOwners` or ancestor `designerOwner` tag, and skipping any
   * object rejected by `accept` (e.g. locked objects).
   */
  pickCourseObject(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    courseRoot: THREE.Object3D | null,
    hole: HoleDefinition,
    accept?: (selection: DesignerSelection) => boolean
  ): {
    selection: DesignerSelection;
    hitPos: Vec3Tuple;
    anchorPos: Vec3Tuple;
  } | null {
    const all = this.pickAllCourseObjects(
      ndcX,
      ndcY,
      camera,
      courseRoot,
      hole,
      accept
    );
    return all.length > 0 ? all[0] : null;
  }

  /**
   * Returns ALL distinct visible course objects intersected by the pointer ray
   * strictly front-to-back (deduplicated by `kind:id`), enabling click-cycling
   * through overlapping/stacked objects at the same cursor position.
   */
  pickAllCourseObjects(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    courseRoot: THREE.Object3D | null,
    hole: HoleDefinition,
    accept?: (selection: DesignerSelection) => boolean
  ): Array<{
    selection: DesignerSelection;
    hitPos: Vec3Tuple;
    anchorPos: Vec3Tuple;
  }> {
    if (!courseRoot) return [];
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);
    const hits = this.raycaster.intersectObject(courseRoot, true);
    if (hits.length === 0) return [];

    const resolveOwnerFromHit = (
      hit: THREE.Intersection
    ): DesignerSelection | null => {
      const obj = hit.object;
      if (obj instanceof THREE.Mesh && typeof hit.faceIndex === 'number') {
        const owners = obj.geometry.userData.faceOwners as
          | Array<EntityOwnerRef | null>
          | undefined;
        const faceOwner = owners?.[hit.faceIndex];
        if (faceOwner) {
          return { kind: faceOwner.kind, id: faceOwner.id };
        }
      }
      let cur: THREE.Object3D | null = obj;
      while (cur && cur !== courseRoot) {
        const tag = cur.userData?.designerOwner as EntityOwnerRef | undefined;
        if (tag) {
          return { kind: tag.kind, id: tag.id };
        }
        cur = cur.parent;
      }
      const fallback = pickHoleObjectAt(hole, [
        hit.point.x,
        hit.point.y,
        hit.point.z,
      ]);
      return fallback?.selection ?? null;
    };

    const results: Array<{
      selection: DesignerSelection;
      hitPos: Vec3Tuple;
      anchorPos: Vec3Tuple;
    }> = [];
    const seen = new Set<string>();

    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      if (!hit.object.visible) continue;
      let vis = true;
      let cur: THREE.Object3D | null = hit.object.parent;
      while (cur && cur !== courseRoot) {
        if (!cur.visible) {
          vis = false;
          break;
        }
        cur = cur.parent;
      }
      if (!vis) continue;

      const owner = resolveOwnerFromHit(hit);
      if (!owner) continue;
      const key = `${owner.kind}:${owner.id}`;
      if (seen.has(key)) continue;
      if (accept && !accept(owner)) continue;
      seen.add(key);

      const hitPos: Vec3Tuple = [hit.point.x, hit.point.y, hit.point.z];
      const anchorPos =
        owner.kind === 'tee'
          ? ([...hole.tee.position] as Vec3Tuple)
          : owner.kind === 'cup'
            ? ([
                ...(hole.cups.find((c) => c.id === owner.id)?.position ?? hitPos),
              ] as Vec3Tuple)
            : (getEntityWorldAnchor(hole, owner.id) ?? hitPos);
      results.push({ selection: owner, hitPos, anchorPos });
    }
    return results;
  }

  /**
   * Builds the ordered click-cycle candidate list at `(ndcX, ndcY)`:
   *  1. Frontmost hit object (resolved to top-level group if grouped)
   *  2. Any sub-point / vertex handles overlapping the cursor (e.g. a vertex or
   *     interior point sitting right at an object's center of gravity!)
   *  3. Remaining objects behind the frontmost object along the ray (front-to-back).
   */
  pickClickCycleCandidates(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    courseRoot: THREE.Object3D | null,
    hole: HoleDefinition,
    activeEditGroupId: string | null = null,
    accept?: (selection: DesignerSelection) => boolean
  ): Array<{
    selection: DesignerSelection;
    anchorPos: Vec3Tuple;
    isHandle: boolean;
  }> {
    const objHits = this.pickAllCourseObjects(
      ndcX,
      ndcY,
      camera,
      courseRoot,
      hole,
      accept
    );
    const handleHits = this.pickAllHandles(ndcX, ndcY, camera).filter(
      (h) => h.action === 'move_xz' && (!accept || accept(h.selection))
    );

    const resolveObj = (sel: DesignerSelection): DesignerSelection => {
      if (sel.kind === 'tee' || sel.kind === 'cup') return sel;
      const top = findTopLevelGroup(hole, sel.id, activeEditGroupId);
      return top ? { kind: 'group', id: top.id } : sel;
    };

    const candidates: Array<{
      selection: DesignerSelection;
      anchorPos: Vec3Tuple;
      isHandle: boolean;
    }> = [];
    const seen = new Set<string>();
    const pushUnique = (
      sel: DesignerSelection,
      anchorPos: Vec3Tuple,
      isHandle: boolean
    ): void => {
      const key = `${sel.kind}:${sel.id}:${sel.subIndex ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      candidates.push({ selection: sel, anchorPos, isHandle });
    };

    // 1. Frontmost object (or first whole-object handle if hovering over an object handle in open space)
    if (objHits.length > 0) {
      const first = objHits[0];
      const resolved = resolveObj(first.selection);
      const anchor =
        resolved.kind === 'group'
          ? (getEntityWorldAnchor(hole, resolved.id) ?? first.anchorPos)
          : first.anchorPos;
      pushUnique(resolved, anchor, false);
    }

    // 2. Sub-point / vertex handles under cursor (and any whole-object handles not yet added)
    for (const h of handleHits) {
      if (h.selection.subIndex !== undefined) {
        pushUnique(h.selection, h.anchorPos, true);
      }
    }
    for (const h of handleHits) {
      if (h.selection.subIndex === undefined) {
        const resolved = resolveObj(h.selection);
        pushUnique(resolved, h.anchorPos, true);
      }
    }

    // 3. Remaining overlapping objects behind the frontmost object
    for (let i = 1; i < objHits.length; i++) {
      const item = objHits[i];
      const resolved = resolveObj(item.selection);
      const anchor =
        resolved.kind === 'group'
          ? (getEntityWorldAnchor(hole, resolved.id) ?? item.anchorPos)
          : item.anchorPos;
      pushUnique(resolved, anchor, false);
    }

    return candidates;
  }

  /**
   * Shift+Drag marquee selection in NDC screen space (`[minNdcX..maxNdcX] x [minNdcY..maxNdcY]`).
   * - If a polygon, spline, or bumper (or any of its vertices/sub-points) is currently
   *   selected and at least one of its vertices/sub-points falls inside the rectangle,
   *   selects all enclosed vertices/sub-points so they can be moved together!
   * - Otherwise selects all unlocked top-level objects/groups whose anchor falls inside
   *   the rectangle.
   */
  pickInScreenRect(
    ndcX0: number,
    ndcY0: number,
    ndcX1: number,
    ndcY1: number,
    camera: THREE.Camera,
    hole: HoleDefinition,
    currentSel: DesignerSelection | null,
    activeEditGroupId: string | null = null
  ): DesignerSelection[] {
    const minX = Math.min(ndcX0, ndcX1);
    const maxX = Math.max(ndcX0, ndcX1);
    const minY = Math.min(ndcY0, ndcY1);
    const maxY = Math.max(ndcY0, ndcY1);

    const isInside = (pt: Vec3Tuple): boolean => {
      this.scratchProj.set(pt[0], pt[1], pt[2]).project(camera);
      return (
        this.scratchProj.z >= -1 &&
        this.scratchProj.z <= 1 &&
        this.scratchProj.x >= minX &&
        this.scratchProj.x <= maxX &&
        this.scratchProj.y >= minY &&
        this.scratchProj.y <= maxY
      );
    };

    // 1. If a shape/spline/bumper (or its sub-points) is selected, try selecting enclosed vertices first!
    if (currentSel && !isSelectionLocked(hole, currentSel)) {
      const subHits: DesignerSelection[] = [];
      if (
        currentSel.kind === 'polygon' ||
        currentSel.kind === 'polygon_vertex' ||
        currentSel.kind === 'polygon_interior' ||
        currentSel.kind === 'polygon_curve'
      ) {
        const poly = hole.polygons.find((p) => p.id === currentSel.id);
        if (poly) {
          for (let i = 0; i < poly.vertices.length; i++) {
            const s: DesignerSelection = {
              kind: 'polygon_vertex',
              id: poly.id,
              subIndex: i,
            };
            const wp = getSubPointWorldPosition(hole, s);
            if (wp && isInside(wp)) subHits.push(s);
          }
          for (let i = 0; i < (poly.interiorPoints?.length ?? 0); i++) {
            const s: DesignerSelection = {
              kind: 'polygon_interior',
              id: poly.id,
              subIndex: i,
            };
            const wp = getSubPointWorldPosition(hole, s);
            if (wp && isInside(wp)) subHits.push(s);
          }
        }
      } else if (
        currentSel.kind === 'spline' ||
        currentSel.kind === 'spline_point'
      ) {
        const sp = hole.splines.find((s) => s.id === currentSel.id);
        if (sp) {
          for (let i = 0; i < sp.points.length; i++) {
            const s: DesignerSelection = {
              kind: 'spline_point',
              id: sp.id,
              subIndex: i,
            };
            const wp = getSubPointWorldPosition(hole, s);
            if (wp && isInside(wp)) subHits.push(s);
          }
        }
      } else if (
        currentSel.kind === 'bumper' ||
        currentSel.kind === 'bumper_point'
      ) {
        const bm = hole.bumpers?.find((b) => b.id === currentSel.id);
        if (bm) {
          for (let i = 0; i < bm.points.length; i++) {
            const s: DesignerSelection = {
              kind: 'bumper_point',
              id: bm.id,
              subIndex: i,
            };
            const wp = getSubPointWorldPosition(hole, s);
            if (wp && isInside(wp)) subHits.push(s);
          }
        }
      }
      if (subHits.length > 0) {
        return subHits;
      }
    }

    // 2. Otherwise select all unlocked objects/top-level groups enclosed in the rectangle
    const results: DesignerSelection[] = [];
    const seenKeys = new Set<string>();
    const tryAdd = (sel: DesignerSelection, pos: Vec3Tuple | null): void => {
      if (!pos || !isInside(pos)) return;
      if (isSelectionLocked(hole, sel)) return;
      let resolved: DesignerSelection = sel;
      const gid = getGroupableIdFromSelection(sel);
      if (gid) {
        const top = findTopLevelGroup(hole, gid, activeEditGroupId);
        if (top) {
          resolved = { kind: 'group', id: top.id };
          if (isSelectionLocked(hole, resolved)) return;
        }
      }
      const key = `${resolved.kind}:${resolved.id}:${resolved.subIndex ?? ''}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      results.push(resolved);
    };

    for (const p of hole.pieces) {
      tryAdd({ kind: 'piece', id: p.id }, getEntityWorldAnchor(hole, p.id));
    }
    for (const sp of hole.splines) {
      tryAdd({ kind: 'spline', id: sp.id }, getEntityWorldAnchor(hole, sp.id));
    }
    for (const poly of hole.polygons) {
      tryAdd(
        { kind: 'polygon', id: poly.id },
        getEntityWorldAnchor(hole, poly.id)
      );
    }
    for (const obs of hole.obstacles) {
      tryAdd(
        { kind: 'obstacle', id: obs.id },
        getEntityWorldAnchor(hole, obs.id)
      );
    }
    for (const prop of hole.props) {
      tryAdd({ kind: 'prop', id: prop.id }, getEntityWorldAnchor(hole, prop.id));
    }
    for (const solid of hole.solids ?? []) {
      tryAdd(
        { kind: 'solid', id: solid.id },
        getEntityWorldAnchor(hole, solid.id)
      );
    }
    for (const bm of hole.bumpers ?? []) {
      tryAdd(
        { kind: 'bumper', id: bm.id },
        getEntityWorldAnchor(hole, bm.id)
      );
    }
    for (const wo of hole.wallOpenings ?? []) {
      tryAdd(
        { kind: 'wall_opening', id: wo.id },
        getEntityWorldAnchor(hole, wo.id)
      );
    }
    tryAdd({ kind: 'tee', id: 'tee' }, hole.tee.position);
    for (const cup of hole.cups) {
      tryAdd({ kind: 'cup', id: cup.id }, cup.position);
    }

    return results;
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

  /**
   * Computes the closest parameter t in [0, 1] on 3D segment (a -> b) to the current
   * raycaster ray (exact ray-to-segment distance in 3D).
   */
  private closestSegmentParamToRay(a: THREE.Vector3, b: THREE.Vector3): number {
    const ro = this.raycaster.ray.origin;
    const rd = this.raycaster.ray.direction;
    const sx = b.x - a.x;
    const sy = b.y - a.y;
    const sz = b.z - a.z;
    const wx = ro.x - a.x;
    const wy = ro.y - a.y;
    const wz = ro.z - a.z;

    const aa = rd.x * rd.x + rd.y * rd.y + rd.z * rd.z; // ~1
    const bb = rd.x * sx + rd.y * sy + rd.z * sz;
    const cc = sx * sx + sy * sy + sz * sz;
    if (cc < 1e-8) return 0.5;
    const dd = rd.x * wx + rd.y * wy + rd.z * wz;
    const ee = sx * wx + sy * wy + sz * wz;
    const denom = aa * cc - bb * bb;
    let t: number;
    if (denom < 1e-8) {
      t = ee / cc;
    } else {
      const sRay = (bb * ee - cc * dd) / denom;
      if (sRay < 0) {
        t = ee / cc;
      } else {
        t = (aa * ee - bb * dd) / denom;
      }
    }
    return Math.max(0, Math.min(1, t));
  }

  private screenDistToPointNdc(
    pt: THREE.Vector3,
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    aspect: number
  ): number {
    this.scratchProj.copy(pt).project(camera);
    if (this.scratchProj.z < -1 || this.scratchProj.z > 1) return Infinity;
    const dx = (this.scratchProj.x - ndcX) * aspect;
    const dy = this.scratchProj.y - ndcY;
    return Math.hypot(dx, dy);
  }

  /**
   * Finds the closest Ctrl+Hover / Ctrl+Click point-insertion target in Select mode:
   *  - Open spline start/end point -> extends the spline just beyond that endpoint
   *  - Spline line segment -> inserts a new control point right on the line
   *  - Polygon perimeter edge (straight or curved) -> inserts a new vertex on the edge
   */
  pickCtrlInsertCandidate(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    hole: HoleDefinition,
    activeSelection: DesignerSelection | null,
    aspect = 1.6
  ): CtrlInsertCandidate | null {
    if (!this.group.visible || !activeSelection) return null;
    this.scratchNdc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.scratchNdc, camera);

    const ENDPOINT_THRESH = 0.085;
    const LINE_THRESH = 0.068;
    let bestScore = Infinity;
    let best: CtrlInsertCandidate | null = null;

    // 1. Open spline start/end extension & spline line insertion (strictly scoped to selected spline!)
    if (
      activeSelection.kind === 'spline' ||
      activeSelection.kind === 'spline_point'
    ) {
    for (const sp of hole.splines) {
      if (sp.id !== activeSelection.id) continue;
      const n = sp.points.length;
      if (n < 2) continue;
      const selBonus = 0.008;

      if (!sp.closed) {
        const ends: Array<{ end: 'start' | 'end'; idx: number; nbr: number }> = [
          { end: 'start', idx: 0, nbr: 1 },
          { end: 'end', idx: n - 1, nbr: n - 2 },
        ];
        for (const { end, idx, nbr } of ends) {
          const ep = sp.points[idx].position;
          const np = sp.points[nbr].position;
          let dx = ep[0] - np[0];
          let dy = ep[1] - np[1];
          let dz = ep[2] - np[2];
          const hLen = Math.hypot(dx, dz);
          if (hLen > 1e-4) {
            dx /= hLen;
            dz /= hLen;
            dy = Math.max(-0.35, Math.min(0.35, dy / hLen));
          } else {
            dx = 0;
            dy = 0;
            dz = end === 'end' ? -1 : 1;
          }
          const extDist = 0.9;
          const extPos: Vec3Tuple = [
            Number((ep[0] + dx * extDist).toFixed(3)),
            Number((ep[1] + dy * extDist).toFixed(3)),
            Number((ep[2] + dz * extDist).toFixed(3)),
          ];
          const visualPos: Vec3Tuple = [extPos[0], extPos[1] + 0.22, extPos[2]];

          this.scratchSegA.set(ep[0], ep[1] + 0.22, ep[2]);
          const distEp = this.screenDistToPointNdc(
            this.scratchSegA,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          this.scratchSegB.set(visualPos[0], visualPos[1], visualPos[2]);
          const distExt = this.screenDistToPointNdc(
            this.scratchSegB,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          const minD = Math.min(distEp, distExt);
          if (minD <= ENDPOINT_THRESH) {
            // Slight priority bias so hovering directly on the end handle prefers extending
            const score = minD - 0.018 - selBonus;
            if (score < bestScore) {
              bestScore = score;
              best = {
                kind: 'spline_extend',
                splineId: sp.id,
                end,
                endpointPos: [...ep],
                position: extPos,
                visualPos,
              };
            }
          }
        }
      }

      const segCount = sp.closed ? n : n - 1;
      for (let i = 0; i < segCount; i++) {
        const a = sp.points[i].position;
        const b = sp.points[(i + 1) % n].position;
        this.scratchSegA.set(a[0], a[1] + 0.22, a[2]);
        this.scratchSegB.set(b[0], b[1] + 0.22, b[2]);
        const rawT = this.closestSegmentParamToRay(
          this.scratchSegA,
          this.scratchSegB
        );
        const t = Math.max(0.06, Math.min(0.94, rawT));
        this.scratchSegClosest.lerpVectors(
          this.scratchSegA,
          this.scratchSegB,
          t
        );
        const d = this.screenDistToPointNdc(
          this.scratchSegClosest,
          ndcX,
          ndcY,
          camera,
          aspect
        );
        if (d <= LINE_THRESH) {
          const score = d - selBonus;
          if (score < bestScore) {
            bestScore = score;
            const pos: Vec3Tuple = [
              Number((a[0] + (b[0] - a[0]) * t).toFixed(3)),
              Number((a[1] + (b[1] - a[1]) * t).toFixed(3)),
              Number((a[2] + (b[2] - a[2]) * t).toFixed(3)),
            ];
            best = {
              kind: 'spline_insert',
              splineId: sp.id,
              afterIndex: i,
              t,
              position: pos,
              visualPos: [pos[0], pos[1] + 0.22, pos[2]],
            };
          }
        }
      }
    }
    }

    // 2. Polygon perimeter edge insertion & interior slope-point insertion (strictly scoped to selected polygon!)
    if (
      activeSelection.kind === 'polygon' ||
      activeSelection.kind === 'polygon_vertex' ||
      activeSelection.kind === 'polygon_curve' ||
      activeSelection.kind === 'polygon_interior'
    ) {
    for (const poly of hole.polygons) {
      if (poly.id !== activeSelection.id) continue;
      const n = poly.vertices.length;
      if (n < 3) continue;
      const selBonus = 0.008;
      const tiltXSlope = Math.tan(
        (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
      );
      const tiltZSlope = Math.tan(
        (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
      );
      const polyY = (lx: number, lz: number, ly = 0): number =>
        poly.position[1] + ly + lx * tiltXSlope + lz * tiltZSlope;

      for (let i = 0; i < n; i++) {
        const va = poly.vertices[i];
        const vb = poly.vertices[(i + 1) % n];
        const subSteps = va.curveControl ? 8 : 1;
        for (let s = 0; s < subSteps; s++) {
          const u0 = s / subSteps;
          const u1 = (s + 1) / subSteps;
          const evalPt = (u: number): Vec3Tuple => {
            let lx: number;
            let lz: number;
            if (va.curveControl) {
              const inv = 1 - u;
              lx =
                inv * inv * va.x +
                2 * inv * u * va.curveControl[0] +
                u * u * vb.x;
              lz =
                inv * inv * va.z +
                2 * inv * u * va.curveControl[1] +
                u * u * vb.z;
            } else {
              lx = va.x + (vb.x - va.x) * u;
              lz = va.z + (vb.z - va.z) * u;
            }
            const ly = (va.y ?? 0) + ((vb.y ?? 0) - (va.y ?? 0)) * u;
            return [
              poly.position[0] + lx,
              polyY(lx, lz, ly),
              poly.position[2] + lz,
            ];
          };

          const p0 = evalPt(u0);
          const p1 = evalPt(u1);
          this.scratchSegA.set(p0[0], p0[1] + 0.16, p0[2]);
          this.scratchSegB.set(p1[0], p1[1] + 0.16, p1[2]);
          const localT = this.closestSegmentParamToRay(
            this.scratchSegA,
            this.scratchSegB
          );
          const u = Math.max(0.04, Math.min(0.96, u0 + (u1 - u0) * localT));
          const hitPt = evalPt(u);
          this.scratchSegClosest.set(hitPt[0], hitPt[1] + 0.16, hitPt[2]);
          const d = this.screenDistToPointNdc(
            this.scratchSegClosest,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          if (d <= LINE_THRESH) {
            const score = d - selBonus;
            if (score < bestScore) {
              bestScore = score;
              const pos: Vec3Tuple = [
                Number(hitPt[0].toFixed(3)),
                Number(hitPt[1].toFixed(3)),
                Number(hitPt[2].toFixed(3)),
              ];
              best = {
                kind: 'polygon_insert',
                polyId: poly.id,
                edgeIndex: i,
                t: u,
                position: pos,
                visualPos: [pos[0], pos[1] + 0.16, pos[2]],
              };
            }
          }
        }
      }

      // If cursor is NOT hovering a perimeter edge, check if ray hits the interior of this selected polygon!
      if (!best) {
        const rayO = this.raycaster.ray.origin;
        const rayD = this.raycaster.ray.direction;
        // Plane: (x - ox)*(-tiltXSlope) + (y - oy)*1 + (z - oz)*(-tiltZSlope) = 0
        const denom =
          -tiltXSlope * rayD.x + rayD.y - tiltZSlope * rayD.z;
        if (Math.abs(denom) > 1e-5) {
          const num =
            tiltXSlope * (rayO.x - poly.position[0]) -
            (rayO.y - poly.position[1]) +
            tiltZSlope * (rayO.z - poly.position[2]);
          const tHit = num / denom;
          if (tHit > 0.05 && tHit < 200) {
            const hx = rayO.x + rayD.x * tHit;
            const hz = rayO.z + rayD.z * tHit;
            const lx = hx - poly.position[0];
            const lz = hz - poly.position[2];
            const sampled = samplePolygonPerimeter(poly, 8);
            if (sampled.length >= 3 && pointInPolygon2D(lx, lz, sampled)) {
              // Ensure a small clearance from perimeter edges & existing interior points
              let minEdgeDist = Infinity;
              for (let k = 0; k < sampled.length; k++) {
                const a = sampled[k];
                const b = sampled[(k + 1) % sampled.length];
                const edx = b.x - a.x;
                const edz = b.z - a.z;
                const elSq = edx * edx + edz * edz;
                const et =
                  elSq > 1e-8
                    ? Math.max(0, Math.min(1, ((lx - a.x) * edx + (lz - a.z) * edz) / elSq))
                    : 0;
                const ed = Math.hypot(lx - (a.x + edx * et), lz - (a.z + edz * et));
                if (ed < minEdgeDist) minEdgeDist = ed;
              }
              let tooCloseToExisting = false;
              for (const ip of poly.interiorPoints ?? []) {
                if (Math.hypot(lx - ip.x, lz - ip.z) < 0.14) {
                  tooCloseToExisting = true;
                  break;
                }
              }
              if (minEdgeDist >= 0.12 && !tooCloseToExisting) {
                const localY = samplePolygonSurfaceLocalY(poly, lx, lz);
                const wy = polyY(lx, lz, localY);
                const pos: Vec3Tuple = [
                  Number(hx.toFixed(3)),
                  Number(wy.toFixed(3)),
                  Number(hz.toFixed(3)),
                ];
                best = {
                  kind: 'polygon_interior_insert',
                  polyId: poly.id,
                  position: pos,
                  visualPos: [pos[0], pos[1] + 0.18, pos[2]],
                };
              }
            }
          }
        }
      }
    }
    }

    return best;
  }

  /**
   * Finds the closest removable point under the cursor when holding Alt/Option in Select mode,
   * strictly scoped to the currently selected spline, polygon, or bumper:
   *  - Spline control points (only when `points.length > 2`)
   *  - Polygon vertices (only when `vertices.length > 3`)
   *  - Standalone bumper points (only when `points.length > 2`)
   */
  pickAltRemoveCandidate(
    ndcX: number,
    ndcY: number,
    camera: THREE.Camera,
    hole: HoleDefinition,
    activeSelection: DesignerSelection | null,
    aspect = 1.6
  ): AltRemoveCandidate | null {
    if (!this.group.visible || !activeSelection) return null;

    const POINT_THRESH = 0.085;
    let bestScore = Infinity;
    let best: AltRemoveCandidate | null = null;

    if (
      activeSelection.kind === 'spline' ||
      activeSelection.kind === 'spline_point'
    ) {
    for (const sp of hole.splines) {
      if (sp.id !== activeSelection.id) continue;
      if (sp.points.length <= 2) continue;
      const selBonus = 0.008;
      for (let i = 0; i < sp.points.length; i++) {
        const pt = sp.points[i].position;
        const visualPos: Vec3Tuple = [pt[0], pt[1] + 0.22, pt[2]];
        this.scratchSegA.set(visualPos[0], visualPos[1], visualPos[2]);
        const d = this.screenDistToPointNdc(
          this.scratchSegA,
          ndcX,
          ndcY,
          camera,
          aspect
        );
        if (d <= POINT_THRESH && d - selBonus < bestScore) {
          bestScore = d - selBonus;
          best = {
            kind: 'spline_point',
            splineId: sp.id,
            pointIndex: i,
            position: [...pt],
            visualPos,
          };
        }
      }
    }
    }

    if (
      activeSelection.kind === 'polygon' ||
      activeSelection.kind === 'polygon_vertex' ||
      activeSelection.kind === 'polygon_curve' ||
      activeSelection.kind === 'polygon_interior'
    ) {
    for (const poly of hole.polygons) {
      if (poly.id !== activeSelection.id) continue;
      const selBonus = 0.008;
      const tiltXSlope = Math.tan(
        (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
      );
      const tiltZSlope = Math.tan(
        (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
      );
      if (poly.vertices.length > 3) {
      for (let i = 0; i < poly.vertices.length; i++) {
        const v = poly.vertices[i];
        const wx = poly.position[0] + v.x;
        const wy =
          poly.position[1] +
          (v.y ?? 0) +
          v.x * tiltXSlope +
          v.z * tiltZSlope;
        const wz = poly.position[2] + v.z;
        const visualPos: Vec3Tuple = [wx, wy + 0.18, wz];
        this.scratchSegA.set(visualPos[0], visualPos[1], visualPos[2]);
        const d = this.screenDistToPointNdc(
          this.scratchSegA,
          ndcX,
          ndcY,
          camera,
          aspect
        );
        if (d <= POINT_THRESH && d - selBonus < bestScore) {
          bestScore = d - selBonus;
          best = {
            kind: 'polygon_vertex',
            polyId: poly.id,
            vertexIndex: i,
            position: [wx, wy, wz],
            visualPos,
          };
        }
      }
      }
      if (poly.interiorPoints) {
        for (let i = 0; i < poly.interiorPoints.length; i++) {
          const ip = poly.interiorPoints[i];
          const wx = poly.position[0] + ip.x;
          const wy =
            poly.position[1] +
            (ip.y ?? 0) +
            ip.x * tiltXSlope +
            ip.z * tiltZSlope;
          const wz = poly.position[2] + ip.z;
          const visualPos: Vec3Tuple = [wx, wy + 0.2, wz];
          this.scratchSegA.set(visualPos[0], visualPos[1], visualPos[2]);
          const d = this.screenDistToPointNdc(
            this.scratchSegA,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          if (d <= POINT_THRESH && d - selBonus < bestScore) {
            bestScore = d - selBonus;
            best = {
              kind: 'polygon_interior',
              polyId: poly.id,
              pointIndex: i,
              position: [wx, wy, wz],
              visualPos,
            };
          }
        }
      }
      if (poly.constraintLines && poly.constraintLines.length > 0) {
        this.scratchNdc.set(ndcX, ndcY);
        this.raycaster.setFromCamera(this.scratchNdc, camera);
        const LINE_THRESH = 0.068;
        const resolveRef = (ref: PolygonPointRef): Vec3Tuple | null => {
          if (ref.kind === 'vertex') {
            const v = poly.vertices[ref.index];
            if (!v) return null;
            return [
              poly.position[0] + v.x,
              poly.position[1] +
                (v.y ?? 0) +
                v.x * tiltXSlope +
                v.z * tiltZSlope,
              poly.position[2] + v.z,
            ];
          }
          const ip = poly.interiorPoints?.[ref.index];
          if (!ip) return null;
          return [
            poly.position[0] + ip.x,
            poly.position[1] +
              (ip.y ?? 0) +
              ip.x * tiltXSlope +
              ip.z * tiltZSlope,
            poly.position[2] + ip.z,
          ];
        };
        for (let i = 0; i < poly.constraintLines.length; i++) {
          const cline = poly.constraintLines[i];
          const pa = resolveRef(cline.a);
          const pb = resolveRef(cline.b);
          if (!pa || !pb) continue;
          this.scratchSegA.set(pa[0], pa[1] + 0.19, pa[2]);
          this.scratchSegB.set(pb[0], pb[1] + 0.19, pb[2]);
          const rawT = this.closestSegmentParamToRay(
            this.scratchSegA,
            this.scratchSegB
          );
          const t = Math.max(0.08, Math.min(0.92, rawT));
          this.scratchSegClosest.lerpVectors(
            this.scratchSegA,
            this.scratchSegB,
            t
          );
          const d = this.screenDistToPointNdc(
            this.scratchSegClosest,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          if (d <= LINE_THRESH && d < bestScore) {
            bestScore = d;
            const wx = pa[0] + (pb[0] - pa[0]) * t;
            const wy = pa[1] + (pb[1] - pa[1]) * t;
            const wz = pa[2] + (pb[2] - pa[2]) * t;
            best = {
              kind: 'polygon_constraint_line',
              polyId: poly.id,
              lineIndex: i,
              position: [wx, wy, wz],
              visualPos: [wx, wy + 0.19, wz],
            };
          }
        }
      }
    }
    }

    if (
      hole.bumpers &&
      (activeSelection.kind === 'bumper' ||
        activeSelection.kind === 'bumper_point')
    ) {
      for (const bm of hole.bumpers) {
        if (bm.id !== activeSelection.id) continue;
        if (bm.points.length <= 2) continue;
        const selBonus = 0.008;
        for (let i = 0; i < bm.points.length; i++) {
          const pt = bm.points[i];
          const visualPos: Vec3Tuple = [pt[0], pt[1] + 0.2, pt[2]];
          this.scratchSegA.set(visualPos[0], visualPos[1], visualPos[2]);
          const d = this.screenDistToPointNdc(
            this.scratchSegA,
            ndcX,
            ndcY,
            camera,
            aspect
          );
          if (d <= POINT_THRESH && d - selBonus < bestScore) {
            bestScore = d - selBonus;
            best = {
              kind: 'bumper_point',
              bumperId: bm.id,
              pointIndex: i,
              position: [...pt],
              visualPos,
            };
          }
        }
      }
    }

    return best;
  }

  /**
   * Shows or hides the billboarded circular "+" Ctrl-insert preview badge (and
   * extension preview segment when extending an open spline endpoint).
   */
  setCtrlInsertPreview(
    candidate: CtrlInsertCandidate | null,
    camera: THREE.Camera | null
  ): void {
    if (!candidate || !camera || !this.group.visible) {
      this.ctrlPreviewGroup.visible = false;
      return;
    }

    this.ctrlPreviewGroup.visible = true;
    this.ctrlDiscMesh.material = this.matCtrlDisc;
    this.ctrlPlusVMesh.visible = true;
    const [vx, vy, vz] = candidate.visualPos;
    this.ctrlBadgeGroup.position.set(vx, vy, vz);
    this.ctrlBadgeGroup.quaternion.copy(camera.quaternion);
    const camDist = camera.position.distanceTo(this.ctrlBadgeGroup.position);
    const scale = Math.max(0.55, Math.min(1.85, camDist * 0.068));
    this.ctrlBadgeGroup.scale.setScalar(scale);

    if (candidate.kind === 'spline_extend') {
      const ep = candidate.endpointPos;
      this.ctrlExtendPositions[0] = ep[0];
      this.ctrlExtendPositions[1] = ep[1] + 0.22;
      this.ctrlExtendPositions[2] = ep[2];
      this.ctrlExtendPositions[3] = vx;
      this.ctrlExtendPositions[4] = vy;
      this.ctrlExtendPositions[5] = vz;
      (
        this.ctrlExtendLineGeo.getAttribute('position') as THREE.BufferAttribute
      ).needsUpdate = true;
      this.ctrlExtendLine.visible = true;
    } else {
      this.ctrlExtendLine.visible = false;
    }
  }

  /**
   * Shows or hides the billboarded circular "-" Alt/Option-remove preview badge
   * directly on a removable spline point, polygon vertex, or bumper point.
   */
  setAltRemovePreview(
    candidate: AltRemoveCandidate | null,
    camera: THREE.Camera | null
  ): void {
    if (!candidate || !camera || !this.group.visible) {
      this.ctrlPreviewGroup.visible = false;
      return;
    }

    this.ctrlPreviewGroup.visible = true;
    this.ctrlDiscMesh.material = this.matAltRemoveDisc;
    this.ctrlPlusVMesh.visible = false;
    this.ctrlExtendLine.visible = false;
    const [vx, vy, vz] = candidate.visualPos;
    this.ctrlBadgeGroup.position.set(vx, vy, vz);
    this.ctrlBadgeGroup.quaternion.copy(camera.quaternion);
    const camDist = camera.position.distanceTo(this.ctrlBadgeGroup.position);
    const scale = Math.max(0.55, Math.min(1.85, camDist * 0.068));
    this.ctrlBadgeGroup.scale.setScalar(scale);
  }

  /**
   * Highlights the exact attachment socket, wall seam, or bumper snap point that
   * clicking or dropping will snap onto (including seam width and outgoing pitch/heading).
   */
  setSnapPreview(preview: PlacementSnapPreview | null): void {
    if (!preview || !this.group.visible) {
      this.snapPreviewGroup.visible = false;
      return;
    }
    const mat =
      preview.kind === 'wall' ? this.matSnapWall : this.matSnapSocket;
    this.snapRingMesh.material = mat;
    this.snapSpanBarMesh.material = mat;
    this.snapArrowShaftMesh.material = mat;
    this.snapArrowHeadMesh.material = mat;

    const showDir = preview.width > 0.1;
    this.snapSpanBarMesh.visible = showDir;
    this.snapArrowShaftMesh.visible = showDir;
    this.snapArrowHeadMesh.visible = showDir;
    if (showDir) {
      this.snapSpanBarMesh.scale.set(preview.width, 1, 1);
    }

    this.snapPreviewGroup.position.set(
      preview.position[0],
      preview.position[1] + 0.03,
      preview.position[2]
    );
    this.snapPreviewGroup.rotation.set(
      (preview.pitchDeg * Math.PI) / 180,
      (preview.yawDeg * Math.PI) / 180,
      0
    );
    this.snapPreviewGroup.visible = true;
  }

  /**
   * Highlights a located quality issue in 3D with a high-contrast beacon and
   * translucent + wireframe overlay on any offending triangles (or hides when null).
   */
  setIssueHighlight(
    highlight: {
      position?: Vec3Tuple;
      triangles?: Array<[Vec3Tuple, Vec3Tuple, Vec3Tuple]>;
      severity: 'error' | 'warning';
    } | null
  ): void {
    if (!highlight || (!highlight.position && !highlight.triangles?.length)) {
      this.issueHighlightGroup.visible = false;
      return;
    }

    const isErr = highlight.severity === 'error';
    const fillMat = isErr ? this.matIssueFillErr : this.matIssueFillWarn;
    const wireMat = isErr ? this.matIssueWireErr : this.matIssueWireWarn;
    this.issueTriFillMesh.material = fillMat;
    this.issueTriWireMesh.material = wireMat;
    this.issueRingMesh.material = fillMat;
    this.issuePinMesh.material = fillMat;
    this.issueDiamondMesh.material = fillMat;

    const tris = highlight.triangles ?? [];
    if (tris.length > 0) {
      const fillVerts = new Float32Array(tris.length * 9);
      const wireVerts = new Float32Array(tris.length * 18);
      for (let i = 0; i < tris.length; i++) {
        const [a, b, c] = tris[i];
        const f = i * 9;
        fillVerts[f] = a[0];
        fillVerts[f + 1] = a[1] + 0.015;
        fillVerts[f + 2] = a[2];
        fillVerts[f + 3] = b[0];
        fillVerts[f + 4] = b[1] + 0.015;
        fillVerts[f + 5] = b[2];
        fillVerts[f + 6] = c[0];
        fillVerts[f + 7] = c[1] + 0.015;
        fillVerts[f + 8] = c[2];

        const w = i * 18;
        // Edge a->b
        wireVerts[w] = a[0];
        wireVerts[w + 1] = a[1] + 0.02;
        wireVerts[w + 2] = a[2];
        wireVerts[w + 3] = b[0];
        wireVerts[w + 4] = b[1] + 0.02;
        wireVerts[w + 5] = b[2];
        // Edge b->c
        wireVerts[w + 6] = b[0];
        wireVerts[w + 7] = b[1] + 0.02;
        wireVerts[w + 8] = b[2];
        wireVerts[w + 9] = c[0];
        wireVerts[w + 10] = c[1] + 0.02;
        wireVerts[w + 11] = c[2];
        // Edge c->a
        wireVerts[w + 12] = c[0];
        wireVerts[w + 13] = c[1] + 0.02;
        wireVerts[w + 14] = c[2];
        wireVerts[w + 15] = a[0];
        wireVerts[w + 16] = a[1] + 0.02;
        wireVerts[w + 17] = a[2];
      }
      this.issueTriFillGeo.setAttribute(
        'position',
        new THREE.BufferAttribute(fillVerts, 3)
      );
      this.issueTriWireGeo.setAttribute(
        'position',
        new THREE.BufferAttribute(wireVerts, 3)
      );
      this.issueTriFillMesh.visible = true;
      this.issueTriWireMesh.visible = true;
    } else {
      this.issueTriFillMesh.visible = false;
      this.issueTriWireMesh.visible = false;
    }

    if (highlight.position) {
      this.issueBeaconGroup.position.set(
        highlight.position[0],
        highlight.position[1],
        highlight.position[2]
      );
      this.issueBeaconGroup.visible = true;
    } else {
      this.issueBeaconGroup.visible = false;
    }

    this.issueHighlightGroup.visible = true;
  }

  private makeOrientedBoxCorners(
    origin: Vec3Tuple,
    right: Vec3Tuple,
    up: Vec3Tuple,
    forward: Vec3Tuple,
    minL: Vec3Tuple,
    maxL: Vec3Tuple
  ): Vec3Tuple[] {
    const pt = (lx: number, ly: number, lz: number): Vec3Tuple => [
      origin[0] + right[0] * lx + up[0] * ly + forward[0] * lz,
      origin[1] + right[1] * lx + up[1] * ly + forward[1] * lz,
      origin[2] + right[2] * lx + up[2] * ly + forward[2] * lz,
    ];
    return [
      pt(minL[0], minL[1], minL[2]),
      pt(maxL[0], minL[1], minL[2]),
      pt(maxL[0], minL[1], maxL[2]),
      pt(minL[0], minL[1], maxL[2]),
      pt(minL[0], maxL[1], minL[2]),
      pt(maxL[0], maxL[1], minL[2]),
      pt(maxL[0], maxL[1], maxL[2]),
      pt(minL[0], maxL[1], maxL[2]),
    ];
  }

  private getYawBasis(yawDeg: number): {
    right: Vec3Tuple;
    up: Vec3Tuple;
    forward: Vec3Tuple;
  } {
    const rad = (yawDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return {
      right: [c, 0, -s],
      up: [0, 1, 0],
      forward: [s, 0, c],
    };
  }

  private getOrientedBoxCornersForEntity(
    hole: HoleDefinition,
    id: string,
    pad = 0
  ): Vec3Tuple[] | null {
    const solid = hole.solids?.find((s) => s.id === id);
    if (solid) {
      const b = getSolidBasisWorld(solid);
      const hx = b.scale[0] * 0.5 + pad;
      const sy = b.scale[1] + pad;
      const hz = b.scale[2] * 0.5 + pad;
      return this.makeOrientedBoxCorners(
        b.origin,
        b.right,
        b.up,
        b.forward,
        [-hx, -pad * 0.25, -hz],
        [hx, sy, hz]
      );
    }
    const obs = hole.obstacles.find((o) => o.id === id);
    if (obs) {
      if (obs.kind === 'sliding_gate') {
        const spec = resolveSlidingGateSpec(obs);
        const { right, up, forward } = this.getYawBasis(spec.yawDeg);
        const hx = spec.postOffset + 0.16 + pad;
        const h = (obs.height ?? 0.65) + pad;
        const hz = 0.2 + pad;
        return this.makeOrientedBoxCorners(
          spec.center,
          right,
          up,
          forward,
          [-hx, 0, -hz],
          [hx, h, hz]
        );
      }
      const { right, up, forward } = this.getYawBasis(obs.yawDeg ?? 0);
      const hx =
        (obs.size?.[0] !== undefined
          ? obs.size[0] * 0.5
          : (obs.radius ?? 0.45)) + pad;
      const h =
        (obs.kind === 'rotating_windmill'
          ? 1.9
          : obs.kind === 'pendulum_blocker'
            ? 1.6
            : (obs.height ?? obs.size?.[1] ?? 0.6)) + pad;
      const hz =
        (obs.size?.[2] !== undefined
          ? obs.size[2] * 0.5
          : (obs.radius ?? 0.45)) + pad;
      return this.makeOrientedBoxCorners(
        obs.position,
        right,
        up,
        forward,
        [-hx, 0, -hz],
        [hx, h, hz]
      );
    }
    const prop = hole.props.find((p) => p.id === id);
    if (prop) {
      const sc =
        typeof prop.scale === 'number' ? prop.scale : (prop.scale?.[0] ?? 1);
      const r = 0.45 * sc + pad;
      const h = 1.2 * sc + pad;
      const { right, up, forward } = this.getYawBasis(prop.yawDeg ?? 0);
      return this.makeOrientedBoxCorners(
        prop.position,
        right,
        up,
        forward,
        [-r, 0, -r],
        [r, h, r]
      );
    }
    const b = getEntityWorldBounds(hole, id);
    if (!b) return null;
    const x0 = b.min[0] - pad;
    const y0 = b.min[1] - pad * 0.25;
    const z0 = b.min[2] - pad;
    const x1 = b.max[0] + pad;
    const y1 = b.max[1] + pad;
    const z1 = b.max[2] + pad;
    return [
      [x0, y0, z0],
      [x1, y0, z0],
      [x1, y0, z1],
      [x0, y0, z1],
      [x0, y1, z0],
      [x1, y1, z0],
      [x1, y1, z1],
      [x0, y1, z1],
    ];
  }

  private getOrientedBoxCornersForGroup(
    hole: HoleDefinition,
    groupId: string,
    pad = 0
  ): Vec3Tuple[] | null {
    const grp = hole.groups?.find((g) => g.id === groupId);
    if (!grp) return null;
    const yaw = grp.yawDeg ?? 0;
    const pitch = grp.pitchDeg ?? 0;
    const roll = grp.rollDeg ?? 0;
    const hasRot =
      Math.abs(yaw) > 1e-3 || Math.abs(pitch) > 1e-3 || Math.abs(roll) > 1e-3;
    if (!hasRot) {
      const b = getGroupBounds(hole, groupId);
      if (!b) return null;
      const x0 = b.min[0] - pad;
      const y0 = b.min[1] - pad * 0.25;
      const z0 = b.min[2] - pad;
      const x1 = b.max[0] + pad;
      const y1 = b.max[1] + pad;
      const z1 = b.max[2] + pad;
      return [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
        [x0, y1, z0],
        [x1, y1, z0],
        [x1, y1, z1],
        [x0, y1, z1],
      ];
    }
    const { entityIds } = collectGroupDescendantIds(hole, groupId);
    if (entityIds.size === 0) return null;
    const grpBasis = getSolidBasisWorld({
      position: grp.position,
      scale: [1, 1, 1],
      yawDeg: yaw,
      pitchDeg: pitch,
      rollDeg: roll,
    });
    let minLx = Infinity;
    let minLy = Infinity;
    let minLz = Infinity;
    let maxLx = -Infinity;
    let maxLy = -Infinity;
    let maxLz = -Infinity;
    let any = false;
    for (const eid of entityIds) {
      const corners = this.getOrientedBoxCornersForEntity(hole, eid, 0);
      if (!corners) continue;
      for (const c of corners) {
        const dx = c[0] - grpBasis.origin[0];
        const dy = c[1] - grpBasis.origin[1];
        const dz = c[2] - grpBasis.origin[2];
        const lx =
          dx * grpBasis.right[0] +
          dy * grpBasis.right[1] +
          dz * grpBasis.right[2];
        const ly =
          dx * grpBasis.up[0] + dy * grpBasis.up[1] + dz * grpBasis.up[2];
        const lz =
          dx * grpBasis.forward[0] +
          dy * grpBasis.forward[1] +
          dz * grpBasis.forward[2];
        if (lx < minLx) minLx = lx;
        if (ly < minLy) minLy = ly;
        if (lz < minLz) minLz = lz;
        if (lx > maxLx) maxLx = lx;
        if (ly > maxLy) maxLy = ly;
        if (lz > maxLz) maxLz = lz;
        any = true;
      }
    }
    if (!any) return null;
    return this.makeOrientedBoxCorners(
      grpBasis.origin,
      grpBasis.right,
      grpBasis.up,
      grpBasis.forward,
      [minLx - pad, minLy - pad * 0.25, minLz - pad],
      [maxLx + pad, maxLy + pad, maxLz + pad]
    );
  }

  /**
   * Renders a lightweight pre-selection 3D outline around the object currently under
   * the cursor (zero per-frame heap allocations via pooled LineSegments buffer).
   */
  setHoverHighlight(
    hole: HoleDefinition | null,
    selection: DesignerSelection | null
  ): void {
    const key =
      hole && selection && this.group.visible
        ? `${selection.kind}:${selection.id}:${selection.subIndex ?? ''}`
        : '';
    if (!key) {
      this.lastHoverKey = '';
      this.hoverHighlightGroup.visible = false;
      return;
    }
    if (key === this.lastHoverKey && this.hoverHighlightGroup.visible) {
      return;
    }
    this.lastHoverKey = key;

    let segIdx = 0;
    const pos = this.hoverPositions;
    const maxSegs = this.hoverMaxSegs;
    const pushSeg = (
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number
    ): void => {
      if (segIdx >= maxSegs) return;
      const o = segIdx * 6;
      pos[o] = ax;
      pos[o + 1] = ay;
      pos[o + 2] = az;
      pos[o + 3] = bx;
      pos[o + 4] = by;
      pos[o + 5] = bz;
      segIdx++;
    };
    const pushCornersBox = (corners: Vec3Tuple[]): void => {
      pushSeg(corners[0][0], corners[0][1], corners[0][2], corners[1][0], corners[1][1], corners[1][2]);
      pushSeg(corners[1][0], corners[1][1], corners[1][2], corners[2][0], corners[2][1], corners[2][2]);
      pushSeg(corners[2][0], corners[2][1], corners[2][2], corners[3][0], corners[3][1], corners[3][2]);
      pushSeg(corners[3][0], corners[3][1], corners[3][2], corners[0][0], corners[0][1], corners[0][2]);
      pushSeg(corners[4][0], corners[4][1], corners[4][2], corners[5][0], corners[5][1], corners[5][2]);
      pushSeg(corners[5][0], corners[5][1], corners[5][2], corners[6][0], corners[6][1], corners[6][2]);
      pushSeg(corners[6][0], corners[6][1], corners[6][2], corners[7][0], corners[7][1], corners[7][2]);
      pushSeg(corners[7][0], corners[7][1], corners[7][2], corners[4][0], corners[4][1], corners[4][2]);
      pushSeg(corners[0][0], corners[0][1], corners[0][2], corners[4][0], corners[4][1], corners[4][2]);
      pushSeg(corners[1][0], corners[1][1], corners[1][2], corners[5][0], corners[5][1], corners[5][2]);
      pushSeg(corners[2][0], corners[2][1], corners[2][2], corners[6][0], corners[6][1], corners[6][2]);
      pushSeg(corners[3][0], corners[3][1], corners[3][2], corners[7][0], corners[7][1], corners[7][2]);
    };
    const pushBox = (
      x0: number,
      y0: number,
      z0: number,
      x1: number,
      y1: number,
      z1: number
    ): void => {
      pushSeg(x0, y0, z0, x1, y0, z0);
      pushSeg(x1, y0, z0, x1, y0, z1);
      pushSeg(x1, y0, z1, x0, y0, z1);
      pushSeg(x0, y0, z1, x0, y0, z0);
      pushSeg(x0, y1, z0, x1, y1, z0);
      pushSeg(x1, y1, z0, x1, y1, z1);
      pushSeg(x1, y1, z1, x0, y1, z1);
      pushSeg(x0, y1, z1, x0, y1, z0);
      pushSeg(x0, y0, z0, x0, y1, z0);
      pushSeg(x1, y0, z0, x1, y1, z0);
      pushSeg(x1, y0, z1, x1, y1, z1);
      pushSeg(x0, y0, z1, x0, y1, z1);
    };

    if (
      selection!.kind === 'polygon' ||
      selection!.kind === 'polygon_vertex' ||
      selection!.kind === 'polygon_curve' ||
      selection!.kind === 'polygon_interior'
    ) {
      const poly = hole!.polygons.find((p) => p.id === selection!.id);
      if (poly && poly.vertices.length >= 2) {
        const tiltXSlope = Math.tan(
          (Math.max(-65, Math.min(65, poly.tiltXDeg ?? 0)) * Math.PI) / 180
        );
        const tiltZSlope = Math.tan(
          (Math.max(-65, Math.min(65, poly.tiltZDeg ?? 0)) * Math.PI) / 180
        );
        const verts =
          poly.vertices.length >= 3
            ? samplePolygonPerimeter(poly, 8)
            : poly.vertices.map((v) => ({ x: v.x, z: v.z, y: v.y ?? 0 }));
        const m = verts.length;
        const step = Math.max(1, Math.ceil(m / (maxSegs - 4)));
        const pts: Array<[number, number, number]> = [];
        for (let i = 0; i < m; i += step) {
          const v = verts[i];
          const wy =
            poly.position[1] +
            v.y +
            v.x * tiltXSlope +
            v.z * tiltZSlope +
            0.1;
          pts.push([poly.position[0] + v.x, wy, poly.position[2] + v.z]);
        }
        const count = m >= 3 ? pts.length : pts.length - 1;
        for (let i = 0; i < count; i++) {
          const a = pts[i];
          const b = pts[(i + 1) % pts.length];
          pushSeg(a[0], a[1], a[2], b[0], b[1], b[2]);
        }
      }
    } else if (selection!.kind === 'spline' || selection!.kind === 'spline_point') {
      const sp = hole!.splines.find((s) => s.id === selection!.id);
      if (sp && sp.points.length >= 2) {
        const n = sp.points.length;
        const count = sp.closed ? n : n - 1;
        for (let i = 0; i < count; i++) {
          const a = sp.points[i].position;
          const b = sp.points[(i + 1) % n].position;
          const dx = b[0] - a[0];
          const dz = b[2] - a[2];
          const len = Math.hypot(dx, dz) || 1;
          const rx = -dz / len;
          const rz = dx / len;
          const hwA = sp.points[i].width * 0.5;
          const hwB = sp.points[(i + 1) % n].width * 0.5;
          pushSeg(
            a[0] - rx * hwA,
            a[1] + 0.14,
            a[2] - rz * hwA,
            b[0] - rx * hwB,
            b[1] + 0.14,
            b[2] - rz * hwB
          );
          pushSeg(
            a[0] + rx * hwA,
            a[1] + 0.14,
            a[2] + rz * hwA,
            b[0] + rx * hwB,
            b[1] + 0.14,
            b[2] + rz * hwB
          );
        }
      }
    } else if (selection!.kind === 'piece') {
      const p = hole!.pieces.find((x) => x.id === selection!.id);
      if (p) {
        const built = buildModularPiece(
          {
            ...p,
            bumperLeft: true,
            bumperRight: true,
            bumperFront: true,
            bumperBack: true,
            bumperInner: true,
            bumperOuter: true,
          },
          { deferCurbs: true }
        );
        for (const seg of built.curbSegments) {
          if (seg.virtualOpen) continue;
          pushSeg(
            seg.p0[0],
            seg.p0[1] + 0.15,
            seg.p0[2],
            seg.p1[0],
            seg.p1[1] + 0.15,
            seg.p1[2]
          );
        }
      }
    } else if (selection!.kind === 'bumper' || selection!.kind === 'bumper_point') {
      const bm = hole!.bumpers?.find((x) => x.id === selection!.id);
      if (bm && bm.points.length >= 2) {
        const count = bm.closed ? bm.points.length : bm.points.length - 1;
        for (let i = 0; i < count; i++) {
          const a = bm.points[i];
          const b = bm.points[(i + 1) % bm.points.length];
          pushSeg(a[0], a[1] + 0.2, a[2], b[0], b[1] + 0.2, b[2]);
        }
      }
    } else if (
      selection!.kind === 'wall_opening' ||
      selection!.kind === 'wall_opening_a' ||
      selection!.kind === 'wall_opening_b'
    ) {
      const op = hole!.wallOpenings?.find((x) => x.id === selection!.id);
      if (op) {
        pushSeg(
          op.pointA[0],
          op.pointA[1] + 0.22,
          op.pointA[2],
          op.pointB[0],
          op.pointB[1] + 0.22,
          op.pointB[2]
        );
      }
    } else if (selection!.kind === 'tee') {
      const { right, up, forward } = this.getYawBasis(hole!.tee.yawDeg);
      pushCornersBox(
        this.makeOrientedBoxCorners(
          hole!.tee.position,
          right,
          up,
          forward,
          [-0.5, 0, -0.3],
          [0.5, 0.35, 0.3]
        )
      );
    } else if (selection!.kind === 'cup') {
      const cup = hole!.cups.find((c) => c.id === selection!.id);
      if (cup) {
        const c = cup.position;
        pushBox(c[0] - 0.35, c[1], c[2] - 0.35, c[0] + 0.35, c[1] + 1.2, c[2] + 0.35);
      }
    } else if (selection!.kind === 'hole_elevation' && selection!.subIndex !== undefined) {
      const node = hole!.elevationNodes?.[selection!.subIndex];
      if (node) {
        const baseY = node.baseY ?? 0;
        const r = Math.max(0.3, node.radius);
        const topY = baseY + Math.max(0.3, Math.abs(node.deltaY));
        pushBox(node.x - r, baseY, node.z - r, node.x + r, topY, node.z + r);
      }
    } else if (selection!.kind === 'group') {
      const corners = this.getOrientedBoxCornersForGroup(hole!, selection!.id, 0.03);
      if (corners) {
        pushCornersBox(corners);
      }
    } else {
      const corners = this.getOrientedBoxCornersForEntity(hole!, selection!.id, 0.02);
      if (corners) {
        pushCornersBox(corners);
      }
    }

    if (segIdx === 0) {
      this.hoverHighlightGroup.visible = false;
      return;
    }

    const posAttr = this.hoverLineGeo.getAttribute(
      'position'
    ) as THREE.BufferAttribute;
    posAttr.needsUpdate = true;
    this.hoverLineGeo.setDrawRange(0, segIdx * 2);
    this.hoverHighlightGroup.visible = true;
  }

  dispose(): void {
    this.clearDynamic();
    this.hoverLineGeo.dispose();
    this.matHoverLine.dispose();
    this.issueTriFillGeo.dispose();
    this.issueTriWireGeo.dispose();
    this.issueRingGeo.dispose();
    this.issuePinGeo.dispose();
    this.issueDiamondGeo.dispose();
    this.matIssueFillWarn.dispose();
    this.matIssueFillErr.dispose();
    this.matIssueWireWarn.dispose();
    this.matIssueWireErr.dispose();
    this.ctrlDiscGeo.dispose();
    this.ctrlBorderGeo.dispose();
    this.ctrlPlusHGeo.dispose();
    this.ctrlPlusVGeo.dispose();
    this.ctrlExtendLineGeo.dispose();
    this.snapRingGeo.dispose();
    this.snapDotGeo.dispose();
    this.snapSpanBarGeo.dispose();
    this.snapArrowShaftGeo.dispose();
    this.snapArrowHeadGeo.dispose();
    this.matCtrlDisc.dispose();
    this.matAltRemoveDisc.dispose();
    this.matCtrlWhite.dispose();
    this.matCtrlExtendLine.dispose();
    this.matSnapSocket.dispose();
    this.matSnapWall.dispose();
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
    this.matConstraintLine.dispose();
    this.matAnchorParentLine.dispose();
    this.matAnchorChildLine.dispose();
    this.matAnchorParentRing.dispose();
    this.matMultiBoxLine.dispose();
    this.matMotionNode.dispose();
    this.matMotionLine.dispose();
    this.gridHelper.geometry.dispose();
  }
}
