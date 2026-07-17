import type {
  AutoLayout,
  ComponentNode,
  FrameNode,
  ProjectDocument,
  SceneNode,
} from './types.js';
import { effectiveNodeRoot } from './components.js';

type LayoutContainer = (FrameNode | ComponentNode) & { autoLayout: AutoLayout };

interface Size {
  width: number;
  height: number;
}

/**
 * Server-side layout cannot access browser font metrics. Text hug sizing therefore uses
 * a deterministic system-sans fallback: 0.6em per character and the canonical line height.
 */
export function measureTextIntrinsic(node: Extract<SceneNode, { type: 'text' }>): Size {
  const lines = node.text.split('\n');
  const longestLine = lines.reduce((maximum, line) => Math.max(maximum, [...line].length), 0);
  return {
    width: longestLine * node.fontSize * 0.6,
    height: Math.max(1, lines.length) * node.lineHeight,
  };
}

export type LayoutErrorCode =
  | 'NODE_MISSING'
  | 'LAYOUT_CYCLE'
  | 'CYCLIC_MEASUREMENT'
  | 'INVALID_GEOMETRY';

export class LayoutError extends Error {
  constructor(
    public readonly code: LayoutErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'LayoutError';
  }
}

function isLayoutContainer(node: SceneNode): node is LayoutContainer {
  return (node.type === 'frame' || node.type === 'component') && node.autoLayout !== null;
}

function nodeOrThrow(document: ProjectDocument, nodeId: string): SceneNode {
  const node = document.nodes[nodeId];
  if (node === undefined) {
    throw new LayoutError('NODE_MISSING', `Layout node ${nodeId} is missing`);
  }
  return node;
}

function assertFiniteNonnegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new LayoutError('INVALID_GEOMETRY', `${label} must be finite and nonnegative`);
  }
}

function assertFiniteGeometry(node: SceneNode): void {
  for (const [name, value] of [
    ['x', node.x],
    ['y', node.y],
    ['width', node.width],
    ['height', node.height],
    ['rotation', node.rotation],
    ['opacity', node.opacity],
    ['strokeWidth', node.strokeWidth],
    ['cornerRadius', node.cornerRadius],
  ] as const) {
    const mustBeNonnegative =
      name === 'width' ||
      name === 'height' ||
      name === 'strokeWidth' ||
      name === 'cornerRadius';
    if (
      !Number.isFinite(value) ||
      (mustBeNonnegative && value < 0) ||
      (name === 'opacity' && (value < 0 || value > 1))
    ) {
      throw new LayoutError(
        'INVALID_GEOMETRY',
        `Node ${node.id} has non-finite or invalid ${name} geometry`,
      );
    }
  }

  if (isLayoutContainer(node)) {
    for (const [name, value] of Object.entries(node.autoLayout)) {
      if (typeof value === 'number') {
        assertFiniteNonnegative(value, `Node ${node.id} Auto layout ${name}`);
      }
    }
  }
}

function gapTotal(layout: AutoLayout, childCount: number): number {
  return Math.max(0, childCount - 1) * layout.gap;
}

function measureDocument(document: ProjectDocument): Map<string, Size> {
  const measured = new Map<string, Size>();
  const colors = new Map<string, 'visiting' | 'measured'>();

  interface MeasurementFrame {
    node: SceneNode;
    dependencies: string[];
    nextDependency: number;
  }

  const createFrame = (nodeId: string): MeasurementFrame => {
    const node = nodeOrThrow(document, nodeId);
    assertFiniteGeometry(node);
    const component = node.type === 'instance' ? document.nodes[node.componentId] : undefined;
    return {
      node,
      dependencies: [
        ...(component?.type === 'component' ? [component.id] : []),
        ...node.children,
      ],
      nextDependency: 0,
    };
  };

  for (const nodeId of Object.keys(document.nodes)) {
    if (colors.get(nodeId) === 'measured') continue;
    colors.set(nodeId, 'visiting');
    const stack = [createFrame(nodeId)];

    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const dependencyId = frame.dependencies[frame.nextDependency];
      if (dependencyId !== undefined) {
        frame.nextDependency += 1;
        const dependencyColor = colors.get(dependencyId);
        if (dependencyColor === 'measured') continue;
        if (dependencyColor === 'visiting') {
          throw new LayoutError(
            'LAYOUT_CYCLE',
            `Layout child cycle detected at ${dependencyId}`,
          );
        }
        colors.set(dependencyId, 'visiting');
        stack.push(createFrame(dependencyId));
        continue;
      }

      const node = frame.node;
      const childSizes = node.children.map((childId) => ({
        node: nodeOrThrow(document, childId),
        size: measured.get(childId)!,
      }));

      const effectiveRoot = effectiveNodeRoot(document, node);
      let width = effectiveRoot.width;
      let height = effectiveRoot.height;

      if (node.type === 'text') {
        const intrinsic = measureTextIntrinsic(node);
        if (node.horizontalSizing === 'hug') width = intrinsic.width;
        if (node.verticalSizing === 'hug') height = intrinsic.height;
      }

      if (isLayoutContainer(node)) {
        const layout = node.autoLayout;
        const hugsMainAxis =
          layout.direction === 'horizontal'
            ? node.horizontalSizing === 'hug'
            : node.verticalSizing === 'hug';
        const hugsCrossAxis =
          layout.direction === 'horizontal'
            ? node.verticalSizing === 'hug'
            : node.horizontalSizing === 'hug';

        for (const child of childSizes) {
          const childMainSizing =
            layout.direction === 'horizontal'
              ? child.node.horizontalSizing
              : child.node.verticalSizing;
          const childCrossSizing =
            layout.direction === 'horizontal'
              ? child.node.verticalSizing
              : child.node.horizontalSizing;

          if (hugsMainAxis && childMainSizing === 'fill') {
            throw new LayoutError(
              'CYCLIC_MEASUREMENT',
              `Cyclic measurement: fill child ${child.node.id} depends on hug parent ${node.id}`,
            );
          }
          if (hugsCrossAxis && childCrossSizing === 'fill') {
            throw new LayoutError(
              'CYCLIC_MEASUREMENT',
              `Cyclic measurement: fill child ${child.node.id} depends on hug parent ${node.id}`,
            );
          }
        }

        const contentWidth =
          layout.direction === 'horizontal'
            ? childSizes.reduce((sum, child) => sum + child.size.width, 0) +
              gapTotal(layout, childSizes.length)
            : childSizes.reduce((maximum, child) => Math.max(maximum, child.size.width), 0);
        const contentHeight =
          layout.direction === 'vertical'
            ? childSizes.reduce((sum, child) => sum + child.size.height, 0) +
              gapTotal(layout, childSizes.length)
            : childSizes.reduce((maximum, child) => Math.max(maximum, child.size.height), 0);

        if (node.horizontalSizing === 'hug') {
          width = layout.paddingLeft + contentWidth + layout.paddingRight;
        }
        if (node.verticalSizing === 'hug') {
          height = layout.paddingTop + contentHeight + layout.paddingBottom;
        }
      }

      assertFiniteNonnegative(width, `Measured width for ${node.id}`);
      assertFiniteNonnegative(height, `Measured height for ${node.id}`);
      if (node.type !== 'instance') {
        node.width = width;
        node.height = height;
      }

      measured.set(node.id, { width, height });
      colors.set(node.id, 'measured');
      stack.pop();
    }
  }

  return measured;
}

function mainSize(
  document: ProjectDocument,
  node: SceneNode,
  direction: AutoLayout['direction'],
): number {
  const root = effectiveNodeRoot(document, node);
  return direction === 'horizontal' ? root.width : root.height;
}

function crossSize(
  document: ProjectDocument,
  node: SceneNode,
  direction: AutoLayout['direction'],
): number {
  const root = effectiveNodeRoot(document, node);
  return direction === 'horizontal' ? root.height : root.width;
}

function setMainSize(
  node: SceneNode,
  direction: AutoLayout['direction'],
  value: number,
): void {
  if (node.type === 'instance') {
    node.rootOverrides = {
      ...node.rootOverrides,
      [direction === 'horizontal' ? 'width' : 'height']: value,
    };
    return;
  }
  if (direction === 'horizontal') {
    node.width = value;
  } else {
    node.height = value;
  }
}

function setCrossSize(
  node: SceneNode,
  direction: AutoLayout['direction'],
  value: number,
): void {
  if (node.type === 'instance') {
    node.rootOverrides = {
      ...node.rootOverrides,
      [direction === 'horizontal' ? 'height' : 'width']: value,
    };
    return;
  }
  if (direction === 'horizontal') {
    node.height = value;
  } else {
    node.width = value;
  }
}

function mainSizing(node: SceneNode, direction: AutoLayout['direction']) {
  return direction === 'horizontal' ? node.horizontalSizing : node.verticalSizing;
}

function crossSizing(node: SceneNode, direction: AutoLayout['direction']) {
  return direction === 'horizontal' ? node.verticalSizing : node.horizontalSizing;
}

function assignDocument(document: ProjectDocument): void {
  const assigned = new Set<string>();
  const assigning = new Set<string>();

  const assignNode = (nodeId: string): void => {
    if (assigned.has(nodeId)) {
      return;
    }
    if (assigning.has(nodeId)) {
      throw new LayoutError('LAYOUT_CYCLE', `Layout child cycle detected at ${nodeId}`);
    }

    const node = nodeOrThrow(document, nodeId);
    assigning.add(nodeId);

    if (isLayoutContainer(node)) {
      const layout = node.autoLayout;
      const children = node.children.map((childId) => nodeOrThrow(document, childId));
      const horizontal = layout.direction === 'horizontal';
      const innerMain = Math.max(
        0,
        mainSize(document, node, layout.direction) -
          (horizontal
            ? layout.paddingLeft + layout.paddingRight
            : layout.paddingTop + layout.paddingBottom),
      );
      const innerCross = Math.max(
        0,
        crossSize(document, node, layout.direction) -
          (horizontal
            ? layout.paddingTop + layout.paddingBottom
            : layout.paddingLeft + layout.paddingRight),
      );
      const fillChildren = children.filter(
        (child) => mainSizing(child, layout.direction) === 'fill',
      );
      const nonFillMain = children.reduce(
        (sum, child) =>
          sum + (mainSizing(child, layout.direction) === 'fill'
            ? 0
            : mainSize(document, child, layout.direction)),
        0,
      );
      const baseGapTotal = gapTotal(layout, children.length);
      const fillSize =
        fillChildren.length === 0
          ? 0
          : Math.max(0, innerMain - nonFillMain - baseGapTotal) / fillChildren.length;

      for (const child of children) {
        if (mainSizing(child, layout.direction) === 'fill') {
          setMainSize(child, layout.direction, fillSize);
        }
        if (crossSizing(child, layout.direction) === 'fill') {
          setCrossSize(child, layout.direction, innerCross);
        }
      }

      const occupiedMain =
        children.reduce(
          (sum, child) => sum + mainSize(document, child, layout.direction),
          0,
        ) + baseGapTotal;
      const freeMain = Math.max(0, innerMain - occupiedMain);
      let effectiveGap = layout.gap;
      let mainOffset = 0;

      switch (layout.mainAxisAlignment) {
        case 'center':
          mainOffset = freeMain / 2;
          break;
        case 'end':
          mainOffset = freeMain;
          break;
        case 'space-between':
          if (children.length > 1) {
            effectiveGap += freeMain / (children.length - 1);
          }
          break;
        case 'start':
          break;
      }

      let cursor =
        (horizontal ? layout.paddingLeft : layout.paddingTop) + mainOffset;
      const crossStart = horizontal ? layout.paddingTop : layout.paddingLeft;

      for (const child of children) {
        const remainingCross = innerCross - crossSize(document, child, layout.direction);
        const crossOffset =
          layout.crossAxisAlignment === 'center'
            ? remainingCross / 2
            : layout.crossAxisAlignment === 'end'
              ? remainingCross
              : 0;

        if (horizontal) {
          child.x = cursor;
          child.y = crossStart + crossOffset;
        } else {
          child.x = crossStart + crossOffset;
          child.y = cursor;
        }

        assertFiniteGeometry(child);
        cursor += mainSize(document, child, layout.direction) + effectiveGap;
      }
    }

    for (const childId of node.children) {
      assignNode(childId);
    }

    assigning.delete(nodeId);
    assigned.add(nodeId);
  };

  for (const page of Object.values(document.pages)) {
    for (const rootId of page.rootIds) {
      assignNode(rootId);
    }
  }
  for (const nodeId of Object.keys(document.nodes)) {
    assignNode(nodeId);
  }
}

export function layoutDocument(inputDocument: ProjectDocument): ProjectDocument {
  const document = structuredClone(inputDocument);
  measureDocument(document);
  assignDocument(document);
  return document;
}
