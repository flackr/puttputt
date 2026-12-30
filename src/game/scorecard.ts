import type { BallPattern, StorageLike } from '../core/settings.ts';
import type { ScoringMode } from '../core/types.ts';
import type { PlayerHoleScores } from '../multiplayer/state-sync.ts';

export interface ScorecardPlayerInfo {
  clientId: string;
  alias: string;
  ballColor: string;
  ballPattern?: BallPattern;
  ballSecondaryColor?: string;
  avatarColor: string;
  isLocal: boolean;
}

export interface ScorecardRow {
  rank: number;
  clientId: string;
  alias: string;
  ballColor: string;
  ballPattern?: BallPattern;
  ballSecondaryColor?: string;
  avatarColor: string;
  isLocal: boolean;
  /** Actual putts taken on each hole (used for Par comparison in all modes) */
  strokesByHole: Array<number | null>;
  /**
   * Scored value per hole for the active scoring mode:
   * - `strokes`: actual putts on each hole
   * - `ranked`: competition rank (1, 1, 3…) once the hole is completed across players, or null while pending
   */
  holeScoreByHole: Array<number | null>;
  sunkByHole: boolean[];
  holesFinished: number;
  /** Total actual putts across finished holes */
  totalStrokes: number;
  /** Total score for standings (`totalStrokes` in strokes mode, sum of hole ranks in ranked mode) */
  totalScore: number;
  /** Actual putts relative to par across finished holes (always real putts vs par) */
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
 *
 * In `'ranked'` scoring mode:
 * - Each completed hole awards players their standard competition rank on that
 *   hole based on putts (ties share the same rank and skip the next, e.g. 1, 1, 3).
 * - `totalScore` sums each player's hole ranks (lowest total rank wins).
 * - `relativeToPar` / `relativeLabel` still compare actual putts to par.
 */
export function buildScorecardRows(
  players: readonly ScorecardPlayerInfo[],
  scores: Readonly<Record<string, PlayerHoleScores>>,
  holePars: readonly number[],
  scoringMode: ScoringMode = 'strokes'
): ScorecardRow[] {
  const holeCount = holePars.length;

  const rawRows: ScorecardRow[] = players.map((p) => {
    const entry = scores[p.clientId];
    const strokesByHole: Array<number | null> = [];
    const holeScoreByHole: Array<number | null> = [];
    const sunkByHole: boolean[] = [];
    let totalStrokes = 0;
    let parOfScoredHoles = 0;
    let holesFinished = 0;

    for (let h = 0; h < holeCount; h++) {
      const s = entry?.strokesByHole?.[h];
      const finished = Boolean(entry?.sunkByHole?.[h]);
      if (typeof s === 'number' && s > 0) {
        strokesByHole.push(s);
        holeScoreByHole.push(scoringMode === 'strokes' ? s : null);
        // Only count FINISHED holes toward total strokes and relative-to-par so
        // players currently mid-hole aren't shown as having finished under par!
        if (finished) {
          totalStrokes += s;
          parOfScoredHoles += holePars[h] ?? 3;
        }
      } else {
        strokesByHole.push(null);
        holeScoreByHole.push(null);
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
      ...(p.ballPattern ? { ballPattern: p.ballPattern } : {}),
      ...(p.ballSecondaryColor
        ? { ballSecondaryColor: p.ballSecondaryColor }
        : {}),
      avatarColor: p.avatarColor,
      isLocal: p.isLocal,
      strokesByHole,
      holeScoreByHole,
      sunkByHole,
      holesFinished,
      totalStrokes,
      totalScore: scoringMode === 'strokes' ? totalStrokes : 0,
      relativeToPar,
      relativeLabel:
        totalStrokes === 0 ? '—' : formatRelativePar(relativeToPar),
    };
  });

  if (scoringMode === 'ranked') {
    // Determine the highest hole index where any player has recorded activity,
    // so earlier holes remain ranked even if a late-joining player skipped them.
    let highestActiveHole = -1;
    for (const row of rawRows) {
      for (let h = holeCount - 1; h >= 0; h--) {
        if (row.strokesByHole[h] !== null || row.sunkByHole[h]) {
          if (h > highestActiveHole) highestActiveHole = h;
          break;
        }
      }
    }

    for (let h = 0; h < holeCount; h++) {
      const finishedOnHole: Array<{ row: ScorecardRow; strokes: number }> = [];
      for (const row of rawRows) {
        const s = row.strokesByHole[h];
        if (row.sunkByHole[h] && typeof s === 'number' && s > 0) {
          finishedOnHole.push({ row, strokes: s });
        }
      }
      if (finishedOnHole.length === 0) continue;

      // Lock in hole ranks once all players in the round have finished this hole
      // (or once play has already moved on to a later hole, e.g. late joiner).
      const holeFinalized =
        finishedOnHole.length >= rawRows.length || h < highestActiveHole;
      if (!holeFinalized) continue;

      finishedOnHole.sort((a, b) => a.strokes - b.strokes);
      let prevRank = 1;
      for (let i = 0; i < finishedOnHole.length; i++) {
        const holeRank =
          i > 0 && finishedOnHole[i].strokes === finishedOnHole[i - 1].strokes
            ? prevRank
            : i + 1;
        prevRank = holeRank;
        finishedOnHole[i].row.holeScoreByHole[h] = holeRank;
        finishedOnHole[i].row.totalScore += holeRank;
      }
    }
  }

  rawRows.sort((a, b) => {
    if (scoringMode === 'ranked') {
      const aHas = a.totalScore > 0 ? 1 : 0;
      const bHas = b.totalScore > 0 ? 1 : 0;
      if (aHas !== bHas) return bHas - aHas;
      if (a.totalScore !== b.totalScore) {
        return a.totalScore - b.totalScore;
      }
      if (a.totalStrokes !== b.totalStrokes) {
        return a.totalStrokes - b.totalStrokes;
      }
      if (a.holesFinished !== b.holesFinished) {
        return b.holesFinished - a.holesFinished;
      }
      return a.alias.localeCompare(b.alias);
    }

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

  // Assign standard competition tie ranks (1, 1, 3...)
  for (let i = 0; i < rawRows.length; i++) {
    const isTie =
      i > 0 &&
      (scoringMode === 'ranked'
        ? rawRows[i].totalScore === rawRows[i - 1].totalScore
        : rawRows[i].totalStrokes === rawRows[i - 1].totalStrokes &&
          rawRows[i].relativeToPar === rawRows[i - 1].relativeToPar);
    if (isTie) {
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
