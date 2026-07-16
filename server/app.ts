import { randomUUID } from 'node:crypto';

import cors from 'cors';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { z } from 'zod';

import { CommandError } from '../src/model/reducer.js';
import { LayoutError } from '../src/model/layout.js';
import { documentIdentifierSchema } from '../src/model/schema.js';
import { LocalFrameDocumentError } from '../src/model/interchange.js';
import type { DocumentCommand } from '../src/model/types.js';
import { AssetError, MAX_ASSET_BYTES, sanitizeSvgDetailed, type AssetStore } from './assets.js';
import {
  DocumentService,
  HistoryUnavailableError,
  IdempotencyConflictError,
  McpProjectionError,
  PersistenceError,
  RequestAbortedError,
  RevisionConflictError,
  ServiceClosingError,
} from './documentService.js';
import {
  createImportedAssetCommand,
  FigmaImportError,
  importFigmaRender,
  ProprietaryFigmaFileError,
} from './figma.js';
import { ExportError, type Exporter } from './exporter.js';
import { DocumentLimitError, MAX_DOCUMENT_IMPORT_REQUEST_BYTES } from './limits.js';
import { WorkspaceQuotaError } from './storageQuota.js';
import {
  MAX_PUBLIC_COMMAND_REQUEST_BYTES,
  publicDocumentCommandSchema,
} from './publicCommands.js';

const commandRequestSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    command: publicDocumentCommandSchema,
  })
  .strict();

const mcpCommandRequestSchema = commandRequestSchema.extend({
  idempotencyKey: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/).optional(),
}).strict();

class CommandValidationError extends Error {
  readonly code = 'COMMAND_VALIDATION_ERROR';

  constructor(readonly issues: Array<{ path: string; code: string }>) {
    super('Public command payload does not satisfy the command contract');
    this.name = 'CommandValidationError';
  }
}

function parseCommandPayload<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new CommandValidationError(result.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      code: issue.code,
    })));
  }
  return result.data;
}

const mcpIdentifierSchema = documentIdentifierSchema.max(256);
const mcpNodeTypes = z.enum([
  'frame', 'rect', 'ellipse', 'text', 'image', 'svg', 'component', 'instance',
]);
const mcpNodeListRequestSchema = z.object({
  pageId: mcpIdentifierSchema.optional(),
  parentId: mcpIdentifierSchema.nullable().optional(),
  types: z.array(mcpNodeTypes).min(1).max(8).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).max(1_024).optional(),
}).strict();
const mcpResourceListRequestSchema = z.object({
  cursor: z.string().min(1).max(1_024).optional(),
}).strict();
const mcpNodeRequestSchema = z.object({ nodeId: mcpIdentifierSchema }).strict();
const mcpPageRequestSchema = z.object({ pageId: mcpIdentifierSchema }).strict();
const mcpExportRequestSchema = z.object({
  pageId: mcpIdentifierSchema.optional(),
  nodeIds: z.array(mcpIdentifierSchema).min(1).max(500).optional(),
  format: z.enum(['svg', 'png', 'jpg']),
}).strict();

const historyRequestSchema = z
  .object({ expectedRevision: z.number().int().nonnegative() })
  .strict();

const assetImportRequestSchema = z.object({
  expectedRevision: z.coerce.number().int().nonnegative(),
  pageId: documentIdentifierSchema,
}).strict();

const figmaImportRequestSchema = z.object({
  url: z.string().min(1).max(2048),
  token: z.string().min(1).max(4096),
  expectedRevision: z.number().int().nonnegative(),
  pageId: documentIdentifierSchema.optional(),
}).strict();

const exportRequestSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  pageId: documentIdentifierSchema,
  nodeIds: z.array(documentIdentifierSchema).min(1).max(500).optional(),
  format: z.enum(['svg', 'png', 'jpg']),
}).strict();

export interface CreateAppOptions {
  service: DocumentService;
  assetStore?: AssetStore;
  sseClients?: SseClientRegistry;
  development?: boolean;
  editorOrigin?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  figmaFetch?: typeof fetch;
  figmaTimeoutMs?: number;
  exporter?: Exporter;
  staticDirectory?: string;
  requestRegistry?: AsyncRequestRegistry;
  logger?: SafeLogger;
  requestIdFactory?: () => string;
}

export interface UnexpectedHttpErrorLog {
  requestId: string;
  method: string;
  route: string;
  status: 500;
  stack: string;
}

export interface SafeLogger {
  error(event: UnexpectedHttpErrorLog): void;
}

export class AsyncRequestRegistry {
  private active = 0;
  private readonly idleWaiters = new Set<() => void>();

  run<T>(operation: () => Promise<T>): Promise<T> {
    this.active += 1;
    return operation().finally(() => {
      this.active -= 1;
      if (this.active !== 0) return;
      for (const resolve of this.idleWaiters) resolve();
      this.idleWaiters.clear();
    });
  }

  async waitForIdle(): Promise<void> {
    if (this.active === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  }
}

export interface SseClientRegistryOptions {
  blockedTimeoutMs?: number;
  maxClients?: number;
  maxPendingBytes?: number;
}

export interface SseClient {
  send(frame: string): void;
  remove(): void;
}

interface SseClientState {
  response: express.Response;
  blocked: boolean;
  pending?: string;
  timer?: ReturnType<typeof setTimeout>;
  close(): void;
  drain(): void;
}

export const DEFAULT_MAX_SSE_CLIENTS = 32;

export class SseClientRegistry {
  private readonly clients = new Set<SseClientState>();
  private readonly blockedTimeoutMs: number;
  private readonly maxClients: number;
  private readonly maxPendingBytes: number;

  constructor(options: SseClientRegistryOptions = {}) {
    this.blockedTimeoutMs = Math.max(10, Math.min(options.blockedTimeoutMs ?? 10_000, 60_000));
    this.maxClients = Math.max(1, Math.min(options.maxClients ?? DEFAULT_MAX_SSE_CLIENTS, 256));
    this.maxPendingBytes = Math.max(1_024, Math.min(options.maxPendingBytes ?? 128 * 1_024, 1024 * 1024));
  }

  add(response: express.Response): SseClient | null {
    if (this.clients.size >= this.maxClients) return null;
    const state: SseClientState = {
      response,
      blocked: false,
      close: () => undefined,
      drain: () => {
        if (!this.clients.has(state)) return;
        state.blocked = false;
        if (state.timer !== undefined) clearTimeout(state.timer);
        state.timer = undefined;
        const pending = state.pending;
        state.pending = undefined;
        if (pending !== undefined) send(pending);
      },
    };
    const remove = (): void => {
      if (!this.clients.delete(state)) return;
      if (state.timer !== undefined) clearTimeout(state.timer);
      state.timer = undefined;
      state.pending = undefined;
      response.off('drain', state.drain);
      response.off('close', remove);
      response.off('error', remove);
    };
    const close = (): void => {
      remove();
      if (!response.writableEnded && !response.destroyed) response.end();
    };
    state.close = close;
    const markBlocked = (): void => {
      state.blocked = true;
      response.once('drain', state.drain);
      state.timer = setTimeout(close, this.blockedTimeoutMs);
    };
    const send = (frame: string): void => {
      if (!this.clients.has(state) || response.destroyed || response.closed) return;
      if (Buffer.byteLength(frame, 'utf8') > this.maxPendingBytes) {
        close();
        return;
      }
      if (state.blocked) {
        state.pending = frame;
        return;
      }
      if (!response.write(frame)) markBlocked();
    };
    this.clients.add(state);
    response.once('close', remove);
    response.once('error', remove);
    return { send, remove };
  }

  closeAll(): void {
    for (const state of [...this.clients]) state.close();
  }
}

function asyncRoute(
  handler: (request: express.Request, response: express.Response) => Promise<void>,
  registry?: AsyncRequestRegistry,
): RequestHandler {
  return (request, response, next) => {
    const operation = (): Promise<void> => handler(request, response);
    void (registry === undefined ? operation() : registry.run(operation)).catch(next);
  };
}

function observeRequestAbort(
  request: express.Request,
  response: express.Response,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abortRequest = (): void => controller.abort();
  const abortClosedResponse = (): void => {
    if (!response.writableEnded) controller.abort();
  };
  request.once('aborted', abortRequest);
  response.once('close', abortClosedResponse);
  return {
    signal: controller.signal,
    dispose: () => {
      request.off('aborted', abortRequest);
      response.off('close', abortClosedResponse);
    },
  };
}

function assertImportRequestActive(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new FigmaImportError('REQUEST_ABORTED', '가져오기가 취소되었습니다.', 499);
  }
}

function normalizedHost(input: string): string | null {
  try {
    const parsed = new URL(`http://${input}`);
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function configuredOrigins(options: CreateAppOptions): Set<string> {
  const values = options.allowedOrigins ?? (options.editorOrigin === undefined
    ? []
    : [options.editorOrigin]);
  return new Set(values.flatMap((value) => {
    try {
      return [new URL(value).origin];
    } catch {
      return [];
    }
  }));
}

function isLoopbackRequest(request: express.Request): boolean {
  const address = request.socket.remoteAddress;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function positiveDimension(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function importMimeType(file: Express.Multer.File): string {
  const lowerName = file.originalname.toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.svg')) return 'image/svg+xml';
  return file.mimetype;
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();
  const trackedAsyncRoute = (
    handler: (request: express.Request, response: express.Response) => Promise<void>,
  ): RequestHandler => asyncRoute(handler, options.requestRegistry);
  if (options.assetStore !== undefined) {
    options.service.setAssetGarbageCollector(async (retainedAssetIds) => {
      await options.assetStore!.collectGarbage(retainedAssetIds);
    });
    options.assetStore.setLeaseCleanupWakeup(async () => {
      await options.service.requestAssetGarbageCollection();
    });
  }
  const sseClients = options.sseClients ?? new SseClientRegistry();
  const logger = options.logger ?? {
    error: (event: UnexpectedHttpErrorLog): void => {
      process.stderr.write(`${JSON.stringify(event)}\n`);
    },
  };
  const allowedHosts = new Set(
    (options.allowedHosts ?? ['127.0.0.1', 'localhost', '::1'])
      .map((host) => normalizedHost(host) ?? host.toLowerCase()),
  );
  const allowedOrigins = configuredOrigins(options);
  app.disable('x-powered-by');

  app.use((request, response, next) => {
    const host = request.get('Host');
    const hostname = host === undefined ? null : normalizedHost(host);
    if (hostname === null || !allowedHosts.has(hostname)) {
      response.status(403).json({ error: 'HOST_FORBIDDEN' });
      return;
    }
    const origin = request.get('Origin');
    if (request.path.startsWith('/api/mcp/')) {
      if (origin !== undefined || request.get('X-LocalFrame-Client') !== 'mcp') {
        response.status(403).json({ error: 'MCP_CLIENT_REQUIRED' });
        return;
      }
      if (!isLoopbackRequest(request)) {
        response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
        return;
      }
    } else if (origin !== undefined && !allowedOrigins.has(origin)) {
      response.status(403).json({ error: 'ORIGIN_FORBIDDEN' });
      return;
    }
    next();
  });

  if (options.development) {
    app.use(
      cors({
        origin(origin, callback) {
          callback(null, origin !== undefined && allowedOrigins.has(origin));
        },
      }),
    );
  }

  const compactJsonParser = express.json({ limit: MAX_PUBLIC_COMMAND_REQUEST_BYTES });
  const documentImportJsonParser = express.json({ limit: MAX_DOCUMENT_IMPORT_REQUEST_BYTES });
  app.use((request, response, next) => {
    const parser = request.path === '/api/document/import'
      ? documentImportJsonParser
      : compactJsonParser;
    parser(request, response, next);
  });

  app.get('/api/document', (_request, response) => {
    response.json(options.service.getDocument());
  });

  app.get('/api/status', (_request, response) => {
    response.json({
      revision: options.service.getDocument().revision,
      canUndo: options.service.canUndo(),
      canRedo: options.service.canRedo(),
      recovery: options.service.getRecoveryStatus(),
    });
  });

  app.get('/api/document/export', (_request, response) => {
    response.set({
      'Content-Disposition': 'attachment; filename="LocalFrame.localframe.json"',
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.send(`${JSON.stringify(options.service.getDocument(), null, 2)}\n`);
  });

  app.post('/api/assets', (_request, response) => {
    response.status(404).json({
      error: 'ASSET_UPLOAD_NOT_FOUND',
      message: '자산은 revision이 적용되는 /api/import/assets 경로로만 가져올 수 있습니다.',
    });
  });

  app.post(
    '/api/document/import',
    trackedAsyncRoute(async (request, response) => {
      const requestAbort = observeRequestAbort(request, response);
      try {
        const input = z.object({
          expectedRevision: z.number().int().nonnegative(),
          document: z.unknown(),
        }).strict().parse(request.body);
        response.json(await options.service.replaceDocument(
          input.document,
          input.expectedRevision,
          requestAbort.signal,
        ));
      } finally {
        requestAbort.dispose();
      }
    }),
  );

  app.get('/api/mcp/document', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    response.json(options.service.getMcpDocument());
  });

  app.get('/api/mcp/summary', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    response.json(options.service.getMcpSummary());
  });

  app.post('/api/mcp/nodes/list', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    response.json(options.service.listMcpNodes(mcpNodeListRequestSchema.parse(request.body)));
  });

  app.post('/api/mcp/resources/list', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    response.json(options.service.listMcpResources(
      mcpResourceListRequestSchema.parse(request.body),
    ));
  });

  app.post('/api/mcp/nodes/get', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    const input = mcpNodeRequestSchema.parse(request.body);
    response.json(options.service.getMcpNode(input.nodeId));
  });

  app.post('/api/mcp/pages/get', (request, response) => {
    if (!isLoopbackRequest(request)) {
      response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
      return;
    }
    const input = mcpPageRequestSchema.parse(request.body);
    response.json(options.service.getMcpPage(input.pageId));
  });

  app.post(
    '/api/commands',
    trackedAsyncRoute(async (request, response) => {
      const requestAbort = observeRequestAbort(request, response);
      try {
        const input = parseCommandPayload(commandRequestSchema, request.body);
        const result = await options.service.execute(
          input.command as DocumentCommand,
          input.expectedRevision,
          requestAbort.signal,
        );
        response.json(result);
      } finally {
        requestAbort.dispose();
      }
    }),
  );

  app.post(
    '/api/mcp/commands',
    trackedAsyncRoute(async (request, response) => {
      if (!isLoopbackRequest(request)) {
        response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
        return;
      }
      const input = parseCommandPayload(mcpCommandRequestSchema, request.body);
      response.json(await options.service.executeMcp(
        input.command as DocumentCommand,
        input.expectedRevision,
        input.idempotencyKey,
      ));
    }),
  );

  app.post(
    '/api/commands/validate',
    trackedAsyncRoute(async (request, response) => {
      const input = parseCommandPayload(commandRequestSchema, request.body);
      response.json(await options.service.validateCommand(
        input.command as DocumentCommand,
        input.expectedRevision,
      ));
    }),
  );

  app.post(
    '/api/mcp/commands/validate',
    trackedAsyncRoute(async (request, response) => {
      if (!isLoopbackRequest(request)) {
        response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
        return;
      }
      const input = parseCommandPayload(commandRequestSchema, request.body);
      response.json(await options.service.validateMcpCommand(
        input.command as DocumentCommand,
        input.expectedRevision,
      ));
    }),
  );

  app.post(
    '/api/history/undo',
    trackedAsyncRoute(async (request, response) => {
      const input = historyRequestSchema.parse(request.body);
      response.json(await options.service.undo(input.expectedRevision));
    }),
  );

  app.post(
    '/api/history/redo',
    trackedAsyncRoute(async (request, response) => {
      const input = historyRequestSchema.parse(request.body);
      response.json(await options.service.redo(input.expectedRevision));
    }),
  );

  app.get('/api/events', (request, response) => {
    const client = sseClients.add(response);
    if (client === null) {
      response.status(503).json({
        error: 'SSE_CAPACITY_EXCEEDED',
        message: '실시간 연결이 가득 찼습니다. 잠시 후 다시 시도해 주세요.',
      });
      return;
    }
    let cleaned = false;
    const removeClient = client.remove;
    const sendEvent = client.send;
    let unsubscribe = (): void => undefined;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      unsubscribe();
      removeClient();
      request.off('close', cleanup);
      response.off('close', cleanup);
      response.off('error', cleanup);
    };
    request.once('close', cleanup);
    response.once('close', cleanup);
    response.once('error', cleanup);

    response.status(200);
    response.set({
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    response.flushHeaders();
    if (request.destroyed || response.destroyed || response.closed) {
      cleanup();
      return;
    }
    if (cleaned || request.destroyed || response.destroyed || response.closed) {
      removeClient();
      return;
    }
    const subscribed = options.service.subscribe((event) => {
      if (cleaned || response.destroyed || response.closed) return;
      sendEvent(`id: ${event.revision}\nevent: revision\ndata: ${JSON.stringify(event)}\n\n`);
    });
    if (cleaned || request.destroyed || response.destroyed || response.closed) {
      subscribed();
      removeClient();
      return;
    }
    unsubscribe = subscribed;
  });

  if (options.assetStore !== undefined) {
    const importUpload = multer({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: MAX_ASSET_BYTES,
        files: 1,
        fields: 2,
        parts: 4,
      },
    });

    app.post(
      '/api/import/assets',
      importUpload.single('file'),
      trackedAsyncRoute(async (request, response) => {
        const requestAbort = observeRequestAbort(request, response);
        try {
        if (request.file === undefined) {
          response.status(400).json({ error: 'ASSET_REQUIRED' });
          return;
        }
        if (/\.(?:fig|jam|deck)$/i.test(request.file.originalname)) {
          throw new ProprietaryFigmaFileError();
        }
        const input = assetImportRequestSchema.parse(request.body);
        const pageId = options.service.preflightImport(input.expectedRevision, input.pageId);
        const mimeType = importMimeType(request.file);
        const svgDetails = mimeType === 'image/svg+xml'
          ? sanitizeSvgDetailed(request.file.buffer.toString('utf8'))
          : undefined;
        const sanitizedSvg = svgDetails?.svg;
        let imageMetadata: sharp.Metadata;
        try {
          imageMetadata = await sharp(
            sanitizedSvg === undefined ? request.file.buffer : Buffer.from(sanitizedSvg, 'utf8'),
          ).metadata();
        } catch {
          throw new AssetError('INVALID_ASSET', '이미지 파일이 손상되었거나 올바르지 않습니다.');
        }
        assertImportRequestActive(requestAbort.signal);
        const stage = await options.assetStore!.stage(
          request.file.buffer,
          mimeType,
        );
        try {
          assertImportRequestActive(requestAbort.signal);
          const asset = {
            ...stage.metadata,
            width: positiveDimension(imageMetadata.width, 100),
            height: positiveDimension(imageMetadata.height, 100),
          };
          const lossWarnings = svgDetails?.removals.map((removal) => removal.message) ?? [];
          const provenance = {
            source: 'local-asset' as const,
            sourceName: request.file.originalname,
            fetchedAt: new Date().toISOString(),
            lossWarnings,
          };
          const nodeId = `import-${randomUUID()}`;
          const backing = await options.assetStore!.read(asset.id);
          if (backing.metadata.relativePath !== stage.metadata.relativePath) {
            throw new AssetError('INVALID_ASSET', '저장된 자산 경로가 올바르지 않습니다.');
          }
          assertImportRequestActive(requestAbort.signal);
          const result = await options.service.execute(
            createImportedAssetCommand({
              asset,
              document: options.service.getDocumentAtRevision(input.expectedRevision),
              pageId,
              nodeId,
              name: request.file.originalname,
              width: asset.width,
              height: asset.height,
              provenance,
            }),
            input.expectedRevision,
            requestAbort.signal,
          );
          await options.assetStore!.commitStage(stage);
          response.status(201).json({
            ...result,
            nodeId,
            asset,
            provenance,
            lossWarnings: provenance.lossWarnings,
          });
        } catch (error) {
          await options.assetStore!.rollbackStage(
            stage,
            () => options.service.retainsAsset(stage.metadata.id),
          );
          throw error;
        }
        } finally {
          requestAbort.dispose();
        }
      }),
    );

    app.post(
      '/api/import/figma',
      trackedAsyncRoute(async (request, response) => {
        if (!isLoopbackRequest(request)) {
          response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
          return;
        }
        const input = figmaImportRequestSchema.parse(request.body);
        const requestAbort = observeRequestAbort(request, response);
        try {
          const result = await importFigmaRender(input, {
            assetStore: options.assetStore!,
            service: options.service,
            signal: requestAbort.signal,
            ...(options.figmaFetch === undefined ? {} : { fetch: options.figmaFetch }),
            ...(options.figmaTimeoutMs === undefined ? {} : { timeoutMs: options.figmaTimeoutMs }),
          });
          response.status(201).json(result);
        } finally {
          requestAbort.dispose();
        }
      }),
    );

    app.get(
      '/api/assets/:assetId',
      trackedAsyncRoute(async (request, response) => {
        const assetId = request.params.assetId;
        const asset = await options.assetStore!.read(
          typeof assetId === 'string' ? assetId : '',
        );
        response.set({
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Content-Type': asset.metadata.mimeType,
          ETag: `"${asset.metadata.id}"`,
          'X-Content-Type-Options': 'nosniff',
        });
        response.send(asset.bytes);
      }),
    );
  }

  if (options.exporter !== undefined) {
    app.post(
      '/api/mcp/export',
      trackedAsyncRoute(async (request, response) => {
        if (!isLoopbackRequest(request)) {
          response.status(403).json({ error: 'LOOPBACK_REQUIRED' });
          return;
        }
        const input = mcpExportRequestSchema.parse(request.body);
        const document = options.service.getDocument();
        const pageId = input.pageId ?? document.pageOrder[0];
        if (pageId === undefined) {
          throw new CommandError('PAGE_NOT_FOUND', 'No page is available for export');
        }
        const requestAbort = observeRequestAbort(request, response);
        try {
          const result = await options.exporter!.export(document, {
            pageId,
            ...(input.nodeIds === undefined ? {} : { nodeIds: input.nodeIds }),
            format: input.format,
          }, requestAbort.signal);
          response.status(201).json(result);
        } finally {
          requestAbort.dispose();
        }
      }),
    );

    app.post(
      '/api/export',
      trackedAsyncRoute(async (request, response) => {
        const input = exportRequestSchema.parse(request.body);
        const document = options.service.getDocumentAtRevision(input.expectedRevision);
        const requestAbort = observeRequestAbort(request, response);
        try {
          const result = await options.exporter!.export(document, {
            pageId: input.pageId,
            ...(input.nodeIds === undefined ? {} : { nodeIds: input.nodeIds }),
            format: input.format,
          }, requestAbort.signal);
          response.status(201).json(result);
        } finally {
          requestAbort.dispose();
        }
      }),
    );

    app.get(
      '/api/exports/:exportId',
      trackedAsyncRoute(async (request, response) => {
        const exportId = request.params.exportId;
        const stored = await options.exporter!.read(typeof exportId === 'string' ? exportId : '');
        response.set({
          'Cache-Control': 'private, no-store',
          'Content-Disposition': `attachment; filename="LocalFrame-${stored.metadata.id}.${stored.metadata.format}"`,
          'Content-Type': stored.metadata.mimeType,
          'X-Content-Type-Options': 'nosniff',
        });
        response.send(stored.bytes);
      }),
    );
  }

  if (options.staticDirectory !== undefined) {
    app.use(express.static(options.staticDirectory, { index: false, fallthrough: true }));
    app.use((request, response, next) => {
      if (
        request.method !== 'GET' ||
        request.path.startsWith('/api/') ||
        !request.accepts('html')
      ) {
        next();
        return;
      }
      response.sendFile('index.html', { root: options.staticDirectory }, (error) => {
        if (error !== undefined) next(error);
      });
    });
  }

  const errorHandler: ErrorRequestHandler = (error, request, response, _next) => {
    if (response.destroyed) return;
    if (response.headersSent) {
      _next(error);
      return;
    }
    if (error instanceof RevisionConflictError) {
      response
        .status(409)
        .json({ error: 'REVISION_CONFLICT', currentRevision: error.currentRevision });
      return;
    }
    if (error instanceof HistoryUnavailableError) {
      response.status(409).json({
        error: 'HISTORY_UNAVAILABLE',
        currentRevision: error.currentRevision,
        direction: error.direction,
      });
      return;
    }
    if (error instanceof ServiceClosingError) {
      response.status(503).json({ error: 'SERVICE_CLOSING' });
      return;
    }
    if (error instanceof PersistenceError) {
      response.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof DocumentLimitError) {
      response.status(error.status).json({
        error: error.code,
        message: error.message,
        limit: error.limit,
        actual: error.actual,
      });
      return;
    }
    if (error instanceof WorkspaceQuotaError) {
      response.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof RequestAbortedError) {
      response.status(499).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof IdempotencyConflictError) {
      response.status(409).json({
        error: error.code,
        message: error.message,
        idempotencyKey: error.idempotencyKey,
      });
      return;
    }
    if (error instanceof McpProjectionError) {
      response.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof CommandValidationError) {
      response.status(400).json({
        error: error.code,
        message: error.message,
        issues: error.issues,
      });
      return;
    }
    if (error instanceof CommandError) {
      const status = error.code === 'NODE_NOT_FOUND' || error.code === 'PAGE_NOT_FOUND'
        ? 404
        : error.code === 'NODE_LOCKED'
          ? 423
          : error.code === 'PAGE_ALREADY_EXISTS' || error.code === 'NODE_ALREADY_EXISTS' ||
              error.code === 'LAST_PAGE_REQUIRED'
            ? 409
            : 400;
      response.status(status).json({ error: error.code, message: error.message });
      return;
    }
    if (
      error instanceof z.ZodError ||
      error instanceof LayoutError ||
      error instanceof LocalFrameDocumentError
    ) {
      response.status(400).json({
        error: 'INVALID_REQUEST',
        message: error.message,
      });
      return;
    }
    if (error instanceof AssetError) {
      const status =
        error.code === 'ASSET_TOO_LARGE'
          ? 413
          : error.code === 'ASSET_NOT_FOUND'
            ? 404
            : 415;
      response.status(status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof ProprietaryFigmaFileError) {
      response.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof FigmaImportError) {
      if (error.retryAfter !== undefined) {
        response.set('Retry-After', error.retryAfter);
      }
      response.status(error.status).json({
        error: error.code,
        message: error.message,
        ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
      });
      return;
    }
    if (error instanceof ExportError) {
      response.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        response.status(413).json({ error: 'ASSET_TOO_LARGE' });
      } else {
        response.status(400).json({ error: 'INVALID_MULTIPART' });
      }
      return;
    }
    if (
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      error.type === 'entity.too.large'
    ) {
      const maxBytes = request.path === '/api/document/import'
        ? MAX_DOCUMENT_IMPORT_REQUEST_BYTES
        : MAX_PUBLIC_COMMAND_REQUEST_BYTES;
      response.status(413).json({
        error: 'PAYLOAD_TOO_LARGE',
        message: `Request body exceeds the ${maxBytes} byte limit`,
        maxBytes,
      });
      return;
    }
    let requestId: string;
    try {
      const candidate = (options.requestIdFactory ?? randomUUID)();
      requestId = /^[A-Za-z0-9._:-]{1,128}$/.test(candidate) ? candidate : randomUUID();
    } catch {
      requestId = randomUUID();
    }
    const stack = error instanceof Error && typeof error.stack === 'string'
      ? error.stack.split(/\r?\n/).slice(1).join('\n') || error.name
      : 'Non-Error thrown value';
    const route = typeof request.route?.path === 'string' ? request.route.path : request.path;
    try {
      logger.error({ requestId, method: request.method, route, status: 500, stack });
    } catch {
      // Observability must never replace the safe client response.
    }
    response.set('X-Request-ID', requestId);
    response.status(500).json({ error: 'INTERNAL_ERROR', requestId });
  };
  app.use(errorHandler);

  return app;
}
