import '../polyfill.js';
import './options.css';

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

const SITES = [
  { key: 'chatgpt',     label: 'ChatGPT' },
  { key: 'claude',      label: 'Claude' },
  { key: 'copilot',     label: 'Copilot' },
  { key: 'poe',         label: 'Poe' },
  { key: 'deepseek',    label: 'DeepSeek' },
  { key: 'grok',        label: 'Grok' },
  { key: 'perplexity',  label: 'Perplexity' },
];

let settings = {};

// ── Theme ──────────────────────────────────────────────────────────────────

function resolveTheme(themeSetting) {
  if (themeSetting === 'light') return 'light';
  if (themeSetting === 'dark') return 'dark';
  // 'system' — follow OS preference
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(themeSetting) {
  const resolved = resolveTheme(themeSetting);
  document.documentElement.dataset.theme = resolved;
}

function setupThemeListener() {
  // Listen for OS theme changes and re-apply if set to 'system'
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const themeSetting = settings.theme || 'system';
    applyTheme(themeSetting);
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  settings = await sendMessageWithRetry({ type: 'GET_SETTINGS' });

  // Apply theme early to prevent flash
  applyTheme(settings.theme || 'system');
  setupThemeListener();

  renderSiteGrid();
  renderCustomSites();
  loadUI();
  loadHistoryCount();

  document.getElementById('saveBtn').onclick = save;
  document.getElementById('clearHistoryBtn').onclick = clearHistory;
  document.getElementById('addSiteBtn').onclick = addCustomSite;
  document.getElementById('browseBtn').onclick = browseFolder;

  // Allow Enter key in custom URL input to add site
  document.getElementById('customUrlInput').addEventListener('keypress', (e) => {
    if (e.key === 'Enter') addCustomSite();
  });

  // History limit slider interaction
  const historyLimitSlider = document.getElementById('historyLimit');
  const historyLimitValue = document.getElementById('historyLimitValue');
  historyLimitSlider.addEventListener('input', () => {
    historyLimitValue.textContent = historyLimitSlider.value;
  });

  // Theme radio buttons
  document.querySelectorAll('input[name="theme"]').forEach(radio => {
    radio.addEventListener('change', () => {
      if (radio.checked) {
        applyTheme(radio.value);
      }
    });
  });
});

function renderSiteGrid() {
  const grid = document.getElementById('siteGrid');
  grid.innerHTML = SITES.map(site => `
    <label class="site-card" id="site-${site.key}">
      <span class="site-name">${site.label}</span>
      <input type="checkbox" data-site="${site.key}">
    </label>
  `).join('');

  grid.querySelectorAll('input[data-site]').forEach(chk => {
    chk.checked = settings.enabledSites?.[chk.dataset.site] !== false;
    chk.addEventListener('change', () => {
      const card = chk.closest('.site-card');
      card.classList.toggle('inactive', !chk.checked);
    });
    if (!chk.checked) chk.closest('.site-card').classList.add('inactive');
  });
}

const OCR_LANGUAGES = [
  // Sorted by language code
  { code: 'afr',       name: 'Afrikaans' },
  { code: 'amh',       name: 'Amharic' },
  { code: 'ara',       name: 'Arabic' },
  { code: 'asm',       name: 'Assamese' },
  { code: 'aze',       name: 'Azerbaijani' },
  { code: 'aze_cyrl',  name: 'Azerbaijani - Cyrillic' },
  { code: 'bel',       name: 'Belarusian' },
  { code: 'ben',       name: 'Bengali' },
  { code: 'bod',       name: 'Tibetan' },
  { code: 'bos',       name: 'Bosnian' },
  { code: 'bul',       name: 'Bulgarian' },
  { code: 'cat',       name: 'Catalan; Valencian' },
  { code: 'ceb',       name: 'Cebuano' },
  { code: 'ces',       name: 'Czech' },
  { code: 'chi_sim',   name: 'Chinese - Simplified' },
  { code: 'chi_tra',   name: 'Chinese - Traditional' },
  { code: 'chr',       name: 'Cherokee' },
  { code: 'cym',       name: 'Welsh' },
  { code: 'dan',       name: 'Danish' },
  { code: 'deu',       name: 'German' },
  { code: 'dzo',       name: 'Dzongkha' },
  { code: 'ell',       name: 'Greek, Modern (1453-)' },
  { code: 'eng',       name: 'English' },
  { code: 'enm',       name: 'English, Middle (1100-1500)' },
  { code: 'epo',       name: 'Esperanto' },
  { code: 'est',       name: 'Estonian' },
  { code: 'eus',       name: 'Basque' },
  { code: 'fas',       name: 'Persian' },
  { code: 'fin',       name: 'Finnish' },
  { code: 'fra',       name: 'French' },
  { code: 'frk',       name: 'German Fraktur' },
  { code: 'frm',       name: 'French, Middle (ca. 1400-1600)' },
  { code: 'gle',       name: 'Irish' },
  { code: 'glg',       name: 'Galician' },
  { code: 'grc',       name: 'Greek, Ancient (-1453)' },
  { code: 'guj',       name: 'Gujarati' },
  { code: 'hat',       name: 'Haitian; Haitian Creole' },
  { code: 'heb',       name: 'Hebrew' },
  { code: 'hin',       name: 'Hindi' },
  { code: 'hrv',       name: 'Croatian' },
  { code: 'hun',       name: 'Hungarian' },
  { code: 'iku',       name: 'Inuktitut' },
  { code: 'ind',       name: 'Indonesian' },
  { code: 'isl',       name: 'Icelandic' },
  { code: 'ita',       name: 'Italian' },
  { code: 'ita_old',   name: 'Italian - Old' },
  { code: 'jav',       name: 'Javanese' },
  { code: 'jpn',       name: 'Japanese' },
  { code: 'kan',       name: 'Kannada' },
  { code: 'kat',       name: 'Georgian' },
  { code: 'kat_old',   name: 'Georgian - Old' },
  { code: 'kaz',       name: 'Kazakh' },
  { code: 'khm',       name: 'Central Khmer' },
  { code: 'kir',       name: 'Kirghiz; Kyrgyz' },
  { code: 'kor',       name: 'Korean' },
  { code: 'kur',       name: 'Kurdish' },
  { code: 'lao',       name: 'Lao' },
  { code: 'lat',       name: 'Latin' },
  { code: 'lav',       name: 'Latvian' },
  { code: 'lit',       name: 'Lithuanian' },
  { code: 'mal',       name: 'Malayalam' },
  { code: 'mar',       name: 'Marathi' },
  { code: 'mkd',       name: 'Macedonian' },
  { code: 'mlt',       name: 'Maltese' },
  { code: 'msa',       name: 'Malay' },
  { code: 'mya',       name: 'Burmese' },
  { code: 'nep',       name: 'Nepali' },
  { code: 'nld',       name: 'Dutch; Flemish' },
  { code: 'nor',       name: 'Norwegian' },
  { code: 'ori',       name: 'Oriya' },
  { code: 'pan',       name: 'Panjabi; Punjabi' },
  { code: 'pol',       name: 'Polish' },
  { code: 'por',       name: 'Portuguese' },
  { code: 'pus',       name: 'Pushto; Pashto' },
  { code: 'ron',       name: 'Romanian; Moldavian; Moldovan' },
  { code: 'rus',       name: 'Russian' },
  { code: 'san',       name: 'Sanskrit' },
  { code: 'sin',       name: 'Sinhala; Sinhalese' },
  { code: 'slk',       name: 'Slovak' },
  { code: 'slv',       name: 'Slovenian' },
  { code: 'spa',       name: 'Spanish; Castilian' },
  { code: 'spa_old',   name: 'Spanish; Castilian - Old' },
  { code: 'sqi',       name: 'Albanian' },
  { code: 'srp',       name: 'Serbian' },
  { code: 'srp_latn',  name: 'Serbian - Latin' },
  { code: 'swa',       name: 'Swahili' },
  { code: 'swe',       name: 'Swedish' },
  { code: 'syr',       name: 'Syriac' },
  { code: 'tam',       name: 'Tamil' },
  { code: 'tel',       name: 'Telugu' },
  { code: 'tgk',       name: 'Tajik' },
  { code: 'tgl',       name: 'Tagalog' },
  { code: 'tha',       name: 'Thai' },
  { code: 'tir',       name: 'Tigrinya' },
  { code: 'tur',       name: 'Turkish' },
  { code: 'uig',       name: 'Uighur; Uyghur' },
  { code: 'ukr',       name: 'Ukrainian' },
  { code: 'urd',       name: 'Urdu' },
  { code: 'uzb',       name: 'Uzbek' },
  { code: 'uzb_cyrl',  name: 'Uzbek - Cyrillic' },
  { code: 'vie',       name: 'Vietnamese' },
  { code: 'yid',       name: 'Yiddish' },
];

function populateLangSelect() {
  const select = document.getElementById('ocrLangSelect');
  select.innerHTML = OCR_LANGUAGES.map(l =>
    `<option value="${l.code}">${l.name}</option>`
  ).join('');
}

function loadUI() {
  document.getElementById('subfolderInput').value = settings.outputSubfolder || 'LLM Friendly';
  document.getElementById('chkAutoConvert').checked = !!settings.autoConvert;
  document.getElementById('chkInterceptFiles').checked = settings.interceptFiles !== false;
  document.getElementById('chkOcrEnabled').checked = settings.ocrEnabled !== false;
  // OCR language
  populateLangSelect();
  document.getElementById('ocrLangSelect').value = settings.ocrLanguage || 'eng';
  // History limit slider
  const historyLimit = settings.historyLimit ?? 50;
  document.getElementById('historyLimit').value = historyLimit;
  document.getElementById('historyLimitValue').textContent = historyLimit;
  // Theme radio buttons
  const theme = settings.theme || 'system';
  const radio = document.querySelector(`input[name="theme"][value="${theme}"]`);
  if (radio) radio.checked = true;
}

async function loadHistoryCount() {
  const history = await sendMessageWithRetry({ type: 'GET_HISTORY' }) || [];
  document.getElementById('historyCount').textContent =
    `${history.length} conversion${history.length !== 1 ? 's' : ''} stored locally`;
}

async function save() {
  const subfolder = document.getElementById('subfolderInput').value.trim() || 'LLM Friendly';
  const autoConvert = document.getElementById('chkAutoConvert').checked;
  const interceptFiles = document.getElementById('chkInterceptFiles').checked;
  const ocrEnabled = document.getElementById('chkOcrEnabled').checked;
  const ocrLanguage = document.getElementById('ocrLangSelect').value;
  const historyLimit = parseInt(document.getElementById('historyLimit').value, 10);

  const enabledSites = {};
  document.querySelectorAll('input[data-site]').forEach(chk => {
    enabledSites[chk.dataset.site] = chk.checked;
  });

  const theme = document.querySelector('input[name="theme"]:checked')?.value || 'system';

  const newSettings = {
    ...settings,
    outputSubfolder: subfolder,
    autoConvert,
    interceptFiles,
    ocrEnabled,
    ocrLanguage,
    enabledSites,
    customSites: settings.customSites || [],
    historyLimit,
    theme
  };

  // Download language pack if changed to a non-English language
  const languageChanged = ocrLanguage !== settings.ocrLanguage;
  if (languageChanged && ocrLanguage !== 'eng') {
    try {
      await downloadLanguagePack(ocrLanguage);
    } catch (err) {
      const status = document.getElementById('saveStatus');
      status.textContent = `❌ Download failed: ${err.message}`;
      status.style.color = '#dc2626';
      status.classList.add('visible');
      setTimeout(() => status.classList.remove('visible'), 5000);
      return;
    }
  }

  await sendMessageWithRetry({ type: 'SAVE_SETTINGS', settings: newSettings });
  settings = newSettings;

  const status = document.getElementById('saveStatus');
  status.textContent = '✅ Saved!';
  status.style.color = '#059669';
  status.classList.add('visible');
  setTimeout(() => status.classList.remove('visible'), 2500);

  // Show reload reminder if custom sites changed
  if (settings.customSites && settings.customSites.length > 0) {
    setTimeout(() => {
      status.textContent = '🔄 Reload extension to apply custom sites';
      status.style.color = '#f59e0b';
      status.classList.add('visible');
      setTimeout(() => status.classList.remove('visible'), 4000);
    }, 2600);
  }
}

function getLangName(code) {
  const lang = OCR_LANGUAGES.find(l => l.code === code);
  return lang ? lang.name : code;
}

function onLangDownloadProgress(changes, area) {
  if (area === 'local' && changes._lang_download_progress) {
    const { stage, progress } = changes._lang_download_progress.newValue;
    document.getElementById('langDownloadFill').style.width = `${progress}%`;
    document.getElementById('langDownloadPercent').textContent = `${progress}%`;
    if (stage && stage !== 'complete') {
      const label = stage.charAt(0).toUpperCase() + stage.slice(1).replace(/_/g, ' ');
      document.getElementById('langDownloadStatus').textContent = label;
    }
  }
}

async function downloadLanguagePack(language) {
  return new Promise((resolve, reject) => {
    // Show progress bar
    const progressEl = document.getElementById('langDownloadProgress');
    progressEl.style.display = 'flex';
    document.getElementById('langDownloadFill').style.width = '0%';
    document.getElementById('langDownloadPercent').textContent = '0%';
    const langName = getLangName(language);
    document.getElementById('langDownloadStatus').textContent = `Downloading ${langName}…`;

    // Disable save button during download
    const saveBtn = document.getElementById('saveBtn');
    saveBtn.disabled = true;
    saveBtn.style.opacity = '0.5';

    // Listen for progress updates from offscreen
    browser.storage.onChanged.addListener(onLangDownloadProgress);

    // Start the download
    sendMessageWithRetry({ type: 'DOWNLOAD_LANG_PACK', language })
      .then(result => {
        if (result && result.error) throw new Error(result.error);
        // Signal completion
        document.getElementById('langDownloadFill').style.width = '100%';
        document.getElementById('langDownloadPercent').textContent = '100%';
        document.getElementById('langDownloadStatus').textContent = '✅ Language pack ready';
        // Brief pause so user sees 100%
        setTimeout(() => {
          cleanup();
          resolve();
        }, 600);
      })
      .catch(err => {
        cleanup();
        reject(err);
      });

    function cleanup() {
      browser.storage.onChanged.removeListener(onLangDownloadProgress);
      browser.storage.local.remove('_lang_download_progress').catch(() => {});
      progressEl.style.display = 'none';
      saveBtn.disabled = false;
      saveBtn.style.opacity = '1';
    }
  });
}

async function clearHistory() {
  if (!confirm('Clear all conversion history? This cannot be undone.')) return;
  await sendMessageWithRetry({ type: 'CLEAR_HISTORY' });
  loadHistoryCount();
  const status = document.getElementById('saveStatus');
  status.textContent = '🗑️ History cleared';
  status.classList.add('visible');
  setTimeout(() => status.classList.remove('visible'), 2500);
}

function renderCustomSites() {
  const list = document.getElementById('customSiteList');
  const customSites = settings.customSites || [];

  if (customSites.length === 0) {
    list.innerHTML = '<p class="desc-small" style="margin: 8px 0; font-style: italic;">No custom sites added yet.</p>';
    return;
  }

  list.innerHTML = customSites.map((url, idx) => `
    <div class="custom-site-item">
      <span class="custom-site-url" title="${url}">${url}</span>
      <button class="btn-remove" data-idx="${idx}" title="Remove">✕</button>
    </div>
  `).join('');

  list.querySelectorAll('.btn-remove').forEach(btn => {
    btn.onclick = () => removeCustomSite(parseInt(btn.dataset.idx));
  });
}

function addCustomSite() {
  const input = document.getElementById('customUrlInput');
  let url = input.value.trim();

  if (!url) return;

  // Basic validation
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    alert('URL must start with http:// or https://');
    return;
  }

  // Add wildcard if not present
  if (!url.includes('*') && !url.endsWith('/')) {
    url += '/*';
  } else if (!url.includes('*')) {
    url += '*';
  }

  if (!settings.customSites) settings.customSites = [];

  if (settings.customSites.includes(url)) {
    alert('This site is already in your list.');
    return;
  }

  settings.customSites.push(url);
  input.value = '';
  renderCustomSites();

  // Show save reminder
  const status = document.getElementById('saveStatus');
  status.textContent = '⚠️ Don\'t forget to save!';
  status.style.color = '#f59e0b';
  status.classList.add('visible');
  setTimeout(() => status.classList.remove('visible'), 3000);
}

function removeCustomSite(idx) {
  if (!settings.customSites) return;
  settings.customSites.splice(idx, 1);
  renderCustomSites();

  const status = document.getElementById('saveStatus');
  status.textContent = '⚠️ Don\'t forget to save!';
  status.style.color = '#f59e0b';
  status.classList.add('visible');
  setTimeout(() => status.classList.remove('visible'), 3000);
}

async function browseFolder() {
  // Firefox does not support the File System Access API (showDirectoryPicker).
  if (typeof window.showDirectoryPicker !== 'function') {
    const status = document.getElementById('saveStatus');
    status.textContent = 'ℹ️ Folder picker not available in this browser. Type the folder name manually.';
    status.style.color = '#f59e0b';
    status.classList.add('visible');
    setTimeout(() => status.classList.remove('visible'), 4000);
    return;
  }

  try {
    // Use the File System Access API to pick a directory
    const dirHandle = await window.showDirectoryPicker({
      mode: 'readwrite',
      startIn: 'downloads'
    });

    // Show the selected folder name
    document.getElementById('subfolderInput').value = dirHandle.name;

    const status = document.getElementById('saveStatus');
    status.textContent = `📂 Selected: ${dirHandle.name}`;
    status.style.color = '#059669';
    status.classList.add('visible');
    setTimeout(() => status.classList.remove('visible'), 2500);
  } catch (err) {
    // User cancelled or browser doesn't support the API
    if (err.name !== 'AbortError') {
      alert('Folder picker is not supported in this browser. Please type the folder name manually.');
    }
  }
}
