<script lang="ts">
  import Copy from '@lucide/svelte/icons/copy';
  import Download from '@lucide/svelte/icons/download';
  import Share2 from '@lucide/svelte/icons/share-2';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import { copyText } from '@3pino/app-kit-web/core/clipboard';
  import { exportDiagnostics, readDiagnostics } from '../lib/uiTrace';

  let { android, notify }: { android: boolean; notify?: (text: string, kind?: 'error') => void } = $props();
  let busy = $state(false);

  async function run(copy: boolean): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      if (copy) {
        if (!await copyText(await readDiagnostics())) throw new Error();
        notify?.('ログをコピーしました');
      } else {
        await exportDiagnostics();
        if (!android) notify?.('ログをダウンロードフォルダに保存しました');
      }
    } catch {
      notify?.(copy ? 'ログをコピーできませんでした' : android ? 'ログを共有できませんでした' : 'ログを保存できませんでした', 'error');
    } finally {
      busy = false;
    }
  }
</script>

<SettingRow name="診断ログ">
  {#snippet control()}
    <div class="diagnostics-actions">
      <Button variant="primary" disabled={busy} onclick={() => void run(false)}>
        {#if android}<Share2 size={15} />共有{:else}<Download size={15} />保存{/if}
      </Button>
      <Button disabled={busy} onclick={() => void run(true)}><Copy size={15} />コピー</Button>
    </div>
  {/snippet}
</SettingRow>

<style>
  .diagnostics-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
</style>
