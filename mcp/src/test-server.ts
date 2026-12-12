import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createAuthenticator } from './auth.js';
import { serveMcp } from './http.js';
import { DisposableStore } from './test-store.js';

const auth = createAuthenticator();
if (!auth) throw new Error('Cloudflare Access authentication must be configured.');
const store = new DisposableStore();
const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'MarketKernel MCP connectivity test', version: '0.1.0' });
  server.registerTool('connectivity_check', {
    title: 'Check MCP connectivity',
    description: 'Harmless read-only check of the isolated test server. No timeline data or credentials are available.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'ready', storage: 'ephemeral' }) }] }));
  server.registerTool('test_write', {
    title: 'Write disposable test value',
    description: 'Write a short value into the test process memory only. Keys must start with codex-test-. This does not access or modify any timeline.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: { key: z.string().regex(/^codex-test-[A-Za-z0-9._-]{1,60}$/), value: z.string().min(1).max(500) },
  }, async ({ key, value }) => {
    store.write(key, value);
    return { content: [{ type: 'text', text: JSON.stringify({ key, saved: true }) }] };
  });
  server.registerTool('test_read', {
    title: 'Read disposable test value',
    description: 'Read a value written by test_write from this test process memory.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { key: z.string().regex(/^codex-test-[A-Za-z0-9._-]{1,60}$/) },
  }, async ({ key }) => ({ content: [{ type: 'text', text: JSON.stringify({ key, value: store.read(key) }) }] }));
  return server;
}, { responseMode: 'json' });

serveMcp(handler, auth);
