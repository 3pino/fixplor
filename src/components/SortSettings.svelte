<script lang="ts">
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import { settings, SORT_KEYS } from '../lib/settings.svelte';

  // 設定の「フォルダを先に並べる」: 並び替えの項目ごとに、フォルダをファイルより先に並べるか。決めていなければ、名前の順のときだけ先
  const LABEL = { name: '名前', kind: '種類', modified: '更新日時', created: '作成日時', size: 'サイズ' } as const;
</script>

<Section title="並び替えの項目" class="settings-folders-first">
  {#each SORT_KEYS as k (k)}
    <SettingRow name={LABEL[k]} class="settings-folders-first-row">
      {#snippet control()}
        <Toggle checked={settings.foldersFirst(k)} label={`${LABEL[k]}で並べるとき、フォルダを先に並べる`} onchange={(on) => settings.setFoldersFirst(k, on)} />
      {/snippet}
    </SettingRow>
  {/each}
</Section>
