export interface TimelineApiInit {
  base: string;
  token: string;
  fetcher?: typeof fetch;
  allowedHttpHosts?: string[];
}

export function createTimelineApi(options: TimelineApiInit): (path: string, init?: RequestInit) => Promise<Response>;
