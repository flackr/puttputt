import {
  COURSE_SCHEMA_VERSION,
  type CourseDefinition,
  type EnvironmentConfig,
  type HoleDefinition,
  type PolygonSurface,
  type PropInstance,
} from '../../schema.ts';

const COASTAL_ENV: EnvironmentConfig = {
  skyTopColor: '#2a90d9',
  skyHorizonColor: '#cdeeff',
  fogColor: '#cdeeff',
  fogNear: 32,
  fogFar: 105,
  sunDirection: [0.66, 0.56, 0.5],
  sunColor: '#fff6e0',
  ambientColor: '#9dd5f7',
  waterLevel: -2.2,
  waterColor: '#2596be',
  terrainColor: '#8d6e52',
};

function makeIslandLawn(
  id: string,
  cx: number,
  cz: number,
  rx: number,
  rz: number
): PolygonSurface {
  const pts: Array<{ x: number; z: number }> = [];
  const sides = 10;
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    const wobble = 1 + (i % 2 === 0 ? 0.06 : -0.04);
    pts.push({
      x: Number((cx + Math.cos(a) * rx * wobble).toFixed(2)),
      z: Number((cz + Math.sin(a) * rz * wobble).toFixed(2)),
    });
  }
  return {
    id,
    position: [0, -0.06, 0],
    surface: 'rough',
    thickness: 2.35,
    vertices: pts,
  };
}

function makeCoastalDecor(
  prefix: string,
  cx: number,
  cz: number,
  rx: number,
  rz: number
): PropInstance[] {
  return [
    {
      id: `${prefix}-cliff`,
      kind: 'island_cliff',
      position: [cx, -0.06, cz],
      scale: [rx / 10.5, 1.0, rz / 10.0],
      color: '#8b6f52',
    },
    {
      id: `${prefix}-palm-1`,
      kind: 'palm_tree',
      position: [cx - rx * 0.72, -0.06, cz - rz * 0.52],
      yawDeg: 35,
      scale: 1.05,
    },
    {
      id: `${prefix}-palm-2`,
      kind: 'palm_tree',
      position: [cx + rx * 0.72, -0.06, cz - rz * 0.35],
      yawDeg: 145,
      scale: 0.98,
    },
    {
      id: `${prefix}-pine-1`,
      kind: 'pine_tree',
      position: [cx - rx * 0.68, -0.06, cz + rz * 0.48],
      scale: 1.0,
    },
    {
      id: `${prefix}-boulder-1`,
      kind: 'boulder',
      position: [cx + rx * 0.64, -0.06, cz + rz * 0.52],
      yawDeg: 40,
      scale: 0.95,
    },
    {
      id: `${prefix}-lantern-1`,
      kind: 'lantern',
      position: [cx - rx * 0.45, -0.06, cz - rz * 0.62],
    },
    {
      id: `${prefix}-flowers-1`,
      kind: 'flower_cluster',
      position: [cx + rx * 0.42, -0.06, cz - rz * 0.58],
      color: '#fbbf24',
    },
  ];
}

// Helper: exact octagon radius & apothem for flush socket matching with ramp width
function octagonForWidth(width: number): { radius: number; apothem: number } {
  return {
    radius: Number((width / (2 * Math.sin(Math.PI / 8))).toFixed(4)),
    apothem: Number((width / (2 * Math.tan(Math.PI / 8))).toFixed(4)),
  };
}

function buildHole1(): HoleDefinition {
  // Hole 1: Harbor Warmup (Par 2) — Clean 6.4 m straight lane with angled bank bumper
  return {
    id: 'cb-hole-1',
    name: 'Harbor Warmup',
    par: 2,
    oobMinY: -3.0,
    tee: { position: [0, 0, 2.4], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h1-cup',
        position: [0, 0, -2.6],
        flagColor: '#ef4444',
      },
    ],
    pieces: [
      {
        id: 'h1-main',
        kind: 'straight',
        position: [0, 0, 3.2],
        yawDeg: 0,
        length: 6.8,
        width: 2.1,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
        bumperFront: true,
      },
    ],
    splines: [],
    polygons: [makeIslandLawn('h1-lawn', 0, -0.2, 6.4, 6.8)],
    obstacles: [
      {
        id: 'h1-bank',
        kind: 'bumper_block',
        position: [-0.28, 0, -0.15],
        yawDeg: 24,
        size: [0.95, 0.15, 0.16],
        material: 'wood_bumper',
      },
    ],
    props: makeCoastalDecor('h1', 0, -0.2, 6.4, 6.8),
  };
}

function buildHole2(): HoleDefinition {
  // Hole 2: Lighthouse Dogleg (Par 3) — Straight + 90° right curve + straight finish
  return {
    id: 'cb-hole-2',
    name: 'Lighthouse Dogleg',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 2.2], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h2-cup',
        position: [4.8, 0, -3.4],
        flagColor: '#f59e0b',
      },
    ],
    pieces: [
      {
        id: 'h2-entry',
        kind: 'straight',
        position: [0, 0, 3.0],
        yawDeg: 0,
        length: 4.0,
        width: 1.8,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
      },
      {
        id: 'h2-turn',
        kind: 'curve',
        position: [0, 0, -1.0],
        yawDeg: 0,
        radius: 2.4,
        angleDeg: 90,
        width: 1.8,
        bumperInner: true,
        bumperOuter: true,
      },
      {
        id: 'h2-finish',
        kind: 'straight',
        position: [2.4, 0, -3.4],
        yawDeg: -90,
        length: 3.4,
        width: 1.8,
        bumperLeft: true,
        bumperRight: true,
        bumperFront: true,
      },
    ],
    splines: [],
    polygons: [makeIslandLawn('h2-lawn', 2.4, -0.4, 7.6, 6.8)],
    obstacles: [
      {
        id: 'h2-bank-corner',
        kind: 'bumper_block',
        position: [0.55, 0, -2.85],
        yawDeg: -45,
        size: [1.1, 0.15, 0.16],
        material: 'wood_bumper',
      },
      {
        id: 'h2-pillar',
        kind: 'bumper_cylinder',
        position: [3.4, 0, -3.05],
        yawDeg: 0,
        radius: 0.2,
        height: 0.22,
        material: 'stone',
      },
    ],
    props: makeCoastalDecor('h2', 2.4, -0.4, 7.6, 6.8),
  };
}

function buildHole3(): HoleDefinition {
  // Hole 3: Twin Ridges (Par 3) — Sculpted polygon fairway with two clearly readable offset mounds
  return {
    id: 'cb-hole-3',
    name: 'Twin Ridges',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 3.2], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h3-cup',
        position: [0.2, 0, -3.1],
        flagColor: '#10b981',
      },
    ],
    pieces: [],
    splines: [],
    polygons: [
      makeIslandLawn('h3-lawn', 0, 0, 6.8, 7.4),
      {
        id: 'h3-green',
        position: [0, 0, 0],
        surface: 'fairway',
        thickness: 0.28,
        subdivisionSpacing: 0.42,
        vertices: [
          { x: -1.65, z: 4.0, bumperToNext: true },
          { x: -1.65, z: 1.5, bumperToNext: true },
          { x: -2.15, z: -0.5, bumperToNext: true },
          { x: -1.75, z: -3.9, bumperToNext: true },
          { x: 1.75, z: -3.9, bumperToNext: true },
          { x: 2.15, z: -0.5, bumperToNext: true },
          { x: 1.65, z: 1.5, bumperToNext: true },
          { x: 1.65, z: 4.0, bumperToNext: true },
        ],
        elevationNodes: [
          { x: -0.88, z: 0.75, radius: 1.15, deltaY: 0.26, falloff: 'smoothstep' },
          { x: 0.92, z: -1.15, radius: 1.15, deltaY: 0.24, falloff: 'smoothstep' },
        ],
      },
    ],
    obstacles: [
      {
        id: 'h3-guard',
        kind: 'bumper_cylinder',
        position: [-0.85, 0, -2.4],
        yawDeg: 0,
        radius: 0.22,
        height: 0.24,
        material: 'stone',
      },
    ],
    props: makeCoastalDecor('h3', 0, 0, 6.8, 7.4),
  };
}

function buildHole4(): HoleDefinition {
  // Hole 4: Boardwalk Ramp (Par 3) — Straight tee -> 0.50 m ramp -> elevated octagon green
  const rampW = 1.6;
  const oct = octagonForWidth(rampW);
  const rampExitZ = -2.2;
  const octCenterZ = Number((rampExitZ - oct.apothem).toFixed(4));

  return {
    id: 'cb-hole-4',
    name: 'Boardwalk Ramp',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 2.7], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h4-cup',
        position: [0, 0.5, Number((octCenterZ - 0.35).toFixed(2))],
        flagColor: '#3b82f6',
      },
    ],
    pieces: [
      {
        id: 'h4-tee',
        kind: 'straight',
        position: [0, 0, 3.4],
        yawDeg: 0,
        length: 2.6,
        width: rampW,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
      },
      {
        id: 'h4-ramp',
        kind: 'ramp',
        position: [0, 0, 0.8],
        yawDeg: 0,
        length: 3.0,
        width: rampW,
        deltaY: 0.5,
        bumperLeft: true,
        bumperRight: true,
      },
      {
        id: 'h4-top',
        kind: 'green_pad',
        position: [0, 0.5, octCenterZ],
        yawDeg: 0,
        shape: 'octagon',
        radius: oct.radius,
        bumperOuter: true,
        openEdges: [1],
      },
    ],
    splines: [],
    polygons: [makeIslandLawn('h4-lawn', 0, -1.2, 6.6, 8.2)],
    obstacles: [
      {
        id: 'h4-pillar',
        kind: 'bumper_cylinder',
        position: [0, 0.5, Number((octCenterZ + 0.72).toFixed(2))],
        yawDeg: 0,
        radius: 0.22,
        height: 0.24,
        material: 'stone',
      },
    ],
    props: makeCoastalDecor('h4', 0, -1.2, 6.6, 8.2),
  };
}

function buildHole5(): HoleDefinition {
  // Hole 5: Windmill Wharf (Par 3) — Classic rotating windmill blocking the center archway!
  return {
    id: 'cb-hole-5',
    name: 'Windmill Wharf',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 3.2], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h5-cup',
        position: [0, 0, -3.0],
        flagColor: '#ef4444',
      },
    ],
    pieces: [
      {
        id: 'h5-fairway',
        kind: 'straight',
        position: [0, 0, 4.0],
        yawDeg: 0,
        length: 8.2,
        width: 2.2,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
        bumperFront: true,
      },
    ],
    splines: [],
    polygons: [makeIslandLawn('h5-lawn', 0, 0, 6.8, 7.6)],
    obstacles: [
      {
        id: 'h5-windmill',
        kind: 'rotating_windmill',
        position: [0, 0, -0.35],
        yawDeg: 0,
        speed: 1.15,
        phaseOffset: 0.4,
        material: 'wood_bumper',
      },
    ],
    props: [
      ...makeCoastalDecor('h5', 0, 0, 6.8, 7.6),
      {
        id: 'h5-bench',
        kind: 'bench',
        position: [-3.2, -0.06, 2.2],
        yawDeg: 80,
      },
    ],
  };
}

function buildHole6(): HoleDefinition {
  // Hole 6: Driftwood S-Curve (Par 3) — Wide, graceful sweeping S-curve spline climbing 0 -> 0.24 m
  return {
    id: 'cb-hole-6',
    name: 'Driftwood S-Curve',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 4.1], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h6-cup',
        position: [0.15, 0.24, -4.8],
        flagColor: '#f59e0b',
      },
    ],
    pieces: [],
    splines: [
      {
        id: 'h6-scurve',
        surface: 'fairway',
        bumperMaterial: 'wood_bumper',
        samplesPerSegment: 14,
        startCapBumper: true,
        endCapBumper: true,
        points: [
          { position: [0, 0.0, 4.8], width: 1.75, bankDeg: 0 },
          { position: [0.35, 0.03, 2.5], width: 1.75, bankDeg: 0 },
          { position: [1.15, 0.1, 0.1], width: 1.8, bankDeg: 0 },
          { position: [-0.85, 0.18, -2.5], width: 1.85, bankDeg: 0 },
          { position: [0.15, 0.24, -5.4], width: 2.05, bankDeg: 0 },
        ],
      },
    ],
    polygons: [makeIslandLawn('h6-lawn', 0.15, -0.3, 7.2, 9.2)],
    obstacles: [],
    props: makeCoastalDecor('h6', 0.15, -0.3, 7.2, 9.2),
  };
}

function buildHole7(): HoleDefinition {
  // Hole 7: Tidepool Boost (Par 3) — Boost pad across an open water bridge into a sliding gate!
  return {
    id: 'cb-hole-7',
    name: 'Tidepool Boost',
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 3.9], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h7-cup',
        position: [0, 0, -4.1],
        flagColor: '#06b6d4',
      },
    ],
    pieces: [
      {
        id: 'h7-launch',
        kind: 'straight',
        position: [0, 0, 4.6],
        yawDeg: 0,
        length: 3.0,
        width: 2.0,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
      },
      {
        id: 'h7-bridge',
        kind: 'bridge',
        position: [0, 0, 1.6],
        yawDeg: 0,
        length: 2.8,
        width: 1.5,
        bumperLeft: false,
        bumperRight: false,
      },
      {
        id: 'h7-landing',
        kind: 'straight',
        position: [0, 0, -1.2],
        yawDeg: 0,
        length: 3.8,
        width: 2.2,
        bumperLeft: true,
        bumperRight: true,
        bumperFront: true,
      },
    ],
    splines: [],
    // Two separate rocky islets separated by open water under the bridge!
    polygons: [
      makeIslandLawn('h7-south-islet', 0, 3.6, 4.6, 3.2),
      makeIslandLawn('h7-north-islet', 0, -3.4, 5.2, 3.8),
    ],
    obstacles: [
      {
        id: 'h7-boost',
        kind: 'boost_pad',
        position: [0, 0, 2.45],
        yawDeg: 0,
        size: [0.85, 0.01, 1.3],
        material: 'boost',
      },
      {
        id: 'h7-gate',
        kind: 'sliding_gate',
        position: [0, 0, -2.55],
        yawDeg: 0,
        size: [0.76, 0.18, 0.16],
        speed: 1.55,
        amplitude: 0.56,
        material: 'wood_bumper',
      },
    ],
    props: [
      ...makeCoastalDecor('h7-n', 0, -3.4, 5.2, 3.8),
      {
        id: 'h7-s-palm',
        kind: 'palm_tree',
        position: [-3.2, -0.06, 4.2],
        yawDeg: 20,
        scale: 0.95,
      },
      {
        id: 'h7-s-boulder',
        kind: 'boulder',
        position: [3.0, -0.06, 4.1],
        yawDeg: 60,
        scale: 0.9,
      },
    ],
  };
}

function buildHole8(): HoleDefinition {
  // Hole 8: Sandbar Split (Par 4) — Dual-path green with central sand bunker & stone bank posts
  return {
    id: 'cb-hole-8',
    name: 'Sandbar Split',
    par: 4,
    oobMinY: -3.0,
    tee: { position: [0, 0, 3.9], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h8-cup',
        position: [0, 0.0, -3.8],
        flagColor: '#eab308',
      },
    ],
    pieces: [],
    splines: [],
    polygons: [
      makeIslandLawn('h8-lawn', 0, 0, 7.6, 8.2),
      {
        id: 'h8-fairway',
        position: [0, 0, 0],
        surface: 'fairway',
        thickness: 0.28,
        subdivisionSpacing: 0.48,
        vertices: [
          { x: -1.4, z: 4.6, bumperToNext: true },
          { x: -1.4, z: 2.5, bumperToNext: true },
          { x: -3.0, z: 0.4, bumperToNext: true },
          { x: -2.8, z: -2.2, bumperToNext: true },
          { x: -1.5, z: -4.6, bumperToNext: true },
          { x: 1.5, z: -4.6, bumperToNext: true },
          { x: 2.8, z: -2.2, bumperToNext: true },
          { x: 3.0, z: 0.4, bumperToNext: true },
          { x: 1.4, z: 2.5, bumperToNext: true },
          { x: 1.4, z: 4.6, bumperToNext: true },
        ],
        elevationNodes: [
          { x: -1.7, z: -0.6, radius: 1.25, deltaY: 0.2, falloff: 'smoothstep' },
        ],
      },
      // Flush sandy bunker right in the middle of the fairway (zero raised lip, high-friction sand!)
      {
        id: 'h8-sand-bunker',
        position: [0, 0.0015, 0],
        surface: 'sand',
        thickness: 0,
        vertices: [
          { x: -0.85, z: 0.9 },
          { x: 0.85, z: 0.9 },
          { x: 1.15, z: -0.2 },
          { x: 0.75, z: -1.35 },
          { x: -0.75, z: -1.35 },
          { x: -1.15, z: -0.2 },
        ],
      },
    ],
    obstacles: [
      {
        id: 'h8-bank-r',
        kind: 'bumper_block',
        position: [2.05, 0, 0.45],
        yawDeg: -28,
        size: [0.9, 0.15, 0.16],
        material: 'wood_bumper',
      },
      {
        id: 'h8-pillar-l',
        kind: 'bumper_cylinder',
        position: [-1.75, 0, -2.25],
        yawDeg: 0,
        radius: 0.24,
        height: 0.26,
        material: 'stone',
      },
      {
        id: 'h8-pillar-r',
        kind: 'bumper_cylinder',
        position: [1.65, 0, -2.55],
        yawDeg: 0,
        radius: 0.24,
        height: 0.26,
        material: 'stone',
      },
    ],
    props: makeCoastalDecor('h8', 0, 0, 7.6, 8.2),
  };
}

function buildHole9(): HoleDefinition {
  // Hole 9: Cliffside Finale (Par 4) — Tee -> Pendulum -> 0.55 m Summit Ramp -> Overlook Octagon!
  const w = 1.85;
  const oct = octagonForWidth(w);
  const rampExitZ = -2.8;
  const octCenterZ = Number((rampExitZ - oct.apothem).toFixed(4));

  return {
    id: 'cb-hole-9',
    name: 'Cliffside Finale',
    par: 4,
    oobMinY: -3.2,
    tee: { position: [0, 0, 4.4], yawDeg: 0 },
    cups: [
      {
        id: 'cb-h9-cup',
        position: [0, 0.55, Number((octCenterZ - 0.55).toFixed(2))],
        flagColor: '#a855f7',
      },
    ],
    pieces: [
      {
        id: 'h9-entry',
        kind: 'straight',
        position: [0, 0, 5.2],
        yawDeg: 0,
        length: 4.8,
        width: w,
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
      },
      {
        id: 'h9-summit-ramp',
        kind: 'ramp',
        position: [0, 0, 0.4],
        yawDeg: 0,
        length: 3.2,
        width: w,
        deltaY: 0.55,
        bumperLeft: true,
        bumperRight: true,
      },
      {
        id: 'h9-summit-green',
        kind: 'green_pad',
        position: [0, 0.55, octCenterZ],
        yawDeg: 0,
        shape: 'octagon',
        radius: oct.radius,
        bumperOuter: true,
        openEdges: [1],
      },
    ],
    splines: [],
    polygons: [makeIslandLawn('h9-lawn', 0, -0.8, 7.4, 9.6)],
    obstacles: [
      {
        id: 'h9-pendulum',
        kind: 'pendulum_blocker',
        position: [0, 0, 2.2],
        yawDeg: 0,
        size: [0.46, 0.18, 0.16],
        speed: 1.65,
        amplitude: 0.72,
        material: 'wood_bumper',
      },
      {
        id: 'h9-bank-l',
        kind: 'bumper_block',
        position: [-0.85, 0.55, Number((octCenterZ + 0.35).toFixed(2))],
        yawDeg: 35,
        size: [0.85, 0.15, 0.16],
        material: 'wood_bumper',
      },
      {
        id: 'h9-bank-r',
        kind: 'bumper_block',
        position: [0.85, 0.55, Number((octCenterZ + 0.35).toFixed(2))],
        yawDeg: -35,
        size: [0.85, 0.15, 0.16],
        material: 'wood_bumper',
      },
    ],
    props: [
      ...makeCoastalDecor('h9', 0, -0.8, 7.4, 9.6),
      {
        id: 'h9-pavilion',
        kind: 'clubhouse_pavilion',
        position: [0, -0.06, -8.8],
        yawDeg: 0,
      },
    ],
  };
}

/**
 * First complete built-in 9-hole PuttPutt course: Coastal Breeze.
 * Showcases modular straights/curves/ramps, sculpted mounds, sweeping S-curves,
 * boost pads over water, sand bunkers, and deterministic moving obstacles
 * (windmill, sliding gate, pendulum).
 */
export function createCoastalBreezeCourse(): CourseDefinition {
  return {
    schemaVersion: COURSE_SCHEMA_VERSION,
    id: 'coastal-breeze',
    name: 'Coastal Breeze',
    author: 'PuttPutt',
    description:
      'Sunny 9-hole seaside mini-golf featuring doglegs, twin ridges, a rotating windmill, sweeping S-curve, tidepool boost bridge, and cliffside finale.',
    theme: 'coastal',
    updatedAt: 1734739200000,
    environment: COASTAL_ENV,
    holes: [
      buildHole1(),
      buildHole2(),
      buildHole3(),
      buildHole4(),
      buildHole5(),
      buildHole6(),
      buildHole7(),
      buildHole8(),
      buildHole9(),
    ],
  };
}
