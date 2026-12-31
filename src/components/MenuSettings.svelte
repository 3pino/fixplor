<script lang="ts">
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import SortableList from '@3pino/ui-kit-web/SortableList.svelte';
  import SegmentedButton from '@3pino/ui-kit-web/SegmentedButton.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import { isAndroid } from '@3pino/app-kit-web/core/platform';
  import { ENTRY_MENU_ITEMS, entryLayout, HEADER_ITEMS, headerLayout, menuOrder, POPUP_MENU_ITEMS, popupLayout, reorderMenu, setMenuHidden, setShowMode, showModeOf, SPACE_MENU_ITEMS, type MenuItemDef, type MenuLayout, type MenuLayouts, type ShowWhen } from '@3pino/explorer-kit';
  import { settings } from '../lib/settings.svelte';

  // 設定の「メニュー」: 上端の行の部品と、項目の右クリック・空きの右クリックに出す項目を、並べ替え・出す／出さないの切り替えで決める。
  // 並べ替えは共通の SortableList（行をドラッグ。行にフォーカスして上下キー）。出す条件（選んだ数・書けるか など）は、ここで決めない（出す項目でも、使えないときは出ない）。

  type Which = 'header' | 'entry' | 'space' | 'popup';
  const MENUS: { which: Which; title: string; items: readonly MenuItemDef[] }[] = [
    { which: 'header', title: '上端の行', items: HEADER_ITEMS },
    { which: 'entry', title: 'ファイルとフォルダを右クリック', items: ENTRY_MENU_ITEMS },
    { which: 'space', title: '空きを右クリック', items: SPACE_MENU_ITEMS },
    { which: 'popup', title: '≡ メニュー', items: POPUP_MENU_ITEMS },
  ];

  /** 上端の行・≡・項目の右クリックは、決めていなければ既定（出さない項目がある）。空きの右クリックは、全部出す */
  const layoutOf = (which: Which): MenuLayout | undefined => (which === 'header' ? headerLayout(settings.menus.header, isAndroid()) : which === 'popup' ? popupLayout(settings.menus.popup) : which === 'entry' ? entryLayout(settings.menus.entry) : settings.menus[which]);
  const defaultsOf = (items: readonly MenuItemDef[]): string[] => items.map((i) => i.id);
  function rows(which: Which, items: readonly MenuItemDef[]): { id: string; label: string; shown: boolean }[] {
    const hidden = new Set(layoutOf(which)?.hidden ?? []);
    return menuOrder(defaultsOf(items), layoutOf(which)).map((id) => ({ id, label: items.find((i) => i.id === id)?.label ?? id, shown: !hidden.has(id) }));
  }
  const save = (which: Which, layout: MenuLayout): void => {
    const next: MenuLayouts = { ...settings.menus, [which]: layout };
    settings.menus = next;
  };
  const move = (which: Which, items: readonly MenuItemDef[], id: string, to: number): void => save(which, reorderMenu(defaultsOf(items), layoutOf(which), id, to));
  const show = (which: Which, id: string, on: boolean): void => save(which, setMenuHidden(layoutOf(which), id, !on));
  /** 上端の行の部品は、選んでいるかどうかで出し分けられる */
  type Mode = 'hidden' | ShowWhen | 'always';
  const MODES: { value: Mode; label: string }[] = [
    { value: 'hidden', label: '非表示' },
    { value: 'normal', label: '通常時表示' },
    { value: 'selected', label: '選択時表示' },
    { value: 'always', label: '表示' },
  ];
  const setMode = (id: string, mode: Mode): void => save('header', setShowMode(layoutOf('header'), id, mode));
  const reset = (which: Which): void => {
    const { [which]: _gone, ...rest } = settings.menus;
    settings.menus = rest;
  };
</script>

{#each MENUS as m (m.which)}
  <Section title={m.title} class={`menu-settings menu-settings-${m.which}`}>
    <SortableList items={rows(m.which, m.items)} getId={(r) => r.id} getLabel={(r) => r.label} onmove={(id, to) => move(m.which, m.items, id, to)} class="menu-settings-list">
      {#snippet row(r)}
        <SettingRow name={r.label}>
          {#snippet control()}
            {#if m.which === 'header'}
              <SegmentedButton class="menu-settings-mode" options={MODES} value={showModeOf(layoutOf('header'), r.id)} label={`${r.label}を表示するとき`} onchange={(v) => setMode(r.id, v)} />
            {:else}
              <Toggle checked={r.shown} label={`${r.label}を表示`} onchange={(on) => show(m.which, r.id, on)} />
            {/if}
          {/snippet}
        </SettingRow>
      {/snippet}
    </SortableList>
    <div class="menu-settings-actions">
      <Button class="menu-settings-reset" icon={RotateCcw} onclick={() => reset(m.which)}>項目を既定に戻す</Button>
    </div>
  </Section>
{/each}

<style>
  /* 出し方の 4 つの選択肢。狭い画面では折り返す */
  :global(.menu-settings-mode) {
    flex-wrap: wrap;
    font-size: var(--fs-sm);
  }
  .menu-settings-actions {
    display: flex;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
</style>
