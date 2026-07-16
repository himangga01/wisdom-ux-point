import { parseDocument } from './schema.js';
import type { ProjectDocument } from './types.js';

export class LocalFrameDocumentError extends Error {
  readonly code = 'INVALID_LOCALFRAME_DOCUMENT';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LocalFrameDocumentError';
  }
}

const extensionByMime = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
} as const;

/** Strict migration boundary. Version 1 is canonical; future versions are never guessed. */
export function parseLocalFrameDocument(input: unknown): ProjectDocument {
  if (
    typeof input !== 'object' || input === null ||
    !('schemaVersion' in input) || input.schemaVersion !== 1
  ) {
    throw new LocalFrameDocumentError(
      '지원하지 않는 LocalFrame 문서입니다. 현재는 schema version 1만 열 수 있습니다.',
    );
  }

  const pages = 'pages' in input && typeof input.pages === 'object' && input.pages !== null &&
    !Array.isArray(input.pages)
    ? Object.values(input.pages)
    : undefined;
  if (pages !== undefined) {
    const flowStartCount = pages.filter((page) =>
      typeof page === 'object' && page !== null && 'flowStart' in page && page.flowStart === true,
    ).length;
    if (flowStartCount !== 1) {
      throw new LocalFrameDocumentError(
        `프로토타입 시작 페이지는 정확히 하나여야 합니다. 현재 ${flowStartCount}개입니다.`,
      );
    }
  }

  let document: ProjectDocument;
  try {
    document = parseDocument(input);
  } catch (error) {
    throw new LocalFrameDocumentError(
      'LocalFrame 문서 구조가 올바르지 않습니다. 원본을 보존한 뒤 version 1 JSON인지 확인하세요.',
      { cause: error },
    );
  }

  for (const asset of Object.values(document.assets)) {
    const extension = extensionByMime[asset.mimeType];
    const expectedPath = `assets/${asset.id}.${extension}`;
    if (!/^[a-f0-9]{64}$/.test(asset.id) || asset.relativePath !== expectedPath) {
      throw new LocalFrameDocumentError(
        `자산 경로 ${asset.relativePath}이(가) 안전한 상대 경로가 아닙니다. 문서와 자산 폴더를 확인하세요.`,
      );
    }
  }

  return document;
}

export function localFrameImportWarnings(document: ProjectDocument): string[] {
  return Object.keys(document.assets).length === 0
    ? []
    : ['LocalFrame JSON은 자산 파일 자체를 포함하지 않습니다. 같은 workspace-data/assets 폴더가 필요합니다.'];
}
