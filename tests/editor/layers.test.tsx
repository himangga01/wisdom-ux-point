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
    expect(api.getDocument).toHaveBeenCalledTimes(3);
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
