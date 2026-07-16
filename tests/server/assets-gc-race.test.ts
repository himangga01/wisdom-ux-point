import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const deleteControl = vi.hoisted(() => ({
  target: '' as string,
  beforeDeleteCheck: undefined as (() => Promise<void>) | undefined,
  paused: false,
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

const directories: string[] = [];
const pngBytes = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

afterEach(async () => {
  deleteControl.target = '';
  deleteControl.beforeDeleteCheck = undefined;
  deleteControl.paused = false;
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
    const release = store.leaseAssets([asset.id]);
    resumeDeleteCheck();
    await collecting;

    await expect(store.read(asset.id)).resolves.toMatchObject({ metadata: { id: asset.id } });
    await release();
    await store.collectGarbage(new Set());
    await expect(store.read(asset.id)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  });
});
