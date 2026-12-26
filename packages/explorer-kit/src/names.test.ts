import { describe, expect, it } from 'vitest';
import { isEscaped, nameEncoding, shownBase, shownName, typedRealPath } from './names';

const raw = (bytes: number[], tail = ''): string => bytes.map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('') + tail;
const SJIS = raw([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
const EUC = raw([0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8]);

describe('shownName', () => {
  it('UTF-8 の名前は、何も変えない', () => {
    for (const name of ['a.txt', 'テスト/a\\b', '\uFFFD', '%83e', '\uF8FF', '😀', '']) {
      expect(shownName(name)).toBe(name);
      expect(isEscaped(name)).toBe(false);
      expect(nameEncoding(name)).toBeNull();
    }
  });

  it('Shift_JIS と EUC-JP を、段ごとに読む', () => {
    expect(shownName(`${SJIS}/${EUC}/日本/${SJIS}.txt`)).toBe('テスト/テスト/日本/テスト.txt');
    expect([nameEncoding(SJIS), nameEncoding(`x/${EUC}`)]).toEqual(['Shift_JIS', 'EUC-JP']);
    // 「表」は Shift_JIS で 95 5C（2 バイト目が `\`）
    expect(shownName(raw([0x95]) + String.fromCodePoint(0x10fe5c))).toBe('表');
  });

  it('Shift_JIS の半角カナは、EUC-JP の漢字にも読めるバイト列でも、カナに読む', () => {
    const cases: [string, number[]][] = [
      ['ﾃﾞｰﾀ', [0xc3, 0xde, 0xb0, 0xc0]],
      ['ﾒﾓ', [0xd2, 0xd3]],
      ['ﾌｧｲﾙ', [0xcc, 0xa7, 0xb2, 0xd9]],
      ['ﾚﾎﾟｰﾄ', [0xda, 0xce, 0xdf, 0xb0, 0xc4]],
    ];
    for (const [text, bytes] of cases) expect([shownName(raw(bytes, '.csv')), nameEncoding(raw(bytes, '.csv'))]).toEqual([`${text}.csv`, 'Shift_JIS']);
  });

  it('濁点と同じバイトを持つ EUC-JP の漢字は、漢字に読む', () => {
    const cases: [string, number[]][] = [
      ['図面', [0xbf, 0xde, 0xcc, 0xcc]],
      ['地図', [0xc3, 0xcf, 0xbf, 0xde]],
      ['資料', [0xbb, 0xf1, 0xce, 0xc1]],
    ];
    for (const [text, bytes] of cases) expect([shownName(raw(bytes, '.txt')), nameEncoding(raw(bytes, '.txt'))]).toEqual([`${text}.txt`, 'EUC-JP']);
  });

  it('読めない名前は、置き換えた文字にする', () => {
    expect(shownName(raw([0x61, 0xff, 0xfe]))).toBe('a\uFFFD\uFFFD');
    expect(nameEncoding(raw([0x61, 0xff]))).toBe('文字化け');
    // Windows の対になっていないサロゲート
    expect(shownName(`a${String.fromCodePoint(0x10e800)}`)).toBe('a\uFFFD');
    expect(shownBase(`${SJIS}/a${String.fromCodePoint(0x10e800)}`)).toBe('a\uFFFD');
  });

  it('パス欄に出した文字から、変えていないフォルダは元の名前に戻す', () => {
    const current = `home/${SJIS}/${EUC}`;
    expect(typedRealPath(shownName(current), current)).toBe(current);
    expect(typedRealPath('home/テスト/new', current)).toBe(`home/${SJIS}/new`);
    expect(typedRealPath('home/other/テスト', current)).toBe('home/other/テスト');
    expect(typedRealPath('home/テスト', 'home/テスト')).toBe('home/テスト');
  });
});
