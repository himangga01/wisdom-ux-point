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
  kind?: 'snapshot' | 'commit';
  canUndo?: boolean;
  canRedo?: boolean;
}

export interface ServiceStatus {
  revision: number;
  canUndo?: boolean;
  canRedo?: boolean;
  recovery: {
    state: 'clean' | 'recovered-from-backup' | 'started-fresh-after-corruption';
    message: string;
    quarantinedFile?: string;
    recoveredAt?: string;
  };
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

export interface DocumentImportResult extends MutationResult {
  lossWarnings: string[];
}

export interface ApiClient {
  getDocument(): Promise<ProjectDocument>;
  getServiceStatus?(): Promise<ServiceStatus>;
  execute(command: DocumentCommand, expectedRevision: number): Promise<MutationResult>;
  undo(expectedRevision: number): Promise<MutationResult>;
  redo(expectedRevision: number): Promise<MutationResult>;
  importAsset(
    file: File,
    expectedRevision: number,
    pageId: string,
    signal?: AbortSignal,
  ): Promise<ImportResult>;
  importFigma(input: {
    url: string;
    token: string;
    expectedRevision: number;
    pageId: string;
  }, signal?: AbortSignal): Promise<ImportResult>;
  importDocument(
    document: unknown,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<DocumentImportResult>;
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

function isAbortFailure(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

async function requestJson<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (error) {
    if (isAbortFailure(error, init?.signal ?? undefined)) {
      throw new ApiError(499, 'REQUEST_ABORTED', '요청이 취소되었습니다.');
    }
    throw new ApiError(0, 'NETWORK_ERROR', '서버에 연결하지 못했습니다. 네트워크 연결을 확인하세요.');
  }

  let body: unknown;
  try {
    body = await response.json() as unknown;
  } catch (error) {
    if (isAbortFailure(error, init?.signal ?? undefined)) {
      throw new ApiError(499, 'REQUEST_ABORTED', '요청이 취소되었습니다.');
    }
    throw new ApiError(response.status, 'INVALID_RESPONSE', '서버 응답을 해석하지 못했습니다.');
  }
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
    return requestJson<ProjectDocument>(`${this.baseUrl}/api/document`);
  }

  async getServiceStatus(): Promise<ServiceStatus> {
    return requestJson<ServiceStatus>(`${this.baseUrl}/api/status`);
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
    signal?: AbortSignal,
  ): Promise<ImportResult> {
    const body = new FormData();
    body.append('expectedRevision', String(expectedRevision));
    body.append('pageId', pageId);
    body.append('file', file, file.name);
    return requestJson<ImportResult>(`${this.baseUrl}/api/import/assets`, {
      method: 'POST',
      body,
      signal,
    });
  }

  async importFigma(input: {
    url: string;
    token: string;
    expectedRevision: number;
    pageId: string;
  }, signal?: AbortSignal): Promise<ImportResult> {
    return this.post('/api/import/figma', input, signal);
  }

  async importDocument(
    document: unknown,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<DocumentImportResult> {
    return this.post('/api/document/import', { document, expectedRevision }, signal);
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
          && (data.kind === undefined || data.kind === 'snapshot' || data.kind === 'commit')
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

  private async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return requestJson<T>(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  }
}
