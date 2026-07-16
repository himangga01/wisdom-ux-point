// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore } from '../../src/editor/store.js';
import type { ProjectDocument } from '../../src/model/types.js';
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

  it('never lets an older document request overwrite a newer revision', async () => {
    const api = fixtureApi();
    const first = deferred<ProjectDocument>();
    const second = deferred<ProjectDocument>();
    api.getDocument
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    render(<App api={api} />);

    api.emitRevision({ revision: 2, changedNodeIds: ['rect-1'] });
    const latest = rectDocument();
    latest.revision = 2;
    latest.pages['page-1']!.name = '최신 페이지';
    second.resolve(latest);
    expect(await screen.findByRole('button', { name: '최신 페이지 페이지' })).toBeInTheDocument();

    const stale = rectDocument();
    stale.pages['page-1']!.name = '오래된 페이지';
    first.resolve(stale);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '오래된 페이지 페이지' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '최신 페이지 페이지' })).toBeInTheDocument();
  });
});
