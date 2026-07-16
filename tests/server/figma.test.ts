import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService as BaseDocumentService } from '../../server/documentService.js';
import {
  importFigmaRender,
  parseFigmaUrl,
} from '../../server/figma.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type { SceneNode } from '../../src/model/types.js';

const temporaryDirectories: string[] = [];
const activeServices: BaseDocumentService[] = [];

class DocumentService extends BaseDocumentService {
  constructor(...args: ConstructorParameters<typeof BaseDocumentService>) {
    super(...args);
    activeServices.push(this);
  }
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-figma-'));
  temporaryDirectories.push(directory);
  return directory;
}

interface AxisAlignedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function transformedBox(node: SceneNode, width = node.width, height = node.height): AxisAlignedBox {
  const radians = node.rotation * Math.PI / 180;
  const cosine = Math.cos(radians);
  const sine = Math.sin(radians);
  const centerX = node.x + width / 2;
  const centerY = node.y + height / 2;
  const corners = [
    { x: -width / 2, y: -height / 2 },
    { x: width / 2, y: -height / 2 },
    { x: width / 2, y: height / 2 },
    { x: -width / 2, y: height / 2 },
  ].map((corner) => ({
    x: centerX + corner.x * cosine - corner.y * sine,
    y: centerY + corner.x * sine + corner.y * cosine,
  }));
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const minimumX = Math.min(...xs);
  const minimumY = Math.min(...ys);
  return {
    x: minimumX,
    y: minimumY,
    width: Math.max(...xs) - minimumX,
    height: Math.max(...ys) - minimumY,
  };
}

function boxesOverlap(left: AxisAlignedBox, right: AxisAlignedBox): boolean {
  return left.x < right.x + right.width && left.x + left.width > right.x &&
    left.y < right.y + right.height && left.y + left.height > right.y;
}

afterEach(async () => {
  await Promise.all(activeServices.splice(0).map((service) => service.close()));
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('parseFigmaUrl', () => {
  it('normalizes a Figma node URL', () => {
    expect(
      parseFigmaUrl('https://www.figma.com/design/abc123/App?node-id=1-42'),
    ).toEqual({ fileKey: 'abc123', nodeId: '1:42', editorType: 'design' });
  });

  it('supports official file and board routes', () => {
    expect(parseFigmaUrl('https://figma.com/file/key_2/App?node-id=10%3A7')).toEqual({
      fileKey: 'key_2',
      nodeId: '10:7',
      editorType: 'file',
    });
    expect(parseFigmaUrl('https://www.figma.com/board/key-3/Board?node-id=2-9')).toEqual({
      fileKey: 'key-3',
      nodeId: '2:9',
      editorType: 'board',
    });
  });

  it.each([
    'http://www.figma.com/design/abc123/App?node-id=1-42',
    'https://figma.example/design/abc123/App?node-id=1-42',
    'https://www.figma.com/proto/abc123/App?node-id=1-42',
    'https://www.figma.com/design/abc123/App',
    'https://user:password@www.figma.com/design/abc123/App?node-id=1-42',
    'https://www.figma.com:444/design/abc123/App?node-id=1-42',
  ])('rejects a non-importable URL: %s', (url) => {
    expect(() => parseFigmaUrl(url)).toThrowError(/Figma/i);
  });
});

describe('asset import routes', () => {
  it('places an asset outside the page-space AABB of a rotated root', async () => {
    const workspace = await temporaryDirectory();
    const document = createDefaultDocument('Rotated import placement');
    const rotatedRoot = document.nodes['frame-product']!;
    Object.assign(rotatedRoot, { x: 100, y: 0, width: 40, height: 40, rotation: 45 });
    const service = new DocumentService(new JsonRepository(workspace), document);
    const app = createApp({ service, assetStore: new AssetStore(workspace) });

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach(
        'file',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect width="80" height="40"/></svg>'),
        { filename: 'rotated.svg', contentType: 'image/svg+xml' },
      )
      .expect(201);

    const imported = response.body.document.nodes[response.body.nodeId] as SceneNode;
    expect(boxesOverlap(transformedBox(rotatedRoot), transformedBox(imported))).toBe(false);
  });

  it('places two consecutive imports deterministically without overlap', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Import placement'),
    );
    const app = createApp({ service, assetStore: new AssetStore(workspace) });
    const upload = (revision: number, name: string) => request(app)
      .post('/api/import/assets')
      .field('expectedRevision', String(revision))
      .field('pageId', 'page-product')
      .attach(
        'file',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect width="80" height="40"/></svg>'),
        { filename: name, contentType: 'image/svg+xml' },
      );

    const first = await upload(0, 'first.svg').expect(201);
    const second = await upload(1, 'second.svg').expect(201);
    const firstNode = second.body.document.nodes[first.body.nodeId];
    const secondNode = second.body.document.nodes[second.body.nodeId];

    expect({ x: firstNode.x, y: firstNode.y }).not.toEqual({ x: secondNode.x, y: secondNode.y });
    expect(
      firstNode.x + firstNode.width <= secondNode.x ||
      secondNode.x + secondNode.width <= firstNode.x ||
      firstNode.y + firstNode.height <= secondNode.y ||
      secondNode.y + secondNode.height <= firstNode.y,
    ).toBe(true);
    expect(Math.max(Math.abs(firstNode.x), Math.abs(firstNode.y), Math.abs(secondNode.x), Math.abs(secondNode.y)))
      .toBeLessThanOrEqual(1_000_000);
  });
  it('stores and registers a sanitized SVG as one revisioned node transaction', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Asset import'),
    );
    const assetStore = new AssetStore(workspace);
    const app = createApp({ service, assetStore });

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach(
        'file',
        Buffer.from('<svg viewBox="0 0 80 40"><script>x()</script><path d="M0 0L1 1"/></svg>'),
        { filename: 'safe.svg', contentType: 'application/octet-stream' },
      );

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body).toMatchObject({
      revision: 1,
      nodeId: expect.stringMatching(/^import-/),
      provenance: {
        source: 'local-asset',
        sourceName: 'safe.svg',
        lossWarnings: [expect.stringMatching(/제거/)],
      },
    });
    const node = response.body.document.nodes[response.body.nodeId];
    expect(node).toMatchObject({ type: 'svg', width: 80, height: 40 });
    expect(response.body.document.assets[node.assetId]).toMatchObject({
      mimeType: 'image/svg+xml',
      width: 80,
      height: 40,
    });
    const stored = await assetStore.read(node.assetId);
    expect(stored.bytes.toString('utf8')).not.toMatch(/script/i);
  });

  it('does not report a loss warning for harmless SVG formatting changes', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Clean SVG'));
    const app = createApp({ service, assetStore: new AssetStore(workspace) });
    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach('file', Buffer.from('\n <svg viewBox="0 0 10 10">\n <path fill="#fff" d="M0 0"/>\n </svg>\n'), {
        filename: 'clean.svg', contentType: 'image/svg+xml',
      });

    expect(response.status).toBe(201);
    expect(response.body.lossWarnings).toEqual([]);
  });

  it.each(['fig', 'jam', 'deck'])('rejects proprietary .%s files with recovery guidance', async (extension) => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Proprietary import'),
    );
    const app = createApp({ service, assetStore: new AssetStore(workspace) });

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach('file', Buffer.from('private-format'), {
        filename: `design.${extension}`,
        contentType: 'application/octet-stream',
      });

    expect(response.status, JSON.stringify(response.body)).toBe(415);
    expect(response.body.error).toBe('PROPRIETARY_FIGMA_FILE');
    expect(response.body.message).toMatch(/Figma.*SVG\/PNG\/JPG.*링크/);
    expect(service.getDocument().revision).toBe(0);
  });

  it('maps truncated image data to a safe asset error without mutating the document', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Malformed import'),
    );
    const app = createApp({ service, assetStore: new AssetStore(workspace) });
    const truncatedPng = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach('file', truncatedPng, { filename: 'broken.png', contentType: 'image/png' });

    expect(response.status).toBe(415);
    expect(response.body).toMatchObject({ error: 'INVALID_ASSET' });
    expect(service.getDocument().revision).toBe(0);
  });

  it.each([
    ['stale revision', 'page-product', '9', 409, 'REVISION_CONFLICT'],
    ['invalid page', 'page-missing', '0', 404, 'PAGE_NOT_FOUND'],
  ])('preflights %s before processing or storing local bytes', async (_label, pageId, revision, status, code) => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Preflight'));
    const assetStore = new AssetStore(workspace);
    const put = vi.spyOn(assetStore, 'stage');
    const app = createApp({ service, assetStore });

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', revision)
      .field('pageId', pageId)
      .attach('file', Buffer.from('<svg viewBox="0 0 10 10"><path d="M0 0"/></svg>'), {
        filename: 'asset.svg', contentType: 'image/svg+xml',
      });

    expect(response.status).toBe(status);
    expect(response.body.error).toBe(code);
    expect(put).not.toHaveBeenCalled();
    await expect(readdir(assetStore.assetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rolls back a newly-created blob when the canonical command fails', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Rollback'));
    const assetStore = new AssetStore(workspace);
    vi.spyOn(service, 'execute').mockRejectedValueOnce(new Error('forced command failure'));
    const app = createApp({ service, assetStore });

    const response = await request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach('file', Buffer.from('<svg viewBox="0 0 10 10"><path d="M0 0"/></svg>'), {
        filename: 'asset.svg', contentType: 'image/svg+xml',
      });

    expect(response.status).toBe(500);
    await expect(readdir(assetStore.assetDirectory)).resolves.toEqual([]);
  });

  it('observes a closed local-import request before execute and rolls back the stage', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Abort local'));
    const execute = vi.spyOn(service, 'execute');
    const assetStore = new AssetStore(workspace);
    const rollback = vi.spyOn(assetStore, 'rollbackStage');
    const originalStage = assetStore.stage.bind(assetStore);
    let stageStarted!: () => void;
    let releaseStage!: () => void;
    const started = new Promise<void>((resolve) => { stageStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseStage = resolve; });
    vi.spyOn(assetStore, 'stage').mockImplementation(async (...args) => {
      const stage = await originalStage(...args);
      stageStarted();
      await release;
      return stage;
    });
    const app = createApp({ service, assetStore });
    const pending = request(app)
      .post('/api/import/assets')
      .field('expectedRevision', '0')
      .field('pageId', 'page-product')
      .attach('file', Buffer.from('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>'), {
        filename: 'cancel.svg', contentType: 'image/svg+xml',
      });
    const completion = pending.then(() => undefined, () => undefined);

    await started;
    pending.abort();
    releaseStage();
    await completion;
    await vi.waitFor(() => expect(rollback).toHaveBeenCalled(), { timeout: 1_000 });
    expect(execute).not.toHaveBeenCalled();
    expect(service.getDocument().revision).toBe(0);
    await expect(readdir(assetStore.assetDirectory)).resolves.toEqual([]);
  });
});

describe('importFigmaRender', () => {
  it('places consecutive mocked Figma imports after a larger resolved instance deterministically', async () => {
    const workspace = await temporaryDirectory();
    const document = createDefaultDocument('Resolved instance placement');
    const component = document.nodes['frame-complete']!;
    document.nodes['frame-complete'] = {
      ...component,
      type: 'component',
      componentKey: 'resolved-placement-master',
      width: 400,
      height: 100,
      autoLayout: null,
    };
    const storedInstance = document.nodes['frame-product']!;
    if (storedInstance.type !== 'frame') throw new Error('Expected default frame fixture');
    const {
      autoLayout: _instanceAutoLayout,
      clipContent: _instanceClipContent,
      ...instance
    } = storedInstance;
    document.nodes['frame-product'] = {
      ...instance,
      type: 'instance',
      width: 10,
      height: 10,
      componentId: 'frame-complete',
      overrides: {},
      rootOverrides: {},
    };
    const service = new DocumentService(new JsonRepository(workspace), document);
    const assetStore = new AssetStore(workspace);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({
          version: 'placement-version',
          nodes: {
            '1:42': {
              document: {
                name: 'Placed render',
                absoluteBoundingBox: { width: 80, height: 40 },
              },
            },
          },
        });
      }
      if (url.includes('/v1/images/')) {
        return Response.json({
          images: { '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg' },
        });
      }
      return new Response(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect width="80" height="40"/></svg>',
        { headers: { 'Content-Type': 'image/svg+xml' } },
      );
    });
    const ids = ['figma-placement-1', 'figma-placement-2'];
    const importAtRevision = (expectedRevision: number) => importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision,
      pageId: 'page-product',
    }, {
      assetStore,
      service,
      fetch: fetchMock as typeof fetch,
      createId: () => ids.shift()!,
      resolveHost: async () => ['8.8.8.8'],
      now: () => new Date('2026-07-17T00:00:00.000Z'),
    });

    const first = await importAtRevision(0);
    const second = await importAtRevision(1);
    const committed = service.getDocument();
    const firstNode = committed.nodes[first.nodeId]!;
    const secondNode = committed.nodes[second.nodeId]!;
    const resolvedInstanceBox = transformedBox(committed.nodes['frame-product']!, 400, 100);

    expect([first.revision, second.revision]).toEqual([1, 2]);
    expect([
      { x: firstNode.x, y: firstNode.y },
      { x: secondNode.x, y: secondNode.y },
    ]).toEqual([
      { x: 456, y: 40 },
      { x: 560, y: 40 },
    ]);
    expect(boxesOverlap(resolvedInstanceBox, transformedBox(firstNode))).toBe(false);
    expect(boxesOverlap(resolvedInstanceBox, transformedBox(secondNode))).toBe(false);
    expect(boxesOverlap(transformedBox(firstNode), transformedBox(secondNode))).toBe(false);
  });

  it('downloads one official render without retaining or forwarding the PAT', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Figma import'),
      { persistenceDelayMs: 0 },
    );
    const assetStore = new AssetStore(workspace);
    const token = 'figma-secret-token';
    const fetchCalls: Array<{ url: string; token: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, token: headers.get('X-Figma-Token') });
      if (url.includes('/v1/files/')) {
        return Response.json({
          name: 'Checkout',
          version: 'version-7',
          nodes: {
            '1:42': {
              document: {
                id: '1:42',
                name: 'Hero',
                absoluteBoundingBox: { x: 12, y: 8, width: 320, height: 180 },
              },
            },
          },
        });
      }
      if (url.includes('/v1/images/')) {
        return Response.json({
          images: {
            '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg',
          },
        });
      }
      return new Response(
        '<svg viewBox="0 0 320 180"><path onclick="x()" d="M0 0L1 1"/></svg>',
        { headers: { 'Content-Type': 'image/svg+xml' } },
      );
    });

    const result = await importFigmaRender(
      {
        url: 'https://www.figma.com/design/abc123/App?node-id=1-42&access_token=url-secret',
        token,
        expectedRevision: 0,
        pageId: 'page-product',
      },
      {
        assetStore,
        service,
        fetch: fetchMock as typeof fetch,
        now: () => new Date('2026-07-16T06:00:00.000Z'),
        createId: () => 'import-figma-1',
        resolveHost: async () => ['8.8.8.8'],
      },
    );

    expect(fetchCalls).toHaveLength(3);
    expect(fetchCalls.slice(0, 2).every((call) => call.token === token)).toBe(true);
    expect(fetchCalls[2]?.token).toBeNull();
    expect(result).toMatchObject({
      revision: 1,
      nodeId: 'import-figma-1',
      provenance: {
        source: 'figma-rest-render',
        sourceUrl: 'https://www.figma.com/design/abc123/App?node-id=1-42',
        fileKey: 'abc123',
        nodeId: '1:42',
        version: 'version-7',
        fetchedAt: '2026-07-16T06:00:00.000Z',
        lossWarnings: expect.arrayContaining([
          expect.stringMatching(/편집 가능한.*아닌.*렌더/),
          expect.stringMatching(/event|이벤트|제거/i),
        ]),
      },
    });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain('url-secret');
    expect(JSON.stringify(service.getDocument())).not.toContain(token);
    await service.flush();
    const persistedFiles = await readdir(workspace);
    const persisted = await Promise.all(
      persistedFiles
        .filter((name) => name.endsWith('.json'))
        .map((name) => readFile(join(workspace, name), 'utf8')),
    );
    expect(persisted.join('\n')).not.toContain(token);
    expect((await assetStore.read(result.asset.id)).bytes.toString('utf8')).not.toMatch(/onclick/i);
  });

  it('rolls back a staged render and skips execute when the request is aborted', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Cancelled Figma import'),
    );
    const execute = vi.spyOn(service, 'execute');
    const assetStore = new AssetStore(workspace);
    const controller = new AbortController();
    const originalStage = assetStore.stage.bind(assetStore);
    vi.spyOn(assetStore, 'stage').mockImplementation(async (...args) => {
      const stage = await originalStage(...args);
      controller.abort();
      return stage;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({
          nodes: { '1:42': { document: { name: 'Node', absoluteBoundingBox: { width: 10, height: 10 } } } },
        });
      }
      if (url.includes('/v1/images/')) {
        return Response.json({
          images: { '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg' },
        });
      }
      return new Response('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    });

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-product',
    }, {
      assetStore,
      service,
      fetch: fetchMock as typeof fetch,
      resolveHost: async () => ['8.8.8.8'],
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'FIGMA_CANCELLED' });
    expect(execute).not.toHaveBeenCalled();
    await expect(readdir(assetStore.assetDirectory)).resolves.toEqual([]);
  });

  it('rolls back the stage when abort wins the document commit barrier', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Commit-barrier Figma import'),
    );
    const assetStore = new AssetStore(workspace);
    const controller = new AbortController();
    const originalExecute = service.execute.bind(service);
    vi.spyOn(service, 'execute').mockImplementation((command, revision, signal) => {
      const result = originalExecute(command, revision, signal);
      controller.abort();
      return result;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({
          nodes: { '1:42': { document: { name: 'Node', absoluteBoundingBox: { width: 10, height: 10 } } } },
        });
      }
      if (url.includes('/v1/images/')) {
        return Response.json({
          images: { '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg' },
        });
      }
      return new Response('<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>');
    });

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-product',
    }, {
      assetStore,
      service,
      fetch: fetchMock as typeof fetch,
      resolveHost: async () => ['8.8.8.8'],
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    expect(service.getDocument().revision).toBe(0);
    expect(service.canUndo()).toBe(false);
    await expect(readdir(assetStore.assetDirectory)).resolves.toEqual([]);
  });

  it.each([
    ['https://evil.test/node.svg', async () => ['8.8.8.8']],
    ['https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg', async () => ['127.0.0.1']],
  ] as const)('rejects an arbitrary or private render target before downloading: %s', async (renderUrl, resolveHost) => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('SSRF import'),
    );
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({
          nodes: { '1:42': { document: { name: 'Node', absoluteBoundingBox: { width: 10, height: 10 } } } },
        });
      }
      return Response.json({ images: { '1:42': renderUrl } });
    });

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-product',
    }, {
      assetStore: new AssetStore(workspace),
      service,
      fetch: fetchMock as typeof fetch,
      resolveHost,
    })).rejects.toMatchObject({ code: 'FIGMA_RENDER_HOST_FORBIDDEN' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds a stalled render-host DNS lookup with the network timeout', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('DNS timeout'));
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({
          nodes: { '1:42': { document: { name: 'Node', absoluteBoundingBox: { width: 10, height: 10 } } } },
        });
      }
      return Response.json({
        images: { '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg' },
      });
    });

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-product',
    }, {
      assetStore: new AssetStore(workspace),
      service,
      fetch: fetchMock as typeof fetch,
      resolveHost: async () => new Promise((resolve) => setTimeout(() => resolve(['8.8.8.8']), 30)),
      timeoutMs: 5,
    })).rejects.toMatchObject({ code: 'FIGMA_TIMEOUT' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('validates every manual redirect and rejects an escape from the render allowlist', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Redirect'));
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/v1/files/')) {
        return Response.json({ nodes: { '1:42': { document: { absoluteBoundingBox: { width: 10, height: 10 } } } } });
      }
      if (url.includes('/v1/images/')) {
        return Response.json({ images: { '1:42': 'https://figma-alpha-api.s3.us-west-2.amazonaws.com/node.svg' } });
      }
      return new Response(null, { status: 302, headers: { Location: 'https://evil.test/escape.svg' } });
    });

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42', token: 'secret', expectedRevision: 0, pageId: 'page-product',
    }, {
      assetStore: new AssetStore(workspace), service, fetch: fetchMock as typeof fetch,
      resolveHost: async () => ['8.8.8.8'],
    })).rejects.toMatchObject({ code: 'FIGMA_RENDER_HOST_FORBIDDEN' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('maps transport, timeout, and invalid JSON failures to typed Korean errors', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Transport'));
    const common = {
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42', token: 'secret', expectedRevision: 0, pageId: 'page-product',
    };
    const cases = [
      {
        fetch: vi.fn(async () => { throw new TypeError('socket secret details'); }),
        code: 'FIGMA_NETWORK_ERROR',
      },
      {
        fetch: vi.fn(async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        })),
        code: 'FIGMA_TIMEOUT',
        timeoutMs: 5,
      },
      {
        fetch: vi.fn(async () => new Response('{broken', { status: 200, headers: { 'Content-Type': 'application/json' } })),
        code: 'FIGMA_INVALID_RESPONSE',
      },
      {
        fetch: vi.fn(async () => new Response('{}', {
          status: 200,
          headers: { 'Content-Length': String(5 * 1024 * 1024 + 1) },
        })),
        code: 'FIGMA_RESPONSE_TOO_LARGE',
      },
    ];

    for (const current of cases) {
      await expect(importFigmaRender(common, {
        assetStore: new AssetStore(workspace), service, fetch: current.fetch as typeof fetch,
        ...(current.timeoutMs === undefined ? {} : { timeoutMs: current.timeoutMs }),
      })).rejects.toMatchObject({ code: current.code, message: expect.stringMatching(/[가-힣]/) });
    }
  });

  it.each([
    [401, 'FIGMA_AUTH_REQUIRED', /토큰/],
    [403, 'FIGMA_ACCESS_DENIED', /권한/],
    [404, 'FIGMA_NOT_FOUND', /링크|node-id/],
    [429, 'FIGMA_RATE_LIMITED', /요청 한도/],
  ] as const)('maps Figma %s without an automatic retry', async (status, code, message) => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Figma error'),
    );
    const fetchMock = vi.fn(async () => new Response(null, {
      status,
      headers: status === 429 ? { 'Retry-After': '17' } : undefined,
    }));

    await expect(importFigmaRender(
      {
        url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
        token: 'secret',
        expectedRevision: 0,
        pageId: 'page-product',
      },
      { assetStore: new AssetStore(workspace), service, fetch: fetchMock as typeof fetch },
    )).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(service.getDocument().revision).toBe(0);
  });

  it('normalizes an HTTP-date Retry-After value to seconds', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Figma retry date'),
    );
    const fetchMock = vi.fn(async () => new Response(null, {
      status: 429,
      headers: { 'Retry-After': 'Thu, 16 Jul 2026 06:00:10 GMT' },
    }));

    await expect(importFigmaRender({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-product',
    }, {
      assetStore: new AssetStore(workspace),
      service,
      fetch: fetchMock as typeof fetch,
      now: () => new Date('2026-07-16T06:00:00.000Z'),
    })).rejects.toMatchObject({ code: 'FIGMA_RATE_LIMITED', retryAfter: '10' });
  });
});

describe('Figma import API', () => {
  it('propagates Retry-After without echoing or retrying the one-request PAT', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Figma API'),
    );
    const figmaFetch = vi.fn(async () => new Response(null, {
      status: 429,
      headers: { 'Retry-After': '17' },
    }));
    const app = createApp({
      service,
      assetStore: new AssetStore(workspace),
      figmaFetch: figmaFetch as typeof fetch,
    });

    const response = await request(app).post('/api/import/figma').send({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'api-route-secret',
      expectedRevision: 0,
      pageId: 'page-product',
    });

    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('17');
    expect(response.body).toMatchObject({
      error: 'FIGMA_RATE_LIMITED',
      retryAfter: '17',
    });
    expect(JSON.stringify(response.body)).not.toContain('api-route-secret');
    expect(figmaFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale revision before using the PAT or making a network request', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), createDefaultDocument('Figma preflight'));
    const figmaFetch = vi.fn();
    const assetStore = new AssetStore(workspace);
    const app = createApp({ service, assetStore, figmaFetch: figmaFetch as typeof fetch });

    const response = await request(app).post('/api/import/figma').send({
      url: 'https://www.figma.com/design/abc123/App?node-id=1-42',
      token: 'must-not-be-used', expectedRevision: 7, pageId: 'page-product',
    });

    expect(response.status).toBe(409);
    expect(figmaFetch).not.toHaveBeenCalled();
    await expect(readdir(assetStore.assetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
