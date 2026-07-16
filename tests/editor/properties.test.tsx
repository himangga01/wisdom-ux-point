// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PropertiesPanel } from '../../src/editor/PropertiesPanel.js';
import { applyCommand } from '../../src/model/reducer.js';
import type {
  ComponentNode,
  DocumentCommand,
  FrameNode,
  InstanceNode,
  ProjectDocument,
  TextNode,
} from '../../src/model/types.js';
import { expansionDocument, fixtureApi, rectDocument } from './fixtures.js';

function autoLayoutDocument(): ProjectDocument {
  const document = rectDocument();
  const frame = document.nodes['frame-1'] as FrameNode;
  frame.autoLayout = {
    direction: 'vertical',
    paddingTop: 16,
    paddingRight: 16,
    paddingBottom: 16,
    paddingLeft: 16,
    gap: 12,
    mainAxisAlignment: 'start',
    crossAxisAlignment: 'start',
  };
  return document;
}

function componentDocument(): ProjectDocument {
  const document = rectDocument();
  const component: ComponentNode = {
    ...(document.nodes['frame-1'] as FrameNode),
    type: 'component',
    name: '카드 컴포넌트',
    componentKey: 'card',
    children: ['label-1'],
  };
  const label: TextNode = {
    ...document.nodes['rect-1']!,
    id: 'label-1',
    type: 'text',
    name: '카드 제목',
    parentId: component.id,
    text: '기본 제목',
    fontFamily: 'Inter',
    fontSize: 16,
    fontWeight: 600,
    lineHeight: 24,
    textAlign: 'left',
  };
  const instance: InstanceNode = {
    ...document.nodes['rect-1']!,
    id: 'instance-1',
    type: 'instance',
    name: '카드 인스턴스',
    parentId: null,
    x: 520,
    componentId: component.id,
    overrides: {},
  };
  document.pages['page-1']!.rootIds = [component.id, instance.id];
  document.nodes = {
    [component.id]: component,
    [label.id]: label,
    [instance.id]: instance,
  };
  return document;
}

function commandExecutor(api = fixtureApi()) {
  return {
    api,
    execute: vi.fn((command: DocumentCommand, expectedRevision: number) =>
      api.execute(command, expectedRevision)),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('properties panel', () => {
  it('shows only bounded root controls when component expansion exceeds the editor budget', () => {
    const document = expansionDocument();
    expect(() => render(
      <PropertiesPanel
        document={document}
        selectedId="expansion-root"
        mutationDisabled={false}
        execute={vi.fn()}
      />,
    )).not.toThrow();

    expect(screen.getByRole('status')).toHaveTextContent('컴포넌트 확장이 안전 한도');
    expect(screen.getByLabelText('너비')).toHaveValue('120');
    expect(screen.getByRole('button', { name: '인스턴스 분리' })).toBeDisabled();
  });

  it('preserves dirty fields across unrelated revisions while pristine fields synchronize', async () => {
    const user = userEvent.setup();
    const document = autoLayoutDocument();
    const { execute } = commandExecutor();
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '333');

    const unrelatedRevision = structuredClone(document);
    unrelatedRevision.revision = 1;
    (unrelatedRevision.nodes['frame-1'] as FrameNode).height = 900;
    unrelatedRevision.nodes['rect-1']!.fill = '#00b894';
    view.rerender(
      <PropertiesPanel
        document={unrelatedRevision}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    expect(screen.getByLabelText('너비')).toHaveValue('333');
    expect(screen.getByLabelText('높이')).toHaveValue('900');
  });

  it('disables every control while pending and reconciles a submitted draft after reload', async () => {
    const user = userEvent.setup();
    const document = autoLayoutDocument();
    const completion = deferred<unknown>();
    const execute = vi.fn(() => completion.promise);
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '333');
    await user.click(screen.getByRole('button', { name: '기하 적용' }));
    for (const control of screen.getByLabelText('속성 패널').querySelectorAll('button,input,select,textarea')) {
      expect(control).toBeDisabled();
    }

    const reloaded = structuredClone(document);
    reloaded.revision = 1;
    (reloaded.nodes['frame-1'] as FrameNode).width = 240;
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled={true}
        execute={execute}
      />,
    );
    expect(screen.getByLabelText('너비')).toHaveValue('333');

    await act(async () => {
      completion.resolve(undefined);
      await completion.promise;
    });
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );
    await waitFor(() => expect(screen.getByLabelText('너비')).toHaveValue('240'));
  });

  it('disables all panel controls when App reports a pending mutation', () => {
    const { execute } = commandExecutor();
    render(
      <PropertiesPanel
        document={autoLayoutDocument()}
        selectedId="frame-1"
        mutationDisabled
        execute={execute}
      />,
    );

    for (const control of screen.getByLabelText('속성 패널').querySelectorAll('button,input,select,textarea')) {
      expect(control).toBeDisabled();
    }
  });

  it('resets only the submitted style draft and preserves dirty geometry after reload', async () => {
    const user = userEvent.setup();
    const document = autoLayoutDocument();
    const completion = deferred<unknown>();
    const execute = vi.fn(() => completion.promise);
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '333');
    await user.clear(screen.getByLabelText('불투명도'));
    await user.type(screen.getByLabelText('불투명도'), '0.8');
    await user.click(screen.getByRole('button', { name: '스타일 적용' }));

    const command = execute.mock.calls[0]?.[0] as DocumentCommand;
    const reloaded = applyCommand(document, command).document;
    reloaded.nodes['frame-1']!.opacity = 0.75;
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled
        execute={execute}
      />,
    );
    await act(async () => {
      completion.resolve(undefined);
      await completion.promise;
    });
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('불투명도')).toHaveValue('0.75'));
    expect(screen.getByLabelText('너비')).toHaveValue('333');
  });

  it('preserves unrelated dirty drafts after a component action reload', async () => {
    const user = userEvent.setup();
    const document = rectDocument();
    const completion = deferred<unknown>();
    const execute = vi.fn(() => completion.promise);
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '333');
    await user.click(screen.getByRole('button', { name: '컴포넌트 만들기' }));

    const command = execute.mock.calls[0]?.[0] as DocumentCommand;
    const reloaded = applyCommand(document, command).document;
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled
        execute={execute}
      />,
    );
    await act(async () => {
      completion.resolve(undefined);
      await completion.promise;
    });
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await waitFor(() => expect(screen.getByRole('button', { name: '인스턴스 만들기' })).toBeEnabled());
    expect(screen.getByLabelText('너비')).toHaveValue('333');
  });

  it('updates auto layout and sizing through one batch command', async () => {
    const user = userEvent.setup();
    const document = autoLayoutDocument();
    const { execute } = commandExecutor();
    render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('간격'));
    await user.type(screen.getByLabelText('간격'), '24');
    await user.selectOptions(screen.getByLabelText('가로 크기'), 'hug');
    await user.click(screen.getByRole('button', { name: '오토 레이아웃 적용' }));

    expect(execute).toHaveBeenCalledWith(
      {
        type: 'batch',
        operations: [
          expect.objectContaining({
            type: 'updateNode',
            nodeId: 'frame-1',
            patch: expect.objectContaining({
              autoLayout: expect.objectContaining({ gap: 24 }),
              horizontalSizing: 'hug',
            }),
          }),
        ],
      },
      0,
    );
  });

  it('edits geometry, appearance, and typography with canonical node patches', async () => {
    const user = userEvent.setup();
    const document = componentDocument();
    const { execute } = commandExecutor();
    render(
      <PropertiesPanel
        document={document}
        selectedId="label-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    expect(screen.getByRole('heading', { name: '기하' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '스타일' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '텍스트' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '자식 크기' })).toBeInTheDocument();

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '180');
    await user.click(screen.getByRole('button', { name: '기하 적용' }));
    await user.clear(screen.getByLabelText('불투명도'));
    await user.type(screen.getByLabelText('불투명도'), '0.75');
    await user.click(screen.getByRole('button', { name: '스타일 적용' }));
    await user.clear(screen.getByLabelText('내용'));
    await user.type(screen.getByLabelText('내용'), '새 제목');
    await user.click(screen.getByRole('button', { name: '텍스트 적용' }));

    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'updateNode', nodeId: 'label-1', patch: expect.objectContaining({ width: 180 }) }),
      0,
    );
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ type: 'updateNode', nodeId: 'label-1', patch: expect.objectContaining({ opacity: 0.75 }) }),
      0,
    );
    expect(execute).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ type: 'updateNode', nodeId: 'label-1', patch: expect.objectContaining({ text: '새 제목' }) }),
      0,
    );
  });

  it('writes instance sizing and appearance edits into root overrides', async () => {
    const user = userEvent.setup();
    const document = componentDocument();
    const instance = document.nodes['instance-1'] as InstanceNode;
    instance.rootOverrides = {};
    const execute = vi.fn().mockResolvedValue(undefined);
    render(
      <PropertiesPanel
        document={document}
        selectedId={instance.id}
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '222');
    await user.click(screen.getByRole('button', { name: '기하 적용' }));
    await user.clear(screen.getByLabelText('채우기'));
    await user.type(screen.getByLabelText('채우기'), '#abcdef');
    await user.click(screen.getByRole('button', { name: '스타일 적용' }));

    expect(execute).toHaveBeenNthCalledWith(1, {
      type: 'updateNode',
      nodeId: instance.id,
      patch: expect.objectContaining({
        x: instance.x,
        y: instance.y,
        rotation: instance.rotation,
        rootOverrides: expect.objectContaining({
          width: 222,
          height: (document.nodes[instance.componentId] as ComponentNode).height,
        }),
      }),
    }, document.revision);
    expect(execute).toHaveBeenNthCalledWith(2, {
      type: 'updateNode',
      nodeId: instance.id,
      patch: {
        rootOverrides: expect.objectContaining({ fill: '#abcdef' }),
      },
    }, document.revision);
  });

  it('rejects non-finite values and reports service validation errors in Korean', async () => {
    const user = userEvent.setup();
    const document = autoLayoutDocument();
    const api = fixtureApi(document);
    api.execute.mockRejectedValueOnce(new Error('opacity must be at most 1'));
    const execute = vi.fn((command: DocumentCommand, expectedRevision: number) =>
      api.execute(command, expectedRevision));
    render(
      <PropertiesPanel
        document={document}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('간격'));
    await user.type(screen.getByLabelText('간격'), 'Infinity');
    await user.click(screen.getByRole('button', { name: '오토 레이아웃 적용' }));
    expect(screen.getByRole('alert')).toHaveTextContent('유한한 숫자');
    expect(execute).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText('불투명도'));
    await user.type(screen.getByLabelText('불투명도'), '0.9');
    await user.click(screen.getByRole('button', { name: '스타일 적용' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('변경을 저장하지 못했습니다');
    expect(screen.getByRole('alert')).toHaveTextContent('불투명도는 1 이하여야 합니다');
  });

  it('creates a component and an instance with model-valid atomic commands', async () => {
    const user = userEvent.setup();
    const frameDocument = rectDocument();
    const { execute } = commandExecutor();
    const view = render(
      <PropertiesPanel
        document={frameDocument}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.click(screen.getByRole('button', { name: '컴포넌트 만들기' }));
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'batch',
        operations: expect.arrayContaining([
          { type: 'deleteNode', nodeId: 'frame-1' },
          expect.objectContaining({ type: 'createNode', node: expect.objectContaining({ id: 'frame-1', type: 'component' }) }),
        ]),
      }),
      0,
    );
    const conversion = execute.mock.calls[0]?.[0];
    expect(conversion).toBeDefined();
    const converted = applyCommand(frameDocument, conversion as DocumentCommand).document;
    expect(converted.nodes['frame-1']).toMatchObject({ type: 'component', children: ['rect-1'] });

    const components = componentDocument();
    view.rerender(
      <PropertiesPanel
        document={components}
        selectedId="frame-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );
    await user.click(screen.getByRole('button', { name: '인스턴스 만들기' }));
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'createNode',
        node: expect.objectContaining({ type: 'instance', componentId: 'frame-1', overrides: {} }),
      }),
      0,
    );
    const creation = execute.mock.calls[1]?.[0];
    expect(creation).toBeDefined();
    const withInstance = applyCommand(components, creation as DocumentCommand).document;
    expect(Object.values(withInstance.nodes)).toContainEqual(
      expect.objectContaining({ type: 'instance', componentId: 'frame-1' }),
    );
  });

  it('applies an instance override and detaches it through one batch command', async () => {
    const user = userEvent.setup();
    const document = componentDocument();
    const { execute } = commandExecutor();
    render(
      <PropertiesPanel
        document={document}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('텍스트 오버라이드'));
    await user.type(screen.getByLabelText('텍스트 오버라이드'), '인스턴스 제목');
    await user.click(screen.getByRole('button', { name: '오버라이드 적용' }));
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        type: 'updateNode',
        nodeId: 'instance-1',
        patch: { overrides: { 'label-1': expect.objectContaining({ text: '인스턴스 제목' }) } },
      }),
      0,
    );

    await user.click(screen.getByRole('button', { name: '인스턴스 분리' }));
    expect(execute).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: 'batch',
        operations: expect.arrayContaining([
          { type: 'deleteNode', nodeId: 'instance-1' },
          expect.objectContaining({ type: 'createNode', node: expect.objectContaining({ id: 'instance-1', type: 'frame' }) }),
        ]),
      }),
      0,
    );
    const detachment = execute.mock.calls[1]?.[0];
    expect(detachment).toBeDefined();
    const detached = applyCommand(document, detachment as DocumentCommand).document;
    expect(detached.nodes['instance-1']).toMatchObject({ type: 'frame' });
    expect(detached.nodes['instance-1']?.children).toHaveLength(1);
  });

  it('synchronizes pristine Instance overrides after Undo while preserving dirty fields', async () => {
    const user = userEvent.setup();
    const document = componentDocument();
    const { execute } = commandExecutor();
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    const serverRevision = structuredClone(document);
    serverRevision.revision = 1;
    (serverRevision.nodes['instance-1'] as InstanceNode).overrides = {
      'label-1': { text: '서버 제목', fill: '#123456' },
    };
    view.rerender(
      <PropertiesPanel
        document={serverRevision}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );
    expect(screen.getByLabelText('텍스트 오버라이드')).toHaveValue('서버 제목');
    expect(screen.getByLabelText('채우기 오버라이드')).toHaveValue('#123456');

    await user.clear(screen.getByLabelText('텍스트 오버라이드'));
    await user.type(screen.getByLabelText('텍스트 오버라이드'), '로컬 초안');
    const undoRevision = structuredClone(serverRevision);
    undoRevision.revision = 2;
    (undoRevision.nodes['instance-1'] as InstanceNode).overrides = {
      'label-1': { text: 'Undo 제목', fill: '#abcdef' },
    };
    view.rerender(
      <PropertiesPanel
        document={undoRevision}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    expect(screen.getByLabelText('텍스트 오버라이드')).toHaveValue('로컬 초안');
    expect(screen.getByLabelText('채우기 오버라이드')).toHaveValue('#abcdef');
  });

  it('repairs the Instance override target when master descendants change', () => {
    const document = componentDocument();
    const { execute } = commandExecutor();
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    const changedMaster = structuredClone(document);
    changedMaster.revision = 1;
    const oldLabel = changedMaster.nodes['label-1'] as TextNode;
    const nextLabel: TextNode = {
      ...oldLabel,
      id: 'label-2',
      name: '새 제목',
      text: '새 마스터 제목',
    };
    (changedMaster.nodes['frame-1'] as ComponentNode).children = [nextLabel.id];
    delete changedMaster.nodes['label-1'];
    changedMaster.nodes[nextLabel.id] = nextLabel;
    (changedMaster.nodes['instance-1'] as InstanceNode).overrides = {};
    view.rerender(
      <PropertiesPanel
        document={changedMaster}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    expect(screen.getByLabelText('오버라이드 대상')).toHaveValue('label-2');
    expect(screen.getByLabelText('텍스트 오버라이드')).toHaveValue('새 마스터 제목');
  });

  it('reconciles only a submitted Instance override and keeps dirty geometry', async () => {
    const user = userEvent.setup();
    const document = componentDocument();
    const completion = deferred<unknown>();
    const execute = vi.fn(() => completion.promise);
    const view = render(
      <PropertiesPanel
        document={document}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.clear(screen.getByLabelText('너비'));
    await user.type(screen.getByLabelText('너비'), '333');
    await user.clear(screen.getByLabelText('텍스트 오버라이드'));
    await user.type(screen.getByLabelText('텍스트 오버라이드'), '보낼 제목');
    await user.click(screen.getByRole('button', { name: '오버라이드 적용' }));

    const command = execute.mock.calls[0]?.[0] as DocumentCommand;
    const reloaded = applyCommand(document, command).document;
    (reloaded.nodes['instance-1'] as InstanceNode).overrides['label-1'] = {
      text: '저장된 제목', fill: '#654321', visible: true,
    };
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="instance-1"
        mutationDisabled
        execute={execute}
      />,
    );
    await act(async () => {
      completion.resolve(undefined);
      await completion.promise;
    });
    view.rerender(
      <PropertiesPanel
        document={reloaded}
        selectedId="instance-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('텍스트 오버라이드')).toHaveValue('저장된 제목'));
    expect(screen.getByLabelText('채우기 오버라이드')).toHaveValue('#654321');
    expect(screen.getByLabelText('너비')).toHaveValue('333');
  });

  it('updates prototype navigation and copies inspect CSS', async () => {
    const user = userEvent.setup();
    const document = rectDocument();
    document.pageOrder.push('page-2');
    document.pages['page-2'] = { id: 'page-2', name: '결제 완료', rootIds: [] };
    const { execute } = commandExecutor();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    render(
      <PropertiesPanel
        document={document}
        selectedId="rect-1"
        mutationDisabled={false}
        execute={execute}
      />,
    );

    await user.selectOptions(screen.getByLabelText('동작'), 'navigate');
    await user.selectOptions(screen.getByLabelText('이동할 페이지'), 'page-2');
    await user.click(screen.getByRole('button', { name: '프로토타입 적용' }));
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateNode',
        nodeId: 'rect-1',
        patch: { prototypeInteraction: { trigger: 'click', action: 'navigate', destinationPageId: 'page-2' } },
      }),
      0,
    );

    await user.click(screen.getByRole('button', { name: 'CSS 복사' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('position: absolute;'));
    expect(screen.getByText('CSS를 복사했습니다.')).toBeInTheDocument();
  });
});
