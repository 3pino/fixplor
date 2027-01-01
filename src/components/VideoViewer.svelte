<script lang="ts">
  import VideoViewer from '@3pino/viewer-kit-web/viewers/VideoViewer.svelte';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';
  import { playableVideo } from '../lib/media';

  let props: ViewerProps = $props();
</script>

<VideoViewer {...props} source={playableVideo} />
