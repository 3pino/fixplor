// In the details view of a large folder, rows off the screen are not drawn (content-visibility), which jsdom does not
// do. Checked in a real browser: that it is in effect, and that scrolling, the keys, selection and the row menu work as
// they do when every row is drawn.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright-core';
import { createServer, preview } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MOCK = readFileSync(resolve(ROOT, 'layout/tauriMock.js'), 'utf8');
const MANY = 3000;
const USER_AGENT = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const DESKTOP = { viewport: { width: 1200, height: 800 } };
const PHONE = { viewport: { width: 412, height: 915 }, hasTouch: true, isMobile: true, userAgent: USER_AGENT };

let close: () => Promise<void>;
let url: string;
let browser: Browser;

beforeAll(async () => {
  const server = process.env.FIXPLOR_LAYOUT_DEV
    ? await (await createServer({ root: ROOT, logLevel: 'error', server: { port: 0, strictPort: false, host: '127.0.0.1' } })).listen()
    : await preview({ root: ROOT, logLevel: 'error', preview: { port: 0, host: '127.0.0.1' } });
  const address = server.httpServer!.address();
  url = `http://127.0.0.1:${(address as { port: number }).port}/`;
  close = () => server.close();
  browser = await chromium.launch();
  // the development server reloads the page once after bundling what it had not seen
  const page = await browser.newPage();
  await page.addInitScript({ content: MOCK });
  await page.goto(url, { waitUntil: 'networkidle' });
  await page.close();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await close?.();
});

const item = (page: Page, i: number) => page.locator(`.file-explorer-item[data-path$="/file-${String(i).padStart(5, '0')}.txt"]`);

async function openMany(android: boolean): Promise<Page> {
  const context = await browser.newContext(android ? PHONE : DESKTOP);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.addInitScript({ content: `localStorage.clear(); window.__LAYOUT_OPTIONS__ = ${JSON.stringify({ android, many: MANY })};\n${MOCK}` });
  await page.goto(url);
  // on Android a path starts below the storage root
  const folder = page.locator('.file-explorer-item:is([data-path="many"], [data-path$="/many"]) .file-explorer-row');
  if (android) await folder.tap();
  else await folder.dblclick();
  await item(page, 0).waitFor();
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
  return page;
}

/** Whether the contents of the row of the `i`th file are drawn */
const drawn = (page: Page, i: number) => item(page, i).locator('.file-explorer-name-text').evaluate((el) => el.checkVisibility({ contentVisibilityAuto: true }));

/** Where the row of the `i`th file is in the scrolling area, and whether it is on the screen */
const onScreen = (page: Page, i: number) =>
  item(page, i).evaluate((li) => {
    const box = li.closest('.file-explorer-body')!.getBoundingClientRect();
    const r = li.getBoundingClientRect();
    return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
  });

const selected = (page: Page) => page.locator('.file-explorer-item-selected').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.path!.split('/').pop()!));

describe('a large folder in the details view', () => {
  it('draws only the rows near the screen, at the same height as when drawn', async () => {
    const page = await openMany(false);
    expect(await drawn(page, 0)).toBe(true);
    expect(await drawn(page, MANY - 1)).toBe(false);
    const body = page.locator('.file-explorer-body');
    const size = () => body.evaluate((b) => b.scrollHeight);
    const height = (i: number) => item(page, i).evaluate((li) => li.getBoundingClientRect().height);
    const before = [await size(), await height(0), await height(MANY - 1)];
    expect(before[2]).toBe(before[1]);
    await body.evaluate((b) => (b.scrollTop = b.scrollHeight));
    await expect.poll(() => drawn(page, MANY - 1)).toBe(true);
    expect([await size(), await height(0), await height(MANY - 1)]).toEqual(before);
    await page.context().close();
  }, 60_000);

  it('moves to rows that were not drawn with the keys, and selects across them', async () => {
    const page = await openMany(false);
    await item(page, 0).click();
    await page.keyboard.press('End');
    await expect.poll(() => selected(page)).toEqual([`file-0${MANY - 1}.txt`]);
    await expect.poll(() => onScreen(page, MANY - 1)).toBe(true);
    await page.keyboard.press('ArrowUp');
    await expect.poll(() => selected(page)).toEqual([`file-0${MANY - 2}.txt`]);
    await page.keyboard.press('Home');
    await expect.poll(() => onScreen(page, 0)).toBe(true);
    // a range from the first row to one that has just come onto the screen
    await item(page, 0).click();
    await page.locator('.file-explorer-body').evaluate((b) => (b.scrollTop = b.scrollHeight));
    await item(page, MANY - 1).click({ modifiers: ['Shift'] });
    await expect.poll(() => selected(page).then((s) => s.length)).toBe(MANY);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Control+a');
    await expect.poll(() => selected(page).then((s) => s.length)).toBe(MANY);
    await page.context().close();
  }, 60_000);

  it('opens the menu and the properties of a row outside of it', async () => {
    const page = await openMany(true);
    const row = item(page, 1500);
    await row.evaluate((li) => li.scrollIntoView({ block: 'center' }));
    await row.locator('.explorer-entry-menu-button').tap();
    const menu = page.locator('.explorer-entry-menu-item');
    // what is at the middle of the menu item is the menu item: nothing clips it away
    const reachable = () =>
      menu.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      });
    await expect.poll(reachable).toBe(true);
    await menu.tap();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const [box, line] = [await dialog.boundingBox(), await row.boundingBox()];
    expect(box!.height).toBeGreaterThan(line!.height * 3);
    await page.context().close();
  }, 60_000);
});
