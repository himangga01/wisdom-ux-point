import type { BaseNode, FrameNode, ProjectDocument } from './types.js';

function baseFrame(id: string, name: string): BaseNode {
  return {
    id,
    type: 'frame',
    name,
    parentId: null,
    children: [],
    x: 0,
    y: 0,
    width: 390,
    height: 844,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: '#ffffff',
    stroke: '#e5e7eb',
    strokeWidth: 0,
    cornerRadius: 0,
    horizontalSizing: 'fixed',
    verticalSizing: 'fixed',
  };
}

function rootFrame(id: string, name: string): FrameNode {
  return {
    ...baseFrame(id, name),
    type: 'frame',
    autoLayout: null,
    clipContent: true,
  };
}

export function createDefaultDocument(name = 'LocalFrame'): ProjectDocument {
  const productFrame = rootFrame('frame-product', '상품 화면');
  const completeFrame = rootFrame('frame-complete', '결제 완료');

  return {
    schemaVersion: 1,
    id: 'document-localframe',
    name,
    revision: 0,
    pageOrder: ['page-product', 'page-complete'],
    pages: {
      'page-product': {
        id: 'page-product',
        name: '상품 화면',
        rootIds: [productFrame.id],
        flowStart: true,
      },
      'page-complete': {
        id: 'page-complete',
        name: '결제 완료',
        rootIds: [completeFrame.id],
      },
    },
    nodes: {
      [productFrame.id]: productFrame,
      [completeFrame.id]: completeFrame,
    },
    assets: {},
  };
}
