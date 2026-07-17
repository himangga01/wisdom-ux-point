import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { ZodError } from 'zod';

import { validateInvariants } from '../src/model/invariants.js';
import { LayoutError, layoutDocument } from '../src/model/layout.js';
import { parseDocument } from '../src/model/schema.js';
import type { ProjectDocument } from '../src/model/types.js';
import {
  assertDocumentLimits,
  DocumentLimitError,
  MAX_SERIALIZED_DOCUMENT_BYTES,
} from './limits.js';
import { syncDirectoryDurably } from './atomicFile.js';

export const MAX_PERSISTED_DOCUMENT_BYTES = MAX_SERIALIZED_DOCUMENT_BYTES + 4 * 1024 * 1024;
export const MAX_RECOVERY_METADATA_BYTES = 64 * 1024;
export const MAX_QUARANTINE_FILES = 20;
export const MAX_QUARANTINE_BYTES = 128 * 1024 * 1024;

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

export type PersistedDocumentValidationKind = 'schema' | 'layout' | 'invariants' | 'limits';

export class PersistedDocumentValidationError extends Error {
  constructor(
    readonly kind: PersistedDocumentValidationKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PersistedDocumentValidationError';
  }
}

export type RecoveryState =
  | 'clean'
  | 'recovered-from-backup'
  | 'started-fresh-after-corruption';

export interface RepositoryRecoveryStatus {
  state: RecoveryState;
  message: string;
  diagnostic?: 'recovery-metadata-ignored';
  quarantinedFile?: string;
  quarantinedFiles?: string[];
  quarantineCount?: number;
  quarantineBytes?: number;
  recoveredAt?: string;
}

const cleanRecoveryStatus: RepositoryRecoveryStatus = {
  state: 'clean',
  message: '문서 저장소가 정상 상태입니다.',
};

export type DocumentValidator = (input: unknown) => ProjectDocument;
export type DirectorySync = (path: string) => Promise<void>;

function persistedValidationError(
  kind: PersistedDocumentValidationKind,
  message: string,
  cause?: unknown,
): PersistedDocumentValidationError {
  return new PersistedDocumentValidationError(
    kind,
    message,
    cause === undefined ? undefined : { cause },
  );
}

function assertPersistedDocumentLimits(document: ProjectDocument): void {
  try {
    assertDocumentLimits(document);
  } catch (error) {
    if (error instanceof DocumentLimitError) {
      throw persistedValidationError('limits', 'Persisted document exceeds canonical limits', error);
    }
    throw error;
  }
}

export function validatePersistedDocument(input: unknown): ProjectDocument {
  if (
    typeof input !== 'object' ||
    input === null ||
    !('schemaVersion' in input) ||
    input.schemaVersion !== 1
  ) {
    throw persistedValidationError('schema', 'Persisted document must use schema version 1');
  }
  let parsed: ProjectDocument;
  try {
    parsed = parseDocument(input);
  } catch (error) {
    if (error instanceof ZodError) {
      throw persistedValidationError('schema', 'Persisted document schema is malformed', error);
    }
    throw error;
  }
  let laidOut: ProjectDocument;
  try {
    laidOut = layoutDocument(parsed);
  } catch (error) {
    if (error instanceof LayoutError) {
      throw persistedValidationError('layout', 'Persisted document layout is invalid', error);
    }
    throw error;
  }
  let validated: ProjectDocument;
  try {
    validated = parseDocument(laidOut);
  } catch (error) {
    if (error instanceof ZodError) {
      throw persistedValidationError('layout', 'Persisted document layout output is invalid', error);
    }
    throw error;
  }
  const issues = validateInvariants(validated);
  if (issues.length > 0) {
    throw persistedValidationError(
      'invariants',
      `Document invariant violation: ${issues[0]?.message ?? 'unknown error'}`,
    );
  }
  assertPersistedDocumentLimits(validated);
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
  const handle = await open(path, 'r');
  let source: string;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) {
      const error = new Error(`Document path ${path} is not a regular file`) as NodeJS.ErrnoException;
      error.code = 'EISDIR';
      throw error;
    }
    if (metadata.size > MAX_PERSISTED_DOCUMENT_BYTES) {
      throw new DocumentCorruptionError(`Document at ${path} exceeds the persisted size limit`);
    }
    const capacity = Math.min(metadata.size + 1, MAX_PERSISTED_DOCUMENT_BYTES + 1);
    const bytes = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < capacity) {
      const result = await handle.read(bytes, offset, capacity - offset, null);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > MAX_PERSISTED_DOCUMENT_BYTES) {
      throw new DocumentCorruptionError(`Document at ${path} exceeds the persisted size limit`);
    }
    source = bytes.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
  let input: unknown;
  try {
    input = JSON.parse(source);
  } catch (error) {
    throw new DocumentCorruptionError(`Document JSON at ${path} is malformed`, { cause: error });
  }

  try {
    const document = validator(input);
    assertPersistedDocumentLimits(document);
    return document;
  } catch (error) {
    if (error instanceof PersistedDocumentValidationError) {
      throw new DocumentCorruptionError(`Document at ${path} failed validation`, {
        cause: error,
      });
    }
    throw new RepositoryError('Document validation failed operationally', { cause: error });
  }
}

async function readBoundedTextFile(path: string, maximumBytes: number): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > maximumBytes) {
      throw new Error('Bounded metadata file is not safe to read');
    }
    const capacity = Math.min(metadata.size + 1, maximumBytes + 1);
    const bytes = Buffer.allocUnsafe(capacity);
    let offset = 0;
    while (offset < capacity) {
      const result = await handle.read(bytes, offset, capacity - offset, null);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > maximumBytes) {
      throw new Error('Bounded metadata file exceeds its size limit');
    }
    return bytes.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

export class JsonRepository {
  readonly documentPath: string;
  readonly backupPath: string;
  readonly backupTemporaryPath: string;
  readonly temporaryPath: string;
  readonly recoveryPath: string;
  readonly recoveryTemporaryPath: string;
  private recoveryStatus: RepositoryRecoveryStatus = cleanRecoveryStatus;
  private recoveryMetadataNeedsRefresh = false;

  constructor(
    readonly workspaceDirectory: string,
    private readonly validator: DocumentValidator = validatePersistedDocument,
    private readonly syncDirectory: DirectorySync = syncDirectoryDurably,
  ) {
    this.documentPath = join(workspaceDirectory, 'document.json');
    this.backupPath = join(workspaceDirectory, 'document.backup.json');
    this.backupTemporaryPath = join(workspaceDirectory, 'document.backup.json.tmp');
    this.temporaryPath = join(workspaceDirectory, 'document.json.tmp');
    this.recoveryPath = join(workspaceDirectory, 'document.recovery.json');
    this.recoveryTemporaryPath = join(workspaceDirectory, 'document.recovery.json.tmp');
  }

  getRecoveryStatus(): RepositoryRecoveryStatus {
    return structuredClone(this.recoveryStatus);
  }

  async loadBackupForRetention(): Promise<ProjectDocument | null> {
    try {
      return await readValidDocument(this.backupPath, this.validator);
    } catch (error) {
      if (isMissing(error) || error instanceof DocumentCorruptionError) return null;
      throw error;
    }
  }

  async load(): Promise<ProjectDocument | null> {
    const document = await this.loadWithRecovery();
    await this.cleanupCanonicalTemporaryFiles();
    return document;
  }

  private async loadWithRecovery(): Promise<ProjectDocument | null> {
    try {
      const document = await readValidDocument(this.documentPath, this.validator);
      await this.loadPersistedRecoveryStatus();
      await this.refreshQuarantinePolicy();
      return document;
    } catch (currentError) {
      if (!isRecoverableDocumentRead(currentError)) {
        throw currentError;
      }
      try {
        const backup = await readValidDocument(this.backupPath, this.validator);
        const quarantinedFiles = currentError instanceof DocumentCorruptionError
          ? [await this.quarantine(this.documentPath)]
          : [];
        const quarantineUsage = await this.enforceQuarantinePolicy(new Set(quarantinedFiles));
        await this.restoreCurrentFromBackup(backup);
        await this.setRecoveryStatus({
          state: 'recovered-from-backup',
          message: '손상되거나 누락된 문서를 백업에서 복구했습니다.',
          ...(quarantinedFiles.length === 0
            ? {}
            : { quarantinedFile: quarantinedFiles[0], quarantinedFiles }),
          ...quarantineUsage,
          recoveredAt: new Date().toISOString(),
        });
        return backup;
      } catch (backupError) {
        if (!isRecoverableDocumentRead(backupError)) {
          throw backupError;
        }
        if (isMissing(currentError) && isMissing(backupError)) {
          await this.loadPersistedRecoveryStatus();
          await this.refreshQuarantinePolicy();
          return null;
        }

        if (
          currentError instanceof DocumentCorruptionError ||
          backupError instanceof DocumentCorruptionError
        ) {
          const quarantinedFiles: string[] = [];
          if (currentError instanceof DocumentCorruptionError) {
            quarantinedFiles.push(await this.quarantine(this.documentPath));
          }
          if (backupError instanceof DocumentCorruptionError) {
            quarantinedFiles.push(await this.quarantine(this.backupPath));
          }
          const quarantineUsage = await this.enforceQuarantinePolicy(new Set(quarantinedFiles));
          await this.setRecoveryStatus({
            state: 'started-fresh-after-corruption',
            message: '복구 가능한 문서가 없어 손상 파일을 격리하고 새 문서로 시작했습니다.',
            quarantinedFile: quarantinedFiles[0],
            quarantinedFiles,
            ...quarantineUsage,
            recoveredAt: new Date().toISOString(),
          });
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
    assertDocumentLimits(document);
    const contents = `${JSON.stringify(document)}\n`;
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
    await this.writeTemporary(this.temporaryPath, contents);

    try {
      if (currentIsValid) {
        await rm(this.backupPath, { force: true });
        await rename(this.documentPath, this.backupPath);
        await rename(this.temporaryPath, this.documentPath);
        await this.syncDirectory(this.workspaceDirectory);
        return;
      }

      await this.writeTemporary(this.backupTemporaryPath, contents);
      await this.assertReplaceableBackupPath();
      await rm(this.documentPath, { force: true });
      await rename(this.temporaryPath, this.documentPath);
      await this.publishPreparedBackupBestEffort();
      await this.syncDirectory(this.workspaceDirectory);
    } catch (error) {
      await rm(this.temporaryPath, { force: true }).catch(() => undefined);
      await rm(this.backupTemporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async writeTemporary(path: string, contents: string): Promise<void> {
    const handle = await open(path, 'w');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private async restoreCurrentFromBackup(document: ProjectDocument): Promise<void> {
    const contents = `${JSON.stringify(document)}\n`;
    await mkdir(this.workspaceDirectory, { recursive: true });
    await this.writeTemporary(this.temporaryPath, contents);
    await rm(this.documentPath, { force: true });
    await rename(this.temporaryPath, this.documentPath);
    await this.syncDirectory(this.workspaceDirectory);
  }

  private async quarantine(sourcePath: string): Promise<string> {
    const fileName = `document.corrupt-${Date.now()}-${randomUUID()}.json`;
    await rename(sourcePath, join(this.workspaceDirectory, fileName));
    await this.syncDirectory(this.workspaceDirectory);
    return fileName;
  }

  private async enforceQuarantinePolicy(
    protectedNames: ReadonlySet<string>,
  ): Promise<{ quarantineCount: number; quarantineBytes: number }> {
    await mkdir(this.workspaceDirectory, { recursive: true });
    const entries = await readdir(this.workspaceDirectory, { withFileTypes: true });
    const files: Array<{ name: string; path: string; size: number; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (
        !entry.isFile() || entry.isSymbolicLink() ||
        !/^document\.corrupt-\d+-[a-f0-9-]+\.json$/.test(entry.name)
      ) continue;
      const path = join(this.workspaceDirectory, entry.name);
      const metadata = await lstat(path);
      if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
      files.push({ name: entry.name, path, size: metadata.size, mtimeMs: metadata.mtimeMs });
    }
    files.sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
    let quarantineCount = files.length;
    let quarantineBytes = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files) {
      if (
        quarantineCount <= MAX_QUARANTINE_FILES &&
        quarantineBytes <= MAX_QUARANTINE_BYTES
      ) break;
      if (protectedNames.has(file.name)) continue;
      try {
        await unlink(file.path);
        quarantineCount -= 1;
        quarantineBytes -= file.size;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return { quarantineCount, quarantineBytes };
  }

  private async refreshQuarantinePolicy(): Promise<void> {
    const protectedNames = new Set<string>();
    const candidates = [
      ...(this.recoveryStatus.quarantinedFile === undefined
        ? []
        : [this.recoveryStatus.quarantinedFile]),
      ...(this.recoveryStatus.quarantinedFiles ?? []),
    ];
    for (const name of candidates) {
      if (/^document\.corrupt-\d+-[a-f0-9-]+\.json$/.test(name)) protectedNames.add(name);
      if (protectedNames.size >= 2) break;
    }
    const usage = await this.enforceQuarantinePolicy(protectedNames);
    if (
      !this.recoveryMetadataNeedsRefresh &&
      this.recoveryStatus.quarantineCount === usage.quarantineCount &&
      this.recoveryStatus.quarantineBytes === usage.quarantineBytes
    ) return;
    const nextStatus = { ...this.recoveryStatus, ...usage };
    try {
      await this.setRecoveryStatus(nextStatus);
    } catch {
      await rm(this.recoveryTemporaryPath, { force: true }).catch(() => undefined);
      this.recoveryStatus = structuredClone(nextStatus);
    }
  }

  private async assertReplaceableBackupPath(): Promise<void> {
    try {
      const metadata = await lstat(this.backupPath);
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        const error = new Error('Backup path is not a replaceable regular file') as NodeJS.ErrnoException;
        error.code = 'EISDIR';
        throw error;
      }
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
  }

  private async publishPreparedBackupBestEffort(): Promise<void> {
    try {
      await rm(this.backupPath, { force: true });
      await rename(this.backupTemporaryPath, this.backupPath);
    } catch {
      await rm(this.backupTemporaryPath, { force: true }).catch(() => undefined);
    }
  }

  private async setRecoveryStatus(status: RepositoryRecoveryStatus): Promise<void> {
    await mkdir(this.workspaceDirectory, { recursive: true });
    const contents = `${JSON.stringify(status, null, 2)}\n`;
    const handle = await open(this.recoveryTemporaryPath, 'w');
    try {
      await handle.writeFile(contents, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(this.recoveryTemporaryPath, this.recoveryPath);
    await this.syncDirectory(this.workspaceDirectory);
    this.recoveryStatus = structuredClone(status);
    this.recoveryMetadataNeedsRefresh = false;
  }

  private async loadPersistedRecoveryStatus(): Promise<void> {
    this.recoveryMetadataNeedsRefresh = false;
    try {
      const source = await readBoundedTextFile(
        this.recoveryPath,
        MAX_RECOVERY_METADATA_BYTES,
      );
      const input = JSON.parse(source) as unknown;
      if (typeof input !== 'object' || input === null || !('state' in input)) {
        throw new Error('Recovery metadata has an invalid shape');
      }
      const record = input as Record<string, unknown>;
      if (![
        'clean', 'recovered-from-backup', 'started-fresh-after-corruption',
      ].includes(String(record.state))) {
        throw new Error('Recovery metadata has an invalid state');
      }
      const canonicalName = (value: unknown): value is string =>
        typeof value === 'string' &&
        /^document\.corrupt-\d+-[a-f0-9-]+\.json$/.test(value);
      const primary = canonicalName(record.quarantinedFile)
        ? record.quarantinedFile
        : undefined;
      const rawQuarantinedFiles = Array.isArray(record.quarantinedFiles)
        ? record.quarantinedFiles
        : undefined;
      const persistedFiles = rawQuarantinedFiles !== undefined
        ? rawQuarantinedFiles.filter(canonicalName)
        : [];
      const incidentFiles: string[] = [];
      for (const name of [
        ...(primary === undefined ? [] : [primary]),
        ...persistedFiles,
      ]) {
        if (!incidentFiles.includes(name)) incidentFiles.push(name);
        if (incidentFiles.length >= 2) break;
      }
      const primaryMatches = primary === incidentFiles[0];
      const filesMatch = rawQuarantinedFiles !== undefined
        ? rawQuarantinedFiles.length === incidentFiles.length &&
          rawQuarantinedFiles.every((name, index) => name === incidentFiles[index])
        : incidentFiles.length === 0 ||
          (incidentFiles.length === 1 && incidentFiles[0] === primary);
      this.recoveryMetadataNeedsRefresh = !primaryMatches || !filesMatch;
      this.recoveryStatus = {
        state: record.state as RecoveryState,
        message: typeof record.message === 'string'
          ? record.message
          : cleanRecoveryStatus.message,
        ...(incidentFiles.length === 0
          ? {}
          : { quarantinedFile: incidentFiles[0], quarantinedFiles: incidentFiles }),
        ...(typeof record.quarantineCount === 'number' &&
          Number.isInteger(record.quarantineCount) && record.quarantineCount >= 0
          ? { quarantineCount: record.quarantineCount }
          : {}),
        ...(typeof record.quarantineBytes === 'number' &&
          Number.isInteger(record.quarantineBytes) && record.quarantineBytes >= 0
          ? { quarantineBytes: record.quarantineBytes }
          : {}),
        ...(typeof record.recoveredAt === 'string' ? { recoveredAt: record.recoveredAt } : {}),
      };
    } catch (error) {
      if (isMissing(error)) return;
      this.recoveryStatus = {
        ...cleanRecoveryStatus,
        diagnostic: 'recovery-metadata-ignored',
      };
    }
  }

  private async cleanupCanonicalTemporaryFiles(): Promise<void> {
    let removed = false;
    for (const path of [
      this.temporaryPath,
      this.backupTemporaryPath,
      this.recoveryTemporaryPath,
    ]) {
      try {
        const metadata = await lstat(path);
        if (!metadata.isFile() || metadata.isSymbolicLink()) continue;
        await unlink(path);
        removed = true;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    if (removed) await this.syncDirectory(this.workspaceDirectory);
  }
}
