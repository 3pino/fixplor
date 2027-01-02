
# 構成

最終更新: v0.1.83-beta.1

動かし方・確認の方法・リリースは [CONTRIBUTING.md](../CONTRIBUTING.md)。設計は [design.md](design.md)。

画面の本体は、共有の部品 `@3pino/explorer-kit`（このリポジトリの `packages/explorer-kit`。npm のワークスペース）です。
部品を使うアプリは、置き場所（一覧・書き込み・移動・ゴミ箱など）と、本体から借りる機能（通知・確認・クリップボードなど）を渡します。
Fixplor は「このデバイス」を置き場所として渡しています（他のアプリも、同じ部品に自分の置き場所を渡せます）。

| 場所 | 中身 |
| --- | --- |
| `src-tauri/src/fs/` | ローカルのファイル操作（一覧・作成・書き込み・移動・コピー・ゴミ箱・大きさ・場所）。Tauri に依らない。決まりは `ops.rs` の先頭 |
| `src-tauri/src/lib.rs` | 上を呼ぶコマンド（`fs_*`） |
| `src-tauri/src/data/`・`settings.rs`・`src/lib/configStore.ts` | 保存先（`~/.3pino-works/fixplor/`）と以前の場所からの移行、設定ファイルの読み書きと監視 |
| `src-tauri/src/diagnostics.rs`・`src/lib/uiTrace.ts` | 診断ログに書いてよい行と、画面からの記録（画面・レポート・送信は共通の `tauri-plugin-diag` と app-kit-web の `diag`） |
| `src-tauri/src/other_apps.rs`・`src/lib/openLink.ts` | ファイルと Web ページを他のアプリで開く（Linux は、Fixplor の WebView 用の環境変数を渡さない） |
| `src-tauri/src/sftp/`・`ftp/`・`smbnet/` | SFTP・FTP／FTPS・SMB の操作とコマンド |
| `src-tauri/src/netcopy.rs` | ネットワークの場所と、デバイス・別の場所との間のコピー（画面を通さない） |
| `src-tauri/src/netindex/`・`src/lib/networkJumpIndex.ts` | ジャンプの、ネットワークの場所のインデックス（作成・受け取り・保存・探索は Rust。画面は依頼する） |
| `src-tauri/src/netindex/mounts.rs`・`src/lib/mounts.ts` | 割り当てドライブとネットワークのマウント（認識・一覧と、このデバイスのパスとの対応） |
| `windows/index/`・`src-tauri/src/fs/ntfs_service/` | Windows の NTFS インデックスサービス（C++ と MSI。任意）と、そのクライアント・インストール。通信の形は `protocol.hpp` と `ntfs_service.rs` |
| `src-tauri/src/clipboard/` | OS のクリップボードへのファイルの受け渡し（Windows・Linux） |
| `src-tauri/plugins/storage/` | Android のファイル操作用の Tauri プラグイン |
| `src-tauri/vendor/smb/` | 外部から取り込んだ `smb` クレート |
| `src-tauri/src/webdav/` | WebDAV の操作（PROPFIND の解析・一覧・作成・上書き・移動・コピー・削除・大きさ・ダウンロード・進み具合と中止）。Tauri に依らない。手順と決まりは `client.rs` の先頭 |
| `src/lib/fs/webdav.ts` | ネットワークの場所を、共有の部品の置き場所として見せる |
| `src-tauri/src/edits/`・`src/lib/edits.svelte.ts`・`src/components/EditsSettings.svelte` | ネットワークのファイルを開いて編集（コピー・保存の合図・サーバーへの送信） |
| `src-tauri/src/thumbs.rs`・`thumbs/`・`src/lib/fs/thumb.ts` | アイコン表示の画像の縮小版（`fixthumb` スキーム）と、その置き場所 |
| `src/lib/folderWatch.ts`・`src-tauri/src/watch.rs`・`watch/` | 画面に出ているフォルダの監視と、戻ったときの再読み込み |
| `src-tauri/src/webdav/secret.rs`・`filestore.rs`・`proxy.rs` | 資格情報（`dav-creds.json`。偽物に差し替えられる入れ物）と、画像・PDF の中継（`fixdav` スキーム） |
| `src/lib/fs/creds.ts`・`sources.ts` | 資格情報の関数（パスワードは Rust へ渡すのみ）・表示の URL から項目のパスをたどる |
| `src/components/Lightbox.svelte` | 拡大表示（土台の `@3pino/viewer-kit-web`）への、本体のつなぎ |
| `src/lib/media.ts`・`src-tauri/src/media_relay.rs` | 動画の再生に使う URL。Linux のネットワークの場所は、127.0.0.1 の中継を通す |
| `src/lib/videoSound.ts`・`src-tauri/src/video_sound.rs` | 動画のミュートと音量。アプリを終了するまで本体が持ち、すべてのウィンドウで共通にする |
| `src/lib/places.svelte.ts` | 追加したネットワークの場所（名前と URL）の保存 |
| `src/lib/bookmarks.svelte.ts`・`src/components/PlacesNav.svelte` | ブックマーク（置き場所とフォルダの保存）と、左の欄（ブックマーク・ドライブ。右クリックのメニュー） |
| `src/lib/fs/local.ts` | このデバイスを、共有の部品の置き場所（`ExplorerApi`）として見せる |
| `src/lib/fs/mapping.ts` | 画面のパス（相対・区切り `/`）と OS の絶対パスの対応（POSIX・Windows） |
| `src/lib/host.svelte.ts` | 共有の部品へ貸す本体の機能（通知・確認・戻る・ファイルを開く・クリップボード）。通知・確認・戻るの状態と部品は、共有の土台 `@3pino/app-kit-web`（`/shell`）のもの |
| `src/lib/settings.svelte.ts`・`localKeys.ts` | 設定の保存（土台のストレージを通す。キーは `fixplor.` で、`localKeys.ts` に登録。試験が止める） |
| `src/lib/platformGlobal.ts`・`src-tauri/src/lib.rs`（`PLATFORM_GLOBAL`） | Rust（3pino/tauri-kit の `with_platform`）が `window.__APP_PLATFORM__` に入れる OS の事実の名前を、土台（`core/platform`）へ教える |
| `src/lib/haptics.svelte.ts` | 長押しの振動（土台の `core/haptics` と、tauri-kit の `tauri-plugin-haptics`）。設定の「長押しで振動」と結ぶ |
| `src/lib/fs/pins.ts`・`src-tauri/src/webdav/pin.rs` | 証明書の指紋の固定（Rust の検証器と、確認・信頼の画面 `CertDialog.svelte`）。保管は保存先の `local/dav-pins.json` |
| `src/lib/tabs.ts`・`src/components/TabBar.svelte`・`WindowControls.svelte`・`src/lib/windowControls.ts` | タブ（保存・復元の決まりと、タブの欄。デスクトップはタイトルバーを兼ねる。別のウィンドウで開く） |
| `src/components/SettingsView.svelte`・`HotkeySettings.svelte`・`src/lib/hotkeys.ts` | 設定のタブ（ホットキーの一覧・バージョンと更新）。ホットキーの画面・決まりは、土台 `@3pino/app-kit-web`（`settings/HotkeySettings.svelte`・`core/hotkeyBook`） |
| `src-tauri/src/fs/search.rs`・`src-tauri/src/netsearch.rs` | 検索（このデバイスとネットワークの場所。どちらも Rust で流して返す） |
| `src/lib/updateBackend.ts`・`stores/updater.svelte.ts` | アプリの更新（土台 `@3pino/app-kit-web` の Updater）。Android は tauri-kit の `apk-updater` で APK を取って渡す |
| `src-tauri/src/work.rs`・`src-tauri/plugins/storage/`（`FileOperationService.kt`） | 更新（tauri-kit の `tauri-plugin-update-restart`）。ファイル操作は Rust で作業に登録し、終了の前に中止して片付けを待つ（Android は前景サービスも動かす）。取り込みの途中のフォルダ（WebDAV を除く）と解凍は、一時の名前（`.fixplor-*.part`）に書いてから最後の名前にする。画面の作業の一覧に実行中のものがある間は、画面からも作業に登録する（`App.svelte`）。再起動した後は、ウィンドウ（`desktop.rs`）とタブ（`App.svelte`）を戻す |
| `plugins/fixplor/` | Disnans のプラグイン（`plugins/fixplor/README.md`） |
| `src/App.svelte` | 外枠（タブの欄（タイトルバーを兼ねる）・左の場所の一覧（幅は、つまみで変えられる。Android の狭い画面は引き出し））。戻る・進む・上へ・パスは一覧の上端（header）、再読み込みは F5、隠しファイルは ≡ のメニュー |
