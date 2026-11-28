#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import sharp from 'sharp';
import { load } from './load.mjs';

const { readArchive, bytesSource, ZipWriter, memorySink, isJunk, readDoc, serializeDoc } = await load('core/archive', 'core/zip', 'core/model');
const base = process.env.TIMELINE_URL || '';
const token = process.env.TIMELINE_TOKEN || '';
const backupDir = resolve(process.env.TIMELINE_BACKUP_DIR || `${homedir()}/.timeline-cli/backups`);
const usage = 'timeline <list|search|create|apply|download|restore> …';
const fail = (message) => { console.error(message); process.exitCode = 1; };
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const keyFor = (id) => `${id.replace(/\.timeline$/, '')}`;
/** @param {Response} response @returns {Promise<any>} */
const responseJson = async (response) => /** @type {any} */ (await response.json());
const api = async (path, init = {}) => {
  if (!base) throw new Error('Set TIMELINE_URL.');
  const url = new URL(path, base);
  if (!['https:', 'http:'].includes(url.protocol) || (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('TIMELINE_URL must use HTTPS (HTTP is allowed only on loopback).');
  const headers = { ...(init.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  const response = await fetch(url, { ...init, headers });
  if (!response.ok) {
    const body = await response.text();
    if (response.status === 409) throw new Error('Revision conflict: read the timeline again before applying changes.');
    throw new Error(`Server returned ${response.status}${body ? `: ${body}` : ''}`);
  }
  return response;
};
const jsonFile = async (path) => JSON.parse(await readFile(path, 'utf8'));
async function list() {
  const rows = /** @type {any[]} */ (await responseJson(await api('/api/timelines')));
  return Promise.all(rows.map(async (row) => {
    const response = await api(`/api/timelines/${encodeURIComponent(row.name)}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const opened = await readArchive(bytesSource(bytes));
    return { id: keyFor(row.name), title: opened.doc.title, revision: response.headers.get('etag'), itemIds: opened.doc.items.map(({ id }) => id) };
  }));
}
async function backup(id, revision, bytes) {
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await chmod(backupDir, 0o700);
  const file = resolve(backupDir, `${keyFor(id)}.${revision.replace(/[^a-f0-9]/gi, '')}.timeline`);
  await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  return file;
}
async function publish(name, revision, bytes) {
  const response = await api(`/api/save/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'Content-Type': 'application/zip', 'If-Match': revision }, body: bytes });
  return responseJson(response);
}
async function buildArchive(doc, archive, prefix, replacements = new Map()) {
  const output = memorySink(); const writer = new ZipWriter(output.sink);
  await writer.add(`${prefix}timeline.json`, new TextEncoder().encode(serializeDoc(doc)));
  for (const entry of archive?.entries ?? []) {
    if (entry.name === `${prefix}timeline.json` || isJunk(entry.name)) continue;
    if (replacements.has(entry.name)) { await writer.add(entry.name, replacements.get(entry.name)); replacements.delete(entry.name); }
    else await writer.addRaw(entry, await archive.raw(entry));
  }
  for (const [name, bytes] of replacements) await writer.add(name, bytes);
  await writer.finish();
  const bytes = output.bytes();
  await readArchive(bytesSource(bytes));
  return bytes;
}
async function imageAttachment(doc, item, role, input, replacements, prefix = '') {
  const source = await readFile(input.file);
  const metadata = await sharp(source).metadata();
  if (!['jpeg', 'png', 'webp'].includes(metadata.format)) throw new Error(`Attachments must be JPEG, PNG, or WebP: ${input.file}`);
  const large = await sharp(source).rotate().webp({ quality: 84 }).toBuffer();
  const thumb = await sharp(large).resize({ width: 320, height: 240, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
  const info = await sharp(large).metadata(); const id = hash(large).slice(0, 16);
  doc.images[id] = { ext: 'webp', w: info.width, h: info.height, ...(input.caption ? { caption: input.caption } : {}), ...(input.credit ? { credit: input.credit } : {}) };
  replacements.set(`${prefix}images/${id}.webp`, large); replacements.set(`${prefix}thumbs/${id}.webp`, thumb);
  if (role === 'cover') doc.cover = id;
  else if (role === 'item') item.image = id;
  else { item.gallery ||= []; item.gallery.push(id); }
  return id;
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command) throw new Error(usage);
  if (command === 'list') { console.log(JSON.stringify(await list())); return; }
  if (command === 'search') {
    let rows;
    if (command === 'search') {
      const q = (args[0] || '').toLocaleLowerCase();
      const serverRows = /** @type {any[]} */ (await responseJson(await api('/api/timelines')));
      rows = await Promise.all(serverRows.map(async (saved) => {
        const response = await api(`/api/timelines/${encodeURIComponent(saved.name)}`); const opened = await readArchive(bytesSource(new Uint8Array(await response.arrayBuffer())));
        const matches = opened.doc.items.filter((item) => JSON.stringify(item).toLocaleLowerCase().includes(q)).map(({ id }) => id);
        return opened.doc.title.toLocaleLowerCase().includes(q) || matches.length ? { id: keyFor(saved.name), title: opened.doc.title, revision: response.headers.get('etag'), itemIds: matches } : null;
      }));
      rows = rows.filter(Boolean);
    }
    console.log(JSON.stringify(rows)); return;
  }
  if (command === 'create') {
    const manifest = await jsonFile(args[0]); const attachments = manifest.attachments || []; delete manifest.attachments; const parsed = readDoc(manifest, () => true);
    if (parsed.warnings.length) throw new Error(`Invalid manifest: ${parsed.warnings.map((x) => x.path).join(', ')}`);
    const replacements = new Map();
    for (const attachment of attachments) {
      const item = attachment.itemId ? parsed.doc.items.find((x) => x.id === attachment.itemId) : null;
      if (attachment.itemId && !item) throw new Error(`Attachment item not found: ${attachment.itemId}`);
      const role = attachment.role || (item ? 'gallery' : 'cover');
      if (!['cover', 'item', 'gallery'].includes(role) || (role !== 'cover' && !item)) throw new Error('Image role must be cover or name an existing item for item/gallery.');
      await imageAttachment(parsed.doc, item, role, attachment, replacements);
    }
    const checked = readDoc(JSON.parse(serializeDoc(parsed.doc)), (path) => replacements.has(path));
    if (checked.warnings.length) throw new Error(`Invalid manifest media: ${checked.warnings.map((x) => x.path).join(', ')}`);
    const bytes = await buildArchive(checked.doc, null, '', replacements);
    const result = await responseJson(await api('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: bytes }));
    console.log(JSON.stringify({ id: keyFor(result.name), revision: result.revision, summary: `Created ${parsed.doc.title}` })); return;
  }
  if (command === 'apply') {
    const [id, revision, batchPath] = args; if (!id || !revision || !batchPath) throw new Error('apply requires ID, revision, batch.json.');
    const rows = /** @type {any[]} */ (await responseJson(await api('/api/timelines'))); const row = rows.find((x) => keyFor(x.name) === keyFor(id)); if (!row) throw new Error('Timeline not found.');
    const response = await api(`/api/timelines/${encodeURIComponent(row.name)}`); const current = new Uint8Array(await response.arrayBuffer()); const actual = response.headers.get('etag');
    if (actual !== revision) throw new Error('Revision conflict: read the timeline again before applying changes.');
    const opened = await readArchive(bytesSource(current)); const doc = structuredClone(opened.doc); const batch = await jsonFile(batchPath); const summary = [];
    const settings = batch.settings || {};
    for (const [field, value] of Object.entries(settings)) { if (!['title','description','sources','author','lang','start','end','cover','anchor','style','view','meta'].includes(field)) throw new Error(`Unsupported setting: ${field}`); doc[field] = value; summary.push(`set ${field}`); }
    const replacements = new Map();
    for (const change of batch.items || []) {
      const index = doc.items.findIndex((x) => x.id === change.id);
      if (change.op === 'add') { if (index >= 0 || !change.item || change.item.id !== change.id) throw new Error(`Cannot add duplicate or mismatched item ${change.id}.`); doc.items.push(change.item); summary.push(`added ${change.id}`); }
      else if (change.op === 'edit') { if (index < 0 || !change.item || change.item.id !== change.id) throw new Error(`Cannot edit missing or mismatched item ${change.id}.`); doc.items[index] = change.item; summary.push(`edited ${change.id}`); }
      else if (change.op === 'remove') { if (index < 0) throw new Error(`Cannot remove missing item ${change.id}.`); doc.items.splice(index, 1); summary.push(`removed ${change.id}`); }
      else throw new Error(`Each item change needs explicit add, edit, or remove: ${change.id}`);
    }
    for (const attachment of batch.attachments || []) {
      const item = attachment.itemId ? doc.items.find((x) => x.id === attachment.itemId) : null;
      if (attachment.itemId && !item) throw new Error(`Attachment item not found: ${attachment.itemId}`);
      const role = attachment.role || (item ? 'gallery' : 'cover');
      if (!['cover', 'item', 'gallery'].includes(role) || (role !== 'cover' && !item)) throw new Error('Image role must be cover or name an existing item for item/gallery.');
      await imageAttachment(doc, item, role, attachment, replacements, opened.prefix); summary.push('attached image');
    }
    const parsed = readDoc(JSON.parse(serializeDoc(doc)), (path) => opened.archive.has(opened.prefix + path) || replacements.has(`${opened.prefix}${path}`));
    const priorWarnings = new Set(opened.warnings.map((x) => `${x.path}:${x.code}`));
    if (parsed.warnings.some((x) => ['item-skipped','field-dropped','duplicate-id','fixed'].includes(x.code) || (x.code === 'image-missing' && !priorWarnings.has(`${x.path}:${x.code}`)))) throw new Error(`Invalid batch: ${parsed.warnings.map((x) => x.path).join(', ')}`);
    const bytes = await buildArchive(parsed.doc, opened.archive, opened.prefix, replacements);
    const backupPath = await backup(id, actual, current);
    const saved = await publish(row.name, actual, bytes);
    console.log(JSON.stringify({ id: keyFor(saved.name), revision: saved.revision, backup: backupPath, summary: summary.join(', ') || 'No changes' })); return;
  }
  if (command === 'download') {
    const [id, path] = args; const rows = /** @type {any[]} */ (await responseJson(await api('/api/timelines'))); const row = rows.find((x) => keyFor(x.name) === keyFor(id)); if (!row) throw new Error('Timeline not found.');
    const response = await api(`/api/timelines/${encodeURIComponent(row.name)}`); const bytes = new Uint8Array(await response.arrayBuffer()); const file = resolve(path || `${keyFor(id)}.timeline`); await writeFile(file, bytes, { mode: 0o600 }); console.log(JSON.stringify({ id: keyFor(id), revision: response.headers.get('etag'), file })); return;
  }
  if (command === 'restore') {
    const [id, revision, file] = args; if (!id || !revision || !file) throw new Error('restore requires ID, current revision, backup file.');
    if (!basename(file).startsWith(`${keyFor(id)}.`) || !basename(file).endsWith('.timeline')) throw new Error('Backup filename does not belong to this timeline ID.');
    const rows = /** @type {any[]} */ (await responseJson(await api('/api/timelines'))); const row = rows.find((x) => keyFor(x.name) === keyFor(id)); if (!row) throw new Error('Timeline not found.');
    const currentResponse = await api(`/api/timelines/${encodeURIComponent(row.name)}`); const current = new Uint8Array(await currentResponse.arrayBuffer());
    if (currentResponse.headers.get('etag') !== revision) throw new Error('Revision conflict: read the timeline again before restoring.');
    const backupBytes = new Uint8Array(await readFile(file)); const opened = await readArchive(bytesSource(backupBytes));
    if (keyFor(id) !== keyFor(row.name) || !opened.doc.title) throw new Error('Invalid backup.');
    await backup(id, revision, current); const saved = await publish(row.name, revision, backupBytes);
    console.log(JSON.stringify({ id: keyFor(saved.name), revision: saved.revision, summary: 'Restored backup' })); return;
  }
  throw new Error(usage);
}
main().catch((error) => fail(error.message));
