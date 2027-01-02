//! デバイスの名前・今の時刻・起動した時刻。

use super::store::now_ms;

/// ファイル名に入れるデバイスの名前
pub fn name() -> String {
    clean(&raw_name())
}

fn clean(raw: &str) -> String {
    let name: String = raw.trim().chars().map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '_' } else { c }).take(32).collect();
    if name.is_empty() {
        "このデバイス".to_string()
    } else {
        name
    }
}

#[cfg(windows)]
fn raw_name() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_default()
}

#[cfg(target_os = "linux")]
fn raw_name() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname").unwrap_or_default()
}

#[cfg(target_os = "android")]
fn raw_name() -> String {
    // `PROP_VALUE_MAX`
    let mut value = [0u8; 92];
    // SAFETY: the name ends with a NUL, and `value` holds the longest value a property can have
    let length = unsafe { libc::__system_property_get(c"ro.product.model".as_ptr(), value.as_mut_ptr().cast()) };
    String::from_utf8_lossy(&value[..usize::try_from(length).unwrap_or(0).min(value.len())]).into_owned()
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
fn raw_name() -> String {
    String::new()
}

fn format(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> String {
    format!("{year:04}-{month:02}-{day:02} {hour:02}{minute:02}")
}

/// 今の時刻（このデバイスの時間帯。`2027-01-02 1530`）
#[cfg(unix)]
pub fn stamp() -> String {
    let seconds = (now_ms() / 1000) as libc::time_t;
    // SAFETY: both pointers are to local values, and `localtime_r` fills `tm`
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&seconds, &mut tm);
        tm
    };
    format(tm.tm_year + 1900, tm.tm_mon as u32 + 1, tm.tm_mday as u32, tm.tm_hour as u32, tm.tm_min as u32)
}

#[cfg(windows)]
pub fn stamp() -> String {
    // SAFETY: no arguments; returns the local time by value
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format(t.wYear.into(), t.wMonth.into(), t.wDay.into(), t.wHour.into(), t.wMinute.into())
}

/// このデバイスが起動した時刻（ミリ秒）。分からなければ 0（起動の前のコピーは無いとみなす）
#[cfg(any(target_os = "linux", target_os = "android"))]
pub fn booted() -> u64 {
    // SAFETY: `ts` is a local value that `clock_gettime` fills
    let since = unsafe {
        let mut ts: libc::timespec = std::mem::zeroed();
        if libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut ts) != 0 {
            return 0;
        }
        ts.tv_sec as u64 * 1000 + ts.tv_nsec as u64 / 1_000_000
    };
    now_ms().saturating_sub(since)
}

#[cfg(windows)]
pub fn booted() -> u64 {
    // SAFETY: no arguments; returns the milliseconds since the start of Windows
    now_ms().saturating_sub(unsafe { windows::Win32::System::SystemInformation::GetTickCount64() })
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
pub fn booted() -> u64 {
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_device_name_can_be_part_of_a_file_name() {
        assert_eq!(clean(" my/pc:1\n"), "my_pc_1");
        assert_eq!(clean(""), "このデバイス");
        assert_eq!(format(2027, 1, 2, 5, 3), "2027-01-02 0503");
        assert_eq!(stamp().len(), "2027-01-02 1530".len());
        assert!(booted() <= now_ms());
    }
}
