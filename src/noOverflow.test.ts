import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findScrollOverflows } from '@3pino/app-kit-web/testing/overflowScan';

const SRC = dirname(fileURLToPath(import.meta.url));

// Scrollable regions use @3pino/design-system's .scroll / .scroll-x classes instead of custom overflow declarations.
describe('No custom scrollable overflow in components', () => {
  it('has no overflow(-[xy]): auto|scroll in src', () => {
    expect(findScrollOverflows(SRC)).toEqual([]);
  });
});
