import type { CapturedSample, NoisePreset } from '../types.ts';
import { utf8, type FileData, type VirtualFileEntry } from './zip.ts';

const MANIFEST = 'sample_manifest.json';
const SCHEMA = 'orbitallens-concise-1';

/** One stable seed per tier for initial capture, re-noising and incremental export. */
export function tierNoiseSeed(baseSeed: number, tier: NoisePreset): number {
  if (tier === 'none') return baseSeed;
  return baseSeed ^ (tier === 'low' ? 0x11 : tier === 'medium' ? 0x22 : 0x33);
}

function tierSeeds(seed: number) {
  return {
    low: tierNoiseSeed(seed, 'low'),
    medium: tierNoiseSeed(seed, 'medium'),
    high: tierNoiseSeed(seed, 'high'),
  };
}

export interface ReadableDirectory {
  getDirectoryHandle(name: string): Promise<ReadableDirectory>;
  getFileHandle(name: string): Promise<{ getFile(): Promise<Blob> }>;
}

interface ManifestRow {
  id: string;
  filename: string;
  model_id: string;
  resolution: number;
  color_mode: string;
  noise_base_seed: number;
  noise_preset: CapturedSample['noisePreset'];
  noise_seeds: ReturnType<typeof tierSeeds>;
  clean_sha256: string;
  pose_sha256: string;
  label_sha256: string;
}

// A captured Blob is immutable. Reuse its capture-time digest; always hash a fresh disk File.
const blobDigests = new WeakMap<Blob, string>();
export async function sha256Hex(data: FileData): Promise<string> {
  const cacheable = data instanceof Blob && !(typeof File !== 'undefined' && data instanceof File);
  const cached = cacheable && blobDigests.get(data);
  if (cached) return cached;
  const bytes = data instanceof Blob ? await data.arrayBuffer() : data;
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  if (cacheable) blobDigests.set(data, hex);
  return hex;
}

function checkIds(samples: CapturedSample[]) {
  if (
    !samples.length ||
    new Set(samples.map((s) => s.id)).size !== samples.length ||
    samples.some((s) => !s.id)
  ) {
    throw new Error('样本为空或样本标识重复，无法确认噪声图与原图的对应关系。');
  }
}

/** Append the manifest only after the files it describes. Hash one frame at a time. */
export async function withConciseManifest(
  samples: CapturedSample[],
  files: VirtualFileEntry[],
): Promise<VirtualFileEntry[]> {
  checkIds(samples);
  const data = new Map(files.map((file) => [file.path, file.bytes]));
  if (data.has(MANIFEST) || data.size !== files.length) throw new Error('简洁导出包含重复文件。');
  const digest = (path: string) => {
    const bytes = data.get(path);
    if (!bytes) throw new Error(`简洁导出缺少 ${path}。`);
    return sha256Hex(bytes);
  };
  const rows: ManifestRow[] = [];
  for (const [i, sample] of samples.entries()) {
    const stem = String(i).padStart(6, '0');
    const filename = `${stem}.${sample.imageFormat === 'jpeg' ? 'jpg' : 'png'}`;
    if (data.get(`images/${filename}`) !== sample.cleanBlob)
      throw new Error(`简洁导出原图与样本顺序不符：${filename}。`);
    rows.push({
      id: sample.id,
      filename,
      model_id: sample.modelId,
      resolution: sample.resolution,
      color_mode: sample.colorMode,
      noise_base_seed: sample.noiseSeed,
      noise_preset: sample.noisePreset,
      noise_seeds: tierSeeds(sample.noiseSeed),
      clean_sha256: await sha256Hex(sample.cleanBlob),
      pose_sha256: await digest(`poses/${stem}.json`),
      label_sha256: await digest(`labels/${stem}.txt`),
    });
  }
  const manifest = {
    schema: SCHEMA,
    layout: 'concise',
    yaml_sha256: await digest('data.yaml'),
    classes_sha256: await digest('classes.txt'),
    samples: rows,
  };
  return [...files, { path: MANIFEST, bytes: utf8(JSON.stringify(manifest, null, 2) + '\n') }];
}

async function readFile(folder: ReadableDirectory, name: string) {
  return (await folder.getFileHandle(name)).getFile();
}

/** Only a missing path means absent. Never treat permission or read failures as free slots. */
async function ifPresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') return undefined;
    throw error;
  }
}

const invalidManifest = () =>
  new Error('所选目录缺少有效的简洁版样本清单。请选择原简洁数据集，或先完整导出到新目录。');

/** Resolve current samples to their *original* basenames. Do not create anything during checks. */
export async function verifyIncrementalTarget(
  root: ReadableDirectory,
  samples: CapturedSample[],
): Promise<ReadonlyMap<string, string>> {
  checkIds(samples);
  const file = await ifPresent(() => readFile(root, MANIFEST));
  if (!file) throw invalidManifest();
  const text = await file.text();
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw invalidManifest();
  }
  if (
    manifest?.schema !== SCHEMA ||
    manifest.layout !== 'concise' ||
    !Array.isArray(manifest.samples)
  )
    throw invalidManifest();
  const byId = new Map<string, ManifestRow>();
  for (const [i, row] of manifest.samples.entries()) {
    if (
      !row ||
      typeof row.id !== 'string' ||
      !row.id ||
      byId.has(row.id) ||
      typeof row.filename !== 'string' ||
      !/^\d{6,}\.(png|jpg)$/.test(row.filename) ||
      row.filename.split('.')[0] !== String(i).padStart(6, '0')
    )
      throw invalidManifest();
    byId.set(row.id, row);
  }
  async function verifyFile(dir: ReadableDirectory, name: string, expected: string) {
    const stored = await ifPresent(() => readFile(dir, name));
    if (!stored || (await sha256Hex(stored)) !== expected)
      throw new Error(`原数据集中的 ${name} 已缺失或变更，无法安全增量写入。请核对目录。`);
  }
  await verifyFile(root, 'data.yaml', manifest.yaml_sha256);
  await verifyFile(root, 'classes.txt', manifest.classes_sha256);
  const [images, poses, labels] = await Promise.all(
    ['images', 'poses', 'labels'].map((name) => ifPresent(() => root.getDirectoryHandle(name))),
  );
  if (!images || !poses || !labels) throw invalidManifest();
  const targets = new Map<string, string>();
  for (const sample of samples) {
    const row = byId.get(sample.id);
    const seeds = tierSeeds(sample.noiseSeed);
    if (
      !row ||
      row.model_id !== sample.modelId ||
      row.resolution !== sample.resolution ||
      row.color_mode !== sample.colorMode ||
      row.noise_base_seed !== sample.noiseSeed ||
      row.noise_seeds?.low !== seeds.low ||
      row.noise_seeds.medium !== seeds.medium ||
      row.noise_seeds.high !== seeds.high ||
      !row.filename.endsWith(sample.imageFormat === 'jpeg' ? '.jpg' : '.png') ||
      row.clean_sha256 !== (await sha256Hex(sample.cleanBlob))
    ) {
      throw new Error('当前样本与所选目录不匹配。新增或替换样本后，请先完整导出到新目录。');
    }
    const stem = row.filename.split('.')[0];
    await verifyFile(images, row.filename, row.clean_sha256);
    await verifyFile(poses, `${stem}.json`, row.pose_sha256);
    await verifyFile(labels, `${stem}.txt`, row.label_sha256);
    targets.set(row.id, row.filename);
  }
  return targets;
}

/** Check every destination before the first write, so a late conflict leaves earlier files alone. */
export async function existingNoiseFiles(root: ReadableDirectory, files: VirtualFileEntry[]) {
  const dirs = new Map<string, ReadableDirectory | undefined>();
  const unchanged = new Set<string>();
  for (const { path, bytes } of files) {
    if (!/^images_noisy_(low|medium|high)\/\d{6,}\.(png|jpg)$/.test(path))
      throw new Error('增量噪声路径无效。');
    const [directory, name] = path.split('/');
    if (!dirs.has(directory))
      dirs.set(directory, await ifPresent(() => root.getDirectoryHandle(directory)));
    const folder = dirs.get(directory);
    if (!folder) continue;
    const existing = await ifPresent(() => readFile(folder, name));
    if (!existing) continue;
    if ((await sha256Hex(existing)) !== (await sha256Hex(bytes)))
      throw new Error(`检测到不同内容的文件 ${path}。为避免覆盖，已停止增量写入。`);
    unchanged.add(path);
  }
  return unchanged;
}
