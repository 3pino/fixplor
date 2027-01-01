import { UPDATE_FAILURE_KINDS, UPDATE_STAGES } from '@3pino/app-kit-web/updater';
import { expect, it } from 'vitest';
import diagnostics from '../../src-tauri/src/diagnostics.rs?raw';

const listed = (name: string) =>
  [...(new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`).exec(diagnostics)?.[1] ?? '').matchAll(/"([^"]*)"/g)].map((m) => m[1]);

// A word missing here would drop the line of that failure from the diagnostic log
it('the diagnostic log takes every word of a failed update', () => {
  expect(listed('UPDATE_STAGES')).toEqual([...UPDATE_STAGES]);
  expect(listed('UPDATE_KINDS')).toEqual([...UPDATE_FAILURE_KINDS]);
});
