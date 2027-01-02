<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import Eye from '@lucide/svelte/icons/eye';
  import Check from '@lucide/svelte/icons/check';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import BookmarkIcon from '@lucide/svelte/icons/bookmark';
  import BookmarkX from '@lucide/svelte/icons/bookmark-x';
  import FileExplorer from '@3pino/explorer-kit/FileExplorer.svelte';
  import TabBar from './components/TabBar.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import { tooltip } from '@3pino/ui-kit-web/tooltip';
  import MenuItem from '@3pino/ui-kit-web/MenuItem.svelte';
  import { baseName, createExplorer, explorerTasks, parentOf, shownName, ExplorerBuffer, VIEW_LABELS, VIEW_MODES, type ExplorerHotkeyId, type ForeignPaste, type Entry, type EntryStyle, type Explorer, type FolderSizeCache, type ExplorerApi, type EntryUrls, type Rules } from '@3pino/explorer-kit';
  import Toasts from '@3pino/app-kit-web/shell/Toasts.svelte';
  import ConfirmDialog from '@3pino/app-kit-web/shell/ConfirmDialog.svelte';
  import { hotkeys } from './lib/hotkeys.svelte';
  import PlaceDialog from './components/PlaceDialog.svelte';
  import PlacesNav, { type NavEntry } from './components/PlacesNav.svelte';
  import { bookmarks } from './lib/bookmarks.svelte';
  import { visits, visitScore } from './lib/visits.svelte';
  import { jumpQuery, type JumpAnchor, type JumpItem } from './lib/jump';
  import { createJumpSearcher } from './lib/jumpSearcher';
  import { fromMount, mountPlaces, searchMounts, type MountPlace } from './lib/mounts';
  import { createNetworkJumpIndex } from './lib/networkJumpIndex';
  import { openLink } from './lib/openLink';
  import BookmarkSearch, { type TypedSearch } from './components/BookmarkSearch.svelte';
  import CommandPalette, { type PaletteAction } from './components/CommandPalette.svelte';
  import CertDialog from './components/CertDialog.svelte';
  import SettingsView from './components/SettingsView.svelte';
  import Settings from '@lucide/svelte/icons/settings';
  import { isAndroid } from '@3pino/app-kit-web/core/platform';
  import { uiTrace } from './lib/uiTrace';
  import { detachedStart, exitApp, hasWindowControls, onLaunchFolders, openDevtools, openTabInNewWindow, quitWindow } from './lib/windowControls';
  import { startDevCli } from './lib/devCli';
  import { showUpdateBadge, UPDATE_BADGE_LABEL } from '@3pino/app-kit-web/updater';
  import { updater } from './lib/stores/updater.svelte';
  import { startAppShell } from '@3pino/app-kit-web/shell';
  import { setItemOrThrow } from '@3pino/app-kit-web/core/storage';
  import { updateRestart } from '@3pino/app-kit-web/core/updateRestart';
  import Lightbox from './components/Lightbox.svelte';
  import FileProperties from '@3pino/explorer-kit/FileProperties.svelte';
  import { ANDROID_ROOT, createLocalFs, OS_TRASH_DIR, type LocalFs } from './lib/fs/local';
  import { createAndroidOsDrop } from './lib/androidDrop';
  import { springLoad } from './lib/springLoad';
  import { createDavFs } from './lib/fs/webdav';
  import { createCreds, sameAccount, type CredSecret } from './lib/fs/creds';
  import { forgetThumbnails, keepThumbnails } from './lib/fs/thumb';
  import { createPins } from './lib/fs/pins';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import { FsError, type CertIssue, type FsPlace } from './lib/fs/types';
  import { toFsError } from './lib/fs/call';
  import { HostState, createHost, externalOpener, failureText, type OpenSource } from './lib/host.svelte';
  import { edits, type EditNotice } from './lib/edits.svelte';
  import { placeLabel } from './lib/labels';
  import { entryStyleOf } from './lib/ruleStyle';
  import { viewShown } from './lib/views';
  import { createFolderWatch, rustUnnoticed, rustWatch, tellsNothing, watchItem, type ShownFolder } from './lib/folderWatch';
  import SidePane from './components/SidePane.svelte';
  import ParentView from '@3pino/explorer-kit/ParentView.svelte';
  import PreviewPane from '@3pino/explorer-kit/PreviewPane.svelte';
  import DropHint from '@3pino/explorer-kit/DropHint.svelte';
  import { startPermissionWatch } from '@3pino/app-kit-web/android/permissionWatch';
  import { allFilesGranted, fixAllFiles, PERMISSIONS } from './lib/allFiles';
  import { places as saved, type DavPlace } from './lib/places.svelte';
  import { withShareTrash } from './lib/shareTrash';
  import { FILE_SERVER_NAME, SHARE_HUE, disnansUrlOf, ensureShareCred, pinohubCover, readDisnansId, readFileServer, readShareServer, shareFolderOf, shareUrlOf, syncDisnansPlace, syncFileServerPlace, shareThumbUrl } from './lib/disnans';
  import { blockedView, causeView, openPinohub, watchPinohubServer, type PinohubServer, type PinohubWatch } from '@3pino/app-kit-web/pinohub';
  import ConnectionState from '@3pino/app-kit-web/pinohub/ConnectionState.svelte';
  import { hueColor, type RuleHome } from './lib/rules';
  import { defineBrandIcons } from '@3pino/ui-kit-web/brandIcons';
  import { read, settings, write } from './lib/settings.svelte';
  import { initConfigPersistence, openConfigFile, refreshConfigFile, reloadConfigFile, type SettingsField, type Shown } from './lib/configStore';
  import { APP_COMMANDS, COMMANDS, type CommandId } from './lib/hotkeys';
  import { SETTINGS_PLACE, cycleIndex, indexAfterClose, moveItem, newerTabs, parseSavedTabs, serializeTabs, tabLabel, leafName, windowScreen, type SavedTabs, type WindowScreen } from './lib/tabs';

  const host = new HostState();
  // 作業の途中の更新は、確認してから中断する
  updater.confirm = (o) => host.confirm(o);
  // 戻る操作（Android・マウスの戻るボタン）は、層（ライトボックス・パネル）の深さを WebView の履歴に合わせて受ける。
  // Alt+← と開発者ツールのキーは設定で変えられるので（hotkeys.ts）、startAppShell には扱わせない
  startAppShell({
    nav: { depth: () => host.shell.backDepth(0), back: () => host.back() },
    backLayer: (close) => host.shell.addPluginBack(close),
    depthKey: 'fixplorDepth',
    backNav: 'always',
    backKey: 'none',
    devtools: false,
    openExternal: (href) => void openLink(href).catch(() => {}),
  });
  type Bundle = { id: string; explorer: Explorer; open: (req: { url: string; name: string }) => Promise<void>; local?: LocalFs; dav?: { base: string } };
  const LOCAL = 'local';
  const TABS_KEY = 'fixplor.tabs';
  const PLACES_WIDTH_KEY = 'fixplor.placesWidth';
  /** タブ。タブごとに、開いた置き場所のエクスプローラー（切り替えても、開いていたフォルダ・選択を保つ）と、いま見ている置き場所を持つ */
  type Tab = { id: number; bundles: Map<string, Bundle>; currentId: string; /** 設定のタブ（中身は、設定の画面。見ていた置き場所は、裏に持っておく） */ settings?: boolean };
  let tabs = $state.raw<Tab[]>([]);
  let activeId = $state(0);
  let tabSeq = 0;
  /** 起動の復元が済んだか（済むまでは、タブの保存を上書きしない） */
  let tabsReady = $state(false);
  let current = $state.raw<Bundle | null>(null);
  /** このデバイスの置き場所（タブで共有）。ネットワークの置き場所は置き場所ごとに 1 つ（読んだ ETag を、タブのあいだで共有する） */
  let localFs: LocalFs | null = null;
  /** このデバイスのインデックス（デスクトップ。設定に「インデックス」を出す） */
  let indexFs = $state.raw<LocalFs | null>(null);
  const davFsOf = new Map<string, ReturnType<typeof createDavFs>>();
  const networkIndex = createNetworkJumpIndex();
  let networkSaving = $state<string | null>(null);
  /** 切り取り・コピーのバッファは、同じ置き場所のタブで共有する（別の置き場所とは共有しない。パスが別のものになる） */
  const bufferOf = new Map<string, ExplorerBuffer>();
  /** bufferOf に加えた回数（bufferOf は反応しない入れ物なので、加えたことを通知する） */
  let buffersAdded = $state(0);

  /**
   * 他の置き場所で、いちばん新しくコピー・切り取りしたもの（置き場所をまたいで貼り付ける）。
   * OS のクリップボードは使わず、アプリの中で運ぶ
   */
  function foreignFor(id: string): ForeignPaste | null {
    void buffersAdded;
    let best: [string, ExplorerBuffer] | null = null;
    for (const [key, buf] of bufferOf) {
      if (key === id || buf.empty || !buf.mode) continue;
      if (!best || buf.at > best[1].at) best = [key, buf];
    }
    if (!best) return null;
    const [key, buf] = best;
    const src = known[key]?.explorer;
    if (!src) return null;
    return {
      op: buf.mode!,
      items: buf.items,
      at: buf.at,
      label: placeName(key),
      source: { api: src.api, urls: src.urls, index: src.index, trash: src.caps.trash },
      done: (paths) => buf.remove(paths),
    };
  }
  /** 置き場所ごとの、数えたフォルダのサイズのキャッシュ（タブを切り替えても、数え直さない） */
  const sizeCacheOf = new Map<string, FolderSizeCache>();
  /** 状態の表示のために持つ、作った置き場所のコピー（bundles は反応しない入れ物なので） */
  let known = $state.raw<Record<string, Bundle>>({});
  let places = $state.raw<FsPlace[]>([]);
  let failed = $state('');
  let dialog = $state.raw<{ place?: DavPlace; cred?: CredSecret | null; credError?: string; focusPassword?: boolean; pin?: string | null } | null>(null);
  /** 証明書を確認できない・変わった・期限が切れた置き場所。利用者に確認してもらうまで、案内を出す */
  let certIssue = $state.raw<Record<string, CertIssue>>({});
  /** アプリ側で固定する Pinohub Share の id */
  let disnansId = $state<string | null>(readDisnansId({ read }));
  /** Pinohub Share のゴミ箱の API の接続先（最後に Pinohub から受け取ったもの。無ければゴミ箱は付かない） */
  let shareServer = $state.raw(readShareServer({ read }));
  /** The file server's place as it was added from Pinohub */
  let fileServer = $state.raw(readFileServer({ read }));
  /** What Pinohub says. null until its first answer, and outside the app */
  let pinohub = $state.raw<PinohubServer | null>(null);
  let pinohubWatch: PinohubWatch | undefined;
  /** One of the two places added from Pinohub: only they show its state. A file server that was renamed or points elsewhere is the user's own */
  function fromPinohub(id: string): boolean {
    if (id === disnansId) return true;
    if (id !== fileServer?.id) return false;
    const p = saved.get(id);
    return p?.url === fileServer.url && p?.name === FILE_SERVER_NAME;
  }
  const pinohubBlocked = $derived(pinohub !== null && blockedView(pinohub) !== null);
  /** Nothing Pinohub knows of stands between this device and the server */
  const pinohubReachable = $derived(pinohub !== null && blockedView(pinohub) === null && causeView(pinohub) === null);
  defineBrandIcons();
  /** 狭い画面（Android）の、左から出す場所の欄。開いているあいだは、「戻る」でも閉じる */
  let navOpen = $state(false);
  $effect(() => (navOpen ? untrack(() => host.addBack(() => (navOpen = false))) : undefined));
  // 設定の画面には場所の欄が無いので、開いたまま設定へ移ったら閉じる
  $effect(() => {
    if (activeSettings) navOpen = false;
  });
  $effect(() => (dialog ? untrack(() => host.addBack(() => (dialog = null))) : undefined));
  // 確認が「完全に削除」など危険な操作のときは、実行ボタンにフォーカスを置く
  $effect(() => {
    if (host.shell.confirmReq?.danger) void tick().then(() => document.querySelector<HTMLElement>('.confirm-dialog-ok')?.focus());
  });
  $effect(() => (certDialog ? untrack(() => host.addBack(() => (certDialog = null))) : undefined));
  let certDialog = $state.raw<{ place: DavPlace; previous: string | null } | null>(null);
  /** 認証が通らなかった置き場所（401）。入れ直してもらうまで、案内を出す */
  let authFailed = $state.raw<Record<string, true>>({});
  const PLACES_MIN = 120;
  const PLACES_MAX = 480;
  const PLACES_DEFAULT = 200;
  const clampWidth = (w: number): number => Math.min(PLACES_MAX, Math.max(PLACES_MIN, Math.round(w)));
  const savedWidth = Number(read(PLACES_WIDTH_KEY));
  let placesWidth = $state(Number.isFinite(savedWidth) && savedWidth > 0 ? clampWidth(savedWidth) : PLACES_DEFAULT);
  let resizing = $state(false);

  function startResize(ev: PointerEvent): void {
    if (ev.button !== 0) return;
    ev.preventDefault();
    const bar = ev.currentTarget as HTMLElement;
    bar.setPointerCapture(ev.pointerId);
    resizing = true;
    const left = bar.parentElement!.getBoundingClientRect().left;
    const move = (e: PointerEvent): void => {
      placesWidth = clampWidth(e.clientX - left);
    };
    const end = (): void => {
      resizing = false;
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', end);
      bar.removeEventListener('pointercancel', end);
      write(PLACES_WIDTH_KEY, String(placesWidth));
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
  }

  function resizeKey(ev: KeyboardEvent): void {
    const step = ev.shiftKey ? 40 : 10;
    if (ev.key === 'ArrowLeft') placesWidth = clampWidth(placesWidth - step);
    else if (ev.key === 'ArrowRight') placesWidth = clampWidth(placesWidth + step);
    else if (ev.key === 'Home') placesWidth = PLACES_DEFAULT;
    else return;
    ev.preventDefault();
    write(PLACES_WIDTH_KEY, String(placesWidth));
  }

  const creds = createCreds();
  const pins = createPins();

  const explorer = $derived(current?.explorer ?? null);
  let cursorEntry = $state<Entry | null>(null);
  const activeSettings = $derived(tabs.find((t) => t.id === activeId)?.settings === true);
  const hasSettingsTab = $derived(tabs.some((t) => t.settings === true));
  let bookmarkSearchOpen = $state(false);
  let jumpOpen = $state(false);
  $effect(() => (jumpOpen ? untrack(() => host.addBack(() => (jumpOpen = false))) : undefined));
  const networkJumpEnabled = (p: DavPlace): boolean => p.jumpIndex !== false;
  /** Mapped drives and network mounts. null until asked: `sync` would drop what is saved of them */
  let mounts = $state.raw<MountPlace[] | null>(null);
  $effect(() => {
    // a drive may have been connected since
    void jumpOpen;
    void networkIndex.mounts().then((found) => {
      const next = mountPlaces(found);
      if (JSON.stringify(next) !== JSON.stringify(mounts)) mounts = next;
    });
  });
  /** What stands in place of the listing on screen (null: the listing) */
  const cover = $derived(current && !activeSettings && fromPinohub(current.id) ? pinohubCover(pinohub, explorer?.index.state(explorer.nav.dir)) : null);
  /** Right after the start nothing is shown there: the connection usually comes at once */
  const PINOHUB_QUIET_MS = 1500;
  let pinohubQuiet = $state(true);
  onMount(() => {
    const timer = setTimeout(() => (pinohubQuiet = false), PINOHUB_QUIET_MS);
    return () => clearTimeout(timer);
  });

  // In use, what was read stays on screen; a break that lasts is told once. It is over once the connection has held
  const PINOHUB_NOTICE_MS = 15_000;
  const PINOHUB_HELD_MS = 30_000;
  let breakTold = false;
  /** Time in the background does not count towards the notice */
  let inFront = $state(document.visibilityState !== 'hidden');
  const readingPinohubPlace = $derived(!activeSettings && current !== null && fromPinohub(current.id) && explorer?.index.state(explorer.nav.dir)?.kind === 'ok');
  $effect(() => {
    if (!pinohubBlocked) {
      const held = setTimeout(() => (breakTold = false), PINOHUB_HELD_MS);
      return () => clearTimeout(held);
    }
    if (!readingPinohubPlace || !inFront) return;
    const notice = setTimeout(() => {
      const view = pinohub && blockedView(pinohub);
      if (breakTold || !view || view.busy) return;
      breakTold = true;
      host.toast(view.title, 'error', view.action ? { label: view.action, run: () => void startPinohub() } : undefined);
    }, PINOHUB_NOTICE_MS);
    return () => clearTimeout(notice);
  });

  async function startPinohub(): Promise<void> {
    try {
      await openPinohub();
    } catch (e) {
      host.toast(failureText(e), 'error');
    }
  }

  /** The server the two places were last matched to in this window */
  let followed: string | null = null;
  /** Done once settings.jsonc is read: the places are matched in its list, not in what was stored before it */
  let configRead: Promise<unknown> = Promise.resolve();
  /** The share's account is being saved: it is connected to after that */
  let shareCred: Promise<void> = Promise.resolve();
  /** The two places follow the server Pinohub holds. Without one from it (starting, updating, not set) they stay as they are */
  async function followPinohub(server: PinohubServer): Promise<void> {
    const url = disnansUrlOf(server);
    if (!url || url === followed) return;
    followed = url;
    await configRead;
    // another server arrived meanwhile: that call matches the places
    if (followed !== url) return;
    const before = saved.list;
    const trashMoved = shareServer !== url;
    shareServer = url;
    disnansId = syncDisnansPlace(url, saved, { read, write });
    syncFileServerPlace(url, saved, { read, write });
    fileServer = readFileServer({ read });
    const share = disnansId ? saved.get(disnansId) : undefined;
    if (share) shareCred = ensureShareCred(creds, share, { read, write });
    await shareCred;
    // What is open of a place whose server changed is of the old one
    for (const old of before) {
      const next = saved.get(old.id);
      if (!next || next.url !== old.url) void forgetThumbnails(old.id);
      if (next && (next.url !== old.url || (trashMoved && old.id === disnansId))) rebuild(old.id);
    }
    await readShare();
  }

  /** Pinohub Share is read once at the start, so that a failure marks it in the bookmarks. Not while Pinohub holds it back */
  let shareRead = false;
  async function readShare(): Promise<void> {
    if (shareRead || tabs.length === 0 || !disnansId || pinohubBlocked) return;
    shareRead = true;
    await shareCred;
    bundleIn(activeTab(), disnansId)?.explorer.index.ensure('');
  }

  // The connection is there: what failed meanwhile is read again. After a break, also what is still being read (it was
  // asked over the broken way, and may take long to fail)
  let wasReachable: boolean | null = null;
  $effect(() => {
    if (!pinohub) return;
    const reachable = pinohubReachable;
    if (reachable && !wasReachable) {
      const afterBreak = wasReachable === false;
      untrack(() => {
        for (const t of tabs) {
          for (const b of t.bundles.values()) {
            const kind = b.explorer.index.state(b.explorer.nav.dir)?.kind;
            if (fromPinohub(b.id) && (kind === 'error' || (afterBreak && kind === 'loading'))) readAgain(b);
          }
        }
        void readShare();
      });
    }
    wasReachable = reachable;
  });

  $effect(() => {
    // つながらない間（認証・証明書・Pinohub）は走査しないが、持っている分で探せる
    const roots = [shareUrlOf(shareServer), disnansId ? saved.list.find((p) => p.id === disnansId)?.url : undefined];
    if (mounts === null) return;
    const targets = [
      ...saved.list
        .filter((p) => networkJumpEnabled(p) && p.id !== networkSaving)
        .map((p) => ({ id: p.id, url: p.url, held: !!authFailed[p.id] || !!certIssue[p.id] || (pinohubBlocked && fromPinohub(p.id)), share: shareFolderOf(p.url, roots) })),
      ...mounts.map(({ id, url }) => ({ id, url, held: false, share: null })),
    ];
    const config = { server: shareServer?.replace(/\/disnans$/, '') ?? null, rebuild: settings.networkRebuild };
    const open = jumpOpen;
    untrack(() => {
      networkIndex.sync(targets, config);
      if (open) networkIndex.refresh();
    });
    if (open && targets.length > 0) {
      const timer = setInterval(() => networkIndex.refresh(), 60_000);
      return () => clearInterval(timer);
    }
  });
  // PC では、場所を開いたときにも見直す
  const openedNetworkPlace = $derived(!isAndroid() && current?.dav ? current.id : null);
  $effect(() => {
    const id = openedNetworkPlace;
    if (id) untrack(() => networkIndex.refresh(id));
  });
  // 検索対象から外したアドレス（場所を外した・検索対象をオフにした・接続先を変えた）は、サーバーに置いた分も消す
  let searchedUrls: ReadonlySet<string> = new Set();
  $effect(() => {
    const urls = new Set(saved.list.filter(networkJumpEnabled).map((p) => p.url));
    untrack(() => {
      for (const url of searchedUrls) if (!urls.has(url)) networkIndex.unshare(url);
      searchedUrls = urls;
    });
  });
  let commandPaletteOpen = $state(false);
  let explorerView = $state<{ runCommand?: (id: ExplorerHotkeyId) => boolean } | undefined>();
  const viewStore = { read: () => settings.dirs, write: (map: unknown) => (settings.dirs = map) };

  function makeBundle(id: string, parts: OpenSource & { api: ExplorerApi; urls: EntryUrls; rules: Rules; isMissing: (e: unknown) => boolean }, extra: Pick<Parameters<typeof createExplorer>[0], 'caps' | 'labels'>): Explorer {
    let buffer = bufferOf.get(id);
    if (!buffer) {
      bufferOf.set(id, (buffer = new ExplorerBuffer()));
      buffersAdded++;
    }
    let folderSizeCache = sizeCacheOf.get(id);
    if (!folderSizeCache) sizeCacheOf.set(id, (folderSizeCache = new Map()));
    let git: { dir: string; root: Promise<string | null> } | undefined;
    return createExplorer({
      buffer,
      folderSizeCache,
      rankNameSearch: async (dir, text, entries, signal) => {
        const fs = localFs;
        if (!fs) return entries.map((e) => e.path);
        if (id === LOCAL && git?.dir !== dir) git = { dir, root: fs.gitRoot(dir).catch(() => null) };
        const gitRoot = (await git?.root) ?? null;
        if (signal.aborted) return [];
        const anchors = jumpAnchors({ place: id, dir }, gitRoot);
        const freq = jumpFrequencies();
        const items: JumpItem[] = entries.map((e) => ({ key: e.path, place: id, dir: e.path, names: [e.name], freq: e.kind === 'dir' ? freq.get(`${id}\n${e.path}`) ?? null : null }));
        return fs.rankNameSearch(jumpQuery(text), items, anchors);
      },
      api: parts.api,
      urls: parts.urls,
      rules: parts.rules,
      host: createHost(host, parts),
      isMissing: parts.isMissing,
      // Asking again with a refused password can lock the account
      isFinal: (e) => e instanceof FsError && ['auth', 'denied', 'tls', 'cert_changed', 'cert_expired', 'keychain'].includes(e.code),
      viewStore,
      defaultView: () => settings.defaultView,
      foldersFirst: (key) => settings.foldersFirst(key),
      foreign: () => foreignFor(id),
      ...extra,
    });
  }

  const activeTab = (): Tab => tabs.find((t) => t.id === activeId)!;

  /**
   * 一覧を読み直す。見ていないタブのものは、古いものにするのみで、次に見たときに読む（タブがいくつあっても、まとめて読まない）。
   * 置き場所の印（つながらないときの表示）の元になるものは、すぐに読み直す（置き場所ごとに 1 つ）
   */
  function readAgain(b: Bundle): void {
    if (b === current || known[b.id] === b) b.explorer.nav.reload();
    else b.explorer.index.invalidate(b.explorer.nav.dir);
  }

  /** 置き場所が無ければ null */
  function createBundle(tab: Tab, id: string): Bundle | null {
    let b: Bundle;
    if (id.startsWith(SD)) {
      const fs = sdFsOf.get(id);
      const v = sdList.find((s) => SD + s.id === id);
      if (!fs || !v) return null;
      const made = makeBundle(id, fs, { caps: fs.caps, labels: { root: v.name } });
      made.nav.dir = fs.start;
      b = { id, explorer: made, open: externalOpener(host, fs), local: fs };
    } else if (id === LOCAL) {
      const fs = localFs;
      if (!fs) return null;
      const made = makeBundle(LOCAL, fs, {
        // ゴミ箱の有無は置き場所ごとの仕様（Android は「完全に削除」だけ）
        caps: fs.caps,
        labels: { root: fs.windows ? 'PC' : 'コンピュータ' },
      });
      made.nav.dir = fs.start;
      b = { id: LOCAL, explorer: made, open: externalOpener(host, fs), local: fs };
    } else {
      const p = saved.get(id);
      if (!p) return null;
      // Pinohub Share はサーバーのゴミ箱を使う。他の置き場所にゴミ箱は無く、削除は確認のうえ完全に削除する
      const trashServer = p.id === disnansId ? shareServer : null;
      const fs = trashServer ? withShareTrash(davFsFor(p), trashServer) : davFsFor(p);
      const made = makeBundle(p.id, fs, { caps: { restore: !!trashServer, trash: !!trashServer }, labels: { root: p.name } });
      b = { id: p.id, explorer: made, open: externalOpener(host, fs), dav: { base: p.url } };
    }
    tab.bundles.set(id, b);
    known = { ...known, [id]: b };
    return b;
  }

  function davFsFor(p: Pick<DavPlace, 'id' | 'url'>): ReturnType<typeof createDavFs> {
    const cached = davFsOf.get(p.id);
    if (cached?.base === p.url) return cached;
    const currentConnection = (): boolean => davFsOf.get(p.id) === fs && saved.get(p.id)?.url === p.url;
    const fs = createDavFs({
      id: p.id,
      base: p.url,
      showHidden: () => settings.showHidden,
      name: () => saved.get(p.id)?.name ?? '',
      mark: (path) => edits.mark(p.id, path),
      onListed: () => edits.connected(p.id),
      openWith: !isAndroid(),
      serverThumb: (path) => shareThumbUrl(shareServer, [shareUrlOf(shareServer), disnansId ? saved.get(disnansId)?.url : undefined], p.url, path),
      onAuthError: () => {
        if (!currentConnection()) return;
        authFailed = { ...authFailed, [p.id]: true };
      },
      onCertError: (code) => {
        if (!currentConnection()) return;
        certIssue = { ...certIssue, [p.id]: code };
      },
      onOffline: () => {
        if (!currentConnection()) return;
        networkIndex.suspend(p.id);
        // Pinohub may know why
        if (fromPinohub(p.id)) void pinohubWatch?.refresh();
      },
    });
    davFsOf.set(p.id, fs);
    return fs;
  }

  /** タブの中の置き場所のエクスプローラー（無ければ作る） */
  const bundleIn = (tab: Tab, id: string): Bundle | null => tab.bundles.get(id) ?? createBundle(tab, id);

  /** Android: 差した SD カード（置き場所の id は sd:<uuid>。ゴミ箱は無く、削除は完全に消す） */
  const SD = 'sd:';
  const sdFsOf = new Map<string, LocalFs>();
  let sdList = $state.raw<{ id: string; name: string }[]>([]);

  function setCurrent(b: Bundle): void {
    const t = activeTab();
    t.currentId = b.id;
    // タブの名前・保存は、タブの並びの変化で更新する（タブの中身は反応しない入れ物なので、並びを作り直して反映する）
    tabs = [...tabs];
    current = b;
  }

  function activate(id: number): void {
    const t = tabs.find((x) => x.id === id);
    if (!t) return;
    activeId = id;
    current = t.bundles.get(t.currentId) ?? null;
  }

  const startDir = (placeId: string): string => (placeId === LOCAL ? (localFs?.start ?? '') : '');

  /** 新しいタブ（見ているタブの右隣）。place・dir を省くと、いま見ている置き場所の、いちばん上（このデバイスは、ホーム） */
  function addTab(opts: { place?: string; dir?: string; select?: string; afterId?: number; at?: number; focus?: boolean } = {}): void {
    const place = opts.place ?? current?.id ?? LOCAL;
    const tab: Tab = { id: ++tabSeq, bundles: new Map(), currentId: place };
    const b = bundleIn(tab, place);
    if (!b) return;
    b.explorer.nav.dir = opts.dir ?? startDir(place);
    b.explorer.nav.selectFile = opts.select ?? null;
    const at = opts.at !== undefined ? Math.max(0, Math.min(tabs.length, opts.at)) : Math.max(0, tabs.findIndex((t) => t.id === (opts.afterId ?? activeId))) + 1;
    tabs = [...tabs.slice(0, at), tab, ...tabs.slice(at)];
    if (opts.focus !== false) activate(tab.id);
  }

  /** タブを閉じる。最後の 1 つなら、ウィンドウを閉じる（Android は、アプリを終える）。保存したタブは、そのまま残る */
  function closeTab(id: number): void {
    if (tabs.length <= 1) {
      void quitWindow().catch((e) => host.toast(failureText(e), 'error'));
      return;
    }
    const i = tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const activeIndex = tabs.findIndex((t) => t.id === activeId);
    const closingSettings = tabs[i].settings === true;
    if (closingSettings) uiTrace('settings-close', tabs.length);
    const next = tabs.filter((t) => t.id !== id);
    const nextActive = indexAfterClose(i, tabs.length, activeIndex);
    tabs = next;
    activate(next[nextActive].id);
    if (closingSettings) {
      void tick().then(() => {
        const view = document.querySelector('.main .file-explorer');
        uiTrace('settings-closed', Number(view !== null));
        // 次のフレームでも処理が動き、一覧に表示領域があるかを見る。合成結果の確認ではない。
        window.requestAnimationFrame?.(() => uiTrace('settings-frame', Number((view?.getBoundingClientRect().height ?? 0) > 0)));
      });
    }
  }

  function closeOthers(id: number): void {
    const keep = tabs.find((t) => t.id === id);
    if (!keep) return;
    tabs = [keep];
    activate(id);
  }

  function moveTab(from: number, to: number): void {
    tabs = moveItem(tabs, from, to);
  }

  function duplicateTab(id: number): void {
    const t = tabs.find((x) => x.id === id);
    const b = t?.bundles.get(t.currentId);
    if (t && b) addTab({ place: b.id, dir: b.explorer.nav.dir, afterId: id });
  }

  function openSettings(): void {
    const existing = tabs.find((t) => t.settings);
    if (existing) {
      activate(existing.id);
      return;
    }
    // 見ていた置き場所は、裏に持つ（閉じるまで、場所の欄の操作は、新しいタブで開く）
    const tab: Tab = { id: ++tabSeq, bundles: new Map(), currentId: LOCAL, settings: true };
    if (!bundleIn(tab, LOCAL)) return;
    const at = Math.max(0, tabs.findIndex((t) => t.id === activeId)) + 1;
    tabs = [...tabs.slice(0, at), tab, ...tabs.slice(at)];
    activate(tab.id);
  }

  /** 別のウィンドウで開けたら、このウィンドウのタブは閉じる */
  async function detachTab(id: number, at: { x: number; y: number }): Promise<void> {
    const t = tabs.find((x) => x.id === id);
    if (!t || tabs.length <= 1) return;
    const place = t.settings ? SETTINGS_PLACE : t.currentId;
    const dir = t.bundles.get(t.currentId)?.explorer.nav.dir ?? '';
    try {
      await openTabInNewWindow({ place, dir }, at);
    } catch (e) {
      host.toast(`別のウィンドウで開けませんでした: ${failureText(e)}`, 'error');
      return;
    }
    closeTab(id);
  }

  /** paths のうち、いまの一覧にあるフォルダだけを、at 番目から新しいタブに並べる。focusFirst なら、最初のタブへ移る */
  function openFoldersInTabs(paths: string[], at: number, focusFirst = false): void {
    const ex = explorer;
    const here = current?.id;
    if (!ex || !here) return;
    const st = ex.index.state(ex.nav.dir);
    if (st?.kind !== 'ok') return;
    let n = 0;
    for (const path of paths) {
      const e = st.entries.get(baseName(path));
      if (e?.kind === 'dir' && e.path === path) {
        const first = n === 0;
        addTab({ place: here, dir: path, at: at + n++, focus: focusFirst && first });
      }
    }
  }

  /** 見た目のルールの `~`。このデバイスの場所にだけある */
  const localHome = $derived.by((): RuleHome => {
    // Android の画面のいちばん上は、内部ストレージ
    const dir = isAndroid() ? '' : places.find((p) => p.kind === 'home')?.path;
    if (dir === undefined) return null;
    // XDG で使わないと決めたフォルダは、ホームそのものを指す
    const userDirs = places.filter((p) => p.kind !== 'home' && p.kind !== 'volume' && p.kind !== 'root' && p.path !== dir).map((p) => p.path);
    return { dir, userDirs };
  });
  const ruleStyle = (placeId: string | undefined, e: Entry): EntryStyle | null => entryStyleOf(e, settings.rules, placeId === LOCAL ? localHome : null);

  function folderEntryLook(placeId: string, dir: string): EntryStyle | null {
    if (dir === '') {
      if (placeId === disnansId) return { icon: { iconName: 'pinohub-logo' }, color: hueColor(SHARE_HUE) };
      if (placeId !== LOCAL && !placeId.startsWith(SD)) return { icon: { iconName: 'folder-sync' } };
      return { icon: { iconName: 'hard-drive' } };
    }
    if (placeId === LOCAL && places.some((p) => (p.kind === 'volume' || p.kind === 'root') && p.path === dir)) {
      return { icon: { iconName: 'hard-drive' } };
    }
    return ruleStyle(placeId, { name: baseName(dir), path: dir, kind: 'dir', size: 0, modified: 0, mime: null } as Entry);
  }

  const tabItems = $derived(
    tabs.map((t) => {
      const b = t.bundles.get(t.currentId);
      const dir = b?.explorer.nav.dir ?? '';
      const place = b?.explorer.labels.root ?? '';
      if (t.settings) return { id: t.id, label: '設定', title: '設定', icon: 'settings' };
      const look = folderEntryLook(t.currentId, dir);
      const icon = look?.icon && 'iconName' in look.icon ? look.icon.iconName : 'folder';
      return { id: t.id, label: shownName(tabLabel(place, dir)), title: b?.local ? shownName(b.local.shownPath(dir)) : `${place}${dir === '' ? '' : ` / ${shownName(dir)}`}`, icon, iconColor: look?.color };
    }),
  );

  /** このウィンドウのタブ（保存する文字）。まだ無ければ null */
  function currentTabs(withHistory = true): string | null {
    const list = tabs.flatMap((t) => {
      const b = t.bundles.get(t.currentId);
      if (t.settings) return [{ place: SETTINGS_PLACE, dir: '' }];
      return b ? [{ place: t.currentId, dir: b.explorer.nav.dir, ...(withHistory ? { back: b.explorer.nav.history, forward: b.explorer.nav.future } : {}) }] : [];
    });
    if (list.length === 0) return null;
    return serializeTabs({ tabs: list, active: Math.max(0, tabs.findIndex((t) => t.id === activeId)) }, Date.now());
  }

  $effect(() => {
    if (!tabsReady) return;
    const text = currentTabs();
    if (text === null) return;
    try {
      setItemOrThrow(TABS_KEY, text);
    } catch {
      // 保存の容量に入り切らないとき（タブがとても多い）は、「戻る」「進む」の履歴を除いて、タブは全部残す
      write(TABS_KEY, currentTabs(false)!);
    }
  });

  // What was handed over in the background (for an update) follows the tabs, also in a detached window
  $effect(() => {
    currentTabs();
    untrack(() => updateRestart.changed());
  });

  /** 別のウィンドウ（タブの保存を上書きしない） */
  let windowDetached = false;
  /** タブを作り終えた */
  let windowShown = false;
  /** 更新の前に保存した、このウィンドウの状態 */
  let keptScreen: WindowScreen | null = null;

  // 作業の一覧に実行中のものがある間は、画面からも登録する。ネットワークの場所からの受信と移動の照合は、Rust の操作を通らない
  const tasksRunning = $derived(explorerTasks.runningCount > 0);
  $effect(() => updateRestart.work('files', tasksRunning));

  // Saving and interrupting before an update, and restoring after the restart (per window). Registered before the startup below
  onMount(() => {
    const windowState = (): WindowScreen | null => {
      if (!windowShown) return keptScreen;
      const text = currentTabs();
      return text === null ? null : { detached: windowDetached, tabs: text };
    };
    const stops = [
      updateRestart.screen<WindowScreen>(
        'window',
        () => {
          // 保存の後の中断で、取り込みの途中のフォルダを最後の名前にしない
          explorerTasks.closing = true;
          return windowState();
        },
        (value) => (keptScreen = windowScreen(value)),
        // Handed over in the background, where the WebView may not run to answer. It changes nothing (no `closing`)
        windowState,
      ),
      // 続きのある作業を止める（個々の操作は、Rust が中止する）
      updateRestart.interrupt(() => explorerTasks.interrupt()),
    ];
    return () => stops.forEach((stop) => stop());
  });

  // 「ジャンプ」の履歴に、開いたフォルダを記録する。一覧がフォルダを開く操作（ダブルクリック・パス欄・戻る・進む・ブックマークなど）で、見ているフォルダが変わったときだけ。
  // 起動で戻したタブ・タブの切り替え・置き場所の切り替えは、開いたことにしない（エクスプローラーごとに、最初に見たフォルダを基準にする）
  const seenDir = new WeakMap<object, string>();
  $effect(() => {
    if (!tabsReady || activeSettings || !current || !explorer) return;
    const place = current.id;
    const dir = explorer.nav.dir;
    const before = seenDir.get(explorer);
    seenDir.set(explorer, dir);
    if (before !== undefined && before !== dir) untrack(() => recordVisit(place, dir));
  });
  /** 開いたフォルダを履歴に記録する（このデバイスの一番上＝ドライブの一覧は、ドライブの項目があるので記録しない） */
  function recordVisit(place: string, dir: string): void {
    if (place === LOCAL && dir === '') return;
    visits.record(place, dir);
  }

  /** Android: 全ファイルへのアクセスの許可が無い（許可されるまで、一覧の上に案内を出し続ける） */
  let needAllFiles = $state(false);

  async function checkAllFiles(): Promise<void> {
    const granted = await allFilesGranted();
    const was = needAllFiles;
    needAllFiles = !granted;
    if (granted && was) {
      // The settings copy in the shared storage can be read now
      void refreshConfigFile();
      if (localFs) {
        places = await localFs.places();
        seedBookmarks();
      }
      for (const t of tabs) for (const b of t.bundles.values()) readAgain(b);
    }
  }

  // Android: 権限の不足は Pinohub にも伝える（アプリを開いていない間は Pinohub が通知する）
  let permissionWatch: ReturnType<typeof startPermissionWatch> | undefined;
  /** 通知や場所の欄の印から、設定の権限の行を開く依頼 */
  let permissionsRequested = $state(false);
  function showPermissions(): void {
    permissionsRequested = true;
  }
  // 前回のタブを戻してから、設定のタブを開く
  $effect(() => {
    if (permissionsRequested && tabs.length > 0) untrack(openSettings);
  });

  let fixingAllFiles = $state(false);
  async function fixAllFilesNow(): Promise<void> {
    fixingAllFiles = true;
    try {
      const problem = await fixAllFiles();
      if (problem) host.toast(problem, 'error');
    } catch (e) {
      host.toast(failureText(e), 'error');
    } finally {
      fixingAllFiles = false;
      await checkAllFiles();
      void permissionWatch?.refresh();
    }
  }

  onMount(() => {
    let active = true;
    let stop: (() => void) | undefined;
    void startDevCli()
      .then((unlisten) => {
        if (active) stop = unlisten;
        else unlisten();
      })
      .catch(() => {});
    return () => {
      active = false;
      stop?.();
    };
  });

  onMount(() => {
    let stopConfig: (() => void) | undefined;
    const config = initConfigPersistence({ onChanged: applyFileChange, onError: () => host.toast('設定ファイルを読み込めないため、変更は保存されません', 'error'), onSharedUnreadable: () => host.toast('設定ファイルを読み込めません', 'error') });
    configRead = config.catch(() => {});
    void configRead.then(() => keepThumbnails(saved.list));
    void config.then((stop) => (stopped ? stop() : (stopConfig = stop)));
    void checkAllFiles();
    // Shizuku のアプリ（許可の画面）から戻ったとき、許可されたかを確認し直す
    const onFocus = () => void checkAllFiles();
    const stopEdits = edits.start({
      notice: tellEdit,
      sent: (place, dir) => {
        for (const t of tabs) t.bundles.get(place)?.explorer.index.refresh?.(dir);
      },
      foundOld: () => host.toastUntilClosed('更新前に開いたファイルを、設定から保存できます', 'info', { label: '設定を開く', run: openSettings }),
      quit: () => void quitApp(),
    });
    window.addEventListener('focus', onFocus);
    if (isAndroid()) permissionWatch = startPermissionWatch({ items: () => PERMISSIONS, onmissing: () => {}, onopen: showPermissions });
    void updater.loadVersion();
    let stopLaunchFolders: (() => void) | undefined;
    let stopped = false;
    void (async () => {
      try {
        localFs = await createLocalFs({ showHidden: () => settings.showHidden, openElsewhere: openVolume });
        if (!isAndroid()) indexFs = localFs;
        places = await localFs.places();
        seedBookmarks();
        // Pinohub Share and the file server follow the server Pinohub holds. Not awaited: the saved places are there from
        // the start, also while Pinohub starts or is updated
        if (!stopped) {
          pinohubWatch = watchPinohubServer((server) => {
            pinohub = server;
            void followPinohub(server).catch((e) => host.toast(failureText(e), 'error'));
          });
        }
        const vols = await localFs.volumes();
        sdList = [];
        for (const v of vols) {
          // 表の id は、保存領域の名前（/storage/<uuid> の uuid）
          const uuid = v.path.slice(v.path.lastIndexOf('/') + 1);
          sdFsOf.set(SD + uuid, await createLocalFs({ showHidden: () => settings.showHidden, volume: v.path, openElsewhere: openVolume }));
          sdList = [...sdList, { id: uuid, name: v.name }];
        }
        // 前回のタブを戻す（外した置き場所のタブは捨てる）。無ければ、このデバイスのホームで 1 つ
        const exists = (id: string): boolean => id === LOCAL || id === SETTINGS_PLACE || sdFsOf.has(id) || saved.get(id) !== undefined;
        // 更新の前に保存した状態を受け取る（無ければ、ふだんの起動）
        await updateRestart.start();
        // 別のウィンドウで開いたタブ（?place=…&dir=…）は、そのタブ 1 つで始める。保存は、元のウィンドウのもの（上書きしない）
        const detached = detachedStart(location.search, localFs.start);
        const own = !keptScreen && detached && exists(detached.place) ? detached : null;
        windowDetached = keptScreen ? keptScreen.detached : own !== null;
        const restored = keptScreen?.detached
          ? parseSavedTabs(keptScreen.tabs, exists)
          : own
            ? { tabs: [own], active: 0 }
            : parseSavedTabs(newerTabs(read(TABS_KEY), keptScreen?.tabs ?? null), exists);
        const first: SavedTabs = restored ?? { tabs: [{ place: LOCAL, dir: localFs.start }], active: 0 };
        const made: Tab[] = [];
        for (const s of first.tabs) {
          const isSettings = s.place === SETTINGS_PLACE;
          // 設定のタブは 1 つだけ。見ていた置き場所は、このデバイス（裏に持つ）
          if (isSettings && made.some((t) => t.settings)) continue;
          const place = isSettings ? LOCAL : s.place;
          const tab: Tab = { id: ++tabSeq, bundles: new Map(), currentId: place, ...(isSettings ? { settings: true } : {}) };
          const b = bundleIn(tab, place);
          if (!b) continue;
          b.explorer.nav.dir = isSettings ? localFs.start : s.dir;
          if (own && detached?.place === place && detached.dir === s.dir) b.explorer.nav.selectFile = detached.select ?? null;
          if (!isSettings) {
            b.explorer.nav.history = s.back ?? [];
            b.explorer.nav.future = s.forward ?? [];
          }
          made.push(tab);
        }
        tabs = made;
        activate(made[Math.min(first.active, made.length - 1)].id);
        windowShown = true;
        if (!windowDetached) tabsReady = true;
        // Pinohub Share は、起動したときにつないでおく（いちばん上の一覧を読む。つながらなければ、ブックマークビューに印が出る）
        void readShare();
        // 初回起動でも、すでに動いているときでも、指定されたフォルダはメインのタブで開く。
        if (!detached && !isAndroid()) {
          const fs = localFs;
          let pending = Promise.resolve();
          const openLaunchFolders = (): void => {
            pending = pending.then(async () => {
              if (stopped) return;
              const dirs = await fs.takeLaunchDirs();
              if (!stopped) for (const dir of dirs) addTab({ place: LOCAL, dir });
            }).catch(() => {});
          };
          if (hasWindowControls()) {
            const stop = await onLaunchFolders(openLaunchFolders).catch(() => undefined);
            if (stopped) stop?.();
            else stopLaunchFolders = stop;
          }
          openLaunchFolders();
        }
      } catch (e) {
        failed = failureText(e);
      }
    })();
    return () => {
      stopped = true;
      stopLaunchFolders?.();
      stopConfig?.();
      window.removeEventListener('focus', onFocus);
      stopEdits();
      permissionWatch?.stop();
      pinohubWatch?.stop();
      networkIndex.stop();
    };
  });

  function openDav(p: DavPlace): void {
    // 設定のタブを見ているときは、新しいタブで開く（設定は、そのまま残す）
    if (activeTab().settings) return addTab({ place: p.id, dir: '' });
    const b = bundleIn(activeTab(), p.id);
    if (b) setCurrent(b);
  }

  /**
   * 場所（置き場所 + フォルダ）を開く。here: このタブで（フォルダを省くと、その置き場所で最後に見ていたところ。すでにその置き場所を見ているときは、いちばん上）/ tab: 新しいタブで開いて移る / tabStay: 新しいタブで開く（このタブに残る）/ window: 新しいウィンドウで
   * （ウィンドウの操作が無い環境では、新しいタブ）。設定のタブを見ているときは、設定を残して、新しいタブで開く
   */
  function openAt(place: string, dir?: string, how: 'here' | 'tab' | 'tabStay' | 'window' = 'here', select?: string): void {
    // ドライブの行（SD カード・ネットワークの場所）はフォルダを渡さない。見ている置き場所を押したら、前のフォルダはいまのフォルダなので、いちばん上へ
    if (dir === undefined && activeTab().currentId === place) dir = '';
    if (dir !== undefined && how !== 'here') recordVisit(place, dir);
    if (how === 'window' && windowControls) {
      void openTabInNewWindow({ place, dir: dir ?? startDir(place), ...(select ? { select } : {}) }).catch((e) => host.toast(`別のウィンドウで開けませんでした: ${failureText(e)}`, 'error'));
      return;
    }
    if (how !== 'here' || activeTab().settings) return addTab({ place, dir: dir ?? startDir(place), select, focus: how !== 'tabStay' });
    const b = bundleIn(activeTab(), place);
    if (!b) return;
    setCurrent(b);
    const { nav, index, search } = b.explorer;
    if (select !== undefined && dir !== undefined) {
      search.close();
      const known = index.state(dir);
      if (known?.kind === 'ok' && known.entries.get(baseName(select))?.kind !== 'file') index.invalidate(dir);
      nav.selectFile = select;
    }
    if (dir !== undefined) nav.open(dir);
  }

  function placeName(place: string): string {
    if (place === LOCAL) return localFs?.windows ? 'PC' : 'コンピュータ';
    if (place.startsWith(SD)) return sdList.find((s) => SD + s.id === place)?.name ?? place;
    return saved.get(place)?.name ?? place;
  }

  /** ブックマーク・ジャンプの候補に添えるパス。このデバイスと SD カードは OS のパス、ネットワークの場所は「名前: パス」 */
  function placeTitle(place: string, dir: string): string {
    const fs = place === LOCAL ? localFs : sdFsOf.get(place);
    if (fs || place === LOCAL) return shownName(fs?.shownPath(dir) ?? '') || '/';
    return `${placeName(place)}: ${shownName(dir) || '/'}`;
  }

  // Android: 項目をドラッグしたままタブ・置き場所の上で止めると開く（その一覧へ落とせるように）
  $effect(() => (isAndroid() ? untrack(() => springLoad(createAndroidOsDrop())) : undefined));

  /** Android: パス欄に打ったパスが別の保存領域を指すときに、その置き場所で開く */
  async function openVolume(volume: string, dir: string): Promise<void> {
    const place = volume === ANDROID_ROOT ? LOCAL : SD + volume.slice(volume.lastIndexOf('/') + 1);
    const fs = place === LOCAL ? localFs : sdFsOf.get(place);
    if (!fs) throw new FsError('not_found', volume);
    await fs.api.list(dir);
    openAt(place, dir);
  }

  /** 置き場所が、いま使えるか（外した置き場所・抜いた SD カードのブックマークは、出さない） */
  const placeExists = (place: string): boolean => place === LOCAL || (place.startsWith(SD) ? sdList.some((s) => SD + s.id === place) : saved.get(place) !== undefined);

  function bookmarkName(place: string, dir: string): string {
    if (dir === '') return placeName(place);
    const drive = place === LOCAL ? places.find((p) => (p.kind === 'volume' || p.kind === 'root') && p.path === dir) : undefined;
    return drive ? placeLabel(drive) : leafName(dir) || dir;
  }

  const hereOf = (): { place: string; dir: string } | null => (!current || !explorer || activeSettings ? null : { place: current.id, dir: explorer.nav.dir });
  const canAddBookmark = $derived.by(() => {
    const h = hereOf();
    return h !== null && !bookmarks.find(h.place, h.dir);
  });
  function addBookmarkHere(): void {
    const h = hereOf();
    if (h) bookmarks.add(h.place, h.dir, bookmarkName(h.place, h.dir));
  }
  function addBookmarks(paths: string[]): void {
    const place = current?.id;
    if (!place) return;
    for (const dir of paths) bookmarks.add(place, dir, bookmarkName(place, dir));
  }

  const bookmarkEntries = $derived<NavEntry[]>(
    bookmarks.list
      .filter((b) => placeExists(b.place))
      .map((b) => ({
        key: b.id,
        label: shownName(b.name),
        title: placeTitle(b.place, b.dir),
        current: !activeSettings && current?.id === b.place && explorer?.nav.dir === b.dir,
        open: () => openAt(b.place, b.dir),
        openTab: () => openAt(b.place, b.dir, 'tab'),
        openTabStay: () => openAt(b.place, b.dir, 'tabStay'),
        openWindow: () => openAt(b.place, b.dir, 'window'),
        remove: () => bookmarks.remove(b.id),
        look: folderEntryLook(b.place, b.dir),
      })),
  );

  function placeEntry(key: string, place: string, path: string, file?: true): NavEntry {
    const dir = file ? parentOf(path) : path;
    const select = file ? path : undefined;
    return {
      key,
      ...(file ? { file } : {}),
      label: shownName(file ? baseName(path) : bookmarkName(place, path)),
      title: placeTitle(place, path),
      current: false,
      open: () => openAt(place, dir, 'here', select),
      openTab: () => openAt(place, dir, 'tab', select),
      openTabStay: () => openAt(place, dir, 'tabStay', select),
      openWindow: () => openAt(place, dir, 'window', select),
    };
  }

  function jumpTypedSearch(text: string): TypedSearch | null {
    const fs = localFs;
    const query = fs?.typedJump(text);
    if (!fs || !query) return null;
    const entry = (dir: string): NavEntry => {
      const open = async (how: 'here' | 'tab' | 'tabStay' | 'window'): Promise<void> => {
        try {
          await fs.api.list(dir);
          openAt(LOCAL, dir, how);
        } catch (e) {
          host.toast(`開けません: ${failureText(e)}`, 'error');
        }
      };
      return {
        ...placeEntry(`path:${dir}`, LOCAL, dir),
        open: () => void open('here'),
        openTab: () => void open('tab'),
        openTabStay: () => void open('tabStay'),
        openWindow: () => void open('window'),
      };
    };
    const hits = query.paths.map(entry);
    const complete = query.complete;
    if (!complete) return { hits };
    return {
      hits: [],
      async complete() {
        const children = await fs.api.list(complete.parent).catch(() => []);
        const found = children
          .filter((e) => e.kind === 'dir' && shownName(e.name).toLowerCase().startsWith(complete.prefix))
          .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
        // ここでは件数で切らない（残りの件数を出せるようにする）
        return found.length ? found.map((e) => entry(e.path)) : hits;
      },
    };
  }

  function jumpEntries(): NavEntry[] {
    const here = hereOf();
    const seen = new Set<string>(here ? [`${here.place}\n${here.dir}`] : []);
    const out: NavEntry[] = [];
    for (const v of visits.ranked()) {
      const id = `${v.place}\n${v.dir}`;
      if (seen.has(id) || !placeExists(v.place)) continue;
      seen.add(id);
      out.push(placeEntry(`visit:${id}`, v.place, v.dir));
    }
    // まだ開いたことのないブックマーク・ドライブ（並べるのは、BookmarkSearch が jumpRank でする）
    const bookmarkAt = new Map(bookmarks.list.map((b) => [b.id, `${b.place}\n${b.dir}`]));
    for (const e of [...bookmarkEntries, ...searchDrives]) {
      const t = jumpTargetOf(e.key, bookmarkAt);
      if (!seen.has(`${t.place}\n${t.dir}`)) out.push(e);
    }
    return out;
  }

  /** 候補のキーが指す場所（置き場所とフォルダ）。ブックマークの id は、id → 「置き場所 + 改行 + フォルダ」の表で引く */
  function jumpTargetOf(key: string, bookmarkAt: ReadonlyMap<string, string>): { place: string; dir: string } {
    const split = (id: string): { place: string; dir: string } => {
      const i = id.indexOf('\n');
      return { place: id.slice(0, i), dir: id.slice(i + 1) };
    };
    if (key.startsWith('visit:')) return split(key.slice('visit:'.length));
    if (key.startsWith('network-index:')) return split(key.slice('network-index:'.length));
    if (key.startsWith('index:')) return { place: LOCAL, dir: key.slice('index:'.length) };
    if (key.startsWith('drive:')) return { place: LOCAL, dir: key.slice('drive:'.length) };
    if (key.startsWith('sd:')) return { place: SD + key.slice('sd:'.length), dir: '' };
    if (key.startsWith('net:')) return { place: key.slice('net:'.length), dir: '' };
    const b = bookmarkAt.get(key);
    return b === undefined ? { place: key, dir: '' } : split(b);
  }

  /** いま見ているフォルダがある git リポジトリの根（ジャンプを開いたときに調べる。このデバイスだけ） */
  let jumpGit = $state<string | null>(null);
  $effect(() => {
    if (!jumpOpen) return;
    const fs = localFs;
    const here = hereOf();
    if (!fs || here?.place !== LOCAL) {
      jumpGit = null;
      return;
    }
    let alive = true;
    void fs.gitRoot(here.dir).then(
      (r) => {
        if (alive) jumpGit = r;
      },
      () => {
        if (alive) jumpGit = null;
      },
    );
    return () => {
      alive = false;
    };
  });

  /**
   * 「ジャンプ」の探索（lib/jumpSearcher.ts）。照合・点数・並べ方は Rust（fs/jump.rs）。ここでは、いまの履歴・ブックマーク・いま見ているフォルダを、Rust に渡す形にする。
   * 基準点（いま見ているフォルダ・git の根・ブックマーク・ホーム・ドライブ）と、開いた頻度（visitScore）を渡し、近さと頻度の点数を Rust が付ける
   */
  function jumpAnchors(here = hereOf(), gitRoot = jumpGit): JumpAnchor[] {
    const anchors: JumpAnchor[] = [];
    if (here && here.dir !== '') anchors.push({ ...here, kind: 'here' });
    if (gitRoot !== null) anchors.push({ place: LOCAL, dir: gitRoot, kind: 'git' });
    for (const b of bookmarks.list) if (b.dir !== '' && placeExists(b.place)) anchors.push({ place: b.place, dir: b.dir, kind: 'bookmark' });
    const home = localFs?.start ?? '';
    if (home !== '') anchors.push({ place: LOCAL, dir: home, kind: 'home' });
    for (const p of places) if ((p.kind === 'volume' || p.kind === 'root') && p.path !== '') anchors.push({ place: LOCAL, dir: p.path, kind: 'root' });
    return anchors;
  }
  function jumpFrequencies(): Map<string, number> {
    const now = Date.now();
    return new Map(visits.list.map((v) => [`${v.place}\n${v.dir}`, visitScore(v, now)]));
  }
  function jumpItems(entries: NavEntry[]): JumpItem[] {
    const freq = jumpFrequencies();
    const bookmarkAt = new Map(bookmarks.list.map((b) => [b.id, `${b.place}\n${b.dir}`]));
    return entries.map((e) => {
      const t = jumpTargetOf(e.key, bookmarkAt);
      return { key: e.key, ...t, names: [...new Set([e.label, leafName(t.dir)].filter((n) => n !== ''))], freq: freq.get(`${t.place}\n${t.dir}`) ?? null };
    });
  }
  const JUMP_HITS = 100;
  function jumpAvailable(entry: NavEntry): boolean {
    if (!entry.key.startsWith('network-index:')) return true;
    const p = saved.get(jumpTargetOf(entry.key, new Map()).place);
    return !!p && networkJumpEnabled(p);
  }

  const jumpSearcher = createJumpSearcher({
    get fs() {
      return localFs;
    },
    local: LOCAL,
    android: isAndroid(),
    items: jumpItems,
    anchors: jumpAnchors,
    here: hereOf,
    foundEntry: (path, file) => placeEntry(`index:${path}`, LOCAL, path, file),
    network: {
      search: (req, job) => networkIndex.search(searchMounts({ ...req, places: saved.list.filter(networkJumpEnabled).map((p) => ({ id: p.id, label: placeName(p.id) })) }, mounts ?? [], LOCAL), job),
      // what is in a mount is a folder of this device
      entry: ({ place, path, file }) => {
        const local = fromMount(mounts ?? [], place, path);
        return local === null ? placeEntry(`network-index:${place}\n${path}`, place, path, file || undefined) : placeEntry(`index:${local}`, LOCAL, local, file || undefined);
      },
      building: networkIndex.building,
      subscribe: networkIndex.subscribe,
    },
    limit: JUMP_HITS,
  });

  /** ブックマークを並べ替える（key は、ブックマークの id。toIndex は、左の欄に出ているブックマークの中での、動かしたあとの番号） */
  function moveBookmark(key: string, toIndex: number): void {
    const target = bookmarkEntries[toIndex];
    if (target) bookmarks.moveTo(key, target.key);
  }

  /** ブックマークの上へ落とした項目を、そのブックマークのフォルダへ移す（Ctrl を押していればコピー）。見ている置き場所のブックマークだけ */
  function moveIntoBookmark(key: string, op: 'move' | 'copy'): void {
    const b = bookmarks.list.find((x) => x.id === key);
    if (!b) return;
    if (!explorer || activeSettings || current?.id !== b.place) {
      host.toast('別の場所へは移せません', 'error');
      return;
    }
    void explorer.dropDragged?.(b.dir, op);
  }

  let driveProperties = $state.raw<{ explorer: Explorer; entry: Entry } | null>(null);
  function showDriveProperties(id: string, path: string, name: string): void {
    const tab = activeTab();
    const bundle = tab.bundles.get(id) ?? createBundle(tab, id);
    if (bundle) driveProperties = { explorer: bundle.explorer, entry: { name, path, kind: 'dir', size: 0, modified: 0, mime: null } };
  }

  const driveEntries = $derived<NavEntry[]>([
    ...places
      .filter((p) => p.kind === 'volume' || p.kind === 'root')
      .map((p) => ({
        key: `drive:${p.path}`,
        label: placeLabel(p),
        // ドライブの中を見ているあいだも、そのドライブを示す（ルートは、いちばん上にいるときだけ）
        current: !activeSettings && current?.id === LOCAL && explorer !== null && (p.path === '' ? explorer.nav.dir === '' : explorer.nav.dir === p.path || explorer.nav.dir.startsWith(`${p.path}/`)),
        open: () => openAt(LOCAL, p.path),
        openTab: () => openAt(LOCAL, p.path, 'tab'),
        openTabStay: () => openAt(LOCAL, p.path, 'tabStay'),
        openWindow: () => openAt(LOCAL, p.path, 'window'),
        properties: () => showDriveProperties(LOCAL, p.path, placeLabel(p)),
        look: { icon: { iconName: 'hard-drive' } },
      })),
    ...sdList.map((v) => ({
      key: `sd:${v.id}`,
      label: v.name,
      current: !activeSettings && current?.id === SD + v.id,
      open: () => openAt(SD + v.id),
      openTab: () => openAt(SD + v.id, '', 'tab'),
      openTabStay: () => openAt(SD + v.id, '', 'tabStay'),
      openWindow: () => openAt(SD + v.id, '', 'window'),
      properties: () => showDriveProperties(SD + v.id, '', v.name),
      look: { icon: { iconName: 'hard-drive' } },
    })),
    ...saved.list.map((p): NavEntry => ({
      key: `net:${p.id}`,
      label: p.name,
      title: p.url,
      current: !activeSettings && current?.id === p.id,
      broken: broken(p.id),
      open: () => openAt(p.id),
      openTab: () => openAt(p.id, '', 'tab'),
      openTabStay: () => openAt(p.id, '', 'tabStay'),
      openWindow: () => openAt(p.id, '', 'window'),
      edit: p.id === disnansId ? undefined : () => void openDialog(p),
      look: p.id === disnansId ? { icon: { iconName: 'pinohub-logo' }, color: hueColor(SHARE_HUE) } : { icon: { iconName: 'folder-sync' } },
    })),
  ]);

  /** 左の欄の「ゴミ箱」の行（デスクトップだけ。Android は、一覧のいちばん上のフォルダから開く） */
  const trashRow = $derived<NavEntry | undefined>(
    !localFs || isAndroid()
      ? undefined
      : {
          key: 'trash',
          label: 'ゴミ箱',
          current: !activeSettings && current?.id === LOCAL && explorer !== null && (explorer.nav.dir === OS_TRASH_DIR || explorer.nav.dir.startsWith(`${OS_TRASH_DIR}/`)),
          open: () => openAt(LOCAL, OS_TRASH_DIR),
          openTab: () => openAt(LOCAL, OS_TRASH_DIR, 'tab'),
          openTabStay: () => openAt(LOCAL, OS_TRASH_DIR, 'tabStay'),
          openWindow: () => openAt(LOCAL, OS_TRASH_DIR, 'window'),
          look: { icon: { iconName: 'trash-2' } },
        },
  );

  /** ドライブ（このデバイスのドライブ・SD カード・ネットワークの場所）を、検索の候補にした一覧。同じフォルダのブックマークがあれば、そちらだけ出す。このデバイスのドライブには、パスを添える */
  const searchDrives = $derived<NavEntry[]>(
    driveEntries
      .filter((e) => !(e.key.startsWith('drive:') && bookmarks.find(LOCAL, e.key.slice('drive:'.length))))
      .map((e) => (e.key.startsWith('drive:') && e.title === undefined ? { ...e, title: localFs?.shownPath(e.key.slice('drive:'.length)) || undefined } : e))
      .map((e) => (e.key.startsWith('sd:') ? { ...e, title: sdFsOf.get(SD + e.key.slice('sd:'.length))?.shownPath('') } : e)),
  );
  const bookmarkSearchEntries = $derived<NavEntry[]>([...bookmarkEntries, ...searchDrives]);

  function seedBookmarks(): void {
    const initial = places.filter((p) => p.kind !== 'volume' && p.kind !== 'root').map((p) => ({ place: LOCAL, dir: p.path, name: placeLabel(p) }));
    if (initial.length > 0) bookmarks.seed(initial);
  }

  // The search index of the place stays: it goes only with the address (`sync`) or the account (`saveDialog`)
  function dropCaches(id: string): void {
    davFsOf.delete(id);
    bufferOf.delete(id);
    sizeCacheOf.delete(id);
    const { [id]: _gone, ...rest } = known;
    known = rest;
    const { [id]: _ok, ...stillFailed } = authFailed;
    authFailed = stillFailed;
    const { [id]: _cert, ...stillUntrusted } = certIssue;
    certIssue = stillUntrusted;
  }

  /** A place from Pinohub whose server changed: made again where it is open (the tabs stay on it) */
  function rebuild(id: string): void {
    const open = tabs.flatMap((t) => {
      const b = t.bundles.get(id);
      return b ? [{ t, dir: b.explorer.nav.dir }] : [];
    });
    dropCaches(id);
    for (const { t, dir } of open) {
      t.bundles.delete(id);
      if (t.currentId !== id) continue;
      const b = bundleIn(t, id);
      if (!b) continue;
      b.explorer.nav.dir = dir;
      if (t.id === activeId) current = b;
    }
  }

  /** 置き場所の保存内容を変えたとき、作ってあった置き場所を捨てる（URL・名前が変わったので、作り直す） */
  function forget(id: string): void {
    dropCaches(id);
    // どのタブでも、その置き場所を捨てる。見ていたタブは、このデバイスへ戻す
    for (const t of tabs) {
      t.bundles.delete(id);
      if (t.currentId === id) {
        t.currentId = LOCAL;
        tabs = [...tabs];
        if (t.id === activeId) {
          const b = bundleIn(t, LOCAL);
          if (b) current = b;
        }
      }
    }
  }

  /** ネットワークの場所のダイアログを開く。編集するときは、保管している資格情報（パスワード・秘密鍵を含む）を先に読む（読めなくても開く） */
  async function openDialog(place?: DavPlace, focusPassword = false): Promise<void> {
    if (!place) {
      dialog = {};
      return;
    }
    if (place.id === disnansId && !focusPassword) return;
    const pin = await pinOf(place);
    try {
      dialog = { place, cred: (await creds.all([place.id]))[0] ?? null, focusPassword, pin };
    } catch (e) {
      dialog = { place, cred: null, credError: errorMessage(e), focusPassword, pin };
    }
  }

  async function pinOf(place: DavPlace): Promise<string | null> {
    try {
      const info = await pins.info(place.id);
      return info && info.base === place.url ? info.fingerprint : null;
    } catch {
      return null;
    }
  }

  async function openCert(place: DavPlace): Promise<void> {
    certDialog = { place, previous: await pinOf(place) };
  }

  async function trustCert(place: DavPlace, fingerprint: string): Promise<string | null> {
    try {
      await pins.set(place.id, place.url, fingerprint);
    } catch (e) {
      return errorMessage(e);
    }
    certDialog = null;
    reloadAfterPin(place.id);
    return null;
  }

  function reloadCert(place: DavPlace): void {
    certDialog = null;
    reloadAfterPin(place.id);
  }

  async function unpin(place: DavPlace): Promise<void> {
    dialog = null;
    try {
      await pins.clear(place.id);
    } catch (e) {
      host.toast(errorMessage(e), 'error');
      return;
    }
    reloadAfterPin(place.id);
  }

  function reloadAfterPin(id: string): void {
    networkIndex.forget(id);
    const { [id]: _cert, ...rest } = certIssue;
    certIssue = rest;
    for (const t of tabs) {
      const b = t.bundles.get(id);
      if (b) readAgain(b);
    }
  }

  function errorMessage(e: unknown): string {
    return e instanceof FsError && (e.code === 'keychain' || e.code === 'invalid') ? e.message : failureText(e);
  }

  async function saveDialog(name: string, url: string, cred: { user: string; password: string | null; key: string | null } | null, jumpIndex: boolean): Promise<string | null> {
    const editing = dialog?.place;
    const hadCred = dialog?.cred != null;
    if (editing && editing.url !== url.trim() && edits.unsentIn(editing.id)) {
      const ok = await host.confirm({
        title: '接続先を変えますか',
        body: 'この場所には未送信のファイルがあります。設定の「未送信のファイル」から保存できます。',
        okLabel: '変える',
      });
      if (!ok) return null;
    }
    const r = editing
      ? saved.update(editing.id, name, url, editing.id === disnansId ? editing.jumpIndex ?? null : jumpIndex ? null : false)
      : saved.add(name, url, jumpIndex);
    if (!r.ok) return r.reason;
    // With another address or account the index is of something else. While that is saved, the place is not searched
    if (!editing || editing.url !== r.place.url || dialog?.credError || !sameAccount(dialog?.cred ?? null, cred)) {
      networkSaving = r.place.id;
      networkIndex.forget(r.place.id);
    }
    // 接続先を変えたら、前の接続先への固定は使わない（残さない）
    if (editing && editing.url !== r.place.url) {
      await pins.clear(editing.id).catch(() => {});
      void forgetThumbnails(editing.id);
    }
    try {
      if (cred) await creds.set(r.place.id, r.place.url, cred.user, cred.password, cred.key);
      else if (hadCred) await creds.clear(r.place.id);
    } catch (e) {
      // 資格情報を保管できなかったので、置き場所の保存も元に戻す（認証のない置き場所に見えてしまわないように）
      if (editing) saved.update(editing.id, editing.name, editing.url, editing.jumpIndex ?? null);
      else saved.remove(r.place.id);
      return errorMessage(e);
    } finally {
      networkSaving = null;
    }
    dialog = null;
    if (editing) {
      const wasCurrent = current?.id === editing.id;
      forget(editing.id);
      if (wasCurrent) openDav(r.place);
    } else {
      openDav(r.place);
    }
    return null;
  }

  async function removeDialog(): Promise<void> {
    const p = dialog?.place;
    dialog = null;
    if (p) await removePlace(p);
  }

  /** 置き場所を一覧から外す（確認する。保管した認証情報・証明書の固定も消す）。Pinohub Share は固定のため外せない */
  async function removePlace(p: DavPlace): Promise<void> {
    if (p.id === disnansId) return;
    const ok = await host.confirm({
      title: `「${p.name}」を一覧から外しますか`,
      body: `アクセスはできなくなりますが、ファイルは残ります。${edits.unsentIn(p.id) ? '未送信のファイルは、設定の「未送信のファイル」から保存できます。' : ''}`,
      okLabel: '外す',
      danger: true,
    });
    if (!ok) return;
    saved.remove(p.id);
    bookmarks.removePlace(p.id);
    visits.removePlace(p.id);
    forget(p.id);
    void forgetThumbnails(p.id);
    // 保管した資格情報も消す（キーチェーンが使えなくても、外すこと自体は止めない）
    await creds.clear(p.id).catch(() => {});
    await pins.clear(p.id).catch(() => {});
  }

  /** What the "!" of a place says. The sentences for a certificate or a sign-in say by themselves that it did not connect */
  function broken(id: string): string | null {
    const st = known[id]?.explorer.index.state('');
    if (st?.kind !== 'error') return null;
    return certIssue[id] || authFailed[id] || st.message.startsWith('接続できません') ? st.message : `接続できません: ${st.message}`;
  }

  /** settings.jsonc was changed by another window or by hand (the new values are already applied) */
  function applyFileChange(changed: ReadonlySet<SettingsField>, before: Shown): void {
    if (changed.has('places')) {
      for (const old of before.places) {
        const next = saved.get(old.id);
        if (!next || next.url !== old.url || next.name !== old.name || next.jumpIndex !== old.jumpIndex) forget(old.id);
        if (!next || next.url !== old.url) void forgetThumbnails(old.id);
      }
      // The list from the file may hold Pinohub Share under another id (written before a reinstall)
      if (disnansId && !saved.get(disnansId) && pinohub) {
        followed = null;
        void followPinohub(pinohub).catch((e) => host.toast(failureText(e), 'error'));
      }
    }
    if (settings.showHidden !== before.showHidden) reloadListing();
  }

  function toggleHidden(): void {
    settings.showHidden = !settings.showHidden;
    reloadListing();
  }

  function reloadListing(): void {
    // 一覧のキャッシュは、隠しファイルを除いたもの。読み直す（フォルダのサイズは、数え直さない）
    if (!explorer) return;
    // 見ているフォルダ・親・カーソルのフォルダは、一覧を見せたまま読み直す（ちらつかせない。これで読み直すので、他のキャッシュは捨てる）
    const dir = explorer.nav.dir;
    const keep = [dir, parentOf(dir), ...(cursorEntry?.kind === 'dir' ? [cursorEntry.path] : [])];
    explorer.index.invalidateAll?.(keep);
    explorer.nav.reload(true);
  }

  function selectedDirs(): string[] {
    const ex = explorer;
    if (!ex || activeSettings) return [];
    const st = ex.index.state(ex.nav.dir);
    if (st?.kind !== 'ok') return [];
    return ex.selection.paths().filter((path) => {
      const e = st.entries.get(baseName(path));
      return e?.kind === 'dir' && e.path === path;
    });
  }

  async function copyPaths(): Promise<void> {
    const ex = explorer;
    const b = current;
    if (!ex || !b || activeSettings) return;
    const picked = ex.selection.paths();
    const list = picked.length > 0 ? picked : [ex.nav.dir];
    // What is copied is what is shown
    const text = list.map((p) => shownName(b.local ? b.local.shownPath(p) : p)).join('\n');
    if (await ex.host.clipboard.copyText(text)) host.toast(list.length === 1 ? 'パスをコピーしました' : `${list.length} 件のパスをコピーしました`);
    else host.toast('パスをコピーできませんでした', 'error');
  }

  /** 開いて編集したファイルを送れなかった・別の名前で保存したときに表示する */
  function tellEdit(notice: EditNotice): void {
    if (notice.kind === 'diverted') host.toastUntilClosed(`「${notice.name}」がサーバーで変わっていたため、「${notice.saved}」として保存しました`);
    else if (notice.kind === 'kept') host.toastUntilClosed(`「${notice.name}」を上書きする前の内容を「${notice.saved}」に残しました`);
    else host.toastUntilClosed(`「${notice.name}」を送れませんでした: ${failureText(toFsError(notice))}`, 'error');
  }

  /** 未送信のファイルがあれば、終えてよいかを聞く */
  async function quitApp(): Promise<void> {
    if (edits.waiting && !(await host.confirm({ title: '未送信のファイルがあります。終了しますか', body: '次に起動したときに送ります。', okLabel: '終了' }))) return;
    try {
      await exitApp();
    } catch (e) {
      host.toast(failureText(e), 'error');
    }
  }

  /** 行ったら true。一覧の操作（検索・コピー・矢印の移動など）は、ここではなく explorer-kit が受ける */
  function runCommand(id: CommandId): boolean {
    const at = tabs.findIndex((t) => t.id === activeId);
    const goto = (i: number): boolean => {
      if (tabs.length === 0) return false;
      activate(tabs[Math.max(0, Math.min(i, tabs.length - 1))].id);
      return true;
    };
    switch (id) {
      case 'tab.new':
        addTab();
        return true;
      case 'tab.duplicate':
        if (tabs.length === 0) return false;
        duplicateTab(activeId);
        return true;
      case 'tab.close':
        if (tabs.length === 0) return false;
        closeTab(activeId);
        return true;
      case 'tab.next':
        return tabs.length > 0 && goto(cycleIndex(at, tabs.length, 1));
      case 'tab.prev':
        return tabs.length > 0 && goto(cycleIndex(at, tabs.length, -1));
      case 'tab.last':
        return goto(tabs.length - 1);
      case 'tab.closeOthers':
        if (tabs.length < 2) return false;
        closeOthers(activeId);
        return true;
      case 'tab.moveLeft':
      case 'tab.moveRight': {
        const to = at + (id === 'tab.moveLeft' ? -1 : 1);
        if (at < 0 || to < 0 || to >= tabs.length) return false;
        moveTab(at, to);
        return true;
      }
      case 'bookmark.search':
        bookmarkSearchOpen = true;
        return true;
      case 'jump.search':
        jumpOpen = true;
        return true;
      case 'bookmark.moveUp':
      case 'bookmark.moveDown': {
        const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.bookmark : undefined;
        const key = focused ?? bookmarkEntries.find((b) => b.current)?.key;
        const from = bookmarkEntries.findIndex((b) => b.key === key);
        const to = from + (id === 'bookmark.moveUp' ? -1 : 1);
        if (from < 0 || to < 0 || to >= bookmarkEntries.length) return false;
        moveBookmark(bookmarkEntries[from].key, to);
        // 並べ替えで行が作り直されても、フォーカスを保つ
        if (focused) void tick().then(() => [...document.querySelectorAll<HTMLElement>('[data-bookmark]')].find((el) => el.dataset.bookmark === focused)?.focus());
        return true;
      }
      case 'app.settings':
        openSettings();
        return true;
      case 'app.commandPalette':
        commandPaletteOpen = !commandPaletteOpen;
        return true;
      case 'app.quit':
        void quitApp();
        return true;
      case 'app.devtools':
        if (!hasWindowControls()) return false;
        void openDevtools().catch((e) => host.toast(failureText(e), 'error'));
        return true;
      case 'nav.back':
        return host.back();
      case 'nav.forward':
        return !activeSettings && !!explorer?.nav.forward();
      case 'nav.up':
        if (activeSettings || !explorer) return false;
        explorer.nav.up();
        return true;
      case 'view.reload':
        if (!activeSettings) explorer?.nav.reload();
        return true;
      case 'view.toggleHidden':
        toggleHidden();
        return true;
      case 'view.showHidden':
        if (!settings.showHidden) toggleHidden();
        return true;
      case 'view.hideHidden':
        if (settings.showHidden) toggleHidden();
        return true;
      case 'file.copyPath':
        void copyPaths();
        return true;
      case 'file.openNewTab': {
        const dirs = selectedDirs();
        if (dirs.length === 0) return false;
        openFoldersInTabs(dirs, at + 1);
        return true;
      }
      case 'file.openNewTabFocus': {
        const dirs = selectedDirs();
        if (dirs.length === 0) return false;
        openFoldersInTabs(dirs, at + 1, true);
        return true;
      }
      case 'file.openNewWindow': {
        const dirs = selectedDirs();
        const here = current?.id;
        if (dirs.length === 0 || !here || !hasWindowControls()) return false;
        for (const dir of dirs) void openTabInNewWindow({ place: here, dir }).catch((e) => host.toast(`別のウィンドウで開けませんでした: ${failureText(e)}`, 'error'));
        return true;
      }
      default: {
        const n = /^tab\.goto(\d)$/.exec(id);
        if (n) return goto(Number(n[1]) - 1);
        const b = /^bookmark\.goto(\d)$/.exec(id);
        const entry = b ? bookmarkEntries[Number(b[1]) - 1] : undefined;
        if (!entry) return false;
        entry.open();
        return true;
      }
    }
  }

  function onKey(ev: KeyboardEvent): void {
    if (host.shell.lightbox !== null || hotkeys.recording || ev.defaultPrevented) return;
    const typing = ev.target instanceof Element && ev.target.closest('input, textarea, select, [contenteditable="true"]') !== null;
    if (typing && !(ev.ctrlKey || ev.altKey)) return;
    for (const c of APP_COMMANDS) {
      if (hotkeys.matches(ev, c.id) && runCommand(c.id)) {
        ev.preventDefault();
        return;
      }
    }
  }

  function onMouseUp(ev: MouseEvent): void {
    if (hotkeys.recording) return;
    for (const c of APP_COMMANDS) {
      if (hotkeys.matchesMouse(ev, c.id) && runCommand(c.id)) {
        ev.preventDefault();
        return;
      }
    }
  }

  // Android の狭い画面: 右へのスワイプで場所の欄を出し、左へのスワイプ（か、外側を押す・戻る）で閉じる
  /** スワイプとみなす横の距離（px）。縦より横が大きいときだけ */
  const NAV_SWIPE_PX = 56;
  const NAV_SWIPE_START_PX = 12;
  /** CSS の「場所の欄を、左から出す画面」の幅と同じ */
  const NARROW_QUERY = '(max-width: 767px)';
  const android = isAndroid();
  const sideViews = $derived(!android && !activeSettings && explorer !== null);

  const folderWatch = createFolderWatch(rustWatch((key) => folderWatch.changed(key)), rustUnnoticed);
  /** The folder whose contents the preview shows */
  let previewDir = $state<string | null>(null);
  // The folders on screen: the one open, and the ones the side views list
  $effect(() => {
    const b = current;
    const tab = activeId;
    const ex = b && !activeSettings ? b.explorer : null;
    const dirs: string[] = [];
    if (ex) {
      dirs.push(ex.nav.dir);
      if (sideViews && viewShown(settings.views, 'parents') && ex.nav.dir !== '') dirs.push(parentOf(ex.nav.dir));
      if (sideViews && viewShown(settings.views, 'preview') && previewDir !== null && previewDir !== ex.nav.dir) dirs.push(previewDir);
    }
    untrack(() =>
      folderWatch.show(
        dirs.map((dir): ShownFolder => {
          const key = `${tab}\n${b!.id}\n${dir}`;
          return { key, dir, index: ex!.index, item: watchItem(key, dir, b!), silent: tellsNothing(b!) };
        }),
      ),
    );
  });
  $effect(() => {
    const front = inFront;
    untrack(() => (front ? folderWatch.front() : folderWatch.hidden()));
  });
  const windowControls = hasWindowControls();
  let swipe: { x: number; y: number; scrolled: boolean; dir: 'h' | 'v' | null } | null = null;

  /** 指の下に、右へ動かすと横にスクロールするもの（左へ戻れる、横に長い一覧）があるか。あれば、スワイプはそちらの操作 */
  function scrollsBackLeft(target: EventTarget | null): boolean {
    for (let el = target instanceof Element ? target : null; el; el = el.parentElement) {
      if (el.scrollLeft > 0 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
    }
    return false;
  }

  function swipeStart(ev: TouchEvent): void {
    swipe = null;
    // デスクトップは、どんなに狭くても、場所の欄はいつも見える（引き出しにしない）
    // 設定の画面には、場所の欄が無い（開くと、暗い幕だけが残って、押すまで操作できなくなる）
    if (!android || activeSettings || ev.touches.length !== 1 || typeof window.matchMedia !== 'function' || !window.matchMedia(NARROW_QUERY).matches) return;
    if (document.querySelector('.file-explorer[data-touch-dragging]')) return;
    if (ev.target instanceof Element && ev.target.closest('input, textarea, dialog, [role="dialog"], [role="menu"], .menu-backdrop')) return;
    // 横の位置は、触れたときに見る（指に付いて一覧が左端まで戻ったあとに見ると、戻すだけのスワイプで欄が開く）
    swipe = { x: ev.touches[0].clientX, y: ev.touches[0].clientY, scrolled: scrollsBackLeft(ev.target), dir: null };
  }

  function swipeMove(ev: TouchEvent): void {
    // 一覧の長押しからのなぞり（範囲の選択・ドラッグ）は、スワイプにしない
    if (!swipe || ev.touches.length !== 1) return;
    if (ev.defaultPrevented || document.querySelector('.file-explorer[data-touch-dragging]')) {
      swipe = null;
      return;
    }
    const dx = ev.touches[0].clientX - swipe.x;
    const dy = ev.touches[0].clientY - swipe.y;
    if (swipe.dir === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < NAV_SWIPE_START_PX) return;
      swipe.dir = Math.abs(dx) > Math.abs(dy) * 1.5 ? 'h' : 'v';
    }
    if (swipe.dir === 'v' || Math.abs(dx) < NAV_SWIPE_PX) return;
    if (dx > 0 && !navOpen && !swipe.scrolled) navOpen = true;
    else if (dx < 0 && navOpen) navOpen = false;
    swipe = null;
  }

  function swipeEnd(): void {
    swipe = null;
  }

  // 場所の欄は上のバーの下から出る（幕も同じ）。タブや上のバーを押したら、欄は閉じる。
  // 閉じるのは、押したボタンが動いたあと（「戻る」は欄を閉じるだけにする。先に閉じると、前のフォルダへ戻る）
  function closeNavFromBars(ev: MouseEvent): void {
    if (navOpen && ev.target instanceof Element && ev.target.closest('.tabbar, .file-explorer-bar')) setTimeout(() => (navOpen = false));
  }
</script>

<svelte:window onfocus={() => folderWatch.front()} onkeydown={onKey} onmouseup={onMouseUp} ontouchstart={swipeStart} ontouchmove={swipeMove} ontouchend={swipeEnd} ontouchcancel={swipeEnd} />
<svelte:document onvisibilitychange={() => (inFront = document.visibilityState !== 'hidden')} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="app" class:app-android={android} inert={host.shell.lightbox !== null} onclickcapture={closeNavFromBars}>
  {#if failed}
    <p class="status-line status-line-error start-error" role="alert">起動できませんでした: {failed}</p>
  {:else if current && explorer}
    <TabBar
      tabs={tabItems}
      {activeId}
      onselect={activate}
      onclose={closeTab}
      onadd={() => addTab()}
      onduplicate={duplicateTab}
      onmove={moveTab}
      oncloseothers={closeOthers}
      ondropfolders={openFoldersInTabs}
      ondetach={(id, at) => void detachTab(id, at)}
      {windowControls}
    />

    <div class="body" class:body-headed={!activeSettings}>
      <!-- 設定のタブは場所を選ぶ必要が無いので、場所の欄（と、狭い画面の幕）は出さない -->
      {#if !activeSettings && (android ? settings.views.swipe === 'places' : viewShown(settings.views, 'places'))}
      <!-- svelte-ignore a11y_no_static_element_interactions, a11y_click_events_have_key_events -->
      <div class="nav-scrim" class:nav-scrim-open={navOpen} onclick={() => (navOpen = false)}></div>
      <!-- 場所や「バージョン情報」を押したら、狭い画面では場所の欄を閉じる（押しは、各ボタンの処理のあとでここへ届く）。並び替えボタンは閉じない -->
      <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <nav class="places scroll" class:places-open={navOpen} aria-label="場所" style:width="{placesWidth}px" onclick={(ev) => { if (!(ev.target instanceof Element && ev.target.closest('.places-sort, .place-row-sorting'))) navOpen = false; }}>
        <PlacesNav
          bookmarks={bookmarkEntries}
          drives={driveEntries}
          trash={trashRow}
          canWindow={windowControls}
          canAddBookmark={canAddBookmark}
          onaddbookmark={addBookmarkHere}
          onaddnetwork={() => void openDialog()}
          ondropdirs={(paths) => addBookmarks(paths)}
          onmovebookmark={moveBookmark}
          onmoveinto={moveIntoBookmark}
          onjump={android ? () => (jumpOpen = true) : undefined}
        />
        <button class="about-row" type="button" onclick={needAllFiles ? showPermissions : openSettings}>
          <Settings size={14} />
          <span class="about-name">Fixplor{updater.supported && updater.version ? ` v${updater.version}` : ''}</span>
          {#if needAllFiles}
            <span class="update-dot alert-dot" role="img" aria-label="権限"></span>
          {:else if updater.supported && showUpdateBadge(updater.state)}
            <span class="update-dot" role="img" aria-label={UPDATE_BADGE_LABEL}></span>
          {/if}
        </button>
      </nav>
      <!-- フォーカスできる separator は、操作できる部品 -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
      <div
        class="places-resizer"
        class:places-resizer-active={resizing}
        role="separator"
        aria-orientation="vertical"
        aria-label="ブックマークビューの幅"
        aria-valuemin={PLACES_MIN}
        aria-valuemax={PLACES_MAX}
        aria-valuenow={placesWidth}
        tabindex="0"
        onpointerdown={startResize}
        onkeydown={resizeKey}
      ></div>
      {/if}
      {#if sideViews && explorer && viewShown(settings.views, 'parents')}
        <SidePane label="親フォルダ" storageKey="fixplor.parentsWidth" side="left" min={140} max={480} initial={200}>
          {#key explorer}<ParentView {explorer} entryStyle={(e) => ruleStyle(current?.id, e)} />{/key}
        </SidePane>
      {/if}
      <main class="main" class:main-side={sideViews}>
        <!-- 設定のタブがあるあいだは、他のタブを見ていても作ったままにする（戻ったとき、ホットキーの画面・開いた節・検索の文字が続きから見える） -->
        {#if hasSettingsTab}
          <div class="settings-host" style:display={activeSettings ? 'flex' : 'none'}>
            <SettingsView {updater} {permissionsRequested} onpermissionsshown={() => (permissionsRequested = false)} onpermissionschange={() => { void checkAllFiles(); void permissionWatch?.refresh(); }} notify={(text, kind, action) => host.toast(text, kind, action)} confirm={(options) => host.confirm(options)} active={activeSettings} addBack={(run) => host.addBack(run)} index={indexFs ? { fs: indexFs } : undefined} network={{ onadd: () => void openDialog(), onedit: (p) => void openDialog(p), onremove: (p) => void removePlace(p), onopen: (p) => openAt(p.id, '', 'tab'), isFixed: (p) => p.id === disnansId }} />
          </div>
        {/if}
        {#if !activeSettings}
        {#key current}
          {#snippet pinohubState()}
            {#if cover && !pinohubQuiet}<ConnectionState view={cover} onaction={() => void startPinohub()} />{/if}
          {/snippet}
          <FileExplorer bind:this={explorerView} {explorer} cover={cover ? pinohubState : undefined} keepHistory keymap={hotkeys.keymap} columnWidths={settings.columns} oncolumnwidths={(w) => (settings.columns = w)} menuLayout={settings.menus} entryStyle={(e) => ruleStyle(current?.id, e)} oncursor={(e) => (cursorEntry = e)} bannerExplainsError={needAllFiles || (!!current && (!!certIssue[current.id] || !!authFailed[current.id]))}>
            {#snippet statusBanner()}
              {#if needAllFiles}
                <div class="file-explorer-status file-explorer-error auth-banner" role="alert">
                  <p class="auth-banner-text">「すべてのファイルへのアクセス」の許可が必要です</p>
                  <div class="banner-actions"><Button variant="primary" busy={fixingAllFiles} onclick={() => void fixAllFilesNow()}>許可</Button></div>
                </div>
              {/if}
              {#if current && certIssue[current.id] && saved.get(current.id)}
                {@const issue = certIssue[current.id]}
                {@const place = saved.get(current.id)!}
                <!-- SFTP は証明書ではなく、サーバーのホスト鍵を確認する -->
                {@const subject = place.url.startsWith('sftp:') ? 'ホスト鍵' : '証明書'}
                <div class="file-explorer-status file-explorer-error auth-banner cert-banner" role="alert">
                  <p class="auth-banner-text">
                    {issue === 'cert_changed'
                      ? `サーバーの${subject}が変わりました。サーバーの管理者に問い合わせてください。`
                      : issue === 'cert_expired'
                        ? `サーバーの${subject}が期限切れです。サーバーの管理者に問い合わせてください。`
                        : `このサーバーの${subject}をまだ信頼していないため、接続していません。`}
                  </p>
                  <div class="banner-actions">
                    {#if issue === 'cert_changed'}<Button onclick={() => void unpin(place)}>信頼を解除</Button>{/if}
                    <Button onclick={() => void openCert(place)}>{issue === 'cert_changed' ? `新しい${subject}を表示` : `${subject}を表示`}</Button>
                  </div>
                </div>
              {/if}
              {#if current && authFailed[current.id] && saved.get(current.id)}
                {@const place = saved.get(current.id)!}
                <div class="file-explorer-status file-explorer-error auth-banner" role="alert">
                  <p class="auth-banner-text">
                    {place.url.startsWith('smb://')
                      ? '認証できませんでした。ユーザー名とパスワードを確認するか、ゲストで開く場合はユーザー名を削除してください。'
                      : '認証できませんでした。ユーザー名とパスワードを確認してください。'}
                  </p>
                  <div class="banner-actions"><Button onclick={() => void openDialog(place, true)}>認証情報を入れ直す</Button></div>
                </div>
              {/if}
            {/snippet}
            {#snippet headerItem(id)}
              {#if id === 'back'}
                <IconButton label="戻る" {@attach tooltip('戻る')} disabled={!host.canBack} onclick={() => host.back()}><ArrowLeft size={16} /></IconButton>
              {:else if id === 'forward'}
                <IconButton label="進む" {@attach tooltip('進む')} disabled={explorer.nav.future.length === 0} onclick={() => explorer?.nav.forward()}><ArrowRight size={16} /></IconButton>
              {:else if id === 'up'}
                <IconButton label="上のフォルダへ" {@attach tooltip('上のフォルダへ')} disabled={explorer.nav.dir === ''} onclick={() => explorer?.nav.up()}><ArrowUp size={16} /></IconButton>
              {:else if id === 'hidden'}
                <IconButton label="隠しファイルを表示" {@attach tooltip('隠しファイルを表示')} active={settings.showHidden} aria-pressed={settings.showHidden} onclick={() => toggleHidden()}><Eye size={18} /></IconButton>
              {/if}
            {/snippet}
            {#snippet entryMenu(e, close)}
              {#if e.kind === 'dir' && !e.trash}
                {@const mark = bookmarks.find(current?.id ?? '', e.path)}
                {#if mark}
                  <MenuItem icon={BookmarkX} onclick={() => { close(); bookmarks.remove(mark.id); }}>ブックマークから削除</MenuItem>
                {:else}
                  <MenuItem icon={BookmarkIcon} onclick={() => { close(); addBookmarks([e.path]); }}>ブックマークに追加</MenuItem>
                {/if}
              {/if}
            {/snippet}
            {#snippet menu(id, close)}
              {#if id === 'back'}
                <MenuItem icon={ArrowLeft} disabled={!host.canBack} onclick={() => { close(); host.back(); }}>戻る</MenuItem>
              {:else if id === 'forward'}
                <MenuItem icon={ArrowRight} disabled={explorer.nav.future.length === 0} onclick={() => { close(); explorer?.nav.forward(); }}>進む</MenuItem>
              {:else if id === 'up'}
                <MenuItem icon={ArrowUp} disabled={explorer.nav.dir === ''} onclick={() => { close(); explorer?.nav.up(); }}>上のフォルダへ</MenuItem>
              {:else if id === 'hidden'}
                <MenuItem icon={Eye} onclick={() => { close(); toggleHidden(); }}>隠しファイルを表示{#if settings.showHidden}<Check size={14} />{/if}</MenuItem>
              {/if}
            {/snippet}
          </FileExplorer>
        {/key}
        {/if}
      </main>
      {#if sideViews && explorer && viewShown(settings.views, 'preview')}
        <SidePane label="プレビュー" storageKey="fixplor.previewWidth" side="right" min={200} max={900} initial={320}>
          {#key explorer}<PreviewPane {explorer} entry={cursorEntry} entryStyle={(e) => ruleStyle(current?.id, e)} active={host.shell.lightbox === null} onlist={(dir) => (previewDir = dir)} />{/key}
        </SidePane>
      {/if}
    </div>
  {/if}
</div>

<DropHint />
<Toasts toasts={host.shell.toasts} dismiss={(id) => host.dismiss(id)} />
<ConfirmDialog request={host.shell.confirmReq} />
<Lightbox {host} open={(req) => current?.open(req) ?? Promise.resolve()} />
{#if driveProperties}
  <FileProperties explorer={driveProperties.explorer} entry={driveProperties.entry} onclose={() => (driveProperties = null)} />
{/if}
{#if dialog}
  <PlaceDialog place={dialog.place} saved={dialog.cred} savedError={dialog.credError} focusPassword={dialog.focusPassword} fixed={dialog.place?.id === disnansId} pin={dialog.pin} onunpin={dialog.place ? () => void unpin(dialog!.place!) : undefined} onsave={saveDialog} onremove={dialog.place ? () => void removeDialog() : undefined} onclose={() => (dialog = null)} />
{/if}

<style>
  /* ドラッグを止めているタブ・置き場所（少し待つと開く） */
  :global([data-spring-over]) {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
    background: var(--accent-soft);
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    /* 画面の上端・左右（Android のステータスバー・パンチホール・横の 3 ボタン）の安全域は、ここで 1 回だけ取る */
    padding-top: env(safe-area-inset-top);
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
    box-sizing: border-box;
  }
  /* 共有の部品の見出しの行（design-system の .top-bar・.page-headless）は、外枠の無い画面のために、自分でも上の安全域を足す。ここでは外枠が取っているので打ち消す。
     画面ごとに指定すると、部品から来る画面が漏れるので、共通のクラスで指定する。一覧の部品は上のバーの余白を自分で指定するので、それより強い指定も要る */
  .app :global(.top-bar),
  .app :global(.page-headless),
  .app :global(.file-explorer > .file-explorer-bar.top-bar) {
    padding-top: var(--space-4);
  }
  .start-error {
    padding: var(--space-6);
  }
  .body {
    display: flex;
    flex: 1;
    min-height: 0;
    position: relative;
    --head-height: calc(34px + var(--space-4) + var(--space-3) + 1px);
  }
  /* 上のバー（一覧の部品の header.top-bar）は、ウィンドウの横幅いっぱい。横の欄（ブックマーク・親フォルダ・プレビュー）は、その下から始まる。
     バーは部品の中に置いたまま、位置だけを外枠に合わせる（高さは、上の余白・ボタン・下の余白・線） */
  .body-headed {
    padding-top: var(--head-height);
  }
  /* 部品は自分を位置の基準にしているので、外す（バーの位置は .body が基準）。部品の中の他の絶対配置は、それぞれ近くに基準がある */
  .body-headed :global(.file-explorer) {
    position: static;
  }
  .body-headed :global(.file-explorer-bar.top-bar) {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: var(--head-height);
  }
  .places {
    display: flex;
    flex-direction: column;
    flex: none;
    padding: var(--space-3);
  }
  .places-resizer {
    flex: none;
    width: 5px;
    margin-inline: -2px;
    cursor: col-resize;
    background: linear-gradient(var(--border), var(--border)) center / 1px 100% no-repeat;
    touch-action: none;
    z-index: 1;
  }
  .places-resizer:hover,
  .places-resizer:focus-visible,
  .places-resizer-active {
    background: linear-gradient(var(--accent), var(--accent)) center / 2px 100% no-repeat;
    outline: none;
  }
  .places > :global(*) {
    flex: none;
  }
  .about-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    margin-top: auto;
    padding: var(--space-2) var(--space-3);
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    font-size: var(--fs-sm, 0.85em);
    text-align: left;
  }
  .update-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
  }
  .alert-dot {
    background: var(--danger);
  }
  .auth-banner {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-3);
  }
  .auth-banner-text {
    margin: 0;
  }
  .banner-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--space-2);
  }
  .main {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  /* 横のビュー（親フォルダ・プレビュー）を出しているときは、一覧の幅の下限を残す（横のビューのほうが先に縮む） */
  .main-side {
    min-width: 300px;
  }
  .nav-scrim {
    display: none;
  }
  .settings-host {
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  .about-name {
    flex: 1;
    text-align: left;
  }
  /* Android の狭い画面: 場所の欄は、左から出す引き出し。開いているあいだはこれがいちばん上で、残りは幕で暗くする。
     デスクトップは、どんなに狭くても、場所の欄はいつも見える */
  @media (max-width: 767px) {
    .app-android .places-resizer {
      display: none;
    }
    .app-android .places {
      position: absolute;
      top: var(--head-height);
      bottom: 0;
      left: calc(-1 * env(safe-area-inset-left, 0px));
      z-index: var(--z-drawer, 50);
      /* 幅を変えるつまみは無いので、決まった幅。画面の左の端と下の安全域は、自分で取る */
      width: min(280px, 85vw) !important;
      box-sizing: border-box;
      padding-top: var(--space-3);
      padding-bottom: calc(env(safe-area-inset-bottom) + var(--space-3));
      padding-left: calc(env(safe-area-inset-left) + var(--space-3));
      background: var(--bg);
      border-right: 1px solid var(--border);
      transform: translateX(-100%);
      visibility: hidden;
      transition: transform 0.2s ease, visibility 0s linear 0.2s;
    }
    .app-android .places-open {
      transform: none;
      visibility: visible;
      transition: transform 0.2s ease, visibility 0s;
    }
    .app-android .nav-scrim {
      display: block;
      position: absolute;
      top: var(--head-height);
      bottom: 0;
      left: calc(-1 * env(safe-area-inset-left, 0px));
      right: calc(-1 * env(safe-area-inset-right, 0px));
      z-index: calc(var(--z-drawer, 50) - 1);
      background: rgb(0 0 0 / 0.5);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
    }
    .app-android .nav-scrim-open {
      opacity: 1;
      pointer-events: auto;
    }
  }
  /* Android: 画面の角が丸いと、下端の行（件数）が角に隠れる。下の安全域と、左右に角の分の余白を取る（左右の安全域は .app が取っている） */
  .app-android :global(.file-explorer-footer) {
    padding-bottom: max(env(safe-area-inset-bottom), var(--space-3));
    padding-left: 1.75rem;
    padding-right: 1.75rem;
  }
  @media (max-width: 767px) and (prefers-reduced-motion: reduce) {
    .app-android .places,
    .app-android .nav-scrim {
      transition: none;
    }
  }
</style>
{#if bookmarkSearchOpen}
  <BookmarkSearch entries={bookmarkSearchEntries} canWindow={windowControls} onclose={() => (bookmarkSearchOpen = false)} />
{/if}
{#if jumpOpen}
  <BookmarkSearch
    entries={jumpEntries()}
    canWindow={windowControls}
    title="フォルダやファイルにジャンプ"
    dirsOnlyTitle="フォルダにジャンプ"
    search={jumpSearcher}
    available={jumpAvailable}
    typedSearch={jumpTypedSearch}
    onclose={() => (jumpOpen = false)}
  />
{/if}
{#if commandPaletteOpen}
  {@const appIds = new Set(APP_COMMANDS.map((c) => c.id))}
  {@const paletteActions: PaletteAction[] = [
    ...COMMANDS.filter((c) => c.id !== 'app.commandPalette' && (!android || !c.desktopOnly)).map((c) => ({
      id: c.id,
      name: c.name,
      group: c.group,
      keys: hotkeys.keys(c.id),
      run: () => {
        if (appIds.has(c.id)) runCommand(c.id);
        else explorerView?.runCommand?.(c.id as ExplorerHotkeyId);
      },
    })),
    ...VIEW_MODES.map((v) => ({
      id: `config.defaultView.${v}`,
      name: `既定の表示: ${VIEW_LABELS[v]}`,
      group: '表示',
      keys: [],
      run: () => { settings.defaultView = v; },
    })),
    {
      id: 'config.open',
      name: '開く',
      group: '設定ファイル',
      keys: [],
      run: () => void openConfigFile().catch((e) => host.toast(failureText(e), 'error')),
    },
    {
      id: 'config.reload',
      name: '再読み込み',
      group: '設定ファイル',
      keys: [],
      run: () => void reloadConfigFile().then((ok) => host.toast(ok ? '設定ファイルを再読み込みしました' : '設定ファイルがまだありません')).catch((e) => host.toast(failureText(e), 'error')),
    },
  ]}
  <CommandPalette actions={paletteActions} onclose={() => (commandPaletteOpen = false)} />
{/if}
{#if certDialog}
  <CertDialog place={certDialog.place} previous={certDialog.previous} probe={(base) => pins.probe(base)} ontrust={(fp) => trustCert(certDialog!.place, fp)} onreload={() => reloadCert(certDialog!.place)} onclose={() => (certDialog = null)} />
{/if}
