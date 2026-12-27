import type { CrossSource } from './crossPlace';
import type { TransferItem } from './transfer';
import type { ExplorerApi } from './types';

export type ActiveOwnDrag = {
  dragId: string;
  api: ExplorerApi;
  scopeKey: string;
  /** 置き場所の印（同じ置き場所のタブどうしで共通のもの）。タブごとに api を作り直す置き場所でも、同じ場所と分かるようにする */
  place?: object;
  label: string;
  items: TransferItem[];
  source: CrossSource;
  createdAtMs: number;
  consumed: boolean;
};

const OWN_DRAG_TTL_MS = 5 * 60 * 1000;
const activeDrags = new Map<string, ActiveOwnDrag>();
let seq = 0;

function prune(nowMs: number): void {
  for (const [id, entry] of activeDrags) {
    if (entry.consumed || nowMs - entry.createdAtMs >= OWN_DRAG_TTL_MS) {
      activeDrags.delete(id);
    }
  }
}

/**
 * Register an Android outgoing drag initiated by this app so drops back into
 * the same process are handled as safe in-app moves (or cross-place copies)
 * instead of leaking to WebView as external HTML5 file drops.
 */
export function registerOwnDrag(
  data: Omit<ActiveOwnDrag, 'dragId' | 'createdAtMs' | 'consumed'>,
  nowMs = Date.now(),
): string {
  prune(nowMs);
  const dragId = `own-${++seq}-${nowMs.toString(36)}`;
  activeDrags.set(dragId, { ...data, dragId, createdAtMs: nowMs, consumed: false });
  return dragId;
}

export function getOwnDrag(dragId: string | undefined): ActiveOwnDrag | null {
  if (!dragId) return null;
  const entry = activeDrags.get(dragId);
  if (!entry || entry.consumed) return null;
  return entry;
}

/**
 * Atomically claim an own drag so duplicate drop events can never move items twice.
 */
export function claimOwnDrag(dragId: string): ActiveOwnDrag | null {
  const entry = activeDrags.get(dragId);
  if (!entry || entry.consumed) return null;
  entry.consumed = true;
  activeDrags.delete(dragId);
  return entry;
}

export function clearOwnDrag(dragId: string | undefined): void {
  if (!dragId) return;
  activeDrags.delete(dragId);
}

/** Test helper to reset active drag state. */
export function resetOwnDrags(): void {
  activeDrags.clear();
  seq = 0;
}
