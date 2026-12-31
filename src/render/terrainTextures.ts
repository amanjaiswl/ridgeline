import * as THREE from 'three';
import { mulberry32 } from '../core/noise';

/**
 * CC0 photoscanned ground (Poly Haven, see public/textures/CREDITS.md) packed into two texture arrays:
 * albedo, and normal.xy + height + AO. Layer order matches scripts/fetch-textures.mjs:
 * 0 trail, 1 sand, 2 ledge, 3 slickrock, 4 cliff.
 */
export const TERRAIN_LAYERS = ['rocky_trail_02', 'red_sand', 'cliff_side', 'worn_rock_natural_01', 'rock_face_03'] as const;
/** Real-world width of one texture tile in metres (from the scan metadata), per layer. */
export const LAYER_METRES = [2.0, 3.0, 1.83, 2.4, 3.2];

export const terrainTexUniforms = {
  uAlb: { value: null as THREE.DataArrayTexture | null },
  uNha: { value: null as THREE.DataArrayTexture | null },
  /** mean linear albedo of each layer: photo detail modulates the art-directed macro colour */
  uMean: { value: TERRAIN_LAYERS.map(() => new THREE.Vector3(0.3, 0.2, 0.15)) },
  uNoise: { value: noiseTexture() },
  uStrata: { value: strataTexture() },
};

async function decode(url: string, size: number): Promise<Uint8ClampedArray> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  // flipY so v grows upward like OpenGL normal maps expect
  const bmp = await createImageBitmap(await res.blob(), { imageOrientation: 'flipY', colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const cx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })!;
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(bmp, 0, 0, size, size);
  bmp.close();
  return cx.getImageData(0, 0, size, size).data;
}

function makeArray(data: Uint8Array, size: number, srgb: boolean, aniso: number) {
  const t = new THREE.DataArrayTexture(data, size, size, TERRAIN_LAYERS.length);
  t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true; t.anisotropy = aniso;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

export async function loadTerrainTextures(size: number, aniso: number, base = import.meta.env.BASE_URL + 'textures/') {
  const layer = size * size * 4;
  const alb = new Uint8Array(layer * TERRAIN_LAYERS.length), nha = new Uint8Array(layer * TERRAIN_LAYERS.length);
  await Promise.all(TERRAIN_LAYERS.map(async (id, i) => {
    const [d, n, a] = await Promise.all(['diff', 'nor_gl', 'arm'].map(m => decode(`${base}${id}/${m}.jpg`, size)));
    alb.set(d, i * layer);
    let r = 0, g = 0, b = 0, c = 0;
    for (let k = 0; k < d.length; k += 4 * 37) { r += Math.pow(d[k] / 255, 2.2); g += Math.pow(d[k + 1] / 255, 2.2); b += Math.pow(d[k + 2] / 255, 2.2); c++; }
    terrainTexUniforms.uMean.value[i].set(r / c, g / c, b / c);
    const lum = 0.35 * (r / c) + 0.6 * (g / c) + 0.05 * (b / c);
    for (let k = 0, o = i * layer; k < d.length; k += 4) {
      nha[o + k] = n[k]; nha[o + k + 1] = n[k + 1];
      // height proxy for layer blending: brighter = higher, scaled so the mean sits at ½
      nha[o + k + 2] = Math.min(255, 127 * (0.35 * Math.pow(d[k] / 255, 2.2) + 0.6 * Math.pow(d[k + 1] / 255, 2.2) + 0.05 * Math.pow(d[k + 2] / 255, 2.2)) / lum);
      nha[o + k + 3] = a[k];
    }
  }));
  terrainTexUniforms.uAlb.value = makeArray(alb, size, true, aniso);
  terrainTexUniforms.uNha.value = makeArray(nha, size, false, aniso);
}

/** Tiling fbm in four independent channels: one read replaces ~16 hash evaluations and never aliases. */
function noiseTexture() {
  const N = 256, out = new Uint8Array(N * N * 4);
  const rnd = mulberry32(77);
  for (let c = 0; c < 4; c++) {
    const v = new Float32Array(N * N);
    let amp = 1;
    for (let p = c === 3 ? 16 : 6; p <= 192; p *= 2, amp *= 0.52) {
      const lat = Float32Array.from({ length: p * p }, () => rnd());
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
        const fx = (x / N) * p, fy = (y / N) * p, i = Math.floor(fx), j = Math.floor(fy);
        const s = (t: number) => t * t * t * (t * (t * 6 - 15) + 10), u = s(fx - i), w = s(fy - j);
        const at = (a: number, b: number) => lat[(b % p) * p + (a % p)];
        v[y * N + x] += amp * ((at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - w) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * w);
      }
    }
    let lo = Infinity, hi = -Infinity;
    for (const q of v) { lo = Math.min(lo, q); hi = Math.max(hi, q); }
    for (let k = 0; k < v.length; k++) out[k * 4 + c] = (255 * (v[k] - lo)) / (hi - lo);
  }
  const t = new THREE.DataTexture(out, N, N);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/**
 * A 96 m stratigraphic column: beds of very different thickness, mostly close neighbours in colour, a rare
 * bleached one, with thin shaded partings where softer layers have weathered back. rgb = tint/3, a = parting.
 */
function strataTexture() {
  const N = 1024, out = new Uint8Array(N * 4), rnd = mulberry32(1905);
  let y = 0;
  while (y < N) {
    const thick = Math.floor(8 + Math.pow(rnd(), 2.2) * 110), kind = rnd();
    const t: [number, number, number] = kind > 0.80 ? [1.22, 1.85, 2.45] : kind > 0.62 ? [1.12, 1.22, 1.22] : kind > 0.3 ? [0.98, 0.93, 0.9] : [0.76, 0.68, 0.68];
    const tone = 0.93 + rnd() * 0.14;
    for (let k = 0; k < thick && y < N; k++, y++) {
      const lam = 0.96 + 0.08 * rnd(), edge = Math.min(k, thick - 1 - k), part = k < 3 ? 0.62 + 0.12 * k : 1;
      for (let c = 0; c < 3; c++) out[y * 4 + c] = Math.min(255, 85 * t[c] * tone * lam * part);
      out[y * 4 + 3] = edge < 3 ? 255 : 0;
    }
  }
  const tex = new THREE.DataTexture(out, 1, N);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter; tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}
