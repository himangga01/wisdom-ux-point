import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join, posix, relative, resolve } from 'node:path';

import sharp from 'sharp';

import { resolveNode } from '../src/model/components.js';
import type { ProjectDocument, ResolvedNode } from '../src/model/types.js';
import type { AssetStore } from './assets.js';
import { writeFileAtomically } from './atomicFile.js';

export type ExportFormat = 'svg' | 'png' | 'jpg';

const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
const MAX_EMBEDDED_ASSET_BYTES = 40 * 1024 * 1024;
const MAX_EXPORT_DIMENSION = 8192;
const MAX_EXPORT_PIXELS = 32 * 1024 * 1024;
const MAX_RESOLVED_NODES = 1000;

const mimeTypeByFormat: Record<ExportFormat, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
};

function exportId(format: ExportFormat, bytes: Buffer): string {
  return createHash('sha256').update(format).update(bytes).digest('hex').slice(0, 32);
}

export class ExportError extends Error {
  constructor(
    readonly code:
      | 'EXPORT_NOT_FOUND'
      | 'INVALID_EXPORT'
      | 'EXPORT_TOO_LARGE'
      | 'EXPORT_LIMIT_EXCEEDED'
      | 'EXPORT_ABORTED',
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'ExportError';
  }
}

export interface SerializeSvgOptions {
  pageId: string;
  nodeIds?: string[];
  assetDataUrls?: Record<string, string>;
}

export interface ExportRequest {
  pageId: string;
  nodeIds?: string[];
  format: ExportFormat;
}

export interface ExportResult {
  id: string;
  format: ExportFormat;
  mimeType: string;
  size: number;
  relativePath: string;
  url: string;
  lossWarnings: string[];
}

export interface StoredExport {
  metadata: ExportResult;
  bytes: Buffer;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function svgNumber(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function safePaint(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    /url\s*\(|javascript:|https?:|data:/i.test(trimmed) ||
    /[<>"']/u.test(trimmed)
  ) {
    return 'none';
  }
  return trimmed;
}

function safeDomId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '-');
}

function nodeTransform(node: ResolvedNode): string {
  const translated = `translate(${svgNumber(node.x)} ${svgNumber(node.y)})`;
  return node.rotation === 0
    ? translated
    : `${translated} rotate(${svgNumber(node.rotation)} ${svgNumber(node.width / 2)} ${svgNumber(node.height / 2)})`;
}

function commonPaint(node: ResolvedNode): string {
  return `fill="${escapeXml(safePaint(node.fill))}" stroke="${escapeXml(safePaint(node.stroke))}" stroke-width="${svgNumber(node.strokeWidth)}"`;
}

function shapeFor(node: ResolvedNode, assetDataUrls: Record<string, string>): string {
  switch (node.type) {
    case 'frame':
    case 'component':
    case 'instance':
    case 'rect':
      return `<rect width="${svgNumber(node.width)}" height="${svgNumber(node.height)}" rx="${svgNumber(Math.min(node.cornerRadius, node.width / 2, node.height / 2))}" ${commonPaint(node)}/>`;
    case 'ellipse':
      return `<ellipse cx="${svgNumber(node.width / 2)}" cy="${svgNumber(node.height / 2)}" rx="${svgNumber(node.width / 2)}" ry="${svgNumber(node.height / 2)}" ${commonPaint(node)}/>`;
    case 'text': {
      const x = node.textAlign === 'left' ? 0 : node.textAlign === 'center' ? node.width / 2 : node.width;
      const anchor = node.textAlign === 'left' ? 'start' : node.textAlign === 'center' ? 'middle' : 'end';
      const lines = node.text.split('\n').map((line, index) =>
        `<tspan x="${svgNumber(x)}" dy="${index === 0 ? '0' : svgNumber(node.lineHeight)}">${escapeXml(line === '' ? '\u00a0' : line)}</tspan>`,
      ).join('');
      return `<text x="${svgNumber(x)}" y="0" fill="${escapeXml(safePaint(node.fill))}" stroke="${escapeXml(safePaint(node.stroke))}" stroke-width="${svgNumber(node.strokeWidth)}" dominant-baseline="text-before-edge" text-anchor="${anchor}" font-family="${escapeXml(node.fontFamily)}" font-size="${svgNumber(node.fontSize)}" font-weight="${svgNumber(node.fontWeight)}">${lines}</text>`;
    }
    case 'image': {
      const href = assetDataUrls[node.assetId] ?? '';
      const preserve = node.fit === 'fill' ? 'none' : node.fit === 'fit' ? 'xMidYMid meet' : 'xMidYMid slice';
      return `<image href="${escapeXml(href)}" width="${svgNumber(node.width)}" height="${svgNumber(node.height)}" preserveAspectRatio="${preserve}"/>`;
    }
    case 'svg': {
      const href = assetDataUrls[node.assetId] ?? '';
      return `<image href="${escapeXml(href)}" width="${svgNumber(node.width)}" height="${svgNumber(node.height)}" preserveAspectRatio="xMidYMid meet"/>`;
    }
  }
}

function serializeNode(
  document: ProjectDocument,
  node: ResolvedNode,
  assetDataUrls: Record<string, string>,
  renderPath: string,
): string {
  if (!node.visible) return '';
  const master = node.type === 'instance' ? document.nodes[node.componentId] : undefined;
  const clipped =
    ((node.type === 'frame' || node.type === 'component') && node.clipContent === true) ||
    (node.type === 'instance' && master?.type === 'component' && master.clipContent === true);
  const clipId = `export-clip-${safeDomId(renderPath)}-${safeDomId(node.id)}`;
  const children = node.children
    .map((child, index) => serializeNode(document, child, assetDataUrls, `${renderPath}-${index}`))
    .join('');
  const clippedChildren = clipped
    ? `<defs><clipPath id="${clipId}"><rect width="${svgNumber(node.width)}" height="${svgNumber(node.height)}" rx="${svgNumber(Math.min(node.cornerRadius, node.width / 2, node.height / 2))}"/></clipPath></defs><g clip-path="url(#${clipId})">${children}</g>`
    : children;
  return `<g data-node-id="${escapeXml(node.id)}" transform="${nodeTransform(node)}" opacity="${svgNumber(node.opacity)}">${shapeFor(node, assetDataUrls)}${clippedChildren}</g>`;
}

interface Matrix { a: number; b: number; c: number; d: number; e: number; f: number }
interface Bounds { minX: number; minY: number; maxX: number; maxY: number }
interface PreparedRoot { node: ResolvedNode; ancestorMatrix: Matrix }

const identityMatrix: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function multiply(left: Matrix, right: Matrix): Matrix {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f,
  };
}

function localMatrix(node: Pick<ResolvedNode, 'x' | 'y' | 'width' | 'height' | 'rotation'>): Matrix {
  const radians = node.rotation * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const cx = node.width / 2;
  const cy = node.height / 2;
  return {
    a: cosine,
    b: sine,
    c: -sine,
    d: cosine,
    e: node.x + cx - cosine * cx + sine * cy,
    f: node.y + cy - sine * cx - cosine * cy,
  };
}

function matrixAttribute(matrix: Matrix): string {
  return `matrix(${svgNumber(matrix.a)} ${svgNumber(matrix.b)} ${svgNumber(matrix.c)} ${svgNumber(matrix.d)} ${svgNumber(matrix.e)} ${svgNumber(matrix.f)})`;
}

function transformPoint(matrix: Matrix, x: number, y: number): { x: number; y: number } {
  return { x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f };
}

function transformBounds(matrix: Matrix, bounds: Bounds): Bounds {
  const points = [
    transformPoint(matrix, bounds.minX, bounds.minY),
    transformPoint(matrix, bounds.maxX, bounds.minY),
    transformPoint(matrix, bounds.maxX, bounds.maxY),
    transformPoint(matrix, bounds.minX, bounds.maxY),
  ];
  return {
    minX: Math.min(...points.map((point) => point.x)),
    minY: Math.min(...points.map((point) => point.y)),
    maxX: Math.max(...points.map((point) => point.x)),
    maxY: Math.max(...points.map((point) => point.y)),
  };
}

function unionBounds(left: Bounds, right: Bounds): Bounds {
  return {
    minX: Math.min(left.minX, right.minX), minY: Math.min(left.minY, right.minY),
    maxX: Math.max(left.maxX, right.maxX), maxY: Math.max(left.maxY, right.maxY),
  };
}

function intersectBounds(left: Bounds, right: Bounds): Bounds | null {
  const result = {
    minX: Math.max(left.minX, right.minX), minY: Math.max(left.minY, right.minY),
    maxX: Math.min(left.maxX, right.maxX), maxY: Math.min(left.maxY, right.maxY),
  };
  return result.maxX >= result.minX && result.maxY >= result.minY ? result : null;
}

function isClipped(document: ProjectDocument, node: ResolvedNode): boolean {
  const master = node.type === 'instance' ? document.nodes[node.componentId] : undefined;
  return ((node.type === 'frame' || node.type === 'component') && node.clipContent === true) ||
    (node.type === 'instance' && master?.type === 'component' && master.clipContent === true);
}

function visualBounds(document: ProjectDocument, node: ResolvedNode, parentMatrix: Matrix): Bounds | null {
  if (!node.visible || node.opacity <= 0) return null;
  const world = multiply(parentMatrix, localMatrix(node));
  const safeFill = safePaint(node.fill);
  const safeStroke = safePaint(node.stroke);
  const fillVisible = !['none', 'transparent'].includes(safeFill.toLowerCase());
  const strokeVisible = !['none', 'transparent'].includes(safeStroke.toLowerCase()) && node.strokeWidth > 0;
  const shapeVisible = node.type === 'image' || node.type === 'svg' || fillVisible || strokeVisible;
  const stroke = strokeVisible ? node.strokeWidth / 2 : 0;
  const localShape = { minX: -stroke, minY: -stroke, maxX: node.width + stroke, maxY: node.height + stroke };
  let result: Bounds | null = shapeVisible ? transformBounds(world, localShape) : null;
  let childBounds: Bounds | null = null;
  const clippedNode = isClipped(document, node);
  for (const child of node.children) {
    const bounds = visualBounds(document, child, clippedNode ? identityMatrix : world);
    if (bounds !== null) childBounds = childBounds === null ? bounds : unionBounds(childBounds, bounds);
  }
  if (childBounds !== null) {
    if (clippedNode) {
      const clipped = intersectBounds(
        childBounds,
        { minX: 0, minY: 0, maxX: node.width, maxY: node.height },
      );
      if (clipped !== null) {
        const transformed = transformBounds(world, clipped);
        result = result === null ? transformed : unionBounds(result, transformed);
      }
    } else {
      result = result === null ? childBounds : unionBounds(result, childBounds);
    }
  }
  return result;
}

function reachableNodeIds(document: ProjectDocument, pageId: string): Set<string> {
  const page = document.pages[pageId];
  if (page === undefined) {
    throw new ExportError('INVALID_EXPORT', '내보낼 페이지를 찾을 수 없습니다. 페이지를 다시 선택하세요.');
  }
  const reachable = new Set<string>();
  const pending = [...page.rootIds];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || reachable.has(id)) continue;
    reachable.add(id);
    const node = document.nodes[id];
    if (node !== undefined) pending.push(...node.children);
  }
  return reachable;
}

function ancestorMatrix(document: ProjectDocument, nodeId: string): Matrix {
  const parents = [];
  let parentId = document.nodes[nodeId]?.parentId ?? null;
  while (parentId !== null) {
    const parent = document.nodes[parentId];
    if (parent === undefined) break;
    parents.unshift(parent);
    parentId = parent.parentId;
  }
  return parents.reduce((matrix, parent) => multiply(matrix, localMatrix(parent)), identityMatrix);
}

function preparedRoots(document: ProjectDocument, options: SerializeSvgOptions): PreparedRoot[] {
  const page = document.pages[options.pageId];
  if (page === undefined) {
    throw new ExportError('INVALID_EXPORT', '내보낼 페이지를 찾을 수 없습니다. 페이지를 다시 선택하세요.');
  }
  const reachable = reachableNodeIds(document, options.pageId);
  let rootIds = options.nodeIds === undefined ? [...page.rootIds] : [...new Set(options.nodeIds)];
  if (rootIds.some((nodeId) => !reachable.has(nodeId))) {
    throw new ExportError('INVALID_EXPORT', '선택한 노드가 내보낼 페이지에 속하지 않습니다.');
  }
  if (options.nodeIds !== undefined) {
    const selected = new Set(rootIds);
    rootIds = rootIds.filter((nodeId) => {
      let parentId = document.nodes[nodeId]?.parentId ?? null;
      while (parentId !== null) {
        if (selected.has(parentId)) return false;
        parentId = document.nodes[parentId]?.parentId ?? null;
      }
      return true;
    });
  }
  if (rootIds.length === 0) throw new ExportError('INVALID_EXPORT', '내보낼 노드가 없습니다.');
  let count = 0;
  const countResolvedNodes = (nodeId: string, activeComponents: Set<string>): void => {
    const node = document.nodes[nodeId];
    if (node === undefined) {
      throw new ExportError('INVALID_EXPORT', '내보낼 노드를 찾을 수 없습니다. 선택을 다시 확인하세요.');
    }
    count += 1;
    if (count > MAX_RESOLVED_NODES) {
      throw new ExportError('EXPORT_LIMIT_EXCEEDED', '내보낼 resolved node가 1,000개를 초과했습니다.', 413);
    }
    if (node.type !== 'instance') {
      node.children.forEach((childId) => countResolvedNodes(childId, activeComponents));
      return;
    }
    const component = document.nodes[node.componentId];
    if (component?.type !== 'component' || activeComponents.has(component.id)) {
      throw new ExportError('INVALID_EXPORT', '컴포넌트를 해석할 수 없습니다. 인스턴스 연결을 확인하세요.');
    }
    const nextActive = new Set(activeComponents).add(component.id);
    component.children.forEach((childId) => countResolvedNodes(childId, nextActive));
  };
  rootIds.forEach((nodeId) => countResolvedNodes(nodeId, new Set()));
  const roots = rootIds.map((nodeId) => ({
    node: resolveNode(document, nodeId),
    ancestorMatrix: options.nodeIds === undefined ? identityMatrix : ancestorMatrix(document, nodeId),
  }));
  return roots;
}

export function serializeSvg(document: ProjectDocument, options: SerializeSvgOptions): string {
  const roots = preparedRoots(document, options);
  const rootBounds = roots.map((root) => visualBounds(document, root.node, root.ancestorMatrix))
    .filter((bounds): bounds is Bounds => bounds !== null);
  if (rootBounds.length === 0) throw new ExportError('INVALID_EXPORT', '표시 가능한 노드가 없습니다.');
  const bounds = rootBounds.reduce(unionBounds);
  const width = Math.max(1, bounds.maxX - bounds.minX);
  const height = Math.max(1, bounds.maxY - bounds.minY);
  if (width > MAX_EXPORT_DIMENSION || height > MAX_EXPORT_DIMENSION || width * height > MAX_EXPORT_PIXELS) {
    throw new ExportError('EXPORT_LIMIT_EXCEEDED', '내보내기 크기 또는 픽셀 수가 안전 제한을 초과했습니다.', 413);
  }
  const body = roots
    .map((root, index) => {
      const serialized = serializeNode(document, root.node, options.assetDataUrls ?? {}, `root-${index}`);
      return root.ancestorMatrix === identityMatrix
        ? serialized
        : `<g transform="${matrixAttribute(root.ancestorMatrix)}">${serialized}</g>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNumber(width)}" height="${svgNumber(height)}" viewBox="${svgNumber(bounds.minX)} ${svgNumber(bounds.minY)} ${svgNumber(width)} ${svgNumber(height)}">${body}</svg>`;
}

function collectAssetReferences(document: ProjectDocument, request: ExportRequest): Map<string, number> {
  const roots = preparedRoots(document, request);
  const references = new Map<string, number>();
  const visit = (node: ResolvedNode): void => {
    if (!node.visible) return;
    if (node.type === 'image' || node.type === 'svg') {
      references.set(node.assetId, (references.get(node.assetId) ?? 0) + 1);
    }
    node.children.forEach(visit);
  };
  roots.forEach((root) => visit(root.node));
  return references;
}

function lossWarningsFor(format: ExportFormat, unsafePaint = false): string[] {
  const warnings = unsafePaint
    ? ['안전하지 않은 fill/stroke paint를 none으로 대체했습니다.']
    : [];
  if (format === 'svg') return warnings;
  warnings.push('벡터와 텍스트가 래스터 이미지로 변환되었습니다.');
  if (format === 'jpg') warnings.push('JPG의 투명 영역은 흰색 배경으로 합성되었습니다.');
  return warnings;
}

function containsUnsafePaint(document: ProjectDocument, request: ExportRequest): boolean {
  const roots = preparedRoots(document, request);
  const visit = (node: ResolvedNode): boolean => {
    if (!node.visible) return false;
    if (safePaint(node.fill) !== node.fill.trim() || safePaint(node.stroke) !== node.stroke.trim()) {
      return true;
    }
    return node.children.some(visit);
  };
  return roots.some((root) => visit(root.node));
}

function assertInside(directory: string, candidate: string): void {
  const relativePath = relative(resolve(directory), resolve(candidate));
  if (relativePath.startsWith('..') || relativePath.includes(':') || resolve(candidate) === resolve(directory)) {
    throw new ExportError('INVALID_EXPORT', '내보내기 경로가 허용된 디렉터리를 벗어났습니다.');
  }
}

function exportAborted(): ExportError {
  return new ExportError('EXPORT_ABORTED', '내보내기 요청이 취소되었습니다.', 499);
}

function assertExportActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw exportAborted();
}

function waitForExportOperation<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return operation;
  if (signal.aborted) return Promise.reject(exportAborted());
  return new Promise<T>((resolveOperation, rejectOperation) => {
    const abort = (): void => rejectOperation(exportAborted());
    signal.addEventListener('abort', abort, { once: true });
    void operation.then(resolveOperation, rejectOperation).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

export class Exporter {
  readonly exportDirectory: string;

  constructor(
    readonly workspaceDirectory: string,
    private readonly assetStore: AssetStore,
    private readonly atomicWriter: (path: string, bytes: Uint8Array) => Promise<void> = writeFileAtomically,
  ) {
    this.exportDirectory = join(workspaceDirectory, 'exports');
  }

  async export(
    document: ProjectDocument,
    request: ExportRequest,
    signal?: AbortSignal,
  ): Promise<ExportResult> {
    assertExportActive(signal);
    const assetDataUrls: Record<string, string> = {};
    const assetReferences = collectAssetReferences(document, request);
    const preflightEmbeddedBytes = [...assetReferences].reduce((sum, [assetId, references]) => {
      const metadata = document.assets[assetId];
      if (metadata === undefined) {
        throw new ExportError('INVALID_EXPORT', 'The exported document references a missing asset.');
      }
      return sum + Math.ceil(metadata.size / 3) * 4 * references;
    }, 0);
    if (preflightEmbeddedBytes > MAX_EMBEDDED_ASSET_BYTES) {
      throw new ExportError('EXPORT_LIMIT_EXCEEDED', 'Embedded asset data exceeds the 40 MB limit.', 413);
    }
    const releaseAssets = await this.assetStore.leaseAssets(assetReferences.keys());
    try {
      assertExportActive(signal);
      const estimatedEmbeddedBytes = [...assetReferences].reduce((sum, [assetId, references]) => {
        const metadata = document.assets[assetId];
        if (metadata === undefined) {
          throw new ExportError('INVALID_EXPORT', '내보낼 자산을 찾을 수 없습니다. 자산을 다시 가져오세요.');
        }
        return sum + Math.ceil(metadata.size / 3) * 4 * references;
      }, 0);
      if (estimatedEmbeddedBytes > MAX_EMBEDDED_ASSET_BYTES) {
        throw new ExportError('EXPORT_LIMIT_EXCEEDED', '포함할 asset data가 40MB 제한을 초과했습니다.', 413);
      }
      let embeddedBytes = 0;
      for (const [assetId, references] of assetReferences) {
        const stored = await waitForExportOperation(this.assetStore.read(assetId), signal);
        const encoded = stored.bytes.toString('base64');
        embeddedBytes += Buffer.byteLength(encoded) * references;
        if (embeddedBytes > MAX_EMBEDDED_ASSET_BYTES) {
          throw new ExportError('EXPORT_LIMIT_EXCEEDED', '포함된 asset data가 40MB 제한을 초과했습니다.', 413);
        }
        assetDataUrls[assetId] = `data:${stored.metadata.mimeType};base64,${encoded}`;
      }
    } finally {
      await releaseAssets();
    }
    assertExportActive(signal);
    const svg = serializeSvg(document, { ...request, assetDataUrls });
    const svgBytes = Buffer.from(svg, 'utf8');
    if (svgBytes.length > MAX_EXPORT_BYTES) {
      throw new ExportError('EXPORT_TOO_LARGE', 'SVG 직렬화 결과가 50MB 제한을 초과했습니다.', 413);
    }
    let bytes: Buffer;
    try {
      if (request.format === 'svg') {
        bytes = svgBytes;
      } else if (request.format === 'png') {
        bytes = await sharp(svgBytes, { density: 72, limitInputPixels: MAX_EXPORT_PIXELS }).png().toBuffer();
      } else {
        bytes = await sharp(svgBytes, { density: 72, limitInputPixels: MAX_EXPORT_PIXELS })
          .flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
      }
    } catch {
      throw new ExportError('INVALID_EXPORT', '래스터 내보내기를 안전하게 처리하지 못했습니다.');
    }
    if (bytes.length > MAX_EXPORT_BYTES) {
      throw new ExportError('EXPORT_TOO_LARGE', '내보내기 결과가 50MB 제한을 초과했습니다.', 413);
    }
    const id = exportId(request.format, bytes);
    const fileName = `${id}.${request.format}`;
    const path = join(this.exportDirectory, fileName);
    assertInside(this.exportDirectory, path);
    await this.assetStore.storage.runExclusive(async () => {
      await mkdir(this.exportDirectory, { recursive: true });
      try {
        const existingFile = await stat(path);
        if (!existingFile.isFile() || existingFile.size > MAX_EXPORT_BYTES) {
          throw new ExportError('INVALID_EXPORT', '기존 내보내기 경로가 올바르지 않습니다.');
        }
        const existing = await readFile(path);
        if (existing.length > MAX_EXPORT_BYTES || exportId(request.format, existing) !== id) {
          throw new ExportError('INVALID_EXPORT', '기존 내보내기 결과가 손상되었습니다.');
        }
        await this.assetStore.storage.touchExport(path);
        return;
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      await this.assetStore.storage.ensureExportCapacity(bytes.length, true, fileName);
      try {
        await this.atomicWriter(path, bytes);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        const racedFile = await stat(path);
        if (!racedFile.isFile() || racedFile.size > MAX_EXPORT_BYTES) {
          throw new ExportError('INVALID_EXPORT', '기존 내보내기 경로가 올바르지 않습니다.');
        }
        const raced = await readFile(path);
        if (raced.length > MAX_EXPORT_BYTES || exportId(request.format, raced) !== id) {
          throw new ExportError('INVALID_EXPORT', '기존 내보내기 결과가 손상되었습니다.');
        }
      }
    });
    return {
      id,
      format: request.format,
      mimeType: mimeTypeByFormat[request.format],
      size: bytes.length,
      relativePath: posix.join('exports', fileName),
      url: `/api/exports/${id}`,
      lossWarnings: lossWarningsFor(request.format, containsUnsafePaint(document, request)),
    };
  }

  async read(id: string): Promise<StoredExport> {
    if (!/^[a-f0-9]{32}$/.test(id)) {
      throw new ExportError('EXPORT_NOT_FOUND', '내보내기 결과를 찾을 수 없습니다.', 404);
    }
    return this.assetStore.storage.runExclusive(async () => {
      for (const format of ['svg', 'png', 'jpg'] as const) {
        const fileName = `${id}.${format}`;
        const path = join(this.exportDirectory, fileName);
        assertInside(this.exportDirectory, path);
        try {
          const file = await stat(path);
          if (!file.isFile() || file.size > MAX_EXPORT_BYTES) {
            throw new ExportError('INVALID_EXPORT', '저장된 내보내기 결과가 올바르지 않습니다.');
          }
          const bytes = await readFile(path);
          if (bytes.length > MAX_EXPORT_BYTES || exportId(format, bytes) !== id) {
            throw new ExportError('INVALID_EXPORT', '저장된 내보내기 결과가 손상되었습니다.');
          }
          await this.assetStore.storage.touchExport(path);
          return {
            metadata: {
              id,
              format,
              mimeType: mimeTypeByFormat[format],
              size: bytes.length,
              relativePath: posix.join('exports', fileName),
              url: `/api/exports/${id}`,
              lossWarnings: lossWarningsFor(format),
            },
            bytes,
          };
        } catch (error) {
          if (error instanceof ExportError) throw error;
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
      }
      throw new ExportError('EXPORT_NOT_FOUND', '내보내기 결과를 찾을 수 없습니다.', 404);
    });
  }
}
