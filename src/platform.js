/**
 * Platform abstraction — Chrome offscreen helpers and Firefox detection.
 * OCR helpers live in platform-ocr.js so background.js stays free of Tesseract.
 */

let creatingOffscreen = null;

/**
 * Check if the native offscreen API is available (Chrome MV3+ only).
 * Do not treat a generic `chrome` alias (present in Firefox) as Chrome.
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

/** True on Firefox MV2 (no chrome.offscreen). */
export function isFirefox() {
  return !hasOffscreenAPI();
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
