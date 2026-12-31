import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { GRASS_RANGE, makePropKit, PEBBLE_RANGE } from '../render/props';
import { BackdropRequest, CHUNK, ChunkData, ChunkRequest, gridIndices, Instances } from './chunkBuilder';
import { makeRockMaterial, makeTerrainMaterial } from './terrainMaterial';

const LODS = [
  { maxDist: 200, seg: 128, scatter: true },   // 1 m
  { maxDist: 520, seg: 32, scatter: false },   // 4 m
  { maxDist: 1100, seg: 16, scatter: false },  // 8 m
];
const COLLIDER_DIST = 90;
const BACKDROP_HOLE = 1050;

interface Chunk {
  ix: number; iz: number;
  lod: number;                // shown LOD (−1 none)
  want: number;               // desired LOD this frame
  working: number;            // LOD currently being built in a worker (−1 none)
  mesh?: THREE.Mesh;
  data?: ChunkData;           // kept for LOD0 (collider, near props)
  colliders?: RAPIER.Collider[];
  scatter?: THREE.InstancedMesh[];
}

/** One draw call for a dense small prop: refilled from nearby chunks as the rider moves. */
class NearLayer {
  readonly mesh: THREE.InstancedMesh;
  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, readonly max: number, readonly range: number, readonly kind: 'grass' | 'pebble') {
    this.mesh = new THREE.InstancedMesh(geo, mat, max);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(max * 3), 3);
    this.mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false; this.mesh.matrixAutoUpdate = false;
    this.mesh.receiveShadow = true; this.mesh.count = 0;
  }
  refill(chunks: Iterable<Chunk>, p: THREE.Vector3, density: number) {
    const M = this.mesh.instanceMatrix.array as Float32Array, C = this.mesh.instanceColor!.array as Float32Array;
    const R = this.range + 10, R2 = R * R;
    let n = 0;
    for (const c of chunks) {
      const src = c.data?.props[this.kind];
      if (!src) continue;
      const qx = Math.max(c.ix * CHUNK - p.x, 0, p.x - (c.ix + 1) * CHUNK), qz = Math.max(c.iz * CHUNK - p.z, 0, p.z - (c.iz + 1) * CHUNK);
      if (qx * qx + qz * qz > R2) continue;
      const count = Math.floor((src.colors.length / 3) * 1), sm = src.matrices;
      for (let i = 0; i < count && n < this.max; i++) {
        if (density < 1 && (i * 0.61803) % 1 > density) continue;
        const o = i * 16, dx = sm[o + 12] - p.x, dz = sm[o + 14] - p.z;
        if (dx * dx + dz * dz > R2) continue;
        for (let k = 0; k < 16; k++) M[n * 16 + k] = sm[o + k];
        for (let k = 0; k < 3; k++) C[n * 3 + k] = src.colors[i * 3 + k];
        n++;
      }
    }
    this.mesh.count = n;
    for (const a of [this.mesh.instanceMatrix, this.mesh.instanceColor!]) { a.clearUpdateRanges(); a.addUpdateRange(0, n * a.itemSize); a.needsUpdate = true; }
  }
}

/** Streams worker-built terrain with distance LOD, colliders near the rider, and the far canyon country. */
export class TerrainManager {
  readonly group = new THREE.Group();
  /** share of grass/pebbles drawn (quality setting) */
  density = 1;
  backdropReady = false;
  private rider = { value: new THREE.Vector3() };
  private material = makeTerrainMaterial(this.rider, 'near');
  private backdropFull = makeTerrainMaterial(this.rider, 'backdrop');
  /** radius inside which the coarse far country is cut away: never wider than the detail that replaces it */
  private hole = { value: 0 };
  private backdropHole = makeTerrainMaterial(this.rider, 'backdrop-hole', this.hole);
  private rockMat = makeRockMaterial();
  private kit = makePropKit();
  private grass = new NearLayer(this.kit.grass, this.kit.grassMat, 5000, GRASS_RANGE, 'grass');
  private pebbles = new NearLayer(this.kit.pebble, makeRockMaterial(PEBBLE_RANGE * 0.6, PEBBLE_RANGE), 2600, PEBBLE_RANGE, 'pebble');
  private lastFill = new THREE.Vector3(Infinity, 0, 0);
  private nearDirty = false;
  private workers: Worker[] = [];
  private busy: boolean[] = [];
  private chunks = new Map<string, Chunk>();
  private index = new Map<number, THREE.BufferAttribute>();
  private nextId = 1;
  private inflight = new Map<number, Chunk>();
  private received: ChunkData[] = [];
  private queue: { chunk: Chunk; lod: number; d: number }[] = [];
  private backdropReq: BackdropRequest | null = null;
  private backdrop: { mesh: THREE.Mesh; x: number; z: number; size: number }[] = [];
  private cell = '';

  constructor(private world: RAPIER.World, workerCount = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 3))) {
    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
      w.onmessage = (e: MessageEvent) => {
        this.busy[i] = false;
        if (e.data.tiles) this.addBackdrop(e.data.tiles);
        else this.received.push(e.data);
        this.pump();
      };
      this.workers.push(w); this.busy.push(false);
    }
    this.group.add(this.grass.mesh, this.pebbles.mesh);
  }

  requestBackdrop(cx: number, cz: number) { this.backdropReq = { id: 0, backdrop: { cx, cz } }; }

  /** While riding, streaming runs on one core (two when solid ground is needed soon): on a laptop CPU work eats the
   *  graphics chip's power budget. A chunk takes ~0.5 s and full detail is requested 200 m ahead, so one keeps up. */
  gentle = false;
  private pump() {
    for (let i = 0; i < this.workers.length; i++) {
      if (this.gentle && this.busy.filter(Boolean).length >= (this.queue[0]?.lod === 0 && this.queue[0].d < 130 ? 2 : 1)) break;
      if (this.busy[i]) continue;
      if (this.backdropReq) { this.busy[i] = true; this.workers[i].postMessage(this.backdropReq); this.backdropReq = null; continue; }
      const item = this.queue.shift();
      if (!item) break;
      const id = this.nextId++;
      item.chunk.working = item.lod;
      this.inflight.set(id, item.chunk);
      this.busy[i] = true;
      this.workers[i].postMessage({ id, ix: item.chunk.ix, iz: item.chunk.iz, seg: LODS[item.lod].seg, scatter: LODS[item.lod].scatter } satisfies ChunkRequest);
    }
  }

  private meshOf(d: ChunkData, mat: THREE.Material) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(d.positions, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(d.normals, 4, true));
    geo.setAttribute('aCol', new THREE.BufferAttribute(d.colors, 4, true));
    geo.setAttribute('aMat', new THREE.BufferAttribute(d.mats, 4, true));
    geo.setAttribute('aLight', new THREE.BufferAttribute(d.light, 4, true));
    geo.setAttribute('aTrail', new THREE.BufferAttribute(d.trail, 2));
    let idx = this.index.get(d.seg);
    if (!idx) { idx = new THREE.BufferAttribute(gridIndices(d.seg).indices, 1); this.index.set(d.seg, idx); }
    geo.setIndex(idx);
    const h = (d.maxY - d.minY) / 2;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(d.size / 2, d.minY + h, d.size / 2), Math.hypot(d.size / 2, h, d.size / 2));
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(d.ox, 0, d.oz);
    mesh.matrixAutoUpdate = false; mesh.updateMatrix();
    return mesh;
  }

  private receive(d: ChunkData) {
    const chunk = this.inflight.get(d.id);
    this.inflight.delete(d.id);
    if (!chunk) return;
    const lod = LODS.findIndex(l => l.seg === d.seg);
    chunk.working = -1;
    if (this.chunks.get(chunk.ix + ',' + chunk.iz) !== chunk) return;  // dropped meanwhile
    if (lod !== chunk.want && chunk.lod !== -1) return;                // stale, keep what's shown
    this.dropMesh(chunk);
    const mesh = this.meshOf(d, this.material);
    mesh.receiveShadow = lod === 0; mesh.castShadow = lod === 0;
    this.group.add(mesh);
    chunk.mesh = mesh; chunk.lod = lod;
    if (lod === 0) { chunk.data = d; this.addScatter(chunk, d); this.nearDirty = true; }
    else { chunk.data = undefined; this.dropCollider(chunk); }
  }

  private addBackdrop(tiles: ChunkData[]) {
    for (const d of tiles) {
      const mesh = this.meshOf(d, this.backdropFull);
      this.group.add(mesh);
      this.backdrop.push({ mesh, x: d.ox, z: d.oz, size: d.size });
    }
    this.backdropReady = true;
    this.updateBackdrop();
  }

  /** Tiles fully under the streamed terrain are skipped; only the few on the seam pay for per-pixel discard. */
  private updateBackdrop() {
    const p = this.rider.value;
    let hole = BACKDROP_HOLE;
    for (const c of this.chunks.values()) if (c.lod === -1) hole = Math.min(hole, Math.hypot(Math.max(c.ix * CHUNK - p.x, 0, p.x - (c.ix + 1) * CHUNK), Math.max(c.iz * CHUNK - p.z, 0, p.z - (c.iz + 1) * CHUNK)));
    this.hole.value = hole;
    for (const b of this.backdrop) {
      const fx = Math.max(Math.abs(b.x - p.x), Math.abs(b.x + b.size - p.x)), fz = Math.max(Math.abs(b.z - p.z), Math.abs(b.z + b.size - p.z));
      const nx = Math.max(b.x - p.x, 0, p.x - b.x - b.size), nz = Math.max(b.z - p.z, 0, p.z - b.z - b.size);
      b.mesh.visible = Math.hypot(fx, fz) > hole;
      b.mesh.material = Math.hypot(nx, nz) > BACKDROP_HOLE + 200 ? this.backdropFull : this.backdropHole;
    }
  }

  private addScatter(chunk: Chunk, d: ChunkData) {
    const k = this.kit;
    const sphere = chunk.mesh!.geometry.boundingSphere!.clone(); sphere.center.x += d.ox; sphere.center.z += d.oz; sphere.radius += 3;
    const add = (inst: Instances | undefined, geo: THREE.BufferGeometry, mat: THREE.Material) => {
      if (!inst) return;
      const im = new THREE.InstancedMesh(geo, mat, 0);
      im.instanceMatrix = new THREE.InstancedBufferAttribute(inst.matrices, 16);
      if (mat !== k.bark) im.instanceColor = new THREE.InstancedBufferAttribute(inst.colors, 3);
      im.count = inst.colors.length / 3;
      im.boundingSphere = sphere;
      im.castShadow = im.receiveShadow = true;
      im.matrixAutoUpdate = false;
      this.group.add(im);
      (chunk.scatter ??= []).push(im);
    };
    add(d.props.rockA, k.rockA, this.rockMat); add(d.props.rockB, k.rockB, this.rockMat);
    add(d.props.shrub, k.shrub, k.shrubMat);
    add(d.props.tree, k.tree, k.treeMat); add(d.props.tree, k.trunk, k.bark);
  }

  private dropMesh(c: Chunk) {
    if (c.mesh) {
      this.group.remove(c.mesh);
      c.mesh.geometry.index = null;    // the index buffer is shared: keep it on the GPU
      c.mesh.geometry.dispose(); c.mesh = undefined;
    }
    if (c.scatter) { for (const o of c.scatter) { this.group.remove(o); o.dispose(); } c.scatter = undefined; }
    c.lod = -1;
  }
  private dropCollider(c: Chunk) {
    if (c.colliders) { for (const x of c.colliders) this.world.removeCollider(x, false); c.colliders = undefined; }
  }

  update(rider: THREE.Vector3) {
    this.rider.value.copy(rider);
    // at most one full-resolution chunk goes to the GPU per frame
    const arrived = this.received.length > 0;
    for (let heavy = 0; this.received.length && heavy < 1;) { const d = this.received.shift()!; if (d.seg === LODS[0].seg) heavy++; this.receive(d); }

    const cx = Math.floor(rider.x / CHUNK), cz = Math.floor(rider.z / CHUNK);
    // the wanted set only changes as the rider moves: re-plan every 8 m
    const cell = Math.floor(rider.x / 8) + ',' + Math.floor(rider.z / 8);
    if (cell !== this.cell || this.nearDirty) {
      this.cell = cell;
      const R = Math.ceil(LODS[LODS.length - 1].maxDist / CHUNK);
      const wanted = new Set<string>();
      const reqs: { chunk: Chunk; lod: number; d: number }[] = [];
      for (let dz = -R; dz <= R; dz++) for (let dx = -R; dx <= R; dx++) {
        const ix = cx + dx, iz = cz + dz;
        const d = Math.hypot(Math.max(ix * CHUNK - rider.x, 0, rider.x - (ix + 1) * CHUNK), Math.max(iz * CHUNK - rider.z, 0, rider.z - (iz + 1) * CHUNK));
        let c = this.chunks.get(ix + ',' + iz);
        // hysteresis: a chunk keeps its detail 40 m past the boundary instead of flickering across it
        const lod = LODS.findIndex((l, i) => d <= l.maxDist + (c && c.lod === i ? 40 : 0));
        if (lod < 0) continue;
        const key = ix + ',' + iz;
        wanted.add(key);
        if (!c) { c = { ix, iz, lod: -1, want: lod, working: -1 }; this.chunks.set(key, c); }
        c.want = lod;
        if (c.lod !== lod && c.working !== lod) reqs.push({ chunk: c, lod, d: d + (c.lod === -1 ? 0 : 150) });
        if (c.lod === 0 && c.data && !c.colliders && d < COLLIDER_DIST) this.buildCollider(c);
        if (c.colliders && d > COLLIDER_DIST + 60) this.dropCollider(c);
      }
      reqs.sort((a, b) => a.d - b.d);
      this.queue = reqs;
      for (const [key, c] of this.chunks) if (!wanted.has(key)) { this.dropMesh(c); this.dropCollider(c); this.chunks.delete(key); }
      this.updateBackdrop();
      this.pump();
    }
    if (arrived || this.hole.value < BACKDROP_HOLE) this.updateBackdrop();
    if (this.nearDirty || this.lastFill.distanceToSquared(rider) > 64) {
      this.nearDirty = false; this.lastFill.copy(rider);
      this.grass.refill(this.chunks.values(), rider, this.density);
      this.pebbles.refill(this.chunks.values(), rider, this.density);
    }
  }

  private buildCollider(c: Chunk) {
    const d = c.data!, D = RAPIER.ColliderDesc;
    c.colliders = [this.world.createCollider(D.heightfield(d.seg, d.seg, d.heights, { x: CHUNK, y: 1, z: CHUNK }).setTranslation(d.ox + CHUNK / 2, 0, d.oz + CHUNK / 2).setFriction(0.9))];
    // boulders beside the line are solid
    for (let i = 0; i < d.boulders.length; i += 4) c.colliders.push(this.world.createCollider(D.ball(d.boulders[i + 3]).setTranslation(d.ox + d.boulders[i], d.boulders[i + 1], d.oz + d.boulders[i + 2]).setFriction(0.8)));
  }

  /** True once the ground around a point is solid. */
  collidersReadyAt(x: number, z: number): boolean {
    const ix = Math.floor(x / CHUNK), iz = Math.floor(z / CHUNK);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const qx = Math.max((ix + dx) * CHUNK - x, 0, x - (ix + dx + 1) * CHUNK), qz = Math.max((iz + dz) * CHUNK - z, 0, z - (iz + dz + 1) * CHUNK);
      if (Math.hypot(qx, qz) > 40) continue;
      if (!this.chunks.get(ix + dx + ',' + (iz + dz))?.colliders) return false;
    }
    return true;
  }

  /** All full-detail chunks around the last position are on screen. */
  get nearReady() { for (const c of this.chunks.values()) if (c.want === 0 && c.lod !== 0) return false; return this.chunks.size > 0; }

  /** Every material and a stand-in mesh for it, so all shaders can be compiled behind the title screen. */
  warmupObjects(): THREE.Object3D[] {
    return this.backdrop.length ? [new THREE.Mesh(this.backdrop[0].mesh.geometry, this.backdropHole)] : [];
  }

  get pendingCount() { return this.queue.length + this.inflight.size + this.received.length; }
  get holeRadius() { return this.hole.value; }
  get chunkCount() { return this.chunks.size; }
}
