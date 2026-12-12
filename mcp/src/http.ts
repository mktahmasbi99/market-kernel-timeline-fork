import { createServer } from 'node:http';
import { toNodeHandler, hostHeaderValidation, originValidation } from '@modelcontextprotocol/node';
import type { Authenticator } from './auth.js';

export function serveMcp(handler: Parameters<typeof toNodeHandler>[0], auth: Authenticator): void {
  const allowedHost = process.env.MCP_ALLOWED_HOST || 'timeline-mcp.mosvault.online';
  const validateHost = hostHeaderValidation([allowedHost, 'localhost', '127.0.0.1']);
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS || `https://${allowedHost},http://localhost,http://127.0.0.1`).split(',').map((origin) => origin.trim()).filter(Boolean);
  const validateOrigin = originValidation(allowedOrigins);
  const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: 12_000_000, onerror: (error) => console.error(`mcp request failed: ${error.name}`) });
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const http = createServer(async (req, res) => {
    if (req.url !== '/mcp') {
      res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (!validateHost(req, res) || !validateOrigin(req, res)) return;
    const headers = new Headers(Object.entries(req.headers).flatMap(([key, value]) => value === undefined ? [] : [[key, Array.isArray(value) ? value.join(',') : value]]));
    const identity = await auth.authenticate(headers);
    if (!identity) {
      res.writeHead(401, { 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer' }).end('Valid Cloudflare Access authentication is required.');
      return;
    }
    Object.assign(req, { auth: { token: '', clientId: identity.email, scopes: [], expiresAt: identity.expiresAt } });
    await nodeHandler(req, res);
  });
  http.listen(port, host);
  const health = createServer((req, res) => {
    if (req.url === '/healthz' && req.method === 'GET') res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' }).end('ok');
    else res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
  });
  health.listen(8081, '127.0.0.1');

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    health.close();
    http.close(() => process.exit(0));
  });
}
