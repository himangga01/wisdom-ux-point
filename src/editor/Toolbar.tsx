import { useEffect, useRef, useState } from 'react';

import { useEditorStore } from './store.js';
import { exportFormatLabel, type ExportFormat } from './export.js';

interface ToolbarProps {
  revision: number;
  mutationDisabled: boolean;
  onUndo(): void;
  onRedo(): void;
  onOpenPreview(): void;
  onOpenImport(): void;
  onExport(format: ExportFormat): void;
}

export function Toolbar({
  revision,
  mutationDisabled,
  onUndo,
  onRedo,
  onOpenPreview,
  onOpenImport,
  onExport,
}: ToolbarProps) {
  const [isExportMenuOpen, setExportMenuOpen] = useState(false);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const activeTool = useEditorStore((state) => state.activeTool);
  const setActiveTool = useEditorStore((state) => state.setActiveTool);
  const viewport = useEditorStore((state) => state.viewport);
  const setViewport = useEditorStore((state) => state.setViewport);

  const setZoom = (zoom: number): void => {
    setViewport({ ...viewport, zoom: Math.min(8, Math.max(0.1, zoom)) });
  };

  useEffect(() => {
    if (!isExportMenuOpen) return undefined;
    const closeMenu = (event: MouseEvent | KeyboardEvent): void => {
      if (event instanceof KeyboardEvent) {
        if (event.key === 'Escape') setExportMenuOpen(false);
        return;
      }
      if (!exportMenuRef.current?.contains(event.target as Node)) setExportMenuOpen(false);
    };
    document.addEventListener('mousedown', closeMenu);
    document.addEventListener('keydown', closeMenu);
    return () => {
      document.removeEventListener('mousedown', closeMenu);
      document.removeEventListener('keydown', closeMenu);
    };
  }, [isExportMenuOpen]);

  return (
    <header className="toolbar">
      <div className="brand" aria-label="LocalFrame">
        <span className="brand-mark" aria-hidden="true">L</span>
        <span className="brand-name">LocalFrame</span>
        <span className="document-badge">로컬</span>
      </div>
      <div className="toolbar-group tool-switcher" aria-label="캔버스 도구">
        <button
          type="button"
          className={activeTool === 'select' ? 'is-active' : ''}
          aria-pressed={activeTool === 'select'}
          onClick={() => setActiveTool('select')}
        >
          <span aria-hidden="true">↖</span> 선택
        </button>
        <button
          type="button"
          className={activeTool === 'hand' ? 'is-active' : ''}
          aria-pressed={activeTool === 'hand'}
          onClick={() => setActiveTool('hand')}
        >
          <span aria-hidden="true">✋</span> 손
        </button>
      </div>
      <div className="toolbar-spacer" />
      <div className="toolbar-group interchange-controls" aria-label="가져오기와 내보내기">
        <button type="button" disabled={mutationDisabled} onClick={onOpenImport}>가져오기</button>
        <div ref={exportMenuRef} className="export-menu-wrap">
          <button
            type="button"
            disabled={mutationDisabled}
            aria-haspopup="menu"
            aria-expanded={isExportMenuOpen}
            onClick={() => setExportMenuOpen((open) => !open)}
          >
            내보내기
          </button>
          {isExportMenuOpen && (
            <div className="export-menu" role="group" aria-label="내보내기 형식">
              {(['svg', 'png', 'jpg'] as const).map((format) => (
                <button
                  key={format}
                  type="button"
                  disabled={mutationDisabled}
                  aria-label={`${exportFormatLabel[format]} 내보내기`}
                  onClick={() => {
                    setExportMenuOpen(false);
                    onExport(format);
                  }}
                >
                  {exportFormatLabel[format]}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="toolbar-group preview-control">
        <button type="button" aria-label="프로토타입 미리보기" onClick={onOpenPreview}>
          <span aria-hidden="true">▶</span> 미리보기
        </button>
      </div>
      <div className="toolbar-group history-controls" aria-label="편집 기록">
        <button type="button" aria-label="실행 취소" disabled={mutationDisabled} onClick={onUndo}>↶</button>
        <button type="button" aria-label="다시 실행" disabled={mutationDisabled} onClick={onRedo}>↷</button>
      </div>
      <div className="toolbar-group zoom-controls" aria-label="확대 및 축소">
        <button type="button" aria-label="축소" onClick={() => setZoom(viewport.zoom / 1.2)}>−</button>
        <button type="button" className="zoom-value" onClick={() => setZoom(1)}>
          {Math.round(viewport.zoom * 100)}%
        </button>
        <button type="button" aria-label="확대" onClick={() => setZoom(viewport.zoom * 1.2)}>＋</button>
      </div>
      <div className="revision-pill" title="서비스 문서 리비전">r{revision}</div>
    </header>
  );
}
