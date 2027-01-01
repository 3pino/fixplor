<script lang="ts">
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash from '@lucide/svelte/icons/trash-2';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import { tooltip } from '@3pino/ui-kit-web/tooltip';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import Select from '@3pino/ui-kit-web/Select.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import SortableList from '@3pino/ui-kit-web/SortableList.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import { places as saved, type DavPlace } from '../lib/places.svelte';
  import { settings } from '../lib/settings.svelte';
  import type { NetworkRebuild } from '../lib/networkJumpIndex';

  const REBUILD_OPTIONS: { value: NetworkRebuild; label: string }[] = [
    { value: 'on', label: 'する' },
    { value: 'battery', label: '省電力時はしない' },
    { value: 'off', label: '常にしない' },
  ];

  let {
    onadd,
    onedit,
    onremove,
    onopen,
    isFixed,
  }: {
    onadd: () => void;
    onedit: (place: DavPlace) => void;
    onremove: (place: DavPlace) => void;
    /** 新しいタブで開く */
    onopen?: (place: DavPlace) => void;
    /** true の場所は、接続先の編集・削除をさせない */
    isFixed?: (place: DavPlace) => boolean;
  } = $props();
</script>

<Section title="ネットワークの場所" class="network-settings">
  <StatusLine kind="warn">パスワードと秘密鍵は、暗号化せずに保存されます。</StatusLine>
  <SettingRow name="インデックスの再作成" class="network-rebuild">
    {#snippet control()}
      <Select label="インデックスの再作成" value={settings.networkRebuild} options={REBUILD_OPTIONS} onchange={(v) => (settings.networkRebuild = v)} />
    {/snippet}
  </SettingRow>
  {#if saved.list.length > 0}
    <SortableList items={saved.list} getId={(p) => p.id} getLabel={(p) => p.name} onmove={(id, to) => saved.move(id, to)} class="network-list">
      {#snippet row(p)}
        {@const fixed = isFixed?.(p) ?? false}
        <SettingRow name={p.name} class="network-row">
          {#snippet control()}
            {#if onopen}<IconButton class="network-open" label={`「${p.name}」を新しいタブで開く`} {@attach tooltip('新しいタブで開く')} onclick={() => onopen(p)}><ExternalLink size={16} /></IconButton>{/if}
            {#if fixed}
              <label class="network-index">
                <input type="checkbox" checked={p.jumpIndex !== false} onchange={(e) => saved.update(p.id, p.name, p.url, e.currentTarget.checked)} />
                ジャンプの検索対象にする
              </label>
            {:else}
              <IconButton class="network-edit" label={`「${p.name}」を編集`} {@attach tooltip('編集')} onclick={() => onedit(p)}><Pencil size={16} /></IconButton>
              <IconButton class="network-remove" label={`「${p.name}」を外す`} {@attach tooltip('一覧から外す')} onclick={() => onremove(p)}><Trash size={16} /></IconButton>
            {/if}
          {/snippet}
        </SettingRow>
      {/snippet}
    </SortableList>
  {/if}
  <div class="network-actions">
    <Button class="network-add" icon={Plus} onclick={onadd}>場所を追加</Button>
  </div>
</Section>

<style>
  .network-index {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .network-actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
