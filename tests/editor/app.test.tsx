// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore, useEditorStore } from '../../src/editor/store.js';
import type { ProjectDocument } from '../../src/model/types.js';
import { fixtureApi, rectDocument, twoPageDocument } from './fixtures.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const originalMatchMedia = window.matchMedia;
const originalInnerWidth = window.innerWidth;

function useViewportWidth(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(max-width: 640px)' ? width <= 640 : width <= 900,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    })),
  });
  window.dispatchEvent(new Event('resize'));
}

afterEach(() => {
  cleanup();
  resetEditorStore();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: originalMatchMedia,
  });
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    value: originalInnerWidth,
  });
});

describe('editor shell', () => {
  it('offers an explicit retry after the first document load fails', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    api.getDocument.mockRejectedValueOnce(new Error('연결 실패')).mockResolvedValue(rectDocument());
    render(<App api={api} />);

    expect(await screen.findByText('연결 실패')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '문서 다시 불러오기' }));

    expect(await screen.findByText('Rectangle')).toBeInTheDocument();
    expect(api.getDocument).toHaveBeenCalledTimes(2);
  });

  it('announces repository recovery in Korean without exposing a local path', async () => {
    const api = fixtureApi();
    api.getServiceStatus = async () => ({
      revision: 0,
      recovery: {
        state: 'recovered-from-backup',
        message: '손상된 문서를 백업에서 복구했습니다.',
        quarantinedFile: 'document.corrupt-1-test.json',
      },
    });

    render(<App api={api} />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('손상된 문서를 백업에서 복구했습니다.');
    expect(alert).toHaveTextContent('document.corrupt-1-test.json');
    expect(alert).not.toHaveTextContent('C:\\');
  });

  it('shows multi-selection state in properties and toggles the responsive drawer', async () => {
    const user = userEvent.setup();
    render(<App api={fixtureApi(twoPageDocument())} />);
    await screen.findByText('Rectangle');
    await waitFor(() => expect(useEditorStore.getState().activePageId).toBe('page-1'));
    useEditorStore.setState({ selectedIds: ['frame-1', 'rect-1'] });

    expect(await screen.findByText('2개 레이어를 선택했습니다.')).toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: '속성 패널 열기' });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('속성 패널')).toHaveClass('is-drawer-open');
  });

  it('toggles and closes the accessible narrow Layers drawer', async () => {
    const user = userEvent.setup();
    render(<App api={fixtureApi()} />);
    await screen.findByText('Rectangle');

    const toggle = screen.getByRole('button', { name: '레이어 패널 열기' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('페이지와 레이어')).toHaveClass('is-drawer-open');

    await user.click(screen.getByRole('button', { name: '레이어 패널 닫기' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText('페이지와 레이어')).not.toHaveClass('is-drawer-open');
  });

  it('makes the 390px drawers mutually exclusive modal focus traps and restores their triggers', async () => {
    useViewportWidth(390);
    const user = userEvent.setup();
    render(<App api={fixtureApi()} />);
    await screen.findByText('Rectangle');

    const layersTrigger = screen.getByRole('button', { name: '레이어 패널 열기' });
    const propertiesTrigger = screen.getByRole('button', { name: '속성 패널 열기' });
    await user.click(propertiesTrigger);
    expect(screen.getByRole('dialog', { name: '속성 패널' })).toBeInTheDocument();

    fireEvent.click(layersTrigger);
    expect(screen.queryByRole('dialog', { name: '속성 패널' })).not.toBeInTheDocument();
    const drawer = screen.getByRole('dialog', { name: '페이지와 레이어' });
    const close = within(drawer).getByRole('button', { name: '레이어 패널 닫기' });
    expect(close).toHaveFocus();
    expect(layersTrigger.closest('header')).toHaveAttribute('inert');
    expect(screen.getByLabelText('디자인 캔버스').closest('main')).toHaveAttribute('inert');
    expect(screen.getByLabelText('속성 패널')).toHaveAttribute('inert');

    const focusable = Array.from(drawer.querySelectorAll<HTMLElement>(
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ));
    const last = focusable.at(-1);
    if (last === undefined) throw new Error('drawer has no focusable controls');
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(close).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '페이지와 레이어' })).not.toBeInTheDocument();
    expect(layersTrigger).toHaveFocus();
  });

  it('treats the properties panel as a modal drawer only at its 900px breakpoint', async () => {
    useViewportWidth(800);
    const user = userEvent.setup();
    render(<App api={fixtureApi()} />);
    await screen.findByText('Rectangle');

    const trigger = screen.getByRole('button', { name: '속성 패널 열기' });
    await user.click(trigger);
    expect(screen.getByRole('dialog', { name: '속성 패널' })).toBeInTheDocument();
    expect(within(screen.getByRole('dialog', { name: '속성 패널' })).getByRole(
      'button',
      { name: '속성 패널 닫기' },
    )).toHaveFocus();
    expect(trigger.closest('header')).toHaveAttribute('inert');
    expect(screen.getByLabelText('디자인 캔버스').closest('main')).toHaveAttribute('inert');
    expect(screen.getByLabelText('페이지와 레이어')).toHaveAttribute('inert');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: '속성 패널' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('keeps the export menu keyboard focus contract for every opening and closing path', async () => {
    const user = userEvent.setup();
    render(<App api={fixtureApi()} />);
    const trigger = await screen.findByRole('button', { name: '내보내기' });
    const preview = screen.getByRole('button', { name: '프로토타입 미리보기' });

    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    trigger.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    await user.keyboard(' ');
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(preview).toHaveFocus();

    await user.click(trigger);
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    await user.keyboard('{Shift>}{Tab}{/Shift}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('disables unavailable history actions and follows SSE capability state', async () => {
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');
    const undo = screen.getByRole('button', { name: '실행 취소' });
    const redo = screen.getByRole('button', { name: '다시 실행' });

    expect(undo).toBeDisabled();
    expect(redo).toBeDisabled();
    fireEvent.click(undo);
    expect(api.undo).not.toHaveBeenCalled();

    api.emitRevision({
      revision: 1,
      changedNodeIds: [],
      kind: 'commit',
      canUndo: true,
      canRedo: false,
    } as Parameters<typeof api.emitRevision>[0] & { canUndo: boolean; canRedo: boolean });
    await waitFor(() => expect(undo).not.toBeDisabled());
    expect(redo).toBeDisabled();
  });

  it('keeps history capabilities ordered by their source revision', async () => {
    const status = deferred<Awaited<ReturnType<NonNullable<ReturnType<typeof fixtureApi>['getServiceStatus']>>>>();
    const api = fixtureApi();
    api.getServiceStatus = () => status.promise;
    render(<App api={api} />);
    await screen.findByText('Rectangle');
    const undo = screen.getByRole('button', { name: '실행 취소' });
    const redo = screen.getByRole('button', { name: '다시 실행' });

    api.emitRevision({
      revision: 2,
      changedNodeIds: [],
      kind: 'commit',
      canUndo: true,
      canRedo: false,
    });
    await waitFor(() => expect(undo).not.toBeDisabled());

    api.emitRevision({
      revision: 1,
      changedNodeIds: [],
      kind: 'commit',
      canUndo: false,
      canRedo: true,
    });
    status.resolve({
      revision: 0,
      canUndo: false,
      canRedo: true,
      recovery: { state: 'clean', message: 'clean' },
    });

    await waitFor(() => expect(api.getDocument).toHaveBeenCalledTimes(2));
    expect(undo).not.toBeDisabled();
    expect(redo).toBeDisabled();
  });
  it('renders pages, layers, canvas, and inspect panel from the service document', async () => {
    render(<App api={fixtureApi()} />);

    expect(await screen.findByRole('button', { name: '모바일 앱 페이지' })).toBeInTheDocument();
    expect(screen.getByText('Rectangle')).toBeInTheDocument();
    expect(screen.getByLabelText('디자인 캔버스')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '속성' })).toBeInTheDocument();
    expect(screen.getByText('레이어 하나를 선택하면 편집할 수 있습니다.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '프로토타입 미리보기' })).toBeInTheDocument();
  });

  it('reloads the authoritative document after a revision event', async () => {
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');

    api.emitRevision({ revision: 1, changedNodeIds: ['rect-1'] });

    await waitFor(() => expect(api.getDocument).toHaveBeenCalledTimes(2));
  });

  it('coalesces revision bursts into one in-flight load and one latest follow-up', async () => {
    const api = fixtureApi();
    const first = deferred<ProjectDocument>();
    api.getDocument.mockImplementationOnce(() => first.promise);
    render(<App api={api} />);

    api.emitRevision({ revision: 1, changedNodeIds: [], kind: 'commit' });
    api.emitRevision({ revision: 2, changedNodeIds: [], kind: 'commit' });
    api.emitRevision({ revision: 3, changedNodeIds: [], kind: 'commit' });
    expect(api.getDocument).toHaveBeenCalledTimes(1);

    first.resolve(rectDocument());

    await waitFor(() => expect(api.getDocument).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTitle('서비스 문서 리비전')).toHaveTextContent('r3'));
  });

  it('never lets an older document request overwrite a newer revision', async () => {
    const api = fixtureApi();
    const first = deferred<ProjectDocument>();
    const second = deferred<ProjectDocument>();
    api.getDocument
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    render(<App api={api} />);

    api.emitRevision({ revision: 2, changedNodeIds: ['rect-1'] });
    expect(api.getDocument).toHaveBeenCalledTimes(1);
    first.resolve(rectDocument());
    await waitFor(() => expect(api.getDocument).toHaveBeenCalledTimes(2));
    const latest = rectDocument();
    latest.revision = 2;
    latest.pages['page-1']!.name = '최신 페이지';
    second.resolve(latest);
    expect(await screen.findByRole('button', { name: '최신 페이지 페이지' })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '오래된 페이지 페이지' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '최신 페이지 페이지' })).toBeInTheDocument();
  });

  it('switches the rendered page and clears selection from the previous page', async () => {
    const user = userEvent.setup();
    render(<App api={fixtureApi(twoPageDocument())} />);
    await user.click(await screen.findByLabelText('Rectangle 레이어 선택'));
    expect(useEditorStore.getState().selectedIds).toEqual(['rect-1']);

    await user.click(screen.getByRole('button', { name: '두 번째 페이지 페이지' }));

    expect(useEditorStore.getState().activePageId).toBe('page-2');
    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(screen.queryByTestId('node-rect-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('node-rect-2')).toBeInTheDocument();
    expect(screen.getByText('Second Rectangle')).toBeInTheDocument();
  });

  it('does not select a created node after the user switches pages while creation is pending', async () => {
    const user = userEvent.setup();
    const initial = twoPageDocument();
    const api = fixtureApi(initial);
    const pending = deferred<Awaited<ReturnType<typeof api.execute>>>();
    api.execute.mockImplementationOnce(() => pending.promise);
    render(<App api={api} />);

    const canvas = await screen.findByLabelText('디자인 캔버스');
    await user.click(screen.getByRole('button', { name: '사각형 도구' }));
    fireEvent.pointerDown(canvas, { clientX: 600, clientY: 300, pointerId: 91 });
    fireEvent.pointerUp(canvas, { clientX: 600, clientY: 300, pointerId: 91 });
    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
    const command = api.execute.mock.calls[0]?.[0];
    if (command?.type !== 'createNode') throw new Error('create command missing');

    await user.click(screen.getByRole('button', { name: '두 번째 페이지 페이지' }));
    const committed = structuredClone(initial);
    committed.revision = 1;
    committed.nodes[command.node.id] = command.node;
    committed.pages[command.pageId]!.rootIds.push(command.node.id);
    pending.resolve({ revision: 1, changedNodeIds: [command.node.id], document: committed });

    await waitFor(() => expect(screen.getByTitle('서비스 문서 리비전')).toHaveTextContent('r1'));
    expect(useEditorStore.getState().activePageId).toBe('page-2');
    expect(useEditorStore.getState().selectedIds).toEqual([]);
    expect(screen.queryByTestId(`node-${command.node.id}`)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '기하' })).not.toBeInTheDocument();

    fireEvent.keyDown(canvas, { key: 'Delete' });
    expect(api.execute).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: '내보내기' }));
    await user.click(screen.getByRole('menuitem', { name: 'SVG 내보내기' }));
    expect(api.exportDocument).toHaveBeenCalledWith(expect.not.objectContaining({ nodeIds: expect.anything() }));
  });

  it('connects selection to properties and opens Preview from the toolbar', async () => {
    const user = userEvent.setup();
    render(<App api={fixtureApi()} />);

    await user.click(await screen.findByLabelText('Rectangle 레이어 선택'));
    expect(screen.getByRole('heading', { name: '기하' })).toBeInTheDocument();
    expect(screen.getByLabelText('너비')).toHaveValue('120');

    const opener = screen.getByRole('button', { name: '프로토타입 미리보기' });
    const background = screen.getByTestId('editor-background');
    await user.click(opener);
    expect(screen.getByRole('dialog', { name: '프로토타입 미리보기' })).toBeInTheDocument();
    expect(background).toHaveAttribute('aria-hidden', 'true');
    expect(background).toHaveAttribute('inert');
    await user.click(screen.getByRole('button', { name: '미리보기 닫기' }));
    expect(screen.queryByRole('dialog', { name: '프로토타입 미리보기' })).not.toBeInTheDocument();
    expect(background).not.toHaveAttribute('aria-hidden');
    expect(background).not.toHaveAttribute('inert');
    expect(opener).toHaveFocus();
  });
});
