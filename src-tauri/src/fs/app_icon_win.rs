//! Windows: ショートカット（.lnk）のアイコンと、自分の中にアイコンを持たない exe（システムのファイルは .mun に持つ）のアイコン。
//! シェルにアイコンの場所を尋ね、絵はファイルをデータとして読んで取る（実行しない）。ネットワークの上のファイルは読まない。

use super::app_icon::encode_url;
use super::openwith_win::{expand, icon_pixels, Com};
use std::path::{Path, PathBuf};
use windows::core::{Interface, HSTRING};
use windows::Win32::Storage::FileSystem::WIN32_FIND_DATAW;
use windows::Win32::System::Com::{CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

/// 大きいアイコン（一覧より大きく出すのは、大きいアイコンの表示とプレビュー）
const SIZE: u32 = 256;

/// `file` の `index` 番のアイコンを、PNG の `data:` の URL にする
pub(super) fn file_icon(file: &Path, index: i32) -> Option<String> {
    let _com = Com::init();
    let (width, height, rgba) = icon_pixels(file.to_str()?, index, SIZE)?;
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(&rgba).ok()?;
    Some(encode_url("image/png", &out))
}

fn text(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|&c| c == 0).unwrap_or(buf.len())])
}

/// ショートカットが指定するアイコンの場所（ファイルと番号）と、先
fn read(path: &Path) -> Option<(String, i32, String)> {
    let _com = Com::init();
    // SAFETY: COM を、このスレッドで初期化している間だけ使う。渡す文字列とバッファは、呼び出しのあいだ生きている
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let file: IPersistFile = link.cast().ok()?;
        // 先は探さない（Resolve を呼ばない）
        file.Load(&HSTRING::from(path.as_os_str()), STGM_READ).ok()?;
        let mut icon = [0u16; 1024];
        let mut index = 0;
        let icon = match link.GetIconLocation(&mut icon, &mut index) {
            Ok(()) => expand(&text(&icon)),
            Err(_) => String::new(),
        };
        let mut target = [0u16; 1024];
        let mut data = WIN32_FIND_DATAW::default();
        let target = match link.GetPath(&mut target, &mut data, 0) {
            Ok(()) => expand(&text(&target)),
            Err(_) => String::new(),
        };
        Some((icon, index, target))
    }
}

/// ショートカットのアイコン。指定が無ければ、先が exe のときに、その exe のアイコン
pub(super) fn shortcut(path: &Path) -> Option<String> {
    let (icon, index, target) = read(path)?;
    let local = |p: String| Some(PathBuf::from(p)).filter(|p| !p.as_os_str().is_empty() && !super::props::is_remote(p));
    if !icon.is_empty() {
        return file_icon(&local(icon)?, index);
    }
    let target = local(target)?;
    let exe = target.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe"));
    (exe && target.is_file()).then(|| super::app_icon::exe(&target))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn system_file(name: &str) -> PathBuf {
        PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join(name)
    }

    /// `target` へのショートカット。`icon` は、アイコンの場所の指定
    fn link(at: &Path, target: &Path, icon: Option<(&Path, i32)>) {
        let _com = Com::init();
        // SAFETY: COM を初期化している間だけ使う。渡す文字列は、呼び出しのあいだ生きている
        unsafe {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
            link.SetPath(&HSTRING::from(target.as_os_str())).unwrap();
            if let Some((file, index)) = icon {
                link.SetIconLocation(&HSTRING::from(file.as_os_str()), index).unwrap();
            }
            let file: IPersistFile = link.cast().unwrap();
            file.Save(&HSTRING::from(at.as_os_str()), true).unwrap();
        }
    }

    #[test]
    fn an_exe_and_shortcuts_have_an_icon() {
        let exe = system_file("explorer.exe");
        let app_icon = super::super::app_icon::app_icon;
        assert!(app_icon(&exe).unwrap().starts_with("data:image/"));
        assert!(file_icon(&exe, 0).unwrap().starts_with("data:image/png;base64,"));
        let t = tempfile::tempdir().unwrap();
        let plain = t.path().join("plain.lnk");
        link(&plain, &exe, None);
        assert_eq!(app_icon(&plain), app_icon(&exe));
        // アイコンの場所の指定があれば、それを使う
        let chosen = t.path().join("chosen.lnk");
        link(&chosen, &exe, Some((&system_file("System32\\shell32.dll"), 4)));
        assert_eq!(app_icon(&chosen), file_icon(&system_file("System32\\shell32.dll"), 4));
        assert!(app_icon(&chosen).is_some());
        // ネットワークの先と、壊れたショートカット
        let remote = t.path().join("remote.lnk");
        link(&remote, Path::new(r"\\no-such-host.invalid\share\a.exe"), None);
        assert_eq!(app_icon(&remote), None);
        let broken = t.path().join("broken.lnk");
        std::fs::write(&broken, b"not a shortcut").unwrap();
        assert_eq!(app_icon(&broken), None);
    }
}
