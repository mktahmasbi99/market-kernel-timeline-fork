export interface TimelineApiInit {
  base: string;
  token: string;
  fetcher?: typeof fetch;
}

export function createTimelineApi(options: TimelineApiInit): (path: string, init?: RequestInit) => Promise<Response>;
