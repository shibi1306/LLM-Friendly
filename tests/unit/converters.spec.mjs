import { test, expect } from '@playwright/test';
import { installBrowserPolyfillAsync } from '../helpers/polyfill.mjs';
import { ensureFixtures, loadFixtureFile } from '../helpers/fixtures.mjs';

test.beforeAll(async () => {
  ensureFixtures();
  await installBrowserPolyfillAsync();
});

test.describe('Layer 1 — Converter unit tests', () => {
  test('HTML → Markdown', async () => {
    const { convertHTML } = await import('../../src/converters/html.js');
    const md = await convertHTML(loadFixtureFile('sample.html'));
    expect(md).toContain('# sample');
    expect(md).toMatch(/Hello HTML/i);
    expect(md).toMatch(/bold/i);
  });

  test('TXT → Markdown', async () => {
    const { convertText } = await import('../../src/converters/text.js');
    const md = await convertText(loadFixtureFile('sample.txt'));
    expect(md).toContain('# sample');
    expect(md).toContain('Hello plain text file');
  });

  test('CSV → Markdown table (text + xlsx paths)', async () => {
    const { convertText } = await import('../../src/converters/text.js');
    const { convertXLSX } = await import('../../src/converters/xlsx.js');
    const viaText = await convertText(loadFixtureFile('sample.csv'));
    expect(viaText).toContain('| Name | Score |');
    expect(viaText).toContain('| Alice | 10 |');
    const viaXlsx = await convertXLSX(loadFixtureFile('sample.csv'));
    expect(viaXlsx).toContain('Alice');
    expect(viaXlsx).toContain('10');
  });

  test('Markdown generation from HTML (Turndown)', async () => {
    const { convertHTML } = await import('../../src/converters/html.js');
    const md = await convertHTML(loadFixtureFile('sample.html'));
    expect(md).toMatch(/^#\s/m);
    expect(md).toMatch(/\*\*|__/); // bold from <strong>
  });

  test('JSON → fenced Markdown', async () => {
    const { convertFile } = await import('../../src/converters/index.js');
    const md = await convertFile(loadFixtureFile('sample.json'), { enableOCR: false });
    expect(md).toContain('```json');
    expect(md).toContain('"hello"');
  });

  test('Markdown passthrough', async () => {
    const { convertText } = await import('../../src/converters/text.js');
    const md = await convertText(loadFixtureFile('sample.md'));
    expect(md).toContain('# Already Markdown');
  });

  test('XLSX → Markdown table', async () => {
    const { convertXLSX } = await import('../../src/converters/xlsx.js');
    const md = await convertXLSX(loadFixtureFile('sample.xlsx'));
    expect(md).toContain('# sample');
    expect(md).toContain('Alice');
    expect(md).toContain('10');
  });

  test('DOCX → Markdown', async () => {
    const { convertDOCX } = await import('../../src/converters/docx.js');
    const md = await convertDOCX(loadFixtureFile('sample.docx'));
    expect(md).toContain('# sample');
    expect(md).toMatch(/Hello DOCX Test/i);
  });

  test('PPTX → Markdown slides', async () => {
    const { convertPPTX } = await import('../../src/converters/pptx.js');
    const md = await convertPPTX(loadFixtureFile('sample.pptx'));
    expect(md).toContain('# sample');
    expect(md).toMatch(/Slide 1/i);
    expect(md).toMatch(/Hello PPTX Slide/i);
  });

  test('PDF → Markdown (text extract)', async () => {
    const { convertPDF } = await import('../../src/converters/pdf.js');
    const md = await convertPDF(loadFixtureFile('sample.pdf'));
    expect(md).toContain('# sample');
    // Helvetica embedded string should survive text extraction
    expect(md.toLowerCase()).toContain('hello');
  });

  test('Image OCR uses ocrHandler (mocked)', async () => {
    const { convertImage } = await import('../../src/converters/image.js');
    const md = await convertImage(loadFixtureFile('sample.png'), {
      ocrHandler: async ({ fileName }) => ({
        markdown: `# ${fileName}\n\nMOCK_OCR_TEXT\n`,
      }),
    });
    expect(md).toContain('MOCK_OCR_TEXT');
    expect(md).toContain('sample');
  });

  test('ZIP extract + convert PDFs/images', async () => {
    const { convertFile, isZipArchive } = await import('../../src/converters/index.js');
    const result = await convertFile(loadFixtureFile('sample.zip'), {
      enableOCR: false,
      ocrHandler: async ({ fileName }) => ({
        markdown: `# ${fileName}\n\nimage-ok\n`,
      }),
    });
    expect(isZipArchive(result)).toBeTruthy();
    expect(result.subFiles.length).toBeGreaterThanOrEqual(1);
    expect(result.markdown).toBeTruthy();
    const names = result.subFiles.map(s => s.originalName || s.fileName).join(' ');
    expect(names.toLowerCase()).toMatch(/pdf|png|hello|pixel/);
  });

  test('convertFilesBatch builds multi-file result', async () => {
    const { convertFilesBatch, isZipArchive } = await import('../../src/converters/index.js');
    const result = await convertFilesBatch(
      [loadFixtureFile('sample.html'), loadFixtureFile('sample.txt')],
      { enableOCR: false }
    );
    expect(isZipArchive(result)).toBeTruthy();
    expect(result._type).toBe('multi-file');
    expect(result.subFiles.length).toBe(2);
    expect(result.markdown).toContain('Hello HTML');
    expect(result.markdown).toContain('Hello plain text');
  });

  test('paste-style multi-file batch (3 mixed types)', async () => {
    const { convertFilesBatch, isZipArchive } = await import('../../src/converters/index.js');
    const result = await convertFilesBatch(
      [
        loadFixtureFile('sample.txt'),
        loadFixtureFile('sample.html'),
        loadFixtureFile('sample.json'),
      ],
      { enableOCR: false }
    );
    expect(isZipArchive(result)).toBeTruthy();
    expect(result._type).toBe('multi-file');
    expect(result.subFiles.length).toBe(3);
    expect(result.archiveName).toBe('3-files');
    expect(result.markdown).toMatch(/note|sample|Hello|hello/i);
  });

  test('isSupported covers expected extensions', async () => {
    const { isSupported } = await import('../../src/converters/index.js');
    for (const name of [
      'a.pdf', 'a.docx', 'a.xlsx', 'a.csv', 'a.pptx', 'a.html',
      'a.txt', 'a.json', 'a.png', 'a.jpg', 'a.zip',
    ]) {
      expect(isSupported(name), name).toBe(true);
    }
    expect(isSupported('a.exe')).toBe(false);
  });
});
