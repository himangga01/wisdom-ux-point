import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  JsonRepository,
  MAX_QUARANTINE_FILES,
  PersistedDocumentValidationError,
  validatePersistedDocument,
} from '../../server/repository.js';
import { MAX_SERIALIZED_DOCUMENT_BYTES } from '../../server/limits.js';
import { DocumentService } from '../../server/documentService.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import { parseDocument } from '../../src/model/schema.js';
import type { ProjectDocument, RectNode } from '../../src/model/types.js';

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

function oversizedDocument(name: string) {
  const document = createDefaultDocument(name);
  document.name = 'x'.repeat(MAX_SERIALIZED_DOCUMENT_BYTES + 1024);
  return document;
}

function layoutInvalidDocument() {
  const document = createDefaultDocument('Layout-invalid persisted document');
  const parent = document.nodes['frame-product'];
  if (parent?.type !== 'frame') throw new Error('Missing fixture frame');
  const child = fillRect('fill-child');
  parent.children = [child.id];
  parent.horizontalSizing = 'hug';
  parent.autoLayout = {
    direction: 'horizontal',
    paddingTop: 0,
    paddingRight: 0,
    paddingBottom: 0,
    paddingLeft: 0,
    gap: 0,
    mainAxisAlignment: 'start',
    crossAxisAlignment: 'start',
  };
  document.nodes[child.id] = child;
  return document;
}

function invariantInvalidDocument() {
  const document = createDefaultDocument('Invariant-invalid persisted document');
  document.nodes.orphan = { ...fillRect('orphan'), parentId: null };
  return document;
}

async function seedQuarantines(directory: string, count: number): Promise<string[]> {
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const suffix = index.toString(16).padStart(12, '0');
    const name = `document.corrupt-${1000 + index}-00000000-0000-4000-8000-${suffix}.json`;
    await writeFile(join(directory, name), `old-${index}`, 'utf8');
    names.push(name);
  }
  return names;
}

function compactLimitDocument() {
  const document = createDefaultDocument('Compact persistence');
  document.pages = {};
  document.pageOrder = [];
  document.nodes = {};
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const pageId = `large-page-${pageIndex}`;
    const rootIds: string[] = [];
    document.pageOrder.push(pageId);
    document.pages[pageId] = {
      id: pageId,
      name: pageId,
      rootIds,
      ...(pageIndex === 0 ? { flowStart: true } : {}),
    };
    for (let nodeIndex = 0; nodeIndex < 500; nodeIndex += 1) {
      const nodeId = `large-node-${pageIndex}-${nodeIndex}`;
      rootIds.push(nodeId);
      document.nodes[nodeId] = {
        ...fillRect(nodeId),
        name: nodeId,
        parentId: null,
        provenance: {
          source: 'local-asset',
          fetchedAt: '2026-01-01T00:00:00.000Z',
          lossWarnings: Array.from({ length: 60 }, () => 'x'),
        },
      };
    }
  }
  return document;
}

describe('JsonRepository', () => {
  it('returns null when no document has been saved', async () => {
    const repository = new JsonRepository(await temporaryDirectory());

    await expect(repository.load()).resolves.toBeNull();
  });

  it('does not acknowledge a repository save when the containing directory sync fails', async () => {
    const directory = await temporaryDirectory();
    const syncError = Object.assign(new Error('directory fsync failed'), { code: 'EIO' });
    const syncDirectory = vi.fn(async () => { throw syncError; });
    const repository = new JsonRepository(directory, parseDocument, syncDirectory);

    await expect(repository.save(createDefaultDocument('Durable save'))).rejects.toBe(syncError);
    expect(syncDirectory).toHaveBeenCalledWith(directory);
  });

  it('syncs the workspace directory after recovery rename transactions', async () => {
    const directory = await temporaryDirectory();
    const syncDirectory = vi.fn(async () => undefined);
    const repository = new JsonRepository(directory, parseDocument, syncDirectory);
    const document = createDefaultDocument('Durable recovery');
    await repository.save(document);
    syncDirectory.mockClear();
    await writeFile(repository.documentPath, '{broken', 'utf8');

    await expect(repository.load()).resolves.toEqual(document);

    expect(syncDirectory).toHaveBeenCalledTimes(3);
    expect(syncDirectory).toHaveBeenCalledWith(directory);
  });

  it('removes only canonical root repository temp leftovers after recovery is decided', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const document = createDefaultDocument('Canonical temp cleanup');
    await repository.save(document);
    const canonicalTemps = [
      repository.temporaryPath,
      repository.backupTemporaryPath,
      repository.recoveryTemporaryPath,
    ];
    const userFiles = [
      join(directory, 'document.json.tmp.keep'),
      join(directory, 'document.backup.json.tmp-user'),
      join(directory, 'other.tmp'),
    ];
    await Promise.all(canonicalTemps.map((path) => writeFile(path, 'stale', 'utf8')));
    await Promise.all(userFiles.map((path) => writeFile(path, 'keep', 'utf8')));

    await expect(repository.load()).resolves.toEqual(document);

    await Promise.all(canonicalTemps.map((path) => expect(stat(path)).rejects.toMatchObject({
      code: 'ENOENT',
    })));
    await Promise.all(userFiles.map((path) => expect(readFile(path, 'utf8')).resolves.toBe('keep')));
  });

  it('round-trips a 6 MiB canonical document in compact current and backup files', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const document = compactLimitDocument();
    const canonicalBytes = Buffer.byteLength(JSON.stringify(document), 'utf8');
    expect(canonicalBytes).toBeGreaterThan(6 * 1024 * 1024);
    expect(canonicalBytes).toBeLessThan(MAX_SERIALIZED_DOCUMENT_BYTES);

    await repository.save(document);

    expect((await stat(repository.documentPath)).size).toBe(canonicalBytes + 1);
    expect((await stat(repository.backupPath)).size).toBe(canonicalBytes + 1);
    await expect(repository.load()).resolves.toEqual(document);
    expect(repository.getRecoveryStatus()).toMatchObject({ state: 'clean' });

    const restarted = new JsonRepository(directory);
    await expect(restarted.load()).resolves.toEqual(document);
    expect(restarted.getRecoveryStatus()).toMatchObject({ state: 'clean' });
  }, 15_000);

  it.each([
    ['directory', async (repository: JsonRepository) => mkdir(repository.recoveryPath)],
    ['malformed JSON', async (repository: JsonRepository) =>
      writeFile(repository.recoveryPath, '{not-json', 'utf8')],
    ['oversized JSON', async (repository: JsonRepository) =>
      writeFile(repository.recoveryPath, JSON.stringify({
        state: 'recovered-from-backup',
        message: 'x'.repeat(70 * 1024),
      }), 'utf8')],
  ])('ignores unsafe %s recovery metadata without blocking a valid document', async (_name, arrange) => {
    const repository = new JsonRepository(await temporaryDirectory());
    const document = createDefaultDocument('Valid current');
    await repository.save(document);
    await rm(repository.recoveryPath, { recursive: true, force: true });
    await arrange(repository);

    await expect(repository.load()).resolves.toEqual(document);
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'clean',
      diagnostic: 'recovery-metadata-ignored',
    });
    expect(JSON.stringify(repository.getRecoveryStatus())).not.toContain(
      repository.workspaceDirectory,
    );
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

  it('reports quarantine usage and safely prunes only oldest canonical quarantine files', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const unrelated = join(repository.workspaceDirectory, 'keep-this-user-file.json');
    await writeFile(unrelated, 'user data', 'utf8');
    for (let index = 0; index < MAX_QUARANTINE_FILES + 3; index += 1) {
      const suffix = index.toString(16).padStart(12, '0');
      await writeFile(
        join(repository.workspaceDirectory,
          `document.corrupt-${1000 + index}-00000000-0000-4000-8000-${suffix}.json`),
        `old-${index}`,
        'utf8',
      );
    }
    await writeFile(repository.documentPath, '{broken', 'utf8');

    await expect(repository.load()).resolves.toBeNull();

    const quarantine = (await readdir(repository.workspaceDirectory))
      .filter((name) => /^document\.corrupt-\d+-[a-f0-9-]+\.json$/.test(name));
    const bytes = (await Promise.all(quarantine.map(async (name) =>
      (await stat(join(repository.workspaceDirectory, name))).size)))
      .reduce((sum, size) => sum + size, 0);
    expect(quarantine).toHaveLength(MAX_QUARANTINE_FILES);
    expect(repository.getRecoveryStatus()).toMatchObject({
      quarantineCount: MAX_QUARANTINE_FILES,
      quarantineBytes: bytes,
      quarantinedFile: expect.stringMatching(/^document\.corrupt-/),
    });
    expect(quarantine).toContain(repository.getRecoveryStatus().quarantinedFile);
    await expect(readFile(unrelated, 'utf8')).resolves.toBe('user data');
    await expect(readFile(repository.recoveryPath, 'utf8')).resolves.toContain(
      `"quarantineCount": ${MAX_QUARANTINE_FILES}`,
    );
  });

  it('enforces quarantine retention on a healthy startup and preserves the latest recovery event', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const document = createDefaultDocument('Healthy quarantine startup');
    await repository.save(document);
    const names = await seedQuarantines(repository.workspaceDirectory, MAX_QUARANTINE_FILES + 3);
    await writeFile(repository.recoveryPath, JSON.stringify({
      state: 'recovered-from-backup',
      message: 'Prior recovery',
      quarantinedFile: names[0],
      quarantinedFiles: [names[0]],
      recoveredAt: '2026-07-16T00:00:00.000Z',
    }), 'utf8');

    await expect(repository.load()).resolves.toEqual(document);

    const remaining = (await readdir(repository.workspaceDirectory))
      .filter((name) => /^document\.corrupt-/.test(name));
    expect(remaining).toHaveLength(MAX_QUARANTINE_FILES);
    expect(remaining).toContain(names[0]);
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'recovered-from-backup',
      quarantinedFile: names[0],
      quarantineCount: MAX_QUARANTINE_FILES,
      quarantineBytes: expect.any(Number),
    });
    expect(JSON.parse(await readFile(repository.recoveryPath, 'utf8'))).toMatchObject({
      quarantineCount: MAX_QUARANTINE_FILES,
    });
  });

  it('caps adversarial persisted quarantine protection to two canonical incident files', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const document = createDefaultDocument('Healthy adversarial quarantine startup');
    await repository.save(document);
    const names = await seedQuarantines(repository.workspaceDirectory, MAX_QUARANTINE_FILES + 3);
    const primary = names.at(-1)!;
    await writeFile(repository.recoveryPath, JSON.stringify({
      state: 'recovered-from-backup',
      message: 'Prior recovery with hostile protection list',
      quarantinedFile: primary,
      quarantinedFiles: names,
      quarantineCount: names.length,
      quarantineBytes: names.reduce((sum, _name, index) => sum + `old-${index}`.length, 0),
      recoveredAt: '2026-07-16T00:00:00.000Z',
    }), 'utf8');

    await expect(repository.load()).resolves.toEqual(document);

    const remaining = (await readdir(repository.workspaceDirectory))
      .filter((name) => /^document\.corrupt-/.test(name));
    expect(remaining).toHaveLength(MAX_QUARANTINE_FILES);
    expect(remaining).toContain(primary);
    expect(repository.getRecoveryStatus()).toMatchObject({
      quarantinedFile: primary,
      quarantinedFiles: [primary, names[0]],
      quarantineCount: MAX_QUARANTINE_FILES,
    });
    const persisted = JSON.parse(await readFile(repository.recoveryPath, 'utf8')) as {
      quarantinedFile?: string;
      quarantinedFiles?: string[];
    };
    expect(persisted.quarantinedFile).toBe(primary);
    expect(persisted.quarantinedFiles).toEqual([primary, names[0]]);
  });

  it('enforces quarantine retention when both current and backup are absent', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    await seedQuarantines(repository.workspaceDirectory, MAX_QUARANTINE_FILES + 3);

    await expect(repository.load()).resolves.toBeNull();

    const remaining = (await readdir(repository.workspaceDirectory))
      .filter((name) => /^document\.corrupt-/.test(name));
    expect(remaining).toHaveLength(MAX_QUARANTINE_FILES);
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'clean',
      quarantineCount: MAX_QUARANTINE_FILES,
      quarantineBytes: expect.any(Number),
    });
    expect(JSON.parse(await readFile(repository.recoveryPath, 'utf8'))).toMatchObject({
      state: 'clean',
      quarantineCount: MAX_QUARANTINE_FILES,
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
      quarantinedFiles: [
        expect.stringMatching(/^document\.corrupt-/),
        expect.stringMatching(/^document\.corrupt-/),
      ],
    });
    const status = repository.getRecoveryStatus();
    expect(status.quarantinedFiles).toHaveLength(2);
    await expect(stat(repository.documentPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(repository.backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not publish a candidate when initial backup preparation fails', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    await mkdir(repository.backupPath, { recursive: true });

    await expect(repository.save(createDefaultDocument('Candidate'))).rejects.toMatchObject({
      code: expect.stringMatching(/EISDIR|EACCES|EPERM/),
    });

    await expect(stat(repository.documentPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(repository.temporaryPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the old durable revision when a service save cannot rotate its backup', async () => {
    const directory = await temporaryDirectory();
    const repository = new JsonRepository(directory);
    const original = createDefaultDocument('Old revision');
    await repository.save(original);
    await rm(repository.backupPath);
    await mkdir(repository.backupPath);
    const service = new DocumentService(repository, original);

    await expect(service.execute({
      type: 'updateNode',
      nodeId: 'frame-product',
      patch: { x: 99 },
    }, 0)).rejects.toMatchObject({ code: 'PERSISTENCE_FAILED' });
    expect(service.getDocument()).toMatchObject({ revision: 0 });
    await service.close();

    const restarted = new JsonRepository(directory);
    await expect(restarted.load()).resolves.toMatchObject({
      revision: 0,
      nodes: { 'frame-product': expect.objectContaining({ x: 0 }) },
    });
  });

  it('quarantines an over-limit current document and restores a valid backup', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const backup = createDefaultDocument('Valid backup');
    await writeFile(repository.documentPath, JSON.stringify(oversizedDocument('Legacy')), 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    await expect(repository.load()).resolves.toEqual(backup);
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'recovered-from-backup',
      quarantinedFiles: [expect.stringMatching(/^document\.corrupt-/)],
    });
  });

  it('quarantines both over-limit persisted copies before starting fresh', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    await writeFile(repository.documentPath, JSON.stringify(oversizedDocument('Current')), 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(oversizedDocument('Backup')), 'utf8');

    await expect(repository.load()).resolves.toBeNull();
    expect(repository.getRecoveryStatus()).toMatchObject({
      state: 'started-fresh-after-corruption',
      quarantinedFiles: [
        expect.stringMatching(/^document\.corrupt-/),
        expect.stringMatching(/^document\.corrupt-/),
      ],
    });
    await expect(stat(repository.documentPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(repository.backupPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an oversized persisted file before invoking the document validator', async () => {
    const directory = await temporaryDirectory();
    const validator = vi.fn(parseDocument);
    const repository = new JsonRepository(directory, validator);
    const backup = createDefaultDocument('Bounded backup');
    const huge = createDefaultDocument('Huge legacy document');
    huge.name = 'x'.repeat(12 * 1024 * 1024);
    await writeFile(repository.documentPath, JSON.stringify(huge), 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    await expect(repository.load()).resolves.toEqual(backup);
    expect(validator).toHaveBeenCalledTimes(1);
  });

  it('opens through a valid backup when a legacy 9 MiB current document is over limit', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const legacy = createDefaultDocument('Legacy 9 MiB');
    legacy.name = 'x'.repeat(9 * 1024 * 1024);
    const backup = createDefaultDocument('Startup backup');
    await writeFile(repository.documentPath, JSON.stringify(legacy), 'utf8');
    await writeFile(repository.backupPath, JSON.stringify(backup), 'utf8');

    const service = await DocumentService.open(repository);
    try {
      expect(service.getDocument()).toEqual(backup);
      expect(service.getRecoveryStatus()).toMatchObject({ state: 'recovered-from-backup' });
    } finally {
      await service.close();
    }
  });

  it('preserves both corrupt byte sequences when fallback startup saves a new document', async () => {
    const repository = new JsonRepository(await temporaryDirectory());
    const corruptCurrent = Buffer.from('{current-corrupt');
    const corruptBackup = Buffer.from('{backup-corrupt');
    await writeFile(repository.documentPath, corruptCurrent);
    await writeFile(repository.backupPath, corruptBackup);

    const service = await DocumentService.open(repository, createDefaultDocument('Fresh fallback'));
    try {
      const quarantinedFiles = service.getRecoveryStatus().quarantinedFiles ?? [];
      expect(quarantinedFiles).toHaveLength(2);
      const quarantinedBytes = await Promise.all(
        quarantinedFiles.map((file) => readFile(join(repository.workspaceDirectory, file))),
      );
      expect(quarantinedBytes).toEqual(expect.arrayContaining([corruptCurrent, corruptBackup]));
      expect(service.getDocument()).toMatchObject({ name: 'Fresh fallback', revision: 0 });
      await expect(repository.load()).resolves.toMatchObject({ name: 'Fresh fallback' });
    } finally {
      await service.close();
    }
  });

  it('uses an injected validator for current and backup recovery', async () => {
    const directory = await temporaryDirectory();
    const validator = vi.fn((input: unknown) => {
      const document = parseDocument(input);
      if (document.name === 'Rejected current') {
        throw new PersistedDocumentValidationError(
          'schema',
          'Rejected by test validator',
        );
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

  it.each([
    ['RangeError', () => new RangeError('validator implementation overflow')],
    ['TypeError', () => new TypeError('validator implementation type failure')],
    ['generic Error', () => new Error('validator implementation failure')],
  ])('surfaces an unexpected validator %s without quarantining canonical files', async (
    _label,
    createError,
  ) => {
    const directory = await temporaryDirectory();
    const current = JSON.stringify(createDefaultDocument('Operational current'));
    const backup = JSON.stringify(createDefaultDocument('Operational backup'));
    const validator = vi.fn((): ProjectDocument => {
      throw createError();
    });
    const repository = new JsonRepository(directory, validator);
    await writeFile(repository.documentPath, current, 'utf8');
    await writeFile(repository.backupPath, backup, 'utf8');

    await expect(repository.load()).rejects.toMatchObject({
      name: 'RepositoryError',
      cause: expect.objectContaining({ name: _label.replace('generic ', '') }),
    });
    expect(await readFile(repository.documentPath, 'utf8')).toBe(current);
    expect(await readFile(repository.backupPath, 'utf8')).toBe(backup);
    expect((await readdir(directory)).filter((name) => name.startsWith('document.corrupt-')))
      .toEqual([]);
    expect(validator).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['schema', 'schema', () => ({ schemaVersion: 2 })],
    ['layout', 'layout', layoutInvalidDocument],
    ['invariants', 'invariants', invariantInvalidDocument],
    ['limits', 'limits', () => oversizedDocument('Over canonical limit')],
  ] as const)('classifies expected persisted-document %s failures with one typed taxonomy', (
    _label,
    kind,
    createInput,
  ) => {
    expect(() => validatePersistedDocument(createInput())).toThrowError(
      expect.objectContaining({
        name: 'PersistedDocumentValidationError',
        kind,
      }),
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
