import { COURSE_SCHEMA_VERSION, type CourseDefinition } from '../schema.ts';

/**
 * The First Environment: PuttPutt 3D Clubhouse & Practice Putting Green.
 *
 * Compiled through the exact same CourseDefinition -> mesh + collider pipeline
 * as playable courses so players can gather, hang out with spatial voice,
 * interact with the Clubhouse Board, and practice putting across 3 cups,
 * a banked curve, a sculpted green mound, and a short ramp.
 */
export function createClubhouseCourse(): CourseDefinition {
  return {
    schemaVersion: COURSE_SCHEMA_VERSION,
    id: 'clubhouse-island',
    name: 'Coastal Clubhouse',
    author: 'PuttPutt',
    description:
      'Sunny coastal clubhouse terrace with a 3-cup practice putting green, banked spline path, and scenic lookout.',
    theme: 'coastal',
    updatedAt: 1734652800000,
    environment: {
      skyTopColor: '#2c93db',
      skyHorizonColor: '#cceeff',
      fogColor: '#cdeeff',
      fogNear: 28,
      fogFar: 95,
      sunDirection: [0.68, 0.52, 0.52],
      sunColor: '#fff6e0',
      ambientColor: '#9dd5f7',
      waterLevel: -2.2,
      waterColor: '#2596be',
      terrainColor: '#8d6e52',
    },
    holes: [
      {
        id: 'clubhouse-green',
        name: 'Clubhouse Practice Green',
        par: 2,
        oobMinY: -3.0,
        tee: {
          position: [0, 0.0, 4.4],
          yawDeg: 0,
        },
        cups: [
          {
            id: 'practice-cup-short',
            position: [0, 0.0, 0.2],
            label: 'Short Putt',
            flagColor: '#ef4444',
          },
          {
            id: 'practice-cup-bank',
            position: [4.68, 0.18, -1.35],
            label: 'Curved Lane',
            flagColor: '#f59e0b',
          },
          {
            id: 'practice-cup-ramp',
            position: [-3.9, 0.45, -2.55],
            label: 'Ramp Challenge',
            flagColor: '#3b82f6',
          },
        ],
        // Modular pieces: ramp auto-joined onto the northwest polygon wall via resolveHoleJunctions,
        // leading straight into an open-entry octagon upper green
        pieces: [
          {
            id: 'ramp-approach',
            kind: 'ramp',
            position: [-3.9, 0.0, 1.4],
            yawDeg: 0,
            length: 2.6,
            width: 1.44,
            deltaY: 0.45,
            thickness: 0.35,
            surface: 'fairway',
            bumperLeft: true,
            bumperRight: true,
            bumperBack: false,
            bumperFront: false,
          },
          {
            id: 'ramp-top-green',
            kind: 'green_pad',
            position: [-3.9, 0.45, -2.938],
            yawDeg: 0,
            shape: 'octagon',
            radius: 1.881,
            thickness: 0.35,
            surface: 'fairway',
            bumperOuter: true,
            // Edge 1 of octagon sits along +Z (south), matching the exact top of ramp-approach!
            openEdges: [1],
          },
        ],
        // Smooth curved spline auto-joined onto the right wall of central-practice-green (x = 2.4)
        // via resolveHoleJunctions (auto-cuts doorway curbs/skirts & blends elevation seamlessly!)
        splines: [
          {
            id: 'clubhouse-curved-lane',
            surface: 'fairway',
            bumperMaterial: 'wood_bumper',
            samplesPerSegment: 14,
            thickness: 0.35,
            startCapBumper: false,
            endCapBumper: true,
            points: [
              {
                position: [2.4, 0.0, 1.55],
                width: 1.5,
                bankDeg: 0,
                leftBumper: true,
                rightBumper: true,
              },
              {
                position: [4.25, 0.05, 1.55],
                width: 1.58,
                bankDeg: 0,
                leftBumper: true,
                rightBumper: true,
              },
              {
                position: [5.15, 0.12, -0.05],
                width: 1.74,
                bankDeg: 0,
                leftBumper: true,
                rightBumper: true,
              },
              {
                position: [4.62, 0.18, -1.92],
                width: 1.92,
                bankDeg: 0,
                leftBumper: true,
                rightBumper: true,
              },
            ],
          },
        ],
        // Unified island rock lawn + clean continuous central putting green polygon
        // (uses curved edges, per-edge wall/skirt heights, and automatic junction cutouts!)
        polygons: [
          {
            id: 'island-lawn',
            position: [0, -0.05, 0],
            surface: 'rough',
            thickness: 2.75,
            vertices: [
              { x: -9.8, z: 7.4, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: -11.4, z: 1.2, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: -9.6, z: -6.8, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: -3.2, z: -9.6, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: 4.8, z: -9.2, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: 10.6, z: -4.2, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: 10.8, z: 3.4, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: 6.4, z: 8.6, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
              { x: -2.6, z: 9.2, wallHeightToNext: 0, skirtHeightToNext: 2.75 },
            ],
          },
          {
            id: 'central-practice-green',
            position: [0, 0.0, 0],
            surface: 'fairway',
            thickness: 0.35,
            // Continuous perimeter with curved northern arc; resolveHoleJunctions automatically
            // opens the exact doorways for both ramp-approach (z=1.4) and clubhouse-curved-lane (x=2.4)!
            vertices: [
              { x: -2.4, z: 5.4, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              { x: -2.4, z: 3.1, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              { x: -4.62, z: 3.1, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              { x: -4.62, z: 1.4, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              { x: -3.18, z: 1.4, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              {
                x: -2.4,
                z: 0.9,
                wallHeightToNext: 0.12,
                skirtHeightToNext: 0.35,
                curveControl: [-2.55, -1.1],
              },
              {
                x: -1.6,
                z: -2.0,
                wallHeightToNext: 0.12,
                skirtHeightToNext: 0.35,
                curveControl: [0.0, -2.65],
              },
              {
                x: 1.7,
                z: -1.85,
                wallHeightToNext: 0.12,
                skirtHeightToNext: 0.35,
                curveControl: [2.45, -0.9],
              },
              { x: 2.4, z: 0.4, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
              { x: 2.4, z: 5.4, wallHeightToNext: 0.12, skirtHeightToNext: 0.35 },
            ],
          },
        ],
        // Hole-wide elevation sculpting on our regular alternating-diagonal grid:
        // One bold, clearly readable dome hill off to the right — leaves the main
        // tee-to-short-cup straight putting lane cleanly dead-flat!
        elevationNodes: [
          {
            x: 1.25,
            z: 1.5,
            radius: 1.05,
            deltaY: 0.24,
            falloff: 'smoothstep',
          },
        ],
        obstacles: [
          {
            id: 'practice-bank-block',
            kind: 'bumper_block',
            position: [-0.9, 0.0, 2.3],
            yawDeg: 28,
            size: [1.1, 0.15, 0.16],
            material: 'wood_bumper',
          },
          {
            id: 'practice-pillar',
            kind: 'bumper_cylinder',
            position: [1.15, 0.0, 0.2],
            yawDeg: 0,
            radius: 0.22,
            height: 0.24,
            material: 'stone',
          },
        ],
        props: [
          {
            id: 'main-pavilion',
            kind: 'clubhouse_pavilion',
            position: [0, -0.05, -6.2],
            yawDeg: 0,
          },
          {
            id: 'clubhouse-board',
            kind: 'signboard',
            position: [0, -0.02, -4.15],
            yawDeg: 0,
            label: 'Clubhouse Board',
          },
          {
            id: 'ball-dispenser',
            kind: 'ball_dispenser',
            position: [2.95, -0.02, 4.6],
            yawDeg: -22,
          },
          // Warm lanterns flanking the clubhouse & green
          { id: 'lantern-l', kind: 'lantern', position: [-3.5, -0.05, -4.1] },
          { id: 'lantern-r', kind: 'lantern', position: [3.5, -0.05, -4.1] },
          { id: 'lantern-tee', kind: 'lantern', position: [-3.1, -0.05, 5.2] },
          // Cozy benches
          {
            id: 'bench-left',
            kind: 'bench',
            position: [-5.4, -0.05, 3.6],
            yawDeg: 55,
          },
          {
            id: 'bench-right',
            kind: 'bench',
            position: [5.6, -0.05, 3.2],
            yawDeg: -50,
          },
          // Coastal palms & pines around perimeter
          {
            id: 'palm-1',
            kind: 'palm_tree',
            position: [-8.2, -0.05, -4.6],
            yawDeg: 30,
            scale: 1.15,
          },
          {
            id: 'palm-2',
            kind: 'palm_tree',
            position: [7.8, -0.05, -4.4],
            yawDeg: 140,
            scale: 1.05,
          },
          {
            id: 'palm-3',
            kind: 'palm_tree',
            position: [8.4, -0.05, 2.2],
            yawDeg: -60,
            scale: 0.95,
          },
          {
            id: 'pine-1',
            kind: 'pine_tree',
            position: [-8.4, -0.05, 3.4],
            scale: 1.1,
          },
          {
            id: 'pine-2',
            kind: 'pine_tree',
            position: [-6.8, -0.05, -6.5],
            scale: 0.92,
          },
          {
            id: 'pine-3',
            kind: 'pine_tree',
            position: [6.5, -0.05, -6.8],
            scale: 1.0,
          },
          // Boulders & flowers
          {
            id: 'boulder-1',
            kind: 'boulder',
            position: [-7.4, -0.05, 5.4],
            yawDeg: 20,
            scale: 1.15,
          },
          {
            id: 'boulder-2',
            kind: 'boulder',
            position: [7.4, -0.05, 5.1],
            yawDeg: 85,
            scale: 0.95,
          },
          {
            id: 'boulder-3',
            kind: 'boulder',
            position: [6.8, -0.05, -1.6],
            yawDeg: 120,
            scale: 0.85,
          },
          {
            id: 'fence-back-l',
            kind: 'wooden_fence',
            position: [-5.8, -0.05, 7.2],
            yawDeg: 16,
          },
          {
            id: 'fence-back-r',
            kind: 'wooden_fence',
            position: [5.4, -0.05, 7.2],
            yawDeg: -18,
          },
          {
            id: 'flowers-1',
            kind: 'flower_cluster',
            position: [-4.4, -0.05, -4.4],
            color: '#fbbf24',
          },
          {
            id: 'flowers-2',
            kind: 'flower_cluster',
            position: [4.5, -0.05, -4.2],
            color: '#f472b6',
          },
          {
            id: 'flowers-3',
            kind: 'flower_cluster',
            position: [3.2, -0.05, 5.4],
            color: '#fb923c',
          },
        ],
      },
    ],
  };
}
