/**
 * Firefox-local OCR helpers (Tesseract). Kept separate from platform.js so the
 * lightweight background page never pulls Tesseract into its webpack graph.
 */

export async function runOCRLocally({ dataUrl, fileName, language }) {
  const Tesseract = (await import('tesseract.js')).default;

  const lang = language || 'eng';
  const workerOptions = {
    workerPath: browser.runtime.getURL('tesseract-worker.min.js'),
    corePath: browser.runtime.getURL('tesseract-core.wasm.js'),
    workerBlobURL: true,
  };
  if (lang === 'eng') {
    workerOptions.langPath = browser.runtime.getURL('traineddata/');
    workerOptions.gzip = false;
  } else {
    workerOptions.langPath = `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`;
    workerOptions.gzip = true;
  }

  workerOptions.logger = m => {
    if (m.status === 'recognizing text') {
      console.debug(`[LLM Friendly] OCR progress: ${Math.round(m.progress * 100)}%`);
    }
  };

  const worker = await Tesseract.createWorker(lang, 1, workerOptions);
  try {
    const result = await worker.recognize(dataUrl);
    const title = fileName.replace(/\.[^.]+$/, '');
    return { markdown: `# ${title}\n\n${result.data.text}\n` };
  } finally {
    try { await worker.terminate(); } catch {}
  }
}

export async function downloadLangPackLocally({ language }) {
  const Tesseract = (await import('tesseract.js')).default;

  const lang = language || 'eng';
  const workerOptions = {
    workerPath: browser.runtime.getURL('tesseract-worker.min.js'),
    corePath: browser.runtime.getURL('tesseract-core.wasm.js'),
    workerBlobURL: true,
    langPath: `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0`,
    gzip: true,
    logger: m => {
      const progress = m.progress !== undefined ? Math.round(Math.min(m.progress, 1) * 100) : 0;
      const stage = m.status || 'downloading';
      browser.runtime.sendMessage({ type: 'LANG_DOWNLOAD_PROGRESS', stage, progress }).catch(() => {});
      if (progress % 25 === 0 || stage.includes('loaded') || stage.includes('error')) {
        console.debug(`[LLM Friendly] Lang download ${lang}: ${stage} ${progress}%`);
      }
    },
  };

  const worker = await Tesseract.createWorker(lang, 1, workerOptions);
  await worker.terminate();

  browser.runtime.sendMessage({
    type: 'LANG_DOWNLOAD_PROGRESS',
    stage: 'complete',
    progress: 100,
  }).catch(() => {});

  return { success: true };
}
