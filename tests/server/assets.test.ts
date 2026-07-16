import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { AssetStore, MAX_ASSET_BYTES } from '../../server/assets.js';
import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';

const temporaryDirectories: string[] = [];
const pngBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-assets-'));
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

describe('AssetStore', () => {
  it('deduplicates the same bytes and rejects executable MIME', async () => {
    const store = new AssetStore(await temporaryDirectory());

    const first = await store.put(pngBytes, 'image/png');
    const second = await store.put(pngBytes, 'image/png');

    expect(second.id).toBe(first.id);
    expect(first.id).toMatch(/^[a-f0-9]{64}$/);
    await expect(
      store.put(Buffer.from('console.log("unsafe")'), 'text/javascript'),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_ASSET' });
  });

  it('enforces the 10 MB limit before accepting an asset', async () => {
    const store = new AssetStore(await temporaryDirectory());

    await expect(
      store.put(Buffer.alloc(MAX_ASSET_BYTES + 1), 'image/png'),
    ).rejects.toMatchObject({ code: 'ASSET_TOO_LARGE' });
  });

  it('rejects declared MIME that does not match the byte signature', async () => {
    const store = new AssetStore(await temporaryDirectory());

    await expect(store.put(pngBytes, 'image/jpeg')).rejects.toMatchObject({
      code: 'ASSET_MIME_MISMATCH',
    });
  });

  it('sanitizes active SVG content before hashing and storage', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const unsafeSvg = Buffer.from(`
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
        <script>alert(1)</script>
        <foreignObject><div>unsafe</div></foreignObject>
        <style>@import url("https://bad.example/style.css");</style>
        <rect width="10" height="10" onclick="alert(2)" fill="url(https://bad.example/x)" />
      </svg>
    `);

    const metadata = await store.put(unsafeSvg, 'image/svg+xml');
    const stored = await store.read(metadata.id);
    const svg = stored.bytes.toString('utf8');

    expect(svg).toContain('<svg');
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).not.toMatch(/script|foreignObject|onclick|@import|bad\.example/i);
    expect(isAbsolute(metadata.relativePath)).toBe(false);
    expect(metadata.relativePath).toMatch(/^assets\//);
  });

  it('serves stored bytes with immutable same-origin headers', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const store = new AssetStore(workspaceDirectory);
    const metadata = await store.put(pngBytes, 'image/png');
    const service = new DocumentService(
      new JsonRepository(workspaceDirectory),
      createDefaultDocument('Asset API'),
    );
    const app = createApp({ service, assetStore: store });

    const response = await request(app).get(`/api/assets/${metadata.id}`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^image\/png/);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toContain('immutable');
    expect(response.headers.etag).toBe(`"${metadata.id}"`);
  });

  it('accepts uploads and returns an opaque same-origin URL', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const store = new AssetStore(workspaceDirectory);
    const service = new DocumentService(
      new JsonRepository(workspaceDirectory),
      createDefaultDocument('Asset API'),
    );
    const app = createApp({ service, assetStore: store });

    const response = await request(app)
      .post('/api/assets')
      .attach('file', pngBytes, { filename: 'asset.png', contentType: 'image/png' });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      mimeType: 'image/png',
      size: pngBytes.length,
      url: expect.stringMatching(/^\/api\/assets\/[a-f0-9]{64}$/),
    });
    expect(response.body.relativePath).toMatch(/^assets\//);
  });
});
