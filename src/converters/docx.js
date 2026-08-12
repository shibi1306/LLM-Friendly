import mammoth from 'mammoth';
import TurndownService from 'turndown';
import { readFileArrayBuffer } from '../utils/file-bytes.js';

const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '_',
});

// Preserve table formatting
turndown.keep(['table', 'thead', 'tbody', 'tr', 'td', 'th']);

export async function convertDOCX(file) {
  const arrayBuffer = await readFileArrayBuffer(file);

  // Browser mammoth accepts `arrayBuffer`; the Node build only accepts `buffer`.
  // Prefer Buffer when available so unit tests (and any Node tooling) work.
  const mammothInput = typeof Buffer !== 'undefined'
    ? { buffer: Buffer.from(new Uint8Array(arrayBuffer)) }
    : { arrayBuffer };

  // Let mammoth produce data URLs normally.
  // augmentOfficeMarkdown will strip them and replace with inline OCR results.
  const result = await mammoth.convertToHtml(mammothInput);

  const markdown = turndown.turndown(result.value);
  const title = file.name.replace(/\.[^.]+$/, '');

  const warnings = result.messages
    .filter(m => m.type === 'warning')
    .map(m => `> ⚠️ ${m.message}`)
    .join('\n');

  return `# ${title}\n\n${markdown}\n${warnings ? '\n---\n\n' + warnings + '\n' : ''}`;
}
