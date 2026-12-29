import * as THREE from 'three';

/**
 * Render order for the VR occluded-only ball wireframe/silhouette overlay.
 * Runs in the transparent pass AFTER all opaque course geometry & `ballMesh`
 * have written to the depth buffer, and BEFORE VR HUD panels (37-44) & putter (45).
 */
export const VR_BALL_XRAY_RENDER_ORDER = 34;

/**
 * Render order for the VR occluded-only putter wireframe/silhouette overlay.
 * Runs strictly BEFORE the normal held putter (renderOrder 45) so an unobstructed
 * putter never self-occludes against its own depth buffer, while any pixels hidden
 * behind opaque course geometry pass `THREE.GreaterDepth` cleanly.
 */
export const VR_PUTTER_XRAY_RENDER_ORDER = 43;

export interface OcclusionXrayUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  uStrength: THREE.IUniform<number>;
  uWireColor: THREE.IUniform<THREE.Color>;
  uFillColor: THREE.IUniform<THREE.Color>;
  uFillOpacity: THREE.IUniform<number>;
  uWireOpacity: THREE.IUniform<number>;
}

const BALL_XRAY_VERT = /* glsl */ `
varying vec3 vLocalPos;
varying vec3 vViewNormal;
varying vec3 vViewPos;

void main() {
  vLocalPos = position;
  vViewNormal = normalize(normalMatrix * normal);
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vViewPos = -mvPos.xyz;
  gl_Position = projectionMatrix * mvPos;
}
`;

const BALL_XRAY_FRAG = /* glsl */ `
uniform float uStrength;
uniform vec3 uWireColor;
uniform vec3 uFillColor;
uniform float uFillOpacity;
uniform float uWireOpacity;

varying vec3 vLocalPos;
varying vec3 vViewNormal;
varying vec3 vViewPos;

float gridLine(float value, float widthPx) {
  float fw = max(fwidth(value), 1e-5);
  float distPx = abs(value) / fw;
  return 1.0 - smoothstep(widthPx - 0.65, widthPx + 0.65, distPx);
}

void main() {
  vec3 n = normalize(vLocalPos);

  // Seam-free spherical wireframe: equator + +/-33 deg parallels + 4 great-circle meridians
  float lat0 = gridLine(n.y, 1.35);
  float lat1 = gridLine(abs(n.y) - 0.55, 1.25);
  float lon0 = gridLine(n.x, 1.25);
  float lon1 = gridLine(n.z, 1.25);
  float lon2 = gridLine((n.x - n.z) * 0.70710678, 1.25);
  float lon3 = gridLine((n.x + n.z) * 0.70710678, 1.25);
  float wire = max(max(lat0, lat1), max(max(lon0, lon1), max(lon2, lon3)));

  // Crisp silhouette rim ring so the ball contour stays unmistakable from any angle
  vec3 viewDir = normalize(vViewPos);
  float ndotv = abs(dot(normalize(vViewNormal), viewDir));
  float rim = smoothstep(0.45, 0.88, 1.0 - ndotv);

  float lineFactor = max(wire, rim * 0.92);
  vec3 color = mix(uFillColor, uWireColor, lineFactor);
  float alpha = mix(uFillOpacity, uWireOpacity, lineFactor) * uStrength;

  if (alpha < 0.005) discard;
  gl_FragColor = vec4(color, alpha);
}
`;

const BOX_XRAY_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPos;

void main() {
  vUv = uv;
  vViewNormal = normalize(normalMatrix * normal);
  vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
  vViewPos = -mvPos.xyz;
  gl_Position = projectionMatrix * mvPos;
}
`;

const BOX_XRAY_FRAG = /* glsl */ `
uniform float uStrength;
uniform vec3 uWireColor;
uniform vec3 uFillColor;
uniform float uFillOpacity;
uniform float uWireOpacity;

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPos;

void main() {
  vec2 fw = max(fwidth(vUv), vec2(1e-5));
  vec2 edgeDistPx = min(vUv, 1.0 - vUv) / fw;
  float minEdgePx = min(edgeDistPx.x, edgeDistPx.y);
  float wire = 1.0 - smoothstep(1.15, 2.25, minEdgePx);

  vec3 viewDir = normalize(vViewPos);
  float ndotv = abs(dot(normalize(vViewNormal), viewDir));
  float rim = smoothstep(0.6, 0.95, 1.0 - ndotv) * 0.35;

  float lineFactor = clamp(max(wire, rim), 0.0, 1.0);
  vec3 color = mix(uFillColor, uWireColor, lineFactor);
  float alpha = mix(uFillOpacity, uWireOpacity, lineFactor) * uStrength;

  if (alpha < 0.005) discard;
  gl_FragColor = vec4(color, alpha);
}
`;

const SHAFT_XRAY_FRAG = /* glsl */ `
uniform float uStrength;
uniform vec3 uWireColor;
uniform vec3 uFillColor;
uniform float uFillOpacity;
uniform float uWireOpacity;

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPos;

void main() {
  vec3 viewDir = normalize(vViewPos);
  float ndotv = abs(dot(normalize(vViewNormal), viewDir));
  // Crisp twin silhouette rails along both sides of the thin shaft
  float rim = smoothstep(0.38, 0.82, 1.0 - ndotv);

  // Subtle evenly-spaced horizontal wireframe rings + end rings along the shaft
  float ringPhase = fract(vUv.y * 7.0);
  float ringDist = min(ringPhase, 1.0 - ringPhase);
  float ringFw = max(fwidth(vUv.y * 7.0), 1e-4);
  float rings = (1.0 - smoothstep(0.7, 1.6, ringDist / ringFw)) * 0.55;

  float lineFactor = clamp(max(rim, rings), 0.0, 1.0);
  vec3 color = mix(uFillColor, uWireColor, lineFactor);
  float alpha = mix(uFillOpacity, uWireOpacity, lineFactor) * uStrength;

  if (alpha < 0.005) discard;
  gl_FragColor = vec4(color, alpha);
}
`;

/**
 * Occluded-only geodesic wireframe + rim silhouette material for the local golf ball.
 * Uses `THREE.GreaterDepth` + negative polygon offset on the exact same sphere geometry
 * as `ballMesh` so unobstructed pixels never self-occlude, while occluded pixels render
 * crisply through blocking walls/overhangs against both dark and snowy backgrounds.
 */
export function createBallOcclusionXrayMaterial(): THREE.ShaderMaterial {
  const uniforms: OcclusionXrayUniforms = {
    uStrength: { value: 0 },
    uWireColor: { value: new THREE.Color(0x7dd3fc) },
    uFillColor: { value: new THREE.Color(0x0c4a6e) },
    uFillOpacity: { value: 0.34 },
    uWireOpacity: { value: 0.96 },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: BALL_XRAY_VERT,
    fragmentShader: BALL_XRAY_FRAG,
    transparent: true,
    depthTest: true,
    depthFunc: THREE.GreaterDepth,
    depthWrite: false,
    side: THREE.FrontSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    toneMapped: false,
  });
}

/**
 * Occluded-only architectural box-edge wireframe + contrast silhouette material
 * for the putter blade head, sightline stripe, and striking face insert.
 */
export function createBoxOcclusionXrayMaterial(options: {
  wireColor?: number;
  fillColor?: number;
  fillOpacity?: number;
  wireOpacity?: number;
} = {}): THREE.ShaderMaterial {
  const uniforms: OcclusionXrayUniforms = {
    uStrength: { value: 0 },
    uWireColor: { value: new THREE.Color(options.wireColor ?? 0x7dd3fc) },
    uFillColor: { value: new THREE.Color(options.fillColor ?? 0x0c4a6e) },
    uFillOpacity: { value: options.fillOpacity ?? 0.3 },
    uWireOpacity: { value: options.wireOpacity ?? 0.94 },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: BOX_XRAY_VERT,
    fragmentShader: BOX_XRAY_FRAG,
    transparent: true,
    depthTest: true,
    depthFunc: THREE.GreaterDepth,
    depthWrite: false,
    side: THREE.FrontSide,
    toneMapped: false,
  });
}

/**
 * Occluded-only Fresnel silhouette + horizontal ring wireframe material
 * for the held VR putter shaft.
 */
export function createShaftOcclusionXrayMaterial(): THREE.ShaderMaterial {
  const uniforms: OcclusionXrayUniforms = {
    uStrength: { value: 0 },
    uWireColor: { value: new THREE.Color(0x7dd3fc) },
    uFillColor: { value: new THREE.Color(0x0c4a6e) },
    uFillOpacity: { value: 0.22 },
    uWireOpacity: { value: 0.86 },
  };
  return new THREE.ShaderMaterial({
    uniforms,
    vertexShader: BOX_XRAY_VERT,
    fragmentShader: SHAFT_XRAY_FRAG,
    transparent: true,
    depthTest: true,
    depthFunc: THREE.GreaterDepth,
    depthWrite: false,
    side: THREE.FrontSide,
    toneMapped: false,
  });
}
