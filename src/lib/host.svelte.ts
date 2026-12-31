import { addPluginListener, invoke } from '@tauri-apps/api/core';
import { basicPreviewKind, basicViewerKind, explorerTasks, isImageName, isVideoName, shownName, type ConfirmOptions, type Entry, type ExplorerHost, type ToastAction, type ToastKind, type ViewerItem } from '@3pino/explorer-kit';
import { copyText } from '@3pino/app-kit-web/core/clipboard';
import { osName } from '@3pino/app-kit-web/core/platform';
import { Shell } from '@3pino/app-kit-web/shell';
import FixplorPdfThumb from '../components/FixplorPdfThumb.svelte';
import { fixplorPdfInfo } from './pdfViewer';
import type { LightboxItem } from '@3pino/viewer-kit-web/viewers/types';
import { errorText } from './labels';
import { openHref, pathOfOpenHref } from './fs/local';
import { tauriCall, toFsError } from './fs/call';
import type { Sources } from './fs/sources';
import type { RemoteDrag, RemoteDragOpts } from './fs/webdav';
import { FsError } from './fs/types';
import { canWriteFiles, fileClipboard, peekClipboard } from './osClipboard';
import { createAndroidOsDrop, recordShadowMetrics } from './androidDrop';
import { readDragShadowStyle } from './dragShadowStyle';
import { playableVideo } from './media';
import { uiTrace } from './uiTrace';

// 共有の部品（エクスプローラー）へ貸す、本体の機能: 通知・確認・「戻る」・ファイルを開く・クリップボード・このデバイスの種類。
// 通知・確認・戻るの状態は、土台の Shell（@3pino/app-kit-web/shell）が持つ。

/**
 * 土台の Shell の「戻る」の層を、ふつうの配列でも持つ。層を外す関数は effect の後片付けから呼ばれ、後片付けの中で状態を読むと、Svelte は変わる前の値を返す。
 * その値から外すと、同じ更新で足した層が消える（Android の引き出しを閉じながらフォルダを移ると、「戻る」でアプリの外へ出る）
 */
class LayerShell extends Shell<unknown, LightboxItem> {
  #layers: { run: () => void }[] = [];

  override addPluginBack(run: () => void): () => void {
    const entry = { run };
    this.#set([...this.#layers, entry]);
    return () => this.#set(this.#layers.filter((e) => e !== entry));
  }

  override back(nav: () => boolean): boolean {
    // 土台が外すのと同じ層を、先に外しておく（層の処理が、すぐに別の層を足すことがある）
    if (!this.lightbox) this.#layers = this.#layers.slice(0, -1);
    return super.back(nav);
  }

  #set(layers: { run: () => void }[]): void {
    this.#layers = layers;
    this.pluginBack = layers;
  }
}

/**
 * 本体の画面の状態。通知・確認・「戻る」の層は土台の Shell（@3pino/app-kit-web/shell）が持ち、ここはその上の薄い包み。
 * 通知と確認の表示は、土台の Toasts.svelte・ConfirmDialog.svelte が `shell` を読んで出す。
 */
export class HostState {
  readonly shell: Shell<unknown, LightboxItem> = new LayerShell();

  toast(text: string, kind: ToastKind = 'info', action?: ToastAction): number {
    return this.shell.toast(text, kind, action);
  }

  dismiss(id: number): void {
    this.shell.dismiss(id);
  }

  /** 確認を出す。前の確認が出たままなら、それは取り消しとして閉じる（土台は黙って置き換えるので、ここで閉じる） */
  confirm(opts: ConfirmOptions): Promise<boolean> {
    this.shell.confirmReq?.resolve(false);
    const p = this.shell.confirm(opts);
    // 確認は「戻る」で取り消せる層（開いているあいだだけ積む）
    const off = this.addBack(() => this.shell.confirmReq?.resolve(false));
    return p.finally(off);
  }

  addBack(run: () => void): () => void {
    return this.shell.addPluginBack(run);
  }

  get canBack(): boolean {
    return this.shell.backDepth(0) > 0;
  }

  /** 「戻る」。積まれた処理のうち、いちばん新しいものを外してから呼ぶ。無ければ false */
  back(): boolean {
    return this.shell.back(() => false);
  }
}

/** 失敗を、利用者向けの文にする（Rust の code から。他はそのままの文） */
export function failureText(e: unknown): string {
  // `bad_name` says which of the things that cannot be done with this name it was
  if (e instanceof FsError) return e.code === 'bad_name' ? e.message : errorText(e.code);
  return e instanceof Error ? e.message : String(e);
}

export type OpenSource = {
  open: (path: string) => Promise<void>;
  sources: Sources;
  /** 画面のパス → OS の絶対パス（このデバイスのファイルだけが持つ。あれば、コピーを OS のクリップボードへファイルとして書く） */
  osPath?: (path: string) => string;
  downloadFile?: (path: string, opts?: { forDrag?: boolean; signal?: AbortSignal; onProgress?: (done: number, total: number) => void }) => Promise<string>;
  /** Windows: このデバイスに無いファイルの OS のドラッグ（`DavFs.dragRemote`） */
  dragRemote?: (paths: string[], opts?: RemoteDragOpts) => Promise<RemoteDrag>;
};

const DEFERRED_DRAG_TTL_MS = 15 * 60 * 1000;
const STORAGE_PLUGIN = 'fixplor-storage';

type DeferredEntry = {
  entry: Entry;
  downloadFile: NonNullable<OpenSource['downloadFile']>;
  expiresAtMs: number;
};

const deferredEntries = new Map<string, DeferredEntry>();
const activeDeferred = new Map<string, AbortController>();
let deferredSeq = 0;
let deferredListenerPromise: Promise<void> | null = null;
let deferredStateRef: HostState | null = null;

function pruneDeferredEntries(now = Date.now()): void {
  for (const [k, v] of deferredEntries) {
    if (now >= v.expiresAtMs) deferredEntries.delete(k);
  }
}

async function provideDeferredFile(token: string, path: string | null, error: string | null): Promise<boolean> {
  try {
    const res = await invoke<{ ok?: boolean } | null>(`plugin:${STORAGE_PLUGIN}|provide_dnd_file`, {
      token,
      ...(path ? { path } : {}),
      ...(error ? { error } : {}),
    });
    return res?.ok === true;
  } catch {
    return false;
  }
}

function ensureDeferredListener(state: HostState): Promise<void> {
  deferredStateRef = state;
  if (deferredListenerPromise) return deferredListenerPromise;
  deferredListenerPromise = Promise.all([
    addPluginListener<{ token?: string; key?: string }>(STORAGE_PLUGIN, 'dnd-open-request', (p) => {
      const token = typeof p?.token === 'string' ? p.token : '';
      const key = typeof p?.key === 'string' ? p.key : '';
      if (!token) return;
      pruneDeferredEntries();
      const reg = key ? deferredEntries.get(key) : undefined;
      if (!reg) {
        void provideDeferredFile(token, null, '期限切れです');
        return;
      }
      const ctl = new AbortController();
      activeDeferred.set(token, ctl);
      let cancelledByTimeout = false;
      const onCancel = () => {
        if (ctl.signal.aborted) return;
        cancelledByTimeout = true;
        ctl.abort();
      };
      const totalBytes = reg.entry.size > 0 ? reg.entry.size : 0;
      const task = explorerTasks.start(`${shownName(reg.entry.name)}を取得中`, totalBytes, () => ctl.abort());
      (ctl as AbortController & { _onTimeout?: () => void })._onTimeout = onCancel;
      void (async () => {
        try {
          const localPath = await reg.downloadFile(reg.entry.path, {
            forDrag: true,
            signal: ctl.signal,
            onProgress: (done, total) => {
              const target = totalBytes > 0 ? totalBytes : total;
              if (target > 0) task.progress(done, target, reg.entry.name);
            },
          });
          const ok = await provideDeferredFile(token, localPath, null);
          if (ok) {
            task.done();
          } else {
            const msg = cancelledByTimeout ? '時間切れです' : '期限切れまたは取り消しました';
            task.fail(msg);
            deferredStateRef?.toast(`ファイルを渡せませんでした: ${msg}`, 'error');
          }
        } catch (e) {
          const fe = toFsError(e);
          if (fe.code === 'aborted' && !cancelledByTimeout) {
            explorerTasks.dismiss(task.id);
            await provideDeferredFile(token, null, '取り消しました');
          } else if (cancelledByTimeout) {
            const msg = '時間切れです';
            task.fail(msg);
            deferredStateRef?.toast(`ファイルを渡せませんでした: ${msg}`, 'error');
          } else {
            const msg = failureText(fe);
            task.fail(msg);
            deferredStateRef?.toast(`ファイルを渡せませんでした: ${msg}`, 'error');
            await provideDeferredFile(token, null, msg);
          }
        } finally {
          activeDeferred.delete(token);
        }
      })();
    }),
    addPluginListener<{ token?: string; reason?: string }>(STORAGE_PLUGIN, 'dnd-open-cancel', (p) => {
      const token = typeof p?.token === 'string' ? p.token : '';
      if (!token) return;
      const ctl = activeDeferred.get(token) as (AbortController & { _onTimeout?: () => void }) | undefined;
      if (!ctl) return;
      if (p?.reason === 'timeout' && ctl._onTimeout) {
        ctl._onTimeout();
      } else {
        ctl.abort();
      }
    }),
  ]).then(() => {}).catch(() => {
    deferredListenerPromise = null;
  });
  return deferredListenerPromise;
}

function fileDrag(state: HostState, fs: OpenSource, os: string): ExplorerHost['dragOut'] {
  const { osPath, downloadFile, dragRemote } = fs;
  // Keep only the last downloaded selection, so that its next drag hands the files over at once. The backend already cleans old temporary downloads.
  let ready: { key: string; paths: string[]; expires: number } | null = null;
  const failure = (e: unknown) => {
    const fe = toFsError(e);
    if (fe.code === 'aborted') return;
    state.toast(`ファイルを渡せませんでした: ${failureText(fe)}`, 'error');
  };
  const start = (paths: string[], begin?: () => boolean, own?: { dragId: string; dragImage?: unknown; cardMetrics?: { textSize: number; iconSize: number; fontFamily?: string; fontWeight?: string } }): Promise<boolean> => {
    if (!paths.length || paths.some((p) => !p) || (begin && !begin())) return Promise.resolve(false);
    const shadowStyle = os === 'android' ? readDragShadowStyle(own?.cardMetrics) : undefined;
    const args: Record<string, unknown> = {
      paths,
      ...(own?.dragId ? { dragId: own.dragId } : {}),
      ...(own?.dragImage ? { dragImage: own.dragImage } : {}),
      ...(shadowStyle ? { shadowStyle } : {}),
    };
    return tauriCall<void>('fs_drag_out', args).then(() => true);
  };
  return (entries, begin, own) => {
    if (osPath) {
      return start(entries.map((entry) => osPath(entry.path)), begin, own).catch((e) => {
        if (os === 'android' && begin && !begin()) return false;
        failure(e);
        return false;
      });
    }
    // Android のドラッグはアプリの中の移動にも使うので、フォルダも始める（他のアプリへ渡るのはファイルだけ）
    if (!entries.length || (os !== 'android' && entries.some((entry) => entry.kind !== 'file'))) return false;
    if (os === 'android') {
      // Android network places start immediately with opaque DndContentProvider URIs;
      // actual downloads only run if another app calls openFile() on a binder thread.
      if (!downloadFile || (begin && !begin())) return false;
      pruneDeferredEntries();
      const now = Date.now();
      const keys: string[] = [];
      const items = entries.map((entry) => {
        const key = `d-${now.toString(36)}-${++deferredSeq}`;
        if (entry.kind === 'dir') return { key, name: entry.name, mime: null, size: -1, dir: true };
        keys.push(key);
        deferredEntries.set(key, { entry, downloadFile, expiresAtMs: now + DEFERRED_DRAG_TTL_MS });
        return { key, name: entry.name, mime: entry.mime, size: entry.size > 0 ? entry.size : -1, dir: false };
      });
      void ensureDeferredListener(state);
      const shadowStyle = readDragShadowStyle(own?.cardMetrics);
      const args: Record<string, unknown> = {
        items,
        ...(own?.dragId ? { dragId: own.dragId } : {}),
        ...(shadowStyle ? { shadowStyle } : {}),
      };
      return tauriCall<string[]>('fs_drag_out_deferred', args).then(
        () => true,
        (e) => {
          for (const k of keys) deferredEntries.delete(k);
          if (begin && !begin()) return false;
          failure(e);
          return false;
        },
      );
    }
    const key = JSON.stringify(entries.map(({ path, size, modified }) => [path, size, modified]));
    if (ready?.key === key && ready.expires > Date.now()) {
      return start(ready.paths, begin, own).catch((e) => {
        ready = null;
        failure(e);
        return false;
      });
    }
    // Windows, a network place. The OS drag starts at once, as for files on this device, so that a drag from anywhere on a row
    // reaches other apps. Rust downloads the files only once the pointer has left the app, so a move inside the app reads nothing
    if (!dragRemote || (begin && !begin())) return false;
    ready = null;
    const ctl = new AbortController();
    const totalBytes = entries.reduce((sum, e) => sum + (e.size || 0), 0);
    const label = entries.length === 1 ? shownName(entries[0].name) : `${entries.length} 件`;
    let task: ReturnType<typeof explorerTasks.start> | null = null;
    let settled = false;
    const progress = (index: number, done: number, total: number) => {
      if (settled) return;
      task ??= explorerTasks.start(`${label}を準備中`, totalBytes, () => ctl.abort());
      const before = entries.slice(0, index).reduce((sum, e) => sum + (e.size || 0), 0);
      const target = totalBytes > 0 ? totalBytes : total;
      if (target > 0) task.progress(before + done, target, entries[index].name);
    };
    return dragRemote(entries.map((e) => e.path), { dragId: own?.dragId, dragImage: own?.dragImage, signal: ctl.signal, onProgress: progress }).then(
      ({ early, paths }) => {
        settled = true;
        if (paths.length) ready = { key, paths, expires: Date.now() + 60_000 };
        if (early) {
          task?.done();
          state.toast('準備完了。ドラッグして渡せます');
        } else if (task) {
          explorerTasks.dismiss(task.id);
        }
        return true;
      },
      (e) => {
        settled = true;
        const fe = toFsError(e);
        if (task) {
          if (fe.code === 'aborted') explorerTasks.dismiss(task.id);
          else task.fail(failureText(fe));
        }
        failure(e);
        return false;
      },
    );
  };
}

export function externalOpener(state: HostState, fs: Pick<OpenSource, 'open'>): (req: { url: string; name: string }) => Promise<void> {
  return async (req) => {
    const path = pathOfOpenHref(req.url);
    if (path === null) return;
    try {
      await fs.open(path);
    } catch (e) {
      state.toast(`「${shownName(req.name)}」を開けませんでした: ${failureText(e)}`, 'error');
    }
  };
}

export function createHost(state: HostState, fs: OpenSource): ExplorerHost {
  const openExternally = externalOpener(state, fs);
  const osPath = fs.osPath;
  const os = osName();
  const nativeFiles = !!osPath && canWriteFiles(os);
  const androidFileDrag = !!osPath && os === 'android';
  if (os === 'android') void recordShadowMetrics();
  const networkFileDrag = !osPath && ((os === 'windows' && !!fs.dragRemote) || (os === 'android' && !!fs.downloadFile));
  /** 拡大表示の「保存」は、既定のアプリで開く（表示の URL ではなく、項目のパスで） */
  const forViewer = (item: ViewerItem): LightboxItem => {
    const path = fs.sources.pathOf(item.src);
    return { ...item, downloadUrl: path === null ? item.downloadUrl : openHref(path) };
  };
  return {
    toast: (text, kind, action) => state.toast(text, kind, action),
    confirm: (opts) => state.confirm(opts),
    addBack: (run) => state.addBack(run),
    openViewer: (item, gallery) => state.shell.openLightbox(forViewer(item), () => gallery().map(forViewer)),
    dragOut: nativeFiles || androidFileDrag || networkFileDrag ? fileDrag(state, fs, os) : undefined,
    // ネットワークの場所のフォルダは渡せない（アプリの中のドラッグになる）。Android のドラッグはフォルダも始める（アプリの中の移動・コピー）
    dragOutFilesOnly: os === 'windows' && networkFileDrag,
    // 動画も、画像と同じ操作で拡大表示に開く（タッチの押しで開く。PC の「開く」は、画像と同じく既定のアプリ）
    viewerKind: (name, mime) => basicViewerKind(name, mime) ?? (isVideoName(name, mime) ? 'video' : null),
    previewKind: basicPreviewKind,
    previewOnTap: true,
    playableVideo,
    isImage: isImageName,
    errorText: failureText,
    log: (level, text) => console[level](text),
    dragTrace: (kind, from) => uiTrace(kind === 'os' ? 'drag-os' : 'drag-page', from),
    PdfThumb: FixplorPdfThumb,
    pdfInfo: fixplorPdfInfo,
    platform: {
      // このアプリは常に Tauri の中（試験では WebView の内部オブジェクトが無いので、判定に任せない）
      isTauri: () => true,
      osName,
      // OS からのドロップ（Tauri のネイティブのイベント）は、この環境では受けない
      isLinuxDesktop: () => false,
    },
    clipboard: {
      copyText,
      // 文字・画像があるかだけを OS に尋ねる（中身は読まない）。尋ねられない OS（Android）では、貼り付けは押せるままにする
      peek: () => peekClipboard(osName()),
      async readText() {
        try {
          return (await navigator.clipboard.readText()) || null;
        } catch {
          return null;
        }
      },
      readImage: async () => null,
      readNativeImage: async () => null,
      textName: () => `貼り付け ${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.txt`,
      // コピー・切り取りは、このデバイスのファイルならファイルとして OS に渡す（Windows・Linux）。WebDAV・Android は、アプリの中のバッファだけ（コピーした時点のクリップボードの中身を控えて、貼るときに比べる）
      files: nativeFiles ? fileClipboard(osPath) : undefined,
    },
    download: {
      file: openExternally,
      label: '既定のアプリで開く',
      intercept(ev, req) {
        ev.preventDefault();
        void openExternally(req);
        return true;
      },
    },
    osDrop: os === 'android' ? createAndroidOsDrop() : {
      listenNative: async () => () => {},
      listen: async () => () => {},
      listenDragEnd: async (handler) => {
        if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return () => {};
        const { listen } = await import('@tauri-apps/api/event');
        return listen<{ dragId?: string; accepted?: boolean }>('dnd-drag-ended', (ev) => {
          handler({
            dragId: typeof ev.payload?.dragId === 'string' ? ev.payload.dragId : '',
            accepted: ev.payload?.accepted === true,
          });
        });
      },
      entries: async () => ({ entries: [], skipped: [] }),
      release: async () => {},
      rootsOf: () => [],
      entriesFromRoots: async () => [],
    },
  };
}

