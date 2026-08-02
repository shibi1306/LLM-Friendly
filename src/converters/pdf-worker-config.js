import { GlobalWorkerOptions } from 'pdfjs-dist/build/pdf.js';

let configured = false;

/**
 * Point PDF.js at the bundled worker script.
 * Firefox PDF conversion runs in the background page (not the content
 * script), so a real Web Worker is safe there. Chrome converts in the
 * content script with the same worker file.
 */
export function configurePdfWorker() {
  if (configured) return;

  GlobalWorkerOptions.workerSrc = browser.runtime.getURL('pdf.worker.js');
  configured = true;
}
