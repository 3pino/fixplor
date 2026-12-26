import { invoke } from '@tauri-apps/api/core';
import { osName } from '@3pino/app-kit-web/core/platform';
import type { PlayableSource } from '@3pino/viewer-kit-web/viewers/types';
import { PROXY_SCHEME } from './fs/webdav';

/**
 * 動画の再生に使う URL。このデバイスのファイル（asset）は、どの OS でもそのまま再生できる。
 * ネットワークの場所は、中継のスキーム（fixdav）で読むが、Linux の WebKitGTK はこのスキームの動画を再生できないので、
 * 再生する間だけ、127.0.0.1 の中継の URL にする（src-tauri/src/media_relay.rs）
 */
export async function playableVideo(src: string): Promise<PlayableSource> {
  if (osName() !== 'linux' || !src.startsWith(`${PROXY_SCHEME}:`)) return { url: src };
  const url = await invoke<string>('media_open', { url: src });
  return { url, release: () => void invoke('media_close', { url }).catch(() => {}) };
}
