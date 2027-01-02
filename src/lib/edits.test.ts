// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createEdits, type Unsent } from './edits.svelte';
import type { Call } from './fs/call';

const item = (extra: Partial<Unsent> = {}): Unsent => ({ id: 'c1', place: 'p', placeName: 'NAS', base: 'https://nas/', path: 'a.txt', name: 'a.txt', sending: false, code: null, message: null, done: 0, total: 0, ...extra });

function make(items: Unsent[]) {
  const calls: string[] = [];
  const call: Call = async <T>(cmd: string) => {
    calls.push(cmd);
    return (cmd === 'edits_status' ? { items, notices: [], found_old: false, quit: false } : undefined) as T;
  };
  return { edits: createEdits(call), calls };
}

describe('開いて編集したファイルの状態', () => {
  it('一覧の印は、場所とパスが同じものに出す', async () => {
    const { edits } = make([item(), item({ path: 'b.txt', sending: true }), item({ path: 'c.txt', sending: true, done: 1, total: 4 })]);
    await edits.refresh();
    expect([edits.mark('p', 'a.txt'), edits.mark('p', 'b.txt'), edits.mark('p', 'c.txt'), edits.mark('q', 'a.txt'), edits.mark('p', 'd.txt')]).toEqual(['未送信', '送信中', '送信中 25%', null, null]);
  });

  it('つながったときに送り直すのは、つながらずに送れなかったものだけ', async () => {
    const full = make([item({ code: 'no_space' }), item({ path: 'b.txt', sending: true })]);
    await full.edits.refresh();
    full.edits.connected('p');
    expect(full.calls).toEqual(['edits_status']);
    const off = make([item({ code: 'offline' })]);
    await off.edits.refresh();
    off.edits.connected('q');
    off.edits.connected('p');
    expect(off.calls).toEqual(['edits_status', 'edits_retry']);
  });
});
