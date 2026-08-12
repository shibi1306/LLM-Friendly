import { convertPDF } from './pdf.js';
import { augmentPDF } from './pdf-augment.js';
import { convertDOCX } from './docx.js';
import { augmentOfficeMarkdown } from './office-media.js';
import { convertXLSX } from './xlsx.js';
import { convertHTML } from './html.js';
import { convertPPTX } from './pptx.js';
import { convertText } from './text.js';
import { convertImage } from './image.js';
import { convertZip } from './zip.js';

const SUPPORTED_EXTENSIONS = [
  'pdf', 'docx', 'doc', 'xlsx', 'xls', 'csv',
  'pptx', 'ppt', 'html', 'htm', 'txt',
  'json', 'png', 'jpg', 'jpeg', 'gif',
  'webp', 'bmp', 'zip',
];

export function isSupported(filename) {
  const ext = filename.toLowerCase().split('.').pop();
  return SUPPORTED_EXTENSIONS.includes(ext);
}

export function getSupportedExtensions() {
  return SUPPORTED_EXTENSIONS;
}

export async function convertFile(file, options = {}) {
  if (options.signal?.aborted) {
    const err = new Error('Conversion cancelled');
    err.name = 'AbortError';
    throw err;
  }

  const enableOCR = options.enableOCR !== false; // default true
  const ext = file.name.toLowerCase().split('.').pop();
  switch (ext) {
    case 'pdf':
      return augmentPDF(file, enableOCR, options);
    case 'docx':
    case 'doc':
      return augmentOfficeMarkdown(file, await convertDOCX(file), 'word/media/', enableOCR, options);
    case 'xlsx':
    case 'xls':
    case 'csv':
      return augmentOfficeMarkdown(file, await convertXLSX(file), 'xl/media/', enableOCR, options);
    case 'pptx':
    case 'ppt':
      return augmentOfficeMarkdown(file, await convertPPTX(file), 'ppt/media/', enableOCR, options);
    case 'html':
    case 'htm':
      return convertHTML(file);
    case 'json':
      return convertJSON(file);
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'bmp':
      return convertImage(file, options);
    case 'zip':
      return convertZip(file, options);
    default:
      return convertText(file);
  }
}

async function convertJSON(file) {
  const text = await file.text();
  const title = file.name.replace(/\.[^.]+$/, '');
  try {
    const formatted = JSON.stringify(JSON.parse(text), null, 2);
    return `# ${title}\n\n\`\`\`json\n${formatted}\n\`\`\`\n`;
  } catch {
    return `# ${title}\n\n\`\`\`\n${text}\n\`\`\`\n`;
  }
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Check whether a conversion result is a multi-file archive (ZIP or batch paste/drop).
 */
export function isZipArchive(result) {
  return result && typeof result === 'object'
    && (result._type === 'zip-archive' || result._type === 'multi-file');
}

/**
 * Convert several files and return a ZIP-shaped multi-file result so the
 * overlay/popup can reuse the sub-file list + Insert All UI.
 *
 * @param {File[]} files
 * @param {Object} [options]
 * @param {(file: File) => Promise<string|Object>} [options.convertOne]
 * @param {AbortSignal} [options.signal]
 */
export async function convertFilesBatch(files, options = {}) {
  if (!files?.length) {
    throw new Error('No files to convert');
  }

  if (files.length === 1) {
    const convertOne = options.convertOne || ((f) => convertFile(f, options));
    return convertOne(files[0]);
  }

  const convertOne = options.convertOne || ((f) => convertFile(f, options));
  const subFiles = [];
  const combinedParts = [`# ${files.length} files\n\n`];
  const failures = [];

  for (const file of files) {
    if (options.signal?.aborted) {
      const err = new Error('Conversion cancelled');
      err.name = 'AbortError';
      throw err;
    }

    try {
      const result = await convertOne(file);

      if (isZipArchive(result)) {
        for (const sf of result.subFiles || []) {
          if (sf.success === false) continue;
          subFiles.push({
            ...sf,
            originalName: sf.originalName || `${file.name}/${sf.fileName}`,
            success: true,
          });
          combinedParts.push(`## ${sf.originalName || sf.fileName}\n\n${sf.markdown}\n\n`);
        }
        continue;
      }

      if (typeof result !== 'string' || !result.trim()) {
        throw new Error('Empty conversion result');
      }

      const mdFileName = file.name.replace(/\.[^.]+$/, '') + '.md';
      const words = result.trim().split(/\s+/).filter(Boolean).length;
      const entry = {
        fileName: mdFileName,
        originalName: file.name,
        markdown: result,
        wordCount: words,
        charCount: result.length,
        success: true,
      };
      subFiles.push(entry);
      combinedParts.push(`## ${entry.originalName}\n\n${entry.markdown}\n\n`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      const reason = err?.message || 'Conversion failed';
      console.warn(`[LLM Friendly] Skipping failed batch entry ${file.name}: ${reason}`);
      failures.push(`${file.name}: ${reason}`);
    }
  }

  if (subFiles.length === 0) {
    throw new Error(
      `None of the ${files.length} file(s) could be converted.` +
      (failures[0] ? ` First error — ${failures[0]}` : '')
    );
  }

  const totalWords = subFiles.reduce((s, f) => s + (f.wordCount || 0), 0);
  const totalChars = subFiles.reduce((s, f) => s + (f.charCount || 0), 0);

  return {
    _type: 'multi-file',
    archiveName: `${files.length}-files`,
    subFiles,
    markdown: combinedParts.join(''),
    wordCount: totalWords,
    charCount: totalChars,
  };
}
