import type { CapturedSample, ExportStructureMode } from '../types.ts';
import {
  buildConciseDatasetFiles,
  buildDatasetFiles,
  withConciseManifest,
  type ConciseExportOptions,
  type VirtualFileEntry,
} from './exporter.ts';

export interface LayoutRequest extends ConciseExportOptions {
  samples: CapturedSample[];
  mode: ExportStructureMode;
}

export interface LayoutReply {
  files?: VirtualFileEntry[];
  done?: number;
  error?: string;
}

export async function assembleLayout(
  request: LayoutRequest,
  signal?: AbortSignal,
  progress?: (done: number, total: number) => void,
): Promise<VirtualFileEntry[]> {
  signal?.throwIfAborted();
  const { samples, mode, trainSplitRatio, extraNoisePacks } = request;
  if (mode === 'multitask') return buildDatasetFiles(samples, trainSplitRatio);
  const files = buildConciseDatasetFiles(samples, { trainSplitRatio, extraNoisePacks });
  return withConciseManifest(samples, files, signal, progress);
}
