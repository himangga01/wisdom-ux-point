import { create } from 'zustand';

import type { ProjectDocument, SceneNode } from '../model/types.js';

export type ActiveTool = 'select' | 'hand' | 'frame' | 'rect' | 'ellipse' | 'text';

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export interface TransformPreview {
  nodeId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface EditorState {
  selectedIds: string[];
  activePageId: string | null;
  activeTool: ActiveTool;
  viewport: Viewport;
  isPreviewOpen: boolean;
  transformPreview: TransformPreview | null;
  transformPreviews: TransformPreview[];
  fitRequest: number;
  setSelectedIds(selectedIds: string[]): void;
  setActivePageId(activePageId: string | null): void;
  setActiveTool(activeTool: ActiveTool): void;
  setViewport(viewport: Viewport): void;
  setPreviewOpen(isPreviewOpen: boolean): void;
  setTransformPreview(transformPreview: TransformPreview | null): void;
  setTransformPreviews(transformPreviews: TransformPreview[]): void;
  requestFitToSelection(): void;
}

export const initialEditorState = {
  selectedIds: [] as string[],
  activePageId: null as string | null,
  activeTool: 'select' as const,
  viewport: { x: 96, y: 72, zoom: 1 },
  isPreviewOpen: false,
  transformPreview: null,
  transformPreviews: [] as TransformPreview[],
  fitRequest: 0,
};

export const useEditorStore = create<EditorState>((set) => ({
  ...initialEditorState,
  setSelectedIds: (selectedIds) => set({ selectedIds: [...new Set(selectedIds)] }),
  setActivePageId: (activePageId) => set({ activePageId }),
  setActiveTool: (activeTool) => set({ activeTool }),
  setViewport: (viewport) => set({ viewport }),
  setPreviewOpen: (isPreviewOpen) => set({ isPreviewOpen }),
  setTransformPreview: (transformPreview) => set({
    transformPreview,
    transformPreviews: transformPreview === null ? [] : [transformPreview],
  }),
  setTransformPreviews: (transformPreviews) => set({
    transformPreviews,
    transformPreview: transformPreviews[0] ?? null,
  }),
  requestFitToSelection: () => set((state) => ({ fitRequest: state.fitRequest + 1 })),
}));

export function resetEditorStore(): void {
  useEditorStore.setState(initialEditorState);
}

export function isNodeEffectivelyInteractive(
  document: ProjectDocument,
  nodeId: string,
): boolean {
  let currentId: string | null = nodeId;
  const visited = new Set<string>();
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node: SceneNode | undefined = document.nodes[currentId];
    if (node === undefined || !node.visible || node.locked) return false;
    currentId = node.parentId;
  }
  return currentId === null;
}

export function hasRotatedCoordinateSystem(
  document: ProjectDocument,
  nodeId: string,
): boolean {
  let currentId: string | null = nodeId;
  const visited = new Set<string>();
  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const node: SceneNode | undefined = document.nodes[currentId];
    if (node === undefined) return false;
    if (node.rotation % 360 !== 0) return true;
    currentId = node.parentId;
  }
  return false;
}
