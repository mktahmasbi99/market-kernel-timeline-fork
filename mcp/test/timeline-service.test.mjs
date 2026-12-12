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
  const state = { bytes: initial, revision: row.revision };
  const operations = [];
  const backups = new BackupStore(join(directory, 'backups'));
  const api = {
    async list() { return [row, { name: 'private.timeline', title: 'Private', revision: 'p1' }]; },
    async read(name) { assert.equal(name, row.name); return { bytes: state.bytes, revision: state.revision }; },
    async create(bytes) { operations.push('create'); return { name: 'new.timeline', revision: 'new-rev' }; },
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

test('revision conflict and unconfirmed item removal do not write', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  await assert.rejects(() => f.service.apply({ id: 'allowed', expectedRevision: 'stale', settings: { title: 'changed' } }, 'test-client'), /Revision conflict/);
  await assert.rejects(() => f.service.apply({ id: 'allowed', expectedRevision: 'rev-1', items: [{ op: 'remove', id: 'wright' }] }, 'test-client'), /confirmItemRemoval/);
  assert.deepEqual(f.operations, []);
});

test('confirmed item removal backs up the old archive before replacing it', async (t) => {
  const f = await fixture(); t.after(f.dispose);
  const before = f.state.bytes;
  const result = await f.service.apply({ id: 'allowed', expectedRevision: 'rev-1', items: [{ op: 'remove', id: 'wright' }], confirmItemRemoval: true }, 'test-client');
  assert.equal(f.operations[0], 'replace');
  assert.equal(result.revision, 'rev-2');
  const backup = await f.service['backups'].read('allowed', result.backupId);
  assert.equal(Buffer.compare(backup, Buffer.from(before)), 0);
  assert.equal(f.audit.length, 2);
  assert.equal(JSON.stringify(f.audit).includes('timeline-content'), false);
  assert.deepEqual((await inspectArchive(f.state.bytes)).doc.items.some((item) => item.id === 'wright'), false);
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
