<script lang="ts">
  import { onMount } from 'svelte';
  import Download from '@lucide/svelte/icons/download';
  import Trash from '@lucide/svelte/icons/trash-2';
  import Upload from '@lucide/svelte/icons/upload';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import { tooltip } from '@3pino/ui-kit-web/tooltip';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import { shownName } from '@3pino/explorer-kit';
  import { edits, type Edits, type OldCopy, type Unsent } from '../lib/edits.svelte';
  import { toFsError } from '../lib/fs/call';
  import { failureText } from '../lib/host.svelte';

  // 開いて編集したファイルのうち送れていないものと、前の版で開いて残っているコピー。あるときだけ出す
  let {
    notify,
    confirm,
    store = edits,
  }: {
    notify: (text: string, kind?: 'info' | 'error') => void;
    confirm: (options: { title: string; body?: string; okLabel: string; danger?: boolean }) => Promise<boolean>;
    store?: Edits;
  } = $props();

  onMount(() => void store.readOld().catch(() => {}));

  const state = (item: Unsent): string => {
    if (item.sending) return '送信中';
    if (item.editing) return '編集中';
    return item.code ? failureText(toFsError({ code: item.code, message: item.message })) : '未送信';
  };
  const where = (item: Unsent): string => (item.broken ? '開いた場所が分かりません' : `${item.placeName}・${state(item)}`);

  async function run(work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (e) {
      notify(failureText(e), 'error');
    }
  }

  const send = (item: Unsent): Promise<void> => run(() => store.send(item));

  const save = (item: Unsent): Promise<void> => run(async () => notify(`ダウンロードに「${await store.save(item)}」を保存しました`));

  const discard = (item: Unsent): Promise<void> =>
    run(async () => {
      if (await confirm({ title: `「${item.name}」の未送信の変更を削除しますか`, body: 'ネットワークの場所のファイルは変わりません。', okLabel: '削除', danger: true })) await store.discard(item);
    });

  const saveOld = (copy: OldCopy): Promise<void> => run(async () => notify(`ダウンロードに「${await store.saveOld(copy)}」を保存しました`));

  const discardOld = (copy: OldCopy): Promise<void> =>
    run(async () => {
      if (await confirm({ title: `「${shownName(copy.name)}」を削除しますか`, okLabel: '削除', danger: true })) await store.discardOld(copy);
    });

  const date = (ms: number): string => new Date(ms).toLocaleString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
</script>

{#if store.items.length > 0}
  <Section title="未送信のファイル" class="edits-unsent">
    {#each store.items as item (`${item.id}\n${item.file}`)}
      <SettingRow name={item.name} description={where(item)}>
        {#snippet control()}
          {#if !item.broken && !item.sending}
            <IconButton label={`「${item.name}」を送る`} {@attach tooltip('送る')} onclick={() => void send(item)}><Upload size={16} /></IconButton>
          {/if}
          <IconButton label={`「${item.name}」をダウンロードに保存`} {@attach tooltip('ダウンロードに保存')} onclick={() => void save(item)}><Download size={16} /></IconButton>
          <IconButton label={`「${item.name}」の未送信の変更を削除`} {@attach tooltip('削除')} onclick={() => void discard(item)}><Trash size={16} /></IconButton>
        {/snippet}
      </SettingRow>
    {/each}
  </Section>
{/if}

{#if store.old.length > 0}
  <Section title="更新前に開いたファイル" class="edits-old">
    {#each store.old as copy (`${copy.id}\n${copy.name}`)}
      <SettingRow name={shownName(copy.name)} description={date(copy.modified)}>
        {#snippet control()}
          <IconButton label={`「${shownName(copy.name)}」をダウンロードに保存`} {@attach tooltip('ダウンロードに保存')} onclick={() => void saveOld(copy)}><Download size={16} /></IconButton>
          <IconButton label={`「${shownName(copy.name)}」を削除`} {@attach tooltip('削除')} onclick={() => void discardOld(copy)}><Trash size={16} /></IconButton>
        {/snippet}
      </SettingRow>
    {/each}
  </Section>
{/if}
