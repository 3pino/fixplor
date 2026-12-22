#include "logic.hpp"
#include <chrono>
#include <sddl.h>
#include <thread>

namespace fx {
namespace {

SERVICE_STATUS_HANDLE status_handle = nullptr;
SERVICE_STATUS service_status{};

void report(DWORD state, DWORD error = 0) {
    service_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    service_status.dwCurrentState = state;
    service_status.dwControlsAccepted = state == SERVICE_RUNNING ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN) : 0;
    service_status.dwWin32ExitCode = error;
    service_status.dwWaitHint = (state == SERVICE_STOP_PENDING || state == SERVICE_START_PENDING) ? 15000 : 0;
    service_status.dwCheckPoint = (state == SERVICE_STOP_PENDING || state == SERVICE_START_PENDING) ? 1 : 0;
    SetServiceStatus(status_handle, &service_status);
}

DWORD WINAPI control(DWORD cmd, DWORD, void*, void*) {
    if (cmd == SERVICE_CONTROL_STOP || cmd == SERVICE_CONTROL_SHUTDOWN) {
        report(SERVICE_STOP_PENDING);
        stopping = true;
    }
    return NO_ERROR;
}

bool is_kept_privilege(const wchar_t* name) {
    return _wcsicmp(name, L"SeChangeNotifyPrivilege") == 0 ||
           _wcsicmp(name, L"SeImpersonatePrivilege") == 0 ||
           _wcsicmp(name, L"SeManageVolumePrivilege") == 0;
}

// Defense-in-depth: permanently drop every token privilege outside the minimal set
// even if SCM configuration is altered.
void minimize_privileges() {
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &raw)) return;
    Handle token(raw);
    DWORD needed = 0;
    GetTokenInformation(token.get(), TokenPrivileges, nullptr, 0, &needed);
    if (needed == 0) return;
    std::vector<unsigned char> buf(needed);
    if (!GetTokenInformation(token.get(), TokenPrivileges, buf.data(), needed, &needed)) return;
    const auto* privs = reinterpret_cast<const TOKEN_PRIVILEGES*>(buf.data());
    std::vector<LUID_AND_ATTRIBUTES> updates;
    updates.reserve(privs->PrivilegeCount);
    for (DWORD i = 0; i < privs->PrivilegeCount; ++i) {
        wchar_t name[128]{};
        DWORD name_len = 128;
        if (!LookupPrivilegeNameW(nullptr, const_cast<PLUID>(&privs->Privileges[i].Luid), name, &name_len)) continue;
        LUID_AND_ATTRIBUTES item{};
        item.Luid = privs->Privileges[i].Luid;
        if (is_kept_privilege(name)) {
            item.Attributes = SE_PRIVILEGE_ENABLED;
        } else {
            item.Attributes = SE_PRIVILEGE_REMOVED;
        }
        updates.push_back(item);
    }
    if (updates.empty()) return;
    const size_t size = sizeof(DWORD) + updates.size() * sizeof(LUID_AND_ATTRIBUTES);
    std::vector<unsigned char> out(size);
    auto* tp = reinterpret_cast<TOKEN_PRIVILEGES*>(out.data());
    tp->PrivilegeCount = static_cast<DWORD>(updates.size());
    memcpy(tp->Privileges, updates.data(), updates.size() * sizeof(LUID_AND_ATTRIBUTES));
    AdjustTokenPrivileges(token.get(), FALSE, tp, 0, nullptr, nullptr);
}

bool is_member_of(HANDLE token, WELL_KNOWN_SID_TYPE sid_type) {
    BYTE sid_buf[SECURITY_MAX_SID_SIZE]{};
    DWORD sid_size = sizeof(sid_buf);
    if (!CreateWellKnownSid(sid_type, nullptr, sid_buf, &sid_size)) return true; // fail closed
    BOOL member = TRUE;
    if (!CheckTokenMembership(token, sid_buf, &member)) return true; // fail closed
    return member != FALSE;
}

struct Caller {
    bool active = false;
    explicit Caller(HANDLE pipe) : active(ImpersonateNamedPipeClient(pipe) != 0) {}
    ~Caller() {
        if (active && !RevertToSelf()) std::terminate();
    }
    Caller(const Caller&) = delete;
    Caller& operator=(const Caller&) = delete;

    bool valid() const {
        if (!active) return false;
        HANDLE raw = nullptr;
        if (!OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &raw)) return false;
        Handle token(raw);
        SECURITY_IMPERSONATION_LEVEL level = SecurityAnonymous;
        DWORD n = 0;
        if (!GetTokenInformation(token.get(), TokenImpersonationLevel, &level, sizeof(level), &n) ||
            level < SecurityImpersonation) {
            return false;
        }
        // Defense-in-depth alongside pipe SDDL and PIPE_REJECT_REMOTE_CLIENTS.
        if (is_member_of(token.get(), WinNetworkSid) || is_member_of(token.get(), WinAnonymousLogonSid)) {
            return false;
        }
        return true;
    }
};

void session(HANDLE pipe) {
    std::vector<unsigned char> input(max_request_bytes);
    DWORD n = 0;
    const ULONGLONG read_end = GetTickCount64() + 500;
    while (!ReadFile(pipe, input.data(), static_cast<DWORD>(input.size()), &n, nullptr)) {
        if (GetLastError() != ERROR_NO_DATA || stopping || GetTickCount64() >= read_end) return;
        Sleep(5);
    }
    Query q{};
    if (!decode_request(input.data(), n, q)) return;

    std::vector<Candidate> hits;
    uint32_t ready = 0;
    {
        Caller caller(pipe);
        if (!caller.valid()) return;
        if (q.op == 0) ready = available();
        else search(q, hits, ready, GetTickCount64() + 1500);
    }

    std::vector<unsigned char> out;
    out.reserve(hits.empty() ? 16 : 4096);
    encode_response(ready, service_version, hits, out);
    if (!WriteFile(pipe, out.data(), static_cast<DWORD>(out.size()), &n, nullptr) ||
        n != static_cast<DWORD>(out.size())) {
        return;
    }

    // Disconnect discards unread bytes. Wait briefly for a 1-byte receipt or client close.
    const ULONGLONG receipt_end = GetTickCount64() + 200;
    unsigned char ack = 0;
    while (!stopping && GetTickCount64() < receipt_end &&
           !ReadFile(pipe, &ack, 1, &n, nullptr) && GetLastError() == ERROR_NO_DATA) {
        Sleep(5);
    }
}

void worker(HANDLE pipe) {
    while (!stopping) {
        const bool connected = ConnectNamedPipe(pipe, nullptr) != 0;
        const DWORD error = connected ? ERROR_SUCCESS : GetLastError();
        if (connected || error == ERROR_PIPE_CONNECTED) {
            session(pipe);
            DisconnectNamedPipe(pipe);
        } else if (error == ERROR_NO_DATA) {
            DisconnectNamedPipe(pipe);
        } else {
            Sleep(5);
        }
    }
}

void WINAPI main_service(DWORD, wchar_t**) {
    status_handle = RegisterServiceCtrlHandlerExW(service_name, control, nullptr);
    if (!status_handle) return;
    report(SERVICE_START_PENDING);
    minimize_privileges();

    PSECURITY_DESCRIPTOR sd = nullptr;
    // Deny NETWORK and ANONYMOUS; grant SYSTEM full access; grant Interactive Users and
    // local Administrators only SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA | FILE_WRITE_DATA (0x100083).
    // Deliberately excludes FILE_CREATE_PIPE_INSTANCE (0x4), WRITE_DAC, and WRITE_OWNER.
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(D;;GA;;;NU)(D;;GA;;;AN)(A;;GA;;;SY)(A;;0x100083;;;IU)(A;;0x100083;;;BA)",
            SDDL_REVISION_1, &sd, nullptr)) {
        report(SERVICE_STOPPED, GetLastError());
        return;
    }
    SECURITY_ATTRIBUTES sa{sizeof(sa), sd, FALSE};
    constexpr DWORD max_instances = 8;
    std::vector<std::unique_ptr<Handle>> pipes;
    pipes.reserve(max_instances);
    for (DWORD i = 0; i < max_instances; ++i) {
        auto h = std::make_unique<Handle>(CreateNamedPipeW(
            pipe_name,
            PIPE_ACCESS_DUPLEX | (i == 0 ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            max_instances,
            65536,
            static_cast<DWORD>(max_request_bytes),
            100,
            &sa));
        if (!h->valid()) {
            const DWORD err = GetLastError();
            LocalFree(sd);
            report(SERVICE_STOPPED, err);
            return;
        }
        pipes.push_back(std::move(h));
    }
    LocalFree(sd);

    std::vector<std::thread> workers;
    workers.reserve(pipes.size() + 1);
    workers.emplace_back(maintain);
    for (auto& h : pipes) workers.emplace_back(worker, h->get());

    report(SERVICE_RUNNING);
    for (auto& w : workers) w.join();
    report(SERVICE_STOPPED);
}

} // namespace
} // namespace fx

int wmain() {
    SERVICE_TABLE_ENTRYW table[] = {
        {const_cast<wchar_t*>(fx::service_name), fx::main_service},
        {nullptr, nullptr},
    };
    return StartServiceCtrlDispatcherW(table) ? 0 : 1;
}
