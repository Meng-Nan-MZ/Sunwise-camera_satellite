/// Dedicated Web Worker: sensor readout, noise synthesis, and PNG/JPEG encoding off the main thread.
import {
  ImagePipeline,
  type ReadoutParams,
  type RenoiseParams,
} from '../core/imagePipeline.ts';

type Request =
  | { id: number; op: 'ping' }
  | { id: number; op: 'readout'; params: ReadoutParams }
  | { id: number; op: 'renoise'; params: RenoiseParams };

interface WorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<Request>) => void): void;
}

const scope = self as unknown as WorkerScope;
const pipeline = new ImagePipeline();

// Requests are processed strictly in order so the shared canvas pool is never used concurrently.
let queue: Promise<void> = Promise.resolve();

scope.addEventListener('message', (e) => {
  const req = e.data;
  if (req.op === 'ping') {
    scope.postMessage({
      id: req.id,
      ok: typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function',
    });
    return;
  }
  queue = queue.then(async () => {
    try {
      const result =
        req.op === 'readout'
          ? await pipeline.readout(req.params)
          : await pipeline.renoise(req.params);
      scope.postMessage({ id: req.id, ok: true, result });
    } catch (err) {
      scope.postMessage({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
});
