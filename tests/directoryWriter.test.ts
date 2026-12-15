import assert from 'node:assert/strict';
import test from 'node:test';
import { writeDatasetToDirectory } from '../src/core/exporter.ts';
import { utf8, type FileData } from '../src/core/zip.ts';

const entry = (path: string, contents = path) => ({ path, bytes: utf8(contents) });

// A File System Access test double. Creating a file leaves a zero-byte entry even if writing fails.
function disk() {
  const files = new Map<string, Blob>();
  const dirs = new Set(['']);
  const operations: string[] = [];
  const hooks: { onWrite?: (path: string) => void; onOpen?: (path: string) => void } = {};
  function missing(): never {
    throw new DOMException('Missing', 'NotFoundError');
  }
  function directory(prefix: string) {
    return {
      async *keys() {
        for (const key of [...files.keys(), ...dirs]) {
          if (key.startsWith(prefix) && key !== prefix) {
            const name = key.slice(prefix.length).replace(/\/$/, '');
            if (!name.includes('/')) yield name;
          }
        }
      },
      async getDirectoryHandle(name: string, { create = false } = {}) {
        const path = prefix + name;
        if (files.has(path)) throw new DOMException('Not a directory', 'TypeMismatchError');
        if (!dirs.has(path + '/')) {
          if (!create) missing();
          dirs.add(path + '/');
          operations.push('mkdir ' + path);
        }
        return directory(path + '/');
      },
      async getFileHandle(name: string, { create = false } = {}) {
        const path = prefix + name;
        if (dirs.has(path + '/')) throw new DOMException('Not a file', 'TypeMismatchError');
        if (!files.has(path)) {
          if (!create) missing();
          hooks.onOpen?.(path);
          if (!files.has(path)) files.set(path, new Blob());
          operations.push('create ' + path);
        }
        return {
          path,
          isSameEntry: async (other: { path: string }) => path === other.path,
          getFile: async () => files.get(path) ?? missing(),
          async createWritable() {
            let pending: FileData;
            return {
              async write(data: FileData) {
                hooks.onWrite?.(path);
                pending = data;
              },
              async close() {
                files.set(path, new Blob([pending]));
                operations.push('close ' + path);
              },
              async abort() {
                operations.push('abort ' + path);
              },
            };
          },
        };
      },
    };
  }
  return { root: directory(''), files, dirs, operations, hooks };
}

test('a late conflicting file or a folder in its place blocks all writes, including mkdir', async () => {
  for (const collision of ['empty', 'different', 'directory', 'parent file']) {
    const { root, files, dirs, operations } = disk();
    if (collision === 'directory') dirs.add('data.yaml/');
    else if (collision === 'parent file') files.set('images', new Blob(['unchanged']));
    else files.set('data.yaml', new Blob([collision === 'empty' ? '' : 'my config']));
    await assert.rejects(
      writeDatasetToDirectory(root, [entry('images/0.png'), entry('data.yaml')]),
      /data.yaml|images/,
    );
    assert.deepEqual(operations, [], collision);
  }
});

test('invalid Windows names and duplicate or ambiguous paths are rejected before creation', async () => {
  const { root, operations } = disk();
  for (const paths of [
    ['../a'], ['a/./b'], ['a//b'], ['/root'], ['a\\b'], ['C:/x'], ['NUL.txt'], ['a.'],
    ['a ', 'b'], ['train.txt', 'TRAIN.TXT'], ['images', 'images/0.jpg'], ['a/b', 'a'],
    ['labels/\ud800.png'], ['\u00e9.txt', 'e\u0301.txt'], ['images/a.jpg', 'IMAGES/b.jpg'],
  ]) {
    await assert.rejects(writeDatasetToDirectory(root, paths.map(path => entry(path))));
  }
  assert.deepEqual(operations, []);
});

test('a permission error is never treated as a missing path, even for the last entry', async () => {
  const { root, operations } = disk();
  const getFile = root.getFileHandle;
  root.getFileHandle = async (name, options) => {
    if (name === 'last.txt') throw new DOMException('Access denied', 'NotAllowedError');
    return getFile(name, options);
  };
  await assert.rejects(
    writeDatasetToDirectory(root, [entry('images/0.jpg'), entry('last.txt')]),
    /last\.txt.*Access denied/,
  );
  assert.deepEqual(operations, []);
});

test('full export rejects stale dataset entries while unrelated root files are untouched', async () => {
  const { root, files, dirs, operations } = disk();
  files.set('notes.txt', new Blob(['personal']));
  dirs.add('images/');
  files.set('images/obsolete.png', new Blob(['old']));
  const entries = [entry('images/0.png'), entry('labels/0.txt', '')];
  await assert.rejects(writeDatasetToDirectory(root, entries), /obsolete/);
  assert.deepEqual(operations, []);
  files.delete('images/obsolete.png');
  assert.deepEqual(await writeDatasetToDirectory(root, entries), { written: 2, skipped: 0 });
  assert.equal(await files.get('notes.txt')!.text(), 'personal');
  operations.length = 0;
  assert.deepEqual(await writeDatasetToDirectory(root, entries), { written: 0, skipped: 2 });
  assert.deepEqual(operations, []);
});

test('a partially failed write aborts the stream and can resume only its own blank placeholder', async () => {
  const { root, files, hooks, operations } = disk();
  const entries = [entry('images/0.jpg'), entry('images/1.jpg'), entry('sample_manifest.json')];
  hooks.onWrite = path => {
    if (path === 'images/1.jpg') throw new DOMException('disk full', 'QuotaExceededError');
  };
  await assert.rejects(writeDatasetToDirectory(root, entries), /images\/1\.jpg/);
  assert.equal(operations.at(-1), 'abort images/1.jpg');
  assert.equal(files.get('images/1.jpg')!.size, 0);
  assert.equal(files.has('sample_manifest.json'), false);
  hooks.onWrite = undefined;
  const progress: string[] = [];
  const counts = await writeDatasetToDirectory(root, entries, (done, total, phase) => {
    progress.push(phase + ' ' + done + '/' + total);
  });
  assert.deepEqual(counts, { written: 2, skipped: 1 });
  assert.ok(progress.includes('checking 3/3'));
  assert.equal(progress.at(-1), 'writing 3/3');
  assert.equal(operations.at(-1), 'close sample_manifest.json');
  assert.equal(await files.get('images/1.jpg')!.text(), 'images/1.jpg');
});

test('cancellation during preflight creates nothing, during a write aborts the current stream', async () => {
  for (const duringWrite of [true, false]) {
    const { root, operations, hooks } = disk();
    const controller = new AbortController();
    if (duringWrite) hooks.onWrite = () => controller.abort();
    const entries = [entry('first'), entry('last')];
    await assert.rejects(writeDatasetToDirectory(root, entries, (done, _, phase) => {
      if (!duringWrite && phase === 'checking' && done === 1) controller.abort();
    }, controller.signal), { name: 'AbortError' });
    assert.deepEqual(operations, duringWrite ? ['create first', 'abort first'] : []);
  }
});

test('files marked for skipping must still exist and match at write time', async () => {
  for (const change of ['modified', 'removed', 'parent removed']) {
    const { root, files, dirs, operations } = disk();
    const path = 'images/train/a.jpg';
    dirs.add('images/');
    dirs.add('images/train/');
    files.set(path, new Blob(['original']));
    const entries = [entry(path, 'original'), entry('sample_manifest.json')];
    await assert.rejects(writeDatasetToDirectory(root, entries, (done, _, phase) => {
      if (phase !== 'writing' || done) return;
      if (change === 'modified') files.set(path, new Blob(['replaced'])); // Same size
      else files.delete(path);
      if (change === 'parent removed') {
        dirs.delete('images/train/');
        dirs.delete('images/');
      }
    }), /images\/train\/a\.jpg.*跳过 0 个/);
    assert.deepEqual(operations, [], change);
    assert.equal(files.has('sample_manifest.json'), false);
    assert.equal(await files.get(path)?.text(), change === 'modified' ? 'replaced' : undefined);
  }
});

test('a file added after preflight is never overwritten', async () => {
  const { root, files, operations, hooks } = disk();
  hooks.onOpen = path => files.set(path, new Blob(['added during export']));
  await assert.rejects(writeDatasetToDirectory(root, [entry('train.txt')]), /train\.txt/);
  assert.equal(await files.get('train.txt')!.text(), 'added during export');
  assert.ok(!operations.some(op => op.startsWith('close ')));
});

test('multi-task repeated export tolerates only a generated summary timestamp change', async () => {
  const { root, files, operations } = disk();
  const summary = (time: string, count: number) => entry('dataset_summary.json', JSON.stringify({
    generator: 'OrbitalLens Studio v1.0.2', exported_at: time, total_samples: count,
  }, null, 2) + '\n');
  const before = summary('2026-01-01T00:00:00.000Z', 1);
  await writeDatasetToDirectory(root, [before]);
  operations.length = 0;
  const later = '2026-12-12T01:12:01.700Z';
  assert.deepEqual(await writeDatasetToDirectory(root, [summary(later, 1)]),
    { written: 0, skipped: 1 });
  await assert.rejects(writeDatasetToDirectory(root, [summary(later, 2)]));
  assert.deepEqual(operations, []);
  assert.equal(await files.get(before.path)!.text(), new TextDecoder().decode(before.bytes));
});
