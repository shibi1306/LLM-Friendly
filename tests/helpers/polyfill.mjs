/**
 * Browser API polyfills so converter modules can run under Playwright/Node.
 */
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function installFileReaderPolyfill() {
  if (typeof globalThis.FileReader !== 'undefined') return;

  globalThis.FileReader = class FileReader {
    constructor() {
      this.result = null;
      this.error = null;
      this.onload = null;
      this.onerror = null;
    }

    readAsArrayBuffer(blob) {
      Promise.resolve(blob.arrayBuffer())
        .then((buf) => {
          this.result = buf;
          this.onload?.({ target: this });
        })
        .catch((err) => {
          this.error = err;
          this.onerror?.({ target: this });
        });
    }

    readAsDataURL(blob) {
      Promise.resolve(blob.arrayBuffer())
        .then((buf) => {
          const type = blob.type || 'application/octet-stream';
          this.result = `data:${type};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.({ target: this });
        })
        .catch((err) => {
          this.error = err;
          this.onerror?.({ target: this });
        });
    }
  };
}

function resolveWorkerSrc(p) {
  const candidates = [
    path.join(root, 'dist', p),
    path.join(root, 'dist-firefox', p),
    path.join(root, 'node_modules/pdfjs-dist/build', path.basename(p)),
    path.join(root, 'node_modules/pdfjs-dist/build/pdf.worker.min.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      // pdf.js Node fake-worker uses require(workerSrc) — needs a filesystem path
      return c;
    }
  }
  return path.join(root, 'node_modules/pdfjs-dist/build/pdf.worker.min.js');
}

export async function installBrowserPolyfillAsync() {
  installFileReaderPolyfill();
  if (globalThis.browser?.runtime?.getURL) return;

  globalThis.browser = {
    runtime: {
      getURL(p) {
        return resolveWorkerSrc(p);
      },
      sendMessage: async () => ({ error: 'Not available in unit tests' }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: {
        async get() { return {}; },
        async set() {},
        async remove() {},
      },
    },
  };
  if (typeof globalThis.chrome === 'undefined') {
    globalThis.chrome = globalThis.browser;
  }
}

/** @deprecated use installBrowserPolyfillAsync */
export function installBrowserPolyfill() {
  return installBrowserPolyfillAsync();
}
