import '../polyfill.js';
import { ensureOffscreenDocument, closeOffscreenDocument, hasOffscreenAPI } from '../platform.js';
import { createConverterBridge } from './converter-bridge.js';

const converterBridge = createConverterBridge({ hasOffscreenAPI });

/**
 * LLM Friendly — Production background script
 *
 * Design principles:
 * 1. Never crash from unhandled rejections
 * 2. Gracefully handle browser's idle-termination cycle
 * 3. All message handlers wrapped in error boundaries
 * 4. Offscreen document lifecycle managed with retry (Chrome) / direct execution (Firefox)
 * 5. Storage operations retried on transient failure
 */

// ── Constants ───────────────────────────────────────────────────────────

const HISTORY_KEY = 'conversion_history';
const SETTINGS_KEY = 'settings';

const DEFAULT_SETTINGS = {
  outputSubfolder: 'LLM Friendly',
  enabledSites: {
    chatgpt: true, claude: true, copilot: true,
    poe: true, deepseek: true, grok: true,
    perplexity: true,
  },
  autoConvert: false,
  interceptFiles: true,
  ocrEnabled: true,
  ocrLanguage: 'eng',
  customSites: [],
  historyLimit: 50,
  theme: 'system',
};

// ── Keepalive — prevent premature idle termination ─────────────────────
// Chrome terminates service workers after ~30s of inactivity.
// Brave is more aggressive — some versions terminate after ~15-20s.
// A combination of alarms and port-based wake-up keeps the worker alive.

function startKeepalive() {
  try {
    if (browser.alarms) {
      browser.alarms.create('keepalive', { periodInMinutes: 0.2 }); // ~12s
    }
  } catch (e) {
    console.warn('[LLM Friendly] Could not create keepalive alarm:', e.message);
  }
}

// Chrome MV3 service workers terminate when idle — keepalive is required there.
// Firefox MV2 uses a persistent background page (background.html).
function startKeepaliveLoop() {
  let timer = null;
  let running = true;

  async function ping() {
    if (!running) return;
    try {
      await browser.storage.local.get('keepalive_ping');
    } catch {
      // SW might be shutting down; that's fine
    }
    if (running) {
      timer = setTimeout(ping, 10000);
    }
  }

  ping();

  return {
    stop: () => {
      running = false;
      if (timer) clearTimeout(timer);
    },
  };
}

// Keepalive for Chrome service workers AND Firefox (in case the browser
// treats the background as an event page / unloads it when idle).
startKeepalive();
if (hasOffscreenAPI()) {
  startKeepaliveLoop();
}

// ── Error-safe storage helpers ──────────────────────────────────────────

async function storageGet(key, fallback = null) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const data = await browser.storage.local.get(key);
      return data[key] ?? fallback;
    } catch (err) {
      console.warn(`[LLM Friendly] storage.get attempt ${attempt}/3 failed:`, err.message);
      if (attempt < 3) await sleep(100 * attempt);
    }
  }
  return fallback;
}

async function storageSet(obj) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await browser.storage.local.set(obj);
      return;
    } catch (err) {
      console.warn(`[LLM Friendly] storage.set attempt ${attempt}/3 failed:`, err.message);
      if (attempt < 3) await sleep(100 * attempt);
    }
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ── Settings ────────────────────────────────────────────────────────────

async function getSettings() {
  const saved = await storageGet(SETTINGS_KEY, {});
  return { ...DEFAULT_SETTINGS, ...saved };
}

async function saveSettings(settings) {
  await storageSet({ [SETTINGS_KEY]: settings });

  // Register/unregister content scripts for custom sites
  await registerCustomSites(settings.customSites || []);

  // Settings changes picked up by content scripts via storage.onChanged

  // Enforce history limit
  const items = await storageGet(HISTORY_KEY, []);
  if (items.length > settings.historyLimit) {
    await storageSet({ [HISTORY_KEY]: items.slice(0, settings.historyLimit) });
  }

  return { success: true };
}

// ── Custom site content scripts ─────────────────────────────────────────

async function registerCustomSites(customSites) {
  if (!browser.scripting?.registerContentScripts) {
    return;
  }

  try {
    // Unregister old custom scripts
    const registered = await browser.scripting.getRegisteredContentScripts();
    const customScriptIds = registered
      .filter(s => s.id.startsWith('custom-site-'))
      .map(s => s.id);
    if (customScriptIds.length > 0) {
      await browser.scripting.unregisterContentScripts({ ids: customScriptIds });
    }

    // Register new custom scripts
    if (customSites.length > 0) {
      const scripts = customSites.map((url, idx) => ({
        id: `custom-site-${idx}`,
        matches: [url],
        js: ['content.js'],
        css: ['content.css'],
        runAt: 'document_idle',
      }));
      await browser.scripting.registerContentScripts(scripts);
    }
  } catch (err) {
    console.error('[LLM Friendly] Failed to register custom site scripts:', err);
  }
}

// ── Offscreen document (for Tesseract.js OCR) ───────────────────────────
// Uses chrome.offscreen on Chrome MV3. On Firefox MV2, Tesseract runs
// directly in the background page (has full Worker/WebAssembly access).
// Platform abstraction is in src/platform.js

// ── PDF conversion in background (Firefox only) ─────────────────────────
// Firefox content scripts have Xray wrappers that block ReadableStream
// construction (Bug 1757836). Running PDF.js in the background page
// (no Xray restrictions) avoids the error entirely.
// Chrome continues to convert PDFs in the content script directly.
//
// Dynamic import ensures the converter modules (including pdfjs-dist)
// are only loaded when needed — never in Chrome service workers.

// Firefox: delegate to the converter extension page (converter.html).
async function handleFileConversionInBackground(message) {
  try {
    return await converterBridge.convertFile(message);
  } catch (err) {
    if (err?.name === 'AbortError' || /cancel/i.test(err?.message || '')) {
      return { error: 'Conversion cancelled' };
    }
    console.error('[LLM Friendly] File conversion failed:', err.message);
    return { error: err.message || 'File conversion failed' };
  }
}

async function handlePdfConversionInBackground(message) {
  return handleFileConversionInBackground(message);
}

async function handleZipConversionInBackground(message) {
  const response = await handleFileConversionInBackground(message);
  if (response.result) return response;
  if (response.markdown) {
    return { error: 'Expected zip archive result' };
  }
  return response;
}

// ── Insert files in page MAIN world (Firefox) ───────────────────────────
// Content scripts are isolated from the page on Firefox (Xray). Running the
// same paste logic as Chrome inside the page MAIN world lets chat sites see
// the attached File objects.

async function insertInMainWorld(message, sender) {
  const tabId = sender.tab?.id;
  if (!tabId) return { success: false, error: 'No tab id' };

  const payload = {
    mode: message.mode || 'single',
    content: message.content,
    fileName: message.fileName,
    mimeType: message.mimeType,
    selector: message.selector,
    files: message.files,
  };

  async function runInWorld(world) {
    const base = { target: { tabId } };
    const setPayload = {
      ...base,
      func: (p) => { window.__LLM_FRIENDLY_INSERT__ = p; },
      args: [payload],
    };
    const runScript = {
      ...base,
      files: ['page-insert-runner.js'],
    };
    if (world) {
      setPayload.world = world;
      runScript.world = world;
    }
    await browser.scripting.executeScript(setPayload);
    await browser.scripting.executeScript(runScript);
  }

  try {
    await runInWorld('MAIN');
    return { success: true };
  } catch (err) {
    console.warn('[LLM Friendly] MAIN world insert failed:', err.message);
    return { success: false, error: err.message };
  }
}

// ── Message router ──────────────────────────────────────────────────────

const messageHandlers = {
  SAVE_CONVERTED: handleSaveConverted,
  GET_HISTORY: () => storageGet(HISTORY_KEY, []),
  CLEAR_HISTORY: async () => {
    await storageSet({ [HISTORY_KEY]: [] });
    return { success: true };
  },
  DELETE_HISTORY_ITEM: async (message) => {
    const history = await storageGet(HISTORY_KEY, []);
    await storageSet({ [HISTORY_KEY]: history.filter(item => item.id !== message.id) });
    return { success: true };
  },
  GET_SETTINGS: () => getSettings(),
  SAVE_SETTINGS: (message) => saveSettings(message.settings),
  DOWNLOAD_FILE: (message) => downloadFile(message),
  CONVERT_IMAGE_BACKGROUND: (message) => handleImageOCR(message),
  DOWNLOAD_LANG_PACK: (message) => downloadLangPack(message),
  LANG_DOWNLOAD_PROGRESS: (message) => {
    return storageSet({ _lang_download_progress: { stage: message.stage, progress: message.progress } });
  },
  CONVERT_PDF: (message) => handlePdfConversionInBackground(message),
  CONVERT_ZIP: (message) => handleZipConversionInBackground(message),
  CONVERT_FILE: (message) => handleFileConversionInBackground(message),
  CANCEL_CONVERT: (message) => {
    converterBridge.cancel(message.conversionId);
    return { success: true };
  },
  INSERT_IN_MAIN_WORLD: insertInMainWorld,
  PING: () => ({ ok: true }),
};

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handled by converter.html — must not fall through to the router below.
  if (message.type === 'RUN_CONVERT_FILE' || message.type === 'CONVERTER_READY') {
    return false;
  }

  const handler = messageHandlers[message.type];
  if (!handler) return false;

  // return true + sendResponse is required for Firefox MV2 background pages.
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(result => sendResponse(result ?? { success: true }))
    .catch(err => {
      console.error(`[LLM Friendly] Handler '${message.type}' failed:`, err);
      sendResponse({ error: err.message || 'Unknown error' });
    });

  return true;
});

// ── OCR handler with full lifecycle management ──────────────────────────

async function handleImageOCR(message) {
  let lastError = null;

  const settings = await getSettings();
  const language = message.language || settings.ocrLanguage || 'eng';

  // Firefox: OCR runs via converter iframe (never load Tesseract into background)
  if (!hasOffscreenAPI()) {
    try {
      return await converterBridge.runOcr({
        dataUrl: message.dataUrl,
        fileName: message.fileName,
        language,
      });
    } catch (err) {
      return { error: err.message || 'OCR failed' };
    }
  }

  // Chrome: offscreen document flow
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await ensureOffscreenDocument('offscreen.html');

      const response = await browser.runtime.sendMessage({
        type: 'OFFSCREEN_OCR',
        dataUrl: message.dataUrl,
        fileName: message.fileName,
        language,
      });

      if (response?.markdown) return response;
      if (response?.error) throw new Error(response.error);
      throw new Error('Empty response from OCR');
    } catch (err) {
      lastError = err;
      console.warn(`[LLM Friendly] OCR attempt ${attempt}/2 failed:`, err.message);
      if (attempt === 1) {
        await sleep(500);
        await closeOffscreenDocument();
      }
    }
  }

  return { error: lastError?.message || 'OCR failed after 2 attempts' };
}

// ── Language pack download ──────────────────────────────────────

async function downloadLangPack({ language }) {
  if (!hasOffscreenAPI()) {
    try {
      return await converterBridge.downloadLangPack({ language });
    } catch (err) {
      return { error: err.message || 'Language download failed' };
    }
  }

  // Chrome: offscreen document flow
  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await ensureOffscreenDocument('offscreen.html');

      const response = await browser.runtime.sendMessage({
        type: 'OFFSCREEN_DOWNLOAD_LANG',
        language,
      });

      if (response?.success) return { success: true };
      if (response?.error) throw new Error(response.error);
      throw new Error('Empty response from language download');
    } catch (err) {
      lastError = err;
      console.warn(`[LLM Friendly] Language download attempt ${attempt}/2 failed:`, err.message);
      if (attempt === 1) {
        await sleep(500);
        await closeOffscreenDocument();
      }
    }
  }

  return { error: lastError?.message || 'Language download failed after 2 attempts' };
}

// ── History ─────────────────────────────────────────────────────────────

async function handleSaveConverted({ fileName, markdown, sourceUrl, sourceFileName, subFiles, isArchive }) {
  const settings = await getSettings();
  const limit = settings.historyLimit ?? 50;
  const history = await storageGet(HISTORY_KEY, []);

  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    fileName,
    markdown,
    sourceUrl,
    sourceFileName,
    timestamp: new Date().toISOString(),
    wordCount: markdown.trim().split(/\s+/).length,
    charCount: markdown.length,
  };

  // If this is a zip archive with sub-files, attach the sub-file data
  if (isArchive && Array.isArray(subFiles) && subFiles.length > 0) {
    item.isArchive = true;
    item.subFiles = subFiles.map(f => ({
      fileName: f.fileName,
      originalName: f.originalName,
      markdown: f.markdown,
      wordCount: f.wordCount || f.markdown.trim().split(/\s+/).length,
      charCount: f.charCount || f.markdown.length,
      success: f.success !== false,
      error: f.error,
    }));
  }

  history.unshift(item);
  if (history.length > limit) history.splice(limit);
  await storageSet({ [HISTORY_KEY]: history });
  return { success: true, id: item.id };
}

// ── Download ────────────────────────────────────────────────────────────

async function downloadFile({ content, fileName, subfolder }) {
  const settings = await getSettings();
  const folder = subfolder || settings.outputSubfolder || 'LLM Friendly';
  const safeName = fileName.replace(/[<>:"/\\|?*]/g, '_');

  // Firefox MV2 background pages have DOM APIs; Chrome MV3 service workers do not.
  let url;
  let revokeAfter = false;
  if (!hasOffscreenAPI()) {
    const blob = new Blob([content], { type: 'text/markdown' });
    url = URL.createObjectURL(blob);
    revokeAfter = true;
  } else {
    url = 'data:text/markdown;charset=utf-8,' + encodeURIComponent(content);
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const downloadId = await browser.downloads.download({
        url,
        filename: `${folder}/${safeName}`,
        saveAs: false,
        conflictAction: 'uniquify',
      });
      if (revokeAfter) URL.revokeObjectURL(url);
      return { success: true, downloadId };
    } catch (err) {
      if (attempt < 3 && err.message?.includes('context invalidated')) {
        await sleep(200);
        continue;
      }
      if (revokeAfter) URL.revokeObjectURL(url);
      throw err;
    }
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────

// On install: register custom sites. Do NOT mount the converter iframe here —
// loading the heavy converter stack at startup was crashing the background page.
browser.runtime.onInstalled.addListener(async () => {
  console.log('[LLM Friendly] Extension installed');
  try {
    const settings = await getSettings();
    if (settings.customSites?.length > 0) {
      await registerCustomSites(settings.customSites);
    }
  } catch (err) {
    console.warn('[LLM Friendly] onInstalled setup failed:', err.message);
  }
  startKeepalive();
});

// On browser start: re-register custom sites, start keepalive
browser.runtime.onStartup.addListener(async () => {
  console.log('[LLM Friendly] Extension started');
  try {
    const settings = await getSettings();
    if (settings.customSites?.length > 0) {
      await registerCustomSites(settings.customSites);
    }
  } catch (err) {
    console.warn('[LLM Friendly] onStartup setup failed:', err.message);
  }
  startKeepalive();
});

// On suspend: save any in-flight state (best-effort before idle termination)
browser.runtime.onSuspend?.addListener(() => {
  console.log('[LLM Friendly] Service worker suspending');
});

// Keepalive alarm handler — lightweight ping to prevent idle termination
if (browser.alarms) {
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === 'keepalive') {
      // Perform a lightweight operation so the SW has active work
      browser.storage.local.get('keepalive_ping').catch(() => {});
    }
  });
}

// ── Port connections (keepalive from content scripts) ──────────────────
// Content scripts open persistent ports so the SW stays alive as long as
// any tab with the content script is open. We don't need to do anything
// special here — just accept the connection and let it stay open.
browser.runtime.onConnect.addListener((port) => {
  if (port.name === 'cs-keepalive') {
    port.onDisconnect.addListener(() => {});
  }
});

console.log('[LLM Friendly] Background ready');
