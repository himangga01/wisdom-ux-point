import type { ProjectDocument, SceneNode } from './types.js';

export type InvariantCode =
  | 'PAGE_ORDER_DUPLICATE'
  | 'PAGE_MISSING'
  | 'PAGE_NOT_ORDERED'
  | 'NODE_MISSING'
  | 'DUPLICATE_CHILD'
  | 'PARENT_CHILD_MISMATCH'
  | 'TREE_CYCLE'
  | 'NODE_MULTIPLE_PAGES'
  | 'ORPHAN_NODE'
  | 'INVALID_GEOMETRY'
  | 'INVALID_PARENT_TYPE'
  | 'INVALID_FLOW_START'
  | 'INVALID_COMPONENT_REFERENCE'
  | 'INVALID_COMPONENT_OVERRIDE'
  | 'INVALID_PROTOTYPE_DESTINATION'
  | 'RECORD_ID_MISMATCH'
  | 'DUPLICATE_ROOT'
  | 'INVALID_ASSET_REFERENCE';

export interface InvariantIssue {
  code: InvariantCode;
  message: string;
  nodeId?: string;
  pageId?: string;
  assetId?: string;
}

function geometryIsValid(node: SceneNode): boolean {
  return (
    Number.isFinite(node.x) &&
    Number.isFinite(node.y) &&
    Number.isFinite(node.width) &&
    Number.isFinite(node.height) &&
    Number.isFinite(node.rotation) &&
    Number.isFinite(node.opacity) &&
    Number.isFinite(node.strokeWidth) &&
    Number.isFinite(node.cornerRadius) &&
    node.width >= 0 &&
    node.height >= 0 &&
    node.opacity >= 0 &&
    node.opacity <= 1 &&
    node.strokeWidth >= 0 &&
    node.cornerRadius >= 0
  );
}

export function validateInvariants(document: ProjectDocument): InvariantIssue[] {
  const issues: InvariantIssue[] = [];
  const orderedPages = new Set<string>();
  const flowStarts = Object.values(document.pages).filter((page) => page.flowStart === true);
  if (flowStarts.length !== 1) {
    issues.push({
      code: 'INVALID_FLOW_START',
      message: `Document must contain exactly one prototype flow start; found ${flowStarts.length}`,
    });
  }

  for (const [pageKey, page] of Object.entries(document.pages)) {
    if (page.id !== pageKey) {
      issues.push({
        code: 'RECORD_ID_MISMATCH',
        message: `Page record key ${pageKey} does not match embedded id ${page.id}`,
        pageId: pageKey,
      });
    }

    const rootIds = new Set<string>();
    for (const rootId of page.rootIds) {
      if (rootIds.has(rootId)) {
        issues.push({
          code: 'DUPLICATE_ROOT',
          message: `Page ${pageKey} lists root ${rootId} more than once`,
          pageId: pageKey,
          nodeId: rootId,
        });
      }
      rootIds.add(rootId);
    }
    if (page.flowStartNodeId !== undefined) {
      const startNode = document.nodes[page.flowStartNodeId];
      if (
        !rootIds.has(page.flowStartNodeId) ||
        (startNode?.type !== 'frame' && startNode?.type !== 'component' && startNode?.type !== 'instance')
      ) {
        issues.push({
          code: 'INVALID_FLOW_START',
          message: `Page ${pageKey} start node must be a root frame, component, or instance`,
          pageId: pageKey,
          nodeId: page.flowStartNodeId,
        });
      }
    }
  }

  for (const [nodeKey, node] of Object.entries(document.nodes)) {
    if (node.id !== nodeKey) {
      issues.push({
        code: 'RECORD_ID_MISMATCH',
        message: `Node record key ${nodeKey} does not match embedded id ${node.id}`,
        nodeId: nodeKey,
      });
    }
  }

  for (const [assetKey, asset] of Object.entries(document.assets)) {
    if (asset.id !== assetKey) {
      issues.push({
        code: 'RECORD_ID_MISMATCH',
        message: `Asset record key ${assetKey} does not match embedded id ${asset.id}`,
        assetId: assetKey,
      });
    }
  }

  for (const pageId of document.pageOrder) {
    if (orderedPages.has(pageId)) {
      issues.push({
        code: 'PAGE_ORDER_DUPLICATE',
        message: `Page ${pageId} appears more than once in pageOrder`,
        pageId,
      });
      continue;
    }

    orderedPages.add(pageId);
    if (document.pages[pageId] === undefined) {
      issues.push({ code: 'PAGE_MISSING', message: `Page ${pageId} does not exist`, pageId });
    }
  }

  for (const pageId of Object.keys(document.pages)) {
    if (!orderedPages.has(pageId)) {
      issues.push({
        code: 'PAGE_NOT_ORDERED',
        message: `Page ${pageId} is missing from pageOrder`,
        pageId,
      });
    }
  }

  for (const node of Object.values(document.nodes)) {
    if (!geometryIsValid(node)) {
      issues.push({
        code: 'INVALID_GEOMETRY',
        message: `Node ${node.id} has invalid geometry`,
        nodeId: node.id,
      });
    }

    const childIds = new Set<string>();
    for (const childId of node.children) {
      if (node.type !== 'frame' && node.type !== 'component') {
        issues.push({
          code: 'INVALID_PARENT_TYPE',
          message: `Node ${node.id} is not a container for child ${childId}`,
          nodeId: childId,
        });
      }
      if (childIds.has(childId)) {
        issues.push({
          code: 'DUPLICATE_CHILD',
          message: `Node ${node.id} lists child ${childId} more than once`,
          nodeId: childId,
        });
        continue;
      }
      childIds.add(childId);

      const child = document.nodes[childId];
      if (child === undefined) {
        issues.push({
          code: 'NODE_MISSING',
          message: `Child ${childId} of node ${node.id} does not exist`,
          nodeId: childId,
        });
      } else if (child.parentId !== node.id) {
        issues.push({
          code: 'PARENT_CHILD_MISMATCH',
          message: `Child ${childId} does not point back to parent ${node.id}`,
          nodeId: childId,
        });
      }
    }

    if (node.parentId !== null) {
      const parent = document.nodes[node.parentId];
      if (parent === undefined) {
        issues.push({
          code: 'NODE_MISSING',
          message: `Parent ${node.parentId} of node ${node.id} does not exist`,
          nodeId: node.id,
        });
      } else if (!parent.children.includes(node.id)) {
        issues.push({
          code: 'PARENT_CHILD_MISMATCH',
          message: `Parent ${node.parentId} does not list child ${node.id}`,
          nodeId: node.id,
        });
      }
    }

    if (node.type === 'instance') {
      const component = document.nodes[node.componentId];
      if (component?.type !== 'component') {
        issues.push({
          code: 'INVALID_COMPONENT_REFERENCE',
          message: `Instance ${node.id} references a missing component`,
          nodeId: node.id,
        });
      } else {
        const descendants = new Map<string, SceneNode>();
        const pending = [...component.children];
        while (pending.length > 0) {
          const descendantId = pending.pop();
          if (descendantId === undefined || descendants.has(descendantId)) {
            continue;
          }
          const descendant = document.nodes[descendantId];
          if (descendant !== undefined) {
            descendants.set(descendantId, descendant);
            pending.push(...descendant.children);
          }
        }

        for (const [targetId, override] of Object.entries(node.overrides)) {
          const target = descendants.get(targetId);
          if (target === undefined) {
            issues.push({
              code: 'INVALID_COMPONENT_OVERRIDE',
              message: `Override target ${targetId} is outside component ${component.id}`,
              nodeId: node.id,
            });
            continue;
          }
          if (override.text !== undefined && target.type !== 'text') {
            issues.push({
              code: 'INVALID_COMPONENT_OVERRIDE',
              message: `Text override cannot target ${target.type} node ${target.id}`,
              nodeId: node.id,
            });
          }
          if (
            override.assetId !== undefined &&
            target.type !== 'image' &&
            target.type !== 'svg'
          ) {
            issues.push({
              code: 'INVALID_COMPONENT_OVERRIDE',
              message: `assetId override cannot target ${target.type} node ${target.id}`,
              nodeId: node.id,
            });
          }
        }
      }

      for (const override of Object.values(node.overrides)) {
        if (override.assetId !== undefined && document.assets[override.assetId] === undefined) {
          issues.push({
            code: 'INVALID_ASSET_REFERENCE',
            message: `Instance ${node.id} references missing asset ${override.assetId}`,
            nodeId: node.id,
            assetId: override.assetId,
          });
        }
      }
    }

    if (
      (node.type === 'image' || node.type === 'svg') &&
      document.assets[node.assetId] === undefined
    ) {
      issues.push({
        code: 'INVALID_ASSET_REFERENCE',
        message: `Node ${node.id} references missing asset ${node.assetId}`,
        nodeId: node.id,
        assetId: node.assetId,
      });
    }

    const interaction = node.prototypeInteraction;
    if (
      interaction?.action === 'navigate' &&
      document.pages[interaction.destinationPageId] === undefined
    ) {
      issues.push({
        code: 'INVALID_PROTOTYPE_DESTINATION',
        message: `Node ${node.id} references a missing destination page`,
        nodeId: node.id,
        pageId: interaction.destinationPageId,
      });
    }
  }

  const componentVisitState = new Map<string, 'visiting' | 'visited'>();
  const componentStack: string[] = [];
  const reportedComponentCycles = new Set<string>();
  const visitComponent = (componentId: string): void => {
    const state = componentVisitState.get(componentId);
    if (state === 'visiting') {
      if (!reportedComponentCycles.has(componentId)) {
        const cycleStart = componentStack.indexOf(componentId);
        const cycle = [...componentStack.slice(Math.max(0, cycleStart)), componentId];
        issues.push({
          code: 'INVALID_COMPONENT_REFERENCE',
          message: `Component reference cycle detected: ${cycle.join(' -> ')}`,
          nodeId: componentId,
        });
        reportedComponentCycles.add(componentId);
      }
      return;
    }
    if (state === 'visited') {
      return;
    }

    const component = document.nodes[componentId];
    if (component?.type !== 'component') {
      return;
    }

    componentVisitState.set(componentId, 'visiting');
    componentStack.push(componentId);
    const pending = [...component.children];
    const visitedDescendants = new Set<string>();
    const dependencies = new Set<string>();
    while (pending.length > 0) {
      const descendantId = pending.pop();
      if (descendantId === undefined || visitedDescendants.has(descendantId)) {
        continue;
      }
      visitedDescendants.add(descendantId);
      const descendant = document.nodes[descendantId];
      if (descendant !== undefined) {
        if (descendant.type === 'instance') {
          dependencies.add(descendant.componentId);
        }
        pending.push(...descendant.children);
      }
    }

    for (const dependencyId of dependencies) {
      visitComponent(dependencyId);
    }
    componentStack.pop();
    componentVisitState.set(componentId, 'visited');
  };

  for (const node of Object.values(document.nodes)) {
    if (node.type === 'component') {
      visitComponent(node.id);
    }
  }

  const visitState = new Map<string, 'visiting' | 'visited'>();
  const visitParentChain = (nodeId: string): void => {
    const state = visitState.get(nodeId);
    if (state === 'visiting') {
      issues.push({
        code: 'TREE_CYCLE',
        message: `Node ${nodeId} participates in a parent-child cycle`,
        nodeId,
      });
      return;
    }
    if (state === 'visited') {
      return;
    }

    visitState.set(nodeId, 'visiting');
    const parentId = document.nodes[nodeId]?.parentId;
    if (parentId !== null && parentId !== undefined && document.nodes[parentId] !== undefined) {
      visitParentChain(parentId);
    }
    visitState.set(nodeId, 'visited');
  };

  for (const nodeId of Object.keys(document.nodes)) {
    visitParentChain(nodeId);
  }

  const pageByNode = new Map<string, string>();
  for (const page of Object.values(document.pages)) {
    const pending = [...page.rootIds];
    const visitedOnPage = new Set<string>();

    for (const rootId of page.rootIds) {
      const root = document.nodes[rootId];
      if (root === undefined) {
        issues.push({
          code: 'NODE_MISSING',
          message: `Root ${rootId} of page ${page.id} does not exist`,
          nodeId: rootId,
          pageId: page.id,
        });
      } else if (root.parentId !== null) {
        issues.push({
          code: 'PARENT_CHILD_MISMATCH',
          message: `Root ${rootId} of page ${page.id} has a parent`,
          nodeId: rootId,
          pageId: page.id,
        });
      }
    }

    while (pending.length > 0) {
      const nodeId = pending.pop();
      if (nodeId === undefined || visitedOnPage.has(nodeId)) {
        continue;
      }
      visitedOnPage.add(nodeId);

      const ownerPageId = pageByNode.get(nodeId);
      if (ownerPageId !== undefined && ownerPageId !== page.id) {
        issues.push({
          code: 'NODE_MULTIPLE_PAGES',
          message: `Node ${nodeId} belongs to pages ${ownerPageId} and ${page.id}`,
          nodeId,
          pageId: page.id,
        });
      } else {
        pageByNode.set(nodeId, page.id);
      }

      const node = document.nodes[nodeId];
      if (node !== undefined) {
        pending.push(...node.children);
      }
    }
  }

  for (const nodeId of Object.keys(document.nodes)) {
    if (!pageByNode.has(nodeId)) {
      issues.push({
        code: 'ORPHAN_NODE',
        message: `Node ${nodeId} is not reachable from a page`,
        nodeId,
      });
    }
  }

  return issues;
}
