# Fixplor のリリース手順

最終更新: v0.1.71

共通の決まりは [3pino Works のリリース手順](https://github.com/3pino/works/blob/main/docs/release.md)。アプリは [Release](../.github/workflows/release.yml)、Disnans 用プラグインは [別の手順](../plugins/fixplor/README.md#配る)で公開します。

## 版を上げる

1. 変更を `main` に取り込み、GitHub Actions の CI が通っていることを確認します。
2. `npx --yes -p github:3pino/works#v0.21.0 release-version bump X.Y.Z` を実行します。[版の一覧](../scripts/version-files.txt)には `package.json`・`package-lock.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` があり、`src-tauri/Cargo.lock` も更新されます。変更をまとめてコミットします。
3. 版を上げたコミットを `main` に取り込み、CI の成功を確認してから、そのコミットのタグ `vX.Y.Z` を push します。ベータ版は `X.Y.Z-beta.N` とします。

## ワークフロー

タグの版を照合して下書きを作り、Linux（`.deb`・`.AppImage`）と Windows（`-setup.exe`）の配布物と更新署名（`.sig`）、Android arm64 の署名付き APK を載せます。全ビルドが成功すると `latest.json` を添付して公開します。正式版を GitHub Releases の「最新」にし、ベータ版はプレリリースとして公開します。手動実行は配布用のリリースを作らず、成果物をアーティファクトに残します。

- デスクトップの更新署名: `src-tauri/tauri.conf.json` の `plugins.updater.pubkey` と、Secrets `TAURI_SIGNING_PRIVATE_KEY`・`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。Windows のインストーラーはコード署名していません（SmartScreen の警告が出ます）。
- Android の署名: Secrets `ANDROID_KEYSTORE_BASE64`・`ANDROID_KEYSTORE_PASSWORD`・`ANDROID_KEY_ALIAS`。別名を省く場合は `fixplor`。既存のインストールを更新するには同じ鍵が必要です。
- プラグインは「最新」にしません。アプリが参照する `releases/latest` は正式版のアプリ用です。

## 公開後の確認

- 該当タグのリリースに、デスクトップの 3 形式と各 `.sig`、Android の APK、`latest.json` がそろっていることを確認します。
- 正式版は `curl -fsSL https://github.com/3pino/fixplor/releases/latest/download/latest.json | jq '.version, (.platforms | keys)'` で版と 5 つの platform を確認します。ベータ版は正式版の「最新」を置き換えません。
- 前の版の「設定」→「バージョン」→「アップデートを確認」から更新し、入れ替わった版を確認します。Android は `latest.json` ではなく最新の正式リリースの APK を取得し、Android のインストーラーで署名を確認します。
- 公開前に止まった場合は、失敗したジョブと下書きの添付を確認します。署名の失敗は `bundle` または `android` のログを確認します。
