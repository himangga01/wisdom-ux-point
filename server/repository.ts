import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { parseDocument } from '../src/model/schema.js';
import type { ProjectDocument } from '../src/model/types.js';

export class RepositoryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RepositoryError';
  }
}

async function readValidDocument(path: string): Promise<ProjectDocument> {
  const source = await readFile(path, 'utf8');
  return parseDocument(JSON.parse(source));
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class JsonRepository {
  readonly documentPath: string;
  readonly backupPath: string;
  readonly temporaryPath: string;

  constructor(readonly workspaceDirectory: string) {
    this.documentPath = join(workspaceDirectory, 'document.json');
    this.backupPath = join(workspaceDirectory, 'document.backup.json');
    this.temporaryPath = join(workspaceDirectory, 'document.json.tmp');
  }

  async load(): Promise<ProjectDocument | null> {
    try {
      return await readValidDocument(this.documentPath);
    } catch (currentError) {
      try {
        const backup = await readValidDocument(this.backupPath);
        await this.restoreCurrentFromBackup();
        return backup;
      } catch (backupError) {
        const currentMissing =
          currentError instanceof Error && 'code' in currentError && currentError.code === 'ENOENT';
        const backupMissing =
          backupError instanceof Error && 'code' in backupError && backupError.code === 'ENOENT';
        if (currentMissing && backupMissing) {
          return null;
        }

        throw new RepositoryError('No valid LocalFrame document or backup could be loaded', {
          cause: backupError,
        });
      }
    }
  }

  async save(inputDocument: ProjectDocument): Promise<void> {
    const document = parseDocument(inputDocument);
    const contents = `${JSON.stringify(document, null, 2)}\n`;
    await mkdir(this.workspaceDirectory, { recursive: true });
    await this.writeTemporary(contents);

    let currentIsValid = false;
    try {
      await readValidDocument(this.documentPath);
      currentIsValid = true;
    } catch {
      // Invalid or absent current files never replace a known-good backup.
    }

    try {
      if (currentIsValid) {
        await rm(this.backupPath, { force: true });
        await rename(this.documentPath, this.backupPath);
      } else {
        await rm(this.documentPath, { force: true });
      }

      await rename(this.temporaryPath, this.documentPath);
      if (!currentIsValid) {
        await copyFile(this.documentPath, this.backupPath);
        await syncFile(this.backupPath);
      }
    } catch (error) {
      await rm(this.temporaryPath, { force: true });
      throw new RepositoryError('Failed to atomically save the LocalFrame document', {
        cause: error,
      });
    }
  }

  private async writeTemporary(contents: string): Promise<void> {
    const handle = await open(this.temporaryPath, 'w');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async restoreCurrentFromBackup(): Promise<void> {
    const contents = await readFile(this.backupPath, 'utf8');
    await mkdir(this.workspaceDirectory, { recursive: true });
    await this.writeTemporary(contents);
    await rm(this.documentPath, { force: true });
    await rename(this.temporaryPath, this.documentPath);
  }
}
