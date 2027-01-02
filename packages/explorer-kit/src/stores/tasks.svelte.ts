import { shownName } from '../names';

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
  /** Bytes carried, and how many in all once that is known */
  bytes?: { done: number; total: number | null };
};

export type TaskHandle = {
  readonly id: number;
  progress(done: number, total?: number, detail?: string): void;
  bytes(done: number, total: number | null): void;
  done(detail?: string): void;
  fail(error: string): void;
};

export class ExplorerTasks {
  list = $state<ExplorerTask[]>([]);
  #seq = 0;
  /**
   * アプリが、更新のために作業を中断して終了しようとしている。繰り返しは次の件へ進まず、途中のフォルダは最後の名前にしない。
   * 次の作業を始めると戻る（Android は、中断の後も動き続ける）
   */
  closing = false;

  get runningCount(): number {
    return this.list.filter((t) => t.status === 'running').length;
  }

  start(label: string, total = 0, cancel?: () => void): TaskHandle {
    this.closing = false;
    const self = this;
    const id = ++this.#seq;
    const task: ExplorerTask = { id, label, done: 0, total, status: 'running', ...(cancel ? { cancel } : {}) };
    // 件数で捨てない（捨てると、実行中の作業が一覧から消え、中止も、更新前の中断もできなくなる）
    this.list = [task, ...this.list];
    const update = (patch: Partial<ExplorerTask>): void => {
      this.list = this.list.map((t) => (t.id === id ? { ...t, ...patch } : t));
    };
    return {
      id,
      progress(done: number, nextTotal?: number, detail?: string) {
        update({
          done,
          ...(nextTotal !== undefined ? { total: nextTotal } : {}),
          // The detail of a step is the name of the item
          ...(detail !== undefined ? { detail: shownName(detail) } : {}),
        });
      },
      bytes(done: number, total: number | null) {
        update({ bytes: { done, total } });
      },
      done(detail?: string) {
        const cur = self.list.find((x) => x.id === id);
        update({
          status: 'done',
          ...(cur && cur.total > 0 ? { done: cur.total } : {}),
          ...(cur?.bytes?.total ? { bytes: { done: cur.bytes.total, total: cur.bytes.total } } : {}),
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

  /** 中止できる作業を中止する（一覧には残す） */
  interrupt(): void {
    this.closing = true;
    for (const t of this.list) if (t.status === 'running') t.cancel?.();
  }

  clearFinished(): void {
    this.list = this.list.filter((x) => x.status === 'running');
  }
}

export const explorerTasks = new ExplorerTasks();
