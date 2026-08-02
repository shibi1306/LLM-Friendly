/**
 * ZIP archive converter — decompresses a .zip file, finds supported
 * documents (PDF) and images, converts each through the existing
 * converters, and returns per-file results.
 *
 * Matches the Chrome extension path:
 *   fflate unzip → filter PDF/images → convertPDF / convertImage in parallel
 *
 * On Firefox the same module runs inside the converter iframe (not the
 * content script). unzipSync is used as a fallback when async workers are
 * blocked by extension CSP.
 */

import { unzip, unzipSync } from 'fflate';
import { readFileUint8Array } from '../utils/file-bytes.js';
import { convertPDF } from './pdf.js';
import { convertImage } from './image.js';

// File types we extract and convert from zip archives.
// TXT, DOCX, XLSX, HTML etc. are deliberately excluded here because
// extracting them from a zip and reconstructing a proper File with
// correct metadata is unreliable in the extension context. PDF and
// images are the most common archive contents.
const ZIP_EXTRACTABLE = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];

/**
 * Convert a zip archive: decompress, find supported files, convert each one.
 * Same behavior as the Chrome content-script path.
 *
 * @param {File} file - The .zip file
 * @param {Object} [options] - Passed through to convertImage (ocrHandler, etc.)
 * @returns {Promise<Object>} Archive result with per-file sub-results
 */
export async function convertZip(file, options = {}) {
  // Extension-owned copy of the bytes (Firefox-safe; identical result on Chrome)
  const buffer = await readFileUint8Array(file);
  const archiveName = file.name;

  const unzippedData = await unzipChromeCompatible(buffer);

  const entries = Object.entries(unzippedData);
  const processable = entries.filter(([filename, data]) => {
    // Skip directories (empty files in zip are typically directories)
    if (!data || data.length === 0) return false;
    const ext = filename.toLowerCase().split('.').pop();
    return ZIP_EXTRACTABLE.includes(ext);
  });

  if (processable.length === 0) {
    throw new Error(
      'No supported files found in the zip archive. Supported: PDFs and images (PNG, JPG, GIF, WebP, BMP).'
    );
  }

  // Convert each identified file in parallel — same as Chrome
  const results = await Promise.allSettled(
    processable.map(async ([filename, data]) => {
      const ext = filename.toLowerCase().split('.').pop();
      const fileObj = bufferToFile(data, filename);
      let markdown;

      if (ext === 'pdf') {
        markdown = await convertPDF(fileObj);
      } else {
        // options.ocrHandler lets Firefox converter OCR in-process (Chrome
        // convertImage messages the background / offscreen document).
        markdown = await convertImage(fileObj, options);
      }

      if (typeof markdown !== 'string') {
        throw new Error(`Empty conversion result for ${filename}`);
      }

      const mdFileName = filename.replace(/\.[^.]+$/, '') + '.md';
      const words = markdown.trim().split(/\s+/).length;

      return {
        fileName: mdFileName,
        originalName: filename,
        markdown,
        wordCount: words,
        charCount: markdown.length,
        success: true,
      };
    })
  );

  // Build the subFiles array and a combined markdown document.
  // Skip failed entries — they just clutter the results with empty files.
  const subFiles = [];
  const combinedParts = [`# ${archiveName.replace(/\.zip$/i, '')}\n\n`];

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value.success) {
      const entry = result.value;
      subFiles.push(entry);
      combinedParts.push(`## ${entry.originalName}\n\n${entry.markdown}\n\n`);
    } else {
      const reason = result.reason?.message || 'Conversion failed';
      console.warn(`[LLM Friendly] Skipping failed zip entry: ${reason}`);
    }
  }

  // If every single file failed, reject the whole conversion
  if (subFiles.length === 0) {
    throw new Error(
      `None of the ${processable.length} supported file(s) could be converted.`
    );
  }

  const totalWords = subFiles.reduce((s, f) => s + (f.wordCount || 0), 0);
  const totalChars = subFiles.reduce((s, f) => s + (f.charCount || 0), 0);

  return {
    _type: 'zip-archive',
    archiveName: file.name,
    subFiles,
    markdown: combinedParts.join(''),
    wordCount: totalWords,
    charCount: totalChars,
  };
}

/**
 * Chrome uses fflate's async `unzip`. Mirror that API, and fall back to
 * `unzipSync` when workers are unavailable (Firefox extension CSP).
 */
function unzipChromeCompatible(buffer) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      if (err) {
        try {
          resolve(unzipSync(buffer));
        } catch (syncErr) {
          reject(new Error(`Failed to extract zip: ${err.message || syncErr.message || err}`));
        }
        return;
      }
      resolve(data || {});
    };

    try {
      unzip(buffer, (err, data) => finish(err, data));
    } catch (err) {
      // Synchronous throw from worker setup — use sync path like a safe Chrome fallback
      try {
        resolve(unzipSync(buffer));
      } catch (syncErr) {
        reject(new Error(`Failed to extract zip: ${syncErr.message || err.message || err}`));
      }
    }
  });
}

/**
 * Wrap a Uint8Array buffer into a File so it can be passed to the existing
 * per-type converters (same shape as Chrome).
 */
function bufferToFile(data, name) {
  const ext = name.toLowerCase().split('.').pop();
  const mimeTypes = {
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
  };
  // Copy so the File owns independent bytes (shared views can break converters)
  const copy = data instanceof Uint8Array ? data.slice() : new Uint8Array(data);
  return new File([copy], name, { type: mimeTypes[ext] || '' });
}
