import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { publicAddress, downloadImage } from './image-download.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface AttachmentInput {
  role: 'cover' | 'item' | 'gallery';
  itemId?: string;
  dataBase64?: string;
  sourceUrl?: string;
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

export async function buildArchive(docInput: unknown, current?: Uint8Array, attachments: AttachmentInput[] = [], conflicts: Array<{ imageId: string; field: string }> = [], fetchImage: (url: string) => Promise<Buffer> = downloadImage): Promise<Uint8Array> {
  const tools = await core();
  const opened = current ? await tools.readArchive(tools.bytesSource(current)) : undefined;
  const prefix = opened?.prefix || '';
  const has = (path: string) => opened ? opened.archive.has(prefix + path) : false;
  const checked = tools.readDoc(docInput, has);
  const priorWarnings = new Set((opened?.warnings || []).map((w: { path: string; code: string }) => `${w.path}:${w.code}`));
  const fatal = checked.warnings.filter((w: { path: string; code: string }) => !(w.code === 'image-missing' && attachments.length > 0) && !(['image-missing', 'music-missing'].includes(w.code) && priorWarnings.has(`${w.path}:${w.code}`)));
  if (fatal.length) throw new Error(`Invalid timeline data: ${fatal.map((w: { path: string }) => w.path).join(', ')}.`);

  if (attachments.length > 10) throw new Error('Too many attachments.');
  for (const a of attachments) {
    if (Boolean(a.dataBase64) === Boolean(a.sourceUrl) || (a.dataBase64 !== undefined && a.sourceUrl !== undefined)) throw new Error('Supply exactly one image source.');
    if (a.sourceUrl !== undefined) {
      let credit: URL;
      try { credit = new URL(a.credit?.url || ''); } catch { throw new Error('URL imports require a public attribution page.'); }
      if (credit.protocol !== 'https:' || credit.username || credit.password || credit.search || !publicAddressForCredit(credit)) throw new Error('URL imports require a public attribution page without credentials or query tokens.');
      try {
        const url = new URL(a.sourceUrl);
        if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error();
      } catch { throw new Error('Invalid image source URL.'); }
    } else {
      const data = a.dataBase64!;
      if (data.length > 8_000_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data) || Buffer.from(data, 'base64').toString('base64') !== data || Buffer.byteLength(data, 'base64') > 6_000_000) throw new Error('Invalid attachment base64 data.');
    }
    const item = a.itemId && checked.doc.items.some((i: { id: string }) => i.id === a.itemId);
    if (a.role === 'cover' ? a.itemId !== undefined : !item) throw new Error('Invalid attachment target.');
  }
  if (attachments.reduce((n, a) => n + (a.dataBase64?.length || 0), 0) > 10_000_000) throw new Error('Attachments exceed the combined request limit.');
  const replacements = new Map<string, Uint8Array>();
  let encodedBytes = 0;
  for (const attachment of attachments) {
    const source = attachment.sourceUrl ? await fetchImage(attachment.sourceUrl) : Buffer.from(attachment.dataBase64!, 'base64');
    encodedBytes += 4 * Math.ceil(source.length / 3);
    if (encodedBytes > 10_000_000) throw new Error('Attachments exceed the combined request limit.');
    const signature = source.subarray(0, 12);
    if (!(signature.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
      signature.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ||
      (signature.toString('ascii', 0, 4) === 'RIFF' && signature.toString('ascii', 8, 12) === 'WEBP'))) throw new Error('Attachments must be JPEG, PNG, or WebP images.');
    const metadata = await sharp(source, { limitInputPixels: 40_000_000 }).metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format || '')) throw new Error('Attachments must be JPEG, PNG, or WebP images.');
    const imageBytes = await sharp(source, { limitInputPixels: 40_000_000 }).rotate().webp({ quality: 84 }).toBuffer();
    const thumbnail = await sharp(imageBytes).resize({ width: 320, height: 240, fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
    const info = await sharp(imageBytes).metadata();
    const id = createHash('sha256').update(imageBytes).digest('hex').slice(0, 32);
    const existing = checked.doc.images[id];
    if (!existing) checked.doc.images[id] = { ext: 'webp', w: info.width, h: info.height };
    const image = checked.doc.images[id];
    const merge = (target: Record<string, any>, key: string, value: unknown, path: string) => {
      if (value === undefined || value === '') return;
      if (target[key] === undefined || target[key] === '') target[key] = value;
      else if (target[key] !== value) conflicts.push({ imageId: id, field: path });
    };
    merge(image, 'caption', attachment.caption?.slice(0, 1000), 'caption');
    if (attachment.credit) {
      image.credit ||= {};
      for (const [key, value] of Object.entries(attachment.credit)) merge(image.credit, key, value, 'credit.' + key);
    }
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

function publicAddressForCredit(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return host.includes('.') ? !/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host) && (!/^\d+\./.test(host) || publicAddress(host)) : host.includes(':') && publicAddress(host);
}
