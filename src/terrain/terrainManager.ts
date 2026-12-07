import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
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
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWorldPos;
uniform vec3 uRider;
float h21(vec2 p){ p = fract(p*vec2(123.34, 456.21)); p += dot(p, p+45.32); return fract(p.x*p.y); }
float vnoise(vec2 p){ vec2 i=floor(p), f=fract(p); vec2 u=f*f*(3.0-2.0*f);
  return mix(mix(h21(i),h21(i+vec2(1,0)),u.x), mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x), u.y); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
${backdrop ? 'if (distance(vWorldPos.xz, uRider.xz) < ' + BACKDROP_DISCARD.toFixed(1) + ') discard;' : ''}
{
  float dist = distance(vWorldPos, cameraPosition);
  float fade = 1.0 - smoothstep(30.0, 160.0, dist);
  float n1 = vnoise(vWorldPos.xz * 2.3) * 0.5 + vnoise(vWorldPos.xz * 7.1) * 0.3 + vnoise(vWorldPos.xz*0.35)*0.6;
  // strata texture on vertical faces
  float strata = vnoise(vec2(vWorldPos.y * 1.1, (vWorldPos.x + vWorldPos.z) * 0.05));
  diffuseColor.rgb *= mix(1.0, 0.84 + 0.2 * n1 + 0.08 * strata, 0.35 + 0.65 * fade);
}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = clamp(roughnessFactor - 0.12 * vnoise(vWorldPos.xz * 3.0), 0.6, 1.0);`);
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
