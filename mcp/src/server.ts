import { appendFile, chmod, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { BackupStore } from './backups.js';
import { createAuthenticator } from './auth.js';
import { TimelineApi } from './timeline-api.js';
import { TimelineService } from './timeline-service.js';
import { serveMcp } from './http.js';

const auth = createAuthenticator();
if (!auth) throw new Error('Cloudflare Access authentication must be configured.');
const api = new TimelineApi(required('TIMELINE_URL'), await secret('TIMELINE_TOKEN'), (process.env.TIMELINE_API_HTTP_HOSTS || '').split(',').map((host) => host.trim()).filter(Boolean));
const backupStore = new BackupStore(required('BACKUP_DIR'));
const auditPath = resolve(process.env.AUDIT_PATH || '/var/log/marketkernel-mcp/audit.jsonl');
const scopeMode = process.env.TIMELINE_SCOPE || 'limited';
if (!['limited', 'all'].includes(scopeMode)) throw new Error('TIMELINE_SCOPE must be limited or all.');
const allowedIds = new Set((process.env.TIMELINE_ALLOWED_IDS || '').split(',').map((id) => id.trim()).filter(Boolean));
if (scopeMode === 'limited' && allowedIds.size === 0) throw new Error('TIMELINE_ALLOWED_IDS is required for limited MCP scope.');
const service = new TimelineService(api, backupStore, audit, scopeMode as 'limited' | 'all', allowedIds);

const handler = createMcpHandler(() => {
  const server = new McpServer({ name: 'MarketKernel Timelines', version: '0.1.0' });

  server.registerTool('list_timelines', {
    title: 'List timelines',
    description: 'List timelines and their current revision IDs. Supply a current revision when applying any edit.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => ({ content: [{ type: 'text', text: JSON.stringify(await service.list()) }] }));

  server.registerTool('search_timelines', {
    title: 'Search timelines',
    description: 'Search timeline titles and item text. Returns matching timeline IDs, revisions and matching item IDs.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { query: z.string().trim().min(1).max(200) },
  }, async ({ query }) => {
    return { content: [{ type: 'text', text: JSON.stringify(await service.search(query)) }] };
  });

  server.registerTool('read_timeline', {
    title: 'Read timeline',
    description: 'Read one timeline document by its opaque ID, including event and period fields. Media remains embedded in the preserved archive when you edit it.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { id: z.string().min(1).max(100) },
  }, async ({ id }) => {
    return { content: [{ type: 'text', text: JSON.stringify(await service.read(id)) }] };
  });

  server.registerTool('create_timeline', {
    title: 'Create timeline',
    description: 'Create a new timeline from a standard MarketKernel timeline document. No existing archive is changed.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      document: z.record(z.string(), z.unknown()).describe('Timeline document object using the MarketKernel timeline format.'),
      attachments: z.array(z.object({ role: z.enum(['cover', 'item', 'gallery']), itemId: z.string().optional(), dataBase64: z.string().max(8_000_000), caption: z.string().max(1000).optional(), credit: z.object({ author: z.string().optional(), source: z.string().optional(), license: z.string().optional(), url: z.string().url().optional() }).optional() })).max(10).optional(),
    },
  }, async ({ document, attachments = [] }, ctx) => {
    const result = await service.create(document, attachments, caller(ctx));
    return { content: [{ type: 'text', text: JSON.stringify({ ...result, summary: 'Created timeline.' }) }] };
  });

  server.registerTool('apply_timeline_changes', {
    title: 'Apply timeline changes',
    description: 'Apply a revision-checked batch of event, period, and timeline setting edits, including item removals. It verifies a persistent pre-change backup before publishing. This tool is annotated destructive for client-side confirmation where supported; the server does not require an extra confirmation argument.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      id: z.string().min(1).max(100),
      expectedRevision: z.string().min(1).max(100),
      settings: z.record(z.string(), z.unknown()).optional(),
      items: z.array(z.discriminatedUnion('op', [
        z.object({ op: z.literal('add'), id: z.string().min(1), item: z.record(z.string(), z.unknown()) }),
        z.object({ op: z.literal('edit'), id: z.string().min(1), item: z.record(z.string(), z.unknown()) }),
        z.object({ op: z.literal('remove'), id: z.string().min(1) }),
      ])).max(100).optional(),
      attachments: z.array(z.object({ role: z.enum(['cover', 'item', 'gallery']), itemId: z.string().optional(), dataBase64: z.string().max(8_000_000), caption: z.string().max(1000).optional(), credit: z.object({ author: z.string().optional(), source: z.string().optional(), license: z.string().optional(), url: z.string().url().optional() }).optional() })).max(10).optional(),
    },
  }, async ({ id, expectedRevision, settings = {}, items = [], attachments = [] }, ctx) => {
    const result = await service.apply({ id, expectedRevision, settings, items, attachments }, caller(ctx));
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  });

  server.registerTool('delete_timeline', {
    title: 'Delete timeline',
    description: 'Permanently remove a timeline from the timeline library after checking its current revision. A verified private pre-delete archive is saved first and its backupId is returned. This tool is annotated destructive for client-side confirmation where supported; the server does not require an extra confirmation argument.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      id: z.string().min(1).max(100),
      expectedRevision: z.string().min(1).max(100),
    },
  }, async ({ id, expectedRevision }, ctx) => {
    const result = await service.delete(id, expectedRevision, caller(ctx));
    return { content: [{ type: 'text', text: JSON.stringify({ ...result, summary: 'Deleted timeline; a verified private pre-delete archive was retained.' }) }] };
  });

  server.registerTool('restore_timeline_backup', {
    title: 'Restore timeline backup',
    description: 'Restore a verified backup. When the timeline exists, its current revision is required and a fresh backup is saved first. When a timeline was deleted, restore recreates its archive under a new ID and reports the new ID. This tool is annotated destructive for client-side confirmation where supported; the server does not require an extra confirmation argument.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      id: z.string().min(1).max(100),
      expectedRevision: z.string().min(1).max(100).optional(),
      backupId: z.string().min(1).max(200),
    },
  }, async ({ id, expectedRevision, backupId }, ctx) => {
    const result = await service.restore(id, expectedRevision, backupId, caller(ctx));
    return { content: [{ type: 'text', text: JSON.stringify({ ...result, summary: 'Restored verified backup.' }) }] };
  });
  return server;
}, { responseMode: 'json', maxRequestBodySize: 12_000_000 });

serveMcp(handler, auth);

function caller(ctx: { http?: { authInfo?: { clientId?: string } } }): string { return ctx.http?.authInfo?.clientId || 'unknown'; }

async function audit(entry: Record<string, string>): Promise<void> {
  await mkdir(dirname(auditPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(auditPath), 0o700);
  await appendFile(auditPath, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { flag: 'a', mode: 0o600 });
  await chmod(auditPath, 0o600);
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function secret(name: string): Promise<string> {
  const file = process.env[`${name}_FILE`];
  const value = file ? await readFile(file, 'utf8') : process.env[name];
  if (!value?.trim()) throw new Error(`${name} or ${name}_FILE is required.`);
  return value.trim();
}
