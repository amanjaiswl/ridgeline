import { Noise2D, terrace } from '../core/noise';
import { clamp, lerp, smax, smoothstep } from '../core/math';
import { Course, LegHit } from './course';

/** Radius around the course where course-shaped terrain dominates (m). */
export const COURSE_R = 520;

/**
 * Deterministic terrain height function shared by the bake/worker and tests.
 * The course line is carved on the crest of ridges whose sides fall away with an
 * exposure-dependent profile; sandstone strata terrace the slopes; beyond ~300 m the
 * terrain blends into a canyon-and-mesa backdrop.
 */
export class Terrain {
  readonly n1: Noise2D;
  readonly n2: Noise2D;
  readonly n3: Noise2D;
  private legs: LegHit[] = [];

  constructor(readonly course: Course, seed = 7) {
    this.n1 = new Noise2D(seed);
    this.n2 = new Noise2D(seed + 101);
    this.n3 = new Noise2D(seed + 202);
  }

  /** Height of one course leg's ridge at a point. */
  legHeight(x: number, z: number, leg: LegHit): { h: number; trail: number } {
    const c = this.course;
    const p = c.params(leg.s);
    const ty = c.yAt(leg.s);
    // irregular trail edges — the wobble fades out within 3 m of the edge: applied to the whole flank it
    // slid every wall sideways ±0.5 m every few metres, which on a 3:1 face creased it like crumpled foil
    const ad = leg.dist; // true distance (not just lateral) so neighbouring legs fall away correctly
    const e0 = ad - p.width * 0.5;
    const dd = Math.max(0, e0 - 0.5 * this.n2.n(x * 0.13, z * 0.13) * (1 - smoothstep(0, 3, e0)));

    // trail surface: banked in turns, tiny rocky texture
    // physical micro-relief stays below suspension sag (~4 cm) so tyres keep contact; finer rock texture lives in the normal maps
    const micro = (0.02 * this.n3.n(x * 1.7, z * 1.7) + 0.008 * this.n3.n(x * 5.1, z * 5.1)) * (1 - 0.85 * c.groomed(leg.s));
    const trailY = ty - p.bank * leg.d + micro;

    // ridge flanks: steeper and more broken with exposure
    const steep = lerp(0.32, 1.75, p.exposure);
    // smooth body: ridged noise here creased every wall into crumpled foil — real canyon walls are smooth
    // masses cut by horizontal bedding (the terrace below), with only a little ridged break-up
    const broken = 0.5 + 0.5 * this.n1.fbm(x * 0.012, z * 0.012, 3);
    let nat = ty - steep * Math.pow(dd, 1.16) * (0.8 + 0.4 * broken);
    // buttresses and alcoves along the flanks (broad), plus a faint ridged edge
    nat += Math.min(dd, 30) * (0.10 * this.n2.fbm(x * 0.03, z * 0.03, 2) + 0.03 * (this.n1.ridged(x * 0.05, z * 0.05, 2) - 0.45));
    // valley floor
    // valley floor: local to this leg, falling away beyond ~60 m so distant legs never prop up the ground
    const floor = ty - p.depth + 18 * this.n2.fbm(x / 260, z / 260, 3) - 0.7 * Math.max(0, dd - 60);
    nat = smax(nat, floor, 10);
    // sandstone strata: flat benches, sheer risers
    const strata = smoothstep(4, 16, dd);
    // bedding: sheer risers + benches (Entrada/Navajo sets of ~4-9 m), bed thickness wanders a little
    if (strata > 0) {
      const bed = 6.5 + 2.0 * this.n2.n(x / 300, z / 300);
      nat = lerp(nat, terrace(nat + 2.5 * this.n3.n(x / 90, z / 90), bed, 0.36), strata); // risers a 1 m grid can still resolve
    }

    const shoulder = smoothstep(0, 1.6, dd);
    return { h: lerp(trailY, nat, shoulder), trail: 1 - smoothstep(0, 0.8, dd) };
  }

  /** Distant canyon country: mesas, buttes and a deep wash. */
  farHeight(x: number, z: number): number {
    const ref = this.course.refY(x, z);
    const m = this.n1.fbm(x / 1700, z / 1700, 4);
    const mesa = smoothstep(0.02, 0.22, m);
    let h = ref - 240 + mesa * 430;
    h += this.n2.ridged(x / 520, z / 520, 4) * 110 * (1 - mesa);
    h += this.n3.fbm(x / 140, z / 140, 3) * 10;
    return terrace(h, 16, 0.75);
  }

  /**
   * Full height. `cand` are course candidates from course.gatherCandidates for the
   * area being evaluated (see TerrainWorker); pass null to search the whole course.
   */
  height(x: number, z: number, cand: Int32Array | null): number {
    return this.sample(x, z, cand).h;
  }

  sample(x: number, z: number, cand: Int32Array | null): { h: number; trail: number; dist: number; s: number; d: number } {
    const c = this.course;
    const cands = cand ?? c.gatherCandidates(x, z, x, z, COURSE_R);
    const n = c.queryLegs(x, z, cands, COURSE_R, this.legs);
    if (n === 0) return { h: this.farHeight(x, z), trail: 0, dist: Infinity, s: -1, d: 30 };
    // group consecutive windows of the same physical leg (|Δs| < 130 m): nearest wins inside a
    // group (no plateau bleeding past a window's end); separate legs combine with a smooth union
    let h = -Infinity, trail = 0, minDist = Infinity, s = -1, d = 30;
    let gBest = -1, gS = -1e9;
    const flush = () => {
      if (gBest < 0) return;
      const leg = this.legs[gBest];
      const r = this.legHeight(x, z, leg);
      h = h === -Infinity ? r.h : smax(h, r.h, 3);
      if (leg.dist < minDist) { minDist = leg.dist; trail = r.trail; s = leg.s; d = leg.d; }
    };
    for (let i = 0; i < n; i++) {
      const leg = this.legs[i];
      if (gBest >= 0 && Math.abs(leg.s - gS) < 130) {
        if (leg.dist < this.legs[gBest].dist) gBest = i;
      } else { flush(); gBest = i; }
      gS = leg.s;
    }
    flush();
    const w = smoothstep(240, COURSE_R - 20, minDist);
    if (w > 0) h = lerp(h, this.farHeight(x, z), w);
    return { h, trail, dist: minDist, s, d };
  }
}

// ---------- colour (linear RGB) ----------
const srgb = (r: number, g: number, b: number): [number, number, number] =>
  [Math.pow(r / 255, 2.2), Math.pow(g / 255, 2.2), Math.pow(b / 255, 2.2)];

const C_DEEP = srgb(132, 66, 44);      // deep red sandstone
const C_ORANGE = srgb(188, 112, 72);    // orange band
const C_CREAM = srgb(188, 170, 146);   // bleached cap-rock band (iron leached out)
/** mid-band rock colour; the shader multiplies by strata(y) / STRATA_MID */
export const STRATA_MID: [number, number, number] = [(C_DEEP[0] + C_ORANGE[0]) / 2, (C_DEEP[1] + C_ORANGE[1]) / 2, (C_DEEP[2] + C_ORANGE[2]) / 2];
export const STRATA_COLS = { deep: C_DEEP, orange: C_ORANGE, cream: C_CREAM };
const C_VARNISH = srgb(70, 40, 30);    // desert varnish streaks
const C_SAND = srgb(180, 132, 98);     // red dune sand (linear ≈ .45,.24,.13)
const C_TRAIL = srgb(178, 128, 96);    // packed dust (real trail dirt is darker than it looks)
const C_RUT = srgb(156, 108, 80);       // worn line
const C_SCRUB = srgb(96, 96, 66);      // sage/scrub patches

/**
 * Albedo for a vertex. `slope` = 1 − normal.y. Writes into out[o..o+2].
 */
export function terrainColor(t: Terrain, x: number, z: number, h: number, slope: number, trail: number, out: Float32Array, o: number) {
  const n = t.n3;
  // strata bands follow elevation, warped so they meander like real bedding planes
  // strata bands are coloured per PIXEL in the terrain shader (per-vertex bands alias into white shards on
  // steep walls, where neighbouring vertices are metres apart in height); here: the neutral mid-band rock
  let r = STRATA_MID[0], g = STRATA_MID[1], b = STRATA_MID[2];
  void h;

  // varnish streaks on steep faces
  const steep = smoothstep(0.35, 0.8, slope);
  const streak = smoothstep(0.3, 0.8, n.n(x * 0.035, h * 0.01 + z * 0.035)) * steep;
  r = lerp(r, C_VARNISH[0], streak * 0.75); g = lerp(g, C_VARNISH[1], streak * 0.75); b = lerp(b, C_VARNISH[2], streak * 0.75);

  // sand collects on flats, scrub on gentle benches
  const flat = 1 - smoothstep(0.08, 0.3, slope);
  const sandAmt = flat * smoothstep(-0.2, 0.5, n.fbm(x / 45, z / 45, 3));
  r = lerp(r, C_SAND[0], sandAmt * 0.8); g = lerp(g, C_SAND[1], sandAmt * 0.8); b = lerp(b, C_SAND[2], sandAmt * 0.8);
  const scrub = flat * smoothstep(0.35, 0.6, n.fbm(x / 9 + 40, z / 9, 2)) * (1 - trail) * 0.5;
  r = lerp(r, C_SCRUB[0], scrub); g = lerp(g, C_SCRUB[1], scrub); b = lerp(b, C_SCRUB[2], scrub);

  // the trail: packed dust with a darker worn line
  if (trail > 0) {
    const rut = 0.35 + 0.35 * n.n(x * 0.7, z * 0.7);
    r = lerp(r, lerp(C_TRAIL[0], C_RUT[0], rut), trail); g = lerp(g, lerp(C_TRAIL[1], C_RUT[1], rut), trail); b = lerp(b, lerp(C_TRAIL[2], C_RUT[2], rut), trail);
  }
  // fine mottling
  const mott = 0.93 + 0.12 * (0.5 + 0.5 * n.n(x * 0.15, z * 0.15));
  out[o] = clamp(r * mott, 0, 1); out[o + 1] = clamp(g * mott, 0, 1); out[o + 2] = clamp(b * mott, 0, 1);
}

/**
 * Texture-layer weights for a vertex: (trail, sand, ledge/strata, slickrock). Cliff is chosen in the shader
 * from the pixel's slope. Same masks as the macro colour so photo detail and art direction agree.
 */
export function terrainMaterialWeights(t: Terrain, x: number, z: number, h: number, slope: number, trail: number, out: Float32Array, o: number) {
  const n = t.n3;
  const flat = 1 - smoothstep(0.08, 0.3, slope);
  const sand = flat * smoothstep(-0.2, 0.5, n.fbm(x / 45, z / 45, 3)) * (1 - trail);
  // ledges: broken strata benches on moderate slopes and where the cap-rock band outcrops
  const warp = n.fbm(x / 160, z / 160, 2) * 2.0;
  const band2 = 0.5 + 0.5 * Math.sin(h * 0.61 + warp * 1.5);
  const ledge = Math.max(smoothstep(0.18, 0.45, slope), smoothstep(0.75, 0.92, band2) * 0.8) * (1 - trail) * (1 - sand);
  const slick = Math.max(0, 1 - trail - sand - ledge);
  out[o] = trail; out[o + 1] = sand; out[o + 2] = ledge; out[o + 3] = slick;
}
