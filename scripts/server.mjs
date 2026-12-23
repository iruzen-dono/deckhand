#!/usr/bin/env node
/**
 * deckhand server — the playground and the HTTP API around build.mjs / audit.mjs.
 *
 *   node scripts/server.mjs [--port 8787] [--host 127.0.0.1] [--work DIR]
 *
 * Environment:
 *   DECKHAND_TOKEN         bearer token required on POST endpoints (recommended in public)
 *   DECKHAND_PORT          default 8787
 *   DECKHAND_HOST          default 127.0.0.1  (0.0.0.0 on a cloud box)
 *   DECKHAND_WORK_DIR      where builds live (default ./.work)
 *   DECKHAND_TTL_MINUTES   builds are swept after N minutes (default 60)
 *   DECKHAND_KEEP_TTL_MINUTES  lifetime after POST /api/build/<id>/keep (default 10080 = 7 days)
 *   DECKHAND_MAX_SLIDES    default 24
 *
 * Routes:
 *   GET  /                      playground (self-contained HTML, no external asset)
 *   GET  /healthz               liveness — use it to wait out a cold start
 *   GET  /api/config            { authRequired, maxSlides, ttlMinutes, keepTtlMinutes, version }
 *   GET  /api/sample            the 8 demo fragments + their image as JSON
 *   GET  /api/preview.css       deck.css + fonts, for the playground's live preview
 *   POST /api/build             { slides, theme?, images?, async? } → build + audit (sync, or 202 with async:true)
 *   GET  /api/build/<id>        metadata + audit + status of a build
 *   POST /api/build/<id>/keep   extend a finished build's lifetime (default 7 days)
 *   GET  /d/<id>/deck.html      the assembled deck
 *   GET  /d/<id>/deck.pdf       the PDF
 *   GET  /d/<id>/deck.zip       HTML + PDF + PNGs in one archive
 *   GET  /d/<id>/png/NN.png     one image per slide
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeZip } from './zip.mjs';

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function flag(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const PORT = Number(flag('port', process.env.DECKHAND_PORT || 8787));
const HOST = flag('host', process.env.DECKHAND_HOST || '127.0.0.1');
const WORK_DIR = path.resolve(flag('work', process.env.DECKHAND_WORK_DIR || path.join(ROOT, '.work')));
const TOKEN = process.env.DECKHAND_TOKEN || '';
const TTL_MIN = Number(process.env.DECKHAND_TTL_MINUTES || 60);
const KEEP_TTL_MIN = Number(process.env.DECKHAND_KEEP_TTL_MINUTES || 7 * 24 * 60);
const MAX_SLIDES = Number(process.env.DECKHAND_MAX_SLIDES || 24);
const MAX_BODY = 12 * 1024 * 1024;
const MAX_QUEUE = 8;
const BUILD_TIMEOUT_MS = 180_000;
const AUDIT_TIMEOUT_MS = 120_000;
const MAX_TOTAL_CHARS = 1_500_000;
const MAX_ASSETS = 12;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_ASSETS_TOTAL = 6 * 1024 * 1024;
const IMAGE_RE = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
};

fs.mkdirSync(WORK_DIR, { recursive: true });

// The playground carries the same embedded faces as the deck, so the
// typography it promises is the typography it shows (no network request).
// Read on each request: editing playground.html does not need a restart.
const FONTS = (() => {
  try { return fs.readFileSync(path.join(ROOT, 'assets', 'fonts.css'), 'utf8'); } catch { return ''; }
})();
function readPlayground() {
  return fs.readFileSync(path.join(HERE, 'playground.html'), 'utf8').replace('/*__FONTS__*/', () => FONTS);
}
// Everything a slide needs to render on its own: the embedded faces and the
// deck stylesheet. The playground loads it once into the preview iframe.
function previewCss() {
  try { return FONTS + '\n' + fs.readFileSync(path.join(ROOT, 'assets', 'deck.css'), 'utf8'); } catch { return FONTS; }
}

// The demo's only relative image (plate.svg) is exposed as an image asset so
// the sample can travel through the JSON API and exercise the asset pipeline.
function loadSample() {
  const dir = path.join(ROOT, 'examples', 'pitch');
  const slides = fs.readdirSync(dir).filter((f) => f.endsWith('.html')).sort()
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim());
  const plate = path.join(dir, 'plate.svg');
  const images = fs.existsSync(plate)
    ? { 'plate.svg': 'data:image/svg+xml;base64,' + fs.readFileSync(plate).toString('base64') }
    : {};
  return { slides, images };
}
const SAMPLE = loadSample();

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(body);
}

function authorized(req) {
  if (!TOKEN) return true;
  // X-Deckhand-Token is the way in when a proxy in front already owns the
  // Authorization header (a private InstaBox port, for instance).
  const fromHeader = req.headers['x-deckhand-token'];
  const headerValue = Array.isArray(fromHeader) ? fromHeader[0] : fromHeader;
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  return (headerValue || '') === TOKEN || (!!m && m[1] === TOKEN);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c);
    });
    req.on('end', () => tooBig
      ? reject(bad(`request body too large (max ${Math.round(limit / 1024 / 1024)} MiB)`, 413))
      : resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function normaliseSlides(payload) {
  const input = payload && payload.slides;
  if (!Array.isArray(input)) throw bad('"slides" must be an array of HTML fragments');
  const slides = input.map((s) => (typeof s === 'string' ? s.trim() : ''));
  if (!slides.length) throw bad('"slides" is empty');
  if (slides.length > MAX_SLIDES) throw bad(`too many slides (max ${MAX_SLIDES})`);
  slides.forEach((s, i) => {
    if (!s) throw bad(`slide ${i + 1} is empty`);
    if (!/<section\b/i.test(s)) throw bad(`slide ${i + 1} has no <section> element`);
  });
  if (slides.reduce((n, s) => n + s.length, 0) > MAX_TOTAL_CHARS) throw bad('slides are too large');
  return slides;
}

function normaliseImages(payload) {
  const input = payload && payload.images;
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw bad('"images" must be an object of name → data URL');
  const names = Object.keys(input);
  if (names.length > MAX_ASSETS) throw bad(`too many images (max ${MAX_ASSETS})`);
  const out = {};
  let total = 0;
  for (const name of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw bad(`bad image name: ${name}`);
    const ext = path.extname(name).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) throw bad(`unsupported image type: ${name}`);
    const value = input[name];
    const m = typeof value === 'string' && IMAGE_RE.exec(value);
    if (!m) throw bad(`image ${name} is not a base64 image data URL`);
    const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
    if (!buf.length) throw bad(`image ${name} is empty`);
    if (buf.length > MAX_ASSET_BYTES) throw bad(`image ${name} is too large (max ${Math.round(MAX_ASSET_BYTES / 1024 / 1024)} MiB)`);
    total += buf.length;
    out[name] = buf;
  }
  if (total > MAX_ASSETS_TOTAL) throw bad(`images are too large in total (max ${Math.round(MAX_ASSETS_TOTAL / 1024 / 1024)} MiB)`);
  return out;
}

// theme: "paper" (default) | "ink" | "night" — adds the class to a slide that
// does not already pick its own theme.
function applyTheme(fragment, theme) {
  if (theme !== 'ink' && theme !== 'night') return fragment;
  if (/\btheme-(ink|night)\b/.test(fragment)) return fragment;
  const klass = 'theme-' + theme;
  return fragment.replace(/<section\b([^>]*)>/i, (m, attrs) => {
    if (/\bclass\s*=\s*"([^"]*)"/i.test(attrs)) {
      return `<section${attrs.replace(/\bclass\s*=\s*"([^"]*)"/i, (_x, c) => `class="${c} ${klass}"`)}>`;
    }
    if (/\bclass\s*=\s*'([^']*)'/i.test(attrs)) {
      return `<section${attrs.replace(/\bclass\s*=\s*'([^']*)'/i, (_x, c) => `class='${c} ${klass}'`)}>`;
    }
    return `<section class="slide ${klass}"${attrs}>`;
  });
}

function sweep() {
  let entries;
  try { entries = fs.readdirSync(WORK_DIR, { withFileTypes: true }); } catch { return; }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) continue;
    const base = path.join(WORK_DIR, entry.name);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(base, 'meta.json'), 'utf8')); } catch { /* orphan */ }
    const expires = meta && meta.expiresAt ? Date.parse(meta.expiresAt) : NaN;
    const stale = Number.isFinite(expires)
      ? now > expires
      : now - fs.statSync(base).mtimeMs > 15 * 60 * 1000;
    if (stale) fs.rmSync(base, { recursive: true, force: true });
  }
}
const sweepTimer = setInterval(sweep, 10 * 60 * 1000);
sweepTimer.unref?.();

let queueTail = Promise.resolve();
let queued = 0;

function enqueue(job) {
  if (queued >= MAX_QUEUE) return Promise.reject(bad('Too many builds queued — retry shortly', 429));
  queued += 1;
  const result = queueTail.then(job);
  queueTail = result.catch(() => {}).finally(() => { queued -= 1; });
  return result;
}

function writeMeta(base, meta) {
  fs.writeFileSync(path.join(base, 'meta.json'), JSON.stringify(meta, null, 2));
}

function readMeta(id) {
  try {
    return JSON.parse(fs.readFileSync(path.join(WORK_DIR, id, 'meta.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Phase 1 — synchronous: reserve the id, write the fragments and the images.
function prepareJob({ slides, theme, images }) {
  sweep();
  const id = randomBytes(8).toString('hex');
  const base = path.join(WORK_DIR, id);
  const srcDir = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  fs.mkdirSync(srcDir, { recursive: true });
  slides.forEach((frag, i) => {
    const name = String(i + 1).padStart(2, '0') + '.html';
    fs.writeFileSync(path.join(srcDir, name), applyTheme(frag, theme).trim() + '\n');
  });
  for (const [name, buf] of Object.entries(images || {})) fs.writeFileSync(path.join(srcDir, name), buf);
  const meta = {
    id,
    status: 'queued',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + TTL_MIN * 60_000).toISOString(),
    slides: slides.length,
    images: Object.keys(images || {}).length,
  };
  writeMeta(base, meta);
  return { id, base, srcDir, outDir, meta };
}

// Phase 2 — queued: build + audit + zip, then rewrite meta.json. Never throws:
// failures land in meta.status = "failed" so a polling client can read them.
async function finishJob(job) {
  const { id, base, srcDir, outDir } = job;
  const meta = { ...job.meta, status: 'running' };
  writeMeta(base, meta);

  try {
    await execFileP(process.execPath, [path.join(HERE, 'build.mjs'), srcDir, outDir], {
      cwd: ROOT, timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    });
  } catch (e) {
    const log = [e.stderr, e.stdout, e.message].filter(Boolean).join('\n').slice(-4000);
    fs.rmSync(srcDir, { recursive: true, force: true });
    const failed = { ...meta, status: 'failed', error: 'build failed', log };
    writeMeta(base, failed);
    return failed;
  }

  let audit = null;
  try {
    const r = await execFileP(process.execPath, [path.join(HERE, 'audit.mjs'), outDir, '--json'], {
      cwd: ROOT, timeout: AUDIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    });
    audit = JSON.parse(r.stdout);
  } catch (e) {
    // audit exits 1 when it finds defects; its JSON report is still on stdout
    const out = String(e.stdout || '');
    const start = out.indexOf('{');
    try { audit = JSON.parse(out.slice(start)); } catch { /* below */ }
  }
  if (!audit) audit = { ok: false, slides: [], pdf: { pages: 0, ratio: null }, global_issues: ['audit could not run'] };

  const pngDir = path.join(outDir, 'png');
  // Only the NN.png slide renders; uploaded assets are copied into png/ too so
  // relative references keep working, but they are not slides.
  const pngs = fs.existsSync(pngDir)
    ? fs.readdirSync(pngDir).filter((f) => /^\d{2,3}\.png$/.test(f)).sort()
    : [];

  // deck.zip — deck.html + deck.pdf + png/*.png in one archive
  const zipEntries = [];
  for (const f of ['deck.html', 'deck.pdf']) {
    const p = path.join(outDir, f);
    if (fs.existsSync(p)) zipEntries.push({ name: f, data: fs.readFileSync(p) });
  }
  for (const f of pngs) zipEntries.push({ name: 'png/' + f, data: fs.readFileSync(path.join(pngDir, f)) });
  if (zipEntries.length) fs.writeFileSync(path.join(outDir, 'deck.zip'), makeZip(zipEntries));

  const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : null);
  const done = {
    ...meta,
    status: 'done',
    audit,
    bytes: {
      html: size(path.join(outDir, 'deck.html')),
      pdf: size(path.join(outDir, 'deck.pdf')),
      zip: size(path.join(outDir, 'deck.zip')),
    },
    files: {
      html: `/d/${id}/deck.html`,
      pdf: `/d/${id}/deck.pdf`,
      zip: `/d/${id}/deck.zip`,
      png: pngs.map((f) => `/d/${id}/png/${f}`),
    },
  };
  writeMeta(base, done);
  fs.rmSync(srcDir, { recursive: true, force: true });
  return done;
}

function serveBuildFile(res, id, rest) {
  if (!/^[a-f0-9]{16}$/.test(id)) return sendJson(res, 404, { error: 'not found' });
  if (!rest) {
    res.writeHead(302, { location: `/d/${id}/deck.html` });
    return res.end();
  }
  const outDir = path.join(WORK_DIR, id, 'out');
  let rel;
  try { rel = decodeURIComponent(rest); } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (rel.includes('\0')) return sendJson(res, 404, { error: 'not found' });
  const target = path.resolve(outDir, rel);
  if (!target.startsWith(outDir + path.sep)) return sendJson(res, 404, { error: 'not found' });
  let stat;
  try { stat = fs.statSync(target); } catch { return sendJson(res, 404, { error: 'not found' }); }
  if (!stat.isFile()) return sendJson(res, 404, { error: 'not found' });
  const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': 'public, max-age=300',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(target).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, {
        ok: true, service: 'deckhand', version: PKG.version,
        authRequired: !!TOKEN, queued, time: new Date().toISOString(),
      });
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      return res.end(readPlayground());
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        service: 'deckhand', version: PKG.version,
        authRequired: !!TOKEN, maxSlides: MAX_SLIDES, ttlMinutes: TTL_MIN, keepTtlMinutes: KEEP_TTL_MIN,
      });
    }

    if (req.method === 'GET' && pathname === '/api/sample') {
      return sendJson(res, 200, SAMPLE);
    }

    if (req.method === 'GET' && pathname === '/api/preview.css') {
      res.writeHead(200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      });
      return res.end(previewCss());
    }

    if (req.method === 'POST' && pathname === '/api/build') {
      if (!authorized(req)) {
        return sendJson(res, 401, { error: 'unauthorized', hint: 'send Authorization: Bearer $DECKHAND_TOKEN or X-Deckhand-Token' }, { 'www-authenticate': 'Bearer' });
      }
      const raw = await readBody(req, MAX_BODY);
      let payload;
      try { payload = JSON.parse(raw); } catch { throw bad('invalid JSON body'); }
      const slides = normaliseSlides(payload);
      const images = normaliseImages(payload);
      const theme = payload.theme || 'paper';
      if (!['paper', 'ink', 'night'].includes(theme)) throw bad('"theme" must be paper, ink or night');
      const asyncMode = payload.async === true || url.searchParams.get('async') === '1';

      if (queued >= MAX_QUEUE) throw bad('Too many builds queued — retry shortly', 429);
      const job = prepareJob({ slides, theme, images });
      const work = enqueue(() => finishJob(job));
      if (asyncMode) {
        work.catch(() => {});
        return sendJson(res, 202, job.meta, { location: `/api/build/${job.id}` });
      }
      const meta = await work;
      if (meta.status === 'failed') {
        return sendJson(res, 500, { error: meta.error || 'build failed', log: meta.log, id: meta.id });
      }
      return sendJson(res, 200, meta);
    }

    if (req.method === 'POST' && /^\/api\/build\/[a-f0-9]{16}\/keep$/.test(pathname)) {
      if (!authorized(req)) {
        return sendJson(res, 401, { error: 'unauthorized', hint: 'send Authorization: Bearer $DECKHAND_TOKEN or X-Deckhand-Token' }, { 'www-authenticate': 'Bearer' });
      }
      const id = pathname.split('/')[3];
      const meta = readMeta(id);
      if (!meta) return sendJson(res, 404, { error: 'not found or expired' });
      if (meta.status !== 'done') return sendJson(res, 409, { error: 'build is not done yet', status: meta.status });
      meta.kept = true;
      meta.expiresAt = new Date(Date.now() + KEEP_TTL_MIN * 60_000).toISOString();
      writeMeta(path.join(WORK_DIR, id), meta);
      return sendJson(res, 200, meta);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/build/')) {
      const id = pathname.slice('/api/build/'.length);
      if (!/^[a-f0-9]{16}$/.test(id)) return sendJson(res, 404, { error: 'not found' });
      const meta = readMeta(id);
      if (!meta) return sendJson(res, 404, { error: 'not found or expired' });
      return sendJson(res, 200, meta);
    }

    if (req.method === 'GET' && pathname.startsWith('/d/')) {
      const m = /^\/d\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (!m) return sendJson(res, 404, { error: 'not found' });
      return serveBuildFile(res, m[1], m[2] || '');
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (res.headersSent) return res.end();
    return sendJson(res, status, {
      error: (err && err.message) || 'internal error',
      ...(err && err.log ? { log: err.log } : {}),
    });
  }
});

server.on('error', (err) => {
  console.error(`✗ ${err.code === 'EADDRINUSE' ? `port ${PORT} is already in use` : err.message}`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  console.log(`deckhand server ${PKG.version} listening on http://${addr.address}:${addr.port}`);
  console.log(`  playground: http://${addr.address === '0.0.0.0' || addr.address === '::' ? 'localhost' : addr.address}:${addr.port}/`);
  console.log(`  work dir:   ${WORK_DIR}`);
  if (!TOKEN) console.log('  ! DECKHAND_TOKEN is not set — POST /api/build is open to anyone who can reach this server');
});
