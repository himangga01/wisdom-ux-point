import cors from 'cors';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';

import { CommandError } from '../src/model/reducer.js';
import { LayoutError } from '../src/model/layout.js';
import { sceneNodeSchema } from '../src/model/schema.js';
import type { DocumentCommand } from '../src/model/types.js';
import { AssetError, MAX_ASSET_BYTES, type AssetStore } from './assets.js';
import {
  DocumentService,
  HistoryUnavailableError,
  RevisionConflictError,
} from './documentService.js';

const nodePatchSchema = z.record(z.string(), z.unknown());

const atomicCommandSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('createNode'),
      pageId: z.string().min(1),
      node: sceneNodeSchema,
      index: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('updateNode'),
      nodeId: z.string().min(1),
      patch: nodePatchSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('deleteNode'),
      nodeId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('reorderNode'),
      nodeId: z.string().min(1),
      pageId: z.string().min(1),
      parentId: z.string().min(1).nullable(),
      index: z.number().int().nonnegative(),
    })
    .strict(),
]);

const documentCommandSchema = z.union([
  atomicCommandSchema,
  z
    .object({
      type: z.literal('batch'),
      operations: z.array(atomicCommandSchema).min(1),
    })
    .strict(),
]);

const commandRequestSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    command: documentCommandSchema,
  })
  .strict();

const historyRequestSchema = z
  .object({ expectedRevision: z.number().int().nonnegative() })
  .strict();

export interface CreateAppOptions {
  service: DocumentService;
  assetStore?: AssetStore;
  development?: boolean;
  editorOrigin?: string;
}

function asyncRoute(
  handler: (request: express.Request, response: express.Response) => Promise<void>,
): RequestHandler {
  return (request, response, next) => {
    void handler(request, response).catch(next);
  };
}

export function createApp(options: CreateAppOptions): express.Express {
  const app = express();
  app.disable('x-powered-by');

  if (options.development) {
    const editorOrigin = options.editorOrigin;
    app.use(
      cors({
        origin(origin, callback) {
          callback(null, origin === undefined || origin === editorOrigin);
        },
      }),
    );
  }

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/document', (_request, response) => {
    response.json(options.service.getDocument());
  });

  app.post(
    '/api/commands',
    asyncRoute(async (request, response) => {
      const input = commandRequestSchema.parse(request.body);
      const result = await options.service.execute(
        input.command as DocumentCommand,
        input.expectedRevision,
      );
      response.json(result);
    }),
  );

  app.post(
    '/api/history/undo',
    asyncRoute(async (request, response) => {
      const input = historyRequestSchema.parse(request.body);
      response.json(await options.service.undo(input.expectedRevision));
    }),
  );

  app.post(
    '/api/history/redo',
    asyncRoute(async (request, response) => {
      const input = historyRequestSchema.parse(request.body);
      response.json(await options.service.redo(input.expectedRevision));
    }),
  );

  app.get('/api/events', (request, response) => {
    response.status(200);
    response.set({
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    response.flushHeaders();

    const unsubscribe = options.service.subscribe((event) => {
      response.write(`event: revision\ndata: ${JSON.stringify(event)}\n\n`);
    });
    request.on('close', unsubscribe);
  });

  if (options.assetStore !== undefined) {
    const upload = multer({
      storage: multer.memoryStorage(),
      limits: { fileSize: MAX_ASSET_BYTES },
    });

    app.post(
      '/api/assets',
      upload.single('file'),
      asyncRoute(async (request, response) => {
        if (request.file === undefined) {
          response.status(400).json({ error: 'ASSET_REQUIRED' });
          return;
        }
        const metadata = await options.assetStore!.put(
          request.file.buffer,
          request.file.mimetype,
        );
        response.status(201).json({
          ...metadata,
          url: `/api/assets/${metadata.id}`,
        });
      }),
    );

    app.get(
      '/api/assets/:assetId',
      asyncRoute(async (request, response) => {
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

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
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
    if (
      error instanceof z.ZodError ||
      error instanceof CommandError ||
      error instanceof LayoutError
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
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      response.status(413).json({ error: 'ASSET_TOO_LARGE' });
      return;
    }
    response.status(500).json({ error: 'INTERNAL_ERROR' });
  };
  app.use(errorHandler);

  return app;
}
