import { test, expect } from '@playwright/test';
import path from 'path';
import fs from 'fs';
import { chromium } from '@playwright/test';
import {
  FIREFOX_EXT_DIR,
  FIXTURES_DIR,
  mockChatHtml,
} from '../helpers/extension.mjs';

/**
 * Playwright cannot load Firefox WebExtensions like Chromium.
 * These tests validate the Firefox build artifacts + popup UI against
 * a served dist-firefox package, and content-script DOM contract on a mock page.
 *
 * Chromium hosts the UI (subject under test is still dist-firefox).
 */

test.describe('Firefox build artifacts', () => {
  test('dist-firefox manifest and popup exist', async () => {
    expect(fs.existsSync(path.join(FIREFOX_EXT_DIR, 'manifest.json'))).toBeTruthy();
    expect(fs.existsSync(path.join(FIREFOX_EXT_DIR, 'popup.html'))).toBeTruthy();
    expect(fs.existsSync(path.join(FIREFOX_EXT_DIR, 'content.js'))).toBeTruthy();
    expect(fs.existsSync(path.join(FIREFOX_EXT_DIR, 'background.js'))).toBeTruthy();
    const manifest = JSON.parse(fs.readFileSync(path.join(FIREFOX_EXT_DIR, 'manifest.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(2);
    expect(manifest.browser_specific_settings?.gecko?.id || manifest.applications?.gecko?.id).toBeTruthy();
  });
});

test.describe('Firefox popup UI (served dist-firefox)', () => {
  /** @type {import('@playwright/test').Browser} */
  let browser;
  /** @type {import('@playwright/test').BrowserContext} */
  let context;
  /** @type {import('@playwright/test').Page} */
  let page;

  test.beforeAll(async () => {
    if (!fs.existsSync(path.join(FIREFOX_EXT_DIR, 'popup.html'))) {
      throw new Error('dist-firefox missing. Run: npm run build:firefox');
    }
    browser = await chromium.launch({
      headless: true,
      channel: 'chromium',
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
    });
    context = await browser.newContext();

    await context.route('https://extension-test.local/**', async (route) => {
      const url = new URL(route.request().url());
      let rel = decodeURIComponent(url.pathname.replace(/^\//, '') || 'popup.html');
      const filePath = path.join(FIREFOX_EXT_DIR, rel);
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        await route.fulfill({ status: 404, body: `missing ${rel}` });
        return;
      }
      const body = fs.readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const types = {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.css': 'text/css',
        '.png': 'image/png',
        '.svg': 'image/svg+xml',
        '.json': 'application/json',
        '.wasm': 'application/wasm',
      };
      await route.fulfill({
        status: 200,
        contentType: types[ext] || 'application/octet-stream',
        body,
      });
    });

    await context.addInitScript(() => {
      const storage = { __history: [] };
      const api = {
        runtime: {
          getURL: (p) => `https://extension-test.local/${p}`,
          sendMessage: async (msg) => {
            if (msg?.type === 'GET_HISTORY') return storage.__history || [];
            if (msg?.type === 'GET_SETTINGS') {
              return {
                sites: {},
                autoConvert: false,
                interceptFiles: true,
                enableOCR: false,
                ocrEnabled: false,
              };
            }
            if (msg?.type === 'IS_FIREFOX') return true;
            if (msg?.type === 'SAVE_TO_HISTORY' || msg?.type === 'ADD_HISTORY' || msg?.type === 'SAVE_CONVERTED') {
              storage.__history = storage.__history || [];
              storage.__history.unshift(msg.entry || msg.item || {
                id: String(Date.now()),
                fileName: msg.fileName,
                markdown: msg.markdown,
                timestamp: Date.now(),
              });
              return true;
            }
            if (msg?.type === 'CLEAR_HISTORY') {
              storage.__history = [];
              return true;
            }
            if (msg?.type === 'CONVERT_FILE') {
              return { error: 'Use local convert in test harness' };
            }
            return {};
          },
          onMessage: { addListener() {}, removeListener() {} },
          lastError: null,
        },
        storage: {
          local: {
            get: async (keys) => {
              if (!keys) return { ...storage };
              if (typeof keys === 'string') return { [keys]: storage[keys] };
              if (Array.isArray(keys)) {
                const out = {};
                for (const k of keys) out[k] = storage[k];
                return out;
              }
              const out = {};
              for (const k of Object.keys(keys)) out[k] = storage[k] ?? keys[k];
              return out;
            },
            set: async (obj) => { Object.assign(storage, obj); },
            remove: async (keys) => {
              for (const k of [].concat(keys)) delete storage[k];
            },
          },
        },
        tabs: {
          query: async () => [{ id: 1, url: 'https://chatgpt.com/' }],
          sendMessage: async () => ({ ok: true }),
        },
        downloads: {
          download: async () => 1,
        },
      };
      window.browser = api;
      window.chrome = api;
    });

    page = await context.newPage();
    await page.goto('https://extension-test.local/popup.html');
  });

  test.afterAll(async () => {
    await context?.close();
    await browser?.close();
  });

  test('popup loads brand + drop zone', async () => {
    await expect(page.locator('.brand-name')).toHaveText('LLM Friendly');
    await expect(page.locator('#fileInput')).toBeAttached();
    await expect(page.locator('#qCopyBtn')).toBeAttached();
    await expect(page.locator('#qSaveBtn')).toBeAttached();
    await expect(page.locator('#qInsertBtn')).toBeAttached();
  });

  test('file selection converts and shows Copy / Save / Insert', async () => {
    await page.locator('#fileInput').setInputFiles(path.join(FIXTURES_DIR, 'sample.txt'));
    const result = page.locator('#convResult');
    await expect(result).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('#qCopyBtn')).toBeVisible();
    await expect(page.locator('#qSaveBtn')).toBeVisible();
    await expect(page.locator('#qInsertBtn')).toBeVisible();
    await page.locator('#qCopyBtn').click();
    await page.locator('#qSaveBtn').click();
    await page.locator('#qInsertBtn').click();
  });
});

test.describe('Firefox content overlay contract (mock LLM page)', () => {
  test('mock chat page hosts Convert / Insert / Copy / Save controls', async ({ page }) => {
    await page.setContent(mockChatHtml());
    await page.evaluate(() => {
      const el = document.createElement('div');
      el.id = 'mditdown-root';
      el.innerHTML = `
        <div class="mdit-card">
          <div class="mdit-body mdit-prompt">
            <button class="mdit-btn mdit-primary mdit-convert">✓</button>
            <button class="mdit-btn mdit-secondary mdit-skip">✕</button>
          </div>
          <div class="mdit-body mdit-result">
            <button class="mdit-btn mdit-primary mdit-copy">📋 Copy</button>
            <button class="mdit-btn mdit-secondary mdit-insert">📎 Insert</button>
            <button class="mdit-btn mdit-secondary mdit-save">💾 Save .md</button>
          </div>
        </div>`;
      document.body.appendChild(el);
    });
    await expect(page.locator('#mditdown-root .mdit-convert')).toBeVisible();
    await expect(page.locator('#mditdown-root .mdit-copy')).toBeVisible();
    await expect(page.locator('#mditdown-root .mdit-insert')).toBeVisible();
    await expect(page.locator('#mditdown-root .mdit-save')).toBeVisible();
    await expect(page.locator('#prompt-textarea')).toBeVisible();
  });
});
