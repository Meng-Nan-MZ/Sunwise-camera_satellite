import type { CapturedSample, ExportStructureMode, NoisePreset } from '../types.ts';
import { synthesizeNoisyBlobFromClean } from './captureEngine.ts';
import { assembleLayout, type LayoutRequest, type LayoutReply } from './exportLayout.ts';
import { buildIncrementalNoiseFiles, planDatasetSplit } from './exporter.ts';
import { tierNoiseSeed, verifyIncrementalTarget, type ReadableDirectory } from './noiseManifest.ts';
import type { ReportProgress } from './studioTasks.ts';
import { ZIP_MAX_BYTES, ZIP_MAX_ENTRIES, type VirtualFileEntry } from './zip.ts';

type NoiseTier = Exclude<NoisePreset, 'none'>;
export type ExportTarget = 'folder' | 'incremental' | 'zip';
export const MIB = 1024 * 1024;

export function formatSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < MIB) return (bytes / 1024).toFixed(1) + ' KiB';
  if (bytes < 1024 * MIB) return (bytes / MIB).toFixed(1) + ' MiB';
  return (bytes / MIB / 1024).toFixed(2) + ' GiB';
}

/** Count known files and bytes before allocating any additional noisy images or labels. */
export function previewExport(
  samples: CapturedSample[],
  mode: ExportStructureMode,
  tiers: readonly NoiseTier[],
  hasValidation: boolean,
) {
  const concise = mode === 'concise';
  const tierCount = new Set(tiers).size;
  // Includes the concise manifest, or the four YAMLs, annotations, summary and scripts.
  let count = concise ? 5 : 13 + Number(hasValidation);
  let knownBytes = 0;
  for (const s of samples) {
    count += concise ? 3 + tierCount : 6;
    knownBytes += s.cleanBlob.size;
    if (s.maskBlob) {
      count++;
      knownBytes += s.maskBlob.size;
    }
    if (s.noisePreset !== 'none' && s.noisyBlob) {
      count++;
      knownBytes += s.noisyBlob.size;
      if (concise && tiers.includes(s.noisePreset)) knownBytes += s.noisyBlob.size;
    }
  }
  // The exact ZIP check runs again once filenames and generated payloads exist.
  const warning = count > ZIP_MAX_ENTRIES
    ? '共 ' + count + ' 个文件，超过 ZIP 上限 ' + ZIP_MAX_ENTRIES + ' 个。'
    : knownBytes + count * 76 + 22 > ZIP_MAX_BYTES
      ? '已知文件大小已超出经典 ZIP 容量。'
      : '';
  return { count, knownBytes, warning };
}

function layoutWithProgress(
  request: LayoutRequest,
  signal: AbortSignal,
  report: ReportProgress,
): Promise<VirtualFileEntry[]> {
  const progress = (done: number) => report('生成样本清单', done, request.samples.length);
  signal.throwIfAborted();
  report('整理标注与训练配置');
  signal.throwIfAborted();
  if (request.samples.length < 128 || typeof Worker === 'undefined') {
    return assembleLayout(request, signal, progress);
  }
  // Keep long annotation/JSON work off the UI thread. A worker belongs to just one export.
  let worker: Worker;
  try {
    worker = new Worker(new URL('../workers/export.worker.ts', import.meta.url), {
      type: 'module', name: 'orbitallens-layout',
    });
  } catch {
    return assembleLayout(request, signal, progress);
  }
  let abort: () => void;
  return new Promise<VirtualFileEntry[]>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    worker.onerror = () => reject(new Error('标注生成线程异常，请重试或分批导出。'));
    worker.onmessageerror = () => reject(new Error('无法接收标注数据，请分批导出。'));
    worker.onmessage = ({ data }: MessageEvent<LayoutReply>) => {
      if (data.error) reject(new Error(data.error));
      else if (data.files) resolve(data.files);
      else if (data.done !== undefined) progress(data.done);
    };
    worker.postMessage(request);
  }).finally(() => {
    signal.removeEventListener('abort', abort);
    worker.terminate();
  });
}

interface Preparation {
  target: ExportTarget;
  mode: ExportStructureMode;
  trainSplitRatio: number;
  samples: CapturedSample[];
  tiers: NoiseTier[];
  directory?: ReadableDirectory;
  maxAdditionalBytes: number;
  signal: AbortSignal;
  report: ReportProgress;
}

/** Prepare from a fixed chronological snapshot, without creating any files on disk. */
export async function prepareExport({
  target, mode, trainSplitRatio, samples, tiers, directory, maxAdditionalBytes, signal, report,
}: Preparation): Promise<VirtualFileEntry[]> {
  signal.throwIfAborted();
  if (!samples.length) throw new Error('当前没有可导出的样本。');
  const incremental = target === 'incremental';
  if (incremental && (mode !== 'concise' || !directory || !tiers.length)) {
    throw new Error('请选择原简洁数据集目录和噪声档位。');
  }
  const selected = mode === 'concise' ? [...new Set(tiers)] : [];
  let zipRemaining = Infinity;
  if (target === 'zip') {
    const hasVal = mode === 'multitask' && planDatasetSplit(samples, trainSplitRatio).valSamples.length > 0;
    const { warning, knownBytes } = previewExport(samples, mode, selected, hasVal);
    if (warning) throw new RangeError(warning + '请改用直接写入文件夹，或分批导出。');
    zipRemaining = ZIP_MAX_BYTES - knownBytes;
  }
  let targets: ReadonlyMap<string, string> | undefined;
  if (incremental && directory) {
    report('核对原数据集', 0, samples.length);
    targets = await verifyIncrementalTarget(directory, samples, signal,
      (done, total) => report('核对原数据集', done, total));
  }
  const extraNoisePacks: Partial<Record<NoiseTier, Blob[]>> = {};
  const files: VirtualFileEntry[] = [];
  let done = 0;
  let remaining = maxAdditionalBytes;
  const total = samples.length * selected.length;
  if (total) report('合成附加噪声图', 0, total);
  for (const tier of selected) {
    const pack: Blob[] = [];
    for (const sample of samples) {
      signal.throwIfAborted();
      if (sample.noisePreset === tier && sample.noisyBlob) {
        pack.push(sample.noisyBlob);
      } else {
        const blob = await synthesizeNoisyBlobFromClean(
          sample.cleanBlob, sample.resolution, sample.colorMode,
          tier, sample.imageFormat, tierNoiseSeed(sample.noiseSeed, tier),
        );
        signal.throwIfAborted();
        remaining -= blob.size;
        zipRemaining -= blob.size;
        if (zipRemaining < 0) throw new RangeError('噪声包超出 ZIP 容量，请改用文件夹导出。');
        if (remaining < 0) throw new RangeError('附加噪声图超出图像缓存预算。请减少档位或调高预算后重试。');
        pack.push(blob);
      }
      report('合成附加噪声图', ++done, total);
    }
    if (targets) {
      for (const entry of buildIncrementalNoiseFiles(samples, tier, pack, targets)) files.push(entry);
    } else extraNoisePacks[tier] = pack;
  }
  signal.throwIfAborted();
  if (incremental) return files;
  return layoutWithProgress({ samples, mode, trainSplitRatio, extraNoisePacks }, signal, report);
}
