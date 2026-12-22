#include "protocol.hpp"
#include "synthetic.hpp"
#include <iostream>

using namespace fx;

namespace {

int failures = 0;

void check(bool ok, const char* what) {
    if (ok) return;
    std::cerr << "FAIL: " << what << "\n";
    ++failures;
}

constexpr DWORD dir = FILE_ATTRIBUTE_DIRECTORY;
constexpr DWORD file = FILE_ATTRIBUTE_NORMAL;

struct Fixture {
    Budget budget{64u << 20};
    VolumeIndex index{'C', synthetic_root, budget};
    std::vector<DWORDLONG> relinked;

    Applied change(uint32_t record, DWORDLONG parent, DWORD reason, DWORD attributes, std::wstring_view name, uint16_t sequence = 1) {
        std::vector<unsigned char> buf;
        push_record(buf, file_id(record, sequence), parent, reason, attributes, name);
        return index.apply(buf.data(), buf.size(), true, &relinked);
    }
    void add(uint32_t record, DWORDLONG parent, DWORD attributes, std::wstring_view name) {
        check(change(record, parent, USN_REASON_FILE_CREATE, attributes, name) == Applied::ok, "add");
    }
    std::string path(uint32_t record) const {
        Location where;
        return locate(index, record, where) ? where.path : "";
    }

    struct Options {
        std::vector<std::string> ignores;
        std::vector<std::vector<std::string>> hints;
        bool dirs_only = false;
        size_t keep = 100;
        std::vector<uint32_t> denied;
    };
    // Every match, best first, going through as many rounds as needed.
    std::vector<std::string> search(const std::vector<std::string>& q, const Options& o) const {
        const Words words(q);
        const IgnoreMatcher ignore(o.ignores);
        Scan scan(index, 0, words, ignore, o.hints, o.dirs_only);
        for (const uint32_t d : o.denied) scan.deny(d);
        std::vector<std::string> out;
        Candidate floor;
        for (bool first = true;; first = false) {
            Best best(o.keep, first ? nullptr : &floor), near_best(10, nullptr);
            check(scan.run(best, near_best, [] { return false; }), "scan finishes");
            const auto found = best.take();
            for (const auto& c : found) out.push_back(path(c.record));
            if (!best.dropped() || found.empty()) return out;
            floor = found.back();
        }
    }
    std::vector<std::string> search(const std::vector<std::string>& q) const { return search(q, Options{}); }
};

using Paths = std::vector<std::string>;

void test_text() {
    std::string out;
    std::wstring wide;
    check(narrow(L"請求書.pdf", out) && widen(out, wide) && wide == L"請求書.pdf", "UTF-8 round trip");
    check(!narrow(std::wstring(L"a\xD800", 2), out), "unpaired surrogate refused");
    check(fold("ÀBC") == "àbc" && folds_specially("À") && !folds_specially("請求A"), "fold");
    check(find_ci({"Hello.TXT"}, "txt") == 6 && find_ci({"ab"}, "abc") == std::string_view::npos, "find ASCII");
    check(find_ci({"xÉcole", true}, "école") != std::string_view::npos, "find with special folding");
    check(glob("*.tmp", "a.tmp") && glob("a?c", "abc") && glob("?", "請") && !glob("??", "請") && !glob("a?", "a"), "glob");
    check(glob("*請*", "あ請い") && glob("", "") && glob("*", "") && !glob("a*b", "acd"), "glob runs");
}

void test_protocol() {
    Query q, back;
    std::vector<unsigned char> wire;
    check(encode_request(q, wire) && decode_request(wire.data(), wire.size(), back) && back.op == 0, "status request");
    wire.push_back(0);
    check(!decode_request(wire.data(), wire.size(), back), "trailing byte refused");
    q = {2, {"work", "請求書"}, {".*"}, {"C:\\Users"}};
    check(encode_request(q, wire) && decode_request(wire.data(), wire.size(), back), "search request");
    check(back.op == 2 && back.words == q.words && back.ignores == q.ignores && back.hints == q.hints, "search request fields");
    for (size_t n = 0; n < wire.size(); ++n) {
        std::vector<unsigned char> cut(wire.begin(), wire.begin() + static_cast<ptrdiff_t>(n));
        cut.reserve(1);
        check(!decode_request(cut.data(), n, back), "cut request refused");
    }
    const auto refused = [&](size_t at, unsigned char value, const char* what) {
        auto bad = wire;
        bad[at] = value;
        check(!decode_request(bad.data(), bad.size(), back), what);
    };
    refused(3, '2', "older protocol refused");
    refused(8, 3, "unknown operation refused");
    refused(9, 0, "search without words refused");
    refused(14, '\n', "control character refused");
    refused(14, 0xFF, "invalid UTF-8 refused");
    Answer a, b;
    a.ready = 4;
    a.building = 8;
    a.too_large = 16;
    a.complete = 4;
    a.hits = {{"C:\\a", false}, {"C:\\請.txt", true}};
    auto response = encode_response(a);
    check(decode_response(response, b) && b.ready == 4 && b.building == 8 && b.too_large == 16 && b.complete == 4 && b.hits.size() == 2 &&
              b.hits[1].file && b.hits[1].path == a.hits[1].path,
          "response round trip");
    response.pop_back();
    check(!decode_response(response, b), "cut response refused");
}

void test_records() {
    Fixture f;
    f.add(100, synthetic_root, dir, L"docs");
    f.add(101, file_id(100), file, L"hello.txt");
    check(f.path(101) == "C:\\docs\\hello.txt" && f.index.count() == 2, "path from records");
    f.add(9, synthetic_root, file, L"$Secure");
    check(f.index.count() == 2, "NTFS's own records are skipped");

    f.change(101, file_id(100), USN_REASON_RENAME_OLD_NAME, file, L"hello.txt");
    check(f.path(101) == "C:\\docs\\hello.txt", "old name alone changes nothing");
    f.change(101, synthetic_root, USN_REASON_RENAME_OLD_NAME | USN_REASON_RENAME_NEW_NAME, file, L"moved.txt");
    check(f.path(101) == "C:\\moved.txt", "renamed and moved");
    f.change(101, synthetic_root, USN_REASON_BASIC_INFO_CHANGE, file | FILE_ATTRIBUTE_HIDDEN, L"moved.txt");
    check(f.search({"moved"}).empty(), "hidden files are not searched");

    // The record of a deleted file is used again with the next sequence number.
    f.change(100, synthetic_root, USN_REASON_FILE_DELETE | USN_REASON_CLOSE, dir, L"docs");
    f.change(100, synthetic_root, USN_REASON_FILE_CREATE, dir, L"other", 2);
    f.add(102, file_id(100), file, L"orphan.txt");
    check(f.search({"orphan"}).empty(), "a child of the former folder is not shown in the new one");
    check(f.search({"other"}) == Paths{"C:\\other"}, "reused record");

    std::vector<unsigned char> buf;
    push_record(buf, file_id(200), synthetic_root, 0, file, L"v3", 3);
    check(f.index.apply(buf.data(), buf.size(), true) == Applied::malformed, "other record versions refused");
    buf.assign(16, 0);
    check(f.index.apply(buf.data(), buf.size(), true) == Applied::malformed, "cut record refused");
    f.add(103, synthetic_root, file, std::wstring(L"bad\xD800", 4));
    check(!f.index.at(103), "names that are not valid UTF-16 are left out");
}

void test_hard_links() {
    Fixture f;
    f.add(100, synthetic_root, dir, L"a");
    f.add(101, synthetic_root, dir, L"b");
    f.add(102, file_id(100), file, L"kept.txt");
    f.change(102, file_id(101), USN_REASON_HARD_LINK_CHANGE, file, L"gone.txt");
    check(f.path(102) == "C:\\a\\kept.txt" && f.relinked == std::vector<DWORDLONG>{file_id(102)}, "a link change does not replace the name");
    f.index.relink(file_id(102), {{file_id(101), L"other.txt"}, {file_id(100), L"kept.txt"}});
    check(f.path(102) == "C:\\a\\kept.txt", "the held name stays while it exists");
    f.index.relink(file_id(102), {{file_id(101), L"other.txt"}});
    check(f.path(102) == "C:\\b\\other.txt", "the remaining link takes over");
    f.change(102, file_id(101), USN_REASON_HARD_LINK_CHANGE | USN_REASON_FILE_DELETE, file, L"other.txt");
    check(!f.index.at(102), "gone with the last link");
}

void test_memory() {
    {
        Budget small{2 * chunk_bytes};
        VolumeIndex index('C', synthetic_root, small);
        std::vector<unsigned char> buf;
        push_record(buf, file_id(100), synthetic_root, 0, file, L"a");
        check(index.apply(buf.data(), buf.size(), false) == Applied::ok && index.bytes() == 2 * chunk_bytes, "two chunks");
        buf.clear();
        push_record(buf, file_id(100 + VolumeIndex::slots_per_chunk), synthetic_root, 0, file, L"b");
        check(index.apply(buf.data(), buf.size(), false) == Applied::too_large, "limit reached");
        VolumeIndex other('D', synthetic_root, small);
        buf.clear();
        push_record(buf, file_id(100), synthetic_root, 0, file, L"a");
        check(other.apply(buf.data(), buf.size(), false) == Applied::too_large, "the limit is for all volumes together");
    }
    Fixture f;
    f.add(100, synthetic_root, dir, L"start");
    for (int i = 0; i < 60'000; ++i) {
        f.change(100, synthetic_root, USN_REASON_RENAME_NEW_NAME, dir, std::wstring(200, L'x') + std::to_wstring(i));
        if (f.index.wasteful()) check(f.index.compact(), "compact");
    }
    check(f.index.bytes() < 12 * chunk_bytes, "unused names are given back");
    check(f.path(100) == "C:\\" + std::string(200, 'x') + "59999", "name kept by compaction");
}

void test_search() {
    Fixture f;
    f.add(100, synthetic_root, dir, L"Work");
    f.add(101, synthetic_root, dir, L"Windows");
    f.add(102, file_id(100), dir, L"docs");
    f.add(103, file_id(102), file, L"Report 2024.txt");
    f.add(104, file_id(102), file, L"report.txt");
    f.add(105, file_id(101), file, L"report.log");
    f.add(106, file_id(102), file, L".report");
    f.add(107, file_id(100), dir, L"node_modules");
    f.add(108, file_id(107), file, L"report.js");
    f.add(109, file_id(102), file, L"請求書.pdf");
    f.add(110, synthetic_root, dir, L"homework");
    f.add(111, file_id(110), dir, L"documents");

    Fixture::Options o;
    o.ignores = {".*", "node_modules", "?:\\Windows", "# comment"};
    check(f.search({"report"}, o) == Paths{"C:\\Work\\docs\\report.txt", "C:\\Work\\docs\\Report 2024.txt"}, "siblings, without what is ignored");
    check(f.search({"REPORT", "docs"}, o).size() == 2, "a word may match a folder above");
    check(f.search({"請求"}, o) == Paths{"C:\\Work\\docs\\請求書.pdf"}, "Japanese");
    check(f.search({"report", "missing"}, o).empty(), "every word must match");
    check(f.search({"work\\doc"}, o).front() == "C:\\Work\\docs", "separator between neighbours");
    check(f.search({"work/doc"}, o).size() == 5, "end of one name, start of the next, and everything inside");
    check(f.search({"\\report."}, o) == Paths{"C:\\Work\\docs\\report.txt"}, "leading separator: the name starts with it");
    check(f.search({"docs\\"}, o).size() == 3, "trailing separator: what is inside");
    check(f.search({"c:\\work"}, o).size() == 5, "from the drive");
    o.dirs_only = true;
    check(f.search({"work"}, o) == Paths{"C:\\Work", "C:\\homework", "C:\\Work\\docs", "C:\\homework\\documents"}, "folders only, names first");
    o.dirs_only = false;
    o.ignores.push_back("C:/work/docs/");
    check(f.search({"report"}, o).empty(), "ignored path covers what is below");
    o.ignores = {"C:\\"};
    check(f.search({"work"}, o).empty(), "a whole drive can be ignored");

    o = {};
    o.denied = {102};
    check(f.search({"report"}, o) == Paths{"C:\\Work\\node_modules\\report.js", "C:\\Windows\\report.log"}, "denied folders hide what is below");

    const Words words({"report"});
    const IgnoreMatcher none({});
    const std::vector<std::vector<std::string>> hints{{"c:", "windows"}};
    Scan scan(f.index, 0, words, none, hints, false);
    Best best(10, nullptr), near_best(10, nullptr);
    check(scan.run(best, near_best, [] { return false; }), "scan");
    const auto near_found = near_best.take();
    check(near_found.size() == 1 && near_found[0].record == 105, "entries below a hinted folder are kept apart");
    check(!scan.run(best, near_best, [] { return true; }), "a stopped scan says so");
}

void test_rounds() {
    Fixture f;
    f.add(100, synthetic_root, dir, L"many");
    for (uint32_t i = 0; i < 1000; ++i) f.add(1000 + i, file_id(100), file, L"item" + std::to_wstring(i));
    Fixture::Options o;
    const auto all = f.search({"item"}, o);
    check(all.size() == 1000 && std::unordered_set<std::string>(all.begin(), all.end()).size() == 1000, "rounds return every match once");
    o.keep = 5000;
    check(f.search({"item"}, o) == all, "rounds keep the order");
}

} // namespace

int main() {
    test_text();
    test_protocol();
    test_records();
    test_hard_links();
    test_memory();
    test_search();
    test_rounds();
    if (failures > 0) {
        std::cerr << failures << " check(s) failed\n";
        return 1;
    }
    std::cout << "Index unit tests passed\n";
    return 0;
}
