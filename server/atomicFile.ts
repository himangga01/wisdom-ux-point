import { randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export type TemporaryFileWriter = (path: string, bytes: Uint8Array) => Promise<void>;

export interface AtomicWriteOptions {
  writeTemporary?: TemporaryFileWriter;
}

async function durableTemporaryWrite(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectoryDurably(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    try {
      await handle.sync();
    } catch (error) {
      if (!(
        process.platform === 'win32' &&
        error instanceof Error && 'code' in error && error.code === 'EPERM'
      )) throw error;
      // Windows does not expose directory fsync. The file itself was fsynced before rename.
    }
  } finally {
    await handle.close();
  }
}

export async function writeFileAtomically(
  path: string,
  bytes: Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const directory = dirname(path);
  const temporaryPath = join(directory, `.${basename(path)}.${randomUUID()}.tmp`);
  let published = false;
  try {
    await (options.writeTemporary ?? durableTemporaryWrite)(temporaryPath, bytes);
    await rename(temporaryPath, path);
    published = true;
    await syncDirectoryDurably(directory);
  } finally {
    if (!published) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
