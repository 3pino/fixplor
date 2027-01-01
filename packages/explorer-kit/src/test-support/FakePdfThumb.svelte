<script lang="ts">
  let { url, key }: { url: string; key: string } = $props();
</script>

<span class="pdf-thumb" data-url={url} data-key={key}></span>
