//! Client for the optional Windows NTFS index service (`FixplorNtfsIndex`).
//! On non-Windows platforms every operation is a no-op / returns unavailable.

use serde::Serialize;
use std::sync::atomic::AtomicBool;

#[cfg_attr(not(windows), allow(dead_code))]
pub const SERVICE_NAME: &str = "FixplorNtfsIndex";
#[cfg_attr(not(windows), allow(dead_code))]
pub const PIPE_NAME: &str = r"\\.\pipe\ProtectedPrefix\Administrators\Fixplor.Index.v2";
#[cfg_attr(not(windows), allow(dead_code))]
pub const UPGRADE_CODE: &str = "{9CFFC007-2507-4EFC-8B01-D88DC2050FCD}";
#[cfg_attr(not(windows), allow(dead_code))]
pub const MSI_REL_PATH: &str = r"windows-service\fixplor-ntfs-index.msi";

#[cfg_attr(not(windows), allow(dead_code))]
const MAX_REQUEST_BYTES: usize = 16384;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_RESPONSE_BYTES: usize = 65000;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_WORDS: usize = 16;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_WORD_CHARS: usize = 256;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_IGNORES: usize = 64;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_IGNORE_CHARS: usize = 256;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_HITS: usize = 512;
#[cfg_attr(not(windows), allow(dead_code))]
const MAX_PATH_CHARS: usize = 2048;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceHit {
    pub path: String,
    pub file: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Coverage {
    pub running: bool,
    pub ready_mask: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NtfsServiceStatus {
    /// "active" | "stopped" | "notInstalled" | "unavailable"
    pub state: &'static str,
    pub drives: Vec<String>,
    pub version: String,
    pub update_available: bool,
    pub installer_available: bool,
    pub installed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionOutcome {
    Completed,
    Cancelled,
}

#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RawResponse {
    pub ready: u32,
    pub version: u32,
    pub hits: Vec<ServiceHit>,
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn pack_version(ver: &str) -> u32 {
    let mut parts = ver.split('.');
    let Some(major) = parts.next().and_then(|s| s.parse::<u32>().ok()) else { return 0 };
    let Some(minor) = parts.next().and_then(|s| s.parse::<u32>().ok()) else { return 0 };
    let Some(patch_str) = parts.next() else { return 0 };
    let patch_digits: String = patch_str.chars().take_while(|c| c.is_ascii_digit()).collect();
    let Ok(patch) = patch_digits.parse::<u32>() else { return 0 };
    if major >= 2048 || minor >= 1024 || patch >= 1024 {
        return 0;
    }
    (major << 20) | (minor << 10) | patch
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn format_version(packed: u32) -> String {
    if packed == 0 {
        return String::new();
    }
    let major = packed >> 20;
    let minor = (packed >> 10) & 0x3ff;
    let patch = packed & 0x3ff;
    format!("{major}.{minor}.{patch}")
}

pub fn path_drive_bit(path: &str) -> Option<u32> {
    let b = path.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') {
        Some(1u32 << (b[0].to_ascii_uppercase() - b'A'))
    } else {
        None
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn drives_from_mask(mask: u32) -> Vec<String> {
    (0u8..26u8)
        .filter(|&i| (mask & (1u32 << i)) != 0)
        .map(|i| format!("{}:", (b'A' + i) as char))
        .collect()
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn is_valid_guid(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 38 || b[0] != b'{' || b[37] != b'}' {
        return false;
    }
    for (i, &ch) in b[1..37].iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if ch != b'-' {
                return false;
            }
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn encode_request(op: u8, words: &[String], ignores: &[String]) -> Option<Vec<u8>> {
    if op > 2 {
        return None;
    }
    if op == 0 {
        if !words.is_empty() || !ignores.is_empty() {
            return None;
        }
        return Some(vec![b'F', b'X', b'I', b'2', 0, 0, 0, 0]);
    }
    let clean_words: Vec<Vec<u16>> = words
        .iter()
        .map(|w| w.trim())
        .filter(|w| !w.is_empty() && !w.chars().any(|c| (c as u32) < 32))
        .map(|w| w.encode_utf16().collect::<Vec<u16>>())
        .filter(|u| !u.is_empty() && u.len() <= MAX_WORD_CHARS)
        .take(MAX_WORDS)
        .collect();
    if clean_words.is_empty() {
        return None;
    }
    let clean_ignores: Vec<Vec<u16>> = ignores
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.starts_with('#') && !s.chars().any(|c| (c as u32) < 32))
        .map(|s| s.encode_utf16().collect::<Vec<u16>>())
        .filter(|u| !u.is_empty() && u.len() <= MAX_IGNORE_CHARS)
        .take(MAX_IGNORES)
        .collect();

    let mut out = Vec::with_capacity(64);
    out.extend_from_slice(b"FXI2");
    out.push(op);
    out.push(clean_words.len() as u8);
    out.push(clean_ignores.len() as u8);
    out.push(0);
    for item in clean_words.iter().chain(clean_ignores.iter()) {
        let len_bytes = (item.len() as u16).to_le_bytes();
        let entry_bytes = 2 + item.len() * 2;
        if out.len() + entry_bytes > MAX_REQUEST_BYTES {
            return None;
        }
        out.extend_from_slice(&len_bytes);
        for &code in item {
            out.extend_from_slice(&code.to_le_bytes());
        }
    }
    Some(out)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_valid_response_path(path: &str) -> bool {
    path_drive_bit(path).is_some()
        && path.as_bytes().get(2) == Some(&b'\\')
        && !path.chars().any(|c| (c as u32) < 32)
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn decode_response(buf: &[u8]) -> Option<RawResponse> {
    if buf.len() < 16 || buf.len() > MAX_RESPONSE_BYTES || &buf[0..4] != b"FXR2" {
        return None;
    }
    let ready = u32::from_le_bytes(buf[4..8].try_into().ok()?);
    let version = u32::from_le_bytes(buf[8..12].try_into().ok()?);
    let count = u32::from_le_bytes(buf[12..16].try_into().ok()?);
    if count as usize > MAX_HITS {
        return None;
    }
    let mut pos = 16usize;
    let mut hits = Vec::with_capacity(count as usize);
    let mut units = Vec::new();
    for _ in 0..count {
        if pos.checked_add(3)? > buf.len() {
            return None;
        }
        let len = u16::from_le_bytes([buf[pos], buf[pos + 1]]) as usize;
        let kind = buf[pos + 2];
        pos += 3;
        if len == 0 || len > MAX_PATH_CHARS || kind > 1 {
            return None;
        }
        let byte_len = len.checked_mul(2)?;
        let end = pos.checked_add(byte_len)?;
        if end > buf.len() {
            return None;
        }
        units.clear();
        units.reserve(len);
        for &[lo, hi] in buf[pos..end].as_chunks::<2>().0 {
            units.push(u16::from_le_bytes([lo, hi]));
        }
        pos = end;
        let path = String::from_utf16(&units).ok()?;
        if !is_valid_response_path(&path) {
            return None;
        }
        hits.push(ServiceHit { path, file: kind == 1 });
    }
    if pos != buf.len() {
        return None;
    }
    Some(RawResponse { ready, version, hits })
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::Ordering;

    const SC_MANAGER_CONNECT: u32 = 0x0001;
    const SERVICE_QUERY_STATUS: u32 = 0x0004;
    const SC_STATUS_PROCESS_INFO: u32 = 0;
    const SERVICE_RUNNING: u32 = 0x0000_0004;
    const ERROR_SERVICE_DOES_NOT_EXIST: u32 = 1060;
    const ERROR_BROKEN_PIPE: u32 = 109;
    const ERROR_PIPE_NOT_CONNECTED: u32 = 233;
    const ERROR_CANCELLED: u32 = 1223;
    const ERROR_INSTALL_USEREXIT: u32 = 1602;
    const OPEN_EXISTING: u32 = 3;
    const PIPE_ACCESS: u32 = 0x0010_0083; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA | FILE_WRITE_DATA
    const SEE_MASK_NOCLOSEPROCESS: u32 = 0x0000_0040;
    const SEE_MASK_NOASYNC: u32 = 0x0000_0100;
    const SW_SHOWNORMAL: i32 = 1;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[repr(C)]
    #[derive(Default)]
    struct ServiceStatusProcess {
        dw_service_type: u32,
        dw_current_state: u32,
        dw_controls_accepted: u32,
        dw_win32_exit_code: u32,
        dw_service_specific_exit_code: u32,
        dw_check_point: u32,
        dw_wait_hint: u32,
        dw_process_id: u32,
        dw_service_flags: u32,
    }

    #[repr(C)]
    struct ShellExecuteInfoW {
        cb_size: u32,
        f_mask: u32,
        hwnd: *mut c_void,
        lp_verb: *const u16,
        lp_file: *const u16,
        lp_parameters: *const u16,
        lp_directory: *const u16,
        n_show: i32,
        h_inst_app: *mut c_void,
        lp_id_list: *mut c_void,
        lp_class: *const u16,
        hkey_class: *mut c_void,
        dw_hot_key: u32,
        h_icon_or_monitor: *mut c_void,
        h_process: *mut c_void,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attrs: *const c_void,
            creation_disposition: u32,
            flags_and_attrs: u32,
            template_file: *mut c_void,
        ) -> *mut c_void;
        fn ReadFile(
            file: *mut c_void,
            buffer: *mut u8,
            bytes_to_read: u32,
            bytes_read: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn WriteFile(
            file: *mut c_void,
            buffer: *const u8,
            bytes_to_write: u32,
            bytes_written: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn WaitNamedPipeW(name: *const u16, timeout_ms: u32) -> i32;
        fn GetNamedPipeServerProcessId(pipe: *mut c_void, server_pid: *mut u32) -> i32;
        fn GetLastError() -> u32;
        fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
        fn WaitForSingleObject(handle: *mut c_void, timeout_ms: u32) -> u32;
        fn GetExitCodeProcess(process: *mut c_void, exit_code: *mut u32) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenSCManagerW(machine: *const u16, database: *const u16, access: u32) -> *mut c_void;
        fn OpenServiceW(scm: *mut c_void, name: *const u16, access: u32) -> *mut c_void;
        fn QueryServiceStatusEx(
            service: *mut c_void,
            info_level: u32,
            buffer: *mut u8,
            buf_size: u32,
            bytes_needed: *mut u32,
        ) -> i32;
        fn CloseServiceHandle(obj: *mut c_void) -> i32;
    }

    #[link(name = "msi")]
    extern "system" {
        fn MsiEnumRelatedProductsW(
            upgrade_code: *const u16,
            reserved: u32,
            product_index: u32,
            product_buf: *mut u16,
        ) -> u32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteExW(info: *mut ShellExecuteInfoW) -> i32;
    }

    const INVALID_HANDLE: *mut c_void = (-1isize) as *mut c_void;

    struct FileHandle(*mut c_void);
    impl Drop for FileHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE {
                // SAFETY: self.0 is an owned Win32 handle.
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    struct ScHandle(*mut c_void);
    impl Drop for ScHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: self.0 is an owned SCM handle.
                unsafe { CloseServiceHandle(self.0) };
            }
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    enum ServiceState {
        Running(u32),
        Stopped,
        Missing,
        Unavailable,
    }

    fn query_service_state() -> ServiceState {
        // SAFETY: Passing null pointers opens the local SCM with minimal query access.
        let scm = unsafe { OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT) };
        if scm.is_null() {
            return ServiceState::Unavailable;
        }
        let scm = ScHandle(scm);
        let name = wide(SERVICE_NAME);
        // SAFETY: scm is valid and name is null-terminated UTF-16.
        let svc = unsafe { OpenServiceW(scm.0, name.as_ptr(), SERVICE_QUERY_STATUS) };
        if svc.is_null() {
            // SAFETY: GetLastError has no preconditions.
            let err = unsafe { GetLastError() };
            return if err == ERROR_SERVICE_DOES_NOT_EXIST {
                ServiceState::Missing
            } else {
                ServiceState::Unavailable
            };
        }
        let svc = ScHandle(svc);
        let mut ssp = ServiceStatusProcess::default();
        let mut needed = 0u32;
        // SAFETY: ssp matches SC_STATUS_PROCESS_INFO buffer size.
        let ok = unsafe {
            QueryServiceStatusEx(
                svc.0,
                SC_STATUS_PROCESS_INFO,
                (&mut ssp as *mut ServiceStatusProcess).cast::<u8>(),
                std::mem::size_of::<ServiceStatusProcess>() as u32,
                &mut needed,
            )
        };
        if ok == 0 {
            return ServiceState::Unavailable;
        }
        if ssp.dw_current_state == SERVICE_RUNNING && ssp.dw_process_id != 0 {
            ServiceState::Running(ssp.dw_process_id)
        } else {
            ServiceState::Stopped
        }
    }

    fn installed_product_codes() -> Vec<String> {
        let upgrade = wide(UPGRADE_CODE);
        let mut out = Vec::new();
        for index in 0..8u32 {
            let mut buf = [0u16; 39];
            // SAFETY: buf holds 39 UTF-16 units as required by MsiEnumRelatedProductsW.
            let code = unsafe { MsiEnumRelatedProductsW(upgrade.as_ptr(), 0, index, buf.as_mut_ptr()) };
            if code != 0 {
                break;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            if let Ok(s) = String::from_utf16(&buf[..len]) {
                if is_valid_guid(&s) {
                    out.push(s);
                }
            }
        }
        out
    }

    fn bundled_msi_path() -> Option<PathBuf> {
        let exe = std::env::current_exe().ok()?;
        let path = exe.parent()?.join(MSI_REL_PATH);
        let meta = std::fs::symlink_metadata(&path).ok()?;
        meta.is_file().then_some(path)
    }

    fn system_exe(name: &str) -> Option<PathBuf> {
        let mut buf = [0u16; 260];
        // SAFETY: buf has length 260 UTF-16 code units.
        let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
        if len == 0 || len >= buf.len() {
            return None;
        }
        let dir = String::from_utf16(&buf[..len]).ok()?;
        Some(PathBuf::from(dir).join(name))
    }

    fn run_elevated(file: &std::path::Path, params: &str) -> Result<ActionOutcome, String> {
        let file_str = file.to_str().ok_or_else(|| "invalid executable path".to_string())?;
        let verb_w = wide("runas");
        let file_w = wide(file_str);
        let params_w = wide(params);
        let mut info = ShellExecuteInfoW {
            cb_size: std::mem::size_of::<ShellExecuteInfoW>() as u32,
            f_mask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
            hwnd: null_mut(),
            lp_verb: verb_w.as_ptr(),
            lp_file: file_w.as_ptr(),
            lp_parameters: params_w.as_ptr(),
            lp_directory: null(),
            n_show: SW_SHOWNORMAL,
            h_inst_app: null_mut(),
            lp_id_list: null_mut(),
            lp_class: null(),
            hkey_class: null_mut(),
            dw_hot_key: 0,
            h_icon_or_monitor: null_mut(),
            h_process: null_mut(),
        };
        // SAFETY: info and all wide string pointers remain valid for ShellExecuteExW.
        let ok = unsafe { ShellExecuteExW(&mut info) };
        if ok == 0 {
            // SAFETY: GetLastError has no preconditions.
            let err = unsafe { GetLastError() };
            if err == ERROR_CANCELLED {
                return Ok(ActionOutcome::Cancelled);
            }
            return Err(format!("elevation failed (error {err})"));
        }
        if !info.h_process.is_null() {
            let proc_handle = FileHandle(info.h_process);
            // SAFETY: proc_handle is a valid process handle from ShellExecuteExW.
            unsafe { WaitForSingleObject(proc_handle.0, INFINITE) };
            let mut exit_code = 0u32;
            // SAFETY: exit_code is writable and proc_handle is valid.
            if unsafe { GetExitCodeProcess(proc_handle.0, &mut exit_code) } != 0 {
                if exit_code == ERROR_CANCELLED || exit_code == ERROR_INSTALL_USEREXIT {
                    return Ok(ActionOutcome::Cancelled);
                }
                if exit_code != 0 {
                    return Err(format!("installer exited with code {exit_code}"));
                }
            }
        }
        Ok(ActionOutcome::Completed)
    }

    fn exchange(req: &[u8], expected_pid: u32, cancel: Option<&AtomicBool>) -> Option<RawResponse> {
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return None;
        }
        let pipe_w = wide(PIPE_NAME);
        // SAFETY: pipe_w is null-terminated UTF-16.
        unsafe { WaitNamedPipeW(pipe_w.as_ptr(), 200) };
        if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return None;
        }
        // SAFETY: Opens existing local protected-prefix named pipe with minimal read/write/attr rights.
        let raw = unsafe {
            CreateFileW(pipe_w.as_ptr(), PIPE_ACCESS, 0, null(), OPEN_EXISTING, 0, null_mut())
        };
        if raw.is_null() || raw == INVALID_HANDLE {
            return None;
        }
        let pipe = FileHandle(raw);

        // Verify the pipe server PID matches the SCM-reported FixplorNtfsIndex service PID.
        let mut actual_pid = 0u32;
        // SAFETY: pipe.0 is valid and actual_pid is writable.
        if unsafe { GetNamedPipeServerProcessId(pipe.0, &mut actual_pid) } == 0 || actual_pid != expected_pid {
            return None;
        }

        let mut written = 0u32;
        // SAFETY: req slice is valid for req.len() bytes.
        if unsafe { WriteFile(pipe.0, req.as_ptr(), req.len() as u32, &mut written, null_mut()) } == 0
            || written as usize != req.len()
        {
            return None;
        }

        let mut buf = Vec::with_capacity(4096);
        let mut chunk = [0u8; 4096];
        while buf.len() < MAX_RESPONSE_BYTES {
            if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                return None;
            }
            let mut read = 0u32;
            // SAFETY: chunk is valid for chunk.len() bytes.
            let ok = unsafe { ReadFile(pipe.0, chunk.as_mut_ptr(), chunk.len() as u32, &mut read, null_mut()) };
            if ok == 0 {
                // SAFETY: GetLastError has no preconditions.
                let err = unsafe { GetLastError() };
                if err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED {
                    break;
                }
                return None;
            }
            if read == 0 {
                break;
            }
            if buf.len() + read as usize > MAX_RESPONSE_BYTES {
                return None;
            }
            buf.extend_from_slice(&chunk[..read as usize]);
            if let Some(resp) = decode_response(&buf) {
                let ack = 1u8;
                let mut ack_written = 0u32;
                // SAFETY: single byte ack; pipe handle is valid.
                let _ = unsafe { WriteFile(pipe.0, &ack, 1, &mut ack_written, null_mut()) };
                return Some(resp);
            }
        }
        None
    }

    pub fn coverage() -> Coverage {
        let ServiceState::Running(pid) = query_service_state() else {
            return Coverage::default();
        };
        let Some(req) = encode_request(0, &[], &[]) else {
            return Coverage::default();
        };
        match exchange(&req, pid, None) {
            Some(resp) => Coverage { running: true, ready_mask: resp.ready },
            None => Coverage { running: false, ready_mask: 0 },
        }
    }

    pub fn search(words: &[String], dirs_only: bool, ignores: &[String], cancel: &AtomicBool) -> Option<(u32, Vec<ServiceHit>)> {
        let ServiceState::Running(pid) = query_service_state() else {
            return None;
        };
        let op = if dirs_only { 2 } else { 1 };
        let req = encode_request(op, words, ignores)?;
        let resp = exchange(&req, pid, Some(cancel))?;
        Some((resp.ready, resp.hits))
    }

    pub fn query_status() -> Option<NtfsServiceStatus> {
        let installed = !installed_product_codes().is_empty();
        let installer_available = bundled_msi_path().is_some();
        let app_version = pack_version(env!("CARGO_PKG_VERSION"));
        let status = match query_service_state() {
            ServiceState::Missing => NtfsServiceStatus {
                state: "notInstalled",
                drives: Vec::new(),
                version: String::new(),
                update_available: false,
                installer_available,
                installed,
            },
            ServiceState::Stopped => NtfsServiceStatus {
                state: "stopped",
                drives: Vec::new(),
                version: String::new(),
                update_available: false,
                installer_available,
                installed,
            },
            ServiceState::Unavailable => NtfsServiceStatus {
                state: "unavailable",
                drives: Vec::new(),
                version: String::new(),
                update_available: false,
                installer_available,
                installed,
            },
            ServiceState::Running(pid) => {
                if let Some(req) = encode_request(0, &[], &[]) {
                    if let Some(resp) = exchange(&req, pid, None) {
                        return Some(NtfsServiceStatus {
                            state: "active",
                            drives: drives_from_mask(resp.ready),
                            version: format_version(resp.version),
                            update_available: app_version != 0 && resp.version < app_version,
                            installer_available,
                            installed,
                        });
                    }
                }
                NtfsServiceStatus {
                    state: "unavailable",
                    drives: Vec::new(),
                    version: String::new(),
                    update_available: false,
                    installer_available,
                    installed,
                }
            }
        };
        Some(status)
    }

    pub fn install_or_update() -> Result<ActionOutcome, String> {
        let msi = bundled_msi_path().ok_or_else(|| "bundled service installer not found".to_string())?;
        let msi_str = msi.to_str().ok_or_else(|| "invalid installer path".to_string())?;
        if msi_str.contains('"') || msi_str.chars().any(|c| (c as u32) < 32) {
            return Err("invalid characters in installer path".to_string());
        }
        let msiexec = system_exe("msiexec.exe").ok_or_else(|| "msiexec.exe not found".to_string())?;
        let params = format!("/i \"{msi_str}\" /passive /norestart");
        run_elevated(&msiexec, &params)
    }

    pub fn start_service() -> Result<ActionOutcome, String> {
        match query_service_state() {
            ServiceState::Running(_) => return Ok(ActionOutcome::Completed),
            ServiceState::Missing => return Err("service is not installed".to_string()),
            _ => {}
        }
        let sc = system_exe("sc.exe").ok_or_else(|| "sc.exe not found".to_string())?;
        let params = format!("start {SERVICE_NAME}");
        run_elevated(&sc, &params)
    }

    pub fn uninstall_service() -> Result<ActionOutcome, String> {
        let codes = installed_product_codes();
        if codes.is_empty() {
            return Ok(ActionOutcome::Completed);
        }
        let msiexec = system_exe("msiexec.exe").ok_or_else(|| "msiexec.exe not found".to_string())?;
        for code in codes {
            if !is_valid_guid(&code) {
                continue;
            }
            let params = format!("/x {code} /passive /norestart");
            if run_elevated(&msiexec, &params)? == ActionOutcome::Cancelled {
                return Ok(ActionOutcome::Cancelled);
            }
        }
        Ok(ActionOutcome::Completed)
    }
}

#[cfg(windows)]
pub use win::{coverage, install_or_update, query_status, search, start_service, uninstall_service};

#[cfg(not(windows))]
pub fn coverage() -> Coverage {
    Coverage::default()
}

#[cfg(not(windows))]
pub fn search(_words: &[String], _dirs_only: bool, _ignores: &[String], _cancel: &AtomicBool) -> Option<(u32, Vec<ServiceHit>)> {
    None
}

#[cfg(not(windows))]
pub fn query_status() -> Option<NtfsServiceStatus> {
    None
}

#[cfg(not(windows))]
pub fn install_or_update() -> Result<ActionOutcome, String> {
    Err("not supported on this platform".to_string())
}

#[cfg(not(windows))]
pub fn start_service() -> Result<ActionOutcome, String> {
    Err("not supported on this platform".to_string())
}

#[cfg(not(windows))]
pub fn uninstall_service() -> Result<ActionOutcome, String> {
    Err("not supported on this platform".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_pack_and_format_roundtrip() {
        let packed = pack_version("0.1.71");
        assert_eq!(format_version(packed), "0.1.71");
        assert!(pack_version("0.1.72") > packed);
        assert_eq!(pack_version("bad"), 0);
        assert_eq!(format_version(0), "");
    }

    #[test]
    fn drive_bit_and_mask_helpers() {
        assert_eq!(path_drive_bit(r"C:\Users\me"), Some(1 << 2));
        assert_eq!(path_drive_bit("d:/data"), Some(1 << 3));
        assert_eq!(path_drive_bit("/home/me"), None);
        assert_eq!(path_drive_bit(r"\\server\share"), None);
        assert_eq!(drives_from_mask((1 << 2) | (1 << 5)), vec!["C:", "F:"]);
    }

    #[test]
    fn guid_validation_accepts_only_braced_uuid() {
        assert!(is_valid_guid(UPGRADE_CODE));
        assert!(!is_valid_guid("9CFFC007-2507-4EFC-8B01-D88DC2050FCD"));
        assert!(!is_valid_guid("{9CFFC007-2507-4EFC-8B01-D88DC2050FCG}"));
        assert!(!is_valid_guid("{9CFFC007-2507-4EFC-8B01-D88DC2050FCD} /x"));
    }

    #[test]
    fn protocol_request_and_response_codec() {
        let status_req = encode_request(0, &[], &[]).unwrap();
        assert_eq!(status_req, b"FXI2\x00\x00\x00\x00");
        assert!(encode_request(0, &["a".into()], &[]).is_none());

        let search_req = encode_request(1, &["docs".into(), "請求".into()], &[".*".into()]).unwrap();
        assert_eq!(&search_req[0..8], b"FXI2\x01\x02\x01\x00");
        assert!(encode_request(1, &[], &[]).is_none());

        let path = r"C:\Users\me\docs.txt";
        let units: Vec<u16> = path.encode_utf16().collect();
        let mut raw = Vec::new();
        raw.extend_from_slice(b"FXR2");
        raw.extend_from_slice(&(1u32 << 2).to_le_bytes());
        raw.extend_from_slice(&pack_version("0.1.71").to_le_bytes());
        raw.extend_from_slice(&1u32.to_le_bytes());
        raw.extend_from_slice(&(units.len() as u16).to_le_bytes());
        raw.push(1);
        for u in units {
            raw.extend_from_slice(&u.to_le_bytes());
        }
        let decoded = decode_response(&raw).unwrap();
        assert_eq!(decoded.ready, 1 << 2);
        assert_eq!(format_version(decoded.version), "0.1.71");
        assert_eq!(decoded.hits, vec![ServiceHit { path: path.to_string(), file: true }]);

        // Reject wrong magic, trailing byte, and non-drive path
        let mut bad = raw.clone();
        bad[0] = b'X';
        assert!(decode_response(&bad).is_none());
        let mut trailing = raw.clone();
        trailing.push(0);
        assert!(decode_response(&trailing).is_none());

        let unc = r"\\server\share\x";
        let unc_u: Vec<u16> = unc.encode_utf16().collect();
        let mut unc_raw = Vec::new();
        unc_raw.extend_from_slice(b"FXR2");
        unc_raw.extend_from_slice(&0u32.to_le_bytes());
        unc_raw.extend_from_slice(&0u32.to_le_bytes());
        unc_raw.extend_from_slice(&1u32.to_le_bytes());
        unc_raw.extend_from_slice(&(unc_u.len() as u16).to_le_bytes());
        unc_raw.push(1);
        for u in unc_u {
            unc_raw.extend_from_slice(&u.to_le_bytes());
        }
        assert!(decode_response(&unc_raw).is_none());
    }
}
