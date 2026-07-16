import { get } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp, SseClientRegistry } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService } from '../../server/documentService.js';
import { Exporter } from '../../server/exporter.js';
import { startLocalFrameServer } from '../../server/main.js';
import { JsonRepository } from '../../server/repository.js';
import { WorkspaceStorageCoordinator } from '../../server/storageQuota.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type {
  AssetMetadata,
  ComponentNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  UpdateNodeCommand,
} from '../../src/model/types.js';

const temporaryDirectories: string[] = [];
const activeServices: DocumentService[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-api-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function createHarness() {
  const directory = await temporaryDirectory();
  const repository = new JsonRepository(directory);
  const service = new DocumentService(repository, createDefaultDocument('API 테스트'), {
    persistenceDelayMs: 5,
  });
  activeServices.push(service);
  const app = createApp({
    service,
    development: true,
    editorOrigin: 'http://127.0.0.1:5173',
  });
  return { app, repository, service };
}

function rect(id: string): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId: 'frame-product',
    children: [],
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: '#000000',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
  };
}

function addAssetImage(document: ProjectDocument, asset: AssetMetadata, nodeId: string): void {
  document.assets[asset.id] = asset;
  document.nodes[nodeId] = {
    id: nodeId,
    type: 'image',
    name: nodeId,
    parentId: 'frame-product',
    children: [],
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: 'transparent',
    stroke: 'transparent',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
    assetId: asset.id,
    fit: 'fit',
  };
  document.nodes['frame-product']!.children.push(nodeId);
}

afterEach(async () => {
  await Promise.all(activeServices.splice(0).map((service) => service.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('Local Document Service API', () => {
  it('reserves bounded SSE capacity before headers and releases every lifecycle path', async () => {
    class FakeResponse extends EventEmitter {
      destroyed = false;
      closed = false;
      writableEnded = false;
      write = vi.fn(() => true);
      end = vi.fn(() => { this.writableEnded = true; });
    }
    const registry = new SseClientRegistry({ maxClients: 1 });
    const firstResponse = new FakeResponse();
    const first = registry.add(firstResponse as unknown as import('express').Response);
    expect(first).not.toBeNull();
    expect(registry.add(new FakeResponse() as unknown as import('express').Response)).toBeNull();

    const { service } = await createHarness();
    const rejected = await request(createApp({ service, sseClients: registry }))
      .get('/api/events');
    expect(rejected.status).toBe(503);
    expect(rejected.body).toMatchObject({ error: 'SSE_CAPACITY_EXCEEDED' });
    expect(rejected.headers['content-type']).not.toContain('text/event-stream');

    firstResponse.emit('close');
    const errorResponse = new FakeResponse();
    const afterClose = registry.add(errorResponse as unknown as import('express').Response);
    expect(afterClose).not.toBeNull();
    errorResponse.emit('error', new Error('socket closed'));
    const afterError = registry.add(new FakeResponse() as unknown as import('express').Response);
    expect(afterError).not.toBeNull();
    registry.closeAll();
    expect(registry.add(new FakeResponse() as unknown as import('express').Response)).not.toBeNull();
    registry.closeAll();
  });

  it('coalesces a blocked SSE client to the latest revision and resumes on drain', () => {
    class FakeResponse extends EventEmitter {
      destroyed = false;
      closed = false;
      writableEnded = false;
      write = vi.fn(() => false);
      end = vi.fn(() => { this.writableEnded = true; });
    }
    const response = new FakeResponse();
    const registry = new SseClientRegistry({ blockedTimeoutMs: 1_000, maxPendingBytes: 1_024 });
    const client = registry.add(response as unknown as import('express').Response)!;

    client.send('revision-0');
    client.send('revision-1');
    client.send('revision-2');
    expect(response.write).toHaveBeenCalledTimes(1);
    expect(response.listenerCount('drain')).toBe(1);

    response.write.mockReturnValue(true);
    response.emit('drain');
    expect(response.write.mock.calls.map(([frame]) => frame)).toEqual([
      'revision-0',
      'revision-2',
    ]);
    client.remove();
    expect(response.listenerCount('drain')).toBe(0);
  });

  it('closes an SSE client that stays blocked beyond the bounded policy', async () => {
    class FakeResponse extends EventEmitter {
      destroyed = false;
      closed = false;
      writableEnded = false;
      write = vi.fn(() => false);
      end = vi.fn(() => { this.writableEnded = true; });
    }
    const response = new FakeResponse();
    const registry = new SseClientRegistry({ blockedTimeoutMs: 20, maxPendingBytes: 1_024 });
    const client = registry.add(response as unknown as import('express').Response)!;

    client.send('revision-0');

    await vi.waitFor(() => expect(response.end).toHaveBeenCalledTimes(1), { timeout: 500 });
    expect(response.listenerCount('drain')).toBe(0);
  });

  it('logs unexpected 500s with a safe request ID and no body or error message', async () => {
    const { service } = await createHarness();
    const logger = { error: vi.fn() };
    const exporter = {
      export: vi.fn(async () => { throw new Error('figma-secret-token'); }),
    } as unknown as Exporter;
    const app = createApp({
      service,
      exporter,
      logger,
      requestIdFactory: () => 'req-safe-123',
    });

    const response = await request(app).post('/api/export').send({
      expectedRevision: 0,
      pageId: 'page-product',
      format: 'svg',
      token: 'body-secret-token',
    });

    expect(response.status).toBe(400);
    expect(logger.error).not.toHaveBeenCalled();

    const unexpected = await request(app).post('/api/export').send({
      expectedRevision: 0,
      pageId: 'page-product',
      format: 'svg',
    });
    expect(unexpected.status).toBe(500);
    expect(unexpected.headers['x-request-id']).toBe('req-safe-123');
    expect(unexpected.body).toEqual({ error: 'INTERNAL_ERROR', requestId: 'req-safe-123' });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'req-safe-123',
      method: 'POST',
      route: '/api/export',
      status: 500,
      stack: expect.any(String),
    }));
    expect(JSON.stringify(logger.error.mock.calls)).not.toMatch(/figma-secret-token|body-secret-token/);
  });

  it('returns the current document', async () => {
    const { app } = await createHarness();

    const response = await request(app).get('/api/document');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ revision: 0, name: 'API 테스트' });
  });

  it('exposes typed recovery status without an absolute workspace path', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    await repository.save(createDefaultDocument('Backup'));
    await (await import('node:fs/promises')).writeFile(repository.documentPath, '{broken', 'utf8');
    const service = await DocumentService.open(repository);
    activeServices.push(service);
    const app = createApp({ service });

    const response = await request(app).get('/api/status').expect(200);

    expect(response.body).toMatchObject({
      revision: 0,
      recovery: { state: 'recovered-from-backup' },
    });
    expect(JSON.stringify(response.body)).not.toContain(directory);
  });

  it('executes one command and flushes it through the service repository', async () => {
    const { app, repository, service } = await createHarness();
    const command = {
      type: 'createNode' as const,
      pageId: 'page-product',
      node: rect('rect-api'),
    };

    const response = await request(app)
      .post('/api/commands')
      .send({ expectedRevision: 0, command });
    await service.flush();

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ revision: 1, changedNodeIds: ['rect-api'] });
    expect(response.body.document.nodes['rect-api']).toMatchObject({ id: 'rect-api' });
    await expect(repository.load()).resolves.toMatchObject({ revision: 1 });
  });

  it('does not publish memory, history, SSE, or idempotency when durable save fails', async () => {
    const directory = await temporaryDirectory();
    class FailingRepository extends JsonRepository {
      override async save(): Promise<void> {
        throw new Error('disk unavailable');
      }
    }
    const service = new DocumentService(
      new FailingRepository(directory),
      createDefaultDocument('Durability'),
    );
    activeServices.push(service);
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));

    await expect(service.executeMcp(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 99 } },
      0,
      'durable-key',
    )).rejects.toMatchObject({ code: 'PERSISTENCE_FAILED' });

    expect(service.getDocument()).toMatchObject({ revision: 0 });
    expect(service.getDocument().nodes['frame-product']).not.toMatchObject({ x: 99 });
    expect(service.canUndo()).toBe(false);
    expect(events).toEqual([
      { revision: 0, changedNodeIds: [], kind: 'snapshot', canUndo: false, canRedo: false },
    ]);
    await expect(service.executeMcp(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 99 } },
      0,
      'durable-key',
    )).rejects.toMatchObject({ code: 'PERSISTENCE_FAILED' });
  });

  it('persists a successful response before it can be observed and restarted', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const service = new DocumentService(repository, createDefaultDocument('Restart durable'));
    activeServices.push(service);

    const result = await service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 77 } },
      0,
    );
    const reopened = await DocumentService.open(new JsonRepository(directory));
    activeServices.push(reopened);

    expect(result.revision).toBe(1);
    expect(reopened.getDocument()).toMatchObject({
      revision: 1,
      nodes: { 'frame-product': expect.objectContaining({ x: 77 }) },
    });
  });

  it.each(['\uD800', '\uDC00'])(
    'rejects an isolated surrogate command ID before commit with a typed error',
    async (invalidId) => {
      const { app, service } = await createHarness();

      const response = await request(app).post('/api/commands').send({
        expectedRevision: 0,
        command: {
          type: 'createNode',
          pageId: 'page-product',
          node: rect(invalidId),
        },
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: 'COMMAND_VALIDATION_ERROR' });
      expect(service.getDocument()).toMatchObject({ revision: 0 });
      expect(service.getDocument().nodes[invalidId]).toBeUndefined();
    },
  );

  it('rejects stale revisions without mutating history', async () => {
    const { app, service } = await createHarness();
    const command = {
      type: 'createNode' as const,
      pageId: 'page-product',
      node: rect('rect-stale'),
    };

    const response = await request(app)
      .post('/api/commands')
      .send({ expectedRevision: 9, command });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'REVISION_CONFLICT', currentRevision: 0 });
    expect(service.getDocument().nodes['rect-stale']).toBeUndefined();
    expect(service.canUndo()).toBe(false);
  });

  it('serializes competing mutations so only one matching revision commits', async () => {
    const { app, service } = await createHarness();

    const responses = await Promise.all([
      request(app).post('/api/commands').send({
        expectedRevision: 0,
        command: { type: 'createNode', pageId: 'page-product', node: rect('rect-first') },
      }),
      request(app).post('/api/commands').send({
        expectedRevision: 0,
        command: { type: 'createNode', pageId: 'page-product', node: rect('rect-second') },
      }),
    ]);

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(service.getDocument().revision).toBe(1);
    expect(
      ['rect-first', 'rect-second'].filter((nodeId) => service.getDocument().nodes[nodeId]),
    ).toHaveLength(1);
  });

  it('rejects an aborted mutation while it waits in the serialized queue', async () => {
    const { service } = await createHarness();
    const controller = new AbortController();

    const accepted = service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 72 } },
      0,
    );
    const aborted = service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 96 } },
      1,
      controller.signal,
    );
    controller.abort();

    await expect(accepted).resolves.toMatchObject({ revision: 1 });
    await expect(aborted).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(service.getDocument()).toMatchObject({
      revision: 1,
      nodes: { 'frame-product': expect.objectContaining({ x: 72 }) },
    });
  });

  it('treats abort as a commit barrier after command projection starts', async () => {
    const { service } = await createHarness();
    const controller = new AbortController();
    const patch = {
      get x() {
        controller.abort();
        return 96;
      },
    };

    await expect(service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch },
      0,
      controller.signal,
    )).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    expect(service.getDocument().revision).toBe(0);
    expect(service.getDocument().nodes['frame-product']?.x).not.toBe(96);
    expect(service.canUndo()).toBe(false);
  });

  it('waits for an accepted mutation before close and rejects later mutations', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const service = new DocumentService(repository, createDefaultDocument('Close race'), {
      persistenceDelayMs: 60_000,
    });
    activeServices.push(service);

    const execution = service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 72 } },
      0,
    );
    const closing = service.close();

    await execution;
    await closing;
    await expect(repository.load()).resolves.toMatchObject({
      revision: 1,
      nodes: { 'frame-product': expect.objectContaining({ x: 72 }) },
    });
    await expect(
      service.execute(
        { type: 'updateNode', nodeId: 'frame-product', patch: { x: 96 } },
        1,
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_CLOSING' });
  });

  it('waits for an in-flight durable save when close starts concurrently', async () => {
    const directory = await temporaryDirectory();
    let markFirstSaveStarted!: () => void;
    let releaseFirstSave!: () => void;
    const firstSaveStarted = new Promise<void>((resolve) => {
      markFirstSaveStarted = resolve;
    });
    const firstSaveRelease = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });

    class DelayedRepository extends JsonRepository {
      saveAttempts = 0;

      override async save(document: ProjectDocument): Promise<void> {
        this.saveAttempts += 1;
        if (this.saveAttempts === 1) {
          markFirstSaveStarted();
          await firstSaveRelease;
        }
        await super.save(document);
      }
    }

    const repository = new DelayedRepository(directory);
    const service = new DocumentService(repository, createDefaultDocument('Flush race'), {
      persistenceDelayMs: 60_000,
    });
    activeServices.push(service);
    const execution = service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 84 } },
      0,
    );
    await firstSaveStarted;
    const closing = service.close();
    expect(service.close()).toBe(closing);
    releaseFirstSave();

    await execution;
    await closing;
    expect(repository.saveAttempts).toBe(1);
    await expect(repository.load()).resolves.toMatchObject({
      revision: 1,
      nodes: { 'frame-product': expect.objectContaining({ x: 84 }) },
    });
  });

  it('uses the same revisioned history for undo and redo', async () => {
    const { app } = await createHarness();
    const command: UpdateNodeCommand = {
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 48 },
    };

    await request(app).post('/api/commands').send({ expectedRevision: 0, command }).expect(200);
    const undone = await request(app)
      .post('/api/history/undo')
      .send({ expectedRevision: 1 });
    const redone = await request(app)
      .post('/api/history/redo')
      .send({ expectedRevision: 2 });

    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ revision: 2 });
    expect(undone.body.document.nodes['frame-product'].x).toBe(0);
    expect(redone.status).toBe(200);
    expect(redone.body).toMatchObject({ revision: 3 });
    expect(redone.body.document.nodes['frame-product'].x).toBe(48);
  });

  it('reports accurate history capabilities in status, responses, and revision events', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('History capabilities'),
    );
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    const app = createApp({ service });

    const status = await request(app).get('/api/status').expect(200);
    expect(status.body).toEqual(expect.objectContaining({
      canUndo: false,
      canRedo: false,
    }));
    const committed = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command: { type: 'updateNode', nodeId: 'frame-product', patch: { x: 48 } },
    }).expect(200);
    expect(committed.body).toMatchObject({ canUndo: true, canRedo: false });
    expect(events.at(-1)).toMatchObject({ canUndo: true, canRedo: false });

    const undone = await request(app).post('/api/history/undo').send({ expectedRevision: 1 }).expect(200);
    expect(undone.body).toMatchObject({ canUndo: false, canRedo: true });
  });

  it('preserves effective instance fill geometry through layout undo and redo', async () => {
    const workspace = await temporaryDirectory();
    const initial = createDefaultDocument('Instance layout history');
    const frame = initial.nodes['frame-product']!;
    if (frame.type !== 'frame') throw new Error('Expected fixture frame');
    frame.autoLayout = {
      direction: 'horizontal',
      paddingTop: 0,
      paddingRight: 0,
      paddingBottom: 0,
      paddingLeft: 0,
      gap: 0,
      mainAxisAlignment: 'start',
      crossAxisAlignment: 'start',
    };
    const component: ComponentNode = {
      ...structuredClone(frame),
      id: 'component-fill',
      type: 'component',
      parentId: null,
      children: [],
      width: 80,
      height: 60,
      componentKey: 'fill',
      autoLayout: null,
    };
    const instance: InstanceNode = {
      ...rect('instance-fill'),
      type: 'instance',
      parentId: frame.id,
      componentId: component.id,
      horizontalSizing: 'fill',
      verticalSizing: 'fill',
      overrides: {},
      rootOverrides: {},
    };
    frame.children = [instance.id];
    initial.nodes[component.id] = component;
    initial.nodes[instance.id] = instance;
    initial.pages['page-complete']!.rootIds.push(component.id);
    const service = new DocumentService(new JsonRepository(workspace), initial);
    activeServices.push(service);

    expect((service.getDocument().nodes[instance.id] as InstanceNode).rootOverrides)
      .toMatchObject({ width: 390, height: 844 });
    const changed = await service.execute({
      type: 'updateNode',
      nodeId: frame.id,
      patch: { width: 500 },
    }, 0);
    expect(changed.changedNodeIds).toEqual(expect.arrayContaining([frame.id, instance.id]));
    expect((changed.document.nodes[instance.id] as InstanceNode).rootOverrides)
      .toMatchObject({ width: 500, height: 844 });

    const undone = await service.undo(1);
    expect((undone.document.nodes[instance.id] as InstanceNode).rootOverrides)
      .toMatchObject({ width: 390, height: 844 });
    const redone = await service.redo(2);
    expect((redone.document.nodes[instance.id] as InstanceNode).rootOverrides)
      .toMatchObject({ width: 500, height: 844 });
  });

  it('retains asset references across current, undo, and redo snapshots', async () => {
    const { service } = await createHarness();
    const asset = {
      id: 'a'.repeat(64),
      mimeType: 'image/png' as const,
      size: 12,
      relativePath: `assets/${'a'.repeat(64)}.png`,
    };

    expect(service.retainsAsset(asset.id)).toBe(false);
    await service.execute({
      type: 'batch',
      operations: [
        { type: 'registerAsset', asset },
        {
          type: 'createNode',
          pageId: 'page-product',
          node: {
            ...rect('asset-node'),
            type: 'image',
            assetId: asset.id,
            fit: 'fit',
          },
        },
      ],
    }, 0);
    expect(service.retainsAsset(asset.id)).toBe(true);
    await service.undo(1);
    expect(service.getDocument().assets[asset.id]).toBeUndefined();
    expect(service.retainsAsset(asset.id)).toBe(true);
    await service.redo(2);
    expect(service.retainsAsset(asset.id)).toBe(true);
  });

  it('applies layout before publishing a committed document', async () => {
    const { app } = await createHarness();

    const response = await request(app)
      .post('/api/commands')
      .send({
        expectedRevision: 0,
        command: {
          type: 'batch',
          operations: [
            {
              type: 'updateNode',
              nodeId: 'frame-product',
              patch: {
                autoLayout: {
                  direction: 'horizontal',
                  paddingTop: 10,
                  paddingRight: 10,
                  paddingBottom: 10,
                  paddingLeft: 10,
                  gap: 8,
                  mainAxisAlignment: 'start',
                  crossAxisAlignment: 'start',
                },
              },
            },
            {
              type: 'createNode',
              pageId: 'page-product',
              node: { ...rect('rect-layout'), x: 999, y: 999 },
            },
          ],
        },
      });

    expect(response.status).toBe(200);
    expect(response.body.document.nodes['rect-layout']).toMatchObject({ x: 10, y: 10 });
  });

  it('rejects malformed command payloads without changing the document', async () => {
    const { app, service } = await createHarness();

    const response = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command: { type: 'updateNode', nodeId: 'frame-product', patch: { x: 'not-a-number' } },
    });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('COMMAND_VALIDATION_ERROR');
    expect(service.getDocument().revision).toBe(0);
  });

  it.each([
    { type: 'registerAsset', asset: { id: 'a'.repeat(64), mimeType: 'image/png', size: 8, relativePath: `assets/${'a'.repeat(64)}.png` } },
    { type: 'batch', operations: [{ type: 'registerAsset', asset: { id: 'a'.repeat(64), mimeType: 'image/png', size: 8, relativePath: `assets/${'a'.repeat(64)}.png` } }] },
  ])('rejects public registerAsset commands recursively', async (command) => {
    const { app, service } = await createHarness();

    const response = await request(app).post('/api/commands').send({ expectedRevision: 0, command });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('COMMAND_VALIDATION_ERROR');
    expect(service.getDocument().assets).toEqual({});
  });

  it('rejects cyclic Auto Layout before committing document or history state', async () => {
    const { app, service } = await createHarness();

    const response = await request(app)
      .post('/api/commands')
      .send({
        expectedRevision: 0,
        command: {
          type: 'batch',
          operations: [
            {
              type: 'updateNode',
              nodeId: 'frame-product',
              patch: {
                horizontalSizing: 'hug',
                autoLayout: {
                  direction: 'horizontal',
                  paddingTop: 0,
                  paddingRight: 0,
                  paddingBottom: 0,
                  paddingLeft: 0,
                  gap: 0,
                  mainAxisAlignment: 'start',
                  crossAxisAlignment: 'start',
                },
              },
            },
            {
              type: 'createNode',
              pageId: 'page-product',
              node: { ...rect('rect-cyclic-layout'), horizontalSizing: 'fill' },
            },
          ],
        },
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('INVALID_REQUEST');
    expect(service.getDocument()).toMatchObject({ revision: 0 });
    expect(service.getDocument().nodes['rect-cyclic-layout']).toBeUndefined();
    expect(service.canUndo()).toBe(false);
  });

  it('rejects an over-limit candidate before revision, history, SSE, or persistence changes', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const initial = createDefaultDocument('Canonical limits');
    await repository.save(initial);
    const service = new DocumentService(repository, initial);
    activeServices.push(service);
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));

    await expect(service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { name: 'x'.repeat(9 * 1024 * 1024) } },
      0,
    )).rejects.toMatchObject({ code: 'DOCUMENT_LIMIT_EXCEEDED', status: 413 });

    expect(service.getDocument().revision).toBe(0);
    expect(service.canUndo()).toBe(false);
    expect(events).toEqual([{
      revision: 0,
      changedNodeIds: [],
      kind: 'snapshot',
      canUndo: false,
      canRedo: false,
    }]);
    await expect(repository.load()).resolves.toEqual(initial);
  });

  it('evicts history by total byte budget while preserving the durable current document', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('History budget');
    const service = new DocumentService(new JsonRepository(directory), initial, {
      historyByteBudget: Buffer.byteLength(JSON.stringify(initial), 'utf8') + 256,
    });
    activeServices.push(service);

    await service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 10 } },
      0,
    );
    await service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 20 } },
      1,
    );
    await service.undo(2);

    expect(service.getDocument().nodes['frame-product']).toMatchObject({ x: 10 });
    expect(service.canUndo()).toBe(false);
  });

  it('caches large history entry sizes instead of re-stringifying all prior snapshots', async () => {
    const directory = await temporaryDirectory();
    const initial = createDefaultDocument('Large history');
    initial.name = 'x'.repeat(7 * 1024 * 1024);
    const repository = new JsonRepository(directory);
    vi.spyOn(repository, 'save').mockResolvedValue();
    const service = new DocumentService(repository, initial);
    activeServices.push(service);
    const originalStringify = JSON.stringify;
    let largeSerializations = 0;
    const stringify = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown) => {
      const result = originalStringify(value);
      if (result.length > 6 * 1024 * 1024) largeSerializations += 1;
      return result;
    }) as typeof JSON.stringify);

    try {
      for (let revision = 0; revision < 4; revision += 1) {
        await service.execute({
          type: 'updateNode',
          nodeId: 'frame-product',
          patch: { x: revision + 1 },
        }, revision);
      }
    } finally {
      stringify.mockRestore();
    }

    expect(largeSerializations).toBe(8);
    expect(service.canUndo()).toBe(true);
  });

  it('allows only the configured editor origin during development', async () => {
    const { app } = await createHarness();

    const allowed = await request(app)
      .get('/api/document')
      .set('Origin', 'http://127.0.0.1:5173');
    const denied = await request(app)
      .get('/api/document')
      .set('Origin', 'http://malicious.example');

    expect(allowed.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');
    expect(allowed.status).toBe(200);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('ORIGIN_FORBIDDEN');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects an attacker-controlled Host and matching Origin before JSON parsing', async () => {
    const { app, service } = await createHarness();

    const response = await request(app)
      .post('/api/commands')
      .set('Host', 'evil.example')
      .set('Origin', 'http://evil.example')
      .set('Content-Type', 'application/json')
      .send('{not-json');

    expect(response.status).toBe(403);
    expect(response.body).toEqual({ error: 'HOST_FORBIDDEN' });
    expect(service.getDocument().revision).toBe(0);
  });

  it('requires the fixed MCP client header for originless loopback MCP requests', async () => {
    const { app } = await createHarness();

    await request(app).get('/api/mcp/summary').expect(403, { error: 'MCP_CLIENT_REQUIRED' });
    await request(app)
      .get('/api/mcp/summary')
      .set('X-LocalFrame-Client', 'mcp')
      .expect(200);
  });

  it('enforces same-origin requests in production', async () => {
    const { service } = await createHarness();
    const app = createApp({
      service,
      development: false,
      allowedHosts: ['localframe.test'],
      allowedOrigins: ['http://localframe.test:4310'],
    });

    const sameOrigin = await request(app)
      .get('/api/document')
      .set('Host', 'localframe.test:4310')
      .set('Origin', 'http://localframe.test:4310');
    const crossOrigin = await request(app)
      .get('/api/document')
      .set('Host', 'localframe.test:4310')
      .set('Origin', 'https://malicious.example');

    expect(sameOrigin.status).toBe(200);
    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.body.error).toBe('ORIGIN_FORBIDDEN');
  });

  it('streams revision events over SSE after a committed mutation', async () => {
    const { app, service } = await createHarness();
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected a TCP test server address');
    }

    let connected!: () => void;
    const connectionReady = new Promise<void>((resolve) => {
      connected = resolve;
    });
    const eventText = new Promise<string>((resolve, reject) => {
      const clientRequest = get(
        `http://127.0.0.1:${address.port}/api/events`,
        (response) => {
          connected();
          if (response.statusCode !== 200) {
            reject(new Error(`Expected SSE status 200, received ${response.statusCode}`));
            clientRequest.destroy();
            return;
          }
          response.setEncoding('utf8');
          let source = '';
          response.on('data', (chunk: string) => {
            source += chunk;
            if (source.includes('"kind":"commit"')) {
              resolve(source);
              clientRequest.destroy();
            }
          });
          response.on('error', reject);
        },
      );
      clientRequest.on('error', reject);
    });

    await connectionReady;
    await service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 24 } },
      0,
    );

    await expect(eventText).resolves.toContain('id: 0\nevent: revision\ndata: {"revision":0');
    await expect(eventText).resolves.toContain('id: 1\nevent: revision\ndata: {"revision":1');
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error === undefined ? resolve() : reject(error))),
    );
  });

  it('removes an SSE subscription exactly once when the client closes immediately', async () => {
    const { app, service } = await createHarness();
    const originalSubscribe = service.subscribe.bind(service);
    let activeSubscriptions = 0;
    (service as unknown as { subscribe: typeof service.subscribe }).subscribe = (listener) => {
      activeSubscriptions += 1;
      const unsubscribe = originalSubscribe(listener);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        activeSubscriptions -= 1;
        unsubscribe();
      };
    };
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');

    try {
      await new Promise<void>((resolve, reject) => {
        const clientRequest = get(`http://127.0.0.1:${address.port}/api/events`, (response) => {
          response.once('close', resolve);
          response.destroy();
          clientRequest.destroy();
        });
        clientRequest.once('error', (error) => {
          if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve();
          else reject(error);
        });
      });
      await vi.waitFor(() => expect(activeSubscriptions).toBe(0), { timeout: 1_000 });
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error === undefined ? resolve() : reject(error))),
      );
    }
  });

  it('publishes the current revision snapshot to a subscriber that reconnects after MCP commit', async () => {
    const { service } = await createHarness();
    await service.executeMcp(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 42 } },
      0,
      'reconnect-commit',
    );
    const events: unknown[] = [];

    const unsubscribe = service.subscribe((event) => events.push(event));
    unsubscribe();

    expect(events).toEqual([
      { revision: 1, changedNodeIds: [], kind: 'snapshot', canUndo: true, canRedo: false },
    ]);
  });

  it('starts the local entry point on IPv4 loopback and creates workspace directories', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    try {
      const address = running.server.address();
      expect(address).toMatchObject({ address: '127.0.0.1' });
      await expect(stat(join(workspaceDirectory, 'assets'))).resolves.toMatchObject({});
      await expect(stat(join(workspaceDirectory, 'exports'))).resolves.toMatchObject({});
      expect(running).not.toHaveProperty('repository');
      await expect(new JsonRepository(workspaceDirectory).load()).resolves.toMatchObject({
        revision: 0,
      });
    } finally {
      await running.close();
    }
  });

  it('removes only stale canonical atomic-write orphans before startup quota checks', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const assets = join(workspaceDirectory, 'assets');
    const exports = join(workspaceDirectory, 'exports');
    await Promise.all([mkdir(assets), mkdir(exports)]);
    const uuid = '00000000-0000-4000-8000-000000000001';
    const assetOrphan = join(assets, `.${'a'.repeat(64)}.png.${uuid}.tmp`);
    const exportOrphan = join(exports, `.${'b'.repeat(32)}.svg.${uuid}.tmp`);
    const youngTemp = join(exports, `.${'d'.repeat(32)}.svg.${uuid}.tmp`);
    const userFile = join(exports, `.${'c'.repeat(32)}.svg.not-our-temp.tmp`);
    await Promise.all([
      writeFile(assetOrphan, 'partial asset'),
      writeFile(exportOrphan, ''),
      writeFile(youngTemp, 'active'),
      writeFile(userFile, 'keep me'),
    ]);
    await truncate(exportOrphan, 300 * 1024 * 1024);
    const old = new Date(Date.now() - 10 * 60 * 1000);
    await Promise.all([utimes(assetOrphan, old, old), utimes(exportOrphan, old, old)]);

    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    try {
      await expect(stat(assetOrphan)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(exportOrphan)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(youngTemp)).resolves.toMatchObject({ size: 6 });
      await expect(stat(userFile)).resolves.toMatchObject({ size: 7 });
      const exporter = new Exporter(workspaceDirectory, running.assetStore);
      await expect(exporter.export(running.service.getDocument(), {
        pageId: 'page-product',
        format: 'svg',
      })).resolves.toMatchObject({ format: 'svg' });
    } finally {
      await running.close();
    }
  });

  it('drains an active export lease before closing the service and leaves exact restart quota usable', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const seededStore = new AssetStore(workspaceDirectory);
    const asset = await seededStore.put(pngBytes, 'image/png');
    const document = createDefaultDocument('Shutdown export lease');
    addAssetImage(document, asset, 'shutdown-image');
    await new JsonRepository(workspaceDirectory).save(document);
    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      await running.close();
      throw new Error('Expected a TCP test server address');
    }
    const originalRead = running.assetStore.read.bind(running.assetStore);
    let markReadStarted!: () => void;
    let releaseRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    vi.spyOn(running.assetStore, 'read').mockImplementation(async (assetId) => {
      markReadStarted();
      await readGate;
      return originalRead(assetId);
    });
    const exporting = fetch(`http://127.0.0.1:${address.port}/api/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        pageId: 'page-product',
        format: 'svg',
      }),
    });
    await readStarted;

    await running.service.execute({ type: 'deleteNode', nodeId: 'shutdown-image' }, 0);
    for (let index = 0; index < 100; index += 1) {
      await running.service.execute({
        type: 'updateNode',
        nodeId: 'frame-product',
        patch: { x: index + 1 },
      }, index + 1);
    }
    expect(running.service.retainsAsset(asset.id)).toBe(false);

    const closing = running.close();
    releaseRead();
    const exportResponse = await exporting;
    expect(exportResponse.status).toBe(201);
    await closing;
    await expect(originalRead(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });

    const restarted = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    try {
      const secondBytes = Buffer.concat([pngBytes, Buffer.from([1])]);
      const exactStore = new AssetStore(
        workspaceDirectory,
        new WorkspaceStorageCoordinator(workspaceDirectory, {
          workspaceBytes: 1024 * 1024,
          assetBytes: secondBytes.length,
          exportBytes: 1024 * 1024,
          exportFiles: 10,
        }),
      );
      await expect(exactStore.put(secondBytes, 'image/png')).resolves.toMatchObject({
        id: expect.any(String),
      });
    } finally {
      await restarted.close();
    }
  }, 20_000);

  it('collects a clean-restart orphan before accepting quota-facing requests', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const seededStore = new AssetStore(workspaceDirectory);
    const orphan = await seededStore.put(pngBytes, 'image/png');
    await new JsonRepository(workspaceDirectory).save(createDefaultDocument('No asset references'));

    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    try {
      await expect(running.assetStore.read(orphan.id)).rejects.toMatchObject({
        code: 'ASSET_NOT_FOUND',
      });
    } finally {
      await running.close();
    }
  });

  it('loads a valid persisted backup into startup retention before garbage collection', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const seededStore = new AssetStore(workspaceDirectory);
    const asset = await seededStore.put(pngBytes, 'image/png');
    const backup = createDefaultDocument('Referenced backup');
    addAssetImage(backup, asset, 'backup-image');
    const current = createDefaultDocument('Unreferenced current');
    current.revision = 1;
    const repository = new JsonRepository(workspaceDirectory);
    await repository.save(backup);
    await repository.save(current);

    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    try {
      expect(running.service.retainsAsset(asset.id)).toBe(true);
      await expect(running.assetStore.read(asset.id)).resolves.toMatchObject({
        metadata: { id: asset.id },
      });
    } finally {
      await running.close();
    }
  });

  it('fails startup explicitly when initial asset garbage collection fails', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const failure = new Error('injected startup GC failure');
    const collect = vi.spyOn(AssetStore.prototype, 'collectGarbage').mockRejectedValueOnce(failure);

    try {
      const result = await startLocalFrameServer({ workspaceDirectory, port: 0 }).then(
        (running) => ({ running }),
        (error: unknown) => ({ error }),
      );
      if ('running' in result) await result.running.close();

      expect(result).toMatchObject({
        error: {
          code: 'SERVER_STARTUP_FAILED',
          phase: 'asset-garbage-collection',
          cause: failure,
        },
      });
      expect(collect).toHaveBeenCalledTimes(1);
    } finally {
      collect.mockRestore();
    }
  });

  it('wraps a synchronous listen failure and closes the already-open service', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const close = vi.spyOn(DocumentService.prototype, 'close');

    try {
      const result = await startLocalFrameServer({
        workspaceDirectory,
        port: -1,
      }).then(
        (running) => ({ running }),
        (error: unknown) => ({ error }),
      );
      if ('running' in result) await result.running.close();

      expect(result).toMatchObject({
        error: {
          code: 'SERVER_STARTUP_FAILED',
          phase: 'listen',
          cause: { code: 'ERR_SOCKET_BAD_PORT' },
        },
      });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
    }
  });

  it('uses one bounded startup deadline and cleans up before listening', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const collect = vi.spyOn(AssetStore.prototype, 'collectGarbage').mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
      throw new Error('late startup GC failure');
    });
    const close = vi.spyOn(DocumentService.prototype, 'close');
    const startedAt = performance.now();

    try {
      await expect(startLocalFrameServer({
        workspaceDirectory,
        port: 0,
        startupTimeoutMs: 200,
      })).rejects.toMatchObject({
        code: 'SERVER_STARTUP_TIMEOUT',
        phase: 'asset-garbage-collection',
      });
      expect(performance.now() - startedAt).toBeLessThan(400);
      expect(close).toHaveBeenCalled();
    } finally {
      collect.mockRestore();
      close.mockRestore();
    }
  });

  it('returns the same bounded shutdown promise for repeated close calls', async () => {
    const running = await startLocalFrameServer({
      workspaceDirectory: await temporaryDirectory(),
      port: 0,
    });

    const closing = running.close();
    expect(running.close()).toBe(closing);
    await expect(closing).resolves.toBeUndefined();
    await expect(running.close()).resolves.toBeUndefined();
    expect(running.server.listening).toBe(false);
  });

  it('bounds shutdown and reports when an incomplete active HTTP request must be forced closed', async () => {
    const running = await startLocalFrameServer({
      workspaceDirectory: await temporaryDirectory(),
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      await running.close();
      throw new Error('Expected a TCP test server address');
    }
    const socket = connect(address.port, '127.0.0.1');
    socket.on('error', () => undefined);
    await once(socket, 'connect');
    socket.write([
      'POST /api/export HTTP/1.1',
      `Host: 127.0.0.1:${address.port}`,
      'Content-Type: application/json',
      'Content-Length: 1000',
      '',
      '{',
    ].join('\r\n'));

    const closing = running.close();
    expect(running.close()).toBe(closing);
    const outcome = await Promise.race([
      closing.then(
        () => ({ state: 'resolved' as const }),
        (error: unknown) => ({ state: 'rejected' as const, error }),
      ),
      new Promise<{ state: 'hung' }>((resolve) =>
        setTimeout(() => resolve({ state: 'hung' }), 500)),
    ]);
    try {
      expect(outcome).toMatchObject({
        state: 'rejected',
        error: { code: 'SERVER_SHUTDOWN_TIMEOUT' },
      });
      const retryClose = running.close();
      expect(retryClose).not.toBe(closing);
      await expect(retryClose).resolves.toBeUndefined();
    } finally {
      socket.destroy();
      await closing.catch(() => undefined);
    }
  });

  it('aborts a forced active export handler, releases its lease, and drains cleanup before service close', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const seededStore = new AssetStore(workspaceDirectory);
    const asset = await seededStore.put(pngBytes, 'image/png');
    const document = createDefaultDocument('Forced export lease');
    addAssetImage(document, asset, 'forced-image');
    await new JsonRepository(workspaceDirectory).save(document);
    const running = await startLocalFrameServer({
      workspaceDirectory,
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      await running.close();
      throw new Error('Expected a TCP test server address');
    }
    const originalRead = running.assetStore.read.bind(running.assetStore);
    let markReadStarted!: () => void;
    let releaseRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { markReadStarted = resolve; });
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    vi.spyOn(running.assetStore, 'read').mockImplementation(async (assetId) => {
      markReadStarted();
      await readGate;
      return originalRead(assetId);
    });
    const exporting = fetch(`http://127.0.0.1:${address.port}/api/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        pageId: 'page-product',
        format: 'svg',
      }),
    }).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );
    await readStarted;
    await running.service.execute({ type: 'deleteNode', nodeId: 'forced-image' }, 0);
    for (let index = 0; index < 100; index += 1) {
      await running.service.execute({
        type: 'updateNode',
        nodeId: 'frame-product',
        patch: { x: index + 1 },
      }, index + 1);
    }
    expect(running.service.retainsAsset(asset.id)).toBe(false);

    const closing = running.close();
    expect(running.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({ code: 'SERVER_SHUTDOWN_TIMEOUT' });
    await expect(originalRead(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });

    releaseRead();
    await exporting;
    const retryClose = running.close();
    expect(retryClose).not.toBe(closing);
    await expect(retryClose).resolves.toBeUndefined();
  }, 20_000);

  it('times out a blocked durable command shutdown and retries remaining close phases after save settles', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const seededStore = new AssetStore(workspaceDirectory);
    const asset = await seededStore.put(pngBytes, 'image/png');
    const document = createDefaultDocument('Blocked save shutdown');
    addAssetImage(document, asset, 'blocked-save-image');
    await new JsonRepository(workspaceDirectory).save(document);
    const originalSave = JsonRepository.prototype.save;
    let markSaveStarted!: () => void;
    let releaseSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => { markSaveStarted = resolve; });
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    const save = vi.spyOn(JsonRepository.prototype, 'save').mockImplementation(async function (
      this: JsonRepository,
      candidate: ProjectDocument,
    ) {
      markSaveStarted();
      await saveGate;
      await originalSave.call(this, candidate);
    });
    const running = await startLocalFrameServer({
      workspaceDirectory,
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      await running.close();
      throw new Error('Expected a TCP test server address');
    }
    const commandRequest = fetch(`http://127.0.0.1:${address.port}/api/commands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        command: { type: 'updateNode', nodeId: 'frame-product', patch: { x: 71 } },
      }),
    }).then(
      (response) => ({ response }),
      (error: unknown) => ({ error }),
    );
    await saveStarted;

    const firstClose = running.close();
    expect(running.close()).toBe(firstClose);
    const firstOutcome = await Promise.race([
      firstClose.then(
        () => ({ state: 'resolved' as const }),
        (error: unknown) => ({ state: 'rejected' as const, error }),
      ),
      new Promise<{ state: 'hung' }>((resolve) =>
        setTimeout(() => resolve({ state: 'hung' }), 500)),
    ]);
    try {
      expect(firstOutcome).toMatchObject({
        state: 'rejected',
        error: { code: 'SERVER_SHUTDOWN_TIMEOUT' },
      });
      expect(running.server.listening).toBe(false);

      releaseSave();
      await running.service.flush();
      await commandRequest;
      const retryClose = running.close();
      expect(retryClose).not.toBe(firstClose);
      expect(running.close()).toBe(retryClose);
      await expect(retryClose).resolves.toBeUndefined();

      await expect(new JsonRepository(workspaceDirectory).load()).resolves.toMatchObject({
        revision: 1,
        nodes: { 'frame-product': expect.objectContaining({ x: 71 }) },
      });
      await expect(running.assetStore.read(asset.id)).resolves.toMatchObject({
        metadata: { id: asset.id },
      });
    } finally {
      releaseSave();
      await firstClose.catch(() => undefined);
      await running.close().catch(() => undefined);
      save.mockRestore();
    }
  }, 20_000);

  it('bounds a gated lease cleanup phase and retries it after garbage collection settles', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const running = await startLocalFrameServer({
      workspaceDirectory,
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const asset = await running.assetStore.put(pngBytes, 'image/png');
    const release = await running.assetStore.leaseAssets([asset.id]);
    const originalCollect = running.assetStore.collectGarbage.bind(running.assetStore);
    let markCleanupStarted!: () => void;
    let releaseCleanup!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => { markCleanupStarted = resolve; });
    const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const collect = vi.spyOn(running.assetStore, 'collectGarbage').mockImplementation(async (
      retainedAssetIds,
    ) => {
      markCleanupStarted();
      await cleanupGate;
      return originalCollect(retainedAssetIds);
    });
    await release();
    await cleanupStarted;

    const firstClose = running.close();
    expect(running.close()).toBe(firstClose);
    const firstOutcome = await Promise.race([
      firstClose.then(
        () => ({ state: 'resolved' as const }),
        (error: unknown) => ({ state: 'rejected' as const, error }),
      ),
      new Promise<{ state: 'hung' }>((resolve) =>
        setTimeout(() => resolve({ state: 'hung' }), 500)),
    ]);
    try {
      expect(firstOutcome).toMatchObject({
        state: 'rejected',
        error: { code: 'SERVER_SHUTDOWN_TIMEOUT', phase: 'asset-cleanup' },
      });
      expect(running.server.listening).toBe(false);

      releaseCleanup();
      await running.assetStore.waitForLeaseCleanup();
      const retryClose = running.close();
      expect(retryClose).not.toBe(firstClose);
      expect(running.close()).toBe(retryClose);
      await expect(retryClose).resolves.toBeUndefined();
      await expect(running.assetStore.read(asset.id)).rejects.toMatchObject({
        code: 'ASSET_NOT_FOUND',
      });
    } finally {
      releaseCleanup();
      await firstClose.catch(() => undefined);
      await running.close().catch(() => undefined);
      collect.mockRestore();
    }
  });

  it('bounds a gated service close phase and retries the same underlying close after it settles', async () => {
    const running = await startLocalFrameServer({
      workspaceDirectory: await temporaryDirectory(),
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const originalClose = running.service.close.bind(running.service);
    let markServiceCloseStarted!: () => void;
    let releaseServiceClose!: () => void;
    const serviceCloseStarted = new Promise<void>((resolve) => {
      markServiceCloseStarted = resolve;
    });
    const serviceCloseGate = new Promise<void>((resolve) => {
      releaseServiceClose = resolve;
    });
    const serviceClose = vi.spyOn(running.service, 'close').mockImplementation(async () => {
      markServiceCloseStarted();
      await serviceCloseGate;
      await originalClose();
    });

    const firstClose = running.close();
    expect(running.close()).toBe(firstClose);
    await serviceCloseStarted;
    const firstOutcome = await Promise.race([
      firstClose.then(
        () => ({ state: 'resolved' as const }),
        (error: unknown) => ({ state: 'rejected' as const, error }),
      ),
      new Promise<{ state: 'hung' }>((resolve) =>
        setTimeout(() => resolve({ state: 'hung' }), 500)),
    ]);
    try {
      expect(firstOutcome).toMatchObject({
        state: 'rejected',
        error: { code: 'SERVER_SHUTDOWN_TIMEOUT', phase: 'service-close' },
      });
      expect(running.server.listening).toBe(false);

      releaseServiceClose();
      await originalClose();
      const retryClose = running.close();
      expect(retryClose).not.toBe(firstClose);
      expect(running.close()).toBe(retryClose);
      await expect(retryClose).resolves.toBeUndefined();
    } finally {
      releaseServiceClose();
      await firstClose.catch(() => undefined);
      await running.close().catch(() => undefined);
      serviceClose.mockRestore();
    }
  });

  it('contains a late service-close rejection after timeout and permits a clean retry', async () => {
    const running = await startLocalFrameServer({
      workspaceDirectory: await temporaryDirectory(),
      port: 0,
      shutdownTimeoutMs: 50,
    });
    const originalClose = running.service.close.bind(running.service);
    let releaseLateClose!: () => void;
    const lateCloseGate = new Promise<void>((resolve) => { releaseLateClose = resolve; });
    let attempts = 0;
    const serviceClose = vi.spyOn(running.service, 'close').mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        await lateCloseGate;
        throw new Error('injected late service close rejection');
      }
      await originalClose();
    });

    const firstClose = running.close();
    await expect(firstClose).rejects.toMatchObject({
      code: 'SERVER_SHUTDOWN_TIMEOUT',
      phase: 'service-close',
    });
    try {
      releaseLateClose();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const retryClose = running.close();
      expect(retryClose).not.toBe(firstClose);
      await expect(retryClose).resolves.toBeUndefined();
      expect(attempts).toBe(2);
    } finally {
      releaseLateClose();
      await firstClose.catch(() => undefined);
      await running.close().catch(() => undefined);
      serviceClose.mockRestore();
    }
  });

  it('serves the production editor and never falls back over unknown API routes', async () => {
    const { service } = await createHarness();
    const staticDirectory = await temporaryDirectory();
    await mkdir(join(staticDirectory, 'assets'));
    await writeFile(join(staticDirectory, 'index.html'), '<!doctype html><title>LocalFrame production</title>');
    await writeFile(join(staticDirectory, 'assets', 'app.js'), 'globalThis.LOCALFRAME=true;');
    const app = createApp({ service, staticDirectory });

    const index = await request(app).get('/').set('Accept', 'text/html').expect(200);
    const nested = await request(app).get('/design/example').set('Accept', 'text/html').expect(200);
    const asset = await request(app).get('/assets/app.js').expect(200);

    expect(index.text).toContain('LocalFrame production');
    expect(nested.text).toContain('LocalFrame production');
    expect(asset.text).toContain('LOCALFRAME');
    await request(app).get('/api/missing').set('Accept', 'text/html').expect(404);
  });

  it('closes promptly with active SSE and persists the last accepted revision', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const running = await startLocalFrameServer({ workspaceDirectory, port: 0 });
    const address = running.server.address();
    if (address === null || typeof address === 'string') {
      await running.close();
      throw new Error('Expected a TCP test server address');
    }

    let clientResponse: import('node:http').IncomingMessage | undefined;
    const connected = new Promise<void>((resolve, reject) => {
      const clientRequest = get(
        `http://127.0.0.1:${address.port}/api/events`,
        (response) => {
          clientResponse = response;
          response.resume();
          if (response.statusCode === 200) {
            resolve();
          } else {
            reject(new Error(`Expected SSE status 200, received ${response.statusCode}`));
          }
        },
      );
      clientRequest.on('error', reject);
    });
    await connected;
    const disconnected = new Promise<void>((resolve) => {
      clientResponse!.once('close', resolve);
    });

    await running.service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 36 } },
      0,
    );
    const closing = running.close();
    try {
      await Promise.race([
        closing,
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('Server close timed out with active SSE')), 500),
        ),
      ]);
      await disconnected;
    } finally {
      clientResponse?.destroy();
      await closing;
    }

    await expect(new JsonRepository(workspaceDirectory).load()).resolves.toMatchObject({
      revision: 1,
      nodes: { 'frame-product': expect.objectContaining({ x: 36 }) },
    });
  });
});
