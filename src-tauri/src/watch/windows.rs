//! Windows のフォルダ 1 つの監視。
//!
//! 監視はフォルダを開いたままにする。Windows は、下に開いたままのものがあるフォルダの改名・削除を断るので、
//! ディレクトリの oplock で、他のアプリ（と Fixplor 自身）がそうしようとしたことを知り、監視を手放す。
//! oplock の無い場所（ネットワークのドライブ）では知りようがなく、出ている間は上のフォルダが使用中になる。

use super::Changed;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, ERROR_IO_PENDING, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Storage::FileSystem::{
    BusTypeMmc, BusTypeSd, BusTypeUsb, CreateFileW, FileRemoteProtocolInfo, FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification, GetDriveTypeW, GetFileInformationByHandleEx,
    GetVolumePathNameW, FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_CREATION, FILE_NOTIFY_CHANGE_DIR_NAME,
    FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_READ_ATTRIBUTES, FILE_REMOTE_PROTOCOL_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Ioctl::{
    PropertyStandardQuery, StorageDeviceProperty, FSCTL_REQUEST_OPLOCK, IOCTL_STORAGE_QUERY_PROPERTY, OPLOCK_LEVEL_CACHE_HANDLE, OPLOCK_LEVEL_CACHE_READ, REQUEST_OPLOCK_CURRENT_VERSION, REQUEST_OPLOCK_INPUT_BUFFER,
    REQUEST_OPLOCK_INPUT_FLAG_REQUEST, REQUEST_OPLOCK_OUTPUT_BUFFER, STORAGE_DEVICE_DESCRIPTOR, STORAGE_PROPERTY_QUERY,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForMultipleObjects, INFINITE};
use windows::Win32::System::IO::{CancelIoEx, DeviceIoControl, GetOverlappedResult, OVERLAPPED};

const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_CDROM: u32 = 5;
/// `WNNC_NET_SMB`
const SMB: u32 = 0x0002_0000;

struct Event(HANDLE);

// SAFETY: a Windows event can be used from any thread
unsafe impl Send for Event {}
unsafe impl Sync for Event {}

impl Event {
    fn new() -> Option<Self> {
        unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.ok().map(Event)
    }
}

impl Drop for Event {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

pub struct Watch {
    stop: Arc<Event>,
    running: Arc<AtomicBool>,
}

impl Watch {
    pub fn alive(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = unsafe { SetEvent(self.stop.0) };
    }
}

/// 他のデバイスの変更が届くのは SMB の共有だけ。WebDAV のドライブや WSL などには届かない
pub fn unnoticed(dir: &Path) -> bool {
    let text = dir.to_string_lossy().to_ascii_lowercase();
    text.starts_with(r"\\wsl$\") || text.starts_with(r"\\wsl.localhost\") || protocol(dir).is_some_and(|p| p != SMB)
}

/// ネットワークの場所にあるフォルダの通信の方式（`WNNC_NET_*`）。このデバイスの中のもの・開けないものは None
fn protocol(dir: &Path) -> Option<u32> {
    let name = HSTRING::from(dir.as_os_str());
    let handle = unsafe { CreateFileW(&name, FILE_READ_ATTRIBUTES.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None) }.ok()?;
    let mut info = FILE_REMOTE_PROTOCOL_INFO::default();
    let asked = unsafe { GetFileInformationByHandleEx(handle, FileRemoteProtocolInfo, (&mut info as *mut FILE_REMOTE_PROTOCOL_INFO).cast(), size_of::<FILE_REMOTE_PROTOCOL_INFO>() as u32) };
    let _ = unsafe { CloseHandle(handle) };
    asked.is_ok().then_some(info.Protocol)
}

pub fn watch(dir: &Path, changed: Changed) -> Option<Watch> {
    let stop = Arc::new(Event::new()?);
    let running = Arc::new(AtomicBool::new(true));
    let (dir, stopped, flag) = (dir.to_path_buf(), stop.clone(), running.clone());
    // 開くのに時間がかかる場所（切れたネットワークのドライブ）があるので、開くのもこのスレッドで行う
    std::thread::Builder::new()
        .name("folder-watch".into())
        .spawn(move || {
            run(&dir, &stopped, &changed);
            flag.store(false, Ordering::Relaxed);
        })
        .ok()?;
    Some(Watch { stop, running })
}

/// 開いている間の取っ手。手放すときは、監視の取っ手を先に閉じる（oplock の取っ手を閉じると、待っていた操作が進む）。
/// 欄は、書いた順に閉じる
struct Held {
    change: Change,
    lock: Option<Oplock>,
}

/// `FindFirstChangeNotificationW` の取っ手
struct Change(HANDLE);

impl Drop for Change {
    fn drop(&mut self) {
        let _ = unsafe { FindCloseChangeNotification(self.0) };
    }
}

fn run(dir: &Path, stop: &Event, changed: &Changed) {
    if ejectable(dir) {
        return;
    }
    let name = HSTRING::from(dir.as_os_str());
    let filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_ATTRIBUTES | FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_CREATION;
    let Ok(handle) = (unsafe { FindFirstChangeNotificationW(&name, false, filter) }) else { return };
    let change = Change(handle);
    let mut held = Held { change, lock: Oplock::request(&name) };
    loop {
        let mut handles = vec![stop.0, held.change.0];
        handles.extend(held.lock.as_ref().map(|l| l.broken.0));
        let woke = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
        match woke.0.wrapping_sub(WAIT_OBJECT_0.0) {
            1 => {
                changed();
                if unsafe { FindNextChangeNotification(held.change.0) }.is_err() {
                    return;
                }
            }
            2 => {
                // 読み取りの分が残る切れ方は、フォルダか上のフォルダを改名・削除しようとしている。全部切れるのは、中身の変更
                if held.lock.as_ref().is_some_and(|l| l.kept() & OPLOCK_LEVEL_CACHE_READ != 0) {
                    drop(held);
                    return changed();
                }
                held.lock = None;
                held.lock = Oplock::request(&name);
                changed();
            }
            // 止める合図か、待てなかった
            _ => return,
        }
    }
}

/// フォルダの oplock（読み取りと取っ手）。切れると `broken` が立つ
struct Oplock {
    dir: HANDLE,
    broken: Event,
    /// 要求が終わるまで、カーネルが書く先
    io: Box<(OVERLAPPED, REQUEST_OPLOCK_OUTPUT_BUFFER)>,
}

impl Oplock {
    fn request(path: &HSTRING) -> Option<Self> {
        let broken = Event::new()?;
        let dir = unsafe { CreateFileW(path, FILE_LIST_DIRECTORY.0, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED, None) }.ok()?;
        let overlapped = OVERLAPPED { hEvent: broken.0, ..Default::default() };
        let mut io = Box::new((overlapped, REQUEST_OPLOCK_OUTPUT_BUFFER::default()));
        let input = REQUEST_OPLOCK_INPUT_BUFFER {
            StructureVersion: REQUEST_OPLOCK_CURRENT_VERSION as u16,
            StructureLength: size_of::<REQUEST_OPLOCK_INPUT_BUFFER>() as u16,
            RequestedOplockLevel: OPLOCK_LEVEL_CACHE_READ | OPLOCK_LEVEL_CACHE_HANDLE,
            Flags: REQUEST_OPLOCK_INPUT_FLAG_REQUEST,
        };
        let (overlapped, output) = &mut *io;
        let sent = unsafe {
            DeviceIoControl(
                dir,
                FSCTL_REQUEST_OPLOCK,
                Some((&input as *const REQUEST_OPLOCK_INPUT_BUFFER).cast()),
                size_of::<REQUEST_OPLOCK_INPUT_BUFFER>() as u32,
                Some((output as *mut REQUEST_OPLOCK_OUTPUT_BUFFER).cast()),
                size_of::<REQUEST_OPLOCK_OUTPUT_BUFFER>() as u32,
                None,
                Some(overlapped),
            )
        };
        // 認められると、要求は切れるまで終わらない
        if sent.is_err_and(|e| e.code() == ERROR_IO_PENDING.to_hresult()) {
            Some(Self { dir, broken, io })
        } else {
            let _ = unsafe { CloseHandle(dir) };
            None
        }
    }

    /// 切れた後に残った分
    fn kept(&self) -> u32 {
        self.io.1.NewOplockLevel
    }
}

impl Drop for Oplock {
    fn drop(&mut self) {
        let mut bytes = 0;
        unsafe {
            let _ = CancelIoEx(self.dir, Some(&self.io.0));
            // 終わるまで待ってから、書き込み先を手放す
            let _ = GetOverlappedResult(self.dir, &self.io.0, &mut bytes, true);
            let _ = CloseHandle(self.dir);
        }
    }
}

/// 取り外すドライブ（USB メモリ・USB のディスク・SD カードなど）。監視していると取り外せないことがあるので、監視しない
fn ejectable(dir: &Path) -> bool {
    let mut volume = [0u16; 261];
    if unsafe { GetVolumePathNameW(&HSTRING::from(dir.as_os_str()), &mut volume) }.is_err() {
        return false;
    }
    match unsafe { GetDriveTypeW(PCWSTR(volume.as_ptr())) } {
        DRIVE_REMOVABLE | DRIVE_CDROM => true,
        // USB のディスクは固定のドライブに見えるので、つなぎ方を尋ねる（`X:\` の形のドライブだけ）
        DRIVE_FIXED if volume.iter().position(|&c| c == 0) == Some(3) => on_removable_bus(volume[0]),
        _ => false,
    }
}

fn on_removable_bus(letter: u16) -> bool {
    let device: Vec<u16> = [u16::from(b'\\'), u16::from(b'\\'), u16::from(b'.'), u16::from(b'\\'), letter, u16::from(b':'), 0].to_vec();
    // 中身は読まないので、権限の要らない開き方
    let Ok(handle) = (unsafe { CreateFileW(PCWSTR(device.as_ptr()), 0, FILE_SHARE_READ | FILE_SHARE_WRITE, None, OPEN_EXISTING, FILE_FLAGS_AND_ATTRIBUTES(0), None) }) else { return false };
    let query = STORAGE_PROPERTY_QUERY { PropertyId: StorageDeviceProperty, QueryType: PropertyStandardQuery, ..Default::default() };
    let mut out = [0u8; 1024];
    let mut len = 0;
    let asked = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            Some((&query as *const STORAGE_PROPERTY_QUERY).cast()),
            size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            Some(out.as_mut_ptr().cast()),
            out.len() as u32,
            Some(&mut len),
            None,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    if asked.is_err() || (len as usize) < size_of::<STORAGE_DEVICE_DESCRIPTOR>() {
        return false;
    }
    // SAFETY: the system wrote a whole descriptor there
    let found = unsafe { std::ptr::read_unaligned(out.as_ptr().cast::<STORAGE_DEVICE_DESCRIPTOR>()) };
    [BusTypeUsb, BusTypeSd, BusTypeMmc].contains(&found.BusType)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    fn watched(dir: &Path) -> (Watch, mpsc::Receiver<()>) {
        let (tx, rx) = mpsc::channel();
        let changed = Arc::new(move || {
            let _ = tx.send(());
        });
        let watch = watch(dir, changed).unwrap();
        // the watch is armed by its own thread
        std::thread::sleep(Duration::from_millis(500));
        (watch, rx)
    }

    fn told(rx: &mpsc::Receiver<()>) -> bool {
        let told = rx.recv_timeout(Duration::from_secs(5)).is_ok();
        std::thread::sleep(Duration::from_millis(200));
        while rx.try_recv().is_ok() {}
        told
    }

    fn ends(watch: &Watch) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        while watch.alive() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        !watch.alive()
    }

    #[test]
    fn only_network_folders_other_than_smb_shares_miss_changes_made_elsewhere() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(protocol(tmp.path()), None);
        assert!(!unnoticed(tmp.path()));
        // the administrative share of this system
        let shared = std::path::PathBuf::from(tmp.path().to_str().unwrap().replacen("C:", r"\\localhost\C$", 1));
        assert_eq!(protocol(&shared), Some(SMB));
        assert!(!unnoticed(&shared));
        assert!(unnoticed(Path::new(r"\\wsl.localhost\Any\home")));
    }

    #[test]
    fn changes_are_told_more_than_once() {
        let tmp = tempfile::tempdir().unwrap();
        let (watch, rx) = watched(tmp.path());
        let file = tmp.path().join("a.txt");
        std::fs::write(&file, "1").unwrap();
        assert!(told(&rx));
        std::fs::rename(&file, tmp.path().join("b.txt")).unwrap();
        assert!(told(&rx));
        std::fs::remove_file(tmp.path().join("b.txt")).unwrap();
        assert!(told(&rx));
        assert!(watch.alive());
    }

    #[test]
    fn a_folder_above_a_watched_one_can_still_be_renamed() {
        let tmp = tempfile::tempdir().unwrap();
        let above = tmp.path().join("a");
        std::fs::create_dir_all(above.join("b")).unwrap();
        let (watch, rx) = watched(&above.join("b"));
        // a change first: the oplock is asked again after it
        std::fs::write(above.join("b").join("x"), "1").unwrap();
        assert!(told(&rx));
        std::fs::rename(&above, tmp.path().join("c")).unwrap();
        assert!(ends(&watch));
        assert!(told(&rx));
    }

    #[test]
    fn a_watched_folder_can_be_deleted_with_the_one_above_it() {
        let tmp = tempfile::tempdir().unwrap();
        let above = tmp.path().join("a");
        std::fs::create_dir_all(above.join("b")).unwrap();
        let (watch, _rx) = watched(&above.join("b"));
        std::fs::remove_dir_all(&above).unwrap();
        assert!(!above.exists());
        assert!(ends(&watch));
    }
}
