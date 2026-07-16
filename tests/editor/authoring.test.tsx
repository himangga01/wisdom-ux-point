// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { App } from '../../src/editor/App.js';
import { resetEditorStore } from '../../src/editor/store.js';
import { applyCommand } from '../../src/model/reducer.js';
import type { DocumentCommand, ProjectDocument } from '../../src/model/types.js';
import { fixtureApi, rectDocument } from './fixtures.js';

afterEach(() => {
  cleanup();
  resetEditorStore();
});

function interactiveApi(initial: ProjectDocument) {
  let current = structuredClone(initial);
  const api = fixtureApi(current);
  api.getDocument.mockImplementation(async () => structuredClone(current));
  api.execute.mockImplementation(async (command: DocumentCommand, expectedRevision: number) => {
    expect(expectedRevision).toBe(current.revision);
    const result = applyCommand(current, command);
    current = result.document;
    return {
      revision: current.revision,
      changedNodeIds: result.changedNodeIds,
      document: structuredClone(current),
    };
  });
  return { api, document: () => structuredClone(current) };
}

describe('authoring golden flow', () => {
  it('creates shape and text with real tools, renames, and deletes through the app UI', async () => {
    const user = userEvent.setup();
    const empty = rectDocument();
    empty.pages['page-1']!.rootIds = [];
    empty.nodes = {};
    const harness = interactiveApi(empty);
    render(<App api={harness.api} />);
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
    await waitFor(() => expect(screen.queryByLabelText('CTA 레이어 선택')).not.toBeInTheDocument());

    const document = harness.document();
    expect(document.pageOrder).toEqual(['page-1']);
    expect(Object.values(document.nodes)).toHaveLength(1);
    expect(Object.values(document.nodes)[0]).toMatchObject({ type: 'text', text: '텍스트' });
  });
});
