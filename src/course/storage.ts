import type { StorageLike } from '../core/settings.ts';
import {
  COURSE_SCHEMA_VERSION,
  resolveFeaturedHoleIndex,
  validateCourseDefinition,
  type CourseDefinition,
  type CourseThemeId,
  type EnvironmentConfig,
  type HoleDefinition,
} from './schema.ts';

const CUSTOM_INDEX_KEY = 'puttputt:courses:v1:index';
const CUSTOM_COURSE_PREFIX = 'puttputt:courses:v1:course:';
const CUSTOM_THUMB_PREFIX = 'puttputt:courses:v1:thumb:';
const DESIGNER_DRAFT_KEY = 'puttputt:designer:v1:draft';

export const COURSE_THEMES: Record<
  CourseThemeId,
  { label: string; env: EnvironmentConfig }
> = {
  coastal: {
    label: 'Coastal Breeze',
    env: {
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
      groundColor: '#2d8a4e',
      weather: 'none',
    },
  },
  alpine: {
    label: 'Alpine Peaks',
    env: {
      skyTopColor: '#1d4ed8',
      skyHorizonColor: '#dbeafe',
      fogColor: '#dbeafe',
      fogNear: 34,
      fogFar: 115,
      sunDirection: [0.55, 0.68, 0.48],
      sunColor: '#fffdf5',
      ambientColor: '#cde2ff',
      waterLevel: -3.2,
      waterColor: '#1e6091',
      terrainColor: '#64748b',
      groundColor: '#e6f0f8',
      weather: 'snow',
    },
  },
  sunset_desert: {
    label: 'Sunset Canyon',
    env: {
      skyTopColor: '#7c2d12',
      skyHorizonColor: '#fdba74',
      fogColor: '#fed7aa',
      fogNear: 32,
      fogFar: 108,
      sunDirection: [0.78, 0.38, 0.51],
      sunColor: '#ffedd5',
      ambientColor: '#fed7aa',
      waterLevel: -4.6,
      waterColor: '#155e75',
      terrainColor: '#9a3412',
      groundColor: '#c26a3a',
      weather: 'none',
    },
  },
  midnight_neon: {
    label: 'Midnight Neon',
    env: {
      skyTopColor: '#090d1f',
      skyHorizonColor: '#1e1b4b',
      fogColor: '#1e1b4b',
      fogNear: 28,
      fogFar: 95,
      sunDirection: [0.45, 0.72, 0.52],
      sunColor: '#c4b5fd',
      ambientColor: '#818cf8',
      waterLevel: -2.2,
      waterColor: '#1e3a8a',
      terrainColor: '#312e81',
      groundColor: '#1e293b',
      weather: 'none',
    },
  },
  custom: {
    label: 'Custom',
    env: {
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
      groundColor: '#2d8a4e',
      weather: 'none',
    },
  },
};

export interface SavedCourseSummary {
  id: string;
  name: string;
  description: string;
  holeCount: number;
  updatedAt: number;
  courseHash?: string;
  thumbnailUrl?: string;
  source: 'custom';
}

export interface CachedCourseThumbnail {
  hash: string;
  dataUrl: string;
}

function getStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
    return globalThis.localStorage;
  }
  return null;
}

/**
 * Creates a clean starter hole applying our course-craft invariants:
 *  - Lush island lawn below fairway (`rough` at `-0.06 m`)
 *  - Clean dead-flat starter fairway with continuous mitered perimeter curbs
 *  - Valid tee & recessed 3D cup ready to playtest immediately
 */
export function createStarterHole(index = 0): HoleDefinition {
  const num = index + 1;
  const uid = `h${num}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    id: uid,
    name: `Hole ${num}`,
    par: 3,
    oobMinY: -3.0,
    tee: { position: [0, 0, 2.5], yawDeg: 0 },
    cups: [
      {
        id: `${uid}-cup`,
        position: [0, 0, -2.5],
        flagColor: '#ef4444',
      },
    ],
    pieces: [
      {
        id: `${uid}-start`,
        kind: 'straight',
        position: [0, 0, 3.2],
        yawDeg: 0,
        length: 6.4,
        width: 2.0,
        surface: 'fairway',
        bumperLeft: true,
        bumperRight: true,
        bumperBack: true,
        bumperFront: true,
      },
    ],
    splines: [],
    polygons: [
      {
        id: `${uid}-island`,
        position: [0, -0.06, 0],
        surface: 'rough',
        thickness: 2.75,
        vertices: [
          { x: -6.5, z: 6.2 },
          { x: -7.2, z: 0.0 },
          { x: -6.5, z: -6.2 },
          { x: 0.0, z: -7.0 },
          { x: 6.5, z: -6.2 },
          { x: 7.2, z: 0.0 },
          { x: 6.5, z: 6.2 },
          { x: 0.0, z: 7.0 },
        ],
      },
    ],
    obstacles: [],
    props: [
      {
        id: `${uid}-palm`,
        kind: 'palm_tree',
        position: [-4.6, -0.06, -3.5],
        yawDeg: 35,
        scale: 1.0,
      },
      {
        id: `${uid}-boulder`,
        kind: 'boulder',
        position: [4.4, -0.06, 3.2],
        yawDeg: 25,
        scale: 0.9,
      },
    ],
  };
}

export function createNewCustomCourse(
  name = 'My Custom Course',
  author = 'Player'
): CourseDefinition {
  const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return {
    schemaVersion: COURSE_SCHEMA_VERSION,
    id,
    name,
    author,
    description: 'Custom mini-golf course built in the PuttPutt 3D Course Designer.',
    theme: 'coastal',
    environment: { ...COURSE_THEMES.coastal.env },
    holes: [createStarterHole(0)],
    updatedAt: Date.now(),
  };
}

/**
 * Computes a fast deterministic 32-bit FNV-1a content hash for Lobby course caching.
 */
export function computeCourseHash(course: CourseDefinition): string {
  const { updatedAt: _ignored, ...canonical } = course;
  void _ignored;
  const str = JSON.stringify(canonical);
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `h${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Bump when visual rendering (lighting, water/lava, rock walls, shaders) changes
 * meaningfully so stale cached custom-course thumbnails automatically refresh the
 * next time the player loads that course's featured hole.
 */
export const CUSTOM_THUMBNAIL_RENDER_VERSION = 2;

/**
 * Computes a deterministic hash strictly of the featured hole, featured hole
 * index, theme, environment, and render version so cached custom course
 * thumbnails are ONLY regenerated when the featured hole's visual output could
 * actually change.
 */
export function computeCourseThumbnailHash(course: CourseDefinition): string {
  const featuredIdx = resolveFeaturedHoleIndex(course);
  const featuredHole = course.holes[featuredIdx] ?? null;
  const str = JSON.stringify({
    renderVersion: CUSTOM_THUMBNAIL_RENDER_VERSION,
    featuredHoleIndex: featuredIdx,
    theme: course.theme,
    environment: course.environment,
    featuredHole,
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `t${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function doesCustomCourseThumbnailNeedUpdate(
  course: CourseDefinition,
  storage?: StorageLike | null
): boolean {
  const cached = loadCustomCourseThumbnail(course.id, storage);
  if (!cached) return true;
  return cached.hash !== computeCourseThumbnailHash(course);
}

export function estimateCoursePayloadBytes(course: CourseDefinition): number {
  return JSON.stringify(course).length;
}

export function cloneCourse(course: CourseDefinition): CourseDefinition {
  return JSON.parse(JSON.stringify(course)) as CourseDefinition;
}

export function serializeCourseJson(course: CourseDefinition): string {
  return JSON.stringify(course, null, 2);
}

export function parseCourseJson(rawText: string): {
  course: CourseDefinition | null;
  errors: string[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      course: null,
      errors: [
        err instanceof Error ? `Invalid JSON: ${err.message}` : 'Invalid JSON',
      ],
    };
  }
  const check = validateCourseDefinition(parsed);
  if (!check.valid) {
    return { course: null, errors: check.errors };
  }
  return { course: parsed as CourseDefinition, errors: [] };
}

export function listSavedCustomCourses(
  storage?: StorageLike | null
): SavedCourseSummary[] {
  const store = getStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(CUSTOM_INDEX_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedCourseSummary =>
        Boolean(item) && typeof item.id === 'string' && typeof item.name === 'string'
    );
  } catch {
    return [];
  }
}

export function loadSavedCustomCourse(
  id: string,
  storage?: StorageLike | null
): CourseDefinition | null {
  const store = getStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(`${CUSTOM_COURSE_PREFIX}${id}`);
    if (!raw) return null;
    const { course } = parseCourseJson(raw);
    return course;
  } catch {
    return null;
  }
}

export function saveCustomCourse(
  course: CourseDefinition,
  storage?: StorageLike | null
): SavedCourseSummary {
  const stamped: CourseDefinition = {
    ...course,
    updatedAt: Date.now(),
  };
  const summary: SavedCourseSummary = {
    id: stamped.id,
    name: stamped.name,
    description:
      stamped.description || `Custom ${stamped.holes.length}-hole course`,
    holeCount: stamped.holes.length,
    updatedAt: stamped.updatedAt,
    courseHash: computeCourseHash(stamped),
    source: 'custom',
  };

  const store = getStorage(storage);
  if (store) {
    try {
      store.setItem(
        `${CUSTOM_COURSE_PREFIX}${stamped.id}`,
        JSON.stringify(stamped)
      );
      const index = listSavedCustomCourses(store).filter(
        (c) => c.id !== stamped.id
      );
      index.unshift(summary);
      store.setItem(CUSTOM_INDEX_KEY, JSON.stringify(index));
    } catch {
      // Ignore storage quota errors
    }
  }
  return summary;
}

export function deleteSavedCustomCourse(
  id: string,
  storage?: StorageLike | null
): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    const index = listSavedCustomCourses(store).filter((c) => c.id !== id);
    store.setItem(CUSTOM_INDEX_KEY, JSON.stringify(index));
    if (typeof localStorage !== 'undefined' && store === localStorage) {
      localStorage.removeItem(`${CUSTOM_COURSE_PREFIX}${id}`);
      localStorage.removeItem(`${CUSTOM_THUMB_PREFIX}${id}`);
    } else {
      store.setItem(`${CUSTOM_COURSE_PREFIX}${id}`, '');
      store.setItem(`${CUSTOM_THUMB_PREFIX}${id}`, '');
    }
  } catch {
    // Ignore storage errors
  }
}

export function saveCustomCourseThumbnail(
  id: string,
  courseHash: string,
  dataUrl: string,
  storage?: StorageLike | null
): void {
  const store = getStorage(storage);
  if (!store || !dataUrl) return;
  try {
    const payload: CachedCourseThumbnail = { hash: courseHash, dataUrl };
    store.setItem(`${CUSTOM_THUMB_PREFIX}${id}`, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadCustomCourseThumbnail(
  id: string,
  storage?: StorageLike | null
): CachedCourseThumbnail | null {
  const store = getStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(`${CUSTOM_THUMB_PREFIX}${id}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedCourseThumbnail>;
    if (
      parsed &&
      typeof parsed.hash === 'string' &&
      typeof parsed.dataUrl === 'string' &&
      parsed.dataUrl.startsWith('data:image/')
    ) {
      return { hash: parsed.hash, dataUrl: parsed.dataUrl };
    }
    return null;
  } catch {
    return null;
  }
}

export function getCustomCourseThumbnailUrl(
  id: string,
  storage?: StorageLike | null
): string | undefined {
  return loadCustomCourseThumbnail(id, storage)?.dataUrl;
}

export function saveDesignerDraft(
  course: CourseDefinition,
  storage?: StorageLike | null
): void {
  const store = getStorage(storage);
  if (!store) return;
  try {
    store.setItem(DESIGNER_DRAFT_KEY, JSON.stringify(course));
  } catch {
    // Ignore storage errors
  }
}

export function loadDesignerDraft(
  storage?: StorageLike | null
): CourseDefinition | null {
  const store = getStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(DESIGNER_DRAFT_KEY);
    if (!raw) return null;
    const { course } = parseCourseJson(raw);
    return course;
  } catch {
    return null;
  }
}
