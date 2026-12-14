<script lang="ts">
  import { decodeTextBytes } from '@3pino/explorer-kit';
  import type { ViewerProps } from '@3pino/viewer-kit-web/viewers/types';

  let { src, errorText }: ViewerProps = $props();

  const LIMIT_BYTES = 512 * 1024;
  let content = $state<string | null>(null);
  let truncated = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    const url = src;
    content = null;
    truncated = false;
    error = null;
    const ac = new AbortController();
    void (async () => {
      const res = await fetch(url, { signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (ac.signal.aborted) return;
      if (buf.byteLength > LIMIT_BYTES) {
        truncated = true;
        content = decodeTextBytes(buf.subarray(0, LIMIT_BYTES), true) ?? new TextDecoder().decode(buf.subarray(0, LIMIT_BYTES));
      } else {
        content = decodeTextBytes(buf) ?? new TextDecoder().decode(buf);
      }
    })().catch((e) => {
      if (!ac.signal.aborted) error = errorText ? errorText(e) : 'ファイルを読めませんでした';
    });
    return () => ac.abort();
  });
</script>

<div class="text-viewer scroll">
  {#if error}
    <p class="text-viewer-status" role="alert">{error}</p>
  {:else if content === null}
    <p class="text-viewer-status">読み込み中…</p>
  {:else}
    <pre class="text-viewer-pre">{content}</pre>
    {#if truncated}
      <p class="text-viewer-more">（先頭 512 KB まで表示しています）</p>
    {/if}
  {/if}
</div>

<style>
  .text-viewer {
    position: absolute;
    inset: calc(env(safe-area-inset-top) + 52px) 0 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: var(--space-4) var(--space-7) calc(env(safe-area-inset-bottom) + var(--space-7));
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .text-viewer-pre {
    width: min(900px, 100%);
    margin: 0;
    padding: var(--space-5);
    border-radius: var(--radius-sm);
    background: var(--surface, rgb(24 24 28 / 0.92));
    color: var(--text, #f4f4f6);
    border: 1px solid var(--border, rgb(255 255 255 / 0.14));
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: var(--fs-sm);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    box-sizing: border-box;
  }
  .text-viewer-status,
  .text-viewer-more {
    margin: var(--space-6) 0;
    color: var(--on-scrim);
    font-size: var(--fs-sm);
    text-align: center;
  }
</style>
