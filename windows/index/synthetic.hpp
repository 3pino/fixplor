#pragma once
#include "index.hpp"

// USN records written by hand, for the tests and the benchmark.
namespace fx {

inline constexpr DWORDLONG synthetic_root = (5ull << 48) | 5;

inline DWORDLONG file_id(uint32_t record, uint16_t sequence = 1) { return (static_cast<DWORDLONG>(sequence) << 48) | record; }

inline void push_record(std::vector<unsigned char>& buf, DWORDLONG id, DWORDLONG parent, DWORD reason, DWORD attributes,
                        std::wstring_view name, WORD major = 2) {
    constexpr size_t base = offsetof(USN_RECORD_V2, FileName);
    const size_t start = buf.size();
    buf.resize(start + ((base + name.size() * 2 + 7) & ~size_t{7}));
    USN_RECORD_V2 r{};
    r.RecordLength = static_cast<DWORD>(buf.size() - start);
    r.MajorVersion = major;
    r.FileReferenceNumber = id;
    r.ParentFileReferenceNumber = parent;
    r.Reason = reason;
    r.FileAttributes = attributes;
    r.FileNameLength = static_cast<WORD>(name.size() * 2);
    r.FileNameOffset = static_cast<WORD>(base);
    memcpy(buf.data() + start, &r, base);
    memcpy(buf.data() + start + base, name.data(), name.size() * 2);
}

} // namespace fx
