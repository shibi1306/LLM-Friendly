/**
 * Read file bytes into an extension-owned ArrayBuffer / Uint8Array.
 *
 * Page-origin File/Blob objects in Firefox content scripts can yield
 * Xray-wrapped ArrayBuffers that fail `instanceof ArrayBuffer` checks and
 * throw "Permission denied to access property constructor" when copied via
 * `new Uint8Array(xrayBuffer)`.
 *
 * FileReader copies bytes into an extension-owned buffer and avoids Xray.
 * For Firefox extension messaging we also expose base64 helpers — typed
 * arrays can arrive corrupted/`{}` through some message paths.
 */

function readViaFileReader(file, readAs) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    if (readAs === 'dataurl') {
      reader.readAsDataURL(file);
    } else {
      reader.readAsArrayBuffer(file);
    }
  });
}

function isFirefoxContentScript() {
  try {
    return typeof window !== 'undefined' && typeof window.wrappedJSObject !== 'undefined';
  } catch {
    return false;
  }
}

/** Copy bytes one-by-one into a fresh Uint8Array (avoids Xray constructor traps). */
export function copyToUint8Array(source) {
  const view = source instanceof Uint8Array
    ? source
    : new Uint8Array(source);
  const out = new Uint8Array(view.length);
  for (let i = 0; i < view.length; i++) out[i] = view[i];
  return out;
}

/**
 * Normalize any messaging payload shape into an owned Uint8Array.
 * Accepts ArrayBuffer, TypedArray, number[], or base64 string.
 */
export function normalizeToUint8Array(fileData) {
  if (fileData == null) {
    throw new Error('Missing file data');
  }

  if (typeof fileData === 'string') {
    return base64ToUint8Array(fileData);
  }

  if (fileData instanceof ArrayBuffer) {
    return copyToUint8Array(fileData);
  }

  if (ArrayBuffer.isView(fileData)) {
    return copyToUint8Array(
      new Uint8Array(fileData.buffer, fileData.byteOffset, fileData.byteLength)
    );
  }

  if (Array.isArray(fileData)) {
    return Uint8Array.from(fileData);
  }

  // Structured-clone / JSON footgun: ArrayBuffer became a plain object
  if (typeof fileData === 'object' && fileData.length != null) {
    const len = Number(fileData.length);
    if (Number.isFinite(len) && len >= 0) {
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i++) out[i] = fileData[i] & 0xff;
      return out;
    }
  }

  throw new Error(`Unsupported file data type: ${Object.prototype.toString.call(fileData)}`);
}

export function arrayBufferToBase64(buffer) {
  const bytes = normalizeToUint8Array(buffer);
  // Avoid spread-arg limits on large files
  const chunk = 0x2000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    let part = '';
    for (let j = 0; j < slice.length; j++) part += String.fromCharCode(slice[j]);
    binary += part;
  }
  return btoa(binary);
}

export function base64ToUint8Array(base64) {
  const cleaned = String(base64).replace(/^data:[^;]+;base64,/, '');
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function readFileArrayBuffer(file) {
  // Firefox content scripts: always FileReader — avoids Xray ArrayBuffers
  if (isFirefoxContentScript()) {
    const raw = await readViaFileReader(file, 'arraybuffer');
    return copyToUint8Array(raw).buffer;
  }

  try {
    const raw = await file.arrayBuffer();
    return copyToUint8Array(raw).buffer;
  } catch {
    const raw = await readViaFileReader(file, 'arraybuffer');
    return copyToUint8Array(raw).buffer;
  }
}

export async function readFileUint8Array(file) {
  return normalizeToUint8Array(await readFileArrayBuffer(file));
}

export async function readFileAsBase64(file) {
  return arrayBufferToBase64(await readFileArrayBuffer(file));
}

/**
 * Re-wrap a possibly page-origin File as an extension-owned File.
 */
export async function cloneExtensionFile(file) {
  const bytes = await readFileUint8Array(file);
  return new File([bytes], file.name, {
    type: file.type || 'application/octet-stream',
    lastModified: file.lastModified ?? Date.now(),
  });
}
