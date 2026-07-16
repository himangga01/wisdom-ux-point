import { describe, expect, it } from 'vitest';

import { createDefaultDocument } from '../../src/model/factory.js';
import { validateInvariants } from '../../src/model/invariants.js';
import { parseDocument } from '../../src/model/schema.js';
import type {
  BaseNode,
  ComponentNode,
  FrameNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
} from '../../src/model/types.js';

function baseNode(id: string, parentId: string | null): BaseNode {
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

function fixtureWithNestedFrames(): ProjectDocument {
  const parent: FrameNode = {
    ...baseNode('parent', null),
    type: 'frame',
    children: ['child'],
    autoLayout: null,
  };
  const child: FrameNode = {
    ...baseNode('child', 'parent'),
    type: 'frame',
    autoLayout: null,
  };

  return {
    schemaVersion: 1,
    id: 'document-cycle-fixture',
    name: 'Cycle fixture',
    revision: 0,
    pageOrder: ['page-1'],
    pages: {
      'page-1': { id: 'page-1', name: 'Page 1', rootIds: ['parent'], flowStart: true },
    },
    nodes: { parent, child },
    assets: {},
  };
}

describe('document factory', () => {
  it('validates an acyclic 9,999-node component dependency chain without stack recursion', () => {
    const componentCount = 5_000;
    const document: ProjectDocument = {
      schemaVersion: 1,
      id: 'document-large-component-chain',
      name: 'Large component chain',
      revision: 0,
      pageOrder: [],
      pages: {},
      nodes: {},
      assets: {},
    };
    for (let index = 0; index < componentCount; index += 1) {
      const componentId = `component-${index}`;
      const instanceId = `dependency-${index}`;
      const hasDependency = index + 1 < componentCount;
      const component: ComponentNode = {
        ...baseNode(componentId, null),
        type: 'component',
        children: hasDependency ? [instanceId] : [],
        componentKey: componentId,
        autoLayout: null,
      };
      document.nodes[componentId] = component;
      if (hasDependency) {
        const instance: InstanceNode = {
          ...baseNode(instanceId, componentId),
          type: 'instance',
          componentId: `component-${index + 1}`,
          overrides: {},
          rootOverrides: {},
        };
        document.nodes[instanceId] = instance;
      }
      const pageId = `page-${index}`;
      document.pageOrder.push(pageId);
      document.pages[pageId] = {
        id: pageId,
        name: pageId,
        rootIds: [componentId],
        ...(index === 0 ? { flowStart: true } : {}),
      };
    }

    expect(Object.keys(document.nodes)).toHaveLength(9_999);
    expect(new TextEncoder().encode(JSON.stringify(document)).byteLength)
      .toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(() => parseDocument(document)).not.toThrow();
    expect(validateInvariants(document)).toEqual([]);
  });

  it('creates a valid two-page document with stable root order', () => {
    const document = createDefaultDocument('상품 화면');

    expect(Object.keys(document.pages)).toHaveLength(2);
    expect(document.pageOrder).toEqual(['page-product', 'page-complete']);
    expect(document.pages['page-product']?.rootIds).toEqual(['frame-product']);
    expect(document.pages['page-complete']?.rootIds).toEqual(['frame-complete']);
    expect(validateInvariants(document)).toEqual([]);
    expect(document.revision).toBe(0);
  });
});

describe('document schema', () => {
  it('accepts a validated page start node while preserving schema version 1', () => {
    const document = createDefaultDocument('Start node');
    document.pages['page-product']!.flowStartNodeId = 'frame-product';

    expect(parseDocument(document).pages['page-product']).toMatchObject({
      flowStart: true,
      flowStartNodeId: 'frame-product',
    });
  });

  it('normalizes legacy instance root differences into explicit overrides', () => {
    const document = createDefaultDocument('Legacy instance');
    const master = document.nodes['frame-product']!;
    if (master.type !== 'frame') throw new Error('Expected frame fixture');
    const component = {
      ...structuredClone(master),
      id: 'component-legacy',
      type: 'component' as const,
      children: [],
      componentKey: 'legacy',
      autoLayout: null,
    };
    const {
      autoLayout: _autoLayout,
      clipContent: _clipContent,
      ...instanceBase
    } = structuredClone(master);
    const instance = {
      ...instanceBase,
      id: 'instance-legacy',
      type: 'instance' as const,
      children: [],
      width: component.width + 20,
      fill: '#ff0000',
      componentId: component.id,
      overrides: {},
    };
    document.pages['page-product']!.rootIds = [component.id, instance.id];
    document.nodes = {
      [component.id]: component,
      [instance.id]: instance,
      'frame-complete': document.nodes['frame-complete']!,
    };

    const parsed = parseDocument(document);

    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.nodes['instance-legacy']).toMatchObject({
      rootOverrides: { width: component.width + 20, fill: '#ff0000' },
    });
  });
  it('parses schema version 1 documents', () => {
    const document = createDefaultDocument('상품 화면');

    expect(parseDocument(document)).toEqual(document);
  });

  it('rejects unsupported schema versions', () => {
    const document = { ...createDefaultDocument('상품 화면'), schemaVersion: 2 };

    expect(() => parseDocument(document)).toThrow(/schema version 1/i);
  });

  it.each(['\uD800', '\uDC00'])(
    'rejects an isolated UTF-16 surrogate in a canonical identifier',
    (invalidId) => {
      const document = createDefaultDocument('Unicode identifiers');
      document.nodes[invalidId] = baseNode(invalidId, null) as RectNode;
      document.pages['page-product']!.rootIds.push(invalidId);

      expect(() => parseDocument(document)).toThrow(/well-formed Unicode/i);
    },
  );

  it('accepts a valid surrogate pair in a canonical identifier', () => {
    const document = createDefaultDocument('Unicode identifiers');
    const emojiId = 'emoji-😀';
    document.nodes[emojiId] = baseNode(emojiId, null) as RectNode;
    document.pages['page-product']!.rootIds.push(emojiId);

    expect(parseDocument(document).nodes[emojiId]).toMatchObject({ id: emojiId });
  });

  it('rejects more than 500 nodes on one page', () => {
    const document = createDefaultDocument('상품 화면');
    const page = document.pages['page-product'];
    expect(page).toBeDefined();

    const nodes = Array.from({ length: 501 }, (_, index) => {
      const id = `rect-${index}`;
      return [id, baseNode(id, null) as RectNode] as const;
    });

    document.nodes = Object.fromEntries(nodes);
    page!.rootIds = nodes.map(([id]) => id);
    document.pages['page-complete']!.rootIds = [];

    expect(() => parseDocument(document)).toThrow(/500 nodes/i);
  });

  it('requires asset references for image nodes', () => {
    const document = createDefaultDocument('상품 화면');
    document.nodes['broken-image'] = {
      ...baseNode('broken-image', null),
      type: 'image',
    } as never;
    document.pages['page-product']!.rootIds.push('broken-image');

    expect(() => parseDocument(document)).toThrow(/asset/i);
  });

  it('rejects a node record key that differs from the embedded id', () => {
    const document = createDefaultDocument('상품 화면');
    document.nodes['frame-alias'] = document.nodes['frame-product']!;
    delete document.nodes['frame-product'];
    document.pages['page-product']!.rootIds = ['frame-alias'];

    expect(() => parseDocument(document)).toThrow(/record key.*embedded id/i);
  });

  it('rejects a page record key that differs from the embedded id', () => {
    const document = createDefaultDocument('상품 화면');
    document.pages['page-product']!.id = 'page-alias';

    expect(() => parseDocument(document)).toThrow(/record key.*embedded id/i);
  });

  it('rejects an asset record key that differs from the embedded id', () => {
    const document = createDefaultDocument('상품 화면');
    document.assets['asset-key'] = {
      id: 'asset-embedded',
      mimeType: 'image/png',
      size: 8,
      relativePath: 'assets/asset-embedded.png',
    };

    expect(() => parseDocument(document)).toThrow(/record key.*embedded id/i);
  });

  it.each(['image', 'svg'] as const)(
    'rejects a %s node whose asset does not exist',
    (nodeType) => {
      const document = createDefaultDocument('상품 화면');
      const nodeId = `${nodeType}-missing-asset`;
      document.nodes[nodeId] =
        nodeType === 'image'
          ? {
              ...baseNode(nodeId, null),
              type: 'image',
              assetId: 'asset-missing',
              fit: 'fill',
            }
          : {
              ...baseNode(nodeId, null),
              type: 'svg',
              assetId: 'asset-missing',
            };
      document.pages['page-product']!.rootIds.push(nodeId);

      expect(() => parseDocument(document)).toThrow(/asset.*does not exist/i);
    },
  );

  it('rejects an instance override whose asset does not exist', () => {
    const document = createDefaultDocument('상품 화면');
    document.nodes['component-1'] = {
      ...baseNode('component-1', null),
      type: 'component',
      componentKey: 'component-key-1',
      autoLayout: null,
    };
    document.nodes['instance-1'] = {
      ...baseNode('instance-1', null),
      type: 'instance',
      componentId: 'component-1',
      overrides: {
        'master-image': { assetId: 'asset-missing' },
      },
    };
    document.pages['page-product']!.rootIds.push('component-1', 'instance-1');

    expect(() => parseDocument(document)).toThrow(/asset.*does not exist/i);
  });

  it('rejects wrong-variant fields instead of silently stripping them', () => {
    const document = createDefaultDocument('상품 화면');
    document.nodes['rect-with-text'] = {
      ...baseNode('rect-with-text', null),
      text: 'not valid on a rect',
    } as never;
    document.pages['page-product']!.rootIds.push('rect-with-text');

    expect(() => parseDocument(document)).toThrow(/unrecognized key|text/i);
  });

  it('rejects unknown document fields instead of silently stripping them', () => {
    const document = {
      ...createDefaultDocument('상품 화면'),
      unknownDocumentField: true,
    };

    expect(() => parseDocument(document)).toThrow(/unrecognized key|unknownDocumentField/i);
  });

  it('rejects unknown page fields instead of silently stripping them', () => {
    const document = createDefaultDocument('상품 화면');
    Object.assign(document.pages['page-product']!, { unknownPageField: true });

    expect(() => parseDocument(document)).toThrow(/unrecognized key|unknownPageField/i);
  });

  it('rejects unknown asset metadata fields instead of silently stripping them', () => {
    const document = createDefaultDocument('상품 화면');
    document.assets['asset-1'] = {
      id: 'asset-1',
      mimeType: 'image/png',
      size: 8,
      relativePath: 'assets/asset-1.png',
    };
    Object.assign(document.assets['asset-1']!, { unknownAssetField: true });

    expect(() => parseDocument(document)).toThrow(/unrecognized key|unknownAssetField/i);
  });
});

describe('document invariants', () => {
  it('rejects a parent-child cycle', () => {
    const document = fixtureWithNestedFrames();
    document.nodes.parent!.parentId = 'child';

    expect(validateInvariants(document)).toContainEqual(
      expect.objectContaining({ code: 'TREE_CYCLE' }),
    );
  });

  it('rejects parent and children references that disagree', () => {
    const document = fixtureWithNestedFrames();
    document.nodes.child!.parentId = null;

    expect(validateInvariants(document)).toContainEqual(
      expect.objectContaining({ code: 'PARENT_CHILD_MISMATCH', nodeId: 'child' }),
    );
  });

  it('reports record keys that differ from embedded ids', () => {
    const document = createDefaultDocument('상품 화면');
    document.pages['page-product']!.id = 'page-embedded';
    document.nodes['frame-product']!.id = 'frame-embedded';
    document.assets['asset-key'] = {
      id: 'asset-embedded',
      mimeType: 'image/png',
      size: 8,
      relativePath: 'assets/asset-embedded.png',
    };

    expect(validateInvariants(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'RECORD_ID_MISMATCH', pageId: 'page-product' }),
        expect.objectContaining({ code: 'RECORD_ID_MISMATCH', nodeId: 'frame-product' }),
        expect.objectContaining({ code: 'RECORD_ID_MISMATCH', assetId: 'asset-key' }),
      ]),
    );
  });

  it('rejects duplicate page roots', () => {
    const document = createDefaultDocument('상품 화면');
    document.pages['page-product']!.rootIds.push('frame-product');

    expect(validateInvariants(document)).toContainEqual(
      expect.objectContaining({ code: 'DUPLICATE_ROOT', nodeId: 'frame-product' }),
    );
  });

  it('reports missing assets used by nodes and instance overrides', () => {
    const document = createDefaultDocument('상품 화면');
    document.nodes['image-1'] = {
      ...baseNode('image-1', null),
      type: 'image',
      assetId: 'missing-image-asset',
      fit: 'fill',
    };
    document.nodes['svg-1'] = {
      ...baseNode('svg-1', null),
      type: 'svg',
      assetId: 'missing-svg-asset',
    };
    document.nodes['component-1'] = {
      ...baseNode('component-1', null),
      type: 'component',
      componentKey: 'component-key-1',
      autoLayout: null,
    };
    document.nodes['instance-1'] = {
      ...baseNode('instance-1', null),
      type: 'instance',
      componentId: 'component-1',
      overrides: {
        'master-image': { assetId: 'missing-override-asset' },
      },
    };
    document.pages['page-product']!.rootIds.push(
      'image-1',
      'svg-1',
      'component-1',
      'instance-1',
    );

    expect(validateInvariants(document)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'INVALID_ASSET_REFERENCE',
          nodeId: 'image-1',
          assetId: 'missing-image-asset',
        }),
        expect.objectContaining({
          code: 'INVALID_ASSET_REFERENCE',
          nodeId: 'svg-1',
          assetId: 'missing-svg-asset',
        }),
        expect.objectContaining({
          code: 'INVALID_ASSET_REFERENCE',
          nodeId: 'instance-1',
          assetId: 'missing-override-asset',
        }),
      ]),
    );
  });
});
