/**
 * Dependency-free STORE (uncompressed) ZIP writer.
 *
 * Kept free of DOM / three.js imports so it can run inside a dedicated Web Worker.
 * File payloads may be `Uint8Array` (small text files) or `Blob` (encoded images);
 * Blob payloads are referenced directly as Blob parts so large datasets are never
 * copied into one contiguous buffer — only read transiently to compute CRC-32.
 */

export type FileData = Uint8Array<ArrayBuffer> | Blob;

export interface VirtualFileEntry {
  path: string;
  bytes: FileData;
}

const textEncoder = new TextEncoder();

export function utf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = textEncoder.encode(text);
  const out = new Uint8Array(encoded.length);
  out.set(encoded);
  return out;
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

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipRecordInput {
  path: string;
  crc: number;
  size: number;
}

class ZipLayout {
  private centralRecords: Uint8Array<ArrayBuffer>[] = [];
  private centralSize = 0;
  private localOffset = 0;
  private count = 0;

  /** Returns the local file header that must immediately precede the payload. */
  addEntry({ path, crc, size }: ZipRecordInput): Uint8Array<ArrayBuffer> {
    const cleanPath = path.replace(/^\/+/, '').replace(/\\/g, '/');
    const nameBytes = utf8(cleanPath);

    const localHeader = new Uint8Array(30 + nameBytes.length);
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
    localHeader.set(nameBytes, 30);

    const centralRecord = new Uint8Array(46 + nameBytes.length);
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
    centralRecord.set(nameBytes, 46);

    this.centralRecords.push(centralRecord);
    this.centralSize += centralRecord.length;
    this.localOffset += localHeader.length + size;
    this.count++;
    return localHeader;
  }

  /** Central directory + end-of-central-directory record. */
  finish(): Uint8Array<ArrayBuffer>[] {
    const eocd = new Uint8Array(22);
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
  const layout = new ZipLayout();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (const entry of entries) {
    if (!(entry.bytes instanceof Uint8Array)) {
      throw new Error(`buildZipChunks 仅支持 Uint8Array 载荷，请改用 buildZipBlobAsync：${entry.path}`);
    }
    const data = entry.bytes;
    chunks.push(layout.addEntry({ path: entry.path, crc: crc32(data), size: data.length }), data);
  }
  chunks.push(...layout.finish());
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
  /** Called between entries once the time budget is exceeded (main-thread fallback yields here). */
  yieldIfNeeded?: () => Promise<void>;
}

/**
 * Builds a ZIP Blob from mixed Uint8Array / Blob payloads.
 * Blob payloads are read only to compute CRC-32 and then referenced (not copied) as Blob parts.
 */
export async function buildZipBlobAsync(
  entries: VirtualFileEntry[],
  hooks: ZipBuildHooks = {},
): Promise<Blob> {
  const layout = new ZipLayout();
  const parts: BlobPart[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    let crc: number;
    let size: number;
    if (entry.bytes instanceof Uint8Array) {
      crc = crc32(entry.bytes);
      size = entry.bytes.length;
    } else {
      const buf = new Uint8Array(await entry.bytes.arrayBuffer());
      crc = crc32(buf);
      size = buf.length;
    }
    parts.push(layout.addEntry({ path: entry.path, crc, size }), entry.bytes);
    hooks.onProgress?.(i + 1, entries.length);
    if (hooks.yieldIfNeeded) await hooks.yieldIfNeeded();
  }
  parts.push(...layout.finish());
  return new Blob(parts, { type: 'application/zip' });
}
