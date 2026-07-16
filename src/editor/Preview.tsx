import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';

import { resolveNodeResult } from '../model/components.js';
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

function safeDomId(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

function Hotspots({
  document,
  node,
  renderPath,
  onActivate,
}: {
  document: ProjectDocument;
  node: ResolvedNode;
  renderPath: string;
  onActivate(interaction: PrototypeInteraction): void;
}) {
  if (!node.visible) return null;
  const instanceMaster = node.type === 'instance' ? document.nodes[node.componentId] : undefined;
  const hasClip =
    ((node.type === 'frame' || node.type === 'component') && node.clipContent === true) ||
    (node.type === 'instance' && instanceMaster?.type === 'component' && instanceMaster.clipContent === true);
  const clipId = `preview-hotspot-clip-${safeDomId(renderPath)}-${safeDomId(node.id)}`;
  const children = node.children.map((child, index) => (
    <Hotspots
      key={`${child.id}-${index}`}
      document={document}
      node={child}
      renderPath={`${renderPath}-${index}`}
      onActivate={onActivate}
    />
  ));
  return (
    <g transform={transformFor(node)}>
      {hasClip && (
        <defs>
          <clipPath id={clipId} clipPathUnits="userSpaceOnUse">
            <rect
              width={node.width}
              height={node.height}
              rx={Math.min(node.cornerRadius, node.width / 2, node.height / 2)}
            />
          </clipPath>
        </defs>
      )}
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
      {hasClip ? (
        <g data-testid={`preview-hotspot-clip-${node.id}`} clipPath={`url(#${clipId})`}>
          {children}
        </g>
      ) : children}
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

function previewRootIds(document: ProjectDocument, pageId: string): string[] {
  const page = document.pages[pageId];
  if (page === undefined) return [];
  const eligible = (nodeId: string): boolean => {
    const node = document.nodes[nodeId];
    return node?.type === 'frame' || node?.type === 'component' || node?.type === 'instance';
  };
  if (page.flowStartNodeId !== undefined && page.rootIds.includes(page.flowStartNodeId) && eligible(page.flowStartNodeId)) {
    return [page.flowStartNodeId];
  }
  const fallback = page.rootIds.find(eligible) ?? page.rootIds.find((nodeId) => document.nodes[nodeId] !== undefined);
  return fallback === undefined ? [] : [fallback];
}

export function Preview({ document, startPageId, onClose }: PreviewProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const requestedInitialPage = useMemo(
    () => initialPageId(document, startPageId),
    [document, startPageId],
  );
  const [currentPageId, setCurrentPageId] = useState(requestedInitialPage);
  const [backStack, setBackStack] = useState<string[]>([]);
  const [navigationError, setNavigationError] = useState<string | null>(null);
  const currentPageRef = useRef(requestedInitialPage);
  const backStackRef = useRef<string[]>([]);

  useEffect(() => {
    openerRef.current = globalThis.document.activeElement instanceof HTMLElement
      ? globalThis.document.activeElement
      : null;
    closeButtonRef.current?.focus();
    return () => openerRef.current?.focus();
  }, []);

  useEffect(() => {
    currentPageRef.current = requestedInitialPage;
    backStackRef.current = [];
    setCurrentPageId(requestedInitialPage);
    setBackStack([]);
    setNavigationError(null);
  }, [requestedInitialPage]);

  const page = document.pages[currentPageId];
  const rootResults = useMemo(
    () => previewRootIds(document, currentPageId).map((nodeId) => resolveNodeResult(document, nodeId)),
    [currentPageId, document, page?.flowStartNodeId, page?.rootIds],
  );
  const roots = rootResults.map((result) => result.node);
  const hasComponentLimit = rootResults.some((result) => !result.ok);
  const allowedPages = useMemo(
    () => new Set(document.pageOrder.filter((pageId) => document.pages[pageId] !== undefined)),
    [document],
  );

  const goBack = (): void => {
    const previousPageId = backStackRef.current.at(-1);
    if (previousPageId === undefined) return;
    const nextStack = backStackRef.current.slice(0, -1);
    backStackRef.current = nextStack;
    currentPageRef.current = previousPageId;
    setBackStack(nextStack);
    setCurrentPageId(previousPageId);
    setNavigationError(null);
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
    const sourcePageId = currentPageRef.current;
    if (interaction.destinationPageId === sourcePageId) return;
    const nextStack = [...backStackRef.current, sourcePageId];
    backStackRef.current = nextStack;
    currentPageRef.current = interaction.destinationPageId;
    setBackStack(nextStack);
    setCurrentPageId(interaction.destinationPageId);
    setNavigationError(null);
  };

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]',
    ) ?? []).filter((element) => element.getAttribute('aria-hidden') !== 'true');
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && globalThis.document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && globalThis.document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div
      ref={dialogRef}
      className="preview-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="프로토타입 미리보기"
      onKeyDown={handleDialogKeyDown}
    >
      <header className="preview-toolbar">
        <div>
          <strong>프로토타입 미리보기</strong>
          <span>{page === undefined ? '표시할 페이지 없음' : `현재 페이지 · ${page.name}`}</span>
        </div>
        <div className="preview-actions">
          <button type="button" aria-label="뒤로" disabled={backStack.length === 0} onClick={goBack}>← 뒤로</button>
          <button ref={closeButtonRef} type="button" aria-label="미리보기 닫기" onClick={onClose}>닫기</button>
        </div>
      </header>
      {navigationError !== null && <p className="preview-error" role="alert">{navigationError}</p>}
      {navigationError === null && hasComponentLimit && (
        <p className="preview-error" role="status">
          컴포넌트 확장이 안전 한도를 초과해 간단히 표시됩니다.
        </p>
      )}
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
                <Hotspots
                  key={`${root.id}-${index}`}
                  document={document}
                  node={root}
                  renderPath={`preview-hotspots-${currentPageId}-${index}`}
                  onActivate={activate}
                />
              ))}
            </g>
          </svg>
        )}
      </main>
    </div>
  );
}
