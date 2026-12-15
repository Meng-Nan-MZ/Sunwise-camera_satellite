import type { SatelliteModel } from '../types.ts';
import { sha256Hex } from './noiseManifest.ts';

export class CustomModelRegistry {
  private readonly reservedIds: Set<string>;
  private readonly imports = new Map<string, { model: SatelliteModel; blob: Blob }>();
  private disposed = false;

  constructor(catalog: readonly Pick<SatelliteModel, 'id'>[]) {
    this.reservedIds = new Set(catalog.map(m => m.id));
  }

  async importFile(file: File) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const id = 'custom_' + await sha256Hex(bytes);
    if (this.disposed) throw new DOMException('模型库已关闭', 'AbortError');
    if (this.reservedIds.has(id)) {
      throw new Error(`模型 ID 冲突：${file.name} 的 ID 已被内置模型占用。`);
    }

    // Check after hashing and register new IDs synchronously so concurrent imports share one URL.
    const existing = this.imports.get(id);
    if (existing) {
      if (existing.blob.size === bytes.length) {
        const original = new Uint8Array(await existing.blob.arrayBuffer());
        if (bytes.every((byte, i) => byte === original[i])) {
          return { model: existing.model, duplicate: true };
        }
      }
      throw new Error(`模型 ID 冲突：${file.name} 与「${existing.model.name}」的 SHA-256 相同但文件内容不同。`);
    }

    // Preview and subsequent comparisons must use the exact bytes that were hashed.
    const blob = new Blob([bytes], { type: file.type });
    const model: SatelliteModel = {
      id,
      name: file.name.replace(/\.(glb|gltf)$/i, '') || file.name,
      configuration: 'custom',
      radius_m: 6,
      preview_url: URL.createObjectURL(blob),
      isCustom: true,
    };
    this.imports.set(id, { model, blob });
    return { model, duplicate: false };
  }

  dispose() {
    this.disposed = true;
    for (const { model } of this.imports.values()) URL.revokeObjectURL(model.preview_url);
    this.imports.clear();
  }
}
