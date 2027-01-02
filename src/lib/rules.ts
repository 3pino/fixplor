import { parentOf, type Entry } from '@3pino/explorer-kit';
import { isWindowsPath, wslText } from './fs/mapping';

// 条件は、すべてに合うとき（AND）に、そのルールが当たる。ルールは上のものほど優先（見た目の項目ごとに、最初に当たったルールの値を使う）。

export type RuleField = 'kind' | 'link' | 'hidden' | 'basename' | 'stem' | 'ext' | 'path' | 'parent';

export type RuleTarget = Pick<Entry, 'name' | 'path' | 'kind'> & Partial<Pick<Entry, 'symlink' | 'broken' | 'shortcut' | 'iconKind' | 'hidden'>>;
export type RuleOp = 'is' | 'contains' | 'startsWith' | 'endsWith' | 'regex';

export type RuleCondition = {
  field: RuleField;
  op: RuleOp;
  value: string;
  not?: boolean;
};

/** `opacity` が true の項目の不透明度 */
export const DIM_OPACITY = 0.55;

export type RuleLook = {
  /** ruleIcons.ts の一覧の名前 */
  icon?: string;
  /** 色相（0〜360）。アプリの色と同じ明るさ・濃さで、この色相の色にする */
  hue?: number;
  color?: string;
  opacity?: boolean;
};

export type AppearanceRule = {
  id: string;
  name: string;
  enabled: boolean;
  conditions: RuleCondition[];
  look: RuleLook;
  /**
   * ルールの id。そのどれかが当たる項目には、このルールを当てない。初めのルールにだけ付く:
   * 更新で入れたルールは利用者が足した・変えたルールに、利用者のフォルダの名前を持つルールは利用者のフォルダのルールに譲る
   */
  givesWayTo?: string[];
};

/** 「親フォルダ」の条件の `~`。ホームの無い場所（ネットワーク・SD カード）は null */
export type RuleHome = {
  /** ホームの画面のパス。Android は内部ストレージのいちばん上（''） */
  dir: string;
  /** OS が利用者のフォルダに指定している場所 */
  userDirs: readonly string[];
} | null;

export const FIELD_LABEL: Record<RuleField, string> = { kind: '種類', link: 'リンク', hidden: '隠しファイル', basename: '名前（拡張子を含む）', stem: '名前（拡張子を除く）', ext: '拡張子', path: 'パス', parent: '親フォルダ' };
export const OP_LABEL: Record<RuleOp, string> = { is: 'と等しい', contains: 'を含む', startsWith: 'で始まる', endsWith: 'で終わる', regex: '正規表現に合う' };
export const KIND_LABEL = { dir: 'フォルダ', file: 'ファイル' } as const;
export const LINK_LABEL = { symlink: 'シンボリックリンク', broken: '切れたシンボリックリンク' } as const;
export const HIDDEN_LABEL = { true: 'はい', false: 'いいえ' } as const;
/** 値を選ぶ条件（比べ方は「と等しい」だけ）の、選べる値 */
export const CHOICES: Partial<Record<RuleField, Record<string, string>>> = { kind: KIND_LABEL, link: LINK_LABEL, hidden: HIDDEN_LABEL };

/** 拡張子はドットなし。ドットで始まるだけの名前（.env）は、拡張子なし */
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
    case 'parent':
      return parentOf(e.path);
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

/**
 * ホームの下を `~` で書いた形。ルールはデバイスの間で同期するので、ホームのパスを書かずに指せるようにする。
 * OS が利用者のフォルダに指定した場所は、OneDrive などに移っていても、`~` の直下と同じに扱う（本当の利用者のフォルダを、同じ名前の他のフォルダと区別するため）
 */
function homeForms(e: RuleTarget, home: NonNullable<RuleHome>): string[] {
  const fold = isWindowsPath(home.dir) ? (s: string) => s.toLowerCase() : (s: string) => s;
  const parent = parentOf(e.path);
  const below = home.dir === '' ? '' : `${home.dir}/`;
  const forms: string[] = [];
  if (fold(parent) === fold(home.dir)) forms.push('~');
  else if (fold(parent).startsWith(fold(below))) forms.push(`~/${parent.slice(below.length)}`);
  if (home.userDirs.some((d) => fold(d) === fold(e.path))) forms.push('~');
  return forms;
}

/** Whether one condition fits the item. A broken regular expression never fits, with or without `not` */
export function matchesCondition(e: RuleTarget, c: RuleCondition, home: RuleHome = null): boolean {
  const v = fieldValue(e, c.field);
  const values = [v];
  // A WSL path also fits in the form that is shown and copied (`\\wsl.localhost\…`)
  const shown = c.field === 'path' || c.field === 'parent' ? wslText(v) : null;
  if (shown !== null) values.push(shown);
  if (c.field === 'parent' && home) values.push(...homeForms(e, home));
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

/** 使っていないルールと、条件が空のルールは当たらない */
export function matchesRule(e: RuleTarget, rule: AppearanceRule, home: RuleHome = null): boolean {
  return rule.enabled && rule.conditions.length > 0 && rule.conditions.every((c) => matchesCondition(e, c, home));
}

/** 見た目の項目ごとに、上のルールから最初に決まったものを使う。譲る相手が当たっているルールは飛ばす */
export function lookOf(e: RuleTarget, rules: readonly AppearanceRule[], home: RuleHome = null): RuleLook | null {
  const hits = rules.filter((r) => matchesRule(e, r, home));
  let out: RuleLook | null = null;
  for (const r of hits) {
    if (r.givesWayTo?.some((id) => hits.some((h) => h.id === id))) continue;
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

/** 明るさは、アプリの色（app.css の --rule-l）に合わせる */
export const hueColor = (hue: number): string => `oklch(var(--rule-l, 0.6) 0.13 ${Math.round(hue)})`;

// 保存した値は、壊れた項目を捨てて読む

const FIELDS: readonly RuleField[] = ['kind', 'link', 'hidden', 'basename', 'stem', 'ext', 'path', 'parent'];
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
      const givesWayTo = Array.isArray(o.givesWayTo) ? o.givesWayTo.filter((id): id is string => typeof id === 'string') : [];
      return [{ id: o.id, name: typeof o.name === 'string' ? o.name : '', enabled: o.enabled !== false, conditions, look: readLook(o.look), ...(givesWayTo.length > 0 ? { givesWayTo } : {}) }];
    });
  } catch {
    return [];
  }
}

/** 製品のファイルのルールの条件。同じ製品のフォルダのルールと隣り合わせに並ぶので、フォルダには当てない */
const FILE_ONLY: RuleCondition = { field: 'kind', op: 'is', value: 'file' };
const isFileOnly = (c: RuleCondition): boolean => c.field === FILE_ONLY.field && c.op === FILE_ONLY.op && c.value === FILE_ONLY.value && !c.not;

/** 見た目の項目ごとに最初に当たったものを使うので、Desktop は「monitor で、色相 104」になる */
export function defaultRules(): AppearanceRule[] {
  const g = ruleGroups();
  const products = g.files.flatMap((f) => [f, ...g.dirs.filter((d) => d.id === `${f.id}-dir`)]);
  return [...g.places, g.linkBroken, ...g.git, ...products, ...g.apps, g.linkDir, g.hidden, ...g.named, g.folder, ...g.others];
}

/** v0.1.87-beta.3 までの初めの並びの id。製品のフォルダとファイルが、リンク・フォルダ全般のルールの前後に分かれていた */
function formerOrder(g: ReturnType<typeof ruleGroups>): string[] {
  return [...g.places, ...g.git, ...g.dirs, ...g.apps, g.linkBroken, g.linkDir, g.hidden, ...g.named, g.folder, ...g.files, ...g.others].map((r) => r.id);
}

/** tint は色相。色相で表せない色は、CSS の色 */
type NamedFolder = [name: string, icon: string, tint: number | string, folders: string[]];

/**
 * 製品ではない、よくある名前のフォルダ（名前は Material Icon Theme のアイコン名。id は `default-folder-<名前>`）。当てる名前も Material Icon Theme に合わせ、色相は、そのアイコンのフォルダの色のもの（明るさと濃さは、他のルールと同じ）。
 * console の xbox・ps4・switch・games などは、ターミナルのアイコンに合わないので入れない
 */
const NAMED_FOLDERS: NamedFolder[] = [
  ['src', 'folder-code', 144, ['src', 'srcs', 'source', 'sources', 'code']],
  ['test', 'folder-check', 178, ['test', 'tests', 'testing', 'snapshots', 'spec', 'specs', 'testfiles']],
  ['mock', 'folder-pen', 40, ['draft', 'drafts', 'mock', 'mocks', 'fixture', 'fixtures', 'concept', 'concepts', 'sketch', 'sketches']],
  ['dist', 'folder-output', 21, ['dist', 'out', 'output', 'outputs', 'build', 'builds', 'release', 'bin', 'distribution', 'built', 'compiled', 'export', 'exports', 'exported']],
  ['config', 'folder-cog', 210, ['cfg', 'cfgs', 'conf', 'confs', 'config', 'configs', 'configuration', 'configurations', 'setting', 'settings', 'META-INF', 'option', 'options', 'pref', 'prefs', 'preference', 'preferences', 'props', 'properties']],
  ['packages', 'folder-package', 251, ['package', 'packages', 'pkg', 'pkgs', 'serverpackages', 'devpackages', 'dependencies', 'lib', 'libs', 'libraries', 'vendor', 'vendors', 'thirdparty', 'third-party', 'lib64', 'external', 'externals', 'crates']],
  ['plugin', 'folder-plug', 243, ['plugin', 'plugins', 'mod', 'mods', 'modding', 'extension', 'extensions', 'addon', 'addons', 'addin', 'addins', 'module', 'modules']],
  ['shared', 'folder-share', 322, ['shared', 'common']],
  ['console', 'folder-terminal', 131, ['console']],
  ['font', 'folder-type', 25, ['font', 'fonts', 'typeface', 'typefaces']],
  ['database', 'folder-database', 88, ['db', 'data', 'database', 'databases', 'sql', 'storage', 'migrations', 'migration', 'seeds', 'seeders', 'seed', 'seeding']],
  ['json', 'folder-braces', 72, ['json', 'jsons', 'jsonc', 'jsonl']],
  ['input', 'folder-input', 210, ['input', 'inputs', 'io', 'in', 'import', 'imports', 'imported']],
  ['upload', 'folder-arrow-up', 38, ['uploads', 'upload']],
  ['downloader', 'folder-arrow-down', 144, ['downloader', 'downloaders']],
  ['server', 'folder-cloud', 84, ['server', 'servers', 'backend', 'backends', 'inventory', 'inventories', 'infrastructure', 'infra', 'serverless']],
  ['client', 'folder-users', 241, ['client', 'clients', 'frontend', 'frontends', 'pwa', 'spa']],
  ['admin', 'folder-user', 228, ['admin', 'admins', 'manager', 'managers', 'moderator', 'moderators']],
  ['container', 'folder-box', 243, ['container', 'containers', 'devcontainer']],
  ['ci', 'folder-play', 243, ['ci']],
  ['docs', 'folder-text', 245, ['doc', 'docs', 'document', 'documentation', 'post', 'posts', 'article', 'articles', 'wiki', 'news', 'blog', 'knowledge', 'diary', 'note', 'notes', 'instruction', 'instructions']],
  ['bibliography', 'folder-bookmark', 41, ['bibliography', 'bibliographies', 'book', 'books']],
  ['review', 'folder-search', 249, ['review', 'reviews', 'revisal', 'revisals', 'reviewed', 'preview', 'previews']],
  ['tasks', 'folder-kanban', 274, ['tasks', 'tickets']],
  ['agents', 'folder-ai', 25, ['bot', 'bots', 'robot', 'robots', 'agent', 'agents', 'prompt', 'prompts']],
  ['skills', 'folder-zap', 60, ['skill', 'skills']],
  ['git', 'folder-git', 38, ['git', 'patches', 'githooks', 'submodules']],
  ['keys', 'folder-key', 185, ['key', 'keys', 'token', 'tokens', 'jwt', 'secret', 'secrets']],
  ['secure', 'folder-lock', 72, ['auth', 'authentication', 'secure', 'security', 'cert', 'certs', 'certificate', 'certificates', 'ssl', 'cipher', 'cypher', 'tls', 'private']],
  ['guard', 'folder-shield', 144, ['guard', 'guards', 'policy', 'policies']],
  ['temp', 'folder-clock', 208, ['temp', 'tmp', 'cached', 'cache']],
  ['update', 'folder-sync', 144, ['update', 'updates', 'upgrade', 'upgrades']],
  ['archive', 'folder-archive', 70, ['arc', 'arcs', 'archive', 'archives', 'archival']],
];

/**
 * More of NAMED_FOLDERS. These were never saved without a color, so they stay out of UNTIL_0188 (being there would bring back a color the user removed).
 * audio and video use the hue of the file rule of the same kind. backup has no folder icon of its own, so it shares the icon and hue of archive.
 * Names that would get the same icon share one rule, with the hue of the first name (ui has layout, utils helper, app core and components,
 * resource log, theme css, controller environment, connection middleware). Languages (kotlin, java, javascript, python) are told apart by color, so each has its own rule.
 * Rules such as resource, class and views use the icon of a rule above, and take their own Material color to be told apart.
 * Material names that do not fit the icon are left out (portable and portability are portable apps, media also holds images, it is tests rather than coverage)
 */
const MORE_NAMED_FOLDERS: NamedFolder[] = [
  ['link', 'folder-link', 298, ['link', 'links']],
  ['home', 'folder-house', 25, ['home', 'start', 'main', 'landing']],
  ['mobile', 'folder-smartphone', 25, ['mobile', 'mobiles', 'phone', 'phones']],
  ['video', 'folder-video-camera', 62, ['vid', 'vids', 'video', 'movie']],
  ['audio', 'folder-audio', 240, ['aud', 'auds', 'audio', 'audios', 'song', 'songs', 'sound', 'sounds', 'voice', 'voices', 'recordings', 'playlist', 'playlists']],
  ['functions', 'folder-function', 243, ['func', 'funcs', 'function', 'functions', 'lambda', 'lambdas', 'logic', 'math', 'maths', 'calc', 'calcs', 'calculation', 'calculations', 'composable', 'composables']],
  ['coverage', 'folder-percent', 185, ['coverage', 'nyc-output', 'nyc_output']],
  ['mappings', 'folder-arrows-left-right', 112, ['mappings', 'mapping']],
  ['routes', 'folder-map-pin', 144, ['routes', 'router', 'routers', 'navigation', 'navigations', 'routing']],
  ['snippet', 'folder-scissors', 64, ['snippet', 'snippets']],
  ['license', 'folder-badge', 37, ['license', 'licenses']],
  ['error', 'folder-alert', 25, ['error', 'errors', 'err', 'errs', 'crash', 'crashes']],
  // Material では灰色で、色相では表せない
  ['deprecated', 'folder-ban', 'var(--text-muted)', ['deprecated']],
  ['backup', 'folder-archive', 70, ['bkp', 'bkps', 'bak', 'baks', 'backup', 'backups', 'back-up', 'back-ups', 'history', 'histories']],
  ['images', 'folder-image', 183, ['images', 'image', 'imgs', 'img', 'icons', 'icon', 'icos', 'ico', 'figures', 'figure', 'figs', 'fig', 'screenshot', 'screenshots', 'screengrab', 'screengrabs', 'pic', 'pics', 'pix', 'picture', 'pictures', 'photo', 'photos', 'photograph', 'photographs', 'texture', 'textures', 'cam', 'camera']],
  ['ui', 'folder-mouse-pointer', 322, ['presentation', 'gui', 'ui', 'ux', 'layout', 'layouts']],
  ['utils', 'folder-sliders', 131, ['util', 'utils', 'utility', 'utilities', 'helper', 'helpers']],
  ['app', 'folder-app', 25, ['app', 'apps', 'application', 'applications', 'core', 'components', 'widget', 'widgets', 'fragments']],
  ['debug', 'folder-bug', 72, ['debug', 'debugger', 'debugging']],
  ['api', 'folder-api', 84, ['api', 'apis', 'restapi']],
  ['event', 'folder-event', 84, ['event', 'events']],
  ['messages', 'folder-messages', 64, ['message', 'messages', 'messaging', 'forum', 'chat', 'chats', 'conversation', 'conversations', 'dialog', 'dialogs']],
  ['resource', 'folder-text', 84, ['resource', 'resources', 'res', 'asset', 'assets', 'static', 'report', 'reports', 'log', 'logs', 'logging']],
  ['generator', 'folder-sync', 25, ['generator', 'generators', 'generated', 'cfn-gen', 'gen', 'gens', 'auto']],
  ['class', 'folder-database', 25, ['class', 'classes', 'model', 'models', 'schemas', 'schema']],
  ['development', 'folder-code', 243, ['dev', 'development']],
  ['scripts', 'folder-terminal', 228, ['script', 'scripts', 'scripting', 'xtask']],
  // Folders for the web. Material calls them public
  ['public', 'folder-cloud', 241, ['public', 'www', 'wwwroot', 'web', 'website', 'websites', 'site', 'browser', 'browsers', 'proxy']],
  ['i18n', 'folder-type', 274, ['i18n', 'internationalization', 'lang', 'langs', 'language', 'languages', 'locale', 'locales', 'l10n', 'localization', 'translation', 'translate', 'translations', 'tx']],
  ['views', 'folder-image', 38, ['view', 'views', 'screen', 'screens', 'page', 'pages', 'public_html', 'html']],
  ['hook', 'folder-hook', 298, ['hook', 'hooks']],
  ['benchmark', 'folder-benchmark', 251, ['benchmark', 'benchmarks', 'bench', 'benches', 'performance', 'perf', 'profiling', 'measure', 'measures', 'measurement']],
  ['theme', 'folder-theme', 251, ['themes', 'theme', 'color', 'colors', 'colour', 'colours', 'design', 'designs', 'palette', 'palettes', 'css', 'stylesheet', 'stylesheets', 'style', 'styles']],
  ['typescript', 'folder-type', 243, ['typescript', 'ts', 'typings', '@types', 'types', 'cts', 'mts']],
  ['kotlin', 'folder-code', 321, ['kotlin']],
  ['java', 'folder-code', 25, ['java']],
  ['javascript', 'folder-code', 88, ['js', 'javascript', 'javascripts', 'cjs', 'mjs', 'amd']],
  ['python', 'folder-code', 247, ['python', 'pytest_cache']],
  ['include', 'folder-plus', 241, ['inc', 'include', 'includes', 'partial', 'partials', 'inc64']],
  ['controller', 'folder-cog', 85, ['controller', 'controllers', 'controls', 'service', 'services', 'provider', 'providers', 'handler', 'handlers', 'env', 'envs', 'environment', 'environments', 'venv']],
  ['connection', 'folder-plug', 210, ['connection', 'connections', 'integration', 'integrations', 'remote', 'remotes', 'middleware', 'middlewares']],
  ['examples', 'folder-play', 183, ['demo', 'demos', 'example', 'examples', 'sample', 'samples', 'sample-data']],
  ['meta', 'folder-text', 131, ['meta', 'metadata']],
  ['command', 'folder-terminal', 239, ['command', 'commands', 'commandline', 'cmd', 'cli', 'clis']],
  ['tools', 'folder-sliders', 251, ['tools', 'toolkit', 'toolkits', 'toolbox', 'toolboxes', 'tooling', 'devtools', 'kit', 'kits']],
  ['rules', 'folder-shield', 25, ['rule', 'rules', 'validation', 'validations', 'validator', 'validators']],
  ['claude', 'folder-ai', 38, ['claude']],
  // lucide's "trash-2" is an alias; its current name is trash
  ['trash', 'trash', 29, ['trash']],
  ['attachment', 'folder-attachment', 321, ['attachment', 'attachments']],
];

/**
 * 似た名前のアイコンをそろえるために、上の一覧に加える名前。加える前の条件のままの保存済みのルールを今の中身にするので、分けて持つ。
 * videos・music などの利用者のフォルダの名前は、ホームの直下では利用者のフォルダのルールになる
 */
const SAME_AS: Record<string, string[]> = {
  test: ['snapshot', 'e2e', 'integration-test', 'integration-tests'],
  dist: ['releases', 'target', 'artifact', 'artifacts'],
  packages: ['library', 'dependency', 'crate'],
  shared: ['share'],
  console: ['terminal'],
  database: ['seeder'],
  downloader: ['download', 'downloads'],
  container: ['devcontainers'],
  docs: ['documents', 'blogs', 'diaries'],
  tasks: ['task', 'ticket', 'todo', 'todos'],
  agents: ['ai'],
  git: ['patch', 'submodule'],
  keys: ['credential', 'credentials', 'ssh', 'gnupg'],
  // Material files __pycache__ under python, but it is a cache
  temp: ['caches', 'pycache'],
  video: ['videos', 'movies', 'film', 'films', 'clip', 'clips', 'footage'],
  audio: ['music', 'bgm', 'podcast', 'podcasts', 'recording'],
  routes: ['route'],
  license: ['licence', 'licences'],
  deprecated: ['legacy', 'obsolete'],
  backup: ['old'],
};

/** Named folders also match names with a leading `.`, but these belong to a product rule */
const PRODUCT_DOT_NAMES: Record<string, string> = { git: '.git', claude: '.claude' };

/** `.`・`_`・`-` が前に付く名前と `__名前__` にも当てる（Material Icon Theme と同じ） */
const folderConditions = (name: string, list: string[]): RuleCondition[] => [
  { field: 'kind', op: 'is', value: 'dir' },
  { field: 'basename', op: 'regex', value: `^(?:(__)|[._-])?(${list.join('|')})\\1$` },
  ...(name in PRODUCT_DOT_NAMES ? [{ field: 'basename', op: 'is', value: PRODUCT_DOT_NAMES[name], not: true } satisfies RuleCondition] : []),
];

/** 並べる順は defaultRules */
function ruleGroups() {
  const dir = (stem: string): RuleCondition[] => [
    { field: 'kind', op: 'is', value: 'dir' },
    { field: 'stem', op: 'is', value: stem },
  ];
  const dirAny = (stems: string[]): RuleCondition[] => [
    { field: 'kind', op: 'is', value: 'dir' },
    { field: 'stem', op: 'regex', value: `^(${stems.join('|')})$` },
  ];
  /** 名前全体か、`.` で区切った末尾が、一覧のどれか（`.bashrc`・`foo.yml`） */
  const endsWith = (list: string[]): RuleCondition[] => [{ field: 'basename', op: 'regex', value: `(^|\\.)(${list.map((s) => s.replace(/\./g, '\\.')).join('|')})$` }];
  const ext = (list: string[]): RuleCondition[] => [{ field: 'ext', op: 'regex', value: `^(${list.join('|')})$` }];
  const exactly = (list: string[]): RuleCondition[] => [{ field: 'basename', op: 'regex', value: `^(${list.map((s) => s.replace(/\./g, '\\.')).join('|')})$` }];
  const matching = (value: string): RuleCondition[] => [{ field: 'basename', op: 'regex', value }];
  const folders = (list: string[]): RuleCondition[] => [{ field: 'kind', op: 'is', value: 'dir' }, ...exactly(list)];
  const kind = (id: string, name: string, conditions: RuleCondition[], look: RuleLook): AppearanceRule => ({ id: `default-${id}`, name, enabled: true, conditions, look });
  const tool = (product: string, name: string, hue: number, conditions: RuleCondition[]): AppearanceRule => kind(`${product}-dir`, name, conditions, { icon: `brand-${product}`, hue });
  // 利用者のフォルダ。このアイコンはホームの直下だけで、他の場所の同じ名前は、下の「名前のフォルダ」のルールになる
  const userFolders: [name: string, stems: string[], icon: string][] = [
    ['Desktop', ['desktop'], 'monitor'],
    ['Downloads', ['downloads', 'download'], 'download'],
    ['Documents', ['documents'], 'file-text'],
    ['Pictures', ['pictures'], 'image'],
    ['Music', ['music'], 'headphones'],
    ['Videos', ['videos', 'movies'], 'video'],
    ['Library', ['library'], 'book'],
    ['Public', ['public'], 'building'],
  ];
  const places = userFolders.map(
    ([name, stems, icon]): AppearanceRule => ({ id: `default-${stems[0]}`, name, enabled: true, conditions: [...(stems.length === 1 ? dir(stems[0]) : dirAny(stems)), { field: 'parent', op: 'is', value: '~' }], look: { icon } }),
  );
  const git = [
    kind('git-dir', '.git', dir('.git'), { icon: 'folder-git', hue: 38 }),
    kind('github-dir', '.github', dir('.github'), { icon: 'brand-github' }),
  ];
  // 開発や制作で使うフォルダ。名前と色は、同じ製品のファイルのルールと同じ
  const dirs = [
    tool('android', 'Android', 154, folders(['android', '.android'])),
    tool('apple', 'Apple', 257, [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'basename', op: 'regex', value: '^(ios|macos)$|\\.(xcodeproj|xcworkspace)$' }]),
    tool('gradle', 'Gradle', 217, folders(['gradle', '.gradle'])),
    tool('tauri', 'Tauri', 205, folders(['src-tauri'])),
    tool('svelte', 'Svelte', 34, folders(['.svelte-kit'])),
    tool('npm', 'npm', 26, folders(['.npm'])),
    tool('pnpm', 'pnpm', 62, folders(['.pnpm', '.pnpm-store'])),
    tool('vim', 'Vim', 147, folders(['.vim', 'vimfiles'])),
    tool('claude', 'Claude', 39, folders(['.claude'])),
    tool('vscode', 'VS Code', 249, folders(['.vscode'])),
    tool('visual-studio', 'Visual Studio', 301, folders(['.vs'])),
    tool('linux', 'Linux', 88, folders(['linux'])),
    tool('hyprland', 'Hyprland', 215, folders(['hypr'])),
    tool('cloudflare', 'Cloudflare', 53, folders(['.wrangler'])),
    tool('bun', 'Bun', 75, folders(['.bun'])),
    tool('deno', 'Deno', 160, folders(['.deno'])),
    tool('jupyter', 'Jupyter', 48, folders(['.jupyter', '.ipynb_checkpoints'])),
    tool('obsidian', 'Obsidian', 293, folders(['.obsidian'])),
    tool('rust', 'Rust', 50, folders(['.cargo', '.rustup'])),
    tool('nodejs', 'Node.js', 139, folders(['node_modules', '.nvm'])),
    // 言語の名前だけのフォルダ（dart・julia など）は、中身が決まらないので入れない。道具が作るフォルダと、決まった置き場所の名前だけ
    tool('php', 'PHP', 280, folders(['.composer'])),
    tool('dart', 'Dart', 248, folders(['.dart_tool', '.pub-cache'])),
    tool('astro', 'Astro', 313, folders(['.astro'])),
    tool('angular', 'Angular', 22, folders(['.angular'])),
    tool('nextjs', 'Next.js', 230, folders(['.next'])),
    tool('nuxt', 'Nuxt', 156, folders(['.nuxt'])),
    tool('prisma', 'Prisma', 183, folders(['prisma', '.prisma'])),
    tool('terraform', 'Terraform', 304, folders(['terraform', '.terraform', '.terraform.d'])),
    tool('vercel', 'Vercel', 258, folders(['.vercel'])),
    tool('gitlab', 'GitLab', 43, folders(['.gitlab'])),
    tool('kubernetes', 'Kubernetes', 263, folders(['k8s', 'kubernetes', '.kube'])),
    tool('cmake', 'CMake', 251, folders(['cmake', 'CMakeFiles'])),
    tool('scala', 'Scala', 27, folders(['.sbt', '.bloop', '.metals', '.scala-build'])),
    tool('haskell', 'Haskell', 295, folders(['.stack', '.stack-work', '.cabal', '.ghc', '.ghcup'])),
    tool('elixir', 'Elixir', 312, folders(['.mix', '.elixir_ls'])),
    tool('r', 'R', 256, folders(['renv', '.Rproj.user'])),
    tool('julia', 'Julia', 314, folders(['.julia'])),
    tool('godot', 'Godot', 243, folders(['.godot'])),
    // .pretty は、KiCad のフットプリントのライブラリ
    tool('kicad', 'KiCad', 268, [{ field: 'kind', op: 'is', value: 'dir' }, ...matching('.\\.pretty$')]),
    tool('qt', 'Qt', 145, folders(['.qtcreator', '.qtc_clangd'])),
    tool('tmux', 'tmux', 143, folders(['.tmux'])),
    tool('webpack', 'webpack', 232, folders(['.webpack'])),
    tool('storybook', 'Storybook', 5, folders(['.storybook', 'storybook-static'])),
    // Arduino は、Arduino IDE が作るスケッチブック。Dropbox は、同期するフォルダ
    tool('arduino', 'Arduino', 200, folders(['Arduino', '.arduino', '.arduino15', '.arduinoIDE'])),
    tool('bazel', 'Bazel', 144, folders(['bazel-bin', 'bazel-out', 'bazel-testlogs', '.bazelci', '.bazelbsp'])),
    tool('erlang', 'Erlang', 17, folders(['.rebar', '.rebar3'])),
    tool('clojure', 'Clojure', 136, folders(['.clojure', '.lein', '.clj-kondo', '.cpcache', '.shadow-cljs'])),
    tool('perl', 'Perl', 227, folders(['perl5', '.cpan', '.cpanm', '.plenv'])),
    tool('ocaml', 'OCaml', 46, folders(['_opam', '.opam'])),
    tool('fsharp', 'F#', 237, folders(['.ionide'])),
    tool('elm', 'Elm', 218, folders(['.elm', 'elm-stuff'])),
    tool('nim', 'Nim', 86, folders(['.nimble', 'nimcache', '.nimcache'])),
    tool('freecad', 'FreeCAD', 23, folders(['.FreeCAD'])),
    tool('kde', 'KDE', 247, folders(['.kde', '.kde4', '.kdev4'])),
    tool('dropbox', 'Dropbox', 261, [{ field: 'kind', op: 'is', value: 'dir' }, ...matching('^(\\.dropbox(\\.cache)?|Dropbox( \\(.+\\))?)$')]),
    tool('gtk', 'GTK', 135, folders(['gtk-2.0', 'gtk-3.0', 'gtk-4.0'])),
    tool('vagrant', 'Vagrant', 261, folders(['.vagrant', '.vagrant.d'])),
    tool('docker', 'Docker', 254, folders(['docker', '.docker'])),
  ];
  const apps = [
    kind('app-disnans', 'Disnans', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'disnans' }], { icon: 'disnans-logo', hue: 248 }),
    kind('app-fixplor', 'Fixplor', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'fixplor' }], { icon: 'fixplor-logo', hue: 104 }),
    kind('app-hastrok', 'Hastrok', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'hastrok' }], { icon: 'hastrok-logo', hue: 84 }),
    kind('app-kakiume', 'Kakiume', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'kakiume' }], { icon: 'kakiume-logo', hue: 8 }),
    kind('app-pinohub', 'Pinohub', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'pinohub' }], { icon: 'pinohub-logo', hue: 170 }),
    kind('app-offsave', 'Offsave', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'startsWith', value: 'offsave' }], { icon: 'offsave-logo', hue: 144 }),
  ];
  // リンク・ショートカット。フォルダへのリンクと切れたリンクは、フォルダやファイルの種類より優先する
  const linkBroken = kind('link-broken', '切れたシンボリックリンク', [{ field: 'link', op: 'is', value: 'broken' }], { icon: 'link-2-off' });
  const linkDir = kind('link-dir', 'フォルダへのシンボリックリンク', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'link', op: 'is', value: 'symlink' }], { icon: 'folder-symlink' });
  const hidden: AppearanceRule = { id: 'default-hidden', name: '隠しファイル', enabled: true, conditions: [{ field: 'hidden', op: 'is', value: 'true' }], look: { opacity: true } };
  // Material Icon Theme の gh-workflows。名前だけでは決まらないので、パスで見る
  const workflows = kind('folder-workflows', '.github/workflows', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'path', op: 'regex', value: '(^|[/\\\\])\\.github[/\\\\]workflows$' }], { icon: 'folder-play', hue: 243 });
  // 「フォルダ」のすぐ上に並べる
  const commonFolders = [...NAMED_FOLDERS, ...MORE_NAMED_FOLDERS].flatMap(([name, icon, tint, list]) => {
    const names = [...list, ...(SAME_AS[name] ?? [])];
    const rule = kind(`folder-${name}`, name, folderConditions(name, names), typeof tint === 'number' ? { icon, hue: tint } : { icon, color: tint });
    // ホームの直下の利用者のフォルダは、アイコンだけでなく色も、利用者のフォルダのままにする
    const userFolderRules = userFolders.filter(([, stems]) => stems.some((s) => names.includes(s))).map(([, stems]) => `default-${stems[0]}`);
    const yielding = userFolderRules.length > 0 ? { ...rule, givesWayTo: userFolderRules } : rule;
    return name === 'ci' ? [yielding, workflows] : [yielding];
  });
  // 色相 104 は、アプリの色
  const folder = kind('folder', 'フォルダ', [{ field: 'kind', op: 'is', value: 'dir' }], { icon: 'folder', hue: 104 });
  // 製品のファイル。上のものほど優先で、名前で決まるもの（AI の指示・Playwright）を、拡張子で決まるものより前におく。CLAUDE.md は、AI の指示より前
  const files = [
    kind('claude', 'Claude', exactly(['CLAUDE.md', 'CLAUDE.local.md', '.claude.json']), { icon: 'brand-claude', hue: 39 }),
    kind('agents', 'AGENTS.md', exactly(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'copilot-instructions.md', 'QWEN.md', 'CONVENTIONS.md']), { icon: 'bot' }),
    kind('playwright', 'Playwright', [{ field: 'basename', op: 'startsWith', value: 'playwright.config.' }], { icon: 'brand-playwright', hue: 143 }),
    // Names from Material Icon Theme's readme and license. No color of their own: the rules below (Markdown and so on) give it
    kind('readme', 'README', exactly(['README', 'README.md', 'README.rst', 'README.txt']), { icon: 'info' }),
    kind('license', 'LICENSE', matching('^((licen[cs]e|copying|copyright)(\\.(md|rst|txt))?|licen[cs]e-(agpl|apache|bsd|mit|gpl|lgpl))$'), { icon: 'award' }),
    // Same hue as the .git folder
    kind('git', 'Git', exactly(['.gitignore', '.gitattributes', '.gitkeep', 'COMMIT_EDITMSG']), { icon: 'brand-git', hue: 38 }),
    kind('markdown', 'Markdown', ext(['md', 'mdx', 'markdown', 'rmd']), { icon: 'brand-markdown', color: 'var(--text)' }),
    kind('python', 'Python', endsWith(['py.typed', 'py', 'pyc', 'pyd', 'pyi', 'pyo', 'pyw', 'pyx', 'pxi', 'pxd']), { icon: 'brand-python', hue: 82 }),
    kind('docker', 'Docker', endsWith(['dockerfile', 'dockerignore']), { icon: 'brand-docker', hue: 254 }),
    // 開発や制作で使うファイル。名前で決まるものを、拡張子で決まるものより前におく（build.gradle.kts は Gradle、wrangler.toml は Cloudflare）。
    // 設定ファイル・JSON・アーカイブのルールより前にある（package.json は npm、pnpm-lock.yaml は pnpm、.pkg.tar.zst は Arch Linux）。
    // next.config.ts は Next.js、pubspec.yaml は Dart のように、あとの言語・YAML・TOML・CSS のルールより前におく。
    // .sc（SuperCollider も）・.cls（VB6 なども）・.ui（GTK も）・.pro（Prolog なども）・.hcl・stack.yaml・Project.toml・user.js は、名前で決まらないので入れない
    kind('php', 'PHP', matching('\\.(php|phtml|phar)$|^(composer\\.(json|lock)|phpunit\\.xml(\\.dist)?|phpstan(\\.dist)?\\.neon(\\.dist)?|php\\.ini|\\.php-version)$'), { icon: 'brand-php', hue: 280 }),
    kind('dart', 'Dart', matching('\\.dart$|^(pubspec(_overrides)?\\.(yaml|lock)|analysis_options\\.yaml)$'), { icon: 'brand-dart', hue: 248 }),
    kind('astro', 'Astro', matching('\\.astro$|^astro\\.config\\.[cm]?[jt]s$'), { icon: 'brand-astro', hue: 313 }),
    kind('angular', 'Angular', exactly(['angular.json', '.angular-cli.json', 'ng-package.json']), { icon: 'brand-angular', hue: 22 }),
    kind('nextjs', 'Next.js', matching('^next\\.config\\.[cm]?[jt]s$|^next-env\\.d\\.ts$'), { icon: 'brand-nextjs', hue: 230 }),
    kind('nuxt', 'Nuxt', matching('^nuxt\\.config\\.[cm]?[jt]s$|^\\.(nuxtrc|nuxtignore)$'), { icon: 'brand-nuxt', hue: 156 }),
    kind('graphql', 'GraphQL', matching('\\.(graphql|graphqls|gql)$|^\\.graphql(config|rc(\\..+)?)$|^graphql\\.config\\.(json|ya?ml|toml|[cm]?[jt]s)$'), { icon: 'brand-graphql', hue: 349 }),
    kind('prisma', 'Prisma', matching('\\.prisma$|^prisma\\.config\\.[cm]?[jt]s$'), { icon: 'brand-prisma', hue: 183 }),
    kind('terraform', 'Terraform', matching('\\.(tf|tfvars|tfstate|tfplan)$|\\.(tf|tfvars)\\.json$|\\.tfstate\\.backup$|^(\\.terraform\\.lock\\.hcl|\\.terraform-version|\\.terraformrc|terraform\\.rc)$'), { icon: 'brand-terraform', hue: 304 }),
    kind('vercel', 'Vercel', exactly(['vercel.json', '.vercelignore']), { icon: 'brand-vercel', hue: 258 }),
    kind('gitlab', 'GitLab', endsWith(['gitlab-ci.yml', 'gitlab-ci.yaml']), { icon: 'brand-gitlab', hue: 43 }),
    kind('kubernetes', 'Kubernetes', matching('\\.kubeconfig$|^(kubeconfig|kustomization\\.ya?ml|kustomization)$'), { icon: 'brand-kubernetes', hue: 263 }),
    kind('cmake', 'CMake', matching('\\.cmake(\\.in)?$|^CMake(Lists\\.txt|Cache\\.txt|(User)?Presets\\.json)$'), { icon: 'brand-cmake', hue: 251 }),
    kind('scala', 'Scala', matching('\\.(scala|sbt)$|^\\.(scalafmt|scalafix)\\.conf$'), { icon: 'brand-scala', hue: 27 }),
    kind('haskell', 'Haskell', matching('\\.(hs|lhs|hsc|cabal)$|^(cabal\\.project(\\..+)?|stack\\.yaml\\.lock|\\.ghci|\\.hlint\\.yaml)$'), { icon: 'brand-haskell', hue: 295 }),
    kind('elixir', 'Elixir', matching('\\.(ex|exs|eex|heex|leex)$|^mix\\.lock$'), { icon: 'brand-elixir', hue: 312 }),
    // .Rmd は、Markdown のまま
    kind('r', 'R', matching('\\.(r|rda|rdata|rds|rproj)$|^(\\.(rprofile|renviron|rhistory|rbuildignore)|renv\\.lock)$'), { icon: 'brand-r', hue: 256 }),
    kind('julia', 'Julia', matching('\\.jl$|^(Julia(Project|Manifest)\\.toml|\\.JuliaFormatter\\.toml)$'), { icon: 'brand-julia', hue: 314 }),
    kind('latex', 'LaTeX', matching('\\.(tex|ltx|sty|bib|bst|dtx)$|^\\.?latexmkrc$'), { icon: 'brand-latex', hue: 195 }),
    kind('godot', 'Godot', matching('\\.(godot|gd|tscn|tres|gdshader|gdshaderinc|gdextension)$|^(export_presets\\.cfg|\\.gdignore)$'), { icon: 'brand-godot', hue: 243 }),
    kind('kicad', 'KiCad', matching('\\.kicad_(pro|prl|pcb|sch|sym|mod|dru|wks)$|^(sym|fp)-lib-table$'), { icon: 'brand-kicad', hue: 268 }),
    kind('qt', 'Qt', matching('\\.(qml|qrc|qss|qm|qbs|qmlproject|qmltypes|qdoc|qdocconf|pro\\.user)$|^(qmldir|qt\\.conf|CMakeLists\\.txt\\.user)$'), { icon: 'brand-qt', hue: 145 }),
    kind('firefox', 'Firefox', matching('^user(Chrome|Content)\\.css$|\\.xpi$'), { icon: 'brand-firefox', hue: 41 }),
    kind('tmux', 'tmux', matching('\\.tmux$|^\\.?tmux\\.conf(\\.local)?$'), { icon: 'brand-tmux', hue: 143 }),
    kind('webpack', 'webpack', matching('^webpack\\.((config|common|dev|prod)\\.(.+\\.)?|.+\\.config\\.)[cm]?[jt]s$'), { icon: 'brand-webpack', hue: 232 }),
    // .stories.mdx は、Markdown のまま
    kind('storybook', 'Storybook', matching('\\.stories\\.([cm]?[jt]sx?|svelte)$'), { icon: 'brand-storybook', hue: 5 }),
    // .pde（Processing でも）・BUILD・WORKSPACE・.beam（Elixir でも）・.pl（Prolog でも）・.t・.fs（シェーダーでも）・.box・.blp は、名前で決まらないので入れない
    kind('arduino', 'Arduino', matching('\\.ino$|^arduino-cli\\.yaml$'), { icon: 'brand-arduino', hue: 200 }),
    kind('bazel', 'Bazel', matching('\\.(bazel|bzl)$|^\\.(bazelrc|bazelversion|bazelignore)$|^MODULE\\.bazel\\.lock$'), { icon: 'brand-bazel', hue: 144 }),
    kind('erlang', 'Erlang', matching('\\.(erl|hrl|escript)$|\\.app\\.src$|^(rebar\\.(config|lock)|erlang\\.mk|\\.erlang\\.cookie)$'), { icon: 'brand-erlang', hue: 17 }),
    kind('clojure', 'Clojure', matching('\\.(clj|cljs|cljc|cljd|edn)$'), { icon: 'brand-clojure', hue: 136 }),
    kind('perl', 'Perl', matching('\\.(pm|pod|psgi)$|^(cpanfile(\\.snapshot)?|Makefile\\.PL|Build\\.PL|\\.perltidyrc|\\.perlcriticrc|\\.perl-version)$'), { icon: 'brand-perl', hue: 227 }),
    kind('ocaml', 'OCaml', matching('\\.(ml|mli|mll|mly|opam)$|^(dune|dune-project|dune-workspace|\\.ocamlformat|\\.ocamlinit)$'), { icon: 'brand-ocaml', hue: 46 }),
    kind('fsharp', 'F#', matching('\\.(fsx|fsi|fsproj|fsscript)$'), { icon: 'brand-fsharp', hue: 237 }),
    kind('typst', 'Typst', matching('\\.typ$|^typst\\.toml$'), { icon: 'brand-typst', hue: 208 }),
    kind('elm', 'Elm', matching('\\.elm$|^(elm|elm-package)\\.json$'), { icon: 'brand-elm', hue: 218 }),
    kind('nim', 'Nim', matching('\\.(nim|nims|nimble)$|^nim\\.cfg$'), { icon: 'brand-nim', hue: 86 }),
    kind('coffeescript', 'CoffeeScript', matching('\\.(coffee|litcoffee)$|^(Cakefile|coffeelint\\.json)$'), { icon: 'brand-coffeescript', hue: 56 }),
    kind('solidity', 'Solidity', matching('\\.sol$'), { icon: 'brand-solidity', hue: 270 }),
    kind('freecad', 'FreeCAD', matching('\\.(fcstd\\d*|fcmacro|fcmat|fcparam|fcbak)$'), { icon: 'brand-freecad', hue: 23 }),
    kind('krita', 'Krita', matching('\\.(kra|kra~|krz|kpp)$|^krita(display)?rc$'), { icon: 'brand-krita', hue: 359 }),
    kind('kde', 'KDE', matching('\\.(plasmoid|kwinscript|kdev4|kcfg|kcfgc|kateproject)$|^(kdeglobals|kwinrc|kwinrulesrc|plasmarc|plasmashellrc|plasma-org\\.kde\\..+|kglobalshortcutsrc|kscreenlockerrc|kcminputrc|ksmserverrc|dolphinrc|konsolerc)$|^org\\.kde\\..+\\.desktop$'), { icon: 'brand-kde', hue: 247 }),
    kind('dropbox', 'Dropbox', matching('^\\.dropbox(\\.attr)?$|(^|\\.)dropboxignore$'), { icon: 'brand-dropbox', hue: 261 }),
    kind('gtk', 'GTK', matching('^(\\.?gtkrc(-[\\d.]+)?|gtk(-dark)?\\.css|\\.gtk-bookmarks)$|\\.(gtkrc|glade)$'), { icon: 'brand-gtk', hue: 135 }),
    kind('vagrant', 'Vagrant', matching('^Vagrantfile(\\.[\\w-]+)?$'), { icon: 'brand-vagrant', hue: 261 }),
    kind('tauri', 'Tauri', [{ field: 'basename', op: 'regex', value: '^tauri(\\.(windows|linux|macos|android|ios))?(\\.conf\\.json5?|\\.toml)$' }], { icon: 'brand-tauri', hue: 205 }),
    kind('npm', 'npm', exactly(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc', '.npmignore']), { icon: 'brand-npm', hue: 26 }),
    kind('pnpm', 'pnpm', exactly(['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.pnpmfile.cjs']), { icon: 'brand-pnpm', hue: 62 }),
    kind('vite', 'Vite', [{ field: 'basename', op: 'startsWith', value: 'vite.config.' }], { icon: 'brand-vite', hue: 276 }),
    kind('tailwind', 'Tailwind CSS', [{ field: 'basename', op: 'startsWith', value: 'tailwind.config.' }], { icon: 'brand-tailwind', hue: 215 }),
    kind('gradle', 'Gradle', endsWith(['gradle', 'gradle.kts', 'gradlew', 'gradlew.bat', 'gradle.properties', 'gradle-wrapper.properties', 'gradle-wrapper.jar']), { icon: 'brand-gradle', hue: 217 }),
    kind('android', 'Android', endsWith(['apk', 'apks', 'aab', 'aar', 'dex', 'AndroidManifest.xml']), { icon: 'brand-android', hue: 154 }),
    kind('eslint', 'ESLint', [{ field: 'basename', op: 'regex', value: '^(\\.eslintrc(\\.(js|cjs|mjs|json|yaml|yml))?|\\.eslintignore|eslint\\.config\\.[cm]?[jt]s)$' }], { icon: 'brand-eslint', hue: 282 }),
    kind('prettier', 'Prettier', [{ field: 'basename', op: 'regex', value: '^(\\.prettierrc(\\..+)?|\\.prettierignore|prettier\\.config\\.[cm]?[jt]s)$' }], { icon: 'brand-prettier', hue: 80 }),
    kind('vitest', 'Vitest', [{ field: 'basename', op: 'regex', value: '^vitest\\.(config|workspace)\\.' }], { icon: 'brand-vitest', hue: 129 }),
    kind('bun', 'Bun', exactly(['bun.lock', 'bun.lockb', 'bunfig.toml', '.bunfig.toml']), { icon: 'brand-bun', hue: 75 }),
    kind('deno', 'Deno', exactly(['deno.json', 'deno.jsonc', 'deno.lock']), { icon: 'brand-deno', hue: 160 }),
    kind('cloudflare', 'Cloudflare', exactly(['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']), { icon: 'brand-cloudflare', hue: 53 }),
    kind('archlinux', 'Arch Linux', endsWith(['PKGBUILD', 'SRCINFO', 'pkg.tar.zst', 'pkg.tar.xz']), { icon: 'brand-archlinux', hue: 238 }),
    kind('hyprland', 'Hyprland', exactly(['hyprland.conf', 'hyprlock.conf', 'hypridle.conf', 'hyprpaper.conf']), { icon: 'brand-hyprland', hue: 215 }),
    // .fig は、MATLAB の図でも使うので、入れない
    kind('figma', 'Figma', [{ field: 'basename', op: 'regex', value: '^figma\\.config\\.json$|\\.figma\\.[jt]sx?$' }], { icon: 'brand-figma', hue: 36 }),
    kind('rust', 'Rust', [{ field: 'basename', op: 'regex', value: '\\.(rs|rlib)$|^(Cargo\\.(toml|lock)|rust-toolchain(\\.toml)?|\\.?rustfmt\\.toml|\\.?clippy\\.toml)$' }], { icon: 'brand-rust', hue: 50 }),
    kind('nodejs', 'Node.js', [{ field: 'basename', op: 'regex', value: '\\.node$|^\\.(nvmrc|node-version)$' }], { icon: 'brand-nodejs', hue: 139 }),
    // gradle-wrapper.jar は Gradle のまま（上にある）
    kind('java', 'Java', ext(['java', 'jar', 'class']), { icon: 'brand-java', hue: 63 }),
    kind('kotlin', 'Kotlin', ext(['kt', 'kts']), { icon: 'brand-kotlin', hue: 289 }),
    kind('svelte', 'Svelte', endsWith(['svelte', 'svelte.js', 'svelte.ts', 'svelte.config.js', 'svelte.config.ts']), { icon: 'brand-svelte', hue: 34 }),
    kind('swift', 'Swift', ext(['swift']), { icon: 'brand-swift', hue: 32 }),
    kind('toml', 'TOML', ext(['toml']), { icon: 'brand-toml', hue: 39 }),
    // .h could be C, C++ or Objective-C, so it is not a product rule; the header rule below takes it
    kind('c', 'C', ext(['c']), { icon: 'brand-c', hue: 251 }),
    kind('cpp', 'C++', ext(['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx']), { icon: 'brand-cpp', hue: 250 }),
    kind('csharp', 'C#', ext(['cs', 'csx', 'csproj']), { icon: 'brand-csharp', hue: 282 }),
    kind('go', 'Go', endsWith(['go', 'go.mod', 'go.sum', 'go.work']), { icon: 'brand-go', hue: 224 }),
    kind('lua', 'Lua', ext(['lua', 'rockspec']), { icon: 'brand-lua', hue: 278 }),
    kind('ruby', 'Ruby', ext(['rb']), { icon: 'brand-ruby', hue: 28 }),
    kind('bash', 'Bash', ext(['sh']), { icon: 'brand-bash', hue: 138 }),
    kind('powershell', 'PowerShell', ext(['ps1', 'psm1', 'psd1']), { icon: 'brand-powershell', hue: 261 }),
    kind('apple', 'Apple', ext(['dmg', 'ipa', 'plist', 'icns', 'mobileconfig', 'mobileprovision']), { icon: 'brand-apple', hue: 257 }),
    kind('windows', 'Windows', ext(['exe', 'msi', 'msix', 'msixbundle', 'appx', 'appxbundle', 'msu', 'dll', 'reg']), { icon: 'brand-windows', hue: 251 }),
    kind('vim', 'Vim', endsWith(['vim', 'vimrc', '_vimrc', 'gvimrc', 'viminfo', 'ideavimrc']), { icon: 'brand-vim', hue: 147 }),
    kind('sass', 'Sass', ext(['scss', 'sass']), { icon: 'brand-sass', hue: 351 }),
    kind('yaml', 'YAML', ext(['yaml', 'yml']), { icon: 'brand-yaml', hue: 27 }),
    kind('vscode', 'VS Code', endsWith(['code-workspace', 'vsix', 'vscodeignore']), { icon: 'brand-vscode', hue: 249 }),
    kind('visual-studio', 'Visual Studio', endsWith(['sln', 'slnx', 'vcxproj', 'vcxproj.filters', 'vsconfig']), { icon: 'brand-visual-studio', hue: 301 }),
    kind('linux', 'Linux', ext(['appimage', 'deb', 'rpm', 'flatpak', 'flatpakref', 'desktop']), { icon: 'brand-linux', hue: 88 }),
    kind('unity', 'Unity', ext(['unity', 'prefab', 'unitypackage']), { icon: 'brand-unity', hue: 251 }),
    kind('blender', 'Blender', ext(['blend', 'blend1', 'blend2']), { icon: 'brand-blender', hue: 57 }),
    kind('zig', 'Zig', ext(['zig', 'zon']), { icon: 'brand-zig', hue: 72 }),
    kind('nix', 'Nix', endsWith(['nix', 'flake.lock']), { icon: 'brand-nix', hue: 263 }),
    kind('wasm', 'WebAssembly', ext(['wasm', 'wat']), { icon: 'brand-wasm', hue: 282 }),
    kind('jupyter', 'Jupyter', ext(['ipynb']), { icon: 'brand-jupyter', hue: 48 }),
    // 他の拡張子（.docm・.odt など）は、下の「ワードプロセッサ」「表計算」「プレゼンテーション」。同じ拡張子を 2 つのルールに持たせない（rules.overlap.test.ts）
    kind('word', 'Word', ext(['doc', 'docx']), { icon: 'brand-word', hue: 260 }),
    kind('excel', 'Excel', ext(['xls', 'xlsx']), { icon: 'brand-excel', hue: 155 }),
    kind('powerpoint', 'PowerPoint', ext(['ppt', 'pptx']), { icon: 'brand-powerpoint', hue: 35 }),
    kind('adobe', 'Adobe', ext(['indd', 'idml', 'aep', 'aepx', 'prproj', 'xd', 'sesx']), { icon: 'brand-adobe', hue: 29 }),
    kind('photoshop', 'Photoshop', ext(['psd', 'psb']), { icon: 'brand-photoshop', hue: 246 }),
    kind('illustrator', 'Illustrator', ext(['ai']), { icon: 'brand-illustrator', hue: 65 }),
    kind('obsidian', 'Obsidian', ext(['canvas']), { icon: 'brand-obsidian', hue: 293 }),
    // 言語。上の製品のルール（vite.config.ts・*.svelte.ts など）より後におく。
    // .ts は動画（MPEG-TS）の名前でもあるが、TypeScript にする。.mts はビデオカメラの動画に多いので、.d.mts だけ
    kind('react', 'React', ext(['jsx', 'tsx']), { icon: 'brand-react', hue: 219 }),
    kind('vue', 'Vue', [{ field: 'basename', op: 'regex', value: '\\.vue$|^vue\\.config\\.[cm]?[jt]s$' }], { icon: 'brand-vue', hue: 161 }),
    // No color of its own: the TypeScript rule below gives it
    kind('test', 'TypeScript のテスト', matching('\\.(test|spec)\\.ts$'), { icon: 'flask-conical' }),
    kind('typescript', 'TypeScript', [{ field: 'basename', op: 'regex', value: '\\.(ts|cts|d\\.mts)$|^tsconfig(\\..+)?\\.json$' }], { icon: 'brand-typescript', hue: 253 }),
    kind('javascript', 'JavaScript', [{ field: 'basename', op: 'regex', value: '\\.(js|mjs|cjs)$|^jsconfig(\\..+)?\\.json$' }], { icon: 'brand-javascript', hue: 101 }),
    kind('html', 'HTML', ext(['html', 'htm', 'xhtml']), { icon: 'brand-html5', hue: 36 }),
    kind('css', 'CSS', ext(['css']), { icon: 'brand-css3', hue: 247 }),
  ].map((r) => ({ ...r, conditions: [FILE_ONLY, ...r.conditions] }));
  const others: AppearanceRule[] = [
    kind('ini', 'INI, CONF, properties', matching('\\.(ini|conf|properties|pro)$|^\\.(editorconfig|nycrc)$'), { icon: 'file-cog' }),
    kind('terminal', 'BAT, CMD, ZSH, fish', matching('\\.(bat|cmd|zsh|fish)$|^pre-(commit|push)$'), { icon: 'terminal' }),
    kind(
      'settings',
      '設定ファイル',
      endsWith(['bash_profile', 'bashrc', 'clang-format', 'clang-tidy', 'ds_store', 'gitconfig', 'luacheckrc', 'luaurc', 'pylintrc', 'zprofile', 'zshenv', 'zshrc', 'config', 'Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props', 'cfg']),
      { icon: 'settings' },
    ),
    kind('video', '動画', ext(['3gp', 'cast', 'm4v', 'mkv', 'mov', 'mp4', 'ogv', 'ogx', 'webm', 'wmv']), { icon: 'film', hue: 62 }),
    kind('audio', '音声', ext(['aac', 'aif', 'aiff', 'ape', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'pcm', 'spx', 'wav', 'wma', 'wv', 'wvc']), { icon: 'eighth-notes', hue: 240 }),
    kind('archive', 'アーカイブ', ext(['7z', 'br', 'bz', 'bz2', 'bz3', 'gz', 'rar', 'tar', 'tgz', 'txz', 'whl', 'xz', 'zip', 'zst']), { icon: 'folder-archive', hue: 76 }),
    kind('database', 'データベース', ext(['sql', 'sqlite', 'sqlite3', 'db', 'pdb']), { icon: 'database' }),
    kind('spreadsheet', '表計算', ext(['xlsm', 'xlsb', 'xltx', 'xltm', 'xlt', 'ods', 'fods']), { icon: 'file-spreadsheet', hue: 155 }),
    kind('table', 'CSV, TSV', ext(['csv', 'tsv']), { icon: 'table', hue: 145 }),
    kind('document', 'ワードプロセッサ', ext(['docm', 'dotx', 'dotm', 'dot', 'odt', 'fodt']), {icon: 'file-text', hue: 260}),
    kind('presentation', 'プレゼンテーション', ext(['pptm', 'potx', 'potm', 'pot', 'ppsx', 'ppsm', 'pps', 'odp', 'fodp']), {icon: 'file-chart-pie', hue: 227}),
    kind('json', 'JSON', ext(['cson', 'json', 'jsonc', 'jsonl', 'tsbuildinfo']), { icon: 'braces', hue: 109 }),
    kind('ebook', '電子書籍', ext(['ebook', 'epub', 'mobi']), { icon: 'book-open', hue: 70 }),
    kind('sha', 'sha', ext(['sha1', 'sha224', 'sha256', 'sha384', 'sha512']), {icon: 'shield-check'}),
    kind('xml', 'XML', ext(['xml', 'tmx', 'xsd', 'xsl']), { icon: 'code-xml' }),
    kind('font', 'フォント', ext(['woff', 'woff2', 'ttf', 'otf']), { icon: 'type' }),
    kind('binary', 'バイナリ', ext(['o', 'so', 'a', 'bin', 'dat', 'hex', 'img', 'lib', 'elf']), { icon: 'binary' }),
    // The hue of the C rule
    kind('header', 'ヘッダー', ext(['h']), { icon: 'file-h', hue: 251 }),
    // Lock files of a known product (Cargo.lock) are taken by the product rules above
    kind('lock', 'ロックファイル', ext(['lock']), { icon: 'lock' }),
    kind('assembly', 'アセンブリ', ext(['s']), { icon: 'cpu' }),
    kind('key', '鍵', ext(['pem', 'key', 'pub']), { icon: 'key-round' }),
    kind('certificate', '証明書', ext(['crt']), { icon: 'file-key' }),
    kind('log', 'ログ', ext(['log']), { icon: 'scroll-text' }),
    kind('text', 'テキスト', ext(['txt', 'rst']), { icon: 'file-text' }),
    kind('build', 'Makefile, meson.build, GYP', matching('\\.(mk|gyp|gypi)$|^(Makefile|meson\\.build)$'), { icon: 'hammer' }),
    kind('patch', 'パッチ', ext(['patch']), { icon: 'file-diff' }),
    { id: 'default-image', name: '画像', enabled: true, conditions: ext(['png', 'jpe?g', 'gif', 'webp', 'svgz?', 'bmp', 'avif', 'ico']), look: { icon: 'image' } },
    { id: 'default-pdf', name: 'PDF', enabled: true, conditions: [{ field: 'ext', op: 'is', value: 'pdf' }], look: { icon: 'file-pdf' } },
    kind('link-file', 'ファイルへのシンボリックリンク', [{ field: 'kind', op: 'is', value: 'file' }, { field: 'link', op: 'is', value: 'symlink' }], { icon: 'file-symlink' }),
    { id: 'default-file', name: 'ファイル', enabled: true, conditions: [{ field: 'kind', op: 'is', value: 'file' }], look: { icon: 'file' } },
  ];
  return { places, git, dirs, apps, linkBroken, linkDir, hidden, named: commonFolders, folder, files, others };
}

/** 開発や制作で使うフォルダとファイルのルール（初めのルールと同じ順。claude のファイルは、置く場所が違うので別） */
const TOOL_DIRS = [
  ...['android', 'apple', 'gradle', 'tauri', 'svelte', 'npm', 'pnpm', 'vim', 'claude', 'vscode', 'visual-studio', 'linux', 'hyprland', 'cloudflare', 'bun', 'deno', 'jupyter', 'obsidian', 'rust', 'nodejs'],
  ...['php', 'dart', 'astro', 'angular', 'nextjs', 'nuxt', 'prisma', 'terraform', 'vercel', 'gitlab', 'kubernetes', 'cmake', 'scala', 'haskell', 'elixir', 'r', 'julia', 'godot', 'kicad', 'qt', 'tmux'],
  ...['webpack', 'storybook', 'arduino', 'bazel', 'erlang', 'clojure', 'perl', 'ocaml', 'fsharp', 'elm', 'nim', 'freecad', 'kde', 'dropbox', 'gtk', 'vagrant'],
];
const TOOL_FILES = [
  ...['tauri', 'npm', 'pnpm', 'vite', 'tailwind', 'gradle', 'android', 'eslint', 'prettier', 'vitest', 'bun', 'deno', 'cloudflare', 'archlinux', 'hyprland', 'figma', 'rust', 'nodejs'],
  ...['kotlin', 'svelte', 'swift', 'toml', 'c', 'cpp', 'csharp', 'go', 'lua', 'powershell', 'apple', 'windows', 'vim', 'sass', 'yaml', 'vscode', 'visual-studio', 'linux', 'blender', 'zig', 'nix', 'wasm', 'jupyter', 'adobe', 'photoshop', 'illustrator', 'obsidian'],
  ...['react', 'vue', 'typescript', 'javascript', 'html', 'css'],
];
/** TOOL_FILES のあとで足したファイルのルール。初めのルールでは、TOOL_FILES より前 */
const MORE_FILES = [
  ...['php', 'dart', 'astro', 'angular', 'nextjs', 'nuxt', 'graphql', 'prisma', 'terraform', 'vercel', 'gitlab', 'kubernetes', 'cmake', 'scala', 'haskell', 'elixir', 'r', 'julia', 'latex', 'godot', 'kicad', 'qt', 'firefox', 'tmux'],
  ...['webpack', 'storybook', 'arduino', 'bazel', 'erlang', 'clojure', 'perl', 'ocaml', 'fsharp', 'typst', 'elm', 'nim', 'coffeescript', 'solidity', 'freecad', 'krita', 'kde', 'dropbox', 'gtk', 'vagrant'],
];

/**
 * あとから初めのルールに足したものの id と、入れる場所（その id のルールの前。無ければ、次の id の前）。保存済みのルールに無ければ、そこへ入れる（不要なら、無効にする）。
 * 入れたルールは、利用者が足した・変えたルールに譲る（そのルールがどこにあっても、更新の前と同じ表示になる）。
 * 入れる場所は v0.1.87-beta.3 までの並びのもので、今の並びへは入れたあとに regrouped が動かす
 */
const ADDED_LATER: [id: string, ...before: string[]][] = [
  ['default-app-disnans', 'default-folder'],
  ['default-app-fixplor', 'default-folder'],
  ['default-app-kakiume', 'default-folder'],
  ['default-app-pinohub', 'default-folder'],
  ['default-app-offsave', 'default-folder'],
  ['default-link-broken', 'default-claude', 'default-folder'],
  ['default-link-dir', 'default-folder'],
  ['default-link-file', 'default-file'],
  ...TOOL_DIRS.map((x): [string, string] => [`default-${x}-dir`, 'default-app-disnans']),
  ['default-claude', 'default-agents', 'default-settings', 'default-file'],
  ...TOOL_FILES.map((x): [string, string, string] => [`default-${x}`, 'default-settings', 'default-file']),
  // 保存済みの TOOL_FILES より前に入れる（あとに入れると、next.config.ts が TypeScript、pubspec.yaml が YAML になる）
  ...MORE_FILES.map((x): [string, ...string[]] => [`default-${x}`, 'default-tauri', 'default-settings', 'default-file']),
  // ここから下は v0.1.88 で足したもの。入れる場所は、製品のルールをまとめた今の並びでの、すぐ下の初めのルール
  ['default-app-hastrok', 'default-app-kakiume', 'default-link-dir', 'default-folder'],
  ['default-java', 'default-kotlin', 'default-settings', 'default-file'],
  ['default-ruby', 'default-powershell', 'default-settings', 'default-file'],
  ['default-bash', 'default-powershell', 'default-settings', 'default-file'],
  ['default-unity', 'default-blender', 'default-settings', 'default-file'],
  ...['word', 'excel', 'powerpoint'].map((x): [string, ...string[]] => [`default-${x}`, 'default-adobe', 'default-settings', 'default-file']),
  ...ruleGroups().named.map((r): [string, ...string[]] => [r.id, 'default-folder', 'default-settings', 'default-file']),
  ['default-docker-dir', 'default-php', 'default-app-disnans', 'default-folder'],
  // From here on: where each goes in saved rules that still have the current order, matching the order of the defaults
  ['default-readme', 'default-markdown', 'default-settings', 'default-file'],
  ['default-license', 'default-markdown', 'default-settings', 'default-file'],
  ['default-git', 'default-markdown', 'default-settings', 'default-file'],
  ['default-test', 'default-typescript', 'default-settings', 'default-file'],
  ...['ini', 'terminal'].map((x): [string, ...string[]] => [`default-${x}`, 'default-settings', 'default-file']),
  ...['xml', 'font', 'binary', 'header', 'lock', 'assembly', 'key', 'certificate', 'log', 'text', 'build', 'patch'].map((x): [string, ...string[]] => [`default-${x}`, 'default-image', 'default-file']),
];

/** ADDED_LATER のうち、利用者のルールに譲らないもの。譲る仕組みより前の版で足して、画面にもう出ているので、並びの順のままにする（ここへは足さない） */
const ADDED_BY_ORDER = new Set(['default-app-disnans', 'default-app-fixplor', 'default-app-kakiume', 'default-app-pinohub', 'default-app-offsave', 'default-link-broken', 'default-link-dir', 'default-link-file']);

/**
 * Rules that take over names or extensions from an older rule, and that rule. They give way only when the user changed the older rule.
 * Giving way to every user rule would leave an item that the older rule no longer matches with a generic icon (e.g. in a list with a color-only rule)
 */
const TAKES_OVER: Record<string, string> = {
  'default-ini': 'default-settings',
  'default-terminal': 'default-settings',
  'default-folder-public': 'default-folder-shared',
  'default-folder-command': 'default-folder-console',
};

/** v0.1.87-beta.2 の製品のフォルダのルール。名前が「〜 のフォルダ」で、色が無かった */
const BETA2_DIRS = [
  ...[['android', 'Android'], ['apple', 'Apple'], ['gradle', 'Gradle'], ['tauri', 'Tauri'], ['svelte', 'Svelte'], ['npm', 'npm'], ['pnpm', 'pnpm'], ['vim', 'Vim'], ['claude', 'Claude'], ['vscode', 'VS Code']],
  ...[['visual-studio', 'Visual Studio'], ['linux', 'Linux'], ['hyprland', 'Hyprland'], ['cloudflare', 'Cloudflare'], ['bun', 'Bun'], ['deno', 'Deno'], ['jupyter', 'Jupyter'], ['obsidian', 'Obsidian'], ['rust', 'Rust'], ['nodejs', 'Node.js']],
];
/** v0.1.87-beta.2 で、文字の色だったファイルのルール */
const BETA2_TEXT_FILES = [['bun', 'Bun'], ['deno', 'Deno'], ['rust', 'Rust'], ['apple', 'Apple']];

type Former = Partial<Pick<AppearanceRule, 'name' | 'conditions' | 'look'>>;

/**
 * 以前の版の初めのルールで、今と違うところ。保存したルールがこの内容のままなら、利用者は変えていない。
 * 初めのルールの条件か見た目を変えるときは、変える前の内容をここに足す。
 * 名前も書いたものは、名前・条件・見た目がそのままなら、今の名前と見た目にする
 */
const FORMER: Record<string, Former> = {
  ...Object.fromEntries(BETA2_DIRS.map(([x, name]) => [`default-${x}-dir`, { name: `${name} のフォルダ`, look: { icon: `brand-${x}` } }])),
  ...Object.fromEntries(BETA2_TEXT_FILES.map(([x, name]) => [`default-${x}`, { name, look: { icon: `brand-${x}`, color: 'var(--text)' } }])),
  'default-downloads': { look: { icon: 'folder-down' } },
  'default-music': { look: { icon: 'music' } },
  'default-folder': { look: { icon: 'folder', color: 'var(--text)' } },
  'default-image': { conditions: [{ field: 'ext', op: 'regex', value: '^(png|jpe?g|gif|webp|svg|bmp|avif|ico)$' }] },
  'default-markdown': { conditions: [{ field: 'ext', op: 'regex', value: '^(md|mdx)$' }] },
  'default-python': { conditions: [{ field: 'basename', op: 'regex', value: '(^|\\.)(py\\.typed|py|pyc|pyd|pyi|pyo|pyw|pyx)$' }] },
  'default-spreadsheet': { conditions: [{ field: 'ext', op: 'regex', value: '^(xls|xlsx)$' }] },
  'default-pdf': { name: 'PDF', look: { icon: 'file-text' } },
};

/** v0.1.88 の名前のフォルダの「git」の条件。`.git` にも当たっていた */
const GIT_UNTIL_0188: RuleCondition[] = [
  { field: 'kind', op: 'is', value: 'dir' },
  { field: 'basename', op: 'regex', value: '^(?:(__)|[._-])?(git|patches|githooks|submodules)\\1$' },
];
const extFormer = (value: string): Former => ({ conditions: [{ field: 'ext', op: 'regex', value }] });
const extUntil0188 = (value: string): Former[] => [extFormer(value)];

/**
 * v0.1.88 の初めのルールのうち、そのあと中身を変えたもの（変える前の内容）。
 * 使っていて、名前と中身がこのままのルールは、今の中身にする（renewed）
 */
const UNTIL_0188: Record<string, Former[]> = {
  'default-settings': [{ conditions: [{ field: 'basename', op: 'regex', value: '(^|\\.)(bash_profile|bashrc|clang-format|clang-tidy|ds_store|gitconfig|luacheckrc|luaurc|pylintrc|zprofile|zshenv|zshrc|config|Directory\\.Build\\.props|Directory\\.Build\\.targets|Directory\\.Packages\\.props|bat|cfg|conf|ini|yaml|yml)$' }] }],
  'default-spreadsheet': extUntil0188('^(xls|xlsx|xlsm|xlsb|xltx|xltm|xlt|ods|fods)$'),
  'default-document': extUntil0188('^(doc|docx|docm|dotx|dotm|dot|odt|fodt)$'),
  'default-presentation': extUntil0188('^(ppt|pptx|pptm|potx|potm|pot|ppsx|ppsm|pps|odp|fodp)$'),
  ...Object.fromEntries(NAMED_FOLDERS.map(([name, icon]) => [`default-folder-${name}`, [{ look: { icon } }]])),
  'default-folder-workflows': [{ look: { icon: 'folder-play' } }],
  // 2 つ目は、「.git」のルールを使わない一覧で、色だけ新しくしたもの
  'default-folder-git': [{ conditions: GIT_UNTIL_0188, look: { icon: 'folder-git' } }, { conditions: GIT_UNTIL_0188 }],
};

/** Defaults of v0.1.91-beta.2 whose content changed later (the content before the change) */
const UNTIL_0191: Record<string, Former> = {
  // 利用者のフォルダは、どの場所でも当たっていた
  ...Object.fromEntries(ruleGroups().places.map((r) => [r.id, { conditions: r.conditions.filter((c) => c.field !== 'parent') }])),
  ...Object.fromEntries([...NAMED_FOLDERS, ...MORE_NAMED_FOLDERS].filter(([name]) => name in SAME_AS).map(([name, , , list]) => [`default-folder-${name}`, { conditions: folderConditions(name, list) }])),
  'default-git-dir': { look: { icon: 'brand-git' } },
  'default-folder-workflows': { look: { icon: 'folder-play', hue: 228 } },
};

/** Defaults of v0.1.91 whose content changed later (the content before the change) */
const UNTIL_0191_STABLE: Record<string, Former> = {
  'default-folder-shared': { conditions: folderConditions('shared', ['shared', 'common', 'share', 'public']) },
  'default-folder-console': { conditions: folderConditions('console', ['console', 'terminal', 'cli']) },
  'default-folder-temp': { conditions: folderConditions('temp', ['temp', 'tmp', 'cached', 'cache', 'caches']) },
  'default-java': { conditions: [FILE_ONLY, { field: 'ext', op: 'regex', value: '^(java|jar)$' }] },
  'default-android': { conditions: [FILE_ONLY, { field: 'basename', op: 'regex', value: '(^|\\.)(apk|apks|aab|aar|AndroidManifest\\.xml)$' }] },
  'default-archive': extFormer('^(7z|bz|bz2|bz3|gz|rar|tgz|txz|xz|zip|zst)$'),
  'default-database': extFormer('^(sql|sqlite|sqlite3)$'),
  'default-json': extFormer('^(cson|json|jsonc|jsonl)$'),
  'default-settings': { conditions: [{ field: 'basename', op: 'regex', value: '(^|\\.)(bash_profile|bashrc|clang-format|clang-tidy|ds_store|gitconfig|luacheckrc|luaurc|pylintrc|zprofile|zshenv|zshrc|config|Directory\\.Build\\.props|Directory\\.Build\\.targets|Directory\\.Packages\\.props|bat|cfg|conf|ini)$' }] },
};

/** A rule that no longer has a user folder's name need not give way to that folder's rule */
const NO_LONGER_YIELDS: Record<string, string> = { 'default-folder-shared': 'default-public' };

/** What an older version's content does not state was the same as in the version after it */
const formersOf = (id: string): Former[] => {
  let formers = [...(FORMER[id] ? [FORMER[id]] : []), ...(UNTIL_0188[id] ?? [])];
  // From the older version to the newer
  for (const last of [UNTIL_0191[id], UNTIL_0191_STABLE[id]]) {
    if (last) formers = [last, ...formers.map((former) => ({ ...last, ...former }))];
  }
  return formers;
};

const example = (name: string, kind: 'file' | 'dir' = 'file'): RuleTarget => ({ name, path: name, kind });
/** UNTIL_0188 から当たる対象を減らしたルールの、外した対象の例 */
const NARROWED: Record<string, RuleTarget[]> = {
  // The user folder rules exist to stop matching outside home, so they are not listed here.
  // Neither is what moved to another rule (public from shared, cli from console, bat, conf and ini from settings): changing its look is the point
  'default-settings': [example('x.yaml'), example('x.yml')],
  'default-spreadsheet': [example('x.xls'), example('x.xlsx')],
  'default-document': [example('x.doc'), example('x.docx')],
  'default-presentation': [example('x.ppt'), example('x.pptx')],
  'default-folder-git': [example('.git', 'dir')],
};

type Shape = Pick<AppearanceRule, 'conditions' | 'look'>;

/** 表示を決める内容（条件と見た目）。名前、オン・オフ、順番は含めない */
const shapeOf = ({ conditions, look }: Shape): string =>
  JSON.stringify([conditions.map((c) => [c.field, c.op, c.value, c.not === true]), [look.icon, look.hue, look.color, look.opacity]]);

/** 利用者が足したか、条件か見た目を変えたルールか（初め = 同じ id の初めのルール） */
function isUsersRule(r: AppearanceRule, initial: AppearanceRule | undefined, comparable: (r: Shape) => string): boolean {
  if (!initial) return true;
  const shape = comparable(r);
  return shape !== comparable(initial) && formersOf(r.id).every((former) => shape !== comparable({ ...initial, ...former }));
}

const sameLook = (a: RuleLook | null, b: RuleLook | null): boolean => a?.icon === b?.icon && a?.hue === b?.hue && a?.color === b?.color && a?.opacity === b?.opacity;

/**
 * 使っていて、名前と中身が以前の初めのルールのままのものを、今の中身にする（オフにしたルールと、名前か中身を変えたルールは、そのまま）。位置は変えない。
 * 当たる対象を減らすのは、外す対象の見た目が変わらないときだけ。その対象を持つ製品のルールをオフ・変更した一覧や、汎用のルールより下へ動かした一覧では、減らさない
 */
function renewed(list: AppearanceRule[], byId: ReadonlyMap<string, AppearanceRule>): AppearanceRule[] {
  const out = [...list];
  for (const [i, r] of list.entries()) {
    const initial = byId.get(r.id);
    if (!initial || !(UNTIL_0188[r.id] || UNTIL_0191[r.id] || UNTIL_0191_STABLE[r.id]) || !r.enabled || r.name !== initial.name) continue;
    const shape = shapeOf(r);
    if (formersOf(r.id).every((former) => shape !== shapeOf({ ...initial, ...former }))) continue;
    const stale = NO_LONGER_YIELDS[r.id];
    const full = givingWay({ ...(stale ? noLongerGivesWay(r, stale) : r), look: initial.look, conditions: initial.conditions }, initial.givesWayTo ?? []);
    const narrowed = out.map((x, k) => (k === i ? full : x));
    const next = (NARROWED[r.id] ?? []).every((item) => sameLook(lookOf(item, out), lookOf(item, narrowed))) ? full : { ...r, look: initial.look };
    if (shapeOf(next) !== shape) out[i] = next;
  }
  return out;
}

/** v0.1.87-beta.3 までの並びで、置き場所が版や更新の仕方で違うもの */
const FLOATING_LINKS = ['default-link-broken', 'default-link-dir', 'default-hidden'];
const FLOATING_TAIL = ['default-link-file', 'default-image', 'default-pdf'];

function givingWay(rule: AppearanceRule, ids: string[]): AppearanceRule {
  const all = [...new Set([...(rule.givesWayTo ?? []), ...ids])];
  return all.length === (rule.givesWayTo?.length ?? 0) ? rule : { ...rule, givesWayTo: all };
}

/**
 * v0.1.87-beta.3 までの初めの並びのままの一覧を、製品のルールをまとめた今の並びにする。当たる項目の見た目は変えない。
 * 並びを自分で変えた一覧（初めのルールの順が違う・足したルールが製品のルールの間にある・「フォルダ」を無効にした）は、そのまま。
 * users = 利用者が足したか変えたルールの id。added = いま入れた初めのルールの id（利用者が並べたものではない）
 */
function regrouped(list: AppearanceRule[], users: ReadonlySet<string>, added: ReadonlySet<string>): AppearanceRule[] {
  const g = ruleGroups();
  const former = new Map(formerOrder(g).map((id, i) => [id, i]));
  const floating = [...FLOATING_LINKS, ...FLOATING_TAIL];
  const isDefault = (r: AppearanceRule): boolean => former.has(r.id);
  const settled = (r: AppearanceRule): boolean => isDefault(r) && !floating.includes(r.id);
  // 並べ替えたかは、保存されていた行だけで見る（削除した初めのルールは、初めの位置ではないところへ入れ直される）
  const stays = (r: AppearanceRule): boolean => settled(r) && !added.has(r.id);
  const ranks = list.filter(stays).map((r) => former.get(r.id)!);
  if (ranks.some((x, i) => i > 0 && x < ranks[i - 1])) return list;
  const idsOf = (rules: AppearanceRule[]): Set<string> => new Set(rules.map((r) => r.id));
  const dirs = idsOf([...g.dirs, ...g.apps]);
  const files = idsOf(g.files);
  const firstDir = list.findIndex((r) => dirs.has(r.id));
  const firstFile = list.findIndex((r) => files.has(r.id));
  if (firstDir < 0 || firstFile < 0 || !list.some((r) => r.id === 'default-folder' && r.enabled)) return list;
  const prevSettled = (i: number): string | undefined => list.slice(0, i).reverse().find(stays)?.id;
  const nextSettled = (i: number): string | undefined => list.slice(i + 1).find(stays)?.id;
  const firstKeptDir = list.find((r) => dirs.has(r.id) && !added.has(r.id))?.id;
  const moved = list.some((r, i) => {
    if (added.has(r.id)) return false;
    if (FLOATING_LINKS.includes(r.id)) return ![firstKeptDir, 'default-folder', 'default-claude'].includes(nextSettled(i));
    return FLOATING_TAIL.includes(r.id) && nextSettled(i) !== 'default-file' && prevSettled(i) !== 'default-folder';
  });
  // .git から製品のルールの終わりまでの間に足したルールがあると、並べ替えると優先順位が変わる
  const block = idsOf([...g.git, ...g.dirs, ...g.apps, ...g.files]);
  const inBlock = (r: AppearanceRule): boolean => block.has(r.id) && !added.has(r.id);
  const first = list.findIndex(inBlock);
  const last = list.reduce((at, r, i) => (inBlock(r) ? i : at), first);
  if (moved || list.some((r, i) => !isDefault(r) && i > first && i < last)) return list;

  const order = defaultRules().map((r) => r.id);
  // リンクのルールが製品のルールより上にあった一覧は、上のまま（リンクのアイコンで見えていたものを変えない）
  const raised = new Set<string>();
  for (const [id, below] of [['default-link-dir', firstDir], ['default-link-file', firstFile]] as const) {
    const at = list.findIndex((r) => r.id === id);
    if (at < 0 || at > below) continue;
    raised.add(id);
    order.splice(order.indexOf(id), 1);
    order.splice(order.indexOf('default-link-broken') + 1, 0, id);
  }
  const result = list.filter(isDefault).sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  // 足したルールは、製品のルールの上にあったものは直前の初めのルールの後ろ、下にあったものは直後の初めのルールの前
  for (let i = first - 1; i >= 0; i--) {
    if (isDefault(list[i])) continue;
    const anchor = prevSettled(i);
    result.splice(anchor ? result.findIndex((r) => r.id === anchor) + 1 : 0, 0, list[i]);
  }
  for (let i = last + 1; i < list.length; i++) {
    if (isDefault(list[i])) continue;
    const anchor = list.slice(i + 1).find((r) => isDefault(r) && !added.has(r.id))?.id;
    result.splice(anchor ? result.findIndex((r) => r.id === anchor) : result.length, 0, list[i]);
  }

  const was = new Map(list.map((r, i) => [r.id, i]));
  return result.map((r, i) => {
    // 変えた製品のファイルのルールは、条件を変えずに、今までどおりフォルダに当てない
    if (users.has(r.id)) return files.has(r.id) ? givingWay(r, ['default-folder']) : r;
    let next = files.has(r.id) && !r.conditions.some(isFileOnly) ? { ...r, conditions: [FILE_ONLY, ...r.conditions] } : r;
    // 利用者のルールより上へ動いたルールは、そのルールに譲る。上へ移したリンクのルールは、もともと上にあったアイコンのあるルール（.git・画像など）に譲る
    const yields = (u: AppearanceRule): boolean => users.has(u.id) || (raised.has(r.id) && u.look.icon !== undefined);
    return givingWay(next, result.slice(i + 1).filter((u) => yields(u) && was.get(u.id)! < was.get(r.id)!).map((u) => u.id));
  });
}

/** 譲る相手を外す（id が無ければ、全部） */
function noLongerGivesWay({ givesWayTo, ...rule }: AppearanceRule, id?: string): AppearanceRule {
  const rest = id === undefined ? [] : (givesWayTo ?? []).filter((x) => x !== id);
  return rest.length > 0 ? { ...rule, givesWayTo: rest } : rule;
}

/** 条件か見た目を変えたルールは、他に譲らず、並びの順のとおりに当てる */
export function editedRule(before: AppearanceRule, after: AppearanceRule): AppearanceRule {
  return shapeOf(before) === shapeOf(after) ? after : noLongerGivesWay(after);
}

/** ルールを to 番目（0 から）へ動かす。動かしたルールと、その上になったルールの間は、並びの順のとおりにする */
export function moveRule(rules: AppearanceRule[], id: string, to: number): AppearanceRule[] {
  const from = rules.findIndex((r) => r.id === id);
  const at = Math.max(0, Math.min(rules.length - 1, to));
  if (from < 0 || from === at) return rules;
  const passed = new Set(rules.slice(from + 1, at + 1).map((r) => r.id));
  const next = rules.filter((r) => r.id !== id);
  next.splice(at, 0, noLongerGivesWay(rules[from]));
  return next.map((r) => (passed.has(r.id) && r.givesWayTo?.includes(id) ? noLongerGivesWay(r, id) : r));
}

export function withAddedDefaults(saved: AppearanceRule[]): AppearanceRule[] {
  const defaults = defaultRules();
  const byId = new Map(defaults.map((r) => [r.id, r]));
  const files = new Set(ruleGroups().files.map((r) => r.id));
  // 製品のファイルのルールは、「種類がファイル」の条件を除いて比べる（v0.1.87-beta.3 までは無かった）
  const comparableFor = (id: string) => (r: Shape): string => shapeOf(files.has(id) ? { ...r, conditions: r.conditions.filter((c) => !isFileOnly(c)) } : r);
  let out = saved.map((r) => {
    const initial = byId.get(r.id);
    const former = FORMER[r.id];
    if (initial && r.name === former?.name && comparableFor(r.id)(r) === comparableFor(r.id)({ ...initial, ...former })) return { ...r, name: initial.name, look: initial.look };
    return r;
  });
  const usersRules = out.filter((r) => isUsersRule(r, byId.get(r.id), comparableFor(r.id))).map((r) => r.id);
  const added = new Set<string>();
  // 「フォルダ」をリンクとアプリのルールより上へ動かした一覧では、名前のフォルダのルールを「フォルダ」の下に入れる（当たる項目の見た目を変えない）
  const folderAt = saved.findIndex((r) => r.id === 'default-folder');
  const under = folderAt >= 0 ? saved.slice(folderAt + 1) : [];
  const raisedFolder = under.some((r) => r.id === 'default-link-dir') && under.some((r) => r.id.startsWith('default-app-'));
  const common = new Set(ruleGroups().named.map((r) => r.id));
  for (const [id, ...before] of ADDED_LATER) {
    if (out.some((r) => r.id === id)) continue;
    added.add(id);
    const anchor = raisedFolder && common.has(id) ? under[0].id : before.find((b) => out.some((r) => r.id === b));
    const at = out.findIndex((r) => r.id === anchor);
    if (at < 0) continue;
    const rule = byId.get(id)!;
    const yieldsTo = TAKES_OVER[id] ? usersRules.filter((x) => x === TAKES_OVER[id]) : usersRules;
    out = [...out.slice(0, at), ADDED_BY_ORDER.has(id) ? rule : givingWay(rule, yieldsTo), ...out.slice(at)];
  }
  out = renewed(regrouped(out, new Set(usersRules), added), byId);
  return out.length === saved.length && out.every((r, i) => r === saved[i]) ? saved : out;
}

export function newRule(id: string): AppearanceRule {
  return { id, name: '', enabled: true, conditions: [{ field: 'kind', op: 'is', value: 'dir' }], look: {} };
}
