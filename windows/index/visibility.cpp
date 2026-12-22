#include "logic.hpp"
#include <winternl.h>

namespace fx {
namespace {

constexpr NTSTATUS nt_status_success = 0;

// Use only single-component, handle-relative opens. Never follow a candidate
// string into another volume, a junction, a UNC path, or a device namespace.
using NtCreateFileFn = NTSTATUS(NTAPI*)(
    PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
    ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);
using NtQueryDirectoryFileFn = NTSTATUS(NTAPI*)(
    HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG,
    BOOLEAN, PUNICODE_STRING, BOOLEAN);

struct DirEntry {
    ULONG next;
    ULONG index;
    LARGE_INTEGER created;
    LARGE_INTEGER accessed;
    LARGE_INTEGER modified;
    LARGE_INTEGER changed;
    LARGE_INTEGER size;
    LARGE_INTEGER allocated;
    ULONG attributes;
    ULONG name_bytes;
    wchar_t name[256];
};
static_assert(offsetof(DirEntry, name) == 64);

NtCreateFileFn get_nt_create_file() {
    static auto fn = reinterpret_cast<NtCreateFileFn>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
    return fn;
}

NtQueryDirectoryFileFn get_nt_query_dir() {
    static auto fn = reinterpret_cast<NtQueryDirectoryFileFn>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryDirectoryFile"));
    return fn;
}

bool query_exact_entry(HANDLE dir, const wstring& name, DirEntry& out) {
    auto list = get_nt_query_dir();
    if (!list || !component(name)) return false;
    const USHORT bytes = static_cast<USHORT>(name.size() * 2);
    UNICODE_STRING us{bytes, bytes, const_cast<wchar_t*>(name.data())};
    IO_STATUS_BLOCK io{};
    out = DirEntry{};
    const NTSTATUS status = list(dir, nullptr, nullptr, nullptr, &io, &out, sizeof(out), 1, TRUE, &us, TRUE);
    if (status != nt_status_success) return false;
    if (io.Information < offsetof(DirEntry, name) + bytes) return false;
    if (out.name_bytes != bytes || memcmp(out.name, name.data(), bytes) != 0) return false;
    if ((out.attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) return false;
    return true;
}

DWORDLONG file_index_of(const BY_HANDLE_FILE_INFORMATION& info) {
    return (static_cast<DWORDLONG>(info.nFileIndexHigh) << 32) | info.nFileIndexLow;
}

} // namespace

void DirAccessCache::mark_denied(DWORDLONG id) {
    if (denied_dirs_.size() < max_denied_dirs) denied_dirs_.insert(id);
}

HANDLE DirAccessCache::resolve_dir(const Volume& v, DWORDLONG dir_id, Handle& scratch) {
    if (denied_dirs_.count(dir_id) != 0) return INVALID_HANDLE_VALUE;
    if (auto it = open_dirs_.find(dir_id); it != open_dirs_.end()) return it->second->get();

    auto open = get_nt_create_file();
    if (!open || !get_nt_query_dir()) return INVALID_HANDLE_VALUE;

    std::vector<std::pair<DWORDLONG, const Node*>> chain;
    DWORDLONG cur = dir_id;
    HANDLE anchor = INVALID_HANDLE_VALUE;
    while (cur != v.root) {
        if (denied_dirs_.count(cur) != 0) {
            mark_denied(dir_id);
            return INVALID_HANDLE_VALUE;
        }
        if (auto it = open_dirs_.find(cur); it != open_dirs_.end()) {
            anchor = it->second->get();
            break;
        }
        auto n = v.nodes.find(cur);
        if (n == v.nodes.end() || (n->second.attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 || chain.size() >= max_depth) {
            mark_denied(dir_id);
            return INVALID_HANDLE_VALUE;
        }
        chain.emplace_back(cur, &n->second);
        cur = n->second.parent;
    }

    if (anchor == INVALID_HANDLE_VALUE) {
        Handle root_handle(CreateFileW(
            v.guid.c_str(),
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            nullptr));
        if (!root_handle.valid()) {
            mark_denied(v.root);
            return INVALID_HANDLE_VALUE;
        }
        BY_HANDLE_FILE_INFORMATION root_info{};
        if (!GetFileInformationByHandle(root_handle.get(), &root_info) ||
            (root_info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
            mark_denied(v.root);
            return INVALID_HANDLE_VALUE;
        }
        if (open_dirs_.size() < max_open_dirs) {
            anchor = root_handle.get();
            open_dirs_.emplace(v.root, std::make_unique<Handle>(std::move(root_handle)));
        } else {
            scratch = std::move(root_handle);
            anchor = scratch.get();
        }
    }

    while (!chain.empty()) {
        const auto [child_id, node] = chain.back();
        chain.pop_back();
        DirEntry found{};
        if (!query_exact_entry(anchor, node->name, found) ||
            (found.attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            mark_denied(child_id);
            return INVALID_HANDLE_VALUE;
        }
        const USHORT bytes = static_cast<USHORT>(node->name.size() * 2);
        UNICODE_STRING us{bytes, bytes, const_cast<wchar_t*>(node->name.data())};
        OBJECT_ATTRIBUTES oa{};
        oa.Length = sizeof(oa);
        oa.RootDirectory = anchor;
        oa.ObjectName = &us;
        IO_STATUS_BLOCK io{};
        HANDLE raw = INVALID_HANDLE_VALUE;
        // FILE_OPEN (1) | FILE_DIRECTORY_FILE (0x1) | FILE_SYNCHRONOUS_IO_NONALERT (0x20) | FILE_OPEN_REPARSE_POINT (0x200000)
        const NTSTATUS status = open(
            &raw,
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
            &oa,
            &io,
            nullptr,
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            1,
            0x1 | 0x20 | 0x200000,
            nullptr,
            0);
        if (status != nt_status_success) {
            mark_denied(child_id);
            return INVALID_HANDLE_VALUE;
        }
        Handle child_handle(raw);
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(child_handle.get(), &info) ||
            (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
            file_index_of(info) != child_id) {
            mark_denied(child_id);
            return INVALID_HANDLE_VALUE;
        }
        if (open_dirs_.size() < max_open_dirs) {
            anchor = child_handle.get();
            open_dirs_.emplace(child_id, std::make_unique<Handle>(std::move(child_handle)));
        } else {
            scratch = std::move(child_handle);
            anchor = scratch.get();
        }
    }

    return anchor;
}

bool DirAccessCache::can_enter(const Volume& v, DWORDLONG dir_id) {
    Handle scratch;
    return resolve_dir(v, dir_id, scratch) != INVALID_HANDLE_VALUE;
}

bool DirAccessCache::entry_visible(const Volume& v, DWORDLONG parent_id, const wstring& name, bool file) {
    Handle scratch;
    const HANDLE parent = resolve_dir(v, parent_id, scratch);
    if (parent == INVALID_HANDLE_VALUE) return false;
    DirEntry found{};
    if (!query_exact_entry(parent, name, found)) return false;
    const bool is_file = (found.attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
    if (is_file != file) return false;
    if (file && ((found.attributes & FILE_ATTRIBUTE_HIDDEN) != 0)) return false;
    return true;
}

} // namespace fx
