<script lang="ts">
  import type { Snippet } from 'svelte';
  import { videoThumb } from './videoThumb';

  // A video's thumbnail in the icon view (see videoThumb.ts). It is asked for when the tile comes near the screen,
  // and given up when the tile leaves before its turn. Until it is made, and when none can be, the icon (`fallback`).
  // With a small play mark, which tells it from a picture
  let { url, key, size, remote = false, fallback }: { url: string; key: string; size: number; remote?: boolean; fallback: Snippet } = $props();

  let el = $state<HTMLSpanElement>();
  let src = $state<string | null>(null);

  $effect(() => {
    const target = el;
    const u = url;
    const k = key;
    const n = size;
    const far = remote;
    src = null;
    // Not made where IntersectionObserver is missing (tests)
    if (!target || typeof IntersectionObserver === 'undefined') return;
    let ctl: AbortController | null = null;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[entries.length - 1].isIntersecting) {
          ctl?.abort();
          ctl = null;
          return;
        }
        if (ctl) return;
        ctl = new AbortController();
        // The same size as the PDF thumbnails: the tile (about 240 px) at the screen's density (up to 2x)
        const px = Math.round(240 * Math.min(2, window.devicePixelRatio || 1));
        videoThumb(u, k, n, px, ctl.signal, far).then(
          (made) => {
            src = made;
            io.disconnect();
          },
          () => {},
        );
      },
      { rootMargin: '200px' },
    );
    io.observe(target);
    return () => {
      ctl?.abort();
      io.disconnect();
    };
  });
</script>

<span bind:this={el} class="video-thumb">
  {#if src}
    <img {src} alt="" decoding="async" draggable="false" />
    <!-- Drawn with CSS: the drag card and the icon size are taken from the first img or svg of a tile -->
    <span class="video-thumb-play" aria-hidden="true"></span>
  {:else}
    {@render fallback()}
  {/if}
</span>

<style>
  /* A box as large as the tile (to see whether it is on screen). The picture is shown whole, like an image */
  .video-thumb {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
  }
  .video-thumb img {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  /* In the middle, so that it is on the picture whatever its shape. Readable on bright and black frames */
  .video-thumb-play {
    position: absolute;
    inset: 0;
    box-sizing: border-box;
    width: 24px;
    height: 24px;
    margin: auto;
    border: 1px solid rgb(255 255 255 / 0.8);
    border-radius: 50%;
    background: rgb(0 0 0 / 0.55);
    pointer-events: none;
  }
  .video-thumb-play::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    border-style: solid;
    border-width: 5px 0 5px 8px;
    border-color: transparent transparent transparent #fff;
    transform: translate(-35%, -50%);
  }
</style>
