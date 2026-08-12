import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = path.resolve(__dirname, '../fixtures/files');

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  html: 'text/html',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  md: 'text/markdown',
  png: 'image/png',
  zip: 'application/zip',
};

export function fixturePath(name) {
  return path.join(FIXTURES_DIR, name);
}

export function loadFixtureFile(name) {
  const buf = fs.readFileSync(fixturePath(name));
  const ext = name.split('.').pop().toLowerCase();
  return new File([buf], name, { type: MIME[ext] || 'application/octet-stream' });
}

export function ensureFixtures() {
  if (!fs.existsSync(fixturePath('sample.pdf'))) {
    throw new Error('Fixtures missing. Run: npm run test:fixtures');
  }
}
