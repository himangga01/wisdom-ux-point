import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';

import { effectiveNodeRoot, resolveNodeResult } from '../model/components.js';
import { parentWorldTransformMatrix, worldPointToParent } from '../model/transforms.js';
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
  backgroundInert?: boolean;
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
      nodeIds: string[];
      start: Point;
      origins: TransformPreview[];
      zoom: number;
      pointerId: number;
      capturedRevision: number;
      captureTarget: SVGSVGElement | null;
    }
  | {
      kind: 'create';
      tool: 'frame' | 'rect' | 'ellipse' | 'text';
      pageId: string;
      parentId: string | null;
      start: Point;
      current: Point;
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

function previewFor(document: ProjectDocument, node: SceneNode): TransformPreview {
  const resolved = effectiveNodeRoot(document, node);
  return {
    nodeId: node.id,
    x: node.x,
    y: node.y,
    width: resolved.width,
    height: resolved.height,
  };
}

function worldGeometry(
  document: ProjectDocument,
  nodeId: string,
  previews: TransformPreview[],
): SelectionGeometry | null {
  const node = document.nodes[nodeId];
  if (node === undefined) return null;
  const resolved = effectiveNodeRoot(document, node);
  const preview = previews.find((candidate) => candidate.nodeId === nodeId);
  let x = preview?.x ?? node.x;
  let y = preview?.y ?? node.y;
  let parentId = node.parentId;
  const visited = new Set<string>();
  while (parentId !== null && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = document.nodes[parentId];
    if (parent === undefined) break;
    const parentPreview = previews.find((candidate) => candidate.nodeId === parent.id);
    x += parentPreview?.x ?? parent.x;
    y += parentPreview?.y ?? parent.y;
    parentId = parent.parentId;
  }
  return {
    x,
    y,
    width: preview?.width ?? resolved.width,
    height: preview?.height ?? resolved.height,
  };
}

function groupGeometry(
  document: ProjectDocument,
  nodeIds: string[],
  previews: TransformPreview[],
): SelectionGeometry | null {
  const geometries = nodeIds.flatMap((nodeId) => {
    const geometry = worldGeometry(document, nodeId, previews);
    return geometry === null ? [] : [geometry];
  });
  if (geometries.length === 0) return null;
  const left = Math.min(...geometries.map((geometry) => geometry.x));
  const top = Math.min(...geometries.map((geometry) => geometry.y));
  const right = Math.max(...geometries.map((geometry) => geometry.x + geometry.width));
  const bottom = Math.max(...geometries.map((geometry) => geometry.y + geometry.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function isAutoLayoutChild(document: ProjectDocument, node: SceneNode): boolean {
  if (node.parentId === null) return false;
  const parent = document.nodes[node.parentId];
  return (parent?.type === 'frame' || parent?.type === 'component') && parent.autoLayout !== null;
}

function isContainer(node: SceneNode | undefined): boolean {
  return node?.type === 'frame' || node?.type === 'component';
}

function reachableNodeIds(document: ProjectDocument, pageId: string): Set<string> {
  const reachable = new Set<string>();
  const pending = [...(document.pages[pageId]?.rootIds ?? [])];
  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || reachable.has(nodeId)) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    reachable.add(nodeId);
    pending.push(...node.children);
  }
  return reachable;
}

function topLevelSelection(document: ProjectDocument, nodeIds: string[]): string[] {
  const selected = new Set(nodeIds);
  return nodeIds.filter((nodeId) => {
    let parentId = document.nodes[nodeId]?.parentId ?? null;
    while (parentId !== null) {
      if (selected.has(parentId)) return false;
      parentId = document.nodes[parentId]?.parentId ?? null;
    }
    return true;
  });
}

let createdNodeSequence = 0;

function createNodeForTool(
  tool: 'frame' | 'rect' | 'ellipse' | 'text',
  parentId: string | null,
  geometry: SelectionGeometry,
): SceneNode {
  createdNodeSequence += 1;
  const id = `local-${tool}-${Date.now().toString(36)}-${createdNodeSequence.toString(36)}`;
  const base = {
    id,
    type: tool,
    name: tool === 'frame' ? 'Frame' : tool === 'rect' ? 'Rectangle' : tool === 'ellipse' ? 'Ellipse' : 'Text',
    parentId,
    children: [] as string[],
    x: geometry.x,
    y: geometry.y,
    width: geometry.width,
    height: geometry.height,
    rotation: 0,
    visible: true,
    locked: false,
    opacity: 1,
    fill: tool === 'text' ? '#1f2937' : tool === 'frame' ? '#ffffff' : '#7c5cff',
    stroke: tool === 'frame' ? '#d7d9e0' : '',
    strokeWidth: tool === 'frame' ? 1 : 0,
    cornerRadius: tool === 'frame' || tool === 'rect' ? 8 : 0,
    horizontalSizing: 'fixed' as const,
    verticalSizing: 'fixed' as const,
  };
  if (tool === 'frame') return { ...base, type: 'frame', autoLayout: null, clipContent: true };
  if (tool === 'text') {
    return {
      ...base,
      type: 'text',
      text: '텍스트',
      fontFamily: 'Inter, Pretendard, sans-serif',
      fontSize: 16,
      fontWeight: 400,
      lineHeight: 24,
      textAlign: 'left',
    };
  }
  return tool === 'ellipse' ? { ...base, type: 'ellipse' } : { ...base, type: 'rect' };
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
  backgroundInert = false,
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
  const transformPreviews = useEditorStore((state) => state.transformPreviews);
  const fitRequest = useEditorStore((state) => state.fitRequest);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
  const setViewport = useEditorStore((state) => state.setViewport);
  const setTransformPreview = useEditorStore((state) => state.setTransformPreview);
  const setTransformPreviews = useEditorStore((state) => state.setTransformPreviews);
  const setActiveTool = useEditorStore((state) => state.setActiveTool);
  const gesture = useRef<Gesture | null>(null);
  const canvasRef = useRef<SVGSVGElement>(null);
  const spacePressed = useRef(false);
  const [creationPreview, setCreationPreview] = useState<(
    SelectionGeometry & { parentId: string | null }
  ) | null>(null);

  const page = document.pages[pageId];
  const rootResults = useMemo(
    () => (page?.rootIds ?? []).map((id) => resolveNodeResult(document, id)),
    [document, page?.rootIds],
  );
  const roots = rootResults.map((result) => result.node);
  const hasComponentLimit = rootResults.some((result) => !result.ok);
  const pageNodeIds = useMemo(() => reachableNodeIds(document, pageId), [document, pageId]);
  const selectedId = selectedIds.length === 1 ? selectedIds[0] : undefined;
  const selectedNode = selectedId !== undefined && pageNodeIds.has(selectedId) &&
    isNodeEffectivelyInteractive(document, selectedId)
    ? document.nodes[selectedId]
    : undefined;
  const selectedNodes = selectedIds.flatMap((nodeId) => {
    const node = document.nodes[nodeId];
    return node === undefined || !pageNodeIds.has(nodeId) ||
      !isNodeEffectivelyInteractive(document, nodeId) ? [] : [node];
  });
  const transformNodeIds = topLevelSelection(document, selectedNodes.map((node) => node.id));
  const transformNodes = transformNodeIds.flatMap((nodeId) => {
    const node = document.nodes[nodeId];
    return node === undefined ? [] : [node];
  });
  const hasUnsupportedRotation = transformNodes.some((node) =>
    hasRotatedCoordinateSystem(document, node.id));
  const hasAutoLayoutSelection = transformNodes.some((node) => isAutoLayoutChild(document, node));
  const selectionGeometry = hasUnsupportedRotation
    ? null
    : groupGeometry(document, transformNodeIds, transformPreviews);

  useEffect(() => {
    if (fitRequest === 0 || selectionGeometry === null) return;
    const bounds = canvasRef.current?.getBoundingClientRect();
    const width = bounds?.width && bounds.width > 0 ? bounds.width : 800;
    const height = bounds?.height && bounds.height > 0 ? bounds.height : 600;
    const padding = 64;
    const zoom = Math.min(
      8,
      Math.max(0.1, Math.min(
        (width - padding * 2) / Math.max(1, selectionGeometry.width),
        (height - padding * 2) / Math.max(1, selectionGeometry.height),
      )),
    );
    setViewport({
      x: width / 2 - (selectionGeometry.x + selectionGeometry.width / 2) * zoom,
      y: height / 2 - (selectionGeometry.y + selectionGeometry.height / 2) * zoom,
      zoom,
    });
  // A monotonically increasing request deliberately triggers this calculation.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitRequest]);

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
    setCreationPreview(null);
  }, []);

  useEffect(() => {
    const validSelection = selectedIds.filter((id) => {
      return pageNodeIds.has(id) && isNodeEffectivelyInteractive(document, id);
    });
    if (validSelection.length !== selectedIds.length) setSelectedIds(validSelection);
  }, [document, pageNodeIds, selectedIds, setSelectedIds]);

  const canvasPoint = (event: ReactPointerEvent<SVGElement>): Point => {
    const bounds = canvasRef.current?.getBoundingClientRect();
    return {
      x: (event.clientX - (bounds?.left ?? 0) - viewport.x) / viewport.zoom,
      y: (event.clientY - (bounds?.top ?? 0) - viewport.y) / viewport.zoom,
    };
  };

  const beginCreation = (
    event: ReactPointerEvent<SVGElement>,
    targetNodeId?: string,
  ): void => {
    if (
      activeTool !== 'frame' && activeTool !== 'rect' &&
      activeTool !== 'ellipse' && activeTool !== 'text'
    ) return;
    if (event.button !== 0 || mutationDisabled || gesture.current !== null) return;
    event.preventDefault();
    event.stopPropagation();
    const target = targetNodeId === undefined ? undefined : document.nodes[targetNodeId];
    const parentId = isContainer(target)
      ? target!.id
      : isContainer(target?.parentId === null || target?.parentId === undefined
        ? undefined
        : document.nodes[target.parentId])
        ? target!.parentId
        : null;
    const start = worldPointToParent(document, parentId, canvasPoint(event));
    const captureTarget = capturePointer(event.currentTarget, event.pointerId);
    gesture.current = {
      kind: 'create',
      tool: activeTool,
      pageId,
      parentId,
      start,
      current: start,
      zoom: viewport.zoom,
      pointerId: event.pointerId,
      capturedRevision: document.revision,
      captureTarget,
    };
    setCreationPreview({ x: start.x, y: start.y, width: 0, height: 0, parentId });
  };

  const beginNodeGesture = (
    nodeId: string,
    event: ReactPointerEvent<SVGGElement>,
  ): void => {
    if (gesture.current !== null) return;
    if (activeTool !== 'select' && activeTool !== 'hand') {
      beginCreation(event, nodeId);
      return;
    }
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

    const nextSelection = isSelected && selectedIds.length > 1 ? selectedIds : [nodeId];
    const movingIds = topLevelSelection(document, nextSelection);
    setSelectedIds(nextSelection);
    canvasRef.current?.focus();
    if (mutationDisabled) return;
    const movingNodes = movingIds.flatMap((movingId) => {
      const movingNode = document.nodes[movingId];
      return movingNode === undefined ? [] : [movingNode];
    });
    if (
      movingNodes.some((movingNode) =>
        !isNodeEffectivelyInteractive(document, movingNode.id) ||
        hasRotatedCoordinateSystem(document, movingNode.id) ||
        isAutoLayoutChild(document, movingNode))
    ) return;
    const origins = movingNodes.map((movingNode) => previewFor(document, movingNode));
    setTransformPreviews(origins);
    const captureTarget = capturePointer(event.currentTarget, event.pointerId);
    gesture.current = {
      kind: 'drag',
      nodeIds: movingIds,
      start: { x: event.clientX, y: event.clientY },
      origins,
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
    const origin = previewFor(document, selectedNode);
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
    if (
      event.button === 0 &&
      activeTool !== 'select' &&
      activeTool !== 'hand' &&
      isCanvasBackground(event.target, event.currentTarget)
    ) {
      beginCreation(event);
      return;
    }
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
    if (current.kind === 'create') {
      const point = worldPointToParent(document, current.parentId, canvasPoint(event));
      current.current = point;
      setCreationPreview({
        x: Math.min(current.start.x, point.x),
        y: Math.min(current.start.y, point.y),
        width: Math.abs(point.x - current.start.x),
        height: Math.abs(point.y - current.start.y),
        parentId: current.parentId,
      });
      return;
    }
    const worldDx = dx / current.zoom;
    const worldDy = dy / current.zoom;
    if (current.kind === 'drag') {
      setTransformPreviews(current.origins.map((origin) => ({
        ...origin,
        x: origin.x + worldDx,
        y: origin.y + worldDy,
      })));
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
    if (current.kind === 'create') {
      const draggedWidth = Math.abs(current.current.x - current.start.x);
      const draggedHeight = Math.abs(current.current.y - current.start.y);
      const wasDragged = draggedWidth >= 3 || draggedHeight >= 3;
      const defaults = current.tool === 'frame'
        ? { width: 320, height: 240 }
        : current.tool === 'text'
          ? { width: 160, height: 32 }
          : { width: 120, height: 80 };
      const localGeometry = wasDragged
        ? {
            x: Math.min(current.start.x, current.current.x),
            y: Math.min(current.start.y, current.current.y),
            width: Math.max(1, Math.abs(current.current.x - current.start.x)),
            height: Math.max(1, Math.abs(current.current.y - current.start.y)),
          }
        : { x: current.start.x, y: current.start.y, ...defaults };
      const node = createNodeForTool(current.tool, current.parentId, localGeometry);
      setCreationPreview(null);
      setSelectedIds([node.id]);
      setActiveTool('select');
      const command: DocumentCommand = {
        type: 'createNode',
        pageId: current.pageId,
        node,
      };
      if (executeCommand !== undefined) {
        executeCommand(command, current.capturedRevision);
      } else {
        void api.execute(command, current.capturedRevision).catch(onMutationError);
      }
      return;
    }
    const previews = useEditorStore.getState().transformPreviews;
    setTransformPreviews([]);
    let command: DocumentCommand;
    if (current.kind === 'drag') {
      const operations = current.origins.flatMap((origin) => {
        const preview = previews.find((candidate) => candidate.nodeId === origin.nodeId);
        return preview === undefined || !hasTransformChanged(origin, preview) ? [] : [{
          type: 'updateNode' as const,
          nodeId: origin.nodeId,
          patch: { x: preview.x, y: preview.y },
        }];
      });
      if (operations.length === 0) return;
      command = operations.length === 1 ? operations[0]! : { type: 'batch', operations };
    } else {
      const preview = previews.find((candidate) => candidate.nodeId === current.nodeId);
      if (preview === undefined || !hasTransformChanged(current.origin, preview)) return;
      command = {
        type: 'updateNode',
        nodeId: current.nodeId,
        patch: selectedNode?.type === 'instance'
          ? {
              x: preview.x,
              y: preview.y,
              rootOverrides: {
                ...selectedNode.rootOverrides,
                width: preview.width,
                height: preview.height,
              },
            }
          : { x: preview.x, y: preview.y, width: preview.width, height: preview.height },
      };
    }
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
      transformNodes.length === 0 ||
      hasUnsupportedRotation ||
      hasAutoLayoutSelection ||
      mutationDisabled ||
      gesture.current !== null
    ) return;
    event.preventDefault();
    const multiplier = event.shiftKey ? 10 : 1;
    const operations = transformNodes.map((node) => ({
      type: 'updateNode' as const,
      nodeId: node.id,
      patch: {
        x: node.x + offset.x * multiplier,
        y: node.y + offset.y * multiplier,
      },
    }));
    const command: DocumentCommand = operations.length === 1
      ? operations[0]!
      : { type: 'batch', operations };
    if (executeCommand !== undefined) {
      executeCommand(command, document.revision);
    } else {
      void api.execute(command, document.revision).catch(onMutationError);
    }
  };

  const deleteSelection = (event: ReactKeyboardEvent<SVGSVGElement>): void => {
    if (
      (event.key !== 'Delete' && event.key !== 'Backspace') ||
      mutationDisabled ||
      gesture.current !== null
    ) return;
    const editableIds = selectedNodes
      .filter((node) => !selectedIds.some((candidateId) => {
        if (candidateId === node.id) return false;
        let parentId = node.parentId;
        while (parentId !== null) {
          if (parentId === candidateId) return true;
          parentId = document.nodes[parentId]?.parentId ?? null;
        }
        return false;
      }))
      .map((node) => node.id);
    if (editableIds.length === 0) return;
    event.preventDefault();
    const operations = editableIds.map((nodeId) => ({
      type: 'deleteNode' as const,
      nodeId,
    }));
    const command: DocumentCommand = operations.length === 1
      ? operations[0]!
      : { type: 'batch', operations };
    setSelectedIds([]);
    if (executeCommand !== undefined) executeCommand(command, document.revision);
    else void api.execute(command, document.revision).catch(onMutationError);
  };

  const handleCanvasKeyDown = (event: ReactKeyboardEvent<SVGSVGElement>): void => {
    deleteSelection(event);
    if (!event.defaultPrevented) sendKeyboardMove(event);
  };

  const resizeByKeyboard = (
    handle: ResizeHandle,
    event: ReactKeyboardEvent<SVGRectElement>,
  ): void => {
    if (selectedNode === undefined || mutationDisabled || hasUnsupportedRotation) return;
    const offset: Partial<Record<string, Point>> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: -1 },
      ArrowDown: { x: 0, y: 1 },
    };
    const delta = offset[event.key];
    if (delta === undefined) return;
    event.preventDefault();
    const multiplier = event.shiftKey ? 10 : 1;
    const origin = previewFor(document, selectedNode);
    const preview = resizedPreview(
      origin,
      handle,
      delta.x * multiplier,
      delta.y * multiplier,
    );
    const command: DocumentCommand = {
      type: 'updateNode',
      nodeId: selectedNode.id,
      patch: selectedNode.type === 'instance'
        ? {
            x: preview.x,
            y: preview.y,
            rootOverrides: {
              ...selectedNode.rootOverrides,
              width: preview.width,
              height: preview.height,
            },
          }
        : {
            x: preview.x,
            y: preview.y,
            width: preview.width,
            height: preview.height,
          },
    };
    if (executeCommand !== undefined) executeCommand(command, document.revision);
    else void api.execute(command, document.revision).catch(onMutationError);
  };

  const cancelGesture = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const current = gesture.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    releasePointer(current);
    gesture.current = null;
    setTransformPreview(null);
    setCreationPreview(null);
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
    <main className="canvas-panel" inert={backgroundInert}>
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
        onKeyDown={handleCanvasKeyDown}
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
              previews={transformPreviews}
              renderPath={`root-${index}`}
              onNodePointerDown={beginNodeGesture}
            />
          ))}
          {selectionGeometry !== null && selectedNodes.length > 0 && (
            <SelectionOverlay
              geometry={selectionGeometry}
              zoom={viewport.zoom}
              onHandlePointerDown={beginResize}
              onHandleKeyDown={resizeByKeyboard}
              selectionCount={selectedNodes.length}
            />
          )}
          {creationPreview !== null && (
            <g transform={parentWorldTransformMatrix(document, creationPreview.parentId)}>
              <rect
                data-testid="creation-preview"
                className="creation-preview"
                x={creationPreview.x}
                y={creationPreview.y}
                width={creationPreview.width}
                height={creationPreview.height}
                pointerEvents="none"
              />
            </g>
          )}
        </g>
      </svg>
      <p id="canvas-keyboard-instructions" className="sr-only">
        레이어를 선택한 뒤 화살표 키로 선택한 레이어를 이동합니다. Shift와 함께 누르면 10픽셀 이동합니다.
        선택한 레이어는 Delete 또는 Backspace 키로 삭제합니다. 크기 조절 핸들에 초점을 둔 뒤 화살표 키로 크기를 조절할 수 있습니다.
      </p>
      <div className="canvas-status" aria-hidden="true">
        <span>{page?.name ?? '빈 페이지'}</span>
        <span>{Math.round(viewport.zoom * 100)}%</span>
      </div>
      {hasComponentLimit && (
        <div className="canvas-warning" role="status">
          컴포넌트 확장이 안전 한도를 초과해 간단히 표시됩니다.
        </div>
      )}
      {!hasComponentLimit && hasUnsupportedRotation && (
        <div className="canvas-warning" role="status">
          회전된 레이어의 이동과 크기 조절은 지원하지 않습니다.
        </div>
      )}
      {!hasComponentLimit && !hasUnsupportedRotation && hasAutoLayoutSelection && (
        <div className="canvas-warning" role="status">
          Auto layout 자식은 캔버스에서 직접 이동할 수 없습니다. 레이어 순서 또는 Auto layout 설정을 사용하세요.
        </div>
      )}
    </main>
  );
}
