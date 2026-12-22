#include "synthetic.hpp"
#include <chrono>
#include <iostream>
#include <psapi.h>

// Search time and memory for volumes of made-up size: `ntfs-index-bench 2000000 10000000`.
using namespace fx;

namespace {

double megabytes(size_t n) { return static_cast<double>(n) / (1u << 20); }

size_t private_bytes() {
    PROCESS_MEMORY_COUNTERS_EX c{};
    K32GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&c), sizeof(c));
    return c.PrivateUsage;
}

void run(uint32_t entries) {
    static const wchar_t* const words[] = {L"src", L"report", L"Image", L"data", L"module", L"config", L"Setup", L"index",
                                           L"test", L"readme", L"請求書", L"写真", L"backup", L"cache", L"notes", L"library"};
    uint64_t seed = 1;
    const auto random = [&](uint32_t n) {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        return static_cast<uint32_t>(seed % n);
    };
    Budget budget(max_index_bytes);
    const size_t before = private_bytes();
    VolumeIndex index('C', synthetic_root, budget);
    std::vector<uint32_t> dirs;
    std::vector<unsigned char> buf;
    bool whole = true;
    const auto start = std::chrono::steady_clock::now();
    for (uint32_t i = 0; i < entries && whole; ++i) {
        const bool dir = i < 64 || i % 7 == 0;
        // Mostly new folders, so the tree gets as deep as a real one.
        const uint32_t recent = static_cast<uint32_t>(dirs.size());
        const DWORDLONG parent = i < 64 ? synthetic_root : file_id(dirs[recent - 1 - random((std::min)(recent, 20'000u))]);
        std::wstring name = std::wstring(words[random(16)]) + (random(2) ? L"-" : L"_") + words[random(16)] + std::to_wstring(random(100'000));
        if (!dir) name += random(2) ? L".txt" : L".dll";
        push_record(buf, file_id(16 + i), parent, 0, dir ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL, name);
        if (dir) dirs.push_back(16 + i);
        if (buf.size() > 200'000 || i + 1 == entries) {
            whole = index.apply(buf.data(), buf.size(), false) == Applied::ok;
            buf.clear();
        }
    }
    const double built = std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
    std::cout << entries << " entries: " << (whole ? "" : "OVER THE LIMIT, ") << "index " << megabytes(index.bytes()) << " MiB, process +"
              << megabytes(private_bytes() - before) << " MiB, built in " << built << " s\n";
    if (!whole) return;

    const IgnoreMatcher ignore({".*", "node_modules", "__pycache__", "$RECYCLE.BIN", "System Volume Information", "?:\\Windows"});
    const std::vector<std::vector<std::string>> hints;
    const std::vector<std::vector<std::string>> queries{{"a"}, {"report"}, {"請求書"}, {"report", "config", "42"}, {"src\\data"}, {"nothing-like-this"}};
    for (const auto& q : queries) {
        const Words w(q);
        std::vector<double> ms;
        size_t found = 0;
        for (int i = 0; i < 7; ++i) {
            const auto t = std::chrono::steady_clock::now();
            Scan scan(index, 0, w, ignore, hints, false);
            Best best(4096, nullptr), near_best(256, nullptr);
            scan.run(best, near_best, [] { return false; });
            found = best.take().size();
            ms.push_back(std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t).count());
        }
        std::sort(ms.begin(), ms.end());
        std::cout << "  ";
        for (const auto& word : q) std::cout << word << ' ';
        std::cout << ": median " << ms[3] << " ms, worst " << ms[6] << " ms, " << found << (found == 4096 ? "+" : "") << " candidates\n";
    }
}

} // namespace

int main(int argc, char** argv) {
    SetConsoleOutputCP(CP_UTF8);
    for (int i = 1; i < argc; ++i) run(static_cast<uint32_t>(std::stoul(argv[i])));
    return 0;
}
