import { pathKey, validateDatasetPaths, type DatasetFolder } from './datasetPath.ts';
import { sha256Hex } from './noiseManifest.ts';
import type { FileData, VirtualFileEntry } from './zip.ts';

interface TargetFile {
  getFile(): Promise<Blob>;
  isSameEntry?(other: unknown): Promise<boolean>;
  createWritable(options?: { mode?: 'exclusive'; keepExistingData?: boolean }): Promise<{
    write(data: FileData): Promise<void>;
    close(): Promise<void>;
    abort?(): Promise<void>;
  }>;
}

export interface DirectoryPickerHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryPickerHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<TargetFile>;
  keys?(): AsyncIterable<string>;
  entries?(): AsyncIterable<[string, unknown]>;
}

type Phase = 'checking' | 'writing';

// getFileHandle(create: true) can leave an empty file even when abort() discards the stream.
// Only our own failed creations, for this handle and session, are eligible for retry.
const incomplete = new WeakMap<DirectoryPickerHandle, Map<string, TargetFile>>();

async function ifPresent<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof Error && err.name === 'NotFoundError') return undefined;
    throw err;
  }
}

function conflict(path: string): never {
  throw new Error('检测到已有文件或旧样本 ' + path + '。为避免覆盖，请核对内容或选择新目录');
}

const datasetName = /^(?:images(?:_noisy(?:_low|_medium|_high)?)?|labels(?:_obb|_seg|_pose|_det)?|poses|masks|annotations|scripts|data(?:_obb|_seg|_pose)?\.yaml|classes\.txt|train\.txt|val\.txt|sample_manifest\.json|dataset_summary\.json|README_TRAIN\.md)$/i;

async function checkContents(
  dir: DirectoryPickerHandle,
  prefix: string,
  expected: DatasetFolder,
  signal?: AbortSignal,
) {
  // Native handles support enumeration. Outside our dataset namespaces leave unrelated files alone.
  for await (const entry of dir.keys?.() ?? dir.entries?.() ?? []) {
    signal?.throwIfAborted();
    const name = typeof entry === 'string' ? entry : entry[0];
    const child = expected.children.get(pathKey(name));
    if (!prefix && !child && !datasetName.test(name)) continue;
    if (/^(?:\.DS_Store|desktop\.ini|Thumbs\.db)$/i.test(name)) continue;
    if ((typeof child === 'string' ? child : child?.name) !== name) conflict(prefix + name);
  }
}

async function matches(current: Blob, file: VirtualFileEntry) {
  const size = file.bytes instanceof Blob ? file.bytes.size : file.bytes.byteLength;
  if (current.size !== size) return false;
  if ((await sha256Hex(current)) === (await sha256Hex(file.bytes))) return true;
  if (file.path !== 'dataset_summary.json' || !(file.bytes instanceof Uint8Array)) return false;
  // Preserve the original export time on a retry. Require every other byte to match.
  const text = new TextDecoder().decode(file.bytes);
  const timestamp = /^  "exported_at": "\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z",$/m;
  return (
    text.includes('"generator": "OrbitalLens Studio v') &&
    timestamp.test(text) &&
    text.replace(timestamp, '') === (await current.text()).replace(timestamp, '')
  );
}

async function commitFile(handle: TargetFile, file: VirtualFileEntry, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const stream = await handle.createWritable({ mode: 'exclusive' });
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= Promise.resolve().then(() => stream.abort?.()).catch(() => undefined);
  };
  signal?.addEventListener('abort', stop, { once: true });
  try {
    signal?.throwIfAborted();
    // Recheck after acquiring the lock, before touching a newly-created destination.
    const existing = await ifPresent(() => handle.getFile());
    if (existing?.size) conflict(file.path);
    signal?.throwIfAborted();
    await stream.write(file.bytes);
    signal?.throwIfAborted();
    await stream.close();
  } catch (error) {
    stop();
    await stopping;
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Preflight the whole tree before creating anything. Never replace existing user data. */
export async function writeDatasetToDirectory(
  root: DirectoryPickerHandle,
  files: VirtualFileEntry[],
  onProgress?: (done: number, total: number, phase: Phase) => void,
  signal?: AbortSignal,
): Promise<{ written: number; skipped: number }> {
  const incremental = files.every(({ path }) => path.startsWith('images_noisy_'));
  const pending = incomplete.get(root) ?? new Map<string, TargetFile>();
  incomplete.set(root, pending);
  const cache = new Map<DatasetFolder, DirectoryPickerHandle | undefined>();
  const existingFolders = new Set<DatasetFolder>();
  const unchanged = new Set<string>();
  let written = 0;
  let skipped = 0;
  let phase: Phase = 'checking';
  let path = '';
  let lastYield = performance.now();

  async function folderFor(dir: string, tree: DatasetFolder) {
    let current: DirectoryPickerHandle | undefined = root;
    let node = tree;
    let prefix = '';
    if (!dir) return root;
    for (const name of dir.split('/')) {
      signal?.throwIfAborted();
      prefix += name + '/';
      const child = node.children.get(pathKey(name));
      if (!child || typeof child === 'string') conflict(prefix);
      node = child;
      if (!cache.has(node)) {
        const parent: DirectoryPickerHandle = current;
        // Re-open pre-existing directories without recreating them if another program moved them.
        const found = phase === 'writing' && !existingFolders.has(node)
          ? await parent.getDirectoryHandle(name, { create: true })
          : await ifPresent(() => parent.getDirectoryHandle(name));
        if (phase === 'checking' && found) {
          existingFolders.add(node);
          if (!incremental) await checkContents(found, prefix, node, signal);
        } else if (phase === 'writing' && !found) {
          throw new Error('预检后目录已被移动或删除，请核对目录后重试');
        }
        cache.set(node, found);
      }
      current = cache.get(node);
      if (!current) break;
    }
    return current;
  }

  async function isPlaceholder(handle: TargetFile, existing: Blob) {
    const own = pending.get(path);
    return existing.size === 0 && own && (own === handle || (await handle.isSameEntry?.(own)));
  }

  try {
    signal?.throwIfAborted();
    if (!files.length) throw new Error('导出列表为空。');
    const expected = validateDatasetPaths(files);
    if (
      incremental &&
      files.some((file) => !/^images_noisy_(low|medium|high)\/\d{6,}\.(png|jpg)$/.test(file.path))
    )
      throw new Error('增量噪声路径无效。');
    onProgress?.(0, files.length, phase);
    if (!incremental) await checkContents(root, '', expected, signal);

    for (const stage of ['checking', 'writing'] as const) {
      signal?.throwIfAborted();
      phase = stage;
      cache.clear();
      if (stage === 'writing') onProgress?.(0, files.length, stage);
      for (const [i, file] of files.entries()) {
        path = file.path;
        signal?.throwIfAborted();
        const split = path.lastIndexOf('/');
        const name = path.slice(split + 1);
        const folder = await folderFor(split < 0 ? '' : path.slice(0, split), expected);
        signal?.throwIfAborted();
        if (stage === 'checking') {
          const target = folder && (await ifPresent(() => folder.getFileHandle(name)));
          if (target) {
            const existing = await target.getFile();
            if (await matches(existing, file)) {
              unchanged.add(path);
              pending.delete(path);
            } else if (!(await isPlaceholder(target, existing))) {
              conflict(path);
            }
          }
        } else if (unchanged.has(path)) {
          // Preflight can take minutes on a large dataset. Check a fresh file before skipping.
          const current = folder && await ifPresent(async () => (await folder.getFileHandle(name)).getFile());
          if (!current || !(await matches(current, file))) {
            throw new Error('预检后文件已被修改或删除，请核对目录后重试');
          }
          signal?.throwIfAborted();
          skipped++;
        } else {
          // Recheck just before opening: another program may have created a file after preflight.
          if (!folder) conflict(path);
          const target = await ifPresent(() => folder.getFileHandle(name));
          if (target && !(await isPlaceholder(target, await target.getFile()))) conflict(path);
          signal?.throwIfAborted();
          const handle = target ?? (await folder.getFileHandle(name, { create: true }));
          pending.set(path, handle);
          await commitFile(handle, file, signal);
          pending.delete(path);
          written++;
        }
        onProgress?.(i + 1, files.length, stage);
        if (performance.now() - lastYield > 50) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          lastYield = performance.now();
        }
      }
    }
    return { written, skipped };
  } catch (error) {
    const progress = '已写入 ' + written + ' 个，跳过 ' + skipped + ' 个。';
    if (signal?.aborted) throw new DOMException('目录导出已取消。' + progress, 'AbortError');
    const message = error instanceof Error ? error.message : String(error);
    const operation = phase === 'checking' ? '目录预检' : '写入';
    const location = path && !message.includes(path) ? '（' + path + '）' : '';
    const detail = message.replace(/[。.]+$/, '');
    throw new Error(operation + '失败' + location + '。' + detail + '。' + progress, { cause: error });
  }
}
