import '../polyfill.js';
import { convertFile, convertFilesBatch, isSupported, formatBytes, isZipArchive } from '../converters/index.js';
import { isFirefox } from '../platform.js';
import { convertViaBackground } from '../utils/firefox-convert.js';
import './content.css';

// Chat input selectors per site
const SITE_INPUT_SELECTORS = {
  'chatgpt.com': '#prompt-textarea, [contenteditable="true"][data-id]',
  'chat.openai.com': '#prompt-textarea, [contenteditable="true"][data-id]',
  'claude.ai': '[contenteditable="true"].ProseMirror',
  'gemini.google.com': '.ql-editor[contenteditable="true"]',
  'copilot.microsoft.com': '#userInput, [contenteditable="true"]',
  'www.bing.com': '#searchbox, [contenteditable="true"]',
  'chat.mistral.ai': 'textarea, [contenteditable="true"]',
  'mistral.ai': 'textarea, [contenteditable="true"]',
  'poe.com': 'textarea[placeholder], [contenteditable="true"]',
  'chat.deepseek.com': 'textarea, [contenteditable="true"]',
  'aistudio.google.com': 'textarea, [contenteditable="true"]',
  'grok.com': 'textarea, [contenteditable="true"]',
  'x.com': 'textarea, [contenteditable="true"]',
  'huggingface.co': 'textarea, [contenteditable="true"]',
  'perplexity.ai': 'div[contenteditable="true"], textarea',
};

function getChatInputSelector() {
  return SITE_INPUT_SELECTORS[location.hostname] || '[contenteditable="true"], textarea';
}

function findChatInput() {
  const selector = getChatInputSelector();
  let input = document.activeElement;
  if (
    !input ||
    input === document.body ||
    (!input.matches('textarea, input, [contenteditable]') && !input.closest('[contenteditable]'))
  ) {
    input = document.querySelector(selector);
  }
  if (!input) return null;
  if (!input.hasAttribute('contenteditable') && input.closest('[contenteditable]')) {
    input = input.closest('[contenteditable]');
  }
  return input;
}

/**
 * Firefox fallback when MAIN-world injection is unavailable: build File and
 * DataTransfer in the page realm via wrappedJSObject, then dispatch paste/drop.
 */
function attachMdAsFileWrapped(content, fileName) {
  const pageWin = typeof window.wrappedJSObject !== 'undefined' ? window.wrappedJSObject : null;
  if (!pageWin) return false;

  const file = new pageWin.File([content], fileName, { type: 'text/markdown' });
  const input = findChatInput();
  if (!input) return false;
  input.focus();

  try {
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
    ev.wrappedJSObject.clipboardData.items.add(file);
    input.dispatchEvent(ev);
    return true;
  } catch {
    return false;
  }
}

async function insertInMainWorld(payload) {
  try {
    const res = await sendMessageWithRetry({ type: 'INSERT_IN_MAIN_WORLD', ...payload });
    return res?.success === true;
  } catch (err) {
    console.warn('[LLM Friendly] insertInMainWorld failed:', err);
    return false;
  }
}

function pasteFilesOntoChatInput(files) {
  const input = findChatInput();
  if (!input) return false;

  input.focus();
  const dt = new DataTransfer();
  const list = Array.isArray(files) ? files : [files];
  for (const f of list) dt.items.add(f);

  const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
  const cd = ev.clipboardData;
  if (cd) {
    for (const f of list) cd.items.add(f);
    input.dispatchEvent(ev);
    return true;
  }

  input.dispatchEvent(new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  }));
  return true;
}

function pasteFileOntoChatInput(file) {
  return pasteFilesOntoChatInput([file]);
}

/** Chrome attachMdAsFile — paste for .md (avoids image-only inputs), else file input then paste. */
function attachMdAsFileInContentScript(content, fileName) {
  const file = new File([content], fileName, { type: 'text/markdown' });

  // .md files: paste only (same effective behavior as Chrome when image input rejects the type)
  return pasteFileOntoChatInput(file);
}

function attachOriginalFileInContentScript(file) {
  return pasteFileOntoChatInput(file);
}

async function attachOriginalFileInPage(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const b64 = btoa(binary);
  const selector = getChatInputSelector();

  if (await insertInMainWorld({
    mode: 'blob',
    content: b64,
    fileName: file.name,
    mimeType: file.type || 'application/octet-stream',
    selector,
  })) {
    return true;
  }

  const pageWin = typeof window.wrappedJSObject !== 'undefined' ? window.wrappedJSObject : null;
  if (!pageWin) return false;
  const pageFile = new pageWin.File([buf], file.name, { type: file.type || 'application/octet-stream' });
  const input = findChatInput();
  if (!input) return false;
  input.focus();
  try {
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
    ev.wrappedJSObject.clipboardData.items.add(pageFile);
    input.dispatchEvent(ev);
    return true;
  } catch {
    return false;
  }
}

function saveMarkdownDownload(content, fileName) {
  const blob = new Blob([content], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const attachedInputs = new WeakSet();
let convertedContent = null;
let convertedFileName = null;
let currentZipResult = null;
/** @type {{ id: string, abort: () => void } | null} */
let activeConversion = null;
let currentSiteEnabled = true;
let autoConvertEnabled = false;
let interceptFilesEnabled = true;
let ocrEnabled = true;
let currentTheme = 'system';
let mutationObserver = null;
let dragListenerAdded = false;
let pasteListenerAdded = false;
/** Set via storage `_e2e_hooks` so Playwright can simulate multi-file paste. */
let e2eHooksEnabled = false;

// Paste interception — store files+target so we can re-dispatch on skip
let pendingPasteFiles = [];
let pendingPasteTarget = null;
let isRedispatchingPaste = false; // guard to prevent intercepting our own synthetic event

// Drop interception — store files+target so we can re-dispatch on skip
let pendingDropFiles = [];
let pendingDropTarget = null;
let isRedispatchingDrop = false; // guard to prevent intercepting our own synthetic drop

const IMAGE_EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
};

function clearPendingFiles() {
  pendingPasteFiles = [];
  pendingPasteTarget = null;
  pendingDropFiles = [];
  pendingDropTarget = null;
}

function getPendingOriginalFiles() {
  if (pendingPasteFiles.length) return pendingPasteFiles;
  if (pendingDropFiles.length) return pendingDropFiles;
  return [];
}

function normalizeIncomingFile(file) {
  if (!file) return null;
  let name = file.name || '';
  if (!name || !name.includes('.')) {
    const ext = IMAGE_EXT_BY_MIME[file.type] || 'bin';
    name = `image.${ext}`;
    return new File([file], name, { type: file.type || `image/${ext}`, lastModified: file.lastModified });
  }
  return file;
}

function uniquifyFileNames(files) {
  const seen = new Map();
  return files.map((file) => {
    const original = file.name;
    const count = (seen.get(original) || 0) + 1;
    seen.set(original, count);
    if (count === 1) return file;
    const dot = original.lastIndexOf('.');
    const base = dot > 0 ? original.slice(0, dot) : original;
    const ext = dot > 0 ? original.slice(dot) : '';
    return new File([file], `${base} (${count})${ext}`, {
      type: file.type,
      lastModified: file.lastModified,
    });
  });
}

function collectSupportedFiles(fileList) {
  const raw = Array.from(fileList || [])
    .map(normalizeIncomingFile)
    .filter(f => f && isSupported(f.name));
  return uniquifyFileNames(raw);
}

function collectSupportedClipboardFiles(items) {
  const raw = [];
  for (const item of items || []) {
    if (item.kind !== 'file') continue;
    const file = normalizeIncomingFile(item.getAsFile());
    if (file && isSupported(file.name)) raw.push(file);
  }
  return uniquifyFileNames(raw);
}

function toFileList(filesOrFile) {
  if (!filesOrFile) return [];
  return Array.isArray(filesOrFile) ? filesOrFile : [filesOrFile];
}

function filesPromptLabel(files) {
  if (files.length === 1) return fileLabel(files[0].name);
  return `${files.length} files`;
}

function filesDisplayName(files) {
  if (files.length === 1) return files[0].name;
  return `${files.length} files`;
}

function totalFilesSize(files) {
  return files.reduce((sum, f) => sum + (f.size || 0), 0);
}

async function init() {
  console.log('[LLM Friendly] Initializing on', window.location.hostname);

  // Establish a persistent port to the service worker so it does not go
  // idle while the content script is active. The port auto-reconnects
  // if the SW restarts.
  keepSwAlive();

  const settings = await getSettings();
  console.log('[LLM Friendly] Settings:', settings);

  // Save theme setting
  currentTheme = settings.theme || 'system';

  // Check if current site is enabled
  currentSiteEnabled = await isSiteEnabled(settings);
  autoConvertEnabled = settings.autoConvert === true;
  interceptFilesEnabled = settings.interceptFiles !== false;
  ocrEnabled = settings.ocrEnabled !== false;
  try {
    const hookFlag = await browser.storage.local.get('_e2e_hooks');
    e2eHooksEnabled = hookFlag._e2e_hooks === true;
  } catch { /* ignore */ }
  console.log('[LLM Friendly] Site enabled:', currentSiteEnabled, 'Auto-convert:', autoConvertEnabled, 'Intercept files:', interceptFilesEnabled);
  if (!currentSiteEnabled) {
    console.log('[LLM Friendly] Extension disabled for this site');
    return;
  }

  // Always set up listeners so we can offer conversion even in non-intercept mode.
  // The handlers themselves check interceptFilesEnabled to decide whether to
  // block the file or let it upload while still offering conversion.
  watchFileInputs();
  setupDragDetection();
  setupPasteDetection();
  setupThemeChangeListener();

  // Listen for settings changes via storage (no tabs permission needed)
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes._e2e_hooks) {
      e2eHooksEnabled = changes._e2e_hooks.newValue === true;
    }
    if (changes.settings) {
      console.log('[LLM Friendly] Settings updated via storage:', changes.settings.newValue);
      handleSettingsUpdate(changes.settings.newValue);
    }
  });

  console.log('[LLM Friendly] Initialization complete');
}

async function handleSettingsUpdate(settings) {
  const siteEnabled = await isSiteEnabled(settings);
  autoConvertEnabled = settings.autoConvert === true;
  const wasIntercepting = interceptFilesEnabled;
  interceptFilesEnabled = settings.interceptFiles !== false;
  ocrEnabled = settings.ocrEnabled !== false;

  // Update theme
  if (settings.theme && settings.theme !== currentTheme) {
    currentTheme = settings.theme;
    applyThemeToOverlay();
  }

  if (!siteEnabled) {
    // Disable extension on this tab
    currentSiteEnabled = false;
    cleanup();
  } else if (!currentSiteEnabled && siteEnabled) {
    // Re-enable extension on this tab
    currentSiteEnabled = true;
    // Listeners are always set up at init; the flags control their behavior
  }

  // When intercept is toggled while site is enabled, just update the flag.
  // Listeners are always attached and already guard on interceptFilesEnabled —
  // they'll switch between blocking and non-blocking mode automatically.
  if (currentSiteEnabled && siteEnabled && !interceptFilesEnabled && wasIntercepting) {
    // Turned off — remove any pending prompt but keep listeners active
    removeOverlay();
    clearPendingFiles();
  }
}

function cleanup() {
  // Remove overlay if present
  removeOverlay();

  // Stop mutation observer
  if (mutationObserver) {
    mutationObserver.disconnect();
    mutationObserver = null;
  }

  // Clear attached inputs tracking (listeners remain but will be blocked by checks)
  // We can't remove listeners from WeakSet items, but the checks will prevent action

  // Reset listener guards so they can be re-added when interception turns back on
  dragListenerAdded = false;
  pasteListenerAdded = false;
}

// ── Theme ──────────────────────────────────────────────────────────────

function resolveThemeDark(themeSetting) {
  if (themeSetting === 'dark') return true;
  if (themeSetting === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyThemeToOverlay() {
  const root = document.getElementById('mditdown-root');
  if (!root) return;
  const isDark = resolveThemeDark(currentTheme);
  root.classList.toggle('mdit-dark', isDark);
}

function setupThemeChangeListener() {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    applyThemeToOverlay();
  });
}

async function isSiteEnabled(settings) {
  const hostname = window.location.hostname;

  // Map hostname to site key
  const siteMap = {
    'chatgpt.com': 'chatgpt',
    'chat.openai.com': 'chatgpt',
    'claude.ai': 'claude',
    'gemini.google.com': 'gemini',
    'copilot.microsoft.com': 'copilot',
    'www.bing.com': 'copilot',
    'chat.mistral.ai': 'mistral',
    'mistral.ai': 'mistral',
    'poe.com': 'poe',
    'chat.deepseek.com': 'deepseek',
    'aistudio.google.com': 'gemini',
    'grok.com': 'grok',
    'x.com': 'grok',
    'huggingface.co': 'huggingface',
    'perplexity.ai': 'perplexity',
    'www.perplexity.ai': 'perplexity',
  };

  const siteKey = siteMap[hostname];

  // If this is a custom site (not in our preset list), it's enabled
  if (!siteKey) return true;

  // Check if the site is enabled in settings
  return settings.enabledSites?.[siteKey] !== false;
}

// ── File input detection ─────────────────────────────────────────────

function watchFileInputs() {
  // Use event delegation with capture — catches change events from ANY
  // file input, including ones added dynamically after page load,
  // recycled across navigations, or hidden in tooltip/modal containers
  // that our MutationObserver may miss.
  document.addEventListener('change', (e) => {
    // Fast-path: only respond to native file inputs
    const target = e.target;
    if (target.tagName !== 'INPUT' || target.type !== 'file') return;

    // Ignore if we've already handled this particular input and dismissed
    if (attachedInputs.has(target)) {
      // Still fire — the user may have selected a different file
    } else {
      attachedInputs.add(target);
    }

    onFileInputChange(e);
  }, { capture: true });

  // Also watch via MutationObserver for early logging and input registration
  // (not strictly needed for functionality, but helps debug)
  if (mutationObserver) mutationObserver.disconnect();
  mutationObserver = new MutationObserver(mutations => {
    for (const m of mutations) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('input[type="file"]')) {
          console.log('[LLM Friendly] Detected file input via observer:', node);
        }
        const inputs = node.querySelectorAll?.('input[type="file"]');
        if (inputs?.length) {
          console.log(`[LLM Friendly] Detected ${inputs.length} file input(s)`);
        }
      }
    }
  });
  mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
  console.log('[LLM Friendly] File input detection active (delegation + observer)');
}

async function onFileInputChange(e) {
  console.log('[LLM Friendly] File input change event:', e.target.files?.[0]?.name);
  if (!currentSiteEnabled) {
    console.log('[LLM Friendly] Extension disabled for this site');
    return;
  }
  const files = collectSupportedFiles(e.target.files);
  if (files.length === 0) {
    console.log('[LLM Friendly] No supported files selected');
    return;
  }

  if (interceptFilesEnabled) {
    // Intercept mode: block the file from uploading, offer to convert first
    const input = e.target;
    input.value = '';
    pendingDropFiles = files;
    pendingDropTarget = input;

    if (autoConvertEnabled) {
      console.log('[LLM Friendly] Auto-converting files:', files.map(f => f.name).join(', '));
      clearPendingFiles();
      startConversion(files);
    } else {
      console.log('[LLM Friendly] Showing prompt for files:', files.map(f => f.name).join(', '));
      showPrompt(files, input);
    }
  } else {
    // Non-intercept mode: let the file upload to chat normally,
    // but still offer conversion as an option
    console.log('[LLM Friendly] Files uploading to chat (intercept disabled). Optionally converting:', files.map(f => f.name).join(', '));
    if (autoConvertEnabled) {
      startConversion(files);
    } else {
      showPromptFixed(files);
    }
  }
}

function setupDragDetection() {
  if (dragListenerAdded) return;

  /**
   * Prevent the site's drag-enter overlay from showing.
   * Stops propagation at the document capture phase so the event never
   * reaches the site's target/bubble handlers.
   *
   * Sites like ChatGPT have a window-level capture handler for dragenter
   * that fires BEFORE this handler.  We call cleanupDragOverlay() here
   * to immediately dismiss whatever overlay their handler showed.
   */
  document.addEventListener('dragenter', e => {
    if (!currentSiteEnabled || !interceptFilesEnabled) return;
    if (isRedispatchingDrop) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  // Also suppress dragover to stop the site's drag-over feedback
  document.addEventListener('dragover', e => {
    if (!currentSiteEnabled || !interceptFilesEnabled) return;
    if (isRedispatchingDrop) return;
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });

  document.addEventListener('drop', e => {
    if (isRedispatchingDrop) return;
    if (!currentSiteEnabled) return;
    const files = collectSupportedFiles(e.dataTransfer?.files);
    if (files.length === 0) return;

    if (interceptFilesEnabled) {
      // Intercept mode: block the drop, offer to convert first
      console.log('[LLM Friendly] Files dropped, intercepting:', files.map(f => f.name).join(', '));
      e.preventDefault();
      e.stopPropagation();
      cleanupDragOverlay();

      pendingDropFiles = files;
      pendingDropTarget = e.target || document.activeElement || document.body;

      if (autoConvertEnabled) {
        clearPendingFiles();
        startConversion(files);
      } else {
        showPromptFixed(files);
      }
    } else {
      // Non-intercept mode: let the drop through, but still offer conversion
      console.log('[LLM Friendly] Files dropped (intercept disabled). Optionally converting:', files.map(f => f.name).join(', '));
      if (autoConvertEnabled) {
        startConversion(files);
      } else {
        showPromptFixed(files);
      }
    }
  }, { capture: true });
  dragListenerAdded = true;
  console.log('[LLM Friendly] Drag-drop interception enabled');
}

/**
 * Clean up drag-over overlays shown by the page's window-level dragenter
 * handlers.  Uses two strategies:
 *
 *   A. Dispatch a synthetic dragleave from the document root so it bubbles
 *      up to the window, triggering the site's own dragleave handler.
 *   B. Directly find and hide common drag-overlay elements.
 */
function cleanupDragOverlay() {
  // Strategy A: Synthetic dragleave that carries Files in types so the
  // site's handler doesn't filter it out as unrelated.
  try {
    const dt = new DataTransfer();
    // Populate types array — some sites check dataTransfer.types to decide
    // whether the dragleave is relevant.  We can't add actual files without
    // having them here (they're only available on drop), but we can make
    // the types array look like a file drag by adding the "Files" type.
    // Unfortunately DataTransfer.items.add() also adds a File, which we
    // don't have in this context.  Instead, create the event without
    // dataTransfer — most sites just check event.type === 'dragleave'.
    const leaveEvent = new DragEvent('dragleave', {
      bubbles: true,
      cancelable: true,
    });
    document.documentElement.dispatchEvent(leaveEvent);
  } catch (_) {}

  // Strategy B: Direct DOM cleanup — find overlay elements that chat sites
  // show during file drags and hide them.
  //
  // ChatGPT: renders a fixed fullscreen overlay div inside a portal.
  // Common patterns: role="region", data-testid="file-upload-overlay",
  // aria-label containing "drop" or "upload".
  const overlays = document.querySelectorAll(
    'div[role="region"][aria-label*="drop" i], ' +
    'div[role="region"][aria-label*="upload" i], ' +
    'div[data-testid*="file-upload" i], ' +
    'div[data-testid*="drop" i], ' +
    'div[class*="file-drop"], ' +
    'div[class*="drag-over"], ' +
    'div[class*="dropzone"], ' +
    // Generic: any sibling div with position:fixed that appeared during drag
    // and contains text about dropping
    'body > div[style*="position: fixed"][style*="z-index"]'
  );
  for (const el of overlays) {
    // Don't touch our own overlay
    if (el.classList.contains('mdit-card') || el.id === 'mditdown-root') continue;
    el.style.display = 'none';
    el.hidden = true;
  }

  // Strategy C: For ChatGPT specifically — find any fixed-position overlay
  // that is a direct child of body with very high z-index.  These are
  // usually portals rendered by the app.
  if (location.hostname === 'chatgpt.com' || location.hostname === 'chat.openai.com') {
    try {
      const bodyChildren = document.body.children;
      for (let i = 0; i < bodyChildren.length; i++) {
        const child = bodyChildren[i];
        if (child === document.getElementById('mditdown-root')) continue;
        const cs = getComputedStyle(child);
        if (cs.position === 'fixed' && parseInt(cs.zIndex) > 1000) {
          // Check if it looks like a drag-overlay (no meaningful content,
          // fullscreen dimensions)
          if (cs.top === '0px' && cs.left === '0px' &&
              (cs.width === '100%' || cs.width === '100vw') &&
              (cs.height === '100%' || cs.height === '100vh')) {
            child.style.display = 'none';
            child.hidden = true;
          }
        }
      }
    } catch (_) {}
  }
}

// ── Paste interception ─────────────────────────────────────────────

function setupPasteDetection() {
  if (pasteListenerAdded) return;
  // Listen on window with capture to beat any site-level window capture handlers.
  // window capture fires BEFORE document capture — most chat sites use
  // window-level paste handlers, so we must be first in line.
  window.addEventListener('paste', (e) => {
    // Don't intercept our own re-dispatched paste events
    if (isRedispatchingPaste) return;
    if (!currentSiteEnabled) return;

    const items = e.clipboardData?.items;
    if (!items) return;

    const files = collectSupportedClipboardFiles(items);
    if (files.length === 0) return;

    console.log('[LLM Friendly] Files pasted:', files.map(f => f.name).join(', '));
    handlePastedFiles(files, e, e.target || document.activeElement || document.body);
  }, { capture: true });

  // E2E only: Chromium does not expose clipboardData on synthetic paste events
  // to the content-script world. Tests set storage `_e2e_hooks` and postMessage
  // file payloads so we exercise the same paste → prompt/convert path.
  window.addEventListener('message', (ev) => {
    if (!e2eHooksEnabled) return;
    if (ev.source !== window || ev.data?.type !== 'LLM_FRIENDLY_E2E_PASTE') return;
    if (!currentSiteEnabled) return;

    const entries = Array.isArray(ev.data.files) ? ev.data.files : [];
    const files = [];
    for (const entry of entries) {
      try {
        const bin = Uint8Array.from(atob(entry.b64), c => c.charCodeAt(0));
        const file = normalizeIncomingFile(new File([bin], entry.name, {
          type: entry.type || 'application/octet-stream',
        }));
        if (file && isSupported(file.name)) files.push(file);
      } catch (err) {
        console.warn('[LLM Friendly] E2E paste entry failed:', err);
      }
    }
    const unique = uniquifyFileNames(files);
    if (unique.length === 0) return;
    console.log('[LLM Friendly] E2E paste:', unique.map(f => f.name).join(', '));
    handlePastedFiles(unique, null, document.activeElement || document.body);
  });

  pasteListenerAdded = true;
  console.log('[LLM Friendly] Paste detection enabled');
}

/**
 * Shared paste intercept path (real clipboard paste + E2E hook).
 * @param {File[]} files
 * @param {ClipboardEvent|null} e - real paste event to cancel when intercepting
 * @param {EventTarget} target
 */
function handlePastedFiles(files, e, target) {
  if (interceptFilesEnabled) {
    pendingPasteFiles = files;
    pendingPasteTarget = target || document.body;
    if (e) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }

    if (autoConvertEnabled) {
      clearPendingFiles();
      startConversion(files);
    } else {
      showPromptFixed(files);
    }
  } else if (autoConvertEnabled) {
    startConversion(files);
  } else {
    showPromptFixed(files);
  }
}

// ── Overlay ──────────────────────────────────────────────────────────

function showPrompt(filesOrFile, anchor) {
  const files = toFileList(filesOrFile);
  // Save pending state so the skip/convert buttons can re-dispatch
  const savedPasteFiles = pendingPasteFiles;
  const savedPasteTarget = pendingPasteTarget;
  const savedDropFiles = pendingDropFiles;
  const savedDropTarget = pendingDropTarget;
  removeOverlay();
  pendingPasteFiles = savedPasteFiles;
  pendingPasteTarget = savedPasteTarget;
  pendingDropFiles = savedDropFiles;
  pendingDropTarget = savedDropTarget;
  const el = buildOverlay(files);
  document.body.appendChild(el);
  applyThemeToOverlay();

  // Use fixed positioning so no overflow:hidden ancestor can clip us
  el.style.cssText = 'position:fixed!important;display:block!important;';
  const margin = 16;
  const vpHeight = window.innerHeight;
  const vpWidth = window.innerWidth;

  // Constrain card size to fit within viewport (with margins)
  const maxCardHeight = vpHeight - margin * 2;
  const maxCardWidth = vpWidth - margin * 2;
  const card = el.querySelector('.mdit-card');
  if (card) {
    card.style.maxHeight = `${maxCardHeight}px`;
    card.style.overflowY = 'auto';
    card.style.maxWidth = `${maxCardWidth}px`;
    card.style.width = 'auto';
    card.style.overflowX = 'hidden';
    card.style.wordBreak = 'break-word';
  }

  const rect = anchor?.getBoundingClientRect();
  let top, right;

  if (rect && rect.width > 0 && rect.height > 0 && rect.top < vpHeight && rect.left < vpWidth) {
    // Prefer placing below the anchor
    top = rect.bottom + 8;
    right = vpWidth - rect.right;

    // Check if it would go below viewport
    if (top + maxCardHeight > vpHeight - margin) {
      // Try placing above the anchor instead
      top = Math.max(margin, rect.top - maxCardHeight - 8);
      // If still doesn't fit above either, constrain to bottom of viewport
      if (top + maxCardHeight > vpHeight - margin) {
        top = vpHeight - maxCardHeight - margin;
      }
    }

    // Constrain horizontally — keep card fully within viewport
    right = Math.max(margin, right);
    right = Math.min(right, vpWidth - maxCardWidth - margin);
  } else {
    // Default to bottom-right if no anchor
    top = vpHeight - maxCardHeight - margin;
    right = margin;

    // Ensure within viewport
    top = Math.max(margin, top);
    right = Math.max(margin, right);
    right = Math.min(right, vpWidth - maxCardWidth - margin);
  }

  el.style.top = `${top}px`;
  el.style.right = `${right}px`;
}

function showPromptFixed(filesOrFile) {
  const files = toFileList(filesOrFile);
  // Save pending state so the skip/convert buttons can re-dispatch
  const savedPasteFiles = pendingPasteFiles;
  const savedPasteTarget = pendingPasteTarget;
  const savedDropFiles = pendingDropFiles;
  const savedDropTarget = pendingDropTarget;
  removeOverlay();
  pendingPasteFiles = savedPasteFiles;
  pendingPasteTarget = savedPasteTarget;
  pendingDropFiles = savedDropFiles;
  pendingDropTarget = savedDropTarget;
  const el = buildOverlay(files);
  document.body.appendChild(el);
  applyThemeToOverlay();

  // Use fixed positioning so no overflow:hidden ancestor can clip us
  el.style.cssText = 'position:fixed!important;display:block!important;';

  const margin = 16;
  const vpHeight = window.innerHeight;
  const vpWidth = window.innerWidth;

  // Constrain card size to fit within viewport (with margins)
  const maxCardHeight = vpHeight - margin * 2;
  const maxCardWidth = vpWidth - margin * 2;
  const card = el.querySelector('.mdit-card');
  if (card) {
    card.style.maxHeight = `${maxCardHeight}px`;
    card.style.overflowY = 'auto';
    card.style.maxWidth = `${maxCardWidth}px`;
    card.style.width = 'auto';
    card.style.overflowX = 'hidden';
    card.style.wordBreak = 'break-word';
  }

  // Bottom-right positioning
  let top = vpHeight - maxCardHeight - margin;
  let right = margin;

  // Ensure within viewport
  top = Math.max(margin, top);
  right = Math.max(margin, right);
  right = Math.min(right, vpWidth - maxCardWidth - margin);

  el.style.top = `${top}px`;
  el.style.right = `${right}px`;
}

function buildOverlay(filesOrFile) {
  const files = toFileList(filesOrFile);
  const primary = files[0];
  const displayName = filesDisplayName(files);
  const promptLabel = filesPromptLabel(files);
  const sizeLabel = formatBytes(totalFilesSize(files));
  const loadingLabel = files.length === 1
    ? `Converting ${esc(primary.name)}…`
    : `Converting ${files.length} files…`;

  const el = document.createElement('div');
  el.id = 'mditdown-root';

  el.innerHTML = `
    <div class="mdit-card">
      <div class="mdit-header">

        <div class="mdit-title">
          <strong>LLM Friendly</strong>
          <span class="mdit-fname" title="${esc(displayName)}">${esc(displayName)}</span>
        </div>
      </div>

      <div class="mdit-body mdit-prompt">
        <div class="mdit-prompt-row">
          <div class="mdit-prompt-text">
            <p>Convert <strong>${esc(promptLabel)}</strong> to Markdown?</p>
            <div class="mdit-meta">
              <span>📦 ${sizeLabel}</span>
              <span>🕐 ${new Date().toLocaleTimeString()}</span>
            </div>
          </div>
          <div class="mdit-actions mdit-prompt-actions">
            <button class="mdit-btn mdit-primary mdit-convert" title="Convert to Markdown">✓</button>
            <button class="mdit-btn mdit-secondary mdit-skip" title="Skip">✕</button>
          </div>
        </div>
      </div>

      <div class="mdit-body mdit-loading mdit-hidden">
        <div class="mdit-loading-row">
          <div class="mdit-spinner"></div>
          <span class="mdit-loading-text">${loadingLabel}</span>
          <button type="button" class="mdit-cancel" title="Cancel">✕</button>
        </div>
      </div>

      <div class="mdit-body mdit-result mdit-hidden">
        <div class="mdit-success-row">
          <span>✅ Converted!</span>
          <span class="mdit-stats" id="mdit-stats"></span>
        </div>
        <div class="mdit-zip-list mdit-hidden" id="mdit-zip-list"></div>
        <pre class="mdit-preview" id="mdit-preview"></pre>
        <div class="mdit-actions mdit-result-actions">
          <button class="mdit-btn mdit-primary mdit-copy">📋 Copy</button>
          <button class="mdit-btn mdit-secondary mdit-insert">📎 Insert</button>
          <button class="mdit-btn mdit-secondary mdit-save">💾 Save .md</button>
          <button class="mdit-btn mdit-primary mdit-insert-all mdit-hidden">📎 Insert All</button>
        </div>
      </div>

      <div class="mdit-body mdit-error mdit-hidden">
        <span class="mdit-err-msg"></span>
        <button class="mdit-btn mdit-secondary mdit-retry" style="margin-top:8px">↩ Retry</button>
      </div>
    </div>
  `;

  const card = el.querySelector('.mdit-card');

  // Skip button — insert the original file(s) into the chat, then remove overlay.
  el.querySelector('.mdit-skip').onclick = () => {
    const originals = getPendingOriginalFiles().length
      ? getPendingOriginalFiles()
      : files;
    if (originals.length && interceptFilesEnabled) {
      isRedispatchingPaste = true;
      try {
        attachOriginalFiles(originals);
      } finally {
        isRedispatchingPaste = false;
      }
    }
    clearPendingFiles();
    removeOverlay();
  };

  // Convert button — discard pending interception state, run conversion
  el.querySelector('.mdit-convert').onclick = () => {
    clearPendingFiles();
    runConversion(files, card);
  };

  el.querySelector('.mdit-copy').onclick = () => doCopy(card);
  el.querySelector('.mdit-insert').onclick = () => doInsert(card);
  el.querySelector('.mdit-save').onclick = () => doSave(primary, card);
  el.querySelector('.mdit-cancel').onclick = () => cancelConversion(card, files);
  el.querySelector('.mdit-retry').onclick = () => {
    hide(card.querySelector('.mdit-error'));
    show(card.querySelector('.mdit-prompt'), 'block');
  };

  // Stop clicks inside card from propagating to page
  el.addEventListener('mousedown', e => e.stopPropagation());
  return el;
}

// Helper — show/hide panels using mdit-hidden class so page CSS can't interfere
function show(el, displayValue = 'flex') {
  el.classList.remove('mdit-hidden');
  // Set the display type explicitly via inline style as a second layer of defence
  el.style.display = displayValue;
}
function hide(el) {
  el.classList.add('mdit-hidden');
  el.style.removeProperty('display');
}

/**
 * Build the overlay and start conversion immediately (no prompt).
 * Used when auto-convert is enabled.
 */
function startConversion(filesOrFile) {
  const files = toFileList(filesOrFile);
  // Save pending state (auto-convert callers already cleared it, but
  // this guards against any path that doesn't)
  const savedPasteFiles = pendingPasteFiles;
  const savedPasteTarget = pendingPasteTarget;
  const savedDropFiles = pendingDropFiles;
  const savedDropTarget = pendingDropTarget;
  removeOverlay();
  pendingPasteFiles = savedPasteFiles;
  pendingPasteTarget = savedPasteTarget;
  pendingDropFiles = savedDropFiles;
  pendingDropTarget = savedDropTarget;
  const el = buildOverlay(files);
  document.body.appendChild(el);
  applyThemeToOverlay();
  el.style.cssText = 'position:fixed!important;display:block!important;';

  const margin = 16;
  const vpHeight = window.innerHeight;
  const vpWidth = window.innerWidth;
  const card = el.querySelector('.mdit-card');
  if (card) {
    card.style.maxHeight = `${vpHeight - margin * 2}px`;
    card.style.overflowY = 'auto';
    card.style.maxWidth = `${vpWidth - margin * 2}px`;
  }

  // Position top-right
  el.style.top = `${margin}px`;
  el.style.right = `${margin}px`;

  // Start conversion directly (skips the prompt panel)
  runConversion(files, card);
}

function cancelConversion(card, filesOrFile) {
  if (activeConversion) {
    activeConversion.abort();
    activeConversion = null;
  }

  // Same as Skip: if we intercepted the upload, paste the original file(s)
  // into the chat so the user still gets their attachment.
  const originals = getPendingOriginalFiles().length
    ? getPendingOriginalFiles()
    : toFileList(filesOrFile);
  if (originals.length && interceptFilesEnabled) {
    isRedispatchingPaste = true;
    try {
      attachOriginalFiles(originals);
    } finally {
      isRedispatchingPaste = false;
    }
  }

  clearPendingFiles();
  removeOverlay();
}

function isConversionCancelledError(err) {
  return err?.name === 'AbortError' || /cancelled|canceled/i.test(err?.message || '');
}

async function runConversion(filesOrFile, card) {
  const files = toFileList(filesOrFile);
  const primary = files[0];
  hide(card.querySelector('.mdit-prompt'));
  hide(card.querySelector('.mdit-error'));
  hide(card.querySelector('.mdit-result'));
  show(card.querySelector('.mdit-loading'), 'flex');
  currentZipResult = null;

  if (activeConversion) {
    activeConversion.abort();
  }

  const conversionId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const abortController = new AbortController();
  activeConversion = {
    id: conversionId,
    abort: () => {
      abortController.abort();
      browser.runtime.sendMessage({ type: 'CANCEL_CONVERT', conversionId }).catch(() => {});
    },
  };

  try {
    let result;
    const convertOne = (file) => (
      isFirefox()
        ? convertViaBackground(file, ocrEnabled, {
          signal: abortController.signal,
          conversionId,
        })
        : convertFile(file, {
          enableOCR: ocrEnabled,
          signal: abortController.signal,
        })
    );

    if (files.length === 1) {
      result = await convertOne(primary);
    } else {
      result = await convertFilesBatch(files, {
        convertOne,
        signal: abortController.signal,
      });
    }

    if (abortController.signal.aborted) return;
    if (activeConversion?.id !== conversionId) return;

    if (isZipArchive(result)) {
      // ── Multi-file result (ZIP archive or batch paste/drop): sub-file selector ──
      currentZipResult = result;
      const successCount = result.subFiles.filter(f => f.success !== false).length;

      // Set initial content to the first successful sub-file
      const firstValid = result.subFiles.find(f => f.success !== false) || result.subFiles[0];
      convertedContent = firstValid?.markdown || result.markdown;
      convertedFileName = firstValid?.fileName ||
        (result.archiveName || primary.name).replace(/\.zip$/i, '') + '.md';

      hide(card.querySelector('.mdit-loading'));
      show(card.querySelector('.mdit-result'), 'block');

      // Stats: archive-level summary
      card.querySelector('#mdit-stats').textContent =
        `📦 ${result.subFiles.length} files (${successCount} converted) · ` +
        `${result.wordCount.toLocaleString()} words`;

      // Build a clickable file list
      buildZipFileList(result, card);
      show(card.querySelector('#mdit-zip-list'), 'block');

      // Show Insert All button and wire it up for multi-file archives
      const insertAllBtn = card.querySelector('.mdit-insert-all');
      if (insertAllBtn) {
        show(insertAllBtn, 'inline-flex');
        insertAllBtn.onclick = () => doInsertAll(result, card);
      }

      // Show preview for the first file
      const preview = (firstValid?.markdown || '').substring(0, 400);
      card.querySelector('#mdit-preview').textContent =
        preview + ((firstValid?.markdown || '').length > 400 ? '…' : '');

      // Save archive to history
      try {
        await sendMessageWithRetry({
          type: 'SAVE_CONVERTED',
          fileName: convertedFileName,
          sourceFileName: files.length === 1 ? primary.name : `${files.length} files`,
          markdown: result.markdown,
          sourceUrl: location.href,
          isArchive: true,
          subFiles: result.subFiles.map(sf => ({
            fileName: sf.fileName,
            originalName: sf.originalName,
            markdown: sf.markdown,
            wordCount: sf.wordCount,
            charCount: sf.charCount,
            success: sf.success,
            error: sf.error,
          })),
        });
      } catch (err) {
        console.error('[LLM Friendly] Failed to save multi-file conversion to history:', err);
      }
    } else {
      // ── Single-file result ──
      const md = result;
      convertedContent = md;
      convertedFileName = primary.name.replace(/\.[^.]+$/, '') + '.md';

      // Hide zip list if visible
      const list = card.querySelector('#mdit-zip-list');
      if (list) hide(list);
      const insertAllBtn = card.querySelector('.mdit-insert-all');
      if (insertAllBtn) hide(insertAllBtn);

      hide(card.querySelector('.mdit-loading'));
      show(card.querySelector('.mdit-result'), 'block');

      const words = md.trim().split(/\s+/).length;
      card.querySelector('#mdit-stats').textContent =
        `${words.toLocaleString()} words · ${md.length.toLocaleString()} chars`;

      const preview = md.substring(0, 400) + (md.length > 400 ? '…' : '');
      card.querySelector('#mdit-preview').textContent = preview;

      try {
        await sendMessageWithRetry({
          type: 'SAVE_CONVERTED',
          fileName: primary.name.replace(/\.[^.]+$/, '') + '.md',
          sourceFileName: primary.name,
          markdown: md,
          sourceUrl: location.href,
        });
      } catch (err) {
        console.error('[LLM Friendly] Failed to save to history:', err);
      }
    }

    // Auto-hide overlay after 10 seconds
    const root = card.closest('#mditdown-root');
    if (root) {
      root.dataset.hideTimer = setTimeout(() => removeOverlay(), 10000);
    }
  } catch (err) {
    if (isConversionCancelledError(err) || abortController.signal.aborted) {
      // UI already updated by cancelConversion, or quiet cancel
      hide(card.querySelector('.mdit-loading'));
      const prompt = card.querySelector('.mdit-prompt');
      if (prompt) show(prompt, 'block');
      return;
    }
    hide(card.querySelector('.mdit-loading'));
    const errEl = card.querySelector('.mdit-error');
    show(errEl, 'flex');
    errEl.querySelector('.mdit-err-msg').textContent = `❌ ${err.message || 'Conversion failed'}`;
  } finally {
    if (activeConversion?.id === conversionId) {
      activeConversion = null;
    }
  }
}

/**
 * Build a clickable list view of zip sub-files inside the overlay.
 */
function buildZipFileList(result, card) {
  const container = card.querySelector('#mdit-zip-list');
  container.innerHTML = '';

  result.subFiles.forEach((sf, i) => {
    const item = document.createElement('div');
    item.className = 'mdit-zip-item';
    item.dataset.idx = i;
    item.innerHTML = `
      <span class="mdit-zip-fname">📄 ${esc(sf.fileName)}</span>
      <span class="mdit-zip-wc">${sf.wordCount?.toLocaleString() ?? '?'} words</span>
    `;

    item.addEventListener('click', () => {
      // Update converted content
      convertedContent = sf.markdown;
      convertedFileName = sf.fileName;

      // Update preview
      const prev = sf.markdown.substring(0, 400);
      card.querySelector('#mdit-preview').textContent =
        prev + (sf.markdown.length > 400 ? '…' : '');

      // Highlight active row
      container.querySelectorAll('.mdit-zip-item').forEach(el => el.classList.remove('active'));
      item.classList.add('active');
    });

    container.appendChild(item);
  });

  // Highlight the first item by default
  const first = container.querySelector('.mdit-zip-item');
  if (first) first.classList.add('active');
}

function doCopy(card) {
  if (!convertedContent) return;
  navigator.clipboard.writeText(convertedContent).then(() => {
    flashBtn(card.querySelector('.mdit-copy'), '✅ Copied!', '📋 Copy');
  });
}

/**
 * Attach the converted markdown as a .md file by finding the page's
 * file input element and programmatically setting the file on it.
 * This works where synthetic ClipboardEvent paste fails (claude.ai
 * and other sites that check event.isTrusted).
 */
function attachMdAsFile(content, fileName) {
  if (!isFirefox()) {
    return Promise.resolve(attachMdAsFileInContentScript(content, fileName));
  }

  return (async () => {
    const selector = getChatInputSelector();
    if (await insertInMainWorld({ content, fileName, selector })) return true;
    return attachMdAsFileWrapped(content, fileName);
  })();
}

/**
 * Insert the original file(s) into the chat input via paste (same mechanism as
 * attachMdAsFile / the Insert button after conversion).  Only uses the paste
 * strategy — setting .files on a visible file input would trigger the host
 * site's own change handler and cause "already uploaded" errors (ChatGPT).
 */
function attachOriginalFiles(filesOrFile) {
  const files = toFileList(filesOrFile);
  if (files.length === 0) return false;

  if (isFirefox()) {
    attachOriginalFilesInPage(files).then(ok => {
      if (ok) {
        console.log('[LLM Friendly] Original file(s) attached via paste:', files.map(f => f.name).join(', '));
      } else {
        console.warn('[LLM Friendly] attachOriginalFiles: could not attach', files.map(f => f.name).join(', '));
      }
    }).catch(err => {
      console.warn('[LLM Friendly] attachOriginalFiles failed:', err);
    });
    return true;
  }

  const ok = pasteFilesOntoChatInput(files);
  if (ok) {
    console.log('[LLM Friendly] Original file(s) attached via paste:', files.map(f => f.name).join(', '));
  } else {
    console.warn('[LLM Friendly] attachOriginalFiles: no chat input found');
  }
  return ok;
}

function attachOriginalFile(file) {
  return attachOriginalFiles(file);
}

async function attachOriginalFilesInPage(files) {
  if (files.length === 1) {
    return attachOriginalFileInPage(files[0]);
  }

  const payloads = [];
  for (const file of files) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    payloads.push({
      content: btoa(binary),
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
    });
  }

  if (await insertInMainWorld({
    mode: 'multi-blob',
    files: payloads,
    selector: getChatInputSelector(),
  })) {
    return true;
  }

  // Fallback: paste one-by-one via wrapped constructors
  for (const file of files) {
    const ok = await attachOriginalFileInPage(file);
    if (!ok) return false;
  }
  return true;
}

function doInsert(card) {
  if (!convertedContent || !convertedFileName) {
    console.warn('[LLM Friendly] Insert skipped: no converted content');
    flashBtn(card.querySelector('.mdit-insert'), '❌ No content', '📎 Insert');
    return;
  }

  attachMdAsFile(convertedContent, convertedFileName).then(ok => {
    if (!ok) {
      fallbackToClipboard(card);
    } else {
      flashBtn(card.querySelector('.mdit-insert'), '✅ Attached!', '📎 Insert');
    }
  }).catch(err => {
    console.error('[LLM Friendly] Insert failed:', err);
    fallbackToClipboard(card);
  });
}

function fallbackToClipboard(card) {
  navigator.clipboard.writeText(convertedContent).then(() => {
    flashBtn(card.querySelector('.mdit-insert'), '📋 Copied!', '📎 Insert');
  });
}

/**
 * Insert all sub-files from a ZIP archive by uploading each .md file
 * separately. Uses a single paste event with all files in the DataTransfer
 * so the chat site receives them as individual uploads.
 */
function doInsertAll(zipResult, card) {
  const subFiles = zipResult.subFiles.filter(sf => sf.success !== false);
  if (subFiles.length === 0) return;

  if (isFirefox()) {
    insertInMainWorld({
      mode: 'multi',
      files: subFiles.map(sf => ({ fileName: sf.fileName, markdown: sf.markdown })),
      selector: getChatInputSelector(),
    }).then(ok => {
      if (ok) {
        flashBtn(card.querySelector('.mdit-insert-all'), `✅ ${subFiles.length} files attached!`, '📎 Insert All');
      } else {
        const combined = subFiles.map(sf => sf.markdown).join('\n\n---\n\n');
        navigator.clipboard.writeText(combined).then(() => {
          flashBtn(card.querySelector('.mdit-insert-all'), '📋 Copied!', '📎 Insert All');
        });
      }
    });
    return;
  }

  const files = subFiles.map(sf =>
    new File([sf.markdown], sf.fileName, { type: 'text/markdown' })
  );

  if (pasteFilesOntoChatInput(files)) {
    flashBtn(card.querySelector('.mdit-insert-all'), `✅ ${files.length} files attached!`, '📎 Insert All');
    return;
  }

  const combined = subFiles.map(sf => sf.markdown).join('\n\n---\n\n');
  navigator.clipboard.writeText(combined).then(() => {
    flashBtn(card.querySelector('.mdit-insert-all'), '📋 Copied!', '📎 Insert All');
  });
}

async function doSave(file, card) {
  if (!convertedContent) {
    console.warn('[LLM Friendly] Save skipped: no converted content');
    flashBtn(card.querySelector('.mdit-save'), '❌ No content', '💾 Save .md');
    return;
  }

  const mdName = convertedFileName || file.name.replace(/\.[^.]+$/, '') + '.md';
  const saveBtn = card.querySelector('.mdit-save');

  try {
    // Firefox: download directly from the content script. The MV2 event
    // page can miss sendResponse, and data URLs are unreliable for large files.
    if (isFirefox()) {
      saveMarkdownDownload(convertedContent, mdName);
      flashBtn(saveBtn, '✅ Saved!', '💾 Save .md');
      return;
    }

    const res = await sendMessageWithRetry({
      type: 'DOWNLOAD_FILE',
      content: convertedContent,
      fileName: mdName,
    });
    if (res?.success) {
      flashBtn(saveBtn, '✅ Saved!', '💾 Save .md');
      return;
    }
    throw new Error(res?.error || 'Download failed');
  } catch (err) {
    if (err.message?.includes('Extension context invalidated') || err.message?.includes('context invalidated')) {
      showContextError(card);
      return;
    }
    console.error('[LLM Friendly] Save failed:', err);
    try {
      saveMarkdownDownload(convertedContent, mdName);
      flashBtn(saveBtn, '✅ Saved!', '💾 Save .md');
    } catch {
      flashBtn(saveBtn, '❌ Failed', '💾 Save .md');
    }
  }
}

function flashBtn(btn, tempText, origText) {
  if (!btn) return;
  btn.textContent = tempText;
  setTimeout(() => { btn.textContent = origText; }, 2000);
}

function showContextError(card) {
  const errEl = card.querySelector('.mdit-error');
  if (!errEl) return;

  hide(card.querySelector('.mdit-result'));
  show(errEl, 'flex');

  const msg = errEl.querySelector('.mdit-err-msg');
  msg.innerHTML = `
    ⚠️ Extension was reloaded.<br>
    <small style="font-size:11px;opacity:0.8;">Please refresh this page or copy the markdown above.</small>
  `;
}

function removeOverlay() {
  const root = document.getElementById('mditdown-root');
  if (root) {
    if (root.dataset.hideTimer) {
      clearTimeout(Number(root.dataset.hideTimer));
      delete root.dataset.hideTimer;
    }
    root.remove();
  }
  convertedContent = null;
  convertedFileName = null;
  currentZipResult = null;
  clearPendingFiles();
}

// ── Helpers ────────────────────────────────────────────────────────

/**
 * Send a message to the background service worker with automatic retry
 * on service worker restart / context invalidation.
 */
async function sendMessageWithRetry(message, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await browser.runtime.sendMessage(message);
    } catch (err) {
      lastError = err;
      const msg = err.message || '';
      // Only retry on transient service-worker-related failures
      if (
        msg.includes('Extension context invalidated') ||
        msg.includes('context invalidated') ||
        msg.includes('Could not establish connection') ||
        msg.includes('Receiving end does not exist')
      ) {
        console.warn(`[LLM Friendly] sendMessage attempt ${attempt}/${maxAttempts} failed (SW restart):`, msg);
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 500 * attempt));
          continue;
        }
      }
      // Non-retryable or last attempt — throw
      throw err;
    }
  }
  throw lastError;
}

/**
 * Keep a persistent port open to the service worker so Chrome won't
 * terminate it during idle periods. Automatically reconnects when
 * the SW restarts.
 */
function keepSwAlive() {
  let reconnectTimer = null;

  function connect() {
    try {
      const port = browser.runtime.connect({ name: 'cs-keepalive' });
      port.onDisconnect.addListener(() => {
        // SW terminated or restarted — reconnect after a short delay
        reconnectTimer = setTimeout(connect, 500);
      });
    } catch {
      // Extension context not ready yet — retry shortly
      reconnectTimer = setTimeout(connect, 1000);
    }
  }

  connect();
}

function esc(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const FILE_LABELS = {
  pdf: 'PDF Document', docx: 'Word Document', doc: 'Word Document',
  xlsx: 'Excel Spreadsheet', xls: 'Excel Spreadsheet', csv: 'CSV File',
  pptx: 'PowerPoint', ppt: 'PowerPoint', html: 'HTML File', htm: 'HTML File',
  txt: 'Text File', json: 'JSON File',
};

function fileLabel(name) {
  const ext = name.toLowerCase().split('.').pop();
  return FILE_LABELS[ext] || ext.toUpperCase() + ' File';
}

async function getSettings() {
  // Use sendMessageWithRetry instead of callback pattern — the callback form
  // silently hangs in MV3 if the service worker needs to start up.
  try {
    return await sendMessageWithRetry({ type: 'GET_SETTINGS' });
  } catch {
    console.warn('[LLM Friendly] Failed to get settings from SW, using defaults');
    return {};
  }
}

// Handle INSERT_TEXT messages from the popup
browser.runtime.onMessage.addListener((message) => {
  if (message.type === 'INSERT_TEXT' && message.text) {
    if (message.fileName) {
      attachMdAsFile(message.text, message.fileName).then(ok => {
        if (!ok) navigator.clipboard.writeText(message.text);
      });
    } else {
      // Backward-compatible: insert text directly
      const hostname = location.hostname;
      const selector = SITE_INPUT_SELECTORS[hostname] || '[contenteditable="true"], textarea';
      const input = document.querySelector(selector);
      if (!input) {
        navigator.clipboard.writeText(message.text);
        return;
      }
      if (input.tagName === 'TEXTAREA') {
        const s = input.selectionStart || input.value.length;
        input.value = input.value.slice(0, s) + message.text + input.value.slice(input.selectionEnd || s);
        input.selectionStart = input.selectionEnd = s + message.text.length;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        input.focus();
        document.execCommand('insertText', false, message.text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }
});

init();