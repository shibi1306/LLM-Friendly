/**
 * PDF Augmentation Pipeline
 *
 * Takes the Markdown output from the existing PDF converter (MarkItDown
 * equivalent) and enhances it by extracting embedded images, running OCR
 * on them via the offscreen Tesseract pipeline, and intelligently merging
 * the OCR text into the Markdown using context anchoring (surrounding
 * text before/after each image).
 *
 * The base `convertPDF()` function is never modified — this module is a
 * pure augmentation layer on top of it.
 */

import * as pdfjsLib from 'pdfjs-dist/build/pdf.js';
import { convertPDF } from './pdf.js';

// ── Constants ──────────────────────────────────────────────────────────────

/** Max number of images to OCR per PDF (prevents runaway OCR time). */
const MAX_IMAGES_PER_PDF = 30;

/** Skip images smaller than this (decorative elements, bullets, etc.). */
const MIN_IMAGE_DIMENSION = 32;

/** Skip images larger than this (would choke canvas allocation). */
const MAX_IMAGE_DIMENSION = 4096;

/** Number of words to use as context anchors during fuzzy matching. */
const ANCHOR_WORD_COUNT = 20;

/**
 * Y-coordinate threshold (in PDF user space units) for grouping text items
 * into the same line.
 */
const LINE_Y_THRESHOLD = 8;

/** Shortcut to PDF.js operator IDs. */
const OPS = pdfjsLib.OPS;

/** Reverse OPS mapping for debug logging. */
const OPS_NAME = {};
if (OPS) {
  for (const [k, v] of Object.entries(OPS)) OPS_NAME[v] = k;
}

// ── Worker helper (mirrors the pattern in pdf.js) ──────────────────────────

let workerConfigured = false;

function configurePdfWorker() {
  if (workerConfigured) return;
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = browser.runtime.getURL('pdf.worker.js');
  } catch {
    // May be undefined in test environments; ignore.
  }
  workerConfigured = true;
}

// ── CTM tracking helpers ───────────────────────────────────────────────────

/**
 * Multiply two 6-element affine transformation matrices [a, b, c, d, e, f].
 * Returns a new array — does not mutate inputs.
 */
function multiplyCTM(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

// ── Utility helpers ────────────────────────────────────────────────────────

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

/** Normalize all whitespace runs to single spaces (for fuzzy matching). */
function normalizeWhitespace(str) {
  return String(str).replace(/\s+/g, ' ').trim();
}

/** Return the last N words of a string. */
function extractLastWords(str, n) {
  const words = String(str).trim().split(/\s+/);
  return words.slice(Math.max(0, words.length - n)).join(' ');
}

/** Return the first N words of a string. */
function extractFirstWords(str, n) {
  const words = String(str).trim().split(/\s+/);
  return words.slice(0, n).join(' ');
}

/**
 * Strip the "# Title\n\n" header that the offscreen Tesseract pipeline
 * prepends to every OCR result, leaving only the body text.
 */
function stripOcrHeader(markdown) {
  const lines = markdown.split('\n');
  let start = 0;
  // Skip leading '# ...' header lines and any blank lines immediately after
  for (let i = 0; i < Math.min(3, lines.length); i++) {
    if (lines[i].trim().startsWith('#') || lines[i].trim() === '') {
      start = i + 1;
    } else {
      break;
    }
  }
  return lines.slice(start).join('\n').trim();
}

// ── Pixel data → Data URL ──────────────────────────────────────────────────

/**
 * Convert PDF.js image data to a PNG data URL.
 *
 * Handles two conversion paths:
 *   1. ImageBitmap — draw() the bitmap onto a canvas directly (preferred)
 *   2. Raw Uint8Array — reconstruct pixel data from gray/RGB/RGBA arrays
 *
 * @param {Object}      imgData   PDF.js image descriptor: {data?, bitmap?, width, height}
 * @returns {Promise<string|null>} data URL or null
 */
async function pixelDataToDataURL(imgData) {
  const { data, bitmap, width, height } = imgData;

  // Dimension sanity checks
  if (width < MIN_IMAGE_DIMENSION || height < MIN_IMAGE_DIMENSION) {
    console.debug(`[LLM Friendly] Skipping tiny image ${width}x${height}`);
    return null;
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    console.debug(`[LLM Friendly] Skipping oversized image ${width}x${height}`);
    return null;
  }

  let canvas;
  try {
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(width, height);
    } else {
      // content script fallback — create an off-DOM canvas
      const tmp = document.createElement('canvas');
      tmp.width = width;
      tmp.height = height;
      canvas = tmp;
    }
  } catch {
    return null;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  // ── Path 1: ImageBitmap available — draw it directly ──────────────
  if (bitmap) {
    // The bitmap may be "detached" if PDF.js transferred it internally.
    // Try clone first, then direct draw as fallback.
    let drew = false;
    try {
      const usable = await createImageBitmap(bitmap);
      ctx.drawImage(usable, 0, 0);
      usable.close();
      drew = true;
    } catch {
      try { ctx.drawImage(bitmap, 0, 0); drew = true; } catch {}
    }
    if (!drew) {
      console.debug(`[LLM Friendly] Bitmap detached for ${width}x${height}`);
      return null;
    }
  } else if (data && ArrayBuffer.isView(data)) {
    // ── Path 2: Raw Uint8Array pixel data ──────────────────────────
    let imageData;
    try {
      imageData = ctx.createImageData(width, height);
    } catch {
      return null;
    }

    const bpp = data.length / (width * height);
    const dst = imageData.data;

    if (bpp <= 1.5) {
      // Grayscale (1 byte/pixel) — replicate across RGB channels
      for (let i = 0; i < data.length; i++) {
        const j = i * 4;
        dst[j] = data[i];
        dst[j + 1] = data[i];
        dst[j + 2] = data[i];
        dst[j + 3] = 255;
      }
    } else if (bpp <= 3.5) {
      // RGB (3 bytes/pixel)
      for (let i = 0; i < data.length / 3; i++) {
        const s = i * 3;
        const d = i * 4;
        dst[d] = data[s];
        dst[d + 1] = data[s + 1];
        dst[d + 2] = data[s + 2];
        dst[d + 3] = 255;
      }
    } else {
      // RGBA (4 bytes/pixel) — direct copy
      for (let i = 0; i < data.length && i < dst.length; i++) {
        dst[i] = data[i];
      }
    }

    ctx.putImageData(imageData, 0, 0);
  } else {
    console.debug(`[LLM Friendly] No usable pixel data for image ${width}x${height}`);
    return null;
  }

  // Convert canvas to data URL
  if (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas) {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return blobToDataURL(blob);
  }
  return canvas.toDataURL('image/png');
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read blob as data URL'));
    reader.readAsDataURL(blob);
  });
}

// ── Image extraction via operator-list walking ─────────────────────────────

/**
 * Walk a page's operator list tracking the current transformation matrix
 * (CTM) through save/restore/concatenate operations, and extract every
 * embedded image along with its user-space position.
 *
 * @param {Object} opList - The operator list from page.getOperatorList()
 * @param {Object} pageObjs - The page's PDFObjects store (page.objs) where image data is resolved
 * @returns {Array<{imageData: Object, x: number, y: number}>}
 */
function processPageOperators(opList, pageObjs) {
  const { fnArray, argsArray } = opList;
  const images = [];

  console.log(`[LLM Friendly] processPageOperators: ${fnArray.length} ops, hasObjs=${!!pageObjs}`);

  // CTM stack for q/Q save/restore
  const ctmStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];

  // Log first 50 operators
  const imageOpSet = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup, OPS.paintImageXObjectRepeat, OPS.paintImageMaskXObject, OPS.paintXObject, OPS.paintFormXObjectBegin, OPS.paintFormXObjectEnd, OPS.beginInlineImage, OPS.endInlineImage]);
  const loggedOps = new Set();

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];

    // Log unique operators (limit to first occurrence)
    if (!loggedOps.has(fn)) {
      loggedOps.add(fn);
      console.log(`[LLM Friendly] OPS #${i}: ${OPS_NAME[fn] || 'UNKNOWN_' + fn}, args:`, args ? JSON.stringify(args).slice(0, 120) : 'null');
    }

    // Log all image-related operators
    if (imageOpSet.has(fn)) {
      console.log(`[LLM Friendly] IMAGE OPS at #${i}: ${OPS_NAME[fn] || fn}, args:`, args ? JSON.stringify(args).slice(0, 200) : 'null');
    }

    switch (fn) {
      case OPS.save:
        ctmStack.push([...ctm]);
        break;

      case OPS.restore:
        if (ctmStack.length > 0) {
          ctm = ctmStack.pop();
        }
        break;

      case OPS.transform:
        // The 'cm' operator — args: [a, b, c, d, e, f]
        ctm = multiplyCTM(ctm, args.slice(0, 6));
        break;

      case OPS.paintImageXObject:
        try {
          const name = args[0];
          console.log(`[LLM Friendly] paintImageXObject: name="${name}", ctm=[${ctm}]`);
          console.log(`[LLM Friendly] pageObjs.has("${name}"): ${typeof pageObjs.has === 'function' ? pageObjs.has(name) : 'N/A'}`);
          const imgData = pageObjs.get(name);
          console.log(`[LLM Friendly] imgData: w=${imgData?.width}, h=${imgData?.height}, data=${!!imgData?.data}, bitmap=${!!imgData?.bitmap}`);
          if (imgData && (imgData.data || imgData.bitmap) && imgData.width > 0 && imgData.height > 0) {
            images.push({
              imageData: imgData,
              x: ctm[4],
              y: ctm[5],
            });
            console.log(`[LLM Friendly] Image extracted at x=${ctm[4]}, y=${ctm[5]}`);
          }
        } catch (err) {
          console.log(`[LLM Friendly] pageObjs.get failed: ${err.message}`);
        }
        break;

      case OPS.paintXObject:
        // Generic XObject — could be an image or a form
        try {
          const name = args[0];
          console.log(`[LLM Friendly] paintXObject: name="${name}"`);
          if (typeof pageObjs.has === 'function' && pageObjs.has(name)) {
            const imgData = pageObjs.get(name);
            if (imgData && imgData.data && imgData.width > 0 && imgData.height > 0) {
              console.log(`[LLM Friendly] paintXObject resolved to image: ${imgData.width}x${imgData.height}`);
              images.push({
                imageData: imgData,
                x: ctm[4],
                y: ctm[5],
              });
            }
          }
        } catch {
          // Could be a form XObject, not an image
        }
        break;

      case OPS.paintImageXObjectRepeat:
        try {
          const imgData = pageObjs.get(args[0]);
          if (!imgData || (!imgData.data && !imgData.bitmap)) break;
          const positions = args.slice(3);
          for (let p = 0; p < positions.length; p += 2) {
            images.push({
              imageData: imgData,
              x: ctm[4] + positions[p],
              y: ctm[5] + positions[p + 1],
            });
          }
        } catch {
          // Skip on any resolution failure
        }
        break;

      case OPS.paintInlineImageXObject:
        {
          const imgData = args[0];
          console.log(`[LLM Friendly] paintInlineImageXObject: ${imgData ? `width=${imgData.width}, height=${imgData.height}` : 'null'}`);
          if (imgData && (imgData.data || imgData.bitmap) && imgData.width > 0 && imgData.height > 0) {
            images.push({
              imageData: imgData,
              x: ctm[4],
              y: ctm[5],
            });
          }
        }
        break;

      case OPS.paintInlineImageXObjectGroup:
        {
          const imgData = args[0];
          if (imgData && imgData.data && imgData.width > 0 && imgData.height > 0) {
            for (let m = 1; m < args.length; m++) {
              const transform = args[m];
              if (Array.isArray(transform) && transform.length >= 6) {
                images.push({
                  imageData: imgData,
                  x: ctm[4] + transform[4],
                  y: ctm[5] + transform[5],
                });
              }
            }
          }
        }
        break;

      default:
        break;
    }
  }

  console.log(`[LLM Friendly] processPageOperators: found ${images.length} images`);
  return images;
}

// ── Context anchor extraction ──────────────────────────────────────────────

/**
 * Find the surrounding text (before/after) for an image at a given Y
 * position in PDF user space.
 *
 * Groups textContent items into lines by Y coordinate, then identifies
 * the line(s) immediately above and below the image position.
 *
 * @param {Object} textContent - result of page.getTextContent()
 * @param {number} imageY      - Image Y position in PDF user space
 * @returns {{ beforeText: string, afterText: string }}
 */
function findContextAnchors(textContent, imageY) {
  if (!textContent || !textContent.items || textContent.items.length === 0) {
    return { beforeText: '', afterText: '' };
  }

  // Group text items into lines by Y proximity
  const lines = [];

  for (const item of textContent.items) {
    if (!item.str) continue;
    const y = item.transform[5];
    const x = item.transform[4];
    const str = item.str.trim();
    if (!str) continue;

    // Find or create a line group
    let found = false;
    for (const line of lines) {
      if (Math.abs(line.y - y) < LINE_Y_THRESHOLD) {
        // Insert in X order within the line
        if (x < line.minX) {
          line.str = str + ' ' + line.str;
          line.minX = x;
        } else {
          line.str = line.str + ' ' + str;
        }
        found = true;
        break;
      }
    }
    if (!found) {
      lines.push({ y, str });
    }
  }

  // Sort lines descending by Y (top of page first in PDF user space)
  lines.sort((a, b) => b.y - a.y);

  // Find lines above and below the image
  // In PDF user space: higher Y = higher on page = comes FIRST in reading order
  const beforeLines = []; // Lines above the image (beforeText)
  const afterLines = [];  // Lines below the image (afterText)

  for (const line of lines) {
    if (line.y > imageY) {
      beforeLines.push(line);
    } else {
      afterLines.push(line);
    }
  }

  // Collect up to 2 lines of context in each direction
  const beforeText = beforeLines
    .slice(-2) // Lines closest to the image (bottom of the above-group)
    .map(l => l.str)
    .join(' ')
    .slice(0, 300);

  const afterText = afterLines
    .slice(0, 2) // Lines closest to the image (top of the below-group)
    .map(l => l.str)
    .join(' ')
    .slice(0, 300);

  return { beforeText, afterText };
}

// ── Full image extraction + context ────────────────────────────────────────

/**
 * Attempt to crop an image region from a rendered PDF page canvas.
 *
 * The image position comes from CTM tracking in PDF user space.
 * We convert to canvas coordinates (Y flip) and scale.
 *
 * @param {Object}        page     - PDF.js Page object
 * @param {{x:number, y:number, imageData: {width:number, height:number}}} imgInfo
 * @param {number}        [scale]  - Render scale factor (default 2 for better OCR)
 * @returns {Promise<string|null>} data URL of the cropped region or null
 */
async function extractImageFromPageRender(page, imgInfo, scale = 2) {
  const { x: pdfX, y: pdfY, imageData } = imgInfo;
  const imgW = Math.abs(imageData.width);
  const imgH = Math.abs(imageData.height);

  try {
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.save();

    // Fill white background (OCR works best on white)
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    ctx.restore();

    // Convert PDF user-space → canvas coordinates.
    // In user space Y increases upward; canvas Y increases downward.
    // The image dimensions in user space come from the CTM's scale factors.
    // For CTM [a, b, c, d, e, f], the image box is:
    //   userX = e, userY = f
    //   userW = a, userH = d
    // The args to paintImageXObject give the native image size (width, height),
    // but the CTM tells us the rendered size on the page.
    // We use the smaller of native size × scale vs CTM size × scale to avoid
    // cropping outside the canvas.
    let cropX = pdfX * scale;
    let cropY = (viewport.height - pdfY - imageData.height) * scale;
    let cropW = imageData.width * scale;
    let cropH = imageData.height * scale;

    // Clamp to canvas bounds
    cropX = Math.max(0, Math.round(cropX));
    cropY = Math.max(0, Math.round(cropY));
    cropW = Math.min(Math.round(cropW), canvas.width - cropX);
    cropH = Math.min(Math.round(cropH), canvas.height - cropY);

    if (cropW < 1 || cropH < 1) {
      console.debug(`[LLM Friendly] Crop region too small: ${cropW}x${cropH}`);
      canvas.width = 0;
      return null;
    }

    // Crop
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = cropW;
    cropCanvas.height = cropH;
    const cropCtx = cropCanvas.getContext('2d');
    cropCtx.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

    const dataUrl = cropCanvas.toDataURL('image/png');
    canvas.width = 0;
    cropCanvas.width = 0;
    return dataUrl;
  } catch (err) {
    console.debug(`[LLM Friendly] Page render extraction failed: ${err.message}`);
    return null;
  }
}

/**
 * Open a PDF with PDF.js and extract every embedded image with its
 * page number and surrounding text context anchors.
 *
 * Converts raw image data to data URLs upfront (during extraction) so the
 * OCR pipeline doesn't need access to the PDF Page object.
 *
 * @param {ArrayBuffer} arrayBuffer - Raw PDF bytes
 * @returns {Promise<Array<{dataUrl: string, pageNum: number, beforeText: string, afterText: string}>>}
 */
async function extractImagesWithContext(arrayBuffer) {
  configurePdfWorker();

  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    disableFontFace: true,
    useSystemFonts: false,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
  });

  let pdf;
  try { pdf = await loadingTask.promise; } catch (err) {
    console.error(`[LLM Friendly] pdfjs getDocument failed: ${err.message}`);
    throw err;
  }

  const numPages = pdf.numPages;
  console.log(`[LLM Friendly] PDF has ${numPages} pages`);
  const allImages = [];

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    let page;
    try { page = await pdf.getPage(pageNum); } catch (err) {
      console.error(`[LLM Friendly] getPage(${pageNum}) failed: ${err.message}`);
      continue;
    }

    const [textContent, opList] = await Promise.all([
      page.getTextContent(),
      page.getOperatorList(),
    ]);

    console.log(`[LLM Friendly] Page ${pageNum}: ${textContent.items.length} text items, ${opList.fnArray.length} operators`);

    const rawImages = processPageOperators(opList, page.objs);
    console.log(`[LLM Friendly] Page ${pageNum}: rawImages=${rawImages.length}`);

    // Lazy page render canvas — only created if bitmap extraction fails
    let renderedOnce = false;

    for (const imgInfo of rawImages) {
      const { imageData, y } = imgInfo;

      if (imageData.width < MIN_IMAGE_DIMENSION || imageData.height < MIN_IMAGE_DIMENSION) {
        console.log(`[LLM Friendly] Skipping small image: ${imageData.width}x${imageData.height}`);
        continue;
      }

      // Try bitmap/data URL conversion first
      let dataUrl = await pixelDataToDataURL(imageData);

      // Fallback: render the PDF page and crop the image region
      if (!dataUrl && imageData.bitmap) {
        if (!renderedOnce) {
          console.log(`[LLM Friendly] Rendering page ${pageNum} for image extraction (${imageData.width}x${imageData.height})...`);
          renderedOnce = true;
        }
        dataUrl = await extractImageFromPageRender(page, imgInfo);
      }

      if (!dataUrl) {
        console.debug(`[LLM Friendly] Skipping image at page ${pageNum} (conversion failed)`);
        continue;
      }

      const anchors = findContextAnchors(textContent, y);

      allImages.push({
        dataUrl,
        pageNum,
        x: imgInfo.x,
        y,
        beforeText: anchors.beforeText,
        afterText: anchors.afterText,
      });

      if (allImages.length >= MAX_IMAGES_PER_PDF) {
        console.warn(
          `[LLM Friendly] Reached image cap (${MAX_IMAGES_PER_PDF}) at page ${pageNum}.`
        );
        try { await pdf.destroy(); } catch {}
        return allImages;
      }
    }
  }

  try { await pdf.destroy(); } catch {}

  console.log(`[LLM Friendly] Found ${allImages.length} embedded images in PDF`);
  return allImages;
}

// ── OCR orchestration ──────────────────────────────────────────────────────

/**
 * Run OCR on each extracted image sequentially through the existing
 * offscreen Tesseract pipeline.
 *
 * Images are processed one at a time (serialized) because the offscreen
 * document can only handle one OCR request at a time.
 *
 * @param {Array} imagesWithContext - Array from extractImagesWithContext
 * @returns {Promise<Array<{pageNum: number, imageIndex: number, beforeText: string, afterText: string, ocrText: string}>>}
 */
async function ocrAllImagesSequential(imagesWithContext) {
  const results = [];

  for (let idx = 0; idx < imagesWithContext.length; idx++) {
    const { dataUrl, pageNum, beforeText, afterText } = imagesWithContext[idx];

    if (!dataUrl) {
      console.debug(`[LLM Friendly] Skipping image ${idx + 1} on page ${pageNum} (no data URL)`);
      continue;
    }

    // Synthetic filename — influences the # Title in offscreen OCR output
    const syntheticName = `pdf-image-p${pageNum}-${idx}.png`;

    // Send OCR request through the background service worker
    let ocrResponse = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await withTimeout(
          browser.runtime.sendMessage({
            type: 'CONVERT_IMAGE_BACKGROUND',
            dataUrl,
            fileName: syntheticName,
          }),
          120000 // 2-minute timeout (same as image.js)
        );

        if (response?.markdown) {
          ocrResponse = response.markdown;
          break;
        }

        if (response?.error) {
          throw new Error(response.error);
        }

        throw new Error('Empty OCR response');
      } catch (err) {
        const msg = err.message || '';
        const isTransient =
          msg.includes('Extension context invalidated') ||
          msg.includes('context invalidated') ||
          msg.includes('Could not establish connection') ||
          msg.includes('Receiving end does not exist');

        if (isTransient && attempt < 3) {
          console.warn(
            `[LLM Friendly] OCR attempt ${attempt}/3 for ${syntheticName} failed (SW restart), retrying...`
          );
          await sleep(1000 * attempt);
          continue;
        }

        // Non-transient or last attempt — log and skip this image
        console.warn(`[LLM Friendly] OCR failed for ${syntheticName}: ${msg}`);
        break;
      }
    }

    if (ocrResponse) {
      results.push({
        pageNum,
        imageIndex: idx,
        beforeText,
        afterText,
        ocrText: stripOcrHeader(ocrResponse),
      });
    }

    console.log(
      `[LLM Friendly] OCR ${ocrResponse ? '✓' : '✗'} ` +
      `(${idx + 1}/${imagesWithContext.length}) page ${pageNum}`
    );
  }

  return results;
}

// ── Markdown merging ───────────────────────────────────────────────────────

/**
 * Merge OCR results into the base Markdown using context anchoring.
 *
 * Strategies (tried in order for each OCR result):
 *   1. Fuzzy anchor matching — find beforeText/afterText in the Markdown
 *   2. Page-section fallback — insert at end of the corresponding ## Page N section
 *   3. Document append — append to end of the document
 *
 * Results are processed in reverse page/image order so earlier insertions
 * don't offset the positions of later ones.
 *
 * @param {string} baseMarkdown - The original Markdown from convertPDF()
 * @param {Array}  ocrResults   - Results from ocrAllImagesSequential
 * @returns {string} Augmented Markdown
 */
function mergeOCRIntoMarkdown(baseMarkdown, ocrResults) {
  if (!ocrResults || ocrResults.length === 0) return baseMarkdown;

  let md = baseMarkdown;

  // Sort descending: highest page first, then highest image index first
  const sorted = [...ocrResults].sort((a, b) => {
    if (b.pageNum !== a.pageNum) return b.pageNum - a.pageNum;
    return b.imageIndex - a.imageIndex;
  });

  // Pre-compute once for fuzzy matching
  const normalizedMd = normalizeWhitespace(md);

  const unmatched = [];

  for (const result of sorted) {
    // Strategy 1: fuzzy anchor matching
    const ocrBlock = formatOcrBlock(result.ocrText);
    let inserted = false;

    // Try beforeText matching
    if (result.beforeText) {
      const anchor = extractLastWords(result.beforeText, ANCHOR_WORD_COUNT);
      const normalizedAnchor = normalizeWhitespace(anchor);
      if (normalizedAnchor) {
        const matchIdx = normalizedMd.indexOf(normalizedAnchor);
        if (matchIdx !== -1) {
          // Find the corresponding position in the original (non-normalized) markdown
          // by walking forward through md matching the found words
          const originalIdx = findOriginalIndex(md, normalizedAnchor, matchIdx);
          if (originalIdx !== -1) {
            // Find end of the matched text line
            const endOfLine = md.indexOf('\n', originalIdx);
            const insertPos = endOfLine !== -1 ? endOfLine + 1 : md.length;
            md = md.slice(0, insertPos) + ocrBlock + '\n' + md.slice(insertPos);
            inserted = true;
          }
        }
      }
    }

    if (!inserted && result.afterText) {
      // Try afterText matching — insert BEFORE the matched text
      const anchor = extractFirstWords(result.afterText, ANCHOR_WORD_COUNT);
      const normalizedAnchor = normalizeWhitespace(anchor);
      if (normalizedAnchor) {
        const matchIdx = normalizedMd.indexOf(normalizedAnchor);
        if (matchIdx !== -1) {
          const originalIdx = findOriginalIndex(md, normalizedAnchor, matchIdx);
          if (originalIdx !== -1) {
            md = md.slice(0, originalIdx) + ocrBlock + '\n\n' + md.slice(originalIdx);
            inserted = true;
          }
        }
      }
    }

    if (!inserted) {
      unmatched.push(result);
    }
  }

  // Strategy 2: page-section fallback for unmatched results
  if (unmatched.length > 0) {
    const pageSections = findPageSections(md);

    // Group unmatched results by page
    const byPage = {};
    for (const r of unmatched) {
      (byPage[r.pageNum] ||= []).push(r);
    }

    // Insert at the end of each matching page section (process in reverse)
    const sortedPageNums = Object.keys(byPage)
      .map(Number)
      .sort((a, b) => b - a);

    for (const pageNum of sortedPageNums) {
      const section = pageSections.find(s => s.page === pageNum);
      const resultsForPage = byPage[pageNum];
      if (!resultsForPage) continue;

      const ocrBlocks = resultsForPage.map(r => formatOcrBlock(r.ocrText)).join('\n');

      if (section) {
        // Insert before the next section OR at the end of the string
        md = md.slice(0, section.end) + '\n' + ocrBlocks + '\n' + md.slice(section.end);
      } else {
        // Page section not found in markdown — prepend a new one
        // Find the section that would come before this page and insert after it
        const prevSection = [...pageSections]
          .reverse()
          .find(s => s.page < pageNum);
        if (prevSection) {
          md = md.slice(0, prevSection.end) + `\n## Page ${pageNum}\n\n${ocrBlocks}\n` + md.slice(prevSection.end);
        } else {
          // No sections at all — will be caught by Strategy 3 below
        }
      }
    }
  }

  // Strategy 3: any OCR results whose text is still not in the markdown
  // (failed Strategy 1 and either wasn't handled by Strategy 2 or still
  // wasn't found in the string) get appended at the end.
  const seenText = new Set();
  const remaining = ocrResults.filter(r => {
    const trimmed = r.ocrText.trim();
    if (!trimmed || seenText.has(trimmed)) return false;
    if (md.includes(trimmed)) return false; // already placed
    seenText.add(trimmed);
    return true;
  });

  if (remaining.length > 0) {
    md += '\n\n---\n\n### OCR Text\n\n' +
      remaining.map(r => formatOcrBlock(r.ocrText)).join('\n\n');
  }

  return md;
}

/**
 * Format OCR text as a Markdown code block.
 */
function formatOcrBlock(text) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return '\n```text\n' + trimmed + '\n```\n';
}

/**
 * Find the position in the original (non-normalized) markdown string that
 * corresponds to a normalized anchor string starting at the given index
 * in the normalized markdown.
 *
 * Walks through both strings in parallel counting whitespace-compressed
 * characters to determine the original position.
 *
 * @param {string} originalMd
 * @param {string} normalizedAnchor
 * @param {number} normalizedIndex  - Position of anchor in normalized whitespace string
 * @returns {number} Position in originalMd, or -1 if not found
 */
function findOriginalIndex(originalMd, normalizedAnchor, normalizedIndex) {
  // Simple approach: search for the anchor directly in the original markup
  // by collapsing whitespace in the search region
  const searchStart = Math.max(0, normalizedIndex - 20); // 20 char margin
  const searchEnd = normalizedIndex + normalizedAnchor.length + 20;
  const region = originalMd.slice(searchStart, searchEnd);
  const normalizedRegion = normalizeWhitespace(region);

  // Find where our anchor lands in the normalized region
  const anchorInRegion = normalizedRegion.indexOf(normalizedAnchor);
  if (anchorInRegion === -1) return -1;

  // Walk forward through the region to find the corresponding original offset
  let regionCharIdx = 0;
  let originalCharIdx = searchStart;
  let anchorCharIdx = 0;

  while (regionCharIdx < region.length && anchorCharIdx < anchorInRegion) {
    if (/\s/.test(region[regionCharIdx])) {
      // Skip whitespace in region but only advance anchor if we're also
      // in whitespace in the normalized version
      regionCharIdx++;
      originalCharIdx++;
    } else {
      regionCharIdx++;
      originalCharIdx++;
      anchorCharIdx++;
    }
  }

  // Skip any remaining whitespace to get to the start of the anchor
  while (regionCharIdx < region.length && /\s/.test(region[regionCharIdx])) {
    regionCharIdx++;
    originalCharIdx++;
  }

  return originalCharIdx;
}

/**
 * Find ## Page N section boundaries in the markdown.
 *
 * @param {string} md
 * @returns {Array<{page: number, start: number, end: number}>}
 */
function findPageSections(md) {
  const sections = [];
  const regex = /^## Page (\d+)$/gm;
  let match;
  let lastIndex = 0;
  let lastPage = 0;

  while ((match = regex.exec(md)) !== null) {
    if (lastPage > 0) {
      sections.push({
        page: lastPage,
        start: lastIndex,
        end: match.index,
      });
    }
    lastPage = parseInt(match[1], 10);
    lastIndex = match.index;
  }

  // Last section goes to end of string
  if (lastPage > 0) {
    sections.push({
      page: lastPage,
      start: lastIndex,
      end: md.length,
    });
  }

  return sections;
}

// ── Main export ────────────────────────────────────────────────────────────

/**
 * Augment a PDF's Markdown output by extracting embedded images, OCRing
 * them, and merging the OCR text into the Markdown at context-appropriate
 * positions.
 *
 * The existing `convertPDF()` function is called internally and its output
 * is the starting point. No modification to `convertPDF()` is made.
 *
 * @param {File} file - The PDF file to process
 * @returns {Promise<string>} Augmented Markdown
 */
export async function augmentPDF(file, enableOCR = true) {
  console.time('[LLM Friendly] PDF augmentation');

  // Step 1: Generate base Markdown (unchanged pipeline)
  const baseMarkdown = await convertPDF(file);
  console.log('[LLM Friendly] Base Markdown generated');

  // Fast path: OCR disabled — return text-only Markdown
  if (!enableOCR) {
    console.log('[LLM Friendly] OCR disabled — returning text-only Markdown');
    console.timeEnd('[LLM Friendly] PDF augmentation');
    return baseMarkdown;
  }

  // Step 2: Extract embedded images with context anchors
  const arrayBuffer = await file.arrayBuffer();
  let imagesWithContext;
  try {
    imagesWithContext = await extractImagesWithContext(arrayBuffer);
  } catch (err) {
    // Image extraction failed — return base Markdown without augmentation
    console.warn('[LLM Friendly] Image extraction failed:', err.message);
    console.timeEnd('[LLM Friendly] PDF augmentation');
    return baseMarkdown;
  }

  // No images found — fast path
  if (imagesWithContext.length === 0) {
    console.log('[LLM Friendly] No embedded images found — returning base Markdown');
    console.timeEnd('[LLM Friendly] PDF augmentation');
    return baseMarkdown;
  }

  console.log(`[LLM Friendly] Extracted ${imagesWithContext.length} images for OCR`);

  // Step 3: OCR all images (sequentially)
  let ocrResults;
  try {
    ocrResults = await ocrAllImagesSequential(imagesWithContext);
  } catch (err) {
    // OCR failed entirely — return base Markdown
    console.warn('[LLM Friendly] OCR pipeline failed:', err.message);
    console.timeEnd('[LLM Friendly] PDF augmentation');
    return baseMarkdown;
  }

  if (ocrResults.length === 0) {
    console.log('[LLM Friendly] No OCR results obtained — returning base Markdown');
    console.timeEnd('[LLM Friendly] PDF augmentation');
    return baseMarkdown;
  }

  // Step 4: Merge OCR text into Markdown
  const augmentedMarkdown = mergeOCRIntoMarkdown(baseMarkdown, ocrResults);

  console.timeEnd('[LLM Friendly] PDF augmentation');
  return augmentedMarkdown;
}
