import { useEffect, useMemo, useState } from 'react';

import { resolveNode } from '../model/components.js';
import type { ProjectDocument, PrototypeInteraction, ResolvedNode } from '../model/types.js';
import { NodeView } from './NodeView.js';

export interface PreviewProps {
  document: ProjectDocument;
  startPageId?: string | null;
  onClose(): void;
}

function initialPageId(document: ProjectDocument, requestedPageId?: string | null): string {
  if (
    requestedPageId !== undefined &&
    requestedPageId !== null &&
    document.pageOrder.includes(requestedPageId) &&
    document.pages[requestedPageId] !== undefined
  ) {
    return requestedPageId;
  }
  const flowStart = document.pageOrder.find((pageId) => document.pages[pageId]?.flowStart === true);
  return flowStart ?? document.pageOrder.find((pageId) => document.pages[pageId] !== undefined) ?? '';
}

function transformFor(node: ResolvedNode): string {
  return node.rotation === 0
    ? `translate(${node.x} ${node.y})`
    : `translate(${node.x} ${node.y}) rotate(${node.rotation} ${node.width / 2} ${node.height / 2})`;
}

function Hotspots({
  node,
  onActivate,
}: {
  node: ResolvedNode;
  onActivate(interaction: PrototypeInteraction): void;
}) {
  if (!node.visible) return null;
  return (
    <g transform={transformFor(node)}>
      {node.prototypeInteraction !== undefined && node.prototypeInteraction !== null && (
        <rect
          data-testid="preview-hotspot"
          className="preview-hotspot"
          width={node.width}
          height={node.height}
          fill="transparent"
          aria-label={`${node.name} 프로토타입 동작`}
          role="button"
          tabIndex={0}
          onClick={(event) => {
            event.stopPropagation();
            onActivate(node.prototypeInteraction as PrototypeInteraction);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            onActivate(node.prototypeInteraction as PrototypeInteraction);
          }}
        />
      )}
      {node.children.map((child, index) => (
        <Hotspots key={`${child.id}-${index}`} node={child} onActivate={onActivate} />
      ))}
    </g>
  );
}

function pageViewBox(roots: ResolvedNode[]): string {
  if (roots.length === 0) return '0 0 800 600';
  const minimumX = Math.min(0, ...roots.map((root) => root.x));
  const minimumY = Math.min(0, ...roots.map((root) => root.y));
  const maximumX = Math.max(1, ...roots.map((root) => root.x + root.width));
  const maximumY = Math.max(1, ...roots.map((root) => root.y + root.height));
  return `${minimumX} ${minimumY} ${Math.max(1, maximumX - minimumX)} ${Math.max(1, maximumY - minimumY)}`;
}

export function Preview({ document, startPageId, onClose }: PreviewProps) {
  const requestedInitialPage = useMemo(
    () => initialPageId(document, startPageId),
    [document, startPageId],
  );
  const [currentPageId, setCurrentPageId] = useState(requestedInitialPage);
  const [backStack, setBackStack] = useState<string[]>([]);
  const [navigationError, setNavigationError] = useState<string | null>(null);

  useEffect(() => {
    setCurrentPageId(requestedInitialPage);
    setBackStack([]);
    setNavigationError(null);
  }, [requestedInitialPage]);

  const page = document.pages[currentPageId];
  const roots = useMemo(
    () => (page?.rootIds ?? []).map((nodeId) => resolveNode(document, nodeId)),
    [document, page?.rootIds],
  );
  const allowedPages = useMemo(
    () => new Set(document.pageOrder.filter((pageId) => document.pages[pageId] !== undefined)),
    [document],
  );

  const goBack = (): void => {
    setBackStack((current) => {
      const previousPageId = current.at(-1);
      if (previousPageId === undefined) return current;
      setCurrentPageId(previousPageId);
      setNavigationError(null);
      return current.slice(0, -1);
    });
  };

  const activate = (interaction: PrototypeInteraction): void => {
    if (interaction.action === 'back') {
      goBack();
      return;
    }
    if (!allowedPages.has(interaction.destinationPageId)) {
      setNavigationError('문서 안의 페이지로만 이동할 수 있습니다. 연결된 페이지를 확인하세요.');
      return;
    }
    setBackStack((current) => [...current, currentPageId]);
    setCurrentPageId(interaction.destinationPageId);
    setNavigationError(null);
  };

  return (
    <div className="preview-overlay" role="dialog" aria-modal="true" aria-label="프로토타입 미리보기">
      <header className="preview-toolbar">
        <div>
          <strong>프로토타입 미리보기</strong>
          <span>{page === undefined ? '표시할 페이지 없음' : `현재 페이지 · ${page.name}`}</span>
        </div>
        <div className="preview-actions">
          <button type="button" aria-label="뒤로" disabled={backStack.length === 0} onClick={goBack}>← 뒤로</button>
          <button type="button" aria-label="미리보기 닫기" onClick={onClose}>닫기</button>
        </div>
      </header>
      {navigationError !== null && <p className="preview-error" role="alert">{navigationError}</p>}
      <main className="preview-stage">
        {page === undefined ? (
          <div className="preview-empty">미리 볼 페이지가 없습니다.</div>
        ) : (
          <svg
            className="preview-canvas"
            aria-label={`${page.name} 미리보기 캔버스`}
            viewBox={pageViewBox(roots)}
            preserveAspectRatio="xMidYMid meet"
          >
            <g className="preview-render-layer">
              {roots.map((root, index) => (
                <NodeView
                  key={`${root.id}-${index}`}
                  document={document}
                  node={root}
                  preview={null}
                  renderPath={`preview-${currentPageId}-${index}`}
                  interactive={false}
                  onNodePointerDown={() => {}}
                />
              ))}
            </g>
            <g className="preview-hotspot-layer">
              {roots.map((root, index) => (
                <Hotspots key={`${root.id}-${index}`} node={root} onActivate={activate} />
              ))}
            </g>
          </svg>
        )}
      </main>
    </div>
  );
}
