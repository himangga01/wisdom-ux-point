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
  | 'COMPONENT_LIMIT_EXCEEDED'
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

export const MAX_RESOLVED_COMPONENT_OCCURRENCES = 10_000;
export const MAX_COMPONENT_NESTING_DEPTH = 64;

export type ComponentLimitKind = 'occurrences' | 'depth';

export class ComponentLimitError extends ComponentError {
  readonly code = 'COMPONENT_LIMIT_EXCEEDED' as const;

  constructor(
    readonly limitKind: ComponentLimitKind,
    readonly maxOccurrences: number,
    readonly maxDepth: number,
    readonly observedOccurrences: number,
    readonly observedDepth: number,
  ) {
    super(
      'COMPONENT_LIMIT_EXCEEDED',
      limitKind === 'occurrences'
        ? `Resolved component occurrences exceed ${maxOccurrences}`
        : `Component nesting depth exceeds ${maxDepth}`,
    );
    this.name = 'ComponentLimitError';
  }
}

export interface ComponentResolutionBudget {
  maxOccurrences?: number;
  maxDepth?: number;
}

export interface ComponentResolutionPreflight {
  occurrences: number;
  depth: number;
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

type PreflightFrame =
  | { kind: 'node'; nodeId: string; componentDepth: number }
  | { kind: 'leave-component'; componentId: string };

export function preflightComponentResolution(
  document: ProjectDocument,
  rootIds: string | readonly string[],
  budget: ComponentResolutionBudget = {},
): ComponentResolutionPreflight {
  const maxOccurrences = Math.max(
    1,
    Math.min(
      budget.maxOccurrences ?? MAX_RESOLVED_COMPONENT_OCCURRENCES,
      MAX_RESOLVED_COMPONENT_OCCURRENCES,
    ),
  );
  const maxDepth = Math.max(
    1,
    Math.min(budget.maxDepth ?? MAX_COMPONENT_NESTING_DEPTH, MAX_COMPONENT_NESTING_DEPTH),
  );
  let occurrences = 0;
  let depth = 0;
  const activeComponents = new Set<string>();
  const validatedInstances = new Set<string>();
  const roots = typeof rootIds === 'string' ? [rootIds] : [...rootIds];
  const stack: PreflightFrame[] = roots.reverse().map((nodeId) => ({
    kind: 'node',
    nodeId,
    componentDepth: 0,
  }));

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'leave-component') {
      activeComponents.delete(frame.componentId);
      continue;
    }
    const node = nodeOrThrow(document, frame.nodeId);
    occurrences = Math.min(maxOccurrences + 1, occurrences + 1);
    if (occurrences > maxOccurrences) {
      throw new ComponentLimitError(
        'occurrences',
        maxOccurrences,
        maxDepth,
        occurrences,
        depth,
      );
    }

    if (node.type === 'instance') {
      const component = componentOrThrow(document, node.componentId);
      const componentDepth = frame.componentDepth + 1;
      depth = Math.max(depth, componentDepth);
      if (componentDepth > maxDepth) {
        throw new ComponentLimitError(
          'depth',
          maxOccurrences,
          maxDepth,
          occurrences,
          componentDepth,
        );
      }
      if (!validatedInstances.has(node.id)) {
        validateOverrides(document, component, node.overrides);
        validatedInstances.add(node.id);
      }
      if (activeComponents.has(component.id)) {
        throw new ComponentError(
          'COMPONENT_CYCLE',
          `Recursive component resolution cycle detected at ${component.id}`,
        );
      }
      activeComponents.add(component.id);
      stack.push({ kind: 'leave-component', componentId: component.id });
      for (let index = component.children.length - 1; index >= 0; index -= 1) {
        stack.push({
          kind: 'node',
          nodeId: component.children[index]!,
          componentDepth,
        });
      }
      continue;
    }

    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({
        kind: 'node',
        nodeId: node.children[index]!,
        componentDepth: frame.componentDepth,
      });
    }
  }
  return { occurrences, depth };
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

export type EffectiveRoot = Pick<
  SceneNode,
  'width' | 'height' | 'visible' | 'opacity' | 'fill' | 'stroke' | 'strokeWidth' | 'cornerRadius'
>;

export function effectiveNodeRoot(
  document: ProjectDocument,
  node: SceneNode,
): EffectiveRoot {
  if (node.type !== 'instance') {
    return node;
  }
  const component = document.nodes[node.componentId];
  if (component?.type !== 'component') {
    return node;
  }
  const overrides = node.rootOverrides;
  return {
    width: overrides?.width ?? component.width,
    height: overrides?.height ?? component.height,
    visible: overrides?.visible ?? component.visible,
    opacity: overrides?.opacity ?? component.opacity,
    fill: overrides?.fill ?? component.fill,
    stroke: overrides?.stroke ?? component.stroke,
    strokeWidth: overrides?.strokeWidth ?? component.strokeWidth,
    cornerRadius: overrides?.cornerRadius ?? component.cornerRadius,
  };
}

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

interface ResolveFrame {
  node: SceneNode;
  inheritedOverrides: Record<string, InstanceOverride> | undefined;
  childIds: string[];
  childOverrides: Record<string, InstanceOverride> | undefined;
  component?: ComponentNode;
  nextChild: number;
  children: ResolvedNode[];
}

function resolveIteratively(document: ProjectDocument, nodeId: string): ResolvedNode {
  const createFrame = (
    node: SceneNode,
    inheritedOverrides: Record<string, InstanceOverride> | undefined,
  ): ResolveFrame => {
    if (node.type === 'instance') {
      const component = componentOrThrow(document, node.componentId);
      return {
        node,
        inheritedOverrides,
        childIds: [...component.children],
        childOverrides: node.overrides,
        component,
        nextChild: 0,
        children: [],
      };
    }
    return {
      node,
      inheritedOverrides,
      childIds: [...node.children],
      childOverrides: inheritedOverrides,
      nextChild: 0,
      children: [],
    };
  };

  const stack: ResolveFrame[] = [createFrame(nodeOrThrow(document, nodeId), undefined)];
  let result: ResolvedNode | undefined;
  while (stack.length > 0) {
    const frame = stack.at(-1)!;
    const childId = frame.childIds[frame.nextChild];
    if (childId !== undefined) {
      frame.nextChild += 1;
      stack.push(createFrame(nodeOrThrow(document, childId), frame.childOverrides));
      continue;
    }
    let resolved = cloneResolvedNode(frame.node, frame.children);
    if (frame.node.type === 'instance' && frame.component !== undefined) {
      resolved = applyInstanceRoot(
        resolved,
        frame.component,
        frame.node.rootOverrides,
      );
    }
    resolved = applyOverride(resolved, frame.inheritedOverrides?.[frame.node.id]);
    stack.pop();
    const parent = stack.at(-1);
    if (parent === undefined) result = resolved;
    else parent.children.push(resolved);
  }
  if (result === undefined) {
    throw new ComponentError('NODE_NOT_FOUND', `Node ${nodeId} could not be resolved`);
  }
  return result;
}

export function resolveNode(document: ProjectDocument, nodeId: string): ResolvedNode {
  preflightComponentResolution(document, nodeId);
  return resolveIteratively(document, nodeId);
}

export type ComponentResolutionResult =
  | { ok: true; node: ResolvedNode }
  | { ok: false; node: ResolvedNode; error: ComponentLimitError };

function shallowFallbackNode(document: ProjectDocument, nodeId: string): ResolvedNode {
  const node = nodeOrThrow(document, nodeId);
  let fallback = cloneResolvedNode(node, []);
  if (node.type === 'instance') {
    const component = componentOrThrow(document, node.componentId);
    fallback = applyInstanceRoot(fallback, component, node.rootOverrides);
  }
  return fallback;
}

export function resolveNodeResult(
  document: ProjectDocument,
  nodeId: string,
): ComponentResolutionResult {
  return resolveNodeResults(document, [nodeId])[0]!;
}

export function resolveNodeResults(
  document: ProjectDocument,
  nodeIds: readonly string[],
): ComponentResolutionResult[] {
  try {
    preflightComponentResolution(document, nodeIds);
    return nodeIds.map((nodeId) => ({ ok: true, node: resolveIteratively(document, nodeId) }));
  } catch (error) {
    if (!(error instanceof ComponentLimitError)) throw error;
    return nodeIds.map((nodeId) => ({
      ok: false,
      node: shallowFallbackNode(document, nodeId),
      error,
    }));
  }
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

  const materializedIds = new Map<ResolvedNode, string>();
  const entries: Array<{ node: ResolvedNode; id: string; parentId: string }> = [];
  const pending = [...resolved.children].reverse().map((node) => ({
    node,
    parentId: instance.id,
  }));
  while (pending.length > 0) {
    const current = pending.pop()!;
    const id = allocateId(current.node.sourceId);
    materializedIds.set(current.node, id);
    entries.push({ node: current.node, id, parentId: current.parentId });
    for (let index = current.node.children.length - 1; index >= 0; index -= 1) {
      pending.push({ node: current.node.children[index]!, parentId: id });
    }
  }
  for (const entry of entries) {
    const childIds = entry.node.children.map((child) => materializedIds.get(child)!);
    let detached: SceneNode;
    if (entry.node.type === 'instance' || entry.node.type === 'component') {
      detached = detachedFrameFromResolved(
        document,
        entry.node,
        entry.id,
        entry.parentId,
        childIds,
      );
    } else {
      const { sourceId: _sourceId, children: _children, ...base } = entry.node;
      detached = {
        ...base,
        id: entry.id,
        parentId: entry.parentId,
        children: childIds,
      } as SceneNode;
    }
    document.nodes[entry.id] = detached;
  }

  const rootChildIds = resolved.children.map((child) => materializedIds.get(child)!);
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
