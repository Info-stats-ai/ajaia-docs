import sanitizeHtml from 'sanitize-html';
import { marked } from 'marked';
import mammoth from 'mammoth';
import { LIMITS } from './config.js';

// Mirrors what the editor can represent. Anything else is dropped (tags) or unwrapped (text kept).
const SANITIZE_OPTIONS = {
  allowedTags: ['p', 'br', 'h1', 'h2', 'h3', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'a'],
  allowedAttributes: { a: ['href', 'rel', 'target'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  transformTags: {
    b: 'strong',
    i: 'em',
    h4: 'h3',
    h5: 'h3',
    h6: 'h3',
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer nofollow', target: '_blank' }),
  },
  disallowedTagsMode: 'discard',
};

export function sanitizeDocumentHtml(html) {
  return sanitizeHtml(html, SANITIZE_OPTIONS);
}

export function htmlHasText(html) {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).trim().length > 0;
}

export class ImportRejected extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const SUPPORTED = {
  '.txt': 'text',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.docx': 'docx',
};

export const SUPPORTED_EXTENSIONS = Object.keys(SUPPORTED);

function extensionOf(filename) {
  const match = /\.[^.]+$/.exec(filename.toLowerCase());
  return match ? match[0] : '';
}

export function titleFromFilename(filename) {
  const base = filename.replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f]/g, '').trim();
  return (base || 'Imported document').slice(0, LIMITS.titleMaxLength);
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function textToHtml(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

function decodeUtf8(buffer) {
  if (buffer.includes(0)) {
    throw new ImportRejected('not_text', 'This file looks binary, not plain text. Supported types: .txt, .md, .docx.');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw new ImportRejected('not_utf8', 'This text file is not UTF-8 encoded. Re-save it as UTF-8 and try again.');
  }
}

function looksLikeZip(buffer) {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

export async function convertUpload({ filename, buffer }) {
  const kind = SUPPORTED[extensionOf(filename)];
  if (!kind) {
    throw new ImportRejected('unsupported_type', `Unsupported file type. Supported types: ${SUPPORTED_EXTENSIONS.join(', ')}.`);
  }
  if (buffer.length === 0) throw new ImportRejected('empty', 'This file is empty.');

  let rawHtml;
  if (kind === 'docx') {
    if (!looksLikeZip(buffer)) {
      throw new ImportRejected('type_mismatch', 'This file has a .docx name but is not a Word document.');
    }
    try {
      // Mammoth drops underline unless it is mapped explicitly.
      const result = await mammoth.convertToHtml({ buffer }, { styleMap: ['u => u'] });
      rawHtml = result.value;
    } catch {
      throw new ImportRejected('corrupt_docx', 'This .docx file could not be read. It may be damaged or password-protected.');
    }
  } else {
    const text = decodeUtf8(buffer);
    rawHtml = kind === 'markdown' ? marked.parse(text, { async: false }) : textToHtml(text);
  }

  const html = sanitizeDocumentHtml(rawHtml);
  if (!htmlHasText(html)) {
    throw new ImportRejected('no_text', 'No readable text was found in this file, so no document was created.');
  }
  if (Buffer.byteLength(html) > LIMITS.importedHtmlMaxBytes) {
    throw new ImportRejected('too_large', 'This file converts to a document larger than 1 MB. Split it into smaller files.');
  }
  return { title: titleFromFilename(filename), html };
}
