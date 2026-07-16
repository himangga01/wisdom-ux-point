import type { DocumentCommand, ProjectDocument, SceneNode } from '../model/types.js';
import { isNodeEffectivelyInteractive, useEditorStore } from './store.js';

interface LayersPanelProps {
  document: ProjectDocument;
  pageId: string;
  mutationDisabled: boolean;
  onSelectPage(pageId: string): void;
  execute(command: DocumentCommand): void;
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

function LayerRow({ document, pageId, mutationDisabled, onSelectPage, execute, node, depth }: LayerRowProps) {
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

  return (
    <li className="layer-item">
      <div
        className={`layer-row${isSelected ? ' is-selected' : ''}${node.visible ? '' : ' is-hidden'}`}
        style={{ paddingLeft: 10 + depth * 16 }}
      >
        <button
          type="button"
          className="layer-main"
          aria-label={`${node.name} 레이어 선택`}
          aria-pressed={isSelected}
          disabled={!isInteractive}
          onClick={(event) => select(event.shiftKey)}
        >
          <span className="layer-glyph" aria-hidden="true">{nodeGlyph[node.type]}</span>
          <span className="layer-name">{node.name}</span>
        </button>
        <div className="layer-actions">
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

export function LayersPanel({
  document,
  pageId,
  mutationDisabled,
  onSelectPage,
  execute,
}: LayersPanelProps) {
  const page = document.pages[pageId];
  return (
    <aside className="left-panel" aria-label="페이지와 레이어">
      <section className="pages-section">
        <div className="panel-heading">
          <h2>페이지</h2>
          <span>{document.pageOrder.length}</span>
        </div>
        <nav className="page-list" aria-label="문서 페이지">
          {document.pageOrder.map((id) => {
            const candidate = document.pages[id];
            return candidate === undefined ? null : (
              <button
                type="button"
                key={candidate.id}
                aria-label={`${candidate.name} 페이지`}
                aria-current={candidate.id === pageId ? 'page' : undefined}
                className={candidate.id === pageId ? 'is-current' : ''}
                onClick={() => onSelectPage(candidate.id)}
              >
                <span aria-hidden="true">▤</span>
                {candidate.name}
              </button>
            );
          })}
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
