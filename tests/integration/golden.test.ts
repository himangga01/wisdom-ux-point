import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createApp } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService } from '../../server/documentService.js';
import { Exporter } from '../../server/exporter.js';
import { createLocalFrameMcpServer } from '../../server/mcp.js';
import { HttpLocalServiceClient, createMcpTools } from '../../server/mcpTools.js';
import { JsonRepository } from '../../server/repository.js';
import { detachInstance, resolveNode } from '../../src/model/components.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type {
  ComponentNode,
  DocumentCommand,
  InstanceNode,
  ProjectDocument,
  RectNode,
  SceneNode,
  TextNode,
} from '../../src/model/types.js';

const directories: string[] = [];
const services: DocumentService[] = [];
const servers: Server[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-golden-'));
  directories.push(directory);
  return directory;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)));
  });
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

function baseNode(id: string, parentId: string | null) {
  return {
    id,
    name: id,
    parentId,
    children: [] as string[],
    x: 0,
    y: 0,
    width: 120,
    height: 48,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: 'transparent',
    strokeWidth: 0,
    cornerRadius: 8,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
}

function rect(id: string, parentId: string | null): RectNode {
  return { ...baseNode(id, parentId), type: 'rect', fill: '#7c5cff' };
}

function component(id: string): ComponentNode {
  return {
    ...baseNode(id, null),
    type: 'component',
    name: 'Button master',
    width: 180,
    height: 64,
    componentKey: `local/${id}`,
    autoLayout: {
      direction: 'horizontal',
      paddingTop: 12,
      paddingRight: 16,
      paddingBottom: 12,
      paddingLeft: 16,
      gap: 8,
      mainAxisAlignment: 'center',
      crossAxisAlignment: 'center',
    },
    clipContent: true,
  };
}

function label(id: string, parentId: string): TextNode {
  return {
    ...baseNode(id, parentId),
    type: 'text',
    name: 'Label',
    width: 100,
    height: 24,
    fill: '#111827',
    text: 'Master label',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'center',
  };
}

function instance(id: string, componentId: string): InstanceNode {
  return {
    ...baseNode(id, null),
    type: 'instance',
    name: 'Button instance',
    x: 220,
    y: 80,
    width: 180,
    height: 64,
    componentId,
    overrides: { 'master-label': { text: 'Instance label', fill: '#0ea5e9' } },
  };
}

function detachCommand(document: ProjectDocument, instanceId: string): DocumentCommand {
  const detached = detachInstance(document, instanceId);
  const root = detached.nodes[instanceId];
  const page = detached.pages['page-product'];
  if (root === undefined || page === undefined) throw new Error('Detached root is missing');
  const operations: Extract<DocumentCommand, { type: 'batch' }>['operations'] = [
    { type: 'deleteNode', nodeId: instanceId },
  ];
  const append = (node: SceneNode, index?: number): void => {
    operations.push({
      type: 'createNode',
      pageId: page.id,
      node: { ...structuredClone(node), children: [] } as SceneNode,
      ...(index === undefined ? {} : { index }),
    });
    node.children.forEach((childId) => {
      const child = detached.nodes[childId];
      if (child === undefined) throw new Error(`Detached child ${childId} is missing`);
      append(child);
    });
  };
  append(root, page.rootIds.indexOf(instanceId));
  return { type: 'batch', operations };
}

describe('LocalFrame golden integration flow', () => {
  it('persists one canonical document across editor, asset, export, and MCP flows', async () => {
    const workspace = await temporaryDirectory();
    const repository = new JsonRepository(workspace);
    const initial = createDefaultDocument('Golden project');
    expect(initial.pageOrder).toEqual(['page-product', 'page-complete']);

    const service = new DocumentService(repository, initial, { persistenceDelayMs: 60_000 });
    services.push(service);
    const assetStore = new AssetStore(workspace);
    const exporter = new Exporter(workspace, assetStore);
    const app = createApp({ service, assetStore, exporter });

    const created = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command: {
        type: 'createNode',
        pageId: 'page-product',
        node: { ...rect('golden-rect', 'frame-product'), x: 24, y: 32 },
      },
    }).expect(200);
    expect(created.body).toMatchObject({ revision: 1, changedNodeIds: ['golden-rect'] });

    await request(app).post('/api/commands').send({
      expectedRevision: 1,
      command: { type: 'updateNode', nodeId: 'golden-rect', patch: { x: 96, y: 72 } },
    }).expect(200);
    const undone = await request(app).post('/api/history/undo').send({ expectedRevision: 2 }).expect(200);
    expect(undone.body.document.nodes['golden-rect']).toMatchObject({ x: 24, y: 32 });
    const redone = await request(app).post('/api/history/redo').send({ expectedRevision: 3 }).expect(200);
    expect(redone.body.document.nodes['golden-rect']).toMatchObject({ x: 96, y: 72 });

    const layout = await request(app).post('/api/commands').send({
      expectedRevision: 4,
      command: {
        type: 'updateNode',
        nodeId: 'frame-product',
        patch: {
          autoLayout: {
            direction: 'vertical',
            paddingTop: 20,
            paddingRight: 20,
            paddingBottom: 20,
            paddingLeft: 20,
            gap: 12,
            mainAxisAlignment: 'start',
            crossAxisAlignment: 'start',
          },
        },
      },
    }).expect(200);
    expect(layout.body).toMatchObject({ revision: 5 });
    expect(layout.body.document.nodes['golden-rect']).toMatchObject({ x: 20, y: 20 });

    const master = component('component-button');
    const masterLabel = label('master-label', master.id);
    await request(app).post('/api/commands').send({
      expectedRevision: 5,
      command: {
        type: 'batch',
        operations: [
          { type: 'createNode', pageId: 'page-product', node: master },
          { type: 'createNode', pageId: 'page-product', node: masterLabel },
        ],
      },
    }).expect(200);
    const instantiated = await request(app).post('/api/commands').send({
      expectedRevision: 6,
      command: {
        type: 'createNode',
        pageId: 'page-product',
        node: instance('instance-button', master.id),
      },
    }).expect(200);
    const resolved = resolveNode(instantiated.body.document, 'instance-button');
    expect(resolved.children[0]).toMatchObject({ text: 'Instance label', fill: '#0ea5e9' });

    const beforeDetach = service.getDocument();
    const detach = detachCommand(beforeDetach, 'instance-button');
    const detached = await request(app).post('/api/commands').send({
      expectedRevision: 7,
      command: detach,
    }).expect(200);
    expect(detached.body.document.nodes['instance-button']).toMatchObject({ type: 'frame' });
    expect(detached.body.document.nodes['instance-button'].children).toHaveLength(1);

    const unsafeSvg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><script>alert(1)</script><image href="https://evil.test/a.png"/><rect width="40" height="30" fill="#22c55e" onclick="steal()"/></svg>',
    );
    const imported = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '8')
      .field('pageId', 'page-complete')
      .attach('file', unsafeSvg, { filename: 'unsafe.svg', contentType: 'image/svg+xml' })
      .expect(201);
    expect(imported.body).toMatchObject({ revision: 9, nodeId: expect.any(String) });
    expect(imported.body.lossWarnings).not.toHaveLength(0);
    const storedSvg = (await assetStore.read(imported.body.asset.id)).bytes.toString('utf8');
    expect(storedSvg).toContain('<rect');
    expect(storedSvg).not.toMatch(/script|onclick|https:\/\/evil/i);

    const svgExport = await request(app).post('/api/export').send({
      expectedRevision: 9,
      pageId: 'page-product',
      format: 'svg',
    }).expect(201);
    const pngExport = await request(app).post('/api/export').send({
      expectedRevision: 9,
      pageId: 'page-product',
      format: 'png',
    }).expect(201);
    expect(svgExport.body).toMatchObject({ format: 'svg', id: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect(pngExport.body).toMatchObject({ format: 'png', id: expect.stringMatching(/^[a-f0-9]{32}$/) });
    expect((await exporter.read(svgExport.body.id)).bytes.toString('utf8')).toContain('golden-rect');
    expect((await exporter.read(pngExport.body.id)).bytes.subarray(1, 4).toString('ascii')).toBe('PNG');

    const server = app.listen(0, '127.0.0.1');
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP server address');
    const mcp = createMcpTools(
      new HttpLocalServiceClient(`http://127.0.0.1:${address.port}`),
    );
    const appliedByMcp = await mcp.applyCommands({
      expectedRevision: 9,
      idempotencyKey: 'golden-http-command',
      operations: [{ type: 'updateNode', nodeId: 'golden-rect', patch: { fill: '#ef4444' } }],
    });
    expect(appliedByMcp).toEqual({
      dryRun: false,
      revision: 10,
      changedNodeIds: ['golden-rect'],
    });

    await closeServer(server);
    servers.splice(servers.indexOf(server), 1);
    await service.close();
    services.splice(services.indexOf(service), 1);

    const reloaded = await DocumentService.open(new JsonRepository(workspace));
    services.push(reloaded);
    expect(reloaded.getDocument()).toMatchObject({
      revision: 10,
      pageOrder: ['page-product', 'page-complete'],
      nodes: {
        'golden-rect': expect.objectContaining({ fill: '#ef4444' }),
        'instance-button': expect.objectContaining({ type: 'frame' }),
        [imported.body.nodeId]: expect.objectContaining({ type: 'svg' }),
      },
    });
  }, 15_000);

  it('downloads an export resource created through MCP over the loopback service', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('MCP export resource'),
    );
    services.push(service);
    const assetStore = new AssetStore(workspace);
    const exporter = new Exporter(workspace, assetStore);
    const appServer = createApp({ service, assetStore, exporter }).listen(0, '127.0.0.1');
    servers.push(appServer);
    await new Promise<void>((resolve, reject) => {
      appServer.once('listening', resolve);
      appServer.once('error', reject);
    });
    const address = appServer.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');

    const mcpServer = createLocalFrameMcpServer(
      new HttpLocalServiceClient(`http://127.0.0.1:${address.port}`),
    );
    const mcpClient = new Client({ name: 'localframe-loopback-e2e', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      mcpServer.connect(serverTransport),
      mcpClient.connect(clientTransport),
    ]);

    try {
      const exported = await mcpClient.callTool({
        name: 'export_document',
        arguments: { pageId: 'page-product', format: 'svg' },
      });
      expect(exported.isError).not.toBe(true);
      const structured = exported.structuredContent as Record<string, unknown> | undefined;
      const resourceUri = String(structured?.resourceUri);
      expect(resourceUri).toMatch(/^localframe:\/\/exports\/[a-f0-9]{32}$/);

      const downloaded = await mcpClient.readResource({ uri: resourceUri });
      const content = downloaded.contents[0];
      if (content === undefined || !('blob' in content)) throw new Error('Expected binary resource');
      const svg = Buffer.from(content.blob, 'base64').toString('utf8');
      expect(content.mimeType).toBe('image/svg+xml');
      expect(svg).toContain('<svg');
      expect(svg).toContain('frame-product');
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });
});
