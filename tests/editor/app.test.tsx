// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { fixtureApi } from './fixtures.js';

afterEach(() => {
  cleanup();
  resetEditorStore();
});

describe('editor shell', () => {
  it('renders pages, layers, canvas, and inspect panel from the service document', async () => {
    render(<App api={fixtureApi()} />);

    expect(await screen.findByRole('button', { name: '모바일 앱 페이지' })).toBeInTheDocument();
    expect(screen.getByText('Rectangle')).toBeInTheDocument();
    expect(screen.getByLabelText('디자인 캔버스')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '속성' })).toBeInTheDocument();
  });

  it('reloads the authoritative document after a revision event', async () => {
    const api = fixtureApi();
    render(<App api={api} />);
    await screen.findByText('Rectangle');

    api.emitRevision({ revision: 1, changedNodeIds: ['rect-1'] });

    await waitFor(() => expect(api.getDocument).toHaveBeenCalledTimes(2));
  });
});
