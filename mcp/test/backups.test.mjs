import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleTimeline } from '../../tools/sample.mjs';
import { BackupStore } from '../dist/backups.js';

test('backup store verifies private persistent bytes and scopes restore IDs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'timeline-mcp-backup-'));
  try {
    const bytes = await sampleTimeline();
    const store = new BackupStore(directory);
    const backupId = await store.save('timeline-1', '"abc123"', bytes);
    const saved = await store.read('timeline-1', backupId);
    assert.deepEqual(Buffer.from(saved), Buffer.from(bytes));
    assert.equal((await stat(join(directory, backupId))).mode & 0o077, 0);
    await assert.rejects(() => store.read('another-timeline', backupId), /does not belong/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
