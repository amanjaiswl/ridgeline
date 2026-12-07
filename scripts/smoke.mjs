// Headless smoke test: load the game, wait for terrain, ride, take screenshots, report errors.
// Usage: node scripts/smoke.mjs <url> <outDir>
import { chromium } from 'playwright-core';
import { homedir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2] ?? 'http://localhost:4173/';
const out = process.argv[3] ?? '.';
const exe = join(homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome');

const browser = await chromium.launch({
  executablePath: exe,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`); });
page.on('pageerror', e => errors.push('[pageerror] ' + e.message));

await page.goto(url);
const t0 = Date.now();
await page.waitForFunction(() => !document.getElementById('ride').disabled, null, { timeout: 120000 }).catch(() => errors.push('[smoke] terrain never became ready'));
console.log('ready after', ((Date.now() - t0) / 1000).toFixed(1), 's');
await page.screenshot({ path: join(out, '0-menu.png') });
await page.click('#ride');
await page.waitForTimeout(1500);
await page.screenshot({ path: join(out, '1-start.png') });

// ride: pedal and steer gently for a while
await page.keyboard.down('KeyW');
await page.waitForTimeout(5000);
await page.keyboard.up('KeyW');
const st = async (label) => {
  const s = await page.evaluate(() => {
    const r = window.__ridgeline;
    return { s: r.race.s.toFixed(1), v: (r.bike.speed * 3.6).toFixed(1), state: r.race.state, y: r.bike.pos.y.toFixed(1), up: r.bike.up.y.toFixed(3), grounded: r.bike.grounded, chunks: r.terrain.chunkCount, pending: r.terrain.pendingCount, reason: r.race.crashReason };
  });
  console.log(label, JSON.stringify(s));
};
await st('after pedal');
await page.screenshot({ path: join(out, '2-riding.png') });
await page.waitForTimeout(6000);
await st('coasting');
await page.screenshot({ path: join(out, '3-later.png') });

// teleport near the ridge section to view exposure
await page.evaluate(() => { const r = window.__ridgeline; r.race.lastCheckpoint = 0; r.race.respawn(); });
await page.waitForTimeout(4000);
await st('at checkpoint 1');
await page.screenshot({ path: join(out, '4-checkpoint.png') });

const fps = await page.evaluate(() => new Promise(res => { let n = 0; const t = performance.now(); const f = () => { n++; if (performance.now() - t < 2000) requestAnimationFrame(f); else res(n / 2); }; requestAnimationFrame(f); }));
console.log('fps (swiftshader, not representative):', fps);
console.log('errors:', errors.length ? '\n' + errors.slice(0, 30).join('\n') : 'none');
await browser.close();
