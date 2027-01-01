// A file with an unknown extension (.ahk, .dat) is a candidate for the text viewer until its head is read and found binary

import type { Entry } from './types';

const MAX = 200;
const verdicts = new Map<string, 'text' | 'binary'>();

/** The key of one version of a file (a changed file is read again) */
export const verdictKey = (e: Pick<Entry, 'path' | 'modified' | 'size'>): string => `${e.path}:${e.modified}:${e.size}`;

export function noteVerdict(e: Pick<Entry, 'path' | 'modified' | 'size'>, verdict: 'text' | 'binary'): void {
  const key = verdictKey(e);
  verdicts.delete(key);
  verdicts.set(key, verdict);
  if (verdicts.size > MAX) {
    const oldest = verdicts.keys().next().value;
    if (oldest !== undefined) verdicts.delete(oldest);
  }
}

/** False also when the file has not been read yet */
export const isKnownBinary = (e: Pick<Entry, 'path' | 'modified' | 'size'>): boolean => verdicts.get(verdictKey(e)) === 'binary';
