import { assembleLayout, type LayoutRequest, type LayoutReply } from '../core/exportLayout.ts';

// One export per worker. Terminating this worker cancels even a long COCO JSON.stringify.
const scope = self as unknown as {
  postMessage(data: LayoutReply, transfer?: Transferable[]): void;
  onmessage: (event: MessageEvent<LayoutRequest>) => void;
};
scope.onmessage = async ({ data }) => {
  try {
    let last = 0;
    const files = await assembleLayout(data, undefined, (done, total) => {
      const now = performance.now();
      if (now - last < 80 && done !== total) return;
      last = now;
      scope.postMessage({ done });
    });
    // Transfer generated text/labels. Images are immutable Blob references.
    const buffers = new Set<ArrayBuffer>();
    for (const { bytes } of files) {
      if (bytes instanceof Uint8Array) buffers.add(bytes.buffer as ArrayBuffer);
    }
    scope.postMessage({ files }, [...buffers]);
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
