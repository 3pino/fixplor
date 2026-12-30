//! Android の「すべてのファイルへのアクセス」（MANAGE_EXTERNAL_STORAGE）と、資格情報の箱（Android Keystore の鍵で包んだファイル）。
//! 確認（check）と、設定画面を開く（request）は、WebView から呼べる（default の権限）。
//! 資格情報（secret_get・secret_set・secret_delete）は Rust（webdav::secret の OsStore）からだけ呼ぶ。権限は WebView へ出さない。
//! 権限を与えたかどうかは、戻ってきたあとに check で確認する（設定画面の結果は受け取れない）。

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
use std::sync::OnceLock;

/// Kotlin のプラグインを呼ぶ口（Android だけ）。`init` の setup で入る
#[cfg(target_os = "android")]
type Call = Box<dyn Fn(&str, serde_json::Value) -> Result<serde_json::Value, String> + Send + Sync>;

#[cfg(target_os = "android")]
static CALL: OnceLock<Call> = OnceLock::new();

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("fixplor-storage")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin("dev.fixplor.storage", "StoragePlugin")?;
                let _ = CALL.set(Box::new(move |command, payload| {
                    handle.run_mobile_plugin::<serde_json::Value>(command, payload).map_err(|e| e.to_string())
                }));
            }
            Ok(())
        })
        .build()
}

/// ファイルを、他のアプリで開く（Kotlin の openFile。APK はインストーラーを選ぶ画面）
#[cfg(target_os = "android")]
pub fn open_file(path: &str) -> Result<(), String> {
    let call = CALL.get().ok_or_else(|| "プラグインが登録されていません".to_string())?;
    call("openFile", serde_json::json!({ "path": path })).map(|_| ())
}

/// バッテリー セーバーがオンか（Kotlin の powerSaving）
#[cfg(target_os = "android")]
pub fn power_saving() -> Result<bool, String> {
    let call = CALL.get().ok_or_else(|| "プラグインが登録されていません".to_string())?;
    let answer = call("powerSaving", serde_json::json!({}))?;
    Ok(answer.get("saving").and_then(serde_json::Value::as_bool).unwrap_or(false))
}

/// ファイル操作のあいだ前景サービスを動かす。作ってから捨てるまでが、操作 1 つ分
#[cfg(target_os = "android")]
pub struct ForegroundOperation(());

#[cfg(target_os = "android")]
impl ForegroundOperation {
    pub fn start() -> Self {
        let _ = service_queue().send(true);
        Self(())
    }
}

#[cfg(target_os = "android")]
impl Drop for ForegroundOperation {
    fn drop(&mut self) {
        let _ = service_queue().send(false);
    }
}

/// 始まりと終わりを順に送る。Kotlin の呼び出しはメインスレッドを待つので、呼ぶ側を止めないスレッドで行う
#[cfg(target_os = "android")]
fn service_queue() -> &'static std::sync::mpsc::Sender<bool> {
    static QUEUE: OnceLock<std::sync::mpsc::Sender<bool>> = OnceLock::new();
    QUEUE.get_or_init(|| {
        let (send, receive) = std::sync::mpsc::channel::<bool>();
        std::thread::spawn(move || {
            for active in receive {
                let Some(call) = CALL.get() else { continue };
                if let Err(e) = call("fileOperations", serde_json::json!({ "active": active })) {
                    eprintln!("fixplor-storage: cannot change the file operation service: {e}");
                }
            }
        });
        send
    })
}

/// Start a read-only cross-app drag for the given local files (Android only).
#[cfg(target_os = "android")]
pub fn start_drag(
    paths: &[String],
    drag_id: Option<&str>,
    shadow_style: Option<&serde_json::Value>,
) -> Result<(), String> {
    let call = CALL.get().ok_or_else(|| "プラグインが登録されていません".to_string())?;
    call(
        "startDrag",
        serde_json::json!({ "paths": paths, "dragId": drag_id, "shadowStyle": shadow_style }),
    )
    .map(|_| ())
}

/// Start a deferred read-only cross-app drag backed by DndContentProvider URIs (Android only).
#[cfg(target_os = "android")]
pub fn start_drag_deferred(
    items: &[serde_json::Value],
    drag_id: Option<&str>,
    shadow_style: Option<&serde_json::Value>,
) -> Result<Vec<String>, String> {
    let call = CALL.get().ok_or_else(|| "プラグインが登録されていません".to_string())?;
    let res = call(
        "startDeferredDrag",
        serde_json::json!({ "items": items, "dragId": drag_id, "shadowStyle": shadow_style }),
    )?;
    let tokens = res
        .get("tokens")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    Ok(tokens)
}

/// 資格情報の箱（Kotlin）を呼ぶ。Android 以外・登録の前は失敗する（呼び出し側は「使えない」にする）
#[cfg(target_os = "android")]
pub fn call_secret(command: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
    let call = CALL.get().ok_or_else(|| "プラグインが登録されていません".to_string())?;
    call(command, payload)
}
