<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import type { LocalFs, NtfsService, NtfsServiceStatus } from '../lib/fs/local';
  import { cleanIgnore, indexIgnore } from '../lib/indexIgnore.svelte';

  // 設定の「インデックス」: 「ジャンプ」の、ディスク全体のインデックスに入れないもの（1 行に 1 つ）と、インデックスの状態。
  // 保存すると、インデックスをすぐ裏で作り直す。「初期値に戻す」は、書き換えを破棄して、既定の一覧にする（保存は、押すまでしない）。
  // Windows では、NTFS 索引サービス（任意）の様子と操作も出す。
  let { fs }: { fs: Pick<LocalFs, 'dirIndexStatus' | 'dirIndexDefaults' | 'dirIndexConfigure' | 'ntfsService'> } = $props();

  let defaults = $state.raw<string[]>([]);
  /** 編集中の文字（保存済みの一覧、無ければ既定） */
  let text = $state('');
  let status = $state.raw<{ building: boolean; count: number } | null>(null);
  let ntfs = $state.raw<NtfsServiceStatus | null>(null);
  let ntfsBusy = $state(false);
  let ntfsMessage = $state('');
  let loaded = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let gone = false;

  const saved = $derived(indexIgnore.custom ?? defaults);
  const edited = $derived(cleanIgnore(text.split('\n')));
  const changed = $derived(edited.join('\n') !== saved.join('\n'));
  const isDefault = $derived(edited.join('\n') === defaults.join('\n'));

  // When another window or an edit of settings.jsonc changes the list, follow it unless the text was edited here
  let shown: string | null = null;
  $effect(() => {
    if (!loaded) return;
    const next = saved.join('\n');
    untrack(() => {
      if (shown !== null && edited.join('\n') === shown) text = next;
      shown = next;
    });
  });

  async function refresh(): Promise<void> {
    try {
      status = await fs.dirIndexStatus();
    } catch {
      status = null;
    }
    try {
      ntfs = (await fs.ntfsService?.status()) ?? null;
    } catch {
      ntfs = null;
    }
    // 作っているあいだは、様子を見に来る
    clearTimeout(timer);
    if (gone) return;
    if (status?.building || ntfs?.state === 'starting' || ntfs?.building.length) timer = setTimeout(() => void refresh(), 2000);
  }

  async function runService(action: Parameters<NtfsService['run']>[0]): Promise<void> {
    if (ntfsBusy || !fs.ntfsService) return;
    ntfsBusy = true;
    ntfsMessage = '';
    try {
      await fs.ntfsService.run(action);
    } catch (e) {
      ntfsMessage = e instanceof Error ? e.message : String(e);
    } finally {
      ntfsBusy = false;
      await refresh();
    }
  }

  onMount(() => {
    void (async () => {
      try {
        defaults = await fs.dirIndexDefaults();
      } catch {
        defaults = [];
      }
      text = (indexIgnore.custom ?? defaults).join('\n');
      loaded = true;
      await refresh();
    })();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  });

  /** 保存して、インデックスを作り直す（既定と同じなら、保存は「既定」に戻す） */
  async function apply(): Promise<void> {
    const list = edited;
    indexIgnore.set(list.join('\n') === defaults.join('\n') ? null : list);
    text = list.join('\n');
    await fs.dirIndexConfigure(list, true);
    await refresh();
  }

  /** 作り直すだけ（一覧は変えない） */
  async function rebuild(): Promise<void> {
    await fs.dirIndexConfigure(saved, true);
    await refresh();
  }

  function reset(): void {
    text = defaults.join('\n');
  }

  const serviceKind = (s: NtfsServiceStatus): 'ok' | 'accent' | 'warn' => {
    if (s.state === 'stopped' || s.state === 'incompatible' || s.state === 'unavailable') return 'warn';
    return s.state === 'active' && !s.updateAvailable && s.building.length === 0 ? 'ok' : 'accent';
  };
  /** 状態の短い名詞。空なら出さない（動いていて、受け持つドライブが無い） */
  const serviceLabel = (s: NtfsServiceStatus): string => {
    switch (s.state) {
      case 'notInstalled':
        return '未インストール';
      case 'stopped':
        return '停止中';
      case 'starting':
        return '開始中';
      case 'unavailable':
        return '応答なし';
      case 'incompatible':
        return s.updateAvailable ? '更新が必要' : 'Fixplor の更新が必要';
      case 'active':
        return s.building.length > 0 ? '作成中' : s.drives.length > 0 ? '使用中' : '';
    }
  };
  /** The service is starting or building its index (the states the line reads as in progress) */
  const serviceBusy = (s: NtfsServiceStatus): boolean => s.state === 'starting' || (s.state === 'active' && s.building.length > 0);
  /** 全部をサービスが受け持ち、こちらにはまだ何も無い */
  const unused = $derived((ntfs?.drives.length ?? 0) + (ntfs?.building.length ?? 0) > 0 && status?.count === 0 && !status.building);
</script>

<Section title="インデックス" class="index-settings">
  <p class="muted index-hint">ジャンプで使うこのデバイスのフォルダとファイルの一覧です。</p>
  {#if status && !unused}
    <StatusLine kind={status.building ? 'accent' : 'ok'} busy={status.building} class="index-status">
      {status.building ? '作成中' : `${status.count} 件`}
    </StatusLine>
  {/if}
  {#if ntfs}
    <div class="ntfs-service">
      <p class="field-label">NTFS インデックスサービス</p>
      <p class="muted index-hint">ジャンプの検索を速くします</p>
      {#if serviceLabel(ntfs)}
        <StatusLine kind={serviceKind(ntfs)} busy={serviceBusy(ntfs)} class="ntfs-status">{serviceLabel(ntfs)}</StatusLine>
      {/if}
      {#if ntfsMessage}
        <p class="muted index-hint ntfs-message">{ntfsMessage}</p>
      {/if}
      <div class="index-actions">
        {#if ntfs.installerAvailable && ntfs.state === 'notInstalled'}
          <Button class="ntfs-install" disabled={ntfsBusy} onclick={() => void runService('install')}>インストール</Button>
        {:else if ntfs.installerAvailable && ntfs.updateAvailable}
          <Button class="ntfs-update" disabled={ntfsBusy} onclick={() => void runService('install')}>更新</Button>
        {/if}
        {#if ntfs.state === 'stopped'}
          <Button class="ntfs-start" disabled={ntfsBusy} onclick={() => void runService('start')}>開始</Button>
        {/if}
        {#if ntfs.state === 'unavailable'}
          <Button class="ntfs-retry" disabled={ntfsBusy} onclick={() => void refresh()}>再確認</Button>
        {/if}
        {#if ntfs.revision > 0}
          <Button class="ntfs-uninstall" disabled={ntfsBusy} onclick={() => void runService('uninstall')}>削除</Button>
        {/if}
      </div>
    </div>
  {/if}
  <label class="field-label" for="index-ignore">入れないもの（1 行に 1 つ）</label>
  <p class="muted index-hint">名前かパスを書きます。<code>*</code> と <code>?</code> が使えます。パスは、その下も入れません。# で始まる行は無視します。</p>
  <textarea id="index-ignore" class="index-ignore" bind:value={text} disabled={!loaded} rows="10" autocapitalize="off" spellcheck="false"></textarea>
  <div class="index-actions">
    <Button class="index-reset" icon={RotateCcw} disabled={!loaded || isDefault} onclick={reset}>初期値に戻す</Button>
    <Button class="index-rebuild" icon={RefreshCw} disabled={!loaded || changed || status?.building} onclick={() => void rebuild()}>作り直す</Button>
    <Button class="index-apply" variant="primary" disabled={!loaded || !changed} onclick={() => void apply()}>保存して作り直す</Button>
  </div>
</Section>

<style>
  .index-hint {
    margin: 0 0 var(--space-2);
    font-size: var(--fs-sm);
  }
  .ntfs-service {
    margin: var(--space-3) 0;
  }
  .ntfs-message {
    margin-top: var(--space-2);
  }
  .index-ignore {
    width: 100%;
    box-sizing: border-box;
    font-family: var(--font-mono, monospace);
    font-size: var(--fs-base);
    resize: vertical;
    color: var(--text);
    background: var(--surface, transparent);
    border: 1px solid var(--border, currentColor);
    border-radius: var(--radius, 4px);
    padding: var(--space-2);
  }
  .index-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
