import { createDefaultDocument } from '../src/model/factory.js';
import { validateInvariants } from '../src/model/invariants.js';
import { layoutDocument } from '../src/model/layout.js';
import { applyCommand, CommandError } from '../src/model/reducer.js';
import { parseDocument } from '../src/model/schema.js';
import type { DocumentCommand, ProjectDocument } from '../src/model/types.js';
import type { JsonRepository } from './repository.js';

const MAX_HISTORY_ENTRIES = 100;

export interface CommandResponse {
  revision: number;
  changedNodeIds: string[];
  document: ProjectDocument;
}

export interface CommandValidationResponse {
  revision: number;
  changedNodeIds: string[];
}

interface CommandProjection {
  document: ProjectDocument;
  changedNodeIds: string[];
}

export interface RevisionEvent {
  revision: number;
  changedNodeIds: string[];
}

export interface DocumentServiceOptions {
  persistenceDelayMs?: number;
}

interface HistoryEntry {
  document: ProjectDocument;
  changedNodeIds: string[];
}

export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';

  constructor(readonly currentRevision: number) {
    super(`Expected revision does not match current revision ${currentRevision}`);
    this.name = 'RevisionConflictError';
  }
}

export class HistoryUnavailableError extends Error {
  readonly code = 'HISTORY_UNAVAILABLE';

  constructor(
    readonly direction: 'undo' | 'redo',
    readonly currentRevision: number,
  ) {
    super(`No ${direction} history is available`);
    this.name = 'HistoryUnavailableError';
  }
}

export class ServiceClosingError extends Error {
  readonly code = 'SERVICE_CLOSING';

  constructor() {
    super('The LocalFrame document service is closing');
    this.name = 'ServiceClosingError';
  }
}

export class RequestAbortedError extends Error {
  readonly code = 'REQUEST_ABORTED';

  constructor() {
    super('The request was aborted before the document mutation committed');
    this.name = 'RequestAbortedError';
  }
}

function cloneDocument(document: ProjectDocument): ProjectDocument {
  return structuredClone(document);
}

function responseFor(document: ProjectDocument, changedNodeIds: string[]): CommandResponse {
  return {
    revision: document.revision,
    changedNodeIds: [...changedNodeIds],
    document: cloneDocument(document),
  };
}

function layoutChangedNodeIds(
  beforeLayout: ProjectDocument,
  afterLayout: ProjectDocument,
): string[] {
  const changed: string[] = [];
  for (const [nodeId, after] of Object.entries(afterLayout.nodes)) {
    const before = beforeLayout.nodes[nodeId];
    if (
      before !== undefined &&
      (before.x !== after.x ||
        before.y !== after.y ||
        before.width !== after.width ||
        before.height !== after.height)
    ) {
      changed.push(nodeId);
    }
  }
  return changed;
}

export class DocumentService {
  private document: ProjectDocument;
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private readonly listeners = new Set<(event: RevisionEvent) => void>();
  private mutationQueue: Promise<void> = Promise.resolve();
  private persistenceTail: Promise<void> = Promise.resolve();
  private persistenceTimer: ReturnType<typeof setTimeout> | undefined;
  private persistenceDirty = false;
  private readonly persistenceDelayMs: number;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly repository: JsonRepository,
    initialDocument: ProjectDocument,
    options: DocumentServiceOptions = {},
  ) {
    this.document = this.validateAndLayout(initialDocument);
    this.persistenceDelayMs = Math.max(0, options.persistenceDelayMs ?? 75);
  }

  static async open(
    repository: JsonRepository,
    fallbackDocument: ProjectDocument = createDefaultDocument(),
    options: DocumentServiceOptions = {},
  ): Promise<DocumentService> {
    const loaded = await repository.load();
    const service = new DocumentService(repository, loaded ?? fallbackDocument, options);
    if (loaded === null) {
      service.persistenceDirty = true;
      await service.flush();
    }
    return service;
  }

  getDocument(): ProjectDocument {
    return cloneDocument(this.document);
  }

  getDocumentAtRevision(expectedRevision: number): ProjectDocument {
    this.assertRevision(expectedRevision);
    return cloneDocument(this.document);
  }

  preflightImport(expectedRevision: number, pageId?: string): string {
    this.assertRevision(expectedRevision);
    const targetPageId = pageId ?? this.document.pageOrder[0];
    if (targetPageId === undefined || this.document.pages[targetPageId] === undefined) {
      throw new CommandError('PAGE_NOT_FOUND', `Page ${targetPageId ?? '(none)'} is missing`);
    }
    return targetPageId;
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  subscribe(listener: (event: RevisionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  execute(
    command: DocumentCommand,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRequestActive(signal);
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      await this.waitForCommitBarrier(signal);
      this.past.push({
        document: cloneDocument(this.document),
        changedNodeIds: [...projection.changedNodeIds],
      });
      if (this.past.length > MAX_HISTORY_ENTRIES) {
        this.past.shift();
      }
      this.future.splice(0);
      return this.commit(projection.document, projection.changedNodeIds);
    });
  }

  validateCommand(
    command: DocumentCommand,
    expectedRevision: number,
  ): Promise<CommandValidationResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      return {
        revision: this.document.revision,
        changedNodeIds: [...projection.changedNodeIds],
      };
    });
  }

  undo(expectedRevision: number): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const entry = this.past.pop();
      if (entry === undefined) {
        throw new HistoryUnavailableError('undo', this.document.revision);
      }

      const previous = cloneDocument(this.document);
      const candidate = cloneDocument(entry.document);
      candidate.revision = previous.revision + 1;
      const validated = this.validateAndLayout(candidate);
      this.future.push({
        document: previous,
        changedNodeIds: [...entry.changedNodeIds],
      });
      return this.commit(validated, entry.changedNodeIds);
    });
  }

  redo(expectedRevision: number): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const entry = this.future.pop();
      if (entry === undefined) {
        throw new HistoryUnavailableError('redo', this.document.revision);
      }

      const previous = cloneDocument(this.document);
      const candidate = cloneDocument(entry.document);
      candidate.revision = previous.revision + 1;
      const validated = this.validateAndLayout(candidate);
      this.past.push({
        document: previous,
        changedNodeIds: [...entry.changedNodeIds],
      });
      if (this.past.length > MAX_HISTORY_ENTRIES) {
        this.past.shift();
      }
      return this.commit(validated, entry.changedNodeIds);
    });
  }

  flush(): Promise<void> {
    if (this.persistenceTimer !== undefined) {
      clearTimeout(this.persistenceTimer);
      this.persistenceTimer = undefined;
    }

    const attempt = this.persistenceTail.then(async () => {
      if (!this.persistenceDirty) {
        return;
      }

      const snapshot = cloneDocument(this.document);
      this.persistenceDirty = false;
      try {
        await this.repository.save(snapshot);
      } catch (error) {
        this.persistenceDirty = true;
        throw error;
      }
    });
    this.persistenceTail = attempt.catch(() => undefined);
    return attempt;
  }

  close(): Promise<void> {
    this.closing = true;
    this.closePromise ??= (async () => {
      await this.mutationQueue;
      await this.flush();
      this.listeners.clear();
    })();
    return this.closePromise;
  }

  private validateAndLayout(input: ProjectDocument): ProjectDocument {
    const parsed = parseDocument(input);
    const laidOut = layoutDocument(parsed);
    const validated = parseDocument(laidOut);
    const issues = validateInvariants(validated);
    if (issues.length > 0) {
      throw new Error(`Document invariant violation: ${issues[0]?.message ?? 'unknown error'}`);
    }
    return cloneDocument(validated);
  }

  private project(command: DocumentCommand): CommandProjection {
    const applied = applyCommand(this.document, command);
    const document = this.validateAndLayout(applied.document);
    return {
      document,
      changedNodeIds: [
        ...new Set([
          ...applied.changedNodeIds,
          ...layoutChangedNodeIds(applied.document, document),
        ]),
      ],
    };
  }

  private assertRevision(expectedRevision: number): void {
    if (expectedRevision !== this.document.revision) {
      throw new RevisionConflictError(this.document.revision);
    }
  }

  private assertRequestActive(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new RequestAbortedError();
    }
  }

  private async waitForCommitBarrier(signal?: AbortSignal): Promise<void> {
    if (signal === undefined) return;
    this.assertRequestActive(signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.assertRequestActive(signal);
  }

  private commit(document: ProjectDocument, changedNodeIds: string[]): CommandResponse {
    this.document = cloneDocument(document);
    this.schedulePersistence();
    const event = { revision: document.revision, changedNodeIds: [...changedNodeIds] };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A disconnected observer must not roll back an already validated commit.
      }
    }
    return responseFor(document, changedNodeIds);
  }

  private schedulePersistence(): void {
    this.persistenceDirty = true;
    if (this.persistenceTimer !== undefined) {
      clearTimeout(this.persistenceTimer);
    }
    this.persistenceTimer = setTimeout(() => {
      this.persistenceTimer = undefined;
      void this.flush().catch(() => {
        // The dirty flag is restored by flush so shutdown or a later mutation can retry.
      });
    }, this.persistenceDelayMs);
  }

  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new ServiceClosingError());
    }
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
