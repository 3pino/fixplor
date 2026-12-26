<script lang="ts">
  import { onMount } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import Copy from '@lucide/svelte/icons/copy';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import { bulkInstallCommand, checkDependency, DEPENDENCIES, installCommand, openLink, type Dependency, type DependencyStatus, type OsName } from '../lib/dependencies';

  // 設定の「依存」: インストールしておくと便利なコマンドの一覧。
  // 未インストールのものは、インストールコマンド（この OS 向け）をコピーできる。配布元（GitHub）へのリンクと、一括インストールコマンドもある。
  let { os }: { os: OsName } = $props();

  let status = $state<Record<string, DependencyStatus>>({});
  let copied = $state<string | null>(null);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let failed = $state<string | null>(null);

  async function check(): Promise<void> {
    status = Object.fromEntries(DEPENDENCIES.map((d) => [d.id, 'checking' as const]));
    await Promise.all(
      DEPENDENCIES.map(async (d) => {
        try {
          status[d.id] = { found: await checkDependency(d) };
        } catch {
          status[d.id] = 'error';
        }
      }),
    );
  }
  onMount(() => {
    void check();
    return () => clearTimeout(copyTimer);
  });

  const isMissing = (d: Dependency): boolean => {
    const s = status[d.id];
    return typeof s === 'object' && s.found === null;
  };
  const missing = $derived(DEPENDENCIES.filter(isMissing));
  const bulk = $derived(bulkInstallCommand(missing, os));
  const checking = $derived(Object.values(status).some((s) => s === 'checking'));

  async function copy(id: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      failed = null;
      copied = id;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = null), 1000);
    } catch {
      failed = 'コピーできませんでした';
    }
  }
  async function open(url: string): Promise<void> {
    try {
      await openLink(url);
      failed = null;
    } catch {
      failed = 'ページを開けませんでした';
    }
  }
</script>

<Section title="インストールしておくと便利なコマンド" class="deps-list">
  {#each DEPENDENCIES as d (d.id)}
    {@const s = status[d.id]}
    {@const cmd = installCommand(d, os)}
    <div class="dep" data-dependency={d.id}>
      <SettingRow name={d.name} class="dep-row">
        {#snippet control()}
          <span class="dep-status" class:dep-status-ok={typeof s === 'object' && s.found !== null} class:dep-status-missing={isMissing(d)}>
            {#if s === undefined || s === 'checking'}
              <Loader size={14} label="確認中" />
            {:else if s === 'error'}
              確認できませんでした
            {:else if s.found}
              <Check size={14} />インストール済み{s.found.version ? `（${s.found.version}）` : ''}
            {:else}
              <CircleAlert size={14} />未インストール
            {/if}
          </span>
          <IconButton class="dep-link" label={`${d.name}の配布元（GitHub）を開く`} title="GitHub を開く" onclick={() => void open(d.github)}><ExternalLink size={16} /></IconButton>
        {/snippet}
      </SettingRow>
      {#if cmd}
        <div class="dep-install">
          <code class="selectable dep-command scroll-x">{cmd}</code>
          <IconButton class="dep-copy {copied === d.id ? 'dep-copy-done' : ''}" label={`${d.name}のインストールコマンドをコピー`} title={copied === d.id ? 'コピーしました' : 'コマンドをコピー'} onclick={() => void copy(d.id, cmd)}>
            {#if copied === d.id}<Check size={16} />{:else}<Copy size={16} />{/if}
          </IconButton>
        </div>
      {:else}
        <p class="muted dep-none">この OS 向けのインストール方法は、配布元のページを見てください。</p>
      {/if}
    </div>
  {/each}
</Section>

<Section title="一括インストール" class="deps-bulk">
  {#if bulk}
    <div class="dep-install">
      <code class="selectable dep-command dep-bulk-command scroll-x">{bulk}</code>
      <IconButton class="dep-bulk-copy {copied === '' ? 'dep-copy-done' : ''}" label="一括インストールコマンドをコピー" title={copied === '' ? 'コピーしました' : 'コマンドをコピー'} onclick={() => void copy('', bulk)}>
        {#if copied === ''}<Check size={16} />{:else}<Copy size={16} />{/if}
      </IconButton>
    </div>
  {:else if checking}
    <Loader label="確認中" />
  {:else}
    <StatusLine kind="ok">すべてインストール済み</StatusLine>
  {/if}
  <div class="dep-actions">
    <Button class="dep-recheck" disabled={checking} icon={RefreshCw} onclick={() => void check()}>もう一度確認</Button>
  </div>
  {#if failed}<StatusLine kind="error">{failed}</StatusLine>{/if}
</Section>

<style>
  .dep {
    padding-bottom: var(--space-3);
  }
  .dep-status {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--fs-sm);
    color: var(--text-muted);
  }
  .dep-status-ok {
    color: var(--accent);
  }
  .dep-status-missing {
    color: var(--danger);
  }
  .dep-install {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-top: var(--space-1);
  }
  .dep-command {
    flex: 1;
    min-width: 0;
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: var(--fs-sm);
    white-space: nowrap;
  }
  .dep-install :global(.dep-copy-done),
  .dep-install :global(.dep-copy-done:hover) {
    color: var(--success);
  }
  .dep-none {
    margin: var(--space-1) 0 0;
    font-size: var(--fs-sm);
  }
  .dep-actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
