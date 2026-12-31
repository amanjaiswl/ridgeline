import { describe, expect, it } from 'vitest';
import { ChunkBuilder, CHUNK } from '../src/terrain/chunkBuilder';

// Boulders are solid in the game but not in the ride simulation, so prove none can reach the riding line.
describe('boulders', () => {
  const b = new ChunkBuilder(), c = b.course;
  const keys = new Set<string>();
  for (let s = c.startS; s <= c.finishS; s += 4) keys.add(`${Math.floor(c.xAt(s) / CHUNK)},${Math.floor(c.zAt(s) / CHUNK)}`);
  const all = [...keys];
  it.each([0, 1, 2, 3])('leave the trail clear (quarter %i)', q => {
    let n = 0; const bad: string[] = [];
    for (let i = q; i < all.length; i += 4) {
      const [ix, iz] = all[i].split(',').map(Number), o = b.build({ id: 0, ix, iz, seg: 128, scatter: true }).boulders;
      for (let k = 0; k < o.length; k += 4) {
        const x = ix * CHUNK + o[k], z = iz * CHUNK + o[k + 2]; let best = Infinity, at = 0; n++;
        for (let s = c.startS; s <= c.finishS; s += 1) { const d = Math.hypot(c.xAt(s) - x, c.zAt(s) - z); if (d < best) { best = d; at = s; } }
        if (best - o[k + 3] < c.params(at).width / 2 - 0.35) bad.push(`s=${at} d=${best.toFixed(1)} r=${o[k + 3].toFixed(2)}`);
      }
    }
    expect(n).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  }, 60000);
});
