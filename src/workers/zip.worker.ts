/// Dedicated Web Worker: CRC-32 + ZIP assembly for dataset export, off the main thread.
import { buildZipBlobAsync, type VirtualFileEntry } from '../core/zip.ts';

type Request = { id: number; op: 'ping' } | { id: number; op: 'zip'; entries: VirtualFileEntry[] };

interface WorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent<Request>) => void): void;
}

const scope = self as unknown as WorkerScope;

scope.addEventListener('message', async (e) => {
  const req = e.data;
  if (req.op === 'ping') {
    scope.postMessage({ id: req.id, ok: true });
    return;
  }
  const { id, entries } = req;
  try {
    let lastReport = 0;
    const blob = await buildZipBlobAsync(entries, {
      onProgress: (done, total) => {
        const now = performance.now();
        if (done === 1 || now - lastReport >= 100 || done === total) {
          lastReport = now;
          scope.postMessage({ id, progress: { done, total } });
        }
      },
    });
    scope.postMessage({ id, ok: true, result: blob });
  } catch (err) {
    scope.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});
