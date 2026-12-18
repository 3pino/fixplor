<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';

  let { notify }: { notify?: (text: string, kind?: 'error') => void } = $props();
  let ready = $state(false);
  let enabled = $state(false);
  let saving = $state(false);
  const label = 'ログイン時に起動';

  onMount(() => {
    void invoke<boolean>('autostart_enabled').then((on) => {
      enabled = on;
      ready = true;
    }).catch(() => {});
  });

  async function setEnabled(on: boolean): Promise<void> {
    saving = true;
    try {
      await invoke('set_autostart', { enabled: on });
    } catch {
      enabled = !on;
      notify?.('自動起動を変更できませんでした', 'error');
    } finally {
      saving = false;
    }
  }
</script>

{#if ready}
  <SettingRow name={label}>
    {#snippet control()}
      <Toggle {label} bind:checked={enabled} disabled={saving} onchange={setEnabled} />
    {/snippet}
  </SettingRow>
{/if}
