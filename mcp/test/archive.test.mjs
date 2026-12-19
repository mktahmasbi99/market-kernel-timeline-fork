import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleTimeline } from '../../tools/sample.mjs';
import { buildArchive, inspectArchive } from '../dist/archive.js';

test('archive edit retains images and BCE/CE date precision', async () => {
  const original = await sampleTimeline();
  const opened = await inspectArchive(original);
  const doc = structuredClone(opened.doc);
  doc.title = 'MCP preservation check';
  const before = doc.items.find((item) => item.id === 'wright');
  const edited = await buildArchive(doc, original);
  const roundTrip = await inspectArchive(edited);
  assert.equal(roundTrip.doc.title, 'MCP preservation check');
  assert.deepEqual(roundTrip.doc.items.find((item) => item.id === 'wright').start, before.start);
  assert.equal(roundTrip.doc.images['a1a1a1a1a1a1a1a1'].ext, 'svg');
  assert.deepEqual(roundTrip.warnings, []);
});

test('new archives reject missing image attachments', async () => {
  const opened = await inspectArchive(await sampleTimeline());
  await assert.rejects(() => buildArchive(opened.doc), /Invalid timeline data/);
});

test('timeline edits keep year zero and can add image attachments', async () => {
  const sharp = (await import('sharp')).default;
  const original = await sampleTimeline();
  const opened = await inspectArchive(original);
  const doc = structuredClone(opened.doc);
  doc.title = 'BCE preservation check';
  doc.items.find((item) => item.id === 'wright').start = { y: 0, m: 1, d: 1 };
  const png = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>')).png().toBuffer();
  const edited = await buildArchive(doc, original, [{ role: 'gallery', itemId: 'wright', dataBase64: png.toString('base64'), caption: 'An MCP test image' }]);
  const roundTrip = await inspectArchive(edited);
  const item = roundTrip.doc.items.find((entry) => entry.id === 'wright');
  assert.deepEqual(item.start, { y: 0, m: 1, d: 1 });
  assert.equal(item.gallery.length, 1);
  assert.equal(roundTrip.doc.images[item.gallery[0]].caption, 'An MCP test image');
  assert.deepEqual(roundTrip.warnings, []);
});

test('mixed URL and Base64 attachments embed shared images and preserve metadata offline', async () => {
  const sharp = (await import('sharp')).default;
  const original = await sampleTimeline();
  const { doc } = await inspectArchive(original);
  const png = await sharp({ create: { width: 12, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  const conflicts = [];
  doc.items.find(i => i.id === 'wilbur').image = 'a1a1a1a1a1a1a1a1';
  let downloads = 0;
  const bytes = await buildArchive(doc, original, [
    { role: 'cover', sourceUrl: 'https://example.com/image?token=secret', caption: 'Original', credit: { url: 'https://example.com/page', author: 'Artist' } },
    { role: 'item', itemId: 'wright', dataBase64: png.toString('base64'), caption: 'Different', credit: { license: 'CC BY' } },
    { role: 'gallery', itemId: 'wilbur', dataBase64: png.toString('base64') },
  ], conflicts, async () => { downloads++; return png; });
  const reopened = await inspectArchive(bytes);
  const id = reopened.doc.cover;
  assert.equal(downloads, 1);
  assert.equal(reopened.doc.items.find(i => i.id === 'wright').image, id);
  assert.ok(reopened.doc.items.find(i => i.id === 'wilbur').gallery.includes(id));
  assert.equal(reopened.doc.images[id].caption, 'Original');
  assert.equal(reopened.doc.images[id].credit.author, 'Artist');
  assert.equal(reopened.doc.images[id].credit.license, 'CC BY');
  assert.deepEqual(conflicts, [{ imageId: id, field: 'caption' }]);
  assert.deepEqual(reopened.warnings, []);
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'mk-archive-'));
  try {
    const file = join(dir, 'fixture.timeline');
    await writeFile(file, bytes);
    execFileSync(process.execPath, [new URL('../../tools/check.mjs', import.meta.url).pathname, file]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preflight rejects invalid final attachment before downloading', async () => {
  const original = await sampleTimeline();
  const { doc } = await inspectArchive(original);
  let downloads = 0;
  await assert.rejects(buildArchive(doc, original, [
    { role: 'cover', sourceUrl: 'https://example.com/image', credit: { url: 'https://example.com/page' } },
    { role: 'item', itemId: 'missing', dataBase64: 'YWJj' },
  ], [], async () => { downloads++; return Buffer.from('abc'); }));
  assert.equal(downloads, 0);
});
