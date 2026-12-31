import {
  BALL_COLOR_PRESETS,
  type BallPattern,
} from '../core/settings.ts';
import type { LobbyAvatarConfig } from '../multiplayer/lobby-types.ts';
import type { AiSkillTierId } from './types.ts';

export type BotSkillTier = AiSkillTierId;

export interface BotPlayerSpec {
  id: string;
  skill: BotSkillTier;
  alias: string;
  ballColor: string;
  ballPattern?: BallPattern;
  ballSecondaryColor?: string;
  avatarColor: string;
}

export const BOT_ID_PREFIX = 'bot-';
export const MAX_PLAYERS_WITH_BOTS = 8;

const SKILL_BASE_NAME: Record<BotSkillTier, string> = {
  beginner: 'GreenBot',
  average: 'ParBot',
  pro: 'ProBot',
};

const SKILL_LABEL: Record<BotSkillTier, string> = {
  beginner: 'Beginner',
  average: 'Average',
  pro: 'Pro',
};

const EXTRA_BOT_COLORS = [
  '#14b8a6', // teal
  '#f43f5e', // rose
  '#eab308', // gold
  '#6366f1', // indigo
  '#84cc16', // lime
  '#06b6d4', // cyan
  '#d946ef', // fuchsia
  '#f97316', // orange
];

export function isBotClientId(clientId: string | null | undefined): boolean {
  return typeof clientId === 'string' && clientId.startsWith(BOT_ID_PREFIX);
}

export function getBotSkillLabel(skill: BotSkillTier): string {
  return SKILL_LABEL[skill];
}

export function getBotBaseName(skill: BotSkillTier): string {
  return SKILL_BASE_NAME[skill];
}

/**
 * Returns a stylized Lobby parametric 3D avatar config for each AI bot tier.
 * Leaves `headColor: null` so each bot inherits its unique `avatarColor`.
 */
export function createBotLobbyAvatarConfig(
  skill: BotSkillTier
): LobbyAvatarConfig {
  if (skill === 'beginner') {
    return {
      type: 'parametric',
      version: 1,
      headShape: 'square',
      headColor: null,
      eyes: 'wide',
      mouth: 'smile',
      eyebrows: 'raised',
      glasses: 'none',
      hat: 'beanie',
      hatColor: '#f8fafc',
      shoulders: 'hoodie',
    };
  }
  if (skill === 'pro') {
    return {
      type: 'parametric',
      version: 1,
      headShape: 'square',
      headColor: null,
      eyes: 'dots',
      mouth: 'smile',
      eyebrows: 'flat',
      glasses: 'sunglasses',
      glassesColor: '#1f2937',
      hat: 'cap',
      hatColor: '#1f2937',
      shoulders: 'collared',
    };
  }
  return {
    type: 'parametric',
    version: 1,
    headShape: 'square',
    headColor: null,
    eyes: 'dots',
    mouth: 'simple',
    eyebrows: 'arched',
    glasses: 'round',
    glassesColor: '#1f2937',
    hat: 'cap',
    hatColor: '#f8fafc',
    shoulders: 'collared',
  };
}

function normalizeHex(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (m) return `#${m[1].toLowerCase()}`;
  const m3 = /^#?([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(hex.trim());
  if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`.toLowerCase();
  return '#ffffff';
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHex(hex);
  return [
    parseInt(norm.slice(1, 3), 16),
    parseInt(norm.slice(3, 5), 16),
    parseInt(norm.slice(5, 7), 16),
  ];
}

function colorDistance(aHex: string, bHex: string): number {
  const [r1, g1, b1] = hexToRgb(aHex);
  const [r2, g2, b2] = hexToRgb(bHex);
  // Weighted RGB distance (simple perceptual approximation)
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11);
}

/**
 * Picks a distinct ball color hex not currently used by any human or bot in the
 * room. Prefers colorful presets over Classic White first, then maximizes
 * perceptual color distance from all `usedColors`.
 */
export function pickUniqueBotBallColor(
  usedColors: readonly string[],
  preferredIndex = 0
): string {
  const usedNorm = usedColors.map(normalizeHex);
  const usedSet = new Set(usedNorm);

  // Put colorful presets before white so bots stand out cleanly against default white balls
  const presetHexes = [
    ...BALL_COLOR_PRESETS.filter((p) => normalizeHex(p.hex) !== '#ffffff').map(
      (p) => normalizeHex(p.hex)
    ),
    ...EXTRA_BOT_COLORS.map(normalizeHex),
    '#ffffff',
  ];

  const rotated = [
    ...presetHexes.slice(preferredIndex % presetHexes.length),
    ...presetHexes.slice(0, preferredIndex % presetHexes.length),
  ];

  // First pass: pick an unused color that is perceptually distinct (distance >= 36) from every used color
  let bestCandidate = rotated[0];
  let bestMinDist = -1;
  for (const cand of rotated) {
    if (usedSet.has(cand)) continue;
    let minDist = Infinity;
    for (const u of usedNorm) {
      const d = colorDistance(cand, u);
      if (d < minDist) minDist = d;
    }
    if (minDist >= 42) {
      return cand;
    }
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestCandidate = cand;
    }
  }

  return bestCandidate;
}

/**
 * Assigns clean skill-based names to a bot roster:
 *  - Single bot of a tier -> `GreenBot`, `ParBot`, `ProBot`
 *  - Multiple bots of the same tier -> `GreenBot1`, `GreenBot2`, ...
 */
export function assignBotAliases(bots: readonly BotPlayerSpec[]): BotPlayerSpec[] {
  const counts: Record<BotSkillTier, number> = {
    beginner: 0,
    average: 0,
    pro: 0,
  };
  for (const b of bots) {
    counts[b.skill]++;
  }
  const seen: Record<BotSkillTier, number> = {
    beginner: 0,
    average: 0,
    pro: 0,
  };
  return bots.map((b) => {
    seen[b.skill]++;
    const base = SKILL_BASE_NAME[b.skill];
    const alias = counts[b.skill] > 1 ? `${base}${seen[b.skill]}` : base;
    return alias === b.alias ? b : { ...b, alias };
  });
}

let botSeqCounter = 0;

/**
 * Creates a new `BotPlayerSpec` with a unique ID and unused ball/avatar color.
 */
export function createBotPlayerSpec(
  skill: BotSkillTier,
  existingBots: readonly BotPlayerSpec[],
  otherUsedBallColors: readonly string[],
  idSeed?: number
): BotPlayerSpec {
  const allUsed = [
    ...otherUsedBallColors,
    ...existingBots.map((b) => b.ballColor),
  ];
  const colorOffset =
    skill === 'beginner' ? 5 : skill === 'average' ? 4 : 1;
  const ballColor = pickUniqueBotBallColor(
    allUsed,
    colorOffset + existingBots.length
  );
  const seq = ++botSeqCounter;
  const stamp = idSeed ?? Date.now();
  const id = `${BOT_ID_PREFIX}${skill}-${stamp.toString(36)}-${seq}`;
  return {
    id,
    skill,
    alias: SKILL_BASE_NAME[skill],
    ballColor,
    avatarColor: ballColor,
  };
}

/**
 * Reconciles bot ball colors whenever a human player changes their ball color
 * so no bot shares an identical (or near-identical) ball design with a human.
 */
export function reconcileBotBallColors(
  bots: readonly BotPlayerSpec[],
  humanBallColors: readonly string[]
): { bots: BotPlayerSpec[]; changed: boolean } {
  const humanNorm = humanBallColors.map(normalizeHex);
  const used: string[] = [...humanNorm];
  let changed = false;
  const next: BotPlayerSpec[] = [];

  for (let i = 0; i < bots.length; i++) {
    const bot = bots[i];
    const norm = normalizeHex(bot.ballColor);
    const collides = used.some((u) => colorDistance(u, norm) < 22);
    if (collides) {
      const fresh = pickUniqueBotBallColor(used, i + 1);
      used.push(fresh);
      changed = true;
      next.push({ ...bot, ballColor: fresh, avatarColor: fresh });
    } else {
      used.push(norm);
      next.push(bot);
    }
  }

  return { bots: changed ? next : [...bots], changed };
}
