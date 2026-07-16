import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonRepository } from '../../server/repository.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import { parseDocument } from '../../src/model/schema.js';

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

describe('JsonRepository', () => {
  it('returns null when no document has been saved', async () => {
    const repository = new JsonRepository(await temporaryDirectory());

    await expect(repository.load()).resolves.toBeNull();
  });

  it('atomically reloads the last valid document from its backup', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const document = createDefaultDocument('복구 테스트');

    await repository.save(document);
    await writeFile(repository.documentPath, '{broken', 'utf8');

    await expect(repository.load()).resolves.toEqual(document);
    expect(parseDocument(JSON.parse(await readFile(repository.documentPath, 'utf8')))).toEqual(
      document,
    );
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
});
