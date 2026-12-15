/**
 * STORE (uncompressed) ZIP writer.
 *
 * Kept free of DOM / three.js imports so it can run inside a dedicated Web Worker.
 * File payloads may be `Uint8Array` (small text files) or `Blob` (encoded images);
 * Blob payloads are referenced directly as Blob parts so large datasets are never
 * copied into one contiguous buffer — only read transiently to compute CRC-32.
 */
import { validateDatasetPaths } from './datasetPath.ts';

export type FileData = Uint8Array<ArrayBuffer> | Blob;

export interface VirtualFileEntry {
  path: string;
  bytes: FileData;
}

const textEncoder = new TextEncoder();

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(text);
}

// Reserve all-ones values for ZIP64. This writer only emits classic STORE records.
export const ZIP_MAX_ENTRIES = 0xfffe;
export const ZIP_MAX_BYTES = 0xfffffffe;
const MAX_NAME_BYTES = 0xffff;
const LOCAL_HEADER = 30;
const CENTRAL_HEADER = 46;
const END_RECORD = 22;
const CRC_CHUNK_BYTES = 1024 * 1024;

interface PreparedEntry {
  nameBytes: Uint8Array<ArrayBuffer>;
  bytes: FileData;
  size: number;
}

function tooLarge(reason: string): RangeError {
  return new RangeError(reason + '。请改用直接写入文件夹，或分批导出。');
}

/** Validate every field before reading any image or computing a CRC. */
function inspectZip(entries: readonly VirtualFileEntry[], prepared?: PreparedEntry[]) {
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw tooLarge('ZIP 含 ' + entries.length + ' 个文件，超过 ' + ZIP_MAX_ENTRIES + ' 个文件的上限');
  }
  let totalBytes = END_RECORD;
  for (const { path, bytes } of entries) {
    if (path.length > MAX_NAME_BYTES) throw tooLarge('ZIP 路径长度超过 65535 字节');
    const nameBytes = utf8(path);
    if (nameBytes.length > MAX_NAME_BYTES) throw tooLarge('ZIP 路径的 UTF-8 编码超过 65535 字节');
    const size = bytes instanceof Uint8Array ? bytes.byteLength : bytes.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > ZIP_MAX_BYTES) {
      throw tooLarge('ZIP 文件大小无效或超过 32 位上限：' + path);
    }
    // STORE has no compression, extra fields or comments. Bounding the exact total
    // also bounds every local offset, the central directory offset and its length.
    totalBytes += LOCAL_HEADER + CENTRAL_HEADER + 2 * nameBytes.length + size;
    if (totalBytes > ZIP_MAX_BYTES) throw tooLarge('含文件头与目录的 ZIP 大小达到 4 GiB 上限');
    prepared?.push({ nameBytes, bytes, size });
  }
  validateDatasetPaths(entries);
  return { entryCount: entries.length, totalBytes };
}

/** Exact STORE size, including both copies of every UTF-8 name and the end record. */
export function preflightZip(entries: readonly VirtualFileEntry[]) {
  return inspectZip(entries);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc(c: number, bytes: Uint8Array): number {
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c;
}

export function crc32(bytes: Uint8Array): number {
  return (updateCrc(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

class ZipLayout {
  private centralRecords: Uint8Array<ArrayBuffer>[] = [];
  private centralSize = 0;
  private localOffset = 0;
  private count = 0;

  /** Returns the local file header that must immediately precede the payload. */
  addEntry({ nameBytes, size }: PreparedEntry, crc: number): Uint8Array<ArrayBuffer> {
    const localHeader = new Uint8Array(LOCAL_HEADER + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 names
    lv.setUint16(8, 0, true); // STORE
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x596f, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, LOCAL_HEADER);

    const centralRecord = new Uint8Array(CENTRAL_HEADER + nameBytes.length);
    const cv = new DataView(centralRecord.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x596f, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, this.localOffset, true);
    centralRecord.set(nameBytes, CENTRAL_HEADER);

    this.centralRecords.push(centralRecord);
    this.centralSize += centralRecord.length;
    this.localOffset += localHeader.length + size;
    this.count++;
    return localHeader;
  }

  /** Central directory + end-of-central-directory record. */
  finish(): Uint8Array<ArrayBuffer>[] {
    const eocd = new Uint8Array(END_RECORD);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, this.count, true);
    ev.setUint16(10, this.count, true);
    ev.setUint32(12, this.centralSize, true);
    ev.setUint32(16, this.localOffset, true);
    return [...this.centralRecords, eocd];
  }
}

/**
 * Synchronous ZIP chunk builder for in-memory `Uint8Array` payloads (unit tests, small archives).
 * Throws if any entry is a Blob — use {@link buildZipBlobAsync} for those.
 */
export function buildZipChunks(entries: VirtualFileEntry[]): Uint8Array<ArrayBuffer>[] {
  const prepared: PreparedEntry[] = [];
  inspectZip(entries, prepared);
  const layout = new ZipLayout();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (const entry of prepared) {
    if (!(entry.bytes instanceof Uint8Array)) {
      throw new Error('buildZipChunks 仅支持 Uint8Array 载荷，请改用 buildZipBlobAsync。');
    }
    chunks.push(layout.addEntry(entry, crc32(entry.bytes)), entry.bytes);
  }
  for (const record of layout.finish()) chunks.push(record);
  return chunks;
}

export function buildZipArchive(entries: VirtualFileEntry[]): Uint8Array<ArrayBuffer> {
  const chunks = buildZipChunks(entries);
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export interface ZipBuildHooks {
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
  /** Called between files and CRC chunks for cooperative main-thread scheduling. */
  yieldIfNeeded?: () => Promise<void>;
}

export function zipAbortError(): DOMException {
  return new DOMException('已取消 ZIP 打包。', 'AbortError');
}

async function entryCrc({ bytes, size }: PreparedEntry, hooks: ZipBuildHooks): Promise<number> {
  let c = 0xffffffff;
  for (let start = 0; start < size; start += CRC_CHUNK_BYTES) {
    if (hooks.signal?.aborted) throw zipAbortError();
    const end = Math.min(size, start + CRC_CHUNK_BYTES);
    const part = bytes instanceof Uint8Array
      ? bytes.subarray(start, end)
      : new Uint8Array(await bytes.slice(start, end).arrayBuffer());
    if (hooks.signal?.aborted) throw zipAbortError();
    if (part.byteLength !== end - start) throw new Error('ZIP 数据读取不完整，请重新导出。');
    c = updateCrc(c, part);
    if (hooks.yieldIfNeeded && end < size) await hooks.yieldIfNeeded();
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Builds a ZIP Blob from mixed Uint8Array / Blob payloads.
 * Blob payloads are read only to compute CRC-32 and then referenced (not copied) as Blob parts.
 */
export async function buildZipBlobAsync(
  entries: VirtualFileEntry[],
  hooks: ZipBuildHooks = {},
): Promise<Blob> {
  if (hooks.signal?.aborted) throw zipAbortError();
  const prepared: PreparedEntry[] = [];
  const { totalBytes, entryCount } = inspectZip(entries, prepared);
  const layout = new ZipLayout();
  const parts: BlobPart[] = [];
  for (let i = 0; i < entryCount; i++) {
    const entry = prepared[i];
    const crc = await entryCrc(entry, hooks);
    if (hooks.signal?.aborted) throw zipAbortError();
    parts.push(layout.addEntry(entry, crc), entry.bytes);
    hooks.onProgress?.(i + 1, entryCount);
    if (hooks.yieldIfNeeded) await hooks.yieldIfNeeded();
  }
  if (hooks.signal?.aborted) throw zipAbortError();
  for (const record of layout.finish()) parts.push(record);
  const zip = new Blob(parts, { type: 'application/zip' });
  if (zip.size !== totalBytes) throw new Error('ZIP 文件大小校验失败，请改用直接写入文件夹。');
  return zip;
}
