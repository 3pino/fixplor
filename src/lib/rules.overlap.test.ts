import { describe, expect, it } from 'vitest';
import { type AppearanceRule, type RuleHome, type RuleTarget, defaultRules, matchesRule } from './rules';

// 同じ拡張子・同じ名前を 2 つの初めのルールに持たせると、設定の一覧で重なって見え、下のルールは効かない。

/** 正規表現に合う名前の例（初めのルールで使う書き方だけを読む）。選びは全部、文字の組は 1 字ずつ。`^`・`$` が無い側には x を足す */
function examplesOf(source: string): string[] {
  const START = '\u0000';
  const END = '\u0001';
  let i = 0;
  const unknown = (): never => {
    throw new Error(`この試験が読めない書き方: ${source}`);
  };
  const escaped = (): string[] => {
    const c = source[i++];
    // `\1` は、名前のフォルダの `__名前__` の後ろ
    return c === 'd' ? ['1'] : c === 'w' ? ['x'] : c === '1' ? ['', '__'] : [c];
  };
  const atom = (): string[] => {
    const c = source[i++];
    if (c === '^') return [START];
    if (c === '$') return [END];
    if (c === '.') return ['x'];
    if (c === '\\') return escaped();
    if (c === '(') {
      if (source.startsWith('?:', i)) i += 2;
      else if (source[i] === '?') unknown();
      const inner = alternation();
      i++;
      return inner;
    }
    if (c === '[') {
      if (source[i] === '^') unknown();
      const chars: string[] = [];
      while (source[i] !== ']') chars.push(...(source[i] === '\\' ? (i++, escaped()) : [source[i++]]));
      i++;
      return chars;
    }
    return c === '{' ? unknown() : [c];
  };
  const sequence = (): string[] => {
    let out = [''];
    while (i < source.length && source[i] !== '|' && source[i] !== ')') {
      let part = atom();
      if (source[i] === '?') {
        i++;
        part = ['', ...part];
      } else if (source[i] === '*') {
        i++;
        part = ['', ...part.slice(0, 1)];
      } else if (source[i] === '+') {
        i++;
        part = part.slice(0, 1);
      }
      out = out.flatMap((head) => part.map((tail) => head + tail));
    }
    return out;
  };
  const alternation = (): string[] => {
    const out = sequence();
    while (source[i] === '|') {
      i++;
      out.push(...sequence());
    }
    return out;
  };
  return alternation().map((s) => `${s.startsWith(START) ? '' : 'x'}${s}${s.endsWith(END) ? '' : 'x'}`.replaceAll(START, '').replaceAll(END, ''));
}

/** どの項目にも当たる、まとめのルール。重なるのが役目なので、調べない */
const CATCH_ALL = new Set(['default-file', 'default-folder', 'default-hidden', 'default-link-broken', 'default-link-dir', 'default-link-file']);

const target = (name: string, kind: 'file' | 'dir', path = `x/${name}`): RuleTarget => ({ name, kind, path });
/** 例はホームの直下に置く（利用者のフォルダのルールも当てる） */
const HOME: RuleHome = { dir: 'x', userDirs: [] };
const isDirRule = (r: AppearanceRule): boolean => r.conditions.some((c) => c.field === 'kind' && c.value === 'dir');

function samplesOf(rule: AppearanceRule): RuleTarget[] {
  const c = rule.conditions.find((x) => (x.field === 'basename' || x.field === 'stem' || x.field === 'ext') && !x.not);
  if (!c) return [];
  const words =
    c.op === 'regex'
      ? examplesOf(c.value)
      : c.op === 'is'
        ? [c.value]
        : c.op === 'startsWith'
          ? ['', 'x', 'ts', 'js'].map((tail) => c.value + tail)
          : [`x${c.value}`];
  const names = c.field === 'ext' ? words.map((w) => `x.${w}`) : words;
  // フォルダには拡張子が無い。`kind` の条件が無いルールは、ファイルとフォルダの両方の例を作る
  const kinds = isDirRule(rule) ? (['dir'] as const) : c.field === 'ext' || rule.conditions.some((x) => x.field === 'kind') ? (['file'] as const) : (['file', 'dir'] as const);
  return names.flatMap((name) => kinds.map((kind) => target(name, kind)));
}

const rules = defaultRules();
/** 当たるルール（上が先。他に譲るルールは除く）。フォルダは、フォルダの条件があるルールだけ見る（他は、「フォルダ」のルールに隠れる） */
const hitsOf = (item: RuleTarget): string[] => {
  const hits = rules.filter((r) => !CATCH_ALL.has(r.id) && (item.kind === 'file' || isDirRule(r)) && matchesRule(item, r, HOME));
  return hits.filter((r) => !r.givesWayTo?.some((id) => hits.some((h) => h.id === id))).map((r) => r.id.replace('default-', ''));
};
const extOf = (name: string): string => (name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
/** その拡張子を持つルール: 他の条件に当たらない名前（zz.拡張子）にも当たるもの */
const holdersOf = (ext: string): string[] => (ext === '' ? [] : hitsOf(target(`zz.${ext}`, 'file')));

// `.github/workflows` は場所で決めるので、名前からは作れない
const samples = [...rules.filter((r) => !CATCH_ALL.has(r.id)).flatMap(samplesOf), target('workflows', 'dir', 'r/.github/workflows')];

describe('初めのルールの重なり', () => {
  it('名前の例は、作った元のルールに当たる（`__名前__` の後ろを持つルールは、例の一部）', () => {
    for (const r of rules.filter((x) => !CATCH_ALL.has(x.id))) {
      const made = samplesOf(r);
      if (made.length === 0) continue;
      const missed = made.filter((item) => !matchesRule(item, r, HOME)).map((item) => item.name);
      if (r.conditions.some((c) => c.value.includes('\\1'))) expect(missed.length, r.id).toBeLessThan(made.length);
      else expect(missed, r.id).toEqual([]);
    }
  });

  it('同じ拡張子を持つルールは、1 つだけ', () => {
    const exts = new Set(samples.filter((s) => s.kind === 'file').map((s) => extOf(s.name)));
    const shared = [...exts].map((ext) => [ext, holdersOf(ext)] as const).filter(([, holders]) => holders.length > 1);
    expect(Object.fromEntries(shared)).toEqual({});
  });

  it('名前で決めるルールが重なるのは、理由のあるものだけ。どれも、拡張子で決めるルールより上にある', () => {
    const shared = new Map<string, Set<string>>();
    const hidden: string[] = [];
    for (const item of samples) {
      const hits = hitsOf(item);
      const holders = item.kind === 'file' ? holdersOf(extOf(item.name)) : [];
      const named = hits.filter((id) => !holders.includes(id));
      if (named.length > 0 && hits.slice(0, named.length).join() !== named.join()) hidden.push(`${item.name}: ${hits.join(' > ')}`);
      if (named.length > 1) {
        const key = `${item.kind} ${named.join(' > ')}`;
        shared.set(key, (shared.get(key) ?? new Set()).add(item.name));
      }
    }
    expect(hidden).toEqual([]);
    // CLAUDE.md は、AI の指示のルールにもあるが、Claude が先
    expect(Object.fromEntries([...shared].map(([key, names]) => [key, [...names]]))).toEqual({ 'file claude > agents': ['CLAUDE.md'] });
  });
});
