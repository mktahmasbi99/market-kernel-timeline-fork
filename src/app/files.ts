/**
 * Opening and saving .timeline files (Task §3, §6).
 *
 * Opening reads the zip's directory and timeline.json — never the images.
 * Saving writes a new zip as a stream: the JSON fresh, every image entry the
 * document still uses copied byte for byte from the open file, new images
 * appended, unused ones dropped — the background music the same — anything
 * else the zip carried kept as it was.
 * Into the same file through File System Access where the browser has it;
 * otherwise a download (and on iOS the share sheet, "Save to Files").
 */

import { readArchive, readDoc, ReadError, type ReadErrorCode } from '../core/archive';
import { t } from '../core/i18n';
import { serializeDoc, usedImages, type Doc, type Warning } from '../core/model';
import { blobSource, isJunk, ZipWriter, type Sink, type ZipArchive } from '../core/zip';
import { ImageStore, type MediaFolder } from './images';

export interface Opened {
  doc: Doc;
  warnings: Warning[];
  archive: ZipArchive | null;
  prefix: string;
  name: string;
  file: File;
  /** An exported page's pictures, in a folder beside it rather than in a zip. */
  folder?: MediaFolder;
}

export class FileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileError';
  }
}

const encoder = new TextEncoder();

/** Why a file did not open, as the reader is told it; a model's refusal is already in the reader's language. */
const READ_ERRORS: Record<Exclude<ReadErrorCode, 'model'>, () => string> = {
  'not-zip': () => t('files', 'This is not a timeline file.'),
  truncated: () => t('files', 'The file is cut short — it may not have finished copying.'),
  zip64: () => t('files', 'The file is over 4 GB, which a timeline cannot be.'),
  'no-json': () => t('files', 'This zip has no timeline.json inside: it is not a timeline.'),
  'json-damaged': () => t('files', 'timeline.json in this file is damaged.'),
  'json-invalid': () => t('files', 'timeline.json in this file is not valid JSON.'),
};

/** Reads a .timeline (or a bare timeline.json, an author's convenience). */
export async function readTimeline(file: File): Promise<Opened> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b;
  try {
    if (isZip) return { ...(await readArchive(blobSource(file))), name: file.name, file };
    let json: unknown;
    try {
      json = JSON.parse(await file.text());
    } catch {
      throw new FileError(READ_ERRORS['not-zip']());
    }
    // A bare timeline.json has no pictures beside it: every one it names is missing.
    return { ...readDoc(json, () => false), archive: null, prefix: '', name: file.name, file };
  } catch (error) {
    if (error instanceof ReadError) throw new FileError(error.code === 'model' ? error.message : READ_ERRORS[error.code]());
    throw error;
  }
}

/** The entries of the open file that a save carries over as they are: not timeline.json, not image files. */
function foreignEntries(archive: ZipArchive, prefix: string): string[] {
  return archive.entries
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(prefix) && !isJunk(name))
    .map((name) => name.slice(prefix.length))
    .filter((name, i, all) => name !== 'timeline.json' && !/^(thumbs|images|audio)\/[^/]+$/.test(name) && all.indexOf(name) === i);
}

export interface SaveResult {
  bytes: number;
  /** Image files left out because nothing refers to them any more. */
  dropped: number;
}

/** The document as a file holds it: only the pictures it uses. The one in memory keeps the rest for undo. */
export function asWritten(doc: Doc): { written: Doc; used: string[] } {
  const used = [...usedImages(doc)].filter((hash) => doc.images[hash]).sort();
  return { written: { ...doc, images: Object.fromEntries(used.map((hash) => [hash, doc.images[hash]!])) }, used };
}

/** Writes the document as a .timeline into `sink`. `doc.meta.modified` is set by the caller. */
async function writeTimeline(doc: Doc, store: ImageStore, archive: ZipArchive | null, prefix: string, sink: Sink): Promise<SaveResult> {
  const writer = new ZipWriter(sink);
  const { written, used } = asWritten(doc);
  await writer.add('timeline.json', encoder.encode(serializeDoc(written)));
  for (const hash of used) {
    const ext = doc.images[hash]!.ext;
    const fresh = store.added.get(hash);
    for (const [name, blob] of [
      [`thumbs/${hash}.webp`, fresh?.thumb],
      [`images/${hash}.${ext}`, fresh?.image],
    ] as const) {
      const old = archive?.get(prefix + name);
      if (old && archive) {
        // Byte for byte: no re-encoding, no re-hashing.
        await writer.addRaw({ ...old, name }, await archive.raw(old));
      } else if (blob) {
        await writer.add(name, new Uint8Array(await blob.arrayBuffer()), false);
      }
    }
  }
  // The music, stored as it is: it is compressed already.
  if (doc.music) {
    const name = `audio/${doc.music.file}.${doc.music.ext}`;
    const old = archive?.get(prefix + name);
    const fresh = store.addedAudio.get(doc.music.file);
    if (old && archive) await writer.addRaw({ ...old, name }, await archive.raw(old));
    else if (fresh) await writer.add(name, new Uint8Array(await fresh.arrayBuffer()), false);
  }
  let dropped = 0;
  if (archive) {
    for (const name of foreignEntries(archive, prefix)) {
      const entry = archive.get(prefix + name)!;
      await writer.addRaw({ ...entry, name }, await archive.raw(entry));
    }
    const kept = new Set(used);
    dropped = archive.entries.filter((e) => {
      const match = /^images\/([0-9a-f]+)\.\w+$/.exec(e.name.slice(prefix.length));
      return e.name.startsWith(prefix) && match && !kept.has(match[1]!);
    }).length;
  }
  const bytes = await writer.finish();
  return { bytes, dropped };
}

/** Writes into a Blob in memory: downloads and the recovery path. */
export async function timelineBlob(doc: Doc, store: ImageStore, archive: ZipArchive | null, prefix: string): Promise<{ blob: Blob; result: SaveResult }> {
  const parts: BlobPart[] = [];
  const result = await writeTimeline(doc, store, archive, prefix, (chunk) => void parts.push(chunk as Uint8Array<ArrayBuffer>));
  return { blob: new Blob(parts, { type: 'application/zip' }), result };
}

/** Writes through a File System Access handle: a swap file the browser commits on close. */
export async function saveToHandle(handle: FileSystemFileHandle, doc: Doc, store: ImageStore, archive: ZipArchive | null, prefix: string): Promise<SaveResult> {
  const writable = await handle.createWritable();
  try {
    // Chunks are gathered into ~1 MB writes: one small write per zip header would be slow.
    let batch: Uint8Array[] = [];
    let size = 0;
    const flush = async () => {
      if (!batch.length) return;
      await writable.write(new Blob(batch as Uint8Array<ArrayBuffer>[]));
      batch = [];
      size = 0;
    };
    const result = await writeTimeline(doc, store, archive, prefix, async (chunk) => {
      batch.push(chunk);
      size += chunk.length;
      if (size > 1 << 20) await flush();
    });
    await flush();
    await writable.close();
    return result;
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

/** A safe file name from the file's id: "flight.en" → "flight.en.timeline". */
export function fileNameFor(doc: Doc): string {
  const base = doc.meta.id && doc.meta.id !== 'untitled' ? doc.meta.id : 'timeline';
  return `${base.replace(/[^A-Za-z0-9._-]+/g, '-')}.timeline`;
}

/** Docker saves follow the visible title, retaining Unicode letters and numbers. */
export function timelineNameForTitle(title: string): string {
  const base = title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  let slug = '';
  let bytes = 0;
  for (const character of base) {
    const size = encoder.encode(character).length;
    if (bytes + size > 180) break;
    slug += character;
    bytes += size;
  }
  return `${slug.replace(/-+$/g, '') || 'timeline'}.timeline`;
}

/** The self-hosted container offers a same-origin endpoint; Pages and file:// do not. */
export function serverSaveAvailable(): boolean {
  return typeof document !== 'undefined' && document.querySelector<HTMLMetaElement>('meta[name="timeline-save-api"]')?.content === '1';
}

export interface ServerSave {
  name: string;
  revision: string;
}

export interface SavedTimeline extends ServerSave {
  title: string;
}

export class ServerConflict extends Error {
  constructor() {
    super('The timeline title is already used by another saved file.');
    this.name = 'ServerConflict';
  }
}

export class ServerRevisionConflict extends Error {
  constructor() {
    super('This file changed since it was last saved.');
    this.name = 'ServerRevisionConflict';
  }
}

export async function checkServerTitle(title: string, except?: string): Promise<boolean> {
  const response = await fetch('/api/save/check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, except }),
    credentials: 'same-origin',
  });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return (await response.json()).available === true;
}

export async function saveToServer(blob: Blob, current?: ServerSave): Promise<ServerSave> {
  const response = await fetch(current ? `/api/save/${encodeURIComponent(current.name)}` : '/api/save', {
    method: current ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/zip', ...(current ? { 'If-Match': current.revision } : {}) },
    body: blob,
    credentials: 'same-origin',
  });
  if (response.status === 409) {
    const error = await response.json();
    if (error.code === 'title-conflict') throw new ServerConflict();
    throw new ServerRevisionConflict();
  }
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.json();
}

export async function openFromServer(name: string): Promise<{ file: File; saved: ServerSave }> {
  const response = await fetch(`/api/timelines/${encodeURIComponent(name)}`, { credentials: 'same-origin' });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  const saved = { name, revision: response.headers.get('ETag') ?? '' };
  if (!saved.revision) throw new Error('The server did not return a file revision.');
  return { file: new File([await response.blob()], name, { type: 'application/zip' }), saved };
}

export async function listServerTimelines(): Promise<SavedTimeline[]> {
  const response = await fetch('/api/timelines', { credentials: 'same-origin' });
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
  return response.json();
}

export async function deleteServerTimeline(saved: ServerSave): Promise<void> {
  const response = await fetch(`/api/timelines/${encodeURIComponent(saved.name)}`, {
    method: 'DELETE',
    headers: { 'If-Match': saved.revision },
    credentials: 'same-origin',
  });
  if (response.status === 409) throw new ServerRevisionConflict();
  if (!response.ok) throw new Error((await response.text()) || `HTTP ${response.status}`);
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** iOS has no downloads folder: "Share → Save to Files". True if the share sheet took it. */
async function shareFile(blob: Blob, name: string): Promise<boolean> {
  const file = new File([blob], name, { type: blob.type || 'application/zip' });
  if (!navigator.canShare?.({ files: [file] })) return false;
  try {
    await navigator.share({ files: [file] });
    return true;
  } catch {
    return false;
  }
}

/** "640 KB", "12.5 MB". */
export function sizeText(bytes: number): string {
  return bytes < 1 << 20 ? t('files', '{n} KB', { n: Math.max(1, Math.round(bytes / 1024)) }) : t('files', '{n} MB', { n: (bytes / 1024 / 1024).toFixed(1) });
}

export const canSaveInPlace = (): boolean => typeof window !== 'undefined' && 'showSaveFilePicker' in window;

export type PickerType = { description: string; accept: Record<string, `.${string}`[]> };

export const PICKER_TYPES: PickerType[] = [{ description: 'Timeline', accept: { 'application/zip': ['.timeline'] } }];

/** The browser's open dialog, where it has one (Chrome, Edge); elsewhere a file input does. */
export const openPicker = (): ((options: unknown) => Promise<FileSystemFileHandle[]>) | undefined =>
  (window as unknown as { showOpenFilePicker?: (options: unknown) => Promise<FileSystemFileHandle[]> }).showOpenFilePicker;

/**
 * Where to write: a handle from the save dialog, null where the browser has
 * none (the file is handed over by deliver()), false when the reader cancelled.
 */
export async function pickSaveFile(name: string, types: PickerType[]): Promise<FileSystemFileHandle | null | false> {
  if (!canSaveInPlace()) return null;
  try {
    return await (window as unknown as { showSaveFilePicker: (o: unknown) => Promise<FileSystemFileHandle> }).showSaveFilePicker({ suggestedName: name, types });
  } catch {
    return false;
  }
}

/** A file made in memory, handed over without a handle: on iOS the share sheet ("Save to Files"), elsewhere a download. */
export async function deliver(blob: Blob, name: string): Promise<void> {
  if (!(/iPhone|iPad/.test(navigator.userAgent) && (await shareFile(blob, name)))) download(blob, name);
}

/** Writes a blob through a handle; a write that fails is abandoned, and the file stays as it was. */
export async function writeBlob(handle: FileSystemFileHandle, blob: Blob): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(blob);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}
