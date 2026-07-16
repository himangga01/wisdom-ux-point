import { create } from 'zustand';

export type ActiveTool = 'select' | 'hand';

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
  activeTool: ActiveTool;
  viewport: Viewport;
  isPreviewOpen: boolean;
  transformPreview: TransformPreview | null;
  setSelectedIds(selectedIds: string[]): void;
  setActiveTool(activeTool: ActiveTool): void;
  setViewport(viewport: Viewport): void;
  setPreviewOpen(isPreviewOpen: boolean): void;
  setTransformPreview(transformPreview: TransformPreview | null): void;
}

export const initialEditorState = {
  selectedIds: [] as string[],
  activeTool: 'select' as const,
  viewport: { x: 96, y: 72, zoom: 1 },
  isPreviewOpen: false,
  transformPreview: null,
};

export const useEditorStore = create<EditorState>((set) => ({
  ...initialEditorState,
  setSelectedIds: (selectedIds) => set({ selectedIds: [...new Set(selectedIds)] }),
  setActiveTool: (activeTool) => set({ activeTool }),
  setViewport: (viewport) => set({ viewport }),
  setPreviewOpen: (isPreviewOpen) => set({ isPreviewOpen }),
  setTransformPreview: (transformPreview) => set({ transformPreview }),
}));

export function resetEditorStore(): void {
  useEditorStore.setState(initialEditorState);
}
