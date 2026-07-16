import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, posix, relative, resolve } from 'node:path';

import sharp from 'sharp';

import { resolveNode } from '../src/model/components.js';
import type { ProjectDocument, ResolvedNode } from '../src/model/types.js';
import type { AssetStore } from './assets.js';

export type ExportFormat = 'svg' | 'png' | 'jpg';

const MAX_EXPORT_BYTES = 50 * 1024 * 1024;

const mimeTypeByFormat: Record<ExportFormat, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
};

export class ExportError extends Error {
  constructor(
    readonly code: 'EXPORT_NOT_FOUND' | 'INVALID_EXPORT' | 'EXPORT_TOO_LARGE',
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

function absolutePosition(document: ProjectDocument, nodeId: string): { x: number; y: number } {
  const node = document.nodes[nodeId];
  if (node === undefined) throw new ExportError('INVALID_EXPORT', `Node ${nodeId} does not exist`);
  let x = node.x;
  let y = node.y;
  let parentId = node.parentId;
  const visited = new Set<string>();
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = document.nodes[parentId];
    if (parent === undefined) break;
    x += parent.x;
    y += parent.y;
    parentId = parent.parentId;
  }
  return { x, y };
}

function rootsFor(document: ProjectDocument, options: SerializeSvgOptions): ResolvedNode[] {
  const page = document.pages[options.pageId];
  if (page === undefined) throw new ExportError('INVALID_EXPORT', `Page ${options.pageId} does not exist`);
  const rootIds = options.nodeIds ?? page.rootIds;
  if (rootIds.length === 0) throw new ExportError('INVALID_EXPORT', '내보낼 노드가 없습니다.');
  return rootIds.map((nodeId) => {
    const resolved = resolveNode(document, nodeId);
    if (options.nodeIds !== undefined) {
      const position = absolutePosition(document, nodeId);
      resolved.x = position.x;
      resolved.y = position.y;
    }
    return resolved;
  });
}

export function serializeSvg(document: ProjectDocument, options: SerializeSvgOptions): string {
  const roots = rootsFor(document, options);
  const minX = Math.min(...roots.map((node) => node.x));
  const minY = Math.min(...roots.map((node) => node.y));
  const maxX = Math.max(...roots.map((node) => node.x + node.width));
  const maxY = Math.max(...roots.map((node) => node.y + node.height));
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const body = roots
    .map((node, index) => serializeNode(document, node, options.assetDataUrls ?? {}, `root-${index}`))
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNumber(width)}" height="${svgNumber(height)}" viewBox="${svgNumber(minX)} ${svgNumber(minY)} ${svgNumber(width)} ${svgNumber(height)}">${body}</svg>`;
}

function collectAssetIds(document: ProjectDocument, request: ExportRequest): Set<string> {
  const roots = rootsFor(document, request);
  const ids = new Set<string>();
  const visit = (node: ResolvedNode): void => {
    if (node.type === 'image' || node.type === 'svg') ids.add(node.assetId);
    node.children.forEach(visit);
  };
  roots.forEach(visit);
  return ids;
}

function assertInside(directory: string, candidate: string): void {
  const relativePath = relative(resolve(directory), resolve(candidate));
  if (relativePath.startsWith('..') || relativePath.includes(':') || resolve(candidate) === resolve(directory)) {
    throw new ExportError('INVALID_EXPORT', '내보내기 경로가 허용된 디렉터리를 벗어났습니다.');
  }
}

export class Exporter {
  readonly exportDirectory: string;

  constructor(
    readonly workspaceDirectory: string,
    private readonly assetStore: AssetStore,
  ) {
    this.exportDirectory = join(workspaceDirectory, 'exports');
  }

  async export(document: ProjectDocument, request: ExportRequest): Promise<ExportResult> {
    const assetDataUrls: Record<string, string> = {};
    for (const assetId of collectAssetIds(document, request)) {
      const stored = await this.assetStore.read(assetId);
      assetDataUrls[assetId] = `data:${stored.metadata.mimeType};base64,${stored.bytes.toString('base64')}`;
    }
    const svg = serializeSvg(document, { ...request, assetDataUrls });
    const svgBytes = Buffer.from(svg, 'utf8');
    let bytes: Buffer;
    if (request.format === 'svg') {
      bytes = svgBytes;
    } else if (request.format === 'png') {
      bytes = await sharp(svgBytes, { density: 144 }).png().toBuffer();
    } else {
      bytes = await sharp(svgBytes, { density: 144 }).jpeg({ quality: 90 }).toBuffer();
    }
    if (bytes.length > MAX_EXPORT_BYTES) {
      throw new ExportError('EXPORT_TOO_LARGE', '내보내기 결과가 50MB 제한을 초과했습니다.', 413);
    }
    const id = createHash('sha256')
      .update(request.format)
      .update(bytes)
      .digest('hex')
      .slice(0, 32);
    const fileName = `${id}.${request.format}`;
    const path = join(this.exportDirectory, fileName);
    assertInside(this.exportDirectory, path);
    await mkdir(this.exportDirectory, { recursive: true });
    try {
      await writeFile(path, bytes, { flag: 'wx' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    return {
      id,
      format: request.format,
      mimeType: mimeTypeByFormat[request.format],
      size: bytes.length,
      relativePath: posix.join('exports', fileName),
      url: `/api/exports/${id}`,
      lossWarnings: [],
    };
  }

  async read(id: string): Promise<StoredExport> {
    if (!/^[a-f0-9]{32}$/.test(id)) {
      throw new ExportError('EXPORT_NOT_FOUND', '내보내기 결과를 찾을 수 없습니다.', 404);
    }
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
        return {
          metadata: {
            id,
            format,
            mimeType: mimeTypeByFormat[format],
            size: bytes.length,
            relativePath: posix.join('exports', fileName),
            url: `/api/exports/${id}`,
            lossWarnings: [],
          },
          bytes,
        };
      } catch (error) {
        if (error instanceof ExportError) throw error;
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
    throw new ExportError('EXPORT_NOT_FOUND', '내보내기 결과를 찾을 수 없습니다.', 404);
  }
}
