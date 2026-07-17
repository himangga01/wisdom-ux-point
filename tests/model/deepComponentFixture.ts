import { createDefaultDocument } from '../../src/model/factory.js';
import type { ComponentNode, InstanceNode, ProjectDocument, RectNode } from '../../src/model/types.js';

function baseRect(id: string, parentId: string | null): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId,
    children: [],
    x: 0,
    y: 0,
    width: 40,
    height: 20,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: '',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
  };
}

export function deepComponentMeasurementDocument(componentCount = 5_000): ProjectDocument {
  const document = createDefaultDocument('Stack-safe component measurement');
  document.pageOrder = [];
  document.pages = {};
  document.nodes = {};
  for (let index = 0; index < componentCount; index += 1) {
    const componentId = `deep-component-${index}`;
    const instanceId = `deep-instance-${index}`;
    const children = index + 1 < componentCount ? [instanceId] : [];
    document.nodes[componentId] = {
      ...baseRect(componentId, null),
      type: 'component',
      children,
      componentKey: componentId,
      autoLayout: null,
    } satisfies ComponentNode;
    if (children.length > 0) {
      document.nodes[instanceId] = {
        ...baseRect(instanceId, componentId),
        type: 'instance',
        componentId: `deep-component-${index + 1}`,
        overrides: {},
        rootOverrides: {},
      } satisfies InstanceNode;
    }
  }
  for (let pageIndex = 0; pageIndex < Math.ceil(componentCount / 250); pageIndex += 1) {
    const pageId = `deep-page-${pageIndex}`;
    document.pageOrder.push(pageId);
    document.pages[pageId] = {
      id: pageId,
      name: pageId,
      rootIds: Array.from(
        { length: Math.min(250, componentCount - pageIndex * 250) },
        (_, index) => `deep-component-${pageIndex * 250 + index}`,
      ),
      ...(pageIndex === 0 ? { flowStart: true } : {}),
    };
  }
  return document;
}
