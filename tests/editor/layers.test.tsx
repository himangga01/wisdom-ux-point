// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { fixtureApi, rectDocument } from './fixtures.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  resetEditorStore();
});

describe('layers panel', () => {
  it('marks an eligible root container as the page start screen', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);

    await user.click(await screen.findByLabelText('모바일 앱 시작 화면으로 설정'));

    expect(api.execute).toHaveBeenCalledWith({
      type: 'updatePage',
      pageId: 'page-1',
      patch: { flowStartNodeId: 'frame-1' },
    }, 0);
  });
  it('renames and reparents a layer through explicit controls', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');

    await user.click(screen.getByLabelText('Rectangle 이름 바꾸기'));
    const name = screen.getByLabelText('Rectangle 레이어 이름');
    await user.clear(name);
    await user.type(name, 'CTA');
    await user.keyboard('{Enter}');

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updateNode', nodeId: 'rect-1', patch: { name: 'CTA' } },
      0,
    );

    await user.selectOptions(screen.getByLabelText('CTA 상위 레이어'), '__root__');
    expect(api.execute).toHaveBeenLastCalledWith({
      type: 'reparentNode',
      nodeId: 'rect-1',
      pageId: 'page-1',
      parentId: null,
      index: 1,
    }, 1);
  });

  it('syncs pristine node and page rename drafts after an external revision', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await user.click(await screen.findByLabelText('Rectangle 이름 바꾸기'));
    await user.click(screen.getByLabelText('모바일 앱 페이지 이름 바꾸기'));

    const external = rectDocument();
    external.revision = 1;
    external.nodes['rect-1']!.name = 'MCP Rectangle';
    external.pages['page-1']!.name = 'MCP Page';
    api.getDocument.mockResolvedValueOnce(external);
    api.emitRevision({ revision: 1, changedNodeIds: ['rect-1'] });

    expect(await screen.findByLabelText('MCP Page 페이지 이름')).toHaveValue('MCP Page');
    await user.click(screen.getByLabelText('MCP Rectangle 이름 바꾸기'));
    expect(screen.getByLabelText('MCP Rectangle 레이어 이름')).toHaveValue('MCP Rectangle');
  });

  it('preserves a dirty rename draft when MCP refreshes the same node', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await user.click(await screen.findByLabelText('Rectangle 이름 바꾸기'));
    const draft = screen.getByLabelText('Rectangle 레이어 이름');
    await user.clear(draft);
    await user.type(draft, '로컬 초안');

    const external = rectDocument();
    external.revision = 1;
    external.nodes['rect-1']!.name = 'MCP 이름';
    api.getDocument.mockResolvedValueOnce(external);
    api.emitRevision({ revision: 1, changedNodeIds: ['rect-1'] });

    expect(await screen.findByLabelText('MCP 이름 레이어 이름')).toHaveValue('로컬 초안');
  });

  it('reconciles a submitted node name and then an undo without restoring a stale draft', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await user.click(await screen.findByLabelText('Rectangle 이름 바꾸기'));
    const input = screen.getByLabelText('Rectangle 레이어 이름');
    await user.clear(input);
    await user.type(input, 'CTA');

    const renamed = rectDocument();
    renamed.revision = 1;
    renamed.nodes['rect-1']!.name = 'CTA';
    api.getDocument.mockResolvedValueOnce(renamed);
    await user.keyboard('{Enter}');
    await screen.findByLabelText('CTA 레이어 선택');

    const undone = rectDocument();
    undone.revision = 2;
    api.getDocument.mockResolvedValueOnce(undone);
    await user.click(screen.getByLabelText('실행 취소'));
    await user.click(await screen.findByLabelText('Rectangle 이름 바꾸기'));

    expect(screen.getByLabelText('Rectangle 레이어 이름')).toHaveValue('Rectangle');
  });

  it('deletes an ordinary layer from the explicit layer action', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);

    await user.click(await screen.findByLabelText('Rectangle 삭제'));

    expect(api.execute).toHaveBeenCalledWith(
      { type: 'deleteNode', nodeId: 'rect-1' },
      0,
    );
  });

  it('creates, renames, marks flow start, selects, and deletes pages', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');

    await user.click(screen.getByRole('button', { name: '페이지 추가' }));
    expect(api.execute).toHaveBeenCalledWith(expect.objectContaining({
      type: 'createPage',
      page: expect.objectContaining({ name: '새 페이지', rootIds: [] }),
    }), 0);

    await user.click(screen.getByLabelText('모바일 앱 페이지 이름 바꾸기'));
    const input = screen.getByLabelText('모바일 앱 페이지 이름');
    await user.clear(input);
    await user.type(input, '홈');
    await user.keyboard('{Enter}');
    expect(api.execute).toHaveBeenCalledWith(
      { type: 'updatePage', pageId: 'page-1', patch: { name: '홈' } },
      1,
    );

    expect(screen.getByLabelText('홈 프로토타입 시작으로 설정')).toBeDisabled();
    expect(screen.getByLabelText('홈 페이지 삭제')).not.toBeDisabled();
  });
  it('sends one reorder command from the layer control', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);

    await user.click(await screen.findByLabelText('Rectangle 위로 이동'));

    expect(api.execute).toHaveBeenCalledTimes(1);
    expect(api.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'reorderNode',
        nodeId: 'rect-1',
        pageId: 'page-1',
        parentId: 'frame-1',
        index: 1,
      }),
      0,
    );
  });

  it('changes visibility and lock state through revisioned commands', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');

    await user.click(screen.getByLabelText('Rectangle 숨기기'));
    await user.click(screen.getByLabelText('Rectangle 잠그기'));

    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(2));
    expect(api.execute).toHaveBeenNthCalledWith(
      1,
      { type: 'updateNode', nodeId: 'rect-1', patch: { visible: false } },
      0,
    );
    expect(api.execute).toHaveBeenNthCalledWith(
      2,
      { type: 'updateNode', nodeId: 'rect-1', patch: { locked: true } },
      1,
    );
    expect(api.getDocument).toHaveBeenCalledTimes(1);
  });

  it('does not select a descendant of a locked ancestor', async () => {
    const user = userEvent.setup();
    const document = rectDocument();
    document.nodes['frame-1']!.locked = true;
    render(<App api={fixtureApi(document)} />);

    const child = await screen.findByLabelText('Rectangle 레이어 선택');
    expect(child).toBeDisabled();
    expect(screen.getByLabelText('Rectangle 숨기기')).toBeDisabled();
    expect(screen.getByLabelText('Rectangle 잠그기')).toBeDisabled();
    expect(screen.getByLabelText('Rectangle 위로 이동')).toBeDisabled();
    expect(screen.getByLabelText('Rectangle 아래로 이동')).toBeDisabled();
    await user.click(child);
    expect(child).toHaveAttribute('aria-pressed', 'false');
  });

  it('inhibits a second visibility toggle until mutation reload completes', async () => {
    const document = rectDocument();
    const authoritative = structuredClone(document);
    authoritative.revision = 1;
    const pending = deferred<Awaited<ReturnType<ReturnType<typeof fixtureApi>['execute']>>>();
    const api = fixtureApi(document);
    api.getDocument.mockReset();
    api.getDocument.mockResolvedValueOnce(document).mockResolvedValue(authoritative);
    api.execute.mockImplementationOnce(() => pending.promise);
    render(<App api={api} />);
    const toggle = await screen.findByLabelText('Rectangle 숨기기');

    fireEvent.click(toggle);
    fireEvent.click(toggle);

    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
    expect(toggle).toBeDisabled();
    pending.resolve({ revision: 1, changedNodeIds: ['rect-1'], document: authoritative });
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(api.execute).toHaveBeenCalledTimes(1);
  });

  it('inhibits a second reorder until mutation reload completes', async () => {
    const document = rectDocument();
    const authoritative = structuredClone(document);
    authoritative.revision = 1;
    const pending = deferred<Awaited<ReturnType<ReturnType<typeof fixtureApi>['execute']>>>();
    const api = fixtureApi(document);
    api.getDocument.mockReset();
    api.getDocument.mockResolvedValueOnce(document).mockResolvedValue(authoritative);
    api.execute.mockImplementationOnce(() => pending.promise);
    render(<App api={api} />);
    const reorder = await screen.findByLabelText('Rectangle 위로 이동');

    fireEvent.click(reorder);
    fireEvent.click(reorder);

    await waitFor(() => expect(api.execute).toHaveBeenCalledTimes(1));
    expect(reorder).toBeDisabled();
    pending.resolve({ revision: 1, changedNodeIds: ['rect-1'], document: authoritative });
    await waitFor(() => expect(reorder).not.toBeDisabled());
    expect(api.execute).toHaveBeenCalledTimes(1);
  });
});
