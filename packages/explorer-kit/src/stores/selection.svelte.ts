import { SvelteSet } from 'svelte/reactivity';

/** 中身はパス */
export class ExplorerSelection {
  desktop = $state(false);
  /** PC でも入るが、0 件で終わらない */
  private mode = $state(false);
  private set = new SvelteSet<string>();

  /** PC は常に true。タッチは選択モードの間だけ */
  get active(): boolean {
    return this.desktop || this.mode;
  }

  /** PC は 1 件以上選んだときだけ */
  get showing(): boolean {
    return this.set.size > 0 || (!this.desktop && this.mode);
  }

  get count(): number {
    return this.set.size;
  }

  has(path: string): boolean {
    return this.set.has(path);
  }

  paths(): string[] {
    return [...this.set];
  }

  start(path: string): void {
    this.mode = true;
    this.set.add(path);
  }

  enter(): void {
    this.mode = true;
  }

  /** タッチでは最後の 1 件を外すと選択モードを終える（PC は続く） */
  toggle(path: string): void {
    if (this.set.has(path)) this.set.delete(path);
    else this.set.add(path);
    if (this.set.size === 0 && !this.desktop) this.mode = false;
  }

  selectAll(paths: readonly string[]): void {
    this.mode = true;
    for (const p of paths) this.set.add(p);
  }

  /** 1 件以上なら選択モードに入る */
  replace(paths: Iterable<string>): void {
    this.set.clear();
    for (const p of paths) this.set.add(p);
    if (this.set.size > 0) this.mode = true;
    else if (!this.desktop) this.mode = false;
  }

  clear(): void {
    this.mode = false;
    this.set.clear();
  }
}

