export type TaskKind = 'shutter' | 'batch' | 'noise' | 'zip' | 'folder' | 'incremental' | 'picker';

export interface TaskProgress {
  kind: TaskKind;
  phase: string;
  done: number;
  total: number;
  cancelling: boolean;
}

export type ReportProgress = (phase: string, done?: number, total?: number) => void;

/**
 * A synchronous lock also covers double clicks before React's next render and the time
 * spent waiting for the directory picker. Cancellation does not release it until cleanup.
 */
export class StudioTasks {
  private active: AbortController | null = null;
  private progress?: TaskProgress;
  private readonly notify: (progress: TaskProgress | null) => void;

  constructor(notify: (progress: TaskProgress | null) => void) {
    this.notify = notify;
  }

  get busy() {
    return this.active !== null;
  }

  begin(kind: TaskKind, phase: string) {
    if (this.active) return null;
    const controller = new AbortController();
    this.active = controller;
    let lastReport = -Infinity;
    const report: ReportProgress = (label, done = 0, total = 0) => {
      if (this.active !== controller || controller.signal.aborted) return;
      const now = performance.now();
      if (this.progress?.phase === label && done < total && now - lastReport < 70) return;
      lastReport = now;
      this.progress = { kind, phase: label, done, total, cancelling: false };
      this.notify(this.progress);
    };
    report(phase);
    return {
      signal: controller.signal,
      report,
      finish: () => {
        if (this.active !== controller) return;
        this.active = null;
        this.progress = undefined;
        this.notify(null);
      },
    };
  }

  cancel() {
    if (!this.active || !this.progress || this.active.signal.aborted) return;
    this.progress = { ...this.progress, cancelling: true };
    this.notify(this.progress);
    this.active.abort();
  }
}

export function isCancelled(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

export function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
