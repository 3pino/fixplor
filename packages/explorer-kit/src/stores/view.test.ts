// What is stored per folder, and how it takes precedence over the host's default view.
import { describe, expect, it } from 'vitest';
import type { ViewMode } from '../dirs';
import { ExplorerView } from './view.svelte';

/** A fake store, and the host's default view (changed by the tests). Without one, the host passes none */
function setup(defaultView?: ViewMode) {
  const host = { saved: undefined as unknown, defaultView: defaultView ?? ('details' as ViewMode) };
  const store = { read: () => host.saved, write: (map: unknown) => void (host.saved = map) };
  const view = new ExplorerView(store, defaultView ? () => host.defaultView : undefined);
  return { host, view };
}

/**
 * As released versions (up to v0.1.77-beta.6) stored it: no mark, and a view in every entry,
 * also in folders where only the order had changed
 */
const releasedData = () => ({
  '': { view: 'details', sortKey: 'modified', sortOrder: 'desc' },
  photos: { view: 'grid', sortKey: 'name', sortOrder: 'asc' },
  'photos/raw': { view: 'details', sortKey: 'size', sortOrder: 'desc' },
  docs: { view: 'list', sortKey: 'kind', sortOrder: 'asc' },
});

describe('ExplorerView with a default view', () => {
  it('follows the default in folders with no chosen view, also when it changes', () => {
    const { host, view } = setup('grid');
    expect(view.of('docs').view).toBe('grid');
    host.defaultView = 'details';
    expect(view.of('docs').view).toBe('details');
    expect(host.saved).toBeUndefined();
  });

  it('keeps a chosen view, in its subfolders too, when the default changes', () => {
    const { host, view } = setup('grid');
    view.setView('docs', 'details');
    view.setView('pics', 'grid');
    host.defaultView = 'details';
    expect(view.of('docs/a').view).toBe('details');
    expect(view.of('pics').view).toBe('grid');
    expect(view.of('other').view).toBe('details');
    host.defaultView = 'grid';
    expect(view.of('docs').view).toBe('details');
    expect(view.of('other').view).toBe('grid');
  });

  it('chooses no view when only the order changes: the folder still follows the default', () => {
    const { host, view } = setup('details');
    view.setSort('docs', 'size', 'desc');
    expect(host.saved).toEqual({ docs: { view: 'details', viewChosen: false, sortKey: 'size', sortOrder: 'desc' } });
    host.defaultView = 'grid';
    expect(view.of('docs')).toEqual({ view: 'grid', sortKey: 'size', sortOrder: 'desc' });
  });

  it('stores the shown view with an order, for versions that do not know the mark', () => {
    const { host, view } = setup('details');
    const saved = () => host.saved as Record<string, unknown>;
    view.setView('pics', 'grid');
    view.setSort('pics/raw', 'size', 'desc');
    expect(saved()['pics/raw']).toEqual({ view: 'grid', viewChosen: false, sortKey: 'size', sortOrder: 'desc' });
    view.setView('pics', 'details');
    expect(view.of('pics/raw').view).toBe('details');
    view.setSort('pics/raw', 'size', 'asc');
    expect(saved()['pics/raw']).toEqual({ view: 'details', viewChosen: false, sortKey: 'size', sortOrder: 'asc' });
  });

  it('keeps a chosen view when its folder is sorted; subfolders keep following the folder that chose', () => {
    const { host, view } = setup('details');
    view.setView('docs', 'grid');
    view.setSort('docs', 'size', 'desc');
    view.setSort('docs/a', 'kind', 'asc');
    expect(host.saved).toEqual({
      docs: { view: 'grid', viewChosen: true, sortKey: 'size', sortOrder: 'desc' },
      'docs/a': { view: 'grid', viewChosen: false, sortKey: 'kind', sortOrder: 'asc' },
    });
    expect(view.of('docs/a')).toEqual({ view: 'grid', sortKey: 'kind', sortOrder: 'asc' });
    view.setView('docs', 'details');
    expect(view.of('docs/a').view).toBe('details');
  });

  it('stores the mark and the current order with a chosen view', () => {
    const { host, view } = setup('grid');
    view.setSort('', 'modified', 'desc');
    view.setView('', 'details');
    expect(host.saved).toEqual({ '': { view: 'details', viewChosen: true, sortKey: 'modified', sortOrder: 'desc' } });
  });

  it('drops a stored view it does not know and uses the default', () => {
    const { host, view } = setup('grid');
    host.saved = { docs: { view: 'hologram', viewChosen: true, sortKey: 'name', sortOrder: 'asc' } };
    expect(view.of('docs').view).toBe('grid');
  });
});

describe('data stored by released versions, with a default view', () => {
  it('takes "grid" and a "details" below it as choices, other "details" as none, and keeps every order', () => {
    const { host, view } = setup('grid');
    host.saved = releasedData();
    expect(view.of('')).toEqual({ view: 'grid', sortKey: 'modified', sortOrder: 'desc' });
    expect(view.of('music')).toEqual({ view: 'grid', sortKey: 'modified', sortOrder: 'desc' });
    // "list" is the old name of details
    expect(view.of('docs')).toEqual({ view: 'grid', sortKey: 'kind', sortOrder: 'asc' });
    expect(view.of('photos/raw')).toEqual({ view: 'details', sortKey: 'size', sortOrder: 'desc' });
    host.defaultView = 'details';
    expect(view.of('').view).toBe('details');
    expect(view.of('docs').view).toBe('details');
    expect(view.of('photos')).toEqual({ view: 'grid', sortKey: 'name', sortOrder: 'asc' });
    expect(view.of('photos/raw').view).toBe('details');
    expect(host.saved).toEqual(releasedData());
  });

  it('shows every folder as released versions did while the default is details', () => {
    const { host, view } = setup('details');
    const released = setup(); // without a default view, the data is read as released versions read it
    host.saved = releasedData();
    released.host.saved = releasedData();
    for (const dir of ['', 'music', 'docs', 'photos', 'photos/x', 'photos/raw', 'photos/raw/x']) expect(view.of(dir)).toEqual(released.view.of(dir));
  });

  it('keeps a released "details" below icons after the folder above is chosen again', () => {
    const { host, view } = setup('details');
    const entry = { sortKey: 'name', sortOrder: 'asc' };
    host.saved = { '': { view: 'grid', ...entry }, Downloads: { view: 'details', ...entry } };
    view.setView('', 'grid');
    expect(view.of('Downloads/a').view).toBe('details');
    expect((host.saved as Record<string, unknown>).Downloads).toEqual({ view: 'details', viewChosen: true, ...entry });
  });

  it('keeps a "details" chosen now, and sorting keeps the old choices as they are', () => {
    const { host, view } = setup('grid');
    host.saved = releasedData();
    view.setView('photos/raw', 'details');
    view.setSort('', 'name', 'asc');
    view.setSort('photos', 'created', 'desc');
    expect(view.of('photos/raw/old').view).toBe('details');
    expect(view.of('music')).toEqual({ view: 'grid', sortKey: 'name', sortOrder: 'asc' });
    host.defaultView = 'details';
    expect(view.of('photos')).toEqual({ view: 'grid', sortKey: 'created', sortOrder: 'desc' });
    expect(view.of('photos/raw').view).toBe('details');
  });

  it('writes entries that released versions can read: all have a view and an order', () => {
    const { host, view } = setup('grid');
    host.saved = releasedData();
    view.setView('a', 'details');
    view.setView('b', 'grid');
    view.setSort('c', 'size', 'desc');
    const entries = Object.values(host.saved as Record<string, Record<string, unknown>>);
    expect(entries).toHaveLength(7);
    for (const e of entries) {
      expect(['details', 'grid']).toContain(e.view);
      expect(e.sortKey).toBeTypeOf('string');
      expect(e.sortOrder).toBeTypeOf('string');
    }
  });
});

describe('ExplorerView without a default view (the Disnans plugin)', () => {
  it('reads stored data as released versions did: the nearest stored view is the view', () => {
    const { host, view } = setup();
    host.saved = releasedData();
    expect(view.of('photos/raw').view).toBe('details');
    expect(view.of('photos/x').view).toBe('grid');
    expect(view.of('music')).toEqual({ view: 'details', sortKey: 'modified', sortOrder: 'desc' });
  });

  it('writes as released versions did: the shown view with the order, and no mark', () => {
    const { host, view } = setup();
    view.setView('photos', 'grid');
    view.setSort('photos/new', 'size', 'desc');
    view.setView('docs', 'details');
    expect(host.saved).toEqual({
      photos: { view: 'grid', sortKey: 'name', sortOrder: 'asc' },
      'photos/new': { view: 'grid', sortKey: 'size', sortOrder: 'desc' },
      docs: { view: 'details', sortKey: 'name', sortOrder: 'asc' },
    });
  });
});
