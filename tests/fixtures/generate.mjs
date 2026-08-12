/**
 * Generate minimal test fixtures for converter unit tests.
 * Run: node tests/fixtures/generate.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { zipSync } from 'fflate';
import * as XLSX from 'xlsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'files');

fs.mkdirSync(outDir, { recursive: true });

function write(name, data) {
  const p = path.join(outDir, name);
  fs.writeFileSync(p, data);
  console.log('wrote', name, `(${data.length || data.byteLength} bytes)`);
}

// ── PDF ──────────────────────────────────────────────────────────────
const pdf = `%PDF-1.4
1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj
2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj
3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources<< /Font<< /F1 5 0 R >> >> >>endobj
4 0 obj<< /Length 55 >>stream
BT /F1 24 Tf 50 80 Td (Hello PDF Test) Tj ET
endstream
endobj
5 0 obj<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>endobj
xref
0 6
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
0000000266 00000 n 
0000000371 00000 n 
trailer<< /Size 6 /Root 1 0 R >>
startxref
448
%%EOF
`;
write('sample.pdf', Buffer.from(pdf));

// ── HTML / TXT / CSV / JSON / MD ─────────────────────────────────────
write('sample.html', Buffer.from(`<!DOCTYPE html><html><body><h1>Hello HTML</h1><p>Paragraph <strong>bold</strong>.</p></body></html>`));
write('sample.txt', Buffer.from('Hello plain text file.\nLine two.'));
write('sample.csv', Buffer.from('Name,Score\nAlice,10\nBob,20\n'));
write('sample.json', Buffer.from(JSON.stringify({ hello: 'world', n: 42 }, null, 2)));
write('sample.md', Buffer.from('# Already Markdown\n\nKeep me as-is.\n'));

// ── DOCX (minimal OOXML) ─────────────────────────────────────────────
const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Hello DOCX Test</w:t></w:r></w:p>
  </w:body>
</w:document>`;
const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
write('sample.docx', Buffer.from(zipSync({
  '[Content_Types].xml': new TextEncoder().encode(contentTypes),
  '_rels/.rels': new TextEncoder().encode(rels),
  'word/document.xml': new TextEncoder().encode(docXml),
})));

// ── XLSX ────────────────────────────────────────────────────────────
const wb = XLSX.utils.book_new();
const ws = XLSX.utils.aoa_to_sheet([
  ['Name', 'Score'],
  ['Alice', 10],
  ['Bob', 20],
]);
XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
write('sample.xlsx', XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));

// ── PPTX (minimal) ───────────────────────────────────────────────────
const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree>
    <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
    <p:grpSpPr/>
    <p:sp>
      <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
      <p:spPr/>
      <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Hello PPTX Slide</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`;
const pptContentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
</Types>`;
const pptRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`;
const presentationXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>`;
const presentationRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>`;
write('sample.pptx', Buffer.from(zipSync({
  '[Content_Types].xml': new TextEncoder().encode(pptContentTypes),
  '_rels/.rels': new TextEncoder().encode(pptRels),
  'ppt/presentation.xml': new TextEncoder().encode(presentationXml),
  'ppt/_rels/presentation.xml.rels': new TextEncoder().encode(presentationRels),
  'ppt/slides/slide1.xml': new TextEncoder().encode(slideXml),
})));

// ── PNG (1x1 red pixel) ──────────────────────────────────────────────
write('sample.png', Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
));

// ── ZIP with PDF + PNG ───────────────────────────────────────────────
write('sample.zip', Buffer.from(zipSync({
  'docs/hello.pdf': new Uint8Array(fs.readFileSync(path.join(outDir, 'sample.pdf'))),
  'images/pixel.png': new Uint8Array(fs.readFileSync(path.join(outDir, 'sample.png'))),
  'notes.txt': new TextEncoder().encode('ignored by zip converter'),
})));

console.log('Fixtures ready in', outDir);
