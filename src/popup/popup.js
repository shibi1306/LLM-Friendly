import '../polyfill.js';
import { convertFile, convertFilesBatch, isSupported, formatBytes, isZipArchive } from '../converters/index.js';
import { isFirefox } from '../platform.js';
import { convertViaBackground } from '../utils/firefox-convert.js';
import './popup.css';

let currentMd = null;
let currentFileName = null;
let currentZipResult = null;
/** @type {{ id: string, abort: () => void } | null} */
let activeConversion = null;

// ── Retry helper ────────────────────────────────────────────────────────

async function sendMessageWithRetry(message, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await browser.runtime.sendMessage(message);
    } catch (err) {
      lastError = err;
      const msg = err.message || '';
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
      throw err;
    }
  }
  throw lastError;
}

// ── Theme ──────────────────────────────────────────────────────────────────

function resolveTheme(themeSetting) {
  if (themeSetting === 'light') return 'light';
  if (themeSetting === 'dark') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(themeSetting) {
  const resolved = resolveTheme(themeSetting);
  document.documentElement.dataset.theme = resolved;
}

function setupThemeListener() {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    // Fetch latest settings every time — the popup may be open a while
    sendMessageWithRetry({ type: 'GET_SETTINGS' }).then(s => {
      applyTheme(s.theme || 'system');
    }).catch(() => {});
  });
}

// ── Init ──────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  // Fetch settings and apply theme before rendering
  try {
    const settings = await sendMessageWithRetry({ type: 'GET_SETTINGS' });
    applyTheme(settings.theme || 'system');
    setupThemeListener();
  } catch {
    applyTheme('system');
  }

  setupDropZone();
  setupFileInput();
  renderHistory();

  document.getElementById('optionsBtn').onclick = () => {
    browser.runtime.openOptionsPage();
  };

  document.getElementById('clearAllBtn').onclick = async () => {
    if (confirm('Clear all conversion history?')) {
      await sendMessageWithRetry({ type: 'CLEAR_HISTORY' });
      renderHistory();
    }
  };

  document.getElementById('qCopyBtn').onclick = () => copyMd();
  document.getElementById('qSaveBtn').onclick = () => saveMd();
  document.getElementById('qInsertBtn').onclick = () => insertMd();
  document.getElementById('qInsertAllBtn').onclick = () => insertAllMd();
  document.getElementById('convCancelBtn').onclick = () => cancelActiveConversion();
});

// ── Drop zone ────────────────────────────────────────────────────────

function setupDropZone() {
  const zone = document.getElementById('dropZone');

  zone.addEventListener('dragover', e => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });

  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));

  zone.addEventListener('drop', e => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    const files = Array.from(e.dataTransfer?.files || []).filter(f => isSupported(f.name));
    if (files.length) handleFiles(files);
  });
}

function setupFileInput() {
  document.getElementById('fileInput').addEventListener('change', e => {
    const files = Array.from(e.target.files || []).filter(f => isSupported(f.name));
    if (files.length) handleFiles(files);
    e.target.value = '';
  });
}

// ── File conversion ──────────────────────────────────────────────────

function isConversionCancelledError(err) {
  return err?.name === 'AbortError' || /cancelled|canceled/i.test(err?.message || '');
}

function resetProgressUi() {
  document.getElementById('convProgress').style.display = 'none';
  document.getElementById('dropZone').style.display = 'block';
}

function cancelActiveConversion() {
  if (!activeConversion) return;
  activeConversion.abort();
  activeConversion = null;
  resetProgressUi();
}

async function handleFile(file) {
  return handleFiles([file]);
}

async function handleFiles(filesInput) {
  const files = (Array.isArray(filesInput) ? filesInput : [filesInput])
    .filter(f => f && isSupported(f.name));
  if (files.length === 0) {
    alert('Unsupported file type');
    return;
  }

  const unsupported = (Array.isArray(filesInput) ? filesInput : [filesInput])
    .filter(f => f && !isSupported(f.name));
  if (unsupported.length && files.length === 0) {
    alert(`Unsupported file type: .${unsupported[0].name.split('.').pop()}`);
    return;
  }

  // Fetch the OCR setting before converting
  let ocrEnabled = true;
  try {
    const s = await sendMessageWithRetry({ type: 'GET_SETTINGS' });
    ocrEnabled = s.ocrEnabled !== false;
  } catch { /* use default */ }

  const primary = files[0];
  currentMd = null;
  currentFileName = files.length === 1
    ? primary.name.replace(/\.[^.]+$/, '') + '.md'
    : `${files.length}-files.md`;
  currentZipResult = null;

  // Hide zip file list until we know this is a multi-file result
  document.getElementById('zipFileList').style.display = 'none';

  document.getElementById('dropZone').style.display = 'none';
  document.getElementById('convResult').style.display = 'none';
  document.getElementById('convProgress').style.display = 'flex';
  document.getElementById('convFileName').textContent = files.length === 1
    ? `Converting ${primary.name}…`
    : `Converting ${files.length} files…`;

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

    const result = files.length === 1
      ? await convertOne(primary)
      : await convertFilesBatch(files, {
        convertOne,
        signal: abortController.signal,
      });

    if (abortController.signal.aborted || activeConversion?.id !== conversionId) {
      return;
    }

    if (isZipArchive(result)) {
      // ── Multi-file result (ZIP or batch) ──
      currentZipResult = result;
      currentMd = result.markdown;
      currentFileName = (result.archiveName || `${files.length}-files`).replace(/\.zip$/i, '') + '.md';

      document.getElementById('convProgress').style.display = 'none';
      document.getElementById('convResult').style.display = 'block';
      document.getElementById('resultFile').textContent =
        `📦 ${result.subFiles.length} files extracted`;

      // Build a clickable file list
      buildZipFileList(result);
      document.getElementById('zipFileList').style.display = 'block';

      // Select the first sub-file by default
      selectZipSubFile(0);

      // Show Insert All button for multi-file archives
      document.getElementById('qInsertAllBtn').style.display = 'inline-flex';

      // Save archive to history
      sendMessageWithRetry({
        type: 'SAVE_CONVERTED',
        fileName: currentFileName,
        sourceFileName: files.length === 1 ? primary.name : `${files.length} files`,
        markdown: result.markdown,
        sourceUrl: 'popup',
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
      }).then(() => renderHistory()).catch(() => {});
    } else {
      // ── Single-file result ──
      currentMd = result;
      currentZipResult = null; // clear any previous archive

      document.getElementById('convProgress').style.display = 'none';
      document.getElementById('convResult').style.display = 'block';
      document.getElementById('resultFile').textContent = currentFileName;
      document.getElementById('qInsertAllBtn').style.display = 'none';

      // Save to history (best-effort)
      sendMessageWithRetry({
        type: 'SAVE_CONVERTED',
        fileName: currentFileName,
        sourceFileName: primary.name,
        markdown: result,
        sourceUrl: 'popup',
      }).then(() => renderHistory()).catch(() => {});
    }

    renderHistory();
  } catch (err) {
    if (isConversionCancelledError(err) || abortController.signal.aborted) {
      resetProgressUi();
      return;
    }
    document.getElementById('convProgress').style.display = 'none';
    document.getElementById('dropZone').style.display = 'block';
    alert(`Conversion failed: ${err.message}`);
  } finally {
    if (activeConversion?.id === conversionId) {
      activeConversion = null;
    }
  }
}

// ── Zip sub-file list ─────────────────────────────────────────────

/**
 * Build a clickable list view of zip sub-files.
 */
function buildZipFileList(result) {
  const container = document.getElementById('zipFileList');
  container.innerHTML = '';

  result.subFiles.forEach((sf, i) => {
    const item = document.createElement('div');
    item.className = 'zip-file-item';
    item.dataset.idx = i;
    item.innerHTML = `
      <span class="zip-file-name">📄 ${esc(sf.fileName)}</span>
      <span class="zip-file-words">${sf.wordCount?.toLocaleString() ?? '?'} words</span>
    `;

    item.addEventListener('click', () => selectZipSubFile(i, item));
    container.appendChild(item);
  });
}

/**
 * Select a zip sub-file by index, highlight the row, and update
 * currentMd/currentFileName for the action buttons.
 */
function selectZipSubFile(idx, item) {
  if (!currentZipResult) return;
  const subFile = currentZipResult.subFiles[idx];
  if (!subFile) return;

  currentMd = subFile.markdown;
  currentFileName = subFile.fileName;
  document.getElementById('resultFile').textContent =
    `📄 ${subFile.fileName}`;

  // Highlight the active row
  const container = document.getElementById('zipFileList');
  container.querySelectorAll('.zip-file-item').forEach(el => el.classList.remove('active'));
  if (item) {
    item.classList.add('active');
  } else {
    // Called without a specific item element (e.g. initial selection) — find by index
    const target = container.querySelector(`.zip-file-item[data-idx="${idx}"]`);
    if (target) target.classList.add('active');
  }
}

// ── Quick action buttons ──────────────────────────────────────────────

function copyMd() {
  if (!currentMd) return;
  navigator.clipboard.writeText(currentMd).then(() => {
    flash('qCopyBtn', '✅ Copied!', '📋 Copy');
  });
}

async function saveMd() {
  if (!currentMd || !currentFileName) return;
  try {
    await sendMessageWithRetry({
      type: 'DOWNLOAD_FILE',
      content: currentMd,
      fileName: currentFileName,
    });
    flash('qSaveBtn', '✅ Saved!', '💾 Save .md');
  } catch (err) {
    console.error('[LLM Friendly] Save failed:', err);
    flash('qSaveBtn', '❌ Failed', '💾 Save .md');
  }
}

async function insertMd() {
  if (!currentMd || !currentFileName) return;
  // Get the active tab and send a message to insert
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await browser.tabs.sendMessage(tab.id, { type: 'INSERT_TEXT', text: currentMd, fileName: currentFileName });
    }
    flash('qInsertBtn', '✅ Sent!', '📎 Insert');
  } catch (err) {
    // Content script may not be loaded on the current tab
    // Fall back to clipboard
    try {
      await navigator.clipboard.writeText(currentMd);
      flash('qInsertBtn', '📋 Copied!', '📎 Insert');
    } catch {
      flash('qInsertBtn', '❌ Failed', '📎 Insert');
    }
  }
}

/**
 * Insert all sub-files from a ZIP archive by sending each .md file
 * separately to the active tab's content script.
 */
async function insertAllMd() {
  if (!currentZipResult) return;
  const files = currentZipResult.subFiles.filter(sf => sf.success !== false);
  if (files.length === 0) return;

  let tab;
  try {
    [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  } catch {
    tab = null;
  }

  if (!tab?.id) {
    // Fallback: copy combined text to clipboard
    const combined = files.map(sf => sf.markdown).join('\n\n---\n\n');
    try {
      await navigator.clipboard.writeText(combined);
      flash('qInsertAllBtn', '📋 Copied!', '📎 Insert All');
    } catch {
      flash('qInsertAllBtn', '❌ Failed', '📎 Insert All');
    }
    return;
  }

  // Send each file as a separate INSERT_TEXT message with a small delay
  // between them so the site can process each upload independently.
  let successCount = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      await browser.tabs.sendMessage(tab.id, {
        type: 'INSERT_TEXT',
        text: files[i].markdown,
        fileName: files[i].fileName,
      });
      successCount++;
      if (i < files.length - 1) {
        // Small delay between inserts to give the site time to process each file
        await new Promise(r => setTimeout(r, 300));
      }
    } catch {
      // Continue trying the remaining files
    }
  }

  if (successCount > 0) {
    flash('qInsertAllBtn', `✅ ${successCount}/${files.length} files attached!`, '📎 Insert All');
  } else {
    // All failed — try clipboard fallback
    try {
      const combined = files.map(sf => sf.markdown).join('\n\n---\n\n');
      await navigator.clipboard.writeText(combined);
      flash('qInsertAllBtn', '📋 Copied!', '📎 Insert All');
    } catch {
      flash('qInsertAllBtn', '❌ Failed', '📎 Insert All');
    }
  }
}

/**
 * Insert all sub-files from a history archive item by sending each .md file
 * separately to the active tab's content script.
 */
async function insertAllArchiveMd(subFiles) {
  const files = subFiles.filter(sf => sf.success !== false);
  if (files.length === 0) return;

  let tab;
  try {
    [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  } catch {
    tab = null;
  }

  if (!tab?.id) {
    // Fallback: copy combined text to clipboard
    const combined = files.map(sf => sf.markdown).join('\n\n---\n\n');
    try {
      await navigator.clipboard.writeText(combined);
    } catch {}
    return;
  }

  let successCount = 0;
  for (let i = 0; i < files.length; i++) {
    try {
      await browser.tabs.sendMessage(tab.id, {
        type: 'INSERT_TEXT',
        text: files[i].markdown,
        fileName: files[i].fileName,
      });
      successCount++;
      if (i < files.length - 1) {
        await new Promise(r => setTimeout(r, 300));
      }
    } catch {
      // Continue trying remaining files
    }
  }

  if (successCount === 0) {
    try {
      const combined = files.map(sf => sf.markdown).join('\n\n---\n\n');
      await navigator.clipboard.writeText(combined);
    } catch {}
  }
}

// ── History rendering ──────────────────────────────────────────────────

async function renderHistory() {
  let history;
  try {
    history = await sendMessageWithRetry({ type: 'GET_HISTORY' }) || [];
  } catch {
    history = [];
  }

  const list = document.getElementById('historyList');
  const empty = document.getElementById('emptyState');

  // Remove old items (keep empty state)
  list.querySelectorAll('.hist-item').forEach(el => el.remove());

  if (history.length === 0) {
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';

  for (const item of history) {
    const el = buildHistItem(item);
    list.appendChild(el);
  }
}

function buildHistItem(item) {
  const el = document.createElement('div');
  el.className = 'hist-item';

  const date = new Date(item.timestamp);
  const dateStr = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const timeStr = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const domain = tryDomain(item.sourceUrl);

  if (item.isArchive && Array.isArray(item.subFiles) && item.subFiles.length > 0) {
    // ── Archive history item (zip with sub-files) ──
    const successCount = item.subFiles.filter(f => f.success !== false).length;
    const failCount = item.subFiles.length - successCount;

    el.innerHTML = `
      <div class="hist-top">
        <span class="hist-name" title="${esc(item.fileName)}">📦 ${esc(item.fileName)}</span>
        <button class="del-btn" title="Delete">✕</button>
      </div>
      <div class="hist-meta">
        <span>🌐 ${esc(domain)}</span>
        <span>📅 ${dateStr} ${timeStr}</span>
        <span>📄 ${item.subFiles.length} files${failCount > 0 ? ` (${failCount} failed)` : ''}</span>
        <span>📝 ${item.wordCount?.toLocaleString() ?? '?'} words</span>
      </div>
      <button class="hist-archive-toggle">📂 Show files ▾</button>
      <button class="btn btn-xs btn-primary hist-insert-all-archive" style="margin-top:4px">📎 Insert All</button>
      <div class="hist-archive-files" id="arch-files-${item.id}">
        ${item.subFiles.map((sf, idx) => `
          <div class="hist-archive-file">
            <span class="hist-archive-fname" title="${esc(sf.originalName || sf.fileName)}">
              ${sf.success ? '' : '⚠️ '}${esc(sf.fileName)}
            </span>
            <span class="hist-archive-actions">
              <button class="btn btn-xs btn-primary arch-copy" data-idx="${idx}">📋</button>
              <button class="btn btn-xs btn-secondary arch-save" data-idx="${idx}">💾</button>
              <button class="btn btn-xs btn-secondary arch-insert" data-idx="${idx}">📎</button>
            </span>
          </div>
        `).join('')}
      </div>
    `;

    // Delete button
    el.querySelector('.del-btn').onclick = async () => {
      try {
        await sendMessageWithRetry({ type: 'DELETE_HISTORY_ITEM', id: item.id });
      } catch {}
      el.remove();
      const remaining = document.querySelectorAll('.hist-item').length;
      if (remaining === 0) {
        document.getElementById('emptyState').style.display = 'block';
      }
    };

    // Archive toggle
    const toggle = el.querySelector('.hist-archive-toggle');
    const filesContainer = el.querySelector('.hist-archive-files');
    let open = false;
    toggle.onclick = () => {
      open = !open;
      filesContainer.classList.toggle('open', open);
      toggle.textContent = open ? '📂 Hide files ▴' : '📂 Show files ▾';
    };

    // Insert All button for archive history item
    const insertAllBtn = el.querySelector('.hist-insert-all-archive');
    if (insertAllBtn) {
      insertAllBtn.onclick = async (e) => {
        e.stopPropagation();
        await insertAllArchiveMd(item.subFiles);
        // Brief flash feedback (no dedicated flash target, so update text briefly)
        const orig = insertAllBtn.textContent;
        insertAllBtn.textContent = `✅ ${item.subFiles.filter(sf => sf.success !== false).length} attached!`;
        setTimeout(() => { insertAllBtn.textContent = orig; }, 2000);
      };
    }

    // Per-file action buttons
    item.subFiles.forEach((sf, idx) => {
      const copyBtn = el.querySelector(`.arch-copy[data-idx="${idx}"]`);
      const saveBtn = el.querySelector(`.arch-save[data-idx="${idx}"]`);
      const insertBtn = el.querySelector(`.arch-insert[data-idx="${idx}"]`);

      if (copyBtn) {
        copyBtn.onclick = async (e) => {
          e.stopPropagation();
          await navigator.clipboard.writeText(sf.markdown);
          flash2(copyBtn, '✅', '📋');
        };
      }

      if (saveBtn) {
        saveBtn.onclick = async (e) => {
          e.stopPropagation();
          try {
            await sendMessageWithRetry({
              type: 'DOWNLOAD_FILE',
              content: sf.markdown,
              fileName: sf.fileName,
            });
            flash2(saveBtn, '✅', '💾');
          } catch {
            flash2(saveBtn, '❌', '💾');
          }
        };
      }

      if (insertBtn) {
        insertBtn.onclick = async (e) => {
          e.stopPropagation();
          try {
            const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
            if (tab?.id) {
              await browser.tabs.sendMessage(tab.id, {
                type: 'INSERT_TEXT',
                text: sf.markdown,
                fileName: sf.fileName,
              });
              flash2(insertBtn, '✅', '📎');
            }
          } catch {
            try {
              await navigator.clipboard.writeText(sf.markdown);
              flash2(insertBtn, '📋', '📎');
            } catch {
              flash2(insertBtn, '❌', '📎');
            }
          }
        };
      }
    });

  } else {
    // ── Regular (single-file) history item ──
    el.innerHTML = `
      <div class="hist-top">
        <span class="hist-name" title="${esc(item.fileName)}">${esc(item.fileName)}</span>
        <button class="del-btn" title="Delete">✕</button>
      </div>
      <div class="hist-meta">
        <span>🌐 ${esc(domain)}</span>
        <span>📅 ${dateStr} ${timeStr}</span>
        <span>📝 ${item.wordCount?.toLocaleString() ?? '?'} words</span>
      </div>
      <div class="hist-actions">
        <button class="btn btn-xs btn-primary hist-copy">📋 Copy</button>
        <button class="btn btn-xs btn-secondary hist-save">💾 Save</button>
        <button class="btn btn-xs btn-secondary hist-insert">📎 Insert</button>
      </div>
    `;

    el.querySelector('.del-btn').onclick = async () => {
      try {
        await sendMessageWithRetry({ type: 'DELETE_HISTORY_ITEM', id: item.id });
      } catch {}
      el.remove();
      const remaining = document.querySelectorAll('.hist-item').length;
      if (remaining === 0) {
        document.getElementById('emptyState').style.display = 'block';
      }
    };

    el.querySelector('.hist-copy').onclick = async () => {
      await navigator.clipboard.writeText(item.markdown);
      flash2(el.querySelector('.hist-copy'), '✅ Copied!', '📋 Copy');
    };

    el.querySelector('.hist-save').onclick = async () => {
      try {
        await sendMessageWithRetry({
          type: 'DOWNLOAD_FILE',
          content: item.markdown,
          fileName: item.fileName,
        });
        flash2(el.querySelector('.hist-save'), '✅ Saved!', '💾 Save');
      } catch {
        flash2(el.querySelector('.hist-save'), '❌ Failed', '💾 Save');
      }
    };

    el.querySelector('.hist-insert').onclick = async () => {
      try {
        const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) {
          await browser.tabs.sendMessage(tab.id, {
            type: 'INSERT_TEXT',
            text: item.markdown,
            fileName: item.fileName,
          });
          flash2(el.querySelector('.hist-insert'), '✅ Sent!', '📎 Insert');
        }
      } catch {
        try {
          await navigator.clipboard.writeText(item.markdown);
          flash2(el.querySelector('.hist-insert'), '📋 Copied!', '📎 Insert');
        } catch {
          flash2(el.querySelector('.hist-insert'), '❌ Failed', '📎 Insert');
        }
      }
    };
  }

  return el;
}

// ── Helpers ───────────────────────────────────────────────────────────

function flash(id, temp, orig) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.textContent = temp;
  setTimeout(() => { btn.textContent = orig; }, 2000);
}

function flash2(btn, temp, orig) {
  btn.textContent = temp;
  setTimeout(() => { btn.textContent = orig; }, 2000);
}

function tryDomain(url) {
  try { return new URL(url).hostname.replace('www.', ''); } catch { return url || 'popup'; }
}

function esc(str = '') {
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
