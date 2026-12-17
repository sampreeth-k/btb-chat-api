'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const {
  createUploadStore, createVision, UploadError, detectKind, chunkText, toBlocks, cleanText, MAX_BYTES, MAX_TEXT_CHARS,
} = require('../lib/upload');

const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const fx = n => fs.readFileSync(path.join(__dirname, 'fixtures', n));

async function makeDocx(paragraphs) {
  const z = new JSZip();
  z.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  z.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + paragraphs.map(p => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('') + '</w:body></w:document>');
  return z.generateAsync({ type: 'nodebuffer' });
}
async function makePptx(slides) {
  const z = new JSZip();
  z.file('ppt/presentation.xml', '<p:presentation xmlns:p="x"/>');
  slides.forEach((paras, i) => z.file(`ppt/slides/slide${i + 1}.xml`,
    '<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>' + paras.map(p => `<a:p><a:r><a:t>${p}</a:t></a:r></a:p>`).join('') + '</p:spTree></p:cSld></p:sld>'));
  return z.generateAsync({ type: 'nodebuffer' });
}
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 3)]);

test('detectKind uses content, not names', () => {
  assert.strictEqual(detectKind(fx('zephyr.pdf')), 'pdf');
  assert.strictEqual(detectKind(PNG), 'png');
  assert.strictEqual(detectKind(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)])), 'jpg');
  assert.strictEqual(detectKind(fx('small.pptx')), 'zip');
  assert.strictEqual(detectKind(Buffer.from('just some plain text here')), null);
  assert.strictEqual(detectKind(Buffer.alloc(3)), null);
  assert.strictEqual(detectKind('nope'), null);
});

test('chunkText packs paragraphs and cuts long ones; toBlocks names them U00-P00..', () => {
  const para = n => Array.from({ length: n }, (_, i) => 'w' + i).join(' ');
  const chunks = chunkText([para(50), para(50), para(50), para(300)].join('\n'));
  assert.deepStrictEqual(chunks.map(c => c.split(' ').length), [100, 50, 120, 120, 60]);
  assert(chunks.every(c => c.split(' ').length <= 120));
  const b = toBlocks('one\ntwo', 'Image description: ');
  assert.deepStrictEqual(Object.keys(b), ['U00-P00']);
  assert.strictEqual(b['U00-P00'], 'Image description: one two');
});

test('cleanText strips control characters and collapses blanks', () => {
  assert.strictEqual(cleanText('a\u0000b \r\n\n\n\n c\t\td'), 'a b\n\nc d');
});

test('a PDF is read and chunked', async () => {
  const store = createUploadStore({});
  const r = await store.add({ name: 'zephyr.pdf', buf: fx('zephyr.pdf') });
  assert.strictEqual(r.kind, 'pdf');
  assert.strictEqual(r.truncated, false);
  const it = store.get(r.upload_id);
  assert(/Project Zephyr budget is 4\.2 million dollars/.test(Object.values(it.blocks).join(' ')));
});

test('a PowerPoint is read slide by slide', async () => {
  const store = createUploadStore({});
  const r = await store.add({ name: 'small.pptx', buf: fx('small.pptx') });
  assert.strictEqual(r.kind, 'document');
  const text = Object.values(store.get(r.upload_id).blocks).join(' ');
  assert(/Slide 1:/.test(text) && /Budget is 4\.2 million dollars/.test(text) && /Dana Whitfield/.test(text));
});

test('slides are ordered numerically and entities decoded', async () => {
  const slides = Array.from({ length: 11 }, (_, i) => [`Item ${i + 1} &amp; more`]);
  const store = createUploadStore({});
  const r = await store.add({ name: 'x.pptx', buf: await makePptx(slides) });
  const text = Object.values(store.get(r.upload_id).blocks).join('\n');
  assert(text.indexOf('Slide 2:') < text.indexOf('Slide 10:'));
  assert(/Item 1 & more/.test(text));
});

test('a Word document is read', async () => {
  const store = createUploadStore({});
  const r = await store.add({ name: 'plan.docx', buf: await makeDocx(['Launch date is March 9 2027.', 'Sponsor: Dana Whitfield.']) });
  assert.strictEqual(r.kind, 'document');
  const text = Object.values(store.get(r.upload_id).blocks).join(' ');
  assert(/Launch date is March 9 2027\./.test(text) && /Sponsor: Dana Whitfield\./.test(text));
});

test('rejections: empty, unknown type, oversize, other zip, corrupt pdf', async () => {
  const store = createUploadStore({});
  const code = async (p, status) => assert.rejects(p, e => e instanceof UploadError && e.status === status);
  await code(store.add({ name: 'a', buf: Buffer.alloc(0) }), 400);
  await code(store.add({ name: 'a.txt', buf: Buffer.from('plain text file that is long enough') }), 415);
  await code(store.add({ name: 'a.exe', buf: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MAX_BYTES)]) }), 413);
  const other = new JSZip(); other.file('hello.txt', 'hi');
  await code(store.add({ name: 'a.zip', buf: await other.generateAsync({ type: 'nodebuffer' }) }), 415);
  await code(store.add({ name: 'bad.pdf', buf: Buffer.from('%PDF-1.4 this is not really a pdf at all') }), 400);
  assert.strictEqual(store.size(), 0);
});

test('a document with no text is refused with a helpful message', async () => {
  const store = createUploadStore({});
  await assert.rejects(store.add({ name: 'e.docx', buf: await makeDocx(['   ']) }), e => e.status === 422 && /no text|any text/.test(e.message));
});

test('very long text is capped and flagged', async () => {
  const para = 'alpha beta gamma delta epsilon '.repeat(40);
  const store = createUploadStore({});
  const r = await store.add({ name: 'big.docx', buf: await makeDocx(Array.from({ length: 80 }, () => para)) });
  assert.strictEqual(r.truncated, true);
  assert(r.chars <= MAX_TEXT_CHARS);
});

test('file names are sanitised', async () => {
  const store = createUploadStore({});
  const r = await store.add({ name: '../../<b>My Plan</b>.pdf', buf: fx('zephyr.pdf') });
  assert(!/[<>/\\]/.test(r.name));
});

test('uploads expire, and the store is bounded', async () => {
  let t = 1000;
  const store = createUploadStore({ now: () => t, ttlMs: 60000, maxItems: 2 });
  const a = await store.add({ name: 'a', buf: fx('zephyr.pdf') });
  assert(store.get(a.upload_id));
  t += 61000;
  assert.strictEqual(store.get(a.upload_id), null);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await store.add({ name: 'n' + i, buf: fx('zephyr.pdf') })).upload_id);
  assert(store.size() <= 3);
  assert.strictEqual(store.get(ids[0]), null);
  assert(store.get(ids[3]));
  assert.strictEqual(store.get('does-not-exist'), null);
  assert.strictEqual(store.get(undefined), null);
});

test('upload ids are unguessable and unique', async () => {
  const store = createUploadStore({});
  const ids = new Set();
  for (let i = 0; i < 5; i++) ids.add((await store.add({ name: 'a', buf: fx('zephyr.pdf') })).upload_id);
  assert.strictEqual(ids.size, 5);
  for (const id of ids) assert(/^[0-9a-f]{24}$/.test(id));
});

test('an image goes through vision and is labelled as a description', async () => {
  const calls = [];
  const callBob = async (messages, o) => { calls.push({ messages, o }); return 'TRANSCRIPTION\nUser -> API Gateway -> Database'; };
  const store = createUploadStore({ vision: createVision(callBob) });
  const r = await store.add({ name: 'arch.png', buf: PNG });
  assert.strictEqual(r.kind, 'image');
  assert.deepStrictEqual(Object.keys(calls[0].o.files), ['image.png']);
  assert.strictEqual(calls[0].o.raw, true);
  assert.strictEqual(calls[0].o.maxTurns, 4);
  const b = store.get(r.upload_id).blocks['U00-P00'];
  assert(/^Image description: User -> API Gateway -> Database/.test(b));
});

test('image failures: cannot see, vision missing, vision error', async () => {
  const blind = createUploadStore({ vision: createVision(async () => 'CANNOT SEE IMAGE') });
  await assert.rejects(blind.add({ name: 'a.png', buf: PNG }), e => e.status === 422);
  await assert.rejects(createUploadStore({}).add({ name: 'a.png', buf: PNG }), e => e.status === 503);
  const broken = createUploadStore({ vision: createVision(async () => { throw new Error('bob: failed'); }) });
  await assert.rejects(broken.add({ name: 'a.png', buf: PNG }), (err) => err.status === 503 && /Image reading is unavailable/.test(err.message));
  assert.strictEqual(broken.size(), 0);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + (e && e.stack || e)); }
  }
  if (failed) { console.log(failed + ' failed'); process.exit(1); }
  console.log(tests.length + ' passed');
})();
