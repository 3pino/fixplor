<script lang="ts">
  import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { fade, type TransitionConfig } from 'svelte/transition';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ArrowDownIcon from '@lucide/svelte/icons/arrow-down';
  import ArrowUpIcon from '@lucide/svelte/icons/arrow-up';
  import Folder from '@lucide/svelte/icons/folder';
  import Upload from '@lucide/svelte/icons/upload';
  import FilePlus from '@lucide/svelte/icons/file-plus';
  import ArrowUpDown from '@lucide/svelte/icons/arrow-up-down';
  import FolderPlus from '@lucide/svelte/icons/folder-plus';
  import X from '@lucide/svelte/icons/x';
  import CircleStop from '@lucide/svelte/icons/circle-stop';
  import ClipboardPaste from '@lucide/svelte/icons/clipboard-paste';
  import SquareCheck from '@lucide/svelte/icons/square-check-big';
  import Copy from '@lucide/svelte/icons/copy';
  import Scissors from '@lucide/svelte/icons/scissors';
  import Trash from '@lucide/svelte/icons/trash';
  import Info from '@lucide/svelte/icons/info';
  import Pencil from '@lucide/svelte/icons/pencil';
  import LinkIcon from '@lucide/svelte/icons/link';
  import AppWindow from '@lucide/svelte/icons/app-window';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import { vibrate } from '@3pino/ui-kit-web/haptics';
  import AppGlyph from './AppGlyph.svelte';
  import EntryGlyph from './EntryGlyph.svelte';
  import PanelBar from '@3pino/ui-kit-web/PanelBar.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';

  import EntryActions from './EntryActions.svelte';
  import FileProperties from './FileProperties.svelte';
  import Check from '@lucide/svelte/icons/check';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import FileArchive from '@lucide/svelte/icons/file-archive';
  import FolderOutput from '@lucide/svelte/icons/folder-output';
  import ListChecks from '@lucide/svelte/icons/list-checks';
  import MenuIcon from '@lucide/svelte/icons/menu';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import RotateCw from '@lucide/svelte/icons/rotate-cw';
  import SearchIcon from '@lucide/svelte/icons/search';
  import FolderSearch from '@lucide/svelte/icons/folder-search';
  import { cachedAlphaTone, probeImgTone, type CheckerTone } from './alphaBg';
  import { matchesName, preferPrefix } from './stores/search.svelte';
  import { explorerTasks } from './stores/tasks.svelte';
  import { isTextCandidate } from '@3pino/viewer-kit-web/viewers/textKinds';
  import { decodeTextBytes, readHead } from '@3pino/viewer-kit-web/viewers/textDecode';
  import { scrollVertically } from './scrollVertical';
  import { isKnownBinary, noteVerdict } from './textVerdict';
  import { watchDirSlide } from './slideAnim.svelte';
  import { needsLoad } from './types';
  import { dropHint, dropName as dropNameIn } from './stores/dropHint.svelte';
  import { claimOwnDrag, getOwnDrag, registerOwnDrag } from './ownDrag';
  import { DragAnimator, measureElementDragMetrics, type DragCardMetrics } from './dragAnim';
  import { attachTouchDragCard, renderDragCardImage } from './dragCardImage';
  import './drag.css';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import Menu from '@3pino/ui-kit-web/Menu.svelte';
  import MenuItem from '@3pino/ui-kit-web/MenuItem.svelte';
  import { applyMenuLayout, ENTRY_MENU_ITEMS, entryLayout, HEADER_ITEMS, headerLayout, headerShown, POPUP_MENU_ITEMS, popupLayout, SPACE_MENU_ITEMS, type MenuLayouts } from './menuLayout';
  import { breadcrumbs, entryAction, kindLabel, pathToText, resolveTypedPath, sortEntries, splitExt, type SortKey } from './listing';
  import { isEscaped, shownBase, shownName, typedRealPath } from './names';
  import { VIEW_LABELS, VIEW_MODES, type ViewMode } from './dirs';
  import { baseName, parentOf, stagingName } from './path';
  import { childPath, DOUBLE_CLICK_MS, EXPLORER_DRAG_DIR_TYPE, EXPLORER_DRAG_TYPE, explorerDropEffect, inSpecialDir, isExplorerDrag, setExplorerDragItems, setExplorerOsDragItems, overwriteConfirm, permanentDeleteConfirm, planUpload, readingAs, renameAllowed, renameTarget, ruleTexts, sameNameEntry } from './ops';
  import { runTransfer, transferFailure, type TransferItem, type TransferOp, type TransferResult } from './transfer';
  import { crossTransfer, renameStaged, type CrossApplied, type CrossResult, type CrossSource, type ForeignPaste } from './crossPlace';
  import { errorCodeOf, findEntry, folderReadingAs, inspectFailed, namesText, readTree, type PlaceRef, type TreeSnapshot } from './placeOps';
  import { displayEntry, entryLabel, trashItemOf, trashPlace, virtualDir, writeBlockReason } from './trashFolder';
  import { allWholeTrash, copyBlockedReason, cutBlockedReason, deleteBlockedReason, transferItemOf } from './selection';
  import { formatSize, formatStamp } from './format';
  import { isAlphaImageName, isArchiveName, isSvgName, isVideoName } from './kinds';
  import ImageThumb from './ImageThumb.svelte';
  import VideoThumb from '@3pino/viewer-kit-web/viewers/VideoThumb.svelte';
  import type { Explorer } from './explorer';
  import { EXPLORER_HOTKEYS, matchesHotkey, type ExplorerHotkeyId, type Keymap } from './hotkeys';
  import { copyEntry, createEntry, crossCopyEntry, crossMoveEntry, explorerHistory, groupEntry, HistoryBlockedError, HistoryBusyError, HistoryDeclinedError, leftoverText, moveEntry, trashEntry, type HistoryEntry } from './history';
  import type { ArchiveFormat, ClipboardPeek, ColumnWidths, Entry, EntryStyle, ExplorerApi, OpenApp, OsDropEntry, ViewerItem } from './types';

  // エクスプローラーの画面（一覧・アイコン表示・選択・コピー・移動・ゴミ箱・名前の変更・外からの取り込み）。
  // 置き場所（api）と、本体から借りる機能（host）は explorer で受け取る（explorer.ts）。この部品の一生のあいだ変わらない
  // （別の置き場所を見せるときは、{#key} で作り直す）。
  const props: {
    explorer: Explorer;
    /** ≡ のメニューに足す項目（本体の操作。引数は項目の ID（`back`・`forward`・`up`・`hidden`）と、押したあとにメニューを閉じる関数） */
    menu?: Snippet<[string, () => void]>;
    /** 項目を右クリックしたメニューの終わりに足す項目（1 件だけ選んでいるとき。本体の操作。引数は、選んだ項目と、押したあとにメニューを閉じる関数） */
    entryMenu?: Snippet<[Entry, () => void]>;
    /** 上端の行に足す部品（本体の操作。引数は部品の ID: `back`・`forward`・`up`・`hidden`。並びと出す／出さないは menuLayout.header） */
    headerItem?: Snippet<[string]>;
    /** 一覧の本文（`.file-explorer-body`）の先頭に差し込む案内（認証・証明書・権限の案内など） */
    statusBanner?: Snippet;
    /** `statusBanner` が、読み込めない原因を説明して直す操作も出しているとき true。一覧のエラー（読み込めませんでした: …と再読み込み）を重ねて出さない */
    bannerExplainsError?: boolean;
    /** Stands in for the banner and the listing (the header stays), for a place that cannot be reached. While it is given, no folder is read */
    cover?: Snippet;
    /** 一覧の操作のホットキー（`search`・`open`・`rename`・`clearSelection`）。省いたものは、既定（EXPLORER_HOTKEYS） */
    keymap?: Keymap;
    /** 詳細の列の幅（px）。見出しの境目をつまんで変えられる（省いた列は既定） */
    columnWidths?: ColumnWidths;
    /** 列の幅を変えたとき（保存するのは本体） */
    oncolumnwidths?: (widths: ColumnWidths) => void;
    /** 右クリックのメニューの並びと、出さない項目（項目の右クリック・空きの右クリック）と、上端の行の部品の並びと出さないもの。省くと既定。ID は menuLayout.ts の ENTRY_MENU_ITEMS・SPACE_MENU_ITEMS・HEADER_ITEMS */
    menuLayout?: MenuLayouts;
    /** 項目ごとの見た目（アイコン・色・不透明度）を決める。条件に合わない項目は null（既定の見た目）。詳細・アイコンの両方で使う */
    entryStyle?: (e: Entry) => EntryStyle | null;
    /** カーソル（PC のフォーカスのある項目）が変わったとき。無ければ null（タッチでは、いつも null）。プレビューなどの別のビューが見る */
    oncursor?: (e: Entry | null) => void;
    /** Keep the back / forward history when the screen is shown again (the same explorer shown again and again, as tabs do). Without it, the history starts where the screen opens */
    keepHistory?: boolean;
  } = $props();
  const ENTRY_IDS = ENTRY_MENU_ITEMS.map((i) => i.id);
  const HEADER_IDS = HEADER_ITEMS.map((i) => i.id);
  const SPACE_IDS = SPACE_MENU_ITEMS.map((i) => i.id);
  const popupIds = $derived(applyMenuLayout(POPUP_MENU_ITEMS.map((i) => i.id), popupLayout(props.menuLayout?.popup)));
  const keysOf = (id: ExplorerHotkeyId): readonly string[] => props.keymap?.[id] ?? EXPLORER_HOTKEYS[id];
  /** 入力欄に文字を打っているところか（修飾キーのないホットキーは、働かせない） */
  const typingIn = (t: EventTarget | null): boolean => t instanceof Element && t.closest('input, textarea, select, [contenteditable="true"]') !== null;
  function pick(): Explorer {
    return props.explorer;
  }
  const explorer = pick();
  const { api, urls, rules, host, nav: fileExplorer, index: dirIndex, buffer: explorerBuffer, selection: explorerSelection, view: explorerView, search } = explorer;
  const trashDir = rules.trashDir ?? null;
  // Android は、選んでいるかどうかで出し分ける既定（headerLayout）
  const touchDefaults = host.platform.osName() === 'android';
  const headerIds = $derived(headerShown(HEADER_IDS, headerLayout(props.menuLayout?.header, touchDefaults), explorerSelection.showing));
  const scopeSource = explorer.scope;
  const labels = explorer.labels;
  const PdfThumb = host.PdfThumb;
  const LONG_PRESS_MS = 400;

  // 置き場所の中身を見るパネル（閲覧だけ。書き込み・削除はしない）。
  // フォルダは中へ、画像は拡大表示、他のファイルはリンクで開く・保存する（明示的に押したときだけ）。
  // 一覧は dirIndex のキャッシュ。files.changed で捨てられたら、ここで読み直す。
  const listing = $derived(fileExplorer.state);
  const crumbs = $derived(breadcrumbs(fileExplorer.dir).map((c) => ({ ...c, name: shownName(crumbName(c.path, c.name)) })));
  /** How the place writes a path, when it has its own way (Windows WSL) */
  const shownPath = (path: string): string | null => api.displayPath?.(path) ?? null;
  /** パスとして見せる・打ち直す文字。置き場所に書き方（WSL）か実際のパス（Android）があればそれ。無ければ null */
  const writtenPath = (path: string): string | null => shownPath(path) ?? api.fullPath?.(path) ?? null;
  /** パンくずのいちばん上。実際のパスがある置き場所（Android）は、置き場所の名前でなくそのパス */
  const rootCrumb = api.fullPath ? shownName(api.fullPath('')) : labels.root;
  /** A folder's or item's name in hints, drag cards, the paste preview and messages */
  const dropName = (dir: string, root: string): string => dropNameIn(dir, root, shownPath);
  function crumbName(path: string, seg: string): string {
    // The first segment can be a whole `\\host\share`
    if (path === seg) return shownPath(path) ?? seg;
    if (!trashDir || parentOf(path) !== trashDir) return seg;
    const top = dirIndex.state(trashDir);
    const x = top?.kind === 'ok' ? top.entries.get(seg) : undefined;
    return x ? entryLabel(x) : seg;
  }

  // ---- パンくずの ▸（その中のフォルダの一覧）。押したところの下に出す ----
  let crumbMenu = $state<{ path: string; x: number; y: number } | null>(null);
  /** ゴミ箱の中（の道）か。ゴミ箱の中のフォルダは、一覧にできない（元の名前で並ばない） */
  const inTrash = (path: string): boolean => trashDir !== null && (path === trashDir || path.startsWith(trashDir + '/'));
  function openCrumbMenu(ev: MouseEvent, path: string): void {
    ev.stopPropagation();
    if (crumbMenu?.path === path || props.cover) {
      crumbMenu = null;
      return;
    }
    const box = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    dirIndex.ensure(path);
    crumbMenu = { path, x: box.left, y: box.bottom + 4 };
  }
  /** 今のパスで、path の次の階層（一覧の中で ✓ を付ける）。今のパスの外なら null */
  function crumbNext(path: string): string | null {
    const dir = fileExplorer.dir;
    const rest = path === '' ? dir : dir.startsWith(path + '/') ? dir.slice(path.length + 1) : '';
    return rest ? childPath(path, rest.split('/')[0]) : null;
  }
  $effect(() => {
    void fileExplorer.dir;
    untrack(() => (crumbMenu = null));
  });
  // パンくずが幅に収まらないときは、左（上の階層）から隠れる。隠れているときは、左の端を薄くして示す
  let crumbsEl: HTMLElement | undefined = $state();
  let crumbsClipped = $state(false);
  $effect(() => {
    const el = crumbsEl;
    void crumbs;
    if (!el) {
      crumbsClipped = false;
      return;
    }
    const measure = (): void => {
      const first = el.firstElementChild;
      crumbsClipped = first !== null && first.getBoundingClientRect().left < el.getBoundingClientRect().left - 1;
    };
    void tick().then(measure);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });

  /** 開いているフォルダが、仮想のゴミ箱の中か（印で決める。直下の一覧が無いときは確認できない） */
  const vdir = $derived(virtualDir(fileExplorer.dir, dirIndex.state(''), trashDir));
  /** 書き込みを止める理由（ゴミ箱の中・確認中）。ふつうのフォルダなら null */
  function writeBlock(dir: string): string | null {
    return writeBlockReason(virtualDir(dir, dirIndex.state(''), trashDir));
  }

  // 仮想のゴミ箱（rules.trashDir の中）を開いたときだけ、その判定に要る直下の一覧（と .trash の一覧）を読む。他のフォルダでは読まない
  // 再読み込みの状態は読んでいる（無効化されて無くなったら読み直して、その結果で判定と表示を直す）。読むだけの ensure は追わない
  $effect(() => {
    const dir = fileExplorer.dir;
    if (props.cover || !trashDir || (dir !== trashDir && !dir.startsWith(trashDir + '/'))) return;
    if (needsLoad(dirIndex.state(''))) untrack(() => dirIndex.ensure(''));
    if (dir !== trashDir && needsLoad(dirIndex.state(trashDir))) untrack(() => dirIndex.ensure(trashDir));
  });
  // ゴミ箱の中身は、他のフォルダでの削除や他のアプリで変わる。開くたびに、いまの一覧を見せたまま読み直す
  $effect(() => {
    const dir = fileExplorer.dir;
    if (props.cover || !trashDir || dir !== trashDir) return;
    untrack(() => {
      if (dirIndex.state(dir)?.kind === 'ok') dirIndex.invalidate(`${dir}/.`);
    });
  });
  const now = Date.now();
  const thumbTones = new SvelteMap<string, CheckerTone>();

  $effect(() => {
    const dir = fileExplorer.dir;
    if (!props.cover && needsLoad(dirIndex.state(dir))) untrack(() => dirIndex.ensure(dir));
  });

  /** PC の Tauri（Windows・Linux）。選択の操作は常に効き、0 件でも終わらない（Android・ブラウザは、選択モードに入ってから選ぶ） */
  function isDesktopPc(): boolean {
    if (!host.platform.isTauri()) return false;
    const os = host.platform.osName();
    return os === 'windows' || os === 'linux';
  }
  explorerSelection.desktop = isDesktopPc();

  // ---- 階層移動の左右スライド（子へ潜るときは左へ避け、親へ上がるときは右へ避ける） ----
  watchDirSlide({
    dir: () => fileExplorer.dir,
    host: () => bodyEl,
    target: () => bodyEl?.querySelector<HTMLElement>('.file-explorer-list, .file-explorer-status') ?? null,
    ready: () => listing?.kind === 'ok',
    keepPending: () => listing === undefined || listing.kind === 'loading' || listing.kind === 'ok',
    beforePlay: holdSidewaysScroll,
  });

  // ui-kit は、横にスクロールできる箱の中身を横に滑らせず、フェードにする。詳細の一覧は横にスクロールするので、
  // フォルダを移る動き（180ms）の間だけ止めて、左端から始める
  let sidewaysHeld: ReturnType<typeof setTimeout> | undefined;
  function holdSidewaysScroll(): void {
    if (!bodyEl) return;
    bodyEl.scrollLeft = 0;
    bodyEl.style.overflowX = 'hidden';
    clearTimeout(sidewaysHeld);
    sidewaysHeld = setTimeout(() => {
      if (bodyEl) bodyEl.style.overflowX = '';
    }, 200);
  }

  // ---- タスクがすべて完了したら 1 秒だけ緑のチェックを出す ----
  let tasksJustDone = $state(false);
  let tasksDoneTimer: ReturnType<typeof setTimeout> | undefined;
  let prevRunningTasks = explorerTasks.runningCount;
  $effect(() => {
    const running = explorerTasks.runningCount;
    const anyDone = explorerTasks.list.some((t) => t.status === 'done');
    const prev = prevRunningTasks;
    prevRunningTasks = running;
    if (running > 0) {
      tasksJustDone = false;
      clearTimeout(tasksDoneTimer);
    } else if (prev > 0 && anyDone) {
      tasksJustDone = true;
      clearTimeout(tasksDoneTimer);
      tasksDoneTimer = setTimeout(() => {
        tasksJustDone = false;
      }, 1000);
    }
  });
  onDestroy(() => clearTimeout(tasksDoneTimer));
  const tasksIcon = $derived<'running' | 'done' | 'idle'>(explorerTasks.runningCount > 0 ? 'running' : tasksJustDone ? 'done' : 'idle');
  // アイコンの切り替え全体の時間。消える 3 割、現れる 7 割（動きを減らす設定では即座に切り替える）
  const TASKS_ICON_MS = 250;
  const reduceMotion = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const tasksIconOutMs = Math.round(TASKS_ICON_MS * 0.3);
  const tasksIconInMs = TASKS_ICON_MS - tasksIconOutMs;
  /** Web Animations が無い環境（試験）や、動きを減らす設定では、動かさずに切り替える */
  function tasksFade(node: Element, params: { delay?: number; duration: number }): TransitionConfig {
    if (reduceMotion || typeof node.animate !== 'function') return { duration: 0 };
    return fade(node, params);
  }

  // ---- The reload button shows the loader in place of its icon for one turn at least after a press, and while the folder is read ----
  /** Longer than one turn of the loader (0.9s), so that the turn's own event is what ends it */
  const RELOAD_TURN_FALLBACK_MS = 1000;
  const isDirLoading = $derived(!props.cover && (listing === undefined || listing.kind === 'loading' || (listing.kind === 'ok' && listing.stale === true)));
  let reloadSpinning = $state(false);
  let reloadMustTurn = $state(false);
  let reloadFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let seenReloads = fileExplorer.reloads;
  function startReloadSpin(forceTurn = false): void {
    reloadSpinning = true;
    if (forceTurn) reloadMustTurn = true;
    clearTimeout(reloadFallbackTimer);
    reloadFallbackTimer = setTimeout(() => {
      reloadMustTurn = false;
      if (!isDirLoading) reloadSpinning = false;
    }, RELOAD_TURN_FALLBACK_MS);
  }
  function triggerReload(): void {
    startReloadSpin(true);
    fileExplorer.reload();
  }
  function onReloadTurn(): void {
    reloadMustTurn = false;
    if (!isDirLoading) {
      clearTimeout(reloadFallbackTimer);
      reloadSpinning = false;
    }
  }
  $effect(() => {
    const r = fileExplorer.reloads;
    if (r !== seenReloads) {
      seenReloads = r;
      untrack(() => startReloadSpin(true));
    }
  });
  $effect(() => {
    if (isDirLoading) {
      untrack(() => {
        if (!reloadSpinning) startReloadSpin(false);
      });
    } else if (!reloadMustTurn && reloadSpinning) {
      // A load without a press also ends after a full turn (onReloadTurn, or the fallback)
      clearTimeout(reloadFallbackTimer);
      reloadFallbackTimer = setTimeout(() => {
        if (!isDirLoading && !reloadMustTurn) reloadSpinning = false;
      }, RELOAD_TURN_FALLBACK_MS);
    }
  });

  // 選択モードと名前の書き換えは、フォルダを変えたら外す（別のフォルダの項目を選んだままにしない）
  $effect(() => {
    void fileExplorer.dir;
    untrack(() => {
      clearPendingCollapses();
      dragAnim.reset();
      suppressItemAnimPaths.clear();
      pcOsDrag = null;
      clearAndroidDragState();
      explorerSelection.clear();
      cursorPath = null;
      renamingPath = null;
      clearTimeout(renameTimer);
      // 横にスクロールしていたところは、フォルダを移ったら左端へ戻す
      if (bodyEl) bodyEl.scrollLeft = 0;
    });
  });

  // M7: Keep collapsed rows collapsed until the directory listing reload finishes.
  $effect(() => {
    const l = listing;
    if (l?.kind === 'ok' && !l.stale && pendingCollapses.length > 0) {
      untrack(() => flushPendingCollapses(true));
    }
  });

  // 戻る・上の階層へ上がったとき、いたフォルダを、一覧で選んで（フォーカスして）見えるようにする
  // （どのフォルダか分からなくならないように。下の階層から上がったときだけ）
  let lastDir = fileExplorer.dir;
  let revealPath: string | null = null;
  /** フォルダを移った直後で、まだ、選ぶ項目を決めていない（一覧が読み終わったら、選ぶ） */
  let revealNeeded = false;
  /** こちらで選んだ（元いた）フォルダ。選択が変わったら、忘れる */
  let revealedPath = $state<string | null>(null);
  $effect(() => {
    if (revealedPath !== null && !(explorerSelection.count === 1 && explorerSelection.has(revealedPath))) revealedPath = null;
  });
  $effect(() => {
    const dir = fileExplorer.dir;
    untrack(() => {
      const from = lastDir;
      lastDir = dir;
      revealPath = null;
      if (from === dir) return;
      revealNeeded = true;
      const rest = dir === '' ? from : from.startsWith(dir + '/') ? from.slice(dir.length + 1) : null;
      // 上がったときは、いたフォルダ。それ以外（下へ入る・戻る・進む）は、そのフォルダで最後に選んだ項目
      if (rest) revealPath = childPath(dir, rest.split('/')[0]);
      else revealPath = explorer.lastSelected.get(dir) ?? null;
      // 親フォルダのビューが押した項目（このフォルダ直下のもの）があれば、それを最優先
      const asked = explorer.revealRequest;
      explorer.revealRequest = null;
      if (asked !== null && parentOf(asked) === dir) revealPath = asked;
    });
  });
  // フォルダごとに、最後に選んだ項目を一時記憶する（空にしたときは、前のものを残す）
  $effect(() => {
    const last = explorerSelection.paths().at(-1);
    if (last === undefined || !explorerSelection.desktop) return;
    untrack(() => explorer.lastSelected.set(fileExplorer.dir, last));
  });
  $effect(() => {
    // 一覧を先に読む（読まないと、一覧が読み終わったときにこの効果が動かない）
    const l = listing;
    if (l?.kind !== 'ok' || !revealNeeded) return;
    if (fileExplorer.selectFile !== null) {
      revealNeeded = false;
      revealPath = null;
      return;
    }
    // 戻る・上がるなら、いた（最後に選んだ）項目。それが無ければ（PC は）最初の項目
    const wanted = revealPath !== null && [...l.entries.values()].some((e) => e.path === revealPath) ? revealPath : null;
    const path = wanted ?? (explorerSelection.desktop ? untrack(() => shownEntries[0]?.path ?? null) : null);
    untrack(() => {
      revealNeeded = false;
      revealPath = null;
      if (path !== null) void tick().then(() => revealItem(path));
    });
  });
  // ジャンプ先のファイルは、同じフォルダや新しいタブでも、一覧が出てから選ぶ。
  $effect(() => {
    const path = fileExplorer.selectFile;
    const dir = fileExplorer.dir;
    const l = listing;
    if (path === null) return;
    if (parentOf(path) !== dir || (l && l.kind !== 'loading' && l.kind !== 'ok')) {
      fileExplorer.selectFile = null;
      return;
    }
    if (l?.kind !== 'ok' || l.stale) return;
    untrack(() => {
      fileExplorer.selectFile = null;
      if ([...l.entries.values()].some((e) => e.path === path && e.kind === 'file')) {
        void tick().then(() => {
          if (fileExplorer.dir === dir) revealItem(path, true);
        });
      }
    });
  });

  /** 項目を見える位置へ。PC と、明示して指定されたファイルは選ぶ。 */
  function revealItem(path: string, selectFile = false): void {
    const el = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].find((x) => x.dataset.path === path);
    if (!el) return;
    // 上下にだけ（scrollIntoView は、幅のある行を見せようとして、一覧を横にずらす）
    scrollVertically(bodyEl, el, 'center');
    if (!explorerSelection.desktop && !selectFile) return;
    cursorPath = path;
    explorerSelection.replace([path]);
    revealedPath = path;
    el.querySelector<HTMLElement>('.file-explorer-row')?.focus({ preventScroll: true });
  }

  // 選んでいる間の「戻る」（Android の戻る・Alt+←）は、選択を解除する（フォルダやパネルは戻らない）。
  // PC の 0 件（操作だけ続いている）では登録しない（戻るを奪わない）
  // 戻った・上へ上がったときに、いたフォルダをこちらで選んだだけのとき（revealedPath）は、「戻る」を奪わない（ここで止めると、さらに戻れない）
  $effect(() => {
    if (!explorerSelection.showing) return;
    if (revealedPath !== null && explorerSelection.count === 1 && explorerSelection.has(revealedPath)) return;
    // 登録が読む本体の状態には依存しない（依存すると、登録のたびにやり直して回り続ける）
    return untrack(() => host.addBack(() => explorerSelection.clear()));
  });

  // 「戻る」は、前に開いていたフォルダへ（履歴が無ければ、パネルの戻る＝閉じるなどに任せる）。
  // 戻る操作は登録を外してから呼ぶので、履歴が変わるたびに登録し直す。
  // 登録は履歴の件数ぶん（1 件ずつ戻れる）。Android の戻るは、WebView の履歴を 1 つ戻す操作で、戻ったあとに履歴を積み直すと
  // （ユーザーの操作の外で積んだ履歴は、WebView が戻るで飛ばす）次の戻るでアプリが終わるため、層の数と WebView の履歴を最初からそろえておく
  $effect(() => {
    const count = fileExplorer.history.length;
    if (count === 0) return;
    return untrack(() => {
      const offs = Array.from({ length: count }, () => host.addBack(() => fileExplorer.back()));
      return () => offs.forEach((off) => off());
    });
  });

  const dirView = $derived(explorerView.of(fileExplorer.dir));
  function setView(v: ViewMode): void {
    explorerView.setView(fileExplorer.dir, v);
  }

  const filteredEntries = $derived.by((): Entry[] => {
    if (listing?.kind !== 'ok') return [];
    const all = sortEntries([...listing.entries.values()].map(displayEntry), dirView.sortKey, dirView.sortOrder, kindText, explorer.foldersFirst(dirView.sortKey));
    if (!search.filtering || search.mode !== 'name') return all;
    const { text, dirsOnly } = search.nameQuery;
    return preferPrefix(all.filter((x) => (!dirsOnly || x.kind === 'dir') && matchesName(x.name, text)), text);
  });

  type RankInput = { dir: string; text: string; entries: Entry[] };
  const rankInput = $derived.by((): RankInput | null => {
    if (!explorer.rankNameSearch || !search.open || search.mode !== 'name') return null;
    const { text } = search.nameQuery;
    if (!text) return null;
    const entries = search.showingResults ? search.hits : filteredEntries;
    return entries.length > 1 ? { dir: fileExplorer.dir, text, entries } : null;
  });
  let ranked = $state.raw<{ input: RankInput; entries: Entry[] } | null>(null);
  $effect(() => {
    const rank = explorer.rankNameSearch;
    const input = rankInput;
    if (!rank || !input) return;
    const ctl = new AbortController();
    // Coalesce batches from recursive search. Keep showing matches while scores are pending.
    const timer = setTimeout(() => {
      void rank(input.dir, input.text, input.entries, ctl.signal).then((paths) => {
        if (ctl.signal.aborted) return;
        const rest = new Map(input.entries.map((entry) => [entry.path, entry]));
        const entries: Entry[] = [];
        for (const path of paths) {
          const entry = rest.get(path);
          if (entry) entries.push(entry);
          rest.delete(path);
        }
        ranked = { input, entries: entries.concat([...rest.values()]) };
      }, () => {});
    }, 75);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  });
  const rankedEntries = $derived(ranked && ranked.input === rankInput ? ranked.entries : null);
  const shownEntries = $derived((!search.showingResults ? rankedEntries : null) ?? filteredEntries);
  const nameSearchHits = $derived((search.showingResults ? rankedEntries : null) ?? search.hits);
  /**
   * 画面に出ていて選べる項目（矢印で移るもの・操作の対象にできるもの）。名前の検索の結果を出している間は結果、
   * 内容の検索の結果は選べないので無し、それ以外は一覧（絞り込んだ後のもの）
   */
  const navPaths = $derived.by((): string[] => {
    if (props.cover) return [];
    if (!search.showingResults) return shownEntries.map((e) => e.path);
    return search.mode === 'name' ? nameSearchHits.map((e) => e.path) : [];
  });

  // ---- 項目の増減の動き（削除・貼り付け・隠しファイルの切り替えなど） ----
  // 同じフォルダの読めた一覧が変わったときだけ動かす（フォルダを移ったとき・読み込んだとき・絞り込みを打っているときは動かさない）。
  // 減る項目は、薄くなってから間を詰める。増える項目は、間を空けてから現れる
  let listKey = '';
  let animateList = false;
  /** 一覧が変わるたびに（DOM を書き換える前に）、動かすかを決める。kindText の宣言のあとで始める */
  function watchListChanges(): void {
    $effect.pre(() => {
      void shownEntries;
      const key = `${fileExplorer.dir}\n${listing?.kind}\n${search.filtering ? search.text : ''}`;
      animateList = listing?.kind === 'ok' && key === listKey;
      listKey = key;
    });
  }
  const LIST_ANIM_MS = 180;
  const suppressItemAnimPaths = new Set<string>();
  function itemAnim(node: Element): { duration: number; css?: (t: number) => string } {
    const el = node as HTMLElement;
    const p = el.dataset.path;
    if (p && suppressItemAnimPaths.has(p)) return { duration: 0 };
    if (!animateList || typeof el.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return { duration: 0 };
    if (dirView.view === 'grid') return { duration: LIST_ANIM_MS, css: (t) => `opacity: ${t}` };
    const h = el.offsetHeight;
    return {
      duration: LIST_ANIM_MS,
      css: (t) => `opacity: ${Math.max(0, t * 2 - 1)}; height: ${Math.min(1, t * 2) * h}px; overflow: hidden;`,
    };
  }

  // ---- フォルダのサイズ（詳細の「サイズ」の列）。置き場所が folderSize を持つときだけ、フォルダを 1 つずつ順に数える ----
  // A counted size is cached and not counted again while the folder's modification time is the same (it shows at once when the screen is shown again).
  // 更新日時は、直下の追加・削除でしか変わらない（深いところの変化は見えない）ので、再読み込み（F5）では、一時記憶した値を捨てて数え直す。
  type FolderSize = { size: number; partial: boolean } | 'loading' | 'error';
  const folderSizes = new SvelteMap<string, FolderSize>();
  const sizeCache = explorer.folderSizeCache;
  const SIZE_PARALLEL = 4;
  let sizeGen = 0;
  let sizeReloads = fileExplorer.reloads;
  $effect(() => {
    const count = api.folderSize;
    if (!count || dirView.view !== 'details' || listing?.kind !== 'ok' || listing.stale) return;
    const dirs = shownEntries.filter((e) => e.kind === 'dir' && !e.trash);
    const reloads = fileExplorer.reloads;
    const gen = ++sizeGen;
    untrack(() => {
      if (sizeReloads !== reloads) {
        sizeCache.clear();
        folderSizes.clear();
        sizeReloads = reloads;
      }
      // Every folder to be counted shows the loader first (they are counted in turn: one still waiting looks like one being counted).
      // A folder whose modification time changed keeps the old value while it is counted again
      const todo: Entry[] = [];
      for (const e of dirs) {
        const hit = sizeCache.get(e.path);
        if (hit && hit.modified === e.modified) {
          if (folderSizes.get(e.path) !== hit.value) folderSizes.set(e.path, hit.value);
          continue;
        }
        if (!folderSizes.has(e.path)) folderSizes.set(e.path, 'loading');
        todo.push(e);
      }
      // 数えるのは、少しずつ並べて（SIZE_PARALLEL 個まで同時に）行う。1 つずつだと、小さなフォルダの待ち時間が積み重なる
      let next = 0;
      const worker = async (): Promise<void> => {
        while (next < todo.length) {
          const e = todo[next++];
          if (gen !== sizeGen) return;
          try {
            const value = await count.call(api, e.path);
            // 途中で一覧が変わっても、数えた値は一時記憶する（次の回で使える）
            sizeCache.set(e.path, { value, modified: e.modified });
            folderSizes.set(e.path, value);
          } catch {
            folderSizes.set(e.path, 'error');
          }
        }
      };
      for (let k = 0; k < Math.min(SIZE_PARALLEL, todo.length); k++) void worker();
    });
    return () => {
      sizeGen++;
    };
  });
  // ---- 詳細の列の幅（見出しの右の境目をつまんで変える。どの列も変えられ、右に余りがあってもよい。名前の列は、変えるまで残りの幅を使う） ----
  const COL_MIN_PX = 48;
  const COL_MAX_PX = 1000;
  type ColumnKey = keyof ColumnWidths;
  // 初めの幅だけを受け取る（あとはここで持ち、変えたら oncolumnwidths で通知する）
  let colWidths = $state<ColumnWidths>(untrack(() => ({ ...props.columnWidths })));
  const colStyle = $derived(
    (Object.entries(colWidths) as [ColumnKey, number | undefined][])
      .filter(([, w]) => typeof w === 'number')
      .map(([k, w]) => `--col-${k}:${w}px`)
      .join(';') || undefined,
  );
  let colDrag: { key: ColumnKey; x: number; width: number } | null = null;
  function startColResize(ev: PointerEvent, key: ColumnKey): void {
    if (ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const grip = ev.currentTarget as HTMLElement;
    // 名前の列は、見出しの幅にアイコンの分が入っているので、行の名前の幅を測る
    const measured = key === 'name' ? (bodyEl?.querySelector<HTMLElement>('.file-explorer-view-details .file-explorer-name')?.getBoundingClientRect().width ?? 0) : (grip.parentElement?.getBoundingClientRect().width ?? 0);
    colDrag = { key, x: ev.clientX, width: measured };
    grip.setPointerCapture?.(ev.pointerId);
  }
  function moveColResize(ev: PointerEvent): void {
    if (!colDrag) return;
    const width = Math.round(Math.min(COL_MAX_PX, Math.max(COL_MIN_PX, colDrag.width + ev.clientX - colDrag.x)));
    colWidths = { ...colWidths, [colDrag.key]: width };
  }
  function endColResize(): void {
    if (!colDrag) return;
    colDrag = null;
    props.oncolumnwidths?.({ ...colWidths });
  }
  function resetColWidth(key: ColumnKey): void {
    const { [key]: _drop, ...rest } = colWidths;
    colWidths = rest;
    props.oncolumnwidths?.({ ...rest });
  }

  /** null: the folder is still being counted (the cell shows the loader) */
  function sizeCell(e: Entry): string | null {
    if (e.kind === 'file') return formatSize(e.size);
    const s = e.trash ? undefined : folderSizes.get(e.path);
    if (!s || s === 'error') return '';
    if (s === 'loading') return null;
    return `${s.partial ? '≥ ' : ''}${formatSize(s.size)}`;
  }



  // 操作のメニュー（≡）とタスク一覧。項目を選んだら閉じてから動く
  let menuOpen = $state(false);
  let sortMenuOpen = $state(false);
  let tasksOpen = $state(false);
  function run(fn: () => void): void {
    menuOpen = false;
    fn();
  }
  const KEY_LABEL = { name: '名前', kind: '種類', modified: '更新日時', created: '作成日時', size: 'サイズ' } as const;
  const kindText = (e: Entry): string => kindLabel(e, host.isImage);
  watchListChanges();
  function sortBy(key: SortKey): void {
    explorerView.setSort(fileExplorer.dir, key, dirView.sortKey === key && dirView.sortOrder === 'asc' ? 'desc' : 'asc');
  }
  /** 作成日時を持つ項目が、一覧にあるか（OS・置き場所が持たないときは、列も、並び替えの選択肢も出さない） */
  const hasCreated = $derived(listing?.kind === 'ok' && [...listing.entries.values()].some((e) => e.created));
  const sortKeys = $derived<readonly SortKey[]>(hasCreated ? ['name', 'kind', 'modified', 'created', 'size'] : ['name', 'kind', 'modified', 'size']);

  const previewKindOf = (e: Entry): string | null => (host.previewKind ?? host.viewerKind)(e.name, e.mime);
  /**
   * 拡大表示で開く種類。種類が決まらない拡張子（.ahk など）も、バイナリと分かっていなければ、文字として開いてみる
   * （中身を読んで文字かを決めるのは、ビューアー。文字でなければ、そう表示する）。拡大表示の前後の一覧には入れない。
   * プレビューの欄がすでに読んでバイナリと分かっているファイルは、開かない（Space は、これまでどおり選ぶ）
   */
  const openKindOf = (e: Entry): string | null => previewKindOf(e) ?? (host.previewKind && isTextCandidate(e.name, e.mime) && !isKnownBinary(e) ? 'text' : null);

  /** 画像・PDF・テキスト・音声・動画などの拡大表示。前後の項目は、このフォルダで拡大表示できるものを今の並び順で渡す */
  function openViewer(e: Entry, pool?: readonly Entry[]): void {
    const why = api.refusal?.(e.path);
    if (why) {
      host.toast(why, 'error');
      return;
    }
    const item = (x: Entry): ViewerItem => {
      const src = urls.readUrl(x);
      return { src, alt: shownName(entryLabel(x)), downloadUrl: src, kind: openKindOf(x) ?? undefined };
    };
    const shown = (x: Entry): boolean => x.kind === 'file' && previewKindOf(x) !== null && !api.refusal?.(x.path);
    const viewable = () =>
      pool
        ? pool.filter(shown).map(item)
        : listing?.kind === 'ok'
        ? sortEntries([...listing.entries.values()].map(displayEntry), dirView.sortKey, dirView.sortOrder, kindText, explorer.foldersFirst(dirView.sortKey))
            .filter(shown)
            .map(item)
        : [];
    host.openViewer(item(e), viewable);
  }

  // ---- 検索（名前の絞り込み・サブフォルダも探す）。バーの虫めがね・Ctrl+F で開く ----

  let searchInput: HTMLInputElement | undefined = $state();
  function openSearch(): void {
    search.open = true;
    void tick().then(() => searchInput?.focus());
  }
  const closeSearch = (): void => search.close();
  const onSearchInput = (): void => search.refresh(fileExplorer.dir);
  function searchWindowKey(ev: KeyboardEvent): void {
    if (!matchesHotkey(ev, keysOf('search')) || (typingIn(ev.target) && !(ev.ctrlKey || ev.altKey))) return;
    ev.preventDefault();
    if (search.open) searchInput?.select();
    else openSearch();
  }
  // ---- パス欄（押すと、書き換えられる。Ctrl+L でも） ----
  let pathEditing = $state(false);
  let pathText = $state('');
  let pathInput: HTMLInputElement | undefined = $state();
  let pathBusy = false;
  function startPathEdit(): void {
    pathText = shownName(writtenPath(fileExplorer.dir) ?? pathToText(fileExplorer.dir));
    pathEditing = true;
    void tick().then(() => {
      pathInput?.focus();
      pathInput?.select();
    });
  }
  /** 打ったパスへ移る。開けないパス（無い・フォルダでない）なら、理由を出して、書き換えを続ける */
  async function commitPath(): Promise<void> {
    if (pathBusy) return;
    // Another storage (Android): the host switches the place
    const elsewhere = api.openTypedElsewhere?.(pathText) ?? null;
    if (elsewhere) {
      pathBusy = true;
      try {
        await elsewhere;
        pathEditing = false;
      } catch (err) {
        host.toast(`開けません: ${host.errorText(err)}`, 'error');
      } finally {
        pathBusy = false;
      }
      return;
    }
    // The field shows names that are not UTF-8 as read: the folders that are unchanged keep their real names
    const dir = typedRealPath(api.resolveInputPath?.(pathText, fileExplorer.dir) ?? resolveTypedPath(pathText, fileExplorer.dir, api.home?.()), fileExplorer.dir);
    if (dir === fileExplorer.dir) {
      pathEditing = false;
      return;
    }
    pathBusy = true;
    try {
      let found = dir;
      try {
        await api.list(dir);
      } catch (err) {
        // A path copied from here holds names as they read
        const real = errorCodeOf(err) === 'not_found' ? await folderReadingAs(api, dir) : null;
        if (real === null) throw err;
        found = real;
      }
      fileExplorer.open(found);
      pathEditing = false;
    } catch (err) {
      host.toast(`開けません: ${host.errorText(err)}`, 'error');
    } finally {
      pathBusy = false;
    }
  }
  function pathKey(ev: KeyboardEvent): void {
    if (ev.key === 'Enter' && !ev.isComposing) {
      ev.preventDefault();
      ev.stopPropagation();
      void commitPath();
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      pathEditing = false;
    }
  }
  function pathFieldClick(ev: MouseEvent): void {
    if (pathEditing || (ev.target instanceof Element && ev.target.closest('.file-explorer-crumb, .file-explorer-crumb-chevron'))) return;
    startPathEdit();
  }
  $effect(() => {
    void fileExplorer.dir;
    untrack(() => (pathEditing = false));
  });

  /** Esc: 選んでいる項目があれば、選択を解除する（入力中・名前の書き換え中・ダイアログやメニューが開いているときは、そちらの Esc） */
  function escapeKey(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || !matchesHotkey(ev, keysOf('clearSelection'))) return;
    if (explorerSelection.count === 0 || renamingPath !== null) return;
    if (typingIn(ev.target)) return;
    if (document.querySelector('[role="dialog"], [role="menu"], .menu-backdrop')) return;
    explorerSelection.clear();
  }

  function gridColumns(items: HTMLElement[]): number {
    if (dirView.view !== 'grid') return 1;
    const grid = bodyEl?.querySelector('.file-explorer-view-grid');
    const tracks = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter((t) => /\d/.test(t)).length : 0;
    if (tracks > 0) return tracks;
    // 並びが分からないときは、先頭と同じ高さに並ぶ数
    const top = items[0]?.getBoundingClientRect().top;
    return Math.max(1, items.filter((el) => el.getBoundingClientRect().top === top).length);
  }
  /** いま「カーソル」がある項目（行にフォーカスがあればそれ。なければ、最後に移ったもの。なければ、選んでいる最後のもの） */
  let cursorPath = $state<string | null>(null);
  const cursorEntry = $derived(explorerSelection.desktop && cursorPath !== null && navPaths.includes(cursorPath) ? (shownEntries.find((x) => x.path === cursorPath) ?? null) : null);
  $effect(() => {
    const e = cursorEntry;
    untrack(() => props.oncursor?.(e));
  });
  // カーソルの項目が消えたとき（削除・移動）は、すぐ後ろ（無ければ前）の項目にカーソルを移す。一覧の先頭へ戻らない
  let prevShown: string[] = [];
  $effect(() => {
    const paths = navPaths;
    untrack(() => {
      const old = prevShown;
      prevShown = paths;
      const cur = cursorPath;
      if (!explorerSelection.desktop || cur === null || paths.includes(cur) || paths.length === 0) return;
      const live = new Set(paths);
      const i = old.indexOf(cur);
      const next = i >= 0
        ? (old.slice(i + 1).find((p) => live.has(p)) ?? old.slice(0, i).reverse().find((p) => live.has(p)))
        : paths[0];
      if (next === undefined) return;
      cursorPath = next;
      void tick().then(() => {
        const a = document.activeElement;
        // 入力欄（検索の欄など）からは、フォーカスを移さない（打っている途中に、結果や一覧へ移らない）
        if (typingIn(a)) return;
        const activePath = a?.closest?.<HTMLElement>('.file-explorer-item')?.dataset.path;
        if (a && a !== document.body && bodyEl?.contains(a) && activePath !== undefined && live.has(activePath)) return;
        const el = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].find((x) => x.dataset.path === next);
        el?.querySelector<HTMLElement>(ROW_SELECTOR)?.focus({ preventScroll: true });
      });
    });
  });
  // 見えなくなった項目は、選択から外す（見えないまま、削除・コピーなどの対象にしない）。
  // 一覧を読んでいる間は待つ（読み終えると出る項目を、先に選ぶことがある）
  $effect(() => {
    if (isDirLoading && !search.showingResults) return;
    const shown = new Set(navPaths);
    const paths = explorerSelection.paths();
    if (paths.every((p) => shown.has(p))) return;
    untrack(() => explorerSelection.replace(paths.filter((p) => shown.has(p))));
  });
  /** 項目の中の、押せる行（一覧の行と、検索結果の行） */
  const ROW_SELECTOR = '.file-explorer-row, .file-explorer-hit-row';
  /** 矢印で、項目を移る。動かしたら true（端で動かないときも、一覧の中なら true にして、画面のスクロールを止める） */
  function moveCursor(dir: 'up' | 'down' | 'left' | 'right', extend: boolean): boolean {
    const live = new Set(navPaths);
    const items = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].filter((el) => el.dataset.path !== undefined && live.has(el.dataset.path));
    if (items.length === 0) return false;
    const grid = dirView.view === 'grid';
    // 詳細の左右は、使わない
    if (!grid && (dir === 'left' || dir === 'right')) return false;
    const focused = document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('.file-explorer-item') : null;
    const last = cursorPath ?? explorerSelection.paths().at(-1) ?? null;
    let from = focused ? items.indexOf(focused) : -1;
    if (from < 0 && last !== null) from = items.findIndex((el) => el.dataset.path === last);
    let to: number;
    if (from < 0) to = dir === 'up' || dir === 'left' ? items.length - 1 : 0;
    else {
      const cols = gridColumns(items);
      const step = dir === 'up' ? -cols : dir === 'down' ? cols : dir === 'left' ? -1 : 1;
      to = from + step;
      // 検索中に一覧の先頭から上へ: 入力欄へ戻る
      if (to < 0 && search.open && searchInput) {
        searchInput.focus();
        return true;
      }
      if (to < 0 || to >= items.length) to = from;
    }
    const el = items[to];
    const path = el.dataset.path ?? '';
    cursorPath = path;
    // focus() に任せると、見えていない項目は、画面の真ん中までスクロールされてしまう。スクロールは、こちらで（最小限）行う
    el.querySelector<HTMLElement>(ROW_SELECTOR)?.focus({ preventScroll: true });
    scrollIntoViewBelowHeader(el);
    // 検索の結果は、操作が 1 件を対象にするので、複数は選ばない
    if (extend && !search.showingResults) explorerSelection.replace([...new Set([...explorerSelection.paths(), path])]);
    else explorerSelection.replace([path]);
    return true;
  }

  /** 項目を見える位置へスクロールする。詳細の見出し（上端に残る）に隠れないようにする */
  function scrollIntoViewBelowHeader(el: HTMLElement): void {
    scrollVertically(bodyEl, el, 'nearest');
    const head = bodyEl?.querySelector<HTMLElement>('.file-explorer-columns');
    if (!bodyEl || !head) return;
    const hide = head.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
    if (hide > 0) bodyEl.scrollTop -= hide;
  }

  function selectEdge(which: 'first' | 'last'): boolean {
    const items = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])];
    const el = which === 'first' ? items[0] : items.at(-1);
    if (!el) return false;
    const path = el.dataset.path ?? '';
    cursorPath = path;
    el.querySelector<HTMLElement>(ROW_SELECTOR)?.focus({ preventScroll: true });
    scrollIntoViewBelowHeader(el);
    explorerSelection.replace([path]);
    return true;
  }

  /** 検索の結果の後ろにある一覧は選ばない（見えないまま削除できてしまう） */
  function selectAllListed(): void {
    if (!search.showingResults) explorerSelection.selectAll(shownEntries.map((e) => e.path));
  }

  async function runHistory(way: 'undo' | 'redo'): Promise<void> {
    // One at a time (a confirmation may be open).
    if (explorerHistory.busy) return;
    const entry = explorerHistory.peek(way);
    const task = entry && entry.blocked === undefined ? explorerTasks.start(`${way === 'undo' ? '元に戻す' : 'やり直す'}: ${entry.label}`, entry.total ?? 1) : null;
    const notes: string[] = [];
    const showNotes = (): void => {
      if (notes.length > 0) host.toast(notes.join('。'), 'error');
    };
    try {
      const label = await explorerHistory[way]((done, total) => task?.progress(done, total), {
        confirm: (c) => host.confirm(c),
        note: (text) => notes.push(text),
        errorText: (e) => host.errorText(e),
      });
      if (label === null) {
        task?.done();
        host.toast(way === 'undo' ? '元に戻せる操作はありません' : 'やり直せる操作はありません');
      } else {
        task?.done();
        host.toast(`${way === 'undo' ? '元に戻しました' : 'やり直しました'}: ${label}`);
        showNotes();
      }
    } catch (e) {
      // Nothing went wrong in these cases, so no failed task is left in the list.
      if (e instanceof HistoryDeclinedError || e instanceof HistoryBlockedError || e instanceof HistoryBusyError) {
        if (task) explorerTasks.dismiss(task.id);
        showNotes();
        if (!(e instanceof HistoryDeclinedError)) host.toast(e.message, e instanceof HistoryBlockedError ? 'error' : 'info');
        return;
      }
      const msg = host.errorText(e);
      task?.fail(msg);
      showNotes();
      // An entry that keeps failing would block everything before it, so it can be given up on purpose.
      const forget = entry ? { label: '履歴から外す', run: () => explorerHistory.drop(entry) } : undefined;
      host.toast(`${way === 'undo' ? '元に戻せませんでした' : 'やり直せませんでした'}: ${msg}`, 'error', forget);
    }
  }

  // ---- Recording what was done, for undo ----

  const thisPlace = (): PlaceRef => ({ api, trash: explorer.caps.trash });
  /** Names a folder of this place in a confirmation */
  const whereText = (dir: string): string => shownName(shownPath(dir) || api.nativePath?.(dir) || (dir === '' ? labels.root : `${labels.root}/${dir}`));

  /** Records an item that was just created in this place */
  async function recordCreated(path: string, kind: 'file' | 'dir', again = true): Promise<void> {
    const place = thisPlace();
    const release = explorerHistory.hold();
    try {
      const snapshot = (await readTree(api, path).catch(() => null)) ?? undefined;
      explorerHistory.push(createEntry(api, path, kind, (p) => dirIndex.invalidate(p), { trash: place.trash, where: whereText, snapshot, again }));
    } finally {
      release();
    }
  }

  /** 入力中・名前の書き換え中・ダイアログやメニューが開いているときは、何もしない（そちらのキーを優先） */
  function runExplorerCommand(id: ExplorerHotkeyId): boolean {
    if (!bodyEl?.isConnected || renamingPath !== null) return false;
    const some = explorerSelection.count > 0;
    // 検索の結果を出している間は、後ろの一覧の項目を開かない・名前を変えない
    const target = cursorEntry ?? (some && !search.showingResults ? shownEntries.find((e) => explorerSelection.has(e.path)) ?? null : null);
    if (id === 'search') {
      if (search.open) searchInput?.select();
      else openSearch();
      return true;
    }
    if (id === 'clearSelection') {
      if (explorerSelection.count === 0) return false;
      explorerSelection.clear();
      return true;
    }
    if (id === 'moveUp' || id === 'moveDown' || id === 'moveLeft' || id === 'moveRight') {
      return moveCursor(id.replace('move', '').toLowerCase() as 'up' | 'down' | 'left' | 'right', false);
    }
    if (id === 'extendUp' || id === 'extendDown' || id === 'extendLeft' || id === 'extendRight') {
      return moveCursor(id.replace('extend', '').toLowerCase() as 'up' | 'down' | 'left' | 'right', true);
    }
    if (id === 'open' && target) {
      activateEntry(target);
      return true;
    }
    if (id === 'preview' && target && previewEntry(target)) return true;
    if (id === 'openWith' && target && api.openWith && target.kind === 'file') {
      const box = bodyEl.querySelector<HTMLElement>(`.file-explorer-item[data-path="${CSS.escape(target.path)}"]`)?.getBoundingClientRect();
      void openWithEntry(target, { x: (box?.left ?? 24) + 24, y: box?.bottom ?? 48 });
      return true;
    }
    if (id === 'rename' && target) {
      if (startRename(target)) return true;
      const why = renameBlock(target);
      if (why) host.toast(why, 'error');
      return false;
    }
    if (id === 'selectFirst') selectEdge('first');
    else if (id === 'selectLast') selectEdge('last');
    else if (id === 'selectAll') selectAllListed();
    else if (id === 'copy' && some && copyBlocked === null) copySelected();
    else if (id === 'cut' && some && cutBlocked === null) cutSelected();
    else if (id === 'paste' && canPaste && !pasting) void pasteAny();
    else if (id === 'trash' && some && deleteBlocked === null && !actionBusy) removeSelected();
    else if (id === 'delete' && some && deleteBlocked === null && !actionBusy) removeSelectedForever();
    else if (id === 'editPath') startPathEdit();
    else if (id === 'newFile' && canCreate) openMkdir();
    else if (id === 'viewDetails') setView('details');
    else if (id === 'viewGrid') setView('grid');
    else if (id === 'undo') void runHistory('undo');
    else if (id === 'redo') void runHistory('redo');
    else return false;
    return true;
  }

  /** 外（コマンドパレット等）から一覧の操作を実行する */
  export function runCommand(id: ExplorerHotkeyId): boolean {
    return runExplorerCommand(id);
  }

  function explorerKey(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || ev.isComposing || !explorerSelection.desktop || !bodyEl?.isConnected) return;
    if (renamingPath !== null || typingIn(ev.target)) return;
    if (document.querySelector('[role="dialog"], [role="menu"], .menu-backdrop')) return;
    const is = (id: ExplorerHotkeyId): boolean => matchesHotkey(ev, keysOf(id));
    const dir = is('moveUp') ? 'up' : is('moveDown') ? 'down' : is('moveLeft') ? 'left' : is('moveRight') ? 'right' : null;
    const extendDir = is('extendUp') ? 'up' : is('extendDown') ? 'down' : is('extendLeft') ? 'left' : is('extendRight') ? 'right' : null;
    if (dir || extendDir) {
      if (moveCursor((dir ?? extendDir)!, extendDir !== null && dir === null)) ev.preventDefault();
      return;
    }
    const some = explorerSelection.count > 0;
    const run = (f: () => void): void => {
      ev.preventDefault();
      f();
    };
    if (is('selectFirst')) run(() => selectEdge('first'));
    else if (is('selectLast')) run(() => selectEdge('last'));
    else if (is('selectAll')) run(selectAllListed);
    else if (is('copy') && some && copyBlocked === null) run(copySelected);
    else if (is('cut') && some && cutBlocked === null) run(cutSelected);
    else if (is('paste') && canPaste && !pasting) run(() => void pasteAny());
    else if (is('trash') && some && deleteBlocked === null && !actionBusy) run(removeSelected);
    else if (is('delete') && some && deleteBlocked === null && !actionBusy) run(removeSelectedForever);
    else if (is('editPath')) run(startPathEdit);
    else if (is('newFile') && canCreate) run(openMkdir);
    else if (is('viewDetails')) run(() => setView('details'));
    else if (is('viewGrid')) run(() => setView('grid'));
    // Holding the key must not run through the history (or through a notice that something cannot be undone).
    else if (is('undo')) run(() => void (ev.repeat || runHistory('undo')));
    else if (is('redo')) run(() => void (ev.repeat || runHistory('redo')));
  }
  function searchInputKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      closeSearch();
      return;
    }
    // Enter・↓: 入力欄を離れて、結果（絞り込んだ一覧）の先頭へ。そこからは、いつもの一覧と同じく、矢印で移って Enter で開く
    if ((ev.key === 'Enter' || ev.key === 'ArrowDown') && !ev.isComposing && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey) {
      ev.preventDefault();
      if (!selectEdge('first')) searchInput?.blur();
    }
  }
  // フォルダを変えたら、サブフォルダの検索は、新しいフォルダで探し直す（名前の絞り込みは、そのまま）
  $effect(() => {
    const dir = fileExplorer.dir;
    untrack(() => {
      if (search.open) search.refresh(dir);
    });
  });
  $effect(() => {
    if (!search.open) return;
    return untrack(() => host.addBack(() => search.close()));
  });
  const searchStatus = $derived.by(() => {
    if (!search.open || search.text.trim() === '') return '';
    if (search.error) return `検索できませんでした: ${search.error}`;
    if (!search.showingResults) return '';
    const n = search.mode === 'content' ? search.grepHits.length : search.hits.length;
    // 止めた理由（件数・調べる数・深さ・時間の上限）は、利用者には関係が無いので出さない。止まっていることだけを出す
    // While it runs, the loader follows the count (in the markup)
    if (search.running) return `${n} 件`;
    const partial = search.outcome?.partial;
    return n === 0 && !partial ? '見つかりません' : `${n} 件${partial ? '（検索停止中）' : ''}`;
  });
  function hitPlace(e: Entry): string {
    const dir = fileExplorer.dir;
    const rel = dir === '' ? e.path : e.path.startsWith(dir + '/') ? e.path.slice(dir.length + 1) : e.path;
    const p = parentOf(rel);
    if (p === '' || p === rel) return 'このフォルダ';
    const read = shownName(p);
    return shownPath(dir) === null ? read : read.replaceAll('/', '\\');
  }
  function activateHit(e: Entry): void {
    if (e.kind === 'dir') {
      closeSearch();
      fileExplorer.open(e.path);
      return;
    }
    openFile(e, search.mode === 'content' ? search.grepHits.map((h) => h.entry) : nameSearchHits);
  }
  function moreLines(e: Entry): void {
    void search.moreLines(e.path).catch((err: unknown) => host.toast(`読み込めませんでした: ${host.errorText(err)}`, 'error'));
  }
  function previewHit(ev: KeyboardEvent, e: Entry): void {
    if (!explorerSelection.desktop || !matchesHotkey(ev, keysOf('preview'))) return;
    if (previewEntry(e, search.mode === 'content' ? search.grepHits.map((h) => h.entry) : nameSearchHits)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }
  /** 選んでいる検索の結果（1 件のとき）。コピー・切り取り・削除のキーは、これが対象 */
  function selectedHit(): Entry | null {
    if (!search.showingResults || explorerSelection.count !== 1) return null;
    return nameSearchHits.find((e) => explorerSelection.has(e.path)) ?? null;
  }
  function hitContextMenu(ev: MouseEvent, e: Entry): void {
    ev.preventDefault();
    ev.stopPropagation();
    // タッチは選ばない。長押しの指を離したときのタップで、結果を開かない
    if (!explorerSelection.desktop) ctxByPress = true;
    else explorerSelection.replace([e.path]);
    cursorPath = e.path;
    ctx = { x: ev.clientX, y: ev.clientY, hit: e };
  }
  function copyHit(e: Entry, mode: 'copy' | 'move'): void {
    const item = transferItemOf(e);
    const blocked = mode === 'move' ? cutBlockedReason(rules, [item]) : copyBlockedReason([item]);
    if (blocked || (mode === 'copy' && item.path === rules.specialDir)) {
      host.toast(blocked ?? ruleTexts(rules).cutSkipped, 'error');
      return;
    }
    explorerBuffer.set(mode, [item]);
    syncToClipboard();
  }
  function setSearchMode(mode: 'name' | 'content'): void {
    search.mode = mode;
    search.refresh(fileExplorer.dir);
    void tick().then(() => searchInput?.focus());
  }
  async function revealHit(e: Entry): Promise<void> {
    closeSearch();
    fileExplorer.open(parentOf(e.path));
    await tick();
    // 移った先で、最初の項目や前に選んだ項目ではなく、見つけた項目を選ぶ
    revealNeeded = false;
    revealPath = null;
    if (explorerSelection.desktop) pendingFocus = { path: e.path, select: true };
    else explorerSelection.selectAll([e.path]);
  }

  // ---- 書き込み（アップロード・新しいフォルダ）。どの人も変えられる。変わったことは files.changed で全員に届く ----

  type UploadRow = { key: number; name: string; ratio: number; error: string | null; abort: (() => void) | null };
  let uploads = $state<UploadRow[]>([]);
  let uploadSeq = 0;
  let fileInput: HTMLInputElement | undefined = $state();

  /** 新しいファイル・フォルダを作れるか（特別なフォルダ（Rules.specialDir）の中は、ファイルだけ作れる） */
  const canCreate = $derived(writeBlockReason(vdir) === null);

  function dropUpload(key: number): void {
    const u = uploads.find((x) => x.key === key);
    u?.abort?.();
    uploads = uploads.filter((x) => x.key !== key);
  }

  // ---- 送る・移す・消す・戻すの範囲（置き場所） ----
  // 操作を始めたときの置き場所を一時記憶する。確認や応答を待つあいだに置き場所が変わったら、新しい置き場所へは書かない。
  // 変わったあとは、新しい置き場所の一覧のキャッシュ・選択には触らない（前の置き場所の結果は、その分だけ扱う）。

  const scopeName = labels.scope ?? '置き場所';
  const SERVER_CHANGED = `${scopeName}が変わったため、ここで止めました`;
  const UPLOAD_SCOPE_CHANGED = `${scopeName}が変わったためアップロードを中止しました`;

  type Scope = { url: string; alive: () => boolean };

  function beginScope(): Scope {
    const url = scopeSource.key();
    return { url, alive: () => scopeSource.key() === url };
  }

  class ServerChangedError extends Error {
    constructor() {
      super(SERVER_CHANGED);
      this.name = 'ServerChangedError';
    }
  }

  /** 範囲の外になっていたら投げる（書込の直前と応答のあとに置く。呼ぶ側の失敗として扱われる） */
  function assertScope(scope: Scope): void {
    if (!scope.alive()) throw new ServerChangedError();
  }

  /** 移動・コピーの API。範囲のあいだだけ呼べる（呼ぶ前と、応答のあとに確認する） */
  function scopedTransfer(scope: Scope): Pick<ExplorerApi, 'move' | 'moveMany' | 'copy' | 'copyMany'> {
    return {
      move: async (from, to, overwrite, signal) => {
        assertScope(scope);
        const r = await api.move(from, to, overwrite, signal);
        assertScope(scope);
        return r;
      },
      ...(api.moveMany
        ? {
            moveMany: async (pairs, signal) => {
              assertScope(scope);
              const r = await api.moveMany!(pairs, signal);
              assertScope(scope);
              return r;
            },
          }
        : {}),
      copy: async (from, to, overwrite, signal) => {
        assertScope(scope);
        const r = await api.copy(from, to, overwrite, signal);
        assertScope(scope);
        return r;
      },
      ...(api.copyMany
        ? {
            copyMany: async (pairs, signal) => {
              assertScope(scope);
              const r = await api.copyMany!(pairs, signal);
              assertScope(scope);
              return r;
            },
          }
        : {}),
    };
  }

  /** 送る 1 回分（複数件）の宛先。一覧は最初に 1 回だけ取る。成功したものはその一覧に追加して、後続の同名の確認に使う */
  type Batch = { dir: string; scope: Scope; entries: Map<string, Entry> };

  /** 宛先の一覧を用意する（未読なら取り直す）。範囲は今の置き場所。取れない・置き場所が変わったら null */
  async function beginBatch(dir: string): Promise<Batch | null> {
    const why = writeBlock(dir);
    if (why) {
      host.toast(why, 'error');
      return null;
    }
    const scope = beginScope();
    const entries = await fetchDestEntries(dir);
    if (!scope.alive()) {
      host.toast(SERVER_CHANGED, 'error');
      return null;
    }
    if (!entries) return null; // エラーは fetchDestEntries がトーストで通知済み
    return { dir, scope, entries: new Map(entries) };
  }

  async function onPicked(e: Event): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const picked = [...(input.files ?? [])];
    input.value = '';
    if (picked.length === 0) return;
    // 開いたフォルダに送る（途中でフォルダを移っても、最初のフォルダへ送る）
    const batch = await beginBatch(fileExplorer.dir);
    if (batch) await sendAll(batch, picked);
  }

  /** 並んだ件を順に送る。範囲（置き場所）が変わったら、残りは送らない（変わったことは sendOne が通知する） */
  async function sendAll(batch: Batch, files: File[]): Promise<(string | null)[]> {
    const task = files.length > 0 ? explorerTasks.start(`${dropName(batch.dir, labels.root)} へ ${files.length}項目をアップロード`, files.length) : null;
    const sent: (string | null)[] = [];
    for (let idx = 0; idx < files.length; idx++) {
      if (!batch.scope.alive() || explorerTasks.closing) break;
      sent.push(await sendOne(batch.dir, files[idx], batch));
      task?.progress(idx + 1, files.length, files[idx].name);
    }
    task?.done();
    return sent;
  }

  /**
   * 1 件を送る。同名があれば確認してから上書きする（確認なしには上書きしない）。送れたらそのパス、送らなかった・失敗は null。
   * batch が無いときは、宛先の一覧を取り直してから同名を確認する（クリップボードの 1 件など）。
   */
  async function sendOne(dir: string, file: File, batch?: Batch): Promise<string | null> {
    const why = writeBlock(dir);
    if (why) {
      host.toast(why, 'error');
      return null;
    }
    uploads.push({ key: ++uploadSeq, name: file.name, ratio: 0, error: null, abort: null });
    const row = uploads[uploads.length - 1];
    const scope = batch?.scope ?? beginScope();
    const entries = batch ? batch.entries : await fetchDestEntries(dir);
    if (!scope.alive()) {
      dropUpload(row.key);
      host.toast(SERVER_CHANGED, 'error');
      return null;
    }
    if (!entries) {
      dropUpload(row.key);
      return null;
    }
    const plan = planUpload(rules, dir, file.name, { kind: 'ok', entries });
    if (plan.kind === 'blocked') {
      row.error = plan.message;
      return null;
    }
    if (plan.kind === 'overwrite' && !(await host.confirm(overwriteConfirm(rules, plan.path)))) {
      dropUpload(row.key);
      return null;
    }
    // 確認を待つあいだに置き場所が変わっていたら、送らない
    if (!scope.alive()) {
      dropUpload(row.key);
      host.toast(SERVER_CHANGED, 'error');
      return null;
    }
    const h = api.upload(plan.path, file, (r) => (row.ratio = r));
    row.abort = h.abort;
    const release = explorerHistory.hold();
    try {
      await h.promise;
      explorerHistory.pushBarrier(`${plan.kind === 'overwrite' ? '上書き' : '取り込み'}: ${shownBase(plan.path)}`);
      dropUpload(row.key);
      if (!scope.alive()) {
        // 送ったのは前の置き場所。新しい置き場所の一覧のキャッシュには触らない
        host.toast(SERVER_CHANGED, 'error');
        return null;
      }
      dirIndex.invalidate(plan.path);
      if (batch) {
        const name = baseName(plan.path);
        batch.entries.set(name, { name, path: plan.path, kind: 'file', size: file.size, modified: Date.now(), mime: file.type || null, });
      }
      return plan.path;
    } catch (err) {
      // 中止（×で消した）は、失敗として出さない
      if (!uploads.some((x) => x.key === row.key)) return null;
      row.abort = null;
      const aborted = err && typeof err === 'object' && (err as { code?: unknown }).code === 'aborted';
      if (aborted) dropUpload(row.key);
      else row.error = host.errorText(err);
      return null;
    } finally {
      release();
    }
  }


  let pasting = $state(false);

  /** 他の置き場所でコピー・切り取りしたものが、自分のバッファより新しければ、それ（貼り付けは、置き場所をまたいで運ぶ） */
  const foreignPaste = $derived.by((): ForeignPaste | null => {
    const f = explorer.foreign();
    return f && f.items.length > 0 && (explorerBuffer.empty || f.at > explorerBuffer.at) ? f : null;
  });

  async function paste(dir: string = fileExplorer.dir): Promise<void> {
    if (foreignPaste) return pasteForeign(foreignPaste, dir);
    const mode = explorerBuffer.mode;
    if (pasting || !mode || explorerBuffer.empty) return;
    pasting = true;
    try {
      await transferInScope(mode, [...explorerBuffer.items], dir);
    } finally {
      pasting = false;
    }
  }

  /** 他の置き場所の項目を、このフォルダへ運ぶ（中身を読んで送る。同名は運ばない） */
  async function pasteForeign(f: ForeignPaste, dir: string): Promise<void> {
    if (pasting) return;
    const why = writeBlock(dir);
    if (why) {
      host.toast(why, 'error');
      return;
    }
    pasting = true;
    const verb = f.op === 'move' ? '移動' : 'コピー';
    const ctl = new AbortController();
    const task = explorerTasks.start(`${f.label} から ${f.items.length}項目を${verb}`, f.items.length, () => ctl.abort());
    host.toast(`${f.label} から ${f.items.length} 件を${verb}しています…`);
    const release = explorerHistory.hold();
    let applied: CrossApplied[] = [];
    const dest: CrossSource = { api, urls: explorer.urls, index: dirIndex, trash: explorer.caps.trash };
    const errorText = (e: unknown): string => host.errorText(e);
    try {
      const r = await crossTransfer({
        op: f.op,
        items: f.items,
        destDir: dir,
        from: f.source,
        to: dest,
        errorText,
        onItem: (done, total, name) => task.progress(done, total, name),
        onApplied: (list) => {
          applied = list;
        },
        signal: ctl.signal,
      });
      if (f.op === 'move') f.done(r.done);
      recordCross(f, dest, r, applied);
      if (r.failed.length > 0) {
        const msg = leftoverText(r.failed.map(({ path, message }) => `「${shownBase(path)}」: ${message}`).join('。'), r.leftovers);
        task.fail(msg);
        host.toast(`${r.aborted ? `${verb}を中止しました。` : ''}${r.failed.length} 件を${verb}できませんでした: ${msg}`, 'error');
      } else if (r.aborted) {
        host.toast(leftoverText(cancelledText(verb, r.done.length), r.leftovers), r.leftovers ? 'error' : 'info');
      } else {
        task.done();
        if (r.skipped.length > 0) host.toast(`同じ名前があるので、${r.skipped.length} 件を${verb}しませんでした`, 'error');
        else host.toast(`${r.done.length} 件を${verb}しました`);
      }
    } catch (e) {
      if (ctl.signal.aborted) {
        host.toast(`${verb}を中止しました`);
      } else {
        task.fail(host.errorText(e));
        host.toast(host.errorText(e), 'error');
      }
    } finally {
      release();
      pasting = false;
    }
  }

  const cancelledText = (verb: string, done: number): string => `${verb}を中止しました${done > 0 ? `（終わっていた ${done} 件は、そのまま残しています）` : ''}`;

  /** Pushes one entry for one operation. What cannot be undone is told on undo, or becomes a barrier when nothing else can be undone */
  function pushParts(label: string, parts: readonly HistoryEntry[], stays: readonly string[]): void {
    if (parts.length > 0) explorerHistory.push(groupEntry(parts.length === 1 ? parts[0].label : label, parts, stays.length > 0 ? stays.join('。') : undefined));
    else if (stays.length > 0) explorerHistory.pushBarrier(label, stays.join('。'));
  }

  /** Records a paste from another place: finished items, cut items whose source stayed, and what could not be cleaned up */
  function recordCross(f: ForeignPaste, dest: CrossSource, r: CrossResult, applied: readonly CrossApplied[]): void {
    const ctx = { from: f.source, to: dest, errorText: (e: unknown) => host.errorText(e), where: whereText };
    const parts: HistoryEntry[] = [];
    if (applied.length > 0) parts.push(f.op === 'move' ? crossMoveEntry(ctx, applied) : crossCopyEntry(ctx, applied));
    // Never turn a cut that failed to remove its source into a copy entry: Ctrl+Z must keep both sides intact.
    const whole = (r.copied ?? []).filter((c) => c.sourceIntact);
    const broken = (r.copied ?? []).filter((c) => !c.sourceIntact);
    const stays: string[] = [];
    if (whole.length > 0) stays.push(`${namesText(whole.map((c) => c.to))}は、元を削除できなかったため、元と貼り付け先の両方に残っています`);
    if (broken.length > 0) stays.push(`${namesText(broken.map((c) => c.to))}は、元の一部が消えている場合があるため、元と貼り付け先の両方に残っています`);
    if (r.leftovers) stays.push(`途中までのコピー${namesText(r.leftovers)}が、貼り付け先に残っています`);
    pushParts(`${f.op === 'move' ? '移動' : 'ペースト'}: ${f.items.length} 件`, parts, stays);
  }

  // ---- OS のクリップボードとの同期 ----
  // コピー・切り取りは、項目を OS のクリップボードにもファイルとして書く（置き場所ができるとき）。
  // 貼り付けは、クリップボードにこちらが書いた印がまだあればバッファを、
  // 他でコピーし直していれば（ファイル・画像・文字）そちらを、開いているフォルダへ送る（文字は .txt のファイルにする）。
  // OS にファイルとして書けないとき（WebDAV・Android など）は、コピーした時点のクリップボードの中身を控えておき、
  // 貼るときに今の中身と比べる。同じならバッファ、違えばクリップボード

  async function clipSignature(): Promise<string> {
    const text = await host.clipboard.readText();
    if (text) return `t:${text}`;
    const img = await host.clipboard.readImage();
    return img ? `i:${img.type}:${img.size}` : '';
  }

  /** バッファが、貼るときの元になるか（OS と結び付いていないなら常に。結び付いているなら、クリップボードがコピーしたときのままのときだけ） */
  async function bufferIsPasteSource(): Promise<boolean> {
    if (foreignPaste) return true;
    if (explorerBuffer.empty) return false;
    const mine = explorerBuffer.clipToken;
    if (mine !== null) return (await host.clipboard.files?.token()) === mine;
    const snap = explorerBuffer.clipSnapshot;
    if (snap !== null) return (await clipSignature()) === snap;
    return true;
  }

  /** クリップボードに何があるか（貼り付けを押せるか） */
  let clip = $state<ClipboardPeek>({ text: false, image: false });
  async function refreshClip(): Promise<void> {
    clip = await host.clipboard.peek();
  }
  const canPaste = $derived(!explorerBuffer.empty || foreignPaste !== null || clip === 'unknown' || clip.text || clip.image);

  // 貼り付けのボタンに少しのあいだ乗せると、貼る予定の内容を一覧で見せる（項目の名前・画像・文字の先頭）。貼り付けと同じ順で、何を貼るか決める
  type PastePreview = { kind: 'items'; op: TransferOp; names: string[]; total: number } | { kind: 'image'; url: string } | { kind: 'text'; text: string; more: boolean } | { kind: 'empty' };
  let pastePreview = $state<PastePreview | null>(null);
  let pastePreviewTimer: ReturnType<typeof setTimeout> | undefined;
  let pastePreviewSeq = 0;
  const PREVIEW_DELAY_MS = 400;
  const PREVIEW_NAMES = 8;
  const PREVIEW_TEXT = 400;
  function bufferPreview(): PastePreview {
    const f = foreignPaste;
    const items = f ? f.items : explorerBuffer.items;
    return { kind: 'items', op: f ? f.op : (explorerBuffer.mode ?? 'copy'), names: items.slice(0, PREVIEW_NAMES).map((i) => dropName(i.path, labels.root)), total: items.length };
  }
  async function loadPastePreview(): Promise<PastePreview> {
    if (await bufferIsPasteSource()) return bufferPreview();
    const text = await host.clipboard.readText();
    const img = await host.clipboard.readImage();
    if (img) return { kind: 'image', url: URL.createObjectURL(img) };
    if (text) return { kind: 'text', text: text.slice(0, PREVIEW_TEXT), more: text.length > PREVIEW_TEXT };
    if (!explorerBuffer.empty) return bufferPreview();
    return { kind: 'empty' };
  }
  function showPastePreview(): void {
    clearTimeout(pastePreviewTimer);
    if (!canPaste || pasting) return;
    const seq = ++pastePreviewSeq;
    pastePreviewTimer = setTimeout(() => {
      void loadPastePreview().then((p) => {
        if (seq !== pastePreviewSeq) {
          if (p.kind === 'image') URL.revokeObjectURL(p.url);
          return;
        }
        pastePreview = p;
      });
    }, PREVIEW_DELAY_MS);
  }
  function hidePastePreview(): void {
    clearTimeout(pastePreviewTimer);
    pastePreviewSeq++;
    if (pastePreview?.kind === 'image') URL.revokeObjectURL(pastePreview.url);
    pastePreview = null;
  }

  onMount(() => {
    // 戻るの履歴は、パネルを開いたところから数える
    if (!props.keepHistory) fileExplorer.forgetHistory();
    // 置き場所が変わったら、進行中の選択項目への操作の印を外す（古い操作の終わりは、新しい操作の印に触らない）
    const unsubServer = scopeSource.onChange(() => {
      action = null;
    });
    void refreshClip();
    const onFocus = () => void refreshClip();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshClip();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    document.addEventListener('paste', onPasteEvent);
    // Linux デスクトップ（Tauri/WebKitGTK）では HTML5 の dragover/drop でファイルが届かないので、
    // Tauri のネイティブイベントを使う:
    //   - listenNativeDrop: hover の enter/over/leave で externalDragOver を更新（ハイライト用）
    //     ハイライトは最前面要素が .file-explorer に属するときだけ。position=null は fail closed
    //   - listenOsDrop: 実際のドロップ（os-drop カスタムイベント）。position + elementFromPoint で対象判定
    //     宛先は data-drop-dir 属性（フォルダ行・パンくず）またはカレントフォルダ
    //     他の view への drop は release せずそのまま（別の view がclaim/releaseする）
    // async 登録の失敗はトーストで通知。destroy 後に登録完了した場合は即 unlisten（リーク防止）
    let destroyed = false;
    let unlistenHover: (() => void) | undefined;
    let unlistenOsDropFn: (() => void) | undefined;
    let unlistenOwnDropFn: (() => void) | undefined;
    let unlistenDragEndFn: (() => void) | undefined;
    const onViewportReset = (ev?: Event) => {
      // L1: Do not tear down an active PC drag card on transient blur/resize events.
      if ((ev?.type === 'blur' || ev?.type === 'resize') && (dragItems !== null || pcOsDrag !== null)) {
        stopDragAutoScroll();
        return;
      }
      if (dragAnim.isActive) dragAnim.reset();
      stopDragAutoScroll();
      pcOsDrag = null;
      clearAndroidDragState();
    };
    const onVisibilityReset = () => {
      if (document.visibilityState === 'hidden') onViewportReset();
    };
    window.addEventListener('resize', onViewportReset);
    window.addEventListener('orientationchange', onViewportReset);
    window.addEventListener('blur', onViewportReset);
    document.addEventListener('visibilitychange', onVisibilityReset);
    const androidOs = host.platform.osName() === 'android';
    const desktopOs = host.platform.osName() === 'windows' || host.platform.osName() === 'linux';
    if (desktopOs && host.osDrop.listenDragEnd) {
      host.osDrop.listenDragEnd((ev) => {
        const cur = pcOsDrag;
        if (!cur || (ev.dragId && ev.dragId !== cur.dragId)) return;
        pcOsDrag = null;
        const droppedInApp = cur.dragId === ownOsDragId && pcDragDropHandled;
        finishOsDrag(cur.dragId);
        if (cur.dropHandled || droppedInApp) return;
        if (!ev.accepted && cur.inWindow) {
          void dragAnim.dropBack(cur.lastPos);
        } else {
          dragAnim.restoreRows(cur.token);
        }
      }).then((u) => {
        if (destroyed) u();
        else unlistenDragEndFn = u;
      }).catch(() => {});
    }
    if (host.platform.isLinuxDesktop() || androidOs) {
      host.osDrop.listenNative((ev) => {
        if (ev.type === 'enter' || ev.type === 'over') {
          // position=null は fail closed（ハイライトしない）
          if (!ev.position) {
            externalDragOver = false;
            if (androidOs) {
              dragTarget = null;
              dropHint.hide();
            }
            return;
          }
          const el = document.elementFromPoint(ev.position.x, ev.position.y);
          const inExplorer = !!el?.closest('.file-explorer');
          if (!androidOs) {
            externalDragDepth = inExplorer ? 1 : 0;
            externalDragOver = inExplorer;
            if (!inExplorer) {
              dragTarget = null;
              dropHint.hide();
              return;
            }
            const dirEl = el?.closest<HTMLElement>('[data-drop-dir]');
            const destDir = dirEl?.dataset.dropDir ?? fileExplorer.dir;
            dragTarget = dirEl?.dataset.dropDir !== undefined
              ? (dirEl.classList.contains('file-explorer-crumb') ? '__crumb__' + dirEl.dataset.dropDir : dirEl.dataset.dropDir)
              : '';
            dropHint.show({ clientX: ev.position.x, clientY: ev.position.y }, dropHint.label(dropName(destDir, labels.root), 'copy'));
            return;
          }
          externalDragDepth = 0;
          externalDragOver = false;
          if (!inExplorer) {
            dragTarget = null;
            dropHint.hide();
            return;
          }
          const dirEl = el?.closest<HTMLElement>('[data-drop-dir]');
          const destDir = dirEl?.dataset.dropDir ?? fileExplorer.dir;
          if (ev.own) {
            androidDragOsStarted = true;
            if (ev.position) {
              lastAndroidDragPos = ev.position;
              if (androidDragStartPos && Math.hypot(ev.position.x - androidDragStartPos.x, ev.position.y - androidDragStartPos.y) >= ANDROID_DRAG_DISTANCE) {
                androidDragMoved = true;
                flushMixedSelectionToast();
              }
              dragAnim.move(ev.position.x, ev.position.y);
            }
            const own = getOwnDrag(ev.dragId);
            const samePlace = own !== null && isOwnPlace(own);
            if (samePlace && own.items.every((i) => isNoopDrop(i, destDir))) {
              dragTarget = null;
              dropHint.hide();
              return;
            }
            dragTarget = dirEl?.dataset.dropDir !== undefined
              ? (dirEl.classList.contains('file-explorer-crumb') ? '__crumb__' + dirEl.dataset.dropDir : dirEl.dataset.dropDir)
              : '';
            if (samePlace) {
              dropHint.showMove({ clientX: ev.position.x, clientY: ev.position.y, ctrlKey: false }, dropName(destDir, labels.root), true);
            } else {
              dropHint.show({ clientX: ev.position.x, clientY: ev.position.y }, dropHint.label(dropName(destDir, labels.root), 'copy'), true);
            }
            return;
          }
          dragTarget = dirEl?.dataset.dropDir !== undefined
            ? (dirEl.classList.contains('file-explorer-crumb') ? '__crumb__' + dirEl.dataset.dropDir : dirEl.dataset.dropDir)
            : '';
          dropHint.show({ clientX: ev.position.x, clientY: ev.position.y }, dropHint.label(dropName(destDir, labels.root), 'copy'), true);
        } else if (ev.type === 'leave' || ev.type === 'drop') {
          externalDragDepth = 0;
          externalDragOver = false;
          dragTarget = null;
          dropHint.hide();
        }
      }).then((u) => {
        if (destroyed) u(); // destroy 後に登録完了 → 即 unlisten
        else unlistenHover = u;
      }).catch((e) => {
        if (!destroyed) host.toast(`ホバーイベントを受け取れませんでした: ${host.errorText(e)}`, 'error');
      });

      if (androidOs && host.osDrop.listenOwnDrop) {
        host.osDrop.listenOwnDrop(async (ev) => {
          externalDragOver = false;
          externalDragDepth = 0;
          dragTarget = null;
          dropHint.hide();
          const pos = ev.position;
          const rotated = ev.rotated === true;
          const moved =
            ev.moved === true ||
            (!rotated &&
              (androidDragMoved ||
                (pos !== null &&
                  androidDragStartPos !== null &&
                  Math.hypot(pos.x - androidDragStartPos.x, pos.y - androidDragStartPos.y) >= ANDROID_DRAG_DISTANCE) ||
                (ev.moved === undefined && androidDragStartPos === null)));
          clearAndroidDragState();
          ownDropTakenDragId = ev.dragId;
          if (!pos) {
            void dragAnim.dropBack(lastAndroidDragPos);
            return;
          }
          const target = document.elementFromPoint(pos.x, pos.y);
          if (!target?.closest('.file-explorer')) {
            void dragAnim.dropBack(pos);
            return;
          }
          const own = claimOwnDrag(ev.dragId);
          // Lifting without moving must never trigger a move/copy (even in search results or over row edges).
          if (!own || !moved) {
            void dragAnim.dropBack(pos);
            return;
          }
          const dirEl = target.closest<HTMLElement>('[data-drop-dir]');
          const destDir = dirEl?.dataset.dropDir ?? fileExplorer.dir;
          const serverUrl = scopeSource.key();
          const samePlace = isOwnPlace(own);
          if (samePlace && own.items.every((i) => isNoopDrop(i, destDir))) {
            void dragAnim.dropBack(pos);
            return;
          }
          const targetEl = dirEl?.closest<HTMLElement>('.file-explorer-item, .file-explorer-crumb') ?? dirEl ?? null;
          const dragToken = dragAnim.currentToken;
          void dragAnim.dropInto(targetEl, pos, { keepDimmed: samePlace });
          if (samePlace) {
            await performInternalTransfer('move', own.items, destDir, true, true, dragToken);
            return;
          }
          dragAnim.restoreRows(dragToken);
          const why = writeBlock(destDir);
          if (why) {
            host.toast(why, 'error');
            return;
          }
          const ctl = new AbortController();
          const task = explorerTasks.start(`${own.label} から ${own.items.length}項目をコピー`, own.items.length, () => ctl.abort());
          const release = explorerHistory.hold();
          const dest: CrossSource = { api, urls: explorer.urls, index: dirIndex, trash: explorer.caps.trash };
          try {
            const r = await crossTransfer({
              op: 'copy',
              items: own.items,
              destDir,
              from: own.source,
              to: dest,
              errorText: (e) => host.errorText(e),
              onItem: (done, total, name) => task.progress(done, total, name),
              signal: ctl.signal,
            });
            if (r.done.length > 0) explorerHistory.pushBarrier(`コピー: ${r.done.length} 件`);
            if (r.failed.length > 0) {
              const msg = r.failed.map(({ path, message }) => `「${shownBase(path)}」: ${message}`).join('。');
              task.fail(msg);
              host.toast(`${r.failed.length} 件をコピーできませんでした: ${msg}`, 'error');
            } else if (r.aborted) {
              host.toast(cancelledText('コピー', r.done.length));
            } else {
              task.done();
              if (r.skipped.length > 0) host.toast(`同じ名前があるので、${r.skipped.length} 件をコピーしませんでした`, 'error');
            }
            if (fileExplorer.dir === destDir && scopeSource.key() === serverUrl) {
              const landed = r.done.map((i) => childPath(destDir, baseName(i)));
              if (landed.length > 0) pendingSelect = { dir: destDir, scopeKey: serverUrl, paths: landed };
            }
          } catch (e) {
            if (ctl.signal.aborted) host.toast('コピーを中止しました');
            else {
              task.fail(host.errorText(e));
              host.toast(host.errorText(e), 'error');
            }
          } finally {
            release();
          }
        }).then((u) => {
          if (destroyed) u();
          else unlistenOwnDropFn = u;
        }).catch(() => {});
      }

      if (androidOs && host.osDrop.listenDragEnd) {
        host.osDrop.listenDragEnd((ev) => {
          if (ownDropTakenDragId && ownDropTakenDragId === ev.dragId) {
            ownDropTakenDragId = null;
            return;
          }
          ownDropTakenDragId = null;
          clearAndroidDragState();
          // 他のアプリへはフォルダを渡せない。アプリの外で離したら、黙って終わらせずにそのことを表示する
          if (ev.outside && getOwnDrag(ev.dragId)?.items.some((i) => i.kind === 'dir')) host.toast('フォルダは他のアプリに渡せません', 'error');
          if (!ev.accepted && dragAnim.isActive && document.visibilityState === 'visible' && document.hasFocus()) {
            void dragAnim.dropBack(lastAndroidDragPos);
          } else {
            dragAnim.reset();
          }
        }).then((u) => {
          if (destroyed) u();
          else unlistenDragEndFn = u;
        }).catch(() => {});
      }

      host.osDrop.listen(async (ev) => {
        externalDragOver = false;
        externalDragDepth = 0;
        if (androidOs) {
          dragTarget = null;
          dropHint.hide();
          clearAndroidDragState();
        }
        if (ev.id === null) {
          if (ev.error) host.toast(`ドロップを受け取れませんでした: ${ev.error}`, 'error');
          return;
        }
        const id = ev.id;
        const releaseDrop = async () => {
          await host.osDrop.release(id).catch((e) => { host.toast(`ドロップのリリースに失敗しました: ${host.errorText(e)}`, 'error'); });
        };
        // position=null は fail closed（どこへの drop か分からない → 受けない）
        const pos = ev.position;
        if (!pos) {
          // Android has a single view, so unused drop sessions must be released immediately.
          if (androidOs) await releaseDrop();
          return;
        }
        // 最前面の要素がこの .file-explorer に属するか確認。前面のダイアログ等も拒否
        const target = document.elementFromPoint(pos.x, pos.y);
        if (!target?.closest('.file-explorer')) {
          if (androidOs) await releaseDrop();
          return;
        }
        // await 前に destDir・serverUrl をキャプチャ
        const dirEl = target.closest<HTMLElement>('[data-drop-dir]');
        const destDir = dirEl?.dataset.dropDir ?? fileExplorer.dir;
        const serverUrl = scopeSource.key();
        // L10: Fail fast before staging into cache when native-path drops cannot be written here.
        if (androidOs && host.osDrop.nativePaths && !api.copyLocalFile && !api.putNative) {
          host.toast('この場所にはドロップできません', 'error');
          await releaseDrop();
          return;
        }
        let cancelled = false;
        const prepTask = androidOs
          ? explorerTasks.start(`${dropName(destDir, labels.root)} へのドロップを準備中`, 0, () => {
              cancelled = true;
              void host.osDrop.release(id).catch(() => {});
            })
          : null;
        const closePrep = () => {
          if (!prepTask) return;
          prepTask.done();
          explorerTasks.dismiss(prepTask.id);
        };
        try {
          const { entries, skipped } = await host.osDrop.entries(id);
          closePrep();
          if (cancelled) return;
          if (scopeSource.key() !== serverUrl) {
            host.toast(UPLOAD_SCOPE_CHANGED, 'error');
            return;
          }
          if (skipped.length > 0) host.toast(`読み込めなかった項目があります（${skipped[0]}${skipped.length > 1 ? ' 他' : ''}）`, 'error');
          await uploadOsDropEntries(entries, destDir, serverUrl);
        } catch (err) {
          closePrep();
          if (!cancelled) host.toast(`ドロップを処理できませんでした: ${host.errorText(err)}`, 'error');
        } finally {
          // release は必ず呼ぶ（他 view のIDは触らない: このハンドラで受けたIDのみ）
          if (!cancelled) await releaseDrop();
        }
      }).then((u) => {
        if (destroyed) u();
        else unlistenOsDropFn = u;
      }).catch((e) => {
        if (!destroyed) host.toast(`OS ドロップのリスナーを登録できませんでした: ${host.errorText(e)}`, 'error');
      });
    }
    return () => {
      destroyed = true;
      unsubServer();
      stopDragAutoScroll();
      clearAndroidDragState();
      dragAnim.destroy();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('resize', onViewportReset);
      window.removeEventListener('orientationchange', onViewportReset);
      window.removeEventListener('blur', onViewportReset);
      document.removeEventListener('visibilitychange', onVisibilityReset);
      document.removeEventListener('visibilitychange', onVisible);
      document.removeEventListener('paste', onPasteEvent);
      unlistenHover?.();
      unlistenOsDropFn?.();
      unlistenOwnDropFn?.();
      unlistenDragEndFn?.();
    };
  });

  /**
   * バッファを OS のクリップボードと結び付ける（詳細は上の「OS のクリップボードとの同期」）。
   * クリップボードは、クリック・タップの処理の中でないと読めないことがあるので、その中で呼ぶ
   */
  function syncToClipboard(): void {
    const files = host.clipboard.files;
    const mode = explorerBuffer.mode;
    const paths = explorerBuffer.items.map((i) => i.path);
    // 書いている間にバッファを入れ替えていないか
    const same = (): boolean => explorerBuffer.mode === mode && explorerBuffer.items.map((i) => i.path).join('\n') === paths.join('\n');
    const snapshot = (): Promise<void> =>
      clipSignature().then((sig) => {
        if (same()) explorerBuffer.clipSnapshot = sig;
      });
    const done = (): void => void refreshClip();
    if (mode === null) return done();
    if (!files) {
      void snapshot().finally(done);
      return;
    }
    const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    void files
      .write(paths, mode, token)
      .then(async (ok) => {
        if (!ok) await snapshot();
        else if (same()) explorerBuffer.clipToken = token;
      })
      .finally(done);
  }

  async function pasteAny(dir: string = fileExplorer.dir): Promise<void> {
    if (pasting) return;
    if (await bufferIsPasteSource()) return paste(dir);
    await pasteWith(dir, await host.clipboard.readText(), [], () => host.clipboard.readImage());
  }

  /**
   * クリップボードの中身（files・text・画像）から貼る。ファイルとして書いた印がまだあれば、またはコピーしたときの中身のままなら（コピーしたまま）、バッファ。
   * そうでないとき、OS のファイルがあればそれ。無ければ画像、文字（.txt）の順。どれも無ければバッファ
   */
  async function pasteWith(dir: string, text: string | null, files: File[], image: () => Promise<File | null>): Promise<void> {
    if (foreignPaste) return paste(dir);
    if (explorerBuffer.tracked && (await bufferIsPasteSource())) return paste(dir);
    if (files.length > 0) {
      const batch = await beginBatch(dir);
      if (!batch) return;
      const sent = await sendAll(batch, files);
      if (sent.length === 1) renameAfterPaste(dir, sent[0]);
      return;
    }
    if (!explorerBuffer.empty && !explorerBuffer.tracked) return paste(dir);
    const img = await image();
    if (img) return renameAfterPaste(dir, await sendOne(dir, img));
    if (text) return renameAfterPaste(dir, await sendOne(dir, new File([text], host.clipboard.textName(), { type: 'text/plain' })));
    if (!explorerBuffer.empty) return paste(dir);
    host.toast('クリップボードに貼り付けられるものがありません');
  }

  /**
   * クリップボードから貼った 1 件は、すぐ名前の書き換えに入る（画像・文字は仮の名前で送るので）。
   * 一覧に出たところで入力欄に替わる。送っている間に別のフォルダへ移っていたら何もしない
   */
  function renameAfterPaste(dir: string, path: string | null): void {
    if (!path || fileExplorer.dir !== dir || !renameAllowed(rules, path).ok || writeBlock(dir)) return;
    renamingPath = path;
    renameTo = shownBase(path);
    renameError = null;
  }

  /** Ctrl+V（入力欄の外）。OS のファイル（エクスプローラーでコピーしたもの）もここで受け取れる */
  function onPasteEvent(ev: ClipboardEvent): void {
    const t = ev.target;
    if (t instanceof HTMLElement && (t.isContentEditable || t.closest('input, textarea, [contenteditable="true"]'))) return;
    ev.preventDefault();
    const files = [...(ev.clipboardData?.files ?? [])];
    const text = ev.clipboardData?.getData('text/plain') || null;
    // Linux の WebKitGTK は、画像のペーストで files が空になることがある
    void pasteWith(fileExplorer.dir, text, files, host.platform.isLinuxDesktop() ? () => host.clipboard.readNativeImage() : async () => null);
  }


  /** hit があれば、その検索の結果のメニュー。item が真なら、選んでいる項目のメニュー（マウスの右クリック）。どちらでもなければ、空きスペースのメニュー */
  let ctx = $state.raw<{ x: number; y: number; item?: boolean; hit?: Entry } | null>(null);
  /** プロパティで見ている項目（複数を選んだら、その全部） */
  let propsEntries = $state.raw<Entry[] | null>(null);
  let ctxTimer: ReturnType<typeof setTimeout> | undefined;
  let ctxFrom: { x: number; y: number } | null = null;
  /** 長押しでメニューを出した直後（指を離したときのタップで、出たメニューの幕を押して閉じないように） */
  let ctxByPress = false;

  function isEmptySpot(t: EventTarget | null): boolean {
    return t instanceof Element && !t.closest('.file-explorer-item, .file-explorer-menu, .menu-backdrop, .file-explorer-columns, button, a, input, textarea');
  }

  function openCtx(x: number, y: number, item = false): void {
    ctx = { x, y, item };
    void refreshClip();
  }

  function runCtx(fn: () => void): void {
    ctx = null;
    fn();
  }

  /** 結果は、メニューを閉じる前に受け取る（閉じたあとは、メニューの値を読めない） */
  function runHit(hit: Entry, fn: (e: Entry) => void): void {
    ctx = null;
    fn(hit);
  }

  function bodyPressStart(ev: PointerEvent): void {
    if (props.cover || ev.pointerType === 'mouse' || !isEmptySpot(ev.target)) return;
    ctxByPress = false;
    ctxFrom = { x: ev.clientX, y: ev.clientY };
    clearTimeout(ctxTimer);
    ctxTimer = setTimeout(() => {
      const at = ctxFrom;
      ctxFrom = null;
      if (!at) return;
      ctxByPress = true;
      vibrate(15);
      openCtx(at.x, at.y);
    }, LONG_PRESS_MS);
  }

  function bodyPressMove(ev: PointerEvent): void {
    if (!ctxFrom) return;
    if (Math.abs(ev.clientX - ctxFrom.x) > 8 || Math.abs(ev.clientY - ctxFrom.y) > 8) bodyPressEnd();
  }

  function bodyPressEnd(): void {
    clearTimeout(ctxTimer);
    ctxFrom = null;
  }

  /** 長押しでメニューを出したあと、指を離したときのタップ（クリック）を出さない */
  function bodyTouchEnd(ev: TouchEvent): void {
    if (!ctxByPress) return;
    ctxByPress = false;
    ev.preventDefault();
  }

  /** 右クリック（Android の長押しで出ることもある）。空きスペースならメニューを出す */
  function bodyContextMenu(ev: MouseEvent): void {
    if (!isEmptySpot(ev.target)) return;
    ev.preventDefault();
    if (!ctx && !props.cover) openCtx(ev.clientX, ev.clientY);
  }

  // ---- 複数選択の操作（コピー・切り取り・削除・移動）。まとめて 1 回の確認（削除・上書き） ----

  /** 一覧で選んでいる項目。画面に出ているもののみで、検索の結果を出している間は無し（結果の操作は selectedHit） */
  const selectedEntries = $derived.by((): Entry[] => {
    if (listing?.kind !== 'ok' || search.showingResults) return [];
    const want = new Set(explorerSelection.paths());
    const shown = new Set(navPaths);
    return [...listing.entries.values()].filter((e) => want.has(e.path) && shown.has(e.path));
  });

  const selectedItems = $derived(selectedEntries.map(transferItemOf));
  const allWhole = $derived(allWholeTrash(selectedEntries));

  /** 選んだ項目に、コピーできないもの（ゴミ箱のフォルダ）があれば、その理由 */
  const copyBlocked = $derived(copyBlockedReason(selectedItems));

  /** 選んだ項目に、切り取りできないもの（特別なフォルダ・ゴミ箱のフォルダや中身など）があれば、その理由。ゴミ箱の直下の項目は切り取れる（貼り付けで元の場所だけ）。 */
  const cutBlocked = $derived(cutBlockedReason(rules, selectedItems));
  /** 選んだ項目を削除できない理由。ゴミ箱のフォルダ・中身は消せない。ゴミ箱の項目は完全削除（ふつうの項目と混ぜない） */
  const deleteBlocked = $derived(deleteBlockedReason(rules, selectedEntries, selectedItems));

  /** 選んだ項目をコピー・切り取りする（できたことは、貼り付けが押せるようになることで分かるので通知は出さない） */
  function copySelected(): void {
    const hit = selectedHit();
    if (hit) {
      copyHit(hit, 'copy');
      explorerSelection.clear();
      return;
    }
    const items = selectedItems;
    // 特別なフォルダそのものと、ゴミ箱のフォルダは動かせないので除く（フォルダのコピーは可）
    const allowed = items.filter((i) => i.path !== rules.specialDir && i.trash?.where !== 'root');
    if (allowed.length < items.length) host.toast(ruleTexts(rules).cutSkipped);
    if (allowed.length === 0) return;
    explorerBuffer.set('copy', allowed);
    syncToClipboard();
    explorerSelection.clear();
  }

  function cutSelected(): void {
    const hit = selectedHit();
    if (hit) {
      copyHit(hit, 'move');
      explorerSelection.clear();
      return;
    }
    const items = selectedItems;
    if (items.length === 0 || cutBlocked) return;
    explorerBuffer.set('move', items);
    syncToClipboard();
    explorerSelection.clear();
  }

  /** ゴミ箱の直下の項目（選んだもの）の、押した時点の ID と名前。確認のあとも、この分だけ扱う */
  function wholeTargets(entries: readonly Entry[] = selectedEntries): { id: string; alias: string; label: string }[] {
    return entries
      .filter((e) => trashPlace(e) === 'item')
      .map((e) => ({ id: trashItemOf(e)!.id, alias: e.path, label: shownName(entryLabel(e)) }));
  }

  /**
   * ゴミ箱の項目を、1 件ずつ元へ戻す・完全に削除する（選んだものを押した時点の置き場所で）。
   * 各項目の前と応答のあとに置き場所が変わっていないか確認する。変わったら以後は送らず、新しい置き場所の選択や一覧には触らない。
   * 成功したものだけ一覧から外す（選択も解除する）。失敗したものは選んだまま残す。
   */
  async function wholeBatch(
    targets: { id: string; alias: string; label: string }[],
    scope: Scope,
    call: (id: string) => Promise<{ path?: string } | void>,
    doneText: (n: number) => string,
  ): Promise<void> {
    const done: { alias: string }[] = [];
    const failed: string[] = [];
    let changed = false;
    for (const t of targets) {
      if (!scope.alive()) {
        changed = true;
        break;
      }
      try {
        const r = await call(t.id);
        if (!scope.alive()) {
          changed = true;
          break;
        }
        done.push({ alias: t.alias });
        dirIndex.invalidate(t.alias);
        search.forget(t.alias);
        if (r && typeof r === 'object' && typeof r.path === 'string') dirIndex.invalidate(r.path);
      } catch (err) {
        if (!scope.alive()) {
          changed = true;
          break;
        }
        failed.push(`${t.label}: ${host.errorText(err)}`);
      }
    }
    if (done.length > 0 || changed) explorerHistory.pushBarrier('ゴミ箱の項目の操作');
    if (changed) {
      host.toast(`${SERVER_CHANGED}。残りは扱っていません`, 'error');
      return;
    }
    for (const d of done) if (explorerSelection.has(d.alias)) explorerSelection.toggle(d.alias);
    explorerBuffer.remove(done.map((d) => d.alias));
    if (done.length > 0) host.toast(doneText(done.length));
    if (failed.length > 0) host.toast(`${failed.length} 件を扱えませんでした（${failed[0]}）`, 'error');
  }

  /**
   * 選んだ項目への操作（削除・元へ戻す・完全削除。確認の途中も含む）は、同時に 1 つだけ。
   * 進んでいるあいだの押しは何もしない（確認を重ねて出さない・二重に送らない）。終わったら、自分の分だけ外す（token）。
   * 置き場所が変わると外す（古い操作は、終わっても新しい操作の状態に触らず、新しい置き場所の選択にも触らない）。
   */
  let action = $state<{ token: number } | null>(null);
  let actionSeq = 0;
  const actionBusy = $derived(action !== null);

  async function exclusive(run: () => Promise<void>): Promise<void> {
    if (action) return;
    const token = ++actionSeq;
    action = { token };
    try {
      await run();
    } finally {
      if (action?.token === token) action = null;
    }
  }

  /** 元へ戻す（確認は不要。同じ名前があれば、その項目だけ戻せない） */
  function restoreSelected(): Promise<void> {
    return exclusive(async () => {
      const targets = wholeTargets();
      if (targets.length === 0) return;
      const scope = beginScope();
      await wholeBatch(targets, scope, (id) => api.restore(id), (n) => `${n} 件を元の場所に戻しました`);
    });
  }

  /** 完全に削除する（名前を出して確認。取り消せない。ゴミ箱の項目だけ）。確認から終わりまで 1 つの操作 */
  function purgeSelected(hit: Entry | null = null): Promise<void> {
    return exclusive(async () => {
      const targets = wholeTargets(hit ? [hit] : undefined);
      if (targets.length === 0) return;
      const scope = beginScope();
      const names = targets.map((t) => t.label);
      const shown = names.length === 1 ? `「${names[0]}」` : `${names.length} 件（${names.slice(0, 3).join('、')}${names.length > 3 ? ' など' : ''}）`;
      const ok = await host.confirm({ title: '完全に削除しますか', body: `${shown}を完全に削除します。取り消せません。`, okLabel: '完全に削除', danger: true });
      if (!ok) return;
      if (!scope.alive()) {
        host.toast(SERVER_CHANGED, 'error');
        return;
      }
      await wholeBatch(targets, scope, async (id) => void (await api.purge(id)), (n) => `${n} 件を完全に削除しました`);
    });
  }

  function removeSelected(): void {
    const hit = selectedHit();
    // ゴミ箱の項目（直下の 1 件）の削除は、検索の結果でも完全な削除
    if (hit ? trashPlace(hit) === 'item' : allWhole) void purgeSelected(hit);
    else void deleteSelected(false, hit);
  }

  /** 完全に削除する（Shift+Delete）。確認してから。ゴミ箱を通さない（置き場所が完全な削除を持たなければ、ゴミ箱へ入れてから消す） */
  function removeSelectedForever(): void {
    const hit = selectedHit();
    if (hit ? trashPlace(hit) === 'item' : allWhole) void purgeSelected(hit);
    else void deleteSelected(true, hit);
  }

  /** hit は検索の結果。省いたら、一覧で選んでいる項目 */
  function deleteSelected(forever = false, hit: Entry | null = null): Promise<void> {
    return exclusive(() => deleteSelectedOnce(forever, hit));
  }

  async function deleteSelectedOnce(forever: boolean, hit: Entry | null): Promise<void> {
    const items = hit ? [transferItemOf(hit)] : selectedItems;
    if (items.length === 0 || (hit ? deleteBlockedReason(rules, [hit], items) : deleteBlocked)) return;
    // 範囲（置き場所）は、選んで押したときのもの。確認を待つあいだに変わったら、何も移さない
    const scope = beginScope();
    // ゴミ箱の無い置き場所は、完全な削除（元に戻せないので、その文で確認する）
    // （ゴミ箱へ移せない項目（WSL の中など）を含むときも、完全な削除として、確認する）
    const permanent = !explorer.caps.trash || forever || (api.trashable !== undefined && items.some((i) => !api.trashable!(i.path)));
    // ゴミ箱へ移すだけなら、確認は出さない（終わりの通知に、取り消せるなら「取り消す」が付く）。完全な削除は、確認してから
    if (permanent && !(await host.confirm(permanentDeleteConfirm(items)))) return;
    if (!scope.alive()) {
      host.toast(SERVER_CHANGED, 'error');
      return;
    }
    const placeName = dropName(hit ? parentOf(hit.path) : fileExplorer.dir, labels.root);
    const task = explorerTasks.start(`${placeName} から ${items.length}項目を削除`, items.length);
    const failed: string[] = [];
    const succeeded: { id: string; path: string }[] = [];
    const release = explorerHistory.hold();
    if (!permanent && api.trashMany) {
      try {
        const trashed = await api.trashMany(items.map((i) => i.path));
        for (let idx = 0; idx < items.length; idx++) {
          const p = items[idx].path;
          succeeded.push({ id: trashed[idx]?.id ?? '', path: p });
          if (scope.alive()) dirIndex.invalidate(p);
        }
        task.progress(items.length, items.length);
      } catch (err) {
        failed.push(host.errorText(err));
        // A batch may stop halfway: some items can already be in the trash, without a way to restore them from here.
        const left = await Promise.all(items.map((i) => findEntry(api, i.path).then((e) => e !== null, () => true)));
        items.forEach((i, idx) => {
          if (left[idx]) return;
          succeeded.push({ id: '', path: i.path });
          if (scope.alive()) dirIndex.invalidate(i.path);
        });
      }
    } else if (permanent && items.length > 1 && api.removeMany && explorer.caps.trash) {
      // 完全削除（caps.trash が真で Shift+Delete / trashable が偽のとき api.removeMany を使う。caps.trash=false のときは api.remove を優先する既存互換）
      try {
        const res = await api.removeMany(items.map((i) => i.path));
        for (let idx = 0; idx < items.length; idx++) {
          const p = items[idx].path;
          if (res[idx]?.error) failed.push(`${dropName(p, labels.root)}: ${res[idx].error}`);
          else {
            succeeded.push({ id: '', path: p });
            if (scope.alive()) dirIndex.invalidate(p);
          }
        }
        task.progress(items.length, items.length);
      } catch (err) {
        failed.push(host.errorText(err));
      }
    } else {
      for (let idx = 0; idx < items.length; idx++) {
        const i = items[idx];
        // 次の項目を移す前に、置き場所が変わっていないか確認する（変わったら残りは移さない）
        if (!scope.alive() || explorerTasks.closing) break;
        try {
          if (permanent) {
            if (api.remove) await api.remove(i.path);
            else if (explorer.caps.trash && explorer.caps.restore) await api.purge((await api.trash(i.path)).id);
            else throw new Error('この置き場所は、完全な削除に対応していません');
            succeeded.push({ id: '', path: i.path });
          } else {
            const trashed = await api.trash(i.path);
            succeeded.push({ id: trashed.id, path: i.path });
          }
          if (scope.alive()) dirIndex.invalidate(i.path);
        } catch (err) {
          failed.push(`${dropName(i.path, labels.root)}: ${host.errorText(err)}`);
        }
        task.progress(idx + 1, items.length, dropName(i.path, labels.root));
      }
    }
    release();
    if (failed.length > 0) task.fail(failed[0]);
    else task.done();
    const changed = !scope.alive();
    // 検索の結果は読み直さないので、削除したものは外す
    for (const s of succeeded) search.forget(s.path);
    // 新しい置き場所の選択には触らない。削除処理中に矢印キー等で別の項目へ移っていた場合は、その選択を残す
    if (!changed) {
      const removed = new Set(succeeded.map((s) => s.path));
      const remaining = explorerSelection.paths().filter((p) => !removed.has(p));
      if (remaining.length > 0) explorerSelection.replace(remaining);
      else explorerSelection.clear();
    }
    if (succeeded.length > 0) {
      // ゴミ箱に移した項目をバッファからも除去（cut済み→trash→pasteでnot_foundにならないよう）
      if (!changed) explorerBuffer.remove(succeeded.map((s) => s.path));
      // 成功したIDの不変スナップショット（この一括操作だけが対象、過去/他ユーザーの削除はundoしない）
      // 戻す印（id）を持つものだけ（OS のゴミ箱で、印を見つけられなかったものは、戻せない）
      const restorable = permanent ? [] : succeeded.filter((s) => s.id !== '');
      const ids = restorable.map((s) => s.id);
      // 元に戻す（Ctrl+Z）の履歴。ゴミ箱から戻せる置き場所だけ
      const label = `${permanent ? '完全に削除' : 'ゴミ箱へ移動'}: ${succeeded.length === 1 ? shownBase(succeeded[0].path) : `${succeeded.length} 件`}`;
      const entry = explorer.caps.restore && restorable.length > 0 ? trashEntry(api, restorable, (p) => dirIndex.invalidate(p)) : null;
      const lost = succeeded.length - (entry ? restorable.length : 0);
      const stays = permanent ? '完全に削除したものは戻せません' : `${lost} 件は、ここからは戻せません。ゴミ箱を確認してください`;
      pushParts(label, entry ? [entry] : [], lost > 0 ? [stays] : []);
      const pushed = explorerHistory.peek('undo');
      // 取り消しは、削除した置き場所へだけ送る（restoreBatch が確認する）
      const trashServerUrl = scope.url;
      // 「取り消す」は、この部品から元へ戻せる置き場所だけ
      const undo = explorer.caps.restore && ids.length === succeeded.length && !permanent
        ? { label: '取り消す', run: () => void restoreBatch(ids, trashServerUrl).then(() => pushed && explorerHistory.drop(pushed)).catch((e) => host.toast(host.errorText(e), 'error')) }
        : undefined;
      host.toast(permanent ? `${succeeded.length} 件を完全に削除しました` : `${succeeded.length} 件をゴミ箱に移しました`, 'info', undo);
    }
    if (changed) host.toast(`${SERVER_CHANGED}。残りは移していません`, 'error');
    if (failed.length > 0) host.toast(`${failed.length} 件を${permanent ? '完全に削除できませんでした' : 'ゴミ箱に移せませんでした'}（${failed[0]}）`, 'error');
  }

  /**
   * ゴミ箱の取り消し（削除直後のトーストから呼ぶ）。
   * - このセッションで成功した ID だけを対象にする（スナップショット）
   * - 戻す直前と応答のあとに、削除した置き場所のままかを確認する。変わったら、以後は戻さず投げる
   * - 失敗した項目の ID は undo の対象に入れていないため、失敗は維持される
   */
  async function restoreBatch(ids: string[], serverUrl: string): Promise<void> {
    const scope: Scope = { url: serverUrl, alive: () => scopeSource.key() === serverUrl };
    const task = explorerTasks.start(`取り消し: ${ids.length}件を元に戻す`, ids.length);
    const failed: string[] = [];
    try {
      if (ids.length > 1 && api.restoreMany) {
        assertScope(scope);
        const res = await api.restoreMany(ids);
        assertScope(scope);
        for (let idx = 0; idx < ids.length; idx++) {
          const r = res[idx];
          if (r?.error) failed.push(r.error);
          else if (r?.path) dirIndex.invalidate(r.path);
        }
        task.progress(ids.length, ids.length);
      } else {
        for (let idx = 0; idx < ids.length; idx++) {
          const id = ids[idx];
          assertScope(scope);
          try {
            const restored = await api.restore(id);
            assertScope(scope);
            dirIndex.invalidate(restored.path);
          } catch (err) {
            if (err instanceof ServerChangedError) throw err;
            failed.push(host.errorText(err));
          }
          task.progress(idx + 1, ids.length);
        }
      }
      if (failed.length > 0) {
        const msg = `${failed.length} 件を元に戻せませんでした（${failed[0]}）`;
        task.fail(msg);
        throw new Error(msg);
      }
      task.done();
    } catch (err) {
      if (err instanceof ServerChangedError) task.fail(SERVER_CHANGED);
      throw err;
    }
  }

  // ---- 行の操作: 長押しで選択モードに入る。選択モードの中では、行を押すと開かずに選び直す ----

  let pressTimer: ReturnType<typeof setTimeout> | undefined;
  // 画面を閉じたあとに、長押し・名前の書き換え・メニューのタイマーが動いて、選択を変えないようにする
  onDestroy(() => {
    props.oncursor?.(null);
    clearTimeout(pressTimer);
    clearTimeout(renameTimer);
    clearTimeout(ctxTimer);
    clearTimeout(pastePreviewTimer);
    clearInterval(scrollTimer);
    contentRead?.abort();
  });
  let pressFrom: { x: number; y: number } | null = null;
  let longPressed = false;
  /** PC: Shift を押しながらの範囲選択の起点（最後に Shift なしで押した項目） */
  let rangeAnchor: string | null = null;
  let pressLog: { t: number; type: string } | null = null;

  // Android で「長押しで振動する（WebView の長押しの合図）のに選択モードにならない」ことがあり、手元で再現しないため、
  // タッチの長押しの経過を診断ログに残す（名前・パスは書かない）
  function logPress(what: string): void {
    if (!pressLog) return;
    host.log('info', `[explorer] 長押し: ${what} 経過=${Date.now() - pressLog.t}ms 種類=${pressLog.type} 選択モード=${explorerSelection.active}`);
  }

  function pressStart(ev: PointerEvent, e: Entry): void {
    const path = e.path;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    // 項目の「…」の上の長押しは、選択に入れない
    if (ev.target instanceof Element && ev.target.closest('.explorer-entry-actions, .file-explorer-rename')) return;
    longPressed = false;
    // タッチ・ペンでは、項目を HTML5 のドラッグにしない（長押しからのなぞりを、範囲の選択に使うため。長押しで、ブラウザがドラッグを始めてしまうのを避ける）
    touchPointer = ev.pointerType !== 'mouse';
    pressFrom = { x: ev.clientX, y: ev.clientY };
    if (touchPointer) lastTouchPos = { x: ev.clientX, y: ev.clientY };
    pressLog = ev.pointerType === 'mouse' ? null : { t: Date.now(), type: ev.pointerType };
    const scrollAt = bodyEl?.scrollTop ?? 0;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      // 押しているあいだに一覧がスクロールした（指の下の項目が変わった）ら、スクロールの操作。選択モードに入らない
      if (Math.abs((bodyEl?.scrollTop ?? 0) - scrollAt) > 2) {
        pressFrom = null;
        logPress('スクロールしたので入らない');
        return;
      }
      longPressed = true;
      pressFrom = null;
      vibrate(15);
      // Android: long-pressing an already-selected file starts cross-app drag immediately; folders keep range selection.
      // Capture touchSeq here (not in pointerdown) because pointerdown fires BEFORE touchstart in Chromium/Android WebView.
      if (androidDragOut && pressLog && explorerSelection.active && explorerSelection.has(path) && dragOutAllowed(e)) {
        const pos = lastTouchPos ?? { x: ev.clientX, y: ev.clientY };
        startAndroidDragNow(e, pos, touchSeq);
        logPress('started Android drag');
        return;
      }
      const before = explorerSelection.paths();
      explorerSelection.start(path);
      // タッチ・ペンは、そのまま指をなぞると範囲を選ぶ（長押しのまま、ドラッグでの選択を始める）
      if (pressLog) touchDrag = { anchor: path, base: before, x: ev.clientX, y: ev.clientY };
      logPress('選択モードに入った');
    }, LONG_PRESS_MS);
  }

  // ---- ドラッグでの複数選択 ----
  //  - マウス: 空きスペース、または選んでいない項目から、四角く囲む（Ctrl・Shift を押していれば、いまの選択に追加する）。選んでいる項目は、ドラッグで移す
  //  - タッチ: 長押しで選んだ項目から、指をなぞった範囲まで
  /** 直前の押しがタッチ・ペンか（そのあいだ、項目はドラッグ（HTML5）にしない） */
  let touchPointer = $state(false);
  let touchDrag = $state.raw<{ anchor: string; base: string[]; x: number; y: number } | null>(null);
  /** 指がいま画面に触れているか（Android WebView が長押し contextmenu 時に pointercancel を送っても、指は残っている） */
  let activeTouchDown = false;
  let activeTouchId: number | null = null;
  let sawTouchEvent = false;
  let touchSeq = 0;
  let band = $state<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  /** 囲みの始点。x・y は押した画面の座標、ax・ay は一覧の中の座標（スクロールしても、囲みの始点は同じ項目の上に残る） */
  let bandFrom: { x: number; y: number; ax: number; ay: number; base: string[]; pointerId: number } | null = null;
  /** 囲みを終えた直後のクリック（空きスペースを押した扱いで、選択を解除しない） */
  let bandJustEnded = false;
  let bodyEl: HTMLDivElement | undefined = $state();
  let scrollTimer: ReturnType<typeof setInterval> | undefined;

  const itemEls = (): HTMLElement[] => (bodyEl ? [...bodyEl.querySelectorAll<HTMLElement>('li.file-explorer-item[data-path]')] : []);

  function pathAt(x: number, y: number): string | null {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('li.file-explorer-item[data-path]');
    return el?.dataset.path ?? null;
  }

  function selectRangeTo(x: number, y: number): void {
    if (!touchDrag) return;
    const cur = pathAt(x, y);
    if (cur === null) return;
    const order = shownEntries.map((e) => e.path);
    const a = order.indexOf(touchDrag.anchor);
    const b = order.indexOf(cur);
    if (a < 0 || b < 0) return;
    const [lo, hi] = a < b ? [a, b] : [b, a];
    explorerSelection.replace([...touchDrag.base, ...order.slice(lo, hi + 1)]);
  }

  function selectBand(): void {
    if (!band || !bandFrom) return;
    const left = Math.min(band.x1, band.x2);
    const right = Math.max(band.x1, band.x2);
    const top = Math.min(band.y1, band.y2);
    const bottom = Math.max(band.y1, band.y2);
    const hit = itemEls()
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < right && r.right > left && r.top < bottom && r.bottom > top;
      })
      .map((el) => el.dataset.path!);
    explorerSelection.replace([...bandFrom.base, ...hit]);
  }

  /** 囲み・なぞりの間、端に近ければスクロールする（指・ポインターが止まっていても続ける） */
  function startAutoScroll(): void {
    if (scrollTimer) return;
    scrollTimer = setInterval(() => {
      const pos = band ? { x: band.x2, y: band.y2 } : touchDrag ? { x: touchDrag.x, y: touchDrag.y } : null;
      if (!pos || !bodyEl) return stopAutoScroll();
      const r = bodyEl.getBoundingClientRect();
      const edge = 32;
      const dy = pos.y < r.top + edge ? -12 : pos.y > r.bottom - edge ? 12 : 0;
      if (dy === 0) return;
      bodyEl.scrollTop += dy;
      if (band) bandSync();
      else selectRangeTo(pos.x, pos.y);
    }, 30);
  }
  function stopAutoScroll(): void {
    clearInterval(scrollTimer);
    scrollTimer = undefined;
  }

  function bandStart(ev: PointerEvent): void {
    // 検索の結果は、操作が 1 件を対象にするので、囲んで選ばない
    if (props.cover || search.showingResults || ev.pointerType !== 'mouse' || ev.button !== 0 || !bodyEl || !isEmptySpot(ev.target)) return;
    // スクロールバーの上は、囲みにしない
    const r = bodyEl.getBoundingClientRect();
    if (ev.clientX >= r.left + bodyEl.clientWidth || ev.clientY >= r.top + bodyEl.clientHeight) return;
    bandFrom = { x: ev.clientX, y: ev.clientY, ax: ev.clientX - r.left + bodyEl.scrollLeft, ay: ev.clientY - r.top + bodyEl.scrollTop, base: ev.ctrlKey || ev.shiftKey ? explorerSelection.paths() : [], pointerId: ev.pointerId };
  }

  function bandMove(ev: PointerEvent): void {
    if (!bandFrom || ev.pointerId !== bandFrom.pointerId) return;
    if (!band) {
      if (Math.abs(ev.clientX - bandFrom.x) < 5 && Math.abs(ev.clientY - bandFrom.y) < 5) return;
      bodyEl?.setPointerCapture?.(ev.pointerId);
      band = { x1: bandFrom.x, y1: bandFrom.y, x2: ev.clientX, y2: ev.clientY };
      startAutoScroll();
    } else {
      band = { ...band, x2: ev.clientX, y2: ev.clientY };
    }
    bandSync();
  }

  /** 囲みの始点を、いまのスクロールの位置に合わせて置き直し、選択を計算し直す（画面がスクロールするとき、四角も一緒に動く） */
  function bandSync(): void {
    if (!band || !bandFrom || !bodyEl) return;
    const r = bodyEl.getBoundingClientRect();
    band = { ...band, x1: r.left + bandFrom.ax - bodyEl.scrollLeft, y1: r.top + bandFrom.ay - bodyEl.scrollTop };
    selectBand();
  }

  /** 四角の表示。一覧の外にははみ出さない（選択の計算は、はみ出したままの四角で行う） */
  const bandBox = $derived.by(() => {
    if (!band) return null;
    let left = Math.min(band.x1, band.x2);
    let top = Math.min(band.y1, band.y2);
    let right = Math.max(band.x1, band.x2);
    let bottom = Math.max(band.y1, band.y2);
    const r = bodyEl?.getBoundingClientRect();
    if (r && r.width > 0) {
      left = Math.max(left, r.left);
      top = Math.max(top, r.top);
      right = Math.min(right, r.right);
      bottom = Math.min(bottom, r.bottom);
    }
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  });

  function bandEnd(ev: PointerEvent): void {
    if (!bandFrom || ev.pointerId !== bandFrom.pointerId) return;
    if (band) {
      bandJustEnded = true;
      setTimeout(() => (bandJustEnded = false), 0);
      if (bodyEl?.hasPointerCapture?.(ev.pointerId)) bodyEl.releasePointerCapture(ev.pointerId);
    }
    band = null;
    bandFrom = null;
    stopAutoScroll();
  }

  function touchDragMoveAt(x: number, y: number): void {
    if (!touchDrag) return;
    touchDrag.x = x;
    touchDrag.y = y;
    selectRangeTo(x, y);
    startAutoScroll();
  }

  function touchDragMove(ev: PointerEvent): void {
    touchDragMoveAt(ev.clientX, ev.clientY);
  }

  function touchDragEnd(): void {
    touchDrag = null;
    if (!band) stopAutoScroll();
  }

  // タッチのなぞりの間は、画面のスクロールを止め、指の動きで 3 件以上も連続して範囲選択できるようにする
  $effect(() => {
    const el = bodyEl;
    if (!el) return;
    const findTouchById = (list: TouchList | undefined, id: number | null): Touch | null => {
      if (!list || id === null) return null;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item && item.identifier === id) return item;
      }
      return null;
    };
    const onTouchStart = (ev: TouchEvent): void => {
      sawTouchEvent = true;
      const count = ev.touches?.length ?? 1;
      if (count === 1) {
        // Recover cleanly if a previous OS drag ended without emitting dnd-own-drop / dnd-drag-ended.
        if (androidDragActive) {
          clearAndroidDragState();
          dragAnim.reset();
        }
        const t = ev.touches?.[0];
        activeTouchId = typeof t?.identifier === 'number' ? t.identifier : null;
        activeTouchDown = true;
        touchSeq++;
        if (t) lastTouchPos = { x: t.clientX, y: t.clientY };
        return;
      }
      if (count > 1) {
        touchSeq++;
        if (activeTouchDown) {
          // A 2nd finger arrived during an active press: cancel unstarted press / drag.
          activeTouchDown = false;
          pressEnd('2nd finger');
          if (androidDragActive && !androidDragOsStarted) {
            const pos = lastAndroidDragPos;
            clearAndroidDragState();
            void dragAnim.dropBack(pos);
          }
        } else if (activeTouchId === null && ev.changedTouches?.length === 1 && typeof ev.changedTouches[0]?.identifier === 'number') {
          activeTouchId = ev.changedTouches[0].identifier;
          activeTouchDown = true;
          lastTouchPos = { x: ev.changedTouches[0].clientX, y: ev.changedTouches[0].clientY };
        }
      }
    };
    const onTouchMove = (ev: TouchEvent): void => {
      const t = activeTouchId !== null ? findTouchById(ev.touches, activeTouchId) : ev.touches?.[0];
      if (activeTouchId !== null && !t) return;
      if (t) lastTouchPos = { x: t.clientX, y: t.clientY };
      if (androidDragActive) {
        if (ev.cancelable) ev.preventDefault();
        ev.stopPropagation();
        if (t) {
          lastAndroidDragPos = { x: t.clientX, y: t.clientY };
          if (androidDragStartPos && Math.hypot(t.clientX - androidDragStartPos.x, t.clientY - androidDragStartPos.y) >= ANDROID_DRAG_DISTANCE) {
            androidDragMoved = true;
            flushMixedSelectionToast();
          }
          dragAnim.move(t.clientX, t.clientY);
        }
        return;
      }
      if (!touchDrag) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      if (t) touchDragMoveAt(t.clientX, t.clientY);
    };
    const onTouchFinish = (ev: TouchEvent): void => {
      if (activeTouchId !== null && ev.changedTouches?.length) {
        if (!findTouchById(ev.changedTouches, activeTouchId)) return;
      } else if ((ev.touches?.length ?? 0) > 0) {
        return;
      }
      activeTouchId = null;
      activeTouchDown = false;
      touchDragEnd();
      if (ev.type === 'touchend' && androidDragActive && !androidDragOsStarted) {
        // Finger lifted before OS drag took over (Android sends touchcancel on takeover).
        const pos = lastAndroidDragPos;
        clearAndroidDragState();
        void dragAnim.dropBack(pos);
      }
    };
    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchFinish);
    el.addEventListener('touchcancel', onTouchFinish);
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchFinish);
      el.removeEventListener('touchcancel', onTouchFinish);
      stopAutoScroll();
    };
  });

  function pressMove(ev: PointerEvent): void {
    if (ev.pointerType !== 'mouse') lastTouchPos = { x: ev.clientX, y: ev.clientY };
    if (androidDragActive) {
      lastAndroidDragPos = { x: ev.clientX, y: ev.clientY };
      if (androidDragStartPos && Math.hypot(ev.clientX - androidDragStartPos.x, ev.clientY - androidDragStartPos.y) >= ANDROID_DRAG_DISTANCE) {
        androidDragMoved = true;
        flushMixedSelectionToast();
      }
      dragAnim.move(ev.clientX, ev.clientY);
      return;
    }
    if (touchDrag) {
      touchDragMove(ev);
      return;
    }
    if (!pressFrom) return;
    const dx = Math.abs(ev.clientX - pressFrom.x);
    const dy = Math.abs(ev.clientY - pressFrom.y);
    if (dx > 8 || dy > 8) pressEnd(`動いた dx=${Math.round(dx)} dy=${Math.round(dy)}`);
  }

  /** 押しが終わった・取り消された。長押しの前なら、why を診断ログに残す */
  function pressEnd(why: string): void {
    // 長押しになる前に止まった（短いタップの指離しは記録しない）
    if (pressFrom && why !== 'pointerup') logPress(`取り消し 理由=${why}`);
    clearTimeout(pressTimer);
    pressFrom = null;
  }

  /**
   * 右クリック・WebView の長押し（Android は振動して contextmenu が来る）。選択モードなら既定のメニューを出さない。
   * タッチの長押しで、こちらのタイマーより先に止められて選択モードに入れていなければ、ここで入る
   */
  function rowContextMenu(ev: MouseEvent, e: Entry): void {
    const path = e.path;
    const touch = pressLog !== null;
    if (!touch && explorerSelection.desktop) {
      // PC のマウスの右クリック: 項目のメニュー。選んでいない項目なら、その項目だけを選んでから出す
      ev.preventDefault();
      clearTimeout(renameTimer);
      if (!explorerSelection.has(path)) explorerSelection.replace([path]);
      cursorPath = path;
      openCtx(ev.clientX, ev.clientY, true);
      return;
    }
    if (touch) logPress(`contextmenu 長押し済み=${longPressed}`);
    if (touch && !longPressed && androidDragOut && explorerSelection.active && explorerSelection.has(path) && dragOutAllowed(e)) {
      clearTimeout(pressTimer);
      pressFrom = null;
      longPressed = true;
      vibrate(15);
      if (activeTouchDown) {
        const pos = lastTouchPos ?? { x: ev.clientX, y: ev.clientY };
        startAndroidDragNow(e, pos, touchSeq);
      }
      logPress('contextmenu started Android drag');
      ev.preventDefault();
      return;
    }
    if (touch && !explorerSelection.active && !longPressed) {
      clearTimeout(pressTimer);
      pressFrom = null;
      longPressed = true;
      vibrate(15);
      const before = explorerSelection.paths();
      explorerSelection.start(path);
      if (activeTouchDown) touchDrag = { anchor: path, base: before, x: ev.clientX, y: ev.clientY };
      logPress('contextmenu で選択モードに入った');
    }
    if (explorerSelection.showing || longPressed) ev.preventDefault();
  }

  /** 項目を、カーソル（フォーカス）にする。行の要素が分かっていれば、それに（再描画で外れていても、なるべく合わせる） */
  function focusRow(path: string, row?: HTMLElement | null): void {
    cursorPath = path;
    const el = row ?? [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].find((x) => x.dataset.path === path)?.querySelector<HTMLElement>('.file-explorer-row');
    if (el && document.activeElement !== el) el.focus({ preventScroll: true });
  }

  /** 名前の文字を押してから、書き換えに入るまでの待ち時間（ダブルクリックで開くのと見分ける。この間に 2 回目を押すと、開く） */
  let renameTimer: ReturnType<typeof setTimeout> | undefined;

  /** 行を押したとき（選択モードの中では選び直す。長押しの直後は何もしない。名前の文字を押したら書き換える） */
  function rowClick(ev: MouseEvent, e: Entry, open: () => void): void {
    if (ev.detail > 0 && dragOutClickPath === e.path) {
      dragOutClickPath = null;
      ev.preventDefault();
      return;
    }
    if (longPressed) {
      longPressed = false;
      ev.preventDefault();
      return;
    }
    clearTimeout(renameTimer);
    if (explorerSelection.active) {
      ev.preventDefault();
      // PC: 押した項目が、カーソル（フォーカス）になる。選択を解除したときも、カーソルは、その項目に残る（フォーカスは、いつも 1 つ）
      if (explorerSelection.desktop) focusRow(e.path, ev.currentTarget instanceof HTMLElement ? ev.currentTarget : null);
      // PC: ダブルクリックの 2 回目の押しでは選び直さない（開くのは dblclick）
      if (explorerSelection.desktop && ev.detail >= 2) return;
      // PC: 名前の文字を押すと、選択は変えずに、名前を書き換える（ダブルクリック（開く）と見分けるため、DOUBLE_CLICK_MS だけ待つ）。
      // 文字以外の押しは、選ぶ・外す（Ctrl・Shift を押しながらなら、名前の上でも選ぶ・外す）
      if (
        explorerSelection.desktop &&
        !(ev.ctrlKey || ev.shiftKey) &&
        ev.target instanceof Element &&
        ev.target.closest('.file-explorer-name-text') &&
        !renameBlock(e)
      ) {
        renameTimer = setTimeout(() => startRename(e), DOUBLE_CLICK_MS);
        return;
      }
      // PC: Shift を押しながらなら、起点から押した項目までの範囲を選ぶ（Ctrl も押していれば、いまの選択に追加する。起点は変えない）。起点が無いときは、一覧の先頭から
      if (explorerSelection.desktop && ev.shiftKey) {
        const paths = shownEntries.map((x) => x.path);
        // 起点がこの一覧に無い（フォルダを移った・消えた）ときも、選んでいる最後の項目、無ければ一覧の先頭から
        const from = [rangeAnchor, explorerSelection.paths().at(-1), paths[0]].map((p) => (p == null ? -1 : paths.indexOf(p))).find((i) => i >= 0) ?? -1;
        const to = paths.indexOf(e.path);
        if (from >= 0 && to >= 0) {
          const range = paths.slice(Math.min(from, to), Math.max(from, to) + 1);
          explorerSelection.replace(ev.ctrlKey ? [...explorerSelection.paths(), ...range] : range);
          rangeAnchor ??= paths[from];
          return;
        }
      }
      // PC: Ctrl を押しながらなら、選択に追加する・外す。押さないなら、その項目だけを選ぶ（選んでいる唯一の項目を押したときは、外す）
      rangeAnchor = e.path;
      const only = explorerSelection.count === 1 && explorerSelection.has(e.path);
      if (explorerSelection.desktop && !(ev.ctrlKey || ev.shiftKey) && !only) explorerSelection.replace([e.path]);
      else explorerSelection.toggle(e.path);
      return;
    }
    if (ev.target instanceof Element && ev.target.closest('.file-explorer-name-text') && startRename(e)) {
      ev.preventDefault();
      return;
    }
    open();
  }

  /** 開く（PC の Enter・ダブルクリック）。フォルダは中へ、PC のファイルは既定のアプリへ */
  function activateEntry(e: Entry): void {
    const action = entryAction(e, host.viewerKind);
    // フォルダへのショートカット（.lnk）: リンク先のフォルダへ入る。解けないときは、ふつうのファイルとして開く
    if (action !== 'enter' && (e.iconKind === 'dir' || e.shortcut) && api.linkTarget) {
      const fallback = (): void => openFile(e);
      void api.linkTarget(e.path).then(
        (dir) => (dir === null ? fallback() : fileExplorer.open(dir)),
        fallback,
      );
      return;
    }
    if (action === 'enter') fileExplorer.open(e.path);
    // 書庫（zip・7z）は、Enter / 開くでスマート解凍する
    else if (!e.trash && isArchiveName(e.name) && api.extract) void extractArchive(e);
    else openFile(e);
  }

  function openFile(e: Entry, pool?: readonly Entry[]): void {
    if (explorerSelection.desktop && !host.openViewableOnDesktop) return downloadEntry(e);
    const tap = entryAction(e, host.viewerKind) === 'file' ? tapOpens(e) : 'viewer';
    if (tap === 'viewer') openViewer(e, pool);
    else if (tap === 'content') void openByContent(e, pool);
    else downloadEntry(e);
  }

  /**
   * 拡大表示の種類（viewerKind）が無いファイルを、押して（開いて）どこで開くか。host.previewOnTap のタッチの画面では、
   * PC のプレビュー（Space）と同じ表で決める。'content' は、名前では決まらないので、先頭を読んで決める。'app' は別のアプリ
   */
  function tapOpens(e: Entry): 'viewer' | 'content' | 'app' {
    if (explorerSelection.desktop || !host.previewOnTap || e.trash || openKindOf(e) === null) return 'app';
    return previewKindOf(e) === null ? 'content' : 'viewer';
  }

  let contentRead: AbortController | null = null;
  /** 名前で種類が決まらないファイル: 文字なら拡大表示、違えば別のアプリ（判定は拡大表示と同じ） */
  async function openByContent(e: Entry, pool?: readonly Entry[]): Promise<void> {
    contentRead?.abort();
    const ctl = (contentRead = new AbortController());
    if (api.refusal?.(e.path)) return openViewer(e, pool);
    const dir = fileExplorer.dir;
    let text = false;
    try {
      const { bytes, more } = await readHead(urls.readUrl(e), ctl.signal);
      text = decodeTextBytes(bytes, more) !== null;
      if (!text) noteVerdict(e, 'binary');
    } catch {
      // 読めないときは、別のアプリに任せる
    }
    // 読んでいる間に、別のファイルを押した・フォルダを移ったときは、何もしない
    if (ctl.signal.aborted || fileExplorer.dir !== dir) return;
    if (text) openViewer(e, pool);
    else downloadEntry(e);
  }

  function downloadEntry(e: Entry): void {
    void host.download.file({ url: urls.href(e), name: e.name });
  }

  /** プレビュー（拡大表示）。画像・PDF・テキスト・音声・動画など、拡大表示できるファイルだけ。できたら true */
  function previewEntry(e: Entry, pool?: readonly Entry[]): boolean {
    if (e.kind !== 'file' || e.trash || openKindOf(e) === null) return false;
    openViewer(e, pool);
    return true;
  }

  // ---- 圧縮・スマート解凍（zip / 7z） ----
  let compressOpen = $state(false);
  let compressName = $state('');
  let compressExt = $state<ArchiveFormat>('zip');
  let compressError = $state<string | null>(null);
  let compressBusy = $state(false);

  function uniqueArchiveBase(stem: string, ext: ArchiveFormat, entries: ReadonlyMap<string, Entry> | undefined): string {
    const clean = stem.trim() || 'archive';
    if (!entries?.has(`${clean}.${ext}`)) return clean;
    for (let n = 2; n < 10_000; n++) {
      const cand = `${clean} (${n})`;
      if (!entries.has(`${cand}.${ext}`)) return cand;
    }
    return `${clean}-${Date.now()}`;
  }

  function defaultArchiveStem(entries: readonly Entry[]): string {
    if (entries.length === 1) {
      const only = entries[0];
      return only.kind === 'dir' ? only.name : splitExt(only.name)[0] || only.name;
    }
    if (fileExplorer.dir === '') return 'archive';
    const name = baseName(fileExplorer.dir);
    // The top of a WSL distribution is `\\wsl$\<name>`, which cannot be a file name
    const top = !fileExplorer.dir.includes('/') && shownPath(fileExplorer.dir) !== null;
    return top ? name.slice(name.lastIndexOf('\\') + 1) : name;
  }

  function openCompressModal(): void {
    const items = selectedEntries;
    if (items.length === 0) return;
    const st = dirIndex.state(fileExplorer.dir);
    compressExt = 'zip';
    // The field shows a name that is not UTF-8 as read. One that could not be read is not offered
    const stem = defaultArchiveStem(items);
    const shown = isEscaped(stem) && shownName(stem).includes('\uFFFD') ? 'archive' : shownName(stem);
    compressName = uniqueArchiveBase(shown, 'zip', st?.kind === 'ok' ? st.entries : undefined);
    compressError = null;
    compressOpen = true;
  }

  async function runCompress(sources: readonly string[], destName: string, format: ArchiveFormat): Promise<void> {
    if (!api.compress) return;
    const dir = fileExplorer.dir;
    const why = writeBlock(dir);
    if (why) {
      host.toast(why, 'error');
      return;
    }
    const destPath = childPath(dir, destName);
    const scope = beginScope();
    const ctl = new AbortController();
    const task = explorerTasks.start(`${shownName(destName)} を作成`, sources.length, () => ctl.abort());
    try {
      const made = await api.compress([...sources], destPath, format, {
        signal: ctl.signal,
        progress: (done, total) => task.progress(done, total),
      });
      task.done();
      explorerHistory.pushBarrier(`圧縮: ${shownName(destName)}`);
      if (!scope.alive()) return;
      dirIndex.invalidate(made.path);
      host.toast(`「${shownName(destName)}」を作成しました`);
      if (explorerSelection.desktop) pendingFocus = { path: made.path, select: true };
    } catch (err) {
      const msg = host.errorText(err);
      task.fail(msg);
      host.toast(`圧縮できませんでした: ${msg}`, 'error');
    }
  }

  function compressQuick(format: ArchiveFormat): void {
    const items = selectedEntries;
    if (items.length === 0 || !api.compress) return;
    const st = dirIndex.state(fileExplorer.dir);
    const stem = uniqueArchiveBase(defaultArchiveStem(items), format, st?.kind === 'ok' ? st.entries : undefined);
    void runCompress(items.map((x) => x.path), `${stem}.${format}`, format);
  }

  async function submitCompress(ev: SubmitEvent): Promise<void> {
    ev.preventDefault();
    if (compressBusy || selectedEntries.length === 0) return;
    const raw = compressName.trim().replace(/\.(zip|7z)$/i, '').trim();
    const fileName = `${raw}.${compressExt}`;
    const bad = rules.nameError(fileExplorer.dir, fileName);
    if (bad) {
      compressError = bad;
      return;
    }
    const st = dirIndex.state(fileExplorer.dir);
    if (st?.kind === 'ok' && sameNameEntry(rules, st.entries, fileExplorer.dir, fileName)) {
      compressError = '同じ名前のファイルかフォルダがあります';
      return;
    }
    compressBusy = true;
    try {
      compressOpen = false;
      await runCompress(selectedEntries.map((x) => x.path), fileName, compressExt);
    } finally {
      compressBusy = false;
    }
  }

  async function extractArchive(e: Entry): Promise<void> {
    if (!api.extract) return;
    const dir = parentOf(e.path);
    const why = writeBlock(dir);
    if (why) {
      host.toast(why, 'error');
      return;
    }
    const scope = beginScope();
    const ctl = new AbortController();
    const task = explorerTasks.start(`${shownName(e.name)} を解凍`, 0, () => ctl.abort());
    try {
      const made = await api.extract(e.path, dir, {
        signal: ctl.signal,
        progress: (done, total) => task.progress(done, total),
      });
      task.done();
      explorerHistory.pushBarrier(`解凍: ${shownName(made.name)}`);
      if (!scope.alive()) return;
      dirIndex.invalidate(made.path);
      host.toast(`「${shownName(made.name)}」に解凍しました`);
      if (explorerSelection.desktop && parentOf(made.path) === fileExplorer.dir) pendingFocus = { path: made.path, select: true };
    } catch (err) {
      const msg = host.errorText(err);
      task.fail(msg);
      host.toast(`解凍できませんでした: ${msg}`, 'error');
    }
  }

  /** メニューをキーで選ばせる: 開いたときに最初の項目へフォーカス。↑↓で項目を移り、Home・End で端へ（Enter は、ボタンの押す動き） */
  function menuKeys(node: HTMLElement): { destroy(): void } {
    const items = (): HTMLElement[] => [...node.querySelectorAll<HTMLElement>('.menu-item:not([disabled])')];
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    items()[0]?.focus({ preventScroll: true });
    const onKey = (ev: KeyboardEvent): void => {
      const key = ev.key;
      if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return;
      const list = items();
      if (list.length === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      node.classList.add('file-explorer-context-keys');
      const at = list.indexOf(document.activeElement as HTMLElement);
      const to = key === 'Home' ? 0 : key === 'End' ? list.length - 1 : key === 'ArrowDown' ? (at + 1) % list.length : (at <= 0 ? list.length : at) - 1;
      list[to].focus({ preventScroll: false });
    };
    const onMouse = (): void => node.classList.remove('file-explorer-context-keys');
    node.addEventListener('keydown', onKey);
    node.addEventListener('mousemove', onMouse);
    return {
      destroy: () => {
        node.removeEventListener('keydown', onKey);
        node.removeEventListener('mousemove', onMouse);
        // 閉じたとき、メニューの中にあったフォーカスは、開く前の要素へ戻す
        const a = document.activeElement;
        if (before?.isConnected && (a === null || a === document.body || node.contains(a))) before.focus({ preventScroll: true });
      },
    };
  }

  // ---- アプリを選択して開く（置き場所が openWith を持つときだけ） ----
  let openWithMenu = $state<{ x: number; y: number; path: string; apps: OpenApp[] } | null>(null);

  /** 選べるアプリの一覧を、at の近くに出す。OS が選ぶ画面を出す環境は、その画面を出す */
  async function openWithEntry(e: Entry, at: { x: number; y: number }): Promise<void> {
    const w = api.openWith;
    if (!w || e.kind !== 'file' || e.trash) return;
    try {
      const apps = await w.list(e.path);
      if (apps === null) await w.run(e.path, null);
      else if (apps.length === 0) host.toast('開けるアプリが見つかりません', 'error');
      else openWithMenu = { ...at, path: e.path, apps };
    } catch (err) {
      host.toast(host.errorText(err), 'error');
    }
  }
  async function openWithApp(path: string, app: string): Promise<void> {
    openWithMenu = null;
    try {
      await api.openWith?.run(path, app);
    } catch (err) {
      host.toast(host.errorText(err), 'error');
    }
  }

  /**
   * 行のキー操作。PC は Enter で開く（Space は押すと選ぶ＝ボタンの既定の押し）。F2 で名前を書き換える。
   * タッチの選択モードの中では、名前の書き換えはしない
   */
  function rowKey(ev: KeyboardEvent, e: Entry): void {
    if (explorerSelection.desktop && matchesHotkey(ev, keysOf('open'))) {
      ev.preventDefault();
      activateEntry(e);
      return;
    }
    // プレビュー（拡大表示）。拡大表示できないファイル・フォルダでは、キーの既定の動き（Space は選ぶ）のまま
    if (explorerSelection.desktop && matchesHotkey(ev, keysOf('preview')) && previewEntry(e)) {
      ev.preventDefault();
      return;
    }
    if (explorerSelection.desktop && api.openWith && e.kind === 'file' && matchesHotkey(ev, keysOf('openWith'))) {
      ev.preventDefault();
      const box = (ev.currentTarget as HTMLElement).getBoundingClientRect();
      void openWithEntry(e, { x: box.left + 24, y: box.bottom });
      return;
    }
    if (!matchesHotkey(ev, keysOf('rename'))) return;
    if (explorerSelection.active && !explorerSelection.desktop) return;
    if (startRename(e)) ev.preventDefault();
    else {
      const why = renameBlock(e);
      if (why) host.toast(why, 'error');
    }
  }

  // ---- 名前の変更: 名前の文字を押すと、その場で入力欄に置き換わる。Enter・外を押すと確定、Esc で取り消し ----

  let renamingPath = $state<string | null>(null);
  let renameTo = $state('');
  let renameError = $state<string | null>(null);
  let renameBusy = $state(false);

  /** 名前を変えられない理由（ゴミ箱の中の項目・表示名を持つ項目・特別なフォルダ・書けない場所）。変えられるなら null */
  function renameBlock(e: Entry): string | null {
    const place = trashPlace(e);
    if (place !== 'normal') return 'ゴミ箱の中の項目は名前を変えられません';
    // An entry with a shown name of its own (a WSL distribution) has no name to edit
    if (e.label) return 'この項目は名前を変えられません';
    const a = renameAllowed(rules, e.path);
    if (!a.ok) return a.message;
    return writeBlock(parentOf(e.path));
  }

  function startRename(e: Entry): boolean {
    // 入力欄は一覧の行に出るので、行が画面に無い項目は書き換えない（検索の結果の後ろ・絞り込みで外れた項目）
    if (search.showingResults || !navPaths.includes(e.path) || renameBlock(e)) return false;
    renamingPath = e.path;
    renameTo = shownBase(e.path);
    renameError = null;
    return true;
  }

  /** 名前の書き換えを終えたあとに、カーソルを戻す項目（書き換え中の入力欄が消えるとフォーカスが迷子になるので）。select なら、その項目だけを選ぶ */
  let pendingFocus = $state<{ path: string; select: boolean } | null>(null);
  $effect(() => {
    const p = pendingFocus;
    const l = listing;
    if (p === null || l?.kind !== 'ok' || !explorerSelection.desktop) return;
    if (![...l.entries.values()].some((e) => e.path === p.path)) return;
    untrack(() => {
      pendingFocus = null;
      void tick().then(() => {
        if (p.select) explorerSelection.replace([p.path]);
        focusRow(p.path);
        const el = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].find((x) => x.dataset.path === p.path);
        if (el && p.select) scrollIntoViewBelowHeader(el);
      });
    });
  });

  function cancelRename(): void {
    const path = renamingPath;
    renamingPath = null;
    if (path !== null) pendingFocus = { path, select: false };
  }

  /** Renames and records it for undo. Gives back the new path */
  async function renameItem(path: string, to: string): Promise<string> {
    const target = renameTarget(path, to);
    await api.move(path, target);
    explorerHistory.push(moveEntry(api, [{ from: path, to: target }], (p) => dirIndex.invalidate(p)));
    dirIndex.invalidate(path);
    return target;
  }

  async function commitRename(path: string): Promise<void> {
    if (renamingPath !== path || renameBusy) return;
    // A field left as it was changes nothing. A name that is not UTF-8 is in it as read, so this keeps its bytes
    const to = renameTo.trim();
    if (renameTo === shownBase(path) || to === baseName(path)) {
      cancelRename();
      return;
    }
    const bad = rules.nameError(parentOf(path), to);
    if (bad) {
      renameError = bad;
      return;
    }
    // The place refuses a name that another item has. One that another item only reads as is taken too
    const st = dirIndex.state(parentOf(path));
    if (st?.kind === 'ok' && readingAs(st.entries, to).some((other) => other.path !== path)) {
      renameError = '同じ名前のファイルかフォルダがあります';
      return;
    }
    renameBusy = true;
    try {
      const target = await renameItem(path, to);
      if (renamingPath === path) {
        renamingPath = null;
        pendingFocus = { path: target, select: true };
      }
    } catch (err) {
      renameError = host.errorText(err);
    } finally {
      renameBusy = false;
    }
  }

  function renameKey(ev: KeyboardEvent, path: string): void {
    if (ev.isComposing) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void commitRename(path);
    } else if (ev.key === 'Escape') {
      // パネルの Esc（閉じるなど）まで届かせない
      ev.preventDefault();
      ev.stopPropagation();
      cancelRename();
    }
  }

  /** 入力欄を出したら、拡張子の前までを選ぶ（すぐ打ち替えられるように） */
  /**
   * 上端の行を必ず 1 行にする。部品は折り返す並べ方にしておき、次の行へ回った部品を隠す（data-clipped。隠したぶんは、どこにも出さない）。
   * 幅や部品が変わるたびに、いったん全部出して測り直す
   */
  function fitBar(sentinel: HTMLElement): { destroy(): void } | void {
    const box = sentinel.parentElement;
    if (!box) return;
    let frame = 0;
    const measure = (): void => {
      frame = 0;
      const kids = [...box.children].filter((k) => k !== sentinel) as HTMLElement[];
      for (const k of kids) k.removeAttribute('data-clipped');
      const first = kids.find((k) => k.getClientRects().length > 0);
      if (!first) return;
      const top = first.getBoundingClientRect().top;
      for (const k of kids) if (k.getClientRects().length > 0 && k.getBoundingClientRect().top > top + 6) k.setAttribute('data-clipped', '');
    };
    const schedule = (): void => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    ro?.observe(box);
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule);
    mo?.observe(box, { childList: true });
    schedule();
    return {
      destroy() {
        if (frame !== 0) cancelAnimationFrame(frame);
        ro?.disconnect();
        mo?.disconnect();
      },
    };
  }

  function focusName(input: HTMLTextAreaElement): void {
    fitName(input);
    input.focus();
    const dot = input.value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }

  /** 名前の入力欄の高さを中身に合わせる（長い名前は折り返して縦に伸ばす。改行は入れない: Enter は確定） */
  function fitName(input: HTMLTextAreaElement): void {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  }

  const noneSelected = $derived(explorerSelection.count === 0);
  const countLabel = $derived.by(() => {
    if (explorerSelection.showing) return `${explorerSelection.count} 件選択中`;
    return listing?.kind === 'ok' ? `${listing.entries.size} 件` : '';
  });
  /** 選択の操作が押せないときの理由（ホバーで出す） */
  function selectionReason(what: string): string {
    return noneSelected ? `項目を選択すると${what}できます` : what;
  }

  /** 空きスペース（項目の外）を押したら、選択を解除する。項目・バー・メニュー・パンくずは解除しない */
  function onbodyclick(ev: MouseEvent): void {
    if (bandJustEnded) return;
    if (!explorerSelection.showing || ctx) return;
    if (ev.target instanceof Element && ev.target.closest('.file-explorer-item, .file-explorer-menu, .menu-backdrop, .file-explorer-bar, .file-explorer-footer, .file-explorer-columns')) return;
    explorerSelection.clear();
  }

  let mkdirOpen = $state(false);
  let mkdirName = $state('');
  let mkdirAsDir = $state(false);
  let mkdirError = $state<string | null>(null);
  let mkdirBusy = $state(false);

  // ---- 内部 DnD（項目をフォルダ・パンくず・空きスペースへドラッグ＆ドロップ） ----
  // Shared DragAnimator renders the card + grab/into/back animations on both Android and PC.
  const dragAnim = new DragAnimator();
  let lastListRowMetrics: DragCardMetrics | null = null;
  /** アイコン表示で、種類のアイコンの大きさ（テンプレートの glyph に渡す値。サムネイルの項目にも、カードではこの大きさを使う） */
  const GRID_GLYPH_SIZE = 64;
  /**
   * カードの文字は、どの表示でも一覧の行の大きさにする。
   * タッチ（Android）のアイコン表示は、アイコンだけ、画面のタイルに出ている大きさを使う。
   */
  function measureExplorerCardMetrics(sourceEl?: HTMLElement, touch = false): DragCardMetrics | undefined {
    const m = measureListRowMetrics(sourceEl);
    if (!m || !touch || dirView.view !== 'grid') return m;
    const tile = sourceEl?.querySelector('.file-explorer-row') ?? bodyEl?.querySelector('.file-explorer-view-grid .file-explorer-row');
    const r = tile?.querySelector('.file-explorer-thumb svg, .file-explorer-thumb .entry-app-icon')?.getBoundingClientRect();
    const iconSize = r ? Math.max(r.width, r.height) : 0;
    return { ...m, iconSize: iconSize > 0 ? iconSize : GRID_GLYPH_SIZE };
  }

  /**
   * Measure the actual rendered list-row text and icon dimensions (never hardcoded).
   * In grid view, probes a list-view copy preserving Svelte scope classes so card text
   * and icon stay the same size as the list row rather than the smaller grid caption.
   */
  function measureListRowMetrics(sourceEl?: HTMLElement): DragCardMetrics | undefined {
    if (typeof document === 'undefined') return undefined;
    if (dirView.view !== 'grid') {
      const row =
        sourceEl?.querySelector('.file-explorer-row') ??
        bodyEl?.querySelector('.file-explorer-view-details .file-explorer-row') ??
        null;
      const textEl = row?.querySelector('.file-explorer-name') ?? row;
      const iconEl = row?.querySelector('.file-explorer-icon svg, .file-explorer-icon .entry-app-icon') ?? row?.querySelector('.file-explorer-icon') ?? null;
      const m = measureElementDragMetrics(textEl, iconEl);
      if (m) lastListRowMetrics = m;
      return m;
    }
    const listEl = bodyEl?.querySelector<HTMLElement>('.file-explorer-list');
    const sampleRow = sourceEl?.querySelector<HTMLElement>('.file-explorer-row') ?? bodyEl?.querySelector<HTMLElement>('.file-explorer-row');
    if (listEl && sampleRow) {
      const probeList = document.createElement('ul');
      probeList.className = listEl.className.replace(/\bfile-explorer-view-grid\b/g, 'file-explorer-view-details');
      probeList.setAttribute('aria-hidden', 'true');
      probeList.style.cssText = 'position:fixed;left:-9999px;top:-9999px;visibility:hidden;pointer-events:none;';
      const probeItem = document.createElement('li');
      probeItem.className = sampleRow.parentElement?.className ?? 'file-explorer-item';
      const probeRow = sampleRow.cloneNode(true) as HTMLElement;
      probeList.append(probeItem);
      probeItem.append(probeRow);
      bodyEl?.append(probeList);
      try {
        const textEl = probeRow.querySelector('.file-explorer-name') ?? probeRow;
        const m = measureElementDragMetrics(textEl, null);
        if (m) {
          return lastListRowMetrics
            ? { ...m, iconSize: lastListRowMetrics.iconSize }
            : m;
        }
      } finally {
        probeList.remove();
      }
    }
    return lastListRowMetrics ?? measureElementDragMetrics(null, null);
  }
  let lastAndroidDragPos: { x: number; y: number } = { x: 0, y: 0 };
  let ownDropTakenDragId: string | null = null;
  let pcDragPos: { x: number; y: number } = { x: 0, y: 0 };
  let pcDragDropHandled = false;
  let pcOsDrag: { dragId: string; lastPos: { x: number; y: number }; inWindow: boolean; dropHandled: boolean; token: number } | null = null;
  let dragAutoScrollRaf = 0;
  let pendingCollapses: { paths: string[]; token: number | null; animDone: boolean; timer: ReturnType<typeof setTimeout> }[] = [];
  function clearPendingCollapses(): void {
    for (const c of pendingCollapses) {
      clearTimeout(c.timer);
      for (const p of c.paths) suppressItemAnimPaths.delete(p);
    }
    pendingCollapses = [];
  }
  function flushPendingCollapses(listingReady: boolean): void {
    const keep: typeof pendingCollapses = [];
    for (const c of pendingCollapses) {
      if (listingReady && c.animDone) {
        clearTimeout(c.timer);
        if (c.token !== null) dragAnim.releaseCollapses(c.token);
        else dragAnim.releaseCollapses();
        for (const p of c.paths) suppressItemAnimPaths.delete(p);
      } else {
        keep.push(c);
      }
    }
    pendingCollapses = keep;
  }
  const escapeHtml = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Android はフォルダもまとめて動かすので、混ざっていれば「項目」と数える
  const cardCountText = (items: readonly { kind: string }[]): string =>
    `${items.length}件の${androidDragOut && items.some((i) => i.kind === 'dir') ? '項目' : 'ファイル'}`;
  const cardLabelText = (items: readonly { name: string; kind: string }[]): string =>
    items.length > 1 ? cardCountText(items) : shownName(items[0]?.name ?? '');
  const cardLabelHtml = (items: readonly { name: string; kind: string }[]): string => {
    if (items.length > 1) return cardCountText(items);
    const first = items[0];
    if (!first) return '';
    const read = shownName(first.name);
    if (first.kind === 'file') {
      const [stem, ext] = splitExt(read);
      if (ext) return `<span class="file-explorer-name-stem">${escapeHtml(stem)}</span><span class="file-explorer-name-ext">${escapeHtml(ext)}</span>`;
    }
    return `<span class="file-explorer-name-stem">${escapeHtml(read)}</span>`;
  };
  const rowElForPath = (path: string): HTMLElement | null => {
    const nodes = bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [];
    for (const el of nodes) if (el.dataset.path === path) return el;
    return null;
  };
  const rowElsForPaths = (paths: readonly string[]): HTMLElement[] => {
    const wanted = new Set(paths);
    const out: HTMLElement[] = [];
    const nodes = bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [];
    for (const el of nodes) if (el.dataset.path && wanted.has(el.dataset.path)) out.push(el);
    return out;
  };
  const safeCardImgSrc = (src: string): boolean => {
    const s = src.trim().toLowerCase();
    return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('asset://') || s.startsWith('data:image/') || s.startsWith('blob:') || s.startsWith('/');
  };
  // L8: Copy thumbnail / image icon <img> as well as <svg> icons into the drag card.
  const cardIconHtml = (firstEl: HTMLElement | undefined): string => {
    const icon = firstEl?.querySelector('.file-explorer-icon, .file-explorer-thumb');
    if (icon) {
      const svg = icon.querySelector('svg');
      // A thumbnail that is not loaded is unseen: the card takes the icon that is shown, if there is one
      const img = icon.querySelector(svg ? 'img:not(.image-thumb-pending)' : 'img');
      const src = img?.getAttribute('src');
      if (src && safeCardImgSrc(src)) {
        const clone = document.createElement('img');
        clone.src = src;
        clone.alt = '';
        return clone.outerHTML;
      }
      if (svg) return svg.outerHTML;
    }
    return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/></svg>';
  };
  const MAX_AUTO_SCROLL_STEP = 12;
  const needsCustomDragAutoScroll = (): boolean => {
    if (host.platform.isLinuxDesktop()) return true;
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent;
    return /AppleWebKit\//.test(ua) && !/Chrome\/|Chromium\/|Edg\//.test(ua);
  };
  function stopDragAutoScroll(): void {
    if (dragAutoScrollRaf) {
      cancelAnimationFrame(dragAutoScrollRaf);
      dragAutoScrollRaf = 0;
    }
  }
  function autoScrollDelta(x: number, y: number, r: DOMRect): number {
    // M4: Only scroll while cursor is strictly inside the list box (both x and y).
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) return 0;
    const edge = 44;
    if (y < r.top + edge) return -Math.min(MAX_AUTO_SCROLL_STEP, Math.max(2, Math.round((r.top + edge - y) * 0.25)));
    if (y > r.bottom - edge) return Math.min(MAX_AUTO_SCROLL_STEP, Math.max(2, Math.round((y - (r.bottom - edge)) * 0.25)));
    return 0;
  }
  function updateDragAutoScroll(x: number, y: number): void {
    const el = bodyEl;
    if (!el || !dragItems || !needsCustomDragAutoScroll()) {
      stopDragAutoScroll();
      return;
    }
    if (autoScrollDelta(x, y, el.getBoundingClientRect()) === 0) {
      stopDragAutoScroll();
      return;
    }
    if (dragAutoScrollRaf) return;
    const step = () => {
      if (!dragItems || !bodyEl) {
        dragAutoScrollRaf = 0;
        return;
      }
      const d = autoScrollDelta(pcDragPos.x, pcDragPos.y, bodyEl.getBoundingClientRect());
      if (d === 0) {
        dragAutoScrollRaf = 0;
        return;
      }
      bodyEl.scrollTop += d;
      dragAutoScrollRaf = requestAnimationFrame(step);
    };
    dragAutoScrollRaf = requestAnimationFrame(step);
  }
  let dragItems = $state<TransferItem[] | null>(null);
  let dragTarget = $state<string | null>(null);

  /** 名前の入力欄の中を押している（そのあいだは、項目をドラッグにせず、文字を選べるようにする） */
  let pressInRename = $state(false);

  const dragOutOnPointer = !!host.dragOut && host.platform.osName() === 'windows';
  const androidDragOut = !!host.dragOut && host.platform.osName() === 'android';
  const ANDROID_DRAG_DISTANCE = 10;
  let androidDragActive = $state(false);
  let androidDragPaths = $state.raw<Set<string>>(new Set());
  let androidDragId: string | null = null;
  let androidDragStartPos: { x: number; y: number } | null = null;
  let androidDragMoved = false;
  let androidDragOsStarted = false;
  let androidDragMixedToastPending = false;
  let lastTouchPos: { x: number; y: number } | null = null;

  function flushMixedSelectionToast(): void {
    if (!androidDragMixedToastPending) return;
    androidDragMixedToastPending = false;
    host.toast('フォルダを除き、ファイルのみ渡します');
  }

  function clearAndroidDragState(): void {
    androidDragActive = false;
    androidDragPaths = new Set();
    androidDragId = null;
    androidDragStartPos = null;
    androidDragMoved = false;
    androidDragOsStarted = false;
    androidDragMixedToastPending = false;
  }

  const isAndroidDragging = (path: string): boolean =>
    androidDragActive && androidDragPaths.has(path);
  const DRAG_OUT_DISTANCE = 5;
  const DRAG_OUT_PARTS = '.file-explorer-name-text, .file-explorer-icon, .file-explorer-thumb';
  /** 直前に項目を押した場所（ExplorerHost.dragTrace の from） */
  let pressedFrom = 0;
  let dragOutPress = $state.raw<{ entry: Entry; pointer: number; x: number; y: number; source: Element; started: boolean } | null>(null);
  const dragOutAllowed = (e: Entry) => !!host.dragOut && !e.trash && (!host.dragOutFilesOnly || e.kind === 'file');
  let dragOutClickPath: string | null = null;

  function startAndroidDragNow(e: Entry, pos: { x: number; y: number }, expectedSeq: number): void {
    if (sawTouchEvent && (!activeTouchDown || touchSeq !== expectedSeq)) return;
    dragOutItem(e, () => touchSeq === expectedSeq && (!sawTouchEvent || activeTouchDown), pos);
  }

  function armDragOut(ev: PointerEvent, e: Entry): void {
    if (ev.button !== 0) return;
    dragOutClickPath = null;
    clearDragOut();
    // 名前の入力欄の中のドラッグは文字の選択。入力欄を開いていても、名前を変えていなければ、アイコンからはドラッグできる
    const editing = renamingPath === e.path && (pressInRename || renameTo !== shownBase(e.path));
    if (!dragOutOnPointer || !explorerSelection.desktop || ev.pointerType !== 'mouse' || !dragOutAllowed(e) || editing) return;
    // 項目のどの要素から始めても、同じ OS のドラッグにする（ブラウザのドラッグは、他のアプリで禁止の印になる）。「.file-explorer-drag-out」の印では見ない。直前がタッチ・ペンの押しだと、この押しの時点では印がまだ無い
    // 名前の入力欄を開いている項目は、入力欄の外を押すと入力欄が閉じて、行の要素が作り直される。作り直されない項目の要素で受ける
    const source = renamingPath === e.path ? ev.currentTarget : ev.target;
    if (!(source instanceof Element)) return;
    dragOutPress = { entry: e, pointer: ev.pointerId, x: ev.clientX, y: ev.clientY, source, started: false };
    source.setPointerCapture?.(ev.pointerId);
  }

  function clearDragOut(): void {
    const press = dragOutPress;
    dragOutPress = null;
    if (press?.source.hasPointerCapture?.(press.pointer)) press.source.releasePointerCapture(press.pointer);
  }

  function moveDragOut(ev: PointerEvent): void {
    const press = dragOutPress;
    if (!press || press.pointer !== ev.pointerId) return;
    if (!(ev.buttons & 1) || !press.source.isConnected) return clearDragOut();
    if (press.started || Math.max(Math.abs(ev.clientX - press.x), Math.abs(ev.clientY - press.y)) < DRAG_OUT_DISTANCE) return;
    ev.preventDefault();
    press.started = true;
    dragOutClickPath = press.entry.path;
    clearTimeout(renameTimer);
    if (renamingPath === press.entry.path) renamingPath = null;
    pressEnd('native drag');
    host.dragTrace?.('os', pressedFrom);
    dragOutItem(press.entry, () => {
      if (dragOutPress !== press || !press.source.isConnected) return false;
      clearDragOut();
      return true;
    }, { x: ev.clientX, y: ev.clientY });
  }

  function dragOutItem(e: Entry, begin?: () => boolean, startPos?: { x: number; y: number }): void {
    const entries = explorerSelection.active && explorerSelection.has(e.path) ? selectedEntries : [e];
    const allowed = entries.filter(dragOutAllowed);
    const cards = allowed.map(displayEntry);
    if (androidDragOut && allowed.length > 0) {
      const pos = startPos ?? lastAndroidDragPos;
      lastAndroidDragPos = { ...pos };
      androidDragActive = true;
      androidDragPaths = new Set(allowed.map((x) => x.path));
      androidDragStartPos = { ...pos };
      androidDragMoved = false;
      androidDragOsStarted = false;
      androidDragMixedToastPending = allowed.length < entries.length;
      ownDropTakenDragId = null;
      const sourceEls = rowElsForPaths(allowed.map((x) => x.path));
      const iconHtml = cardIconHtml(sourceEls[0]);
      const cardMetrics = attachTouchDragCard(measureExplorerCardMetrics(sourceEls[0], true), {
        iconHtml,
        label: cardLabelText(cards),
        many: allowed.length > 1,
        x: pos.x,
        sourceEl: sourceEls[0],
      });
      const dragToken = dragAnim.grab({
        x: pos.x,
        y: pos.y,
        mode: 'touch',
        sources: sourceEls,
        draggingClass: 'is-dragging',
        iconHtml,
        labelHtml: cardLabelHtml(cards),
        many: allowed.length > 1,
        metrics: cardMetrics,
        nativeCard: true,
      });
      const dragId = registerOwnDrag({
        api,
        scopeKey: scopeSource.key(),
        place: explorerBuffer,
        label: labels.root,
        items: allowed.map(transferItemOf),
        source: { api, urls: explorer.urls, index: dirIndex, trash: explorer.caps.trash },
      });
      androidDragId = dragId;
      const resetOnFail = () => {
        // M6: Restore row visuals immediately when startDragAndDrop fails or is rejected.
        // Guard by dragId so a delayed failure from an older drag never resets a newer drag.
        if (androidDragId === dragId) clearAndroidDragState();
        if (ownDropTakenDragId === dragId) ownDropTakenDragId = null;
        if (dragAnim.currentToken === dragToken) dragAnim.reset();
        else dragAnim.restoreRows(dragToken);
      };
      try {
        const res = host.dragOut?.(allowed, begin, { dragId, ...(cardMetrics ? { cardMetrics } : {}) });
        if (res === false) resetOnFail();
        else if (res && typeof (res as Promise<boolean>).then === 'function') {
          void (res as Promise<boolean>).then((ok) => {
            if (ok === false) resetOnFail();
          }, resetOnFail);
        }
      } catch {
        resetOnFail();
      }
      return;
    }
    const desktopOs = host.platform.osName() === 'windows' || host.platform.osName() === 'linux';
    if (desktopOs && allowed.length > 0) {
      // Windows のアプリの中では、選んだものをすべて運ぶ。他のアプリへ渡るのは、渡せるものだけ（ネットワークの場所ではファイル）
      const moved = dragOutOnPointer ? entries.filter((x) => !x.trash) : allowed;
      const movedCards = moved.map(displayEntry);
      const sourceEls = rowElsForPaths(moved.map((x) => x.path));
      const cardMetrics = measureExplorerCardMetrics(sourceEls[0]);
      const pos = startPos ?? pcDragPos;
      const dragId = `pc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const dragImage = renderDragCardImage({
        sourceEl: sourceEls[0],
        label: cardLabelText(movedCards),
        many: moved.length > 1,
        metrics: cardMetrics,
      });
      let dragToken: number | null = null;
      let started = false;
      // Windows は、アプリの中のフォルダ・タブ・ブックマークへも落とせるように、この OS のドラッグの項目を覚えておく
      const items = moved.map(transferItemOf);
      // N1: Delay visual grab & pcOsDrag until host.dragOut actually starts the OS drag
      // (after any network download completes and begin() confirms the button is still held).
      const startVisual = (): boolean => {
        if (begin && !begin()) return false;
        if (started) return true;
        started = true;
        dragToken = dragAnim.grab({
          x: pos.x,
          y: pos.y,
          mode: 'mouse',
          sources: sourceEls,
          draggingClass: 'is-dragging',
          iconHtml: cardIconHtml(sourceEls[0]),
          labelHtml: cardLabelHtml(movedCards),
          many: moved.length > 1,
          metrics: cardMetrics,
          // N2: Only hide WebView's card if an OS drag bitmap was actually built.
          nativeCard: !!dragImage,
        });
        pcOsDrag = { dragId, lastPos: { ...pos }, inWindow: true, dropHandled: false, token: dragToken };
        if (dragOutOnPointer) {
          ownOsDragId = dragId;
          dragItems = items;
          pcDragDropHandled = false;
          pcDragPos = { ...pos };
          setExplorerOsDragItems(items.map((i) => ({ path: i.path, kind: i.kind === 'dir' ? 'dir' : 'file' })));
        }
        return true;
      };
      const resetDesktop = () => {
        finishOsDrag(dragId);
        if (pcOsDrag?.dragId === dragId) pcOsDrag = null;
        if (dragToken !== null) dragAnim.restoreRows(dragToken);
      };
      try {
        const res = host.dragOut?.(allowed, startVisual, { dragId, dragImage, ...(cardMetrics ? { cardMetrics } : {}) });
        if (res === false) resetDesktop();
        else if (res && typeof (res as Promise<boolean>).then === 'function') {
          void (res as Promise<boolean>).then((ok) => {
            if (ok === false) resetDesktop();
            else finishOsDrag(dragId);
          }, resetDesktop);
        }
      } catch {
        resetDesktop();
      }
      return;
    }
    host.dragOut?.(allowed, begin);
  }

  let ownOsDragId = '';
  /** OS のドラッグが終わった。アプリの中に落としたときの drop が後から届いても受けられるように、待ってから忘れる */
  function finishOsDrag(dragId: string): void {
    setTimeout(() => {
      if (ownOsDragId !== dragId) return;
      ownOsDragId = '';
      dragItems = null;
      dragTarget = null;
      dropHint.hide();
      stopDragAutoScroll();
      setExplorerOsDragItems(null);
    });
  }

  function startItemDrag(ev: DragEvent, e: Entry): void {
    // 名前の文字を押して書き換えに入った（入るところの）項目も、名前を変えていなければ、書き換えをやめてドラッグする（入力欄の中のドラッグは、文字の選択）
    clearTimeout(renameTimer);
    if (renamingPath === e.path) {
      if ((ev.target instanceof Element && ev.target.closest('.file-explorer-rename')) || renameTo !== shownBase(e.path)) {
        ev.preventDefault();
        return;
      }
      renamingPath = null;
    }
    // タッチのなぞり（範囲の選択）の間は、項目のドラッグにしない
    if (touchDrag) { ev.preventDefault(); return; }
    if (dragOutPress || (dragOutOnPointer && dragOutClickPath === e.path) ||
      (host.dragOut && ev.target instanceof Element && ev.target.closest('.file-explorer-drag-out'))) {
      ev.preventDefault();
      if (!dragOutOnPointer) {
        pressEnd('dragstart');
        dragOutItem(e, undefined, { x: ev.clientX, y: ev.clientY });
      }
      return;
    }
    if (!ev.dataTransfer) return;
    const item = transferItemOf(e);
    const items = explorerSelection.active && explorerSelection.has(e.path) ? selectedItems : [item];
    if (explorerSelection.desktop) host.dragTrace?.('page', pressedFrom);
    dragItems = items;
    pcDragDropHandled = false;
    pcDragPos = { x: ev.clientX, y: ev.clientY };
    setExplorerDragItems(items.map((i) => ({ path: i.path, kind: i.kind === 'dir' ? 'dir' : 'file' })));
    ev.dataTransfer!.effectAllowed = 'copyMove';
    ev.dataTransfer!.setData(EXPLORER_DRAG_TYPE, items.map((i) => i.path).join('|'));
    // フォルダが含まれるときだけ印を付ける（ドロップ先が、落とす前にフォルダかを見分けられる）
    if (items.some((i) => i.kind === 'dir')) ev.dataTransfer!.setData(EXPLORER_DRAG_DIR_TYPE, '1');
    const sourceEls = rowElsForPaths(items.map((i) => i.path));
    const cardMetrics = measureExplorerCardMetrics(sourceEls[0]);
    const iconHtml = cardIconHtml(sourceEls[0]);
    const labelHtml = cardLabelHtml(items.map((i) => ({ name: dropName(i.path, labels.root), kind: i.kind })));
    // M1: Pass an attached offscreen DOM card to setDragImage so both Chromium and WebKitGTK
    // keep the single card visible inside and outside the window without breaking dragstart.
    let useNativeCard = false;
    if (typeof ev.dataTransfer.setDragImage === 'function') {
      const handle = dragAnim.prepareDragImage({
        iconHtml,
        labelHtml,
        many: items.length > 1,
        x: ev.clientX,
        y: ev.clientY,
        metrics: cardMetrics,
      });
      if (handle) {
        ev.dataTransfer.setDragImage(handle.element, handle.offsetX, handle.offsetY);
        useNativeCard = true;
      }
    }
    dragAnim.grab({
      x: ev.clientX,
      y: ev.clientY,
      mode: 'mouse',
      sources: sourceEls,
      draggingClass: 'is-dragging',
      iconHtml,
      labelHtml,
      many: items.length > 1,
      metrics: cardMetrics,
      nativeCard: useNativeCard,
    });
  }

  function endItemDrag(): void {
    stopDragAutoScroll();
    if (!pcDragDropHandled && dragAnim.isActive) {
      void dragAnim.dropBack(pcDragPos);
    }
    pcDragDropHandled = false;
    dragItems = null;
    setExplorerDragItems(null);
    dragTarget = null;
  }

  function isInternalDrag(ev: DragEvent): boolean {
    // OS のドラッグは、この部品が始めたものだけを項目のドラッグとして扱う（他からはファイルとして受ける）
    return !!ev.dataTransfer?.types.includes(EXPLORER_DRAG_TYPE) || (ownOsDragId !== '' && isExplorerDrag(ev.dataTransfer));
  }

  /** フォルダ項目の上（内部 DnD と外部 OS ファイルの両方を受ける） */
  function folderDragOver(ev: DragEvent, folderPath: string): void {
    const internal = isInternalDrag(ev);
    const external = isExternalFileDrag(ev);
    if (!internal && !external) return;
    if (internal) {
      if (!dragItems) return;
      if (dragItems.some((i) => i.path === folderPath || (i.kind === 'dir' && folderPath.startsWith(i.path + '/'))) || dragItems.every((i) => isNoopDrop(i, folderPath))) return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer!.dropEffect = external ? 'copy' : explorerDropEffect(ev);
    dragTarget = folderPath;
    if (external) dropHint.show(ev, dropHint.label(dropName(folderPath, labels.root), 'copy'));
    else dropHint.showMove(ev, dropName(folderPath, labels.root));
  }

  function folderDragLeave(folderPath: string): void {
    if (dragTarget === folderPath) dragTarget = null;
    dropHint.hide();
  }

  async function folderDrop(ev: DragEvent, folderPath: string): Promise<void> {
    const items = dragItems;
    dragItems = null;
    dragTarget = null;

    if (isInternalDrag(ev)) {
      if (!items) return;
      ev.preventDefault();
      ev.stopPropagation();
      pcDragDropHandled = true;
      stopDragAutoScroll();
      const op: TransferOp = dropHint.copyOnDrop(ev) ? 'copy' : 'move';
      const targetEl = (ev.currentTarget as HTMLElement | null) ?? rowElForPath(folderPath);
      const dragToken = dragAnim.currentToken;
      void dragAnim.dropInto(targetEl, { x: ev.clientX, y: ev.clientY }, { keepDimmed: op === 'move' });
      await performInternalTransfer(op, items, folderPath, true, op === 'move', dragToken);
      return;
    }

    if (isExternalFileDrag(ev)) {
      if (pcOsDrag) {
        pcOsDrag.dropHandled = true;
        const targetEl = (ev.currentTarget as HTMLElement | null) ?? rowElForPath(folderPath);
        void dragAnim.dropInto(targetEl, { x: ev.clientX, y: ev.clientY }, { keepDimmed: false });
      }
      await bodyExternalDrop(ev, folderPath);
    }
  }

  function crumbDragOver(ev: DragEvent, dirPath: string): void {
    const internal = isInternalDrag(ev);
    const external = isExternalFileDrag(ev);
    if (!internal && !external) return;
    if (internal) {
      if (!dragItems) return;
      if (dragItems.some((i) => i.path === dirPath || (i.kind === 'dir' && dirPath.startsWith(i.path + '/'))) || dragItems.every((i) => isNoopDrop(i, dirPath))) return;
    }
    ev.preventDefault();
    ev.dataTransfer!.dropEffect = external ? 'copy' : explorerDropEffect(ev);
    dragTarget = '__crumb__' + dirPath;
    if (external) dropHint.show(ev, dropHint.label(dropName(dirPath, labels.root), 'copy'));
    else dropHint.showMove(ev, dropName(dirPath, labels.root));
  }

  function crumbDragLeave(dirPath: string): void {
    if (dragTarget === '__crumb__' + dirPath) dragTarget = null;
    dropHint.hide();
  }

  async function crumbDrop(ev: DragEvent, dirPath: string): Promise<void> {
    const items = dragItems;
    dragItems = null;
    dragTarget = null;

    if (isInternalDrag(ev)) {
      if (!items) return;
      ev.preventDefault();
      pcDragDropHandled = true;
      stopDragAutoScroll();
      const op: TransferOp = dropHint.copyOnDrop(ev) ? 'copy' : 'move';
      const targetEl = (ev.currentTarget as HTMLElement | null) ?? null;
      const dragToken = dragAnim.currentToken;
      void dragAnim.dropInto(targetEl, { x: ev.clientX, y: ev.clientY }, { keepDimmed: op === 'move' });
      await performInternalTransfer(op, items, dirPath, true, op === 'move', dragToken);
      return;
    }

    if (isExternalFileDrag(ev)) {
      if (pcOsDrag) {
        pcOsDrag.dropHandled = true;
        const targetEl = (ev.currentTarget as HTMLElement | null) ?? null;
        void dragAnim.dropInto(targetEl, { x: ev.clientX, y: ev.clientY }, { keepDimmed: false });
      }
      await bodyExternalDrop(ev, dirPath);
    }
  }

  $effect(() => {
    explorer.dropDragged = async (destDir, op) => {
      const items = dragItems;
      if (!items) return;
      pcDragDropHandled = true;
      stopDragAutoScroll();
      const dragToken = dragAnim.currentToken;
      void dragAnim.dropInto(null, pcDragPos, { keepDimmed: op === 'move' });
      await performInternalTransfer(op, items, destDir, true, op === 'move', dragToken);
    };
    return () => {
      explorer.dropDragged = null;
    };
  });

  /** True when dropping `item` into `destDir` would be a no-op (already in that folder, or a folder dropped into itself or its descendant). */
  /** 自分が始めたドラッグの元が、いま見ている置き場所か（別のタブでも、同じ置き場所なら移動にする） */
  function isOwnPlace(own: { api: unknown; scopeKey: string; place?: object }): boolean {
    return (own.api === api || own.place === explorerBuffer) && own.scopeKey === scopeSource.key();
  }

  function isNoopDrop(item: TransferItem, destDir: string): boolean {
    if (parentOf(item.path) === destDir) return true;
    return !item.trash && item.kind === 'dir' && (destDir === item.path || destDir.startsWith(item.path + '/'));
  }

  async function performInternalTransfer(op: TransferOp, items: TransferItem[], destDir: string, selectLanded = false, animateRows = false, dragToken: number | null = null): Promise<void> {
    const moving = items.filter((item) => !isNoopDrop(item, destDir));
    if (moving.length === 0) {
      if (animateRows) dragAnim.restoreRows(dragToken);
      return;
    }
    await transferInScope(op, moving, destDir, selectLanded, animateRows, dragToken);
  }

  /**
   * 移動・コピーを 1 回で行う（貼り付け・ドラッグ）。宛先の一覧は未読なら取り直す。
   * 上書きの確認や応答を待つあいだに置き場所が変わったら、新しい置き場所へは何も送らない（残りは移さず、そのことを表示する）。
   */
  async function transferInScope(op: TransferOp, items: TransferItem[], destDir: string, selectLanded = false, animateRows = false, dragToken: number | null = null): Promise<void> {
    const why = writeBlock(destDir);
    if (why) {
      if (animateRows) dragAnim.restoreRows(dragToken);
      host.toast(why, 'error');
      return;
    }
    const scope = beginScope();
    const fetched = await fetchDestEntries(destDir);
    if (!scope.alive()) {
      if (animateRows) dragAnim.restoreRows(dragToken);
      host.toast(SERVER_CHANGED, 'error');
      return;
    }
    if (!fetched) {
      if (animateRows) dragAnim.restoreRows(dragToken);
      return; // エラーは fetchDestEntries がトーストで通知済み
    }
    const release = explorerHistory.hold();
    try {
      await transferTo(op, items, destDir, scope, fetched, selectLanded, animateRows, dragToken);
    } finally {
      release();
    }
  }

  async function transferTo(op: TransferOp, items: TransferItem[], destDir: string, scope: Scope, fetched: ReadonlyMap<string, Entry>, selectLanded = false, animateRows = false, dragToken: number | null = null): Promise<void> {
    const verb = op === 'move' ? '移動' : 'コピー';
    const ctl = new AbortController();
    const task = explorerTasks.start(`${dropName(destDir, labels.root)} へ ${items.length}項目を${verb}`, items.length, () => ctl.abort());
    let confirmShown = false;
    const result = await runTransfer({
      rules,
      errorText: (e) => host.errorText(e),
      op,
      items,
      destDir,
      destEntries: new Map(fetched),
      confirm: (c) => {
        confirmShown = true;
        if (animateRows) dragAnim.restoreRows(dragToken);
        return host.confirm(c);
      },
      api: scopedTransfer(scope),
      concurrency: api.transferConcurrency,
      invalidate: (p) => {
        if (scope.alive()) dirIndex.invalidate(p);
      },
      onProgress: (done, total, name) => task.progress(done, total, name),
      signal: ctl.signal,
    });
    if (animateRows) {
      if (op === 'move' && scope.alive() && !confirmShown && !result.aborted && result.failed.length === 0 && result.applied.length > 0) {
        const movedPaths = result.applied.map((a) => a.from);
        for (const p of movedPaths) suppressItemAnimPaths.add(p);
        const entry = {
          paths: movedPaths,
          token: dragToken,
          animDone: false,
          timer: setTimeout(() => {
            entry.animDone = true;
            flushPendingCollapses(true);
          }, 60_000),
        };
        pendingCollapses.push(entry);
        void dragAnim.collapseRows(rowElsForPaths(movedPaths), dragToken).finally(() => {
          entry.animDone = true;
          const l = listing;
          flushPendingCollapses(l?.kind === 'ok' && !l.stale);
        });
      } else {
        dragAnim.restoreRows(dragToken);
      }
    }
    if (!scope.alive()) {
      // An entry would act on the new place, so nothing of this can be undone.
      if (result.applied.length > 0 || result.failed.some((x) => x.to !== undefined)) explorerHistory.pushBarrier(`${verb}: ${items.length} 件`, SERVER_CHANGED);
      task.fail(SERVER_CHANGED);
      host.toast(SERVER_CHANGED, 'error');
      return;
    }
    // 切り取りで移動したものを外す。接続先が変わった場合は、新しいバッファには触らない。
    if (op === 'move') explorerBuffer.remove([...result.done, ...result.skipped].map((i) => i.path));
    const told = await recordTransfer(op, items.length, result);
    // 同じフォルダへのコピー（` copy` を付けた名前になる）は、そのまま名前の書き換えに入る
    const only = result.applied.length === 1 && op === 'copy' ? result.applied[0] : null;
    const renameOnly = !!(only && parentOf(only.from) === parentOf(only.to) && parentOf(only.to) === fileExplorer.dir);
    if (renameOnly && only) {
      pendingRename = only.to;
      setTimeout(() => {
        if (pendingRename === only.to) pendingRename = null;
      }, 5000);
    } else if (selectLanded && result.applied.length > 0 && fileExplorer.dir === destDir && scope.alive()) {
      const landed = result.applied.map((a) => a.to).filter((p) => parentOf(p) === destDir);
      if (landed.length > 0) pendingSelect = { dir: destDir, scopeKey: scope.url, paths: landed };
    }
    const failure = transferFailure(result);
    const msg = failure === null ? null : [failure, ...told].join('。');
    if (msg === null && result.aborted) {
      host.toast(cancelledText(verb, result.done.length));
    } else if (msg) {
      task.fail(msg);
      host.toast(msg, 'error');
    } else {
      task.done();
    }
  }

  /** コピーしてできた項目を、一覧に現れたら、名前の書き換えに入る（一覧の再読み込みを待つ） */
  let pendingRename = $state<string | null>(null);
  $effect(() => {
    const path = pendingRename;
    if (path === null) return;
    const made = shownEntries.find((e) => e.path === path);
    if (!made) return;
    untrack(() => {
      pendingRename = null;
      explorerSelection.replace([path]);
      startRename(made);
    });
  });

  /** Select items that landed from a drop once the listing updates; cancel if the user navigated away. */
  let pendingSelect = $state<{ dir: string; scopeKey: string; paths: string[] } | null>(null);
  $effect(() => {
    const req = pendingSelect;
    if (!req) return;
    const dir = fileExplorer.dir;
    const sk = scopeSource.key();
    if (dir !== req.dir || sk !== req.scopeKey) {
      untrack(() => { pendingSelect = null; });
      return;
    }
    const l = listing;
    if (l?.kind !== 'ok' || l.stale) return;
    const present = req.paths.filter((p) => [...l.entries.values()].some((e) => e.path === p));
    untrack(() => {
      pendingSelect = null;
      if (present.length === 0) return;
      explorerSelection.replace(present);
      if (explorerSelection.desktop) {
        void tick().then(() => {
          if (fileExplorer.dir !== req.dir || scopeSource.key() !== req.scopeKey) return;
          const active = document.activeElement;
          const typing = renamingPath !== null || (active instanceof HTMLElement && (active.isContentEditable || !!active.closest('input, textarea, [contenteditable="true"]')));
          if (typing) return;
          focusRow(present[0]);
          const el = [...(bodyEl?.querySelectorAll<HTMLElement>('.file-explorer-item') ?? [])].find((x) => x.dataset.path === present[0]);
          if (el) scrollIntoViewBelowHeader(el);
        });
      }
    });
  });

  // 貼り付けを始めてから、できた項目が一覧に現れる（名前の書き換えに入る）までの間、これが 0.5 秒を超えたら、カーソルを「待つ」にする
  const WAIT_CURSOR_MS = 500;
  let waitCursor = $state(false);
  $effect(() => {
    if (!pasting && pendingRename === null) {
      waitCursor = false;
      return;
    }
    const t = setTimeout(() => (waitCursor = true), WAIT_CURSOR_MS);
    return () => clearTimeout(t);
  });

  /** 移動・コピーを、元に戻せる履歴に積む（上書きしたものは、元に戻せないことを、元に戻すときに表示する）。
   * Failed items are looked at too: what they left behind is recorded, or reported. Returns the sentences to show now.
   */
  async function recordTransfer(op: TransferOp, count: number, result: TransferResult): Promise<string[]> {
    const invalidate = (p: string): void => dirIndex.invalidate(p);
    const place = thisPlace();
    const told: string[] = [];
    const stays: string[] = [];
    const ok = result.applied.filter((a) => !a.overwrote);
    const moves = ok.filter((a) => a.op === 'move').map(({ from, to }) => ({ from, to }));
    const made: { from: string; to: string }[] = ok.filter((a) => a.op === 'copy').map(({ from, to }) => ({ from, to }));
    const overwrote = result.applied.filter((a) => a.overwrote);
    if (overwrote.length > 0) stays.push(`${namesText(overwrote.map((a) => a.to))}は上書きしたため、戻せません`);
    for (const x of result.failed) {
      if (x.to === undefined) continue;
      const name = `「${shownBase(x.to)}」`;
      if (x.overwrote) {
        stays.push(`${name}は、上書きの途中で失敗したため、戻せません`);
        continue;
      }
      const left = await inspectFailed(api, x.to, x.code).catch(() => 'mixed' as const);
      if (left === 'mixed') {
        const text = `${name}が、貼り付け先に途中まで残っている場合があります。元と見比べてください`;
        told.push(text);
        stays.push(text);
      }
    }
    const parts: HistoryEntry[] = [];
    if (moves.length > 0) parts.push(moveEntry(api, moves, invalidate));
    if (made.length > 0) {
      // Undoing these deletes for good where there is no trash, so remember what they look like now.
      const copies: { from: string; to: string; snapshot?: TreeSnapshot }[] = [];
      for (const c of made) copies.push({ ...c, snapshot: (await readTree(api, c.to).catch(() => null)) ?? undefined });
      parts.push(copyEntry(api, copies, invalidate, { trash: place.trash, where: whereText }));
    }
    pushParts(`${op === 'move' ? '移動' : 'ペースト'}: ${count} 件`, parts, stays);
    return told;
  }

  /**
   * 宛先フォルダの一覧を取得して返す共通ヘルパー。
   * キャッシュがあればそのまま、なければ api.list で明示取得。
   * 失敗時はトーストでエラーを通知して null を返す（書込なし保証）。
   */
  async function fetchDestEntries(destDir: string): Promise<ReadonlyMap<string, Entry> | null> {
    const cached = dirIndex.state(destDir);
    if (cached?.kind === 'ok') return cached.entries;
    try {
      const listed = await api.list(destDir);
      return new Map(listed.map((e) => [e.name, e]));
    } catch (err) {
      host.toast(`宛先の一覧を取得できませんでした: ${host.errorText(err)}`, 'error');
      return null;
    }
  }

  // ---- 外部 OS ファイルのドロップ（アップロード）。内部 DnD と分けてカウンタで入退場を管理 ----
  let externalDragOver = $state(false);
  let externalDragDepth = 0;

  function isExternalFileDrag(ev: DragEvent): boolean {
    return !!ev.dataTransfer?.types.includes('Files') && !isInternalDrag(ev);
  }

  function explorerDragEnter(ev: DragEvent): void {
    if (!isExternalFileDrag(ev)) return;
    externalDragDepth++;
    externalDragOver = true;
  }

  function explorerDragLeave(ev: DragEvent): void {
    if (!isExternalFileDrag(ev)) return;
    externalDragDepth = Math.max(0, externalDragDepth - 1);
    if (externalDragDepth === 0) externalDragOver = false;
  }

  async function bodyExternalDrop(ev: DragEvent, overrideDir?: string): Promise<void> {
    externalDragOver = false;
    externalDragDepth = 0;
    if (!ev.dataTransfer) return;
    // Windows: dropRootsOf は必ずドロップイベントの中で同期的に呼ぶ（後からは取れない）
    const roots = host.osDrop.rootsOf(ev.dataTransfer);
    if (roots.length === 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (pcOsDrag && !pcOsDrag.dropHandled) {
      pcOsDrag.dropHandled = true;
      void dragAnim.dropInto(null, { x: ev.clientX, y: ev.clientY }, { keepDimmed: false });
    }
    // destDir と serverUrl は await 前にキャプチャ（ユーザーが await 中にフォルダ/置き場所を変えても意図した先へ）
    const destDir = overrideDir ?? fileExplorer.dir;
    const serverUrl = scopeSource.key();
    const entries = await host.osDrop.entriesFromRoots(roots);
    await uploadOsDropEntries(entries, destDir, serverUrl);
  }

  /**
   * OS ドロップ（Windows HTML5 / Linux ネイティブ）の階層アップロード共通処理。OS 原本は変更しない。
   * destDir と serverUrl は呼び出し元が await 前に捕捉して渡す（ユーザーが途中でフォルダ移動・置き場所切替しても意図した先へ送る）。
   * 安全方針:
   *  - 宛先一覧が未読・loading・error なら明示取得。失敗なら書込不可
   *  - 空フォルダも保持する（mkdir のみ）
   *  - 根レベルの同名（クロスタイプ含む）・名前エラーは中止
   *  - 根ファイルの上書きは確認
   *  - mkdir はいかなるエラーでも中止（409 exists も「マージ禁止」なので再開しない）
   *  - 各 write 前に置き場所スコープを確認
   */
  async function uploadOsDropEntries(entries: OsDropEntry[], destDir: string, serverUrl: string): Promise<void> {
    if (entries.length === 0) return;
    const why = writeBlock(destDir);
    if (why) {
      host.toast(why, 'error');
      return;
    }

    if (scopeSource.key() !== serverUrl) {
      host.toast(UPLOAD_SCOPE_CHANGED, 'error');
      return;
    }
    const fetchedEntries = await fetchDestEntries(destDir);
    if (scopeSource.key() !== serverUrl) {
      host.toast(UPLOAD_SCOPE_CHANGED, 'error');
      return;
    }
    if (!fetchedEntries) return; // エラーは fetchDestEntries がトースト通知済み
    const destEntries = fetchedEntries;

    // L10: Check native-file support before asking overwrite confirmations.
    const hasNative = entries.some((e) => !e.dir && !!e.nativePath);
    if (hasNative && !api.copyLocalFile && !api.putNative) {
      host.toast('この場所にはドロップできません', 'error');
      return;
    }

    // 上書きを取り消した根のファイル（その 1 件だけ送らない。他は続ける）
    const declined = new Set<string>();
    /** Root files that overwrite an item: its own name, which may differ from the incoming one */
    const overwritten = new Map<string, string>();
    const rootEntries = entries.filter((e) => !e.rel.includes('/'));
    for (const e of rootEntries) {
      const nameErr = rules.nameError(destDir, e.rel);
      if (nameErr) { host.toast(nameErr, 'error'); return; }
      const inSpecial = inSpecialDir(rules, destDir);
      if (inSpecial && e.dir) { host.toast(ruleTexts(rules).noSubfolder, 'error'); return; }
      const same = sameNameEntry(rules, destEntries, destDir, e.rel);
      if (same) {
        if (e.dir) {
          // フォルダ→同名あり: クロスタイプ問わずマージ禁止
          host.toast(`「${e.rel}」と同じ名前の${same.kind === 'dir' ? 'フォルダ' : 'ファイル'}があります。中止しました`, 'error');
          return;
        } else {
          if (same.kind === 'dir') {
            host.toast(`「${e.rel}」と同じ名前のフォルダがあります。中止しました`, 'error');
            return;
          }
          if (e.nativePath && !api.copyLocalFile && api.putNative) {
            host.toast(`この場所では上書きできません: ${e.rel}`, 'error');
            declined.add(e.rel);
            continue;
          }
          if (!(await host.confirm(overwriteConfirm(rules, childPath(destDir, same.name))))) {
            declined.add(e.rel);
            continue;
          }
          overwritten.set(e.rel, same.name);
          if (scopeSource.key() !== serverUrl) {
            host.toast(UPLOAD_SCOPE_CHANGED, 'error');
            return;
          }
        }
      }
    }

    if (declined.size > 0) host.toast(`上書きを取り消した ${declined.size} 件は送っていません`);
    const todo = entries.filter((e) => !declined.has(e.rel));
    const uploadCtl = new AbortController();
    const task = todo.length > 0 ? explorerTasks.start(`${dropName(destDir, labels.root)} へ ${todo.length}項目をアップロード`, todo.length, () => uploadCtl.abort()) : null;
    // 逐次処理（OsDropEntry は親先の順に並んでいる）
    let doneCount = 0;
    const landedRootPaths: string[] = [];
    // Taken in from outside: nothing to go back to, so the next undo must not reach for something older.
    explorerHistory.pushBarrier(`取り込み: ${todo.length} 件`);
    // 置き場所が対応していれば、根のフォルダは一時の名前で作り、終わってから最後の名前にする
    const staged = new Map<string, string>(api.stageFolders ? todo.filter((e) => e.dir && !e.rel.includes('/')).map((e) => [e.rel, stagingName()]) : []);
    const placeOf = (rel: string): string => {
      const [root, ...rest] = rel.split('/');
      return childPath(destDir, [staged.get(root) ?? overwritten.get(root) ?? root, ...rest].join('/'));
    };
    const unpublished = new Set<string>();
    /** 作った一時の名前のフォルダを、最後の名前にする。更新のための中断では、そのままにする */
    const publish = async (): Promise<void> => {
      for (const name of unpublished) {
        if (explorerTasks.closing || scopeSource.key() !== serverUrl) return;
        const from = placeOf(name);
        const to = childPath(destDir, name);
        try {
          await renameStaged(api, from, to, () => explorerTasks.closing || scopeSource.key() !== serverUrl);
        } catch (err) {
          host.toast(`「${shownName(name)}」は隠しフォルダ「${shownBase(from)}」に残っています: ${host.errorText(err)}`, 'error');
        }
        dirIndex.invalidate(from);
        dirIndex.invalidate(to);
      }
      unpublished.clear();
    };
    for (const e of entries) {
      if (declined.has(e.rel)) continue;
      if (uploadCtl.signal.aborted) break;
      if (scopeSource.key() !== serverUrl) {
        task?.fail(UPLOAD_SCOPE_CHANGED);
        host.toast(UPLOAD_SCOPE_CHANGED, 'error');
        return;
      }
      const path = placeOf(e.rel);
      if (e.dir) {
        try {
          await api.mkdir(path);
          dirIndex.invalidate(path);
          if (staged.has(e.rel)) unpublished.add(e.rel);
          if (!e.rel.includes('/')) landedRootPaths.push(childPath(destDir, e.rel));
        } catch (err) {
          // 409 exists を含むすべてのエラーで中断（マージ禁止・再開禁止）
          const msg = `フォルダ「${e.rel}」を作れませんでした: ${host.errorText(err)}`;
          task?.fail(msg);
          host.toast(msg, 'error');
          await publish();
          return;
        }
      } else {
        try {
          if (e.nativePath) {
            if (api.copyLocalFile) {
              await api.copyLocalFile(e.nativePath, path, overwritten.has(e.rel), {
                signal: uploadCtl.signal,
                onProgress: (ratio) => task?.progress(doneCount + ratio, todo.length, e.rel),
              });
            } else if (api.putNative && !overwritten.has(e.rel)) {
              await api.putNative(path, e.nativePath, uploadCtl.signal);
            } else {
              throw new Error('この場所では、この方法でコピーできません');
            }
          } else {
            const blob = await e.read();
            if (scopeSource.key() !== serverUrl) {
              task?.fail(UPLOAD_SCOPE_CHANGED);
              host.toast(UPLOAD_SCOPE_CHANGED, 'error');
              return;
            }
            await api.write(path, blob);
          }
          dirIndex.invalidate(path);
          if (!e.rel.includes('/')) landedRootPaths.push(path);
        } catch (err) {
          if (uploadCtl.signal.aborted) break;
          host.toast(`「${e.rel}」を送れませんでした: ${host.errorText(err)}`, 'error');
          // ファイルの失敗は続ける（並行他ファイルへの影響なし）
        }
      }
      task?.progress(++doneCount, todo.length, e.rel);
    }
    await publish();
    if (uploadCtl.signal.aborted) {
      if (task) explorerTasks.dismiss(task.id);
      host.toast(cancelledText('アップロード', doneCount));
    } else {
      task?.done();
    }
    if (landedRootPaths.length > 0 && fileExplorer.dir === destDir && scopeSource.key() === serverUrl) {
      pendingSelect = { dir: destDir, scopeKey: serverUrl, paths: landedRootPaths };
    }
  }

  function bodyDragOver(ev: DragEvent): void {
    if (props.cover) return;
    if (isInternalDrag(ev) && dragItems) {
      if (dragItems.every((i) => isNoopDrop(i, fileExplorer.dir))) return;
      ev.preventDefault();
      ev.dataTransfer!.dropEffect = explorerDropEffect(ev);
      dragTarget = '';
      dropHint.showMove(ev, dropName(fileExplorer.dir, labels.root));
      return;
    }
    if (isExternalFileDrag(ev)) {
      ev.preventDefault();
      ev.dataTransfer!.dropEffect = 'copy';
      dropHint.show(ev, dropHint.label(dropName(fileExplorer.dir, labels.root), 'copy'));
    }
  }

  function bodyDragLeave(ev: DragEvent): void {
    // body から出たとき（フォルダ項目経由の dragLeave は stopPropagation で届かない）
    dropHint.hide();
    if (dragTarget === '') dragTarget = null;
  }

  async function bodyDrop(ev: DragEvent): Promise<void> {
    if (isInternalDrag(ev)) {
      const items = dragItems;
      dragItems = null;
      dragTarget = null;
      if (!items) return;
      ev.preventDefault();
      ev.stopPropagation();
      pcDragDropHandled = true;
      stopDragAutoScroll();
      if (items.every((i) => isNoopDrop(i, fileExplorer.dir))) {
        void dragAnim.dropBack({ x: ev.clientX, y: ev.clientY });
        return;
      }
      const op: TransferOp = dropHint.copyOnDrop(ev) ? 'copy' : 'move';
      void dragAnim.dropInto(null, { x: ev.clientX, y: ev.clientY }, { keepDimmed: op === 'move' });
      await performInternalTransfer(op, items, fileExplorer.dir, true, op === 'move');
      return;
    }
    if (isExternalFileDrag(ev)) {
      await bodyExternalDrop(ev);
    }
  }

  function openMkdir(asDir = false): void {
    mkdirAsDir = asDir;
    mkdirName = '';
    mkdirError = null;
    mkdirOpen = true;
  }

  /** 項目へのショートカットを、同じフォルダに作る（元に戻せる置き場所は、元に戻すとゴミ箱へ入れる） */
  async function makeShortcut(e: Entry): Promise<void> {
    try {
      const made = await api.createShortcut!(e.path);
      await recordCreated(made.path, 'file', false);
      dirIndex.invalidate(made.path);
    } catch (err) {
      host.toast(host.errorText(err), 'error');
    }
  }

  async function submitMkdir(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    if (mkdirBusy) return;
    const dir = fileExplorer.dir;
    const typed = mkdirName.trim();
    const isDir = mkdirAsDir || /[/\\]$/.test(typed);
    const name = isDir ? typed.replace(/[/\\]+$/, '').trim() : typed;
    const blocked = writeBlock(dir);
    if (blocked) {
      mkdirError = blocked;
      return;
    }
    // 特別なフォルダの中のフォルダは、ここでは断らない（置き場所の側が断る。disnans の WebDAV は 403 を返す）。失敗は、下で理由を出す
    const bad = rules.nameError(dir, name);
    if (bad) {
      mkdirError = bad;
      return;
    }
    // write は同名を黙って上書きするので、先に同名がないか確認する（フォルダも、置き場所ごとの違いに頼らない）
    const st = dirIndex.state(dir);
    if (st?.kind === 'ok' && sameNameEntry(rules, st.entries, dir, name)) {
      mkdirError = '同じ名前のファイルかフォルダがあります';
      return;
    }
    const path = childPath(dir, name);
    mkdirBusy = true;
    try {
      if (isDir) await api.mkdir(path);
      else await api.write(path, '');
      await recordCreated(path, isDir ? 'dir' : 'file');
      dirIndex.invalidate(path);
      mkdirOpen = false;
    } catch (err) {
      mkdirError = host.errorText(err);
    } finally {
      mkdirBusy = false;
    }
  }
</script>

<svelte:window
  onpointermove={moveDragOut}
  onpointerup={(ev) => { if (dragOutPress?.pointer === ev.pointerId) clearDragOut(); }}
  onpointercancel={(ev) => { if (dragOutPress?.pointer === ev.pointerId) clearDragOut(); }}
  onlostpointercapture={(ev) => { if (dragOutPress?.pointer === ev.pointerId) clearDragOut(); }}
  ondragovercapture={(ev) => {
    if ((!dragItems && !pcOsDrag) || !dragAnim.isActive) return;
    if (ev.clientX !== 0 || ev.clientY !== 0) {
      pcDragPos = { x: ev.clientX, y: ev.clientY };
      if (pcOsDrag) {
        pcOsDrag.lastPos = { x: ev.clientX, y: ev.clientY };
        pcOsDrag.inWindow = true;
      }
      dragAnim.move(ev.clientX, ev.clientY);
      updateDragAutoScroll(ev.clientX, ev.clientY);
    }
  }}
  ondragleavecapture={(ev) => {
    if (ev.relatedTarget === null) {
      stopDragAutoScroll();
      if (pcOsDrag) pcOsDrag.inWindow = false;
    }
  }}
  onblur={clearDragOut}
  onkeydown={(ev) => {
    if (bodyEl?.closest('[inert]')) return;
    if (ev.key === 'Escape') {
      clearDragOut();
      stopDragAutoScroll();
    }
    searchWindowKey(ev);
    escapeKey(ev);
    explorerKey(ev);
  }}
/>

<div class="file-explorer" class:file-explorer-wait={waitCursor} class:file-explorer-name-fixed={colWidths.name !== undefined} data-touch-dragging={androidDragActive || touchDrag !== null ? '' : undefined} role="region" aria-label="ファイルエクスプローラー" style={colStyle}
  ondragenter={explorerDragEnter}
  ondragleave={explorerDragLeave}
>
  <!-- 上端: 部品（戻る・進む・上へ・パス・選んだ項目の操作・検索など。並びと出す／出さないは、利用者が決める）と、右端の ≡。
       パス欄は、残りの幅を使う。必ず 1 行。狭いときはパス欄を最小幅まで縮め、それでも入らない部品は、右から順に隠す（fitBar） -->
  <PanelBar class="file-explorer-bar">
    <span hidden use:fitBar></span>
    {#each headerIds as id (id)}
      {@render headerPart(id)}
    {/each}
    {#snippet actions()}
    <span class="file-explorer-popup file-explorer-tasks-wrap">
      <IconButton
        class="file-explorer-tasks-btn"
        label="タスク"
        title="タスク"
        active={tasksOpen}
        aria-haspopup="dialog"
        aria-expanded={tasksOpen}
        onclick={() => (tasksOpen = !tasksOpen)}
      >
        <!-- アイコンが変わるときはフェードスルー: 全体の 3 割で消え、残りの 7 割で現れる（両方を同じマスに重ね、現れる側は消え終わってから始める） -->
        <span class="file-explorer-tasks-icons">
          {#key tasksIcon}
            <span class="file-explorer-tasks-state" in:tasksFade={{ delay: tasksIconOutMs, duration: tasksIconInMs }} out:tasksFade={{ duration: tasksIconOutMs }}>
              {#if tasksIcon === 'running'}
                <Loader size={18} label="" />
                <span class="file-explorer-tasks-badge">{explorerTasks.runningCount}</span>
              {:else if tasksIcon === 'done'}
                <span class="file-explorer-tasks-done"><CircleCheck size={18} /></span>
              {:else}
                <ListChecks size={18} />
              {/if}
            </span>
          {/key}
        </span>
      </IconButton>
      {#if tasksOpen}
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
        <div class="menu-backdrop" onclick={() => (tasksOpen = false)}></div>
        <div class="file-explorer-tasks-popover" role="dialog" aria-label="タスク一覧">
          <div class="file-explorer-tasks-head">
            <span>タスク</span>
            {#if explorerTasks.list.some((t) => t.status !== 'running')}
              <button type="button" class="file-explorer-tasks-clear" onclick={() => explorerTasks.clearFinished()}>完了済みをクリア</button>
            {/if}
          </div>
          {#if explorerTasks.list.length === 0}
            <p class="file-explorer-tasks-empty muted">実行中のタスクはありません</p>
          {:else}
            <ul class="file-explorer-tasks-list scroll">
              {#each explorerTasks.list as t (t.id)}
                <li class="file-explorer-task">
                  <span class="file-explorer-task-icon" class:task-done={t.status === 'done'} class:task-err={t.status === 'error'}>
                    {#if t.status === 'running'}
                      <Loader size={16} label="" />
                    {:else if t.status === 'done'}
                      <CircleCheck size={16} />
                    {:else}
                      <CircleAlert size={16} />
                    {/if}
                  </span>
                  <div class="file-explorer-task-body">
                    <div class="file-explorer-task-label">{t.label}</div>
                    {#if t.status === 'error' && t.error}
                      <div class="file-explorer-task-err">{t.error}</div>
                    {:else if t.total > 0}
                      <div class="file-explorer-task-meta muted">
                        <span>{t.done} / {t.total}</span>
                        {#if t.detail}<span class="file-explorer-task-detail">{t.detail}</span>{/if}
                      </div>
                      <div class="file-explorer-task-bar"><span style:width="{Math.min(100, Math.round((t.done / t.total) * 100))}%"></span></div>
                    {:else if t.status === 'done'}
                      <div class="file-explorer-task-meta muted">完了</div>
                    {/if}
                  </div>
                  <IconButton label={t.status === 'running' && t.cancel ? '中止' : '閉じる'} onclick={() => explorerTasks.dismiss(t.id)}><X size={14} /></IconButton>
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {/if}
    </span>
    <span class="file-explorer-popup">
      <IconButton label="メニュー" title="メニュー" active={menuOpen} onclick={() => (menuOpen = !menuOpen)}><MenuIcon size={18} /></IconButton>
      {#if menuOpen}
        <Menu class="file-explorer-popup-menu file-explorer-menu" label="{labels.root}の操作" onclose={() => (menuOpen = false)}>
          <!-- 表示・並び替えは、開いているフォルダの設定（各デバイスに保存。決めていない下のフォルダも従う） -->
          {#each popupIds as id (id)}
            {#if id === 'back' || id === 'forward' || id === 'up' || id === 'hidden'}
              {@render props.menu?.(id, () => (menuOpen = false))}
            {:else if id === 'reload'}
              <MenuItem icon={RotateCw} onclick={() => run(triggerReload)}>再読み込み</MenuItem>
            {:else if id === 'selectAll'}
              {#if listing?.kind === 'ok' && explorerSelection.showing && !search.showingResults}
                <MenuItem icon={SquareCheck} onclick={() => run(selectAllListed)}>すべて選択</MenuItem>
              {/if}
            {:else if id === 'copy'}
              <MenuItem icon={Copy} disabled={noneSelected || copyBlocked !== null} onclick={() => run(copySelected)}>コピー</MenuItem>
            {:else if id === 'cut'}
              <MenuItem icon={Scissors} disabled={noneSelected || cutBlocked !== null} onclick={() => run(cutSelected)}>切り取り</MenuItem>
            {:else if id === 'paste'}
              <MenuItem icon={ClipboardPaste} disabled={!canPaste || pasting} onclick={() => run(() => void pasteAny())}>貼り付け</MenuItem>
            {:else if id === 'delete'}
              {#if allWhole}
                <MenuItem icon={RotateCcw} disabled={noneSelected || actionBusy} onclick={() => run(() => void restoreSelected())}>元へ戻す</MenuItem>
                <MenuItem icon={Trash} danger disabled={noneSelected || deleteBlocked !== null || actionBusy} onclick={() => run(removeSelected)}>完全削除</MenuItem>
              {:else}
                <MenuItem icon={Trash} danger disabled={noneSelected || deleteBlocked !== null || actionBusy} onclick={() => run(removeSelected)}>削除</MenuItem>
              {/if}
            {:else if id === 'search'}
              <MenuItem icon={SearchIcon} onclick={() => run(() => (search.open ? closeSearch() : openSearch()))}>検索</MenuItem>
            {:else if id === 'newFile'}
              {#if canCreate}<MenuItem icon={FilePlus} onclick={() => run(() => openMkdir())}>新しいファイル</MenuItem>{/if}
            {:else if id === 'newFolder'}
              {#if canCreate}<MenuItem icon={FolderPlus} onclick={() => run(() => openMkdir(true))}>新しいフォルダ</MenuItem>{/if}
            {:else if id === 'view'}
              <p class="file-explorer-menu-head muted">表示</p>
              {#each VIEW_MODES as v (v)}
                <MenuItem onclick={() => run(() => setView(v))}>{VIEW_LABELS[v]}{#if dirView.view === v}<Check size={14} />{/if}</MenuItem>
              {/each}
            {:else if id === 'sort'}
              <p class="file-explorer-menu-head muted">並び替え</p>
              {@render sortItems(() => (menuOpen = false))}
            {/if}
          {/each}
        </Menu>
      {/if}
    </span>
    <input bind:this={fileInput} type="file" multiple hidden onchange={onPicked} />
    {/snippet}
  </PanelBar>

  {#if search.open}
    <div class="file-explorer-search" role="search">
      <SearchIcon size={16} />
      <input
        bind:this={searchInput}
        class="input file-explorer-search-input"
        type="search"
        aria-label={search.mode === 'content' ? 'ファイルの内容を検索' : '名前で検索'}
        placeholder={search.mode === 'content' ? 'ファイルの内容を検索 (ripgrep)' : '名前で絞り込む'}
        autocomplete="off"
        spellcheck="false"
        bind:value={search.text}
        oninput={onSearchInput}
        onkeydown={searchInputKey}
      />
      {#if search.grepAvailable}
        <span class="file-explorer-search-modes" role="group" aria-label="検索の種類">
          <button type="button" class="file-explorer-search-mode" class:active={search.mode === 'name'} onclick={() => setSearchMode('name')}>名前</button>
          <button type="button" class="file-explorer-search-mode" class:active={search.mode === 'content'} onclick={() => setSearchMode('content')}>内容</button>
        </span>
      {/if}
      {#if search.mode === 'content'}
        <label class="file-explorer-search-sub"><input type="checkbox" bind:checked={search.caseSensitive} onchange={onSearchInput} />大小区別</label>
      {:else if search.available}
        <label class="file-explorer-search-sub"><input type="checkbox" bind:checked={search.recursive} onchange={onSearchInput} />サブフォルダも</label>
      {/if}
      <span class="file-explorer-search-status muted" role="status" aria-live="polite">{searchStatus}</span>
      {#if search.running && search.showingResults && !search.error}
        <Loader size={12} label="検索中" />
        <IconButton label="検索を停止" title="検索を停止" onclick={() => search.stop()}><CircleStop size={14} /></IconButton>
      {/if}
      <IconButton label="検索を閉じる" title="検索を閉じる" onclick={closeSearch}><X size={14} /></IconButton>
    </div>
  {/if}

  {#if uploads.length > 0}
    <ul class="file-explorer-uploads" aria-label="送信中のファイル">
      {#each uploads as u (u.key)}
        <li class="file-explorer-upload" class:file-explorer-upload-failed={u.error !== null}>
          <span class="file-explorer-upload-name">{u.name}</span>
          {#if u.error}
            <span class="file-explorer-upload-error" role="alert">{u.error}</span>
          {:else}
            <span class="file-explorer-upload-progress">{Math.round(u.ratio * 100)}%</span>
          {/if}
          <IconButton label="{u.name} を取り消す" onclick={() => dropUpload(u.key)}><X size={14} /></IconButton>
        </li>
      {/each}
    </ul>
  {/if}

  <!-- 項目の外側（空きスペース）を押すと、選択を解除する（項目・バー・メニュー・パンくずは解除しない）。長押し・右クリックでメニュー -->
  <!-- 詳細は、狭い画面では横にはみ出させてスワイプで見る（「…」は右端に固定して常に見せる） -->
  <div
    bind:this={bodyEl}
    class="scroll file-explorer-body"
    class:file-explorer-body-banding={band !== null}
    class:file-explorer-body-details={dirView.view === 'details'}
    class:scroll-x={dirView.view === 'details'}
    class:file-explorer-body-drag-target={dragTarget === ''}
    class:file-explorer-body-external-drop={externalDragOver}
    role="presentation"
    onclick={onbodyclick}
    onscroll={bandSync}
    onpointerdown={(ev) => {
      bodyPressStart(ev);
      bandStart(ev);
    }}
    onpointermove={(ev) => {
      bodyPressMove(ev);
      bandMove(ev);
    }}
    onpointerup={(ev) => {
      bodyPressEnd();
      bandEnd(ev);
    }}
    onpointercancel={(ev) => {
      bodyPressEnd();
      bandEnd(ev);
    }}
    ontouchend={bodyTouchEnd}
    oncontextmenu={bodyContextMenu}
    ondragover={bodyDragOver}
    ondragleave={bodyDragLeave}
    ondrop={(ev) => void bodyDrop(ev)}
  >
    {#if !props.cover}{@render props.statusBanner?.()}{/if}
    {#if props.cover}
      {@render props.cover()}
    {:else if search.showingResults}
      {#if search.mode === 'content'}
        {#if search.grepHits.length === 0}
          {@render noHits()}
        {:else}
          <ul class="file-explorer-list file-explorer-hits" aria-label="内容検索の結果">
            {#each search.grepHits as hit (hit.entry.path)}
              {@const look = props.entryStyle?.(hit.entry) ?? null}
              <li class="file-explorer-grep-hit">
                <div class="file-explorer-hit">
                  <button type="button" class="file-explorer-hit-row" style:--entry-color={look?.color} style:opacity={look?.opacity} onclick={() => activateHit(hit.entry)} onkeydown={(ev) => previewHit(ev, hit.entry)}>
                    <span class="file-explorer-icon">{@render glyph(look, entryAction(hit.entry, host.viewerKind), 18, hit.entry)}</span>
                    <span class="file-explorer-hit-name">{@render hitName(hit.entry)}</span>
                    <span class="file-explorer-hit-place muted">{hitPlace(hit.entry)}</span>
                  </button>
                  <IconButton label="{shownName(hit.entry.name)} のある場所を開く" title="場所を開く" onclick={() => void revealHit(hit.entry)}><FolderSearch size={16} /></IconButton>
                </div>
                <ul class="file-explorer-grep-lines">
                  {#each hit.matches as m, idx (`${m.line}-${idx}`)}
                    <li class="file-explorer-grep-line">
                      <span class="file-explorer-grep-ln muted">{m.line}</span>
                      <code class="file-explorer-grep-txt">{m.text}</code>
                    </li>
                  {/each}
                  {#if hit.more}
                    <li class="file-explorer-grep-line">
                      <span class="file-explorer-grep-ln"></span>
                      <Button variant="ghost" class="file-explorer-grep-more" label="{shownName(hit.entry.name)} の続きを表示" busy={search.loadingLines.has(hit.entry.path)} onclick={() => moreLines(hit.entry)}>続きを表示</Button>
                    </li>
                  {/if}
                </ul>
              </li>
            {/each}
          </ul>
        {/if}
      {:else if search.hits.length === 0}
        {@render noHits()}
      {:else}
        <ul class="file-explorer-list file-explorer-hits" aria-label="検索結果">
          {#each nameSearchHits as e (e.path)}
            {@const look = props.entryStyle?.(e) ?? null}
            <!-- いつもの一覧と同じ見た目（色・アイコン・拡張子）と操作（矢印で移る・Enter で開く・右クリック）にする -->
            <li
              class="file-explorer-hit file-explorer-item"
              data-path={e.path}
              style:--entry-color={look?.color}
              style:opacity={look?.opacity}
              class:file-explorer-item-selected={explorerSelection.desktop && explorerSelection.has(e.path)}
              class:file-explorer-item-cursor={explorerSelection.desktop && cursorPath === e.path}
              oncontextmenu={(ev) => hitContextMenu(ev, e)}
            >
              <button type="button" class="file-explorer-hit-row" onclick={() => activateHit(e)} onkeydown={(ev) => previewHit(ev, e)}>
                <span class="file-explorer-icon">{@render glyph(look, e.iconKind === 'dir' ? 'enter' : entryAction(e, host.viewerKind), 18, e)}</span>
                <span class="file-explorer-hit-name">{@render hitName(e)}</span>
                <span class="file-explorer-hit-place muted">{hitPlace(e)}</span>
              </button>
              <IconButton label="{shownName(e.name)} のある場所を開く" title="場所を開く" onclick={() => void revealHit(e)}><FolderSearch size={16} /></IconButton>
            </li>
          {/each}
        </ul>
      {/if}
    {:else if listing === undefined || listing.kind === 'loading'}
      <!-- The class makes it a target of the folder slide, like the other states -->
      <Loader center class="file-explorer-status" />
    {:else if listing.kind === 'missing'}
      <p class="file-explorer-status muted">このフォルダは見つかりません。</p>
      <div class="file-explorer-retry"><Button onclick={() => fileExplorer.open('')}>{#snippet children()}{labels.root}へ戻る{/snippet}</Button></div>
    {:else if listing.kind === 'error' && props.bannerExplainsError}
      <!-- 案内（認証・証明書・権限）が原因と対処方法を出している。同じ失敗を 2 度出さない -->
    {:else if listing.kind === 'error'}
      <p class="file-explorer-status file-explorer-error" role="alert">読み込めませんでした: {listing.message}</p>
      <div class="file-explorer-retry"><Button onclick={() => fileExplorer.reload()}>{#snippet children()}再読み込み{/snippet}</Button></div>
    {:else if listing.entries.size === 0}
      <p class="file-explorer-status muted">このフォルダには、まだ何もありません。</p>
    {:else}
      {@const sorted = shownEntries}
      {#if dirView.view === 'details'}
        <div class="file-explorer-columns" role="row">
          {#snippet head(key: SortKey, label: string)}
            <!-- 見出しを押すと、その列で並べ替える（今の並びの列には、向きの矢印） -->
            <button type="button" class="file-explorer-col-sort" class:file-explorer-col-sorted={dirView.sortKey === key} title="{label}で並べ替え" onclick={() => sortBy(key)}>
              <span class="file-explorer-col-label">{label}</span>{#if dirView.sortKey === key}{#if dirView.sortOrder === 'asc'}<ArrowUpIcon size={12} aria-label="昇順" />{:else}<ArrowDownIcon size={12} aria-label="降順" />{/if}{/if}
            </button>
          {/snippet}
          {#snippet grip(key: ColumnKey)}
            <!-- 列の右の境目（つまんで動かすと、幅が変わる。ダブルクリックで既定の幅） -->
            <span class="file-explorer-col-grip" role="presentation" onpointerdown={(ev) => startColResize(ev, key)} onpointermove={moveColResize} onpointerup={endColResize} onpointercancel={endColResize} ondblclick={() => resetColWidth(key)}></span>
          {/snippet}
          <span class="file-explorer-col-name">{@render head('name', '名前')}{@render grip('name')}</span>
          <span class="file-explorer-col-kind">{@render head('kind', '種類')}{@render grip('kind')}</span>
          <span class="file-explorer-col-size">{@render head('size', 'サイズ')}{@render grip('size')}</span>
          <span class="file-explorer-col-date">{@render head('modified', '更新日時')}{@render grip('modified')}</span>
          {#if hasCreated}<span class="file-explorer-col-date file-explorer-col-created">{@render head('created', '作成日時')}{@render grip('created')}</span>{/if}
          {#if !explorerSelection.desktop}<span class="file-explorer-col-actions"></span>{/if}
        </div>
      {/if}
      {#if sorted.length === 0}
        <p class="file-explorer-status muted">「{search.text.trim()}」を含む項目は、このフォルダにありません。</p>
      {/if}
      <ul class="file-explorer-list file-explorer-view-{dirView.view}">
        {#each sorted as e (e.path)}
          {@const action = entryAction(e, host.viewerKind)}
          {@const iconAction = e.iconKind === 'dir' ? 'enter' : action}
          {@const thumb = dirView.view === 'grid' ? urls.thumbUrl(e) : null}
          {@const pdf = dirView.view === 'grid' ? urls.pdfSource(e) : null}
          <!-- No thumbnail in a trash (its content is not read), and none where reading would download the file -->
          {@const video = dirView.view === 'grid' && !thumb && e.kind === 'file' && !e.trash && !e.onlineOnly && isVideoName(e.name, e.mime) ? urls.readUrl(e) : null}
          {@const renaming = renamingPath === e.path}
          {@const dragOut = dragOutAllowed(e) && explorerSelection.desktop && !touchPointer && !renaming}
          {@const look = props.entryStyle?.(e) ?? null}
          <li
            class="file-explorer-item"
            data-path={e.path}
            style:--entry-color={look?.color}
            style:opacity={look?.opacity}
            class:file-explorer-item-cut={explorerBuffer.isCut(e.path)}
            class:file-explorer-item-selected={explorerSelection.has(e.path)}
            class:file-explorer-item-cursor={explorerSelection.desktop && cursorPath === e.path}
            class:file-explorer-item-drag-target={e.kind === 'dir' && dragTarget === e.path}
            class:file-explorer-item-dragging={isAndroidDragging(e.path)}
            transition:itemAnim
            draggable={!touchPointer && dragOutPress?.entry.path !== e.path && !(renaming && (pressInRename || renameTo !== shownBase(e.path)))}
            onpointerdown={(ev) => {
              pressInRename = ev.target instanceof Element && !!ev.target.closest('.file-explorer-rename');
              pressedFrom = (ev.target instanceof Element && ev.target.closest(DRAG_OUT_PARTS) ? 1 : 2) + (renamingPath === e.path ? 10 : 0);
              pressStart(ev, e);
              armDragOut(ev, e);
            }}
            onpointermove={pressMove}
            onpointerup={() => {
              if (!activeTouchDown) touchDragEnd();
              pressEnd('pointerup');
            }}
            onpointerleave={() => pressEnd('pointerleave')}
            onpointercancel={() => {
              if (!activeTouchDown) touchDragEnd();
              pressEnd('pointercancel');
            }}
            oncontextmenu={(ev) => rowContextMenu(ev, e)}
            ondragstart={(ev) => startItemDrag(ev, e)}
            ondragend={endItemDrag}
            ondragover={e.kind === 'dir' ? (ev) => folderDragOver(ev, e.path) : undefined}
            ondragleave={e.kind === 'dir' ? () => folderDragLeave(e.path) : undefined}
            ondrop={e.kind === 'dir' ? (ev) => void folderDrop(ev, e.path) : undefined}
          >
            {#snippet name()}
              {#if renaming}
                <span class="file-explorer-name file-explorer-name-editing">
                  <!-- 長い名前は折り返して縦に伸ばす（textarea。Enter は確定なので改行は入らない） -->
                  <textarea
                    class="file-explorer-rename"
                    aria-label="新しい名前"
                    aria-invalid={renameError !== null}
                    rows="1"
                    bind:value={renameTo}
                    disabled={renameBusy}
                    use:focusName
                    oninput={(ev) => fitName(ev.currentTarget)}
                    onkeydown={(ev) => renameKey(ev, e.path)}
                    onblur={() => void commitRename(e.path)}
                  ></textarea>
                  {#if renameError}
                    <span class="file-explorer-rename-error" role="alert">{renameError}</span>
                  {/if}
                </span>
              {:else}
                <!-- 名前の文字を押すと書き換える（文字の外の行は、押すと開く） -->
                {@const read = shownName(e.name)}
                <span class="file-explorer-name"><span class="file-explorer-name-text" class:file-explorer-drag-out={dragOut && dragOutOnPointer}>{#if e.shortcut}{read.replace(/\.lnk$/i, '')}{:else if e.kind === 'file' && splitExt(read)[1]}<span class="file-explorer-name-stem">{splitExt(read)[0]}</span><span class="file-explorer-name-ext">{splitExt(read)[1]}</span>{:else}{read}{/if}</span></span>
              {/if}
            {/snippet}
            {#snippet row()}
              {#if dirView.view === 'grid'}
                {@const isSvg = !!(thumb && isSvgName(e.name, e.mime))}
                {@const isAlphaImg = !!(thumb && !isSvg && isAlphaImageName(e.name, e.mime))}
                {@const darkAlpha = !!(thumb && (isSvg || isAlphaImg) && (thumbTones.get(thumb) ?? cachedAlphaTone(thumb)) === 'dark')}
                <!-- SVG の市松模様は枠全体に敷く。読み込んだもの（thumbTones に入る）だけに敷き、読み込む前のアイコンの後ろには敷かない -->
                <span class="file-explorer-thumb" class:file-explorer-thumb-alpha={isSvg && thumbTones.has(thumb!)} class:file-explorer-alpha-dark={isSvg && darkAlpha}
                  class:file-explorer-drag-out={dragOut} draggable={dragOut && !dragOutOnPointer ? true : undefined} title={dragOut ? '他のアプリへドラッグ' : undefined}>
                  {#if thumb}
                    <ImageThumb
                      src={thumb}
                      alpha={isAlphaImg}
                      dark={darkAlpha}
                      onload={(img) => {
                        if (isSvg || isAlphaImg) thumbTones.set(thumb, probeImgTone(img));
                      }}
                      onerror={() => thumbTones.delete(thumb)}
                    >
                      {#snippet fallback()}{@render glyph(look, iconAction, 64)}{/snippet}
                    </ImageThumb>
                  {:else if pdf && PdfThumb}
                    <PdfThumb url={pdf.url} key={pdf.key} />
                  {:else if video}
                    <VideoThumb url={video} key="{video} {e.modified} {e.size}" size={e.size} remote={urls.remote}>
                      {#snippet fallback()}{@render glyph(look, iconAction, 64)}{/snippet}
                    </VideoThumb>
                  {:else}{@render glyph(look, iconAction, 64, e)}{/if}
                </span>
                {@render name()}
              {:else}
                <!-- 詳細（選んでいるかは、行の背景の色で分かる。チェックの印は出さない） -->
                <span class="file-explorer-icon" class:file-explorer-drag-out={dragOut} draggable={dragOut && !dragOutOnPointer ? true : undefined} title={dragOut ? '他のアプリへドラッグ' : undefined}>
                  {@render glyph(look, iconAction, 18, e)}
                </span>
                {@render name()}
                <span class="file-explorer-col-kind">{kindText(e)}</span>
                {@const size = sizeCell(e)}
                <span class="file-explorer-col-size">{#if size === null}<Loader size={12} label="計算中" />{:else}{size}{/if}</span>
                <span class="file-explorer-col-date">{formatStamp(e.modified, now)}</span>
                {#if hasCreated}<span class="file-explorer-col-date file-explorer-col-created">{e.created ? formatStamp(e.created, now) : ''}</span>{/if}
              {/if}
            {/snippet}
            {#if renaming}
              <!-- 書き換え中は、入力欄を入れるため押せる行（button・a）にしない -->
              <div class="file-explorer-row">{@render row()}</div>
            {:else}
              <!-- 行の要素は、選択モードに入っても作り直さない（長押しの指の下の要素が消えると、ブラウザが指の操作を取り消し、なぞりでの範囲の選択が途切れる）。
                   ファイルは <a>、他は <button>。選択モード（タッチの長押し・PC の常時）の間は、押すと選ぶ・外す（開くのは PC のダブルクリック・Enter）。
                   選択モードの <a> は、リンクにしない（href を付けない） -->
              {@const sel = explorerSelection.active}
              {@const tap = action === 'file' ? tapOpens(e) : 'viewer'}
              {@const link = action === 'file' && tap !== 'viewer'}
              <svelte:element
                this={link ? 'a' : 'button'}
                class="file-explorer-row"
                type={link ? undefined : 'button'}
                role={link && sel ? 'button' : undefined}
                tabindex={link && sel ? 0 : undefined}
                href={link && !sel ? urls.href(e) : undefined}
                download={link && !sel ? e.name : undefined}
                target={link && !sel ? '_blank' : undefined}
                rel={link && !sel ? 'noopener' : undefined}
                aria-pressed={sel ? explorerSelection.has(e.path) : undefined}
                data-drop-dir={(sel ? (explorerSelection.desktop || (host.platform.osName() === 'android' && !e.trash)) && e.kind === 'dir' : action === 'enter') ? e.path : undefined}
                ondblclick={sel && explorerSelection.desktop ? () => activateEntry(e) : undefined}
                onclick={(ev: MouseEvent) =>
                  rowClick(ev, e, () => {
                    if (sel) return;
                    if (action === 'enter') fileExplorer.open(e.path);
                    else if (!e.trash && isArchiveName(e.name) && api.extract) { ev.preventDefault(); void extractArchive(e); }
                    else if (tap === 'content') { ev.preventDefault(); void openByContent(e); }
                    else if (link) host.download.intercept(ev, { url: urls.href(e), name: e.name });
                    else openViewer(e);
                  })}
                onkeydown={(ev: KeyboardEvent) => rowKey(ev, e)}
              >{@render row()}</svelte:element>
            {/if}
            <!-- 「…」（プロパティ）は、選択中も含めて常に見せる。PC は、右クリックのメニューにプロパティがあるので出さない -->
            {#if !explorerSelection.desktop}
              <EntryActions
                {explorer}
                entry={e}
                entries={!e.trash && explorerSelection.has(e.path) && selectedEntries.length > 1 && !selectedEntries.some((x) => x.trash) ? selectedEntries : undefined}
                placement={dirView.view === 'grid' ? 'overlay' : 'inline'}
              />
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
  <!-- 下端: 件数（選んでいるときは「N 件選択中」）。選んだ項目の操作は、上端の行 -->
  <footer class="file-explorer-footer">
    <span class="file-explorer-selection-count" role="status" aria-live="polite">{countLabel}</span>
  </footer>
</div>

<!-- What the list shows while the search has no hit -->
{#snippet noHits()}
  {#if search.running}
    <Loader center label="検索中" />
  {:else}
    <p class="file-explorer-status muted">{search.error ? '' : search.outcome?.partial ? '見つかりません（検索停止中）' : '見つかりません。'}</p>
  {/if}
{/snippet}

<!-- 上端の行の部品 1 つ（ID は menuLayout.ts の HEADER_ITEMS）。選んだ項目の操作は、選ぶまで押せない（貼り付けは選ばなくても押せる） -->
{#snippet headerPart(id: string)}
  {#if id === 'back' || id === 'forward' || id === 'up' || id === 'hidden'}
    {@render props.headerItem?.(id)}
  {:else if id === 'reload'}
    <!-- The loader takes the icon's place. Not IconButton's busy, which would disable it: it also turns while a folder is
         read, and a press then reads it again. animationiteration bubbles up from the loader's turning icon -->
    <IconButton class="file-explorer-reload" label="再読み込み" title="再読み込み" aria-busy={reloadSpinning || undefined} onclick={triggerReload} onanimationiteration={onReloadTurn}>
      {#if reloadSpinning}<Loader size={16} label="" />{:else}<RotateCw size={16} />{/if}
    </IconButton>
  {:else if id === 'path'}
    <!-- パス欄。パンくずのボタンは、押すとその場所へ（ドロップ先でもある）。▸ を押すと、その中のフォルダの一覧。
         ボタンでないところ（右の空き）を押すか Ctrl+L で、パスの文字を書き換えられる -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="file-explorer-path" class:file-explorer-path-editing={pathEditing} onclick={pathFieldClick}>
      {#if pathEditing}
        <input
          bind:this={pathInput}
          class="file-explorer-path-input"
          type="text"
          aria-label="パス"
          autocomplete="off"
          spellcheck="false"
          bind:value={pathText}
          onkeydown={pathKey}
          onblur={() => (pathEditing = false)}
        />
      {:else}
        <nav class="file-explorer-crumbs" class:file-explorer-crumbs-clipped={crumbsClipped} bind:this={crumbsEl} aria-label="場所">
          {@render crumbItem('', rootCrumb)}
          {#each crumbs as c (c.path)}
            {@render crumbItem(c.path, c.name)}
          {/each}
        </nav>
        <!-- 押しても何もないところ（押すと、パスの書き換えに入る）。狭くても、最低限は残す -->
        <span class="file-explorer-path-gap" aria-hidden="true"></span>
      {/if}
    </div>
  {:else if id === 'selectAll'}
    {#if listing?.kind === 'ok' && explorerSelection.showing && !search.showingResults}
      <IconButton label="すべて選択" title="すべて選択" onclick={selectAllListed}><SquareCheck size={18} /></IconButton>
    {/if}
  {:else if id === 'copy'}
    <IconButton label="コピー" title={copyBlocked ?? selectionReason('コピー')} disabled={noneSelected || copyBlocked !== null} onclick={copySelected}><Copy size={18} /></IconButton>
  {:else if id === 'cut'}
    <IconButton label="切り取り" title={cutBlocked ?? selectionReason('切り取り')} disabled={noneSelected || cutBlocked !== null} onclick={cutSelected}><Scissors size={18} /></IconButton>
  {:else if id === 'paste'}
    <!-- 貼り付けは選ばなくても押せる（アプリ内でコピーしたもの、または OS のクリップボードの中身） -->
    <span class="file-explorer-paste" role="presentation" onpointerenter={showPastePreview} onpointerleave={hidePastePreview} onfocusin={showPastePreview} onfocusout={hidePastePreview}>
      <IconButton label="貼り付け" title={canPaste ? undefined : 'コピーか切り取りをすると貼り付けられます'} disabled={!canPaste || pasting} onclick={() => { hidePastePreview(); void pasteAny(); }}><ClipboardPaste size={18} /></IconButton>
      {#if pastePreview}
        <div class="file-explorer-paste-preview" role="tooltip">
          {#if pastePreview.kind === 'items'}
            <p class="file-explorer-paste-head">{pastePreview.op === 'move' ? '移動' : 'コピー'}: {pastePreview.total} 件</p>
            <ul>
              <!-- Keyed by position: two items can read the same -->
              {#each pastePreview.names as n, i (i)}<li>{n}</li>{/each}
              {#if pastePreview.total > pastePreview.names.length}<li class="muted">他 {pastePreview.total - pastePreview.names.length} 件</li>{/if}
            </ul>
          {:else if pastePreview.kind === 'image'}
            <p class="file-explorer-paste-head">画像</p>
            <img src={pastePreview.url} alt="貼り付ける画像" />
          {:else if pastePreview.kind === 'text'}
            <p class="file-explorer-paste-head">テキスト</p>
            <pre>{pastePreview.text}{pastePreview.more ? '…' : ''}</pre>
          {:else}
            <p class="muted">貼り付けられるものがありません</p>
          {/if}
        </div>
      {/if}
    </span>
  {:else if id === 'delete'}
    {#if allWhole}
      <IconButton label="元へ戻す" title={selectionReason('元へ戻す')} disabled={noneSelected || actionBusy} onclick={() => void restoreSelected()}><RotateCcw size={18} /></IconButton>
      <IconButton class="file-explorer-danger" label="完全削除" title={deleteBlocked ?? selectionReason('完全削除')} disabled={noneSelected || deleteBlocked !== null || actionBusy} onclick={removeSelected}><Trash size={18} /></IconButton>
    {:else}
      <IconButton class="file-explorer-danger" label="削除" title={deleteBlocked ?? selectionReason('削除')} disabled={noneSelected || deleteBlocked !== null || actionBusy} onclick={removeSelected}><Trash size={18} /></IconButton>
    {/if}
  {:else if id === 'search'}
    <IconButton label="検索" title="検索（Ctrl+F）" active={search.open} aria-pressed={search.open} onclick={() => (search.open ? closeSearch() : openSearch())}><SearchIcon size={18} /></IconButton>
  {:else if id === 'sort'}
    <!-- 並び替え（≡ の中の「並び替え」と同じ。開いているフォルダの設定） -->
    <span class="file-explorer-popup">
      <IconButton label="並び替え" title="並び替え" active={sortMenuOpen} aria-haspopup="menu" aria-expanded={sortMenuOpen} onclick={() => (sortMenuOpen = !sortMenuOpen)}><ArrowUpDown size={18} /></IconButton>
      {#if sortMenuOpen}
        <Menu class="file-explorer-popup-menu file-explorer-menu" label="並び替え" onclose={() => (sortMenuOpen = false)}>
          {@render sortItems(() => (sortMenuOpen = false))}
        </Menu>
      {/if}
    </span>
  {:else if id === 'newFile'}
    <IconButton label="新しいファイル" title="新しいファイル" disabled={!canCreate} onclick={() => openMkdir()}><FilePlus size={18} /></IconButton>
  {:else if id === 'newFolder'}
    <IconButton label="新しいフォルダ" title="新しいフォルダ" disabled={!canCreate} onclick={() => openMkdir(true)}><FolderPlus size={18} /></IconButton>
  {/if}
{/snippet}

<!-- 並び替えの項目（≡ のメニューと、上端の行の「並び替え」ボタンの両方で使う。選んだあと、close でメニューを閉じる） -->
{#snippet sortItems(close: () => void)}
  {#each sortKeys as k (k)}
    <MenuItem onclick={() => { close(); explorerView.setSort(fileExplorer.dir, k, dirView.sortOrder); }}>{KEY_LABEL[k]}{#if dirView.sortKey === k}<Check size={14} />{/if}</MenuItem>
  {/each}
  <MenuItem onclick={() => { close(); explorerView.setSort(fileExplorer.dir, dirView.sortKey, 'asc'); }}>昇順{#if dirView.sortOrder === 'asc'}<Check size={14} />{/if}</MenuItem>
  <MenuItem onclick={() => { close(); explorerView.setSort(fileExplorer.dir, dirView.sortKey, 'desc'); }}>降順{#if dirView.sortOrder === 'desc'}<Check size={14} />{/if}</MenuItem>
{/snippet}

<!-- パンくず 1 つ（名前のボタンと、その中のフォルダの一覧を開く ▸） -->
{#snippet crumbItem(path: string, name: string)}
  <button type="button" class="file-explorer-crumb" class:file-explorer-crumb-current={path === fileExplorer.dir} data-drop-dir={path} class:file-explorer-crumb-drag-over={dragTarget === '__crumb__' + path}
    onclick={() => fileExplorer.open(path)}
    ondragover={(ev) => crumbDragOver(ev, path)}
    ondragleave={() => crumbDragLeave(path)}
    ondrop={(ev) => void crumbDrop(ev, path)}>{name}</button>
  {#if inTrash(path)}
    <ChevronRight size={12} class="file-explorer-crumb-arrow" />
  {:else}
    <button type="button" class="file-explorer-crumb-chevron" aria-label="{name}の中のフォルダ" aria-haspopup="menu" aria-expanded={crumbMenu?.path === path} onclick={(ev) => openCrumbMenu(ev, path)}><ChevronRight size={12} /></button>
  {/if}
{/snippet}

<!-- 項目のアイコン（本体が決めた見た目があればそれ。無ければ、種類のアイコン） -->
{#snippet glyph(look: EntryStyle | null, kind: string, size: number, entry?: Entry)}
  {#if entry}<AppGlyph {explorer} {entry} {look} {kind} {size} />{:else}<EntryGlyph {look} {kind} {size} />{/if}
{/snippet}

<!-- 検索結果の名前（一覧と同じく、色を付け、長いときは本体だけを省略して拡張子を残す） -->
{#snippet hitName(e: Entry)}
  {@const read = shownName(e.name)}
  {#if e.shortcut}<span class="file-explorer-name-stem">{read.replace(/\.lnk$/i, '')}</span>{:else if e.kind === 'file' && splitExt(read)[1]}<span class="file-explorer-name-stem">{splitExt(read)[0]}</span><span class="file-explorer-name-ext">{splitExt(read)[1]}</span>{:else}<span class="file-explorer-name-stem">{read}</span>{/if}
{/snippet}

{#if bandBox}
  <div class="file-explorer-band" style:left="{bandBox.left}px" style:top="{bandBox.top}px" style:width="{bandBox.width}px" style:height="{bandBox.height}px"></div>
{/if}

<!-- 長押し・右クリックのメニュー（押したところに出す）。項目の上のマウスの右クリックは項目のメニュー、空きスペースはフォルダのメニュー -->
{#if ctx}
  <div class="file-explorer-context" use:menuKeys style:left="{ctx.x}px" style:top="{ctx.y}px">
    {#if ctx.hit}
      <!-- 検索の結果: 一覧の項目と同じ操作（そのうち、結果のままできるもの） -->
      {@const e = ctx.hit}
      {@const item = transferItemOf(e)}
      <Menu class="file-explorer-context-menu file-explorer-menu" label="検索結果の操作" onclose={() => (ctx = null)}>
        <MenuItem icon={FolderSearch} onclick={() => runHit(e, (h) => void revealHit(h))}>場所を開く</MenuItem>
        {#each applyMenuLayout(ENTRY_IDS, entryLayout(props.menuLayout?.entry)) as id (id)}
          {#if id === 'copy'}
            <MenuItem icon={Copy} disabled={copyBlockedReason([item]) !== null} onclick={() => runHit(e, (h) => copyHit(h, 'copy'))}>コピー</MenuItem>
          {:else if id === 'cut'}
            <MenuItem icon={Scissors} disabled={cutBlockedReason(rules, [item]) !== null} onclick={() => runHit(e, (h) => copyHit(h, 'move'))}>切り取り</MenuItem>
          {:else if id === 'delete'}
            <MenuItem icon={Trash} danger disabled={deleteBlockedReason(rules, [e], [item]) !== null || actionBusy} onclick={() => runHit(e, (h) => void (trashPlace(h) === 'item' ? purgeSelected(h) : deleteSelected(false, h)))}>{trashPlace(e) === 'item' ? '完全削除' : '削除'}</MenuItem>
          {:else if id === 'properties'}
            <MenuItem icon={Info} onclick={() => runHit(e, (h) => (propsEntries = [h]))}>プロパティ</MenuItem>
          {/if}
        {/each}
      </Menu>
    {:else if ctx.item}
      {@const only = selectedEntries.length === 1 ? selectedEntries[0] : null}
      {@const order = applyMenuLayout(ENTRY_IDS, entryLayout(props.menuLayout?.entry))}
      {#if order.length > 0}
      <Menu class="file-explorer-context-menu file-explorer-menu" label="選択した項目の操作" onclose={() => (ctx = null)}>
        {#each order as id (id)}
          {#if id === 'copy'}
            {#if !allWhole}
              <MenuItem icon={Copy} disabled={copyBlocked !== null} onclick={() => runCtx(copySelected)}>コピー</MenuItem>
            {/if}
          {:else if id === 'cut'}
            <MenuItem icon={Scissors} disabled={cutBlocked !== null} onclick={() => runCtx(cutSelected)}>切り取り</MenuItem>
          {:else if id === 'pasteInto'}
            {#if only && only.kind === 'dir' && !only.trash && canPaste && writeBlock(only.path) === null}
              <MenuItem icon={ClipboardPaste} disabled={pasting} onclick={() => runCtx(() => void pasteAny(only.path))}>ここへ貼り付け</MenuItem>
            {/if}
          {:else if id === 'rename'}
            {#if only && !allWhole && !renameBlock(only)}
              <MenuItem icon={Pencil} onclick={() => runCtx(() => setTimeout(() => startRename(only), 0))}>名前の変更</MenuItem>
            {/if}
          {:else if id === 'restore'}
            {#if allWhole}
              <MenuItem icon={RotateCcw} disabled={actionBusy} onclick={() => runCtx(() => void restoreSelected())}>元へ戻す</MenuItem>
            {/if}
          {:else if id === 'delete'}
            {#if allWhole}
              <MenuItem icon={Trash} danger disabled={deleteBlocked !== null || actionBusy} onclick={() => runCtx(removeSelected)}>完全削除</MenuItem>
            {:else}
              <MenuItem icon={Trash} danger disabled={deleteBlocked !== null || actionBusy} onclick={() => runCtx(removeSelected)}>削除</MenuItem>
            {/if}
          {:else if id === 'openWith'}
            {#if only && only.kind === 'file' && !only.trash && api.openWith}
              <MenuItem icon={AppWindow} onclick={() => { const at = { x: ctx?.x ?? 0, y: ctx?.y ?? 0 }; runCtx(() => void openWithEntry(only, at)); }}>アプリを選択して開く</MenuItem>
            {/if}
          {:else if id === 'extract'}
            {#if only && only.kind === 'file' && !only.trash && isArchiveName(only.name) && api.extract && writeBlock(fileExplorer.dir) === null}
              <MenuItem icon={FolderOutput} onclick={() => runCtx(() => void extractArchive(only))}>ここに解凍</MenuItem>
            {/if}
          {:else if id === 'compressZip'}
            {#if !allWhole && api.compress && writeBlock(fileExplorer.dir) === null}
              <MenuItem icon={FileArchive} onclick={() => runCtx(() => compressQuick('zip'))}>zip 圧縮</MenuItem>
            {/if}
          {:else if id === 'compress7z'}
            {#if !allWhole && api.compress && writeBlock(fileExplorer.dir) === null}
              <MenuItem icon={FileArchive} onclick={() => runCtx(() => compressQuick('7z'))}>7z 圧縮</MenuItem>
            {/if}
          {:else if id === 'compress'}
            {#if !allWhole && api.compress && writeBlock(fileExplorer.dir) === null}
              <MenuItem icon={FileArchive} onclick={() => runCtx(openCompressModal)}>圧縮…</MenuItem>
            {/if}
          {:else if id === 'shortcut'}
            {#if only && !only.trash && api.createShortcut && writeBlock(fileExplorer.dir) === null}
              <MenuItem icon={LinkIcon} onclick={() => runCtx(() => void makeShortcut(only))}>ショートカットを作成</MenuItem>
            {/if}
          {:else if id === 'properties'}
            {#if only || (selectedEntries.length > 1 && !selectedEntries.some((e) => e.trash))}
              <MenuItem icon={Info} onclick={() => runCtx(() => (propsEntries = selectedEntries))}>プロパティ</MenuItem>
            {/if}
          {:else if id === 'app'}
            {#if only}
              {@render props.entryMenu?.(only, () => (ctx = null))}
            {/if}
          {/if}
        {/each}
      </Menu>
      {/if}
    {:else}
      {@const order = applyMenuLayout(SPACE_IDS, props.menuLayout?.space)}
      {#if order.length > 0}
      <Menu class="file-explorer-context-menu file-explorer-menu" label="このフォルダの操作" onclose={() => (ctx = null)}>
        {#each order as id (id)}
          {#if id === 'upload'}
            {#if labels.upload}
              <MenuItem icon={Upload} onclick={() => runCtx(() => fileInput?.click())}>{labels.upload}</MenuItem>
            {/if}
          {:else if id === 'newFile'}
            {#if canCreate}
              <MenuItem icon={FilePlus} onclick={() => runCtx(openMkdir)}>新しいファイル</MenuItem>
            {/if}
          {:else if id === 'paste'}
            {#if canPaste}
              <MenuItem icon={ClipboardPaste} disabled={pasting} onclick={() => runCtx(() => void pasteAny())}>貼り付け</MenuItem>
            {/if}
          {/if}
        {/each}
      </Menu>
      {/if}
    {/if}
  </div>
{/if}

<!-- 「アプリを選択して開く」で選べるアプリの一覧 -->
{#if openWithMenu}
  {@const m = openWithMenu}
  <div class="file-explorer-context" use:menuKeys style:left="{m.x}px" style:top="{m.y}px">
    <Menu class="file-explorer-context-menu file-explorer-menu" label="アプリを選択して開く" onclose={() => (openWithMenu = null)}>
      {#each m.apps as a (a.id)}
        <MenuItem onclick={() => void openWithApp(m.path, a.id)}>{#if a.icon}<img class="file-explorer-app-icon" src={a.icon} alt="" width="16" height="16" />{/if}{a.name}</MenuItem>
      {/each}
    </Menu>
  </div>
{/if}

<!-- パンくずの ▸ を押したときの、その中のフォルダの一覧（選ぶと、そのフォルダへ移る。今のパスにあるものには ✓） -->
{#if crumbMenu}
  {@const st = dirIndex.state(crumbMenu.path)}
  {@const here = crumbNext(crumbMenu.path)}
  <div class="file-explorer-context" use:menuKeys style:left="{crumbMenu.x}px" style:top="{crumbMenu.y}px">
    <Menu class="file-explorer-context-menu file-explorer-menu file-explorer-crumb-menu scroll" label="フォルダの一覧" onclose={() => (crumbMenu = null)}>
      {#if st?.kind === 'ok'}
        {@const dirs = sortEntries([...st.entries.values()].filter((x) => x.kind === 'dir'))}
        {#each dirs as d (d.path)}
          <MenuItem icon={Folder} onclick={() => { crumbMenu = null; fileExplorer.open(d.path); }}>{shownName(d.label ?? d.name)}{#if d.path === here}<Check size={14} />{/if}</MenuItem>
        {:else}
          <p class="file-explorer-menu-head muted">フォルダはありません</p>
        {/each}
      {:else if st?.kind === 'error'}
        <p class="file-explorer-menu-head muted">読み込めませんでした</p>
      {:else if st?.kind === 'missing'}
        <p class="file-explorer-menu-head muted">フォルダが見つかりません</p>
      {:else}
        <p class="file-explorer-menu-head muted"><Loader /></p>
      {/if}
    </Menu>
  </div>
{/if}

{#if propsEntries}
  <FileProperties {explorer} entry={propsEntries[0]} entries={propsEntries} onclose={() => (propsEntries = null)} />
{/if}

{#if mkdirOpen}
  <Modal title={mkdirAsDir ? '新しいフォルダ' : '新しいファイル'} onclose={() => (mkdirOpen = false)} width={380}>
    <form class="modal-form file-explorer-mkdir" onsubmit={submitMkdir}>
      <TextInput bind:value={mkdirName} aria-label={mkdirAsDir ? 'フォルダの名前' : 'ファイルの名前'} />
      {#if !mkdirAsDir}<p class="field-hint file-explorer-mkdir-hint">末尾を <code>/</code> にするとフォルダを作成します</p>{/if}
      {#if mkdirError}<p class="field-error file-explorer-mkdir-error" role="alert">{mkdirError}</p>{/if}
      <div class="modal-actions">
        <Button onclick={() => (mkdirOpen = false)}>キャンセル</Button>
        <Button type="submit" variant="primary" disabled={mkdirBusy}>作成</Button>
      </div>
    </form>
  </Modal>
{/if}

{#if compressOpen}
  <Modal title="圧縮" onclose={() => (compressOpen = false)} width={400}>
    <form class="modal-form file-explorer-mkdir" onsubmit={submitCompress}>
      <TextInput bind:value={compressName} aria-label="書庫の名前" />
      <div class="file-explorer-compress-exts" role="radiogroup" aria-label="形式">
        {#each ['zip', '7z'] as const as ext (ext)}
          <label class="file-explorer-compress-ext">
            <input type="radio" name="compress-ext" value={ext} bind:group={compressExt} />
            .{ext}
          </label>
        {/each}
      </div>
      <p class="field-hint file-explorer-mkdir-hint">出力: <code>{compressName.trim().replace(/\.(zip|7z)$/i, '').trim() || 'archive'}.{compressExt}</code></p>
      {#if compressError}<p class="field-error file-explorer-mkdir-error" role="alert">{compressError}</p>{/if}
      <div class="modal-actions">
        <Button onclick={() => (compressOpen = false)}>キャンセル</Button>
        <Button type="submit" variant="primary" disabled={compressBusy}>圧縮</Button>
      </div>
    </form>
  </Modal>
{/if}

<style>
  .file-explorer {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    background: var(--bg);
  }
  /* パンくず: 上端の下の行。場所を示すだけ。小さく、背景を変えて区別する */
  .file-explorer-search {
    flex: none;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--border);
    color: var(--text-muted);
  }
  .file-explorer-search-input {
    flex: 1;
    min-width: 0;
  }
  .file-explorer-search-sub {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    white-space: nowrap;
    font-size: var(--fs-base);
  }
  .file-explorer-search-status {
    font-size: var(--fs-sm, 0.85em);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 40%;
  }
  .file-explorer-hits {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .file-explorer-hit {
    display: flex;
    align-items: center;
    border-bottom: 1px solid var(--border);
  }
  .file-explorer-hit-row {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    border: none;
    background: transparent;
    color: inherit;
    text-align: left;
  }
  .file-explorer-hit-name {
    flex: none;
    display: flex;
    max-width: 50%;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    color: var(--entry-color, inherit);
  }
  /* カーソル（フォーカスのある結果）の枠は、一覧と同じ */
  .file-explorer-hit-row:focus-visible,
  .file-explorer-item-cursor > .file-explorer-hit-row {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }
  .file-explorer-hit-place {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-sm, 0.85em);
  }
  /* 貼り付けが終わるまで（0.5 秒を超えたら）、どこに乗せても「待つ」カーソル */
  .file-explorer-wait,
  .file-explorer-wait :global(*) {
    cursor: wait !important;
  }
  /* 上端の行: 余白を詰める（左 8px・上 6px（Android はステータスバーの分を足す）・部品の間はあけない） */
  .file-explorer > :global(.file-explorer-bar.panel-bar) {
    gap: 0;
    padding-top: calc(env(safe-area-inset-top) + 6px);
    padding-left: 8px;
  }
  /* 部品が並びきらないときは、折り返す（パス欄は、残りの幅を使い、最小幅は残す）。折り返した部品は fitBar が隠す（必ず 1 行） */
  .file-explorer > :global(.file-explorer-bar .panel-bar-main) {
    gap: 0;
    flex-wrap: wrap;
  }
  .file-explorer > :global(.file-explorer-bar .panel-bar-main > [data-clipped]) {
    display: none !important;
  }
  /* パス欄: 入力欄のような見た目（押すと書き換えられる）。パンくずは、はみ出したら横にスクロールする */
  .file-explorer-path {
    flex: 1 1 9em;
    min-width: 9em;
    display: flex;
    align-items: center;
    min-height: 32px;
    padding: 0 var(--space-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    cursor: text;
  }
  .file-explorer-path:hover {
    border-color: var(--border-strong, var(--text-muted));
  }
  .file-explorer-path-editing {
    border-color: var(--accent);
  }
  .file-explorer-path-input {
    flex: 1;
    min-width: 0;
    padding: var(--space-1) var(--space-2);
    border: none;
    outline: none;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: var(--fs-sm);
  }
  /* パンくず: 幅に収まらないときは、左（上の階層）から隠れる（▸ は、縮めない）。いちばん右（今のフォルダ）だけは、長ければ「…」で縮める */
  .file-explorer-crumbs {
    flex: 0 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0;
    overflow: hidden;
    white-space: nowrap;
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .file-explorer-crumbs-clipped {
    mask-image: linear-gradient(to right, transparent 0, #000 1.5em);
  }
  /* 押しても何もないところ（パスの書き換えに入る）。右に、最低限これだけは残す */
  .file-explorer-path-gap {
    flex: 1 0 1.5em;
    align-self: stretch;
  }
  .file-explorer-crumbs > :global(.file-explorer-crumb-arrow) {
    flex: none;
  }
  .file-explorer-crumb-chevron {
    flex: none;
    display: inline-flex;
    align-items: center;
    padding: var(--space-2) var(--space-1);
    border: none;
    border-radius: var(--radius-xs);
    background: none;
    color: inherit;
  }
  .file-explorer-crumb-chevron:hover,
  .file-explorer-crumb-chevron[aria-expanded='true'] {
    background: var(--surface-3, var(--surface));
    color: var(--text);
  }
  /* パンくずの ▸ の一覧は、多ければ縦にスクロールする */
  .file-explorer-context > :global(.file-explorer-crumb-menu) {
    max-height: min(60vh, 24em);
  }
  .file-explorer-footer {
    flex: none;
    display: flex;
    padding: var(--space-2) var(--space-4);
    border-top: 1px solid var(--border);
    background: var(--surface-2);
  }
  .file-explorer-crumb {
    flex: none;
    padding: var(--space-1) var(--space-2);
    border: none;
    border-radius: var(--radius-xs);
    background: none;
    color: inherit;
    font-size: inherit;
  }
  .file-explorer-crumb-current {
    flex: 0 1 auto;
    min-width: 3em;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--text);
    font-weight: var(--fw-semibold);
  }
  /* 画面の文字は、選んでコピーできなくてよい（入力欄の中は選べる） */
  .file-explorer {
    user-select: none;
    -webkit-user-select: none;
  }
  .file-explorer :global(input),
  .file-explorer :global(textarea) {
    user-select: text;
    -webkit-user-select: text;
  }
  .file-explorer-body {
    position: relative;
    flex: 1;
    min-height: 0;
    padding: var(--space-4);
  }
  /* 詳細は、横にもスクロールする（.scroll-x）。部品の指定はスコープ付きで .scroll-x に勝つので、横を切るのは詳細でないときだけにする */
  .file-explorer-body:not(.file-explorer-body-details) {
    overflow-x: hidden;
  }
  /* タッチ: 項目の長押しは、文字の選択（ブラウザが指の操作を取り上げ、なぞりでの範囲の選択が途切れる）にしない。名前の書き換えの入力欄は、そのまま */
  @media (pointer: coarse) {
    .file-explorer-item {
      user-select: none;
      -webkit-user-select: none;
      -webkit-touch-callout: none;
    }
    .file-explorer-item .file-explorer-rename {
      user-select: text;
      -webkit-user-select: text;
    }
  }
  .file-explorer-body-banding {
    user-select: none;
  }
  .file-explorer-band {
    position: fixed;
    z-index: 1;
    pointer-events: none;
    border: 1px solid var(--accent);
    background: color-mix(in oklch, var(--accent) 18%, transparent);
  }
  /* 詳細: 狭い画面では、列を縮めずに横へはみ出させ、スワイプで見る（右の余白は無くし、右端に固定した「…」の外に列が覗かないようにする） */
  .file-explorer-body-details {
    padding-right: 0;
  }
  .file-explorer-status {
    margin: var(--space-8) var(--space-7);
    text-align: center;
  }
  .file-explorer-error {
    color: var(--danger);
    overflow-wrap: anywhere;
  }
  .file-explorer-retry {
    display: flex;
    justify-content: center;
  }
  .file-explorer-list {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .file-explorer-uploads {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-3) var(--space-4);
    list-style: none;
    border-bottom: 1px solid var(--border);
    flex: none;
    font-size: var(--fs-sm);
  }
  .file-explorer-upload {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    min-width: 0;
  }
  .file-explorer-upload-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-upload-progress,
  .file-explorer-upload-error {
    flex: none;
    color: var(--text-muted);
  }
  .file-explorer-upload-failed .file-explorer-upload-error {
    color: var(--danger);
    overflow-wrap: anywhere;
  }
  .file-explorer-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
  }
  /* 切り取りの途中（貼り付けるまで残る）。消えたわけではないので薄くする */
  .file-explorer-item-cut {
    opacity: 0.5;
  }
  .file-explorer-selection-count {
    font-size: var(--fs-sm);
    color: var(--text-muted);
    white-space: nowrap;
  }
  /* 選んだ項目は、行全体（「…」を含む）を明るい水色にする。「…」は詳細では右端に固定して下が透けないよう、色は不透明 */
  /* 貼り付けのボタンに乗せたときの、貼る内容の一覧 */
  .file-explorer-paste {
    position: relative;
    display: inline-flex;
  }
  .file-explorer-app-icon {
    flex: none;
    width: 16px;
    height: 16px;
    object-fit: contain;
  }
  .file-explorer-paste-preview {
    position: absolute;
    top: calc(100% + var(--space-2));
    left: 0;
    z-index: 20;
    width: max-content;
    min-width: 160px;
    max-width: min(320px, 80vw);
    max-height: 280px;
    overflow: hidden;
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: 0 4px 16px rgb(0 0 0 / 0.3);
    font-size: var(--fs-sm);
    pointer-events: none;
  }
  .file-explorer-paste-preview p,
  .file-explorer-paste-preview ul,
  .file-explorer-paste-preview pre {
    margin: 0;
  }
  .file-explorer-paste-head {
    margin-bottom: var(--space-2) !important;
    color: var(--text-muted);
  }
  .file-explorer-paste-preview ul {
    padding-left: var(--space-5);
  }
  .file-explorer-paste-preview li {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-paste-preview img {
    display: block;
    max-width: 100%;
    max-height: 220px;
    object-fit: contain;
  }
  .file-explorer-paste-preview pre {
    max-height: 220px;
    overflow: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-family: inherit;
  }
  :global(.icon-btn.file-explorer-danger:not(:disabled)) {
    color: var(--danger);
  }
  .file-explorer-item {
    --file-explorer-item-bg: var(--bg);
    border-radius: var(--radius-sm);
  }
  .file-explorer-item-selected {
    --file-explorer-item-bg: color-mix(in oklch, var(--accent) 18%, var(--bg));
    background: var(--file-explorer-item-bg);
  }
  /* 詳細では「…」が右端に固定され下が透けないので、選んだ行の色を「…」にも付ける（アイコン表示は付けない） */
  .file-explorer-view-details .file-explorer-item-selected > :global(.explorer-entry-actions .explorer-entry-menu-button) {
    background: var(--file-explorer-item-bg);
  }
  .file-explorer-popup {
    position: relative;
    display: inline-flex;
  }
  /* 空きスペースのメニュー: 押したところを基準にする（大きさ 0 の箱。メニューは下か、入らなければ上に出す） */
  .file-explorer-context {
    position: fixed;
    width: 0;
    height: 0;
    z-index: var(--z-menu);
  }
  /* キーで動かしたあとは、フォーカスのある項目を塗り、マウスの下の項目は塗らない（マウスを動かすと戻る） */
  .file-explorer-context :global(.menu-item:focus) {
    background: var(--surface-2);
  }
  .file-explorer-context:global(.file-explorer-context-keys) :global(.menu-item:hover:not(:focus)) {
    background: transparent;
  }
  .file-explorer-context > :global(.file-explorer-context-menu) {
    position: absolute;
    top: 0;
    left: 0;
    min-width: 12em;
    width: max-content;
  }
  /* z-index は指定しない（design-system の .menu は --z-menu。ここで下げると外側の幕（-1）に覆われて項目が押せない） */
  .file-explorer-popup > :global(.file-explorer-popup-menu) {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    min-width: 12em;
    /* 項目の文字を折り返さない（本体が足す項目の名前が長くても） */
    width: max-content;
    max-width: 90vw;
  }
  .file-explorer-menu-head {
    margin: var(--space-3) 0 0;
    padding: 0 var(--space-4);
    font-size: var(--fs-xs);
  }
  /* 詳細: 名前の列は残りの幅、他は決まった幅。全体の幅は最低 540px（狭いときは横にはみ出す）。
     見出しと行は文字の大きさが違うので、全体と名前の幅は px でそろえる */
  .file-explorer-columns,
  .file-explorer-view-details .file-explorer-item .file-explorer-row {
    display: flex;
    align-items: center;
    gap: var(--space-3);
  }
  .file-explorer-columns,
  .file-explorer-view-details {
    min-width: 540px;
  }
  /* 名前の列の幅を決めたとき: 全体の幅は、列の幅の合計（広い画面では、右に余りが出る。狭ければ横にスクロール） */
  .file-explorer-name-fixed .file-explorer-columns,
  .file-explorer-name-fixed .file-explorer-view-details {
    width: max-content;
    min-width: 100%;
  }
  /* 下に項目 1 つ分の空き（押すと選択を解除できる場所） */
  .file-explorer-view-details {
    padding-bottom: calc(2 * var(--space-4) + 1.5em);
  }
  .file-explorer-view-details .file-explorer-name,
  .file-explorer-columns .file-explorer-col-name {
    min-width: 120px;
  }
  /* 名前の列の幅を決めたとき（見出しは、行のアイコン 18px と隙間の分も足して、行の名前とそろえる） */
  .file-explorer-name-fixed .file-explorer-view-details .file-explorer-name {
    flex: none;
    width: var(--col-name);
    min-width: 0;
  }
  .file-explorer-name-fixed .file-explorer-columns .file-explorer-col-name {
    flex: none;
    width: calc(var(--col-name) + 18px + var(--space-3));
    min-width: 0;
  }
  /* 「…」は、横にスワイプしても右端に残す */
  .file-explorer-view-details .file-explorer-item > :global(.explorer-entry-actions) {
    position: sticky;
    right: 0;
    background: var(--file-explorer-item-bg);
  }
  /* 見出しの「…」の列の空き（行の右の余白 + 隙間 + 「…」34px にそろえる） */
  .file-explorer-col-actions {
    flex: none;
    width: calc(var(--space-5) + var(--space-2) + 34px - var(--space-3));
  }
  /* 見出しは、縦にスクロールしても上端に残す（横は行と一緒に動く）。文字は選べない */
  .file-explorer-columns {
    position: sticky;
    top: calc(-1 * var(--space-4));
    z-index: 2;
    margin-top: calc(-1 * var(--space-4));
    padding: calc(var(--space-2) + var(--space-4)) 0 var(--space-2) var(--space-5);
    background: var(--bg);
    color: var(--text-muted);
    font-size: var(--fs-sm);
    border-bottom: 1px solid var(--border);
    user-select: none;
    -webkit-user-select: none;
  }
  /* The pull-up takes back the body's top padding. Under a banner it would cover the banner's bottom (its button) */
  .file-explorer-columns:not(:first-child) {
    margin-top: 0;
  }
  .file-explorer-col-name {
    flex: 1;
    min-width: 0;
  }
  /* 列の文字は折り返さない。幅が足りなければ、はみ出た分は隠れる */
  .file-explorer-view-details .file-explorer-col-kind,
  .file-explorer-view-details .file-explorer-col-size,
  .file-explorer-view-details .file-explorer-col-date,
  .file-explorer-columns .file-explorer-col-kind,
  .file-explorer-columns .file-explorer-col-size,
  .file-explorer-columns .file-explorer-col-date {
    white-space: nowrap;
    overflow: hidden;
  }
  .file-explorer-view-details .file-explorer-col-kind {
    flex: none;
    width: var(--col-kind, 4.5em);
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .file-explorer-view-details .file-explorer-col-size {
    flex: none;
    width: var(--col-size, 5.5em);
    text-align: right;
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .file-explorer-view-details .file-explorer-col-date {
    flex: none;
    width: var(--col-modified, 8em);
    color: var(--text-muted);
    font-size: var(--fs-sm);
  }
  .file-explorer-columns .file-explorer-col-kind,
  .file-explorer-columns .file-explorer-col-size,
  .file-explorer-columns .file-explorer-col-date {
    flex: none;
  }
  .file-explorer-columns .file-explorer-col-kind {
    width: var(--col-kind, 4.5em);
  }
  .file-explorer-columns .file-explorer-col-size {
    width: var(--col-size, 5.5em);
    text-align: right;
  }
  .file-explorer-columns .file-explorer-col-date {
    width: var(--col-modified, 8em);
  }
  /* 作成日時の列は、決めていなければ、更新日時の列と同じ幅 */
  .file-explorer-view-details .file-explorer-col-created,
  .file-explorer-columns .file-explorer-col-created {
    width: var(--col-created, var(--col-modified, 8em));
  }
  /* 見出しの列の右の境目（つまむところ）。はみ出た分を隠す列でも切れないよう、列の右の端の内側に置く */
  .file-explorer-columns .file-explorer-col-name,
  .file-explorer-columns .file-explorer-col-kind,
  .file-explorer-columns .file-explorer-col-size,
  .file-explorer-columns .file-explorer-col-date {
    position: relative;
  }
  .file-explorer-col-sort {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    max-width: 100%;
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;
    white-space: nowrap;
  }
  .file-explorer-col-sort:hover,
  .file-explorer-col-sorted {
    color: var(--text);
  }
  .file-explorer-col-label {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .file-explorer-columns .file-explorer-col-size {
    display: flex;
    justify-content: flex-end;
  }
  .file-explorer-col-grip {
    position: absolute;
    top: 0;
    bottom: 0;
    right: 0;
    width: 10px;
    cursor: col-resize;
    touch-action: none;
  }
  .file-explorer-col-grip::after {
    content: '';
    position: absolute;
    top: 2px;
    bottom: 2px;
    right: 1px;
    width: 2px;
    border-radius: 1px;
    background: transparent;
  }
  .file-explorer-col-grip:hover::after {
    background: var(--border);
  }
  /* 項目の間と下に空き（押すと選択を解除できる場所）。下は項目 1 つ分（正方形の画像 + 名前）くらい。
     狭い画面は 2 列で項目が画面の半分ほどになるので、幅に合わせる（広い画面は 180px で止める） */
  .file-explorer-view-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
    gap: var(--space-6);
    padding-bottom: calc(min(50vw, 180px) + 2em);
  }
  /* マウスの画面（デスクトップ）は、広くても大きくしない（列の幅を固定して、余りは右に空ける） */
  @media (pointer: fine) {
    .file-explorer-view-grid {
      grid-template-columns: repeat(auto-fill, 104px);
      gap: var(--space-5);
      padding-bottom: calc(104px + 3em);
    }
  }
  .file-explorer-view-grid .file-explorer-item {
    position: relative;
    flex-direction: column;
    align-items: stretch;
    gap: 0;
  }
  .file-explorer-view-grid .file-explorer-row {
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-4);
    padding: var(--space-2);
  }
  .file-explorer-thumb {
    display: flex;
    align-items: center;
    justify-content: center;
    aspect-ratio: 1;
    border-radius: var(--radius-xs);
    color: var(--entry-color, var(--text-muted));
    overflow: hidden;
  }
  /* SVG・透過 PNG などは市松模様を敷く（白要素が多い画像は灰色＋黒）。画像は ImageThumb.svelte の <img> */
  .file-explorer-thumb-alpha,
  .file-explorer-thumb :global(img.file-explorer-img-alpha) {
    background-color: #fff;
    background-image: conic-gradient(#c8c8c8 25%, transparent 0 50%, #c8c8c8 0 75%, transparent 0);
    background-size: 16px 16px;
  }
  .file-explorer-thumb-alpha.file-explorer-alpha-dark,
  .file-explorer-thumb :global(img.file-explorer-img-alpha.file-explorer-alpha-dark) {
    background-color: #16161a;
    background-image: conic-gradient(#4a4a52 25%, transparent 0 50%, #4a4a52 0 75%, transparent 0);
  }
  .file-explorer-view-grid .file-explorer-name {
    flex: none;
    text-align: center;
    font-size: var(--fs-sm);
  }

  .file-explorer-row {
    display: flex;
    align-items: center;
    gap: var(--space-5);
    flex: 1;
    min-width: 0;
    padding: var(--space-4) var(--space-5);
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: inherit;
    text-align: left;
    text-decoration: none;
    font-size: var(--fs-base);
  }
  /* カーソル（フォーカスのある項目）の枠。選んだ項目の塗りとは別で、PC は、押した項目・矢印で移った項目にいつも付く（フォーカスは 1 つ） */
  .file-explorer-row:focus-visible,
  .file-explorer-item-cursor > .file-explorer-row {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }
  .file-explorer-drag-out { cursor: grab; }
  /* アイコン（詳細）。選択モードの印と同じ箱（18px）に入れ、置き換えても位置がずれないようにする */
  .file-explorer-icon {
    flex: none;
    display: flex;
    justify-content: center;
    width: 18px;
    color: var(--entry-color, var(--text-muted));
  }
  .file-explorer-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-name-text {
    display: inline-flex;
    max-width: 100%;
    vertical-align: bottom;
    cursor: text;
    color: var(--entry-color, inherit);
  }
  /* 収まらないときは、名前の本体だけを「…」で省略して、拡張子は残す（verylongfil….txt） */
  .file-explorer-name-stem {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-name-ext {
    flex: none;
    white-space: nowrap;
  }
  .file-explorer-name-editing {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    overflow: visible;
    white-space: normal;
  }
  .file-explorer-rename {
    width: 100%;
    min-width: 0;
    padding: var(--space-1) var(--space-3);
    border: 1px solid var(--accent);
    border-radius: var(--radius-xs);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    line-height: 1.4;
    resize: none;
    overflow: hidden;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  /* 枠（青）でフォーカスが分かるので、フォーカスの輪（白）は出さない */
  .file-explorer-rename:focus,
  .file-explorer-rename:focus-visible {
    outline: none;
  }
  .file-explorer-rename[aria-invalid='true'] {
    border-color: var(--danger);
  }
  .file-explorer-rename-error {
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }
  .file-explorer-rename-error {
    color: var(--danger);
  }
  @media (hover: hover) {
    .file-explorer-row:hover {
      background: var(--hover);
    }
  }
  .file-explorer-crumb.file-explorer-crumb-drag-over {
    background: color-mix(in oklch, var(--accent) 20%, var(--bg));
    outline: 2px solid var(--accent);
    outline-offset: -1px;
  }
  .file-explorer {
    position: relative;
  }
  /* A press is answered at once: without the wait that other loaders have */
  .file-explorer :global(.file-explorer-reload) {
    --loader-delay: 0ms;
  }
  .file-explorer-tasks-done {
    display: inline-flex;
    color: var(--success);
  }
  /* 切り替え中の新旧のアイコンを、同じマスに重ねる */
  .file-explorer-tasks-icons {
    display: inline-grid;
  }
  .file-explorer-tasks-state {
    grid-area: 1 / 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .file-explorer-tasks-wrap {
    position: relative;
  }
  .file-explorer-tasks-wrap :global(.file-explorer-tasks-btn) {
    position: relative;
  }
  .file-explorer-tasks-badge {
    position: absolute;
    top: 2px;
    right: 2px;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent, #fff);
    font-size: 10px;
    line-height: 14px;
    text-align: center;
  }
  .file-explorer-tasks-popover {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: var(--z-menu);
    width: min(340px, 88vw);
    max-height: min(60vh, 360px);
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: 0 6px 20px rgb(0 0 0 / 0.35);
    font-size: var(--fs-sm);
  }
  .file-explorer-tasks-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--border);
    font-weight: var(--fw-semibold);
  }
  .file-explorer-tasks-clear {
    border: none;
    background: transparent;
    color: var(--accent);
    font: inherit;
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .file-explorer-tasks-empty {
    margin: 0;
    padding: var(--space-4);
    text-align: center;
  }
  .file-explorer-tasks-list {
    margin: 0;
    padding: var(--space-1) 0;
    list-style: none;
  }
  .file-explorer-task {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
  }
  .file-explorer-task-icon {
    flex: none;
    display: inline-flex;
    color: var(--accent);
  }
  .file-explorer-task-icon.task-done {
    color: var(--success, #3fb950);
  }
  .file-explorer-task-icon.task-err {
    color: var(--danger);
  }
  .file-explorer-task-body {
    flex: 1;
    min-width: 0;
  }
  .file-explorer-task-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-task-meta {
    display: flex;
    gap: var(--space-2);
    font-size: var(--fs-xs);
  }
  .file-explorer-task-detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .file-explorer-task-err {
    font-size: var(--fs-xs);
    color: var(--danger);
    overflow-wrap: anywhere;
  }
  .file-explorer-task-bar {
    height: 3px;
    margin-top: 3px;
    border-radius: 2px;
    background: var(--surface-3, var(--border));
    overflow: hidden;
  }
  .file-explorer-task-bar > span {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.12s ease;
  }
  .file-explorer-search-modes {
    display: inline-flex;
    border: 1px solid var(--border);
    border-radius: var(--radius-xs);
    overflow: hidden;
    flex: none;
  }
  .file-explorer-search-mode {
    padding: 2px var(--space-2);
    border: none;
    background: transparent;
    color: var(--text-muted);
    font: inherit;
    font-size: var(--fs-xs);
    cursor: pointer;
  }
  .file-explorer-search-mode.active {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .file-explorer-grep-hit {
    border-bottom: 1px solid var(--border);
  }
  .file-explorer-grep-hit .file-explorer-hit {
    border-bottom: none;
  }
  .file-explorer-grep-lines {
    margin: 0 0 var(--space-2);
    padding: 0 var(--space-4) 0 var(--space-8, 36px);
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .file-explorer-grep-line {
    display: flex;
    gap: var(--space-2);
    font-size: var(--fs-xs);
    min-width: 0;
  }
  .file-explorer-grep-ln {
    flex: none;
    min-width: 2.5em;
    text-align: right;
    font-family: var(--font-mono, ui-monospace, monospace);
  }
  .file-explorer-grep-txt {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono, ui-monospace, monospace);
    color: var(--text);
  }
  .file-explorer-grep-line :global(.file-explorer-grep-more) {
    font-size: var(--fs-xs);
  }
  .file-explorer-compress-exts {
    display: flex;
    gap: var(--space-4);
  }
  .file-explorer-compress-ext {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    cursor: pointer;
  }
</style>
