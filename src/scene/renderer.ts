import * as THREE from 'three';
import type { ShadowQuality } from '../core/settings.ts';
import type { EnvironmentConfig } from '../course/schema.ts';

export interface SceneRenderer {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  xrRig: THREE.Group;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  waterMesh: THREE.Mesh;
  skyMesh: THREE.Mesh;
  isContextLost(): boolean;
  isXrSupported(): Promise<boolean>;
  isInXr(): boolean;
  toggleXrSession(): Promise<boolean>;
  applyShadowQuality(quality: ShadowQuality): void;
  applyEnvironment(env: EnvironmentConfig, bounds?: THREE.Box3): void;
  updateWater(elapsedSec: number): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

function buildSkyDome(topColor: string, horizonColor: string): THREE.Mesh {
  // Pure vertex-colored sky dome (low triangle count, zero custom GLSL shaders)
  const geo = new THREE.SphereGeometry(140, 12, 8);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const mat = new THREE.MeshBasicMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexColors: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'sky-dome';
  updateSkyDomeColors(mesh, topColor, horizonColor);
  return mesh;
}

function updateSkyDomeColors(
  skyMesh: THREE.Mesh,
  topColorHex: string,
  horizonColorHex: string
): void {
  const geo = skyMesh.geometry;
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colAttr = geo.attributes.color as THREE.BufferAttribute;
  const topCol = new THREE.Color(topColorHex);
  const horCol = new THREE.Color(horizonColorHex);
  const mixed = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const len = Math.hypot(x, y, z) || 1;
    const h = Math.max(0, y / len);
    const t = Math.min(1, Math.pow(h, 0.65));
    mixed.copy(horCol).lerp(topCol, t);
    colAttr.setXYZ(i, mixed.r, mixed.g, mixed.b);
  }
  colAttr.needsUpdate = true;
}

function buildWaterPlane(color: string, level: number): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(240, 240, 10, 10);
  geo.rotateX(-Math.PI / 2);
  // Slight deterministic facet height variation for stylized low-poly ocean sparkle
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const wave = Math.sin(x * 0.25) * Math.cos(z * 0.22) * 0.14;
    pos.setY(i, wave);
  }
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    color,
    flatShading: true,
    transparent: true,
    opacity: 0.92,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.y = level;
  mesh.receiveShadow = true;
  mesh.name = 'water-plane';
  return mesh;
}

function isLikelyMobileDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  return coarse || uaMobile;
}

function createWebGLRendererSafe(
  canvas: HTMLCanvasElement,
  isMobile: boolean
): THREE.WebGLRenderer {
  let creationError = '';
  const onCreationError = (evt: Event) => {
    const msg = (evt as { statusMessage?: string }).statusMessage;
    if (msg) creationError = msg;
  };
  canvas.addEventListener('webglcontextcreationerror', onCreationError);

  const attempts: THREE.WebGLRendererParameters[] = isMobile
    ? [
        {
          canvas,
          antialias: false,
          alpha: false,
          depth: true,
          stencil: false,
          powerPreference: 'default',
        },
        {
          canvas,
          antialias: false,
          alpha: false,
          depth: true,
          stencil: false,
          powerPreference: 'low-power',
        },
      ]
    : [
        { canvas, antialias: true, powerPreference: 'high-performance' },
        { canvas, antialias: false, powerPreference: 'default' },
        {
          canvas,
          antialias: false,
          alpha: false,
          depth: true,
          stencil: false,
          powerPreference: 'low-power',
        },
      ];

  let lastErr: unknown = null;
  for (const params of attempts) {
    try {
      const r = new THREE.WebGLRenderer(params);
      canvas.removeEventListener('webglcontextcreationerror', onCreationError);
      return r;
    } catch (err) {
      lastErr = err;
    }
  }

  canvas.removeEventListener('webglcontextcreationerror', onCreationError);

  // Probe WebGL1 vs WebGL2 on a fresh throwaway canvas for clear diagnostics
  let probeInfo = '';
  try {
    const probe = document.createElement('canvas');
    const hasGl2 = Boolean(probe.getContext('webgl2'));
    const hasGl1 = Boolean(
      probe.getContext('webgl') || probe.getContext('experimental-webgl')
    );
    probeInfo = ` (webgl2=${hasGl2}, webgl1=${hasGl1}${creationError ? `, status="${creationError}"` : ''})`;
  } catch {
    // ignore probe errors
  }

  const baseMsg =
    lastErr instanceof Error ? lastErr.message : 'Error creating WebGL context';
  throw new Error(`${baseMsg}${probeInfo}`);
}

export function createSceneRenderer(canvas: HTMLCanvasElement): SceneRenderer {
  const isMobile = isLikelyMobileDevice();
  const renderer = createWebGLRendererSafe(canvas, isMobile);
  const initW = Math.max(1, canvas.clientWidth || window.innerWidth || 360);
  const initH = Math.max(1, canvas.clientHeight || window.innerHeight || 640);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isMobile ? 1.5 : 2));
  renderer.setSize(initW, initH, false);
  // Keep dynamic shadow maps for Desktop/VR; skip extra depth pass on mobile GPUs
  // to prevent Mali/Adreno driver hangs and keep 60fps smooth on phones.
  renderer.shadowMap.enabled = !isMobile;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = isMobile
    ? THREE.NoToneMapping
    : THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.xr.enabled = true;

  let contextLost = false;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    contextLost = true;
  });
  canvas.addEventListener('webglcontextrestored', () => {
    contextLost = false;
  });

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#cceeff');
  scene.fog = new THREE.Fog('#cceeff', 28, 95);

  const camera = new THREE.PerspectiveCamera(
    60,
    Math.max(1, window.innerWidth) / Math.max(1, window.innerHeight),
    0.08,
    220
  );

  // XR rig holds the camera + WebXR controllers so smooth-walk / teleport moves both together
  const xrRig = new THREE.Group();
  xrRig.name = 'xr-rig';
  xrRig.add(camera);
  scene.add(xrRig);

  // Balanced sunny coastal bounce lighting so shadows look soft, bright & clean
  const hemiLight = new THREE.HemisphereLight('#d8f3ff', '#5b8756', 1.15);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight('#fff6e2', 1.38);
  sunLight.position.set(16, 20, 12);
  sunLight.castShadow = !isMobile;
  sunLight.shadow.mapSize.set(isMobile ? 512 : 2048, isMobile ? 512 : 2048);
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = 55;
  sunLight.shadow.camera.left = -11;
  sunLight.shadow.camera.right = 11;
  sunLight.shadow.camera.top = 11;
  sunLight.shadow.camera.bottom = -11;
  sunLight.shadow.bias = -0.0002;
  sunLight.shadow.normalBias = 0.03;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const skyMesh = buildSkyDome('#2c93db', '#cceeff');
  scene.add(skyMesh);

  const waterMesh = buildWaterPlane('#2596be', -2.2);
  scene.add(waterMesh);

  // Lightweight ambient falling snow particle field (1 draw call, zero per-frame allocations)
  const SNOW_COUNT = 320;
  const SNOW_SPAN_XZ = 28;
  const SNOW_SPAN_Y = 14;
  const snowBaseXZ = new Float32Array(SNOW_COUNT * 2);
  const snowBaseY = new Float32Array(SNOW_COUNT);
  const snowPhase = new Float32Array(SNOW_COUNT);
  const snowPositions = new Float32Array(SNOW_COUNT * 3);
  for (let i = 0; i < SNOW_COUNT; i++) {
    // Deterministic Halton-like distribution so snow looks evenly scattered
    const rx = ((i * 73 + 19) % 257) / 257 - 0.5;
    const ry = ((i * 137 + 43) % 251) / 251;
    const rz = ((i * 193 + 89) % 263) / 263 - 0.5;
    snowBaseXZ[i * 2] = rx * SNOW_SPAN_XZ;
    snowBaseXZ[i * 2 + 1] = rz * SNOW_SPAN_XZ;
    snowBaseY[i] = ry * SNOW_SPAN_Y;
    snowPhase[i] = (i * 0.6180339887) * Math.PI * 2;
    snowPositions[i * 3] = snowBaseXZ[i * 2];
    snowPositions[i * 3 + 1] = snowBaseY[i];
    snowPositions[i * 3 + 2] = snowBaseXZ[i * 2 + 1];
  }
  const snowGeo = new THREE.BufferGeometry();
  const snowPosAttr = new THREE.BufferAttribute(snowPositions, 3);
  snowGeo.setAttribute('position', snowPosAttr);
  const snowMat = new THREE.PointsMaterial({
    color: 0xffffff,
    size: isMobile ? 0.14 : 0.11,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const snowPoints = new THREE.Points(snowGeo, snowMat);
  snowPoints.name = 'ambient-snow';
  snowPoints.visible = false;
  snowPoints.frustumCulled = false;
  scene.add(snowPoints);
  const snowCenter = { x: 0, y: 0, z: 0 };

  let activeSession: XRSession | null = null;
  const baseWaterY = { value: -2.2 };

  const applyEnvironment = (
    env: EnvironmentConfig,
    bounds?: THREE.Box3
  ): void => {
    updateSkyDomeColors(skyMesh, env.skyTopColor, env.skyHorizonColor);

    scene.background = new THREE.Color(env.skyHorizonColor);
    scene.fog = new THREE.Fog(env.fogColor, env.fogNear, env.fogFar);

    hemiLight.color.set(env.ambientColor);
    sunLight.color.set(env.sunColor);

    const dir = new THREE.Vector3(
      env.sunDirection[0],
      env.sunDirection[1],
      env.sunDirection[2]
    ).normalize();

    const center = new THREE.Vector3(0, 0, 0);
    let extent = 10.5;
    if (bounds && !bounds.isEmpty()) {
      bounds.getCenter(center);
      const size = new THREE.Vector3();
      bounds.getSize(size);
      // Fit shadow frustum tightly around the playable green for crisp <1 cm texels
      extent = Math.max(8.5, Math.min(13.5, Math.max(size.x, size.z) * 0.48));
    }

    sunLight.target.position.copy(center);
    sunLight.position.copy(center).addScaledVector(dir, 22);
    sunLight.shadow.camera.left = -extent;
    sunLight.shadow.camera.right = extent;
    sunLight.shadow.camera.top = extent;
    sunLight.shadow.camera.bottom = -extent;
    sunLight.shadow.camera.updateProjectionMatrix();

    if (typeof env.waterLevel === 'number') {
      waterMesh.visible = true;
      baseWaterY.value = env.waterLevel;
      waterMesh.position.y = env.waterLevel;
      if (env.waterColor) {
        (waterMesh.material as THREE.MeshLambertMaterial).color.set(
          env.waterColor
        );
      }
    } else {
      waterMesh.visible = false;
    }

    snowCenter.x = center.x;
    snowCenter.y = center.y;
    snowCenter.z = center.z;
    snowPoints.visible = env.weather === 'snow';
  };

  const isXrSupported = async (): Promise<boolean> => {
    const nav = navigator as Navigator & { xr?: XRSystem };
    if (!nav.xr || typeof nav.xr.isSessionSupported !== 'function') {
      return false;
    }
    try {
      return await nav.xr.isSessionSupported('immersive-vr');
    } catch {
      return false;
    }
  };

  const toggleXrSession = async (): Promise<boolean> => {
    if (activeSession) {
      await activeSession.end();
      activeSession = null;
      return false;
    }

    const nav = navigator as Navigator & { xr?: XRSystem };
    if (!nav.xr) return false;

    const session = await nav.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'],
    });
    activeSession = session;
    session.addEventListener('end', () => {
      activeSession = null;
    });
    await renderer.xr.setSession(session);
    return true;
  };

  const applyShadowQuality = (quality: ShadowQuality): void => {
    const enabled = quality !== 'off';
    const nextType =
      quality === 'high' ? THREE.PCFSoftShadowMap : THREE.PCFShadowMap;
    const shaderStateChanged =
      renderer.shadowMap.enabled !== enabled ||
      (enabled && renderer.shadowMap.type !== nextType);

    renderer.shadowMap.enabled = enabled;
    renderer.shadowMap.type = nextType;
    sunLight.castShadow = enabled;

    if (enabled) {
      const res = quality === 'high' ? 2048 : 1024;
      if (sunLight.shadow.mapSize.x !== res) {
        sunLight.shadow.mapSize.set(res, res);
        sunLight.shadow.map?.dispose();
        sunLight.shadow.map = null;
      }
    } else if (sunLight.shadow.map) {
      sunLight.shadow.map.dispose();
      sunLight.shadow.map = null;
    }

    if (shaderStateChanged) {
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.material) return;
        if (Array.isArray(mesh.material)) {
          for (const m of mesh.material) m.needsUpdate = true;
        } else {
          mesh.material.needsUpdate = true;
        }
      });
    }
    renderer.shadowMap.needsUpdate = true;
  };

  return {
    renderer,
    scene,
    camera,
    xrRig,
    sunLight,
    hemiLight,
    waterMesh,
    skyMesh,
    isContextLost: () => contextLost,
    isXrSupported,
    isInXr: () => renderer.xr.isPresenting,
    toggleXrSession,
    applyShadowQuality,
    applyEnvironment,
    updateWater(elapsedSec: number): void {
      if (waterMesh.visible) {
        waterMesh.position.y =
          baseWaterY.value + Math.sin(elapsedSec * 0.9) * 0.05;
      }
      if (snowPoints.visible) {
        const fallSpeed = 1.05;
        const arr = snowPosAttr.array as Float32Array;
        const baseY = snowCenter.y - 1.5;
        for (let i = 0; i < SNOW_COUNT; i++) {
          const ph = snowPhase[i];
          const yRaw =
            (snowBaseY[i] - elapsedSec * fallSpeed) % SNOW_SPAN_Y;
          const yWrap = yRaw < 0 ? yRaw + SNOW_SPAN_Y : yRaw;
          arr[i * 3] =
            snowCenter.x +
            snowBaseXZ[i * 2] +
            Math.sin(elapsedSec * 0.75 + ph) * 0.45;
          arr[i * 3 + 1] = baseY + yWrap;
          arr[i * 3 + 2] =
            snowCenter.z +
            snowBaseXZ[i * 2 + 1] +
            Math.cos(elapsedSec * 0.62 + ph * 1.3) * 0.45;
        }
        snowPosAttr.needsUpdate = true;
      }
    },
    resize(width: number, height: number): void {
      if (renderer.xr.isPresenting || contextLost) return;
      const w = Math.max(1, Math.round(width));
      const h = Math.max(1, Math.round(height));
      if (
        Math.abs(canvas.width - w * renderer.getPixelRatio()) < 2 &&
        Math.abs(canvas.height - h * renderer.getPixelRatio()) < 2
      ) {
        return;
      }
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    },
    dispose(): void {
      snowGeo.dispose();
      snowMat.dispose();
      renderer.dispose();
    },
  };
}
