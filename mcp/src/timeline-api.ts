import { createTimelineApi } from '../../tools/timeline-api.mjs';

export interface TimelineRow {
  name: string;
  title: string;
  revision: string;
}

export class TimelineApi {
  readonly #request: ReturnType<typeof createTimelineApi>;
  readonly #origin: string;

  constructor(base: string, token: string, allowedHttpHosts: string[] = [], fetcher: typeof fetch = fetch) {
    if (!token) throw new Error('TIMELINE_TOKEN is required.');
    this.#origin = new URL(base).origin;
    this.#request = createTimelineApi({ base, token, allowedHttpHosts, fetcher });
  }

  async list(): Promise<TimelineRow[]> {
    const response = await this.#request('/api/timelines');
    return await response.json() as TimelineRow[];
  }

  async read(name: string): Promise<{ bytes: Uint8Array; revision: string }> {
    const response = await this.#request(`/api/timelines/${encodeURIComponent(name)}`, { signal: AbortSignal.timeout(30_000) });
    const revision = response.headers.get('etag');
    if (!revision) throw new Error('Timeline API omitted its revision.');
    return { bytes: new Uint8Array(await response.arrayBuffer()), revision };
  }

  async create(bytes: Uint8Array): Promise<{ name: string; revision: string }> {
    const response = await this.#request('/api/save', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: Buffer.from(bytes), signal: AbortSignal.timeout(30_000) });
    return await response.json() as { name: string; revision: string };
  }

  async replace(name: string, revision: string, bytes: Uint8Array): Promise<{ name: string; revision: string }> {
    const response = await this.#request(`/api/save/${encodeURIComponent(name)}`, { method: 'PUT', headers: { 'Content-Type': 'application/zip', 'If-Match': revision }, body: Buffer.from(bytes), signal: AbortSignal.timeout(30_000) });
    return await response.json() as { name: string; revision: string };
  }

  async delete(name: string, revision: string): Promise<void> {
    await this.#request(`/api/timelines/${encodeURIComponent(name)}`, { method: 'DELETE', headers: { 'If-Match': revision, Origin: this.#origin }, signal: AbortSignal.timeout(30_000) });
  }
}
