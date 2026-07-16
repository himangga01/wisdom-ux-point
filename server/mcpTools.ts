import { createHash } from 'node:crypto';

import { z } from 'zod';

import { projectDocumentSchema } from '../src/model/schema.js';
import type {
  AtomicDocumentCommand,
  DocumentCommand,
  ProjectDocument,
  SceneNode,
} from '../src/model/types.js';
import type { ExportResult } from './exporter.js';
import { publicAtomicCommandSchema } from './publicCommands.js';

const DEFAULT_SERVICE_URL = 'http://127.0.0.1:4310';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_JSON_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_BINARY_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_IDEMPOTENCY_ENTRIES = 1_000;

const identifierSchema = z.string().min(1).max(256);
export const getDocumentSummaryInputSchema = z.object({}).strict();
export const listNodesInputSchema = z.object({
  pageId: identifierSchema.optional(),
  parentId: identifierSchema.nullable().optional(),
  types: z.array(z.enum([
    'frame', 'rect', 'ellipse', 'text', 'image', 'svg', 'component', 'instance',
  ])).min(1).max(8).optional(),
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

const commandResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  changedNodeIds: z.array(identifierSchema),
  document: projectDocumentSchema,
}).strict();

const validationResponseSchema = z.object({
  revision: z.number().int().nonnegative(),
  changedNodeIds: z.array(identifierSchema),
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

export type McpToolErrorCode =
  | 'INVALID_TOOL_INPUT'
  | 'INVALID_SERVICE_URL'
  | 'SERVICE_UNAVAILABLE'
  | 'SERVICE_ERROR'
  | 'INVALID_SERVICE_RESPONSE'
  | 'NODE_NOT_FOUND'
  | 'PAGE_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IDEMPOTENCY_CAPACITY';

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
    return path === '/api/document' || /^\/api\/exports\/[a-f0-9]{32}$/.test(path);
  }
  return ['/api/commands', '/api/commands/validate', '/api/export'].includes(path);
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

  constructor(
    baseUrl = DEFAULT_SERVICE_URL,
    options: HttpLocalServiceClientOptions = {},
  ) {
    this.baseUrl = serviceUrl(baseUrl);
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = Math.max(100, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000));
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
          headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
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
        throw new McpToolError(
          'SERVICE_ERROR',
          `LocalFrame 서비스 요청이 실패했습니다 (${response.status}).`,
          safeServiceDetails(response.status, errorBody),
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
      'LocalFrame 문서 서비스에 연결할 수 없습니다. 먼저 npm run dev를 실행하세요.',
      { serviceUrl: this.baseUrl.origin, startCommand: 'npm run dev' },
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

function reachableIds(document: ProjectDocument, pageId: string): Set<string> {
  const page = document.pages[pageId];
  if (page === undefined) {
    throw new McpToolError('PAGE_NOT_FOUND', `페이지 ${pageId}를 찾을 수 없습니다.`, { pageId });
  }
  const ids = new Set<string>();
  const pending = [...page.rootIds];
  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || ids.has(nodeId)) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    ids.add(nodeId);
    pending.push(...node.children);
  }
  return ids;
}

function publicNode(node: SceneNode): Record<string, unknown> {
  return {
    id: node.id,
    type: node.type,
    name: node.name,
    parentId: node.parentId,
    children: [...node.children],
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    visible: node.visible,
    locked: node.locked,
  };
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
}

export type McpExportResult = ExportResult & { resourceUri: string };

interface IdempotencyEntry {
  fingerprint: string;
  result: Promise<ApplyCommandsResult>;
}

export interface McpTools {
  getDocumentSummary(input: unknown): Promise<DocumentSummary>;
  listNodes(input: unknown): Promise<{ revision: number; nodes: Record<string, unknown>[] }>;
  getNode(input: unknown): Promise<{ revision: number; node: SceneNode }>;
  applyCommands(input: unknown): Promise<ApplyCommandsResult>;
  exportDocument(input: unknown): Promise<McpExportResult>;
  getDocument(): Promise<ProjectDocument>;
  readExport(exportId: string): Promise<ServiceBinary>;
}

export function createMcpTools(client: LocalServiceClient): McpTools {
  const idempotency = new Map<string, IdempotencyEntry>();

  const getDocument = async (): Promise<ProjectDocument> => parseDocument(
    await client.get('/api/document'),
  );

  return {
    getDocument,

    async getDocumentSummary(input) {
      parseInput(getDocumentSummaryInputSchema, input);
      const document = await getDocument();
      return {
        id: document.id,
        name: document.name,
        revision: document.revision,
        schemaVersion: document.schemaVersion,
        pageCount: document.pageOrder.length,
        nodeCount: Object.keys(document.nodes).length,
        assetCount: Object.keys(document.assets).length,
        pages: document.pageOrder.map((pageId) => {
          const page = document.pages[pageId]!;
          return {
            id: page.id,
            name: page.name,
            rootIds: [...page.rootIds],
            flowStart: page.flowStart === true,
          };
        }),
      };
    },

    async listNodes(input) {
      const parsed = parseInput(listNodesInputSchema, input);
      const document = await getDocument();
      let candidateIds: string[];
      if (parsed.parentId !== undefined && parsed.parentId !== null) {
        const parent = document.nodes[parsed.parentId];
        if (parent === undefined) {
          throw new McpToolError('NODE_NOT_FOUND', `노드 ${parsed.parentId}를 찾을 수 없습니다.`, {
            nodeId: parsed.parentId,
          });
        }
        candidateIds = [...parent.children];
      } else if (parsed.pageId !== undefined) {
        candidateIds = [...reachableIds(document, parsed.pageId)];
      } else if (parsed.parentId === null) {
        candidateIds = document.pageOrder.flatMap((pageId) => document.pages[pageId]?.rootIds ?? []);
      } else {
        candidateIds = Object.keys(document.nodes);
      }
      if (parsed.pageId !== undefined) {
        const inPage = reachableIds(document, parsed.pageId);
        candidateIds = candidateIds.filter((id) => inPage.has(id));
      }
      const typeSet = parsed.types === undefined ? undefined : new Set(parsed.types);
      const nodes = candidateIds
        .map((id) => document.nodes[id])
        .filter((node): node is SceneNode => node !== undefined)
        .filter((node) => typeSet === undefined || typeSet.has(node.type))
        .map(publicNode);
      return { revision: document.revision, nodes };
    },

    async getNode(input) {
      const parsed = parseInput(getNodeInputSchema, input);
      const document = await getDocument();
      const node = document.nodes[parsed.nodeId];
      if (node === undefined) {
        throw new McpToolError('NODE_NOT_FOUND', `노드 ${parsed.nodeId}를 찾을 수 없습니다.`, {
          nodeId: parsed.nodeId,
        });
      }
      return { revision: document.revision, node: structuredClone(node) };
    },

    async applyCommands(input) {
      const parsed = parseInput(applyCommandsInputSchema, input);
      const operations = parsed.operations as AtomicDocumentCommand[];
      const command = commandFromOperations(operations);
      const payload = { expectedRevision: parsed.expectedRevision, command };
      if (parsed.dryRun === true) {
        const result = parseServiceResponse(
          validationResponseSchema,
          await client.post('/api/commands/validate', payload),
          'dry-run',
        );
        return { dryRun: true, revision: result.revision, changedNodeIds: result.changedNodeIds };
      }

      const execute = async (): Promise<ApplyCommandsResult> => {
        const result = parseServiceResponse(
          commandResponseSchema,
          await client.post('/api/commands', payload),
          'command',
        );
        return { dryRun: false, revision: result.revision, changedNodeIds: result.changedNodeIds };
      };
      if (parsed.idempotencyKey === undefined) return execute();

      const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const cached = idempotency.get(parsed.idempotencyKey);
      if (cached !== undefined) {
        if (cached.fingerprint !== fingerprint) {
          throw new McpToolError(
            'IDEMPOTENCY_CONFLICT',
            '같은 idempotencyKey를 다른 요청에 다시 사용할 수 없습니다.',
            { idempotencyKey: parsed.idempotencyKey },
          );
        }
        return cached.result;
      }
      if (idempotency.size >= MAX_IDEMPOTENCY_ENTRIES) {
        throw new McpToolError(
          'IDEMPOTENCY_CAPACITY',
          'MCP 프로세스의 idempotency 캐시 한도에 도달했습니다. MCP를 다시 시작하세요.',
          { limit: MAX_IDEMPOTENCY_ENTRIES },
        );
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
      const document = await getDocument();
      const pageId = parsed.pageId ?? document.pageOrder[0];
      if (pageId === undefined || document.pages[pageId] === undefined) {
        throw new McpToolError('PAGE_NOT_FOUND', '내보낼 페이지를 찾을 수 없습니다.', {
          ...(pageId === undefined ? {} : { pageId }),
        });
      }
      const result = await client.post('/api/export', {
        expectedRevision: document.revision,
        pageId,
        ...(parsed.nodeIds === undefined ? {} : { nodeIds: parsed.nodeIds }),
        format: parsed.format,
      });
      const parsedResult = parseServiceResponse(exportResultSchema, result, 'export') as ExportResult;
      return {
        ...parsedResult,
        resourceUri: `localframe://exports/${parsedResult.id}`,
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
