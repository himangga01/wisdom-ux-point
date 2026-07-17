import { createHash } from 'node:crypto';

import { z } from 'zod';

import {
  documentIdentifierSchema,
  isWellFormedUnicode,
  projectDocumentSchema,
  sceneNodeSchema,
} from '../src/model/schema.js';
import type {
  AtomicDocumentCommand,
  DocumentCommand,
  ProjectDocument,
  SceneNode,
} from '../src/model/types.js';
import type { ExportResult } from './exporter.js';
import {
  MAX_PUBLIC_COMMAND_REQUEST_BYTES,
  publicAtomicCommandSchema,
  publicCommandRequestBytes,
} from './publicCommands.js';

const DEFAULT_SERVICE_URL = 'http://127.0.0.1:4310';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_JSON_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_BINARY_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_IDEMPOTENCY_ENTRIES = 1_000;

const identifierSchema = documentIdentifierSchema.max(256);
const listableIdentifierSchema = z.string().min(1).max(256);
export const getDocumentSummaryInputSchema = z.object({}).strict();
export const listNodesInputSchema = z.object({
  pageId: identifierSchema.optional(),
  parentId: identifierSchema.nullable().optional(),
  types: z.array(z.enum([
    'frame', 'rect', 'ellipse', 'text', 'image', 'svg', 'component', 'instance',
  ])).min(1).max(8).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  cursor: z.string().min(1).max(1_024).optional(),
}).strict();
export const getNodeInputSchema = z.object({ nodeId: identifierSchema }).strict();
export const applyCommandsInputSchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  operations: z.array(publicAtomicCommandSchema).min(1).max(100),
  dryRun: z.boolean().optional(),
  idempotencyKey: z.string().min(1).max(200).regex(/^[A-Za-z0-9._:-]+$/).optional(),
}).strict();
export const exportDocumentInputSchema = z.object({
  pageId: identifierSchema.optional(),
  nodeIds: z.array(identifierSchema).min(1).max(500).optional(),
  format: z.enum(['svg', 'png', 'jpg']),
}).strict();

const compactCommandResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  changedNodeIds: z.array(identifierSchema).max(500),
  changedNodeCount: z.number().int().nonnegative().optional(),
  changedNodeIdsTruncated: z.literal(true).optional(),
}).strict();

const exportResultSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  format: z.enum(['svg', 'png', 'jpg']),
  mimeType: z.enum(['image/svg+xml', 'image/png', 'image/jpeg']),
  size: z.number().int().nonnegative().max(MAX_BINARY_RESPONSE_BYTES),
  relativePath: z.string().regex(/^exports\/[a-f0-9]{32}\.(?:svg|png|jpg)$/),
  url: z.string().regex(/^\/api\/exports\/[a-f0-9]{32}$/),
  lossWarnings: z.array(z.string()),
}).strict();

const documentSummarySchema = z.object({
  id: identifierSchema,
  name: z.string(),
  revision: z.number().int().nonnegative(),
  schemaVersion: z.literal(1),
  pageCount: z.number().int().nonnegative(),
  nodeCount: z.number().int().nonnegative(),
  assetCount: z.number().int().nonnegative(),
  pages: z.array(z.object({
    id: identifierSchema,
    name: z.string(),
    rootIds: z.array(listableIdentifierSchema),
    flowStart: z.boolean(),
  }).strict()),
}).strict();

const listableNodeSchema = z.object({
  id: listableIdentifierSchema,
  type: z.enum(['frame', 'rect', 'ellipse', 'text', 'image', 'svg', 'component', 'instance']),
  name: z.string().max(1_024),
  parentId: listableIdentifierSchema.nullable(),
  children: z.array(listableIdentifierSchema).max(500),
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
  visible: z.boolean(),
  locked: z.boolean(),
}).strict();

const listNodesResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  nodes: z.array(listableNodeSchema).max(500),
  nextCursor: z.string().min(1).max(1_024).optional(),
}).strict();

const resourceDescriptorSchema = z.object({
  uri: z.string().min(1).max(4_096),
  name: z.string().min(1).max(1_024),
  title: z.string().min(1).max(1_024),
  mimeType: z.literal('application/json'),
  description: z.string().max(256).optional(),
}).strict();

const listResourcesResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  resources: z.array(resourceDescriptorSchema).max(500),
  nextCursor: z.string().min(1).max(1_024).optional(),
}).strict();

const getNodeResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  node: sceneNodeSchema,
}).strict();

const pageResourceResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  page: z.object({
    id: identifierSchema,
    name: z.string(),
    rootIds: z.array(identifierSchema).max(500),
    flowStart: z.boolean().optional(),
    flowStartNodeId: identifierSchema.optional(),
  }).strict(),
  nodes: z.array(sceneNodeSchema).max(500),
}).strict();

export type McpToolErrorCode =
  | 'INVALID_TOOL_INPUT'
  | 'INVALID_SERVICE_URL'
  | 'SERVICE_UNAVAILABLE'
  | 'SERVICE_ERROR'
  | 'INVALID_SERVICE_RESPONSE'
  | 'NODE_NOT_FOUND'
  | 'PAGE_NOT_FOUND'
  | 'PAGE_ALREADY_EXISTS'
  | 'LAST_PAGE_REQUIRED'
  | 'NODE_ALREADY_EXISTS'
  | 'NODE_LOCKED'
  | 'INVALID_COMMAND'
  | 'INVALID_DOCUMENT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'REVISION_CONFLICT'
  | 'PERSISTENCE_FAILED'
  | 'WORKSPACE_QUOTA_EXCEEDED'
  | 'MCP_RESOURCE_NOT_FOUND'
  | 'MCP_RESPONSE_TOO_LARGE'
  | 'INVALID_MCP_CURSOR'
  | 'STALE_MCP_RESOURCE_CURSOR'
  | 'INVALID_EXPORT'
  | 'EXPORT_LIMIT_EXCEEDED'
  | 'EXPORT_TOO_LARGE'
  | 'EXPORT_NOT_FOUND'
  | 'EXPORT_ABORTED';

export class McpToolError extends Error {
  constructor(
    readonly code: McpToolErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'McpToolError';
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export interface ServiceBinary {
  mimeType: string;
  bytes: Uint8Array;
}

export interface LocalServiceClient {
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
  readBinary?(path: string): Promise<ServiceBinary>;
}

export interface HttpLocalServiceClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  startCommand?: 'npm run dev' | 'npm start';
}

function serviceUrl(input: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new McpToolError('INVALID_SERVICE_URL', 'LocalFrame 서비스 주소가 올바르지 않습니다.');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    throw new McpToolError(
      'INVALID_SERVICE_URL',
      'LocalFrame MCP는 127.0.0.1의 HTTP 서비스에만 연결할 수 있습니다.',
    );
  }
  return parsed;
}

function allowedRequestPath(method: 'GET' | 'POST', path: string): boolean {
  if (method === 'GET') {
    return path === '/api/document' || path === '/api/mcp/document' ||
      path === '/api/mcp/summary' ||
      /^\/api\/exports\/[a-f0-9]{32}$/.test(path);
  }
  return [
    '/api/commands/validate',
    '/api/mcp/commands/validate',
    '/api/mcp/commands',
    '/api/mcp/nodes/list',
    '/api/mcp/resources/list',
    '/api/mcp/nodes/get',
    '/api/mcp/pages/get',
    '/api/mcp/export',
  ].includes(path);
}

function safeServiceDetails(status: number, body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null) return { status };
  const record = body as Record<string, unknown>;
  return {
    status,
    ...(typeof record.error === 'string' ? { serviceCode: record.error } : {}),
    ...(typeof record.currentRevision === 'number'
      ? { currentRevision: record.currentRevision }
      : {}),
    ...(typeof record.retryAfter === 'string' ? { retryAfter: record.retryAfter } : {}),
  };
}

export class HttpLocalServiceClient implements LocalServiceClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly startCommand: 'npm run dev' | 'npm start';

  constructor(
    baseUrl = DEFAULT_SERVICE_URL,
    options: HttpLocalServiceClientOptions = {},
  ) {
    this.baseUrl = serviceUrl(baseUrl);
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
    this.startCommand = options.startCommand ?? 'npm run dev';
  }

  get(path: string): Promise<unknown> {
    return this.requestJson('GET', path);
  }

  post(path: string, body: unknown): Promise<unknown> {
    return this.requestJson('POST', path, body);
  }

  async readBinary(path: string): Promise<ServiceBinary> {
    return this.perform('GET', path, undefined, async (response, signal) => ({
      mimeType: response.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream',
      bytes: await this.readBounded(response, MAX_BINARY_RESPONSE_BYTES, signal),
    }));
  }

  private async requestJson(method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
    return this.perform(method, path, body, async (response, signal) => {
      const bytes = await this.readBounded(response, MAX_JSON_RESPONSE_BYTES, signal);
      try {
        return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      } catch {
        throw new McpToolError(
          'INVALID_SERVICE_RESPONSE',
          'LocalFrame 서비스가 올바른 JSON을 반환하지 않았습니다.',
          { status: response.status },
        );
      }
    });
  }

  private async perform<T>(
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!allowedRequestPath(method, path)) {
      throw new McpToolError('INVALID_TOOL_INPUT', '허용되지 않은 LocalFrame 서비스 경로입니다.');
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(this.unavailableError());
      }, this.timeoutMs);
    });
    try {
      const response = await Promise.race([
        this.fetchImpl(new URL(path, this.baseUrl), {
          method,
          headers: {
            'X-LocalFrame-Client': 'mcp',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
          redirect: 'manual',
        }),
        timeout,
      ]);
      if (!response.ok) {
        let errorBody: unknown;
        try {
          const bytes = await Promise.race([
            this.readBounded(response, 64 * 1024, controller.signal),
            timeout,
          ]);
          errorBody = JSON.parse(new TextDecoder().decode(bytes));
        } catch (error) {
          if (error instanceof McpToolError && error.code === 'SERVICE_UNAVAILABLE') throw error;
          errorBody = undefined;
        }
        const details = safeServiceDetails(response.status, errorBody);
        const serviceCode = details.serviceCode;
        const publicCodes: ReadonlySet<McpToolErrorCode> = new Set([
          'IDEMPOTENCY_CONFLICT', 'REVISION_CONFLICT', 'PERSISTENCE_FAILED',
          'WORKSPACE_QUOTA_EXCEEDED', 'MCP_RESOURCE_NOT_FOUND', 'MCP_RESPONSE_TOO_LARGE',
          'INVALID_MCP_CURSOR', 'STALE_MCP_RESOURCE_CURSOR',
          'NODE_NOT_FOUND', 'PAGE_NOT_FOUND', 'PAGE_ALREADY_EXISTS', 'LAST_PAGE_REQUIRED',
          'NODE_ALREADY_EXISTS', 'NODE_LOCKED', 'INVALID_COMMAND', 'INVALID_DOCUMENT',
          'INVALID_EXPORT', 'EXPORT_LIMIT_EXCEEDED', 'EXPORT_TOO_LARGE', 'EXPORT_NOT_FOUND',
          'EXPORT_ABORTED',
        ]);
        const code = typeof serviceCode === 'string' &&
          publicCodes.has(serviceCode as McpToolErrorCode)
          ? serviceCode as McpToolErrorCode
          : 'SERVICE_ERROR';
        throw new McpToolError(
          code,
          `LocalFrame 서비스 요청이 실패했습니다 (${response.status}).`,
          details,
        );
      }
      return await Promise.race([consume(response, controller.signal), timeout]);
    } catch (error) {
      if (error instanceof McpToolError) throw error;
      throw this.unavailableError();
    } finally {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private unavailableError(): McpToolError {
    return new McpToolError(
      'SERVICE_UNAVAILABLE',
      `LocalFrame 문서 서비스에 연결할 수 없습니다. 먼저 ${this.startCommand}를 실행하세요.`,
      { serviceUrl: this.baseUrl.origin, startCommand: this.startCommand },
    );
  }

  private async readBounded(
    response: Response,
    limit: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const declaredHeader = response.headers.get('content-length');
    const declared = declaredHeader === null ? Number.NaN : Number(declaredHeader);
    if (Number.isFinite(declared) && declared > limit) {
      throw new McpToolError(
        'INVALID_SERVICE_RESPONSE',
        'LocalFrame 서비스 응답이 안전 크기 제한을 초과했습니다.',
        { status: response.status, limit },
      );
    }
    if (response.body === null) return new Uint8Array();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const cancel = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new McpToolError(
            'INVALID_SERVICE_RESPONSE',
            'LocalFrame 서비스 응답이 안전 크기 제한을 초과했습니다.',
            { status: response.status, limit },
          );
        }
        chunks.push(value);
      }
    } finally {
      signal.removeEventListener('abort', cancel);
      reader.releaseLock();
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new McpToolError('INVALID_TOOL_INPUT', 'MCP 도구 입력이 계약과 일치하지 않습니다.', {
      issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    });
  }
  return result.data;
}

function parseDocument(input: unknown): ProjectDocument {
  const result = projectDocumentSchema.safeParse(input);
  if (!result.success) {
    throw new McpToolError(
      'INVALID_SERVICE_RESPONSE',
      'LocalFrame 서비스 문서 응답이 스키마와 일치하지 않습니다.',
    );
  }
  return result.data as ProjectDocument;
}

function parseServiceResponse<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new McpToolError(
      'INVALID_SERVICE_RESPONSE',
      `LocalFrame 서비스의 ${label} 응답이 스키마와 일치하지 않습니다.`,
      { issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) },
    );
  }
  return result.data;
}

function commandFromOperations(operations: AtomicDocumentCommand[]): DocumentCommand {
  return operations.length === 1
    ? operations[0]!
    : { type: 'batch', operations };
}

export interface DocumentSummary {
  id: string;
  name: string;
  revision: number;
  schemaVersion: number;
  pageCount: number;
  nodeCount: number;
  assetCount: number;
  pages: Array<{ id: string; name: string; rootIds: string[]; flowStart: boolean }>;
}

export interface ApplyCommandsResult {
  dryRun: boolean;
  revision: number;
  changedNodeIds: string[];
  changedNodeCount?: number;
  changedNodeIdsTruncated?: true;
}

export type McpExportResult = ExportResult & { resourceUri: string };

interface IdempotencyEntry {
  fingerprint: string;
  result: Promise<ApplyCommandsResult>;
}

export interface McpTools {
  getDocumentSummary(input: unknown): Promise<DocumentSummary>;
  listNodes(input: unknown): Promise<{
    revision: number;
    nodes: Record<string, unknown>[];
    nextCursor?: string;
  }>;
  listResources(input: { cursor?: string }): Promise<{
    revision: number;
    resources: Array<z.infer<typeof resourceDescriptorSchema>>;
    nextCursor?: string;
  }>;
  getNode(input: unknown): Promise<{ revision: number; node: SceneNode }>;
  applyCommands(input: unknown): Promise<ApplyCommandsResult>;
  exportDocument(input: unknown): Promise<McpExportResult>;
  getDocument(): Promise<ProjectDocument>;
  getPage(pageId: string): Promise<{
    revision: number;
    page: ProjectDocument['pages'][string];
    nodes: SceneNode[];
  }>;
  readExport(exportId: string): Promise<ServiceBinary>;
}

export function createMcpTools(client: LocalServiceClient): McpTools {
  const idempotency = new Map<string, IdempotencyEntry>();

  const getDocument = async (): Promise<ProjectDocument> => parseDocument(
    await client.get('/api/mcp/document'),
  );

  return {
    getDocument,

    async getDocumentSummary(input) {
      parseInput(getDocumentSummaryInputSchema, input);
      const result = parseServiceResponse(
        documentSummarySchema,
        await client.get('/api/mcp/summary'),
        'document summary',
      );
      return {
        ...result,
        pages: result.pages.map((page) => ({
          ...page,
          rootIds: page.rootIds.filter(isWellFormedUnicode),
        })),
      };
    },

    async listNodes(input) {
      const parsed = parseInput(listNodesInputSchema, input);
      const result = parseServiceResponse(
        listNodesResponseSchema,
        await client.post('/api/mcp/nodes/list', parsed),
        'node list',
      );
      return {
        revision: result.revision,
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        nodes: result.nodes.flatMap((node) => {
          if (!isWellFormedUnicode(node.id)) return [];
          return [{
            ...node,
            parentId: node.parentId !== null && isWellFormedUnicode(node.parentId)
              ? node.parentId
              : null,
            children: node.children.filter(isWellFormedUnicode),
          }];
        }),
      };
    },

    async listResources(input) {
      const parsed = z.object({
        cursor: z.string().min(1).max(1_024).optional(),
      }).strict().parse(input);
      return parseServiceResponse(
        listResourcesResponseSchema,
        await client.post('/api/mcp/resources/list', parsed),
        'resource list',
      );
    },

    async getNode(input) {
      const parsed = parseInput(getNodeInputSchema, input);
      return parseServiceResponse(
        getNodeResponseSchema,
        await client.post('/api/mcp/nodes/get', parsed),
        'node',
      ) as { revision: number; node: SceneNode };
    },

    async applyCommands(input) {
      const parsed = parseInput(applyCommandsInputSchema, input);
      const operations = parsed.operations as AtomicDocumentCommand[];
      const command = commandFromOperations(operations);
      const basePayload = {
        expectedRevision: parsed.expectedRevision,
        command,
      };
      const payload = {
        ...basePayload,
        ...(parsed.idempotencyKey === undefined ? {} : { idempotencyKey: parsed.idempotencyKey }),
      };
      const outgoingPayload = parsed.dryRun === true ? basePayload : payload;
      const payloadBytes = publicCommandRequestBytes(outgoingPayload);
      if (payloadBytes > MAX_PUBLIC_COMMAND_REQUEST_BYTES) {
        throw new McpToolError(
          'INVALID_TOOL_INPUT',
          'MCP 명령 요청이 Local Document Service의 안전 크기 제한을 초과했습니다.',
          { actualBytes: payloadBytes, maxBytes: MAX_PUBLIC_COMMAND_REQUEST_BYTES },
        );
      }
      if (parsed.dryRun === true) {
        const result = parseServiceResponse(
          compactCommandResponseSchema,
          await client.post('/api/mcp/commands/validate', basePayload),
          'dry-run',
        );
        return {
          dryRun: true,
          revision: result.revision,
          changedNodeIds: result.changedNodeIds,
          ...(result.changedNodeIdsTruncated === true
            ? {
                changedNodeCount: result.changedNodeCount,
                changedNodeIdsTruncated: true as const,
              }
            : {}),
        };
      }

      const execute = async (): Promise<ApplyCommandsResult> => {
        const result = parseServiceResponse(
          compactCommandResponseSchema,
          await client.post('/api/mcp/commands', payload),
          'command',
        );
        return {
          dryRun: false,
          revision: result.revision,
          changedNodeIds: result.changedNodeIds,
          ...(result.changedNodeIdsTruncated === true
            ? {
                changedNodeCount: result.changedNodeCount,
                changedNodeIdsTruncated: true as const,
              }
            : {}),
        };
      };
      if (parsed.idempotencyKey === undefined) return execute();

      const fingerprint = createHash('sha256').update(JSON.stringify(basePayload)).digest('hex');
      const cached = idempotency.get(parsed.idempotencyKey);
      if (cached !== undefined) {
        if (cached.fingerprint !== fingerprint) {
          throw new McpToolError(
            'IDEMPOTENCY_CONFLICT',
            '같은 idempotencyKey를 다른 요청에 다시 사용할 수 없습니다.',
            { idempotencyKey: parsed.idempotencyKey },
          );
        }
        idempotency.delete(parsed.idempotencyKey);
        idempotency.set(parsed.idempotencyKey, cached);
        return cached.result;
      }
      if (idempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
        const oldestKey = idempotency.keys().next().value as string | undefined;
        if (oldestKey !== undefined) idempotency.delete(oldestKey);
      }
      const result = execute();
      idempotency.set(parsed.idempotencyKey, { fingerprint, result });
      try {
        return await result;
      } catch (error) {
        idempotency.delete(parsed.idempotencyKey);
        throw error;
      }
    },

    async exportDocument(input) {
      const parsed = parseInput(exportDocumentInputSchema, input);
      const result = await client.post('/api/mcp/export', parsed);
      const parsedResult = parseServiceResponse(exportResultSchema, result, 'export') as ExportResult;
      return {
        ...parsedResult,
        resourceUri: `localframe://exports/${parsedResult.id}`,
      };
    },

    async getPage(pageId) {
      const parsed = parseInput(identifierSchema, pageId);
      return parseServiceResponse(
        pageResourceResponseSchema,
        await client.post('/api/mcp/pages/get', { pageId: parsed }),
        'page resource',
      ) as {
        revision: number;
        page: ProjectDocument['pages'][string];
        nodes: SceneNode[];
      };
    },

    async readExport(exportId) {
      if (!/^[a-f0-9]{32}$/.test(exportId) || client.readBinary === undefined) {
        throw new McpToolError('INVALID_TOOL_INPUT', '내보내기 ID가 올바르지 않습니다.');
      }
      return client.readBinary(`/api/exports/${exportId}`);
    },
  };
}
