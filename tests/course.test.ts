import { dragForce, P } from '../src/physics/params';
import { describe, expect, it } from 'vitest';
import { Course, JUMPS, DS } from '../src/terrain/course';
import { designJump, simulateLanding, trajY, distanceForDrop } from '../src/terrain/jumpMath';

describe('jump maths', () => {
  it('trajectory at the landing point matches the designed landing height', () => {
    const v = 14, th = (38 * Math.PI) / 180;
    expect(trajY(0, v, th)).toBe(0);
    // 21.9 m canyon gap at 38°: needs roughly 13–15 m/s to clear without dropping far
    const yAt = trajY(21.9, 14, th);
    expect(yAt).toBeGreaterThan(-6);
    expect(yAt).toBeLessThan(2);
  });

  it('drop distance solves the quadratic', () => {
    const x = distanceForDrop(7, 10, 0);
    expect(trajY(x, 10, 0)).toBeCloseTo(-7, 5);
  });

  for (const j of JUMPS) {
    it(`${j.kind} @${j.lipS} m is landable across [vMin, vMax]`, () => {
      const g = designJump(j, -0.15);
      for (let k = 0; k <= 10; k++) {
        const v = j.vMin + ((j.vMax - j.vMin) * k) / 10;
        const { x, vPerp } = simulateLanding(g, v);
        // sweet spot (governor target band) is soft; the top of the window is a heavy-but-clean hit
        expect(vPerp).toBeLessThan(k <= 6 ? 4.0 : 5.5);
        expect(x).toBeLessThan(g.xLand + g.landLen); // lands on the landing, not the run-out
        expect(x - g.xLand).toBeGreaterThan(3.0);     // pitched-down bike: rear wheel still clears the knuckle (+1 m collider grid)
      }
      // 5% over the window is a bottom-out, still under the 7.8 m/s crash threshold
      const fast = simulateLanding(g, j.vMax * 1.05);
      expect(fast.vPerp).toBeLessThan(7.5);
      expect(Math.atan(-g.landSlope)).toBeLessThan((43 * Math.PI) / 180);
    });
  }
});

describe('course', () => {
  const c = new Course(1337);
  it('is ~5 km long and drops 700–1300 m', () => {
    expect(c.finishS).toBeGreaterThan(4800);
    const drop = c.yAt(c.startS) - c.yAt(c.finishS);
    expect(drop).toBeGreaterThan(700);
    expect(drop).toBeLessThan(1300);
  });
  it('places every jump', () => {
    expect(c.jumps.length).toBe(JUMPS.length);
  });
  it('horizontal step is DS', () => {
    const i = 1000;
    expect(Math.hypot(c.x[i + 1] - c.x[i], c.z[i + 1] - c.z[i])).toBeCloseTo(DS, 3);
  });
  it('queryLegs finds the trail under a point on it', () => {
    const s = 1234;
    const x = c.xAt(s), z = c.zAt(s);
    const cand = c.gatherCandidates(x - 1, z - 1, x + 1, z + 1, 50);
    const out: any[] = [];
    const n = c.queryLegs(x, z, cand, 50, out);
    expect(n).toBeGreaterThan(0);
    const best = out.slice(0, n).sort((a, b) => a.dist - b.dist)[0];
    expect(Math.abs(best.s - s)).toBeLessThan(1);
    expect(Math.abs(best.d)).toBeLessThan(0.05);
  });
  it('checkpoints avoid jumps', () => {
    for (const cp of c.checkpoints) for (const j of c.jumps) expect(cp < j.sStart - 25 || cp > j.sEnd).toBe(true);
  });
});

describe('every jump can be reached at speed', () => {
  // The canyon run was once deep sand: the last gap needs ~15 m/s and sand tops out at ~11, so the game had no finish.
  const c = new Course(1337);
  it('approaches are on surfaces and grades that hold the design speed', () => {
    for (const j of c.jumps) {
      const p = c.params(j.sLip - 40);
      const slope = (c.yAt(j.sLip - 90) - c.yAt(j.sLip - 10)) / 80;
      const v = j.design.vMin;
      // pedal power + gravity must beat rolling + drag at take-off speed
      const drive = P.mass * 9.81 * slope + Math.min(P.pedalPower / v, P.pedalMaxForce);
      const resist = P.crr[p.surface] * P.mass * 9.81 + dragForce(v, P.cdaAttack);
      expect(drive, `jump at ${j.sLip}`).toBeGreaterThan(resist);
    }
  });
});
