// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Preview } from '../../src/editor/Preview.js';
import type { FrameNode, ProjectDocument, RectNode, TextNode } from '../../src/model/types.js';
import { rectDocument } from './fixtures.js';

function prototypeDocument(): ProjectDocument {
  const document = rectDocument();
  const frameA = document.nodes['frame-1'] as FrameNode;
  frameA.id = 'frame-a';
  frameA.name = '상품 상세 화면';
  frameA.x = 0;
  frameA.y = 0;
  frameA.children = ['title-a', 'button-a'];
  const titleA: TextNode = {
    ...document.nodes['rect-1']!,
    id: 'title-a',
    type: 'text',
    name: '상품 상세 제목',
    parentId: frameA.id,
    text: '상품 상세',
    fontFamily: 'Inter',
    fontSize: 24,
    fontWeight: 700,
    lineHeight: 32,
    textAlign: 'left',
  };
  const buttonA: RectNode = {
    ...document.nodes['rect-1']!,
    id: 'button-a',
    name: '결제 버튼',
    parentId: frameA.id,
    y: 120,
    prototypeInteraction: {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'page-b',
    },
  };
  const frameB: FrameNode = {
    ...frameA,
    id: 'frame-b',
    name: '결제 완료 화면',
    children: ['title-b'],
  };
  const titleB: TextNode = {
    ...titleA,
    id: 'title-b',
    name: '결제 완료 제목',
    parentId: frameB.id,
    text: '결제 완료',
  };
  document.pageOrder = ['page-a', 'page-b'];
  document.pages = {
    'page-a': { id: 'page-a', name: '상품 상세', rootIds: [frameA.id], flowStart: true },
    'page-b': { id: 'page-b', name: '결제 완료', rootIds: [frameB.id] },
  };
  document.nodes = {
    [frameA.id]: frameA,
    [titleA.id]: titleA,
    [buttonA.id]: buttonA,
    [frameB.id]: frameB,
    [titleB.id]: titleB,
  };
  return document;
}

afterEach(cleanup);

describe('prototype preview', () => {
  it('navigates on click and returns with back', async () => {
    const user = userEvent.setup();
    render(<Preview document={prototypeDocument()} startPageId="page-a" onClose={() => {}} />);

    await user.click(screen.getByTestId('preview-hotspot'));
    expect(screen.getByText('결제 완료')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '뒤로' }));
    expect(screen.getByText('상품 상세')).toBeInTheDocument();
  });

  it('uses the flow start when the requested page is unavailable and renders NodeView read-only', () => {
    render(<Preview document={prototypeDocument()} startPageId="missing-page" onClose={() => {}} />);

    expect(screen.getByText('상품 상세')).toBeInTheDocument();
    expect(screen.getByTestId('node-frame-a')).toHaveAttribute('pointer-events', 'none');
  });

  it('blocks prototype destinations outside the document page whitelist', () => {
    const document = prototypeDocument();
    (document.nodes['button-a'] as RectNode).prototypeInteraction = {
      trigger: 'click',
      action: 'navigate',
      destinationPageId: 'https://example.com',
    };
    render(<Preview document={document} startPageId="page-a" onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId('preview-hotspot'));

    expect(screen.getByRole('alert')).toHaveTextContent('문서 안의 페이지로만 이동할 수 있습니다');
    expect(screen.getByText('상품 상세')).toBeInTheDocument();
  });
});
