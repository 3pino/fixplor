// Android が APK を取ってよい場所は、tauri.conf.json の plugins.apk-updater.repo（このアプリのリリースだけ）。
import { createGithubUpdateBackend, latestApiUrl, releasesUrl, type UpdateBackend } from '@3pino/app-kit-web/updater';
import { openLink } from './openLink';

export const REPO = '3pino/fixplor';
export const RELEASES_URL = releasesUrl(REPO);
export const LATEST_API_URL = latestApiUrl(REPO);

export const tauriUpdateBackend = (): UpdateBackend => ({
  ...createGithubUpdateBackend({ repo: REPO }),
  openReleasePage: () => openLink(RELEASES_URL),
});
