import { normalizeToUint8Array } from './file-bytes.js';

const MIME_BY_EXT = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  html: 'text/html',
  htm: 'text/html',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  zip: 'application/zip',
};

export function mimeTypeForFileName(fileName) {
  const ext = fileName.toLowerCase().split('.').pop();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * Build a real File object from raw bytes (ArrayBuffer, TypedArray, number[],
 * or base64 string).
 */
export function fileFromBytes(fileName, fileData) {
  const bytes = normalizeToUint8Array(fileData);
  return new File([bytes], fileName, {
    type: mimeTypeForFileName(fileName),
    lastModified: Date.now(),
  });
}
