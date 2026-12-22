#include "logic.hpp"
#include <iostream>
#include <string>

namespace {

int failures = 0;

void check(bool cond, const char* msg) {
    if (!cond) {
        std::cerr << "FAIL: " << msg << "\n";
        ++failures;
    }
}

void push_usn_v2(std::vector<unsigned char>& buf, DWORDLONG frn, DWORDLONG parent, DWORD reason,
                 DWORD attrs, const std::wstring& name, WORD major = 2, WORD extra_len = 0) {
    const size_t base = offsetof(USN_RECORD_V2, FileName);
    const size_t name_bytes = name.size() * 2;
    const size_t rec_len = ((base + name_bytes + 7) & ~size_t(7)) + extra_len;
    const size_t start = buf.size();
    buf.resize(start + rec_len, 0);
    USN_RECORD_V2 r{};
    r.RecordLength = static_cast<DWORD>(rec_len);
    r.MajorVersion = major;
    r.MinorVersion = 0;
    r.FileReferenceNumber = frn;
    r.ParentFileReferenceNumber = parent;
    r.Reason = reason;
    r.FileAttributes = attrs;
    r.FileNameLength = static_cast<WORD>(name_bytes);
    r.FileNameOffset = static_cast<WORD>(base);
    memcpy(buf.data() + start, &r, base);
    if (name_bytes > 0) memcpy(buf.data() + start + base, name.data(), name_bytes);
}

void test_component() {
    check(fx::component(L"report.pdf"), "valid filename");
    check(fx::component(L"書類"), "unicode filename");
    check(!fx::component(L""), "empty rejected");
    check(!fx::component(L"."), "dot rejected");
    check(!fx::component(L".."), "dotdot rejected");
    check(!fx::component(L"a/b"), "slash rejected");
    check(!fx::component(L"a\\b"), "backslash rejected");
    check(!fx::component(L"a:b"), "colon rejected");
    check(!fx::component(L"a*b"), "asterisk rejected");
    check(!fx::component(L"a?b"), "question rejected");
    check(!fx::component(L"a\nb"), "control char rejected");
    check(fx::component(std::wstring(255, L'x')), "255 chars accepted");
    check(!fx::component(std::wstring(256, L'x')), "256 chars rejected");
}

void test_protocol_codec() {
    // Status query roundtrip
    fx::Query q{};
    q.op = 0;
    std::vector<unsigned char> wire;
    check(fx::encode_request(q, wire), "encode status");
    check(wire.size() == 8, "status size is 8");
    fx::Query decoded{};
    check(fx::decode_request(wire.data(), wire.size(), decoded), "decode status");
    check(decoded.op == 0 && decoded.words.empty() && decoded.ignores.empty(), "status fields");

    // Trailing byte rejected
    wire.push_back(0);
    check(!fx::decode_request(wire.data(), wire.size(), decoded), "status trailing byte rejected");

    // Search query roundtrip with slash normalization and ignores
    q = fx::Query{};
    q.op = 2;
    q.words = {L"work/docs", L"請求書"};
    q.ignores = {L".*", L"?:\\Windows"};
    check(fx::encode_request(q, wire), "encode search");
    check(fx::decode_request(wire.data(), wire.size(), decoded), "decode search");
    check(decoded.op == 2, "search op");
    check(decoded.words.size() == 2 && decoded.words[0] == L"work\\docs" && decoded.words[1] == L"請求書", "words normalized");
    check(decoded.ignores.size() == 2 && decoded.ignores[0] == L".*" && decoded.ignores[1] == L"?:\\Windows", "ignores kept");

    // Malformed packets rejected
    std::vector<unsigned char> bad = {'F', 'X', 'I', '1', 0, 0, 0, 0};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "wrong magic rejected");
    bad = {'F', 'X', 'I', '2', 3, 0, 0, 0};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "unknown op rejected");
    bad = {'F', 'X', 'I', '2', 1, 0, 0, 0};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "search with 0 words rejected");
    bad = {'F', 'X', 'I', '2', 0, 0, 0, 1};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "nonzero flags rejected");
    bad = {'F', 'X', 'I', '2', 0, 1, 0, 0, 1, 0, 'a', 0};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "status with words rejected");

    // Control char in word rejected
    bad = {'F', 'X', 'I', '2', 1, 1, 0, 0, 2, 0, 'a', 0, '\n', 0};
    check(!fx::decode_request(bad.data(), bad.size(), decoded), "control char in word rejected");

    // Too many words rejected
    q = fx::Query{};
    q.op = 1;
    q.words.assign(fx::max_words + 1, L"a");
    check(!fx::encode_request(q, wire), "too many words encode rejected");

    // Too many ignores rejected
    q = fx::Query{};
    q.op = 1;
    q.words = {L"a"};
    q.ignores.assign(fx::max_ignores + 1, L"x");
    check(!fx::encode_request(q, wire), "too many ignores encode rejected");

    // Oversized packet rejected
    std::vector<unsigned char> huge(fx::max_request_bytes + 1, 0);
    memcpy(huge.data(), "FXI2", 4);
    check(!fx::decode_request(huge.data(), huge.size(), decoded), "oversized packet rejected");

    // Response encoding bounds and exact hit count
    std::vector<fx::Candidate> hits;
    for (int i = 0; i < 600; ++i) {
        hits.push_back(fx::Candidate{L"C:\\test\\item_" + std::to_wstring(i) + L".txt", (i % 2) == 0});
    }
    std::vector<unsigned char> resp;
    fx::encode_response(0x05, 0x001047u, hits, resp);
    check(resp.size() >= 16 && resp.size() <= fx::max_response_bytes, "response bounded");
    check(memcmp(resp.data(), "FXR2", 4) == 0, "response magic");
    uint32_t ready = 0, version = 0, count = 0;
    memcpy(&ready, resp.data() + 4, 4);
    memcpy(&version, resp.data() + 8, 4);
    memcpy(&count, resp.data() + 12, 4);
    check(ready == 0x05 && version == 0x001047u, "response header fields");
    check(count == fx::max_hits, "response capped at max_hits");
}

void test_ignore_matcher() {
    const fx::IgnoreMatcher ig({L".*", L"node_modules", L"build-*", L"?:\\Windows", L"  # comment", L"C:/temp/"});
    check(ig.skips(L".git", L"C:\\repo\\.git"), "dotdir ignored");
    check(ig.skips(L"node_modules", L"C:\\repo\\node_modules"), "name ignored");
    check(ig.skips(L"BUILD-123", L"C:\\repo\\BUILD-123"), "case-insensitive glob");
    check(!ig.skips(L"rebuild-1", L"C:\\repo\\rebuild-1"), "glob anchored");
    check(ig.skips(L"Windows", L"C:\\Windows"), "path pattern matches dir");
    check(ig.skips(L"System32", L"D:\\windows\\System32"), "path pattern matches child");
    check(!ig.skips(L"Windows", L"C:\\Users\\me\\Windows"), "path pattern does not match nested");
    check(ig.skips(L"temp", L"C:\\temp"), "slash path pattern");
    check(!ig.skips(L"docs", L"C:\\Users\\me\\docs"), "normal dir allowed");
    check(ig.skips(L"İ", L"C:\\İ") == ig.skips(L"İ", L"C:\\İ"), "unicode fold safe");
}

void test_rank_order() {
    const fx::RankKey exact_name{true, true, 4, 3, 20};
    const fx::RankKey mid_name{true, false, 6, 1, 10};
    const fx::RankKey path_only{false, false, 2, 1, 10};
    check(exact_name.better_than(mid_name), "prefix beats middle");
    check(mid_name.better_than(path_only), "name hit beats path-only");
    const fx::RankKey shorter_name{true, true, 3, 5, 40};
    check(shorter_name.better_than(exact_name), "shorter name beats longer");
}

void test_usn_parser() {
    fx::Nodes nodes;
    std::vector<unsigned char> buf;
    // Reserved record < 16 ignored
    push_usn_v2(buf, 5, 5, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_DIRECTORY, L".");
    // Normal dir + file
    push_usn_v2(buf, 100, 5, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_DIRECTORY, L"docs");
    push_usn_v2(buf, 101, 100, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_NORMAL, L"hello.txt");
    check(fx::apply_usn_records(nodes, buf.data(), buf.size(), false, 100), "apply initial");
    check(nodes.size() == 2 && nodes.count(5) == 0, "reserved skipped");
    check(nodes.at(101).name == L"hello.txt" && nodes.at(101).parent == 100, "file inserted");

    // Rename old alone must not overwrite; rename new updates
    buf.clear();
    push_usn_v2(buf, 101, 100, USN_REASON_RENAME_OLD_NAME, FILE_ATTRIBUTE_NORMAL, L"stale.txt");
    check(fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "apply rename old");
    check(nodes.at(101).name == L"hello.txt", "rename old ignored");

    buf.clear();
    push_usn_v2(buf, 101, 100, USN_REASON_RENAME_NEW_NAME, FILE_ATTRIBUTE_NORMAL, L"renamed.txt");
    check(fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "apply rename new");
    check(nodes.at(101).name == L"renamed.txt", "rename new applied");

    // Reparse point erases entry
    buf.clear();
    push_usn_v2(buf, 100, 5, USN_REASON_REPARSE_POINT_CHANGE, FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT, L"docs");
    check(fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "apply reparse");
    check(nodes.count(100) == 0, "reparse erased");

    // Delete erases entry
    buf.clear();
    push_usn_v2(buf, 101, 100, USN_REASON_FILE_DELETE, FILE_ATTRIBUTE_NORMAL, L"renamed.txt");
    check(fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "apply delete");
    check(nodes.empty(), "delete erased");

    // Malformed version rejected
    buf.clear();
    push_usn_v2(buf, 102, 5, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_NORMAL, L"bad.txt", 3);
    check(!fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "v3 record rejected");

    // Truncated record rejected
    buf.clear();
    buf.resize(16, 0);
    check(!fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 100), "truncated record rejected");

    // Node limit enforced
    buf.clear();
    push_usn_v2(buf, 200, 5, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_NORMAL, L"a.txt");
    push_usn_v2(buf, 201, 5, USN_REASON_FILE_CREATE, FILE_ATTRIBUTE_NORMAL, L"b.txt");
    check(!fx::apply_usn_records(nodes, buf.data(), buf.size(), true, 1), "max_nodes enforced");
}

} // namespace

int main() {
    test_component();
    test_protocol_codec();
    test_ignore_matcher();
    test_rank_order();
    test_usn_parser();
    if (failures > 0) {
        std::cerr << failures << " test assertion(s) failed\n";
        return 1;
    }
    std::cout << "All NTFS index unit tests passed\n";
    return 0;
}
