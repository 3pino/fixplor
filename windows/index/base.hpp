#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winioctl.h>
#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace fx {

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
// The number is the protocol: change it together with the magics in protocol.hpp and
// src-tauri/src/fs/ntfs_service.rs. A client that cannot find its pipe uses its own index.
inline constexpr wchar_t pipe_name[] = LR"(\\.\pipe\ProtectedPrefix\Administrators\Fixplor.Index.v3)";
inline constexpr DWORD pipe_instances = 8;

inline constexpr size_t max_path_bytes = 4096;
inline constexpr size_t max_depth = 1024;
// Memory for the names of every drive together.
inline constexpr size_t max_index_bytes = 512u << 20;

// True when the current request must stop (deadline, service stop, or the client left).
using Expired = std::function<bool()>;

} // namespace fx
