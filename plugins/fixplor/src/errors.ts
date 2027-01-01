// 文言は Disnans の errors.ts と同じにする
const MESSAGES: Record<string, string> = {
  unauthorized: '認証できませんでした。Tailscale に接続しているか確認してください',
  not_found: '見つかりませんでした',
  internal: 'サーバーでエラーが起きました',
  invalid_attachment: '添付ファイルが見つかりません。もう一度アップロードしてください',
  invalid_link: 'リンク先のファイルが見つかりません。削除されたか、名前が変わった可能性があります。リンクを修正してから、もう一度送ってください',
  invalid_upload: 'アップロードに失敗しました',
  missing_file: 'ファイルがありません',
  aborted: '中止しました',
  disconnected: 'サーバーに接続できませんでした',
  permission_denied: 'このプラグインには、共有フォルダを使う権限がありません',
};

export function errorText(e: unknown): string {
  const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : '';
  const message = e instanceof Error ? e.message : String(e);
  return MESSAGES[code] ?? message;
}
