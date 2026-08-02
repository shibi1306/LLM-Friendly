/**
 * Firefox converter page — runs the same convertFile() pipeline as Chrome.
 *
 * Loaded as a hidden iframe inside background.html on demand so heavy
 * libraries never crash the background page on startup.
 */

import '../polyfill.js';
import { convertFile, isZipArchive } from '../converters/index.js';
import { runOCRLocally, downloadLangPackLocally } from '../platform-ocr.js';
import { fileFromBytes } from '../utils/mime-types.js';

async function getOcrLanguage() {
  try {
    const data = await browser.storage.local.get('settings');
    return data.settings?.ocrLanguage || 'eng';
  } catch {
    return 'eng';
  }
}

async function buildConvertOptions(enableOCR) {
  const language = await getOcrLanguage();

  // Same hooks Chrome effectively gets via content-script messaging:
  // convertImage → OCR; PDFs inside zips use convertPDF() directly (Chrome parity).
  const ocrHandler = async ({ dataUrl, fileName }) => runOCRLocally({
    dataUrl,
    fileName,
    language,
  });

  return {
    enableOCR: enableOCR !== false,
    ocrHandler,
  };
}

let activeConversionId = null;
let cancelledConversionIds = new Set();

async function runConvert({ fileName, fileData, fileBase64, enableOCR, conversionId }) {
  if (conversionId) {
    activeConversionId = conversionId;
    if (cancelledConversionIds.has(conversionId)) {
      cancelledConversionIds.delete(conversionId);
      const err = new Error('Conversion cancelled');
      err.name = 'AbortError';
      throw err;
    }
  }

  const payload = fileBase64 || fileData;
  if (payload == null) {
    throw new Error('Missing file bytes for conversion');
  }

  const file = fileFromBytes(fileName, payload);
  console.log(
    `[LLM Friendly Converter] Converting ${fileName} (${file.size} bytes, ocr=${enableOCR !== false})`
  );

  const options = await buildConvertOptions(enableOCR);
  const result = await convertFile(file, options);

  if (conversionId && cancelledConversionIds.has(conversionId)) {
    cancelledConversionIds.delete(conversionId);
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  if (isZipArchive(result)) {
    // Return a structured-clone-safe plain object (no prototype baggage)
    return {
      result: {
        _type: result._type,
        archiveName: result.archiveName,
        subFiles: result.subFiles.map(sf => ({
          fileName: sf.fileName,
          originalName: sf.originalName,
          markdown: sf.markdown,
          wordCount: sf.wordCount,
          charCount: sf.charCount,
          success: sf.success !== false,
          error: sf.error,
        })),
        markdown: result.markdown,
        wordCount: result.wordCount,
        charCount: result.charCount,
      },
    };
  }
  return { markdown: result };
}

function replyToParent(payload) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(payload, '*');
  }
}

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'CONVERTER_PING') {
    replyToParent({ type: 'CONVERTER_PONG' });
    return;
  }

  if (data.type === 'CANCEL_CONVERT') {
    if (data.conversionId) {
      cancelledConversionIds.add(data.conversionId);
    } else if (activeConversionId) {
      cancelledConversionIds.add(activeConversionId);
    }
    return;
  }

  const requestId = data.requestId;

  if (data.type === 'RUN_CONVERT_FILE') {
    runConvert(data)
      .then((result) => {
        replyToParent({ type: 'CONVERT_RESULT', requestId, ...result });
      })
      .catch((err) => {
        console.error('[LLM Friendly Converter] Conversion failed:', err.message);
        replyToParent({
          type: 'CONVERT_RESULT',
          requestId,
          error: err.message || 'Conversion failed',
        });
      });
    return;
  }

  if (data.type === 'RUN_OCR') {
    runOCRLocally({
      dataUrl: data.dataUrl,
      fileName: data.fileName,
      language: data.language,
    })
      .then((result) => {
        replyToParent({ type: 'OCR_RESULT', requestId, ...result });
      })
      .catch((err) => {
        console.error('[LLM Friendly Converter] OCR failed:', err.message);
        replyToParent({
          type: 'OCR_RESULT',
          requestId,
          error: err.message || 'OCR failed',
        });
      });
    return;
  }

  if (data.type === 'RUN_DOWNLOAD_LANG') {
    downloadLangPackLocally({ language: data.language })
      .then((result) => {
        replyToParent({ type: 'LANG_RESULT', requestId, ...result });
      })
      .catch((err) => {
        console.error('[LLM Friendly Converter] Lang download failed:', err.message);
        replyToParent({
          type: 'LANG_RESULT',
          requestId,
          error: err.message || 'Language download failed',
        });
      });
  }
});

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type !== 'RUN_CONVERT_FILE') {
    return false;
  }

  runConvert(message)
    .then(result => sendResponse(result))
    .catch(err => {
      console.error('[LLM Friendly Converter] Conversion failed:', err.message);
      sendResponse({ error: err.message || 'Conversion failed' });
    });

  return true;
});

replyToParent({ type: 'CONVERTER_READY' });
browser.runtime.sendMessage({ type: 'CONVERTER_READY' }).catch(() => {});
