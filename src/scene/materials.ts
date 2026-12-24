import * as THREE from 'three';
import type { SurfaceMaterialId } from '../core/types.ts';
import { applyCameraOcclusionFade } from './camera-occlusion.ts';

export interface SurfacePaletteEntry {
  color: number;
}

export const SURFACE_PALETTE: Record<SurfaceMaterialId, SurfacePaletteEntry> = {
  fairway: { color: 0x46b864 },
  rough: { color: 0x2d8a4e },
  dirt: { color: 0x9b7653 },
  sand: { color: 0xe9cf96 },
  ice: { color: 0xb8efff },
  wood_bumper: { color: 0xb67b4b },
  elastic_bumper: { color: 0xef4444 },
  stone: { color: 0x8e99a4 },
  boost: { color: 0xf59e0b },
  oob: { color: 0x5c6b73 },
  water: { color: 0x2b9cd8 },
};

export interface MaterialLibrary {
  surfaces: Record<SurfaceMaterialId, THREE.MeshLambertMaterial>;
  solids: THREE.MeshLambertMaterial;
  skirt: THREE.MeshLambertMaterial;
  cliffEdge: THREE.MeshLambertMaterial;
  cupInner: THREE.MeshLambertMaterial;
  cupRim: THREE.MeshLambertMaterial;
  teeMat: THREE.MeshLambertMaterial;
  dispose(): void;
}

/**
 * Creates a reusable set of stylized low-poly MeshLambertMaterial instances.
 * Lambert shaders are ~5x lighter than PBR MeshStandardMaterial on mobile and
 * standalone VR GPUs while preserving crisp stylized flat/smooth shading.
 */
/**
 * Generates a lightweight 128x128 procedural mowed-checkerboard + subtle
 * green-reading grid DataTexture (1 tile = 1.0 m x 1.0 m, 0.5 m squares).
 * Uses a pure RGBA DataTexture with LinearFilter and generateMipmaps = false
 * so mobile GPUs never suffer black grazing-angle mipmap artifacts!
 */
function createTurfGridTexture(): THREE.DataTexture {
  const size = 128;
  const half = size >> 1;
  const data = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const onGridLine =
        x <= 1 || y <= 1 || Math.abs(x - half) <= 0 || Math.abs(y - half) <= 0;
      const darkSquare = ((x >= half) !== (y >= half));

      // White-neutral base so vertex colors provide lush green + hill shading
      let r = darkSquare ? 226 : 255;
      let g = darkSquare ? 239 : 255;
      let b = darkSquare ? 230 : 255;

      if (onGridLine) {
        // Subtle light blend (40% toward white) for crisp green-reading lines
        r = Math.round(r * 0.6 + 255 * 0.4);
        g = Math.round(g * 0.6 + 255 * 0.4);
        b = Math.round(b * 0.6 + 255 * 0.4);
      }

      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 1;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a lightweight 128x128 omnidirectional speed-diamond DataTexture for
 * boost surfaces (1 tile = 0.5 m x 0.5 m, mobile-safe LinearFilter without mipmaps).
 */
function createBoostPadTexture(): THREE.DataTexture {
  const size = 128;
  const half = size >> 1;
  const data = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.abs(x - half) / half;
      const dy = Math.abs(y - half) / half;
      const diamond = dx + dy;
      const onRing =
        Math.abs(diamond - 0.52) < 0.09 || Math.abs(diamond - 0.96) < 0.08;
      const onCenter = diamond < 0.18;

      let r = 242;
      let g = 148;
      let b = 14;
      if (onRing || onCenter) {
        r = 255;
        g = 236;
        b = 145;
      }

      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 1;
  tex.needsUpdate = true;
  return tex;
}

export function createMaterialLibrary(
  terrainColorHex = '#7c624c',
  groundColorHex?: string
): MaterialLibrary {
  const surfaces = {} as Record<SurfaceMaterialId, THREE.MeshLambertMaterial>;
  const turfMap = createTurfGridTexture();
  const boostMap = createBoostPadTexture();

  for (const [key, entry] of Object.entries(SURFACE_PALETTE)) {
    const matId = key as SurfaceMaterialId;
    const isFairway = matId === 'fairway';
    const isBoost = matId === 'boost';
    const isWater = matId === 'water';
    const baseColor =
      matId === 'rough' && groundColorHex
        ? new THREE.Color(groundColorHex)
        : isFairway || isBoost
          ? 0xffffff
          : entry.color;
    surfaces[matId] = new THREE.MeshLambertMaterial({
      // Fairway combines world-space mowed grid texture + strong slope vertex shading;
      // boost uses crisp omnidirectional speed-diamond tiles; water traps render glossy translucent.
      color: baseColor,
      ...(isFairway && turfMap ? { map: turfMap } : {}),
      ...(isBoost && boostMap ? { map: boostMap } : {}),
      ...(isWater ? { transparent: true, opacity: 0.78, side: THREE.DoubleSide } : {}),
      flatShading: !isFairway,
      vertexColors: isFairway,
    });
    if (
      matId === 'wood_bumper' ||
      matId === 'elastic_bumper' ||
      matId === 'stone'
    ) {
      applyCameraOcclusionFade(surfaces[matId]);
    } else if (matId !== 'water') {
      // Playable ground surfaces (fairway, sand, ice, boost, rough, oob) only fade
      // when an elevated hill/ramp/bridge rises ABOVE the ball and blocks aiming!
      applyCameraOcclusionFade(surfaces[matId], { aboveBallOnly: true });
    }
  }

  const solids = applyCameraOcclusionFade(
    new THREE.MeshLambertMaterial({
      color: 0xffffff,
      vertexColors: true,
      flatShading: true,
    })
  );

  const skirt = applyCameraOcclusionFade(
    new THREE.MeshLambertMaterial({
      color: new THREE.Color(terrainColorHex),
      flatShading: true,
      side: THREE.DoubleSide,
    })
  );

  // Subtle darker cliff-rim outline material so stacked cliff tiers stand out clearly
  // (no depth bias so it never pulls through putting greens resting on cliffs)
  const cliffEdge = applyCameraOcclusionFade(
    new THREE.MeshLambertMaterial({
      color: new THREE.Color(groundColorHex ?? terrainColorHex).multiplyScalar(
        0.52
      ),
      flatShading: true,
    })
  );

  // Light gray cup floor (distinct from the crisp white rim/liner without looking black)
  const cupInner = new THREE.MeshLambertMaterial({
    color: 0xa8b2b8,
    flatShading: true,
  });

  const cupRim = new THREE.MeshLambertMaterial({
    color: 0xf4f4ef,
    flatShading: true,
  });

  const teeMat = new THREE.MeshLambertMaterial({
    color: 0x226e3d,
    flatShading: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -3,
  });

  return {
    surfaces,
    solids,
    skirt,
    cliffEdge,
    cupInner,
    cupRim,
    teeMat,
    dispose(): void {
      for (const mat of Object.values(surfaces)) {
        mat.dispose();
      }
      solids.dispose();
      turfMap?.dispose();
      boostMap?.dispose();
      skirt.dispose();
      cliffEdge.dispose();
      cupInner.dispose();
      cupRim.dispose();
      teeMat.dispose();
    },
  };
}
