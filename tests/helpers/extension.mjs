import path from 'path';
import { fileURLToPath } from 'url';
import { chromium, firefox } from '@playwright/test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const CHROME_EXT_DIR = path.join(root, 'dist');
export const FIREFOX_EXT_DIR = path.join(root, 'dist-firefox');
export const FIXTURES_DIR = path.join(root, 'tests/fixtures/files');

/**
 * Launch Chromium with the built Chrome extension loaded.
 * Extensions require a persistent context and headed mode.
 */
export async function launchChromeWithExtension() {
  const userDataDir = path.join(root, 'tests/.tmp/chrome-profile');
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: 'chromium',
    args: [
      `--disable-extensions-except=${CHROME_EXT_DIR}`,
      `--load-extension=${CHROME_EXT_DIR}`,
      '--no-first-run',
      '--disable-default-apps',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
    ],
    viewport: { width: 1280, height: 800 },
  });
  return context;
}

/**
 * Resolve the Chrome extension id from a loaded background/service worker.
 */
export async function getChromeExtensionId(context) {
  let [bg] = context.serviceWorkers();
  if (!bg) {
    bg = await context.waitForEvent('serviceworker', { timeout: 30_000 });
  }
  const url = bg.url();
  const match = url.match(/chrome-extension:\/\/([a-z]+)\//);
  if (!match) throw new Error(`Could not parse extension id from ${url}`);
  return match[1];
}

export function popupUrl(extensionId) {
  return `chrome-extension://${extensionId}/popup.html`;
}

export function optionsUrl(extensionId) {
  return `chrome-extension://${extensionId}/options.html`;
}

/**
 * Minimal mock LLM chat page HTML (ChatGPT-like textarea).
 */
export function mockChatHtml() {
  return `<!DOCTYPE html>
<html><head><title>ChatGPT</title></head>
<body>
  <h1>Mock ChatGPT</h1>
  <div id="prompt-textarea" contenteditable="true" data-id="root" role="textbox"
       style="min-height:80px;border:1px solid #ccc;padding:8px"></div>
  <input type="file" id="file-upload" multiple />
  <div id="attachments"></div>
  <script>
    window.__pasted = [];
    document.getElementById('prompt-textarea').addEventListener('paste', (e) => {
      const files = e.clipboardData && e.clipboardData.files;
      if (files && files.length) {
        for (const f of files) window.__pasted.push({ name: f.name, type: f.type, size: f.size });
      }
    });
  </script>
</body></html>`;
}

/**
 * Route chatgpt.com to a local mock so content scripts still match.
 */
export async function stubChatGpt(context) {
  await context.route('https://chatgpt.com/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: mockChatHtml(),
    });
  });
}

/**
 * Simulate pasting files into the chat page for E2E.
 * Chromium does not expose clipboardData on synthetic paste events to the
 * content-script world, so tests enable `_e2e_hooks` and postMessage payloads
 * that the content script converts into the same paste handler path.
 *
 * @param {import('@playwright/test').Page} page
 * @param {{ name: string, mimeType: string, buffer: Buffer }[]} files
 */
export async function pasteFiles(page, files) {
  const payloads = files.map((f) => ({
    name: f.name,
    type: f.mimeType || 'application/octet-stream',
    b64: f.buffer.toString('base64'),
  }));

  await page.evaluate((entries) => {
    window.postMessage({ type: 'LLM_FRIENDLY_E2E_PASTE', files: entries }, '*');
  }, payloads);
}

/**
 * Firefox cannot load MV2/MV3 extensions the same way in Playwright.
 * Open the built popup as a file URL with a browser polyfill injected.
 */
export async function launchFirefoxPopupPage() {
  const browser = await firefox.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.addInitScript(() => {
    const storage = {};
    const api = {
      runtime: {
        getURL: (p) => p,
        sendMessage: async (msg) => {
          if (msg?.type === 'GET_HISTORY') return storage.__history || [];
          if (msg?.type === 'GET_SETTINGS') {
            return {
              sites: {},
              autoConvert: false,
              interceptFiles: true,
              enableOCR: false,
            };
          }
          if (msg?.type === 'SAVE_TO_HISTORY') {
            storage.__history = storage.__history || [];
            storage.__history.unshift(msg.entry || msg);
            return true;
          }
          if (msg?.type === 'CLEAR_HISTORY') {
            storage.__history = [];
            return true;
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

  // Serve dist-firefox over a local HTTP server via page.goto file is blocked for modules
  // Use route to a fake host instead
  await context.route('https://extension-test.local/**', async (route) => {
    const url = new URL(route.request().url());
    let rel = url.pathname.replace(/^\//, '') || 'popup.html';
    const fs = await import('fs');
    const filePath = path.join(FIREFOX_EXT_DIR, rel);
    if (!fs.existsSync(filePath)) {
      await route.fulfill({ status: 404, body: 'not found' });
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

  await page.goto('https://extension-test.local/popup.html');
  return { browser, context, page };
}
