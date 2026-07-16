import { get } from 'node:http';
import { mkdir, mkdtemp, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { Exporter } from '../../server/exporter.js';
import { startLocalFrameServer } from '../../server/main.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type {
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

afterEach(async () => {
  await Promise.all(activeServices.splice(0).map((service) => service.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('Local Document Service API', () => {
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
      { revision: 0, changedNodeIds: [], kind: 'snapshot' },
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
    expect(events).toEqual([{ revision: 0, changedNodeIds: [], kind: 'snapshot' }]);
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
      { revision: 1, changedNodeIds: [], kind: 'snapshot' },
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
