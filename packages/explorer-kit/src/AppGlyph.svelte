<script lang="ts">
  import { untrack } from 'svelte';
  import EntryGlyph from './EntryGlyph.svelte';
  import { appIconKey, cachedAppIcon, hasAppIcon, requestAppIcon } from './appIcons';
  import { watchNearScreen } from './nearScreen';
  import type { Explorer } from './explorer';
  import type { Entry, EntryStyle } from './types';

  // 項目のアイコン 1 つ。本体が「アプリのアイコン」を出すと言い、置き場所が読めて、ファイルにアイコンがあれば、そのアイコン。
  // それ以外と、読み終えるまでは、いつものアイコン（EntryGlyph）。読むのは、画面の近くにある間だけ。
  // `size` は、アプリのアイコンの大きさ。`fallbackSize` は、いつものアイコンの大きさ（省くと同じ）
  let {
    explorer,
    entry,
    look = null,
    kind,
    size,
    fallbackSize = size,
  }: { explorer: Explorer; entry: Entry; look?: EntryStyle | null; kind: string; size: number; fallbackSize?: number } = $props();

  // svelte-ignore state_referenced_locally
  const { api, host } = explorer;

  const key = $derived(api.appIcon && host.appIcons?.() && hasAppIcon(entry) ? appIconKey(entry) : null);
  let loaded = $state<{ key: string; url: string | null } | null>(null);
  const url = $derived(key === null ? null : loaded?.key === key ? loaded.url : (cachedAppIcon(api, key) ?? null));

  /** 読む前の行に置く、見えない目印（親の要素が、画面の近くに来たかを見る） */
  let mark = $state<HTMLElement>();
  $effect(() => {
    const wanted = key;
    const box = mark?.parentElement;
    if (wanted === null || !box || cachedAppIcon(api, wanted) !== undefined) return;
    const path = untrack(() => entry.path);
    let cancel: (() => void) | undefined;
    const tell = (u: string | null): void => void (loaded = { key: wanted, url: u });
    const ask = (): void => {
      cancel?.();
      const known = cachedAppIcon(api, wanted);
      if (known !== undefined) tell(known);
      else cancel = requestAppIcon(api, wanted, path, tell);
    };
    // IntersectionObserver が無いところ（試験）では、すべての行が画面の近くにある扱い
    if (typeof IntersectionObserver === 'undefined') {
      ask();
      return () => cancel?.();
    }
    const stop = watchNearScreen(box, (near) => (near ? ask() : cancel?.()));
    return () => {
      stop();
      cancel?.();
    };
  });
</script>

{#if url}
  <img class="entry-glyph-img entry-app-icon" src={url} alt="" width={size} height={size} draggable="false" />
{:else}
  <EntryGlyph {look} {kind} size={fallbackSize} />
  {#if key !== null}<span bind:this={mark} hidden></span>{/if}
{/if}

<style>
  img {
    object-fit: contain;
  }
</style>
