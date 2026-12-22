#include "protocol.hpp"
#include <iostream>

// A small client for test-ci.ps1. Prints one line of JSON.
using namespace fx;

namespace {

std::string json(const std::string& s) {
    std::string out;
    for (const char c : s) {
        if (c == '"' || c == '\\') out += '\\';
        out += c;
    }
    return out;
}

HANDLE connect(DWORD access) {
    WaitNamedPipeW(pipe_name, 5000);
    return CreateFileW(pipe_name, access, 0, nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IMPERSONATION, nullptr);
}
constexpr DWORD use = FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE;

int query(const Query& q) {
    const ULONGLONG start = GetTickCount64();
    const Handle pipe(connect(use));
    std::vector<unsigned char> request, response;
    if (!pipe.valid()) {
        std::cout << "{\"ok\":false,\"error\":" << GetLastError() << "}\n";
        return 2;
    }
    DWORD n = 0;
    if (!encode_request(q, request) || !WriteFile(pipe.get(), request.data(), static_cast<DWORD>(request.size()), &n, nullptr)) return 3;
    Answer a;
    std::vector<unsigned char> chunk(65536);
    while (!decode_response(response, a)) {
        if (!ReadFile(pipe.get(), chunk.data(), static_cast<DWORD>(chunk.size()), &n, nullptr) || n == 0) {
            std::cout << "{\"ok\":false,\"error\":" << GetLastError() << "}\n";
            return 4;
        }
        response.insert(response.end(), chunk.begin(), chunk.begin() + n);
    }
    WriteFile(pipe.get(), "", 1, &n, nullptr);
    std::cout << "{\"ok\":true,\"ms\":" << GetTickCount64() - start << ",\"ready\":" << a.ready << ",\"building\":" << a.building
              << ",\"tooLarge\":" << a.too_large << ",\"complete\":" << a.complete << ",\"hits\":[";
    for (size_t i = 0; i < a.hits.size(); ++i) {
        std::cout << (i ? "," : "") << "{\"path\":\"" << json(a.hits[i].path) << "\",\"file\":" << (a.hits[i].file ? "true" : "false") << "}";
    }
    std::cout << "]}\n";
    return 0;
}

// What an ordinary user must not be able to do with the pipe. Prints the error of each attempt.
int rights() {
    const auto attempt = [](HANDLE h) {
        const DWORD error = h == INVALID_HANDLE_VALUE ? GetLastError() : 0;
        if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
        return error;
    };
    std::cout << "{\"writeDac\":" << attempt(connect(WRITE_DAC)) << ",\"writeOwner\":" << attempt(connect(WRITE_OWNER))
              << ",\"all\":" << attempt(connect(GENERIC_ALL)) << ",\"createInstance\":"
              << attempt(CreateNamedPipeW(pipe_name, PIPE_ACCESS_DUPLEX, PIPE_TYPE_MESSAGE, pipe_instances, 4096, 4096, 0, nullptr)) << "}\n";
    return 0;
}

int malformed() {
    const Handle pipe(connect(use));
    if (!pipe.valid()) return 2;
    DWORD n = 0;
    char buf[64]{};
    WriteFile(pipe.get(), "BAD!00000000", 12, &n, nullptr);
    const bool answered = ReadFile(pipe.get(), buf, sizeof(buf), &n, nullptr) && n > 0;
    std::cout << "{\"rejected\":" << (answered ? "false" : "true") << "}\n";
    return 0;
}

// Connects to every instance and says nothing, until the time is over.
int hold(DWORD ms) {
    std::vector<Handle> pipes;
    for (DWORD i = 0; i < pipe_instances; ++i) pipes.emplace_back(CreateFileW(pipe_name, use, 0, nullptr, OPEN_EXISTING, 0, nullptr));
    const auto held = std::count_if(pipes.begin(), pipes.end(), [](const Handle& h) { return h.valid(); });
    std::cout << "{\"held\":" << held << "}" << std::endl;
    Sleep(ms);
    return 0;
}

// Marks a file with a reparse point of the wanted kind: one that stands for another place, or one that does not
// (like the files OneDrive keeps).
int mark(const std::wstring& path, bool surrogate) {
    const Handle file(CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    REPARSE_GUID_DATA_BUFFER data{};
    data.ReparseTag = surrogate ? 0x20000F1Cu : 0x00000F1Cu;
    data.ReparseDataLength = 0;
    data.ReparseGuid = {0x5b3a7c1e, 0x2f4d, 0x4c55, {0x9a, 0x1b, 0x6e, 0x0f, 0x77, 0x21, 0x4d, 0x90}};
    DWORD n = 0;
    const BOOL ok = file.valid() &&
                    DeviceIoControl(file.get(), FSCTL_SET_REPARSE_POINT, &data, REPARSE_GUID_DATA_BUFFER_HEADER_SIZE, nullptr, 0, &n, nullptr);
    std::cout << "{\"ok\":" << (ok ? "true" : "false") << ",\"error\":" << (ok ? 0 : GetLastError()) << "}\n";
    return ok ? 0 : 2;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    std::vector<std::string> args;
    for (int i = 1; i < argc; ++i) {
        std::string s;
        if (!narrow(argv[i], s)) return 1;
        args.push_back(std::move(s));
    }
    if (args.empty()) return 1;
    if (args[0] == "status") return query({});
    if (args[0] == "rights") return rights();
    if (args[0] == "malformed") return malformed();
    if (args[0] == "hold" && args.size() == 2) return hold(std::stoul(args[1]));
    if (args[0] == "mark" && args.size() == 3) return mark(argv[3], args[1] == "surrogate");
    if ((args[0] == "all" || args[0] == "folders") && args.size() >= 2) {
        Query q;
        q.op = args[0] == "all" ? 1 : 2;
        auto* list = &q.words;
        for (size_t i = 1; i < args.size(); ++i) {
            if (args[i] == "--ignore") list = &q.ignores;
            else list->push_back(args[i]);
        }
        return query(q);
    }
    return 1;
}
