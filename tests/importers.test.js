import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { convertUpload, titleFromFilename } from '../server/content.js';

const fixturesDir = join(import.meta.dirname, 'fixtures');
const goldenDir = join(import.meta.dirname, 'golden');
const updateGolden = process.env.UPDATE_GOLDEN === '1';

// Golden-file regression set: each fixture's converted HTML is pinned. A change to the importer or a
// dependency upgrade (mammoth, marked, sanitize-html) that alters output fails here and has to be
// reviewed and re-pinned deliberately with `npm run golden:update`.
describe('importer golden files', () => {
  for (const filename of readdirSync(fixturesDir)) {
    it(`converts ${filename} exactly as pinned`, async () => {
      const { html, title } = await convertUpload({ filename, buffer: readFileSync(join(fixturesDir, filename)) });
      const goldenPath = join(goldenDir, `${filename}.html`);
      if (updateGolden) writeFileSync(goldenPath, html);
      expect(html).toBe(readFileSync(goldenPath, 'utf8'));
      expect(title).toBe(titleFromFilename(filename));
    });
  }
});

describe('importer structure checks', () => {
  const convert = async (filename) => (await convertUpload({ filename, buffer: readFileSync(join(fixturesDir, filename)) })).html;

  it('keeps headings, bold, italic and underline from .docx', async () => {
    const html = await convert('discovery-summary.docx');
    expect(html).toContain('<h1>Client discovery summary</h1>');
    expect(html).toContain('<h2>Next steps</h2>');
    expect(html).toContain('<strong>healthcare</strong>');
    expect(html).toContain('<em>draft</em>');
    expect(html).toContain('<u>confidential</u>');
  });

  it('keeps markdown structure, clamps deep headings, and drops scripts and javascript: links', async () => {
    const html = await convert('kickoff-notes.md');
    expect(html).toContain('<ol>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<h3>Deep heading becomes h3</h3>');
    expect(html).not.toMatch(/<script|javascript:/i);
    expect(html).toContain('href="https://ajaia.ai"');
  });

  it('treats .txt as text: paragraphs preserved, markup escaped', async () => {
    const html = await convert('weekly-status.txt');
    expect(html).toContain('<p>Weekly status</p>');
    expect(html).toContain('Shipped the sharing dialog.<br />Next: version history.');
    expect(html).toContain('&lt;b&gt;angle brackets stay text&lt;/b&gt; &amp; ampersands too.');
  });

  it('rejects non-UTF-8 and binary text files', async () => {
    await expect(convertUpload({ filename: 'latin1.txt', buffer: Buffer.from([0x63, 0x61, 0x66, 0xe9]) })).rejects.toMatchObject({ reason: 'not_utf8' });
    await expect(convertUpload({ filename: 'binary.md', buffer: Buffer.from([0x41, 0x00, 0x42]) })).rejects.toMatchObject({ reason: 'not_text' });
  });

  it('rejects a corrupt .docx', async () => {
    const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64, 1)]);
    await expect(convertUpload({ filename: 'broken.docx', buffer: corrupt })).rejects.toMatchObject({ reason: 'corrupt_docx' });
  });

  it('derives safe titles from filenames', () => {
    expect(titleFromFilename('Q3 plan.final.docx')).toBe('Q3 plan.final');
    expect(titleFromFilename('.md')).toBe('Imported document');
    expect(titleFromFilename(`${'a'.repeat(300)}.txt`)).toHaveLength(200);
  });
});
