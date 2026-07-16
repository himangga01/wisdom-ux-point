import { useCallback, useEffect, useMemo, useState } from 'react';

import type { DocumentCommand, ProjectDocument } from '../model/types.js';
import type { ApiClient } from './api.js';
import { Canvas } from './Canvas.js';
import { LayersPanel } from './LayersPanel.js';
import { Toolbar } from './Toolbar.js';

export interface AppProps {
  api: ApiClient;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '서비스와 연결하지 못했습니다.';
}

export function App({ api }: AppProps) {
  const [document, setDocument] = useState<ProjectDocument | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async (): Promise<void> => {
    try {
      const nextDocument = await api.getDocument();
      setDocument(nextDocument);
      setError(null);
    } catch (nextError) {
      setError(errorMessage(nextError));
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      try {
        const nextDocument = await api.getDocument();
        if (active) {
          setDocument(nextDocument);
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
  }, [api]);

  const pageId = useMemo(() => document?.pageOrder[0] ?? '', [document]);
  const handleMutationError = useCallback((nextError: unknown): void => {
    setError(errorMessage(nextError));
    void reload();
  }, [reload]);
  const execute = useCallback((command: DocumentCommand): void => {
    if (document === null) return;
    void api.execute(command, document.revision).catch(handleMutationError);
  }, [api, document, handleMutationError]);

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
      <Toolbar api={api} revision={document.revision} onMutationError={handleMutationError} />
      {error !== null && <div className="error-banner" role="alert">{error}</div>}
      <div className="workspace">
        <LayersPanel document={document} pageId={pageId} execute={execute} />
        <Canvas
          api={api}
          document={document}
          pageId={pageId}
          onMutationError={handleMutationError}
        />
        <aside className="properties-panel" aria-label="속성 패널">
          <div className="panel-heading properties-heading">
            <h2>속성</h2>
            <span className="live-dot" title="서비스 문서와 동기화됨" />
          </div>
          <div className="properties-empty">
            <span className="properties-icon" aria-hidden="true">◇</span>
            <strong>레이어를 선택하세요</strong>
            <p>선택한 레이어의 위치와 스타일이 여기에 표시됩니다.</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
