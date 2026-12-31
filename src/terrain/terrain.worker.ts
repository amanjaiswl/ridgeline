import { BackdropRequest, ChunkBuilder, ChunkData, ChunkRequest } from './chunkBuilder';

const builder = new ChunkBuilder();
const EMPTY = new Uint32Array(0);

/** Everything but the (shared, main-thread-built) index buffer moves across without copying. */
function pack(d: ChunkData): [ChunkData, Transferable[]] {
  d.indices = EMPTY;
  const t: Transferable[] = [d.positions.buffer, d.normals.buffer, d.colors.buffer, d.mats.buffer, d.light.buffer, d.trail.buffer, d.heights.buffer, d.boulders.buffer];
  for (const p of Object.values(d.props)) t.push(p.matrices.buffer, p.colors.buffer);
  return [d, t];
}

self.onmessage = (e: MessageEvent<ChunkRequest | BackdropRequest>) => {
  if ('backdrop' in e.data) {
    const { id, backdrop } = e.data;
    const packed = builder.buildBackdrop(backdrop.cx, backdrop.cz, id).map(pack);
    (self as any).postMessage({ id, tiles: packed.map(p => p[0]) }, packed.flatMap(p => p[1]));
  } else {
    const [d, t] = pack(builder.build(e.data));
    (self as any).postMessage(d, t);
  }
};
