#pragma once
#include "common.hpp"
#include <string_view>

namespace fx {

inline bool component(std::wstring_view s) {
    if (s.empty() || s.size() > 255 || s == L"." || s == L"..") return false;
    for (wchar_t c : s) {
        if (c < 32 || c == L'/' || c == L'\\' || c == L':' || c == L'*' ||
            c == L'?' || c == L'"' || c == L'<' || c == L'>' || c == L'|') {
            return false;
        }
    }
    return true;
}

inline wstring fold_lower(std::wstring_view input) {
    if (input.empty()) return {};
    bool ascii = true;
    for (wchar_t c : input) {
        if (c > 127) {
            ascii = false;
            break;
        }
    }
    if (ascii) {
        wstring out;
        out.reserve(input.size());
        for (wchar_t c : input) {
            if (c >= L'A' && c <= L'Z') out.push_back(static_cast<wchar_t>(c + 32));
            else out.push_back(c);
        }
        return out;
    }
    const int src_len = static_cast<int>(input.size());
    const int needed = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, input.data(), src_len, nullptr, 0, nullptr, nullptr, 0);
    if (needed <= 0) return wstring(input);
    wstring out(static_cast<size_t>(needed), L'\0');
    const int written = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, input.data(), src_len, out.data(), needed, nullptr, nullptr, 0);
    if (written <= 0) return wstring(input);
    out.resize(static_cast<size_t>(written));
    return out;
}

inline bool glob_match(std::wstring_view pat, std::wstring_view text) {
    size_t p = 0;
    size_t t = 0;
    bool has_back = false;
    size_t bp = 0;
    size_t bt = 0;
    while (t < text.size()) {
        if (p < pat.size() && pat[p] == L'*') {
            has_back = true;
            bp = p;
            bt = t;
            ++p;
        } else if (p < pat.size() && (pat[p] == L'?' || pat[p] == text[t])) {
            ++p;
            ++t;
        } else if (has_back) {
            p = bp + 1;
            t = bt + 1;
            bt = t;
        } else {
            return false;
        }
    }
    while (p < pat.size() && pat[p] == L'*') ++p;
    return p == pat.size();
}

// Mirrors src-tauri/src/fs/dirindex.rs Ignore semantics (case-insensitive on Windows).
class IgnoreMatcher {
public:
    explicit IgnoreMatcher(const std::vector<wstring>& patterns) {
        for (const auto& raw : patterns) {
            size_t start = 0;
            size_t end = raw.size();
            while (start < end && (raw[start] == L' ' || raw[start] == L'\t')) ++start;
            while (end > start && (raw[end - 1] == L' ' || raw[end - 1] == L'\t')) --end;
            if (start >= end || raw[start] == L'#') continue;
            wstring s = fold_lower(std::wstring_view(raw.data() + start, end - start));
            std::replace(s.begin(), s.end(), L'\\', L'/');
            if (s.find(L'/') != wstring::npos) {
                while (!s.empty() && s.back() == L'/') s.pop_back();
                std::vector<wstring> segs;
                size_t pos = 0;
                for (;;) {
                    const size_t slash = s.find(L'/', pos);
                    if (slash == wstring::npos) {
                        segs.push_back(s.substr(pos));
                        break;
                    }
                    segs.push_back(s.substr(pos, slash - pos));
                    pos = slash + 1;
                }
                paths_.push_back(std::move(segs));
            } else {
                names_.push_back(std::move(s));
            }
        }
    }

    bool empty() const { return names_.empty() && paths_.empty(); }

    // Checks whether an item with basename `name` and full path `full_path` (e.g. `C:\foo\bar`) is excluded.
    bool skips(std::wstring_view name, std::wstring_view full_path) const {
        if (names_.empty() && paths_.empty()) return false;
        const wstring folded_name = fold_lower(name);
        for (const auto& pat : names_) {
            if (glob_match(pat, folded_name)) return true;
        }
        if (paths_.empty()) return false;
        wstring folded_path = fold_lower(full_path);
        std::replace(folded_path.begin(), folded_path.end(), L'\\', L'/');
        std::vector<std::wstring_view> segs;
        size_t pos = 0;
        for (;;) {
            const size_t slash = folded_path.find(L'/', pos);
            if (slash == wstring::npos) {
                segs.push_back(std::wstring_view(folded_path.data() + pos, folded_path.size() - pos));
                break;
            }
            segs.push_back(std::wstring_view(folded_path.data() + pos, slash - pos));
            pos = slash + 1;
        }
        for (const auto& pat_segs : paths_) {
            if (segs.size() < pat_segs.size()) continue;
            bool all = true;
            for (size_t i = 0; i < pat_segs.size(); ++i) {
                if (!glob_match(pat_segs[i], segs[i])) {
                    all = false;
                    break;
                }
            }
            if (all) return true;
        }
        return false;
    }

private:
    std::vector<wstring> names_;
    std::vector<std::vector<wstring>> paths_;
};

struct RankKey {
    bool all_in_name = false;
    bool prefix_in_name = false;
    size_t name_len = 0;
    size_t depth = 0;
    size_t path_len = 0;

    bool better_than(const RankKey& o) const {
        if (all_in_name != o.all_in_name) return all_in_name;
        if (prefix_in_name != o.prefix_in_name) return prefix_in_name;
        if (name_len != o.name_len) return name_len < o.name_len;
        if (depth != o.depth) return depth < o.depth;
        return path_len < o.path_len;
    }
};

inline bool find_ci(std::wstring_view text, std::wstring_view word, int& pos_out) {
    if (text.empty() || word.empty()) {
        pos_out = -1;
        return false;
    }
    pos_out = FindStringOrdinal(FIND_FROMSTART, text.data(), static_cast<int>(text.size()),
                                word.data(), static_cast<int>(word.size()), TRUE);
    return pos_out >= 0;
}

inline bool encode_request(const Query& q, std::vector<unsigned char>& out) {
    if (q.op > 2 || q.words.size() > max_words || q.ignores.size() > max_ignores) return false;
    if (q.op == 0 && (!q.words.empty() || !q.ignores.empty())) return false;
    if (q.op != 0 && q.words.empty()) return false;
    out = {'F', 'X', 'I', '2', q.op, static_cast<unsigned char>(q.words.size()),
           static_cast<unsigned char>(q.ignores.size()), 0};
    auto append_list = [&](const std::vector<wstring>& items, size_t max_chars) {
        for (const auto& s : items) {
            if (s.empty() || s.size() > max_chars) return false;
            if (std::any_of(s.begin(), s.end(), [](wchar_t c) { return c < 32; })) return false;
            const uint16_t len = static_cast<uint16_t>(s.size());
            if (out.size() + 2 + static_cast<size_t>(len) * 2 > max_request_bytes) return false;
            const auto* lp = reinterpret_cast<const unsigned char*>(&len);
            out.insert(out.end(), lp, lp + 2);
            const auto* cp = reinterpret_cast<const unsigned char*>(s.data());
            out.insert(out.end(), cp, cp + static_cast<size_t>(len) * 2);
        }
        return true;
    };
    return append_list(q.words, max_word_chars) && append_list(q.ignores, max_ignore_chars);
}

inline bool decode_request(const unsigned char* data, size_t n, Query& q) {
    q = Query{};
    if (n < 8 || n > max_request_bytes || memcmp(data, "FXI2", 4) != 0) return false;
    const uint8_t op = data[4];
    const uint8_t word_count = data[5];
    const uint8_t ignore_count = data[6];
    const uint8_t flags = data[7];
    if (op > 2 || word_count > max_words || ignore_count > max_ignores || flags != 0) return false;
    if (op == 0) return n == 8 && word_count == 0 && ignore_count == 0;
    if (word_count == 0) return false;
    q.op = op;
    size_t at = 8;
    auto read_list = [&](uint8_t count, size_t max_chars, bool normalize_slash, std::vector<wstring>& dest) {
        dest.reserve(count);
        for (uint8_t i = 0; i < count; ++i) {
            if (at + 2 > n) return false;
            uint16_t chars = 0;
            memcpy(&chars, data + at, 2);
            at += 2;
            const size_t bytes = static_cast<size_t>(chars) * 2;
            if (chars == 0 || chars > max_chars || bytes > n - at) return false;
            wstring w(chars, L'\0');
            memcpy(w.data(), data + at, bytes);
            at += bytes;
            if (std::any_of(w.begin(), w.end(), [](wchar_t c) { return c < 32; })) return false;
            if (normalize_slash) std::replace(w.begin(), w.end(), L'/', L'\\');
            dest.push_back(std::move(w));
        }
        return true;
    };
    if (!read_list(word_count, max_word_chars, true, q.words)) return false;
    if (!read_list(ignore_count, max_ignore_chars, false, q.ignores)) return false;
    return at == n;
}

inline void encode_response(uint32_t ready, uint32_t version, const std::vector<Candidate>& hits,
                            std::vector<unsigned char>& out) {
    out.clear();
    out.insert(out.end(), {'F', 'X', 'R', '2'});
    auto append = [&](const void* ptr, size_t len) {
        const auto* p = static_cast<const unsigned char*>(ptr);
        out.insert(out.end(), p, p + len);
    };
    append(&ready, 4);
    append(&version, 4);
    const size_t count_offset = out.size();
    uint32_t written = 0;
    append(&written, 4);
    for (const auto& h : hits) {
        if (written >= max_hits) break;
        if (h.path.empty() || h.path.size() > max_path_chars) continue;
        const size_t rec_bytes = 3 + h.path.size() * 2;
        if (out.size() + rec_bytes > max_response_bytes) break;
        const uint16_t len = static_cast<uint16_t>(h.path.size());
        const uint8_t kind = h.file ? 1 : 0;
        append(&len, 2);
        append(&kind, 1);
        append(h.path.data(), static_cast<size_t>(len) * 2);
        ++written;
    }
    memcpy(out.data() + count_offset, &written, 4);
}

inline bool apply_usn_records(Nodes& nodes, const unsigned char* p, size_t size, bool changes, size_t max_nodes) {
    constexpr size_t base = offsetof(USN_RECORD_V2, FileName);
    while (size > 0) {
        if (size < base) return false;
        USN_RECORD_V2 r{};
        memcpy(&r, p, base);
        if (r.MajorVersion != 2 || r.RecordLength < base || r.RecordLength > size ||
            r.FileNameOffset < base || ((r.FileNameOffset | r.FileNameLength) % 2) != 0 ||
            static_cast<size_t>(r.FileNameOffset) + r.FileNameLength > r.RecordLength ||
            r.FileNameLength > 510) {
            return false;
        }
        const auto id = r.FileReferenceNumber;
        if ((id & 0x0000FFFFFFFFFFFFULL) >= 16) {
            const bool is_delete = changes && ((r.Reason & USN_REASON_FILE_DELETE) != 0);
            const bool is_rename_old = changes && ((r.Reason & USN_REASON_RENAME_OLD_NAME) != 0) &&
                ((r.Reason & (USN_REASON_RENAME_NEW_NAME | USN_REASON_FILE_DELETE)) == 0);
            if (!is_rename_old) {
                wstring name(r.FileNameLength / 2, L'\0');
                if (r.FileNameLength > 0) {
                    memcpy(name.data(), p + r.FileNameOffset, r.FileNameLength);
                }
                if (is_delete || !component(name) || ((r.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0)) {
                    nodes.erase(id);
                } else {
                    nodes.insert_or_assign(id, Node{r.ParentFileReferenceNumber, r.FileAttributes, std::move(name)});
                }
            }
        }
        if (nodes.size() > max_nodes) return false;
        p += r.RecordLength;
        size -= r.RecordLength;
    }
    return true;
}

} // namespace fx
