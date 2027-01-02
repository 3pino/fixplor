import { convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { PDF_THUMB_MAX_BYTES } from '@3pino/viewer-kit-web/viewers/pdfThumb';
import { basicNameError, explorerTasks, isImageName, isPdfName, shownName, type ByteProgress, type Entry, type EntryUrls, type ExplorerApi, type Rules, type SearchOutcome } from '@3pino/explorer-kit';
import { runCancellable, runner, tauriCall, type Call } from './call';
import { openHref } from './local';
import { createSources, PROXY_SCHEME, type Sources } from './sources';
import { hasThumbnail, THUMB_SCHEME } from './thumb';
import { FsError, type CertIssue, type DavEntry } from './types';

// 画面のパスは接続先からの相対（区切り `/`）で、そのまま Rust へ渡す。
// 資格情報は Rust が保管先から読んで付ける（こちらはパスワードを持たない）。
// 画像・PDF の中身は、認証・証明書・CORS を Rust に任せるため、中継（fixdav スキーム）の URL で読む。

export type DavProgress = { job: string; done: number; total: number };

export type DavOptions = {
  /** 置き場所の id（資格情報の保管の名前） */
  id: string;
  base: string;
  /** 認証が通らなかった（401）とき */
  onAuthError?: () => void;
  /** 一覧や操作で接続が切れたとき */
  onOffline?: () => void;
  /** 証明書を確認できない（tls）・前に信頼したものと変わった（cert_changed）・期限が切れている（cert_expired）とき */
  onCertError?: (code: CertIssue) => void;
  /** 既定は Tauri の convertFileSrc */
  proxySrc?: (path: string) => string;
  /** The same for thumbnails */
  thumbSrc?: (path: string) => string;
  /** Where a server gives the thumbnail of a file of this place, so that the file is not read. null: it does not */
  serverThumb?: (path: string) => string | null;
  call?: Call;
  showHidden?: () => boolean;
  /** Rust のコマンドの接頭辞。省くと、接続先の URL から決める */
  proto?: 'dav' | 'sftp' | 'ftp' | 'smbnet';
  onProgress?: (handler: (p: DavProgress) => void) => Promise<() => void>;
  /** 検索で見つかった分を受け取る Channel を作る。既定は Tauri の Channel */
  newChannel?: () => Promise<{ onmessage: (batch: never) => void }>;
  /** 場所の名前（送れていないファイルが、どこのものかを示す） */
  name?: () => string;
  /** 一覧の名前の後に出す状態（送信中・未送信） */
  mark?: (path: string) => string | null;
  /** 一覧を読めたとき（つながっている） */
  onListed?: () => void;
  /** 「アプリを選択して開く」を出す（PC） */
  openWith?: boolean;
};

export type DownloadOpts = {
  forDrag?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
};

export type RemoteDragOpts = {
  dragId?: string;
  dragImage?: unknown;
  signal?: AbortSignal;
  /** ドラッグした全部を合わせた進み具合 */
  onProgress?: (done: number, total: number) => void;
};
/** size・modified は一覧にある値（size はファイルだけ） */
export type RemoteDragItem = { path: string; dir: boolean; size: number | null; modified: number };
/** done: 受け取り終えた（他のアプリに渡したか、次のドラッグのために残した） */
export type RemoteDrag = { done: boolean };

export type DavFs = {
  api: ExplorerApi;
  urls: EntryUrls;
  rules: Rules;
  base: string;
  sources: Sources;
  /** ファイルを、このデバイスの一時のフォルダへ受け取ってから、既定のアプリで開く */
  open(path: string): Promise<void>;
  downloadFile(path: string, opts?: DownloadOpts): Promise<string>;
  /**
   * Windows: この置き場所のファイルを OS のドラッグにする（押している間に呼ぶ）。受け取るのは、ポインターがアプリの外へ出てから。
   * ドラッグが終わったら（受け取り終える前に離したときは、受け取り終えたら）返る
   */
  dragRemote(items: RemoteDragItem[], opts?: RemoteDragOpts): Promise<RemoteDrag>;
  isMissing(e: unknown): boolean;
  /** この置き場所を通さずに消した項目の、読んだ版（ETag）の記録を捨てる */
  forget(path: string): void;
};

const tauriProgress: NonNullable<DavOptions['onProgress']> = (handler) => listen<DavProgress>('dav-progress', (ev) => handler(ev.payload));

export { PROXY_SCHEME };

/**
 * 中身を読む URL。置き場所の id・接続先・パスの各段を符号化し、全体をもう一度符号化する（読むのは `src-tauri/src/webdav/proxy.rs`）。
 * version が変われば別の URL になる（WebView のキャッシュが古くならない）
 */
export function davProxyUrl(place: string, base: string, path: string, version: string, src: (path: string) => string = (p) => convertFileSrc(p, PROXY_SCHEME)): string {
  const enc = encodeURIComponent;
  const inner = `${enc(place)}/${enc(base)}/${path.split('/').filter((s) => s !== '').map(enc).join('/')}`;
  return `${src(inner)}?v=${enc(version)}`;
}

export function createDavFs(options: DavOptions): DavFs {
  const base = options.base;
  const id = options.id;
  // SFTP・FTP・SMB も、WebDAV と同じ引数・戻り値のコマンド（sftp_*・ftp_*・smbnet_*）で使う。書き込みの続き・中止（dav_put_chunk・dav_put_finish・dav_cancel）は共通
  const proto = options.proto ?? (base.startsWith('sftp:') ? 'sftp' : /^ftps?:/.test(base) ? 'ftp' : base.startsWith('smb:') ? 'smbnet' : 'dav');
  const baseRun = runner(options.call ?? tauriCall);
  const sources = createSources();
  const proxySrc = options.proxySrc ?? ((p: string) => convertFileSrc(p, PROXY_SCHEME));
  const thumbSrc = options.thumbSrc ?? ((p: string) => convertFileSrc(p, THUMB_SCHEME));
  const run: Call = async <T,>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>): Promise<T> => {
    try {
      return await baseRun<T>(cmd, args, headers);
    } catch (e) {
      if (e instanceof FsError && e.code === 'auth') options.onAuthError?.();
      if (e instanceof FsError && e.code === 'offline') options.onOffline?.();
      if (e instanceof FsError && (e.code === 'tls' || e.code === 'cert_changed' || e.code === 'cert_expired')) options.onCertError?.(e.code);
      throw e;
    }
  };
  const at = { place: id, base };
  const showHidden = options.showHidden ?? (() => false);
  const onProgress = options.onProgress ?? tauriProgress;
  /** 一覧で読んだ ETag（パス → ETag）。上書きは、これと同じときだけ通す（黙って上書きしない） */
  const etags = new Map<string, string>();
  let jobs = 0;
  const newJob = (kind: string): string => `${kind}-${Date.now().toString(36)}-${++jobs}`;

  const entry = (raw: DavEntry): Entry => {
    if (raw.etag) etags.set(raw.path, raw.etag);
    else etags.delete(raw.path);
    return { name: raw.name, path: raw.path, kind: raw.kind, size: raw.size ?? 0, modified: raw.modified ?? 0, mime: raw.mime, ...(raw.hidden ? { hidden: true } : {}) };
  };
  const forget = (path: string): void => {
    for (const k of [...etags.keys()]) if (k === path || k.startsWith(path + '/')) etags.delete(k);
  };

  /** 1 回に送る大きさ（これだけがメモリに載る。Rust との間は、順に流す） */
  const CHUNK = 4 * 1024 * 1024;

  /**
   * ファイルを書く。中身は、Rust へ少しずつ流す（全体をメモリに載せない）:
   * dav_put_open（接続・ETag・大きさ）→ dav_put_chunk を順に → dav_put_finish（サーバーの応答）。
   * 途中で送れなくなったら、本当の理由（サーバーの応答・中止）は dav_put_finish が返す
   */
  const put = async (path: string, body: Blob | ArrayBuffer | string, job: string, cancelled: () => boolean, createOnly = false): Promise<DavEntry> => {
    const blob = body instanceof Blob ? body : new Blob([body]);
    // 一覧で読んだ ETag があれば、そのものだけを上書き。無ければ作成（同名があれば exists）
    await run<void>(`${proto}_put_open`, { ...at, path, size: blob.size, ifMatch: createOnly ? null : (etags.get(path) ?? null), job });
    // 開いている間に中止されたとき、取っ手が間に合わなくても止まるように
    if (cancelled()) void run<boolean>('dav_cancel', { job }).catch(() => false);
    const headers = { 'x-job': encodeURIComponent(job) };
    try {
      for (let offset = 0; offset < blob.size && !cancelled(); offset += CHUNK) {
        await run<void>('dav_put_chunk', new Uint8Array(await blob.slice(offset, offset + CHUNK).arrayBuffer()), headers);
      }
    } catch (e) {
      // 送れなかったときの本当の理由（サーバーの応答・中止）は、ここで分かる（応答が成功なら、元の失敗を返す）
      await run<DavEntry>('dav_put_finish', { job });
      throw e;
    }
    return run<DavEntry>('dav_put_finish', { job });
  };

  /** Runs `work`, telling `onBytes` what the job says it has carried */
  const carrying = async <T,>(job: string, onBytes: ByteProgress | undefined, work: () => Promise<T>): Promise<T> => {
    // Listening before the work starts, so that no report is missed
    const stop = onBytes
      ? await onProgress((p) => {
          if (p.job === job) onBytes(p.done, p.total);
        })
      : null;
    try {
      return await work();
    } finally {
      stop?.();
    }
  };

  /** A move or copy inside the place. WebDAV does it in one request on the server, which cannot be stopped; the others clean up and stop */
  const transfer = async (op: 'move' | 'copy', from: string, to: string, overwrite: boolean | undefined, signal: AbortSignal | undefined, onBytes?: ByteProgress): Promise<Entry> => {
    const args = { ...at, from, to, overwrite: overwrite === true };
    const stoppable = signal !== undefined && (proto === 'smbnet' || (op === 'copy' && proto !== 'dav'));
    const told = proto === 'smbnet' ? onBytes : undefined;
    if (!stoppable && !told) return entry(await run<DavEntry>(`${proto}_${op}`, args));
    const job = newJob(op);
    const call = (): Promise<DavEntry> => run<DavEntry>(`${proto}_${op}`, { ...args, job });
    return entry(await carrying(job, told, () => (stoppable ? runCancellable(signal, () => run<boolean>('dav_cancel', { job }), call) : call())));
  };

  const makeChannel = async <T,>(): Promise<{ onmessage: (payload: T) => void }> => {
    if (options.newChannel) return (await options.newChannel()) as unknown as { onmessage: (payload: T) => void };
    const { Channel } = await import('@tauri-apps/api/core');
    return new Channel<T>();
  };
  /** Rust の検索を呼ぶ。見つかった分は、終わりを待たずに届く */
  const searching = async <T,>(cmd: string, args: Record<string, unknown>, signal: AbortSignal, found: (batch: T[]) => void): Promise<SearchOutcome> => {
    const channel = await makeChannel<T[]>();
    channel.onmessage = (batch) => {
      if (!signal.aborted) found(batch);
    };
    const job = newJob('search');
    return runCancellable(signal, () => run<boolean>('dav_cancel', { job }), () => run<SearchOutcome>(cmd, { ...args, job, onHits: channel }));
  };
  type RawGrepHit = { entry: DavEntry; matches: { line: number; text: string }[]; more: boolean };

  const api: ExplorerApi = {
    // Names that lost their bytes before reaching Fixplor: which item is meant is unknown, so the server is not asked
    // (`webdav::url::LOST`)
    refusal: (path) => (path.includes('\u{10EFFF}') ? 'この名前は、この場所では使えません' : null),
    // SMB names are UTF-16. The others carry the bytes of a name as they are
    nameForm: proto === 'smbnet' ? 'utf16' : 'bytes',
    // 更新のために途中で終わっても、取り込みの途中のフォルダを完成したものに見せない。
    // WebDAV は使わない: Nextcloud は `.part` の名前を拒否し、nginx は末尾に `/` の無いフォルダの移動を拒否する
    stageFolders: proto !== 'dav',
    ...(proto === 'sftp' || proto === 'ftp' ? {
      moveStreams: async (path: string) => {
        await run<void>(`${proto}_check_cut`, { ...at, path });
        return null;
      },
    } : {}),
    ...(proto === 'smbnet' ? {
      moveStreams: (path: string) => run<number[] | null>('smbnet_move_streams', { ...at, path }),
      putZone: (path: string, data: number[]) => run<void>('smbnet_put_zone', { ...at, path, data }),
    } : {}),
    // サーバー側の検索は一般には無いので、Rust がフォルダを 1 つずつ読んで探す（netsearch.rs）
    search: (query, on) =>
      searching<DavEntry>('net_search', { at: remote(query.dir), text: query.text, dirsOnly: query.dirsOnly === true, showHidden: showHidden() }, on.signal, (batch) => on.hits(batch.map(entry))),
    grep: (query, on) =>
      searching<RawGrepHit>(
        'net_grep',
        { at: remote(query.dir), text: query.text, caseSensitive: query.caseSensitive === true, showHidden: showHidden(), useIgnore: query.useIgnore !== false },
        on.signal,
        (batch) => on.hits(batch.map((h) => ({ ...h, entry: entry(h.entry) }))),
      ),
    grepLines: (query, skip, take, signal) => {
      const job = newJob('grep');
      const args = { at: remote(query.path), text: query.text, caseSensitive: query.caseSensitive === true, skip, take, job };
      return runCancellable(signal, () => run<boolean>('dav_cancel', { job }), () => run<{ line: number; text: string }[]>('net_grep_lines', args));
    },
    async list(path) {
      const all = await run<DavEntry[]>(`${proto}_list`, { ...at, path });
      options.onListed?.();
      return (showHidden() ? all : all.filter((e) => !e.hidden)).map(entry);
    },
    ...(options.mark ? { entryMark: options.mark } : {}),
    // 隠しファイルも含める（フォルダごと移すとき、置き去りにしない）
    listAll: async (path) => (await run<DavEntry[]>(`${proto}_list`, { ...at, path })).map(entry),
    stat: async (path) => entry(await run<DavEntry>(`${proto}_stat`, { ...at, path })),
    async write(path, body) {
      return entry(await put(path, body, newJob('w'), () => false));
    },
    mkdir: async (path) => entry(await run<DavEntry>(`${proto}_mkdir`, { ...at, path })),
    trash: () => Promise.reject(new FsError('unsupported', 'このドライブにはゴミ箱がありません')),
    restore: () => Promise.reject(new FsError('unsupported', 'このドライブにはゴミ箱がありません')),
    purge: () => Promise.reject(new FsError('unsupported', 'このドライブにはゴミ箱がありません')),
    async remove(path) {
      await run<void>(`${proto}_remove`, { ...at, path });
      forget(path);
    },
    async removeEmpty(path, kind) {
      await run<void>(`${proto}_remove`, { ...at, path, expectKind: kind });
      forget(path);
    },
    async size(path, signal) {
      type Raw = { size: number; files: number; dirs: number; partial: boolean };
      const job = signal ? newJob('size') : null;
      const s = await runCancellable(signal, () => run<boolean>('dav_cancel', { job }), () => run<Raw>(`${proto}_size`, { ...at, path, ...(job ? { job } : {}) }));
      // 途中までの値を、全体の値として見せない
      if (s.partial) throw new FsError('too_large', 'フォルダが大きく、数えきれませんでした');
      return { size: s.size, files: s.files, dirs: s.dirs };
    },
    async move(from, to, overwrite, signal, onBytes) {
      const e = await transfer('move', from, to, overwrite, signal, onBytes);
      forget(from);
      return e;
    },
    copy: (from, to, overwrite, signal, onBytes) => transfer('copy', from, to, overwrite, signal, onBytes),
    copyLocalFile: async (fromAbs, toPath, overwrite, opts) => {
      const job = newJob('up');
      const stop = opts?.onProgress || opts?.onBytes
        ? await onProgress((p) => {
            if (p.job !== job || p.total <= 0) return;
            opts.onBytes?.(p.done, p.total);
            opts.onProgress?.(Math.min(1, p.done / p.total));
          })
        : null;
      try {
        return entry(
          await runCancellable(
            opts?.signal,
            () => run<boolean>('dav_cancel', { job }),
            () =>
              run<DavEntry>('net_dnd_put_local', {
                ...at,
                proto,
                path: toPath,
                local: fromAbs,
                ifMatch: overwrite ? (etags.get(toPath) ?? null) : null,
                job,
              }),
          ),
        );
      } finally {
        stop?.();
      }
    },
    upload(path, file, onProg, opts) {
      const job = newJob('up');
      let aborted = false;
      const promise = (async () => {
        // 進み具合を受けてから送る（先に届いた通知を逃さない）
        const stop = await onProgress((p) => {
          if (p.job === job && p.total > 0) onProg?.(Math.min(1, p.done / p.total));
        });
        try {
          if (aborted) throw new FsError('aborted', '中止しました');
          return entry(await put(path, file, job, () => aborted, opts?.createOnly === true));
        } finally {
          stop();
        }
      })();
      return {
        promise,
        abort: () => {
          aborted = true;
          void run<boolean>('dav_cancel', { job }).catch(() => false);
        },
      };
    },
  };

  if (proto === 'smbnet') {
    // 同じ置き場所の中のコピー・移動は、何件かを同時に送る（コピーは、サーバーの中で済む）
    api.transferConcurrency = 4;
    api.carriesBytes = true;
  } else {
    api.carriesBytesAcross = true;
  }
  // このデバイスや別の置き場所との間は、中身を画面に通さず、Rust の中で流す（大きいファイルも、メモリに載せない）
  const carry = <T,>(kind: string, cmd: string, args: Record<string, unknown>, signal: AbortSignal | undefined, onBytes: ByteProgress | undefined): Promise<T> => {
    const job = newJob(kind);
    return carrying(job, onBytes, () => runCancellable(signal, () => run<boolean>('dav_cancel', { job }), () => run<T>(cmd, { ...args, job })));
  };
  /** `net_*` のコマンドが受け取る、置き場所の中の 1 つのファイル */
  const remote = (path: string) => ({ proto, place: id, base, path });
  api.putNative = async (path, native, signal, onBytes) =>
    entry(
      proto === 'smbnet'
        ? await carry<DavEntry>('up', 'smbnet_put_local', { ...at, path, local: native }, signal, onBytes)
        : await carry<DavEntry>('up', 'net_put_local', { to: remote(path), local: native }, signal, onBytes),
    );
  api.getNative = async (path, native, signal, onBytes) => {
    if (proto === 'smbnet') await carry<unknown>('dl', 'smbnet_get_local', { ...at, path, dest: native }, signal, onBytes);
    else await carry<unknown>('dl', 'net_get_local', { from: remote(path), dest: native }, signal, onBytes);
  };
  api.serverRef = (path) => remote(path);
  api.putFrom = async (path, source, signal, onBytes) =>
    entry(
      // SMB どうしは、サーバーの中でコピーできることがある
      proto === 'smbnet' && source.proto === 'smbnet'
        ? await carry<DavEntry>('cp', 'smbnet_put_from', { ...at, path, fromPlace: source.place, fromBase: source.base, fromPath: source.path }, signal, onBytes)
        : await carry<DavEntry>('cp', 'net_put_from', { to: remote(path), from: source }, signal, onBytes),
    );

  const read = (e: Entry): string => sources.note(davProxyUrl(id, base, e.path, `${e.modified}-${e.size}`, proxySrc), e.path);
  /** A small copy made or fetched by Rust (`fixthumb`); `from` is where a server gives it */
  const small = (e: Entry, side: number, from: string | null | undefined): string =>
    `${davProxyUrl(id, base, e.path, `${e.modified}-${e.size}`, thumbSrc)}&s=${side}${from ? `&from=${encodeURIComponent(from)}` : ''}`;
  const urls: EntryUrls = {
    href: (e) => openHref(e.path),
    readUrl: (e) => read(e),
    thumbUrl: (e, side) => {
      if (e.kind !== 'file' || !isImageName(e.name, e.mime)) return null;
      if (!side || !hasThumbnail(e.name)) return read(e);
      return small(e, side, options.serverThumb?.(e.path));
    },
    thumbFallback: read,
    pdfSource: (e) => {
      if (e.kind !== 'file' || !isPdfName(e.name, e.mime) || e.size > PDF_THUMB_MAX_BYTES) return null;
      const from = options.serverThumb?.(e.path);
      // The server's thumbnails are 480 px at most: the largest side covers them
      return { url: read(e), key: `${id}:${e.path}:${e.modified}:${e.size}`, ...(from ? { thumb: small(e, 512, from) } : {}) };
    },
    remote: true,
  };

  const rules: Rules = {
    specialDir: null,
    nameError: (_dir, name) => basicNameError(name),
  };

  const downloadFile = async (path: string, opts?: DownloadOpts): Promise<string> => {
    const job = newJob('dl');
    const args = { ...at, path, job, ...(opts?.forDrag ? { dndCache: true } : {}) };
    const stop = opts?.onProgress
      ? await onProgress((p) => {
          if (p.job === job) opts.onProgress?.(p.done, p.total);
        })
      : () => {};
    try {
      return await runCancellable(opts?.signal, () => run<boolean>('dav_cancel', { job }), () => run<string>(`${proto}_download`, args));
    } finally {
      stop();
    }
  };
  /** 開くためのコピーを、このデバイスに用意する（保存されたら Rust がサーバーへ戻す）。進み具合は、時間が掛かるときだけ作業の一覧に出す */
  const editCopy = async (path: string): Promise<string> => {
    const job = newJob('dl');
    const ctl = new AbortController();
    const shown: { task?: ReturnType<typeof explorerTasks.start> } = {};
    const stop = await onProgress((p) => {
      if (p.job !== job || p.total <= 0 || (!shown.task && p.done >= p.total)) return;
      shown.task ??= explorerTasks.start(`${shownName(path.slice(path.lastIndexOf('/') + 1))}を受信中`, p.total, () => ctl.abort());
      shown.task.progress(p.done, p.total);
    });
    const args = { ...at, proto, placeName: options.name?.() ?? '', path, job };
    try {
      const local = await runCancellable(ctl.signal, () => run<boolean>('dav_cancel', { job }), () => run<string>('edits_open', args));
      shown.task?.done();
      return local;
    } catch (e) {
      if (shown.task) explorerTasks.dismiss(shown.task.id);
      throw e;
    } finally {
      stop();
    }
  };
  if (options.openWith) {
    api.openWith = {
      list: (path) => run('edits_apps', { name: path.slice(path.lastIndexOf('/') + 1) }),
      run: async (path, app) => run<void>('fs_open_with', { path: await editCopy(path), app }),
    };
  }

  const dragRemote = async (items: RemoteDragItem[], opts: RemoteDragOpts = {}): Promise<RemoteDrag> => {
    const job = newJob('dl');
    const listening = opts.onProgress
      ? onProgress((p) => {
          if (p.job === job) opts.onProgress?.(p.done, p.total);
        })
      : null;
    const stop = (): void => void run<boolean>('dav_cancel', { job }).catch(() => false);
    opts.signal?.addEventListener('abort', stop, { once: true });
    try {
      // 受け取りが終わるまで応答は返らないので、進み具合は通知で受ける
      return await run<RemoteDrag>('fs_drag_out_remote', { files: { proto, ...at, items, job }, dragId: opts.dragId, dragImage: opts.dragImage });
    } finally {
      (await listening)?.();
    }
  };
  return {
    api,
    urls,
    rules,
    base,
    sources,
    downloadFile,
    dragRemote,
    forget,
    async open(path) {
      await run<void>('fs_open', { path: await editCopy(path) });
    },
    isMissing: (e) => e instanceof FsError && (e.code === 'not_found' || e.code === 'not_dir'),
  };
}
