import type { Component } from 'svelte';
import type { VideoSource } from '@3pino/viewer-kit-web/viewers/types';
import type { NameForm } from './names';

// 置き場所が持たない欄は null（または省く）にする。

export type EntryKind = 'file' | 'dir';

export type TrashEntry = {
  id: string;
  original_path: string;
  kind: EntryKind;
  size: number;
  deleted_at: number;
  trash_path?: string;
  /** 置き場所のパスの書き方が違うときの、元の場所の見せ方 */
  original_text?: string;
};

/** ゴミ箱の仮想のフォルダの中での位置（root: フォルダそのもの / item: 直下の 1 件 / descendant: その中身） */
export type TrashNode = { kind: 'root' } | { kind: 'item'; entry: TrashEntry } | { kind: 'descendant'; id: string };

/** 一覧の 1 行。`path` は置き場所のいちばん上からの相対パス（区切りは `/`。いちばん上は空文字） */
export type Entry = {
  name: string;
  /** A name to show instead of `name`, which stays the last segment of `path` (the top of a WSL distribution) */
  label?: string;
  path: string;
  kind: EntryKind;
  /** バイト数。フォルダは 0 */
  size: number;
  /** 更新時刻（UNIX 時刻のミリ秒）。分からなければ 0 */
  modified: number;
  /** 作成時刻（UNIX 時刻のミリ秒）。置き場所・OS が持たなければ省く */
  created?: number;
  mime: string | null;
  /** ゴミ箱の仮想のフォルダの中の項目だけ */
  trash?: TrashNode;
  /** 一覧のアイコンだけを、この種類で見せる（Windows のショートカット（.lnk）の、リンク先の種類）。押したときの動きは変わらない */
  iconKind?: EntryKind;
  /** ショートカット（Windows の .lnk）。名前の拡張子は出さず、種類はリンク先に合わせて「フォルダ」か「ファイル」 */
  shortcut?: boolean;
  /** シンボリックリンク（Linux）。開くときはリンク先の種類として扱う */
  symlink?: boolean;
  /** シンボリックリンクの先が無い（切れている） */
  broken?: boolean;
  /** 隠しファイル・隠しフォルダ（`.` で始まるものや OS の隠し属性） */
  hidden?: boolean;
  /** The content is not on this device (a Windows "online-only" cloud file): reading it downloads it */
  onlineOnly?: boolean;
};

/** 「アプリを選択して開く」で選べるアプリ（id は、開くときに渡す） */
export type OpenApp = { id: string; name: string; /** アイコンの URL（無ければ出さない） */ icon?: string };

export type Size = { size: number; files: number; dirs: number };

/** 取れないものは省く */
export type EntryProps = {
  /** OS の絶対パス */
  path?: string;
  /** ネットワーク上など（中身を勝手に読まないこと） */
  remote: boolean;
  accessed?: number;
  sizeOnDisk?: number;
  readonly?: boolean;
  hidden?: boolean;
  system?: boolean;
  linkTarget?: string;
  owner?: string;
  group?: string;
  mode?: string;
  /** 開くアプリの名前 */
  openWith?: string;
  /** ドライブ（マウント先）の根のときのみ */
  volume?: { total: number; free: number; fsType?: string };
};

export type UploadHandle = { promise: Promise<unknown>; abort: () => void };

/** The bytes carried so far by one call, and how many it has to carry */
export type ByteProgress = (done: number, total: number) => void;

/** What a place needs to read a file of another place by itself. Made by `serverRef`, read by `putFrom` */
export type ServerRef = Readonly<Record<string, string>>;

/**
 * パスは、いちばん上からの相対（`docs/a.txt`）。
 * 同名の扱い: write は黙って上書きする（確認するのは呼び出しの前）。move・copy は overwrite が真のときだけ、ファイルを置き換える。
 */
export interface ExplorerApi {
  /**
   * 外から取り込むフォルダ（他の置き場所からの貼り付け・OS からのドロップ）を一時の名前に書き、終わってから `move` で最後の名前にする。
   * アプリが途中で終わっても、途中のフォルダが完成したものに見えない。省くと、最初から最後の名前で作る
   */
  stageFolders?: boolean;
  /**
   * UTF-8 でない名前のうち、この置き場所がそのまま書けるもの（書けない名前は読める形にして書く。`names.ts` の `nameFor`）。
   * 省くと UTF-8 の名前だけ
   */
  nameForm?: NameForm;
  /** Check links and named streams before a cross-place move. Reject unsafe items, return an optional download marker. */
  moveStreams?(path: string): Promise<number[] | null>;
  /** Attach a download marker to a newly created item, never replacing an existing stream. */
  putZone?(path: string, data: number[]): Promise<void>;
  list(path: string): Promise<Entry[]>;
  /** 隠しファイルも含めた一覧（任意。省くと list） */
  listAll?(path: string): Promise<Entry[]>;
  /**
   * Reads one item (optional; without it the parent folder is listed). Rejects with code `not_found` when it does not exist.
   * `size` and `modified` must agree with what `list` reports: pasting and undo compare them before anything is deleted.
   */
  stat?(path: string): Promise<Entry>;
  write(path: string, body: Blob | ArrayBuffer | string): Promise<Entry>;
  mkdir(path: string): Promise<Entry>;
  /** ゴミ箱へ入れる。入った項目を返す（id は restore・purge に渡す） */
  trash(path: string): Promise<TrashEntry>;
  /** 複数の項目をまとめてゴミ箱へ入れる（任意。無ければ 1 件ずつ trash を呼ぶ） */
  trashMany?(paths: string[]): Promise<TrashEntry[]>;
  /** ゴミ箱から元の場所へ戻す（caps.restore が真のときだけ呼ぶ） */
  restore(id: string): Promise<Entry>;
  restoreMany?(ids: string[]): Promise<{ path?: string; error?: string }[]>;
  /** ゴミ箱の項目を完全に消す（caps.restore が真のときだけ呼ぶ） */
  purge(id: string): Promise<void>;
  /**
   * 完全に削除する（元に戻せない）。caps.trash が偽の置き場所と、trashable が偽を返す項目で使う。
   * 確認は、ここでは取らない
   */
  remove?(path: string): Promise<void>;
  /**
   * Removes one file, or one directory only when it is empty (never recursively).
   * Optional: used to ensure verified tree deletion never removes late additions.
   */
  removeEmpty?(path: string, kind: EntryKind): Promise<void>;
  removeMany?(paths: string[]): Promise<{ error?: string }[]>;
  /**
   * そのパスの項目を、ゴミ箱へ移せるか（任意。省くと移せる）。偽のとき（例: WSL の中は、OS のゴミ箱に入らず消えてしまう）は、
   * 部品は確認を取って、`remove` で完全に削除する（元に戻せない）。
   * `trash` may still reject with code `no_trash` (nothing was deleted) when the place only finds out later.
   */
  trashable?(path: string): boolean;
  /** 項目へのショートカットを同じフォルダに作り、作った項目を返す（任意。無ければ、操作を出さない） */
  createShortcut?(path: string): Promise<Entry>;
  /** 一覧の名前の後に出す短い状態（任意。無ければ null）。画面を描くたびに呼ぶので、変わる値は反応する状態（`$state`）から読む */
  entryMark?(path: string): string | null;
  /**
   * 「アプリを選択して開く」（任意。無ければ、その操作を出さない）。
   * list: 選べるアプリの一覧。null は、OS が選ぶ画面を出す環境（run を app = null で呼ぶ）。
   * run: そのアプリ（list の id）で開く。app が null なら、OS が選ぶ画面を出す
   */
  openWith?: {
    list(path: string): Promise<OpenApp[] | null>;
    run(path: string, app: string | null): Promise<void>;
  };
  /**
   * ショートカット（`iconKind` が `dir` のファイル。Windows の .lnk）のリンク先のフォルダ（任意）。
   * 解けない・フォルダでなければ null（ふつうのファイルとして開く）
   */
  linkTarget?(path: string): Promise<string | null>;
  /** ホームのフォルダのパス（任意。パス欄の `~` が指す。省くと `~` は解かない） */
  home?(): string;
  /** 置き場所固有の記法があるときだけ、入力欄の文字を画面のパスに直す */
  resolveInputPath?(text: string, cwd: string): string;
  /** The full path to show and copy, when the place writes this path in its own way (Windows WSL). Null or absent: the default form */
  displayPath?(path: string): string | null;
  /**
   * The real path of a screen path, for a place whose screen paths are not the OS paths (Android).
   * Unlike `displayPath`, names (crumbs, hints) stay as they are
   */
  fullPath?(path: string): string;
  /**
   * A path typed into the path field that is outside this place (another Android storage): the host opens it there.
   * Null when the text is for this place. Rejects when the folder cannot be opened
   */
  openTypedElsewhere?(text: string): Promise<void> | null;
  /** A place that supports `signal` stops counting and rejects. Others ignore it */
  size(path: string, signal?: AbortSignal): Promise<Size>;
  /**
   * 複数の項目の大きさを足して数える（任意）。途中の値を progress で渡し、signal で止まる。
   * 選んだファイルは files に入り、選んだフォルダ自身は dirs に数えない。省くと、size を 1 件ずつ呼ぶ
   */
  sizeLive?(paths: string[], on: { progress(s: Size): void; signal: AbortSignal }): Promise<Size>;
  /** 中身は読まず、すぐ返すこと（任意。省くと、詳細はボタンを押したときのみ読む） */
  properties?(path: string): Promise<EntryProps>;
  /** ファイルの SHA-256（任意）。読んだバイト数を progress で渡し、signal で止まる */
  hash?(path: string, on: { progress(bytes: number): void; signal: AbortSignal }): Promise<string>;
  /**
   * 一覧の「サイズ」の列に出す、フォルダの大きさ（任意。持たない置き場所は、フォルダの欄を空にする）。
   * 大きなフォルダで長く掛からないよう、数える量に上限を持つこと。上限で止めたら partial を真にする。
   */
  folderSize?(path: string): Promise<{ size: number; partial: boolean }>;
  /**
   * Moves an item. `signal` is optional support for cancelling: reject with code `aborted`, keep the source whole and leave nothing at `to`.
   * A place that ignores it finishes the running item. Code `partial` means the copy is complete but the source could not be removed
   * (or, for a cancelled one, that something of the unfinished copy could not be removed).
   * A place with `carriesBytes` tells `onBytes` how far it is, unless nothing has to be carried (a rename)
   */
  move(from: string, to: string, overwrite?: boolean, signal?: AbortSignal, onBytes?: ByteProgress): Promise<Entry>;
  /** 複数の移動をまとめて行う（任意）。`code` is the error code of a failed item (same names as `move`) */
  moveMany?(pairs: readonly { from: string; to: string; overwrite?: boolean }[], signal?: AbortSignal): Promise<{ entry?: Entry; error?: string; code?: string }[]>;
  /** Copies an item. `signal` and `onBytes` work as in `move` */
  copy(from: string, to: string, overwrite?: boolean, signal?: AbortSignal, onBytes?: ByteProgress): Promise<Entry>;
  /** `copy`, `move`, `copyLocalFile`, `putNative`, `getNative` and `putFrom` call their `onBytes` with the bytes they carry */
  carriesBytes?: boolean;
  /**
   * Only the calls that carry a file in or out of the place (`copyLocalFile`, `putNative`, `getNative`, `putFrom`) call
   * their `onBytes`. Items are not counted ahead for a copy inside the place, which could not show the count
   */
  carriesBytesAcross?: boolean;
  /** Copies a local OS file (outside this place's root, e.g. Android DnD cache) to `path`. */
  copyLocalFile?(
    fromAbs: string,
    toPath: string,
    overwrite: boolean,
    opts?: { signal?: AbortSignal; onProgress?: (ratio: number) => void; onBytes?: ByteProgress },
  ): Promise<Entry>;
  copyMany?(pairs: readonly { from: string; to: string; overwrite?: boolean }[], signal?: AbortSignal): Promise<{ entry?: Entry; error?: string; code?: string }[]>;
  /** この置き場所の中の移動・コピーを、同時にいくつまで送ってよいか（任意。省くと 1。moveMany・copyMany があれば、そちらを使う） */
  transferConcurrency?: number;
  /** Sends a file. With `createOnly`, a place that can must fail with code `exists` instead of replacing an item that appeared meanwhile */
  upload(path: string, file: Blob, onProgress?: (ratio: number) => void, options?: { createOnly?: boolean }): UploadHandle;
  /** このデバイスの中の、OS のパス（任意。デバイスの外・解けないときは null） */
  nativePath?(path: string): string | null;
  /**
   * この置き場所では扱えない項目なら、その理由（任意。扱えるなら null）。
   * 中身を URL で読む前に理由を出すためのもの（URL の失敗からは理由が分からない）
   */
  refusal?(path: string): string | null;
  /** このデバイスの OS のパス（相手の nativePath の戻り値）にあるファイルを、path に新しく書く（任意。同名があれば失敗） */
  putNative?(path: string, native: string, signal?: AbortSignal, onBytes?: ByteProgress): Promise<Entry>;
  /** path のファイルを、このデバイスの OS のパス（相手の nativePath の戻り値）へ新しく受け取る（任意。同名があれば失敗） */
  getNative?(path: string, native: string, signal?: AbortSignal, onBytes?: ByteProgress): Promise<void>;
  /** This file, for a place that can read it itself (`putFrom`). Null when it cannot be read that way */
  serverRef?(path: string): ServerRef | null;
  /** Copies a file of another place (its `serverRef`) to `path`, which must not exist, without passing the screen */
  putFrom?(path: string, source: ServerRef, signal?: AbortSignal, onBytes?: ByteProgress): Promise<Entry>;
  /**
   * フォルダの中（サブフォルダも）から、名前に文字を含む項目を探す（任意。持たない置き場所は、サブフォルダの検索を出さない）。
   * 見つけたものは hits で少しずつ渡す（パスは、いちばん上からの相対。Entry は一覧と同じ形）。signal が中止されたら、速やかに止めて reject する。
   * 置き場所が、上限（件数・調べる数・深さ）を決める。上限で止めたときは、resolve で partial に理由を返す（黙って打ち切らない）。
   */
  search?(query: SearchQuery, on: { hits(entries: Entry[]): void; signal: AbortSignal }): Promise<SearchOutcome>;
  /** フォルダの中（サブフォルダも）から、ファイルの中身に文字を含む項目を探す（任意） */
  grep?(query: GrepQuery, on: { hits(hits: GrepHit[]): void; signal: AbortSignal }): Promise<SearchOutcome>;
  /** `grep` が `more` で続きありとした行を取り出す: `path` の一致する行を、`skip` 行を飛ばして `take` 行まで（任意） */
  grepLines?(query: { path: string; text: string; caseSensitive?: boolean }, skip: number, take: number, signal: AbortSignal): Promise<GrepMatch[]>;
  /** 複数のファイル・フォルダを圧縮する（zip / 7z。任意）。作った書庫の Entry を返す */
  compress?(sources: string[], destPath: string, format: ArchiveFormat, on?: { progress(done: number, total: number): void; signal?: AbortSignal }): Promise<Entry>;
  /** 書庫（zip / 7z）をスマートに解凍する（任意）。作ったフォルダの Entry を返す */
  extract?(archivePath: string, destParent?: string, on?: { progress(done: number, total: number): void; signal?: AbortSignal }): Promise<Entry>;
  /** アプリのファイル（exe・lnk・apk・AppImage・.desktop）のアイコンを data URL として取り出す（任意。取れなければ null） */
  appIcon?(path: string): Promise<string | null>;
}

export type ArchiveFormat = 'zip' | '7z';

export type GrepQuery = { dir: string; text: string; caseSensitive?: boolean; useIgnore?: boolean };

export type GrepMatch = { line: number; text: string };
/** `more` は、`matches` の後にも一致する行がある（`grepLines` で取り出す） */
export type GrepHit = { entry: Entry; matches: GrepMatch[]; more?: boolean };

/** 検索の問い合わせ（text は、名前に含まれる文字。大文字小文字は区別しない。dir から下を探す） */
export type SearchQuery = { dir: string; text: string; dirsOnly?: boolean };

/**
 * 検索の結果。partial は、途中で止めた理由（null は、最後まで調べた）。
 * hits = 件数の上限／scan = 調べる数の上限／depth = 深さの上限／time = 時間の上限／stopped = 利用者が停止。
 */
export type SearchOutcome = { partial: null | 'hits' | 'scan' | 'depth' | 'time' | 'stopped' };

/** 検索で表示する件数の上限（置き場所の上限の目安。画面もこれを超えて並べない） */
export const SEARCH_MAX_HITS = 1000;

/**
 * 特別なフォルダの、利用者へ出す文（すべて省ける。省いたものは、置き場所を問わない一般の文）。
 * 特別なフォルダが無い置き場所（specialDir が null）では、root 以外は使われない。
 */
export type RuleTexts = {
  /** いちばん上の呼び名。「元の場所（○○の直下）」に使う（既定 'いちばん上'） */
  root?: string;
  /** 特別なフォルダそのものは動かせない・消せない、の理由 */
  reserved?: string;
  /** 特別なフォルダの中と外の間は移動できない、の理由 */
  crossMove?: string;
  /** 特別なフォルダの中にはフォルダを作れない、の理由 */
  noSubfolder?: string;
  /** 切り取りで、動かせない項目（特別なフォルダ・ゴミ箱のフォルダ）を除いたことの通知 */
  cutSkipped?: string;
};

export type Rules = {
  /**
   * 特別なフォルダ（いちばん上からの相対パス。例 `reserved`）。無ければ null。
   * 制約: フォルダそのものは動かせない・消せない／中にはファイルだけ（フォルダは作れない）／中と外の間は移動できない（コピーはできる）／
   * 中では、大文字・小文字だけが違う名前を同じ名前として扱う／中のファイルは上書きしない（同じ名前は止める）。
   */
  specialDir: string | null;
  /**
   * 仮想のゴミ箱のフォルダの名前（いちばん上の直下。例 `.trash`）。置き場所が一覧に印（Entry.trash）を入れて、その名前で見せるときだけ指す。
   * 無ければ（省く・null）仮想のゴミ箱は無い（どのフォルダも、ふつうのフォルダ）。
   */
  trashDir?: string | null;
  /** 名前の規則。使えるなら null、使えないなら理由 */
  nameError(dir: string, name: string): string | null;
  /** フォルダのパスを文に書くときの形（省くと画面のパス） */
  pathText?(dir: string): string;
  /** 省くと一般の文 */
  texts?: RuleTexts;
};

/** 操作の途中で key が変わったら、新しい置き場所へは書かない */
export type ScopeSource = {
  /** いまの置き場所の見分け（同じ文字列なら同じ置き場所） */
  key(): string;
  /** 変わったときに呼ぶ。戻り値で外す */
  onChange(cb: () => void): () => void;
};

export type EntryUrls = {
  /** 開く・保存するときの URL */
  href(e: Entry): string;
  /** 読む元の URL（thumb は縮小版があればそれ） */
  readUrl(e: Entry, thumb?: boolean): string;
  /** 並べ目（グリッド）の小さい画像。画像でなければ null。side is the longer edge wanted, in device pixels */
  thumbUrl(e: Entry, side?: number): string | null;
  /** What to show when the small image of `thumbUrl` cannot be made. Left out, the icon is shown */
  thumbFallback?(e: Entry): string | null;
  /** The source of a PDF's thumbnail; null when it is not a PDF or is too large. `thumb` is a picture of the first page
   * which is ready to show: when it cannot be read, `url` is drawn */
  pdfSource(e: Entry): { url: string; key: string; thumb?: string } | null;
  /** Files are read over the network: what is read without being asked (video thumbnails) is kept small */
  remote?: boolean;
};

export type ConfirmOptions = { title: string; body?: string; okLabel: string; ngLabel?: string; danger?: boolean };
export type ToastKind = 'info' | 'error';
export type ToastAction = { label: string; run: () => void };

export type ViewerItem = { src: string; alt: string; downloadUrl: string; kind?: string };

export type ClipboardPeek = { text: boolean; image: boolean } | 'unknown';

/** OS からドロップされた 1 件（フォルダか、中身を読めるファイル）。rel はドロップした根からの相対パス */
export type OsDropEntry = { rel: string; dir: true } | { rel: string; dir: false; size: number; read: () => Promise<Blob>; nativePath?: string };
export type NativeDropEvent = { type: 'enter' | 'over' | 'drop' | 'leave'; paths: string[]; position: { x: number; y: number } | null; own?: boolean; dragId?: string };
export type OwnDropEvent = { dragId: string; position: { x: number; y: number } | null; moved?: boolean; rotated?: boolean };
/** outside: アプリの画面の外で指を離した */
export type DragEndEvent = { dragId: string; accepted: boolean; outside?: boolean };
export type OsDropEvent = { id: number | null; error?: string | null; position: { x: number; y: number } | null };

export interface ExplorerHost {
  toast(text: string, kind?: ToastKind, action?: ToastAction): unknown;
  confirm(opts: ConfirmOptions): Promise<boolean>;
  /** 「戻る」（Android の戻る・Alt+←）で先に呼ぶ処理を積む。戻り値で外す */
  addBack(run: () => void): () => void;
  /** 拡大表示で開く。gallery は前後に送るときの並び */
  openViewer(item: ViewerItem, gallery: () => ViewerItem[]): void;
  /** デスクトップの「開く」でも、表示できるファイルを本体の拡大表示に渡す */
  openViewableOnDesktop?: boolean;
  /** Prepare a native copy-only drag. Call begin just before handing off a held pointer. Return false on start failure so row visuals reset. */
  dragOut?: (
    entries: readonly Entry[],
    begin?: () => boolean,
    own?: {
      dragId: string;
      dragImage?: { width: number; height: number; hotX: number; hotY: number; scale: number; rgbaBase64: string };
      cardMetrics?: { textSize: number; iconSize: number; fontFamily?: string; fontWeight?: string };
    },
  ) => void | boolean | Promise<boolean>;
  dragOutFilesOnly?: boolean;
  /** アプリのファイルを、ファイルごとのアイコンで表示するか（任意。省くと表示しない）。読むたびに今の設定を返す */
  appIcons?: () => boolean;
  viewerKind(name: string, mime?: string | null): string | null;
  /** プレビュー（Space など）で開ける種類。省くと viewerKind を使う */
  previewKind?: (name: string, mime?: string | null) => string | null;
  /** タッチの画面では、押して開くファイルも、プレビューと同じ表（previewKind と、名前で決まらないファイルは中身）で拡大表示に開く */
  previewOnTap?: boolean;
  isImage(name: string, mime?: string | null): boolean;
  errorText(e: unknown): string;
  log(level: 'info' | 'warn' | 'error', text: string): void;
  /**
   * PC で項目のドラッグが始まった（不具合の調査用の記録。名前やパスは渡さない）。'os' は他のアプリへ渡せるドラッグ、'page' はアプリの中だけのドラッグ。
   * from: 押した場所（1 = 名前の文字・アイコン、2 = それ以外の項目の上。名前の入力欄を開いていた項目は +10）
   */
  dragTrace?: (kind: 'os' | 'page', from: number) => void;
  platform: {
    isTauri(): boolean;
    /** 'windows'・'linux'・'android' など（分からなければ空文字） */
    osName(): string;
    isLinuxDesktop(): boolean;
  };
  clipboard: {
    copyText(text: string): Promise<boolean>;
    peek(): Promise<ClipboardPeek>;
    readText(): Promise<string | null>;
    readImage(): Promise<File | null>;
    /** Linux の WebView で、paste の画像が取れないときの読み方 */
    readNativeImage(): Promise<File | null>;
    textName(): string;
    /**
     * コピー・切り取りした項目を、OS のクリップボードにファイルとして書く（任意。省くと、アプリの中のバッファだけ）。
     */
    files?: {
      /** 書く。token は、書いたものの印（貼り付けのとき、まだ自分が書いたままかを確認する）。書けたら true（書けなかったら false） */
      write(paths: string[], op: 'copy' | 'move', token: string): Promise<boolean>;
      /** クリップボードにある、このアプリが書いた印。無ければ（他でコピーし直した・空になった）null */
      token(): Promise<string | null>;
    };
  };
  download: {
    file(req: { url: string; name: string }): Promise<void>;
    /** `file` を呼ぶボタンの名前（無ければ「ダウンロード」） */
    label?: string;
    /** リンクの押しを、保存の処理に差し替える（差し替えたら true） */
    intercept(ev: MouseEvent, req: { url: string; name: string }): boolean;
  };
  osDrop: {
    /** True when entries are staged as native file paths (fail fast if destination lacks copyLocalFile/putNative). */
    nativePaths?: boolean;
    listenNative(handler: (ev: NativeDropEvent) => void): Promise<() => void>;
    listen(handler: (ev: OsDropEvent) => void): Promise<() => void>;
    listenOwnDrop?(handler: (ev: OwnDropEvent) => void): Promise<() => void>;
    listenDragEnd?(handler: (ev: DragEndEvent) => void): Promise<() => void>;
    entries(id: number): Promise<{ entries: OsDropEntry[]; skipped: string[] }>;
    release(id: number): Promise<void>;
    rootsOf(dt: DataTransfer | null | undefined): FileSystemEntry[];
    entriesFromRoots(roots: FileSystemEntry[]): Promise<OsDropEntry[]>;
  };
  /** プレビューの欄の動画の再生に使う URL の用意（任意。urls.readUrl がそのまま再生できない環境向け） */
  playableVideo?: VideoSource;
  /** 要る分のみ読み、signal で止まること（任意） */
  pdfInfo?(url: string, signal: AbortSignal): Promise<{ pages: number; title?: string }>;
  /** PDF のサムネイルを描く部品（無ければ、アイコンを出す） */
  PdfThumb?: Component<{ url: string; key: string; thumb?: string }>;
  /** ファイルのプロパティに出す操作。無ければ出さない */
  fileAction?: { label: string; icon: Component<{ size?: number; class?: string }>; run(entry: Entry, label: string): void };
}

export type DirState =
  | { kind: 'loading' }
  /** stale: 変わったので、読み直す必要がある（見せるのは古い一覧のまま。読み終えると入れ替わる） */
  | { kind: 'ok'; entries: Map<string, Entry>; stale?: true }
  | { kind: 'missing' }
  | { kind: 'error'; message: string; at: number };

/** フォルダの一覧の手元のキャッシュ（必要になったフォルダだけ読み、変わったら捨てる） */
export interface DirIndexLike {
  state(dir: string): DirState | undefined;
  ensure(dir: string): void;
  invalidate(changed: string): void;
  /** すべてのキャッシュを古いものにする。keep のフォルダだけは、一覧を見せたまま読み直す */
  invalidateAll?(keep: readonly string[]): void;
  /** The folder may have changed outside the app */
  refresh?(dir: string): void;
  /** While held (a name is being typed), `refresh` leaves the lists as they are */
  hold?(on: boolean): void;
  /** Keeps reading these folders again: their places tell of no change. Takes the place of those given before */
  follow?(dirs: readonly string[]): void;
}

/** 項目のアイコン。アイコンの部品か、共通の登録簿（@3pino/ui-kit-web/icons）の名前（lucide・アプリのロゴなど）か、画像の URL */
export type EntryIcon = Component<{ size?: number | string }> | { iconName: string } | { src: string };

/** 省いたものは、既定のまま */
export type EntryStyle = {
  icon?: EntryIcon;
  color?: string;
  /** 行全体の不透明度（0〜1） */
  opacity?: number;
};

/** 詳細の列の幅（px）。省いた列は既定の幅。名前の列は、残りの幅 */
export type ColumnWidths = Partial<Record<'name' | 'kind' | 'size' | 'modified' | 'created', number>>;

export type ViewStore = {
  /** 保存されている値（形は部品が確認する） */
  read(): unknown;
  write(map: Record<string, unknown>): void;
};

/** この一覧の状態は、（再読み込みのために）読み始める必要があるか。まだ無いか、変わって古くなったもの */
export function needsLoad(st: DirState | undefined): boolean {
  return st === undefined || (st.kind === 'ok' && st.stale === true);
}
