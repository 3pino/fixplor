#include "catalog.hpp"
#include <chrono>
#include <sddl.h>
#include <thread>

namespace fx {
namespace {

// Every wait below ends at a deadline or when the service stops, so a client that does not answer holds
// its pipe for at most about three seconds. Without clients all threads sleep without a timeout.
constexpr DWORD request_ms = 500;
constexpr DWORD catch_up_ms = 700;
constexpr DWORD answer_ms = 2000;
constexpr DWORD write_ms = 500;
constexpr DWORD receipt_ms = 500;

SERVICE_STATUS_HANDLE status_handle = nullptr;

void report(DWORD state, DWORD error = NO_ERROR) {
    SERVICE_STATUS s{};
    s.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    s.dwCurrentState = state;
    s.dwControlsAccepted = state == SERVICE_RUNNING ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN) : 0;
    s.dwWin32ExitCode = error;
    const bool pending = state == SERVICE_STOP_PENDING || state == SERVICE_START_PENDING;
    s.dwWaitHint = pending ? 15000 : 0;
    s.dwCheckPoint = pending ? 1 : 0;
    SetServiceStatus(status_handle, &s);
}

DWORD WINAPI control(DWORD code, DWORD, void*, void*) {
    if (code == SERVICE_CONTROL_INTERROGATE) return NO_ERROR;
    if (code != SERVICE_CONTROL_STOP && code != SERVICE_CONTROL_SHUTDOWN) return ERROR_CALL_NOT_IMPLEMENTED;
    report(SERVICE_STOP_PENDING);
    SetEvent(stop_event);
    return NO_ERROR;
}

// Removes every privilege but the three that are needed, whatever the service configuration says.
bool minimize_privileges() {
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &raw)) return false;
    const Handle token(raw);
    LUID keep[3]{};
    if (!LookupPrivilegeValueW(nullptr, SE_CHANGE_NOTIFY_NAME, &keep[0]) || !LookupPrivilegeValueW(nullptr, SE_IMPERSONATE_NAME, &keep[1]) ||
        !LookupPrivilegeValueW(nullptr, SE_MANAGE_VOLUME_NAME, &keep[2])) {
        return false;
    }
    DWORD size = 0;
    GetTokenInformation(token.get(), TokenPrivileges, nullptr, 0, &size);
    if (size < sizeof(TOKEN_PRIVILEGES)) return false;
    std::vector<uint64_t> buf(size / sizeof(uint64_t) + 1);
    auto* held = reinterpret_cast<TOKEN_PRIVILEGES*>(buf.data());
    if (!GetTokenInformation(token.get(), TokenPrivileges, held, size, &size)) return false;
    for (DWORD i = 0; i < held->PrivilegeCount; ++i) {
        LUID_AND_ATTRIBUTES& p = held->Privileges[i];
        const bool kept = std::any_of(std::begin(keep), std::end(keep), [&](const LUID& k) {
            return k.LowPart == p.Luid.LowPart && k.HighPart == p.Luid.HighPart;
        });
        p.Attributes = kept ? SE_PRIVILEGE_ENABLED : SE_PRIVILEGE_REMOVED;
    }
    return AdjustTokenPrivileges(token.get(), FALSE, held, 0, nullptr, nullptr) && GetLastError() == ERROR_SUCCESS;
}

// Acts as the client for as long as it lives.
class Caller {
public:
    explicit Caller(HANDLE pipe) : active_(ImpersonateNamedPipeClient(pipe) != 0) {}
    ~Caller() {
        if (active_ && !RevertToSelf()) std::terminate();
    }
    Caller(const Caller&) = delete;
    Caller& operator=(const Caller&) = delete;

    // A local user who lets the service act for them. The pipe's own access list says the same.
    bool valid() const {
        HANDLE raw = nullptr;
        if (!active_ || !OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &raw)) return false;
        const Handle token(raw);
        SECURITY_IMPERSONATION_LEVEL level = SecurityAnonymous;
        DWORD n = 0;
        return GetTokenInformation(token.get(), TokenImpersonationLevel, &level, sizeof(level), &n) && level >= SecurityImpersonation &&
               !member(token.get(), WinNetworkSid) && !member(token.get(), WinAnonymousSid);
    }

private:
    static bool member(HANDLE token, WELL_KNOWN_SID_TYPE type) {
        BYTE sid[SECURITY_MAX_SID_SIZE]{};
        DWORD size = sizeof(sid);
        BOOL is = TRUE;
        // Unknown counts as a member: the caller is turned away.
        return !CreateWellKnownSid(type, nullptr, sid, &size) || !CheckTokenMembership(token, sid, &is) || is != FALSE;
    }
    bool active_;
};

class Pipe {
public:
    explicit Pipe(HANDLE h) : pipe_(h), event_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
    bool valid() const { return pipe_.valid() && event_.valid(); }

    void serve() {
        while (!stopping()) {
            if (connect()) {
                try {
                    session();
                } catch (const std::bad_alloc&) {
                    // The client uses its own index for this search.
                }
            } else if (!stopping()) {
                // Not expected. Do not spin on it.
                WaitForSingleObject(stop_event, 1000);
            }
            DisconnectNamedPipe(pipe_.get());
        }
    }

private:
    bool connect() {
        begin();
        const BOOL done = ConnectNamedPipe(pipe_.get(), &io_);
        const DWORD error = done ? ERROR_SUCCESS : GetLastError();
        // ERROR_NO_DATA: a client came and has already left.
        if (error == ERROR_PIPE_CONNECTED || error == ERROR_NO_DATA) return true;
        DWORD n = 0;
        return finish(done, error, INFINITE, n);
    }
    bool read(void* data, DWORD size, DWORD timeout, DWORD& n) {
        begin();
        const BOOL done = ReadFile(pipe_.get(), data, size, nullptr, &io_);
        return finish(done, done ? ERROR_SUCCESS : GetLastError(), timeout, n);
    }
    bool write(const void* data, DWORD size, DWORD timeout) {
        begin();
        const BOOL done = WriteFile(pipe_.get(), data, size, nullptr, &io_);
        DWORD n = 0;
        return finish(done, done ? ERROR_SUCCESS : GetLastError(), timeout, n) && n == size;
    }
    void begin() {
        io_ = OVERLAPPED{};
        io_.hEvent = event_.get();
    }
    bool finish(BOOL done, DWORD error, DWORD timeout, DWORD& n) {
        if (!done) {
            if (error != ERROR_IO_PENDING) return false;
            const HANDLE events[] = {stop_event, event_.get()};
            if (WaitForMultipleObjects(2, events, FALSE, timeout) != WAIT_OBJECT_0 + 1) {
                CancelIoEx(pipe_.get(), &io_);
                GetOverlappedResult(pipe_.get(), &io_, &n, TRUE);
                return false;
            }
        }
        return GetOverlappedResult(pipe_.get(), &io_, &n, FALSE) != 0;
    }

    void session() {
        std::vector<unsigned char> input(max_request_bytes);
        DWORD n = 0;
        Query q;
        if (!read(input.data(), static_cast<DWORD>(input.size()), request_ms, n) || !decode_request(input.data(), n, q)) return;
        {
            const Caller caller(pipe_.get());
            if (!caller.valid()) return;
        }
        if (q.op == 0) {
            survey();
            request_maintenance();
        }
        catch_up_all(GetTickCount64() + catch_up_ms);

        Answer answer;
        {
            const Caller caller(pipe_.get());
            if (!caller.valid()) return;
            if (q.op == 0) {
                status(answer);
            } else {
                const ULONGLONG deadline = GetTickCount64() + answer_ms;
                search(q, answer, [&] {
                    // Typing on closes the pipe: nobody reads the answer any more.
                    return stopping() || GetTickCount64() >= deadline || !PeekNamedPipe(pipe_.get(), nullptr, 0, nullptr, nullptr, nullptr);
                });
            }
        }
        const auto out = encode_response(answer);
        if (!write(out.data(), static_cast<DWORD>(out.size()), write_ms)) return;
        // Disconnecting throws away what was not read yet: wait for one byte, or for the client to close.
        unsigned char receipt = 0;
        read(&receipt, 1, receipt_ms, n);
    }

    Handle pipe_;
    Handle event_;
    OVERLAPPED io_{};
};

DWORD open_pipes(std::vector<std::unique_ptr<Pipe>>& pipes) {
    // Nobody from the network. Interactive users and administrators may only connect, read and write
    // (0x100083: synchronize, read attributes, read and write data); not create instances or change rights.
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            L"D:P(D;;GA;;;NU)(D;;GA;;;AN)(A;;GA;;;SY)(A;;0x100083;;;IU)(A;;0x100083;;;BA)", SDDL_REVISION_1, &sd, nullptr)) {
        return GetLastError();
    }
    SECURITY_ATTRIBUTES sa{sizeof(sa), sd, FALSE};
    DWORD error = NO_ERROR;
    for (DWORD i = 0; i < pipe_instances && error == NO_ERROR; ++i) {
        auto pipe = std::make_unique<Pipe>(CreateNamedPipeW(
            pipe_name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (i == 0 ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, pipe_instances,
            static_cast<DWORD>(max_response_bytes), static_cast<DWORD>(max_request_bytes), 0, &sa));
        if (!pipe->valid()) error = GetLastError();
        pipes.push_back(std::move(pipe));
    }
    LocalFree(sd);
    return error;
}

void WINAPI main_service(DWORD, wchar_t**) {
    stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    status_handle = RegisterServiceCtrlHandlerExW(service_name, control, nullptr);
    if (!status_handle) return;
    report(SERVICE_START_PENDING);
    if (!stop_event || !minimize_privileges()) return report(SERVICE_STOPPED, ERROR_PRIVILEGE_NOT_HELD);
    std::vector<std::unique_ptr<Pipe>> pipes;
    if (const DWORD error = open_pipes(pipes); error != NO_ERROR) return report(SERVICE_STOPPED, error);

    survey();
    std::vector<std::thread> threads;
    threads.emplace_back(maintain);
    for (auto& pipe : pipes) threads.emplace_back([&pipe] { pipe->serve(); });
    report(SERVICE_RUNNING);
    WaitForSingleObject(stop_event, INFINITE);
    for (auto& t : threads) {
        // A read from a sleeping disk could take seconds to come back by itself.
        while (WaitForSingleObject(t.native_handle(), 50) == WAIT_TIMEOUT) CancelSynchronousIo(t.native_handle());
        t.join();
    }
    report(SERVICE_STOPPED);
}

} // namespace
} // namespace fx

int wmain() {
    wchar_t name[] = L"FixplorNtfsIndex";
    const SERVICE_TABLE_ENTRYW table[] = {{name, fx::main_service}, {nullptr, nullptr}};
    return StartServiceCtrlDispatcherW(table) ? 0 : 1;
}
