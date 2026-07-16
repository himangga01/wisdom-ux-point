// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { createApp } from '../../server/app.js';
import { DocumentService } from '../../server/documentService.js';
import { JsonRepository } from '../../server/repository.js';
import { App } from '../../src/editor/App.js';
import { HttpApiClient, type RevisionEvent } from '../../src/editor/api.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { createDefaultDocument } from '../../src/model/factory.js';

class LoopbackHttpApiClient extends HttpApiClient {
  override subscribeRevisions(_listener: (event: RevisionEvent) => void): () => void {
    // Mutations reload their authoritative response over real HTTP. SSE itself is covered separately.
    return () => undefined;
  }
}

afterEach(() => {
  cleanup();
  resetEditorStore();
});

describe('authoring golden flow', () => {
  it('persists page, shape, and text CRUD through the real App, HTTP service, and repository', async () => {
    const user = userEvent.setup();
    const workspace = await mkdtemp(join(tmpdir(), 'localframe-authoring-golden-'));
    const repository = new JsonRepository(workspace);
    const initial = createDefaultDocument('Authoring golden');
    delete initial.pages['page-complete'];
    initial.pageOrder = ['page-product'];
    initial.pages['page-product']!.rootIds = [];
    initial.nodes = {};
    const service = new DocumentService(repository, initial, { persistenceDelayMs: 0 });
    const server = createApp({ service }).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      render(<App api={new LoopbackHttpApiClient(`http://127.0.0.1:${port}`)} />);
      const canvas = await screen.findByLabelText('디자인 캔버스');

      await user.click(screen.getByRole('button', { name: '사각형 도구' }));
      fireEvent.pointerDown(canvas, { clientX: 200, clientY: 180, pointerId: 61 });
      fireEvent.pointerMove(canvas, { clientX: 340, clientY: 260, pointerId: 61 });
      fireEvent.pointerUp(canvas, { clientX: 340, clientY: 260, pointerId: 61 });
      await user.click(await screen.findByLabelText('Rectangle 이름 바꾸기'));
      const rename = screen.getByLabelText('Rectangle 레이어 이름');
      await user.clear(rename);
      await user.type(rename, 'CTA');
      await user.keyboard('{Enter}');
      expect(await screen.findByLabelText('CTA 레이어 선택')).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: '텍스트 도구' }));
      fireEvent.pointerDown(canvas, { clientX: 380, clientY: 320, pointerId: 62 });
      fireEvent.pointerUp(canvas, { clientX: 380, clientY: 320, pointerId: 62 });
      expect(await screen.findByLabelText('Text 이름 바꾸기')).toBeInTheDocument();
      expect(screen.getByLabelText('내용')).toHaveValue('텍스트');

      await user.click(screen.getByLabelText('CTA 레이어 선택'));
      fireEvent.keyDown(canvas, { key: 'Delete' });
      await waitFor(() => {
        expect(screen.queryByLabelText('CTA 레이어 선택')).not.toBeInTheDocument();
      });

      await user.click(screen.getByRole('button', { name: '페이지 추가' }));
      await user.click(await screen.findByLabelText('새 페이지 페이지 이름 바꾸기'));
      const pageName = screen.getByLabelText('새 페이지 페이지 이름');
      await user.clear(pageName);
      await user.type(pageName, '검토 페이지');
      await user.keyboard('{Enter}');
      await screen.findByLabelText('검토 페이지 페이지');
      const deletePage = screen.getByLabelText('검토 페이지 페이지 삭제');
      await waitFor(() => expect(deletePage).toBeEnabled());
      await user.click(deletePage);
      await waitFor(() => {
        expect(screen.queryByLabelText('검토 페이지 페이지')).not.toBeInTheDocument();
      });

      await service.flush();
      const document = service.getDocument();
      expect(document.pageOrder).toEqual(['page-product']);
      expect(Object.values(document.nodes)).toHaveLength(1);
      expect(Object.values(document.nodes)[0]).toMatchObject({ type: 'text', text: '텍스트' });
      await expect(repository.load()).resolves.toMatchObject({
        revision: 7,
        pageOrder: ['page-product'],
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error === undefined ? resolve() : reject(error));
      });
      await service.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 15_000);
});
