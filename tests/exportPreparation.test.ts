import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleLayout } from '../src/core/exportLayout.ts';
import type { ReadableDirectory } from '../src/core/noiseManifest.ts';
import { prepareExport, previewExport } from '../src/core/prepareExport.ts';
import { StudioTasks, isCancelled, type TaskProgress } from '../src/core/studioTasks.ts';
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES } from '../src/core/zip.ts';
import type { CapturedSample } from '../src/types.ts';

function sample(id: string, noisy = false) {
  return {
    id,
    modelId: 'orbiter',
    modelName: 'Satellite',
    resolution: 512,
    colorMode: 'mono',
    imageFormat: 'png',
    cleanBlob: new Blob(['clean-' + id]),
    noiseSeed: 42,
    noisePreset: noisy ? 'low' : 'none',
    noisyBlob: noisy ? new Blob(['low-' + id]) : undefined,
    bbox: { xmin: 128, ymin: 128, xmax: 384, ymax: 384, cxNorm: 0.5, cyNorm: 0.5, wNorm: 0.5, hNorm: 0.5 },
    obb: { corners: [], cornersNorm: [0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75] },
    segmentationNorm: [],
    keypoints: [],
    pose: { sixAngles: {} },
  } as CapturedSample;
}

function request(samples: CapturedSample[]): Parameters<typeof prepareExport>[0] {
  return {
    samples, target: 'zip', mode: 'concise', trainSplitRatio: 0.8, tiers: [],
    maxAdditionalBytes: 0, signal: new AbortController().signal, report() {},
  };
}

test('a task locks immediately, through cancellation and cleanup, without affecting later retries', () => {
  const events: (TaskProgress | null)[] = [];
  const tasks = new StudioTasks((state) => events.push(state));
  const first = tasks.begin('picker', '选择目录')!;
  assert.ok(tasks.busy);
  assert.equal(tasks.begin('shutter', '拍摄'), null);
  first.report('核对原数据集', 2, 5);
  tasks.cancel();
  assert.ok(isCancelled(first.signal.reason));
  assert.equal(isCancelled(new Error('write failed')), false);
  assert.deepEqual(events.at(-1), {
    kind: 'picker', phase: '核对原数据集', done: 2, total: 5, cancelling: true,
  });
  tasks.cancel();
  first.report('迟到的进度', 5, 5);
  assert.equal(events.length, 3);
  assert.equal(tasks.begin('zip', '导出'), null);
  first.finish();
  assert.equal(events.at(-1), null);
  assert.equal(tasks.busy, false);

  const retry = tasks.begin('zip', '导出')!;
  assert.equal(retry.signal.aborted, false);
  first.report('迟到的进度');
  first.finish();
  assert.equal(events.at(-1)?.kind, 'zip');
  assert.ok(tasks.busy);
  retry.report('导出', 5, 5);
  assert.equal(events.at(-1)?.done, 5);
  retry.finish();
  assert.equal(tasks.busy, false);
});

for (const mode of ['concise', 'multitask'] as const) {
  test(mode + ' preview matches emitted entries and known image bytes with or without validation', async () => {
    const masked = sample('A', true);
    masked.maskBlob = new Blob(['mask']);
    for (const samples of [[sample('C')], [masked, sample('B', true)]]) {
      const hasValidation = samples.length === 2;
      const options = request(samples);
      options.mode = mode;
      if (hasValidation) options.tiers = ['low'];
      const preview = previewExport(samples, mode, options.tiers, hasValidation);
      const files = await prepareExport(options);
      const imageBytes = files.reduce((sum, f) => sum + (f.bytes instanceof Blob ? f.bytes.size : 0), 0);
      assert.deepEqual(preview, { count: files.length, knownBytes: imageBytes, warning: '' });
      const val = files.find((entry) => entry.path === 'val.txt')!;
      assert.ok(val.bytes instanceof Uint8Array);
      assert.equal(val.bytes.length > 0, hasValidation);
      assert.equal(files.filter(f => f.path.startsWith('masks/')).length, samples.filter(s => s.maskBlob).length);
      assert.equal(files.filter(f => f.path.startsWith('images_noisy/')).length, samples.filter(s => s.noisyBlob).length);
      const extra = files.filter(f => f.path.startsWith('images_noisy_low/'));
      assert.equal(extra.length, mode === 'concise' && hasValidation ? 2 : 0);
      extra.forEach((file, i) => assert.equal(file.bytes, samples[i].noisyBlob));
    }
  });
}

test('a repeated tier counts once in both preview and preparation', async () => {
  const options = request([sample('A', true)]);
  options.tiers = ['low', 'low'];
  const files = await prepareExport(options);
  assert.equal(files.filter(f => f.path.startsWith('images_noisy_low/')).length, 1);
  const preview = previewExport(options.samples, options.mode, options.tiers, false);
  assert.equal(preview.count, files.length);
});

test('ZIP rejects too many entries or known bytes before starting additional noise', async () => {
  // Metadata only. The clean payload itself fits, but the ZIP records would overflow.
  const huge = sample('huge');
  huge.cleanBlob = { size: ZIP_MAX_BYTES - 1 } as Blob;
  const many = new Array<CapturedSample>(Math.ceil(ZIP_MAX_ENTRIES / 4)).fill(sample('tiny'));
  assert.equal(previewExport(many, 'concise', [], false).warning, '');
  for (const samples of [[huge], many]) {
    const phases: string[] = [];
    await assert.rejects(prepareExport({
      ...request(samples), tiers: ['high'], report: phase => phases.push(phase),
    }), { name: 'RangeError', message: /ZIP.*文件夹/ });
    assert.deepEqual(phases, []);
  }
});

test('cancelling noise preparation skips the remaining images and layout, then allows retry', async () => {
  const options = request([sample('A', true), sample('B', true)]);
  options.tiers = ['low'];
  const controller = new AbortController();
  const progress: number[] = [];
  await assert.rejects(prepareExport({
    ...options,
    signal: controller.signal,
    report: (_phase, done) => {
      if (done !== undefined) progress.push(done);
      if (done === 1) controller.abort();
    },
  }), isCancelled);
  assert.deepEqual(progress, [0, 1]);
  const retry = await prepareExport(options);
  assert.equal(retry.at(-1)?.path, 'sample_manifest.json');
});

test('cancelling at the first or final manifest row never returns a partial dataset', async () => {
  const samples = [sample('A'), sample('B')];
  const layout = { samples, mode: 'concise' as const };
  for (const stop of [1, 2]) {
    const controller = new AbortController();
    const progress: number[] = [];
    await assert.rejects(assembleLayout(layout, controller.signal, (done, total) => {
      assert.equal(total, samples.length);
      progress.push(done);
      if (done === stop) controller.abort();
    }), isCancelled);
    assert.equal(progress.length, stop);
  }
  const files = await assembleLayout(layout);
  assert.equal(files.at(-1)?.path, 'sample_manifest.json');
});

test('incremental preparation verifies the original dataset before noise and retries with original paths', async () => {
  const a = sample('A', true);
  const b = sample('B', true);
  const files = await prepareExport({ ...request([a, b]), target: 'folder' });
  const data = new Map(files.map(f => [f.path, new Blob([f.bytes])]));
  function directory(prefix = ''): ReadableDirectory {
    return {
      async getDirectoryHandle(name) { return directory(prefix + name + '/'); },
      async getFileHandle(name) {
        const blob = data.get(prefix + name);
        if (!blob) throw new DOMException('Missing', 'NotFoundError');
        return { async getFile() { return blob; } };
      },
    };
  }
  const options = request([b, a]);
  options.target = 'incremental';
  options.directory = directory();
  options.tiers = ['low'];
  const controller = new AbortController();
  const phases = new Set<string>();
  await assert.rejects(prepareExport({
    ...options, signal: controller.signal,
    report: (phase, done, total) => {
      phases.add(phase);
      if (done === total) controller.abort();
    },
  }), isCancelled);
  assert.equal(phases.size, 1);
  const retry = await prepareExport(options);
  assert.deepEqual(retry.map(f => f.path), ['images_noisy_low/000001.png', 'images_noisy_low/000000.png']);
  assert.equal(retry[0].bytes, b.noisyBlob);
  assert.equal(retry[1].bytes, a.noisyBlob);
});

test('worker cancellation is respected at layout start and while processing a large dataset', async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'Worker', descriptor);
    else Reflect.deleteProperty(globalThis, 'Worker');
  });
  let posted = 0;
  let terminated = 0;
  class LayoutWorker {
    onmessage!: (event: { data: { files: [] } }) => void;
    postMessage() {
      posted++;
      queueMicrotask(() => this.onmessage({ data: { files: [] } }));
    }
    terminate() { terminated++; }
  }
  Object.defineProperty(globalThis, 'Worker', { configurable: true, value: LayoutWorker });
  const options = request(Array.from({ length: 128 }, (_, i) => sample(String(i))));
  const early = new AbortController();
  await assert.rejects(prepareExport({
    ...options, signal: early.signal, report: () => early.abort(),
  }), isCancelled);
  assert.equal(posted, 0);

  const running = new AbortController();
  const pending = prepareExport({ ...options, signal: running.signal });
  assert.equal(posted, 1);
  running.abort();
  await assert.rejects(pending, isCancelled);
  assert.equal(terminated, 1);
});
