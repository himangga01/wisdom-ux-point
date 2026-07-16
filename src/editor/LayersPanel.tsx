import {
  useLayoutEffect,
  useState,
  type KeyboardEventHandler,
  type Ref,
} from 'react';

import type { DocumentCommand, ProjectDocument, SceneNode } from '../model/types.js';
import { isNodeEffectivelyInteractive, useEditorStore } from './store.js';

interface LayersPanelProps {
  backgroundInert?: boolean;
  document: ProjectDocument;
  pageId: string;
  mutationDisabled: boolean;
  onSelectPage(pageId: string): void;
  execute(command: DocumentCommand): void;
  drawerOpen?: boolean;
  drawerModal?: boolean;
  onDrawerKeyDown?: KeyboardEventHandler<HTMLElement>;
  onCloseDrawer?(): void;
  panelRef?: Ref<HTMLElement>;
}

interface LayerRowProps extends LayersPanelProps {
  node: SceneNode;
  depth: number;
}

const nodeGlyph: Record<SceneNode['type'], string> = {
  frame: '⌗',
  rect: '▭',
  ellipse: '○',
  text: 'T',
  image: '▧',
  svg: '◇',
  component: '◆',
  instance: '◇',
};

function descendants(document: ProjectDocument, nodeId: string): Set<string> {
  const result = new Set<string>();
  const pending = [nodeId];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || result.has(current)) continue;
    result.add(current);
    pending.push(...(document.nodes[current]?.children ?? []));
  }
  return result;
}

function pageContainers(document: ProjectDocument, pageId: string, excludedNodeId: string) {
  const excluded = descendants(document, excludedNodeId);
  const pending = [...(document.pages[pageId]?.rootIds ?? [])];
  const containers: SceneNode[] = [];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const nodeId = pending.pop();
    if (nodeId === undefined || visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    if (!excluded.has(node.id) && (node.type === 'frame' || node.type === 'component')) {
      containers.push(node);
    }
    pending.push(...node.children);
  }
  return containers;
}

function LayerRow({ document, pageId, mutationDisabled, onSelectPage, execute, node, depth }: LayerRowProps) {
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(node.name);
  const [nameDirty, setNameDirty] = useState(false);
  const selectedIds = useEditorStore((state) => state.selectedIds);
  const setSelectedIds = useEditorStore((state) => state.setSelectedIds);
  const siblings = node.parentId === null
    ? document.pages[pageId]?.rootIds ?? []
    : document.nodes[node.parentId]?.children ?? [];
  const index = siblings.indexOf(node.id);
  const isSelected = selectedIds.includes(node.id);
  const isInteractive = isNodeEffectivelyInteractive(document, node.id);
  const isAncestorInteractive = node.parentId === null ||
    isNodeEffectivelyInteractive(document, node.parentId);
  const isStartEligible = node.parentId === null && (
    node.type === 'frame' || node.type === 'component' || node.type === 'instance'
  );
  const isStartNode = document.pages[pageId]?.flowStartNodeId === node.id;

  useLayoutEffect(() => {
    if (!nameDirty) setNameDraft(node.name);
  }, [nameDirty, node.name]);

  const select = (shiftKey: boolean): void => {
    if (!isInteractive) return;
    if (!shiftKey) {
      setSelectedIds([node.id]);
      return;
    }
    setSelectedIds(
      isSelected ? selectedIds.filter((id) => id !== node.id) : [...selectedIds, node.id],
    );
  };

  const reorder = (nextIndex: number): void => {
    execute({
      type: 'reorderNode',
      nodeId: node.id,
      pageId,
      parentId: node.parentId,
      index: nextIndex,
    });
  };
  const commitName = (): void => {
    setRenaming(false);
    const name = nameDraft.trim();
    if (name === '' || name === node.name) {
      setNameDraft(node.name);
      setNameDirty(false);
      return;
    }
    setNameDirty(false);
    execute({ type: 'updateNode', nodeId: node.id, patch: { name } });
  };
  const containers = pageContainers(document, pageId, node.id);

  return (
    <li className="layer-item">
      <div
        className={`layer-row${isSelected ? ' is-selected' : ''}${node.visible ? '' : ' is-hidden'}`}
        style={{ paddingLeft: 10 + depth * 16 }}
      >
        {renaming ? (
          <label className="layer-rename">
            <span className="sr-only">{node.name} 레이어 이름</span>
            <input
              aria-label={`${node.name} 레이어 이름`}
              autoFocus
              value={nameDraft}
              onChange={(event) => {
                setNameDraft(event.target.value);
                setNameDirty(true);
              }}
              onBlur={commitName}
              onKeyDown={(event) => {
                if (event.key === 'Enter') event.currentTarget.blur();
                if (event.key === 'Escape') {
                  setNameDraft(node.name);
                  setNameDirty(false);
                  setRenaming(false);
                }
              }}
            />
          </label>
        ) : (
          <button
            type="button"
            className="layer-main"
            aria-label={`${node.name} 레이어 선택`}
            aria-pressed={isSelected}
            disabled={!isInteractive}
            onDoubleClick={() => setRenaming(true)}
            onClick={(event) => select(event.shiftKey)}
          >
            <span className="layer-glyph" aria-hidden="true">{nodeGlyph[node.type]}</span>
            <span className="layer-name">{node.name}</span>
          </button>
        )}
        <div className="layer-actions">
          {isStartEligible && (
            <button
              type="button"
              aria-label={`${node.name} 시작 화면으로 설정`}
              aria-pressed={isStartNode}
              title="시작 화면으로 설정"
              disabled={mutationDisabled || !isInteractive || isStartNode}
              onClick={() => execute({
                type: 'updatePage',
                pageId,
                patch: { flowStartNodeId: node.id },
              })}
            >▶</button>
          )}
          <button
            type="button"
            aria-label={`${node.name} 이름 바꾸기`}
            disabled={mutationDisabled || !isInteractive}
            onClick={() => setRenaming(true)}
          >✎</button>
          <select
            aria-label={`${node.name} 상위 레이어`}
            value={node.parentId ?? '__root__'}
            disabled={mutationDisabled || !isInteractive}
            onChange={(event) => {
              const parentId = event.target.value === '__root__' ? null : event.target.value;
              if (parentId === node.parentId) return;
              execute({
                type: 'reparentNode',
                nodeId: node.id,
                pageId,
                parentId,
                index: parentId === null
                  ? document.pages[pageId]?.rootIds.length ?? 0
                  : document.nodes[parentId]?.children.length ?? 0,
              });
            }}
          >
            <option value="__root__">페이지 루트</option>
            {containers.map((container) => (
              <option key={container.id} value={container.id}>{container.name}</option>
            ))}
          </select>
          <button
            type="button"
            aria-label={`${node.name} 삭제`}
            title="삭제"
            disabled={mutationDisabled || !isInteractive}
            onClick={() => execute({ type: 'deleteNode', nodeId: node.id })}
          >×</button>
          <button
            type="button"
            aria-label={`${node.name} ${node.visible ? '숨기기' : '보이기'}`}
            title={node.visible ? '숨기기' : '보이기'}
            disabled={mutationDisabled || !isAncestorInteractive || node.locked}
            onClick={() => execute({
              type: 'updateNode', nodeId: node.id, patch: { visible: !node.visible },
            })}
          >
            {node.visible ? '◉' : '◎'}
          </button>
          <button
            type="button"
            aria-label={`${node.name} ${node.locked ? '잠금 해제' : '잠그기'}`}
            title={node.locked ? '잠금 해제' : '잠그기'}
            disabled={mutationDisabled || !isAncestorInteractive}
            onClick={() => execute({
              type: 'updateNode', nodeId: node.id, patch: { locked: !node.locked },
            })}
          >
            {node.locked ? '▣' : '▢'}
          </button>
          <button
            type="button"
            aria-label={`${node.name} 위로 이동`}
            title="위로 이동"
            disabled={mutationDisabled || !isInteractive}
            onClick={() => reorder(index + 1)}
          >↑</button>
          <button
            type="button"
            aria-label={`${node.name} 아래로 이동`}
            title="아래로 이동"
            disabled={mutationDisabled || !isInteractive}
            onClick={() => reorder(Math.max(0, index - 1))}
          >↓</button>
        </div>
      </div>
      {node.children.length > 0 && (
        <ul className="layer-children">
          {[...node.children].reverse().map((childId) => {
            const child = document.nodes[childId];
            return child === undefined ? null : (
              <LayerRow
                key={child.id}
                document={document}
                pageId={pageId}
                mutationDisabled={mutationDisabled}
                onSelectPage={onSelectPage}
                execute={execute}
                node={child}
                depth={depth + 1}
              />
            );
          })}
        </ul>
      )}
    </li>
  );
}

interface PageRowProps {
  document: ProjectDocument;
  pageId: string;
  currentPageId: string;
  mutationDisabled: boolean;
  onSelectPage(pageId: string): void;
  execute(command: DocumentCommand): void;
}

function PageRow({
  document,
  pageId,
  currentPageId,
  mutationDisabled,
  onSelectPage,
  execute,
}: PageRowProps) {
  const page = document.pages[pageId];
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState(page?.name ?? '');
  const [nameDirty, setNameDirty] = useState(false);
  useLayoutEffect(() => {
    if (!nameDirty && page !== undefined) setNameDraft(page.name);
  }, [nameDirty, page?.name]);
  if (page === undefined) return null;
  const commitName = (): void => {
    setRenaming(false);
    const name = nameDraft.trim();
    if (name === '' || name === page.name) {
      setNameDraft(page.name);
      setNameDirty(false);
      return;
    }
    setNameDirty(false);
    execute({ type: 'updatePage', pageId: page.id, patch: { name } });
  };
  return (
    <div className={`page-row${page.id === currentPageId ? ' is-current' : ''}`}>
      {renaming ? (
        <input
          aria-label={`${page.name} 페이지 이름`}
          autoFocus
          value={nameDraft}
          onChange={(event) => {
            setNameDraft(event.target.value);
            setNameDirty(true);
          }}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
            if (event.key === 'Escape') {
              setNameDraft(page.name);
              setNameDirty(false);
              setRenaming(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          aria-label={`${page.name} 페이지`}
          aria-current={page.id === currentPageId ? 'page' : undefined}
          onClick={() => onSelectPage(page.id)}
        >
          <span aria-hidden="true">{page.flowStart === true ? '▶' : '▤'}</span>
          {page.name}
        </button>
      )}
      <div className="page-actions">
        <button type="button" aria-label={`${page.name} 페이지 이름 바꾸기`} disabled={mutationDisabled} onClick={() => setRenaming(true)}>✎</button>
        <button
          type="button"
          aria-label={`${page.name} 프로토타입 시작으로 설정`}
          aria-pressed={page.flowStart === true}
          disabled={mutationDisabled || page.flowStart === true}
          onClick={() => execute({ type: 'updatePage', pageId: page.id, patch: { flowStart: true } })}
        >▶</button>
        <button
          type="button"
          aria-label={`${page.name} 페이지 삭제`}
          disabled={mutationDisabled || document.pageOrder.length <= 1}
          onClick={() => execute({ type: 'deletePage', pageId: page.id })}
        >×</button>
      </div>
    </div>
  );
}

let pageSequence = 0;

export function LayersPanel({
  backgroundInert = false,
  document,
  pageId,
  mutationDisabled,
  onSelectPage,
  execute,
  drawerOpen = false,
  drawerModal = false,
  onDrawerKeyDown,
  onCloseDrawer = () => undefined,
  panelRef,
}: LayersPanelProps) {
  const page = document.pages[pageId];
  return (
    <aside
      ref={panelRef}
      className={`left-panel${drawerOpen ? ' is-drawer-open' : ''}`}
      aria-label="페이지와 레이어"
      aria-modal={drawerModal || undefined}
      inert={backgroundInert}
      role={drawerModal ? 'dialog' : undefined}
      onKeyDown={onDrawerKeyDown}
    >
      <button
        data-drawer-close="true"
        className="layers-drawer-close"
        type="button"
        aria-label="레이어 패널 닫기"
        onClick={onCloseDrawer}
      >×</button>
      <section className="pages-section">
        <div className="panel-heading">
          <h2>페이지</h2>
          <span>{document.pageOrder.length}</span>
          <button
            type="button"
            aria-label="페이지 추가"
            disabled={mutationDisabled}
            onClick={() => {
              pageSequence += 1;
              execute({
                type: 'createPage',
                page: {
                  id: `page-${Date.now().toString(36)}-${pageSequence.toString(36)}`,
                  name: '새 페이지',
                  rootIds: [],
                },
              });
            }}
          >＋</button>
        </div>
        <nav className="page-list" aria-label="문서 페이지">
          {document.pageOrder.map((id) => (
            <PageRow
              key={id}
              document={document}
              pageId={id}
              currentPageId={pageId}
              mutationDisabled={mutationDisabled}
              onSelectPage={onSelectPage}
              execute={execute}
            />
          ))}
        </nav>
      </section>
      <section className="layers-section">
        <div className="panel-heading">
          <h2>레이어</h2>
          <span>{page?.rootIds.length ?? 0}</span>
        </div>
        <ul className="layers-tree">
          {[...(page?.rootIds ?? [])].reverse().map((nodeId) => {
            const node = document.nodes[nodeId];
            return node === undefined ? null : (
              <LayerRow
                key={node.id}
                document={document}
                pageId={pageId}
                mutationDisabled={mutationDisabled}
                onSelectPage={onSelectPage}
                execute={execute}
                node={node}
                depth={0}
              />
            );
          })}
        </ul>
      </section>
    </aside>
  );
}
