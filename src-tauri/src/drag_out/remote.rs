//! The OS drag of a network place's files and folders (Windows). One drag delivers them: the drag starts at once, and
//! what the drop target asks for after the release is answered when the download is done.
//!
//! What the pointer is over decides what a request is answered with:
//! - this app: the paths of empty stand-ins of the same names. Nothing is downloaded for a move inside the app
//! - Explorer (any shell view), and Chromium's own windows (Chrome, Edge, Slack and other Electron apps): virtual files
//!   (`FileGroupDescriptorW`, `FileContents`) with `IDataObjectAsyncCapability`, and no paths. They read on a thread of
//!   their own and stay usable while they wait
//! - other apps (also those which show a WebView2 in a window of their own, which read paths), and Chromium when a
//!   folder is dragged: the paths of the stand-ins (`CF_HDROP`). A request for them after the release is answered once
//!   every file is in place, so such an app waits in its drop. Virtual files are there too
//! - Firefox reads files when the pointer enters it, not at the drop: it is given the paths only when the files are
//!   here. Released over it before that, the files are received all the same and kept for the next drag of them
//!
//! The list of formats does not change with the target: OLE takes it once, when the drag starts over this app. The
//! virtual files come first in it. Explorer goes by that order, and reads nothing if it finds the paths first and is
//! then refused them.
//!
//! While the button is held nothing waits: a target may ask for anything while the pointer is over it (Explorer reads
//! the start of a file). The stand-ins stay empty, and locked against reading, until everything has arrived: after a
//! failure or a cancel there is nothing to hand over.

use std::cell::Cell;
use std::collections::HashSet;
use std::ffi::OsString;
use std::io::{Read, Seek, SeekFrom};
use std::mem::ManuallyDrop;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use tauri::Manager;
use tauri_plugin_update_restart::WorkKind;
use windows::core::{implement, w, Interface, Ref, BOOL, HRESULT, PCWSTR};
use windows::Win32::Foundation::{
    DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_FORMATETC, DV_E_LINDEX, ERROR_CANCELLED, E_FAIL, E_NOTIMPL, HWND,
    LPARAM, LRESULT, OLE_E_ADVISENOTSUPPORTED, POINT, STG_E_ACCESSDENIED, S_FALSE, S_OK, WPARAM,
};
use windows::Win32::System::Com::Marshal::CoMarshalInterThreadInterfaceInStream;
use windows::Win32::System::Com::StructuredStorage::CoGetInterfaceAndReleaseStream;
use windows::Win32::System::Com::{
    CoIncrementMTAUsage, CoInitializeEx, CoUninitialize, IAdviseSink, IBindCtx, IDataObject, IDataObject_Impl, IEnumFORMATETC, IEnumSTATDATA,
    ISequentialStream_Impl, IStream, IStream_Impl, COINIT_MULTITHREADED, DATADIR_GET, DVASPECT_CONTENT, FORMATETC, LOCKTYPE, STATFLAG, STATSTG,
    STGC, STGMEDIUM, STGMEDIUM_0, STGTY_STREAM, STREAM_SEEK, STREAM_SEEK_CUR, STREAM_SEEK_END, STREAM_SEEK_SET, TYMED_HGLOBAL, TYMED_ISTREAM,
};
use windows::Win32::System::DataExchange::RegisterClipboardFormatW;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT};
use windows::Win32::System::Ole::{IDropSource, IDropSource_Impl, OleInitialize, CF_HDROP, DROPEFFECT, DROPEFFECT_COPY};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MK_RBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::Shell::{
    DefSubclassProc, IDataObjectAsyncCapability, IDataObjectAsyncCapability_Impl, RemoveWindowSubclass, SHCreateStdEnumFmtEtc, SHDoDragDrop,
    SetWindowSubclass, CFSTR_FILECONTENTS, CFSTR_FILEDESCRIPTORW, CFSTR_FILENAMEA, CFSTR_FILENAMEW, CFSTR_SHELLIDLIST, FD_ATTRIBUTES,
    FD_FILESIZE, FD_PROGRESSUI, FD_UNICODE, FILEDESCRIPTORW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetClassNameW, GetCursorPos, GetDesktopWindow, GetWindowThreadProcessId, PostMessageW, RegisterWindowMessageW,
    WindowFromPoint, GA_PARENT, GA_ROOT, WM_NCDESTROY,
};

use super::{attach_drag_image, emit_drag_ended, failed, primary_pressed, shell_data, DecodedDragImage, DragImageArg, Ole, RemoteEnd, RemoteFiles};
use crate::fs::{FsError, FsResult, Kind};
use crate::webdav::commands::{aborted, local_file_name, temp_dest, Conns, Jobs};
use crate::webdav::{DavEntry, Progress};

/// The data is not there yet (`E_PENDING`)
const E_PENDING: HRESULT = HRESULT(0x8000_000A_u32 as i32);

/// What the pointer is over
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Target {
    /// This app, which moves the items itself and reads no file
    App,
    /// A view of the shell (Explorer, the desktop, the file dialogs)
    Shell,
    /// Chromium's own windows
    Browser,
    /// Firefox, which reads files when the pointer enters it
    AtEnter,
    /// Any other app: it is given paths
    Paths,
}

/// Which formats a target is given
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Offer {
    virtual_files: bool,
    paths: bool,
}

/// How the button was let go
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Released {
    /// Given up (Escape, a second button), or never started
    Cancelled,
    Over(Target),
}

/// The files of one drag, shared by the data object, its streams and the download
struct Batch {
    app: tauri::AppHandle,
    job: String,
    /// One per dragged item, in order: an empty file or folder which the download fills
    stand_ins: Vec<PathBuf>,
    /// Holds the empty files so that nothing can read them before they are filled
    locks: Mutex<Vec<std::fs::File>>,
    /// The sizes the listing gave (files)
    sizes: Vec<Option<u64>>,
    folders: bool,
    released: Mutex<Option<Released>>,
    /// Set once, when the download ends
    outcome: Mutex<Option<FsResult<()>>>,
    ended: Condvar,
    /// The stand-ins' paths were given out to be read (or are kept for the next drag): they stay
    handed: AtomicBool,
    /// The target is reading on a thread of its own (`IDataObjectAsyncCapability`)
    reading: AtomicBool,
}

impl Batch {
    fn target(&self) -> Target {
        match *self.released.lock().unwrap() {
            Some(Released::Over(target)) => target,
            _ => target_for(target_at_pointer(), self.folders),
        }
    }

    fn dropped(&self) -> bool {
        matches!(*self.released.lock().unwrap(), Some(Released::Over(_)))
    }

    fn finish(&self, result: FsResult<()>) {
        self.outcome.lock().unwrap().get_or_insert(result);
        self.ended.notify_all();
    }

    fn result(&self) -> Option<FsResult<()>> {
        self.outcome.lock().unwrap().clone()
    }

    fn complete(&self) -> bool {
        matches!(self.result(), Some(Ok(())))
    }

    fn offer(&self, target: Target) -> Offer {
        offer(target, self.complete())
    }

    /// Returns when the download has ended. Only for a request made after the release, on a thread of the data object
    fn wait(&self) -> windows::core::Result<()> {
        let mut outcome = self.outcome.lock().unwrap();
        loop {
            match outcome.as_ref() {
                Some(Ok(())) => return Ok(()),
                Some(Err(e)) if e.code == "aborted" => return Err(HRESULT::from_win32(ERROR_CANCELLED.0).into()),
                Some(Err(_)) => return Err(E_FAIL.into()),
                None => outcome = self.ended.wait(outcome).unwrap(),
            }
        }
    }

    fn stop(&self) {
        self.app.state::<Jobs>().cancel(&self.job);
        self.finish(Err(aborted()));
    }
}

impl Drop for Batch {
    fn drop(&mut self) {
        self.locks.get_mut().unwrap().clear();
        // The data object and every stream are gone, so the receiver has read what it wanted. Paths that were given out
        // stay (the old temporary files are removed later)
        if !*self.handed.get_mut() {
            remove_temp(&self.stand_ins);
        }
    }
}

/// Removes each of these temporary items with the folder made for it (`temp_dest`)
fn remove_temp(paths: &[PathBuf]) {
    for dir in paths.iter().filter_map(|p| p.parent()) {
        let _ = std::fs::remove_dir_all(dir);
    }
}

struct Formats {
    descriptor: u16,
    contents: u16,
    paths: [u16; 4],
}

fn formats() -> &'static Formats {
    static FORMATS: OnceLock<Formats> = OnceLock::new();
    let registered = |name: PCWSTR| unsafe { RegisterClipboardFormatW(name) as u16 };
    FORMATS.get_or_init(|| Formats {
        descriptor: registered(CFSTR_FILEDESCRIPTORW),
        contents: registered(CFSTR_FILECONTENTS),
        paths: [CF_HDROP.0, registered(CFSTR_SHELLIDLIST), registered(CFSTR_FILENAMEA), registered(CFSTR_FILENAMEW)],
    })
}

/// One entry of the virtual files
struct Listed {
    /// Under the drop target, folders separated by `\`
    name: PathBuf,
    path: PathBuf,
    dir: bool,
    size: Option<u64>,
}

/// The dragged items, and (`all`) everything downloaded under the folders, each folder before what it holds
fn list(batch: &Batch, all: bool) -> Vec<Listed> {
    fn under(out: &mut Vec<Listed>, path: &Path, name: &Path) {
        let Ok(entries) = std::fs::read_dir(path) else { return };
        for entry in entries.flatten() {
            let (path, name) = (entry.path(), name.join(entry.file_name()));
            let dir = path.is_dir();
            let size = entry.metadata().ok().filter(|_| !dir).map(|m| m.len());
            out.push(Listed { name: name.clone(), path: path.clone(), dir, size });
            if dir {
                under(out, &path, &name);
            }
        }
    }
    let mut out = Vec::new();
    let mut used = HashSet::new();
    let complete = batch.complete();
    for (path, listed_size) in batch.stand_ins.iter().zip(&batch.sizes) {
        let name = PathBuf::from(unique(path.file_name().unwrap_or_default().to_os_string(), &mut used));
        let dir = path.is_dir();
        // The size which arrived, if it has: the file may have changed since it was listed
        let size = if dir { None } else if complete { path.metadata().ok().map(|m| m.len()) } else { *listed_size };
        out.push(Listed { name: name.clone(), path: path.clone(), dir, size });
        if dir && all {
            under(&mut out, path, &name);
        }
    }
    out
}

/// `name`, or `name (2)` and so on when the folder already has it (names which differ only in case, on a server which
/// tells them apart)
fn unique(name: OsString, used: &mut HashSet<String>) -> OsString {
    let key = |name: &OsString| name.to_string_lossy().to_lowercase();
    if used.insert(key(&name)) {
        return name;
    }
    let path = Path::new(&name);
    let (stem, ext) = (path.file_stem().unwrap_or_default(), path.extension());
    (2u32..)
        .map(|n| {
            let mut next = stem.to_os_string();
            next.push(format!(" ({n})"));
            if let Some(ext) = ext {
                next.push(".");
                next.push(ext);
            }
            next
        })
        .find(|next| used.insert(key(next)))
        .unwrap_or_else(|| name.clone())
}

fn global(bytes: &[u8]) -> windows::core::Result<STGMEDIUM> {
    unsafe {
        let memory = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes.len())?;
        let at = GlobalLock(memory);
        if at.is_null() {
            return Err(E_FAIL.into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), at.cast(), bytes.len());
        let _ = GlobalUnlock(memory);
        Ok(STGMEDIUM { tymed: TYMED_HGLOBAL.0 as u32, u: STGMEDIUM_0 { hGlobal: memory }, pUnkForRelease: ManuallyDrop::new(None) })
    }
}

#[implement(IDataObject, IDataObjectAsyncCapability)]
struct Data {
    batch: Arc<Batch>,
    /// The shell's data object of the stand-ins: their paths in its formats, and whatever the drag helpers store in it
    inner: Mutex<IDataObject>,
    /// What the last `FileGroupDescriptorW` named: `FileContents` asks by the place in that list
    listed: Mutex<Vec<Listed>>,
}

impl Data {
    fn descriptors(&self) -> windows::core::Result<STGMEDIUM> {
        // What a folder holds is known once it is downloaded. A target asks for it after the release, on the thread it
        // reads on
        let all = self.batch.folders && self.batch.dropped();
        if all {
            self.batch.wait()?;
        }
        let list = list(&self.batch, all);
        let one = std::mem::size_of::<FILEDESCRIPTORW>();
        let mut bytes = vec![0u8; 4 + one * list.len()];
        bytes[..4].copy_from_slice(&(list.len() as u32).to_le_bytes());
        for (i, item) in list.iter().enumerate() {
            let mut file = FILEDESCRIPTORW { dwFlags: (FD_ATTRIBUTES.0 | FD_PROGRESSUI.0 | FD_UNICODE.0) as u32, ..Default::default() };
            // FILE_ATTRIBUTE_DIRECTORY or FILE_ATTRIBUTE_NORMAL
            file.dwFileAttributes = if item.dir { 0x10 } else { 0x80 };
            if let Some(size) = item.size {
                file.dwFlags |= FD_FILESIZE.0 as u32;
                file.nFileSizeHigh = (size >> 32) as u32;
                file.nFileSizeLow = size as u32;
            }
            let mut name = [0u16; 260];
            for (to, from) in name.iter_mut().take(259).zip(item.name.as_os_str().encode_wide()) {
                *to = from;
            }
            file.cFileName = name;
            // The structure is packed, and the list may start anywhere
            unsafe { std::ptr::write_unaligned(bytes.as_mut_ptr().add(4 + one * i).cast::<FILEDESCRIPTORW>(), file) };
        }
        *self.listed.lock().unwrap() = list;
        global(&bytes)
    }

    fn contents(&self, index: i32) -> windows::core::Result<STGMEDIUM> {
        if !self.batch.dropped() {
            return Err(E_PENDING.into());
        }
        self.batch.wait()?;
        let path = {
            let listed = self.listed.lock().unwrap();
            // -1 is how a single file may be asked for
            listed.get(index.max(0) as usize).filter(|item| !item.dir).ok_or(DV_E_LINDEX)?.path.clone()
        };
        let file = std::fs::File::open(path).map_err(|_| E_FAIL)?;
        let size = file.metadata().map_err(|_| E_FAIL)?.len();
        let stream: IStream = FileStream { file: Mutex::new(file), size, _batch: self.batch.clone() }.into();
        Ok(STGMEDIUM { tymed: TYMED_ISTREAM.0 as u32, u: STGMEDIUM_0 { pstm: ManuallyDrop::new(Some(stream)) }, pUnkForRelease: ManuallyDrop::new(None) })
    }
}

impl IDataObject_Impl for Data_Impl {
    fn GetData(&self, format: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        let Some(asked) = (unsafe { format.as_ref() }) else { return Err(DV_E_FORMATETC.into()) };
        let (target, formats) = (self.batch.target(), formats());
        let offer = self.batch.offer(target);
        if asked.cfFormat == formats.descriptor || asked.cfFormat == formats.contents {
            if !offer.virtual_files {
                return Err(DV_E_FORMATETC.into());
            }
            return if asked.cfFormat == formats.descriptor { self.descriptors() } else { self.contents(asked.lindex) };
        }
        if formats.paths.contains(&asked.cfFormat) {
            if !offer.paths {
                return Err(DV_E_FORMATETC.into());
            }
            if target == Target::Paths && self.batch.dropped() {
                self.batch.wait()?;
                self.batch.handed.store(true, Ordering::SeqCst);
            } else if target == Target::AtEnter {
                self.batch.handed.store(true, Ordering::SeqCst);
            }
        }
        unsafe { self.inner.lock().unwrap().GetData(format) }
    }

    fn GetDataHere(&self, _: *const FORMATETC, _: *mut STGMEDIUM) -> windows::core::Result<()> {
        Err(DV_E_FORMATETC.into())
    }

    fn QueryGetData(&self, format: *const FORMATETC) -> HRESULT {
        let Some(asked) = (unsafe { format.as_ref() }) else { return DV_E_FORMATETC };
        let formats = formats();
        let offer = self.batch.offer(self.batch.target());
        if asked.cfFormat == formats.descriptor || asked.cfFormat == formats.contents {
            return if offer.virtual_files { S_OK } else { DV_E_FORMATETC };
        }
        if !offer.paths && formats.paths.contains(&asked.cfFormat) {
            return DV_E_FORMATETC;
        }
        unsafe { self.inner.lock().unwrap().QueryGetData(format) }
    }

    fn GetCanonicalFormatEtc(&self, _: *const FORMATETC, out: *mut FORMATETC) -> HRESULT {
        if let Some(out) = unsafe { out.as_mut() } {
            out.ptd = std::ptr::null_mut();
        }
        E_NOTIMPL
    }

    fn SetData(&self, format: *const FORMATETC, medium: *const STGMEDIUM, release: BOOL) -> windows::core::Result<()> {
        unsafe { self.inner.lock().unwrap().SetData(format, medium, release.as_bool()) }
    }

    fn EnumFormatEtc(&self, direction: u32) -> windows::core::Result<IEnumFORMATETC> {
        if direction != DATADIR_GET.0 as u32 {
            return Err(E_NOTIMPL.into());
        }
        let formats = formats();
        let of = |format: u16, tymed: i32| FORMATETC { cfFormat: format, ptd: std::ptr::null_mut(), dwAspect: DVASPECT_CONTENT.0, lindex: -1, tymed: tymed as u32 };
        // The same list for every target, virtual files first (see the module's description)
        let mut offered = vec![of(formats.descriptor, TYMED_HGLOBAL.0), of(formats.contents, TYMED_ISTREAM.0)];
        let all = unsafe { self.inner.lock().unwrap().EnumFormatEtc(direction)? };
        let (mut one, mut got) = ([FORMATETC::default()], 0);
        while unsafe { all.Next(&mut one, Some(&mut got)) } == S_OK && got == 1 {
            if one[0].cfFormat != formats.descriptor && one[0].cfFormat != formats.contents {
                offered.push(one[0]);
            }
        }
        unsafe { SHCreateStdEnumFmtEtc(&offered) }
    }

    fn DAdvise(&self, _: *const FORMATETC, _: u32, _: Ref<IAdviseSink>) -> windows::core::Result<u32> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn DUnadvise(&self, _: u32) -> windows::core::Result<()> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }

    fn EnumDAdvise(&self) -> windows::core::Result<IEnumSTATDATA> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
}

impl IDataObjectAsyncCapability_Impl for Data_Impl {
    fn SetAsyncMode(&self, _: BOOL) -> windows::core::Result<()> {
        Ok(())
    }

    fn GetAsyncMode(&self) -> windows::core::Result<BOOL> {
        Ok(true.into())
    }

    fn StartOperation(&self, _: Ref<IBindCtx>) -> windows::core::Result<()> {
        self.batch.reading.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn InOperation(&self) -> windows::core::Result<BOOL> {
        Ok(self.batch.reading.load(Ordering::SeqCst).into())
    }

    fn EndOperation(&self, result: HRESULT, _: Ref<IBindCtx>, _: u32) -> windows::core::Result<()> {
        self.batch.reading.store(false, Ordering::SeqCst);
        // The target gave up (its own cancel): the rest is not needed
        if result.is_err() {
            self.batch.stop();
        }
        Ok(())
    }
}

/// A downloaded file, as `FileContents`
#[implement(IStream)]
struct FileStream {
    file: Mutex<std::fs::File>,
    size: u64,
    /// Keeps the files while this is read. Declared after `file`, which is closed first
    _batch: Arc<Batch>,
}

impl FileStream {
    /// As much as asked for, less only at the end: some readers take a short read for the end
    fn fill(&self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let mut file = self.file.lock().unwrap();
        let mut n = 0;
        while n < buffer.len() {
            match file.read(&mut buffer[n..])? {
                0 => break,
                read => n += read,
            }
        }
        Ok(n)
    }
}

impl ISequentialStream_Impl for FileStream_Impl {
    fn Read(&self, out: *mut core::ffi::c_void, wanted: u32, read: *mut u32) -> HRESULT {
        if out.is_null() {
            return E_FAIL;
        }
        let buffer = unsafe { std::slice::from_raw_parts_mut(out.cast::<u8>(), wanted as usize) };
        match self.fill(buffer) {
            Ok(n) => {
                if let Some(read) = unsafe { read.as_mut() } {
                    *read = n as u32;
                }
                if n < wanted as usize { S_FALSE } else { S_OK }
            }
            Err(_) => E_FAIL,
        }
    }

    fn Write(&self, _: *const core::ffi::c_void, _: u32, _: *mut u32) -> HRESULT {
        STG_E_ACCESSDENIED
    }
}

impl IStream_Impl for FileStream_Impl {
    fn Seek(&self, by: i64, origin: STREAM_SEEK, new: *mut u64) -> windows::core::Result<()> {
        let from = match origin {
            STREAM_SEEK_SET => SeekFrom::Start(by.max(0) as u64),
            STREAM_SEEK_CUR => SeekFrom::Current(by),
            STREAM_SEEK_END => SeekFrom::End(by),
            _ => return Err(E_FAIL.into()),
        };
        let at = self.file.lock().unwrap().seek(from).map_err(|_| E_FAIL)?;
        if let Some(new) = unsafe { new.as_mut() } {
            *new = at;
        }
        Ok(())
    }

    fn SetSize(&self, _: u64) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn CopyTo(&self, to: Ref<IStream>, count: u64, read: *mut u64, written: *mut u64) -> windows::core::Result<()> {
        let to = to.ok()?;
        let mut buffer = vec![0u8; 1 << 20];
        let mut total = 0u64;
        while total < count {
            let wanted = (count - total).min(buffer.len() as u64) as usize;
            let n = self.fill(&mut buffer[..wanted]).map_err(|_| E_FAIL)?;
            if n == 0 {
                break;
            }
            unsafe { to.Write(buffer.as_ptr().cast(), n as u32, None).ok()? };
            total += n as u64;
        }
        unsafe {
            if let Some(read) = read.as_mut() {
                *read = total;
            }
            if let Some(written) = written.as_mut() {
                *written = total;
            }
        }
        Ok(())
    }

    fn Commit(&self, _: &STGC) -> windows::core::Result<()> {
        Ok(())
    }

    fn Revert(&self) -> windows::core::Result<()> {
        Ok(())
    }

    fn LockRegion(&self, _: u64, _: u64, _: &LOCKTYPE) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn UnlockRegion(&self, _: u64, _: u64, _: u32) -> windows::core::Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn Stat(&self, stat: *mut STATSTG, _: &STATFLAG) -> windows::core::Result<()> {
        let Some(stat) = (unsafe { stat.as_mut() }) else { return Err(E_FAIL.into()) };
        *stat = STATSTG { r#type: STGTY_STREAM.0 as u32, cbSize: self.size, ..Default::default() };
        Ok(())
    }

    fn Clone(&self) -> windows::core::Result<IStream> {
        Err(E_NOTIMPL.into())
    }
}

/// The source of the drag: the download starts when the pointer first leaves the app
#[implement(IDropSource)]
struct Source {
    batch: Arc<Batch>,
    fetch: Cell<Option<Box<dyn FnOnce() + Send>>>,
}

impl IDropSource_Impl for Source_Impl {
    fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
        let both = MK_LBUTTON.0 | MK_RBUTTON.0;
        let buttons = keys.0 & both;
        if escape.as_bool() || buttons == both {
            *self.batch.released.lock().unwrap() = Some(Released::Cancelled);
            return DRAGDROP_S_CANCEL;
        }
        let target = target_for(target_at_pointer(), self.batch.folders);
        if target != Target::App {
            if let Some(fetch) = self.fetch.take() {
                fetch();
            }
        }
        if buttons != 0 {
            return S_OK;
        }
        crate::diagnostics::record(&self.batch.app, "drag-target", target as u32);
        *self.batch.released.lock().unwrap() = Some(Released::Over(target));
        DRAGDROP_S_DROP
    }

    fn GiveFeedback(&self, _: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

/// The target, by the classes of the window under the pointer and of those around it, the top window last. The top
/// window tells a browser: a `Chrome_` window inside another app's window is its WebView2
fn target_of_classes(classes: &[String]) -> Target {
    let top = classes.last().map(String::as_str).unwrap_or_default();
    if top == "MozillaWindowClass" {
        Target::AtEnter
    } else if top.starts_with("Chrome_WidgetWin") {
        Target::Browser
    } else if classes.iter().any(|c| matches!(c.as_str(), "SHELLDLL_DefView" | "CabinetWClass" | "ExploreWClass" | "Progman" | "WorkerW")) {
        Target::Shell
    } else {
        Target::Paths
    }
}

/// Chromium takes no folders as virtual files
fn target_for(pointer: Target, folders: bool) -> Target {
    match pointer {
        Target::Browser if folders => Target::Paths,
        target => target,
    }
}

fn offer(target: Target, complete: bool) -> Offer {
    match target {
        Target::Shell | Target::Browser => Offer { virtual_files: true, paths: false },
        Target::AtEnter => Offer { virtual_files: false, paths: complete },
        // An app which goes by the order of the list asks for the virtual files: they are there for it too
        Target::Paths => Offer { virtual_files: true, paths: true },
        Target::App => Offer { virtual_files: false, paths: true },
    }
}

/// What the pointer is over. A window of this process is this app (the WebView's own window belongs to another
/// process, so the top window is asked)
fn target_at_pointer() -> Target {
    unsafe {
        let mut at = POINT::default();
        if GetCursorPos(&mut at).is_err() {
            return Target::App;
        }
        let mut window = WindowFromPoint(at);
        let mut process = 0;
        GetWindowThreadProcessId(GetAncestor(window, GA_ROOT), Some(&mut process));
        if process == std::process::id() {
            return Target::App;
        }
        let desktop = GetDesktopWindow();
        let mut classes = Vec::new();
        while !window.is_invalid() && window != desktop {
            let mut class = [0u16; 128];
            let n = GetClassNameW(window, &mut class).max(0) as usize;
            classes.push(String::from_utf16_lossy(&class[..n]));
            window = GetAncestor(window, GA_PARENT);
        }
        target_of_classes(&classes)
    }
}

/// The data object, marshaled for the window's thread (the pointer of the stream). It lives in the multithreaded
/// apartment: a target's requests arrive on threads of their own, so one which waits for the download holds up neither
/// this app's windows nor its own other requests
fn data_object(batch: Arc<Batch>) -> FsResult<usize> {
    static APARTMENT: OnceLock<bool> = OnceLock::new();
    if !*APARTMENT.get_or_init(|| unsafe { CoIncrementMTAUsage() }.is_ok()) {
        return Err(failed("no multithreaded apartment"));
    }
    std::thread::spawn(move || -> FsResult<usize> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(failed)?;
            let made = (|| -> FsResult<usize> {
                let inner = shell_data(&batch.stand_ins)?;
                let listed = list(&batch, false);
                let data: IDataObject = Data { batch, inner: Mutex::new(inner), listed: Mutex::new(listed) }.into();
                let stream = CoMarshalInterThreadInterfaceInStream(&IDataObject::IID, &data).map_err(failed)?;
                Ok(stream.into_raw() as usize)
            })();
            CoUninitialize();
            made
        }
    })
    .join()
    .map_err(|_| failed("could not make the data to drag"))?
}

const POSTED: usize = 0x46584447;

fn posted_message() -> u32 {
    static MESSAGE: OnceLock<u32> = OnceLock::new();
    *MESSAGE.get_or_init(|| unsafe { RegisterWindowMessageW(w!("FixplorDragOut")) })
}

/// Runs `work` in a later turn of the window's message loop, outside the handler of the app's event loop. While
/// `DoDragDrop` waits in its own loop (an app which takes paths holds it until the download ends), the app's events
/// (progress, answers to the screen) are still handled
unsafe fn post(window: HWND, work: Box<dyn FnOnce()>) -> FsResult<()> {
    SetWindowSubclass(window, Some(run_posted), POSTED, 0).ok().map_err(failed)?;
    let work = Box::into_raw(Box::new(work));
    if let Err(e) = PostMessageW(Some(window), posted_message(), WPARAM(0), LPARAM(work as isize)) {
        drop(Box::from_raw(work));
        return Err(failed(e));
    }
    Ok(())
}

unsafe extern "system" fn run_posted(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM, id: usize, _: usize) -> LRESULT {
    if message == posted_message() && id == POSTED {
        let work = Box::from_raw(lparam.0 as *mut Box<dyn FnOnce()>);
        (*work)();
        return LRESULT(0);
    }
    if message == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(window, Some(run_posted), POSTED);
    }
    DefSubclassProc(window, message, wparam, lparam)
}

/// The drag itself, on the window's thread. Whether the target accepted the drop
fn drag(
    window: &tauri::WebviewWindow,
    batch: Arc<Batch>,
    stream: usize,
    fetch: Box<dyn FnOnce() + Send>,
    drag_id: Option<String>,
    image: Option<DecodedDragImage>,
) -> FsResult<bool> {
    let hwnd = window.hwnd().map_err(failed)?;
    unsafe {
        OleInitialize(None).map_err(failed)?;
        let _ole = Ole;
        // CoGetInterfaceAndReleaseStream releases the stream
        let stream = ManuallyDrop::new(IStream::from_raw(stream as *mut core::ffi::c_void));
        let data: IDataObject = CoGetInterfaceAndReleaseStream(&*stream).map_err(failed)?;
        if let Some(image) = &image {
            // Best-effort custom drag card; failure never blocks the drag itself.
            let _ = attach_drag_image(&data, image);
        }
        if !primary_pressed() {
            *batch.released.lock().unwrap() = Some(Released::Cancelled);
            emit_drag_ended(window, drag_id.as_deref(), false);
            return Ok(false);
        }
        let source: IDropSource = Source { batch, fetch: Cell::new(Some(fetch)) }.into();
        let effect = SHDoDragDrop(Some(hwnd), &data, &source, DROPEFFECT_COPY).map_err(failed)?;
        let accepted = effect.0 != 0;
        emit_drag_ended(window, drag_id.as_deref(), accepted);
        Ok(accepted)
    }
}

/// Empty files and folders of the same names: the shell takes only paths that exist, and a target sees the names at
/// once. The files are held open, shared with nothing
fn stand_ins(files: &RemoteFiles) -> FsResult<(Vec<PathBuf>, Vec<std::fs::File>)> {
    let (mut paths, mut locks) = (Vec::new(), Vec::new());
    for item in &files.items {
        let at = temp_dest(last_name(&item.path)?)?;
        if item.dir {
            std::fs::create_dir(&at).map_err(|e| FsError::io(&e, &at))?;
        } else {
            locks.push(std::fs::OpenOptions::new().write(true).create_new(true).share_mode(0).open(&at).map_err(|e| FsError::io(&e, &at))?);
        }
        paths.push(at);
    }
    Ok((paths, locks))
}

/// Files received for a window which could not take them yet (Firefox): the next drag of the same items hands them over
/// without receiving them again. What the items were, and where the files are
static KEPT: Mutex<Option<(String, Vec<PathBuf>)>> = Mutex::new(None);

fn kept_key(files: &RemoteFiles) -> String {
    let items: Vec<_> = files.items.iter().map(|item| (&item.path, item.dir, item.size, item.modified)).collect();
    format!("{:?}", (&files.proto, &files.place, &files.base, items))
}

fn last_name(path: &str) -> FsResult<&str> {
    path.rsplit('/').next().filter(|n| !n.is_empty()).ok_or_else(|| FsError::new("invalid", "ファイルを指していません"))
}

pub async fn start(window: tauri::WebviewWindow, files: RemoteFiles, drag_id: Option<String>, drag_image: Option<DragImageArg>) -> FsResult<RemoteEnd> {
    if files.items.is_empty() {
        return Err(FsError::new("invalid", "ドラッグするファイルがありません"));
    }
    // What earlier drags left behind. A receiver may still be reading the recent ones
    std::thread::spawn(|| {
        crate::webdav::commands::clean_temp(&crate::webdav::commands::temp_root(), std::time::Duration::from_secs(24 * 60 * 60));
    });
    let key = kept_key(&files);
    let kept = KEPT.lock().unwrap().take().filter(|(of, paths)| *of == key && paths.iter().all(|p| p.exists())).map(|(_, paths)| paths);
    let have = kept.is_some();
    let (stand_ins, locks) = match kept {
        Some(paths) => (paths, Vec::new()),
        None => stand_ins(&files)?,
    };
    let batch = Arc::new(Batch {
        app: window.app_handle().clone(),
        job: files.job.clone(),
        stand_ins,
        locks: Mutex::new(locks),
        sizes: files.items.iter().map(|item| item.size).collect(),
        folders: files.items.iter().any(|item| item.dir),
        released: Mutex::new(None),
        outcome: Mutex::new(have.then_some(Ok(()))),
        ended: Condvar::new(),
        handed: AtomicBool::new(have),
        reading: AtomicBool::new(false),
    });
    let stream = data_object(batch.clone())?;
    let download = Arc::new(Mutex::new(None));
    let fetch: Box<dyn FnOnce() + Send> = {
        let (batch, download) = (batch.clone(), download.clone());
        Box::new(move || {
            if !have {
                crate::diagnostics::record(&batch.app, "drag-fetch", files.items.len() as u32);
                *download.lock().unwrap() = Some(tauri::async_runtime::spawn(run(files, batch)));
            }
        })
    };
    let image = super::decode_drag_image(drag_image);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let (source, shared) = (window.clone(), batch.clone());
    window
        .run_on_main_thread(move || {
            let Ok(hwnd) = source.hwnd() else { return };
            // Dropping `tx` (the message could not be posted) ends the wait below with an error
            let _ = unsafe { post(hwnd, Box::new(move || drop(tx.send(drag(&source, shared, stream, fetch, drag_id, image))))) };
        })
        .map_err(failed)?;
    let accepted = rx.await.map_err(failed).and_then(|r| r);
    let download = download.lock().unwrap().take();
    let released = *batch.released.lock().unwrap();
    let target = match released {
        Some(Released::Over(target)) if accepted.is_ok() => Some(target),
        _ => None,
    };
    let outside = target.is_some_and(|target| target != Target::App);
    if outside {
        // A failure shows in this window, however far the other app got
        if let Some(Err(e)) = batch.result() {
            return Err(e);
        }
    }
    let missed = target == Some(Target::AtEnter) && !batch.handed.load(Ordering::SeqCst);
    let wanted = outside
        && (missed || matches!(accepted, Ok(true)) || batch.reading.load(Ordering::SeqCst) || batch.handed.load(Ordering::SeqCst));
    if !wanted {
        // A move inside the app, a drag given up, or a window that takes no files: what is not here yet is not needed
        batch.stop();
        if let Some(download) = download {
            download.abort();
        }
        accepted?;
        return Ok(RemoteEnd { done: false });
    }
    if let Some(download) = download {
        let _ = download.await;
    }
    batch.result().unwrap_or(Ok(()))?;
    if missed {
        batch.handed.store(true, Ordering::SeqCst);
        *KEPT.lock().unwrap() = Some((key, batch.stand_ins.clone()));
    }
    Ok(RemoteEnd { done: true })
}

async fn run(files: RemoteFiles, batch: Arc<Batch>) {
    // Also when the task is dropped: whoever waits must be woken
    struct Ends(Arc<Batch>);
    impl Drop for Ends {
        fn drop(&mut self) {
            self.0.finish(Err(aborted()));
        }
    }
    let ends = Ends(batch);
    let result = download(&files, &ends.0).await;
    ends.0.finish(result);
}

/// The folders made for what is being received, removed when the download ends however it ends
struct Sides(Vec<PathBuf>);

impl Drop for Sides {
    fn drop(&mut self) {
        remove_temp(&self.0);
    }
}

/// Receives everything beside the stand-ins, and fills them only when all of it has arrived. One job for the whole
/// drag: its progress is of all the files together
async fn download(files: &RemoteFiles, batch: &Batch) -> FsResult<()> {
    let (conns, jobs) = (batch.app.state::<Conns>(), batch.app.state::<Jobs>());
    let _work = jobs.start_work(WorkKind::Transfer)?;
    let report = crate::webdav::commands::reporter(batch.app.clone(), Some(files.job.clone()));
    let work = async {
        // So that the screen says it is getting the files at once: a server may take a while to send the first byte
        if let Some(report) = &report {
            report(0, 0);
        }
        let (mut sides, mut todo) = (Sides(Vec::new()), Vec::new());
        for item in &files.items {
            let side = temp_dest(last_name(&item.path)?)?;
            sides.0.push(side.clone());
            if item.dir {
                std::fs::create_dir(&side).map_err(|e| FsError::io(&e, &side))?;
                walk(files, &conns, &item.path, &side, &mut todo).await?;
            } else {
                todo.push((item.path.clone(), side, item.size.unwrap_or(0)));
            }
        }
        let total: u64 = todo.iter().map(|(_, _, size)| size).sum();
        let mut before = 0;
        for (path, to, size) in todo {
            let progress: Option<Progress> =
                report.clone().map(|report| Arc::new(move |done: u64, _: u64| report(before + done, total.max(before + done))) as Progress);
            fetch(files, &conns, &path, &to, progress).await?;
            before += size;
        }
        batch.locks.lock().unwrap().clear();
        for (side, stand_in) in sides.0.iter().zip(&batch.stand_ins) {
            fill(side, stand_in)?;
        }
        Ok::<(), FsError>(())
    };
    crate::webdav::commands::run_job(&jobs, Some(&files.job), work).await
}

/// Puts what arrived into its stand-in
fn fill(from: &Path, to: &Path) -> FsResult<()> {
    if from.is_dir() {
        for entry in std::fs::read_dir(from).map_err(|e| FsError::io(&e, from))? {
            let entry = entry.map_err(|e| FsError::io(&e, from))?;
            let at = to.join(entry.file_name());
            std::fs::rename(entry.path(), &at).map_err(|e| FsError::io(&e, &at))?;
        }
    } else if std::fs::rename(from, to).is_err() {
        // Another program may hold the stand-in open, which stops a rename over it but not a write into it
        std::fs::copy(from, to).map_err(|e| FsError::io(&e, to))?;
    }
    Ok(())
}

/// The files under a folder of the place, each with where it goes under the folder's stand-in, whose folders are made
/// here. Links are followed, as a copy does; a loop ends at the length a path can have
async fn walk(files: &RemoteFiles, conns: &Conns, path: &str, stand_in: &Path, todo: &mut Vec<(String, PathBuf, u64)>) -> FsResult<()> {
    let root = stand_in.parent().unwrap_or(stand_in);
    let mut folders = vec![(path.to_string(), stand_in.to_path_buf())];
    while let Some((path, local)) = folders.pop() {
        let mut used = HashSet::new();
        for entry in entries(files, conns, &path).await? {
            let to = local.join(unique(local_file_name(&entry.name), &mut used));
            // The most a name of a virtual file holds (`FILEDESCRIPTORW`)
            if to.strip_prefix(root).map_or(0, |p| p.as_os_str().encode_wide().count()) >= 260 {
                return Err(FsError::new("bad_name", "フォルダの中のパスが長すぎます"));
            }
            match entry.kind {
                Kind::Dir => {
                    std::fs::create_dir(&to).map_err(|e| FsError::io(&e, &to))?;
                    folders.push((entry.path, to));
                }
                Kind::File => todo.push((entry.path, to, entry.size.unwrap_or(0))),
            }
        }
    }
    Ok(())
}

fn unknown_place() -> FsError {
    FsError::new("invalid", "対応していない接続先です")
}

async fn entries(files: &RemoteFiles, conns: &Conns, path: &str) -> FsResult<Vec<DavEntry>> {
    let (place, base) = (files.place.as_str(), files.base.as_str());
    match files.proto.as_str() {
        "dav" => conns.dav(place, base).await?.list(path).await,
        "sftp" => crate::sftp::commands::entries(conns, place, base, path).await,
        "ftp" => crate::ftp::commands::entries(conns, place, base, path).await,
        "smbnet" => crate::smbnet::commands::entries(conns, place, base, path).await,
        _ => Err(unknown_place()),
    }
}

async fn fetch(files: &RemoteFiles, conns: &Conns, path: &str, to: &Path, progress: Option<Progress>) -> FsResult<()> {
    let (place, base) = (files.place.as_str(), files.base.as_str());
    match files.proto.as_str() {
        "dav" => conns.dav(place, base).await?.download(path, to, progress).await,
        "sftp" => crate::sftp::commands::fetch(conns, place, base, path, to, progress).await,
        "ftp" => crate::ftp::commands::fetch(conns, place, base, path, to, progress).await,
        "smbnet" => crate::smbnet::commands::fetch(conns, place, base, path, to, progress).await,
        _ => Err(unknown_place()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_targets_apart_by_window_class() {
        let of = |classes: &[&str]| target_of_classes(&classes.iter().map(|c| c.to_string()).collect::<Vec<_>>());
        // Explorer's file list, the desktop, a file dialog of any app
        assert_eq!(of(&["DirectUIHWND", "SHELLDLL_DefView", "ShellTabWindowClass", "CabinetWClass"]), Target::Shell);
        assert_eq!(of(&["SysListView32", "SHELLDLL_DefView", "Progman"]), Target::Shell);
        assert_eq!(of(&["DirectUIHWND", "SHELLDLL_DefView", "#32770"]), Target::Shell);
        // Chrome, Slack and other Electron apps
        assert_eq!(of(&["Chrome_RenderWidgetHostHWND", "Chrome_WidgetWin_1"]), Target::Browser);
        // A WebView2 in an app's own window reads paths
        assert_eq!(of(&["Chrome_RenderWidgetHostHWND", "Chrome_WidgetWin_1", "Chrome_WidgetWin_0", "Tauri Window"]), Target::Paths);
        assert_eq!(of(&["MozillaWindowClass"]), Target::AtEnter);
        assert_eq!(of(&["Edit", "Notepad"]), Target::Paths);
        assert_eq!(target_for(Target::Browser, true), Target::Paths);
        assert_eq!(target_for(Target::Browser, false), Target::Browser);
        assert_eq!(target_for(Target::Shell, true), Target::Shell);
    }

    #[test]
    fn a_window_which_reads_on_enter_gets_no_paths_before_the_files_are_here() {
        assert_eq!(offer(Target::AtEnter, false), Offer { virtual_files: false, paths: false });
        assert_eq!(offer(Target::AtEnter, true), Offer { virtual_files: false, paths: true });
        assert_eq!(offer(Target::Browser, false), Offer { virtual_files: true, paths: false });
        assert_eq!(offer(Target::Paths, false), Offer { virtual_files: true, paths: true });
        assert_eq!(offer(Target::Shell, true), Offer { virtual_files: true, paths: false });
        assert_eq!(offer(Target::App, false), Offer { virtual_files: false, paths: true });
    }

    #[test]
    fn names_which_differ_only_in_case_get_a_number() {
        let mut used = HashSet::new();
        let names: Vec<_> = ["a.txt", "A.txt", "a (2).txt", "b"].into_iter().map(|n| unique(n.into(), &mut used)).collect();
        assert_eq!(names, ["a.txt", "A (2).txt", "a (2) (2).txt", "b"].map(OsString::from));
    }

    #[test]
    fn asks_for_the_name_of_a_file() {
        assert_eq!(last_name("docs/a.txt").unwrap(), "a.txt");
        assert!(last_name("docs/").is_err());
    }
}
