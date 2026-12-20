import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../dist');
const port = Number(process.env.PORT || 4173);
const certPath = process.env.HTTPS_CERT || '';
const keyPath = process.env.HTTPS_KEY || '';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

function handleRequest(req, res) {
  const rawUrl = new URL(req.url || '/', `http://localhost:${port}`);
  let relPath = decodeURIComponent(rawUrl.pathname);
  if (relPath === '/' || relPath === '') {
    relPath = '/index.html';
  }
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(distDir, safePath);

  if (!fullPath.startsWith(distDir) || !fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(fullPath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(fullPath).pipe(res);
}

const useHttps = Boolean(certPath && keyPath);
const server = useHttps
  ? https.createServer(
      {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      },
      handleRequest
    )
  : http.createServer(handleRequest);

server.listen(port, () => {
  const proto = useHttps ? 'https' : 'http';
  console.log(`PuttPutt serving ${distDir} at ${proto}://localhost:${port}`);
});
