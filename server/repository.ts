import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { validateInvariants } from '../src/model/invariants.js';
import { layoutDocument } from '../src/model/layout.js';
import { parseDocument } from '../src/model/schema.js';
import type { ProjectDocument } from '../src/model/types.js';

export class RepositoryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RepositoryError';
  }
}

export class DocumentCorruptionError extends RepositoryError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DocumentCorruptionError';
  }
}

export type DocumentValidator = (input: unknown) => ProjectDocument;

export function validatePersistedDocument(input: unknown): ProjectDocument {
  const parsed = parseDocument(input);
  const laidOut = layoutDocument(parsed);
  const validated = parseDocument(laidOut);
  const issues = validateInvariants(validated);
  if (issues.length > 0) {
    throw new Error(`Document invariant violation: ${issues[0]?.message ?? 'unknown error'}`);
  }
  return validated;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isRecoverableDocumentRead(error: unknown): boolean {
  return isMissing(error) || error instanceof DocumentCorruptionError;
}

async function readValidDocument(
  path: string,
  validator: DocumentValidator,
): Promise<ProjectDocument> {
  const source = await readFile(path, 'utf8');
  let input: unknown;
  try {
    input = JSON.parse(source);
  } catch (error) {
    throw new DocumentCorruptionError(`Document JSON at ${path} is malformed`, { cause: error });
  }

  try {
    return validator(input);
  } catch (error) {
    throw new DocumentCorruptionError(`Document at ${path} failed validation`, {
      cause: error,
    });
  }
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

  constructor(
    readonly workspaceDirectory: string,
    private readonly validator: DocumentValidator = validatePersistedDocument,
  ) {
    this.documentPath = join(workspaceDirectory, 'document.json');
    this.backupPath = join(workspaceDirectory, 'document.backup.json');
    this.temporaryPath = join(workspaceDirectory, 'document.json.tmp');
  }

  async load(): Promise<ProjectDocument | null> {
    try {
      return await readValidDocument(this.documentPath, this.validator);
    } catch (currentError) {
      if (!isRecoverableDocumentRead(currentError)) {
        throw currentError;
      }
      try {
        const backup = await readValidDocument(this.backupPath, this.validator);
        await this.restoreCurrentFromBackup(backup);
        return backup;
      } catch (backupError) {
        if (!isRecoverableDocumentRead(backupError)) {
          throw backupError;
        }
        if (isMissing(currentError) && isMissing(backupError)) {
          return null;
        }

        throw new RepositoryError('No valid LocalFrame document or backup could be loaded', {
          cause: backupError,
        });
      }
    }
  }

  async save(inputDocument: ProjectDocument): Promise<void> {
    const document = this.validator(inputDocument);
    const contents = `${JSON.stringify(document, null, 2)}\n`;
    await mkdir(this.workspaceDirectory, { recursive: true });

    let currentIsValid = false;
    try {
      await readValidDocument(this.documentPath, this.validator);
      currentIsValid = true;
    } catch (error) {
      if (!isRecoverableDocumentRead(error)) {
        throw error;
      }
    }
    await this.writeTemporary(contents);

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
      await rm(this.temporaryPath, { force: true }).catch(() => undefined);
      throw error;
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

  private async restoreCurrentFromBackup(document: ProjectDocument): Promise<void> {
    const contents = `${JSON.stringify(document, null, 2)}\n`;
    await mkdir(this.workspaceDirectory, { recursive: true });
    await this.writeTemporary(contents);
    await rm(this.documentPath, { force: true });
    await rename(this.temporaryPath, this.documentPath);
  }
}
