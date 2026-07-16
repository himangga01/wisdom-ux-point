import { validateInvariants } from './invariants.js';
import { projectDocumentSchema } from './schema.js';
import { nodeWorldAnchor, worldPointToParent } from './transforms.js';
import type {
  ApplyCommandResult,
  AtomicDocumentCommand,
  DocumentCommand,
  InstanceNode,
  InstanceRootOverride,
  ProjectDocument,
  SceneNode,
} from './types.js';

export type CommandErrorCode =
  | 'NODE_NOT_FOUND'
  | 'PAGE_NOT_FOUND'
  | 'PAGE_ALREADY_EXISTS'
  | 'LAST_PAGE_REQUIRED'
  | 'NODE_ALREADY_EXISTS'
  | 'NODE_LOCKED'
  | 'INVALID_COMMAND'
  | 'INVALID_DOCUMENT';

export class CommandError extends Error {
  constructor(
    public readonly code: CommandErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

const commonPatchKeys = new Set([
  'name',
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'visible',
  'locked',
  'opacity',
  'fill',
  'stroke',
  'strokeWidth',
  'cornerRadius',
  'horizontalSizing',
  'verticalSizing',
  'prototypeInteraction',
]);

const patchKeysByType: Record<SceneNode['type'], ReadonlySet<string>> = {
  frame: new Set(['autoLayout', 'clipContent']),
  rect: new Set(),
  ellipse: new Set(),
  text: new Set(['text', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'textAlign']),
  image: new Set(['assetId', 'fit']),
  svg: new Set(['assetId']),
  component: new Set(['componentKey', 'autoLayout', 'clipContent']),
  instance: new Set(['componentId', 'overrides', 'rootOverrides']),
};

const instanceRootKeys = [
  'width',
  'height',
  'visible',
  'opacity',
  'fill',
  'stroke',
  'strokeWidth',
  'cornerRadius',
] as const;

function normalizedRootOverrides(
  document: ProjectDocument,
  instance: InstanceNode,
): InstanceRootOverride {
  if (instance.rootOverrides !== undefined) return structuredClone(instance.rootOverrides);
  const component = document.nodes[instance.componentId];
  const overrides: InstanceRootOverride = {};
  if (component?.type !== 'component') return overrides;
  for (const key of instanceRootKeys) {
    if (instance[key] !== component[key]) Object.assign(overrides, { [key]: instance[key] });
  }
  return overrides;
}

function nodeOrThrow(document: ProjectDocument, nodeId: string): SceneNode {
  const node = document.nodes[nodeId];
  if (node === undefined) {
    throw new CommandError('NODE_NOT_FOUND', `Node ${nodeId} is missing`);
  }
  return node;
}

function assertUnlocked(node: SceneNode): void {
  if (node.locked) {
    throw new CommandError('NODE_LOCKED', `Node ${node.id} is locked`);
  }
}

function assertAncestorsUnlocked(document: ProjectDocument, parentId: string | null): void {
  const visited = new Set<string>();
  let currentId = parentId;
  while (currentId !== null) {
    if (visited.has(currentId)) {
      throw new CommandError('INVALID_DOCUMENT', 'Node ancestry contains a cycle');
    }
    visited.add(currentId);
    const current = nodeOrThrow(document, currentId);
    assertUnlocked(current);
    currentId = current.parentId;
  }
}

function assertNodeBoundaryUnlocked(document: ProjectDocument, node: SceneNode): void {
  assertUnlocked(node);
  assertAncestorsUnlocked(document, node.parentId);
}

function insertAt(values: string[], value: string, index: number | undefined): void {
  const targetIndex = index === undefined ? values.length : Math.min(Math.max(index, 0), values.length);
  values.splice(targetIndex, 0, value);
}

function findPageIdForNode(document: ProjectDocument, targetNodeId: string): string | undefined {
  for (const page of Object.values(document.pages)) {
    const pending = [...page.rootIds];
    const visited = new Set<string>();

    while (pending.length > 0) {
      const nodeId = pending.pop();
      if (nodeId === undefined || visited.has(nodeId)) {
        continue;
      }
      if (nodeId === targetNodeId) {
        return page.id;
      }

      visited.add(nodeId);
      const node = document.nodes[nodeId];
      if (node !== undefined) {
        pending.push(...node.children);
      }
    }
  }

  return undefined;
}

function applyCreate(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'createNode' }>,
  changedNodeIds: Set<string>,
): void {
  if (document.nodes[command.node.id] !== undefined) {
    throw new CommandError('NODE_ALREADY_EXISTS', `Node ${command.node.id} already exists`);
  }

  const page = document.pages[command.pageId];
  if (page === undefined) {
    throw new CommandError('PAGE_NOT_FOUND', `Page ${command.pageId} is missing`);
  }
  if (command.node.children.length > 0) {
    throw new CommandError('INVALID_COMMAND', 'New nodes must not include existing children');
  }

  const node = structuredClone(command.node);
  if (node.type === 'instance' && node.rootOverrides === undefined) {
    node.rootOverrides = {};
  }
  if (node.parentId === null) {
    insertAt(page.rootIds, node.id, command.index);
  } else {
    const parent = nodeOrThrow(document, node.parentId);
    assertNodeBoundaryUnlocked(document, parent);
    if (parent.type !== 'frame' && parent.type !== 'component') {
      throw new CommandError('INVALID_COMMAND', `Parent ${parent.id} is not a container`);
    }
    if (findPageIdForNode(document, parent.id) !== page.id) {
      throw new CommandError(
        'INVALID_COMMAND',
        `Parent ${parent.id} does not belong to page ${page.id}`,
      );
    }
    insertAt(parent.children, node.id, command.index);
  }

  document.nodes[node.id] = node;
  changedNodeIds.add(node.id);
}

function applyUpdate(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'updateNode' }>,
  changedNodeIds: Set<string>,
): void {
  const node = nodeOrThrow(document, command.nodeId);
  const patchKeys = Object.keys(command.patch);
  assertAncestorsUnlocked(document, node.parentId);
  const exactSelfUnlock =
    node.locked &&
    patchKeys.length === 1 &&
    patchKeys[0] === 'locked' &&
    command.patch.locked === false;

  if (node.locked && !exactSelfUnlock) {
    throw new CommandError('NODE_LOCKED', `Node ${node.id} is locked`);
  }

  for (const key of patchKeys) {
    if (!commonPatchKeys.has(key) && !patchKeysByType[node.type].has(key)) {
      throw new CommandError(
        'INVALID_COMMAND',
        `Property ${key} cannot be updated on a ${node.type} node`,
      );
    }
  }

  const patch = structuredClone(command.patch);
  if (node.type === 'instance') {
    const rootOverrides = {
      ...normalizedRootOverrides(document, node),
      ...(patch.rootOverrides ?? {}),
    };
    let updatesRoot = patch.rootOverrides !== undefined;
    for (const key of instanceRootKeys) {
      const value = patch[key];
      if (value === undefined) continue;
      Object.assign(rootOverrides, { [key]: value });
      delete patch[key];
      updatesRoot = true;
    }
    if (updatesRoot) patch.rootOverrides = rootOverrides;
  }
  Object.assign(node, patch);
  changedNodeIds.add(node.id);
}

function descendantsOf(document: ProjectDocument, nodeId: string): string[] {
  const descendants: string[] = [];
  const pending = [nodeId];
  const visited = new Set<string>();

  while (pending.length > 0) {
    const currentId = pending.pop();
    if (currentId === undefined || visited.has(currentId)) {
      continue;
    }
    visited.add(currentId);
    descendants.push(currentId);
    const node = nodeOrThrow(document, currentId);
    pending.push(...[...node.children].reverse());
  }

  return descendants;
}

function detachFromParentOrPage(document: ProjectDocument, node: SceneNode): void {
  if (node.parentId !== null) {
    const parent = nodeOrThrow(document, node.parentId);
    assertUnlocked(parent);
    parent.children = parent.children.filter((childId) => childId !== node.id);
    return;
  }

  for (const page of Object.values(document.pages)) {
    page.rootIds = page.rootIds.filter((rootId) => rootId !== node.id);
  }
}

function applyDelete(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'deleteNode' }>,
  changedNodeIds: Set<string>,
): void {
  const node = nodeOrThrow(document, command.nodeId);
  const deletedNodeIds = descendantsOf(document, node.id);
  assertAncestorsUnlocked(document, node.parentId);

  for (const nodeId of deletedNodeIds) {
    assertUnlocked(nodeOrThrow(document, nodeId));
  }

  detachFromParentOrPage(document, node);
  for (const nodeId of deletedNodeIds) {
    delete document.nodes[nodeId];
    changedNodeIds.add(nodeId);
  }
}

function containsNode(document: ProjectDocument, ancestorId: string, targetId: string): boolean {
  const pending = [ancestorId];
  const visited = new Set<string>();

  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || visited.has(nodeId)) {
      continue;
    }
    if (nodeId === targetId) {
      return true;
    }
    visited.add(nodeId);
    const node = document.nodes[nodeId];
    if (node !== undefined) {
      pending.push(...node.children);
    }
  }

  return false;
}

function applyReorder(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'reorderNode' | 'reparentNode' }>,
  changedNodeIds: Set<string>,
): void {
  const node = nodeOrThrow(document, command.nodeId);
  assertNodeBoundaryUnlocked(document, node);

  const page = document.pages[command.pageId];
  if (page === undefined) {
    throw new CommandError('PAGE_NOT_FOUND', `Page ${command.pageId} is missing`);
  }
  const sourcePageId = findPageIdForNode(document, node.id);
  if (sourcePageId !== page.id) {
    throw new CommandError(
      'INVALID_COMMAND',
      `Node ${node.id} does not belong to page ${page.id}`,
    );
  }

  let nextParent: SceneNode | undefined;
  if (command.parentId !== null) {
    nextParent = nodeOrThrow(document, command.parentId);
    assertNodeBoundaryUnlocked(document, nextParent);
    if (nextParent.type !== 'frame' && nextParent.type !== 'component') {
      throw new CommandError('INVALID_COMMAND', `Parent ${nextParent.id} is not a container`);
    }
    if (containsNode(document, node.id, nextParent.id)) {
      throw new CommandError('INVALID_COMMAND', 'A node cannot be moved inside its descendant');
    }
    if (findPageIdForNode(document, nextParent.id) !== page.id) {
      throw new CommandError(
        'INVALID_COMMAND',
        `Parent ${nextParent.id} does not belong to page ${page.id}`,
      );
    }
  }

  const parentChanged = node.parentId !== command.parentId;
  const worldAnchor = parentChanged ? nodeWorldAnchor(document, node.id) : undefined;
  const nextLocalAnchor = worldAnchor === undefined
    ? undefined
    : worldPointToParent(document, command.parentId, worldAnchor);

  detachFromParentOrPage(document, node);
  node.parentId = command.parentId;
  if (nextLocalAnchor !== undefined) {
    node.x = nextLocalAnchor.x;
    node.y = nextLocalAnchor.y;
  }

  if (nextParent === undefined) {
    insertAt(page.rootIds, node.id, command.index);
  } else {
    insertAt(nextParent.children, node.id, command.index);
  }

  changedNodeIds.add(node.id);
}

function applyCreatePage(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'createPage' }>,
): void {
  if (document.pages[command.page.id] !== undefined) {
    throw new CommandError('PAGE_ALREADY_EXISTS', `Page ${command.page.id} already exists`);
  }
  if (command.page.rootIds.length !== 0) {
    throw new CommandError('INVALID_COMMAND', 'New pages must start with an empty root list');
  }
  const page = structuredClone(command.page);
  if (page.flowStart === true) {
    for (const current of Object.values(document.pages)) current.flowStart = false;
  }
  document.pages[page.id] = page;
  insertAt(document.pageOrder, page.id, command.index);
}

function applyUpdatePage(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'updatePage' }>,
): void {
  const page = document.pages[command.pageId];
  if (page === undefined) {
    throw new CommandError('PAGE_NOT_FOUND', `Page ${command.pageId} is missing`);
  }
  if (Object.keys(command.patch).length === 0) {
    throw new CommandError('INVALID_COMMAND', 'Page patch must include a change');
  }
  if (command.patch.flowStart === true) {
    for (const current of Object.values(document.pages)) current.flowStart = false;
  }
  if (command.patch.flowStartNodeId !== undefined && command.patch.flowStartNodeId !== null) {
    const startNode = document.nodes[command.patch.flowStartNodeId];
    if (
      !page.rootIds.includes(command.patch.flowStartNodeId) ||
      (startNode?.type !== 'frame' && startNode?.type !== 'component' && startNode?.type !== 'instance')
    ) {
      throw new CommandError(
        'INVALID_COMMAND',
        `Page ${page.id} start node must be a root frame, component, or instance`,
      );
    }
  }
  const patch = structuredClone(command.patch);
  if (patch.flowStartNodeId === null) {
    delete page.flowStartNodeId;
    delete patch.flowStartNodeId;
  }
  Object.assign(page, patch);
}

function clearInvalidStartNodes(document: ProjectDocument): void {
  for (const page of Object.values(document.pages)) {
    if (page.flowStartNodeId === undefined) continue;
    const node = document.nodes[page.flowStartNodeId];
    if (
      !page.rootIds.includes(page.flowStartNodeId) ||
      (node?.type !== 'frame' && node?.type !== 'component' && node?.type !== 'instance')
    ) {
      delete page.flowStartNodeId;
    }
  }
}

function applyDeletePage(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'deletePage' }>,
  changedNodeIds: Set<string>,
): void {
  const page = document.pages[command.pageId];
  if (page === undefined) {
    throw new CommandError('PAGE_NOT_FOUND', `Page ${command.pageId} is missing`);
  }
  if (document.pageOrder.length <= 1) {
    throw new CommandError('LAST_PAGE_REQUIRED', 'The last page cannot be deleted');
  }

  const deletedIds = new Set<string>();
  for (const rootId of page.rootIds) {
    for (const nodeId of descendantsOf(document, rootId)) deletedIds.add(nodeId);
  }
  for (const nodeId of deletedIds) assertUnlocked(nodeOrThrow(document, nodeId));
  for (const node of Object.values(document.nodes)) {
    if (
      node.type === 'instance' &&
      !deletedIds.has(node.id) &&
      deletedIds.has(node.componentId)
    ) {
      throw new CommandError(
        'INVALID_COMMAND',
        `Page ${page.id} contains component ${node.componentId} used outside the page`,
      );
    }
  }

  for (const nodeId of deletedIds) {
    delete document.nodes[nodeId];
    changedNodeIds.add(nodeId);
  }
  delete document.pages[page.id];
  document.pageOrder = document.pageOrder.filter((pageId) => pageId !== page.id);
  if (page.flowStart === true) {
    const nextPageId = document.pageOrder[0];
    if (nextPageId !== undefined) document.pages[nextPageId]!.flowStart = true;
  }

  for (const node of Object.values(document.nodes)) {
    if (node.prototypeInteraction?.action === 'navigate' &&
      node.prototypeInteraction.destinationPageId === page.id) {
      node.prototypeInteraction = null;
      changedNodeIds.add(node.id);
    }
  }
}

function applyRegisterAsset(
  document: ProjectDocument,
  command: Extract<AtomicDocumentCommand, { type: 'registerAsset' }>,
): void {
  const extension = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  }[command.asset.mimeType];
  if (
    !/^[a-f0-9]{64}$/.test(command.asset.id) ||
    extension === undefined ||
    !Number.isInteger(command.asset.size) ||
    command.asset.size < 0 ||
    command.asset.size > 10 * 1024 * 1024 ||
    command.asset.relativePath !== `assets/${command.asset.id}.${extension}`
  ) {
    throw new CommandError('INVALID_COMMAND', 'Registered asset metadata is not canonical');
  }
  const current = document.assets[command.asset.id];
  if (current !== undefined && JSON.stringify(current) !== JSON.stringify(command.asset)) {
    throw new CommandError(
      'INVALID_COMMAND',
      `Asset ${command.asset.id} is already registered with different metadata`,
    );
  }
  document.assets[command.asset.id] = structuredClone(command.asset);
}

function applyAtomicCommand(
  document: ProjectDocument,
  command: AtomicDocumentCommand,
  changedNodeIds: Set<string>,
): void {
  switch (command.type) {
    case 'createNode':
      applyCreate(document, command, changedNodeIds);
      break;
    case 'updateNode':
      applyUpdate(document, command, changedNodeIds);
      break;
    case 'deleteNode':
      applyDelete(document, command, changedNodeIds);
      break;
    case 'reorderNode':
      applyReorder(document, command, changedNodeIds);
      break;
    case 'reparentNode':
      applyReorder(document, command, changedNodeIds);
      break;
    case 'createPage':
      applyCreatePage(document, command);
      break;
    case 'updatePage':
      applyUpdatePage(document, command);
      break;
    case 'deletePage':
      applyDeletePage(document, command, changedNodeIds);
      break;
    case 'registerAsset':
      applyRegisterAsset(document, command);
      break;
    default:
      assertNever(command);
  }
}

function assertNever(command: never): never {
  const commandType =
    typeof command === 'object' && command !== null && 'type' in command
      ? String((command as { type: unknown }).type)
      : 'unknown';
  throw new CommandError('INVALID_COMMAND', `Unsupported command type: ${commandType}`);
}

export function applyCommand(
  inputDocument: ProjectDocument,
  command: DocumentCommand,
): ApplyCommandResult {
  const document = structuredClone(inputDocument);
  const changedNodeIds = new Set<string>();
  const operations = command.type === 'batch' ? command.operations : [command];

  for (const operation of operations) {
    applyAtomicCommand(document, operation, changedNodeIds);
  }

  clearInvalidStartNodes(document);

  document.revision = inputDocument.revision + 1;

  const schemaResult = projectDocumentSchema.safeParse(document);
  if (!schemaResult.success) {
    const issue = schemaResult.error.issues[0];
    const location = issue?.path.join('.') ?? 'document';
    throw new CommandError(
      'INVALID_DOCUMENT',
      `Command produced a document rejected by the canonical schema at ${location}: ${issue?.message ?? 'unknown error'}`,
    );
  }

  const invariantIssues = validateInvariants(document);
  if (invariantIssues.length > 0) {
    throw new CommandError(
      'INVALID_DOCUMENT',
      `Command produced an invalid document: ${invariantIssues[0]?.message ?? 'unknown error'}`,
    );
  }

  return { document, changedNodeIds: [...changedNodeIds] };
}
