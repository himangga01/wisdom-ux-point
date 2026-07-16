import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService } from '../../server/documentService.js';
import {
  importFigmaRender,
  parseFigmaUrl,
} from '../../server/figma.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-figma-'));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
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
});

describe('importFigmaRender', () => {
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
        return Response.json({ images: { '1:42': 'https://render.figma.test/node.svg' } });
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
        lossWarnings: [expect.stringMatching(/편집 가능한.*아닌.*렌더/)],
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
});
