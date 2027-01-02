// 開いて編集したネットワークの場所のファイルの状態（送っている・送れていない・利用者へ伝えること）。中身は Rust の edits が持つ。

import { listen } from '@tauri-apps/api/event';
import { runner, tauriCall, type Call } from './fs/call';

export type Unsent = {
  id: string;
  place: string;
  placeName: string;
  base: string;
  path: string;
  name: string;
  /** コピーの中の名前（1 つのファイルを指す） */
  file: string;
  sending: boolean;
  /** 他のアプリが書き込んでいる */
  editing: boolean;
  /** 一時や控えかもしれない名前。「送る」を押すまで送らない */
  manual: boolean;
  /** 記録が壊れていて、送信先が分からない */
  broken: boolean;
  code: string | null;
  message: string | null;
  done: number;
  total: number;
};

export type EditNotice = { kind: 'diverted' | 'kept'; name: string; saved: string } | { kind: 'failed'; name: string; code: string; message: string };

export type OldCopy = { id: string; name: string; size: number; modified: number };

type Status = { items: Unsent[]; notices: EditNotice[]; found_old: boolean; quit: boolean };

export type EditsHandlers = {
  notice(notice: EditNotice): void;
  /** サーバーのフォルダへ送れた */
  sent(place: string, dir: string): void;
  /** 前の版で開いたコピーが、新しく残った */
  foundOld(): void;
  /** トレイから終えようとしたが、送れていないファイルがある */
  quit(): void;
};

/** つながらないことが原因の失敗。その他（容量や権限）は、つながっても直らないので、次の保存か起動、「送る」で送り直す */
const CONNECTION: ReadonlySet<string> = new Set(['offline', 'auth', 'tls', 'cert_changed', 'cert_expired', 'keychain', 'server', 'locked', 'place_changed', 'place_removed']);

export function createEdits(call: Call = tauriCall) {
  const run = runner(call);
  let items = $state.raw<Unsent[]>([]);
  let old = $state.raw<OldCopy[]>([]);
  let handlers: EditsHandlers | null = null;
  let reading = false;
  let again = false;

  /** 更新のイベントが続いても、読むのは 1 つずつ */
  async function refresh(): Promise<void> {
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    try {
      do {
        again = false;
        const status = await run<Status>('edits_status');
        items = status.items;
        for (const notice of status.notices) handlers?.notice(notice);
        if (status.found_old) handlers?.foundOld();
        if (status.quit) handlers?.quit();
      } while (again);
    } finally {
      reading = false;
    }
  }

  const readOld = async (): Promise<void> => {
    old = await run<OldCopy[]>('edits_old');
  };

  const front = (): void => void run<void>('edits_front', { visible: document.visibilityState !== 'hidden' }).catch(() => {});

  return {
    get items() {
      return items;
    },
    get old() {
      return old;
    },
    /** 次の起動で送るファイルがあるか */
    get waiting() {
      return items.some((i) => !i.manual && !i.broken);
    },
    /** Tauri の中でだけ呼ぶ。戻り値で止める */
    start(on: EditsHandlers): () => void {
      handlers = on;
      let stopped = false;
      const listening: (() => void)[] = [];
      const keep = (stop: () => void): void => {
        if (stopped) stop();
        else listening.push(stop);
      };
      void listen('edits-changed', () => void refresh().catch(() => {}))
        .then((stop) => {
          keep(stop);
          return refresh();
        })
        .catch(() => {});
      void listen<{ place: string; dir: string }>('edits-sent', (e) => handlers?.sent(e.payload.place, e.payload.dir))
        .then(keep)
        .catch(() => {});
      front();
      // 他のアプリから戻ったとき（デスクトップは、画面の出し入れではなくフォーカス）
      document.addEventListener('visibilitychange', front);
      window.addEventListener('focus', front);
      return () => {
        stopped = true;
        handlers = null;
        for (const stop of listening) stop();
        document.removeEventListener('visibilitychange', front);
        window.removeEventListener('focus', front);
      };
    },
    refresh,
    readOld,
    /** 一覧の名前の後に出す状態 */
    mark(place: string, path: string): string | null {
      const item = items.find((i) => i.place === place && i.path === path);
      if (!item) return null;
      if (item.editing && !item.sending) return '編集中';
      if (!item.sending) return '未送信';
      return item.total > 0 && item.done < item.total ? `送信中 ${Math.floor((item.done * 100) / item.total)}%` : '送信中';
    },
    unsentIn: (place: string): boolean => items.some((i) => i.place === place),
    /** 場所につながったので、つながらずに送れなかったものを送り直す */
    connected(place: string): void {
      const retry = (i: Unsent): boolean => i.place === place && !(i.sending || i.editing || i.manual || i.broken) && (i.code === null || CONNECTION.has(i.code));
      if (items.some(retry)) void run<void>('edits_retry', { place }).catch(() => {});
    },
    send: (item: Pick<Unsent, 'id' | 'file'>) => run<void>('edits_send', { id: item.id, file: item.file }),
    save: (item: Pick<Unsent, 'id' | 'file'>) => run<string>('edits_save', { id: item.id, file: item.file }),
    async discard(item: Pick<Unsent, 'id' | 'file'>): Promise<void> {
      await run<void>('edits_discard', { id: item.id, file: item.file });
      await refresh();
    },
    saveOld: (copy: OldCopy) => run<string>('edits_old_save', { id: copy.id, name: copy.name }),
    async discardOld(copy: OldCopy): Promise<void> {
      await run<void>('edits_old_discard', { id: copy.id, name: copy.name });
      await readOld();
    },
  };
}

export type Edits = ReturnType<typeof createEdits>;

export const edits = createEdits();
