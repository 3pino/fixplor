<script lang="ts">
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import Icon from '@3pino/ui-kit-web/Icon.svelte';
  import { tooltip } from '@3pino/ui-kit-web/tooltip';
  import { DEFAULT_ICON, iconName, searchIcons } from '../lib/ruleIcons';

  let { value, onpick }: { value: string | undefined; onpick: (name: string | undefined) => void } = $props();

  // アイコンは数が多いので、先頭のこの数まで出す（残りは件数を出す。絞り込むと出てくる）
  const MAX = 96;
  let open = $state(false);
  let query = $state('');
  const hits = $derived(open ? searchIcons(query) : []);
  const shown = $derived(hits.slice(0, MAX));
  const current = $derived(value === undefined ? undefined : iconName(value));

  function toggleOn(on: boolean): void {
    open = false;
    onpick(on ? DEFAULT_ICON : undefined);
  }
  function pick(name: string): void {
    onpick(name);
    open = false;
    query = '';
  }
</script>

<div class="icon-picker">
  <div class="icon-picker-line">
    <label class="icon-picker-on"><input type="checkbox" checked={value !== undefined} onchange={(ev) => toggleOn(ev.currentTarget.checked)} /> アイコンを設定する</label>
    {#if value !== undefined}
      <button type="button" class="icon-picker-sample" aria-expanded={open} aria-label={`アイコン: ${current}。押して変える`} onclick={() => (open = !open)}>
        <span class="icon-picker-glyph" aria-hidden="true">{#if current}<Icon icon={current} size={20} />{/if}</span>
        <span class="icon-picker-name">{current}</span>
      </button>
    {/if}
  </div>
  {#if open}
    <TextInput class="icon-picker-search" type="search" bind:value={query} placeholder="名前で絞り込み" aria-label="アイコンを絞り込む" autocomplete="off" spellcheck={false} />
    <div class="icon-picker-grid scroll" role="listbox" aria-label="アイコン">
      {#each shown as name (name)}
        <button type="button" class="icon-picker-item" class:icon-picker-item-on={name === value} role="option" aria-selected={name === value} aria-label={name} {@attach tooltip(name)} onclick={() => pick(name)}>
          <Icon icon={name} size={20} />
        </button>
      {:else}
        <p class="muted icon-picker-none">見つかりません</p>
      {/each}
      {#if hits.length > MAX}<p class="muted icon-picker-more">他 {hits.length - MAX} 件</p>{/if}
    </div>
  {/if}
</div>

<style>
  .icon-picker {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .icon-picker-line {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-4);
  }
  .icon-picker-on {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 11em;
  }
  .icon-picker-sample {
    display: inline-flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    cursor: pointer;
  }
  .icon-picker-sample:hover {
    background: var(--surface-2);
  }
  .icon-picker-glyph {
    display: inline-flex;
    min-width: 20px;
    min-height: 20px;
  }
  .icon-picker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(40px, 1fr));
    gap: var(--space-2);
    max-height: 220px;
    padding: var(--space-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-md, 6px);
  }
  .icon-picker-item {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 40px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    cursor: pointer;
  }
  .icon-picker-item:hover {
    background: var(--surface-2);
  }
  .icon-picker-item-on {
    border-color: var(--accent);
    background: var(--accent-soft);
  }
  .icon-picker-none,
  .icon-picker-more {
    grid-column: 1 / -1;
    margin: var(--space-3);
    text-align: center;
  }
</style>
