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
 * Check whether a conversion result is a zip-archive multi-file result.
 */
export function isZipArchive(result) {
  return result && typeof result === 'object' && result._type === 'zip-archive';
}
