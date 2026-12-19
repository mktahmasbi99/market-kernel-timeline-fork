import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadImage, publicAddress } from '../dist/image-download.js';
import { attachmentSchema } from '../dist/attachment-schema.js';

const publicIP = { address: '8.8.8.8', family: 4 };
function fixture(responses, resolve = async () => [publicIP]) {
  const calls = [];
  let closed = 0;
  return { calls, get closed() { return closed; }, resolve, async request(url, address, signal) {
    calls.push({ url: url.href, address, signal });
    const r = responses.shift();
    return { status: 200, ...r, body: (async function* () { for (const chunk of r.chunks || [Buffer.from('abc')]) yield chunk; })(), close() { closed++; } };
  } };
}

test('schema exposes exclusive sources and role requirements', () => {
  const base = { role: 'cover' };
  assert.equal(attachmentSchema.safeParse({ ...base, dataBase64: 'YWJj' }).success, true);
  assert.equal(attachmentSchema.safeParse({ ...base, sourceUrl: 'https://example.com/a', credit: { url: 'https://example.com/page' } }).success, true);
  for (const input of [base, { ...base, dataBase64: 'a', sourceUrl: 'b' }, { ...base, sourceUrl: 'b' }, { ...base, dataBase64: 'a', itemId: 'x' }, { role: 'item', dataBase64: 'a' }])
    assert.equal(attachmentSchema.safeParse(input).success, false);
});

test('rejects special addresses and mixed DNS answers before connecting', async () => {
  for (const ip of ['127.0.0.1', '10.1.1.1', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fc00::1', '2001:db8::1', '2002:7f00:1::'])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  const f = fixture([], async () => [publicIP, { address: '127.0.0.1', family: 4 }]);
  await assert.rejects(downloadImage('https://example.com/image?secret=token', f), /rejected/);
  assert.equal(f.calls.length, 0);
  for (const url of ['http://example.com', 'https://user:pass@example.com', 'https://example.com:444', 'https://127.1', 'https://[::1]'])
    await assert.rejects(downloadImage(url, f), (e) => !e.message.includes(url));
});

test('pins each hop, rechecks redirects and closes responses', async () => {
  let n = 0;
  const f = fixture([{ status: 302, location: '/next' }, { chunks: [Buffer.from('ok')] }], async () => { n++; return [publicIP]; });
  assert.equal((await downloadImage('https://example.com/start', f)).toString(), 'ok');
  assert.equal(n, 2);
  assert.deepEqual(f.calls.map(c => c.address), [publicIP, publicIP]);
  assert.equal(f.closed, 2);
  let dns = 0;
  const rebind = fixture([{ status: 302, location: '/next' }], async () => ++dns === 1 ? [publicIP] : [{ address: '10.0.0.1', family: 4 }]);
  await assert.rejects(downloadImage('https://example.com', rebind));
  assert.equal(rebind.calls.length, 1);
  const loop = fixture(Array.from({ length: 4 }, () => ({ status: 302, location: '/loop' })));
  await assert.rejects(downloadImage('https://example.com', loop));
  assert.equal(loop.calls.length, 4);
});

test('bounds streaming, encoding, length and DNS time', async () => {
  for (const r of [{ encoding: 'gzip' }, { length: '999999999' }, { length: '1' }, { chunks: [Buffer.alloc(6000001)] }]) {
    const f = fixture([r]);
    await assert.rejects(downloadImage('https://example.com/?token=secret', f), (e) => !e.message.includes('secret'));
    assert.equal(f.closed, 1);
  }
  await assert.rejects(downloadImage('https://example.com', { ...fixture([]), timeoutMs: 10, resolve: () => new Promise(() => {}) }), /timed out/);
});
