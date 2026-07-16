import { randomUUID } from 'node:crypto';

import type { AssetMetadata, ImportProvenance, SceneNode } from '../src/model/types.js';
import { MAX_ASSET_BYTES, type AssetStore } from './assets.js';
import type { CommandResponse, DocumentService } from './documentService.js';

export type FigmaEditorType = 'design' | 'file' | 'board';

export interface ParsedFigmaUrl {
  fileKey: string;
  nodeId: string;
  editorType: FigmaEditorType;
}

export class FigmaImportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = 'FigmaImportError';
  }
}

export class ProprietaryFigmaFileError extends Error {
  readonly code = 'PROPRIETARY_FIGMA_FILE';
  readonly status = 415;

  constructor() {
    super(
      'Figma의 .fig, .jam, .deck 파일은 직접 가져올 수 없습니다. Figma에서 SVG/PNG/JPG로 내보내거나 파일/노드 링크를 붙여넣어 주세요.',
    );
    this.name = 'ProprietaryFigmaFileError';
  }
}

export interface ImportedAssetNodeOptions {
  asset: AssetMetadata;
  pageId: string;
  nodeId: string;
  name: string;
  width: number;
  height: number;
  provenance: ImportProvenance;
}

export function createImportedAssetCommand(options: ImportedAssetNodeOptions) {
  const common = {
    id: options.nodeId,
    name: options.name,
    parentId: null,
    children: [],
    x: 40,
    y: 40,
    width: options.width,
    height: options.height,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: 'transparent',
    stroke: 'transparent',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
    provenance: options.provenance,
  };
  const node: SceneNode = options.asset.mimeType === 'image/svg+xml'
    ? { ...common, type: 'svg', assetId: options.asset.id }
    : { ...common, type: 'image', assetId: options.asset.id, fit: 'fit' };

  return {
    type: 'batch' as const,
    operations: [
      { type: 'registerAsset' as const, asset: options.asset },
      { type: 'createNode' as const, pageId: options.pageId, node },
    ],
  };
}

export function parseFigmaUrl(input: string): ParsedFigmaUrl {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new FigmaImportError('INVALID_FIGMA_URL', '올바른 Figma 파일 또는 노드 링크를 입력하세요.');
  }

  if (
    url.protocol !== 'https:' ||
    !['figma.com', 'www.figma.com'].includes(url.hostname) ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new FigmaImportError('INVALID_FIGMA_URL', '공식 figma.com HTTPS 링크만 가져올 수 있습니다.');
  }

  const match = url.pathname.match(/^\/(design|file|board)\/([^/]+)(?:\/|$)/);
  const nodeId = url.searchParams.get('node-id');
  if (match === null || nodeId === null || nodeId.trim() === '') {
    throw new FigmaImportError(
      'INVALID_FIGMA_URL',
      'Figma 파일 또는 보드의 node-id가 포함된 링크를 입력하세요.',
    );
  }

  const editorType = match[1] as FigmaEditorType;
  const fileKey = match[2] ?? '';
  if (!/^[A-Za-z0-9_-]+$/.test(fileKey)) {
    throw new FigmaImportError('INVALID_FIGMA_URL', 'Figma 파일 키가 올바르지 않습니다.');
  }
  const normalizedNodeId = nodeId.replace(/-/g, ':');
  if (!/^\d+(?::\d+)+$/.test(normalizedNodeId)) {
    throw new FigmaImportError('INVALID_FIGMA_URL', 'Figma node-id가 올바르지 않습니다.');
  }

  return { fileKey, nodeId: normalizedNodeId, editorType };
}

function provenanceSourceUrl(input: string): string {
  const url = new URL(input);
  const originalNodeId = url.searchParams.get('node-id') ?? '';
  url.search = '';
  url.hash = '';
  url.searchParams.set('node-id', originalNodeId);
  return url.toString();
}

interface FigmaNodeResponse {
  version?: unknown;
  nodes?: Record<string, {
    document?: {
      name?: unknown;
      absoluteBoundingBox?: { width?: unknown; height?: unknown };
    };
  }>;
}

interface FigmaImageResponse {
  images?: Record<string, unknown>;
}

export interface ImportFigmaRenderInput {
  url: string;
  token: string;
  expectedRevision: number;
  pageId?: string;
}

export interface ImportFigmaRenderDependencies {
  assetStore: AssetStore;
  service: DocumentService;
  fetch?: typeof fetch;
  now?: () => Date;
  createId?: () => string;
}

export interface ImportFigmaRenderResult extends CommandResponse {
  nodeId: string;
  asset: AssetMetadata;
  provenance: ImportProvenance;
  lossWarnings: string[];
}

function finiteDimension(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function figmaErrorFor(response: Response): FigmaImportError {
  const retryAfter = response.headers.get('Retry-After') ?? undefined;
  switch (response.status) {
    case 401:
      return new FigmaImportError(
        'FIGMA_AUTH_REQUIRED',
        'Figma 개인 액세스 토큰을 확인하고 다시 시도하세요.',
        401,
      );
    case 403:
      return new FigmaImportError(
        'FIGMA_ACCESS_DENIED',
        '이 Figma 파일 또는 노드에 접근할 권한이 없습니다. 토큰 권한과 파일 공유 설정을 확인하세요.',
        403,
      );
    case 404:
      return new FigmaImportError(
        'FIGMA_NOT_FOUND',
        'Figma 파일 또는 노드를 찾을 수 없습니다. 링크와 node-id를 확인하세요.',
        404,
      );
    case 429:
      return new FigmaImportError(
        'FIGMA_RATE_LIMITED',
        `Figma API 요청 한도를 초과했습니다.${retryAfter === undefined ? '' : ` ${retryAfter}초`} 후 다시 시도하세요.`,
        429,
        retryAfter,
      );
    default:
      return new FigmaImportError(
        'FIGMA_UPSTREAM_ERROR',
        'Figma API가 요청을 처리하지 못했습니다. 잠시 후 다시 시도하세요.',
        502,
      );
  }
}

async function officialJson<T>(
  fetchImplementation: typeof fetch,
  url: URL,
  token: string,
): Promise<T> {
  const response = await fetchImplementation(url, {
    headers: {
      Accept: 'application/json',
      'X-Figma-Token': token,
    },
  });
  if (!response.ok) throw figmaErrorFor(response);
  return await response.json() as T;
}

async function readLimitedBytes(response: Response): Promise<Buffer> {
  const declaredLength = response.headers.get('Content-Length');
  if (declaredLength !== null && Number(declaredLength) > MAX_ASSET_BYTES) {
    throw new FigmaImportError(
      'FIGMA_RENDER_TOO_LARGE',
      'Figma 렌더 자산이 10MB 제한을 초과했습니다.',
      413,
    );
  }
  if (response.body === null) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ASSET_BYTES) {
      await reader.cancel();
      throw new FigmaImportError(
        'FIGMA_RENDER_TOO_LARGE',
        'Figma 렌더 자산이 10MB 제한을 초과했습니다.',
        413,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
}

export async function importFigmaRender(
  input: ImportFigmaRenderInput,
  dependencies: ImportFigmaRenderDependencies,
): Promise<ImportFigmaRenderResult> {
  const parsed = parseFigmaUrl(input.url);
  if (input.token.trim() === '') {
    throw new FigmaImportError('FIGMA_AUTH_REQUIRED', 'Figma 개인 액세스 토큰을 입력하세요.', 401);
  }
  const fetchImplementation = dependencies.fetch ?? fetch;
  const ids = parsed.nodeId;
  const metadataUrl = new URL(
    `/v1/files/${encodeURIComponent(parsed.fileKey)}/nodes`,
    'https://api.figma.com',
  );
  metadataUrl.searchParams.set('ids', ids);
  const imageApiUrl = new URL(
    `/v1/images/${encodeURIComponent(parsed.fileKey)}`,
    'https://api.figma.com',
  );
  imageApiUrl.searchParams.set('ids', ids);
  imageApiUrl.searchParams.set('format', 'svg');

  const metadata = await officialJson<FigmaNodeResponse>(
    fetchImplementation,
    metadataUrl,
    input.token,
  );
  const nodeMetadata = metadata.nodes?.[parsed.nodeId]?.document;
  if (nodeMetadata === undefined) {
    throw new FigmaImportError(
      'FIGMA_NOT_FOUND',
      'Figma 파일에서 해당 node-id를 찾을 수 없습니다. 링크를 확인하세요.',
      404,
    );
  }
  const imagePayload = await officialJson<FigmaImageResponse>(
    fetchImplementation,
    imageApiUrl,
    input.token,
  );
  const renderUrlValue = imagePayload.images?.[parsed.nodeId];
  if (typeof renderUrlValue !== 'string') {
    throw new FigmaImportError(
      'FIGMA_RENDER_UNAVAILABLE',
      'Figma가 이 노드의 SVG 렌더를 제공하지 않았습니다.',
      422,
    );
  }
  let renderUrl: URL;
  try {
    renderUrl = new URL(renderUrlValue);
  } catch {
    throw new FigmaImportError('FIGMA_RENDER_UNAVAILABLE', 'Figma 렌더 주소가 올바르지 않습니다.', 502);
  }
  if (renderUrl.protocol !== 'https:') {
    throw new FigmaImportError('FIGMA_RENDER_UNAVAILABLE', 'Figma HTTPS 렌더만 가져올 수 있습니다.', 502);
  }

  const renderResponse = await fetchImplementation(renderUrl, {
    headers: { Accept: 'image/svg+xml' },
  });
  if (!renderResponse.ok) {
    throw new FigmaImportError(
      'FIGMA_RENDER_UNAVAILABLE',
      'Figma 렌더 자산을 다운로드하지 못했습니다.',
      502,
    );
  }
  const renderBytes = await readLimitedBytes(renderResponse);
  const storedAsset = await dependencies.assetStore.put(renderBytes, 'image/svg+xml');
  const box = nodeMetadata.absoluteBoundingBox;
  const asset: AssetMetadata = {
    ...storedAsset,
    width: finiteDimension(box?.width, 100),
    height: finiteDimension(box?.height, 100),
  };
  const lossWarnings = [
    'Figma 노드를 편집 가능한 LocalFrame 객체가 아닌 단일 렌더 자산으로 가져왔습니다.',
  ];
  const provenance: ImportProvenance = {
    source: 'figma-rest-render',
    sourceUrl: provenanceSourceUrl(input.url),
    fileKey: parsed.fileKey,
    nodeId: parsed.nodeId,
    ...(typeof metadata.version === 'string' && metadata.version !== ''
      ? { version: metadata.version }
      : {}),
    fetchedAt: (dependencies.now ?? (() => new Date()))().toISOString(),
    lossWarnings,
  };
  const nodeId = (dependencies.createId ?? (() => `import-${randomUUID()}`))();
  const document = dependencies.service.getDocument();
  const pageId = input.pageId ?? document.pageOrder[0];
  if (pageId === undefined) {
    throw new FigmaImportError('FIGMA_IMPORT_TARGET_MISSING', '가져올 페이지가 없습니다.', 400);
  }
  const response = await dependencies.service.execute(
    createImportedAssetCommand({
      asset,
      pageId,
      nodeId,
      name: typeof nodeMetadata.name === 'string' && nodeMetadata.name !== ''
        ? nodeMetadata.name
        : 'Figma 렌더',
      width: asset.width ?? 100,
      height: asset.height ?? 100,
      provenance,
    }),
    input.expectedRevision,
  );

  return { ...response, nodeId, asset, provenance, lossWarnings };
}
