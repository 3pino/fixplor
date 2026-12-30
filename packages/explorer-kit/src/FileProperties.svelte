<script lang="ts">
  import { untrack } from 'svelte';
  import Copy from '@lucide/svelte/icons/copy';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import { formatFull, formatSize } from './format';
  import { kindLabel } from './listing';
  import { shownName } from './names';
  import { entryLabel, trashItemOf } from './trashFolder';
  import { urlReader } from '@3pino/viewer-kit-web/viewers/urlReader';
  import { detailKind, readDetails, type Detail } from './details';
  import type { Entry, EntryProps, Size } from './types';
  import type { Explorer } from './explorer';

  // 項目のプロパティ（読むだけ）。説明の文は出さず、項目名と値のみ。取れない項目は、項目ごと出さない。
  // すぐ分かるものを先に出し、時間のかかるもの（フォルダの中・詳細）は後から埋める。閉じると、数える・読むのをやめる。
  // 中身を勝手に読むのは、置き場所が「このデバイスのもの」と答えた（properties の remote が偽の）ファイルのみ。他はボタンを押したとき。
  // 名前とパスは押すとコピーする。ファイルには、本体の操作（host.fileAction。例: アプリの別の機能の呼び出し）を出せる。
  let { explorer, entry, entries, onclose }: { explorer: Explorer; entry: Entry; entries?: Entry[]; onclose: () => void } = $props();
  const fileAction = $derived(explorer.host.fileAction);
  /** 複数を選んで開いたとき（1 件なら null） */
  const many = $derived(entries && entries.length > 1 ? entries : null);
  const isFile = $derived(!many && entry.kind === 'file');
  /** 名前（ゴミ箱の直下の項目は元の名前。パスは別名のまま、元の場所を別に出す） */
  const label = $derived(entryLabel(entry));
  const trashed = $derived(many ? undefined : trashItemOf(entry));

  type Count = { kind: 'loading'; now?: Size } | { kind: 'ok'; result: Size } | { kind: 'error'; message: string };
  let count = $state<Count | null>(null);
  let info = $state.raw<EntryProps | null>(null);
  let details = $state.raw<Detail[]>([]);
  /** 詳細を読むボタンを出す */
  let canLoad = $state(false);
  type Hash = { kind: 'running'; done: number } | { kind: 'ok'; value: string } | null;
  let hash = $state.raw<Hash>(null);

  /** いま見ている項目の仕事。項目を替える・閉じると中止して、遅れて届いた結果は捨てる */
  let job = new AbortController();
  let hashJob: AbortController | null = null;

  const paths = $derived((many ?? [entry]).map((e) => e.path).join('\n'));
  /** 場所（複数のとき。同じフォルダの項目なので、1 件目の親） */
  const parent = $derived(entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/'))));

  async function loadCount(signal: AbortSignal): Promise<void> {
    const list = many ?? [entry];
    const api = explorer.api;
    count = { kind: 'loading' };
    const progress = (now: Size): void => {
      if (!signal.aborted) count = { kind: 'loading', now };
    };
    try {
      let result: Size;
      if (api.sizeLive) {
        result = await api.sizeLive(list.map((e) => e.path), { progress, signal });
      } else {
        result = { size: 0, files: 0, dirs: 0 };
        for (const e of list) {
          if (e.kind === 'dir') {
            const s = await api.size(e.path, signal);
            result = { size: result.size + s.size, files: result.files + s.files, dirs: result.dirs + s.dirs };
          } else result = { ...result, size: result.size + e.size, files: result.files + 1 };
          if (signal.aborted) return;
          if (list.length > 1) progress(result);
        }
      }
      if (signal.aborted) return;
      // 複数のときは、選んだフォルダ自身も数える
      if (list.length > 1) result = { ...result, dirs: result.dirs + list.filter((e) => e.kind === 'dir').length };
      count = { kind: 'ok', result };
    } catch (e) {
      if (!signal.aborted) count = { kind: 'error', message: explorer.host.errorText(e) };
    }
  }

  async function loadDetails(signal: AbortSignal, asked: boolean): Promise<void> {
    canLoad = false;
    try {
      const url = explorer.urls.readUrl(entry);
      let found: Detail[] = [];
      if (detailKind(entry.name) === 'pdf') {
        const info = await explorer.host.pdfInfo!(url, signal);
        found = [{ label: 'ページ数', value: String(info.pages) }, ...(info.title ? [{ label: '題名', value: info.title }] : [])];
      } else {
        found = await readDetails(entry.name, urlReader(url, entry.size, signal));
      }
      if (!signal.aborted) details = found;
    } catch (e) {
      // 勝手に読んだときは、項目を出さないだけ
      if (asked && !signal.aborted) explorer.host.toast(explorer.host.errorText(e), 'error');
    }
  }

  async function load(signal: AbortSignal): Promise<void> {
    const api = explorer.api;
    if (many) return loadCount(signal);
    // ゴミ箱の中は、置き場所の上のパスが実体と違うことがある
    const readable = !entry.trash;
    const dir = entry.kind === 'dir';
    // 置き場所の情報が無いときは、待たずに数え始める
    if (dir && !(api.properties && readable)) void loadCount(signal);
    let found: EntryProps | null = null;
    if (api.properties && readable) {
      found = await api.properties(entry.path).catch(() => null);
      if (signal.aborted) return;
      info = found;
      // ドライブの全体は、数えない（使用量を出す）
      if (dir && !found?.volume) void loadCount(signal);
    }
    const kind = detailKind(entry.name);
    if (dir || !readable || !kind || entry.size === 0 || (kind === 'pdf' && !explorer.host.pdfInfo)) return;
    if (found && !found.remote) void loadDetails(signal, false);
    else canLoad = true;
  }

  $effect(() => {
    void paths;
    job = new AbortController();
    const mine = job;
    untrack(() => {
      count = null;
      info = null;
      details = [];
      canLoad = false;
      hash = null;
      void load(mine.signal);
    });
    return () => {
      mine.abort();
      hashJob?.abort();
    };
  });

  async function startHash(): Promise<void> {
    const run = explorer.api.hash;
    if (!run) return;
    const mine = (hashJob = new AbortController());
    hash = { kind: 'running', done: 0 };
    try {
      const value = await run.call(explorer.api, entry.path, {
        progress: (done) => {
          if (!mine.signal.aborted) hash = { kind: 'running', done };
        },
        signal: mine.signal,
      });
      if (!mine.signal.aborted) hash = { kind: 'ok', value };
    } catch (e) {
      if (mine.signal.aborted) return;
      hash = null;
      explorer.host.toast(explorer.host.errorText(e), 'error');
    }
  }

  function stopHash(): void {
    hashJob?.abort();
    hash = null;
  }

  async function copy(text: string, what: string): Promise<void> {
    // What is copied is what is shown
    if (await explorer.host.clipboard.copyText(shownName(text))) explorer.host.toast(`${what}をコピーしました`);
    else explorer.host.toast(`${what}をコピーできませんでした`, 'error');
  }

  function runFileAction(): void {
    const action = fileAction;
    if (!action) return;
    onclose();
    action.run(entry, label);
  }

  const bytes = (n: number): string => `${formatSize(n)}（${n.toLocaleString('ja-JP')} バイト）`;
  const counts = (s: Size): string => `${s.files.toLocaleString('ja-JP')} ファイル・${s.dirs.toLocaleString('ja-JP')} フォルダ`;
  const attributes = $derived(
    [info?.readonly && '読み取り専用', (info?.hidden || (!many && entry.hidden)) && '隠しファイル', info?.system && 'システム'].filter(Boolean).join('・'),
  );
  const volume = $derived(info?.volume);
  const used = $derived(volume ? Math.max(0, volume.total - volume.free) : 0);
</script>

{#snippet copyable(text: string, what: string)}
  <dt>{what}</dt>
  <dd><button type="button" class="file-properties-copy" title="押すとコピー" onclick={() => void copy(text, what)}>{shownName(text)}<Copy size={12} /></button></dd>
{/snippet}

{#snippet row(name: string, value: string | undefined | null)}
  {#if value}
    <dt>{name}</dt>
    <dd>{value}</dd>
  {/if}
{/snippet}

<Modal title="プロパティ" {onclose} width={420}>
  <dl class="file-properties scroll">
    {#if many}
      {@render row('選択', `${many.length.toLocaleString('ja-JP')} 項目`)}
      {@const where = explorer.api.displayPath?.(parent) ?? explorer.api.fullPath?.(parent) ?? parent}
      {#if where}{@render copyable(where, '場所')}{/if}
    {:else}
      {@render copyable(label, '名前')}
      {@render copyable(explorer.api.displayPath?.(entry.path) ?? explorer.api.fullPath?.(entry.path) ?? info?.path ?? entry.path, 'パス')}
      {#if trashed}{@render copyable(trashed.original_text ?? explorer.api.fullPath?.(trashed.original_path) ?? trashed.original_path, '元の場所')}{/if}
      <dt>種類</dt>
      <dd>{kindLabel(entry, explorer.host.isImage)}{#if entry.mime} <span class="muted">（{entry.mime}）</span>{/if}</dd>
      {@render row('開くアプリ', info?.openWith)}
      {#if info?.linkTarget}{@render copyable(info.linkTarget, 'リンク先')}{/if}
    {/if}

    {#if isFile}
      {@render row('サイズ', bytes(entry.size))}
      {@render row('ディスク上', info?.sizeOnDisk === undefined ? null : bytes(info.sizeOnDisk))}
    {:else if count}
      <dt>サイズ</dt>
      <dd>
        {#if count.kind === 'ok'}
          {bytes(count.result.size)}
        {:else if count.kind === 'error'}
          <span class="file-properties-size-error">{count.message}</span>
          <button type="button" class="file-properties-retry" title="再試行" onclick={() => void loadCount(job.signal)}><RefreshCw size={12} /></button>
        {:else}
          <!-- One loader from the start to the end of the count: it does not wait and blink again at the first size -->
          {#if count.now}{bytes(count.now.size)}{/if}
          <Loader size={count.now ? 12 : 16} label="計算中" />
        {/if}
      </dd>
      {#if count.kind === 'ok'}
        {@render row('項目', counts(count.result))}
      {:else if count.kind === 'loading' && count.now}
        <dt>項目</dt>
        <dd>{counts(count.now)} <Loader size={12} label="" /></dd>
      {/if}
    {/if}

    {#if volume}
      <dt>使用量</dt>
      <dd>
        {bytes(used)}
        <span class="file-properties-bar" aria-hidden="true"><span style:width="{volume.total > 0 ? (used / volume.total) * 100 : 0}%"></span></span>
      </dd>
      {@render row('空き', bytes(volume.free))}
      {@render row('容量', bytes(volume.total))}
      {@render row('ファイルシステム', volume.fsType)}
    {/if}

    {#if !many}
      {@render row('更新日時', entry.modified > 0 ? formatFull(entry.modified) : null)}
      {@render row('作成日時', entry.created ? formatFull(entry.created) : null)}
      {@render row('アクセス日時', info?.accessed ? formatFull(info.accessed) : null)}
      {@render row('属性', attributes)}
      {@render row('所有者', info?.owner)}
      {@render row('グループ', info?.group)}
      {@render row('権限', info?.mode)}
      {#each details as d (d.label)}
        {@render row(d.label, d.value)}
      {/each}
      {#if isFile && explorer.api.hash && !entry.trash}
        <dt>SHA-256</dt>
        <dd>
          {#if hash === null}
            <button type="button" class="file-properties-action" onclick={() => void startHash()}>計算</button>
          {:else if hash.kind === 'running'}
            <span class="muted">{entry.size > 0 ? Math.min(100, Math.floor((hash.done / entry.size) * 100)) : 0}%</span>
            <button type="button" class="file-properties-action" onclick={stopHash}>中止</button>
          {:else}
            {@const value = hash.value}
            <button type="button" class="file-properties-copy" title="押すとコピー" onclick={() => void copy(value, 'SHA-256')}>{value}<Copy size={12} /></button>
          {/if}
        </dd>
      {/if}
    {/if}
  </dl>
  {#if canLoad || (isFile && fileAction)}
    <div class="modal-actions">
      {#if canLoad}
        <Button onclick={() => void loadDetails(job.signal, true)}>詳細を読み込む</Button>
      {/if}
      {#if isFile && fileAction}
        <Button icon={fileAction.icon} onclick={runFileAction}>{fileAction.label}</Button>
      {/if}
    </div>
  {/if}
</Modal>

<style>
  .file-properties {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--space-3) var(--space-4);
    margin: 0;
    font-size: var(--fs-sm);
    /* 項目が多いファイルは、ここだけを送る */
    max-height: 65vh;
  }
  .file-properties dt {
    color: var(--text-muted);
    user-select: none;
    -webkit-user-select: none;
  }
  .file-properties dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .file-properties-copy {
    display: inline;
    padding: 0;
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .file-properties-copy > :global(svg) {
    margin-left: var(--space-2);
    vertical-align: -1px;
    color: var(--text-muted);
  }
  .file-properties-bar {
    display: block;
    height: 6px;
    margin-top: var(--space-1);
    border-radius: 3px;
    background: color-mix(in srgb, var(--text-muted) 25%, transparent);
    overflow: hidden;
  }
  .file-properties-bar > span {
    display: block;
    height: 100%;
    background: var(--accent);
  }
  .file-properties-action {
    padding: 0;
    border: none;
    background: none;
    color: var(--accent);
    font: inherit;
    cursor: pointer;
  }
  .file-properties-size-error {
    color: var(--danger);
    font-size: var(--fs-xs);
  }
  .file-properties-retry {
    padding: 0;
    border: none;
    background: none;
    color: var(--text-muted);
    cursor: pointer;
    vertical-align: -2px;
    margin-left: var(--space-1);
  }
  .file-properties-retry:hover {
    color: var(--text);
  }
</style>
