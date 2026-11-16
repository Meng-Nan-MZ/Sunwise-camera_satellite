/**
 * Thin RPC clients for the image-pipeline and ZIP Web Workers.
 *
 * Each worker is created lazily and verified with a `ping` round-trip before real work is sent
 * (so a transferred ImageBitmap is never lost to a worker that failed to load). If workers,
 * module workers, or OffscreenCanvas are unavailable, the same code runs on the main thread.
 */
import {
  ImagePipeline,
  type ReadoutParams,
  type ReadoutResult,
  type RenoiseParams,
  type RenoiseResult,
} from './imagePipeline.ts';
import { buildZipBlobAsync, type VirtualFileEntry } from './zip.ts';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  onProgress?: (done: number, total: number) => void;
}

interface WorkerReply {
  id: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  progress?: { done: number; total: number };
}

class WorkerRpc {
  private worker: Worker | null = null;
  private ready: Promise<boolean> | null = null;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private readonly factory: () => Worker;

  constructor(factory: () => Worker) {
    this.factory = factory;
  }

  /** Resolves true when the worker answered a ping, false if it cannot be used. */
  isAvailable(): Promise<boolean> {
    if (this.ready) return this.ready;
    this.ready = new Promise<boolean>((resolve) => {
      if (typeof Worker === 'undefined') {
        resolve(false);
        return;
      }
      let worker: Worker;
      try {
        worker = this.factory();
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => {
        worker.terminate();
        resolve(false);
      }, 4000);
      worker.addEventListener('error', () => {
        clearTimeout(timer);
        this.failAll(new Error('后台线程异常终止'));
        worker.terminate();
        this.worker = null;
        // Later calls transparently use the main-thread fallback.
        this.ready = Promise.resolve(false);
        resolve(false);
      });
      worker.addEventListener('message', (e: MessageEvent<WorkerReply>) => {
        const msg = e.data;
        if (msg.id === 0) {
          clearTimeout(timer);
          if (msg.ok === true) {
            this.worker = worker;
            resolve(true);
          } else {
            worker.terminate();
            resolve(false);
          }
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (msg.progress) {
          p.onProgress?.(msg.progress.done, msg.progress.total);
          return;
        }
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? '后台线程处理失败'));
      });
      worker.postMessage({ id: 0, op: 'ping' });
    });
    return this.ready;
  }

  call<T>(
    message: Record<string, unknown>,
    transfer: Transferable[] = [],
    onProgress?: (done: number, total: number) => void,
  ): Promise<T> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('后台线程不可用'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, onProgress });
      worker.postMessage({ ...message, id }, transfer);
    });
  }

  private failAll(err: Error) {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

const imageRpc = new WorkerRpc(
  () =>
    new Worker(new URL('../workers/imagePipeline.worker.ts', import.meta.url), {
      type: 'module',
      name: 'orbitallens-image-pipeline',
    }),
);
const zipRpc = new WorkerRpc(
  () =>
    new Worker(new URL('../workers/zip.worker.ts', import.meta.url), {
      type: 'module',
      name: 'orbitallens-zip',
    }),
);

let mainThreadPipeline: ImagePipeline | null = null;
let mainThreadQueue: Promise<unknown> = Promise.resolve();

/** Serializes fallback work so the shared canvas pool is never used re-entrantly. */
function runOnMainThread<T>(fn: (p: ImagePipeline) => Promise<T>): Promise<T> {
  mainThreadPipeline ??= new ImagePipeline();
  const pipeline = mainThreadPipeline;
  const next = mainThreadQueue.then(() => fn(pipeline));
  mainThreadQueue = next.catch(() => undefined);
  return next;
}

export async function runReadout(params: ReadoutParams): Promise<ReadoutResult> {
  if (await imageRpc.isAvailable()) {
    const transfer: Transferable[] = [params.frame];
    if (params.maskRgba instanceof ArrayBuffer) transfer.push(params.maskRgba);
    return imageRpc.call<ReadoutResult>({ op: 'readout', params }, transfer);
  }
  return runOnMainThread((p) => p.readout(params));
}

export async function runRenoise(params: RenoiseParams): Promise<RenoiseResult> {
  if (await imageRpc.isAvailable()) {
    return imageRpc.call<RenoiseResult>({ op: 'renoise', params });
  }
  return runOnMainThread((p) => p.renoise(params));
}

async function yieldToMain(): Promise<void> {
  const sched = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (sched?.yield) {
    await sched.yield();
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/** Builds the export ZIP in a worker; falls back to a main-thread build that yields every 50 ms. */
export async function buildZipInBackground(
  entries: VirtualFileEntry[],
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  if (await zipRpc.isAvailable()) {
    return zipRpc.call<Blob>({ op: 'zip', entries }, [], onProgress);
  }
  let deadline = performance.now() + 50;
  return buildZipBlobAsync(entries, {
    onProgress,
    yieldIfNeeded: async () => {
      if (performance.now() >= deadline) {
        await yieldToMain();
        deadline = performance.now() + 50;
      }
    },
  });
}
