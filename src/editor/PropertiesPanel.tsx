import { useMemo, useState, type ReactNode } from 'react';

import { detachInstance } from '../model/components.js';
import { inspectNode } from '../model/inspect.js';
import type {
  AtomicDocumentCommand,
  AutoLayout,
  ComponentNode,
  DocumentCommand,
  InstanceNode,
  InstanceOverride,
  NodePatch,
  ProjectDocument,
  SceneNode,
  SizingMode,
  TextNode,
} from '../model/types.js';

export interface PropertiesPanelProps {
  document: ProjectDocument;
  selectedId?: string;
  mutationDisabled: boolean;
  execute(command: DocumentCommand, expectedRevision: number): void | Promise<unknown>;
}

type NumericRule = {
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
};

type Notice = { kind: 'error' | 'success'; text: string } | null;

const defaultAutoLayout: AutoLayout = {
  direction: 'vertical',
  paddingTop: 16,
  paddingRight: 16,
  paddingBottom: 16,
  paddingLeft: 16,
  gap: 12,
  mainAxisAlignment: 'start',
  crossAxisAlignment: 'start',
};

function errorText(error: unknown): string {
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : '서비스가 요청을 거부했습니다.';
}

function finiteNumber(value: string, label: string, rule: NumericRule = {}): number {
  const parsed = Number(value);
  if (value.trim() === '' || !Number.isFinite(parsed)) {
    throw new Error(`${label}에는 유한한 숫자를 입력하세요.`);
  }
  if (rule.minimum !== undefined && parsed < rule.minimum) {
    throw new Error(`${label}은(는) ${rule.minimum} 이상이어야 합니다.`);
  }
  if (rule.maximum !== undefined && parsed > rule.maximum) {
    throw new Error(`${label}은(는) ${rule.maximum} 이하여야 합니다.`);
  }
  if (rule.exclusiveMinimum !== undefined && parsed <= rule.exclusiveMinimum) {
    throw new Error(`${label}은(는) ${rule.exclusiveMinimum}보다 커야 합니다.`);
  }
  return parsed;
}

function pageIdForNode(document: ProjectDocument, nodeId: string): string | undefined {
  for (const pageId of document.pageOrder) {
    const page = document.pages[pageId];
    if (page === undefined) continue;
    const pending = [...page.rootIds];
    const visited = new Set<string>();
    while (pending.length > 0) {
      const currentId = pending.pop();
      if (currentId === undefined || visited.has(currentId)) continue;
      if (currentId === nodeId) return page.id;
      visited.add(currentId);
      const current = document.nodes[currentId];
      if (current !== undefined) pending.push(...current.children);
    }
  }
  return undefined;
}

function nodeIndex(document: ProjectDocument, pageId: string, node: SceneNode): number {
  if (node.parentId !== null) {
    return document.nodes[node.parentId]?.children.indexOf(node.id) ?? 0;
  }
  return document.pages[pageId]?.rootIds.indexOf(node.id) ?? 0;
}

function createSubtreeOperations(
  document: ProjectDocument,
  pageId: string,
  rootId: string,
  rootReplacement: SceneNode,
  index: number,
): AtomicDocumentCommand[] {
  const operations: AtomicDocumentCommand[] = [];
  const append = (nodeId: string, isRoot: boolean): void => {
    const source = isRoot ? rootReplacement : document.nodes[nodeId];
    if (source === undefined) throw new Error(`노드 ${nodeId}을(를) 찾을 수 없습니다.`);
    const childIds = isRoot ? document.nodes[rootId]?.children ?? [] : source.children;
    operations.push({
      type: 'createNode',
      pageId,
      node: { ...structuredClone(source), children: [] } as SceneNode,
      ...(isRoot ? { index } : {}),
    });
    childIds.forEach((childId) => append(childId, false));
  };
  append(rootId, true);
  return operations;
}

function componentCommand(document: ProjectDocument, frame: Extract<SceneNode, { type: 'frame' }>): DocumentCommand {
  const pageId = pageIdForNode(document, frame.id);
  if (pageId === undefined) throw new Error('선택한 프레임이 페이지에 연결되어 있지 않습니다.');
  const { type: _type, children: _children, ...base } = frame;
  const component: ComponentNode = {
    ...base,
    type: 'component',
    children: [],
    componentKey: `local/${frame.id}`,
    autoLayout: structuredClone(frame.autoLayout),
  };
  return {
    type: 'batch',
    operations: [
      { type: 'deleteNode', nodeId: frame.id },
      ...createSubtreeOperations(
        document,
        pageId,
        frame.id,
        component,
        nodeIndex(document, pageId, frame),
      ),
    ],
  };
}

function nextNodeId(document: ProjectDocument, prefix: string): string {
  let suffix = 1;
  while (document.nodes[`${prefix}-${suffix}`] !== undefined) suffix += 1;
  return `${prefix}-${suffix}`;
}

function instanceCommand(document: ProjectDocument, component: ComponentNode): DocumentCommand {
  const pageId = pageIdForNode(document, component.id);
  if (pageId === undefined) throw new Error('컴포넌트가 페이지에 연결되어 있지 않습니다.');
  const {
    type: _type,
    children: _children,
    componentKey: _componentKey,
    autoLayout: _autoLayout,
    clipContent: _clipContent,
    ...base
  } = component;
  const instance: InstanceNode = {
    ...base,
    id: nextNodeId(document, 'instance'),
    type: 'instance',
    name: `${component.name} 인스턴스`,
    children: [],
    x: component.x + 24,
    y: component.y + 24,
    componentId: component.id,
    overrides: {},
  };
  return {
    type: 'createNode',
    pageId,
    node: instance,
    index: nodeIndex(document, pageId, component) + 1,
  };
}

function detachCommand(document: ProjectDocument, instance: InstanceNode): DocumentCommand {
  const pageId = pageIdForNode(document, instance.id);
  if (pageId === undefined) throw new Error('인스턴스가 페이지에 연결되어 있지 않습니다.');
  const index = nodeIndex(document, pageId, instance);
  const detached = detachInstance(document, instance.id);
  const detachedRoot = detached.nodes[instance.id];
  if (detachedRoot === undefined) throw new Error('분리된 프레임을 만들지 못했습니다.');
  return {
    type: 'batch',
    operations: [
      { type: 'deleteNode', nodeId: instance.id },
      ...createSubtreeOperations(detached, pageId, instance.id, detachedRoot, index),
    ],
  };
}

function descendants(document: ProjectDocument, rootId: string): SceneNode[] {
  const result: SceneNode[] = [];
  const root = document.nodes[rootId];
  const pending = root === undefined ? [] : [...root.children];
  while (pending.length > 0) {
    const nodeId = pending.shift();
    if (nodeId === undefined) continue;
    const node = document.nodes[nodeId];
    if (node === undefined) continue;
    result.push(node);
    pending.unshift(...node.children);
  }
  return result;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="property-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function NumberField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
}) {
  return (
    <Field label={label}>
      <input
        aria-label={label}
        inputMode="decimal"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="property-group">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function SelectedProperties({
  document,
  node,
  mutationDisabled,
  execute,
}: Omit<PropertiesPanelProps, 'selectedId'> & { node: SceneNode }) {
  const [notice, setNotice] = useState<Notice>(null);
  const [isSubmitting, setSubmitting] = useState(false);
  const [geometry, setGeometry] = useState(() => ({
    x: String(node.x),
    y: String(node.y),
    width: String(node.width),
    height: String(node.height),
    rotation: String(node.rotation),
  }));
  const [appearance, setAppearance] = useState(() => ({
    fill: node.fill,
    stroke: node.stroke,
    strokeWidth: String(node.strokeWidth),
    opacity: String(node.opacity),
    cornerRadius: String(node.cornerRadius),
  }));
  const [sizing, setSizing] = useState(() => ({
    horizontal: node.horizontalSizing,
    vertical: node.verticalSizing,
  }));
  const textNode = node.type === 'text' ? node : null;
  const [typography, setTypography] = useState(() => textNode === null ? null : ({
    text: textNode.text,
    fontFamily: textNode.fontFamily,
    fontSize: String(textNode.fontSize),
    fontWeight: String(textNode.fontWeight),
    lineHeight: String(textNode.lineHeight),
    textAlign: textNode.textAlign,
  }));
  const supportsAutoLayout = node.type === 'frame' || node.type === 'component';
  const initialLayout = supportsAutoLayout ? node.autoLayout : null;
  const [layoutEnabled, setLayoutEnabled] = useState(initialLayout !== null);
  const [layout, setLayout] = useState(() => {
    const source = initialLayout ?? defaultAutoLayout;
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
  });
  const initialInteraction = node.prototypeInteraction ?? null;
  const [prototypeAction, setPrototypeAction] = useState<'none' | 'navigate' | 'back'>(
    initialInteraction?.action ?? 'none',
  );
  const [destinationPageId, setDestinationPageId] = useState(
    initialInteraction?.action === 'navigate'
      ? initialInteraction.destinationPageId
      : document.pageOrder[0] ?? '',
  );
  const inspection = useMemo(() => inspectNode(document, node.id), [document, node.id]);
  const disabled = mutationDisabled || isSubmitting || node.locked;

  const submit = async (makeCommand: () => DocumentCommand): Promise<void> => {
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
    } catch (error) {
      setNotice({
        kind: 'error',
        text: `변경을 저장하지 못했습니다. ${errorText(error)}`,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const patchCommand = (patch: NodePatch): DocumentCommand => ({
    type: 'updateNode',
    nodeId: node.id,
    patch,
  });

  const applyGeometry = (): void => {
    void submit(() => patchCommand({
      x: finiteNumber(geometry.x, 'X'),
      y: finiteNumber(geometry.y, 'Y'),
      width: finiteNumber(geometry.width, '너비', { minimum: 0 }),
      height: finiteNumber(geometry.height, '높이', { minimum: 0 }),
      rotation: finiteNumber(geometry.rotation, '회전'),
    }));
  };

  const applyAppearance = (): void => {
    void submit(() => patchCommand({
      fill: appearance.fill,
      stroke: appearance.stroke,
      strokeWidth: finiteNumber(appearance.strokeWidth, '선 두께', { minimum: 0 }),
      opacity: finiteNumber(appearance.opacity, '불투명도', { minimum: 0, maximum: 1 }),
      cornerRadius: finiteNumber(appearance.cornerRadius, '모서리 반경', { minimum: 0 }),
    }));
  };

  const applySizing = (): void => {
    void submit(() => patchCommand({
      horizontalSizing: sizing.horizontal,
      verticalSizing: sizing.vertical,
    }));
  };

  const applyTypography = (): void => {
    if (typography === null) return;
    void submit(() => patchCommand({
      text: typography.text,
      fontFamily: typography.fontFamily,
      fontSize: finiteNumber(typography.fontSize, '글자 크기', { exclusiveMinimum: 0 }),
      fontWeight: finiteNumber(typography.fontWeight, '글자 굵기', { exclusiveMinimum: 0 }),
      lineHeight: finiteNumber(typography.lineHeight, '줄 높이', { exclusiveMinimum: 0 }),
      textAlign: typography.textAlign,
    }));
  };

  const applyAutoLayout = (): void => {
    if (!supportsAutoLayout) return;
    void submit(() => ({
      type: 'batch',
      operations: [{
        type: 'updateNode',
        nodeId: node.id,
        patch: {
          horizontalSizing: sizing.horizontal,
          verticalSizing: sizing.vertical,
          autoLayout: layoutEnabled
            ? {
                direction: layout.direction,
                paddingTop: finiteNumber(layout.paddingTop, '위 패딩', { minimum: 0 }),
                paddingRight: finiteNumber(layout.paddingRight, '오른쪽 패딩', { minimum: 0 }),
                paddingBottom: finiteNumber(layout.paddingBottom, '아래 패딩', { minimum: 0 }),
                paddingLeft: finiteNumber(layout.paddingLeft, '왼쪽 패딩', { minimum: 0 }),
                gap: finiteNumber(layout.gap, '간격', { minimum: 0 }),
                mainAxisAlignment: layout.mainAxisAlignment,
                crossAxisAlignment: layout.crossAxisAlignment,
              }
            : null,
        },
      }],
    }));
  };

  const applyPrototype = (): void => {
    void submit(() => {
      if (prototypeAction === 'navigate' && document.pages[destinationPageId] === undefined) {
        throw new Error('이동할 문서 페이지를 선택하세요.');
      }
      return patchCommand({
        prototypeInteraction: prototypeAction === 'none'
          ? null
          : prototypeAction === 'back'
            ? { trigger: 'click', action: 'back' }
            : { trigger: 'click', action: 'navigate', destinationPageId },
      });
    });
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
    <aside className="properties-panel" aria-label="속성 패널">
      <div className="panel-heading properties-heading">
        <div>
          <h2>속성</h2>
          <span className="properties-selection-name">{node.name}</span>
        </div>
        <span className="live-dot" title="서비스 문서와 동기화됨" />
      </div>
      <div className="properties-scroll">
        {node.locked && <p className="property-lock-note">잠긴 레이어는 속성을 변경할 수 없습니다.</p>}
        {notice !== null && (
          <p className={`property-notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}

        <Group title="기하">
          <div className="property-grid two-columns">
            <NumberField label="X" value={geometry.x} onChange={(x) => setGeometry({ ...geometry, x })} />
            <NumberField label="Y" value={geometry.y} onChange={(y) => setGeometry({ ...geometry, y })} />
            <NumberField label="너비" value={geometry.width} onChange={(width) => setGeometry({ ...geometry, width })} />
            <NumberField label="높이" value={geometry.height} onChange={(height) => setGeometry({ ...geometry, height })} />
            <NumberField label="회전" value={geometry.rotation} onChange={(rotation) => setGeometry({ ...geometry, rotation })} />
          </div>
          <button className="property-apply" type="button" disabled={disabled} onClick={applyGeometry}>기하 적용</button>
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

        {typography !== null && (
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
              <input type="checkbox" checked={layoutEnabled} onChange={(event) => setLayoutEnabled(event.target.checked)} />
              오토 레이아웃 사용
            </label>
            <Field label="방향">
              <select aria-label="방향" value={layout.direction} disabled={!layoutEnabled} onChange={(event) => setLayout({ ...layout, direction: event.target.value as AutoLayout['direction'] })}>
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
                <select aria-label="주축 정렬" value={layout.mainAxisAlignment} disabled={!layoutEnabled} onChange={(event) => setLayout({ ...layout, mainAxisAlignment: event.target.value as AutoLayout['mainAxisAlignment'] })}>
                  <option value="start">시작</option>
                  <option value="center">가운데</option>
                  <option value="end">끝</option>
                  <option value="space-between">사이 균등</option>
                </select>
              </Field>
              <Field label="교차축 정렬">
                <select aria-label="교차축 정렬" value={layout.crossAxisAlignment} disabled={!layoutEnabled} onChange={(event) => setLayout({ ...layout, crossAxisAlignment: event.target.value as AutoLayout['crossAxisAlignment'] })}>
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
          submit={submit}
        />

        <Group title="프로토타입">
          <p className="property-hint">
            시작 페이지: {document.pageOrder.find((pageId) => document.pages[pageId]?.flowStart)?.trim() || '지정되지 않음'}
          </p>
          <Field label="동작">
            <select aria-label="동작" value={prototypeAction} onChange={(event) => setPrototypeAction(event.target.value as typeof prototypeAction)}>
              <option value="none">없음</option>
              <option value="navigate">페이지로 이동</option>
              <option value="back">뒤로</option>
            </select>
          </Field>
          {prototypeAction === 'navigate' && (
            <Field label="이동할 페이지">
              <select aria-label="이동할 페이지" value={destinationPageId} onChange={(event) => setDestinationPageId(event.target.value)}>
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
      </div>
    </aside>
  );
}

function ComponentGroup({
  document,
  node,
  disabled,
  submit,
}: {
  document: ProjectDocument;
  node: SceneNode;
  disabled: boolean;
  submit(makeCommand: () => DocumentCommand): Promise<void>;
}) {
  if (node.type === 'frame') {
    return (
      <Group title="컴포넌트">
        <p className="property-hint">선택한 프레임과 하위 레이어를 로컬 컴포넌트로 전환합니다.</p>
        <button className="property-apply" type="button" disabled={disabled} onClick={() => void submit(() => componentCommand(document, node))}>컴포넌트 만들기</button>
      </Group>
    );
  }
  if (node.type === 'component') {
    return (
      <Group title="컴포넌트">
        <div className="inspect-metadata"><span>로컬 키</span><code>{node.componentKey}</code></div>
        <button className="property-apply" type="button" disabled={disabled} onClick={() => void submit(() => instanceCommand(document, node))}>인스턴스 만들기</button>
      </Group>
    );
  }
  if (node.type === 'instance') {
    return <InstanceControls document={document} instance={node} disabled={disabled} submit={submit} />;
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
  submit(makeCommand: () => DocumentCommand): Promise<void>;
}) {
  const targets = descendants(document, instance.componentId);
  const [targetId, setTargetId] = useState(targets[0]?.id ?? '');
  const target = document.nodes[targetId];
  const currentOverride = instance.overrides[targetId];
  const [text, setText] = useState(
    target?.type === 'text' ? currentOverride?.text ?? target.text : '',
  );
  const [fill, setFill] = useState(currentOverride?.fill ?? target?.fill ?? '');
  const [visible, setVisible] = useState(currentOverride?.visible ?? target?.visible ?? true);

  const selectTarget = (nextTargetId: string): void => {
    setTargetId(nextTargetId);
    const nextTarget = document.nodes[nextTargetId];
    const override = instance.overrides[nextTargetId];
    setText(nextTarget?.type === 'text' ? override?.text ?? nextTarget.text : '');
    setFill(override?.fill ?? nextTarget?.fill ?? '');
    setVisible(override?.visible ?? nextTarget?.visible ?? true);
  };

  const applyOverride = (): void => {
    void submit(() => {
      if (target === undefined) throw new Error('오버라이드할 하위 레이어를 선택하세요.');
      const override: InstanceOverride = { fill, visible };
      if (target.type === 'text') override.text = text;
      return {
        type: 'updateNode',
        nodeId: instance.id,
        patch: {
          overrides: {
            ...instance.overrides,
            [target.id]: override,
          },
        },
      };
    });
  };

  return (
    <Group title="컴포넌트">
      <div className="inspect-metadata"><span>원본</span><code>{instance.componentId}</code></div>
      {targets.length === 0 ? (
        <p className="property-hint">원본 컴포넌트에 오버라이드할 하위 레이어가 없습니다.</p>
      ) : (
        <>
          <Field label="오버라이드 대상">
            <select aria-label="오버라이드 대상" value={targetId} onChange={(event) => selectTarget(event.target.value)}>
              {targets.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
            </select>
          </Field>
          {target?.type === 'text' && (
            <Field label="텍스트 오버라이드">
              <input aria-label="텍스트 오버라이드" value={text} onChange={(event) => setText(event.target.value)} />
            </Field>
          )}
          <Field label="채우기 오버라이드">
            <input aria-label="채우기 오버라이드" value={fill} onChange={(event) => setFill(event.target.value)} />
          </Field>
          <label className="property-toggle">
            <input type="checkbox" checked={visible} onChange={(event) => setVisible(event.target.checked)} />
            보이기 오버라이드
          </label>
          <button className="property-apply" type="button" disabled={disabled} onClick={applyOverride}>오버라이드 적용</button>
        </>
      )}
      <button className="property-secondary" type="button" disabled={disabled} onClick={() => void submit(() => detachCommand(document, instance))}>인스턴스 분리</button>
    </Group>
  );
}

export function PropertiesPanel({ document, selectedId, mutationDisabled, execute }: PropertiesPanelProps) {
  const node = selectedId === undefined ? undefined : document.nodes[selectedId];
  if (node === undefined) {
    return (
      <aside className="properties-panel" aria-label="속성 패널">
        <div className="panel-heading properties-heading">
          <h2>속성</h2>
          <span className="live-dot" title="서비스 문서와 동기화됨" />
        </div>
        <div className="properties-empty">
          <span className="properties-icon" aria-hidden="true">◇</span>
          <strong>레이어를 선택하세요</strong>
          <p>레이어 하나를 선택하면 편집할 수 있습니다.</p>
        </div>
      </aside>
    );
  }
  return (
    <SelectedProperties
      key={`${node.id}:${document.revision}`}
      document={document}
      node={node}
      mutationDisabled={mutationDisabled}
      execute={execute}
    />
  );
}
