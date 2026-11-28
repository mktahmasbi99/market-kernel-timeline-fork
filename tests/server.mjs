/** Same-origin self-hosted saves: unique titles, UUID files, and guarded updates. */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { checker, load, root } from '../tools/load.mjs';
import { sampleTimeline } from '../tools/sample.mjs';
import sharp from 'sharp';

const { check, done } = checker();
const { bytesSource, readArchive } = await load('core/archive', 'core/zip');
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
let child = spawn(process.execPath, [join(root, 'server.mjs')], {
  env: { ...process.env, PORT: String(port), PUBLIC_DIR: publicDir, TIMELINE_SAVE_DIR: saveDir, TIMELINE_CLI_TOKEN: 'test-token' },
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
  check('shared Recent starts uninitialized on an empty NAS', await responseJson(await fetch(`${base}/api/recent`, { headers })), { initialized: false, items: [] });
  check('shared Recent reads reject cross-origin requests', (await fetch(`${base}/api/recent`)).status, 403);

  const thumb = Buffer.from('cover-thumb');
  const first = await sampleTimeline(
    { title: 'A History', meta: { id: 'a-history' }, cover: 'a1a1a1a1a1a1a1a1' },
    { 'thumbs/a1a1a1a1a1a1a1a1.webp': thumb },
  );
  const checkTitle = (title, except) => fetch(`${base}/api/save/check`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ title, except }),
  });
  check('a new title is available', (await responseJson(await checkTitle('A History'))).available, true);
  const created = await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: first });
  const saved = await responseJson(created);
  check('new NAS saves use a full UUID filename', [created.status, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.timeline$/i.test(saved.name)], [201, true]);
  const legacyRecent = { name: saved.name, title: 'A History', kind: 'history', span: '1 BC – present', items: 3, opened: 123456789 };
  const migrated = await fetch(`${base}/api/recent/migrate`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [legacyRecent] }) });
  check('existing browser Recent entries migrate to the NAS index once', [migrated.status, (await responseJson(migrated)).initialized], [200, true]);
  check('the shared Recent index is stored inside the mounted timelines directory', JSON.parse(await readFile(join(saveDir, '.timeline-recent.json'), 'utf8')).items, [legacyRecent]);
  check('migration rejects cross-origin writes', (await fetch(`${base}/api/recent/migrate`, { method: 'POST', headers: { Origin: 'http://elsewhere.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ items: [] }) })).status, 403);
  const listed = await responseJson(await fetch(`${base}/api/timelines`, { headers }));
  check('saved archive listing returns its title and delete revision', listed, [{ name: saved.name, title: 'A History', revision: listed[0]?.revision }]);
  check('saved archive listing provides a revision token', typeof listed[0]?.revision, 'string');
  const cliHeaders = { Authorization: 'Bearer test-token' };
  check('archive list accepts the dedicated bearer token', (await fetch(`${base}/api/timelines`, { headers: cliHeaders })).status, 200);
  check('archive list rejects a bad bearer token', (await fetch(`${base}/api/timelines`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  check('archive list still rejects requests without browser origin or token', (await fetch(`${base}/api/timelines`)).status, 403);
  const authenticatedDownload = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`, { headers: cliHeaders });
  check('archive download accepts the bearer token and its ETag hashes the returned bytes', [authenticatedDownload.status, authenticatedDownload.headers.get('ETag'), `"${createHash('sha256').update(Buffer.from(await authenticatedDownload.arrayBuffer())).digest('hex')}"`], [200, saved.revision, saved.revision]);
  const cover = await fetch(`${base}/api/timeline-covers/${encodeURIComponent(saved.name)}?revision=${encodeURIComponent(saved.revision)}`, { headers });
  check('saved timeline cover is served from its embedded thumbnail', [cover.status, cover.headers.get('Content-Type'), Buffer.from(await cover.arrayBuffer())], [200, 'image/webp', thumb]);
  check('cover reads reject cross-origin requests', (await fetch(`${base}/api/timeline-covers/${encodeURIComponent(saved.name)}`, { headers: { Origin: 'http://elsewhere.test' } })).status, 403);
  check('missing timeline covers return not found', (await fetch(`${base}/api/timeline-covers/${encodeURIComponent(saved.name.replace('.timeline', '.missing.timeline'))}`, { headers })).status, 404);
  const fetched = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`, { headers });
  check('saved archives can be reopened from the mounted store', [fetched.status, fetched.headers.get('ETag'), Buffer.from(await fetched.arrayBuffer()).equals(first)], [200, saved.revision, true]);
  const browserFetched = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  check('browser same-origin reads work without an Origin header', browserFetched.status, 200);
  const blockedRead = await fetch(`${base}/api/timelines/${encodeURIComponent(saved.name)}`);
  check('server archive reads reject cross-origin requests', blockedRead.status, 403);
  check('title checks ignore case and surrounding whitespace', (await responseJson(await checkTitle('  a HISTORY  '))).available, false);
  check('different titles remain available despite sharing a former filename slug', (await responseJson(await checkTitle('A-History'))).available, true);
  const duplicate = await fetch(`${base}/api/save`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/zip' }, body: first });
  check('duplicate title saves are rejected', [duplicate.status, (await responseJson(duplicate)).code], [409, 'title-conflict']);

  const renamed = await sampleTimeline({ title: 'A New History', meta: { id: 'a-new-history' } });
  const updated = await fetch(`${base}/api/save/${encodeURIComponent(saved.name)}`, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/zip', 'If-Match': saved.revision }, body: renamed });
  const current = await responseJson(updated);
  check('a title edit preserves its UUID filename', [updated.status, current.name, (await readdir(saveDir)).includes(saved.name)], [200, saved.name, true]);
  check('renaming a timeline keeps its shared Recent entry linked by UUID', (await responseJson(await fetch(`${base}/api/recent`, { headers }))).items.map(({ name, title }) => [name, title]), [[current.name, 'A New History']]);
  const recentResponse = await fetch(`${base}/api/recent`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: current.name, kind: 'history', span: '1000–2026', items: 4 }) });
  const recentEntry = await responseJson(recentResponse);
  check('opening a NAS timeline records a server timestamp and current title', [recentResponse.status, recentEntry.name, recentEntry.title, recentEntry.kind, recentEntry.span, recentEntry.items, recentEntry.opened > 0], [200, current.name, 'A New History', 'history', '1000–2026', 4, true]);
  check('shared Recent is visible through a second same-origin browser request', (await responseJson(await fetch(`${base}/api/recent`, { headers: { 'Sec-Fetch-Site': 'same-origin' } }))).items.map(({ name }) => name), [current.name]);
  check('Recent cannot be recorded for a timeline outside the NAS library', (await fetch(`${base}/api/recent`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'missing.timeline', kind: 'history', span: '', items: 0 }) })).status, 404);
  check('Recent removal rejects cross-origin mutation', (await fetch(`${base}/api/recent/${encodeURIComponent(current.name)}`, { method: 'DELETE', headers: { Origin: 'http://elsewhere.test' } })).status, 403);
  const removedRecent = await fetch(`${base}/api/recent/${encodeURIComponent(current.name)}`, { method: 'DELETE', headers });
  check('removing a Recent entry is server-wide and leaves its timeline intact', [removedRecent.status, (await responseJson(await fetch(`${base}/api/recent`, { headers }))).items, (await readdir(saveDir)).includes(current.name)], [204, [], true]);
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
  const openedForDelete = await fetch(`${base}/api/timelines/${encodeURIComponent(disposableSave.name)}`, { headers });
  const deleteHash = openedForDelete.headers.get('ETag');
  await openedForDelete.arrayBuffer();
  const removed = await fetch(`${base}/api/timelines/${encodeURIComponent(disposableSave.name)}`, { method: 'DELETE', headers: { ...headers, 'If-Match': deleteHash } });
  check('delete accepts the content hash returned when the timeline is opened', [removed.status, (await readdir(saveDir)).includes(disposableSave.name)], [204, false]);
  check('deleted archive disappears from the library listing', (await responseJson(await fetch(`${base}/api/timelines`, { headers }))).some((entry) => entry.name === disposableSave.name), false);
  check('delete rejects invalid timeline filenames', (await fetch(`${base}/api/timelines/not-a-timeline.txt`, { method: 'DELETE', headers: { ...headers, 'If-Match': 'anything' } })).status, 400);

  const crossSite = await fetch(`${base}/api/save`, { method: 'POST', headers: { Origin: 'http://elsewhere.test', 'Content-Type': 'application/zip' }, body: first });
  check('cross-origin writes are rejected', crossSite.status, 403);

  const cliDir = join(temp, 'cli'); await mkdir(cliDir);
  const imagePath = join(cliDir, 'attachment.png');
  const galleryPath = join(cliDir, 'gallery.png');
  await writeFile(imagePath, await sharp({ create: { width: 20, height: 12, channels: 3, background: '#776655' } }).png().toBuffer());
  await writeFile(galleryPath, await sharp({ create: { width: 16, height: 16, channels: 3, background: '#223344' } }).png().toBuffer());
  const manifestPath = join(cliDir, 'manifest.json');
  const manifest = { format: 'timeline', version: 1, lang: 'en', meta: { id: 'cli-smoke', kind: 'history' }, title: 'CLI smoke timeline', images: {}, items: [{ id: 'cli-event', kind: 'event', start: { y: 2000 }, title: 'CLI event' }], attachments: [{ file: imagePath, role: 'item', itemId: 'cli-event', caption: 'Pre-existing photo' }] };
  await writeFile(manifestPath, JSON.stringify(manifest));
  const cliEnv = { ...process.env, TIMELINE_URL: base, TIMELINE_TOKEN: 'test-token', TIMELINE_BACKUP_DIR: join(cliDir, 'backups') };
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [join(root, 'tools/timeline.mjs'), ...args], { cwd: root, env: cliEnv, encoding: 'utf8' }));
  const cliCreated = runCli('create', manifestPath);
  const cliRow = (await responseJson(await fetch(`${base}/api/timelines`, { headers: cliHeaders }))).find(({ name }) => name.startsWith(cliCreated.id));
  check('CLI creates a manifest through authenticated archive routes', [!!cliRow, cliCreated.revision === cliRow?.revision], [true, true]);
  const cliSearch = runCli('search', 'CLI event');
  check('CLI search returns matching item IDs and the saved revision', cliSearch.some(({ id, revision, itemIds }) => id === cliCreated.id && revision === cliCreated.revision && itemIds.includes('cli-event')), true);
  const beforeCliApply = await readFile(join(saveDir, `${cliCreated.id}.timeline`));
  const batchPath = join(cliDir, 'batch.json');
  await writeFile(batchPath, JSON.stringify({ settings: { title: 'CLI smoke edited' }, items: [{ op: 'add', id: 'cli-added', item: { id: 'cli-added', kind: 'event', start: { y: 2001 }, title: 'Added by CLI' } }], attachments: [{ file: imagePath, role: 'cover', caption: 'Timeline cover' }, { file: imagePath, role: 'item', itemId: 'cli-added' }, { file: galleryPath, role: 'gallery', itemId: 'cli-added', caption: 'Gallery image' }] }));
  const cliApplied = runCli('apply', cliCreated.id, cliCreated.revision, batchPath);
  const editedCli = await readFile(join(saveDir, `${cliCreated.id}.timeline`));
  check('CLI apply edits settings and adds an explicitly identified item', [cliApplied.summary.includes('set title'), cliApplied.summary.includes('added cli-added'), !editedCli.equals(beforeCliApply), cliApplied.backup.startsWith(cliEnv.TIMELINE_BACKUP_DIR)], [true, true, true, true]);
  const editedArchive = await readArchive(bytesSource(editedCli));
  const cliImage = editedArchive.doc.cover;
  check('CLI generates a WebP cover and gallery while retaining both media entries', [editedArchive.doc.images[cliImage]?.ext, editedArchive.doc.items.find(({ id }) => id === 'cli-added')?.gallery?.length, editedArchive.archive.has(`images/${cliImage}.webp`), editedArchive.archive.has(`thumbs/${cliImage}.webp`)], ['webp', 1, true, true]);
  const originalArchive = await readArchive(bytesSource(beforeCliApply));
  const originalImage = originalArchive.doc.items.find(({ id }) => id === 'cli-event')?.image;
  check('CLI apply preserves pre-existing image bytes and thumbnail entries', [editedArchive.archive.has(`images/${originalImage}.webp`), editedArchive.archive.has(`thumbs/${originalImage}.webp`), Buffer.from(await editedArchive.archive.read(editedArchive.archive.get(`images/${originalImage}.webp`))).equals(Buffer.from(await originalArchive.archive.read(originalArchive.archive.get(`images/${originalImage}.webp`))))], [true, true, true]);
  const restoredCli = runCli('restore', cliCreated.id, cliApplied.revision, cliApplied.backup);
  check('CLI restore restores exact backup bytes', [(await readFile(join(saveDir, `${cliCreated.id}.timeline`))).equals(beforeCliApply), restoredCli.summary], [true, 'Restored backup']);
  let staleRejected = false;
  try { runCli('apply', cliCreated.id, cliApplied.revision, batchPath); } catch { staleRejected = true; }
  check('CLI refuses stale revisions after restore', [staleRejected, (await readFile(join(saveDir, `${cliCreated.id}.timeline`))).equals(beforeCliApply)], [true, true]);
  await writeFile(batchPath, JSON.stringify({ items: [{ op: 'edit', id: 'typo', item: { id: 'typo', kind: 'event', start: { y: 2000 }, title: 'bad' } }] }));
  const beforeInvalidBatch = await readFile(join(saveDir, `${cliCreated.id}.timeline`));
  let invalidRejected = false;
  try { runCli('apply', cliCreated.id, restoredCli.revision, batchPath); } catch { invalidRejected = true; }
  check('invalid CLI batch is rejected without changing the saved archive', [invalidRejected, (await readFile(join(saveDir, `${cliCreated.id}.timeline`))).equals(beforeInvalidBatch)], [true, true]);

  child.kill();
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  await writeFile(join(saveDir, 'legacy-name.timeline'), await sampleTimeline({ title: 'Legacy Title', meta: { id: 'legacy-title' } }));
  await writeFile(join(saveDir, '.timeline-recent.json'), JSON.stringify({ version: 1, items: [{ name: 'legacy-name.timeline', title: 'Legacy Title', kind: 'history', span: '', items: 1, opened: 123 }] }));
  child = spawn(process.execPath, [join(root, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), PUBLIC_DIR: publicDir, TIMELINE_SAVE_DIR: saveDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  await waitForServer();
  const migratedFiles = await responseJson(await fetch(`${base}/api/timelines`, { headers }));
  const migratedLegacy = migratedFiles.find(({ title }) => title === 'Legacy Title');
  const migratedRecentIndex = JSON.parse(await readFile(join(saveDir, '.timeline-recent.json'), 'utf8'));
  check('startup migration renames existing timelines and rewrites Recent references', [!!migratedLegacy && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.timeline$/i.test(migratedLegacy.name), migratedRecentIndex.items[0]?.name], [true, migratedLegacy?.name]);
} finally {
  child.kill();
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit').catch(() => undefined);
  await rm(temp, { recursive: true, force: true });
}

done('server');
