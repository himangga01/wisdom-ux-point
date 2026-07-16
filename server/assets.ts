import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join, posix } from 'node:path';

import sanitizeHtml from 'sanitize-html';

import type { AssetMetadata } from '../src/model/types.js';
import { writeFileAtomically } from './atomicFile.js';
import { WorkspaceStorageCoordinator } from './storageQuota.js';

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
  | 'ASSET_NOT_FOUND'
  | 'WORKSPACE_QUOTA_EXCEEDED';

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
  leaseId: string;
}

interface StageLeaseState {
  active: Set<string>;
  deleteWhenUnused: boolean;
  committed: boolean;
}

export type SvgRemovalCode =
  | 'script'
  | 'style'
  | 'foreign-object'
  | 'event-handler'
  | 'remote-reference'
  | 'unsafe-css'
  | 'unsupported-attribute'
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
  'unsupported-attribute': '지원하지 않는 SVG 속성을 제거했습니다.',
  'unsupported-element': '지원하지 않는 SVG 요소를 제거했습니다.',
};

export function sanitizeSvgDetailed(source: string): SvgSanitizationResult {
  const removalCounts = new Map<SvgRemovalCode, number>();
  const record = (code: SvgRemovalCode): void => {
    removalCounts.set(code, (removalCounts.get(code) ?? 0) + 1);
  };
  const allowedLowerTags = new Set(svgTags.map((tag) => tag.toLowerCase()));
  const allowedLowerAttributes = new Set(svgAttributes.map((attribute) => attribute.toLowerCase()));
  for (const match of source.matchAll(/<\/?([A-Za-z][A-Za-z0-9:.-]*)\b/g)) {
    const tag = match[1]?.toLowerCase();
    if (tag !== undefined && !allowedLowerTags.has(tag) && !['script', 'style', 'foreignobject'].includes(tag)) {
      record('unsupported-element');
    }
  }
  for (const match of source.matchAll(
    /<([A-Za-z][A-Za-z0-9:.-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/g,
  )) {
    const tag = match[1]?.toLowerCase();
    if (tag === undefined || !allowedLowerTags.has(tag)) continue;
    const attributes = match[2] ?? '';
    for (const attribute of attributes.matchAll(
      /([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g,
    )) {
      const name = attribute[1]?.toLowerCase();
      if (
        name !== undefined && !allowedLowerAttributes.has(name) &&
        !name.startsWith('on') && name !== 'style'
      ) {
        record('unsupported-attribute');
      }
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
            if (safeReference !== null) {
              safeAttributes[lowerName === 'xlink:href' ? 'href' : name] = safeReference;
            }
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
    throw new AssetError('INVALID_ASSET', '안전한 SVG 루트 요소를 찾을 수 없습니다. SVG 파일을 다시 내보내세요.');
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
    throw new AssetError(
      'UNSUPPORTED_ASSET',
      '지원하지 않는 자산 형식입니다. PNG, JPG, WebP 또는 SVG 파일을 선택하세요.',
    );
  }
}

export class AssetStore {
  readonly assetDirectory: string;
  private readonly stageLeases = new Map<string, StageLeaseState>();
  private readonly useLeases = new Map<string, number>();
  private readonly hashLocks = new Map<string, Promise<void>>();
  private leaseCleanupWakeup: (() => Promise<void>) | undefined;
  private leaseCleanupTail: Promise<void> = Promise.resolve();
  private leaseCleanupRequested = false;
  private leaseCleanupRunning = false;
  private nextLeaseId = 0;

  constructor(
    readonly workspaceDirectory: string,
    readonly storage = new WorkspaceStorageCoordinator(workspaceDirectory),
    private readonly atomicWriter: (path: string, bytes: Uint8Array) => Promise<void> = writeFileAtomically,
  ) {
    this.assetDirectory = join(workspaceDirectory, 'assets');
  }

  async put(inputBytes: Uint8Array, mimeType: string): Promise<AssetMetadata> {
    const stage = await this.stage(inputBytes, mimeType);
    await this.commitStage(stage);
    return stage.metadata;
  }

  async stage(inputBytes: Uint8Array, mimeType: string): Promise<StagedAsset> {
    if (inputBytes.byteLength > MAX_ASSET_BYTES) {
      throw new AssetError('ASSET_TOO_LARGE', '자산은 10MB 이하여야 합니다. 파일 크기를 줄여 다시 시도하세요.');
    }
    const bytes = Buffer.from(inputBytes);
    assertSupportedMimeType(mimeType);

    const sniffedMimeType = sniffMimeType(bytes);
    if (sniffedMimeType === null) {
      throw new AssetError('INVALID_ASSET', '이미지 형식을 확인할 수 없습니다. 파일을 다시 내보내세요.');
    }
    if (sniffedMimeType !== mimeType) {
      throw new AssetError(
        'ASSET_MIME_MISMATCH',
        '파일 내용과 확장자의 이미지 형식이 일치하지 않습니다. 올바른 파일을 선택하세요.',
      );
    }

    const sanitized = mimeType === 'image/svg+xml'
      ? sanitizeSvgBytes(bytes)
      : { bytes, removals: [] as SvgRemoval[] };
    const storedBytes = sanitized.bytes;
    if (storedBytes.byteLength > MAX_ASSET_BYTES) {
      throw new AssetError('ASSET_TOO_LARGE', '정리된 SVG가 10MB를 초과합니다. SVG를 단순화하세요.');
    }
    const id = sha256(storedBytes);
    const extension = extensionByMimeType[mimeType];
    const fileName = `${id}.${extension}`;
    await mkdir(this.assetDirectory, { recursive: true });
    return this.withHashLock(id, async () => {
      return this.storage.runExclusive(async () => {
        const path = join(this.assetDirectory, fileName);
        let created = false;
        try {
          const existingFile = await stat(path);
          if (!existingFile.isFile() || existingFile.size > MAX_ASSET_BYTES) {
            throw new AssetError('INVALID_ASSET', '기존 자산 파일이 올바르지 않습니다. 작업공간을 확인하세요.');
          }
          const existing = await readFile(path);
          if (
            existing.length > MAX_ASSET_BYTES ||
            sha256(existing) !== id ||
            sniffMimeType(existing) !== mimeType
          ) {
            throw new AssetError('INVALID_ASSET', '기존 자산 파일이 손상되었습니다. 작업공간을 확인하세요.');
          }
        } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          await this.storage.ensureAssetCapacity(storedBytes.length);
          try {
            await this.atomicWriter(path, storedBytes);
            created = true;
          } catch (writeError) {
            if (!(writeError instanceof Error && 'code' in writeError && writeError.code === 'EEXIST')) {
              throw writeError;
            }
            const racedFile = await stat(path);
            if (!racedFile.isFile() || racedFile.size > MAX_ASSET_BYTES) {
              throw new AssetError('INVALID_ASSET', '기존 자산 파일이 올바르지 않습니다. 작업공간을 확인하세요.');
            }
            const raced = await readFile(path);
            if (
              raced.length > MAX_ASSET_BYTES ||
              sha256(raced) !== id ||
              sniffMimeType(raced) !== mimeType
            ) {
              throw new AssetError('INVALID_ASSET', '기존 자산 파일이 손상되었습니다. 작업공간을 확인하세요.');
            }
          }
        }
        const leaseId = `stage-${++this.nextLeaseId}`;
        const leases = this.stageLeases.get(id) ?? {
          active: new Set(),
          deleteWhenUnused: false,
          committed: false,
        };
        leases.active.add(leaseId);
        this.stageLeases.set(id, leases);
        return {
          created,
          leaseId,
          removals: sanitized.removals,
          metadata: {
            id,
            mimeType,
            size: storedBytes.length,
            relativePath: posix.join('assets', fileName),
          },
        };
      });
    });
  }

  async rollbackStage(stage: StagedAsset, isReferenced: () => boolean): Promise<boolean> {
    const extension = this.assertCanonicalStage(stage);
    return this.withHashLock(stage.metadata.id, async () => {
      const leases = this.stageLeases.get(stage.metadata.id);
      if (leases === undefined || !leases.active.delete(stage.leaseId)) return false;
      const referenced = isReferenced();
      if (stage.created && !referenced) leases.deleteWhenUnused = true;
      if (leases.active.size > 0) return false;
      this.stageLeases.delete(stage.metadata.id);
      if (leases.committed || !leases.deleteWhenUnused || referenced || isReferenced()) return false;
      return this.storage.runExclusive(async () => {
        try {
          await unlink(join(this.assetDirectory, `${stage.metadata.id}.${extension}`));
          return true;
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
          throw error;
        }
      });
    });
  }

  async commitStage(stage: StagedAsset): Promise<void> {
    this.assertCanonicalStage(stage);
    await this.withHashLock(stage.metadata.id, () => {
      const leases = this.stageLeases.get(stage.metadata.id);
      if (leases === undefined || !leases.active.delete(stage.leaseId)) return;
      leases.committed = true;
      if (leases.active.size === 0) this.stageLeases.delete(stage.metadata.id);
    });
  }

  async collectGarbage(retainedAssetIds: ReadonlySet<string>): Promise<number> {
    const entries = await this.storage.runExclusive(async () => {
      await mkdir(this.assetDirectory, { recursive: true });
      return readdir(this.assetDirectory, { withFileTypes: true });
    });
    let removed = 0;
    for (const entry of entries) {
      const match = /^([a-f0-9]{64})\.(?:png|jpg|webp|svg)$/.exec(entry.name);
      const assetId = match?.[1];
      if (assetId === undefined || !entry.isFile() || entry.isSymbolicLink()) continue;
      await this.withHashLock(assetId, async () => {
        await this.storage.runExclusive(async () => {
          if (retainedAssetIds.has(assetId)) {
            return;
          }
          if ((this.useLeases.get(assetId) ?? 0) > 0) {
            return;
          }
          if ((this.stageLeases.get(assetId)?.active.size ?? 0) > 0) return;
          try {
            const assetPath = join(this.assetDirectory, entry.name);
            const metadata = await stat(assetPath);
            if (!metadata.isFile()) return;
            await unlink(assetPath);
            removed += 1;
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          }
        });
      });
    }
    return removed;
  }

  setLeaseCleanupWakeup(wakeup: () => Promise<void>): void {
    this.leaseCleanupWakeup = wakeup;
  }

  async waitForLeaseCleanup(): Promise<void> {
    while (true) {
      const pending = this.leaseCleanupTail;
      await pending;
      if (
        pending === this.leaseCleanupTail &&
        !this.leaseCleanupRunning &&
        !this.leaseCleanupRequested
      ) return;
    }
  }

  async leaseAssets(assetIds: Iterable<string>): Promise<() => Promise<void>> {
    const leased = [...new Set(assetIds)];
    const acquired: string[] = [];
    try {
      for (const assetId of leased) {
        await this.withHashLock(assetId, async () => {
          if (!/^[a-f0-9]{64}$/.test(assetId)) {
            throw new AssetError('ASSET_NOT_FOUND', '자산 식별자가 올바르지 않습니다. 자산을 다시 가져오세요.');
          }
          let exists = false;
          for (const extension of Object.values(extensionByMimeType)) {
            try {
              const metadata = await stat(join(this.assetDirectory, `${assetId}.${extension}`));
              if (metadata.isFile()) {
                exists = true;
                break;
              }
            } catch (error) {
              if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
            }
          }
          if (!exists) {
            throw new AssetError('ASSET_NOT_FOUND', '자산 식별자가 올바르지 않습니다. 자산을 다시 가져오세요.');
          }
          this.useLeases.set(assetId, (this.useLeases.get(assetId) ?? 0) + 1);
          acquired.push(assetId);
        });
      }
    } catch (error) {
      await this.releaseAssetLeases(acquired);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.releaseAssetLeases(leased);
    };
  }

  private async releaseAssetLeases(leased: Iterable<string>): Promise<void> {
    let releasedLastLease = false;
    for (const assetId of leased) {
      await this.withHashLock(assetId, async () => {
        const remaining = (this.useLeases.get(assetId) ?? 1) - 1;
        if (remaining > 0) this.useLeases.set(assetId, remaining);
        else {
          this.useLeases.delete(assetId);
          releasedLastLease = true;
        }
      });
    }
    if (releasedLastLease) this.scheduleLeaseCleanup();
  }

  private scheduleLeaseCleanup(): void {
    if (this.leaseCleanupWakeup === undefined) return;
    this.leaseCleanupRequested = true;
    if (this.leaseCleanupRunning) return;
    this.leaseCleanupRunning = true;
    const run = (async () => {
      try {
        while (this.leaseCleanupRequested) {
          this.leaseCleanupRequested = false;
          try {
            await this.leaseCleanupWakeup?.();
          } catch {
            // Cleanup is best-effort, including when its document service is closing.
          }
        }
      } finally {
        this.leaseCleanupRunning = false;
        if (this.leaseCleanupRequested) this.scheduleLeaseCleanup();
      }
    })();
    this.leaseCleanupTail = run.catch(() => undefined);
  }

  private assertCanonicalStage(stage: StagedAsset): string {
    const extension = extensionByMimeType[stage.metadata.mimeType];
    const expectedPath = posix.join('assets', `${stage.metadata.id}.${extension}`);
    if (
      extension === undefined || stage.metadata.relativePath !== expectedPath ||
      !/^[a-f0-9]{64}$/.test(stage.metadata.id) || !/^stage-\d+$/.test(stage.leaseId)
    ) {
      throw new AssetError('INVALID_ASSET', '임시 자산 정보가 올바르지 않습니다. 가져오기를 다시 시도하세요.');
    }
    return extension;
  }

  private async withHashLock<T>(id: string, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.hashLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => gate);
    this.hashLocks.set(id, queued);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.hashLocks.get(id) === queued) this.hashLocks.delete(id);
    }
  }

  async read(id: string): Promise<StoredAsset> {
    if (!/^[a-f0-9]{64}$/.test(id)) {
      throw new AssetError('ASSET_NOT_FOUND', '자산 식별자가 올바르지 않습니다. 자산을 다시 가져오세요.');
    }

    for (const [extension, mimeType] of mimeTypeByExtension) {
      const path = join(this.assetDirectory, `${id}.${extension}`);
      try {
        const file = await stat(path);
        if (!file.isFile() || file.size > MAX_ASSET_BYTES) {
          throw new AssetError('INVALID_ASSET', '저장된 자산이 올바르지 않습니다. 자산을 다시 가져오세요.');
        }
        const bytes = await readFile(path);
        if (bytes.length > MAX_ASSET_BYTES || sha256(bytes) !== id || sniffMimeType(bytes) !== mimeType) {
          throw new AssetError('INVALID_ASSET', '저장된 자산이 손상되었습니다. 자산을 다시 가져오세요.');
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

    throw new AssetError('ASSET_NOT_FOUND', '자산을 찾을 수 없습니다. 자산을 다시 가져오세요.');
  }
}
