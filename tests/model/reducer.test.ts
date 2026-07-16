import { describe, expect, it } from 'vitest';

import { createDefaultDocument } from '../../src/model/factory.js';
import { validateInvariants } from '../../src/model/invariants.js';
import { applyCommand } from '../../src/model/reducer.js';
import { projectDocumentSchema } from '../../src/model/schema.js';
import type {
  ComponentNode,
  CreateNodeCommand,
  FrameNode,
  ImageNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  TextNode,
  UpdateNodeCommand,
} from '../../src/model/types.js';

function rect(id: string, parentId: string | null = 'frame-product'): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId,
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
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
  };
}

function frame(id: string, parentId: string | null = 'frame-product'): FrameNode {
  return {
    ...rect(id, parentId),
    type: 'frame',
    autoLayout: null,
  };
}

function text(id: string, parentId: string | null = 'frame-product'): TextNode {
  return {
    ...rect(id, parentId),
    type: 'text',
    text: 'Label',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 400,
    lineHeight: 24,
    textAlign: 'left',
  };
}

function image(id: string, assetId: string): ImageNode {
  return {
    ...rect(id),
    type: 'image',
    assetId,
    fit: 'fill',
  };
}

function component(id: string): ComponentNode {
  return {
    ...frame(id),
    type: 'component',
    componentKey: `${id}-key`,
  };
}

function instance(id: string, componentId: string): InstanceNode {
  return {
    ...rect(id),
    type: 'instance',
    componentId,
    overrides: {},
  };
}

function createRect(id: string, parentId: string | null = 'frame-product'): CreateNodeCommand {
  return { type: 'createNode', pageId: 'page-product', node: rect(id, parentId) };
}

function updateNode(nodeId: string, patch: UpdateNodeCommand['patch']): UpdateNodeCommand {
  return { type: 'updateNode', nodeId, patch };
}

describe('applyCommand', () => {
  it('creates, renames, selects a flow start, and deletes pages through canonical commands', () => {
    const document = createDefaultDocument('Page commands');

    const created = applyCommand(document, {
      type: 'createPage',
      page: { id: 'page-new', name: '새 페이지', rootIds: [] },
    }).document;
    expect(created.pageOrder).toEqual(['page-product', 'page-complete', 'page-new']);

    const renamed = applyCommand(created, {
      type: 'updatePage',
      pageId: 'page-new',
      patch: { name: '결제 완료', flowStart: true },
    }).document;
    expect(renamed.pages['page-new']).toMatchObject({ name: '결제 완료', flowStart: true });
    expect(renamed.pages['page-product']?.flowStart).toBe(false);

    const deleted = applyCommand(renamed, { type: 'deletePage', pageId: 'page-new' }).document;
    expect(deleted.pages['page-new']).toBeUndefined();
    expect(deleted.pageOrder).not.toContain('page-new');
    expect(deleted.revision).toBe(3);
  });

  it('deletes page descendants and clears prototype links while preserving another page', () => {
    const document = createDefaultDocument('Page deletion');
    document.nodes['frame-product']!.prototypeInteraction = {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-complete',
    };

    const result = applyCommand(document, { type: 'deletePage', pageId: 'page-complete' });

    expect(result.document.nodes['frame-complete']).toBeUndefined();
    expect(result.document.nodes['frame-product']?.prototypeInteraction).toBeNull();
    expect(result.changedNodeIds).toEqual(expect.arrayContaining(['frame-complete', 'frame-product']));
  });

  it('never deletes the final page and rejects pages with preattached roots', () => {
    const document = createDefaultDocument('Last page');
    const onePage = applyCommand(document, { type: 'deletePage', pageId: 'page-complete' }).document;

    expect(() => applyCommand(onePage, { type: 'deletePage', pageId: 'page-product' }))
      .toThrow(/last page|마지막/i);
    expect(() => applyCommand(document, {
      type: 'createPage',
      page: { id: 'page-bad', name: 'Bad', rootIds: ['frame-product'] },
    })).toThrow(/empty|root/i);
  });

  it('reparents a node without changing its page and rejects non-container parents', () => {
    const document = createDefaultDocument('Reparent');
    const withNodes = applyCommand(document, {
      type: 'batch',
      operations: [
        createRect('root-rect', null),
        createRect('leaf-parent', null),
      ],
    }).document;

    const nested = applyCommand(withNodes, {
      type: 'reparentNode',
      nodeId: 'root-rect',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    }).document;
    expect(nested.nodes['root-rect']?.parentId).toBe('frame-product');
    expect(() => applyCommand(nested, {
      type: 'reparentNode',
      nodeId: 'root-rect',
      pageId: 'page-product',
      parentId: 'leaf-parent',
      index: 0,
    })).toThrow(/container|parent/i);

    expect(() => applyCommand(nested, {
      type: 'reparentNode',
      nodeId: 'root-rect',
      pageId: 'page-complete',
      parentId: null,
      index: 0,
    })).toThrow(/does not belong|page/i);
  });

  it('preserves the node world anchor when reparenting between translated containers', () => {
    const document = createDefaultDocument('World position');
    document.nodes['frame-product']!.x = 80;
    document.nodes['frame-product']!.y = 40;
    const withRoot = applyCommand(document, {
      type: 'createNode',
      pageId: 'page-product',
      node: { ...rect('world-rect', null), x: 100, y: 70 },
    }).document;

    const nested = applyCommand(withRoot, {
      type: 'reparentNode',
      nodeId: 'world-rect',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    }).document;

    expect(nested.nodes['world-rect']).toMatchObject({ x: 20, y: 30 });
  });

  it('uses the inverse rotated ancestor transform when reparenting', () => {
    const document = createDefaultDocument('Rotated world position');
    Object.assign(document.nodes['frame-product']!, {
      x: 80, y: 60, width: 200, height: 100, rotation: 90,
    });
    const withRoot = applyCommand(document, {
      type: 'createNode',
      pageId: 'page-product',
      node: { ...rect('rotated-world-rect', null), x: 220, y: 30 },
    }).document;

    const nested = applyCommand(withRoot, {
      type: 'reparentNode',
      nodeId: 'rotated-world-rect',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    }).document;
    expect(nested.nodes['rotated-world-rect']!.x).toBeCloseTo(20);
    expect(nested.nodes['rotated-world-rect']!.y).toBeCloseTo(10);

    const rooted = applyCommand(nested, {
      type: 'reparentNode',
      nodeId: 'rotated-world-rect',
      pageId: 'page-product',
      parentId: null,
      index: 1,
    }).document;
    expect(rooted.nodes['rotated-world-rect']!.x).toBeCloseTo(220);
    expect(rooted.nodes['rotated-world-rect']!.y).toBeCloseTo(30);
  });

  it('rejects createNode children under leaves at reducer, schema, and invariant boundaries', () => {
    const document = createDefaultDocument('Container boundary');
    const withLeaf = applyCommand(document, createRect('leaf-root', null)).document;

    expect(() => applyCommand(withLeaf, createRect('illegal-child', 'leaf-root')))
      .toThrow(/container|parent/i);

    const invalid = structuredClone(withLeaf);
    invalid.nodes['leaf-root']!.children = ['illegal-child'];
    invalid.nodes['illegal-child'] = rect('illegal-child', 'leaf-root');
    expect(validateInvariants(invalid)).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'INVALID_PARENT_TYPE', nodeId: 'illegal-child' }),
    ]));
    expect(projectDocumentSchema.safeParse(invalid).success).toBe(false);
  });

  it('keeps exactly one prototype flow start through update and deletion commands', () => {
    const document = createDefaultDocument('Flow start invariant');

    expect(() => applyCommand(document, {
      type: 'updatePage', pageId: 'page-product', patch: { flowStart: false },
    })).toThrow(/flow start|prototype/i);

    const deletedStart = applyCommand(document, {
      type: 'deletePage', pageId: 'page-product',
    }).document;
    expect(deletedStart.pages['page-complete']?.flowStart).toBe(true);
  });

  it('clears a page start node when it is deleted or moved below another root', () => {
    const document = createDefaultDocument('Start cleanup');
    document.pages['page-product']!.flowStartNodeId = 'frame-product';

    const nested = applyCommand(document, {
      type: 'reparentNode',
      nodeId: 'frame-product',
      pageId: 'page-product',
      parentId: null,
      index: 0,
    }).document;
    expect(nested.pages['page-product']?.flowStartNodeId).toBe('frame-product');

    const withRoot = applyCommand(nested, {
      type: 'createNode',
      pageId: 'page-product',
      node: frame('container-root', null),
    }).document;
    const reparented = applyCommand(withRoot, {
      type: 'reparentNode',
      nodeId: 'frame-product',
      pageId: 'page-product',
      parentId: 'container-root',
      index: 0,
    }).document;
    expect(reparented.pages['page-product']?.flowStartNodeId).toBeUndefined();

    reparented.pages['page-product']!.flowStartNodeId = 'container-root';
    const deleted = applyCommand(reparented, { type: 'deleteNode', nodeId: 'container-root' }).document;
    expect(deleted.pages['page-product']?.flowStartNodeId).toBeUndefined();
  });

  it('applies a batch as one revision and reports changed nodes', () => {
    const document = createDefaultDocument('Reducer fixture');

    const result = applyCommand(document, {
      type: 'batch',
      operations: [createRect('rect-1'), updateNode('rect-1', { x: 48 })],
    });

    expect(result.document.revision).toBe(document.revision + 1);
    expect(result.document.nodes['rect-1']?.x).toBe(48);
    expect(result.changedNodeIds).toEqual(['rect-1']);
  });

  it('does not mutate the input document', () => {
    const document = createDefaultDocument('Reducer fixture');

    const result = applyCommand(document, updateNode('frame-product', { x: 24 }));

    expect(result.document).not.toBe(document);
    expect(result.document.nodes['frame-product']).not.toBe(document.nodes['frame-product']);
    expect(document.nodes['frame-product']?.x).toBe(0);
  });

  it('rejects locked-node mutation', () => {
    const document = createDefaultDocument('Reducer fixture');
    document.nodes['frame-product']!.locked = true;

    expect(() => applyCommand(document, updateNode('frame-product', { x: 24 }))).toThrow(
      /locked/i,
    );
    expect(document.revision).toBe(0);
  });

  it('blocks descendant mutations through locked ancestors and both reparent boundaries', () => {
    const document = createDefaultDocument('Ancestor locks');
    const withTree = applyCommand(document, {
      type: 'batch',
      operations: [
        { type: 'createNode', pageId: 'page-product', node: frame('locked-parent') },
        { type: 'createNode', pageId: 'page-product', node: frame('nested-parent', 'locked-parent') },
        { type: 'createNode', pageId: 'page-product', node: rect('nested-child', 'nested-parent') },
        { type: 'updateNode', nodeId: 'locked-parent', patch: { locked: true } },
      ],
    }).document;

    expect(() => applyCommand(withTree, updateNode('nested-child', { x: 12 }))).toThrow(/locked/i);
    expect(() => applyCommand(withTree, {
      type: 'createNode',
      pageId: 'page-product',
      node: rect('new-child', 'nested-parent'),
    })).toThrow(/locked/i);
    expect(() => applyCommand(withTree, { type: 'deleteNode', nodeId: 'nested-child' })).toThrow(/locked/i);
    expect(() => applyCommand(withTree, {
      type: 'reparentNode',
      pageId: 'page-product',
      nodeId: 'frame-product',
      parentId: 'nested-parent',
      index: 0,
    })).toThrow(/locked/i);
  });

  it('allows only an exact self-unlock and evaluates batch locks against the working copy', () => {
    const document = createDefaultDocument('Working-copy locks');
    document.nodes['frame-product']!.locked = true;

    expect(() => applyCommand(document, updateNode('frame-product', { locked: true }))).toThrow(/locked/i);
    expect(applyCommand(document, updateNode('frame-product', { locked: false })).document)
      .toMatchObject({ nodes: { 'frame-product': expect.objectContaining({ locked: false }) } });
    expect(() => applyCommand(document, {
      type: 'batch',
      operations: [
        updateNode('frame-product', { x: 20 }),
        updateNode('frame-product', { locked: false }),
      ],
    })).toThrow(/locked/i);
    expect(applyCommand(document, {
      type: 'batch',
      operations: [
        updateNode('frame-product', { locked: false }),
        updateNode('frame-product', { x: 20 }),
      ],
    }).document.nodes['frame-product']).toMatchObject({ locked: false, x: 20 });
  });

  it('deletes descendants atomically and removes the parent reference', () => {
    const document = createDefaultDocument('Reducer fixture');
    const withTree = applyCommand(document, {
      type: 'batch',
      operations: [
        { type: 'createNode', pageId: 'page-product', node: frame('nested-frame') },
        createRect('nested-child', 'nested-frame'),
      ],
    }).document;

    const result = applyCommand(withTree, { type: 'deleteNode', nodeId: 'nested-frame' });

    expect(result.document.nodes['nested-frame']).toBeUndefined();
    expect(result.document.nodes['nested-child']).toBeUndefined();
    expect(result.document.nodes['frame-product']?.children).not.toContain('nested-frame');
    expect(result.changedNodeIds).toEqual(['nested-frame', 'nested-child']);
  });

  it('keeps page roots and parent children synchronized when moving a node', () => {
    const document = createDefaultDocument('Reducer fixture');
    const withRoot = applyCommand(document, createRect('rect-root', null)).document;

    const nested = applyCommand(withRoot, {
      type: 'reorderNode',
      nodeId: 'rect-root',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    }).document;

    expect(nested.pages['page-product']?.rootIds).not.toContain('rect-root');
    expect(nested.nodes['frame-product']?.children[0]).toBe('rect-root');
    expect(nested.nodes['rect-root']?.parentId).toBe('frame-product');

    const rootedAgain = applyCommand(nested, {
      type: 'reorderNode',
      nodeId: 'rect-root',
      pageId: 'page-product',
      parentId: null,
      index: 0,
    }).document;

    expect(rootedAgain.pages['page-product']?.rootIds[0]).toBe('rect-root');
    expect(rootedAgain.nodes['frame-product']?.children).not.toContain('rect-root');
    expect(rootedAgain.nodes['rect-root']?.parentId).toBeNull();
  });

  it('leaves the original unchanged when a batch operation fails', () => {
    const document: ProjectDocument = createDefaultDocument('Reducer fixture');

    expect(() =>
      applyCommand(document, {
        type: 'batch',
        operations: [createRect('rect-1'), updateNode('missing', { x: 20 })],
      }),
    ).toThrow(/missing/i);

    expect(document.nodes['rect-1']).toBeUndefined();
    expect(document.nodes['frame-product']?.children).toEqual([]);
    expect(document.revision).toBe(0);
  });

  it('atomically rejects a command that violates the canonical node schema', () => {
    const withText = applyCommand(createDefaultDocument('Reducer fixture'), {
      type: 'createNode',
      pageId: 'page-product',
      node: text('text-1'),
    }).document;

    expect(() => applyCommand(withText, updateNode('text-1', { fontSize: -1 }))).toThrow(
      /fontSize|greater than 0/i,
    );
    expect(withText.nodes['text-1']).toMatchObject({ fontSize: 16 });
    expect(withText.revision).toBe(1);
  });

  it('atomically rejects a command that grows a page beyond 500 nodes', () => {
    const document = createDefaultDocument('Reducer fixture');
    const atLimit = applyCommand(document, {
      type: 'batch',
      operations: Array.from({ length: 499 }, (_, index) => createRect(`rect-${index}`)),
    }).document;

    expect(() => applyCommand(atLimit, createRect('rect-over-limit'))).toThrow(/500 nodes/i);
    expect(atLimit.nodes['rect-over-limit']).toBeUndefined();
    expect(atLimit.nodes['frame-product']?.children).toHaveLength(499);
    expect(atLimit.revision).toBe(1);
  });

  it('atomically rejects creation of an image with a missing asset', () => {
    const document = createDefaultDocument('Reducer fixture');

    expect(() =>
      applyCommand(document, {
        type: 'createNode',
        pageId: 'page-product',
        node: image('image-1', 'asset-missing'),
      }),
    ).toThrow(/asset.*does not exist/i);
    expect(document.nodes['image-1']).toBeUndefined();
    expect(document.revision).toBe(0);
  });

  it('atomically rejects an instance override with a missing asset', () => {
    const withInstance = applyCommand(createDefaultDocument('Reducer fixture'), {
      type: 'batch',
      operations: [
        { type: 'createNode', pageId: 'page-product', node: component('component-1') },
        { type: 'createNode', pageId: 'page-product', node: instance('instance-1', 'component-1') },
      ],
    }).document;

    expect(() =>
      applyCommand(
        withInstance,
        updateNode('instance-1', {
          overrides: { 'master-image': { assetId: 'asset-missing' } },
        }),
      ),
    ).toThrow(/asset.*does not exist/i);
    expect((withInstance.nodes['instance-1'] as InstanceNode).overrides).toEqual({});
    expect(withInstance.revision).toBe(1);
  });

  it('normalizes a newly API-created instance to explicit empty root overrides', () => {
    const result = applyCommand(createDefaultDocument('Reducer fixture'), {
      type: 'batch',
      operations: [
        { type: 'createNode', pageId: 'page-product', node: component('component-new') },
        { type: 'createNode', pageId: 'page-product', node: instance('instance-new', 'component-new') },
      ],
    }).document;

    expect(result.nodes['instance-new']).toMatchObject({ rootOverrides: {} });
  });

  it('rejects wrong-variant fields on a created node instead of preserving them', () => {
    const document = createDefaultDocument('Reducer fixture');
    const malformedRect = {
      ...rect('rect-with-text'),
      text: 'not valid on a rect',
    } as never;

    expect(() =>
      applyCommand(document, {
        type: 'createNode',
        pageId: 'page-product',
        node: malformedRect,
      }),
    ).toThrow(/unrecognized key|text/i);
    expect(document.nodes['rect-with-text']).toBeUndefined();
    expect(document.revision).toBe(0);
  });

  it('rejects unknown command types instead of incrementing revision', () => {
    const document = createDefaultDocument('Reducer fixture');

    expect(() => applyCommand(document, { type: 'futureCommand' } as never)).toThrow(
      /unsupported command type|invalid command/i,
    );
    expect(document.revision).toBe(0);
  });

  it('atomically rejects unknown fields nested in Auto layout', () => {
    const document = createDefaultDocument('Reducer fixture');
    const malformedLayout = {
      direction: 'horizontal',
      paddingTop: 0,
      paddingRight: 0,
      paddingBottom: 0,
      paddingLeft: 0,
      gap: 8,
      mainAxisAlignment: 'start',
      crossAxisAlignment: 'start',
      unknownLayoutField: true,
    } as never;

    expect(() =>
      applyCommand(document, updateNode('frame-product', { autoLayout: malformedLayout })),
    ).toThrow(/unrecognized key|unknownLayoutField/i);
    expect((document.nodes['frame-product'] as FrameNode).autoLayout).toBeNull();
    expect(document.revision).toBe(0);
  });

  it.each([
    {
      label: 'navigate',
      interaction: {
        trigger: 'click',
        action: 'navigate',
        destinationPageId: 'page-complete',
        unknownInteractionField: true,
      },
    },
    {
      label: 'back',
      interaction: {
        trigger: 'click',
        action: 'back',
        unknownInteractionField: true,
      },
    },
  ] as const)('atomically rejects unknown fields in $label prototype interactions', ({ interaction }) => {
    const document = createDefaultDocument('Reducer fixture');

    expect(() =>
      applyCommand(
        document,
        updateNode('frame-product', { prototypeInteraction: interaction as never }),
      ),
    ).toThrow(/unrecognized key|unknownInteractionField/i);
    expect(document.nodes['frame-product']?.prototypeInteraction).toBeUndefined();
    expect(document.revision).toBe(0);
  });

  it('atomically rejects unknown fields in instance override entries', () => {
    const withInstance = applyCommand(createDefaultDocument('Reducer fixture'), {
      type: 'batch',
      operations: [
        { type: 'createNode', pageId: 'page-product', node: component('component-1') },
        { type: 'createNode', pageId: 'page-product', node: instance('instance-1', 'component-1') },
      ],
    }).document;

    expect(() =>
      applyCommand(
        withInstance,
        updateNode('instance-1', {
          overrides: {
            'master-label': {
              fill: '#ff0000',
              unknownOverrideField: true,
            } as never,
          },
        }),
      ),
    ).toThrow(/unrecognized key|unknownOverrideField/i);
    expect((withInstance.nodes['instance-1'] as InstanceNode).overrides).toEqual({});
    expect(withInstance.revision).toBe(1);
  });

  it.each([
    { id: 'not-a-hash', mimeType: 'image/png', size: 8, relativePath: 'assets/not-a-hash.png' },
    { id: 'a'.repeat(64), mimeType: 'image/png', size: 8, relativePath: `assets/${'a'.repeat(64)}.jpg` },
    { id: 'a'.repeat(64), mimeType: 'image/png', size: 11 * 1024 * 1024, relativePath: `assets/${'a'.repeat(64)}.png` },
  ] as const)('rejects non-canonical registered asset metadata', (asset) => {
    const document = createDefaultDocument('Asset metadata');

    expect(() => applyCommand(document, { type: 'registerAsset', asset })).toThrow(/asset metadata/i);
    expect(document.assets).toEqual({});
    expect(document.revision).toBe(0);
  });
});
