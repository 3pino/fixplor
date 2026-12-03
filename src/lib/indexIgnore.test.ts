// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanIgnore, indexIgnore, parseIgnore } from './indexIgnore.svelte';

beforeEach(() => {
  localStorage.clear();
  indexIgnore.reload();
});

describe('入れないものの一覧', () => {
  it('整える: 前後の空白・空の行・# の行・重なりを捨てる', () => {
    expect(cleanIgnore([' node_modules ', '', '  ', '# メモ', '.*', 'node_modules'])).toEqual(['node_modules', '.*']);
  });

  it('保存の読み込み: 壊れたものと形が違うものは null（既定を使う）', () => {
    expect(parseIgnore(null)).toBeNull();
    expect(parseIgnore('{')).toBeNull();
    expect(parseIgnore('null')).toBeNull();
    expect(parseIgnore('[1]')).toBeNull();
    expect(parseIgnore('{"a":1}')).toBeNull();
    expect(parseIgnore('[]')).toEqual([]);
    expect(parseIgnore('["a"," b ","a"]')).toEqual(['a', 'b']);
  });

  it('保存と読み直し。null は既定に戻す。空の一覧は「何も除かない」として保存される', () => {
    expect(indexIgnore.custom).toBeNull();
    indexIgnore.set(['build-*', ' /srv/cache ']);
    expect(indexIgnore.custom).toEqual(['build-*', '/srv/cache']);
    indexIgnore.reload();
    expect(indexIgnore.custom).toEqual(['build-*', '/srv/cache']);
    indexIgnore.set([]);
    indexIgnore.reload();
    expect(indexIgnore.custom).toEqual([]);
    indexIgnore.set(null);
    indexIgnore.reload();
    expect(indexIgnore.custom).toBeNull();
  });
});
