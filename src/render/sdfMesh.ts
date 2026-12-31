import * as THREE from 'three';

/** A tapered capsule that melts into its neighbours. */
export interface Blob { a: THREE.Vector3; b: THREE.Vector3; ra: number; rb: number; color: [number, number, number]; }
export const blob = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, ra: number, rb: number, color: [number, number, number]): Blob =>
  ({ a: new THREE.Vector3(ax, ay, az), b: new THREE.Vector3(bx, by, bz), ra, rb, color });

/**
 * Sculpt an organic mesh from capsules: smooth-union distance field → surface nets.
 * `k` is the blend radius, `ripple` adds cloth folds (m) along y.
 */
export function sculpt(blobs: Blob[], cell: number, k: number, ripple?: (x: number, y: number, z: number) => number): THREE.BufferGeometry {
  const lo = new THREE.Vector3(Infinity, Infinity, Infinity), hi = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  for (const b of blobs) for (const [p, r] of [[b.a, b.ra], [b.b, b.rb]] as const) {
    lo.min(p.clone().subScalar(r + k + cell * 2)); hi.max(p.clone().addScalar(r + k + cell * 2));
  }
  const nx = Math.ceil((hi.x - lo.x) / cell) + 1, ny = Math.ceil((hi.y - lo.y) / cell) + 1, nz = Math.ceil((hi.z - lo.z) / cell) + 1;
  const B = blobs.map(b => ({ ...b, dx: b.b.x - b.a.x, dy: b.b.y - b.a.y, dz: b.b.z - b.a.z, l2: Math.max(b.a.distanceToSquared(b.b), 1e-9) }));
  const one = (b: (typeof B)[0], x: number, y: number, z: number) => {
    const px = x - b.a.x, py = y - b.a.y, pz = z - b.a.z;
    const t = Math.min(1, Math.max(0, (px * b.dx + py * b.dy + pz * b.dz) / b.l2));
    return Math.hypot(px - b.dx * t, py - b.dy * t, pz - b.dz * t) - (b.ra + (b.rb - b.ra) * t);
  };
  const field = (x: number, y: number, z: number) => {
    let d = 1e3;
    for (const b of B) { const e = one(b, x, y, z), h = Math.max(k - Math.abs(d - e), 0) / k; d = Math.min(d, e) - h * h * k * 0.25; }
    return ripple ? d - ripple(x, y, z) : d;
  };
  const F = new Float32Array(nx * ny * nz), at = (i: number, j: number, l: number) => (l * ny + j) * nx + i;
  for (let l = 0; l < nz; l++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) F[at(i, j, l)] = field(lo.x + i * cell, lo.y + j * cell, lo.z + l * cell);
  const vid = new Int32Array(F.length).fill(-1), P: number[] = [], N: number[] = [], C: number[] = [], I: number[] = [];
  const E = [[0, 1], [0, 2], [0, 4], [1, 3], [1, 5], [2, 3], [2, 6], [3, 7], [4, 5], [4, 6], [5, 7], [6, 7]];
  for (let l = 0; l < nz - 1; l++) for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const f = [0, 1, 2, 3, 4, 5, 6, 7].map(c => F[at(i + (c & 1), j + ((c >> 1) & 1), l + (c >> 2))]);
    let m = 0; for (let c = 0; c < 8; c++) if (f[c] < 0) m |= 1 << c;
    if (m === 0 || m === 255) continue;
    let x = 0, y = 0, z = 0, n = 0;
    for (const [a, b] of E) {
      if ((f[a] < 0) === (f[b] < 0)) continue;
      const t = f[a] / (f[a] - f[b]);
      x += (a & 1) + ((b & 1) - (a & 1)) * t; y += ((a >> 1) & 1) + (((b >> 1) & 1) - ((a >> 1) & 1)) * t; z += (a >> 2) + ((b >> 2) - (a >> 2)) * t; n++;
    }
    x = lo.x + (i + x / n) * cell; y = lo.y + (j + y / n) * cell; z = lo.z + (l + z / n) * cell;
    vid[at(i, j, l)] = P.length / 3; P.push(x, y, z);
    const e = cell * 0.5, g = new THREE.Vector3(field(x + e, y, z) - field(x - e, y, z), field(x, y + e, z) - field(x, y - e, z), field(x, y, z + e) - field(x, y, z - e)).normalize();
    N.push(g.x, g.y, g.z);
    let w = 0; const c = [0, 0, 0];
    for (const b of B) { const q = Math.exp(-one(b, x, y, z) * (30 / k)); w += q; for (let s = 0; s < 3; s++) c[s] += b.color[s] * q; }
    C.push(c[0] / w, c[1] / w, c[2] / w);
  }
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => { if (a < 0 || b < 0 || c < 0 || d < 0) return; flip ? I.push(a, c, b, b, c, d) : I.push(a, b, c, b, d, c); };
  for (let l = 1; l < nz - 1; l++) for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
    const s = F[at(i, j, l)] < 0;
    if (s !== F[at(i + 1, j, l)] < 0) quad(vid[at(i, j - 1, l - 1)], vid[at(i, j, l - 1)], vid[at(i, j - 1, l)], vid[at(i, j, l)], !s);
    if (s !== F[at(i, j + 1, l)] < 0) quad(vid[at(i - 1, j, l - 1)], vid[at(i, j, l - 1)], vid[at(i - 1, j, l)], vid[at(i, j, l)], s);
    if (s !== F[at(i, j, l + 1)] < 0) quad(vid[at(i - 1, j - 1, l)], vid[at(i, j - 1, l)], vid[at(i - 1, j, l)], vid[at(i, j, l)], !s);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(C, 3));
  g.setIndex(I);
  return g;
}
