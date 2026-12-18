//! fzf（v0.4x の `FuzzyMatchV2`、`--scheme=path`）の照合点と同じ計算式。ジャンプの順位の土台。
//!
//! 1 文字の一致 16 点。語頭・区切りの直後・大文字や数字の始まりに加点し、連続した一致にも加点する。間があくと減点（空き始め −3、続き −1）。
//! 最初の 1 文字の加点は 2 倍。いちばん点の高い並びを選ぶ。大文字小文字は区別しない。`\` は `/` と同じ区切りとして扱う。
//! 一致するかどうか（部分一致の足切り）は呼ぶ側が決める。ここは「当たったものの点」だけを返す（飛び飛びの文字でも点は付く）。

#![allow(clippy::needless_range_loop)]

const SCORE_MATCH: i32 = 16;
const SCORE_GAP_START: i32 = -3;
const SCORE_GAP_EXTENSION: i32 = -1;
const BONUS_BOUNDARY: i32 = SCORE_MATCH / 2;
const BONUS_NON_WORD: i32 = SCORE_MATCH / 2;
const BONUS_CAMEL123: i32 = BONUS_BOUNDARY + SCORE_GAP_EXTENSION;
const BONUS_CONSECUTIVE: i32 = -(SCORE_GAP_START + SCORE_GAP_EXTENSION);
const BONUS_FIRST_CHAR_MULTIPLIER: i32 = 2;
/// パスの方式では、空白の直後は通常の境界と同じ
const BONUS_BOUNDARY_WHITE: i32 = BONUS_BOUNDARY;
const BONUS_BOUNDARY_DELIMITER: i32 = BONUS_BOUNDARY + 1;

/// 文字の種類。並びの順が意味を持つ（`NonWord` より後は、語の中身になる文字）
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    White,
    NonWord,
    Delimiter,
    Lower,
    Upper,
    Letter,
    Number,
}

fn class_of(c: char) -> Class {
    if c.is_lowercase() {
        Class::Lower
    } else if c.is_uppercase() {
        Class::Upper
    } else if c.is_numeric() {
        Class::Number
    } else if c.is_alphabetic() {
        Class::Letter
    } else if c.is_whitespace() {
        Class::White
    } else if matches!(c, '/' | '\\' | ',' | ':' | ';' | '|') {
        Class::Delimiter
    } else {
        Class::NonWord
    }
}

fn bonus_for(prev: Class, cur: Class) -> i32 {
    if cur > Class::NonWord {
        match prev {
            Class::White => return BONUS_BOUNDARY_WHITE,
            Class::Delimiter => return BONUS_BOUNDARY_DELIMITER,
            Class::NonWord => return BONUS_BOUNDARY,
            _ => {}
        }
    }
    if (prev == Class::Lower && cur == Class::Upper) || (prev != Class::Number && cur == Class::Number) {
        return BONUS_CAMEL123;
    }
    match cur {
        Class::NonWord | Class::Delimiter => BONUS_NON_WORD,
        Class::White => BONUS_BOUNDARY_WHITE,
        _ => 0,
    }
}

/// 比べる前にそろえた 1 文字（小文字・`\` は `/`）
fn fold(c: char) -> char {
    if c == '\\' {
        '/'
    } else {
        c.to_lowercase().next().unwrap_or(c)
    }
}

/// 探される側の文字列（そろえた文字と、各位置の加点）
pub struct Text {
    chars: Vec<char>,
    bonus: Vec<i32>,
}

impl Text {
    pub fn new(s: &str) -> Self {
        let mut chars = Vec::with_capacity(s.len());
        let mut bonus = Vec::with_capacity(s.len());
        // 先頭は、区切りの直後として扱う
        let mut prev = Class::Delimiter;
        for c in s.chars() {
            let class = class_of(c);
            bonus.push(bonus_for(prev, class));
            chars.push(fold(c));
            prev = class;
        }
        Self { chars, bonus }
    }
}

/// 探す語（そろえた文字）
pub fn pattern(word: &str) -> Vec<char> {
    word.chars().map(fold).collect()
}

/// `pat` が `text` に（飛び飛びでも）順に含まれるとき、その点。含まれなければ `None`。語が空なら 0
pub fn score(text: &Text, pat: &[char]) -> Option<i32> {
    let m = pat.len();
    if m == 0 {
        return Some(0);
    }
    let t = &text.chars;
    let min_idx = t.iter().position(|&c| c == pat[0])?;
    let max_idx = t.iter().rposition(|&c| c == pat[m - 1])?;
    if max_idx < min_idx || max_idx - min_idx + 1 < m {
        return None;
    }
    // 各文字が最初に当たる位置（窓の先頭からの距離）
    let mut first = vec![0usize; m];
    let mut p = 0;
    for (off, &c) in t[min_idx..=max_idx].iter().enumerate() {
        if c == pat[p] {
            first[p] = off;
            p += 1;
            if p == m {
                break;
            }
        }
    }
    if p < m {
        return None;
    }
    let w = max_idx - min_idx + 1;
    let bonus = &text.bonus[min_idx..=max_idx];
    let win = &t[min_idx..=max_idx];
    // h: その位置の文字で終わる、いちばん高い点 / c: そこで続いている連続の長さ
    let mut h = vec![0i32; m * w];
    let mut c = vec![0i32; m * w];
    let mut best = 0i32;

    let mut prev_h = 0i32;
    let mut in_gap = false;
    for off in 0..w {
        if win[off] == pat[0] {
            let s = SCORE_MATCH + bonus[off] * BONUS_FIRST_CHAR_MULTIPLIER;
            h[off] = s;
            c[off] = 1;
            if m == 1 && s > best {
                best = s;
            }
            in_gap = false;
        } else {
            h[off] = (prev_h + if in_gap { SCORE_GAP_EXTENSION } else { SCORE_GAP_START }).max(0);
            in_gap = true;
        }
        prev_h = h[off];
    }

    for j in 1..m {
        let row = j * w;
        let up = (j - 1) * w;
        let start = first[j];
        let mut in_gap = false;
        for off in start..w {
            let left = if off == start { 0 } else { h[row + off - 1] };
            let s2 = left + if in_gap { SCORE_GAP_EXTENSION } else { SCORE_GAP_START };
            let mut s1 = 0;
            let mut consecutive = 0;
            if win[off] == pat[j] {
                s1 = h[up + off - 1] + SCORE_MATCH;
                let mut b = bonus[off];
                consecutive = c[up + off - 1] + 1;
                if consecutive > 1 {
                    let fb = bonus[off + 1 - consecutive as usize];
                    if b >= BONUS_BOUNDARY && b > fb {
                        // 語頭から新しく数える
                        consecutive = 1;
                    } else {
                        b = b.max(BONUS_CONSECUTIVE).max(fb);
                    }
                }
                if s1 + b < s2 {
                    s1 += bonus[off];
                    consecutive = 0;
                } else {
                    s1 += b;
                }
            }
            c[row + off] = consecutive;
            in_gap = s1 < s2;
            let s = s1.max(s2).max(0);
            if j == m - 1 && s > best {
                best = s;
            }
            h[row + off] = s;
        }
    }
    Some(best)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sc(text: &str, pat: &str) -> Option<i32> {
        score(&Text::new(text), &pattern(pat))
    }

    #[test]
    fn 完全一致の点は_16点ずつと_語頭と連続の加点() {
        // 先頭は区切りの直後（9）。最初の文字は 2 倍で 16+18、続く文字は 16+9（連続は、連続の先頭の加点を引き継ぐ）
        assert_eq!(sc("abc", "abc"), Some(84));
        assert_eq!(sc("a", "a"), Some(34));
        assert_eq!(sc("ABC", "abc"), Some(84));
    }

    #[test]
    fn 含まれなければ_none_語が空なら_0() {
        assert_eq!(sc("abc", "abd"), None);
        assert_eq!(sc("abc", "cba"), None);
        assert_eq!(sc("ab", "abc"), None);
        assert_eq!(sc("abc", ""), Some(0));
    }

    #[test]
    fn 区切りの直後は_中ほどより高い() {
        assert!(sc("a-b", "b").unwrap() > sc("ab", "b").unwrap());
        assert!(sc("x/docs", "docs").unwrap() > sc("xdocs", "docs").unwrap());
        // `\` は `/` と同じ
        assert_eq!(sc("x\\docs", "x/docs"), sc("x/docs", "x/docs"));
    }

    #[test]
    fn 連続は_飛び飛びより高い() {
        assert!(sc("foo", "fo").unwrap() > sc("f-o", "fo").unwrap());
        assert!(sc("f-o", "fo").unwrap() > sc("f---o", "fo").unwrap());
    }

    #[test]
    fn 大文字の始まりと数字にも加点() {
        assert!(sc("fooBar", "b").unwrap() > sc("foobar", "b").unwrap());
        assert!(sc("foo1", "1").unwrap() > sc("fool", "l").unwrap());
    }

    #[test]
    fn 日本語や大文字小文字でも働く() {
        assert_eq!(sc("ドキュメント", "ドキュ"), Some(84));
        assert!(sc("書類/ドキュメント", "ドキュ").is_some());
        assert_eq!(sc("Docs", "docs"), sc("docs", "docs"));
    }
}
