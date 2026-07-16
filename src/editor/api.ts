import type {
  AssetMetadata,
  DocumentCommand,
  ImportProvenance,
  ProjectDocument,
} from '../model/types.js';
import type { ExportFormat, ExportResult } from './export.js';

export interface RevisionEvent {
  revision: number;
  changedNodeIds: string[];
}

export interface MutationResult extends RevisionEvent {
  document: ProjectDocument;
}

export interface ImportResult extends MutationResult {
  nodeId: string;
  asset: AssetMetadata;
  provenance: ImportProvenance;
  lossWarnings: string[];
}

export interface ApiClient {
  getDocument(): Promise<ProjectDocument>;
  execute(command: DocumentCommand, expectedRevision: number): Promise<MutationResult>;
  undo(expectedRevision: number): Promise<MutationResult>;
  redo(expectedRevision: number): Promise<MutationResult>;
  importAsset(file: File, expectedRevision: number, pageId: string): Promise<ImportResult>;
  importFigma(input: {
    url: string;
    token: string;
    expectedRevision: number;
    pageId: string;
  }): Promise<ImportResult>;
  exportDocument(input: {
    expectedRevision: number;
    pageId: string;
    nodeIds?: string[];
    format: ExportFormat;
  }): Promise<ExportResult>;
  subscribeRevisions(listener: (event: RevisionEvent) => void): () => void;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const body = (await response.json()) as unknown;
  if (!response.ok) {
    const error = body as { error?: unknown; message?: unknown };
    throw new ApiError(
      response.status,
      typeof error.error === 'string' ? error.error : 'REQUEST_FAILED',
      typeof error.message === 'string' ? error.message : '요청을 처리하지 못했습니다.',
    );
  }
  return body as T;
}

export class HttpApiClient implements ApiClient {
  constructor(private readonly baseUrl = '') {}

  async getDocument(): Promise<ProjectDocument> {
    return readJson<ProjectDocument>(await fetch(`${this.baseUrl}/api/document`));
  }

  async execute(
    command: DocumentCommand,
    expectedRevision: number,
  ): Promise<MutationResult> {
    return this.post('/api/commands', { command, expectedRevision });
  }

  async undo(expectedRevision: number): Promise<MutationResult> {
    return this.post('/api/history/undo', { expectedRevision });
  }

  async redo(expectedRevision: number): Promise<MutationResult> {
    return this.post('/api/history/redo', { expectedRevision });
  }

  async importAsset(
    file: File,
    expectedRevision: number,
    pageId: string,
  ): Promise<ImportResult> {
    const body = new FormData();
    body.append('expectedRevision', String(expectedRevision));
    body.append('pageId', pageId);
    body.append('file', file, file.name);
    return readJson<ImportResult>(await fetch(`${this.baseUrl}/api/import/assets`, {
      method: 'POST',
      body,
    }));
  }

  async importFigma(input: {
    url: string;
    token: string;
    expectedRevision: number;
    pageId: string;
  }): Promise<ImportResult> {
    return this.post('/api/import/figma', input);
  }

  async exportDocument(input: {
    expectedRevision: number;
    pageId: string;
    nodeIds?: string[];
    format: ExportFormat;
  }): Promise<ExportResult> {
    return this.post('/api/export', input);
  }

  subscribeRevisions(listener: (event: RevisionEvent) => void): () => void {
    const source = new EventSource(`${this.baseUrl}/api/events`);
    const handleRevision = (event: MessageEvent<string>): void => {
      try {
        const data = JSON.parse(event.data) as RevisionEvent;
        if (
          Number.isInteger(data.revision) &&
          Array.isArray(data.changedNodeIds) &&
          data.changedNodeIds.every((id) => typeof id === 'string')
        ) {
          listener(data);
        }
      } catch {
        // Ignore malformed event frames and wait for the next service revision.
      }
    };
    source.addEventListener('revision', handleRevision as EventListener);
    return () => source.close();
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return readJson<T>(response);
  }
}
