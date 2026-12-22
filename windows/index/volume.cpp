#include "logic.hpp"
#include <chrono>
#include <cwctype>
#include <thread>

namespace fx {
namespace {

struct State {
    Handle disk;
    Volume view;
    DWORDLONG journal = 0;
    USN cursor = 0;
    std::shared_mutex lock;
    State(HANDLE h, wchar_t d, wstring guid, DWORDLONG root)
        : disk(h), view{d, std::move(guid), root, {}} {}
};

std::mutex catalog_lock;
std::map<wchar_t, std::shared_ptr<State>> catalog;

constexpr size_t max_nodes = 2'000'000;
constexpr DWORD usn_reason_mask =
    USN_REASON_FILE_CREATE |
    USN_REASON_FILE_DELETE |
    USN_REASON_RENAME_OLD_NAME |
    USN_REASON_RENAME_NEW_NAME |
    USN_REASON_BASIC_INFO_CHANGE |
    USN_REASON_HARD_LINK_CHANGE |
    USN_REASON_REPARSE_POINT_CHANGE;

using Buffer = std::array<unsigned char, 128 * 1024>;

template <class T>
T read_field(const unsigned char* p) {
    T v{};
    memcpy(&v, p, sizeof(v));
    return v;
}

bool query_journal(State& s, USN_JOURNAL_DATA_V0& j) {
    DWORD n = 0;
    return DeviceIoControl(s.disk.get(), FSCTL_QUERY_USN_JOURNAL, nullptr, 0, &j, sizeof(j), &n, nullptr) != 0 &&
           n >= sizeof(j);
}

bool journal_current(const State& s, const USN_JOURNAL_DATA_V0& j) {
    return j.UsnJournalID == s.journal &&
           s.cursor >= (std::max)(j.FirstUsn, j.LowestValidUsn) &&
           s.cursor <= j.NextUsn;
}

bool catch_up(State& s, Buffer& buf) {
    USN_JOURNAL_DATA_V0 j{};
    if (!query_journal(s, j) || !journal_current(s, j)) return false;
    // Catch up to a captured watermark so a busy disk does not starve other volumes.
    const USN target = j.NextUsn;
    while (s.cursor < target && !stopping) {
        READ_USN_JOURNAL_DATA_V0 in{s.cursor, usn_reason_mask, 0, 0, 0, s.journal};
        DWORD n = 0;
        if (!DeviceIoControl(s.disk.get(), FSCTL_READ_USN_JOURNAL, &in, sizeof(in),
                             buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr) ||
            n < 8) {
            return false;
        }
        const USN next = read_field<USN>(buf.data());
        if (next <= s.cursor || !apply_usn_records(s.view.nodes, buf.data() + 8, n - 8, true, max_nodes)) {
            return false;
        }
        s.cursor = next;
    }
    return !stopping && query_journal(s, j) && journal_current(s, j);
}

std::shared_ptr<State> build_volume(wchar_t d, const wstring& guid, Buffer& buf) {
    Handle root(CreateFileW(
        guid.c_str(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS,
        nullptr));
    BY_HANDLE_FILE_INFORMATION info{};
    if (!root.valid() || !GetFileInformationByHandle(root.get(), &info)) return {};

    // Open the volume GUID without trailing backslash for read-only FSCTL access.
    const wstring device = guid.substr(0, guid.size() - 1);
    auto s = std::make_shared<State>(
        CreateFileW(device.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                    nullptr, OPEN_EXISTING, 0, nullptr),
        d,
        guid,
        (static_cast<DWORDLONG>(info.nFileIndexHigh) << 32) | info.nFileIndexLow);

    USN_JOURNAL_DATA_V0 j{};
    if (!s->disk.valid() || !query_journal(*s, j)) return {};
    s->journal = j.UsnJournalID;
    s->cursor = j.NextUsn;

    MFT_ENUM_DATA_V0 in{0, 0, MAXLONGLONG};
    while (!stopping) {
        DWORD n = 0;
        if (!DeviceIoControl(s->disk.get(), FSCTL_ENUM_USN_DATA, &in, sizeof(in),
                             buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr)) {
            if (GetLastError() != ERROR_HANDLE_EOF) return {};
            break;
        }
        if (n < 8 || !apply_usn_records(s->view.nodes, buf.data() + 8, n - 8, false, max_nodes)) return {};
        const auto next = read_field<DWORDLONG>(buf.data());
        if (next <= in.StartFileReferenceNumber) return {};
        in.StartFileReferenceNumber = next;
    }
    return catch_up(*s, buf) ? s : nullptr;
}

wstring identify(wchar_t d) {
    wchar_t root[] = L"A:\\";
    wchar_t guid[64]{};
    wchar_t fs[32]{};
    root[0] = d;
    if (GetDriveTypeW(root) != DRIVE_FIXED ||
        !GetVolumeNameForVolumeMountPointW(root, guid, 64) ||
        !GetVolumeInformationW(guid, nullptr, 0, nullptr, nullptr, nullptr, fs, 32) ||
        _wcsicmp(fs, L"NTFS") != 0) {
        return {};
    }
    return guid;
}

struct ParentInfo {
    wstring rel_prefix; // "" for root, "a\b\" for non-root
    size_t depth = 0;
    bool ignored = false;
};

struct RankedItem {
    RankKey rank;
    std::shared_ptr<State> state;
    DWORDLONG parent_id = 0;
    wstring name;
    wstring path;
    bool file = false;
};

void trim_candidates(std::vector<RankedItem>& items, size_t keep) {
    if (items.size() <= keep) return;
    auto cmp = [](const RankedItem& a, const RankedItem& b) { return a.rank.better_than(b.rank); };
    std::nth_element(items.begin(), items.begin() + static_cast<ptrdiff_t>(keep), items.end(), cmp);
    items.resize(keep);
}

} // namespace

void maintain() {
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    auto buf = std::make_unique<Buffer>();
    std::map<wchar_t, ULONGLONG> retry;
    while (!stopping) {
        const DWORD drives = GetLogicalDrives();
        for (wchar_t d = L'A'; d <= L'Z' && !stopping; ++d) {
            const wstring guid = (drives & (1u << (d - L'A'))) ? identify(d) : wstring{};
            std::shared_ptr<State> s;
            {
                std::lock_guard guard(catalog_lock);
                if (auto i = catalog.find(d); i != catalog.end()) s = i->second;
            }
            if (s && !guid.empty() && s->view.guid == guid) {
                std::unique_lock guard(s->lock);
                if (catch_up(*s, *buf)) continue;
            }
            {
                std::lock_guard guard(catalog_lock);
                catalog.erase(d);
            }
            if (guid.empty() || GetTickCount64() < retry[d]) continue;
            s = build_volume(d, guid, *buf);
            if (s) {
                std::lock_guard guard(catalog_lock);
                catalog[d] = std::move(s);
                retry.erase(d);
            } else {
                retry[d] = GetTickCount64() + 30000;
            }
        }
        for (int i = 0; i < 10 && !stopping; ++i) {
            std::this_thread::sleep_for(std::chrono::milliseconds(100));
        }
    }
}

uint32_t available() {
    uint32_t bits = 0;
    std::lock_guard guard(catalog_lock);
    for (const auto& [d, s] : catalog) {
        if (identify(d) == s->view.guid) bits |= (1u << (d - L'A'));
    }
    return bits;
}

void search(const Query& q, std::vector<Candidate>& hits, uint32_t& ready, ULONGLONG deadline) {
    hits.clear();
    ready = 0;
    if (q.words.empty()) return;

    decltype(catalog) snapshot;
    {
        std::lock_guard guard(catalog_lock);
        snapshot = catalog;
    }

    const IgnoreMatcher ignore(q.ignores);
    const bool dirs_only = q.op == 2;
    std::vector<RankedItem> candidates;
    candidates.reserve(1024);

    // Phase 1: Scan all ready volumes with per-request ignore pruning and lazy dir ACL checks.
    std::map<wchar_t, std::unique_ptr<DirAccessCache>> access_caches;
    std::vector<std::shared_lock<std::shared_mutex>> locks;
    locks.reserve(snapshot.size());
    std::vector<std::pair<wchar_t, std::shared_ptr<State>>> active;
    active.reserve(snapshot.size());

    for (const auto& [d, s] : snapshot) {
        if (stopping || GetTickCount64() >= deadline) break;
        std::shared_lock guard(s->lock);
        // The caller's drive mapping must still identify the exact volume indexed.
        if (identify(d) != s->view.guid) continue;
        const auto& v = s->view;
        auto cache = std::make_unique<DirAccessCache>();
        std::unordered_map<DWORDLONG, ParentInfo> parents;
        parents.emplace(v.root, ParentInfo{L"", 0, false});

        auto resolve_parent = [&](DWORDLONG id) -> const ParentInfo* {
            std::vector<std::pair<DWORDLONG, const Node*>> chain;
            auto it = parents.find(id);
            while (it == parents.end()) {
                auto n = v.nodes.find(id);
                if (n == v.nodes.end() || (n->second.attributes & FILE_ATTRIBUTE_DIRECTORY) == 0 ||
                    chain.size() >= max_depth) {
                    return nullptr;
                }
                chain.emplace_back(id, &n->second);
                id = n->second.parent;
                it = parents.find(id);
            }
            while (!chain.empty()) {
                const auto [key, node] = chain.back();
                chain.pop_back();
                ParentInfo info{};
                info.depth = it->second.depth + 1;
                if (it->second.ignored) {
                    info.ignored = true;
                } else {
                    const wstring full = wstring(1, d) + L":\\" + it->second.rel_prefix + node->name;
                    if (full.size() > max_path_chars) return nullptr;
                    info.ignored = ignore.skips(node->name, full);
                    if (!info.ignored) {
                        info.rel_prefix = it->second.rel_prefix + node->name + L"\\";
                    }
                }
                it = parents.emplace(key, std::move(info)).first;
            }
            return &it->second;
        };

        bool completed = true;
        for (const auto& [id, n] : v.nodes) {
            if (stopping || GetTickCount64() >= deadline) {
                completed = false;
                break;
            }
            const bool file = (n.attributes & FILE_ATTRIBUTE_DIRECTORY) == 0;
            if (file && (dirs_only || n.name.front() == L'.' || (n.attributes & FILE_ATTRIBUTE_HIDDEN) != 0)) {
                continue;
            }
            const ParentInfo* parent = resolve_parent(n.parent);
            if (!parent || parent->ignored) continue;

            wstring full;
            full.reserve(3 + parent->rel_prefix.size() + n.name.size());
            full.push_back(d);
            full.append(L":\\");
            full.append(parent->rel_prefix);
            full.append(n.name);
            if (full.size() > max_path_chars) continue;

            bool all_in_path = true;
            bool all_in_name = true;
            bool prefix_in_name = false;
            int pos = -1;
            for (const auto& word : q.words) {
                if (!find_ci(full, word, pos)) {
                    all_in_path = false;
                    break;
                }
                if (all_in_name) {
                    int name_pos = -1;
                    if (find_ci(n.name, word, name_pos)) {
                        if (name_pos == 0) prefix_in_name = true;
                    } else {
                        all_in_name = false;
                    }
                }
            }
            if (!all_in_path) continue;
            if (ignore.skips(n.name, full)) continue;
            if (!cache->can_enter(v, n.parent)) continue;

            RankedItem item{};
            item.rank = RankKey{all_in_name, all_in_name && prefix_in_name, n.name.size(), parent->depth + 1, full.size()};
            item.state = s;
            item.parent_id = n.parent;
            item.name = n.name;
            item.path = std::move(full);
            item.file = file;
            candidates.push_back(std::move(item));
            if (candidates.size() >= max_candidates * 2) {
                trim_candidates(candidates, max_candidates);
            }
        }
        if (completed) {
            ready |= (1u << (d - L'A'));
            access_caches.emplace(d, std::move(cache));
            locks.push_back(std::move(guard));
            active.emplace_back(d, s);
        }
    }

    // Phase 2: Sort best-ranked candidates first and verify exact leaf entry visibility.
    std::sort(candidates.begin(), candidates.end(),
              [](const RankedItem& a, const RankedItem& b) { return a.rank.better_than(b.rank); });
    size_t bytes = 0;
    for (auto& item : candidates) {
        if (stopping || GetTickCount64() >= deadline) break;
        auto cit = access_caches.find(item.state->view.drive);
        if (cit == access_caches.end()) continue;
        if (!cit->second->entry_visible(item.state->view, item.parent_id, item.name, item.file)) continue;
        const size_t rec_bytes = 3 + item.path.size() * 2;
        if (hits.size() >= max_hits || bytes + rec_bytes > max_response_bytes - 16) break;
        bytes += rec_bytes;
        hits.push_back(Candidate{std::move(item.path), item.file});
    }
}

} // namespace fx
