import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ZIP_MAX_BYTES,
  ZIP_MAX_ENTRIES,
  buildZipArchive,
  buildZipBlobAsync,
  buildZipChunks,
  crc32,
  preflightZip,
  utf8,
  type VirtualFileEntry,
} from '../src/core/zip.ts';
import { buildZipInBackground } from '../src/core/workerClient.ts';

const empty = new Uint8Array(0);
const files = [
  { path: 'images/卫星.png', bytes: utf8('image') },
  { path: 'labels/卫星.txt', bytes: empty },
];

test('ZIP32 rejects the ZIP64 sentinel and 65,536 entries before reading any contents', async () => {
  const many = Array.from({ length: ZIP_MAX_ENTRIES }, (_, i) => ({
    path: 'labels/' + i + '.txt', bytes: empty,
  }));
  assert.equal(preflightZip(many).entryCount, 65534);
  many.push({ path: 'labels/next.txt', bytes: empty });
  assert.throws(() => buildZipChunks(many), /65535.*文件夹/);
  many.push({ path: 'labels/last.txt', bytes: empty });
  assert.throws(() => buildZipArchive(many), /65536.*文件夹/);
  await assert.rejects(buildZipBlobAsync(many), /65536.*文件夹/);
  await assert.rejects(buildZipInBackground(many), /65536.*文件夹/);
});

test('ZIP32 includes headers, UTF-8 names, directory and end record in the exact limit', async () => {
  assert.deepEqual(preflightZip([]), { entryCount: 0, totalBytes: 22 });
  assert.equal(preflightZip(files).totalBytes, buildZipArchive(files).byteLength);
  // Test the 4 GiB boundary using metadata alone, without allocating large payloads.
  const payload = (size: number) => ({ path: 'a', bytes: { size } as Blob });
  const overhead = 30 + 1 + 46 + 1 + 22;
  const lastSafe = ZIP_MAX_BYTES - overhead;
  assert.equal(preflightZip([payload(lastSafe)]).totalBytes, ZIP_MAX_BYTES);
  assert.throws(() => preflightZip([payload(lastSafe + 1)]), /文件夹/);
  assert.throws(() => preflightZip([payload(lastSafe), ...files]), /文件夹/);
  for (const size of [-1, NaN, 1.2, 0xffffffff, 0x100000000]) {
    assert.throws(() => preflightZip([payload(size)]), /文件夹/);
  }
  const first = new Blob(['no reads']);
  let reads = 0;
  first.slice = () => { reads++; return new Blob(); };
  await assert.rejects(
    buildZipBlobAsync([{ path: 'first', bytes: first }, payload(lastSafe)]),
    /文件夹/,
  );
  assert.equal(reads, 0);
});

test('ZIP rejects unrepresentable UTF-8 paths, traversal and colliding names', () => {
  const long = ('星'.repeat(100) + '/').repeat(220) + 'a.txt';
  assert.ok(long.length < 65535);
  assert.throws(() => preflightZip([{ path: long, bytes: empty }]), /UTF-8/);
  for (const path of ['../a', 'a\\..\\b', '/dir/a', 'C:/data', 'a//b', 'a\0b', '\ud800']) {
    assert.throws(() => preflightZip([{ path, bytes: empty }]));
  }
  assert.throws(() => buildZipArchive([...files, { path: 'IMAGES/卫星.png', bytes: empty }]));
});

test('multi-slice CRC is byte-identical and limits transient Blob reads to one MiB', async () => {
  const bytes = new Uint8Array(2 * 1024 * 1024 + 9);
  bytes.set([13, 42, 255], 1024 * 1024 - 1);
  bytes[bytes.length - 1] = 127;
  const blob = new Blob([bytes]);
  const reads: number[] = [];
  const slice = blob.slice.bind(blob);
  blob.slice = (start, end) => {
    const part = slice(start, end);
    reads.push(part.size);
    return part;
  };
  blob.arrayBuffer = () => { throw new Error('whole Blob read'); };
  const result = await buildZipBlobAsync([{ path: 'a', bytes: blob }]);
  assert.deepEqual(reads, [1024 * 1024, 1024 * 1024, 9]);
  const archive = new Uint8Array(await result.arrayBuffer());
  assert.equal(new DataView(archive.buffer).getUint32(14, true), crc32(bytes));
  assert.deepEqual(archive, buildZipArchive([{ path: 'a', bytes }]));
});

test('abort within a CRC chunk sequence or at final progress discards the archive and permits retry', async () => {
  const abort = new AbortController();
  let progress = 0;
  await assert.rejects(buildZipBlobAsync([
    { path: 'large', bytes: new Uint8Array(1024 * 1024 + 1) },
  ], {
    signal: abort.signal,
    yieldIfNeeded: async () => { abort.abort(); },
    onProgress: () => { progress++; },
  }), { name: 'AbortError' });
  assert.equal(progress, 0);
  await assert.rejects(buildZipInBackground(files, undefined, abort.signal), { name: 'AbortError' });
  const final = new AbortController();
  await assert.rejects(buildZipInBackground(files, (done, total) => {
    if (done === total) final.abort();
  }, final.signal), { name: 'AbortError' });
  assert.equal((await buildZipInBackground(files)).size, preflightZip(files).totalBytes);
});

test('dedicated worker cancels during ping and progress, handles clone failure and restarts cleanly', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  let workers = 0;
  let stopped = 0;
  let failClone = false;
  class TestWorker extends EventTarget {
    constructor() { super(); workers++; }
    postMessage({ id, op, entries }: { id: number; op: string; entries: VirtualFileEntry[] }) {
      const reply = (payload: object) => this.dispatchEvent(new MessageEvent('message', { data: { id, ...payload } }));
      if (op === 'ping') return queueMicrotask(() => reply({ ok: true }));
      if (failClone) throw new DOMException('structured clone failed', 'DataCloneError');
      queueMicrotask(() => {
        reply({ progress: { done: 1, total: entries.length } });
        // This deliberately races a completion message with cancel.
        reply({ ok: true, result: new Blob([buildZipArchive(entries)]) });
      });
    }
    terminate() { stopped++; }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: TestWorker });
  await assert.rejects(buildZipInBackground([...files, ...files]));
  assert.equal(workers, 0);
  const duringPing = new AbortController();
  const ping = buildZipInBackground(files, undefined, duringPing.signal);
  duringPing.abort();
  await assert.rejects(ping, { name: 'AbortError' });
  const duringWork = new AbortController();
  await assert.rejects(buildZipInBackground(files, () => duringWork.abort(), duringWork.signal),
    { name: 'AbortError' });
  failClone = true;
  await assert.rejects(buildZipInBackground(files), { name: 'DataCloneError' });
  failClone = false;
  await assert.rejects(buildZipInBackground(files, () => { throw new Error('progress error'); }),
    /progress error/);
  const result = await buildZipInBackground(files);
  assert.equal(result.size, preflightZip(files).totalBytes);
  assert.equal(workers, 5);
  assert.equal(stopped, workers);
});
