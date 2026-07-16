import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';

import sanitizeHtml from 'sanitize-html';

import type { AssetMetadata } from '../src/model/types.js';

export const MAX_ASSET_BYTES = 10 * 1024 * 1024;

type SupportedMimeType = AssetMetadata['mimeType'];

const extensionByMimeType: Record<SupportedMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
};

const mimeTypeByExtension = new Map(
  Object.entries(extensionByMimeType).map(([mimeType, extension]) => [
    extension,
    mimeType as SupportedMimeType,
  ]),
);

export type AssetErrorCode =
  | 'UNSUPPORTED_ASSET'
  | 'ASSET_TOO_LARGE'
  | 'ASSET_MIME_MISMATCH'
  | 'INVALID_ASSET'
  | 'ASSET_NOT_FOUND';

export class AssetError extends Error {
  constructor(
    readonly code: AssetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AssetError';
  }
}

export interface StoredAsset {
  metadata: AssetMetadata;
  bytes: Buffer;
}

export interface StagedAsset {
  metadata: AssetMetadata;
  created: boolean;
  removals: SvgRemoval[];
}

export type SvgRemovalCode =
  | 'script'
  | 'style'
  | 'foreign-object'
  | 'event-handler'
  | 'remote-reference'
  | 'unsafe-css'
  | 'unsupported-element';

export interface SvgRemoval {
  code: SvgRemovalCode;
  message: string;
  count: number;
}

export interface SvgSanitizationResult {
  svg: string;
  removals: SvgRemoval[];
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPng(bytes: Buffer): boolean {
  return (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  );
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isWebp(bytes: Buffer): boolean {
  return (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  );
}

function looksLikeSvg(bytes: Buffer): boolean {
  const beginning = bytes.toString('utf8', 0, Math.min(bytes.length, 1024)).trimStart();
  return /^(?:<\?xml[^>]*>\s*)?<svg(?:\s|>)/i.test(beginning);
}

function sniffMimeType(bytes: Buffer): SupportedMimeType | null {
  if (isPng(bytes)) return 'image/png';
  if (isJpeg(bytes)) return 'image/jpeg';
  if (isWebp(bytes)) return 'image/webp';
  if (looksLikeSvg(bytes)) return 'image/svg+xml';
  return null;
}

const svgTags = [
  'svg',
  'g',
  'defs',
  'title',
  'desc',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'linearGradient',
  'radialGradient',
  'stop',
  'clipPath',
  'mask',
  'pattern',
  'image',
  'use',
];

const svgAttributes = [
  'xmlns',
  'viewBox',
  'width',
  'height',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'points',
  'transform',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-opacity',
  'stroke-dasharray',
  'opacity',
  'clip-path',
  'mask',
  'id',
  'class',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'patternUnits',
  'font-family',
  'font-size',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
  'preserveAspectRatio',
  'href',
  'xlink:href',
  'xmlns:xlink',
];

function safeSvgReference(value: string): string | null {
  const trimmed = value.trim();
  if (/^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(trimmed)) return trimmed;
  if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed.replace(/\s+/g, '');
  }
  return null;
}

function canonicalizeCssValue(value: string): string | null {
  const withoutComments = value.replace(/\/\*[\s\S]*?\*\//g, '');
  const canonical = withoutComments.replace(
    /\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\([^\r\n\f0-9a-fA-F])/g,
    (_match, hexEscape: string | undefined, characterEscape: string | undefined) => {
      if (hexEscape !== undefined) {
        const codePoint = Number.parseInt(hexEscape, 16);
        if (codePoint === 0 || codePoint > 0x10ffff) return '\uFFFD';
        return String.fromCodePoint(codePoint);
      }
      return characterEscape ?? '';
    },
  ).trim();
  const lower = canonical.toLowerCase();

  if (
    /[\u0000-\u001f\u007f]/.test(canonical) ||
    lower.includes('@import') ||
    lower.includes('javascript:') ||
    lower.includes('http:') ||
    lower.includes('https:') ||
    lower.includes('//')
  ) {
    return null;
  }

  if (/url\s*\(/i.test(canonical)) {
    return /^url\(#[A-Za-z_][A-Za-z0-9_.:-]*\)$/.test(canonical) ? canonical : null;
  }
  return canonical;
}

const removalMessages: Record<SvgRemovalCode, string> = {
  script: 'SVG script 요소를 제거했습니다.',
  style: 'SVG style 요소를 제거했습니다.',
  'foreign-object': 'SVG foreignObject 요소를 제거했습니다.',
  'event-handler': 'SVG 이벤트 핸들러를 제거했습니다.',
  'remote-reference': 'SVG 외부 또는 실행 가능 참조를 제거했습니다.',
  'unsafe-css': 'SVG의 안전하지 않은 CSS 값을 제거했습니다.',
  'unsupported-element': '지원하지 않는 SVG 요소를 제거했습니다.',
};

export function sanitizeSvgDetailed(source: string): SvgSanitizationResult {
  const removalCounts = new Map<SvgRemovalCode, number>();
  const record = (code: SvgRemovalCode): void => {
    removalCounts.set(code, (removalCounts.get(code) ?? 0) + 1);
  };
  const allowedLowerTags = new Set(svgTags.map((tag) => tag.toLowerCase()));
  for (const match of source.matchAll(/<\/?([A-Za-z][A-Za-z0-9:.-]*)\b/g)) {
    const tag = match[1]?.toLowerCase();
    if (tag !== undefined && !allowedLowerTags.has(tag) && !['script', 'style', 'foreignobject'].includes(tag)) {
      record('unsupported-element');
    }
  }
  const stripTag = (input: string, expression: RegExp, code: SvgRemovalCode): string =>
    input.replace(expression, () => {
      record(code);
      return '';
    });
  let prepared = stripTag(
    source,
    /<script\b(?:[^>]*?\/\s*>|[^>]*>[\s\S]*?(?:<\/script\s*>|$))/gi,
    'script',
  );
  prepared = stripTag(
    prepared,
    /<style\b(?:[^>]*?\/\s*>|[^>]*>[\s\S]*?(?:<\/style\s*>|$))/gi,
    'style',
  );
  prepared = stripTag(
    prepared,
    /<foreignObject\b(?:[^>]*?\/\s*>|[^>]*>[\s\S]*?(?:<\/foreignObject\s*>|$))/gi,
    'foreign-object',
  );
  const clean = sanitizeHtml(
    prepared,
    {
    allowedTags: svgTags,
    allowedAttributes: { '*': svgAttributes },
    allowedSchemesByTag: { image: ['data'] },
    disallowedTagsMode: 'discard',
    parser: {
      lowerCaseAttributeNames: false,
      lowerCaseTags: false,
    },
    transformTags: {
      '*': (tagName, attributes) => {
        const safeAttributes: Record<string, string> = {};
        for (const [name, value] of Object.entries(attributes)) {
          const lowerName = name.toLowerCase();
          if (lowerName === 'xmlns' && value === 'http://www.w3.org/2000/svg') {
            safeAttributes[name] = value;
            continue;
          }
          if (lowerName.startsWith('on') || lowerName === 'style') {
            record(lowerName.startsWith('on') ? 'event-handler' : 'unsafe-css');
            continue;
          }
          if (lowerName === 'href' || lowerName === 'xlink:href') {
            const safeReference = safeSvgReference(value);
            if (safeReference !== null) safeAttributes[name] = safeReference;
            else record('remote-reference');
            continue;
          }
          const canonicalValue = canonicalizeCssValue(value);
          if (canonicalValue === null) {
            record(/https?:|javascript:|@import|url\s*\(/i.test(value) ? 'remote-reference' : 'unsafe-css');
            continue;
          }
          safeAttributes[name] = canonicalValue;
        }
        return { tagName, attribs: safeAttributes };
      },
    },
    exclusiveFilter: (frame) =>
      (frame.tag === 'image' || frame.tag === 'use') &&
      frame.attribs.href === undefined &&
      frame.attribs['xlink:href'] === undefined,
    },
  ).trim();

  if (!/^<svg(?:\s|>)/i.test(clean)) {
    throw new AssetError('INVALID_ASSET', 'SVG content does not contain a safe root element');
  }
  return {
    svg: clean,
    removals: [...removalCounts.entries()].map(([code, count]) => ({
      code,
      count,
      message: removalMessages[code],
    })),
  };
}

export function sanitizeSvg(source: string): string {
  return sanitizeSvgDetailed(source).svg;
}

function sanitizeSvgBytes(bytes: Buffer): { bytes: Buffer; removals: SvgRemoval[] } {
  const detailed = sanitizeSvgDetailed(bytes.toString('utf8'));
  return { bytes: Buffer.from(detailed.svg, 'utf8'), removals: detailed.removals };
}

function assertSupportedMimeType(mimeType: string): asserts mimeType is SupportedMimeType {
  if (!(mimeType in extensionByMimeType)) {
    throw new AssetError('UNSUPPORTED_ASSET', `Asset MIME ${mimeType} is not supported`);
  }
}

export class AssetStore {
  readonly assetDirectory: string;

  constructor(readonly workspaceDirectory: string) {
    this.assetDirectory = join(workspaceDirectory, 'assets');
  }

  async put(inputBytes: Uint8Array, mimeType: string): Promise<AssetMetadata> {
    return (await this.stage(inputBytes, mimeType)).metadata;
  }

  async stage(inputBytes: Uint8Array, mimeType: string): Promise<StagedAsset> {
    if (inputBytes.byteLength > MAX_ASSET_BYTES) {
      throw new AssetError('ASSET_TOO_LARGE', 'Assets cannot exceed 10 MB');
    }
    const bytes = Buffer.from(inputBytes);
    assertSupportedMimeType(mimeType);

    const sniffedMimeType = sniffMimeType(bytes);
    if (sniffedMimeType === null) {
      throw new AssetError('INVALID_ASSET', 'Asset bytes do not match a supported image format');
    }
    if (sniffedMimeType !== mimeType) {
      throw new AssetError(
        'ASSET_MIME_MISMATCH',
        `Declared MIME ${mimeType} does not match ${sniffedMimeType}`,
      );
    }

    const sanitized = mimeType === 'image/svg+xml'
      ? sanitizeSvgBytes(bytes)
      : { bytes, removals: [] as SvgRemoval[] };
    const storedBytes = sanitized.bytes;
    if (storedBytes.byteLength > MAX_ASSET_BYTES) {
      throw new AssetError('ASSET_TOO_LARGE', 'Sanitized assets cannot exceed 10 MB');
    }
    const id = sha256(storedBytes);
    const extension = extensionByMimeType[mimeType];
    const fileName = `${id}.${extension}`;
    await mkdir(this.assetDirectory, { recursive: true });
    let created = false;
    try {
      await writeFile(join(this.assetDirectory, fileName), storedBytes, { flag: 'wx' });
      created = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }

    return {
      created,
      removals: sanitized.removals,
      metadata: {
        id,
        mimeType,
        size: storedBytes.length,
        relativePath: posix.join('assets', fileName),
      },
    };
  }

  async rollbackStage(stage: StagedAsset, isReferenced: () => boolean): Promise<boolean> {
    if (!stage.created || isReferenced()) return false;
    const extension = extensionByMimeType[stage.metadata.mimeType];
    const expectedPath = posix.join('assets', `${stage.metadata.id}.${extension}`);
    if (stage.metadata.relativePath !== expectedPath || !/^[a-f0-9]{64}$/.test(stage.metadata.id)) {
      throw new AssetError('INVALID_ASSET', 'Staged asset metadata is invalid');
    }
    try {
      await unlink(join(this.assetDirectory, `${stage.metadata.id}.${extension}`));
      return true;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  async read(id: string): Promise<StoredAsset> {
    if (!/^[a-f0-9]{64}$/.test(id)) {
      throw new AssetError('ASSET_NOT_FOUND', 'Asset id is invalid');
    }

    for (const [extension, mimeType] of mimeTypeByExtension) {
      const path = join(this.assetDirectory, `${id}.${extension}`);
      try {
        const file = await stat(path);
        if (!file.isFile() || file.size > MAX_ASSET_BYTES) {
          throw new AssetError('INVALID_ASSET', 'Stored asset is invalid');
        }
        const bytes = await readFile(path);
        if (sha256(bytes) !== id) {
          throw new AssetError('INVALID_ASSET', 'Stored asset hash does not match its id');
        }
        return {
          metadata: {
            id,
            mimeType,
            size: bytes.length,
            relativePath: posix.join('assets', `${id}.${extension}`),
          },
          bytes,
        };
      } catch (error) {
        if (error instanceof AssetError) {
          throw error;
        }
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          throw error;
        }
      }
    }

    throw new AssetError('ASSET_NOT_FOUND', `Asset ${id} does not exist`);
  }
}
