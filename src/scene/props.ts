import * as THREE from 'three';
import type { PropInstance } from '../course/schema.ts';
import { applyCameraOcclusionFade } from './camera-occlusion.ts';

function normalizeScale(scale?: number | [number, number, number]): [number, number, number] {
  if (typeof scale === 'number') return [scale, scale, scale];
  if (Array.isArray(scale)) return scale;
  return [1, 1, 1];
}

const propMaterialCache = new Map<string, THREE.MeshLambertMaterial>();

function flatMat(
  color: number | string,
  _roughness = 0.85
): THREE.MeshLambertMaterial {
  void _roughness;
  const key = String(color);
  let mat = propMaterialCache.get(key);
  if (!mat) {
    mat = applyCameraOcclusionFade(
      new THREE.MeshLambertMaterial({
        color,
        flatShading: true,
      })
    );
    propMaterialCache.set(key, mat);
  }
  return mat;
}

function buildPineTree(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.16, 0.9, 6),
    flatMat(0x7c5338, 0.9)
  );
  trunk.position.y = 0.45;
  trunk.castShadow = true;
  trunk.receiveShadow = true;
  group.add(trunk);

  const foliageColor = prop.color ?? '#2d7d4f';
  const tiers = [
    { y: 1.35, r: 0.95, h: 1.2 },
    { y: 2.05, r: 0.72, h: 1.05 },
    { y: 2.65, r: 0.46, h: 0.85 },
  ];
  for (const tier of tiers) {
    const cone = new THREE.Mesh(
      new THREE.ConeGeometry(tier.r, tier.h, 7),
      flatMat(foliageColor, 0.88)
    );
    cone.position.y = tier.y;
    cone.castShadow = true;
    cone.receiveShadow = true;
    group.add(cone);
  }
  return group;
}

function buildPalmTree(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const trunkMat = flatMat(0x9a6d45, 0.9);
  for (let i = 0; i < 4; i++) {
    const seg = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11 - i * 0.012, 0.14 - i * 0.012, 0.75, 6),
      trunkMat
    );
    seg.position.set(i * 0.08, 0.35 + i * 0.68, 0);
    seg.rotation.z = -0.09 * (i + 1);
    seg.castShadow = true;
    group.add(seg);
  }

  const frondMat = flatMat(prop.color ?? '#3ea85a', 0.82);
  const topX = 0.32;
  const topY = 2.95;
  for (let i = 0; i < 6; i++) {
    const angle = (i / 6) * Math.PI * 2;
    const frond = new THREE.Mesh(
      new THREE.ConeGeometry(0.28, 1.45, 4),
      frondMat
    );
    frond.scale.set(1, 1, 0.28);
    frond.position.set(
      topX + Math.cos(angle) * 0.58,
      topY - 0.1,
      Math.sin(angle) * 0.58
    );
    frond.rotation.order = 'YXZ';
    frond.rotation.y = -angle + Math.PI / 2;
    frond.rotation.x = 1.15;
    frond.castShadow = true;
    group.add(frond);
  }
  return group;
}

function buildBoulder(prop: PropInstance): THREE.Mesh {
  const geo = new THREE.DodecahedronGeometry(0.65, 0);
  const mesh = new THREE.Mesh(geo, flatMat(prop.color ?? '#8b97a2', 0.92));
  mesh.scale.set(1.2, 0.72, 1.0);
  mesh.position.y = 0.28;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function buildLantern(): THREE.Group {
  const group = new THREE.Group();
  const post = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.08, 1.75, 6),
    flatMat(0x5b4231, 0.88)
  );
  post.position.y = 0.875;
  post.castShadow = true;
  group.add(post);

  const cap = new THREE.Mesh(
    new THREE.ConeGeometry(0.22, 0.16, 6),
    flatMat(0x3a322d, 0.75)
  );
  cap.position.y = 1.98;
  group.add(cap);

  const lamp = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.14, 0),
    applyCameraOcclusionFade(new THREE.MeshBasicMaterial({ color: 0xffe49e }))
  );
  lamp.position.y = 1.78;
  group.add(lamp);
  return group;
}

function buildBench(): THREE.Group {
  const group = new THREE.Group();
  const wood = flatMat(0xa56d42, 0.82);
  const darkWood = flatMat(0x5b3d28, 0.88);

  const seat = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.08, 0.48), wood);
  seat.position.y = 0.46;
  seat.castShadow = true;
  seat.receiveShadow = true;
  group.add(seat);

  const back = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.34, 0.07), wood);
  back.position.set(0, 0.77, -0.22);
  back.rotation.x = -0.14;
  back.castShadow = true;
  group.add(back);

  // Lower stretchers and legs + solid upright backrest supports connecting seat & legs to back
  const crossBar = new THREE.Mesh(
    new THREE.BoxGeometry(1.16, 0.07, 0.07),
    darkWood
  );
  crossBar.position.set(0, 0.2, 0);
  crossBar.castShadow = true;
  group.add(crossBar);

  for (const x of [-0.58, 0.58]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.46, 0.44), darkWood);
    leg.position.set(x, 0.23, 0);
    leg.castShadow = true;
    group.add(leg);

    const backSupport = new THREE.Mesh(
      new THREE.BoxGeometry(0.08, 0.56, 0.08),
      darkWood
    );
    backSupport.position.set(x, 0.68, -0.22);
    backSupport.rotation.x = -0.14;
    backSupport.castShadow = true;
    group.add(backSupport);
  }
  return group;
}

function buildWoodenFence(): THREE.Group {
  const group = new THREE.Group();
  const wood = flatMat(0x9a6b43, 0.88);
  for (const x of [-0.9, 0, 0.9]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.82, 0.11), wood);
    post.position.set(x, 0.41, 0);
    post.castShadow = true;
    group.add(post);
  }
  for (const y of [0.3, 0.62]) {
    const rail = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.08, 0.06), wood);
    rail.position.set(0, y, 0);
    rail.castShadow = true;
    group.add(rail);
  }
  return group;
}

function buildClubhousePavilion(): THREE.Group {
  const group = new THREE.Group();
  const deckMat = flatMat(0xb68252, 0.85);
  const postMat = flatMat(0x6b472d, 0.88);
  const roofMat = flatMat(0xd65a47, 0.78);
  const trimMat = flatMat(0xf5efe0, 0.72);

  // Raised wooden terrace deck
  const deck = new THREE.Mesh(new THREE.BoxGeometry(6.8, 0.28, 4.4), deckMat);
  deck.position.y = 0.14;
  deck.receiveShadow = true;
  deck.castShadow = true;
  group.add(deck);

  // Front entry step
  const step = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.14, 0.55), deckMat);
  step.position.set(0, 0.07, 2.45);
  step.receiveShadow = true;
  group.add(step);

  // Four corner posts + two mid back posts
  const postCoords: Array<[number, number]> = [
    [-3.1, -1.9],
    [3.1, -1.9],
    [-3.1, 1.9],
    [3.1, 1.9],
    [0, -1.9],
  ];
  for (const [px, pz] of postCoords) {
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.13, 3.0, 6),
      postMat
    );
    post.position.set(px, 1.78, pz);
    post.castShadow = true;
    group.add(post);
  }

  // Low back railing & cozy counter wall
  const backWall = new THREE.Mesh(
    new THREE.BoxGeometry(6.2, 1.05, 0.16),
    trimMat
  );
  backWall.position.set(0, 0.8, -1.9);
  backWall.castShadow = true;
  backWall.receiveShadow = true;
  group.add(backWall);

  // Pitched low-poly hip roof: rotate geometry 45° BEFORE non-uniform scale
  // so eaves align cleanly as a rectangle overhanging the 6.9 x 4.5 fascia beam.
  const roofGeo = new THREE.ConeGeometry(1, 1.85, 4);
  roofGeo.rotateY(Math.PI / 4);
  const roof = new THREE.Mesh(roofGeo, roofMat);
  roof.scale.set(7.6 / Math.SQRT2, 1, 5.2 / Math.SQRT2);
  roof.position.y = 3.32 + 1.85 * 0.5;
  roof.castShadow = true;
  roof.receiveShadow = true;
  group.add(roof);

  // Overhead fascia beam
  const beam = new THREE.Mesh(new THREE.BoxGeometry(6.9, 0.22, 4.5), trimMat);
  beam.position.y = 3.22;
  beam.castShadow = true;
  group.add(beam);

  return group;
}

function buildSignboard(): THREE.Group {
  const group = new THREE.Group();
  const postMat = flatMat(0x5e3e27, 0.86);
  const frameMat = flatMat(0x2c3b36, 0.72);

  for (const x of [-1.45, 1.45]) {
    const post = new THREE.Mesh(
      new THREE.CylinderGeometry(0.08, 0.1, 2.35, 6),
      postMat
    );
    // Seat posts behind the backing board (front face at z = +0.06, screen at z = +0.075)
    // so they support the board cleanly without ever clipping in front of the screen!
    post.position.set(x, 1.175, -0.1);
    post.castShadow = true;
    group.add(post);
  }

  // Outer backing board (VR world-space canvas mounts flush on +Z face)
  const board = new THREE.Mesh(
    new THREE.BoxGeometry(3.2, 1.9, 0.12),
    frameMat
  );
  board.position.set(0, 1.55, 0);
  board.castShadow = true;
  board.receiveShadow = true;
  board.name = 'clubhouse-board-frame';
  group.add(board);

  return group;
}

function buildIslandCliff(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const rockMat = flatMat(prop.color ?? '#8b6f52', 0.94);
  const sandMat = flatMat('#d8c08d', 0.96);

  // Coastal rocky island ring rising from the sea floor up underneath the lawn.
  // Open-ended cylinders (no solid top cap) so legacy saved courses that still
  // include an `island_cliff` prop never poke a flat brown lid into sculpted bowls!
  const cliff = new THREE.Mesh(
    new THREE.CylinderGeometry(8.8, 13.8, 2.7, 11, 1, true),
    rockMat
  );
  cliff.position.y = -1.7;
  cliff.receiveShadow = true;
  group.add(cliff);

  // Subtle low-poly sandbar shelf just at/below the water surface (also open-ended)
  const sandbar = new THREE.Mesh(
    new THREE.CylinderGeometry(12.2, 16.5, 0.85, 12, 1, true),
    sandMat
  );
  sandbar.position.y = -2.45;
  sandbar.receiveShadow = true;
  group.add(sandbar);

  return group;
}

function buildBallDispenser(): THREE.Group {
  const group = new THREE.Group();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.85, 0.42),
    flatMat(0x2c7a5b, 0.75)
  );
  body.position.y = 0.425;
  body.castShadow = true;
  group.add(body);

  const basket = new THREE.Mesh(
    new THREE.CylinderGeometry(0.22, 0.16, 0.2, 8),
    flatMat(0xf4f4ef, 0.6)
  );
  basket.position.set(0, 0.92, 0);
  group.add(basket);

  // Decorative practice balls inside basket
  const ballMat = flatMat(0xffffff, 0.35);
  const offsets: Array<[number, number, number]> = [
    [-0.06, 0.98, 0.04],
    [0.06, 0.98, 0.03],
    [0.0, 0.98, -0.06],
    [0.0, 1.04, 0.0],
  ];
  for (const [bx, by, bz] of offsets) {
    const b = new THREE.Mesh(new THREE.IcosahedronGeometry(0.045, 1), ballMat);
    b.position.set(bx, by, bz);
    group.add(b);
  }
  return group;
}

function buildFlowerCluster(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const leaf = flatMat(0x3a9d55, 0.9);
  const petal = flatMat(prop.color ?? '#fbbf24', 0.75);
  const coords: Array<[number, number]> = [
    [0, 0],
    [0.18, 0.12],
    [-0.16, 0.14],
    [0.1, -0.17],
  ];
  for (const [fx, fz] of coords) {
    const stem = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.18, 5), leaf);
    stem.position.set(fx, 0.09, fz);
    group.add(stem);
    const bloom = new THREE.Mesh(new THREE.OctahedronGeometry(0.065, 0), petal);
    bloom.position.set(fx, 0.2, fz);
    group.add(bloom);
  }
  return group;
}

function buildSnowPine(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const trunkMat = flatMat(0x523928, 0.92);
  const foliageMat = flatMat(prop.color ?? '#1e5642', 0.85);
  const snowMat = flatMat(0xf1f7fc, 0.9);

  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.11, 0.17, 0.85, 6),
    trunkMat
  );
  trunk.position.y = 0.42;
  trunk.castShadow = true;
  group.add(trunk);

  const layers = [
    { y: 1.25, r: 0.92, h: 1.15 },
    { y: 2.0, r: 0.72, h: 1.0 },
    { y: 2.65, r: 0.48, h: 0.8 },
  ];
  for (const l of layers) {
    const cone = new THREE.Mesh(new THREE.ConeGeometry(l.r, l.h, 7), foliageMat);
    cone.position.y = l.y;
    cone.castShadow = true;
    cone.receiveShadow = true;
    group.add(cone);

    // Snow cap resting lightly on each pine tier
    const cap = new THREE.Mesh(
      new THREE.ConeGeometry(l.r * 0.78, l.h * 0.46, 7),
      snowMat
    );
    cap.position.y = l.y + l.h * 0.28;
    cap.receiveShadow = true;
    group.add(cap);
  }
  return group;
}

function buildMesaPillar(prop: PropInstance): THREE.Group {
  const group = new THREE.Group();
  const baseMat = flatMat(prop.color ?? '#b45309', 0.94);
  const midMat = flatMat(0x9a3412, 0.95);
  const capMat = flatMat(0xc26a3a, 0.92);

  // Stepped red-rock mesa strata (broad base, narrow waist, flat tabletop cap)
  const lower = new THREE.Mesh(
    new THREE.CylinderGeometry(1.15, 1.85, 1.8, 7),
    midMat
  );
  lower.position.y = 0.9;
  lower.castShadow = true;
  lower.receiveShadow = true;
  group.add(lower);

  const upper = new THREE.Mesh(
    new THREE.CylinderGeometry(0.95, 1.25, 1.5, 7),
    baseMat
  );
  upper.position.y = 2.45;
  upper.castShadow = true;
  upper.receiveShadow = true;
  group.add(upper);

  const cap = new THREE.Mesh(
    new THREE.CylinderGeometry(1.08, 0.96, 0.45, 7),
    capMat
  );
  cap.position.y = 3.38;
  cap.castShadow = true;
  cap.receiveShadow = true;
  group.add(cap);

  return group;
}

export function buildPropObject(prop: PropInstance): THREE.Object3D {
  let obj: THREE.Object3D;
  switch (prop.kind) {
    case 'pine_tree':
      obj = buildPineTree(prop);
      break;
    case 'snow_pine':
      obj = buildSnowPine(prop);
      break;
    case 'palm_tree':
      obj = buildPalmTree(prop);
      break;
    case 'boulder':
      obj = buildBoulder(prop);
      break;
    case 'mesa_pillar':
      obj = buildMesaPillar(prop);
      break;
    case 'lantern':
      obj = buildLantern();
      break;
    case 'bench':
      obj = buildBench();
      break;
    case 'wooden_fence':
      obj = buildWoodenFence();
      break;
    case 'clubhouse_pavilion':
      obj = buildClubhousePavilion();
      break;
    case 'signboard':
      obj = buildSignboard();
      break;
    case 'island_cliff':
      obj = buildIslandCliff(prop);
      break;
    case 'ball_dispenser':
      obj = buildBallDispenser();
      break;
    case 'flower_cluster':
      obj = buildFlowerCluster(prop);
      break;
  }

  const [sx, sy, sz] = normalizeScale(prop.scale);
  const piv = prop.pivot;
  if (
    piv &&
    (Math.abs(piv[0]) > 1e-5 ||
      Math.abs(piv[1]) > 1e-5 ||
      Math.abs(piv[2]) > 1e-5)
  ) {
    const wrapper = new THREE.Group();
    wrapper.position.set(prop.position[0], prop.position[1], prop.position[2]);
    wrapper.rotation.order = 'YXZ';
    wrapper.rotation.set(
      ((prop.pitchDeg ?? 0) * Math.PI) / 180,
      ((prop.yawDeg ?? 0) * Math.PI) / 180,
      ((prop.rollDeg ?? 0) * Math.PI) / 180
    );
    obj.position.set(-piv[0], -piv[1], -piv[2]);
    obj.scale.set(sx, sy, sz);
    wrapper.add(obj);
    wrapper.name = `prop:${prop.id}`;
    return wrapper;
  }

  obj.position.set(prop.position[0], prop.position[1], prop.position[2]);
  obj.rotation.order = 'YXZ';
  obj.rotation.set(
    ((prop.pitchDeg ?? 0) * Math.PI) / 180,
    ((prop.yawDeg ?? 0) * Math.PI) / 180,
    ((prop.rollDeg ?? 0) * Math.PI) / 180
  );
  obj.scale.set(sx, sy, sz);
  obj.name = `prop:${prop.id}`;
  return obj;
}
