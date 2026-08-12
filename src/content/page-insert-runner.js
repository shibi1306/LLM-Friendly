/**
 * Runs in the page MAIN world (via browser.scripting.executeScript).
 * Payload is set on window.__LLM_FRIENDLY_INSERT__ immediately before this file runs.
 *
 * Uses paste-only on the chat input — same as Chrome. Do not set files on
 * input[type=file] or fire drop events; that triggers duplicate-upload errors.
 */
(function () {
  const data = window.__LLM_FRIENDLY_INSERT__;
  delete window.__LLM_FRIENDLY_INSERT__;
  if (!data) return;

  const selector = data.selector || '[contenteditable="true"], textarea';
  let files;

  if (data.mode === 'multi' && Array.isArray(data.files)) {
    files = data.files.map(function (f) {
      return new File([f.markdown], f.fileName, { type: 'text/markdown' });
    });
  } else if (data.mode === 'multi-blob' && Array.isArray(data.files)) {
    files = data.files.map(function (f) {
      const binary = atob(f.content);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new File([bytes], f.fileName || 'file', {
        type: f.mimeType || 'application/octet-stream',
      });
    });
  } else if (data.mode === 'blob') {
    const binary = atob(data.content);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    files = [new File([bytes], data.fileName || 'file', {
      type: data.mimeType || 'application/octet-stream',
    })];
  } else {
    files = [new File([data.content], data.fileName || 'converted.md', { type: 'text/markdown' })];
  }

  let input = document.activeElement;
  if (
    !input ||
    input === document.body ||
    (!input.matches('textarea, input, [contenteditable]') && !input.closest('[contenteditable]'))
  ) {
    input = document.querySelector(selector);
  }
  if (!input) return;

  if (!input.hasAttribute('contenteditable') && input.closest('[contenteditable]')) {
    input = input.closest('[contenteditable]');
  }

  input.focus();

  const dt = new DataTransfer();
  files.forEach(function (f) { dt.items.add(f); });

  const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
  const cd = ev.clipboardData;
  if (cd) {
    files.forEach(function (f) { cd.items.add(f); });
    input.dispatchEvent(ev);
    return;
  }

  input.dispatchEvent(new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  }));
})();
