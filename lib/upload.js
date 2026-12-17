'use strict';
/**
 * Uploads for the chat assistant: PDF, DOCX, PPTX and images.
 *
 * Documents are parsed here, on the server (Bob cannot read them in its locked-down workspace);
 * images are described by Bob's vision. Either way the result is a list of text blocks named
 * U00-P00, U00-P01 ... that go through the same verbatim-quote check as the article text.
 *
 * Nothing is written to disk. An upload lives in memory for a short time, under an unguessable id.
 */
const crypto = require('crypto');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 60000;
const MAX_PDF_PAGES = 150;
const MAX_SLIDES = 200;
const MAX_ZIP_ENTRIES = 3000;
const MAX_ZIP_UNPACKED = 60 * 1024 * 1024;
const CHUNK_WORDS = 120;
const UPLOAD_SID = 'U00';

class UploadError extends Error {
  constructor(message, status) { super(message); this.status = status || 400; }
}

/* ── type detection: by content, never by file name ───────────────────────── */

function detectKind(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf.toString('latin1', 0, 5) === '%PDF-') return 'pdf';
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return 'zip';
  return null;
}
const IMAGE_KINDS = new Set(['png', 'jpg', 'gif', 'webp']);

/* ── extractors ───────────────────────────────────────────────────────────── */

function xmlText(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(+n, 0x10ffff))).replace(/&amp;/g, '&');
}

async function openZip(buf) {
  const JSZip = require('jszip');
  let zip;
  try { zip = await JSZip.loadAsync(buf); } catch (e) { throw new UploadError('That file could not be opened.', 400); }
  const names = Object.keys(zip.files);
  if (names.length > MAX_ZIP_ENTRIES) throw new UploadError('That file has too many parts to read safely.', 413);
  let unpacked = 0;
  for (const n of names) unpacked += (zip.files[n]._data && zip.files[n]._data.uncompressedSize) || 0;
  if (unpacked > MAX_ZIP_UNPACKED) throw new UploadError('That file is too large once unpacked.', 413);
  return zip;
}

async function pptxText(zip) {
  const slides = Object.keys(zip.files).map(n => ({ n, m: /^ppt\/slides\/slide(\d+)\.xml$/.exec(n) }))
    .filter(x => x.m).sort((a, b) => +a.m[1] - +b.m[1]).slice(0, MAX_SLIDES);
  const out = [];
  for (const { n, m } of slides) {
    const xml = await zip.file(n).async('string');
    const paras = xml.split('</a:p>').map(p => (p.match(/<a:t(?:\s[^>]*)?>([^<]*)<\/a:t>/g) || [])
      .map(t => xmlText(t.replace(/<[^>]+>/g, ''))).join('')).map(s => s.trim()).filter(Boolean);
    if (paras.length) out.push(`Slide ${m[1]}: ` + paras.join('\n'));
  }
  return out.join('\n\n');
}

async function extractDocument(buf, kind) {
  if (kind === 'pdf') {
    const { getDocumentProxy, extractText } = await import('unpdf');
    let pdf;
    try { pdf = await getDocumentProxy(new Uint8Array(buf)); } catch (e) { throw new UploadError('That PDF could not be opened.', 400); }
    if (pdf.numPages > MAX_PDF_PAGES) throw new UploadError(`That PDF has more than ${MAX_PDF_PAGES} pages.`, 413);
    const { text } = await extractText(pdf, { mergePages: true });
    return text;
  }
  const zip = await openZip(buf);
  if (zip.file('word/document.xml')) {
    const mammoth = require('mammoth');
    try { return (await mammoth.extractRawText({ buffer: buf })).value; }
    catch (e) { throw new UploadError('That Word document could not be read.', 400); }
  }
  if (zip.file('ppt/presentation.xml')) return pptxText(zip);
  throw new UploadError('Only PDF, Word (.docx), PowerPoint (.pptx) and image files are supported.', 415);
}

/* ── blocks ───────────────────────────────────────────────────────────────── */

function cleanText(s) {
  return String(s || '').replace(/\r/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Packs paragraphs into blocks of about CHUNK_WORDS words; a paragraph longer than that is cut by words.
function chunkText(text) {
  const out = []; let cur = []; let n = 0;
  const flush = () => { if (cur.length) out.push(cur.join(' ')); cur = []; n = 0; };
  for (const para of String(text).split(/\n+/).map(p => p.trim()).filter(Boolean)) {
    const ws = para.split(/\s+/);
    if (ws.length > CHUNK_WORDS) {
      flush();
      for (let i = 0; i < ws.length; i += CHUNK_WORDS) out.push(ws.slice(i, i + CHUNK_WORDS).join(' '));
      continue;
    }
    if (n + ws.length > CHUNK_WORDS) flush();
    cur.push(para); n += ws.length;
  }
  flush();
  return out;
}

function toBlocks(text, prefix) {
  const blocks = {};
  chunkText(text).forEach((t, i) => { blocks[`${UPLOAD_SID}-P${String(i).padStart(2, '0')}`] = (prefix || '') + t; });
  return blocks;
}

/* ── vision ───────────────────────────────────────────────────────────────── */

function imageMessages(ext) {
  return [{ role: 'user', content: `Read image.${ext} in the workspace. It may be an architecture diagram, a slide, a screenshot or a photo of a document. `
    + 'Transcribe every visible text label exactly as written, then state what each component does and how data or control flows between components, as shown. '
    + 'Describe only what is visible; do not guess or add names that are not written in the image. Plain text only, no markdown, no preamble. '
    + 'If you cannot see the image say exactly: CANNOT SEE IMAGE.' }];
}

// callBob must be the direct Bob adapter (no watsonx fallback: a text model cannot see the image).
function createVision(callBob) {
  return async function vision(buf, ext) {
    let text;
    try { text = await callBob(imageMessages(ext), { files: { ['image.' + ext]: buf }, raw: true, maxTurns: 4 }); }
    catch (e) { throw new UploadError('Image reading is unavailable right now. Please try again.', 503); }
    if (/CANNOT SEE IMAGE/.test(text)) throw new UploadError('I could not read that image.', 422);
    return text.replace(/^\s*TRANSCRIPTION\s*/i, '');
  };
}

/* ── store ────────────────────────────────────────────────────────────────── */

function createUploadStore(opts) {
  const { vision = null, now = () => Date.now(), ttlMs = 30 * 60 * 1000, maxItems = 50 } = opts || {};
  const items = new Map();

  function sweep() {
    const t = now();
    for (const [id, it] of items) if (t - it.at > ttlMs) items.delete(id);
    while (items.size > maxItems) items.delete(items.keys().next().value);
  }

  async function add({ name, buf }) {
    if (!Buffer.isBuffer(buf) || !buf.length) throw new UploadError('The file is empty.', 400);
    if (buf.length > MAX_BYTES) throw new UploadError(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`, 413);
    const kind = detectKind(buf);
    if (!kind) throw new UploadError('Only PDF, Word (.docx), PowerPoint (.pptx) and image files are supported.', 415);

    let text; let label;
    if (IMAGE_KINDS.has(kind)) {
      if (!vision) throw new UploadError('Image reading is not available right now.', 503);
      text = await vision(buf, kind); label = 'image';
    } else {
      text = await extractDocument(buf, kind);
      label = kind === 'zip' ? 'document' : kind;
    }
    text = cleanText(text);
    if (!text) throw new UploadError('I could not find any text in that file. A scanned PDF has no text layer.', 422);
    const truncated = text.length > MAX_TEXT_CHARS;
    if (truncated) text = text.slice(0, MAX_TEXT_CHARS);
    const blocks = toBlocks(text, IMAGE_KINDS.has(kind) ? 'Image description: ' : '');

    sweep();
    const id = crypto.randomBytes(12).toString('hex');
    const safeName = String(name || 'upload').replace(/[^\w .()-]/g, '').slice(0, 80) || 'upload';
    items.set(id, { id, name: safeName, kind: label, sid: UPLOAD_SID, blocks, at: now(), index: null });
    return { upload_id: id, name: safeName, kind: label, blocks: Object.keys(blocks).length, chars: text.length, truncated };
  }

  function get(id) {
    sweep();
    const it = typeof id === 'string' ? items.get(id) : null;
    return it || null;
  }

  return { add, get, size: () => items.size };
}

module.exports = {
  createUploadStore, createVision, UploadError, detectKind, chunkText, toBlocks, cleanText, imageMessages,
  UPLOAD_SID, MAX_BYTES, MAX_TEXT_CHARS,
};
