import { mkdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { AsyncRequestRegistry, createApp, SseClientRegistry } from './app.js';
import { AssetStore } from './assets.js';
import { DocumentService } from './documentService.js';
import { Exporter } from './exporter.js';
import { JsonRepository } from './repository.js';
import { WorkspaceStorageCoordinator } from './storageQuota.js';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4310;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export class ServerShutdownTimeoutError extends Error {
  readonly code = 'SERVER_SHUTDOWN_TIMEOUT';

  constructor(readonly timeoutMs: number) {
    super(`LocalFrame HTTP shutdown exceeded ${timeoutMs} ms and forced active connections closed.`);
    this.name = 'ServerShutdownTimeoutError';
  }
}

export interface StartLocalFrameServerOptions {
  workspaceDirectory?: string;
  port?: number;
  development?: boolean;
  editorOrigin?: string;
  staticDirectory?: string;
  shutdownTimeoutMs?: number;
}

export interface RunningLocalFrameServer {
  server: Server;
  service: DocumentService;
  assetStore: AssetStore;
  close(): Promise<void>;
}

function closeServer(server: Server, timeoutMs: number): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose, reject) => {
    let forced = false;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      clearTimeout(hardTimer);
      if (error === undefined) resolveClose();
      else reject(error);
    };
    const forceTimer = setTimeout(() => {
      forced = true;
      server.closeAllConnections();
    }, timeoutMs);
    const hardTimer = setTimeout(() => {
      finish(new ServerShutdownTimeoutError(timeoutMs));
    }, timeoutMs + Math.max(50, Math.min(timeoutMs, 1_000)));
    try {
      server.close((error) => {
        if (error !== undefined) finish(error);
        else if (forced) finish(new ServerShutdownTimeoutError(timeoutMs));
        else finish();
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

export async function startLocalFrameServer(
  options: StartLocalFrameServerOptions = {},
): Promise<RunningLocalFrameServer> {
  const workspaceDirectory = resolve(
    options.workspaceDirectory ?? resolve(process.cwd(), 'workspace-data'),
  );
  await Promise.all([
    mkdir(resolve(workspaceDirectory, 'assets'), { recursive: true }),
    mkdir(resolve(workspaceDirectory, 'exports'), { recursive: true }),
  ]);
  const storage = new WorkspaceStorageCoordinator(workspaceDirectory);
  await storage.cleanupOrphanedAtomicTemps();

  const repository = new JsonRepository(workspaceDirectory);
  const service = await DocumentService.open(repository);
  const assetStore = new AssetStore(workspaceDirectory, storage);
  try {
    await assetStore.collectGarbage(service.getRetainedAssetIds());
    await assetStore.waitForLeaseCleanup();
  } catch (error) {
    await service.close().catch(() => undefined);
    throw error;
  }
  const exporter = new Exporter(workspaceDirectory, assetStore);
  const sseClients = new SseClientRegistry();
  const requestRegistry = new AsyncRequestRegistry();
  const development = options.development ?? process.env.NODE_ENV !== 'production';
  const port = options.port ?? DEFAULT_PORT;
  const shutdownTimeoutMs = Math.max(
    10,
    Math.min(options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS, 60_000),
  );
  const editorOrigin = options.editorOrigin ?? (
    development ? 'http://127.0.0.1:5173' : `http://${LOOPBACK_HOST}:${port}`
  );
  const app = createApp({
    service,
    assetStore,
    exporter,
    requestRegistry,
    sseClients,
    development,
    editorOrigin,
    allowedHosts: [LOOPBACK_HOST, 'localhost', '::1'],
    allowedOrigins: [editorOrigin],
    staticDirectory: options.staticDirectory ?? (development ? undefined : resolve(process.cwd(), 'dist')),
  });
  const server = app.listen(port, LOOPBACK_HOST);

  try {
    await new Promise<void>((resolveListening, reject) => {
      server.once('listening', resolveListening);
      server.once('error', reject);
    });
  } catch (error) {
    await service.close();
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  let httpShutdownStarted = false;
  let httpShutdownResultConsumed = false;
  let httpShutdown: Promise<void> = Promise.resolve();
  let sseClosed = false;

  const performCloseAttempt = async (): Promise<void> => {
    const errors: unknown[] = [];
    if (!httpShutdownStarted) {
      httpShutdownStarted = true;
      httpShutdown = closeServer(server, shutdownTimeoutMs);
    }
    if (!sseClosed) {
      try {
        sseClients.closeAll();
        sseClosed = true;
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      server.closeIdleConnections();
    } catch (error) {
      errors.push(error);
    }
    if (!httpShutdownResultConsumed) {
      try {
        await httpShutdown;
      } catch (error) {
        errors.push(error);
      } finally {
        httpShutdownResultConsumed = true;
      }
    }
    const requestDrainGraceMs = Math.max(50, Math.min(shutdownTimeoutMs, 1_000));
    if (!await requestRegistry.waitForIdle(requestDrainGraceMs)) {
      if (!errors.some((error) => error instanceof ServerShutdownTimeoutError)) {
        errors.push(new ServerShutdownTimeoutError(shutdownTimeoutMs));
      }
      if (errors.length === 1) throw errors[0];
      throw new AggregateError(errors, 'LocalFrame shutdown timed out');
    }
    try {
      await assetStore.waitForLeaseCleanup();
    } catch (error) {
      errors.push(error);
    }
    try {
      await service.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'LocalFrame shutdown failed');
  };

  return {
    server,
    service,
    assetStore,
    close() {
      if (closePromise !== undefined) return closePromise;
      const attempt = performCloseAttempt();
      closePromise = attempt;
      void attempt.then(
        () => undefined,
        () => {
          if (closePromise === attempt) closePromise = undefined;
        },
      );
      return closePromise;
    },
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectExecution()) {
  const production = process.argv.includes('--production');
  void startLocalFrameServer({ development: !production })
    .then((running) => {
      process.stderr.write(
        `LocalFrame service listening at http://${LOOPBACK_HOST}:${DEFAULT_PORT}\n`,
      );
      const shutdown = (): void => {
        void running.close().then(
          () => {
            process.exitCode = 0;
          },
          (error: unknown) => {
            process.stderr.write(`LocalFrame shutdown failed: ${String(error)}\n`);
            process.exitCode = 1;
          },
        );
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((error: unknown) => {
      process.stderr.write(`LocalFrame startup failed: ${String(error)}\n`);
      process.exitCode = 1;
    });
}
