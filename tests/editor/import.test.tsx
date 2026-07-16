// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../src/editor/App.js';
import { ImportDialog } from '../../src/editor/ImportDialog.js';
import { ApiError, HttpApiClient, type ImportResult } from '../../src/editor/api.js';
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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
      expect.any(AbortSignal),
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

  it('announces successful imports and changes the final action to close', async () => {
    const user = userEvent.setup({ applyAccept: false });
    render(
      <ImportDialog
        mutationDisabled={false}
        onClose={() => undefined}
        onImportAsset={vi.fn(async () => importedResult())}
        onImportFigma={vi.fn()}
      />,
    );

    await user.upload(
      screen.getByLabelText('SVG, PNG, JPG 또는 WebP 파일'),
      new File(['svg'], 'screen.svg', { type: 'image/svg+xml' }),
    );

    expect(await screen.findByRole('status')).toHaveTextContent('가져오기 완료');
    expect(screen.getByRole('button', { name: '닫기' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '가져오기 취소' })).not.toBeInTheDocument();
  });

  it('opens a canonical .localframe.json document and reports migration warnings', async () => {
    const user = userEvent.setup({ applyAccept: false });
    const onImportDocument = vi.fn(async () => ({
      revision: 1,
      changedNodeIds: [],
      document: rectDocument(),
      lossWarnings: ['자산 폴더를 함께 복사하세요.'],
    }));
    render(
      <ImportDialog
        mutationDisabled={false}
        onClose={() => undefined}
        onImportAsset={vi.fn()}
        onImportFigma={vi.fn()}
        onImportDocument={onImportDocument}
      />,
    );

    await user.upload(
      screen.getByLabelText('LocalFrame JSON 파일'),
      new File([JSON.stringify(rectDocument())], 'design.localframe.json', {
        type: 'application/json',
      }),
    );

    await waitFor(() => expect(onImportDocument).toHaveBeenCalledWith(
      expect.objectContaining({ schemaVersion: 1 }),
      expect.any(AbortSignal),
    ));
    expect(await screen.findByText('자산 폴더를 함께 복사하세요.')).toBeInTheDocument();
  });

  it('traps focus, restores the opener, and closes with Escape', async () => {
    const user = userEvent.setup();
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button type="button" onClick={() => setOpen(true)}>열기</button>
        {open && <ImportDialog mutationDisabled={false} onClose={() => setOpen(false)} onImportAsset={vi.fn()} onImportFigma={vi.fn()} />}
      </>;
    }
    render(<Harness />);
    const opener = screen.getByRole('button', { name: '열기' });
    await user.click(opener);
    expect(screen.getByRole('button', { name: '가져오기 닫기' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole('button', { name: '가져오기 취소' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('aborts a pending request when cancelled', async () => {
    const user = userEvent.setup();
    let requestSignal: AbortSignal | undefined;
    const onClose = vi.fn();
    const onImportFigma = vi.fn((_url: string, _token: string, signal: AbortSignal) => {
      requestSignal = signal;
      return new Promise<ImportResult>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    });
    render(<ImportDialog mutationDisabled={false} onClose={onClose} onImportAsset={vi.fn()} onImportFigma={onImportFigma} />);
    await user.type(screen.getByLabelText('Figma 링크'), 'https://www.figma.com/design/key/App?node-id=1-2');
    await user.type(screen.getByLabelText('Figma PAT'), 'secret');
    await user.click(screen.getByRole('button', { name: 'Figma 렌더 가져오기' }));

    await user.click(screen.getByRole('button', { name: '가져오기 취소' }));
    expect(requestSignal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('HttpApiClient import errors', () => {
  it.each([
    [() => Promise.reject(new TypeError('socket details')), 'NETWORK_ERROR'],
    [() => Promise.resolve(new Response('{broken', { status: 200 })), 'INVALID_RESPONSE'],
  ] as const)('maps transport responses to typed Korean errors', async (implementation, code) => {
    vi.stubGlobal('fetch', vi.fn(implementation));
    const api = new HttpApiClient();

    await expect(api.importFigma({
      url: 'https://www.figma.com/design/key/App?node-id=1-2', token: 'secret', expectedRevision: 0, pageId: 'page-1',
    }, new AbortController().signal)).rejects.toMatchObject({
      code,
      message: expect.stringMatching(/[가-힣]/),
    } satisfies Partial<ApiError>);
  });

  it('maps an aborted response body read to the cancellation error', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort();
      return {
        ok: true,
        status: 200,
        json: async () => { throw new DOMException('body read aborted', 'AbortError'); },
      } as Response;
    }));
    const api = new HttpApiClient();

    await expect(api.importFigma({
      url: 'https://www.figma.com/design/key/App?node-id=1-2',
      token: 'secret',
      expectedRevision: 0,
      pageId: 'page-1',
    }, controller.signal)).rejects.toMatchObject({
      status: 499,
      code: 'REQUEST_ABORTED',
    });
  });
});

describe('App import and export toolbar', () => {
  it('portals the desktop export menu outside the horizontally scrolling toolbar viewport', async () => {
    const user = userEvent.setup();
    Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
    render(<App api={fixtureApi()} />);
    const trigger = await screen.findByRole('button', { name: '내보내기' });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 1120,
      y: 8,
      width: 72,
      height: 32,
      top: 8,
      right: 1192,
      bottom: 40,
      left: 1120,
      toJSON: () => ({}),
    });

    await user.click(trigger);

    const menu = screen.getByRole('menu', { name: '내보내기 형식' });
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveStyle({ position: 'fixed', top: '47px', left: '1042px' });
  });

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
      lossWarnings: ['SVG에서 지원하지 않는 효과가 단순화되었습니다.'],
    });
    render(<App api={api} />);

    await user.click(await screen.findByRole('button', { name: '가져오기' }));
    expect(screen.getByRole('dialog', { name: '자산 가져오기' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '가져오기 닫기' }));

    await user.click(screen.getByRole('button', { name: '내보내기' }));
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('menuitem', { name: 'PNG 내보내기' })).toHaveFocus();
    await user.keyboard('{ArrowUp}');
    expect(screen.getByRole('menuitem', { name: 'SVG 내보내기' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '내보내기' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '내보내기' }));
    await user.click(screen.getByRole('menuitem', { name: 'SVG 내보내기' }));
    expect(api.exportDocument).toHaveBeenCalledWith({
      expectedRevision: 0,
      pageId: 'page-1',
      format: 'svg',
    });
    const download = await screen.findByRole('link', { name: 'SVG 다운로드' });
    expect(download).toHaveAttribute('href', '/api/exports/abcdef0123456789abcdef0123456789');
    expect(download).toHaveAttribute('download');
    expect(screen.getByText('SVG에서 지원하지 않는 효과가 단순화되었습니다.')).toBeInTheDocument();
  });
});
