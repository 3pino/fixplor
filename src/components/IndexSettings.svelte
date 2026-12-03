<script lang="ts">
  import { onMount } from 'svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import type { LocalFs } from '../lib/fs/local';
  import { cleanIgnore, indexIgnore } from '../lib/indexIgnore.svelte';

  // 設定の「フォルダの索引」: 「フォルダへジャンプ」の、ディスク全体の索引に入れないもの（1 行に 1 つ）と、索引の様子。
  // 保存すると、索引をすぐ裏で作り直す。「初期値に戻す」は、書き換えを破棄して、既定の一覧にする（保存は、押すまでしない）。
  let { fs }: { fs: Pick<LocalFs, 'dirIndexStatus' | 'dirIndexDefaults' | 'dirIndexConfigure'> } = $props();

  let defaults = $state.raw<string[]>([]);
  /** 編集中の文字（保存済みの一覧、無ければ既定） */
  let text = $state('');
  let status = $state.raw<{ building: boolean; count: number; updated: number } | null>(null);
  let loaded = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const saved = $derived(indexIgnore.custom ?? defaults);
  const edited = $derived(cleanIgnore(text.split('\n')));
  const changed = $derived(edited.join('\n') !== saved.join('\n'));
  const isDefault = $derived(edited.join('\n') === defaults.join('\n'));

  async function refresh(): Promise<void> {
    try {
      status = await fs.dirIndexStatus();
    } catch {
      status = null;
    }
    // 作っているあいだは、様子を見に来る
    clearTimeout(timer);
    if (status?.building) timer = setTimeout(() => void refresh(), 2000);
  }

  onMount(() => {
    void (async () => {
      try {
        defaults = await fs.dirIndexDefaults();
      } catch {
        defaults = [];
      }
      text = (indexIgnore.custom ?? defaults).join('\n');
      loaded = true;
      await refresh();
    })();
    return () => clearTimeout(timer);
  });

  /** 保存して、索引を作り直す（既定と同じなら、保存は「既定」に戻す） */
  async function apply(): Promise<void> {
    const list = edited;
    indexIgnore.set(list.join('\n') === defaults.join('\n') ? null : list);
    text = list.join('\n');
    await fs.dirIndexConfigure(list, true);
    await refresh();
  }

  /** 作り直すだけ（一覧は変えない） */
  async function rebuild(): Promise<void> {
    await fs.dirIndexConfigure(saved, true);
    await refresh();
  }

  function reset(): void {
    text = defaults.join('\n');
  }

  const when = (ms: number): string => (ms > 0 ? new Date(ms).toLocaleString() : 'まだ作っていません');
</script>

<Section title="フォルダの索引" class="index-settings">
  <p class="muted index-hint">「フォルダへジャンプ」（Ctrl+J）で、まだ開いたことのないフォルダも探せるように、この端末のドライブ全体のフォルダの名前を集めています（ファイルは集めません）。起動の少し後に裏で作り、そのあいだは動作を邪魔しないように、ゆっくり読みます。</p>
  {#if status}
    <StatusLine kind={status.building ? 'accent' : 'ok'} class="index-status">
      {#if status.building}作成中です（いまの索引は {status.count} 件）{:else}{status.count} 件（最後に作った時刻: {when(status.updated)}）{/if}
    </StatusLine>
  {/if}
  <label class="field-label" for="index-ignore">入れないもの（1 行に 1 つ）</label>
  <p class="muted index-hint">名前（`*`・`?` が使えます。例: <code>node_modules</code>、<code>.*</code> は「.」で始まるもの、<code>build-*</code>）か、パス（<code>/</code> か <code>\</code> を含むもの。例: <code>/srv/cache</code>、<code>?:\Windows</code>）を書きます。パスは、そのフォルダとその下を入れません。# で始まる行は無視します。シンボリックリンクと、ネットワーク・仮想のマウント先は、ここに書かなくても入れません。</p>
  <textarea id="index-ignore" class="index-ignore" bind:value={text} disabled={!loaded} rows="10" autocapitalize="off" spellcheck="false"></textarea>
  <div class="index-actions">
    <Button class="index-reset" icon={RotateCcw} disabled={!loaded || isDefault} onclick={reset}>初期値に戻す</Button>
    <Button class="index-rebuild" icon={RefreshCw} disabled={!loaded || changed || status?.building} onclick={() => void rebuild()}>作り直す</Button>
    <Button class="index-apply" variant="primary" disabled={!loaded || !changed} onclick={() => void apply()}>保存して作り直す</Button>
  </div>
</Section>

<style>
  .index-hint {
    margin: 0 0 var(--space-2);
    font-size: var(--fs-sm);
  }
  .index-ignore {
    width: 100%;
    box-sizing: border-box;
    font-family: var(--font-mono, monospace);
    font-size: var(--fs-base);
    resize: vertical;
    color: var(--text);
    background: var(--surface, transparent);
    border: 1px solid var(--border, currentColor);
    border-radius: var(--radius, 4px);
    padding: var(--space-2);
  }
  .index-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
