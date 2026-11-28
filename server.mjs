import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = resolve(process.env.PUBLIC_DIR || fileURLToPath(new URL('./public/', import.meta.url)));
const saveDir = resolve(process.env.TIMELINE_SAVE_DIR || '/data/timelines');
const recentPath = resolve(saveDir, '.timeline-recent.json');
if (saveDir === root || saveDir.startsWith(root + sep)) throw new Error('TIMELINE_SAVE_DIR must be outside the web root.');
const maxBytes = 4 * 1024 * 1024 * 1024;
const maxRecent = 12;
const cliToken = process.env.TIMELINE_CLI_TOKEN || '';
let writes = Promise.resolve();
let recentWrites = Promise.resolve();

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

function filenameFrom(path) {
  try {
    const name = decodeURIComponent(path.slice('/api/save/'.length));
    return /^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(name) ? name : null;
  } catch {
    return null;
  }
}

function titleKey(title) {
  return title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

const isUuidName = (name) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.timeline$/i.test(name);
const migrationPath = resolve(saveDir, '.timeline-uuid-migration.json');

async function readRange(file, offset, length) {
  const data = Buffer.alloc(length);
  const { bytesRead } = await file.read(data, 0, length, offset);
  if (bytesRead !== length) throw new Error('Truncated timeline archive.');
  return data;
}

async function timelineInfo(path, includeCover = false) {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size < 22 || size > maxBytes) throw new Error('Invalid timeline archive size.');
    const tailSize = Math.min(size, 22 + 0xffff);
    const tail = await readRange(file, size - tailSize, tailSize);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw new Error('Timeline archive directory is missing.');
    const count = tail.readUInt16LE(end + 10);
    const directorySize = tail.readUInt32LE(end + 12);
    const directoryOffset = tail.readUInt32LE(end + 16);
    if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff || directorySize > 32 * 1024 * 1024) throw new Error('Unsupported timeline archive directory.');
    const directory = await readRange(file, directoryOffset, directorySize);
    let cursor = 0;
    const entries = [];
    for (let i = 0; i < count; i++) {
      if (directory.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Damaged timeline archive directory.');
      const flags = directory.readUInt16LE(cursor + 8);
      const method = directory.readUInt16LE(cursor + 10);
      const compressedSize = directory.readUInt32LE(cursor + 20);
      const size = directory.readUInt32LE(cursor + 24);
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const offset = directory.readUInt32LE(cursor + 42);
      const name = directory.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      entries.push({ name, flags, method, compressedSize, size, offset });
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    const jsonEntries = entries.filter((entry) => entry.name === 'timeline.json' || /^([^/]+)\/timeline\.json$/.test(entry.name));
    if (jsonEntries.length !== 1) throw new Error('timeline.json is missing or ambiguous.');
    const entry = jsonEntries[0];
    if (entry.flags & 1 || entry.size > 64 * 1024 * 1024) throw new Error('Unsupported timeline.json entry.');
    const local = await readRange(file, entry.offset, 30);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('Timeline archive entry is damaged.');
    const dataOffset = entry.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const compressed = await readRange(file, dataOffset, entry.compressedSize);
    const data = entry.method === 0 ? compressed : entry.method === 8 ? inflateRawSync(compressed, { maxOutputLength: 64 * 1024 * 1024 }) : null;
    if (!data || data.length !== entry.size) throw new Error('Unsupported timeline.json compression.');
    const json = JSON.parse(data.toString('utf8'));
    if (typeof json.title !== 'string' || !json.title.trim()) throw new Error('Timeline title is missing.');
    if (!includeCover || typeof json.cover !== 'string' || !/^[0-9a-f]{8,64}$/.test(json.cover)) return { title: json.title };
    const image = json.images?.[json.cover];
    if (!image || !['webp', 'png', 'jpg', 'svg'].includes(image.ext)) return { title: json.title };
    const prefix = entry.name.slice(0, -'timeline.json'.length);
    const media = entries.find(({ name }) => name === `${prefix}thumbs/${json.cover}.webp`)
      || entries.find(({ name }) => name === `${prefix}images/${json.cover}.${image.ext}`);
    if (!media || media.flags & 1 || media.size > 32 * 1024 * 1024 || media.compressedSize > 32 * 1024 * 1024) return { title: json.title };
    const header = await readRange(file, media.offset, 30);
    if (header.readUInt32LE(0) !== 0x04034b50) throw new Error('Timeline image entry is damaged.');
    const mediaOffset = media.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const mediaCompressed = await readRange(file, mediaOffset, media.compressedSize);
    const mediaData = media.method === 0 ? mediaCompressed : media.method === 8 ? inflateRawSync(mediaCompressed, { maxOutputLength: 32 * 1024 * 1024 }) : null;
    if (!mediaData || mediaData.length !== media.size) throw new Error('Unsupported timeline image compression.');
    const thumb = media.name.endsWith('.webp');
    const type = thumb || image.ext === 'webp' ? 'image/webp' : image.ext === 'jpg' ? 'image/jpeg' : `image/${image.ext}`;
    return { title: json.title, cover: mediaData, type };
  } finally {
    await file.close();
  }
}

async function timelineTitle(path) {
  return (await timelineInfo(path)).title;
}

async function titleConflict(title, exceptName) {
  const wantedTitle = titleKey(title);
  for (const name of await readdir(saveDir).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
    if (!name.toLowerCase().endsWith('.timeline') || name === exceptName) continue;
    const path = resolve(saveDir, name);
    try {
      if (!(await lstat(path)).isFile()) continue;
      if (titleKey(await timelineTitle(path)) === wantedTitle) return true;
    } catch {
      // An unreadable archive still reserves its filename, but cannot claim a title.
    }
  }
  return false;
}

async function migrateUuidNames() {
  await mkdir(saveDir, { recursive: true });
  let journal = {};
  try { journal = JSON.parse(await readFile(migrationPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) || Object.entries(journal).some(([oldName, newName]) =>
    !/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(oldName) || !isUuidName(newName))) {
    throw new Error('The NAS UUID migration journal is invalid.');
  }
  const saveJournal = async () => {
    const temporary = `${migrationPath}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(journal), { flag: 'wx', mode: 0o600 }); await rename(temporary, migrationPath); }
    finally { await rm(temporary, { force: true }).catch(() => undefined); }
  };
  for (const name of await readdir(saveDir)) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(name) || isUuidName(name)) continue;
    if (!journal[name]) journal[name] = `${randomUUID()}.timeline`;
  }
  await saveJournal();
  for (const [oldName] of Object.entries(journal)) {
    const oldPath = resolve(saveDir, oldName);
    let exists = true;
    try { await lstat(oldPath); }
    catch (error) { if (error.code === 'ENOENT') exists = false; else throw error; }
    if (exists) {
      let targetExists = true;
      try { await lstat(resolve(saveDir, journal[oldName])); }
      catch (error) { if (error.code === 'ENOENT') targetExists = false; else throw error; }
      if (targetExists) {
        journal[oldName] = `${randomUUID()}.timeline`;
        await saveJournal();
      }
      await rename(oldPath, resolve(saveDir, journal[oldName]));
    }
    const migratedName = journal[oldName];
    await updateRecentIndex(async () => {
      const current = await readRecentIndex();
      if (current?.some((entry) => entry.name === oldName)) {
        await writeRecentIndex(current.map((entry) => entry.name === oldName ? { ...entry, name: migratedName } : entry));
      }
    });
    delete journal[oldName];
    await saveJournal();
  }
  await rm(migrationPath, { force: true });
}

function sameOrigin(req) {
  const proto = req.headers['x-forwarded-proto']?.split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
  return !!req.headers.origin && req.headers.origin === `${proto}://${req.headers.host}` && req.headers['sec-fetch-site'] !== 'cross-site';
}

function sameOriginRead(req) {
  return sameOrigin(req) || (!req.headers.origin && req.headers['sec-fetch-site'] === 'same-origin');
}

function archiveAccess(req, write = false) {
  const originAllowed = write ? sameOrigin(req) : sameOriginRead(req);
  const authorization = req.headers.authorization || '';
  const tokenAllowed = !!cliToken && authorization.startsWith('Bearer ') && authorization.slice(7) === cliToken;
  return originAllowed || tokenAllowed;
}

async function requestJson(req) {
  let text = '';
  for await (const chunk of req) {
    text += chunk.toString('utf8');
    if (text.length > 8192) throw Object.assign(new Error('Request is too large.'), { statusCode: 413 });
  }
  return JSON.parse(text);
}

function json(res, status, value, headers = {}) {
  send(res, status, JSON.stringify(value), { 'Content-Type': 'application/json', ...headers });
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `"${hash.digest('hex')}"`;
}

async function digestHandle(file, size) {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  for (let position = 0; position < size;) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (!bytesRead) throw new Error('Timeline archive changed while it was being read.');
    hash.update(chunk.subarray(0, bytesRead));
    position += bytesRead;
  }
  return `"${hash.digest('hex')}"`;
}

async function savedTimelines() {
  const names = await readdir(saveDir).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  const files = [];
  for (const name of names) {
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(name)) continue;
    const path = resolve(saveDir, name);
    try {
      const info = await lstat(path, { bigint: true });
      if (!info.isFile()) continue;
      let title = name.slice(0, -'.timeline'.length);
      try { title = await timelineTitle(path); } catch { /* Keep damaged archives visible so they can be removed. */ }
      files.push({ name, title, revision: await digest(path) });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return files.sort((a, b) => a.title.localeCompare(b.title));
}

function updateRecentIndex(operation) {
  const result = recentWrites.then(operation);
  recentWrites = result.catch(() => undefined);
  return result;
}

async function readRecentIndex() {
  try {
    const index = JSON.parse(await readFile(recentPath, 'utf8'));
    if (index.version !== 1 || !Array.isArray(index.items)) throw new Error('The NAS Recent index is invalid.');
    if (index.items.some((item) => !item || typeof item.name !== 'string' || typeof item.title !== 'string' || !['history', 'life'].includes(item.kind) || typeof item.span !== 'string' || !Number.isSafeInteger(item.items) || !Number.isFinite(item.opened))) {
      throw new Error('The NAS Recent index is invalid.');
    }
    return index.items;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeRecentIndex(items) {
  await mkdir(saveDir, { recursive: true });
  const temporary = resolve(saveDir, `.recent-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify({ version: 1, items }), { flag: 'wx', mode: 0o600 });
    await rename(temporary, recentPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function recentEntry(input, saved, opened) {
  if (!input || typeof input !== 'object' || input.name !== saved.name) return null;
  if (!['history', 'life'].includes(input.kind) || typeof input.span !== 'string' || input.span.length > 300) return null;
  if (!Number.isSafeInteger(input.items) || input.items < 0 || input.items > 1_000_000) return null;
  if (!Number.isFinite(opened) || opened < 0) return null;
  return { name: saved.name, title: saved.title, kind: input.kind, span: input.span, items: input.items, opened };
}

async function getRecentIndex() {
  await writes;
  const files = await savedTimelines();
  return updateRecentIndex(async () => {
    const current = await readRecentIndex();
    if (!current) return { initialized: false, items: [] };
    const byName = new Map(files.map((file) => [file.name, file]));
    const items = current
      .filter((entry) => byName.has(entry.name))
      .map((entry) => ({ ...entry, title: byName.get(entry.name).title }))
      .sort((a, b) => b.opened - a.opened)
      .slice(0, maxRecent);
    if (items.length !== current.length) await writeRecentIndex(items);
    return { initialized: true, items };
  });
}

async function addRecentEntry(input) {
  await writes;
  const saved = (await savedTimelines()).find((file) => file.name === input?.name);
  if (!saved) throw Object.assign(new Error('The timeline is not saved on this NAS.'), { statusCode: 404 });
  const entry = recentEntry(input, saved, Date.now());
  if (!entry) throw Object.assign(new Error('Invalid Recent entry.'), { statusCode: 400 });
  return updateRecentIndex(async () => {
    const current = await readRecentIndex() ?? [];
    const items = [entry, ...current.filter((item) => item.name !== entry.name)].sort((a, b) => b.opened - a.opened).slice(0, maxRecent);
    await writeRecentIndex(items);
    return entry;
  });
}

async function migrateRecentEntries(input) {
  if (!input || !Array.isArray(input.items)) throw Object.assign(new Error('Invalid Recent migration.'), { statusCode: 400 });
  await writes;
  const files = new Map((await savedTimelines()).map((file) => [file.name, file]));
  return updateRecentIndex(async () => {
    if (await readRecentIndex()) return false;
    const unique = new Map();
    for (const item of input.items.slice(0, maxRecent)) {
      const saved = files.get(item?.name);
      const entry = saved && recentEntry(item, saved, item.opened);
      if (entry && !unique.has(entry.name)) unique.set(entry.name, entry);
    }
    const items = [...unique.values()].sort((a, b) => b.opened - a.opened).slice(0, maxRecent);
    await writeRecentIndex(items);
    return true;
  });
}

async function removeRecentEntry(name, initialize = true) {
  return updateRecentIndex(async () => {
    const current = await readRecentIndex();
    if (!current && !initialize) return;
    await writeRecentIndex((current ?? []).filter((item) => item.name !== name));
  });
}

async function removeTimeline(res, name, expectedRevision) {
  const operation = writes.then(async () => {
    const path = resolve(saveDir, name);
    let info;
    try {
      info = await lstat(path, { bigint: true });
    } catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(new Error('Timeline not found.'), { statusCode: 404 });
      throw error;
    }
    if (!info.isFile()) throw Object.assign(new Error('Not a regular timeline file.'), { statusCode: 400 });
    if (await digest(path) !== expectedRevision) throw Object.assign(new Error('This file changed since it was opened. Reopen it and try again.'), { statusCode: 409, code: 'revision-conflict' });
    await rm(path);
  });
  writes = operation.catch(() => undefined);
  try {
    await operation;
    await removeRecentEntry(name, false).catch(() => undefined);
    send(res, 204, '');
  } catch (error) {
    if (error.code) return json(res, error.statusCode || 500, { code: error.code, error: error.message });
    send(res, error.statusCode || 500, error.message || 'Could not delete timeline.');
  }
}

async function stage(req, path) {
  let bytes = 0;
  const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
  try {
    await pipeline(req, new Transform({ transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > maxBytes ? new Error('File exceeds the .timeline size limit.') : null, chunk);
    } }), output);
    return bytes;
  } catch (error) {
    output.destroy();
    await rm(path, { force: true });
    throw error;
  }
}

async function publish(req, res, oldName) {
  if (oldName && !/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(oldName)) return send(res, 400, 'Invalid filename.');
  const temporary = resolve(saveDir, `.upload-${randomUUID()}`);
  try {
    await mkdir(saveDir, { recursive: true });
    const bytes = await stage(req, temporary);
    if (bytes < 4) return send(res, 400, 'The upload is not a timeline archive.');
    const title = await timelineTitle(temporary);
    const name = oldName || `${randomUUID()}.timeline`;
    const destination = resolve(saveDir, name);
    const revision = await digest(temporary);
    let status = 201;
    const operation = writes.then(async () => {
      if (await titleConflict(title, oldName)) throw Object.assign(new Error('Title already used.'), { statusCode: 409, code: 'title-conflict' });
      if (req.method === 'POST') {
        status = 201;
        await link(temporary, destination).catch((error) => {
          if (error.code === 'EEXIST') throw Object.assign(new Error('Filename already used.'), { statusCode: 409, code: 'title-conflict' });
          throw error;
        });
      } else {
        const source = resolve(saveDir, oldName);
        let current;
        try {
          if (!(await lstat(source)).isFile()) throw Object.assign(new Error('Not a regular file.'), { statusCode: 400 });
          current = await digest(source);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (!current || req.headers['if-match'] !== current) throw Object.assign(new Error('This file changed since it was last saved.'), { statusCode: 409, code: 'revision-conflict' });
        if (oldName !== name) {
          try {
            await link(source, destination);
          } catch (error) {
            if (error.code === 'EEXIST') throw Object.assign(new Error('Filename already used.'), { statusCode: 409, code: 'title-conflict' });
            throw error;
          }
          try {
            await rename(temporary, destination);
            await rm(source);
          } catch (error) {
            await rm(destination, { force: true });
            throw error;
          }
        } else {
          await rename(temporary, destination);
        }
        status = 200;
      }
    });
    writes = operation.catch(() => undefined);
    await operation;
    json(res, status, { name, revision }, { ETag: revision });
  } catch (error) {
    const status = error.statusCode || (error.message.includes('size limit') ? 413 : 500);
    if (error.code) return json(res, status, { code: error.code, error: error.message });
    send(res, status, error.message || 'Save failed.');
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

await migrateUuidNames();
createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/api/save' && req.method === 'GET') return send(res, 200, '{"enabled":true}', { 'Content-Type': 'application/json' });
  if (url.pathname === '/api/recent') {
    if (req.method === 'GET') {
      if (!sameOriginRead(req)) return send(res, 403, 'Same-origin request required.');
      try { return json(res, 200, await getRecentIndex()); }
      catch (error) { return send(res, 500, error.message || 'Could not read Recent.'); }
    }
    if (req.method === 'POST') {
      if (!sameOrigin(req)) return send(res, 403, 'Same-origin request required.');
      try { return json(res, 200, await addRecentEntry(await requestJson(req))); }
      catch (error) { return send(res, error.statusCode || 500, error.message || 'Could not update Recent.'); }
    }
    return send(res, 405, 'Method not allowed.');
  }
  if (url.pathname === '/api/recent/migrate') {
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed.');
    if (!sameOrigin(req)) return send(res, 403, 'Same-origin request required.');
    try { return json(res, 200, { initialized: await migrateRecentEntries(await requestJson(req)) }); }
    catch (error) { return send(res, error.statusCode || 500, error.message || 'Could not migrate Recent.'); }
  }
  if (url.pathname.startsWith('/api/recent/')) {
    if (req.method !== 'DELETE') return send(res, 405, 'Method not allowed.');
    if (!sameOrigin(req)) return send(res, 403, 'Same-origin request required.');
    const name = filenameFrom(url.pathname.replace('/api/recent/', '/api/save/'));
    if (!name) return send(res, 400, 'Invalid filename.');
    try { await removeRecentEntry(name); return send(res, 204, ''); }
    catch (error) { return send(res, 500, error.message || 'Could not update Recent.'); }
  }
  if (url.pathname === '/api/timelines') {
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed.');
    if (!archiveAccess(req)) return send(res, cliToken && req.headers.authorization ? 401 : 403, 'Archive access required.');
    try {
      await writes;
      return json(res, 200, await savedTimelines());
    } catch (error) {
      return send(res, 500, error.message || 'Could not list timelines.');
    }
  }
  if (url.pathname.startsWith('/api/timeline-covers/')) {
    if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed.');
    if (!sameOriginRead(req)) return send(res, 403, 'Same-origin request required.');
    const name = filenameFrom(`/api/save/${url.pathname.slice('/api/timeline-covers/'.length)}`);
    if (!name) return send(res, 400, 'Invalid filename.');
    try {
      const path = resolve(saveDir, name);
      if (!(await lstat(path)).isFile()) return send(res, 404, 'Timeline not found.');
      const info = await timelineInfo(path, true);
      if (!info.cover) return send(res, 404, 'Timeline cover not found.');
      res.writeHead(200, {
        'Content-Type': info.type,
        'Content-Length': info.cover.length,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : info.cover);
    } catch (error) {
      return send(res, error.code === 'ENOENT' ? 404 : 500, error.code === 'ENOENT' ? 'Timeline not found.' : 'Could not read timeline cover.');
    }
  }
  if (url.pathname.startsWith('/api/timelines/')) {
    if (!['GET', 'HEAD', 'DELETE'].includes(req.method)) return send(res, 405, 'Method not allowed.');
    if (req.method === 'DELETE' ? !sameOrigin(req) : !archiveAccess(req)) return send(res, 403, 'Same-origin request required.');
    const name = filenameFrom(url.pathname.replace('/api/timelines/', '/api/save/'));
    if (!name) return send(res, 400, 'Invalid filename.');
    if (req.method === 'DELETE') {
      const revision = req.headers['if-match'];
      if (!revision) return send(res, 428, 'If-Match is required.');
      return removeTimeline(res, name, revision);
    }
    try {
      const path = resolve(saveDir, name);
      const file = await open(path, 'r');
      let revision;
      let size;
      try {
        const info = await file.stat();
        if (!info.isFile()) { await file.close(); return send(res, 404, 'Timeline not found.'); }
        size = info.size;
        revision = await digestHandle(file, size);
      } catch (error) { await file.close().catch(() => undefined); throw error; }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ETag: revision,
      });
      if (req.method === 'HEAD') { await file.close(); return res.end(); }
      try { return await pipeline(file.createReadStream({ start: 0, end: size - 1, autoClose: false }), res); }
      finally { await file.close().catch(() => undefined); }
    } catch (error) {
      if (error.code === 'ENOENT') return send(res, 404, 'Timeline not found.');
      if (!res.headersSent) return send(res, 500, error.message || 'Could not read timeline.');
      res.destroy(error);
      return;
    }
  }
  if (url.pathname === '/api/save/check' && req.method === 'POST') {
    if (!sameOrigin(req)) return send(res, 403, 'Same-origin request required.');
    try {
      const body = await requestJson(req);
      if (typeof body.title !== 'string' || !body.title.trim()) return send(res, 400, 'A title is required.');
      const except = typeof body.except === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]*\.timeline$/u.test(body.except) ? body.except : undefined;
      await writes;
      return json(res, 200, { available: !(await titleConflict(body.title, except)) });
    } catch (error) {
      return send(res, error.statusCode || 400, error.message || 'Invalid request.');
    }
  }
  if (url.pathname === '/api/save' && req.method === 'POST') {
    if (!archiveAccess(req, true)) return send(res, 403, 'Same-origin request required.');
    return publish(req, res);
  }
  if (url.pathname.startsWith('/api/save/')) {
    if (req.method !== 'PUT') return send(res, 405, 'Method not allowed.');
    if (!archiveAccess(req, true)) return send(res, 403, 'Same-origin request required.');
    const name = filenameFrom(url.pathname);
    if (!name) return send(res, 400, 'Invalid filename.');
    if (req.method === 'PUT' && !req.headers['if-match']) return send(res, 428, 'If-Match is required.');
    return publish(req, res, name);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed.');
  let path;
  try {
    path = resolve(root, `.${decodeURIComponent(url.pathname)}`);
  } catch {
    return send(res, 404, 'Not found.');
  }
  if (path !== root && !path.startsWith(root + sep)) return send(res, 404, 'Not found.');
  try {
    if ((await stat(path)).isDirectory()) path = resolve(path, 'index.html');
    let body = await readFile(path);
    if (extname(path) === '.html' && path === resolve(root, 'index.html')) {
      body = Buffer.from(body.toString().replace('</head>', '<meta name="timeline-save-api" content="1"></head>'));
    }
    res.writeHead(200, { 'Content-Type': types[extname(path)] || 'application/octet-stream', 'Content-Length': body.length, 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    send(res, 404, 'Not found.');
  }
}).listen(Number(process.env.PORT || 80), '0.0.0.0');
