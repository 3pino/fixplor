import { parentOf } from '../path';
import { inheritedDirView, isViewChosen, markDetailsBelowGrid, parseDirViewMap, withDirView, type DirView, type DirViewMap, type SavedDirView, type ViewMode } from '../dirs';
import type { SortKey, SortOrder } from '../listing';
import type { ViewStore } from '../types';

// The view and sort order of the list, set per folder. The host decides where they are stored (ViewStore).
// A folder with nothing of its own follows the nearest folder above it.
// A host with a default view setting passes defaultView: a folder then follows it unless a view was chosen there
// or above (dirs.ts), and sorting never chooses a view. Without it, the stored view is the folder's view.
// When the stored value and the default view are reactive, of() read while rendering follows them.

export type { ViewMode, DirView };

export class ExplorerView {
  private memoRaw: unknown = undefined;
  private memo: DirViewMap = {};

  constructor(
    private readonly store: ViewStore,
    private readonly defaultView?: () => ViewMode,
  ) {}

  /** 保存されている表示（読むたびに検証する。同じ値なら作り直さない） */
  private get map(): DirViewMap {
    const raw = this.store.read();
    if (raw !== this.memoRaw) {
      this.memoRaw = raw;
      const map = parseDirViewMap(raw);
      this.memo = this.defaultView ? markDetailsBelowGrid(map, parentOf) : map;
    }
    return this.memo;
  }

  /** How this folder is listed (what it has not set comes from a folder above, else from the defaults) */
  of(dir: string): DirView {
    return inheritedDirView(this.map, dir, parentOf, this.defaultView?.());
  }

  setView(dir: string, view: ViewMode): void {
    this.put(dir, { ...this.of(dir), view, ...(this.defaultView && { viewChosen: true }) });
  }

  setSort(dir: string, sortKey: SortKey, sortOrder: SortOrder): void {
    const own = Object.hasOwn(this.map, dir) ? this.map[dir] : undefined;
    // With a default view, sorting keeps a chosen view. Without one, it stores the view shown now, which versions
    // that do not know the mark will use, marked as not chosen
    const kept = !this.defaultView ? this.of(dir) : own && isViewChosen(own) ? own : { ...this.of(dir), viewChosen: false };
    this.put(dir, { ...kept, sortKey, sortOrder });
  }

  /** 保存を消す（テスト用） */
  reset(): void {
    this.store.write({});
  }

  private put(dir: string, v: SavedDirView): void {
    // 変えたものを最後に置き、多すぎたら古いものから捨てる（dirs.ts）
    this.store.write(withDirView(this.map, dir, v));
  }
}
