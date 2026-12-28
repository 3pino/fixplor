import { describe, expect, it } from 'vitest';
import { cleanIgnore } from './indexIgnore';

describe('入れないものの一覧', () => {
  it('整える: 前後の空白・空の行・# の行・重なりを捨てる', () => {
    expect(cleanIgnore([' node_modules ', '', '  ', '# メモ', '.*', 'node_modules'])).toEqual(['node_modules', '.*']);
  });
});
