import { parentOf } from '../path';
import type { DirIndexLike, DirState } from '../types';

export class ExplorerNav {
  dir = $state('');
  /** The file to select once the listing is there. Also used when the same folder is opened again. */
  selectFile = $state<string | null>(null);
  /** 前に開いていたフォルダ（古い順）。「戻る」で 1 つずつ戻る（ブラウザの戻ると同じ） */
  history = $state.raw<string[]>([]);
  /** 「戻る」で戻る前に開いていたフォルダ（新しい順に、後ろへ積む）。「進む」で 1 つずつ戻る。他のフォルダを開くと捨てる */
  future = $state.raw<string[]>([]);

  constructor(private readonly index: DirIndexLike) {}

  open(dir: string): void {
    if (dir !== this.dir) {
      this.history = [...this.history, this.dir];
      this.future = [];
    }
    this.dir = dir;
    this.index.ensure(dir);
  }

  back(): boolean {
    const prev = this.history.at(-1);
    if (prev === undefined) return false;
    this.history = this.history.slice(0, -1);
    this.future = [...this.future, this.dir];
    this.dir = prev;
    this.index.ensure(prev);
    return true;
  }

  forward(): boolean {
    const next = this.future.at(-1);
    if (next === undefined) return false;
    this.future = this.future.slice(0, -1);
    this.history = [...this.history, this.dir];
    this.dir = next;
    this.index.ensure(next);
    return true;
  }

  forgetHistory(): void {
    this.history = [];
    this.future = [];
  }

  /** いちばん上なら false */
  up(): boolean {
    if (this.dir === '') return false;
    this.open(parentOf(this.dir));
    return true;
  }

  get state(): DirState | undefined {
    return this.index.state(this.dir);
  }

  /** 再読み込みを頼まれた回数（フォルダのサイズのキャッシュを捨てる合図に使う） */
  reloads = $state(0);

  /** `keepSizes` のときは、数えたフォルダのサイズを捨てない */
  reload(keepSizes = false): void {
    if (!keepSizes) this.reloads++;
    this.index.invalidate(this.dir);
    this.index.ensure(this.dir);
  }

  reset(): void {
    this.selectFile = null;
    this.dir = '';
    this.history = [];
    this.future = [];
  }
}
