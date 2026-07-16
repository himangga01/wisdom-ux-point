import { detachInstance } from '../model/components.js';
import type {
  AtomicDocumentCommand,
  AutoLayout,
  ComponentNode,
  DocumentCommand,
  FrameNode,
  InstanceNode,
  InstanceOverride,
  ProjectDocument,
  SceneNode,
  SizingMode,
  TextNode,
} from '../model/types.js';

export interface GeometryDraft {
  x: string;
  y: string;
  width: string;
  height: string;
  rotation: string;
}

export interface AppearanceDraft {
  fill: string;
  stroke: string;
  strokeWidth: string;
  opacity: string;
  cornerRadius: string;
}

export interface SizingDraft {
  horizontal: SizingMode;
  vertical: SizingMode;
}

export interface TypographyDraft {
  text: string;
  fontFamily: string;
  fontSize: string;
  fontWeight: string;
  lineHeight: string;
  textAlign: TextNode['textAlign'];
}

export interface AutoLayoutDraft {
  direction: AutoLayout['direction'];
  paddingTop: string;
  paddingRight: string;
  paddingBottom: string;
  paddingLeft: string;
  gap: string;
  mainAxisAlignment: AutoLayout['mainAxisAlignment'];
  crossAxisAlignment: AutoLayout['crossAxisAlignment'];
}

export type PrototypeAction = 'none' | 'navigate' | 'back';

type NumericRule = {
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
};

export const DEFAULT_AUTO_LAYOUT: AutoLayout = {
  direction: 'vertical',
  paddingTop: 16,
  paddingRight: 16,
  paddingBottom: 16,
  paddingLeft: 16,
  gap: 12,
  mainAxisAlignment: 'start',
  crossAxisAlignment: 'start',
};

export function finiteNumber(value: string, label: string, rule: NumericRule = {}): number {
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed)) {
    throw new Error(`${label}에는 유한한 숫자를 입력하세요.`);
  }
  if (rule.minimum !== undefined && parsed < rule.minimum) {
    throw new Error(`${label}은(는) ${rule.minimum} 이상이어야 합니다.`);
  }
  if (rule.maximum !== undefined && parsed > rule.maximum) {
    throw new Error(`${label}은(는) ${rule.maximum} 이하여야 합니다.`);
  }
  if (rule.exclusiveMinimum !== undefined && parsed <= rule.exclusiveMinimum) {
    throw new Error(`${label}은(는) ${rule.exclusiveMinimum}보다 커야 합니다.`);
  }
  return parsed;
}

export function buildGeometryCommand(
  nodeId: string,
  draft: GeometryDraft,
  options: { includePosition?: boolean } = {},
): DocumentCommand {
  const includePosition = options.includePosition !== false;
  return {
    type: 'updateNode',
    nodeId,
    patch: {
      ...(includePosition ? {
        x: finiteNumber(draft.x, 'X'),
        y: finiteNumber(draft.y, 'Y'),
      } : {}),
      width: finiteNumber(draft.width, '너비', { minimum: 0 }),
      height: finiteNumber(draft.height, '높이', { minimum: 0 }),
      rotation: finiteNumber(draft.rotation, '회전'),
    },
  };
}

export function buildInstanceGeometryCommand(
  instance: InstanceNode,
  draft: GeometryDraft,
  options: { includePosition?: boolean } = {},
): DocumentCommand {
  const includePosition = options.includePosition !== false;
  return {
    type: 'updateNode',
    nodeId: instance.id,
    patch: {
      ...(includePosition ? {
        x: finiteNumber(draft.x, 'X'),
        y: finiteNumber(draft.y, 'Y'),
      } : {}),
      rotation: finiteNumber(draft.rotation, '회전'),
      rootOverrides: {
        ...instance.rootOverrides,
        width: finiteNumber(draft.width, '너비', { minimum: 0 }),
        height: finiteNumber(draft.height, '높이', { minimum: 0 }),
      },
    },
  };
}

export function buildAppearanceCommand(nodeId: string, draft: AppearanceDraft): DocumentCommand {
  return {
    type: 'updateNode',
    nodeId,
    patch: {
      fill: draft.fill,
      stroke: draft.stroke,
      strokeWidth: finiteNumber(draft.strokeWidth, '선 두께', { minimum: 0 }),
      opacity: finiteNumber(draft.opacity, '불투명도', { minimum: 0, maximum: 1 }),
      cornerRadius: finiteNumber(draft.cornerRadius, '모서리 반경', { minimum: 0 }),
    },
  };
}

export function buildInstanceAppearanceCommand(
  instance: InstanceNode,
  draft: AppearanceDraft,
): DocumentCommand {
  return {
    type: 'updateNode',
    nodeId: instance.id,
    patch: {
      rootOverrides: {
        ...instance.rootOverrides,
        fill: draft.fill,
        stroke: draft.stroke,
        strokeWidth: finiteNumber(draft.strokeWidth, '선 두께', { minimum: 0 }),
        opacity: finiteNumber(draft.opacity, '불투명도', { minimum: 0, maximum: 1 }),
        cornerRadius: finiteNumber(draft.cornerRadius, '모서리 반경', { minimum: 0 }),
      },
    },
  };
}

export function buildTypographyCommand(nodeId: string, draft: TypographyDraft): DocumentCommand {
  return {
    type: 'updateNode',
    nodeId,
    patch: {
      text: draft.text,
      fontFamily: draft.fontFamily,
      fontSize: finiteNumber(draft.fontSize, '글자 크기', { exclusiveMinimum: 0 }),
      fontWeight: finiteNumber(draft.fontWeight, '글자 굵기', { exclusiveMinimum: 0 }),
      lineHeight: finiteNumber(draft.lineHeight, '줄 높이', { exclusiveMinimum: 0 }),
      textAlign: draft.textAlign,
    },
  };
}

export function buildSizingCommand(nodeId: string, draft: SizingDraft): DocumentCommand {
  return {
    type: 'updateNode',
    nodeId,
    patch: {
      horizontalSizing: draft.horizontal,
      verticalSizing: draft.vertical,
    },
  };
}

export function buildAutoLayoutCommand(
  nodeId: string,
  enabled: boolean,
  sizing: SizingDraft,
  layout: AutoLayoutDraft,
): DocumentCommand {
  return {
    type: 'batch',
    operations: [{
      type: 'updateNode',
      nodeId,
      patch: {
        horizontalSizing: sizing.horizontal,
        verticalSizing: sizing.vertical,
        autoLayout: enabled
          ? {
              direction: layout.direction,
              paddingTop: finiteNumber(layout.paddingTop, '위 패딩', { minimum: 0 }),
              paddingRight: finiteNumber(layout.paddingRight, '오른쪽 패딩', { minimum: 0 }),
              paddingBottom: finiteNumber(layout.paddingBottom, '아래 패딩', { minimum: 0 }),
              paddingLeft: finiteNumber(layout.paddingLeft, '왼쪽 패딩', { minimum: 0 }),
              gap: finiteNumber(layout.gap, '간격', { minimum: 0 }),
              mainAxisAlignment: layout.mainAxisAlignment,
              crossAxisAlignment: layout.crossAxisAlignment,
            }
          : null,
      },
    }],
  };
}

export function buildPrototypeCommand(
  nodeId: string,
  action: PrototypeAction,
  destinationPageId: string,
  document: ProjectDocument,
): DocumentCommand {
  if (action === 'navigate' && (
    !document.pageOrder.includes(destinationPageId) ||
    document.pages[destinationPageId] === undefined
  )) {
    throw new Error('이동할 문서 페이지를 선택하세요.');
  }
  return {
    type: 'updateNode',
    nodeId,
    patch: {
      prototypeInteraction: action === 'none'
        ? null
        : action === 'back'
          ? { trigger: 'click', action: 'back' }
          : { trigger: 'click', action: 'navigate', destinationPageId },
    },
  };
}

export function buildOverrideCommand(
  instance: InstanceNode,
  target: SceneNode | undefined,
  values: { text: string; fill: string; visible: boolean },
): DocumentCommand {
  if (target === undefined) throw new Error('오버라이드할 하위 레이어를 선택하세요.');
  const override: InstanceOverride = { fill: values.fill, visible: values.visible };
  if (target.type === 'text') override.text = values.text;
  return {
    type: 'updateNode',
    nodeId: instance.id,
    patch: {
      overrides: {
        ...instance.overrides,
        [target.id]: override,
      },
    },
  };
}

function pageIdForNode(document: ProjectDocument, nodeId: string): string | undefined {
  for (const pageId of document.pageOrder) {
    const page = document.pages[pageId];
    if (page === undefined) continue;
    const pending = [...page.rootIds];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const currentId = pending.pop();
      if (currentId === undefined || visited.has(currentId)) continue;
      if (currentId === nodeId) return page.id;
      visited.add(currentId);
      const current = document.nodes[currentId];
      if (current !== undefined) pending.push(...current.children);
    }
  }
  return undefined;
}

function nodeIndex(document: ProjectDocument, pageId: string, node: SceneNode): number {
  if (node.parentId !== null) return document.nodes[node.parentId]?.children.indexOf(node.id) ?? 0;
  return document.pages[pageId]?.rootIds.indexOf(node.id) ?? 0;
}

function createSubtreeOperations(
  document: ProjectDocument,
  pageId: string,
  rootId: string,
  rootReplacement: SceneNode,
  index: number,
): AtomicDocumentCommand[] {
  const operations: AtomicDocumentCommand[] = [];
  const append = (nodeId: string, isRoot: boolean): void => {
    const source = isRoot ? rootReplacement : document.nodes[nodeId];
    if (source === undefined) throw new Error(`노드 ${nodeId}을(를) 찾을 수 없습니다.`);
    const childIds = isRoot ? document.nodes[rootId]?.children ?? [] : source.children;
    operations.push({
      type: 'createNode',
      pageId,
      node: { ...structuredClone(source), children: [] } as SceneNode,
      ...(isRoot ? { index } : {}),
    });
    childIds.forEach((childId) => append(childId, false));
  };
  append(rootId, true);
  return operations;
}

export function buildComponentCommand(document: ProjectDocument, frame: FrameNode): DocumentCommand {
  const pageId = pageIdForNode(document, frame.id);
  if (pageId === undefined) throw new Error('선택한 프레임이 페이지에 연결되어 있지 않습니다.');
  const { type: _type, children: _children, ...base } = frame;
  const component: ComponentNode = {
    ...base,
    type: 'component',
    children: [],
    componentKey: `local/${frame.id}`,
    autoLayout: structuredClone(frame.autoLayout),
  };
  return {
    type: 'batch',
    operations: [
      { type: 'deleteNode', nodeId: frame.id },
      ...createSubtreeOperations(document, pageId, frame.id, component, nodeIndex(document, pageId, frame)),
    ],
  };
}

function nextNodeId(document: ProjectDocument, prefix: string): string {
  let suffix = 1;
  while (document.nodes[`${prefix}-${suffix}`] !== undefined) suffix += 1;
  return `${prefix}-${suffix}`;
}

export function buildInstanceCommand(document: ProjectDocument, component: ComponentNode): DocumentCommand {
  const pageId = pageIdForNode(document, component.id);
  if (pageId === undefined) throw new Error('컴포넌트가 페이지에 연결되어 있지 않습니다.');
  const {
    type: _type,
    children: _children,
    componentKey: _componentKey,
    autoLayout: _autoLayout,
    clipContent: _clipContent,
    ...base
  } = component;
  const instance: InstanceNode = {
    ...base,
    id: nextNodeId(document, 'instance'),
    type: 'instance',
    name: `${component.name} 인스턴스`,
    children: [],
    x: component.x + 24,
    y: component.y + 24,
    componentId: component.id,
    overrides: {},
    rootOverrides: {},
  };
  return {
    type: 'createNode',
    pageId,
    node: instance,
    index: nodeIndex(document, pageId, component) + 1,
  };
}

export function buildDetachCommand(document: ProjectDocument, instance: InstanceNode): DocumentCommand {
  const pageId = pageIdForNode(document, instance.id);
  if (pageId === undefined) throw new Error('인스턴스가 페이지에 연결되어 있지 않습니다.');
  const index = nodeIndex(document, pageId, instance);
  const detached = detachInstance(document, instance.id);
  const detachedRoot = detached.nodes[instance.id];
  if (detachedRoot === undefined) throw new Error('분리된 프레임을 만들지 못했습니다.');
  return {
    type: 'batch',
    operations: [
      { type: 'deleteNode', nodeId: instance.id },
      ...createSubtreeOperations(detached, pageId, instance.id, detachedRoot, index),
    ],
  };
}

export function componentDescendants(document: ProjectDocument, rootId: string): SceneNode[] {
  const result: SceneNode[] = [];
  const root = document.nodes[rootId];
  const pending = root === undefined ? [] : [...root.children];
  while (pending.length > 0) {
    const nodeId = pending.shift();
    if (nodeId === undefined) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    result.push(node);
    pending.unshift(...node.children);
  }
  return result;
}
