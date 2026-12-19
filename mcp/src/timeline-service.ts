import { BackupStore } from './backups.js';
import { buildArchive, inspectArchive, type AttachmentInput } from './archive.js';
import type { TimelineRow } from './timeline-api.js';

export interface TimelineBackend {
  list(): Promise<TimelineRow[]>;
  read(name: string): Promise<{ bytes: Uint8Array; revision: string }>;
  create(bytes: Uint8Array): Promise<{ name: string; revision: string }>;
  replace(name: string, revision: string, bytes: Uint8Array): Promise<{ name: string; revision: string }>;
  delete(name: string, revision: string): Promise<void>;
}

export type ItemChange =
  | { op: 'add'; id: string; item: Record<string, unknown> }
  | { op: 'edit'; id: string; item: Record<string, unknown> }
  | { op: 'remove'; id: string };

export interface ApplyChangesInput {
  id: string;
  expectedRevision: string;
  settings?: Record<string, unknown>;
  items?: ItemChange[];
  attachments?: AttachmentInput[];
}

export interface AuditEntry extends Record<string, string> {
  operation: string;
  id: string;
  caller: string;
  revision: string;
  outcome: string;
}

export class TimelineService {
  constructor(
    private readonly api: TimelineBackend,
    private readonly backups: BackupStore,
    private readonly recordAudit: (entry: AuditEntry) => Promise<void>,
    private readonly scopeMode: 'limited' | 'all',
    private readonly allowedIds: ReadonlySet<string>,
  ) {}

  async list(): Promise<TimelineRow[]> { return this.scopedList(); }

  async search(query: string): Promise<Array<{ id: string; title: string; revision: string; itemIds: unknown[] }>> {
    const matches = [];
    for (const row of await this.scopedList()) {
      const { doc, revision } = await this.readRow(row);
      const queryKey = query.toLocaleLowerCase();
      const itemIds = doc.items.filter((item: Record<string, unknown>) => JSON.stringify(item).toLocaleLowerCase().includes(queryKey)).map((item: Record<string, unknown>) => item.id);
      if (doc.title.toLocaleLowerCase().includes(queryKey) || itemIds.length) matches.push({ id: idOf(row), title: doc.title, revision, itemIds });
    }
    return matches;
  }

  async read(id: string): Promise<{ id: string; title: string; revision: string; doc: Record<string, any>; warnings: unknown[] }> {
    const row = await this.findRow(id);
    const { doc, revision, warnings } = await this.readRow(row);
    return { id: idOf(row), title: doc.title, revision, doc, warnings };
  }

  async create(document: Record<string, unknown>, attachments: AttachmentInput[], caller: string): Promise<{ id: string; revision: string; imageMetadataConflicts: Array<{ imageId: string; field: string }> }> {
    if (this.scopeMode !== 'all') throw new Error('Creating timelines is disabled while MCP is scoped to a disposable timeline.');
    const conflicts: Array<{ imageId: string; field: string }> = [];
    const bytes = await buildArchive(document, undefined, attachments, conflicts);
    await this.recordAudit({ operation: 'create', id: 'pending', caller, revision: 'new', outcome: 'requested' });
    const result = await checkedWrite(() => this.api.create(bytes));
    const id = idOf(result);
    await this.recordAudit({ operation: 'create', id, caller, revision: result.revision, outcome: 'success' });
    return { id, revision: result.revision, imageMetadataConflicts: conflicts };
  }

  async apply(input: ApplyChangesInput, caller: string): Promise<{ id: string; revision: string; backupId: string; summary: string; imageMetadataConflicts: Array<{ imageId: string; field: string }> }> {
    const row = await this.findRow(input.id);
    const { bytes: current, revision, doc } = await this.readRow(row);
    if (revision !== input.expectedRevision) throw new Error('Revision conflict: read the timeline again before applying changes.');
    const settings = input.settings || {};
    const items = input.items || [];
    const attachments = input.attachments || [];
    const settingsAllowed = new Set(['title', 'description', 'sources', 'author', 'lang', 'start', 'end', 'cover', 'anchor', 'style', 'view', 'meta']);
    for (const key of Object.keys(settings)) if (!settingsAllowed.has(key)) throw new Error(`Unsupported setting: ${key}`);
    const updated = structuredClone(doc);
    for (const [field, value] of Object.entries(settings)) updated[field] = value;
    const seen = new Set<string>();
    for (const change of items) {
      if (seen.has(change.id)) throw new Error(`Duplicate item ID in batch: ${change.id}`);
      seen.add(change.id);
      const index = updated.items.findIndex((item: { id: string }) => item.id === change.id);
      if (change.op === 'add') {
        if (index >= 0 || change.item.id !== change.id) throw new Error(`Cannot add duplicate or mismatched item ${change.id}.`);
        updated.items.push(change.item);
      } else if (change.op === 'edit') {
        if (index < 0 || change.item.id !== change.id) throw new Error(`Cannot edit missing or mismatched item ${change.id}.`);
        updated.items[index] = change.item;
      } else {
        if (index < 0) throw new Error(`Cannot remove missing item ${change.id}.`);
        updated.items.splice(index, 1);
      }
    }
    const conflicts: Array<{ imageId: string; field: string }> = [];
    const next = await buildArchive(updated, current, attachments, conflicts);
    const id = idOf(row);
    const backupId = await this.backups.save(id, revision, current);
    await this.recordAudit({ operation: 'edit', id, caller, revision, backupId, outcome: 'requested' });
    const saved = await checkedWrite(() => this.api.replace(row.name, revision, next));
    await this.recordAudit({ operation: 'edit', id, caller, revision: saved.revision, backupId, outcome: 'success' });
    return { id, revision: saved.revision, backupId, imageMetadataConflicts: conflicts, summary: `${items.length} item change(s), ${Object.keys(settings).length} setting change(s), ${attachments.length} attachment(s).` };
  }

  async delete(id: string, expectedRevision: string, caller: string): Promise<{ id: string; backupId: string }> {
    const row = await this.findRow(id);
    const { bytes, revision } = await this.readRow(row);
    if (revision !== expectedRevision) throw new Error('Revision conflict: read the timeline again before deleting.');
    const timelineId = idOf(row);
    const backupId = await this.backups.save(timelineId, revision, bytes);
    await this.recordAudit({ operation: 'delete', id: timelineId, caller, revision, backupId, outcome: 'requested' });
    await this.api.delete(row.name, revision);
    await this.recordAudit({ operation: 'delete', id: timelineId, caller, revision, backupId, outcome: 'success' });
    return { id: timelineId, backupId };
  }

  async restore(id: string, expectedRevision: string | undefined, backupId: string, caller: string): Promise<{ id: string; revision: string; backupId?: string; restoredFrom?: string }> {
    const row = (await this.scopedList()).find((item) => idOf(item) === id || item.name === id);
    const previous = await this.backups.read(id, backupId);
    if (!row) {
      if (this.scopeMode !== 'all') throw new Error('Restoring a deleted timeline requires all-timeline MCP scope.');
      await this.recordAudit({ operation: 'restore_deleted', id, caller, revision: 'missing', backupId, outcome: 'requested' });
      const saved = await this.api.create(previous);
      const restoredId = idOf(saved);
      await this.recordAudit({ operation: 'restore_deleted', id, caller, revision: saved.revision, backupId, restoredAs: restoredId, outcome: 'success' });
      return { id: restoredId, revision: saved.revision, restoredFrom: id };
    }
    if (!expectedRevision) throw new Error('Expected revision is required when restoring an existing timeline.');
    const { bytes: current, revision } = await this.readRow(row);
    if (revision !== expectedRevision) throw new Error('Revision conflict: read the timeline again before restoring.');
    const timelineId = idOf(row);
    const freshBackupId = await this.backups.save(timelineId, revision, current);
    await this.recordAudit({ operation: 'restore', id: timelineId, caller, revision, backupId, outcome: 'requested' });
    const saved = await this.api.replace(row.name, revision, previous);
    await this.recordAudit({ operation: 'restore', id: timelineId, caller, revision: saved.revision, backupId: freshBackupId, outcome: 'success' });
    return { id: timelineId, revision: saved.revision, backupId: freshBackupId };
  }

  private async findRow(id: string): Promise<TimelineRow> {
    const row = (await this.scopedList()).find((item) => idOf(item) === id || item.name === id);
    if (!row) throw new Error('Timeline not found. Use list_timelines first.');
    return row;
  }

  private async scopedList(): Promise<TimelineRow[]> {
    const rows = await this.api.list();
    return this.scopeMode === 'all' ? rows : rows.filter((row) => this.allowedIds.has(idOf(row)));
  }

  private async readRow(row: TimelineRow): Promise<{ bytes: Uint8Array; revision: string; doc: Record<string, any>; warnings: unknown[] }> {
    const { bytes, revision } = await this.api.read(row.name);
    const { doc, warnings } = await inspectArchive(bytes);
    return { bytes, revision, doc, warnings };
  }
}

function idOf(row: Pick<TimelineRow, 'name'>): string { return row.name.replace(/\.timeline$/i, ''); }

async function checkedWrite<T>(write: () => Promise<T>): Promise<T> {
  try { return await write(); }
  catch (error) {
    if (error instanceof Error && error.message.startsWith('Revision conflict:')) throw error;
    throw new Error('Timeline write outcome is uncertain. Reread the timeline library and current revision before retrying.');
  }
}
