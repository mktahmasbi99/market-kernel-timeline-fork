/** Shared authenticated HTTP client for the CLI and the provider-independent MCP service. */
export function createTimelineApi({ base, token, fetcher = fetch }) {
  return async (path, init = {}) => {
    if (!base) throw new Error('Set TIMELINE_URL.');
    const url = new URL(path, base);
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('TIMELINE_URL must use HTTPS (HTTP is allowed only on loopback).');
    const headers = { ...(init.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) };
    const response = await fetcher(url, { ...init, headers });
    if (!response.ok) {
      const body = await response.text();
      if (response.status === 409) throw new Error('Revision conflict: read the timeline again before applying changes.');
      throw new Error(`Server returned ${response.status}${body ? `: ${body}` : ''}`);
    }
    return response;
  };
}
