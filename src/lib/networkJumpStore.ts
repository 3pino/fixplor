import { tauriCall, type Call } from './fs/call';
import type { NetworkJumpStore } from './networkJumpIndex';

/** The Rust side holds and saves what the network jump index read (`netindex.rs`): it outlives the window and the app */
export function createNetworkJumpStore(call: Call = tauriCall): NetworkJumpStore {
  // One after the other: a drop must never be overtaken by an earlier write of the same place
  let last: Promise<unknown> = Promise.resolve();
  return {
    load: async () => (await call<Record<string, unknown> | null>('network_index_load')) ?? {},
    put(id, place) {
      last = last.then(() => call('network_index_put', { id, place })).catch(() => {});
    },
  };
}
