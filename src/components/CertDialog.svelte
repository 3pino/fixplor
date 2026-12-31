<script lang="ts">
  import { onMount } from 'svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import { copyText } from '@3pino/app-kit-web/core/clipboard';
  import { expiryText, formatFingerprint, type Probe } from '../lib/fs/pins';
  import type { DavPlace } from '../lib/places.svelte';

  // ネットワークの場所の証明書を確認して、信頼するか決めるダイアログ。開くと、すぐ確認する（握手だけ。要求もパスワードも送らない）。
  // 見せるのは、証明書のフィンガープリント（SHA-256）。サーバーの管理者に問い合わせた値と同じときだけ、信頼してもらう。
  // previous があるのは、前に信頼した証明書と変わったとき（前の値を並べて、警告する）。
  let {
    place,
    previous = null,
    probe,
    ontrust,
    onreload,
    onclose,
  }: {
    place: DavPlace;
    /** 前に信頼したフィンガープリント（16 進 64 桁）。無ければ null */
    previous?: string | null;
    probe: (base: string) => Promise<Probe>;
    ontrust: (fingerprint: string) => Promise<string | null>;
    /** 問題が無かったときに、読み直す */
    onreload: () => void;
    onclose: () => void;
  } = $props();

  // SFTP は、証明書ではなくサーバーのホスト鍵（SSH の身元）を確認する
  // svelte-ignore state_referenced_locally
  const ssh = place.url.startsWith('sftp:');
  const subject = ssh ? 'ホスト鍵' : '証明書';

  let phase = $state<{ kind: 'loading' } | { kind: 'error'; text: string } | { kind: 'trusted' } | { kind: 'cert'; fingerprint: string; notAfter: string | null }>({ kind: 'loading' });
  let error = $state('');
  let busy = $state(false);

  onMount(() => {
    void probe(place.url).then(
      (r) => (phase = r.trusted || !r.fingerprint ? { kind: 'trusted' } : { kind: 'cert', fingerprint: r.fingerprint, notAfter: r.not_after }),
      (e: unknown) => (phase = { kind: 'error', text: e instanceof Error ? e.message : String(e) }),
    );
  });

  const same = $derived(phase.kind === 'cert' && previous !== null && phase.fingerprint === previous);
  // A host key has no expiry date
  const expired = $derived(phase.kind === 'cert' && phase.notAfter !== null && Date.parse(phase.notAfter) < Date.now());

  async function trust(): Promise<void> {
    if (phase.kind !== 'cert') return;
    busy = true;
    try {
      error = (await ontrust(phase.fingerprint)) ?? '';
    } finally {
      busy = false;
    }
  }
</script>

<Modal title={previous ? `「${place.name}」の${subject}が変わりました` : `「${place.name}」の${subject}`} {onclose} width={460}>
  <div class="cert">
    <p class="cert-target">{place.url}</p>
    {#if phase.kind === 'loading'}
      <Loader center label="{subject}を確認中" />
    {:else if phase.kind === 'error'}
      <p class="cert-error" role="alert">確認できませんでした: {phase.text}</p>
    {:else if phase.kind === 'trusted'}
      <p class="cert-note" role="status">この{subject}に問題はありません。</p>
    {:else}
      {#if previous}
        <p class="cert-warn" role="alert">なりすましの可能性があります。サーバーの管理者に問い合わせて、この値が正しいことを確認できたときのみ信頼してください。</p>
        <p class="cert-label">前のフィンガープリント</p>
        <code class="cert-fp cert-fp-old">{formatFingerprint(previous, ssh)}</code>
        <p class="cert-label">今回のフィンガープリント</p>
      {:else}
        <p class="cert-note">{expired ? 'サーバーの証明書が期限切れです。サーバーの管理者に問い合わせてください。' : `サーバーの管理者に${ssh ? 'ホスト鍵の' : ''}フィンガープリントを問い合わせ、下の値と同じ場合のみ信頼してください。`}</p>
        <p class="cert-label">{ssh ? 'フィンガープリント' : 'SHA-256 フィンガープリント'}</p>
      {/if}
      <code class="cert-fp">{formatFingerprint(phase.fingerprint, ssh)}</code>
      {#if expiryText(phase.notAfter)}<p class="cert-note">有効期限: {expiryText(phase.notAfter)}</p>{/if}
      {#if same}<p class="cert-note">前に信頼した{subject}と同じです。</p>{/if}
    {/if}
    {#if error}<p class="cert-error" role="alert">{error}</p>{/if}
    <div class="modal-actions">
      {#if phase.kind === 'cert'}
        <Button class="cert-copy" onclick={() => void copyText(formatFingerprint(phase.kind === 'cert' ? phase.fingerprint : '', ssh))}>コピー</Button>
      {/if}
      <Button onclick={onclose}>{phase.kind === 'cert' ? 'キャンセル' : '閉じる'}</Button>
      {#if phase.kind === 'cert'}
        <Button class="cert-trust" variant="primary" disabled={busy} onclick={() => void trust()}>この{subject}を信頼する</Button>
      {:else if phase.kind === 'trusted'}
        <Button variant="primary" onclick={onreload}>再読み込み</Button>
      {/if}
    </div>
  </div>
</Modal>

<style>
  .cert {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .cert p {
    margin: 0;
    font-size: var(--fs-base);
  }
  .cert-target {
    overflow-wrap: anywhere;
    color: var(--text-muted);
  }
  .cert-note {
    color: var(--text-muted);
  }
  .cert-warn,
  .cert-error {
    color: var(--danger, var(--text));
    overflow-wrap: anywhere;
  }
  .cert-label {
    color: var(--text-muted);
  }
  .cert-fp {
    font-family: var(--font-mono, monospace);
    overflow-wrap: anywhere;
    user-select: all;
  }
  .cert-fp-old {
    opacity: 0.7;
  }
  .cert :global(.cert-copy) {
    margin-right: auto;
  }
</style>
