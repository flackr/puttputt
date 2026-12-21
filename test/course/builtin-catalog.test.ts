import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_COURSES, getBuiltinCourseById } from '../../src/course/builtin/catalog.ts';
import { compileHole } from '../../src/course/compiler.ts';
import { validateCourseDefinition } from '../../src/course/schema.ts';
import { createNewCustomCourse } from '../../src/course/storage.ts';

describe('Built-in course catalog & folder auto-discovery', () => {
  it('validates and compiles every built-in course in BUILTIN_COURSES', () => {
    expect(BUILTIN_COURSES.length).toBeGreaterThanOrEqual(2);

    for (const meta of BUILTIN_COURSES) {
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

  it('auto-discovers *.puttputt.json files dropped into a courses folder', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'puttputt-courses-'));
    try {
      const coursesDir = path.join(tmpRoot, 'courses');
      const outFile = path.join(tmpRoot, 'generated-courses.ts');
      fs.mkdirSync(coursesDir, { recursive: true });

      const sample = createNewCustomCourse('Alpine Challenge', 'Designer');
      sample.id = 'alpine-challenge';
      fs.writeFileSync(
        path.join(coursesDir, 'alpine-challenge.puttputt.json'),
        JSON.stringify(sample, null, 2),
        'utf8'
      );

      const { generateBuiltinCourses } = (await import(
        '../../scripts/generate-builtin-courses.mjs'
      )) as {
        generateBuiltinCourses: (opts: {
          coursesDir: string;
          outFile: string;
        }) => { count: number; files: string[] };
      };

      const res = generateBuiltinCourses({ coursesDir, outFile });
      expect(res.count).toBe(1);
      expect(res.files).toHaveLength(1);

      const generated = fs.readFileSync(outFile, 'utf8');
      expect(generated).toContain('GENERATED_JSON_COURSES');
      expect(generated).toContain('"alpine-challenge"');
      expect(generated).toContain('"Alpine Challenge"');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
