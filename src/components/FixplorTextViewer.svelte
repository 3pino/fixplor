<script lang="ts">
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import TextViewer from '@3pino/viewer-kit-web/viewers/TextViewer.svelte';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';

  // viewer-kit-web's text viewer still says in words that it is loading. The common loader is drawn in their place.
  // This file can go once the package draws a Loader itself (the rules below then match nothing)
  let props: ViewerProps = $props();
</script>

<TextViewer {...props} />
<!-- No name of its own: the viewer's words stay for a screen reader -->
<Loader center label="" class="fixplor-text-loading" />

<style>
  :global(.lightbox-slide .text-viewer-status:not([role='alert'])) {
    opacity: 0;
  }
  :global(.lightbox-slide > .loader.fixplor-text-loading) {
    position: absolute;
    inset: 0;
    color: var(--on-scrim);
    pointer-events: none;
  }
  /* Only while the viewer says that it is loading */
  :global(.lightbox-slide:not(:has(.text-viewer-status:not([role='alert']))) > .fixplor-text-loading) {
    display: none;
  }
</style>
