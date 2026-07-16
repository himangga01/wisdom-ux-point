import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const deleteControl = vi.hoisted(() => ({
  target: '' as string,
  beforeDeleteCheck: undefined as (() => Promise<void>) | undefined,
  paused: false,
  scanTarget: '' as string,
  beforeScan: undefined as (() => Promise<void>) | undefined,
  scanPaused: false,
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const pauseOnce = async (path: Parameters<typeof actual.stat>[0]) => {
    if (
      String(path) === deleteControl.target &&
      deleteControl.beforeDeleteCheck !== undefined &&
      !deleteControl.paused
    ) {
      deleteControl.paused = true;
      await deleteControl.beforeDeleteCheck();
    }
  };
  return {
    ...actual,
    readdir: async (path: Parameters<typeof actual.readdir>[0], options?: Parameters<typeof actual.readdir>[1]) => {
      if (
        String(path) === deleteControl.scanTarget &&
        deleteControl.beforeScan !== undefined &&
        !deleteControl.scanPaused
      ) {
        deleteControl.scanPaused = true;
        await deleteControl.beforeScan();
      }
      return actual.readdir(path, options as never);
    },
    stat: async (path: Parameters<typeof actual.stat>[0], options?: Parameters<typeof actual.stat>[1]) => {
      await pauseOnce(path);
      return actual.stat(path, options as never);
    },
    unlink: async (path: Parameters<typeof actual.unlink>[0]) => {
      // The fallback keeps the test deterministic against the pre-fix implementation,
      // which does not perform a final stat/recheck before unlinking.
      await pauseOnce(path);
      return actual.unlink(path);
    },
  };
});

import { AssetStore } from '../../server/assets.js';
import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';

const directories: string[] = [];
const pngBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

afterEach(async () => {
  deleteControl.target = '';
  deleteControl.beforeDeleteCheck = undefined;
  deleteControl.paused = false;
  deleteControl.scanTarget = '';
  deleteControl.beforeScan = undefined;
  deleteControl.scanPaused = false;
  await Promise.all(directories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe('AssetStore garbage collection lease race', () => {
  it('rechecks a lease acquired after the scan before unlinking the same blob', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'localframe-gc-race-'));
    directories.push(workspace);
    const store = new AssetStore(workspace);
    const asset = await store.put(pngBytes, 'image/png');
    deleteControl.target = join(workspace, asset.relativePath);
    let reachedDeleteCheck!: () => void;
    let resumeDeleteCheck!: () => void;
    const atDeleteCheck = new Promise<void>((resolve) => { reachedDeleteCheck = resolve; });
    const deleteCheckGate = new Promise<void>((resolve) => { resumeDeleteCheck = resolve; });
    deleteControl.beforeDeleteCheck = async () => {
      reachedDeleteCheck();
      await deleteCheckGate;
    };

    const collecting = store.collectGarbage(new Set());
    await atDeleteCheck;
    const leasing = store.leaseAssets([asset.id]);
    resumeDeleteCheck();
    await collecting;

    await expect(leasing).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
    await expect(store.read(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  });

  it('uses the latest durable retained set when release schedules garbage collection', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'localframe-gc-reretain-'));
    directories.push(workspace);
    const store = new AssetStore(workspace);
    const asset = await store.put(pngBytes, 'image/png');
    const initial = createDefaultDocument('Initially retained');
    initial.assets[asset.id] = asset;
    initial.nodes['old-image'] = {
      id: 'old-image', type: 'image', name: 'Old image', parentId: 'frame-product',
      children: [], x: 0, y: 0, width: 10, height: 10, rotation: 0,
      visible: true, locked: false, opacity: 1, fill: 'transparent', stroke: 'transparent',
      strokeWidth: 0, cornerRadius: 0, horizontalSizing: 'fixed', verticalSizing: 'fixed',
      assetId: asset.id, fit: 'fit',
    };
    initial.nodes['frame-product']!.children.push('old-image');
    const service = new DocumentService(new JsonRepository(workspace), initial, {
      historyEntries: 0,
    });
    createApp({ service, assetStore: store });
    const release = await store.leaseAssets([asset.id]);

    await service.execute({ type: 'deleteNode', nodeId: 'old-image' }, 0);
    await service.execute({
      type: 'updateNode', nodeId: 'frame-product', patch: { x: 1 },
    }, 1);
    const imported = createDefaultDocument('Durably re-retained');
    imported.assets[asset.id] = asset;
    imported.nodes['reimported-image'] = {
      id: 'reimported-image', type: 'image', name: 'Reimported', parentId: 'frame-product',
      children: [], x: 0, y: 0, width: 10, height: 10, rotation: 0,
      visible: true, locked: false, opacity: 1, fill: 'transparent', stroke: 'transparent',
      strokeWidth: 0, cornerRadius: 0, horizontalSizing: 'fixed', verticalSizing: 'fixed',
      assetId: asset.id, fit: 'fit',
    };
    imported.nodes['frame-product']!.children.push('reimported-image');
    await service.replaceDocument(imported, 2);

    deleteControl.scanTarget = store.assetDirectory;
    let reachedScan!: () => void;
    let resumeScan!: () => void;
    const atScan = new Promise<void>((resolve) => { reachedScan = resolve; });
    const scanGate = new Promise<void>((resolve) => { resumeScan = resolve; });
    deleteControl.beforeScan = async () => {
      reachedScan();
      await scanGate;
    };
    const releasing = release();
    await atScan;
    resumeScan();
    await releasing;
    await store.waitForLeaseCleanup();

    await expect(store.read(asset.id)).resolves.toMatchObject({ metadata: { id: asset.id } });
    expect(service.retainsAsset(asset.id)).toBe(true);
    await service.close();
  });
});
