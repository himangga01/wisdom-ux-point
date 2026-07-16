import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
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

export function sanitizeSvg(source: string): string {
  const clean = sanitizeHtml(
    source
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '')
    .replace(/<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject\s*>/gi, ''),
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
            continue;
          }
          if (lowerName === 'href' || lowerName === 'xlink:href') {
            const safeReference = safeSvgReference(value);
            if (safeReference !== null) safeAttributes[name] = safeReference;
            continue;
          }
          const canonicalValue = canonicalizeCssValue(value);
          if (canonicalValue === null) {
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
  return clean;
}

function sanitizeSvgBytes(bytes: Buffer): Buffer {
  return Buffer.from(sanitizeSvg(bytes.toString('utf8')), 'utf8');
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

    const storedBytes = mimeType === 'image/svg+xml' ? sanitizeSvgBytes(bytes) : bytes;
    const id = sha256(storedBytes);
    const extension = extensionByMimeType[mimeType];
    const fileName = `${id}.${extension}`;
    await mkdir(this.assetDirectory, { recursive: true });
    try {
      await writeFile(join(this.assetDirectory, fileName), storedBytes, { flag: 'wx' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }

    return {
      id,
      mimeType,
      size: storedBytes.length,
      relativePath: posix.join('assets', fileName),
    };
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
