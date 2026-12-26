// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A stand-in for the Rust side of settings.jsonc: it keeps the file in memory and reports what it holds
const fake = vi.hoisted(() => {
  const state = { file: null as Record<string, unknown> | null, broken: false, revision: 0 };
  const calls: [string, Record<string, unknown> | undefined][] = [];
  const listeners: { change?: (value: unknown, payload: { revision: number }) => void; error?: (message: string) => void } = {};
  const out = { state, calls, listeners, parse: (_: string): unknown => null, invoke, report };
  function report(): void {
    listeners.change?.(structuredClone(state.file), { revision: ++state.revision });
  }
  async function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
    calls.push([cmd, args]);
    const broken = { code: 'invalid', message: 'JSONC syntax error' };
    switch (cmd) {
      case 'config_path': return '/home/me/.3pino-works/fixplor/settings.jsonc';
      case 'config_load':
        if (state.broken) throw broken;
        return state.file && { value: structuredClone(state.file), revision: ++state.revision };
      case 'config_create':
        if (!state.file && !state.broken) state.file = out.parse(args!.content as string) as Record<string, unknown>;
        return null;
      case 'config_update':
        if (state.broken) throw broken;
        if (!state.file) return false;
        Object.assign(state.file, structuredClone(args!.fields));
        report();
        return true;
      default: return null;
    }
  }
  return out;
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: fake.invoke }));
vi.mock('@3pino/app-kit-web/core/configFile', () => ({
  subscribeConfigFile: async (options: { onChange: (value: unknown, payload: { revision: number }) => void; onError: (message: string) => void }) => {
    fake.listeners.change = options.onChange;
    fake.listeners.error = options.onError;
    return () => {};
  },
}));

import { initConfigPersistence, reloadConfigFile, saveConfigFileNow, type ConfigHooks } from './configStore';
import { parseJsonc } from './jsonc';
import { bookmarks } from './bookmarks.svelte';
import { places } from './places.svelte';
import { settings } from './settings.svelte';

fake.parse = parseJsonc;

const updates = (): unknown[] => fake.calls.filter(([cmd]) => cmd === 'config_update').map(([, args]) => args!.fields);

let stop: (() => void) | undefined;
async function start(hooks?: ConfigHooks): Promise<void> {
  stop = await initConfigPersistence(hooks);
}

beforeEach(() => {
  localStorage.clear();
  settings.reload();
  bookmarks.reload();
  places.reload();
  fake.state.file = null;
  fake.state.broken = false;
  fake.calls.length = 0;
});
afterEach(async () => {
  await saveConfigFileNow();
  stop?.();
});

describe('settings.jsonc', () => {
  it('is created with every entry when there is none', async () => {
    settings.showHidden = true;
    await start();
    expect(fake.state.file).toMatchObject({ version: 1, showHidden: true, places: [], bookmarks: [] });
  });

  it('is applied at startup, and only changed entries are written', async () => {
    fake.state.file = { version: 1, showHidden: true, haptics: false, mine: 1 };
    await start();
    expect(settings.showHidden).toBe(true);
    expect(updates()).toEqual([]);
    settings.showHidden = false;
    await saveConfigFileNow();
    expect(updates()).toEqual([{ showHidden: false }]);
    expect(fake.state.file).toMatchObject({ showHidden: false, haptics: false, mine: 1 });
  });

  it('applies what another window or an edit by hand changed, and says what', async () => {
    fake.state.file = { version: 1, showHidden: false, places: [{ id: 'p', name: 'nas', url: 'https://nas.example/' }] };
    const onChanged = vi.fn();
    await start({ onChanged });
    onChanged.mockClear();
    fake.state.file.places = [];
    fake.state.file.showHidden = true;
    fake.report();
    expect(places.list).toEqual([]);
    expect(settings.showHidden).toBe(true);
    const [changed, before] = onChanged.mock.calls[0];
    expect([...changed].sort()).toEqual(['places', 'showHidden']);
    expect(before).toMatchObject({ showHidden: false, places: [{ id: 'p' }] });
    expect(updates()).toEqual([]);
  });

  it('keeps a change not written yet unless the file changed that entry', async () => {
    fake.state.file = { version: 1, showHidden: false, haptics: true };
    await start();
    settings.showHidden = true;
    settings.haptics = false;
    fake.state.file.haptics = true;
    // Another window changed something else: both changes stay
    fake.state.file.defaultView = 'grid';
    fake.report();
    expect(settings.showHidden).toBe(true);
    expect(settings.haptics).toBe(false);
    await saveConfigFileNow();
    expect(fake.state.file).toMatchObject({ showHidden: true, haptics: false, defaultView: 'grid' });

    settings.showHidden = false;
    // An edit of the same entry wins over the unsaved change
    fake.state.file.showHidden = 'x';
    fake.report();
    await saveConfigFileNow();
    expect(fake.state.file.showHidden).toBe('x');
  });

  it('saves nothing while the file is broken from the start, and takes the fixed file over those changes', async () => {
    fake.state.broken = true;
    const onError = vi.fn();
    await start({ onError });
    expect(onError).toHaveBeenCalledWith('JSONC syntax error');
    settings.showHidden = true;
    await saveConfigFileNow();
    expect(fake.state.file).toBeNull();

    // Fixed by hand. The file holds every entry, so it wins over what was not saved
    fake.state.broken = false;
    fake.state.file = { version: 1, showHidden: false, haptics: true };
    fake.report();
    expect(settings.showHidden).toBe(false);
    await saveConfigFileNow();
    expect(fake.state.file).toEqual({ version: 1, showHidden: false, haptics: true });
  });

  it('writes a change made while the file was broken when the fix leaves that entry as it was', async () => {
    fake.state.file = { version: 1, showHidden: false, haptics: true };
    await start();
    fake.state.broken = true;
    settings.showHidden = true;
    await saveConfigFileNow();
    expect(fake.state.file.showHidden).toBe(false);

    fake.state.broken = false;
    fake.state.file.haptics = false;
    fake.report();
    await saveConfigFileNow();
    expect(fake.state.file).toMatchObject({ showHidden: true, haptics: false });
    expect([settings.showHidden, settings.haptics]).toEqual([true, false]);
  });

  it('ignores a report older than what was read', async () => {
    fake.state.file = { version: 1, showHidden: true };
    await start();
    fake.listeners.change?.({ version: 1, showHidden: false }, { revision: 0 });
    expect(settings.showHidden).toBe(true);
  });

  it('reload takes the file over unsaved changes', async () => {
    fake.state.file = { version: 1, showHidden: false };
    await start();
    settings.showHidden = true;
    expect(await reloadConfigFile()).toBe(true);
    expect(settings.showHidden).toBe(false);
    await saveConfigFileNow();
    expect(updates()).toEqual([]);
  });
});
