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

describe('ExplorerView and the default view', () => {
  it('starts as details; a folder with no chosen view follows the default, also when it changes', () => {
    expect(setup().view.of('docs').view).toBe('details');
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

  it('stores no view when only the order changes: the folder still follows the default', () => {
    const { host, view } = setup('details');
    view.setSort('docs', 'size', 'desc');
    expect(host.saved).toEqual({ docs: { sortKey: 'size', sortOrder: 'desc' } });
    host.defaultView = 'grid';
    expect(view.of('docs')).toEqual({ view: 'grid', sortKey: 'size', sortOrder: 'desc' });
  });

  it('keeps a chosen view when its folder is sorted; subfolders keep following the folder that chose', () => {
    const { host, view } = setup('details');
    view.setView('docs', 'grid');
    view.setSort('docs', 'size', 'desc');
    view.setSort('docs/a', 'kind', 'asc');
    expect(host.saved).toEqual({
      docs: { view: 'grid', sortKey: 'size', sortOrder: 'desc' },
      'docs/a': { sortKey: 'kind', sortOrder: 'asc' },
    });
    expect(view.of('docs/a')).toEqual({ view: 'grid', sortKey: 'kind', sortOrder: 'asc' });
    view.setView('docs', 'details');
    expect(view.of('docs/a').view).toBe('details');
  });

  it('stores the current order together with a chosen view', () => {
    const { host, view } = setup('grid');
    view.setSort('', 'modified', 'desc');
    view.setView('', 'grid');
    expect(host.saved).toEqual({ '': { view: 'grid', sortKey: 'modified', sortOrder: 'desc' } });
  });

  it('drops a stored view it does not know and uses the default', () => {
    const { host, view } = setup('grid');
    host.saved = { docs: { view: 'hologram', sortKey: 'name', sortOrder: 'asc' } };
    expect(view.of('docs').view).toBe('grid');
  });
});
