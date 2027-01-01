// 上の安全域（ステータスバー・ノッチ）は、どの画面でも 1 回だけ空ける。
// jsdom は env() と配置を計算しないので、本物のブラウザで、安全域が 0 のときと INSET のときの配置を比べる。
// INSET より大きく下がる要素があれば二重に足しており、内容が INSET より上にあれば足していない。
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { createServer, preview } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = readFileSync(resolve(ROOT, 'layout/tauriMock.js'), 'utf8');
const INSET = 48;
const PHONE = { width: 412, height: 915 };
const TABLET = { width: 1024, height: 700 };
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// テーマは利用者が書く CSS なので、代わりに、色のみのテーマと、余白・大きさ・フォントの変数を全部変えるテーマを使う
const SIZES = `:root[data-app] {
  --space-1: 6px; --space-2: 9px; --space-3: 13px; --space-4: 17px; --space-5: 21px; --space-6: 25px; --space-7: 29px; --space-8: 41px;
  --fs-xs: 13px; --fs-sm: 15px; --fs-base: 18px; --fs-lg: 22px; --fs-xl: 26px; --fs-2xl: 32px;
  --radius: 2px; --radius-sm: 0px; --lh-tight: 1.7; --lh-body: 1.9; --font: serif;
}`;
const SAKURA = `:root[data-app] {
  --hue: 350; --chroma: 0.012; --hue-accent: 355;
  --accent: light-dark(oklch(0.52 0.15 355), oklch(0.8 0.1 355));
  --radius: 14px; --radius-sm: 8px;
}`;
const THEMES: { name: string; dark?: boolean; css?: string }[] = [
  { name: '標準（ライト）' },
  { name: '標準（ダーク）', dark: true },
  { name: 'さくら', css: SAKURA },
  { name: '余白と文字を変えるテーマ', css: SIZES },
];

let close: () => Promise<void>;
let url: string;
let browser: Browser;

beforeAll(async () => {
  // 既定はビルドした画面（配る CSS の順番のまま）。ビルドをしないデバイスでは、開発サーバーで確認する
  const server = process.env.FIXPLOR_LAYOUT_DEV
    ? await (await createServer({ root: ROOT, logLevel: 'error', server: { port: 0, strictPort: false, host: '127.0.0.1' } })).listen()
    : await preview({ root: ROOT, logLevel: 'error', preview: { port: 0, host: '127.0.0.1' } });
  const address = server.httpServer!.address();
  url = `http://127.0.0.1:${(address as { port: number }).port}/`;
  close = () => server.close();
  browser = await chromium.launch();
  // 開発サーバーは、初めて読む依存をまとめた後にページを読み直すので、先に一度開いておく
  const page = await browser.newPage();
  await page.addInitScript({ content: MOCK });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.close();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await close?.();
});

type Screen = { name: string; open: (page: Page) => Promise<void> };

const settings = async (page: Page): Promise<void> => {
  await page.locator('.about-row').dispatchEvent('click');
  await page.locator('.settings-appearance').waitFor();
};
const file = (name: string, shown: string): Screen => ({
  name,
  open: async (page) => {
    await page.locator('.file-explorer-item', { hasText: name }).click();
    // 中身は偽物で再生できないので、見えることは待たない
    await page.locator(shown).first().waitFor({ state: 'attached' });
  },
});
/** 押すと別の画面が開く設定の行。画面から数えるので、足した画面も対象になる（権限の行は OS の設定を開くので除く） */
const PAGE_ROWS = '.settings-content .setting-section:not(.settings-permissions) .setting-row-button';
const settingsPage = (row: number, name: string): Screen => ({
  name: `設定の「${name}」`,
  open: async (page) => {
    await settings(page);
    await page.locator(PAGE_ROWS).nth(row).click();
    // 開いた画面には「戻る」のボタンがある。開く動きの間は、前の画面の写しも残るので、最初の 1 つを待つ
    await page.locator('.settings-view [aria-label$="戻る"]').first().waitFor();
  },
});

const PHONE_SCREENS: Screen[] = [
  { name: 'ファイルの一覧', open: async () => {} },
  {
    name: '場所の欄',
    open: async (page) => {
      const touch = await page.context().newCDPSession(page);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 80, y: 500 }] });
      for (const x of [120, 200, 300]) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: 500 }] });
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.locator('.places-open').waitFor();
    },
  },
  {
    name: 'ジャンプ',
    open: async (page) => {
      await page.locator('.places-jump button').dispatchEvent('click');
      await page.getByRole('dialog').waitFor();
    },
  },
  {
    name: 'コマンドパレット',
    open: async (page) => {
      await page.keyboard.press('F1');
      await page.getByRole('dialog').waitFor();
    },
  },
  {
    name: 'ネットワークの場所の追加',
    open: async (page) => {
      await page.locator('.places [aria-label="ネットワークの場所を追加"]').dispatchEvent('click');
      await page.getByRole('dialog').waitFor();
    },
  },
  { name: '設定', open: settings },
  {
    name: '設定の知らせ',
    open: async (page) => {
      await settings(page);
      await page.getByRole('button', { name: '再読み込み' }).click();
      await page.locator('.toast').waitFor();
    },
  },
  file('photo.png', '.lightbox img'),
  file('memo.txt', '.lightbox .text-viewer'),
  file('paper.pdf', '.lightbox-close'),
  file('song.mp3', '.lightbox audio'),
  file('movie.mp4', '.lightbox video'),
];

const TABLET_SCREENS: Screen[] = [
  { name: 'ファイルの一覧', open: async () => {} },
  { name: '設定', open: settings },
];

async function openApp(context: BrowserContext, css: string | undefined): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const options = { media: PNG, themes: css ? [{ name: 'test', on: true, css }] : [] };
  await page.addInitScript({ content: `localStorage.clear(); window.__LAYOUT_OPTIONS__ = ${JSON.stringify(options)};\n${MOCK}` });
  await page.goto(url);
  await page.locator('.file-explorer-item').first().waitFor();
  // 回るアイコンなどの動きは、要素の位置を変える
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
  return page;
}

/** 開いた画面で、安全域を 0 と INSET にして、見えている要素の位置を比べる */
async function problems(page: Page): Promise<string[]> {
  const cdp = await page.context().newCDPSession(page);
  const inset = async (top: number): Promise<void> => {
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top } });
    // 開く動き（引き出し・サブページ）が終わってから測る
    await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  await inset(0);
  const before = await page.evaluate(() => {
    const shown = [...document.body.querySelectorAll('*')].filter((el) => (el.closest('svg') ?? el) === el && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
    (window as unknown as { __shown: Element[] }).__shown = shown;
    return shown.map((el) => el.getBoundingClientRect().top);
  });
  await inset(INSET);
  return page.evaluate(
    ([tops, INSET]) => {
      const found: string[] = [];
      let moved = 0;
      // スクロールで隠れた部分は除いた、画面に見える上端（見えなければ null）
      const visibleTop = (el: Element): number | null => {
        let { top, bottom } = el.getBoundingClientRect();
        for (let parent = el.parentElement; parent; parent = parent.parentElement) {
          if (getComputedStyle(parent).overflowY === 'visible') continue;
          const box = parent.getBoundingClientRect();
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        }
        return bottom > Math.max(top, 0) ? top : null;
      };
      (window as unknown as { __shown: Element[] }).__shown.forEach((el, i) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 1 || r.height <= 1 || r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight) return;
        const label = `<${el.tagName.toLowerCase()} class="${el.getAttribute('class') ?? ''}"> ${(el.textContent ?? '').trim().slice(0, 30)}`;
        const down = r.top - tops[i];
        if (Math.abs(down - INSET) < 0.5) moved++;
        if (down > INSET + 0.5) found.push(`二重（${down}px 下がった）: ${label}`);
        const content = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) || el.matches('button, input, select, textarea, img, video, audio, svg');
        const top = visibleTop(el);
        if (content && top !== null && top < INSET - 0.5) found.push(`安全域の中（上端が ${top}px）: ${label}`);
      });
      // 何も下がらなければ、安全域を設定できておらず、何も確認していない
      if (!moved) found.push('安全域の分だけ下がった要素がない');
      return found.slice(0, 8);
    },
    [before, INSET] as const,
  );
}

describe.each(THEMES)('上の安全域は 1 回だけ: $name', ({ dark, css }) => {
  const context = (viewport: typeof PHONE): Promise<BrowserContext> =>
    browser.newContext({ viewport, hasTouch: true, isMobile: true, userAgent: USER_AGENT, colorScheme: dark ? 'dark' : 'light' });

  it.each([
    ['スマホ', PHONE, PHONE_SCREENS],
    ['タブレット', TABLET, TABLET_SCREENS],
  ] as const)('%s', async (_, viewport, screens) => {
    const ctx = await context(viewport);
    const first = await openApp(ctx, css);
    await settings(first);
    const rows = await first.locator(`${PAGE_ROWS} .setting-row-name`).allTextContents();
    await first.close();
    expect(rows).toContain('テーマ');
    const wrong: Record<string, string[]> = {};
    for (const screen of [...screens, ...rows.map((name, i) => settingsPage(i, name))]) {
      const page = await openApp(ctx, css);
      await screen.open(page);
      const found = await problems(page);
      if (found.length) wrong[screen.name] = found;
      await page.close();
    }
    await ctx.close();
    expect(wrong).toEqual({});
  }, 240_000);
});
