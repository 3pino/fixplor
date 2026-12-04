<script lang="ts">
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash from '@lucide/svelte/icons/trash-2';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import SortableList from '@3pino/ui-kit-web/SortableList.svelte';
  import StatusLine from '@3pino/ui-kit-web/StatusLine.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import type { Creds, CredSecret } from '../lib/fs/creds';
  import { FsError } from '../lib/fs/types';
  import { places as saved, type DavPlace } from '../lib/places.svelte';

  // 設定の「ネットワークの場所」: 追加した場所（WebDAV・SFTP・FTP・SMB）の一覧。並べ替え（左の場所の欄も、この順）・追加・直す・外すと、保管している認証情報の確認。
  // 認証情報（ユーザー名・パスワード・秘密鍵）は、このデバイスの設定フォルダに、暗号化せずに保存している。見える状態は一括で切り替える（既定は伏せ字）。
  // 追加・直す・外すは、アプリ本体のダイアログ・確認（onadd・onedit・onremove）を使う。保管のしなおしは rev が変わったら読み込む。
  let {
    creds,
    rev = 0,
    onadd,
    onedit,
    onremove,
    onopen,
  }: {
    creds: Pick<Creds, 'all'>;
    /** 認証情報が変わるたびに増える数（ダイアログで保存した・外したあと、読み込み直す） */
    rev?: number;
    onadd: () => void;
    onedit: (place: DavPlace) => void;
    onremove: (place: DavPlace) => void;
    /** 保存してあるフォルダ（この場所の接続先）を、新しいタブで開く */
    onopen?: (place: DavPlace) => void;
  } = $props();

  let secrets = $state.raw<Record<string, CredSecret>>({});
  let error = $state('');
  let reveal = $state(false);
  let seq = 0;

  async function load(ids: string[]): Promise<void> {
    const mine = ++seq;
    try {
      const all = ids.length === 0 ? [] : await creds.all(ids);
      if (mine !== seq) return;
      secrets = Object.fromEntries(all.map((s) => [s.place, s]));
      error = '';
    } catch (e) {
      if (mine !== seq) return;
      secrets = {};
      error = e instanceof FsError ? e.message : String(e);
    }
  }
  $effect(() => {
    void rev;
    const ids = saved.list.map((p) => p.id);
    void load(ids);
  });

  const MASK = '••••••••';
  const authLabel = (s: CredSecret | undefined): string => (s ? s.user : '認証なし');
</script>

<Section title="ネットワークの場所" class="network-settings">
  <p class="muted network-hint">追加した場所の並び（左の場所の欄もこの順）と、保管している認証情報を確かめられます。行をドラッグ（上下キーでも）で並べ替えます。</p>
  <StatusLine kind="warn">認証情報（パスワード・秘密鍵）は、このデバイスの設定フォルダの dav-creds.json に、暗号化せずに保存しています。</StatusLine>
  {#if error}<StatusLine kind="error">認証情報を読めません: {error}</StatusLine>{/if}
  <SettingRow name="パスワード・秘密鍵を表示" description="全部の場所について、まとめて切り替えます" class="network-reveal">
    {#snippet control()}
      <Toggle checked={reveal} label="パスワード・秘密鍵を表示" onchange={(on) => (reveal = on)} />
    {/snippet}
  </SettingRow>
  {#if saved.list.length === 0}
    <p class="muted network-empty">ネットワークの場所はまだありません。</p>
  {:else}
    <SortableList items={saved.list} getId={(p) => p.id} getLabel={(p) => p.name} onmove={(id, to) => saved.move(id, to)} class="network-list">
      {#snippet row(p)}
        {@const s = secrets[p.id]}
        <div class="network-item">
          <SettingRow name={p.name} description={p.url} class="network-row">
            {#snippet control()}
              {#if onopen}<IconButton class="network-open" label={`「${p.name}」を新しいタブで開く`} title="新しいタブで開く" onclick={() => onopen(p)}><ExternalLink size={16} /></IconButton>{/if}
              <IconButton class="network-edit" label={`「${p.name}」を編集`} title="編集" onclick={() => onedit(p)}><Pencil size={16} /></IconButton>
              <IconButton class="network-remove" label={`「${p.name}」を外す`} title="一覧から外す" onclick={() => onremove(p)}><Trash size={16} /></IconButton>
            {/snippet}
          </SettingRow>
          <dl class="network-cred selectable">
            <dt>ユーザー名</dt>
            <dd class="network-user">{authLabel(s)}</dd>
            {#if s}
              <dt>{s.key !== null ? 'パスフレーズ' : 'パスワード'}</dt>
              <dd class="network-password">{s.password === '' ? '（なし）' : reveal ? s.password : MASK}</dd>
              {#if s.key !== null}
                <dt>秘密鍵</dt>
                <dd class="network-key">{#if reveal}<pre>{s.key}</pre>{:else}{MASK}{/if}</dd>
              {/if}
            {/if}
          </dl>
        </div>
      {/snippet}
    </SortableList>
  {/if}
  <div class="network-actions">
    <Button class="network-add" icon={Plus} onclick={onadd}>場所を追加</Button>
  </div>
</Section>

<style>
  .network-hint {
    margin: 0 0 var(--space-2);
    font-size: var(--fs-sm);
  }
  .network-empty {
    margin: var(--space-3) 0;
  }
  .network-item {
    display: flex;
    flex-direction: column;
  }
  .network-cred {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 2px var(--space-3);
    margin: 0;
    padding: 0 var(--space-3) var(--space-2);
    font-size: var(--fs-sm);
  }
  .network-cred dt {
    color: var(--text-muted);
  }
  .network-cred dd {
    margin: 0;
    overflow-wrap: anywhere;
  }
  .network-key pre {
    margin: 0;
    max-height: 8em;
    overflow: auto;
    white-space: pre-wrap;
    font-size: var(--fs-xs, var(--fs-sm));
  }
  .network-actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
