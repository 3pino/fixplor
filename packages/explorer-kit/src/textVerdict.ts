// What the preview pane found out about a file by reading its head: text or binary. A file with an unknown extension (.ahk, .dat)
// is a candidate for the text viewer; once the pane has read it and found binary, the list stops offering it.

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

/** Whether the pane has found the file to be binary (false when it has not read it yet) */
export const isKnownBinary = (e: Pick<Entry, 'path' | 'modified' | 'size'>): boolean => verdicts.get(verdictKey(e)) === 'binary';
