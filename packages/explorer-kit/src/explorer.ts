import { ExplorerBuffer } from './stores/buffer.svelte';
import { DirIndex } from './stores/dirIndex.svelte';
import { ExplorerNav } from './stores/nav.svelte';
import { ExplorerSearch } from './stores/search.svelte';
import { ExplorerSelection } from './stores/selection.svelte';
import { ExplorerView } from './stores/view.svelte';
import type { SortKey } from './listing';
import type { ForeignPaste } from './crossPlace';
import type { ViewMode } from './dirs';
import type { DirIndexLike, Entry, EntryUrls, ExplorerApi, ExplorerHost, Rules, ScopeSource, ViewStore } from './types';

/** できること（無い操作は出さない） */
export type ExplorerCaps = {
  /** ゴミ箱へ入れたものを、この部品から元へ戻せる（削除のあとの「取り消す」） */
  restore: boolean;
  /**
   * 削除がゴミ箱へ入れるものか（既定 true）。偽のときは、削除は完全な削除（元に戻せない）になり、
   * 部品は `api.remove` を呼び、確認の文も「完全に削除します。元に戻せません」にする（ゴミ箱の無い置き場所用。`remove` が要る）。
   */
  trash: boolean;
};

export type ExplorerLabels = {
  root: string;
  /** 外のファイルを取り込む操作の名前（例: 「アップロード」）。省くと、その操作を出さない */
  upload?: string;
  /** 置き場所を指す呼び名（切り替わって操作を止めたときの通知に使う。既定 '置き場所'。例: 「サーバー」） */
  scope?: string;
};

/** A place that a search of all places looks in */
export type SearchPlace = {
  id: string;
  name: string;
  /** The place on screen */
  current: boolean;
  /** Folders to search, as paths of the place */
  dirs: string[];
  /** Where the place is (a URL ending in `/`), when another place may show the same items: each is listed once */
  address?: string;
  /** Why it is left out (shown next to its name). Searched when absent */
  unavailable?: string;
  /** A folder of the place as a result names it, with the place's name */
  folderText(dir: string): string;
  /** The place's explorer: it searches, and its results are operated on through it. Call it from an event, not while drawing */
  explorer(): Explorer;
  /** Shows a folder of the place, with `select` selected */
  show(dir: string, select?: string): void;
};

/** エクスプローラー 1 つ分（置き場所・本体から借りる機能・状態） */
type RankNameSearch = (dir: string, text: string, entries: readonly Entry[], signal: AbortSignal) => Promise<readonly string[]>;

export type Explorer = {
  rankNameSearch?: RankNameSearch;
  api: ExplorerApi;
  urls: EntryUrls;
  rules: Rules;
  scope: ScopeSource;
  caps: ExplorerCaps;
  labels: ExplorerLabels;
  host: ExplorerHost;
  index: DirIndexLike;
  nav: ExplorerNav;
  buffer: ExplorerBuffer;
  selection: ExplorerSelection;
  view: ExplorerView;
  search: ExplorerSearch;
  /** 数えたフォルダのサイズのキャッシュ（タブを切り替えても、数え直さない） */
  folderSizeCache: FolderSizeCache;
  /** この並び替えの項目で、フォルダを先に並べるか */
  foldersFirst: (key: SortKey) => boolean;
  /** フォルダごとに、最後に選んだ項目（パス）。戻る・下へ入る・上がるとき、そこを選び直す（アプリを閉じるまで。保存はしない） */
  lastSelected: Map<string, string>;
  /**
   * 次にフォルダを移ったときに、一覧で選んでカーソルを置く項目のパス（親フォルダのビューが、押した項目を一覧で見せるために立てる）。
   * 移り先のフォルダ直下の項目で、一覧にあれば、上へ上がったときの「いたフォルダ」より優先する。使ったら空にする
   */
  revealRequest: string | null;
  /**
   * いまドラッグしている項目（このエクスプローラーの一覧から始めたもの）を、別のフォルダへ移す・コピーする。
   * 一覧の外のドロップ先（左の欄のブックマークなど）へ渡すための関数。ドラッグしていないときは、何もしない
   */
  dropDragged: ((destDir: string, op: 'move' | 'copy') => Promise<void>) | null;
  /** 他の置き場所でコピー・切り取りしたもの（いちばん新しいもの）。自分のバッファより新しければ、貼り付けはこれを運ぶ */
  foreign: () => ForeignPaste | null;
};

/** 数えたフォルダのサイズ（パス → 値と、そのときのフォルダの更新日時）。更新日時が同じなら、数え直さない */
export type FolderSizeCache = Map<string, { value: { size: number; partial: boolean }; modified: number }>;

export type ExplorerOptions = {
  api: ExplorerApi;
  urls: EntryUrls;
  rules: Rules;
  host: ExplorerHost;
  viewStore: ViewStore;
  /** The host's default view setting, for folders where no view was chosen (dirs.ts). Hosts without one leave it out. May read reactive state: the list follows it */
  defaultView?: () => ViewMode;
  caps?: Partial<ExplorerCaps>;
  labels: ExplorerLabels;
  /** 置き場所が変わるもの（接続先を切り替えられるサーバーなど）だけ渡す。省くと、変わらない置き場所 */
  scope?: ScopeSource;
  /** 一覧のキャッシュを本体が持っているとき（他の画面と共有する）。省くと、ここで作る */
  index?: DirIndexLike;
  /**
   * 切り取り・コピーのバッファ。同じ置き場所を、複数のエクスプローラー（タブ）で開くとき、それらで 1 つを共有するために渡す。
   * 省くと、ここで作る（そのエクスプローラーだけのもの）。置き場所が違うものとは共有しないこと（パスが別の置き場所のものになる）。
   */
  buffer?: ExplorerBuffer;
  /**
   * 数えたフォルダのサイズのキャッシュ。同じ置き場所を、複数のエクスプローラー（タブ）で開くとき、それらで 1 つを共有するために渡す（タブを切り替えても、数え直さない）。
   * 省くと、ここで作る。置き場所が違うものとは共有しないこと。
   */
  folderSizeCache?: FolderSizeCache;
  /** 並び替えの項目ごとに、フォルダを先に並べるか（利用者が決める。省くといつも先）。画面の状態を読む関数でよい（変わると一覧が並び直す） */
  foldersFirst?: (key: SortKey) => boolean;
  /** 検索を始めるまでの待ち時間（ms。文字を打ち終えるのを待つ。試験で縮める。既定 250） */
  searchDelayMs?: number;
  /** The places of a search of all places, this one included. May read reactive state. Without it, or with one place, it is not offered */
  searchPlaces?: () => readonly SearchPlace[];
  /** Rank matching names using the host's search ranking. The result contains paths in order. */
  rankNameSearch?: RankNameSearch;
  /** 一覧の失敗が「そのフォルダが無い」か（index を省いたときだけ使う） */
  isMissing?(e: unknown): boolean;
  /** 他の置き場所のバッファ（いちばん新しいもの）。置き場所をまたいで貼り付けるときだけ渡す。画面の状態を読む関数でよい */
  foreign?: () => ForeignPaste | null;
};

const FIXED_SCOPE: ScopeSource = { key: () => '', onChange: () => () => {} };

/**
 * エクスプローラーを 1 つ作る。置き場所が変わったら（scope）、前の場所を開いたままにしない
 * （いちばん上へ戻し、選択・切り取りの控えを捨てる。ここで作った一覧のキャッシュも捨てる）。
 */
export function createExplorer(options: ExplorerOptions): Explorer {
  const own = options.index ? null : new DirIndex({ list: (dir) => options.api.list(dir), isMissing: options.isMissing });
  const index = options.index ?? own!;
  const nav = new ExplorerNav(index);
  const buffer = options.buffer ?? new ExplorerBuffer();
  const selection = new ExplorerSelection();
  const view = new ExplorerView(options.viewStore, options.defaultView);
  const search = new ExplorerSearch(options.api, (e) => options.host.errorText(e), options.searchDelayMs, options.searchPlaces);
  const scope = options.scope ?? FIXED_SCOPE;
  const folderSizeCache: FolderSizeCache = options.folderSizeCache ?? new Map();
  const lastSelected = new Map<string, string>();
  scope.onChange(() => {
    lastSelected.clear();
    folderSizeCache.clear();
    own?.clear();
    nav.reset();
    buffer.clear();
    selection.clear();
    search.close();
  });
  return {
    api: options.api,
    urls: options.urls,
    rules: options.rules,
    scope,
    caps: { restore: true, trash: true, ...options.caps },
    labels: options.labels,
    host: options.host,
    index,
    nav,
    buffer,
    selection,
    view,
    search,
    rankNameSearch: options.rankNameSearch,
    folderSizeCache,
    foldersFirst: options.foldersFirst ?? (() => true),
    lastSelected,
    revealRequest: null,
    dropDragged: null,
    foreign: options.foreign ?? (() => null),
  };
}
