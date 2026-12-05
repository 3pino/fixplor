// localStorage の規則を止める（このアプリのソースだけを読む。試験は除く。走査は土台の testing/localKeysScan）。
// 1. 直接の localStorage / sessionStorage は使わない（土台の @3pino/app-kit-web/core/storage を通す）。
// 2. 使う fixplor.* のキーは、すべて localKeys.ts に登録してある。
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { directStorageUses, duplicateKeys, readSourceFiles, unregisteredKeys, usedKeys } from '@3pino/app-kit-web/testing/localKeysScan';
import { LOCAL_KEYS, registeredKey } from './localKeys';

const FILES = readSourceFiles(join(dirname(fileURLToPath(import.meta.url)), '..'));

describe('localStorage の使い方', () => {
  it('走査は本体のソースを読めている（空振りで通らないように）', () => {
    expect(FILES.some((f) => f.rel === 'lib/settings.svelte.ts')).toBe(true);
    expect(FILES.length).toBeGreaterThan(10);
  });

  it('直接の localStorage・sessionStorage のコードは無い（土台のストレージを通す）', () => {
    expect(directStorageUses(FILES)).toEqual([]);
  });

  it('コードにある fixplor.* のキーは、すべて登録してある（接頭辞は fixplor.）', () => {
    expect(usedKeys(FILES, 'fixplor.').length).toBeGreaterThan(0);
    expect(unregisteredKeys(FILES, 'fixplor.', LOCAL_KEYS)).toEqual([]);
    for (const rule of LOCAL_KEYS) expect(rule.key.startsWith('fixplor.')).toBe(true);
  });

  it('登録に、同じキーが二度入っていない', () => {
    expect(duplicateKeys(LOCAL_KEYS)).toEqual([]);
  });

  it('登録に無いキーは当たらない', () => {
    expect(registeredKey('fixplor.dirs')?.owner).toContain('settings');
    expect(registeredKey('fixplor.other')).toBeUndefined();
    expect(registeredKey('other.dirs')).toBeUndefined();
  });
});
