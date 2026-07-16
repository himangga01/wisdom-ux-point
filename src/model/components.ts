import { validateInvariants } from './invariants.js';
import { projectDocumentSchema } from './schema.js';
import type {
  ComponentNode,
  FrameNode,
  InstanceNode,
  InstanceOverride,
  InstanceRootOverride,
  ProjectDocument,
  ResolvedNode,
  SceneNode,
} from './types.js';

export type ComponentErrorCode =
  | 'NODE_NOT_FOUND'
  | 'NOT_AN_INSTANCE'
  | 'INVALID_COMPONENT'
  | 'INVALID_OVERRIDE'
  | 'COMPONENT_CYCLE'
  | 'INVALID_DOCUMENT';

export class ComponentError extends Error {
  constructor(
    public readonly code: ComponentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ComponentError';
  }
}

function nodeOrThrow(document: ProjectDocument, nodeId: string): SceneNode {
  const node = document.nodes[nodeId];
  if (node === undefined) {
    throw new ComponentError('NODE_NOT_FOUND', `Node ${nodeId} is missing`);
  }
  return node;
}

function componentOrThrow(document: ProjectDocument, componentId: string): ComponentNode {
  const component = document.nodes[componentId];
  if (component?.type !== 'component') {
    throw new ComponentError(
      'INVALID_COMPONENT',
      `Component master ${componentId} is missing or has the wrong type`,
    );
  }
  return component;
}

function collectMasterDescendants(
  document: ProjectDocument,
  component: ComponentNode,
): Map<string, SceneNode> {
  const descendants = new Map<string, SceneNode>();
  const pending = [...component.children];

  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || descendants.has(nodeId)) {
      continue;
    }
    const node = nodeOrThrow(document, nodeId);
    descendants.set(nodeId, node);
    pending.push(...node.children);
  }

  return descendants;
}

function assertOverrideCompatible(target: SceneNode, override: InstanceOverride): void {
  if (override.text !== undefined && target.type !== 'text') {
    throw new ComponentError(
      'INVALID_OVERRIDE',
      `Text override cannot target ${target.type} node ${target.id}`,
    );
  }
  if (
    override.assetId !== undefined &&
    target.type !== 'image' &&
    target.type !== 'svg'
  ) {
    throw new ComponentError(
      'INVALID_OVERRIDE',
      `assetId override cannot target ${target.type} node ${target.id}`,
    );
  }
}

function validateOverrides(
  document: ProjectDocument,
  component: ComponentNode,
  overrides: Record<string, InstanceOverride>,
): void {
  const descendants = collectMasterDescendants(document, component);

  for (const [targetId, override] of Object.entries(overrides)) {
    const target = descendants.get(targetId);
    if (target === undefined) {
      throw new ComponentError(
        'INVALID_OVERRIDE',
        `Override target ${targetId} is outside component ${component.id}`,
      );
    }
    assertOverrideCompatible(target, override);
  }
}

function applyOverride(node: ResolvedNode, override: InstanceOverride | undefined): ResolvedNode {
  if (override === undefined) {
    return node;
  }

  const next = { ...node } as ResolvedNode;
  if (override.fill !== undefined) {
    next.fill = override.fill;
  }
  if (override.visible !== undefined) {
    next.visible = override.visible;
  }
  if (override.text !== undefined && next.type === 'text') {
    next.text = override.text;
  }
  if (override.assetId !== undefined && (next.type === 'image' || next.type === 'svg')) {
    next.assetId = override.assetId;
  }
  return next;
}

function cloneResolvedNode(node: SceneNode, children: ResolvedNode[]): ResolvedNode {
  const clone = structuredClone(node);
  return {
    ...clone,
    sourceId: node.id,
    children,
  } as ResolvedNode;
}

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

function applyInstanceRoot(
  resolved: ResolvedNode,
  component: ComponentNode,
  overrides: InstanceRootOverride | undefined,
): ResolvedNode {
  if (overrides === undefined) return resolved;
  const next = { ...resolved } as ResolvedNode;
  for (const key of instanceRootKeys) {
    Object.assign(next, { [key]: overrides[key] ?? component[key] });
  }
  return next;
}

function resolveStoredNode(
  document: ProjectDocument,
  node: SceneNode,
  inheritedOverrides: Record<string, InstanceOverride> | undefined,
  activeComponents: Set<string>,
): ResolvedNode {
  let resolved: ResolvedNode;

  if (node.type === 'instance') {
    const component = componentOrThrow(document, node.componentId);
    validateOverrides(document, component, node.overrides);
    if (activeComponents.has(component.id)) {
      throw new ComponentError(
        'COMPONENT_CYCLE',
        `Recursive component resolution cycle detected at ${component.id}`,
      );
    }

    activeComponents.add(component.id);
    try {
      const children = component.children.map((childId) =>
        resolveStoredNode(
          document,
          nodeOrThrow(document, childId),
          node.overrides,
          activeComponents,
        ),
      );
      resolved = applyInstanceRoot(cloneResolvedNode(node, children), component, node.rootOverrides);
    } finally {
      activeComponents.delete(component.id);
    }
  } else {
    const children = node.children.map((childId) =>
      resolveStoredNode(
        document,
        nodeOrThrow(document, childId),
        inheritedOverrides,
        activeComponents,
      ),
    );
    resolved = cloneResolvedNode(node, children);
  }

  return applyOverride(resolved, inheritedOverrides?.[node.id]);
}

export function resolveNode(document: ProjectDocument, nodeId: string): ResolvedNode {
  return resolveStoredNode(document, nodeOrThrow(document, nodeId), undefined, new Set());
}

function detachedFrameFromInstance(
  instance: InstanceNode,
  component: ComponentNode,
  resolved: ResolvedNode,
  children: string[],
): FrameNode {
  const {
    componentId: _componentId,
    overrides: _overrides,
    rootOverrides: _rootOverrides,
    ...base
  } = instance;
  return {
    ...base,
    width: resolved.width,
    height: resolved.height,
    visible: resolved.visible,
    opacity: resolved.opacity,
    fill: resolved.fill,
    stroke: resolved.stroke,
    strokeWidth: resolved.strokeWidth,
    cornerRadius: resolved.cornerRadius,
    type: 'frame',
    children,
    autoLayout: structuredClone(component.autoLayout),
    ...(component.clipContent === undefined ? {} : { clipContent: component.clipContent }),
  };
}

function detachedFrameFromResolved(
  document: ProjectDocument,
  node: Extract<ResolvedNode, { type: 'instance' | 'component' }>,
  id: string,
  parentId: string,
  children: string[],
): FrameNode {
  if (node.type === 'instance') {
    const component = componentOrThrow(document, node.componentId);
    const {
      sourceId: _sourceId,
      componentId: _componentId,
      overrides: _overrides,
      rootOverrides: _rootOverrides,
      children: _children,
      ...base
    } = node;
    return {
      ...base,
      id,
      type: 'frame',
      parentId,
      children,
      autoLayout: structuredClone(component.autoLayout),
      ...(component.clipContent === undefined ? {} : { clipContent: component.clipContent }),
    };
  }

  const {
    sourceId: _sourceId,
    componentKey: _componentKey,
    children: _children,
    ...base
  } = node;
  return {
    ...base,
    id,
    type: 'frame',
    parentId,
    children,
  };
}

export function detachInstance(
  inputDocument: ProjectDocument,
  nodeId: string,
): ProjectDocument {
  const instance = nodeOrThrow(inputDocument, nodeId);
  if (instance.type !== 'instance') {
    throw new ComponentError('NOT_AN_INSTANCE', `Node ${nodeId} is not an instance`);
  }

  const component = componentOrThrow(inputDocument, instance.componentId);
  const resolved = resolveNode(inputDocument, nodeId);
  const document = structuredClone(inputDocument);
  const reservedIds = new Set(Object.keys(document.nodes));

  const allocateId = (sourceId: string): string => {
    const base = `${instance.id}--${sourceId}`;
    let candidate = base;
    let suffix = 2;
    while (reservedIds.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    reservedIds.add(candidate);
    return candidate;
  };

  const materialize = (node: ResolvedNode, parentId: string): string => {
    const id = allocateId(node.sourceId);
    const childIds = node.children.map((child) => materialize(child, id));
    let detached: SceneNode;

    if (node.type === 'instance' || node.type === 'component') {
      detached = detachedFrameFromResolved(document, node, id, parentId, childIds);
    } else {
      const { sourceId: _sourceId, children: _children, ...base } = node;
      detached = {
        ...base,
        id,
        parentId,
        children: childIds,
      } as SceneNode;
    }

    document.nodes[id] = detached;
    return id;
  };

  const rootChildIds = resolved.children.map((child) => materialize(child, instance.id));
  document.nodes[instance.id] = detachedFrameFromInstance(instance, component, resolved, rootChildIds);
  document.revision = inputDocument.revision + 1;

  const schemaResult = projectDocumentSchema.safeParse(document);
  if (!schemaResult.success) {
    const issue = schemaResult.error.issues[0];
    throw new ComponentError(
      'INVALID_DOCUMENT',
      `Detached document failed canonical schema validation: ${issue?.message ?? 'unknown error'}`,
    );
  }

  const invariantIssues = validateInvariants(document);
  if (invariantIssues.length > 0) {
    throw new ComponentError(
      'INVALID_DOCUMENT',
      `Detached document is invalid: ${invariantIssues[0]?.message ?? 'unknown error'}`,
    );
  }

  return document;
}
