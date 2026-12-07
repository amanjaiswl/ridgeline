import { describe, expect, it } from 'vitest';
import { ChunkBuilder, CHUNK } from '../src/terrain/chunkBuilder';

describe('terrain', () => {
  const b = new ChunkBuilder();
  const c = b.course;

  it('ground on the trail centreline matches the course profile', () => {
    for (const s of [50, 400, 1300, 2000, 3300, 4500]) {
      if (c.jumpAt(s)) continue;
      const x = c.xAt(s), z = c.zAt(s);
      const h = b.terrain.height(x, z, null);
      expect(Math.abs(h - c.yAt(s))).toBeLessThan(0.35);
    }
  });

  it('ridge sections are exposed: ground 12 m to the side is far below the trail', () => {
    const s = 700; // Knife Ridge
    const x = c.xAt(s), z = c.zAt(s), hd = c.headingAt(s);
    const rx = Math.cos(hd), rz = Math.sin(hd);
    const left = b.terrain.height(x - rx * 12, z - rz * 12, null);
    const right = b.terrain.height(x + rx * 12, z + rz * 12, null);
    expect(c.yAt(s) - left).toBeGreaterThan(6);
    expect(c.yAt(s) - right).toBeGreaterThan(6);
  });

  it('gap jumps have a void between lip and landing', () => {
    const j = c.jumps.find(j => j.design.kind === 'gap' && (j.design.gap ?? 0) >= 10)!;
    const sMid = j.sLip + j.geo.xLand / 2;
    const h = b.terrain.height(c.xAt(sMid), c.zAt(sMid), null);
    expect(c.yAt(j.sLip) - h).toBeGreaterThan(10);
  });

  it('builds a full-res chunk in reasonable time', () => {
    const ix = Math.floor(c.xAt(300) / CHUNK), iz = Math.floor(c.zAt(300) / CHUNK);
    const t0 = performance.now();
    const d = b.build({ id: 1, ix, iz, seg: 128, scatter: true });
    const ms = performance.now() - t0;
    expect(d.gridVerts).toBe(129 * 129);
    expect(d.rocks.length).toBeGreaterThan(0);
    for (let i = 0; i < d.positions.length; i++) expect(Number.isFinite(d.positions[i])).toBe(true);
    console.log(`chunk build ${ms.toFixed(0)} ms, rocks ${d.rocks.length / 6}, scrub ${d.scrub.length / 5}`);
    expect(ms).toBeLessThan(3000);
  });
});
