//! NTFS data streams. Only the download marker is optional on a destination without ADS.
use super::{FsError, FsResult};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use windows::core::HSTRING;
use windows::Win32::Foundation::{ERROR_HANDLE_EOF, HANDLE};
use windows::Win32::Storage::FileSystem::{FindClose, FindFirstStreamW, FindNextStreamW, FindStreamInfoStandard, GetVolumeInformationByHandleW, FILE_FLAG_BACKUP_SEMANTICS, WIN32_FIND_STREAM_DATA};

const ZONE: &str = ":Zone.Identifier";
const FILE_NAMED_STREAMS: u32 = 0x40000;

fn supports(path: &Path) -> Option<bool> {
    let f = fs::OpenOptions::new().read(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0).open(path).ok()?;
    let mut flags = 0;
    // SAFETY: the file and the output variable live throughout this call.
    unsafe { GetVolumeInformationByHandleW(HANDLE(f.as_raw_handle()), None, None, None, Some(&mut flags), None) }.ok()?;
    Some(flags & FILE_NAMED_STREAMS != 0)
}

fn names(path: &Path) -> FsResult<Vec<String>> {
    let failure = || FsError::new("unsupported", format!("追加のデータストリームを確認できません: {}", path.display()));
    let mut data = WIN32_FIND_STREAM_DATA::default();
    let ptr = (&raw mut data).cast();
    // SAFETY: ptr points to the required structure and the HSTRING is terminated.
    let h = match unsafe { FindFirstStreamW(&HSTRING::from(path.as_os_str()), FindStreamInfoStandard, ptr, None) } {
        Ok(h) => h,
        Err(e) if e.code() == ERROR_HANDLE_EOF.to_hresult() || supports(path) == Some(false) => return Ok(Vec::new()),
        Err(_) => return Err(failure()),
    };
    let mut names = Vec::new();
    let end = loop {
        let n = data.cStreamName.iter().position(|&c| c == 0).unwrap_or(data.cStreamName.len());
        names.push(String::from_utf16(&data.cStreamName[..n]));
        // SAFETY: h is open and ptr still points to data.
        if let Err(e) = unsafe { FindNextStreamW(h, ptr) } { break e; }
    };
    // SAFETY: close the successful search exactly once.
    let _ = unsafe { FindClose(h) };
    if end.code() != ERROR_HANDLE_EOF.to_hresult() { return Err(failure()); }
    let mut out = Vec::new();
    for name in names {
        let name = name.map_err(|_| failure())?;
        if name == "::$DATA" { continue; }
        let suffix = name.strip_suffix(":$DATA").ok_or_else(failure)?;
        if !suffix.starts_with(':') || suffix[1..].contains(['/', '\\', ':']) { return Err(failure()); }
        out.push(suffix.to_owned());
    }
    Ok(out)
}

fn stream(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

pub(super) fn for_transfer(path: &Path) -> FsResult<Option<Vec<u8>>> {
    let mut zone = None;
    for name in names(path)? {
        if !name.eq_ignore_ascii_case(ZONE) {
            return Err(FsError::new("unsupported", format!("追加のデータストリームを移せないため元を残しました: {}{name}", path.display())));
        }
        let mut bytes = Vec::new();
        if File::open(stream(path, &name)).and_then(|f| f.take(65537).read_to_end(&mut bytes)).is_ok() && bytes.len() <= 65536 { zone = Some(bytes); }
    }
    Ok(zone)
}

pub(super) fn put_zone(path: &Path, data: &[u8]) -> FsResult<()> {
    if supports(path) != Some(true) || data.len() > 65536 { return Ok(()); }
    File::create_new(stream(path, ZONE)).and_then(|mut f| f.write_all(data)).map_err(|e| FsError::io(&e, path))
}

pub(super) fn copy(from: &Path, to: &Path) -> FsResult<()> {
    for name in names(from)? {
        let result = (|| -> io::Result<()> {
            let mut input = File::open(stream(from, &name))?;
            let mut output = File::create_new(stream(to, &name))?;
            io::copy(&mut input, &mut output)?;
            output.sync_all()
        })();
        if !name.eq_ignore_ascii_case(ZONE) {
            result.map_err(|e| FsError::new("unsupported", format!("追加のデータストリームを写せません: {}{name}: {e}", from.display())))?;
        }
    }
    Ok(())
}

pub(super) fn verify(from: &Path, to: &Path) -> FsResult<()> {
    for name in names(from)? {
        if name.eq_ignore_ascii_case(ZONE) { continue; }
        let a = stream(from, &name);
        let b = stream(to, &name);
        let mut src = File::open(&a).map_err(|e| FsError::io(&e, &a))?;
        let mut dst = File::open(&b).map_err(|e| FsError::io(&e, &b))?;
        let (mut x, mut y) = (vec![0; 65536], vec![0; 65536]);
        loop {
            let n = src.read(&mut x).map_err(|e| FsError::io(&e, &a))?;
            dst.read_exact(&mut y[..n]).map_err(|e| FsError::io(&e, &b))?;
            if x[..n] != y[..n] || (n == 0 && dst.read(&mut y).map_err(|e| FsError::io(&e, &b))? != 0) {
                return Err(FsError::new("partial", format!("追加のデータストリームが一致しません: {}", a.display())));
            }
            if n == 0 { break; }
        }
    }
    Ok(())
}
