#include "catalog.hpp"
#include "access.hpp"
#include <chrono>
#include <map>
#include <mutex>
#include <semaphore>
#include <shared_mutex>

namespace fx {

HANDLE stop_event = nullptr;

namespace {

struct Volume {
    std::wstring guid;
    VolumeIndex index;
    DWORDLONG journal = 0;
    USN cursor = 0;
    std::atomic_bool behind{false}; // changes are still being read, so it does not answer yet
    std::timed_mutex updating;  // one reader of the journal at a time
    std::shared_mutex lock;     // protects `index`, held only briefly by the writer
    Volume(std::wstring g, char drive, DWORDLONG root, Budget& budget) : guid(std::move(g)), index(drive, root, budget) {}
};

enum class State { building, ready, too_large, unsupported, failed };

struct Drive {
    std::wstring guid;
    State state = State::building;
    std::shared_ptr<Volume> volume;
    ULONGLONG retry_at = 0;
    ULONGLONG ready_since = 0;
    ULONGLONG backoff = 0;
};

constexpr ULONGLONG second = 1000;
constexpr ULONGLONG minute = 60 * second;
constexpr ULONGLONG hour = 60 * minute;

Budget memory(max_index_bytes);
std::mutex catalog_lock;
std::map<char, Drive> catalog;
// Each search needs memory in proportion to the volume, so only a few run at once.
std::counting_semaphore<2> searching(2);

HANDLE maintenance_event() {
    static const HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    return event;
}

uint32_t bit(char drive) { return 1u << (drive - 'A'); }

// The volume behind a drive letter, as the current thread's user sees it. Empty unless fixed NTFS.
std::wstring identify(char drive) {
    const wchar_t root[] = {static_cast<wchar_t>(drive), L':', L'\\', L'\0'};
    wchar_t guid[64]{};
    wchar_t fs[32]{};
    if (GetDriveTypeW(root) != DRIVE_FIXED || !GetVolumeNameForVolumeMountPointW(root, guid, 64) ||
        !GetVolumeInformationW(guid, nullptr, 0, nullptr, nullptr, nullptr, fs, 32) || _wcsicmp(fs, L"NTFS") != 0) {
        return {};
    }
    return guid;
}

Handle open_volume(const std::wstring& guid) {
    // Without the trailing backslash this is the volume itself. Read only.
    return Handle(CreateFileW(guid.substr(0, guid.size() - 1).c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, 0, nullptr));
}

using Buffer = std::vector<unsigned char>;

bool query_journal(HANDLE disk, USN_JOURNAL_DATA_V0& j) {
    DWORD n = 0;
    return DeviceIoControl(disk, FSCTL_QUERY_USN_JOURNAL, nullptr, 0, &j, sizeof(j), &n, nullptr) != 0 && n >= sizeof(j);
}

enum class Progress { current, behind, lost };

// Applies the journal up to where it ended at the start. `lost` means the volume must be read again.
Progress catch_up(Volume& v, HANDLE disk, Buffer& buf, ULONGLONG deadline) {
    USN_JOURNAL_DATA_V0 j{};
    if (!query_journal(disk, j) || j.UsnJournalID != v.journal || v.cursor < (std::max)(j.FirstUsn, j.LowestValidUsn) ||
        v.cursor > j.NextUsn) {
        return Progress::lost;
    }
    constexpr DWORD reasons = USN_REASON_FILE_CREATE | USN_REASON_FILE_DELETE | USN_REASON_RENAME_OLD_NAME | USN_REASON_RENAME_NEW_NAME |
                              USN_REASON_BASIC_INFO_CHANGE | USN_REASON_HARD_LINK_CHANGE | USN_REASON_REPARSE_POINT_CHANGE;
    std::vector<DWORDLONG> relink;
    std::vector<std::pair<DWORDLONG, std::wstring>> links;
    while (v.cursor < j.NextUsn) {
        if (stopping() || GetTickCount64() >= deadline) return Progress::behind;
        READ_USN_JOURNAL_DATA_V0 in{v.cursor, reasons, FALSE, 0, 0, v.journal};
        DWORD n = 0;
        if (!DeviceIoControl(disk, FSCTL_READ_USN_JOURNAL, &in, sizeof(in), buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr) ||
            n < sizeof(USN)) {
            return Progress::lost;
        }
        USN next = 0;
        memcpy(&next, buf.data(), sizeof(next));
        if (next <= v.cursor) return Progress::lost;
        relink.clear();
        {
            std::unique_lock guard(v.lock);
            if (v.index.apply(buf.data() + sizeof(USN), n - sizeof(USN), true, &relink) != Applied::ok) return Progress::lost;
            if (v.index.wasteful() && !v.index.compact()) return Progress::lost;
        }
        std::sort(relink.begin(), relink.end());
        relink.erase(std::unique(relink.begin(), relink.end()), relink.end());
        for (const DWORDLONG id : relink) {
            if (stopping()) return Progress::behind;
            if (!links_of(disk, id, links)) continue;
            std::unique_lock guard(v.lock);
            if (!v.index.relink(id, links)) return Progress::lost;
        }
        v.cursor = next;
    }
    return Progress::current;
}

State build(char drive, const std::wstring& guid, Buffer& buf, std::shared_ptr<Volume>& out) {
    const Handle root(CreateFileW(guid.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                                  OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr));
    BY_HANDLE_FILE_INFORMATION info{};
    const Handle disk = open_volume(guid);
    if (!root.valid() || !disk.valid() || !GetFileInformationByHandle(root.get(), &info)) return State::failed;

    USN_JOURNAL_DATA_V0 j{};
    if (!query_journal(disk.get(), j)) {
        const DWORD error = GetLastError();
        const bool none = error == ERROR_JOURNAL_NOT_ACTIVE || error == ERROR_JOURNAL_DELETE_IN_PROGRESS || error == ERROR_INVALID_FUNCTION;
        return none ? State::unsupported : State::failed;
    }
    // The size of the table says early that a volume cannot fit.
    NTFS_VOLUME_DATA_BUFFER ntfs{};
    DWORD n = 0;
    if (DeviceIoControl(disk.get(), FSCTL_GET_NTFS_VOLUME_DATA, nullptr, 0, &ntfs, sizeof(ntfs), &n, nullptr) &&
        ntfs.BytesPerFileRecordSegment != 0) {
        const auto records = static_cast<ULONGLONG>(ntfs.MftValidDataLength.QuadPart) / ntfs.BytesPerFileRecordSegment;
        if (records * sizeof(VolumeIndex::Slot) > memory.free()) return State::too_large;
    }

    auto v = std::make_shared<Volume>(guid, drive, (static_cast<DWORDLONG>(info.nFileIndexHigh) << 32) | info.nFileIndexLow, memory);
    v->journal = j.UsnJournalID;
    v->cursor = j.NextUsn;
    MFT_ENUM_DATA_V0 in{0, 0, MAXLONGLONG};
    for (;;) {
        if (stopping()) return State::building;
        if (!DeviceIoControl(disk.get(), FSCTL_ENUM_USN_DATA, &in, sizeof(in), buf.data(), static_cast<DWORD>(buf.size()), &n, nullptr)) {
            if (GetLastError() == ERROR_HANDLE_EOF) break;
            return State::failed;
        }
        DWORDLONG next = 0;
        if (n < sizeof(next)) return State::failed;
        memcpy(&next, buf.data(), sizeof(next));
        const Applied applied = v->index.apply(buf.data() + sizeof(next), n - sizeof(next), false);
        if (applied == Applied::too_large) return State::too_large;
        if (applied != Applied::ok || next <= in.StartFileReferenceNumber) return State::failed;
        in.StartFileReferenceNumber = next;
    }
    if (catch_up(*v, disk.get(), buf, MAXULONGLONG) != Progress::current) return State::failed;
    out = std::move(v);
    return State::ready;
}

// Called with catalog_lock held.
void lose(Drive& d) {
    const ULONGLONG now = GetTickCount64();
    // A volume that keeps being lost right after it was read is left alone for a while.
    d.backoff = now - d.ready_since > 10 * minute ? 0 : (std::min)((std::max)(d.backoff * 2, 30 * second), hour);
    d.retry_at = now + d.backoff;
    d.volume.reset();
    d.state = d.backoff == 0 ? State::building : State::failed;
}

std::vector<std::pair<char, std::shared_ptr<Volume>>> ready_volumes() {
    std::vector<std::pair<char, std::shared_ptr<Volume>>> out;
    std::lock_guard guard(catalog_lock);
    for (const auto& [drive, d] : catalog) {
        if (d.state == State::ready) out.emplace_back(drive, d.volume);
    }
    return out;
}

} // namespace

void request_maintenance() { SetEvent(maintenance_event()); }

void survey() {
    std::map<char, std::wstring> found;
    const DWORD letters = GetLogicalDrives();
    for (char c = 'A'; c <= 'Z'; ++c) {
        if ((letters & bit(c)) == 0) continue;
        if (auto guid = identify(c); !guid.empty()) found.emplace(c, std::move(guid));
    }
    std::lock_guard guard(catalog_lock);
    std::erase_if(catalog, [&](const auto& entry) {
        const auto it = found.find(entry.first);
        return it == found.end() || it->second != entry.second.guid;
    });
    for (auto& [c, guid] : found) catalog.try_emplace(c).first->second.guid = std::move(guid);
}

void maintain() {
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    Buffer buf(256 * 1024);
    const HANDLE events[] = {stop_event, maintenance_event()};
    do {
        survey();
        catch_up_all(MAXULONGLONG);
        for (;;) {
            char drive = 0;
            std::wstring guid;
            {
                std::lock_guard guard(catalog_lock);
                for (auto& [c, d] : catalog) {
                    if (d.state != State::ready && GetTickCount64() >= d.retry_at) {
                        // A retry of a volume that did not fit is not worth waiting for: the client keeps its own index.
                        if (d.state != State::too_large) d.state = State::building;
                        drive = c;
                        guid = d.guid;
                        break;
                    }
                }
            }
            if (drive == 0 || stopping()) break;
            std::shared_ptr<Volume> built;
            State state = State::failed;
            try {
                state = build(drive, guid, buf, built);
            } catch (const std::bad_alloc&) {
                state = State::too_large;
            }
            std::lock_guard guard(catalog_lock);
            const auto it = catalog.find(drive);
            if (it == catalog.end() || it->second.guid != guid) continue;
            Drive& d = it->second;
            const ULONGLONG now = GetTickCount64();
            d.state = state;
            d.volume = std::move(built);
            if (state == State::ready) {
                d.ready_since = now;
            } else {
                d.backoff = state == State::too_large     ? 6 * hour
                            : state == State::unsupported ? hour
                                                          : (std::min)((std::max)(d.backoff * 2, 30 * second), hour);
                d.retry_at = now + d.backoff;
            }
        }
    } while (WaitForMultipleObjects(2, events, FALSE, INFINITE) == WAIT_OBJECT_0 + 1);
}

void catch_up_all(ULONGLONG deadline) {
    Buffer buf;
    for (const auto& [drive, v] : ready_volumes()) {
        std::unique_lock updating(v->updating, std::defer_lock);
        const ULONGLONG now = GetTickCount64();
        if (!updating.try_lock_for(std::chrono::milliseconds(deadline > now ? (std::min)(deadline - now, minute) : 0))) {
            v->behind = true;
            continue;
        }
        if (buf.empty()) buf.resize(128 * 1024);
        const Handle disk = open_volume(v->guid);
        const Progress progress = disk.valid() ? catch_up(*v, disk.get(), buf, deadline) : Progress::lost;
        v->behind = progress == Progress::behind;
        if (progress == Progress::behind) request_maintenance();
        if (progress != Progress::lost) continue;
        std::lock_guard guard(catalog_lock);
        const auto it = catalog.find(drive);
        if (it != catalog.end() && it->second.volume == v) lose(it->second);
        request_maintenance();
    }
}

void status(Answer& answer) {
    std::map<char, std::pair<std::wstring, State>> copy;
    {
        std::lock_guard guard(catalog_lock);
        for (const auto& [drive, d] : catalog) {
            const bool behind = d.volume && d.volume->behind;
            copy.emplace(drive, std::pair{d.guid, behind ? State::building : d.state});
        }
    }
    for (const auto& [drive, entry] : copy) {
        // The caller's letter must lead to the same volume.
        if (identify(drive) != entry.first) continue;
        if (entry.second == State::ready) answer.ready |= bit(drive);
        if (entry.second == State::building) answer.building |= bit(drive);
        if (entry.second == State::too_large) answer.too_large |= bit(drive);
    }
}

void search(const Query& q, Answer& answer, const Expired& expired) {
    status(answer);
    auto volumes = ready_volumes();
    std::erase_if(volumes, [&](const auto& v) { return (answer.ready & bit(v.first)) == 0; });
    if (volumes.empty()) return;
    while (!searching.try_acquire_for(std::chrono::milliseconds(20))) {
        if (expired()) return;
    }
    struct Release {
        ~Release() { searching.release(); }
    } release;

    const Words words(q.words);
    const IgnoreMatcher ignore(q.ignores);
    std::vector<std::vector<std::string>> hints;
    for (const auto& hint : q.hints) {
        std::string s = fold(hint);
        std::replace(s.begin(), s.end(), '/', '\\');
        while (!s.empty() && s.back() == '\\') s.pop_back();
        hints.push_back(split(s, '\\'));
    }
    std::vector<Scan> scans;
    std::vector<Access> access;
    scans.reserve(volumes.size());
    access.reserve(volumes.size());
    for (uint32_t i = 0; i < volumes.size(); ++i) {
        scans.emplace_back(volumes[i].second->index, i, words, ignore, hints, q.op == 2);
        access.emplace_back(volumes[i].second->guid, volumes[i].second->index.root_id());
    }

    // The scan only looks at names in memory. What the caller may see is then checked on the disk, best
    // first, until enough is found. If too much was hidden, scan again for what comes after.
    constexpr size_t keep = 4096;
    constexpr size_t near_hits = 64;
    // The app shows 100. Looking at a cold disk can take 10 ms per hit, so after a second this many will do.
    constexpr size_t enough_hits = 128;
    const ULONGLONG hurry_at = GetTickCount64() + second;
    size_t bytes = 0;
    std::unordered_set<uint64_t> seen;
    Location where;
    enum class Step { next, full, expired };
    const auto check = [&](const Candidate& c) {
        if (expired()) return Step::expired;
        if (answer.hits.size() >= enough_hits && GetTickCount64() >= hurry_at) return Step::full;
        if (!seen.insert((static_cast<uint64_t>(c.volume) << 32) | c.record).second) return Step::next;
        Volume& v = *volumes[c.volume].second;
        {
            std::shared_lock guard(v.lock);
            if (!locate(v.index, c.record, where)) return Step::next;
        }
        if (!access[c.volume].visible(where)) return Step::next;
        bytes += where.path.size() + 3;
        if (answer.hits.size() >= max_hits || bytes > max_response_bytes - response_header) return Step::full;
        answer.hits.push_back({std::move(where.path), where.file});
        return Step::next;
    };

    Candidate floor;
    for (bool first = true;; first = false) {
        Best best(keep, first ? nullptr : &floor);
        Best near_best(near_hits * 4, nullptr);
        for (uint32_t i = 0; i < volumes.size(); ++i) {
            for (const DWORDLONG id : access[i].denied()) scans[i].deny(VolumeIndex::record_of(id));
            std::shared_lock guard(volumes[i].second->lock);
            if (!scans[i].run(best, near_best, expired)) return;
        }
        if (first) {
            for (const auto& c : near_best.take()) {
                if (answer.hits.size() >= near_hits) break;
                if (check(c) == Step::expired) return;
            }
        }
        const auto candidates = best.take();
        for (const auto& c : candidates) {
            const Step step = check(c);
            if (step == Step::expired) return;
            if (step == Step::full) {
                answer.complete = answer.ready;
                return;
            }
        }
        if (!best.dropped() || candidates.empty()) break;
        floor = candidates.back();
    }
    answer.complete = answer.ready;
}

} // namespace fx
