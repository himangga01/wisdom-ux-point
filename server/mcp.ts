import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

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
  type McpTools,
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

function pageResource(document: Awaited<ReturnType<McpTools['getDocument']>>, pageId: string) {
  const page = document.pages[pageId];
  if (page === undefined) {
    throw new McpToolError('PAGE_NOT_FOUND', `페이지 ${pageId}를 찾을 수 없습니다.`, { pageId });
  }
  const nodes = [];
  const visited = new Set<string>();
  const pending = [...page.rootIds];
  while (pending.length > 0) {
    const nodeId = pending.shift();
    if (nodeId === undefined || visited.has(nodeId)) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    visited.add(nodeId);
    nodes.push(node);
    pending.push(...node.children);
  }
  return { revision: document.revision, page, nodes };
}

function resourceError(uri: URL, error: unknown) {
  return {
    contents: [{ uri: uri.href, mimeType: 'application/json', text: jsonText(errorPayload(error)) }],
  };
}

function safeTemplateValue(value: string | string[] | undefined): string {
  const scalar = Array.isArray(value) ? value[0] : value;
  if (scalar === undefined || scalar.length === 0 || scalar.length > 256) {
    throw new McpToolError('INVALID_TOOL_INPUT', '리소스 식별자가 올바르지 않습니다.');
  }
  return scalar;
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
      inputSchema: getDocumentSummaryInputSchema.passthrough(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.getDocumentSummary(input)),
  );

  server.registerTool(
    'list_nodes',
    {
      title: 'LocalFrame 노드 목록',
      description: '페이지, 부모, 노드 유형으로 현재 문서의 노드를 필터링합니다.',
      inputSchema: listNodesInputSchema.passthrough(),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    (input) => toolResult(() => tools.listNodes(input)),
  );

  server.registerTool(
    'get_node',
    {
      title: 'LocalFrame 노드 조회',
      description: 'stable node ID로 현재 canonical 노드를 조회합니다.',
      inputSchema: getNodeInputSchema.passthrough(),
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
      inputSchema: applyCommandsInputSchema.passthrough(),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    (input) => toolResult(() => tools.applyCommands(input)),
  );

  server.registerTool(
    'export_document',
    {
      title: 'LocalFrame 문서 내보내기',
      description: '현재 페이지 또는 선택 노드를 서비스의 exports 폴더에 SVG, PNG, JPG로 내보냅니다.',
      inputSchema: exportDocumentInputSchema.passthrough(),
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
        return resourceError(uri, error);
      }
    },
  );

  server.registerResource(
    'pages',
    new ResourceTemplate('localframe://pages/{pageId}', {
      list: async () => {
        const document = await tools.getDocument();
        return {
          resources: document.pageOrder.map((pageId) => ({
            uri: `localframe://pages/${encodeURIComponent(pageId)}`,
            name: document.pages[pageId]?.name ?? pageId,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    { title: 'LocalFrame 페이지', mimeType: 'application/json' },
    async (uri, variables) => {
      try {
        const pageId = safeTemplateValue(variables.pageId);
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: jsonText(pageResource(await tools.getDocument(), pageId)),
          }],
        };
      } catch (error) {
        return resourceError(uri, error);
      }
    },
  );

  server.registerResource(
    'nodes',
    new ResourceTemplate('localframe://nodes/{nodeId}', {
      list: async () => {
        const document = await tools.getDocument();
        return {
          resources: Object.values(document.nodes).map((node) => ({
            uri: `localframe://nodes/${encodeURIComponent(node.id)}`,
            name: node.name || node.id,
            description: node.type,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    { title: 'LocalFrame 노드', mimeType: 'application/json' },
    async (uri, variables) => {
      try {
        const result = await tools.getNode({ nodeId: safeTemplateValue(variables.nodeId) });
        return {
          contents: [{ uri: uri.href, mimeType: 'application/json', text: jsonText(result) }],
        };
      } catch (error) {
        return resourceError(uri, error);
      }
    },
  );

  server.registerResource(
    'exports',
    new ResourceTemplate('localframe://exports/{exportId}', { list: undefined }),
    { title: 'LocalFrame 내보내기 결과' },
    async (uri, variables) => {
      try {
        const result = await tools.readExport(safeTemplateValue(variables.exportId));
        return {
          contents: [{
            uri: uri.href,
            mimeType: result.mimeType,
            blob: Buffer.from(result.bytes).toString('base64'),
          }],
        };
      } catch (error) {
        return resourceError(uri, error);
      }
    },
  );

  return server;
}

export async function runMcpStdio(): Promise<void> {
  const client = new HttpLocalServiceClient(SERVICE_URL);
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
