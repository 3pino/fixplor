//! Tells whether the OS trash really keeps an item.
//!
//! Windows deletes for good, without an error, when the drive has no Recycle Bin (network drives, USB sticks),
//! when the bin is turned off for the drive, or when the item is larger than the bin. So this is checked before
//! anything is handed to the shell, and such items are refused with the code `no_trash` (nothing was deleted).
//! On Linux the trash library never deletes for good; it fails instead.

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use super::error::{FsError, FsResult};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::path::Path;

/// Fails with `no_trash` when moving `path` to the trash would delete it for good
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn check(path: &Path) -> FsResult<()> {
    #[cfg(windows)]
    {
        // A name with an unpaired surrogate is not handed to the shell. Items like this that other apps put in the bin
        // are still listed and restored (`os_trash.rs`)
        if path.file_name().is_some_and(|n| n.to_str().is_none()) {
            return Err(no_trash(path, "この名前はゴミ箱に入れられません"));
        }
        let Some(volume) = win::volume_of(path) else {
            return Err(no_trash(path, "ドライブの種類を確認できません"));
        };
        if !win::has_bin(&volume) {
            return Err(no_trash(path, "このドライブにはゴミ箱がありません"));
        }
        let settings = win::settings_of(&volume);
        if settings.off {
            return Err(no_trash(path, "このドライブは、ゴミ箱を使わない設定です"));
        }
        if let Some(max) = settings.max_bytes.filter(|&n| n > 0) {
            let size = super::ops::size(path)?;
            // An unreadable folder cannot be measured, so do not risk it
            if size.partial || size.size > max {
                return Err(no_trash(path, "ゴミ箱の大きさを超えています"));
            }
        } else {
            return Err(no_trash(path, "ゴミ箱の容量を確認できません"));
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn no_trash(path: &Path, why: &str) -> FsError {
    FsError::new("no_trash", format!("ゴミ箱へ移せません（{why}）。削除していません: {}", path.display()))
}

/// Drives (`Z:\`) whose items would be deleted for good. Empty on other systems, where the trash refuses by itself
pub fn drives_without_trash() -> Vec<String> {
    #[cfg(windows)]
    {
        ('A'..='Z')
            .map(|c| format!("{c}:\\"))
            .filter(|root| {
                let volume = win::wide(std::ffi::OsStr::new(root));
                let settings = win::settings_of(&volume);
                win::exists(&volume) && (!win::has_bin(&volume) || settings.off || settings.max_bytes.unwrap_or(0) == 0)
            })
            .collect()
    }
    #[cfg(not(windows))]
    Vec::new()
}

#[cfg(windows)]
mod win {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW};
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

    const DRIVE_NO_ROOT_DIR: u32 = 1;
    const DRIVE_FIXED: u32 = 3;

    pub fn wide(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// The mount point that holds `path` (`C:\`, or a folder where a volume is mounted), ending with 0
    pub fn volume_of(path: &Path) -> Option<Vec<u16>> {
        let name = wide(path.as_os_str());
        let mut out = vec![0u16; name.len().max(260) + 1];
        // SAFETY: both buffers end with 0 (or are zeroed) and live during the call
        unsafe { GetVolumePathNameW(PCWSTR(name.as_ptr()), &mut out) }.ok()?;
        let end = out.iter().position(|&c| c == 0)?;
        out.truncate(end + 1);
        Some(out)
    }

    fn kind(volume: &[u16]) -> u32 {
        // SAFETY: `volume` ends with 0 and lives during the call
        unsafe { GetDriveTypeW(PCWSTR(volume.as_ptr())) }
    }

    pub fn exists(volume: &[u16]) -> bool {
        kind(volume) > DRIVE_NO_ROOT_DIR
    }

    /// Only fixed drives have a bin (an external hard disk counts as fixed; a USB stick, a network drive and a disc do not)
    pub fn has_bin(volume: &[u16]) -> bool {
        kind(volume) == DRIVE_FIXED
    }

    pub struct Settings {
        pub off: bool,
        pub max_bytes: Option<u64>,
    }

    /// The bin settings of a volume (the properties dialog of the Recycle Bin). Missing settings are not a guarantee
    pub fn settings_of(volume: &[u16]) -> Settings {
        let mut name = [0u16; 64];
        // SAFETY: the buffer is zeroed and longer than any `\\?\Volume{GUID}\`
        if unsafe { GetVolumeNameForVolumeMountPointW(PCWSTR(volume.as_ptr()), &mut name) }.is_err() {
            return Settings { off: false, max_bytes: None };
        }
        let text = String::from_utf16_lossy(&name);
        let guid = text.find('{').and_then(|a| text[a..].find('}').map(|b| text[a..=a + b].to_string()));
        let Some(guid) = guid else { return Settings { off: false, max_bytes: None } };
        let key = wide(OsStr::new(&format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\{guid}")));
        Settings {
            off: read_dword(&key, w!("NukeOnDelete")) != Some(0),
            max_bytes: read_dword(&key, w!("MaxCapacity")).map(|mb| u64::from(mb) * 1024 * 1024),
        }
    }

    fn read_dword(key: &[u16], value: PCWSTR) -> Option<u32> {
        let mut data = 0u32;
        let mut len = std::mem::size_of::<u32>() as u32;
        // SAFETY: `data` is as large as `len` tells, and all pointers live during the call
        let r = unsafe { RegGetValueW(HKEY_CURRENT_USER, PCWSTR(key.as_ptr()), value, RRF_RT_REG_DWORD, None, Some((&raw mut data).cast()), Some(&mut len)) };
        (r == ERROR_SUCCESS).then_some(data)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_system_drive_has_a_bin_and_a_network_path_does_not() {
            let system = std::env::var("SystemRoot").unwrap();
            let volume = volume_of(Path::new(&system)).unwrap();
            assert!(exists(&volume));
            assert!(has_bin(&volume));
            assert!(!has_bin(&wide(OsStr::new("\\\\host\\share\\"))));
        }
    }
}

#[cfg(all(test, windows))]
mod name_tests {
    use std::os::windows::ffi::OsStringExt;

    #[test]
    fn a_name_the_bin_cannot_list_is_kept_out_of_it() {
        let name = std::ffi::OsString::from_wide(&[0x61, 0xD800]);
        // Refused before the drive is looked at
        let e = super::check(&std::env::temp_dir().join(name)).unwrap_err();
        assert_eq!(e.code, "no_trash");
    }
}
