import {
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';

import { resolveNode } from '../model/components.js';
import type { ProjectDocument, SceneNode } from '../model/types.js';
import type { DocumentCommand } from '../model/types.js';
import type { ApiClient } from './api.js';
import { NodeView } from './NodeView.js';
import {
  SelectionOverlay,
  type ResizeHandle,
  type SelectionGeometry,
} from './SelectionOverlay.js';
import {
  hasRotatedCoordinateSystem,
  isNodeEffectivelyInteractive,
  useEditorStore,
  type TransformPreview,
  type Viewport,
} from './store.js';

export interface CanvasProps {
  api: ApiClient;
  document: ProjectDocument;
  pageId: string;
  mutationDisabled?: boolean;
  executeCommand?(command: DocumentCommand, capturedRevision: number): void;
  onMutationError(error: unknown): void;
}

interface Point {
  x: number;
  y: number;
}

type Gesture =
  | {
      kind: 'drag';
      nodeId: string;
      start: Point;
      origin: TransformPreview;
      zoom: number;
      pointerId: number;
      capturedRevision: number;
      captureTarget: SVGSVGElement | null;
    }
  | {
      kind: 'resize';
      nodeId: string;
      handle: ResizeHandle;
      start: Point;
      origin: TransformPreview;
      zoom: number;
      pointerId: number;
      capturedRevision: number;
      captureTarget: SVGSVGElement | null;
    }
  | {
      kind: 'pan';
      start: Point;
      origin: Viewport;
      pointerId: number;
      captureTarget: SVGSVGElement | null;
    };

function previewFor(node: SceneNode): TransformPreview {
  return {
    nodeId: node.id,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
  };
}

function worldGeometry(
  document: ProjectDocument,
  nodeId: string,
  preview: TransformPreview | null,
): SelectionGeometry | null {
  const node = document.nodes[nodeId];
  if (node === undefined) return null;
  const geometry = preview?.nodeId === nodeId ? preview : node;
  let x = geometry.x;
  let y = geometry.y;
  let parentId = node.parentId;
  const visited = new Set<string>();
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = document.nodes[parentId];
    if (parent === undefined) break;
    x += parent.x;
    y += parent.y;
    parentId = parent.parentId;
  }
  return { x, y, width: geometry.width, height: geometry.height };
}

function resizedPreview(
  origin: TransformPreview,
  handle: ResizeHandle,
  dx: number,
  dy: number,
): TransformPreview {
  const minimum = 1;
  let { x, y, width, height } = origin;
  if (handle.includes('w')) {
    width = Math.max(minimum, origin.width - dx);
    x = origin.x + origin.width - width;
  }
  if (handle.includes('e')) width = Math.max(minimum, origin.width + dx);
  if (handle.includes('n')) {
    height = Math.max(minimum, origin.height - dy);
    y = origin.y + origin.height - height;
  }
  if (handle.includes('s')) height = Math.max(minimum, origin.height + dy);
  return { nodeId: origin.nodeId, x, y, width, height };
}

function hasTransformChanged(origin: TransformPreview, preview: TransformPreview): boolean {
  return (
    origin.x !== preview.x ||
    origin.y !== preview.y ||
    origin.width !== preview.width ||
    origin.height !== preview.height
  );
}

function isCanvasBackground(target: EventTarget | null, canvas: SVGSVGElement): boolean {
  return target === canvas || (
    target instanceof Element && target.getAttribute('data-canvas-background') === 'true'
  );
}

function svgCanvasFor(element: SVGElement): SVGSVGElement | null {
  return element instanceof SVGSVGElement ? element : element.ownerSVGElement;
}

function capturePointer(element: SVGElement, pointerId: number): SVGSVGElement | null {
  const canvas = svgCanvasFor(element);
  try {
    canvas?.setPointerCapture(pointerId);
  } catch {
    return null;
  }
  return canvas;
}

function releasePointer(current: Gesture): void {
  const canvas = current.captureTarget;
  if (canvas === null) return;
  try {
    if (!canvas.hasPointerCapture(pointerIdFor(current))) return;
    canvas.releasePointerCapture(pointerIdFor(current));
  } catch {
    // Pointer capture may already have been released by the browser.
  }
}

function pointerIdFor(current: Gesture): number {
  return current.pointerId;
}

export function Canvas({
  api,
  document,
  pageId,
  mutationDisabled = false,
  executeCommand,
  onMutationError,
}: CanvasProps) {
  const selectedIds = useEditorStore((state) => state.selectedIds);
  const activeTool = useEditorStore((state) => state.activeTool);
  const viewport = useEditorStore((state) => state.viewport);
  const transformPreview = useEditorStore((state) => state.transformPreview);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
  const setViewport = useEditorStore((state) => state.setViewport);
  const setTransformPreview = useEditorStore((state) => state.setTransformPreview);
  const gesture = useRef<Gesture | null>(null);
  const canvasRef = useRef<SVGSVGElement>(null);
  const spacePressed = useRef(false);

  const page = document.pages[pageId];
  const roots = useMemo(
    () => (page?.rootIds ?? []).map((id) => resolveNode(document, id)),
    [document, page?.rootIds],
  );
  const selectedId = selectedIds.length === 1 ? selectedIds[0] : undefined;
  const selectedNode = selectedId !== undefined && isNodeEffectivelyInteractive(document, selectedId)
    ? document.nodes[selectedId]
    : undefined;
  const hasUnsupportedRotation = selectedNode !== undefined &&
    hasRotatedCoordinateSystem(document, selectedNode.id);
  const selectionGeometry = selectedNode === undefined || hasUnsupportedRotation
    ? null
    : worldGeometry(document, selectedNode.id, transformPreview);

  useEffect(() => {
    const keyDown = (event: KeyboardEvent): void => {
      const isInterfaceControl = event.target instanceof Element &&
        event.target.closest('button, input, textarea, select, [contenteditable="true"]') !== null;
      if (event.code === 'Space' && !isInterfaceControl) {
        spacePressed.current = true;
        event.preventDefault();
      }
    };
    const keyUp = (event: KeyboardEvent): void => {
      if (event.code === 'Space') spacePressed.current = false;
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('keyup', keyUp);
    return () => {
      window.removeEventListener('keydown', keyDown);
      window.removeEventListener('keyup', keyUp);
    };
  }, []);

  useEffect(() => () => {
    const current = gesture.current;
    gesture.current = null;
    if (current !== null) releasePointer(current);
    useEditorStore.getState().setTransformPreview(null);
  }, []);

  useEffect(() => {
    const validSelection = selectedIds.filter((id) => {
      return isNodeEffectivelyInteractive(document, id);
    });
    if (validSelection.length !== selectedIds.length) setSelectedIds(validSelection);
  }, [document, selectedIds, setSelectedIds]);

  const beginNodeGesture = (
    nodeId: string,
    event: ReactPointerEvent<SVGGElement>,
  ): void => {
    if (gesture.current !== null) return;
    if (event.button !== 0 || activeTool === 'hand' || spacePressed.current) return;
    event.stopPropagation();
    const node = document.nodes[nodeId];
    if (node === undefined || !isNodeEffectivelyInteractive(document, nodeId)) return;

    const isSelected = selectedIds.includes(nodeId);
    if (event.shiftKey) {
      setSelectedIds(
        isSelected ? selectedIds.filter((id) => id !== nodeId) : [...selectedIds, nodeId],
      );
      return;
    }

    setSelectedIds([nodeId]);
    canvasRef.current?.focus();
    if (mutationDisabled) return;
    if (hasRotatedCoordinateSystem(document, nodeId)) return;
    const origin = previewFor(node);
    setTransformPreview(origin);
    const captureTarget = capturePointer(event.currentTarget, event.pointerId);
    gesture.current = {
      kind: 'drag',
      nodeId,
      start: { x: event.clientX, y: event.clientY },
      origin,
      zoom: viewport.zoom,
      pointerId: event.pointerId,
      capturedRevision: document.revision,
      captureTarget,
    };
  };

  const beginResize = (
    handle: ResizeHandle,
    event: ReactPointerEvent<SVGRectElement>,
  ): void => {
    if (gesture.current !== null) return;
    if (event.button !== 0 || mutationDisabled) return;
    event.preventDefault();
    event.stopPropagation();
    if (selectedNode === undefined) return;
    const origin = previewFor(selectedNode);
    setTransformPreview(origin);
    const captureTarget = capturePointer(event.currentTarget, event.pointerId);
    gesture.current = {
      kind: 'resize',
      nodeId: selectedNode.id,
      handle,
      start: { x: event.clientX, y: event.clientY },
      origin,
      zoom: viewport.zoom,
      pointerId: event.pointerId,
      capturedRevision: document.revision,
      captureTarget,
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<SVGSVGElement>): void => {
    if (gesture.current !== null) return;
    const shouldPan = event.button === 1 || (
      event.button === 0 && (activeTool === 'hand' || spacePressed.current)
    );
    if (shouldPan) {
      event.preventDefault();
      const captureTarget = capturePointer(event.currentTarget, event.pointerId);
      gesture.current = {
        kind: 'pan',
        start: { x: event.clientX, y: event.clientY },
        origin: viewport,
        pointerId: event.pointerId,
        captureTarget,
      };
      return;
    }
    if (event.button === 0 && isCanvasBackground(event.target, event.currentTarget)) {
      setSelectedIds([]);
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const current = gesture.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    const dx = event.clientX - current.start.x;
    const dy = event.clientY - current.start.y;
    if (current.kind === 'pan') {
      setViewport({
        x: current.origin.x + dx,
        y: current.origin.y + dy,
        zoom: current.origin.zoom,
      });
      return;
    }
    const worldDx = dx / current.zoom;
    const worldDy = dy / current.zoom;
    if (current.kind === 'drag') {
      setTransformPreview({
        ...current.origin,
        x: current.origin.x + worldDx,
        y: current.origin.y + worldDy,
      });
      return;
    }
    setTransformPreview(resizedPreview(current.origin, current.handle, worldDx, worldDy));
  };

  const finishGesture = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const current = gesture.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    gesture.current = null;
    releasePointer(current);
    if (current.kind === 'pan') return;
    const preview = useEditorStore.getState().transformPreview;
    setTransformPreview(null);
    if (preview === null || !hasTransformChanged(current.origin, preview)) return;
    const patch = current.kind === 'drag'
      ? { x: preview.x, y: preview.y }
      : { x: preview.x, y: preview.y, width: preview.width, height: preview.height };
    const command: DocumentCommand = {
      type: 'updateNode', nodeId: current.nodeId, patch,
    };
    if (executeCommand !== undefined) {
      executeCommand(command, current.capturedRevision);
    } else {
      void api.execute(command, current.capturedRevision).catch(onMutationError);
    }
  };

  const sendKeyboardMove = (event: ReactKeyboardEvent<SVGSVGElement>): void => {
    const offsets: Partial<Record<string, Point>> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: -1 },
      ArrowDown: { x: 0, y: 1 },
    };
    const offset = offsets[event.key];
    if (
      offset === undefined ||
      selectedNode === undefined ||
      hasUnsupportedRotation ||
      mutationDisabled ||
      gesture.current !== null
    ) return;
    event.preventDefault();
    const multiplier = event.shiftKey ? 10 : 1;
    const command: DocumentCommand = {
      type: 'updateNode',
      nodeId: selectedNode.id,
      patch: {
        x: selectedNode.x + offset.x * multiplier,
        y: selectedNode.y + offset.y * multiplier,
      },
    };
    if (executeCommand !== undefined) {
      executeCommand(command, document.revision);
    } else {
      void api.execute(command, document.revision).catch(onMutationError);
    }
  };

  const cancelGesture = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const current = gesture.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    releasePointer(current);
    gesture.current = null;
    setTransformPreview(null);
  };

  const handleWheel = (event: ReactWheelEvent<SVGSVGElement>): void => {
    event.preventDefault();
    const bounds = event.currentTarget.getBoundingClientRect();
    const pointerX = event.clientX - bounds.left;
    const pointerY = event.clientY - bounds.top;
    const worldX = (pointerX - viewport.x) / viewport.zoom;
    const worldY = (pointerY - viewport.y) / viewport.zoom;
    const zoom = Math.min(8, Math.max(0.1, viewport.zoom * Math.exp(-event.deltaY * 0.0015)));
    setViewport({
      x: pointerX - worldX * zoom,
      y: pointerY - worldY * zoom,
      zoom,
    });
  };

  return (
    <main className="canvas-panel">
      <svg
        ref={canvasRef}
        className={`design-canvas tool-${activeTool}`}
        aria-label="디자인 캔버스"
        aria-describedby="canvas-keyboard-instructions"
        tabIndex={0}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishGesture}
        onPointerCancel={cancelGesture}
        onLostPointerCapture={cancelGesture}
        onKeyDown={sendKeyboardMove}
        onWheel={handleWheel}
      >
        <defs>
          <pattern id="canvas-grid" width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.8" fill="rgba(255,255,255,.08)" />
          </pattern>
          <filter id="frame-shadow" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="16" stdDeviation="20" floodColor="#000000" floodOpacity=".28" />
          </filter>
        </defs>
        <rect
          data-canvas-background="true"
          width="100%"
          height="100%"
          fill="url(#canvas-grid)"
        />
        <g transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.zoom})`}>
          {roots.map((root, index) => (
            <NodeView
              key={root.id}
              document={document}
              node={root}
              preview={transformPreview}
              renderPath={`root-${index}`}
              onNodePointerDown={beginNodeGesture}
            />
          ))}
          {selectionGeometry !== null && selectedNode !== undefined && (
            <SelectionOverlay
              geometry={selectionGeometry}
              zoom={viewport.zoom}
              onHandlePointerDown={beginResize}
            />
          )}
        </g>
      </svg>
      <p id="canvas-keyboard-instructions" className="sr-only">
        레이어를 선택한 뒤 화살표 키로 선택한 레이어를 이동합니다. Shift와 함께 누르면 10픽셀 이동합니다.
      </p>
      <div className="canvas-status" aria-hidden="true">
        <span>{page?.name ?? '빈 페이지'}</span>
        <span>{Math.round(viewport.zoom * 100)}%</span>
      </div>
      {hasUnsupportedRotation && (
        <div className="canvas-warning" role="status">
          회전된 레이어의 이동과 크기 조절은 지원하지 않습니다.
        </div>
      )}
    </main>
  );
}
