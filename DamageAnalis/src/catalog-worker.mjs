import { parentPort, workerData } from 'node:worker_threads';
import { searchCatalog } from './catalog-build.mjs';
import { searchCatalogNative } from './catalog-native.mjs';

const { stop, ...options } = workerData;
const view = new Int32Array(stop);
const stopped = () => Atomics.load(view, 0) !== 0;
let result;
try {
  result = await searchCatalogNative(options, { stopped, onProgress: (progress) => parentPort.postMessage(progress) });
  result.engine = 'Rust';
} catch {
  result = searchCatalog({
    ...options, stopped,
    onProgress: ({ score, evaluations, sigils }) =>
      parentPort.postMessage({ score, evaluations, count: sigils.length, engine: 'JavaScript' }),
  });
  result.engine = 'JavaScript';
}
parentPort.postMessage({ result });
