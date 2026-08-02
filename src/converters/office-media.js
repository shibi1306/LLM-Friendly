/**
 * Shared image extraction + OCR augmentation for Office formats
 * (DOCX / XLSX / PPTX) that store embedded images in a ZIP-backed
 * `media/` directory.
 *
 * Each converter calls `augmentOfficeMarkdown(file, baseMarkdown, mediaPrefix)`
 * which:
 *   1. Opens the file as a ZIP archive (via fflate)
 *   2. Finds supported image files under the given media/ prefix
 *   3. Converts each to a data URL
 *   4. Runs OCR through the offscreen Tesseract pipeline (one at a time)
 *   5. Appends OCR results as Markdown code blocks
 */

import { unzipSync } from 'fflate';
import { readFileArrayBuffer } from '../utils/file-bytes.js';

// ── Constants ──────────────────────────────────────────────────────────────

const SUPPORTED_IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'];
const MAX_IMAGES = 30;

// ── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Convert raw bytes to a base64 data URL.
 */
function bufferToDataUrl(data, mimeType) {
  return new Promise((resolve, reject) => {
    try {
      const blob = new Blob([data], { type: mimeType });
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('FileReader error'));
      reader.readAsDataURL(blob);
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Strip the "# Title" header that the offscreen OCR pipeline prepends.
 */
function stripOcrHeader(markdown) {
  const lines = markdown.split('\n');
  let start = 0;
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    if (lines[i].trim().startsWith('#') || lines[i].trim() === '') {
      start = i + 1;
    } else {
      break;
    }
  }
  return lines.slice(start).join('\n').trim();
}

// ── ZIP image extraction ───────────────────────────────────────────────────

/**
 * Extract images from a ZIP archive under the given media directory prefix.
 *
 * @param {ArrayBuffer} arrayBuffer - Raw file bytes
 * @param {string}      mediaPrefix - e.g. "word/media/", "xl/media/", "ppt/media/"
 * @returns {Promise<Array<{dataUrl: string, filename: string}>>}
 */
async function extractMediaDataUrls(arrayBuffer, mediaPrefix) {
  let files;
  try {
    files = unzipSync(new Uint8Array(arrayBuffer));
  } catch (e) {
    console.warn(`[LLM Friendly] Failed to unzip office file: ${e.message}`);
    return [];
  }

  const images = [];

  for (const [name, raw] of Object.entries(files)) {
    const lower = name.toLowerCase();
    if (!lower.startsWith(mediaPrefix)) continue;

    const ext = lower.split('.').pop();
    if (!SUPPORTED_IMAGE_EXTS.includes(ext)) continue;
    if (!raw || raw.length === 0) continue;

    const mimeTypes = { jpg: 'image/jpeg', jpeg: 'image/jpeg' };
    const mime = mimeTypes[ext] || `image/${ext}`;

    try {
      const dataUrl = await bufferToDataUrl(raw, mime);
      images.push({ dataUrl, filename: name });
      console.log(`[LLM Friendly] Extracted image: ${name} (${raw.length} bytes)`);
    } catch (err) {
      console.warn(`[LLM Friendly] Failed to convert ${name}: ${err.message}`);
    }
  }

  // Sort images by the numeric ID in their filename (image1 < image2 < image10)
  // so they match the document-order sequence of {LLM_IMAGE_N} placeholders.
  images.sort((a, b) => {
    const na = parseInt(a.filename.match(/(\d+)/)?.[1] || '999999', 10);
    const nb = parseInt(b.filename.match(/(\d+)/)?.[1] || '999999', 10);
    return na - nb;
  });

  return images;
}

// ── OCR pipeline ───────────────────────────────────────────────────────────

/**
 * Run OCR on a list of image data URLs through the offscreen document pipeline.
 *
 * @param {Array<{dataUrl: string, filename: string}>} images
 * @returns {Promise<string[]>} - OCR text blocks
 */
async function ocrAllImagesSequential(images, ocrHandler) {
  const results = [];
  const browser = globalThis.browser;

  for (let idx = 0; idx < Math.min(images.length, MAX_IMAGES); idx++) {
    const { dataUrl, filename } = images[idx];
    const syntheticName = filename.replace(/\.[^.]+$/, '') + '.png';

    let ocrResponse = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = ocrHandler
          ? await ocrHandler({ dataUrl, fileName: syntheticName })
          : await withTimeout(
            browser.runtime.sendMessage({
              type: 'CONVERT_IMAGE_BACKGROUND',
              dataUrl,
              fileName: syntheticName,
            }),
            120000
          );

        if (response?.markdown) {
          ocrResponse = response.markdown;
          break;
        }
        if (response?.error) throw new Error(response.error);
        throw new Error('Empty OCR response');
      } catch (err) {
        const msg = err.message || '';
        const isTransient =
          msg.includes('Extension context invalidated') ||
          msg.includes('context invalidated') ||
          msg.includes('Could not establish connection') ||
          msg.includes('Receiving end does not exist');

        if (!isTransient || attempt >= 3) {
          console.warn(`[LLM Friendly] OCR failed for ${filename} (attempt ${attempt}/3): ${msg}`);
        } else {
          console.log(`[LLM Friendly] OCR transient error for ${filename}, retrying (${attempt}/3)...`);
          await sleep(500 * attempt);
        }
      }
    }

    if (ocrResponse) {
      const body = stripOcrHeader(ocrResponse);
      const wordCount = body.split(/\s+/).filter(Boolean).length;
      if (wordCount >= 2) {
        results.push(formatOcrBlock(filename, body));
        console.log(`[LLM Friendly] OCR result for ${filename}: ${wordCount} words`);
      }
    }
  }

  return results;
}

// ── Output formatting ──────────────────────────────────────────────────────

function formatOcrBlock(filename, text) {
  const name = filename.replace(/^.*\//, ''); // strip directory
  return `\n\n### 🖼️ Image OCR — ${name}\n\n\`\`\`text\n${text}\n\`\`\`\n`;
}

// ── Data URL stripping ──────────────────────────────────────────────────────

/**
 * Replace markdown image tags with inline data: URLs by sequential
 * {LLM_IMAGE_N} placeholders.
 *
 * Mammoth converts embedded images to data URLs by default.  We strip
 * them here so OCR blocks can be placed inline at those positions.
 *
 * @param {string} markdown - Base markdown that may contain ![alt](data:...)
 * @returns {{ cleanMarkdown: string, count: number }}
 */
function replaceDataUrlImages(markdown) {
  // Match ![any alt text](data:anything)
  const regex = /!\[.*?\]\(data:[^)]+\)/g;
  const matches = [...markdown.matchAll(regex)];
  if (matches.length === 0) return { cleanMarkdown: markdown, count: 0 };

  // Replace from last to first so earlier indices stay valid
  let result = markdown;
  for (let i = matches.length - 1; i >= 0; i--) {
    result =
      result.slice(0, matches[i].index) +
      `{LLM_IMAGE_${i}}` +
      result.slice(matches[i].index + matches[i][0].length);
  }

  console.log(`[LLM Friendly] Replaced ${matches.length} data-URL image(s) with placeholders`);
  return { cleanMarkdown: result, count: matches.length };
}

// ── Main entry ──────────────────────────────────────────────────────────────

/**
 * Augment an Office-format Markdown document with OCR text from embedded images.
 *
 * - DOCX output contains data-URL images (from mammoth) → first strips them
 *   into {LLM_IMAGE_N} placeholders, then replaces each inline with the
 *   corresponding OCR block.
 * - PPTX / XLSX output has no image positions → OCR blocks are appended at the end.
 *
 * @param {File}   file         - The original .docx / .xlsx / .pptx file
 * @param {string} baseMarkdown - Already-converted Markdown text
 * @param {string} mediaPrefix  - ZIP media directory prefix
 * @returns {Promise<string>}   - Augmented Markdown
 */
export async function augmentOfficeMarkdown(file, baseMarkdown, mediaPrefix, enableOCR = true, options = {}) {
  const arrayBuffer = await readFileArrayBuffer(file);

  // 1. Extract images from ZIP media directory (sorted by numeric ID)
  const images = await extractMediaDataUrls(arrayBuffer, mediaPrefix);

  if (images.length === 0) {
    console.log(`[LLM Friendly] No embedded images found in ${mediaPrefix}`);
    return baseMarkdown;
  }

  console.log(`[LLM Friendly] Extracted ${images.length} images from ${mediaPrefix}`);

  // 2. Replace data-URL images with {LLM_IMAGE_N} placeholders (handles
  //    mammoth/Turndown output that embeds base64 data URLs).
  const { cleanMarkdown, count: dataUrlCount } = replaceDataUrlImages(baseMarkdown);

  // 3. Detect {LLM_IMAGE_N} placeholders in the cleaned markdown
  const placeholderRe = /\{LLM_IMAGE_(\d+)\}/g;
  const placeholderMatches = [...cleanMarkdown.matchAll(placeholderRe)];

  const isInlineMode = placeholderMatches.length > 0;

  if (!enableOCR) {
    // OCR disabled — strip image placeholders from the markdown but don't OCR.
    // For DOCX: just remove the placeholder images entirely.
    // For PPTX/XLSX: return markdown as-is (no images in base markdown).
    if (isInlineMode) {
      const result = cleanMarkdown.replace(/\{LLM_IMAGE_\d+\}/g, '');
      console.log(`[LLM Friendly] OCR disabled, stripped ${dataUrlCount} image(s) from markdown`);
      return result;
    }
    return baseMarkdown;
  }

  if (isInlineMode) {
    // ── DOCX: inline replacement ────────────────────────────────────────
    // Take the first N images (sorted by numeric ID) matching the
    // N placeholders found in the markdown in document order.
    const needed = Math.min(images.length, placeholderMatches.length);
    const targetImages = images.slice(0, needed);

    const ocrBlocks = await ocrAllImagesSequential(targetImages, options.ocrHandler);

    let result = cleanMarkdown;

    for (let idx = 0; idx < ocrBlocks.length; idx++) {
      // Replace the bare placeholder with the OCR block
      result = result.split(`{LLM_IMAGE_${idx}}`).join(ocrBlocks[idx]);
    }

    // Remove any remaining placeholders (OCR failed for those images)
    result = result.replace(/\{LLM_IMAGE_\d+\}/g, '');

    console.log(`[LLM Friendly] Augmented DOCX with ${ocrBlocks.length} inline OCR block(s)`);
    return result;
  } else {
    // ── PPTX / XLSX: append at end (no position info) ───────────────────
    const ocrBlocks = await ocrAllImagesSequential(images, options.ocrHandler);

    if (ocrBlocks.length === 0) {
      return baseMarkdown;
    }

    const augmented = baseMarkdown + '\n\n---\n\n## Embedded Images\n\n' + ocrBlocks.join('');
    console.log(`[LLM Friendly] Augmented ${file.name} with ${ocrBlocks.length} appended OCR block(s)`);
    return augmented;
  }
}
