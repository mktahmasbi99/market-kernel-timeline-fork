import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile } from 'node:fs/promises';
import { resolve, basename } from 'node:path';
import { inspectArchive } from './archive.js';

export class BackupStore {
  readonly directory: string;
  constructor(directory: string) {
    if (!directory) throw new Error('BACKUP_DIR is required.');
    this.directory = resolve(directory);
  }

  async save(id: string, revision: string, bytes: Uint8Array): Promise<string> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const name = `${safeId(id)}.${revision.replace(/[^a-f0-9]/gi, '')}.timeline`;
    const path = resolve(this.directory, name);
    if (basename(path) !== name) throw new Error('Invalid backup path.');
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const info = await lstat(path);
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Backup permissions are not private.');
    const saved = await readFile(path);
    if (createHash('sha256').update(saved).digest('hex') !== hash) throw new Error('Persistent backup verification failed.');
    await inspectArchive(saved);
    const directoryHandle = await open(this.directory, 'r');
    try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
    return name;
  }

  async read(id: string, backupId: string): Promise<Uint8Array> {
    const name = basename(backupId);
    if (name !== backupId || !name.startsWith(`${safeId(id)}.`) || !name.endsWith('.timeline')) throw new Error('Backup ID does not belong to this timeline.');
    const path = resolve(this.directory, name);
    const info = await lstat(path);
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('Backup is not a private regular file.');
    const bytes = await readFile(path);
    await inspectArchive(bytes);
    return bytes;
  }
}

function safeId(value: string): string {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$/u.test(value)) throw new Error('Invalid timeline ID.');
  return value;
}
