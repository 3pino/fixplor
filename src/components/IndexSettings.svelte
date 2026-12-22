<script lang="ts">
  import { onMount } from 'svelte';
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
  let status = $state.raw<{ building: boolean; count: number; updated: number; tookMs: number } | null>(null);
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
      if ((await fs.ntfsService.run(action)) === 'cancelled') ntfsMessage = 'キャンセルされました。何も変えていません。';
    } catch (e) {
      ntfsMessage = `操作できませんでした: ${e instanceof Error ? e.message : String(e)}`;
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

  const took = (ms: number): string => (ms < 1000 ? `${ms} ミリ秒` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);
  const when = (ms: number): string => (ms > 0 ? new Date(ms).toLocaleString() : 'まだ作っていません');
  const serviceKind = (s: NtfsServiceStatus): 'ok' | 'accent' | 'warn' => {
    if (s.state === 'stopped' || s.state === 'incompatible' || s.state === 'unavailable') return 'warn';
    return s.state === 'active' && !s.updateAvailable && s.building.length === 0 ? 'ok' : 'accent';
  };
  const serviceLabel = (s: NtfsServiceStatus): string => {
    const list: string[] = [];
    if (s.state === 'notInstalled') list.push('未インストールです');
    if (s.state === 'stopped') list.push('停止中です');
    if (s.state === 'starting') list.push('開始しています');
    if (s.state === 'unavailable') list.push('応答がありません');
    if (s.state === 'incompatible') list.push(s.updateAvailable ? 'この Fixplor では使えない古い版です' : 'この Fixplor では使えない新しい版です。Fixplor を更新してください');
    if (s.drives.length > 0) list.push(`使用中です（${s.drives.join('・')}）`);
    if (s.building.length > 0) list.push(`読み込み中です（${s.building.join('・')}）`);
    if (s.tooLarge.length > 0) list.push(`件数が多すぎるため対象外です（${s.tooLarge.join('・')}）`);
    if (list.length === 0) list.push('動作中ですが、対象のドライブがありません');
    if (s.updateAvailable) list.push('更新があります');
    return list.join('。');
  };
  /** 全部をサービスが受け持ち、こちらにはまだ何も無い */
  const unused = $derived((ntfs?.drives.length ?? 0) + (ntfs?.building.length ?? 0) > 0 && status?.count === 0 && !status.building);
</script>

<Section title="インデックス" class="index-settings">
  <p class="muted index-hint">ジャンプで使うこのデバイスのフォルダとファイルの一覧です。</p>
  {#if status && !unused}
    <StatusLine kind={status.building ? 'accent' : 'ok'} class="index-status">
      {#if status.building}作成中です（いまのインデックスは {status.count} 件）{:else}{ntfs?.drives.length ? 'サービスが使えないドライブ用: ' : ''}{status.count} 件（最後に作った時刻: {when(status.updated)}{#if status.tookMs > 0}、作成に {took(status.tookMs)}{/if}）{/if}
    </StatusLine>
  {/if}
  {#if ntfs}
    <div class="ntfs-service">
      <p class="field-label">NTFS インデックスサービス（任意）</p>
      <p class="muted index-hint">NTFS のドライブを、フォルダを走査せずに素早く探せるようにします。Windows のサービスとしてインストールされ、このデバイスの全員の Fixplor が使います。無くてもジャンプは使えます。</p>
      <StatusLine kind={serviceKind(ntfs)} class="ntfs-status">{serviceLabel(ntfs)}</StatusLine>
      {#if ntfsMessage}
        <p class="muted index-hint ntfs-message">{ntfsMessage}</p>
      {/if}
      <div class="index-actions">
        {#if ntfs.installerAvailable && ntfs.state === 'notInstalled'}
          <Button class="ntfs-install" disabled={ntfsBusy} onclick={() => void runService('install')}>サービスをインストール</Button>
        {:else if ntfs.installerAvailable && ntfs.updateAvailable}
          <Button class="ntfs-update" disabled={ntfsBusy} onclick={() => void runService('install')}>サービスを更新</Button>
        {/if}
        {#if ntfs.state === 'stopped'}
          <Button class="ntfs-start" disabled={ntfsBusy} onclick={() => void runService('start')}>サービスを開始</Button>
        {/if}
        {#if ntfs.state === 'unavailable'}
          <Button class="ntfs-retry" disabled={ntfsBusy} onclick={() => void refresh()}>もう一度確認</Button>
        {/if}
        {#if ntfs.revision > 0}
          <Button class="ntfs-uninstall" disabled={ntfsBusy} onclick={() => void runService('uninstall')}>サービスを削除</Button>
        {/if}
      </div>
      {#if ntfs.installerAvailable && (ntfs.state === 'notInstalled' || ntfs.updateAvailable)}
        <p class="muted index-hint ntfs-message">管理者の確認が出ます（署名していないので、発行元は「不明」です）。Fixplor 本体は、使っている人が書き換えられる場所にあります。他の人のアカウントで管理者のパスワードを入力するのは、その人を信頼できるときのみにしてください。</p>
      {/if}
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
