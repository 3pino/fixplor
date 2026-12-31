<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import Keyboard from '@lucide/svelte/icons/keyboard';
  import { updateRestart } from '@3pino/app-kit-web/core/updateRestart';
  import Palette from '@lucide/svelte/icons/palette';
  import SquareMenu from '@lucide/svelte/icons/square-menu';
  import Package from '@lucide/svelte/icons/package';
  import Network from '@lucide/svelte/icons/network';
  import FolderSearch from '@lucide/svelte/icons/folder-search';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import PanelBar from '@3pino/ui-kit-web/PanelBar.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import Select from '@3pino/ui-kit-web/Select.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import { watchSubSlide } from '@3pino/ui-kit-web/slide.svelte';
  import DiagnosticsPage from '@3pino/app-kit-web/diag/DiagnosticsPage.svelte';
  import DiagnosticsRow from '@3pino/app-kit-web/diag/DiagnosticsRow.svelte';
  import type { Updater } from '@3pino/app-kit-web/updater';
  import UpdateSettings from '@3pino/app-kit-web/updater/UpdateSettings.svelte';
  import ThemePage from '@3pino/app-kit-web/theme/ThemePage.svelte';
  import ThemeRow from '@3pino/app-kit-web/theme/ThemeRow.svelte';
  import { theme } from '../lib/theme';
  import SettingChecks from '@3pino/app-kit-web/android/SettingChecks.svelte';
  import { PERMISSIONS } from '../lib/allFiles';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import { isAndroid, isDesktopWindowsOrLinuxTauri, isTauri, osName } from '@3pino/app-kit-web/core/platform';
  import { VIEW_LABELS, VIEW_MODES } from '@3pino/explorer-kit';
  import { settings } from '../lib/settings.svelte';
  import { openConfigFile, reloadConfigFile } from '../lib/configStore';
  import { viewShown, VIEWS } from '../lib/views';
  import { desktopOs } from '../lib/dependencies';
  import AutostartSetting from './AutostartSetting.svelte';
  import DependencySettings from './DependencySettings.svelte';
  import MenuSettings from './MenuSettings.svelte';
  import RuleSettings from './RuleSettings.svelte';
  import HotkeySettings from './HotkeySettings.svelte';
  import NetworkSettings from './NetworkSettings.svelte';
  import IndexSettings from './IndexSettings.svelte';
  import SortSettings from './SortSettings.svelte';
  import ArrowDownUp from '@lucide/svelte/icons/arrow-down-up';
  import type { ComponentProps } from 'svelte';

  // 設定（タブの 1 つ）: 「操作」の「ホットキー」（押すと、操作ごとにキーを変えられる画面が開く）と、バージョン（いまの版と、アプリの更新の確認・入れ替え）。
  // 見た目は disnans の設定に合わせる（節 Section・行 SettingRow・スクロールの .scroll・サブページの戻る）。
  // 更新は、取得して入れ替えたあと、アプリを起動し直す。updater は土台の Updater（試験では偽物）。開いたときに版を読む。
  // It checks for updates only when the button is pressed; notify shows 「最新です」 only when that check finds none.
  let {
    updater,
    addBack,
    active = true,
    network,
    index,
    notify,
    permissionsRequested = false,
    onpermissionsshown,
    onpermissionschange,
  }: {
    /** 権限の行を開く依頼（開いたら onpermissionsshown） */
    permissionsRequested?: boolean;
    onpermissionsshown?: () => void;
    /** 権限を確認した（Android） */
    onpermissionschange?: () => void;
    /** 設定の操作結果の通知 */
    notify?: (text: string, kind?: 'info' | 'error', action?: { label: string; run: () => void }) => void;
    /** 「インデックス」の設定（このデバイスのドライブ全体のインデックス。デスクトップだけ）。無ければ、この項目は出さない */
    index?: ComponentProps<typeof IndexSettings>;
    /** 「ネットワークの場所」の設定（追加・直す・外すはアプリ本体のダイアログ）。無ければ、この項目は出さない */
    network?: ComponentProps<typeof NetworkSettings>;
    /** いま設定のタブを見ているか（他のタブを見ているあいだも、この画面は作ったまま。そのあいだは「戻る」を受けない） */
    active?: boolean;
    /** 「戻る」の操作（Alt+←・マウスの戻る・Android の戻る）を受ける層を足す（外す関数を返す）。ホットキーの画面のあいだ、設定のいちばん上へ戻る */
    addBack?: (run: () => void) => () => void;
    updater: Updater;
  } = $props();

  const SUB_PAGES = ['hotkeys', 'menus', 'rules', 'folders', 'network', 'index', 'dependencies', 'diag', 'theme'] as const;
  type SubPage = (typeof SUB_PAGES)[number];
  let sub = $state<SubPage | null>(null);
  let checks = $state<ReturnType<typeof SettingChecks>>();
  // 通知や場所の欄の印から: いちばん上の画面で、権限の行を開く
  $effect(() => {
    if (permissionsRequested) untrack(() => (sub = null));
  });
  // 設定のタブが前に出てから受ける（裏にある間に受けると、App がタブを切り替える前に依頼が消える）
  $effect(() => {
    if (!permissionsRequested || !active || !checks) return;
    untrack(() => {
      void checks?.show();
      onpermissionsshown?.();
    });
  });
  let viewEl = $state<HTMLElement>();
  let bodyEl = $state<HTMLElement>();
  // 「診断ログ」「テーマ」は見出しを自分で持つ土台の画面。その間も、一覧は作ったまま隠す（作り直すと、後から出る行の分、位置がずれる）。
  // 隠すと位置は失われるので、戻ったら設定する
  const ownPage = $derived(sub === 'diag' || sub === 'theme');
  let bodyScroll: number | null = null;
  function openOwnPage(page: 'diag' | 'theme'): void {
    bodyScroll = bodyEl?.scrollTop ?? 0;
    sub = page;
  }
  $effect(() => {
    if (ownPage || bodyScroll === null || !bodyEl) return;
    bodyEl.scrollTop = bodyScroll;
    bodyScroll = null;
  });
  // 動かすのは、見出しの下の中身。見出しを自分で持つ画面では、その中身
  watchSubSlide(() => sub, (s) => (s ? 1 : 0), { host: () => viewEl, targets: () => viewEl?.querySelector<HTMLElement>('.settings-content, .page-inner') });
  /** 外部のコマンドの「依存」は、デスクトップだけ（Android・ブラウザでは、出さない） */
  const depOs = isDesktopWindowsOrLinuxTauri() ? desktopOs(osName()) : null;
  /** Android は、ビューを「出す・出さない」ではなく、右スワイプで引き出す画面を選ぶ */
  const android = isAndroid();
  const SWIPE_VIEW_OPTIONS = VIEWS.filter((x) => x.drawer).map((v) => ({ value: v.id, label: v.label }));
  const FOLDER_VIEW_OPTIONS = VIEW_MODES.map((v) => ({ value: v, label: VIEW_LABELS[v] }));
  const setViewShown = (id: string, on: boolean): void => {
    const hidden = settings.views.hidden.filter((x) => x !== id);
    settings.views = { ...settings.views, hidden: on ? hidden : [...hidden, id] };
  };
  async function handleOpenConfig(): Promise<void> {
    try {
      await openConfigFile();
    } catch (e) {
      notify?.(`開けませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  async function handleReloadConfig(): Promise<void> {
    try {
      const ok = await reloadConfigFile();
      notify?.(ok ? '設定ファイルを再読み込みしました' : '設定ファイルがまだありません');
    } catch (e) {
      notify?.(`設定ファイルの読み込みに失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  onMount(() => void updater.loadVersion());
  // The open sub-page comes back after an update. It is handed over in the background too
  onMount(() => {
    const page = (): SubPage | null => sub;
    return updateRestart.screen<SubPage>('settings', page, (value) => {
      if (SUB_PAGES.includes(value)) sub = value;
    }, page);
  });
  $effect(() => {
    void sub;
    untrack(() => updateRestart.changed());
  });
  $effect(() => {
    if (sub === null || !active || !addBack) return;
    // 層を足す処理は、状態を読み書きするので、この効果の依存にしない
    return untrack(() => addBack(() => (sub = null)));
  });
</script>

<div class="settings-view" role="region" aria-label="設定" bind:this={viewEl}>
  <!-- 一覧より前に置く（サブページの動き watchSubSlide は、最初に見つかった中身を動かす） -->
  {#if sub === 'diag'}
    <DiagnosticsPage onback={() => (sub = null)} {notify} />
  {:else if sub === 'theme'}
    <ThemePage {theme} onback={() => (sub = null)} />
  {/if}
  <div class="settings-main" hidden={ownPage}>
    <PanelBar class="settings-bar">
      {#if sub}
        <IconButton label="設定へ戻る" title="戻る" onclick={() => (sub = null)}><ArrowLeft size={18} /></IconButton>
      {/if}
      <span class="settings-title">{sub === 'hotkeys' ? 'ホットキー' : sub === 'menus' ? 'メニュー' : sub === 'rules' ? '見た目のルール' : sub === 'folders' ? 'フォルダを先に並べる' : sub === 'network' ? 'ネットワークの場所' : sub === 'index' ? 'インデックス' : sub === 'dependencies' ? '依存' : '設定'}</span>
    </PanelBar>
    <div class="scroll settings-body" bind:this={bodyEl}>
      <div class="settings-content">
        {#if sub === 'hotkeys'}
          <HotkeySettings />
        {:else if sub === 'menus'}
          <MenuSettings />
        {:else if sub === 'rules'}
          <RuleSettings addBack={active ? addBack : undefined} />
        {:else if sub === 'folders'}
          <SortSettings />
        {:else if sub === 'network' && network}
          <NetworkSettings {...network} />
        {:else if sub === 'index' && index}
          <IndexSettings {...index} />
        {:else if sub === 'dependencies' && depOs}
          <DependencySettings os={depOs} />
        {:else}
          {#if android}
            <Section title="Android の設定" class="settings-permissions">
              <SettingChecks bind:this={checks} items={PERMISSIONS} reveal notify={(text, kind) => notify?.(text, kind)} onchange={() => onpermissionschange?.()} />
            </Section>
          {/if}
          <Section title="操作" class="settings-operations">
            <SettingRow name="ホットキー" icon={Keyboard} class="settings-operation-row settings-link-hotkeys" onclick={() => (sub = 'hotkeys')} />
            <SettingRow name="メニュー" icon={SquareMenu} class="settings-operation-row settings-link-menus" onclick={() => (sub = 'menus')} />
            <SettingRow name="見た目のルール" icon={Palette} class="settings-operation-row settings-link-rules" onclick={() => (sub = 'rules')} />
            <SettingRow name="フォルダを先に並べる" icon={ArrowDownUp} class="settings-operation-row settings-link-folders" onclick={() => (sub = 'folders')} />
            {#if network}
              <SettingRow name="ネットワークの場所" icon={Network} class="settings-operation-row settings-link-network" onclick={() => (sub = 'network')} />
            {/if}
            {#if index}
              <SettingRow name="インデックス" icon={FolderSearch} class="settings-operation-row settings-link-index" onclick={() => (sub = 'index')} />
            {/if}
            {#if depOs}
              <SettingRow name="依存" icon={Package} class="settings-operation-row settings-link-dependencies" onclick={() => (sub = 'dependencies')} />
            {/if}
            {#if depOs}<AutostartSetting {notify} />{/if}
          </Section>

          {#if android}
            <Section title="振動" class="settings-haptics">
              <SettingRow name="長押しで振動" class="settings-haptics-row">
                {#snippet control()}
                  <Toggle checked={settings.haptics} label="長押しメニューの表示時に振動する" onchange={(on) => (settings.haptics = on)} />
                {/snippet}
              </SettingRow>
            </Section>
          {/if}

          {#if theme.state?.available}
            <Section title="外観" class="settings-appearance">
              <ThemeRow {theme} onclick={() => openOwnPage('theme')} />
            </Section>
          {/if}

          <Section title="ビュー" class="settings-views">
            <SettingRow name="既定の表示" class="settings-default-view">
              {#snippet control()}
                <Select label="既定の表示" value={settings.defaultView} options={FOLDER_VIEW_OPTIONS} onchange={(v) => (settings.defaultView = v)} />
              {/snippet}
            </SettingRow>
            <SettingRow name="アプリのアイコン" class="settings-app-icons">
              {#snippet control()}
                <Toggle checked={settings.appIcons} label="アプリのアイコンを表示" onchange={(on) => (settings.appIcons = on)} />
              {/snippet}
            </SettingRow>
            {#if android}
              <SettingRow name="右スワイプで表示する画面" class="settings-swipe-view">
                {#snippet control()}
                  <Select label="右スワイプで表示する画面" value={settings.views.swipe} options={SWIPE_VIEW_OPTIONS} onchange={(v) => (settings.views = { ...settings.views, swipe: v })} />
                {/snippet}
              </SettingRow>
            {:else}
              {#each VIEWS as v (v.id)}
                <SettingRow name={v.label} class="settings-view-row">
                  {#snippet control()}
                    <Toggle checked={viewShown(settings.views, v.id)} label={`${v.label}を表示`} onchange={(on) => setViewShown(v.id, on)} />
                  {/snippet}
                </SettingRow>
              {/each}
            {/if}
          </Section>

          <Section title="設定ファイル (JSONC)" class="settings-config">
            <SettingRow name="settings.jsonc" class="settings-config-row">
              {#snippet control()}
                <div class="settings-config-actions">
                  <Button onclick={() => void handleOpenConfig()}>ファイルを開く</Button>
                  <Button variant="ghost" onclick={() => void handleReloadConfig()}>再読み込み</Button>
                </div>
              {/snippet}
            </SettingRow>
          </Section>

          <Section title="アプリについて">
            <UpdateSettings {updater} appName="Fixplor" {notify} />
            {#if isTauri()}<DiagnosticsRow onclick={() => openOwnPage('diag')} />{/if}
          </Section>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .settings-view {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
  }
  .settings-main {
    display: contents;
  }
  .settings-main[hidden] {
    display: none;
  }
  .settings-title {
    font-weight: var(--fw-semibold);
  }
  .settings-body {
    flex: 1;
    min-height: 0;
  }
  .settings-content {
    max-width: 640px;
    margin: 0 auto;
    padding: var(--space-4) var(--space-7) 32px;
  }
  .settings-config-actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
</style>
