import { useEffect, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';

import { useEditorStore } from './store.js';
import { exportFormatLabel, type ExportFormat } from './export.js';

interface ToolbarProps {
  backgroundInert?: boolean;
  revision: number;
  mutationDisabled: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
  onOpenPreview(): void;
  onOpenImport(): void;
  onExport(format: ExportFormat): void;
  propertiesOpen: boolean;
  onToggleProperties(): void;
  layersOpen: boolean;
  onToggleLayers(): void;
  layersTriggerRef?: Ref<HTMLButtonElement>;
  propertiesTriggerRef?: Ref<HTMLButtonElement>;
}

export function Toolbar({
  backgroundInert = false,
  revision,
  mutationDisabled,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onOpenPreview,
  onOpenImport,
  onExport,
  propertiesOpen,
  onToggleProperties,
  layersOpen,
  onToggleLayers,
  layersTriggerRef,
  propertiesTriggerRef,
}: ToolbarProps) {
  const [isExportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportMenuPosition, setExportMenuPosition] = useState({ top: 0, left: 0 });
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportWrapRef = useRef<HTMLDivElement>(null);
  const exportTriggerRef = useRef<HTMLButtonElement>(null);
  const activeTool = useEditorStore((state) => state.activeTool);
  const setActiveTool = useEditorStore((state) => state.setActiveTool);
  const viewport = useEditorStore((state) => state.viewport);
  const setViewport = useEditorStore((state) => state.setViewport);
  const requestFitToSelection = useEditorStore((state) => state.requestFitToSelection);

  const setZoom = (zoom: number): void => {
    setViewport({ ...viewport, zoom: Math.min(8, Math.max(0.1, zoom)) });
  };

  const positionExportMenu = (): void => {
    const bounds = exportTriggerRef.current?.getBoundingClientRect();
    if (bounds === undefined) return;
    const menuWidth = 150;
    const viewportMargin = 8;
    setExportMenuPosition({
      top: bounds.bottom + 7,
      left: Math.max(
        viewportMargin,
        Math.min(bounds.right - menuWidth, window.innerWidth - menuWidth - viewportMargin),
      ),
    });
  };

  const focusExportItem = (index: number): void => {
    queueMicrotask(() => {
      const items = exportMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      if (items === undefined || items.length === 0) return;
      items[(index + items.length) % items.length]?.focus();
    });
  };

  const openExportMenu = (itemIndex: number): void => {
    positionExportMenu();
    setExportMenuOpen(true);
    focusExportItem(itemIndex);
  };

  const closeExportMenuForTab = (backward: boolean): void => {
    const trigger = exportTriggerRef.current;
    const toolbarItems = Array.from(
      trigger?.closest('header')?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    );
    const triggerIndex = trigger === null ? -1 : toolbarItems.indexOf(trigger);
    const target = backward
      ? trigger
      : toolbarItems[triggerIndex + 1] ?? trigger;
    setExportMenuOpen(false);
    queueMicrotask(() => target?.focus());
  };

  const handleExportMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const items = Array.from(
      exportMenuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    const index = items.findIndex((item) => item === document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      setExportMenuOpen(false);
      exportTriggerRef.current?.focus();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      closeExportMenuForTab(event.shiftKey);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusExportItem(index + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusExportItem(index <= 0 ? items.length - 1 : index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusExportItem(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusExportItem(items.length - 1);
    }
  };

  useEffect(() => {
    if (!isExportMenuOpen) return undefined;
    const closeMenu = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (
        !exportWrapRef.current?.contains(target) &&
        !exportMenuRef.current?.contains(target)
      ) setExportMenuOpen(false);
    };
    const repositionMenu = (): void => positionExportMenu();
    document.addEventListener('mousedown', closeMenu);
    window.addEventListener('resize', repositionMenu);
    window.addEventListener('scroll', repositionMenu, true);
    return () => {
      document.removeEventListener('mousedown', closeMenu);
      window.removeEventListener('resize', repositionMenu);
      window.removeEventListener('scroll', repositionMenu, true);
    };
  }, [isExportMenuOpen]);

  return (
    <header className="toolbar" inert={backgroundInert}>
      <div className="brand" aria-label="LocalFrame">
        <span className="brand-mark" aria-hidden="true">L</span>
        <span className="brand-name">LocalFrame</span>
        <span className="document-badge">로컬</span>
      </div>
      <div className="toolbar-group layers-control">
        <button
          ref={layersTriggerRef}
          type="button"
          aria-label={layersOpen ? '레이어 패널 접기' : '레이어 패널 열기'}
          aria-expanded={layersOpen}
          onClick={onToggleLayers}
        >레이어</button>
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
        {([
          ['frame', '⌗', 'Frame'],
          ['rect', '▭', '사각형'],
          ['ellipse', '○', '타원'],
          ['text', 'T', '텍스트'],
        ] as const).map(([tool, glyph, label]) => (
          <button
            key={tool}
            type="button"
            className={activeTool === tool ? 'is-active' : ''}
            aria-label={`${label} 도구`}
            aria-pressed={activeTool === tool}
            onClick={() => setActiveTool(tool)}
          >
            <span aria-hidden="true">{glyph}</span> {label}
          </button>
        ))}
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
        <a href="/api/document/export" download="LocalFrame.localframe.json">문서 JSON</a>
        <div ref={exportWrapRef} className="export-menu-wrap">
          <button
            ref={exportTriggerRef}
            type="button"
            disabled={mutationDisabled}
            aria-haspopup="menu"
            aria-expanded={isExportMenuOpen}
            aria-controls="export-format-menu"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && isExportMenuOpen) {
                event.preventDefault();
                setExportMenuOpen(false);
                exportTriggerRef.current?.focus();
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                openExportMenu(event.key === 'ArrowDown' ? 0 : -1);
              }
            }}
            onClick={() => {
              if (isExportMenuOpen) {
                setExportMenuOpen(false);
              } else {
                openExportMenu(0);
              }
            }}
          >
            내보내기
          </button>
          {isExportMenuOpen && createPortal(
            <div
              ref={exportMenuRef}
              id="export-format-menu"
              className="export-menu"
              role="menu"
              aria-label="내보내기 형식"
              style={{
                position: 'fixed',
                top: exportMenuPosition.top,
                left: exportMenuPosition.left,
              }}
              onKeyDown={handleExportMenuKeyDown}
            >
              {(['svg', 'png', 'jpg'] as const).map((format) => (
                <button
                  key={format}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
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
            </div>,
            document.body,
          )}
        </div>
      </div>
      <div className="toolbar-group preview-control">
        <button type="button" aria-label="프로토타입 미리보기" onClick={onOpenPreview}>
          <span aria-hidden="true">▶</span> 미리보기
        </button>
      </div>
      <div className="toolbar-group history-controls" aria-label="편집 기록">
        <button type="button" aria-label="실행 취소" disabled={mutationDisabled || !canUndo} onClick={onUndo}>↶</button>
        <button type="button" aria-label="다시 실행" disabled={mutationDisabled || !canRedo} onClick={onRedo}>↷</button>
      </div>
      <div className="toolbar-group zoom-controls" aria-label="확대 및 축소">
        <button type="button" aria-label="선택 영역에 맞추기" onClick={requestFitToSelection}>⌖</button>
        <button type="button" aria-label="축소" onClick={() => setZoom(viewport.zoom / 1.2)}>−</button>
        <button type="button" className="zoom-value" onClick={() => setZoom(1)}>
          {Math.round(viewport.zoom * 100)}%
        </button>
        <button type="button" aria-label="확대" onClick={() => setZoom(viewport.zoom * 1.2)}>＋</button>
      </div>
      <div className="toolbar-group properties-control">
        <button
          ref={propertiesTriggerRef}
          type="button"
          aria-label={propertiesOpen ? '속성 패널 닫기' : '속성 패널 열기'}
          aria-expanded={propertiesOpen}
          onClick={onToggleProperties}
        >속성</button>
      </div>
      <div className="revision-pill" title="서비스 문서 리비전">r{revision}</div>
    </header>
  );
}
