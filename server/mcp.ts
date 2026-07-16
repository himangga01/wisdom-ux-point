import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, ListResourcesRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { isWellFormedUnicode } from '../src/model/schema.js';

import {
  HttpLocalServiceClient,
  McpToolError,
  applyCommandsInputSchema,
  createMcpTools,
  exportDocumentInputSchema,
  getDocumentSummaryInputSchema,
  getNodeInputSchema,
  listNodesInputSchema,
  type LocalServiceClient,
} from './mcpTools.js';

const SERVICE_URL = process.env.LOCALFRAME_SERVICE_URL ?? 'http://127.0.0.1:4310';

function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function errorPayload(error: unknown): { error: Record<string, unknown> } {
  if (error instanceof McpToolError) return { error: error.toJSON() };
  return {
    error: {
      code: 'INTERNAL_MCP_ERROR',
      message: 'LocalFrame MCP 요청을 처리하지 못했습니다.',
      details: {},
    },
  };
}

async function toolResult<T extends object>(operation: () => Promise<T>) {
  try {
    const result = await operation();
    return {
      content: [{ type: 'text' as const, text: jsonText(result) }],
      structuredContent: result as Record<string, unknown>,
    };
  } catch (error) {
    const result = errorPayload(error);
    return {
      isError: true,
      content: [{ type: 'text' as const, text: jsonText(result) }],
      structuredContent: result,
    };
  }
}

function resourceError(error: unknown): never {
  const payload = errorPayload(error).error;
  throw new McpError(
    ErrorCode.InvalidRequest,
    'LocalFrame 리소스를 읽지 못했습니다.',
    payload,
  );
}

const OPAQUE_IDENTIFIER_PREFIX = '~lf1~';

function requiresOpaqueIdentifier(value: string): boolean {
  const segments = value.split('/');
  return value.startsWith(OPAQUE_IDENTIFIER_PREFIX) ||
    /%[0-9A-Fa-f]{2}/.test(value) ||
    /[\u0000-\u001f\u007f\\]/u.test(value) ||
    segments.some((segment) => segment === '.' || segment === '..');
}

function encodeTemplateIdentifier(value: string): string | undefined {
  if (!isWellFormedUnicode(value)) return undefined;
  return requiresOpaqueIdentifier(value)
    ? `${OPAQUE_IDENTIFIER_PREFIX}${Buffer.from(value, 'utf8').toString('base64url')}`
    : encodeURIComponent(value);
}

function decodeOpaqueIdentifier(value: string): string {
  const encoded = value.slice(OPAQUE_IDENTIFIER_PREFIX.length);
  if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new McpToolError('INVALID_TOOL_INPUT', 'opaque 리소스 식별자가 올바르지 않습니다.');
  }
  const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== encoded) {
    throw new McpToolError('INVALID_TOOL_INPUT', 'opaque 리소스 식별자가 canonical 형식이 아닙니다.');
  }
  return decoded;
}

function decodeTemplateIdentifier(value: string | string[] | undefined): string {
  const scalar = Array.isArray(value) ? value[0] : value;
  if (scalar === undefined || scalar.length === 0 || scalar.length > 2_304) {
    throw new McpToolError('INVALID_TOOL_INPUT', '리소스 식별자가 올바르지 않습니다.');
  }
  let decoded: string;
  if (scalar.startsWith(OPAQUE_IDENTIFIER_PREFIX)) {
    decoded = decodeOpaqueIdentifier(scalar);
  } else {
    try {
      decoded = decodeURIComponent(scalar);
    } catch {
      throw new McpToolError('INVALID_TOOL_INPUT', '리소스 식별자의 percent encoding이 올바르지 않습니다.');
    }
  }
  const segments = decoded.split('/');
  if (
    decoded.length === 0 ||
    decoded.length > 256 ||
    !isWellFormedUnicode(decoded) ||
    (!scalar.startsWith(OPAQUE_IDENTIFIER_PREFIX) && (
      /%[0-9A-Fa-f]{2}/.test(decoded) ||
      /[\u0000-\u001f\u007f\\]/u.test(decoded) ||
      segments.some((segment) => segment === '.' || segment === '..')
    ))
  ) {
    throw new McpToolError('INVALID_TOOL_INPUT', '리소스 식별자가 안전 규칙을 통과하지 못했습니다.');
  }
  return decoded;
}

interface ResourceCursorPayload {
  version: 1;
  revision: number;
  fixedOffset: number;
  nodeCursor?: string;
  checksum: string;
}

function resourceCursorChecksum(
  revision: number,
  fixedOffset: number,
  nodeCursor?: string,
): string {
  return createHash('sha256')
    .update(`1:${revision}:${fixedOffset}:${nodeCursor ?? ''}`)
    .digest('hex')
    .slice(0, 24);
}

function encodeResourceCursor(
  revision: number,
  fixedOffset: number,
  nodeCursor?: string,
): string {
  const payload: ResourceCursorPayload = {
    version: 1,
    revision,
    fixedOffset,
    ...(nodeCursor === undefined ? {} : { nodeCursor }),
    checksum: resourceCursorChecksum(revision, fixedOffset, nodeCursor),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function invalidResourceCursor(): never {
  throw new McpError(ErrorCode.InvalidParams, 'MCP resource cursor가 올바르지 않습니다.', {
    code: 'INVALID_MCP_CURSOR',
    details: {},
  });
}

function decodeResourceCursor(cursor: string, revision: number): ResourceCursorPayload {
  if (cursor.length === 0 || cursor.length > 2_048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return invalidResourceCursor();
  }
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== cursor) return invalidResourceCursor();
    const value = JSON.parse(json) as Partial<ResourceCursorPayload>;
    if (
      value.version !== 1 ||
      value.revision !== revision ||
      !Number.isInteger(value.fixedOffset) ||
      (value.fixedOffset ?? -1) < 0 ||
      (value.nodeCursor !== undefined && (
        typeof value.nodeCursor !== 'string' || value.nodeCursor.length > 1_024
      )) ||
      value.checksum !== resourceCursorChecksum(revision, value.fixedOffset!, value.nodeCursor)
    ) return invalidResourceCursor();
    return value as ResourceCursorPayload;
  } catch (error) {
    if (error instanceof McpError) throw error;
    return invalidResourceCursor();
  }
}

export function mcpRecoveryStartCommand(moduleUrl = import.meta.url): 'npm run dev' | 'npm start' {
  return /(?:^|\/)dist-server\/server\/mcp\.js$/u.test(new URL(moduleUrl).pathname)
    ? 'npm start'
    : 'npm run dev';
}

export function createLocalFrameMcpServer(serviceClient: LocalServiceClient): McpServer {
  const tools = createMcpTools(serviceClient);
  const server = new McpServer(
    { name: 'localframe', version: '0.1.0' },
    {
      instructions:
        'LocalFrame 로컬 문서를 조회·편집·내보냅니다. 모든 변경은 revision 기반 Local Document Service를 통과합니다.',
    },
  );

  server.registerTool(
    'get_document_summary',
    {
      title: 'LocalFrame 문서 요약',
      description: '현재 문서의 revision, 페이지, 노드 및 자산 개수를 조회합니다.',
      inputSchema: getDocumentSummaryInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.getDocumentSummary(input)),
  );

  server.registerTool(
    'list_nodes',
    {
      title: 'LocalFrame 노드 목록',
      description: '페이지, 부모, 노드 유형으로 현재 문서의 노드를 필터링합니다.',
      inputSchema: listNodesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.listNodes(input)),
  );

  server.registerTool(
    'get_node',
    {
      title: 'LocalFrame 노드 조회',
      description: 'stable node ID로 현재 canonical 노드를 조회합니다.',
      inputSchema: getNodeInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.getNode(input)),
  );

  server.registerTool(
    'apply_commands',
    {
      title: 'LocalFrame 명령 적용',
      description:
        'expectedRevision에 대해 최대 100개의 허용된 문서 명령을 한 transaction으로 적용합니다. dryRun은 저장하지 않습니다.',
      inputSchema: applyCommandsInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (input) => toolResult(() => tools.applyCommands(input)),
  );

  server.registerTool(
    'export_document',
    {
      title: 'LocalFrame 문서 내보내기',
      description: '현재 페이지 또는 선택 노드를 서비스의 exports 폴더에 SVG, PNG, JPG로 내보냅니다.',
      inputSchema: exportDocumentInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.exportDocument(input)),
  );

  server.registerResource(
    'current-document',
    'localframe://document/current',
    { title: '현재 LocalFrame 문서', mimeType: 'application/json' },
    async (uri) => {
      try {
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: jsonText(await tools.getDocument()),
          }],
        };
      } catch (error) {
        return resourceError(error);
      }
    },
  );

  server.registerResource(
    'pages',
    new ResourceTemplate('localframe://pages/{pageId}', {
      list: async () => {
        const summary = await tools.getDocumentSummary({});
        return {
          resources: summary.pages.flatMap((page) => {
            const encodedId = encodeTemplateIdentifier(page.id);
            return encodedId === undefined ? [] : [{
              uri: `localframe://pages/${encodedId}`,
              name: page.name || page.id,
              mimeType: 'application/json',
            }];
          }),
        };
      },
    }),
    { title: 'LocalFrame 페이지', mimeType: 'application/json' },
    async (uri, variables) => {
      try {
        const pageId = decodeTemplateIdentifier(variables.pageId);
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: jsonText(await tools.getPage(pageId)),
          }],
        };
      } catch (error) {
        return resourceError(error);
      }
    },
  );

  server.registerResource(
    'nodes',
    new ResourceTemplate('localframe://nodes/{nodeId}', {
      list: async () => {
        let nodes: Awaited<ReturnType<typeof tools.listNodes>>['nodes'];
        try {
          nodes = (await tools.listNodes({})).nodes;
        } catch (error) {
          if (!(error instanceof McpToolError) || error.code !== 'MCP_RESPONSE_TOO_LARGE') {
            throw error;
          }
          nodes = [];
          const seen = new Set<string>();
          const summary = await tools.getDocumentSummary({});
          for (const page of summary.pages) {
            const pageNodes = (await tools.listNodes({ pageId: page.id })).nodes;
            for (const node of pageNodes) {
              const nodeId = String(node.id);
              if (seen.has(nodeId)) continue;
              seen.add(nodeId);
              nodes.push(node);
              if (nodes.length === 500) break;
            }
            if (nodes.length === 500) break;
          }
        }
        return {
          resources: nodes.flatMap((node) => {
            const nodeId = String(node.id);
            const encodedId = encodeTemplateIdentifier(nodeId);
            return encodedId === undefined ? [] : [{
              uri: `localframe://nodes/${encodedId}`,
              name: String(node.name || node.id),
              description: String(node.type),
              mimeType: 'application/json',
            }];
          }),
        };
      },
    }),
    { title: 'LocalFrame 노드', mimeType: 'application/json' },
    async (uri, variables) => {
      try {
        const result = await tools.getNode({ nodeId: decodeTemplateIdentifier(variables.nodeId) });
        return {
          contents: [{ uri: uri.href, mimeType: 'application/json', text: jsonText(result) }],
        };
      } catch (error) {
        return resourceError(error);
      }
    },
  );

  server.registerResource(
    'exports',
    new ResourceTemplate('localframe://exports/{exportId}', { list: undefined }),
    { title: 'LocalFrame 내보내기 결과' },
    async (uri, variables) => {
      try {
        const result = await tools.readExport(decodeTemplateIdentifier(variables.exportId));
        return {
          contents: [{
            uri: uri.href,
            mimeType: result.mimeType,
            blob: Buffer.from(result.bytes).toString('base64'),
          }],
        };
      } catch (error) {
        return resourceError(error);
      }
    },
  );

  server.server.removeRequestHandler('resources/list');
  server.server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    const summary = await tools.getDocumentSummary({});
    const cursor = request.params?.cursor === undefined
      ? undefined
      : decodeResourceCursor(request.params.cursor, summary.revision);
    const fixedResources = [
      {
        uri: 'localframe://document/current',
        name: 'current-document',
        title: '현재 LocalFrame 문서',
        mimeType: 'application/json',
      },
      ...summary.pages.flatMap((page) => {
        const encodedId = encodeTemplateIdentifier(page.id);
        return encodedId === undefined ? [] : [{
          uri: `localframe://pages/${encodedId}`,
          name: page.name || page.id,
          title: 'LocalFrame 페이지',
          mimeType: 'application/json',
        }];
      }),
    ];
    const fixedOffset = cursor?.fixedOffset ?? 0;
    if (fixedOffset > fixedResources.length) return invalidResourceCursor();
    const resources = fixedResources.slice(fixedOffset, fixedOffset + 500);
    const nextFixedOffset = fixedOffset + resources.length;
    if (resources.length === 500) {
      return {
        resources,
        ...(nextFixedOffset < fixedResources.length || summary.nodeCount > 0
          ? { nextCursor: encodeResourceCursor(summary.revision, nextFixedOffset) }
          : {}),
      };
    }
    const nodePage = await tools.listNodes({
      limit: 500 - resources.length,
      ...(cursor?.nodeCursor === undefined ? {} : { cursor: cursor.nodeCursor }),
    });
    resources.push(...nodePage.nodes.flatMap((node) => {
      const nodeId = String(node.id);
      const encodedId = encodeTemplateIdentifier(nodeId);
      return encodedId === undefined ? [] : [{
        uri: `localframe://nodes/${encodedId}`,
        name: String(node.name || node.id),
        title: 'LocalFrame 노드',
        description: String(node.type),
        mimeType: 'application/json',
      }];
    }));
    return {
      resources,
      ...(nodePage.nextCursor === undefined
        ? {}
        : {
            nextCursor: encodeResourceCursor(
              summary.revision,
              fixedResources.length,
              nodePage.nextCursor,
            ),
          }),
    };
  });

  return server;
}

export async function runMcpStdio(): Promise<void> {
  const client = new HttpLocalServiceClient(SERVICE_URL, {
    startCommand: mcpRecoveryStartCommand(),
  });
  const server = createLocalFrameMcpServer(client);
  await server.connect(new StdioServerTransport());
}

const isMain = process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  void runMcpStdio().catch((error: unknown) => {
    const payload = errorPayload(error);
    console.error(JSON.stringify(payload));
    process.exitCode = 1;
  });
}
