import { describe, expect, it } from 'vitest';
import type { Entry } from '@3pino/explorer-kit';
import { type RuleHome, type RuleLook, defaultRules, DIM_OPACITY, editedRule, fieldValue, hueColor, lookOf, matchesCondition, matchesRule, moveRule, newRule, parseRules, withAddedDefaults, type AppearanceRule } from './rules';
import { loadLucide, lookupIcon } from '@3pino/ui-kit-web/icons';
import { defineBrandIcons } from '@3pino/ui-kit-web/brandIcons';
import { isLucideName, LUCIDE_NAMES, lucideAliases, lucideCanonical, searchLucide } from './lucideIcons';
import aliasTable from './lucideAliases.json';
import { entryStyleOf } from './ruleStyle';
import { iconOf, searchIcons } from './ruleIcons';

const e = (name: string, kind: 'file' | 'dir' = 'file', path = `home/me/${name}`): Entry => ({ name, path, kind, size: 1, modified: 0, mime: null }) as Entry;
/** `e()` の項目が直下になるホーム */
const HOME: RuleHome = { dir: 'home/me', userDirs: [] };
const rule = (id: string, conditions: AppearanceRule['conditions'], look: AppearanceRule['look'], enabled = true): AppearanceRule => ({ id, name: id, enabled, conditions, look });

/** v0.1.87-beta.3 の初めの並び */
const BETA3_ORDER =
  'desktop downloads documents pictures music videos library public git-dir github-dir android-dir apple-dir gradle-dir tauri-dir svelte-dir npm-dir pnpm-dir vim-dir claude-dir vscode-dir visual-studio-dir linux-dir hyprland-dir cloudflare-dir bun-dir deno-dir jupyter-dir obsidian-dir rust-dir nodejs-dir php-dir dart-dir astro-dir angular-dir nextjs-dir nuxt-dir prisma-dir terraform-dir vercel-dir gitlab-dir kubernetes-dir cmake-dir scala-dir haskell-dir elixir-dir r-dir julia-dir godot-dir kicad-dir qt-dir tmux-dir webpack-dir storybook-dir arduino-dir bazel-dir erlang-dir clojure-dir perl-dir ocaml-dir fsharp-dir elm-dir nim-dir freecad-dir kde-dir dropbox-dir gtk-dir vagrant-dir app-disnans app-fixplor app-kakiume app-pinohub app-offsave link-broken link-dir hidden folder claude agents playwright markdown python docker php dart astro angular nextjs nuxt graphql prisma terraform vercel gitlab kubernetes cmake scala haskell elixir r julia latex godot kicad qt firefox tmux webpack storybook arduino bazel erlang clojure perl ocaml fsharp typst elm nim coffeescript solidity freecad krita kde dropbox gtk vagrant tauri npm pnpm vite tailwind gradle android eslint prettier vitest bun deno cloudflare archlinux hyprland figma rust nodejs kotlin svelte swift toml c cpp csharp go lua powershell apple windows vim sass yaml vscode visual-studio linux blender zig nix wasm jupyter adobe photoshop illustrator obsidian react vue typescript javascript html css settings video audio archive database spreadsheet table document presentation json ebook sha image pdf link-file file'
    .split(' ')
    .map((x) => `default-${x}`);

/** v0.1.87 が保存した PDF のルールのアイコンは file-text */
const oldPdf = (r: AppearanceRule): AppearanceRule => (r.id === 'default-pdf' ? { ...r, look: { icon: 'file-text' } } : r);

/** v0.1.88 までの汎用のルールの条件。製品のルールと同じ拡張子も持っていた */
const OLD_VALUES: Record<string, string> = {
  'default-settings': '(^|\\.)(bash_profile|bashrc|clang-format|clang-tidy|ds_store|gitconfig|luacheckrc|luaurc|pylintrc|zprofile|zshenv|zshrc|config|Directory\\.Build\\.props|Directory\\.Build\\.targets|Directory\\.Packages\\.props|bat|cfg|conf|ini|yaml|yml)$',
  'default-spreadsheet': '^(xls|xlsx|xlsm|xlsb|xltx|xltm|xlt|ods|fods)$',
  'default-document': '^(doc|docx|docm|dotx|dotm|dot|odt|fodt)$',
  'default-presentation': '^(ppt|pptx|pptm|potx|potm|pot|ppsx|ppsm|pps|odp|fodp)$',
  'default-archive': '^(7z|bz|bz2|bz3|gz|rar|tgz|txz|xz|zip|zst)$',
  'default-database': '^(sql|sqlite|sqlite3)$',
  'default-json': '^(cson|json|jsonc|jsonl)$',
};
/** v0.1.88 が保存した形。名前のフォルダには色が無く、「git」は .git にも当たった */
const asOf0188 = (r: AppearanceRule): AppearanceRule => {
  if (r.id.startsWith('default-folder-')) return { ...r, conditions: r.conditions.filter((c) => !c.not), look: { icon: r.look.icon } };
  return r.id in OLD_VALUES ? { ...r, conditions: [{ ...r.conditions[0], value: OLD_VALUES[r.id] }] } : r;
};
/** Rules added after v0.1.91 */
const NEW_FILES = ['readme', 'license', 'git', 'test', 'ini', 'terminal', 'xml', 'font', 'binary', 'header', 'lock', 'assembly', 'key', 'certificate', 'log', 'text', 'build', 'patch'].map((x) => `default-${x}`);
const NEW_FOLDERS = [
  ...['ui', 'utils', 'app', 'debug', 'api', 'event', 'messages', 'resource', 'generator', 'class', 'development', 'scripts', 'public', 'i18n', 'views'],
  ...['hook', 'benchmark', 'theme', 'typescript', 'kotlin', 'java', 'javascript', 'python', 'include', 'controller', 'connection', 'examples', 'meta', 'command', 'tools', 'rules', 'claude', 'trash', 'attachment'],
].map((x) => `default-folder-${x}`);
const NEW_RULES = [...NEW_FILES, ...NEW_FOLDERS];
/** The values, before the change, of conditions changed after v0.1.91 */
const VALUES_0191: Record<string, string> = {
  'default-folder-shared': '^(?:(__)|[._-])?(shared|common|share|public)\\1$',
  'default-folder-console': '^(?:(__)|[._-])?(console|terminal|cli)\\1$',
  'default-folder-temp': '^(?:(__)|[._-])?(temp|tmp|cached|cache|caches)\\1$',
  'default-android': '(^|\\.)(apk|apks|aab|aar|AndroidManifest\\.xml)$',
  'default-archive': '^(7z|bz|bz2|bz3|gz|rar|tgz|txz|xz|zip|zst)$',
  'default-database': '^(sql|sqlite|sqlite3)$',
  'default-json': '^(cson|json|jsonc|jsonl)$',
  'default-java': '^(java|jar)$',
  'default-settings': '(^|\\.)(bash_profile|bashrc|clang-format|clang-tidy|ds_store|gitconfig|luacheckrc|luaurc|pylintrc|zprofile|zshenv|zshrc|config|Directory\\.Build\\.props|Directory\\.Build\\.targets|Directory\\.Packages\\.props|bat|cfg|conf|ini)$',
};
/** The defaults as v0.1.91 saved them */
const v0191 = (): AppearanceRule[] =>
  defaultRules()
    .filter((r) => !NEW_RULES.includes(r.id))
    .map((r) => {
      const value = VALUES_0191[r.id];
      if (!value) return r;
      const conditions = r.conditions.map((c) => (c.op === 'regex' ? { ...c, value } : c));
      return { ...r, conditions, ...(r.id === 'default-folder-shared' ? { givesWayTo: ['default-public'] } : {}) };
    });
/** Names of the named folders in v0.1.91-beta.2, only those that got more names later */
const NAMES_BETA2: Record<string, string> = {
  test: 'test|tests|testing|snapshots|spec|specs|testfiles',
  dist: 'dist|out|output|outputs|build|builds|release|bin|distribution|built|compiled|export|exports|exported',
  packages: 'package|packages|pkg|pkgs|serverpackages|devpackages|dependencies|lib|libs|libraries|vendor|vendors|thirdparty|third-party|lib64|external|externals|crates',
  shared: 'shared|common',
  console: 'console',
  database: 'db|data|database|databases|sql|storage|migrations|migration|seeds|seeders|seed|seeding',
  downloader: 'downloader|downloaders',
  container: 'container|containers|devcontainer',
  docs: 'doc|docs|document|documentation|post|posts|article|articles|wiki|news|blog|knowledge|diary|note|notes|instruction|instructions',
  tasks: 'tasks|tickets',
  agents: 'bot|bots|robot|robots|agent|agents|prompt|prompts',
  git: 'git|patches|githooks|submodules',
  keys: 'key|keys|token|tokens|jwt|secret|secrets',
  temp: 'temp|tmp|cached|cache',
  video: 'vid|vids|video|movie',
  audio: 'aud|auds|audio|audios|song|songs|sound|sounds|voice|voices|recordings|playlist|playlists',
  routes: 'routes|router|routers|navigation|navigations|routing',
  license: 'license|licenses',
  deprecated: 'deprecated',
  backup: 'bkp|bkps|bak|baks|backup|backups|back-up|back-ups|history|histories',
};
/** The defaults as v0.1.91-beta.2 saved them */
const beta0191 = (): AppearanceRule[] =>
  v0191()
    .filter((r) => r.id !== 'default-docker-dir' && r.id !== 'default-folder-images')
    .map(({ givesWayTo: _, ...r }) => {
      const names = NAMES_BETA2[r.id.replace('default-folder-', '')];
      if (names) return { ...r, conditions: r.conditions.map((c) => (c.field === 'basename' && c.op === 'regex' ? { ...c, value: `^(?:(__)|[._-])?(${names})\\1$` } : c)) };
      if (r.id === 'default-git-dir') return { ...r, look: { icon: 'brand-git' } };
      if (r.id === 'default-folder-workflows') return { ...r, look: { icon: 'folder-play', hue: 228 } };
      return { ...r, conditions: r.conditions.filter((c) => c.field !== 'parent') };
    });
/** 初めのルールにない譲る相手を持つルール */
const givingWayMore = (list: AppearanceRule[]): AppearanceRule[] => {
  const initial = new Map(defaultRules().map((r) => [r.id, r.givesWayTo ?? []]));
  return list.filter((r) => r.givesWayTo?.some((id) => !initial.get(r.id)?.includes(id)));
};
/** v0.1.90 のあとで足した名前のフォルダ */
const ADDED_FOLDERS = ['link', 'home', 'mobile', 'video', 'audio', 'functions', 'coverage', 'mappings', 'routes', 'snippet', 'license', 'error', 'deprecated', 'backup', 'images'].map((x) => `default-folder-${x}`);
/** v0.1.90 が保存した初めのルール */
const v0190 = (): AppearanceRule[] => beta0191().filter((r) => !ADDED_FOLDERS.includes(r.id));
const v0188 = (): AppearanceRule[] => v0190().map(asOf0188);

/** v0.1.87-beta.3 が保存した初めのルール。製品のファイルのルールに「種類がファイル」の条件が無く、並びも違う */
const beta3 = (): AppearanceRule[] => {
  const byId = new Map(v0188().map((r) => [r.id, oldPdf(r)]));
  return BETA3_ORDER.map((id) => {
    const r = byId.get(id)!;
    const productFile = id !== 'default-file' && id !== 'default-link-file' && r.conditions[0].field === 'kind' && r.conditions[0].value === 'file';
    return productFile ? { ...r, conditions: r.conditions.slice(1) } : r;
  });
};

describe('条件で比べる値', () => {
  it('名前・拡張子（ドットなし）・拡張子を除いた名前・種類・パス。.env は拡張子なし。フォルダは拡張子なし', () => {
    expect(['basename', 'stem', 'ext', 'kind', 'path'].map((f) => fieldValue(e('a.tar.gz'), f as never))).toEqual(['a.tar.gz', 'a.tar', 'gz', 'file', 'home/me/a.tar.gz']);
    expect([fieldValue(e('.env'), 'stem'), fieldValue(e('.env'), 'ext')]).toEqual(['.env', '']);
    expect([fieldValue(e('noext'), 'stem'), fieldValue(e('noext'), 'ext')]).toEqual(['noext', '']);
    expect([fieldValue(e('my.folder', 'dir'), 'stem'), fieldValue(e('my.folder', 'dir'), 'ext'), fieldValue(e('my.folder', 'dir'), 'kind')]).toEqual(['my.folder', '', 'dir']);
  });
});

describe('条件・ルール', () => {
  it('等しい・含む・始まる・終わる（大文字小文字は区別しない）・正規表現。「でない」で逆。壊れた正規表現は、いつも合わない', () => {
    const c = (op: never, value: string, not = false) => matchesCondition(e('Report-2024.PDF'), { field: 'basename', op, value, not });
    expect([c('is' as never, 'report-2024.pdf'), c('contains' as never, 'PORT'), c('startsWith' as never, 'rep'), c('endsWith' as never, '.pdf'), c('regex' as never, '^report-\\d+')]).toEqual([true, true, true, true, true]);
    expect([c('is' as never, 'x'), c('contains' as never, 'x'), c('contains' as never, 'x', true)]).toEqual([false, false, true]);
    expect([c('regex' as never, '(['), c('regex' as never, '([', true)]).toEqual([false, false]);
  });
  it('ルールは、条件のすべてに合うとき当たる（AND）。使っていない・条件が空は当たらない', () => {
    const r = rule('d', [{ field: 'kind', op: 'is', value: 'dir' }, { field: 'stem', op: 'is', value: 'desktop' }], { icon: 'monitor' });
    expect([matchesRule(e('Desktop', 'dir'), r), matchesRule(e('Desktop', 'file'), r), matchesRule(e('Documents', 'dir'), r)]).toEqual([true, false, false]);
    expect(matchesRule(e('Desktop', 'dir'), { ...r, enabled: false })).toBe(false);
    expect(matchesRule(e('Desktop', 'dir'), { ...r, conditions: [] })).toBe(false);
  });
});

describe('path conditions in WSL', () => {
  it('fit the `\\\\wsl$` path and the shown `\\\\wsl.localhost` path', () => {
    const repos = e('repos', 'dir', '\\\\wsl$\\Ubuntu/home/me/repos');
    const c = (op: 'contains' | 'startsWith' | 'is' | 'regex', value: string, not = false) => matchesCondition(repos, { field: 'path', op, value, not });
    // rules saved before keep fitting
    expect([c('contains', 'ubuntu/home'), c('startsWith', '\\\\wsl$\\Ubuntu'), c('regex', 'me/repos$')]).toEqual([true, true, true]);
    // a copied path fits too
    expect([c('is', '\\\\wsl.localhost\\Ubuntu\\home\\me\\repos'), c('contains', 'Ubuntu\\home\\me'), c('startsWith', '\\\\wsl.localhost\\Ubuntu')]).toEqual([true, true, true]);
    expect([c('contains', 'Debian'), c('contains', 'Debian', true), c('contains', 'wsl.localhost', true)]).toEqual([false, true, false]);
  });
});

describe('見た目を重ねる', () => {
  it('上のルールが優先。見た目の項目ごとに、最初に決まったものを使う。色は、色があれば色相より優先', () => {
    const rules = [
      rule('a', [{ field: 'ext', op: 'is', value: 'md' }], { icon: 'book', hue: 30 }),
      rule('b', [{ field: 'ext', op: 'is', value: 'md' }], { icon: 'star', color: 'red', opacity: true }),
      rule('c', [{ field: 'kind', op: 'is', value: 'file' }], { opacity: true }),
    ];
    expect(lookOf(e('x.md'), rules)).toEqual({ icon: 'book', hue: 30, opacity: true });
    expect(lookOf(e('x.txt'), rules)).toEqual({ opacity: true });
    expect(lookOf(e('x', 'dir'), rules)).toBeNull();
    expect(lookOf(e('x.md'), [rule('z', [{ field: 'ext', op: 'is', value: 'md' }], { color: 'red', hue: 10 })])).toEqual({ color: 'red' });
  });
  it('一覧に渡す見た目: アイコンは名前から、色相は色に。何も無ければ null。ゴミ箱の項目には与えない。ロゴは共通の独自アイコン', async () => {
    const rules = [rule('a', [{ field: 'stem', op: 'is', value: 'desktop' }], { icon: 'monitor', hue: 200, opacity: true }), rule('l', [{ field: 'stem', op: 'is', value: 'app' }], { icon: 'fixplor-logo' }), rule('u', [{ field: 'stem', op: 'is', value: 'u' }], { icon: 'no-such-icon' })];
    const s = entryStyleOf(e('Desktop', 'dir'), rules)!;
    expect(s.icon).toEqual(iconOf('monitor'));
    expect(s.color).toBe(hueColor(200));
    expect(s.opacity).toBe(DIM_OPACITY);
    expect(entryStyleOf(e('app', 'dir'), rules)!.icon).toEqual({ iconName: 'fixplor-logo' });
    expect(entryStyleOf(e('u'), rules)).toBeNull(); // 知らないアイコンだけ: 見た目は変えない
    expect(entryStyleOf(e('zzz'), rules)).toBeNull();
    expect(entryStyleOf({ ...e('Desktop', 'dir'), trash: { kind: 'root' } } as Entry, rules)).toBeNull();
    expect(entryStyleOf(e('Desktop', 'dir'), [])).toBeNull();
  });
  it('lucide のアイコンは全部を名前で呼べ、別名も解ける。絞り込める（-はあってもなくても、前方一致を先に）。以前の名前も使える', async () => {
    expect(LUCIDE_NAMES.length).toBeGreaterThan(1500);
    expect(LUCIDE_NAMES).toContain('folder');
    expect(isLucideName('music')).toBe(true); // 別名
    expect(isLucideName('no-such-icon')).toBe(false);
    await loadLucide();
    for (const name of [...LUCIDE_NAMES, ...Object.keys(aliasTable)]) expect(lookupIcon(name), name).toMatchObject({ body: expect.any(String) });
    expect(searchLucide('arrow up').slice(0, 3)).toContain('arrow-up');
    expect(searchLucide('arrow up').every((n) => n.includes('arrow') && n.includes('up'))).toBe(true);
    expect(searchLucide('arrowup')).toContain('arrow-up');
    expect(searchLucide('folder')[0]).toBe('folder');
    // 別名でも見つかる（見つかるのは今の名前。eighth-notes の別名は music）
    expect(searchLucide('music')).toContain('eighth-notes');
    expect(searchLucide('alarm-check')).toContain('alarm-clock-check');
    expect(lucideAliases('eighth-notes')).toContain('music');
    expect(lucideCanonical('music')).toBe('eighth-notes');
    expect(lucideCanonical('folder')).toBe('folder');
    for (const [alias, canonical] of Object.entries(aliasTable)) {
      expect(LUCIDE_NAMES, alias).toContain(canonical);
    }
    expect(searchIcons('fixplor')[0]).toBe('fixplor-logo');
    expect(searchIcons('fix')[0]).toBe('fixplor-logo');
    expect(searchIcons('disnans')[0]).toBe('disnans-logo');
    expect(searchIcons('folder')).not.toContain('fixplor-logo');
    expect(searchLucide('zzzzzz')).toEqual([]);
    expect(searchLucide('')).toHaveLength(LUCIDE_NAMES.length);
    // 保存した名前は、別名・以前のロゴの名前も、今の名前に直して引く
    expect(iconOf('folder')).toEqual({ iconName: 'folder' });
    expect(iconOf('music')).toEqual({ iconName: 'eighth-notes' });
    for (const name of ['folder-git', 'gamepad', 'trash']) expect(iconOf(name)).toEqual({ iconName: lucideCanonical(name) });
    expect(iconOf('no-such-icon')).toBeUndefined();
    for (const old of ['logo', 'fixplor', 'fixplor-logo']) expect(iconOf(old)).toEqual({ iconName: 'fixplor-logo' });
    expect(iconOf('brand-js')).toEqual({ iconName: 'brand-javascript' });
    expect(iconOf('brand-node')).toEqual({ iconName: 'brand-nodejs' });
    expect(searchIcons('brand-ts')).toContain('brand-typescript');
    expect(searchIcons('brand-ts')).not.toContain('brand-ts');
    defineBrandIcons();
    expect(lookupIcon('fixplor-logo')).toMatchObject({ body: expect.stringContaining('<path') });
  });
  it('最初から入っているルール: よくあるフォルダ・フォルダ全般（色相 104）・隠しファイル・名前や拡張子で決まるファイルの種類。表示は設定に任せる', () => {
    const d = defaultRules();
    expect(new Set(d.map((r) => r.id)).size).toBe(d.length);
    expect(parseRules(JSON.stringify(d))).toEqual(d);
    for (const r of d) if (r.look.icon) expect(iconOf(r.look.icon), r.id).toBeDefined();
    const dirs: [string, RuleLook][] = [
      ['Desktop', { icon: 'monitor', hue: 104 }],
      ['Downloads', { icon: 'download', hue: 104 }],
      ['Documents', { icon: 'file-text', hue: 104 }],
      ['Pictures', { icon: 'image', hue: 104 }],
      ['Music', { icon: 'headphones', hue: 104 }],
      ['Videos', { icon: 'video', hue: 104 }],
      ['Library', { icon: 'book', hue: 104 }],
      ['Public', { icon: 'building', hue: 104 }],
      ['src', { icon: 'folder-code', hue: 144 }],
      ['components', { icon: 'folder-app', hue: 25 }],
      ['my.zip', { icon: 'folder', hue: 104 }], // フォルダは、名前がファイルらしくても folder
      ['config', { icon: 'folder-cog', hue: 210 }],
      ['.git', { icon: 'folder-git', hue: 38, opacity: true }],
      ['.github', { icon: 'brand-github', hue: 104, opacity: true }],
      ['.cache', { icon: 'folder-clock', hue: 208, opacity: true }],
      ['disnans', { icon: 'disnans-logo', hue: 248 }],
      ['fixplor-main', { icon: 'fixplor-logo', hue: 104 }],
      ['KakiumeApp', { icon: 'kakiume-logo', hue: 8 }],
      ['pinohub', { icon: 'pinohub-logo', hue: 170 }],
      ['offsave-sync', { icon: 'offsave-logo', hue: 144 }],
    ];
    for (const [name, look] of dirs) expect(lookOf(e(name, 'dir'), d, HOME), name).toEqual(look);
    expect(lookOf({ ...e('$RECYCLE.BIN', 'dir'), hidden: true }, d)).toEqual({ icon: 'folder', hue: 104, opacity: true });
    const files: [string, RuleLook][] = [
      ['a.txt', { icon: 'file-text' }],
      ['.env', { icon: 'file', opacity: true }],
      ['Photo.PNG', { icon: 'image' }],
      ['x.pdf', { icon: 'file-pdf' }],
      // Markdown: 文字の色。AI の指示は、アイコンだけ bot
      ['README.md', { icon: 'info', color: 'var(--text)' }],
      ['a.mdx', { icon: 'brand-markdown', color: 'var(--text)' }],
      ['CLAUDE.md', { icon: 'brand-claude', hue: 39 }],
      ['AGENTS.md', { icon: 'bot', color: 'var(--text)' }],
      ['copilot-instructions.md', { icon: 'bot', color: 'var(--text)' }],
      ['QWEN.md', { icon: 'bot', color: 'var(--text)' }],
      ['playwright.config.ts', { icon: 'brand-playwright', hue: 143 }],
      ['playwright.config.js', { icon: 'brand-playwright', hue: 143 }],
      ['main.py', { icon: 'brand-python', hue: 82 }],
      ['py.typed', { icon: 'brand-python', hue: 82 }],
      ['a.pyi', { icon: 'brand-python', hue: 82 }],
      ['Dockerfile', { icon: 'brand-docker', hue: 254 }],
      ['.dockerignore', { icon: 'brand-docker', hue: 254, opacity: true }],
      ['x.dockerfile', { icon: 'brand-docker', hue: 254 }],
      ['clip.MP4', { icon: 'film', hue: 62 }],
      ['a.mkv', { icon: 'film', hue: 62 }],
      ['a.flac', { icon: 'eighth-notes', hue: 240 }],
      ['a.mp3', { icon: 'eighth-notes', hue: 240 }],
      ['a.zip', { icon: 'folder-archive', hue: 76 }],
      ['a.tgz', { icon: 'folder-archive', hue: 76 }],
      ['a.sqlite3', { icon: 'database' }],
      ['a.sql', { icon: 'database' }],
      ['a.xlsx', { icon: 'brand-excel', hue: 155 }],
      ['a.csv', { icon: 'table', hue: 145 }],
      ['a.tsv', { icon: 'table', hue: 145 }],
      ['a.json', { icon: 'braces', hue: 109 }],
      ['a.jsonl', { icon: 'braces', hue: 109 }],
      ['a.epub', { icon: 'book-open', hue: 70 }],
      ['a.rmd', { icon: 'brand-markdown', color: 'var(--text)' }],
      ['a.markdown', { icon: 'brand-markdown', color: 'var(--text)' }],
      ['a.pxd', { icon: 'brand-python', hue: 82 }],
      ['a.ods', { icon: 'file-spreadsheet', hue: 155 }],
      ['a.xlsm', { icon: 'file-spreadsheet', hue: 155 }],
      ['a.docx', { icon: 'brand-word', hue: 260 }],
      ['a.docm', { icon: 'file-text', hue: 260 }],
      ['a.odt', { icon: 'file-text', hue: 260 }],
      ['a.pptx', { icon: 'brand-powerpoint', hue: 35 }],
      ['a.odp', { icon: 'file-chart-pie', hue: 227 }],
      ['a.sha256', { icon: 'shield-check' }],
      ['a.sha512', { icon: 'shield-check' }],
      ['a.svgz', { icon: 'image' }],
      ['a.svg', { icon: 'image' }],
    ];
    for (const [name, look] of files) expect(lookOf(e(name), d), name).toEqual(look);
    for (const name of ['.bashrc', '.zshrc', '.zprofile', '.zshenv', '.bash_profile', '.gitconfig', '.clang-format', '.clang-tidy', '.DS_Store', '.luacheckrc', '.luaurc', '.pylintrc', 'web.config', 'config', 'Directory.Build.props', 'Directory.Build.targets', 'Directory.Packages.props', 'a.cfg']) {
      const look = lookOf(e(name), d)!;
      expect(look.icon, name).toBe('settings');
      expect(look.hue, name).toBeUndefined();
      expect(look.color, name).toBeUndefined();
    }
    // 設定ファイルに見えるだけのものは当てない
    for (const name of ['myconfig.txt', 'bashrc.txt', 'a.yml.bak', 'tsconfig']) expect(lookOf(e(name), d)!.icon, name).not.toBe('settings');
    expect(lookOf(e('a.ymll'), d)!.icon).toBe('file');
  });
});

describe('開発で使うファイルとフォルダ', () => {
  const TOOL_ICONS = [
    ...['kotlin', 'svelte', 'swift', 'android', 'gradle', 'tauri', 'npm', 'pnpm', 'vite', 'tailwind', 'toml', 'c', 'cpp', 'csharp', 'go', 'lua', 'powershell', 'apple', 'windows', 'vim'],
    ...['claude', 'eslint', 'prettier', 'vitest', 'bun', 'deno', 'sass', 'yaml', 'vscode', 'visual-studio', 'cloudflare', 'linux', 'archlinux', 'hyprland', 'blender', 'zig', 'nix', 'wasm', 'jupyter', 'adobe', 'photoshop', 'illustrator', 'figma', 'obsidian'],
    ...['typescript', 'javascript', 'rust', 'nodejs', 'react', 'vue', 'html5', 'css3'],
    ...['php', 'dart', 'astro', 'angular', 'nextjs', 'nuxt', 'graphql', 'prisma', 'terraform', 'vercel', 'gitlab', 'kubernetes', 'cmake', 'scala', 'haskell', 'elixir', 'r', 'julia', 'latex', 'godot', 'kicad', 'qt', 'firefox', 'tmux'],
    ...['webpack', 'storybook', 'arduino', 'bazel', 'erlang', 'clojure', 'perl', 'ocaml', 'fsharp', 'typst', 'elm', 'nim', 'coffeescript', 'solidity', 'freecad', 'krita', 'kde', 'dropbox', 'gtk', 'vagrant'],
  ].map((x) => `brand-${x}`);
  /** v0.1.87-beta.2 のあとに足した 44 個の製品のルール（ファイルとフォルダ） */
  const LATEST_ICONS = TOOL_ICONS.slice(-44);
  const toolIds = (d: AppearanceRule[]): string[] => d.filter((r) => r.look.icon && TOOL_ICONS.includes(r.look.icon)).map((r) => r.id);

  it('どのアイコンにも、ファイルのルールがある', () => {
    const d = defaultRules();
    const used = d.filter((r) => !r.id.endsWith('-dir')).map((r) => r.look.icon);
    expect(TOOL_ICONS.filter((icon) => !used.includes(icon))).toEqual([]);
  });

  it('ファイルは、名前か拡張子で、製品のアイコンと色になる', () => {
    const d = defaultRules();
    const cases: [RuleLook, string[]][] = [
      [{ icon: 'brand-tauri', hue: 205 }, ['tauri.conf.json', 'tauri.conf.json5', 'tauri.windows.conf.json', 'tauri.android.conf.json', 'Tauri.toml', 'Tauri.linux.toml']],
      [{ icon: 'brand-npm', hue: 26 }, ['package.json', 'package-lock.json', 'npm-shrinkwrap.json']],
      [{ icon: 'brand-pnpm', hue: 62 }, ['pnpm-lock.yaml', 'pnpm-workspace.yaml']],
      [{ icon: 'brand-vite', hue: 276 }, ['vite.config.ts', 'vite.config.js', 'vite.config.mts']],
      [{ icon: 'brand-tailwind', hue: 215 }, ['tailwind.config.js', 'tailwind.config.ts']],
      [{ icon: 'brand-gradle', hue: 217 }, ['build.gradle', 'build.gradle.kts', 'settings.gradle.kts', 'gradlew', 'gradlew.bat', 'gradle.properties', 'gradle-wrapper.properties', 'gradle-wrapper.jar']],
      [{ icon: 'brand-android', hue: 154 }, ['app.apk', 'app.apks', 'app.aab', 'lib.aar', 'AndroidManifest.xml']],
      [{ icon: 'brand-kotlin', hue: 289 }, ['Main.kt', 'script.kts']],
      [{ icon: 'brand-svelte', hue: 34 }, ['App.svelte', 'settings.svelte.ts', 'state.svelte.js', 'svelte.config.js']],
      [{ icon: 'brand-swift', hue: 32 }, ['ContentView.swift', 'Package.swift']],
      [{ icon: 'brand-toml', hue: 39 }, ['pyproject.toml', 'libs.versions.toml']],
      [{ icon: 'brand-c', hue: 251 }, ['main.c', 'MAIN.C']],
      [{ icon: 'brand-cpp', hue: 250 }, ['a.cpp', 'a.cc', 'a.cxx', 'a.hpp', 'a.hh', 'a.hxx']],
      [{ icon: 'brand-csharp', hue: 282 }, ['Program.cs', 'a.csx', 'App.csproj']],
      [{ icon: 'brand-go', hue: 224 }, ['main.go', 'go.mod', 'go.sum', 'go.work']],
      [{ icon: 'brand-lua', hue: 278 }, ['init.lua', 'x-1.0-1.rockspec']],
      [{ icon: 'brand-powershell', hue: 261 }, ['build.ps1', 'a.psm1', 'a.psd1']],
      [{ icon: 'brand-apple', hue: 257 }, ['a.dmg', 'a.ipa', 'Info.plist', 'icon.icns', 'a.mobileconfig', 'a.mobileprovision']],
      [{ icon: 'brand-windows', hue: 251 }, ['setup.exe', 'a.msi', 'a.msix', 'a.msixbundle', 'a.appx', 'a.appxbundle', 'a.msu', 'a.dll', 'a.reg']],
      [{ icon: 'brand-vim', hue: 147 }, ['a.vim', 'vimrc']],
      [{ icon: 'brand-claude', hue: 39 }, ['CLAUDE.md', 'CLAUDE.local.md']],
      [{ icon: 'brand-eslint', hue: 282 }, ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.ts']],
      [{ icon: 'brand-prettier', hue: 80 }, ['prettier.config.js', 'prettier.config.cjs']],
      [{ icon: 'brand-vitest', hue: 129 }, ['vitest.config.ts', 'vitest.workspace.ts']],
      [{ icon: 'brand-bun', hue: 75 }, ['bun.lock', 'bun.lockb', 'bunfig.toml']],
      [{ icon: 'brand-deno', hue: 160 }, ['deno.json', 'deno.jsonc', 'deno.lock']],
      [{ icon: 'brand-cloudflare', hue: 53 }, ['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']],
      [{ icon: 'brand-archlinux', hue: 238 }, ['PKGBUILD', 'foo-1.0-1-x86_64.pkg.tar.zst', 'foo-1.0-1-any.pkg.tar.xz']],
      [{ icon: 'brand-hyprland', hue: 215 }, ['hyprland.conf', 'hyprlock.conf', 'hypridle.conf', 'hyprpaper.conf']],
      [{ icon: 'brand-figma', hue: 36 }, ['figma.config.json', 'Button.figma.tsx', 'Button.figma.ts']],
      [{ icon: 'brand-sass', hue: 351 }, ['a.scss', 'a.sass']],
      [{ icon: 'brand-yaml', hue: 27 }, ['a.yaml', 'a.yml', 'docker-compose.yml']],
      [{ icon: 'brand-vscode', hue: 249 }, ['app.code-workspace', 'x.vsix']],
      [{ icon: 'brand-visual-studio', hue: 301 }, ['App.sln', 'App.slnx', 'App.vcxproj', 'App.vcxproj.filters']],
      [{ icon: 'brand-linux', hue: 88 }, ['App.AppImage', 'a.deb', 'a.rpm', 'a.flatpak', 'a.flatpakref', 'a.desktop']],
      [{ icon: 'brand-blender', hue: 57 }, ['scene.blend', 'scene.blend1']],
      [{ icon: 'brand-zig', hue: 72 }, ['main.zig', 'build.zig.zon']],
      [{ icon: 'brand-nix', hue: 263 }, ['default.nix', 'flake.lock']],
      [{ icon: 'brand-wasm', hue: 282 }, ['a.wasm', 'a.wat']],
      [{ icon: 'brand-jupyter', hue: 48 }, ['note.ipynb']],
      [{ icon: 'brand-adobe', hue: 29 }, ['a.indd', 'a.idml', 'a.aep', 'a.prproj', 'a.xd', 'a.sesx']],
      [{ icon: 'brand-photoshop', hue: 246 }, ['a.psd', 'a.psb']],
      [{ icon: 'brand-illustrator', hue: 65 }, ['logo.ai']],
      [{ icon: 'brand-obsidian', hue: 293 }, ['board.canvas']],
      [{ icon: 'brand-rust', hue: 50 }, ['main.rs', 'libx.rlib', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain', 'rust-toolchain.toml', 'rustfmt.toml', 'clippy.toml']],
      [{ icon: 'brand-nodejs', hue: 139 }, ['addon.node']],
      [{ icon: 'brand-react', hue: 219 }, ['App.tsx', 'App.jsx']],
      [{ icon: 'brand-vue', hue: 161 }, ['App.vue', 'vue.config.js']],
      [{ icon: 'brand-typescript', hue: 253 }, ['main.ts', 'index.d.ts', 'a.cts', 'a.d.mts', 'tsconfig.json', 'tsconfig.app.json']],
      [{ icon: 'brand-javascript', hue: 101 }, ['main.js', 'a.mjs', 'a.cjs', 'rollup.config.js', 'jsconfig.json']],
      [{ icon: 'brand-html5', hue: 36 }, ['index.html', 'a.htm', 'a.xhtml']],
      [{ icon: 'brand-css3', hue: 247 }, ['style.css']],
      [{ icon: 'brand-php', hue: 280 }, ['index.php', 'a.phtml', 'a.phar', 'view.blade.php', 'composer.json', 'composer.lock', 'phpunit.xml', 'phpunit.xml.dist', 'phpstan.neon', 'phpstan.neon.dist', 'phpstan.dist.neon', 'php.ini']],
      [{ icon: 'brand-dart', hue: 248 }, ['main.dart', 'pubspec.yaml', 'pubspec.lock', 'pubspec_overrides.yaml', 'analysis_options.yaml']],
      [{ icon: 'brand-astro', hue: 313 }, ['Page.astro', 'astro.config.mjs', 'astro.config.ts']],
      [{ icon: 'brand-angular', hue: 22 }, ['angular.json', 'ng-package.json']],
      [{ icon: 'brand-nextjs', hue: 230 }, ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next-env.d.ts']],
      [{ icon: 'brand-nuxt', hue: 156 }, ['nuxt.config.ts', 'nuxt.config.js']],
      [{ icon: 'brand-graphql', hue: 349 }, ['schema.graphql', 'a.graphqls', 'query.gql', 'graphql.config.yml', 'graphql.config.ts']],
      [{ icon: 'brand-prisma', hue: 183 }, ['schema.prisma', 'prisma.config.ts']],
      [{ icon: 'brand-terraform', hue: 304 }, ['main.tf', 'main.tf.json', 'prod.tfvars', 'prod.tfvars.json', 'terraform.tfstate', 'terraform.tfstate.backup', 'out.tfplan', 'terraform.rc']],
      [{ icon: 'brand-vercel', hue: 258 }, ['vercel.json']],
      [{ icon: 'brand-gitlab', hue: 43 }, ['gitlab-ci.yml', 'build.gitlab-ci.yml']],
      [{ icon: 'brand-kubernetes', hue: 263 }, ['kubeconfig', 'dev.kubeconfig', 'kustomization.yaml', 'kustomization.yml', 'Kustomization']],
      [{ icon: 'brand-cmake', hue: 251 }, ['CMakeLists.txt', 'FindFoo.cmake', 'config.cmake.in', 'CMakeCache.txt', 'CMakePresets.json', 'CMakeUserPresets.json']],
      [{ icon: 'brand-scala', hue: 27 }, ['Main.scala', 'build.sbt']],
      [{ icon: 'brand-haskell', hue: 295 }, ['Main.hs', 'Main.lhs', 'a.hsc', 'app.cabal', 'cabal.project', 'cabal.project.freeze', 'stack.yaml.lock']],
      [{ icon: 'brand-elixir', hue: 312 }, ['app.ex', 'mix.exs', 'mix.lock', 'page.html.heex', 'a.eex', 'a.leex']],
      [{ icon: 'brand-r', hue: 256 }, ['plot.R', 'a.r', 'data.rda', 'data.RData', 'data.rds', 'app.Rproj', 'renv.lock']],
      [{ icon: 'brand-julia', hue: 314 }, ['main.jl', 'JuliaProject.toml', 'JuliaManifest.toml']],
      [{ icon: 'brand-latex', hue: 195 }, ['paper.tex', 'a.ltx', 'a.sty', 'refs.bib', 'a.bst', 'a.dtx', 'latexmkrc']],
      [{ icon: 'brand-godot', hue: 243 }, ['project.godot', 'player.gd', 'main.tscn', 'theme.tres', 'a.gdshader', 'a.gdshaderinc', 'a.gdextension', 'export_presets.cfg']],
      [{ icon: 'brand-kicad', hue: 268 }, ['board.kicad_pcb', 'board.kicad_sch', 'board.kicad_pro', 'board.kicad_prl', 'a.kicad_sym', 'a.kicad_mod', 'a.kicad_dru', 'a.kicad_wks', 'sym-lib-table', 'fp-lib-table']],
      [{ icon: 'brand-qt', hue: 145 }, ['Main.qml', 'res.qrc', 'style.qss', 'ja.qm', 'a.qbs', 'app.qmlproject', 'plugins.qmltypes', 'a.qdoc', 'qmldir', 'qt.conf', 'app.pro.user', 'CMakeLists.txt.user']],
      [{ icon: 'brand-firefox', hue: 41 }, ['userChrome.css', 'userContent.css', 'addon.xpi']],
      [{ icon: 'brand-tmux', hue: 143 }, ['tmux.conf', 'theme.tmux']],
      [{ icon: 'brand-webpack', hue: 232 }, ['webpack.config.js', 'webpack.config.ts', 'webpack.config.prod.js', 'webpack.common.js', 'webpack.dev.mjs', 'webpack.renderer.config.js']],
      [{ icon: 'brand-storybook', hue: 5 }, ['Button.stories.tsx', 'Button.stories.js', 'Button.stories.svelte']],
      [{ icon: 'brand-arduino', hue: 200 }, ['blink.ino', 'arduino-cli.yaml']],
      [{ icon: 'brand-bazel', hue: 144 }, ['BUILD.bazel', 'MODULE.bazel', 'MODULE.bazel.lock', 'defs.bzl']],
      [{ icon: 'brand-erlang', hue: 17 }, ['main.erl', 'a.hrl', 'a.escript', 'app.app.src', 'rebar.config', 'rebar.lock', 'erlang.mk']],
      [{ icon: 'brand-clojure', hue: 136 }, ['core.clj', 'app.cljs', 'a.cljc', 'deps.edn', 'project.clj', 'shadow-cljs.edn']],
      [{ icon: 'brand-perl', hue: 227 }, ['Foo.pm', 'a.pod', 'app.psgi', 'cpanfile', 'cpanfile.snapshot', 'Makefile.PL', 'Build.PL']],
      [{ icon: 'brand-ocaml', hue: 46 }, ['main.ml', 'main.mli', 'lexer.mll', 'parser.mly', 'app.opam', 'dune', 'dune-project']],
      [{ icon: 'brand-fsharp', hue: 237 }, ['script.fsx', 'a.fsi', 'App.fsproj']],
      [{ icon: 'brand-typst', hue: 208 }, ['paper.typ', 'typst.toml']],
      [{ icon: 'brand-elm', hue: 218 }, ['Main.elm', 'elm.json', 'elm-package.json']],
      [{ icon: 'brand-nim', hue: 86 }, ['main.nim', 'config.nims', 'app.nimble', 'nim.cfg']],
      [{ icon: 'brand-coffeescript', hue: 56 }, ['app.coffee', 'a.litcoffee', 'Cakefile', 'coffeelint.json']],
      [{ icon: 'brand-solidity', hue: 270 }, ['Token.sol']],
      [{ icon: 'brand-freecad', hue: 23 }, ['part.FCStd', 'part.FCStd1', 'a.FCMacro', 'a.FCBak']],
      [{ icon: 'brand-krita', hue: 359 }, ['art.kra', 'art.kra~', 'a.krz', 'brush.kpp', 'kritarc', 'kritadisplayrc']],
      [{ icon: 'brand-kde', hue: 247 }, ['kdeglobals', 'kwinrc', 'plasma-org.kde.plasma.desktop-appletsrc', 'clock.plasmoid', 'app.kdev4', 'settings.kcfg', 'org.kde.dolphin.desktop']],
      [{ icon: 'brand-dropbox', hue: 261 }, ['rules.dropboxignore']],
      [{ icon: 'brand-gtk', hue: 135 }, ['gtk.css', 'gtk-dark.css', 'gtkrc', 'main.glade']],
      [{ icon: 'brand-vagrant', hue: 261 }, ['Vagrantfile', 'Vagrantfile.local']],
    ];
    for (const [look, names] of cases) for (const name of names) expect(lookOf(e(name), d), name).toEqual(look);
    for (const name of ['.npmrc', '.npmignore']) expect(lookOf(e(name), d), name).toEqual({ icon: 'brand-npm', hue: 26, opacity: true });
    expect(lookOf(e('.pnpmfile.cjs'), d)).toEqual({ icon: 'brand-pnpm', hue: 62, opacity: true });
    for (const name of ['.vimrc', '.gvimrc', '.viminfo', '.ideavimrc']) expect(lookOf(e(name), d), name).toEqual({ icon: 'brand-vim', hue: 147, opacity: true });
    expect(lookOf(e('_vimrc'), d)).toEqual({ icon: 'brand-vim', hue: 147 });
    for (const name of ['.eslintrc', '.eslintrc.json', '.eslintrc.yml', '.eslintignore']) expect(lookOf(e(name), d), name).toEqual({ icon: 'brand-eslint', hue: 282, opacity: true });
    for (const name of ['.prettierrc', '.prettierrc.yaml', '.prettierignore']) expect(lookOf(e(name), d), name).toEqual({ icon: 'brand-prettier', hue: 80, opacity: true });
    for (const name of ['.SRCINFO', '.vscodeignore', '.vsconfig', '.claude.json']) expect(lookOf(e(name), d)!.icon, name).toMatch(/^brand-/);
    // ドットで始まる名前は、薄く表示する
    const dotted: [string, string[]][] = [
      ['brand-php', ['.php-version', '.php-cs-fixer.dist.php']],
      ['brand-angular', ['.angular-cli.json']],
      ['brand-nuxt', ['.nuxtrc', '.nuxtignore']],
      ['brand-graphql', ['.graphqlrc', '.graphqlrc.yml', '.graphqlconfig']],
      ['brand-terraform', ['.terraform.lock.hcl', '.terraform-version', '.terraformrc']],
      ['brand-vercel', ['.vercelignore']],
      ['brand-gitlab', ['.gitlab-ci.yml', '.gitlab-ci.yaml']],
      ['brand-scala', ['.scalafmt.conf', '.scalafix.conf']],
      ['brand-haskell', ['.ghci', '.hlint.yaml']],
      ['brand-elixir', ['.formatter.exs']],
      ['brand-r', ['.Rprofile', '.Renviron', '.Rhistory', '.Rbuildignore']],
      ['brand-julia', ['.JuliaFormatter.toml']],
      ['brand-latex', ['.latexmkrc']],
      ['brand-godot', ['.gdignore']],
      ['brand-tmux', ['.tmux.conf', '.tmux.conf.local']],
      ['brand-bazel', ['.bazelrc', '.bazelversion', '.bazelignore']],
      ['brand-erlang', ['.erlang.cookie']],
      ['brand-perl', ['.perltidyrc', '.perlcriticrc', '.perl-version']],
      ['brand-ocaml', ['.ocamlformat', '.ocamlinit']],
      ['brand-kde', ['.kateproject']],
      ['brand-dropbox', ['.dropbox', '.dropbox.attr', '.dropboxignore']],
      ['brand-gtk', ['.gtkrc-2.0', '.gtk-bookmarks']],
    ];
    for (const [icon, names] of dotted) for (const name of names) expect(lookOf(e(name), d), name).toMatchObject({ icon, opacity: true });
    // AI の指示のファイルは、Claude のものだけが変わる
    expect(lookOf(e('AGENTS.md'), d)).toEqual({ icon: 'bot', color: 'var(--text)' });
    // 意味が 1 つに決まらないものは、汎用のアイコンのまま
    for (const name of ['.nvmrc', '.node-version']) expect(lookOf(e(name), d), name).toEqual({ icon: 'brand-nodejs', hue: 139, opacity: true });
    for (const name of ['a.m', 'a.mm', 'a.pkg', 'a.d', 'a.fig', 'a.snap', 'a.eps', 'a.golang', 'clip.mts', 'ts', 'js']) expect(lookOf(e(name), d), name).toEqual({ icon: 'file' });
    for (const name of ['a.sc', 'a.cls', 'a.ui', 'a.pri', 'a.hcl', 'a.sch', 'a.brd', 'a.scn', 'a.res', 'a.pck', 'DESCRIPTION', 'NAMESPACE']) expect(lookOf(e(name), d), name).toEqual({ icon: 'file' });
    for (const name of ['a.pl', 'a.pde', 'a.fs', 'a.t', 'BUILD', 'WORKSPACE', 'a.beam', 'a.box', 'a.blp']) expect(lookOf(e(name), d), name).toEqual({ icon: 'file' });
    // 名前で製品が決まらないものは、前と同じアイコンのまま
    for (const [name, icon] of [['stack.yaml', 'brand-yaml'], ['package.yaml', 'brand-yaml'], ['deployment.yaml', 'brand-yaml'], ['Chart.yaml', 'brand-yaml'], ['Project.toml', 'brand-toml'], ['user.js', 'brand-javascript'], ['user.component.ts', 'brand-typescript'], ['places.sqlite', 'database'], ['a.Rmd', 'brand-markdown']]) expect(lookOf(e(name), d)!.icon, name).toBe(icon);
    // 前からの表示は変えない
    expect(lookOf(e('.DS_Store'), d)).toEqual({ icon: 'settings', opacity: true });
    for (const name of ['my-tsconfig.json', 'package.json5', 'tauri.json']) expect(lookOf(e(name), d)!.icon, name).not.toMatch(/^brand-/);
  });

  it('フォルダは、名前で製品のアイコンになる。色は、同じ製品のファイルと同じ', () => {
    const d = defaultRules();
    const cases: [string, string[]][] = [
      ['brand-android', ['android', 'Android', '.android']],
      ['brand-apple', ['ios', 'macos', 'App.xcodeproj', 'App.xcworkspace']],
      ['brand-gradle', ['gradle', '.gradle']],
      ['brand-tauri', ['src-tauri']],
      ['brand-svelte', ['.svelte-kit']],
      ['brand-npm', ['.npm']],
      ['brand-pnpm', ['.pnpm', '.pnpm-store']],
      ['brand-vim', ['.vim', 'vimfiles']],
      ['brand-claude', ['.claude']],
      ['brand-vscode', ['.vscode']],
      ['brand-visual-studio', ['.vs']],
      ['brand-linux', ['linux', 'Linux']],
      ['brand-hyprland', ['hypr']],
      ['brand-cloudflare', ['.wrangler']],
      ['brand-bun', ['.bun']],
      ['brand-deno', ['.deno']],
      ['brand-jupyter', ['.jupyter', '.ipynb_checkpoints']],
      ['brand-obsidian', ['.obsidian']],
      ['brand-rust', ['.cargo', '.rustup']],
      ['brand-nodejs', ['node_modules', '.nvm']],
      ['brand-php', ['.composer']],
      ['brand-dart', ['.dart_tool', '.pub-cache']],
      ['brand-astro', ['.astro']],
      ['brand-angular', ['.angular']],
      ['brand-nextjs', ['.next']],
      ['brand-nuxt', ['.nuxt']],
      ['brand-prisma', ['prisma', '.prisma']],
      ['brand-terraform', ['terraform', '.terraform', '.terraform.d']],
      ['brand-vercel', ['.vercel']],
      ['brand-gitlab', ['.gitlab']],
      ['brand-kubernetes', ['k8s', 'kubernetes', '.kube']],
      ['brand-cmake', ['cmake', 'CMakeFiles']],
      ['brand-scala', ['.sbt', '.bloop', '.metals', '.scala-build']],
      ['brand-haskell', ['.stack', '.stack-work', '.cabal', '.ghc', '.ghcup']],
      ['brand-elixir', ['.mix', '.elixir_ls']],
      ['brand-r', ['renv', '.Rproj.user']],
      ['brand-julia', ['.julia']],
      ['brand-godot', ['.godot']],
      ['brand-kicad', ['Connector.pretty']],
      ['brand-qt', ['.qtcreator', '.qtc_clangd']],
      ['brand-tmux', ['.tmux']],
      ['brand-webpack', ['.webpack']],
      ['brand-storybook', ['.storybook', 'storybook-static']],
      ['brand-arduino', ['Arduino', '.arduino', '.arduino15', '.arduinoIDE']],
      ['brand-bazel', ['bazel-bin', 'bazel-out', 'bazel-testlogs', '.bazelci', '.bazelbsp']],
      ['brand-erlang', ['.rebar', '.rebar3']],
      ['brand-clojure', ['.clojure', '.lein', '.clj-kondo', '.cpcache', '.shadow-cljs']],
      ['brand-perl', ['perl5', '.cpan', '.cpanm', '.plenv']],
      ['brand-ocaml', ['_opam', '.opam']],
      ['brand-fsharp', ['.ionide']],
      ['brand-elm', ['.elm', 'elm-stuff']],
      ['brand-nim', ['.nimble', 'nimcache', '.nimcache']],
      ['brand-freecad', ['.FreeCAD']],
      ['brand-kde', ['.kde', '.kde4', '.kdev4']],
      ['brand-dropbox', ['Dropbox', 'Dropbox (Personal)', '.dropbox', '.dropbox.cache']],
      ['brand-gtk', ['gtk-2.0', 'gtk-3.0', 'gtk-4.0']],
      ['brand-vagrant', ['.vagrant', '.vagrant.d']],
    ];
    for (const [icon, names] of cases) {
      const file = d.find((r) => r.look.icon === icon && !r.id.endsWith('-dir'))!;
      expect(file.look.hue, icon).toBeDefined();
      for (const name of names) expect(lookOf(e(name, 'dir'), d), name).toEqual({ icon, hue: file.look.hue, ...(name.startsWith('.') ? { opacity: true } : {}) });
    }
    // ファイルのルールは、フォルダには当たらない
    for (const name of ['windows', 'go', 'kios', 'a.kt', 'main.c', 'main.ts', 'a.css', 'xgradle']) expect(lookOf(e(name, 'dir'), d), name).toEqual({ icon: 'folder', hue: 104 });
    // 言語や製品の名前だけのフォルダは、中身が決まらない
    for (const name of ['php', 'dart', 'julia', 'R', 'godot', 'firefox', 'qt', 'vercel', 'app.tf', 'paper.tex', 'pretty']) expect(lookOf(e(name, 'dir'), d), name).toEqual({ icon: 'folder', hue: 104 });
  });

  it('保存済みの初めのルールにも入る。自分で足したルールと無効にしたルールはそのまま', () => {
    const d = defaultRules();
    const added = toolIds(d);
    // ファイル 96 件とフォルダ 57 件
    expect(added).toHaveLength(153);
    const old = beta3().filter((r) => !added.includes(r.id));
    // 手を入れていない人は、「デフォルトに戻す」と同じ並びになる
    expect(withAddedDefaults(old)).toEqual(d);
    const mine = rule('mine', [{ field: 'ext', op: 'is', value: 'kt' }], { icon: 'star' });
    const edited = [mine, ...old.map((r) => (r.id === 'default-python' ? { ...r, enabled: false } : r))];
    const next = withAddedDefaults(edited);
    expect(next[0]).toBe(mine);
    expect(lookOf(e('a.kt'), next)).toEqual({ icon: 'star' });
    expect(next.find((r) => r.id === 'default-python')!.enabled).toBe(false);
    expect(withAddedDefaults(next)).toBe(next);
    // 設定ファイルのルールを削除していても入る
    const without = withAddedDefaults(old.filter((r) => r.id !== 'default-settings'));
    expect(toolIds(without).sort()).toEqual([...added].sort());
    expect(lookOf(e('Main.kt'), without)!.icon).toBe('brand-kotlin');
    // 全部削除した人には、足さない
    expect(withAddedDefaults([])).toEqual([]);
  });

  it('前の製品のルールが入った保存済みのルールには、言語や YAML のルールより前に入る。自分のルールには譲る', () => {
    const d = defaultRules();
    const latest = d.filter((r) => r.look.icon && LATEST_ICONS.includes(r.look.icon)).map((r) => r.id);
    // ファイル 44 件とフォルダ 37 件
    expect(latest).toHaveLength(81);
    const old = beta3().filter((r) => !latest.includes(r.id));
    expect(withAddedDefaults(old)).toEqual(d);
    const mineYaml = rule('mine-yaml', [{ field: 'ext', op: 'is', value: 'yaml' }], { icon: 'star' });
    const next = withAddedDefaults([...old, mineYaml]);
    expect(lookOf(e('pubspec.yaml'), next)).toEqual(lookOf(e('pubspec.yaml'), [...old, mineYaml]));
    expect(lookOf(e('next.config.ts'), next)).toEqual({ icon: 'brand-nextjs', hue: 230 });
    expect(next.at(-1)).toBe(mineYaml);
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('製品のフォルダのルールの名前は、ファイルのルールと同じ製品の名前。初めのルールは、どれも色か不透明度を持つか、前からのルール', () => {
    const d = defaultRules();
    const dirs = d.filter((r) => r.id.endsWith('-dir') && r.look.icon && TOOL_ICONS.includes(r.look.icon));
    expect(dirs).toHaveLength(57);
    for (const r of dirs) expect(r.name, r.id).toBe(d.find((x) => x.id === r.id.slice(0, -'-dir'.length))!.name);
    for (const r of d.filter((x) => x.look.icon && TOOL_ICONS.includes(x.look.icon))) expect(r.look.hue ?? r.look.color, r.id).toBeDefined();
  });

  /** v0.1.87-beta.2 が保存した初めのルール（あとの 24 個の製品は、まだ無い） */
  const beta2 = (): AppearanceRule[] => {
    const text = ['default-bun', 'default-deno', 'default-rust', 'default-apple'];
    return beta3()
      .filter((r) => !(r.look.icon && LATEST_ICONS.includes(r.look.icon)))
      .map((r) => {
        if (r.id.endsWith('-dir') && r.look.icon && TOOL_ICONS.includes(r.look.icon)) return { ...r, name: `${r.name} のフォルダ`, look: { icon: r.look.icon } };
        return text.includes(r.id) ? { ...r, look: { icon: r.look.icon, color: 'var(--text)' } } : r;
      });
  };

  it('v0.1.87-beta.2 の保存済みのルールは、名前と色が今のものになる。無効にしたルールは無効のまま', () => {
    const saved = parseRules(JSON.stringify(beta2()));
    expect(saved.filter((r) => r.name.endsWith('のフォルダ'))).toHaveLength(20);
    const next = withAddedDefaults(saved);
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
    const off = withAddedDefaults(saved.map((r) => (r.id === 'default-rust-dir' ? { ...r, enabled: false } : r))).find((r) => r.id === 'default-rust-dir')!;
    expect(off).toMatchObject({ name: 'Rust', enabled: false, look: { icon: 'brand-rust', hue: 50 } });
  });

  it('v0.1.87-beta.2 のルールでも、利用者が名前か表示を変えたものは変えない', () => {
    const changes: Record<string, Partial<AppearanceRule>> = {
      'default-android-dir': { name: 'スマホ' },
      'default-npm-dir': { look: { icon: 'brand-npm', hue: 5 } },
      'default-rust': { look: { icon: 'brand-rust', color: 'tomato' } },
      'default-bun': { name: 'パン' },
    };
    const saved = beta2().map((r) => ({ ...r, ...changes[r.id] }));
    const next = withAddedDefaults(saved);
    // 名前と表示はそのまま（条件には、並べ替えで「種類がファイル」が加わることがある）
    for (const id of Object.keys(changes)) expect(next.find((r) => r.id === id), id).toMatchObject(changes[id]);
    // 変えていないルールは、名前と色が今のものになる
    expect(next.find((r) => r.id === 'default-gradle-dir')).toMatchObject({ name: 'Gradle', look: { icon: 'brand-gradle', hue: 217 } });
  });

  /** 更新の前の版が保存した初めのルール */
  const before = (): AppearanceRule[] => {
    const d = beta3();
    const added = toolIds(d);
    return d.filter((r) => !added.includes(r.id));
  };
  const mine = [
    rule('mine-kt', [{ field: 'ext', op: 'is', value: 'kt' }], { icon: 'star', hue: 10 }),
    rule('mine-swift', [{ field: 'ext', op: 'is', value: 'swift' }], { hue: 10 }),
    rule('mine-claude', [{ field: 'basename', op: 'is', value: '.claude' }], { color: 'red' }),
  ];

  it('自分で足したルールが当たる項目は、ルールがどの位置にあっても、更新の前と同じ表示。足したルールは変えない', () => {
    const old = before();
    for (let at = 0; at <= old.length; at++) {
      const saved = [...old.slice(0, at), ...mine, ...old.slice(at)];
      const next = withAddedDefaults(saved);
      for (const item of [e('a.kt'), e('a.swift'), e('.claude', 'dir')]) expect(lookOf(item, next), `${at} ${item.name}`).toEqual(lookOf(item, saved));
      // 自分のルールが当たらない項目には、新しいアイコンが付く
      expect(lookOf(e('main.go'), next), `${at}`).toEqual({ icon: 'brand-go', hue: 224 });
      expect(next.filter((r) => mine.includes(r)), `${at}`).toEqual(mine);
    }
  });

  it('変えた初めのルールが当たる項目も、更新の前と同じ表示', () => {
    const looks: Record<string, RuleLook> = { 'default-settings': { icon: 'settings', hue: 5 }, 'default-folder': { icon: 'folder', hue: 200 } };
    const saved = before().map((r) => (looks[r.id] ? { ...r, look: looks[r.id] } : r));
    const next = withAddedDefaults(saved);
    for (const item of [e('a.yaml'), e('gradlew.bat'), e('src-tauri', 'dir'), e('.claude', 'dir')]) expect(lookOf(item, next), item.name).toEqual(lookOf(item, saved));
    expect(lookOf(e('main.go'), next)).toEqual({ icon: 'brand-go', hue: 224 });
  });

  it('以前の版の初めのルールのままなら、利用者は変えていないので、何も譲らない', () => {
    const ext = (value: string): AppearanceRule['conditions'] => [{ field: 'ext', op: 'regex', value }];
    const former: Record<string, Partial<AppearanceRule>> = {
      'default-downloads': { look: { icon: 'folder-down' } },
      'default-music': { look: { icon: 'music' } },
      'default-folder': { look: { icon: 'folder', color: 'var(--text)' } },
      'default-image': { conditions: ext('^(png|jpe?g|gif|webp|svg|bmp|avif|ico)$') },
      'default-markdown': { conditions: ext('^(md|mdx)$') },
      'default-python': { conditions: [{ field: 'basename', op: 'regex', value: '(^|\\.)(py\\.typed|py|pyc|pyd|pyi|pyo|pyw|pyx)$' }] },
      'default-spreadsheet': { conditions: ext('^(xls|xlsx)$') },
    };
    const next = withAddedDefaults(parseRules(JSON.stringify(before().map((r) => ({ ...r, ...former[r.id] })))));
    expect(givingWayMore(next)).toEqual([]);
  });

  it('譲る相手は保存して読み直しても残る。前の版で足したロゴとリンクのルールは、並びの順のまま', () => {
    const old = before().filter((r) => r.id !== 'default-app-fixplor');
    const next = parseRules(JSON.stringify(withAddedDefaults([...old, ...mine])));
    expect(next.find((r) => r.id === 'default-kotlin')!.givesWayTo).toEqual(['mine-kt', 'mine-swift', 'mine-claude']);
    expect(next.find((r) => r.id === 'default-app-fixplor')!.givesWayTo).toBeUndefined();
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('動かしたルールと、表示を変えたルールは、並びの順のとおりになる', () => {
    const kotlin = { icon: 'brand-kotlin', hue: 289 };
    const next = withAddedDefaults([mine[0], ...before()]);
    const found = (list: AppearanceRule[]): AppearanceRule => list.find((r) => r.id === 'default-kotlin')!;
    expect(lookOf(e('a.kt'), next)).toEqual({ icon: 'star', hue: 10 });
    expect(lookOf(e('a.kt'), moveRule(next, 'default-kotlin', 0))).toEqual(kotlin);
    expect(lookOf(e('a.kt'), moveRule(next, 'mine-kt', next.length - 1))).toEqual(kotlin);
    // 位置が変わらなければ、そのまま
    expect(moveRule(next, 'mine-kt', 0)).toBe(next);
    expect(editedRule(found(next), { ...found(next), name: 'x' }).givesWayTo).toEqual(['mine-kt']);
    expect(editedRule(found(next), { ...found(next), look: { icon: 'brand-kotlin', hue: 1 } }).givesWayTo).toBeUndefined();
  });
});

describe('製品のルールの並び', () => {
  const ids = (list: AppearanceRule[]): string[] => list.map((r) => r.id);
  const at = (list: AppearanceRule[], id: string): number => ids(list).indexOf(`default-${id}`);
  const link = (name: string, kind: 'file' | 'dir' = 'file'): Entry => ({ ...e(name, kind), symlink: true });

  it('製品と 3pino Works のアプリは 1 か所に並び、同じ製品のファイルとフォルダは隣り合う。一般のルールはその外', () => {
    const d = defaultRules();
    const block = d.slice(at(d, 'git-dir'), at(d, 'app-offsave') + 1);
    // AGENTS.md のルールは製品ではないが、CLAUDE.md は Claude、README.md は Markdown にするために、この間に置く
    // .git は、名前のフォルダの「git」と同じアイコン
    // README, LICENSE and tests are not products either, but sit above the Markdown and TypeScript rules
    for (const r of block) expect(['default-agents', 'default-git-dir', 'default-readme', 'default-license', 'default-test'].includes(r.id) || /^brand-|-logo$/.test(r.look.icon ?? ''), r.id).toBe(true);
    expect(d.filter((r) => /^brand-|-logo$/.test(r.look.icon ?? '')).every((r) => block.includes(r))).toBe(true);
    for (const r of d.filter((x) => x.id.endsWith('-dir') && x.look.icon?.startsWith('brand-') && !x.id.startsWith('default-git'))) {
      expect(ids(d).indexOf(r.id), r.id).toBe(ids(d).indexOf(r.id.slice(0, -'-dir'.length)) + 1);
    }
  });

  it('v0.1.87-beta.3 の保存済みのルールは、今の並びになる。当たる項目の見た目は変わらない', () => {
    const saved = parseRules(JSON.stringify(beta3()));
    const next = withAddedDefaults(saved);
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
    const names = ['main.js', 'CLAUDE.md', 'AGENTS.md', 'NOTES.md', 'package.json', 'a.yaml', 'node_modules', 'chart.js', 'index.d.ts', '.claude', 'fixplor', 'fixplor.xcodeproj', 'Desktop', 'x.sln', 'a.pretty'];
    const items = names.flatMap((n) => [e(n), e(n, 'dir'), link(n), link(n, 'dir'), { ...link(n), broken: true }]);
    for (const item of items) expect(lookOf(item, next, HOME), JSON.stringify(item)).toEqual(lookOf(item, saved, HOME));
  });

  it('リンクのルールが製品のルールより上にあった一覧は、上のまま', () => {
    const links = ['default-link-broken', 'default-link-dir'];
    const old = beta3();
    const saved = old.filter((r) => !links.includes(r.id));
    saved.splice(ids(saved).indexOf('default-android-dir'), 0, ...old.filter((r) => links.includes(r.id)));
    const next = withAddedDefaults(saved);
    expect(at(next, 'link-dir')).toBeLessThan(at(next, 'git-dir'));
    for (const item of [link('node_modules', 'dir'), link('fixplor', 'dir'), link('Desktop', 'dir'), link('a.js')]) {
      expect(lookOf(item, next, HOME), item.name).toEqual(lookOf(item, saved, HOME));
    }
    // .git はリンクのルールより上なので、git のアイコンのまま
    expect(lookOf(link('.git', 'dir'), next)).toEqual({ icon: 'folder-git', hue: 38, opacity: true });
    expect(lookOf(link('node_modules', 'dir'), next)!.icon).toBe('folder-symlink');
    // 名前のフォルダへのリンクは、アイコンはリンクのまま、色はその名前のもの
    expect(lookOf(link('src', 'dir'), next)).toEqual({ icon: 'folder-symlink', hue: 144 });
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('並びを自分で変えた一覧は、そのまま', () => {
    const old = beta3();
    // あとから入れるルールは増えるが、保存されていた行の順番と条件はそのまま（v0.1.88 から変えた拡張子と名前、利用者のフォルダの「親フォルダ」は別）
    const unmoved = (saved: AppearanceRule[], note: string): void => {
      const had = new Set(saved.map((r) => r.id));
      const rows = (list: AppearanceRule[]) => list.filter((r) => had.has(r.id)).map((r) => [r.id, asOf0188(r).conditions.filter((c) => c.field !== 'parent')]);
      expect(rows(withAddedDefaults(saved)), note).toEqual(rows(saved));
    };
    for (const [id, to] of [['default-javascript', 0], ['default-folder', 0], ['default-link-dir', 0], ['default-app-fixplor', 12], ['default-css', old.length - 1]] as const) unmoved(moveRule(old, id, to), id);
    // 足したルールを、製品のルールの間に置いた一覧と、「フォルダ」を無効にした一覧
    const mine = rule('mine', [{ field: 'ext', op: 'is', value: 'x' }], { icon: 'star' });
    for (const after of ['default-github-dir', 'default-vim-dir', 'default-folder', 'default-rust']) {
      unmoved(old.flatMap((r) => (r.id === after ? [r, mine] : [r])), after);
    }
    unmoved(old.map((r) => (r.id === 'default-folder' ? { ...r, enabled: false } : r)), 'off');
  });

  it('一番上と一番下に足したルールはそのままで、ほかは今の並びになる', () => {
    const top = rule('top', [{ field: 'ext', op: 'is', value: 'x' }], { icon: 'star' });
    const bottom = rule('bottom', [{ field: 'ext', op: 'is', value: 'y' }], { icon: 'star' });
    // いま入れたルールは、足したルールに譲る
    const bare = (list: AppearanceRule[]) => list.map(({ givesWayTo: _, ...r }) => r);
    expect(bare(withAddedDefaults([top, ...beta3(), bottom]))).toEqual(bare([top, ...defaultRules(), bottom]));
  });

  it('初めのルールを削除した一覧は、入れ直したルールも含めて今の並びになる', () => {
    const gone = ['javascript', 'claude', 'android-dir', 'link-dir', 'link-broken', 'app-fixplor'].map((x) => `default-${x}`);
    expect(withAddedDefaults(beta3().filter((r) => !gone.includes(r.id)))).toEqual(defaultRules());
  });

  it('変えた製品のルールは、条件と表示を変えずに並べる。フォルダには、今までどおり当てない', () => {
    const changed: Record<string, RuleLook> = { 'default-javascript': { icon: 'brand-javascript', hue: 5 }, 'default-nodejs-dir': { icon: 'brand-nodejs', hue: 6 } };
    const saved = beta3().map((r) => (changed[r.id] ? { ...r, look: changed[r.id] } : r));
    const next = withAddedDefaults(saved);
    expect(ids(next)).toEqual(ids(defaultRules()));
    for (const [id, look] of Object.entries(changed)) expect(next.find((r) => r.id === id)).toMatchObject({ conditions: saved.find((r) => r.id === id)!.conditions, look });
    for (const item of [e('chart.js', 'dir'), e('a.js'), e('node_modules', 'dir'), link('chart.js', 'dir')]) expect(lookOf(item, next), item.name).toEqual(lookOf(item, saved));
    expect(withAddedDefaults(next)).toBe(next);
  });
});

describe('製品・フォルダのアイコンの追加（v0.1.88。色はそのあとの版）', () => {
  const NEW_PRODUCTS = ['java', 'ruby', 'bash', 'word', 'excel', 'powerpoint', 'unity', 'app-hastrok'].map((x) => `default-${x}`);
  const isNew = (r: AppearanceRule): boolean => r.id.startsWith('default-folder-') || NEW_PRODUCTS.includes(r.id);
  /** v0.1.87 が保存した初めのルール */
  const v0187 = (): AppearanceRule[] => v0188().filter((r) => !isNew(r)).map(oldPdf);
  const moved = (list: AppearanceRule[], id: string, to: number): AppearanceRule[] => {
    const next = list.filter((r) => r.id !== id);
    next.splice(to, 0, list.find((r) => r.id === id)!);
    return next;
  };
  const dir = (path: string): Entry => e(path.slice(path.lastIndexOf('/') + 1), 'dir', path);

  it('ファイルは、拡張子で製品のアイコンと色になる。Hastrok のフォルダは、ほかのアプリと同じ', () => {
    const d = defaultRules();
    const cases: [RuleLook, string[]][] = [
      [{ icon: 'brand-java', hue: 63 }, ['Main.java', 'app.JAR', 'Main.class']],
      [{ icon: 'brand-ruby', hue: 28 }, ['a.rb']],
      [{ icon: 'brand-bash', hue: 138 }, ['install.sh']],
      [{ icon: 'brand-word', hue: 260 }, ['a.doc', 'a.docx']],
      [{ icon: 'brand-excel', hue: 155 }, ['a.xls', 'a.xlsx']],
      [{ icon: 'brand-powerpoint', hue: 35 }, ['a.ppt', 'a.pptx']],
      [{ icon: 'brand-unity', hue: 251 }, ['Level.unity', 'Player.prefab', 'kit.unitypackage']],
      [{ icon: 'brand-gradle', hue: 217 }, ['gradle-wrapper.jar']],
    ];
    for (const [look, names] of cases) {
      for (const name of names) {
        expect(lookOf(e(name), d), name).toEqual(look);
        expect(lookOf(e(name, 'dir'), d), name).toEqual({ icon: 'folder', hue: 104 });
      }
    }
    expect(lookOf(e('hastrok-web', 'dir'), d)).toEqual({ icon: 'hastrok-logo', hue: 84 });
  });

  it('よくある名前のフォルダは、名前ごとのアイコンと色になる。`.`・`_`・`-` が前に付く名前と `__名前__` も', () => {
    const d = defaultRules();
    const cases: [string, number | string, string[]][] = [
      ['folder-code', 144, ['src', 'Source', 'code']],
      ['folder-check', 178, ['test', '__tests__', '__snapshots__', 'spec']],
      ['folder-pen', 40, ['__mocks__', 'fixtures', 'drafts']],
      ['folder-output', 21, ['dist', '_build', 'bin', 'exports']],
      ['folder-cog', 210, ['config', 'META-INF', 'Settings']],
      ['folder-package', 251, ['packages', 'lib', 'vendor', 'third-party']],
      ['folder-plug', 243, ['plugins', 'modules']],
      ['folder-share', 322, ['shared', 'common']],
      ['folder-terminal', 131, ['console']],
      ['folder-type', 25, ['fonts']],
      ['folder-database', 88, ['data', 'db', 'migrations', 'seeds']],
      ['folder-braces', 72, ['json']],
      ['folder-input', 210, ['input', 'imports']],
      ['folder-arrow-up', 38, ['uploads']],
      ['folder-arrow-down', 144, ['downloader']],
      ['folder-cloud', 84, ['server', 'infra', 'serverless']],
      ['folder-users', 241, ['client', 'frontend']],
      ['folder-user', 228, ['admin']],
      ['folder-box', 243, ['containers', 'devcontainer']],
      ['folder-play', 243, ['ci']],
      ['folder-text', 245, ['docs', 'Document', 'notes', 'instructions']],
      ['folder-bookmark', 41, ['books']],
      ['folder-search', 249, ['review', 'previews']],
      ['folder-kanban', 274, ['tasks']],
      ['folder-ai', 25, ['agents', 'prompts', 'bot']],
      ['folder-zap', 60, ['skills']],
      ['folder-git', 38, ['git', 'patches', '.githooks', '_git']],
      ['folder-key', 185, ['keys', 'secrets']],
      ['folder-lock', 72, ['certs', 'private', 'auth']],
      ['folder-shield', 144, ['guards', 'policy']],
      ['folder-clock', 208, ['tmp', 'Temp', '.cache', '__pycache__']],
      ['folder-sync', 144, ['updates']],
      ['folder-archive', 70, ['archive']],
      ['folder-link', 298, ['link', 'Links']],
      ['folder-house', 25, ['home', 'start', 'main', 'landing']],
      ['folder-smartphone', 25, ['mobile', 'mobiles', 'phone', 'phones']],
      ['folder-video-camera', 62, ['vid', 'vids', 'video', 'movie']],
      ['folder-audio', 240, ['aud', 'audio', 'sounds', 'voices', 'songs', 'Recordings', 'playlists']],
      ['folder-function', 243, ['func', 'functions', 'lambda', 'logic', 'math', 'calc', 'composables']],
      ['folder-percent', 185, ['coverage', '.nyc_output', 'nyc-output']],
      ['folder-arrows-left-right', 112, ['mappings', 'mapping']],
      ['folder-map-pin', 144, ['routes', 'router', 'navigation', 'routing']],
      ['folder-scissors', 64, ['snippet', 'snippets']],
      ['folder-badge', 37, ['LICENSES', 'license']],
      ['folder-alert', 25, ['error', 'errors', 'errs', 'crashes']],
      ['folder-ban', 'var(--text-muted)', ['deprecated', '_deprecated']],
      ['folder-archive', 70, ['bak', 'bkp', 'Backup', 'backups', 'back-up', 'history', '.history']],
      ['folder-image', 183, ['images', 'Image', 'img', 'imgs', 'icons', 'Screenshots', 'photos', 'Camera', 'textures', 'figures']],
      ['folder-mouse-pointer', 322, ['ui', 'UI', 'ux', 'gui', 'presentation', 'layout', 'layouts']],
      ['folder-sliders', 131, ['utils', 'util', 'utility', 'utilities', 'helper', 'helpers']],
      ['folder-app', 25, ['app', 'apps', 'application', 'applications', 'core', 'components', 'widget', 'widgets', 'fragments']],
      ['folder-bug', 72, ['debug', 'debugger', 'debugging']],
      ['folder-api', 84, ['api', 'apis', 'restapi']],
      ['folder-event', 84, ['event', 'events']],
      ['folder-messages', 64, ['message', 'messages', 'messaging', 'forum', 'chat', 'chats', 'conversation', 'conversations', 'dialog', 'dialogs']],
      ['folder-text', 84, ['resource', 'resources', 'res', 'asset', 'assets', 'static', 'report', 'reports', 'log', 'logs', 'logging']],
      ['folder-sync', 25, ['generator', 'generators', 'generated', 'cfn-gen', 'gen', 'gens', 'auto']],
      ['folder-database', 25, ['class', 'classes', 'model', 'models', 'schema', 'schemas']],
      ['folder-code', 243, ['dev', 'development']],
      ['folder-terminal', 228, ['script', 'scripts', 'scripting', 'xtask']],
      ['folder-cloud', 241, ['public', 'www', 'wwwroot', 'web', 'website', 'websites', 'site', 'browser', 'browsers', 'proxy']],
      ['folder-type', 274, ['i18n', 'internationalization', 'lang', 'langs', 'language', 'languages', 'locale', 'locales', 'l10n', 'localization', 'translation', 'translate', 'translations', 'tx']],
      ['folder-image', 38, ['view', 'views', 'screen', 'screens', 'page', 'pages', 'public_html', 'html']],
      ['folder-hook', 298, ['hook', 'hooks']],
      ['folder-benchmark', 251, ['benchmark', 'benchmarks', 'bench', 'benches', 'performance', 'perf', 'profiling', 'measure', 'measures', 'measurement']],
      ['folder-theme', 251, ['theme', 'themes', 'color', 'colors', 'colour', 'colours', 'design', 'designs', 'palette', 'palettes', 'css', 'stylesheet', 'stylesheets', 'style', 'styles']],
      ['folder-type', 243, ['typescript', 'ts', 'typings', '@types', 'types', 'cts', 'mts']],
      ['folder-code', 321, ['kotlin']],
      ['folder-code', 25, ['java']],
      ['folder-code', 88, ['js', 'javascript', 'javascripts', 'cjs', 'mjs', 'amd']],
      ['folder-code', 247, ['python', '.pytest_cache']],
      ['folder-plus', 241, ['inc', 'include', 'includes', 'partial', 'partials', 'inc64']],
      ['folder-cog', 85, ['controller', 'controllers', 'controls', 'service', 'services', 'provider', 'providers', 'handler', 'handlers', 'env', '.env', 'envs', 'environment', 'environments', '.venv']],
      ['folder-plug', 210, ['connection', 'connections', 'integration', 'integrations', 'remote', 'remotes', 'middleware', 'middlewares']],
      ['folder-play', 183, ['demo', 'demos', 'example', 'examples', 'sample', 'samples', 'sample-data']],
      ['folder-text', 131, ['meta', 'metadata']],
      ['folder-terminal', 239, ['command', 'commands', 'commandline', 'cmd', 'cli', 'clis']],
      ['folder-sliders', 251, ['tools', 'toolkit', 'toolkits', 'toolbox', 'toolboxes', 'tooling', 'devtools', 'kit', 'kits']],
      ['folder-shield', 25, ['rule', 'rules', 'validation', 'validations', 'validator', 'validators']],
      ['folder-ai', 38, ['claude', '_claude', '__claude__']],
      ['trash', 29, ['trash', 'Trash', '.Trash']],
      ['folder-attachment', 321, ['attachment', 'attachments']],
    ];
    for (const [icon, tint, names] of cases) {
      for (const name of names) {
        expect(lookOf(e(name, 'dir'), d), name).toEqual({ icon, ...(typeof tint === 'number' ? { hue: tint } : { color: tint }), ...(name.startsWith('.') ? { opacity: true } : {}) });
        expect(lookOf(e(name), d)!.icon, name).not.toBe(icon);
      }
    }
    // どのルールのアイコンも、例にある
    const icons = d.filter((r) => r.id.startsWith('default-folder-')).map((r) => r.look.icon);
    expect(new Set(icons)).toEqual(new Set(cases.map(([icon]) => icon)));
    // .github/workflows は、場所で決める
    for (const path of ['home/me/repo/.github/workflows', 'C:\\repo\\.github\\workflows']) expect(lookOf({ ...e('workflows', 'dir'), path }, d)).toEqual({ icon: 'folder-play', hue: 243 });
    expect(lookOf(dir('home/me/n8n/workflows'), d)).toEqual({ icon: 'folder', hue: 104 });
    // 利用者のフォルダと製品のフォルダは、今のアイコンのまま
    const kept: [string, string][] = [['Download', 'download'], ['Documents', 'file-text'], ['Library', 'book'], ['Music', 'headphones'], ['Videos', 'video'], ['Movies', 'video'], ['Public', 'building']];
    for (const [name, icon] of kept) expect(lookOf(e(name, 'dir'), d, HOME)!.icon, name).toBe(icon);
    // アイコンに合わない名前は入れない
    for (const name of ['games', 'switch', 'xbox', 'srcx', '__src', 'portable', 'media', 'it']) expect(lookOf(e(name, 'dir'), d)!.icon, name).toBe('folder');
  });

  it('v0.1.87 の保存済みのルールは、初めのルールと同じになる', () => {
    const next = withAddedDefaults(parseRules(JSON.stringify(v0187())));
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('v0.1.87 で自分が変えた・足したルールはそのままで、当たる項目の見た目も同じ', () => {
    const mine = rule('mine', [{ field: 'basename', op: 'regex', value: '^(src|a\\.java)$' }], { icon: 'star' });
    const changed = v0187().map((r) => (r.id === 'default-pdf' ? { ...r, look: { icon: 'file-text', hue: 5 } } : r.id === 'default-document' ? { ...r, look: { icon: 'file-text', hue: 6 } } : r));
    const saved = [...changed, mine];
    const next = withAddedDefaults(saved);
    for (const item of [e('src', 'dir'), e('a.java'), e('a.pdf'), e('a.docx')]) expect(lookOf(item, next), item.name).toEqual(lookOf(item, saved));
    expect(next.at(-1)).toBe(mine);
    expect(lookOf(e('a.rb'), next)).toEqual({ icon: 'brand-ruby', hue: 28 });
    expect(lookOf(e('docs', 'dir'), next)).toEqual({ icon: 'folder-text', hue: 245 });
  });

  it('「フォルダ」を上へ動かした一覧では、フォルダの見た目が変わらない。並びもそのまま', () => {
    const old = v0187();
    for (const to of [0, old.findIndex((r) => r.id === 'default-app-disnans')]) {
      const saved = moved(old, 'default-folder', to);
      const next = withAddedDefaults(saved);
      for (const name of ['src', 'docs', '.cache']) expect(lookOf(e(name, 'dir'), next), name).toEqual(lookOf(e(name, 'dir'), saved));
      expect(next.filter((r) => saved.some((s) => s.id === r.id)).map((r) => r.id)).toEqual(saved.map((r) => r.id));
      expect(withAddedDefaults(next)).toBe(next);
    }
  });
});

describe('v0.1.88 からの修正（拡張子の重なりと、名前のフォルダの色）', () => {
  const saved = (change: (r: AppearanceRule) => AppearanceRule = (r) => r): AppearanceRule[] => parseRules(JSON.stringify(v0188().map(change)));
  const only = (id: string, change: Partial<AppearanceRule>) => saved((r) => (r.id === id ? { ...r, ...change } : r));
  const byId = (list: AppearanceRule[], id: string): AppearanceRule => list.find((r) => r.id === id)!;
  const off = (id: string) => only(id, { enabled: false });
  /** 保存して読み直しても、同じ */
  const settled = (list: AppearanceRule[]): void => {
    const again = parseRules(JSON.stringify(list));
    expect(withAddedDefaults(again)).toBe(again);
  };

  it('変えていない保存済みのルールは、今の初めのルールになる', () => {
    const next = withAddedDefaults(saved());
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
    settled(next);
  });

  it('オフにしたルール、名前か中身を変えたルールは、そのまま', () => {
    const changes: Record<string, Partial<AppearanceRule>> = {
      'default-folder-src': { enabled: false },
      'default-folder-test': { name: 'テスト' },
      'default-folder-docs': { look: { icon: 'folder-text', hue: 5 } },
      'default-folder-dist': { conditions: [{ field: 'stem', op: 'is', value: 'dist' }] },
      'default-spreadsheet': { enabled: false },
      'default-document': { name: '文書' },
      'default-presentation': { look: { icon: 'file-chart-pie', hue: 5 } },
    };
    const list = saved((r) => ({ ...r, ...changes[r.id] }));
    const next = withAddedDefaults(list);
    for (const id of Object.keys(changes)) expect(byId(next, id), id).toEqual(byId(list, id));
    // 他のルールは、今の中身になる。並びは変わらない
    expect(byId(next, 'default-folder-config').look).toEqual({ icon: 'folder-cog', hue: 210 });
    expect(byId(next, 'default-settings')).toEqual(byId(defaultRules(), 'default-settings'));
    expect(next.map((r) => r.id).filter((id) => !ADDED_FOLDERS.includes(id) && !NEW_RULES.includes(id) && id !== 'default-docker-dir')).toEqual(list.map((r) => r.id));
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('製品のルールをオフにした一覧では、汎用のルールの拡張子を外さない。見た目は変わらない', () => {
    const cases: [product: string, generic: string, names: string[]][] = [
      ['default-excel', 'default-spreadsheet', ['a.xls', 'a.xlsx']],
      ['default-word', 'default-document', ['a.doc', 'a.docx']],
      ['default-powerpoint', 'default-presentation', ['a.ppt', 'a.pptx']],
      ['default-yaml', 'default-settings', ['a.yaml', 'a.yml']],
    ];
    for (const [product, generic, names] of cases) {
      const list = off(product);
      const next = withAddedDefaults(list);
      expect(byId(next, generic), product).toEqual(byId(list, generic));
      for (const name of names) expect(lookOf(e(name), next), name).toEqual(lookOf(e(name), list));
      // 他の 3 つは外す
      for (const [, other] of cases.filter(([, g]) => g !== generic)) expect(byId(next, other), other).toEqual(byId(defaultRules(), other));
      settled(next);
    }
  });

  it('製品のルールの中身を変えた・汎用のルールより下へ動かした一覧でも、見た目は変わらない', () => {
    const narrower = only('default-excel', { conditions: [{ field: 'ext', op: 'is', value: 'xlsx' }] });
    const moved = moveRule(saved(), 'default-spreadsheet', 0);
    for (const list of [narrower, moved]) {
      const next = withAddedDefaults(list);
      expect(byId(next, 'default-spreadsheet')).toEqual(byId(list, 'default-spreadsheet'));
      for (const name of ['a.xls', 'a.xlsx']) expect(lookOf(e(name), next), name).toEqual(lookOf(e(name), list));
    }
    // 製品のルールの色だけを変えた一覧は、外しても同じ見た目なので外す
    const recolored = withAddedDefaults(only('default-excel', { look: { icon: 'brand-excel', hue: 5 } }));
    expect(byId(recolored, 'default-spreadsheet')).toEqual(byId(defaultRules(), 'default-spreadsheet'));
    expect(lookOf(e('a.xlsx'), recolored)).toEqual({ icon: 'brand-excel', hue: 5 });
  });

  it('.git は「.git」のルールだけ。それをオフにした一覧では、名前の「git」が当たったまま', () => {
    const dot = e('.git', 'dir');
    expect(matchesRule(dot, byId(defaultRules(), 'default-folder-git'))).toBe(false);
    const list = off('default-git-dir');
    expect(lookOf(dot, list)!.icon).toBe('folder-git');
    const next = withAddedDefaults(list);
    expect(lookOf(dot, next)).toEqual({ icon: 'folder-git', hue: 38, opacity: true });
    settled(next);
    // 足りない初めのルールを入れるときも、このルールは利用者のルールと見なさない
    const again = withAddedDefaults(next.filter((r) => r.id !== 'default-excel'));
    expect(givingWayMore(again)).toEqual([]);
  });

  it('以前の版が保存した「表計算」（xls・xlsx だけ）も、変えていなければ今の中身になる', () => {
    const next = withAddedDefaults(only('default-spreadsheet', { conditions: [{ field: 'ext', op: 'regex', value: '^(xls|xlsx)$' }] }));
    expect(byId(next, 'default-spreadsheet')).toEqual(byId(defaultRules(), 'default-spreadsheet'));
  });
});

describe('名前のフォルダの追加（v0.1.90 のあと）', () => {
  it('v0.1.90 の保存済みのルールは、初めのルールと同じになる', () => {
    const next = withAddedDefaults(parseRules(JSON.stringify(v0190())));
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('自分で足した・変えたルールが当たるフォルダは、見た目が変わらない', () => {
    const mine = rule('mine', [{ field: 'stem', op: 'is', value: 'audio' }], { icon: 'star' });
    const archive = { conditions: [{ field: 'stem', op: 'regex', value: '^(archive|backup)$' }], look: { icon: 'folder-archive', hue: 5 } } satisfies Partial<AppearanceRule>;
    const saved = [mine, ...v0190().map((r) => (r.id === 'default-folder-archive' ? { ...r, ...archive } : r))];
    const next = withAddedDefaults(parseRules(JSON.stringify(saved)));
    for (const name of ['audio', 'backup', 'archive']) expect(lookOf(e(name, 'dir'), next), name).toEqual(lookOf(e(name, 'dir'), saved));
    expect(lookOf(e('license', 'dir'), next)).toEqual({ icon: 'folder-badge', hue: 37 });
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('利用者が色を消したルールに、色を戻さない', () => {
    const saved = defaultRules().map((r) => (ADDED_FOLDERS.includes(r.id) ? { ...r, look: { icon: r.look.icon } } : r));
    expect(withAddedDefaults(saved)).toBe(saved);
  });
});

describe('利用者のフォルダは、ホームの直下だけ', () => {
  const d = defaultRules();
  const at = (path: string, home: RuleHome = HOME) => lookOf(e(path.slice(path.lastIndexOf('/') + 1), 'dir', path), d, home);

  it('直下は利用者のフォルダのアイコン（色は 104）、他の場所の同じ名前はフォルダの形', () => {
    const cases: [name: string, atHome: string, icon: string, hue: number][] = [
      ['Desktop', 'monitor', 'folder', 104],
      ['Downloads', 'download', 'folder-arrow-down', 144],
      ['download', 'download', 'folder-arrow-down', 144],
      ['Documents', 'file-text', 'folder-text', 245],
      ['Pictures', 'image', 'folder-image', 183],
      ['Music', 'headphones', 'folder-audio', 240],
      ['Videos', 'video', 'folder-video-camera', 62],
      ['Movies', 'video', 'folder-video-camera', 62],
      ['Library', 'book', 'folder-package', 251],
      ['Public', 'building', 'folder-cloud', 241],
    ];
    for (const [name, atHome, icon, hue] of cases) {
      expect(at(`home/me/${name}`), name).toEqual({ icon: atHome, hue: 104 });
      for (const path of [`home/me/dev/${name}`, `home/${name}`, name, `mnt/home/me/${name}`]) expect(at(path), path).toEqual({ icon, hue });
      // ネットワークの場所・SD カードには、ホームが無い
      expect(at(`home/me/${name}`, null), name).toEqual({ icon, hue });
    }
  });

  it('OS が利用者のフォルダに指定した場所は、移っていても直下と同じ。Windows のパスは大文字と小文字を区別しない', () => {
    const windows: RuleHome = { dir: 'C:/Users/me', userDirs: ['C:/Users/me/OneDrive/Pictures', 'D:/Videos'] };
    for (const path of ['C:/Users/me/OneDrive/Pictures', 'c:/users/me/onedrive/pictures', 'C:/Users/me/Pictures']) expect(at(path, windows)!.icon, path).toBe('image');
    expect(at('D:/Videos', windows)!.icon).toBe('video');
    expect(at('c:/users/ME/music', windows)!.icon).toBe('headphones');
    expect(at('C:/Users/me/OneDrive/Videos', windows)!.icon).toBe('folder-video-camera');
    expect(at('C:/Users/Public', windows)!.icon).toBe('folder-cloud');
    // Linux は区別する
    expect(at('home/Me/Videos')!.icon).toBe('folder-video-camera');
  });

  it('Android は、内部ストレージの直下', () => {
    const android: RuleHome = { dir: '', userDirs: [] };
    expect(at('Movies', android)!.icon).toBe('video');
    expect(at('Download', android)!.icon).toBe('download');
    expect(at('DCIM/Movies', android)!.icon).toBe('folder-video-camera');
  });

  it('「親フォルダ」の条件は、利用者のルールでも使える。`~` の下は `~/…` でも、実際のパスでも合う', () => {
    const home: RuleHome = { dir: 'home/me', userDirs: ['mnt/data/Music'] };
    const fits = (path: string, op: 'is' | 'startsWith' | 'regex', value: string, not = false, h: RuleHome = home) => matchesCondition(e('x', 'dir', path), { field: 'parent', op, value, not }, h);
    expect([fits('home/me/x', 'is', '~'), fits('home/me/dev/x', 'is', '~/dev'), fits('home/me/dev/x', 'is', 'home/me/dev'), fits('home/me/dev/a/x', 'startsWith', '~/dev'), fits('home/me/x', 'regex', '^~$')]).toEqual([true, true, true, true, true]);
    expect([fits('home/me/dev/x', 'is', '~'), fits('home/meg/x', 'startsWith', '~'), fits('home/me/x', 'is', '~', true), fits('mnt/x', 'is', '~', true), fits('home/me/x', 'is', '~', false, null)]).toEqual([false, false, false, true, false]);
    expect(matchesCondition(e('Music', 'dir', 'mnt/data/Music'), { field: 'parent', op: 'is', value: '~' }, home)).toBe(true);
    const mine = rule('mine', [{ field: 'parent', op: 'is', value: '~/dev' }], { icon: 'star' });
    expect(lookOf(e('videos', 'dir', 'home/me/dev/videos'), [mine, ...d], home)).toEqual({ icon: 'star', hue: 62 });
    expect(parseRules(JSON.stringify([mine]))).toEqual([mine]);
  });

  it('利用者が変えたルールは、今までどおり優先', () => {
    const change = (id: string, look: RuleLook): AppearanceRule[] => withAddedDefaults(parseRules(JSON.stringify(beta0191().map((r) => (r.id === id ? { ...r, look } : r)))));
    // 変えた利用者のフォルダのルールは、どの場所にも当たるまま
    const videos = change('default-videos', { icon: 'star' });
    expect(lookOf(e('videos', 'dir', 'home/me/dev/videos'), videos, HOME)).toEqual({ icon: 'star', hue: 104 });
    expect(lookOf(e('vid', 'dir', 'home/me/dev/vid'), videos, HOME)).toEqual({ icon: 'folder-video-camera', hue: 62 });
    // 変えた名前のフォルダのルールは、名前を足さない
    const audio = change('default-folder-audio', { icon: 'star', hue: 5 });
    expect(lookOf(e('music', 'dir', 'home/me/dev/music'), audio, HOME)).toEqual({ icon: 'folder', hue: 104 });
    expect(lookOf(e('song', 'dir'), audio, HOME)).toEqual({ icon: 'star', hue: 5 });
  });
});

describe('似た名前のフォルダは、同じアイコンと色', () => {
  const d = defaultRules();
  const look = (name: string) => lookOf(e(name, 'dir', `home/me/dev/${name}`), d, HOME)!;

  it('同じ意味の名前と、単数と複数', () => {
    const groups: [icon: string, names: string][] = [
      ['folder-video-camera', 'video movie vid vids videos movies film films clip clips footage'],
      ['folder-audio', 'audio song sound voice music bgm podcast podcasts recording recordings'],
      ['folder-text', 'docs doc document documents notes blog blogs diary diaries'],
      ['folder-arrow-down', 'downloader downloaders download downloads'],
      ['folder-package', 'lib libs library libraries dependency dependencies crate crates'],
      ['folder-share', 'shared common share'],
      ['folder-git', 'git .git githooks patch patches submodule submodules'],
      ['folder-key', 'keys .ssh .gnupg credential credentials'],
      ['folder-terminal', 'console terminal'],
      ['folder-terminal', 'command commands commandline cmd cli clis'],
      ['folder-check', 'test tests spec e2e integration-test integration-tests snapshot snapshots'],
      ['folder-kanban', 'tasks task tickets ticket todo todos'],
      ['folder-ban', 'deprecated legacy obsolete'],
      ['folder-archive', 'backup archive bak history old'],
      ['brand-docker', 'docker .docker'],
      ['folder-output', 'dist build out bin release releases target artifact artifacts'],
      ['folder-ai', 'agents bot prompt ai .ai'],
      ['folder-badge', 'license licenses licence licences'],
      ['folder-clock', 'cache caches'],
      ['folder-map-pin', 'route routes'],
      ['folder-database', 'seeder seeders'],
      ['folder-box', 'devcontainer devcontainers .devcontainer'],
      ['folder-image', 'images image img imgs photos photo picture pictures screenshots screenshot'],
    ];
    for (const [icon, names] of groups) {
      const [first, ...rest] = names.split(' ');
      const { opacity: _, ...expected } = look(first);
      expect(expected.icon, first).toBe(icon);
      for (const name of rest) {
        const { opacity: __, ...got } = look(name);
        expect(got, name).toEqual(expected);
      }
    }
    // .github/workflows は ci と同じ
    expect(lookOf(e('workflows', 'dir', 'home/me/repo/.github/workflows'), d, HOME)).toEqual(look('ci'));
  });
});

describe('changes to named and user folders (after v0.1.91-beta.2)', () => {
  it('rules saved by v0.1.91-beta.2 become the defaults', () => {
    const next = withAddedDefaults(parseRules(JSON.stringify(beta0191())));
    expect(next).toEqual(defaultRules());
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('画像のフォルダのルールは保存済みのルールにも入り、変えた Pictures のルールには譲る', () => {
    const saved = v0191().filter((r) => r.id !== 'default-folder-images');
    expect(withAddedDefaults(parseRules(JSON.stringify(saved)))).toEqual(defaultRules());
    // 変えた利用者のフォルダのルールは、どの場所にも当たるまま
    const changed = saved.map((r) => (r.id === 'default-pictures' ? { ...r, conditions: r.conditions.filter((c) => c.field !== 'parent'), look: { icon: 'star' } } : r));
    const next = withAddedDefaults(parseRules(JSON.stringify(changed)));
    expect(lookOf(e('pictures', 'dir', 'home/me/dev/pictures'), next, HOME)).toEqual({ icon: 'star', hue: 104 });
    expect(lookOf(e('photos', 'dir'), next, HOME)).toEqual({ icon: 'folder-image', hue: 183 });
  });

  it('足した Docker のフォルダのルールは、利用者のルールに譲る', () => {
    const mine = rule('mine', [{ field: 'stem', op: 'is', value: 'docker' }], { icon: 'star' });
    const saved = [...beta0191(), mine];
    const next = withAddedDefaults(parseRules(JSON.stringify(saved)));
    expect(lookOf(e('docker', 'dir'), next, HOME)).toEqual(lookOf(e('docker', 'dir'), saved, HOME));
  });
});

describe('icons added to the defaults (after v0.1.91)', () => {
  const d = defaultRules();
  const saved = (change: (r: AppearanceRule) => AppearanceRule = (r) => r): AppearanceRule[] => parseRules(JSON.stringify(v0191().map(change)));
  const byId = (list: AppearanceRule[], id: string): AppearanceRule => list.find((r) => r.id === id)!;
  const dir = (name: string): Entry => e(name, 'dir', `home/me/dev/${name}`);

  it('files get an icon by extension or name', () => {
    const cases: [RuleLook, string[]][] = [
      [{ icon: 'file-h', hue: 251 }, ['a.h', 'A.H']],
      [{ icon: 'brand-java', hue: 63 }, ['Main.class']],
      [{ icon: 'brand-android', hue: 154 }, ['classes.dex']],
      [{ icon: 'brand-git', hue: 38 }, ['.gitignore', '.gitattributes', '.gitkeep', 'COMMIT_EDITMSG']],
      [{ icon: 'code-xml' }, ['a.xml', 'pom.xml', 'a.tmx', 'a.xsd', 'a.xsl']],
      [{ icon: 'type' }, ['a.woff', 'a.woff2', 'a.ttf', 'a.otf']],
      [{ icon: 'binary' }, ['a.o', 'libc.so', 'a.a', 'a.bin', 'a.dat', 'a.hex', 'a.img', 'a.lib', 'a.elf']],
      // The color is TypeScript's
      [{ icon: 'flask-conical', hue: 253 }, ['a.test.ts', 'rules.spec.ts']],
      [{ icon: 'file-text' }, ['a.txt', 'requirements.txt', 'index.rst']],
      [{ icon: 'info' }, ['README', 'readme', 'README.rst', 'README.txt']],
      [{ icon: 'info', color: 'var(--text)' }, ['README.md', 'Readme.md']],
      [{ icon: 'award' }, ['LICENSE', 'LICENSE.txt', 'LICENCE', 'LICENSE-MIT', 'license-apache', 'COPYING', 'copyright']],
      [{ icon: 'award', color: 'var(--text)' }, ['LICENSE.md', 'COPYING.md']],
      [{ icon: 'file-cog' }, ['a.properties', 'a.ini', 'a.conf', '.editorconfig', '.nycrc', 'app.pro']],
      [{ icon: 'terminal' }, ['a.bat', 'a.zsh', 'a.cmd', 'config.fish', 'pre-commit', 'pre-push']],
      [{ icon: 'lock' }, ['a.lock', 'yarn.lock', 'poetry.lock']],
      [{ icon: 'cpu' }, ['a.s', 'start.S']],
      [{ icon: 'key-round' }, ['a.pem', 'a.key', 'id_ed25519.pub']],
      [{ icon: 'scroll-text' }, ['a.log']],
      [{ icon: 'file-key' }, ['server.crt']],
      [{ icon: 'hammer' }, ['Makefile', 'makefile', 'rules.mk', 'meson.build', 'a.gyp', 'a.gypi']],
      [{ icon: 'file-diff' }, ['a.patch']],
      [{ icon: 'database' }, ['a.db', 'a.pdb']],
      [{ icon: 'braces', hue: 109 }, ['tsconfig.tsbuildinfo']],
      [{ icon: 'folder-archive', hue: 76 }, ['a.tar', 'a.whl', 'a.br']],
    ];
    for (const [look, names] of cases) {
      for (const name of names) {
        expect(lookOf(e(name), d), name).toEqual({ ...look, ...(name.startsWith('.') ? { opacity: true } : {}) });
        expect(lookOf(e(name, 'dir'), d)!.icon, name).not.toBe(look.icon);
      }
    }
    for (const name of cases.flatMap(([look]) => look.icon!)) expect(iconOf(name), name).toBeDefined();
    // A name that tells the product keeps the product icon
    const products: [string, string][] = [
      ['Cargo.lock', 'brand-rust'], ['bun.lock', 'brand-bun'], ['flake.lock', 'brand-nix'], ['composer.lock', 'brand-php'], ['pubspec.lock', 'brand-dart'],
      ['CMakeLists.txt', 'brand-cmake'], ['php.ini', 'brand-php'], ['tmux.conf', 'brand-tmux'], ['hyprland.conf', 'brand-hyprland'], ['gradle.properties', 'brand-gradle'], ['gradlew.bat', 'brand-gradle'],
      ['phpunit.xml', 'brand-php'], ['AndroidManifest.xml', 'brand-android'], ['playwright.config.ts', 'brand-playwright'], ['Button.stories.tsx', 'brand-storybook'],
      ['erlang.mk', 'brand-erlang'], ['Makefile.PL', 'brand-perl'], ['app.pro.user', 'brand-qt'], ['a.pkg.tar.zst', 'brand-archlinux'],
    ];
    for (const [name, icon] of products) expect(lookOf(e(name), d)!.icon, name).toBe(icon);
    for (const name of ['README.ja.md', 'MY-LICENSE', 'a.test.js', 'test.ts', 'a.keys', 'a.so.1']) expect(['info', 'award', 'flask-conical', 'key-round', 'binary'], name).not.toContain(lookOf(e(name), d)!.icon);
  });

  it('.claude stays with the product rule, and a folder named claude gets the named folder icon', () => {
    expect(lookOf(dir('.claude'), d, HOME)).toEqual({ icon: 'brand-claude', hue: 39, opacity: true });
    const list = d.map((r) => (r.id === 'default-claude-dir' ? { ...r, enabled: false } : r));
    expect(lookOf(dir('.claude'), list, HOME)).toEqual({ icon: 'folder', hue: 104, opacity: true });
  });

  it('a public folder gets the same icon as web, and Public directly in home stays', () => {
    expect(lookOf(dir('public'), d, HOME)).toEqual({ icon: 'folder-cloud', hue: 241 });
    expect(lookOf(dir('public'), d, HOME)).toEqual(lookOf(dir('web'), d, HOME));
    expect(lookOf(e('Public', 'dir'), d, HOME)).toEqual({ icon: 'building', hue: 104 });
    expect(lookOf(dir('Library'), d, HOME)).toEqual({ icon: 'folder-package', hue: 251 });
  });

  it('rules saved by v0.1.91 become the defaults', () => {
    const next = withAddedDefaults(saved());
    expect(next).toEqual(d);
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('changed rules stay, and keep the names and extensions they had', () => {
    const changes: Record<string, RuleLook> = {
      'default-settings': { icon: 'settings', hue: 5 },
      'default-folder-shared': { icon: 'folder-share', hue: 6 },
      'default-folder-console': { icon: 'folder-terminal', hue: 11 },
      'default-java': { icon: 'brand-java', hue: 7 },
      'default-markdown': { icon: 'brand-markdown', hue: 8 },
      'default-typescript': { icon: 'brand-typescript', hue: 9 },
    };
    const list = saved((r) => (changes[r.id] ? { ...r, look: changes[r.id] } : r));
    const next = withAddedDefaults(list);
    for (const id of Object.keys(changes)) expect(byId(next, id), id).toEqual(byId(list, id));
    for (const item of [e('a.ini'), e('a.conf'), e('a.bat'), dir('public'), dir('cli'), e('Main.class'), e('README.md'), e('a.test.ts')]) expect(lookOf(item, next, HOME), item.name).toEqual(lookOf(item, list, HOME));
    // What the changed rules do not have gets the new icons
    expect(lookOf(e('a.properties'), next)).toEqual({ icon: 'file-cog' });
    expect(lookOf(e('a.zsh'), next)).toEqual({ icon: 'terminal' });
    expect(lookOf(dir('web'), next, HOME)).toEqual({ icon: 'folder-cloud', hue: 241 });
    expect(lookOf(dir('cmd'), next, HOME)).toEqual({ icon: 'folder-terminal', hue: 239 });
    expect(withAddedDefaults(next)).toBe(next);
  });

  it('disabled rules stay as they are', () => {
    const off = ['default-settings', 'default-folder-shared', 'default-java'];
    const list = saved((r) => (off.includes(r.id) ? { ...r, enabled: false } : r));
    const next = withAddedDefaults(list);
    for (const id of off) expect(byId(next, id), id).toEqual(byId(list, id));
    expect(lookOf(e('a.ini'), next)).toEqual({ icon: 'file-cog' });
    expect(lookOf(dir('public'), next, HOME)).toEqual({ icon: 'folder-cloud', hue: 241 });
    expect(lookOf(e('Main.class'), next)).toEqual({ icon: 'file' });
  });

  it('items matched by added rules keep their look', () => {
    const mine = [
      rule('mine-txt', [{ field: 'ext', op: 'regex', value: '^(txt|log|ini)$' }], { icon: 'star' }),
      rule('mine-dir', [{ field: 'stem', op: 'regex', value: '^(api|public)$' }], { icon: 'heart', hue: 10 }),
    ];
    const list = [...mine, ...saved()];
    const next = withAddedDefaults(parseRules(JSON.stringify(list)));
    for (const item of [e('a.txt'), e('a.log'), e('a.ini'), dir('api'), dir('public')]) expect(lookOf(item, next, HOME), item.name).toEqual(lookOf(item, list, HOME));
    expect(lookOf(e('a.xml'), next)).toEqual({ icon: 'code-xml' });
  });

  it('with a color-only rule in the list, new icons still apply while the older rule is unchanged', () => {
    const red = rule('red', [{ field: 'basename', op: 'regex', value: '^(a\\.ini|a\\.bat|public)$' }], { color: 'red' });
    // The same icon with the rule above the defaults or below them
    for (const list of [[red, ...saved()], [...saved(), red]]) {
      const next = withAddedDefaults(parseRules(JSON.stringify(list)));
      expect([e('a.ini'), e('a.bat'), dir('public')].map((item) => lookOf(item, next, HOME)!.icon)).toEqual(['file-cog', 'terminal', 'folder-cloud']);
      expect(withAddedDefaults(next)).toBe(next);
    }
  });

  it('a reordered list gets them above Markdown and TypeScript, and above settings and images', () => {
    const list = moveRule(saved(), 'default-css', 0);
    const next = withAddedDefaults(parseRules(JSON.stringify(list)));
    const cases: [string, string][] = [['README.md', 'info'], ['LICENSE', 'award'], ['a.test.ts', 'flask-conical'], ['a.ini', 'file-cog'], ['a.bat', 'terminal'], ['a.txt', 'file-text'], ['a.h', 'file-h']];
    for (const [name, icon] of cases) expect(lookOf(e(name), next)!.icon, name).toBe(icon);
    expect(next.filter((r) => list.some((s) => s.id === r.id)).map((r) => r.id)).toEqual(list.map((r) => r.id));
  });
});

describe('ショートカットとシンボリックリンクの統合', () => {
  it('ショートカット（.lnk）とシンボリックリンクは同じ 3 つのリンクルールで扱う', () => {
    const d = defaultRules();
    expect(d.some((r) => r.id === 'default-shortcut')).toBe(false);
    expect(lookOf({ ...e('proj.lnk'), shortcut: true, iconKind: 'dir' }, d)).toEqual({ icon: 'folder-symlink', hue: 104 });
    expect(lookOf({ ...e('doc.lnk'), shortcut: true }, d)).toEqual({ icon: 'file-symlink' });
    expect(lookOf({ ...e('gone.lnk'), shortcut: true, broken: true }, d)).toEqual({ icon: 'link-2-off' });
  });
});

describe('シンボリックリンクと Android のフォルダ名', () => {
  it('フォルダへのリンクは folder-symlink、ファイルへのリンクは種類のルールのあとの file-symlink、切れたリンクは link-2-off', () => {
    const d = defaultRules();
    expect(fieldValue({ ...e('x'), symlink: true }, 'link')).toBe('symlink');
    expect(fieldValue({ ...e('x'), symlink: true, broken: true }, 'link')).toBe('broken');
    expect(fieldValue(e('x'), 'link')).toBe('');
    expect(lookOf({ ...e('proj', 'dir'), symlink: true }, d)).toEqual({ icon: 'folder-symlink', hue: 104 });
    expect(lookOf({ ...e('a.unknown'), symlink: true }, d)).toEqual({ icon: 'file-symlink' });
    // 種類で決まるファイルは、そのアイコンのまま
    expect(lookOf({ ...e('a.json'), symlink: true }, d)).toEqual({ icon: 'braces', hue: 109 });
    expect(lookOf({ ...e('gone.json'), symlink: true, broken: true }, d)).toEqual({ icon: 'link-2-off', hue: 109 });
    expect(d.findIndex((r) => r.id === 'default-link-file')).toBe(d.findIndex((r) => r.id === 'default-file') - 1);
  });

  it('Download と Movies にも、Downloads と Videos と同じアイコン', () => {
    const d = defaultRules();
    expect(lookOf(e('Download', 'dir'), d, HOME)).toEqual({ icon: 'download', hue: 104 });
    expect(lookOf(e('Movies', 'dir'), d, HOME)).toEqual({ icon: 'video', hue: 104 });
    expect(lookOf(e('Downloadss', 'dir'), d, HOME)).toEqual({ icon: 'folder', hue: 104 });
  });

  it('adds the link rules to saved rules', () => {
    const ids = ['default-link-broken', 'default-link-dir', 'default-link-file'];
    const old = defaultRules().filter((r) => !ids.includes(r.id));
    const next = withAddedDefaults(old);
    const order = next.map((r) => r.id);
    expect(order.indexOf('default-link-broken')).toBeLessThan(order.indexOf('default-folder'));
    expect(order.indexOf('default-link-dir')).toBeLessThan(order.indexOf('default-folder'));
    expect(order.indexOf('default-link-file')).toBe(order.indexOf('default-file') - 1);
    expect(withAddedDefaults(next)).toBe(next);
  });
});

describe('保存した値を読む', () => {
  it('壊れた項目・条件は捨て、値は範囲に収める。新しいルールは、フォルダの条件だけ', () => {
    expect(parseRules(null)).toEqual([]);
    expect(parseRules('{ broken')).toEqual([]);
    expect(parseRules('{}')).toEqual([]);
    const list = parseRules(JSON.stringify([
      { id: 'a', name: 'n', enabled: false, conditions: [{ field: 'ext', op: 'is', value: 'md' }, { field: 'zzz', op: 'is', value: '' }], look: { icon: 'star', hue: 999, opacity: 0.55, color: ' red ' } },
      { id: 1 },
      'x',
    ]));
    expect(list).toEqual([{ id: 'a', name: 'n', enabled: false, conditions: [{ field: 'ext', op: 'is', value: 'md' }], look: { icon: 'star', hue: 360, opacity: true, color: 'red' } }]);
    expect(newRule('n1')).toMatchObject({ id: 'n1', enabled: true, conditions: [{ field: 'kind', op: 'is', value: 'dir' }], look: {} });
  });
});
