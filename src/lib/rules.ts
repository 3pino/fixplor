import type { Entry } from '@3pino/explorer-kit';
import { wslText } from './fs/mapping';

// 見た目のルール: 条件に合うファイル・フォルダに、アイコン・色・不透明度を与える（設定の「見た目のルール」）。画面に依らない。
// 条件は、すべてに合うとき（AND）に、そのルールが当たる。ルールは上のものほど優先（見た目の項目ごとに、最初に当たったルールの値を使う）。

export type RuleField = 'kind' | 'link' | 'hidden' | 'basename' | 'stem' | 'ext' | 'path';

/** 見た目のルールを当てる項目（一覧の項目のうち、条件で比べるもの） */
export type RuleTarget = Pick<Entry, 'name' | 'path' | 'kind'> & Partial<Pick<Entry, 'symlink' | 'broken' | 'shortcut' | 'iconKind' | 'hidden'>>;
export type RuleOp = 'is' | 'contains' | 'startsWith' | 'endsWith' | 'regex';

export type RuleCondition = {
  field: RuleField;
  op: RuleOp;
  value: string;
  not?: boolean;
};

/** 隠しファイルなど「薄くする」指定が true のときの不透明度 */
export const DIM_OPACITY = 0.55;

export type RuleLook = {
  /** アイコンの名前（ruleIcons.ts の一覧。`logo` はアプリのロゴ） */
  icon?: string;
  /** 色相（0〜360）。アプリの色と同じ明るさ・濃さで、この色相の色にする */
  hue?: number;
  color?: string;
  /** true のとき項目を薄く表示する */
  opacity?: boolean;
};

export type AppearanceRule = {
  id: string;
  name: string;
  enabled: boolean;
  conditions: RuleCondition[];
  look: RuleLook;
};

export const FIELD_LABEL: Record<RuleField, string> = { kind: '種類', link: 'リンク', hidden: '隠しファイル', basename: '名前（拡張子を含む）', stem: '名前（拡張子を除く）', ext: '拡張子', path: 'パス' };
export const OP_LABEL: Record<RuleOp, string> = { is: 'と等しい', contains: 'を含む', startsWith: 'で始まる', endsWith: 'で終わる', regex: '正規表現に合う' };
export const KIND_LABEL = { dir: 'フォルダ', file: 'ファイル' } as const;
export const LINK_LABEL = { symlink: 'シンボリックリンク', broken: '切れたシンボリックリンク' } as const;
export const HIDDEN_LABEL = { true: 'はい', false: 'いいえ' } as const;
/** 値を選ぶ条件（比べ方は「と等しい」だけ）の、選べる値 */
export const CHOICES: Partial<Record<RuleField, Record<string, string>>> = { kind: KIND_LABEL, link: LINK_LABEL, hidden: HIDDEN_LABEL };

/** 項目から、条件で比べる値を取り出す（拡張子は、ドットなし。ドットで始まるだけの名前（.env）は、拡張子なし） */
export function fieldValue(e: RuleTarget, field: RuleField): string {
  switch (field) {
    case 'kind':
      return (e.iconKind ?? e.kind) === 'dir' ? 'dir' : 'file';
    case 'link':
      return e.broken ? 'broken' : e.symlink || e.shortcut ? 'symlink' : '';
    case 'hidden':
      return e.hidden || e.name.startsWith('.') ? 'true' : 'false';
    case 'basename':
      return e.name;
    case 'path':
      return e.path;
    case 'stem':
    case 'ext': {
      // フォルダは、拡張子なし（`my.folder` の `folder` は拡張子ではない）
      const dot = e.kind === 'dir' ? -1 : e.name.lastIndexOf('.');
      if (dot <= 0) return field === 'stem' ? e.name : '';
      return field === 'stem' ? e.name.slice(0, dot) : e.name.slice(dot + 1);
    }
  }
}

const regexes = new Map<string, RegExp | null>();
function regexOf(source: string): RegExp | null {
  if (regexes.has(source)) return regexes.get(source)!;
  let re: RegExp | null = null;
  try {
    re = new RegExp(source, 'i');
  } catch {
    re = null;
  }
  if (regexes.size > 200) regexes.clear();
  regexes.set(source, re);
  return re;
}

/** Whether one condition fits the item. A broken regular expression never fits, with or without `not` */
export function matchesCondition(e: RuleTarget, c: RuleCondition): boolean {
  const v = fieldValue(e, c.field);
  // A WSL path also fits in the form that is shown and copied (`\\wsl.localhost\…`)
  const shown = c.field === 'path' ? wslText(v) : null;
  const values = shown === null ? [v] : [v, shown];
  let hit: boolean;
  if (c.op === 'regex') {
    const re = regexOf(c.value);
    if (!re) return false;
    hit = values.some((x) => re.test(x));
  } else {
    const b = c.value.toLowerCase();
    hit = values.some((x) => {
      const a = x.toLowerCase();
      return c.op === 'is' ? a === b : c.op === 'contains' ? a.includes(b) : c.op === 'startsWith' ? a.startsWith(b) : a.endsWith(b);
    });
  }
  return c.not ? !hit : hit;
}

/** ルールが、項目に当たるか（使っていない・条件が空のルールは、当たらない） */
export function matchesRule(e: RuleTarget, rule: AppearanceRule): boolean {
  return rule.enabled && rule.conditions.length > 0 && rule.conditions.every((c) => matchesCondition(e, c));
}

/** 項目に当たるルールの見た目を、上から重ねる（見た目の項目ごとに、最初に決まったものを使う）。何も当たらなければ null */
export function lookOf(e: RuleTarget, rules: readonly AppearanceRule[]): RuleLook | null {
  let out: RuleLook | null = null;
  for (const r of rules) {
    if (!matchesRule(e, r)) continue;
    out ??= {};
    const l = r.look;
    if (out.icon === undefined && l.icon) out.icon = l.icon;
    if (out.color === undefined && out.hue === undefined) {
      if (l.color) out.color = l.color;
      else if (l.hue !== undefined) out.hue = l.hue;
    }
    if (out.opacity === undefined && l.opacity) out.opacity = true;
  }
  return out;
}

/** 色相から作る色。明るさは、アプリの色（app.css の --rule-l）に合わせる */
export const hueColor = (hue: number): string => `oklch(var(--rule-l, 0.6) 0.13 ${Math.round(hue)})`;

// ---- 保存した値を読む（壊れた項目は捨てる） ----

const FIELDS: readonly RuleField[] = ['kind', 'link', 'hidden', 'basename', 'stem', 'ext', 'path'];
const OPS: readonly RuleOp[] = ['is', 'contains', 'startsWith', 'endsWith', 'regex'];

function readCondition(x: unknown): RuleCondition | null {
  const o = x as Partial<RuleCondition> | null;
  if (!o || typeof o !== 'object' || !FIELDS.includes(o.field as RuleField) || !OPS.includes(o.op as RuleOp) || typeof o.value !== 'string') return null;
  return { field: o.field as RuleField, op: o.op as RuleOp, value: o.value, ...(o.not ? { not: true } : {}) };
}

function readLook(x: unknown): RuleLook {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const look: RuleLook = {};
  if (typeof o.icon === 'string' && o.icon !== '') look.icon = o.icon;
  if (typeof o.hue === 'number' && Number.isFinite(o.hue)) look.hue = Math.max(0, Math.min(360, o.hue));
  if (typeof o.color === 'string' && o.color.trim() !== '') look.color = o.color.trim();
  if (o.opacity === true || (typeof o.opacity === 'number' && Number.isFinite(o.opacity) && o.opacity < 1)) look.opacity = true;
  return look;
}

export function parseRules(raw: string | null): AppearanceRule[] {
  if (raw === null) return [];
  try {
    const list: unknown = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.flatMap((x): AppearanceRule[] => {
      const o = x as Partial<AppearanceRule> | null;
      if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !Array.isArray(o.conditions)) return [];
      const conditions = o.conditions.map(readCondition).filter((c): c is RuleCondition => c !== null);
      return [{ id: o.id, name: typeof o.name === 'string' ? o.name : '', enabled: o.enabled !== false, conditions, look: readLook(o.look) }];
    });
  } catch {
    return [];
  }
}

/**
 * 初めから入っているルール（「デフォルトに戻す」でこの状態になる）。上のものほど優先:
 * よくあるフォルダ・.git・.github のアイコン → 隠しファイルを薄く → フォルダ全般（folder、色相 104） → ファイルの種類（名前で決まるもの → 拡張子で決まるもの） → 画像・PDF・その他のファイル（表示はこの設定に任せる）。
 * 見た目の項目ごとに最初に当たったものを使うので、Desktop は「monitor で、色相 104」になる
 */
export function defaultRules(): AppearanceRule[] {
  const dir = (stem: string): RuleCondition[] => [
    { field: 'kind', op: 'is', value: 'dir' },
    { field: 'stem', op: 'is', value: stem },
  ];
  const dirAny = (stems: string[]): RuleCondition[] => [
    { field: 'kind', op: 'is', value: 'dir' },
    { field: 'stem', op: 'regex', value: `^(${stems.join('|')})$` },
  ];
  const named = (name: string, stem: string, icon: string, also: string[] = []): AppearanceRule => ({ id: `default-${stem}`, name, enabled: true, conditions: also.length === 0 ? dir(stem) : dirAny([stem, ...also]), look: { icon } });
  /** 名前（拡張子を含む）が、一覧のどれかで終わる（`.bashrc`・`foo.yml`。ドットは文字のドットとして扱う） */
  const endsWith = (list: string[]): RuleCondition[] => [{ field: 'basename', op: 'regex', value: `(^|\\.)(${list.map((s) => s.replace(/\./g, '\\.')).join('|')})$` }];
  const ext = (list: string[]): RuleCondition[] => [{ field: 'ext', op: 'regex', value: `^(${list.join('|')})$` }];
  const exactly = (list: string[]): RuleCondition[] => [{ field: 'basename', op: 'regex', value: `^(${list.map((s) => s.replace(/\./g, '\\.')).join('|')})$` }];
  const kind = (id: string, name: string, conditions: RuleCondition[], look: RuleLook): AppearanceRule => ({ id: `default-${id}`, name, enabled: true, conditions, look });
  return [
    named('Desktop', 'desktop', 'monitor'),
    named('Downloads', 'downloads', 'download', ['download']),
    named('Documents', 'documents', 'file-text'),
    named('Pictures', 'pictures', 'image'),
    named('Music', 'music', 'headphones'),
    named('Videos', 'videos', 'video', ['movies']),
    named('Library', 'library', 'book'),
    named('Public', 'public', 'building'),
    kind('git-dir', '.git', dir('.git'), { icon: 'brand-git' }),
    kind('github-dir', '.github', dir('.github'), { icon: 'brand-github' }),
    // 3pino Works のアプリ名（先頭一致）のフォルダに、それぞれのロゴと色を与える
    kind('app-disnans', 'Disnans', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'disnans' }], { icon: 'disnans-logo', hue: 248 }),
    kind('app-fixplor', 'Fixplor', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'fixplor' }], { icon: 'fixplor-logo', hue: 104 }),
    kind('app-kakiume', 'Kakiume', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'kakiume' }], { icon: 'kakiume-logo', hue: 8 }),
    kind('app-pinohub', 'Pinohub', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'pinohub' }], { icon: 'pinohub-logo', hue: 170 }),
    kind('app-offsave', 'Offsave', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'offsave' }], { icon: 'offsave-logo', hue: 144 }),
    // リンク・ショートカット。フォルダへのリンクと切れたリンクは、フォルダやファイルの種類より優先する
    kind('link-broken', '切れたシンボリックリンク', [{ field: 'link', op: 'is', value: 'broken' }], { icon: 'link-2-off' }),
    kind('link-dir', 'フォルダへのシンボリックリンク', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'link', op: 'is', value: 'symlink' }], { icon: 'folder-symlink' }),
    { id: 'default-hidden', name: '隠しファイル', enabled: true, conditions: [{ field: 'hidden', op: 'is', value: 'true' }], look: { opacity: true } },
    // フォルダ全般（色相 104 は、アプリの色）。下のファイルのルールより前にあるので、フォルダはどれも folder になる
    kind('folder', 'フォルダ', [{ field: 'kind', op: 'is', value: 'dir' }], { icon: 'folder', hue: 104 }),
    // ファイルの種類。名前で決まるもの（AI の指示・Playwright）を、拡張子で決まるものより前におく
    kind('agents', 'AGENTS.md', exactly(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'copilot-instructions.md', 'QWEN.md', 'CONVENTIONS.md']), { icon: 'bot' }),
    kind('playwright', 'Playwright', [{ field: 'basename', op: 'startsWith', value: 'playwright.config.' }], { icon: 'brand-playwright', hue: 143 }),
    kind('markdown', 'Markdown', ext(['md', 'mdx', 'markdown', 'rmd']), { icon: 'brand-markdown', color: 'var(--text)' }),
    kind('python', 'Python', endsWith(['py.typed', 'py', 'pyc', 'pyd', 'pyi', 'pyo', 'pyw', 'pyx', 'pxi', 'pxd']), { icon: 'brand-python', hue: 82 }),
    kind('docker', 'Docker', endsWith(['dockerfile', 'dockerignore']), { icon: 'brand-docker', hue: 254 }),
    kind(
      'settings',
      '設定ファイル',
      endsWith(['bash_profile', 'bashrc', 'clang-format', 'clang-tidy', 'ds_store', 'gitconfig', 'luacheckrc', 'luaurc', 'pylintrc', 'zprofile', 'zshenv', 'zshrc', 'config', 'Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props', 'bat', 'cfg', 'conf', 'ini', 'yaml', 'yml']),
      { icon: 'settings' },
    ),
    kind('video', '動画', ext(['3gp', 'cast', 'm4v', 'mkv', 'mov', 'mp4', 'ogv', 'ogx', 'webm', 'wmv']), { icon: 'film', hue: 62 }),
    kind('audio', '音声', ext(['aac', 'aif', 'aiff', 'ape', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'pcm', 'spx', 'wav', 'wma', 'wv', 'wvc']), { icon: 'eighth-notes', hue: 240 }),
    kind('archive', 'アーカイブ', ext(['7z', 'bz', 'bz2', 'bz3', 'gz', 'rar', 'tgz', 'txz', 'xz', 'zip', 'zst']), { icon: 'folder-archive', hue: 76 }),
    kind('database', 'データベース', ext(['sql', 'sqlite', 'sqlite3']), { icon: 'database' }),
    kind('spreadsheet', '表計算', ext(['xls', 'xlsx', 'xlsm', 'xlsb', 'xltx', 'xltm', 'xlt', 'ods', 'fods']), { icon: 'file-spreadsheet', hue: 155 }),
    kind('table', 'CSV, TSV', ext(['csv', 'tsv']), { icon: 'table', hue: 145 }),
    kind('document', 'ワードプロセッサ', ext(['doc', 'docx', 'docm', 'dotx', 'dotm', 'dot', 'odt', 'fodt']), {icon: 'file-text', hue: 260}),
    kind('presentation', 'プレゼンテーション', ext(['ppt', 'pptx', 'pptm', 'potx', 'potm', 'pot', 'ppsx', 'ppsm', 'pps', 'odp', 'fodp']), {icon: 'file-chart-pie', hue: 227}),
    kind('json', 'JSON', ext(['cson', 'json', 'jsonc', 'jsonl']), { icon: 'braces', hue: 109 }),
    kind('ebook', '電子書籍', ext(['ebook', 'epub', 'mobi']), { icon: 'book-open', hue: 70 }),
    kind('sha', 'sha', ext(['sha1', 'sha224', 'sha256', 'sha384', 'sha512']), {icon: 'shield-check'}),
    { id: 'default-image', name: '画像', enabled: true, conditions: ext(['png', 'jpe?g', 'gif', 'webp', 'svgz?', 'bmp', 'avif', 'ico']), look: { icon: 'image' } },
    { id: 'default-pdf', name: 'PDF', enabled: true, conditions: [{ field: 'ext', op: 'is', value: 'pdf' }], look: { icon: 'file-text' } },
    kind('link-file', 'ファイルへのシンボリックリンク', [{ field: 'kind', op: 'is', value: 'file' }, { field: 'link', op: 'is', value: 'symlink' }], { icon: 'file-symlink' }),
    { id: 'default-file', name: 'ファイル', enabled: true, conditions: [{ field: 'kind', op: 'is', value: 'file' }], look: { icon: 'file' } },
  ];
}

/** あとから初めのルールに足したものの id と、入れる場所（その id のルールの前）。保存済みのルールに無ければ、そこへ入れる（不要なら、無効にする） */
const ADDED_LATER: [id: string, before: string][] = [
  ['default-app-disnans', 'default-folder'],
  ['default-app-fixplor', 'default-folder'],
  ['default-app-kakiume', 'default-folder'],
  ['default-app-pinohub', 'default-folder'],
  ['default-app-offsave', 'default-folder'],
  ['default-link-broken', 'default-folder'],
  ['default-link-dir', 'default-folder'],
  ['default-link-file', 'default-file'],
];

/** 初めのルールのうち、あとから条件を広げたもの（条件が初めのままなら、新しい条件にする）。Android の Download・Movies */
const WIDENED: Record<string, string> = { 'default-downloads': 'downloads', 'default-videos': 'videos' };

export function withAddedDefaults(saved: AppearanceRule[]): AppearanceRule[] {
  const defaults = defaultRules();
  const byId = new Map(defaults.map((r) => [r.id, r]));
  let out = saved
    // ショートカット（.lnk）専用ルールはシンボリックリンクのルールへ統合されたので、未編集なら外す
    .filter((r) => !(r.id === 'default-shortcut' && r.conditions.length === 1 && r.conditions[0].field === 'ext' && r.conditions[0].op === 'regex' && r.conditions[0].value === '^(lnk)$'))
    .map((r) => {
      if (r.id === 'default-hidden' && r.conditions.length === 1 && r.conditions[0].field === 'basename' && r.conditions[0].op === 'startsWith' && r.conditions[0].value === '.' && !r.conditions[0].not) {
        return { ...r, conditions: byId.get('default-hidden')!.conditions };
      }
      const stem = WIDENED[r.id];
      const old = stem && r.conditions.length === 2 && r.conditions[0].field === 'kind' && r.conditions[0].value === 'dir' && !r.conditions[0].not && r.conditions[1].field === 'stem' && r.conditions[1].op === 'is' && r.conditions[1].value === stem && !r.conditions[1].not;
      return old ? { ...r, conditions: byId.get(r.id)!.conditions } : r;
    });
  for (const [id, before] of ADDED_LATER) {
    if (out.some((r) => r.id === id)) continue;
    const at = out.findIndex((r) => r.id === before);
    if (at < 0) continue;
    out = [...out.slice(0, at), byId.get(id)!, ...out.slice(at)];
  }
  return out.length === saved.length && out.every((r, i) => r === saved[i]) ? saved : out;
}

export function newRule(id: string): AppearanceRule {
  return { id, name: '', enabled: true, conditions: [{ field: 'kind', op: 'is', value: 'dir' }], look: {} };
}
