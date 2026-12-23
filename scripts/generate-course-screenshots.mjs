#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundleViewer, renderCourseToFile } from './render-course.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_COURSES_DIR = path.join(REPO_ROOT, 'courses');
export const DEFAULT_SCREENSHOTS_DIR = path.join(
  REPO_ROOT,
  'public',
  'course-screenshots'
);
export const SCREENSHOT_MANIFEST_NAME = 'manifest.json';
export const SCREENSHOT_WIDTH = 640;
export const SCREENSHOT_HEIGHT = 400;

const PLAYABLE_CATEGORIES = ['official', 'featured'];

/**
 * Computes a deterministic SHA-256 content hash of the featured hole, featured
 * hole index, theme, and environment so screenshots only regenerate when the
 * featured hole's rendered scene actually changes.
 */
export function computeCourseScreenshotHash(course) {
  const holes = Array.isArray(course.holes) ? course.holes : [];
  const rawIdx = course.featuredHoleIndex;
  const featuredHoleIndex =
    typeof rawIdx === 'number' &&
    Number.isInteger(rawIdx) &&
    rawIdx >= 0 &&
    rawIdx < holes.length
      ? rawIdx
      : 0;
  const payload = {
    featuredHoleIndex,
    theme: course.theme ?? null,
    environment: course.environment ?? null,
    featuredHole: holes[featuredHoleIndex] ?? null,
  };
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

export function discoverPlayableBuiltinCourses(
  coursesDir = DEFAULT_COURSES_DIR
) {
  const discovered = [];
  const seenIds = new Set();

  for (const category of PLAYABLE_CATEGORIES) {
    const catDir = path.join(coursesDir, category);
    if (!fs.existsSync(catDir) || !fs.statSync(catDir).isDirectory()) continue;

    const fileNames = fs
      .readdirSync(catDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fileName of fileNames) {
      const fullPath = path.join(catDir, fileName);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const parsed = JSON.parse(raw);
      const baseName = path.basename(fullPath);
      const fallbackId = baseName
        .replace(/\.puttputt\.json$/i, '')
        .replace(/\.json$/i, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const id =
        typeof parsed.id === 'string' && parsed.id.trim().length > 0
          ? parsed.id.trim()
          : fallbackId;
      if (seenIds.has(id)) {
        throw new Error(
          `Duplicate built-in course id "${id}" found in "${category}/${fileName}".`
        );
      }
      seenIds.add(id);
      discovered.push({
        id,
        name:
          typeof parsed.name === 'string' && parsed.name.trim().length > 0
            ? parsed.name.trim()
            : id,
        category,
        filePath: fullPath,
        course: parsed,
        hash: computeCourseScreenshotHash(parsed),
      });
    }
  }

  return discovered;
}

export function readScreenshotManifest(
  screenshotsDir = DEFAULT_SCREENSHOTS_DIR
) {
  const manifestPath = path.join(screenshotsDir, SCREENSHOT_MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore malformed manifest; caller will regenerate
  }
  return {};
}

export function getScreenshotFileName(courseId) {
  return `${courseId}.jpg`;
}

/**
 * Verifies that every playable built-in course (`official/` & `featured/`) has a
 * non-empty screenshot file present in `screenshotsDir`. Throws an Error listing
 * any missing courses so `npm run build` fails fast until `npm run screenshots` is run.
 */
export function verifyBuiltinCourseScreenshots(options = {}) {
  const coursesDir = options.coursesDir ?? DEFAULT_COURSES_DIR;
  const screenshotsDir = options.screenshotsDir ?? DEFAULT_SCREENSHOTS_DIR;

  const courses = discoverPlayableBuiltinCourses(coursesDir);
  const manifest = readScreenshotManifest(screenshotsDir);
  const missing = [];
  const stale = [];

  for (const item of courses) {
    const expectedFile = manifest[item.id]?.file || getScreenshotFileName(item.id);
    const fullImgPath = path.join(screenshotsDir, expectedFile);
    if (
      !fs.existsSync(fullImgPath) ||
      !fs.statSync(fullImgPath).isFile() ||
      fs.statSync(fullImgPath).size === 0
    ) {
      missing.push({ id: item.id, name: item.name, file: expectedFile });
    } else if (manifest[item.id]?.hash && manifest[item.id].hash !== item.hash) {
      stale.push({ id: item.id, name: item.name, file: expectedFile });
    }
  }

  if (missing.length > 0) {
    const list = missing
      .map((m) => `  - ${m.id} (${m.name}) -> expected ${path.relative(REPO_ROOT, path.join(screenshotsDir, m.file))}`)
      .join('\n');
    throw new Error(
      `Missing built-in course screenshot(s):\n${list}\nRun "npm run screenshots" to generate them before building.`
    );
  }

  return { courses, missing, stale };
}

/**
 * Incrementally generates featured-hole screenshots for built-in playable courses.
 * Only renders a course when its screenshot is missing, empty, or its track hash
 * changed since the last screenshot (unless `force: true`).
 */
export async function generateBuiltinCourseScreenshots(options = {}) {
  const coursesDir = options.coursesDir ?? DEFAULT_COURSES_DIR;
  const screenshotsDir = options.screenshotsDir ?? DEFAULT_SCREENSHOTS_DIR;
  const force = Boolean(options.force);
  const width = options.width ?? SCREENSHOT_WIDTH;
  const height = options.height ?? SCREENSHOT_HEIGHT;
  const chromePath = options.chromePath ?? process.env.CHROME_PATH ?? null;
  const renderFn = options.renderCourse ?? renderCourseToFile;

  const courses = discoverPlayableBuiltinCourses(coursesDir);
  const prevManifest = readScreenshotManifest(screenshotsDir);
  const nextManifest = {};

  fs.mkdirSync(screenshotsDir, { recursive: true });

  const toRender = [];
  const skipped = [];

  for (const item of courses) {
    const fileName = getScreenshotFileName(item.id);
    const outPath = path.join(screenshotsDir, fileName);
    const prev = prevManifest[item.id];
    const fileExists =
      fs.existsSync(outPath) &&
      fs.statSync(outPath).isFile() &&
      fs.statSync(outPath).size > 0;

    if (!force && fileExists && prev && prev.hash === item.hash && prev.file === fileName) {
      nextManifest[item.id] = prev;
      skipped.push(item.id);
    } else {
      toRender.push({ item, fileName, outPath });
    }
  }

  const generated = [];
  if (toRender.length > 0) {
    let sharedTmpDir = null;
    let sharedViewerJsPath = null;
    if (renderFn === renderCourseToFile) {
      sharedTmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'puttputt-screenshots-viewer-')
      );
      sharedViewerJsPath = await bundleViewer(sharedTmpDir);
    }

    try {
      for (const { item, fileName, outPath } of toRender) {
        const res = await renderFn({
          coursePath: item.filePath,
          outPath,
          width,
          height,
          quality: 0.88,
          chromePath,
          viewerJsPath: sharedViewerJsPath,
        });
        nextManifest[item.id] = {
          file: fileName,
          hash: item.hash,
          holeIndex: res?.holeIndex ?? item.course.featuredHoleIndex ?? 0,
        };
        generated.push(item.id);
      }
    } finally {
      if (sharedTmpDir) {
        fs.rmSync(sharedTmpDir, { recursive: true, force: true });
      }
    }
  }

  // Remove orphaned manifest-tracked screenshots for deleted built-in courses
  const activeIds = new Set(courses.map((c) => c.id));
  const removed = [];
  for (const [oldId, entry] of Object.entries(prevManifest)) {
    if (!activeIds.has(oldId)) {
      removed.push(oldId);
      if (entry && typeof entry.file === 'string') {
        const oldPath = path.join(screenshotsDir, entry.file);
        if (fs.existsSync(oldPath)) {
          fs.rmSync(oldPath, { force: true });
        }
      }
    }
  }

  // Write deterministic sorted manifest.json
  const sortedManifest = {};
  for (const id of Object.keys(nextManifest).sort((a, b) => a.localeCompare(b))) {
    sortedManifest[id] = nextManifest[id];
  }
  const manifestPath = path.join(screenshotsDir, SCREENSHOT_MANIFEST_NAME);
  const manifestText = `${JSON.stringify(sortedManifest, null, 2)}\n`;
  const prevText = fs.existsSync(manifestPath)
    ? fs.readFileSync(manifestPath, 'utf8')
    : null;
  if (prevText !== manifestText) {
    fs.writeFileSync(manifestPath, manifestText, 'utf8');
  }

  return { generated, skipped, removed, manifestPath };
}

function parseCliArgs(argv) {
  let force = false;
  let chromePath = process.env.CHROME_PATH || null;
  let verifyOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--force' || a === '-f') force = true;
    else if (a === '--verify') verifyOnly = true;
    else if (a === '--chrome' && i + 1 < argv.length) chromePath = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: npm run screenshots [-- --force] [-- --verify] [-- --chrome <path>]

Generates featured-hole screenshots for all built-in courses under courses/official/
and courses/featured/ into public/course-screenshots/, skipping courses whose track
has not changed since the last screenshot.`);
      process.exit(0);
    }
  }
  return { force, verifyOnly, chromePath };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const { force, verifyOnly, chromePath } = parseCliArgs(process.argv.slice(2));
  if (verifyOnly) {
    try {
      const { courses, stale } = verifyBuiltinCourseScreenshots();
      console.log(
        `[screenshots] Verified ${courses.length} built-in course screenshot(s).`
      );
      if (stale.length > 0) {
        console.warn(
          `[screenshots] Warning: ${stale.map((s) => s.id).join(', ')} changed since last screenshot — run "npm run screenshots" to update.`
        );
      }
    } catch (err) {
      console.error(err?.message || err);
      process.exit(1);
    }
  } else {
    generateBuiltinCourseScreenshots({ force, chromePath })
      .then(({ generated, skipped, removed }) => {
        if (generated.length > 0) {
          console.log(
            `[screenshots] Generated (${generated.length}): ${generated.join(', ')}`
          );
        }
        if (skipped.length > 0) {
          console.log(
            `[screenshots] Up-to-date (${skipped.length}): ${skipped.join(', ')}`
          );
        }
        if (removed.length > 0) {
          console.log(
            `[screenshots] Removed stale (${removed.length}): ${removed.join(', ')}`
          );
        }
      })
      .catch((err) => {
        console.error(err?.message || err);
        process.exit(1);
      });
  }
}
