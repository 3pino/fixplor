#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winioctl.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <mutex>
#include <shared_mutex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fx {
using std::wstring;

struct Handle {
    HANDLE value;
    explicit Handle(HANDLE h = INVALID_HANDLE_VALUE) : value(h) {}
    ~Handle() {
        if (valid()) CloseHandle(value);
    }
    bool valid() const { return value != nullptr && value != INVALID_HANDLE_VALUE; }
    HANDLE get() const { return value; }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    Handle(Handle&& other) noexcept : value(other.value) { other.value = INVALID_HANDLE_VALUE; }
    Handle& operator=(Handle&& other) noexcept {
        if (this != &other) {
            if (valid()) CloseHandle(value);
            value = other.value;
            other.value = INVALID_HANDLE_VALUE;
        }
        return *this;
    }
};

inline constexpr wchar_t service_name[] = L"FixplorNtfsIndex";
inline constexpr wchar_t pipe_name[] = LR"(\\.\pipe\ProtectedPrefix\Administrators\Fixplor.Index.v2)";
inline constexpr size_t max_request_bytes = 16384;
inline constexpr size_t max_response_bytes = 65000;
inline constexpr size_t max_words = 16;
inline constexpr size_t max_word_chars = 256;
inline constexpr size_t max_ignores = 64;
inline constexpr size_t max_ignore_chars = 256;
inline constexpr size_t max_hits = 512;
inline constexpr size_t max_candidates = 4096;
inline constexpr size_t max_path_chars = 2048;
inline constexpr size_t max_depth = 128;

#ifndef FIXPLOR_SERVICE_VERSION
#define FIXPLOR_SERVICE_VERSION 0u
#endif
inline constexpr uint32_t service_version = FIXPLOR_SERVICE_VERSION;

inline std::atomic_bool stopping{false};

struct Node {
    DWORDLONG parent = 0;
    DWORD attributes = 0;
    wstring name;
};

using Nodes = std::unordered_map<DWORDLONG, Node>;

struct Volume {
    wchar_t drive = 0;
    wstring guid;
    DWORDLONG root = 0;
    Nodes nodes;
};

struct Candidate {
    wstring path;
    bool file = false;
};

struct Query {
    uint8_t op = 0; // 0 = status, 1 = files + dirs, 2 = dirs only
    std::vector<wstring> words;
    std::vector<wstring> ignores;
};

class DirAccessCache {
public:
    DirAccessCache() = default;
    ~DirAccessCache() = default;
    DirAccessCache(const DirAccessCache&) = delete;
    DirAccessCache& operator=(const DirAccessCache&) = delete;

    // Verifies the caller can list dir_id (and every ancestor from volume root)
    // using handle-relative opens without following reparse points.
    bool can_enter(const Volume& v, DWORDLONG dir_id);

    // Verifies the exact entry name exists inside parent_id with matching type,
    // is not a reparse point, and (for files) is not hidden.
    bool entry_visible(const Volume& v, DWORDLONG parent_id, const wstring& name, bool file);

private:
    static constexpr size_t max_open_dirs = 512;
    static constexpr size_t max_denied_dirs = 4096;

    // Opens dir_id and returns a handle valid for this call (either owned by open_dirs_ or scratch).
    HANDLE resolve_dir(const Volume& v, DWORDLONG dir_id, Handle& scratch);
    void mark_denied(DWORDLONG id);

    std::unordered_map<DWORDLONG, std::unique_ptr<Handle>> open_dirs_;
    std::unordered_set<DWORDLONG> denied_dirs_;
};

void maintain();
uint32_t available();
void search(const Query& q, std::vector<Candidate>& hits, uint32_t& ready, ULONGLONG deadline);
void serve();

} // namespace fx
