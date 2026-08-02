/**
 * Firefox converter bridge — creates a hidden converter iframe on demand
 * (never at startup — loading the heavy converter stack immediately was
 * crashing the background page process).
 */

export function createConverterBridge({ hasOffscreenAPI }) {
  let ready = false;
  let readyWaiters = [];
  let frame = null;
  let mounting = null;
  const pending = new Map();
  let nextId = 1;

  function notifyReady() {
    ready = true;
    const waiters = readyWaiters;
    readyWaiters = [];
    waiters.forEach(resolve => resolve());
  }

  function waitForReady(timeoutMs = 60000) {
    if (ready) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        readyWaiters = readyWaiters.filter(w => w !== onReady);
        reject(new Error('Converter iframe failed to start'));
      }, timeoutMs);

      function onReady() {
        clearTimeout(timer);
        resolve();
      }

      readyWaiters.push(onReady);

      if (frame?.contentWindow) {
        try {
          frame.contentWindow.postMessage({ type: 'CONVERTER_PING' }, '*');
        } catch {
          // ignore
        }
      }
    });
  }

  function mountFrame() {
    if (frame && frame.isConnected) return frame;
    if (typeof document === 'undefined' || !document.body) {
      throw new Error('Converter iframe requires a background page');
    }

    frame = document.getElementById('llm-friendly-converter');
    if (!frame) {
      frame = document.createElement('iframe');
      frame.id = 'llm-friendly-converter';
      frame.src = browser.runtime.getURL('converter.html');
      frame.hidden = true;
      frame.setAttribute('aria-hidden', 'true');
      document.body.appendChild(frame);
      console.log('[LLM Friendly] Converter iframe mounted');
    }
    return frame;
  }

  async function ensureConverterTab() {
    if (ready && frame?.contentWindow) return;

    if (!mounting) {
      mounting = (async () => {
        if (!frame?.isConnected) ready = false;
        mountFrame();
        await waitForReady();
      })().finally(() => {
        mounting = null;
      });
    }
    await mounting;
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'CONVERTER_READY' || data.type === 'CONVERTER_PONG') {
        notifyReady();
        return;
      }

      if (
        (data.type === 'CONVERT_RESULT' || data.type === 'OCR_RESULT' || data.type === 'LANG_RESULT')
        && data.requestId != null
      ) {
        const entry = pending.get(data.requestId);
        if (!entry) return;
        pending.delete(data.requestId);
        clearTimeout(entry.timer);
        if (data.error) {
          entry.reject(new Error(data.error));
        } else {
          entry.resolve(data);
        }
      }
    });
  }

  browser.runtime.onMessage.addListener((message) => {
    if (message?.type === 'CONVERTER_READY') {
      notifyReady();
    }
  });

  function postRequest(type, fields, timeoutMs = 5 * 60 * 1000) {
    return (async () => {
      await ensureConverterTab();
      if (!frame?.contentWindow) {
        throw new Error('Converter iframe is missing');
      }

      const requestId = nextId++;
      const conversionId = fields.conversionId || null;
      const payload = { type, requestId, ...fields };

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error('Converter timed out'));
        }, timeoutMs);

        pending.set(requestId, { resolve, reject, timer, conversionId });

        try {
          frame.contentWindow.postMessage(payload, '*');
        } catch (err) {
          clearTimeout(timer);
          pending.delete(requestId);
          ready = false;
          frame = null;
          reject(err);
        }
      });
    })();
  }

  function cancel(conversionId) {
    const toCancel = [];
    for (const [requestId, entry] of pending.entries()) {
      if (!conversionId || entry.conversionId === conversionId) {
        toCancel.push([requestId, entry]);
      }
    }

    for (const [requestId, entry] of toCancel) {
      pending.delete(requestId);
      clearTimeout(entry.timer);
      const err = new Error('Conversion cancelled');
      err.name = 'AbortError';
      entry.reject(err);
    }

    if (frame?.contentWindow && toCancel.length > 0) {
      try {
        frame.contentWindow.postMessage({
          type: 'CANCEL_CONVERT',
          conversionId: conversionId || null,
        }, '*');
      } catch {
        // ignore
      }
    }

    return { cancelled: toCancel.length };
  }

  async function convertFile(message) {
    if (hasOffscreenAPI()) {
      throw new Error('Converter page is only used on Firefox');
    }
    return postRequest('RUN_CONVERT_FILE', {
      fileName: message.fileName,
      // Prefer base64 (survives messaging); keep fileData for older callers
      fileBase64: message.fileBase64,
      fileData: message.fileData,
      enableOCR: message.enableOCR,
      conversionId: message.conversionId,
    });
  }

  async function runOcr(message) {
    if (hasOffscreenAPI()) {
      throw new Error('Converter OCR is only used on Firefox');
    }
    return postRequest('RUN_OCR', {
      dataUrl: message.dataUrl,
      fileName: message.fileName,
      language: message.language,
    });
  }

  async function downloadLangPack(message) {
    if (hasOffscreenAPI()) {
      throw new Error('Converter lang download is only used on Firefox');
    }
    return postRequest('RUN_DOWNLOAD_LANG', {
      language: message.language,
    }, 10 * 60 * 1000);
  }

  return {
    convertFile,
    runOcr,
    downloadLangPack,
    ensureConverterTab,
    cancel,
    reset: () => {
      ready = false;
      frame = null;
    },
  };
}
