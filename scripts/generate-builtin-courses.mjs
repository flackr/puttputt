import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_COURSES_DIR = path.join(REPO_ROOT, 'courses');
export const DEFAULT_SCREENSHOTS_DIR = path.join(
  REPO_ROOT,
  'public',
  'course-screenshots'
);
export const DEFAULT_OUT_FILE = path.join(
  REPO_ROOT,
  'src',
  'course',
  'builtin',
  'generated-courses.ts'
);

const CATEGORIES = ['official', 'featured'];

function readAndNormalizeCourseFile(fullPath, displayName, fallbackPrefix) {
  const rawText = fs.readFileSync(fullPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON in built-in course file "${displayName}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.holes) ||
    parsed.holes.length === 0
  ) {
    throw new Error(
      `Built-in course file "${displayName}" must be a CourseDefinition JSON object with at least one hole.`
    );
  }

  const baseName = path.basename(fullPath);
  const fallbackId = baseName
    .replace(/\.puttputt\.json$/i, '')
    .replace(/\.json$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const courseId =
    typeof parsed.id === 'string' && parsed.id.trim().length > 0
      ? parsed.id.trim()
      : fallbackId || fallbackPrefix;

  return {
    ...parsed,
    id: courseId,
    name:
      typeof parsed.name === 'string' && parsed.name.trim().length > 0
        ? parsed.name.trim()
        : courseId,
  };
}

/**
 * Auto-discovers built-in course JSON files from:
 *  - `<coursesDir>/clubhouse.puttputt.json` (or `clubhouse.json`) -> `GENERATED_CLUBHOUSE_COURSE`
 *  - `<coursesDir>/official/*.json` -> `category: 'official'`
 *  - `<coursesDir>/featured/*.json` -> `category: 'featured'`
 *
 * Generates a deterministic TypeScript module imported by `src/course/builtin/catalog.ts`
 * so zero built-in course geometry needs to be hardcoded in TypeScript source.
 */
export function generateBuiltinCourses(options = {}) {
  const coursesDir = options.coursesDir ?? DEFAULT_COURSES_DIR;
  const screenshotsDir = options.screenshotsDir ?? DEFAULT_SCREENSHOTS_DIR;
  const outFile = options.outFile ?? DEFAULT_OUT_FILE;

  let screenshotManifest = {};
  const manifestPath = path.join(screenshotsDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        screenshotManifest = parsed;
      }
    } catch {
      // Ignore malformed screenshot manifest
    }
  }

  const discoveredFiles = [];
  const entries = [];
  const seenIds = new Set();

  // 1. Specifically load the editable Clubhouse JSON file if present
  let clubhouseCourse = null;
  const clubhouseCandidates = [
    path.join(coursesDir, 'clubhouse.puttputt.json'),
    path.join(coursesDir, 'clubhouse.json'),
  ];
  for (const candidate of clubhouseCandidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      discoveredFiles.push(candidate);
      clubhouseCourse = readAndNormalizeCourseFile(
        candidate,
        path.relative(coursesDir, candidate),
        'clubhouse-island'
      );
      seenIds.add(clubhouseCourse.id);
      break;
    }
  }

  // 2. Auto-discover all *.json courses inside courses/official/ and courses/featured/
  const countsByCategory = { official: 0, featured: 0 };

  for (const category of CATEGORIES) {
    const catDir = path.join(coursesDir, category);
    if (!fs.existsSync(catDir) || !fs.statSync(catDir).isDirectory()) continue;

    const fileNames = fs
      .readdirSync(catDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of fileNames) {
      const fullPath = path.join(catDir, fileName);
      const relLabel = `${category}/${fileName}`;
      discoveredFiles.push(fullPath);

      const normalized = readAndNormalizeCourseFile(
        fullPath,
        relLabel,
        `${category}-${entries.length + 1}`
      );

      if (seenIds.has(normalized.id)) {
        throw new Error(
          `Duplicate built-in course id "${normalized.id}" found in "${relLabel}".`
        );
      }
      seenIds.add(normalized.id);
      countsByCategory[category]++;
      const shotEntry = screenshotManifest[normalized.id];
      const shotFile =
        shotEntry && typeof shotEntry.file === 'string'
          ? shotEntry.file
          : `${normalized.id}.jpg`;
      const shotVer =
        shotEntry && typeof shotEntry.hash === 'string'
          ? `?v=${shotEntry.hash.slice(0, 8)}`
          : '';
      entries.push({
        category,
        thumbnailUrl: `./course-screenshots/${shotFile}${shotVer}`,
        course: normalized,
      });
    }
  }

  const serializedClubhouse = clubhouseCourse
    ? JSON.stringify(clubhouseCourse, null, 2)
    : 'null';
  const serializedEntries =
    entries.length === 0 ? '[]' : JSON.stringify(entries, null, 2);

  const output = `// AUTO-GENERATED by scripts/generate-builtin-courses.mjs — do not edit directly.
// Edit courses/clubhouse.puttputt.json or drop *.puttputt.json files into
// courses/official/ or courses/featured/ to register courses automatically.
import type { CourseDefinition } from '../schema.ts';

export type BuiltinCourseCategory = 'official' | 'featured';

export interface GeneratedBuiltinCourseEntry {
  category: BuiltinCourseCategory;
  thumbnailUrl?: string;
  course: CourseDefinition;
}

export const GENERATED_CLUBHOUSE_COURSE: CourseDefinition | null = ${serializedClubhouse};

export const GENERATED_BUILTIN_COURSES: readonly GeneratedBuiltinCourseEntry[] = ${serializedEntries};
`;

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const existing = fs.existsSync(outFile)
    ? fs.readFileSync(outFile, 'utf8')
    : null;
  if (existing !== output) {
    fs.writeFileSync(outFile, output, 'utf8');
  }

  return {
    coursesDir,
    outFile,
    files: discoveredFiles,
    hasClubhouse: clubhouseCourse !== null,
    count: entries.length,
    countsByCategory,
  };
}

// Run automatically when invoked directly from CLI (`node scripts/generate-builtin-courses.mjs`)
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const result = generateBuiltinCourses();
  const parts = [];
  if (result.hasClubhouse) parts.push('clubhouse');
  parts.push(`${result.countsByCategory.official} official`);
  parts.push(`${result.countsByCategory.featured} featured`);
  console.log(`[builtin-courses] Synced ${parts.join(', ')} from courses/.`);
}
