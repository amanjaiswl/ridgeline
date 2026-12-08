import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { LAYER_METRES, loadTerrainTextures, terrainTexUniforms } from '../render/terrainTextures';
import { STRATA_COLS, STRATA_MID } from './heightfield';
const v3 = (c: readonly number[]) => `vec3(${c[0].toFixed(4)}, ${c[1].toFixed(4)}, ${c[2].toFixed(4)})`;
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Noise2D } from '../core/noise';
import { CHUNK, ChunkData, ChunkRequest } from './chunkBuilder';

const LODS = [
  { maxDist: 230, seg: 128, scatter: true },   // 1 m
  { maxDist: 560, seg: 32, scatter: false },   // 4 m
  { maxDist: 1100, seg: 16, scatter: false },  // 8 m
];
const COLLIDER_DIST = 190;
const BACKDROP_DISCARD = 1050;

interface Chunk {
  ix: number; iz: number;
  lod: number;                // shown LOD (−1 none)
  want: number;               // desired LOD this frame
  working: number;            // LOD currently being built in a worker (−1 none)
  mesh?: THREE.Mesh;
  data?: ChunkData;           // kept for LOD0 (collider)
  collider?: RAPIER.Collider;
  scatter?: THREE.Object3D[];
}

/** Streams terrain chunks (worker-built) with distance LOD, colliders near the rider, and a far backdrop. */
export class TerrainManager {
  readonly group = new THREE.Group();
  readonly material: THREE.MeshStandardMaterial;
  readonly backdropMaterial: THREE.MeshStandardMaterial;
  private workers: Worker[] = [];
  private busy: boolean[] = [];
  private chunks = new Map<string, Chunk>();
  private nextId = 1;
  private inflight = new Map<number, Chunk>();
  private riderUniform = { value: new THREE.Vector3() };
  private rockGeo: THREE.BufferGeometry;
  private scrubGeo: THREE.BufferGeometry;
  private cairnGeo: THREE.BufferGeometry;
  private rockMat: THREE.MeshStandardMaterial;
  private scrubMat: THREE.MeshStandardMaterial;
  backdropReady = false;
  onBackdrop?: () => void;

  constructor(private world: RAPIER.World, workerCount = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 2))) {
    loadTerrainTextures();
    this.material = makeTerrainMaterial(this.riderUniform, false);
    this.backdropMaterial = makeTerrainMaterial(this.riderUniform, true);
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent<ChunkData>) => { this.busy[i] = false; this.receive(e.data); this.pump(); };
      this.workers.push(w); this.busy.push(false);
    }
    this.rockGeo = makeRockGeometry();
    this.scrubGeo = makeScrubGeometry();
    this.cairnGeo = makeCairnGeometry(this.rockGeo);
    this.rockMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, vertexColors: false });
    this.scrubMat = new THREE.MeshStandardMaterial({ color: 0x6f6e4d, roughness: 1, flatShading: true });
  }

  private backdropReq: ChunkRequest | null = null;
  private queue: { chunk: Chunk; lod: number }[] = [];

  requestBackdrop(cx: number, cz: number) {
    this.backdropReq = { id: this.nextId++, ix: 0, iz: 0, seg: 300, scatter: false, backdrop: { size: 15000, seg: 300, cx, cz } };
  }

  private pump() {
    for (let i = 0; i < this.workers.length; i++) {
      if (this.busy[i]) continue;
      // nearest chunks first, but the backdrop goes once a couple of near chunks are underway
      if (this.backdropReq && (this.queue.length === 0 || this.inflight.size >= 2)) {
        this.busy[i] = true;
        this.workers[i].postMessage(this.backdropReq);
        this.backdropReq = null;
        continue;
      }
      const item = this.queue.shift();
      if (!item) break;
      const id = this.nextId++;
      item.chunk.working = item.lod;
      this.inflight.set(id, item.chunk);
      this.busy[i] = true;
      this.workers[i].postMessage({ id, ix: item.chunk.ix, iz: item.chunk.iz, seg: LODS[item.lod].seg, scatter: LODS[item.lod].scatter } satisfies ChunkRequest);
    }
  }

  private receive(d: ChunkData) {
    const chunk = this.inflight.get(d.id);
    this.inflight.delete(d.id);
    if (!chunk) { this.addBackdrop(d); return; }
    const lod = LODS.findIndex(l => l.seg === d.seg);
    chunk.working = -1;
    if (!this.chunks.has(chunk.ix + ',' + chunk.iz)) return;          // chunk dropped meanwhile
    if (lod !== chunk.want && chunk.lod !== -1) return;                // stale, keep what's shown
    this.dropMesh(chunk);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(d.positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(d.normals, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(d.colors, 3));
    geo.setAttribute('aMat', new THREE.BufferAttribute(d.mats, 4));
    geo.setAttribute('aLight', new THREE.BufferAttribute(d.light, 2));
    geo.setIndex(new THREE.BufferAttribute(d.indices, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, this.material);
    mesh.position.set(d.ox, 0, d.oz);
    mesh.receiveShadow = true;
    mesh.castShadow = lod <= 1;
    mesh.matrixAutoUpdate = false; mesh.updateMatrix();
    this.group.add(mesh);
    chunk.mesh = mesh; chunk.lod = lod;
    if (lod === 0) { chunk.data = d; this.addScatter(chunk, d); }
    else { chunk.data = undefined; this.dropCollider(chunk); }
  }

  private addBackdrop(d: ChunkData) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(d.positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(d.normals, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(d.colors, 3));
    geo.setAttribute('aMat', new THREE.BufferAttribute(d.mats, 4));
    geo.setAttribute('aLight', new THREE.BufferAttribute(d.light, 2));
    geo.setIndex(new THREE.BufferAttribute(d.indices, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, this.backdropMaterial);
    mesh.position.set(d.ox, 0, d.oz);
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false; mesh.updateMatrix();
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.backdropReady = true;
    this.onBackdrop?.();
  }

  private addScatter(chunk: Chunk, d: ChunkData) {
    const objs: THREE.Object3D[] = [];
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), e = new THREE.Euler();
    const col = new THREE.Color();
    const nRocks = d.rocks.length / 6;
    if (nRocks) {
      const im = new THREE.InstancedMesh(this.rockGeo, this.rockMat, nRocks);
      for (let i = 0; i < nRocks; i++) {
        const o = i * 6, sc = d.rocks[o + 3];
        p.set(d.ox + d.rocks[o], d.rocks[o + 1], d.oz + d.rocks[o + 2]);
        e.set((d.rocks[o + 5] - 0.5) * 0.5, d.rocks[o + 4], (d.rocks[o + 5] - 0.5) * 0.4);
        q.setFromEuler(e);
        s.set(sc * (0.8 + d.rocks[o + 5] * 0.6), sc * (0.55 + d.rocks[o + 5] * 0.3), sc);
        im.setMatrixAt(i, m.compose(p, q, s));
        const t = (Math.sin(i * 12.9898) * 43758.5453) % 1;
        col.setRGB(0.55 + 0.25 * Math.abs(t), 0.27 + 0.1 * Math.abs(t), 0.16 + 0.05 * Math.abs(t)).convertSRGBToLinear();
        im.setColorAt(i, col);
      }
      im.castShadow = true; im.receiveShadow = true;
      objs.push(im);
    }
    const nScrub = d.scrub.length / 5;
    if (nScrub) {
      const im = new THREE.InstancedMesh(this.scrubGeo, this.scrubMat, nScrub);
      for (let i = 0; i < nScrub; i++) {
        const o = i * 5, sc = d.scrub[o + 3];
        p.set(d.ox + d.scrub[o], d.scrub[o + 1], d.oz + d.scrub[o + 2]);
        q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), d.scrub[o + 4]);
        s.set(sc, sc * 0.75, sc);
        im.setMatrixAt(i, m.compose(p, q, s));
      }
      im.castShadow = true; im.receiveShadow = true;
      objs.push(im);
    }
    const nProps = d.props.length / 5;
    if (nProps) {
      const im = new THREE.InstancedMesh(this.cairnGeo, this.rockMat, nProps);
      for (let i = 0; i < nProps; i++) {
        const o = i * 5, sc = d.props[o + 3];
        p.set(d.ox + d.props[o], d.props[o + 1], d.oz + d.props[o + 2]);
        q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), d.props[o + 4]);
        s.setScalar(sc);
        im.setMatrixAt(i, m.compose(p, q, s));
        col.setRGB(0.7, 0.42, 0.28).convertSRGBToLinear();
        im.setColorAt(i, col);
      }
      im.castShadow = true;
      objs.push(im);
    }
    for (const o of objs) { o.matrixAutoUpdate = false; this.group.add(o); }
    chunk.scatter = objs;
  }

  private dropMesh(c: Chunk) {
    if (c.mesh) { this.group.remove(c.mesh); c.mesh.geometry.dispose(); c.mesh = undefined; }
    if (c.scatter) { for (const o of c.scatter) { this.group.remove(o); (o as THREE.InstancedMesh).dispose?.(); } c.scatter = undefined; }
    c.lod = -1;
  }
  private dropCollider(c: Chunk) {
    if (c.collider) { this.world.removeCollider(c.collider, false); c.collider = undefined; }
  }

  update(rider: THREE.Vector3) {
    this.riderUniform.value.copy(rider);
    const cx = Math.floor(rider.x / CHUNK), cz = Math.floor(rider.z / CHUNK);
    const R = Math.ceil(LODS[LODS.length - 1].maxDist / CHUNK);
    const wanted = new Set<string>();
    const reqs: { chunk: Chunk; lod: number; d: number }[] = [];
    for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
      const ix = cx + dx, iz = cz + dz;
      const qx = Math.max(ix * CHUNK - rider.x, 0, rider.x - (ix + 1) * CHUNK);
      const qz = Math.max(iz * CHUNK - rider.z, 0, rider.z - (iz + 1) * CHUNK);
      const d = Math.hypot(qx, qz);
      const lod = LODS.findIndex(l => d <= l.maxDist);
      if (lod < 0) continue;
      const key = ix + ',' + iz;
      wanted.add(key);
      let c = this.chunks.get(key);
      if (!c) { c = { ix, iz, lod: -1, want: lod, working: -1 }; this.chunks.set(key, c); }
      c.want = lod;
      if (c.lod !== lod && c.working !== lod) reqs.push({ chunk: c, lod, d: d + (c.lod === -1 ? 0 : 150) });
      if (c.lod === 0 && c.data && !c.collider && d < COLLIDER_DIST) this.buildCollider(c);
      if (c.collider && d > COLLIDER_DIST + 60) this.dropCollider(c);
    }
    // nearest (and missing) first
    reqs.sort((a, b) => a.d - b.d);
    this.queue = reqs.map(r => ({ chunk: r.chunk, lod: r.lod }));
    for (const [key, c] of this.chunks) {
      if (!wanted.has(key)) { this.dropMesh(c); this.dropCollider(c); this.chunks.delete(key); }
    }
    this.pump();
  }

  private buildCollider(c: Chunk) {
    const d = c.data!;
    const verts = d.positions.slice(0, d.gridVerts * 3);
    const idx = d.indices.slice(0, d.gridIndexCount);
    const desc = RAPIER.ColliderDesc.trimesh(verts, idx).setTranslation(d.ox, 0, d.oz).setFriction(0.9);
    c.collider = this.world.createCollider(desc);
  }

  /** True once the chunks around a point have physics colliders. */
  collidersReadyAt(x: number, z: number): boolean {
    const ix = Math.floor(x / CHUNK), iz = Math.floor(z / CHUNK);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const c = this.chunks.get(ix + dx + ',' + (iz + dz));
      const qx = Math.max((ix + dx) * CHUNK - x, 0, x - (ix + dx + 1) * CHUNK);
      const qz = Math.max((iz + dz) * CHUNK - z, 0, z - (iz + dz + 1) * CHUNK);
      if (Math.hypot(qx, qz) > 60) continue;
      if (!c || !c.collider) return false;
    }
    return true;
  }

  get pendingCount() { return this.queue.length + this.inflight.size; }
  get chunkCount() { return this.chunks.size; }
}

// ---------- materials & props ----------
function makeTerrainMaterial(rider: { value: THREE.Vector3 }, backdrop: boolean) {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.93, metalness: 0 });
  m.onBeforeCompile = shader => {
    shader.uniforms.uRider = rider;
    Object.assign(shader.uniforms, terrainTexUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aMat;\nattribute vec2 aLight;\nvarying vec4 vMat;\nvarying vec2 vLight;\nvarying vec3 vWorldPos;\nvarying vec3 vWN;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;\nvWN = normalize(mat3(modelMatrix) * objectNormal);\nvMat = aMat;\nvLight = aLight;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
precision highp sampler2DArray;
varying vec3 vWorldPos;
varying vec3 vWN;
varying vec4 vMat;
varying vec2 vLight;
uniform vec3 uRider;
uniform sampler2DArray uAlb, uNor, uArm;
uniform vec3 uMean[5];
uniform float uTexReady;
${'const vec3 S_DEEP = ' + v3(STRATA_COLS.deep) + ', S_ORANGE = ' + v3(STRATA_COLS.orange) + ', S_CREAM = ' + v3(STRATA_COLS.cream) + ', S_MID = ' + v3(STRATA_MID) + ';'}
const float LAYER_M[5] = float[5](${LAYER_METRES.map(v => v.toFixed(3)).join(', ')});
float h21(vec2 p){ p = fract(p*vec2(123.34, 456.21)); p += dot(p, p+45.32); return fract(p.x*p.y); }
float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f);
  return mix(mix(h21(i),h21(i+vec2(1,0)),u.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x), u.y); }
// stochastic tiling (iq, 2 taps): a low-frequency noise picks one of 8 random offsets per region and blends
// to the next — the photo never repeats on a visible grid. Same offsets for albedo / normal / ARM.
void sampleNoTile(float L, vec2 uv, vec2 dx, vec2 dy, out vec3 alb, out vec2 nxy, out vec2 ra) {
  float k = vnoise(uv * 0.21 + L * 17.0) * 8.0;
  float i = floor(k), f = fract(k);
  vec2 oa = sin(vec2(3.0, 7.0) * i), ob = sin(vec2(3.0, 7.0) * (i + 1.0));
  vec3 ca = textureGrad(uAlb, vec3(uv + oa, L), dx, dy).rgb;
  vec3 cb = textureGrad(uAlb, vec3(uv + ob, L), dx, dy).rgb;
  float bl = smoothstep(0.2, 0.8, f - 0.1 * dot(ca - cb, vec3(1.0)));
  alb = mix(ca, cb, bl);
  nxy = mix(textureGrad(uNor, vec3(uv + oa, L), dx, dy).xy, textureGrad(uNor, vec3(uv + ob, L), dx, dy).xy, bl) * 2.0 - 1.0;
  vec3 aa = textureGrad(uArm, vec3(uv + oa, L), dx, dy).rgb, ab = textureGrad(uArm, vec3(uv + ob, L), dx, dy).rgb;
  ra = mix(aa, ab, bl).gr; // (roughness, ao)
}
float n1d(float x){ float i = floor(x), f = fract(x); return mix(h21(vec2(i, 7.13)), h21(vec2(i + 1.0, 7.13)), f * f * (3.0 - 2.0 * f)); }
float lum(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
${backdrop ? 'if (distance(vWorldPos.xz, uRider.xz) < ' + BACKDROP_DISCARD.toFixed(1) + ') discard;' : ''}
vec3 tNw = normalize(vWN);
float tRough = 0.93, tAO = 1.0;
{
  vec3 P = vWorldPos;
  vec3 dPx = dFdx(P), dPy = dFdy(P); // derivatives in uniform control flow, reused by every layer
  vec3 Ng = normalize(vWN);
  float dist = distance(P, cameraPosition);
  // 50 m scale variation: big soft value/hue shifts so no two hillsides match
  float macro = vnoise(P.xz * 0.02) * 0.6 + vnoise(P.xz * 0.0055) * 0.4;
  diffuseColor.rgb *= 0.86 + 0.28 * macro;
  // sandstone bedding per pixel from world height: irregular beds (1D value noise, not sines — regular
  // stripes read as carpet), occasional bleached caps, faint laminae that fade before they can moiré
  {
    float warp = (vnoise(P.xz / 160.0) * 2.0 - 1.0) * 1.6 + (vnoise(P.xz / 37.0) - 0.5) * 0.5;
    float bed = n1d(P.y / 9.0 + warp) * 0.7 + n1d(P.y / 3.3 + warp * 1.4 + 17.0) * 0.3;
    vec3 sc = mix(S_DEEP, S_ORANGE, smoothstep(0.25, 0.75, bed));
    float cap = smoothstep(0.74, 0.86, n1d(P.y / 5.5 + warp * 1.2 + 31.0));
    sc = mix(sc, S_CREAM, cap * 0.65);
    float lamFade = 1.0 - smoothstep(15.0, 60.0, dist);
    float lam = 1.0 + lamFade * 0.07 * (n1d(P.y / 0.7 + warp * 3.0 + 5.0) - 0.5);
    float rockness = clamp(1.0 - vMat.x - vMat.y, 0.0, 1.0);
    diffuseColor.rgb *= mix(vec3(1.0), sc / S_MID * lam, rockness);
  }
  ${backdrop ? '' : `
  if (uTexReady > 0.5) {
    float detail = 1.0 - smoothstep(180.0, 600.0, dist);          // photo detail fades into macro colour far away
    float nStr = mix(0.35, 1.0, 1.0 - smoothstep(25.0, 140.0, dist)); // normal detail strongest up close
    float slope = 1.0 - Ng.y;
    float wCliff = smoothstep(0.30, 0.55, slope);
    vec4 mw = max(vMat, 0.0) * (1.0 - wCliff);
    float W[5] = float[5](mw.x, mw.y, mw.z, mw.w, wCliff);
    vec3 A[5]; vec3 N[5]; vec2 R[5]; float Hh[5];
    for (int l = 0; l < 5; l++) {
      A[l] = uMean[l]; N[l] = Ng; R[l] = vec2(0.9, 1.0); Hh[l] = 1.0;
      if (W[l] < 0.01) continue;
      float L = float(l), sc = 1.0 / LAYER_M[l];
      vec3 alb; vec2 nxy; vec2 ra;
      if (l < 4) {
        // planar (top-down) projection; uv = (x, -z) keeps the tangent frame right-handed: T=+x, B=-z
        vec2 uv = vec2(P.x, -P.z) * sc;
        sampleNoTile(L, uv, vec2(dPx.x, -dPx.z) * sc, vec2(dPy.x, -dPy.z) * sc, alb, nxy, ra);
        N[l] = normalize(Ng + nStr * (vec3(1, 0, 0) * nxy.x + vec3(0, 0, -1) * nxy.y));
      } else {
        // cliffs: biplanar on the walls, v = world height so the scanned bedding stays horizontal
        vec2 bw = pow(abs(Ng.xz), vec2(4.0)); bw /= max(bw.x + bw.y, 1e-4);
        float sx = Ng.x >= 0.0 ? -1.0 : 1.0, sz = Ng.z >= 0.0 ? 1.0 : -1.0;
        vec3 a1, a2; vec2 n1, n2, r1, r2;
        vec2 u1 = vec2(P.z * sx, P.y) * sc, u2 = vec2(P.x * sz, P.y) * sc;
        sampleNoTile(L, u1, vec2(dPx.z * sx, dPx.y) * sc, vec2(dPy.z * sx, dPy.y) * sc, a1, n1, r1);
        sampleNoTile(L, u2, vec2(dPx.x * sz, dPx.y) * sc, vec2(dPy.x * sz, dPy.y) * sc, a2, n2, r2);
        alb = a1 * bw.x + a2 * bw.y; ra = r1 * bw.x + r2 * bw.y;
        vec3 d1 = vec3(0, 0, sx) * n1.x + vec3(0, 1, 0) * n1.y;
        vec3 d2 = vec3(sz, 0, 0) * n2.x + vec3(0, 1, 0) * n2.y;
        N[l] = normalize(Ng + nStr * (d1 * bw.x + d2 * bw.y));
      }
      A[l] = alb; R[l] = ra;
      Hh[l] = lum(alb) / max(lum(uMean[l]), 1e-3);
    }
    // height blend: the layer whose surface stands higher wins (sand fills the cracks, rock pokes through)
    float ma = 0.0;
    for (int l = 0; l < 5; l++) if (W[l] >= 0.01) ma = max(ma, W[l] + 0.35 * Hh[l]);
    vec3 albS = vec3(0), nS = vec3(0); vec2 rS = vec2(0); float bS = 0.0;
    for (int l = 0; l < 5; l++) {
      if (W[l] < 0.01) continue;
      float b = max(W[l] + 0.35 * Hh[l] - ma + 0.22, 0.0);
      albS += (A[l] / max(uMean[l], vec3(1e-3))) * b; nS += N[l] * b; rS += R[l] * b; bS += b;
    }
    if (bS > 0.0) {
      albS /= bS; rS /= bS;
      // photo detail calibrated to the art-directed macro colour: albedo = macro × tex / texMean
      diffuseColor.rgb = mix(diffuseColor.rgb, clamp(diffuseColor.rgb * albS, 0.02, 0.6), detail);
      tNw = normalize(mix(Ng, normalize(nS), detail));
      tRough = mix(0.93, rS.x, detail);
      tAO = mix(1.0, rS.y, detail);
    }
  }`}
}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = clamp(tRough, 0.45, 1.0);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
normal = normalize((viewMatrix * vec4(tNw, 0.0)).xyz);`)
      .replace('#include <lights_fragment_begin>', THREE.ShaderChunk.lights_fragment_begin.replace(
        'getDirectionalLightInfo( directionalLight, directLight );',
        // baked landscape shadow beyond the shadow map's reach (±70 m around the rider), blended in before its edge
        'getDirectionalLightInfo( directionalLight, directLight );\ndirectLight.color *= mix(1.0, vLight.x, smoothstep(40.0, 62.0, distance(vWorldPos.xz, cameraPosition.xz)));'))
      .replace('#include <aomap_fragment>', `#include <aomap_fragment>
// sky visibility: occluded sky is replaced by warm bounce off the surrounding red rock
reflectedLight.indirectDiffuse *= tAO * mix(vec3(0.46, 0.33, 0.27), vec3(1.0), vLight.y);
reflectedLight.indirectSpecular *= vLight.y;
reflectedLight.indirectSpecular *= tAO * tAO;
reflectedLight.directDiffuse *= mix(1.0, tAO, 0.35); // crevice darkening reads even in sun`);
  };
  return m;
}

function makeRockGeometry() {
  const g = new THREE.IcosahedronGeometry(1, 2);
  const n = new Noise2D(99);
  const pos = g.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = 1 + 0.28 * n.n(x * 1.7 + z, y * 1.7) + 0.12 * n.n(x * 4, z * 4 + y);
    pos.setXYZ(i, x * k, Math.max(y * k, -0.35), z * k);
  }
  g.computeVertexNormals();
  return g;
}

function makeScrubGeometry() {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 5; i++) {
    const g = new THREE.IcosahedronGeometry(0.45 + (i % 3) * 0.1, 0);
    g.translate(Math.cos(i * 2.4) * 0.35, 0.3 + (i % 2) * 0.15, Math.sin(i * 2.4) * 0.35);
    parts.push(g);
  }
  return mergeGeometries(parts)!;
}

function makeCairnGeometry(rock: THREE.BufferGeometry) {
  const parts: THREE.BufferGeometry[] = [];
  const sizes = [0.32, 0.25, 0.18, 0.12];
  let y = 0;
  sizes.forEach((s, i) => {
    const g = rock.clone();
    g.scale(s * 1.2, s * 0.6, s);
    g.rotateY(i * 1.3);
    g.translate(0, y + s * 0.5, 0);
    y += s * 0.95;
    parts.push(g);
  });
  return mergeGeometries(parts)!;
}
