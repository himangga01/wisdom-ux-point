import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DocumentCommand, ProjectDocument } from '../model/types.js';
import type { ApiClient } from './api.js';
import { Canvas } from './Canvas.js';
import { LayersPanel } from './LayersPanel.js';
import { Preview } from './Preview.js';
import { PropertiesPanel } from './PropertiesPanel.js';
import { Toolbar } from './Toolbar.js';
import { useEditorStore } from './store.js';

export interface AppProps {
  api: ApiClient;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '서비스와 연결하지 못했습니다.';
}

export function App({ api }: AppProps) {
  const [document, setDocument] = useState<ProjectDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isMutationPending, setMutationPending] = useState(false);
  const activePageId = useEditorStore((state) => state.activePageId);
  const selectedIds = useEditorStore((state) => state.selectedIds);
  const isPreviewOpen = useEditorStore((state) => state.isPreviewOpen);
  const setActivePageId = useEditorStore((state) => state.setActivePageId);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
  const setPreviewOpen = useEditorStore((state) => state.setPreviewOpen);
  const documentRef = useRef<ProjectDocument | null>(null);
  const mutationTail = useRef<Promise<void>>(Promise.resolve());
  const mutationPendingRef = useRef(false);

  const acceptDocument = useCallback((nextDocument: ProjectDocument): void => {
    if (
      documentRef.current !== null &&
      documentRef.current.revision > nextDocument.revision
    ) {
      return;
    }
    documentRef.current = nextDocument;
    setDocument((currentDocument) => {
      if (
        currentDocument !== null &&
        currentDocument.revision > nextDocument.revision
      ) {
        return currentDocument;
      }
      return nextDocument;
    });
  }, []);

  const reload = useCallback(async (): Promise<ProjectDocument | null> => {
    try {
      const nextDocument = await api.getDocument();
      acceptDocument(nextDocument);
      setError(null);
      return nextDocument;
    } catch (nextError) {
      setError(errorMessage(nextError));
      return null;
    }
  }, [acceptDocument, api]);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const nextDocument = await api.getDocument();
        if (active) {
          acceptDocument(nextDocument);
          setError(null);
        }
      } catch (nextError) {
        if (active) setError(errorMessage(nextError));
      }
    };
    void load();
    const unsubscribe = api.subscribeRevisions(() => {
      if (active) void load();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [acceptDocument, api]);

  const pageId = useMemo(() => {
    if (document === null) return '';
    return activePageId !== null && document.pages[activePageId] !== undefined
      ? activePageId
      : document.pageOrder[0] ?? '';
  }, [activePageId, document]);

  useEffect(() => {
    if (document === null) return;
    if (activePageId !== null && document.pages[activePageId] !== undefined) return;
    setActivePageId(document.pageOrder[0] ?? null);
    setSelectedIds([]);
  }, [activePageId, document, setActivePageId, setSelectedIds]);

  const selectPage = useCallback((nextPageId: string): void => {
    if (documentRef.current?.pages[nextPageId] === undefined) return;
    setActivePageId(nextPageId);
    setSelectedIds([]);
  }, [setActivePageId, setSelectedIds]);

  const enqueueMutation = useCallback((
    mutate: (expectedRevision: number) => Promise<unknown>,
    capturedRevision?: number,
    propagateError = false,
  ): Promise<void> => {
    if (mutationPendingRef.current) {
      return propagateError
        ? Promise.reject(new Error('다른 변경을 저장하는 중입니다. 잠시 후 다시 시도하세요.'))
        : Promise.resolve();
    }
    mutationPendingRef.current = true;
    setMutationPending(true);
    const operation = mutationTail.current.then(async () => {
      let currentDocument = documentRef.current;
      if (currentDocument === null) currentDocument = await reload();
      if (currentDocument === null) {
        if (propagateError) throw new Error('최신 문서를 불러오지 못했습니다.');
        return;
      }
      await mutate(capturedRevision ?? currentDocument.revision);
      await reload();
    });
    const handled = operation
      .catch(async (nextError: unknown) => {
        setError(errorMessage(nextError));
        await reload();
        if (propagateError) throw nextError;
      })
      .finally(() => {
        mutationPendingRef.current = false;
        setMutationPending(false);
      });
    mutationTail.current = handled.catch(() => undefined);
    return handled;
  }, [reload]);
  const execute = useCallback((command: DocumentCommand, capturedRevision?: number): void => {
    void enqueueMutation(
      (expectedRevision) => api.execute(command, expectedRevision),
      capturedRevision,
    );
  }, [api, enqueueMutation]);
  const executeProperties = useCallback((
    command: DocumentCommand,
    capturedRevision: number,
  ): Promise<void> => enqueueMutation(
    (expectedRevision) => api.execute(command, expectedRevision),
    capturedRevision,
    true,
  ), [api, enqueueMutation]);
  const undo = useCallback((): void => {
    void enqueueMutation((expectedRevision) => api.undo(expectedRevision));
  }, [api, enqueueMutation]);
  const redo = useCallback((): void => {
    void enqueueMutation((expectedRevision) => api.redo(expectedRevision));
  }, [api, enqueueMutation]);

  if (document === null) {
    return (
      <div className="loading-screen" role="status">
        <span className="loading-mark">L</span>
        <span>{error ?? '문서를 불러오는 중…'}</span>
      </div>
    );
  }

  return (
    <div className="app-root">
      <div
        className="app-shell"
        data-testid="editor-background"
        aria-hidden={isPreviewOpen ? true : undefined}
        inert={isPreviewOpen}
      >
      <Toolbar
        revision={document.revision}
        mutationDisabled={isMutationPending}
        onUndo={undo}
        onRedo={redo}
        onOpenPreview={() => setPreviewOpen(true)}
      />
      {error !== null && <div className="error-banner" role="alert">{error}</div>}
      <div className="workspace">
        <LayersPanel
          document={document}
          pageId={pageId}
          mutationDisabled={isMutationPending}
          onSelectPage={selectPage}
          execute={execute}
        />
        <Canvas
          api={api}
          document={document}
          pageId={pageId}
          mutationDisabled={isMutationPending}
          executeCommand={execute}
          onMutationError={(nextError) => setError(errorMessage(nextError))}
        />
        <PropertiesPanel
          document={document}
          selectedId={selectedIds.length === 1 ? selectedIds[0] : undefined}
          mutationDisabled={isMutationPending}
          execute={executeProperties}
        />
      </div>
      </div>
      {isPreviewOpen && (
        <Preview
          document={document}
          startPageId={
            document.pageOrder.find((candidateId) => document.pages[candidateId]?.flowStart === true) ?? pageId
          }
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </div>
  );
}
