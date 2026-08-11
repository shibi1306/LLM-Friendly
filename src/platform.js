/**
 * Platform abstraction — Chrome offscreen helpers and Firefox detection.
 * OCR helpers live in platform-ocr.js so background.js stays free of Tesseract.
 */

let creatingOffscreen = null;

/**
 * Check if the native offscreen API is available (Chrome MV3+ only).
 * Only present in the service worker / extension pages that declare it —
 * NOT in content scripts. Do not use this to detect Firefox.
 */
export function hasOffscreenAPI() {
  try {
    return typeof chrome !== 'undefined'
      && !!chrome.offscreen
      && typeof chrome.offscreen.createDocument === 'function';
  } catch {
    return false;
  }
}

/**
 * True on Firefox. Uses the extension URL scheme so it works in content
 * scripts, popups, and the background page alike.
 * (chrome.offscreen is absent from Chrome content scripts, so it cannot
 * be used for browser detection.)
 */
export function isFirefox() {
  try {
    const getURL = (typeof browser !== 'undefined' && browser.runtime?.getURL)
      || (typeof chrome !== 'undefined' && chrome.runtime?.getURL);
    if (!getURL) return false;
    return getURL('').startsWith('moz-extension:');
  } catch {
    return false;
  }
}

/**
 * Ensure an offscreen document is available (Chrome only).
 * On Firefox this is a no-op.
 */
export async function ensureOffscreenDocument(path) {
  if (hasOffscreenAPI()) {
    return ensureOffscreenChrome(path);
  }
}

/**
 * Close the offscreen document (Chrome only).
 * On Firefox this is a no-op.
 */
export async function closeOffscreenDocument() {
  if (hasOffscreenAPI()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // No document to close — fine
    }
  }
}

// ── Chrome offscreen API ──────────────────────────────────────────────

async function ensureOffscreenChrome(path) {
  try {
    if (await chrome.offscreen.hasDocument()) return;
  } catch {
    // hasDocument may throw if context was just invalidated
  }

  if (creatingOffscreen) {
    try {
      await creatingOffscreen;
    } catch {
      // Previous creation failed; continue to retry
    }
    try {
      if (await chrome.offscreen.hasDocument()) return;
    } catch {
      // Ignore
    }
  }

  creatingOffscreen = createOffscreenWithRetry(path);
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function createOffscreenWithRetry(path, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      try {
        await chrome.offscreen.closeDocument();
      } catch {
        // No document to close; that's fine
      }

      await chrome.offscreen.createDocument({
        url: path,
        reasons: ['WORKERS'],
        justification: 'Run Tesseract.js Web Worker for OCR',
      });
      return;
    } catch (err) {
      lastError = err;
      console.warn(`[LLM Friendly] Offscreen document creation attempt ${attempt}/${maxAttempts} failed:`, err.message);
      if (attempt < maxAttempts) await sleep(300 * attempt);
    }
  }
  throw lastError || new Error('Failed to create offscreen document');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
