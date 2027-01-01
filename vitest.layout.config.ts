import { defineConfig } from 'vitest/config';

// 画面の配置の試験。ブラウザ（Chromium）が要るので、`npm test` とは別に動かす（`npm run test:layout`）
export default defineConfig({
  test: {
    include: ['layout/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
  },
});
