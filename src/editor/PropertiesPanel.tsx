import { useEffect, useMemo, useRef, useState } from 'react';

import { inspectNode } from '../model/inspect.js';
import type { KeyboardEventHandler, Ref } from 'react';
import { resolveNodeResult } from '../model/components.js';
import type {
  AutoLayout,
  DocumentCommand,
  InstanceNode,
  ProjectDocument,
  SceneNode,
  SizingMode,
  TextNode,
} from '../model/types.js';
import {
  buildAppearanceCommand,
  buildAutoLayoutCommand,
  buildComponentCommand,
  buildDetachCommand,
  buildGeometryCommand,
  buildInstanceAppearanceCommand,
  buildInstanceGeometryCommand,
  buildInstanceCommand,
  buildOverrideCommand,
  buildPrototypeCommand,
  buildSizingCommand,
  buildTypographyCommand,
  componentDescendants,
  DEFAULT_AUTO_LAYOUT,
  type PrototypeAction,
} from './propertyCommands.js';
import { Field, Group, NumberField } from './PropertyControls.js';
import { koreanErrorMessage } from './errors.js';
import { usePropertyDraft } from './usePropertyDraft.js';

export interface PropertiesPanelProps {
  backgroundInert?: boolean;
  document: ProjectDocument;
  selectedId?: string;
  selectedCount?: number;
  mutationDisabled: boolean;
  execute(command: DocumentCommand, expectedRevision: number): void | Promise<unknown>;
  drawerOpen?: boolean;
  drawerModal?: boolean;
  onDrawerKeyDown?: KeyboardEventHandler<HTMLElement>;
  onCloseDrawer?(): void;
  panelRef?: Ref<HTMLElement>;
}

type Notice = { kind: 'error' | 'success'; text: string } | null;

function errorText(error: unknown): string {
  return koreanErrorMessage(error, '서비스가 요청을 거부했습니다.');
}


function SelectedProperties({
  backgroundInert = false,
  document,
  node,
  mutationDisabled,
  execute,
  drawerOpen = false,
  drawerModal = false,
  onDrawerKeyDown,
  onCloseDrawer,
  panelRef,
}: Omit<PropertiesPanelProps, 'selectedId'> & { node: SceneNode }) {
  const [notice, setNotice] = useState<Notice>(null);
  const [isSubmitting, setSubmitting] = useState(false);
  const [awaitingReconcile, setAwaitingReconcile] = useState(false);
  const submittedRevision = useRef<number | null>(null);
  const pendingReset = useRef<(() => void) | null>(null);
  const resolution = useMemo(
    () => node.type === 'instance'
      ? resolveNodeResult(document, node.id)
      : { ok: true as const, node },
    [document, node],
  );
  const resolvedRoot = resolution.node;
  const hasComponentLimit = !resolution.ok;
  const geometrySource = useMemo(() => ({
    x: String(node.x),
    y: String(node.y),
    width: String(resolvedRoot.width),
    height: String(resolvedRoot.height),
    rotation: String(node.rotation),
  }), [node, resolvedRoot.height, resolvedRoot.width]);
  const [geometry, setGeometry, resetGeometry] = usePropertyDraft(geometrySource);
  const appearanceSource = useMemo(() => ({
    fill: resolvedRoot.fill,
    stroke: resolvedRoot.stroke,
    strokeWidth: String(resolvedRoot.strokeWidth),
    opacity: String(resolvedRoot.opacity),
    cornerRadius: String(resolvedRoot.cornerRadius),
  }), [resolvedRoot]);
  const [appearance, setAppearance, resetAppearance] = usePropertyDraft(appearanceSource);
  const sizingSource = useMemo(() => ({
    horizontal: node.horizontalSizing,
    vertical: node.verticalSizing,
  }), [node]);
  const [sizing, setSizing, resetSizing] = usePropertyDraft(sizingSource);
  const textNode = node.type === 'text' ? node : null;
  const typographySource = useMemo(() => textNode === null ? ({
    text: '', fontFamily: '', fontSize: '', fontWeight: '', lineHeight: '', textAlign: 'left' as const,
  }) : ({
    text: textNode.text,
    fontFamily: textNode.fontFamily,
    fontSize: String(textNode.fontSize),
    fontWeight: String(textNode.fontWeight),
    lineHeight: String(textNode.lineHeight),
    textAlign: textNode.textAlign,
  }), [textNode]);
  const [typography, setTypography, resetTypography] = usePropertyDraft(typographySource);
  const supportsAutoLayout = node.type === 'frame' || node.type === 'component';
  const initialLayout = supportsAutoLayout ? node.autoLayout : null;
  const layoutModeSource = useMemo(() => ({ enabled: initialLayout !== null }), [initialLayout]);
  const [layoutMode, setLayoutMode, resetLayoutMode] = usePropertyDraft(layoutModeSource);
  const layoutSource = useMemo(() => {
    const source = initialLayout ?? DEFAULT_AUTO_LAYOUT;
    return {
      direction: source.direction,
      paddingTop: String(source.paddingTop),
      paddingRight: String(source.paddingRight),
      paddingBottom: String(source.paddingBottom),
      paddingLeft: String(source.paddingLeft),
      gap: String(source.gap),
      mainAxisAlignment: source.mainAxisAlignment,
      crossAxisAlignment: source.crossAxisAlignment,
    };
  }, [initialLayout]);
  const [layout, setLayout, resetLayout] = usePropertyDraft(layoutSource);
  const initialInteraction = node.prototypeInteraction ?? null;
  const prototypeSource = useMemo(() => ({
    action: (initialInteraction?.action ?? 'none') as PrototypeAction,
    destinationPageId: initialInteraction?.action === 'navigate'
      ? initialInteraction.destinationPageId
      : document.pageOrder[0] ?? '',
  }), [document.pageOrder, initialInteraction]);
  const [prototype, setPrototype, resetPrototype] = usePropertyDraft(prototypeSource);
  const draftSources = useRef({
    geometry: geometrySource,
    appearance: appearanceSource,
    sizing: sizingSource,
    typography: typographySource,
    layoutMode: layoutModeSource,
    layout: layoutSource,
    prototype: prototypeSource,
  });
  draftSources.current = {
    geometry: geometrySource,
    appearance: appearanceSource,
    sizing: sizingSource,
    typography: typographySource,
    layoutMode: layoutModeSource,
    layout: layoutSource,
    prototype: prototypeSource,
  };
  const inspection = useMemo(() => inspectNode(document, node.id), [document, node.id]);
  const disabled = mutationDisabled || isSubmitting || node.locked;
  const parent = node.parentId === null ? undefined : document.nodes[node.parentId];
  const isAutoLayoutChild =
    (parent?.type === 'frame' || parent?.type === 'component') && parent.autoLayout !== null;

  useEffect(() => {
    if (
      !awaitingReconcile ||
      submittedRevision.current === null ||
      submittedRevision.current === document.revision
    ) return;
    pendingReset.current?.();
    pendingReset.current = null;
    submittedRevision.current = null;
    setAwaitingReconcile(false);
  }, [
    awaitingReconcile,
    document.revision,
  ]);

  const submit = async (
    makeCommand: () => DocumentCommand,
    resetSubmittedDraft?: () => void,
  ): Promise<void> => {
    if (disabled) return;
    setNotice(null);
    let command: DocumentCommand;
    try {
      command = makeCommand();
    } catch (error) {
      setNotice({ kind: 'error', text: errorText(error) });
      return;
    }
    setSubmitting(true);
    try {
      await execute(command, document.revision);
      submittedRevision.current = document.revision;
      pendingReset.current = resetSubmittedDraft ?? null;
      setAwaitingReconcile(true);
    } catch (error) {
      setNotice({
        kind: 'error',
        text: `변경을 저장하지 못했습니다. ${errorText(error)}`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const applyGeometry = (): void => {
    void submit(
      () => node.type === 'instance'
        ? buildInstanceGeometryCommand(node, geometry, { includePosition: !isAutoLayoutChild })
        : buildGeometryCommand(node.id, geometry, { includePosition: !isAutoLayoutChild }),
      () => resetGeometry(draftSources.current.geometry),
    );
  };

  const applyAppearance = (): void => {
    void submit(
      () => node.type === 'instance'
        ? buildInstanceAppearanceCommand(node, appearance)
        : buildAppearanceCommand(node.id, appearance),
      () => resetAppearance(draftSources.current.appearance),
    );
  };

  const applySizing = (): void => {
    void submit(
      () => buildSizingCommand(node.id, sizing),
      () => resetSizing(draftSources.current.sizing),
    );
  };

  const applyTypography = (): void => {
    if (textNode === null) return;
    void submit(
      () => buildTypographyCommand(node.id, typography),
      () => resetTypography(draftSources.current.typography),
    );
  };

  const applyAutoLayout = (): void => {
    if (!supportsAutoLayout) return;
    void submit(
      () => buildAutoLayoutCommand(node.id, layoutMode.enabled, sizing, layout),
      () => {
        resetSizing(draftSources.current.sizing);
        resetLayoutMode(draftSources.current.layoutMode);
        resetLayout(draftSources.current.layout);
      },
    );
  };

  const applyPrototype = (): void => {
    void submit(
      () => buildPrototypeCommand(node.id, prototype.action, prototype.destinationPageId, document),
      () => resetPrototype(draftSources.current.prototype),
    );
  };

  const copyCss = async (): Promise<void> => {
    setNotice(null);
    try {
      if (navigator.clipboard?.writeText === undefined) {
        throw new Error('이 브라우저에서 클립보드를 사용할 수 없습니다.');
      }
      await navigator.clipboard.writeText(inspection.css);
      setNotice({ kind: 'success', text: 'CSS를 복사했습니다.' });
    } catch (error) {
      setNotice({ kind: 'error', text: `CSS를 복사하지 못했습니다. ${errorText(error)}` });
    }
  };

  return (
    <aside
      ref={panelRef}
      className={`properties-panel${drawerOpen ? ' is-drawer-open' : ''}`}
      aria-label="속성 패널"
      aria-modal={drawerModal || undefined}
      inert={backgroundInert}
      role={drawerModal ? 'dialog' : undefined}
      onKeyDown={onDrawerKeyDown}
    >
      <div className="panel-heading properties-heading">
        <div>
          <h2>속성</h2>
          <span className="properties-selection-name">{node.name}</span>
        </div>
        <span className="live-dot" title="서비스 문서와 동기화됨" />
        <button
          data-drawer-close="true"
          className="properties-drawer-close"
          type="button"
          aria-label="속성 패널 닫기"
          disabled={!drawerModal && (mutationDisabled || isSubmitting)}
          onClick={onCloseDrawer}
        >×</button>
      </div>
      <div className="properties-scroll">
        {hasComponentLimit && (
          <p className="property-lock-note" role="status">
            컴포넌트 확장이 안전 한도를 초과했습니다. 기본 속성만 표시합니다.
          </p>
        )}
        {node.locked && <p className="property-lock-note">잠긴 레이어는 속성을 변경할 수 없습니다.</p>}
        {notice !== null && (
          <p className={`property-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}

        <fieldset className="property-controls" disabled={mutationDisabled || isSubmitting}>
        <Group title="기하">
          <div className="property-grid two-columns">
            <NumberField label="X" value={geometry.x} disabled={isAutoLayoutChild} onChange={(x) => setGeometry({ ...geometry, x })} />
            <NumberField label="Y" value={geometry.y} disabled={isAutoLayoutChild} onChange={(y) => setGeometry({ ...geometry, y })} />
            <NumberField label="너비" value={geometry.width} onChange={(width) => setGeometry({ ...geometry, width })} />
            <NumberField label="높이" value={geometry.height} onChange={(height) => setGeometry({ ...geometry, height })} />
            <NumberField label="회전" value={geometry.rotation} onChange={(rotation) => setGeometry({ ...geometry, rotation })} />
          </div>
          <button className="property-apply" type="button" disabled={disabled} onClick={applyGeometry}>기하 적용</button>
          {isAutoLayoutChild && <p className="property-hint">Auto layout 자식의 X/Y 위치는 부모 레이아웃이 결정합니다.</p>}
        </Group>

        <Group title="스타일">
          <div className="property-grid two-columns">
            <Field label="채우기">
              <input aria-label="채우기" value={appearance.fill} onChange={(event) => setAppearance({ ...appearance, fill: event.target.value })} />
            </Field>
            <Field label="선">
              <input aria-label="선" value={appearance.stroke} onChange={(event) => setAppearance({ ...appearance, stroke: event.target.value })} />
            </Field>
            <NumberField label="선 두께" value={appearance.strokeWidth} onChange={(strokeWidth) => setAppearance({ ...appearance, strokeWidth })} />
            <NumberField label="불투명도" value={appearance.opacity} onChange={(opacity) => setAppearance({ ...appearance, opacity })} />
            <NumberField label="모서리 반경" value={appearance.cornerRadius} onChange={(cornerRadius) => setAppearance({ ...appearance, cornerRadius })} />
          </div>
          <button className="property-apply" type="button" disabled={disabled} onClick={applyAppearance}>스타일 적용</button>
        </Group>

        {textNode !== null && (
          <Group title="텍스트">
            <Field label="내용">
              <textarea aria-label="내용" rows={3} value={typography.text} onChange={(event) => setTypography({ ...typography, text: event.target.value })} />
            </Field>
            <div className="property-grid two-columns">
              <Field label="글꼴">
                <input aria-label="글꼴" value={typography.fontFamily} onChange={(event) => setTypography({ ...typography, fontFamily: event.target.value })} />
              </Field>
              <NumberField label="글자 크기" value={typography.fontSize} onChange={(fontSize) => setTypography({ ...typography, fontSize })} />
              <NumberField label="글자 굵기" value={typography.fontWeight} onChange={(fontWeight) => setTypography({ ...typography, fontWeight })} />
              <NumberField label="줄 높이" value={typography.lineHeight} onChange={(lineHeight) => setTypography({ ...typography, lineHeight })} />
              <Field label="정렬">
                <select aria-label="정렬" value={typography.textAlign} onChange={(event) => setTypography({ ...typography, textAlign: event.target.value as TextNode['textAlign'] })}>
                  <option value="left">왼쪽</option>
                  <option value="center">가운데</option>
                  <option value="right">오른쪽</option>
                </select>
              </Field>
            </div>
            <button className="property-apply" type="button" disabled={disabled} onClick={applyTypography}>텍스트 적용</button>
          </Group>
        )}

        <Group title="자식 크기">
          <div className="property-grid two-columns">
            <Field label="가로 크기">
              <select aria-label="가로 크기" value={sizing.horizontal} onChange={(event) => setSizing({ ...sizing, horizontal: event.target.value as SizingMode })}>
                <option value="fixed">고정</option>
                <option value="hug">내용에 맞춤</option>
                <option value="fill">채우기</option>
              </select>
            </Field>
            <Field label="세로 크기">
              <select aria-label="세로 크기" value={sizing.vertical} onChange={(event) => setSizing({ ...sizing, vertical: event.target.value as SizingMode })}>
                <option value="fixed">고정</option>
                <option value="hug">내용에 맞춤</option>
                <option value="fill">채우기</option>
              </select>
            </Field>
          </div>
          {!supportsAutoLayout && <button className="property-apply" type="button" disabled={disabled} onClick={applySizing}>크기 방식 적용</button>}
        </Group>

        {supportsAutoLayout && (
          <Group title="오토 레이아웃">
            <label className="property-toggle">
              <input type="checkbox" checked={layoutMode.enabled} onChange={(event) => setLayoutMode({ enabled: event.target.checked })} />
              오토 레이아웃 사용
            </label>
            <Field label="방향">
              <select aria-label="방향" value={layout.direction} disabled={!layoutMode.enabled} onChange={(event) => setLayout({ ...layout, direction: event.target.value as AutoLayout['direction'] })}>
                <option value="horizontal">가로</option>
                <option value="vertical">세로</option>
              </select>
            </Field>
            <div className="property-grid two-columns">
              <NumberField label="위 패딩" value={layout.paddingTop} onChange={(paddingTop) => setLayout({ ...layout, paddingTop })} />
              <NumberField label="오른쪽 패딩" value={layout.paddingRight} onChange={(paddingRight) => setLayout({ ...layout, paddingRight })} />
              <NumberField label="아래 패딩" value={layout.paddingBottom} onChange={(paddingBottom) => setLayout({ ...layout, paddingBottom })} />
              <NumberField label="왼쪽 패딩" value={layout.paddingLeft} onChange={(paddingLeft) => setLayout({ ...layout, paddingLeft })} />
              <NumberField label="간격" value={layout.gap} onChange={(gap) => setLayout({ ...layout, gap })} />
            </div>
            <div className="property-grid two-columns">
              <Field label="주축 정렬">
                <select aria-label="주축 정렬" value={layout.mainAxisAlignment} disabled={!layoutMode.enabled} onChange={(event) => setLayout({ ...layout, mainAxisAlignment: event.target.value as AutoLayout['mainAxisAlignment'] })}>
                  <option value="start">시작</option>
                  <option value="center">가운데</option>
                  <option value="end">끝</option>
                  <option value="space-between">사이 균등</option>
                </select>
              </Field>
              <Field label="교차축 정렬">
                <select aria-label="교차축 정렬" value={layout.crossAxisAlignment} disabled={!layoutMode.enabled} onChange={(event) => setLayout({ ...layout, crossAxisAlignment: event.target.value as AutoLayout['crossAxisAlignment'] })}>
                  <option value="start">시작</option>
                  <option value="center">가운데</option>
                  <option value="end">끝</option>
                </select>
              </Field>
            </div>
            <button className="property-apply" type="button" disabled={disabled} onClick={applyAutoLayout}>오토 레이아웃 적용</button>
          </Group>
        )}

        <ComponentGroup
          document={document}
          node={node}
          disabled={disabled}
          componentLimited={hasComponentLimit}
          submit={submit}
        />

        <Group title="프로토타입">
          <p className="property-hint">
            시작 페이지: {document.pageOrder.find((pageId) => document.pages[pageId]?.flowStart)?.trim() || '지정되지 않음'}
          </p>
          <Field label="동작">
            <select aria-label="동작" value={prototype.action} onChange={(event) => setPrototype({ ...prototype, action: event.target.value as PrototypeAction })}>
              <option value="none">없음</option>
              <option value="navigate">페이지로 이동</option>
              <option value="back">뒤로</option>
            </select>
          </Field>
          {prototype.action === 'navigate' && (
            <Field label="이동할 페이지">
              <select aria-label="이동할 페이지" value={prototype.destinationPageId} onChange={(event) => setPrototype({ ...prototype, destinationPageId: event.target.value })}>
                {document.pageOrder.map((pageId) => (
                  <option key={pageId} value={pageId}>{document.pages[pageId]?.name ?? pageId}</option>
                ))}
              </select>
            </Field>
          )}
          <button className="property-apply" type="button" disabled={disabled} onClick={applyPrototype}>프로토타입 적용</button>
        </Group>

        <Group title="검사">
          <div className="inspect-metadata">
            <span>{inspection.type}</span>
            <code>{inspection.nodeId}</code>
          </div>
          {inspection.groups.map((group) => (
            <details key={group.id} className="inspect-group">
              <summary>{group.label}</summary>
              <dl>
                {Object.entries(group.properties).map(([key, value]) => (
                  <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>
                ))}
              </dl>
            </details>
          ))}
          <pre className="inspect-css" aria-label="생성된 CSS">{inspection.css}</pre>
          <button className="property-apply" type="button" onClick={() => void copyCss()}>CSS 복사</button>
        </Group>
        </fieldset>
      </div>
    </aside>
  );
}

function ComponentGroup({
  document,
  node,
  disabled,
  componentLimited,
  submit,
}: {
  document: ProjectDocument;
  node: SceneNode;
  disabled: boolean;
  componentLimited: boolean;
  submit(makeCommand: () => DocumentCommand, resetSubmittedDraft?: () => void): Promise<void>;
}) {
  if (node.type === 'frame') {
    return (
      <Group title="컴포넌트">
        <p className="property-hint">선택한 프레임과 하위 레이어를 로컬 컴포넌트로 전환합니다.</p>
        <button className="property-apply" type="button" disabled={disabled} onClick={() => void submit(() => buildComponentCommand(document, node))}>컴포넌트 만들기</button>
      </Group>
    );
  }
  if (node.type === 'component') {
    return (
      <Group title="컴포넌트">
        <div className="inspect-metadata"><span>로컬 키</span><code>{node.componentKey}</code></div>
        <button className="property-apply" type="button" disabled={disabled} onClick={() => void submit(() => buildInstanceCommand(document, node))}>인스턴스 만들기</button>
      </Group>
    );
  }
  if (node.type === 'instance') {
    return <InstanceControls
      document={document}
      instance={node}
      disabled={disabled || componentLimited}
      submit={submit}
    />;
  }
  return (
    <Group title="컴포넌트">
      <p className="property-hint">프레임을 선택하면 컴포넌트로 만들 수 있습니다.</p>
    </Group>
  );
}

function InstanceControls({
  document,
  instance,
  disabled,
  submit,
}: {
  document: ProjectDocument;
  instance: InstanceNode;
  disabled: boolean;
  submit(makeCommand: () => DocumentCommand, resetSubmittedDraft?: () => void): Promise<void>;
}) {
  const targets = useMemo(
    () => componentDescendants(document, instance.componentId),
    [document, instance.componentId],
  );
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const target = targets.find((candidate) => candidate.id === targetId);

  useEffect(() => {
    if (!targets.some((candidate) => candidate.id === targetId)) {
      setTargetId(targets[0]?.id ?? '');
    }
  }, [targetId, targets]);

  return (
    <Group title="컴포넌트">
      <div className="inspect-metadata"><span>원본</span><code>{instance.componentId}</code></div>
      {targets.length === 0 ? (
        <p className="property-hint">원본 컴포넌트에 오버라이드할 하위 레이어가 없습니다.</p>
      ) : (
        <>
          <Field label="오버라이드 대상">
            <select aria-label="오버라이드 대상" value={targetId} onChange={(event) => setTargetId(event.target.value)}>
              {targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
            </select>
          </Field>
          {target !== undefined && (
            <InstanceOverrideEditor
              key={target.id}
              instance={instance}
              target={target}
              disabled={disabled}
              submit={submit}
            />
          )}
        </>
      )}
      <button className="property-secondary" type="button" disabled={disabled} onClick={() => void submit(() => buildDetachCommand(document, instance))}>인스턴스 분리</button>
    </Group>
  );
}

function InstanceOverrideEditor({
  instance,
  target,
  disabled,
  submit,
}: {
  instance: InstanceNode;
  target: SceneNode;
  disabled: boolean;
  submit(makeCommand: () => DocumentCommand, resetSubmittedDraft?: () => void): Promise<void>;
}) {
  const currentOverride = instance.overrides[target.id];
  const source = useMemo(() => ({
    text: target.type === 'text' ? currentOverride?.text ?? target.text : '',
    fill: currentOverride?.fill ?? target.fill,
    visible: currentOverride?.visible ?? target.visible,
  }), [currentOverride, target]);
  const [draft, setDraft, resetDraft] = usePropertyDraft(source);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const applyOverride = (): void => {
    void submit(
      () => buildOverrideCommand(instance, target, draft),
      () => resetDraft(sourceRef.current),
    );
  };

  return (
    <>
      {target.type === 'text' && (
        <Field label="텍스트 오버라이드">
          <input
            aria-label="텍스트 오버라이드"
            value={draft.text}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })}
          />
        </Field>
      )}
      <Field label="채우기 오버라이드">
        <input
          aria-label="채우기 오버라이드"
          value={draft.fill}
          onChange={(event) => setDraft({ ...draft, fill: event.target.value })}
        />
      </Field>
      <label className="property-toggle">
        <input
          type="checkbox"
          checked={draft.visible}
          onChange={(event) => setDraft({ ...draft, visible: event.target.checked })}
        />
        보이기 오버라이드
      </label>
      <button className="property-apply" type="button" disabled={disabled} onClick={applyOverride}>오버라이드 적용</button>
    </>
  );
}

export function PropertiesPanel({
  backgroundInert = false,
  document,
  selectedId,
  selectedCount = selectedId === undefined ? 0 : 1,
  mutationDisabled,
  execute,
  drawerOpen = false,
  drawerModal = false,
  onDrawerKeyDown,
  onCloseDrawer,
  panelRef,
}: PropertiesPanelProps) {
  const node = selectedId === undefined ? undefined : document.nodes[selectedId];
  if (node === undefined) {
    return (
      <aside
        ref={panelRef}
        className={`properties-panel${drawerOpen ? ' is-drawer-open' : ''}`}
        aria-label="속성 패널"
        aria-modal={drawerModal || undefined}
        inert={backgroundInert}
        role={drawerModal ? 'dialog' : undefined}
        onKeyDown={onDrawerKeyDown}
      >
        <div className="panel-heading properties-heading">
          <h2>속성</h2>
          <span className="live-dot" title="서비스 문서와 동기화됨" />
          <button
            data-drawer-close="true"
            className="properties-drawer-close"
            type="button"
            aria-label="속성 패널 닫기"
            disabled={!drawerModal && mutationDisabled}
            onClick={onCloseDrawer}
          >×</button>
        </div>
        <div className="properties-empty">
          <span className="properties-icon" aria-hidden="true">◇</span>
          <strong>{selectedCount > 1 ? `${selectedCount}개 레이어를 선택했습니다.` : '레이어를 선택하세요'}</strong>
          <p>{selectedCount > 1 ? '여러 레이어는 캔버스에서 함께 이동하거나 삭제할 수 있습니다.' : '레이어 하나를 선택하면 편집할 수 있습니다.'}</p>
        </div>
      </aside>
    );
  }
  return (
    <SelectedProperties
      key={node.id}
      document={document}
      node={node}
      mutationDisabled={mutationDisabled}
      execute={execute}
      drawerOpen={drawerOpen}
      drawerModal={drawerModal}
      backgroundInert={backgroundInert}
      onDrawerKeyDown={onDrawerKeyDown}
      onCloseDrawer={onCloseDrawer}
      panelRef={panelRef}
    />
  );
}
