/**
 * ドラッグ中、落とし先の近くに出す一言（「Desktop にコピー」など）。落とし先ごとに、over のたびに出し、leave・落としたとき・ドラッグが終わったときに消す。
 * 画面に出すのは `DropHint.svelte`（アプリ全体で 1 つ）
 */
class DropHintState {
  text = $state('');
  x = $state(0);
  y = $state(0);

  /** 落とし先の名前（空なら、いちばん上の名前）と、操作（コピー・移動・追加）から、一言を作る */
  label(name: string, op: 'copy' | 'move' | 'add'): string {
    return op === 'copy' ? `${name} にコピー` : op === 'move' ? `${name} へ移動` : `${name} に追加`;
  }

  show(ev: { clientX: number; clientY: number }, text: string): void {
    this.text = text;
    this.x = ev.clientX;
    this.y = ev.clientY;
  }

  hide(): void {
    this.text = '';
  }
}

export const dropHint = new DropHintState();

/** 落とし先のフォルダの名前（いちばん上は root の名前） */
export function dropName(path: string, root: string): string {
  if (path === '') return root;
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}
