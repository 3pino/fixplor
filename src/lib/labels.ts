import type { FsErrorCode, FsPlace } from './fs/types';

/** フォルダは日本語にせず、そのフォルダの名前（ホームはユーザーの名前、デスクトップは Desktop など）をそのまま出す */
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
  into_self: 'そのフォルダの中へは入れられません',
  denied: '権限がありません',
  not_dir: 'フォルダではありません',
  is_dir: 'フォルダです',
  not_empty: 'フォルダが空ではありません',
  unsupported: 'この操作はできません',
  partial: '途中までしかできませんでした',
  no_trash: 'ゴミ箱に入らないため、削除していません',
  io: '読み書きに失敗しました',
  offline: '接続できません',
  tls: 'このサーバーの証明書をまだ信頼していないため、接続していません。',
  cert_changed: 'サーバーの証明書が変わりました。サーバーの管理者に問い合わせてください。',
  cert_expired: 'サーバーの証明書が期限切れです。サーバーの管理者に問い合わせてください。',
  auth: '認証できませんでした。ユーザー名とパスワードを確認してください',
  precondition: 'ファイルが変わったため上書きしていません',
  locked: '別の人が使用中です',
  too_large: '大きすぎます',
  no_space: '空き容量が不十分です',
  server: 'サーバーが正常に応答しませんでした',
  aborted: '中止しました',
  keychain: '認証情報の保管先が使えません',
  bad_name: 'この名前は使えません',
  place_changed: '接続先が変わっています',
  place_removed: '一覧から外した場所です',
};

export function errorText(code: FsErrorCode): string {
  return ERROR_TEXT[code];
}
