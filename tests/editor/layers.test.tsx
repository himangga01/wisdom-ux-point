// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { fixtureApi } from './fixtures.js';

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
      0,
    );
  });
});
