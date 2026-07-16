import { mkdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createApp, SseClientRegistry } from './app.js';
import { AssetStore } from './assets.js';
import { DocumentService } from './documentService.js';
import { Exporter } from './exporter.js';
import { JsonRepository } from './repository.js';
import { WorkspaceStorageCoordinator } from './storageQuota.js';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4310;

export interface StartLocalFrameServerOptions {
  workspaceDirectory?: string;
  port?: number;
  development?: boolean;
  editorOrigin?: string;
  staticDirectory?: string;
}

export interface RunningLocalFrameServer {
  server: Server;
  service: DocumentService;
  assetStore: AssetStore;
  close(): Promise<void>;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolveClose();
      } else {
        reject(error);
      }
    });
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
  const exporter = new Exporter(workspaceDirectory, assetStore);
  const sseClients = new SseClientRegistry();
  const development = options.development ?? process.env.NODE_ENV !== 'production';
  const port = options.port ?? DEFAULT_PORT;
  const editorOrigin = options.editorOrigin ?? (
    development ? 'http://127.0.0.1:5173' : `http://${LOOPBACK_HOST}:${port}`
  );
  const app = createApp({
    service,
    assetStore,
    exporter,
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
  return {
    server,
    service,
    assetStore,
    close() {
      closePromise ??= (async () => {
        let serviceError: unknown;
        try {
          await service.close();
        } catch (error) {
          serviceError = error;
        }
        sseClients.closeAll();
        await closeServer(server);
        if (serviceError !== undefined) {
          throw serviceError;
        }
      })();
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
