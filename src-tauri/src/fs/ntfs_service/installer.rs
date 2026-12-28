//! サービスのインストール・更新・開始・削除（設定のボタンから）。
//!
//! Fixplor は利用者ごとに入り、同梱の MSI も利用者が書き換えられる場所にある。MSI は管理者の権限で動くので、
//! アプリに埋め込んだ SHA-256 と照合し、終わるまで書き換えも差し替えもできないように開いたままにする。
//! `msiexec` 自体は昇格させない。昇格の確認は Windows インストーラーが MSI について出す（発行元は「不明」と出る）。
//! アプリ本体が書き換えられる危険は残る（development/design.md の「NTFS インデックスサービス」）。

use super::client::{exchange, process, Failure, Process, SERVICE_NAME};
use super::{protocol, ActionError, ActionOutcome, Drives, NtfsServiceStatus, ServiceState};
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use windows::core::{w, Owned, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_CANCELLED, HANDLE};
use windows::Win32::Storage::FileSystem::{GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY, FILE_SHARE_READ, FILE_SHARE_WRITE, VOLUME_NAME_DOS};
use windows::Win32::System::ApplicationInstallationAndServicing::{MsiEnumRelatedProductsW, MsiGetProductInfoW, INSTALLPROPERTY_VERSIONSTRING};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;
use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

/// `windows/index/fixplor-ntfs-index.wxs` と同じ
const UPGRADE_CODE: PCWSTR = w!("{9CFFC007-2507-4EFC-8B01-D88DC2050FCD}");
/// 同梱の MSI の SHA-256（`build.rs`。MSI 無しで作った開発用のビルドでは空）
pub(super) const MSI_SHA256: &str = env!("FIXPLOR_NTFS_MSI_SHA256");
/// 同梱のサービスの版（`windows/index/revisions.txt`）
const REVISION: &str = env!("FIXPLOR_NTFS_SERVICE_REVISION");
/// 同梱の MSI が無い・中身が違うときに、利用者がすること
const REINSTALL: &str = "Fixplor を入れ直してください";

fn bundled_msi() -> Option<PathBuf> {
    let path = std::env::current_exe().ok()?.parent()?.join(r"windows-service\fixplor-ntfs-index.msi");
    (!MSI_SHA256.is_empty() && path.is_file()).then_some(path)
}

/// 入っているサービスの製品コード
fn product_code() -> Option<HSTRING> {
    let mut buf = [0u16; 39];
    // SAFETY: 製品コードは終わりの 0 を含めて 39 文字
    let error = unsafe { MsiEnumRelatedProductsW(UPGRADE_CODE, None, 0, PWSTR(buf.as_mut_ptr())) };
    (error == 0).then(|| HSTRING::from_wide(&buf[..38]))
}

pub fn installed() -> bool {
    product_code().is_some()
}

/// 入っているサービスの版（MSI の版 `1.0.番号` の番号）
pub(super) fn installed_revision() -> Option<u32> {
    let code = product_code()?;
    let mut buf = [0u16; 64];
    let mut len = buf.len() as u32;
    // SAFETY: buf の長さを len で渡している
    let error = unsafe { MsiGetProductInfoW(&code, INSTALLPROPERTY_VERSIONSTRING, Some(PWSTR(buf.as_mut_ptr())), Some(&mut len)) };
    if error != 0 {
        return Some(0);
    }
    Some(String::from_utf16_lossy(&buf[..len as usize]).rsplit('.').next().and_then(|n| n.parse().ok()).unwrap_or(0))
}

pub fn status() -> Option<NtfsServiceStatus> {
    let installed = installed_revision();
    let mut drives = Drives::default();
    let state = match process() {
        Process::Missing => ServiceState::NotInstalled,
        Process::Stopped => ServiceState::Stopped,
        Process::Starting => ServiceState::Starting,
        Process::Unknown => ServiceState::Unavailable,
        Process::Running(pid) => match protocol::encode(None).ok_or(Failure::Other).and_then(|r| exchange(pid, &r, &AtomicBool::new(false))) {
            Ok(answer) => {
                drives = answer.drives;
                ServiceState::Active
            }
            Err(Failure::NoPipe) => ServiceState::Incompatible,
            Err(_) => ServiceState::Unavailable,
        },
    };
    let names = |mask: u32| -> Vec<String> { (0..26u8).filter(|i| mask & (1 << i) != 0).map(|i| format!("{}:", char::from(b'A' + i))).collect() };
    let bundled: u32 = REVISION.parse().unwrap_or(0);
    Some(NtfsServiceStatus {
        state,
        drives: names(drives.ready),
        building: names(drives.building),
        revision: installed.unwrap_or(0),
        update_available: installed.is_some_and(|r| r < bundled),
        installer_available: bundled_msi().is_some(),
    })
}

/// 中身を照合した MSI。持っているあいだ、書き換え・削除・名前の変更・途中のフォルダの差し替えができない
pub(super) struct VerifiedMsi {
    /// リンクやジャンクションを解いた、実体の場所
    pub(super) path: PathBuf,
    _file: File,
    _folders: Vec<File>,
}

fn identity(file: &File) -> Result<(u32, u32, u32), ActionError> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file は開いている
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }.map_err(|e| ActionError::new("ntfs-msi-identity", e.code().0 as u32))?;
    Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

pub(super) fn verify(msi: &Path, sha256: &str) -> Result<VerifiedMsi, ActionError> {
    let failed = |e: std::io::Error| ActionError::new("ntfs-msi-open", e.raw_os_error().unwrap_or(0) as u32);
    let open = |path: &Path| OpenOptions::new().read(true).share_mode(FILE_SHARE_READ.0).open(path).map_err(failed);
    let mut file = open(msi)?;
    let mut buf = vec![0u16; 32 * 1024];
    // SAFETY: file は開いている
    let len = unsafe { GetFinalPathNameByHandleW(HANDLE(file.as_raw_handle()), &mut buf, VOLUME_NAME_DOS) } as usize;
    let real = String::from_utf16(buf.get(..len).unwrap_or_default()).unwrap_or_default();
    // `\\?\C:\…` 以外（共有フォルダなど）は、途中を固定できない
    let path = PathBuf::from(real.strip_prefix(r"\\?\").filter(|p| super::path_drive_bit(p).is_some() && !p.contains('"')).ok_or(ActionError::new("ntfs-msi-location", 0))?);
    // 削除を共有しないで開いておくと、フォルダの名前の変更も差し替えもできない
    let folders = path.ancestors().skip(1).map(|dir| OpenOptions::new().access_mode(FILE_LIST_DIRECTORY.0).share_mode(FILE_SHARE_READ.0 | FILE_SHARE_WRITE.0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0).open(dir)).collect::<Result<Vec<_>, _>>().map_err(failed)?;
    // 固定し終えた場所が、いま照合する実体を指していること
    if identity(&open(&path)?)? != identity(&file)? {
        return Err(ActionError::new("ntfs-msi-moved", 0));
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(failed)?;
    let actual: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if actual != sha256 {
        return Err(ActionError { hint: Some(REINSTALL), ..ActionError::new("ntfs-msi-mismatch", 0) });
    }
    Ok(VerifiedMsi { path, _file: file, _folders: folders })
}

fn system_program(name: &str) -> Result<PathBuf, ActionError> {
    let mut buf = [0u16; 260];
    // SAFETY: buf の長さはスライスが持つ
    let len = unsafe { GetSystemDirectoryW(Some(&mut buf)) } as usize;
    let dir = buf.get(..len).filter(|d| !d.is_empty()).ok_or(ActionError::new("ntfs-system-dir", 0))?;
    Ok(PathBuf::from(String::from_utf16_lossy(dir)).join(name))
}

fn msiexec(arguments: &str) -> Result<ActionOutcome, ActionError> {
    // Windows のサインアウト中は、起動しない
    let status = tauri_kit::session_end::status(std::process::Command::new(system_program("msiexec.exe")?).raw_arg(arguments)).map_err(|e| ActionError::new("ntfs-msiexec-launch", e.raw_os_error().unwrap_or(0) as u32))?;
    match status.code() {
        // 3010・1641: 済んだが、Windows の再起動が要る
        Some(0 | 3010 | 1641) => Ok(ActionOutcome::Completed),
        Some(1602 | 1223) => Ok(ActionOutcome::Cancelled),
        Some(1618) => Err(ActionError { hint: Some("別のインストールの終了後にお試しください"), ..ActionError::new("ntfs-msiexec", 1618) }),
        code => Err(ActionError::new("ntfs-msiexec", code.unwrap_or(-1) as u32)),
    }
}

pub(super) fn install_verified(msi: &VerifiedMsi) -> Result<ActionOutcome, ActionError> {
    msiexec(&format!("/i \"{}\" /passive /norestart", msi.path.display()))
}

pub fn install() -> Result<ActionOutcome, ActionError> {
    let msi = bundled_msi().ok_or(ActionError { hint: Some(REINSTALL), ..ActionError::new("ntfs-msi-missing", 0) })?;
    install_verified(&verify(&msi, MSI_SHA256)?)
}

pub fn uninstall() -> Result<ActionOutcome, ActionError> {
    match product_code() {
        Some(code) => msiexec(&format!("/x {code} /passive /norestart")),
        None => Ok(ActionOutcome::Completed),
    }
}

/// 止まっているサービスを始める。昇格するのは Windows の `sc.exe` のみで、動くのは Program Files に入っているサービス
pub fn start() -> Result<ActionOutcome, ActionError> {
    let sc = HSTRING::from(system_program("sc.exe")?.as_path());
    // SAFETY: SERVICE_NAME は終わりが 0 の定数
    let arguments = HSTRING::from(format!("start {}", unsafe { SERVICE_NAME.to_string() }.unwrap_or_default()));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: w!("runas"),
        lpFile: PCWSTR(sc.as_ptr()),
        lpParameters: PCWSTR(arguments.as_ptr()),
        nShow: SW_HIDE.0,
        ..Default::default()
    };
    tauri_kit::session_end::check().map_err(|e| ActionError::new("ntfs-sc-launch", e.raw_os_error().unwrap_or(0) as u32))?;
    // SAFETY: 文字列は、呼び出しのあいだ生きている。返ったプロセスのハンドルは Owned が閉じる
    unsafe {
        if let Err(e) = ShellExecuteExW(&mut info) {
            return if e.code() == ERROR_CANCELLED.to_hresult() { Ok(ActionOutcome::Cancelled) } else { Err(ActionError::new("ntfs-sc-launch", e.code().0 as u32)) };
        }
        let sc = Owned::new(info.hProcess);
        WaitForSingleObject(*sc, INFINITE);
        let mut code = 0;
        GetExitCodeProcess(*sc, &mut code).map_err(|e| ActionError::new("ntfs-sc-wait", e.code().0 as u32))?;
        // 1056: もう動いている
        if code == 0 || code == 1056 { Ok(ActionOutcome::Completed) } else { Err(ActionError::new("ntfs-sc", code)) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256(data: &[u8]) -> String {
        Sha256::digest(data).iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn 中身が違う_msi_は使わない() {
        let t = tempfile::tempdir().unwrap();
        let msi = t.path().join("a.msi");
        std::fs::write(&msi, b"changed").unwrap();
        assert!(verify(&msi, &sha256(b"original")).is_err());
        assert!(verify(&msi, "").is_err());
        assert!(verify(&t.path().join("none.msi"), &sha256(b"")).is_err());
        assert!(verify(&msi, &sha256(b"changed")).is_ok());
    }

    #[test]
    fn 照合したあとは_書き換えも差し替えもできない() {
        let t = tempfile::tempdir().unwrap();
        let folder = t.path().join("app").join("windows-service");
        std::fs::create_dir_all(&folder).unwrap();
        let msi = folder.join("a.msi");
        std::fs::write(&msi, b"original").unwrap();
        let held = verify(&msi, &sha256(b"original")).unwrap();
        assert!(std::fs::write(&msi, b"changed").is_err());
        assert!(std::fs::remove_file(&msi).is_err());
        assert!(std::fs::rename(&msi, folder.join("b.msi")).is_err());
        assert!(std::fs::rename(&folder, t.path().join("app").join("moved")).is_err());
        assert!(std::fs::rename(t.path().join("app"), t.path().join("moved")).is_err());
        // 読むことはできる（Windows インストーラーも、読み取りの共有で開く）
        assert_eq!(std::fs::read(&held.path).unwrap(), b"original");
        drop(held);
        std::fs::rename(t.path().join("app"), t.path().join("moved")).unwrap();
    }

    #[test]
    fn 途中のフォルダがジャンクションでも_照合した実体の場所を使う() {
        let t = tempfile::tempdir().unwrap();
        for (dir, text) in [("real", "original"), ("evil", "changed")] {
            std::fs::create_dir(t.path().join(dir)).unwrap();
            std::fs::write(t.path().join(dir).join("a.msi"), text).unwrap();
        }
        let link = t.path().join("link");
        let junction = |to: &str| {
            let done = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&link).arg(t.path().join(to)).output().unwrap();
            assert!(done.status.success(), "{done:?}");
        };
        junction("real");
        let held = verify(&link.join("a.msi"), &sha256(b"original")).unwrap();
        assert!(held.path.ends_with(r"real\a.msi"), "{:?}", held.path);
        std::fs::remove_dir(&link).unwrap();
        junction("evil");
        assert_eq!(std::fs::read(link.join("a.msi")).unwrap(), b"changed");
        assert_eq!(std::fs::read(&held.path).unwrap(), b"original");
        assert!(verify(&link.join("a.msi"), &sha256(b"original")).is_err());
    }
}
