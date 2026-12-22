<script lang="ts">
  import { onMount } from 'svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import type { LocalFs, NtfsServiceAction, NtfsServiceStatus } from '../lib/fs/local';
  import { cleanIgnore, indexIgnore } from '../lib/indexIgnore.svelte';

  // 設定の「インデックス」: 「ジャンプ」の、ディスク全体のインデックスに入れないもの（1 行に 1 つ）と、インデックスの状態。
  // 保存すると、インデックスをすぐ裏で作り直す。「初期値に戻す」は、書き換えを破棄して、既定の一覧にする（保存は、押すまでしない）。
  type IndexFs = Pick<LocalFs, 'dirIndexStatus' | 'dirIndexDefaults' | 'dirIndexConfigure'> &
    Partial<Pick<LocalFs, 'ntfsServiceStatus' | 'ntfsServiceInstall' | 'ntfsServiceStart' | 'ntfsServiceUninstall'>>;

  let { fs }: { fs: IndexFs } = $props();

  let defaults = $state.raw<string[]>([]);
  /** 編集中の文字（保存済みの一覧、無ければ既定） */
  let text = $state('');
  let status = $state.raw<{ building: boolean; count: number; updated: number; tookMs: number } | null>(null);
  let ntfs = $state.raw<NtfsServiceStatus | null>(null);
  let ntfsBusy = $state(false);
  let ntfsMessage = $state('');
  let loaded = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const saved = $derived(indexIgnore.custom ?? defaults);
  const edited = $derived(cleanIgnore(text.split('\n')));
  const changed = $derived(edited.join('\n') !== saved.join('\n'));
  const isDefault = $derived(edited.join('\n') === defaults.join('\n'));

  async function refresh(): Promise<void> {
    try {
      status = await fs.dirIndexStatus();
    } catch {
      status = null;
    }
    if (fs.ntfsServiceStatus) {
      try {
        ntfs = await fs.ntfsServiceStatus();
      } catch {
        ntfs = null;
      }
    }
    // 作っているあいだは、様子を見に来る
    clearTimeout(timer);
    if (status?.building) timer = setTimeout(() => void refresh(), 2000);
  }

  async function runNtfsAction(action: () => Promise<NtfsServiceAction>): Promise<void> {
    if (ntfsBusy) return;
    ntfsBusy = true;
    ntfsMessage = '';
    try {
      const outcome = await action();
      if (outcome === 'cancelled') {
        ntfsMessage = '管理者権限の確認がキャンセルされました。従来の方法で動作しています。';
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      ntfsMessage = `操作できませんでした: ${detail}`;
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
    return () => clearTimeout(timer);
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

  const took = (ms: number): string => (ms < 1000 ? `${ms} ミリ秒` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);
  const when = (ms: number): string => (ms > 0 ? new Date(ms).toLocaleString() : 'まだ作っていません');
  const ntfsKind = (s: NtfsServiceStatus): 'ok' | 'accent' | 'warn' => {
    if (s.state === 'active') return s.updateAvailable ? 'accent' : 'ok';
    return 'warn';
  };
  const ntfsLabel = (s: NtfsServiceStatus): string => {
    if (s.state === 'active') {
      const ver = s.version ? ` / v${s.version}` : '';
      const base = s.drives.length > 0 ? `利用中です（対象ドライブ: ${s.drives.join(', ')}${ver}）` : `初期化中です（v${s.version || '?'}）`;
      return s.updateAvailable ? `${base}。更新があります` : base;
    }
    if (s.state === 'stopped') return '停止中です（従来の方法で動作しています）';
    if (s.state === 'notInstalled') return '未インストールです（従来の方法で動作しています）';
    return '利用できません（従来の方法で動作しています）';
  };
</script>

<Section title="インデックス" class="index-settings">
  <p class="muted index-hint">ジャンプで使うこのデバイスのフォルダとファイルの一覧です。</p>
  {#if status}
    <StatusLine kind={status.building ? 'accent' : 'ok'} class="index-status">
      {#if status.building}作成中です（いまのインデックスは {status.count} 件）{:else}{status.count} 件（最後に作った時刻: {when(status.updated)}{#if status.tookMs > 0}、作成に {took(status.tookMs)}{/if}）{/if}
    </StatusLine>
  {/if}
  {#if ntfs}
    <div class="ntfs-service">
      <p class="field-label">NTFS インデックスサービス</p>
      <p class="muted index-hint">NTFS 管理表（MFT）と USN ジャーナルでジャンプの索引を高速化します。サービスのみ管理者権限で動作し、Fixplor 本体は通常権限のままです。管理者権限の確認を断っても、従来の方法で利用できます。</p>
      <StatusLine kind={ntfsKind(ntfs)} class="ntfs-status">{ntfsLabel(ntfs)}</StatusLine>
      {#if ntfsMessage}
        <p class="muted index-hint ntfs-message">{ntfsMessage}</p>
      {/if}
      <div class="index-actions">
        {#if ntfs.state === 'notInstalled' && ntfs.installerAvailable && fs.ntfsServiceInstall}
          <Button class="ntfs-install" variant="primary" disabled={ntfsBusy} onclick={() => void runNtfsAction(fs.ntfsServiceInstall!)}>サービスをインストール</Button>
        {/if}
        {#if ntfs.state === 'active' && ntfs.updateAvailable && ntfs.installerAvailable && fs.ntfsServiceInstall}
          <Button class="ntfs-update" variant="primary" disabled={ntfsBusy} onclick={() => void runNtfsAction(fs.ntfsServiceInstall!)}>サービスを更新</Button>
        {/if}
        {#if ntfs.state === 'stopped' && fs.ntfsServiceStart}
          <Button class="ntfs-start" variant="primary" disabled={ntfsBusy} onclick={() => void runNtfsAction(fs.ntfsServiceStart!)}>サービスを開始</Button>
        {/if}
        {#if ntfs.installed && fs.ntfsServiceUninstall}
          <Button class="ntfs-uninstall" disabled={ntfsBusy} onclick={() => void runNtfsAction(fs.ntfsServiceUninstall!)}>サービスを削除</Button>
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
