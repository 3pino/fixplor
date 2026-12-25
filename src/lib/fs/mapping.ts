// 画面のパス（共有の部品の決まり: いちばん上からの相対・区切りは `/`・いちばん上は空文字）と、OS の絶対パスの対応。
//  - POSIX:   ''            ↔ /            'home/me'        ↔ /home/me
//  - Windows: ''            ↔ （ドライブの一覧。OS のパスは無い）
//             'C:'          ↔ C:\          'C:/Users/me'    ↔ C:\Users\me
//             '\\nas\share' ↔ \\nas\share  '\\nas\share/a'  ↔ \\nas\share\a（ネットワークの場所は、最初の 1 段にまとめる）

const DRIVE = /^[A-Za-z]:/;

export function isWindowsPath(abs: string): boolean {
  return DRIVE.test(abs) || abs.startsWith('\\\\');
}

/** 画面のパス → OS の絶対パス。Windows のいちばん上（ドライブの一覧）は OS のパスが無いので null */
export function toOs(path: string, windows: boolean): string | null {
  if (!windows) return '/' + path;
  if (path === '') return null;
  const [head, ...rest] = path.split('/');
  return rest.length === 0 ? head + '\\' : `${head}\\${rest.join('\\')}`;
}

// WSL: saved places and tabs, rules and file operations use `\\wsl$\<distro>\…` (the form of the drive list).
// The screen and copied text use `\\wsl.localhost\<distro>\…`. Both name the same folder.

/** `\\wsl$` or `\\wsl.localhost` at the start of a screen path or an OS path */
const WSL_HOST = /^\\\\(?:wsl\$|wsl\.localhost)(?=$|[\\/])/i;

/** The text to show and copy for a path in a WSL distribution: `\\wsl.localhost\<distro>\…` with no trailing separator. Null for any other path */
export function wslText(path: string): string | null {
  const host = WSL_HOST.exec(path)?.[0];
  if (!host) return null;
  const parts = path.slice(host.length).split(/[\\/]+/).filter((s) => s !== '');
  return parts.length === 0 ? null : ['\\\\wsl.localhost', ...parts].join('\\');
}

/** One folder keeps one screen path however it was written: `\\wsl$\…`. Other paths are returned as they are */
export function wslPath(path: string): string {
  return path.replace(WSL_HOST, () => '\\\\wsl$');
}

/**
 * A saved folder of the place `place` as it is written now (tabs, bookmarks, history). Earlier versions saved a typed
 * WSL folder of this device as `\\wsl.localhost\…`, the same folder as `\\wsl$\…`
 */
export function savedDir(place: string, dir: string): string {
  return place === 'local' ? wslPath(dir) : dir;
}

/** The top of the distribution that holds a screen path (`\\wsl$\Ubuntu`). Null outside WSL */
export function wslRoot(dir: string): string | null {
  return /^\\\\(?:wsl\$|wsl\.localhost)\\[^\\/]+/i.exec(dir)?.[0] ?? null;
}

/** `text` with its shown WSL paths repeated in the `\\wsl$` form, so that a search finds either form */
export function withWslDollar(text: string): string {
  return /wsl\.localhost/i.test(text) ? `${text}\n${text.replace(/wsl\.localhost/gi, () => 'wsl$')}` : text;
}

/** A message from the OS, with its WSL paths written as the screen shows them */
export function wslInText(text: string): string {
  return text.replace(/\\\\wsl\$(?=\\)/gi, () => '\\\\wsl.localhost');
}

export function fromOs(abs: string): string {
  if (!isWindowsPath(abs)) return abs.split('/').filter((s) => s !== '').join('/');
  if (abs.startsWith('\\\\')) {
    // \\server\share までが、いちばん上の 1 段
    const parts = abs.slice(2).split(/[\\/]+/).filter((s) => s !== '');
    const head = '\\\\' + parts.slice(0, 2).join('\\');
    return [head, ...parts.slice(2)].join('/');
  }
  const parts = abs.slice(2).split(/[\\/]+/).filter((s) => s !== '');
  return [abs.slice(0, 2), ...parts].join('/');
}
