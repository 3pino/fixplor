<script lang="ts">
  import VideoViewer from '@3pino/viewer-kit-web/viewers/VideoViewer.svelte';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';
  import { playableVideo } from '../lib/media';

  // 共有の動画のビューアーに、このアプリの再生の URL の用意（Linux のネットワークの場所）をつなぐ
  let props: ViewerProps = $props();
</script>

<VideoViewer {...props} source={playableVideo} />
