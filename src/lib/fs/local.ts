import { convertFileSrc } from '@tauri-apps/api/core';
import { isAndroid } from '@3pino/app-kit-web/core/platform';
import { PDF_THUMB_MAX_BYTES } from '@3pino/viewer-kit-web/viewers/pdfThumb';
import { baseName, basicNameError, isEscaped, isImageName, isPdfName, parentOf, resolveTypedPath, shownName, textToPath, type Entry, type EntryProps, type EntryUrls, type ExplorerApi, type Rules } from '@3pino/explorer-kit';
import { fromOs, isWindowsPath, toOs, wslInText, wslPath, wslRoot, wslText } from './mapping';

/** Android: 画面のいちばん上は内部ストレージ（ここの下だけを見せる。SD カードは別の置き場所として開く） */
export const ANDROID_ROOT = '/storage/emulated/0';
/** 一覧のフォルダのサイズで、調べる項目の上限（これを超えたら「以上」と出す） */
const FOLDER_SIZE_LIMIT = 50_000;
/** Android: アプリの中のゴミ箱（内部ストレージの直下。Rust の trash.rs と同じ名前） */
export const TRASH_DIR = '.fixplor-trash';
/** デスクトップ: OS のゴミ箱を見せる仮想のフォルダ（いちばん上。中身は Rust の os_trash.rs） */
export const OS_TRASH_DIR = 'ゴミ箱';
import { runCancellable, runner, tauriCall, toFsError, type Call } from './call';
import { createSources, PROXY_SCHEME, type Sources } from './sources';
import { FsError, type FsEntry, type FsPlace, type FsSize } from './types';
import type { IndexState, JumpAnchor, JumpFound, JumpItem, JumpRequest, JumpResult } from '../jump';
import type { SearchOutcome } from '@3pino/explorer-kit';

// このデバイスのファイルシステムを、共有の部品（@3pino/explorer-kit）の置き場所（ExplorerApi）として見せる。
// 実体は Rust（src-tauri/src/fs）。画面のパス（相対・区切り `/`）と OS の絶対パスの対応は mapping.ts。

export { toFsError, type Call };

export type LocalOptions = {
  call?: Call;
  /** Rust から結果を少しずつ受ける入れ物（試験で差し替える）。既定は Tauri の Channel */
  newChannel?: () => Promise<{ onmessage: (batch: FsEntry[]) => void }>;
  /** 隠しファイル（. で始まるもの・Windows の隠し属性）を一覧に出すか */
  showHidden?: () => boolean;
  /** Android: 置き場所の根（保存領域）。省くと内部ストレージ。SD カードは /storage/<uuid>（ゴミ箱なし・完全に削除だけ） */
  volume?: string;
  /** Android: パス欄に打ったパスが別の保存領域（`volume` は /storage/…）を指すときに、その置き場所で開く。開けなければ失敗する */
  openElsewhere?: (volume: string, dir: string) => Promise<void>;
  /** Windows: いちばん上（PC）の一覧に、ドライブの他に出す共有（`\\host\share`。登録した SMB など） */
  networkRoots?: () => string[];
};

type RawHit = { key: string; path: string; file?: boolean; score: number };
type RawJump = { hits: RawHit[]; more: boolean; index: { state: IndexState; count: number } };

/** NTFS 索引サービス（Windows。任意）の様子。ドライブは `C:` の形 */
export type NtfsServiceStatus = {
  /** incompatible: サービスとアプリの、通信の形が合わない */
  state: 'notInstalled' | 'stopped' | 'starting' | 'active' | 'incompatible' | 'unavailable';
  drives: string[];
  building: string[];
  /** 入っているサービスの版（アプリの版とは別。無ければ 0） */
  revision: number;
  updateAvailable: boolean;
  installerAvailable: boolean;
};

export type NtfsService = {
  status(): Promise<NtfsServiceStatus | null>;
  /** 管理者の確認が出る。install は更新も兼ねる */
  run(action: 'install' | 'start' | 'uninstall'): Promise<'completed' | 'cancelled'>;
};

export type LocalFs = {
  api: ExplorerApi;
  urls: EntryUrls;
  rules: Rules;
  /** 表示の URL → 項目のパス（拡大表示の「保存」で、既定のアプリで開くため） */
  sources: Sources;
  windows: boolean;
  /** Windows の `%APPDATA%` などで始まる入力を解いたパス。その他は null */
  variablePath(text: string): string | null;
  /** Windows: a jump input that names a folder by itself (`%APPDATA%\…`, `\\wsl.localhost\…`). Null for search words */
  typedJump(text: string): TypedJump | null;
  start: string;
  places(): Promise<FsPlace[]>;
  /** Android: 差した SD カード（/storage/<uuid>。path は OS のパス・name は表示名）。無ければ空 */
  volumes(): Promise<FsPlace[]>;
  open(path: string): Promise<void>;
  /**
   * フォルダへジャンプ: 候補（履歴・ブックマーク・ドライブ）とこのデバイスのフォルダのインデックスを、Rust がまとめて照合・並べ替える（上位 `limit` 件）。
   * `job` で `cancelJob` から止められる（止めた結果は、画面が捨てる）。見つけたフォルダは画面のパスで返す。Android はインデックスが無い（候補だけ）
   */
  jumpSearch(req: JumpRequest, job: string): Promise<JumpResult>;
  rankNameSearch(words: string[], items: JumpItem[], anchors: JumpAnchor[]): Promise<string[]>;
  /** ジャンプや検索を止める（動いていなければ何もしない） */
  cancelJob(job: string): Promise<void>;
  /** ファイルマネージャーとしての起動で渡されたフォルダを、画面のパスで受け取る */
  takeLaunchDirs(): Promise<string[]>;
  /** このフォルダ（か、その上のフォルダ）のうち、`.git` があるいちばん近いもの（git リポジトリの根）。無ければ null（Android も null） */
  gitRoot(dir: string): Promise<string | null>;
  /** インデックスに入れないものの既定（Android は空） */
  dirIndexDefaults(): Promise<string[]>;
  /** 利用者が変えた、入れないものの一覧。null なら既定（Android は null） */
  dirIndexIgnore(): Promise<string[] | null>;
  /** 利用者が変えた一覧を、このデバイスに保存する（null: 既定。Android は何もしない） */
  dirIndexSave(ignore: string[] | null): Promise<void>;
  /** インデックスに入れないものを決める。rebuild が真なら、すぐ裏で作り直す（Android は何もしない） */
  dirIndexConfigure(ignore: string[], rebuild: boolean): Promise<void>;
  /** インデックスの状態（Android は null） */
  dirIndexStatus(): Promise<{ building: boolean; count: number } | null>;
  /** Windows の NTFS 索引サービス（Windows 以外は null） */
  ntfsService: NtfsService | null;
  /** Screen path → absolute OS path, for operations and other apps. Empty for the top of Windows (the drive list) */
  osPath(path: string): string;
  /** The path to show and to copy: `osPath`, but a WSL path is `\\wsl.localhost\…` */
  shownPath(path: string): string;
  fromOsPath(abs: string): string;
  isMissing(e: unknown): boolean;
  /** 置き場所の仕様（ゴミ箱の有無・戻す）。trash が偽の置き場所（Android の SD カードなど）は「完全に削除」だけ */
  caps: { restore: boolean; trash: boolean };
};

/** 既定のアプリで開くための、項目の URL（画面の <a href> に入る） */
const OPEN_SCHEME = 'fixplor-open:';
export function openHref(path: string): string {
  return OPEN_SCHEME + encodeURIComponent(path);
}
export function pathOfOpenHref(url: string): string | null {
  if (!url.startsWith(OPEN_SCHEME)) return null;
  try {
    return decodeURIComponent(url.slice(OPEN_SCHEME.length));
  } catch {
    return null;
  }
}

export function windowsVariablePath(text: string, vars: Readonly<Record<string, string>>): string | null {
  const match = /^%([a-z][a-z0-9_()]*)%([\\/].*)?$/i.exec(text.trim());
  if (!match) return null;
  const name = match[1].toUpperCase();
  if (!Object.hasOwn(vars, name)) return null;
  return textToPath(`${vars[name]}${match[2] ?? ''}`, true);
}

/**
 * Android: 打った実際のパス（/storage/…・/sdcard/…）を、保存領域と、その中の画面のパスに分ける。保存領域の下でなければ null
 * （先頭が `/` でない文字は、置き場所の中のパスとして読む）
 */
export function androidStoragePath(text: string): { volume: string; dir: string } | null {
  if (!text.trim().startsWith('/')) return null;
  const path = textToPath(text).replace(/^(?:sdcard|storage\/self\/primary)(?=$|\/)/, 'storage/emulated/0');
  const found = /^storage\/(emulated\/0|(?!(?:emulated|self)(?:$|\/))[^/]+)(?:$|\/(.*)$)/.exec(path);
  return found ? { volume: `/storage/${found[1]}`, dir: found[2] ?? '' } : null;
}

type TypedJump = { paths: string[]; complete?: { parent: string; prefix: string } };

/** A WSL path typed into the jump box (`\\wsl.localhost\Ubuntu\…`, `\\wsl$\…`, or with `/`), with completion of the last name */
export function windowsWslJump(raw: string): TypedJump | null {
  const text = raw.trim();
  // Without a distribution name there is no folder to open: these words are searched like any others
  if (!/^[\\/]{2}(?:wsl\$|wsl\.localhost)[\\/]+[^\\/]/i.test(text)) return null;
  const path = wslPath(textToPath(text, true));
  // A trailing separator, `.` or `..` names the folder itself. Otherwise the last name can be completed
  // (a distribution is completed from the drive list, where its name is the whole `\\wsl$\<distro>`)
  if (/[\\/]\.{0,2}$/.test(text)) return { paths: [path] };
  return { paths: [path], complete: { parent: parentOf(path), prefix: baseName(path).toLowerCase() } };
}

export function windowsVariableJump(raw: string, vars: Readonly<Record<string, string>>): TypedJump | null {
  const text = raw.trim();
  const exact = windowsVariablePath(text, vars);
  if (exact !== null) {
    const slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
    const tail = text.slice(slash + 1);
    if (slash >= 0 && tail && tail !== '.' && tail !== '..') {
      const parent = windowsVariablePath(text.slice(0, slash + 1), vars);
      if (parent !== null) return { paths: [exact], complete: { parent, prefix: tail.toLowerCase() } };
    }
    return { paths: [exact] };
  }
  const partial = /^%([a-z][a-z0-9_()]*)?$/i.exec(text);
  if (!partial) return null;
  const prefix = (partial[1] ?? '').toUpperCase();
  const names = Object.keys(vars).filter((name) => name.startsWith(prefix)).sort();
  const paths = new Map<string, string>();
  for (const name of names) {
    const path = textToPath(vars[name], true);
    if (!paths.has(path.toLowerCase())) paths.set(path.toLowerCase(), path);
  }
  return paths.size ? { paths: [...paths.values()] } : null;
}

export async function createLocalFs(options: LocalOptions = {}): Promise<LocalFs> {
  const call = options.call ?? tauriCall;
  const showHidden = options.showHidden ?? (() => false);
  const makeChannel = async <T>(): Promise<{ onmessage: (payload: T) => void }> => {
    if (options.newChannel) return (await options.newChannel()) as unknown as { onmessage: (payload: T) => void };
    const { Channel } = await import('@tauri-apps/api/core');
    return new Channel<T>();
  };
  let searchSeq = 0;
  const rust = runner(call);
  // A failed command names OS paths: WSL ones are written as the screen shows them
  const run: Call = async <T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>): Promise<T> => {
    try {
      return await rust<T>(cmd, args, headers);
    } catch (e) {
      const { code, message } = toFsError(e);
      throw new FsError(code, wslInText(message));
    }
  };
  const startOs = await run<string>('fs_start_dir');
  const android = isAndroid();
  const windows = !android && isWindowsPath(startOs);
  const vars = windows ? ((await run<Record<string, string> | null>('fs_path_variables').catch(() => null)) ?? {}) : {};
  const variablePath = (text: string): string | null => windowsVariablePath(text, vars);
  /** Windows path field. WSL can be typed as `\\wsl$`, `\\wsl.localhost` or with `/`; inside a distribution, `/home/…` is in that distribution */
  const typedPath = (text: string, cwd: string): string => {
    const trimmed = text.trim();
    // Enter on the text as shown stays in the folder (a saved `\\wsl.localhost` folder keeps its path)
    if (trimmed === wslText(cwd)) return cwd;
    const root = wslRoot(cwd);
    if (root && /^[\\/](?![\\/]|[A-Za-z]:)/.test(trimmed)) return [root, textToPath(trimmed)].filter((s) => s !== '').join('/');
    return wslPath(variablePath(text) ?? resolveTypedPath(text, cwd, fromOs(startOs), true));
  };
  const base = options.volume ?? ANDROID_ROOT;
  /** ゴミ箱があるのは内部ストレージだけ。SD カードは削除＝完全に消す（隠れたゴミ箱を作らない） */
  const internal = android && base === ANDROID_ROOT;
  const inOsTrash = (path: string): boolean => !android && (path === OS_TRASH_DIR || path.startsWith(OS_TRASH_DIR + '/'));
  /** 画面のパス → OS のパス。OS のゴミ箱の中は null（書き込みを実体へ届かせない。読むときは readPath） */
  const toOsPath = (path: string): string | null => (inOsTrash(path) ? null : android ? (path === '' ? base : `${base}/${path}`) : toOs(path, windows));
  /** パスとして見せる文字 */
  const shownPath = (path: string): string => (inOsTrash(path) ? path : (windows ? wslText(path) : null) ?? toOsPath(path) ?? '');
  /** OS のパス → 画面のパス。Android で根の外は null */
  const relOf = (abs: string): string | null => {
    if (!android) return fromOs(abs);
    if (abs === base) return '';
    return abs.startsWith(base + '/') ? abs.slice(base.length + 1) : null;
  };

  /** Rust の探索の結果を画面の形に直す（見つけたフォルダは OS のパス → 画面のパス。この置き場所の外は捨てる） */
  const foundOf = (hits: RawHit[]): JumpFound[] =>
    hits.flatMap((h): JumpFound[] => {
      if (h.path === '') return [{ key: h.key, dir: null, score: h.score }];
      const dir = relOf(h.path);
      return dir === null ? [] : [{ key: '', dir, ...(h.file ? { file: true } : {}), score: h.score }];
    });

  /** OS のパス（無い場所なら、この操作はできない） */
  const os = (path: string): string => {
    const abs = toOsPath(path);
    if (abs === null) throw new FsError('unsupported', inOsTrash(path) ? 'ゴミ箱の中では、この操作はできません' : 'ドライブを開いてください');
    return abs;
  };
  const entry = (raw: FsEntry): Entry => {
    const path = relOf(raw.path) ?? raw.path;
    return {
      name: path.slice(path.lastIndexOf('/') + 1),
      path,
      kind: raw.kind,
      size: raw.size ?? 0,
      modified: raw.modified ?? 0,
      ...(raw.created ? { created: raw.created } : {}),
      mime: null,
      // ショートカットは、リンク先がフォルダなら、フォルダのアイコンで見せる（押したときの動きは、ふつうのファイルのまま）
      ...(raw.linkKind === 'dir' ? { iconKind: 'dir' as const } : {}),
      ...(raw.linkKind ? { shortcut: true } : {}),
      ...(raw.symlink ? { symlink: true } : {}),
      ...(raw.broken ? { broken: true } : {}),
      ...(raw.hidden ? { hidden: true } : {}),
      ...(raw.onlineOnly ? { onlineOnly: true } : {}),
    };
  };
  const places = async (): Promise<FsPlace[]> =>
    (await run<FsPlace[]>('fs_places'))
      .map((p) => ({ ...p, path: relOf(p.path) }))
      .filter((p): p is FsPlace => p.path !== null);
  /** Android: 差した SD カード（/storage/<uuid>。内部ストレージと emulated・self は除く）。それぞれ、ゴミ箱のない置き場所として開く */
  const volumes = async (): Promise<FsPlace[]> => {
    if (!android || options.volume !== undefined) return [];
    return (await run<FsPlace[]>('fs_places')).filter((p) => p.kind === 'volume' && /^\/storage\/[^/]+$/.test(p.path) && !/^\/storage\/(emulated|self)$/.test(p.path));
  };

  /** 1 つの根の下を探す（Rust。見つけたものは batch ごとに届く）。中止されたら、Rust の検索も止める */
  const searchRoot = async (root: string, text: string, dirsOnly: boolean, on: { hits(entries: Entry[]): void; signal: AbortSignal }): Promise<SearchOutcome> => {
    if (on.signal.aborted) throw new FsError('aborted', '中止しました');
    const job = `search-${++searchSeq}`;
    const channel = await makeChannel<FsEntry[]>();
    channel.onmessage = (batch) => {
      if (!on.signal.aborted) on.hits(batch.map(entry));
    };
    const stop = (): void => void run<boolean>('fs_search_cancel', { job }).catch(() => {});
    on.signal.addEventListener('abort', stop, { once: true });
    try {
      return await run<SearchOutcome>('fs_search', { dir: root, text, showHidden: showHidden(), job, onHits: channel, ...(dirsOnly ? { dirsOnly: true } : {}) });
    } finally {
      on.signal.removeEventListener('abort', stop);
    }
  };

  type GrepRawHit = { entry: FsEntry; matches: { line: number; text: string }[]; more: boolean };
  const grepRoot = async (
    root: string,
    query: { text: string; caseSensitive?: boolean; useIgnore?: boolean },
    on: { hits(hits: { entry: Entry; matches: { line: number; text: string }[]; more: boolean }[]): void; signal: AbortSignal },
  ): Promise<SearchOutcome> => {
    if (on.signal.aborted) throw new FsError('aborted', '中止しました');
    const job = `grep-${++searchSeq}`;
    const channel = await makeChannel<GrepRawHit[]>();
    channel.onmessage = (batch) => {
      if (!on.signal.aborted) on.hits(batch.map((h) => ({ entry: entry(h.entry), matches: h.matches, more: h.more })));
    };
    const stop = (): void => void run<boolean>('fs_search_cancel', { job }).catch(() => {});
    on.signal.addEventListener('abort', stop, { once: true });
    try {
      return await run<SearchOutcome>('fs_grep', {
        dir: root,
        text: query.text,
        showHidden: showHidden(),
        caseSensitive: query.caseSensitive === true,
        useIgnore: query.useIgnore !== false,
        job,
        onHits: channel,
      });
    } finally {
      on.signal.removeEventListener('abort', stop);
    }
  };

  type TrashRaw = { id: string; original_path: string; kind: 'file' | 'dir'; size: number; deleted_at: number };
  // `name` はパスの最後の段（一覧は名前で項目を区別する）。見せる名前は、部品が original_path から出す
  const trashEntry = (dir: string, key: string, t: TrashRaw, original: string, text?: string): Entry => ({
    name: key,
    path: `${dir}/${key}`,
    kind: t.kind,
    size: t.size,
    modified: t.deleted_at,
    mime: null,
    trash: { kind: 'item', entry: { id: t.id, original_path: original, kind: t.kind, size: t.size, deleted_at: t.deleted_at, ...(text ? { original_text: text } : {}) } },
  });
  const trashItems = async (): Promise<Entry[]> =>
    (await run<TrashRaw[]>('fs_trash_list', { volume: ANDROID_ROOT })).map((t) => trashEntry(TRASH_DIR, t.id, t, relOf(t.original_path) ?? t.original_path));
  /** ゴミ箱の中（1 件の中のフォルダ・ファイル）。読む・コピーだけ（書き込みは部品が止める） */
  const trashInside = async (path: string): Promise<Entry[]> => {
    const id = path.split('/')[1] ?? '';
    const all = await run<FsEntry[]>('fs_list', { path: os(path) });
    return (showHidden() ? all : all.filter((e) => !e.hidden)).map((raw) => ({ ...entry(raw), trash: { kind: 'descendant' as const, id } }));
  };

  // ---- デスクトップ: OS のゴミ箱 ----
  const OS_TRASH_ROOT: Entry = { name: OS_TRASH_DIR, path: OS_TRASH_DIR, kind: 'dir', size: 0, modified: 0, mime: null, trash: { kind: 'root' } };
  type OsTrashRaw = TrashRaw & { data: string };
  // A segment of the screen path stands for one item: the name it had, numbered when taken. It is never given to another
  // item while this window lives, so that a selection and a cut keep pointing at the same one
  const keyOfId = new Map<string, string>();
  const takenKeys = new Set<string>();
  const nextNumber = new Map<string, number>();
  const keyFor = (id: string, name: string): string => {
    let key = keyOfId.get(id);
    if (key === undefined) {
      let n = nextNumber.get(name) ?? 2;
      key = name;
      while (takenKeys.has(key)) key = `${name} (${n++})`;
      nextNumber.set(name, n);
      takenKeys.add(key);
      keyOfId.set(id, key);
    }
    return key;
  };
  /** The items listed so far. One that has left the trash stays here: what reads it then finds nothing */
  const held = new Map<string, { id: string; data: string; original: string }>();
  const osTrashItems = async (): Promise<Entry[]> => {
    const raw = await run<OsTrashRaw[]>('fs_os_trash_list');
    const out = new Array<Entry>(raw.length);
    // Oldest first, so that a new item does not take the plain name of an older one
    for (let i = raw.length - 1; i >= 0; i--) {
      const t = raw[i];
      const original = relOf(t.original_path) ?? t.original_path;
      const key = keyFor(t.id, original.slice(original.lastIndexOf('/') + 1));
      held.set(key, { id: t.id, data: t.data, original });
      out[i] = trashEntry(OS_TRASH_DIR, key, t, original, shownPath(original));
    }
    return out;
  };
  /** Where a path in the trash is on disk. Null until it was listed */
  const trashData = (path: string): string | null => {
    const [, key, ...rest] = path.split('/');
    const item = held.get(key);
    return item ? [item.data, ...rest].join(windows ? '\\' : '/') : null;
  };
  /** The OS path for an operation that only reads */
  const readPath = (path: string): string => {
    if (!inOsTrash(path)) return os(path);
    const abs = trashData(path);
    if (abs === null) throw new FsError('not_found', '見つかりません');
    return abs;
  };
  const osTrashList = async (path: string, everything: boolean): Promise<Entry[]> => {
    if (path === OS_TRASH_DIR) return osTrashItems();
    // A window that opens inside an item (a saved tab) has not listed the trash yet
    if (trashData(path) === null) await osTrashItems();
    const all = await run<FsEntry[]>('fs_list', { path: readPath(path) });
    const id = held.get(path.split('/')[1])!.id;
    return (everything || showHidden() ? all : all.filter((e) => !e.hidden)).map((raw) => {
      const e = entry(raw);
      return { ...e, path: `${path}/${e.name}`, trash: { kind: 'descendant' as const, id } };
    });
  };
  /** Cut items that were pasted back where they were (screen path in the trash → that place), for undo */
  const pastedBack = new Map<string, string>();

  /** Windows: drives without a Recycle Bin (`Z:\`; network drives, USB sticks). Items there would be deleted for good */
  let noTrashDrives: string[] | null = null;
  const refreshDrives = async (): Promise<void> => {
    if (!windows) return;
    const drives = await run<string[] | null>('fs_drives_without_trash').catch(() => null);
    noTrashDrives = Array.isArray(drives) ? drives.map((d) => d.toLowerCase()) : null;
  };
  await refreshDrives();

  /** Runs a move or copy that can be stopped (Rust removes what it had written, and the source stays) */
  const stoppable = <T>(cmd: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<T> => {
    if (!signal) return run<T>(cmd, args);
    const job = `transfer-${++searchSeq}`;
    return runCancellable(signal, () => run<boolean>('fs_search_cancel', { job }), () => run<T>(cmd, { ...args, job }));
  };
  type BatchRaw = { entry?: FsEntry; error?: string; code?: string };
  const many = async (cmd: string, pairs: readonly { from: string; to: string; overwrite?: boolean }[], source: (path: string) => string, signal: AbortSignal | undefined): Promise<{ entry?: Entry; error?: string; code?: string }[]> => {
    if (pairs.length === 0) return [];
    const res = await stoppable<BatchRaw[]>(cmd, { pairs: pairs.map((p) => ({ from: source(p.from), to: os(p.to), overwrite: p.overwrite === true })) }, signal);
    return res.map((r) => (r.entry ? { entry: entry(r.entry) } : { error: r.error && wslInText(r.error), ...(r.code ? { code: r.code } : {}) }));
  };
  const writeFile = async (path: string, body: Blob | ArrayBuffer | string, createOnly: boolean): Promise<Entry> => {
    const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(body instanceof Blob ? await body.arrayBuffer() : body);
    return entry(await run<FsEntry>('fs_write', bytes, { 'x-path': encodeURIComponent(os(path)), ...(createOnly ? { 'x-create': '1' } : {}) }));
  };
  /** A drive may have been connected after the start. Once the trash refuses it, `trashable` knows */
  const learnNoTrash = async (e: unknown): Promise<never> => {
    if (e instanceof FsError && e.code === 'no_trash') await refreshDrives();
    throw e;
  };

  /** A cut item of the trash goes back only to where it was (a restore). Undoing that paste moves it to the trash again */
  const moveTrash = async (from: string, to: string): Promise<Entry> => {
    if (inOsTrash(from)) {
      if (trashData(from) === null) await osTrashItems();
      const item = held.get(from.slice(OS_TRASH_DIR.length + 1));
      if (!item) throw new FsError('not_found', '見つかりません');
      if (item.original !== to) throw new FsError('unsupported', 'ゴミ箱の項目は「元に戻す」で戻してください');
      const restored = await api.restore(item.id);
      pastedBack.set(from, to);
      return restored;
    }
    if (pastedBack.get(to) !== from) throw new FsError('unsupported', 'ゴミ箱の中には書き込めません');
    const { id } = await api.trash(from);
    const key = to.slice(OS_TRASH_DIR.length + 1);
    // The same item is in the trash again: it keeps its path, so that redo finds it
    if (id) keyOfId.set(id, key);
    held.delete(key);
    pastedBack.delete(to);
    return { name: key, path: to, kind: 'file', size: 0, modified: Date.now(), mime: null };
  };

  const api: ExplorerApi = {
    // 更新のために途中で終わっても、取り込みの途中のフォルダを完成したものに見せない
    stageFolders: true,
    // Android's storage takes names as text
    nameForm: windows ? 'utf16' : android ? 'text' : 'bytes',
    ...(windows ? {
      moveStreams: async (path: string) => run<number[] | null>('fs_move_streams', { path: readPath(path) }),
      putZone: (path: string, data: number[]) => run<void>('fs_put_zone', { path: os(path), data }),
    } : {}),
    /** サブフォルダも探す（Rust が、浅いほうから。上限で止めたら partial に理由）。Windows のいちばん上は、ドライブを 1 つずつ */
    async grep(query, on) {
      if (inOsTrash(query.dir)) throw new FsError('unsupported', 'ゴミ箱の中では、この操作はできません');
      const abs = toOsPath(query.dir);
      const roots = abs === null ? (await run<FsPlace[]>('fs_places')).filter((p) => p.kind === 'volume' && !p.path.startsWith('\\\\')).map((p) => p.path) : [abs];
      let partial: SearchOutcome['partial'] = null;
      for (const root of roots) {
        const out = await grepRoot(root, query, on);
        partial ??= out.partial;
        if (out.partial === 'hits') break;
      }
      return { partial };
    },
    grepLines(query, skip, take, signal) {
      const job = `grep-${++searchSeq}`;
      const args = { path: os(query.path), text: query.text, caseSensitive: query.caseSensitive === true, skip, take, job };
      return runCancellable(signal, () => run<boolean>('fs_search_cancel', { job }), () => run<{ line: number; text: string }[]>('fs_grep_lines', args));
    },
    async search(query, on) {
      // The trash is searched by the names it shows, in the folder that is open
      if (inOsTrash(query.dir)) {
        const word = query.text.toLowerCase();
        const shown = (await osTrashList(query.dir, false)).map((e) => (e.trash?.kind === 'item' ? { ...e, name: baseName(e.trash.entry.original_path) } : e));
        if (!on.signal.aborted) on.hits(shown.filter((e) => e.name.toLowerCase().includes(word) && (query.dirsOnly !== true || e.kind === 'dir')));
        return { partial: null };
      }
      const abs = toOsPath(query.dir);
      // 全ドライブを探す。WSL（\\wsl$\…）は、ディストリを起動してしまううえ遅いので、入れない（開いて探すときは、その中を探す）
      const roots = abs === null ? (await run<FsPlace[]>('fs_places')).filter((p) => p.kind === 'volume' && !p.path.startsWith('\\\\')).map((p) => p.path) : [abs];
      let partial: SearchOutcome['partial'] = null;
      for (const root of roots) {
        const out = await searchRoot(root, query.text, query.dirsOnly === true, on);
        partial ??= out.partial;
        // 件数の上限は、ドライブをまたいで数えない（画面が上限で止める）。時間・数の上限は、残りのドライブも同じ条件で探す
        if (out.partial === 'hits') break;
      }
      return { partial };
    },
    async list(path) {
      if (internal && path === TRASH_DIR) return trashItems();
      if (internal && path.startsWith(TRASH_DIR + '/')) return trashInside(path);
      if (inOsTrash(path)) return osTrashList(path, false);
      const abs = toOsPath(path);
      if (abs === null) {
        await refreshDrives();
        const drives = (await places()).filter((p) => p.kind === 'volume').map((p) => p.path);
        const shares = (options.networkRoots?.() ?? []).map(fromOs).filter((s) => !drives.includes(s));
        const listed = [...drives, ...shares].map((path): Entry => {
          const label = wslText(path);
          return { name: path, path, kind: 'dir', size: 0, modified: 0, mime: null, ...(label ? { label } : {}) };
        });
        return [...listed, OS_TRASH_ROOT];
      }
      const all = await run<FsEntry[]>('fs_list', { path: abs });
      const shown = (showHidden() ? all : all.filter((e) => !e.hidden)).map(entry);
      // Android のいちばん上に、ゴミ箱の印（仮想のフォルダ。実体は隠しフォルダ）
      if (internal && path === '') shown.push({ name: TRASH_DIR, path: TRASH_DIR, kind: 'dir', size: 0, modified: 0, mime: null, trash: { kind: 'root' } });
      // デスクトップ（Windows のいちばん上は、上で出す）
      if (!android && path === '') shown.push(OS_TRASH_ROOT);
      return shown;
    },
    // 置き場所をまたぐ貼り付け用。隠しファイルも含めて並べる（フォルダごと移すとき、隠しファイルを置き去りにしない）
    async listAll(path) {
      if (inOsTrash(path)) return osTrashList(path, true);
      const abs = toOsPath(path);
      if (abs === null || (internal && (path === TRASH_DIR || path.startsWith(TRASH_DIR + '/')))) return api.list(path);
      return (await run<FsEntry[]>('fs_list', { path: abs })).map(entry);
    },
    async stat(path) {
      if (internal && (path === TRASH_DIR || path.startsWith(TRASH_DIR + '/'))) throw new FsError('unsupported', 'ゴミ箱の中は、一覧から読んでください');
      if (inOsTrash(path)) {
        if (path === OS_TRASH_DIR) return OS_TRASH_ROOT;
        const found = (await osTrashList(parentOf(path), true)).find((e) => e.path === path);
        if (!found) throw new FsError('not_found', '見つかりません');
        return found;
      }
      return entry(await run<FsEntry>('fs_stat', { path: os(path) }));
    },
    write: (path, body) => writeFile(path, body, false),
    mkdir: async (path) => entry(await run<FsEntry>('fs_mkdir', { path: os(path) })),
    async trash(path) {
      // 戻すときの印（デスクトップ: OS のゴミ箱の項目の id。Android: アプリの中のゴミ箱の id）。見つけられないときや、戻せない OS は空（元に戻す履歴には積まない）
      const id = await run<string | null | undefined>('fs_trash', { path: os(path) }).catch(learnNoTrash);
      return { id: id ?? '', original_path: path, kind: 'file', size: 0, deleted_at: Date.now() };
    },
    async trashMany(paths) {
      if (paths.length === 0) return [];
      if (paths.length === 1) return [await api.trash(paths[0])];
      const ids = await run<(string | null | undefined)[]>('fs_trash_many', { paths: paths.map(os) }).catch(learnNoTrash);
      const now = Date.now();
      return paths.map((path, i) => ({
        id: ids[i] ?? '',
        original_path: path,
        kind: 'file',
        size: 0,
        deleted_at: now,
      }));
    },
    // ゴミ箱を持たない置き場所（Android の SD カードなど）と WSL では、確認のうえ完全に削除する
    async remove(path) {
      await run<void>('fs_remove', { path: os(path) });
    },
    async removeEmpty(path, kind) {
      await run<void>('fs_remove', { path: os(path), expectKind: kind });
    },
    async removeMany(paths) {
      if (paths.length === 0) return [];
      const res = await run<{ error?: string }[]>('fs_remove_many', { paths: paths.map(os) });
      return res.map((r) => (r.error ? { ...r, error: wslInText(r.error) } : r));
    },
    home: () => (android ? '' : fromOs(startOs)),
    ...(windows ? { resolveInputPath: typedPath, displayPath: wslText } : {}),
    // Android: 画面のパスは保存領域の中の相対。見せる・打つのは、実際のパス
    ...(android
      ? {
          fullPath: (path: string) => (path === '' ? base : `${base}/${path}`),
          resolveInputPath: (text: string, cwd: string) => {
            const typed = androidStoragePath(text);
            return typed?.volume === base ? typed.dir : resolveTypedPath(text, cwd, '');
          },
          openTypedElsewhere: (text: string) => {
            const typed = androidStoragePath(text);
            return typed && typed.volume !== base && options.openElsewhere ? options.openElsewhere(typed.volume, typed.dir) : null;
          },
        }
      : {}),
    // アプリを選択して開く（Android は無い）
    ...(android
      ? {}
      : {
          openWith: {
            list: async (path: string) => {
              if (inOsTrash(path)) return null;
              const apps = await run<{ id: string; name: string; icon?: string }[] | null>('fs_open_with_list', { path: os(path) });
              return apps && apps.map((a) => ({ id: a.id, name: a.name, ...(a.icon ? { icon: convertFileSrc(a.icon) } : {}) }));
            },
            run: async (path: string, app: string | null) => run<void>('fs_open_with', { path: os(path), app }),
          },
        }),
    // 項目へのショートカットを同じフォルダに作る（Windows: .lnk、Linux: シンボリックリンク。Android は無い）
    ...(android ? {} : { createShortcut: async (path: string) => entry(await run<FsEntry>('fs_create_shortcut', { path: os(path) })) }),
    // フォルダへのショートカット（Windows の .lnk）のリンク先。フォルダでない・読めないときは null
    linkTarget: async (path) => {
      if (android || inOsTrash(path)) return null;
      const target = await run<string | null>('fs_link_dir', { path: os(path) });
      const dir = target ? relOf(target) : null;
      return dir === null ? null : wslPath(dir);
    },
    // Windows のネットワーク共有（\\ホスト\共有。SMB・WSL を含む）・ゴミ箱の無いドライブ（ネットワークドライブ・USB メモリ）と、Linux の GVFS（gio mount した共有）は OS のゴミ箱に入らず、そのまま消える
    trashable: (path) => {
      const abs = toOsPath(path) ?? '';
      return !((windows && (abs.startsWith('\\\\') || !noTrashDrives || noTrashDrives.includes(abs.slice(0, 3).toLowerCase()))) || (!windows && !android && /^\/run\/user\/\d+\/gvfs\//.test(abs)));
    },
    // 元の場所へ戻す（同名・親の無さは Rust が断る）。Android のアプリの中のゴミ箱と、デスクトップの OS のゴミ箱（Windows・Linux）で戻せる
    restore: async (id) => {
      if (!internal) {
        if (android || id === '') throw new FsError('unsupported', 'OS のゴミ箱から戻してください');
        const back = await run<string>('fs_os_trash_restore', { id });
        return entry(await run<FsEntry>('fs_stat', { path: back }));
      }
      const orig = await run<string>('fs_trash_restore', { volume: base, id });
      return entry(await run<FsEntry>('fs_stat', { path: orig }));
    },
    ...(!internal && !android
      ? {
          restoreMany: async (ids: string[]) => {
            if (ids.length === 0) return [];
            const res = await run<{ path?: string; error?: string }[]>('fs_os_trash_restore_many', { ids });
            // The reason has the name as it is on disk, quoted or after the sentence: show it as the list does
            return res.map((r) => (r.path !== undefined ? { path: relOf(r.path) ?? undefined } : { error: r.error?.replace(/「([^「」]*)」|(?<=^(?:元の場所に同じ名前があります|元のフォルダがありません|権限がありません): ).+$/s, (all: string, quoted?: string) => (quoted === undefined ? shownName(all) : `「${shownName(quoted)}」`)) }));
          },
        }
      : {}),
    purge: async (id) => {
      if (internal) await run<void>('fs_trash_purge', { volume: base, id });
      else if (android) throw new FsError('unsupported', 'OS のゴミ箱から削除してください');
      else await run<void>('fs_os_trash_purge', { id });
    },
    async size(path) {
      const s = await run<FsSize>('fs_size', { path: readPath(path) });
      return { size: s.size, files: s.files, dirs: s.dirs };
    },
    async sizeLive(paths, { progress, signal }) {
      const job = `size-${++searchSeq}`;
      const channel = await makeChannel<FsSize>();
      channel.onmessage = (s) => progress({ size: s.size, files: s.files, dirs: s.dirs });
      // The trash folder itself: what is in it
      const real: string[] = [];
      for (const path of paths) {
        if (path === OS_TRASH_DIR && !android) real.push(...(await run<OsTrashRaw[]>('fs_os_trash_list')).map((t) => t.data));
        else real.push(readPath(path));
      }
      const args = { paths: real, job, onProgress: channel };
      const s = await runCancellable(signal, () => run<boolean>('fs_search_cancel', { job }), () => run<FsSize>('fs_size_live', args));
      return { size: s.size, files: s.files, dirs: s.dirs };
    },
    async properties(path) {
      const props = await run<EntryProps>('fs_props', { path: readPath(path) });
      const target = props.linkTarget;
      if (!target) return props;
      // A link in WSL can name a Linux path: give it as the full path in the same distribution.
      // A shortcut anywhere can point into WSL
      const root = wslRoot(path);
      const shown = wslText(root && /^[\\/](?![\\/])/.test(target) ? `${root}${target}` : target);
      return shown ? { ...props, linkTarget: shown } : props;
    },
    async hash(path, { progress, signal }) {
      const job = `hash-${++searchSeq}`;
      const channel = await makeChannel<number>();
      channel.onmessage = progress;
      const args = { path: readPath(path), job, onProgress: channel };
      return await runCancellable(signal, () => run<boolean>('fs_search_cancel', { job }), () => run<string>('fs_hash', args));
    },
    // 一覧の「サイズ」の列用。巨大なフォルダ（ホーム・ドライブ全体など）で長く掛からないよう、調べる項目に上限を置く
    async folderSize(path) {
      const s = await run<FsSize>('fs_size', { path: readPath(path), limit: FOLDER_SIZE_LIMIT });
      return { size: s.size, partial: s.partial };
    },
    async move(from, to, overwrite, signal) {
      if (inOsTrash(from) || inOsTrash(to)) return moveTrash(from, to);
      return entry(await stoppable<FsEntry>('fs_move', { from: os(from), to: os(to), overwrite: overwrite === true }, signal));
    },
    async moveMany(pairs, signal) {
      if (!pairs.some((p) => inOsTrash(p.from) || inOsTrash(p.to))) return many('fs_move_many', pairs, os, signal);
      const out: { entry?: Entry; error?: string; code?: string }[] = [];
      for (const p of pairs) {
        out.push(await api.move(p.from, p.to, p.overwrite, signal).then(
          (moved) => ({ entry: moved }),
          (e: unknown) => { const { code, message } = toFsError(e); return { error: message, code }; },
        ));
      }
      return out;
    },
    copy: async (from, to, overwrite, signal) => entry(await stoppable<FsEntry>('fs_copy', { from: readPath(from), to: os(to), overwrite: overwrite === true }, signal)),
    copyLocalFile: async (fromAbs, toPath, overwrite) => entry(await run<FsEntry>('fs_copy', { from: fromAbs, to: os(toPath), overwrite })),
    copyMany: (pairs, signal) => many('fs_copy_many', pairs, readPath, signal),
    upload(path, file, onProgress, opts) {
      // デバイスの中の書き込みなので、途中の進み具合は出さない（終わったら 1）。途中では止められない
      const promise = writeFile(path, file, opts?.createOnly === true).then((e) => {
        onProgress?.(1);
        return e;
      });
      return { promise, abort: () => {} };
    },
    // 置き場所をまたぐ貼り付けで、ネットワークの置き場所が、中身を画面に通さずに読み書きする（SMB の putNative・getNative）
    nativePath: (path) => (inOsTrash(path) ? trashData(path) : toOsPath(path)),
    async compress(sources, destPath, format, on) {
      const job = `zip-${++searchSeq}`;
      const channel = await makeChannel<{ done: number; total: number }>();
      channel.onmessage = (p) => on?.progress(p.done, p.total);
      const stop = (): void => void run<boolean>('fs_search_cancel', { job }).catch(() => {});
      on?.signal?.addEventListener('abort', stop, { once: true });
      try {
        const raw = await run<FsEntry>('fs_archive_compress', {
          sources: sources.map(os),
          dest: os(destPath),
          format,
          job,
          onProgress: channel,
        });
        return entry(raw);
      } finally {
        on?.signal?.removeEventListener('abort', stop);
      }
    },
    async extract(archivePath, destParent, on) {
      const job = `unzip-${++searchSeq}`;
      const channel = await makeChannel<{ done: number; total: number }>();
      channel.onmessage = (p) => on?.progress(p.done, p.total);
      const stop = (): void => void run<boolean>('fs_search_cancel', { job }).catch(() => {});
      on?.signal?.addEventListener('abort', stop, { once: true });
      try {
        const raw = await run<FsEntry>('fs_archive_extract', {
          archive: os(archivePath),
          destParent: destParent === undefined ? null : os(destParent),
          job,
          onProgress: channel,
        });
        return entry(raw);
      } finally {
        on?.signal?.removeEventListener('abort', stop);
      }
    },
    exeIcon: android ? undefined : async (path) => run<string | null>('fs_exe_icon', { path: readPath(path) }),
  };

  const sources = createSources();
  // The asset protocol opens the text of its URL as it is, which for a name that is not UTF-8 is another file: Rust reads
  // those through its own scheme (`webdav/proxy.rs`)
  const rawUrl = (abs: string, e: Entry): string => `${convertFileSrc(`local/${encodeURIComponent('local:')}/${encodeURIComponent(abs)}`, PROXY_SCHEME)}?v=${e.modified}-${e.size}`;
  const asset = (e: Entry): string => {
    // An item that has left the trash has nothing to show (no error while the list is drawn)
    const abs = inOsTrash(e.path) ? (trashData(e.path) ?? '') : os(e.path);
    return sources.note(isEscaped(abs) ? rawUrl(abs, e) : convertFileSrc(abs), e.path);
  };
  const urls: EntryUrls = {
    href: (e) => openHref(e.path),
    readUrl: (e) => asset(e),
    // 縮小版は作らず、画像そのものを読む
    thumbUrl: (e) => (e.kind === 'file' && isImageName(e.name, e.mime) ? asset(e) : null),
    pdfSource: (e) => (e.kind === 'file' && isPdfName(e.name, e.mime) && e.size <= PDF_THUMB_MAX_BYTES ? { url: asset(e), key: `${e.path}:${e.modified}:${e.size}` } : null),
  };

  const rules: Rules = {
    specialDir: null,
    // 仮想のゴミ箱のフォルダ。Android はアプリの中のもの（SD カードには無い）、デスクトップは OS のゴミ箱
    trashDir: internal ? TRASH_DIR : android ? null : OS_TRASH_DIR,
    ...(android ? { pathText: (dir: string) => (dir === '' ? base : `${base}/${dir}`) } : {}),
    nameError(_dir, name) {
      const basic = basicNameError(name);
      if (basic) return basic;
      if (!windows) return null;
      if (/[\\:*?"<>|]/.test(name)) return '名前に \\ : * ? " < > | は使えません';
      if (name.endsWith('.') || name.endsWith(' ')) return '名前の末尾に . や空白は使えません';
      return null;
    },
  };

  return {
    api,
    urls,
    rules,
    sources,
    windows,
    variablePath,
    typedJump: (text) => (windows ? (windowsVariableJump(text, vars) ?? windowsWslJump(text)) : null),
    rankNameSearch: (words, items, anchors) => run<string[]>('fs_rank_name_search', { words, items, anchors }),
    start: android ? '' : fromOs(startOs),
    places,
    volumes,
    takeLaunchDirs: async () => {
      if (android) return [];
      const dirs = await run<string[]>('fs_launch_dirs').catch(() => []);
      return dirs.map(relOf).filter((dir) => dir !== null).map(wslPath);
    },
    async open(path) {
      if (inOsTrash(path)) throw new FsError('unsupported', 'ゴミ箱の中のファイルは開けません。元に戻してから開いてください');
      await run<void>('fs_open', { path: os(path) });
    },
    jumpSearch: async (req, job) => {
      const r = await run<RawJump>('fs_jump_search', { job, req });
      return { hits: foundOf(r.hits), more: r.more, index: r.index };
    },
    cancelJob: async (job) => {
      await run<boolean>('fs_search_cancel', { job }).catch(() => false);
    },
    gitRoot: async (dir) => {
      if (android) return null;
      let d = dir;
      for (let i = 0; i < 64 && d !== ''; i++) {
        try {
          await run<FsEntry>('fs_stat', { path: os(`${d}/.git`) });
          return d;
        } catch {
          // 無い（・読めない）なら、一つ上へ
        }
        const slash = d.lastIndexOf('/');
        if (slash < 0) break;
        d = d.slice(0, slash);
      }
      return null;
    },
    dirIndexDefaults: async () => (android ? [] : run<string[]>('fs_dir_index_defaults')),
    dirIndexIgnore: async () => (android ? null : run<string[] | null>('fs_dir_index_ignore')),
    dirIndexSave: async (ignore) => {
      if (!android) await run<void>('fs_dir_index_save', { ignore });
    },
    dirIndexConfigure: async (ignore, rebuild) => {
      if (!android) await run<void>('fs_dir_index_configure', { ignore, rebuild });
    },
    dirIndexStatus: async () => (android ? null : run<{ building: boolean; count: number }>('fs_dir_index_status')),
    ntfsService: windows ? { status: () => run('fs_ntfs_service_status'), run: (action) => run('fs_ntfs_service_run', { action }) } : null,
    osPath: (path) => toOsPath(path) ?? '',
    shownPath,
    fromOsPath: (abs) => relOf(abs) ?? abs,
    isMissing: (e) => e instanceof FsError && (e.code === 'not_found' || e.code === 'not_dir'),
    // OS のゴミ箱（デスクトップ。元に戻せる）。Android の SD カードは、隠れたゴミ箱を作らないため、ゴミ箱は無い扱い
    caps: { restore: internal || !android, trash: !android || internal },
  };
}
