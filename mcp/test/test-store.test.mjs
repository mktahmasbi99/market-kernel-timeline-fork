import test from 'node:test';
import assert from 'node:assert/strict';
import { DisposableStore } from '../dist/test-store.js';

test('isolated test store supports harmless write and read-back only', () => {
  const store = new DisposableStore();
  store.write('codex-test-probe', 'one-time-value');
  assert.equal(store.read('codex-test-probe'), 'one-time-value');
  assert.equal(store.read('codex-test-missing'), null);
  assert.throws(() => store.write('timeline', 'must-not-write'), /must start with codex-test-/);
  assert.throws(() => store.write('codex-test-long', 'x'.repeat(501)), /1–500/);
});
