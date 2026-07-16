import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DocumentCommand, ProjectDocument } from '../model/types.js';
import type { ApiClient } from './api.js';
import { Canvas } from './Canvas.js';
import { LayersPanel } from './LayersPanel.js';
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
  const setActivePageId = useEditorStore((state) => state.setActivePageId);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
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
  ): Promise<void> => {
    if (mutationPendingRef.current) return Promise.resolve();
    mutationPendingRef.current = true;
    setMutationPending(true);
    const operation = mutationTail.current.then(async () => {
      let currentDocument = documentRef.current;
      if (currentDocument === null) currentDocument = await reload();
      if (currentDocument === null) return;
      await mutate(capturedRevision ?? currentDocument.revision);
      await reload();
    });
    const handled = operation
      .catch(async (nextError: unknown) => {
        setError(errorMessage(nextError));
        await reload();
      })
      .finally(() => {
        mutationPendingRef.current = false;
        setMutationPending(false);
      });
    mutationTail.current = handled;
    return handled;
  }, [reload]);
  const execute = useCallback((command: DocumentCommand, capturedRevision?: number): void => {
    void enqueueMutation(
      (expectedRevision) => api.execute(command, expectedRevision),
      capturedRevision,
    );
  }, [api, enqueueMutation]);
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
    <div className="app-shell">
      <Toolbar
        revision={document.revision}
        mutationDisabled={isMutationPending}
        onUndo={undo}
        onRedo={redo}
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
        <aside className="properties-panel" aria-label="속성 패널">
          <div className="panel-heading properties-heading">
            <h2>속성</h2>
            <span className="live-dot" title="서비스 문서와 동기화됨" />
          </div>
          <div className="properties-empty">
            <span className="properties-icon" aria-hidden="true">◇</span>
            <strong>레이어를 선택하세요</strong>
            <p>속성 편집은 다음 단계에서 연결됩니다.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
