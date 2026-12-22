#include "logic.hpp"
#include <iostream>
#include <string>

namespace {

std::wstring from_utf8(const char* s) {
    if (!s || !*s) return {};
    const int len = MultiByteToWideChar(CP_UTF8, 0, s, -1, nullptr, 0);
    if (len <= 1) return {};
    std::wstring out(static_cast<size_t>(len - 1), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s, -1, out.data(), len);
    return out;
}

std::string to_utf8(const std::wstring& s) {
    if (s.empty()) return {};
    const int len = WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0, nullptr, nullptr);
    if (len <= 0) return {};
    std::string out(static_cast<size_t>(len), '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), len, nullptr, nullptr);
    return out;
}

std::string json_escape(const std::string& s) {
    std::string out;
    out.reserve(s.size() + 4);
    for (unsigned char c : s) {
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8]{};
                sprintf_s(buf, "\\u%04x", c);
                out += buf;
            } else {
                out.push_back(static_cast<char>(c));
            }
        }
    }
    return out;
}

DWORD scm_service_pid() {
    SC_HANDLE scm = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
    if (!scm) return 0;
    SC_HANDLE svc = OpenServiceW(scm, fx::service_name, SERVICE_QUERY_STATUS);
    DWORD pid = 0;
    if (svc) {
        SERVICE_STATUS_PROCESS ssp{};
        DWORD needed = 0;
        if (QueryServiceStatusEx(svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &needed) &&
            ssp.dwCurrentState == SERVICE_RUNNING) {
            pid = ssp.dwProcessId;
        }
        CloseServiceHandle(svc);
    }
    CloseServiceHandle(scm);
    return pid;
}

bool read_exact(HANDLE pipe, std::vector<unsigned char>& buf, size_t max_bytes) {
    buf.clear();
    unsigned char chunk[4096]{};
    while (buf.size() < max_bytes) {
        DWORD n = 0;
        if (!ReadFile(pipe, chunk, sizeof(chunk), &n, nullptr)) {
            const DWORD err = GetLastError();
            if (err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED) break;
            return false;
        }
        if (n == 0) break;
        if (buf.size() + n > max_bytes) return false;
        buf.insert(buf.end(), chunk, chunk + n);
        if (buf.size() >= 16) {
            uint32_t count = 0;
            memcpy(&count, buf.data() + 12, 4);
            size_t pos = 16;
            bool complete = true;
            for (uint32_t i = 0; i < count; ++i) {
                if (pos + 3 > buf.size()) {
                    complete = false;
                    break;
                }
                uint16_t chars = 0;
                memcpy(&chars, buf.data() + pos, 2);
                const size_t rec = 3 + static_cast<size_t>(chars) * 2;
                if (rec > buf.size() - pos) {
                    complete = false;
                    break;
                }
                pos += rec;
            }
            if (complete && pos == buf.size()) return true;
        }
    }
    return false;
}

HANDLE connect_pipe(DWORD access) {
    WaitNamedPipeW(fx::pipe_name, 2000);
    return CreateFileW(fx::pipe_name, access, 0, nullptr, OPEN_EXISTING, 0, nullptr);
}

int test_pipe_rights() {
    // Attempt forbidden operations as a non-admin caller:
    // WRITE_DAC (0x40000), WRITE_OWNER (0x80000), GENERIC_ALL, and CreateNamedPipeW.
    // Note: npfs.sys treats FILE_APPEND_DATA (0x4) on client CreateFileW(OPEN_EXISTING) differently
    // from server CreateNamedPipeW; CreateNamedPipeW is the authoritative check for pipe instance creation.
    HANDLE h_dac = connect_pipe(WRITE_DAC);
    const DWORD e_dac = (h_dac == INVALID_HANDLE_VALUE) ? GetLastError() : 0;
    const bool blocked_dac = (h_dac == INVALID_HANDLE_VALUE);
    if (h_dac != INVALID_HANDLE_VALUE) CloseHandle(h_dac);

    HANDLE h_owner = connect_pipe(WRITE_OWNER);
    const DWORD e_owner = (h_owner == INVALID_HANDLE_VALUE) ? GetLastError() : 0;
    const bool blocked_owner = (h_owner == INVALID_HANDLE_VALUE);
    if (h_owner != INVALID_HANDLE_VALUE) CloseHandle(h_owner);

    HANDLE h_all = connect_pipe(GENERIC_ALL);
    const DWORD e_all = (h_all == INVALID_HANDLE_VALUE) ? GetLastError() : 0;
    const bool blocked_all = (h_all == INVALID_HANDLE_VALUE);
    if (h_all != INVALID_HANDLE_VALUE) CloseHandle(h_all);

    HANDLE h_srv = CreateNamedPipeW(fx::pipe_name, PIPE_ACCESS_DUPLEX,
        PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_NOWAIT, 8, 4096, 4096, 100, nullptr);
    const DWORD e_srv = (h_srv == INVALID_HANDLE_VALUE) ? GetLastError() : 0;
    const bool blocked_server_pipe = (h_srv == INVALID_HANDLE_VALUE);
    if (h_srv != INVALID_HANDLE_VALUE) CloseHandle(h_srv);

    std::cout << "{\"blockedWriteDac\":" << (blocked_dac ? "true" : "false")
              << ",\"eDac\":" << e_dac
              << ",\"blockedWriteOwner\":" << (blocked_owner ? "true" : "false")
              << ",\"eOwner\":" << e_owner
              << ",\"blockedGenericAll\":" << (blocked_all ? "true" : "false")
              << ",\"eAll\":" << e_all
              << ",\"blockedServerPipe\":" << (blocked_server_pipe ? "true" : "false")
              << ",\"eSrv\":" << e_srv << "}\n";
    return (blocked_dac && blocked_owner && blocked_all && blocked_server_pipe) ? 0 : 2;
}

int send_raw_bad(const std::vector<unsigned char>& payload) {
    fx::Handle pipe(connect_pipe(FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE));
    if (!pipe.valid()) return 3;
    DWORD written = 0;
    WriteFile(pipe.get(), payload.data(), static_cast<DWORD>(payload.size()), &written, nullptr);
    unsigned char buf[64]{};
    DWORD n = 0;
    const BOOL ok = ReadFile(pipe.get(), buf, sizeof(buf), &n, nullptr);
    const bool rejected = (!ok || n == 0);
    std::cout << "{\"rejected\":" << (rejected ? "true" : "false") << "}\n";
    return rejected ? 0 : 4;
}

int run_query(const fx::Query& q) {
    const DWORD expected_pid = scm_service_pid();
    if (expected_pid == 0) {
        std::cout << "{\"ok\":false,\"error\":\"service_not_running\"}\n";
        return 10;
    }
    fx::Handle pipe(connect_pipe(FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | SYNCHRONIZE));
    if (!pipe.valid()) {
        std::cout << "{\"ok\":false,\"error\":\"connect_failed\",\"code\":" << GetLastError() << "}\n";
        return 11;
    }
    ULONG pipe_pid = 0;
    if (!GetNamedPipeServerProcessId(pipe.get(), &pipe_pid) || pipe_pid != expected_pid) {
        std::cout << "{\"ok\":false,\"error\":\"pid_mismatch\",\"expected\":" << expected_pid
                  << ",\"actual\":" << pipe_pid << "}\n";
        return 12;
    }
    std::vector<unsigned char> wire;
    if (!fx::encode_request(q, wire)) {
        std::cout << "{\"ok\":false,\"error\":\"encode_failed\"}\n";
        return 13;
    }
    DWORD written = 0;
    if (!WriteFile(pipe.get(), wire.data(), static_cast<DWORD>(wire.size()), &written, nullptr) ||
        written != static_cast<DWORD>(wire.size())) {
        std::cout << "{\"ok\":false,\"error\":\"write_failed\",\"code\":" << GetLastError() << "}\n";
        return 14;
    }
    std::vector<unsigned char> resp;
    if (!read_exact(pipe.get(), resp, fx::max_response_bytes) || resp.size() < 16 ||
        memcmp(resp.data(), "FXR2", 4) != 0) {
        std::cout << "{\"ok\":false,\"error\":\"read_failed\"}\n";
        return 15;
    }
    unsigned char ack = 1;
    DWORD ack_n = 0;
    WriteFile(pipe.get(), &ack, 1, &ack_n, nullptr);

    uint32_t ready = 0, version = 0, count = 0;
    memcpy(&ready, resp.data() + 4, 4);
    memcpy(&version, resp.data() + 8, 4);
    memcpy(&count, resp.data() + 12, 4);

    std::cout << "{\"ok\":true,\"pid\":" << pipe_pid
              << ",\"ready\":" << ready
              << ",\"version\":" << version
              << ",\"hits\":[";
    size_t pos = 16;
    for (uint32_t i = 0; i < count; ++i) {
        uint16_t chars = 0;
        memcpy(&chars, resp.data() + pos, 2);
        const uint8_t kind = resp[pos + 2];
        pos += 3;
        std::wstring path(chars, L'\0');
        memcpy(path.data(), resp.data() + pos, static_cast<size_t>(chars) * 2);
        pos += static_cast<size_t>(chars) * 2;
        if (i > 0) std::cout << ",";
        std::cout << "{\"path\":\"" << json_escape(to_utf8(path)) << "\",\"file\":"
                  << (kind == 1 ? "true" : "false") << "}";
    }
    std::cout << "]}\n";
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    if (argc < 2) {
        std::cerr << "usage: probe status | search <dirsOnly:0|1> <word...> [--ignore <pat...>] | rights | bad\n";
        return 1;
    }
    const std::string cmd = argv[1];
    if (cmd == "status") {
        fx::Query q{};
        q.op = 0;
        return run_query(q);
    }
    if (cmd == "rights") return test_pipe_rights();
    if (cmd == "bad") {
        return send_raw_bad({'B', 'A', 'D', '!', 0, 0, 0, 0});
    }
    if (cmd == "search" && argc >= 4) {
        fx::Query q{};
        q.op = (std::string(argv[2]) == "1") ? 2 : 1;
        bool in_ignore = false;
        for (int i = 3; i < argc; ++i) {
            if (std::string(argv[i]) == "--ignore") {
                in_ignore = true;
                continue;
            }
            if (in_ignore) q.ignores.push_back(from_utf8(argv[i]));
            else q.words.push_back(from_utf8(argv[i]));
        }
        return run_query(q);
    }
    return 1;
}
