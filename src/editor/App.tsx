import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import type { DocumentCommand, ProjectDocument } from '../model/types.js';
import {
  ApiError,
  type ApiClient,
  type DocumentImportResult,
  type ImportResult,
} from './api.js';
import { Canvas } from './Canvas.js';
import { exportFormatLabel, type ExportFormat, type ExportResult } from './export.js';
import { koreanErrorMessage } from './errors.js';
import { ImportDialog } from './ImportDialog.js';
import { LayersPanel } from './LayersPanel.js';
import { Preview } from './Preview.js';
import { PropertiesPanel } from './PropertiesPanel.js';
import { Toolbar } from './Toolbar.js';
import { useEditorStore } from './store.js';

export interface AppProps {
  api: ApiClient;
}

const drawerFocusableSelector = [
  'button:not(:disabled)',
  '[href]',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => (
    typeof window === 'undefined' || window.matchMedia === undefined
      ? false
      : window.matchMedia(query).matches
  ));
  useEffect(() => {
    if (window.matchMedia === undefined) return undefined;
    const media = window.matchMedia(query);
    const update = (): void => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function errorMessage(error: unknown): string {
  return koreanErrorMessage(error, '서비스와 연결하지 못했습니다.');
}

function isCancelled(error: unknown): boolean {
  return (error instanceof ApiError && error.code === 'REQUEST_ABORTED')
    || (error instanceof Error && error.name === 'AbortError');
}

export function App({ api }: AppProps) {
  const [document, setDocument] = useState<ProjectDocument | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [recoveryWarning, setRecoveryWarning] = useState<{
    message: string;
    quarantinedFile?: string;
  } | null>(null);
  const [isMutationPending, setMutationPending] = useState(false);
  const [isImportOpen, setImportOpen] = useState(false);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [isPropertiesOpen, setPropertiesOpen] = useState(false);
  const [isLayersOpen, setLayersOpen] = useState(false);
  const [historyCapabilities, setHistoryCapabilities] = useState({ canUndo: false, canRedo: false });
  const activePageId = useEditorStore((state) => state.activePageId);
  const selectedIds = useEditorStore((state) => state.selectedIds);
  const isPreviewOpen = useEditorStore((state) => state.isPreviewOpen);
  const setActivePageId = useEditorStore((state) => state.setActivePageId);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
  const setPreviewOpen = useEditorStore((state) => state.setPreviewOpen);
  const documentRef = useRef<ProjectDocument | null>(null);
  const capabilityRevisionRef = useRef(-1);
  const desiredRevisionRef = useRef(-1);
  const reloadRequestedRef = useRef(false);
  const reloadPromiseRef = useRef<Promise<ProjectDocument | null> | null>(null);
  const mutationTail = useRef<Promise<void>>(Promise.resolve());
  const mutationPendingRef = useRef(false);
  const layersTriggerRef = useRef<HTMLButtonElement>(null);
  const propertiesTriggerRef = useRef<HTMLButtonElement>(null);
  const layersPanelRef = useRef<HTMLElement>(null);
  const propertiesPanelRef = useRef<HTMLElement>(null);
  const previousDrawerRef = useRef<'layers' | 'properties' | null>(null);
  const layersAtDrawerBreakpoint = useMediaQuery('(max-width: 640px)');
  const propertiesAtDrawerBreakpoint = useMediaQuery('(max-width: 900px)');
  const layersDrawerModal = layersAtDrawerBreakpoint && isLayersOpen;
  const propertiesDrawerModal = propertiesAtDrawerBreakpoint && isPropertiesOpen;
  const drawerModalOpen = layersDrawerModal || propertiesDrawerModal;

  useEffect(() => {
    const currentDrawer = layersDrawerModal ? 'layers' : propertiesDrawerModal
      ? 'properties'
      : null;
    const previousDrawer = previousDrawerRef.current;
    previousDrawerRef.current = currentDrawer;
    if (currentDrawer !== null) {
      const panel = currentDrawer === 'layers' ? layersPanelRef.current : propertiesPanelRef.current;
      panel?.querySelector<HTMLElement>('[data-drawer-close]')?.focus();
    } else if (previousDrawer !== null) {
      const trigger = previousDrawer === 'layers' ? layersTriggerRef : propertiesTriggerRef;
      trigger.current?.focus();
    }
  }, [layersDrawerModal, propertiesDrawerModal]);

  const handleDrawerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>): void => {
    if (!layersDrawerModal && !propertiesDrawerModal) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (layersDrawerModal) setLayersOpen(false);
      if (propertiesDrawerModal) setPropertiesOpen(false);
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(drawerFocusableSelector),
    );
    if (focusable.length === 0) {
      event.preventDefault();
      event.currentTarget.focus();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const focusedIndex = focusable.indexOf(event.target as HTMLElement);
    if (event.shiftKey && focusedIndex <= 0) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && focusedIndex === focusable.length - 1) {
      event.preventDefault();
      first.focus();
    }
  }, [layersDrawerModal, propertiesDrawerModal]);

  const toggleLayers = useCallback((): void => {
    setPropertiesOpen(false);
    setLayersOpen((open) => !open);
  }, []);
  const toggleProperties = useCallback((): void => {
    setLayersOpen(false);
    setPropertiesOpen((open) => !open);
  }, []);

  const acceptHistoryCapabilities = useCallback((source: {
    revision: number;
    canUndo?: boolean;
    canRedo?: boolean;
  }): void => {
    if (
      source.revision < capabilityRevisionRef.current ||
      typeof source.canUndo !== 'boolean' ||
      typeof source.canRedo !== 'boolean'
    ) return;
    capabilityRevisionRef.current = source.revision;
    setHistoryCapabilities({ canUndo: source.canUndo, canRedo: source.canRedo });
  }, []);

  const acceptDocument = useCallback((nextDocument: ProjectDocument): void => {
    if (
      documentRef.current !== null &&
      documentRef.current.revision > nextDocument.revision
    ) {
      return;
    }
    capabilityRevisionRef.current = Math.max(
      capabilityRevisionRef.current,
      nextDocument.revision,
    );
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

  const reload = useCallback((): Promise<ProjectDocument | null> => {
    reloadRequestedRef.current = true;
    if (reloadPromiseRef.current !== null) return reloadPromiseRef.current;

    const pending = (async (): Promise<ProjectDocument | null> => {
      let latest: ProjectDocument | null = null;
      do {
        reloadRequestedRef.current = false;
        try {
          latest = await api.getDocument();
          acceptDocument(latest);
          setError(null);
        } catch (nextError) {
          setError(errorMessage(nextError));
          return null;
        }
      } while (
        reloadRequestedRef.current &&
        desiredRevisionRef.current > (documentRef.current?.revision ?? -1)
      );
      return latest;
    })();
    reloadPromiseRef.current = pending;
    void pending.finally(() => {
      if (reloadPromiseRef.current === pending) reloadPromiseRef.current = null;
      if (
        reloadRequestedRef.current &&
        desiredRevisionRef.current > (documentRef.current?.revision ?? -1)
      ) {
        void reload();
      }
    });
    return pending;
  }, [acceptDocument, api]);

  useEffect(() => {
    let active = true;
    void reload();
    if (api.getServiceStatus !== undefined) {
      void api.getServiceStatus().then((status) => {
        if (!active) return;
        acceptHistoryCapabilities(status);
        if (status.recovery.state === 'clean') return;
        const quarantinedFile = status.recovery.quarantinedFile;
        setRecoveryWarning({
          message: status.recovery.message,
          ...(quarantinedFile !== undefined && /^document\.corrupt-[A-Za-z0-9.-]+\.json$/.test(quarantinedFile)
            ? { quarantinedFile }
            : {}),
        });
      }).catch(() => {
        // Recovery status is advisory and must not block document editing.
      });
    }
    const unsubscribe = api.subscribeRevisions((event) => {
      if (!active) return;
      if (event.revision < Math.max(
        capabilityRevisionRef.current,
        desiredRevisionRef.current,
        documentRef.current?.revision ?? -1,
      )) return;
      acceptHistoryCapabilities(event);
      if (event.revision <= (documentRef.current?.revision ?? -1)) return;
      desiredRevisionRef.current = Math.max(desiredRevisionRef.current, event.revision);
      void reload();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [acceptHistoryCapabilities, api, reload]);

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
      const result = await mutate(capturedRevision ?? currentDocument.revision);
      if (
        typeof result === 'object' && result !== null &&
        'revision' in result && typeof result.revision === 'number'
      ) {
        acceptHistoryCapabilities(result as {
          revision: number;
          canUndo?: boolean;
          canRedo?: boolean;
        });
      }
      if (
        typeof result === 'object' &&
        result !== null &&
        'document' in result
      ) {
        acceptDocument((result as { document: ProjectDocument }).document);
      } else {
        await reload();
      }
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
  }, [acceptDocument, acceptHistoryCapabilities, reload]);
  const execute = useCallback((command: DocumentCommand, capturedRevision?: number): void => {
    const createdNodeId = command.type === 'createNode' ? command.node.id : undefined;
    const createdPageId = command.type === 'createNode' ? command.pageId : undefined;
    void enqueueMutation(
      (expectedRevision) => api.execute(command, expectedRevision),
      capturedRevision,
    ).then(() => {
      if (
        createdNodeId !== undefined &&
        createdPageId !== undefined &&
        (useEditorStore.getState().activePageId ?? documentRef.current?.pageOrder[0]) === createdPageId &&
        documentRef.current?.nodes[createdNodeId] !== undefined
      ) setSelectedIds([createdNodeId]);
    });
  }, [api, enqueueMutation, setSelectedIds]);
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

  const runImport = useCallback(async (
    operation: (expectedRevision: number) => Promise<ImportResult>,
  ): Promise<ImportResult> => {
    if (mutationPendingRef.current) {
      throw new Error('다른 변경을 저장하는 중입니다. 잠시 후 다시 시도하세요.');
    }
    mutationPendingRef.current = true;
    setMutationPending(true);
    try {
      let currentDocument = documentRef.current;
      if (currentDocument === null) currentDocument = await reload();
      if (currentDocument === null) throw new Error('최신 문서를 불러오지 못했습니다.');
      const result = await operation(currentDocument.revision);
      acceptHistoryCapabilities(result);
      acceptDocument(result.document);
      setError(null);
      setSelectedIds([result.nodeId]);
      return result;
    } catch (nextError) {
      if (!isCancelled(nextError)) {
        setError(errorMessage(nextError));
        await reload();
      }
      throw nextError;
    } finally {
      mutationPendingRef.current = false;
      setMutationPending(false);
    }
  }, [acceptDocument, acceptHistoryCapabilities, reload, setSelectedIds]);

  const importAsset = useCallback((file: File, signal: AbortSignal): Promise<ImportResult> =>
    runImport((expectedRevision) => api.importAsset(file, expectedRevision, pageId, signal)),
  [api, pageId, runImport]);

  const importFigma = useCallback((url: string, token: string, signal: AbortSignal): Promise<ImportResult> =>
    runImport((expectedRevision) => api.importFigma({
      url,
      token,
      expectedRevision,
      pageId,
    }, signal)),
  [api, pageId, runImport]);

  const importDocument = useCallback(async (
    input: unknown,
    signal: AbortSignal,
  ): Promise<DocumentImportResult> => {
    if (mutationPendingRef.current) {
      throw new Error('다른 변경을 저장하는 중입니다. 잠시 후 다시 시도하세요.');
    }
    mutationPendingRef.current = true;
    setMutationPending(true);
    try {
      let currentDocument = documentRef.current;
      if (currentDocument === null) currentDocument = await reload();
      if (currentDocument === null) throw new Error('최신 문서를 불러오지 못했습니다.');
      const result = await api.importDocument(input, currentDocument.revision, signal);
      acceptHistoryCapabilities(result);
      acceptDocument(result.document);
      setSelectedIds([]);
      setActivePageId(result.document.pageOrder[0] ?? null);
      setError(null);
      return result;
    } catch (nextError) {
      if (!isCancelled(nextError)) {
        setError(errorMessage(nextError));
        await reload();
      }
      throw nextError;
    } finally {
      mutationPendingRef.current = false;
      setMutationPending(false);
    }
  }, [acceptDocument, acceptHistoryCapabilities, api, reload, setActivePageId, setSelectedIds]);

  const exportDocument = useCallback(async (format: ExportFormat): Promise<void> => {
    if (mutationPendingRef.current || pageId === '') return;
    mutationPendingRef.current = true;
    setMutationPending(true);
    try {
      const currentDocument = documentRef.current;
      if (currentDocument === null) throw new Error('최신 문서를 불러오지 못했습니다.');
      const result = await api.exportDocument({
        expectedRevision: currentDocument.revision,
        pageId,
        ...(selectedIds.length === 0 ? {} : { nodeIds: selectedIds }),
        format,
      });
      setExportResult(result);
      setError(null);
    } catch (nextError) {
      setError(errorMessage(nextError));
      await reload();
    } finally {
      mutationPendingRef.current = false;
      setMutationPending(false);
    }
  }, [api, pageId, reload, selectedIds]);

  if (document === null) {
    return (
      <div className="loading-screen" role="status">
        <span className="loading-mark">L</span>
        <span>{error ?? '문서를 불러오는 중…'}</span>
        {error !== null && (
          <button type="button" onClick={() => void reload()}>문서 다시 불러오기</button>
        )}
      </div>
    );
  }

  return (
    <div className="app-root">
      <div
        className="app-shell"
        data-testid="editor-background"
        aria-hidden={isPreviewOpen || isImportOpen ? true : undefined}
        inert={isPreviewOpen || isImportOpen}
      >
      <Toolbar
        backgroundInert={drawerModalOpen}
        layersTriggerRef={layersTriggerRef}
        propertiesTriggerRef={propertiesTriggerRef}
        revision={document.revision}
        mutationDisabled={isMutationPending}
        canUndo={historyCapabilities.canUndo}
        canRedo={historyCapabilities.canRedo}
        onUndo={undo}
        onRedo={redo}
        onOpenPreview={() => setPreviewOpen(true)}
        onOpenImport={() => setImportOpen(true)}
        onExport={(format) => void exportDocument(format)}
        propertiesOpen={isPropertiesOpen}
        onToggleProperties={toggleProperties}
        layersOpen={isLayersOpen}
        onToggleLayers={toggleLayers}
      />
      {error !== null && <div className="error-banner" role="alert">{error}</div>}
      {error === null && recoveryWarning !== null && (
        <div className="recovery-banner" role="alert">
          <span>{recoveryWarning.message}</span>
          {recoveryWarning.quarantinedFile !== undefined && (
            <span> 격리 파일: {recoveryWarning.quarantinedFile}</span>
          )}
        </div>
      )}
      {exportResult !== null && (
        <div className="export-banner" role="status">
          <div>
            <span>{exportFormatLabel[exportResult.format]} 내보내기 완료</span>
            {exportResult.lossWarnings.length > 0 && (
              <ul className="export-warnings">
                {exportResult.lossWarnings.map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            )}
          </div>
          <a href={exportResult.url} download={`LocalFrame.${exportResult.format}`}>
            {exportFormatLabel[exportResult.format]} 다운로드
          </a>
          <button type="button" aria-label="내보내기 알림 닫기" onClick={() => setExportResult(null)}>×</button>
        </div>
      )}
      <div className="workspace">
        <LayersPanel
          backgroundInert={propertiesDrawerModal}
          document={document}
          drawerModal={layersDrawerModal}
          pageId={pageId}
          mutationDisabled={isMutationPending}
          onSelectPage={selectPage}
          execute={execute}
          drawerOpen={isLayersOpen}
          onDrawerKeyDown={handleDrawerKeyDown}
          onCloseDrawer={() => setLayersOpen(false)}
          panelRef={layersPanelRef}
        />
        <Canvas
          api={api}
          backgroundInert={drawerModalOpen}
          document={document}
          pageId={pageId}
          mutationDisabled={isMutationPending}
          executeCommand={execute}
          onMutationError={(nextError) => setError(errorMessage(nextError))}
        />
        <PropertiesPanel
          backgroundInert={layersDrawerModal}
          document={document}
          drawerModal={propertiesDrawerModal}
          selectedId={selectedIds.length === 1 ? selectedIds[0] : undefined}
          selectedCount={selectedIds.length}
          mutationDisabled={isMutationPending}
          execute={executeProperties}
          drawerOpen={isPropertiesOpen}
          onDrawerKeyDown={handleDrawerKeyDown}
          onCloseDrawer={() => setPropertiesOpen(false)}
          panelRef={propertiesPanelRef}
        />
      </div>
      </div>
      {isImportOpen && (
        <ImportDialog
          mutationDisabled={isMutationPending}
          onClose={() => setImportOpen(false)}
          onImportAsset={importAsset}
          onImportFigma={importFigma}
          onImportDocument={importDocument}
        />
      )}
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
