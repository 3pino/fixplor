import { SvelteSet } from 'svelte/reactivity';

/**
 * 一覧の複数選択。
 * - タッチ（Android など）: 長押し・メニューで選択モードに入る。0 件になると選択モードを終える。
 * - PC（Windows・Linux の Tauri。desktop）: 選択の操作は常に効いている（行を押すと選ぶ・外す）。0 件でも終わらない。
 *   0 件のときは通常の一覧（印・件数の表示なし）。項目の選択・フォルダ移動・空きスペースを押すことで選択は解除されるが、操作は残る。
 * 中身はパス（項目の種類は一覧から引く）。
 */
export class ExplorerSelection {
  /** PC の操作（常に効く選択） */
  desktop = $state(false);
  /** 選択モード（タッチの長押し・すべて選ぶで入る。PC でも入るが、0 件で終わらない） */
  private mode = $state(false);
  private set = new SvelteSet<string>();

  /** 行を押すと選ぶ・外す（効いている）。PC は常に true。タッチは選択モードの間だけ */
  get active(): boolean {
    return this.desktop || this.mode;
  }

  /** 選んだ印や「N 件選択中」を出すか。PC は 1 件以上選んだときだけ（0 件は通常の一覧） */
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

  /** 選ぶ・選ばないを切り替える。タッチでは最後の 1 件を外したら（0 件になったら）選択モードを終える（PC は続く） */
  toggle(path: string): void {
    if (this.set.has(path)) this.set.delete(path);
    else this.set.add(path);
    if (this.set.size === 0 && !this.desktop) this.mode = false;
  }

  selectAll(paths: readonly string[]): void {
    this.mode = true;
    for (const p of paths) this.set.add(p);
  }

  /** 選択を、与えた項目だけに置き換える（ドラッグでの範囲選択）。1 件以上なら選択モードに入る */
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

