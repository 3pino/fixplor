// Rust が入れるデバイスの事実のグローバルの名前（src-tauri/src/lib.rs の `PLATFORM_GLOBAL`。入れるのは 3pino/tauri-kit の `with_platform`）を、土台に教える。
// 起動の最初（main.ts の先頭）と、試験の前処理（vite.config.ts の setupFiles）で読み込む。
import { configurePlatform } from '@3pino/app-kit-web/core/platform';

export const PLATFORM_GLOBAL = '__FIXPLOR_PLATFORM__';

configurePlatform({ globalName: PLATFORM_GLOBAL });
