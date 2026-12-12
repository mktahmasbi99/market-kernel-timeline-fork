import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface AttachmentInput {
  role: 'cover' | 'item' | 'gallery';
  itemId?: string;
  dataBase64: string;
  caption?: string;
  credit?: { author?: string; source?: string; license?: string; url?: string };
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const loaderPath = pathToFileURL(resolve(root, 'tools/load.mjs')).href;
const loaderPromise = import(loaderPath) as Promise<{ load: (...names: string[]) => Promise<Record<string, any>> }>;
let corePromise: Promise<Record<string, any>> | undefined;
const core = () => corePromise ??= loaderPromise.then((loader) => loader.load('core/archive', 'core/zip', 'core/model'));

export async function inspectArchive(bytes: Uint8Array): Promise<{ doc: Record<string, any>; warnings: unknown[] }> {
  const tools = await core();
  const opened = await tools.readArchive(tools.bytesSource(bytes));
  return { doc: opened.doc, warnings: opened.warnings };
}

export async function buildArchive(docInput: unknown, current?: Uint8Array, attachments: AttachmentInput[] = []): Promise<Uint8Array> {
  const tools = await core();
  const opened = current ? await tools.readArchive(tools.bytesSource(current)) : undefined;
  const prefix = opened?.prefix || '';
  const has = (path: string) => opened ? opened.archive.has(prefix + path) : false;
  const checked = tools.readDoc(docInput, has);
  const priorWarnings = new Set((opened?.warnings || []).map((w: { path: string; code: string }) => `${w.path}:${w.code}`));
  const fatal = checked.warnings.filter((w: { path: string; code: string }) => !(w.code === 'image-missing' && attachments.length > 0) && !(['image-missing', 'music-missing'].includes(w.code) && priorWarnings.has(`${w.path}:${w.code}`)));
  if (fatal.length) throw new Error(`Invalid timeline data: ${fatal.map((w: { path: string }) => w.path).join(', ')}.`);

  const replacements = new Map<string, Uint8Array>();
  let encodedBytes = 0;
  for (const attachment of attachments) {
    encodedBytes += attachment.dataBase64.length;
    if (encodedBytes > 10_000_000) throw new Error('Attachments exceed the combined request limit.');
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(attachment.dataBase64)) throw new Error('Attachment data must be standard base64.');
    const source = Buffer.from(attachment.dataBase64, 'base64');
    if (source.length === 0 || source.length > 6_000_000 || source.toString('base64') !== attachment.dataBase64) throw new Error('Invalid attachment size or base64 data.');
    const metadata = await sharp(source, { limitInputPixels: 40_000_000 }).metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format || '')) throw new Error('Attachments must be JPEG, PNG, or WebP images.');
    const imageBytes = await sharp(source, { limitInputPixels: 40_000_000 }).rotate().webp({ quality: 84 }).toBuffer();
    const thumbnail = await sharp(imageBytes).resize({ width: 320, height: 240, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
    const info = await sharp(imageBytes).metadata();
    const id = createHash('sha256').update(imageBytes).digest('hex').slice(0, 32);
    checked.doc.images[id] = {
      ext: 'webp', w: info.width, h: info.height,
      ...(attachment.caption ? { caption: attachment.caption.slice(0, 1000) } : {}),
      ...(attachment.credit ? { credit: attachment.credit } : {}),
    };
    const item = attachment.itemId ? checked.doc.items.find((candidate: { id: string }) => candidate.id === attachment.itemId) : undefined;
    if (attachment.itemId && !item) throw new Error(`Attachment item not found: ${attachment.itemId}`);
    if (attachment.role === 'cover') {
      if (attachment.itemId) throw new Error('Cover attachments must not specify itemId.');
      checked.doc.cover = id;
    } else {
      if (!item) throw new Error('Item and gallery attachments need an existing itemId.');
      if (attachment.role === 'item') item.image = id;
      else { item.gallery ||= []; item.gallery.push(id); }
    }
    replacements.set(`${prefix}images/${id}.webp`, imageBytes);
    replacements.set(`${prefix}thumbs/${id}.webp`, thumbnail);
  }
  const parsed = tools.readDoc(JSON.parse(tools.serializeDoc(checked.doc)), (path: string) => has(path) || replacements.has(`${prefix}${path}`));
  const invalidMedia = parsed.warnings.filter((w: { path: string; code: string }) => !(['image-missing', 'music-missing'].includes(w.code) && priorWarnings.has(`${w.path}:${w.code}`)));
  if (invalidMedia.length) throw new Error(`Invalid timeline media: ${invalidMedia.map((w: { path: string }) => w.path).join(', ')}.`);

  const sink = tools.memorySink();
  const writer = new tools.ZipWriter(sink.sink);
  const archive = opened?.archive;
  await writer.add(`${prefix}timeline.json`, new TextEncoder().encode(tools.serializeDoc(parsed.doc)));
  for (const entry of archive?.entries ?? []) {
    if (entry.name === `${prefix}timeline.json` || tools.isJunk(entry.name)) continue;
    if (replacements.has(entry.name)) {
      await writer.add(entry.name, replacements.get(entry.name)!);
      replacements.delete(entry.name);
    } else await writer.addRaw(entry, await archive.raw(entry));
  }
  for (const [name, bytes] of replacements) await writer.add(name, bytes);
  await writer.finish();
  const bytes = sink.bytes();
  await tools.readArchive(tools.bytesSource(bytes));
  return bytes;
}
