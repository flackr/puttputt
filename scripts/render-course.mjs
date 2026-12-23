#!/usr/bin/env node
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import resolve from '@rollup/plugin-node-resolve';
import typescript from '@rollup/plugin-typescript';
import { rollup } from 'rollup';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function printUsage() {
  console.log(`Usage: npm run render -- <course-path-or-id> [options]

Renders a PuttPutt course (its featured hole, or a specific hole) to a PNG image
using the live Three.js course compiler and headless Chromium.

Options:
  --course <path-or-id>   Course JSON path or built-in ID (e.g. coastal-breeze, clubhouse)
  --hole <1..N>           1-based hole number to render (defaults to course featuredHoleIndex)
  --out, -o <file.png>    Output PNG path (defaults to <course>-hole-<n>.png)
  --pos <x,y,z>           Override camera position (world coordinates)
  --yaw <deg>             Override horizontal view angle (0 = -Z, +90 = -X, -90 = +X)
  --pitch <deg>           Override vertical pitch angle (negative looks downward, e.g. -35)
  --target <x,y,z>        Override look-at world target (computes yaw/pitch from pos -> target)
  --width <px>            Image width in pixels (default: 1280)
  --height <px>           Image height in pixels (default: 800)
  --time <sec>            Animation warmup seconds for water/obstacles (default: 1.2)
  --chrome <path>         Explicit Chromium/Chrome binary path
  --help, -h              Show this help message
`);
}

function parseVec3(raw, flagName) {
  const parts = String(raw)
    .split(',')
    .map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid ${flagName} "${raw}" — expected x,y,z numbers.`);
  }
  return parts;
}

function parseArgs(argv) {
  const args = {
    course: null,
    holeNumber: null,
    out: null,
    pos: null,
    yawDeg: null,
    pitchDeg: null,
    target: null,
    width: 1280,
    height: 800,
    timeSec: 1.2,
    chromePath: process.env.CHROME_PATH || null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${a}`);
      }
      return argv[++i];
    };
    if (a === '--help' || a === '-h') {
      args.help = true;
    } else if (a === '--course' || a === '-c') {
      args.course = next();
    } else if (a === '--hole') {
      const n = Number(next());
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`--hole must be a positive 1-based integer.`);
      }
      args.holeNumber = n;
    } else if (a === '--out' || a === '-o') {
      args.out = next();
    } else if (a === '--pos') {
      args.pos = parseVec3(next(), '--pos');
    } else if (a === '--target') {
      args.target = parseVec3(next(), '--target');
    } else if (a === '--yaw') {
      const v = Number(next());
      if (!Number.isFinite(v)) throw new Error('--yaw must be a finite number.');
      args.yawDeg = v;
    } else if (a === '--pitch') {
      const v = Number(next());
      if (!Number.isFinite(v)) throw new Error('--pitch must be a finite number.');
      args.pitchDeg = v;
    } else if (a === '--width') {
      const v = Math.round(Number(next()));
      if (!Number.isFinite(v) || v < 64) throw new Error('--width must be >= 64.');
      args.width = v;
    } else if (a === '--height') {
      const v = Math.round(Number(next()));
      if (!Number.isFinite(v) || v < 64) throw new Error('--height must be >= 64.');
      args.height = v;
    } else if (a === '--time') {
      const v = Number(next());
      if (!Number.isFinite(v) || v < 0) throw new Error('--time must be >= 0.');
      args.timeSec = v;
    } else if (a === '--chrome') {
      args.chromePath = next();
    } else if (!a.startsWith('-') && !args.course) {
      args.course = a;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function resolveCoursePath(spec) {
  const direct = path.resolve(process.cwd(), spec);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return direct;
  }
  const coursesDir = path.join(REPO_ROOT, 'courses');
  const candidates = [
    path.join(coursesDir, spec),
    path.join(coursesDir, `${spec}.json`),
    path.join(coursesDir, `${spec}.puttputt.json`),
    path.join(coursesDir, 'official', `${spec}.json`),
    path.join(coursesDir, 'official', `${spec}.puttputt.json`),
    path.join(coursesDir, 'featured', `${spec}.json`),
    path.join(coursesDir, 'featured', `${spec}.puttputt.json`),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  // Search JSON files under courses/ by course.id
  const walkJson = (dir) => {
    if (!fs.existsSync(dir)) return [];
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) results.push(...walkJson(full));
      else if (entry.name.endsWith('.json')) results.push(full);
    }
    return results;
  };
  for (const file of walkJson(coursesDir)) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && data.id === spec) return file;
    } catch {
      // Ignore non-course JSON
    }
  }
  throw new Error(
    `Could not find course "${spec}". Pass a path to a .json file or a course ID under courses/.`
  );
}

export function findChromeBinary(override) {
  if (override && fs.existsSync(override)) return override;
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  for (const cmd of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const resolved = execFileSync('which', [cmd], { encoding: 'utf8' }).trim();
      if (resolved) return resolved;
    } catch {
      // Try next binary name
    }
  }
  throw new Error(
    'Headless Chrome/Chromium binary not found. Install Chrome/Chromium or pass --chrome / CHROME_PATH.'
  );
}

export async function bundleViewer(tmpDir) {
  const outFile = path.join(tmpDir, 'viewer.js');
  const bundle = await rollup({
    input: path.join(__dirname, 'render-viewer-entry.mjs'),
    onwarn(warning, warn) {
      if (warning.code === 'CIRCULAR_DEPENDENCY') return;
      warn(warning);
    },
    plugins: [
      resolve({ browser: true }),
      typescript({
        tsconfig: path.join(REPO_ROOT, 'tsconfig.json'),
        outDir: tmpDir,
        noEmitOnError: false,
      }),
    ],
  });
  await bundle.write({ file: outFile, format: 'es' });
  await bundle.close();
  return outFile;
}

function mimeTypeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

export async function renderCourseToFile({
  coursePath,
  outPath,
  holeNumber = null,
  width = 1280,
  height = 800,
  timeSec = 1.2,
  pos = null,
  yawDeg = null,
  pitchDeg = null,
  target = null,
  quality = 0.88,
  chromePath = process.env.CHROME_PATH || null,
  viewerJsPath: sharedViewerJsPath = null,
}) {
  const courseRaw = fs.readFileSync(coursePath, 'utf8');
  const course = JSON.parse(courseRaw);
  if (!Array.isArray(course.holes) || course.holes.length === 0) {
    throw new Error(`Course "${coursePath}" has no holes.`);
  }

  let holeIndex = null;
  if (holeNumber !== null) {
    if (holeNumber > course.holes.length) {
      throw new Error(
        `Requested --hole ${holeNumber}, but "${course.name}" only has ${course.holes.length} hole(s).`
      );
    }
    holeIndex = holeNumber - 1;
  } else {
    const feat = course.featuredHoleIndex;
    holeIndex =
      typeof feat === 'number' &&
      Number.isInteger(feat) &&
      feat >= 0 &&
      feat < course.holes.length
        ? feat
        : 0;
  }

  const resolvedOutPath = path.resolve(
    process.cwd(),
    outPath || `${course.id || 'course'}-hole-${holeIndex + 1}.png`
  );
  const chromeBin = findChromeBinary(chromePath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'puttputt-render-'));
  const profileDir = path.join(tmpDir, 'chrome-profile');
  fs.mkdirSync(profileDir, { recursive: true });

  const viewerJsPath = sharedViewerJsPath || (await bundleViewer(tmpDir));
  const mimeType = mimeTypeForPath(resolvedOutPath);
  const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>html, body, canvas { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; display: block; }</style>
  </head>
  <body>
    <canvas id="c"></canvas>
    <script type="module" src="/viewer.js"></script>
  </body>
</html>`;

  const renderCfg = {
    holeIndex,
    width,
    height,
    timeSec,
    pos,
    yawDeg,
    pitchDeg,
    target,
    mimeType,
    quality,
  };

  let resolveResult;
  const resultPromise = new Promise((r) => {
    resolveResult = r;
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/result') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200);
          res.end('ok');
          resolveResult(payload);
        } catch (err) {
          res.writeHead(400);
          res.end('bad json');
          resolveResult({ ok: false, error: String(err) });
        }
      });
      return;
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html);
      return;
    }
    if (url.pathname === '/viewer.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      fs.createReadStream(viewerJsPath).pipe(res);
      return;
    }
    if (url.pathname === '/course.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(courseRaw);
      return;
    }
    if (url.pathname === '/config.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(renderCfg));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      `--user-data-dir=${profileDir}`,
      `--window-size=${width},${height}`,
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderr = '';
  chrome.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  const timeout = setTimeout(() => {
    resolveResult({
      ok: false,
      error: `Render timed out after 25s.\n${stderr.slice(-800)}`,
    });
  }, 25000);

  try {
    const result = await resultPromise;
    clearTimeout(timeout);
    if (!result.ok) {
      throw new Error(result.error || 'Unknown render failure');
    }
    const b64 = String(result.dataUrl).replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    fs.writeFileSync(resolvedOutPath, Buffer.from(b64, 'base64'));
    return {
      courseName: result.courseName,
      holeIndex: result.holeIndex,
      holeName: result.holeName,
      position: result.position,
      yawDeg: result.yawDeg,
      pitchDeg: result.pitchDeg,
      outPath: resolvedOutPath,
    };
  } finally {
    chrome.kill('SIGKILL');
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.course) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const coursePath = resolveCoursePath(args.course);
  const rendered = await renderCourseToFile({
    coursePath,
    outPath: args.out,
    holeNumber: args.holeNumber,
    width: args.width,
    height: args.height,
    timeSec: args.timeSec,
    pos: args.pos,
    yawDeg: args.yawDeg,
    pitchDeg: args.pitchDeg,
    target: args.target,
    chromePath: args.chromePath,
  });

  console.log(
    `Rendered "${rendered.courseName}" — Hole ${rendered.holeIndex + 1} (${rendered.holeName})`
  );
  console.log(
    `  View: pos=[${rendered.position.join(', ')}], yaw=${rendered.yawDeg}°, pitch=${rendered.pitchDeg}°`
  );
  console.log(`  Output: ${rendered.outPath}`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
