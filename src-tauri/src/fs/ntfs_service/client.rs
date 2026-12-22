//! サービスとの通信。すべての待ちに期限があり、`cancel` が立ったらすぐにやめる。

use super::{protocol, Answer, Drives, Query, Reply};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows::core::{w, Owned, PCWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_IO_PENDING, ERROR_PIPE_BUSY, ERROR_SERVICE_DOES_NOT_EXIST, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Storage::FileSystem::{CreateFileW, ReadFile, WriteFile, FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES, FILE_READ_DATA, FILE_SHARE_MODE, FILE_WRITE_DATA, OPEN_EXISTING, SECURITY_IMPERSONATION, SECURITY_SQOS_PRESENT, SYNCHRONIZE};
use windows::Win32::System::Pipes::{GetNamedPipeServerProcessId, WaitNamedPipeW};
use windows::Win32::System::Services::{OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS_PROCESS};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

pub const SERVICE_NAME: PCWSTR = w!("FixplorNtfsIndex");
const PIPE_NAME: PCWSTR = w!(r"\\.\pipe\ProtectedPrefix\Administrators\Fixplor.Index.v3");
/// サービス側の期限（読む 0.5 秒・追いつく 0.7 秒・探す 3 秒）より少し長い
const TIMEOUT: Duration = Duration::from_secs(5);
const POLL_MS: u32 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Process {
    Missing,
    Stopped,
    Starting,
    Running(u32),
    Unknown,
}

/// サービスの管理画面（SCM）から見た様子
pub fn process() -> Process {
    // SAFETY: 名前は終わりが 0 の定数。返ったハンドルは Owned が閉じる
    unsafe {
        let Ok(scm) = OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT) else { return Process::Unknown };
        let scm = Owned::new(scm);
        let service = match OpenServiceW(*scm, SERVICE_NAME, SERVICE_QUERY_STATUS) {
            Ok(s) => Owned::new(s),
            Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => return Process::Missing,
            Err(_) => return Process::Unknown,
        };
        let mut status = SERVICE_STATUS_PROCESS::default();
        let mut needed = 0;
        let buf = std::slice::from_raw_parts_mut((&raw mut status).cast::<u8>(), size_of::<SERVICE_STATUS_PROCESS>());
        if QueryServiceStatusEx(*service, SC_STATUS_PROCESS_INFO, Some(buf), &mut needed).is_err() {
            return Process::Unknown;
        }
        match status.dwCurrentState {
            SERVICE_RUNNING => Process::Running(status.dwProcessId),
            SERVICE_START_PENDING => Process::Starting,
            _ => Process::Stopped,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// この通信の形のパイプが無い
    NoPipe,
    Cancelled,
    Other,
}

struct Connection<'a> {
    pipe: Owned<HANDLE>,
    event: Owned<HANDLE>,
    deadline: Instant,
    cancel: &'a AtomicBool,
}

impl<'a> Connection<'a> {
    fn open(server: u32, cancel: &'a AtomicBool) -> Result<Self, Failure> {
        let deadline = Instant::now() + TIMEOUT;
        let access = SYNCHRONIZE.0 | FILE_READ_ATTRIBUTES.0 | FILE_READ_DATA.0 | FILE_WRITE_DATA.0;
        let pipe = loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(Failure::Cancelled);
            }
            // SAFETY: 名前は終わりが 0 の定数。サービスには、このユーザーとして見てよいかを調べさせる（偽装を許す）
            match unsafe { CreateFileW(PIPE_NAME, access, FILE_SHARE_MODE(0), None, OPEN_EXISTING, FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IMPERSONATION, None) } {
                // SAFETY: いま開いたハンドルで、閉じるのはこの Owned のみ
                Ok(h) => break unsafe { Owned::new(h) },
                Err(e) if e.code() == ERROR_FILE_NOT_FOUND.to_hresult() => return Err(Failure::NoPipe),
                Err(e) if e.code() == ERROR_PIPE_BUSY.to_hresult() && Instant::now() < deadline => {
                    // SAFETY: 名前は終わりが 0 の定数
                    let _ = unsafe { WaitNamedPipeW(PIPE_NAME, 50) };
                }
                Err(_) => return Err(Failure::Other),
            }
        };
        // 別のプログラムが作ったパイプとは話さない
        let mut owner = 0;
        // SAFETY: pipe は開いている
        unsafe { GetNamedPipeServerProcessId(*pipe, &mut owner) }.map_err(|_| Failure::Other)?;
        if owner != server {
            return Err(Failure::Other);
        }
        // SAFETY: 名前の無いイベントを作るだけ
        let event = unsafe { Owned::new(CreateEventW(None, true, false, PCWSTR::null()).map_err(|_| Failure::Other)?) };
        Ok(Self { pipe, event, deadline, cancel })
    }

    /// `start` が始めた読み書きが終わるまで待つ。やめるときも、OS がバッファを使い終えてから返る
    fn transfer(&self, start: impl FnOnce(HANDLE, *mut OVERLAPPED) -> windows::core::Result<()>) -> Result<usize, Failure> {
        let mut io = OVERLAPPED { hEvent: *self.event, ..Default::default() };
        if let Err(e) = start(*self.pipe, &mut io) {
            if e.code() != ERROR_IO_PENDING.to_hresult() {
                return Err(Failure::Other);
            }
            // SAFETY: event は開いている
            while unsafe { WaitForSingleObject(*self.event, POLL_MS) } != WAIT_OBJECT_0 {
                let cancelled = self.cancel.load(Ordering::Relaxed);
                if !cancelled && Instant::now() < self.deadline {
                    continue;
                }
                let mut n = 0;
                // SAFETY: io は、終わりを待ち終えるまで生きている
                unsafe {
                    let _ = CancelIoEx(*self.pipe, Some(&io));
                    let _ = GetOverlappedResult(*self.pipe, &io, &mut n, true);
                }
                return Err(if cancelled { Failure::Cancelled } else { Failure::Other });
            }
        }
        let mut n = 0;
        // SAFETY: io は、いま終わった読み書きのもの
        unsafe { GetOverlappedResult(*self.pipe, &io, &mut n, false) }.map_err(|_| Failure::Other)?;
        Ok(n as usize)
    }

    fn write(&self, data: &[u8]) -> Result<(), Failure> {
        // SAFETY: data は transfer が返るまで生きている
        let n = self.transfer(|pipe, io| unsafe { WriteFile(pipe, Some(data), None, Some(io)) })?;
        (n == data.len()).then_some(()).ok_or(Failure::Other)
    }

    fn read(&self, buf: &mut [u8]) -> Result<usize, Failure> {
        // SAFETY: buf は transfer が返るまで生きている
        self.transfer(|pipe, io| unsafe { ReadFile(pipe, Some(buf), None, Some(io)) })
    }
}

pub fn exchange(server: u32, request: &[u8], cancel: &AtomicBool) -> Result<Answer, Failure> {
    let connection = Connection::open(server, cancel)?;
    connection.write(request)?;
    let mut all = Vec::new();
    let mut chunk = vec![0; 64 * 1024];
    while !protocol::is_whole(&all).map_err(|()| Failure::Other)? {
        let n = connection.read(&mut chunk)?;
        if n == 0 || all.len() + n > protocol::MAX_RESPONSE {
            return Err(Failure::Other);
        }
        all.extend_from_slice(&chunk[..n]);
    }
    // 受け取ったと知らせる（サービスは、これを待って接続を切る）
    let _ = connection.write(&[1]);
    protocol::decode(&all).ok_or(Failure::Other)
}

/// サービスが受け持つドライブ（使えなければ、全部 0）
pub fn drives() -> Drives {
    let Process::Running(pid) = process() else { return Drives::default() };
    protocol::encode(None).and_then(|r| exchange(pid, &r, &AtomicBool::new(false)).ok()).map(|a| a.drives).unwrap_or_default()
}

pub fn search(query: &Query<'_>, cancel: &AtomicBool) -> Reply {
    let Process::Running(pid) = process() else { return Reply::Absent };
    let Some(request) = protocol::encode(Some(query)) else { return Reply::Absent };
    match exchange(pid, &request, cancel) {
        Ok(answer) => Reply::Found(answer),
        Err(Failure::NoPipe) => Reply::Absent,
        Err(Failure::Cancelled) => Reply::Cancelled,
        Err(Failure::Other) => Reply::Failed,
    }
}
