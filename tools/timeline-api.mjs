/** Shared authenticated HTTP client for the CLI and the provider-independent MCP service. */
export function createTimelineApi({ base, token, fetcher = fetch, allowedHttpHosts = [] }) {
  return async (path, init = {}) => {
    if (!base) throw new Error('Set TIMELINE_URL.');
    const baseUrl = new URL(base);
    if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) throw new Error('TIMELINE_URL must not include credentials, a query, or a fragment.');
    const url = new URL(path, baseUrl);
    if (url.origin !== baseUrl.origin) throw new Error('Timeline API paths must stay on the configured origin.');
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    const trustedInternalHost = allowedHttpHosts.map((host) => host.trim().toLowerCase()).includes(url.hostname.toLowerCase());
    const insecurePortAllowed = loopback || !url.port || url.port === '80';
    if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && (!(loopback || trustedInternalHost) || !insecurePortAllowed))) throw new Error('TIMELINE_URL must use HTTPS unless its HTTP hostname is loopback or explicitly trusted on the private network.');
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
