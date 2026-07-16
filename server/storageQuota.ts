import { lstat, mkdir, readdir, unlink, utimes } from 'node:fs/promises';
import { join } from 'node:path';

export interface WorkspaceStorageLimits {
  workspaceBytes: number;
  assetBytes: number;
  exportBytes: number;
  exportFiles: number;
}

export const DEFAULT_WORKSPACE_STORAGE_LIMITS: WorkspaceStorageLimits = {
  workspaceBytes: 1024 * 1024 * 1024,
  assetBytes: 512 * 1024 * 1024,
  exportBytes: 256 * 1024 * 1024,
  exportFiles: 200,
};

export const ORPHAN_ATOMIC_TEMP_MIN_AGE_MS = 5 * 60 * 1000;

const atomicTemporaryPatterns = {
  assets: /^\.[a-f0-9]{64}\.(?:png|jpg|webp|svg)\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/,
  exports: /^\.[a-f0-9]{32}\.(?:svg|png|jpg)\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/,
} as const;

export class WorkspaceQuotaError extends Error {
  readonly code = 'WORKSPACE_QUOTA_EXCEEDED';
  readonly status = 507;

  constructor(readonly limits: WorkspaceStorageLimits) {
    super('LocalFrame 작업공간 저장 한도를 초과했습니다. 오래된 내보내기를 정리하거나 자산 크기를 줄이세요.');
    this.name = 'WorkspaceQuotaError';
  }
}

interface FileUsage {
  name: string;
  path: string;
  size: number;
  mtimeMs: number;
  regular: boolean;
  canonicalExport: boolean;
}

interface Usage {
  assets: FileUsage[];
  exports: FileUsage[];
  assetBytes: number;
  exportBytes: number;
}

export class WorkspaceStorageCoordinator {
  readonly limits: WorkspaceStorageLimits;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    readonly workspaceDirectory: string,
    limits: Partial<WorkspaceStorageLimits> = {},
  ) {
    this.limits = {
      ...DEFAULT_WORKSPACE_STORAGE_LIMITS,
      ...limits,
    };
  }

  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async cleanupOrphanedAtomicTemps(now = Date.now()): Promise<number> {
    return this.runExclusive(async () => {
      let removed = 0;
      for (const directoryName of ['assets', 'exports'] as const) {
        const directory = join(this.workspaceDirectory, directoryName);
        await mkdir(directory, { recursive: true });
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
          if (
            !entry.isFile() || entry.isSymbolicLink() ||
            !atomicTemporaryPatterns[directoryName].test(entry.name)
          ) continue;
          const path = join(directory, entry.name);
          const first = await lstat(path);
          if (
            !first.isFile() || first.isSymbolicLink() ||
            now - first.mtimeMs < ORPHAN_ATOMIC_TEMP_MIN_AGE_MS
          ) continue;
          try {
            const current = await lstat(path);
            if (
              !current.isFile() || current.isSymbolicLink() ||
              current.size !== first.size || current.mtimeMs !== first.mtimeMs ||
              now - current.mtimeMs < ORPHAN_ATOMIC_TEMP_MIN_AGE_MS
            ) continue;
            await unlink(path);
            removed += 1;
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          }
        }
      }
      return removed;
    });
  }

  async ensureAssetCapacity(additionalBytes: number): Promise<void> {
    let usage = await this.scan();
    if (usage.assetBytes + additionalBytes > this.limits.assetBytes) {
      throw new WorkspaceQuotaError(this.limits);
    }
    usage = await this.pruneExports(usage, additionalBytes, false);
    if (usage.assetBytes + usage.exportBytes + additionalBytes > this.limits.workspaceBytes) {
      throw new WorkspaceQuotaError(this.limits);
    }
  }

  async ensureExportCapacity(
    additionalBytes: number,
    additionalFile: boolean,
    protectedName: string,
  ): Promise<void> {
    const usage = await this.pruneExports(
      await this.scan(),
      additionalBytes,
      additionalFile,
      protectedName,
    );
    const exportFiles = usage.exports.filter((file) => file.regular).length;
    if (
      usage.exportBytes + additionalBytes > this.limits.exportBytes ||
      usage.assetBytes + usage.exportBytes + additionalBytes > this.limits.workspaceBytes ||
      exportFiles + (additionalFile ? 1 : 0) > this.limits.exportFiles
    ) {
      throw new WorkspaceQuotaError(this.limits);
    }
  }

  async touchExport(path: string): Promise<void> {
    const now = new Date();
    await utimes(path, now, now);
  }

  private async pruneExports(
    initial: Usage,
    additionalBytes: number,
    additionalFile: boolean,
    protectedName?: string,
  ): Promise<Usage> {
    let usage = initial;
    const candidates = usage.exports
      .filter((file) => file.regular && file.canonicalExport && file.name !== protectedName)
      .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
    const overLimit = (): boolean => {
      const exportFiles = usage.exports.filter((file) => file.regular).length;
      return usage.exportBytes + additionalBytes > this.limits.exportBytes ||
        usage.assetBytes + usage.exportBytes + additionalBytes > this.limits.workspaceBytes ||
        exportFiles + (additionalFile ? 1 : 0) > this.limits.exportFiles;
    };
    for (const candidate of candidates) {
      if (!overLimit()) break;
      await unlink(candidate.path);
      usage = await this.scan();
    }
    return usage;
  }

  private async scan(): Promise<Usage> {
    const [assets, exports] = await Promise.all([
      this.scanDirectory('assets', false),
      this.scanDirectory('exports', true),
    ]);
    return {
      assets,
      exports,
      assetBytes: assets.reduce((sum, file) => sum + file.size, 0),
      exportBytes: exports.reduce((sum, file) => sum + file.size, 0),
    };
  }

  private async scanDirectory(name: string, exportDirectory: boolean): Promise<FileUsage[]> {
    const directory = join(this.workspaceDirectory, name);
    await mkdir(directory, { recursive: true });
    const entries = await readdir(directory, { withFileTypes: true });
    const files: FileUsage[] = [];
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const metadata = await lstat(path);
      files.push({
        name: entry.name,
        path,
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        regular: metadata.isFile() && !metadata.isSymbolicLink(),
        canonicalExport: exportDirectory && /^[a-f0-9]{32}\.(?:svg|png|jpg)$/.test(entry.name),
      });
    }
    return files;
  }
}
