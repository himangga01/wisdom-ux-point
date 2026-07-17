// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Canvas } from '../../src/editor/Canvas.js';
import { resetEditorStore, useEditorStore } from '../../src/editor/store.js';
import {
  aggregateExpansionDocument,
  expansionDocument,
  fixtureApi,
  rectDocument,
  rendererDocument,
  twoPageDocument,
} from './fixtures.js';
import type { InstanceNode, TextNode } from '../../src/model/types.js';

afterEach(() => {
  cleanup();
  resetEditorStore();
});

function renderCanvas(document = rectDocument()) {
  const api = fixtureApi(document);
  render(
    <Canvas
      api={api}
      document={document}
      pageId="page-1"
      onMutationError={vi.fn()}
    />,
  );
  return api;
}

describe('SVG canvas', () => {
  it('bounds 500 individually valid shared-component roots as one page budget', () => {
    expect(() => renderCanvas(aggregateExpansionDocument())).not.toThrow();

    expect(screen.getByTestId('node-aggregate-root-0')).toBeInTheDocument();
    expect(screen.getByTestId('node-aggregate-root-499')).toBeInTheDocument();
    expect(screen.queryAllByTestId('node-aggregate-child-0')).toHaveLength(0);
    expect(screen.getAllByRole('status')).toHaveLength(1);
  });

  it('shows a bounded fallback when component expansion exceeds the editor budget', () => {
    expect(() => renderCanvas(expansionDocument())).not.toThrow();

    expect(screen.getByTestId('node-expansion-root')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('컴포넌트 확장이 안전 한도');
  });

  it('commits one transform command after a complete drag gesture', () => {
    const api = renderCanvas();
    const node = screen.getByTestId('node-rect-1');
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(node, { clientX: 10, clientY: 10, button: 0 });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 25, buttons: 1 });
    fireEvent.pointerMove(canvas, { clientX: 70, clientY: 40, buttons: 1 });

    expect(api.execute).not.toHaveBeenCalled();
    expect(screen.getByTestId('node-rect-1')).toHaveAttribute(
      'transform',
      expect.stringContaining('translate(60 30)'),
    );

    fireEvent.pointerUp(canvas, { clientX: 70, clientY: 40, button: 0 });

    expect(api.execute).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch: { x: 60, y: 30 } },
      0,
    );
  });

  it('selects one node and adds or removes nodes with Shift', () => {
    renderCanvas(rendererDocument());
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 10, clientY: 10 });
    fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10 });
    fireEvent.pointerDown(screen.getByTestId('node-image-1'), {
      clientX: 20,
      clientY: 20,
      shiftKey: true,
    });
    fireEvent.pointerUp(canvas, { clientX: 20, clientY: 20, shiftKey: true });

    expect(useEditorStore.getState().selectedIds).toEqual(['rect-1', 'image-1']);

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      shiftKey: true,
    });
    fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10, shiftKey: true });
    expect(useEditorStore.getState().selectedIds).toEqual(['image-1']);
  });

  it('moves a multi-selection as one batch with a group selection outline', () => {
    const document = rectDocument();
    const second = structuredClone(document.nodes['rect-1']!);
    second.id = 'rect-2';
    second.name = 'Second';
    second.x = 200;
    document.nodes['rect-2'] = second;
    document.nodes['frame-1']!.children.push(second.id);
    useEditorStore.setState({ selectedIds: ['rect-1', 'rect-2'] });
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    expect(screen.getByTestId('selection-overlay')).toHaveAttribute('data-selection-count', '2');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 41,
    });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 30, pointerId: 41 });
    fireEvent.pointerUp(canvas, { clientX: 40, clientY: 30, pointerId: 41 });

    expect(api.execute).toHaveBeenCalledWith({
      type: 'batch',
      operations: [
        { type: 'updateNode', nodeId: 'rect-1', patch: { x: 30, y: 20 } },
        { type: 'updateNode', nodeId: 'rect-2', patch: { x: 230, y: 20 } },
      ],
    }, 0);
  });

  it('deletes the editable top-level multi-selection with one batch command', () => {
    const document = rectDocument();
    const second = structuredClone(document.nodes['rect-1']!);
    second.id = 'rect-2';
    second.name = 'Second';
    document.nodes['rect-2'] = second;
    document.nodes['frame-1']!.children.push(second.id);
    useEditorStore.setState({ selectedIds: ['rect-1', 'rect-2'] });
    const api = renderCanvas(document);

    fireEvent.keyDown(screen.getByLabelText('디자인 캔버스'), { key: 'Delete' });

    expect(api.execute).toHaveBeenCalledWith({
      type: 'batch',
      operations: [
        { type: 'deleteNode', nodeId: 'rect-1' },
        { type: 'deleteNode', nodeId: 'rect-2' },
      ],
    }, 0);
    expect(useEditorStore.getState().selectedIds).toEqual([]);
  });

  it('creates a rectangle by dragging the canvas with the rectangle tool', () => {
    useEditorStore.setState({ activeTool: 'rect' });
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(canvas, { clientX: 200, clientY: 200, pointerId: 51 });
    fireEvent.pointerMove(canvas, { clientX: 320, clientY: 260, pointerId: 51 });
    fireEvent.pointerUp(canvas, { clientX: 320, clientY: 260, pointerId: 51 });

    expect(api.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'createNode',
        pageId: 'page-1',
        node: expect.objectContaining({
          type: 'rect',
          parentId: null,
          x: 104,
          y: 128,
          width: 120,
          height: 60,
        }),
      }),
      0,
    );
    expect(useEditorStore.getState().activeTool).toBe('select');
  });

  it.each([
    ['frame', 'frame', { width: 320, height: 240 }],
    ['ellipse', 'ellipse', { width: 120, height: 80 }],
    ['text', 'text', { width: 160, height: 32, text: '텍스트' }],
  ] as const)('creates a default %s on canvas click', (tool, type, expected) => {
    useEditorStore.setState({ activeTool: tool });
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(canvas, { clientX: 240, clientY: 220, pointerId: 52 });
    fireEvent.pointerUp(canvas, { clientX: 240, clientY: 220, pointerId: 52 });

    expect(api.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'createNode',
        node: expect.objectContaining({ type, ...expected }),
      }),
      0,
    );
  });

  it('creates inside a rotated frame using the exact inverse parent transform', () => {
    const document = rectDocument();
    Object.assign(document.nodes['frame-1']!, {
      x: 80, y: 60, width: 200, height: 100, rotation: 90,
    });
    useEditorStore.setState({ activeTool: 'rect' });
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    // Canvas world (220, 30) is parent-local (20, 10) after the inverse 90° transform.
    fireEvent.pointerDown(screen.getByTestId('node-frame-1'), {
      clientX: 316, clientY: 102, pointerId: 53,
    });
    fireEvent.pointerUp(canvas, { clientX: 316, clientY: 102, pointerId: 53 });

    expect(api.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'createNode',
        node: expect.objectContaining({
          parentId: 'frame-1',
          x: expect.closeTo(20),
          y: expect.closeTo(10),
        }),
      }),
      0,
    );
  });

  it('previews a reverse drag in parent-local coordinates under the full rotated transform', () => {
    const document = rectDocument();
    Object.assign(document.nodes['frame-1']!, {
      x: 80, y: 60, width: 200, height: 100, rotation: 90,
    });
    useEditorStore.setState({ activeTool: 'rect' });
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-frame-1'), {
      clientX: 336, clientY: 142, pointerId: 531,
    });
    fireEvent.pointerMove(canvas, { clientX: 316, clientY: 102, pointerId: 531 });

    const preview = globalThis.document.querySelector<SVGRectElement>('.creation-preview');
    expect(preview).not.toBeNull();
    if (preview === null) throw new Error('creation preview is missing');
    expect(preview.parentElement).toHaveAttribute(
      'transform',
      expect.stringMatching(/^matrix\(/),
    );
    expect(preview).toHaveAttribute('x', '20');
    expect(preview).toHaveAttribute('y', '-10');
    expect(preview).toHaveAttribute('width', '40');
    expect(preview).toHaveAttribute('height', '20');

    fireEvent.pointerUp(canvas, { clientX: 316, clientY: 102, pointerId: 531 });
    expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({
      type: 'createNode',
      node: expect.objectContaining({
        parentId: 'frame-1', x: 20, y: -10, width: 40, height: 20,
      }),
    }), 0);
  });

  it('creates beside a leaf instead of attempting to parent into the leaf', () => {
    useEditorStore.setState({ activeTool: 'rect' });
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 220, clientY: 180, pointerId: 54,
    });
    fireEvent.pointerUp(canvas, { clientX: 220, clientY: 180, pointerId: 54 });

    expect(api.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'createNode',
        pageId: 'page-1',
        node: expect.objectContaining({ parentId: 'frame-1' }),
      }),
      0,
    );
  });

  it('clears nodes selected from another page even when they remain interactive', () => {
    const document = twoPageDocument();
    useEditorStore.setState({ selectedIds: ['rect-2'] });
    renderCanvas(document);

    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(screen.queryByTestId('selection-overlay')).not.toBeInTheDocument();
  });

  it('disables free dragging for Auto layout children and explains the constraint', () => {
    const document = rectDocument();
    const frame = document.nodes['frame-1'];
    if (frame?.type !== 'frame') throw new Error('fixture frame missing');
    frame.autoLayout = {
      direction: 'horizontal',
      paddingTop: 0,
      paddingRight: 0,
      paddingBottom: 0,
      paddingLeft: 0,
      gap: 8,
      mainAxisAlignment: 'start',
      crossAxisAlignment: 'start',
    };
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 10, clientY: 10 });
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 40 });
    fireEvent.pointerUp(canvas, { clientX: 60, clientY: 40 });

    expect(api.execute).not.toHaveBeenCalled();
    expect(screen.getByText(/Auto layout 자식.*직접 이동할 수 없습니다/)).toBeInTheDocument();
  });

  it('offers a keyboard equivalent for resize handles', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0 });

    fireEvent.keyDown(screen.getByLabelText('오른쪽 크기 조절'), {
      key: 'ArrowRight',
      shiftKey: true,
    });

    expect(api.execute).toHaveBeenCalledWith({
      type: 'updateNode',
      nodeId: 'rect-1',
      patch: { x: 0, y: 0, width: 130, height: 80 },
    }, 0);
  });

  it('does not render hidden nodes or interact with locked nodes', () => {
    const api = renderCanvas(rendererDocument());
    const canvas = screen.getByLabelText('디자인 캔버스');

    expect(screen.queryByTestId('node-hidden-1')).not.toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId('node-locked-1'), {
      clientX: 30,
      clientY: 30,
    });
    fireEvent.pointerMove(canvas, { clientX: 90, clientY: 90 });
    fireEvent.pointerUp(canvas, { clientX: 90, clientY: 90 });

    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(api.execute).not.toHaveBeenCalled();
  });

  it('renders nested clipping, asset images, and resolved component overrides', () => {
    renderCanvas(rendererDocument());

    expect(document.querySelectorAll('clipPath')).toHaveLength(3);
    expect(screen.getByText('인스턴스 제목')).toBeInTheDocument();
    expect(
      screen.getByTestId('node-instance-1').querySelector('g[clip-path]'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('node-image-1').querySelector('image')).toHaveAttribute(
      'href',
      '/api/assets/asset-1',
    );

    fireEvent.pointerDown(screen.getByText('인스턴스 제목'), { clientX: 20, clientY: 20 });
    expect(useEditorStore.getState().selectedIds).toEqual(['instance-1']);
  });

  it('shows eight handles and commits one resize command on pointer up', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0 });

    expect(screen.getAllByTestId(/^resize-handle-/)).toHaveLength(8);
    fireEvent.pointerDown(screen.getByTestId('resize-handle-se'), {
      clientX: 120,
      clientY: 80,
    });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 100 });
    expect(api.execute).not.toHaveBeenCalled();
    fireEvent.pointerUp(canvas, { clientX: 150, clientY: 100 });

    expect(api.execute).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledWith(
      {
        type: 'updateNode',
        nodeId: 'rect-1',
        patch: { x: 0, y: 0, width: 150, height: 100 },
      },
      0,
    );
  });

  it('writes instance resize dimensions as root overrides while keeping drag placement local', () => {
    const document = rendererDocument();
    const instance = document.nodes['instance-1'] as InstanceNode;
    instance.rootOverrides = {};
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-instance-1'), {
      clientX: 0, clientY: 0, pointerId: 601,
    });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0, pointerId: 601 });
    fireEvent.pointerDown(screen.getByTestId('resize-handle-se'), {
      clientX: 0, clientY: 0, pointerId: 602,
    });
    fireEvent.pointerMove(canvas, { clientX: 20, clientY: 10, pointerId: 602 });
    fireEvent.pointerUp(canvas, { clientX: 20, clientY: 10, pointerId: 602 });

    expect(api.execute).toHaveBeenLastCalledWith({
      type: 'updateNode',
      nodeId: instance.id,
      patch: {
        x: instance.x,
        y: instance.y,
        rootOverrides: { width: instance.width + 20, height: instance.height + 10 },
      },
    }, 0);

    api.execute.mockClear();
    fireEvent.pointerDown(screen.getByTestId('node-instance-1'), {
      clientX: 0, clientY: 0, pointerId: 603,
    });
    fireEvent.pointerMove(canvas, { clientX: 12, clientY: 8, pointerId: 603 });
    fireEvent.pointerUp(canvas, { clientX: 12, clientY: 8, pointerId: 603 });
    expect(api.execute).toHaveBeenCalledWith({
      type: 'updateNode',
      nodeId: instance.id,
      patch: { x: instance.x + 12, y: instance.y + 8 },
    }, 0);
  });

  it.each([
    ['w', { clientX: 30, clientY: 40 }, { x: 30, y: 0, width: 90, height: 80 }],
    ['n', { clientX: 60, clientY: 20 }, { x: 0, y: 20, width: 120, height: 60 }],
    ['w', { clientX: 200, clientY: 40 }, { x: 119, y: 0, width: 1, height: 80 }],
  ] as const)('resizes from the %s handle with a one-pixel minimum', (handle, target, patch) => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0 });
    fireEvent.pointerDown(screen.getByTestId(`resize-handle-${handle}`), {
      clientX: 0,
      clientY: 0,
      button: 0,
      pointerId: 15,
    });
    fireEvent.pointerMove(canvas, { ...target, pointerId: 15 });
    fireEvent.pointerUp(canvas, { ...target, pointerId: 15 });

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch },
      0,
    );
  });

  it('does not start resize from a non-primary button', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0 });
    fireEvent.pointerDown(screen.getByTestId('resize-handle-se'), {
      clientX: 120,
      clientY: 80,
      button: 2,
      pointerId: 16,
    });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 100, pointerId: 16 });
    fireEvent.pointerUp(canvas, { clientX: 150, clientY: 100, pointerId: 16 });

    expect(useEditorStore.getState().transformPreview).toBeNull();
    expect(api.execute).not.toHaveBeenCalled();
  });

  it('zooms around the pointer and pans with the middle mouse button', () => {
    renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    const before = useEditorStore.getState().viewport;
    const worldX = (200 - before.x) / before.zoom;
    const worldY = (150 - before.y) / before.zoom;

    fireEvent.wheel(canvas, { clientX: 200, clientY: 150, deltaY: -100 });
    const zoomed = useEditorStore.getState().viewport;
    expect(zoomed.zoom).toBeGreaterThan(before.zoom);
    expect((200 - zoomed.x) / zoomed.zoom).toBeCloseTo(worldX);
    expect((150 - zoomed.y) / zoomed.zoom).toBeCloseTo(worldY);

    fireEvent.pointerDown(canvas, { clientX: 100, clientY: 80, button: 1 });
    fireEvent.pointerMove(canvas, { clientX: 150, clientY: 120, buttons: 4 });
    fireEvent.pointerUp(canvas, { clientX: 150, clientY: 120, button: 1 });

    expect(useEditorStore.getState().viewport).toMatchObject({
      x: zoomed.x + 50,
      y: zoomed.y + 40,
      zoom: zoomed.zoom,
    });
  });

  it('pans with Space from a node without selecting or mutating it', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    const before = useEditorStore.getState().viewport;
    fireEvent.keyDown(window, { code: 'Space' });
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 30,
      clientY: 20,
      button: 0,
      pointerId: 17,
    });
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 60, pointerId: 17 });
    fireEvent.pointerUp(canvas, { clientX: 80, clientY: 60, pointerId: 17 });
    fireEvent.keyUp(window, { code: 'Space' });

    expect(useEditorStore.getState().viewport).toMatchObject({
      x: before.x + 50,
      y: before.y + 40,
      zoom: before.zoom,
    });
    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(api.execute).not.toHaveBeenCalled();
  });

  it('does not consume Space from ordinary interface controls', () => {
    const document = rectDocument();
    render(
      <>
        <button type="button">작업 버튼</button>
        <Canvas
          api={fixtureApi(document)}
          document={document}
          pageId="page-1"
          onMutationError={vi.fn()}
        />
      </>,
    );

    expect(fireEvent.keyDown(screen.getByRole('button', { name: '작업 버튼' }), {
      code: 'Space',
    })).toBe(true);
  });

  it('offers canvas instructions and moves selection by keyboard at the service revision', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    expect(canvas).not.toHaveAttribute('role', 'application');
    expect(canvas).toHaveAttribute('tabindex', '0');
    expect(screen.getByText(/화살표 키로 선택한 레이어를 이동/)).toBeInTheDocument();
    expect(canvas).toHaveAccessibleDescription(/Delete 또는 Backspace/);
    expect(canvas).toHaveAccessibleDescription(/Shift.*10픽셀/);
    expect(canvas).toHaveAccessibleDescription(/크기 조절 핸들.*화살표 키/);
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), { clientX: 0, clientY: 0 });
    fireEvent.pointerUp(canvas, { clientX: 0, clientY: 0 });

    fireEvent.keyDown(canvas, { key: 'ArrowRight', shiftKey: true });

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch: { x: 10, y: 0 } },
      0,
    );
  });

  it('ignores keyboard movement until the active pointer gesture commits', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 31,
    });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 30, pointerId: 31 });

    fireEvent.keyDown(canvas, { key: 'ArrowRight', shiftKey: true });
    fireEvent.pointerUp(canvas, { clientX: 40, clientY: 30, pointerId: 31 });

    expect(api.execute).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch: { x: 30, y: 20 } },
      0,
    );
  });

  it('renders newline text as line-height-spaced tspans', () => {
    const document = rendererDocument();
    (document.nodes['component-label'] as TextNode).lineHeight = 28;
    (document.nodes['instance-1'] as InstanceNode).overrides['component-label'] = {
      text: '첫째 줄\n둘째 줄',
    };
    renderCanvas(document);

    const text = screen.getByTestId('node-component-label').querySelector('text');
    const lines = text?.querySelectorAll('tspan');
    expect(lines).toHaveLength(2);
    expect(lines?.[0]).toHaveTextContent('첫째 줄');
    expect(lines?.[1]).toHaveTextContent('둘째 줄');
    expect(lines?.[1]).toHaveAttribute('dy', '28');
  });

  it('captures the active pointer for the full gesture lifecycle', () => {
    const api = renderCanvas();
    const canvas = screen.getByLabelText('디자인 캔버스') as SVGSVGElement;
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    Object.assign(canvas, {
      setPointerCapture,
      releasePointerCapture,
      hasPointerCapture: () => true,
    });

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 7,
    });
    expect(setPointerCapture).toHaveBeenCalledWith(7);

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 30,
      clientY: 30,
      pointerId: 99,
    });
    expect(setPointerCapture).not.toHaveBeenCalledWith(99);
    fireEvent.pointerMove(canvas, { clientX: 80, clientY: 50, pointerId: 99 });
    fireEvent.pointerCancel(canvas, { pointerId: 99 });
    expect(useEditorStore.getState().transformPreview).toMatchObject({ x: 0, y: 0 });

    fireEvent.pointerUp(canvas, { clientX: 10, clientY: 10, pointerId: 7 });
    expect(releasePointerCapture).toHaveBeenCalledWith(7);

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 8,
    });
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 30, pointerId: 8 });
    fireEvent.pointerCancel(canvas, { pointerId: 8 });
    expect(releasePointerCapture).toHaveBeenCalledWith(8);
    expect(useEditorStore.getState().transformPreview).toBeNull();
    expect(api.execute).not.toHaveBeenCalled();
  });

  it('cancels transient preview when capture is lost or canvas unmounts', () => {
    const document = rectDocument();
    const api = fixtureApi(document);
    const view = render(
      <Canvas api={api} document={document} pageId="page-1" onMutationError={vi.fn()} />,
    );
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 21,
    });
    fireEvent.pointerMove(canvas, { clientX: 30, clientY: 20, pointerId: 21 });
    expect(useEditorStore.getState().transformPreview).not.toBeNull();
    fireEvent.lostPointerCapture(canvas, { pointerId: 21 });
    expect(useEditorStore.getState().transformPreview).toBeNull();
    expect(api.execute).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 22,
    });
    fireEvent.pointerMove(canvas, { clientX: 30, clientY: 20, pointerId: 22 });
    view.unmount();
    expect(useEditorStore.getState().transformPreview).toBeNull();
  });

  it('commits against the revision captured when the gesture started', () => {
    const initial = rectDocument();
    const api = fixtureApi(initial);
    const view = render(
      <Canvas
        api={api}
        document={initial}
        pageId="page-1"
        onMutationError={vi.fn()}
      />,
    );
    const canvas = screen.getByLabelText('디자인 캔버스');
    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 8,
    });

    const reloaded = structuredClone(initial);
    reloaded.revision = 1;
    view.rerender(
      <Canvas
        api={api}
        document={reloaded}
        pageId="page-1"
        onMutationError={vi.fn()}
      />,
    );
    fireEvent.pointerMove(canvas, { clientX: 40, clientY: 30, pointerId: 8 });
    fireEvent.pointerUp(canvas, { clientX: 40, clientY: 30, pointerId: 8 });

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch: { x: 30, y: 20 } },
      0,
    );
  });

  it('clears selection when an ancestor becomes hidden or locked', () => {
    const document = rectDocument();
    document.nodes['frame-1']!.locked = true;
    useEditorStore.setState({ selectedIds: ['rect-1'] });

    renderCanvas(document);

    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(screen.queryByTestId('selection-overlay')).not.toBeInTheDocument();
  });

  it('does not offer transform gestures inside a rotated coordinate system', () => {
    const document = rectDocument();
    document.nodes['frame-1']!.rotation = 15;
    const api = renderCanvas(document);
    const canvas = screen.getByLabelText('디자인 캔버스');

    fireEvent.pointerDown(screen.getByTestId('node-rect-1'), {
      clientX: 10,
      clientY: 10,
      pointerId: 9,
    });
    fireEvent.pointerMove(canvas, { clientX: 60, clientY: 40, pointerId: 9 });
    fireEvent.pointerUp(canvas, { clientX: 60, clientY: 40, pointerId: 9 });

    expect(useEditorStore.getState().selectedIds).toEqual(['rect-1']);
    expect(screen.queryByTestId('selection-overlay')).not.toBeInTheDocument();
    expect(screen.getByText('회전된 레이어의 이동과 크기 조절은 지원하지 않습니다.')).toBeInTheDocument();
    expect(api.execute).not.toHaveBeenCalled();
  });

  it.each(['Delete', 'Backspace'])('allows %s to delete a selection under rotation', (key) => {
    const document = rectDocument();
    document.nodes['frame-1']!.rotation = 15;
    useEditorStore.setState({ selectedIds: ['rect-1'] });
    const api = renderCanvas(document);

    fireEvent.keyDown(screen.getByLabelText('디자인 캔버스'), { key });

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'deleteNode', nodeId: 'rect-1' },
      0,
    );
  });
});
