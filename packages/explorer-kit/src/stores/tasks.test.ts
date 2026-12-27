import { describe, expect, it, vi } from 'vitest';
import { ExplorerTasks } from './tasks.svelte';

describe('作業の一覧', () => {
  it('件数で捨てない: 実行中の作業は全部残り、中止できる', () => {
    const tasks = new ExplorerTasks();
    const cancel = vi.fn();
    for (let i = 0; i < 50; i++) tasks.start(`作業 ${i}`, 0, cancel);
    expect(tasks.runningCount).toBe(50);
    tasks.interrupt();
    expect(cancel).toHaveBeenCalledTimes(50);
  });
});

describe('更新のための中断', () => {
  it('中止できる作業を中止して一覧に残し、次の作業を始めるまで closing', () => {
    const tasks = new ExplorerTasks();
    const cancel = vi.fn();
    const finished = vi.fn();
    tasks.start('済んだ作業', 0, finished).done();
    tasks.start('コピー', 2, cancel);
    tasks.start('削除', 2);
    expect(tasks.closing).toBe(false);
    tasks.interrupt();
    expect(cancel).toHaveBeenCalledOnce();
    expect(finished).not.toHaveBeenCalled();
    expect(tasks.list).toHaveLength(3);
    expect(tasks.closing).toBe(true);
    tasks.start('次の作業');
    expect(tasks.closing).toBe(false);
  });
});
