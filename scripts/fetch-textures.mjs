// Downloads the CC0 photoscanned terrain materials from Poly Haven into public/textures/<id>/.
// Usage: node scripts/fetch-textures.mjs [res=1k]
// Licence: all assets are CC0 (https://polyhaven.com/license) — see public/textures/CREDITS.md.
import { mkdir, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';

const RES = process.argv[2] ?? '1k';
// layer → asset; maps: diffuse (sRGB), GL normal, ARM (AO/rough/metal packed)
// order = texture-array layer: 0 trail, 1 sand, 2 ledge/strata, 3 slickrock, 4 cliff
export const ASSETS = ['rocky_trail_02', 'red_sand', 'cliff_side', 'red_sandstone_pavement', 'red_sandstone_wall'];
const MAPS = { diff: 'Diffuse', nor_gl: 'nor_gl', arm: 'arm' };

const out = join(process.cwd(), 'public/textures');
for (const id of ASSETS) {
  const files = await (await fetch(`https://api.polyhaven.com/files/${id}`)).json();
  await mkdir(join(out, id), { recursive: true });
  for (const [short, key] of Object.entries(MAPS)) {
    const entry = files[key]?.[RES]?.jpg ?? files[key]?.[RES]?.png;
    if (!entry) { console.warn(`missing ${id} ${key} ${RES}`); continue; }
    const dest = join(out, id, `${short}.${entry.url.endsWith('.png') ? 'png' : 'jpg'}`);
    try { await access(dest); console.log('have', dest); continue; } catch {}
    const buf = Buffer.from(await (await fetch(entry.url)).arrayBuffer());
    await writeFile(dest, buf);
    console.log('got', dest, (buf.length / 1024).toFixed(0) + ' KB');
  }
}
await writeFile(join(out, 'CREDITS.md'), `# Terrain textures\n\nAll from [Poly Haven](https://polyhaven.com), licensed CC0 (public domain).\n\n${ASSETS.map(a => `- ${a} — https://polyhaven.com/a/${a}`).join('\n')}\n`);
