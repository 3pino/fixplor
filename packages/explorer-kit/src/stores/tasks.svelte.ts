/** 進行中・完了したファイル操作タスク（削除・コピー・移動・圧縮・解凍など）の進捗管理 */

export type TaskStatus = 'running' | 'done' | 'error';

export type ExplorerTask = {
  id: number;
  label: string;
  done: number;
  total: number;
  status: TaskStatus;
  detail?: string;
  error?: string;
  cancel?: () => void;
};

export type TaskHandle = {
  readonly id: number;
  progress(done: number, total?: number, detail?: string): void;
  done(detail?: string): void;
  fail(error: string): void;
};

const MAX_KEEP = 20;

export class ExplorerTasks {
  list = $state<ExplorerTask[]>([]);
  #seq = 0;

  get runningCount(): number {
    return this.list.filter((t) => t.status === 'running').length;
  }

  start(label: string, total = 0, cancel?: () => void): TaskHandle {
    const self = this;
    const id = ++this.#seq;
    const task: ExplorerTask = { id, label, done: 0, total, status: 'running', ...(cancel ? { cancel } : {}) };
    this.list = [task, ...this.list].slice(0, MAX_KEEP);
    const update = (patch: Partial<ExplorerTask>): void => {
      this.list = this.list.map((t) => (t.id === id ? { ...t, ...patch } : t));
    };
    return {
      id,
      progress(done: number, nextTotal?: number, detail?: string) {
        update({
          done,
          ...(nextTotal !== undefined ? { total: nextTotal } : {}),
          ...(detail !== undefined ? { detail } : {}),
        });
      },
      done(detail?: string) {
        const cur = self.list.find((x) => x.id === id);
        update({
          status: 'done',
          ...(cur && cur.total > 0 ? { done: cur.total } : {}),
          ...(detail !== undefined ? { detail } : {}),
          cancel: undefined,
        });
      },
      fail(error: string) {
        update({ status: 'error', error, cancel: undefined });
      },
    };
  }

  dismiss(id: number): void {
    const t = this.list.find((x) => x.id === id);
    if (t?.status === 'running') t.cancel?.();
    this.list = this.list.filter((x) => x.id !== id);
  }

  clearFinished(): void {
    this.list = this.list.filter((x) => x.status === 'running');
  }
}

export const explorerTasks = new ExplorerTasks();
