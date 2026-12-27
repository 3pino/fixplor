// Android の「すべてのファイルへのアクセス」。確認は tauri-plugin-fixplor-storage、付けるのは tauri-plugin-shizuku の「直す」。
// Android 以外では、常に許可されている扱い。
import { invoke } from '@tauri-apps/api/core';
import { fixErrorText, shizuku, type NamedSetting } from '@3pino/app-kit-web/android';
import { isAndroid } from '@3pino/app-kit-web/core/platform';

/** 設定の権限の行と、Pinohub の通知に渡す一覧 */
export const PERMISSIONS: NamedSetting[] = [{ id: 'all_files', name: 'すべてのファイルへのアクセス' }];

export async function allFilesGranted(): Promise<boolean> {
  if (!isAndroid()) return true;
  try {
    const r = await invoke<{ granted: boolean }>('plugin:fixplor-storage|check');
    return r.granted;
  } catch {
    return false;
  }
}

/**
 * Shizuku を通して許可を付ける（設定画面へは案内しない。Shizuku の許可がまだなら、先にその画面が出る）。
 * 付いたら null、付かなければ、その理由の文
 */
export async function fixAllFiles(): Promise<string | null> {
  const r = await shizuku.fix(['all_files']);
  const item = r.items.find((i) => i.id === 'all_files');
  return item?.ok ? null : (fixErrorText(item?.error ?? null) ?? '許可を設定できませんでした');
}
