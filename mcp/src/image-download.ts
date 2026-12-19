import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

type Address = { address: string; family: number };
export interface ImageResponse {
  status: number;
  location?: string;
  encoding?: string;
  length?: string;
  body: AsyncIterable<Uint8Array>;
  close(): void;
}
export interface DownloadDependencies {
  resolve(host: string): Promise<Address[]>;
  request(url: URL, address: Address, signal: AbortSignal): Promise<ImageResponse>;
  timeoutMs?: number;
}

const blocked = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(ip, bits, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6 && !address.includes('%')) {
    const mapped = new BlockList();
    mapped.addSubnet('::ffff:0:0', 96, 'ipv6');
    return (globalV6.check(address, 'ipv6') || mapped.check(address, 'ipv6')) && !blocked.check(address, 'ipv6');
  }
  return false;
}

const defaults: DownloadDependencies = {
  resolve: (host) => lookup(host, { all: true, verbatim: true }),
  request: (url, address, signal) => new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'GET', agent: false, signal,
      ...(isIP(url.hostname.replace(/^\[|\]$/g, '')) ? {} : { servername: url.hostname }),
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
      headers: { Accept: 'image/jpeg,image/png,image/webp', 'Accept-Encoding': 'identity' },
    }, (res) => resolve({
      status: res.statusCode || 0, location: res.headers.location,
      encoding: res.headers['content-encoding'], length: res.headers['content-length'],
      body: res, close: () => res.destroy(),
    }));
    req.on('error', reject);
    req.end();
  }),
};

let active = 0;
export async function downloadImage(source: string, deps: DownloadDependencies = defaults): Promise<Buffer> {
  if (active >= 8) throw new Error('Image download capacity exceeded.');
  active++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 15_000);
  const abort = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('Image download timed out.')), { once: true }));
  try {
    return await Promise.race([run(), abort]);
  } catch {
    // Network errors may contain signed URLs. Never propagate their messages.
    throw new Error(controller.signal.aborted ? 'Image download timed out.' : 'Image download rejected or failed.');
  } finally {
    controller.abort();
    clearTimeout(timer);
    active--;
  }

  async function run(): Promise<Buffer> {
    let url = new URL(source);
    for (let hop = 0; hop <= 3; hop++) {
      if (controller.signal.aborted || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error();
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const family = isIP(host);
      const addresses = family ? [{ address: host, family }] : await deps.resolve(host);
      if (controller.signal.aborted || !addresses.length || addresses.some((a) => !publicAddress(a.address) || isIP(a.address) !== a.family)) throw new Error();
      const response = await deps.request(url, addresses[0], controller.signal);
      try {
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          if (!response.location || hop === 3) throw new Error();
          url = new URL(response.location, url);
          continue;
        }
        if (response.status !== 200 || (response.encoding && response.encoding.toLowerCase() !== 'identity')) throw new Error();
        if (response.length !== undefined && (!/^\d+$/.test(response.length) || Number(response.length) > 6_000_000)) throw new Error();
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          if (controller.signal.aborted || (size += chunk.byteLength) > 6_000_000) throw new Error();
          chunks.push(Buffer.from(chunk));
        }
        if (!size || (response.length !== undefined && Number(response.length) !== size)) throw new Error();
        return Buffer.concat(chunks, size);
      } finally { response.close(); }
    }
    throw new Error();
  }
}
