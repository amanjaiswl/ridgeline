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
  backdrop?: { size: number; seg: number; cx: number; cz: number };
}

export interface ChunkData {
  id: number;
  ix: number; iz: number; seg: number;
  ox: number; oz: number;            // world origin of local coords
  positions: Float32Array;           // (seg+1)² grid + skirt ring, local coords
  normals: Float32Array;
  colors: Float32Array;
  mats: Float32Array;                // texture-layer weights (trail, sand, ledge, slickrock) per vertex
  light: Float32Array;               // baked (sunVis, skyVis) per vertex: landscape-scale shadows + horizon AO
  indices: Uint32Array;
  gridVerts: number;                 // first (seg+1)² verts are the grid (for colliders)
  gridIndexCount: number;            // first indices are the grid triangles
  rocks: Float32Array;               // [x,y,z,scale,rot, tilt] * n (local)
  scrub: Float32Array;               // [x,y,z,scale,rot] * n
  props: Float32Array;               // trail-edge cairns/markers [x,y,z,scale,rot]
}

export class ChunkBuilder {
  readonly course: Course;
  readonly terrain: Terrain;
  constructor(seed = 1337) {
    this.course = new Course(seed);
    this.terrain = new Terrain(this.course, 7);
  }

  build(req: ChunkRequest): ChunkData {
    if (req.backdrop) return this.buildBackdrop(req);
    const { ix, iz, seg } = req;
    const ox = ix * CHUNK, oz = iz * CHUNK;
    const step = CHUNK / seg;
    const cand = this.course.gatherCandidates(ox, oz, ox + CHUNK, oz + CHUNK, COURSE_R);
    // heights on an extended grid (1-cell border) for seamless normals
    const W = seg + 3;
    const H = new Float32Array(W * W);
    const T = new Float32Array(W * W);
    const D = new Float32Array(W * W);
    const S = new Float32Array(W * W);
    for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
      const x = ox + (i - 1) * step, z = oz + (j - 1) * step;
      const r = this.terrain.sample(x, z, cand);
      const k = j * W + i;
      H[k] = r.h; T[k] = r.trail; D[k] = r.dist; S[k] = r.s;
    }
    return this.assemble(req, ox, oz, step, seg, W, H, T, D, S);
  }

  private assemble(req: ChunkRequest, ox: number, oz: number, step: number, seg: number, W: number,
    H: Float32Array, T: Float32Array, D: Float32Array, S: Float32Array): ChunkData {
    const g = seg + 1;
    const gridVerts = g * g;
    const skirtVerts = 4 * seg;
    const nv = gridVerts + skirtVerts;
    const positions = new Float32Array(nv * 3);
    const normals = new Float32Array(nv * 3);
    const colors = new Float32Array(nv * 3);
    const mats = new Float32Array(nv * 4);
    const hAt = (i: number, j: number) => H[(j + 1) * W + (i + 1)];
    for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
      const v = j * g + i;
      const h = hAt(i, j);
      positions[v * 3] = i * step; positions[v * 3 + 1] = h; positions[v * 3 + 2] = j * step;
      const nx = hAt(i - 1, j) - hAt(i + 1, j), nz = hAt(i, j - 1) - hAt(i, j + 1), ny = 2 * step;
      const l = Math.hypot(nx, ny, nz);
      normals[v * 3] = nx / l; normals[v * 3 + 1] = ny / l; normals[v * 3 + 2] = nz / l;
      const slope = 1 - ny / l;
      terrainColor(this.terrain, ox + i * step, oz + j * step, h, slope, T[(j + 1) * W + (i + 1)], colors, v * 3);
      terrainMaterialWeights(this.terrain, ox + i * step, oz + j * step, h, slope, T[(j + 1) * W + (i + 1)], mats, v * 4);
    }
    // backdrop: march its own height grid (the full height function at 15 km × 53 rays takes a minute)
    const gridH = req.backdrop ? (x: number, z: number) => {
      const fi = Math.min(Math.max((x - ox) / step + 1, 0), W - 1.001), fj = Math.min(Math.max((z - oz) / step + 1, 0), W - 1.001);
      const i = Math.floor(fi), j = Math.floor(fj), tx = fi - i, tz = fj - j, k = j * W + i;
      return (H[k] * (1 - tx) + H[k + 1] * tx) * (1 - tz) + (H[k + W] * (1 - tx) + H[k + W + 1] * tx) * tz;
    } : null;
    const light = this.bakeLight(ox, oz, step, seg, gridH);
    // grid triangles
    const idx: number[] = [];
    for (let j = 0; j < seg; j++) for (let i = 0; i < seg; i++) {
      const a = j * g + i, b = a + 1, c = a + g, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    const gridIndexCount = idx.length;
    // skirt: duplicate the border ring, dropped down, to hide LOD cracks
    const border: number[] = [];
    for (let i = 0; i < seg; i++) border.push(i);                       // top edge  j=0
    for (let j = 0; j < seg; j++) border.push(j * g + seg);             // right edge i=seg
    for (let i = seg; i > 0; i--) border.push(seg * g + i);             // bottom j=seg
    for (let j = seg; j > 0; j--) border.push(j * g);                   // left i=0
    const drop = Math.max(4, step * 2);
    border.forEach((src, k) => {
      const v = gridVerts + k;
      positions[v * 3] = positions[src * 3]; positions[v * 3 + 1] = positions[src * 3 + 1] - drop; positions[v * 3 + 2] = positions[src * 3 + 2];
      for (let c = 0; c < 3; c++) { normals[v * 3 + c] = normals[src * 3 + c]; colors[v * 3 + c] = colors[src * 3 + c]; }
      for (let c = 0; c < 4; c++) mats[v * 4 + c] = mats[src * 4 + c];
      light[v * 2] = light[src * 2]; light[v * 2 + 1] = light[src * 2 + 1];
    });
    for (let k = 0; k < border.length; k++) {
      const a = border[k], b = border[(k + 1) % border.length];
      const sa = gridVerts + k, sb = gridVerts + ((k + 1) % border.length);
      idx.push(a, b, sa, b, sb, sa);
    }

    const scatter = req.scatter ? this.scatter(ox, oz, step, seg, W, H, D, S) : { rocks: new Float32Array(0), scrub: new Float32Array(0), props: new Float32Array(0) };
    return {
      id: req.id, ix: req.ix, iz: req.iz, seg, ox, oz,
      positions, normals, colors, mats, light, indices: Uint32Array.from(idx), gridVerts, gridIndexCount, ...scatter,
    };
  }

  /**
   * Sun and sky visibility, sampled from the true height function on a coarse grid (≥ 8 m) and
   * interpolated to the vertices. The real shadow map only covers ~70 m around the rider; this gives
   * every ridge its long golden-hour shadow out to the horizon, and darkens canyon floors and slots
   * by how much sky they see (the biggest single "it's a model" tell when missing).
   */
  private bakeLight(ox: number, oz: number, step: number, seg: number, gridH: ((x: number, z: number) => number) | null): Float32Array {
    const span = seg * step;
    const cs = Math.max(step, 8);
    const n = Math.ceil(span / cs) + 1;
    const reach = 420;
    const cand = gridH ? null : this.course.gatherCandidates(ox - reach, oz - reach, ox + span + reach, oz + span + reach, COURSE_R);
    const t = gridH ? { height: (x: number, z: number) => gridH(x, z) } : { height: (x: number, z: number) => this.terrain.height(x, z, cand) };
    const [sx, sy, sz] = sunDirection();
    const sh = Math.hypot(sx, sz), dxs = sx / sh, dzs = sz / sh, tanE = sy / sh;
    const SUN_D = [3, 6, 10, 16, 25, 38, 55, 80, 115, 160, 220, 300, 400];
    const SKY_D = [4, 12, 30, 70, 150];
    const DIRS = 8;
    const sun = new Float32Array(n * n), sky = new Float32Array(n * n);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const x = ox + Math.min(i * cs, span), z = oz + Math.min(j * cs, span);
      const h0 = t.height(x, z) + 0.4;
      // soft sun shadow: penumbra widens with distance (sun disc + coarse grid)
      let vis = 1;
      for (const d of SUN_D) {
        const th = t.height(x + dxs * d, z + dzs * d);
        const clear = h0 + d * tanE - th;
        vis = Math.min(vis, Math.max(0, Math.min(1, 0.5 + clear / (1.0 + 0.05 * d))));
        if (vis <= 0) break;
      }
      // sky: cosine-weighted visibility ≈ mean of cos²(horizon elevation)
      let acc = 0;
      for (let k = 0; k < DIRS; k++) {
        const a = (k / DIRS) * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
        let s2 = 0;
        for (const d of SKY_D) {
          const dh = t.height(x + cx * d, z + cz * d) - h0;
          if (dh > 0) s2 = Math.max(s2, (dh * dh) / (dh * dh + d * d));
        }
        acc += 1 - s2;
      }
      sun[j * n + i] = vis; sky[j * n + i] = acc / DIRS;
    }
    const g = seg + 1;
    const out = new Float32Array((g * g + 4 * seg) * 2);
    for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
      const fi = Math.min((i * step) / cs, n - 1.0001), fj = Math.min((j * step) / cs, n - 1.0001);
      const i0 = Math.floor(fi), j0 = Math.floor(fj), tx = fi - i0, tz = fj - j0;
      const k = j0 * n + i0;
      const bl = (A: Float32Array) => (A[k] * (1 - tx) + A[k + 1] * tx) * (1 - tz) + (A[k + n] * (1 - tx) + A[k + n + 1] * tx) * tz;
      const v = j * g + i;
      out[v * 2] = bl(sun); out[v * 2 + 1] = bl(sky);
    }
    return out;
  }

  /** Rocks, scrub and near-trail "flow props" (optic-flow density near the rider's line). */
  private scatter(ox: number, oz: number, step: number, seg: number, W: number, H: Float32Array, D: Float32Array, S: Float32Array) {
    const rnd = mulberry32((ox * 73856093) ^ (oz * 19349663));
    const rocks: number[] = [], scrub: number[] = [], props: number[] = [];
    const heightLocal = (lx: number, lz: number) => {
      const fi = lx / step + 1, fj = lz / step + 1;
      const i = Math.min(Math.max(Math.floor(fi), 0), W - 2), j = Math.min(Math.max(Math.floor(fj), 0), W - 2);
      const tx = fi - i, tz = fj - j;
      const a = H[j * W + i], b = H[j * W + i + 1], c = H[(j + 1) * W + i], d = H[(j + 1) * W + i + 1];
      return (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + d * tx) * tz;
    };
    const cell = 2;
    for (let lz = 0; lz < CHUNK; lz += cell) for (let lx = 0; lx < CHUNK; lx += cell) {
      const px = lx + rnd() * cell, pz = lz + rnd() * cell;
      const gi = Math.min(seg, Math.round(px / step)) + 1, gj = Math.min(seg, Math.round(pz / step)) + 1;
      const k = gj * W + gi;
      const dist = D[k], s = S[k];
      const half = s >= 0 ? this.course.params(s).width * 0.5 : 0;
      const edge = dist - half; // metres beyond the trail edge
      const h = heightLocal(px, pz);
      const slope = Math.abs(heightLocal(px + 1, pz) - heightLocal(px - 1, pz)) * 0.5 + Math.abs(heightLocal(px, pz + 1) - heightLocal(px, pz - 1)) * 0.5;
      const r = rnd();
      if (edge > 0.5 && edge < 4.5) {
        // flow props: rocks right next to the line make speed readable
        if (r < 0.22) rocks.push(px, h - 0.1, pz, 0.25 + rnd() * 0.6, rnd() * 6.28, rnd());
        else if (r < 0.27 && slope < 0.6) scrub.push(px, h, pz, 0.4 + rnd() * 0.5, rnd() * 6.28);
        else if (r < 0.275 && edge > 1.2 && slope < 0.4) props.push(px, h, pz, 0.8 + rnd() * 0.4, rnd() * 6.28);
      } else if (edge >= 4.5 && dist < 300) {
        if (slope > 0.5 && r < 0.035) rocks.push(px, h - 0.2, pz, 0.6 + rnd() * 1.8, rnd() * 6.28, rnd());
        else if (slope < 0.35 && r < 0.05) scrub.push(px, h, pz, 0.5 + rnd() * 0.9, rnd() * 6.28);
        else if (r < 0.012) rocks.push(px, h - 0.3, pz, 0.8 + rnd() * 2.5, rnd() * 6.28, rnd());
      }
    }
    return { rocks: Float32Array.from(rocks), scrub: Float32Array.from(scrub), props: Float32Array.from(props) };
  }

  /** Large low-res backdrop around a centre (cx, cz). */
  private buildBackdrop(req: ChunkRequest): ChunkData {
    const b = req.backdrop!;
    const seg = b.seg;
    const step = b.size / seg;
    const ox = b.cx - b.size / 2, oz = b.cz - b.size / 2;
    const all = this.course.gatherCandidates(-1e9, -1e9, 1e9, 1e9, 0);
    const W = seg + 3;
    const H = new Float32Array(W * W), T = new Float32Array(W * W), D = new Float32Array(W * W), S = new Float32Array(W * W);
    for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) {
      const x = ox + (i - 1) * step, z = oz + (j - 1) * step;
      const r = this.terrain.sample(x, z, all);
      const k = j * W + i;
      H[k] = r.h - 1.5; T[k] = 0; D[k] = r.dist; S[k] = r.s;
    }
    return this.assemble({ ...req, scatter: false }, ox, oz, step, seg, W, H, T, D, S);
  }
}
