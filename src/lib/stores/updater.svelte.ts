import { Updater } from '@3pino/app-kit-web/updater';
import { isTauri } from '@3pino/app-kit-web/core/platform';
import { tauriUpdateBackend } from '../updateBackend';

export { RELEASES_URL } from '../updateBackend';
export type { UpdateState } from '@3pino/app-kit-web/updater';

/** ブラウザの開発では何もしない */
export const updater = new Updater(tauriUpdateBackend(), isTauri());
