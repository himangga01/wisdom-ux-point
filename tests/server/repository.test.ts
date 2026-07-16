import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import { parseDocument } from '../../src/model/schema.js';
import type { RectNode } from '../../src/model/types.js';

const temporaryDirectories: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'localframe-repository-'));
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

function fillRect(id: string): RectNode {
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
    horizontalSizing: 'fill',
    verticalSizing: 'fixed',
  };
}

describe('JsonRepository', () => {
  it('returns null when no document has been saved', async () => {
    const repository = new JsonRepository(await temporaryDirectory());

    await expect(repository.load()).resolves.toBeNull();
  });

  it('atomically reloads the last valid document from its backup', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const document = createDefaultDocument('복구 테스트');

    await repository.save(document);
    const corruptBytes = '{broken';
    await writeFile(repository.documentPath, corruptBytes, 'utf8');

    await expect(repository.load()).resolves.toEqual(document);
    expect(parseDocument(JSON.parse(await readFile(repository.documentPath, 'utf8')))).toEqual(
      document,
    );
    const quarantine = (await readdir(repository.workspaceDirectory))
      .find((name) => /^document\.corrupt-\d+-[a-f0-9-]+\.json$/.test(name));
    expect(quarantine).toBeDefined();
    expect(await readFile(join(repository.workspaceDirectory, quarantine!), 'utf8')).toBe(corruptBytes);
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'recovered-from-backup',
      quarantinedFile: quarantine,
    });
    expect(JSON.stringify(repository.getRecoveryStatus())).not.toContain(repository.workspaceDirectory);
  });

  it('quarantines an unrecoverable current document and starts fresh with typed metadata', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    await writeFile(repository.documentPath, '{still-broken', 'utf8');

    await expect(repository.load()).resolves.toBeNull();

    const quarantine = (await readdir(repository.workspaceDirectory))
      .find((name) => name.startsWith('document.corrupt-'));
    expect(quarantine).toBeDefined();
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'started-fresh-after-corruption',
      quarantinedFile: quarantine,
    });
    expect(JSON.parse(await readFile(repository.recoveryPath, 'utf8'))).toMatchObject({
      state: 'started-fresh-after-corruption',
      quarantinedFile: quarantine,
    });
  });

  it('keeps the prior valid revision when replacing the current document', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const original = createDefaultDocument('이전 정상본');
    const next = structuredClone(original);
    next.revision = 1;
    next.name = '새 정상본';

    await repository.save(original);
    await repository.save(next);
    await writeFile(repository.documentPath, '{broken', 'utf8');

    await expect(repository.load()).resolves.toEqual(original);
  });

  it('starts fresh when both current and backup fail full validation', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const cyclic = createDefaultDocument('Cyclic backup');
    const frame = cyclic.nodes['frame-product'];
    if (frame?.type !== 'frame') throw new Error('Expected frame fixture');
    frame.horizontalSizing = 'hug';
    frame.autoLayout = {
      direction: 'horizontal',
      paddingTop: 0,
      paddingRight: 0,
      paddingBottom: 0,
      paddingLeft: 0,
      gap: 0,
      mainAxisAlignment: 'start',
      crossAxisAlignment: 'start',
    };
    frame.children.push('fill-child');
    cyclic.nodes['fill-child'] = fillRect('fill-child');
    await writeFile(repository.documentPath, '{broken', 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(cyclic), 'utf8');

    await expect(repository.load()).resolves.toBeNull();
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'started-fresh-after-corruption',
      quarantinedFile: expect.stringMatching(/^document\.corrupt-/),
    });
  });

  it('uses an injected validator for current and backup recovery', async () => {
    const directory = await temporaryDirectory();
    const validator = vi.fn((input: unknown) => {
      const document = parseDocument(input);
      if (document.name === 'Rejected current') {
        throw new Error('Rejected by test validator');
      }
      return { ...document, name: `Validated ${document.name}` };
    });
    const repository = new JsonRepository(directory, validator);
    const current = createDefaultDocument('Rejected current');
    const backup = createDefaultDocument('Accepted backup');
    await writeFile(repository.documentPath, JSON.stringify(current), 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    await expect(repository.load()).resolves.toMatchObject({
      name: 'Validated Accepted backup',
    });
    expect(validator).toHaveBeenCalledTimes(2);
    expect(parseDocument(JSON.parse(await readFile(repository.documentPath, 'utf8')))).toMatchObject(
      { name: 'Validated Accepted backup' },
    );
  });

  it('propagates operational load errors without attempting backup restoration', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const backup = createDefaultDocument('Untouched backup');
    await mkdir(repository.documentPath);
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    const error = await repository.load().then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toMatchObject({ code: expect.stringMatching(/EISDIR|EACCES|EPERM/) });
    await expect(stat(repository.documentPath)).resolves.toMatchObject({});
    await expect(stat(repository.temporaryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(repository.backupPath, 'utf8')).toBe(JSON.stringify(backup));
  });

  it('propagates operational save errors before writing or deleting files', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const backup = createDefaultDocument('Untouched backup');
    await mkdir(repository.documentPath);
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    const error = await repository.save(createDefaultDocument('New document')).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toMatchObject({ code: expect.stringMatching(/EISDIR|EACCES|EPERM/) });
    await expect(stat(repository.documentPath)).resolves.toMatchObject({});
    await expect(stat(repository.temporaryPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(repository.backupPath, 'utf8')).toBe(JSON.stringify(backup));
  });
});
