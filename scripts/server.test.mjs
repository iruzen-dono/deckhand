#!/usr/bin/env node
/**
 * server.test.mjs — smoke test for scripts/server.mjs.
 *
 * Starts the server on an ephemeral port with a throwaway work dir, then checks:
 * health, auth, a two-slide build (audit + files), and a rejected payload.
 * Needs Node 18+ and a Chromium-family browser (same as build.mjs).
 *
 *   node scripts/server.test.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const work = mkdtempSync(join(tmpdir(), 'deckhand-server-'));
const TOKEN = 'test-' + Date.now();

const child = spawn(process.execPath, [join(HERE, 'server.mjs'), '--port', '0', '--host', '127.0.0.1', '--work', work], {
  cwd: ROOT,
  env: { ...process.env, DECKHAND_TOKEN: TOKEN },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdout = '';
child.stdout.on('data', (d) => { stdout += d; });
child.stderr.on('data', (d) => process.stderr.write(d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForBase() {
  for (let i = 0; i < 200; i++) {
    const m = /listening on (http:\/\/[^\s]+)/.exec(stdout);
    if (m) return m[1];
    await sleep(100);
  }
  throw new Error('server did not start:\n' + stdout);
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const SLIDES = [
  '<section class="slide slide--cover" data-n="01"><div class="kicker">Test</div><h1 class="display">Hello from the API.</h1></section>',
  '<section class="slide slide--end theme-ink" data-n="02"><div class="kicker">End</div><h2 class="h2">Thanks.</h2></section>',
];

let failed = false;
try {
  const base = await waitForBase();

  const health = await (await fetch(base + '/healthz')).json();
  assert(health.ok && health.service === 'deckhand', 'healthz: ' + JSON.stringify(health));
  assert(health.authRequired === true, 'healthz should report authRequired');

  const page = await fetch(base + '/');
  const pageHtml = await page.text();
  assert(page.status === 200 && pageHtml.includes('Deckhand'), 'playground should serve HTML');
  assert(pageHtml.includes('id="previewFrame"'), 'playground should include the preview frame');

  const previewCss = await fetch(base + '/api/preview.css');
  const previewText = await previewCss.text();
  assert(previewCss.status === 200 && /text\/css/.test(previewCss.headers.get('content-type') || ''), 'preview.css should be served as text/css');
  assert(previewText.includes('@font-face') && previewText.includes('.slide {'), 'preview.css should carry the fonts and the deck stylesheet');

  const anon = await fetch(base + '/api/build', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slides: SLIDES }),
  });
  assert(anon.status === 401, 'POST without token should be 401, got ' + anon.status);

  // A proxy in front (e.g. a private InstaBox port) owns Authorization: the
  // deckhand token can ride in X-Deckhand-Token instead.
  const viaHeader = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer proxy-token', 'x-deckhand-token': TOKEN },
    body: JSON.stringify({ slides: [] }),
  });
  assert(viaHeader.status === 400, 'X-Deckhand-Token should pass the gate (then fail validation), got ' + viaHeader.status);

  const res = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ slides: SLIDES }),
  });
  const data = await res.json();
  assert(res.status === 200, 'build should be 200, got ' + res.status + ' ' + JSON.stringify(data));
  assert(data.audit && data.audit.ok === true, 'audit should be clean: ' + JSON.stringify(data.audit));
  assert(data.slides === 2, 'expected 2 slides');
  assert(data.files && data.files.html && data.files.pdf, 'file links missing');
  assert(Array.isArray(data.files.png) && data.files.png.length === 2, 'expected 2 PNGs');

  const html = await fetch(base + data.files.html);
  assert(html.status === 200 && (await html.text()).includes('Hello from the API.'), 'deck.html should contain the slide text');
  const pdf = await fetch(base + data.files.pdf);
  assert(pdf.status === 200 && (await pdf.arrayBuffer()).byteLength > 1000, 'deck.pdf should be served');
  const png = await fetch(base + data.files.png[0]);
  assert(png.status === 200 && png.headers.get('content-type') === 'image/png', 'PNG should be served');

  assert(data.files.zip && data.files.zip === '/d/' + data.id + '/deck.zip', 'zip link missing');
  const zip = await fetch(base + data.files.zip);
  const zipBuf = Buffer.from(await zip.arrayBuffer());
  assert(zip.status === 200 && zipBuf.subarray(0, 2).toString() === 'PK', 'deck.zip should be a ZIP archive');

  const meta = await (await fetch(base + '/api/build/' + data.id)).json();
  assert(meta.id === data.id && meta.files && meta.status === 'done', 'GET /api/build/<id> should return the metadata');

  // Keep extends the lifetime and marks the build as kept.
  const before = Date.parse(data.expiresAt);
  const keptRes = await fetch(base + '/api/build/' + data.id + '/keep', {
    method: 'POST', headers: { 'x-deckhand-token': TOKEN },
  });
  const kept = await keptRes.json();
  assert(keptRes.status === 200 && kept.kept === true && Date.parse(kept.expiresAt) > before, 'keep should extend expiresAt');

  // Async build + one uploaded image the full layout references.
  const sample = await (await fetch(base + '/api/sample')).json();
  assert(sample.images && sample.images['plate.svg'] && sample.slides.length === 8, 'sample should ship its plate.svg image');
  const fullSlide = sample.slides.find((s) => s.includes('plate.svg'));
  assert(fullSlide, 'sample should have a slide referencing plate.svg');
  const asyncRes = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ slides: [fullSlide], images: { 'plate.svg': sample.images['plate.svg'] }, async: true }),
  });
  const queued = await asyncRes.json();
  assert(asyncRes.status === 202, 'async build should be 202, got ' + asyncRes.status + ' ' + JSON.stringify(queued));
  assert(queued.id && (queued.status === 'queued' || queued.status === 'running'), 'async build should return an id immediately');
  let asyncDone = null;
  for (let i = 0; i < 240; i++) {
    await sleep(500);
    const poll = await (await fetch(base + '/api/build/' + queued.id)).json();
    if (poll.status === 'done' || poll.status === 'failed') { asyncDone = poll; break; }
  }
  assert(asyncDone && asyncDone.status === 'done', 'async build should finish, got ' + JSON.stringify(asyncDone));
  assert(asyncDone.audit && asyncDone.audit.ok === true, 'async build audit should be clean: ' + JSON.stringify(asyncDone.audit));
  const asset = await fetch(base + '/d/' + queued.id + '/plate.svg');
  assert(asset.status === 200, 'the uploaded image should be served next to the deck');
  assert(asyncDone.images === 1, 'meta should report the uploaded image count');

  // Bad image names / data are refused before any build starts.
  const badImg = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ slides: SLIDES, images: { 'evil.exe': 'data:image/png;base64,AAAA' } }),
  });
  assert(badImg.status === 400, 'unsupported image type should be 400, got ' + badImg.status);

  const badRes = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ slides: [] }),
  });
  assert(badRes.status === 400, 'empty slides should be 400, got ' + badRes.status);

  console.log('✓ server smoke test passed (' + data.slides + ' slides, audit ' + (data.audit.ok ? 'clean' : 'dirty') + ', keep, zip, images, async)');
} catch (err) {
  failed = true;
  console.error('✗ server smoke test failed:', err.message);
} finally {
  child.kill();
  await sleep(200);
  rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
