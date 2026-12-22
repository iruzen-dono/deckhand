/**
 * browser.mjs — find the Chromium-family browser deckhand exports with.
 * DECKHAND_CHROME wins; then common install paths, then Playwright's cache.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const CANDIDATES = [
  process.env.DECKHAND_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function playwrightBrowsers() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache', 'ms-playwright'),
    join(homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(homedir(), 'AppData', 'Local', 'ms-playwright'),
  ].filter(Boolean);
  const found = [];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let dirs = [];
    try { dirs = readdirSync(root).filter((d) => d.startsWith('chromium-')).sort().reverse(); } catch { /* unreadable */ }
    for (const d of dirs) {
      found.push(
        join(root, d, 'chrome-linux', 'chrome'),
        join(root, d, 'chrome-linux64', 'chrome'),
        join(root, d, 'chrome-win64', 'chrome.exe'),
        join(root, d, 'chrome-win', 'chrome.exe'),
        join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      );
    }
  }
  return found;
}

export function findChrome() {
  return [...CANDIDATES, ...playwrightBrowsers()].filter(Boolean).find(existsSync) || null;
}
