import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import type {
  AssetMetadata,
  ImportProvenance,
  ProjectDocument,
  SceneNode,
} from '../src/model/types.js';
import { MAX_ASSET_BYTES, type AssetStore } from './assets.js';
import type { CommandResponse, DocumentService } from './documentService.js';

export type FigmaEditorType = 'design' | 'file' | 'board';

const MAX_FIGMA_JSON_BYTES = 5 * 1024 * 1024;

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
  document: ProjectDocument;
  pageId: string;
  nodeId: string;
  name: string;
  width: number;
  height: number;
  provenance: ImportProvenance;
}

const IMPORT_ORIGIN = 40;
const IMPORT_GAP = 24;
const MAX_IMPORT_COORDINATE = 1_000_000;
const MAX_IMPORT_PLACEMENT_CANDIDATES = 10_000;

interface AxisAlignedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function resolvedRootDimensions(
  document: ProjectDocument,
  node: SceneNode,
): { width: number; height: number } {
  if (node.type !== 'instance' || node.rootOverrides === undefined) {
    return { width: node.width, height: node.height };
  }
  const component = document.nodes[node.componentId];
  if (component?.type !== 'component') {
    return { width: node.width, height: node.height };
  }
  const width = node.rootOverrides.width ?? component.width;
  const height = node.rootOverrides.height ?? component.height;
  return {
    width: Number.isFinite(width) && width >= 0 ? width : node.width,
    height: Number.isFinite(height) && height >= 0 ? height : node.height,
  };
}

function pageSpaceRootBounds(
  document: ProjectDocument,
  node: SceneNode,
): AxisAlignedBox | undefined {
  const { width, height } = resolvedRootDimensions(document, node);
  const radians = node.rotation * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const centerX = node.x + width / 2;
  const centerY = node.y + height / 2;
  const corners = [
    { x: -width / 2, y: -height / 2 },
    { x: width / 2, y: -height / 2 },
    { x: width / 2, y: height / 2 },
    { x: -width / 2, y: height / 2 },
  ].map((corner) => ({
    x: centerX + corner.x * cosine - corner.y * sine,
    y: centerY + corner.x * sine + corner.y * cosine,
  }));
  if (corners.some((corner) => !Number.isFinite(corner.x) || !Number.isFinite(corner.y))) {
    return undefined;
  }
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return {
    x,
    y,
    width: Math.max(...xs) - x,
    height: Math.max(...ys) - y,
  };
}

function findImportPlacement(
  document: ProjectDocument,
  pageId: string,
  width: number,
  height: number,
): { x: number; y: number } {
  const page = document.pages[pageId];
  if (page === undefined) {
    throw new FigmaImportError('PAGE_NOT_FOUND', `Page ${pageId} was not found`, 404);
  }
  const occupied = page.rootIds.flatMap((nodeId) => {
    const node = document.nodes[nodeId];
    if (node === undefined) return [];
    const bounds = pageSpaceRootBounds(document, node);
    return bounds === undefined ? [] : [bounds];
  });
  const stepX = Math.max(1, width) + IMPORT_GAP;
  const stepY = Math.max(1, height) + IMPORT_GAP;
  const columns = Math.max(1, Math.floor((MAX_IMPORT_COORDINATE - IMPORT_ORIGIN) / stepX) + 1);
  for (let index = 0; index < MAX_IMPORT_PLACEMENT_CANDIDATES; index += 1) {
    const x = IMPORT_ORIGIN + (index % columns) * stepX;
    const y = IMPORT_ORIGIN + Math.floor(index / columns) * stepY;
    if (x > MAX_IMPORT_COORDINATE || y > MAX_IMPORT_COORDINATE) break;
    const overlaps = occupied.some((box) =>
      x < box.x + box.width && x + width > box.x &&
      y < box.y + box.height && y + height > box.y,
    );
    if (!overlaps) return { x, y };
  }
  throw new FigmaImportError(
    'IMPORT_PLACEMENT_UNAVAILABLE',
    '가져온 자산을 배치할 빈 공간을 찾지 못했습니다.',
    409,
  );
}

export function createImportedAssetCommand(options: ImportedAssetNodeOptions) {
  const position = findImportPlacement(
    options.document,
    options.pageId,
    options.width,
    options.height,
  );
  const common = {
    id: options.nodeId,
    name: options.name,
    parentId: null,
    children: [],
    x: position.x,
    y: position.y,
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
  resolveHost?: (hostname: string) => Promise<string[]>;
  timeoutMs?: number;
  signal?: AbortSignal;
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

function retryAfterSeconds(value: string | null, now: Date): string | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return String(Number(value.trim()));
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return undefined;
  return String(Math.max(0, Math.ceil((date - now.getTime()) / 1000)));
}

function figmaErrorFor(response: Response, now: Date): FigmaImportError {
  const retryAfter = retryAfterSeconds(response.headers.get('Retry-After'), now);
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
  dependencies: ImportFigmaRenderDependencies,
): Promise<T> {
  return withNetworkTimeout(async (signal) => {
    const response = await fetchImplementation(url, {
      redirect: 'manual',
      signal,
      headers: {
        Accept: 'application/json',
        'X-Figma-Token': token,
      },
    });
    if (!response.ok) {
      throw figmaErrorFor(response, (dependencies.now ?? (() => new Date()))());
    }
    try {
      const bytes = await readBoundedResponse(
        response,
        MAX_FIGMA_JSON_BYTES,
        () => new FigmaImportError(
          'FIGMA_RESPONSE_TOO_LARGE',
          'Figma API 응답이 허용된 크기를 초과했습니다.',
          502,
        ),
      );
      return JSON.parse(bytes.toString('utf8')) as T;
    } catch (error) {
      if (error instanceof FigmaImportError) throw error;
      throw new FigmaImportError(
        'FIGMA_INVALID_RESPONSE',
        'Figma API 응답 형식이 올바르지 않습니다. 잠시 후 다시 시도하세요.',
        502,
      );
    }
  }, dependencies);
}

async function withNetworkTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  dependencies: Pick<ImportFigmaRenderDependencies, 'signal' | 'timeoutMs'>,
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = dependencies.signal;
  const abortFromExternal = (): void => controller.abort();
  if (externalSignal?.aborted === true) controller.abort();
  externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  const timer = setTimeout(() => controller.abort(), dependencies.timeoutMs ?? 15_000);
  try {
    const result = await operation(controller.signal);
    if (controller.signal.aborted) throw new DOMException('aborted', 'AbortError');
    return result;
  } catch (error) {
    if (error instanceof FigmaImportError) throw error;
    if (controller.signal.aborted) {
      if (externalSignal?.aborted === true) {
        throw new FigmaImportError('FIGMA_CANCELLED', 'Figma 가져오기가 취소되었습니다.', 499);
      }
      throw new FigmaImportError(
        'FIGMA_TIMEOUT',
        'Figma 서버 응답 시간이 초과되었습니다. 네트워크를 확인하고 다시 시도하세요.',
        504,
      );
    }
    throw new FigmaImportError(
      'FIGMA_NETWORK_ERROR',
      'Figma 서버에 연결하지 못했습니다. 네트워크를 확인하고 다시 시도하세요.',
      502,
    );
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
}

const allowedRenderHosts = new Set([
  'figma-alpha-api.s3.us-west-2.amazonaws.com',
  's3-alpha-sig.figma.com',
  's3-alpha.figma.com',
  'images.figma.com',
  'cdn.figma.com',
]);

function isPrivateOrReservedIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && c === 113);
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) return isPrivateOrReservedIp(lower.slice(7));
    return lower === '::' || lower === '::1' || lower.startsWith('fc') ||
      lower.startsWith('fd') || /^fe[89ab]/.test(lower) || lower.startsWith('ff') ||
      lower.startsWith('2001:db8');
  }
  return true;
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);
}

async function assertSafeRenderUrl(
  url: URL,
  resolveHost: (hostname: string) => Promise<string[]>,
  signal: AbortSignal,
): Promise<void> {
  if (
    url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' ||
    !allowedRenderHosts.has(url.hostname)
  ) {
    throw new FigmaImportError(
      'FIGMA_RENDER_HOST_FORBIDDEN',
      'Figma 공식 렌더 주소만 가져올 수 있습니다.',
      502,
    );
  }
  let addresses: string[];
  try {
    addresses = await resolveHostWithSignal(url.hostname, resolveHost, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new FigmaImportError(
      'FIGMA_NETWORK_ERROR',
      'Figma 렌더 주소를 확인하지 못했습니다. 네트워크를 확인하고 다시 시도하세요.',
      502,
    );
  }
  if (addresses.length === 0 || addresses.some(isPrivateOrReservedIp)) {
    throw new FigmaImportError(
      'FIGMA_RENDER_HOST_FORBIDDEN',
      '사설 또는 예약 네트워크의 Figma 렌더는 가져올 수 없습니다.',
      502,
    );
  }
}

async function resolveHostWithSignal(
  hostname: string,
  resolveHost: (hostname: string) => Promise<string[]>,
  signal: AbortSignal,
): Promise<string[]> {
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  return new Promise<string[]>((resolve, reject) => {
    const aborted = (): void => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', aborted, { once: true });
    void resolveHost(hostname).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', aborted);
    });
  });
}

async function downloadFigmaRender(
  initialUrl: URL,
  fetchImplementation: typeof fetch,
  dependencies: ImportFigmaRenderDependencies,
): Promise<Buffer> {
  const resolveHost = dependencies.resolveHost ?? defaultResolveHost;
  return withNetworkTimeout(async (signal) => {
    let current = initialUrl;
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      await assertSafeRenderUrl(current, resolveHost, signal);
      const response = await fetchImplementation(current, {
        redirect: 'manual',
        signal,
        headers: { Accept: 'image/svg+xml' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('Location');
        if (location === null || redirects === 3) {
          throw new FigmaImportError(
            'FIGMA_RENDER_REDIRECT_REJECTED',
            'Figma 렌더가 허용된 리디렉션 횟수를 초과했습니다.',
            502,
          );
        }
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        throw new FigmaImportError(
          'FIGMA_RENDER_UNAVAILABLE',
          'Figma 렌더 자산을 다운로드하지 못했습니다.',
          502,
        );
      }
      return readLimitedBytes(response);
    }
    throw new FigmaImportError('FIGMA_RENDER_REDIRECT_REJECTED', 'Figma 렌더 리디렉션을 거부했습니다.', 502);
  }, dependencies);
}

function assertImportActive(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new FigmaImportError('FIGMA_CANCELLED', 'Figma 가져오기가 취소되었습니다.', 499);
  }
}

async function readLimitedBytes(response: Response): Promise<Buffer> {
  return readBoundedResponse(
    response,
    MAX_ASSET_BYTES,
    () => new FigmaImportError(
      'FIGMA_RENDER_TOO_LARGE',
      'Figma 렌더 자산이 10MB 제한을 초과했습니다.',
      413,
    ),
  );
}

async function readBoundedResponse(
  response: Response,
  maximumBytes: number,
  tooLarge: () => FigmaImportError,
): Promise<Buffer> {
  const declaredLength = response.headers.get('Content-Length');
  if (declaredLength !== null && Number(declaredLength) > maximumBytes) throw tooLarge();
  if (response.body === null) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel();
      throw tooLarge();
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
  const pageId = dependencies.service.preflightImport(input.expectedRevision, input.pageId);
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
    dependencies,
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
    dependencies,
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
  const renderBytes = await downloadFigmaRender(renderUrl, fetchImplementation, dependencies);
  assertImportActive(dependencies.signal);
  const stage = await dependencies.assetStore.stage(renderBytes, 'image/svg+xml');
  try {
    assertImportActive(dependencies.signal);
    const box = nodeMetadata.absoluteBoundingBox;
    const asset: AssetMetadata = {
      ...stage.metadata,
      width: finiteDimension(box?.width, 100),
      height: finiteDimension(box?.height, 100),
    };
    const lossWarnings = [
      'Figma 노드를 편집 가능한 LocalFrame 객체가 아닌 단일 렌더 자산으로 가져왔습니다.',
      ...stage.removals.map((removal) => removal.message),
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
    await dependencies.assetStore.read(asset.id);
    assertImportActive(dependencies.signal);
    const response = await dependencies.service.execute(
      createImportedAssetCommand({
        asset,
        document: dependencies.service.getDocumentAtRevision(input.expectedRevision),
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
      dependencies.signal,
    );
    await dependencies.assetStore.commitStage(stage);
    return { ...response, nodeId, asset, provenance, lossWarnings };
  } catch (error) {
    await dependencies.assetStore.rollbackStage(
      stage,
      () => dependencies.service.retainsAsset(stage.metadata.id),
    );
    throw error;
  }
}
