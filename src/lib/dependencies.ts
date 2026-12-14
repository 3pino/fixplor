// 依存（インストールしておくと便利な外部コマンド）。設定の「依存」に、インストール状況とコマンドを出す。
// 増えるときは、DEPENDENCIES に 1 つ足すだけ（画面・一括インストールコマンドは、この一覧から作る）。

export type OsName = 'windows' | 'linux';

export type Dependency = {
  id: string;
  /** 画面に出す名前 */
  name: string;
  /** 何のために使うか（無くても動くものは、そう書く） */
  description: string;
  /** コマンドの名前の候補（`--version` で確かめる。OS・配布によって名前が違うものは、並べる） */
  commands: readonly string[];
  install: Partial<Record<OsName, string>>;
  github: string;
};

export const DEPENDENCIES: readonly Dependency[] = [
  {
    id: 'fd',
    name: 'fd (fdfind)',
    description: 'フォルダをより高速に検索',
    commands: ['fd', 'fdfind'],
    install: { windows: 'winget install sharkdp.fd', linux: 'sudo apt install fd-find' },
    github: 'https://github.com/sharkdp/fd',
  },
  {
    id: 'rg',
    name: 'rg (ripgrep)',
    description: 'ファイル内テキストをより高速に検索',
    commands: ['rg'],
    install: { windows: 'winget install BurntSushi.ripgrep.MSVC', linux: 'sudo apt install ripgrep' },
    github: 'https://github.com/BurntSushi/ripgrep',
  },
];

export type DependencyStatus = { found: { command: string; version: string } | null } | 'checking' | 'error';

export function installCommand(dep: Dependency, os: OsName): string | null {
  return dep.install[os] ?? null;
}

/**
 * 未インストールの依存を一括インストールするコマンド（1 行）。シェルの違い: Windows の PowerShell は `;` でつなぎ、ほかは `&&`。
 * この OS 向けのコマンドが無いものは、含めない。すべてインストール済みなら null
 */
export function bulkInstallCommand(deps: readonly Dependency[], os: OsName): string | null {
  const cmds = deps.map((d) => installCommand(d, os)).filter((c): c is string => c !== null);
  return cmds.length === 0 ? null : cmds.join(os === 'windows' ? '; ' : ' && ');
}

/** OS の名前から、このアプリが知っている 2 つのどちらか（デスクトップ以外は null） */
export function desktopOs(name: string): OsName | null {
  return name === 'windows' || name === 'linux' ? name : null;
}

export async function checkDependency(dep: Dependency): Promise<{ command: string; version: string } | null> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<{ command: string; version: string } | null>('fs_which', { candidates: [...dep.commands] });
}

export async function openLink(url: string): Promise<void> {
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  await openUrl(url);
}
