import { createHash } from 'node:crypto';

import { createDefaultDocument } from '../src/model/factory.js';
import { effectiveNodeRoot } from '../src/model/components.js';
import { validateInvariants } from '../src/model/invariants.js';
import {
  localFrameImportWarnings,
  parseLocalFrameDocument,
} from '../src/model/interchange.js';
import { layoutDocument } from '../src/model/layout.js';
import { applyCommand, CommandError } from '../src/model/reducer.js';
import { isWellFormedUnicode, parseDocument } from '../src/model/schema.js';
import type {
  DocumentCommand,
  DocumentPage,
  NodeType,
  ProjectDocument,
  SceneNode,
} from '../src/model/types.js';
import type { JsonRepository, RepositoryRecoveryStatus } from './repository.js';
import {
  assertDocumentLimits,
  DEFAULT_HISTORY_BYTE_BUDGET,
  DEFAULT_HISTORY_ENTRY_LIMIT,
  serializedDocumentBytes,
} from './limits.js';

const MAX_MCP_IDEMPOTENCY_ENTRIES = 1_000;
export const MAX_MCP_PROJECTION_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_PROJECTED_NODES = 500;
export const MAX_MCP_CHANGED_NODE_IDS = 500;
export const MAX_MCP_RESOURCE_DESCRIPTORS = 500;
export const MAX_MCP_RESOURCE_CURSOR_LENGTH = 1_024;

export interface CommandResponse {
  revision: number;
  changedNodeIds: string[];
  canUndo: boolean;
  canRedo: boolean;
  document: ProjectDocument;
}

export interface DocumentReplaceResponse extends CommandResponse {
  lossWarnings: string[];
}

export interface CommandValidationResponse {
  revision: number;
  changedNodeIds: string[];
}

export interface McpCommandResponse extends CommandValidationResponse {
  changedNodeCount?: number;
  changedNodeIdsTruncated?: true;
}

export interface McpDocumentSummary {
  id: string;
  name: string;
  revision: number;
  schemaVersion: 1;
  pageCount: number;
  nodeCount: number;
  assetCount: number;
  pages: Array<DocumentPage & { flowStart: boolean }>;
}

export interface McpNodeSummary {
  id: string;
  type: NodeType;
  name: string;
  parentId: string | null;
  children: string[];
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  locked: boolean;
}

export interface McpNodeFilters {
  pageId?: string;
  parentId?: string | null;
  types?: NodeType[];
  limit?: number;
  cursor?: string;
}

export interface McpResourceDescriptor {
  uri: string;
  name: string;
  title: string;
  mimeType: 'application/json';
  description?: string;
}

export interface McpResourcePage {
  revision: number;
  resources: McpResourceDescriptor[];
  nextCursor?: string;
}

interface McpIdempotencyEntry {
  fingerprint: string;
  response: McpCommandResponse;
}

interface CommandProjection {
  document: ProjectDocument;
  changedNodeIds: string[];
}

export interface RevisionEvent {
  revision: number;
  changedNodeIds: string[];
  kind: 'snapshot' | 'commit';
  canUndo: boolean;
  canRedo: boolean;
}

export interface DocumentServiceOptions {
  persistenceDelayMs?: number;
  mcpIdempotencyEntries?: number;
  historyByteBudget?: number;
  historyEntries?: number;
}

interface HistoryEntry {
  document: ProjectDocument;
  changedNodeIds: string[];
  byteSize: number;
}

interface BoundedHistory {
  past: HistoryEntry[];
  future: HistoryEntry[];
  pastBytes: number;
  futureBytes: number;
}

export type AssetGarbageCollector = (retainedAssetIds: ReadonlySet<string>) => Promise<void>;

export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';

  constructor(readonly currentRevision: number) {
    super(`Expected revision does not match current revision ${currentRevision}`);
    this.name = 'RevisionConflictError';
  }
}

export class HistoryUnavailableError extends Error {
  readonly code = 'HISTORY_UNAVAILABLE';

  constructor(
    readonly direction: 'undo' | 'redo',
    readonly currentRevision: number,
  ) {
    super(`No ${direction} history is available`);
    this.name = 'HistoryUnavailableError';
  }
}

export class ServiceClosingError extends Error {
  readonly code = 'SERVICE_CLOSING';

  constructor() {
    super('The LocalFrame document service is closing');
    this.name = 'ServiceClosingError';
  }
}

export class PersistenceError extends Error {
  readonly code = 'PERSISTENCE_FAILED';
  readonly status = 503;

  constructor(options?: ErrorOptions) {
    super('문서를 안전하게 저장하지 못했습니다. 디스크 상태를 확인한 뒤 다시 시도하세요.', options);
    this.name = 'PersistenceError';
  }
}

export class RequestAbortedError extends Error {
  readonly code = 'REQUEST_ABORTED';

  constructor() {
    super('The request was aborted before the document mutation committed');
    this.name = 'RequestAbortedError';
  }
}

export class McpProjectionError extends Error {
  readonly code:
    | 'MCP_RESOURCE_NOT_FOUND'
    | 'MCP_RESPONSE_TOO_LARGE'
    | 'INVALID_MCP_CURSOR'
    | 'STALE_MCP_RESOURCE_CURSOR';
  readonly status: 400 | 404 | 409 | 413;

  constructor(code: McpProjectionError['code'], message: string) {
    super(message);
    this.name = 'McpProjectionError';
    this.code = code;
    this.status = code === 'MCP_RESOURCE_NOT_FOUND'
      ? 404
      : code === 'STALE_MCP_RESOURCE_CURSOR'
        ? 409
      : code === 'INVALID_MCP_CURSOR'
        ? 400
        : 413;
  }
}

export class IdempotencyConflictError extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT';

  constructor(readonly idempotencyKey: string) {
    super('The idempotency key was already used for a different command');
    this.name = 'IdempotencyConflictError';
  }
}

function cloneDocument(document: ProjectDocument): ProjectDocument {
  return structuredClone(document);
}

function referencedAssetIds(document: ProjectDocument): Set<string> {
  const references = new Set<string>();
  for (const node of Object.values(document.nodes)) {
    if (node.type === 'image' || node.type === 'svg') references.add(node.assetId);
    if (node.type === 'instance') {
      for (const override of Object.values(node.overrides)) {
        if (override.assetId !== undefined) references.add(override.assetId);
      }
    }
  }
  return references;
}

function pruneUnusedAssetMetadata(document: ProjectDocument): void {
  const references = referencedAssetIds(document);
  for (const assetId of Object.keys(document.assets)) {
    if (!references.has(assetId)) delete document.assets[assetId];
  }
}

function responseFor(
  document: ProjectDocument,
  changedNodeIds: string[],
  canUndo: boolean,
  canRedo: boolean,
): CommandResponse {
  return {
    revision: document.revision,
    changedNodeIds: [...changedNodeIds],
    canUndo,
    canRedo,
    document: cloneDocument(document),
  };
}

function compactResponseFor(
  document: ProjectDocument,
  changedNodeIds: string[],
): McpCommandResponse {
  const boundedIds = changedNodeIds
    .filter((nodeId) => nodeId.length > 0 && nodeId.length <= 256)
    .slice(0, MAX_MCP_CHANGED_NODE_IDS);
  const truncated = boundedIds.length !== changedNodeIds.length;
  return {
    revision: document.revision,
    changedNodeIds: boundedIds,
    ...(truncated
      ? { changedNodeCount: changedNodeIds.length, changedNodeIdsTruncated: true as const }
      : {}),
  };
}

function assertMcpProjectionSize<T>(value: T): T {
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_MCP_PROJECTION_BYTES) {
    throw new McpProjectionError(
      'MCP_RESPONSE_TOO_LARGE',
      `The requested MCP resource exceeds ${MAX_MCP_PROJECTION_BYTES} bytes`,
    );
  }
  return value;
}

function isMcpIdentifier(value: string): boolean {
  return value.length > 0 && value.length <= 256 && isWellFormedUnicode(value);
}

function assertMcpIdentifier(value: string, label: string): void {
  if (!isMcpIdentifier(value)) {
    throw new McpProjectionError(
      'MCP_RESPONSE_TOO_LARGE',
      `${label} is outside the MCP identifier contract`,
    );
  }
}

function normalizeMcpIdentifierList(
  values: string[],
  label: string,
  max?: number,
): string[] {
  const normalized = values.filter((value) => {
    if (value.length === 0 || value.length > 256) {
      assertMcpIdentifier(value, label);
    }
    return isWellFormedUnicode(value);
  });
  if (max !== undefined && normalized.length > max) {
    throw new McpProjectionError(
      'MCP_RESPONSE_TOO_LARGE',
      `${label} exceeds the MCP item limit`,
    );
  }
  return normalized;
}

function assertMcpIdentifierList(values: string[], label: string, max?: number): void {
  if (max !== undefined && values.length > max) {
    throw new McpProjectionError(
      'MCP_RESPONSE_TOO_LARGE',
      `${label} exceeds the MCP item limit`,
    );
  }
  values.forEach((value) => assertMcpIdentifier(value, label));
}

function mcpNodeSummary(node: SceneNode): McpNodeSummary {
  assertMcpIdentifier(node.id, 'Node ID');
  if (node.parentId !== null) assertMcpIdentifier(node.parentId, 'Parent node ID');
  assertMcpIdentifierList(node.children, 'Child node ID', MAX_MCP_PROJECTED_NODES);
  return {
    id: node.id,
    type: node.type,
    name: node.name.slice(0, 1_024),
    parentId: node.parentId,
    children: [...node.children],
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    visible: node.visible,
    locked: node.locked,
  };
}

interface McpNodeCursorPayload {
  version: 1;
  revision: number;
  offset: number;
  fingerprint: string;
  checksum: string;
}

type McpResourceCursorSection = 'document' | 'pages' | 'nodes';

interface McpResourceContinuation {
  section: McpResourceCursorSection;
  sourceIndex: number;
}

interface McpResourceCursorPayload extends McpResourceContinuation {
  version: 1;
  revision: number;
  checksum: string;
}

function mcpResourceCursorChecksum(
  revision: number,
  section: McpResourceCursorSection,
  sourceIndex: number,
): string {
  return createHash('sha256')
    .update(`resource:1:${revision}:${section}:${sourceIndex}`)
    .digest('hex')
    .slice(0, 24);
}

function encodeMcpResourceCursor(
  revision: number,
  continuation: McpResourceContinuation,
): string {
  const payload: McpResourceCursorPayload = {
    version: 1,
    revision,
    ...continuation,
    checksum: mcpResourceCursorChecksum(
      revision,
      continuation.section,
      continuation.sourceIndex,
    ),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function invalidMcpResourceCursor(): never {
  throw new McpProjectionError('INVALID_MCP_CURSOR', 'The MCP resource cursor is invalid');
}

function decodeMcpResourceCursor(
  cursor: string,
  revision: number,
): McpResourceContinuation {
  if (
    cursor.length === 0 ||
    cursor.length > MAX_MCP_RESOURCE_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) return invalidMcpResourceCursor();
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== cursor) {
      return invalidMcpResourceCursor();
    }
    const value = JSON.parse(json) as Partial<McpResourceCursorPayload>;
    if (
      value.version !== 1 ||
      !Number.isInteger(value.revision) ||
      (value.section !== 'document' && value.section !== 'pages' && value.section !== 'nodes') ||
      !Number.isInteger(value.sourceIndex) ||
      (value.sourceIndex ?? -1) < 0 ||
      value.checksum !== mcpResourceCursorChecksum(
        value.revision!,
        value.section,
        value.sourceIndex!,
      )
    ) return invalidMcpResourceCursor();
    if (value.revision !== revision) {
      throw new McpProjectionError(
        'STALE_MCP_RESOURCE_CURSOR',
        'The MCP resource cursor belongs to an older document revision',
      );
    }
    return { section: value.section, sourceIndex: value.sourceIndex! };
  } catch (error) {
    if (error instanceof McpProjectionError) throw error;
    return invalidMcpResourceCursor();
  }
}

const OPAQUE_RESOURCE_IDENTIFIER_PREFIX = '~lf1~';

function encodeMcpResourceIdentifier(value: string): string | undefined {
  if (!isWellFormedUnicode(value)) return undefined;
  const segments = value.split('/');
  const opaque = value.startsWith(OPAQUE_RESOURCE_IDENTIFIER_PREFIX) ||
    /%[0-9A-Fa-f]{2}/.test(value) ||
    /[\u0000-\u001f\u007f\\]/u.test(value) ||
    segments.some((segment) => segment === '.' || segment === '..');
  return opaque
    ? `${OPAQUE_RESOURCE_IDENTIFIER_PREFIX}${Buffer.from(value, 'utf8').toString('base64url')}`
    : encodeURIComponent(value);
}

interface McpResourceDescriptorStep {
  start: McpResourceContinuation;
  next: McpResourceContinuation;
  descriptor: McpResourceDescriptor;
}

function nextMcpResourceDescriptor(
  document: ProjectDocument,
  getNodeIds: () => readonly string[],
  input: McpResourceContinuation,
): McpResourceDescriptorStep | undefined {
  let section = input.section;
  let sourceIndex = input.sourceIndex;
  while (true) {
    if (section === 'document') {
      if (sourceIndex !== 0) return invalidMcpResourceCursor();
      return {
        start: { section, sourceIndex },
        next: { section: 'pages', sourceIndex: 0 },
        descriptor: {
          uri: 'localframe://document/current',
          name: 'current-document',
          title: '현재 LocalFrame 문서',
          mimeType: 'application/json',
        },
      };
    }

    if (section === 'pages') {
      if (sourceIndex > document.pageOrder.length) return invalidMcpResourceCursor();
      while (sourceIndex < document.pageOrder.length) {
        const descriptorIndex = sourceIndex;
        const pageId = document.pageOrder[sourceIndex++]!;
        const page = document.pages[pageId];
        if (page === undefined) continue;
        const encodedId = encodeMcpResourceIdentifier(page.id);
        if (encodedId === undefined) continue;
        return {
          start: { section, sourceIndex: descriptorIndex },
          next: { section, sourceIndex },
          descriptor: {
            uri: `localframe://pages/${encodedId}`,
            name: (page.name || page.id).slice(0, 1_024),
            title: 'LocalFrame 페이지',
            mimeType: 'application/json',
          },
        };
      }
      section = 'nodes';
      sourceIndex = 0;
      continue;
    }

    const nodeIds = getNodeIds();
    if (sourceIndex > nodeIds.length) return invalidMcpResourceCursor();
    while (sourceIndex < nodeIds.length) {
      const descriptorIndex = sourceIndex;
      const nodeId = nodeIds[sourceIndex++]!;
      const node = document.nodes[nodeId];
      if (node === undefined) continue;
      const encodedId = encodeMcpResourceIdentifier(node.id);
      if (encodedId === undefined) continue;
      return {
        start: { section, sourceIndex: descriptorIndex },
        next: { section, sourceIndex },
        descriptor: {
          uri: `localframe://nodes/${encodedId}`,
          name: (node.name || node.id).slice(0, 1_024),
          title: 'LocalFrame 노드',
          description: node.type,
          mimeType: 'application/json',
        },
      };
    }
    return undefined;
  }
}

function mcpFilterFingerprint(filters: McpNodeFilters): string {
  return createHash('sha256').update(JSON.stringify({
    pageId: filters.pageId ?? null,
    parentId: filters.parentId === undefined ? '__undefined__' : filters.parentId,
    types: filters.types === undefined ? null : [...filters.types].sort(),
  })).digest('hex').slice(0, 24);
}

function mcpCursorChecksum(
  revision: number,
  offset: number,
  fingerprint: string,
): string {
  return createHash('sha256')
    .update(`1:${revision}:${offset}:${fingerprint}`)
    .digest('hex')
    .slice(0, 24);
}

function encodeMcpNodeCursor(revision: number, offset: number, fingerprint: string): string {
  const payload: McpNodeCursorPayload = {
    version: 1,
    revision,
    offset,
    fingerprint,
    checksum: mcpCursorChecksum(revision, offset, fingerprint),
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function invalidMcpCursor(): never {
  throw new McpProjectionError(
    'INVALID_MCP_CURSOR',
    'The MCP pagination cursor is invalid or no longer matches this document revision',
  );
}

function decodeMcpNodeCursor(
  cursor: string,
  revision: number,
  fingerprint: string,
): number {
  if (cursor.length === 0 || cursor.length > 1_024 || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return invalidMcpCursor();
  }
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    if (Buffer.from(json, 'utf8').toString('base64url') !== cursor) return invalidMcpCursor();
    const value = JSON.parse(json) as Partial<McpNodeCursorPayload>;
    if (
      value.version !== 1 ||
      value.revision !== revision ||
      !Number.isInteger(value.offset) ||
      (value.offset ?? -1) < 0 ||
      value.fingerprint !== fingerprint ||
      value.checksum !== mcpCursorChecksum(revision, value.offset!, fingerprint)
    ) return invalidMcpCursor();
    return value.offset!;
  } catch (error) {
    if (error instanceof McpProjectionError) throw error;
    return invalidMcpCursor();
  }
}

function canonicalNodeIds(document: ProjectDocument, pageId?: string): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const pageIds = pageId === undefined ? document.pageOrder : [pageId];
  for (const candidatePageId of pageIds) {
    const roots = document.pages[candidatePageId]?.rootIds ?? [];
    const pending = [...roots].reverse();
    while (pending.length > 0) {
      const nodeId = pending.pop()!;
      if (seen.has(nodeId)) continue;
      const node = document.nodes[nodeId];
      if (node === undefined) continue;
      seen.add(nodeId);
      ordered.push(nodeId);
      for (let index = node.children.length - 1; index >= 0; index -= 1) {
        pending.push(node.children[index]!);
      }
    }
  }
  return ordered;
}

function reachableNodeIds(document: ProjectDocument, pageId: string): Set<string> {
  const page = document.pages[pageId];
  if (page === undefined) {
    throw new McpProjectionError('MCP_RESOURCE_NOT_FOUND', `Page ${pageId} was not found`);
  }
  const reachable = new Set<string>();
  const pending = [...page.rootIds];
  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || reachable.has(nodeId)) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    reachable.add(nodeId);
    pending.push(...node.children);
  }
  return reachable;
}

function layoutChangedNodeIds(
  beforeLayout: ProjectDocument,
  afterLayout: ProjectDocument,
): string[] {
  const changed: string[] = [];
  for (const [nodeId, after] of Object.entries(afterLayout.nodes)) {
    const before = beforeLayout.nodes[nodeId];
    const beforeRoot = before === undefined ? undefined : effectiveNodeRoot(beforeLayout, before);
    const afterRoot = effectiveNodeRoot(afterLayout, after);
    if (
      before !== undefined &&
      (before.x !== after.x ||
        before.y !== after.y ||
        beforeRoot?.width !== afterRoot.width ||
        beforeRoot?.height !== afterRoot.height)
    ) {
      changed.push(nodeId);
    }
  }
  return changed;
}

export class DocumentService {
  private document: ProjectDocument;
  private readonly past: HistoryEntry[] = [];
  private readonly future: HistoryEntry[] = [];
  private readonly listeners = new Set<(event: RevisionEvent) => void>();
  private readonly mcpIdempotency = new Map<string, McpIdempotencyEntry>();
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly mcpIdempotencyLimit: number;
  private readonly historyByteBudget: number;
  private readonly historyEntryLimit: number;
  private pastBytes = 0;
  private futureBytes = 0;
  private backupDocument: ProjectDocument | null = null;
  private assetGarbageCollector: AssetGarbageCollector | undefined;
  private closing = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    private readonly repository: JsonRepository,
    initialDocument: ProjectDocument,
    options: DocumentServiceOptions = {},
  ) {
    this.document = this.validateAndLayout(initialDocument);
    this.mcpIdempotencyLimit = Math.max(
      1,
      Math.min(options.mcpIdempotencyEntries ?? MAX_MCP_IDEMPOTENCY_ENTRIES, 10_000),
    );
    this.historyByteBudget = Math.max(0, options.historyByteBudget ?? DEFAULT_HISTORY_BYTE_BUDGET);
    this.historyEntryLimit = Math.max(
      0,
      Math.min(options.historyEntries ?? DEFAULT_HISTORY_ENTRY_LIMIT, DEFAULT_HISTORY_ENTRY_LIMIT),
    );
  }

  static async open(
    repository: JsonRepository,
    fallbackDocument: ProjectDocument = createDefaultDocument(),
    options: DocumentServiceOptions = {},
  ): Promise<DocumentService> {
    const loaded = await repository.load();
    const retainedBackup = loaded === null
      ? null
      : await repository.loadBackupForRetention();
    const service = new DocumentService(repository, loaded ?? fallbackDocument, options);
    if (loaded === null) {
      await service.persistCandidate(service.document);
      service.backupDocument = cloneDocument(service.document);
    } else if (retainedBackup !== null) {
      service.backupDocument = cloneDocument(retainedBackup);
    }
    return service;
  }

  getDocument(): ProjectDocument {
    return cloneDocument(this.document);
  }

  getRecoveryStatus(): RepositoryRecoveryStatus {
    return this.repository.getRecoveryStatus();
  }

  getMcpDocument(): ProjectDocument {
    return assertMcpProjectionSize(cloneDocument(this.document));
  }

  getDocumentAtRevision(expectedRevision: number): ProjectDocument {
    this.assertRevision(expectedRevision);
    return cloneDocument(this.document);
  }

  getMcpSummary(): McpDocumentSummary {
    assertMcpIdentifier(this.document.id, 'Document ID');
    return assertMcpProjectionSize({
      id: this.document.id,
      name: this.document.name,
      revision: this.document.revision,
      schemaVersion: this.document.schemaVersion,
      pageCount: this.document.pageOrder.length,
      nodeCount: Object.keys(this.document.nodes).filter(isMcpIdentifier).length,
      assetCount: Object.keys(this.document.assets).filter(isMcpIdentifier).length,
      pages: this.document.pageOrder.map((pageId) => {
        const page = this.document.pages[pageId];
        if (page === undefined) {
          throw new McpProjectionError('MCP_RESOURCE_NOT_FOUND', `Page ${pageId} was not found`);
        }
        assertMcpIdentifier(page.id, 'Page ID');
        const rootIds = normalizeMcpIdentifierList(page.rootIds, 'Page root ID');
        return {
          id: page.id,
          name: page.name,
          rootIds,
          flowStart: page.flowStart === true,
        };
      }),
    });
  }

  listMcpResources(input: { cursor?: string } = {}): McpResourcePage {
    const document = this.document;
    const revision = document.revision;
    let continuation: McpResourceContinuation = input.cursor === undefined
      ? { section: 'document', sourceIndex: 0 }
      : decodeMcpResourceCursor(input.cursor, revision);
    let nodeIds: string[] | undefined;
    const getNodeIds = (): readonly string[] => {
      nodeIds ??= canonicalNodeIds(document);
      return nodeIds;
    };
    const resources: McpResourceDescriptor[] = [];
    let nextCursor: string | undefined;
    while (true) {
      const step = nextMcpResourceDescriptor(document, getNodeIds, continuation);
      if (step === undefined) break;
      if (resources.length === MAX_MCP_RESOURCE_DESCRIPTORS) {
        nextCursor = encodeMcpResourceCursor(revision, step.start);
        break;
      }
      resources.push(step.descriptor);
      continuation = step.next;
    }
    return {
      revision,
      resources,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }

  listMcpNodes(filters: McpNodeFilters): {
    revision: number;
    nodes: McpNodeSummary[];
    nextCursor?: string;
  } {
    const inPage = filters.pageId === undefined
      ? undefined
      : reachableNodeIds(this.document, filters.pageId);
    let candidateIds: string[];
    if (filters.parentId === null) {
      candidateIds = canonicalNodeIds(this.document, filters.pageId)
        .filter((nodeId) => this.document.nodes[nodeId]?.parentId === null);
    } else if (filters.parentId !== undefined) {
      const parent = this.document.nodes[filters.parentId];
      if (parent === undefined) {
        throw new McpProjectionError(
          'MCP_RESOURCE_NOT_FOUND',
          `Parent node ${filters.parentId} was not found`,
        );
      }
      candidateIds = [...parent.children];
    } else {
      candidateIds = canonicalNodeIds(this.document, filters.pageId);
    }
    const typeFilter = filters.types === undefined ? undefined : new Set(filters.types);
    const candidates = candidateIds.flatMap((nodeId) => {
      const node = this.document.nodes[nodeId];
      return node === undefined ? [] : [node];
    }).filter((node) =>
      (inPage === undefined || inPage.has(node.id)) &&
      (typeFilter === undefined || typeFilter.has(node.type))
    );
    const limit = filters.limit ?? MAX_MCP_PROJECTED_NODES;
    const fingerprint = mcpFilterFingerprint(filters);
    const offset = filters.cursor === undefined
      ? 0
      : decodeMcpNodeCursor(filters.cursor, this.document.revision, fingerprint);
    if (offset > candidates.length) return invalidMcpCursor();
    const nodes = candidates.slice(offset, offset + limit);
    const nextOffset = offset + nodes.length;
    return assertMcpProjectionSize({
      revision: this.document.revision,
      nodes: nodes.map(mcpNodeSummary),
      ...(nextOffset < candidates.length
        ? { nextCursor: encodeMcpNodeCursor(this.document.revision, nextOffset, fingerprint) }
        : {}),
    });
  }

  getMcpNode(nodeId: string): { revision: number; node: SceneNode } {
    const node = this.document.nodes[nodeId];
    if (node === undefined) {
      throw new McpProjectionError('MCP_RESOURCE_NOT_FOUND', `Node ${nodeId} was not found`);
    }
    return assertMcpProjectionSize({
      revision: this.document.revision,
      node: structuredClone(node),
    });
  }

  getMcpPage(pageId: string): {
    revision: number;
    page: DocumentPage;
    nodes: SceneNode[];
  } {
    const page = this.document.pages[pageId];
    if (page === undefined) {
      throw new McpProjectionError('MCP_RESOURCE_NOT_FOUND', `Page ${pageId} was not found`);
    }
    assertMcpIdentifier(page.id, 'Page ID');
    const rootIds = normalizeMcpIdentifierList(
      page.rootIds,
      'Page root ID',
      MAX_MCP_PROJECTED_NODES,
    );
    const nodeIds = [...reachableNodeIds(this.document, pageId)];
    if (nodeIds.length > MAX_MCP_PROJECTED_NODES) {
      throw new McpProjectionError(
        'MCP_RESPONSE_TOO_LARGE',
        `The page resource exceeds ${MAX_MCP_PROJECTED_NODES} nodes`,
      );
    }
    return assertMcpProjectionSize({
      revision: this.document.revision,
      page: { ...structuredClone(page), rootIds },
      nodes: nodeIds.flatMap((nodeId) => {
        const node = this.document.nodes[nodeId];
        return node === undefined ? [] : [structuredClone(node)];
      }),
    });
  }

  preflightImport(expectedRevision: number, pageId?: string): string {
    this.assertRevision(expectedRevision);
    const targetPageId = pageId ?? this.document.pageOrder[0];
    if (targetPageId === undefined || this.document.pages[targetPageId] === undefined) {
      throw new CommandError('PAGE_NOT_FOUND', `Page ${targetPageId ?? '(none)'} is missing`);
    }
    return targetPageId;
  }

  canUndo(): boolean {
    return this.past.length > 0;
  }

  canRedo(): boolean {
    return this.future.length > 0;
  }

  retainsAsset(assetId: string): boolean {
    return [
      this.document,
      ...this.past.map((entry) => entry.document),
      ...this.future.map((entry) => entry.document),
      ...(this.backupDocument === null ? [] : [this.backupDocument]),
    ].some((document) => document.assets[assetId] !== undefined);
  }

  getRetainedAssetIds(): ReadonlySet<string> {
    const retained = new Set<string>();
    for (const document of [
      this.document,
      ...this.past.map((entry) => entry.document),
      ...this.future.map((entry) => entry.document),
      ...(this.backupDocument === null ? [] : [this.backupDocument]),
    ]) {
      for (const assetId of referencedAssetIds(document)) retained.add(assetId);
    }
    return retained;
  }

  setAssetGarbageCollector(collector: AssetGarbageCollector): void {
    this.assetGarbageCollector = collector;
  }

  requestAssetGarbageCollection(): Promise<void> {
    return this.serializeMutation(async () => {
      await this.collectAssetsBestEffort();
    });
  }

  subscribe(listener: (event: RevisionEvent) => void): () => void {
    this.listeners.add(listener);
    listener({
      revision: this.document.revision,
      changedNodeIds: [],
      kind: 'snapshot',
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    });
    return () => {
      this.listeners.delete(listener);
    };
  }

  execute(
    command: DocumentCommand,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRequestActive(signal);
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      await this.waitForCommitBarrier(signal);
      const entry = this.historyEntry(this.document, projection.changedNodeIds);
      const nextPast = [...this.past, entry];
      const bounded = this.boundHistory(nextPast, [], this.pastBytes + entry.byteSize, 0);
      await this.persistCandidate(projection.document);
      this.publishCommit(projection.document, projection.changedNodeIds, bounded);
      await this.collectAssetsBestEffort();
      return responseFor(
        projection.document,
        projection.changedNodeIds,
        this.canUndo(),
        this.canRedo(),
      );
    });
  }

  replaceDocument(
    input: unknown,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<DocumentReplaceResponse> {
    return this.serializeMutation(async () => {
      this.assertRequestActive(signal);
      this.assertRevision(expectedRevision);
      const imported = parseLocalFrameDocument(input);
      const candidate = this.validateAndLayout({
        ...imported,
        revision: this.document.revision + 1,
      });
      this.assertRequestActive(signal);
      const changedNodeIds = [
        ...new Set([...Object.keys(this.document.nodes), ...Object.keys(candidate.nodes)]),
      ];
      const entry = this.historyEntry(this.document, changedNodeIds);
      const nextPast = [...this.past, entry];
      const bounded = this.boundHistory(nextPast, [], this.pastBytes + entry.byteSize, 0);
      await this.waitForCommitBarrier(signal);
      this.assertRequestActive(signal);
      await this.persistCandidate(candidate);
      this.publishCommit(candidate, changedNodeIds, bounded);
      await this.collectAssetsBestEffort();
      return {
        ...responseFor(candidate, changedNodeIds, this.canUndo(), this.canRedo()),
        lossWarnings: localFrameImportWarnings(candidate),
      };
    });
  }

  executeMcp(
    command: DocumentCommand,
    expectedRevision: number,
    idempotencyKey?: string,
  ): Promise<McpCommandResponse> {
    return this.serializeMutation(async () => {
      const fingerprint = createHash('sha256')
        .update(JSON.stringify({ expectedRevision, command }))
        .digest('hex');
      if (idempotencyKey !== undefined) {
        const cached = this.mcpIdempotency.get(idempotencyKey);
        if (cached !== undefined) {
          if (cached.fingerprint !== fingerprint) {
            throw new IdempotencyConflictError(idempotencyKey);
          }
          this.mcpIdempotency.delete(idempotencyKey);
          this.mcpIdempotency.set(idempotencyKey, cached);
          return {
            revision: cached.response.revision,
            changedNodeIds: [...cached.response.changedNodeIds],
            ...(cached.response.changedNodeIdsTruncated === true
              ? {
                  changedNodeCount: cached.response.changedNodeCount,
                  changedNodeIdsTruncated: true as const,
                }
              : {}),
          };
        }
      }
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      const entry = this.historyEntry(this.document, projection.changedNodeIds);
      const nextPast = [...this.past, entry];
      const bounded = this.boundHistory(nextPast, [], this.pastBytes + entry.byteSize, 0);
      await this.persistCandidate(projection.document);
      this.publishCommit(projection.document, projection.changedNodeIds, bounded);
      await this.collectAssetsBestEffort();
      const response = compactResponseFor(projection.document, projection.changedNodeIds);
      if (idempotencyKey !== undefined) {
        if (this.mcpIdempotency.size >= this.mcpIdempotencyLimit) {
          const oldestKey = this.mcpIdempotency.keys().next().value as string | undefined;
          if (oldestKey !== undefined) this.mcpIdempotency.delete(oldestKey);
        }
        this.mcpIdempotency.set(idempotencyKey, {
          fingerprint,
          response: {
            revision: response.revision,
            changedNodeIds: [...response.changedNodeIds],
            ...(response.changedNodeIdsTruncated === true
              ? {
                  changedNodeCount: response.changedNodeCount,
                  changedNodeIdsTruncated: true as const,
                }
              : {}),
          },
        });
      }
      return response;
    });
  }

  validateCommand(
    command: DocumentCommand,
    expectedRevision: number,
  ): Promise<CommandValidationResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      return {
        revision: this.document.revision,
        changedNodeIds: [...projection.changedNodeIds],
      };
    });
  }

  validateMcpCommand(
    command: DocumentCommand,
    expectedRevision: number,
  ): Promise<McpCommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const projection = this.project(command);
      return compactResponseFor(this.document, projection.changedNodeIds);
    });
  }

  undo(expectedRevision: number): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const entry = this.past.at(-1);
      if (entry === undefined) {
        throw new HistoryUnavailableError('undo', this.document.revision);
      }

      const previous = cloneDocument(this.document);
      const candidate = cloneDocument(entry.document);
      candidate.revision = previous.revision + 1;
      const validated = this.validateAndLayout(candidate);
      const nextPast = this.past.slice(0, -1);
      const futureEntry = this.historyEntry(previous, entry.changedNodeIds);
      const nextFuture = [...this.future, futureEntry];
      const bounded = this.boundHistory(
        nextPast,
        nextFuture,
        this.pastBytes - entry.byteSize,
        this.futureBytes + futureEntry.byteSize,
      );
      await this.persistCandidate(validated);
      this.publishCommit(validated, entry.changedNodeIds, bounded);
      await this.collectAssetsBestEffort();
      return responseFor(validated, entry.changedNodeIds, this.canUndo(), this.canRedo());
    });
  }

  redo(expectedRevision: number): Promise<CommandResponse> {
    return this.serializeMutation(async () => {
      this.assertRevision(expectedRevision);
      const entry = this.future.at(-1);
      if (entry === undefined) {
        throw new HistoryUnavailableError('redo', this.document.revision);
      }

      const previous = cloneDocument(this.document);
      const candidate = cloneDocument(entry.document);
      candidate.revision = previous.revision + 1;
      const validated = this.validateAndLayout(candidate);
      const pastEntry = this.historyEntry(previous, entry.changedNodeIds);
      const nextPast = [...this.past, pastEntry];
      const nextFuture = this.future.slice(0, -1);
      const bounded = this.boundHistory(
        nextPast,
        nextFuture,
        this.pastBytes + pastEntry.byteSize,
        this.futureBytes - entry.byteSize,
      );
      await this.persistCandidate(validated);
      this.publishCommit(validated, entry.changedNodeIds, bounded);
      await this.collectAssetsBestEffort();
      return responseFor(validated, entry.changedNodeIds, this.canUndo(), this.canRedo());
    });
  }

  async flush(): Promise<void> {
    await this.mutationQueue;
  }

  close(): Promise<void> {
    this.closing = true;
    this.closePromise ??= (async () => {
      await this.mutationQueue;
      await this.flush();
      this.listeners.clear();
    })();
    return this.closePromise;
  }

  private validateAndLayout(input: ProjectDocument): ProjectDocument {
    const parsed = parseDocument(input);
    const laidOut = layoutDocument(parsed);
    const validated = parseDocument(laidOut);
    assertDocumentLimits(validated);
    const issues = validateInvariants(validated);
    if (issues.length > 0) {
      throw new Error(`Document invariant violation: ${issues[0]?.message ?? 'unknown error'}`);
    }
    pruneUnusedAssetMetadata(validated);
    return cloneDocument(validated);
  }

  private project(command: DocumentCommand): CommandProjection {
    const applied = applyCommand(this.document, command);
    const document = this.validateAndLayout(applied.document);
    return {
      document,
      changedNodeIds: [
        ...new Set([
          ...applied.changedNodeIds,
          ...layoutChangedNodeIds(applied.document, document),
        ]),
      ],
    };
  }

  private assertRevision(expectedRevision: number): void {
    if (expectedRevision !== this.document.revision) {
      throw new RevisionConflictError(this.document.revision);
    }
  }

  private assertRequestActive(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new RequestAbortedError();
    }
  }

  private async waitForCommitBarrier(signal?: AbortSignal): Promise<void> {
    if (signal === undefined) return;
    this.assertRequestActive(signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.assertRequestActive(signal);
  }

  private publishCommit(
    document: ProjectDocument,
    changedNodeIds: string[],
    history: BoundedHistory,
  ): void {
    this.backupDocument = cloneDocument(this.document);
    this.document = cloneDocument(document);
    this.past.splice(0, this.past.length, ...history.past);
    this.future.splice(0, this.future.length, ...history.future);
    this.pastBytes = history.pastBytes;
    this.futureBytes = history.futureBytes;
    const event: RevisionEvent = {
      revision: document.revision,
      changedNodeIds: [...changedNodeIds],
      kind: 'commit',
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A disconnected observer must not roll back an already validated commit.
      }
    }
  }

  private async persistCandidate(document: ProjectDocument): Promise<void> {
    try {
      await this.repository.save(cloneDocument(document));
    } catch (error) {
      throw new PersistenceError({ cause: error });
    }
  }

  private boundHistory(
    inputPast: HistoryEntry[],
    inputFuture: HistoryEntry[],
    inputPastBytes: number,
    inputFutureBytes: number,
  ): BoundedHistory {
    const past = [...inputPast];
    const future = [...inputFuture];
    let pastBytes = inputPastBytes;
    let futureBytes = inputFutureBytes;
    while (
      past.length + future.length > this.historyEntryLimit ||
      pastBytes + futureBytes > this.historyByteBudget
    ) {
      const removedPast = past.shift();
      if (removedPast !== undefined) {
        pastBytes -= removedPast.byteSize;
        continue;
      }
      const removedFuture = future.shift();
      if (removedFuture === undefined) break;
      futureBytes -= removedFuture.byteSize;
    }
    return { past, future, pastBytes, futureBytes };
  }

  private historyEntry(document: ProjectDocument, changedNodeIds: string[]): HistoryEntry {
    const snapshot = cloneDocument(document);
    return {
      document: snapshot,
      changedNodeIds: [...changedNodeIds],
      byteSize: serializedDocumentBytes(snapshot),
    };
  }

  private async collectAssetsBestEffort(): Promise<void> {
    if (this.assetGarbageCollector === undefined) return;
    try {
      await this.assetGarbageCollector(this.getRetainedAssetIds());
    } catch {
      // Asset cleanup is best-effort and must not turn a durable commit into a failed request.
    }
  }

  private serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(new ServiceClosingError());
    }
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
