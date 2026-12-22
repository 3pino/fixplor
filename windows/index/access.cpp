#include "access.hpp"
#include <winternl.h>

namespace fx {
namespace {

using NtCreateFileFn = NTSTATUS(NTAPI*)(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER, ULONG,
                                        ULONG, ULONG, ULONG, PVOID, ULONG);
using NtQueryDirectoryFileFn = NTSTATUS(NTAPI*)(HANDLE, HANDLE, PVOID, PVOID, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG, BOOLEAN,
                                                PUNICODE_STRING, BOOLEAN);
using NtQueryInformationFileFn = NTSTATUS(NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);

template <class Fn>
Fn ntdll(const char* name) {
    return reinterpret_cast<Fn>(reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), name)));
}

constexpr ULONG share_all = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
constexpr ULONG id_both_directory_information = 37;
constexpr ULONG hard_link_information = 46;
constexpr NTSTATUS status_buffer_overflow = static_cast<NTSTATUS>(0x80000005L);

// Opens a folder relative to `parent` with the right to list it. An empty name opens `parent` itself again.
Handle open_folder(HANDLE parent, std::wstring_view name) {
    static const auto create = ntdll<NtCreateFileFn>("NtCreateFile");
    if (!create) return Handle{};
    const auto bytes = static_cast<USHORT>(name.size() * 2);
    UNICODE_STRING us{bytes, bytes, const_cast<wchar_t*>(name.data())};
    OBJECT_ATTRIBUTES oa{};
    oa.Length = sizeof(oa);
    oa.RootDirectory = parent;
    oa.ObjectName = &us;
    IO_STATUS_BLOCK io{};
    HANDLE raw = INVALID_HANDLE_VALUE;
    constexpr ULONG open_existing = 1;
    constexpr ULONG directory_synchronous_reparse = 0x1 | 0x20 | 0x200000;
    const NTSTATUS status = create(&raw, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE, &oa, &io, nullptr, 0, share_all,
                                   open_existing, directory_synchronous_reparse, nullptr, 0);
    return Handle(status == 0 ? raw : INVALID_HANDLE_VALUE);
}

// Junctions, symbolic links and mount points stand for another place. Other reparse points (OneDrive
// folders, compressed system files) are ordinary entries of this volume.
bool leads_elsewhere(DWORD attributes, DWORD tag) {
    return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && IsReparseTagNameSurrogate(tag);
}

bool is_folder(HANDLE h, DWORDLONG id) {
    BY_HANDLE_FILE_INFORMATION info{};
    if (!GetFileInformationByHandle(h, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
        ((static_cast<DWORDLONG>(info.nFileIndexHigh) << 32) | info.nFileIndexLow) != id) {
        return false;
    }
    if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0) return true;
    FILE_ATTRIBUTE_TAG_INFO tag{};
    return GetFileInformationByHandleEx(h, FileAttributeTagInfo, &tag, sizeof(tag)) &&
           !leads_elsewhere(tag.FileAttributes, tag.ReparseTag);
}

// A directory handle keeps the name filter of its first query, so each question gets its own handle.
bool lists(HANDLE folder, const Location::Step& leaf, bool file) {
    static const auto query = ntdll<NtQueryDirectoryFileFn>("NtQueryDirectoryFile");
    const Handle own = open_folder(folder, {});
    if (!query || !own.valid()) return false;
    const auto bytes = static_cast<USHORT>(leaf.name.size() * 2);
    UNICODE_STRING us{bytes, bytes, const_cast<wchar_t*>(leaf.name.data())};
    IO_STATUS_BLOCK io{};
    alignas(FILE_ID_BOTH_DIR_INFO) unsigned char buf[sizeof(FILE_ID_BOTH_DIR_INFO) + 256 * sizeof(wchar_t)]{};
    if (query(own.get(), nullptr, nullptr, nullptr, &io, buf, sizeof(buf), id_both_directory_information, TRUE, &us, TRUE) != 0) {
        return false;
    }
    const auto* found = reinterpret_cast<const FILE_ID_BOTH_DIR_INFO*>(buf);
    const DWORD attributes = found->FileAttributes;
    return found->FileNameLength == bytes && memcmp(found->FileName, leaf.name.data(), bytes) == 0 &&
           static_cast<DWORDLONG>(found->FileId.QuadPart) == leaf.id &&
           ((attributes & FILE_ATTRIBUTE_DIRECTORY) == 0) == file && !(file && (attributes & FILE_ATTRIBUTE_HIDDEN) != 0) &&
           // For a reparse point this field holds the tag.
           !leads_elsewhere(attributes, found->EaSize);
}

} // namespace

HANDLE Access::open_root() {
    if (!root_handle_.valid()) {
        Handle h(CreateFileW(guid_.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, share_all, nullptr, OPEN_EXISTING,
                             FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
        if (!h.valid() || !is_folder(h.get(), root_)) return INVALID_HANDLE_VALUE;
        root_handle_ = std::move(h);
    }
    return root_handle_.get();
}

bool Access::visible(const Location& where) {
    if (denied_.contains(root_)) return false;
    for (const auto& step : where.folders) {
        if (denied_.contains(step.id)) return false;
    }
    HANDLE folder = open_root();
    if (folder == INVALID_HANDLE_VALUE) {
        denied_.insert(root_);
        return false;
    }
    size_t i = where.folders.size();
    for (; i > 0; --i) {
        if (const auto it = open_.find(where.folders[i - 1].id); it != open_.end()) {
            folder = it->second.get();
            break;
        }
    }
    if (open_.size() + where.folders.size() > max_open && i < where.folders.size()) {
        open_.clear();
        folder = root_handle_.get();
        i = 0;
    }
    for (; i < where.folders.size(); ++i) {
        const auto& step = where.folders[i];
        Handle next = open_folder(folder, step.name);
        if (!next.valid() || !is_folder(next.get(), step.id)) {
            denied_.insert(step.id);
            return false;
        }
        folder = open_.emplace(step.id, std::move(next)).first->second.get();
    }
    return lists(folder, where.leaf, where.file);
}

bool links_of(HANDLE volume, DWORDLONG id, std::vector<std::pair<DWORDLONG, std::wstring>>& links) {
    links.clear();
    static const auto query = ntdll<NtQueryInformationFileFn>("NtQueryInformationFile");
    FILE_ID_DESCRIPTOR descriptor{};
    descriptor.dwSize = sizeof(descriptor);
    descriptor.Type = FileIdType;
    descriptor.FileId.QuadPart = static_cast<LONGLONG>(id);
    const Handle file(OpenFileById(volume, &descriptor, FILE_READ_ATTRIBUTES, share_all, nullptr,
                                   FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT));
    if (!query || !file.valid()) return false;
    // FILE_LINKS_INFORMATION: u32 bytes needed, u32 count, then entries of
    // { u32 next, i64 parent id (at 8), u32 length in characters, name }.
    std::vector<unsigned char> buf(64 * 1024);
    IO_STATUS_BLOCK io{};
    const NTSTATUS status = query(file.get(), &io, buf.data(), static_cast<ULONG>(buf.size()), hard_link_information);
    if (status != 0 && status != status_buffer_overflow) return false;
    ULONG count = 0;
    memcpy(&count, buf.data() + 4, 4);
    size_t at = 8;
    for (ULONG i = 0; i < count && at + 20 <= buf.size(); ++i) {
        ULONG next = 0, chars = 0;
        DWORDLONG parent = 0;
        memcpy(&next, buf.data() + at, 4);
        memcpy(&parent, buf.data() + at + 8, 8);
        memcpy(&chars, buf.data() + at + 16, 4);
        if (chars > 255 || at + 20 + chars * 2 > buf.size()) break;
        std::wstring name(chars, L'\0');
        memcpy(name.data(), buf.data() + at + 20, chars * 2);
        links.emplace_back(parent, std::move(name));
        if (next == 0) break;
        at += next;
    }
    return !links.empty();
}

} // namespace fx
