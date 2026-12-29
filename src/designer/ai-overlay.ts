import * as THREE from 'three';
import type { AiHoleAnalysis, AiPathRoute, AiRouteArchetype } from '../ai/types.ts';

const ARCHETYPE_HEX: Record<AiRouteArchetype, number> = {
  optimal: 0x22c55e, // emerald
  safe: 0x38bdf8, // sky cyan
  shortcut: 0xf59e0b, // amber gold
  bank: 0xa855f7, // violet
  alternate: 0xfb7185, // coral pink
};

const ROUTE_FALLBACK_PALETTE = [
  0x22c55e,
  0x38bdf8,
  0xf59e0b,
  0xa855f7,
  0xfb7185,
  0x14b8a6,
];

/** Returns a stable CSS hex color string for a discovered AI route. */
export function getAiRouteColorHex(
  route: Pick<AiPathRoute, 'archetype'>,
  index: number
): string {
  const num = ARCHETYPE_HEX[route.archetype] ?? ROUTE_FALLBACK_PALETTE[index % ROUTE_FALLBACK_PALETTE.length];
  return `#${num.toString(16).padStart(6, '0')}`;
}

/**
 * Renders AI-discovered tee-to-cup routes as color-coded 3D lifted trajectory
 * ribbons, stroke landing markers, and directional chevrons in the Course
 * Designer viewport. Rebuilds only when analysis or selection changes (zero
 * per-frame allocations).
 */
export class DesignerAiRouteOverlay {
  readonly group = new THREE.Group();
  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly markerGeo = new THREE.SphereGeometry(0.052, 10, 8);
  private readonly arrowGeo = new THREE.ConeGeometry(0.045, 0.13, 8);
  private readonly hotspotRingGeo = new THREE.RingGeometry(0.62, 1.0, 24);
  private readonly hotspotDiscGeo = new THREE.CircleGeometry(0.62, 24);
  private readonly oobBeaconGeo = new THREE.ConeGeometry(0.06, 0.24, 6);

  constructor() {
    this.group.name = 'designer-ai-route-overlay';
    this.group.visible = false;
    // Rotate cone so +Z points forward for `quaternion.setFromUnitVectors`
    this.arrowGeo.rotateX(Math.PI / 2);
    // Lay hotspot rings/discs flat on the XZ plane
    this.hotspotRingGeo.rotateX(-Math.PI / 2);
    this.hotspotDiscGeo.rotateX(-Math.PI / 2);
    // Invert OOB beacon cone so tip points down toward the hazard exit edge
    this.oobBeaconGeo.rotateX(Math.PI);
  }

  clear(): void {
    while (this.group.children.length > 0) {
      this.group.remove(this.group.children[0]);
    }
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables.length = 0;
    this.group.visible = false;
  }

  rebuild(
    analysis: AiHoleAnalysis | null,
    selectedRouteId: string | null,
    visible: boolean,
    playbackActive = false,
    showHotspots = false
  ): void {
    this.clear();
    if (!analysis) {
      return;
    }

    const hasSelection = Boolean(
      selectedRouteId && analysis.routes.some((r) => r.id === selectedRouteId)
    );
    const up = new THREE.Vector3(0, 1, 0);
    const fwdZ = new THREE.Vector3(0, 0, 1);

    if (visible && analysis.routes.length > 0) {
      for (let rIdx = 0; rIdx < analysis.routes.length; rIdx++) {
        const route = analysis.routes[rIdx];
        const isSelected = !hasSelection || route.id === selectedRouteId;
        const colorHex =
          ARCHETYPE_HEX[route.archetype] ??
          ROUTE_FALLBACK_PALETTE[rIdx % ROUTE_FALLBACK_PALETTE.length];
        const tubeRadius = isSelected ? 0.022 : 0.012;
        const opacity = playbackActive
          ? isSelected
            ? 0.26
            : 0.07
          : isSelected
            ? 0.92
            : 0.28;
        // Lift slightly per route index so overlapping trajectories stay distinct
        const liftY = 0.045 + rIdx * 0.014;

        const tubeMat = new THREE.MeshBasicMaterial({
          color: colorHex,
          transparent: true,
          opacity,
          depthWrite: false,
        });
        this.disposables.push(tubeMat);

        const markerMat = new THREE.MeshBasicMaterial({
          color: isSelected ? 0xf8fafc : colorHex,
          transparent: true,
          opacity: playbackActive
            ? isSelected
              ? 0.4
              : 0.12
            : isSelected
              ? 0.96
              : 0.4,
          depthWrite: false,
        });
        this.disposables.push(markerMat);

        for (let sIdx = 0; sIdx < route.segments.length; sIdx++) {
          const seg = route.segments[sIdx];
          if (seg.length < 2) continue;

          const pts: THREE.Vector3[] = [];
          for (let pi = 0; pi < seg.length; pi++) {
            const p = seg[pi];
            const v = new THREE.Vector3(p[0], p[1] + liftY, p[2]);
            if (
              pts.length === 0 ||
              pts[pts.length - 1].distanceToSquared(v) > 0.0004
            ) {
              pts.push(v);
            }
          }
          if (pts.length < 2) continue;

          const curve = new THREE.CatmullRomCurve3(pts, false, 'centripetal', 0.25);
          const tubularSegs = Math.max(8, Math.min(84, pts.length * 3));
          const tubeGeo = new THREE.TubeGeometry(
            curve,
            tubularSegs,
            tubeRadius,
            6,
            false
          );
          this.disposables.push(tubeGeo);

          const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
          tubeMesh.renderOrder = isSelected ? 24 : 21;
          this.group.add(tubeMesh);

          // Directional chevron arrow near the middle of each stroke segment
          if (isSelected) {
            const midPt = curve.getPoint(0.45);
            const tangent = curve.getTangent(0.45).normalize();
            if (tangent.lengthSq() > 0.1) {
              const arrow = new THREE.Mesh(this.arrowGeo, tubeMat);
              arrow.position.copy(midPt);
              arrow.quaternion.setFromUnitVectors(fwdZ, tangent);
              arrow.renderOrder = 25;
              this.group.add(arrow);
            }
          }

          // Stroke rest marker at the end of intermediate strokes
          if (sIdx < route.segments.length - 1) {
            const endPt = pts[pts.length - 1];
            const marker = new THREE.Mesh(this.markerGeo, markerMat);
            marker.position.copy(endPt);
            marker.position.addScaledVector(up, 0.015);
            marker.renderOrder = isSelected ? 26 : 22;
            this.group.add(marker);
          }
        }
      }
    }

    // Spatial heatmaps: OOB exit danger zones (red/orange rings + markers) & common rest clusters (cyan rings)
    if (showHotspots) {
      const dim = playbackActive ? 0.35 : 1.0;

      if (analysis.oobHotspots && analysis.oobHotspots.length > 0) {
        const oobRingMat = new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.78 * dim,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const oobFillMat = new THREE.MeshBasicMaterial({
          color: 0xf97316,
          transparent: true,
          opacity: 0.24 * dim,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        this.disposables.push(oobRingMat, oobFillMat);

        for (let i = 0; i < analysis.oobHotspots.length; i++) {
          const hs = analysis.oobHotspots[i];
          const radius = Math.max(0.2, Math.min(0.46, 0.18 + hs.rate * 0.65));
          const ring = new THREE.Mesh(this.hotspotRingGeo, oobRingMat);
          ring.position.set(hs.position[0], hs.position[1] + 0.035, hs.position[2]);
          ring.scale.set(radius, 1, radius);
          ring.renderOrder = 23;
          this.group.add(ring);

          const fill = new THREE.Mesh(this.hotspotDiscGeo, oobFillMat);
          fill.position.set(hs.position[0], hs.position[1] + 0.032, hs.position[2]);
          fill.scale.set(radius, 1, radius);
          fill.renderOrder = 22;
          this.group.add(fill);

          const beacon = new THREE.Mesh(this.oobBeaconGeo, oobRingMat);
          beacon.position.set(hs.position[0], hs.position[1] + 0.22, hs.position[2]);
          beacon.renderOrder = 24;
          this.group.add(beacon);
        }
      }

      if (analysis.restHotspots && analysis.restHotspots.length > 0) {
        const restRingMat = new THREE.MeshBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.62 * dim,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const restFillMat = new THREE.MeshBasicMaterial({
          color: 0x38bdf8,
          transparent: true,
          opacity: 0.16 * dim,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        this.disposables.push(restRingMat, restFillMat);

        for (let i = 0; i < analysis.restHotspots.length; i++) {
          const hs = analysis.restHotspots[i];
          const radius = Math.max(0.18, Math.min(0.42, 0.16 + hs.rate * 0.55));
          const ring = new THREE.Mesh(this.hotspotRingGeo, restRingMat);
          ring.position.set(hs.position[0], hs.position[1] + 0.025, hs.position[2]);
          ring.scale.set(radius, 1, radius);
          ring.renderOrder = 20;
          this.group.add(ring);

          const fill = new THREE.Mesh(this.hotspotDiscGeo, restFillMat);
          fill.position.set(hs.position[0], hs.position[1] + 0.022, hs.position[2]);
          fill.scale.set(radius, 1, radius);
          fill.renderOrder = 19;
          this.group.add(fill);
        }
      }
    }

    this.group.visible = this.group.children.length > 0;
  }

  dispose(): void {
    this.clear();
    this.markerGeo.dispose();
    this.arrowGeo.dispose();
    this.hotspotRingGeo.dispose();
    this.hotspotDiscGeo.dispose();
    this.oobBeaconGeo.dispose();
  }
}
