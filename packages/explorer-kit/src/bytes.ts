import { limiter } from './placeOps';
import type { ByteProgress, ExplorerApi } from './types';

/** Bytes carried, and how many there are in all. Null until every item has been counted */
export type BytesTold = (done: number, total: number | null) => void;

/**
 * The bytes of one operation on several items, carried by one or more calls per item. Nothing is told before the first
 * byte: an operation that only renames has no bytes to show
 */
export class ByteTally {
  #done = 0;
  #keys = new Set<string>();
  #sizes = new Map<string, number>();

  constructor(private readonly tell: BytesTold) {}

  /** An item that will be carried. Name them all before the first byte */
  item(key: string): void {
    this.#keys.add(key);
  }

  size(key: string, bytes: number): void {
    this.#sizes.set(key, bytes);
    this.#report();
  }

  /** For one call. With `whole`, the call carries all of that item, so its total is the item's size */
  call(whole?: string): ByteProgress {
    let last = 0;
    return (done, total) => {
      // A call that starts over (a connection was made again) counts from the start again
      this.#done += done - last;
      last = done;
      if (whole !== undefined) this.#sizes.set(whole, total);
      this.#report();
    };
  }

  #report(): void {
    if (this.#done <= 0) return;
    let total: number | null = this.#keys.size > 0 ? 0 : null;
    for (const key of this.#keys) {
      const size = this.#sizes.get(key);
      if (size === undefined) {
        total = null;
        break;
      }
      total! += size;
    }
    this.tell(this.#done, total === null ? null : Math.max(total, this.#done));
  }
}

/** Counts of folders at the same time */
const COUNT_CONCURRENCY = 4;

/**
 * Sizes the items of `tally` at the side of carrying them. An item that cannot be sized (no answer, too large to count,
 * stopped) leaves the total unknown
 */
export async function countSizes(
  api: Pick<ExplorerApi, 'size' | 'stat'>,
  items: readonly { path: string; kind: 'file' | 'dir' }[],
  tally: ByteTally,
  signal: AbortSignal,
): Promise<void> {
  const limit = limiter(COUNT_CONCURRENCY);
  await Promise.all(
    items.map(({ path, kind }) =>
      limit(async () => {
        if (signal.aborted) return;
        try {
          const size = kind === 'dir' ? (await api.size(path, signal)).size : (await api.stat?.(path))?.size;
          if (size !== undefined && !signal.aborted) tally.size(path, size);
        } catch {
          // The total stays unknown, and the bytes carried are still shown
        }
      }),
    ),
  );
}
