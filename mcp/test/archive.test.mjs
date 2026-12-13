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
