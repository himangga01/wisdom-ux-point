import type { ProjectDocument } from '../src/model/types.js';

export const MAX_SERIALIZED_DOCUMENT_BYTES = 8 * 1024 * 1024;
export const MAX_DOCUMENT_IMPORT_REQUEST_BYTES = MAX_SERIALIZED_DOCUMENT_BYTES + 64 * 1024;
export const MAX_DOCUMENT_NODES = 10_000;
export const MAX_DOCUMENT_ASSETS = 10_000;
export const DEFAULT_HISTORY_BYTE_BUDGET = 64 * 1024 * 1024;
export const DEFAULT_HISTORY_ENTRY_LIMIT = 100;

export class DocumentLimitError extends Error {
  readonly code = 'DOCUMENT_LIMIT_EXCEEDED';
  readonly status = 413;

  constructor(
    message: string,
    readonly limit: number,
    readonly actual: number,
  ) {
    super(message);
    this.name = 'DocumentLimitError';
  }
}

export function serializedDocumentBytes(document: ProjectDocument): number {
  return Buffer.byteLength(JSON.stringify(document), 'utf8');
}

export function assertDocumentLimits(document: ProjectDocument): void {
  const nodes = Object.keys(document.nodes).length;
  if (nodes > MAX_DOCUMENT_NODES) {
    throw new DocumentLimitError(
      `문서 노드 수가 ${MAX_DOCUMENT_NODES.toLocaleString('en-US')}개 제한을 초과했습니다.`,
      MAX_DOCUMENT_NODES,
      nodes,
    );
  }
  const assets = Object.keys(document.assets).length;
  if (assets > MAX_DOCUMENT_ASSETS) {
    throw new DocumentLimitError(
      `문서 자산 메타데이터가 ${MAX_DOCUMENT_ASSETS.toLocaleString('en-US')}개 제한을 초과했습니다.`,
      MAX_DOCUMENT_ASSETS,
      assets,
    );
  }
  const bytes = serializedDocumentBytes(document);
  if (bytes > MAX_SERIALIZED_DOCUMENT_BYTES) {
    throw new DocumentLimitError(
      `문서 크기가 ${MAX_SERIALIZED_DOCUMENT_BYTES}바이트 제한을 초과했습니다.`,
      MAX_SERIALIZED_DOCUMENT_BYTES,
      bytes,
    );
  }
}
