import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import { parseLocalFrameDocument } from '../../src/model/interchange.js';
import type { ProjectDocument } from '../../src/model/types.js';

const directories: string[] = [];
const services: DocumentService[] = [];

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-document-interchange-'));
  directories.push(directory);
  const service = new DocumentService(
    new JsonRepository(directory),
    createDefaultDocument('원본 문서'),
    { persistenceDelayMs: 0 },
  );
  services.push(service);
  return {
    service,
    app: createApp({
      service,
      development: true,
      editorOrigin: 'http://127.0.0.1:5173',
    }),
  };
}

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe('LocalFrame canonical document interchange', () => {
  it('accepts schema version 1 and rejects future versions or unsafe asset paths', () => {
    const document = createDefaultDocument('가져온 문서');
    expect(parseLocalFrameDocument(document)).toMatchObject({ schemaVersion: 1 });
    expect(() => parseLocalFrameDocument({ ...document, schemaVersion: 2 }))
      .toThrow(/버전 1|version 1/i);

    const assetId = 'a'.repeat(64);
    document.assets[assetId] = {
      id: assetId,
      mimeType: 'image/png',
      size: 4,
      relativePath: '../outside.png',
    };
    expect(() => parseLocalFrameDocument(document)).toThrow(/자산 경로|asset path/i);
  });

  it('requires exactly one prototype flow start in imported canonical documents', () => {
    const withoutStart = createDefaultDocument('No start');
    delete withoutStart.pages['page-product']!.flowStart;
    expect(() => parseLocalFrameDocument(withoutStart)).toThrow(/프로토타입 시작|flow start/i);

    const duplicateStart = createDefaultDocument('Two starts');
    duplicateStart.pages['page-complete']!.flowStart = true;
    expect(() => parseLocalFrameDocument(duplicateStart)).toThrow(/프로토타입 시작|flow start/i);
  });

  it('atomically replaces a document as one undoable revision', async () => {
    const { service } = await harness();
    const replacement = createDefaultDocument('가져온 문서');
    replacement.revision = 99;

    const result = await service.replaceDocument(replacement, 0);

    expect(result).toMatchObject({ revision: 1, document: { name: '가져온 문서' } });
    await expect(service.undo(1)).resolves.toMatchObject({
      revision: 2,
      document: { name: '원본 문서' },
    });
  });

  it('cancels a queued canonical import without revision, history, SSE, or idempotency mutation', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'localframe-cancel-import-'));
    directories.push(directory);
    let secondSaveStarted!: () => void;
    let releaseSecondSave!: () => void;
    const saveStarted = new Promise<void>((resolve) => { secondSaveStarted = resolve; });
    const saveRelease = new Promise<void>((resolve) => { releaseSecondSave = resolve; });

    class DeferredRepository extends JsonRepository {
      attempts = 0;
      override async save(document: ProjectDocument): Promise<void> {
        this.attempts += 1;
        if (this.attempts === 2) {
          secondSaveStarted();
          await saveRelease;
        }
        await super.save(document);
      }
    }

    const service = new DocumentService(
      new DeferredRepository(directory),
      createDefaultDocument('Before import'),
      { persistenceDelayMs: 0 },
    );
    services.push(service);
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    const idempotent = { type: 'updateNode' as const, nodeId: 'frame-product', patch: { x: 12 } };
    await service.executeMcp(idempotent, 0, 'preserved-key');
    const accepted = service.execute(
      { type: 'updateNode', nodeId: 'frame-product', patch: { x: 24 } },
      1,
    );
    await saveStarted;
    const controller = new AbortController();
    const replacement = createDefaultDocument('Must not commit');
    const cancelled = service.replaceDocument(replacement, 2, controller.signal);
    controller.abort();
    releaseSecondSave();

    await expect(accepted).resolves.toMatchObject({ revision: 2 });
    await expect(cancelled).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(service.getDocument()).toMatchObject({ revision: 2, name: 'Before import' });
    expect(events).toHaveLength(3);
    await expect(service.executeMcp(idempotent, 0, 'preserved-key')).resolves.toMatchObject({
      revision: 1,
    });
    await expect(service.undo(2)).resolves.toMatchObject({ revision: 3 });
    await expect(service.undo(3)).resolves.toMatchObject({ revision: 4 });
    await expect(service.undo(4)).rejects.toMatchObject({ code: 'HISTORY_UNAVAILABLE' });
  });

  it('exports and imports .localframe.json through strict service endpoints', async () => {
    const { app, service } = await harness();
    const exported = await request(app).get('/api/document/export');
    expect(exported.status).toBe(200);
    expect(exported.headers['content-disposition']).toMatch(/\.localframe\.json/);
    expect(exported.body).toMatchObject({ schemaVersion: 1, name: '원본 문서' });

    const replacement = createDefaultDocument('API로 가져온 문서');
    replacement.revision = 42;
    const imported = await request(app)
      .post('/api/document/import')
      .send({ expectedRevision: 0, document: replacement });

    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({
      revision: 1,
      document: { name: 'API로 가져온 문서' },
      lossWarnings: [],
    });
    expect(service.getDocument()).toMatchObject({ revision: 1, name: 'API로 가져온 문서' });
  });

  it('accepts a valid canonical import larger than the command payload limit', async () => {
    const { app, service } = await harness();
    const replacement = createDefaultDocument('Large import');
    replacement.name = 'x'.repeat(1_500_000);

    const imported = await request(app)
      .post('/api/document/import')
      .send({ expectedRevision: 0, document: replacement });

    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ revision: 1 });
    expect(service.getDocument()).toMatchObject({ revision: 1, name: replacement.name });
  });

  it('rejects an import body above the canonical envelope limit without changing revision', async () => {
    const { app, service } = await harness();
    const replacement = createDefaultDocument('Oversized import');
    replacement.name = 'x'.repeat(8 * 1024 * 1024 + 128 * 1024);

    const imported = await request(app)
      .post('/api/document/import')
      .send({ expectedRevision: 0, document: replacement });

    expect(imported.status).toBe(413);
    expect(imported.body).toMatchObject({ error: 'PAYLOAD_TOO_LARGE' });
    expect(imported.body.maxBytes).toBeGreaterThan(8 * 1024 * 1024);
    expect(service.getDocument().revision).toBe(0);
    expect(service.canUndo()).toBe(false);
  });

  it('accepts page lifecycle and reparent commands through the public REST boundary', async () => {
    const { app } = await harness();
    const created = await request(app).post('/api/commands').send({
      expectedRevision: 0,
      command: {
        type: 'createPage',
        page: { id: 'page-api', name: 'API page', rootIds: [] },
      },
    });
    expect(created.status).toBe(200);

    const renamed = await request(app).post('/api/commands').send({
      expectedRevision: 1,
      command: {
        type: 'updatePage',
        pageId: 'page-api',
        patch: { name: '검증된 페이지', flowStart: true },
      },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.document.pages['page-api']).toMatchObject({
      name: '검증된 페이지',
      flowStart: true,
    });

    const reparented = await request(app).post('/api/commands').send({
      expectedRevision: 2,
      command: {
        type: 'reparentNode',
        nodeId: 'frame-product',
        pageId: 'page-product',
        parentId: null,
        index: 0,
      },
    });
    expect(reparented.status).toBe(200);
  });

  it('rejects non-container create parents through REST and MCP without committing', async () => {
    const { service, app } = await harness();
    const source = service.getDocument().nodes['frame-product']!;
    const leaf = {
      id: 'leaf-parent',
      type: 'rect' as const,
      name: 'Leaf',
      parentId: null,
      children: [],
      x: 0,
      y: 0,
      width: source.width,
      height: source.height,
      rotation: 0,
      visible: true,
      locked: false,
      opacity: 1,
      fill: '#fff',
      stroke: '',
      strokeWidth: 0,
      cornerRadius: 0,
      horizontalSizing: 'fixed' as const,
      verticalSizing: 'fixed' as const,
    };
    await service.execute({ type: 'createNode', pageId: 'page-product', node: leaf }, 0);
    const child = { ...leaf, id: 'illegal-child', name: 'Illegal', parentId: leaf.id };

    await request(app).post('/api/commands').send({
      expectedRevision: 1,
      command: { type: 'createNode', pageId: 'page-product', node: child },
    }).expect(400);
    await request(app).post('/api/mcp/commands').send({
      expectedRevision: 1,
      command: { type: 'createNode', pageId: 'page-product', node: child },
    }).set('X-LocalFrame-Client', 'mcp').expect(400);
    expect(service.getDocument()).toMatchObject({ revision: 1 });
    expect(service.getDocument().nodes['illegal-child']).toBeUndefined();
  });
});
