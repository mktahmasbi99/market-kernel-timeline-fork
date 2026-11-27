/** Same-origin self-hosted saves: unique titles, title-derived files, and guarded updates. */
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { checker, root } from '../tools/load.mjs';
import { sampleTimeline } from '../tools/sample.mjs';

const { check, done } = checker();
const temp = await mkdtemp(join(tmpdir(), 'timeline-server-'));
const publicDir = join(temp, 'public');
const saveDir = join(temp, 'timelines');
await mkdir(publicDir);
await writeFile(join(publicDir, 'index.html'), '<html><head></head><body></body></html>');
const probe = createTcpServer();
await new Promise((resolve) => {
  probe.once('listening', resolve);
  probe.listen({ port: 0, host: '127.0.0.1' });
});
const address = probe.address();
if (!address || typeof address === 'string') throw new Error('Could not reserve a test port.');
const port = address.port;
await new Promise((resolve) => probe.close(() => resolve()));
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [join(root, 'server.mjs')], {
  env: { ...process.env, PORT: String(port), PUBLIC_DIR: publicDir, TIMELINE_SAVE_DIR: saveDir },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
const headers = { Origin: base, 'Sec-Fetch-Site': 'same-origin' };
/** @param {Response} response @returns {Promise<Record<string, any>>} */
const responseJson = async (response) => /** @type {Record<string, any>} */ (await response.json());
const waitForServer = async () => {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error(`save server exited: ${stderr}`);
    try {
      const response = await fetch(base);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`save server did not start: ${stderr}`);
};

try {
  await waitForServer();
  check('self-hosted HTML advertises automatic saves', (await (await fetch(base)).text()).includes('name="timeline-save-api" content="1"'), true);
  check('empty mounted folder returns an empty saved-timelines list', await responseJson(await fetch(`${base}/api/timelines`, { headers })), []);
  check('saved-timelines list rejects cross-origin reads', (await fetch(`${base}/api/timelines`)).status, 403);

  const first = await sampleTimeline({ title: 'A History', meta: { id: 'a-history' } });
  const checkTitle = (title, except) => fetch(`${base}/api/save/check`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ title, except }),
  });
  check('a new title is available', (await responseJson(await checkTitle('A History'))).available, true);
  const created = await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: first });
  const saved = await responseJson(created);
  check('save derives a lowercase hyphenated filename', [created.status, saved.name], [201, 'a-history.timeline']);
  const listed = await responseJson(await fetch(`${base}/api/timelines`, { headers }));
  check('saved archive listing returns its title and delete revision', listed, [{ name: saved.name, title: 'A History', revision: listed[0]?.revision }]);
  check('saved archive listing provides a revision token', typeof listed[0]?.revision, 'string');
  const fetched = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`, { headers });
  check('saved archives can be reopened from the mounted store', [fetched.status, fetched.headers.get('ETag'), Buffer.from(await fetched.arrayBuffer()).equals(first)], [200, saved.revision, true]);
  const browserFetched = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  check('browser same-origin reads work without an Origin header', browserFetched.status, 200);
  const blockedRead = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`);
  check('server archive reads reject cross-origin requests', blockedRead.status, 403);
  check('title checks ignore case and surrounding whitespace', (await responseJson(await checkTitle('  a HISTORY  '))).available, false);
  check('different titles that produce the same slug still conflict', (await responseJson(await checkTitle('A-History'))).available, false);
  const duplicate = await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: first });
  check('duplicate title saves are rejected', [duplicate.status, (await responseJson(duplicate)).code], [409, 'title-conflict']);

  const renamed = await sampleTimeline({ title: 'A New History', meta: { id: 'a-new-history' } });
  const updated = await fetch(`${base}/api/save/${encodeURIComponent(saved.name)}`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/zip', 'If-Match': saved.revision }, body: renamed });
  const current = await responseJson(updated);
  check('a title edit atomically renames the saved file', [updated.status, current.name, (await readdir(saveDir)).sort()], [200, 'a-new-history.timeline', ['a-new-history.timeline']]);
  const archive = await readFile(join(saveDir, current.name));
  check('the renamed archive contains the new title', archive.subarray(0, 2).toString(), 'PK');
  const stalePayload = await sampleTimeline({ title: 'External Change', meta: { id: 'external-change' } });
  const stale = await fetch(`${base}/api/save/${encodeURIComponent(current.name)}`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/zip', 'If-Match': saved.revision }, body: stalePayload });
  check('stale revisions are rejected', [stale.status, (await responseJson(stale)).code], [409, 'revision-conflict']);
  check('a rejected stale write leaves the archive unchanged', (await readFile(join(saveDir, current.name))).equals(archive), true);

  await writeFile(join(saveDir, 'legacy-name.timeline'), await sampleTimeline({ title: 'Legacy Title', meta: { id: 'legacy-title' } }));
  check('old noncanonical filenames reserve their timeline title', (await responseJson(await checkTitle('Legacy Title'))).available, false);

  const other = await sampleTimeline({ title: 'Other Timeline', meta: { id: 'other-timeline' } });
  await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: other });
  const collision = await fetch(`${base}/api/save/${encodeURIComponent(current.name)}`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/zip', 'If-Match': current.revision }, body: other });
  check('updates cannot take another timeline title', [collision.status, (await responseJson(collision)).code], [409, 'title-conflict']);

  const disposable = await sampleTimeline({ title: 'Disposable Timeline', meta: { id: 'disposable-timeline' } });
  const disposableResponse = await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: disposable });
  const disposableSave = await responseJson(disposableResponse);
  const deleteEntry = (await responseJson(await fetch(`${base}/api/timelines`, { headers }))).find((entry) => entry.name === disposableSave.name);
  check('delete refuses a stale revision', (await fetch(`${base}/api/timelines/${encodeURIComponent(deleteEntry.name)}`, { method: 'DELETE', headers: { ...headers, 'If-Match': 'stale-revision' } })).status, 409);
  check('stale delete preserves the saved archive', (await readFile(join(saveDir, disposableSave.name))).equals(disposable), true);
  check('delete rejects cross-origin mutation', (await fetch(`${base}/api/timelines/${encodeURIComponent(disposableSave.name)}`, { method: 'DELETE', headers: { Origin: 'http://elsewhere.test', 'If-Match': deleteEntry.revision } })).status, 403);
  check('delete requires a listed revision', (await fetch(`${base}/api/timelines/${encodeURIComponent(disposableSave.name)}`, { method: 'DELETE', headers })).status, 428);
  const removed = await fetch(`${base}/api/timelines/${encodeURIComponent(disposableSave.name)}`, { method: 'DELETE', headers: { ...headers, 'If-Match': deleteEntry.revision } });
  check('confirmed same-origin delete removes the archive', [removed.status, (await readdir(saveDir)).includes(disposableSave.name)], [204, false]);
  check('deleted archive disappears from the library listing', (await responseJson(await fetch(`${base}/api/timelines`, { headers }))).some((entry) => entry.name === disposableSave.name), false);
  check('delete rejects invalid timeline filenames', (await fetch(`${base}/api/timelines/not-a-timeline.txt`, { method: 'DELETE', headers: { ...headers, 'If-Match': 'anything' } })).status, 400);

  const crossSite = await fetch(`${base}/api/save`, { method: 'POST', headers: { Origin: 'http://elsewhere.test', 'Content-Type': 'application/zip' }, body: first });
  check('cross-origin writes are rejected', crossSite.status, 403);
} finally {
  child.kill();
  await once(child, 'exit').catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}

done('server');
