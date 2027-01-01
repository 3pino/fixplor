<script lang="ts">
  import type { Snippet } from 'svelte';
  import { watchNearScreen } from './nearScreen';

  // While it is read, the <img> takes no room but stays rendered (`loading="lazy"` needs that; an absolute or
  // see-through box per tile would cost paint time in a large folder).
  // The icon is drawn only on a tile near the screen that is still not loaded after a moment: an image the WebView already
  // has, or reads at once, never shows it, and a folder of many images does not draw an icon for each.
  // The checkerboard of `alpha` and `dark` is drawn by the parent
  let {
    src,
    otherSrc = null,
    alpha = false,
    dark = false,
    onload,
    onerror,
    fallback,
  }: {
    src: string;
    /** Read instead when `src` cannot be */
    otherSrc?: string | null;
    alpha?: boolean;
    dark?: boolean;
    onload: (img: HTMLImageElement) => void;
    onerror: () => void;
    fallback: Snippet;
  } = $props();

  let failed = $state<string | null>(null);
  const shown = $derived(otherSrc && failed === src ? otherSrc : src);

  const LATE_MS = 100;

  let el = $state<HTMLImageElement>();
  // Kept when `src` changes: the WebView shows the old picture until the new one is read
  let loaded = $state(false);
  let late = $state(false);

  $effect(() => {
    const target = el;
    if (!target || loaded || late) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      timer = setTimeout(() => (late = true), LATE_MS);
    };
    // Where IntersectionObserver is missing (tests), every tile counts as near the screen
    if (typeof IntersectionObserver === 'undefined') {
      wait();
      return () => clearTimeout(timer);
    }
    const stop = watchNearScreen(target, (near) => {
      clearTimeout(timer);
      if (near) wait();
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  });
</script>

<img
  bind:this={el}
  class:image-thumb-pending={!loaded}
  class:file-explorer-img-alpha={alpha}
  class:file-explorer-alpha-dark={alpha && dark}
  src={shown}
  alt=""
  loading="lazy"
  decoding="async"
  draggable="false"
  onload={(ev) => {
    onload(ev.currentTarget as HTMLImageElement);
    loaded = true;
  }}
  onerror={() => {
    if (otherSrc && shown !== otherSrc) {
      failed = src;
      return;
    }
    loaded = false;
    onerror();
  }}
/>
{#if !loaded && late}
  {@render fallback()}
{/if}

<style>
  img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  img.file-explorer-img-alpha {
    width: auto;
    height: auto;
    max-width: 100%;
    max-height: 100%;
  }
  img.image-thumb-pending {
    width: 0;
    height: 0;
  }
</style>
