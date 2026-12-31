import { clamp, smoothstep } from '../core/math';
import { mulberry32 } from '../core/noise';
import { sunDirection } from '../core/sun';
import { Course } from './course';
import { COURSE_R, Terrain, terrainColor, terrainMaterialWeights } from './heightfield';

export const CHUNK = 128; // chunk edge length (m)

export interface ChunkRequest {
  id: number;
  ix: number; iz: number;   // chunk grid coords (world origin = ix*CHUNK, iz*CHUNK)
  seg: number;              // quads per edge
  scatter: boolean;
}
export interface BackdropRequest { id: number; backdrop: { cx: number; cz: number }; }

export const BACKDROP_SIZE = 15360;
export const BACKDROP_TILES = 8;
export const BACKDROP_SEG = 48;

/** Sampled terrain fields on the (seg+3)² extended grid. */
interface Fields { W: number; H: Float32Array; T: Float32Array; D: Float32Array; S: Float32Array; L: Float32Array; }

/** Instanced props, ready to hand to the GPU: a mat4 and a linear albedo per instance. */
export interface Instances { matrices: Float32Array; colors: Float32Array; }
export const PROP_KINDS = ['rockA', 'rockB', 'shrub', 'tree', 'grass', 'pebble'] as const;
export type PropKind = (typeof PROP_KINDS)[number];

export interface ChunkData {
  id: number;
  ix: number; iz: number; seg: number;
  ox: number; oz: number;            // world origin of local coords
  size: number;                      // edge length (m)
  minY: number; maxY: number;        // for the bounding sphere (no main-thread vertex loop)
  positions: Float32Array;           // (seg+1)² grid + skirt ring, local coords
  normals: Int16Array;               // xyz_ normalised
  colors: Uint8Array;                // rgb_ sqrt-encoded linear albedo (8 bits are enough that way)
  mats: Uint8Array;                  // texture-layer weights (trail, sand, ledge, slickrock)
  light: Uint8Array;                 // baked (sunVis, skyVis, nearTrail, halfWidth/8)
  trail: Float32Array;               // (signed lateral offset from the course line, course distance s)
  indices: Uint32Array;              // shared per resolution; not sent across the worker boundary
  gridVerts: number;                 // first (seg+1)² verts are the grid
  gridIndexCount: number;            // first indices are the grid triangles
  heights: Float32Array;             // column-major (seg+1)² heights for the Rapier heightfield (LOD0 only)
  props: Partial<Record<PropKind, Instances>>;
  boulders: Float32Array;            // solid rocks near the line: [x,y,z,r] * n (local)
}

/** Grid + skirt triangles for a chunk resolution. Identical for every chunk, so built once and shared. */
const indexCache = new Map<number, { indices: Uint32Array; gridIndexCount: number; border: number[] }>();
export function gridIndices(seg: number) {
  let r = indexCache.get(seg);
  if (r) return r;
  const g = seg + 1, idx: number[] = [];
  for (let j = 0; j < seg; j++) for (let i = 0; i < seg; i++) {
    const a = j * g + i, b = a + 1, c = a + g, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const gridIndexCount = idx.length;
  // skirt: the border ring duplicated and dropped, to hide LOD cracks
  const border: number[] = [];
  for (let i = 0; i < seg; i++) border.push(i);                       // top edge  j=0
  for (let j = 0; j < seg; j++) border.push(j * g + seg);             // right edge i=seg
  for (let i = seg; i > 0; i--) border.push(seg * g + i);             // bottom j=seg
  for (let j = seg; j > 0; j--) border.push(j * g);                   // left i=0
  for (let k = 0; k < border.length; k++) {
    const a = border[k], b = border[(k + 1) % border.length];
    const sa = g * g + k, sb = g * g + ((k + 1) % border.length);
    idx.push(a, b, sa, b, sb, sa);
  }
  r = { indices: Uint32Array.from(idx), gridIndexCount, border };
  indexCache.set(seg, r);
  return r;
}

const u8 = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));

export class ChunkBuilder {
  readonly course: Course;
  readonly terrain: Terrain;
  constructor(seed = 1337) {
    this.course = new Course(seed);
    this.terrain = new Terrain(this.course, 7);
  }

  build(req: ChunkRequest): ChunkData {
    const { ix, iz, seg } = req;
    const ox = ix * CHUNK, oz = iz * CHUNK;
    const step = CHUNK / seg;
    const cand = this.course.gatherCandidates(ox, oz, ox + CHUNK, oz + CHUNK, COURSE_R);
    // heights on an extended grid (1-cell border) for seamless normals
    const W = seg + 3;
    const f: Fields = { W, H: new Float32Array(W * W), T: new Float32Array(W * W), D: new Float32Array(W * W), S: new Float32Array(W * W), L: new Float32Array(W * W) };
    for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
      const r = this.terrain.sample(ox + (i - 1) * step, oz + (j - 1) * step, cand);
      const k = j * W + i;
      f.H[k] = r.h; f.T[k] = r.trail; f.D[k] = r.dist; f.S[k] = r.s; f.L[k] = r.d;
    }
    return this.assemble(req, ox, oz, step, seg, f, (x, z) => this.lattice(x, z));
  }

  private assemble(req: ChunkRequest, ox: number, oz: number, step: number, seg: number, f: Fields, lightH: (x: number, z: number) => number): ChunkData {
    const { W, H, T, D, S, L } = f;
    const g = seg + 1;
    const gridVerts = g * g;
    const { indices, gridIndexCount, border } = gridIndices(seg);
    const nv = gridVerts + border.length;
    const positions = new Float32Array(nv * 3);
    const normals = new Int16Array(nv * 4);
    const colors = new Uint8Array(nv * 4);
    const mats = new Uint8Array(nv * 4);
    const light = new Uint8Array(nv * 4);
    const trail = new Float32Array(nv * 2);
    const lin = new Float32Array(gridVerts * 3); // linear albedo, reused to tint props
    const c3 = [0, 0, 0] as unknown as Float32Array, m4 = [0, 0, 0, 0] as unknown as Float32Array;
    let minY = Infinity, maxY = -Infinity;
    this.bakeLight(ox, oz, step, seg, lightH, light);
    for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
      const v = j * g + i, k = (j + 1) * W + (i + 1);
      const h = H[k];
      if (h < minY) minY = h; if (h > maxY) maxY = h;
      positions[v * 3] = i * step; positions[v * 3 + 1] = h; positions[v * 3 + 2] = j * step;
      const nx = H[k - 1] - H[k + 1], nz = H[k - W] - H[k + W], ny = 2 * step;
      const l = Math.hypot(nx, ny, nz);
      normals[v * 4] = (nx / l) * 32767; normals[v * 4 + 1] = (ny / l) * 32767; normals[v * 4 + 2] = (nz / l) * 32767;
      const slope = 1 - ny / l;
      const x = ox + i * step, z = oz + j * step;
      terrainColor(this.terrain, x, z, h, slope, T[k], c3, 0);
      terrainMaterialWeights(this.terrain, x, z, h, slope, T[k], m4, 0);
      for (let c = 0; c < 3; c++) { lin[v * 3 + c] = c3[c]; colors[v * 4 + c] = u8(Math.sqrt(c3[c])); }
      for (let c = 0; c < 4; c++) mats[v * 4 + c] = u8(m4[c]);
      const half = S[k] >= 0 ? this.course.params(S[k]).width * 0.5 : 0;
      light[v * 4 + 2] = half > 0 ? u8(1 - smoothstep(half + 1, half + 7, D[k])) : 0;
      light[v * 4 + 3] = u8(half / 8);
      trail[v * 2] = clamp(L[k], -30, 30); trail[v * 2 + 1] = Math.max(S[k], 0);
    }
    const drop = Math.max(4, step * 2);
    border.forEach((src, k) => {
      const v = gridVerts + k;
      positions[v * 3] = positions[src * 3]; positions[v * 3 + 1] = positions[src * 3 + 1] - drop; positions[v * 3 + 2] = positions[src * 3 + 2];
      for (let c = 0; c < 4; c++) { normals[v * 4 + c] = normals[src * 4 + c]; colors[v * 4 + c] = colors[src * 4 + c]; mats[v * 4 + c] = mats[src * 4 + c]; light[v * 4 + c] = light[src * 4 + c]; }
      trail[v * 2] = trail[src * 2]; trail[v * 2 + 1] = trail[src * 2 + 1];
    });
    let heights = new Float32Array(0);
    if (req.scatter) {
      heights = new Float32Array(g * g);
      for (let i = 0; i < g; i++) for (let j = 0; j < g; j++) heights[i * g + j] = H[(j + 1) * W + (i + 1)];
    }
    const sc = req.scatter ? this.scatter(ox, oz, step, seg, f, lin) : { props: {}, boulders: new Float32Array(0) };
    return {
      id: req.id, ix: req.ix, iz: req.iz, seg, ox, oz, size: seg * step, minY: minY - drop, maxY,
      positions, normals, colors, mats, light, trail, indices, gridVerts, gridIndexCount, heights, ...sc,
    };
  }

  // ---------- landscape light ----------
  /** 4 m height lattice, cached in 128 m tiles: neighbouring chunks march over the same ground, so each
   *  height is computed once per worker instead of ~50× (light was half of every chunk's build time). */
  private tiles = new Map<string, Float32Array>();
  private tileAt(ix: number, iz: number): Float32Array {
    const key = ix + ',' + iz;
    let t = this.tiles.get(key);
    if (!t) {
      const x0 = ix * CHUNK, z0 = iz * CHUNK;
      const cand = this.course.gatherCandidates(x0, z0, x0 + CHUNK, z0 + CHUNK, COURSE_R);
      t = new Float32Array(32 * 32);
      for (let j = 0; j < 32; j++) for (let i = 0; i < 32; i++) t[j * 32 + i] = this.terrain.height(x0 + i * 4, z0 + j * 4, cand);
      this.tiles.set(key, t);
      if (this.tiles.size > 900) this.tiles.delete(this.tiles.keys().next().value!);
    }
    return t;
  }
  private latticePoint(i: number, j: number) {
    const t = this.tileAt(Math.floor(i / 32), Math.floor(j / 32));
    return t[(j & 31) * 32 + (i & 31)];
  }
  private lattice(x: number, z: number): number {
    const fx = x / 4, fz = z / 4, i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j;
    return (this.latticePoint(i, j) * (1 - tx) + this.latticePoint(i + 1, j) * tx) * (1 - tz)
      + (this.latticePoint(i, j + 1) * (1 - tx) + this.latticePoint(i + 1, j + 1) * tx) * tz;
  }

  /**
   * Sun and sky visibility per vertex. The real shadow map only covers the ground around the rider; this
   * gives every ridge its long golden-hour shadow out to the horizon and darkens canyon floors by how
   * much sky they see.
   */
  private bakeLight(ox: number, oz: number, step: number, seg: number, height: (x: number, z: number) => number, out: Uint8Array) {
    const span = seg * step;
    const cs = Math.max(step, 8);
    const n = Math.ceil(span / cs) + 1;
    const [sx, sy, sz] = sunDirection();
    const sh = Math.hypot(sx, sz), dxs = sx / sh, dzs = sz / sh, tanE = sy / sh;
    const SUN_D = [6, 10, 16, 25, 38, 55, 80, 115, 160, 220, 300, 400];
    const SKY_D = [6, 14, 32, 70, 150];
    const DIRS = 8;
    const sun = new Float32Array(n * n), sky = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = ox + Math.min(i * cs, span), z = oz + Math.min(j * cs, span);
      const h0 = height(x, z) + 0.4;
      // soft sun shadow: penumbra widens with distance (sun disc + coarse grid)
      let vis = 1;
      for (const d of SUN_D) {
        const clear = h0 + d * tanE - height(x + dxs * d, z + dzs * d);
        vis = Math.min(vis, clamp(0.5 + clear / (1.0 + 0.05 * d), 0, 1));
        if (vis <= 0) break;
      }
      // sky: cosine-weighted visibility ≈ mean of cos²(horizon elevation)
      let acc = 0;
      for (let k = 0; k < DIRS; k++) {
        const a = (k / DIRS) * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
        let s2 = 0;
        for (const d of SKY_D) {
          const dh = height(x + cx * d, z + cz * d) - h0;
          if (dh > 0) s2 = Math.max(s2, (dh * dh) / (dh * dh + d * d));
        }
        acc += 1 - s2;
      }
      sun[j * n + i] = vis; sky[j * n + i] = acc / DIRS;
    }
    const g = seg + 1;
    for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
      const fi = Math.min((i * step) / cs, n - 1.0001), fj = Math.min((j * step) / cs, n - 1.0001);
      const i0 = Math.floor(fi), j0 = Math.floor(fj), tx = fi - i0, tz = fj - j0, k = j0 * n + i0;
      const bl = (A: Float32Array) => (A[k] * (1 - tx) + A[k + 1] * tx) * (1 - tz) + (A[k + n] * (1 - tx) + A[k + n + 1] * tx) * tz;
      const v = j * g + i;
      out[v * 4] = u8(bl(sun)); out[v * 4 + 1] = u8(bl(sky));
    }
  }

  // ---------- props ----------
  /** Boulders, desert plants and trail-side pebbles: dense near the line (optic flow), sparse beyond. */
  private scatter(ox: number, oz: number, step: number, seg: number, f: Fields, lin: Float32Array): { props: ChunkData['props']; boulders: Float32Array } {
    const { W, H, D, S } = f;
    const rnd = mulberry32((ox * 73856093) ^ (oz * 19349663));
    const M: Record<PropKind, number[]> = { rockA: [], rockB: [], shrub: [], tree: [], grass: [], pebble: [] };
    const C: Record<PropKind, number[]> = { rockA: [], rockB: [], shrub: [], tree: [], grass: [], pebble: [] };
    const boulders: number[] = [];
    const heightLocal = (lx: number, lz: number) => {
      const fi = lx / step + 1, fj = lz / step + 1;
      const i = clamp(Math.floor(fi), 0, W - 2), j = clamp(Math.floor(fj), 0, W - 2);
      const tx = fi - i, tz = fj - j, k = j * W + i;
      return (H[k] * (1 - tx) + H[k + 1] * tx) * (1 - tz) + (H[k + W] * (1 - tx) + H[k + W + 1] * tx) * tz;
    };
    /** yaw, then lean the up axis toward (nx, 1, nz); non-uniform scale */
    const put = (kind: PropKind, x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw: number, nx: number, nz: number, r: number, g: number, b: number) => {
      const l = Math.hypot(nx, 1, nz), ux = nx / l, uy = 1 / l, uz = nz / l;
      let ax = Math.cos(yaw), az = Math.sin(yaw), ay = -(ax * ux + az * uz) / uy;
      const al = Math.hypot(ax, ay, az); ax /= al; ay /= al; az /= al;
      const bx = ay * uz - az * uy, by = az * ux - ax * uz, bz = ax * uy - ay * ux;
      M[kind].push(ax * sx, ay * sx, az * sx, 0, ux * sy, uy * sy, uz * sy, 0, bx * sz, by * sz, bz * sz, 0, ox + x, y, oz + z, 1);
      C[kind].push(r, g, b);
    };
    const cell = 1;
    for (let lz = 0; lz < CHUNK; lz += cell) for (let lx = 0; lx < CHUNK; lx += cell) {
      const px = lx + rnd() * cell, pz = lz + rnd() * cell, r = rnd(), r2 = rnd(), yaw = rnd() * 6.283;
      const gi = Math.min(seg, Math.round(px / step)), gj = Math.min(seg, Math.round(pz / step));
      const k = (gj + 1) * W + gi + 1, dist = D[k];
      if (dist > 260) continue;
      const half = S[k] >= 0 ? this.course.params(S[k]).width * 0.5 : 0;
      const edge = dist - half; // metres beyond the trail edge
      const h = heightLocal(px, pz);
      const gx = (heightLocal(px + 1, pz) - heightLocal(px - 1, pz)) * 0.5, gz = (heightLocal(px, pz + 1) - heightLocal(px, pz - 1)) * 0.5;
      const slope = Math.hypot(gx, gz);
      const v = (gj * (seg + 1) + gi) * 3, cr = lin[v], cg = lin[v + 1], cb = lin[v + 2];
      const tint = 0.75 + r2 * 0.5;
      const rock = (scale: number, sink: number) => {
        if (edge < scale * 1.1 + 0.3 && half > 0) return;   // never reaching into the riding line
        const flat = 0.55 + rnd() * 0.45;
        put(rnd() < 0.5 ? 'rockA' : 'rockB', px, h - scale * sink, pz, scale * (0.85 + rnd() * 0.5), scale * flat, scale * (0.8 + rnd() * 0.4), yaw, -gx * 0.7 + (rnd() - 0.5) * 0.35, -gz * 0.7 + (rnd() - 0.5) * 0.35, cr * tint, cg * tint, cb * tint);
        if (scale > 0.3 && edge < 9) boulders.push(px, h + scale * (flat * 0.45 - sink), pz, scale * 0.72);
      };
      // clumping: plants and talus gather in patches instead of an even sprinkle
      const clump = 0.5 + 0.5 * this.terrain.n2.n((ox + px) * 0.045, (oz + pz) * 0.045);
      const plant = (0.7 + r2 * 0.6);
      if (edge < 0.4) {
        // on the riding surface: only pebbles, pushed toward the sides like real traffic does
        const side = half > 0 ? dist / half : 1;
        if (r < 0.03 + 0.4 * side * side * side) { const s = 0.015 + 0.055 * r2 * r2 * side; put('pebble', px, h + s * 0.2, pz, s * 1.3, s * 0.8, s, yaw, -gx, -gz, cr * tint, cg * tint, cb * tint); }
        // nature creeps in where nobody rides: tufts and stones on the outer margins of wide trail
        else if (dist > 1.35 && side > 0.62 && r > 0.93 - 0.1 * clump) put('grass', px, h - 0.02, pz, plant * 0.36, plant * 0.38, plant * 0.36, yaw, 0, 0, plant, plant, plant);
        continue;
      }
      if (slope > 1.3) continue;
      if (edge < 7) {
        const near = 1 - edge / 7;
        if (r < 0.02 + 0.05 * clump) rock(0.16 + r2 * r2 * 0.7, 0.25);
        else if (r < 0.42 + 0.4 * near) { const s = 0.03 + 0.13 * r2 * r2; put('pebble', px, h + s * 0.15, pz, s * 1.3, s * 0.75, s, yaw, -gx, -gz, cr * tint, cg * tint, cb * tint); }
        else if (r > 0.975 - 0.06 * clump && slope < 1.2 && edge > 0.7) put('shrub', px, h - 0.03, pz, plant * 0.6, plant * 0.55, plant * 0.6, yaw, 0, 0, plant, plant, plant);
        else if (r > 0.9 - 0.16 * clump && slope < 1.25) put('grass', px, h - 0.02, pz, plant * 0.45, plant * 0.5, plant * 0.45, yaw, 0, 0, plant, plant, plant);
      } else {
        const talus = smoothstep(0.35, 0.8, slope);
        if (r < 0.004 + 0.012 * talus * clump) rock(0.35 + Math.pow(r2, 3) * 2.6, 0.3);
        else if (r < 0.03) { const s = 0.06 + 0.2 * r2 * r2; put('pebble', px, h + s * 0.1, pz, s * 1.3, s * 0.75, s, yaw, -gx, -gz, cr * tint, cg * tint, cb * tint); }
        else if (slope < 0.55) {
          if (r > 0.9985 && clump > 0.35 && edge > 6) { const s = 0.8 + r2 * 0.7; put('tree', px, h - 0.1, pz, s, s * (0.85 + rnd() * 0.3), s, yaw, 0, 0, plant, plant, plant); }
          else if (r > 0.985 - 0.035 * clump * clump) put('shrub', px, h - 0.04, pz, plant * 0.85, plant * 0.75, plant * 0.85, yaw, 0, 0, plant, plant, plant);
          else if (r > 0.95 - 0.12 * clump) put('grass', px, h - 0.02, pz, plant * 0.5, plant * 0.55, plant * 0.5, yaw, 0, 0, plant, plant, plant);
        }
      }
    }
    const props: ChunkData['props'] = {};
    for (const k of PROP_KINDS) if (C[k].length) props[k] = { matrices: Float32Array.from(M[k]), colors: Float32Array.from(C[k]) };
    return { props, boulders: Float32Array.from(boulders) };
  }

  /** The far canyon country as BACKDROP_TILES² separately cullable tiles around (cx, cz). */
  buildBackdrop(cx: number, cz: number, id = 0): ChunkData[] {
    const seg = BACKDROP_TILES * BACKDROP_SEG, step = BACKDROP_SIZE / seg;
    const ox = cx - BACKDROP_SIZE / 2, oz = cz - BACKDROP_SIZE / 2;
    const all = this.course.gatherCandidates(-1e9, -1e9, 1e9, 1e9, 0);
    const G = seg + 3, big = new Float32Array(G * G);
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) big[j * G + i] = this.terrain.height(ox + (i - 1) * step, oz + (j - 1) * step, all) - 1.5;
    const gridH = (x: number, z: number) => {
      const fi = clamp((x - ox) / step + 1, 0, G - 1.001), fj = clamp((z - oz) / step + 1, 0, G - 1.001);
      const i = Math.floor(fi), j = Math.floor(fj), tx = fi - i, tz = fj - j, k = j * G + i;
      return (big[k] * (1 - tx) + big[k + 1] * tx) * (1 - tz) + (big[k + G] * (1 - tx) + big[k + G + 1] * tx) * tz;
    };
    const out: ChunkData[] = [];
    const W = BACKDROP_SEG + 3;
    for (let tj = 0; tj < BACKDROP_TILES; tj++) for (let ti = 0; ti < BACKDROP_TILES; ti++) {
      const f: Fields = { W, H: new Float32Array(W * W), T: new Float32Array(W * W), D: new Float32Array(W * W).fill(1e6), S: new Float32Array(W * W).fill(-1), L: new Float32Array(W * W).fill(30) };
      for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) f.H[j * W + i] = big[(tj * BACKDROP_SEG + j) * G + ti * BACKDROP_SEG + i];
      const req: ChunkRequest = { id, ix: ti, iz: tj, seg: BACKDROP_SEG, scatter: false };
      out.push(this.assemble(req, ox + ti * BACKDROP_SEG * step, oz + tj * BACKDROP_SEG * step, step, BACKDROP_SEG, f, gridH));
    }
    return out;
  }
}
