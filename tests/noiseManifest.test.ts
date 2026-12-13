import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { CapturedSample } from '../src/types.ts';
import {
  buildConciseDatasetFiles,
  buildIncrementalNoiseFiles,
  verifyIncrementalTarget,
  withConciseManifest,
  writeDatasetToDirectory,
  type FileData,
} from '../src/core/exporter.ts';

function sample(id: string, format: 'png' | 'jpeg' = 'png') {
  return {
    id,
    modelId: 'orbiter',
    modelName: 'Satellite',
    imageFormat: format,
    resolution: 512,
    colorMode: 'mono',
    cleanBlob: new Blob([id]),
    noiseSeed: 42,
    noisePreset: 'none',
    bbox: { cxNorm: 0.5, cyNorm: 0.5, wNorm: 0.2, hNorm: 0.2 },
    pose: { sixAngles: {} },
  } as CapturedSample;
}

// Minimal File System Access API double. Missing paths are never created during validation.
function memoryDirectory() {
  const files = new Map<string, Blob>();
  const writes: string[] = [];
  const missing = () => new DOMException('Missing', 'NotFoundError');
  function folder(prefix = '') {
    return {
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const sub = prefix + name + '/';
        if (!options?.create && ![...files.keys()].some((path) => path.startsWith(sub)))
          throw missing();
        return folder(sub);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const path = prefix + name;
        if (!options?.create && !files.has(path)) throw missing();
        return {
          async getFile() {
            if (!files.has(path)) throw missing();
            return files.get(path)!;
          },
          async createWritable() {
            let data: FileData;
            return {
              async write(value: FileData) {
                data = value;
              },
              async close() {
                files.set(path, new Blob([data]));
                writes.push(path);
              },
            };
          },
        };
      },
    };
  }
  return { root: folder(), files, writes };
}

async function fixture() {
  const samples = [sample('A'), sample('B', 'jpeg'), sample('C')];
  const dir = memoryDirectory();
  const entries = await withConciseManifest(samples, buildConciseDatasetFiles(samples));
  await writeDatasetToDirectory(dir.root, entries);
  assert.equal(dir.writes.at(-1), 'sample_manifest.json');
  dir.writes.length = 0;
  return { ...dir, samples, entries };
}

test('a requested extra tier covers every frame, including the active noise preset', () => {
  const a = sample('A'),
    b = sample('B', 'jpeg');
  a.noisePreset = 'low';
  a.noisyBlob = new Blob(['A-low']);
  const low = [a.noisyBlob, new Blob(['B-low'])];
  const build = (pack: Blob[]) =>
    buildConciseDatasetFiles([a, b], { extraNoisePacks: { low: pack } });
  const files = new Map(build(low).map((f) => [f.path, f.bytes]));
  assert.equal(files.get('images_noisy/000000.png'), low[0]);
  assert.equal(files.get('images_noisy_low/000000.png'), low[0]);
  assert.equal(files.get('images_noisy_low/000001.jpg'), low[1]);
  assert.throws(() => build(low.slice(0, 1)), /数量/);
  assert.throws(() => build(new Array(2)), /缺失/);
});

test('reordering and removing samples still targets the original file and format', async () => {
  const { root, files, writes, samples } = await fixture();
  const manifest = JSON.parse(await files.get('sample_manifest.json')!.text());
  assert.equal(manifest.samples[1].id, 'B');
  assert.equal(manifest.samples[1].noise_base_seed, 42);
  assert.equal(manifest.samples[1].noise_preset, 'none');
  assert.deepEqual(manifest.samples[1].noise_seeds, { low: 59, medium: 8, high: 25 });
  assert.equal(manifest.samples[1].clean_sha256, createHash('sha256').update('B').digest('hex'));
  const subset = [{ ...samples[2], noisePreset: 'high' as const }, samples[1]];
  const targets = await verifyIncrementalTarget(root, subset);
  const pack = [new Blob(['C-high']), new Blob(['B-high'])];
  const add = buildIncrementalNoiseFiles(subset, 'high', pack, targets);
  assert.deepEqual(
    add.map((entry) => entry.path),
    ['images_noisy_high/000002.png', 'images_noisy_high/000001.jpg'],
  );
  await writeDatasetToDirectory(root, add);
  assert.deepEqual(
    writes,
    add.map((entry) => entry.path),
  );
  assert.equal(await files.get('images_noisy_high/000001.jpg')!.text(), 'B-high');
  assert.equal(await files.get('images/000000.png')!.text(), 'A');
  assert.equal(files.has('images_noisy_high/000000.png'), false);
  writes.length = 0;
  await writeDatasetToDirectory(root, add);
  assert.deepEqual(writes, [], 'an identical second export should not rewrite files');
  assert.throws(() => buildIncrementalNoiseFiles(subset, 'high', pack, new Map()), /匹配/);
  assert.throws(() => buildIncrementalNoiseFiles(subset, 'high', pack.slice(1), targets), /数量/);
});

test('missing, corrupt, non-concise, duplicate and unsafe manifests fail without writes', async () => {
  const { root, files, writes, samples } = await fixture();
  const name = 'sample_manifest.json';
  const original = JSON.parse(await files.get(name)!.text());
  files.delete(name);
  await assert.rejects(verifyIncrementalTarget(root, samples), /清单/);
  const [first, second, third] = original.samples;
  for (const contents of [
    '{broken',
    JSON.stringify({ ...original, layout: 'multitask' }),
    JSON.stringify({ ...original, samples: [first, { ...second, id: first.id }, third] }),
    JSON.stringify({
      ...original,
      samples: [{ ...first, filename: '../000000.png' }, second, third],
    }),
  ]) {
    files.set(name, new Blob([contents]));
    await assert.rejects(verifyIncrementalTarget(root, samples), /清单/);
  }
  assert.deepEqual(writes, []);
});

test('changed workspace or replaced on-disk data invalidates incremental export', async () => {
  const { root, files, samples, writes, entries } = await fixture();
  await assert.rejects(verifyIncrementalTarget(root, [...samples, sample('D')]), /不匹配/);
  await assert.rejects(
    verifyIncrementalTarget(root, [{ ...samples[0], cleanBlob: new Blob(['X']) }]),
    /不匹配/,
  );
  await assert.rejects(
    verifyIncrementalTarget(root, [{ ...samples[0], modelId: 'other' }]),
    /不匹配/,
  );
  await assert.rejects(
    verifyIncrementalTarget(root, [{ ...samples[0], noiseSeed: 123 }]),
    /不匹配/,
  );
  await assert.rejects(verifyIncrementalTarget(root, [samples[1], samples[1]]), /重复/);
  await assert.rejects(withConciseManifest([samples[0], samples[0]], entries), /重复/);
  for (const path of [
    'images/000001.jpg',
    'labels/000001.txt',
    'poses/000001.json',
    'data.yaml',
    'classes.txt',
  ]) {
    const saved = files.get(path)!;
    files.set(path, new Blob(['changed']));
    await assert.rejects(verifyIncrementalTarget(root, samples), /变更/);
    files.delete(path);
    await assert.rejects(verifyIncrementalTarget(root, samples), /缺失/);
    files.set(path, saved);
  }
  assert.deepEqual(writes, []);
});

test('a conflict on the last noise file prevents all earlier writes', async () => {
  const { root, files, writes, samples } = await fixture();
  const targets = await verifyIncrementalTarget(root, samples);
  const entries = buildIncrementalNoiseFiles(
    samples,
    'low',
    samples.map((s) => new Blob([s.id])),
    targets,
  );
  files.set(entries[2].path, new Blob(['unrelated']));
  await assert.rejects(writeDatasetToDirectory(root, entries), /避免覆盖/);
  assert.equal(await files.get(entries[2].path)!.text(), 'unrelated');
  assert.deepEqual(writes, []);
});
