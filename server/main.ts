import { mkdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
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
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

export class ServerStartupError extends Error {
  readonly code: string = 'SERVER_STARTUP_FAILED';

  constructor(readonly phase: string, options?: ErrorOptions) {
    super(`LocalFrame startup phase ${phase} failed.`, options);
    this.name = 'ServerStartupError';
  }
}

export class ServerStartupTimeoutError extends ServerStartupError {
  override readonly code = 'SERVER_STARTUP_TIMEOUT';

  constructor(readonly timeoutMs: number, phase: string) {
    super(phase);
    this.name = 'ServerStartupTimeoutError';
    this.message = `LocalFrame startup phase ${phase} exceeded the ${timeoutMs} ms deadline.`;
  }
}

export class ServerShutdownTimeoutError extends Error {
  readonly code = 'SERVER_SHUTDOWN_TIMEOUT';

  constructor(
    readonly timeoutMs: number,
    readonly phase = 'http-connections',
  ) {
    super(`LocalFrame shutdown phase ${phase} exceeded the ${timeoutMs} ms attempt budget.`);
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
  startupTimeoutMs?: number;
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
    const cleanupReserveMs = Math.max(10, Math.min(1_000, Math.floor(timeoutMs / 2)));
    const forceAfterMs = Math.max(1, timeoutMs - cleanupReserveMs);
    const forceTimer = setTimeout(() => {
      forced = true;
      server.closeAllConnections();
    }, forceAfterMs);
    const hardTimer = setTimeout(() => {
      finish(new ServerShutdownTimeoutError(timeoutMs, 'http-connections'));
    }, timeoutMs);
    try {
      server.close((error) => {
        if (error !== undefined) finish(error);
        else if (forced) finish(new ServerShutdownTimeoutError(timeoutMs, 'http-connections'));
        else finish();
      });
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function waitForShutdownPhase<T>(
  beginOperation: () => Promise<T>,
  deadline: number,
  timeoutMs: number,
  phase: string,
): Promise<T> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    return Promise.reject(new ServerShutdownTimeoutError(timeoutMs, phase));
  }
  let operation: Promise<T>;
  try {
    operation = beginOperation();
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise<T>((resolveOperation, rejectOperation) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      finish(() => rejectOperation(new ServerShutdownTimeoutError(timeoutMs, phase)));
    }, Math.ceil(remainingMs));
    void operation.then(
      (value) => finish(() => resolveOperation(value)),
      (error: unknown) => finish(() => rejectOperation(error)),
    );
  });
}

function runStartupPhase<T>(
  phase: string,
  beginOperation: () => Promise<T>,
  deadline: number,
  timeoutMs: number,
): Promise<T> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    return Promise.reject(new ServerStartupTimeoutError(timeoutMs, phase));
  }
  let operation: Promise<T>;
  try {
    operation = beginOperation();
  } catch (error) {
    return Promise.reject(new ServerStartupError(phase, { cause: error }));
  }
  return new Promise<T>((resolveOperation, rejectOperation) => {
    let settled = false;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle();
    };
    const timer = setTimeout(() => {
      finish(() => rejectOperation(new ServerStartupTimeoutError(timeoutMs, phase)));
    }, Math.ceil(remainingMs));
    void operation.then(
      (value) => finish(() => resolveOperation(value)),
      (error: unknown) => finish(() => rejectOperation(
        error instanceof ServerStartupError
          ? error
          : new ServerStartupError(phase, { cause: error }),
      )),
    );
  });
}

export async function startLocalFrameServer(
  options: StartLocalFrameServerOptions = {},
): Promise<RunningLocalFrameServer> {
  const workspaceDirectory = resolve(
    options.workspaceDirectory ?? resolve(process.cwd(), 'workspace-data'),
  );
  const startupTimeoutMs = Math.max(
    10,
    Math.min(options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS, 60_000),
  );
  const startupDeadline = performance.now() + startupTimeoutMs;
  let service: DocumentService | undefined;
  let server: Server | undefined;
  let startupCleanupStarted = false;
  const cleanupStartup = async (): Promise<void> => {
    if (startupCleanupStarted) return;
    startupCleanupStarted = true;
    if (server !== undefined) {
      try {
        server.closeAllConnections();
        await new Promise<void>((resolveClose) => {
          try {
            server!.close(() => resolveClose());
          } catch {
            resolveClose();
          }
        });
      } catch {
        // Best-effort idempotent cleanup; the startup error remains authoritative.
      }
    }
    await service?.close().catch(() => undefined);
  };

  try {
    await runStartupPhase('directory-setup', () => Promise.all([
      mkdir(resolve(workspaceDirectory, 'assets'), { recursive: true }),
      mkdir(resolve(workspaceDirectory, 'exports'), { recursive: true }),
    ]).then(() => undefined), startupDeadline, startupTimeoutMs);
  } catch (error) {
    await cleanupStartup();
    throw error;
  }
  const storage = new WorkspaceStorageCoordinator(workspaceDirectory);
  try {
    await runStartupPhase(
      'atomic-temp-cleanup',
      () => storage.cleanupOrphanedAtomicTemps(),
      startupDeadline,
      startupTimeoutMs,
    );
    const repository = new JsonRepository(workspaceDirectory);
    service = await runStartupPhase(
      'repository-open',
      () => DocumentService.open(repository).then(async (openedService) => {
        if (startupCleanupStarted) await openedService.close();
        else service = openedService;
        return openedService;
      }),
      startupDeadline,
      startupTimeoutMs,
    );
  } catch (error) {
    await cleanupStartup();
    throw error;
  }
  const activeService = service;
  if (activeService === undefined) {
    throw new ServerStartupError('repository-open');
  }
  const assetStore = new AssetStore(workspaceDirectory, storage);
  try {
    await runStartupPhase(
      'asset-garbage-collection',
      () => assetStore.collectGarbage(activeService.getRetainedAssetIds()),
      startupDeadline,
      startupTimeoutMs,
    );
    await runStartupPhase(
      'asset-lease-cleanup',
      () => assetStore.waitForLeaseCleanup(),
      startupDeadline,
      startupTimeoutMs,
    );
  } catch (error) {
    await cleanupStartup();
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
    service: activeService,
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
  let activeServer: Server;
  try {
    activeServer = await runStartupPhase('listen', () => new Promise<Server>((resolveListening, reject) => {
      const startingServer = app.listen(port, LOOPBACK_HOST);
      server = startingServer;
      const listening = (): void => {
        startingServer.off('error', failed);
        resolveListening(startingServer);
      };
      const failed = (error: Error): void => {
        startingServer.off('listening', listening);
        reject(error);
      };
      startingServer.once('listening', listening);
      startingServer.once('error', failed);
    }), startupDeadline, startupTimeoutMs);
  } catch (error) {
    await cleanupStartup();
    throw error;
  }

  let closePromise: Promise<void> | undefined;
  let httpShutdownStarted = false;
  let httpShutdownResultConsumed = false;
  let httpShutdown: Promise<void> = Promise.resolve();
  let sseClosed = false;

  const performCloseAttempt = async (): Promise<void> => {
    const deadline = performance.now() + shutdownTimeoutMs;
    const errors: unknown[] = [];
    if (!httpShutdownStarted) {
      httpShutdownStarted = true;
      httpShutdown = closeServer(activeServer, shutdownTimeoutMs);
      void httpShutdown.catch(() => undefined);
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
      activeServer.closeIdleConnections();
    } catch (error) {
      errors.push(error);
    }
    if (!httpShutdownResultConsumed) {
      try {
        await waitForShutdownPhase(
          () => httpShutdown,
          deadline,
          shutdownTimeoutMs,
          'http-connections',
        );
      } catch (error) {
        errors.push(error);
      } finally {
        httpShutdownResultConsumed = true;
      }
    }
    try {
      await waitForShutdownPhase(
        () => requestRegistry.waitForIdle(),
        deadline,
        shutdownTimeoutMs,
        'request-drain',
      );
    } catch (error) {
      if (error instanceof ServerShutdownTimeoutError) throw error;
      errors.push(error);
    }
    try {
      await waitForShutdownPhase(
        () => assetStore.waitForLeaseCleanup(),
        deadline,
        shutdownTimeoutMs,
        'asset-cleanup',
      );
    } catch (error) {
      if (error instanceof ServerShutdownTimeoutError) throw error;
      errors.push(error);
    }
    try {
      await waitForShutdownPhase(
        () => activeService.close(),
        deadline,
        shutdownTimeoutMs,
        'service-close',
      );
    } catch (error) {
      if (error instanceof ServerShutdownTimeoutError) throw error;
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'LocalFrame shutdown failed');
  };

  return {
    server: activeServer,
    service: activeService,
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
