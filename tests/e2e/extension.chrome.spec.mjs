import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import {
  launchChromeWithExtension,
  getChromeExtensionId,
  popupUrl,
  stubChatGpt,
  pasteFiles,
  FIXTURES_DIR,
} from '../helpers/extension.mjs';

test.describe.configure({ mode: 'serial' });

let context;
let extensionId;

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(FIXTURES_DIR, 'sample.txt'))) {
    throw new Error('Fixtures missing. Run: npm run test:fixtures');
  }
  const distManifest = path.resolve('dist/manifest.json');
  if (!fs.existsSync(distManifest)) {
    throw new Error('dist/ missing. Run: npm run build');
  }
  // Fresh profile each run
  const profile = path.resolve('tests/.tmp/chrome-profile');
  fs.rmSync(profile, { recursive: true, force: true });
  context = await launchChromeWithExtension();
  extensionId = await getChromeExtensionId(context);
  await stubChatGpt(context);

  // Enable content-script E2E paste hook (postMessage → same paste path)
  const bg = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  await bg.evaluate(async () => {
    const api = self.chrome || self.browser;
    await api.storage.local.set({ _e2e_hooks: true });
  });
});

test.afterAll(async () => {
  await context?.close();
});

test('extension installation — service worker + popup loads', async () => {
  expect(extensionId).toBeTruthy();
  const page = await context.newPage();
  await page.goto(popupUrl(extensionId));
  await expect(page.locator('.brand-name')).toHaveText('LLM Friendly');
  await expect(page.locator('#dropZone')).toBeVisible();
  await expect(page.locator('#historyList')).toBeVisible();
  await page.close();
});

test('popup — file selection + Convert + Copy + Save .md + History', async () => {
  const page = await context.newPage();
  await page.goto(popupUrl(extensionId));

  await page.locator('#fileInput').setInputFiles(path.join(FIXTURES_DIR, 'sample.txt'));
  await expect(page.locator('#convResult')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#resultFile')).toContainText(/sample/i);

  // Copy
  await page.locator('#qCopyBtn').click();
  // button may briefly change label — just ensure no throw
  await expect(page.locator('#qCopyBtn')).toBeVisible();

  // Save .md — downloads API
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15_000 }).catch(() => null),
    page.locator('#qSaveBtn').click(),
  ]);
  if (download) {
    expect(download.suggestedFilename()).toMatch(/\.md$/i);
  }

  // History should show the conversion
  await expect(page.locator('#historyList .hist-item').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#emptyState')).toBeHidden();

  await page.close();
});

test('popup — Insert button is present after convert', async () => {
  const page = await context.newPage();
  await page.goto(popupUrl(extensionId));
  await page.locator('#fileInput').setInputFiles(path.join(FIXTURES_DIR, 'sample.html'));
  await expect(page.locator('#convResult')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('#qInsertBtn')).toBeVisible();
  await page.locator('#qInsertBtn').click();
  await page.close();
});

test('LLM website integration — file select shows Convert, then Insert/Copy/Save', async () => {
  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await expect(page.locator('#prompt-textarea')).toBeVisible({ timeout: 15_000 });
  // Content script init
  await page.waitForTimeout(1500);

  await page.locator('#file-upload').setInputFiles(path.join(FIXTURES_DIR, 'sample.txt'));

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  await expect(overlay.locator('.mdit-convert')).toBeVisible();

  await overlay.locator('.mdit-convert').click();
  await expect(overlay.locator('.mdit-result')).toBeVisible({ timeout: 60_000 });
  await expect(overlay.locator('.mdit-copy')).toBeVisible();
  await expect(overlay.locator('.mdit-insert')).toBeVisible();
  await expect(overlay.locator('.mdit-save')).toBeVisible();

  await overlay.locator('.mdit-copy').click();
  await overlay.locator('.mdit-insert').click();
  await page.close();
});

test('Multiple image file-input — batch convert prompt', async () => {
  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await page.waitForTimeout(1500);

  const pngPath = path.join(FIXTURES_DIR, 'sample.png');
  await page.locator('#file-upload').setInputFiles([
    { name: 'img-a.png', mimeType: 'image/png', buffer: fs.readFileSync(pngPath) },
    { name: 'img-b.png', mimeType: 'image/png', buffer: fs.readFileSync(pngPath) },
  ]);

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  await expect(overlay.locator('.mdit-fname')).toContainText(/2 files/i);
  await page.close();
});

test('Paste multiple images — Convert prompt for batch', async () => {
  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await page.waitForTimeout(1500);

  const png = fs.readFileSync(path.join(FIXTURES_DIR, 'sample.png'));
  await pasteFiles(page, [
    { name: 'paste-a.png', mimeType: 'image/png', buffer: png },
    { name: 'paste-b.png', mimeType: 'image/png', buffer: png },
  ]);

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  await expect(overlay.locator('.mdit-fname')).toContainText(/2 files/i);
  await expect(overlay.locator('.mdit-prompt-text')).toContainText(/2 files/i);
  await expect(overlay.locator('.mdit-convert')).toBeVisible();
  await page.close();
});

test('Paste multiple mixed files — Convert + Insert All', async () => {
  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await page.waitForTimeout(1500);

  await pasteFiles(page, [
    {
      name: 'note-a.txt',
      mimeType: 'text/plain',
      buffer: fs.readFileSync(path.join(FIXTURES_DIR, 'sample.txt')),
    },
    {
      name: 'note-b.html',
      mimeType: 'text/html',
      buffer: fs.readFileSync(path.join(FIXTURES_DIR, 'sample.html')),
    },
    {
      name: 'note-c.json',
      mimeType: 'application/json',
      buffer: fs.readFileSync(path.join(FIXTURES_DIR, 'sample.json')),
    },
  ]);

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  await expect(overlay.locator('.mdit-fname')).toContainText(/3 files/i);

  await overlay.locator('.mdit-convert').click();
  await expect(overlay.locator('.mdit-result')).toBeVisible({ timeout: 90_000 });
  await expect(overlay.locator('.mdit-insert-all')).toBeVisible();
  await expect(overlay.locator('#mdit-zip-list')).toBeVisible();
  await overlay.locator('.mdit-insert-all').click();
  await page.close();
});

test('Auto-conversion setting skips prompt and converts', async () => {
  const bg = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  await bg.evaluate(async () => {
    const api = self.chrome || self.browser;
    const cur = (await api.storage.local.get('settings')).settings || {};
    await api.storage.local.set({
      settings: {
        ...cur,
        autoConvert: true,
        interceptFiles: true,
        ocrEnabled: false,
        enabledSites: { ...(cur.enabledSites || {}), chatgpt: true },
      },
    });
  });

  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await page.waitForTimeout(2000);

  await page.locator('#file-upload').setInputFiles(path.join(FIXTURES_DIR, 'sample.html'));

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  // Auto-convert should go to loading or result without needing Convert click
  await expect(overlay.locator('.mdit-result')).toBeVisible({ timeout: 90_000 });

  await bg.evaluate(async () => {
    const api = self.chrome || self.browser;
    const cur = (await api.storage.local.get('settings')).settings || {};
    await api.storage.local.set({
      settings: { ...cur, autoConvert: false },
    });
  });
  await page.close();
});

test('Multiple image drop event — Convert prompt', async () => {
  const page = await context.newPage();
  await page.goto('https://chatgpt.com/');
  await page.waitForTimeout(1500);

  const png = fs.readFileSync(path.join(FIXTURES_DIR, 'sample.png'));
  await page.evaluate(({ b64 }) => {
    const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const f1 = new File([bin], 'paste-a.png', { type: 'image/png' });
    const f2 = new File([bin], 'paste-b.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(f1);
    dt.items.add(f2);
    // Drop is more reliable than synthetic ClipboardEvent for file payloads
    const target = document.getElementById('prompt-textarea') || document.body;
    target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  }, { b64: png.toString('base64') });

  const overlay = page.locator('#mditdown-root');
  await expect(overlay).toBeVisible({ timeout: 20_000 });
  await expect(overlay.locator('.mdit-convert')).toBeVisible();
  await expect(overlay.locator('.mdit-fname')).toContainText(/2 files/i);
  await page.close();
});
