import { Noise2D } from '../core/noise';
import { clamp, smoothstep } from '../core/math';
import { designJump, JumpDesign, JumpGeometry, landingY, minSpeedForGap } from './jumpMath';

/** Horizontal resolution of the course line (m). */
export const DS = 0.25;

export enum Surface { Slickrock = 0, Hardpack = 1, Loose = 2, Sand = 3 }

export interface SectionDef {
  name: string;
  length: number;
  grade: number;      // average fall per metre (positive = downhill)
  width: number;      // trail width (m)
  exposure: number;   // 0 = gentle shoulders, 1 = knife-edge with sheer drops
  depth: number;      // how far the sides fall before the valley floor (m)
  curv: number;       // max curvature (1/m)
  wiggle: number;     // curvature noise wavelength (m)
  switchbacks?: boolean;
  rollers?: { amp: number; wavelength: number };
  bank?: number;      // berm strength
  surface: Surface;
}

export const SECTIONS: SectionDef[] = [
  { name: 'Mesa Top', length: 260, grade: 0.05, width: 7, exposure: 0.15, depth: 25, curv: 0.004, wiggle: 120, surface: Surface.Hardpack },
  { name: 'Knife Ridge', length: 840, grade: 0.15, width: 3.2, exposure: 1.0, depth: 160, curv: 0.012, wiggle: 90, surface: Surface.Slickrock },
  { name: 'The Chutes', length: 700, grade: 0.2, width: 4, exposure: 0.55, depth: 120, curv: 0.085, wiggle: 70, switchbacks: true, bank: 0.35, surface: Surface.Loose },
  { name: 'Fin Gaps', length: 800, grade: 0.11, width: 3.0, exposure: 1.0, depth: 140, curv: 0.008, wiggle: 100, surface: Surface.Slickrock },
  { name: 'The Cliff', length: 400, grade: 0.12, width: 5, exposure: 0.8, depth: 200, curv: 0.006, wiggle: 120, surface: Surface.Slickrock },
  { name: 'Slickrock Flow', length: 700, grade: 0.09, width: 5, exposure: 0.35, depth: 60, curv: 0.02, wiggle: 55, rollers: { amp: 0.45, wavelength: 22 }, bank: 0.3, surface: Surface.Hardpack },
  { name: 'Kicker Line', length: 700, grade: 0.1, width: 6, exposure: 0.45, depth: 80, curv: 0.006, wiggle: 120, surface: Surface.Hardpack },
  { name: 'Canyon Run', length: 700, grade: 0.06, width: 6, exposure: 0.7, depth: 220, curv: 0.004, wiggle: 140, surface: Surface.Hardpack },
];

// Gap speeds come from ballistics (clear the gap landing ~1 m below the lip). Windows are narrow
// (~9%) like real freeride lines; an invisible approach governor nudges riders into the window.
const gap = (lipS: number, length: number, angleDeg: number, win = 1.09): JumpDesign => {
  const vMin = minSpeedForGap(length, angleDeg, 1.0) * 1.02;
  return { kind: 'gap', lipS, angleDeg, gap: length, vMin, vMax: vMin * win };
};
export const JUMPS: JumpDesign[] = [
  { kind: 'drop', lipS: 560, angleDeg: 0, vMin: 7, vMax: 7.8, dropH: 1.5 },
  gap(960, 7, 18),
  gap(1950, 10, 22),
  gap(2180, 13, 24),
  gap(2420, 11, 22),
  { kind: 'drop', lipS: 2800, angleDeg: -3, vMin: 10, vMax: 10.9, dropH: 6 },
  gap(3800, 12, 26, 1.07),
  gap(4020, 14, 28, 1.06),
  gap(4240, 16, 28, 1.06),
  gap(4680, 22, 30, 1.05),
];

export interface PlacedJump {
  design: JumpDesign;
  geo: JumpGeometry;
  sStart: number;   // kicker start
  sLip: number;
  sLand: number;    // landing start
  sEnd: number;     // end of run-out
}

export interface CourseParams { width: number; exposure: number; depth: number; bank: number; surface: Surface; section: number; }

export interface LegHit { s: number; d: number; dist: number; }

const START_Y = 1000;
const BLEND = 30;
const WINDOW = 80;      // leg window for multi-leg terrain union (m)

export class Course {
  readonly n: number;
  readonly length: number;
  readonly x: Float32Array;
  readonly z: Float32Array;
  readonly y: Float32Array;
  readonly heading: Float32Array;
  readonly kappa: Float32Array;
  readonly jumps: PlacedJump[] = [];
  readonly sectionStart: number[] = [];
  readonly checkpoints: number[] = [];
  readonly startS = 6;
  readonly finishS: number;
  private coarseStride = 16;
  private refPts: { x: number; z: number; y: number }[] = [];

  constructor(seed = 1337) {
    const noise = new Noise2D(seed);
    let total = 0;
    for (const sec of SECTIONS) { this.sectionStart.push(total); total += sec.length; }
    this.length = total + 120; // run-out beyond the finish
    this.finishS = total - 30;
    this.n = Math.ceil(this.length / DS) + 1;
    const n = this.n;
    this.x = new Float32Array(n); this.z = new Float32Array(n); this.y = new Float32Array(n);
    this.heading = new Float32Array(n); this.kappa = new Float32Array(n);

    // ---- plan view: integrate curvature ----
    let psi = 0, px = 0, pz = 0;
    for (let i = 0; i < n; i++) {
      const s = i * DS;
      const k = this.curvatureAt(s, psi, noise);
      this.kappa[i] = k;
      this.x[i] = px; this.z[i] = pz; this.heading[i] = psi;
      psi += k * DS;
      px += Math.sin(psi) * DS;
      pz -= Math.cos(psi) * DS;
    }

    // ---- profile: base slope + stamped jumps ----
    const sorted = [...JUMPS].sort((a, b) => a.lipS - b.lipS);
    let cur = START_Y;
    let i = 0;
    let ji = 0;
    while (i < n) {
      const s = i * DS;
      const jd = sorted[ji];
      if (jd && s > jd.lipS - 60) { // no kicker is longer than 60 m; designing the jump is the slow part
        const approach = this.baseSlope(s);
        const geo = designJump(jd, approach);
        const sStart = jd.lipS - geo.kickerLen;
        if (s >= sStart) {
          const yA = cur;
          const exitSlope = this.baseSlope(sStart + geo.totalLen);
          const count = Math.ceil(geo.totalLen / DS);
          for (let k = 0; k < count && i < n; k++, i++) {
            this.y[i] = yA + jumpProfile(k * DS, geo, approach, exitSlope);
          }
          cur = this.y[i - 1];
          this.jumps.push({ design: jd, geo, sStart, sLip: jd.lipS, sLand: jd.lipS + geo.xLand, sEnd: sStart + geo.totalLen });
          ji++;
          continue;
        }
      }
      cur += this.baseSlope(s) * DS;
      this.y[i] = cur;
      i++;
    }

    // ---- checkpoints every ~500 m, never inside a jump ----
    for (let s = 500; s < this.finishS - 100; s += 500) {
      let c = s;
      for (const j of this.jumps) if (c > j.sStart - 25 && c < j.sEnd + 10) c = j.sEnd + 10;
      this.checkpoints.push(c);
    }

    // ---- coarse reference points for far-terrain elevation ----
    for (let s = 0; s < this.length; s += 150) {
      const k = Math.floor(s / DS);
      this.refPts.push({ x: this.x[k], z: this.z[k], y: this.y[k] });
    }
  }

  sectionIndex(s: number): number {
    let idx = 0;
    for (let i = 0; i < this.sectionStart.length; i++) if (s >= this.sectionStart[i]) idx = i;
    return idx;
  }

  /** Blend a numeric section property across boundaries. */
  private blendProp(s: number, get: (d: SectionDef) => number): number {
    const i = this.sectionIndex(s);
    const v = get(SECTIONS[i]);
    const start = this.sectionStart[i];
    const end = start + SECTIONS[i].length;
    if (i > 0 && s < start + BLEND) {
      const t = smoothstep(start - BLEND, start + BLEND, s);
      return get(SECTIONS[i - 1]) * (1 - t) + v * t;
    }
    if (i < SECTIONS.length - 1 && s > end - BLEND) {
      const t = smoothstep(end - BLEND, end + BLEND, s);
      return v * (1 - t) + get(SECTIONS[i + 1]) * t;
    }
    return v;
  }

  private jumpWindow(s: number, before: number, after: number): number {
    let w = 0;
    for (const j of JUMPS) {
      const a = j.lipS - before, b = j.lipS + after;
      w = Math.max(w, smoothstep(a - 20, a, s) * (1 - smoothstep(b, b + 20, s)));
    }
    return w;
  }

  private curvatureAt(s: number, psi: number, noise: Noise2D): number {
    const i = this.sectionIndex(s);
    const sec = SECTIONS[i];
    let k: number;
    if (sec.switchbacks) {
      // straight legs joined by hairpins (~150°)
      const local = s - this.sectionStart[i];
      const leg = 64, turn = 2.6 / sec.curv;
      const period = leg + turn;
      const idx = Math.floor(local / period);
      const ph = local - idx * period;
      const dir = idx % 2 === 0 ? 1 : -1;
      // ramp in and out entirely inside the period (ph wraps to 0 at the period boundary)
      const inTurn = smoothstep(leg - 10, leg, ph) * (1 - smoothstep(period - 10, period, ph));
      k = dir * sec.curv * inTurn;
      const edge = smoothstep(this.sectionStart[i], this.sectionStart[i] + 20, s) *
        (1 - smoothstep(this.sectionStart[i] + sec.length - 30, this.sectionStart[i] + sec.length, s));
      k *= edge;
    } else {
      k = this.blendProp(s, d => d.curv) * noise.n(s / this.blendProp(s, d => d.wiggle), 7.31);
    }
    k += -0.0015 * psi;                      // gentle restoring toward the main fall line
    k *= 1 - this.jumpWindow(s, 70, 60);     // jumps are on straights
    return k;
  }

  /** dy/ds of the natural line (negative = downhill), incl. rollers. */
  baseSlope(s: number): number {
    let m = -this.blendProp(s, d => d.grade);
    const sec = SECTIONS[this.sectionIndex(s)];
    if (sec.rollers) {
      const w = 1 - this.jumpWindow(s, 40, 40);
      const ph = (2 * Math.PI * s) / sec.rollers.wavelength;
      m += sec.rollers.amp * ((2 * Math.PI) / sec.rollers.wavelength) * Math.cos(ph) * w;
    }
    return m;
  }

  params(s: number): CourseParams {
    const sec = this.sectionIndex(s);
    const k = this.kappaAt(s);
    const bankStrength = this.blendProp(s, d => d.bank ?? 0);
    return {
      width: this.blendProp(s, d => d.width),
      exposure: this.blendProp(s, d => d.exposure),
      depth: this.blendProp(s, d => d.depth),
      bank: bankStrength * clamp(k * 25, -1, 1),
      surface: SECTIONS[sec].surface,
      section: sec,
    };
  }

  private idx(s: number): [number, number] {
    const f = clamp(s / DS, 0, this.n - 1.001);
    const i = Math.floor(f);
    return [i, f - i];
  }
  yAt(s: number): number { const [i, t] = this.idx(s); return this.y[i] * (1 - t) + this.y[i + 1] * t; }
  xAt(s: number): number { const [i, t] = this.idx(s); return this.x[i] * (1 - t) + this.x[i + 1] * t; }
  zAt(s: number): number { const [i, t] = this.idx(s); return this.z[i] * (1 - t) + this.z[i + 1] * t; }
  headingAt(s: number): number { const [i, t] = this.idx(s); return this.heading[i] * (1 - t) + this.heading[i + 1] * t; }
  kappaAt(s: number): number { const [i] = this.idx(s); return this.kappa[i]; }
  slopeAt(s: number): number { return (this.yAt(s + 0.5) - this.yAt(s - 0.5)); }

  /** 1 on a shaped jump (kicker → end of run-out), fading over 4 m: jump lines are groomed, not raw rock. */
  groomed(s: number): number {
    let g = 0;
    for (const j of this.jumps) {
      if (s < j.sStart - 4 || s > j.sEnd + 4) continue;
      g = Math.max(g, smoothstep(j.sStart - 4, j.sStart, s) * (1 - smoothstep(j.sEnd, j.sEnd + 4, s)));
    }
    return g;
  }

  /** Is s within a jump's air zone (between lip and landing)? */
  jumpAt(s: number): PlacedJump | undefined {
    return this.jumps.find(j => s >= j.sStart - 80 && s <= j.sEnd);
  }

  /** Coarse sample indices within an axis-aligned box expanded by R. */
  gatherCandidates(minX: number, minZ: number, maxX: number, maxZ: number, R: number): Int32Array {
    const out: number[] = [];
    for (let i = 0; i < this.n; i += this.coarseStride) {
      const x = this.x[i], z = this.z[i];
      if (x >= minX - R && x <= maxX + R && z >= minZ - R && z <= maxZ + R) out.push(i);
    }
    return Int32Array.from(out);
  }

  /**
   * Nearest point of each separate "leg" (80 m window) of the course within R.
   * Returns count written to `out`.
   */
  queryLegs(x: number, z: number, cand: Int32Array, R: number, out: LegHit[]): number {
    let count = 0;
    let curWin = -1, bestI = -1, bestD = Infinity;
    const R2 = R * R;
    const flush = () => {
      if (bestI < 0 || bestD > R2 * 1.3) return;
      const hit = this.refine(x, z, bestI);
      if (hit.dist <= R) {
        if (!out[count]) out[count] = { s: 0, d: 0, dist: 0 };
        out[count].s = hit.s; out[count].d = hit.d; out[count].dist = hit.dist;
        count++;
      }
    };
    for (let c = 0; c < cand.length; c++) {
      const i = cand[c];
      const win = Math.floor((i * DS) / WINDOW);
      if (win !== curWin) { flush(); curWin = win; bestI = -1; bestD = Infinity; }
      const dx = this.x[i] - x, dz = this.z[i] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD) { bestD = d2; bestI = i; }
    }
    flush();
    return count;
  }

  private refine(x: number, z: number, ci: number): LegHit {
    const lo = Math.max(0, ci - this.coarseStride), hi = Math.min(this.n - 1, ci + this.coarseStride);
    let bi = lo, bd = Infinity;
    for (let i = lo; i <= hi; i++) {
      const dx = this.x[i] - x, dz = this.z[i] - z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bd) { bd = d2; bi = i; }
    }
    // project onto the better of the two adjacent segments
    let best: LegHit = { s: bi * DS, d: 0, dist: Math.sqrt(bd) };
    let bestDist = Infinity;
    for (const [a, b] of [[bi - 1, bi], [bi, bi + 1]]) {
      if (a < 0 || b >= this.n) continue;
      const ax = this.x[a], az = this.z[a];
      const ex = this.x[b] - ax, ez = this.z[b] - az;
      const len2 = ex * ex + ez * ez;
      const t = len2 > 0 ? clamp(((x - ax) * ex + (z - az) * ez) / len2, 0, 1) : 0;
      const sx = ax + ex * t, sz = az + ez * t;
      const dx = x - sx, dz = z - sz;
      const dist = Math.hypot(dx, dz);
      if (dist < bestDist) {
        bestDist = dist;
        const h = this.heading[a] * (1 - t) + this.heading[b] * t;
        // heading dir (sinψ, −cosψ); right = (cosψ, sinψ)
        best = { s: (a + t) * DS, d: dx * Math.cos(h) + dz * Math.sin(h), dist };
      }
    }
    return best;
  }

  /** Smooth reference elevation field (inverse-distance weighted course height). */
  refY(x: number, z: number): number {
    let ws = 0, ys = 0;
    for (const p of this.refPts) {
      const d2 = (p.x - x) ** 2 + (p.z - z) ** 2 + 400 * 400;
      const w = 1 / (d2 * d2);
      ws += w; ys += w * p.y;
    }
    return ys / ws;
  }

  /** Nearest course distance s to a world position, searching around a hint. */
  locate(x: number, z: number, hint: number, range = 60): number {
    const a = Math.max(0, Math.floor((hint - range) / DS));
    const b = Math.min(this.n - 1, Math.ceil((hint + range) / DS));
    let bi = a, bd = Infinity;
    for (let i = a; i <= b; i += 2) {
      const d2 = (this.x[i] - x) ** 2 + (this.z[i] - z) ** 2;
      if (d2 < bd) { bd = d2; bi = i; }
    }
    return bi * DS;
  }
}

/** Height profile of a jump relative to the kicker start, at local distance t. */
export function jumpProfile(t: number, g: JumpGeometry, m0: number, mExit: number): number {
  const m1 = Math.tan(g.theta);
  if (t <= g.kickerLen) return m0 * t + ((m1 - m0) * t * t) / (2 * g.kickerLen);
  const x = t - g.kickerLen; // from lip
  if (x < g.xLand) {
    // the void: gaps are deep chasms, drops have a pit at the cliff base
    return g.yLip + voidDepth(g);
  }
  if (x <= g.xLand + g.landLen) return g.yLip + landingY(g, x);
  const r = Math.min(x - g.xLand - g.landLen, g.runoutLen);
  const yR = g.yLip + g.landing[g.landing.length - 1];
  return yR + g.landSlope * r + ((mExit - g.landSlope) * r * r) / (2 * g.runoutLen);
}

function voidDepth(g: JumpGeometry): number {
  // gap: a chasm well below both lip and landing; drop: a face straight down to a shelf level with the landing start
  return g.kind === 'gap' ? Math.min(g.yLand, 0) - 28 : g.yLand;
}
