import RAPIER from '@dimforge/rapier3d-compat';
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
    expect(Object.values(d.props).reduce((n, p) => n + p.colors.length / 3, 0)).toBeGreaterThan(200);
    for (let i = 0; i < d.positions.length; i++) if (!Number.isFinite(d.positions[i])) throw new Error('non-finite vertex ' + i);
    console.log(`chunk build ${ms.toFixed(0)} ms`, Object.entries(d.props).map(([k, p]) => `${k} ${p.colors.length / 3}`).join(', '));
    expect(ms).toBeLessThan(3000);
  });

  it('the heightfield collider is the same surface as the rendered triangles', async () => {
    await RAPIER.init();
    const ix = Math.floor(c.xAt(1200) / CHUNK), iz = Math.floor(c.zAt(1200) / CHUNK);
    const d = b.build({ id: 1, ix, iz, seg: 128, scatter: true });
    const A = new RAPIER.World({ x: 0, y: 0, z: 0 }), B = new RAPIER.World({ x: 0, y: 0, z: 0 });
    A.createCollider(RAPIER.ColliderDesc.trimesh(d.positions.slice(0, d.gridVerts * 3), d.indices.slice(0, d.gridIndexCount)));
    B.createCollider(RAPIER.ColliderDesc.heightfield(128, 128, d.heights, { x: CHUNK, y: 1, z: CHUNK }).setTranslation(CHUNK / 2, 0, CHUNK / 2));
    A.step(); B.step();
    let normalOff = 0;
    for (let i = 0; i < 2000; i++) {
      const ray = new RAPIER.Ray({ x: 0.5 + (i * 7.3148271) % 127, y: 3000, z: 0.5 + (i * 3.7711943) % 127 }, { x: 0, y: -1, z: 0 });
      const ha = A.castRayAndGetNormal(ray, 5000, true)!, hb = B.castRayAndGetNormal(ray, 5000, true)!;
      expect(Math.abs(ha.timeOfImpact - hb.timeOfImpact)).toBeLessThan(0.02);
      if (ha.normal.y * hb.normal.y + ha.normal.x * hb.normal.x + ha.normal.z * hb.normal.z < 0.999) normalOff++;
    }
    console.log('normals differing (rays on a shared edge):', normalOff);
    expect(normalOff).toBeLessThan(20); // a wrong diagonal would be ~1000
  });
});
