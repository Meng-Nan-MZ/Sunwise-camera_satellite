// Check exactly what will be written. Never "sanitize" two different paths into one.
const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
const invalid = /[<>:"\\|?*\x00-\x1f\uD800-\uDFFF]|[. ]$/u;

export interface DatasetFolder {
  name: string;
  children: Map<string, string | DatasetFolder>;
}

export function pathKey(name: string) {
  return name.normalize('NFC').toLowerCase();
}

/** Return the validated tree so directory preflight can also identify stale files. */
export function validateDatasetPaths(entries: readonly { path: string }[]): DatasetFolder {
  const root: DatasetFolder = { name: '', children: new Map() };
  for (const { path } of entries) {
    const segments = path.split('/');
    let parent = root;
    for (const [i, name] of segments.entries()) {
      if (!name || invalid.test(name) || reserved.test(name) || name.length > 255) {
        throw new Error('无效或不兼容的导出路径：' + path);
      }
      const key = pathKey(name);
      const prior = parent.children.get(key);
      const folder = i < segments.length - 1;
      if (prior !== undefined && (!folder || typeof prior === 'string' || prior.name !== name)) {
        throw new Error('导出路径重复或文件与目录冲突：' + path);
      }
      if (folder) {
        const child: DatasetFolder = prior ?? { name, children: new Map() };
        parent.children.set(key, child);
        parent = child;
      } else {
        parent.children.set(key, name);
      }
    }
  }
  return root;
}
