import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { mulberry32 } from '../core/noise';

/**
 * Angular sandstone boulder: a sphere cut by random planes, like rock that broke along joints. Normals come from
 * the cutting planes, so faces read flat and edges worn even at a few hundred triangles.
 */
export function rockGeometry(seed: number, detail: number) {
  const rnd = mulberry32(seed);
  const planes: { n: THREE.Vector3; d: number }[] = [];
  for (let i = 0; i < 15; i++) {
    const n = new THREE.Vector3(rnd() * 2 - 1, (rnd() * 2 - 1) * 0.8, rnd() * 2 - 1).normalize();
    planes.push({ n, d: 0.6 + rnd() * 0.34 });
  }
  planes.push({ n: new THREE.Vector3(0, 1, 0), d: 0.5 + rnd() * 0.2 }); // bedding plane: flat top
  const src = new THREE.IcosahedronGeometry(1, detail);
  src.deleteAttribute('uv'); src.deleteAttribute('normal');
  const g = mergeVertices(src, 1e-4);
  const pos = g.attributes.position as THREE.BufferAttribute, nor = new Float32Array(pos.count * 3);
  const v = new THREE.Vector3(), nn = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).normalize();
    let r = 1;
    for (const p of planes) { const c = v.dot(p.n); if (c > 0.05) r = Math.min(r, p.d / c); }
    nn.copy(v).multiplyScalar(0.12);
    for (const p of planes) { const c = v.dot(p.n); if (c > 0.05) nn.addScaledVector(p.n, Math.exp(-(p.d / c - r) * 22)); }
    nn.normalize();
    pos.setXYZ(i, v.x * r, Math.max(v.y * r, -0.5), v.z * r);
    nor.set([nn.x, nn.y, nn.z], i * 3);
  }
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return g;
}

/** Alpha card painted by code; transparent texels carry the foliage colour so mipmaps don't grow dark halos. */
function paint(size: number, rgb: [number, number, number], draw: (c: OffscreenCanvasRenderingContext2D, s: number) => void) {
  const cx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true })!;
  cx.lineCap = 'round';
  draw(cx, size);
  const img = cx.getImageData(0, 0, size, size).data, out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const s = (y * size + x) * 4, d = ((size - 1 - y) * size + x) * 4, a = img[s + 3] / 255;
    for (let c = 0; c < 3; c++) out[d + c] = img[s + c] * a + rgb[c] * (1 - a);
    out[d + 3] = img[s + 3];
  }
  const t = new THREE.DataTexture(out, size, size);
  t.colorSpace = THREE.SRGBColorSpace;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

const css = (r: number, g: number, b: number, k = 1) => `rgb(${Math.min(255, r * k) | 0},${Math.min(255, g * k) | 0},${Math.min(255, b * k) | 0})`;

function sageTexture() {
  const rnd = mulberry32(11);
  return paint(512, [104, 108, 82], (c, S) => {
    const branch = (x: number, y: number, a: number, len: number, w: number, depth: number) => {
      const x2 = x + Math.cos(a) * len, y2 = y - Math.sin(a) * len;
      c.strokeStyle = css(92, 74, 58, 0.7 + rnd() * 0.5); c.lineWidth = w;
      c.beginPath(); c.moveTo(x, y); c.quadraticCurveTo((x + x2) / 2 + (rnd() - 0.5) * len * 0.3, (y + y2) / 2, x2, y2); c.stroke();
      if (depth <= 2) for (let i = 0; i < 9; i++) {
        const t = rnd(), lx = x + (x2 - x) * t, ly = y + (y2 - y) * t, la = a + (rnd() - 0.5) * 2, k = 0.7 + rnd() * 0.65;
        c.strokeStyle = css(122, 130, 98, k); c.lineWidth = 3.2;
        c.beginPath(); c.moveTo(lx, ly); c.lineTo(lx + Math.cos(la) * 11, ly - Math.sin(la) * 11); c.stroke();
      }
      if (depth > 0) for (let i = 0; i < 3; i++) branch(x2, y2, a + (rnd() - 0.5) * 1.15, len * (0.62 + rnd() * 0.2), w * 0.62, depth - 1);
    };
    for (let i = 0; i < 9; i++) branch(S / 2 + (rnd() - 0.5) * 60, S, Math.PI / 2 + (i - 4) * 0.27 + (rnd() - 0.5) * 0.15, S * 0.24, 7, 4);
  });
}
function grassTexture() {
  const rnd = mulberry32(12);
  return paint(256, [186, 160, 104], (c, S) => {
    for (let i = 0; i < 90; i++) {
      const x = S / 2 + (rnd() - 0.5) * S * 0.34, lean = (rnd() - 0.5) * S * 0.75, h = S * (0.45 + rnd() * 0.5);
      c.strokeStyle = css(196, 168, 110, 0.55 + rnd() * 0.65); c.lineWidth = 1.6 + rnd() * 1.8;
      c.beginPath(); c.moveTo(x, S); c.quadraticCurveTo(x + lean * 0.25, S - h * 0.7, x + lean, S - h); c.stroke();
      if (rnd() < 0.3) { c.lineWidth = 4; c.beginPath(); c.moveTo(x + lean * 0.9, S - h * 0.96); c.lineTo(x + lean, S - h); c.stroke(); }
    }
  });
}
function juniperTexture() {
  const rnd = mulberry32(13);
  return paint(512, [62, 74, 44], (c, S) => {
    for (let i = 0; i < 620; i++) {
      const a = rnd() * Math.PI * 2, r = Math.sqrt(rnd()) * S * 0.36, x = S / 2 + Math.cos(a) * r, y = S / 2 + Math.sin(a) * r * 0.86;
      const dir = a + (rnd() - 0.5) * 1.3, len = 16 + rnd() * 34, k = (0.55 + rnd() * 0.75) * (1.15 - (y / S) * 0.45);
      c.strokeStyle = css(78, 94, 54, k); c.lineWidth = 3.4;
      c.beginPath(); c.moveTo(x, y); c.lineTo(x + Math.cos(dir) * len, y + Math.sin(dir) * len); c.stroke();
      c.lineWidth = 2.4;
      for (let q = 0; q < 5; q++) { const t = 0.2 + q * 0.17, s = q % 2 ? 1 : -1, bx = x + Math.cos(dir) * len * t, by = y + Math.sin(dir) * len * t; c.beginPath(); c.moveTo(bx, by); c.lineTo(bx + Math.cos(dir + s * 0.9) * 9, by + Math.sin(dir + s * 0.9) * 9); c.stroke(); }
    }
  });
}

/** Upright cards fanned around the stem. Normals point outward and up, so a plant shades as one soft volume. */
function cards(n: number, w: number, h: number, lean: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < n; i++) {
    const g = new THREE.PlaneGeometry(w, h, 1, 2);
    g.translate(0, h / 2, 0);
    const p = g.attributes.position as THREE.BufferAttribute, nr = g.attributes.normal as THREE.BufferAttribute;
    for (let k = 0; k < p.count; k++) p.setZ(k, lean * (p.getY(k) / h) ** 2);
    g.rotateY((i / n) * Math.PI * (lean ? 2 : 1));
    for (let k = 0; k < p.count; k++) { const v = new THREE.Vector3(p.getX(k) * 0.9, 0.35 + p.getY(k) / h, p.getZ(k) * 0.9).normalize(); nr.setXYZ(k, v.x, v.y, v.z); }
    parts.push(g);
  }
  return mergeGeometries(parts)!;
}

/** Twisted trunk (untextured: uv parked on an opaque bark texel is impossible, so bark gets its own group). */
function juniperGeometry() {
  const rnd = mulberry32(21);
  const crown: THREE.BufferGeometry[] = [], wood: THREE.BufferGeometry[] = [];
  const limbs: [THREE.Vector3, THREE.Vector3, number][] = [
    [new THREE.Vector3(0, -0.3, 0), new THREE.Vector3(0.14, 0.75, 0.06), 0.15],
    [new THREE.Vector3(0.12, 0.6, 0.05), new THREE.Vector3(-0.3, 1.5, 0.2), 0.09],
    [new THREE.Vector3(0.12, 0.65, 0.05), new THREE.Vector3(0.6, 1.35, -0.15), 0.08],
    [new THREE.Vector3(0.08, 0.5, 0.02), new THREE.Vector3(-0.05, 1.4, -0.55), 0.07],
  ];
  for (const [a, b, r] of limbs) {
    const g = new THREE.CylinderGeometry(r * 0.55, r, a.distanceTo(b), 7, 1, true).toNonIndexed();
    g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize()));
    g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
    wood.push(g);
  }
  const centre = new THREE.Vector3(0.1, 1.45, 0);
  for (let i = 0; i < 26; i++) {
    const a = i * 2.39996, y = 1 - (i / 25) * 1.7, r = Math.sqrt(Math.max(0, 1 - y * y)) || 0.2;
    const p = new THREE.Vector3(Math.cos(a) * r * 0.85, y * 0.62, Math.sin(a) * r * 0.85).multiplyScalar(0.72 + rnd() * 0.42);
    const g = new THREE.PlaneGeometry(1.05, 1.0).toNonIndexed();
    g.applyQuaternion(new THREE.Quaternion().setFromEuler(new THREE.Euler((rnd() - 0.5) * 1.1, a + rnd() * 0.8, (rnd() - 0.5) * 1.1)));
    g.translate(p.x + centre.x, p.y + centre.y, p.z + centre.z);
    const q = g.attributes.position as THREE.BufferAttribute, nr = g.attributes.normal as THREE.BufferAttribute;
    for (let k = 0; k < q.count; k++) { const v = new THREE.Vector3().fromBufferAttribute(q, k).sub(centre); v.y = v.y * 1.2 + 0.25; v.normalize(); nr.setXYZ(k, v.x, v.y, v.z); }
    crown.push(g);
  }
  return { crown: mergeGeometries(crown)!, wood: mergeGeometries(wood)! };
}

export const windUniform = { value: 0 };

function plantMaterial(map: THREE.Texture, sway: number, fadeStart = 0, fadeEnd = 0) {
  const m = new THREE.MeshLambertMaterial({ map, alphaTest: 0.38, side: THREE.DoubleSide });
  m.customProgramCacheKey = () => `plant-${sway}-${fadeEnd}`;
  m.onBeforeCompile = s => {
    s.uniforms.uWind = windUniform;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nuniform float uWind; varying float vH;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
vH = position.y;
{ vec3 io = instanceMatrix[3].xyz;
  ${fadeEnd > 0 ? `transformed *= 1.0 - smoothstep(${fadeStart.toFixed(1)}, ${fadeEnd.toFixed(1)}, distance(io, cameraPosition));` : ''}
  float gust = 0.55 + 0.45 * sin(uWind * 0.7 - io.x * 0.06 - io.z * 0.04);
  transformed.x += ${sway.toFixed(3)} * position.y * position.y * gust * sin(uWind * 5.1 + io.x * 1.7 + position.z * 3.0);
  transformed.z += ${sway.toFixed(3)} * position.y * position.y * gust * cos(uWind * 4.3 + io.z * 1.3 + position.x * 3.0); }`);
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vH;')
      // cards must not flip their lighting by which side faces the camera
      .replace('#include <normal_fragment_begin>', 'vec3 normal = normalize(vNormal); vec3 nonPerturbedNormal = normal;')
      // leaves let light through: a plant between you and the sun glows at its edges
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
#if NUM_DIR_LIGHTS > 0
{ float back = pow(max(dot(-geometryViewDir, directLight.direction), 0.0), 4.0);
  reflectedLight.directDiffuse += diffuseColor.rgb * directLight.color * back * 0.22; }
#endif`)
      .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= 0.4 + 0.6 * smoothstep(0.0, 0.6, vH);');
  };
  return m;
}

export const GRASS_RANGE = 62, PEBBLE_RANGE = 26;

export function makePropKit() {
  const tree = juniperGeometry();
  const bark = new THREE.MeshLambertMaterial({ color: 0x7a6552 });
  return {
    rockA: rockGeometry(3, 2), rockB: rockGeometry(8, 2), pebble: rockGeometry(5, 1),
    shrub: cards(4, 1.7, 1.15, 0), grass: cards(3, 1.0, 0.95, 0),
    tree: tree.crown, trunk: tree.wood, bark,
    shrubMat: plantMaterial(sageTexture(), 0.035),
    grassMat: plantMaterial(grassTexture(), 0.11, GRASS_RANGE * 0.7, GRASS_RANGE),
    treeMat: plantMaterial(juniperTexture(), 0.008),
  };
}
