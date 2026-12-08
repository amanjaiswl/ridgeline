/// <reference lib="webworker" />
import { ChunkBuilder, ChunkRequest } from './chunkBuilder';

const builder = new ChunkBuilder();

self.onmessage = (e: MessageEvent<ChunkRequest>) => {
  const data = builder.build(e.data);
  const transfer = [data.positions.buffer, data.normals.buffer, data.colors.buffer, data.mats.buffer, data.light.buffer, data.indices.buffer, data.rocks.buffer, data.scrub.buffer, data.props.buffer];
  (self as unknown as DedicatedWorkerGlobalScope).postMessage(data, transfer as Transferable[]);
};
