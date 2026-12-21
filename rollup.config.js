import resolve from '@rollup/plugin-node-resolve';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import copy from 'rollup-plugin-copy';
import {
  DEFAULT_COURSES_DIR,
  generateBuiltinCourses,
} from './scripts/generate-builtin-courses.mjs';

function builtinCoursesPlugin() {
  return {
    name: 'puttputt-builtin-courses',
    buildStart() {
      const result = generateBuiltinCourses();
      this.addWatchFile(DEFAULT_COURSES_DIR);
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
        ],
      }),
    ],
  },
];
