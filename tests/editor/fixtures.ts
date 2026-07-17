import { vi } from 'vitest';

import type { ApiClient, RevisionEvent } from '../../src/editor/api.js';
import { applyCommand } from '../../src/model/reducer.js';
import type {
  ComponentNode,
  DocumentCommand,
  FrameNode,
  ImageNode,
  InstanceNode,
  ProjectDocument,
  RectNode,
  TextNode,
} from '../../src/model/types.js';

function baseNode(id: string, name: string, parentId: string | null) {
  return {
    id,
    name,
    parentId,
    children: [] as string[],
    x: 0,
    y: 0,
    width: 120,
    height: 80,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#6c5ce7',
    stroke: '#a29bfe',
    strokeWidth: 1,
    cornerRadius: 8,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
}

export function rectDocument(): ProjectDocument {
  const frame: FrameNode = {
    ...baseNode('frame-1', '모바일 앱', null),
    type: 'frame',
    children: ['rect-1'],
    x: 80,
    y: 60,
    width: 390,
    height: 844,
    fill: '#ffffff',
    stroke: '#dfe6e9',
    cornerRadius: 24,
    autoLayout: null,
    clipContent: true,
  };
  const rect: RectNode = {
    ...baseNode('rect-1', 'Rectangle', frame.id),
    type: 'rect',
  };

  return {
    schemaVersion: 1,
    id: 'document-editor-test',
    name: '테스트 문서',
    revision: 0,
    pageOrder: ['page-1'],
    pages: {
      'page-1': { id: 'page-1', name: '모바일 앱', rootIds: [frame.id], flowStart: true },
    },
    nodes: { [frame.id]: frame, [rect.id]: rect },
    assets: {},
  };
}

export function twoPageDocument(): ProjectDocument {
  const document = rectDocument();
  const sourceFrame = document.nodes['frame-1'] as FrameNode;
  const secondFrame: FrameNode = {
    ...structuredClone(sourceFrame),
    id: 'frame-2',
    name: '두 번째 화면',
    children: ['rect-2'],
    x: 40,
    y: 40,
  };
  const secondRect: RectNode = {
    ...structuredClone(document.nodes['rect-1'] as RectNode),
    id: 'rect-2',
    name: 'Second Rectangle',
    parentId: secondFrame.id,
    fill: '#00b894',
  };
  document.pageOrder.push('page-2');
  document.pages['page-2'] = {
    id: 'page-2',
    name: '두 번째 페이지',
    rootIds: [secondFrame.id],
  };
  document.nodes[secondFrame.id] = secondFrame;
  document.nodes[secondRect.id] = secondRect;
  return document;
}

export function rendererDocument(): ProjectDocument {
  const document = rectDocument();
  const frame = document.nodes['frame-1'] as FrameNode;
  frame.children = [
    'rect-1',
    'hidden-1',
    'locked-1',
    'nested-frame',
    'image-1',
    'instance-1',
  ];

  const hidden: RectNode = {
    ...baseNode('hidden-1', '숨긴 레이어', frame.id),
    type: 'rect',
    x: 20,
    y: 120,
    visible: false,
  };
  const locked: RectNode = {
    ...baseNode('locked-1', '잠긴 레이어', frame.id),
    type: 'rect',
    x: 20,
    y: 220,
    locked: true,
  };
  const image: ImageNode = {
    ...baseNode('image-1', '사진', frame.id),
    type: 'image',
    x: 20,
    y: 320,
    assetId: 'asset-1',
    fit: 'crop',
  };
  const nestedFrame: FrameNode = {
    ...baseNode('nested-frame', '중첩 프레임', frame.id),
    type: 'frame',
    children: ['nested-child'],
    x: 20,
    y: 430,
    width: 180,
    height: 140,
    autoLayout: null,
    clipContent: true,
  };
  const nestedChild: RectNode = {
    ...baseNode('nested-child', '중첩 사각형', nestedFrame.id),
    type: 'rect',
    x: 120,
    y: 80,
  };
  const component: ComponentNode = {
    ...baseNode('component-1', '카드', null),
    type: 'component',
    children: ['component-label'],
    componentKey: 'card',
    autoLayout: null,
    clipContent: true,
  };
  const label: TextNode = {
    ...baseNode('component-label', '카드 제목', component.id),
    type: 'text',
    width: 100,
    height: 24,
    text: '기본 제목',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'left',
  };
  const instance: InstanceNode = {
    ...baseNode('instance-1', '카드 인스턴스', frame.id),
    type: 'instance',
    x: 170,
    y: 320,
    componentId: component.id,
    overrides: { 'component-label': { text: '인스턴스 제목' } },
  };

  document.nodes[hidden.id] = hidden;
  document.nodes[locked.id] = locked;
  document.nodes[image.id] = image;
  document.nodes[nestedFrame.id] = nestedFrame;
  document.nodes[nestedChild.id] = nestedChild;
  document.nodes[component.id] = component;
  document.nodes[label.id] = label;
  document.nodes[instance.id] = instance;
  document.assets['asset-1'] = {
    id: 'asset-1',
    mimeType: 'image/png',
    size: 4,
    relativePath: 'assets/asset-1.png',
  };
  return document;
}

export function expansionDocument(componentCount = 18, branches = 2): ProjectDocument {
  const document = rectDocument();
  const components: string[] = [];
  for (let index = 0; index < componentCount; index += 1) {
    const componentId = `expansion-component-${index}`;
    const childIds = index + 1 < componentCount
      ? Array.from({ length: branches }, (_, branch) => `expansion-instance-${index}-${branch}`)
      : [];
    document.nodes[componentId] = {
      ...baseNode(componentId, componentId, null),
      type: 'component',
      componentKey: componentId,
      children: childIds,
      autoLayout: null,
    } satisfies ComponentNode;
    components.push(componentId);
    for (const childId of childIds) {
      document.nodes[childId] = {
        ...baseNode(childId, childId, componentId),
        type: 'instance',
        componentId: `expansion-component-${index + 1}`,
        overrides: {},
        rootOverrides: {},
      } satisfies InstanceNode;
    }
  }
  const root: InstanceNode = {
    ...baseNode('expansion-root', 'Expansion root', null),
    type: 'instance',
    componentId: components[0]!,
    overrides: {},
    rootOverrides: {},
  };
  document.nodes = {
    ...Object.fromEntries(Object.entries(document.nodes).filter(([id]) => id.startsWith('expansion-'))),
    [root.id]: root,
  };
  document.pages['page-1']!.rootIds = [root.id];
  document.pages['page-1']!.flowStartNodeId = root.id;
  document.pageOrder.push('page-components');
  document.pages['page-components'] = {
    id: 'page-components',
    name: 'Components',
    rootIds: components,
  };
  return document;
}

export function aggregateExpansionDocument(
  rootCount = 500,
  componentChildren = 20,
): ProjectDocument {
  const document = rectDocument();
  const componentId = 'aggregate-component';
  const childIds = Array.from(
    { length: componentChildren },
    (_, index) => `aggregate-child-${index}`,
  );
  document.nodes = {
    [componentId]: {
      ...baseNode(componentId, 'Aggregate component', null),
      type: 'component',
      componentKey: componentId,
      children: childIds,
      autoLayout: null,
    } satisfies ComponentNode,
  };
  for (const childId of childIds) {
    document.nodes[childId] = {
      ...baseNode(childId, childId, componentId),
      type: 'rect',
    };
  }
  const rootIds = Array.from({ length: rootCount }, (_, index) => `aggregate-root-${index}`);
  for (const rootId of rootIds) {
    document.nodes[rootId] = {
      ...baseNode(rootId, rootId, null),
      type: 'instance',
      componentId,
      overrides: {},
      rootOverrides: {},
    } satisfies InstanceNode;
  }
  document.pages['page-1']!.rootIds = rootIds;
  document.pages['page-1']!.flowStartNodeId = rootIds[0];
  document.pageOrder.push('page-components');
  document.pages['page-components'] = {
    id: 'page-components',
    name: 'Components',
    rootIds: [componentId],
  };
  return document;
}

export interface FixtureApi extends ApiClient {
  getDocument: ReturnType<typeof vi.fn<ApiClient['getDocument']>>;
  execute: ReturnType<typeof vi.fn<ApiClient['execute']>>;
  undo: ReturnType<typeof vi.fn<ApiClient['undo']>>;
  redo: ReturnType<typeof vi.fn<ApiClient['redo']>>;
  importAsset: ReturnType<typeof vi.fn<ApiClient['importAsset']>>;
  importFigma: ReturnType<typeof vi.fn<ApiClient['importFigma']>>;
  importDocument: ReturnType<typeof vi.fn<ApiClient['importDocument']>>;
  exportDocument: ReturnType<typeof vi.fn<ApiClient['exportDocument']>>;
  emitRevision(event?: RevisionEvent): void;
}

export function fixtureApi(initial = rectDocument()): FixtureApi {
  let document = structuredClone(initial);
  const past: ProjectDocument[] = [];
  const future: ProjectDocument[] = [];
  const listeners = new Set<(event: RevisionEvent) => void>();
  const api: FixtureApi = {
    getDocument: vi.fn(async () => structuredClone(document)),
    execute: vi.fn(async (command: DocumentCommand, _expectedRevision: number) => {
      past.push(structuredClone(document));
      future.splice(0);
      document = applyCommand(document, command).document;
      return {
        revision: document.revision,
        changedNodeIds: [],
        canUndo: past.length > 0,
        canRedo: future.length > 0,
        document: structuredClone(document),
      };
    }),
    undo: vi.fn(async () => {
      const previous = past.pop() ?? document;
      future.push(structuredClone(document));
      document = { ...structuredClone(previous), revision: document.revision + 1 };
      return {
        revision: document.revision,
        changedNodeIds: [],
        canUndo: past.length > 0,
        canRedo: future.length > 0,
        document: structuredClone(document),
      };
    }),
    redo: vi.fn(async () => {
      const next = future.pop() ?? document;
      past.push(structuredClone(document));
      document = { ...structuredClone(next), revision: document.revision + 1 };
      return {
        revision: document.revision,
        changedNodeIds: [],
        canUndo: past.length > 0,
        canRedo: future.length > 0,
        document: structuredClone(document),
      };
    }),
    importAsset: vi.fn(async (_file, expectedRevision) => {
      document = { ...document, revision: expectedRevision + 1 };
      return {
        revision: document.revision,
        changedNodeIds: [],
        document: structuredClone(document),
        nodeId: 'import-fixture',
        asset: {
          id: 'asset-fixture',
          mimeType: 'image/png',
          size: 4,
          relativePath: 'assets/asset-fixture.png',
        },
        provenance: {
          source: 'local-asset',
          sourceName: 'fixture.png',
          fetchedAt: '2026-07-16T00:00:00.000Z',
          lossWarnings: [],
        },
        lossWarnings: [],
      };
    }),
    importFigma: vi.fn(async (input) => {
      document = { ...document, revision: input.expectedRevision + 1 };
      return {
        revision: document.revision,
        changedNodeIds: [],
        document: structuredClone(document),
        nodeId: 'import-figma-fixture',
        asset: {
          id: 'asset-figma-fixture',
          mimeType: 'image/svg+xml',
          size: 4,
          relativePath: 'assets/asset-figma-fixture.svg',
        },
        provenance: {
          source: 'figma-rest-render',
          sourceUrl: input.url,
          fetchedAt: '2026-07-16T00:00:00.000Z',
          lossWarnings: ['정적 렌더입니다.'],
        },
        lossWarnings: ['정적 렌더입니다.'],
      };
    }),
    importDocument: vi.fn(async (nextDocument, expectedRevision) => {
      document = {
        ...(structuredClone(nextDocument) as ProjectDocument),
        revision: expectedRevision + 1,
      };
      return {
        revision: document.revision,
        changedNodeIds: Object.keys(document.nodes),
        document: structuredClone(document),
        lossWarnings: [],
      };
    }),
    exportDocument: vi.fn(async (input) => ({
      id: 'fixture-export-opaque-id-000000',
      format: input.format,
      mimeType: input.format === 'svg' ? 'image/svg+xml' : `image/${input.format === 'jpg' ? 'jpeg' : 'png'}`,
      size: 100,
      relativePath: `exports/fixture.${input.format}`,
      url: '/api/exports/fixture-export-opaque-id-000000',
      lossWarnings: [],
    })),
    subscribeRevisions: vi.fn((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    emitRevision(event = { revision: document.revision + 1, changedNodeIds: [] }) {
      document = { ...document, revision: event.revision };
      listeners.forEach((listener) => listener(event));
    },
  };
  return api;
}
