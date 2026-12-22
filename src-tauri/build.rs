use sha2::{Digest, Sha256};
use std::path::Path;

const MSI: &str = "windows-service/fixplor-ntfs-index.msi";
const REVISIONS: &str = "../windows/index/revisions.txt";

/// Windows: 同梱する索引サービスの MSI の SHA-256 と版を、アプリに埋め込む（`src/fs/ntfs_service/installer.rs` が、管理者の権限で動かす前に照合する）。
/// 配布用のビルドでは、先に `windows/index/build.ps1` で MSI を作る。開発用のビルドでは、無ければ空のファイルを置き、画面に「インストール」を出さない。
fn embed_ntfs_service() {
    let release = std::env::var("PROFILE").as_deref() == Ok("release");
    let msi = Path::new(MSI);
    if !msi.exists() && !release {
        std::fs::create_dir_all(msi.parent().unwrap()).unwrap();
        std::fs::write(msi, "").unwrap();
    }
    let data = std::fs::read(msi).unwrap_or_default();
    assert!(!(release && data.is_empty()), "{MSI} がありません。先に windows/index/build.ps1 を実行してください");
    let hash: String = if data.is_empty() { String::new() } else { Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect() };
    let revisions = std::fs::read_to_string(REVISIONS).unwrap();
    let revision = revisions.lines().rfind(|l| l.starts_with(|c: char| c.is_ascii_digit())).and_then(|l| l.split(' ').next()).expect("サービスの版がありません");
    println!("cargo:rustc-env=FIXPLOR_NTFS_MSI_SHA256={hash}");
    println!("cargo:rustc-env=FIXPLOR_NTFS_SERVICE_REVISION={revision}");
    println!("cargo:rerun-if-changed={MSI}");
    println!("cargo:rerun-if-changed={REVISIONS}");
}

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_ntfs_service();
    }
    tauri_build::build()
}
