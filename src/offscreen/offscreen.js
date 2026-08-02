import '../polyfill.js';
import Tesseract from 'tesseract.js';

/**
 * Offscreen document — handles OCR via Tesseract.js Web Worker.
 *
 * Production considerations:
 * - This document is ephemeral; it's created on demand and may be closed at any time
 * - All errors are caught and returned as structured responses
 * - Tesseract worker is created fresh per request (no leak across calls)
 */

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'OFFSCREEN_OCR') {
    handleOCR(message)
      .then(result => sendResponse(result))
      .catch(err => {
        console.error('[LLM Friendly Offscreen] OCR error:', err);
        sendResponse({ error: err.message || 'Unknown OCR error' });
      });
    return true; // Keep channel open for async response
  }
  if (message.type === 'OFFSCREEN_DOWNLOAD_LANG') {
    handleLangDownload(message)
      .then(result => sendResponse(result))
      .catch(err => {
        console.error('[LLM Friendly Offscreen] Language download error:', err);
        sendResponse({ error: err.message || 'Unknown download error' });
      });
    return true;
  }
  return false;
});

async function handleOCR({ dataUrl, fileName, language }) {
  const lang = language || 'eng';

  const workerOptions = {
    workerPath: browser.runtime.getURL('tesseract-worker.min.js'),
    corePath: browser.runtime.getURL('tesseract-core.wasm.js'),
    workerBlobURL: false,
  };
  if (lang === 'eng') {
    // English traineddata is bundled locally as raw (non-gzipped) file
    workerOptions.langPath = browser.runtime.getURL('traineddata/');
    workerOptions.gzip = false;
  } else {
    // CDN URL explicitly — the webpack build strips CDN URLs from
    // the Tesseract worker for CSP compliance, so the default is unavailable.
    workerOptions.langPath = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`;
    workerOptions.gzip = true; // CDN serves .gz files
  }

  workerOptions.logger = m => {
    if (m.status === 'recognizing text') {
      console.debug(`[LLM Friendly Offscreen] OCR progress: ${Math.round(m.progress * 100)}%`);
    }
  };

  const worker = await Tesseract.createWorker(lang, 1, workerOptions);

  try {
    const result = await worker.recognize(dataUrl);
    const title = fileName.replace(/\.[^.]+$/, '');
    return { markdown: `# ${title}\n\n${result.data.text}\n` };
  } finally {
    // Always terminate the worker, even on error
    try {
      await worker.terminate();
    } catch {
      // Worker may already be in a bad state; ignore
    }
  }
}

/**
 * Download a Tesseract language pack by creating and immediately terminating
 * a worker. Progress is written to storage.local so the options page can
 * display a progress bar.
 */
async function handleLangDownload({ language }) {
  const lang = language || 'eng';

  const workerOptions = {
    workerPath: browser.runtime.getURL('tesseract-worker.min.js'),
    corePath: browser.runtime.getURL('tesseract-core.wasm.js'),
    workerBlobURL: false,
    // Provide CDN URL explicitly — the webpack build strips CDN URLs from
    // the Tesseract worker for CSP compliance, so the default is unavailable.
    langPath: `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`,
    gzip: true, // CDN serves compressed .gz files
    logger: m => {
      // Send progress to background service worker which writes to storage
      const progress = m.progress !== undefined ? Math.round(Math.min(m.progress, 1) * 100) : 0;
      const stage = m.status || 'downloading';
      browser.runtime.sendMessage({ type: 'LANG_DOWNLOAD_PROGRESS', stage, progress }).catch(() => {});
      if (progress % 25 === 0 || stage.includes('loaded') || stage.includes('error')) {
        console.debug(`[LLM Friendly Offscreen] Lang download ${lang}: ${stage} ${progress}%`);
      }
    },
  };

  // Creating the worker triggers the CDN download for non-English languages
  const worker = await Tesseract.createWorker(lang, 1, workerOptions);

  // Worker successfully created — language pack is ready
  await worker.terminate();

  // Signal completion
  browser.runtime.sendMessage({
    type: 'LANG_DOWNLOAD_PROGRESS',
    stage: 'complete',
    progress: 100,
  }).catch(() => {});

  return { success: true };
}
