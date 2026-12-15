/// <reference types="vitest/config" />
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const require = createRequire(import.meta.url);
const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));

/** pdf.js の CMap（日本語などの非埋め込みフォント）と標準フォントを `/pdfjs/` から配信・出力する */
function pdfjsAssetsPlugin(): Plugin {
  const dirs = ['cmaps', 'standard_fonts'] as const;
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      for (const dir of dirs) {
        const rootDir = path.join(pdfjsRoot, dir);
        server.middlewares.use(`/pdfjs/${dir}`, (req, res, next) => {
          const rel = decodeURIComponent((req.url ?? '/').split('?')[0]).replace(/^\/+/, '');
          const abs = path.resolve(rootDir, rel);
          if (!abs.startsWith(rootDir + path.sep) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
            next();
            return;
          }
          res.setHeader('Content-Type', abs.endsWith('.bcmap') ? 'application/octet-stream' : 'font/ttf');
          fs.createReadStream(abs).pipe(res);
        });
      }
    },
    generateBundle() {
      for (const dir of dirs) {
        const rootDir = path.join(pdfjsRoot, dir);
        if (!fs.existsSync(rootDir)) continue;
        for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          this.emitFile({
            type: 'asset',
            fileName: `pdfjs/${dir}/${entry.name}`,
            source: fs.readFileSync(path.join(rootDir, entry.name)),
          });
        }
      }
    },
  };
}

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [svelte(), pdfjsAssetsPlugin()],
  clearScreen: false,
  server: {
    // ほかの開発サーバー（既定の 5173）と同時に動かせるよう、別の番号にする
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: 'ws', host, port: 1421 } : undefined,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  // 共有の部品（エクスプローラー）は TypeScript と Svelte のソースのまま配られる。開発サーバーの依存の事前バンドルには載せない
  // highlight.js is read by viewer-kit-web (excluded above, so its imports are not found by the scan): name it here, or the dev server serves its CommonJS as it is
  optimizeDeps: {
    exclude: ['@3pino/explorer-kit', '@3pino/ui-kit-web', '@3pino/app-kit-web', '@3pino/viewer-kit-web'],
    include: ['highlight.js/lib/core', 'highlight.js/lib/languages/*'],
  },
  build: {
    target: 'es2022',
  },
  test: {
    include: ['src/**/*.test.ts', 'plugins/**/*.test.ts'],
    environment: 'node',
    // 土台の名前の指定（configurePlatform）を、どの試験より先に読む
    setupFiles: ['./src/lib/platformGlobal.ts'],
    server: { deps: { inline: [/@3pino\/(app-kit-web|viewer-kit-web)/] } },
  },
});
