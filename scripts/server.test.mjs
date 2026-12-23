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
  assert(page.status === 200 && (await page.text()).includes('Deckhand'), 'playground should serve HTML');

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

  const meta = await (await fetch(base + '/api/build/' + data.id)).json();
  assert(meta.id === data.id && meta.files, 'GET /api/build/<id> should return the metadata');

  const badRes = await fetch(base + '/api/build', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ slides: [] }),
  });
  assert(badRes.status === 400, 'empty slides should be 400, got ' + badRes.status);

  console.log('✓ server smoke test passed (' + data.slides + ' slides, audit ' + (data.audit.ok ? 'clean' : 'dirty') + ')');
} catch (err) {
  failed = true;
  console.error('✗ server smoke test failed:', err.message);
} finally {
  child.kill();
  await sleep(200);
  rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
