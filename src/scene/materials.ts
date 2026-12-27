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
  lava: { color: 0xff5a14 },
};

export interface MaterialLibrary {
  surfaces: Record<SurfaceMaterialId, THREE.MeshLambertMaterial>;
  lavaFlow: THREE.MeshLambertMaterial;
  solids: THREE.MeshLambertMaterial;
  skirt: THREE.MeshLambertMaterial;
  cliffEdge: THREE.MeshLambertMaterial;
  cupInner: THREE.MeshLambertMaterial;
  cupRim: THREE.MeshLambertMaterial;
  teeMat: THREE.MeshLambertMaterial;
  updateLava(elapsedSec: number): void;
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

/**
 * Generates a tileable 128x128 stylized molten magma DataTexture combining dark
 * cooled basalt crust islands with glowing orange-red veins and bright incandescent
 * yellow-gold fissures (mobile-safe LinearFilter without mipmaps).
 */
function createLavaTextureData(): { data: Uint8Array; size: number } {
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const TAU = Math.PI * 2;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Smoothly tileable multi-octave domain-warped magma veins
      const wx =
        u +
        0.09 * Math.sin(TAU * (v * 2 + 0.15)) +
        0.05 * Math.cos(TAU * (u * 3 - v * 2));
      const wy =
        v +
        0.09 * Math.cos(TAU * (u * 2 + 0.4)) +
        0.05 * Math.sin(TAU * (v * 3 + u * 2));

      const f1 = Math.sin(TAU * wx * 2) * Math.cos(TAU * wy * 2);
      const f2 = Math.sin(TAU * (wx * 3 + wy * 2 + 0.25)) * 0.55;
      const f3 = Math.cos(TAU * (wx * 4 - wy * 3 + 0.6)) * 0.35;
      const ridge = 1 - Math.min(1, Math.abs(f1 + f2 * 0.65 + f3 * 0.45));
      const heat = Math.max(0, Math.min(1, Math.pow(ridge, 1.35)));

      let r: number;
      let g: number;
      let b: number;
      if (heat < 0.38) {
        // Cooled dark volcanic crust -> deep magma crimson
        const t = heat / 0.38;
        r = Math.round(98 + (195 - 98) * t);
        g = Math.round(24 + (44 - 24) * t);
        b = Math.round(14 + (12 - 14) * t);
      } else if (heat < 0.78) {
        // Molten bright orange magma
        const t = (heat - 0.38) / 0.4;
        r = Math.round(195 + (255 - 195) * t);
        g = Math.round(44 + (132 - 44) * t);
        b = Math.round(12 + (18 - 12) * t);
      } else {
        // White-hot yellow-gold magma veins
        const t = (heat - 0.78) / 0.22;
        r = 255;
        g = Math.round(132 + (232 - 132) * t);
        b = Math.round(18 + (112 - 18) * t);
      }

      const idx = (y * size + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  return { data, size };
}

function wrapLavaDataTexture(data: Uint8Array, size: number): THREE.DataTexture {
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
  const lavaPixels = createLavaTextureData();
  const lavaMap = wrapLavaDataTexture(lavaPixels.data, lavaPixels.size);
  const lavaFlowMap = wrapLavaDataTexture(lavaPixels.data, lavaPixels.size);

  for (const [key, entry] of Object.entries(SURFACE_PALETTE)) {
    const matId = key as SurfaceMaterialId;
    const isFairway = matId === 'fairway';
    const isBoost = matId === 'boost';
    const isWater = matId === 'water';
    const isLava = matId === 'lava';
    const baseColor =
      matId === 'rough' && groundColorHex
        ? new THREE.Color(groundColorHex)
        : isFairway || isBoost || isLava || isWater
          ? 0xffffff
          : entry.color;
    surfaces[matId] = new THREE.MeshLambertMaterial({
      // Fairway combines world-space mowed grid texture + strong slope vertex shading;
      // boost uses crisp omnidirectional speed-diamond tiles; water traps render glossy translucent;
      // lava uses a self-luminous molten magma crust texture.
      color: baseColor,
      ...(isFairway && turfMap ? { map: turfMap } : {}),
      ...(isBoost && boostMap ? { map: boostMap } : {}),
      ...(isLava && lavaMap
        ? {
            map: lavaMap,
            emissive: new THREE.Color(0xff5a10),
            emissiveMap: lavaMap,
            emissiveIntensity: 0.78,
            side: THREE.DoubleSide,
          }
        : {}),
      ...(isWater ? { transparent: true, opacity: 0.78, side: THREE.DoubleSide } : {}),
      flatShading: !isFairway && !isLava,
      vertexColors: isFairway || isWater,
    });
    if (
      matId === 'wood_bumper' ||
      matId === 'elastic_bumper' ||
      matId === 'stone'
    ) {
      applyCameraOcclusionFade(surfaces[matId]);
    } else if (matId !== 'water' && matId !== 'lava') {
      // Playable ground surfaces (fairway, sand, ice, boost, rough, oob) only fade
      // when an elevated hill/ramp/bridge rises ABOVE the ball and blocks aiming!
      applyCameraOcclusionFade(surfaces[matId], { aboveBallOnly: true });
    }
  }

  const lavaFlow = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    map: lavaFlowMap,
    emissive: new THREE.Color(0xff5a10),
    emissiveMap: lavaFlowMap,
    emissiveIntensity: 0.8,
    side: THREE.DoubleSide,
    flatShading: false,
  });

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
    lavaFlow,
    solids,
    skirt,
    cliffEdge,
    cupInner,
    cupRim,
    teeMat,
    updateLava(elapsedSec: number): void {
      // Gentle slow thermal drift on still lava ponds & craters
      lavaMap.offset.set(
        (elapsedSec * 0.024 + Math.sin(elapsedSec * 0.35) * 0.012) % 1,
        (elapsedSec * 0.017 + Math.cos(elapsedSec * 0.28) * 0.01) % 1
      );
      // Steady viscous downstream scroll along flowing lava rivers & lavafalls
      lavaFlowMap.offset.set(
        Math.sin(elapsedSec * 0.45) * 0.014,
        -((elapsedSec * 0.16) % 1)
      );
    },
    dispose(): void {
      for (const mat of Object.values(surfaces)) {
        mat.dispose();
      }
      lavaFlow.dispose();
      solids.dispose();
      turfMap?.dispose();
      boostMap?.dispose();
      lavaMap?.dispose();
      lavaFlowMap?.dispose();
      skirt.dispose();
      cliffEdge.dispose();
      cupInner.dispose();
      cupRim.dispose();
      teeMat.dispose();
    },
  };
}
