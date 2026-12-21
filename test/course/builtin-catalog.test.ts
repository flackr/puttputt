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
  createNewCustomCourse,
  parseCourseJson,
} from '../../src/course/storage.ts';

describe('Built-in course catalog & official/featured folder auto-discovery', () => {
  it('validates and compiles the Clubhouse JSON and every discovered official/featured course', () => {
    expect(OFFICIAL_COURSES.length).toBeGreaterThanOrEqual(3);
    const officialIds = OFFICIAL_COURSES.map((c) => c.id);
    expect(officialIds).toContain('coastal-breeze');
    expect(officialIds).toContain('alpine-peaks');
    expect(officialIds).toContain('sunset-canyon');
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

    // 2. Verify Coastal Breeze official JSON file round-trips cleanly through Designer import
    const coastalRaw = fs.readFileSync(
      path.resolve('courses/official/coastal-breeze.puttputt.json'),
      'utf8'
    );
    const parsedCoastal = parseCourseJson(coastalRaw);
    expect(parsedCoastal.errors).toEqual([]);
    expect(parsedCoastal.course).not.toBeNull();
    expect(parsedCoastal.course!.id).toBe('coastal-breeze');
    expect(parsedCoastal.course!.holes).toHaveLength(9);

    // 3. Validate and compile every built-in official/featured course in BUILTIN_COURSES
    for (const meta of BUILTIN_COURSES) {
      expect(['official', 'featured']).toContain(meta.category);
      const course = getBuiltinCourseById(meta.id);
      expect(course).not.toBeNull();
      const validation = validateCourseDefinition(course);
      expect(validation.errors).toEqual([]);
      expect(validation.valid).toBe(true);
      expect(course!.holes.length).toBe(meta.holeCount);

      for (const hole of course!.holes) {
        const compiled = compileHole(hole, course!.environment.terrainColor);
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
});
