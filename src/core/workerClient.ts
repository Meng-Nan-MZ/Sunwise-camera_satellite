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
import { buildZipBlobAsync, preflightZip, zipAbortError, type VirtualFileEntry } from './zip.ts';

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
  private cancelPing?: () => void;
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
      const finishPing = (available: boolean) => {
        if (!this.cancelPing) return;
        this.cancelPing = undefined;
        clearTimeout(timer);
        if (available) this.worker = worker;
        else worker.terminate();
        resolve(available);
      };
      this.cancelPing = () => finishPing(false);
      const timer = setTimeout(this.cancelPing, 4000);
      worker.addEventListener('error', () => {
        this.dispose(new Error('后台线程异常终止'));
      });
      worker.addEventListener('messageerror', () => {
        this.dispose(new Error('无法读取后台线程返回的数据。'));
      });
      worker.addEventListener('message', (e: MessageEvent<WorkerReply>) => {
        const msg = e.data;
        if (msg.id === 0) {
          finishPing(msg.ok === true);
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p) return;
        if (msg.progress) {
          try {
            p.onProgress?.(msg.progress.done, msg.progress.total);
          } catch (error) {
            this.pending.delete(msg.id);
            p.reject(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }
        this.pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error ?? '后台线程处理失败'));
      });
      try {
        worker.postMessage({ id: 0, op: 'ping' });
      } catch {
        finishPing(false);
      }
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
      try {
        worker.postMessage({ ...message, id }, transfer);
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  dispose(err?: Error) {
    this.cancelPing?.();
    this.worker?.terminate();
    this.worker = null;
    this.ready = Promise.resolve(false);
    for (const p of this.pending.values()) p.reject(err ?? new Error('后台线程已关闭。'));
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
    try {
      return await imageRpc.call<ReadoutResult>({ op: 'readout', params }, transfer);
    } catch (error) {
      // A failed structured clone leaves ownership on this thread.
      params.frame.close();
      throw error;
    }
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

/** Each export owns its ZIP worker. Abort can stop an active CRC without affecting other tasks. */
export async function buildZipInBackground(
  entries: VirtualFileEntry[],
  onProgress?: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  if (signal?.aborted) throw zipAbortError();
  if (typeof Worker !== 'undefined') {
    // Reject oversized archives before cloning thousands of entries to the worker.
    preflightZip(entries);
    const rpc = new WorkerRpc(
      () =>
        new Worker(new URL('../workers/zip.worker.ts', import.meta.url), {
          type: 'module',
          name: 'orbitallens-zip',
        }),
    );
    const cancel = () => rpc.dispose(zipAbortError());
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const ready = await rpc.isAvailable();
      if (signal?.aborted) throw zipAbortError();
      if (ready) return await rpc.call<Blob>({ op: 'zip', entries }, [], onProgress);
    } finally {
      signal?.removeEventListener('abort', cancel);
      rpc.dispose();
    }
  }
  let deadline = performance.now() + 16;
  return buildZipBlobAsync(entries, {
    onProgress,
    signal,
    yieldIfNeeded: async () => {
      if (performance.now() >= deadline) {
        await yieldToMain();
        deadline = performance.now() + 16;
      }
    },
  });
}
