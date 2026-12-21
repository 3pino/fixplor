# Fixplor

ファイルエクスプローラー（Windows のエクスプローラー・Ubuntu の Nautilus にあたるもの）。Tauri 2 + Svelte 5。
アカウントやサーバーは要りません（このデバイスのファイルだけでも動きます）。

## Features

- WebDAV: 左の「ネットワーク」から WebDAV のドライブを足して、このデバイスと同じように見られます。Basic 認証が使えます。

## インストール

[最新のリリース](https://github.com/3pino/fixplor/releases/latest)から、デバイスに合ったファイルをダウンロードします。

| デバイス | ファイル | インストール方法 |
|---|---|---|
| Windows | `fixplor_*_x64-setup.exe` | 実行してインストールする。「Windows によって PC が保護されました」と出たら「詳細情報」→「実行」 |
| Linux（Ubuntu / Debian） | `fixplor_*_amd64.deb` | `sudo apt install ./fixplor_*_amd64.deb` |
| Linux（その他） | `fixplor_*_amd64.AppImage` | `chmod +x` で実行権限を付けて起動する |
| Android | `fixplor_*_android-arm64.apk` | APK をデバイスにインストールする（「不明なアプリのインストール」を許可）。初回に、一覧の上の「直す」で Shizuku から「すべてのファイルへのアクセス」を付ける |

- アンインストール: Windows は「設定」→「アプリ」から。Linux の `.deb` は `sudo apt remove fixplor`。AppImage は、ファイルを消すだけです。

## 更新

- **Windows・Linux**: 更新は手で確認します（アプリが自動で確認・通知することはありません）。左下の「fixplor v…」→ 設定タブの「バージョン」→「アップデートを確認」で確認し、新しい版があれば「アップデート」でアップデートされます（署名を確認してから入れ替えます。設定は残ります）。更新の確認が入ったのは v0.1.1 からです。それより前の版（v0.1.0）は、同じ手順で入れ直してください。Linux の `.deb` は、入れ替えのときに権限を求められることがあります。
- **Android**: アプリが GitHub の最新のリリースの APK を取り、Android のインストーラーへ渡します。今の版と同じ署名の APK だけが入ります。

## ログイン時の起動と終了

Windows・Linux では「設定」→「操作」→「ログイン時に起動」で自動起動を選べます。トレイが使える環境では、ウィンドウを閉じてもローカルのインデックスを更新します。トレイのメニューから「開く」か「終了」を選べます。

## 不具合を報告する

「設定」→「アプリについて」→「診断ログ」からログを保存または共有できます。画面が操作できなくなったら、Fixplor を開き直してから書き出してください。ログにファイル名やファイルの中身は含みません。

## Disnans のプラグイン

Disnans のアプリには、Fixplor のエクスプローラー（このリポジトリの `plugins/fixplor`）が、標準のプラグインとして同梱されています。Disnans の共有フォルダを、Fixplor と同じ画面で見たり操作できます。

プラグイン版に無い機能
- タブ機能, ホームフォルダの閲覧

プラグイン版のみの機能
- Disnans の共有フォルダの閲覧

## リリース・更新（開発者向け）

新しい版を出す手順（版の上げ方・タグ・署名・確認・Android の鍵）は [development/release.md](development/release.md)。
開発の方法は [CONTRIBUTING.md](CONTRIBUTING.md)。

## ライセンス

MIT
