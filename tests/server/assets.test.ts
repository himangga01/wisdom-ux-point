import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { AssetStore, MAX_ASSET_BYTES } from '../../server/assets.js';
import { writeFileAtomically } from '../../server/atomicFile.js';
import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { WorkspaceStorageCoordinator } from '../../server/storageQuota.js';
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
  it('never publishes a partial asset and can retry after an injected EIO', async () => {
    const workspace = await temporaryDirectory();
    let failFirstWrite = true;
    const store = new AssetStore(workspace, undefined, async (path, bytes) => {
      if (!failFirstWrite) return writeFileAtomically(path, bytes);
      failFirstWrite = false;
      return writeFileAtomically(path, bytes, {
        writeTemporary: async (temporaryPath, pendingBytes) => {
          await writeFile(temporaryPath, pendingBytes.subarray(0, 4));
          throw Object.assign(new Error('injected partial write'), { code: 'EIO' });
        },
      });
    });

    await expect(store.put(pngBytes, 'image/png')).rejects.toMatchObject({ code: 'EIO' });
    await expect(readdir(store.assetDirectory)).resolves.toEqual([]);
    const metadata = await store.put(pngBytes, 'image/png');
    await expect(store.read(metadata.id)).resolves.toMatchObject({ bytes: pngBytes });
  });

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

  it('serializes concurrent asset quota checks and preserves the accepted blob', async () => {
    const workspace = await temporaryDirectory();
    const storage = new WorkspaceStorageCoordinator(workspace, {
      workspaceBytes: pngBytes.length,
      assetBytes: pngBytes.length,
      exportBytes: 1024,
      exportFiles: 10,
    });
    const store = new AssetStore(workspace, storage);
    const secondBytes = Buffer.concat([pngBytes.subarray(0, 8), Buffer.from([1])]);

    const results = await Promise.allSettled([
      store.put(pngBytes, 'image/png'),
      store.put(secondBytes, 'image/png'),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected).toMatchObject({ reason: { code: 'WORKSPACE_QUOTA_EXCEEDED' } });
    const accepted = results.find((result) => result.status === 'fulfilled');
    if (accepted?.status !== 'fulfilled') throw new Error('expected accepted asset');
    await expect(store.read(accepted.value.id)).resolves.toMatchObject({
      metadata: { id: accepted.value.id },
    });
  });

  it('reclaims an unreferenced asset after history eviction and unblocks quota', async () => {
    const workspace = await temporaryDirectory();
    const secondBytes = Buffer.concat([pngBytes, Buffer.from([1])]);
    const storage = new WorkspaceStorageCoordinator(workspace, {
      workspaceBytes: secondBytes.length,
      assetBytes: secondBytes.length,
      exportBytes: 1024,
      exportFiles: 10,
    });
    const store = new AssetStore(workspace, storage);
    const first = await store.put(pngBytes, 'image/png');
    const document = createDefaultDocument('Asset GC');
    document.assets[first.id] = first;
    document.nodes['image-gc'] = {
      id: 'image-gc',
      type: 'image',
      name: 'Image GC',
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
      assetId: first.id,
      fit: 'fit',
    };
    document.nodes['frame-product']!.children.push('image-gc');
    const service = new DocumentService(new JsonRepository(workspace), document, {
      historyEntries: 0,
    });
    const app = createApp({ service, assetStore: store });
    expect(app).toBeDefined();

    await service.execute({ type: 'deleteNode', nodeId: 'image-gc' }, 0);
    await expect(store.read(first.id)).resolves.toMatchObject({ metadata: { id: first.id } });
    await service.execute({
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 1 },
    }, 1);

    await expect(store.put(secondBytes, 'image/png')).resolves.toMatchObject({
      id: expect.not.stringMatching(first.id),
    });
    expect(service.getDocument().assets[first.id]).toBeUndefined();
    await expect(store.read(first.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  });

  it('reclaims a leased unreferenced asset after release without another mutation and unblocks exact quota', async () => {
    const workspace = await temporaryDirectory();
    const secondBytes = Buffer.concat([pngBytes, Buffer.from([1])]);
    const storage = new WorkspaceStorageCoordinator(workspace, {
      workspaceBytes: secondBytes.length,
      assetBytes: secondBytes.length,
      exportBytes: 1024,
      exportFiles: 10,
    });
    const store = new AssetStore(workspace, storage);
    const first = await store.put(pngBytes, 'image/png');
    const document = createDefaultDocument('Lease release GC');
    document.assets[first.id] = first;
    document.nodes['leased-image'] = {
      id: 'leased-image',
      type: 'image',
      name: 'Leased image',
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
      assetId: first.id,
      fit: 'fit',
    };
    document.nodes['frame-product']!.children.push('leased-image');
    const service = new DocumentService(new JsonRepository(workspace), document, {
      historyEntries: 0,
    });
    createApp({ service, assetStore: store });
    const release = await store.leaseAssets([first.id]);

    await service.execute({ type: 'deleteNode', nodeId: 'leased-image' }, 0);
    await service.execute({
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 1 },
    }, 1);
    await expect(store.put(secondBytes, 'image/png')).rejects.toMatchObject({
      code: 'WORKSPACE_QUOTA_EXCEEDED',
    });

    await release();
    await store.waitForLeaseCleanup();

    await expect(store.put(secondBytes, 'image/png')).resolves.toMatchObject({
      id: expect.not.stringMatching(first.id),
    });
    await expect(store.read(first.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    await service.close();
  });

  it('settles scheduled lease cleanup without an unhandled rejection after service shutdown', async () => {
    const workspace = await temporaryDirectory();
    const store = new AssetStore(workspace);
    const asset = await store.put(pngBytes, 'image/png');
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Closing lease cleanup'),
      { historyEntries: 0 },
    );
    createApp({ service, assetStore: store });
    const release = await store.leaseAssets([asset.id]);

    await service.close();
    await expect(release()).resolves.toBeUndefined();
    await expect(store.waitForLeaseCleanup()).resolves.toBeUndefined();
    await expect(store.read(asset.id)).resolves.toMatchObject({ metadata: { id: asset.id } });
  });

  it('coalesces concurrent last-lease releases while cleanup is already running', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const assets = await Promise.all([0, 1, 2].map((suffix) =>
      store.put(Buffer.concat([pngBytes, Buffer.from([suffix])]), 'image/png')));
    const releases = await Promise.all(assets.map((asset) => store.leaseAssets([asset.id])));
    let cleanupCalls = 0;
    let markFirstCleanup!: () => void;
    let releaseFirstCleanup!: () => void;
    const firstCleanup = new Promise<void>((resolve) => { markFirstCleanup = resolve; });
    const firstCleanupGate = new Promise<void>((resolve) => { releaseFirstCleanup = resolve; });
    store.setLeaseCleanupWakeup(async () => {
      cleanupCalls += 1;
      if (cleanupCalls === 1) {
        markFirstCleanup();
        await firstCleanupGate;
      }
    });

    await releases[0]!();
    await firstCleanup;
    await Promise.all([releases[1]!(), releases[2]!()]);
    releaseFirstCleanup();
    await store.waitForLeaseCleanup();

    expect(cleanupCalls).toBe(2);
  });

  it('schedules cleanup after rolling back a partially acquired asset lease set', async () => {
    const workspace = await temporaryDirectory();
    const store = new AssetStore(workspace);
    const asset = await store.put(pngBytes, 'image/png');
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Partial lease cleanup'),
      { historyEntries: 0 },
    );
    createApp({ service, assetStore: store });

    await expect(store.leaseAssets([asset.id, 'f'.repeat(64)])).rejects.toMatchObject({
      code: 'ASSET_NOT_FOUND',
    });
    await store.waitForLeaseCleanup();

    await expect(store.read(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    await service.close();
  });

  it('protects an active staged asset from unrelated garbage collection', async () => {
    const workspace = await temporaryDirectory();
    const store = new AssetStore(workspace);
    const stage = await store.stage(pngBytes, 'image/png');
    const service = new DocumentService(
      new JsonRepository(workspace),
      createDefaultDocument('Stage lease'),
      { historyEntries: 0 },
    );
    createApp({ service, assetStore: store });

    await service.execute({
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 1 },
    }, 0);
    await service.execute({
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 2 },
    }, 1);

    await expect(store.read(stage.metadata.id)).resolves.toMatchObject({
      metadata: { id: stage.metadata.id },
    });
    await expect(store.rollbackStage(stage, () => false)).resolves.toBe(true);
    await expect(store.read(stage.metadata.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    await service.close();
  });

  it('does not trust a pre-existing same-hash asset without verifying its bytes', async () => {
    const workspace = await temporaryDirectory();
    const store = new AssetStore(workspace);
    const id = createHash('sha256').update(pngBytes).digest('hex');
    await mkdir(store.assetDirectory, { recursive: true });
    await writeFile(join(store.assetDirectory, `${id}.png`), Buffer.from('tampered'));

    await expect(store.put(pngBytes, 'image/png')).rejects.toMatchObject({ code: 'INVALID_ASSET' });
  });

  it('rejects a same-hash path that is not a bounded regular file', async () => {
    const workspace = await temporaryDirectory();
    const store = new AssetStore(workspace);
    const id = createHash('sha256').update(pngBytes).digest('hex');
    await mkdir(join(store.assetDirectory, `${id}.png`), { recursive: true });

    await expect(store.put(pngBytes, 'image/png')).rejects.toMatchObject({ code: 'INVALID_ASSET' });
  });

  it('does not unlink a same-hash blob while another concurrent stage can commit it', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const stages = await Promise.all([
      store.stage(pngBytes, 'image/png'),
      store.stage(pngBytes, 'image/png'),
    ]);
    const creator = stages.find((stage) => stage.created);
    const follower = stages.find((stage) => !stage.created);
    if (creator === undefined || follower === undefined) throw new Error('expected one creating stage');

    await expect(store.rollbackStage(creator, () => false)).resolves.toBe(false);
    await expect(store.read(creator.metadata.id)).resolves.toMatchObject({
      metadata: { id: creator.metadata.id },
    });
    await store.commitStage(follower);
    await expect(store.read(creator.metadata.id)).resolves.toMatchObject({
      metadata: { id: creator.metadata.id },
    });
  });

  it('preserves a same-hash blob when the follower commits before creator rollback', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const stages = await Promise.all([
      store.stage(pngBytes, 'image/png'),
      store.stage(pngBytes, 'image/png'),
    ]);
    const creator = stages.find((stage) => stage.created);
    const follower = stages.find((stage) => !stage.created);
    if (creator === undefined || follower === undefined) throw new Error('expected one creating stage');

    await store.commitStage(follower);
    await expect(store.rollbackStage(creator, () => false)).resolves.toBe(false);
    await expect(store.read(creator.metadata.id)).resolves.toMatchObject({
      metadata: { id: creator.metadata.id },
    });
  });

  it('enforces the 10 MB limit before accepting an asset', async () => {
    const store = new AssetStore(await temporaryDirectory());

    await expect(
      store.put(Buffer.alloc(MAX_ASSET_BYTES + 1), 'image/png'),
    ).rejects.toMatchObject({ code: 'ASSET_TOO_LARGE' });
  });

  it('returns a typed Korean recovery message for unsupported asset input', async () => {
    const store = new AssetStore(await temporaryDirectory());

    await expect(store.put(Buffer.from('not an image'), 'text/plain')).rejects.toMatchObject({
      code: 'UNSUPPORTED_ASSET',
      message: '지원하지 않는 자산 형식입니다. PNG, JPG, WebP 또는 SVG 파일을 선택하세요.',
    });
  });

  it('rechecks the sanitized SVG size before hashing or writing', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const expandingSvg = Buffer.from(`<svg><text>${'&'.repeat(2_200_000)}</text></svg>`);

    await expect(store.put(expandingSvg, 'image/svg+xml')).rejects.toMatchObject({
      code: 'ASSET_TOO_LARGE',
    });
    await expect(readdir(store.assetDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('checks byteLength before attempting to copy oversized input', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const oversized = new Proxy(new Uint8Array(0), {
      get(target, property) {
        if (property === 'byteLength') return MAX_ASSET_BYTES + 1;
        return Reflect.get(target, property, target);
      },
    });

    await expect(store.put(oversized, 'image/png')).rejects.toMatchObject({
      code: 'ASSET_TOO_LARGE',
    });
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

  it('rejects CSS-escaped and comment-obfuscated external SVG references', async () => {
    const store = new AssetStore(await temporaryDirectory());
    const obfuscatedSvg = Buffer.from(String.raw`
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">
        <defs><clipPath id="safe"><rect width="5" height="5" /></clipPath></defs>
        <rect id="escaped-url" fill="u\72l(\68ttps:\2f\2fevil.example/a)" />
        <rect id="comment-url" stroke="u/**/rl(\2f\2fevil.example/b)" />
        <rect id="escaped-scheme" fill="\6a avascript:evil.example" />
        <g id="local-reference" clip-path="url(#safe)"></g>
      </svg>
    `);

    const metadata = await store.put(obfuscatedSvg, 'image/svg+xml');
    const svg = (await store.read(metadata.id)).bytes.toString('utf8');

    expect(svg).toContain('clip-path="url(#safe)"');
    expect(svg).not.toMatch(/evil\.example|javascript|u\\72|\\2f|\/\*\*\//i);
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

  it('does not expose a raw asset upload endpoint outside a revisioned import', async () => {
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

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: 'ASSET_UPLOAD_NOT_FOUND' });
  });

  it('rejects a disallowed Origin before multipart bytes reach the asset store', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const store = new AssetStore(workspaceDirectory);
    await mkdir(store.assetDirectory, { recursive: true });
    const service = new DocumentService(
      new JsonRepository(workspaceDirectory),
      createDefaultDocument('Asset origin'),
    );
    const app = createApp({
      service,
      assetStore: store,
      development: true,
      editorOrigin: 'http://127.0.0.1:5173',
    });

    const response = await request(app)
      .post('/api/assets')
      .set('Origin', 'https://malicious.example')
      .attach('file', pngBytes, { filename: 'asset.png', contentType: 'image/png' });

    expect(response.status).toBe(403);
    expect(response.body.error).toBe('ORIGIN_FORBIDDEN');
    await expect(readdir(store.assetDirectory)).resolves.toEqual([]);
  });

  it('rejects extra multipart files and fields without storing an asset', async () => {
    const workspaceDirectory = await temporaryDirectory();
    const store = new AssetStore(workspaceDirectory);
    await mkdir(store.assetDirectory, { recursive: true });
    const service = new DocumentService(
      new JsonRepository(workspaceDirectory),
      createDefaultDocument('Asset limits'),
    );
    const app = createApp({ service, assetStore: store });

    const extraFile = await request(app)
      .post('/api/assets')
      .attach('file', pngBytes, { filename: 'first.png', contentType: 'image/png' })
      .attach('file', pngBytes, { filename: 'second.png', contentType: 'image/png' });
    const extraField = await request(app)
      .post('/api/assets')
      .field('description', 'not allowed')
      .attach('file', pngBytes, { filename: 'asset.png', contentType: 'image/png' });

    expect(extraFile.status).toBe(404);
    expect(extraFile.body).toMatchObject({ error: 'ASSET_UPLOAD_NOT_FOUND' });
    expect(extraField.status).toBe(404);
    expect(extraField.body).toMatchObject({ error: 'ASSET_UPLOAD_NOT_FOUND' });
    await expect(readdir(store.assetDirectory)).resolves.toEqual([]);
  });
});
