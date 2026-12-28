<script lang="ts">
  import Eye from '@lucide/svelte/icons/eye';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Select from '@3pino/ui-kit-web/Select.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import { formatFingerprint } from '../lib/fs/pins';
  import { checkUrl, type DavPlace } from '../lib/places.svelte';

  // ネットワークの置き場所（WebDAV・SFTP・FTP・SMB）を追加・編集するダイアログ。URL の頭（プロトコル）は選び、名前・認証（ユーザー名・パスワード。SFTP は秘密鍵も）を入れる。
  // パスワード・秘密鍵は、fixplor 独自の保管先（設定フォルダのファイル。暗号化しない）に保管している。編集するときは、保管してある値を入れて開く。目のボタンで、見える・伏せるを切り替える。
  // onsave は、保存できなければ理由の文を返す（できたら null）。onremove があるのは、編集するときだけ。
  let {
    place,
    saved = null,
    savedError = '',
    focusPassword = false,
    fixed = false,
    pin = null,
    onunpin,
    onsave,
    onremove,
    onclose,
  }: {
    place?: DavPlace;
    /** 保管している資格情報。無ければ null（認証なし） */
    saved?: { user: string; password: string; key: string | null } | null;
    /** 保管の様子を読めなかったときの理由 */
    savedError?: string;
    /** 開いたとき、パスワード欄から始める（認証が通らなかったとき） */
    focusPassword?: boolean;
    fixed?: boolean;
    /** 信頼した証明書（固定）の指紋（16 進 64 桁）。無ければ null */
    pin?: string | null;
    /** 固定を解除する（押したら、ダイアログは閉じる） */
    onunpin?: () => void;
    onsave: (name: string, url: string, cred: { user: string; password: string | null; key: string | null } | null, jumpIndex: boolean) => Promise<string | null>;
    onremove?: () => void;
    onclose: () => void;
  } = $props();

  const SCHEMES = ['https://', 'http://', 'sftp://', 'ftp://', 'ftps://', 'smb://'];
  /** 選択肢の補足（頭だけでは何のことか分からないもの） */
  const SCHEME_NOTE: Record<string, string> = { 'https://': 'WebDAV', 'http://': 'WebDAV', 'sftp://': 'SFTP', 'ftp://': 'FTP', 'ftps://': 'FTPS', 'smb://': 'SMB' };
  const SCHEME_OPTIONS = SCHEMES.map((s) => ({ value: s, label: `${s} (${SCHEME_NOTE[s]})` }));
  const SCHEME_AT_START = /^[a-z][a-z0-9+.-]*:\/\//i;

  /** URL を、プロトコルと、そのあとに分ける（知らないプロトコルは分けない） */
  function split(url: string): { scheme: string; rest: string } {
    const found = SCHEMES.find((s) => url.toLowerCase().startsWith(s));
    return found ? { scheme: found, rest: url.slice(found.length) } : { scheme: SCHEMES[0], rest: url };
  }

  // svelte-ignore state_referenced_locally
  const first = split(place?.url ?? '');
  // svelte-ignore state_referenced_locally
  let jumpIndex = $state(place?.jumpIndex === true);
  let scheme = $state(first.scheme);
  let rest = $state(first.rest);
  // URL ごと貼り付けたとき、プロトコルを選択欄に移す
  $effect(() => {
    if (!SCHEME_AT_START.test(rest)) return;
    const { scheme: s, rest: r } = split(rest.trim());
    if (r !== rest.trim()) {
      scheme = s;
      rest = r;
    }
  });
  const url = $derived(SCHEME_AT_START.test(rest.trim()) ? rest.trim() : scheme + rest.trim());

  // svelte-ignore state_referenced_locally
  let name = $state(place?.name ?? '');
  // svelte-ignore state_referenced_locally
  let user = $state(saved?.user ?? '');
  // svelte-ignore state_referenced_locally
  let password = $state(saved?.password ?? '');
  // svelte-ignore state_referenced_locally
  let keyText = $state(saved?.key?.trim() ?? '');
  let showPassword = $state(false);
  let showKey = $state(false);
  let error = $state('');
  let busy = $state(false);

  const sftp = $derived(url.toLowerCase().startsWith('sftp:'));
  const plainFtp = $derived(/^ftp:/i.test(url));
  const indexAvailable = $derived(!fixed && checkUrl(url).ok);
  // 鍵を使うとき、パスワードは鍵のパスフレーズ（無くてよい）
  const useKey = $derived(sftp && keyText.trim() !== '');

  async function submit(ev: SubmitEvent): Promise<void> {
    ev.preventDefault();
    const u = user.trim();
    if (u !== '' && password === '' && !useKey) {
      error = 'パスワードを入力してください';
      return;
    }
    busy = true;
    try {
      const key = !sftp ? null : keyText.trim() !== '' ? `${keyText.trim()}\n` : '';
      error = (await onsave(name, url, u === '' ? null : { user: u, password, key }, indexAvailable && jumpIndex)) ?? '';
    } finally {
      busy = false;
    }
  }
</script>

<Modal title="ネットワークの場所" {onclose}>
  <form class="modal-form place-form" onsubmit={submit}>
    <div class="field">
      <label class="field-label" for="place-url">URL</label>
      <div class="place-row">
        <Select id="place-scheme" class="place-scheme" label="プロトコル" value={scheme} options={SCHEME_OPTIONS} onchange={(v) => (scheme = v)} />
        <TextInput id="place-url" class="place-rest" bind:value={rest} placeholder={scheme === 'smb://' ? 'host/' : 'host/path/'} inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false" required />
      </div>
      {#if plainFtp}
        <p class="place-warn" role="note">ftp:// は暗号化されません。ftps:// を使ってください。</p>
      {/if}
    </div>
    <div class="field">
      <label class="field-label" for="place-name">名前</label>
      <TextInput id="place-name" bind:value={name} autocomplete="off" />
    </div>
    <div class="field">
      <label class="field-label" for="place-user">ユーザー名</label>
      <TextInput id="place-user" bind:value={user} placeholder={scheme === 'smb://' ? 'ゲストの場合は空' : undefined} autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" />
    </div>
    {#if user.trim() !== ''}
      <div class="field">
        <label class="field-label" for="place-password">{useKey ? 'パスフレーズ' : 'パスワード'}</label>
        <div class="place-row">
          <!-- svelte-ignore a11y_autofocus -->
          <TextInput id="place-password" class="place-rest" type={showPassword ? 'text' : 'password'} bind:value={password} autocomplete="new-password" autofocus={focusPassword} />
          <IconButton class="place-eye" label={showPassword ? 'パスワードを隠す' : 'パスワードを表示'} onclick={() => (showPassword = !showPassword)}>{#if showPassword}<EyeOff size={16} />{:else}<Eye size={16} />{/if}</IconButton>
        </div>
      </div>
    {/if}
    {#if sftp && user.trim() !== ''}
      <div class="field">
        <label class="field-label" for="place-key">秘密鍵</label>
        <div class="place-row place-row-top">
          <textarea id="place-key" class="place-key place-rest" class:place-key-hidden={!showKey} bind:value={keyText} rows="4" autocapitalize="off" spellcheck="false" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"></textarea>
          <IconButton class="place-key-eye" label={showKey ? '秘密鍵を隠す' : '秘密鍵を表示'} onclick={() => (showKey = !showKey)}>{#if showKey}<EyeOff size={16} />{:else}<Eye size={16} />{/if}</IconButton>
        </div>
      </div>
    {/if}
    {#if pin && place}
      <div class="place-saved place-pin">
        <span>信頼した{sftp ? 'ホスト鍵' : '証明書'}: <code class="place-pin-fp">{formatFingerprint(pin)}</code></span>
        {#if onunpin}<Button class="place-unpin" onclick={onunpin}>信頼を解除</Button>{/if}
      </div>
    {/if}
    {#if indexAvailable}
      <label class="place-index"><input type="checkbox" bind:checked={jumpIndex} /> ジャンプの検索対象にする</label>
    {/if}
    {#if savedError}<p class="place-error" role="alert">認証情報を読めません: {savedError}</p>{/if}
    {#if error}<p class="place-error" role="alert">{error}</p>{/if}
    <div class="modal-actions">
      {#if onremove}<Button variant="danger" class="place-remove" onclick={onremove}>一覧から外す</Button>{/if}
      <Button onclick={onclose}>キャンセル</Button>
      <Button type="submit" variant="primary" disabled={rest.trim() === '' || busy}>{place ? '保存' : '追加'}</Button>
    </div>
  </form>
</Modal>

<style>
  .place-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .place-index {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--fs-base);
  }
  .place-row-top {
    align-items: flex-start;
  }
  .place-row :global(.place-scheme) {
    flex: none;
    width: auto;
  }
  .place-form :global(.place-rest) {
    flex: 1;
    min-width: 0;
  }
  .place-saved {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    font-size: var(--fs-base);
  }
  .place-pin-fp {
    font-family: var(--font-mono, monospace);
    overflow-wrap: anywhere;
  }
  .place-warn {
    margin: 0;
    color: var(--danger, var(--text));
    font-size: var(--fs-base);
  }
  .place-error {
    margin: 0;
    color: var(--danger, var(--text));
    font-size: var(--fs-base);
    overflow-wrap: anywhere;
  }
  .place-key {
    font-family: var(--font-mono, monospace);
    font-size: var(--fs-base);
    resize: vertical;
    color: var(--text);
    background: var(--surface, transparent);
    border: 1px solid var(--border, currentColor);
    border-radius: var(--radius, 4px);
    padding: var(--space-2);
  }
  /* 伏せているあいだは、文字を点で隠す */
  .place-key-hidden {
    -webkit-text-security: disc;
  }
  .place-form :global(.place-remove) {
    margin-right: auto;
  }
</style>
