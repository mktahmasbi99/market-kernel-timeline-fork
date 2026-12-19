import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleTimeline } from '../../tools/sample.mjs';
import { BackupStore } from '../dist/backups.js';
import { inspectArchive } from '../dist/archive.js';
import { TimelineService } from '../dist/timeline-service.js';

async function fixture(scope = 'all') {
  const directory = await mkdtemp(join(tmpdir(), 'marketkernel-mcp-service-'));
  const row = { name: 'allowed.timeline', title: 'Fixture', revision: 'rev-1' };
  const initial = await sampleTimeline();
  const state = { bytes: initial, revision: row.revision, deleted: false };
  const operations = [];
  const backups = new BackupStore(join(directory, 'backups'));
  const api = {
    async list() { return [...(state.deleted ? [] : [row]), { name: 'private.timeline', title: 'Private', revision: 'p1' }]; },
    async read(name) { assert.equal(name, row.name); if (state.deleted) throw new Error('not found'); return { bytes: state.bytes, revision: state.revision }; },
    async create(bytes) { state.createdBytes = bytes; operations.push('create'); return { name: 'new.timeline', revision: 'new-rev' }; },
    async delete(name, revision) {
      assert.equal(name, row.name);
      assert.equal(revision, state.revision);
      state.deleted = true;
      operations.push('delete');
    },
    async replace(name, revision, bytes) {
      assert.ok((await readdir(join(directory, 'backups'))).length >= 1, 'a verified backup must exist before replace');
      operations.push('replace');
      assert.equal(name, row.name);
      assert.equal(revision, state.revision);
      state.bytes = bytes;
      state.revision = `rev-${Number(state.revision.slice(4)) + 1}`;
      row.revision = state.revision;
      return { name, revision: state.revision };
    },
  };
  const audit = [];
  const service = new TimelineService(api, backups, async (entry) => { audit.push(entry); }, scope, new Set(['allowed']));
  return { directory, state, operations, audit, service, dispose: () => rm(directory, { recursive: true, force: true }) };
}

test('limited scope hides timelines outside the allowlist', async (t) => {
  const f = await fixture('limited'); t.after(f.dispose);
  assert.deepEqual((await f.service.list()).map((row) => row.name), ['allowed.timeline']);
  await assert.rejects(() => f.service.read('private'), /Timeline not found/);
});

test('revision conflict does not write', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  await assert.rejects(() => f.service.apply({ id: 'allowed', expectedRevision: 'stale', settings: { title: 'changed' } }, 'test-client'), /Revision conflict/);
  assert.deepEqual(f.operations, []);
});

test('item removal backs up the old archive before replacing it', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  const before = f.state.bytes;
  const result = await f.service.apply({ id: 'allowed', expectedRevision: 'rev-1', items: [{ op: 'remove', id: 'wright' }] }, 'test-client');
  assert.equal(f.operations[0], 'replace');
  assert.equal(result.revision, 'rev-2');
  const backup = await f.service['backups'].read('allowed', result.backupId);
  assert.equal(Buffer.compare(backup, Buffer.from(before)), 0);
  assert.equal(f.audit.length, 2);
  assert.equal(JSON.stringify(f.audit).includes('timeline-content'), false);
  assert.deepEqual((await inspectArchive(f.state.bytes)).doc.items.some((item) => item.id === 'wright'), false);
});

test('timeline deletion checks revision, saves a verified private archive, and records the destructive operation', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  const original = f.state.bytes;
  await assert.rejects(() => f.service.delete('allowed', 'stale', 'test-client'), /Revision conflict/);
  assert.deepEqual(f.operations, []);
  const result = await f.service.delete('allowed', 'rev-1', 'test-client');
  assert.deepEqual(f.operations, ['delete']);
  assert.equal(f.state.deleted, true);
  assert.deepEqual((await f.service.list()).map((item) => item.name), ['private.timeline']);
  assert.equal(Buffer.compare(await f.service['backups'].read('allowed', result.backupId), Buffer.from(original)), 0);
  assert.deepEqual(f.audit.map(({ operation, outcome }) => [operation, outcome]), [['delete', 'requested'], ['delete', 'success']]);
  assert.equal(JSON.stringify(f.audit).includes('timeline-content'), false);
});

test('a deleted timeline can be recovered from its private backup under a new ID', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  const original = f.state.bytes;
  const deleted = await f.service.delete('allowed', 'rev-1', 'test-client');
  const restored = await f.service.restore('allowed', undefined, deleted.backupId, 'test-client');
  assert.deepEqual(f.operations, ['delete', 'create']);
  assert.equal(restored.id, 'new');
  assert.equal(restored.restoredFrom, 'allowed');
  assert.equal(Buffer.compare(f.state.createdBytes, Buffer.from(original)), 0);
  assert.deepEqual(f.audit.slice(-2).map(({ operation, outcome }) => [operation, outcome]), [['restore_deleted', 'requested'], ['restore_deleted', 'success']]);
});

test('a deleted timeline cannot be recreated while MCP scope is limited', async (t) => {
  const f = await fixture('limited'); t.after(f.dispose);
  const deleted = await f.service.delete('allowed', 'rev-1', 'test-client');
  await assert.rejects(() => f.service.restore('allowed', undefined, deleted.backupId, 'test-client'), /requires all-timeline/);
  assert.deepEqual(f.operations, ['delete']);
});

test('restore saves current archive first and restores the selected private backup', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  const original = f.state.bytes;
  const edit = await f.service.apply({ id: 'allowed', expectedRevision: 'rev-1', settings: { title: 'Changed fixture' } }, 'test-client');
  const changed = f.state.bytes;
  const restored = await f.service.restore('allowed', edit.revision, edit.backupId, 'test-client');
  assert.equal(Buffer.compare(await f.service['backups'].read('allowed', restored.backupId), Buffer.from(changed)), 0);
  assert.deepEqual(await inspectArchive(f.state.bytes), await inspectArchive(original));
  assert.ok((await readdir(join(f.directory, 'backups'))).length >= 2);
});

test('invalid final image prevents backup and all item writes', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  await assert.rejects(() => f.service.apply({
    id: 'allowed', expectedRevision: 'rev-1', items: [{ op: 'remove', id: 'wright' }],
    attachments: [{ role: 'cover', dataBase64: 'YWJj' }],
  }, 'test-client'), /JPEG, PNG, or WebP/);
  assert.deepEqual(f.operations, []);
  assert.deepEqual(f.audit, []);
  await assert.rejects(() => readdir(join(f.directory, 'backups')));
});

test('creation remains scope restricted and isolated creation embeds images', async (t) => {
  const limited = await fixture('limited'); t.after(limited.dispose);
  await assert.rejects(() => limited.service.create({}, [], 'test'), /disabled/);
  const f = await fixture(); t.after(f.dispose);
  const { doc } = await inspectArchive(f.state.bytes);
  const sharp = (await import('sharp')).default;
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).png().toBuffer();
  doc.items = []; doc.images = {}; delete doc.cover;
  const result = await f.service.create(doc, [{ role: 'cover', dataBase64: png.toString('base64') }], 'test');
  assert.equal(result.id, 'new');
  const opened = await inspectArchive(f.state.createdBytes);
  assert.ok(opened.doc.images[opened.doc.cover]);
  assert.deepEqual(f.operations, ['create']);
});

test('a concurrent revision change is not retried', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  let attempts = 0;
  f.service['api'].replace = async () => { attempts++; throw new Error('Revision conflict: read again.'); };
  await assert.rejects(() => f.service.apply({ id: 'allowed', expectedRevision: 'rev-1', settings: { title: 'Changed' } }, 'test'), /Revision conflict/);
  assert.equal(attempts, 1);
  assert.equal(f.audit.length, 1);
});

test('ambiguous writes require rereading before retry', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  f.service['api'].replace = async () => { throw new Error('connection lost'); };
  await assert.rejects(() => f.service.apply({ id: 'allowed', expectedRevision: 'rev-1' }, 'test'), /outcome is uncertain.*Reread/);
});
