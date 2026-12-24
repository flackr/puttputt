import type {
  HoleDefinition,
  MotionEasingKind,
  MotionKeyframe,
  MotionPath,
} from '../course/schema.ts';
import type { EvaluatedMotionPose } from '../physics/motion-path.ts';

export interface MotionOwnerHandle {
  id: string;
  label: string;
  basePose: EvaluatedMotionPose;
  getMotion: () => MotionPath | undefined;
  setMotion: (m: MotionPath | undefined) => void;
}

/**
 * Resolves any motion-capable entity or group in `hole` by ID so Designer state,
 * Inspector UI, and 3D path gizmos share one unified motion-owner interface.
 */
export function findMotionOwnerInHole(
  hole: HoleDefinition,
  id: string
): MotionOwnerHandle | null {
  const grp = hole.groups?.find((g) => g.id === id);
  if (grp) {
    return {
      id: grp.id,
      label: `📦 ${grp.name}`,
      basePose: {
        position: [...grp.position],
        rotation: [grp.yawDeg ?? 0, grp.pitchDeg ?? 0, grp.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      getMotion: () => grp.motion,
      setMotion: (m) => {
        grp.motion = m;
      },
    };
  }
  const solid = hole.solids?.find((s) => s.id === id);
  if (solid) {
    return {
      id: solid.id,
      label: `🧊 ${solid.shape}`,
      basePose: {
        position: [...solid.position],
        rotation: [solid.yawDeg ?? 0, solid.pitchDeg ?? 0, solid.rollDeg ?? 0],
        scale: [1, 1, 1],
      },
      getMotion: () => solid.motion,
      setMotion: (m) => {
        solid.motion = m;
      },
    };
  }
  const piece = hole.pieces.find((p) => p.id === id);
  if (piece) {
    return {
      id: piece.id,
      label: `🧱 ${piece.kind}`,
      basePose: {
        position: [...piece.position],
        rotation: [piece.yawDeg ?? 0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => piece.motion,
      setMotion: (m) => {
        piece.motion = m;
      },
    };
  }
  const sp = hole.splines.find((s) => s.id === id);
  if (sp && sp.points.length > 0) {
    return {
      id: sp.id,
      label: `〰 Spline`,
      basePose: {
        position: [...sp.points[0].position],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => sp.motion,
      setMotion: (m) => {
        sp.motion = m;
      },
    };
  }
  const poly = hole.polygons.find((p) => p.id === id);
  if (poly) {
    return {
      id: poly.id,
      label: `⬟ ${poly.surface}`,
      basePose: {
        position: [...poly.position],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => poly.motion,
      setMotion: (m) => {
        poly.motion = m;
      },
    };
  }
  const obs = hole.obstacles.find((o) => o.id === id);
  if (obs) {
    return {
      id: obs.id,
      label: `🚧 ${obs.kind}`,
      basePose: {
        position: [...obs.position],
        rotation: [obs.yawDeg ?? 0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => obs.motion,
      setMotion: (m) => {
        obs.motion = m;
      },
    };
  }
  const prop = hole.props.find((p) => p.id === id);
  if (prop) {
    return {
      id: prop.id,
      label: `🌴 ${prop.kind}`,
      basePose: {
        position: [...prop.position],
        rotation: [prop.yawDeg ?? 0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => prop.motion,
      setMotion: (m) => {
        prop.motion = m;
      },
    };
  }
  const bm = hole.bumpers?.find((b) => b.id === id);
  if (bm && bm.points.length > 0) {
    return {
      id: bm.id,
      label: `🪵 Bumper`,
      basePose: {
        position: [...bm.points[0]],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
      getMotion: () => bm.motion,
      setMotion: (m) => {
        bm.motion = m;
      },
    };
  }
  return null;
}

export function listAllMotionOwnersInHole(
  hole: HoleDefinition
): MotionOwnerHandle[] {
  const out: MotionOwnerHandle[] = [];
  const check = (id: string) => {
    const h = findMotionOwnerInHole(hole, id);
    if (h && h.getMotion()) out.push(h);
  };
  for (const g of hole.groups ?? []) check(g.id);
  for (const s of hole.solids ?? []) check(s.id);
  for (const p of hole.pieces) check(p.id);
  for (const sp of hole.splines) check(sp.id);
  for (const poly of hole.polygons) check(poly.id);
  for (const obs of hole.obstacles) check(obs.id);
  for (const pr of hole.props) check(pr.id);
  for (const bm of hole.bumpers ?? []) check(bm.id);
  return out;
}

export function createDefaultMotionPath(basePose: EvaluatedMotionPose): MotionPath {
  const k0: MotionKeyframe = {
    position: [...basePose.position],
    rotation: [...basePose.rotation],
    scale: [1, 1, 1],
    durationSec: 2.0,
    delaySec: 0,
    easing: 'ease-in-out',
  };
  const k1: MotionKeyframe = {
    position: [
      Number((basePose.position[0] + 2.0).toFixed(3)),
      basePose.position[1],
      basePose.position[2],
    ],
    rotation: [...basePose.rotation],
    scale: [1, 1, 1],
    durationSec: 2.0,
    delaySec: 0,
    easing: 'ease-in-out',
  };
  return {
    enabled: true,
    alternate: true,
    phaseSec: 0,
    keyframes: [k0, k1],
  };
}

export const MOTION_EASING_OPTIONS: ReadonlyArray<{
  id: MotionEasingKind;
  label: string;
}> = [
  { id: 'linear', label: 'Linear' },
  { id: 'ease', label: 'Ease' },
  { id: 'ease-in', label: 'Ease In' },
  { id: 'ease-out', label: 'Ease Out' },
  { id: 'ease-in-out', label: 'Ease In-Out' },
];
