import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_COURSES,
  FEATURED_COURSES,
  OFFICIAL_COURSES,
  getBuiltinCourseById,
} from '../../src/course/builtin/catalog.ts';
import { createClubhouseCourse } from '../../src/course/builtin/clubhouse.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { validateCourseDefinition } from '../../src/course/schema.ts';
import {
  computeCourseThumbnailHash,
  createNewCustomCourse,
  createStarterHole,
  deleteSavedCustomCourse,
  doesCustomCourseThumbnailNeedUpdate,
  getCustomCourseThumbnailUrl,
  loadCustomCourseThumbnail,
  parseCourseJson,
  saveCustomCourse,
  saveCustomCourseThumbnail,
} from '../../src/course/storage.ts';
import { AppStore } from '../../src/ui/store.ts';

describe('Built-in course catalog & official/featured folder auto-discovery', () => {
  it('validates and compiles the Clubhouse JSON and every discovered official/featured course', () => {
    expect(BUILTIN_COURSES.length).toBe(
      OFFICIAL_COURSES.length + FEATURED_COURSES.length
    );

    // 1. Verify editable Clubhouse JSON file round-trips through Designer import & compiles cleanly
    const clubhouseRaw = fs.readFileSync(
      path.resolve('courses/clubhouse.puttputt.json'),
      'utf8'
    );
    const parsedClubhouse = parseCourseJson(clubhouseRaw);
    expect(parsedClubhouse.errors).toEqual([]);
    expect(parsedClubhouse.course).not.toBeNull();
    expect(parsedClubhouse.course!.id).toBe(createClubhouseCourse().id);

    const clubhouse = createClubhouseCourse();
    const clubVal = validateCourseDefinition(clubhouse);
    expect(clubVal.errors).toEqual([]);
    expect(clubVal.valid).toBe(true);
    for (const hole of clubhouse.holes) {
      const compiled = compileHole(hole, clubhouse.environment.terrainColor);
      expect(compiled.staticTriangles.length).toBeGreaterThan(0);
      expect(compiled.cups.length).toBeGreaterThan(0);
      compiled.dispose();
    }

    // 2. Generically validate and compile whatever official/featured courses exist in BUILTIN_COURSES
    for (const meta of BUILTIN_COURSES) {
      expect(['official', 'featured']).toContain(meta.category);
      const course = getBuiltinCourseById(meta.id);
      expect(course).not.toBeNull();
      const validation = validateCourseDefinition(course);
      expect(validation.errors).toEqual([]);
      expect(validation.valid).toBe(true);
      expect(course!.holes.length).toBe(meta.holeCount);

      for (const hole of course!.holes) {
        const compiled = compileHole(
          hole,
          course!.environment.terrainColor,
          course!.environment.groundColor
        );
        expect(compiled.staticTriangles.length).toBeGreaterThan(0);
        expect(compiled.cups.length).toBeGreaterThan(0);
        compiled.dispose();
      }
    }
  });

  it('auto-discovers clubhouse.puttputt.json plus official/ and featured/ *.json courses', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'puttputt-courses-'));
    try {
      const coursesDir = path.join(tmpRoot, 'courses');
      const officialDir = path.join(coursesDir, 'official');
      const featuredDir = path.join(coursesDir, 'featured');
      const outFile = path.join(tmpRoot, 'generated-courses.ts');
      fs.mkdirSync(officialDir, { recursive: true });
      fs.mkdirSync(featuredDir, { recursive: true });

      const clubhouse = createNewCustomCourse('Custom Clubhouse', 'Team');
      clubhouse.id = 'clubhouse-island';
      fs.writeFileSync(
        path.join(coursesDir, 'clubhouse.puttputt.json'),
        JSON.stringify(clubhouse, null, 2),
        'utf8'
      );

      const official = createNewCustomCourse('Harbor Links', 'PuttPutt');
      official.id = 'harbor-links';
      fs.writeFileSync(
        path.join(officialDir, 'harbor-links.puttputt.json'),
        JSON.stringify(official, null, 2),
        'utf8'
      );

      const featured = createNewCustomCourse('Alpine Challenge', 'Designer');
      featured.id = 'alpine-challenge';
      fs.writeFileSync(
        path.join(featuredDir, 'alpine-challenge.puttputt.json'),
        JSON.stringify(featured, null, 2),
        'utf8'
      );

      const { generateBuiltinCourses } = (await import(
        '../../scripts/generate-builtin-courses.mjs'
      )) as {
        generateBuiltinCourses: (opts: {
          coursesDir: string;
          outFile: string;
        }) => {
          hasClubhouse: boolean;
          count: number;
          countsByCategory: { official: number; featured: number };
          files: string[];
        };
      };

      const res = generateBuiltinCourses({ coursesDir, outFile });
      expect(res.hasClubhouse).toBe(true);
      expect(res.count).toBe(2);
      expect(res.countsByCategory).toEqual({ official: 1, featured: 1 });
      expect(res.files).toHaveLength(3);

      const generated = fs.readFileSync(outFile, 'utf8');
      expect(generated).toContain('GENERATED_CLUBHOUSE_COURSE');
      expect(generated).toContain('GENERATED_BUILTIN_COURSES');
      expect(generated).toContain('"category": "official"');
      expect(generated).toContain('"harbor-links"');
      expect(generated).toContain('"category": "featured"');
      expect(generated).toContain('"alpine-challenge"');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('generates built-in screenshots incrementally only on track changes and fails verification if any screenshot is missing', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'puttputt-shots-'));
    try {
      const coursesDir = path.join(tmpRoot, 'courses');
      const officialDir = path.join(coursesDir, 'official');
      const featuredDir = path.join(coursesDir, 'featured');
      const screenshotsDir = path.join(tmpRoot, 'screenshots');
      fs.mkdirSync(officialDir, { recursive: true });
      fs.mkdirSync(featuredDir, { recursive: true });

      const c1 = createNewCustomCourse('Harbor Links', 'Team');
      c1.id = 'harbor-links';
      c1.holes.push(createStarterHole(1));
      c1.featuredHoleIndex = 0;
      const c1Path = path.join(officialDir, 'harbor-links.puttputt.json');
      fs.writeFileSync(c1Path, JSON.stringify(c1, null, 2), 'utf8');

      const c2 = createNewCustomCourse('Glacier Ridge', 'Team');
      c2.id = 'glacier-ridge';
      const c2Path = path.join(featuredDir, 'glacier-ridge.puttputt.json');
      fs.writeFileSync(c2Path, JSON.stringify(c2, null, 2), 'utf8');

      const mod = (await import(
        '../../scripts/generate-course-screenshots.mjs'
      )) as {
        generateBuiltinCourseScreenshots: (opts: {
          coursesDir: string;
          screenshotsDir: string;
          renderCourse: (args: {
            coursePath: string;
            outPath: string;
          }) => Promise<{ holeIndex: number }>;
        }) => Promise<{
          generated: string[];
          skipped: string[];
          removed: string[];
        }>;
        verifyBuiltinCourseScreenshots: (opts: {
          coursesDir: string;
          screenshotsDir: string;
        }) => {
          courses: Array<{ id: string }>;
          missing: Array<{ id: string }>;
          stale: Array<{ id: string }>;
        };
      };

      // Missing screenshots must fail verification (and therefore fail build)
      expect(() =>
        mod.verifyBuiltinCourseScreenshots({ coursesDir, screenshotsDir })
      ).toThrow(/Missing built-in course screenshot/);

      const renderedPaths: string[] = [];
      const fakeRender = async ({
        coursePath,
        outPath,
      }: {
        coursePath: string;
        outPath: string;
      }) => {
        renderedPaths.push(path.basename(coursePath));
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
        return { holeIndex: 0 };
      };

      // First run generates screenshots for BOTH official/ and featured/ courses
      const run1 = await mod.generateBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
        renderCourse: fakeRender,
      });
      expect(run1.generated).toEqual(['harbor-links', 'glacier-ridge']);
      expect(run1.skipped).toEqual([]);
      expect(renderedPaths).toHaveLength(2);

      // Verification now passes
      const verified = mod.verifyBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
      });
      expect(verified.missing).toEqual([]);
      expect(verified.stale).toEqual([]);

      // Second run with unchanged tracks skips both!
      renderedPaths.length = 0;
      const run2 = await mod.generateBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
        renderCourse: fakeRender,
      });
      expect(run2.generated).toEqual([]);
      expect(run2.skipped).toEqual(['harbor-links', 'glacier-ridge']);
      expect(renderedPaths).toHaveLength(0);

      // Editing a NON-featured hole skips re-rendering!
      c1.holes[1].par = 5;
      fs.writeFileSync(c1Path, JSON.stringify(c1, null, 2), 'utf8');
      const runNonFeatured = await mod.generateBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
        renderCourse: fakeRender,
      });
      expect(runNonFeatured.generated).toEqual([]);
      expect(runNonFeatured.skipped).toEqual(['harbor-links', 'glacier-ridge']);
      expect(renderedPaths).toHaveLength(0);

      // Changing the featured hole regenerates ONLY the modified course
      c1.holes[0].par = 4;
      fs.writeFileSync(c1Path, JSON.stringify(c1, null, 2), 'utf8');
      const run3 = await mod.generateBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
        renderCourse: fakeRender,
      });
      expect(run3.generated).toEqual(['harbor-links']);
      expect(run3.skipped).toEqual(['glacier-ridge']);
      expect(renderedPaths).toEqual(['harbor-links.puttputt.json']);

      // Removing a featured/ screenshot file fails verification too
      fs.rmSync(path.join(screenshotsDir, 'glacier-ridge.jpg'));
      expect(() =>
        mod.verifyBuiltinCourseScreenshots({ coursesDir, screenshotsDir })
      ).toThrow(/glacier-ridge/);

      // Removing a deleted course cleans up its screenshot & manifest entry
      fs.rmSync(c2Path);
      const run4 = await mod.generateBuiltinCourseScreenshots({
        coursesDir,
        screenshotsDir,
        renderCourse: fakeRender,
      });
      expect(run4.removed).toEqual(['glacier-ridge']);
      expect(
        mod.verifyBuiltinCourseScreenshots({ coursesDir, screenshotsDir })
          .missing
      ).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ships non-empty screenshots for every real built-in course and caches custom course thumbnails in storage/AppStore', () => {
    for (const meta of BUILTIN_COURSES) {
      expect(meta.thumbnailUrl).toBeTruthy();
      const rel = meta.thumbnailUrl!.replace(/^\.\//, '').split('?')[0];
      const fullPath = path.resolve('public', rel);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBeGreaterThan(0);
    }

    const mem = new Map<string, string>();
    const storage = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
    };

    const custom = createNewCustomCourse('My Sunset Links', 'Player');
    custom.holes.push(createStarterHole(1));
    custom.featuredHoleIndex = 0;
    const thumbHashBefore = computeCourseThumbnailHash(custom);

    // Editing a non-featured hole or description does NOT invalidate the featured thumbnail hash
    custom.description = 'Updated description';
    custom.holes[1].name = 'Hole 2 Edited';
    expect(computeCourseThumbnailHash(custom)).toBe(thumbHashBefore);

    // Editing the featured hole or switching featuredHoleIndex DOES invalidate the thumbnail hash
    custom.holes[0].featuredView = {
      position: [1, 2, 3],
      yawDeg: 10,
      pitchDeg: -20,
    };
    const thumbHashAfter = computeCourseThumbnailHash(custom);
    expect(thumbHashAfter).not.toBe(thumbHashBefore);

    saveCustomCourse(custom, storage);
    expect(doesCustomCourseThumbnailNeedUpdate(custom, storage)).toBe(true);
    const fakeDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    saveCustomCourseThumbnail(
      custom.id,
      thumbHashAfter,
      fakeDataUrl,
      storage
    );
    expect(doesCustomCourseThumbnailNeedUpdate(custom, storage)).toBe(false);

    // Editing a non-featured hole keeps cached thumbnail valid; editing the featured hole marks it stale
    custom.holes[1].name = 'Hole 2 Edited Again';
    expect(doesCustomCourseThumbnailNeedUpdate(custom, storage)).toBe(false);
    custom.holes[0].name = 'Featured Hole Updated';
    expect(doesCustomCourseThumbnailNeedUpdate(custom, storage)).toBe(true);
    custom.holes[0].name = 'Hole 1';

    expect(loadCustomCourseThumbnail(custom.id, storage)).toEqual({
      hash: thumbHashAfter,
      dataUrl: fakeDataUrl,
    });
    expect(getCustomCourseThumbnailUrl(custom.id, storage)).toBe(fakeDataUrl);

    const store = new AppStore({}, storage);
    const catalogItem = store
      .getState()
      .courses.find((c) => c.id === custom.id);
    expect(catalogItem?.thumbnailUrl).toBe(fakeDataUrl);
    expect(
      store.getState().designer.savedCourses.find((c) => c.id === custom.id)
        ?.thumbnailUrl
    ).toBe(fakeDataUrl);

    deleteSavedCustomCourse(custom.id, storage);
    expect(loadCustomCourseThumbnail(custom.id, storage)).toBeNull();
  });
});
