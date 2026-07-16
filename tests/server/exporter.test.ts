import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import request from 'supertest';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../server/app.js';
import { AssetStore } from '../../server/assets.js';
import { DocumentService } from '../../server/documentService.js';
import { Exporter, serializeSvg } from '../../server/exporter.js';
import { writeFileAtomically } from '../../server/atomicFile.js';
import { JsonRepository } from '../../server/repository.js';
import { WorkspaceStorageCoordinator } from '../../server/storageQuota.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import type { ProjectDocument, RectNode, TextNode } from '../../src/model/types.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-export-'));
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

function baseNode(id: string, parentId: string | null) {
  return {
    id,
    name: id,
    parentId,
    children: [] as string[],
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: 'transparent',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
}

function exportFixture(): ProjectDocument {
  const document = createDefaultDocument('Export fixture');
  const frame = {
    ...document.nodes['frame-product']!,
    id: 'frame-1',
    name: 'Frame',
    children: ['rect-1', 'text-1'],
    width: 390,
    height: 844,
  };
  const rect: RectNode = {
    ...baseNode('rect-1', frame.id),
    type: 'rect',
    x: 24,
    y: 32,
    width: 120,
    height: 72,
    cornerRadius: 12,
    fill: '#7c5cff',
  };
  const text: TextNode = {
    ...baseNode('text-1', frame.id),
    type: 'text',
    x: 24,
    y: 120,
    width: 200,
    height: 48,
    fill: '#111827',
    text: '<Export & safe>',
    fontFamily: 'Inter',
    fontSize: 18,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'left',
  };
  document.pages['page-product']!.rootIds = [frame.id];
  document.nodes = {
    [frame.id]: frame,
    [rect.id]: rect,
    [text.id]: text,
    'frame-complete': document.nodes['frame-complete']!,
  };
  return document;
}

describe('serializeSvg', () => {
  it('returns a typed Korean recovery message when the export page is missing', () => {
    expect(() => serializeSvg(exportFixture(), { pageId: 'missing-page' })).toThrowError(
      '내보낼 페이지를 찾을 수 없습니다. 페이지를 다시 선택하세요.',
    );
  });

  it('serializes canonical geometry without editor overlays', () => {
    const svg = serializeSvg(exportFixture(), { pageId: 'page-product' });

    expect(svg).toContain('viewBox="0 0 390 844"');
    expect(svg).toContain('data-node-id="frame-1"');
    expect(svg).toContain('&lt;Export &amp; safe&gt;');
    expect(svg).not.toContain('selection-handle');
  });

  it('does not emit remote paint values from the canonical model', () => {
    const document = exportFixture();
    document.nodes['rect-1']!.fill = 'url(https://evil.test/paint.svg)';

    const svg = serializeSvg(document, { pageId: 'page-product' });

    expect(svg).not.toMatch(/https:|evil\.test/);
    expect(svg).toContain('fill="none"');
  });

  it('reports when an unsafe canonical paint is replaced during export', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    document.nodes['rect-1']!.fill = 'url(https://evil.test/paint.svg)';
    const exporter = new Exporter(workspace, new AssetStore(workspace));

    const result = await exporter.export(document, { pageId: 'page-product', format: 'svg' });

    expect(result.lossWarnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/paint|fill|stroke/i),
    ]));
    expect((await exporter.read(result.id)).bytes.toString('utf8')).toContain('fill="none"');
  });

  it('does not warn about unsafe paint inside a hidden subtree', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    document.nodes['hidden-frame'] = {
      ...frame,
      id: 'hidden-frame',
      name: 'Hidden frame',
      parentId: frame.id,
      children: [],
      visible: false,
      fill: 'url(https://evil.test/hidden-paint.svg)',
    };
    frame.children.push('hidden-frame');
    const exporter = new Exporter(workspace, new AssetStore(workspace));

    const result = await exporter.export(document, { pageId: 'page-product', format: 'svg' });

    expect(result.lossWarnings).not.toEqual(expect.arrayContaining([
      expect.stringMatching(/paint|fill|stroke/i),
    ]));
  });

  it('rejects cross-page selections and removes duplicate descendant roots', () => {
    const document = exportFixture();

    expect(() => serializeSvg(document, {
      pageId: 'page-product', nodeIds: ['frame-complete'],
    })).toThrowError(/page|페이지/i);

    const svg = serializeSvg(document, {
      pageId: 'page-product', nodeIds: ['frame-1', 'rect-1', 'frame-1'],
    });
    expect(svg.match(/data-node-id="frame-1"/g)).toHaveLength(1);
    expect(svg.match(/data-node-id="rect-1"/g)).toHaveLength(1);
  });

  it('composes ancestor rotation for a nested selection', () => {
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.x = 100;
    frame.y = 50;
    frame.width = 100;
    frame.height = 100;
    frame.rotation = 90;
    const rect = document.nodes['rect-1']!;
    rect.x = 10;
    rect.y = 20;
    rect.width = 20;
    rect.height = 10;
    rect.strokeWidth = 0;

    const svg = serializeSvg(document, { pageId: 'page-product', nodeIds: ['rect-1'] });

    expect(svg).toContain('viewBox="170 60 10 20"');
    expect(svg).toMatch(/matrix\(0 1 -1 0 200 50\)/);
  });

  it('includes stroke and unclipped descendants but respects frame clipping', () => {
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.width = 100;
    frame.height = 100;
    const rect = document.nodes['rect-1']!;
    rect.x = 90;
    rect.y = 40;
    rect.width = 20;
    rect.height = 20;
    rect.stroke = '#000000';
    rect.strokeWidth = 10;
    frame.children = ['rect-1'];
    if (frame.type !== 'frame') throw new Error('fixture frame missing');
    frame.clipContent = false;

    expect(serializeSvg(document, { pageId: 'page-product' })).toContain(
      'viewBox="0 0 115 100"',
    );
    frame.clipContent = true;
    expect(serializeSvg(document, { pageId: 'page-product' })).toContain(
      'viewBox="0 0 100 100"',
    );
  });

  it('does not count a transparent container as painted visual bounds', () => {
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.fill = 'transparent';
    frame.stroke = 'transparent';
    frame.children = ['rect-1'];
    const rect = document.nodes['rect-1']!;
    rect.x = 90;
    rect.y = 40;
    rect.width = 20;
    rect.height = 20;

    expect(serializeSvg(document, { pageId: 'page-product' })).toContain(
      'viewBox="90 40 20 20"',
    );
  });

  it('clips descendants in local space before applying a rotated frame transform', () => {
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    if (frame.type !== 'frame') throw new Error('fixture frame missing');
    frame.x = 100;
    frame.y = 100;
    frame.width = 100;
    frame.height = 100;
    frame.rotation = 45;
    frame.fill = 'transparent';
    frame.stroke = 'transparent';
    frame.clipContent = true;
    frame.children = ['rect-1'];
    const rect = document.nodes['rect-1']!;
    rect.x = 90;
    rect.y = 40;
    rect.width = 30;
    rect.height = 20;

    expect(serializeSvg(document, { pageId: 'page-product' })).toContain(
      'viewBox="171.2132 171.2132 21.2132 21.2132"',
    );
  });

  it('rejects an expanded node tree before resolving more than 1,000 nodes', () => {
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.children = [];
    for (let index = 0; index < 1_000; index += 1) {
      const id = `rect-${index + 10}`;
      document.nodes[id] = { ...baseNode(id, frame.id), type: 'rect' };
      frame.children.push(id);
    }

    expect(() => serializeSvg(document, { pageId: 'page-product' })).toThrowError(/1,000/);
  });
});

describe('Exporter', () => {
  it('never publishes a partial export and can retry after an injected EIO', async () => {
    const workspace = await temporaryDirectory();
    const assetStore = new AssetStore(workspace);
    let failFirstWrite = true;
    const exporter = new Exporter(workspace, assetStore, async (path, bytes) => {
      if (!failFirstWrite) return writeFileAtomically(path, bytes);
      failFirstWrite = false;
      return writeFileAtomically(path, bytes, {
        writeTemporary: async (temporaryPath, pendingBytes) => {
          await writeFile(temporaryPath, pendingBytes.subarray(0, 8));
          throw Object.assign(new Error('injected export EIO'), { code: 'EIO' });
        },
      });
    });

    await expect(exporter.export(exportFixture(), {
      pageId: 'page-product', format: 'svg',
    })).rejects.toMatchObject({ code: 'EIO' });
    await expect(readdir(exporter.exportDirectory)).resolves.toEqual([]);
    const result = await exporter.export(exportFixture(), {
      pageId: 'page-product', format: 'svg',
    });
    await expect(exporter.read(result.id)).resolves.toMatchObject({ metadata: { id: result.id } });
  });

  it.each(['svg', 'png', 'jpg'] as const)('stores a bounded opaque %s export', async (format) => {
    const workspace = await temporaryDirectory();
    const assetStore = new AssetStore(workspace);
    const exporter = new Exporter(workspace, assetStore);

    const result = await exporter.export(exportFixture(), {
      pageId: 'page-product',
      format,
    });

    expect(result).toMatchObject({
      id: expect.stringMatching(/^[a-f0-9]{32}$/),
      format,
      relativePath: expect.stringMatching(new RegExp(`^exports/[a-f0-9]{32}\\.${format}$`)),
      url: expect.stringMatching(/^\/api\/exports\/[a-f0-9]{32}$/),
    });
    expect(result.lossWarnings.length).toBe(format === 'svg' ? 0 : format === 'png' ? 1 : 2);
    const stored = await exporter.read(result.id);
    expect(stored.bytes.length).toBeGreaterThan(20);
    expect(await readFile(join(workspace, result.relativePath))).toEqual(stored.bytes);
    if (format === 'png') expect(stored.bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
    if (format === 'jpg') expect(stored.bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  });

  it('inlines registered assets into SVG instead of exporting service URLs', async () => {
    const workspace = await temporaryDirectory();
    const assetStore = new AssetStore(workspace);
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#ff0000' },
    }).png().toBuffer();
    const asset = await assetStore.put(bytes, 'image/png');
    const document = exportFixture();
    document.assets[asset.id] = asset;
    document.nodes['image-1'] = {
      ...baseNode('image-1', 'frame-1'),
      type: 'image',
      x: 200,
      y: 32,
      assetId: asset.id,
      fit: 'fit',
    };
    document.nodes['frame-1']!.children.push('image-1');
    const exporter = new Exporter(workspace, assetStore);

    const result = await exporter.export(document, { pageId: 'page-product', format: 'svg' });
    const svg = (await exporter.read(result.id)).bytes.toString('utf8');

    expect(svg).toContain('href="data:image/png;base64,');
    expect(svg).not.toContain('/api/assets/');
  });

  it('leases source assets across concurrent history eviction and garbage collection', async () => {
    const workspace = await temporaryDirectory();
    const assetStore = new AssetStore(workspace);
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: '#00ff00' },
    }).png().toBuffer();
    const asset = await assetStore.put(bytes, 'image/png');
    const document = exportFixture();
    document.assets[asset.id] = asset;
    document.nodes['image-race'] = {
      ...baseNode('image-race', 'frame-1'),
      type: 'image',
      assetId: asset.id,
      fit: 'fit',
    };
    document.nodes['frame-1']!.children.push('image-race');
    const service = new DocumentService(new JsonRepository(workspace), document, {
      historyEntries: 0,
    });
    createApp({ service, assetStore });
    const exporter = new Exporter(workspace, assetStore);
    const originalRead = assetStore.read.bind(assetStore);
    let startRead!: () => void;
    let continueRead!: () => void;
    const readStarted = new Promise<void>((resolve) => { startRead = resolve; });
    const readGate = new Promise<void>((resolve) => { continueRead = resolve; });
    vi.spyOn(assetStore, 'read').mockImplementation(async (assetId) => {
      startRead();
      await readGate;
      return originalRead(assetId);
    });

    const exporting = exporter.export(service.getDocumentAtRevision(0), {
      pageId: 'page-product',
      format: 'svg',
    });
    await readStarted;
    await service.execute({ type: 'deleteNode', nodeId: 'image-race' }, 0);
    await service.execute({
      type: 'updateNode',
      nodeId: 'frame-1',
      patch: { x: 1 },
    }, 1);
    continueRead();

    await expect(exporting).resolves.toMatchObject({ format: 'svg' });
    await assetStore.collectGarbage(new Set());
    await expect(originalRead(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    await service.close();
  });

  it('rejects traversal-like export IDs before reading the filesystem', async () => {
    const workspace = await temporaryDirectory();
    const exporter = new Exporter(workspace, new AssetStore(workspace));

    await expect(exporter.read('../document')).rejects.toMatchObject({
      code: 'EXPORT_NOT_FOUND',
    });
  });

  it('evicts the least-recent export within injected workspace limits', async () => {
    const workspace = await temporaryDirectory();
    const storage = new WorkspaceStorageCoordinator(workspace, {
      workspaceBytes: 1024 * 1024,
      assetBytes: 1024,
      exportBytes: 1024 * 1024,
      exportFiles: 1,
    });
    const assetStore = new AssetStore(workspace, storage);
    const exporter = new Exporter(workspace, assetStore);
    const firstDocument = exportFixture();
    const first = await exporter.export(firstDocument, { pageId: 'page-product', format: 'svg' });
    const secondDocument = exportFixture();
    secondDocument.nodes['rect-1']!.fill = '#123456';

    const second = await exporter.export(secondDocument, { pageId: 'page-product', format: 'svg' });

    expect(second.id).not.toBe(first.id);
    await expect(exporter.read(first.id)).rejects.toMatchObject({ code: 'EXPORT_NOT_FOUND' });
    await expect(exporter.read(second.id)).resolves.toMatchObject({ metadata: { id: second.id } });
  });

  it('rejects a stored export whose bytes no longer match its opaque hash', async () => {
    const workspace = await temporaryDirectory();
    const exporter = new Exporter(workspace, new AssetStore(workspace));
    const result = await exporter.export(exportFixture(), { pageId: 'page-product', format: 'svg' });
    await writeFile(join(workspace, result.relativePath), Buffer.from('<svg/>'));

    await expect(exporter.read(result.id)).rejects.toMatchObject({ code: 'INVALID_EXPORT' });
  });

  it('rejects an existing export path that is not a bounded regular file', async () => {
    const workspace = await temporaryDirectory();
    const exporter = new Exporter(workspace, new AssetStore(workspace));
    const result = await exporter.export(exportFixture(), { pageId: 'page-product', format: 'svg' });
    const path = join(workspace, result.relativePath);
    await rm(path);
    await mkdir(path);

    await expect(
      exporter.export(exportFixture(), { pageId: 'page-product', format: 'svg' }),
    ).rejects.toMatchObject({ code: 'INVALID_EXPORT' });
  });

  it('rejects excessive dimensions before invoking Sharp', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    document.nodes['frame-1']!.width = 20_000;
    const exporter = new Exporter(workspace, new AssetStore(workspace));

    await expect(exporter.export(document, {
      pageId: 'page-product', format: 'png',
    })).rejects.toMatchObject({ code: 'EXPORT_LIMIT_EXCEEDED' });
  });

  it('rejects estimated embedded asset bytes before reading blobs', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.children = [];
    for (let index = 0; index < 6; index += 1) {
      const id = `asset-${index}`;
      document.assets[id] = { id, mimeType: 'image/png', size: 8 * 1024 * 1024, relativePath: `assets/${id}.png` };
      const nodeId = `image-${index}`;
      document.nodes[nodeId] = { ...baseNode(nodeId, frame.id), type: 'image', assetId: id, fit: 'fit' };
      frame.children.push(nodeId);
    }
    const assetStore = new AssetStore(workspace);
    const read = vi.spyOn(assetStore, 'read');
    const exporter = new Exporter(workspace, assetStore);

    await expect(exporter.export(document, {
      pageId: 'page-product', format: 'svg',
    })).rejects.toMatchObject({ code: 'EXPORT_LIMIT_EXCEEDED' });
    expect(read).not.toHaveBeenCalled();
  });

  it('budgets every serialized reference when one large asset is reused', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    frame.children = [];
    const assetId = 'a'.repeat(64);
    document.assets[assetId] = {
      id: assetId,
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
      relativePath: `assets/${assetId}.png`,
    };
    for (let index = 0; index < 5; index += 1) {
      const nodeId = `reused-image-${index}`;
      document.nodes[nodeId] = {
        ...baseNode(nodeId, frame.id),
        type: 'image',
        assetId,
        fit: 'fit',
      };
      frame.children.push(nodeId);
    }
    const assetStore = new AssetStore(workspace);
    const read = vi.spyOn(assetStore, 'read');
    const exporter = new Exporter(workspace, assetStore);

    await expect(exporter.export(document, {
      pageId: 'page-product',
      format: 'svg',
    })).rejects.toMatchObject({ code: 'EXPORT_LIMIT_EXCEEDED' });
    expect(read).not.toHaveBeenCalled();
  });

  it('does not budget or read large assets inside a hidden subtree', async () => {
    const workspace = await temporaryDirectory();
    const document = exportFixture();
    const frame = document.nodes['frame-1']!;
    const hiddenFrame = {
      ...frame,
      id: 'hidden-frame',
      name: 'Hidden frame',
      parentId: frame.id,
      children: [] as string[],
      visible: false,
    };
    document.nodes[hiddenFrame.id] = hiddenFrame;
    frame.children.push(hiddenFrame.id);
    const assetId = 'b'.repeat(64);
    document.assets[assetId] = {
      id: assetId,
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
      relativePath: `assets/${assetId}.png`,
    };
    for (let index = 0; index < 5; index += 1) {
      const nodeId = `hidden-image-${index}`;
      document.nodes[nodeId] = {
        ...baseNode(nodeId, hiddenFrame.id),
        type: 'image',
        assetId,
        fit: 'fit',
      };
      hiddenFrame.children.push(nodeId);
    }
    const assetStore = new AssetStore(workspace);
    const read = vi.spyOn(assetStore, 'read');
    const exporter = new Exporter(workspace, assetStore);

    await expect(exporter.export(document, {
      pageId: 'page-product',
      format: 'svg',
    })).resolves.toMatchObject({ format: 'svg', lossWarnings: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['png', /래스터/],
    ['jpg', /래스터|투명/],
  ] as const)('reports real %s conversion losses', async (format, warning) => {
    const workspace = await temporaryDirectory();
    const exporter = new Exporter(workspace, new AssetStore(workspace));

    const result = await exporter.export(exportFixture(), { pageId: 'page-product', format });

    expect(result.lossWarnings).toEqual(expect.arrayContaining([expect.stringMatching(warning)]));
  });
});

describe('export API', () => {
  it('honors the canonical revision and serves downloads by opaque ID', async () => {
    const workspace = await temporaryDirectory();
    const service = new DocumentService(new JsonRepository(workspace), exportFixture());
    const assetStore = new AssetStore(workspace);
    const app = createApp({
      service,
      assetStore,
      exporter: new Exporter(workspace, assetStore),
    });

    const stale = await request(app).post('/api/export').send({
      expectedRevision: 4,
      pageId: 'page-product',
      format: 'svg',
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: 'REVISION_CONFLICT', currentRevision: 0 });

    const created = await request(app).post('/api/export').send({
      expectedRevision: 0,
      pageId: 'page-product',
      format: 'svg',
    });
    expect(created.status).toBe(201);
    const download = await request(app).get(created.body.url);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toMatch(/^image\/svg\+xml/);
    expect(download.headers['content-disposition']).toMatch(/attachment/);
    expect(Buffer.from(download.body as Uint8Array).toString('utf8')).toContain(
      'data-node-id="frame-1"',
    );
  });
});
