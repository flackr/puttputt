import type { StorageLike } from '../core/settings.ts';
import type { PlayerHoleScores } from '../multiplayer/state-sync.ts';

export interface ScorecardPlayerInfo {
  clientId: string;
  alias: string;
  ballColor: string;
  avatarColor: string;
  isLocal: boolean;
}

export interface ScorecardRow {
  rank: number;
  clientId: string;
  alias: string;
  ballColor: string;
  avatarColor: string;
  isLocal: boolean;
  strokesByHole: Array<number | null>;
  sunkByHole: boolean[];
  holesFinished: number;
  totalStrokes: number;
  relativeToPar: number;
  relativeLabel: string;
}

export interface CoursePersonalBest {
  courseId: string;
  bestStrokes: number;
  totalPar: number;
  achievedAt: number;
}

const PERSONAL_BEST_KEY = 'puttputt:personal-bests:v1';

export function getStrokeCap(par: number, maxStrokesOverPar = 5): number {
  return Math.max(1, par) + Math.max(1, maxStrokesOverPar);
}

export function formatRelativePar(delta: number): string {
  if (delta === 0) return 'E';
  return delta > 0 ? `+${delta}` : `${delta}`;
}

export function getScoreCallout(
  strokes: number,
  par: number,
  hitCap = false
): string {
  if (hitCap) return 'Stroke Limit';
  if (strokes === 1) return 'Hole-in-One!';
  const diff = strokes - par;
  if (diff <= -3) return 'Albatross!';
  if (diff === -2) return 'Eagle!';
  if (diff === -1) return 'Birdie!';
  if (diff === 0) return 'Par';
  if (diff === 1) return 'Bogey';
  if (diff === 2) return 'Double Bogey';
  return `+${diff}`;
}

/**
 * Computes sorted standings rows across all players and course holes.
 */
export function buildScorecardRows(
  players: readonly ScorecardPlayerInfo[],
  scores: Readonly<Record<string, PlayerHoleScores>>,
  holePars: readonly number[]
): ScorecardRow[] {
  const holeCount = holePars.length;

  const rawRows: ScorecardRow[] = players.map((p) => {
    const entry = scores[p.clientId];
    const strokesByHole: Array<number | null> = [];
    const sunkByHole: boolean[] = [];
    let totalStrokes = 0;
    let parOfScoredHoles = 0;
    let holesFinished = 0;

    for (let h = 0; h < holeCount; h++) {
      const s = entry?.strokesByHole?.[h];
      const finished = Boolean(entry?.sunkByHole?.[h]);
      if (typeof s === 'number' && s > 0) {
        strokesByHole.push(s);
        // Only count FINISHED holes toward total score and relative-to-par so
        // players currently mid-hole aren't shown as having finished under par!
        if (finished) {
          totalStrokes += s;
          parOfScoredHoles += holePars[h] ?? 3;
        }
      } else {
        strokesByHole.push(null);
      }
      sunkByHole.push(finished);
      if (finished) holesFinished++;
    }

    const relativeToPar = totalStrokes - parOfScoredHoles;
    return {
      rank: 1,
      clientId: p.clientId,
      alias: p.alias,
      ballColor: p.ballColor,
      avatarColor: p.avatarColor,
      isLocal: p.isLocal,
      strokesByHole,
      sunkByHole,
      holesFinished,
      totalStrokes,
      relativeToPar,
      relativeLabel:
        totalStrokes === 0 ? '—' : formatRelativePar(relativeToPar),
    };
  });

  rawRows.sort((a, b) => {
    // Players with recorded strokes sort ahead of unscored players
    const aHas = a.totalStrokes > 0 ? 1 : 0;
    const bHas = b.totalStrokes > 0 ? 1 : 0;
    if (aHas !== bHas) return bHas - aHas;
    if (a.relativeToPar !== b.relativeToPar) {
      return a.relativeToPar - b.relativeToPar;
    }
    if (a.totalStrokes !== b.totalStrokes) {
      return a.totalStrokes - b.totalStrokes;
    }
    if (a.holesFinished !== b.holesFinished) {
      return b.holesFinished - a.holesFinished;
    }
    return a.alias.localeCompare(b.alias);
  });

  // Assign standard golf tie ranks (1, 1, 3...)
  for (let i = 0; i < rawRows.length; i++) {
    if (
      i > 0 &&
      rawRows[i].totalStrokes === rawRows[i - 1].totalStrokes &&
      rawRows[i].relativeToPar === rawRows[i - 1].relativeToPar
    ) {
      rawRows[i].rank = rawRows[i - 1].rank;
    } else {
      rawRows[i].rank = i + 1;
    }
  }

  return rawRows;
}

function getStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
    return globalThis.localStorage;
  }
  return null;
}

export function loadAllPersonalBests(
  storage?: StorageLike | null
): Record<string, CoursePersonalBest> {
  const store = getStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(PERSONAL_BEST_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, CoursePersonalBest>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function loadPersonalBest(
  courseId: string,
  storage?: StorageLike | null
): CoursePersonalBest | null {
  return loadAllPersonalBests(storage)[courseId] ?? null;
}

/**
 * Records a completed round score and returns `{ isNewBest, best }`.
 */
export function recordPersonalBest(
  courseId: string,
  totalStrokes: number,
  totalPar: number,
  storage?: StorageLike | null
): { isNewBest: boolean; best: CoursePersonalBest } {
  const all = loadAllPersonalBests(storage);
  const existing = all[courseId];
  const isNewBest = !existing || totalStrokes < existing.bestStrokes;
  const best: CoursePersonalBest = isNewBest
    ? {
        courseId,
        bestStrokes: totalStrokes,
        totalPar,
        achievedAt: Date.now(),
      }
    : existing;

  if (isNewBest) {
    all[courseId] = best;
    const store = getStorage(storage);
    if (store) {
      try {
        store.setItem(PERSONAL_BEST_KEY, JSON.stringify(all));
      } catch {
        // Ignore quota/privacy storage errors
      }
    }
  }

  return { isNewBest, best };
}
