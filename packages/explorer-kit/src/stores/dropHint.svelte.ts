import { shownName } from '../names';

/**
 * ドラッグ中、ドロップ先の近くに出す一言（「Desktop にコピー」など）。ドロップ先ごとに、over のたびに出し、leave・落としたとき・ドラッグが終わったときに消す。
 * 画面に出すのは `DropHint.svelte`（アプリ全体で 1 つ）
 */
class DropHintState {
  /** 決まった一言（show）。移動・コピーの一言（showMove）のときは空 */
  private fixed = $state('');
  /** 移動・コピーの一言の、ドロップ先の名前（showMove のときだけ） */
  private name = $state<string | null>(null);
  /** Ctrl を押しているか（コピー）。dragover と、Ctrl の押し・離しの、新しいほう */
  ctrl = $state(false);
  /** Ctrl の状態を、キーの出来事で変えたあとに、dragover がまだ来ていないか */
  private keyNewer = false;
  x = $state(0);
  y = $state(0);
  /** Show the hint above the touch point instead of below-right of a mouse cursor. */
  touch = $state(false);

  get text(): string {
    return this.name !== null ? this.label(this.name, this.ctrl ? 'copy' : 'move') : this.fixed;
  }

  /** ドロップ先の名前（空なら、いちばん上の名前）と、操作（コピー・移動・追加）から、一言を作る */
  label(name: string, op: 'copy' | 'move' | 'add'): string {
    return op === 'copy' ? `${name} にコピー` : op === 'move' ? `${name} へ移動` : `${name} に追加`;
  }

  show(ev: { clientX: number; clientY: number }, text: string, touch = false): void {
    this.name = null;
    this.fixed = text;
    this.x = ev.clientX;
    this.y = ev.clientY;
    this.touch = touch;
  }

  /**
   * 移動（Ctrl でコピー）の一言。Ctrl の押し・離しには、次の dragover を待たずに合わせる
   * （WebKitGTK は、ポインターを止めていると dragover が 0.5 秒ほどごとにしか来ない）
   */
  showMove(ev: { clientX: number; clientY: number; ctrlKey: boolean }, name: string, touch = false): void {
    this.name = name;
    this.fixed = '';
    this.ctrl = ev.ctrlKey;
    this.keyNewer = false;
    this.x = ev.clientX;
    this.y = ev.clientY;
    this.touch = touch;
  }

  /** Ctrl の押し・離し（DropHint.svelte が、ウィンドウのキーの出来事を渡す） */
  key(ev: KeyboardEvent): void {
    if (ev.key !== 'Control' || this.name === null) return;
    this.ctrl = ev.type === 'keydown';
    this.keyNewer = true;
  }

  /** 落としたとき、コピーか（Ctrl）。最後の dragover のあとに Ctrl を押した・離したなら、その状態。そうでなければ、落とした出来事の Ctrl */
  copyOnDrop(ev: { ctrlKey: boolean }): boolean {
    return this.keyNewer ? this.ctrl : ev.ctrlKey;
  }

  hide(): void {
    this.fixed = '';
    this.name = null;
    this.keyNewer = false;
    this.touch = false;
  }
}

export const dropHint = new DropHintState();

/**
 * Compute touch drop-hint position centered above the finger and clamped inside the viewport.
 */
export function clampTouchHintPos(
  x: number,
  y: number,
  hintW: number,
  hintH: number,
  viewW: number,
  viewH: number,
  gap = 48,
  margin = 8,
): { left: number; top: number } {
  const maxLeft = Math.max(margin, viewW - hintW - margin);
  const maxTop = Math.max(margin, viewH - hintH - margin);
  const left = Math.min(Math.max(margin, x - hintW / 2), maxLeft);
  const top = Math.min(Math.max(margin, y - hintH - gap), maxTop);
  return { left, top };
}

/** A folder's name in hints and messages (the top is `root`). `shown` writes a one-segment path such as `\\host\share` as the place shows it */
export function dropName(path: string, root: string, shown?: (path: string) => string | null): string {
  if (path === '') return root;
  const i = path.lastIndexOf('/');
  return shownName(i < 0 ? (shown?.(path) ?? path) : path.slice(i + 1));
}
