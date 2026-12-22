#pragma once
#include "base.hpp"
#include "text.hpp"
#include <compare>

// The names of one NTFS volume, and the in-memory part of a search. No file access happens here.
//
// An entry sits at its MFT record number, so parents are found without a hash table: 16 bytes per
// record plus the UTF-8 name. Memory is taken in 1 MiB chunks from a budget shared by all volumes,
// so growing never copies and the limit is exact.
namespace fx {

inline constexpr size_t chunk_bytes = 1u << 20;

class Budget {
public:
    explicit Budget(size_t limit) : limit_(limit) {}
    bool take(size_t n) {
        size_t used = used_.load();
        do {
            if (n > limit_ - used) return false;
        } while (!used_.compare_exchange_weak(used, used + n));
        return true;
    }
    void give(size_t n) { used_ -= n; }
    size_t free() const { return limit_ - used_.load(); }

private:
    const size_t limit_;
    std::atomic<size_t> used_{0};
};

enum class Applied { ok, malformed, too_large };

class VolumeIndex {
public:
    enum Flag : uint8_t { present = 1, directory = 2, hidden = 4, special = 8 };
    struct Slot {
        uint32_t parent;
        uint32_t name;
        uint16_t sequence;
        uint16_t parent_sequence;
        uint16_t name_bytes;
        uint8_t flags;
    };
    static_assert(sizeof(Slot) == 16);
    static constexpr size_t slots_per_chunk = chunk_bytes / sizeof(Slot);

    VolumeIndex(char drive, DWORDLONG root, Budget& budget) : drive_{drive, ':'}, root_(root), budget_(budget) {}
    ~VolumeIndex() { budget_.give(bytes()); }
    VolumeIndex(const VolumeIndex&) = delete;
    VolumeIndex& operator=(const VolumeIndex&) = delete;

    static constexpr uint32_t record_of(DWORDLONG id) { return static_cast<uint32_t>(id); }
    static constexpr uint16_t sequence_of(DWORDLONG id) { return static_cast<uint16_t>(id >> 48); }

    uint32_t root() const { return record_of(root_); }
    DWORDLONG root_id() const { return root_; }
    std::string_view drive() const { return {drive_, 2}; }
    size_t count() const { return count_; }
    size_t bytes() const { return (slot_chunks_ + names_.size()) * chunk_bytes; }
    uint32_t limit() const { return static_cast<uint32_t>((std::min<size_t>)(slots_.size() * slots_per_chunk, UINT32_MAX)); }

    const Slot* at(uint32_t record) const {
        const size_t c = record / slots_per_chunk;
        if (c >= slots_.size() || !slots_[c]) return nullptr;
        const Slot& s = slots_[c][record % slots_per_chunk];
        return (s.flags & present) != 0 ? &s : nullptr;
    }
    DWORDLONG id_of(uint32_t record, const Slot& s) const { return (static_cast<DWORDLONG>(s.sequence) << 48) | record; }
    Name name_of(const Slot& s) const {
        return {{names_[s.name / chunk_bytes].get() + s.name % chunk_bytes, s.name_bytes}, (s.flags & special) != 0};
    }

    // Applies FSCTL_ENUM_USN_DATA / FSCTL_READ_USN_JOURNAL output (without its leading 8 bytes).
    // A hard-link change does not say whether the name was added or removed: those ids go to `relink`
    // for the caller to ask the file system.
    Applied apply(const unsigned char* p, size_t size, bool changes, std::vector<DWORDLONG>* relink = nullptr) {
        constexpr size_t base = offsetof(USN_RECORD_V2, FileName);
        std::wstring name;
        while (size > 0) {
            if (size < base) return Applied::malformed;
            USN_RECORD_V2 r{};
            memcpy(&r, p, base);
            if (r.MajorVersion != 2 || r.RecordLength < base || r.RecordLength > size || r.FileNameOffset < base ||
                ((r.FileNameOffset | r.FileNameLength) % 2) != 0 ||
                static_cast<size_t>(r.FileNameOffset) + r.FileNameLength > r.RecordLength) {
                return Applied::malformed;
            }
            const DWORD reason = changes ? r.Reason : 0;
            const DWORDLONG id = r.FileReferenceNumber;
            if ((id & 0x0000FFFFFFFFFFFFULL) > UINT32_MAX - 1) return Applied::too_large;
            // Records below 16 are NTFS's own files (the root is one of them).
            if (record_of(id) >= 16) {
                name.resize(r.FileNameLength / 2);
                memcpy(name.data(), p + r.FileNameOffset, r.FileNameLength);
                const bool renamed_away = (reason & USN_REASON_RENAME_OLD_NAME) != 0 &&
                                          (reason & (USN_REASON_RENAME_NEW_NAME | USN_REASON_FILE_DELETE)) == 0;
                const bool linked = (reason & USN_REASON_HARD_LINK_CHANGE) != 0;
                const Slot* old = at(record_of(id));
                const bool known = old && old->sequence == sequence_of(id);
                if ((reason & USN_REASON_FILE_DELETE) != 0) {
                    erase(id);
                } else if (!renamed_away) {
                    if (linked && relink) relink->push_back(id);
                    if (linked && known && (reason & USN_REASON_RENAME_NEW_NAME) == 0) {
                        // Keep the name already held until the file system has been asked.
                    } else if (!set(id, r.ParentFileReferenceNumber, r.FileAttributes, name)) {
                        return Applied::too_large;
                    }
                }
            }
            p += r.RecordLength;
            size -= r.RecordLength;
        }
        return Applied::ok;
    }

    // Points `id` at one of its current links, preferring the one already held.
    bool relink(DWORDLONG id, const std::vector<std::pair<DWORDLONG, std::wstring>>& links) {
        const Slot* s = at(record_of(id));
        if (!s || s->sequence != sequence_of(id) || links.empty()) return true;
        std::string name;
        for (const auto& [parent, wide] : links) {
            if (parent == parent_id(*s) && narrow(wide, name) && name == name_of(*s).text) return true;
        }
        const DWORD attributes = ((s->flags & directory) != 0 ? FILE_ATTRIBUTE_DIRECTORY : 0) |
                                 ((s->flags & hidden) != 0 ? FILE_ATTRIBUTE_HIDDEN : 0);
        return set(id, links.front().first, attributes, links.front().second);
    }

    // Renames and deletions leave unused names behind.
    bool wasteful() const { return dead_ > 4 * chunk_bytes && dead_ > names_.size() * chunk_bytes / 2; }
    // False when the memory limit was reached: the index is no longer whole.
    bool compact() {
        std::vector<std::unique_ptr<char[]>> old;
        old.swap(names_);
        const size_t give = old.size() * chunk_bytes;
        budget_.give(give);
        tail_ = chunk_bytes;
        dead_ = 0;
        for (auto& chunk : slots_) {
            for (size_t i = 0; chunk && i < slots_per_chunk; ++i) {
                Slot& s = chunk[i];
                if ((s.flags & present) == 0) continue;
                const std::string_view text{old[s.name / chunk_bytes].get() + s.name % chunk_bytes, s.name_bytes};
                if (!store(text, s.name)) return false;
            }
        }
        return true;
    }

private:
    static DWORDLONG parent_id(const Slot& s) { return (static_cast<DWORDLONG>(s.parent_sequence) << 48) | s.parent; }

    void erase(DWORDLONG id) {
        const Slot* s = at(record_of(id));
        if (!s) return;
        dead_ += s->name_bytes;
        --count_;
        slots_[record_of(id) / slots_per_chunk][record_of(id) % slots_per_chunk] = Slot{};
    }

    // False only when the memory limit is reached.
    bool set(DWORDLONG id, DWORDLONG parent, DWORD attributes, std::wstring_view wide) {
        const bool usable = !wide.empty() && wide.size() <= 255 && (parent & 0x0000FFFFFFFFFFFFULL) < UINT32_MAX &&
                            std::none_of(wide.begin(), wide.end(), [](wchar_t c) {
                                return c < 32 || wcschr(L"/\\:*?\"<>|", c) != nullptr;
                            });
        if (!usable || !narrow(wide, scratch_)) {
            erase(id);
            return true;
        }
        const uint32_t record = record_of(id);
        const size_t c = record / slots_per_chunk;
        if (c >= slots_.size()) slots_.resize(c + 1);
        if (!slots_[c]) {
            if (!budget_.take(chunk_bytes)) return false;
            slots_[c] = std::make_unique<Slot[]>(slots_per_chunk);
            ++slot_chunks_;
        }
        Slot& s = slots_[c][record % slots_per_chunk];
        const bool had = (s.flags & present) != 0;
        if (!had || name_of(s).text != scratch_) {
            uint32_t at = 0;
            if (!store(scratch_, at)) return false;
            if (had) dead_ += s.name_bytes;
            else ++count_;
            s.name = at;
            s.name_bytes = static_cast<uint16_t>(scratch_.size());
            s.flags = folds_specially(scratch_) ? special : 0;
        }
        s.sequence = sequence_of(id);
        s.parent = record_of(parent);
        s.parent_sequence = sequence_of(parent);
        s.flags = static_cast<uint8_t>(present | (s.flags & special) |
                                       ((attributes & FILE_ATTRIBUTE_DIRECTORY) != 0 ? directory : 0) |
                                       ((attributes & FILE_ATTRIBUTE_HIDDEN) != 0 ? hidden : 0));
        return true;
    }

    bool store(std::string_view text, uint32_t& at) {
        if (tail_ + text.size() > chunk_bytes) {
            if (names_.size() >= 4095 || !budget_.take(chunk_bytes)) return false;
            names_.push_back(std::make_unique_for_overwrite<char[]>(chunk_bytes));
            tail_ = 0;
        }
        memcpy(names_.back().get() + tail_, text.data(), text.size());
        at = static_cast<uint32_t>((names_.size() - 1) * chunk_bytes + tail_);
        tail_ += text.size();
        return true;
    }

    char drive_[2];
    DWORDLONG root_;
    Budget& budget_;
    std::vector<std::unique_ptr<Slot[]>> slots_;
    std::vector<std::unique_ptr<char[]>> names_;
    size_t slot_chunks_ = 0;
    size_t tail_ = chunk_bytes;
    size_t dead_ = 0;
    size_t count_ = 0;
    std::string scratch_;
};

// The words of a search. A word may contain `\`: then its parts must match neighbouring names
// ("work\doc" = a folder ending in "work" with something starting with "doc" in it).
class Words {
public:
    explicit Words(const std::vector<std::string>& words) {
        for (const auto& w : words) {
            std::string s = fold(w);
            std::replace(s.begin(), s.end(), '/', '\\');
            words_.push_back(split(s, '\\'));
        }
    }
    size_t size() const { return words_.size(); }
    uint32_t all() const { return (1u << words_.size()) - 1; }
    const std::vector<std::string>& operator[](size_t i) const { return words_[i]; }

private:
    std::vector<std::vector<std::string>> words_;
};

// Smaller is better. The final order is decided by the app (src-tauri/src/fs/jump.rs); this one only
// has to keep the entries that can come out on top there.
struct Candidate {
    uint64_t key = 0;
    uint32_t volume = 0;
    uint32_t record = 0;
    auto operator<=>(const Candidate&) const = default;
};

inline uint64_t rank_key(bool all_in_name, bool prefix, size_t name_chars, size_t depth, size_t path_bytes) {
    return (static_cast<uint64_t>(!all_in_name) << 41) | (static_cast<uint64_t>(!prefix) << 40) |
           (static_cast<uint64_t>((std::min<size_t>)(name_chars, 1023)) << 24) |
           (static_cast<uint64_t>((std::min<size_t>)(depth, 1023)) << 13) |
           static_cast<uint64_t>((std::min<size_t>)(path_bytes, 8191));
}

// Keeps the best `keep` candidates after `floor` (the last one of the previous round).
class Best {
public:
    Best(size_t keep, const Candidate* floor) : keep_(keep), after_(floor != nullptr) {
        if (floor) floor_ = *floor;
        items_.reserve(keep * 2);
    }
    void push(const Candidate& c) {
        if (after_ && c <= floor_) return;
        if (dropped_ && !(c < cut_)) return;
        items_.push_back(c);
        if (items_.size() >= keep_ * 2) trim();
    }
    // Sorted, best first.
    std::vector<Candidate> take() {
        if (items_.size() > keep_) trim();
        std::sort(items_.begin(), items_.end());
        return std::move(items_);
    }
    bool dropped() const { return dropped_; }

private:
    void trim() {
        const auto last = items_.begin() + static_cast<ptrdiff_t>(keep_ - 1);
        std::nth_element(items_.begin(), last, items_.end());
        cut_ = *last;
        items_.resize(keep_);
        dropped_ = true;
    }
    size_t keep_;
    bool after_;
    bool dropped_ = false;
    Candidate floor_, cut_;
    std::vector<Candidate> items_;
};

// Scans one volume. What is known about a folder (its words, whether it is ignored) is worked out once.
class Scan {
public:
    Scan(const VolumeIndex& index, uint32_t volume, const Words& words, const IgnoreMatcher& ignore,
         const std::vector<std::vector<std::string>>& hints, bool dirs_only)
        : index_(index), volume_(volume), words_(words), ignore_(ignore), hints_(hints), dirs_only_(dirs_only) {}

    // Leaves out a folder the caller may not read, with everything in it.
    void deny(uint32_t record) { denied_.push_back(record); }

    // False when `expired` stopped it: then the candidates are not the best ones.
    bool run(Best& best, Best& near_best, const Expired& expired) {
        const uint32_t limit = index_.limit();
        dirs_.assign(limit, Dir{});
        for (const uint32_t record : denied_) {
            if (record < limit) dirs_[record].state = Dir::out;
        }
        const uint32_t all = words_.all();
        for (uint32_t record = 16; record < limit; ++record) {
            if (record % 8192 == 0 && expired()) return false;
            const VolumeIndex::Slot* s = index_.at(record);
            if (!s) continue;
            const bool dir = (s->flags & VolumeIndex::directory) != 0;
            const Name name = index_.name_of(*s);
            if (!dir && (dirs_only_ || (s->flags & VolumeIndex::hidden) != 0 || name.text.front() == '.')) continue;
            Dir self;
            if (dir) {
                self = folder(record);
            } else {
                self = folder(s->parent);
                if (self.state != Dir::in || !parent_matches(*s)) continue;
                if (self.words != all) self.words = static_cast<uint16_t>(self.words | matches(name, s->parent, all & ~self.words));
                ++self.depth;
                self.path_bytes = static_cast<uint16_t>(self.path_bytes + 1 + name.text.size());
                if (self.path_bytes > max_path_bytes) continue;
            }
            if (self.state != Dir::in || self.words != all) continue;
            if (!dir && ignored(name, s->parent, self.depth + 1u)) continue;
            bool in_name = true, prefix = false;
            for (size_t i = 0; i < words_.size() && in_name; ++i) {
                const size_t pos = words_[i].size() == 1 ? find_ci(name, words_[i][0]) : std::string_view::npos;
                in_name = pos != std::string_view::npos;
                prefix |= pos == 0;
            }
            const auto chars = std::count_if(name.text.begin(), name.text.end(),
                                             [](char c) { return (static_cast<unsigned char>(c) & 0xC0) != 0x80; });
            const Candidate c{rank_key(in_name, in_name && prefix, static_cast<size_t>(chars), self.depth, self.path_bytes),
                              volume_, record};
            best.push(c);
            if (self.near_hint) near_best.push(c);
        }
        return true;
    }

private:
    struct Dir {
        enum State : uint8_t { unknown = 0, in, out };
        uint16_t words = 0;
        uint16_t path_bytes = 0;
        uint16_t depth = 0;
        State state = unknown;
        bool near_hint = false;
    };

    bool parent_matches(const VolumeIndex::Slot& s) const {
        if (s.parent == index_.root()) return s.parent_sequence == VolumeIndex::sequence_of(index_.root_id());
        const auto* p = index_.at(s.parent);
        return p && p->sequence == s.parent_sequence && (p->flags & VolumeIndex::directory) != 0;
    }

    Dir folder(uint32_t record) {
        chain_.clear();
        uint32_t cur = record;
        while (cur >= dirs_.size() || dirs_[cur].state == Dir::unknown) {
            if (cur >= dirs_.size()) return Dir{0, 0, 0, Dir::out, false};
            if (cur == index_.root()) {
                Dir& root = dirs_[cur];
                root.words = static_cast<uint16_t>(matches({index_.drive()}, cur, words_.all()));
                root.path_bytes = 2;
                root.state = ignored({index_.drive()}, cur, 1) ? Dir::out : Dir::in;
                break;
            }
            const auto* s = index_.at(cur);
            // The depth limit also ends a loop of parents, which a stale entry could form.
            if (!s || !parent_matches(*s) || chain_.size() >= max_depth) {
                dirs_[cur].state = Dir::out;
                break;
            }
            chain_.push_back(cur);
            cur = s->parent;
        }
        Dir d = dirs_[cur];
        while (!chain_.empty()) {
            const uint32_t child = chain_.back();
            chain_.pop_back();
            if (d.state == Dir::in) {
                const auto* s = index_.at(child);
                const Name name = index_.name_of(*s);
                const size_t bytes = d.path_bytes + 1u + name.text.size();
                d.words = static_cast<uint16_t>(d.words | matches(name, s->parent, words_.all() & ~d.words));
                ++d.depth;
                d.path_bytes = static_cast<uint16_t>(bytes);
                d.near_hint = d.near_hint || hinted(name, s->parent, d.depth);
                if (bytes > max_path_bytes || d.depth >= max_depth || ignored(name, s->parent, d.depth + 1u)) d.state = Dir::out;
            }
            dirs_[child] = d;
        }
        return d;
    }

    // The name `up` levels above an entry whose parent is `parent` (1 = the parent itself).
    bool above(uint32_t parent, size_t up, Name& out) const {
        uint32_t cur = parent;
        for (; up > 1; --up) {
            const auto* s = cur == index_.root() ? nullptr : index_.at(cur);
            if (!s) return false;
            cur = s->parent;
        }
        if (cur == index_.root()) {
            out = {index_.drive()};
            return true;
        }
        const auto* s = index_.at(cur);
        if (s) out = index_.name_of(*s);
        return s != nullptr;
    }

    // Which of `wanted` match at this name. For the drive itself `parent` is the root.
    uint32_t matches(Name name, uint32_t parent, uint32_t wanted) const {
        uint32_t found = 0;
        for (size_t i = 0; i < words_.size(); ++i) {
            if ((wanted & (1u << i)) == 0) continue;
            const auto& parts = words_[i];
            if (parts.size() == 1) {
                if (find_ci(name, parts[0]) != std::string_view::npos) found |= 1u << i;
                continue;
            }
            if (name.text.data() == index_.drive().data() || !prefix_ci(name, parts.back())) continue;
            bool ok = true;
            for (size_t up = 1; ok && up < parts.size(); ++up) {
                const std::string& part = parts[parts.size() - 1 - up];
                Name n;
                const bool first = up + 1 == parts.size();
                ok = above(parent, up, n) && (first ? suffix_ci(n, part) : equal_ci(n, part));
            }
            if (ok) found |= 1u << i;
        }
        return found;
    }

    bool ignored(Name name, uint32_t parent, size_t components) const {
        const std::string folded = name.special ? fold(name.text) : lowered(name.text);
        return ignore_.skips(folded, components, [&](size_t i) {
            Name n;
            if (i + 1 == components) return folded;
            return above(parent, components - 1 - i, n) ? fold(n.text) : std::string{};
        });
    }
    static std::string lowered(std::string_view s) {
        std::string out(s);
        std::transform(out.begin(), out.end(), out.begin(), lower_ascii);
        return out;
    }

    bool hinted(Name name, uint32_t parent, size_t depth) const {
        for (const auto& hint : hints_) {
            // hint[0] is the drive.
            if (hint.size() != depth + 1 || !equal_ci(name, hint.back()) || hint[0] != fold(index_.drive())) continue;
            bool ok = true;
            for (size_t up = 1; ok && up < depth; ++up) {
                Name n;
                ok = above(parent, up, n) && equal_ci(n, hint[depth - up]);
            }
            if (ok) return true;
        }
        return false;
    }

    const VolumeIndex& index_;
    uint32_t volume_;
    const Words& words_;
    const IgnoreMatcher& ignore_;
    const std::vector<std::vector<std::string>>& hints_;
    bool dirs_only_;
    std::vector<uint32_t> denied_;
    std::vector<Dir> dirs_;
    std::vector<uint32_t> chain_;
};

// Where an entry is, copied out so that it can be checked on the disk without holding the index.
struct Location {
    struct Step {
        DWORDLONG id = 0;
        std::wstring name;
    };
    std::vector<Step> folders; // below the root, outermost first
    Step leaf;
    bool file = false;
    std::string path;
};

inline bool locate(const VolumeIndex& index, uint32_t record, Location& out) {
    out = Location{};
    const auto* s = index.at(record);
    if (!s) return false;
    out.file = (s->flags & VolumeIndex::directory) == 0;
    std::vector<uint32_t> chain{record};
    for (uint32_t cur = s->parent; cur != index.root(); cur = index.at(cur)->parent) {
        if (!index.at(cur) || chain.size() > max_depth) return false;
        chain.push_back(cur);
    }
    out.path = index.drive();
    for (size_t i = chain.size(); i-- > 0;) {
        const auto* node = index.at(chain[i]);
        Location::Step step;
        step.id = index.id_of(chain[i], *node);
        const std::string_view name = index.name_of(*node).text;
        if (!widen(name, step.name)) return false;
        out.path += '\\';
        out.path += name;
        if (i == 0) out.leaf = std::move(step);
        else out.folders.push_back(std::move(step));
    }
    return true;
}

} // namespace fx
