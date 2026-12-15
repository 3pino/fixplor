<script lang="ts">
  import Copy from '@lucide/svelte/icons/copy';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import { formatFull, formatSize } from './format';
  import { kindLabel } from './listing';
  import { entryLabel, trashItemOf } from './trashFolder';
  import type { Entry, Size } from './types';
  import type { Explorer } from './explorer';

  // 項目のプロパティ（読むだけ）。作成日時は出さない（更新日時だけ）。
  // 名前とパスは押すとコピーする。ファイルには、本体の操作（host.fileAction。例: アプリの別の機能の呼び出し）を出せる。
  // フォルダのサイズは非同期で取得する
  let { explorer, entry, onclose }: { explorer: Explorer; entry: Entry; onclose: () => void } = $props();
  const fileAction = $derived(explorer.host.fileAction);
  const isFile = $derived(entry.kind === 'file');
  /** 名前（ゴミ箱の直下の項目は元の名前。パスは別名のまま、元の場所を別に出す） */
  const label = $derived(entryLabel(entry));
  const trashed = $derived(trashItemOf(entry));

  // フォルダのサイズ（entry.kind === 'dir' のとき非同期で取得する）。
  // 単調な世代カウンタ（sizeGen）で A→B→A のような完了順逆転でもstale結果を捨てる。
  // entry 変更・unmount（$effect の cleanup）でも世代を進め、飛んでいるリクエストを失効させる。
  type FolderSizeState = { kind: 'loading' } | { kind: 'ok'; result: Size } | { kind: 'error'; message: string };
  let folderSize = $state<FolderSizeState | null>(null);
  /** 単調増加の世代カウンタ（reactive state ではない：世代の比較に使うだけ） */
  let sizeGen = 0;

  async function loadFolderSize(): Promise<void> {
    if (entry.kind !== 'dir') return;
    const myGen = ++sizeGen;
    folderSize = { kind: 'loading' };
    try {
      const result = await explorer.api.size(entry.path);
      if (myGen !== sizeGen) return; // entry 変更・unmount で世代が進んでいたら捨てる
      folderSize = { kind: 'ok', result };
    } catch (e) {
      if (myGen !== sizeGen) return;
      folderSize = { kind: 'error', message: explorer.host.errorText(e) };
    }
  }

  // entry が変わったら（別の項目を開いたとき）再取得する。cleanup（unmount・再実行）でも世代を進める
  $effect(() => {
    void entry.path;
    if (entry.kind === 'dir') void loadFolderSize();
    else { sizeGen++; folderSize = null; }
    // cleanup: entry 変更・unmount 時に世代を進め、飛んでいるリクエストを失効させる
    return () => { sizeGen++; };
  });

  async function copy(text: string, what: string): Promise<void> {
    if (await explorer.host.clipboard.copyText(text)) explorer.host.toast(`${what}をコピーしました`);
    else explorer.host.toast(`${what}をコピーできませんでした`, 'error');
  }

  function runFileAction(): void {
    const action = fileAction;
    if (!action) return;
    onclose();
    action.run(entry, label);
  }
</script>

<Modal title="プロパティ" {onclose} width={380}>
  <dl class="file-properties">
    <dt>名前</dt>
    <dd><button type="button" class="file-properties-copy" title="押すとコピー" onclick={() => void copy(label, '名前')}>{label}<Copy size={12} /></button></dd>
    <dt>パス</dt>
    <dd><button type="button" class="file-properties-copy file-properties-path" title="押すとコピー" onclick={() => void copy(entry.path, 'パス')}>{entry.path}<Copy size={12} /></button></dd>
    {#if trashed}
      <dt>元の場所</dt>
      <dd><button type="button" class="file-properties-copy file-properties-path" title="押すとコピー" onclick={() => void copy(trashed.original_path, '元の場所')}>{trashed.original_path}<Copy size={12} /></button></dd>
    {/if}
    <dt>種類</dt>
    <dd>{kindLabel(entry, explorer.host.isImage)}{#if entry.mime} <span class="muted">（{entry.mime}）</span>{/if}</dd>
    <dt>サイズ</dt>
    <dd>
      {#if isFile && fileAction}
        {formatSize(entry.size)}（{entry.size.toLocaleString('ja-JP')} バイト）
      {:else if folderSize === null || folderSize.kind === 'loading'}
        <span class="muted">計算中…</span>
      {:else if folderSize.kind === 'error'}
        <span class="file-properties-size-error">{folderSize.message}</span>
        <button type="button" class="file-properties-retry" title="再試行" onclick={() => void loadFolderSize()}><RefreshCw size={12} /></button>
      {:else}
        {formatSize(folderSize.result.size)}（{folderSize.result.size.toLocaleString('ja-JP')} バイト）・{folderSize.result.files} ファイル・{folderSize.result.dirs} フォルダ
      {/if}
    </dd>
    <dt>更新日時</dt>
    <dd>{entry.modified > 0 ? formatFull(entry.modified) : '—'}</dd>
    {#if entry.created}
      <dt>作成日時</dt>
      <dd>{formatFull(entry.created)}</dd>
    {/if}
  </dl>
  {#if isFile && fileAction}
    <div class="modal-actions">
      <Button icon={fileAction.icon} onclick={runFileAction}>{fileAction.label}</Button>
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
  }
  .file-properties dt {
    color: var(--text-muted);
    user-select: none;
    -webkit-user-select: none;
  }
  .file-properties dd {
    margin: 0;
    min-width: 0;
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
  .file-properties-path {
    overflow-wrap: anywhere;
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
