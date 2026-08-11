/**
 * Firefox conversion bridge — runs the same convertFile() pipeline as Chrome,
 * but in the background page (no content-script Xray restrictions).
 *
 * File bytes are sent as base64 so binary payloads survive extension messaging
 * reliably (ArrayBuffer can arrive empty/`{}` on some paths).
 */

import { readFileAsBase64 } from './file-bytes.js';

/**
 * @param {File} file
 * @param {boolean} enableOCR
 * @param {{ signal?: AbortSignal, conversionId?: string }} [options]
 */
export async function convertViaBackground(file, enableOCR, options = {}) {
  const { signal, conversionId } = options;

  if (signal?.aborted) {
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  // Verify the background page is alive before sending large file payloads.
  try {
    const ping = await browser.runtime.sendMessage({ type: 'PING' });
    if (!ping?.ok) {
      throw new Error('Background is not responding');
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new Error(
      'Extension background is not running. Reload the extension in about:debugging and try again.'
    );
  }

  if (signal?.aborted) {
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  const fileBase64 = await readFileAsBase64(file);

  if (signal?.aborted) {
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  if (!fileBase64 || fileBase64.length < 8) {
    throw new Error('Failed to read file bytes for conversion');
  }

  const convertPromise = browser.runtime.sendMessage({
    type: 'CONVERT_FILE',
    fileName: file.name,
    fileBase64,
    enableOCR,
    conversionId,
  });

  const response = await Promise.race([
    convertPromise,
    new Promise((_, reject) => {
      if (!signal) return;
      const onAbort = () => {
        browser.runtime.sendMessage({ type: 'CANCEL_CONVERT', conversionId }).catch(() => {});
        const err = new Error('Conversion cancelled');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }),
  ]);

  if (signal?.aborted) {
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  if (response?.error) {
    if (/cancel/i.test(response.error)) {
      const err = new Error('Conversion cancelled');
      err.name = 'AbortError';
      throw err;
    }
    throw new Error(response.error);
  }
  // Zip / multi-file batches arrive as { result: { _type: 'zip-archive'|'multi-file', ... } }
  if (response?.result) return response.result;
  if (response?._type === 'zip-archive' || response?._type === 'multi-file') return response;
  if (response?.markdown !== undefined) return response.markdown;
  throw new Error('Empty response from background file conversion');
}
