import { describe, expect, it } from 'vitest';

import { createDefaultDocument } from '../../src/model/factory.js';
import { HistoryStore } from '../../src/model/history.js';
import { applyCommand } from '../../src/model/reducer.js';
import type { CreateNodeCommand, RectNode, UpdateNodeCommand } from '../../src/model/types.js';

function rect(id: string): RectNode {
  return {
    id,
    type: 'rect',
    name: id,
    parentId: 'frame-product',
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

function createRect(id: string): CreateNodeCommand {
  return { type: 'createNode', pageId: 'page-product', node: rect(id) };
}

function updateNode(nodeId: string, patch: UpdateNodeCommand['patch']): UpdateNodeCommand {
  return { type: 'updateNode', nodeId, patch };
}

function transformCommand(
  nodeId: string,
  transform: Pick<UpdateNodeCommand['patch'], 'x' | 'y'>,
): UpdateNodeCommand {
  return updateNode(nodeId, transform);
}

describe('HistoryStore', () => {
  it('undoes one gesture and clears redo after a new command', () => {
    const document = applyCommand(createDefaultDocument('History fixture'), createRect('rect-1'))
      .document;
    const history = new HistoryStore(document);

    history.execute(transformCommand('rect-1', { x: 80, y: 40 }));
    history.undo();
    history.execute(updateNode('rect-1', { fill: '#ff0000' }));

    expect(history.canRedo()).toBe(false);
    expect(history.getDocument().nodes['rect-1']).toMatchObject({
      x: 0,
      y: 0,
      fill: '#ff0000',
    });
  });

  it('increments revision for undo and redo without combining gestures', () => {
    const history = new HistoryStore(createDefaultDocument('History fixture'));
    history.execute(updateNode('frame-product', { x: 20 }));
    const afterExecute = history.getDocument().revision;

    history.undo();
    const afterUndo = history.getDocument().revision;
    history.redo();

    expect(afterUndo).toBe(afterExecute + 1);
    expect(history.getDocument().revision).toBe(afterUndo + 1);
    expect(history.getDocument().nodes['frame-product']?.x).toBe(20);
  });

  it('keeps at most 100 undo snapshots', () => {
    const history = new HistoryStore(createDefaultDocument('History fixture'));

    for (let index = 1; index <= 105; index += 1) {
      history.execute(updateNode('frame-product', { x: index }));
    }

    let undoCount = 0;
    while (history.canUndo()) {
      history.undo();
      undoCount += 1;
    }

    expect(undoCount).toBe(100);
    expect(history.getDocument().nodes['frame-product']?.x).toBe(5);
  });

  it('preserves the moved root id through undo and redo', () => {
    const withRoot = applyCommand(createDefaultDocument('History fixture'), {
      ...createRect('rect-root'),
      node: { ...rect('rect-root'), parentId: null },
    }).document;
    const history = new HistoryStore(withRoot);

    history.execute({
      type: 'reorderNode',
      nodeId: 'rect-root',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    });
    const undoResult = history.undo();
    const redoResult = history.redo();

    expect(undoResult?.changedNodeIds).toEqual(['rect-root']);
    expect(redoResult?.changedNodeIds).toEqual(['rect-root']);
  });

  it('preserves the moved child id through undo and redo', () => {
    const withChildren = applyCommand(createDefaultDocument('History fixture'), {
      type: 'batch',
      operations: [createRect('rect-a'), createRect('rect-b')],
    }).document;
    const history = new HistoryStore(withChildren);

    history.execute({
      type: 'reorderNode',
      nodeId: 'rect-b',
      pageId: 'page-product',
      parentId: 'frame-product',
      index: 0,
    });
    const undoResult = history.undo();
    const redoResult = history.redo();

    expect(undoResult?.changedNodeIds).toEqual(['rect-b']);
    expect(redoResult?.changedNodeIds).toEqual(['rect-b']);
  });
});
