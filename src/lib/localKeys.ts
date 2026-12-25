import { findRegisteredKey, type LocalKeyEntry } from '@3pino/app-kit-web/core/localKeys';

// localStorage のキーの一覧（このアプリのコードが使うものすべて）。読み書きは土台のストレージ（@3pino/app-kit-web/core/storage）を通す。
// ここに無いキーを使うと、試験（localKeys.test.ts）が止める。接頭辞は `fixplor.`。
// kind: state = 利用者の状態（消すと困る）／ cache = 再構成できるコピー

export type LocalKey = LocalKeyEntry<'state' | 'cache'>;

export const LOCAL_KEYS: readonly LocalKey[] = [
  { key: 'fixplor.showHidden', owner: 'lib/settings.svelte.ts', purpose: '隠しファイルを表示するか', kind: 'state' },
  { key: 'fixplor.dirs', owner: 'lib/settings.svelte.ts', purpose: 'フォルダごとの表示方法と並び順', kind: 'state' },
  { key: 'fixplor.defaultView', owner: 'lib/settings.svelte.ts', purpose: '表示の指定が無いフォルダの表示', kind: 'state' },
  { key: 'fixplor.foldersFirst', owner: 'lib/settings.svelte.ts', purpose: '並び順ごとのフォルダ優先設定（指定した項目のみ保存。未設定の場合は名前順でフォルダを優先）', kind: 'state' },
  { key: 'fixplor.columns', owner: 'lib/settings.svelte.ts', purpose: '詳細の列の幅（見出しの境目をつまんで変えた分）', kind: 'state' },
  { key: 'fixplor.menus', owner: 'lib/settings.svelte.ts', purpose: '上端の行の部品・右クリックのメニューの並びと、非表示の項目（上端の行・項目の右クリック・空きの右クリック）', kind: 'state' },
  { key: 'fixplor.rules', owner: 'lib/settings.svelte.ts', purpose: '見た目のルール（条件に合うファイル・フォルダのアイコン・色）', kind: 'state' },
  { key: 'fixplor.views', owner: 'lib/settings.svelte.ts', purpose: 'ビュー（ブックマークビューなど）の表示・非表示（デスクトップ）と、右スワイプで引き出す画面（Android）', kind: 'state' },
  { key: 'fixplor.haptics', owner: 'lib/settings.svelte.ts', purpose: '長押しメニューの表示時の振動（Android。無ければする）', kind: 'state' },
  { key: 'fixplor.hotkeys', owner: 'lib/hotkeys.svelte.ts', purpose: '既定値から変更したホットキー', kind: 'state' },
  { key: 'fixplor.tabs', owner: 'App.svelte', purpose: '開いているタブ（置き場所と開いているフォルダ）と、見ているタブ。起動で戻す', kind: 'state' },
  { key: 'fixplor.window', owner: 'lib/windowState.ts', purpose: 'ウィンドウの位置と大きさ、最大化（デスクトップの最初のウィンドウ。起動で戻す）', kind: 'state' },
  { key: 'fixplor.placesWidth', owner: 'App.svelte', purpose: 'ブックマークビューの幅（px）', kind: 'state' },
  { key: 'fixplor.parentsWidth', owner: 'App.svelte', purpose: '親フォルダのビューの幅（px）', kind: 'state' },
  { key: 'fixplor.previewWidth', owner: 'App.svelte', purpose: 'プレビューのビューの幅（px）', kind: 'state' },
  { key: 'fixplor.places', owner: 'lib/places.svelte.ts', purpose: '追加したネットワークの場所（名前と URL）', kind: 'state' },
  { key: 'fixplor.fileserver', owner: 'lib/disnans.ts', purpose: '自動で足したファイルサーバー（サーバー機の SMB）の場所の id と、そのときのサーバーの URL（外したら足し直さない）', kind: 'state' },
  { key: 'fixplor.disnans', owner: 'lib/disnans.ts', purpose: '固定の Pinohub Share の場所の id と、そのときのサーバーの URL', kind: 'state' },
  { key: 'fixplor.sharecred', owner: 'lib/disnans.ts', purpose: 'Pinohub Share に共有のアカウントを入れた URL（利用者が入れ直したアカウントを上書きしない）', kind: 'state' },
  { key: 'fixplor.bookmarks', owner: 'lib/bookmarks.svelte.ts', purpose: 'ブックマーク（置き場所とフォルダ）。左の欄の上の節', kind: 'state' },
  { key: 'fixplor.visits', owner: 'lib/visits.svelte.ts', purpose: '訪れたフォルダの履歴（回数と最後の時刻。「フォルダへジャンプ」の候補）', kind: 'state' },
  { key: 'fixplor.indexIgnore', owner: 'lib/indexIgnore.svelte.ts', purpose: 'ディスク全体のフォルダのインデックスに入れないもの（利用者が編集した一覧。無ければ既定）', kind: 'state' },
  { key: 'fixplor.updateCheckedAt', owner: 'App.svelte（土台の startUpdateWatch）', purpose: 'アプリの更新を最後に確認した時刻', kind: 'cache' },
  { key: 'fixplor.updateNotifiedVersion', owner: 'App.svelte（土台の startUpdateWatch）', purpose: '通知済みの更新の版（同じ版は再通知しない）', kind: 'cache' },
];

export const registeredKey = (key: string): LocalKey | undefined => findRegisteredKey(LOCAL_KEYS, key);
