<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Keyboard from '@lucide/svelte/icons/keyboard';
  import Palette from '@lucide/svelte/icons/palette';
  import SquareMenu from '@lucide/svelte/icons/square-menu';
  import Package from '@lucide/svelte/icons/package';
  import Network from '@lucide/svelte/icons/network';
  import FolderSearch from '@lucide/svelte/icons/folder-search';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import PanelBar from '@3pino/ui-kit-web/PanelBar.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import type { Updater } from '@3pino/app-kit-web/updater';
  import UpdateSettings from '@3pino/app-kit-web/updater/UpdateSettings.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import { isAndroid, isDesktopWindowsOrLinuxTauri, isTauri, osName } from '@3pino/app-kit-web/core/platform';
  import { settings } from '../lib/settings.svelte';
  import { getConfigFilePath, openConfigFile, reloadConfigFile } from '../lib/configStore';
  import { viewShown, VIEWS } from '../lib/views';
  import { desktopOs } from '../lib/dependencies';
  import AutostartSetting from './AutostartSetting.svelte';
  import DependencySettings from './DependencySettings.svelte';
  import DiagnosticsSettings from './DiagnosticsSettings.svelte';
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
  // 確認は、押したときだけ（裏の確認は土台の startUpdateWatch が行う）。手で確認して最新だったときだけ、notify で「最新です」を知らせる。
  let {
    updater,
    addBack,
    active = true,
    network,
    index,
    notify,
  }: {
    /** 設定の操作結果の知らせ */
    notify?: (text: string, kind?: 'error') => void;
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

  let sub = $state<'hotkeys' | 'menus' | 'rules' | 'folders' | 'network' | 'index' | 'dependencies' | null>(null);
  /** 外部のコマンドの「依存」は、デスクトップだけ（Android・ブラウザでは、出さない） */
  const depOs = isDesktopWindowsOrLinuxTauri() ? desktopOs(osName()) : null;
  /** Android は、ビューを「出す・出さない」ではなく、右スワイプで引き出す画面を選ぶ */
  const android = isAndroid();
  const setViewShown = (id: string, on: boolean): void => {
    const hidden = settings.views.hidden.filter((x) => x !== id);
    settings.views = { ...settings.views, hidden: on ? hidden : [...hidden, id] };
  };
  let configPath = $state<string | null>(null);
  onMount(() => {
    void getConfigFilePath().then((p) => (configPath = p));
  });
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
  $effect(() => {
    if (sub === null || !active || !addBack) return;
    // 層を足す処理は、状態を読み書きするので、この効果の依存にしない
    return untrack(() => addBack(() => (sub = null)));
  });
</script>

<div class="settings-view" role="region" aria-label="設定">
  <PanelBar class="settings-bar">
    {#if sub}
      <IconButton label="設定へ戻る" title="戻る" onclick={() => (sub = null)}><ArrowLeft size={18} /></IconButton>
    {/if}
    <span class="settings-title">{sub === 'hotkeys' ? 'ホットキー' : sub === 'menus' ? 'メニュー' : sub === 'rules' ? '見た目のルール' : sub === 'folders' ? 'フォルダを先に並べる' : sub === 'network' ? 'ネットワークの場所' : sub === 'index' ? 'インデックス' : sub === 'dependencies' ? '依存' : '設定'}</span>
  </PanelBar>
  <div class="scroll settings-body">
    <div class="settings-content">
      {#if sub === 'hotkeys'}
        <HotkeySettings />
      {:else if sub === 'menus'}
        <MenuSettings />
      {:else if sub === 'rules'}
        <RuleSettings />
      {:else if sub === 'folders'}
        <SortSettings />
      {:else if sub === 'network' && network}
        <NetworkSettings {...network} />
      {:else if sub === 'index' && index}
        <IndexSettings {...index} />
      {:else if sub === 'dependencies' && depOs}
        <DependencySettings os={depOs} />
      {:else}
        <Section title="操作" class="settings-operations">
          <SettingRow name="ホットキー" class="settings-operation-row settings-link-hotkeys" onclick={() => (sub = 'hotkeys')}>
            {#snippet control()}
              <span class="settings-operation-icon" aria-hidden="true"><Keyboard size={16} /><ChevronRight size={18} /></span>
            {/snippet}
          </SettingRow>
          <SettingRow name="メニュー" description="上端の行、右クリック、≡" class="settings-operation-row settings-link-menus" onclick={() => (sub = 'menus')}>
            {#snippet control()}
              <span class="settings-operation-icon" aria-hidden="true"><SquareMenu size={16} /><ChevronRight size={18} /></span>
            {/snippet}
          </SettingRow>
          <SettingRow name="見た目のルール" description="ファイルとフォルダのアイコンと色" class="settings-operation-row settings-link-rules" onclick={() => (sub = 'rules')}>
            {#snippet control()}
              <span class="settings-operation-icon" aria-hidden="true"><Palette size={16} /><ChevronRight size={18} /></span>
            {/snippet}
          </SettingRow>
          <SettingRow name="フォルダを先に並べる" description="並び替えの項目ごと" class="settings-operation-row settings-link-folders" onclick={() => (sub = 'folders')}>
            {#snippet control()}
              <span class="settings-operation-icon" aria-hidden="true"><ArrowDownUp size={16} /><ChevronRight size={18} /></span>
            {/snippet}
          </SettingRow>
          {#if network}
            <SettingRow name="ネットワークの場所" description="並べ替えと、追加・編集" class="settings-operation-row settings-link-network" onclick={() => (sub = 'network')}>
              {#snippet control()}
                <span class="settings-operation-icon" aria-hidden="true"><Network size={16} /><ChevronRight size={18} /></span>
              {/snippet}
            </SettingRow>
          {/if}
          {#if index}
            <SettingRow name="インデックス" description="入れないものと、作り直し" class="settings-operation-row settings-link-index" onclick={() => (sub = 'index')}>
              {#snippet control()}
                <span class="settings-operation-icon" aria-hidden="true"><FolderSearch size={16} /><ChevronRight size={18} /></span>
              {/snippet}
            </SettingRow>
          {/if}
          {#if depOs}
            <SettingRow name="依存" description="インストールしておくと便利なコマンド" class="settings-operation-row settings-link-dependencies" onclick={() => (sub = 'dependencies')}>
              {#snippet control()}
                <span class="settings-operation-icon" aria-hidden="true"><Package size={16} /><ChevronRight size={18} /></span>
              {/snippet}
            </SettingRow>
          {/if}
          {#if depOs}<AutostartSetting {notify} />{/if}
        </Section>

        {#if android}
          <Section title="振動" class="settings-haptics">
            <SettingRow name="長押しで振動" class="settings-haptics-row">
              {#snippet control()}
                <Toggle checked={settings.haptics} label="長押しでメニューを出すときに振動する" onchange={(on) => (settings.haptics = on)} />
              {/snippet}
            </SettingRow>
          </Section>
        {/if}

        <Section title="ビュー" class="settings-views">
          {#if android}
            <SettingRow name="右スワイプで出す画面" description="画面の左の端から右へスワイプしたときに出す画面" class="settings-swipe-view">
              {#snippet control()}
                <select class="select" aria-label="右スワイプで出す画面" value={settings.views.swipe} onchange={(ev) => (settings.views = { ...settings.views, swipe: ev.currentTarget.value })}>
                  {#each VIEWS.filter((x) => x.drawer) as v (v.id)}<option value={v.id}>{v.label}</option>{/each}
                </select>
              {/snippet}
            </SettingRow>
          {:else}
            {#each VIEWS as v (v.id)}
              <SettingRow name={v.label} description="画面に出す" class="settings-view-row">
                {#snippet control()}
                  <Toggle checked={viewShown(settings.views, v.id)} label={`${v.label}を出す`} onchange={(on) => setViewShown(v.id, on)} />
                {/snippet}
              </SettingRow>
            {/each}
          {/if}
        </Section>

        <Section title="設定ファイル (JSONC)" class="settings-config">
          <SettingRow name="settings.jsonc" description={configPath ?? 'Tauri 環境で自動保存されます'} class="settings-config-row">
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
          {#if isTauri()}<DiagnosticsSettings {android} {notify} />{/if}
        </Section>
      {/if}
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
  .settings-operation-icon {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--text-muted);
  }
  .settings-config-actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
</style>
