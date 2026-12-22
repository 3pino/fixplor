#pragma once
#include "base.hpp"
#include "text.hpp"

// One request and one response per connection. Everything is little endian; text is UTF-8.
//   request:  "FXI3" u32 size | u8 op | u8 words | u8 ignores | u8 hints | (u16 length, bytes)...
//   response: "FXR3" u32 size | u32 ready | u32 building | u32 too_large | u32 complete | u32 count
//             | (u16 length, u8 is_file, bytes)...
// The masks have one bit per drive letter. The Rust side is src-tauri/src/fs/ntfs_service.rs.
namespace fx {

inline constexpr size_t request_header = 12;
inline constexpr size_t response_header = 28;
inline constexpr size_t max_request_bytes = 64 * 1024;
inline constexpr size_t max_response_bytes = 256 * 1024;
inline constexpr size_t max_words = 16;
inline constexpr size_t max_ignores = 64;
inline constexpr size_t max_hints = 16;
inline constexpr size_t max_word_bytes = 1024;
inline constexpr size_t max_hits = 256;

struct Query {
    uint8_t op = 0; // 0 = status, 1 = files and folders, 2 = folders only
    std::vector<std::string> words;
    std::vector<std::string> ignores;
    std::vector<std::string> hints; // folders whose contents the client ranks higher (current folder, bookmarks)
};

struct Hit {
    std::string path;
    bool file = false;
};

struct Answer {
    uint32_t ready = 0;     // drives the service answers for
    uint32_t building = 0;  // drives being read for the first time
    uint32_t too_large = 0; // drives left out because of the memory limit
    uint32_t complete = 0;  // drives whose best matches are all in `hits`
    std::vector<Hit> hits;
};

inline void put(std::vector<unsigned char>& out, const void* p, size_t n) {
    const auto* b = static_cast<const unsigned char*>(p);
    out.insert(out.end(), b, b + n);
}

inline bool encode_request(const Query& q, std::vector<unsigned char>& out) {
    if (q.words.size() > max_words || q.ignores.size() > max_ignores || q.hints.size() > max_hints) return false;
    out.clear();
    put(out, "FXI3\0\0\0\0", 8);
    const uint8_t counts[] = {q.op, static_cast<uint8_t>(q.words.size()), static_cast<uint8_t>(q.ignores.size()),
                              static_cast<uint8_t>(q.hints.size())};
    put(out, counts, 4);
    for (const auto* list : {&q.words, &q.ignores, &q.hints}) {
        for (const auto& s : *list) {
            const auto n = static_cast<uint16_t>(s.size());
            put(out, &n, 2);
            put(out, s.data(), n);
        }
    }
    const auto size = static_cast<uint32_t>(out.size());
    memcpy(out.data() + 4, &size, 4);
    return out.size() <= max_request_bytes;
}

inline bool decode_request(const unsigned char* data, size_t n, Query& q) {
    q = Query{};
    uint32_t size = 0;
    if (n < request_header || n > max_request_bytes || memcmp(data, "FXI3", 4) != 0) return false;
    memcpy(&size, data + 4, 4);
    if (size != n || data[8] > 2 || data[9] > max_words || data[10] > max_ignores || data[11] > max_hints) return false;
    q.op = data[8];
    if (q.op == 0) return n == request_header && data[9] == 0 && data[10] == 0 && data[11] == 0;
    if (data[9] == 0) return false;
    size_t at = request_header;
    std::wstring wide;
    const auto read = [&](size_t count, size_t limit, std::vector<std::string>& list) {
        for (size_t i = 0; i < count; ++i) {
            uint16_t len = 0;
            if (n - at < 2) return false;
            memcpy(&len, data + at, 2);
            at += 2;
            if (len == 0 || len > limit || len > n - at) return false;
            std::string s(reinterpret_cast<const char*>(data + at), len);
            at += len;
            if (std::any_of(s.begin(), s.end(), [](char c) { return static_cast<unsigned char>(c) < 32; })) return false;
            if (!widen(s, wide)) return false;
            list.push_back(std::move(s));
        }
        return true;
    };
    return read(data[9], max_word_bytes, q.words) && read(data[10], max_word_bytes, q.ignores) &&
           read(data[11], max_path_bytes, q.hints) && at == n;
}

inline std::vector<unsigned char> encode_response(const Answer& a) {
    std::vector<unsigned char> out;
    put(out, "FXR3\0\0\0\0", 8);
    put(out, &a.ready, 4);
    put(out, &a.building, 4);
    put(out, &a.too_large, 4);
    put(out, &a.complete, 4);
    const auto count = static_cast<uint32_t>(a.hits.size());
    put(out, &count, 4);
    for (const auto& h : a.hits) {
        const auto n = static_cast<uint16_t>(h.path.size());
        const uint8_t file = h.file ? 1 : 0;
        put(out, &n, 2);
        put(out, &file, 1);
        put(out, h.path.data(), n);
    }
    const auto size = static_cast<uint32_t>(out.size());
    memcpy(out.data() + 4, &size, 4);
    return out;
}

inline bool decode_response(const std::vector<unsigned char>& in, Answer& a) {
    a = Answer{};
    uint32_t size = 0, count = 0;
    if (in.size() < response_header || memcmp(in.data(), "FXR3", 4) != 0) return false;
    memcpy(&size, in.data() + 4, 4);
    memcpy(&a.ready, in.data() + 8, 4);
    memcpy(&a.building, in.data() + 12, 4);
    memcpy(&a.too_large, in.data() + 16, 4);
    memcpy(&a.complete, in.data() + 20, 4);
    memcpy(&count, in.data() + 24, 4);
    if (size != in.size() || count > max_hits) return false;
    size_t at = response_header;
    for (uint32_t i = 0; i < count; ++i) {
        uint16_t n = 0;
        if (in.size() - at < 3) return false;
        memcpy(&n, in.data() + at, 2);
        const bool file = in[at + 2] == 1;
        at += 3;
        if (n > in.size() - at) return false;
        a.hits.push_back({std::string(reinterpret_cast<const char*>(in.data() + at), n), file});
        at += n;
    }
    return at == in.size();
}

} // namespace fx
