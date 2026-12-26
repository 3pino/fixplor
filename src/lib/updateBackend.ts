// アプリのアップデートの「仕組み」を、土台の UpdateBackend へつなぐ。仕組みは土台（@3pino/app-kit-web/updater の createGithubUpdateBackend）が持つ。
//  - デスクトップ: Tauri の updater（latest.json の署名を、tauri.conf.json の公開鍵で確認する）と、入れ替えたあとの再起動。
//  - Android: GitHub の最新のリリースから APK を取り、共通のプラグイン（3pino/tauri-kit の apk-updater）で取得 → インストーラーへ渡す。
//    取ってよい場所は、tauri.conf.json の plugins.apk-updater.repo（このアプリのリリースだけ）。
import { createGithubUpdateBackend, latestApiUrl, releasesUrl, type UpdateBackend } from '@3pino/app-kit-web/updater';
import { openLink } from './openLink';

export const REPO = '3pino/fixplor';
export const RELEASES_URL = releasesUrl(REPO);
export const LATEST_API_URL = latestApiUrl(REPO);

export const tauriUpdateBackend = (): UpdateBackend => ({
  ...createGithubUpdateBackend({ repo: REPO }),
  openReleasePage: () => openLink(RELEASES_URL),
});
