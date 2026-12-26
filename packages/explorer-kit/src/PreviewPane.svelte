<script lang="ts" module>
  type CachedText = { text: string; html: string | null; truncated: boolean };
  const textCache = new Map<string, CachedText | 'binary'>();
  const exeIconCache = new Map<string, string | null>();
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import Music from '@lucide/svelte/icons/music';
  import Play from '@lucide/svelte/icons/play';
  import Loader from '@3pino/ui-kit-web/Loader.svelte';
  import EntryGlyph from './EntryGlyph.svelte';
  import MiniList from './MiniList.svelte';
  import { loadAudioCover } from './audioCover';
  import { cachedAlphaTone, probeImgTone, type CheckerTone } from './alphaBg';
  import { formatSize, formatStamp } from './format';
  import CodeBlock from '@3pino/viewer-kit-web/viewers/CodeBlock.svelte';
  import VideoPlayer from '@3pino/viewer-kit-web/viewers/VideoPlayer.svelte';
  import { highlightCode } from '@3pino/viewer-kit-web/viewers/highlight';
  import { isSmallImage, pixelScale } from '@3pino/viewer-kit-web/viewers/smallImage';
  import { decodeTextBytes, headOf, readHead } from '@3pino/viewer-kit-web/viewers/textDecode';
  import { isOpaqueName } from '@3pino/viewer-kit-web/viewers/textKinds';
  import { isAlphaImageName, isAudioName, isExeName, isSvgName, isVideoName } from './kinds';
  import { kindLabel, pathToText, sortEntries } from './listing';
  import { watchDirSlide } from './slideAnim.svelte';
  import { noteVerdict } from './textVerdict';
  import { nameEncoding, shownName } from './names';
  import { displayEntry, entryLabel } from './trashFolder';
  import type { Explorer } from './explorer';
  import type { Entry, EntryStyle } from './types';
  import { needsLoad } from './types';

  // プレビューのビュー: いまカーソルのある項目（entry）の中身を見せる。何も無ければ、何も出さない。
  //   フォルダ: 直下の項目を、通常の一覧と同じ並びで（親フォルダのビューと同じ MiniList）。項目を押すと、一覧がそのフォルダを開いてその項目を選ぶ。
  //     一覧からドラッグしてきた項目は、フォルダの行へ落とすとその中へ、行の無いところへ落とすとこのフォルダへ移す
  //   画像（SVG・透過 PNG を含む）・PDF: 絵で（透過画像は市松模様の上に）
  //   音声（mp3 など）: ジャケット画像があれば表示し、再生プレイヤーを出す
  //   動画（mp4 など）: 再生プレイヤー（拡大表示と同じ VideoPlayer）を出す。別の項目に移ると、停めて読み込みを手放す。
  //     拡大表示の間（active が偽）は読み込まない。ネットワークの場所は、選ぶのみで通信しないように、押すまで読み込まない
  //   実行ファイル（exe）: 埋め込みアイコンを表示する
  //   テキスト: 先頭の 100 行（64KB まで）。言語が分かれば色付け（キャッシュして再表示で「読み込み中」に戻さない）
  //   他: 種類・サイズ・更新日時
  let { explorer, entry, entryStyle, active = true }: { explorer: Explorer; entry: Entry | null; entryStyle?: (e: Entry) => EntryStyle | null; active?: boolean } = $props();

  // svelte-ignore state_referenced_locally
  const { api, index, host, urls, view, nav } = explorer;
  const PdfThumb = host.PdfThumb;

  // フォルダへのショートカット（.lnk）は、開いた先のフォルダを見せる
  const isLink = $derived(entry !== null && entry.kind === 'file' && (entry.iconKind === 'dir' || entry.shortcut === true) && api.linkTarget !== undefined);
  let linkDir = $state<string | null>(null);
  $effect(() => {
    const e = entry;
    linkDir = null;
    if (!e || !isLink) return;
    let alive = true;
    void api.linkTarget!(e.path).then(
      (d) => alive && (linkDir = d),
      () => {},
    );
    return () => {
      alive = false;
    };
  });
  /** 中身を一覧で見せるフォルダ。フォルダか、ショートカットのリンク先 */
  const listPath = $derived(entry === null ? null : entry.kind === 'dir' ? entry.path : isLink ? linkDir : null);

  const isImage = $derived(entry !== null && entry.kind === 'file' && host.isImage(entry.name, entry.mime));
  const pdf = $derived(entry !== null && entry.kind === 'file' && !entry.trash && !isImage ? urls.pdfSource(entry) : null);
  const isAudio = $derived(entry !== null && entry.kind === 'file' && !entry.trash && !isImage && pdf === null && isAudioName(entry.name, entry.mime));
  const isVideo = $derived(entry !== null && entry.kind === 'file' && !entry.trash && !isImage && pdf === null && !isAudio && isVideoName(entry.name, entry.mime));
  const isExe = $derived(entry !== null && entry.kind === 'file' && !entry.trash && isExeName(entry.name));

  /** A video of a network place that was pressed to load. Cleared when another entry is shown or the lightbox opens */
  let started = $state<string | null>(null);
  $effect(() => {
    if (started !== null && (started !== entry?.path || !active)) started = null;
  });
  const textual = $derived(entry !== null && entry.kind === 'file' && !entry.trash && !isImage && pdf === null && !isAudio && !isVideo && !isExe && !isLink && !isOpaqueName(entry.name, entry.mime));

  const cacheKeyOf = (e: Entry): string => `${e.path}:${e.modified}:${e.size}`;

  let text = $state<CachedText | null>(null);
  let textState = $state<'idle' | 'loading' | 'binary' | 'error' | 'ready'>('idle');
  $effect(() => {
    const e = entry;
    if (!e || !textual) {
      text = null;
      textState = 'idle';
      return;
    }
    const ck = cacheKeyOf(e);
    const cached = textCache.get(ck);
    if (cached === 'binary') {
      text = null;
      textState = 'binary';
      return;
    }
    if (cached) {
      text = cached;
      textState = 'ready';
      return;
    }
    text = null;
    textState = 'loading';
    const ctl = new AbortController();
    // 矢印で素早く動かしているあいだは、読まない
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const { bytes, more } = await readHead(untrack(() => urls.readUrl(e)), ctl.signal);
          if (ctl.signal.aborted) return;
          const s = decodeTextBytes(bytes, more);
          if (s === null) {
            textCache.set(ck, 'binary');
            noteVerdict(e, 'binary');
            textState = 'binary';
            return;
          }
          const head = headOf(s, more);
          const html = await highlightCode(head.text, e.name);
          if (ctl.signal.aborted) return;
          const val: CachedText = { text: head.text, html, truncated: head.truncated };
          if (textCache.size > 100) {
            const oldest = textCache.keys().next().value;
            if (oldest !== undefined) textCache.delete(oldest);
          }
          textCache.set(ck, val);
          noteVerdict(e, 'text');
          text = val;
          textState = 'ready';
        } catch {
          if (!ctl.signal.aborted) textState = 'error';
        }
      })();
    }, 150);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  });

  const imgSrc = $derived(isImage && entry ? urls.readUrl(entry) : '');
  const isAlpha = $derived(entry !== null && isImage && isAlphaImageName(entry.name, entry.mime));

  // A small image (128 px or less: most likely pixel art) is enlarged by a whole number and drawn without smoothing.
  // An SVG has no pixels of its own, so it is left alone
  let naturalSize = $state<{ w: number; h: number } | null>(null);
  let imageBox = $state<HTMLElement | undefined>();
  let imageBoxWidth = $state(0);
  $effect(() => {
    void imgSrc;
    naturalSize = null;
  });
  $effect(() => {
    const el = imageBox;
    if (!el) return;
    imageBoxWidth = el.clientWidth;
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => (imageBoxWidth = el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  });
  const smallImage = $derived(entry !== null && naturalSize !== null && !isSvgName(entry.name, entry.mime) && isSmallImage(naturalSize.w, naturalSize.h));
  /** The pane has 12 px of padding on both sides of the image */
  const imageScale = $derived(smallImage && naturalSize ? pixelScale(naturalSize.w, naturalSize.h, Math.max(0, imageBoxWidth - 24), Math.max(0, imageBoxWidth - 24)) : 1);
  let alphaTone = $state<CheckerTone>('light');
  $effect(() => {
    alphaTone = isAlpha && imgSrc ? (cachedAlphaTone(imgSrc) ?? 'light') : 'light';
  });

  let audioCover = $state<string | null>(null);
  $effect(() => {
    const e = entry;
    audioCover = null;
    if (!e || !isAudio) return;
    const ctl = new AbortController();
    void loadAudioCover(untrack(() => urls.readUrl(e)), cacheKeyOf(e), ctl.signal).then(
      (u) => {
        if (!ctl.signal.aborted) audioCover = u;
      },
      () => {},
    );
    return () => ctl.abort();
  });

  let exeIcon = $state<string | null>(null);
  $effect(() => {
    const e = entry;
    if (!e || !isExe || !api.exeIcon) {
      exeIcon = null;
      return;
    }
    const ck = cacheKeyOf(e);
    if (exeIconCache.has(ck)) {
      exeIcon = exeIconCache.get(ck) ?? null;
      return;
    }
    exeIcon = null;
    let alive = true;
    void api.exeIcon(e.path).then(
      (u) => {
        exeIconCache.set(ck, u);
        if (alive) exeIcon = u;
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  });

  $effect(() => {
    const p = listPath;
    if (p === null) return;
    if (needsLoad(index.state(p))) untrack(() => index.ensure(p));
  });
  const children = $derived.by((): Entry[] => {
    if (listPath === null) return [];
    const st = index.state(listPath);
    if (st?.kind !== 'ok') return [];
    const v = view.of(listPath);
    return sortEntries([...st.entries.values()].map(displayEntry), v.sortKey, v.sortOrder, (x) => kindLabel(x, host.isImage), explorer.foldersFirst(v.sortKey));
  });
  const childState = $derived(listPath === null ? undefined : index.state(listPath));

  // プレビューがフォルダ（またはフォルダへのリンク）のときは、親ビューと同様に左右スライドする
  let bodyEl: HTMLElement | undefined = $state();
  watchDirSlide({
    dir: () => nav.dir,
    host: () => bodyEl,
    target: () => (listPath !== null ? (bodyEl?.querySelector<HTMLElement>('.mini-list') ?? null) : null),
    ready: () => listPath !== null && childState?.kind === 'ok',
    keepPending: () => entry === null || entry.kind === 'dir' || isLink,
  });

  /** 一覧にこの項目を見せる: 中身を見ているフォルダを開き、その項目を選んでカーソルを置く */
  function press(c: Entry): void {
    if (listPath === null) return;
    explorer.revealRequest = c.path;
    nav.open(listPath);
  }
  /** ゴミ箱の中へは落とせない */
  const dropAll = $derived(listPath !== null && entry !== null && !entry.trash ? listPath : null);

  const glyphKind = (e: Entry): string => (e.iconKind === 'dir' || e.kind === 'dir' ? 'enter' : host.isImage(e.name, e.mime) ? 'image' : 'file');
  const look = $derived(entry ? (entryStyle?.(entry) ?? null) : null);
</script>

<section class="preview" aria-label="プレビュー">
  {#if entry}
    <header class="preview-head">
      <span class="preview-title" title={shownName(entry.label ?? entry.name)}>{shownName(entryLabel(entry))}</span>
      {#if nameEncoding(entryLabel(entry))}<span class="preview-meta muted">{nameEncoding(entryLabel(entry))}</span>{/if}
      <span class="preview-meta muted">{entry.kind === 'file' && !listPath ? `${kindLabel(entry, host.isImage)} ${formatSize(entry.size)}` : 'フォルダ'}</span>
    </header>
    <div class="preview-body scroll" bind:this={bodyEl}>
      {#if api.refusal?.(listPath ?? entry.path)}
        <p class="preview-note muted">{api.refusal(listPath ?? entry.path)}</p>
      {:else if listPath !== null}
        {#if entry.kind === 'file'}<p class="preview-note preview-path">{shownName(api.displayPath?.(listPath) ?? pathToText(listPath))}</p>{/if}
        {#if childState?.kind === 'error'}
          <p class="preview-note muted">読み込めませんでした</p>
        {:else if childState?.kind === 'missing'}
          <p class="preview-note muted">フォルダが見つかりません</p>
        {:else if childState?.kind === 'loading'}
          <Loader center />
        {:else if childState?.kind === 'ok' && children.length === 0}
          <p class="preview-note muted">空のフォルダです</p>
        {/if}
        <MiniList {explorer} entries={children} {dropAll} listKey={listPath} label="フォルダ内の項目" {entryStyle} onpress={press} />
      {:else if isImage}
        <div class="preview-image" bind:this={imageBox}>
          <img
            class:preview-svg={isSvgName(entry.name, entry.mime)}
            class:preview-alpha={isAlpha}
            class:preview-alpha-dark={isAlpha && alphaTone === 'dark'}
            class:preview-pixelated={smallImage}
            src={imgSrc}
            alt={shownName(entry.name)}
            style:width={smallImage && naturalSize && imageScale > 1 ? `${naturalSize.w * imageScale}px` : undefined}
            style:height={smallImage && naturalSize && imageScale > 1 ? `${naturalSize.h * imageScale}px` : undefined}
            onload={(ev) => {
              const img = ev.currentTarget as HTMLImageElement;
              naturalSize = { w: img.naturalWidth, h: img.naturalHeight };
              if (isAlpha) alphaTone = probeImgTone(img);
            }}
          />
        </div>
      {:else if pdf && PdfThumb}
        <div class="preview-pdf"><PdfThumb url={pdf.url} key={pdf.key} /></div>
      {:else if isAudio}
        <div class="preview-media">
          {#if audioCover}
            <img class="preview-cover" src={audioCover} alt={shownName(entry.name)} />
          {:else}
            <span class="preview-big"><Music size={48} /></span>
          {/if}
          <!-- svelte-ignore a11y_media_has_caption -->
          <audio class="preview-audio" controls preload="metadata" src={urls.readUrl(entry)}></audio>
          {#if entry.modified}<p class="preview-note muted">{formatStamp(entry.modified, Date.now())}</p>{/if}
        </div>
      {:else if isVideo}
        {@const video = entry}
        <div class="preview-media">
          <div class="preview-video">
            {#if urls.remote && started !== video.path}
              <button type="button" class="preview-play" aria-label="再生" onclick={() => (started = video.path)}><Play size={32} aria-hidden="true" /></button>
            {:else}
              <!-- Only a video pressed to load starts by itself -->
              <VideoPlayer src={urls.readUrl(video)} label={shownName(video.name)} {active} autoplay={urls.remote} source={host.playableVideo} openLabel={host.download.label} onopen={() => void host.download.file({ url: urls.href(video), name: video.name })} />
            {/if}
          </div>
          {#if entry.modified}<p class="preview-note muted">{formatStamp(entry.modified, Date.now())}</p>{/if}
        </div>
      {:else if isExe}
        <div class="preview-info" style:--entry-color={look?.color}>
          {#if exeIcon}
            <img class="preview-exe-icon" src={exeIcon} alt={shownName(entry.name)} width="64" height="64" />
          {:else}
            <span class="preview-big"><EntryGlyph {look} kind={glyphKind(entry)} size={48} /></span>
          {/if}
          {#if entry.modified}<p class="preview-note muted">{formatStamp(entry.modified, Date.now())}</p>{/if}
        </div>
      {:else if textState === 'ready' && text}
        {#if text.text === ''}
          <p class="preview-note muted">空のファイルです</p>
        {:else}
          <div class="preview-code"><CodeBlock text={text.text} html={text.html} /></div>
          {#if text.truncated}<p class="preview-note muted">…（先頭部分を表示しています）</p>{/if}
        {/if}
      {:else if textState === 'loading'}
        <Loader center />
      {:else if textState === 'error'}
        <p class="preview-note muted">読み込めませんでした</p>
      {:else}
        <div class="preview-info" style:--entry-color={look?.color}>
          <span class="preview-big"><EntryGlyph {look} kind={glyphKind(entry)} size={48} /></span>
          <p class="preview-note muted">{textState === 'binary' || isOpaqueName(entry.name, entry.mime) ? 'プレビューできません' : ''}</p>
          {#if entry.modified}<p class="preview-note muted">{formatStamp(entry.modified, Date.now())}</p>{/if}
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .preview {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    font-size: var(--fs-sm, 0.9em);
  }
  .preview-head {
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--border);
  }
  .preview-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: var(--fw-semibold, 600);
  }
  .preview-meta {
    font-size: 0.9em;
  }
  .preview-body {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow-x: hidden;
  }
  .preview-note {
    margin: 0;
    padding: var(--space-2) var(--space-4);
  }
  .preview-image {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: var(--space-3);
    min-height: 100%;
    box-sizing: border-box;
  }
  .preview-image img {
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    object-fit: contain;
  }
  /* A small image (pixel art) is not smoothed */
  .preview-image img.preview-pixelated {
    image-rendering: pixelated;
  }
  /* SVG・透過 PNG などは市松模様を敷く（白要素が多い画像は灰色＋黒）。大きさを持たない SVG だけ幅いっぱいに */
  .preview-alpha {
    background-color: #fff;
    background-image: conic-gradient(#c8c8c8 25%, transparent 0 50%, #c8c8c8 0 75%, transparent 0);
    background-size: 16px 16px;
  }
  .preview-alpha.preview-alpha-dark {
    background-color: #16161a;
    background-image: conic-gradient(#4a4a52 25%, transparent 0 50%, #4a4a52 0 75%, transparent 0);
  }
  .preview-image img.preview-svg {
    width: 100%;
    height: auto;
  }
  .preview-pdf {
    padding: var(--space-3);
  }
  .preview-media {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-4);
  }
  .preview-cover {
    max-width: 100%;
    max-height: 220px;
    border-radius: var(--radius-sm);
    object-fit: contain;
    box-shadow: 0 2px 8px rgb(0 0 0 / 0.25);
  }
  .preview-audio {
    width: 100%;
  }
  .preview-video {
    display: flex;
    justify-content: center;
    width: 100%;
  }
  .preview-video :global(.media-player) {
    width: 100%;
    max-height: 320px;
    border-radius: var(--radius-sm);
  }
  .preview-video :global(.media-player[hidden]) {
    display: none;
  }
  .preview-play {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    aspect-ratio: 16 / 9;
    max-height: 320px;
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: #000;
    color: #fff;
    cursor: pointer;
  }
  .preview-exe-icon {
    width: 64px;
    height: 64px;
    object-fit: contain;
  }
  .preview-info {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-6, 24px) var(--space-4);
  }
  .preview-big {
    display: inline-flex;
    color: var(--entry-color, var(--text-muted));
  }
  /* The text and its colours are CodeBlock's (viewer-kit-web); the pane only pads it */
  .preview-code {
    padding: var(--space-3) var(--space-4);
  }
</style>
