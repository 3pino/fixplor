# 開発

Fixplor の開発・リリースの手順です。利用の説明は [README.md](README.md) にあります。

画面の本体（一覧・選択・コピー／切り取り／貼り付け・ドラッグでの移動・名前の変更・ゴミ箱・プロパティ）は、
共有の部品 `@3pino/explorer-kit`（このリポジトリの `packages/explorer-kit`。npm のワークスペース）です。
Fixplor は「このデバイス」を置き場所として渡します。設計と進め方は [development/design.md](development/design.md)、ファイルの構成は [development/structure.md](development/structure.md)。

## 動かす

```sh
npm install            # ワークスペース（packages/explorer-kit）もいっしょに入る
npm run tauri:dev      # 開発（http://localhost:1420）
npm run tauri:build    # 配布物
```

起動して Rust まで届いているかは、`FIXPLOR_TRACE=1` を付けて起動すると、呼ばれたコマンドの名前と結果が標準エラーに出ます（パスや中身は出しません）。

## 確かめる

```sh
git config core.hooksPath .githooks                           # 一度だけ。commit の前に check-typos --staged（誤字・画面の言葉）を動かす
npx --yes -p github:3pino/works#v0.20.0 check-docs            # Markdown のリンク
npx --yes -p github:3pino/works#v0.20.0 check-typos           # 誤字・文言の決まり
npm run check                                                 # 型（アプリと部品）
npm test                                                      # 画面の側の試験（アプリ・部品。Rust は偽物）
npm run build
(cd src-tauri && cargo test --locked && cargo clippy --all-targets --locked -- -D warnings)   # Rust の試験
npm run build:plugin && npm run check:plugin -- --dist        # Disnans のプラグインを作って、本体を import していないか検査
xvfb-run -a npm run check:host                                # 作ったプラグインを、本物の Disnans の画面（Chromium）で動かす（要 Disnans のリポジトリ。plugins/fixplor/README.md）
```

Android の試験（プラグインの JVM 試験）は、`src-tauri/gen/android` で `./gradlew :tauri-plugin-fixplor-storage:testDebugUnitTest :tauri-plugin-apk-updater:testDebugUnitTest :tauri-plugin-haptics:testDebugUnitTest`。

## GitHub Actions

- `CI`: 型・試験・ビルド。Rust は Linux と Windows。Android はデバッグ APK のコンパイルと、プラグインの JVM 試験
- `Release`: `v` で始まるタグを打つと、Linux の deb・AppImage・Windows のインストーラー・Android の APK を署名つきで作り、`latest.json` と共に GitHub のリリースに載せる。手で動かすと、作るだけ
- `Plugin`: `plugin-fixplor-v` で始まるタグで、Disnans のプラグインを載せる
- Android のビルド・試験は、Maven が 429（Too Many Requests）で落とすことがあるので、[3pino/works](https://github.com/3pino/works) の `scripts/retry-transient.sh` で包む（429 など一時的な失敗のときだけ、最大 4 回やり直す）

## リリース

版は `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` の 3 か所を同じ値にして、同じ版のタグを打ちます（違うと `Release` が止まります）。
署名（Tauri の更新用）・`latest.json`・確認の仕方・Android の鍵まで含めた手順は [development/release.md](development/release.md)。
Windows のインストーラー自体はコード署名していません（SmartScreen の警告が出ます）。

## 文書

- 基本の内容（動かす・確かめる・リリースの要点）は、この `CONTRIBUTING.md`
- 詳細は `development/` の各 `.md`（[design.md](development/design.md)・[structure.md](development/structure.md)・[release.md](development/release.md)）
