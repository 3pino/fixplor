// 画面の配置の試験で、Rust の代わりをする。ページの最初のスクリプトより前に、そのままページに入れる（import できない）。
// 返す値は、試験が開く画面に必要な分だけ。他のコマンドは、未対応として失敗させる。
(() => {
  const options = window.__LAYOUT_OPTIONS__ ?? {};
  const android = options.android !== false;
  const home = '/storage/emulated/0';
  const time = 1_700_000_000_000;

  window.__APP_PLATFORM__ = android ? { os: 'android', desktop: false, android: true } : { os: 'linux', desktop: true, android: false };

  const tree = new Map([
    ['/', 'dir'],
    ['/storage', 'dir'],
    ['/storage/emulated', 'dir'],
    [home, 'dir'],
    [`${home}/Download`, 'dir'],
    [`${home}/Pictures`, 'dir'],
    [`${home}/Documents`, 'dir'],
    [`${home}/Music`, 'dir'],
    [`${home}/photo.png`, 'file'],
    [`${home}/memo.txt`, 'file'],
    [`${home}/paper.pdf`, 'file'],
    [`${home}/song.mp3`, 'file'],
    [`${home}/movie.mp4`, 'file'],
  ]);
  // a folder with many files, for the tests of large listings
  if (options.many) {
    tree.set(`${home}/many`, 'dir');
    for (let i = 0; i < options.many; i++) tree.set(`${home}/many/file-${String(i).padStart(5, '0')}.txt`, 'file');
  }
  const base = (p) => p.slice(p.lastIndexOf('/') + 1);
  const parent = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  const entry = (path) => ({
    name: base(path),
    path,
    kind: tree.get(path),
    size: tree.get(path) === 'dir' ? null : 2048,
    modified: time,
    hidden: base(path).startsWith('.'),
    readonly: false,
    symlink: false,
  });

  const themes = options.themes ?? [];
  const themeState = {
    available: true,
    editable: !android,
    themes: themes.map((t) => t.name),
    missing: [],
    all: themes.filter((t) => t.on).map((t) => t.name),
    own: null,
    applied: themes.filter((t) => t.on).map((t) => t.name),
    css: themes.filter((t) => t.on).map((t) => t.css),
    error: null,
  };

  const commands = {
    fs_start_dir: () => home,
    fs_places: () => [
      { kind: 'home', path: home, name: '' },
      { kind: 'root', path: '/', name: '' },
    ],
    fs_list: ({ path }) => {
      if (tree.get(path) !== 'dir') throw { code: 'not_found', message: path };
      return [...tree.keys()].filter((p) => p !== '/' && parent(p) === path).map(entry);
    },
    fs_stat: ({ path }) => entry(path),
    fs_which: () => null,
    fs_read: () => new TextEncoder().encode('Fixplor\n'.repeat(40)),
    config_path: () => null,
    config_load: () => null,
    config_create: () => null,
    config_update: () => true,
    'plugin:theme|get': () => themeState,
    'plugin:fixplor-storage|check': () => ({ granted: true }),
    'plugin:fixplor-storage|register_listener': () => null,
    'plugin:fixplor-storage|registerListener': () => null,
    'plugin:haptics|set_enabled': () => null,
    'plugin:update-restart|set_hooks': () => null,
    'plugin:update-restart|set_work': () => null,
    'plugin:shizuku|check': () => ({ state: 'not_installed', manager: null, items: [{ id: 'all_files', ok: true, error: null }] }),
    'plugin:shizuku|watch': () => ({ state: 'not_installed', manager: null, items: [{ id: 'all_files', ok: true, error: null }] }),
    'plugin:shizuku|take_open_request': () => ({ permissions: false }),
    'plugin:event|listen': () => 1,
    'plugin:event|unlisten': () => null,
    'plugin:app|version': () => '0.0.0',
  };

  let callbacks = 0;
  window.__layoutUnknown = new Set();
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback: () => ++callbacks,
    unregisterCallback: () => {},
    // 一覧の項目ごとに違う URL にする（同じ URL は、画像の一覧で重複になる）
    convertFileSrc: (path) => `${options.media ?? ''}#${encodeURIComponent(path)}`,
    invoke: async (cmd, args) => {
      if (Object.hasOwn(commands, cmd)) return commands[cmd](args ?? {});
      window.__layoutUnknown.add(cmd);
      throw { code: 'unsupported', message: cmd };
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
})();
