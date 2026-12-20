import type {
  PhysicsTriangle,
  SurfaceMaterialId,
  Vec3Tuple,
} from '../core/types.ts';
import type { WallOpening } from './schema.ts';
import {
  addEdgeSkirt,
  computeNormal,
  pushCurbSegment,
  pushTri,
  type CurbSegment,
} from './modular-pieces.ts';

/**
 * Standardized open (uncapped) end of a modular piece or spline track.
 * `outDir` always points OUTWARD away from the segment's body.
 * `leftPt` is on the `+left(outDir) = (outZ, -outX)` side; `rightPt` is opposite.
 */
export interface OpenTrackEnd {
  ownerId: string;
  center: Vec3Tuple;
  outDir: [number, number];
  width: number;
  leftPt: Vec3Tuple;
  rightPt: Vec3Tuple;
  hasLeftWall: boolean;
  hasRightWall: boolean;
  surface: SurfaceMaterialId;
  bumperMaterial: SurfaceMaterialId;
  bumperWidth: number;
  bumperHeight: number;
  thickness: number;
  isFlat: boolean;
}

export interface CurbCutout {
  ownerId: string;
  a: Vec3Tuple;
  b: Vec3Tuple;
  y: number;
}

export interface PlaneClipZone {
  ownerId: string;
  px: number;
  pz: number;
  nx: number;
  nz: number;
  center: Vec3Tuple;
  radius: number;
}

/**
 * Smoothly blends `ownerId`'s floor, curb base, and skirt top heights to `targetY`
 * right along the mating boundary plane `(x - px)*nx + (z - pz)*nz = 0`, ramping
 * back to `ownerId`'s natural sloped/raised height over `blendDist` meters.
 */
export interface HeightBlendZone {
  ownerId: string;
  px: number;
  pz: number;
  nx: number;
  nz: number;
  targetY: number;
  blendDist: number;
  center: Vec3Tuple;
  radius: number;
}

export interface JunctionSolveResult {
  addedSurfaceTriangles: PhysicsTriangle[];
  addedSkirtTriangles: PhysicsTriangle[];
  addedCurbs: CurbSegment[];
  cutouts: CurbCutout[];
  groundClips: PlaneClipZone[];
  heightBlends: HeightBlendZone[];
  angledJoinCount: number;
  wallBranchCount: number;
}

function pushUpwardTri(
  list: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  material: SurfaceMaterialId
): void {
  const n = computeNormal(a, b, c);
  if (Math.abs(n[1]) < 1e-5) return;
  if (n[1] >= 0) {
    pushTri(list, a, b, c, material, true);
  } else {
    pushTri(list, a, c, b, material, true);
  }
}

function pushOrientedTri(
  list: PhysicsTriangle[],
  a: Vec3Tuple,
  b: Vec3Tuple,
  c: Vec3Tuple,
  refNormal: Vec3Tuple,
  material: SurfaceMaterialId,
  smoothSeam: boolean
): void {
  const n = computeNormal(a, b, c);
  const dot = n[0] * refNormal[0] + n[1] * refNormal[1] + n[2] * refNormal[2];
  if (Math.hypot(n[0], n[1], n[2]) < 1e-6) return;
  if (dot >= 0) {
    pushTri(list, a, b, c, material, smoothSeam);
  } else {
    pushTri(list, a, c, b, material, smoothSeam);
  }
}

/**
 * Solves `pA + tA * dA = pB + tB * dB` in XZ. Returns `null` if rays are nearly parallel.
 */
function intersectLinesXZ(
  pA: Vec3Tuple,
  dA: [number, number],
  pB: Vec3Tuple,
  dB: [number, number],
  forcedY?: number
): { point: Vec3Tuple; tA: number; tB: number } | null {
  const det = dA[0] * dB[1] - dA[1] * dB[0];
  if (Math.abs(det) < 1e-4) return null;
  const rx = pB[0] - pA[0];
  const rz = pB[2] - pA[2];
  const tA = (rx * dB[1] - rz * dB[0]) / det;
  const tB = (rx * dA[1] - rz * dA[0]) / det;
  const y = forcedY ?? (pA[1] + pB[1]) * 0.5;
  return {
    point: [pA[0] + tA * dA[0], y, pA[2] + tA * dA[1]],
    tA,
    tB,
  };
}

function projectPointToSegXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple
): { t: number; distSq: number; proj: Vec3Tuple } {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-9) {
    const ex = px - a[0];
    const ez = pz - a[2];
    return { t: 0, distSq: ex * ex + ez * ez, proj: [...a] };
  }
  const t = Math.max(
    0,
    Math.min(1, ((px - a[0]) * dx + (pz - a[2]) * dz) / lenSq)
  );
  const qx = a[0] + t * dx;
  const qy = a[1] + t * (b[1] - a[1]);
  const qz = a[2] + t * dz;
  const ex = px - qx;
  const ez = pz - qz;
  return { t, distSq: ex * ex + ez * ez, proj: [qx, qy, qz] };
}

/**
 * Resolves BOTH:
 *  1. Angled end-to-end joins (including raised/sloped angled splines joining flat segments):
 *     height-matches floor & bumper smoothly to the flat segment along the mating plane,
 *     extends outside ground & wall to the exact outer miter corner, and trims both
 *     protruding inner walls & skirts cleanly back to the inner miter corner.
 *  2. Side-wall T-junctions & angled wall branches (including raised/sloped angled splines):
 *     height-matches floor & bumper smoothly onto the wall elevation, cuts the exact
 *     doorway out of BOTH the parent wall curb AND its stone skirt below, extends obtuse
 *     ground/wall cleanly onto the wall line, and slices off any acute floor/wall/skirt
 *     protruding past the wall into the straight segment.
 */
export function resolveHoleJunctions(
  openEnds: readonly OpenTrackEnd[],
  curbs: readonly CurbSegment[]
): JunctionSolveResult {
  const addedSurfaceTriangles: PhysicsTriangle[] = [];
  const addedSkirtTriangles: PhysicsTriangle[] = [];
  const addedCurbs: CurbSegment[] = [];
  const cutouts: CurbCutout[] = [];
  const groundClips: PlaneClipZone[] = [];
  const heightBlends: HeightBlendZone[] = [];
  let angledJoinCount = 0;
  let wallBranchCount = 0;

  const matchedEndIndices = new Set<number>();

  // --- Stage 1: Angled End-to-End Socket Miter Joins ---
  for (let i = 0; i < openEnds.length; i++) {
    if (matchedEndIndices.has(i)) continue;
    const rawA = openEnds[i];

    for (let j = i + 1; j < openEnds.length; j++) {
      if (matchedEndIndices.has(j)) continue;
      const rawB = openEnds[j];
      if (rawA.ownerId === rawB.ownerId) continue;

      const distXZ = Math.hypot(
        rawA.center[0] - rawB.center[0],
        rawA.center[2] - rawB.center[2]
      );
      const distY = Math.abs(rawA.center[1] - rawB.center[1]);
      if (distXZ > 0.22 || distY > 0.38) continue;

      matchedEndIndices.add(i);
      matchedEndIndices.add(j);

      // Prefer the flat segment as reference A so raised/sloped spline B blends smoothly onto A!
      const endA = rawB.isFlat && !rawA.isFlat ? rawB : rawA;
      const endB = endA === rawA ? rawB : rawA;
      const flatY = endA.center[1];

      const uA = endA.outDir;
      const uB = endB.outDir;
      const vB: [number, number] = [-uB[0], -uB[1]];
      const cosAng = uA[0] * vB[0] + uA[1] * vB[1];
      const sinAng = uA[0] * vB[1] - uA[1] * vB[0];

      // Even for near-straight joins, blend elevation if B is raised/sloped relative to flat A
      if (!endB.isFlat || distY > 0.005) {
        heightBlends.push({
          ownerId: endB.ownerId,
          px: endA.center[0],
          pz: endA.center[2],
          nx: uA[0],
          nz: uA[1],
          targetY: flatY,
          blendDist: Math.max(1.6, endB.width * 0.9),
          center: [endA.center[0], flatY, endA.center[2]],
          radius: Math.max(3.2, endB.width * 2.4),
        });
      }

      if (Math.abs(sinAng) <= 0.04 || cosAng <= -0.25) break;

      const leftOutA: [number, number] = [uA[1], -uA[0]];
      const rightOutA: [number, number] = [-uA[1], uA[0]];
      const leftOutB: [number, number] = [uB[1], -uB[0]];
      const rightOutB: [number, number] = [-uB[1], uB[0]];

      const flatCenterA: Vec3Tuple = [endA.center[0], flatY, endA.center[2]];
      const flatLeftA: Vec3Tuple = [endA.leftPt[0], flatY, endA.leftPt[2]];
      const flatRightA: Vec3Tuple = [endA.rightPt[0], flatY, endA.rightPt[2]];
      const flatLeftB: Vec3Tuple = [endB.leftPt[0], flatY, endB.leftPt[2]];
      const flatRightB: Vec3Tuple = [endB.rightPt[0], flatY, endB.rightPt[2]];

      const inter1 = intersectLinesXZ(flatLeftA, uA, flatRightB, uB, flatY);
      const inter2 = intersectLinesXZ(flatRightA, uA, flatLeftB, uB, flatY);
      const maxReach = Math.max(endA.width, endB.width) * 1.9;

      const handleSide = (
        inter: { point: Vec3Tuple; tA: number; tB: number } | null,
        ptA: Vec3Tuple,
        ptB: Vec3Tuple,
        outA: [number, number],
        outB: [number, number],
        hasWallA: boolean,
        hasWallB: boolean
      ) => {
        if (!inter) return;
        if (Math.abs(inter.tA) > maxReach || Math.abs(inter.tB) > maxReach) {
          return;
        }
        const M = inter.point;

        if (inter.tA > 0.01 && inter.tB > 0.01) {
          // OUTSIDE of the bend: extend ground wedge + outer wall + outer skirt at flatY!
          pushUpwardTri(addedSurfaceTriangles, ptA, M, flatCenterA, endA.surface);
          pushUpwardTri(addedSurfaceTriangles, M, ptB, flatCenterA, endB.surface);
          if (endA.thickness > 0.001) {
            addEdgeSkirt(
              addedSkirtTriangles,
              M,
              ptA,
              outA[0],
              outA[1],
              endA.thickness
            );
          }
          if (endB.thickness > 0.001) {
            addEdgeSkirt(
              addedSkirtTriangles,
              ptB,
              M,
              outB[0],
              outB[1],
              endB.thickness
            );
          }
          if (hasWallA) {
            pushCurbSegment(
              addedCurbs,
              ptA,
              M,
              outA[0],
              outA[1],
              endA.bumperWidth,
              endA.bumperHeight,
              endA.bumperMaterial
            );
            addedCurbs[addedCurbs.length - 1].ownerId = endA.ownerId;
          }
          if (hasWallB) {
            pushCurbSegment(
              addedCurbs,
              M,
              ptB,
              outB[0],
              outB[1],
              endB.bumperWidth,
              endB.bumperHeight,
              endB.bumperMaterial
            );
            addedCurbs[addedCurbs.length - 1].ownerId = endB.ownerId;
          }
        } else if (inter.tA < -0.01 && inter.tB < -0.01) {
          // INSIDE of the bend: trim BOTH protruding inner walls & skirts cleanly back to M!
          cutouts.push({
            ownerId: endA.ownerId,
            a: M,
            b: ptA,
            y: flatY,
          });
          cutouts.push({
            ownerId: endB.ownerId,
            a: M,
            b: ptB,
            y: flatY,
          });
          // Slice off B's acute inner floor AND stone skirt behind A's end plane
          groundClips.push({
            ownerId: endB.ownerId,
            px: flatCenterA[0],
            pz: flatCenterA[2],
            nx: uA[0],
            nz: uA[1],
            center: flatCenterA,
            radius: Math.max(endA.width, endB.width) * 1.65,
          });
          // Bridge the non-overlapping outside-of-A corner wedge (ptA -> M -> crossOnA) at flatY
          const crossOnA = intersectLinesXZ(
            ptB,
            vB,
            flatCenterA,
            leftOutA,
            flatY
          );
          if (crossOnA && Math.abs(crossOnA.tA) <= maxReach) {
            pushUpwardTri(
              addedSurfaceTriangles,
              ptA,
              M,
              crossOnA.point,
              endB.surface
            );
            if (endB.thickness > 0.001) {
              addEdgeSkirt(
                addedSkirtTriangles,
                M,
                crossOnA.point,
                outB[0],
                outB[1],
                endB.thickness
              );
            }
            if (hasWallB) {
              pushCurbSegment(
                addedCurbs,
                M,
                crossOnA.point,
                outB[0],
                outB[1],
                endB.bumperWidth,
                endB.bumperHeight,
                endB.bumperMaterial
              );
              addedCurbs[addedCurbs.length - 1].ownerId = endB.ownerId;
            }
          }
        }
      };

      handleSide(
        inter1,
        flatLeftA,
        flatRightB,
        leftOutA,
        rightOutB,
        endA.hasLeftWall,
        endB.hasRightWall
      );
      handleSide(
        inter2,
        flatRightA,
        flatLeftB,
        rightOutA,
        leftOutB,
        endA.hasRightWall,
        endB.hasLeftWall
      );
      angledJoinCount++;
      break;
    }
  }

  // --- Stage 2: Side-Wall T-Junctions & Angled Wall-Edge Connections ---
  for (let i = 0; i < openEnds.length; i++) {
    if (matchedEndIndices.has(i)) continue;
    const endB = openEnds[i];
    const vB: [number, number] = [-endB.outDir[0], -endB.outDir[1]];

    // Find closest curb segment belonging to a DIFFERENT owner where endB branches outward
    let bestWall: CurbSegment | null = null;
    let bestWallY = endB.center[1];
    let bestDistSq = 0.28 * 0.28;

    for (const seg of curbs) {
      if (!seg.ownerId || seg.ownerId === endB.ownerId) continue;
      const proj = projectPointToSegXZ(
        endB.center[0],
        endB.center[2],
        seg.p0,
        seg.p1
      );
      if (Math.abs(proj.proj[1] - endB.center[1]) > 0.38) continue;

      const outDot = vB[0] * seg.out[0] + vB[1] * seg.out[1];
      if (outDot <= 0.22) continue;

      if (proj.distSq < bestDistSq) {
        bestDistSq = proj.distSq;
        bestWall = seg;
        bestWallY = proj.proj[1];
      }
    }

    if (!bestWall || !bestWall.ownerId) continue;

    const wDx = bestWall.p1[0] - bestWall.p0[0];
    const wDz = bestWall.p1[2] - bestWall.p0[2];
    const wLen = Math.hypot(wDx, wDz);
    if (wLen < 1e-5) continue;
    const wDir: [number, number] = [wDx / wLen, wDz / wLen];
    const nW = bestWall.out;

    const leftOutB: [number, number] = [endB.outDir[1], -endB.outDir[0]];
    const rightOutB: [number, number] = [-endB.outDir[1], endB.outDir[0]];

    const flatLeftB: Vec3Tuple = [endB.leftPt[0], bestWallY, endB.leftPt[2]];
    const flatRightB: Vec3Tuple = [endB.rightPt[0], bestWallY, endB.rightPt[2]];

    const hitLeft = intersectLinesXZ(flatLeftB, vB, bestWall.p0, wDir, bestWallY);
    const hitRight = intersectLinesXZ(
      flatRightB,
      vB,
      bestWall.p0,
      wDir,
      bestWallY
    );
    if (!hitLeft || !hitRight) continue;

    const maxExtend = endB.width * 1.85;
    if (
      Math.abs(hitLeft.tA) > maxExtend ||
      Math.abs(hitRight.tA) > maxExtend
    ) {
      continue;
    }

    const wallCenter: Vec3Tuple = [
      (hitLeft.point[0] + hitRight.point[0]) * 0.5,
      bestWallY,
      (hitLeft.point[2] + hitRight.point[2]) * 0.5,
    ];

    // 1. Height-match B's floor, wooden rails, AND skirt top smoothly to `bestWallY` right at the wall plane!
    const branchBlend: HeightBlendZone = {
      ownerId: endB.ownerId,
      px: bestWall.p0[0],
      pz: bestWall.p0[2],
      nx: nW[0],
      nz: nW[1],
      targetY: bestWallY,
      blendDist: Math.max(1.6, endB.width * 0.9),
      center: wallCenter,
      radius: Math.max(3.4, endB.width * 2.5),
    };
    heightBlends.push(branchBlend);

    // Compute exact post-blend elevation at B's two start corners so bridge floor & curb
    // meet the spline's blended start cross-section with 0.000 mm vertical seam!
    const blendedLeftB: Vec3Tuple = [
      endB.leftPt[0],
      evalBlendedY(endB.leftPt[0], endB.leftPt[1], endB.leftPt[2], branchBlend),
      endB.leftPt[2],
    ];
    const blendedRightB: Vec3Tuple = [
      endB.rightPt[0],
      evalBlendedY(
        endB.rightPt[0],
        endB.rightPt[1],
        endB.rightPt[2],
        branchBlend
      ),
      endB.rightPt[2],
    ];

    // 2. Cut the exact doorway `[hitLeft.point, hitRight.point]` out of BOTH parent's curb AND parent's skirt!
    cutouts.push({
      ownerId: bestWall.ownerId,
      a: hitLeft.point,
      b: hitRight.point,
      y: bestWallY,
    });

    // 3. Exact bridge ground & wall extension on the obtuse side(s); trim acute side(s) cleanly at wall line!
    // Find exact point where B's start edge [blendedLeftB, blendedRightB] crosses wall line
    const dLeftWall =
      (blendedLeftB[0] - bestWall.p0[0]) * nW[0] +
      (blendedLeftB[2] - bestWall.p0[2]) * nW[1];
    const dRightWall =
      (blendedRightB[0] - bestWall.p0[0]) * nW[0] +
      (blendedRightB[2] - bestWall.p0[2]) * nW[1];

    if (dLeftWall >= -1e-4 && dRightWall >= -1e-4) {
      // Entire start edge sits outside/on the wall -> fill clean quad to wall line
      if (dLeftWall > 0.005 || dRightWall > 0.005) {
        pushUpwardTri(
          addedSurfaceTriangles,
          blendedLeftB,
          hitLeft.point,
          hitRight.point,
          endB.surface
        );
        pushUpwardTri(
          addedSurfaceTriangles,
          blendedLeftB,
          hitRight.point,
          blendedRightB,
          endB.surface
        );
      }
    } else if (dLeftWall * dRightWall < 0) {
      // Angled branch straddling the wall -> exact cross point P_cross on wall line!
      const tCross = dLeftWall / (dLeftWall - dRightWall);
      const pCross: Vec3Tuple = [
        blendedLeftB[0] + (blendedRightB[0] - blendedLeftB[0]) * tCross,
        bestWallY,
        blendedLeftB[2] + (blendedRightB[2] - blendedLeftB[2]) * tCross,
      ];
      if (dLeftWall > 0.005) {
        pushUpwardTri(
          addedSurfaceTriangles,
          blendedLeftB,
          hitLeft.point,
          pCross,
          endB.surface
        );
      }
      if (dRightWall > 0.005) {
        pushUpwardTri(
          addedSurfaceTriangles,
          blendedRightB,
          hitRight.point,
          pCross,
          endB.surface
        );
      }
    }

    const handleBranchWall = (
      hit: { point: Vec3Tuple; tA: number },
      cornerPt: Vec3Tuple,
      sideOut: [number, number],
      hasWall: boolean
    ) => {
      if (hit.tA < -0.008) {
        if (endB.thickness > 0.001) {
          addEdgeSkirt(
            addedSkirtTriangles,
            cornerPt,
            hit.point,
            sideOut[0],
            sideOut[1],
            endB.thickness
          );
        }
        if (hasWall) {
          pushCurbSegment(
            addedCurbs,
            hit.point,
            cornerPt,
            sideOut[0],
            sideOut[1],
            endB.bumperWidth,
            endB.bumperHeight,
            endB.bumperMaterial
          );
          addedCurbs[addedCurbs.length - 1].ownerId = endB.ownerId;
        }
      } else if (hit.tA > 0.008) {
        // Trim protruding wall & stone skirt back cleanly to `hit.point` on the wall line!
        cutouts.push({
          ownerId: endB.ownerId,
          a: cornerPt,
          b: hit.point,
          y: bestWallY,
        });
      }
    };

    handleBranchWall(hitLeft, blendedLeftB, leftOutB, endB.hasLeftWall);
    handleBranchWall(hitRight, blendedRightB, rightOutB, endB.hasRightWall);

    // 4. Slice off ANY acute floor AND stone skirt of endB extending past wall plane into parent segment!
    groundClips.push({
      ownerId: endB.ownerId,
      px: bestWall.p0[0],
      pz: bestWall.p0[2],
      nx: nW[0],
      nz: nW[1],
      center: wallCenter,
      radius: Math.max(2.6, endB.width * 1.85),
    });

    wallBranchCount++;
  }

  return {
    addedSurfaceTriangles,
    addedSkirtTriangles,
    addedCurbs,
    cutouts,
    groundClips,
    heightBlends,
    angledJoinCount,
    wallBranchCount,
  };
}

function evalBlendedY(
  x: number,
  y: number,
  z: number,
  blend: HeightBlendZone
): number {
  const dx = x - blend.center[0];
  const dz = z - blend.center[2];
  if (dx * dx + dz * dz > blend.radius * blend.radius) return y;
  const dPlane = (x - blend.px) * blend.nx + (z - blend.pz) * blend.nz;
  if (dPlane >= blend.blendDist) return y;
  if (dPlane <= 0) return blend.targetY;
  const u = dPlane / blend.blendDist;
  const s = u * u * (3 - 2 * u);
  return blend.targetY + (y - blend.targetY) * s;
}

/**
 * Smoothly adjusts an owner's floor surface triangles, curb base segments, and skirt
 * top vertices to match the flat segment's elevation right along the mating plane!
 */
export function applyHeightBlendsToOwner(
  surfaceTris: PhysicsTriangle[],
  skirtTris: PhysicsTriangle[],
  curbs: CurbSegment[],
  blends: readonly HeightBlendZone[]
): void {
  if (blends.length === 0) return;

  for (const blend of blends) {
    // 1. Floor surface triangles
    for (const tri of surfaceTris) {
      const ay = evalBlendedY(tri.a[0], tri.a[1], tri.a[2], blend);
      const by = evalBlendedY(tri.b[0], tri.b[1], tri.b[2], blend);
      const cy = evalBlendedY(tri.c[0], tri.c[1], tri.c[2], blend);
      if (ay !== tri.a[1] || by !== tri.b[1] || cy !== tri.c[1]) {
        tri.a = [tri.a[0], ay, tri.a[2]];
        tri.b = [tri.b[0], by, tri.b[2]];
        tri.c = [tri.c[0], cy, tri.c[2]];
        tri.normal = computeNormal(tri.a, tri.b, tri.c);
      }
    }

    // 2. Wooden curb base segments (so bumper rails stay 100% seated on the adjusted floor!)
    for (const seg of curbs) {
      if (seg.ownerId !== blend.ownerId) continue;
      seg.p0 = [
        seg.p0[0],
        evalBlendedY(seg.p0[0], seg.p0[1], seg.p0[2], blend),
        seg.p0[2],
      ];
      seg.p1 = [
        seg.p1[0],
        evalBlendedY(seg.p1[0], seg.p1[1], seg.p1[2], blend),
        seg.p1[2],
      ];
    }

    // 3. Stone skirt top vertices (vertices above targetY - 0.14 follow the floor seamlessly)
    const skirtTopCutoff = blend.targetY - 0.14;
    for (const tri of skirtTris) {
      const ay =
        tri.a[1] > skirtTopCutoff
          ? evalBlendedY(tri.a[0], tri.a[1], tri.a[2], blend)
          : tri.a[1];
      const by =
        tri.b[1] > skirtTopCutoff
          ? evalBlendedY(tri.b[0], tri.b[1], tri.b[2], blend)
          : tri.b[1];
      const cy =
        tri.c[1] > skirtTopCutoff
          ? evalBlendedY(tri.c[0], tri.c[1], tri.c[2], blend)
          : tri.c[1];
      if (ay !== tri.a[1] || by !== tri.b[1] || cy !== tri.c[1]) {
        tri.a = [tri.a[0], ay, tri.a[2]];
        tri.b = [tri.b[0], by, tri.b[2]];
        tri.c = [tri.c[0], cy, tri.c[2]];
        tri.normal = computeNormal(tri.a, tri.b, tri.c);
      }
    }
  }
}

/**
 * Splits/trims `CurbSegment`s cleanly against all `CurbCutout` doorway & inner-miter intervals.
 */
export function applyCurbCutouts(
  segments: readonly CurbSegment[],
  cutouts: readonly CurbCutout[]
): CurbSegment[] {
  if (cutouts.length === 0) return [...segments];

  let current: CurbSegment[] = [...segments];

  for (const cut of cutouts) {
    const cdx = cut.b[0] - cut.a[0];
    const cdz = cut.b[2] - cut.a[2];
    const cLen = Math.hypot(cdx, cdz);
    if (cLen < 1e-4) continue;
    const ux = cdx / cLen;
    const uz = cdz / cLen;
    const nx = -uz;
    const nz = ux;

    const nextList: CurbSegment[] = [];
    for (const seg of current) {
      if (seg.ownerId !== cut.ownerId) {
        nextList.push(seg);
        continue;
      }

      const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
      if (Math.abs(segY - cut.y) > 0.35) {
        nextList.push(seg);
        continue;
      }

      const d0 = Math.abs(
        (seg.p0[0] - cut.a[0]) * nx + (seg.p0[2] - cut.a[2]) * nz
      );
      const d1 = Math.abs(
        (seg.p1[0] - cut.a[0]) * nx + (seg.p1[2] - cut.a[2]) * nz
      );
      if (d0 > 0.09 || d1 > 0.09) {
        nextList.push(seg);
        continue;
      }

      const s0 = (seg.p0[0] - cut.a[0]) * ux + (seg.p0[2] - cut.a[2]) * uz;
      const s1 = (seg.p1[0] - cut.a[0]) * ux + (seg.p1[2] - cut.a[2]) * uz;
      const segMin = Math.min(s0, s1);
      const segMax = Math.max(s0, s1);
      const pad = 0.012;

      if (segMax <= -pad || segMin >= cLen + pad) {
        nextList.push(seg);
        continue;
      }
      if (segMin >= -pad && segMax <= cLen + pad) {
        continue;
      }

      const span = s1 - s0;
      if (Math.abs(span) < 1e-5) continue;

      const lerpPt = (t: number): Vec3Tuple => [
        seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
        seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
        seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
      ];

      const tA = (0 - s0) / span;
      const tB = (cLen - s0) / span;
      const tLo = Math.max(0, Math.min(tA, tB));
      const tHi = Math.min(1, Math.max(tA, tB));

      if (tLo > 0.005) {
        nextList.push({
          ...seg,
          p0: [...seg.p0],
          p1: lerpPt(tLo),
        });
      }
      if (tHi < 0.995) {
        nextList.push({
          ...seg,
          p0: lerpPt(tHi),
          p1: [...seg.p1],
        });
      }
    }

    current = nextList;
  }

  return current;
}

function projectPointOnSegXZ(
  px: number,
  pz: number,
  a: Vec3Tuple,
  b: Vec3Tuple
): { t: number; dist: number; point: Vec3Tuple } {
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const lenSq = dx * dx + dz * dz;
  const t =
    lenSq > 1e-8
      ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[2]) * dz) / lenSq))
      : 0;
  const cx = a[0] + dx * t;
  const cy = a[1] + (b[1] - a[1]) * t;
  const cz = a[2] + dz * t;
  return {
    t,
    dist: Math.hypot(px - cx, pz - cz),
    point: [cx, cy, cz],
  };
}

function lerpCurbPt(seg: CurbSegment, t: number): Vec3Tuple {
  return [
    seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
    seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
    seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
  ];
}

/**
 * Removes perimeter bumper wall spans specified by two-point `WallOpening`s.
 * Supports straight walls (mid-wall doorways), curved pieces, splines, and
 * freeform polygons by tracing the shortest curb path between `pointA` and `pointB`!
 */
export function applyWallOpenings(
  segments: readonly CurbSegment[],
  openings: readonly WallOpening[]
): CurbSegment[] {
  if (openings.length === 0) return [...segments];
  let current: CurbSegment[] = [...segments];

  for (const opening of openings) {
    const a = opening.pointA;
    const b = opening.pointB;
    if (Math.hypot(b[0] - a[0], b[2] - a[2]) < 0.04) continue;

    // Group segments by ownerId so we can trace connected curb chains on the piece
    const ownerGroups = new Map<string, number[]>();
    for (let i = 0; i < current.length; i++) {
      const oid = current[i].ownerId ?? '__none__';
      let list = ownerGroups.get(oid);
      if (!list) {
        list = [];
        ownerGroups.set(oid, list);
      }
      list.push(i);
    }

    const findBestOwnerMatch = (
      oid: string
    ): {
      idxA: number;
      tA: number;
      distA: number;
      idxB: number;
      tB: number;
      distB: number;
    } | null => {
      const indices = ownerGroups.get(oid);
      if (!indices || indices.length === 0) return null;
      let idxA = -1;
      let tA = 0;
      let distA = Infinity;
      let idxB = -1;
      let tB = 0;
      let distB = Infinity;
      for (const idx of indices) {
        const seg = current[idx];
        const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
        if (Math.abs(segY - a[1]) <= 0.75) {
          const pA = projectPointOnSegXZ(a[0], a[2], seg.p0, seg.p1);
          if (pA.dist < distA) {
            distA = pA.dist;
            idxA = idx;
            tA = pA.t;
          }
        }
        if (Math.abs(segY - b[1]) <= 0.75) {
          const pB = projectPointOnSegXZ(b[0], b[2], seg.p0, seg.p1);
          if (pB.dist < distB) {
            distB = pB.dist;
            idxB = idx;
            tB = pB.t;
          }
        }
      }
      if (idxA < 0 || idxB < 0 || distA > 0.45 || distB > 0.45) return null;
      return { idxA, tA, distA, idxB, tB, distB };
    };

    let targetOwner = opening.ownerId;
    let match = targetOwner ? findBestOwnerMatch(targetOwner) : null;
    if (!match) {
      let bestScore = Infinity;
      for (const oid of ownerGroups.keys()) {
        const m = findBestOwnerMatch(oid);
        if (m && m.distA + m.distB < bestScore) {
          bestScore = m.distA + m.distB;
          match = m;
          targetOwner = oid;
        }
      }
    }

    let appliedChainCut = false;

    if (match && targetOwner) {
      if (match.idxA === match.idxB) {
        // Both points lie on the exact same curb segment: cleanly carve out [tLo, tHi]!
        const seg = current[match.idxA];
        const tLo = Math.min(match.tA, match.tB);
        const tHi = Math.max(match.tA, match.tB);
        const replacement: CurbSegment[] = [];
        if (tLo > 0.005) {
          replacement.push({
            ...seg,
            p0: [...seg.p0],
            p1: lerpCurbPt(seg, tLo),
          });
        }
        if (tHi < 0.995) {
          replacement.push({
            ...seg,
            p0: lerpCurbPt(seg, tHi),
            p1: [...seg.p1],
          });
        }
        current.splice(match.idxA, 1, ...replacement);
        appliedChainCut = true;
      } else {
        // Trace the shortest connected curb path along this owner between segA and segB
        const indices = ownerGroups.get(targetOwner) ?? [];
        const nodes: Array<{ x: number; z: number }> = [];
        const findOrAddNode = (pt: Vec3Tuple): number => {
          for (let i = 0; i < nodes.length; i++) {
            if (Math.hypot(nodes[i].x - pt[0], nodes[i].z - pt[2]) < 0.08) {
              return i;
            }
          }
          nodes.push({ x: pt[0], z: pt[2] });
          return nodes.length - 1;
        };

        interface GraphEdge {
          segIdx: number;
          toNode: number;
          len: number;
        }
        const adj: GraphEdge[][] = [];
        const segNodes = new Map<number, [number, number, number]>();
        for (const idx of indices) {
          const seg = current[idx];
          const n0 = findOrAddNode(seg.p0);
          const n1 = findOrAddNode(seg.p1);
          while (adj.length < nodes.length) adj.push([]);
          const len = Math.hypot(
            seg.p1[0] - seg.p0[0],
            seg.p1[2] - seg.p0[2]
          );
          segNodes.set(idx, [n0, n1, len]);
          if (idx !== match.idxA && idx !== match.idxB) {
            adj[n0].push({ segIdx: idx, toNode: n1, len });
            adj[n1].push({ segIdx: idx, toNode: n0, len });
          }
        }

        const shortestBetweenNodes = (
          startNode: number,
          endNode: number
        ): { dist: number; segs: number[] } | null => {
          if (startNode === endNode) return { dist: 0, segs: [] };
          const dist = new Array<number>(nodes.length).fill(Infinity);
          const prevNode = new Array<number>(nodes.length).fill(-1);
          const prevSeg = new Array<number>(nodes.length).fill(-1);
          const visited = new Array<boolean>(nodes.length).fill(false);
          dist[startNode] = 0;

          for (let step = 0; step < nodes.length; step++) {
            let u = -1;
            let best = Infinity;
            for (let i = 0; i < nodes.length; i++) {
              if (!visited[i] && dist[i] < best) {
                best = dist[i];
                u = i;
              }
            }
            if (u < 0 || u === endNode) break;
            visited[u] = true;
            for (const e of adj[u] ?? []) {
              const nd = dist[u] + e.len;
              if (nd < dist[e.toNode]) {
                dist[e.toNode] = nd;
                prevNode[e.toNode] = u;
                prevSeg[e.toNode] = e.segIdx;
              }
            }
          }
          if (!Number.isFinite(dist[endNode])) return null;
          const pathSegs: number[] = [];
          let cur = endNode;
          while (cur !== startNode && prevNode[cur] >= 0) {
            pathSegs.push(prevSeg[cur]);
            cur = prevNode[cur];
          }
          return { dist: dist[endNode], segs: pathSegs };
        };

        const infoA = segNodes.get(match.idxA)!;
        const infoB = segNodes.get(match.idxB)!;
        let bestChoice: {
          totalDist: number;
          endA: 0 | 1;
          endB: 0 | 1;
          midSegs: number[];
        } | null = null;

        for (const endA of [0, 1] as const) {
          for (const endB of [0, 1] as const) {
            const nodeA = endA === 0 ? infoA[0] : infoA[1];
            const nodeB = endB === 0 ? infoB[0] : infoB[1];
            const res = shortestBetweenNodes(nodeA, nodeB);
            if (!res) continue;
            const partA =
              endA === 0 ? match.tA * infoA[2] : (1 - match.tA) * infoA[2];
            const partB =
              endB === 0 ? match.tB * infoB[2] : (1 - match.tB) * infoB[2];
            const totalDist = partA + res.dist + partB;
            if (!bestChoice || totalDist < bestChoice.totalDist) {
              bestChoice = { totalDist, endA, endB, midSegs: res.segs };
            }
          }
        }

        if (bestChoice) {
          const removeSet = new Set<number>(bestChoice.midSegs);
          const nextList: CurbSegment[] = [];
          for (let i = 0; i < current.length; i++) {
            if (removeSet.has(i)) continue;
            const seg = current[i];
            if (i === match.idxA) {
              if (bestChoice.endA === 1 && match.tA > 0.005) {
                nextList.push({
                  ...seg,
                  p0: [...seg.p0],
                  p1: lerpCurbPt(seg, match.tA),
                });
              } else if (bestChoice.endA === 0 && match.tA < 0.995) {
                nextList.push({
                  ...seg,
                  p0: lerpCurbPt(seg, match.tA),
                  p1: [...seg.p1],
                });
              }
            } else if (i === match.idxB) {
              if (bestChoice.endB === 1 && match.tB > 0.005) {
                nextList.push({
                  ...seg,
                  p0: [...seg.p0],
                  p1: lerpCurbPt(seg, match.tB),
                });
              } else if (bestChoice.endB === 0 && match.tB < 0.995) {
                nextList.push({
                  ...seg,
                  p0: lerpCurbPt(seg, match.tB),
                  p1: [...seg.p1],
                });
              }
            } else {
              nextList.push(seg);
            }
          }
          current = nextList;
          appliedChainCut = true;
        }
      }
    }

    if (!appliedChainCut) {
      // Fallback: straight line-band cutout along pointA -> pointB
      const cdx = b[0] - a[0];
      const cdz = b[2] - a[2];
      const cLen = Math.hypot(cdx, cdz);
      if (cLen < 1e-4) continue;
      const ux = cdx / cLen;
      const uz = cdz / cLen;
      const nx = -uz;
      const nz = ux;
      const midY = (a[1] + b[1]) * 0.5;

      const nextList: CurbSegment[] = [];
      for (const seg of current) {
        if (opening.ownerId && seg.ownerId !== opening.ownerId) {
          nextList.push(seg);
          continue;
        }
        const segY = (seg.p0[1] + seg.p1[1]) * 0.5;
        if (Math.abs(segY - midY) > 0.65) {
          nextList.push(seg);
          continue;
        }
        const d0 = Math.abs((seg.p0[0] - a[0]) * nx + (seg.p0[2] - a[2]) * nz);
        const d1 = Math.abs((seg.p1[0] - a[0]) * nx + (seg.p1[2] - a[2]) * nz);
        if (d0 > 0.22 || d1 > 0.22) {
          nextList.push(seg);
          continue;
        }
        const s0 = (seg.p0[0] - a[0]) * ux + (seg.p0[2] - a[2]) * uz;
        const s1 = (seg.p1[0] - a[0]) * ux + (seg.p1[2] - a[2]) * uz;
        const segMin = Math.min(s0, s1);
        const segMax = Math.max(s0, s1);
        const pad = 0.02;
        if (segMax <= -pad || segMin >= cLen + pad) {
          nextList.push(seg);
          continue;
        }
        if (segMin >= -pad && segMax <= cLen + pad) {
          continue;
        }
        const span = s1 - s0;
        if (Math.abs(span) < 1e-5) continue;
        const tA = (0 - s0) / span;
        const tB = (cLen - s0) / span;
        const tLo = Math.max(0, Math.min(tA, tB));
        const tHi = Math.min(1, Math.max(tA, tB));
        if (tLo > 0.005) {
          nextList.push({ ...seg, p0: [...seg.p0], p1: lerpCurbPt(seg, tLo) });
        }
        if (tHi < 0.995) {
          nextList.push({ ...seg, p0: lerpCurbPt(seg, tHi), p1: [...seg.p1] });
        }
      }
      current = nextList;
    }
  }

  return current;
}

/**
 * Clips an owner's curb segments cleanly against a half-plane `(x - px)*nx + (z - pz)*nz >= 0`
 * within `radius` of `center` so even curved splines can NEVER poke wooden rails past a
 * straight wall or end boundary into the parent segment!
 */
export function clipCurbsByHalfPlaneNear(
  segments: readonly CurbSegment[],
  clip: PlaneClipZone
): CurbSegment[] {
  const out: CurbSegment[] = [];
  const rSq = clip.radius * clip.radius;

  for (const seg of segments) {
    if (seg.ownerId !== clip.ownerId) {
      out.push(seg);
      continue;
    }
    const mx = (seg.p0[0] + seg.p1[0]) * 0.5;
    const my = (seg.p0[1] + seg.p1[1]) * 0.5;
    const mz = (seg.p0[2] + seg.p1[2]) * 0.5;
    const dx = mx - clip.center[0];
    const dz = mz - clip.center[2];
    if (dx * dx + dz * dz > rSq || Math.abs(my - clip.center[1]) > 0.85) {
      out.push(seg);
      continue;
    }

    const d0 = (seg.p0[0] - clip.px) * clip.nx + (seg.p0[2] - clip.pz) * clip.nz;
    const d1 = (seg.p1[0] - clip.px) * clip.nx + (seg.p1[2] - clip.pz) * clip.nz;

    if (d0 >= -1e-4 && d1 >= -1e-4) {
      out.push(seg);
      continue;
    }
    if (d0 <= 1e-4 && d1 <= 1e-4) {
      continue; // completely behind mating plane -> remove!
    }

    const t = d0 / (d0 - d1);
    const inter: Vec3Tuple = [
      seg.p0[0] + (seg.p1[0] - seg.p0[0]) * t,
      seg.p0[1] + (seg.p1[1] - seg.p0[1]) * t,
      seg.p0[2] + (seg.p1[2] - seg.p0[2]) * t,
    ];
    if (d0 > 0) {
      out.push({ ...seg, p0: [...seg.p0], p1: inter });
    } else {
      out.push({ ...seg, p0: inter, p1: [...seg.p1] });
    }
  }

  return out;
}

function clipTriangleByHalfPlane(
  tri: PhysicsTriangle,
  px: number,
  pz: number,
  nx: number,
  nz: number,
  out: PhysicsTriangle[]
): void {
  const verts: Vec3Tuple[] = [tri.a, tri.b, tri.c];
  const dists = verts.map((v) => (v[0] - px) * nx + (v[2] - pz) * nz);

  if (dists[0] >= -1e-5 && dists[1] >= -1e-5 && dists[2] >= -1e-5) {
    out.push(tri);
    return;
  }
  if (dists[0] <= 1e-5 && dists[1] <= 1e-5 && dists[2] <= 1e-5) {
    return;
  }

  const kept: Vec3Tuple[] = [];
  for (let i = 0; i < 3; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % 3];
    const da = dists[i];
    const db = dists[(i + 1) % 3];
    const aIn = da >= -1e-6;
    const bIn = db >= -1e-6;
    if (aIn) kept.push(a);
    if (aIn !== bIn) {
      const denom = da - db;
      const t = Math.abs(denom) > 1e-12 ? da / denom : 0.5;
      kept.push([
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
      ]);
    }
  }

  for (let k = 1; k + 1 < kept.length; k++) {
    pushOrientedTri(
      out,
      kept[0],
      kept[k],
      kept[k + 1],
      tri.normal,
      tri.material,
      Boolean(tri.smoothSeam)
    );
  }
}

/**
 * Clips an owner's floor OR vertical stone skirt triangles cleanly against a half-plane
 * `(x - px)*nx + (z - pz)*nz >= 0` within `radius` of `center`, preventing z-fighting
 * floor overlaps AND cutting off side skirts that would otherwise protrude into the
 * straight segment!
 */
export function clipTrianglesByHalfPlaneNear(
  triangles: readonly PhysicsTriangle[],
  px: number,
  pz: number,
  nx: number,
  nz: number,
  center: Vec3Tuple,
  radius: number,
  includeVertical = false
): PhysicsTriangle[] {
  const out: PhysicsTriangle[] = [];
  const rSq = radius * radius;

  for (const tri of triangles) {
    if (!includeVertical && tri.normal[1] < 0.2) {
      out.push(tri);
      continue;
    }
    const cx = (tri.a[0] + tri.b[0] + tri.c[0]) / 3;
    const cz = (tri.a[2] + tri.b[2] + tri.c[2]) / 3;
    const cy = (tri.a[1] + tri.b[1] + tri.c[1]) / 3;
    const dx = cx - center[0];
    const dz = cz - center[2];
    if (dx * dx + dz * dz > rSq || Math.abs(cy - center[1]) > 0.85) {
      out.push(tri);
      continue;
    }
    clipTriangleByHalfPlane(tri, px, pz, nx, nz, out);
  }

  return out;
}

/**
 * Cuts out vertical stone skirt triangles lying directly underneath any `CurbCutout`
 * interval `[cut.a, cut.b]` so opened doorways and trimmed inner miter rails have NO
 * leftover stone side-wall poking across the junction!
 */
export function applySkirtCutouts(
  skirtTriangles: readonly PhysicsTriangle[],
  ownerId: string,
  cutouts: readonly CurbCutout[]
): PhysicsTriangle[] {
  const relevant = cutouts.filter((c) => c.ownerId === ownerId);
  if (relevant.length === 0) return [...skirtTriangles];

  let current: PhysicsTriangle[] = [...skirtTriangles];

  for (const cut of relevant) {
    const cdx = cut.b[0] - cut.a[0];
    const cdz = cut.b[2] - cut.a[2];
    const cLen = Math.hypot(cdx, cdz);
    if (cLen < 1e-4) continue;
    const ux = cdx / cLen;
    const uz = cdz / cLen;
    const nx = -uz;
    const nz = ux;

    const nextList: PhysicsTriangle[] = [];
    for (const tri of current) {
      // Check if all 3 vertices lie along the vertical wall plane of `[cut.a, cut.b]`
      const dA = Math.abs(
        (tri.a[0] - cut.a[0]) * nx + (tri.a[2] - cut.a[2]) * nz
      );
      const dB = Math.abs(
        (tri.b[0] - cut.a[0]) * nx + (tri.b[2] - cut.a[2]) * nz
      );
      const dC = Math.abs(
        (tri.c[0] - cut.a[0]) * nx + (tri.c[2] - cut.a[2]) * nz
      );
      const maxY = Math.max(tri.a[1], tri.b[1], tri.c[1]);
      if (dA > 0.1 || dB > 0.1 || dC > 0.1 || Math.abs(maxY - cut.y) > 0.5) {
        nextList.push(tri);
        continue;
      }

      const sA = (tri.a[0] - cut.a[0]) * ux + (tri.a[2] - cut.a[2]) * uz;
      const sB = (tri.b[0] - cut.a[0]) * ux + (tri.b[2] - cut.a[2]) * uz;
      const sC = (tri.c[0] - cut.a[0]) * ux + (tri.c[2] - cut.a[2]) * uz;
      const sMin = Math.min(sA, sB, sC);
      const sMax = Math.max(sA, sB, sC);
      const pad = 0.01;

      if (sMax <= -pad || sMin >= cLen + pad) {
        nextList.push(tri);
        continue;
      }
      if (sMin >= -pad && sMax <= cLen + pad) {
        continue; // completely inside doorway cutout -> remove!
      }

      // Keep portions strictly before s = 0 (s <= 0) AND strictly after s = cLen (s >= cLen)
      if (sMin < -pad) {
        clipTriangleByHalfPlane(tri, cut.a[0], cut.a[2], -ux, -uz, nextList);
      }
      if (sMax > cLen + pad) {
        clipTriangleByHalfPlane(tri, cut.b[0], cut.b[2], ux, uz, nextList);
      }
    }

    current = nextList;
  }

  return current;
}
