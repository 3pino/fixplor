import type { FsErrorCode, FsPlace } from './fs/types';


/** 左の一覧の名前。フォルダは、日本語にせず、そのフォルダの名前（ホームはユーザーの名前、デスクトップは Desktop など）をそのまま出す */
export function placeLabel(p: FsPlace): string {
  switch (p.kind) {
    case 'root': return 'コンピュータ';
    case 'volume': return p.name || p.path;
    default: return p.path.split(/[\\/]/).filter(Boolean).at(-1) ?? p.path;
  }
}

const ERROR_TEXT: Record<FsErrorCode, string> = {
  invalid: 'パスが正しくありません',
  not_found: '見つかりません',
  parent_missing: '親のフォルダがありません',
  exists: '同じ名前があります',
  same_path: '元と宛先が同じです',
  into_self: 'フォルダを、そのフォルダの中へは入れられません',
  denied: '権限がありません',
  not_dir: 'フォルダではありません',
  is_dir: 'フォルダです',
  not_empty: 'フォルダが空ではありません',
  unsupported: 'この操作はできません',
  partial: '途中までしかできませんでした',
  no_trash: 'ゴミ箱へ移せない項目のため、削除しませんでした（完全に削除するときは、Shift+Delete）',
  io: '読み書きに失敗しました',
  offline: '接続できません',
  tls: '証明書を確認できません',
  cert_changed: '証明書が、前に信頼したものと変わりました',
  auth: '認証が必要です（ユーザー名とパスワードを確認してください）',
  precondition: '読んだあとに相手のファイルが変わっていたので、上書きしませんでした。再読み込みしてください',
  locked: '別の人が使っているので、変えられません',
  too_large: '大きすぎます',
  no_space: '空き容量が不十分です',
  server: 'サーバーが正常に応答しませんでした',
  aborted: '中止しました',
  keychain: '認証情報の保管先が使えません',
  bad_name: 'この名前は扱えません',
};

export function errorText(code: FsErrorCode): string {
  return ERROR_TEXT[code];
}
