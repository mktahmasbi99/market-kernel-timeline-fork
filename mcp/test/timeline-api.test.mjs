import test from 'node:test';
import assert from 'node:assert/strict';
import { createTimelineApi } from '../../tools/timeline-api.mjs';
import { TimelineApi } from '../dist/timeline-api.js';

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

test('MCP delete uses the configured same origin and exact revision', async () => {
  let observed;
  const origin = 'http://timeline';
  const api = new TimelineApi(origin, 'test-token', ['timeline'], async (url, init) => {
    observed = { url: String(url), init };
    return new Response(null, { status: 204 });
  });
  await api.delete('fixture.timeline', 'rev-1');
  assert.equal(observed.url, `${origin}/api/timelines/fixture.timeline`);
  assert.equal(observed.init.method, 'DELETE');
  assert.equal(observed.init.headers.Origin, origin);
  assert.equal(observed.init.headers['If-Match'], 'rev-1');
  assert.equal(observed.init.headers.Authorization, 'Bearer test-token');
});

test('shared API client permits HTTP only on loopback or explicitly trusted private hosts and maps stale writes to conflicts', async () => {
  const loopback = createTimelineApi({ base: 'http://127.0.0.1:8080', token: '', fetcher: async () => new Response('{}') });
  assert.deepEqual(await (await loopback('/api/timelines')).json(), {});
  await assert.rejects(() => createTimelineApi({ base: 'http://timeline:80', token: 'secret' })('/api/timelines'), /HTTPS/);
  let observedUrl;
  const internal = createTimelineApi({ base: 'http://timeline', token: '', allowedHttpHosts: [' timeline '], fetcher: async (url) => { observedUrl = String(url); return new Response('[]'); } });
  assert.deepEqual(await (await internal('/api/timelines')).json(), []);
  assert.equal(observedUrl, 'http://timeline/api/timelines');
  await assert.rejects(() => createTimelineApi({ base: 'http://timeline:8080', token: '', allowedHttpHosts: ['timeline'] })('/api/timelines'), /HTTPS/);
  await assert.rejects(() => createTimelineApi({ base: 'http://example.com', token: '', allowedHttpHosts: ['timeline'] })('/api/timelines'), /HTTPS/);
  await assert.rejects(() => createTimelineApi({ base: 'https://user:pass@example.com', token: '' })('/api/timelines'), /credentials/);
  await assert.rejects(() => createTimelineApi({ base: 'https://example.com?token=unsafe', token: '' })('/api/timelines'), /query/);
  await assert.rejects(() => createTimelineApi({ base: 'https://timeline.example.test', token: '' })('//example.com/api/timelines'), /configured origin/);
  const conflict = createTimelineApi({ base: 'https://timeline.example.test', token: 'test-token', fetcher: async () => new Response('stale', { status: 409 }) });
  await assert.rejects(() => conflict('/api/save/id.timeline'), /Revision conflict/);
});
