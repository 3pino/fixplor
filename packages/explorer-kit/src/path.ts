// パスを扱う小さな関数（親のフォルダ・名前・子）。置き場所のいちばん上からの相対パスで、区切りは `/`。いちばん上は空文字。

export function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

/** 取り込みの途中のフォルダに付ける名前（ローカルのコピーの一時の名前と同じ形。一覧では隠しファイル） */
export const stagingName = (): string => `.fixplor-${Math.random().toString(36).slice(2, 10)}.part`;

export function childPath(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}
