import { beforeEach, describe, expect, it } from 'vitest';
import type { ExplorerApi } from './types';
import { claimOwnDrag, getOwnDrag, registerOwnDrag, resetOwnDrags } from './ownDrag';

const fakeApi = {} as ExplorerApi;
const fakeSource = { api: fakeApi, urls: {} as never, index: {} as never, trash: false };

describe('ownDrag single-shot claim', () => {
  beforeEach(() => resetOwnDrags());

  it('allows claiming an own drag at most once', () => {
    const id = registerOwnDrag({
      api: fakeApi,
      scopeKey: 'local',
      label: 'PC',
      items: [{ path: 'a.txt', kind: 'file' }],
      source: fakeSource,
    });
    expect(getOwnDrag(id)?.items).toEqual([{ path: 'a.txt', kind: 'file' }]);

    const first = claimOwnDrag(id);
    expect(first?.dragId).toBe(id);
    expect(claimOwnDrag(id)).toBeNull();
    expect(getOwnDrag(id)).toBeNull();
  });

  it('prunes expired drags on next registration', () => {
    const oldId = registerOwnDrag(
      { api: fakeApi, scopeKey: 'local', label: 'PC', items: [{ path: 'old.txt', kind: 'file' }], source: fakeSource },
      1_000,
    );
    const newId = registerOwnDrag(
      { api: fakeApi, scopeKey: 'local', label: 'PC', items: [{ path: 'new.txt', kind: 'file' }], source: fakeSource },
      1_000 + 5 * 60 * 1000,
    );
    expect(getOwnDrag(oldId)).toBeNull();
    expect(getOwnDrag(newId)).not.toBeNull();
  });
});
