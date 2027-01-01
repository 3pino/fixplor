// src-tauri/src/lib.rs の `PLATFORM_GLOBAL` と同じ名前を土台に教える。土台を使うより先に読み込むこと。
import { configurePlatform } from '@3pino/app-kit-web/core/platform';

export const PLATFORM_GLOBAL = '__APP_PLATFORM__';

configurePlatform({ globalName: PLATFORM_GLOBAL });
