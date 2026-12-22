#pragma once
#include "index.hpp"

namespace fx {

// Checks on the disk that the impersonated caller may see an entry. Lives for one request.
//
// Every folder from the volume root down is opened relative to its parent with the right to list it, and
// must still be the folder that was indexed (same file id). Links to other places are never followed.
class Access {
public:
    explicit Access(std::wstring volume_guid, DWORDLONG root) : guid_(std::move(volume_guid)), root_(root) {}

    bool visible(const Location& where);
    // Folders found to be unreadable (or gone) so far.
    const std::unordered_set<DWORDLONG>& denied() const { return denied_; }

private:
    HANDLE open_root();
    static constexpr size_t max_open = 512;

    std::wstring guid_;
    DWORDLONG root_;
    Handle root_handle_;
    std::unordered_map<DWORDLONG, Handle> open_;
    std::unordered_set<DWORDLONG> denied_;
};

// The current names of a file (its hard links), read with the service's own rights.
bool links_of(HANDLE volume, DWORDLONG id, std::vector<std::pair<DWORDLONG, std::wstring>>& links);

} // namespace fx
