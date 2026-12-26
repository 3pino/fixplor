import { describe, expect, it } from 'vitest';
import { isEscaped, nameFor, shownBase, shownName, typedRealPath } from './names';
import readings from './test-support/name-readings.json';

const raw = (bytes: number[], tail = ''): string => bytes.map((b) => String.fromCodePoint(b < 0x80 ? b : 0x10fe00 + b)).join('') + tail;
const SJIS = raw([0x83, 0x65, 0x83, 0x58, 0x83, 0x67]);
const EUC = raw([0xa5, 0xc6, 0xa5, 0xb9, 0xa5, 0xc8]);

describe('nameFor', () => {
  it('書ける場所では元の名前のまま。書けない場所では読める名前', () => {
    const surrogate = `a${String.fromCodePoint(0x10e800)}`;
    expect([nameFor('bytes', SJIS), nameFor('utf16', SJIS), nameFor('text', SJIS)]).toEqual([SJIS, 'テスト', 'テスト']);
    expect([nameFor('bytes', surrogate), nameFor('utf16', surrogate), nameFor('text', surrogate)]).toEqual(['a\uFFFD', surrogate, 'a\uFFFD']);
    for (const form of ['bytes', 'utf16', 'text'] as const) expect(nameFor(form, '日本.txt')).toBe('日本.txt');
  });

  it('Windows・SMB の名前に使えない文字は `_` にする。他の場所ではそのまま', () => {
    const name = 'a\\..\\b:c*?"<>|\u0001';
    expect([nameFor('utf16', name), nameFor('bytes', name), nameFor('text', name)]).toEqual(['a_.._b_c_______', name, name]);
  });
});

describe('shownName', () => {
  it('Rust（`fs/name.rs` の `shown`）と同じ読みになる', () => {
    for (const [hex, text] of readings as [string, string][]) expect(shownName(raw(hex.match(/../g)!.map((h) => parseInt(h, 16)))), hex).toBe(text);
  });

  it('UTF-8 の名前は、何も変えない', () => {
    for (const name of ['a.txt', 'テスト/a\\b', '\uFFFD', '%83e', '\uF8FF', '😀', '']) {
      expect(shownName(name)).toBe(name);
      expect(isEscaped(name)).toBe(false);
    }
  });

  it('Shift_JIS と EUC-JP を、段ごとに読む', () => {
    expect(shownName(`${SJIS}/${EUC}/日本/${SJIS}.txt`)).toBe('テスト/テスト/日本/テスト.txt');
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
    for (const [text, bytes] of cases) expect(shownName(raw(bytes, '.csv'))).toBe(`${text}.csv`);
  });

  it('濁点と同じバイトを持つ EUC-JP の漢字は、漢字に読む', () => {
    const cases: [string, number[]][] = [
      ['図面', [0xbf, 0xde, 0xcc, 0xcc]],
      ['地図', [0xc3, 0xcf, 0xbf, 0xde]],
      ['資料', [0xbb, 0xf1, 0xce, 0xc1]],
    ];
    for (const [text, bytes] of cases) expect(shownName(raw(bytes, '.txt'))).toBe(`${text}.txt`);
  });

  it('読めない名前は、置き換えた文字にする', () => {
    expect(shownName(raw([0x61, 0xff, 0xfe]))).toBe('a\uFFFD\uFFFD');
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
