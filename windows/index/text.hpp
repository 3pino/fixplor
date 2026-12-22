#pragma once
#include "base.hpp"

// Names are kept as UTF-8. Names that are not valid UTF-16 are left out, as in the app's own index.
namespace fx {

inline bool narrow(std::wstring_view s, std::string& out) {
    out.clear();
    if (s.empty()) return true;
    const int len = static_cast<int>(s.size());
    if (std::all_of(s.begin(), s.end(), [](wchar_t c) { return c < 128; })) {
        out.resize(s.size());
        std::transform(s.begin(), s.end(), out.begin(), [](wchar_t c) { return static_cast<char>(c); });
        return true;
    }
    const int need = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, s.data(), len, nullptr, 0, nullptr, nullptr);
    if (need <= 0) return false;
    out.resize(static_cast<size_t>(need));
    return WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, s.data(), len, out.data(), need, nullptr, nullptr) == need;
}

inline bool widen(std::string_view s, std::wstring& out) {
    out.clear();
    if (s.empty()) return true;
    const int len = static_cast<int>(s.size());
    const int need = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), len, nullptr, 0);
    if (need <= 0) return false;
    out.resize(static_cast<size_t>(need));
    return MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s.data(), len, out.data(), need) == need;
}

inline char lower_ascii(char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c; }
inline bool is_ascii(std::string_view s) {
    return std::all_of(s.begin(), s.end(), [](char c) { return static_cast<unsigned char>(c) < 128; });
}

inline std::string fold(std::string_view s) {
    std::string out(s);
    std::transform(out.begin(), out.end(), out.begin(), lower_ascii);
    if (is_ascii(s)) return out;
    std::wstring wide;
    if (!widen(s, wide)) return out;
    std::wstring low(wide.size() * 3, L'\0');
    const int n = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, wide.data(), static_cast<int>(wide.size()),
                                low.data(), static_cast<int>(low.size()), nullptr, nullptr, 0);
    if (n <= 0) return out;
    low.resize(static_cast<size_t>(n));
    std::string folded;
    return narrow(low, folded) ? folded : out;
}

// A stored name. `special` means lower-casing ASCII letters is not enough to fold it.
struct Name {
    std::string_view text;
    bool special = false;
};

inline bool folds_specially(std::string_view s) {
    if (is_ascii(s)) return false;
    std::string ascii(s);
    std::transform(ascii.begin(), ascii.end(), ascii.begin(), lower_ascii);
    return fold(s) != ascii;
}

// `folded` arguments must already be folded.
inline bool starts_ci(std::string_view text, std::string_view folded) {
    if (text.size() < folded.size()) return false;
    for (size_t i = 0; i < folded.size(); ++i) {
        if (lower_ascii(text[i]) != folded[i]) return false;
    }
    return true;
}

inline size_t find_ci(Name name, std::string_view folded) {
    if (name.special) return fold(name.text).find(folded);
    if (folded.empty()) return 0;
    if (name.text.size() < folded.size()) return std::string_view::npos;
    const size_t last = name.text.size() - folded.size();
    for (size_t i = 0; i <= last; ++i) {
        if (lower_ascii(name.text[i]) == folded[0] && starts_ci(name.text.substr(i), folded)) return i;
    }
    return std::string_view::npos;
}

inline bool prefix_ci(Name name, std::string_view folded) {
    return name.special ? fold(name.text).starts_with(folded) : starts_ci(name.text, folded);
}

inline bool suffix_ci(Name name, std::string_view folded) {
    if (name.special) return fold(name.text).ends_with(folded);
    return name.text.size() >= folded.size() && starts_ci(name.text.substr(name.text.size() - folded.size()), folded);
}

inline bool equal_ci(Name name, std::string_view folded) {
    return name.special ? fold(name.text) == folded : name.text.size() == folded.size() && starts_ci(name.text, folded);
}

// `*` (any run) and `?` (one character). Both sides are folded UTF-8.
inline bool glob(std::string_view pat, std::string_view text) {
    const auto inside = [](char c) { return (static_cast<unsigned char>(c) & 0xC0) == 0x80; };
    size_t p = 0, t = 0, back_p = std::string_view::npos, back_t = 0;
    while (t < text.size()) {
        if (p < pat.size() && pat[p] == '*') {
            back_p = p++;
            back_t = t;
        } else if (p < pat.size() && pat[p] == '?' && !inside(text[t])) {
            ++p;
            do ++t;
            while (t < text.size() && inside(text[t]));
        } else if (p < pat.size() && pat[p] != '?' && pat[p] == text[t]) {
            ++p;
            ++t;
        } else if (back_p != std::string_view::npos) {
            p = back_p + 1;
            t = ++back_t;
        } else {
            return false;
        }
    }
    while (p < pat.size() && pat[p] == '*') ++p;
    return p == pat.size();
}

inline std::vector<std::string> split(std::string_view s, char sep) {
    std::vector<std::string> out;
    for (;;) {
        const size_t at = s.find(sep);
        out.emplace_back(s.substr(0, at));
        if (at == std::string_view::npos) return out;
        s.remove_prefix(at + 1);
    }
}

// What the user keeps out of the index. Same rules as `Ignore` in src-tauri/src/fs/dirindex.rs:
// a pattern without a separator is a name; one with a separator is a path and covers everything below.
class IgnoreMatcher {
public:
    explicit IgnoreMatcher(const std::vector<std::string>& patterns) {
        for (std::string_view raw : patterns) {
            while (!raw.empty() && (raw.front() == ' ' || raw.front() == '\t')) raw.remove_prefix(1);
            while (!raw.empty() && (raw.back() == ' ' || raw.back() == '\t')) raw.remove_suffix(1);
            if (raw.empty() || raw.front() == '#') continue;
            std::string s = fold(raw);
            std::replace(s.begin(), s.end(), '/', '\\');
            if (s.find('\\') == std::string::npos) {
                names_.push_back(std::move(s));
                continue;
            }
            while (!s.empty() && s.back() == '\\') s.pop_back();
            paths_.push_back(split(s, '\\'));
        }
    }

    // `component(i)` is the i-th folded part of the path (0 = "c:"), `count` of them. The caller asks about
    // every ancestor first, so only path patterns of exactly this length can still apply.
    template <class Component>
    bool skips(std::string_view folded_name, size_t count, const Component& component) const {
        for (const auto& pat : names_) {
            if (count > 1 && glob(pat, folded_name)) return true;
        }
        for (const auto& path : paths_) {
            if (path.size() != count) continue;
            size_t i = count;
            while (i > 0 && glob(path[i - 1], component(i - 1))) --i;
            if (i == 0) return true;
        }
        return false;
    }

private:
    std::vector<std::string> names_;
    std::vector<std::vector<std::string>> paths_;
};

} // namespace fx
