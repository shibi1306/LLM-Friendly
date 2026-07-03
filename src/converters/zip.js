/**
 * ZIP archive converter — decompresses a .zip file, finds supported
 * documents (PDF) and images, converts each through the existing
 * converters, and returns per-file results.
 *
 * Uses the already-installed `fflate` library.
 */

import { unzip } from 'fflate';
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
 *
 * @param {File} file - The .zip file
 * @returns {Promise<Object>} Archive result with per-file sub-results
 */
export async function convertZip(file) {
  const buffer = new Uint8Array(await file.arrayBuffer());
  const archiveName = file.name;

  return new Promise((resolve, reject) => {
    unzip(buffer, async (err, unzippedData) => {
      if (err) {
        reject(new Error(`Failed to extract zip: ${err.message || err}`));
        return;
      }

      const entries = Object.entries(unzippedData);
      const processable = entries.filter(([filename, data]) => {
        // Skip directories (empty files in zip are typically directories)
        if (data.length === 0) return false;
        const ext = filename.toLowerCase().split('.').pop();
        return ZIP_EXTRACTABLE.includes(ext);
      });

      if (processable.length === 0) {
        reject(new Error(
          'No supported files found in the zip archive. Supported: PDFs and images (PNG, JPG, GIF, WebP, BMP).'
        ));
        return;
      }

      // Convert each identified file in parallel
      const results = await Promise.allSettled(
        processable.map(async ([filename, data]) => {
          const ext = filename.toLowerCase().split('.').pop();
          const fileObj = bufferToFile(data, filename);
          let markdown;

          if (ext === 'pdf') {
            markdown = await convertPDF(fileObj);
          } else {
            markdown = await convertImage(fileObj);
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
      let failCount = 0;

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value.success) {
          const entry = result.value;
          subFiles.push(entry);
          combinedParts.push(`## ${entry.originalName}\n\n${entry.markdown}\n\n`);
        } else {
          failCount++;
          const reason = result.reason?.message || 'Conversion failed';
          console.warn(`[LLM Friendly] Skipping failed zip entry: ${reason}`);
        }
      }

      // If every single file failed, reject the whole conversion
      if (subFiles.length === 0) {
        reject(new Error(
          `None of the ${processable.length} supported file(s) could be converted.`
        ));
        return;
      }

      // Compute aggregate word/char counts
      const totalWords = subFiles.reduce((s, f) => s + (f.wordCount || 0), 0);
      const totalChars = subFiles.reduce((s, f) => s + (f.charCount || 0), 0);

      resolve({
        _type: 'zip-archive',
        archiveName: file.name,
        subFiles,
        markdown: combinedParts.join(''),
        wordCount: totalWords,
        charCount: totalChars,
      });
    });
  });
}

/**
 * Wrap a Uint8Array buffer into a minimal File-like object so it can be
 * passed to the existing per-type converters.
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
  return new File([data], name, { type: mimeTypes[ext] || '' });
}
