import { describe, expect, it } from 'vitest';
import { isKnownBinary, noteVerdict } from './textVerdict';

const file = (path: string, modified = 1, size = 10) => ({ path, modified, size });

describe('text verdicts', () => {
  it('knows a file the pane found binary, and nothing about the others', () => {
    noteVerdict(file('a.dat'), 'binary');
    noteVerdict(file('b.ahk'), 'text');
    expect(isKnownBinary(file('a.dat'))).toBe(true);
    expect(isKnownBinary(file('b.ahk'))).toBe(false);
    expect(isKnownBinary(file('never-read.xyz'))).toBe(false);
  });

  it('forgets the verdict when the file changes', () => {
    noteVerdict(file('c.dat', 1, 10), 'binary');
    expect(isKnownBinary(file('c.dat', 2, 10))).toBe(false);
    expect(isKnownBinary(file('c.dat', 1, 11))).toBe(false);
  });
});
