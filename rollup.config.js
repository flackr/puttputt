import resolve from '@rollup/plugin-node-resolve';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import copy from 'rollup-plugin-copy';
import {
  DEFAULT_COURSES_DIR,
  generateBuiltinCourses,
} from './scripts/generate-builtin-courses.mjs';
import {
  DEFAULT_SCREENSHOTS_DIR,
  verifyBuiltinCourseScreenshots,
} from './scripts/generate-course-screenshots.mjs';

function builtinCoursesPlugin() {
  return {
    name: 'puttputt-builtin-courses',
    buildStart() {
      const result = generateBuiltinCourses();
      const { stale } = verifyBuiltinCourseScreenshots();
      if (stale.length > 0) {
        console.warn(
          `[screenshots] Warning: ${stale.map((s) => s.id).join(', ')} changed since last screenshot — run "npm run screenshots" to update.`
        );
      }
      this.addWatchFile(DEFAULT_COURSES_DIR);
      this.addWatchFile(DEFAULT_SCREENSHOTS_DIR);
      for (const file of result.files) {
        this.addWatchFile(file);
      }
    },
  };
}

export default [
  {
    input: './src/main.ts',
    output: {
      file: './dist/app.min.js',
      format: 'iife',
      name: 'puttPuttApp',
      sourcemap: true,
    },
    plugins: [
      builtinCoursesPlugin(),
      resolve({ browser: true }),
      typescript(),
      terser(),
      copy({
        targets: [
          { src: 'public/index.html', dest: 'dist' },
          { src: 'public/manifest.json', dest: 'dist' },
          { src: 'public/sw.js', dest: 'dist' },
          { src: 'public/css/style.css', dest: 'dist/css' },
          { src: 'public/icons/*', dest: 'dist/icons' },
          { src: 'public/course-screenshots/*', dest: 'dist/course-screenshots' },
        ],
      }),
    ],
  },
  {
    input: './src/ai/worker.ts',
    output: {
      file: './dist/ai-worker.min.js',
      format: 'iife',
      name: 'puttPuttAiWorker',
      sourcemap: true,
    },
    plugins: [
      resolve({ browser: true }),
      typescript(),
      terser(),
    ],
  },
];
