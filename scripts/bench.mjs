// Real-GPU benchmark + screenshots. On WSL run it with WINDOWS node so Chrome uses the real driver (ANGLE/D3D11):
//   WSLENV=SECS:W:H:DPR:Q:UNCAPPED:RIDE /mnt/d/node.exe scripts/bench.mjs http://localhost:4173/ out
// Usage: node scripts/bench.mjs <url> <outDir> [checkpoint,checkpoint,…]   (−1 = start gate)
// RIDE=40: instead of sampling stops, the autopilot rides that many seconds on from the first stop, with full-page shots.
// Env: W/H viewport, DPR, SECS per stop, Q quality query (e.g. "q=low").
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const url = process.argv[2] ?? 'http://localhost:4173/';
const out = process.argv[3] ?? '.';
const stops = (process.argv[4] ?? '-1,0,2,4,6').split(',').map(Number);
const secs = Number(process.env.SECS ?? 5);
mkdirSync(out, { recursive: true });
const win = process.platform === 'win32';
const wsl = existsSync('/dev/dxg');
let exe = process.env.CHROME;
if (!exe && win) exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe) {
  const cache = join(homedir(), '.cache/ms-playwright');
  exe = readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort().reverse().map(d => join(cache, d, 'chrome-linux64/chrome')).find(existsSync);
}
const browser = await chromium.launch({
  executablePath: exe, headless: win,
  args: [...(win ? ['--use-angle=d3d11', '--enable-gpu'] : ['--use-gl=angle', '--use-angle=gl-egl']), '--ignore-gpu-blocklist', ...(process.env.UNCAPPED ? ['--disable-gpu-vsync', '--disable-frame-rate-limit'] : []), '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  env: { ...process.env, ...(wsl ? { GALLIUM_DRIVER: 'd3d12', MESA_LOADER_DRIVER_OVERRIDE: 'd3d12', LD_LIBRARY_PATH: '/usr/lib/wsl/lib' } : {}) },
});
const page = await browser.newPage({ viewport: { width: Number(process.env.W ?? 1440), height: Number(process.env.H ?? 900) }, deviceScaleFactor: Number(process.env.DPR ?? 1.5) });
page.setDefaultTimeout(120000);
const errors = [];
page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text().slice(0, 600)}`); });
page.on('pageerror', e => errors.push('[pageerror] ' + e.message));
// Compositor screenshots of a hardware canvas come back black under WSLg: grab the canvas in-frame instead.
async function shot(name) {
  const b64 = await page.evaluate(() => new Promise(res => requestAnimationFrame(() => {
    const src = document.getElementById('game'), c = document.createElement('canvas');
    c.width = 1280; c.height = Math.round(1280 * src.height / src.width);
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    res(c.toDataURL('image/jpeg', 0.9).split(',')[1]);
  })));
  writeFileSync(join(out, name + '.jpg'), Buffer.from(b64, 'base64'));
}
const t0 = Date.now();
console.log(await page.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'); return g.getParameter(g.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL); }));
await page.goto(url + (process.env.Q ? '?' + process.env.Q : ''));
await page.waitForFunction(() => !document.getElementById('ride').disabled, null, { timeout: 120000 });
console.log('ready after', ((Date.now() - t0) / 1000).toFixed(1), 's');
await page.evaluate(() => { window.__long = []; new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push(Math.round(e.duration)); }).observe({ type: 'longtask' }); });
await page.waitForTimeout(1500);
await shot('menu');
if (process.env.RIDE) await page.screenshot({ path: join(out, 'menu-ui.png') });
await page.evaluate(() => window.__long.splice(0));
await page.click("#ride"); await page.waitForTimeout(2700);
await page.keyboard.down('KeyW');
if (process.env.RIDE) {
  await page.evaluate(i => {
    const g = window.__ridgeline; g.autopilot.on = true; if (i >= 0) g.goto(i);
    const r = window.__ride = { d: [], slow: [], hole: 1e9, crashes: [], was: '', waits: 0 }; let last = performance.now(); const t0 = last;
    const f = () => { const n = performance.now(), dt = n - last; last = n;
      if (n - t0 > 1500 && !(window.__hold > n)) { r.d.push(dt); if (dt > 34) r.slow.push([Math.round(g.race.s), Math.round(dt)]); r.hole = Math.min(r.hole, g.terrain.holeRadius); if (!g.terrain.collidersReadyAt(g.bike.pos.x, g.bike.pos.z)) r.waits++; }
      if (g.race.state !== r.was) { r.was = g.race.state; if (r.was === 'crashed') r.crashes.push([Math.round(g.race.s), g.race.crashReason]); }
      requestAnimationFrame(f); }; f();
  }, stops[0]);
  const n = 5, part = (Number(process.env.RIDE) * 1000) / n;
  for (let i = 0; i < n; i++) {
    if (i === n - 2) await page.keyboard.press('KeyV');
    await page.waitForTimeout(part);
    await page.evaluate(() => { window.__hold = Infinity; });
    await page.screenshot({ path: join(out, `ride${i}.png`) });
    await page.evaluate(() => { window.__hold = performance.now() + 700; });
  }
  console.log('ride', JSON.stringify(await page.evaluate(() => { const g = window.__ridgeline, r = window.__ride, d = r.d.sort((a, b) => a - b), q = p => +d[Math.floor((d.length - 1) * p)].toFixed(1);
    return { fps: +(1000 * d.length / d.reduce((a, b) => a + b, 0)).toFixed(1), p50: q(.5), p95: q(.95), p99: q(.99), max: q(1), s: Math.round(g.race.s), minHole: Math.round(r.hole), waitedForGround: r.waits, crashes: r.crashes, slow: r.slow.slice(0, 20), perf: g.perf() }; })));
  await page.evaluate(() => window.__ridgeline.race.crash('Over the bars')); await page.waitForTimeout(1100);
  await page.screenshot({ path: join(out, 'crash.png') });
  await page.keyboard.press('KeyR'); await page.waitForTimeout(600); await page.keyboard.press('Escape'); await page.waitForTimeout(400);
  await page.screenshot({ path: join(out, 'pause.png') });
  await page.click('#pause-settings'); await page.waitForTimeout(300);
  await page.screenshot({ path: join(out, 'settings.png') });
  stops.length = 0;
}
for (const cp of stops) {
  await page.evaluate(i => { const r = window.__ridgeline; r.autopilot && (r.autopilot.on = true); r.goto ? r.goto(i) : (r.race.lastCheckpoint = i, r.race.respawn()); }, cp);
  await page.waitForTimeout(2500);
  const r = await page.evaluate(ms => new Promise(res => {
    const d = []; let last = performance.now(); const t = last;
    const f = () => { const n = performance.now(); d.push(n - last); last = n; if (n - t < ms) requestAnimationFrame(f); else {
      d.sort((a, b) => a - b); const q = p => d[Math.min(d.length - 1, Math.floor(d.length * p))];
      const g = window.__ridgeline;
      res({ fps: +(1000 * d.length / d.reduce((a, b) => a + b, 0)).toFixed(1), p50: +q(.5).toFixed(1), p95: +q(.95).toFixed(1), p99: +q(.99).toFixed(1), max: +q(1).toFixed(0), s: +g.race.s.toFixed(0), state: g.race.state, kmh: +(g.bike.speed * 3.6).toFixed(0), res: g.perf?.() });
    } }; requestAnimationFrame(f); }), secs * 1000);
  console.log('cp', cp, JSON.stringify(r));
  console.log('   main-thread long tasks (ms):', JSON.stringify(await page.evaluate(() => window.__long.splice(0))));
  await shot(`cp${cp}`);
}
console.log('errors:', errors.length ? '\n' + [...new Set(errors)].slice(0, 12).join('\n') : 'none');
await browser.close();
