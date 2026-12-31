<script lang="ts">
  import { untrack } from 'svelte';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Trash from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import Button from '@3pino/ui-kit-web/Button.svelte';
  import IconButton from '@3pino/ui-kit-web/IconButton.svelte';
  import Modal from '@3pino/ui-kit-web/Modal.svelte';
  import Section from '@3pino/ui-kit-web/Section.svelte';
  import Select from '@3pino/ui-kit-web/Select.svelte';
  import SettingRow from '@3pino/ui-kit-web/SettingRow.svelte';
  import Slider from '@3pino/ui-kit-web/Slider.svelte';
  import SortableList from '@3pino/ui-kit-web/SortableList.svelte';
  import TextInput from '@3pino/ui-kit-web/TextInput.svelte';
  import Toggle from '@3pino/ui-kit-web/Toggle.svelte';
  import IconPicker from './IconPicker.svelte';
  import { settings } from '../lib/settings.svelte';
  import { CHOICES, defaultRules, DIM_OPACITY, editedRule, FIELD_LABEL, hueColor, moveRule, newRule, OP_LABEL, type AppearanceRule, type RuleCondition, type RuleField, type RuleLook, type RuleOp } from '../lib/rules';
  import Icon from '@3pino/ui-kit-web/Icon.svelte';
  import { iconOf } from '../lib/ruleIcons';

  // 設定の「見た目のルール」: 条件に合うファイル・フォルダに、一覧のアイコン・色・不透明度を与える。
  // 条件は、すべてに合うとき（AND）に当たる。ルールは上のものほど優先（見た目の項目ごとに、最初に当たったものを使う）。
  // 並べ替え・使う／使わないは共通の SortableList で、すぐ保存される。ルールの中身は、「編集」を押すとダイアログで、
  // コピーを編集する（「保存」で反映。「キャンセル」・Esc・外を押すと、捨てる）。

  let { addBack }: { addBack?: (run: () => void) => () => void } = $props();

  const rules = $derived(settings.rules);
  let draft = $state<AppearanceRule | null>(null);
  let isNew = $state(false);
  let confirmReset = $state(false);

  /** ダイアログの「戻る」の層を足す。返す関数で外す */
  function dialogLayer(add: (run: () => void) => () => void, close: () => void): () => void {
    let off: (() => void) | undefined;
    let cancelled = false;
    // 画面を表示し直したときも、親の画面の層より後（上）に足すため、効果の処理が終わるまで待つ
    queueMicrotask(() => {
      if (!cancelled) off = add(close);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }

  $effect(() => (confirmReset && addBack ? untrack(() => dialogLayer(addBack, () => (confirmReset = false))) : undefined));
  $effect(() => (draft && addBack ? untrack(() => dialogLayer(addBack, () => (draft = null))) : undefined));

  /** 色の決め方（色の設定を切っているときも、選択は一時記憶しておく） */
  let colorKind = $state<'hue' | 'color'>('hue');

  const DEFAULT_HUE = 0;
  const DEFAULT_COLOR = '#777777';

  const newId = (): string => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
  const save = (list: AppearanceRule[]): void => {
    settings.rules = list;
  };
  function update(id: string, patch: Partial<AppearanceRule>): void {
    save(rules.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }
  function move(id: string, to: number): void {
    const next = moveRule(rules, id, to);
    if (next !== rules) save(next);
  }
  /** ルールを、初めからのもの（defaultRules）に戻す。自分で足したルールは消える */
  function resetRules(): void {
    confirmReset = false;
    draft = null;
    save(defaultRules());
  }

  function startEdit(r: AppearanceRule, fresh = false): void {
    draft = $state.snapshot(r) as AppearanceRule;
    isNew = fresh;
    colorKind = r.look.color ? 'color' : 'hue';
  }
  const addRule = (): void => startEdit(newRule(newId()), true);
  function saveDraft(): void {
    const d = draft;
    if (!d) return;
    const look: RuleLook = {};
    if (d.look.icon) look.icon = d.look.icon;
    if (d.look.color) look.color = d.look.color;
    else if (d.look.hue !== undefined) look.hue = d.look.hue;
    if (d.look.opacity) look.opacity = true;
    const next: AppearanceRule = { ...d, look };
    save(isNew ? [...rules, next] : rules.map((r) => (r.id === next.id ? editedRule(r, next) : r)));
    draft = null;
  }
  function removeDraft(): void {
    if (!draft) return;
    const id = draft.id;
    save(rules.filter((r) => r.id !== id));
    draft = null;
  }

  function setCondition(i: number, patch: Partial<RuleCondition>): void {
    if (!draft) return;
    draft.conditions = draft.conditions.map((c, k) => {
      if (k !== i) return c;
      const next = { ...c, ...patch };
      const choices = CHOICES[next.field];
      if (choices) {
        next.op = 'is';
        if (!(next.value in choices)) next.value = Object.keys(choices)[0];
      } else if (CHOICES[c.field] && patch.field !== undefined) {
        next.value = '';
      }
      return next;
    });
  }
  const addCondition = (): void => {
    if (draft) draft.conditions = [...draft.conditions, { field: 'basename', op: 'contains', value: '' }];
  };
  const removeCondition = (i: number): void => {
    if (draft) draft.conditions = draft.conditions.filter((_, k) => k !== i);
  };
  function summary(r: AppearanceRule): string {
    if (r.name.trim() !== '') return r.name;
    if (r.conditions.length === 0) return '（条件なし）';
    return r.conditions.map((c) => `${FIELD_LABEL[c.field]}${c.not ? ' が' : ''} ${CHOICES[c.field]?.[c.value] ?? c.value}`).join(' かつ ');
  }

  const colorOn = $derived(draft !== null && (draft.look.color !== undefined || draft.look.hue !== undefined));
  function setColorOn(on: boolean): void {
    if (!draft) return;
    const { hue: _h, color: _c, ...rest } = draft.look;
    draft.look = on ? (colorKind === 'color' ? { ...rest, color: DEFAULT_COLOR } : { ...rest, hue: DEFAULT_HUE }) : rest;
  }
  function setColorKind(kind: 'hue' | 'color'): void {
    colorKind = kind;
    if (colorOn) setColorOn(true);
  }
  const lookColor = (l: RuleLook): string | undefined => l.color ?? (l.hue !== undefined ? hueColor(l.hue) : undefined);

  /** 2 つ以上のルールにある名前（同じ製品の、フォルダとファイルのルール） */
  const sharedNames = $derived.by(() => {
    const seen = new Set<string>();
    return new Set(rules.map(summary).filter((name) => seen.size === seen.add(name).size));
  });
  /** 同じ名前のルールがある、フォルダのルール。一覧で見分けられるように、印を付ける */
  const isMarkedFolder = (r: AppearanceRule): boolean => sharedNames.has(summary(r)) && r.conditions.some((c) => c.field === 'kind' && c.value === 'dir' && !c.not);
  const rowLabel = (r: AppearanceRule): string => (isMarkedFolder(r) ? `${summary(r)}（フォルダ）` : summary(r));
  const previewIcon = $derived(iconOf(draft?.look.icon));
  const FIELDS = Object.keys(FIELD_LABEL) as RuleField[];
  const OPS = Object.keys(OP_LABEL) as RuleOp[];
  const FIELD_OPTIONS = FIELDS.map((f) => ({ value: f, label: FIELD_LABEL[f] }));
  const OP_OPTIONS = OPS.map((o) => ({ value: o, label: OP_LABEL[o] }));
  const COLOR_MODE_OPTIONS: readonly { value: 'hue' | 'color'; label: string }[] = [
    { value: 'hue', label: '色相で決める' },
    { value: 'color', label: '色を指定する' },
  ];
  const choiceOptions = (field: RuleField) => Object.entries(CHOICES[field] ?? {}).map(([v, label]) => ({ value: v, label }));
</script>

<Section title="ルール" class="rules-list">
  <p class="muted rules-hint">条件に合うファイルとフォルダに、アイコン、色、不透明度を与えます。上のルールほど優先です。</p>
  {#if rules.length > 0}
    <SortableList items={rules} getId={(r) => r.id} getLabel={(r) => rowLabel(r)} onmove={move} class="rules-sortable">
      {#snippet row(r)}
        {@const icon = iconOf(r.look.icon)}
        <SettingRow name={summary(r)} class="rule-row">
          {#snippet control()}
            {#if isMarkedFolder(r)}<span class="rule-folder muted" role="img" aria-label="フォルダ" title="フォルダ"><Icon icon="folder" size={14} /></span>{/if}
            <span class="rule-sample" style:color={lookColor(r.look)} style:opacity={r.look.opacity ? DIM_OPACITY : undefined} aria-hidden="true">
              {#if icon && 'iconName' in icon}<Icon icon={icon.iconName} size={16} />{/if}
            </span>
            <IconButton class="rule-edit" label={`「${rowLabel(r)}」を編集`} title="編集" onclick={() => startEdit(r)}><Pencil size={16} /></IconButton>
            <Toggle checked={r.enabled} label={`「${rowLabel(r)}」を使う`} onchange={(on) => update(r.id, { enabled: on })} />
          {/snippet}
        </SettingRow>
      {/snippet}
    </SortableList>
  {:else}
    <p class="muted rules-empty">ルールはありません。</p>
  {/if}
  <div class="rules-actions">
    <Button class="rule-add" icon={Plus} onclick={addRule}>ルールを足す</Button>
    <Button class="rule-reset" icon={RotateCcw} onclick={() => (confirmReset = true)}>デフォルトに戻す</Button>
  </div>
</Section>

{#if confirmReset}
  <Modal title="デフォルトに戻す" width={420} onclose={() => (confirmReset = false)}>
    <p class="rules-confirm">見た目のルールを、初めのルールに戻します。自分で足したルールや、変更した内容は消えます。</p>
    <div class="modal-actions">
      <Button class="rule-reset-no" onclick={() => (confirmReset = false)}>キャンセル</Button>
      <Button class="rule-reset-yes" variant="danger" onclick={resetRules}>戻す</Button>
    </div>
  </Modal>
{/if}

{#if draft}
  {@const d = draft}
  <Modal title={isNew ? 'ルールを足す' : 'ルールの編集'} width={720} onclose={() => (draft = null)}>
    <div class="rule-editor scroll">
      <SettingRow name="名前（省略できます）">
        {#snippet control()}
          <TextInput class="rule-name" value={d.name} aria-label="ルールの名前" oninput={(ev) => (d.name = ev.currentTarget.value)} />
        {/snippet}
      </SettingRow>

      <h3 class="rule-sub">条件（すべてに合うとき）</h3>
      {#each d.conditions as c, i (i)}
        <div class="rule-cond" data-condition={i}>
          <Select class="rule-field" label="確認する項目" value={c.field} options={FIELD_OPTIONS} onchange={(v) => setCondition(i, { field: v })} />
          <Select class="rule-op" label="比べ方" value={c.op} disabled={CHOICES[c.field] !== undefined} options={OP_OPTIONS} onchange={(v) => setCondition(i, { op: v })} />
          {#if CHOICES[c.field]}
            <Select class="rule-value" label={FIELD_LABEL[c.field]} value={c.value} options={choiceOptions(c.field)} onchange={(v) => setCondition(i, { value: v })} />
          {:else}
            <TextInput class="rule-value" value={c.value} aria-label="値" placeholder={c.field === 'ext' ? '例: md（ドットなし）' : c.op === 'regex' ? '例: ^IMG_\\d+' : ''} spellcheck={false} oninput={(ev) => setCondition(i, { value: ev.currentTarget.value })} />
          {/if}
          <label class="rule-not"><input type="checkbox" checked={!!c.not} onchange={(ev) => setCondition(i, { not: ev.currentTarget.checked })} /> でない</label>
          <IconButton class="rule-cond-remove" label="この条件を削除" title="削除" onclick={() => removeCondition(i)}><X size={14} /></IconButton>
        </div>
      {/each}
      <div class="rules-actions">
        <Button class="rule-cond-add" icon={Plus} onclick={addCondition}>条件を足す</Button>
      </div>

      <h3 class="rule-sub">見た目</h3>
      <IconPicker value={d.look.icon} onpick={(name) => { d.look = { ...d.look, icon: name }; }} />

      <div class="rule-line rule-line-color">
        <label class="rule-line-on"><input class="rule-color-on" type="checkbox" checked={colorOn} onchange={(ev) => setColorOn(ev.currentTarget.checked)} /> 色を設定する</label>
        <Select class="rule-color-mode" label="色の決め方" value={colorKind} disabled={!colorOn} options={COLOR_MODE_OPTIONS} onchange={(v) => setColorKind(v)} />
        {#if colorKind === 'hue'}
          <Slider class="rule-hue" label="色相" min={0} max={360} disabled={!colorOn} value={d.look.hue ?? DEFAULT_HUE} format={(v) => `${v}°`} oninput={(v) => (d.look = { ...d.look, hue: v })} />
        {:else}
          <TextInput class="rule-color" value={d.look.color ?? DEFAULT_COLOR} disabled={!colorOn} aria-label="色" placeholder={`例: ${DEFAULT_COLOR}・tomato`} spellcheck={false} oninput={(ev) => (d.look = { ...d.look, color: ev.currentTarget.value })} />
        {/if}
      </div>
      <div class="rule-line rule-line-opacity">
        <label class="rule-line-on"><input class="rule-opacity-on" type="checkbox" checked={!!d.look.opacity} onchange={(ev) => (d.look = { ...d.look, opacity: ev.currentTarget.checked || undefined })} /> 半透明にする</label>
      </div>

      <div class="rule-preview" aria-label="見え方">
        <span class="muted">見え方:</span>
        <span class="rule-preview-item" style:color={lookColor(d.look)} style:opacity={d.look.opacity ? DIM_OPACITY : undefined}>
          {#if previewIcon && 'iconName' in previewIcon}<Icon icon={previewIcon.iconName} size={18} />{/if}
          名前
        </span>
      </div>

      <div class="rules-actions rule-editor-actions">
        {#if !isNew}<Button class="rule-remove" variant="danger" icon={Trash} onclick={removeDraft}>このルールを削除</Button>{/if}
        <span class="rule-editor-spacer"></span>
        <Button class="rule-cancel" onclick={() => (draft = null)}>キャンセル</Button>
        <Button class="rule-save" variant="primary" onclick={saveDraft}>保存</Button>
      </div>
    </div>
  </Modal>
{/if}

<style>
  .rules-hint,
  .rules-empty {
    margin: 0 0 var(--space-2);
    font-size: var(--fs-sm);
  }
  .rules-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin-top: var(--space-3);
  }
  .rule-editor-spacer {
    flex: 1;
  }
  .rules-confirm {
    margin: 0 0 var(--space-4);
  }
  .rule-folder {
    display: inline-flex;
  }
  .rule-sample {
    display: inline-flex;
    align-items: center;
    min-width: 16px;
  }
  .rule-editor {
    max-height: 75vh;
  }
  .rule-sub {
    margin: var(--space-4) 0 var(--space-2);
    font-size: var(--fs-base);
    font-weight: var(--fw-semibold);
  }
  .rule-cond {
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-2);
  }
  .rule-cond :global(.rule-field) {
    flex: none;
    width: 11.5em;
  }
  .rule-cond :global(.rule-op) {
    flex: none;
    width: 9.5em;
  }
  .rule-cond :global(.rule-value) {
    flex: 1;
    min-width: 6em;
  }
  .rule-not {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--fs-sm);
    white-space: nowrap;
  }
  .rule-line {
    display: flex;
    align-items: center;
    gap: var(--space-4);
    margin-top: var(--space-3);
  }
  .rule-line-on {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 11em;
  }
  .rule-line :global(.slider),
  .rule-line :global(.rule-color) {
    flex: 1;
    min-width: 0;
  }
  .rule-line :global(.rule-color-mode) {
    flex: none;
    width: 10em;
  }
  .rule-preview {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    margin-top: var(--space-3);
  }
  .rule-preview-item {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
  }
</style>
