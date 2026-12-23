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
 *   DECKHAND_MAX_SLIDES    default 24
 *
 * Routes:
 *   GET  /                     playground (self-contained HTML, no external asset)
 *   GET  /healthz              liveness — use it to wait out a cold start
 *   GET  /api/config           { authRequired, maxSlides, ttlMinutes, version }
 *   GET  /api/sample           the 8 demo fragments as JSON
 *   POST /api/build            { slides: ["<section …>", …], theme?: "paper|ink|night" } → build + audit
 *   GET  /api/build/<id>       metadata + audit of a build
 *   GET  /d/<id>/deck.html     the assembled deck
 *   GET  /d/<id>/deck.pdf      the PDF
 *   GET  /d/<id>/png/NN.png    one image per slide
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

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
const MAX_SLIDES = Number(process.env.DECKHAND_MAX_SLIDES || 24);
const MAX_BODY = 2 * 1024 * 1024;
const MAX_QUEUE = 8;
const BUILD_TIMEOUT_MS = 180_000;
const AUDIT_TIMEOUT_MS = 120_000;
const MAX_TOTAL_CHARS = 1_500_000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
};

fs.mkdirSync(WORK_DIR, { recursive: true });

const PLAYGROUND = fs.readFileSync(path.join(HERE, 'playground.html'), 'utf8');

// The demo's only relative image (plate.svg) becomes a data URI so the sample
// can travel through the JSON API without an extra file upload.
function loadSample() {
  const dir = path.join(ROOT, 'examples', 'pitch');
  const plate = path.join(dir, 'plate.svg');
  const plateUri = fs.existsSync(plate)
    ? 'data:image/svg+xml;base64,' + fs.readFileSync(plate).toString('base64')
    : null;
  return fs.readdirSync(dir).filter((f) => f.endsWith('.html')).sort().map((f) => {
    let html = fs.readFileSync(path.join(dir, f), 'utf8').trim();
    if (plateUri) html = html.replace(/url\((['"]?)plate\.svg\1\)/g, `url('${plateUri}')`);
    return html;
  });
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

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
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
      ? reject(bad(`request body too large (max ${Math.round(limit / 1024)} KB)`, 413))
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

async function buildJob({ slides, theme }) {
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

  try {
    await execFileP(process.execPath, [path.join(HERE, 'build.mjs'), srcDir, outDir], {
      cwd: ROOT, timeout: BUILD_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024,
    });
  } catch (e) {
    const log = [e.stderr, e.stdout, e.message].filter(Boolean).join('\n').slice(-4000);
    fs.rmSync(base, { recursive: true, force: true });
    throw Object.assign(new Error('build failed'), { status: 500, log });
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
  if (!audit) {
    audit = { ok: false, slides: [], pdf: { pages: 0, ratio: null }, global_issues: ['audit could not run'] };
  }

  const pngDir = path.join(outDir, 'png');
  const png = fs.existsSync(pngDir)
    ? fs.readdirSync(pngDir).filter((f) => f.endsWith('.png')).sort().map((f) => `/d/${id}/png/${f}`)
    : [];
  const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : null);

  const meta = {
    id,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + TTL_MIN * 60_000).toISOString(),
    slides: slides.length,
    audit,
    bytes: {
      html: size(path.join(outDir, 'deck.html')),
      pdf: size(path.join(outDir, 'deck.pdf')),
    },
    files: {
      html: `/d/${id}/deck.html`,
      pdf: `/d/${id}/deck.pdf`,
      png,
    },
  };
  fs.writeFileSync(path.join(base, 'meta.json'), JSON.stringify(meta, null, 2));
  fs.rmSync(srcDir, { recursive: true, force: true });
  return meta;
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
      return res.end(PLAYGROUND);
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, {
        service: 'deckhand', version: PKG.version,
        authRequired: !!TOKEN, maxSlides: MAX_SLIDES, ttlMinutes: TTL_MIN,
      });
    }

    if (req.method === 'GET' && pathname === '/api/sample') {
      return sendJson(res, 200, { slides: SAMPLE });
    }

    if (req.method === 'POST' && pathname === '/api/build') {
      if (!authorized(req)) {
        return sendJson(res, 401, { error: 'unauthorized', hint: 'send Authorization: Bearer $DECKHAND_TOKEN' }, { 'www-authenticate': 'Bearer' });
      }
      const raw = await readBody(req, MAX_BODY);
      let payload;
      try { payload = JSON.parse(raw); } catch { throw bad('invalid JSON body'); }
      const slides = normaliseSlides(payload);
      const theme = payload.theme || 'paper';
      if (!['paper', 'ink', 'night'].includes(theme)) throw bad('"theme" must be paper, ink or night');
      const meta = await enqueue(() => buildJob({ slides, theme }));
      return sendJson(res, 200, meta);
    }

    if (req.method === 'GET' && pathname.startsWith('/api/build/')) {
      const id = pathname.slice('/api/build/'.length);
      if (!/^[a-f0-9]{16}$/.test(id)) return sendJson(res, 404, { error: 'not found' });
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(WORK_DIR, id, 'meta.json'), 'utf8'));
        return sendJson(res, 200, meta);
      } catch {
        return sendJson(res, 404, { error: 'not found or expired' });
      }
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
