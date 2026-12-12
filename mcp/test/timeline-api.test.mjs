import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimelineApi } from '../../tools/timeline-api.mjs';

test('CLI and MCP share URL policy and bearer API behavior', async () => {
  const calls = [];
  const request = createTimelineApi({
    base: 'https://timeline.example.test',
    token: 'test-token',
    fetcher: async (url, init) => { calls.push({ url: String(url), init }); return new Response('{"ok":true}', { status: 200 }); },
  });
  assert.deepEqual(await (await request('/api/timelines')).json(), { ok: true });
  assert.equal(calls[0].url, 'https://timeline.example.test/api/timelines');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer test-token');
});

test('shared API client permits HTTP only on loopback and maps stale writes to conflicts', async () => {
  const loopback = createTimelineApi({ base: 'http://127.0.0.1:8080', token: '', fetcher: async () => new Response('{}') });
  assert.deepEqual(await (await loopback('/api/timelines')).json(), {});
  await assert.rejects(() => createTimelineApi({ base: 'http://timeline:80', token: 'secret' })('/api/timelines'), /HTTPS/);
  const conflict = createTimelineApi({ base: 'https://timeline.example.test', token: 'test-token', fetcher: async () => new Response('stale', { status: 409 }) });
  await assert.rejects(() => conflict('/api/save/id.timeline'), /Revision conflict/);
});
