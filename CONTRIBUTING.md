# 開発

最終更新: v0.1.90

利用方法は [README.md](README.md)。Fixplor は Tauri 2 と Svelte 5 を使います。ファイル一覧や操作の画面は npm ワークスペースの [`@3pino/explorer-kit`](packages/explorer-kit/README.md) にあり、単体アプリと [Disnans 用プラグイン](plugins/fixplor/README.md) が使います。

## 開発環境

Node.js 24、Rust の stable、対象 OS の Tauri 用依存関係を用意します。Android のビルド設定は [CI](.github/workflows/ci.yml) を参照してください。

```sh
npm install           # ワークスペースも含めて依存を導入
npm run tauri:dev     # 開発用に起動（http://localhost:1420）
```

Windows の開発用ビルドは、NTFS インデックスサービス（`windows/index/`）の MSI が無くても動作します（空のファイルを置き、設定に「インストール」のボタンを出しません）。配布用のビルドでは、先に `./windows/index/build.ps1`（Visual Studio の C++ と .NET SDK が必要）を実行します。サービスの中身を変えたら `node scripts/ntfs-service-revision.mjs bump` で版を上げます。

`FIXPLOR_TRACE=1` を付けて起動すると、Rust コマンド名と結果を標準エラーに記録します（パスや中身は記録しません）。

## 確認

```sh
git config core.hooksPath .githooks
npx --yes -p github:3pino/works#v0.29.9 check-docs
npx --yes -p github:3pino/works#v0.29.9 check-typos
```

`npm run test:layout` は、ビルドした画面（`dist/`）を Chromium で開き、画面の配置を確認します。初めに `npx playwright-core install chromium-headless-shell` が必要です。ビルドせずに開発サーバーで確認するときは、`FIXPLOR_LAYOUT_DEV=1` を付けます。

push の前には、`.githooks/pre-push` が CI の検査のうちコンパイルの要らないものを動かします。

- [CI](.github/workflows/ci.yml): 文書・用語・版・依存の照合、Web の型・試験・ビルド、画面の配置、プラグインの生成・境界検査。Linux と Windows で Rust の試験と Clippy を実行し、Linux では Samba との結合試験、Windows では NTFS インデックスサービスをインストールした結合試験も行います。Android はデバッグ APK のビルドと JVM 試験を行います。
- [Release](.github/workflows/release.yml): アプリの `vX.Y.Z` タグで、Linux・Windows・Android 用の配布物を作ります。
- [Plugin](.github/workflows/plugin.yml): `plugin-fixplor-vX.Y.Z` タグで、Disnans 用プラグインを配布します。ホストを使った確認は [プラグインの README](plugins/fixplor/README.md) を参照してください。

## 詳細

- [設計](development/design.md)
- [構成](development/structure.md)
- [アプリのリリース](development/release.md)
