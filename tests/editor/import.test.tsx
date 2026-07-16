// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/editor/App.js';
import { ImportDialog } from '../../src/editor/ImportDialog.js';
import type { ImportResult } from '../../src/editor/api.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { fixtureApi, rectDocument } from './fixtures.js';

function importedResult(): ImportResult {
  const document = rectDocument();
  document.revision = 1;
  return {
    revision: 1,
    changedNodeIds: ['import-1'],
    document,
    nodeId: 'import-1',
    asset: {
      id: 'asset-imported',
      mimeType: 'image/svg+xml',
      size: 40,
      relativePath: 'assets/asset-imported.svg',
    },
    provenance: {
      source: 'figma-rest-render',
      sourceUrl: 'https://www.figma.com/design/key/App?node-id=1-2',
      fileKey: 'key',
      nodeId: '1:2',
      version: '7',
      fetchedAt: '2026-07-16T06:00:00.000Z',
      lossWarnings: ['편집 가능한 객체가 아닌 단일 렌더 자산입니다.'],
    },
    lossWarnings: ['편집 가능한 객체가 아닌 단일 렌더 자산입니다.'],
  };
}

beforeEach(() => {
  resetEditorStore();
});

afterEach(cleanup);

describe('ImportDialog', () => {
  it('keeps the PAT in an uncontrolled password field and clears it before awaiting', async () => {
    const user = userEvent.setup({ applyAccept: false });
    let finishImport!: (result: ImportResult) => void;
    const onImportFigma = vi.fn(() => new Promise<ImportResult>((resolve) => {
      finishImport = resolve;
    }));
    render(
      <ImportDialog
        mutationDisabled={false}
        onClose={() => undefined}
        onImportAsset={vi.fn()}
        onImportFigma={onImportFigma}
      />,
    );

    expect(screen.getByRole('heading', { name: 'Figma 링크로 가져오기' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Figma에서 내보낸 자산 가져오기' })).toBeInTheDocument();
    const token = screen.getByLabelText('Figma PAT');
    expect(token).toHaveAttribute('type', 'password');
    await user.type(screen.getByLabelText('Figma 링크'), 'https://www.figma.com/design/key/App?node-id=1-2');
    await user.type(token, 'one-request-secret');
    await user.click(screen.getByRole('button', { name: 'Figma 렌더 가져오기' }));

    expect(onImportFigma).toHaveBeenCalledWith(
      'https://www.figma.com/design/key/App?node-id=1-2',
      'one-request-secret',
    );
    expect(token).toHaveValue('');
    expect(document.body).not.toHaveTextContent('one-request-secret');

    await act(async () => finishImport(importedResult()));
    expect(await screen.findByText('https://www.figma.com/design/key/App?node-id=1-2')).toBeInTheDocument();
    expect(screen.getByText('편집 가능한 객체가 아닌 단일 렌더 자산입니다.')).toBeInTheDocument();
  });

  it('rejects proprietary Figma files before calling the upload API', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const onImportAsset = vi.fn();
    render(
      <ImportDialog
        mutationDisabled={false}
        onClose={() => undefined}
        onImportAsset={onImportAsset}
        onImportFigma={vi.fn()}
      />,
    );

    await user.upload(
      screen.getByLabelText('SVG, PNG, JPG 또는 WebP 파일'),
      new File(['private'], 'screen.fig', { type: 'application/octet-stream' }),
    );

    expect(onImportAsset).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/직접 가져올 수 없습니다.*SVG\/PNG\/JPG.*링크/);
  });
});

describe('App import and export toolbar', () => {
  it('opens import UX and exposes an export download returned by the service', async () => {
    const user = userEvent.setup();
    const api = fixtureApi();
    api.exportDocument.mockResolvedValueOnce({
      id: 'abcdef0123456789abcdef0123456789',
      format: 'svg',
      mimeType: 'image/svg+xml',
      size: 123,
      relativePath: 'exports/abcdef0123456789abcdef0123456789.svg',
      url: '/api/exports/abcdef0123456789abcdef0123456789',
      lossWarnings: [],
    });
    render(<App api={api} />);

    await user.click(await screen.findByRole('button', { name: '가져오기' }));
    expect(screen.getByRole('dialog', { name: '자산 가져오기' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '가져오기 닫기' }));

    await user.click(screen.getByRole('button', { name: 'SVG 내보내기' }));
    expect(api.exportDocument).toHaveBeenCalledWith({
      expectedRevision: 0,
      pageId: 'page-1',
      format: 'svg',
    });
    const download = await screen.findByRole('link', { name: 'SVG 다운로드' });
    expect(download).toHaveAttribute('href', '/api/exports/abcdef0123456789abcdef0123456789');
    expect(download).toHaveAttribute('download');
  });
});
