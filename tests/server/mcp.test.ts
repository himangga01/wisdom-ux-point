import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import request from 'supertest';

import { createApp } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService } from '../../server/documentService.js';
import { Exporter } from '../../server/exporter.js';
import { createLocalFrameMcpServer, mcpRecoveryStartCommand } from '../../server/mcp.js';
import {
  HttpLocalServiceClient,
  McpToolError,
  createMcpTools,
  type LocalServiceClient,
} from '../../server/mcpTools.js';
import {
  MAX_PUBLIC_COMMAND_REQUEST_BYTES,
  publicAtomicCommandSchema,
} from '../../server/publicCommands.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type {
  ComponentNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  TextNode,
} from '../../src/model/types.js';
import { JsonRepository } from '../../server/repository.js';
import { isWellFormedUnicode } from '../../src/model/schema.js';

const temporaryDirectories: string[] = [];
const activeServices: DocumentService[] = [];
const activeServers: Server[] = [];

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map(closeServer));
  await Promise.all(activeServices.splice(0).map((service) => service.close()));
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-mcp-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function listen(app: ReturnType<typeof createApp>): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

function rect(id: string): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId: null,
    children: [],
    x: 10,
    y: 20,
    width: 120,
    height: 80,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#7c5cff',
    stroke: 'transparent',
    strokeWidth: 0,
    cornerRadius: 8,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
  };
}

function textNode(id: string, text: string): TextNode {
  return {
    ...rect(id),
    type: 'text',
    text,
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 400,
    lineHeight: 24,
    textAlign: 'left',
  };
}

function summary(document: ProjectDocument) {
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
      return { ...page, rootIds: [...page.rootIds], flowStart: page.flowStart === true };
    }),
  };
}

function nodeSummary(document: ProjectDocument, nodeId: string) {
  const node = document.nodes[nodeId]!;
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

function reachable(document: ProjectDocument, pageId: string): Set<string> {
  const ids = new Set<string>();
  const pending = [...(document.pages[pageId]?.rootIds ?? [])];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || ids.has(id)) continue;
    const node = document.nodes[id];
    if (node === undefined) continue;
    ids.add(id);
    pending.push(...node.children);
  }
  return ids;
}

function encodeResourceIdentifier(value: string): string | undefined {
  if (!isWellFormedUnicode(value)) return undefined;
  const segments = value.split('/');
  const opaque = value.startsWith('~lf1~') ||
    /%[0-9A-Fa-f]{2}/.test(value) ||
    /[\u0000-\u001f\u007f\\]/u.test(value) ||
    segments.some((segment) => segment === '.' || segment === '..');
  return opaque
    ? `~lf1~${Buffer.from(value, 'utf8').toString('base64url')}`
    : encodeURIComponent(value);
}

function textResource(
  content: { text: string } | { blob: string },
): string {
  if (!('text' in content)) throw new Error('Expected a text MCP resource');
  return content.text;
}

function clientFor(document = createDefaultDocument('MCP 테스트')): LocalServiceClient & {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
} {
  return {
    get: vi.fn(async (path: string) => {
      if (path === '/api/mcp/summary') return summary(document);
      if (path === '/api/mcp/document') return structuredClone(document);
      throw new Error(`Unexpected GET ${path}`);
    }),
    post: vi.fn(async (path: string, body: unknown) => {
      const input = body as Record<string, unknown>;
      if (path === '/api/mcp/commands/validate') {
        return { revision: document.revision, changedNodeIds: ['mcp-rect'] };
      }
      if (path === '/api/mcp/commands') {
        return { revision: document.revision + 1, changedNodeIds: ['mcp-rect'] };
      }
      if (path === '/api/mcp/nodes/list') {
        const pageId = typeof input.pageId === 'string' ? input.pageId : undefined;
        const parentId = typeof input.parentId === 'string' ? input.parentId : undefined;
        const types = Array.isArray(input.types) ? new Set(input.types) : undefined;
        let ids = parentId === undefined
          ? Object.keys(document.nodes)
          : [...(document.nodes[parentId]?.children ?? [])];
        if (pageId !== undefined) {
          const inPage = reachable(document, pageId);
          ids = ids.filter((id) => inPage.has(id));
        }
        return {
          revision: document.revision,
          nodes: ids.filter((id) => types === undefined || types.has(document.nodes[id]?.type))
            .map((id) => nodeSummary(document, id)),
        };
      }
      if (path === '/api/mcp/resources/list') {
        return {
          revision: document.revision,
          resources: [
            {
              uri: 'localframe://document/current',
              name: 'current-document',
              title: '현재 LocalFrame 문서',
              mimeType: 'application/json',
            },
            ...document.pageOrder.flatMap((pageId) => {
              const encodedId = encodeResourceIdentifier(pageId);
              return encodedId === undefined ? [] : [{
                uri: `localframe://pages/${encodedId}`,
                name: document.pages[pageId]?.name ?? pageId,
                title: 'LocalFrame 페이지',
                mimeType: 'application/json',
              }];
            }),
            ...Object.values(document.nodes).flatMap((node) => {
              const encodedId = encodeResourceIdentifier(node.id);
              return encodedId === undefined ? [] : [{
                uri: `localframe://nodes/${encodedId}`,
                name: node.name || node.id,
                title: 'LocalFrame 노드',
                description: node.type,
                mimeType: 'application/json',
              }];
            }),
          ],
        };
      }
      if (path === '/api/mcp/nodes/get') {
        const nodeId = String(input.nodeId);
        return { revision: document.revision, node: structuredClone(document.nodes[nodeId]) };
      }
      if (path === '/api/mcp/pages/get') {
        const pageId = String(input.pageId);
        const page = document.pages[pageId]!;
        return {
          revision: document.revision,
          page: structuredClone(page),
          nodes: [...reachable(document, pageId)].map((id) => structuredClone(document.nodes[id]!)),
        };
      }
      if (path === '/api/mcp/export') {
        return {
          id: 'a'.repeat(32),
          format: 'svg',
          mimeType: 'image/svg+xml',
          size: 128,
          relativePath: `exports/${'a'.repeat(32)}.svg`,
          url: `/api/exports/${'a'.repeat(32)}`,
          lossWarnings: [],
        };
      }
      throw new Error(`Unexpected POST ${path}: ${JSON.stringify(body)}`);
    }),
  };
}

describe('LocalFrame MCP tools', () => {
  it('normalizes malformed legacy page roots in a compact summary response', async () => {
    const document = createDefaultDocument('Legacy summary roots');
    const invalidRoot = 'legacy-root-\uD800';
    document.pages['page-product']!.rootIds.push(invalidRoot);

    const result = await createMcpTools(clientFor(document)).getDocumentSummary({});

    expect(result.pages.find((page) => page.id === 'page-product')?.rootIds).toEqual([
      'frame-product',
    ]);
    expect(result.nodeCount).toBe(2);
  });

  it.each(['\uD800', '\uDC00'])(
    'rejects an isolated surrogate ID as typed tool input before HTTP',
    async (invalidId) => {
      const client = clientFor();
      const tools = createMcpTools(client);

      await expect(tools.applyCommands({
        expectedRevision: 0,
        operations: [{ type: 'createNode', pageId: 'page-product', node: rect(invalidId) }],
      })).rejects.toMatchObject({ code: 'INVALID_TOOL_INPUT' });
      expect(client.post).not.toHaveBeenCalled();
    },
  );

  it('aligns single-node and serialized command payload limits before HTTP', async () => {
    expect(publicAtomicCommandSchema.safeParse({
      type: 'createNode',
      pageId: 'page-product',
      node: textNode('too-long', 'x'.repeat(100_001)),
    }).success).toBe(false);

    const client = clientFor();
    const operations = Array.from({ length: 11 }, (_value, index) => ({
      type: 'createNode' as const,
      pageId: 'page-product',
      node: textNode(`payload-${index}`, 'x'.repeat(100_000)),
    }));
    expect(Buffer.byteLength(JSON.stringify({ expectedRevision: 0, command: {
      type: 'batch', operations,
    } }))).toBeGreaterThan(MAX_PUBLIC_COMMAND_REQUEST_BYTES);

    await expect(createMcpTools(client).applyCommands({
      expectedRevision: 0,
      operations,
    })).rejects.toMatchObject({
      code: 'INVALID_TOOL_INPUT',
      details: expect.objectContaining({ maxBytes: MAX_PUBLIC_COMMAND_REQUEST_BYTES }),
    });
    expect(client.post).not.toHaveBeenCalled();
  });

  it('summarizes the current document and filters nodes without exposing a file path', async () => {
    const document = createDefaultDocument('MCP 문서');
    document.nodes['rect-a'] = { ...rect('rect-a'), parentId: 'frame-product' };
    document.nodes['frame-product']!.children.push('rect-a');
    const client = clientFor(document);
    const tools = createMcpTools(client);

    await expect(tools.getDocumentSummary({})).resolves.toMatchObject({
      id: document.id,
      name: 'MCP 문서',
      revision: 0,
      pageCount: 2,
      nodeCount: 3,
    });
    const listed = await tools.listNodes({ pageId: 'page-product', types: ['rect'] });

    expect(listed.nodes).toEqual([
      expect.objectContaining({ id: 'rect-a', type: 'rect', parentId: 'frame-product' }),
    ]);
    expect(JSON.stringify(listed)).not.toMatch(/[A-Z]:\\|workspace-data/i);
    expect(client.get).toHaveBeenCalledWith('/api/mcp/summary');
    expect(client.post).toHaveBeenCalledWith('/api/mcp/nodes/list', {
      pageId: 'page-product',
      types: ['rect'],
    });
    expect(client.get).not.toHaveBeenCalledWith('/api/document');
  });

  it('applies commands through the same revisioned HTTP endpoint', async () => {
    const client = clientFor();
    const tools = createMcpTools(client);

    const result = await tools.applyCommands({
      expectedRevision: 0,
      idempotencyKey: 'test-create-1',
      operations: [{ type: 'createNode', pageId: 'page-product', node: rect('mcp-rect') }],
    });

    expect(result).toMatchObject({ revision: 1, changedNodeIds: ['mcp-rect'] });
    expect(client.post).toHaveBeenCalledWith('/api/mcp/commands', {
      expectedRevision: 0,
      command: expect.objectContaining({ type: 'createNode' }),
      idempotencyKey: 'test-create-1',
    });
  });

  it('validates dry-run commands over HTTP without committing', async () => {
    const client = clientFor();
    const tools = createMcpTools(client);

    const result = await tools.applyCommands({
      expectedRevision: 0,
      dryRun: true,
      operations: [{ type: 'createNode', pageId: 'page-product', node: rect('mcp-rect') }],
    });

    expect(result).toEqual({ dryRun: true, revision: 0, changedNodeIds: ['mcp-rect'] });
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.post).toHaveBeenCalledWith('/api/mcp/commands/validate', expect.any(Object));
  });

  it('returns the cached result for the same idempotency request and rejects key reuse', async () => {
    const client = clientFor();
    const tools = createMcpTools(client);
    const input = {
      expectedRevision: 0,
      idempotencyKey: 'same-key',
      operations: [{ type: 'createNode' as const, pageId: 'page-product', node: rect('mcp-rect') }],
    };

    const first = await tools.applyCommands(input);
    const second = await tools.applyCommands(input);

    expect(second).toEqual(first);
    expect(client.post).toHaveBeenCalledTimes(1);
    await expect(tools.applyCommands({
      ...input,
      operations: [{ type: 'createNode', pageId: 'page-product', node: rect('different') }],
    })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it.each([
    ['export_document', () => createMcpTools(clientFor()).exportDocument({ format: 'svg', path: 'C:\\outside.svg' })],
    ['apply_commands script', () => createMcpTools(clientFor()).applyCommands({ expectedRevision: 0, operations: [], script: 'process.exit()' })],
    ['apply_commands url', () => createMcpTools(clientFor()).applyCommands({ expectedRevision: 0, operations: [], url: 'https://evil.test' })],
    ['apply_commands token', () => createMcpTools(clientFor()).applyCommands({ expectedRevision: 0, operations: [], token: 'secret' })],
  ])('rejects arbitrary paths, URLs, scripts, and raw tokens: %s', async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ code: 'INVALID_TOOL_INPUT' });
  });

  it('exports only through the service and uses the current revision', async () => {
    const client = clientFor();
    const tools = createMcpTools(client);

    const result = await tools.exportDocument({ pageId: 'page-product', format: 'svg' });

    expect(result).toMatchObject({
      id: 'a'.repeat(32),
      format: 'svg',
      resourceUri: `localframe://exports/${'a'.repeat(32)}`,
    });
    expect(client.post).toHaveBeenCalledWith('/api/mcp/export', {
      pageId: 'page-product',
      format: 'svg',
    });
  });

  it('maps malformed service payloads to a structured response error', async () => {
    const client = clientFor();
    client.post.mockResolvedValueOnce({ revision: 'not-a-number', token: 'must-not-leak' });

    await expect(createMcpTools(client).applyCommands({
      expectedRevision: 0,
      operations: [{ type: 'createNode', pageId: 'page-product', node: rect('mcp-rect') }],
    })).rejects.toMatchObject({
      code: 'INVALID_SERVICE_RESPONSE',
      message: expect.stringMatching(/[가-힣]/),
    });
  });
});

describe('MCP dry-run service boundary', () => {
  it('keeps public command parity for start-frame and instance root override commands over real loopback', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('Public command parity');
    const source = initial.nodes['frame-product']!;
    const component: ComponentNode = {
      ...structuredClone(source),
      id: 'component-card',
      type: 'component',
      name: 'Card',
      componentKey: 'card',
      children: [],
      autoLayout: null,
    };
    const instance: InstanceNode = {
      ...rect('instance-card'),
      type: 'instance',
      name: 'Card instance',
      x: 420,
      componentId: component.id,
      children: [],
      overrides: {},
      rootOverrides: {},
    };
    initial.nodes[component.id] = component;
    initial.nodes[instance.id] = instance;
    initial.pages['page-product']!.rootIds.push(component.id, instance.id);
    const service = new DocumentService(new JsonRepository(directory), initial);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));

    const startResponse = await fetch(`${baseUrl}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        command: {
          type: 'updatePage',
          pageId: 'page-product',
          patch: { flowStartNodeId: 'frame-product' },
        },
      }),
    });
    expect(startResponse.status).toBe(200);

    const tools = createMcpTools(new HttpLocalServiceClient(baseUrl));
    await expect(tools.applyCommands({
      expectedRevision: 1,
      operations: [{
        type: 'updateNode',
        nodeId: instance.id,
        patch: {
          rootOverrides: {
            width: 260,
            height: 144,
            fill: '#123456',
            stroke: '#abcdef',
            strokeWidth: 3,
            opacity: 0.75,
            cornerRadius: 18,
            visible: false,
          },
        },
      }],
    })).resolves.toMatchObject({ revision: 2 });

    expect(service.getDocument()).toMatchObject({
      revision: 2,
      pages: { 'page-product': { flowStartNodeId: 'frame-product' } },
      nodes: {
        [instance.id]: {
          rootOverrides: {
            width: 260,
            height: 144,
            fill: '#123456',
            stroke: '#abcdef',
            strokeWidth: 3,
            opacity: 0.75,
            cornerRadius: 18,
            visible: false,
          },
        },
      },
    });
  });

  it('keeps new public command fields strict and bounded', () => {
    expect(publicAtomicCommandSchema.safeParse({
      type: 'updatePage',
      pageId: 'page-product',
      patch: { flowStartNodeId: null },
    }).success).toBe(true);
    expect(publicAtomicCommandSchema.safeParse({
      type: 'updatePage',
      pageId: 'page-product',
      patch: { flowStartNodeId: 'frame-product', unknown: true },
    }).success).toBe(false);
    expect(publicAtomicCommandSchema.safeParse({
      type: 'updateNode',
      nodeId: 'instance-card',
      patch: { rootOverrides: { fill: 'x'.repeat(1_025) } },
    }).success).toBe(false);
    expect(publicAtomicCommandSchema.safeParse({
      type: 'updateNode',
      nodeId: 'instance-card',
      patch: { rootOverrides: { width: -1 } },
    }).success).toBe(false);
    expect(publicAtomicCommandSchema.safeParse({
      type: 'updateNode',
      nodeId: 'instance-card',
      patch: { rootOverrides: { width: 100, unknown: true } },
    }).success).toBe(false);
  });

  it('validates through the service without revision, history, SSE, or persistence changes', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const initial = createDefaultDocument('MCP dry-run');
    await repository.save(initial);
    const service = new DocumentService(repository, initial, { persistenceDelayMs: 60_000 });
    activeServices.push(service);
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    const app = createApp({ service });
    const command = { type: 'createNode' as const, pageId: 'page-product', node: rect('dry-rect') };

    const preview = await request(app).post('/api/commands/validate').send({
      expectedRevision: 0,
      command,
    });

    expect(preview.status).toBe(200);
    expect(preview.body).toEqual({ revision: 0, changedNodeIds: ['dry-rect'] });
    expect(service.getDocument()).toMatchObject({ revision: 0 });
    expect(service.getDocument().nodes['dry-rect']).toBeUndefined();
    expect(service.canUndo()).toBe(false);
    expect(service.canRedo()).toBe(false);
    expect(events).toEqual([{
      revision: 0,
      changedNodeIds: [],
      kind: 'snapshot',
      canUndo: false,
      canRedo: false,
    }]);
    await service.flush();
    await expect(repository.load()).resolves.toMatchObject({ revision: 0 });

    const committed = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command,
    });
    expect(committed.status).toBe(200);
    expect(committed.body).toMatchObject({ revision: 1, changedNodeIds: ['dry-rect'] });
  });

  it('rejects stale and invalid dry-runs without changing service state', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('MCP invalid dry-run'),
    );
    activeServices.push(service);
    const app = createApp({ service });

    const stale = await request(app).post('/api/commands/validate').send({
      expectedRevision: 9,
      command: { type: 'updateNode', nodeId: 'frame-product', patch: { x: 42 } },
    });
    const invalid = await request(app).post('/api/commands/validate').send({
      expectedRevision: 0,
      command: { type: 'updateNode', nodeId: 'frame-product', patch: { script: 'evil()' } },
    });

    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: 'REVISION_CONFLICT', currentRevision: 0 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error).toBe('COMMAND_VALIDATION_ERROR');
    expect(service.getDocument()).toMatchObject({ revision: 0 });
    expect(service.canUndo()).toBe(false);
  });

  it('serializes dry-runs with commits so revision checks use queue order', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('MCP dry-run race'),
    );
    activeServices.push(service);

    const previewFirst = service.validateCommand(
      { type: 'createNode', pageId: 'page-product', node: rect('preview-only') },
      0,
    );
    const commitSecond = service.execute(
      { type: 'createNode', pageId: 'page-product', node: rect('committed') },
      0,
    );

    await expect(previewFirst).resolves.toEqual({
      revision: 0,
      changedNodeIds: ['preview-only'],
    });
    await expect(commitSecond).resolves.toMatchObject({ revision: 1 });
    expect(service.getDocument().nodes['preview-only']).toBeUndefined();
    expect(service.getDocument().nodes.committed).toMatchObject({ id: 'committed' });

    const commitFirst = service.execute(
      { type: 'updateNode', nodeId: 'committed', patch: { x: 88 } },
      1,
    );
    const stalePreviewSecond = service.validateCommand(
      { type: 'updateNode', nodeId: 'committed', patch: { x: 99 } },
      1,
    );

    await expect(commitFirst).resolves.toMatchObject({ revision: 2 });
    await expect(stalePreviewSecond).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
      currentRevision: 2,
    });
    expect(service.getDocument().nodes.committed).toMatchObject({ x: 88 });
  });
});

describe('MCP compact service boundary', () => {
  it('normalizes compact summaries and types unsupported legacy identifiers', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('Legacy compact projection');
    initial.nodes['frame-complete']!.name = 'n'.repeat(1_025);
    const service = new DocumentService(new JsonRepository(directory), initial);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const tools = createMcpTools(new HttpLocalServiceClient(baseUrl));

    const listed = await tools.listNodes({ pageId: 'page-complete' });
    expect(listed.nodes[0]?.name).toBe('n'.repeat(1_024));

    const legacyId = 'legacy-'.repeat(50);
    const legacy = service.getDocument();
    legacy.nodes[legacyId] = { ...rect(legacyId), parentId: 'frame-product' };
    legacy.nodes['frame-product']!.children.push(legacyId);
    const legacyService = new DocumentService(new JsonRepository(directory), legacy);
    activeServices.push(legacyService);
    const legacyBaseUrl = await listen(createApp({ service: legacyService }));
    await expect(createMcpTools(new HttpLocalServiceClient(legacyBaseUrl)).listNodes({
      pageId: 'page-product',
    })).rejects.toMatchObject({ code: 'MCP_RESPONSE_TOO_LARGE' });
  });

  it('evicts the least-recent idempotency result instead of exhausting the service', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Idempotency retention'),
      { mcpIdempotencyEntries: 2 },
    );
    activeServices.push(service);
    const firstCommand = {
      type: 'updateNode' as const,
      nodeId: 'frame-product',
      patch: { name: 'one' },
    };
    await service.executeMcp(
      firstCommand,
      0,
      'key-one',
    );
    await service.executeMcp(
      { type: 'updateNode', nodeId: 'frame-product', patch: { name: 'two' } },
      1,
      'key-two',
    );
    const thirdCommand = {
      type: 'updateNode' as const,
      nodeId: 'frame-product',
      patch: { name: 'three' },
    };
    const third = await service.executeMcp(thirdCommand, 2, 'key-three');

    expect(third.revision).toBe(3);
    await expect(service.executeMcp(thirdCommand, 2, 'key-three')).resolves.toEqual(third);
    await expect(service.executeMcp(firstCommand, 0, 'key-one')).rejects.toMatchObject({
      code: 'REVISION_CONFLICT',
      currentRevision: 3,
    });
    expect(service.getDocument().revision).toBe(3);
  });

  it('bounds legacy changed-node identifiers without hiding a successful commit', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('Legacy changed node IDs');
    const legacyId = 'legacy-'.repeat(50);
    initial.nodes[legacyId] = { ...rect(legacyId), parentId: 'frame-product' };
    initial.nodes['frame-product']!.children.push(legacyId);
    const service = new DocumentService(new JsonRepository(directory), initial);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const tools = createMcpTools(new HttpLocalServiceClient(baseUrl));

    const command = {
      expectedRevision: 0,
      idempotencyKey: 'legacy-layout-result',
      operations: [{
        type: 'updateNode',
        nodeId: 'frame-product',
        patch: {
          autoLayout: {
            direction: 'vertical',
            paddingTop: 10,
            paddingRight: 10,
            paddingBottom: 10,
            paddingLeft: 10,
            gap: 10,
            mainAxisAlignment: 'start',
            crossAxisAlignment: 'start',
          },
        },
      }],
    };
    const preview = await tools.applyCommands({ ...command, dryRun: true });

    expect(preview).toMatchObject({
      dryRun: true,
      revision: 0,
      changedNodeIdsTruncated: true,
      changedNodeCount: expect.any(Number),
    });
    expect(preview.changedNodeIds).not.toContain(legacyId);
    expect(service.getDocument().revision).toBe(0);

    const result = await tools.applyCommands(command);

    expect(result).toMatchObject({
      dryRun: false,
      revision: 1,
      changedNodeIdsTruncated: true,
      changedNodeCount: expect.any(Number),
    });
    expect(result.changedNodeIds).not.toContain(legacyId);
    const retried = await createMcpTools(new HttpLocalServiceClient(baseUrl))
      .applyCommands(command);
    expect(retried).toEqual(result);
    expect(service.getDocument().revision).toBe(1);
  });

  it('keeps mutations unambiguous for documents near the canonical response cap', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('Large MCP document');
    initial.nodes['large-legacy-text'] = textNode(
      'large-legacy-text',
      'x'.repeat(7 * 1024 * 1024),
    );
    initial.pages['page-product']!.rootIds.push('large-legacy-text');
    const service = new DocumentService(new JsonRepository(directory), initial, {
      persistenceDelayMs: 60_000,
    });
    activeServices.push(service);
    const assetStore = new AssetStore(directory);
    const exporter = new Exporter(directory, assetStore);
    const baseUrl = await listen(createApp({ service, assetStore, exporter }));
    const firstProcess = createMcpTools(new HttpLocalServiceClient(baseUrl));

    await expect(firstProcess.getDocumentSummary({})).resolves.toMatchObject({
      revision: 0,
      nodeCount: 3,
    });
    await expect(firstProcess.listNodes({ pageId: 'page-complete' })).resolves.toMatchObject({
      revision: 0,
      nodes: [expect.objectContaining({ id: 'frame-complete' })],
    });
    await expect(firstProcess.getNode({ nodeId: 'frame-complete' })).resolves.toMatchObject({
      node: { id: 'frame-complete' },
    });
    await expect(firstProcess.getPage('page-complete')).resolves.toMatchObject({
      page: { id: 'page-complete' },
    });

    const command = {
      expectedRevision: 0,
      idempotencyKey: 'large-document-command',
      operations: [{
        type: 'updateNode' as const,
        nodeId: 'frame-complete',
        patch: { name: 'Committed once' },
      }],
    };
    const committed = await firstProcess.applyCommands(command);
    expect(committed).toEqual({
      dryRun: false,
      revision: 1,
      changedNodeIds: ['frame-complete'],
    });

    const retryFromNewProcess = createMcpTools(new HttpLocalServiceClient(baseUrl));
    await expect(retryFromNewProcess.applyCommands(command)).resolves.toEqual(committed);
    const conflictingProcess = createMcpTools(new HttpLocalServiceClient(baseUrl));
    await expect(conflictingProcess.applyCommands({
      ...command,
      operations: [{
        type: 'updateNode',
        nodeId: 'frame-complete',
        patch: { name: 'Must not commit' },
      }],
    })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(service.getDocument()).toMatchObject({
      revision: 1,
      nodes: { 'frame-complete': { name: 'Committed once' } },
    });
    await expect(retryFromNewProcess.exportDocument({
      pageId: 'page-complete',
      format: 'svg',
    })).resolves.toMatchObject({
      format: 'svg',
      resourceUri: expect.stringMatching(/^localframe:\/\/exports\/[a-f0-9]{32}$/),
    });
  }, 30_000);

  it('returns a typed 413 before parsing an oversized JSON command body', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Oversized MCP request'),
    );
    activeServices.push(service);
    const app = createApp({ service });
    const operations = Array.from({ length: 11 }, (_value, index) => ({
      type: 'createNode' as const,
      pageId: 'page-product',
      node: textNode(`oversized-${index}`, 'x'.repeat(100_000)),
    }));

    const response = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command: { type: 'batch', operations },
    });

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      error: 'PAYLOAD_TOO_LARGE',
      message: expect.any(String),
      maxBytes: MAX_PUBLIC_COMMAND_REQUEST_BYTES,
    });
    expect(service.getDocument().revision).toBe(0);
  });
});

describe('HTTP Local Document Service client', () => {
  it('rejects non-loopback service URLs before any request', () => {
    expect(() => new HttpLocalServiceClient('https://evil.test:4310')).toThrowError(
      expect.objectContaining({ code: 'INVALID_SERVICE_URL' }),
    );
    expect(() => new HttpLocalServiceClient('http://127.0.0.1:4310/api?token=secret')).toThrowError(
      expect.objectContaining({ code: 'INVALID_SERVICE_URL' }),
    );
  });

  it('maps connection failures to a structured actionable service error', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const client = new HttpLocalServiceClient('http://127.0.0.1:4310', {
      fetch: fetchMock as typeof fetch,
      timeoutMs: 50,
    });

    await expect(client.get('/api/document')).rejects.toEqual(
      expect.objectContaining({
        code: 'SERVICE_UNAVAILABLE',
        details: expect.objectContaining({ startCommand: 'npm run dev' }),
      }),
    );
  });

  it('uses npm start recovery guidance for the built production MCP client', async () => {
    expect(mcpRecoveryStartCommand('file:///workspace/dist-server/server/mcp.js')).toBe('npm start');
    expect(mcpRecoveryStartCommand('file:///workspace/server/mcp.ts')).toBe('npm run dev');
    const client = new HttpLocalServiceClient('http://127.0.0.1:4310', {
      fetch: vi.fn(async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
      timeoutMs: 50,
      startCommand: 'npm start',
    });

    await expect(client.get('/api/document')).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: { startCommand: 'npm start' },
    });
  });

  it.each([
    ['REVISION_CONFLICT', 409],
    ['PERSISTENCE_FAILED', 503],
    ['WORKSPACE_QUOTA_EXCEEDED', 507],
    ['NODE_NOT_FOUND', 404],
    ['PAGE_NOT_FOUND', 404],
    ['NODE_LOCKED', 423],
    ['INVALID_EXPORT', 400],
    ['EXPORT_LIMIT_EXCEEDED', 413],
    ['EXPORT_TOO_LARGE', 413],
    ['EXPORT_NOT_FOUND', 404],
    ['EXPORT_ABORTED', 499],
  ] as const)('preserves typed %s errors and sends the fixed MCP client header', async (code, status) => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('X-LocalFrame-Client')).toBe('mcp');
      return new Response(JSON.stringify({ error: code }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const client = new HttpLocalServiceClient('http://127.0.0.1:4310', {
      fetch: fetchMock as typeof fetch,
    });

    await expect(client.post('/api/mcp/commands', {})).rejects.toMatchObject({ code });
  });

  it('preserves a reducer command code through the real loopback service', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Typed reducer error'),
    );
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const tools = createMcpTools(new HttpLocalServiceClient(baseUrl));

    await expect(tools.applyCommands({
      expectedRevision: 0,
      operations: [{ type: 'deleteNode', nodeId: 'missing-node' }],
    })).rejects.toMatchObject({
      code: 'NODE_NOT_FOUND',
      details: { status: 404, serviceCode: 'NODE_NOT_FOUND' },
    });
    expect(service.getDocument().revision).toBe(0);
  });

  it('times out while reading a stalled response body', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    const client = new HttpLocalServiceClient('http://127.0.0.1:4310', {
      fetch: vi.fn(async () => new Response(stalled, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
      timeoutMs: 100,
    });

    const outcome = await Promise.race([
      client.get('/api/document').catch((error: unknown) => error),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 300)),
    ]);

    expect(outcome).not.toBe('HUNG');
    expect(outcome).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      details: expect.objectContaining({ startCommand: 'npm run dev' }),
    });
  });

  it('rejects an oversized declared response before allocating it', async () => {
    const client = new HttpLocalServiceClient('http://127.0.0.1:4310', {
      fetch: vi.fn(async () => new Response('{}', {
        status: 200,
        headers: { 'Content-Length': String(12 * 1024 * 1024 + 1) },
      })) as typeof fetch,
    });

    await expect(client.get('/api/document')).rejects.toMatchObject({
      code: 'INVALID_SERVICE_RESPONSE',
    });
  });

  it('exposes typed tool errors without including secret request bodies', () => {
    const error = new McpToolError('INVALID_TOOL_INPUT', '잘못된 입력입니다.', { field: 'token' });
    expect(error).toMatchObject({ code: 'INVALID_TOOL_INPUT' });
    expect(JSON.stringify(error)).not.toContain('secret');
  });
});

describe('MCP protocol registration', () => {
  it('resumes a late resource page from its direct page source index', async () => {
    const directory = await temporaryDirectory();
    const document = createDefaultDocument('Direct resource continuation');
    for (let index = 0; index < 1_020; index += 1) {
      const pageId = `empty-page-${index}`;
      document.pageOrder.push(pageId);
      document.pages[pageId] = { id: pageId, name: pageId, rootIds: [] };
    }
    const service = new DocumentService(new JsonRepository(directory), document);
    activeServices.push(service);
    const first = service.listMcpResources();
    expect(first.nextCursor).toEqual(expect.any(String));

    const internal = service as unknown as { document: ProjectDocument };
    const pageReads: number[] = [];
    internal.document.pages = new Proxy(internal.document.pages, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          const match = /^empty-page-(\d+)$/.exec(property);
          if (match?.[1] !== undefined) pageReads.push(Number(match[1]));
        }
        return Reflect.get(target, property, receiver) as ProjectDocument['pages'][string];
      },
    });

    const second = service.listMcpResources({ cursor: first.nextCursor });

    expect(second.resources).toHaveLength(500);
    expect(pageReads[0]).toBe(497);
    expect(pageReads).not.toContain(0);
  });

  it('uses one atomic resource page endpoint and returns a typed stale cursor after mutation', async () => {
    const directory = await temporaryDirectory();
    const document = createDefaultDocument('Atomic resources');
    for (let index = 0; index < 520; index += 1) {
      const pageId = `empty-page-${index}`;
      document.pageOrder.push(pageId);
      document.pages[pageId] = { id: pageId, name: pageId, rootIds: [] };
    }
    const service = new DocumentService(new JsonRepository(directory), document);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const serviceFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl, {
      fetch: serviceFetch as typeof fetch,
    }));
    const client = new Client({ name: 'localframe-atomic-resource-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      serviceFetch.mockClear();
      const first = await client.listResources();
      expect(first.resources).toHaveLength(500);
      expect(first.resources.slice(0, 3).map((resource) => resource.uri)).toEqual([
        'localframe://document/current',
        'localframe://pages/page-product',
        'localframe://pages/page-complete',
      ]);
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(serviceFetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
        '/api/mcp/resources/list',
      ]);

      await service.execute({
        type: 'updateNode',
        nodeId: 'frame-product',
        patch: { x: 42 },
      }, 0);
      const staleError = await client.listResources({ cursor: first.nextCursor }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(staleError).toMatchObject({
        code: ErrorCode.InvalidRequest,
        data: {
          code: 'STALE_MCP_RESOURCE_CURSOR',
          details: { status: 409, serviceCode: 'STALE_MCP_RESOURCE_CURSOR' },
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('reads a designated prototype start page through the real MCP resource contract', async () => {
    const directory = await temporaryDirectory();
    const document = createDefaultDocument('Designated start resource');
    document.pages['page-product']!.flowStartNodeId = 'frame-product';
    const service = new DocumentService(new JsonRepository(directory), document);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl));
    const client = new Client({ name: 'localframe-page-resource-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const resource = await client.readResource({
        uri: 'localframe://pages/page-product',
      });

      expect(JSON.parse(textResource(resource.contents[0]!))).toMatchObject({
        revision: 0,
        page: {
          id: 'page-product',
          flowStartNodeId: 'frame-product',
        },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('paginates list_nodes and resource discovery without losing nodes above 500', async () => {
    const directory = await temporaryDirectory();
    const document = createDefaultDocument('Bounded discovery');
    for (let index = 0; index < 499; index += 1) {
      const id = `resource-${index}`;
      document.nodes[id] = rect(id);
      document.pages['page-product']!.rootIds.push(id);
    }
    const service = new DocumentService(new JsonRepository(directory), document);
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl));
    const client = new Client({ name: 'localframe-bounded-resource-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listResources();
      expect(listed.nextCursor).toEqual(expect.any(String));
      const nextResources = await client.listResources({ cursor: listed.nextCursor });
      const nodeUris = [...listed.resources, ...nextResources.resources]
        .filter((resource) => resource.uri.startsWith('localframe://nodes/'))
        .map((resource) => resource.uri);
      expect(new Set(nodeUris).size).toBe(Object.keys(document.nodes).length);
      expect(nodeUris).toContain('localframe://nodes/frame-complete');

      const direct = await client.readResource({ uri: 'localframe://nodes/frame-complete' });
      expect(JSON.parse(textResource(direct.contents[0]!))).toMatchObject({
        node: { id: 'frame-complete' },
      });

      const first = await client.callTool({
        name: 'list_nodes',
        arguments: { limit: 200 },
      });
      expect(first.isError).not.toBe(true);
      expect(first.structuredContent).toMatchObject({
        revision: 0,
        nodes: expect.arrayContaining([expect.objectContaining({ id: 'frame-product' })]),
        nextCursor: expect.any(String),
      });
      expect((first.structuredContent?.nodes as unknown[])).toHaveLength(200);
      expect(
        (first.structuredContent?.nodes as Array<{ id: string }>).slice(0, 2).map((node) => node.id),
      ).toEqual(['frame-product', 'resource-0']);
      const second = await client.callTool({
        name: 'list_nodes',
        arguments: { limit: 200, cursor: first.structuredContent?.nextCursor },
      });
      expect(second.isError).not.toBe(true);
      expect(second.structuredContent).toMatchObject({ revision: 0, nextCursor: expect.any(String) });
      const firstIds = new Set(
        (first.structuredContent?.nodes as Array<{ id: string }>).map((node) => node.id),
      );
      expect(
        (second.structuredContent?.nodes as Array<{ id: string }>).every((node) => !firstIds.has(node.id)),
      ).toBe(true);

      const invalidCursor = await client.callTool({
        name: 'list_nodes',
        arguments: { limit: 200, cursor: `${String(first.structuredContent?.nextCursor)}tampered` },
      });
      expect(invalidCursor.isError).toBe(true);
      expect(invalidCursor.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining('INVALID_MCP_CURSOR') }),
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('surfaces missing MCP resources as protocol errors with safe structured details', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Resource error semantics'),
    );
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl));
    const client = new Client({ name: 'localframe-resource-error-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await expect(client.readResource({ uri: 'localframe://nodes/missing-node' })).rejects.toMatchObject({
        data: expect.objectContaining({
          code: 'MCP_RESOURCE_NOT_FOUND',
          details: expect.objectContaining({ status: 404 }),
        }),
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('normalizes malformed legacy page roots over real loopback without aborting resources', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Legacy page roots'),
    );
    activeServices.push(service);
    const legacy = service.getDocument();
    const emojiId = 'emoji-😀';
    const koreanId = '한글-root';
    const invalidRoot = 'legacy-root-\uD800';
    legacy.nodes[emojiId] = rect(emojiId);
    legacy.nodes[koreanId] = rect(koreanId);
    legacy.pages['page-product']!.rootIds.push(emojiId, koreanId, invalidRoot);
    (service as unknown as { document: ProjectDocument }).document = legacy;
    const baseUrl = await listen(createApp({ service }));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl));
    const client = new Client({ name: 'localframe-legacy-root-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const summaryResult = await client.callTool({
        name: 'get_document_summary',
        arguments: {},
      });
      expect(summaryResult.isError).not.toBe(true);
      expect(summaryResult.structuredContent).toMatchObject({ nodeCount: 4 });
      const productPage = (
        summaryResult.structuredContent as { pages: Array<{ id: string; rootIds: string[] }> }
      ).pages.find((page) => page.id === 'page-product');
      expect(productPage?.rootIds).toEqual(['frame-product', emojiId, koreanId]);

      const listed = await client.listResources();
      expect(listed.resources.map((resource) => resource.uri)).toEqual(expect.arrayContaining([
        `localframe://nodes/${encodeURIComponent(emojiId)}`,
        `localframe://nodes/${encodeURIComponent(koreanId)}`,
      ]));
      expect(listed.resources.map((resource) => resource.name)).not.toContain(invalidRoot);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('round-trips every listed public ID through the real loopback adapter', async () => {
    const directory = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(directory),
      createDefaultDocument('Opaque resource IDs'),
    );
    activeServices.push(service);
    const baseUrl = await listen(createApp({ service }));
    const server = createLocalFrameMcpServer(new HttpLocalServiceClient(baseUrl));
    const client = new Client({ name: 'localframe-opaque-uri-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const opaqueIds = ['percent%2Fid', '..', 'folder/../node', 'back\\slash'];
    const readableIds = ['emoji-😀', '한글'];
    const ids = [...opaqueIds, ...readableIds];

    try {
      const applied = await client.callTool({
        name: 'apply_commands',
        arguments: {
          expectedRevision: 0,
          operations: ids.map((id) => ({
            type: 'createNode',
            pageId: 'page-product',
            node: rect(id),
          })),
        },
      });
      expect(applied.isError).not.toBe(true);

      const listed = await client.listResources();
      for (const id of ids) {
        const resource = listed.resources.find((candidate) => candidate.name === id);
        if (opaqueIds.includes(id)) {
          expect(resource?.uri).toMatch(/^localframe:\/\/nodes\/~lf1~[A-Za-z0-9_-]+$/);
        } else {
          expect(resource?.uri).toBe(`localframe://nodes/${encodeURIComponent(id)}`);
        }
        const read = await client.readResource({ uri: resource!.uri });
        expect(JSON.parse(textResource(read.contents[0]!))).toMatchObject({ node: { id } });
      }

      for (const uri of [
        'localframe://nodes/foo%252Fbar',
        'localframe://nodes/..%2Fsecret',
        'localframe://nodes/foo%5C..%5Csecret',
      ]) {
        await expect(client.readResource({ uri })).rejects.toMatchObject({
          data: { code: 'INVALID_TOOL_INPUT' },
        });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('skips a malformed legacy identifier without aborting the resource list', async () => {
    const document = createDefaultDocument('Legacy Unicode IDs');
    const invalidId = 'legacy-\uD800';
    document.nodes[invalidId] = { ...rect(invalidId), parentId: 'frame-product' };
    document.nodes['frame-product']!.children.push(invalidId);
    const server = createLocalFrameMcpServer(clientFor(document));
    const client = new Client({ name: 'localframe-legacy-unicode-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listResources();
      expect(listed.resources.map((resource) => resource.uri)).toContain(
        'localframe://nodes/frame-product',
      );
      expect(listed.resources.map((resource) => resource.name)).not.toContain(invalidId);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects an oversized current document at the canonical startup boundary', async () => {
    const directory = await temporaryDirectory();
    const document = createDefaultDocument('Oversized current resource');
    document.nodes['large-current-text'] = textNode(
      'large-current-text',
      'x'.repeat(13 * 1024 * 1024),
    );
    document.pages['page-product']!.rootIds.push('large-current-text');
    expect(() => new DocumentService(new JsonRepository(directory), document)).toThrowError(
      expect.objectContaining({ code: 'DOCUMENT_LIMIT_EXCEEDED', status: 413 }),
    );
  });

  it('round-trips encoded node IDs exactly once and rejects double encoding or traversal', async () => {
    const document = createDefaultDocument('Encoded IDs');
    const longKoreanId = '한'.repeat(256);
    document.nodes['foo/bar'] = { ...rect('foo/bar'), parentId: 'frame-product' };
    document.nodes['한글'] = { ...rect('한글'), parentId: 'frame-product' };
    document.nodes[longKoreanId] = { ...rect(longKoreanId), parentId: 'frame-product' };
    document.nodes['frame-product']!.children.push('foo/bar', '한글', longKoreanId);
    const serviceClient = clientFor(document);
    const server = createLocalFrameMcpServer(serviceClient);
    const client = new Client({ name: 'localframe-uri-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listResources();
      const slashUri = `localframe://nodes/${encodeURIComponent('foo/bar')}`;
      const koreanUri = `localframe://nodes/${encodeURIComponent('한글')}`;
      const longKoreanUri = `localframe://nodes/${encodeURIComponent(longKoreanId)}`;
      expect(listed.resources.map((resource) => resource.uri)).toEqual(
        expect.arrayContaining([slashUri, koreanUri, longKoreanUri]),
      );

      const slash = await client.readResource({ uri: slashUri });
      const korean = await client.readResource({ uri: koreanUri });
      const longKorean = await client.readResource({ uri: longKoreanUri });
      expect(JSON.parse(textResource(slash.contents[0]!))).toMatchObject({ node: { id: 'foo/bar' } });
      expect(JSON.parse(textResource(korean.contents[0]!))).toMatchObject({ node: { id: '한글' } });
      expect(JSON.parse(textResource(longKorean.contents[0]!))).toMatchObject({
        node: { id: longKoreanId },
      });
      expect(serviceClient.post).toHaveBeenCalledWith('/api/mcp/nodes/get', { nodeId: 'foo/bar' });
      expect(serviceClient.post).toHaveBeenCalledWith('/api/mcp/nodes/get', { nodeId: '한글' });

      for (const uri of [
        'localframe://nodes/foo%252Fbar',
        'localframe://nodes/..%2Fsecret',
        'localframe://nodes/foo%5C..%5Csecret',
      ]) {
        await expect(client.readResource({ uri })).rejects.toMatchObject({
          data: { code: 'INVALID_TOOL_INPUT' },
        });
      }
      expect(serviceClient.post).not.toHaveBeenCalledWith(
        '/api/mcp/nodes/get',
        expect.objectContaining({ nodeId: expect.stringMatching(/%|\.\.|\\/) }),
      );
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('exposes the five core tools and document/page/node resources over MCP', async () => {
    const document = createDefaultDocument('SDK MCP 문서');
    const server = createLocalFrameMcpServer(clientFor(document));
    const client = new Client({ name: 'localframe-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
        'apply_commands',
        'export_document',
        'get_document_summary',
        'get_node',
        'list_nodes',
      ]);
      expect(tools.tools.every((tool) => tool.inputSchema.additionalProperties === false)).toBe(true);

      const summary = await client.callTool({ name: 'get_document_summary', arguments: {} });
      expect(summary.isError).not.toBe(true);
      expect(summary.structuredContent).toMatchObject({ name: 'SDK MCP 문서', revision: 0 });

      const current = await client.readResource({ uri: 'localframe://document/current' });
      expect(JSON.parse(textResource(current.contents[0]!))).toMatchObject({ name: 'SDK MCP 문서' });
      const page = await client.readResource({ uri: 'localframe://pages/page-product' });
      expect(JSON.parse(textResource(page.contents[0]!))).toMatchObject({
        page: { id: 'page-product' },
      });
      const node = await client.readResource({ uri: 'localframe://nodes/frame-product' });
      expect(JSON.parse(textResource(node.contents[0]!))).toMatchObject({
        node: { id: 'frame-product' },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns structured tool errors and does not expose a Figma token import tool', async () => {
    const server = createLocalFrameMcpServer(clientFor());
    const client = new Client({ name: 'localframe-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).not.toContain('import_figma_node');
      const result = await client.callTool({
        name: 'export_document',
        arguments: { format: 'svg', path: 'C:\\outside.svg' },
      });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        expect.objectContaining({ type: 'text', text: expect.stringMatching(/Input validation|unrecognized_keys/) }),
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('serves only opaque export IDs as binary MCP resources', async () => {
    const serviceClient: LocalServiceClient = {
      ...clientFor(),
      readBinary: vi.fn(async () => ({
        mimeType: 'image/svg+xml',
        bytes: new TextEncoder().encode('<svg/>'),
      })),
    };
    const server = createLocalFrameMcpServer(serviceClient);
    const client = new Client({ name: 'localframe-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const id = 'b'.repeat(32);
      const result = await client.readResource({ uri: `localframe://exports/${id}` });
      expect(result.contents[0]).toMatchObject({
        mimeType: 'image/svg+xml',
        blob: Buffer.from('<svg/>').toString('base64'),
      });
      expect(serviceClient.readBinary).toHaveBeenCalledWith(`/api/exports/${id}`);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('keeps the documented silent npm MCP command stdout strictly JSON-RPC', async () => {
    const transport = new StdioClientTransport({
      command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args: ['--silent', 'run', 'mcp'],
      cwd: process.cwd(),
      stderr: 'pipe',
    });
    const transportErrors: string[] = [];
    transport.onerror = (error) => transportErrors.push(error.message);
    const client = new Client({ name: 'localframe-stdio-test', version: '1.0.0' });

    try {
      await client.connect(transport, { timeout: 20_000 });
      const tools = await client.listTools({}, { timeout: 20_000 });
      expect(tools.tools).toHaveLength(5);
      expect(transportErrors).toEqual([]);
    } finally {
      await client.close();
    }
  }, 30_000);
});
