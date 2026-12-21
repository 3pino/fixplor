# Fixplor のプラグイン（提案）

状態: **提案（未実装）。** 方向を決めてから、段 1 から作る。

Disnans のプラグインのように、利用者が `manifest.json` と `main.js` を置くだけで Fixplor に機能を足せるようにする案。
Fixplor は「拡張性（利用者が自由に決められる環境）を充実させる」（works の `docs/conventions.md`）の大原則にいちばん近いアプリなので、設定ファイルの次の段として入れる。

## 作る人から見た形

Disnans と同じ形にそろえる（片方を作れれば、もう片方も作れる）。

- フォルダ 1 つ = プラグイン 1 つ: `manifest.json`・`main.js`・`styles.css`（任意）・`icon.svg`（任意）
- `main.js` は ES モジュールで、`Plugin` を継承したクラスを `export default` する。ホスト API はグローバルの `fixplor` から取る（`import` は使わない。ビルドは要らない）
- `manifest.json` の項目は Disnans と同じ（`id`・`name`・`version`・`description`・`author`・`minApiVersion`・`icon`・`permissions`）
- 型は `packages/plugin-sdk/index.d.ts` を配る（`// @ts-check` で補完と型チェック）
- 置き場所: 設定ファイルと同じフォルダの `plugins/<id>/`。設定に「プラグインのフォルダを開く」と「読み直す」を置く。開発用フォルダは、ファイルが変わったら読み直す

```js
const { Plugin } = fixplor;

export default class CopyPathPlugin extends Plugin {
  onload() {
    // 右クリックのメニューに 1 行足す
    this.addEntryAction({
      id: 'copy-unix-path',
      label: 'パスを / 区切りでコピー',
      icon: 'clipboard',
      when: (entries) => entries.length > 0,
      run: (entries) => fixplor.clipboard.writeText(entries.map((e) => e.path.replaceAll('\\', '/')).join('\n')),
    });
  }
}
```

## 足せるもの（段の順）

今ある口（explorer-kit の `ExplorerApi`・`ExplorerHost`・設定のルール）をそのまま外へ出すので、本体の作り直しは少ない。

| 段 | 足せるもの | 今ある土台 |
| --- | --- | --- |
| 1 | コマンド（コマンドの一覧・キーの割り当て）と、項目の右クリックのメニュー | `hotkeys.ts`、`ExplorerHost.fileAction`（今は 1 つだけ。複数にする） |
| 2 | 見る画面: 拡張子・MIME ごとのプレビューと拡大表示（Markdown・動画・zip の中身など） | `ExplorerHost.previewKind`・`viewerKind`、`@3pino/viewer-kit-web` |
| 3 | 一覧の見た目: 列（「Git の状態」など）、色・アイコンのルールを関数で書く | 設定のルール（`rules.ts`・`ruleStyle.ts`） |
| 4 | 置き場所: `ExplorerApi` を実装すれば、新しい置き場所（S3・Google Drive など）として左の一覧に出る | `ExplorerApi`・`EntryUrls`・`Rules`（WebDAV と同じ口） |

## 守ること

- プラグインは Tauri のコマンド（`invoke`）を直接呼べない。ファイルの読み書きは `fixplor.files`（権限 `files`）、外への通信は `fixplor.net`（権限 `net`。行き先を manifest に書く）だけ
- 権限は、入れるときに一覧で見せ、利用者が許したものだけ渡す
- 削除・上書きは、本体と同じ確認を通る（プラグインからも「黙って上書きしない」）
- 1 つのプラグインが失敗しても、本体と他のプラグインは動き続ける（読み込みの失敗は設定の一覧に出す）

## 決めたいこと

- Disnans のプラグインと SDK を 1 つにするか（同じ `main.js` が両方で動く）、形だけそろえて別にするか。案: 形だけそろえる（Disnans の中の Fixplor プラグインは、Disnans の口で動いているので、二重にしない）
- 配布: まずは手で置くだけ。後で GitHub のリリースから入れる口（Disnans の `core-plugins.lock.json` と同じ照合）
