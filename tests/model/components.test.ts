import { describe, expect, it } from 'vitest';

import { detachInstance, resolveNode } from '../../src/model/components.js';
import { createDefaultDocument } from '../../src/model/factory.js';
import { validateInvariants } from '../../src/model/invariants.js';
import { applyCommand } from '../../src/model/reducer.js';
import { parseDocument } from '../../src/model/schema.js';
import type {
  ComponentNode,
  ImageNode,
  InstanceNode,
  ProjectDocument,
  ResolvedNode,
  SceneNode,
  TextNode,
  UpdateNodeCommand,
} from '../../src/model/types.js';

function commonNode(id: string, parentId: string | null) {
  return {
    id,
    name: id,
    parentId,
    children: [] as string[],
    x: 0,
    y: 0,
    width: 100,
    height: 40,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#111827',
    stroke: '',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
}

function componentFixture(): ProjectDocument {
  const document = createDefaultDocument('Component fixture');
  const master: ComponentNode = {
    ...commonNode('component-button', null),
    type: 'component',
    name: 'Button',
    children: ['master-label', 'master-image'],
    width: 160,
    height: 64,
    componentKey: 'button-primary',
    autoLayout: {
      direction: 'horizontal',
      paddingTop: 12,
      paddingRight: 16,
      paddingBottom: 12,
      paddingLeft: 16,
      gap: 8,
      mainAxisAlignment: 'start',
      crossAxisAlignment: 'center',
    },
    clipContent: true,
  };
  const label: TextNode = {
    ...commonNode('master-label', master.id),
    type: 'text',
    width: 80,
    height: 24,
    text: 'Master label',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'center',
  };
  const image: ImageNode = {
    ...commonNode('master-image', master.id),
    type: 'image',
    width: 24,
    height: 24,
    assetId: 'asset-original',
    fit: 'fit',
  };
  const instance: InstanceNode = {
    ...commonNode('instance-1', null),
    type: 'instance',
    name: 'Button instance',
    x: 240,
    y: 80,
    width: 180,
    height: 64,
    componentId: master.id,
    overrides: {
      'master-label': { text: 'Instance label', fill: '#0ea5e9' },
      'master-image': { visible: false, assetId: 'asset-override' },
    },
  };

  document.pages['page-product']!.rootIds = [master.id, instance.id];
  document.nodes = {
    [master.id]: master,
    [label.id]: label,
    [image.id]: image,
    [instance.id]: instance,
    'frame-complete': document.nodes['frame-complete']!,
  };
  document.assets = {
    'asset-original': {
      id: 'asset-original',
      mimeType: 'image/png',
      size: 10,
      relativePath: 'assets/original.png',
    },
    'asset-override': {
      id: 'asset-override',
      mimeType: 'image/png',
      size: 12,
      relativePath: 'assets/override.png',
    },
  };
  return document;
}

function updateNode(
  nodeId: string,
  patch: UpdateNodeCommand['patch'],
): UpdateNodeCommand {
  return { type: 'updateNode', nodeId, patch };
}

function findResolved(root: ResolvedNode, sourceId: string): ResolvedNode {
  if (root.sourceId === sourceId) {
    return root;
  }
  for (const child of root.children) {
    try {
      return findResolved(child, sourceId);
    } catch {
      // Continue searching siblings.
    }
  }
  throw new Error(`Resolved source ${sourceId} is missing`);
}

describe('component instances', () => {
  function expansionFixture(componentCount: number, branches: number): ProjectDocument {
    const document = createDefaultDocument('Bounded component expansion');
    const roots: string[] = [];
    for (let index = 0; index < componentCount; index += 1) {
      const componentId = `expansion-component-${index}`;
      const childIds = index + 1 < componentCount
        ? Array.from({ length: branches }, (_, branch) => `expansion-instance-${index}-${branch}`)
        : [];
      document.nodes[componentId] = {
        ...commonNode(componentId, null),
        type: 'component',
        children: childIds,
        componentKey: componentId,
        autoLayout: null,
      } satisfies ComponentNode;
      roots.push(componentId);
      for (const childId of childIds) {
        document.nodes[childId] = {
          ...commonNode(childId, componentId),
          type: 'instance',
          componentId: `expansion-component-${index + 1}`,
          overrides: {},
          rootOverrides: {},
        } satisfies InstanceNode;
      }
    }
    const root: InstanceNode = {
      ...commonNode('expansion-root', null),
      type: 'instance',
      componentId: 'expansion-component-0',
      overrides: {},
      rootOverrides: {},
    };
    document.nodes[root.id] = root;
    document.pages['page-product']!.rootIds = [...roots, root.id];
    return document;
  }

  it('rejects the 18-component two-child DAG with a saturated typed occurrence result', () => {
    const document = expansionFixture(18, 2);

    expect(() => parseDocument(document)).not.toThrow();
    expect(() => resolveNode(document, 'expansion-root')).toThrowError(
      expect.objectContaining({
        code: 'COMPONENT_LIMIT_EXCEEDED',
        limitKind: 'occurrences',
        maxOccurrences: 10_000,
        observedOccurrences: 10_001,
      }),
    );
  });

  it('rejects a deep component chain with a saturated typed depth result', () => {
    const document = expansionFixture(66, 1);

    expect(() => resolveNode(document, 'expansion-root')).toThrowError(
      expect.objectContaining({
        code: 'COMPONENT_LIMIT_EXCEEDED',
        limitKind: 'depth',
        maxDepth: 64,
        observedDepth: 65,
      }),
    );
  });

  it('inherits master root size and appearance unless explicitly overridden', () => {
    const document = componentFixture();
    const instance = document.nodes['instance-1'] as InstanceNode;
    instance.rootOverrides = {};
    const changed = applyCommand(document, updateNode('component-button', {
      width: 220,
      height: 88,
      fill: '#f8fafc',
      stroke: '#0f172a',
      strokeWidth: 3,
      opacity: 0.75,
      cornerRadius: 16,
    })).document;

    expect(resolveNode(changed, instance.id)).toMatchObject({
      id: instance.id,
      name: instance.name,
      parentId: instance.parentId,
      x: 240,
      y: 80,
      rotation: instance.rotation,
      width: 220,
      height: 88,
      fill: '#f8fafc',
      stroke: '#0f172a',
      strokeWidth: 3,
      opacity: 0.75,
      cornerRadius: 16,
    });

    (changed.nodes[instance.id] as InstanceNode).rootOverrides = {
      width: 190,
      fill: '#22c55e',
    };
    expect(resolveNode(changed, instance.id)).toMatchObject({
      width: 190,
      height: 88,
      fill: '#22c55e',
      stroke: '#0f172a',
    });
  });
  it('propagates master changes while keeping instance text and fill overrides', () => {
    const changed = applyCommand(
      componentFixture(),
      updateNode('master-label', { text: 'Changed master', width: 120 }),
    ).document;

    const resolved = resolveNode(changed, 'instance-1');

    expect(findResolved(resolved, 'master-label')).toMatchObject({
      text: 'Instance label',
      width: 120,
      fill: '#0ea5e9',
    });
    expect(changed.nodes['master-label']).toMatchObject({
      text: 'Changed master',
      width: 120,
      fill: '#111827',
    });
  });

  it('applies visible and asset overrides without mutating the master', () => {
    const document = componentFixture();

    const resolved = resolveNode(document, 'instance-1');

    expect(findResolved(resolved, 'master-image')).toMatchObject({
      visible: false,
      assetId: 'asset-override',
    });
    expect(document.nodes['master-image']).toMatchObject({
      visible: true,
      assetId: 'asset-original',
    });
  });

  it('rejects overrides that do not target a descendant of the component master', () => {
    const document = componentFixture();

    expect(() =>
      applyCommand(
        document,
        updateNode('instance-1', {
          overrides: { outside: { fill: '#ef4444' } },
        }),
      ),
    ).toThrow(/override.*outside|outside.*component/i);
  });

  it('rejects text and asset overrides on incompatible master node types', () => {
    const document = componentFixture();

    expect(() =>
      applyCommand(
        document,
        updateNode('instance-1', {
          overrides: { 'master-image': { text: 'Invalid' } },
        }),
      ),
    ).toThrow(/text.*image|override.*text/i);
    expect(() =>
      applyCommand(
        document,
        updateNode('instance-1', {
          overrides: { 'master-label': { assetId: 'asset-override' } },
        }),
      ),
    ).toThrow(/assetId.*text|override.*asset/i);
  });

  it('detaches an instance into a canonical ordinary frame tree with new descendant ids', () => {
    const document = componentFixture();

    const detached = detachInstance(document, 'instance-1');
    const detachedRoot = detached.nodes['instance-1'];

    expect(detachedRoot).toMatchObject({
      id: 'instance-1',
      type: 'frame',
      x: 240,
      y: 80,
      width: 180,
      height: 64,
      autoLayout: (document.nodes['component-button'] as ComponentNode).autoLayout,
    });
    expect(detachedRoot?.children).toHaveLength(2);
    expect(detachedRoot?.children).not.toContain('master-label');
    expect(detachedRoot?.children).not.toContain('master-image');

    const detachedChildren = detachedRoot?.children.map((id) => detached.nodes[id]) ?? [];
    expect(detachedChildren).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: 'Instance label',
          fill: '#0ea5e9',
          parentId: 'instance-1',
        }),
        expect.objectContaining({
          type: 'image',
          visible: false,
          assetId: 'asset-override',
          parentId: 'instance-1',
        }),
      ]),
    );
    expect(detached.revision).toBe(document.revision + 1);
    expect(document.nodes['instance-1']?.type).toBe('instance');
    expect(detached.nodes['component-button']?.type).toBe('component');
    expect(validateInvariants(detached)).toEqual([]);
    expect(parseDocument(detached)).toEqual(detached);
  });

  it('rejects recursive component resolution', () => {
    const document = componentFixture();
    const master = document.nodes['component-button'] as ComponentNode;
    const recursiveInstance: InstanceNode = {
      ...commonNode('recursive-instance', master.id),
      type: 'instance',
      componentId: master.id,
      overrides: {},
    };
    master.children = [recursiveInstance.id];
    document.nodes[recursiveInstance.id] = recursiveInstance;
    (document.nodes['instance-1'] as InstanceNode).overrides = {};

    expect(() => resolveNode(document, 'instance-1')).toThrow(/recursive|cycle/i);
  });

  it('atomically rejects creating a recursive instance inside its own component', () => {
    const document = componentFixture();
    const recursiveInstance: InstanceNode = {
      ...commonNode('recursive-instance', 'component-button'),
      type: 'instance',
      componentId: 'component-button',
      overrides: {},
    };

    expect(() =>
      applyCommand(document, {
        type: 'createNode',
        pageId: 'page-product',
        node: recursiveInstance,
      }),
    ).toThrow(/component.*cycle|recursive/i);
    expect(document.nodes['recursive-instance']).toBeUndefined();
    expect(document.nodes['component-button']?.children).not.toContain('recursive-instance');
  });

  it('resolves an ordinary node tree into detached values', () => {
    const document = componentFixture();

    const resolved = resolveNode(document, 'component-button');
    const resolvedLabel = resolved.children[0];
    if (resolvedLabel?.type !== 'text') {
      throw new Error('Expected the first resolved child to be text');
    }
    resolvedLabel.text = 'Local change';

    expect(resolved.sourceId).toBe('component-button');
    expect(resolved.children.map((child) => child.sourceId)).toEqual([
      'master-label',
      'master-image',
    ]);
    expect((document.nodes['master-label'] as TextNode).text).toBe('Master label');
  });
});
